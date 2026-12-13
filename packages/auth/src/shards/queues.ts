/**
 * Per-pair queues between Auth shards (docs/design/auth-sharding.md §5.2 "Queues", D-c19, #217 c2): one FIFO per
 * (this shard, target shard), durable in SQLite, deduplicated at the receiver by the sender's sequence number.
 *
 * - **Never parked.** A failed delivery backs off, up to 5 minutes, and is retried for as long as its row exists. A
 *   pair whose head has failed for 10 minutes is reported by `stuckQueues`.
 * - **Per pair.** Each target is drained on its own: a target that is down holds only its own pair.
 * - **General.** A message is any `{ t, ... }` JSON object; the receiver dispatches on `t`. The directory (§5) sends
 *   `confirm`, `cancel` and `release`; later slices add their own kinds.
 *
 * Sequence numbers come from one `AUTOINCREMENT` column, so they increase per pair and are never reused, even after
 * rows are deleted. The receiver keeps the highest one it applied per source, in the same transaction as the apply.
 */
import type { SqlLike } from "../ddl.ts";

export const QUEUE_TABLE = "_ember_auth_queue";
const IN_TABLE = "_ember_auth_queue_in";

export const QUEUE_DDL = [
  `CREATE TABLE IF NOT EXISTS "${QUEUE_TABLE}" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "target" INTEGER NOT NULL, "msg" TEXT NOT NULL, "at" INTEGER NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, "next_at" INTEGER NOT NULL DEFAULT 0, "failing_since" INTEGER, "error" TEXT)`,
  `CREATE INDEX IF NOT EXISTS "${QUEUE_TABLE}_target" ON "${QUEUE_TABLE}" ("target", "seq")`,
  `CREATE TABLE IF NOT EXISTS "${IN_TABLE}" ("source" INTEGER PRIMARY KEY, "seq" INTEGER NOT NULL)`,
];

/** The current time in ms, as SQL (a trigger enqueues a release with it). */
export const SQL_NOW_MS = `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;

/** A queued message: the receiver dispatches on `t`. */
export interface QueueMsg {
  t: string;
  [field: string]: unknown;
}
export interface QueuedMsg {
  seq: number;
  msg: QueueMsg;
}

/** The longest backoff (§5.2: "retries back off to at most 5 minutes"). */
export const MAX_BACKOFF_MS = 300_000;
/** A pair whose head has failed this long is reported (`stuckQueues`). */
export const STUCK_AFTER_MS = 600_000;
/** Messages per delivery RPC. */
const BATCH = 32;

const backoff = (attempts: number) => Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempts - 1, 9));

/** Appends `msg` to the queue for `target`, in the caller's transaction (it commits or rolls back with it). */
export function enqueue(sql: SqlLike, target: number, msg: QueueMsg, now: number): void {
  sql.exec(`INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") VALUES (?, ?, ?)`, target, JSON.stringify(msg), now);
}

/**
 * The pairs a request's own writes (`own`: the queue's sequence ranges its statements appended) queued a message of
 * `kinds` to, each with the last such row: what its end flushes (#217 c5b1).
 */
export function queuedTargets(sql: SqlLike, own: ReadonlyArray<readonly [number, number]>, kinds: readonly string[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const [after, upTo] of own) {
    const rows = sql.exec(`SELECT "target", MAX("seq") AS "s" FROM "${QUEUE_TABLE}" WHERE "seq" > ? AND "seq" <= ? AND json_extract("msg", '$.t') IN (${kinds.map(() => "?").join(", ")}) GROUP BY "target"`, after, upTo, ...kinds);
    for (const r of rows.toArray()) out.set(Number(r.target), Math.max(out.get(Number(r.target)) ?? 0, Number(r.s)));
  }
  return out;
}

/** When the next delivery is due (the earliest head's `next_at`), or null when every queue is empty. */
export function nextQueueDue(sql: SqlLike): number | null {
  const r = sql.exec(`SELECT MIN(q."next_at") AS due FROM "${QUEUE_TABLE}" q WHERE q."seq" = (SELECT MIN("seq") FROM "${QUEUE_TABLE}" WHERE "target" = q."target")`).toArray()[0];
  return r?.due === null || r?.due === undefined ? null : Number(r.due);
}

/**
 * One delivery pass: every pair whose head is due sends up to a batch, in order, all pairs at once. `send` answers
 * the highest sequence number the target applied (its acknowledgement); the rows up to it are deleted. A failure
 * leaves the pair's rows in place and backs its head off. Answers when the next delivery is due. `targets`: only those
 * pairs, due or backing off (a request's flush, #217 c5b1).
 */
