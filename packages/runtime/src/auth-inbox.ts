// Profile sync on an app shard at N Auth shards (docs/design/auth-sharding.md §5.2, §15 rows 26, 29, 31, #217 c5c): the
// per-user inbox, never parked. Pure SQL over the shard's driver (no Cloudflare API): `shard.ts` runs it, and the Node
// walk runs it over `node:sqlite`.
//
// - **Record** (`inboxRecord`): a delivery from Auth shard `source` is written here in a transaction that runs no app
//   code, and acknowledged with the highest `pseq` recorded from that source (`_ember_auth_inbox_hw`, which moves only
//   with the insert): a re-send at or below it is a duplicate. The pair's queue never waits on app code.
// - **Apply** (`inboxPick`, `inboxApplied`): per user, the newest `uver` present, under `_ember_auth_sync`'s check in
//   the app mutation's own transaction: a row not newer than the last applied one is dropped (a delete leaves a
//   tombstone with its `uver`, kept 30 days), so an older row never overwrites a newer one and a late row never
//   re-creates a deleted user. Profile sync never waits for a gap: `uver` has gaps by design.
// - **A late row** (its commit on the home more than 7 days ago, when a tombstone it should meet may be gone) is not
//   applied as it came: the user's home answers its current state (`inboxReconciled`), applied under the same check.
// - **A failing subscriber** backs off that user only (`inboxFailed`); after 10 failures the user's newest row is
//   reported (`inboxStuck`) until it succeeds, a newer row supersedes it, or an operator skips it (`inboxSkip`).
// - **A row it cannot order** (no `uver`: review A B1) is recorded for its user to be reconciled; nothing behind waits.
// - **After a restore** the audit is owed from the marks recorded with the bookmark restored (`inboxAuditOwed`, B2).
// - **The source's lineage** (#396): a row carries its Auth shard's outbox epoch. A row of another epoch than the mark's
//   (the Auth shard was restored, or its outbox rebuilt: its `seq` and `uver` may have gone backwards) restarts the mark
//   in that epoch and reconciles every user held from that source through its home (`inboxLineage`).

import type { SqlDriver } from "@freecorps/ember-server";

type Sql = Pick<SqlDriver, "exec">;

/** What a profile row carries: `internal.users.sync`'s arguments, plus its `uver` and its commit time on the home. */
export interface SyncRowArgs {
  event: "create" | "update" | "delete";
  user: Record<string, unknown> & { id: string };
  key: string;
  uver: number;
  at: number;
}
/** One row of a delivery: its source's outbox sequence, the mutation it runs, its arguments. */
export interface InboxDelivery {
  pseq: number;
  fn: string;
  args: SyncRowArgs;
  /**
   * #396: the source's outbox lineage epoch, stamped by its sender on every row (`drainTargets`). Absent from an Auth
   * shard before it: the row is ordered by `pseq` against the mark as before.
   */
  epoch?: string;
}
/** An inbox row, as `inboxPick` answers it. */
export interface InboxRow extends InboxDelivery {
  source: number;
  attempts: number;
}

/** §5.2: a row committed longer ago than this is reconciled through its home. */
export const LATE_MS = 7 * 86_400_000;
/** §15 row 26: a delete tombstone (and a recorded skip) is kept this long. */
export const SYNC_TOMBSTONE_MS = 30 * 86_400_000;
/** §5.2: a user's newest row is reported after this many failures. */
export const STUCK_AFTER = 10;

/**
 * The inbox's tables, created whole the first time an Auth shard delivers (`Shard.hasInbox` checks only
 * `_ember_auth_inbox`, so a table or column added here later reaches no inbox that already exists: `inboxUpgrade` adds
 * the columns #396 added to an inbox created before them).
 */
