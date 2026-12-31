// `.replicated()` tables, source side (PLAN §22 L5, contracts.md "Replicated tables"), and the shard catalog that
// `global:main` keeps (`ctx.shards`).
//
// - **Catalog** (`_ember_shard_directory`): every shard registers with `global:main` the first time it knows its name
//   (`Shard.registerShard`, one RPC per shard lifetime; retried from the hourly maintenance until it lands). It feeds
//   `ctx.shards.list/fanOut` and the replication targets.
// - **One log, a cursor per target.** A commit in `global:main` that changes a `.replicated()` table appends one row per
//   change to `_ember_bcast_log` in the same transaction (not one per target: a write costs O(1) here, the fan-out is
//   in the drain). Each target shard has a row in `_ember_bcast_targets`: `scan_seq` (how far the drain read the log
//   for it), `last_seq` (the last seq it delivered, the `prev` of the next batch: rows of tables the target's kind does
//   not receive are skipped without a call), backoff and parking as in replication.ts: a parked target gets
//   one more try an hour (#854) and stays parked until one passes. The drain does not wait for these tries
//   (`BroadcastDrain.parked`): a parked target is the likeliest one never to answer.
// - **Delivery** goes to the same `_ember:replicaApply` as the other sources (source name `global:main`): marks per
//   source in the target (exactly once in effect), gap → resync, snapshot pages cut at the log's last seq.
// - **Bootstrap:** a new target arrives with `snapshot = 1` (its registration); a deploy that changes the replicated
//   tables (`replicatedVersion`) resyncs every target, and so does a restore of `global:main` or of the target.
// - **A `global:main` that is back at an earlier time (#853)** without `ember restore`, which asks for the resyncs itself:
//   its numbers went back and the targets' marks did not, so they would skip its next changes. An answer shows it: a mark at
//   a number that this target cannot have been given (`drainBroadcast`). Every target is resynced then, under higher numbers.
// - **GC:** log rows every live target has scanned are deleted at the end of each drain (targets waiting for a
//   snapshot or parked do not hold the log: the snapshot replaces what they missed).

import {
  REPLICATED_SOURCE,
  kindReceivesReplicated,
  receivesReplicated,
  replicatedSnapshot,
  replicatedTablesOf,
  replicatedVersion,
  shardKindOf,
  type ReplicaApplyArgs,
  type ReplicaApplyResult,
  type ReplicaRow,
  type RowChange,
  type SchemaManifest,
  type SqlDriver,
} from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";
import { settled, within } from "./slow-sends.ts";
import { parse, stringify } from "./wire.ts";

/**
 * `global:main`'s legacy shard catalog table.
 * @deprecated Since the bucketed catalog's readers (#218 slice 3, docs/design/catalog.md §15 row 50): a bucketed
 * environment's catalog is the buckets plus this table until `migrate`'s open, so read it through `ctx.shards` or
 * `GET /api/_ember/shards`. The table's semantics are unchanged; removed in a later major.
 */
export const DIRECTORY_TABLE = "_ember_shard_directory";
export const BROADCAST_LOG = "_ember_bcast_log";
export const BROADCAST_TARGETS = "_ember_bcast_targets";
const BROADCAST_META = "_ember_bcast_meta";

