// Cross-shard replication, source side (contracts.md "Cross-shard replication"). A source Durable Object (the Auth DO
// for `auth:*` tables; later `global:main` for `.replicated()` tables and projections) writes one outbox row per change
// and target shard **in the same transaction** as its own write (`enqueueReplica`). Its alarm (`drainReplication`)
// delivers them to `_ember:replicaApply` on each target shard:
//
// - in seq order per target (one delivery in flight per target; a failing target waits with backoff, the others go on);
// - at least once over the wire, exactly once in effect (the target keeps a high-water mark per source and skips what
//   it has already applied);
// - with gap detection: every batch says the last seq the source delivered to that target (`prev`); a target whose
//   mark is lower lost data (a restore, a rebuilt replica table) and answers `resync`;
// - with resyncs (`requestSnapshot`: bootstrap of a new target, gap, admin endpoint): the source reads every row the
//   target should hold, with `cut` = the last seq it had assigned, and sends them in pages; the target replaces its rows
//   and sets its mark to `cut`, so the deltas already queued up to `cut` become no-ops and the later ones apply on top.
//   Snapshot + deltas converge because each delta carries the row as it was when the delta was written (or later).
//
// A delivery without an answer within 10 s counts as failed, but it is no refusal: it never parks, and is counted apart
// (`silent`), with its own backoff. A target that does not answer never holds the others (#597,
// `slow-sends.ts`): the turn goes on after a second, and what is sent to that target goes on beside it. What a late answer
// may confirm: a batch, the rows it carried (by `seq`, which no later change of a row reuses); a resync, only if none was
// asked for since it began (`Chain`). What a late delivery may do at the target: a batch, nothing (its rows are at or below
// the target's mark); a resync older than one that began there after it is refused by its `at`.
//
// A batch that keeps being refused (`maxAttempts`) is parked (`dead = 1`, kept for inspection) and the target is resynced; a
// resync that keeps being refused parks the target until an admin resync (`POST /api/_ember/replicas/resync`).

import type { ReplicaApplyArgs, ReplicaApplyResult, ReplicaSnapshotRow } from "@freecorps/ember-server";
import { guarded, GUARD_DDL, storageKey } from "@freecorps/ember-server/turn-guard";
import { getEmberConfig, isValidShardName, type EmberEnv } from "./config.ts";
import type { Shard } from "./shard.ts";
import { batchBytes, keepOpen, openUntil, roomFor, settled, within, type Late, type OpenSend, type SendKind } from "./slow-sends.ts";
import { askedUpTo, witnessAsk, witnessSays, type WitnessRow } from "./restore-witness.ts";
import { shardStub } from "./stubs.ts";

/** The internal mutation every shard has (createEmberWorker registers it). */
export const REPLICA_APPLY_FN = "_ember:replicaApply";
export const REPLICATION_TABLE = "_ember_replication";
export const REPLICATION_TARGETS = "_ember_replication_targets";

export const REPLICATION_DDL = [
  `CREATE TABLE IF NOT EXISTS ${REPLICATION_TABLE} (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, tbl TEXT NOT NULL, sid TEXT NOT NULL, op TEXT NOT NULL,
    doc TEXT, created_at INTEGER NOT NULL, dead INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS ${REPLICATION_TABLE}_by_target ON ${REPLICATION_TABLE} (target, dead, seq)`,
  `CREATE TABLE IF NOT EXISTS ${REPLICATION_TARGETS} (
    target TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0, snapshot INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, dead INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, delivered_at INTEGER, silent INTEGER NOT NULL DEFAULT 0)`,
];

/** One change for one target, as the source records it. `doc`: the replicated fields (upserts). */
export type ReplicaChange = { target: string; table: string; id: string | number; op: "upsert" | "delete"; doc?: Record<string, unknown> };