export const INBOX_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_inbox" ("source" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, "userId" TEXT NOT NULL, "uver" INTEGER NOT NULL, "fn" TEXT NOT NULL, "args" TEXT NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, "next_at" INTEGER NOT NULL DEFAULT 0, "failing_since" INTEGER, "error" TEXT, PRIMARY KEY ("source", "pseq")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_inbox_user" ON "_ember_auth_inbox" ("userId", "uver")`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_inbox_due" ON "_ember_auth_inbox" ("next_at")`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_inbox_hw" ("source" INTEGER PRIMARY KEY, "pseq" INTEGER NOT NULL, "epoch" TEXT)`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_sync" ("userId" TEXT PRIMARY KEY, "uver" INTEGER NOT NULL, "deleted" INTEGER NOT NULL, "at" INTEGER NOT NULL, "source" INTEGER) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sync_deleted" ON "_ember_auth_sync" ("at") WHERE "deleted" = 1`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_bookmark_marks" ("bookmark" TEXT PRIMARY KEY, "at" INTEGER NOT NULL, "marks" TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_skips" ("userId" TEXT NOT NULL, "kind" TEXT NOT NULL, "event" TEXT NOT NULL, "uver" INTEGER NOT NULL, "at" INTEGER NOT NULL, "error" TEXT)`,
];

/**
 * #396's columns on an inbox created before them (v0.11.0): the mark's epoch (`_ember_auth_inbox_hw.epoch`, null: no
 * epoch seen yet) and the source a user's applied row came from (`_ember_auth_sync.source`, null: applied before, so
 * reconciled at any source's new epoch until a row of its own applies). Idempotent; run outside a transaction.
 */
export function inboxUpgrade(sql: Sql): void {
  const has = (table: string, column: string) => sql.exec(`SELECT 1 AS x FROM pragma_table_info('${table}') WHERE "name" = ?`, column).rows.length > 0;
  if (!has("_ember_auth_inbox_hw", "epoch")) sql.exec(`ALTER TABLE "_ember_auth_inbox_hw" ADD COLUMN "epoch" TEXT`);
  if (!has("_ember_auth_sync", "source")) sql.exec(`ALTER TABLE "_ember_auth_sync" ADD COLUMN "source" INTEGER`);
}

/**
 * The `uver` of a row recorded to be reconciled (#217 c5c review A B1): a row whose user is known but whose content is
 * not a profile row this shard can order (no `uver`, no commit time, an unknown event). Picked first and dated 0, so it
 * is late: the user's home answers its current state (`inboxReconciled`), applied under the usual check. Never stored
 * as a synced `uver`.
 */
