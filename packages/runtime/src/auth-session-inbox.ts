// Session events on an app shard (#235, docs/design/auth-commands.md §9, docs/design/auth-sharding.md §10.1): the per-user
// inbox, applied in the order the events committed on the user's Auth object. Pure SQL over the shard's driver (no
// Cloudflare API); `shard.ts` runs it. Its model: packages/auth/test/commands-model/sessions.ts (model E).
//
// - **Record** (`sessionRecord`): a delivery is written in a transaction that runs no app code and acknowledged with the
//   source's mark, under the same lineage rules as profile sync's (`auth-inbox.ts`, #396). The queue, the mark and the
//   epoch are session events' own: nothing here holds, reads or resets profile sync's.
// - **Apply** (`sessionPick`, `sessionApplied`): per (user, source), the entry `last + 1`, in the subscriber's transaction
//   with the new `last`. An entry after a gap waits, and holds only its user.
// - **A gap** older than `SESSION_GAP_MS` asks the source for the user's current sessions (`sessionsResync`), which passes
//   everything at or below its `sev`. A row that follows one this shard never got (`sessionBehind`) says so at once: its Auth
//   object is audited from there.
// - **A newer epoch** of the source (it was restored, or its queue rebuilt) restarts the numbering: every user held from
//   it waits for a resync (`last` = `AWAITING`), asked at once. `gen` counts the epochs, so the switch itself is one row; the
//   users follow a page at a time (`sessionSweep`), or as they are touched.
// - **A failing subscriber** backs off that user only, never parked; after `STUCK_AFTER` failures it is reported.
// - **A deleted user** (`userGone`, or a resync that answers `deleted`) leaves a tombstone, 30 days from the event.

import type { SqlDriver } from "@freecorps/ember-server";
import { BOOKMARK_MARKS_DDL, deliveryRewound, SKIPS_DDL, STUCK_AFTER, STUCK_LISTED, SYNC_TOMBSTONE_MS, type InboxAnswer, type InboxLineage, type InboxMarks } from "./auth-inbox.ts";

type Sql = Pick<SqlDriver, "exec">;

/** A session as a subscriber gets it: never its token. Times are ms since epoch. */
export interface SessionImage {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  ipAddress: string | null;
  userAgent: string | null;
  activeOrganizationId: string | null;
  activeTeamId: string | null;
}
/** Why a resync was sent: a gap that outlived its bound, or a restore (of this shard, or of the user's Auth object). */
export type ResyncReason = "gap" | "restore";

interface SessionRowBase {
  userId: string;
  /** The user's sequence to this shard: 1, 2, ... for events; a resync carries the last one sent. */
  sev: number;
  /** Unique per row, and the row before it to this shard (`prev`): the lineage's self-checks (`auth-inbox.ts`). */
  key: string;
  prev?: number;
  /**
   * When it was committed on the Auth object. On a resync that says `deleted`: when the USER was deleted, never when the
   * answer was written (0: the Auth object does not know any more). The tombstone here is dated from it, so it is over
   * before the Auth object forgets the user and numbers one imported again from 1.
   */
  at: number;
}
/** What one row carries. */
export type SessionRowArgs = SessionRowBase &
  (
    | { kind: "create" | "update" | "delete"; session: SessionImage }
    | { kind: "userGone" }
    /** `truncated`: the user has more sessions than a row holds. `deleted`: the user is gone. */
    | { kind: "sessionsResync"; sessions: SessionImage[]; reason: ResyncReason; truncated?: true; deleted?: true }
  );
/** One row of a delivery: its source's queue sequence, the subscriber, what it carries. */
export interface SessionDelivery {
  pseq: number;
  fn: string;
  args: SessionRowArgs;
}
/** What the subscriber is called with (`events.session.fn`). */
export type SessionEvent =
  | { kind: "create" | "update" | "delete"; userId: string; session: SessionImage }
  | { kind: "sessionsResync"; userId: string; sessions: SessionImage[]; reason: ResyncReason; truncated?: true }
  | { kind: "userGone"; userId: string };

/** An event missing for this long is asked for (auth-sharding.md §10.1: the queues' stuck bound); asked again after as long. */
export const SESSION_GAP_MS = 10 * 60_000;
/** Users one resync request names. */
export const SESSION_ASK_PAGE = 500;
/** Users one turn takes over from an older epoch. */
export const SESSION_SWEEP_PAGE = 500;
/** `last` of a user waiting for a resync: below every `sev`, so any resync applies and no event does. */
export const AWAITING = -1;

