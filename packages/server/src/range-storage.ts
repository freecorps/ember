// #225. Internal, one owner with fixed bounds. Never initialize on a lookup.
// The caller admits the logical tenant and binds the physical object separately.
import { q, type SqlDriver } from "./driver.ts";
import { createEngine, type CreateEngineOptions, type Engine } from "./engine.ts";
import { PointAccess, pointInterval, type PointInterval } from "./range-access.ts";
import { forwardSql, forwardTable, RangeGroups } from "./range-groups.ts";
import { RANGE_ENGINE } from "./range-sql.ts";
import { CLASSIC_STORAGE, createTableSql } from "./ddl.ts";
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
  private readonly tables = new Map<string, string>();
  constructor(shard: string, { manifest, privateSql }: CreateEngineOptions["schema"], interval?: PointInterval) {
    const kind = shard.split(":")[0]!;
    const names = Object.keys(manifest.tables);
    if (!kind || !shard.startsWith(kind + ":") || !shard.slice(kind.length + 1) || kind === "global" || kind === "auth" ||
        !Object.hasOwn(manifest.shards, kind) || !names.length || privateSql)
      throw new Error("Expected a tenant root schema without private SQL");
    for (const table of names) {
      const t = manifest.tables[table]!;
      if (t.shard?.name !== kind || t.replica || t.replicated || t.retain)
        throw new Error(`Unsupported range root table ${table}`);
      const classic = createTableSql(table, tableLayout(table, t), t, CLASSIC_STORAGE);
      this.tables.set(table, classic.replace(/\) STRICT$/, ", " + column + ") STRICT"));
    }
    if (names.some(name => manifest.tables[name]!.within)) {
      this.groups = new RangeGroups(manifest);
      this.tables.set(forwardTable, forwardSql);
    }
    if (interval) {
      if (this.groups) throw new Error("Static point intervals do not support child placement");
      const bounds = pointInterval(interval);
      this.access = () => new PointAccess(bounds);
      this.marker = "range-points-v1:" + JSON.stringify([shard, bounds.lo, bounds.hi]);
    } else this.marker = "range-roots-v1:" + JSON.stringify(shard);
  }

  install(driver: SqlDriver) {
    for (const table of this.tables.keys()) {
      if (table === forwardTable) { driver.exec(forwardSql); continue; }
      driver.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${column}`);
      driver.exec(indexSql(table));
    }
    driver.exec(`INSERT INTO "_ember_meta" ("key","value") VALUES ('storage',?)`, this.marker);
  }

  verify(objects: ReadonlyMap<string, { sql: string }>) {
    for (const [name, expected] of this.tables) {
      if (objects.get(name)?.sql !== expected ||
          (name !== forwardTable && objects.get(rootTokenIndex(name))?.sql !== indexSql(name)))
        throw new Error(`Missing or incompatible range storage for ${name}`);
    }
  }
}

/** Fresh classic DDL, token columns and the marker commit together. An open never creates
 * or upgrades storage, even for an empty database or an identical ordinary schema. */
export function rootRangeEngine(options: CreateEngineOptions, shard: string, mode: "create" | "open", interval?: PointInterval): Engine {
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
    if (driver.exec("SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 1").rows.length)
      throw new Error("Range creation requires a fresh database");
    const init = { ...base, [RANGE_ENGINE]: true as const };
    createEngine(init).migrate();
    layout.install(driver);
    return open();
  });
}