export const RECONCILE_UVER = Number.MAX_SAFE_INTEGER;
const EVENTS = new Set(["create", "update", "delete"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A delivered row as this shard records it (`json`: its stored `args`), or null when it names no user (nothing to apply
 * it to). Content no profile row can have (args JSON cannot hold, as a BigInt or a cycle: only a hand-made RPC carries
 * them, review B nit 1) is recorded to be reconciled like any row this shard cannot order.
 */
function checkedRow(source: number, r: InboxDelivery): { userId: string; uver: number; fn: string; json: string } | null {
  const a: unknown = r.args;
  const user = isObject(a) ? a.user : undefined;
  const id = isObject(user) ? user.id : undefined;
  if (typeof id !== "string" || id === "") return null;
  const fn = typeof r.fn === "string" ? r.fn : "";
  const args = a as SyncRowArgs;
  if (Number.isSafeInteger(args.uver) && args.uver > 0 && args.uver < RECONCILE_UVER && Number.isFinite(args.at) && EVENTS.has(args.event) && typeof args.key === "string") {
    try {
      return { userId: id, uver: args.uver, fn, json: JSON.stringify(args) };
    } catch {
      // Not JSON: reconciled below.
    }
  }
  const key = typeof args.key === "string" ? args.key : `malformed:${source}:${r.pseq}`;
  return { userId: id, uver: RECONCILE_UVER, fn, json: JSON.stringify({ event: "update", user: { id }, key, uver: RECONCILE_UVER, at: 0 } satisfies SyncRowArgs) };
}

/**
 * Records a delivery from `source` (in the caller's transaction) and answers the acknowledgement: the source's mark.
 * Never refuses a row for its content: a row it cannot order is recorded for its user to be reconciled, and one that
 * names no user (or is no row at all) is reported and passed over, so nothing behind it waits (#217 c5c review A B1).
 * `rows` come in ascending `pseq`, as the only sender sends them (`drainTargets`: ascending `seq`): a row at or below
 * the mark is one already recorded (a resend), so a lower `pseq` after a higher one in one delivery would be passed
 * over (review B nit 2). That holds within one lineage of the source's outbox: a row of another epoch than the mark's
 * switches to it first (`inboxLineage`), and the mark answered is that epoch's (#396). A row without an epoch (an Auth
 * shard before #396) is ordered against the mark whatever its epoch.
 */
export function inboxRecord(sql: Sql, source: number, rows: readonly InboxDelivery[]): number {
  const hw = sql.exec(`SELECT "pseq", "epoch" FROM "_ember_auth_inbox_hw" WHERE "source" = ?`, source).rows[0];
  let mark = Number(hw?.pseq ?? 0);
  let epoch = typeof hw?.epoch === "string" ? hw.epoch : null;
  for (const r of rows) {
    if (!isObject(r as unknown) || !Number.isSafeInteger(r.pseq)) continue;
    const e = typeof r.epoch === "string" && r.epoch !== "" ? r.epoch : null;
    if (e !== null && e !== epoch) {
      // The first row from this source here starts its lineage; any other mark was another lineage's (#396).
      if (hw) inboxLineage(sql, source, epoch, e, typeof r.fn === "string" ? r.fn : "");
      epoch = e;
      mark = 0;
    }
    if (r.pseq <= mark) continue;
    mark = r.pseq;
    const c = checkedRow(source, r);
    if (!c) {
      console.error(`ember: auth inbox: row ${r.pseq} from Auth shard ${source} names no user; passed over`);
      continue;
    }
    if (c.uver === RECONCILE_UVER) console.error(`ember: auth inbox: row ${r.pseq} from Auth shard ${source} for user ${c.userId} is not a profile row this shard can order; reconciled through the user's home`);
    // A row of a user backing off waits with the user's other rows: deliveries never pace a failing subscriber.
    sql.exec(
      `INSERT INTO "_ember_auth_inbox" ("source", "pseq", "userId", "uver", "fn", "args", "next_at") VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX("next_at") FROM "_ember_auth_inbox" WHERE "userId" = ?), 0))`,
      source, r.pseq, c.userId, c.uver, c.fn, c.json, c.userId,
    );
  }
  // Read in this transaction: the mark only rises in one epoch, and restarts with a new one.
  sql.exec(`INSERT INTO "_ember_auth_inbox_hw" ("source", "pseq", "epoch") VALUES (?, ?, ?) ON CONFLICT ("source") DO UPDATE SET "pseq" = excluded."pseq", "epoch" = excluded."epoch"`, source, mark, epoch);
  return mark;
}

/**
 * #396: a new lineage epoch of `source`'s outbox (a point-in-time restore of that Auth shard, or its outbox rebuilt):
 * its `seq` and its users' `uver` may have gone backwards, so neither the mark nor the applied `uver` of a user it sent
 * can be trusted any more. In the transaction that records the row:
 * - the mark restarts at 0 in the new epoch (the caller);
 * - every user held from `source` (with rows waiting from it, or applied from it, or applied before the source was
 *   recorded: `source` null) gets one row to be reconciled through its home (`RECONCILE_UVER`, dated 0, as a row this
 *   shard cannot order), in place of the rows from `source` waiting (their numbers are the old lineage's);
 * - their applied `uver` is reset to 0, so the home's answer applies whatever the old lineage had applied (a delete
 *   keeps its tombstone, `deleted` = 1: a reconciled delete then applies without running the app again, `inboxPick`).
 * Each row's key names this switch (`lineage:<source>:<nonce>:<userId>`): an answer read for an earlier one is not
 * applied to it (`inboxReconciled`). Markers are numbered below every `pseq` from `source` waiting here (the rows they replace are the rest).
 */
function inboxLineage(sql: Sql, source: number, from: string | null, to: string, fn: string): void {
  const base = Math.min(0, Number(sql.exec(`SELECT MIN("pseq") AS m FROM "_ember_auth_inbox" WHERE "source" = ?`, source).rows[0]?.m ?? 0));
  const key = `lineage:${source}:${crypto.randomUUID()}:`;
  sql.exec(
    `INSERT INTO "_ember_auth_inbox" ("source", "pseq", "userId", "uver", "fn", "args", "next_at")
     SELECT ?1, ?2 - ROW_NUMBER() OVER (ORDER BY u."userId"), u."userId", ?3, ?4,
       json_object('event', 'update', 'user', json_object('id', u."userId"), 'key', ?5 || u."userId", 'uver', ?3, 'at', 0),
       COALESCE((SELECT MAX(i."next_at") FROM "_ember_auth_inbox" i WHERE i."userId" = u."userId"), 0)
     FROM (SELECT "userId" FROM "_ember_auth_inbox" WHERE "source" = ?1 UNION SELECT "userId" FROM "_ember_auth_sync" WHERE "source" = ?1 OR "source" IS NULL) u`,
    source, base, RECONCILE_UVER, fn, key,
  );
  sql.exec(`DELETE FROM "_ember_auth_inbox" WHERE "source" = ? AND "pseq" >= ?`, source, base);
  sql.exec(`UPDATE "_ember_auth_sync" SET "uver" = 0 WHERE "source" = ? OR "source" IS NULL`, source);
  const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_inbox" WHERE "source" = ?`, source).rows[0]?.n ?? 0);
  console.warn(`ember: auth inbox: Auth shard ${source}'s outbox has a new lineage (epoch ${from ?? "none"} → ${to}: a restore of that shard, or its outbox rebuilt); its mark restarts and the ${n} users held from it are reconciled through their homes`);
}

/** The marks per source (what an audit after a restore sends). */
export function inboxMarks(sql: Sql): Record<number, number> {
  return Object.fromEntries(sql.exec(`SELECT "source", "pseq" FROM "_ember_auth_inbox_hw"`).rows.map((r) => [Number(r.source), Number(r.pseq)]));
}

/**
 * The restore audit's marks travel with the bookmarks (#217 c5c review A B2). The marks read before a bookmark is taken
 * are at or below the marks inside its state (they only rise in one timeline), so a restore of that bookmark asks every
 * Auth shard from them: never from the marks the restored shard holds when `restoreFinish` runs, which a delivery
 * between its restart and the finish may already have raised past rows the restore lost.
 */
export function inboxNoteBookmark(sql: Sql, bookmark: string, at: number, marks: Record<number, number>): void {
  sql.exec(`INSERT OR IGNORE INTO "_ember_auth_bookmark_marks" ("bookmark", "at", "marks") VALUES (?, ?, ?)`, bookmark, at, JSON.stringify(marks));
}

/** The marks recorded with each bookmark here (`bookmarks()` hands them to the restore with the rows). */
export function inboxBookmarkMarks(sql: Sql): Map<string, Record<number, number>> {
  return new Map(sql.exec(`SELECT "bookmark", "marks" FROM "_ember_auth_bookmark_marks"`).rows.map((r) => [String(r.bookmark), JSON.parse(String(r.marks)) as Record<number, number>]));
}

/** The restore audit owed (meta `auth_audit`): the marks to ask from, the Auth shards left to ask, the next try. */
export interface InboxAudit {
  /**
   * Set by the restore that owes it (review B M-B). An alarm turn writes its answers back only into the audit it read:
   * a restore that owed another audit while the turn awaited the Auth shards keeps that audit whole.
   */
  id: string;
  marks: Record<number, number>;
  left: number[];
  /** When the next Auth shard is due: the earliest of theirs. */
  at: number;
  /** M2: per Auth shard still asked, the cursor of its next page (absent: its first page). */
  after?: Record<number, { after: number; until: number }>;
  /** Per Auth shard whose last call failed: its failures in a row and its next try (review B m-C: each backs off alone). */
  retry?: Record<number, { tries: number; at: number }>;
}

/**
 * The audit a restore of `bookmark` owes, in its applied transaction: from the marks recorded with that bookmark
 * (`rows`, the bookmark rows the restore carried), else 0 for every Auth shard (each re-sends every user it sent here).
 * An audit the restored state still owes is kept, never overwritten (review A m1): an Auth shard it had left to ask is
 * asked from the lower of the two marks. `id` is new (review B M-B).
 */
export function inboxAuditOwed(n: number, rows: ReadonlyArray<{ bookmark: string; inbox?: Record<number, number> }>, bookmark: string, owed: InboxAudit | null, id: string): InboxAudit {
  const recorded = rows.filter((r) => r.bookmark === bookmark && r.inbox);
  const marks: Record<number, number> = {};
  for (let k = 0; k < n; k++) {
    const at = recorded.length ? Math.min(...recorded.map((r) => r.inbox![k] ?? 0)) : 0;
    marks[k] = owed?.left.includes(k) ? Math.min(at, owed.marks[k] ?? 0) : at;
  }
  return { id, marks, left: Array.from({ length: n }, (_, k) => k), at: 0 };
}

/** The Auth shards an alarm turn asks for a page now: those still owed whose own backoff has passed (review B m-C). */
export function auditDue(audit: InboxAudit, now: number): number[] {
  return audit.left.filter((k) => (audit.retry?.[k]?.at ?? 0) <= now);
}

/** An Auth shard's answer to one audit call: its page's next cursor (null: its last page), or a failure. */
export type AuditAnswer = { k: number; next: { after: number; until: number } | null } | { k: number; failed: true };

/** How long an Auth shard's audit call may take before it counts as that shard's failure (re-check C C-3). */
export const AUDIT_CALL_TIMEOUT_MS = 10_000;

/**
 * One audit call per due Auth shard, all at once, each raced against `timeoutMs` (re-check C C-3, as `drainTargets`'
 * per-target timeout): a hanging Auth shard counts as its own failure (and backs off alone, m-C), never holding the
 * others' pages or the rest of the alarm. A late answer is not waited for: its page committed on the Auth shard and its
 * re-sends arrive as ordinary deliveries; the cursor is not moved, so that page is asked again.
 */
export function auditCalls(due: readonly number[], call: (k: number) => Promise<{ next: { after: number; until: number } | null }>, timeoutMs: number, onError: (k: number, e: unknown) => void): Promise<AuditAnswer[]> {
  return Promise.all(
    due.map(async (k): Promise<AuditAnswer> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const page = await Promise.race([call(k), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs)))]);
        return { k, next: page.next };
      } catch (e) {
        onError(k, e);
        return { k, failed: true };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }),
  );
}

