// #225. Internal, one owner with fixed bounds. Never initialize on a lookup.
// The caller admits the logical tenant and binds the physical object separately.
import type { RangeRoute } from "./range-map.ts";
import type { Identity } from "./types.ts";
import { GUARD_DDL } from "./turn-guard.ts";
import { q, type SqlDriver } from "./driver.ts";
import { createEngine, type CreateEngineOptions, type Engine } from "./engine.ts";
import { answerText } from "./answer.ts";
import { seededRandom } from "./ids.ts";
import { PointAccess, pointInterval, type PointInterval } from "./range-access.ts";
import { forwardSql, forwardTable, RangeGroups } from "./range-groups.ts";
import { RANGE_ENGINE } from "./range-sql.ts";
import { CLASSIC_STORAGE, createTableSql, ownedObjects, SYSTEM_TABLES } from "./ddl.ts";
import { tableLayout } from "./layout.ts";

const column = '"_token" INTEGER NOT NULL CHECK ("_token" BETWEEN 0 AND 65535)';
export const rootTokenIndex = (table: string) => "_ember_range_token_" + table;
const indexSql = (table: string) => `CREATE INDEX ${q(rootTokenIndex(table))} ON ${q(table)} ("_token")`;

/** Non-numeric storage markers already stop ordinary engines before classic-to-compact conversion. */
export class RootLayout {
  // A getter in a patch can delete and recreate the row being edited, even with
  // the same SQLite rowid. All writers of this synchronous engine share the guard.
  editing = false;
  edit(fn: () => void, savepoint?: (write: () => void) => void) {
    this.editing = true;
    try { savepoint ? savepoint(fn) : fn(); } finally { this.editing = false; }
  }