/**
 * Created by the first delivery. `_ember_auth_sev`: one row per (user, source), its next turn in `next_at` (null: nothing
 * waits; `unreadable`: since when the answers it waits for cannot be read here). `ask_*` in the mark's row: the source's own backoff when it does not answer a resync request.
 */
export const SESSION_INBOX_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_session_inbox" ("userId" TEXT NOT NULL, "source" INTEGER NOT NULL, "sev" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, "fn" TEXT NOT NULL, "args" TEXT NOT NULL, PRIMARY KEY ("userId", "source", "sev", "pseq")) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_session_hw" ("source" INTEGER PRIMARY KEY, "pseq" INTEGER NOT NULL, "epoch" TEXT NOT NULL, "gen" INTEGER NOT NULL DEFAULT 0, "key" TEXT, "ask_tries" INTEGER NOT NULL DEFAULT 0, "ask_at" INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_sev" ("userId" TEXT NOT NULL, "source" INTEGER NOT NULL, "last" INTEGER NOT NULL, "gen" INTEGER NOT NULL, "next_at" INTEGER, "attempts" INTEGER NOT NULL DEFAULT 0, "failing_since" INTEGER, "error" TEXT, "gap_since" INTEGER, "asked_at" INTEGER, "gone_at" INTEGER, "unreadable" INTEGER, PRIMARY KEY ("userId", "source")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sev_due" ON "_ember_auth_sev" ("next_at") WHERE "next_at" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sev_gen" ON "_ember_auth_sev" ("source", "gen")`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sev_stuck" ON "_ember_auth_sev" ("userId") WHERE "attempts" >= ${STUCK_AFTER}`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sev_unreadable" ON "_ember_auth_sev" ("userId") WHERE "unreadable" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_sev_gone" ON "_ember_auth_sev" ("gone_at") WHERE "gone_at" IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_resyncs" ("userId" TEXT NOT NULL, "fromSev" INTEGER NOT NULL, "toSev" INTEGER NOT NULL, "reason" TEXT NOT NULL, "at" INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_resyncs_at" ON "_ember_auth_resyncs" ("at")`,
  BOOKMARK_MARKS_DDL,
  SKIPS_DDL,
];

/** A user's state from one source, as of the source's current epoch. */
interface SevState {
  userId: string;
  source: number;
  last: number;
  attempts: number;
  error: string | null;
  gapSince: number | null;
  askedAt: number | null;
  goneAt: number | null;
}
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const genOf = (sql: Sql, source: number): number => Number(sql.exec(`SELECT "gen" FROM "_ember_auth_session_hw" WHERE "source" = ?`, source).rows[0]?.gen ?? 0);

/**
 * The user's state under epoch number `gen`, created or taken over from an older epoch (then waiting for a resync) as
 * needed. A tombstone past its retention is as good as pruned: its source may have forgotten the user too, and starts over
 * (`idle`: unless nothing waits for the user; then it is left to be pruned).
 */
function stateOf(sql: Sql, userId: string, source: number, gen: number, now: number, idle?: () => boolean): SevState {
  const r = sql.exec(`SELECT * FROM "_ember_auth_sev" WHERE "userId" = ? AND "source" = ?`, userId, source).rows[0];
  const goneAt = num(r?.gone_at);
  if (!r || (goneAt !== null && goneAt < now - SYNC_TOMBSTONE_MS && !idle?.())) {
    sql.exec(`INSERT OR REPLACE INTO "_ember_auth_sev" ("userId", "source", "last", "gen") VALUES (?, ?, 0, ?)`, userId, source, gen);
    return { userId, source, last: 0, attempts: 0, error: null, gapSince: null, askedAt: null, goneAt: null };
  }
  if (Number(r.gen) < gen) {
    await_(sql, userId, source, gen, now);
    return { userId, source, last: AWAITING, attempts: 0, error: null, gapSince: null, askedAt: null, goneAt };
  }
  return { userId, source, last: Number(r.last), attempts: Number(r.attempts), error: text(r.error), gapSince: num(r.gap_since), askedAt: num(r.asked_at), goneAt };
}

