// Profile sync from an Auth shard at N > 1, the sending side (docs/design/auth-sharding.md §5.2, #217 c5c). Pure SQL over
// the Auth DO's `SqlStorage` (no Cloudflare API: the Node walk runs it over `node:sqlite`); `auth-outbox.ts` calls it.
//
// - **The row** (`recordSync`): taken from the shard's consistent read (`@freecorps/ember-auth`'s `AppSyncShard.read`:
//   the user row and its `uver` in one statement), never from the hook's argument, in the caller's transaction, with
//   the `_ember_auth_user_sev` row naming the queue it travels in (this shard, its outbox `seq`).
// - **Delivery** (`drainTargets`): per target app shard, in order, never parked: a target that fails backs off (up to
//   the outbox's cap) and is retried for as long as its rows exist, and holds only its own rows. The app shard answers
//   the highest `seq` it recorded from this shard; the rows up to it go. A send past its timeout is a failure, and the
//   pass goes on without one that takes longer than a second (`slow-sends.ts`, #597). Every
//   delivery carries the outbox's lineage epoch (#396), which the app shard's mark belongs to; the rows go only when
//   the mark is a row just sent, with the key recorded there (the self-check: else the numbering went backwards under
//   one epoch, and a newer epoch is minted), and a refused epoch is minted past.
// - **The announcement** (`announceLineage`): a newer epoch is sent, without rows, to every app shard this shard sent
//   rows to, so each reconciles at once rather than at its next row (#396 m2).
// - **The restore audit** (`auditUsers`): one page at a time, under a ceiling (review A M2).

import type { InboxAnswer, InboxDelivery, InboxLineage, SyncRowArgs } from "./auth-inbox.ts";
import { batchBytes, keepOpen, OPEN_SENDS, openBytes, openUntil, OUT_BYTES, RETRY_BYTES, roomFor, settled, within as answeredWithin, type Late, type OpenSends, type Settled } from "./slow-sends.ts";

/** A user's state on its home (`@freecorps/ember-auth`'s `SyncRead`): its row and `uver`, or its delete (`uver` while the meta tombstone lasts). */
export type AppSyncRead = { user: Record<string, unknown> & { id: string }; uver: number } | { deleted: true; uver: number | null };

export type StorageSql = { exec(q: string, ...p: unknown[]): { toArray(): Record<string, unknown>[] } };
export interface AppSyncShard {
  self: number;
  n: number;
  /** The Auth shard an id is homed on: an org's replicas come from there alone (#217 c5b2, D-95). */
  homeOf(id: string): number;
  /** D-94: a user's replica fields (physical columns), null, or `stale` while its copy waits for the current spec's. */
  replicaUser(userId: string): Record<string, unknown> | null | "stale";
  /** Re-check B/C: asks Auth shard `k`, the home of `stale` users (bounded, never throwing); answers what it said. */
  askHome(k: number): Promise<string>;
  read(userId: string): AppSyncRead;
}

/** The registered symbol of the Auth class's `AppSyncShard` method (`@freecorps/ember-auth`'s `APP_SYNC`). */
export const APP_SYNC = Symbol.for("ember.auth.appSync");

/** Fields Better Auth keeps private even if a plugin forgets `returned: false`. */
const PRIVATE = new Set(["password", "twoFactorSecret", "backupCodes"]);

/** The user as `internal.users.sync` gets it (N = 1 and N > 1 alike): dates as ms, no private or undefined field. */
export function plainUser(user: Record<string, unknown>): Record<string, unknown> & { id: string } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(user)) {
    if (v === undefined || PRIVATE.has(k)) continue;
    out[k] = v instanceof Date ? v.getTime() : v;
  }
  return out as Record<string, unknown> & { id: string };
}

