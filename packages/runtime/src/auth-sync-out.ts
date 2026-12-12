// Profile sync from an Auth shard at N > 1, the sending side (docs/design/auth-sharding.md §5.2, #217 c5c). Pure SQL over
// the Auth DO's `SqlStorage` (no Cloudflare API: the Node walk runs it over `node:sqlite`); `auth-outbox.ts` calls it.
//
// - **The row** (`recordSync`): taken from the shard's consistent read (`@freecorps/ember-auth`'s `AppSyncShard.read`:
//   the user row and its `uver` in one statement), never from the hook's argument, in the caller's transaction, with
//   the `_ember_auth_user_sev` row naming the queue it travels in (this shard, its outbox `seq`).
// - **Delivery** (`drainTargets`): per target app shard, in order, never parked: a target that fails backs off (up to
//   the outbox's cap) and is retried for as long as its rows exist, and holds only its own rows. The app shard answers
//   the highest `seq` it recorded from this shard; the rows up to it go.

import type { InboxDelivery, SyncRowArgs } from "./auth-inbox.ts";

/** A user's state on its home (`@freecorps/ember-auth`'s `SyncRead`): its row and `uver`, or its delete (`uver` while the meta tombstone lasts). */
export type AppSyncRead = { user: Record<string, unknown> & { id: string }; uver: number } | { deleted: true; uver: number | null };

export type StorageSql = { exec(q: string, ...p: unknown[]): { toArray(): Record<string, unknown>[] } };
export interface AppSyncShard {
  self: number;
  n: number;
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

/** The users an audit re-sends to `target`: those whose latest row to it from this shard is above the app shard's mark. */
export function auditUsers(sql: StorageSql, self: number, target: string, mark: number): string[] {
  return sql.exec(`SELECT "userId" FROM "_ember_auth_user_sev" WHERE "target" = ? AND "source" = ? AND "pseq" > ? AND "kind" = 'profile'`, target, self, mark).toArray().map((r) => String(r.userId));
}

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
}): Promise<number | null> {
  const { sql } = o;
  const headsSql = `SELECT o."shard", o."seq", o."attempts", o."next_at" FROM _ember_outbox o WHERE o."seq" = (SELECT MIN("seq") FROM _ember_outbox WHERE "shard" = o."shard")`;
  const now = o.now();
  const due = sql.exec(headsSql).toArray().filter((h) => Number(h.next_at) <= now);
  await Promise.all(
    due.map(async (h) => {
      const target = String(h.shard);
      const rows = sql.exec(`SELECT seq, fn, args FROM _ember_outbox WHERE shard = ? ORDER BY seq LIMIT ?`, target, o.batch).toArray();
      try {
        const ack = await o.send(target, rows.map((r) => ({ pseq: Number(r.seq), fn: String(r.fn), args: JSON.parse(String(r.args)) as SyncRowArgs })));
        o.tx(() => {
          sql.exec(`DELETE FROM _ember_outbox WHERE shard = ? AND seq <= ?`, target, ack);
          sql.exec(`UPDATE _ember_outbox SET attempts = 0, next_at = 0, last_error = NULL WHERE seq = (SELECT MIN(seq) FROM _ember_outbox WHERE shard = ?)`, target);
        });
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        const attempts = Number(h.attempts) + 1;
        if (attempts === o.warnAfter) console.warn(`ember: auth profile sync to ${target} has failed ${attempts} times (retried, never parked): ${err}`);
        o.tx(() => sql.exec(`UPDATE _ember_outbox SET attempts = ?, next_at = ?, last_error = ? WHERE seq = ?`, attempts, o.now() + o.delay(attempts), err.slice(0, 500), h.seq));
      }
    }),
  );
  const next = sql.exec(`SELECT MIN(h.next_at) AS m FROM (${headsSql}) h`).toArray()[0]?.m;
  return next === null || next === undefined ? null : Number(next);
}