/** The user waits for a resync, asked for at its next turn (now). Whatever failed or waited before it no longer counts. */
function await_(sql: Sql, userId: string, source: number, gen: number, now: number): void {
  sql.exec(`UPDATE "_ember_auth_sev" SET "last" = ?, "gen" = ?, "next_at" = ?, "attempts" = 0, "failing_since" = NULL, "error" = NULL, "gap_since" = NULL, "asked_at" = NULL, "unreadable" = NULL WHERE "userId" = ? AND "source" = ?`, AWAITING, gen, now, userId, source);
}

const EVENTS = new Set(["create", "update", "delete"]);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** The session's fields a subscriber may see, by name: whatever else a row carries (a token) is neither stored nor passed on. */
function imageOf(v: unknown, userId: string): SessionImage | null {
  if (!isObject(v) || typeof v.id !== "string" || v.userId !== userId || !Number.isFinite(v.createdAt) || !Number.isFinite(v.expiresAt)) return null;
  return { id: v.id, userId, createdAt: v.createdAt as number, expiresAt: v.expiresAt as number, ipAddress: text(v.ipAddress), userAgent: text(v.userAgent), activeOrganizationId: text(v.activeOrganizationId), activeTeamId: text(v.activeTeamId) };
}
/** A delivered row's arguments as this shard stores them, or null when it can neither order nor apply them. */
function checkedArgs(a: Record<string, unknown>, userId: string): SessionRowArgs | null {
  if (!Number.isSafeInteger(a.sev) || !Number.isFinite(a.at) || typeof a.key !== "string") return null;
  const base = { userId, sev: a.sev as number, key: a.key, at: a.at as number };
  if (a.kind === "sessionsResync") {
    if (base.sev < 0 || !Array.isArray(a.sessions) || (a.reason !== "gap" && a.reason !== "restore")) return null;
    const sessions = a.sessions.map((x) => imageOf(x, userId));
    if (sessions.includes(null)) return null;
    return { ...base, kind: a.kind, sessions: sessions as SessionImage[], reason: a.reason, ...(a.truncated === true ? { truncated: true } : {}), ...(a.deleted === true ? { deleted: true } : {}) };
  }
  if (base.sev < 1) return null;
  if (a.kind === "userGone") return { ...base, kind: a.kind };
  const session = imageOf(a.session, userId);
  return session && EVENTS.has(a.kind as string) ? { ...base, kind: a.kind as "create" | "update" | "delete", session } : null;
}

/**
 * Records a delivery from Auth object `source` (in the caller's transaction, no app code) and answers the mark, or a refusal
 * (`InboxAnswer`), as profile sync's `inboxRecord` does and for the same reasons (#396): an older epoch is refused, a newer
 * one restarts the mark, a numbering that went back under one epoch is refused `rewound`. Never refused for a row's
 * content: a row of a known user that cannot be read here has that user wait for a resync, which stands in for it, and one
 * that names no user is reported and passed over.
 */