export const BROADCAST_DDL = [
  `CREATE TABLE IF NOT EXISTS ${DIRECTORY_TABLE} (shard TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, registered_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ${DIRECTORY_TABLE}_by_kind ON ${DIRECTORY_TABLE} (kind, key)`,
  `CREATE TABLE IF NOT EXISTS ${BROADCAST_LOG} (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, sid TEXT NOT NULL, op TEXT NOT NULL, doc TEXT, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${BROADCAST_TARGETS} (
    target TEXT PRIMARY KEY, kind TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0, scan_seq INTEGER NOT NULL DEFAULT 0,
    snapshot INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
    dead INTEGER NOT NULL DEFAULT 0, last_error TEXT, delivered_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS ${BROADCAST_META} (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];

type Db = Pick<SqlDriver, "exec" | "transaction">;
const rows = (db: Db, sql: string, ...params: Array<string | number | null>) => db.exec(sql, ...params).rows;

export function ensureBroadcastTables(db: Db): void {
  for (const s of BROADCAST_DDL) db.exec(s);
}

/** Drivers whose broadcast tables the drain already created (once per object, not every alarm turn). */
const drainReady = new WeakSet<Db>();

/** The `.replicated()` tables of a manifest, as a set (empty: nothing of this module runs). */
export const replicatedSet = (m: Pick<SchemaManifest, "tables">): ReadonlySet<string> => new Set(replicatedTablesOf(m));

/** What this start of the object knows (#853). A restore of the object starts it again. */
interface Start {
  /**
   * No object before this one sent a target a row above it: `SENT` then, or the log's last number if a version that does not
   * keep it ran last. No `last_seq` was above it.
   */
  from: number;
  /** `SENT` now. Null: not kept, or not by the last version that ran, and the first turn writes `from`. */
  sent: number | null;
  /**
   * The last row of each delivery of this start that a target has not confirmed. A delivery is applied whole or not at all, so
   * the target's mark is one of these numbers or still what it was.
   */
  tried: Map<string, readonly number[]>;
  /** The targets a turn is sending a copy to now. One that is asked for meanwhile takes its target out: it begins after this one. */
  copying: Set<string>;
  /** It asked every target for a restore, so a later sign is not another one. */
  askedAll: boolean;
}
const starts = new WeakMap<Db, Start>();
/**
 * The meta row with a number that no row sent to a target is above, and no target's `last_seq`. Written before the first new
 * row of a turn goes out, and before a copy counts: once a turn as a rule.
 */
const SENT = "sent";
/** Taken before the first row of this start, by its first commit or turn. */
function startOf(db: Db): Start {
  let s = starts.get(db);
  if (!s) {
    const v = rows(db, `SELECT v FROM ${BROADCAST_META} WHERE k = '${SENT}'`)[0]?.v;
    // A target that has more: an earlier version ran since (a rollback), so the number says nothing of what that one sent.
    const sent = v === undefined || rows(db, `SELECT 1 AS x FROM ${BROADCAST_TARGETS} WHERE last_seq > ? LIMIT 1`, Number(v)).length ? null : Number(v);
    starts.set(db, (s = { from: sent ?? currentSeq(db), sent, tried: new Map(), copying: new Set(), askedAll: false }));
  }
  return s;
}
function keepSent(db: Db, start: Start, seq: number): void {
  if (start.sent !== null && seq <= start.sent) return;
  db.exec(`INSERT INTO ${BROADCAST_META} (k, v) VALUES ('${SENT}', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, String(seq));
  start.sent = seq;
}

/** Appends the commit's changes to `.replicated()` tables to the log. Call inside the commit's transaction. */
export function logReplicated(db: Db, tables: ReadonlySet<string>, changes: readonly RowChange[], now = Date.now()): number {
  let n = 0;
  for (const c of changes) {
    if (!tables.has(c.table)) continue;
    if (!n) startOf(db);
    db.exec(`INSERT INTO ${BROADCAST_LOG} (tbl, sid, op, doc, at) VALUES (?, ?, ?, ?, ?)`, c.table, c.id, c.after ? "upsert" : "delete", c.after ? stringify(c.after) : null, now);
    n++;
  }
  return n;
}

/** The last seq the log assigned (deleted rows included): a resync's cut, and a publish turn's (replicated-publish.ts). */
export function currentSeq(db: Db): number {
  const r = rows(db, `SELECT seq FROM sqlite_sequence WHERE name = '${BROADCAST_LOG}'`)[0];
  return r ? Number(r.seq) : 0;
}

/** An answered number from here on is no number of a source. 2^53 is where they stop being exact. */
export const MAX_JUMP = 2 ** 52;
/** No jump goes past it: 2^40 changes are left before 2^53, whatever a target answered. */
const HIGHEST = 2 ** 53 - 2 ** 40;
/** How far the numbers go up after a restore (`id-floor.ts` does the same with ids): above all that the erased time gave. */
export const RESTORE_GAP = 2 ** 32;
/** The numbers of `table` go on at `to`, never back from `last`: its row in `sqlite_sequence` exists only once a change was numbered. */
export function raiseSeq(db: { exec(sql: string, ...params: Array<string | number>): unknown }, table: string, last: number, to: number): void {
  db.exec(`DELETE FROM sqlite_sequence WHERE name = ?`, table);
  db.exec(`INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)`, table, Math.max(last, Math.min(to, HIGHEST)));
}

/** Asks for a full copy to `target` (new target, gap, restore, admin). Clears a parked target. */
function requestSnapshot(db: Db, target: string, now: number): void {
  starts.get(db)?.copying.delete(target);
  db.exec(
    `INSERT INTO ${BROADCAST_TARGETS} (target, kind, snapshot, next_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (target) DO UPDATE SET snapshot = 1, dead = 0, attempts = 0, next_at = excluded.next_at, last_error = NULL`,
    target, shardKindOf(target), now,
  );
}