/** What the source keeps of its own: `resync_at`, the `at` of its last resync; `witness`, its name (also the Auth outbox's small values). */
export const REPLICATION_META = "_ember_replication_meta";
const META_DDL = `CREATE TABLE IF NOT EXISTS ${REPLICATION_META} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

export interface ReplicationOptions {
  /** Name of the source (the targets' high-water mark key): `"auth"`. */
  source: string;
  /**
   * Every row `target` should hold now, read synchronously from the source's own SQLite (a resync); or `{ wait }`:
   * not yet (the target keeps its rows and its pending changes, and is asked again `snapshotWaitMs` later, never parked).
   */
  snapshot(sql: SqlStorage, target: string): ReplicaSnapshotRow[] | SnapshotWait;
  /** Every target this source should resync after a restore (#602). Default: the ones it has written to. */
  targets?(sql: SqlStorage): string[];
  /** How long a snapshot that answered `{ wait }` first waits before it is asked again; doubled at each wait. Default 1 s. */
  snapshotWaitMs?: number;
  /** The longest of those waits. Default 60 s. */
  snapshotWaitMaxMs?: number;
  /** Attempts before a batch (or a resync) is parked. Default 10. */
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Rows per delivery, of at most 1 MiB together (one row always goes). Default 100. */
  batch?: number;
  /** Rows per resync page. Default 200. */
  pageSize?: number;
  /** A delivery slower than this counts as failed. Default 10 s. */
  timeoutMs?: number;
  /** #597: the turn goes on without a target slower than `waitMs`. Default: it waits for every target. */
  late?: Late;
  /** Targets served per drain turn, those that failed before apart. Default 50 (the rest: next turn, right away). */
  targetsPerTurn?: number;
  /** Deliveries in flight at once (one per target). Default 8. */
  concurrency?: number;
  /**
   * #1011: one target is told of every number before another gets it (`restore-witness.ts`), so that `askWitness` can tell a
   * restore from a start. `unnumbered`: whether a change waits that `snapshot` would read and that has no number yet.
   */
  witness?: { row: WitnessRow; unnumbered(sql: SqlStorage): boolean };
  /** Test hook: what delivers one call (default: the target shard's `mutation` RPC). */
  deliver?: (env: EmberEnv, target: string, args: ReplicaApplyArgs) => Promise<ReplicaApplyResult>;
}

/**
 * A snapshot that cannot be taken yet (#217 c5b2, re-check B). `ask`: whoever can end it (`of`, keys), and how to ask
 * one (`run`, bounded, failing alone), for the wait's report. Each key is asked once per turn, however many targets
 * wait on it, after the turn's deliveries (re-check C m-1).
 */
export type SnapshotWait = { wait: string; ask?: { of: readonly string[]; run: (key: string) => Promise<string> } };

/** The waiting snapshots, per target: since when, how many waits (the backoff), the last report. */
const REPLICATION_WAITS = "_ember_replication_waits";
// Created by the first wait, which only N > 1 answers: N = 1's schema never has it.
const WAITS_DDL = `CREATE TABLE IF NOT EXISTS ${REPLICATION_WAITS} (target TEXT PRIMARY KEY, since INTEGER NOT NULL, waits INTEGER NOT NULL DEFAULT 0, reason TEXT)`;
const hasWaits = (sql: SqlStorage) => sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, REPLICATION_WAITS).toArray().length > 0;

/** Whether `target`'s snapshot waits (its source ends the wait once what it waited for arrives: re-check C nit-2). */
export function snapshotWaits(sql: SqlStorage, target: string): boolean {
  return hasWaits(sql) && sql.exec(`SELECT 1 FROM ${REPLICATION_WAITS} WHERE target = ?`, target).toArray().length > 0;
}

/** How many targets' snapshots wait, since when the oldest, and its report (re-check B: not only `last_error`). */
export function replicationWaits(sql: SqlStorage): { count: number; oldestSince: number | null; oldest: string | null } {
  if (!hasWaits(sql)) return { count: 0, oldestSince: null, oldest: null };
  const r = sql.exec(`SELECT (SELECT COUNT(*) FROM ${REPLICATION_WAITS}) AS n, since, reason FROM ${REPLICATION_WAITS} ORDER BY since, target LIMIT 1`).toArray()[0];
  return r ? { count: Number(r.n), oldestSince: Number(r.since), oldest: r.reason === null ? null : String(r.reason) } : { count: 0, oldestSince: null, oldest: null };
}

export type ReplicationTargetRow = {
  target: string;
  last_seq: number;
  snapshot: number;
  attempts: number;
  next_at: number;
  dead: number;
  last_error: string | null;
  delivered_at: number | null;
  /** Sends in a row that got no answer (#597): they back off, and count for no attempt. */
  silent: number;
  pending: number;
  /** `created_at` of the oldest row still waiting for this target (null: none). */
  oldest_at: number | null;
};

/** The whole outbox of a source, for inspection (admin `GET /api/_ember/replicas`). */
export interface ReplicationOutbox {
  /** The last seq the source assigned (a target's `last_seq` is how far it acknowledged). */
  seq: number;
  /** Rows waiting for delivery, every target. */
  depth: number;
  /** Rows parked (`dead = 1`) after `maxAttempts`, kept for inspection. */
  parked: number;
  /** `created_at` of the oldest waiting row (null: nothing waits). */
  oldestAt: number | null;
}

export function ensureReplicationTables(sql: SqlStorage): void {
  for (const s of [...REPLICATION_DDL, META_DDL, GUARD_DDL]) sql.exec(s); // the guard's too: the drain's transactions create nothing
  // A table from before #597.
  if (!sql.exec(`SELECT 1 FROM pragma_table_info('${REPLICATION_TARGETS}') WHERE name = 'silent'`).toArray().length) sql.exec(`ALTER TABLE ${REPLICATION_TARGETS} ADD COLUMN silent INTEGER NOT NULL DEFAULT 0`);
}

/** Storages whose replication tables the drain already created (once per object, not every alarm turn). */
const drainReady = new WeakSet<SqlStorage>();

/** Records changes for delivery. Call inside the transaction of the source write it reflects. */
export function enqueueReplica(sql: SqlStorage, changes: readonly ReplicaChange[], now = Date.now()): number {
  let n = 0;
  for (const c of changes) {
    if (!isValidShardName(c.target)) {
      console.error(`ember: replication skipped a change for invalid shard ${JSON.stringify(c.target)}`);
      continue;
    }
    sql.exec(
      `INSERT INTO ${REPLICATION_TABLE} (target, tbl, sid, op, doc, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      c.target, c.table, JSON.stringify(c.id), c.op, c.op === "upsert" ? JSON.stringify(c.doc ?? {}) : null, now,
    );
    sql.exec(`INSERT INTO ${REPLICATION_TARGETS} (target, next_at) VALUES (?, ?) ON CONFLICT (target) DO NOTHING`, c.target, now);
    n++;
  }
  return n;
}