export function sessionRecord(sql: Sql, source: number, rows: readonly SessionDelivery[], lineage: InboxLineage, now: number): InboxAnswer {
  const hw = sql.exec(`SELECT "pseq", "epoch", "gen", "key" FROM "_ember_auth_session_hw" WHERE "source" = ?`, source).rows[0];
  const held = hw ? String(hw.epoch) : null;
  if (held !== null && lineage.epoch < held) return { refused: "stale_epoch", epoch: held };
  let mark = Number(hw?.pseq ?? 0);
  let key = typeof hw?.key === "string" ? hw.key : null;
  let gen = Number(hw?.gen ?? 0);
  const newer = held !== null && lineage.epoch !== held;
  if (!newer && deliveryRewound(rows, mark, key, lineage.tip)) return { refused: "rewound", epoch: held };
  if (newer) {
    gen++;
    mark = 0;
    key = null;
    // The old numbering's entries say nothing of the new one's: each of their users gets its sessions as they are now.
    sql.exec(`DELETE FROM "_ember_auth_session_inbox" WHERE "source" = ?`, source);
    console.warn(`ember: session events: Auth object ${source}'s queue has a newer lineage (epoch ${held} → ${lineage.epoch}, ${lineage.why}: it was restored, or its queue rebuilt); every user held from it gets a sessionsResync`);
  }
  for (const r of rows) {
    if (!isObject(r as unknown) || !Number.isSafeInteger(r.pseq) || r.pseq <= mark) continue;
    mark = r.pseq;
    const a: unknown = r.args;
    key = isObject(a) && typeof a.key === "string" ? a.key : null;
    if (!isObject(a) || typeof a.userId !== "string" || a.userId === "") {
      console.error(`ember: session events: row ${r.pseq} from Auth object ${source} names no user; passed over`);
      continue;
    }
    const st = stateOf(sql, a.userId, source, gen, now);
    const args = typeof r.fn === "string" ? checkedArgs(a, a.userId) : null;
    if (!args) {
      console.error(`ember: session events: row ${r.pseq} from Auth object ${source} for user ${a.userId} is not one this shard can apply; the user gets a sessionsResync instead`);
      // Asked for already, and not here yet: what comes covers this row. When this row was the answer, asking again now
      // would bring the same one: the user waits for its next turn to ask (`SESSION_GAP_MS`), and `status()` names it.
      if (st.last === AWAITING && st.askedAt !== null && !sql.exec(`SELECT 1 AS x FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ? AND json_extract("args", '$.kind') = 'sessionsResync' LIMIT 1`, a.userId, source).rows.length) {
        if (a.kind === "sessionsResync") sql.exec(`UPDATE "_ember_auth_sev" SET "unreadable" = COALESCE("unreadable", ?) WHERE "userId" = ? AND "source" = ?`, now, a.userId, source);
        continue;
      }
      sql.exec(`DELETE FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ?`, a.userId, source);
      await_(sql, a.userId, source, gen, now);
      continue;
    }
    if (st.last !== AWAITING && args.sev <= st.last) continue; // applied already, or a resync a later event overtook
    // Replaced, not refused: a half-written delivery the operator accepted (#493) may hold it without its mark.
    sql.exec(`INSERT OR REPLACE INTO "_ember_auth_session_inbox" ("userId", "source", "sev", "pseq", "fn", "args") VALUES (?, ?, ?, ?, ?, ?)`, a.userId, source, args.sev, r.pseq, r.fn, JSON.stringify(args));
    // A user backing off keeps its time: deliveries never pace a failing subscriber. One due already keeps its own, which
    // says how late it is (a sign that its turn was killed).
    if (!st.attempts) sql.exec(`UPDATE "_ember_auth_sev" SET "next_at" = MIN(COALESCE("next_at", ?1), ?1) WHERE "userId" = ?2 AND "source" = ?3`, now, a.userId, source);
  }
  sql.exec(
    `INSERT INTO "_ember_auth_session_hw" ("source", "pseq", "epoch", "gen", "key") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("source") DO UPDATE SET "pseq" = excluded."pseq", "epoch" = excluded."epoch", "gen" = excluded."gen", "key" = excluded."key"`,
    source, mark, lineage.epoch, gen, key,
  );
  return { mark, key };
}

/**
 * The mark below which nothing is missing, when this delivery shows that rows above it never came (or are gone from here): a row
 * whose `prev` is above the row before it, or a `tip` above the last one (sent only when nothing waits in the source's queue).
 * Null: none missing. A new epoch asks for every user held anyway, until its first row is here.
 */
export function sessionBehind(sql: Sql, source: number, rows: readonly SessionDelivery[], lineage: InboxLineage): number | null {
  const hw = sql.exec(`SELECT "pseq", "epoch", "gen" FROM "_ember_auth_session_hw" WHERE "source" = ?`, source).rows[0];
  if (hw && (hw.epoch !== lineage.epoch || (Number(hw.pseq) === 0 && Number(hw.gen) > 0))) return null;
  let at = Number(hw?.pseq ?? 0);
  for (const r of rows) {
    if (!isObject(r as unknown) || !Number.isSafeInteger(r.pseq) || r.pseq <= at) continue;
    const prev = isObject(r.args as unknown) ? r.args.prev : undefined;
    if (typeof prev === "number" && prev > at) return at;
    at = r.pseq;
  }
  return typeof lineage.tip === "number" && lineage.tip > at ? at : null;
}

/**
 * The app no longer subscribes: the entries waiting (with their IP addresses and user agents) go. Its marks are of no known
 * epoch then: subscribed again, or rolled back, the next delivery is a new epoch's, and every user held gets a resync.
 */