/**
 * A shard announces itself (its first request, or `resync` after a restore). New in the catalog → `registered`; a kind
 * that receives `.replicated()` tables gets a full copy (`snapshot`) when it is new to the targets or asks for one.
 */
export function registerShard(db: Db, m: Pick<SchemaManifest, "tables">, shard: string, opts: { resync?: boolean; noRow?: boolean; noTarget?: boolean } = {}, now = Date.now()): { registered: boolean; snapshot: boolean } {
  if (!isValidShardName(shard) || shard === REPLICATED_SOURCE) return { registered: false, snapshot: false };
  ensureBroadcastTables(db);
  return db.transaction(() => {
    const kind = shardKindOf(shard);
    // `noRow` (the bucketed catalog's forward and announce, shard.ts `registerShard`): the row is the bucket's.
    const registered = !opts.noRow && rows(db, `INSERT INTO ${DIRECTORY_TABLE} (shard, kind, key, registered_at) VALUES (?, ?, ?, ?) ON CONFLICT (shard) DO NOTHING RETURNING shard`, shard, kind, shard.slice(kind.length + 1), now).length > 0;
    let snapshot = false;
    // `noTarget` (the pull layout, #220 slice 3): the catalog row only; targets pull, `global:main` keeps no target row.
    if (!opts.noTarget && kindReceivesReplicated(m, kind)) {
      const known = rows(db, `SELECT 1 AS x FROM ${BROADCAST_TARGETS} WHERE target = ?`, shard).length > 0;
      if (!known || opts.resync) {
        requestSnapshot(db, shard, now);
        snapshot = true;
      }
    }
    return { registered, snapshot };
  });
}

/**
 * At `global:main`'s boot: when the replicated tables changed since the last boot (a deploy), every target of the new
 * set gets a resync, and targets whose kind receives nothing any more leave. Returns the targets asked to resync. With
 * no `.replicated()` table it forgets everything, so a later deploy that brings them back resyncs every target.
 */