/**
 * The audit after a turn's answers, computed from the audit stored now (`current`), in the transaction that writes it.
 * `undefined`: not the audit the turn read (`readId`), so a restore owed a new one while the turn awaited the Auth
 * shards (review B M-B); that one stands untouched, since its marks and cursors are not the ones these pages were asked
 * from. `null`: nothing left to ask. A failure backs off that Auth shard alone (m-C); an answer clears its backoff.
 */
export function auditAfterTurn(current: InboxAudit | null, readId: string, answers: readonly AuditAnswer[], now: number, backoff: (tries: number) => number): InboxAudit | null | undefined {
  if (!current || current.id !== readId) return undefined;
  const after = { ...current.after };
  const retry = { ...current.retry };
  const done = new Set<number>();
  for (const a of answers) {
    if ("failed" in a) {
      const tries = (retry[a.k]?.tries ?? 0) + 1;
      retry[a.k] = { tries, at: now + backoff(tries) };
      continue;
    }
    delete retry[a.k];
    if (a.next) after[a.k] = a.next;
    else {
      delete after[a.k];
      done.add(a.k);
    }
  }
  const left = current.left.filter((k) => !done.has(k));
  if (!left.length) return null;
  return { ...current, left, after, retry, at: Math.min(...left.map((k) => retry[k]?.at ?? now)) };
}

