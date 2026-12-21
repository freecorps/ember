// Profile sync from an Auth shard at N > 1, the sending side (docs/design/auth-sharding.md §5.2, #217 c5c). Pure SQL over
// the Auth DO's `SqlStorage` (no Cloudflare API: the Node walk runs it over `node:sqlite`); `auth-outbox.ts` calls it.
//
// - **The row** (`recordSync`): taken from the shard's consistent read (`@freecorps/ember-auth`'s `AppSyncShard.read`:
//   the user row and its `uver` in one statement), never from the hook's argument, in the caller's transaction, with
//   the `_ember_auth_user_sev` row naming the queue it travels in (this shard, its outbox `seq`).
// - **Delivery** (`drainTargets`): per target app shard, in order, never parked: a target that fails backs off (up to
//   the outbox's cap) and is retried for as long as its rows exist, and holds only its own rows. The app shard answers
//   the highest `seq` it recorded from this shard; the rows up to it go. A send past its timeout is a failure. Every
//   row carries the outbox's lineage epoch (#396), which the app shard's mark belongs to.
// - **The restore audit** (`auditUsers`): one page at a time, under a ceiling (review A M2).

import type { InboxDelivery, SyncRowArgs } from "./auth-inbox.ts";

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

/** At N > 1, outbox rows are read per target (`drainTargets`) and the audit selects by `(target, source, pseq)`. */
export const SYNC_OUT_DDL = `CREATE INDEX IF NOT EXISTS "_ember_outbox_target" ON "_ember_outbox" ("shard", "seq")`;

/**
 * Records user `id`'s current state for its target (or `o.target`: the audit's), in the caller's transaction. A delete's
 * fields come from `old` (the hook's argument or the journal's row: the user is gone), its `uver` from the meta
 * tombstone. Answers false when there is nothing to send (no state known).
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
  sql.exec(`INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, o.key, o.fn, target, args.event, JSON.stringify(args), o.now, o.now);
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

/** One delivery pass, every due target at once; answers when the next one is due (null: nothing queued). */
export async function drainTargets(o: {
  sql: StorageSql;
  tx: (fn: () => void) => void;
  now: () => number;
  batch: number;
  delay: (attempts: number) => number;
  /** Warned once, when a target's head has failed this many times (it is never parked). */
  warnAfter: number;
  send: (target: string, rows: InboxDelivery[]) => Promise<number>;
  /**
   * A send slower than this counts as a failed attempt (review A m5): a slow target backs off like a failing one and
   * never holds the pass, so the others' next pass, past their own acknowledgement. Its late answer is not waited for (a
   * re-send at or below the app shard's mark is a duplicate there).
   */
  timeoutMs?: number;
  /** Rows acknowledged and sends failed in this pass, added to (`drain`'s report). */
  counts?: { delivered: number; failed: number };
  /**
   * #396: the outbox's lineage epoch (`auth-outbox.ts`' `outboxEpoch`), stamped on every row sent. The `seq` numbers
   * are this lineage's: a restore of the Auth shard or a rebuild of its outbox starts another one.
   */
  epoch?: string;
}): Promise<number | null> {
  const { sql } = o;
  const headsSql = `SELECT o."shard", o."seq", o."attempts", o."next_at" FROM _ember_outbox o WHERE o."seq" = (SELECT MIN("seq") FROM _ember_outbox WHERE "shard" = o."shard")`;
  const now = o.now();
  const due = sql.exec(headsSql).toArray().filter((h) => Number(h.next_at) <= now);
  await Promise.all(
    due.map(async (h) => {
      const target = String(h.shard);
      const rows = sql.exec(`SELECT seq, fn, args FROM _ember_outbox WHERE shard = ? ORDER BY seq LIMIT ?`, target, o.batch).toArray();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const sent = o.send(target, rows.map((r) => ({ pseq: Number(r.seq), fn: String(r.fn), args: JSON.parse(String(r.args)) as SyncRowArgs, ...(o.epoch === undefined ? {} : { epoch: o.epoch }) })));
        const ack = o.timeoutMs === undefined ? await sent : await Promise.race([sent, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${o.timeoutMs} ms`)), o.timeoutMs)))]);
        if (o.counts) o.counts.delivered += rows.filter((r) => Number(r.seq) <= ack).length;
        o.tx(() => {
          sql.exec(`DELETE FROM _ember_outbox WHERE shard = ? AND seq <= ?`, target, ack);
          sql.exec(`UPDATE _ember_outbox SET attempts = 0, next_at = 0, last_error = NULL WHERE seq = (SELECT MIN(seq) FROM _ember_outbox WHERE shard = ?)`, target);
        });
      } catch (e) {
        if (o.counts) o.counts.failed++;
        const err = e instanceof Error ? e.message : String(e);
        const attempts = Number(h.attempts) + 1;
        if (attempts === o.warnAfter) console.warn(`ember: auth profile sync to ${target} has failed ${attempts} times (retried, never parked): ${err}`);
        o.tx(() => sql.exec(`UPDATE _ember_outbox SET attempts = ?, next_at = ?, last_error = ? WHERE seq = ?`, attempts, o.now() + o.delay(attempts), err.slice(0, 500), h.seq));
      } finally {
        // Undefined: no timeout was asked for (or the send threw before one started), so there is no timer to clear.
        if (timer !== undefined) clearTimeout(timer);
      }
    }),
  );
  const next = sql.exec(`SELECT MIN(h.next_at) AS m FROM (${headsSql}) h`).toArray()[0]?.m;
  return next === null || next === undefined ? null : Number(next);
}