/** What is being sent to a target now: over (`live` false) once a resync of it is asked for, which begins after it. */
type Chain = { live: boolean };
/** Per storage (`storageKey`: `requestSnapshot` may be given either of its handles). */
const chains = new WeakMap<object, Map<string, Chain>>();

/** Asks for a full resync of `target` (bootstrap, gap, admin). Clears a parked target. */
export function requestSnapshot(sql: SqlStorage, target: string, now = Date.now()): void {
  const chain = chains.get(storageKey(sql))?.get(target);
  if (chain) chain.live = false;
  sql.exec(
    `INSERT INTO ${REPLICATION_TARGETS} (target, snapshot, next_at) VALUES (?, 1, ?)
     ON CONFLICT (target) DO UPDATE SET snapshot = 1, dead = 0, attempts = 0, silent = 0, next_at = excluded.next_at, last_error = NULL`,
    target, now,
  );
}

/** The last seq the source assigned (deleted rows included): a resync's cut. */
function currentSeq(sql: SqlStorage): number {
  const r = sql.exec(`SELECT seq FROM sqlite_sequence WHERE name = '${REPLICATION_TABLE}'`).toArray()[0];
  return r ? Number(r.seq) : 0;
}

/** An answered number from here on is no number of a source. 2^53 is where they stop being exact. */
const MAX_JUMP = 2 ** 52;
/** No jump goes past it: 2^40 changes are left before 2^53, whatever a target answered. */
const HIGHEST = 2 ** 53 - 2 ** 40;
/** The numbers go on at `to`, never back: its row in `sqlite_sequence` exists only once a change was numbered. */
function raiseSeq(sql: SqlStorage, to: number): void {
  const at = Math.max(currentSeq(sql), Math.min(to, HIGHEST));
  sql.exec(`DELETE FROM sqlite_sequence WHERE name = '${REPLICATION_TABLE}'`);
  sql.exec(`INSERT INTO sqlite_sequence (name, seq) VALUES ('${REPLICATION_TABLE}', ?)`, at);
}

/** How far the numbers go up after a restore (`id-floor.ts` does the same with ids): above all that the erased time gave. */
const RESTORE_GAP = 2 ** 32;
/** The objects that asked every target since their start. A restore starts the object again, so a later sign is not one. */
const allAsked = new WeakSet<object>();
/** The targets of an object that skipped a first try since its start, and were resynced for it. */
const skippedOnce = new WeakMap<object, Set<string>>();

/**
 * #602: this source is back at an earlier time. Every target is resynced, in the usual order, under numbers above those of
 * the erased time (`above`: one that a target answered): a delivery of that time still under way then finds the target's
 * mark above it, and is skipped. Answers how many. `also`: in the same transaction.
 */
export function resyncRestored(sql: SqlStorage, transaction: <T>(f: () => T) => T, targets: () => readonly string[], above = 0, also?: () => void): number {
  const n = transaction(() => {
    const all = new Set(targets());
    for (const t of all) requestSnapshot(sql, t);
    raiseSeq(sql, Math.max(currentSeq(sql), above) + RESTORE_GAP);
    also?.();
    return all.size;
  });
  allAsked.add(storageKey(sql));
  return n;
}

/**
 * The `at` of the source's next resync: above every one it sent (`above`: and every one a target says it had), whatever its
 * clock does, and above those sent before a restore of the source, by the clock.
 */