/** When a user's rows are next due, or null when the inbox is empty. */
export function inboxNextAt(sql: Sql): number | null {
  const m = sql.exec(`SELECT MIN("next_at") AS m FROM "_ember_auth_inbox"`).rows[0]?.m;
  return m === null || m === undefined ? null : Number(m);
}

/**
 * Every row due by `now` waits until `at`, no attempt counted: the shard is gated on the catalog and its registration
 * failed, so nothing ran (re-check C M-C1, as `Shard.deferMutationJobs`). The alarm's next wake is then `at`, never `now`.
 */
export function inboxDefer(sql: Sql, now: number, at: number): void {
  sql.exec(`UPDATE "_ember_auth_inbox" SET "next_at" = ? WHERE "next_at" <= ?`, at, now);
}

/** Users with a row due now, at most `limit`. */
export function inboxDueUsers(sql: Sql, now: number, limit: number): string[] {
  return sql.exec(`SELECT DISTINCT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? LIMIT ?`, now, limit).rows.map((r) => String(r.userId));
}

const rowOf = (r: Record<string, unknown>): InboxRow => ({ source: Number(r.source), pseq: Number(r.pseq), fn: String(r.fn), args: JSON.parse(String(r.args)) as SyncRowArgs, attempts: Number(r.attempts) });

