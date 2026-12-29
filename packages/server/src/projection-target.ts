// A projection's named target (docs/design/projections.md §2.1, #249 slice B4): the table `projection:<name>` of `global:main`, and
// over SQL how far it came with each index bucket. The decisions are projection-hop.ts, the other side projection-feed.ts. The
// caller sends the questions, one at a time for each bucket and projection, and keeps the alarm.
//
// The table is in every shard's schema, as each table is, and has rows in `global:main` alone: read elsewhere it throws
// `WrongShard`. It is a replica table with an applier of its own, `_ember:projectionApply`.

import { encodeKey, fromJSONValue, toJSONValue, v, type FieldShape, type JSONValue } from "@freecorps/ember-values";
import { canonicalJson } from "./canonical-json.ts";
import type { SqlDriver, SqlRow, SqlValue } from "./driver.ts";
import { isEmberError } from "./errors.ts";
import { shapeHasFiles } from "./files.ts";
import { internalMutationGeneric } from "./functions.ts";
import { partitionOf } from "./hash.ts";
import { keyColumn, readStorage } from "./storage.ts";
import { isTransactionLimit } from "./limits.ts";
import type { ProjectionHopRow } from "./projection-feed.ts";
import { admit, askOf, goesOn, HOP_PAGE, laneAfter, NO_LANE, refill, type HopAnswer, type HopAsk, type HopLane } from "./projection-hop.ts";
import type { ProjectionDefinition } from "./projection.ts";
import { registerApplier, REPLICA_PART, REPLICA_SQL, withReplicas, withTables, type ReplicaTableSpec } from "./replica.ts";
import type { GenericShards, GenericTables, SchemaDefinition, TableManifest } from "./schema.ts";
import { sha256Hex } from "./sha256.ts";

/** What a projection is called in the buckets. */
export const projectionIdOf = (name: string): string => sha256Hex(`projection:${name}`).slice(0, 16);
export const projectionTableName = (name: string): string => `projection:${name}`;
/** Whether a table that the schema does not have is one that a named target left. No other table has such a name. */
export const isProjectionTable = (table: string): boolean => table.startsWith("projection:");

/** How long a full table waits before it reads again what it left out, once it has room. */
export const HOP_REFILL_MS = 60_000;
/**
 * A start asks buckets that it read to the end whether there is more, when the last such check is this old: one that lost its data does
 * not know that it owes. It asks `HOP_TURN` of them, whose turn it is (#711), and all of them when the last to do that was another version.
 */
export const HOP_ROUND_MS = 300_000;
export const HOP_TURN = 2;