function nextResyncAt(sql: SqlStorage, above = 0): number {
  const last = Number(sql.exec(`SELECT value FROM ${REPLICATION_META} WHERE key = 'resync_at'`).toArray()[0]?.value ?? 0);
  const at = Math.max(last + 1, above + 1, Date.now());
  sql.exec(`INSERT INTO ${REPLICATION_META} (key, value) VALUES ('resync_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, String(at));
  return at;
}

/** The target that is told every number first (`restore-witness.ts`). */
const witnessOf = (sql: SqlStorage): string | null => {
  const v = sql.exec(`SELECT value FROM ${REPLICATION_META} WHERE key = 'witness'`).toArray()[0]?.value;
  return typeof v === "string" ? v : null;
};
/** Another witness, or none, in the caller's transaction. The one before is owed a number above all it was told: a restore may go back to its time. */
function setWitness(sql: SqlStorage, row: WitnessRow, to: string | null): void {
  const before = witnessOf(sql);
  if (before === to) return;
  if (before !== null) enqueueReplica(sql, [{ target: before, ...row, op: "delete" }]);
  if (to === null) sql.exec(`DELETE FROM ${REPLICATION_META} WHERE key = 'witness'`);
  else sql.exec(`INSERT INTO ${REPLICATION_META} (key, value) VALUES ('witness', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, to);
}
/** Before a turn that tells no witness: the next move of the generation counts as a restore. */
export function dropWitness(storage: DurableObjectStorage, row: WitnessRow): void {
  const { sql, transaction } = guarded(storage, "the Auth object");
  if (witnessOf(sql) !== null) transaction(() => setWitness(sql, row, null));
}

/** How long the witness has to answer. */
const ASK_MS = 2_000;
/**
 * The generation moved: asks the witness whether there was a restore. Before anything is numbered or sent. Null: there was none,
 * and the numbers go on above those of the ask, in one transaction with `also`. Else why a restore cannot be ruled out: then
 * nothing is written here. (An object that dies between the two finds its own ask above its counter: a restore, once.)
 */
export async function askWitness(storage: DurableObjectStorage, env: EmberEnv, opts: ReplicationOptions, also: () => void): Promise<string | null> {
  const { sql, transaction } = guarded(storage, "the Auth object");
  const name = witnessOf(sql);
  const t = name === null ? undefined : sql.exec(`SELECT last_seq, snapshot, dead FROM ${REPLICATION_TARGETS} WHERE target = ?`, name).toArray()[0];
  if (!opts.witness || name === null || !t || Number(t.last_seq) === 0) return "no shard was told of every change";
  // It may have been restored itself, and asks for its rows.
  if (t.snapshot || t.dead) return "the shard to ask waits for its own rows";
  const ask = witnessAsk(opts.witness.row, Number(t.last_seq), currentSeq(sql), HIGHEST);
  if (!ask) return "the numbers have no room left";
  const said = await within(settled(() => delivererOf(opts)(env, name, { source: opts.source, ...ask })), Math.min(ASK_MS, opts.timeoutMs ?? ASK_MS));
  if (!said) return "the shard asked did not answer";
  if (!said.ok) return `the shard asked failed (${said.error instanceof Error ? said.error.message : String(said.error)})`;
  const why = witnessSays(ask, said.value);
  if (why !== null) return why;
  transaction(() => {
    raiseSeq(sql, askedUpTo(ask));
    sql.exec(`UPDATE ${REPLICATION_TARGETS} SET last_seq = ?, delivered_at = ? WHERE target = ?`, askedUpTo(ask), Date.now(), name);
    // Its mark is above the rows that wait for it now, so it would skip them.
    if (sql.exec(`SELECT 1 FROM ${REPLICATION_TABLE} WHERE target = ? AND dead = 0 LIMIT 1`, name).toArray().length) requestSnapshot(sql, name);
    also();
  });
  return null;
}

const delivererOf = (opts: ReplicationOptions): NonNullable<ReplicationOptions["deliver"]> =>
  opts.deliver ??
  (async (e, target, args) => {
    const stub = shardStub(e, getEmberConfig().schema.manifest, target) as unknown as Shard;
    const out = await stub.mutation(target, REPLICA_APPLY_FN, args, null, true);
    if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
    return out.value as ReplicaApplyResult;
  });

/** Characters of rows one delivery carries (one row always goes). */
const BATCH_BYTES = 1024 * 1024;
/** What a list of rows holds in memory, about: its text, and 200 for each row's objects. */
const weigh = (rows: readonly { doc?: unknown }[]): number =>
  rows.reduce((n, r) => n + 200 + (typeof r.doc === "string" ? r.doc.length : Object.values(r.doc ?? {}).reduce<number>((m, v) => m + (typeof v === "string" ? v.length : 8), 0)), 0);

/** The targets whose next send is of this kind (`slow-sends.ts`). */
const OF_KIND: Record<SendKind, string> = {
  first: "attempts = 0 AND silent = 0 AND snapshot = 0",
  retry: "(attempts > 0 OR silent > 0) AND snapshot = 0",
  resync: "snapshot = 1",
};
const kindOf = (t: { snapshot: number; attempts: number; silent: number }): SendKind => (t.snapshot ? "resync" : t.attempts || t.silent ? "retry" : "first");

/** When the drain should run next (null: nothing to deliver). `kind`: for these targets only. */
export function nextReplicationAt(sql: SqlStorage, kind?: SendKind): number | null {
  const r = sql
    .exec(
      `SELECT MIN(next_at) AS at FROM ${REPLICATION_TARGETS} t WHERE dead = 0 ${kind ? `AND ${OF_KIND[kind]}` : ""} AND (snapshot = 1 OR EXISTS (SELECT 1 FROM ${REPLICATION_TABLE} r WHERE r.target = t.target AND r.dead = 0))`,
    )
    .toArray()[0];
  return r && r.at !== null ? Number(r.at) : null;
}

/** Targets with their state (pending rows), for inspection. */
export function replicationTargets(sql: SqlStorage, o: { target?: string; limit?: number } = {}): ReplicationTargetRow[] {
  const where = o.target !== undefined ? "WHERE t.target = ?" : "";
  const params = o.target !== undefined ? [o.target] : [];
  return sql
    .exec(
      `SELECT t.*, (SELECT COUNT(*) FROM ${REPLICATION_TABLE} r WHERE r.target = t.target AND r.dead = 0) AS pending, (SELECT MIN(created_at) FROM ${REPLICATION_TABLE} r WHERE r.target = t.target AND r.dead = 0) AS oldest_at FROM ${REPLICATION_TARGETS} t ${where} ORDER BY t.dead DESC, t.attempts + t.silent DESC, t.target LIMIT ?`,
      ...params, o.limit ?? 100,
    )
    .toArray() as unknown as ReplicationTargetRow[];
}

/** Depth, parked rows, oldest waiting row and the source's seq (one indexed pass over the outbox). */
export function replicationOutbox(sql: SqlStorage): ReplicationOutbox {
  const r = sql.exec(`SELECT COALESCE(SUM(dead = 0), 0) AS depth, COALESCE(SUM(dead = 1), 0) AS parked, MIN(CASE WHEN dead = 0 THEN created_at END) AS oldest FROM ${REPLICATION_TABLE}`).toArray()[0];
  return { seq: currentSeq(sql), depth: Number(r?.depth ?? 0), parked: Number(r?.parked ?? 0), oldestAt: r?.oldest === null || r?.oldest === undefined ? null : Number(r.oldest) };
}

export interface ReplicationDrain {
  delivered: number;
  snapshots: number;
  failed: number;
  /** When to run again (null: nothing left). */
  next: number | null;
  /** The turn's asks (`SnapshotWait.ask`), started after its deliveries: the caller awaits it last. Never rejects. */
  asked: Promise<void> | null;
}

/** A delivery past its timeout. */
class NoAnswer extends Error {}
/** Thrown to a chain that is over (`Chain`): it sends and writes nothing more. */
const OVER = Symbol("over");

export async function drainReplication(storage: DurableObjectStorage, env: EmberEnv, opts: ReplicationOptions): Promise<ReplicationDrain> {
  const { sql, transaction } = guarded(storage, "the Auth object");
  // Async, so never inside a transaction that could roll the DDL back while it is remembered as done.
  if (!drainReady.has(sql)) {
    ensureReplicationTables(sql);
    drainReady.add(sql);
  }
  const maxAttempts = opts.maxAttempts ?? 10;
  const base = opts.backoffBaseMs ?? 1_000;
  const cap = opts.backoffMaxMs ?? 5 * 60_000;
  const batch = opts.batch ?? 100;
  const pageSize = opts.pageSize ?? 200;
  const deliver = delivererOf(opts);
  const now = Date.now();
  type Target = { target: string; last_seq: number; snapshot: number; attempts: number; silent: number };
  const open: Late["open"] = opts.late?.open ?? new Set();
  const room = (kind: SendKind) => roomFor(open, kind);
  const concurrency = opts.concurrency ?? 8;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  // Those that failed before come after the others, at most as many as are served at once: they hold a turn for one wait.
  // One without room is not read, so it takes no other's place.
  const due = (failed: boolean, limit: number) => sql
    .exec(
      `SELECT target, last_seq, snapshot, attempts, silent FROM ${REPLICATION_TARGETS} t WHERE dead = 0 AND ${failed ? "(attempts > 0 OR silent > 0)" : "attempts = 0 AND silent = 0"} ${room("resync") ? "" : "AND snapshot = 0"} AND next_at <= ? AND (snapshot = 1 OR EXISTS (SELECT 1 FROM ${REPLICATION_TABLE} r WHERE r.target = t.target AND r.dead = 0)) ORDER BY next_at LIMIT ?`,
      now, limit,
    )
    .toArray() as Target[];
  const out: ReplicationDrain = { delivered: 0, snapshots: 0, failed: 0, next: null, asked: null };
  // The waits recorded this turn, and the one `run` per key they ask (re-check C m-1).
  const waits: Array<{ target: string; n: number; wait: string; of: readonly string[] }> = [];
  const runs = new Map<string, (key: string) => Promise<string>>();

  const retry = (t: Target, attempts: number, from: number, err: string) =>
    sql.exec(`UPDATE ${REPLICATION_TARGETS} SET attempts = ?, silent = 0, next_at = ?, last_error = ? WHERE target = ?`, attempts, from + Math.min(cap, base * 2 ** (attempts - 1)), err, t.target);
  /** No answer is no refusal: it never parks and counts for no attempt, and its backoff grows by itself. */
  const silent = (t: Target, from: number, err: string) =>
    sql.exec(`UPDATE ${REPLICATION_TARGETS} SET silent = ?, next_at = ?, last_error = ? WHERE target = ?`, t.silent + 1, from + Math.min(cap, base * 2 ** t.silent), err, t.target);
  const fail = (t: Target, e: unknown, seqs: number[]) => {
    out.failed++;
    const err = e instanceof Error ? e.message : String(e);
    if (e instanceof NoAnswer) return void silent(t, Date.now(), err);
    const attempts = t.attempts + 1;
    if (attempts < maxAttempts) return void retry(t, attempts, Date.now(), err);
    if (t.snapshot) {
      console.error(`ember: replication resync of ${t.target} (${opts.source}) failed ${attempts} times, parked: ${err}`);
      sql.exec(`UPDATE ${REPLICATION_TARGETS} SET attempts = ?, dead = 1, last_error = ? WHERE target = ?`, attempts, err, t.target);
      return;
    }
    // A batch the target keeps refusing: park it and rebuild the target from the source's current state instead.
    console.error(`ember: replication rows ${seqs[0]}..${seqs[seqs.length - 1]} → ${t.target} (${opts.source}) failed ${attempts} times, parked; resyncing the target: ${err}`);
    transaction(() => {
      for (const s of seqs) sql.exec(`UPDATE ${REPLICATION_TABLE} SET dead = 1 WHERE seq = ?`, s);
      sql.exec(`UPDATE ${REPLICATION_TARGETS} SET attempts = 0, silent = 0, snapshot = 1, next_at = ?, last_error = ? WHERE target = ?`, Date.now(), err, t.target);
    });
  };

  /** `holds`: what the chain holds in memory while this send is out. */
  type Send = (args: ReplicaApplyArgs, holds: number) => Promise<ReplicaApplyResult>;
  const snapshot = async (t: Target, send: Send) => {
    // Read and cut in one synchronous step: no source write can land between the rows and `cut`. Rows that hold a change
    // with no number yet get one of their own, which the witness is told.
    if (opts.witness?.unnumbered(sql)) raiseSeq(sql, currentSeq(sql) + 1);
    const cut = currentSeq(sql);
    const rows = opts.snapshot(sql, t.target);
    if (!Array.isArray(rows)) {
      // Asked again later, backing off (1 s, 2 s, … up to 60 s), never an attempt: never parked (re-check B m-1).
      const now = Date.now();
      sql.exec(WAITS_DDL);
      const n = Number(sql.exec(`INSERT INTO ${REPLICATION_WAITS} (target, since, reason) VALUES (?, ?, ?) ON CONFLICT (target) DO UPDATE SET waits = waits + 1, reason = excluded.reason RETURNING waits`, t.target, now, rows.wait).toArray()[0]?.waits ?? 0);
      const delay = Math.min(opts.snapshotWaitMaxMs ?? 60_000, (opts.snapshotWaitMs ?? 1_000) * 2 ** Math.min(n, 20));
      sql.exec(`UPDATE ${REPLICATION_TARGETS} SET next_at = ?, last_error = ? WHERE target = ?`, now + delay, rows.wait, t.target);
      if (rows.ask?.of.length) {
        waits.push({ target: t.target, n, wait: rows.wait, of: rows.ask.of });
        for (const k of rows.ask.of) if (!runs.has(k)) runs.set(k, rows.ask.run);
      }
      return false;
    }
    if (!(await cover(t.target, cut))) {
      sql.exec(`UPDATE ${REPLICATION_TARGETS} SET next_at = ? WHERE target = ?`, Date.now(), t.target); // the next turn's
      return false;
    }
    const id = crypto.randomUUID();
    const at = nextResyncAt(sql);
    const holds = weigh(rows);
    for (let i = 0; i === 0 || i < rows.length; i += pageSize) {
      const page = rows.slice(i, i + pageSize);
      const last = i + pageSize >= rows.length;
      const res = await send({ source: opts.source, snapshot: { id, at, ...(i === 0 ? { first: true } : {}), rows: page, ...(last ? { end: { cut } } : {}) } }, holds);
      if (res.stale) {
        nextResyncAt(sql, res.at);
        throw new Error((res.at ?? 0) > at ? `refused as older than a resync that began there since (${at} < ${res.at})` : "refused: the target no longer holds the pages before this one");
      }
    }
    transaction(() => {
      sql.exec(`DELETE FROM ${REPLICATION_TABLE} WHERE target = ? AND seq <= ? AND dead = 0`, t.target, cut);
      sql.exec(
        `UPDATE ${REPLICATION_TARGETS} SET snapshot = 0, last_seq = MAX(last_seq, ?), attempts = 0, silent = 0, last_error = NULL, delivered_at = ? WHERE target = ?`,
        cut, Date.now(), t.target,
      );
      if (hasWaits(sql)) sql.exec(`DELETE FROM ${REPLICATION_WAITS} WHERE target = ?`, t.target);
    });
    out.snapshots++;
    return true;
  };

  /** Everything one turn sends to `t`, in order. Answers whether all of it was confirmed. */
  const serve = async (t: Target, send: Send): Promise<boolean> => {
    if (t.snapshot) {
      try {
        if (!(await snapshot(t, send))) return false;
      } catch (e) {
        if (e === OVER) return false;
        if (hasWaits(sql)) sql.exec(`DELETE FROM ${REPLICATION_WAITS} WHERE target = ?`, t.target); // failing, not waiting
        fail(t, e, []);
        return false;
      }
      t.snapshot = t.attempts = t.silent = 0;
      t.last_seq = Number(sql.exec(`SELECT last_seq FROM ${REPLICATION_TARGETS} WHERE target = ?`, t.target).toArray()[0]?.last_seq ?? 0);
    }
    // A few batches per turn and target; whatever is left goes next turn (the alarm comes back at once).
    for (let round = 0; round < 10; round++) {
      const all = sql
        .exec(`SELECT seq, tbl, sid, op, doc FROM ${REPLICATION_TABLE} WHERE target = ? AND dead = 0 ORDER BY seq LIMIT ?`, t.target, batch)
        .toArray();
      if (!all.length) return true;
      let holds = 0;
      const max = batchBytes(open, BATCH_BYTES);
      const past = all.findIndex((r) => (holds += weigh([r])) > max);
      const rows = past === -1 ? all : all.slice(0, Math.max(1, past));
      holds = weigh(rows);
      const seqs = rows.map((r) => Number(r.seq));
      // The highest number the target can have from here: the last confirmed, or one that waits (sent before, or not). Before the
      // send, since a change written while it is out has a higher one.
      const waiting = all.length < batch ? all[all.length - 1]!.seq : sql.exec(`SELECT MAX(seq) AS seq FROM ${REPLICATION_TABLE} WHERE target = ? AND dead = 0`, t.target).one().seq;
      const given = Math.max(t.last_seq, Number(waiting));
      const firstTry = !t.attempts && !t.silent;
      if (!(await cover(t.target, seqs[seqs.length - 1]!))) return true; // the next turn's
      let res: ReplicaApplyResult;
      try {
        res = await send({
          source: opts.source,
          prev: t.last_seq,
          rows: rows.map((r) => ({
            seq: Number(r.seq),
            table: String(r.tbl),
            id: JSON.parse(String(r.sid)) as string | number,
            op: r.op === "delete" ? ("delete" as const) : ("upsert" as const),
            ...(typeof r.doc === "string" ? { doc: JSON.parse(r.doc) as Record<string, unknown> } : {}),
          })),
        }, holds);
      } catch (e) {
        if (e !== OVER) fail(t, e, seqs);
        return false;
      }
      if (res.resync) {
        console.error(`ember: replication target ${t.target} (${opts.source}) is behind the source (seq ${res.seq} < ${t.last_seq}): resyncing it`);
        requestSnapshot(sql, t.target);
        return false;
      }
      const last = seqs[seqs.length - 1]!;
      // #602: a number this source never gave this target (its own mark, not the counter, which other targets' changes move).
      if (res.seq > given) {
        const usable = Number.isSafeInteger(res.seq) && res.seq < MAX_JUMP;
        const all = usable && !allAsked.has(storageKey(sql));
        console.error(`ember: replication target ${t.target} (${opts.source}) holds seq ${res.seq}, above the ${given} it was given: resyncing ${all ? "every target, since the source may have been restored to an earlier time" : "it"}`);
        if (all) resyncRestored(sql, transaction, () => [...(opts.targets?.(sql) ?? sql.exec(`SELECT target FROM ${REPLICATION_TARGETS}`).toArray().map((r) => String(r.target))), t.target], res.seq);
        else transaction(() => {
          if (usable) raiseSeq(sql, res.seq);
          requestSnapshot(sql, t.target);
        });
        return false;
      }
      // Rows it says it had, at their first try: the mark of an erased time, which the numbers here have passed since, or this
      // object died between a delivery and its confirmation. Once per target and start: after a resync its mark is ours.
      if (firstTry && res.skipped > 0) {
        const key = storageKey(sql);
        const once = skippedOnce.get(key) ?? new Set<string>();
        skippedOnce.set(key, once);
        if (!once.has(t.target)) {
          once.add(t.target);
          console.error(`ember: replication target ${t.target} (${opts.source}) skipped ${res.skipped} rows at their first try: resyncing it`);
          requestSnapshot(sql, t.target);
          return false;
        }
      }
      transaction(() => {
        sql.exec(`DELETE FROM ${REPLICATION_TABLE} WHERE target = ? AND seq <= ? AND dead = 0`, t.target, last);
        sql.exec(`UPDATE ${REPLICATION_TARGETS} SET last_seq = ?, attempts = 0, silent = 0, last_error = NULL, delivered_at = ? WHERE target = ?`, last, Date.now(), t.target);
      });
      out.delivered += rows.length;
      t.last_seq = last;
      t.attempts = t.silent = 0;
      if (all.length < batch && rows.length === all.length) return true;
    }
    return true;
  };

  const underWay = chains.get(storageKey(sql)) ?? new Map<string, Chain>();
  chains.set(storageKey(sql), underWay);
  /** `serve`, which the turn waits for, or, past `late.waitMs`, goes on without. */
  const turnOf = async (t: Target): Promise<void> => {
    const chain: Chain = { live: true };
    underWay.set(t.target, chain);
    const kind = kindOf(t);
    let left: OpenSend | null = null;
    let size = 0;
    // Not due again while the turn goes on without it: each delivery has its own timeout.
    const hold = () => {
      const until = Date.now() + timeoutMs;
      silent(t, until, `no answer within ${opts.late!.waitMs} ms`);
      if (left) [left.until, left.size] = [until, size];
      return until;
    };
    const send: Send = async (args, holds) => {
      if (!chain.live) throw OVER;
      size = holds;
      if (left) hold();
      const r = await within(settled(() => deliver(env, t.target, args)), timeoutMs);
      if (!chain.live) throw OVER;
      if (!r) throw new NoAnswer(`no answer within ${timeoutMs} ms`);
      if (!r.ok) throw r.error;
      return r.value;
    };
    const served = serve(t, send).finally(() => {
      if (underWay.get(t.target) === chain) underWay.delete(t.target);
    });
    const { late } = opts;
    if (!late) return void (await served);
    if ((await within(served, late.waitMs)) !== null) return;
    // Over: a resync was asked for meanwhile, and is due now. This one writes nothing more.
    if (!chain.live) return void served.catch(() => {});
    const rest = async () => {
      if ((await served) && chain.live) sql.exec(`UPDATE ${REPLICATION_TARGETS} SET next_at = ? WHERE target = ?`, Date.now(), t.target);
      await late.then(nextReplicationAt(sql));
    };
    left = keepOpen(late.open, hold(), size, kind, `replication to ${t.target} (${opts.source})`, rest());
  };

  // ---- the witness (#1011, `restore-witness.ts`)
  /** Up to where numbers may leave for the other targets: what the witness confirmed; all of them when none could be told. */
  let told = opts.witness ? 0 : Infinity;
  /** The targets being served, and those that are to be, this turn. */
  const serving = new Set<string>();
  let queue: Target[] = [];
  const HEALTHY = "dead = 0 AND attempts = 0 AND silent = 0 AND next_at <= ?";
  const healthy = (target: string): Target | undefined => sql.exec(`SELECT target, last_seq, snapshot, attempts, silent FROM ${REPLICATION_TARGETS} WHERE target = ? AND ${HEALTHY}`, target, Date.now()).toArray()[0] as Target | undefined;
  /** A target that can be one: the last to confirm something, which this turn does not serve. */
  const candidate = (): string | null => {
    const all = sql.exec(`SELECT target FROM ${REPLICATION_TARGETS} WHERE ${HEALTHY} ORDER BY snapshot, delivered_at DESC LIMIT ?`, Date.now(), concurrency + 1).toArray();
    return (all.find((r) => !serving.has(String(r.target)))?.target as string | undefined) ?? null;
  };
  /** The witness confirms a number above every one given so far. One that does not is changed for another, once. */
  const tell = async (row: WitnessRow): Promise<void> => {
    for (let i = 0; i < 2; i++) {
      const now = witnessOf(sql);
      const name = now !== null && healthy(now) ? now : candidate();
      if (name === null) break;
      transaction(() => {
        setWitness(sql, row, name);
        enqueueReplica(sql, [{ target: name, ...row, op: "delete" }]);
      });
      const upTo = currentSeq(sql);
      queue = queue.filter((t) => t.target !== name);
      await turnOf(healthy(name)!);
      const has = sql.exec(`SELECT last_seq FROM ${REPLICATION_TARGETS} WHERE target = ? AND snapshot = 0`, name).toArray()[0];
      if (has && Number(has.last_seq) >= upTo) return void (told = Number(has.last_seq));
    }
    // Nobody waits for a witness that fails: the others get their changes, and the next move of the generation counts as a restore.
    transaction(() => setWitness(sql, row, null));
    told = Infinity;
  };
  let telling: Promise<void> | null = null;
  let over = false;
  /**
   * Before `target` is sent the number `n`: whether it may be. What the witness itself is sent, it is told by that. A send that
   * goes on after its turn tells nobody: the next turn does, and two at once would send the witness the same rows.
   */
  const cover = async (target: string, n: number): Promise<boolean> => {
    while (told < n && witnessOf(sql) !== target) {
      if (over) return false;
      await (telling ??= tell(opts.witness!.row).finally(() => (telling = null)));
    }
    return true;
  };
  if (opts.witness) {
    const name = witnessOf(sql);
    const w = name === null ? undefined : healthy(name);
    if (w && !w.snapshot) told = w.last_seq;
    // Before the others start, so that none of them waits for it on its own time. Nothing to tell when only the witness is served.
    if (currentSeq(sql) > told && [...due(false, 2), ...due(true, 2)].some((t) => t.target !== name)) await tell(opts.witness.row);
  }

  queue = [...due(false, opts.targetsPerTurn ?? 50), ...due(true, concurrency)];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      if (!room(kindOf(t))) continue;
      serving.add(t.target);
      await turnOf(t).finally(() => serving.delete(t!.target));
    }
  });
  await Promise.all(workers);
  while (telling) await telling;
  over = true;
  // Those there is no room for wait for the first of the open sends to end.
  const nexts = (room("resync") ? [undefined] : (["first", "retry", "resync"] as const)).flatMap((kind) => {
    const at = nextReplicationAt(sql, kind);
    return at === null ? [] : [!kind || room(kind) ? at : Math.max(at, openUntil(open))];
  });
  out.next = nexts.length ? Math.min(...nexts) : null;
  if (waits.length) out.asked = ask(sql, waits, runs);
  return out;
}

