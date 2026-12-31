// Session events, the user's Auth object's side (#235, docs/design/auth-commands.md §9.2). Pure SQL over the Auth DO's
// `SqlStorage` (no Cloudflare API: the Node walk runs it over `node:sqlite`); `auth-outbox.ts` calls it.
//
// - **The journal** (`_ember_session_journal`): `@freecorps/ember-auth`'s triggers on the session and user tables write it
//   in the transaction of the write itself (`sessionJournalDDL`), with the session's image. Only while the app
//   subscribes: else there is no trigger, and no row.
// - **Conversion** (`convertSessions`): journal rows, in order, become rows of the queue `_ember_session_outbox`, each with
//   the user's next `sev` to its target (`_ember_auth_session_sev`), one transaction per page.
// - **Resyncs** (`resyncSessions`): a user's sessions as they are, behind everything the user's journal holds. That is
//   converted first, in the same transaction: a resync never shows a session whose event is still to come.
// - **The audit** (`auditSessions`): a page of the users whose last row to a restored app shard is above its mark.

import type { ResyncReason, SessionImage, SessionRowArgs } from "./auth-session-inbox.ts";
import { AUDIT_PAGE, newRowDue, outboxDDL, queueIndexes, type AuditCursor, type AuditPage, type OutQueue, type StorageSql } from "./auth-sync-out.ts";
import { isKnownShard, isValidShardName } from "./shard-name.ts";

/** What the Auth class answers about the app's subscription (`@freecorps/ember-auth`'s `SESSION_EVENTS`). */
export interface SessionSource {
  /** This Auth object's number (0 at N = 1). */
  self: number;
  /** The subscriber (`"module:export"`). */
  fn: string;
  /** The app's `to`: the app shard a session's events go to. */
  to(session: { id: string; userId: string; createdAt: number }): string;
  /** A user's sessions, the latest to expire first, at most `limit`; null when there is no such user. */
  sessions(userId: string, limit: number): SessionImage[] | null;
  /** The shard kinds the app declares, which the runtime adds: `to` names one of them. */
  kinds?: ReadonlySet<string> | null;
}
/** The registered symbol of the Auth class's `SessionSource` method. */
export const SESSION_EVENTS = Symbol.for("ember.auth.sessionEvents");

/** Written by the triggers on the session and user tables (`@freecorps/ember-auth`'s `sessionJournalDDL`). */
export const SESSION_JOURNAL_TABLE = "_ember_session_journal";
export const SESSION_OUTBOX = "_ember_session_outbox";
export const SESSION_SEV_TABLE = "_ember_auth_session_sev";
export const SESSION_QUEUE: OutQueue = { label: "session events", table: SESSION_OUTBOX, sev: SESSION_SEV_TABLE, mine: () => "", exactTip: true };
/** `sev`: the user's last number to `target`; `pseq`: the user's last row to it (the audit's order); `gone_at`: told it was deleted. */
export const SESSION_OUT_DDL = [
  outboxDDL(SESSION_OUTBOX),
  ...queueIndexes(SESSION_OUTBOX),
  `CREATE TABLE IF NOT EXISTS "${SESSION_SEV_TABLE}" ("userId" TEXT NOT NULL, "target" TEXT NOT NULL, "sev" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, "gone_at" INTEGER, PRIMARY KEY ("userId", "target")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${SESSION_SEV_TABLE}_pseq" ON "${SESSION_SEV_TABLE}" ("target", "pseq")`,
  `CREATE INDEX IF NOT EXISTS "${SESSION_SEV_TABLE}_gone" ON "${SESSION_SEV_TABLE}" ("gone_at") WHERE "gone_at" IS NOT NULL`,
];

/** Journal rows one conversion transaction takes. */
export const SESSION_CONVERT_PAGE = 100;
/** Sessions a resync carries, the latest to expire: past it, `truncated`. */
export const SESSION_RESYNC_MAX = 500;
/**
 * A deleted user's numbering is kept a week longer than the app shard's tombstone (30 days, `SYNC_TOMBSTONE_MS`): one
 * imported again under the same id never restarts at 1 where the tombstone still counts.
 */
export const SESSION_GONE_MS = 37 * 86_400_000;

type Body = { kind: "create" | "update" | "delete"; session: SessionImage } | { kind: "userGone" } | { kind: "sessionsResync"; sessions: SessionImage[]; reason: ResyncReason; truncated?: true; deleted?: true };