/**
 * The user's row to apply now (in a transaction): rows not newer than the last applied one are dropped first, then the
 * newest left is answered, `late` when it committed on its home more than `LATE_MS` ago.
 */
export function inboxPick(sql: Sql, userId: string, now: number): { row: InboxRow; late: boolean } | null {
  sql.exec(`DELETE FROM "_ember_auth_inbox" WHERE "userId" = ? AND "uver" <= (SELECT "uver" FROM "_ember_auth_sync" WHERE "userId" = ?)`, userId, userId);
  const r = sql.exec(`SELECT * FROM "_ember_auth_inbox" WHERE "userId" = ? ORDER BY "uver" DESC, "pseq" DESC LIMIT 1`, userId).rows[0];
  if (!r) return null;
  const row = rowOf(r);
  // #396: a delete of a user this shard holds as deleted, whose `uver` a new lineage reset (`inboxLineage`): applied
  // without running the app again (it holds no copy), its `uver` recorded.
  if (row.args.event === "delete" && row.args.uver !== RECONCILE_UVER && sql.exec(`SELECT 1 AS x FROM "_ember_auth_sync" WHERE "userId" = ? AND "deleted" = 1 AND "uver" = 0`, userId).rows.length) {
    inboxApplied(sql, row, now);
    return inboxPick(sql, userId, now);
  }
  // The newest row may supersede the user's `create` (or follow a restore that lost it): the event says what this shard
  // holds, a `create` unless a live copy was applied here, so the app's `users.sync` sees N = 1's sequence of events.
  if (row.args.event !== "delete") row.args.event = sql.exec(`SELECT 1 AS x FROM "_ember_auth_sync" WHERE "userId" = ? AND "deleted" = 0`, userId).rows.length ? "update" : "create";
  return { row, late: now - row.args.at > LATE_MS };
}

/**
 * The applied row's `uver` (a tombstone for a delete), in the app mutation's transaction; older rows go. A tombstone is
 * dated from the delete's commit on its home (`at`), not from here: it then expires with the home's own meta tombstone
 * (30 days, `refs.ts`), never after it, so an id the operator re-imports once the home forgot it (its `uver` starting
 * over) is not held back by this shard's older tombstone. A live row's date is only informative.
 */
export function inboxApplied(sql: Sql, row: InboxRow, now: number): void {
  const deleted = row.args.event === "delete";
  // The source it came from (#396): a row a new lineage wrote to be reconciled (`pseq` < 0) keeps the one recorded.
  sql.exec(
    `INSERT INTO "_ember_auth_sync" ("userId", "uver", "deleted", "at", "source") VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT ("userId") DO UPDATE SET "uver" = excluded."uver", "deleted" = excluded."deleted", "at" = excluded."at", "source" = CASE WHEN ?6 THEN "source" ELSE excluded."source" END WHERE excluded."uver" > "uver"`,
    row.args.user.id, row.args.uver, deleted ? 1 : 0, deleted ? Math.min(row.args.at, now) : now, row.source, row.pseq < 0 ? 1 : 0,
  );
  sql.exec(`DELETE FROM "_ember_auth_inbox" WHERE "userId" = ? AND "uver" <= ?`, row.args.user.id, row.args.uver);
}