/** The table's manifest. Throws when a field of `value` cannot be one of a table. */
export function projectionTableManifest({ manifest: p, value }: Pick<ProjectionDefinition, "manifest" | "value">): TableManifest {
  const bad = (why: string): never => {
    throw new Error(`defineProjection(${JSON.stringify(p.name)}): to: ${why}`);
  };
  if (p.name.includes("__")) bad("a name with __ cannot name a table");
  const fields: Record<string, FieldShape> = { shard: { shape: { kind: "string" }, optional: false } };
  // SQLite does not tell the case of names apart.
  const names = new Map<string, string>();
  for (const [f, x] of Object.entries(value.fields)) {
    const name = f.toLowerCase();
    if (name === "shard" || f.startsWith("_")) bad(`value has a field ${JSON.stringify(f)}, which the table has itself`);
    if (names.has(name)) bad(`the fields ${names.get(name)} and ${f} of value differ only in case, which a table does not tell apart`);
    names.set(name, f);
    // A file is one of the shard that keeps it, where its references are counted.
    if (shapeHasFiles(x.shape)) bad(`value has a v.file() in ${JSON.stringify(f)}: a file is in its own shard, and global:main cannot refer to it. Give its URL, or its id as a v.string()`);
    fields[f] = x;
  }
  for (const f of p.orderBy) if (/^(id|creation_time)$/i.test(f)) bad(`orderBy: ${f} would make an index by_${f}, which every table has: give the field another name`);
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

/**
 * The schema the shards run, from the composed one (`composeApp`): with the replica tables of the auth config and those of the
 * projections. The Worker and the CLI both take it from here, since a deploy tells the versions in service apart by its hash
 * (#502): `ember deploy --wait`, the registry's history, the preflight's plan and the `.e2ee()` allowance.
 */
export function schemaInService<S extends SchemaDefinition<GenericTables, GenericShards>>(composed: S, o: { replicas?: readonly ReplicaTableSpec[] | undefined; projections?: readonly ProjectionDefinition[] | undefined }): S {
  return withProjectionTables(withReplicas(composed, o.replicas), o.projections ?? []);
}

/** Made at the first start that needs them, together. */
export const PROJECTION_TARGET_DDL: readonly string[] = [
  // `layout`: the buckets' that the rows and the tokens are of. The `version` and the value's digest are the table's own, and a migration that changes them deletes
  // these rows. `epoch`: the engine's. `round_at`: when the last check of a start ended (`HOP_ROUND_MS`). `refill_at`: when what was left out may be read again.
  // `turn`: the bucket that the next check begins with. `full_by`: the deploy whose check of all buckets ended last; null: none did.
  "CREATE TABLE IF NOT EXISTS _ember_proj_targets (proj TEXT PRIMARY KEY, layout TEXT NOT NULL, epoch TEXT NOT NULL, round_at REAL NOT NULL, refill_at REAL NOT NULL, turn INTEGER NOT NULL DEFAULT 0, full_by TEXT) WITHOUT ROWID",
  // `HopLane`, per bucket. `error`: why the last question to it, or its answer, came to nothing.
  "CREATE TABLE IF NOT EXISTS _ember_proj_lanes (proj TEXT NOT NULL, b INTEGER NOT NULL, token TEXT, step TEXT NOT NULL, at TEXT NOT NULL, rows INTEGER NOT NULL, short INTEGER NOT NULL, error TEXT, PRIMARY KEY (proj, b)) WITHOUT ROWID",
  // Shards whose row the table cannot take. The name is a tenant's: it goes with the row in the bucket.
  "CREATE TABLE IF NOT EXISTS _ember_proj_invalid (proj TEXT NOT NULL, b INTEGER NOT NULL, shard TEXT NOT NULL, PRIMARY KEY (proj, b, shard)) WITHOUT ROWID",
];
/** Columns that a table from before #711 lacks. An earlier version names the columns that it writes, so it can go on with them. */
const ADDED = [["turn", "INTEGER NOT NULL DEFAULT 0"], ["full_by", "TEXT"]] as const;
/** All that is known of the buckets. */
const KEPT = ["_ember_proj_targets", "_ember_proj_lanes", "_ember_proj_invalid"] as const;

type Exec = (sql: string, ...p: SqlValue[]) => SqlRow[];
const quoted = (name: string): string => `"${projectionTableName(name)}"`;

function laneOf(exec: Exec, proj: string, b: number): HopLane {
  const r = exec("SELECT * FROM _ember_proj_lanes WHERE proj = ? AND b = ?", proj, b)[0];
  return r ? { token: r.token as string | null, step: r.step as HopLane["step"], at: r.at as string, rows: Number(r.rows), short: r.short === 1 } : NO_LANE;
}
const saveLane = (exec: Exec, proj: string, b: number, l: HopLane, error: string | null = null): unknown =>
  exec("INSERT OR REPLACE INTO _ember_proj_lanes (proj, b, token, step, at, rows, short, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", proj, b, l.token, l.step, l.at, l.rows, l.short ? 1 : 0, error);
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
  if ("over" in a.answer) exec("DELETE FROM _ember_proj_invalid WHERE proj = ? AND b = ?", a.proj, a.b);
  else {
    const part = ctx[REPLICA_PART] as <T>(fn: () => T) => T;
    const about = [...a.answer.gone, ...a.answer.rows.map((r) => r.shard)];
    const was = new Set(exec("SELECT shard FROM _ember_proj_invalid WHERE proj = ? AND b = ? AND shard IN (SELECT value FROM json_each(?))", a.proj, a.b, JSON.stringify(about)).map((r) => r.shard as string));
    const has = new Map(about.map((s) => [s, find(s)]));
    const drop = (shard: string) => {
      const cur = has.get(shard);
      if (cur) db.delete(cur._id as string), count(-1);
    };
    a.answer.gone.forEach(drop);
    const put = ({ shard, value }: ProjectionHopRow): boolean => {
      const cur = has.get(shard);
      try {
        const doc = { ...(fromJSONValue(JSON.parse(value) as JSONValue) as Record<string, unknown>), shard };
        part(() => {
          if (!cur) return void db.insert(table, doc);
          const { _id, _creationTime: _at, ...old } = cur;
          // A bucket is asked again after a crash of either side: what is there already is no change for whoever watches the table.
          if (canonicalJson(toJSONValue(old)) !== canonicalJson(toJSONValue(doc))) db.replace(_id as string, doc);
        });
      } catch (e) {
        // A limit of the transaction is not about this row, and the savepoint does not take back what counts for it: every later
        // row would fail too. Nothing of the answer is applied, and the bucket is `failing` with the limit's name.
        if (isEmberError(e) && isTransactionLimit(e.code)) throw e;
        // Any other error is about this row, and the bucket has others: in development `value` can change under the same `version`. An error
        // of the storage comes again at the next statement, and then nothing of the answer is applied.
        invalid.push(shard);
        drop(shard);
        return false;
      }
      if (!cur) count(1);
      return true;
    };
    refused = admit(a.answer.rows, (r) => !!has.get(r.shard), maxRows - total, put);
    for (const s of invalid) if (!was.delete(s)) exec("INSERT INTO _ember_proj_invalid (proj, b, shard) VALUES (?, ?, ?)", a.proj, a.b, s);
    for (const s of was) exec("DELETE FROM _ember_proj_invalid WHERE proj = ? AND b = ? AND shard = ?", a.proj, a.b, s);
  }
  const next = laneAfter(lane, a.ask, a.answer, { rows, refused: refused.length > 0, full: total >= maxRows, page: HOP_PAGE, aside: a.aside });
  if (canonicalJson(next) !== canonicalJson(lane) || exec("SELECT error FROM _ember_proj_lanes WHERE proj = ? AND b = ?", a.proj, a.b)[0]?.error) saveLane(exec, a.proj, a.b, next);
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

/**
 * For the operator. `rows` of the table, up to `maxRows`. `short`: some shards were left out, since it was full. `waiting`: buckets that it has
 * not read to the end. `invalid`: how many shards have a row that the table cannot take, and some of them. `failing`: buckets whose
 * last question came to nothing. `complete`: none of these, so the table has every row that each bucket had when it last asked that one. That
 * is not the same time for all, and no start asks them all but the first late one after a deploy: one that lost its data since is not seen here.
 */
export type ProjectionTargetStatus = {
  proj: string;
  rows: number;
  maxRows: number;
  short: boolean;
  waiting: number;
  invalid: { n: number; shards: string[] };
  failing: Array<{ b: number; error: string }>;
  complete: boolean;
};

/** Buckets that a start asks although it had read them to the end. `turn`: whose turn it is after that. `full`: they are all of them. */
export type HopCheck = { lanes: number[]; turn: number; full: boolean };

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
   * At a start, in a transaction, after the migration and before the first question. A table that is of another layout or history is
   * emptied with what is known of the buckets, so they are asked for everything; also when a part of that is missing. Where the table itself is new, the migration
   * that made it did that (`forgetTargetSql`). Whose turn it is stays, also under another number of buckets.
   */
  open(epoch: string): void {
    // (Looked at first: a start that has nothing to change writes nothing, and "IF NOT EXISTS" counts as a write.)
    const columns = this.exec(KEPT.map((t) => `SELECT '${t}' AS t, name FROM pragma_table_info('${t}')`).join(" UNION ALL "));
    const old = new Set(columns.filter((c) => c.t === KEPT[0]).map((c) => c.name));
    const whole = KEPT.every((t) => columns.some((c) => c.t === t));
    if (!whole) for (const s of PROJECTION_TARGET_DDL) this.exec(s);
    if (old.size) for (const [c, type] of ADDED) if (!old.has(c)) this.exec(`ALTER TABLE _ember_proj_targets ADD COLUMN ${c} ${type}`);
    const layout = JSON.stringify([this.layout.n, this.layout.incarnation]);
    for (const [id, p] of this.byId) {
      const cur = this.exec("SELECT layout, epoch, turn FROM _ember_proj_targets WHERE proj = ?", id)[0];
      if (whole && cur?.layout === layout && cur.epoch === epoch) continue;
      this.exec(`DELETE FROM ${quoted(p.name)}`);
      for (const t of KEPT) this.exec(`DELETE FROM ${t} WHERE proj = ?`, id);
      this.exec("INSERT INTO _ember_proj_targets (proj, layout, epoch, round_at, refill_at, turn) VALUES (?, ?, ?, 0, 0, ?)", id, layout, epoch, Number(cur?.turn ?? 0) % this.layout.n);
    }
  }

  /**
   * At a start, by the deploy `by`: the lanes to ask about without a notice. Always those that are not at the end of their bucket, and those
   * whose last question came to nothing. When the last check is too old also those of `check`: all of them when `by` is not the last that did so, else the next in turn.
   * These come first, and of them those that failed last: behind buckets that do not answer, a start could end before it asks them, every time.
   */
  unfinished(at: number, by: string): Array<{ proj: string; lanes: number[]; check: HopCheck | null }> {
    const { n } = this.layout;
    return [...this.byId.keys()].map((proj) => {
      const t = this.exec("SELECT round_at, turn, full_by FROM _ember_proj_targets WHERE proj = ?", proj)[0]!;
      const full = t.full_by !== by;
      const turn = Number(t.turn);
      const next = Array.from({ length: full ? n : Math.min(HOP_TURN, n) }, (_, i) => (turn + i) % n);
      const check = Math.abs(at - Number(t.round_at)) > HOP_ROUND_MS ? { lanes: next, turn: (turn + next.length) % n, full } : null;
      const known = this.exec("SELECT b, step, error FROM _ember_proj_lanes WHERE proj = ?", proj);
      const failed = new Set(known.filter((l) => l.error !== null).map((l) => Number(l.b)));
      const done = new Set(known.filter((l) => l.step === "follow" && l.error === null).map((l) => Number(l.b)));
      const checked = check?.lanes ?? [];
      const rest = Array.from({ length: n }, (_, b) => b).filter((b) => !done.has(b));
      return { proj, lanes: [...new Set([...checked.filter((b) => !failed.has(b)), ...checked, ...rest])], check };
    });
  }

  /**
   * In a transaction. Every bucket of the check has answered, or its lane says why not (`failed`), and then every start asks it: the turn does not wait
   * for one that cannot be reached. A check that ends before this is made again.
   */
  checked(proj: string, at: number, by: string, { turn, full }: HopCheck): void {
    this.exec("UPDATE _ember_proj_targets SET round_at = ?, turn = ?, full_by = CASE WHEN ? THEN ? ELSE full_by END WHERE proj = ?", at, turn, full ? 1 : 0, by, proj);
  }

  /** The next question to a bucket, or the one of an operator about `shard`. */
  ask(proj: string, b: number, shard?: string): HopAsk {
    const lane = laneOf(this.exec, proj, b);
    return shard === undefined ? askOf(lane, () => this.own(this.byId.get(proj)!, b, lane.at)) : { token: lane.token, names: [shard] };
  }

  /** The table's next shards of this bucket, by name, after `at`. */
  private own(p: ProjectionDefinition, b: number, at: string): string[] {
    const key = `"${keyColumn({ name: "by_shard", fields: ["shard"] }, readStorage(this.exec, projectionTableName(p.name)))}"`;
    const out: string[] = [];
    for (let last = at; ; ) {
      const page = this.exec(`SELECT shard FROM ${quoted(p.name)} WHERE ${key} > ? ORDER BY ${key} LIMIT ${10 * HOP_PAGE + 1}`, encodeKey([last])).map((r) => r.shard as string);
      for (const s of page) if (s !== last && partitionOf(s, this.layout.n) === b && out.push(s) === HOP_PAGE) return out;
      if (page.length <= 10 * HOP_PAGE) return out;
      last = page.at(-1)!;
    }
  }

  /** The projections with room for what some lanes left out, and those lanes. One that has not read its bucket to the end goes on by itself. */
  private short(): Array<{ proj: string; lanes: number[]; at: number }> {
    return [...this.byId].flatMap(([proj, p]) => {
      const lanes = this.exec("SELECT b FROM _ember_proj_lanes WHERE proj = ? AND short = 1 AND step = 'follow'", proj).map((r) => Number(r.b));
      return lanes.length && rowsOf(this.exec, proj) < p.manifest.maxRows! ? [{ proj, lanes, at: Number(this.exec("SELECT refill_at FROM _ember_proj_targets WHERE proj = ?", proj)[0]!.refill_at) }] : [];
    });
  }

  /** When what was left out is read again (null: nothing was, or there is no room). */
  refillAt(): number | null {
    const at = this.short().map((x) => x.at);
    return at.length ? Math.min(...at) : null;
  }

  /** In a transaction. The lanes that read their bucket once more, since there is room for what they left out. */
  refill(at: number): Array<{ proj: string; b: number }> {
    return this.short().filter((x) => x.at <= at).flatMap(({ proj, lanes }) => {
      this.exec("UPDATE _ember_proj_targets SET refill_at = ? WHERE proj = ?", at + HOP_REFILL_MS, proj);
      for (const b of lanes) saveLane(this.exec, proj, b, refill(laneOf(this.exec, proj, b)));
      return lanes.map((b) => ({ proj, b }));
    });
  }

  /** In a transaction. A question to the bucket, or its answer, came to nothing. The next answer that is applied takes this back. */
  failed(proj: string, b: number, error: string): void {
    const cur = this.exec("SELECT error FROM _ember_proj_lanes WHERE proj = ? AND b = ?", proj, b)[0];
    const text = error.slice(0, 200) || "unknown";
    if (cur?.error !== text) saveLane(this.exec, proj, b, laneOf(this.exec, proj, b), text);
  }

  status(): ProjectionTargetStatus[] {
    return [...this.byId].map(([proj, p]) => {
      const r = this.exec("SELECT COALESCE(SUM(rows), 0) AS n, COALESCE(MAX(short), 0) AS short, COALESCE(SUM(step = 'follow'), 0) AS done FROM _ember_proj_lanes WHERE proj = ?", proj)[0]!;
      const invalid = Number(this.exec("SELECT COUNT(*) AS n FROM _ember_proj_invalid WHERE proj = ?", proj)[0]!.n);
      const x = {
        proj,
        rows: Number(r.n),
        maxRows: p.manifest.maxRows!,
        short: Number(r.short) === 1,
        waiting: this.layout.n - Number(r.done),
        invalid: { n: invalid, shards: this.exec("SELECT shard FROM _ember_proj_invalid WHERE proj = ? LIMIT ?", proj, NAMED).map((s) => s.shard as string) },
        failing: this.exec("SELECT b, error FROM _ember_proj_lanes WHERE proj = ? AND error IS NOT NULL ORDER BY b LIMIT ?", proj, NAMED).map((l) => ({ b: Number(l.b), error: l.error as string })),
      };
      return { ...x, complete: !x.short && !x.waiting && !invalid && !x.failing.length };
    });
  }
}