/** One row to `target`, in the caller's transaction: an event takes the user's next `sev`, a resync carries the last one. */
function push(sql: StorageSql, fn: string, target: string, userId: string, at: number, now: number, body: Body): void {
  const held = sql.exec(`SELECT "sev", "gone_at" FROM "${SESSION_SEV_TABLE}" WHERE "userId" = ? AND "target" = ?`, userId, target).toArray()[0];
  const sev = Number(held?.sev ?? 0) + (body.kind === "sessionsResync" ? 0 : 1);
  const prev = Number(sql.exec(`SELECT MAX("pseq") AS p FROM "${SESSION_SEV_TABLE}" WHERE "target" = ?`, target).toArray()[0]?.p ?? 0);
  const args = { ...body, userId, sev, key: crypto.randomUUID(), prev, at } satisfies SessionRowArgs;
  sql.exec(`INSERT INTO "${SESSION_OUTBOX}" (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ${newRowDue(SESSION_OUTBOX)}, ?)`, args.key, fn, target, body.kind, JSON.stringify(args), target, now);
  const seq = Number(sql.exec(`SELECT last_insert_rowid() AS s`).toArray()[0]!.s);
  const gone = body.kind === "userGone" || (body.kind === "sessionsResync" && body.deleted === true);
  sql.exec(
    `INSERT INTO "${SESSION_SEV_TABLE}" ("userId", "target", "sev", "pseq", "gone_at") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("userId", "target") DO UPDATE SET "sev" = excluded."sev", "pseq" = excluded."pseq", "gone_at" = excluded."gone_at"`,
    userId, target, sev, seq, gone ? Number(held?.gone_at ?? at) : null,
  );
}

/** The app's `to`, given the fields that never change (a session's events all go to one shard), and its answer checked. */
function targetOf(src: SessionSource, s: SessionImage): string {
  const target: unknown = src.to({ id: s.id, userId: s.userId, createdAt: s.createdAt });
  if (typeof target !== "string" || !isValidShardName(target)) throw new Error(`ember.replicate.events.session.to answered ${JSON.stringify(target)}, which is not a shard name`);
  // A shard of a kind nobody declared would take the event, and no client reaches it: held here, where it is told.
  if (!isKnownShard(src.kinds ?? null, target)) throw new Error(`ember.replicate.events.session.to answered ${JSON.stringify(target)}, a shard kind the schema does not declare`);
  return target;
}

function convertRow(sql: StorageSql, src: SessionSource, r: Record<string, unknown>, now: number): void {
  const userId = String(r.user_id);
  const at = Number(r.at);
  if (r.kind === "gone") {
    // The user's last event, to every shard that got one of theirs and has not been told yet.
    for (const t of sql.exec(`SELECT "target" FROM "${SESSION_SEV_TABLE}" WHERE "userId" = ? AND "gone_at" IS NULL ORDER BY "target"`, userId).toArray()) push(sql, src.fn, String(t.target), userId, at, now, { kind: "userGone" });
    return;
  }
  const session = JSON.parse(String(r.data)) as SessionImage;
  const kind = r.kind as "create" | "update" | "delete";
  const target = targetOf(src, session);
  // A session that outlived its user (no foreign key) says nothing more once `userGone` was sent; a create is a new user.
  if (kind !== "create" && sql.exec(`SELECT 1 AS x FROM "${SESSION_SEV_TABLE}" WHERE "userId" = ? AND "target" = ? AND "gone_at" IS NOT NULL`, userId, target).toArray().length) return;
  push(sql, src.fn, target, userId, at, now, { kind, session });
}

/** One page of the journal into the queue, in the caller's transaction; answers how many rows it took. */
export function convertSessions(sql: StorageSql, src: SessionSource, now: number, limit = SESSION_CONVERT_PAGE): number {
  const rows = sql.exec(`SELECT * FROM "${SESSION_JOURNAL_TABLE}" ORDER BY "seq" LIMIT ?`, limit).toArray();
  for (const r of rows) convertRow(sql, src, r, now);
  if (rows.length) sql.exec(`DELETE FROM "${SESSION_JOURNAL_TABLE}" WHERE "seq" <= ?`, rows.at(-1)!.seq);
  return rows.length;
}