/**
 * The home's answer for a late row replaces it (same key): the user's current row with its `uver`, or its delete. A
 * delete whose meta tombstone is gone too (no `uver`) takes the late row's: an ordinary tombstone, kept 30 days, and a
 * later row (an operator's re-import, numbered past the delete) still applies. The answer is current, so not late.
 */
export function inboxReconciled(sql: Sql, row: InboxRow, answer: { user: Record<string, unknown> & { id: string }; uver: number } | { deleted: true; uver: number | null }, now: number): void {
  const id = row.args.user.id;
  const known = sql.exec(`SELECT 1 AS x FROM "_ember_auth_sync" WHERE "userId" = ? AND "deleted" = 0`, id).rows.length > 0;
  // A row recorded to be reconciled has no `uver` of its own: a delete with none either is numbered past every row of
  // the user here (applied or waiting), so it supersedes them all.
  const own = row.args.uver === RECONCILE_UVER ? 1 + Number(sql.exec(`SELECT MAX("u") AS u FROM (SELECT "uver" AS "u" FROM "_ember_auth_sync" WHERE "userId" = ? UNION ALL SELECT "uver" FROM "_ember_auth_inbox" WHERE "userId" = ? AND "uver" < ?)`, id, id, RECONCILE_UVER).rows[0]?.u ?? 0) : row.args.uver;
  const args: SyncRowArgs =
    "deleted" in answer
      ? { event: "delete", user: { id }, key: `${row.args.key}:reconciled`, uver: answer.uver ?? own, at: now }
      : { event: known ? "update" : "create", user: answer.user, key: `${row.args.key}:reconciled`, uver: answer.uver, at: now };
  // Only into the row the answer was read for (#396): a new lineage may have replaced it under the same number.
  sql.exec(`UPDATE "_ember_auth_inbox" SET "uver" = ?, "args" = ? WHERE "source" = ? AND "pseq" = ? AND json_extract("args", '$.key') = ?`, args.uver, JSON.stringify(args), row.source, row.pseq, row.args.key);
}

/** A failed attempt: that user's rows back off; answers the newest row's attempts (`STUCK_AFTER`: report it). */
export function inboxFailed(sql: Sql, row: InboxRow, error: string, now: number, delay: (attempts: number) => number, count = true): number {
  const attempts = row.attempts + (count ? 1 : 0);
  sql.exec(`UPDATE "_ember_auth_inbox" SET "attempts" = ?, "failing_since" = COALESCE("failing_since", ?), "error" = ? WHERE "source" = ? AND "pseq" = ?`, attempts, now, error.slice(0, 500), row.source, row.pseq);
  sql.exec(`UPDATE "_ember_auth_inbox" SET "next_at" = ? WHERE "userId" = ?`, now + delay(Math.max(1, attempts)), row.args.user.id);
  return attempts;
}

/** A user reported stuck: its newest row's `uver` (null: a row waiting to be reconciled through its home), its attempts. */
export interface StuckUser {
  userId: string;
  uver: number | null;
  attempts: number;
  since: number | null;
  error: string | null;
}
/** How many stuck users `status()` lists (the count is exact). */
export const STUCK_LISTED = 100;
const STUCK_FROM = `FROM "_ember_auth_inbox" i WHERE i."attempts" >= ? AND NOT EXISTS (SELECT 1 FROM "_ember_auth_inbox" j WHERE j."userId" = i."userId" AND (j."uver" > i."uver" OR (j."uver" = i."uver" AND j."pseq" > i."pseq")))`;
const stuckOf = (r: Record<string, unknown>): StuckUser => ({ userId: String(r.userId), uver: Number(r.uver) === RECONCILE_UVER ? null : Number(r.uver), attempts: Number(r.attempts), since: r.failing_since === null ? null : Number(r.failing_since), error: r.error === null ? null : String(r.error) });

