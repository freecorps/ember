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
// - **The source's lineage** (#396): every delivery carries its Auth shard's outbox epoch, ordered by its mint time. A
//   newer epoch than the mark's (the Auth shard was restored, or its outbox rebuilt: its `seq` and `uver` may have gone
//   backwards) restarts the mark in it and reconciles every user held from that source through its home: the rows
//   waiting at once (`inboxSwitch`), the users applied from the alarm, a page at a time (`inboxSweep`). An older epoch,
//   or no epoch once the source has one here, is refused: never recorded, the mark never moved.

import type { SqlDriver } from "@freecorps/ember-server";

type Sql = Pick<SqlDriver, "exec">;

/** What a profile row carries: `internal.users.sync`'s arguments, plus its `uver` and its commit time on the home. */
export interface SyncRowArgs {
  event: "create" | "update" | "delete";
  user: Record<string, unknown> & { id: string };
  key: string;
  uver: number;
  at: number;
  /** #396: on a row written to be reconciled at a new epoch, that epoch's number here (`_ember_auth_inbox_hw.gen`). */
  gen?: number;
  /** #396: the `seq` of the source's previous row to this shard (0: none; absent before #396), `recordSync`. */
  prev?: number;
}
/** One row of a delivery: its source's outbox sequence, the mutation it runs, its arguments. */
export interface InboxDelivery {
  pseq: number;
  fn: string;
  args: SyncRowArgs;
}

/** #396: why an Auth shard's outbox minted its lineage epoch (`auth-outbox.ts` `outboxEpoch`; the metrics count each). */
export type LineageWhy = "first" | "rebuilt" | "generation" | "unreadable" | "self-check" | "refused";
/**
 * #396: a delivery's lineage, which an Auth shard from #396 on sends with every delivery (rows or none: an empty one
 * tells a target of a new epoch at once). `epoch`: the mint time (ms, 12 hex digits) then 48 random bits, so string order
 * is mint order. `fn`: the mutation its rows run (the rows a new epoch writes to be reconciled run it too).
 */
export interface InboxLineage {
  epoch: string;
  why: LineageWhy;
  fn: string;
  /**
   * The sender's last row to this shard (`_ember_auth_user_sev`'s highest `pseq` for it), carried by a delivery without
   * rows (the announcement): a mark above it under the same epoch holds rows the sender no longer has (a restore to a
   * point before its first epoch, adopted as `first`), refused `rewound` as a row's `prev` would be.
   */
  tip?: number;
}
/** An epoch as `InboxLineage.epoch` carries it. */
export const LINEAGE_EPOCH = /^[0-9a-f]{32}$/;
/**
 * What a delivery with a lineage is answered (`Shard.authInbox`; one without is answered the mark alone, as before): the
 * mark and the key of the row recorded at it (the sender's check that its numbering did not go backwards under the same
 * epoch, `drainTargets`), or a refusal, with the epoch held here.
 */
export type InboxAnswer = { mark: number; key: string | null } | { refused: "stale_epoch" | "rewound"; epoch: string | null };
/** An inbox row, as `inboxPick` answers it. */
export interface InboxRow extends InboxDelivery {
  source: number;
  attempts: number;
  /** When it was next due (0: as it came), and its last failure. */
  nextAt: number;
  error: string | null;
}

/** §5.2: a row committed longer ago than this is reconciled through its home. */
export const LATE_MS = 7 * 86_400_000;
/** §15 row 26: a delete tombstone (and a recorded skip) is kept this long. */
export const SYNC_TOMBSTONE_MS = 30 * 86_400_000;
/** §5.2: a user's newest row is reported after this many failures. */
export const STUCK_AFTER = 10;