/** The Auth DO's `_ember_outbox` (`auth-outbox.ts`; here so the Node walk creates the very table). */
export const outboxDDL = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, fn TEXT NOT NULL, shard TEXT NOT NULL,
  event TEXT NOT NULL, args TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
  dead INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL
)`;

/**
 * The `next_at` of a row behind another one to the same target. Only a target's first row (its head) has a due time, so
 * the partial index `<table>_due` holds one entry per waiting target and a pass reads its own targets, never the queue.
 * A runtime from before this one gives a row behind its own time: `drainTargets` corrects those it meets.
 */
export const BEHIND = Number.MAX_SAFE_INTEGER;
/** What a queue to app shards is read by: `(target, seq)`, and the targets by due time (`drainTargets`). */
export const queueIndexes = (table: string): string[] => [
  `CREATE INDEX IF NOT EXISTS "${table}_target" ON "${table}" ("shard", "seq")`,
  `CREATE INDEX IF NOT EXISTS "${table}_due" ON "${table}" ("next_at", "seq") WHERE "next_at" < ${BEHIND}`,
];
/** `next_at` of a new row of `table`, its target bound: 0 (due, never tried) when it is the target's only one. */
export const newRowDue = (table: string): string => `(SELECT CASE WHEN EXISTS (SELECT 1 FROM "${table}" WHERE "shard" = ?) THEN ${BEHIND} ELSE 0 END)`;
/** Profile sync's queue, at N > 1 only: N = 1 reads its rows in `seq` order. */
export const SYNC_OUT_DDL = queueIndexes("_ember_outbox").join(";\n");

/**
 * Records user `id`'s current state for its target (or `o.target`: the audit's), in the caller's transaction. A delete's
 * fields come from `old` (the hook's argument or the journal's row: the user is gone), its `uver` from the meta
 * tombstone. Answers false when there is nothing to send (no state known). Each row names the `seq` of this shard's
 * previous row to the same target (`prev`, #396; 0: none), read from `_ember_auth_user_sev`'s index: an app shard whose
 * mark is above it knows this shard's numbering went backwards under one epoch (`inboxRecord`).
 */
export function recordSync(
  sql: StorageSql,
  shard: AppSyncShard,
  o: { id: string; event: SyncRowArgs["event"]; old?: Record<string, unknown> | null; key: string; fn: string; now: number; plain: (u: Record<string, unknown>) => Record<string, unknown> & { id: string }; target: (u: Record<string, unknown>) => string; to?: string },
): boolean {
  const r = shard.read(o.id);
  let args: SyncRowArgs;
  if ("deleted" in r) {
    if (r.uver === null) return false;
    args = { event: "delete", user: o.plain({ ...(o.old ?? {}), id: o.id }), key: o.key, uver: r.uver, at: o.now };
  } else args = { event: o.event === "delete" ? "update" : o.event, user: o.plain(r.user), key: o.key, uver: r.uver, at: o.now };
  const target = o.to ?? o.target(args.user);
  args.prev = Number(sql.exec(`SELECT MAX("pseq") AS p FROM "_ember_auth_user_sev" WHERE "target" = ? AND "source" = ? AND "kind" = 'profile'`, target, shard.self).toArray()[0]?.p ?? 0);
  sql.exec(`INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ${newRowDue("_ember_outbox")}, ?)`, o.key, o.fn, target, args.event, JSON.stringify(args), target, o.now);
  const seq = Number(sql.exec(`SELECT last_insert_rowid() AS s`).toArray()[0]!.s);
  sql.exec(
    `INSERT INTO "_ember_auth_user_sev" ("userId", "target", "kind", "sev", "source", "pseq") VALUES (?, ?, 'profile', NULL, ?, ?) ON CONFLICT ("userId", "target", "kind") DO UPDATE SET "source" = excluded."source", "pseq" = excluded."pseq"`,
    o.id, target, shard.self, seq,
  );
  return true;
}

/** Users an audit re-sends per page (#217 c5c review A M2): one bounded transaction per page on the Auth shard. */
export const AUDIT_PAGE = 200;
/** Where a paged audit stopped: the last `pseq` it re-sent from, and the ceiling fixed by its first page. */
export interface AuditCursor {
  after: number;
  until: number;
  /** #396: the audit runs from 0 (the app shard's mark was of another lineage of this shard's outbox). */
  all?: boolean;
}
/** One page of an audit: the users re-sent, and the cursor of the next page (null: the audit is done). */
export interface AuditPage {
  sent: number;
  next: AuditCursor | null;
}

/**
 * One page of the users an audit re-sends to `target`: those whose latest row to it from this shard is above the app
 * shard's mark, in `pseq` order, after `after` and at or below `until`. The ceiling (this shard's last `seq` when the
 * audit began) keeps the rows the audit itself writes, and later ordinary rows, out of its pages: each of those is
 * delivered on its own.
 */
export function auditUsers(sql: StorageSql, self: number, target: string, mark: number, page: { after?: number; until?: number; limit?: number } = {}): Array<{ userId: string; pseq: number }> {
  return sql
    .exec(`SELECT "userId", "pseq" FROM "_ember_auth_user_sev" WHERE "target" = ? AND "source" = ? AND "pseq" > ? AND "pseq" <= ? AND "kind" = 'profile' ORDER BY "pseq" LIMIT ?`, target, self, Math.max(mark, page.after ?? 0), page.until ?? Number.MAX_SAFE_INTEGER, page.limit ?? -1)
    .toArray()
    .map((r) => ({ userId: String(r.userId), pseq: Number(r.pseq) }));
}

/** This shard's last outbox `seq` (an audit's ceiling): every `pseq` written so far is at or below it. */
export const lastOutboxSeq = (sql: StorageSql): number => Number(sql.exec(`SELECT COALESCE((SELECT "seq" FROM "sqlite_sequence" WHERE "name" = '_ember_outbox'), 0) AS s`).toArray()[0]?.s ?? 0);

/** #396: what proves the outbox's lineage over (a newer epoch is minted): the self-check, or an app shard's refusal. */
export type LineageEnd = { why: "self-check" } | { why: "refused"; above: string | null };

/** What an app shard answers a delivery: the mark alone (a runtime before #396, or a delivery without lineage), or `InboxAnswer`. */
export type SendAnswer = number | InboxAnswer;

/**
 * The rows `answer` acknowledges, or the end of the lineage it proves (#396). The rows up to the mark go only when the
 * mark is below the first row sent (nothing of this send is acknowledged), or is a row of this send whose key is the one
 * the app shard recorded there (null: a mark adopted from before #396, its row only checked to be there). Any other mark
 * was recorded from another numbering under the same epoch: this shard was restored or rebuilt without a new epoch.
 * The app shard checks the other half (`inboxRecord`: a row whose `prev` is below its mark, refused `rewound`).
 */
function acknowledged(rows: ReadonlyArray<Record<string, unknown>>, answer: SendAnswer): { ack: number } | LineageEnd {
  if (typeof answer === "number") return { ack: answer };
  // `rewound`: the app shard's mark under this very epoch is above this send's chain (`prev`): the self-check, there.
  if ("refused" in answer) return answer.refused === "rewound" ? { why: "self-check" } : { why: "refused", above: answer.epoch };
  const first = Number(rows[0]?.seq ?? Infinity);
  if (answer.mark < first) return { ack: answer.mark };
  const at = rows.find((r) => Number(r.seq) === answer.mark);
  if (!at) return { why: "self-check" };
  if (answer.key !== null && (JSON.parse(String(at.args)) as { key?: unknown }).key !== answer.key) return { why: "self-check" };
  return { ack: answer.mark };
}

/**
 * One of the Auth DO's queues to app shards: profile sync's here, session events' in `auth-session-out.ts` (#235). Each has
 * its own numbering, so its own lineage.
 */
export interface OutQueue {
  /** What a log line calls it. */
  label: string;
  /** Its rows (`outboxDDL`). */
  table: string;
  /** The last row per user and target: the targets an announcement tells, and each one's tip. */
  sev: string;
  /** The rows of `sev` that are this queue's, from Auth shard `source`. */
  mine(source: number): string;
  /** An announcement's `tip` says that every row up to it was taken: a target with rows waiting here gets none (`sessionBehind`). */
  exactTip?: true;
}
export const PROFILE_QUEUE: OutQueue = { label: "profile sync", table: "_ember_outbox", sev: "_ember_auth_user_sev", mine: (source) => `AND "source" = ${Number(source)} AND "kind" = 'profile'` };

/** The first of `rows` that fit in `max` bytes of arguments, at least one: an RPC and its transaction stay bounded. */
function within(rows: Record<string, unknown>[], max: number): Record<string, unknown>[] {
  let bytes = 0;
  const n = rows.findIndex((r) => (bytes += String(r.args).length) > max);
  return n === -1 ? rows : rows.slice(0, Math.max(1, n));
}

/** Targets never tried since they last answered that one pass sends to: past them another pass follows at once. */
export const DRAIN_FRESH = 300;
/**
 * Targets that failed before that one pass tries again, so they never use up a pass. All of them are under way at once: a
 * pass waits for those that hang once, as long as for one send (`Late.waitMs`).
 */
export const DRAIN_RETRIES = 100;
/**
 * Deliveries under way at a time, and the characters of arguments they hold in memory together (one more may start below
 * it; the sends a pass went on without count, `slow-sends.ts`). Healthy app shards are not slowed by it: each acknowledgement
 * is a commit of its own, and that is what a pass waits for.
 */
export const DRAIN_IN_FLIGHT = 100;
export const DRAIN_BYTES = OUT_BYTES;
/** What is left waits this long after a full pass that mostly failed, before the object works on it again. */
export const DRAIN_SPACING_MS = 1_000;
/** When the targets a pass left may be sent to: never tried (`fresh`), or failed before (`retry`). Kept by the caller. */
export interface DrainPace {
  fresh: number;
  retry: number;
}

/**
 * One delivery pass: the due targets, at most `DRAIN_FRESH` + `DRAIN_RETRIES` of them, so many at a time.
 * Answers when the next pass is due (null: nothing queued): at once while more are due, unless this one was full and
 * mostly failed.
 */
export async function drainTargets<A extends { key: string } = SyncRowArgs>(o: {
  sql: StorageSql;
  /** Default: profile sync's. */
  queue?: OutQueue;
  /** Characters of arguments per delivery (a session's resync is a list). Default: `batch` alone bounds it. */
  maxBytes?: number;
  tx: (fn: () => void) => void;
  now: () => number;
  batch: number;
  delay: (attempts: number) => number;
  /** Warned once, when a target's head has failed this many times (it is never parked). */
  warnAfter: number;
  send: (target: string, rows: Array<{ pseq: number; fn: string; args: A }>, lineage?: InboxLineage) => Promise<SendAnswer>;
  /**
   * A send slower than this is a failed attempt (review A m5), whose answer no longer counts (a re-send at or below the app
   * shard's mark is a duplicate there).
   */
  timeoutMs?: number;
  /**
   * #597: the pass goes on without a send slower than `waitMs`, written down as failed and next due past its timeout, so
   * one send per target is ever out whose answer counts. The answer confirms the rows of its own send, by `seq`, and only
   * under the lineage it was sent under (`current`).
   */
  late?: Late & { current(): boolean };
  /** Rows acknowledged and sends failed in this pass, added to (`drain`'s report). */
  counts?: { delivered: number; failed: number };
  /**
   * #396: the outbox's lineage (`auth-outbox.ts`' `outboxEpoch`), sent with every delivery. The `seq` numbers are this
   * lineage's: a restore of the Auth shard or a rebuild of its outbox starts another one.
   */
  lineage?: InboxLineage;
  /** #396: told when an answer proves the lineage over (nothing of that send is deleted; the caller mints and sends again). */
  onEnd?: (end: LineageEnd) => void;
  /** Default: no spacing remembered from one pass to the next. */
  pace?: DrainPace;
}): Promise<number | null> {
  const { sql, queue = PROFILE_QUEUE, pace = { fresh: 0, retry: 0 } } = o;
  const { table } = queue;
  const now = o.now();
  // Due targets of one kind, by the partial index: its entries are heads, but for rows an older runtime left (corrected).
  type Head = { seq: unknown; shard: unknown; attempts: unknown };
  const due = (when: string, limit: number): Head[] =>
    sql
      .exec(`SELECT "seq", "shard", "attempts", (SELECT MIN("seq") FROM "${table}" x WHERE x."shard" = o."shard") AS "head" FROM "${table}" o WHERE "next_at" < ${BEHIND} AND ${when} ORDER BY "next_at", "seq" LIMIT ${limit}`)
      .toArray()
      .filter((h) => h.seq === h.head || (sql.exec(`UPDATE "${table}" SET "next_at" = ${BEHIND} WHERE "seq" = ?`, h.seq), false)) as Head[];
  const fresh = due(`"next_at" = 0`, DRAIN_FRESH);
  // #597: those that failed may hang again, so they start only while there is room for them among the open sends.
  const open: OpenSends = o.late?.open ?? new Set();
  const room = roomFor(open, "retry") ? Math.min(DRAIN_RETRIES, OPEN_SENDS - open.size) : 0;
  const retries = pace.retry > now || !room ? [] : due(`"next_at" > 0 AND "next_at" <= ${Number(now)}`, room);
  const failed = new Set<Head>();
  const deliver = async (h: Head, target: string, rows: Record<string, unknown>[], size: number) => {
    const started = o.now();
    const attempts = Number(h.attempts) + 1;
    const lost = (err: string, at: number) => o.tx(() => sql.exec(`UPDATE ${table} SET attempts = ?, next_at = ?, last_error = ? WHERE seq = ?`, attempts, at, err.slice(0, 500), h.seq));
    const take = (r: Settled<SendAnswer>) => {
      try {
        if (!r.ok) throw r.error;
        const a = acknowledged(rows, r.value);
        if ("why" in a) return o.onEnd?.(a);
        const ack = a.ack;
        if (o.counts) o.counts.delivered += rows.filter((x) => Number(x.seq) <= ack).length;
        o.tx(() => {
          sql.exec(`DELETE FROM ${table} WHERE shard = ? AND seq <= ?`, target, ack);
          sql.exec(`UPDATE ${table} SET attempts = 0, next_at = 0, last_error = NULL WHERE seq = (SELECT MIN(seq) FROM ${table} WHERE shard = ?) AND (attempts > 0 OR next_at > 0)`, target);
        });
      } catch (e) {
        fails(e instanceof Error ? e.message : String(e), o.now() + o.delay(attempts));
      }
    };
    const fails = (err: string, at: number) => {
      if (!failed.has(h)) {
        failed.add(h);
        if (o.counts) o.counts.failed++;
        if (attempts === o.warnAfter) console.warn(`ember: auth ${queue.label} to ${target} has failed ${attempts} times (retried, never parked): ${err}`);
      }
      lost(err, at);
    };
    const sent = settled(async () => {
      const deliveries = rows.map((r) => ({ pseq: Number(r.seq), fn: String(r.fn), args: JSON.parse(String(r.args)) as A }));
      return o.lineage === undefined ? o.send(target, deliveries) : o.send(target, deliveries, o.lineage);
    });
    const timeout = o.timeoutMs ?? Infinity;
    const wait = Math.min(o.late?.waitMs ?? Infinity, timeout);
    const answer = wait === Infinity ? await sent : await answeredWithin(sent, wait);
    if (answer) return take(answer);
    const { late } = o;
    if (!late || wait === timeout) return fails(`no answer within ${wait} ms`, o.now() + o.delay(attempts));
    fails(`no answer within ${wait} ms`, started + timeout + o.delay(attempts));
    const rest = async () => {
      const r = await answeredWithin(sent, started + timeout - o.now());
      if (!r || !late.current()) return;
      take(r);
      await late.then(nextDue());
    };
    keepOpen(late.open, started + timeout, size, Number(h.attempts) ? "retry" : "first", `auth ${queue.label} to ${target}`, rest());
  };
  // When the next pass is due (null: nothing queued).
  const nextDue = (): number | null => {
    const left = (when: string) => sql.exec(`SELECT MIN("next_at") AS m FROM "${table}" WHERE "next_at" < ${BEHIND} AND ${when}`).toArray()[0]?.m as number | null;
    const at = [
      [left(`"next_at" = 0`), pace.fresh],
      [left(`"next_at" > 0`), pace.retry],
    ].flatMap(([m, from]) => (m === null ? [] : [Math.max(Number(m), from!)]));
    return at.length ? Math.min(...at) : null;
  };
  const flying = new Set<Promise<void>>();
  let bytes = 0;
  let broken: { error: unknown } | undefined; // the storage refused an outcome: the pass fails, once nothing is under way
  let [freshHeld, retryHeld] = [false, room < DRAIN_RETRIES && retries.length === room];
  const isRetry = new Set(retries);
  for (const h of [...fresh, ...retries]) {
    const kind = isRetry.has(h) ? "retry" : "first";
    while (flying.size && (flying.size >= DRAIN_IN_FLIGHT || bytes + openBytes(open) >= (kind === "retry" ? RETRY_BYTES : DRAIN_BYTES))) await Promise.race(flying);
    if (broken) break;
    // No room: what is left waits for the first of the open sends to end, never for the pass (which holds the other queues).
    if (!roomFor(open, kind)) {
      if (kind === "retry") retryHeld = true;
      else freshHeld = true;
      continue;
    }
    const target = String(h.shard);
    const rows = within(sql.exec(`SELECT seq, fn, args FROM ${table} WHERE shard = ? ORDER BY seq LIMIT ?`, target, o.batch).toArray(), batchBytes(open, o.maxBytes ?? Infinity));
    const size = rows.reduce((n, r) => n + String(r.args).length, 0);
    bytes += size;
    const sent: Promise<void> = deliver(h, target, rows, size)
      .catch((error: unknown) => void (broken ??= { error }))
      .finally(() => (flying.delete(sent), (bytes -= size)));
    flying.add(sent);
  }
  await Promise.all(flying);
  if (broken) throw broken.error;
  const spaced = (heads: Head[], limit: number) => (heads.length === limit && heads.filter((h) => failed.has(h)).length * 2 > limit ? o.now() + DRAIN_SPACING_MS : 0);
  const held = (yes: boolean) => (yes && open.size ? openUntil(open) : 0);
  pace.fresh = Math.max(held(freshHeld), spaced(fresh, DRAIN_FRESH));
  if (pace.retry <= now) pace.retry = Math.max(held(retryHeld), spaced(retries, DRAIN_RETRIES));
  return nextDue();
}

/** Targets an announcement sends to per pass (each a bounded call, all at once). */
export const ANNOUNCE_PAGE = 50;

/**
 * #396 m2: one page of the announcement of a new lineage: a delivery without rows, carrying `lineage` and the target's
 * `tip` (this shard's last row to it), to each app shard this shard sent profile rows to (`_ember_auth_user_sev`'s
 * targets, after `after`, in order), so each restarts its mark and reconciles the users it holds from this shard now, not
 * at its next row; a `first` epoch, adopted with the mark kept, is refused there when the mark is above the tip (a
 * restore to a point before the shard's first epoch: then it mints again, `self-check`). A target that fails or does not
 * answer in time is answered in `failed`: the caller keeps it and retries it with `only` (#396 re-check, residual 3), since
 * an app shard this shard sends nothing more to would otherwise never learn the epoch. One slower than `late.waitMs` is
 * answered there too, and in `out` (due past its timeout: one send per target is ever out), and `late.told` hears of its answer
 * when it comes before the timeout (#597). Answers the cursor of the next page (null: done; with `only`, always null) and the
 * targets that failed.
 */
export async function announceLineage(o: {
  sql: StorageSql;
  /** Default: profile sync's. */
  queue?: OutQueue;
  /** This Auth shard: each target is told its last row from here (`tip`). */
  source: number;
  after: string;
  lineage: InboxLineage;
  send: (target: string, rows: [], lineage: InboxLineage) => Promise<SendAnswer>;
  timeoutMs: number;
  late?: Omit<Late, "then"> & { current(): boolean; told(target: string): Promise<void> | void };
  onEnd?: (end: LineageEnd) => void;
  limit?: number;
  /** Retries: these targets only (no page, no cursor). */
  only?: string[];
}): Promise<{ after: string | null; failed: string[]; out: string[] }> {
  const limit = o.limit ?? ANNOUNCE_PAGE;
  const { label, table, sev, mine, exactTip } = o.queue ?? PROFILE_QUEUE;
  const failed: string[] = [];
  const out: string[] = [];
  // No table yet (no row ever recorded here): no app shard to tell.
  if (!o.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${sev}'`).toArray().length) return { after: null, failed, out };
  const targets: string[] = o.only ? [...o.only] : [];
  for (let after = o.after; !o.only && targets.length < limit; ) {
    const t = o.sql.exec(`SELECT MIN("target") AS "t" FROM "${sev}" WHERE "target" > ?`, after).toArray()[0]?.t;
    if (t === null || t === undefined) break;
    targets.push((after = String(t)));
  }
  await Promise.all(
    targets.map(async (target) => {
      // Its rows waiting here bring it the epoch themselves; a `tip` above them would read as rows it lost.
      if (exactTip && o.sql.exec(`SELECT 1 FROM ${table} WHERE "shard" = ? LIMIT 1`, target).toArray().length) return;
      const tip = Number(o.sql.exec(`SELECT MAX("pseq") AS p FROM "${sev}" WHERE "target" = ? ${mine(o.source)}`, target).toArray()[0]?.p ?? 0);
      const judge = (answer: SendAnswer) => {
        if (typeof answer === "object" && "refused" in answer) o.onEnd?.(answer.refused === "rewound" ? { why: "self-check" } : { why: "refused", above: answer.epoch });
      };
      const { late } = o;
      const started = Date.now();
      const wait = Math.min(late?.waitMs ?? Infinity, o.timeoutMs);
      const sent = settled(() => o.send(target, [], { ...o.lineage, tip }));
      const r = await answeredWithin(sent, wait);
      if (r?.ok) return judge(r.value);
      failed.push(target);
      const why = r ? (r.error instanceof Error ? r.error.message : String(r.error)) : `no answer within ${wait} ms`;
      console.warn(`ember: auth ${label}: announcing lineage ${o.lineage.epoch} to ${target} failed (retried with a backoff): ${why}`);
      if (r || !late || wait === o.timeoutMs) return;
      out.push(target);
      const rest = async () => {
        const answer = await answeredWithin(sent, started + o.timeoutMs - Date.now());
        if (!answer?.ok || !late.current()) return;
        judge(answer.value);
        await late.told(target);
      };
      keepOpen(late.open, started + o.timeoutMs, 0, "retry", `auth ${label}, the lineage's announcement to ${target}`, rest());
    }),
  );
  return { after: !o.only && targets.length === limit ? targets.at(-1)! : null, failed, out };
}