/**
 * Each key asked once (its `run` bounds itself and fails alone), every waiting target's report written as its answers
 * come: only while it is the same wait (the waits row's count, and the target still on that wait's error), so a
 * snapshot taken, failed or requested meanwhile keeps its own state (re-check C m-1, nit-1).
 */
async function ask(sql: SqlStorage, waits: ReadonlyArray<{ target: string; n: number; wait: string; of: readonly string[] }>, runs: ReadonlyMap<string, (key: string) => Promise<string>>): Promise<void> {
  const said = new Map<string, Promise<string>>();
  for (const [k, run] of runs) said.set(k, run(k).catch((e: unknown) => `${k}: asking failed (${e instanceof Error ? e.message : String(e)})`));
  await Promise.all(
    waits.map(async (w) => {
      const report = `${w.wait}; ${(await Promise.all(w.of.map((k) => said.get(k)!))).join("; ")}`;
      if (!hasWaits(sql)) return;
      // One synchronous step: the target still on this wait's error (no snapshot taken or requested since) and the
      // waits row still at this wait's count, or neither report is written.
      const same = sql
        .exec(`UPDATE ${REPLICATION_TARGETS} SET last_error = ? WHERE target = ? AND snapshot = 1 AND last_error = ? AND EXISTS (SELECT 1 FROM ${REPLICATION_WAITS} WHERE target = ? AND waits = ?) RETURNING 1`, report, w.target, w.wait, w.target, w.n)
        .toArray().length > 0;
      if (same) sql.exec(`UPDATE ${REPLICATION_WAITS} SET reason = ? WHERE target = ?`, report, w.target);
    }),
  );
}