/**
 * The sessions of `users` as they are, to `target`, in the caller's transaction, behind what their journal rows become.
 * Those of the other users wait for their turn: users are not ordered with each other.
 */
export function resyncSessions(sql: StorageSql, src: SessionSource, target: string, users: ReadonlyArray<{ userId: string; reason: ResyncReason }>, now: number): void {
  const ids = JSON.stringify(users.map((u) => u.userId));
  for (const r of sql.exec(`SELECT * FROM "${SESSION_JOURNAL_TABLE}" WHERE "user_id" IN (SELECT "value" FROM json_each(?)) ORDER BY "seq"`, ids).toArray()) convertRow(sql, src, r, now);
  sql.exec(`DELETE FROM "${SESSION_JOURNAL_TABLE}" WHERE "user_id" IN (SELECT "value" FROM json_each(?))`, ids);
  for (const { userId, reason } of users) {
    const all = src.sessions(userId, SESSION_RESYNC_MAX + 1);
    if (all === null) {
      // Dated when the user was deleted, never now: the app shard's tombstone must be over before this numbering is forgotten.
      const held = sql.exec(`SELECT "gone_at" FROM "${SESSION_SEV_TABLE}" WHERE "userId" = ? AND "target" = ?`, userId, target).toArray()[0];
      push(sql, src.fn, target, userId, held ? Number(held.gone_at ?? now) : 0, now, { kind: "sessionsResync", sessions: [], reason, deleted: true });
      continue;
    }
    const sessions = all.slice(0, SESSION_RESYNC_MAX).filter((s) => targetOf(src, s) === target);
    push(sql, src.fn, target, userId, now, now, { kind: "sessionsResync", sessions, reason, ...(all.length > SESSION_RESYNC_MAX ? { truncated: true } : {}) });
  }
}

/** This queue's last `seq` (an audit's ceiling). */
const lastSeq = (sql: StorageSql): number => Number(sql.exec(`SELECT COALESCE((SELECT "seq" FROM "sqlite_sequence" WHERE "name" = '${SESSION_OUTBOX}'), 0) AS s`).toArray()[0]?.s ?? 0);

/**
 * One page of an app shard's audit after its restore, in the caller's transaction: a resync for each user whose last row to
 * `target` is above `from` (0: every one), in the queue's order, under the ceiling its first page fixed.
 */
export function auditSessions(sql: StorageSql, src: SessionSource, target: string, from: number, cursor: AuditCursor | undefined, now: number, limit = AUDIT_PAGE): AuditPage {
  const until = cursor?.until ?? lastSeq(sql);
  const users = sql
    .exec(`SELECT "userId", "pseq" FROM "${SESSION_SEV_TABLE}" WHERE "target" = ? AND "pseq" > ? AND "pseq" <= ? ORDER BY "pseq" LIMIT ?`, target, Math.max(from, cursor?.after ?? 0), until, limit)
    .toArray();
  resyncSessions(sql, src, target, users.map((u) => ({ userId: String(u.userId), reason: "restore" as const })), now);
  return { sent: users.length, next: users.length === limit ? { after: Number(users.at(-1)!.pseq), until, ...(from === 0 ? { all: true } : {}) } : null };
}

/** Whether `pruneSessions` has anything to do: one index seek. */
export const sessionsToPrune = (sql: StorageSql, now: number): boolean => sql.exec(`SELECT 1 FROM "${SESSION_SEV_TABLE}" WHERE "gone_at" IS NOT NULL AND "gone_at" < ? LIMIT 1`, now - SESSION_GONE_MS).toArray().length > 0;

/**
 * The deleted users past their retention go, but for the last row to a target: the next one's `prev` is read from it, and
 * a lower one would tell that app shard this numbering went back. It is looked at again a retention later.
 */
export function pruneSessions(sql: StorageSql, now: number): void {
  const old = now - SESSION_GONE_MS;
  sql.exec(`UPDATE "${SESSION_SEV_TABLE}" SET "gone_at" = ? WHERE "gone_at" IS NOT NULL AND "gone_at" < ? AND "pseq" = (SELECT MAX(x."pseq") FROM "${SESSION_SEV_TABLE}" x WHERE x."target" = "${SESSION_SEV_TABLE}"."target")`, now, old);
  sql.exec(`DELETE FROM "${SESSION_SEV_TABLE}" WHERE "gone_at" IS NOT NULL AND "gone_at" < ?`, old);
}