export function sessionForget(sql: Sql): void {
  sql.exec(`DELETE FROM "_ember_auth_session_inbox"`);
  sql.exec(`UPDATE "_ember_auth_session_hw" SET "epoch" = '', "pseq" = 0, "key" = NULL WHERE "epoch" <> ''`);
}

const SWEEP_FROM = `FROM "_ember_auth_session_hw" h CROSS JOIN "_ember_auth_sev" s ON s."source" = h."source" AND s."gen" < h."gen"`;
/** Whether users of an older epoch are left (`sessionSweep`): one index seek per source. */
export function sessionSweeping(sql: Sql): boolean {
  return sql.exec(`SELECT 1 AS x ${SWEEP_FROM} LIMIT 1`).rows.length > 0;
}
/** One page of the users held from a source under an older epoch: each waits for a resync, asked at its turn. */
export function sessionSweep(sql: Sql, now: number, limit = SESSION_SWEEP_PAGE): void {
  for (const r of sql.exec(`SELECT s."userId", s."source", h."gen" ${SWEEP_FROM} LIMIT ?`, limit).rows) await_(sql, String(r.userId), Number(r.source), Number(r.gen), now);
}

/** When a user is next due, or null. */
export function sessionNextAt(sql: Sql): number | null {
  return num(sql.exec(`SELECT MIN("next_at") AS m FROM "_ember_auth_sev" WHERE "next_at" IS NOT NULL`).rows[0]?.m);
}
/** The users due now, the longest due first (`at`: since when). */
export function sessionDue(sql: Sql, now: number, limit: number): Array<{ userId: string; source: number; at: number }> {
  return sql.exec(`SELECT "userId", "source", "next_at" FROM "_ember_auth_sev" WHERE "next_at" IS NOT NULL AND "next_at" <= ? ORDER BY "next_at" LIMIT ?`, now, limit).rows.map((r) => ({ userId: String(r.userId), source: Number(r.source), at: Number(r.next_at) }));
}
/** Every user due by `now` waits until `at`, no attempt counted (the shard is gated on the catalog: nothing ran). */
export function sessionDefer(sql: Sql, now: number, at: number): void {
  sql.exec(`UPDATE "_ember_auth_sev" SET "next_at" = ? WHERE "next_at" IS NOT NULL AND "next_at" <= ?`, at, now);
}

/** An entry to apply, with the state it was picked under. */
export interface SessionEntry {
  source: number;
  pseq: number;
  fn: string;
  args: SessionRowArgs;
  state: SevState;
}
export type SessionTurn = { apply: SessionEntry } | { ask: ResyncReason } | null;

/**
 * What a due user does now (in a transaction): the entry `last + 1`, else the newest resync above `last`; with neither, a
 * resync to ask for (a gap past its bound, or a new epoch), or nothing until `next_at`, which this sets.
 */
export function sessionPick(sql: Sql, userId: string, source: number, now: number): SessionTurn {
  const from = `FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ?`;
  const idle = () => !sql.exec(`SELECT 1 AS x ${from} LIMIT 1`, userId, source).rows.length;
  const st = stateOf(sql, userId, source, genOf(sql, source), now, idle);
  if (st.last !== AWAITING) sql.exec(`DELETE FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ? AND "sev" <= ?`, userId, source, st.last);
  const entry = (r: Record<string, unknown> | undefined): SessionEntry | null => (r ? { source, pseq: Number(r.pseq), fn: String(r.fn), args: JSON.parse(String(r.args)) as SessionRowArgs, state: st } : null);
  const resync = `json_extract("args", '$.kind') = 'sessionsResync'`;
  const next =
    (st.last === AWAITING ? null : entry(sql.exec(`SELECT * ${from} AND "sev" = ? AND NOT ${resync} LIMIT 1`, userId, source, st.last + 1).rows[0])) ??
    entry(sql.exec(`SELECT * ${from} AND ${resync} ORDER BY "sev" DESC, "pseq" DESC LIMIT 1`, userId, source).rows[0]);
  if (next) return { apply: next };
  const wait = (at: number, gap: number, asked = st.askedAt) => void sql.exec(`UPDATE "_ember_auth_sev" SET "next_at" = ?, "gap_since" = ?, "asked_at" = ? WHERE "userId" = ? AND "source" = ?`, at, gap, asked, userId, source);
  if (st.last !== AWAITING && idle()) {
    // Nothing waits. After its last event that is what the row says already (`sessionApplied`): no write.
    sql.exec(`UPDATE "_ember_auth_sev" SET "next_at" = NULL, "gap_since" = NULL, "asked_at" = NULL WHERE "userId" = ? AND "source" = ? AND ("next_at" IS NOT NULL OR "gap_since" IS NOT NULL OR "asked_at" IS NOT NULL)`, userId, source);
    return null;
  }
  const since = st.gapSince ?? now;
  // A new epoch's resync is asked at once; a gap's once the missing event had its time to arrive. Either again after a bound.
  const held = Number(sql.exec(`SELECT "ask_at" FROM "_ember_auth_session_hw" WHERE "source" = ?`, source).rows[0]?.ask_at ?? 0);
  const due = Math.max(st.last === AWAITING ? 0 : since + SESSION_GAP_MS, st.askedAt === null ? 0 : st.askedAt + SESSION_GAP_MS, held);
  if (due > now) return wait(due, since), null;
  // Written before the call, as if answered: what a delivery brings meanwhile sets the user's turn itself, and stands.
  wait(now + SESSION_GAP_MS, since, now);
  return { ask: st.last === AWAITING ? "restore" : "gap" };
}