/** The marks recorded with each bookmark, and the skips: shared with the session events' inbox (`auth-session-inbox.ts`). */
export const BOOKMARK_MARKS_DDL = `CREATE TABLE IF NOT EXISTS "_ember_auth_bookmark_marks" ("bookmark" TEXT PRIMARY KEY, "at" INTEGER NOT NULL, "marks" TEXT NOT NULL) WITHOUT ROWID`;
export const SKIPS_DDL = `CREATE TABLE IF NOT EXISTS "_ember_auth_skips" ("userId" TEXT NOT NULL, "kind" TEXT NOT NULL, "event" TEXT NOT NULL, "uver" INTEGER NOT NULL, "at" INTEGER NOT NULL, "error" TEXT)`;
/**
 * The inbox's tables, created whole the first time an Auth shard delivers (`Shard.hasInbox` checks only
 * `_ember_auth_inbox`, so a table or column added here later reaches no inbox that already exists: `inboxUpgrade`, run
 * by the shard's boot, adds #396's to an inbox created before them).
 *
 * #396's columns: per source, the epoch the mark belongs to, how many epochs it switched through here (`gen`), the key of
 * the row recorded at the mark, and the reconcile sweep in progress (`sweep`); per user, the source its applied row came
 * from and the `gen` of that source it was applied under (`lgen`).
 */
