// A projection's named target (docs/design/projections.md §2.1, #249 slice B4): the table `projection:<name>` of `global:main`, and
// over SQL how far it came with each index bucket. The decisions are projection-hop.ts, the other side projection-feed.ts. The
// caller sends the questions, one at a time for each bucket and projection, and keeps the alarm.
//
// The table is in every shard's schema, as each table is, and has rows in `global:main` alone: read elsewhere it throws
// `WrongShard`. It is a replica table with an applier of its own, `_ember:projectionApply`.

import { encodeKey, fromJSONValue, toJSONValue, v, type FieldShape, type JSONValue } from "@freecorps/ember-values";
import { canonicalJson } from "./canonical-json.ts";
import type { SqlDriver, SqlRow, SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { internalMutationGeneric } from "./functions.ts";
import { partitionOf } from "./hash.ts";
import { keyColumn } from "./layout.ts";
import type { ProjectionHopRow } from "./projection-feed.ts";
import { admit, askOf, goesOn, HOP_PAGE, laneAfter, NO_LANE, refill, type HopAnswer, type HopAsk, type HopLane } from "./projection-hop.ts";
import type { ProjectionDefinition } from "./projection.ts";
import { registerApplier, REPLICA_SQL, withTables } from "./replica.ts";
import type { GenericShards, GenericTables, SchemaDefinition, TableManifest } from "./schema.ts";

export const projectionTableName = (name: string): string => `projection:${name}`;
/** Whether a table that the schema does not have is one that a named target left. No other table has such a name. */
export const isProjectionTable = (table: string): boolean => table.startsWith("projection:");

/** How long a full table waits before it reads again what it left out, once it has room. */
export const HOP_REFILL_MS = 60_000;
/** A start asks every bucket whether there is more when the last such round is this old: a bucket that lost its data does not know that it owes. */
export const HOP_ROUND_MS = 300_000;

/** The table's manifest. Throws when a field of `value` cannot be one of a table. */
export function projectionTableManifest({ manifest: p, value }: Pick<ProjectionDefinition, "manifest" | "value">): TableManifest {
  const bad = (why: string): never => {
    throw new Error(`defineProjection(${JSON.stringify(p.name)}): to: ${why}`);
  };
  if (p.name.includes("__")) bad("a name with __ cannot name a table");
  const fields: Record<string, FieldShape> = { shard: { shape: { kind: "string" }, optional: false } };
  for (const [f, x] of Object.entries(value.fields)) {
    if (f === "shard" || f.startsWith("_")) bad(`value has a field ${JSON.stringify(f)}, which the table has itself`);
    fields[f] = x;
  }
  for (const f of p.orderBy) if (f === "id" || f === "creation_time") bad(`orderBy: ${f} would make an index by_${f}, which every table has: give the field another name`);
  return {
    idPrefix: projectionTableName(p.name),
    document: { kind: "object", fields },
    indexes: ["shard", ...p.orderBy].map((f) => ({ kind: "db" as const, name: `by_${f}`, fields: [f] })),
    replica: { source: "projection" },
    projection: { id: p.id, version: p.version, digest: p.digest },
  };
}

export const targetsOf = (projections: readonly ProjectionDefinition[]): ProjectionDefinition[] => projections.filter((p) => p.manifest.to !== undefined);

/** The schema with the tables of the projections that have a named target. */
export function withProjectionTables<S extends SchemaDefinition<GenericTables, GenericShards>>(schema: S, projections: readonly ProjectionDefinition[]): S {
  return withTables(schema, Object.fromEntries(targetsOf(projections).map((p) => [projectionTableName(p.name), projectionTableManifest(p)])));
}

const DDL: readonly string[] = [
  // `key`: what the rows and the tokens are of: the `version`, the value's digest and the bucket layout. `epoch`: the engine's. `round_at`: when every
  // bucket had last been asked. `refill_at`: when what was left out may be read again.
  "CREATE TABLE IF NOT EXISTS _ember_proj_targets (proj TEXT PRIMARY KEY, key TEXT NOT NULL, epoch TEXT NOT NULL, round_at REAL NOT NULL, refill_at REAL NOT NULL) WITHOUT ROWID",
  // `HopLane`, per bucket.
  "CREATE TABLE IF NOT EXISTS _ember_proj_lanes (proj TEXT NOT NULL, b INTEGER NOT NULL, token TEXT, step TEXT NOT NULL, at TEXT NOT NULL, rows INTEGER NOT NULL, short INTEGER NOT NULL, PRIMARY KEY (proj, b)) WITHOUT ROWID",
];

type Exec = (sql: string, ...p: SqlValue[]) => SqlRow[];
const quoted = (name: string): string => `"${projectionTableName(name)}"`;

function laneOf(exec: Exec, proj: string, b: number): HopLane {
  const r = exec("SELECT * FROM _ember_proj_lanes WHERE proj = ? AND b = ?", proj, b)[0];
  return r ? { token: r.token as string | null, step: r.step as HopLane["step"], at: r.at as string, rows: Number(r.rows), short: r.short === 1 } : NO_LANE;
}
const saveLane = (exec: Exec, proj: string, b: number, l: HopLane): unknown => exec("INSERT OR REPLACE INTO _ember_proj_lanes (proj, b, token, step, at, rows, short) VALUES (?, ?, ?, ?, ?, ?, ?)", proj, b, l.token, l.step, l.at, l.rows, l.short ? 1 : 0);
const rowsOf = (exec: Exec, proj: string): number => Number(exec("SELECT COALESCE(SUM(rows), 0) AS n FROM _ember_proj_lanes WHERE proj = ?", proj)[0]!.n);

export const PROJECTION_APPLY_FN = "_ember:projectionApply";

/** One answer of a bucket, to be applied in one transaction. `epoch`: of the engine when it was asked. `aside`: an operator's question about one shard. */
export type ProjectionApplyArgs = { proj: string; b: number; epoch: string; ask: HopAsk; answer: HopAnswer<ProjectionHopRow>; aside: boolean };
/**
 * `stale`: it was not applied, since the table is of another version, layout or history now. `again`: the lane has more to ask at once.
 * `refused`: how many rows did not fit, with some of their shards; `invalid`: shards whose row is not what the table takes.
 */
export type ProjectionApplied = { stale: true } | { stale: false; again: boolean; refused: { n: number; shards: string[] }; invalid: string[] };

/** What the applier writes with (`ctx.db` of the replication applier). */
type ApplierDb = {
  insert(t: string, d: Record<string, unknown>): string;
  replace(id: string, d: Record<string, unknown>): void;
  delete(id: string): void;
  query(t: string): { withIndex(i: string, f: (q: { eq(f: string, x: unknown): unknown }) => unknown): { first(): Record<string, unknown> | null } };
};

const NAMED = 5;

function apply(ctx: Record<string | symbol, unknown>, a: ProjectionApplyArgs, targets: readonly ProjectionDefinition[]): ProjectionApplied {
  const exec = ctx[REPLICA_SQL] as Exec;
  const db = ctx.db as ApplierDb;
  const p = targets.find((x) => x.manifest.id === a.proj);
  const lane = laneOf(exec, a.proj, a.b);
  // One question at a time, so another token means that the table began anew since.
  if (!p || lane.token !== a.ask.token || exec("SELECT epoch FROM _ember_proj_targets WHERE proj = ?", a.proj)[0]?.epoch !== a.epoch) return { stale: true };
  const maxRows = p.manifest.maxRows!;
  const table = projectionTableName(p.name);
  const find = (shard: string) => db.query(table).withIndex("by_shard", (q) => q.eq("shard", shard)).first();
  let total = rowsOf(exec, a.proj);
  let { rows } = lane;
  const count = (n: number) => ((rows += n), (total += n));
  let refused: ProjectionHopRow[] = [];
  const invalid: string[] = [];
  if (!("over" in a.answer)) {
    const drop = (shard: string) => {
      const cur = find(shard);
      if (!cur) return;
      db.delete(cur._id as string);
      count(-1);
    };
    a.answer.gone.forEach(drop);
    const has = new Map(a.answer.rows.map((r) => [r.shard, find(r.shard)]));
    const page = admit(a.answer.rows, (r) => !!has.get(r.shard), maxRows - total);
    ({ refused } = page);
    for (const { shard, value } of page.take) {
      const cur = has.get(shard);
      const doc = { ...(fromJSONValue(value as JSONValue) as Record<string, unknown>), shard };
      try {
        if (!cur) db.insert(table, doc), count(1);
        else {
          const { _id, _creationTime: _at, ...was } = cur;
          // A bucket is asked again after a crash of either side: what is there already is no change for whoever watches the table.
          if (canonicalJson(toJSONValue(was)) !== canonicalJson(toJSONValue(doc))) db.replace(_id as string, doc);
        }
      } catch (e) {
        // In development `value` can change under the same version. The document is checked before anything is written.
        if (!(e instanceof EmberError) || e.code !== "ValidationError") throw e;
        invalid.push(shard);
        drop(shard);
      }
    }
  }
  const next = laneAfter(lane, a.ask, a.answer, { rows, refused: refused.length > 0, full: total >= maxRows, page: HOP_PAGE, aside: a.aside });
  if (canonicalJson(next) !== canonicalJson(lane)) saveLane(exec, a.proj, a.b, next);
  return { stale: false, again: goesOn(next, a.ask, a.answer), refused: { n: refused.length, shards: refused.slice(0, NAMED).map((r) => r.shard) }, invalid };
}

/** `_ember:projectionApply` (the runtime registers it): the only writer of the tables of named targets. Internal. */
export function projectionApplyFunction(projections: () => readonly ProjectionDefinition[]) {
  return registerApplier(
    internalMutationGeneric({
      args: { proj: v.string(), b: v.number(), epoch: v.string(), ask: v.any(), answer: v.any(), aside: v.boolean() },
      handler: (ctx, args) => apply(ctx as unknown as Record<string | symbol, unknown>, args as unknown as ProjectionApplyArgs, targetsOf(projections())),
    }),
  );
}

/** For the operator. `rows` of the table, up to `maxRows`. `short`: some shards were left out, since it was full. `waiting`: buckets that it has not read to the end. */
export type ProjectionTargetStatus = { proj: string; rows: number; maxRows: number; short: boolean; waiting: number };

/** `global:main`'s side of every projection with a named target. */
export class ProjectionTarget {
  readonly byId: ReadonlyMap<string, ProjectionDefinition>;
  private readonly exec: Exec;

  /** `n`, `incarnation`: the bucket layout. */
  constructor(
    driver: SqlDriver,
    projections: readonly ProjectionDefinition[],
    private readonly layout: { n: number; incarnation: string },
  ) {
    this.exec = (sql, ...p) => driver.exec(sql, ...p).rows;
    this.byId = new Map(targetsOf(projections).map((p) => [p.manifest.id, p]));
  }

  /**
   * At a start, in a transaction, after the migration and before the first question. A table that is of another version, layout
   * or history than the code's is emptied with what is known of the buckets, so they are asked for everything. Also one that is empty when it
   * should not be: a migration makes such a table anew.
   */
  open(epoch: string): void {
    for (const s of DDL) this.exec(s);
    for (const r of this.exec("SELECT proj FROM _ember_proj_targets")) if (!this.byId.has(r.proj as string)) this.reset(r.proj as string);
    for (const [id, p] of this.byId) {
      const { version, digest } = p.manifest;
      const key = JSON.stringify([version, digest, this.layout.n, this.layout.incarnation]);
      const cur = this.exec("SELECT key, epoch FROM _ember_proj_targets WHERE proj = ?", id)[0];
      if (cur?.key === key && cur.epoch === epoch && (rowsOf(this.exec, id) === 0 || this.exec(`SELECT 1 AS x FROM ${quoted(p.name)} LIMIT 1`).length)) continue;
      this.exec(`DELETE FROM ${quoted(p.name)}`);
      this.reset(id);
      this.exec("INSERT INTO _ember_proj_targets (proj, key, epoch, round_at, refill_at) VALUES (?, ?, ?, 0, 0)", id, key, epoch);
    }
  }

  private reset(id: string): void {
    this.exec("DELETE FROM _ember_proj_lanes WHERE proj = ?", id);
    this.exec("DELETE FROM _ember_proj_targets WHERE proj = ?", id);
  }

  /** The lanes to ask about without a notice: those that are not at the end of their bucket, and all of them when the last round is too old (`round`). */
  unfinished(at: number): Array<{ proj: string; lanes: number[]; round: boolean }> {
    return [...this.byId.keys()].map((proj) => {
      const round = Math.abs(at - Number(this.exec("SELECT round_at FROM _ember_proj_targets WHERE proj = ?", proj)[0]!.round_at)) > HOP_ROUND_MS;
      const done = new Set(round ? [] : this.exec("SELECT b FROM _ember_proj_lanes WHERE proj = ? AND step = 'follow'", proj).map((r) => Number(r.b)));
      return { proj, round, lanes: Array.from({ length: this.layout.n }, (_, b) => b).filter((b) => !done.has(b)) };
    });
  }

  /** Every bucket has answered since the round began. */
  roundOver(proj: string, at: number): void {
    this.exec("UPDATE _ember_proj_targets SET round_at = ? WHERE proj = ?", at, proj);
  }

  /** The next question to a bucket, or the one of an operator about `shard`. */
  ask(proj: string, b: number, shard?: string): HopAsk {
    const lane = laneOf(this.exec, proj, b);
    return shard === undefined ? askOf(lane, () => this.own(this.byId.get(proj)!, b, lane.at)) : { token: lane.token, names: [shard] };
  }

  /** The table's next shards of this bucket, by name, after `at`. */
  private own(p: ProjectionDefinition, b: number, at: string): string[] {
    const key = `"${keyColumn("by_shard")}"`;
    const out: string[] = [];
    for (let last = at; ; ) {
      const page = this.exec(`SELECT shard FROM ${quoted(p.name)} WHERE ${key} > ? ORDER BY ${key} LIMIT ${10 * HOP_PAGE + 1}`, encodeKey([last])).map((r) => r.shard as string);
      for (const s of page) if (s !== last && partitionOf(s, this.layout.n) === b && out.push(s) === HOP_PAGE) return out;
      if (page.length <= 10 * HOP_PAGE) return out;
      last = page.at(-1)!;
    }
  }

  private room(proj: string): boolean {
    return rowsOf(this.exec, proj) < this.byId.get(proj)!.manifest.maxRows!;
  }

  /** When what was left out is read again (null: nothing was, or there is no room). */
  refillAt(): number | null {
    const at = this.exec("SELECT DISTINCT t.proj, t.refill_at FROM _ember_proj_lanes l JOIN _ember_proj_targets t ON t.proj = l.proj WHERE l.short = 1").filter((r) => this.byId.has(r.proj as string) && this.room(r.proj as string));
    return at.length ? Math.min(...at.map((r) => Number(r.refill_at))) : null;
  }

  /** In a transaction. The lanes that read their bucket once more, since there is room for what they left out. */
  refill(at: number): Array<{ proj: string; b: number }> {
    return [...this.byId.keys()].flatMap((proj) => {
      const short = this.exec("SELECT b FROM _ember_proj_lanes WHERE proj = ? AND short = 1 AND step = 'follow'", proj).map((r) => Number(r.b));
      if (!short.length || !this.room(proj) || !this.exec("UPDATE _ember_proj_targets SET refill_at = ? WHERE proj = ? AND refill_at <= ? RETURNING 1 AS x", at + HOP_REFILL_MS, proj, at).length) return [];
      for (const b of short) saveLane(this.exec, proj, b, refill(laneOf(this.exec, proj, b)));
      return short.map((b) => ({ proj, b }));
    });
  }

  status(): ProjectionTargetStatus[] {
    return [...this.byId].map(([proj, p]) => {
      const r = this.exec("SELECT COALESCE(SUM(rows), 0) AS n, COALESCE(MAX(short), 0) AS short, COALESCE(SUM(step = 'follow'), 0) AS done FROM _ember_proj_lanes WHERE proj = ?", proj)[0]!;
      return { proj, rows: Number(r.n), maxRows: p.manifest.maxRows!, short: Number(r.short) === 1, waiting: this.layout.n - Number(r.done) };
    });
  }
}

/**
 * In the transaction that breaks the history of `global:main` (a restore, data saved halfway): the tables are emptied, whatever code
 * filled them, and no token counts. What was erased since the bookmark does not come back: the buckets do not have it.
 */
export function forgetProjectionTargets(driver: Pick<SqlDriver, "exec">): void {
  const tables = driver.exec("SELECT name FROM sqlite_master WHERE type = 'table'").rows.map((r) => r.name as string);
  for (const t of tables) if ((isProjectionTable(t) && !t.includes("__")) || t === "_ember_proj_targets" || t === "_ember_proj_lanes") driver.exec(`DELETE FROM "${t}"`);
}

/** In the transaction of an import's step, which gives the engine another epoch and leaves these tables as they are. */
export function carryProjectionTargets(driver: Pick<SqlDriver, "exec">, from: string, to: string): void {
  if (driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_proj_targets'").rows.length) driver.exec("UPDATE _ember_proj_targets SET epoch = ? WHERE epoch = ?", to, from);
}