/** `source` took a request. */
export function sessionAsked(sql: Sql, source: number): void {
  sql.exec(`UPDATE "_ember_auth_session_hw" SET "ask_tries" = 0, "ask_at" = 0 WHERE "source" = ? AND "ask_tries" > 0`, source);
}
/** `source` did not take the request for `users` (picked at `askedAt`): none goes to it before its backoff has passed. */
export function sessionAskFailed(sql: Sql, source: number, users: readonly string[], askedAt: number, now: number, delay: (tries: number) => number): void {
  const tries = Number(sql.exec(`SELECT "ask_tries" FROM "_ember_auth_session_hw" WHERE "source" = ?`, source).rows[0]?.ask_tries ?? 0) + 1;
  const at = now + delay(tries);
  sql.exec(`UPDATE "_ember_auth_session_hw" SET "ask_tries" = ?, "ask_at" = ? WHERE "source" = ?`, tries, at, source);
  for (const id of users) sql.exec(`UPDATE "_ember_auth_sev" SET "asked_at" = NULL, "next_at" = MIN("next_at", ?) WHERE "userId" = ? AND "source" = ? AND "asked_at" = ?`, at, id, source, askedAt);
}

/**
 * What the subscriber is called with for `e`; null when there is nothing to tell it: the user is gone, and it knows, or never
 * heard of them (`last` 0; so too once a tombstone is over, `stateOf`).
 */
export function sessionEvent(e: SessionEntry): SessionEvent | null {
  const a = e.args;
  if (a.kind === "userGone") return { kind: "userGone", userId: a.userId };
  if (a.kind !== "sessionsResync") return { kind: a.kind, userId: a.userId, session: a.session };
  if (a.deleted) return e.state.goneAt === null && e.state.last !== 0 ? { kind: "userGone", userId: a.userId } : null;
  return { kind: "sessionsResync", userId: a.userId, sessions: a.sessions, reason: a.reason, ...(a.truncated ? { truncated: true } : {}) };
}

/** `e` is applied (in the subscriber's transaction): `last` is its `sev`, and every entry at or below it goes. */
export function sessionApplied(sql: Sql, e: SessionEntry, now: number): void {
  const a = e.args;
  const { userId, source, last } = e.state;
  const gone = a.kind === "userGone" || (a.kind === "sessionsResync" && a.deleted === true);
  sql.exec(`DELETE FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ? AND "sev" <= ?`, userId, source, a.sev);
  const more = sql.exec(`SELECT 1 AS x FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ? LIMIT 1`, userId, source).rows.length > 0;
  sql.exec(
    `UPDATE "_ember_auth_sev" SET "last" = ?, "next_at" = ?, "attempts" = 0, "failing_since" = NULL, "error" = NULL, "gap_since" = NULL, "asked_at" = NULL, "unreadable" = NULL, "gone_at" = ? WHERE "userId" = ? AND "source" = ?`,
    a.sev, more ? now : null, gone ? (e.state.goneAt ?? Math.min(a.at, now)) : null, userId, source,
  );
  if (a.kind === "sessionsResync") sql.exec(`INSERT INTO "_ember_auth_resyncs" ("userId", "fromSev", "toSev", "reason", "at") VALUES (?, ?, ?, ?, ?)`, userId, last, a.sev, a.reason, now);
}