export const INBOX_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_inbox" ("source" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, "userId" TEXT NOT NULL, "uver" INTEGER NOT NULL, "fn" TEXT NOT NULL, "args" TEXT NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, "next_at" INTEGER NOT NULL DEFAULT 0, "failing_since" INTEGER, "error" TEXT, PRIMARY KEY ("source", "pseq")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_inbox_user" ON "_ember_auth_inbox" ("userId", "uver")`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_inbox_due" ON "_ember_auth_inbox" ("next_at")`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_inbox_hw" ("source" INTEGER PRIMARY KEY, "pseq" INTEGER NOT NULL, "epoch" TEXT, "gen" INTEGER NOT NULL DEFAULT 0, "key" TEXT, "sweep" TEXT)`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_sync" ("userId" TEXT PRIMARY KEY, "uver" INTEGER NOT NULL, "deleted" INTEGER NOT NULL, "at" INTEGER NOT NULL, "source" INTEGER, "lgen" INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sync_deleted" ON "_ember_auth_sync" ("at") WHERE "deleted" = 1`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sync_source" ON "_ember_auth_sync" ("source", "userId")`,
  BOOKMARK_MARKS_DDL,
  SKIPS_DDL,
];

/**
 * #396's columns on an inbox created before them (v0.11.0): a mark without an epoch (`epoch` null: none seen yet), and a
 * user without a source (`source` null: applied before, so its home, when the hook names it, takes it at the first
 * sweep; `inboxSweep`). Idempotent. Run by the shard's boot (outside any transaction: an ALTER rolled back with one would
 * leave the instance believing it done) and by `restoreFinish` on the restored database.
 */
export function inboxUpgrade(sql: Sql): void {
  const has = (table: string, column: string) => sql.exec(`SELECT 1 AS x FROM pragma_table_info('${table}') WHERE "name" = ?`, column).rows.length > 0;
  const add: Array<[string, string, string]> = [
    ["_ember_auth_inbox_hw", "epoch", "TEXT"],
    ["_ember_auth_inbox_hw", "gen", "INTEGER NOT NULL DEFAULT 0"],
    ["_ember_auth_inbox_hw", "key", "TEXT"],
    ["_ember_auth_inbox_hw", "sweep", "TEXT"],
    ["_ember_auth_sync", "source", "INTEGER"],
    ["_ember_auth_sync", "lgen", "INTEGER NOT NULL DEFAULT 0"],
  ];
  for (const [t, c, type] of add) if (!has(t, c)) sql.exec(`ALTER TABLE "${t}" ADD COLUMN "${c}" ${type}`);
  sql.exec(`CREATE INDEX IF NOT EXISTS "_ember_auth_sync_source" ON "_ember_auth_sync" ("source", "userId")`);
}

/**
 * The held epoch of a mark whose lineage this shard no longer knows (#396 re-check): a restore of this shard to a
 * bookmark whose mark for a source has no epoch (recorded before #396). Its source may have been restored since, to
 * before its own first epoch, and minted `first` again: the `first` adoption (the mark kept, nothing reconciled) is for
 * a mark this shard has held without a break, which its own restore breaks. So the next lineage delivery switches
 * instead (every user from that source reconciled), and a delivery without a lineage (a source before #396) is still
 * recorded as before. Never in a bookmark's marks (null there).
 */
export const UNKNOWN_LINEAGE = "";

/** In a restore's applied transaction: every mark with no epoch is of a lineage now unknown (`UNKNOWN_LINEAGE`). */
export function inboxRestored(sql: Sql): void {
  sql.exec(`UPDATE "_ember_auth_inbox_hw" SET "epoch" = ? WHERE "epoch" IS NULL`, UNKNOWN_LINEAGE);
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
 * Records a delivery from `source` (in the caller's transaction) and answers the source's mark, with the key of the row
 * recorded at it. Never refuses a row for its content: a row it cannot order is recorded for its user to be reconciled,
 * and one that names no user (or is no row at all) is reported and passed over, so nothing behind it waits (#217 c5c
 * review A B1). `rows` come in ascending `pseq`, as the only sender sends them (`drainTargets`: ascending `seq`): a row at
 * or below the mark is one already recorded (a resend), so a lower `pseq` after a higher one in one delivery would be
 * passed over (review B nit 2).
 *
 * That holds within one lineage of the source's outbox (#396). `lineage` (absent from an Auth shard before #396):
 * - the first delivery from `source` here adopts its epoch;
 * - a newer epoch than the mark's restarts the mark in it and reconciles every user held from the source
 *   (`inboxSwitch`); a mark without an epoch is adopted as it is when the source minted its first epoch (`first`: its
 *   numbering went on), since none was minted before;
 * - an older epoch is refused, nothing recorded: a delivery from an instance a restore or a rebuild replaced (a live
 *   sender refused mints a newer epoch and sends again; a gone one never hears it);
 * - a new row whose `prev` (the source's previous row to this shard) is below the mark recorded under this epoch is
 *   refused too (`rewound`): the source's numbering went backwards without a new epoch (a restore it did not notice), so
 *   it mints one. A `prev` above the mark is this shard behind (restored: its audit re-sends what it lost).
 * Without `lineage`: ordered by the mark as before, answered the mark alone, until the source has an epoch here; then
 * refused by throwing (its rows cannot be ordered against that epoch's numbering; that sender retries them).
 */
export function inboxRecord(sql: Sql, source: number, rows: readonly InboxDelivery[], lineage?: undefined, now?: number): number;
export function inboxRecord(sql: Sql, source: number, rows: readonly InboxDelivery[], lineage: InboxLineage, now?: number): InboxAnswer;
export function inboxRecord(sql: Sql, source: number, rows: readonly InboxDelivery[], lineage?: InboxLineage, now = 0): number | InboxAnswer {
  const a = record(sql, source, rows, lineage, now);
  if (lineage) return a;
  if ("refused" in a) throw new Error(`authInbox: Auth shard ${source} sent rows without a lineage epoch, and this shard holds its epoch ${a.epoch} (#396): refused, never recorded (an Auth shard's runtime older than this one's?)`);
  return a.mark;
}

/**
 * Whether a delivery under the mark's own epoch is of a numbering that went back (a lineage's deliveries only: `prev` is
 * part of it), checked before anything is written (a refusal records nothing): a row at the mark that is not the row
 * recorded there (another key, or no key to tell: a mark recorded before #396 kept the key column, so it cannot vouch for
 * the row), or a row above it whose `prev` is below it, or a `tip` below it. Refused here, not by the sender's check on the
 * answer: rows above the mark in the same delivery would be recorded and lift the mark past the row passed over.
 */
export function deliveryRewound(rows: ReadonlyArray<{ pseq: number; args: { key?: unknown; prev?: unknown } }>, mark: number, key: string | null, tip?: number): boolean {
  let at = mark;
  for (const r of rows) {
    if (!isObject(r as unknown) || !Number.isSafeInteger(r.pseq)) continue;
    if (r.pseq === mark && mark > 0 && (key === null || !isObject(r.args as unknown) || r.args.key !== key)) return true;
    if (r.pseq <= at) continue;
    const prev = isObject(r.args as unknown) ? r.args.prev : undefined;
    if (typeof prev === "number" && prev < at) return true;
    at = r.pseq;
  }
  return typeof tip === "number" && tip < mark;
}

/** `now`: when the rows are due, which says later how late one is (a sign that its turn was killed). */
function record(sql: Sql, source: number, rows: readonly InboxDelivery[], lineage: InboxLineage | undefined, now: number): InboxAnswer {
  const hw = sql.exec(`SELECT "pseq", "epoch", "gen", "key" FROM "_ember_auth_inbox_hw" WHERE "source" = ?`, source).rows[0];
  const stored = typeof hw?.epoch === "string" ? hw.epoch : null;
  const unknown = stored === UNKNOWN_LINEAGE;
  const held = unknown ? null : stored;
  let mark = Number(hw?.pseq ?? 0);
  let key = typeof hw?.key === "string" ? hw.key : null;
  let gen = Number(hw?.gen ?? 0);
  let epoch = stored;
  if (!lineage) {
    if (held !== null) return { refused: "stale_epoch", epoch: held };
  } else if (held !== null && lineage.epoch < held) return { refused: "stale_epoch", epoch: held };
  else if (lineage.epoch !== held) {
    epoch = lineage.epoch;
    if (hw && !(held === null && !unknown && lineage.why === "first")) {
      gen++;
      mark = 0;
      key = null;
      inboxSwitch(sql, source, gen, held, lineage);
    }
  }
  if (lineage && deliveryRewound(rows, mark, key, lineage.tip)) return { refused: "rewound", epoch };
  for (const r of rows) {
    if (!isObject(r as unknown) || !Number.isSafeInteger(r.pseq) || r.pseq <= mark) continue;
    mark = r.pseq;
    key = isObject(r.args as unknown) && typeof r.args.key === "string" ? r.args.key : null;
    const c = checkedRow(source, r);
    if (!c) {
      console.error(`ember: auth inbox: row ${r.pseq} from Auth shard ${source} names no user; passed over`);
      continue;
    }
    if (c.uver === RECONCILE_UVER) console.error(`ember: auth inbox: row ${r.pseq} from Auth shard ${source} for user ${c.userId} is not a profile row this shard can order; reconciled through the user's home`);
    // A row of a user backing off waits with the user's other rows: deliveries never pace a failing subscriber.
    // Replaced, not refused: a half-written delivery the operator accepted (#493) may hold it without its mark.
    sql.exec(
      `INSERT OR REPLACE INTO "_ember_auth_inbox" ("source", "pseq", "userId", "uver", "fn", "args", "next_at") VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX("next_at") FROM "_ember_auth_inbox" WHERE "userId" = ?), ?))`,
      source, r.pseq, c.userId, c.uver, c.fn, c.json, c.userId, now,
    );
  }
  // Read in this transaction: the mark only rises in one epoch, and restarts with a newer one.
  sql.exec(
    `INSERT INTO "_ember_auth_inbox_hw" ("source", "pseq", "epoch", "gen", "key") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("source") DO UPDATE SET "pseq" = excluded."pseq", "epoch" = excluded."epoch", "gen" = excluded."gen", "key" = excluded."key"`,
    source, mark, epoch, gen, key,
  );
  return { mark, key };
}

/**
 * #396: `source`'s outbox has a newer lineage epoch (its `seq` and its users' `uver` may have gone backwards: a restore of
 * that Auth shard, or its outbox rebuilt), numbered `gen` here. In the transaction that records the delivery, bounded by
 * the rows waiting from `source` (never by the users held):
 * - the rows waiting from `source` (their numbers are the old lineage's) are replaced, per user, by one row to be
 *   reconciled through its home, and those users' applied `uver` is reset to 0, so the home's answer applies whatever
 *   the old lineage had applied (a delete keeps its tombstone, `deleted` = 1: a reconciled delete then applies without
 *   running the app again, `inboxPick`);
 * - the sweep of every user applied from `source` under an older `gen` starts (`inboxSweep`, from the alarm), replacing
 *   any sweep in progress.
 * Each row's key names this switch (`lineage:<source>:<gen>:<nonce>:<userId>`): an answer read for an earlier one is not
 * applied to it (`inboxReconciled`). Markers are numbered below every `pseq` from `source` waiting here.
 */
function inboxSwitch(sql: Sql, source: number, gen: number, from: string | null, to: InboxLineage): void {
  const base = Math.min(0, Number(sql.exec(`SELECT MIN("pseq") AS m FROM "_ember_auth_inbox" WHERE "source" = ?`, source).rows[0]?.m ?? 0));
  const key = `lineage:${source}:${gen}:${crypto.randomUUID()}:`;
  sql.exec(
    `INSERT INTO "_ember_auth_inbox" ("source", "pseq", "userId", "uver", "fn", "args", "next_at")
     SELECT ?1, ?2 - ROW_NUMBER() OVER (ORDER BY u."userId"), u."userId", ?3, ?4,
       json_object('event', 'update', 'user', json_object('id', u."userId"), 'key', ?5 || u."userId", 'uver', ?3, 'at', 0, 'gen', ?6),
       COALESCE((SELECT MAX(i."next_at") FROM "_ember_auth_inbox" i WHERE i."userId" = u."userId"), 0)
     FROM (SELECT DISTINCT "userId" FROM "_ember_auth_inbox" WHERE "source" = ?1) u`,
    source, base, RECONCILE_UVER, to.fn, key, gen,
  );
  sql.exec(`DELETE FROM "_ember_auth_inbox" WHERE "source" = ? AND "pseq" >= ?`, source, base);
  sql.exec(`UPDATE "_ember_auth_sync" SET "uver" = 0 WHERE "userId" IN (SELECT "userId" FROM "_ember_auth_inbox" WHERE "source" = ? AND "pseq" < ?)`, source, base);
  const waiting = Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_inbox" WHERE "source" = ? AND "pseq" < ?`, source, base).rows[0]?.n ?? 0);
  sql.exec(`UPDATE "_ember_auth_inbox_hw" SET "sweep" = ? WHERE "source" = ?`, JSON.stringify({ key, fn: to.fn, after: "", nulls: false } satisfies Sweep), source);
  console.warn(`ember: auth inbox: Auth shard ${source}'s outbox has a newer lineage (epoch ${from ?? "none"} → ${to.epoch}, ${to.why}: a restore of that shard, or its outbox rebuilt); its mark restarts, the ${waiting} users with rows waiting from it and every user applied from it are reconciled through their homes`);
}

/** A sweep in progress (`_ember_auth_inbox_hw.sweep`): the switch's key, the mutation, the last user done, the phase. */
interface Sweep {
  key: string;
  fn: string;
  after: string;
  /** The second phase: users applied before #396 recorded sources (`source` null). */
  nulls: boolean;
}
/** Users a sweep looks at per page (one transaction). */
export const SWEEP_PAGE = 500;

/**
 * One page of a sweep (#396), in the caller's transaction: the users applied from the switching source under an older
 * `gen` (by `userId`, from the index on `source`), then the users applied before #396 recorded sources. Each gets one
 * row to be reconciled through its home, unless it has one of this switch already, and its applied `uver` reset to 0.
 * A user without a source takes its home's (`home`, the hook's routing): reconciled only when that home's `gen` is newer
 * than the one it was applied under (0); without `home` (an older hook) it is reconciled at every source's switch.
 * Answers whether a sweep is left to run.
 */
export function inboxSweep(sql: Sql, limit = SWEEP_PAGE, home?: (userId: string) => number, now = 0): boolean {
  const hw = sql.exec(`SELECT "source", "gen", "sweep" FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL ORDER BY "source" LIMIT 1`).rows[0];
  if (!hw) return false;
  const source = Number(hw.source);
  const sw = JSON.parse(String(hw.sweep)) as Sweep;
  const page = sw.nulls
    ? sql.exec(`SELECT "userId", "lgen" FROM "_ember_auth_sync" WHERE "source" IS NULL AND "userId" > ? ORDER BY "userId" LIMIT ?`, sw.after, limit).rows
    : sql.exec(`SELECT "userId", "lgen" FROM "_ember_auth_sync" WHERE "source" = ? AND "userId" > ? ORDER BY "userId" LIMIT ?`, source, sw.after, limit).rows;
  const gens = new Map(sql.exec(`SELECT "source", "gen" FROM "_ember_auth_inbox_hw"`).rows.map((r) => [Number(r.source), Number(r.gen)]));
  for (const r of page) {
    const id = String(r.userId);
    let from = source;
    let key = sw.key;
    if (sw.nulls) {
      const h = home?.(id);
      if (h !== undefined && Number.isSafeInteger(h)) {
        sql.exec(`UPDATE "_ember_auth_sync" SET "source" = ? WHERE "userId" = ?`, h, id);
        if (h !== source) {
          from = h;
          key = `lineage:${h}:${gens.get(h) ?? 0}:${sw.key}`;
        }
      }
    }
    const gen = gens.get(from) ?? 0;
    // Without its home known, a user without a source is reconciled at every switch (its `lgen` is no source's).
    if ((!sw.nulls || home) && Number(r.lgen ?? 0) >= gen) continue;
    if (sql.exec(`SELECT 1 AS x FROM "_ember_auth_inbox" WHERE "userId" = ? AND "source" = ? AND "uver" = ? AND json_extract("args", '$.key') = ?`, id, from, RECONCILE_UVER, key + id).rows.length) continue;
    sql.exec(`UPDATE "_ember_auth_sync" SET "uver" = 0 WHERE "userId" = ?`, id);
    sql.exec(
      `INSERT INTO "_ember_auth_inbox" ("source", "pseq", "userId", "uver", "fn", "args", "next_at")
       VALUES (?1, (SELECT MIN(0, COALESCE(MIN("pseq"), 0)) - 1 FROM "_ember_auth_inbox" WHERE "source" = ?1), ?2, ?3, ?4,
         json_object('event', 'update', 'user', json_object('id', ?2), 'key', ?5, 'uver', ?3, 'at', 0, 'gen', ?6),
         COALESCE((SELECT MAX("next_at") FROM "_ember_auth_inbox" WHERE "userId" = ?2), ?7))`,
      from, id, RECONCILE_UVER, sw.fn, key + id, gen, now,
    );
  }
  const last = page.length ? String(page.at(-1)!.userId) : sw.after;
  const next: Sweep | null = page.length === limit ? { ...sw, after: last } : sw.nulls ? null : { ...sw, after: "", nulls: true };
  sql.exec(`UPDATE "_ember_auth_inbox_hw" SET "sweep" = ? WHERE "source" = ?`, next && JSON.stringify(next), source);
  return next !== null || sql.exec(`SELECT 1 AS x FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL LIMIT 1`).rows.length > 0;
}

/** Whether a sweep is in progress (the alarm runs it now). */
export function inboxSweeping(sql: Sql): boolean {
  return sql.exec(`SELECT 1 AS x FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL LIMIT 1`).rows.length > 0;
}

/**
 * The marks per source (what an audit after a restore sends), and under `e` the epoch each belongs to (#396: null, a mark
 * without one; `e` absent, marks recorded before #396). A runtime before #396 reads the numbered keys alone.
 */
export type InboxMarks = Record<number, number> & {
  e?: Record<number, string | null>;
  /** #235: the session events' marks, each with its epoch: a queue of their own (`auth-session-inbox.ts`). */
  s?: Record<number, { mark: number; epoch: string | null }>;
};

/** The marks per source now, with their epochs. */
export function inboxMarks(sql: Sql): InboxMarks {
  const rows = sql.exec(`SELECT "source", "pseq", "epoch" FROM "_ember_auth_inbox_hw"`).rows;
  const marks: InboxMarks = {};
  const e: Record<number, string | null> = {};
  for (const r of rows) {
    marks[Number(r.source)] = Number(r.pseq);
    e[Number(r.source)] = typeof r.epoch === "string" && r.epoch !== UNKNOWN_LINEAGE ? r.epoch : null;
  }
  marks.e = e;
  return marks;
}

/**
 * The restore audit's marks travel with the bookmarks (#217 c5c review A B2). The marks read before a bookmark is taken
 * are at or below the marks inside its state (they only rise in one timeline), so a restore of that bookmark asks every
 * Auth shard from them: never from the marks the restored shard holds when `restoreFinish` runs, which a delivery
 * between its restart and the finish may already have raised past rows the restore lost.
 */
export function inboxNoteBookmark(sql: Sql, bookmark: string, at: number, marks: InboxMarks): void {
  sql.exec(`INSERT OR IGNORE INTO "_ember_auth_bookmark_marks" ("bookmark", "at", "marks") VALUES (?, ?, ?)`, bookmark, at, JSON.stringify(marks));
}

/** The marks recorded with each bookmark here (`bookmarks()` hands them to the restore with the rows). */
export function inboxBookmarkMarks(sql: Sql): Map<string, InboxMarks> {
  return new Map(sql.exec(`SELECT "bookmark", "marks" FROM "_ember_auth_bookmark_marks"`).rows.map((r) => [String(r.bookmark), JSON.parse(String(r.marks)) as InboxMarks]));
}

/** The restore audit owed (meta `auth_audit`): the marks to ask from, the Auth shards left to ask, the next try. */
export interface InboxAudit {
  /**
   * Set by the restore that owes it (review B M-B). An alarm turn writes its answers back only into the audit it read:
   * a restore that owed another audit while the turn awaited the Auth shards keeps that audit whole.
   */
  id: string;
  marks: Record<number, number>;
  /**
   * #396: per Auth shard, the epoch its mark belongs to (null: a mark without one), sent with the audit's calls: an Auth
   * shard whose epoch is another (it was restored, or its outbox rebuilt, since) audits from 0. Absent: an audit owed
   * before #396 (asked as before).
   */
  epochs?: Record<number, string | null>;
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
 * asked from the lower of the two marks. `id` is new (review B M-B). Each mark goes with its epoch (#396): marks of
 * different epochs for one Auth shard (two rows, or the audit still owed) ask it from 0; marks recorded before #396
 * have none (null).
 */
export function inboxAuditOwed(n: number, rows: ReadonlyArray<{ bookmark: string; inbox?: InboxMarks }>, bookmark: string, owed: InboxAudit | null, id: string): InboxAudit {
  const recorded = rows.filter((r) => r.bookmark === bookmark && r.inbox);
  const marks: Record<number, number> = {};
  const epochs: Record<number, string | null> = {};
  for (let k = 0; k < n; k++) {
    const at = recorded.length ? Math.min(...recorded.map((r) => r.inbox![k] ?? 0)) : 0;
    const es = recorded.map((r) => r.inbox!.e?.[k] ?? null);
    if (owed?.left.includes(k)) es.push(owed.epochs?.[k] ?? null);
    const agreed = es.every((e) => e === es[0]);
    marks[k] = agreed ? (owed?.left.includes(k) ? Math.min(at, owed.marks[k] ?? 0) : at) : 0;
    epochs[k] = agreed ? (es[0] ?? null) : null;
  }
  return { id, marks, epochs, left: Array.from({ length: n }, (_, k) => k), at: 0 };
}

/**
 * `owed`, and Auth shard `k` asked too from `mark` (of `epoch`): its rows above it were lost here. One already owed from there or
 * below, its first page still to ask, covers it; else `k` starts again, from the lower mark (0 when the epochs differ).
 */
export function auditAlso(owed: InboxAudit | null, k: number, mark: number, epoch: string | null, id: string): InboxAudit {
  if (!owed) return { id, marks: { [k]: mark }, epochs: { [k]: epoch }, left: [k], at: 0 };
  const asked = owed.left.includes(k);
  const same = !asked || (owed.epochs?.[k] ?? null) === epoch;
  const from = !asked ? mark : same ? Math.min(mark, owed.marks[k] ?? 0) : 0;
  if (asked && !owed.after?.[k] && (owed.marks[k] ?? 0) === from) return owed;
  const after = { ...owed.after };
  delete after[k];
  return { ...owed, id, marks: { ...owed.marks, [k]: from }, epochs: { ...owed.epochs, [k]: same ? epoch : null }, left: asked ? owed.left : [...owed.left, k], after, at: 0 };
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

/**
 * The users of the `limit` rows that have been due the longest, in that order: one whose subscriber killed the shard is due
 * again later than those it held up. Not `DISTINCT`: workerd's SQLite then goes by the user's id.
 */
export function inboxDueUsers(sql: Sql, now: number, limit: number): string[] {
  return [...new Set(sql.exec(`SELECT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? ORDER BY "next_at" LIMIT ?`, now, limit).rows.map((r) => String(r.userId)))];
}

const rowOf = (r: Record<string, unknown>): InboxRow => ({ source: Number(r.source), pseq: Number(r.pseq), fn: String(r.fn), args: JSON.parse(String(r.args)) as SyncRowArgs, attempts: Number(r.attempts), nextAt: Number(r.next_at), error: typeof r.error === "string" ? r.error : null });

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
  // #396: the source it came from and that source's epoch number it was applied under. A row written to be reconciled
  // (`pseq` < 0) keeps the source recorded (its home's, or none before #396 without the hook's routing) and carries the
  // number of the switch that wrote it; a delivered row is of its source's current epoch here (a newer one would have
  // replaced it).
  const gen = row.pseq < 0 && Number.isSafeInteger(row.args.gen) ? row.args.gen! : Number(sql.exec(`SELECT "gen" FROM "_ember_auth_inbox_hw" WHERE "source" = ?`, row.source).rows[0]?.gen ?? 0);
  sql.exec(
    `INSERT INTO "_ember_auth_sync" ("userId", "uver", "deleted", "at", "source", "lgen") VALUES (?1, ?2, ?3, ?4, ?5, ?7) ON CONFLICT ("userId") DO UPDATE SET "uver" = excluded."uver", "deleted" = excluded."deleted", "at" = excluded."at", "source" = CASE WHEN ?6 THEN "source" ELSE excluded."source" END, "lgen" = excluded."lgen" WHERE excluded."uver" > "uver"`,
    row.args.user.id, row.args.uver, deleted ? 1 : 0, deleted ? Math.min(row.args.at, now) : now, row.source, row.pseq < 0 ? 1 : 0, gen,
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
  const gen = Number.isSafeInteger(row.args.gen) ? { gen: row.args.gen! } : {};
  const args: SyncRowArgs =
    "deleted" in answer
      ? { event: "delete", user: { id }, key: `${row.args.key}:reconciled`, uver: answer.uver ?? own, at: now, ...gen }
      : { event: known ? "update" : "create", user: answer.user, key: `${row.args.key}:reconciled`, uver: answer.uver, at: now, ...gen };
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