export async function drainQueues(o: {
  sql: SqlLike;
  tx: (fn: () => void) => void | Promise<void>;
  now: () => number;
  send: (target: number, batch: QueuedMsg[]) => Promise<number>;
  targets?: readonly number[];
}): Promise<number | null> {
  const { sql } = o;
  const now = o.now();
  // A flush sends its pairs whatever their backoff: a request waits on it, bounded by the deadline (#217 c5b1).
  const heads = sql
    .exec(`SELECT q."target" AS target FROM "${QUEUE_TABLE}" q WHERE q."seq" = (SELECT MIN("seq") FROM "${QUEUE_TABLE}" WHERE "target" = q."target") AND (q."next_at" <= ? OR ?)`, now, o.targets ? 1 : 0)
    .toArray()
    .filter((r) => !o.targets || o.targets.includes(Number(r.target)));
  await Promise.all(
    heads.map(async ({ target }) => {
      const t = Number(target);
      const rows = sql.exec(`SELECT "seq", "msg" FROM "${QUEUE_TABLE}" WHERE "target" = ? ORDER BY "seq" LIMIT ?`, t, BATCH).toArray();
      const batch = rows.map((r) => ({ seq: Number(r.seq), msg: JSON.parse(String(r.msg)) as QueueMsg }));
      try {
        const ack = await o.send(t, batch);
        await o.tx(() => {
          sql.exec(`DELETE FROM "${QUEUE_TABLE}" WHERE "target" = ? AND "seq" <= ?`, t, ack);
          sql.exec(`UPDATE "${QUEUE_TABLE}" SET "attempts" = 0, "next_at" = 0, "failing_since" = NULL, "error" = NULL WHERE "seq" = (SELECT MIN("seq") FROM "${QUEUE_TABLE}" WHERE "target" = ?)`, t);
        });
      } catch (e) {
        const at = o.now();
        const head = batch[0]!.seq;
        const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
        await o.tx(() => {
          const attempts = Number(sql.exec(`SELECT "attempts" FROM "${QUEUE_TABLE}" WHERE "seq" = ?`, head).toArray()[0]?.attempts ?? 0) + 1;
          sql.exec(
            `UPDATE "${QUEUE_TABLE}" SET "attempts" = ?, "next_at" = ?, "failing_since" = COALESCE("failing_since", ?), "error" = ? WHERE "seq" = ?`,
            attempts, at + backoff(attempts), at, error, head,
          );
        });
      }
    }),
  );
  return nextQueueDue(sql);
}

/**
 * The receiving side of one delivery from `source`: each message above the highest sequence number already applied
 * from that source is applied in order, and the mark moves with it, all in the caller's one transaction (`tx`).
 * Answers the mark, which the sender takes as its acknowledgement. A message whose `apply` throws rolls the batch back,
 * and the sender retries it: nothing is skipped.
 *
 * So a message of a kind the receiver does not know (a newer sender during a gradual deploy) blocks its pair, and
 * only that pair, until the receiver's code learns it (review A-7): the pair is reported as stuck, the others drain.
 * A slice that adds a kind (c3+) checks first that every receiver knows it, rather than letting it block the pair.
 */
export async function receive(sql: SqlLike, tx: (fn: () => void) => void | Promise<void>, source: number, batch: readonly QueuedMsg[], apply: (msg: QueueMsg) => void): Promise<number> {
  let mark = 0;
  await tx(() => {
    mark = Number(sql.exec(`SELECT "seq" FROM "${IN_TABLE}" WHERE "source" = ?`, source).toArray()[0]?.seq ?? 0);
    for (const { seq, msg } of batch) {
      if (seq <= mark) continue;
      apply(msg);
      mark = seq;
    }
    sql.exec(`INSERT INTO "${IN_TABLE}" ("source", "seq") VALUES (?, ?) ON CONFLICT ("source") DO UPDATE SET "seq" = MAX("seq", excluded."seq")`, source, mark);
  });
  return mark;
}

/** Messages waiting to leave, every pair (§9's status). */
export const queueDepth = (sql: SqlLike): number => Number(sql.exec(`SELECT COUNT(*) AS "n" FROM "${QUEUE_TABLE}"`).toArray()[0]?.n ?? 0);

/** Pairs whose head has failed for 10 minutes or more (§5.2 `stuckQueues`). */
export function stuckQueues(sql: SqlLike, now: number): Array<{ target: number; since: number; attempts: number; error: string | null }> {
  return sql
    .exec(`SELECT "target", "failing_since", "attempts", "error" FROM "${QUEUE_TABLE}" WHERE "failing_since" IS NOT NULL AND "failing_since" <= ? ORDER BY "target"`, now - STUCK_AFTER_MS)
    .toArray()
    .map((r) => ({ target: Number(r.target), since: Number(r.failing_since), attempts: Number(r.attempts), error: r.error === null ? null : String(r.error) }));
}