/** A failed attempt: that user backs off; answers its attempts (`STUCK_AFTER`: report it). `count`: false when nothing ran. */
export function sessionFailed(sql: Sql, e: SessionEntry, error: string, now: number, delay: (attempts: number) => number, count = true): number {
  const attempts = e.state.attempts + (count ? 1 : 0);
  sql.exec(`UPDATE "_ember_auth_sev" SET "attempts" = ?, "failing_since" = COALESCE("failing_since", ?), "error" = ?, "next_at" = ? WHERE "userId" = ? AND "source" = ?`, attempts, now, error.slice(0, 500), now + delay(Math.max(1, attempts)), e.state.userId, e.source);
  return attempts;
}

/** A user whose next event keeps failing: that event's `sev` and kind. */
export interface StuckSessionUser {
  userId: string;
  sev: number;
  kind: SessionRowArgs["kind"];
  attempts: number;
  since: number | null;
  error: string | null;
}
/** `status().authSessions`: the stuck users (the first `STUCK_LISTED` by id, `stuck` exact) and the last 30 days' resyncs. */
export interface SessionStatus {
  stuckSessionEvents: StuckSessionUser[];
  stuck: number;
  /** Users whose sessions were asked for, and whose Auth object's answer this shard cannot read (asked again every 10 minutes). */
  unreadable: { count: number; users: Array<{ userId: string; since: number }> };
  sessionResyncs: { count: number; users: Array<{ userId: string; fromSev: number; toSev: number; reason: ResyncReason; at: number }> };
}
const STUCK_WHERE = `WHERE "attempts" >= ${STUCK_AFTER}`; // a literal: the partial index's own condition

/** The entry a user is at, or null: `stuckEntry` of one user. */
export function sessionHead(sql: Sql, userId: string, source: number): SessionEntry | null {
  const r = sql.exec(`SELECT * FROM "_ember_auth_sev" WHERE "userId" = ? AND "source" = ?`, userId, source).rows[0];
  return r ? stuckEntry(sql, r) : null;
}

/** The entry a stuck user fails on: what `sessionPick` answers it, read without writing. */
function stuckEntry(sql: Sql, r: Record<string, unknown>): SessionEntry | null {
  const [userId, source, last] = [String(r.userId), Number(r.source), Number(r.last)];
  const e = sql.exec(
    `SELECT * FROM "_ember_auth_session_inbox" WHERE "userId" = ? AND "source" = ? AND (json_extract("args", '$.kind') = 'sessionsResync' OR "sev" = ?) ORDER BY json_extract("args", '$.kind') = 'sessionsResync', "sev" DESC, "pseq" DESC LIMIT 1`,
    userId, source, last === AWAITING ? AWAITING : last + 1,
  ).rows[0];
  if (!e) return null;
  return { source, pseq: Number(e.pseq), fn: String(e.fn), args: JSON.parse(String(e.args)) as SessionRowArgs, state: { userId, source, last, attempts: Number(r.attempts), error: text(r.error), gapSince: num(r.gap_since), askedAt: num(r.asked_at), goneAt: num(r.gone_at) } };
}

export function sessionStatus(sql: Sql): SessionStatus {
  const stuck: StuckSessionUser[] = [];
  for (const r of sql.exec(`SELECT * FROM "_ember_auth_sev" ${STUCK_WHERE} ORDER BY "userId" LIMIT ?`, STUCK_LISTED).rows) {
    const e = stuckEntry(sql, r);
    if (e) stuck.push({ userId: String(r.userId), sev: e.args.sev, kind: e.args.kind, attempts: Number(r.attempts), since: num(r.failing_since), error: r.error === null ? null : String(r.error) });
  }
  return {
    stuckSessionEvents: stuck,
    stuck: Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_sev" ${STUCK_WHERE}`).rows[0]?.n ?? 0),
    unreadable: {
      count: Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_sev" WHERE "unreadable" IS NOT NULL`).rows[0]?.n ?? 0),
      users: sql.exec(`SELECT "userId", "unreadable" FROM "_ember_auth_sev" WHERE "unreadable" IS NOT NULL ORDER BY "userId" LIMIT ?`, STUCK_LISTED).rows.map((r) => ({ userId: String(r.userId), since: Number(r.unreadable) })),
    },
    sessionResyncs: {
      count: Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_resyncs"`).rows[0]?.n ?? 0),
      users: sql.exec(`SELECT "userId", "fromSev", "toSev", "reason", "at" FROM "_ember_auth_resyncs" ORDER BY "at" DESC, rowid DESC LIMIT ?`, STUCK_LISTED).rows.map((r) => ({ userId: String(r.userId), fromSev: Number(r.fromSev), toSev: Number(r.toSev), reason: r.reason as ResyncReason, at: Number(r.at) })),
    },
  };
}