export function syncBroadcastTargets(db: Db, m: Pick<SchemaManifest, "tables">, now = Date.now()): number {
  if (!replicatedTablesOf(m).length) {
    // Nothing replicated (any more): forget the version, the targets and the log, so turning tables on again — even
    // the very same ones — resyncs every target (writes made meanwhile were never logged). No tables: nothing to do.
    if (rows(db, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, BROADCAST_META).length) {
      db.transaction(() => {
        for (const t of [BROADCAST_META, BROADCAST_TARGETS, BROADCAST_LOG]) db.exec(`DELETE FROM ${t}`);
      });
    }
    return 0;
  }
  ensureBroadcastTables(db);
  const version = replicatedVersion(m);
  if (rows(db, `SELECT v FROM ${BROADCAST_META} WHERE k = 'version'`)[0]?.v === version) return 0;
  return db.transaction(() => {
    let n = 0;
    for (const t of rows(db, `SELECT target, kind FROM ${BROADCAST_TARGETS}`)) {
      if (!kindReceivesReplicated(m, String(t.kind))) db.exec(`DELETE FROM ${BROADCAST_TARGETS} WHERE target = ?`, t.target as string);
    }
    // The targets too: a bucketed catalog empties the legacy table.
    for (const r of rows(db, `SELECT shard, kind FROM ${DIRECTORY_TABLE} UNION SELECT target, kind FROM ${BROADCAST_TARGETS}`)) {
      if (!kindReceivesReplicated(m, String(r.kind))) continue;
      requestSnapshot(db, String(r.shard), now);
      n++;
    }
    db.exec(`INSERT INTO ${BROADCAST_META} (k, v) VALUES ('version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, version);
    return n;
  });
}

/** Every target of the catalog asks for a resync (`global:main` restored, admin `{ all: true }`). */
export function resyncAllTargets(db: Db, m: Pick<SchemaManifest, "tables">, now = Date.now()): number {
  ensureBroadcastTables(db);
  return db.transaction(() => {
    let n = 0;
    // The targets too: a bucketed catalog empties the legacy table.
    for (const r of rows(db, `SELECT shard, kind FROM ${DIRECTORY_TABLE} UNION SELECT target, kind FROM ${BROADCAST_TARGETS}`)) {
      if (!kindReceivesReplicated(m, String(r.kind))) continue;
      requestSnapshot(db, String(r.shard), now);
      n++;
    }
    return n;
  });
}

/**
 * `global:main` is back at an earlier time: every target is resynced, and in the same transaction the numbers go up above
 * those of the erased time (`above`: one that a target answered). A delivery of that time that is still under way then finds
 * the target's mark above it, and is skipped; and if this restore is undone outside Ember, the marks show it. Not between two
 * of these from the same point: both go on at the same number.
 */
export function resyncRestoredMain(db: Db, m: Pick<SchemaManifest, "tables">, above = 0): number {
  return db.transaction(() => {
    const n = resyncAllTargets(db, m);
    const last = currentSeq(db);
    raiseSeq(db, BROADCAST_LOG, last, Math.max(last, above) + RESTORE_GAP);
    return n;
  });
}

/** One target asks for a resync (admin endpoint). False: its kind receives no replicated table. */
export function resyncTarget(db: Db, m: Pick<SchemaManifest, "tables">, shard: string, now = Date.now()): boolean {
  if (!isValidShardName(shard) || !kindReceivesReplicated(m, shardKindOf(shard))) return false;
  registerShard(db, m, shard, { resync: true }, now);
  return true;
}

/** A parked target gets its resync again this often (#854), here and in replication.ts: what it was parked for may be over. */
export const PARKED_RETRY_MS = 60 * 60_000;

/** What the try of a parked target waits for one answer. A call without one ends by itself in less, as a rule. */
export const PARKED_ANSWER_MS = 30_000;

/**
 * The drivers whose parked targets are having their tries, one after the other, and the `cut` of the copy on its way: the
 * GC keeps the log after it, which the target reads next.
 */
const parkedTries = new WeakMap<Db, { cut: number | null }>();

/** A target with something to deliver, a parked one too. */
const DUE = `(snapshot = 1 OR EXISTS (SELECT 1 FROM ${BROADCAST_LOG} l WHERE l.seq > t.scan_seq))`;

/** When the drain should run next (null: nothing to deliver). Parked targets that wait for the one being tried: not now. */
export function nextBroadcastAt(db: Db): number | null {
  const parkedFrom = parkedTries.has(db) ? Date.now() + PARKED_ANSWER_MS : 0;
  const r = rows(db, `SELECT MIN(MAX(next_at, dead * ?)) AS at FROM ${BROADCAST_TARGETS} t WHERE ${DUE}`, parkedFrom)[0];
  return r && r.at !== null && r.at !== undefined ? Number(r.at) : null;
}

export type BroadcastTargetRow = {
  target: string;
  kind: string;
  last_seq: number;
  scan_seq: number;
  snapshot: number;
  attempts: number;
  next_at: number;
  dead: number;
  last_error: string | null;
  delivered_at: number | null;
  /** Log rows the drain has not read for this target yet (some may be of tables its kind does not receive). */
  pending: number;
  /** `at` of the oldest log row this target has not read yet (null: none). */
  oldest_at: number | null;
};

/** What `broadcastStatus` answers (the shape of the other sources' `replicaStatus`). */
export interface BroadcastStatus {
  enabled: boolean;
  journal: number;
  seq: number;
  targets: BroadcastTargetRow[];
  next: number | null;
  /** Admin API level 18: the log as the outbox (rows kept, parked targets, oldest row, the last seq). */
  outbox: { seq: number; depth: number; parked: number; oldestAt: number | null };
  /** Attempts before a failing target is resynced (deltas) or parked (a resync). */
  maxAttempts: number;
}

/** The default of `BroadcastOptions.maxAttempts`. */
export const BROADCAST_MAX_ATTEMPTS = 10;

/** The source's state for the admin endpoint (the shape of the other sources' `replicaStatus`). */
export function broadcastStatus(db: Db, o: { target?: string; limit?: number; maxAttempts?: number } = {}): BroadcastStatus {
  ensureBroadcastTables(db);
  const where = o.target !== undefined ? "WHERE t.target = ?" : "";
  const params: Array<string | number> = o.target !== undefined ? [o.target] : [];
  const targets = rows(
    db,
    `SELECT t.*, (SELECT COUNT(*) FROM ${BROADCAST_LOG} l WHERE l.seq > t.scan_seq) AS pending, (SELECT l.at FROM ${BROADCAST_LOG} l WHERE l.seq > t.scan_seq ORDER BY l.seq LIMIT 1) AS oldest_at FROM ${BROADCAST_TARGETS} t ${where} ORDER BY t.dead DESC, t.attempts DESC, t.target LIMIT ?`,
    ...params, o.limit ?? 100,
  ) as unknown as BroadcastTargetRow[];
  const seq = currentSeq(db);
  const log = rows(db, `SELECT COUNT(*) AS n, (SELECT at FROM ${BROADCAST_LOG} ORDER BY seq LIMIT 1) AS oldest FROM ${BROADCAST_LOG}`)[0];
  const parked = rows(db, `SELECT COUNT(*) AS n FROM ${BROADCAST_TARGETS} WHERE dead = 1`)[0];
  const oldest = log?.oldest;
  return {
    enabled: true,
    journal: 0,
    seq,
    targets,
    next: nextBroadcastAt(db),
    outbox: { seq, depth: Number(log?.n ?? 0), parked: Number(parked?.n ?? 0), oldestAt: oldest === null || oldest === undefined ? null : Number(oldest) },
    maxAttempts: o.maxAttempts ?? BROADCAST_MAX_ATTEMPTS,
  };
}

/**
 * A page of `global:main`'s legacy catalog table: shards of `kind` in key order after `cursor`.
 * @deprecated Since the bucketed catalog's readers (#218 slice 3, catalog §15 row 50): it reads the legacy table only,
 * which is not the whole catalog of a bucketed environment; use `ctx.shards.list` or `GET /api/_ember/shards`.
 * Semantics unchanged; removed in a later major.
 */
export function listDirectory(db: Db, kind: string, o: { cursor?: string | null; limit?: number } = {}): { shards: Array<{ shard: string; kind: string; key: string; registeredAt: number }>; next: string | null } {
  ensureBroadcastTables(db);
  const limit = Math.max(1, Math.min(1000, Math.floor(o.limit ?? 100)));
  const page = rows(db, `SELECT shard, kind, key, registered_at FROM ${DIRECTORY_TABLE} WHERE kind = ? AND key > ? ORDER BY key LIMIT ?`, kind, o.cursor ?? "", limit + 1);
  const shards = page.slice(0, limit).map((r) => ({ shard: String(r.shard), kind: String(r.kind), key: String(r.key), registeredAt: Number(r.registered_at) }));
  return { shards, next: page.length > limit ? shards[shards.length - 1]!.key : null };
}

export interface BroadcastOptions {
  /** Delivers one call to `target` (the Shard wires its stub's `mutation` RPC). */
  deliver(target: string, args: ReplicaApplyArgs): Promise<ReplicaApplyResult>;
  /** Attempts before a failing target is resynced (deltas) or parked (a resync). Default 10. */
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Log rows read per call. Default 100. */
  batch?: number;
  /** Rows per resync page. Default 200. */
  pageSize?: number;
  /** Targets served per drain turn. Default 50 (the rest: next turn, right away). */
  targetsPerTurn?: number;
  /** Deliveries in flight at once (one per target). Default 8. */
  concurrency?: number;
  /** Default `PARKED_ANSWER_MS`. */
  parkedAnswerMs?: number;
}

export interface BroadcastDrain {
  delivered: number;
  snapshots: number;
  failed: number;
  /** Log rows deleted (every live target had read them). */
  collected: number;
  next: number | null;
  /** The tries of the parked targets, when this turn began them. The caller keeps the object alive and asks `nextBroadcastAt` again after them. */
  parked: Promise<void> | null;
}

type Target = { target: string; kind: string; last_seq: number; scan_seq: number; snapshot: number; attempts: number };

/** The `at` of the next copy (as `nextResyncAt` in replication.ts): a target refuses a page of an older one that comes late. */
function nextCopyAt(db: Db, above = 0): number {
  const last = Number(rows(db, `SELECT v FROM ${BROADCAST_META} WHERE k = 'resync_at'`)[0]?.v ?? 0);
  const at = Math.max(last + 1, above + 1, Date.now());
  db.exec(`INSERT INTO ${BROADCAST_META} (k, v) VALUES ('resync_at', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, String(at));
  return at;
}

/** One drain turn (the source's alarm). Not reentrant: the caller runs one at a time. */
export async function drainBroadcast(db: Db, m: Pick<SchemaManifest, "tables">, opts: BroadcastOptions): Promise<BroadcastDrain> {
  // Async, so never inside a transaction that could roll the DDL back while it is remembered as done.
  if (!drainReady.has(db)) {
    ensureBroadcastTables(db);
    drainReady.add(db);
  }
  const start = startOf(db);
  if (start.sent === null) keepSent(db, start, start.from);
  const maxAttempts = opts.maxAttempts ?? BROADCAST_MAX_ATTEMPTS;
  const base = opts.backoffBaseMs ?? 1_000;
  const cap = opts.backoffMaxMs ?? 5 * 60_000;
  const batch = opts.batch ?? 100;
  const pageSize = opts.pageSize ?? 200;
  const out: BroadcastDrain = { delivered: 0, snapshots: 0, failed: 0, collected: 0, next: null, parked: null };
  // Per-turn caches, shared by the targets served in this turn. Every commit that changes a `.replicated()` table
  // appends to the log in its transaction (`logReplicated`), so the log's last seq (`cut`) moving is exactly what
  // invalidates them: a snapshot of a kind read at the same cut has the same rows; a log page read from the same
  // `scan_seq` at the same cut has the same rows (GC only runs after the workers). A log row's doc never changes.
  const snapshots = new Map<string, { cut: number; rows: ReturnType<typeof replicatedSnapshot> }>();
  const pages = new Map<number, { cut: number; log: ReturnType<typeof rows> }>();
  const docs = new Map<number, Record<string, unknown>>();
  const due = rows(db, `SELECT target, kind, last_seq, scan_seq, snapshot, attempts FROM ${BROADCAST_TARGETS} t WHERE dead = 0 AND ${DUE} AND next_at <= ? ORDER BY next_at LIMIT ?`, Date.now(), opts.targetsPerTurn ?? 50) as unknown as Target[];

  const decodeDoc = (seq: number, json: string): Record<string, unknown> => {
    let doc = docs.get(seq);
    if (!doc) docs.set(seq, (doc = parse(json) as Record<string, unknown>));
    return doc;
  };

  const fail = (t: Target, err: string) => {
    out.failed++;
    const attempts = t.attempts + 1;
    if (attempts < maxAttempts) {
      db.exec(`UPDATE ${BROADCAST_TARGETS} SET attempts = ?, next_at = ?, last_error = ? WHERE target = ? AND snapshot = ?`, attempts, Date.now() + Math.min(cap, base * 2 ** (attempts - 1)), err, t.target, t.snapshot);
      return;
    }
    if (t.snapshot) {
      console.error(`ember: replicated tables: resync of ${t.target} failed ${attempts} times, parked: ${err}`);
      db.exec(`UPDATE ${BROADCAST_TARGETS} SET attempts = ?, dead = 1, next_at = ?, last_error = ? WHERE target = ?`, attempts, Date.now() + PARKED_RETRY_MS, err, t.target);
      return;
    }
    // Deltas the target keeps refusing: rebuild it from the source's current rows instead.
    console.error(`ember: replicated tables: deltas → ${t.target} failed ${attempts} times; resyncing it: ${err}`);
    db.exec(`UPDATE ${BROADCAST_TARGETS} SET attempts = 0, snapshot = 1, next_at = ?, last_error = ? WHERE target = ?`, Date.now(), err, t.target);
  };

  /** Sends a target its whole copy, and gives the log's seq that it was cut at. */
  const sendCopy = async (t: Pick<Target, "target" | "kind">, deliver = opts.deliver): Promise<number> => {
    // Read and cut in one synchronous step: no commit lands between the rows and `cut`.
    const cut = currentSeq(db);
    let cached = snapshots.get(t.kind);
    if (cached?.cut !== cut) {
      cached = { cut, rows: replicatedSnapshot((sql, ...p) => db.exec(sql, ...p).rows, m, t.kind) };
      snapshots.set(t.kind, cached);
    }
    const all = cached.rows;
    const id = crypto.randomUUID();
    const at = nextCopyAt(db);
    for (let i = 0; i === 0 || i < all.length; i += pageSize) {
      const last = i + pageSize >= all.length;
      const res = await deliver(t.target, { source: REPLICATED_SOURCE, snapshot: { id, at, ...(i === 0 ? { first: true } : {}), rows: all.slice(i, i + pageSize), ...(last ? { end: { cut } } : {}) } });
      if (res.stale) {
        nextCopyAt(db, res.at);
        throw new Error("the target began a later resync");
      }
    }
    return cut;
  };

  /** Null: another copy was asked for while this one was out, which has all that this one has. */
  const snapshot = async (t: Target): Promise<Target | null> => {
    start.copying.add(t.target);
    const sent = await settled(() => sendCopy(t));
    if (!start.copying.delete(t.target)) return null;
    if (!sent.ok) throw sent.error;
    const cut = sent.value;
    start.tried.delete(t.target);
    keepSent(db, start, cut);
    db.exec(`UPDATE ${BROADCAST_TARGETS} SET snapshot = 0, last_seq = ?, scan_seq = ?, attempts = 0, last_error = NULL, delivered_at = ? WHERE target = ?`, cut, cut, Date.now(), t.target);
    out.snapshots++;
    return { ...t, snapshot: 0, attempts: 0, last_seq: cut, scan_seq: cut };
  };

  /**
   * The parked targets that are due, one at a time. Each is put an hour off before its try, so an object that dies during it
   * does not begin again at once. A row that is not parked any more had a resync asked for meanwhile: that one counts.
   */
  const tryParked = async (state: { cut: number | null }) => {
    const deliver: BroadcastOptions["deliver"] = async (target, args) => {
      const ms = opts.parkedAnswerMs ?? PARKED_ANSWER_MS;
      const res = await within(opts.deliver(target, args), ms);
      if (!res) throw new Error(`no answer in ${ms} ms`);
      return res;
    };
    for (;;) {
      const now = Date.now();
      const t = rows(
        db,
        `UPDATE ${BROADCAST_TARGETS} SET next_at = ? WHERE target = (SELECT target FROM ${BROADCAST_TARGETS} WHERE dead = 1 AND next_at <= ? ORDER BY next_at LIMIT 1) RETURNING target, kind, attempts`,
        now + PARKED_RETRY_MS, now,
      )[0] as unknown as Pick<Target, "target" | "kind" | "attempts"> | undefined;
      if (!t) return;
      try {
        // (What `sendCopy` cuts at: nothing is awaited before it does.)
        state.cut = currentSeq(db);
        const cut = await sendCopy(t, deliver);
        keepSent(db, start, cut);
        const { rowsWritten } = db.exec(`UPDATE ${BROADCAST_TARGETS} SET snapshot = 0, dead = 0, last_seq = ?, scan_seq = ?, attempts = 0, next_at = 0, last_error = NULL, delivered_at = ? WHERE target = ? AND dead = 1`, cut, cut, Date.now(), t.target);
        if (rowsWritten) start.tried.delete(t.target);
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        console.error(`ember: replicated tables: resync of ${t.target} failed ${t.attempts + 1} times, still parked: ${err}`);
        db.exec(`UPDATE ${BROADCAST_TARGETS} SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE target = ? AND dead = 1`, Date.now() + PARKED_RETRY_MS, err, t.target);
      } finally {
        state.cut = null;
      }
    }
  };

  /** This turn found that `global:main` was restored: every target waits for its copy, so nothing more is sent. */
  let restored = false;
  /** #853: `t` answered `seq`, or skipped rows up to it, which it was never given: `global:main` is back at an earlier time. */
  const neverGiven = (t: Target, seq: number, what: string) => {
    const usable = Number.isSafeInteger(seq) && seq < MAX_JUMP;
    const all = usable && !start.askedAll;
    console.error(`ember: replicated tables: ${t.target} ${what}: resyncing ${all ? "every target, since global:main may have been restored to an earlier time" : "it"}`);
    if (all) {
      resyncRestoredMain(db, m, seq);
      restored = start.askedAll = true;
      return;
    }
    db.transaction(() => {
      requestSnapshot(db, t.target, Date.now());
      if (usable) raiseSeq(db, BROADCAST_LOG, currentSeq(db), seq);
    });
  };

  const serve = async (t: Target) => {
    if (t.snapshot) {
      try {
        const copied = await snapshot(t);
        if (!copied) return;
        t = copied;
      } catch (e) {
        fail(t, e instanceof Error ? e.message : String(e));
        return;
      }
    }
    // A few batches per turn and target; the rest goes next turn (the alarm comes back at once).
    for (let round = 0; round < 10 && !restored; round++) {
      const cut = currentSeq(db);
      let page = pages.get(t.scan_seq);
      if (page?.cut !== cut) {
        page = { cut, log: rows(db, `SELECT seq, tbl, sid, op, doc FROM ${BROADCAST_LOG} WHERE seq > ? ORDER BY seq LIMIT ?`, t.scan_seq, batch) };
        pages.set(t.scan_seq, page);
      }
      const log = page.log;
      if (!log.length) return;
      const scanned = Number(log[log.length - 1]!.seq);
      const send: ReplicaRow[] = [];
      for (const r of log) {
        const tm = m.tables[String(r.tbl)];
        // A table dropped from the schema, or one this kind does not receive: skipped, no call.
        if (!tm || !receivesReplicated(tm, t.kind)) continue;
        send.push({
          seq: Number(r.seq),
          table: String(r.tbl),
          id: String(r.sid),
          op: r.op === "delete" ? "delete" : "upsert",
          ...(typeof r.doc === "string" ? { doc: decodeDoc(Number(r.seq), r.doc) } : {}),
        });
      }
      if (!send.length) {
        db.exec(`UPDATE ${BROADCAST_TARGETS} SET scan_seq = ? WHERE target = ?`, scanned, t.target);
        t = { ...t, scan_seq: scanned };
        if (log.length < batch) return;
        continue;
      }
      // Where its mark can be: at any row that an object before this one may have sent (`mark` is the last), or at the end of a
      // delivery of this one that got no answer.
      const again = send.filter((r) => r.seq <= start.from).length;
      const mark = again ? send[again - 1]!.seq : t.last_seq;
      const tried = start.tried.get(t.target) ?? [];
      const given = (seq: number) => seq <= mark || tried.includes(seq);
      const sent = Math.max(start.from, mark, ...tried);
      const fresh = send.find((r) => r.seq > sent);
      const last = send[send.length - 1]!.seq;
      let res: ReplicaApplyResult;
      try {
        // Rows of this start that its kind does not receive may have taken the numbers past its mark, so that it would skip nothing: it
        // is asked for its mark, which is the answer to no rows. Once: then its `last_seq` is above `from`.
        if (fresh && fresh.seq > sent + 1 && t.last_seq <= start.from) {
          const { seq } = await opts.deliver(t.target, { source: REPLICATED_SOURCE, prev: t.last_seq, rows: [] });
          if (restored) return;
          if (!given(seq)) return neverGiven(t, seq, `holds seq ${seq}, which it cannot have been given`);
        }
        // All that this turn may send, so that its other deliveries need not write it.
        if (start.sent === null || last > start.sent) keepSent(db, start, currentSeq(db));
        if (last > start.from) start.tried.set(t.target, [...tried.filter((x) => x !== last), last]);
        res = await opts.deliver(t.target, { source: REPLICATED_SOURCE, prev: t.last_seq, rows: send });
      } catch (e) {
        if (!restored) fail(t, e instanceof Error ? e.message : String(e));
        return;
      }
      if (restored) return;
      if (res.resync) {
        console.error(`ember: replicated tables: ${t.target} is behind the source (seq ${res.seq} < ${t.last_seq}): resyncing it`);
        requestSnapshot(db, t.target, Date.now());
        return;
      }
      // (A second try carries at least the rows of the first: no lost answer leaves a mark above its last one.)
      if (res.seq > last) return neverGiven(t, res.seq, `holds seq ${res.seq}, above the ${last} it was given`);
      const skipped = send[res.skipped - 1]?.seq;
      if (skipped !== undefined && !given(skipped)) return neverGiven(t, res.seq, `skipped the rows up to seq ${skipped}, which it cannot have been given`);
      start.tried.delete(t.target);
      // Not if a copy was asked for meanwhile, which counts.
      db.exec(`UPDATE ${BROADCAST_TARGETS} SET last_seq = ?, scan_seq = ?, attempts = 0, last_error = NULL, delivered_at = ? WHERE target = ? AND snapshot = 0`, last, scanned, Date.now(), t.target);
      out.delivered += send.length;
      t = { ...t, last_seq: last, scan_seq: scanned, attempts: 0 };
      if (log.length < batch) return;
    }
  };

  const queue = [...due];
  const workers = Array.from({ length: Math.min(Math.max(1, opts.concurrency ?? 8), queue.length) }, async () => {
    for (let t = queue.shift(); t && !restored; t = queue.shift()) await serve(t);
  });
  await Promise.all(workers);

  // GC: what every live, caught-up target has read (the others get a snapshot, which needs no log).
  const floor = rows(db, `SELECT MIN(scan_seq) AS s FROM ${BROADCAST_TARGETS} WHERE dead = 0 AND snapshot = 0`)[0]?.s;
  const upTo = Math.min(floor === null || floor === undefined ? currentSeq(db) : Number(floor), parkedTries.get(db)?.cut ?? Infinity);
  out.collected = db.exec(`DELETE FROM ${BROADCAST_LOG} WHERE seq <= ?`, upTo).rowsWritten;
  if (!parkedTries.has(db) && rows(db, `SELECT 1 AS x FROM ${BROADCAST_TARGETS} WHERE dead = 1 AND next_at <= ? LIMIT 1`, Date.now()).length) {
    const state = { cut: null };
    parkedTries.set(db, state);
    out.parked = tryParked(state).finally(() => parkedTries.delete(db));
  }
  out.next = nextBroadcastAt(db);
  return out;
}