  readonly marker: string;
  readonly groups?: RangeGroups;
  readonly access?: () => PointAccess;
  private readonly triggers = new Map<string, string>();
  private readonly indexes = new Map<string, string>();
  private readonly tables = new Map<string, string>();
  constructor(shard: string, { manifest, privateSql, indexKinds }: CreateEngineOptions["schema"], interval?: PointInterval | "initial-points") {
    const kind = shard.split(":")[0]!;
    const names = Object.keys(manifest.tables);
    if (!kind || !shard.startsWith(kind + ":") || !shard.slice(kind.length + 1) || kind === "global" || kind === "auth" ||
        !Object.hasOwn(manifest.shards, kind) || !names.length || privateSql)
      throw new Error("Expected a tenant root schema without private SQL");
    for (const table of names) {
      const t = manifest.tables[table]!;
      if (t.shard?.name !== kind || t.replica || t.replicated || t.retain)
        throw new Error(`Unsupported range root table ${table}`);
      const layout = tableLayout(table, t);
      for (const { objects } of ownedObjects(table, t, indexKinds, layout, CLASSIC_STORAGE)) {
        for (const o of objects) (o.type === "trigger" ? this.triggers : this.indexes).set(o.name, o.sql);
      }
      const classic = createTableSql(table, layout, t, CLASSIC_STORAGE);
      this.tables.set(table, classic.replace(/\) STRICT$/, ", " + column + ") STRICT"));
    }
    const children = names.filter(name => manifest.tables[name]!.within);
    if (children.length) {
      this.groups = new RangeGroups(manifest);
      this.tables.set(forwardTable, forwardSql);
    }
    if (interval) {
      const bounds = pointInterval(interval === "initial-points" ? { lo: 0, hi: 65536, draws: 32768 } : interval);
      if (interval !== "initial-points" && !!this.groups !== !!bounds.groups)
        throw new Error("Static interval and schema disagree on child placement");
      const grouped = bounds.groups ? new Set(children) : undefined;
      this.access = () => new PointAccess(bounds, grouped);
      if (interval !== "initial-points") {
        this.marker = (bounds.groups ? "range-groups-v1:" : "range-points-v1:") + JSON.stringify([shard, bounds.lo, bounds.hi]);
        return;
      }
    }
    this.marker = "range-roots-v1:" + JSON.stringify(shard);
  }

  install(driver: SqlDriver) {
    for (const table of this.tables.keys()) {
      if (table === forwardTable) { driver.exec(forwardSql); continue; }
      driver.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${column}`);
      driver.exec(indexSql(table));
    }
    driver.exec(`INSERT INTO "_ember_meta" ("key","value") VALUES ('storage',?)`, this.marker);
  }

  verify(driver: SqlDriver, objects: ReadonlyMap<string, { sql: string }>) {
    for (const name of SYSTEM_TABLES)
      if (!objects.has(name)) throw new Error("Missing range metadata " + name);
    for (const [name, sql] of this.indexes)
      if (objects.get(name)?.sql !== sql) throw new Error("Missing or incompatible range index " + name);
    // The normal boot snapshot contains only tables and indexes. A missing search
    // trigger would otherwise let a serving copy silently stop updating the index.
    if (this.triggers.size) {
      const rows = driver.exec("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").rows;
      const actual = new Map(rows.map(row => [row.name, row.sql]));
      for (const [name, sql] of this.triggers)
        if (actual.get(name) !== sql) throw new Error("Missing or incompatible range trigger " + name);
    }
    for (const [name, expected] of this.tables) {
      if (objects.get(name)?.sql !== expected ||
          (name !== forwardTable && objects.get(rootTokenIndex(name))?.sql !== indexSql(name)))
        throw new Error(`Missing or incompatible range storage for ${name}`);
    }
  }
}

// A kill before the guard opens can commit a prefix of its DDL. SQLite drops
// IF NOT EXISTS from sqlite_master. No application or guard row may survive here.
const guardTables = GUARD_DDL.split("; ").map(sql => sql.replace(" IF NOT EXISTS", ""));
export function pristineRangeStorage(db: SqlDriver) {
  const objects = db.exec("SELECT sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name DESC LIMIT 3").rows;
  if (!objects.length) return true;
  if (objects.some((row, i) => row.sql !== guardTables[i])) return false;
  if (db.exec("SELECT 1 FROM _ember_never LIMIT 1").rows.length) return false;
  return objects.length === 1 || !db.exec("SELECT 1 FROM _ember_guard LIMIT 1").rows.length;
}

/** Fresh classic DDL, token columns and the marker commit together. An open never creates
 * or upgrades storage, even for an empty database or an identical ordinary schema. */
export function rootRangeEngine(options: CreateEngineOptions, shard: string, mode: "create" | "open", interval?: PointInterval): Engine {
  return openRoot(options, shard, mode, interval);
}

function openRoot(options: CreateEngineOptions, shard: string, mode: "create" | "open", interval?: PointInterval | "initial-points"): Engine {
  const layout = new RootLayout(shard, options.schema, interval);
  const { driver } = options;
  const base = { ...options, tableStorage: "classic" as const, shardName: () => shard, bornAs: shard,
    storage: { ...options.storage, shard: () => shard } };
  const open = () => {
    const config = { ...base, [RANGE_ENGINE]: layout };
    const engine = createEngine(config);
    engine.migrate();
    return engine;
  };
  if (mode === "open") return open();
  if (mode !== "create") throw new Error("Expected explicit range creation or open");
  return driver.transaction(() => {
    if (!pristineRangeStorage(driver))
      throw new Error("Range creation requires a fresh database");
    const init = { ...base, [RANGE_ENGINE]: true as const };
    createEngine(init).migrate();
    layout.install(driver);
    return open();
  });
}

function readOnly(driver: SqlDriver): SqlDriver {
  return {
    transaction: fn => driver.transaction(fn),
    exec(sql, ...params) {
      if (!/^\s*SELECT\b/i.test(sql) || sql.includes(";")) throw new Error("Initial range storage requires repair");
      return driver.exec(sql, ...params);
    },
  };
}

/** @internal The owner binds its copy in the same outer transaction as creation.
 * A replay must prove it can reopen the original layout without even a repair. */
export function prepareRootStorage(driver: SqlDriver, schema: CreateEngineOptions["schema"], shard: string,
  mode: "create" | "open", interval?: PointInterval) {
  rootRangeEngine({ driver: mode === "create" ? driver : readOnly(driver), schema }, shard, mode, interval);
}

/** @internal After owner admission, reopen exactly the admitted interval. No creation,
 * repairs or cached results from another binding. A query cannot allocate ids. */
export function queryRootStorage(options: Pick<CreateEngineOptions, "schema" | "driver" | "functions" | "limits">,
  { shard, lo, hi }: Pick<RangeRoute, "shard" | "lo" | "hi">, time: number,
  name: string, args: unknown, identity: Identity | null, plan?: "single-v1" | "fixed-groups") {
  if (plan === "single-v1" && (lo !== 0 || hi !== 65536)) throw new Error("Initial range must cover all tokens");
  const engine = openRoot({ ...options, now: () => time, driver: readOnly(options.driver) },
    shard, "open", plan === "single-v1" ? "initial-points" : { lo, hi, draws: 1, ...(plan === "fixed-groups" && { groups: true }) });
  return engine.runQuery(name, args, { identity }).value;
}

/** @internal A fresh single-v1 owner or a fixed interval. The outer guarded turn retains these exact
 * bytes together with the effect. Encoding failures roll the mutation back. */
export function mutateRootStorage(options: Pick<CreateEngineOptions, "schema" | "driver" | "functions" | "limits" | "triggers" | "maxIdAgeMs">,
  request: { shard: string; time: number; seed: number; fn: string }, args: unknown, identity: Identity | null,
  interval?: PointInterval): string {
  const engine = openRoot({ ...options, now: () => request.time, random: seededRandom(request.seed) },
    request.shard, "open", interval ?? "initial-points");
  const result = engine.runMutation(request.fn, args, { identity }, { answer: answerText });
  if (typeof result.value !== "string") throw new Error("Expected encoded range outcome");
  return result.value;
}