/** What a skip did: the skipped entry's `sev` and kind (a resync of a deleted user is its `userGone`). */
export type SessionSkipAnswer = { skipped: number; event: SessionRowArgs["kind"] } | { notStuck: true } | { needsForce: true; event: "userGone" | "delete"; sev: number };

/**
 * `ember auth events skip <userId> --kind session`: only a user reported stuck. The entry it fails on counts as applied,
 * without the subscriber; the ones after it go on. The user's `userGone`, or a session's `delete`, only with `force`: the app
 * keeps their data, or shows a session that ended.
 */
export function sessionSkip(sql: Sql, userId: string, now: number, force = false): SessionSkipAnswer {
  const r = sql.exec(`SELECT * FROM "_ember_auth_sev" ${STUCK_WHERE} AND "userId" = ? LIMIT 1`, userId).rows[0];
  const e = r && stuckEntry(sql, r);
  if (!e) return { notStuck: true };
  const event = sessionEvent(e)?.kind ?? e.args.kind;
  if ((event === "userGone" || event === "delete") && !force) return { needsForce: true, event, sev: e.args.sev };
  sql.exec(`INSERT INTO "_ember_auth_skips" ("userId", "kind", "event", "uver", "at", "error") VALUES (?, 'session', ?, ?, ?, ?)`, userId, event, e.args.sev, now, r!.error ?? null);
  sessionApplied(sql, e, now);
  return { skipped: e.args.sev, event };
}

/** Per source, the mark and the epoch it belongs to: what an audit after a restore starts from (`InboxMarks.s`). */
export function sessionMarks(sql: Sql): NonNullable<InboxMarks["s"]> {
  return Object.fromEntries(sql.exec(`SELECT "source", "pseq", "epoch" FROM "_ember_auth_session_hw"`).rows.map((r) => [Number(r.source), { mark: Number(r.pseq), epoch: r.epoch === "" ? null : String(r.epoch) }]));
}
/** The session half of the marks a restore carried, in profile sync's shape: `inboxAuditOwed` merges either. */
export function sessionBookmarkMarks(rows: ReadonlyArray<{ bookmark: string; inbox?: InboxMarks }>): Array<{ bookmark: string; inbox: InboxMarks }> {
  return rows.flatMap((r) => {
    if (!r.inbox?.s) return [];
    const inbox: InboxMarks = { e: {} };
    for (const [k, { mark, epoch }] of Object.entries(r.inbox.s)) {
      inbox[Number(k)] = mark;
      inbox.e![Number(k)] = epoch;
    }
    return [{ bookmark: r.bookmark, inbox }];
  });
}

/**
 * The retention, 30 days: tombstones, resyncs, skips and bookmarks' marks. By the shard's maintenance, which stands down on
 * an idle shard: there they stay until it is written to again (an expired tombstone counts for nothing meanwhile, `stateOf`).
 */
export function sessionPrune(sql: Sql, now: number): void {
  const cutoff = now - SYNC_TOMBSTONE_MS;
  // One with entries waiting is not over: `stateOf` starts it again at its next one.
  sql.exec(`DELETE FROM "_ember_auth_sev" WHERE "gone_at" IS NOT NULL AND "gone_at" < ? AND "next_at" IS NULL`, cutoff);
  sql.exec(`DELETE FROM "_ember_auth_resyncs" WHERE "at" < ?`, cutoff);
  sql.exec(`DELETE FROM "_ember_auth_skips" WHERE "at" < ?`, cutoff);
  sql.exec(`DELETE FROM "_ember_auth_bookmark_marks" WHERE "at" < ?`, cutoff);
}