/**
 * In the transaction that breaks the history of `global:main` (a restore, data saved halfway): the tables are emptied, whatever code
 * filled them, and no token counts. What was erased since the bookmark does not come back: the buckets do not have it.
 */
export function forgetProjectionTargets(driver: Pick<SqlDriver, "exec">): void {
  const tables = driver.exec("SELECT name FROM sqlite_master WHERE type = 'table'").rows.map((r) => r.name as string);
  for (const t of tables) if ((isProjectionTable(t) && !t.includes("__")) || (KEPT as readonly string[]).includes(t)) driver.exec(`DELETE FROM "${t}"`);
}

/**
 * For a migration that makes a table anew, or drops it: what goes with its rows, in the same transaction. A token that stayed would say
 * that nothing is missing. Only `global:main` has these tables.
 */
export function forgetTargetSql(driver: Pick<SqlDriver, "exec">, table: string): string[] {
  const id = projectionIdOf(table.slice(projectionTableName("").length));
  return KEPT.filter((t) => driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", t).rows.length).map((t) => `DELETE FROM ${t} WHERE proj = '${id}'`);
}

/** In the transaction of an import's step, which gives the engine another epoch and leaves these tables as they are. */
export function carryProjectionTargets(driver: Pick<SqlDriver, "exec">, from: string, to: string): void {
  if (driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_proj_targets'").rows.length) driver.exec("UPDATE _ember_proj_targets SET epoch = ? WHERE epoch = ?", to, from);
}