/** §5.2 `stuckProfileSync`: users whose newest row has failed `STUCK_AFTER` times or more, the first `limit` by id. */
export function inboxStuck(sql: Sql, limit = STUCK_LISTED): StuckUser[] {
  return sql.exec(`SELECT i."userId", i."uver", i."attempts", i."failing_since", i."error" ${STUCK_FROM} ORDER BY i."userId" LIMIT ?`, STUCK_AFTER, limit).rows.map(stuckOf);
}

/** How many users are stuck (exact; `inboxStuck` lists the first `STUCK_LISTED`). */
export function inboxStuckCount(sql: Sql): number {
  return Number(sql.exec(`SELECT COUNT(*) AS n ${STUCK_FROM}`, STUCK_AFTER).rows[0]?.n ?? 0);
}

/** What a skip did: the skipped row's `uver` and the event it carried (`reconcile`: a row waiting for its home). */
export type SkipAnswer = { skipped: number; event: "create" | "update" | "delete" | "reconcile" } | { notStuck: true } | { needsForce: true; event: "delete"; uver: number };

/**
 * `ember auth events skip <userId> --kind profile` (§5.2): only a user reported stuck. Its newest row is marked applied
 * without running the app's mutation (the app keeps its older state until the next row), and the skip is recorded with
 * its event. What the sync state then says (review A m2):
 * - a `delete` (only with `force`: the app keeps the deleted user's data, which the operator removes): a tombstone, as
 *   if it applied, so no later row older than it and no reconcile brings the user back;
 * - a `create` (no live copy here): the user stays not held (a tombstone at its `uver`), so their next row is a create;
 * - an `update`: the live copy at its `uver`;
 * - a row waiting to be reconciled: only that row goes (it has no `uver` to record).
 */
export function inboxSkip(sql: Sql, userId: string, now: number, force = false): SkipAnswer {
  const r = sql.exec(`SELECT i.* ${STUCK_FROM} AND i."userId" = ?`, STUCK_AFTER, userId).rows[0];
  if (!r) return { notStuck: true };
  const row = rowOf(r);
  const stuck = stuckOf(r);
  if (row.args.uver === RECONCILE_UVER) {
    sql.exec(`INSERT INTO "_ember_auth_skips" ("userId", "kind", "event", "uver", "at", "error") VALUES (?, 'profile', 'reconcile', 0, ?, ?)`, userId, now, stuck.error);
    sql.exec(`DELETE FROM "_ember_auth_inbox" WHERE "source" = ? AND "pseq" = ?`, row.source, row.pseq);
    return { skipped: 0, event: "reconcile" };
  }
  const live = sql.exec(`SELECT 1 AS x FROM "_ember_auth_sync" WHERE "userId" = ? AND "deleted" = 0`, userId).rows.length > 0;
  const event = row.args.event === "delete" ? "delete" : live ? "update" : "create";
  if (event === "delete" && !force) return { needsForce: true, event, uver: row.args.uver };
  sql.exec(`INSERT INTO "_ember_auth_skips" ("userId", "kind", "event", "uver", "at", "error") VALUES (?, 'profile', ?, ?, ?, ?)`, userId, event, row.args.uver, now, stuck.error);
  inboxApplied(sql, event === "create" ? { ...row, args: { ...row.args, event: "delete" } } : row, now);
  return { skipped: row.args.uver, event };
}

/** The retention: delete tombstones, recorded skips and bookmarks' marks after 30 days. */
export function inboxPrune(sql: Sql, now: number): void {
  // A bookmark this old can no longer be restored (PITR keeps 30 days).
  sql.exec(`DELETE FROM "_ember_auth_bookmark_marks" WHERE "at" < ?`, now - SYNC_TOMBSTONE_MS);
  sql.exec(`DELETE FROM "_ember_auth_sync" WHERE "deleted" = 1 AND "at" < ?`, now - SYNC_TOMBSTONE_MS);
  sql.exec(`DELETE FROM "_ember_auth_skips" WHERE "at" < ?`, now - SYNC_TOMBSTONE_MS);
}
