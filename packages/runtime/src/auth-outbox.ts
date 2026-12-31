// Profile sync outbox (PLAN §9): the Auth DO records every user create/update/delete in its own SQLite (same
// Durable Object, written synchronously from Better Auth's `databaseHooks.user.*.after`) and an alarm delivers each
// row as `internal.users.sync` to the target shard, in order, with retries. Delivery is at-least-once over the wire
// and exactly-once in effect: every row carries an idempotency key the Shard dedups on (`_ember_dedup`).
//
// Crash gap (closed): Better Auth runs `databaseHooks.*.after` once the user write has committed, so an Auth DO that
// dies between the write and the hook would lose the change. @freecorps/ember-auth installs SQLite triggers on the
// user table that journal every write in `_ember_user_journal` *in the same transaction* (USER_JOURNAL_TABLE). The
// hook writes its outbox row and deletes the matching journal row atomically; a journal row older than
// `journalGraceMs` therefore belongs to a change whose hook never ran (crash, or a plugin writing around the hooks),
// and the alarm turns it into an outbox row carrying the user's *current* state (delete: just the id).

import { authReplicaSource, flattenFunctions, type ReplicaTableSpec } from "@freecorps/ember-server";
import { guarded, GUARD_DDL } from "@freecorps/ember-server/turn-guard";
import { alarmTime } from "./alarm-time.ts";
import { authReplicaReader, replicaTablesOfSpec, type AuthReplicaSpec } from "./auth-replicas.ts";
import { getEmberConfig, isValidShardName, type EmberEnv, type ReplicationSourceRpc } from "./config.ts";
import { drainReplication, ensureReplicationTables, nextReplicationAt, REPLICATION_META, REPLICATION_TARGETS, replicationOutbox, replicationTargets, replicationWaits, requestSnapshot, resyncRestored, type ReplicationOptions, type ReplicationOutbox, type ReplicationTargetRow } from "./replication.ts";
import type { Shard } from "./shard.ts";
import { stayAwake } from "./stay-awake.ts";
import { holdWhileAlone, keepOpen, OPEN_SENDS, openUntil, SEND_WAIT_MS, settled, within, type Late, type OpenSends } from "./slow-sends.ts";
import { shardStub, singletonStub } from "./stubs.ts";
import { announceLineage, ANNOUNCE_PAGE, APP_SYNC, AUDIT_PAGE, auditUsers, drainTargets, lastOutboxSeq, outboxDDL, plainUser, PROFILE_QUEUE, recordSync, SYNC_OUT_DDL, type AppSyncRead, type AppSyncShard, type AuditCursor, type AuditPage, type DrainPace, type LineageEnd, type OutQueue } from "./auth-sync-out.ts";
import { LINEAGE_EPOCH, type InboxAnswer, type InboxLineage, type LineageWhy, type SyncRowArgs } from "./auth-inbox.ts";
import type { ResyncReason, SessionRowArgs } from "./auth-session-inbox.ts";
import { auditSessions, convertSessions, pruneSessions, resyncSessions, sessionsToPrune, SESSION_CONVERT_PAGE, SESSION_EVENTS, SESSION_JOURNAL_TABLE, SESSION_OUT_DDL, SESSION_OUTBOX, SESSION_QUEUE, SESSION_SEV_TABLE, type SessionSource } from "./auth-session-out.ts";
import { recordLineageEvent } from "./metrics.ts";
import { knownShardKinds } from "./shard-name.ts";

export type UserChangeEvent = "create" | "update" | "delete";

/** What `internal.users.sync` receives. Dates are ms since epoch; hidden fields never leave the Auth DO. */
export interface UserSyncArgs {
  event: UserChangeEvent;
  user: Record<string, unknown> & { id: string };
  /** Idempotency key of this outbox row (also used by the runtime to dedup redeliveries). */
  key: string;
}

export interface AuthOutboxOptions {
  /** Internal mutation to call. Default `"users:sync"` (`internal.users.sync`); nothing is recorded if absent. */
  fn?: string;
  /** Target shard (`<kind>:<key>`), fixed or per user. Default `"global:main"`. */
  shard?: string | ((user: Record<string, unknown>) => string);
  /** Attempts before a row is parked as dead (kept for inspection). Default 10. */
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Rows delivered per alarm turn. Default 50. */
  batch?: number;
  /** A journal row older than this has lost its hook (crash) and is recovered by the alarm. Default 60 s. */
  journalGraceMs?: number;
  /**
   * A delivery to an app shard (profile sync, session events, replication) slower than this counts as failed: sent again
   * with a backoff, never parked. The others never wait for it: the alarm's turn goes on after a second (#597). Default 10 s.
   */
  sendTimeoutMs?: number;
  /** At N Auth shards: users re-sent per page of a restore audit (one transaction each). Default 200. */
  auditPage?: number;
  /**
   * Better Auth organizations in each org shard (PLAN §22 L3): what `authReplicaSpec(config)` of
   * `@freecorps/ember-auth` computes (the CLI embeds it). Requires `ember.replicate` in auth.config.ts (the triggers).
   */
  replicate?: AuthReplicaSpec;
  /** Delivery tuning of the replication (replication.ts). */
  replication?: Pick<ReplicationOptions, "maxAttempts" | "backoffBaseMs" | "backoffMaxMs" | "batch" | "pageSize" | "timeoutMs" | "deliver">;
  /** DO namespace binding of the `Auth` class (admin resyncs reach it). Default "AUTH". */
  binding?: string;
}

/** Written by triggers on the Better Auth user table (@freecorps/ember-auth `userJournalDDL`). */
export const USER_JOURNAL_TABLE = "_ember_user_journal";

/** Loads a user's current row (the Auth DO's `userForSync`), or null when it no longer exists. */
export type UserLoader = (id: string) => Promise<Record<string, unknown> | null>;

export interface OutboxRow {
  seq: number;
  key: string;
  fn: string;
  shard: string;
  event: UserChangeEvent;
  attempts: number;
  next_at: number;
  dead: number;
  last_error: string | null;
}

/** Storage + env as `@freecorps/ember-auth`'s `onUserChange` hook passes them. */
type HookCtx = { storage: DurableObjectStorage; env: Record<string, unknown>; shard?: AppSyncShard };

/**
 * `key` has no UNIQUE index (one more row written per insert): every key is unique by construction (a random UUID, or
 * the journal row's AUTOINCREMENT `seq` for a recovered change), nothing looks a row up by it, and the dedup is the
 * target shard's (`dedupKey`). A table an older runtime created with the index is rebuilt once (`ensureOutbox`).
 */
const DDL = outboxDDL("_ember_outbox");
const OUTBOX_COLUMNS = "seq, key, fn, shard, event, args, attempts, next_at, dead, last_error, created_at";

/** What the wrapped `Auth` class answers about replication (`replicaStatus`). */
export interface AuthReplicationStatus {
  enabled: boolean;
  /** Journal rows not converted yet. */
  journal: number;
  /** The journal conversion keeps failing (retried with backoff): how often, the last error, the next try. */
  convert: { failures: number; retryAt: number; error: string } | null;
  targets: ReplicationTargetRow[];
  next: number | null;
  /** Admin API level 18: the outbox as a whole (depth, parked rows, oldest waiting row, the source's seq). */
  outbox: ReplicationOutbox;
  /** Attempts before a batch (or a resync) is parked. */
  maxAttempts: number;
  /** Re-check B: snapshots waiting for their members' current fields (D-94), the oldest's start and report. */
  waiting: { count: number; oldestSince: number | null; oldest: string | null };
}

export interface AuthOutbox {
  /** Pass as `emberAuth(config, { onUserChange })`. */
  onUserChange(event: UserChangeEvent, user: Record<string, unknown>, ctx: HookCtx): Promise<void>;
  /** Adds the delivery alarm (and an `outbox()` RPC for inspection) to the `Auth` Durable Object class. */
  wrap<C extends abstract new (...args: any[]) => object>(Auth: C): C;
  /** One delivery pass (what the alarm runs): recovers orphaned journal rows first when `loadUser` is given. */
  drain(storage: DurableObjectStorage, env: Record<string, unknown>, loadUser?: UserLoader, shard?: AppSyncShard): Promise<{ delivered: number; failed: number; recovered: number }>;
  /**
   * For `createEmberWorker({ replicas })`: the replica tables the shards get and the Auth DO as their source (admin
   * resyncs). Undefined without `replicate`.
   */
  replicas?: { tables: ReplicaTableSpec[]; sources: Record<string, (env: EmberEnv) => ReplicationSourceRpc> };
}

/** The Auth object's SQLite: a transaction of it is saved whole or not at all (docs/design/partial-writes.md §4). The maps here are keyed by its `sql`. */
const dbOf = (storage: DurableObjectStorage) => guarded(storage, "the Auth object");
/** Per Auth DO instance (its `SqlStorage`): what is known to exist, so a request does not probe or run DDL again. */
const journalSeen = new WeakSet<SqlStorage>();
const outboxReady = new WeakSet<SqlStorage>();
/** Users one `appSyncRows` call reads (#396: an app shard's reconciles, a page per call). */
const APP_SYNC_ROWS = 500;
/** The next look of an Auth object that may send nothing (#507): a deploy that fixes its config finds the alarm set. */
const FIELDS_RETRY_MS = 10 * 60_000;
/**
 * The same when a plugin's `init` failed or has not ended: only another object runs it again, and Cloudflare drops an
 * idle one from memory after up to 140 s, which a sooner alarm would keep from happening.
 */
const INIT_RETRY_MS = 3 * 60_000;
/** The app shards an Auth shard's status lists (§9, #217 c6): the endpoint asks each for its inbox. */
export const SYNC_TARGETS_LISTED = 100;
const metaReady = new WeakSet<SqlStorage>();
const replicationReady = new WeakSet<SqlStorage>();
const sessionsReady = new WeakSet<SqlStorage>();
/** The sends each instance's turns went on without (#597). */
const openSends = new WeakMap<SqlStorage, OpenSends>();
/** Characters of rows one delivery carries: a resync may be hundreds of sessions, and an RPC holds 32 MiB. */
const DELIVERY_BYTES = 4 * 1024 * 1024;
/** Users one `sessionResync` call names (`SESSION_ASK_PAGE` of the app shard). */
const SESSION_RESYNC_USERS = 500;

/**
 * The wrapped Auth DO of each instance's storage, registered by the wrap's constructor. Whether it is one of N > 1 Auth
 * shards is its class's answer (#217 c5c review B M-A): `[APP_SYNC]` is defined exactly when its layout has a numbered
 * shard, never decided from storage (a table left by an earlier layout outlives it: shard 0 at N > 1 is the N = 1
 * object). No read: at N = 1 a map lookup and a method call. A storage no wrapped object owns is N = 1's.
 */
type AppSyncOwner = { [APP_SYNC]?: () => AppSyncShard | undefined; [AUTH_HIDDEN_USER]?: () => ReadonlySet<string> | undefined };
/** The `user` fields the config hides (`@freecorps/ember-auth`'s `AUTH_HIDDEN_USER`, #507). */
const AUTH_HIDDEN_USER = Symbol.for("ember.auth.hiddenUser");
/** #235: the app's subscription to session events, as the wrapped class answers it (undefined: none). */
type SessionOwner = { [SESSION_EVENTS]?: () => SessionSource | undefined };
const sessionsOf = (o: object): SessionSource | undefined => (o as SessionOwner)[SESSION_EVENTS]?.();
/** The same, to read or queue with it: `to` is held to the kinds the app declares. */
const sessionSourceOf = (o: object): SessionSource | undefined => {
  const src = sessionsOf(o);
  return src && { ...src, kinds: knownShardKinds(getEmberConfig().schema.manifest) };
};
const owners = new WeakMap<SqlStorage, AppSyncOwner>();
function isShardedAuth(sql: SqlStorage): boolean {
  return owners.get(sql)?.[APP_SYNC]?.() !== undefined;
}

/** The user journal (created by the boot's triggers, never dropped: a positive answer is kept). */
function hasJournal(sql: SqlStorage): boolean {
  if (journalSeen.has(sql)) return true;
  const has = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${USER_JOURNAL_TABLE}'`).toArray().length > 0;
  if (has) journalSeen.add(sql);
  return has;
}

/** Where the outbox's lineage epoch is kept (#396): the Auth DO's small key-value table (`replicate` uses it too). */
const OUTBOX_META = REPLICATION_META;
/** A queue to app shards with its lineage: where its epoch is kept, and the announcement of a newer one in progress. */
interface Lane {
  queue: OutQueue;
  epochKey: string;
  announceKey: string;
  /** Per instance: the lineage checked by `outboxEpoch` (a new instance checks again). */
  lineages: WeakMap<SqlStorage, { epoch: string; why: LineageWhy }>;
  /** Per instance: when targets left by a pass that mostly failed are sent to again. */
  pace: WeakMap<SqlStorage, DrainPace>;
}
const PROFILE: Lane = { queue: PROFILE_QUEUE, epochKey: "outbox_epoch", announceKey: "outbox_announce", lineages: new WeakMap(), pace: new WeakMap() };
/** #235: session events' own, so a restore is noticed by each queue for itself. */
const SESSIONS: Lane = { queue: SESSION_QUEUE, epochKey: "session_epoch", announceKey: "session_announce", lineages: new WeakMap(), pace: new WeakMap() };
/**
 * What `outbox_announce` holds: the epoch, and the cursor over the targets (null: every page sent). Kept until that is null
 * and no target is left in `UNTOLD`. A runtime from before #593 kept those in `retry` and its cursor in `after`. It finds `""`
 * there now, so after a rollback it tells every target again, which changes nothing at one that was told.
 */
type Announcement = { epoch: string; cursor: string | null };
type StoredAnnouncement = { epoch: string; after: string | null; cursor?: string | null; retry?: Record<string, { tries: number; at: number }> };
/**
 * The targets whose call failed, each with its tries and when it is next due (#396 re-check: retried until it answers): a row for
 * each and not one value (#593), since every app shard can fail at once. `queue`: the lane's `announceKey`.
 */
const UNTOLD = "_ember_auth_untold";
const UNTOLD_DDL = `CREATE TABLE IF NOT EXISTS ${UNTOLD} ("queue" TEXT NOT NULL, "target" TEXT NOT NULL, "tries" INTEGER NOT NULL, "at" INTEGER NOT NULL, PRIMARY KEY ("queue", "target")) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${UNTOLD}_due ON ${UNTOLD} ("queue", "at")`;
/**
 * What `outbox_epoch` holds: the epoch, the platform's bookmark generation it was minted or last checked under (null:
 * unreadable then) and why it was minted; or, after the rebuild of the outbox, only that (`rebuilt`) and the epoch it
 * replaced (`after`: the next one is minted past it).
 */
type StoredLineage = { epoch: string; gen: string | null; why: LineageWhy } | { rebuilt: true; after: string | null };

/**
 * The platform's bookmark generation: the first field of `getCurrentBookmark()` (`00000001-…`), which a point-in-time
 * restore increments (evidence R6, docs/spikes/remote/RESULTS.md). Null when the bookmark has another shape.
 */
function bookmarkGeneration(bookmark: string): string | null {
  const m = /^([0-9a-f]+)-/i.exec(bookmark);
  return m ? m[1]!.toLowerCase() : null;
}
/** How long a start, or a turn, waits for the bookmark. */
const BOOKMARK_MS = 2_000;
/** The generation now. Null: the bookmark has another shape, or did not come in time. */
async function generationOf(storage: DurableObjectStorage): Promise<string | null> {
  const bookmark = await within(storage.getCurrentBookmark(), BOOKMARK_MS);
  return bookmark === null ? null : bookmarkGeneration(bookmark);
}

/** An epoch's order: its bookmark generation (8 hex digits), then its mint time (ms, 12 hex digits); 0s for anything else. */
const epochOrder = (epoch: string | null | undefined): { g: number; t: number } => (epoch && LINEAGE_EPOCH.test(epoch) ? { g: parseInt(epoch.slice(0, 8), 16), t: parseInt(epoch.slice(8, 20), 16) } : { g: 0, t: 0 });

function readLineage(sql: SqlStorage, lane: Lane): StoredLineage | null {
  sql.exec(`CREATE TABLE IF NOT EXISTS ${OUTBOX_META} (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n${UNTOLD_DDL}`);
  const v = sql.exec(`SELECT value FROM ${OUTBOX_META} WHERE key = ?`, lane.epochKey).toArray()[0]?.value;
  try {
    const p: unknown = typeof v === "string" ? JSON.parse(v) : null;
    if (p && typeof p === "object" && (typeof (p as { epoch?: unknown }).epoch === "string" || (p as { rebuilt?: unknown }).rebuilt === true)) return p as StoredLineage;
  } catch {
    // Unreadable: as none (a new epoch is minted).
  }
  return null;
}

const putUntold = (sql: SqlStorage, lane: Lane, target: string, o: { tries: number; at: number }) =>
  sql.exec(`INSERT INTO ${UNTOLD} ("queue", "target", "tries", "at") VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET "tries" = excluded."tries", "at" = excluded."at"`, lane.announceKey, target, o.tries, o.at);

function writeAnnouncement(sql: SqlStorage, lane: Lane, epoch: string, cursor: string | null): void {
  sql.exec(`INSERT INTO ${OUTBOX_META} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, lane.announceKey, JSON.stringify({ epoch, after: "", cursor } satisfies StoredAnnouncement));
}

function dropAnnouncement(sql: SqlStorage, lane: Lane): void {
  sql.exec(`DELETE FROM ${OUTBOX_META} WHERE key = ?`, lane.announceKey);
  sql.exec(`DELETE FROM ${UNTOLD} WHERE "queue" = ?`, lane.announceKey);
}

/** The announcement in progress; one that a runtime from before #593 left is taken over, its `retry` as rows. */
function readAnnouncement(sql: SqlStorage, lane: Lane, transaction: <T>(f: () => T) => T = (f) => f()): Announcement | null {
  const v = sql.exec(`SELECT value FROM ${OUTBOX_META} WHERE key = ?`, lane.announceKey).toArray()[0]?.value;
  if (typeof v !== "string") return null;
  const { epoch, after, cursor, retry } = JSON.parse(v) as StoredAnnouncement;
  if (cursor !== undefined) return { epoch, cursor };
  transaction(() => {
    dropAnnouncement(sql, lane);
    for (const [t, o] of Object.entries(retry ?? {})) putUntold(sql, lane, t, o);
    writeAnnouncement(sql, lane, epoch, after);
  });
  return { epoch, cursor: after };
}

/**
 * #396: mints a new lineage epoch for this Auth shard's outbox, past `floor` and the stored one (an app shard refuses an
 * older epoch than the one it holds, so the new one must order after every epoch this shard sent). An epoch is 32 hex
 * digits compared as a string: the platform's bookmark generation (8), the mint time (ms, 12), random (12). The
 * generation comes first because a restore moves it above every generation the object had (R6: an object at `00000001`
 * restored to a `00000000` bookmark came back at `00000002`), so a restored lineage orders after the erased one whatever
 * the clocks of the machines that minted them; the time orders epochs within one generation. The new epoch's
 * generation is the later of the current one (when it reads) and theirs; within theirs, its time is the later of now
 * and theirs + 1 ms. Stores it with the generation `gen`, counts it (metrics `recordLineageEvent`) and
 * owes its announcement to every app shard this shard sent rows to (a `first` one too: an app shard adopts it with its
 * mark kept, and refuses it when the mark is above this shard's last row to it, `announceLineage`'s `tip`).
 */
function mintLineage(lane: Lane, storage: DurableObjectStorage, why: LineageWhy, gen: string | null, env: Record<string, unknown>, self: number, floor: string | null = null): { epoch: string; why: LineageWhy } {
  const { sql, transaction } = dbOf(storage);
  const stored = readLineage(sql, lane);
  const before = stored ? ("epoch" in stored ? stored.epoch : stored.after) : null;
  const base = [before, floor].reduce<string | null>((m, e) => (e && LINEAGE_EPOCH.test(e) && (m === null || e > m) ? e : m), null);
  const b = epochOrder(base);
  const current = gen === null ? 0 : Math.min(parseInt(gen, 16) || 0, 0xffffffff);
  const g = Math.max(current, b.g);
  const t = g > b.g ? Date.now() : Math.max(Date.now(), b.t + 1);
  const epoch = g.toString(16).padStart(8, "0") + t.toString(16).padStart(12, "0") + [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
  transaction(() => {
    sql.exec(`INSERT INTO ${OUTBOX_META} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, lane.epochKey, JSON.stringify({ epoch, gen, why } satisfies StoredLineage));
    dropAnnouncement(sql, lane);
    writeAnnouncement(sql, lane, epoch, "");
    // Inside, like a row's: the drain announces it, and an audit that sends no row (`appSyncAudit`) arms nothing itself.
    void storage.setAlarm(alarmTime(Date.now()));
  });
  recordLineageEvent(env as EmberEnv, { source: self, why, epoch, ...(lane === SESSIONS ? { queue: "sessions" as const } : {}) });
  if (why !== "first") console.warn(`ember: auth outbox (${lane.queue.label}): Auth shard ${self} minted a new lineage epoch ${epoch} (${why}${before ? `, after ${before}` : ""}); app shards reconcile the users they hold from it`);
  const lineage = { epoch, why };
  lane.lineages.set(sql, lineage);
  return lineage;
}

/**
 * #396: the lineage epoch of this Auth shard's outbox, sent with every delivery to an app shard at N > 1
 * (`drainTargets`). An app shard orders a source's rows by `seq` and `uver` within one epoch only, refuses an older one,
 * and on a newer one restarts its mark and reconciles the users it holds from this shard (`auth-inbox.ts`). Checked once
 * per instance before its first send; a new epoch is minted (`mintLineage`), and the reason counted, when:
 * - none is stored (`first`: this shard's first; its numbering goes on from before #396);
 * - the rebuild of the outbox replaced it (`rebuilt`: `ensureOutbox`, whose AUTOINCREMENT may restart);
 * - the platform's bookmark generation is not the one stored with it (`generation`): the object was restored to a point
 *   in time, which rewinds `sqlite_sequence` and every user's `uver` with the epoch stored here; nothing else in the
 *   object survives a restore. The generation also moves on its own now and then (R6): each such epoch costs a
 *   reconcile of the users the app shards hold from this shard, never a lost row;
 * - the generation cannot be read now, or could not when the stored epoch was minted (`unreadable`): nothing then
 *   vouches that no restore happened, so it fails closed (a reconcile, never a lost row).
 * Later in the instance, an answer can still prove the lineage over (`drainTargets`: `self-check`, `refused`). A restore
 * of an Auth shard by Ember itself (none exists yet: #217 c7) must mint in its finish step, before the object sends.
 */
async function outboxEpoch(lane: Lane, storage: DurableObjectStorage, env: Record<string, unknown>, self: number): Promise<{ epoch: string; why: LineageWhy }> {
  const sql = dbOf(storage).sql;
  const known = lane.lineages.get(sql);
  if (known !== undefined) return known;
  let gen: string | null = null;
  try {
    gen = await generationOf(storage);
  } catch (e) {
    console.error("ember: auth outbox: could not read the object's bookmark (a new lineage epoch is minted: nothing vouches that no restore happened)", e);
  }
  const stored = readLineage(sql, lane);
  if (stored && "epoch" in stored && gen !== null && stored.gen === gen) {
    const lineage = { epoch: stored.epoch, why: stored.why };
    lane.lineages.set(sql, lineage);
    return lineage;
  }
  const why: LineageWhy = !stored ? "first" : "rebuilt" in stored ? "rebuilt" : gen === null || stored.gen === null ? "unreadable" : "generation";
  return mintLineage(lane, storage, why, gen, env, self);
}

/** In the transaction that starts `lane`'s numbering again: its next send mints an epoch past the one held here. */
function rebuilt(sql: SqlStorage, lane: Lane): void {
  const stored = readLineage(sql, lane);
  const after = stored ? ("epoch" in stored ? stored.epoch : stored.after) : null;
  sql.exec(`INSERT INTO ${OUTBOX_META} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, lane.epochKey, JSON.stringify({ rebuilt: true, after } satisfies StoredLineage));
}

/** #396: mints past the lineage an answer proved over (`drainTargets`' `onEnd`), unless a newer one was minted since. */
async function endLineage(lane: Lane, storage: DurableObjectStorage, env: Record<string, unknown>, self: number, ended: string, ends: LineageEnd[]): Promise<void> {
  const sql = dbOf(storage).sql;
  if (lane.lineages.get(sql)?.epoch !== ended || !ends.length) return;
  let gen: string | null = null;
  try {
    gen = await generationOf(storage);
  } catch {
    gen = null;
  }
  const refused = ends.filter((e): e is Extract<LineageEnd, { why: "refused" }> => e.why === "refused");
  const floor = refused.map((e) => e.above).reduce<string | null>((m, e) => (e !== null && (m === null || e > m) ? e : m), null);
  if (lane.lineages.get(sql)?.epoch === ended) mintLineage(lane, storage, refused.length === ends.length ? "refused" : "self-check", gen, env, self, floor);
}

/**
 * `_ember_outbox`, once per instance (outside any transaction: a DDL rolled back with one would be remembered as done).
 * A table from an older runtime with the UNIQUE index on `key` is rebuilt without it, rows kept (one transaction). The
 * rebuild is best effort: if it fails it rolls back whole, the old table keeps working (its keys are unique by
 * construction) and the next instance tries again; delivery is never blocked on it. Its AUTOINCREMENT may restart (an
 * empty table's does, at 1), so in the same transaction it replaces the outbox's lineage epoch by `rebuilt` (#396): the
 * next send mints a newer one.
 */
function ensureOutbox(storage: DurableObjectStorage): void {
  const { sql, transaction } = dbOf(storage);
  if (outboxReady.has(sql)) return;
  sql.exec(DDL);
  sql.exec(GUARD_DDL); // here, so a hook's transaction creates nothing
  const unique = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = '_ember_outbox' AND name LIKE 'sqlite_autoindex_%'`).toArray().length > 0;
  if (unique) {
    try {
      transaction(() => {
        sql.exec("DROP TABLE IF EXISTS _ember_outbox_new");
        sql.exec(outboxDDL("_ember_outbox_new"));
        sql.exec(`INSERT INTO _ember_outbox_new (${OUTBOX_COLUMNS}) SELECT ${OUTBOX_COLUMNS} FROM _ember_outbox`);
        sql.exec("DROP TABLE _ember_outbox");
        sql.exec("ALTER TABLE _ember_outbox_new RENAME TO _ember_outbox");
        rebuilt(sql, PROFILE);
      });
      PROFILE.lineages.delete(sql);
    } catch (e) {
      console.error("ember: auth outbox rebuild (dropping the old UNIQUE on key) failed; kept the old table", e);
    }
  }
  outboxReady.add(sql);
}

function ensureReplication(sql: SqlStorage): void {
  if (replicationReady.has(sql)) return;
  ensureReplicationTables(sql);
  replicationReady.add(sql);
}

export function authOutbox(opts: AuthOutboxOptions = {}): AuthOutbox {
  const fn = opts.fn ?? "users:sync";
  const maxAttempts = opts.maxAttempts ?? 10;
  const base = opts.backoffBaseMs ?? 1_000;
  const cap = opts.backoffMaxMs ?? 5 * 60_000;
  /** A failed announcement's next try (#396 re-check): the deliveries' own capped backoff. */
  const announceDelay = (tries: number) => Math.min(cap, base * 2 ** (tries - 1));
  const batch = opts.batch ?? 50;
  const grace = opts.journalGraceMs ?? 60_000;
  const sendTimeout = opts.sendTimeoutMs ?? 10_000;
  const auditPage = opts.auditPage ?? AUDIT_PAGE;
  let enabled: boolean | undefined;
  const isEnabled = () => {
    if (enabled === undefined) {
      const f = flattenFunctions(getEmberConfig().functions).get(fn);
      if (f && f.type !== "mutation") throw new Error(`auth outbox: ${fn} must be an internalMutation (got ${f.type})`);
      enabled = !!f;
    }
    return enabled;
  };
  const shardOf = (user: Record<string, unknown>) => {
    const s = typeof opts.shard === "function" ? opts.shard(user) : (opts.shard ?? "global:main");
    if (!isValidShardName(s)) throw new Error(`auth outbox: invalid shard ${JSON.stringify(s)}`);
    return s;
  };

  /** N = 1's row (the hook's argument). Never at N > 1, where every row carries its `uver` (`recordSync`). */
  const record = (sql: SqlStorage, event: UserChangeEvent, u: Record<string, unknown> & { id: string }, key: string, now: number, sharded = isShardedAuth(sql)) => {
    if (sharded) throw new Error(`auth outbox: refused a profile row without uver for user ${u.id} on an Auth shard at N > 1 (no consistent read)`);
    const args: UserSyncArgs = { event, user: u, key };
    sql.exec(
      `INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      key, fn, shardOf(u), event, JSON.stringify(args), now, now,
    );
  };

  /** Journal rows whose hook never ran (older than the grace period) become outbox rows with the current state. */
  async function recover(storage: DurableObjectStorage, loadUser: UserLoader | undefined, shard?: AppSyncShard): Promise<number> {
    const { sql, transaction } = dbOf(storage);
    if (!hasJournal(sql)) return 0;
    const now = Date.now();
    const rows = sql.exec(`SELECT * FROM ${USER_JOURNAL_TABLE} WHERE at <= ? ORDER BY seq LIMIT ?`, now - grace, batch).toArray();
    let recovered = 0;
    for (const r of rows) {
      const event = r.event as UserChangeEvent;
      const id = String(r.user_id);
      if (shard) {
        // N > 1 (#217 c5c): the current state from the consistent read, in the transaction that consumes the journal row.
        const sent = transaction(() => {
          const ok = recordSync(sql, shard, { id, event, old: event === "delete" ? oldRow(r.data) : null, key: `${event}:${id}:recovered:${r.seq}`, fn, now: Date.now(), plain: plainUser, target: shardOf });
          sql.exec(`DELETE FROM ${USER_JOURNAL_TABLE} WHERE seq = ?`, r.seq);
          return ok;
        });
        if (sent) recovered++;
        continue;
      }
      if (!loadUser) continue;
      // Current state: a create/update of a user deleted since is covered by the delete's own journal row, which
      // carries the old row (the trigger's `data`), so a per-user `shard` function still routes it.
      let user: Record<string, unknown> | null;
      if (event === "delete") user = { ...(oldRow(r.data) ?? {}), id };
      else user = await loadUser(id);
      transaction(() => {
        if (user) record(sql, event, plainUser(user), `${event}:${id}:recovered:${r.seq}`, Date.now());
        sql.exec(`DELETE FROM ${USER_JOURNAL_TABLE} WHERE seq = ?`, r.seq);
      });
      if (user) {
        recovered++;
        console.error(`ember: auth outbox recovered a ${event} of user ${id} whose hook never ran (crash or a write around the hooks)`);
      }
    }
    return recovered;
  }

  const oldRow = (data: unknown): Record<string, unknown> | null => {
    try {
      return typeof data === "string" ? (JSON.parse(data) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  /**
   * Profile sync off (the app has no `fn`): the Auth DO's triggers still journal every write of the user table, and
   * nothing would ever read those rows. They are dropped, so the table does not grow with every user write and no
   * alarm is kept for them (an alarm armed for a row that never leaves fires again at once, forever).
   */
  const discardJournal = (sql: SqlStorage) => {
    if (hasJournal(sql)) sql.exec(`DELETE FROM ${USER_JOURNAL_TABLE}`);
  };

  const reader = opts.replicate ? authReplicaReader(opts.replicate, (sql) => owners.get(sql)?.[APP_SYNC]?.()) : null;
  /** §6.5 (#217 c5b2): shard 0 keeps the source name `auth`; Auth shard k > 0 sends as `auth:<k>`; k outside 0..63 throws. */
  const sourceOf = (sql: SqlStorage): string => authReplicaSource(owners.get(sql)?.[APP_SYNC]?.()?.self ?? 0);
  const META = REPLICATION_META;
  const ensureMeta = (sql: SqlStorage) => {
    if (metaReady.has(sql)) return;
    sql.exec(`CREATE TABLE IF NOT EXISTS ${META} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    metaReady.add(sql);
  };
  /** #602: the bookmark generation the organizations' shards were last served under. */
  const GENERATION = "replica_generation";
  const keepGeneration = (sql: SqlStorage, gen: string) => sql.exec(`INSERT INTO ${META} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, GENERATION, gen);
  /** The objects that found another generation, until `replicate` has asked for the resyncs; those that could not read theirs. */
  const moved = new WeakMap<SqlStorage, { from: string; to: string }>();
  const unread = new WeakSet<SqlStorage>();
  /**
   * #602: at the start, before anything is sent. A restore to an earlier time takes the numbers of the changes back, and an
   * organization's shard skips each one up to the mark it holds. So under another generation every organization is resynced.
   * The first start only keeps the generation. One that cannot be read is read again at each turn, and until then an answer
   * can still show the restore (`drainReplication`).
   */
  const noticeRestore = async (storage: DurableObjectStorage) => {
    const { sql } = dbOf(storage);
    let gen: string | null = null;
    let why: unknown = `no answer within ${BOOKMARK_MS} ms, or a bookmark of another shape`;
    try {
      gen = await generationOf(storage);
    } catch (e) {
      why = e;
    }
    if (gen === null) {
      if (!unread.has(sql)) console.error("ember: auth replication: could not read the generation of the object's bookmark; read again at each replication turn", why);
      return void unread.add(sql);
    }
    unread.delete(sql);
    ensureMeta(sql);
    const have = sql.exec(`SELECT value FROM ${META} WHERE key = ?`, GENERATION).toArray()[0]?.value;
    if (have === undefined) keepGeneration(sql, gen);
    else if (have !== gen) moved.set(sql, { from: String(have), to: gen });
  };
  const replicationDue = (sql: SqlStorage) => {
    ensureReplication(sql);
    return nextReplicationAt(sql);
  };
  const bootstrapped = (sql: SqlStorage) => {
    ensureMeta(sql);
    return sql.exec(`SELECT value FROM ${META} WHERE key = 'auth'`).toArray()[0]?.value === opts.replicate?.version;
  };
  // A journal → outbox conversion that throws (a row the reader cannot decode, an insert SQLite refuses) is retried
  // with exponential backoff, not at the next alarm right away: a persistent error would spin the DO. The state is in
  // the DO's SQLite (survives evictions) and visible in `replicaStatus().convert`.
  const convertBase = opts.replication?.backoffBaseMs ?? 1_000;
  const convertCap = opts.replication?.backoffMaxMs ?? 5 * 60_000;
  type ConvertFailure = { failures: number; retryAt: number; error: string };
  /** The conversion of one journal (`what`), its failure kept under `key`. */
  const conversion = (key: string, what: string) => {
    /** The last value read or written per instance (nothing else writes it). */
    const cache = new WeakMap<SqlStorage, ConvertFailure | null>();
    /** `fresh`: read the row (the alarm and the status do); a request's re-arm takes the last value known. */
    const failure = (sql: SqlStorage, fresh = false): ConvertFailure | null => {
      if (!fresh && cache.has(sql)) return cache.get(sql)!;
      ensureMeta(sql);
      const v = sql.exec(`SELECT value FROM ${META} WHERE key = ?`, key).toArray()[0]?.value;
      let out: ConvertFailure | null = null;
      if (typeof v === "string") {
        try {
          out = JSON.parse(v) as ConvertFailure;
        } catch {
          out = null;
        }
      }
      cache.set(sql, out);
      return out;
    };
    return {
      failure,
      /** When the next conversion may run: now, or the end of the current backoff. */
      at: (sql: SqlStorage, now = Date.now()) => Math.max(now, failure(sql)?.retryAt ?? 0),
      /** `convert`, unless its last failure's backoff is still running; a failure is recorded, never thrown. */
      run(sql: SqlStorage, convert: () => void): void {
        const now = Date.now();
        const failed = failure(sql, true);
        if (failed && failed.retryAt > now) return;
        try {
          convert();
          if (failed) {
            sql.exec(`DELETE FROM ${META} WHERE key = ?`, key);
            cache.set(sql, null);
          }
        } catch (e) {
          const failures = (failed?.failures ?? 0) + 1;
          const error = e instanceof Error ? e.message : String(e);
          const state: ConvertFailure = { failures, retryAt: now + Math.min(convertCap, convertBase * 2 ** (failures - 1)), error };
          sql.exec(`INSERT INTO ${META} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, key, JSON.stringify(state));
          cache.set(sql, state);
          console.error(`ember: ${what} could not read its journal (${failures} failure${failures === 1 ? "" : "s"} in a row, next try in ${state.retryAt - now} ms): ${error}`);
        }
      },
    };
  };
  const replicaConversion = conversion("auth_convert", "auth replication");
  const sessionConversion = conversion("session_convert", "auth session events");
  /** Moves the alarm earlier (never later: the profile outbox may want it sooner). */
  const armAt = async (storage: DurableObjectStorage, at: number) => {
    const cur = await storage.getAlarm();
    if (cur === null || cur > at) await storage.setAlarm(alarmTime(at));
  };
  /** #1011: while the object is in use, an alarm keeps the platform from moving its bookmark's generation. */
  const awake = stayAwake({
    meta: (sql) => (ensureMeta(sql), META),
    armAt,
    worth(sql) {
      const movedOnce = (gen: unknown) => parseInt(String(gen), 16) > 0;
      const holds = (table: string) => sql.exec(`SELECT 1 FROM "${table}" LIMIT 1`).toArray().length > 0;
      if (reader) {
        ensureReplication(sql);
        if (movedOnce(sql.exec(`SELECT value FROM ${META} WHERE key = ?`, GENERATION).toArray()[0]?.value) && holds(REPLICATION_TARGETS)) return true;
      }
      const lanes = [sessionsReady.has(sql) && SESSIONS, isShardedAuth(sql) && isEnabled() && PROFILE];
      return lanes.some((lane) => {
        const stored = lane ? readLineage(sql, lane) : null;
        return lane && stored && "epoch" in stored && movedOnce(stored.gen) && holds(lane.queue.sev);
      });
    },
  });
  /** Journal rows waiting (or a bootstrap not done): wake up when the conversion may run. */
  const armForJournal = async (storage: DurableObjectStorage) => {
    const { sql } = dbOf(storage);
    if (reader!.journalPending(sql) || !bootstrapped(sql)) await armAt(storage, replicaConversion.at(sql));
  };
  /** What a drain needs to go on without a slow app shard (`slow-sends.ts`), and to come back for its late answer. */
  const lateOf = (storage: DurableObjectStorage): Late => {
    const { sql } = dbOf(storage);
    let open = openSends.get(sql);
    if (!open) openSends.set(sql, (open = new Set()));
    return { waitMs: SEND_WAIT_MS, open, then: (next) => (next === null ? undefined : armAt(storage, next)) };
  };
  /**
   * One replication turn (alarm): bootstrap, journal → outbox, deliveries; re-arms for what is left. Answers the turn's
   * asks (`ReplicationDrain.asked`), which the alarm awaits after its other work (re-check C m-1): wrapped, since an
   * async function returning a promise is awaited through it (Mira r4902101642).
   */
  async function replicate(storage: DurableObjectStorage, env: Record<string, unknown>): Promise<{ asked: Promise<void> | null }> {
    const { sql, transaction } = dbOf(storage);
    ensureReplication(sql);
    if (unread.has(sql)) await noticeRestore(storage);
    const gen = moved.get(sql);
    if (gen !== undefined) {
      const n = resyncRestored(sql, transaction, () => reader!.allTargets(sql), 0, () => keepGeneration(sql, gen.to));
      moved.delete(sql);
      console.warn(`ember: auth replication (${sourceOf(sql)}): the bookmark generation went from ${gen.from} to ${gen.to}, so this object may have been restored to an earlier time: resyncing ${n} organization shards`);
    }
    replicaConversion.run(sql, () => {
      // (Not begun for nothing: this turn runs twice a minute while the object is in use, and a transaction that writes costs 2 rows.)
      if (!bootstrapped(sql)) transaction(() => reader!.bootstrap(sql));
      // Journal → outbox in bounded transactions (each one atomic: journal rows out, outbox rows in).
      for (let i = 0; i < 20 && transaction(() => reader!.convert(sql)) > 0; i++);
    });
    const r = await drainReplication(storage, env as EmberEnv, { source: sourceOf(sql), snapshot: (s, target) => reader!.snapshot(s, target), targets: (s) => reader!.allTargets(s), timeoutMs: sendTimeout, late: lateOf(storage), ...opts.replication });
    let next = r.next;
    if (reader!.journalPending(sql) || !bootstrapped(sql)) next = Math.min(next ?? Infinity, replicaConversion.at(sql));
    if (next !== null) await armAt(storage, next);
    return { asked: r.asked };
  }

  // ---------------------------------------------------------------- session events (#235, auth-commands.md §9.2)

  /** The queue and the numbering exist (the journal: the Auth class's boot, with its triggers). */
  const ensureSessions = (sql: SqlStorage) => {
    if (sessionsReady.has(sql)) return;
    for (const q of SESSION_OUT_DDL) sql.exec(q);
    ensureMeta(sql);
    sql.exec(GUARD_DDL); // here, so an RPC's transaction creates nothing
    sessionsReady.add(sql);
  };
  const sessionsJournaled = (sql: SqlStorage) => sql.exec(`SELECT 1 FROM "${SESSION_JOURNAL_TABLE}" LIMIT 1`).toArray().length > 0;
  /** At boot, subscribed: what an earlier instance left is due now. */
  const armForSessions = async (storage: DurableObjectStorage) => {
    const { sql } = dbOf(storage);
    ensureMeta(sql);
    // An epoch without its numbering: a start without the subscription dropped the tables (`dropSessions`).
    const gone = readLineage(sql, SESSIONS) !== null && !sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, SESSION_SEV_TABLE).toArray().length;
    if (gone) console.warn("ember: auth session events are on again: what happened to sessions while they were off is not sent as events; app shards ask for the sessions of the users they hold as this Auth object reaches them");
    ensureSessions(sql);
    const left = sql.exec(`SELECT 1 FROM ${SESSION_OUTBOX} LIMIT 1`).toArray().length > 0 || sql.exec(`SELECT 1 FROM ${META} WHERE key = ?`, SESSIONS.announceKey).toArray().length > 0;
    if (left || sessionsJournaled(sql)) await armAt(storage, sessionConversion.at(sql));
  };
  /**
   * At boot, not subscribed (any more): what the subscription kept goes, and the epoch it reached stays. Were it on again,
   * the numbering starts over under a newer one, and the app shards that hold users of the old one ask for them.
   */
  const dropSessions = (storage: DurableObjectStorage) => {
    const { sql, transaction } = dbOf(storage);
    // The triggers go with their table: only the Auth class of a version that has them drops them otherwise, and with an
    // older one (`@freecorps/ember-auth` alone rolled back) every sign-in would fail on a table that is gone.
    const triggers = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE ?`, `%"${SESSION_JOURNAL_TABLE}"%`).toArray().map((t) => String(t.name));
    if (!triggers.length && !sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)`, SESSION_SEV_TABLE, SESSION_JOURNAL_TABLE).toArray().length) return;
    transaction(() => {
      for (const t of triggers) sql.exec(`DROP TRIGGER "${t}"`);
      for (const t of [SESSION_JOURNAL_TABLE, SESSION_OUTBOX, SESSION_SEV_TABLE]) sql.exec(`DROP TABLE IF EXISTS "${t}"`);
      rebuilt(sql, SESSIONS);
      dropAnnouncement(sql, SESSIONS);
      sql.exec(`DELETE FROM ${OUTBOX_META} WHERE key = 'session_convert'`);
    });
    console.warn("ember: auth session events are off (no ember.replicate.events.session, or a version of @freecorps/ember-auth without them): their tables are dropped, with any event not sent yet, and what happens to sessions until they are on again is not sent either");
  };
  /** One pass (alarm): journal → queue, deliveries, and the alarm for what is left. */
  async function drainSessions(storage: DurableObjectStorage, env: Record<string, unknown>, src: SessionSource): Promise<void> {
    const { sql, transaction } = dbOf(storage);
    ensureSessions(sql);
    // Bounded transactions, each atomic: journal rows out, queue rows and the users' numbers in.
    sessionConversion.run(sql, () => {
      for (let i = 0; i < 20 && transaction(() => convertSessions(sql, src, Date.now())) === SESSION_CONVERT_PAGE; i++);
    });
    const now = Date.now();
    if (sessionsToPrune(sql, now)) transaction(() => pruneSessions(sql, now));
    const manifest = getEmberConfig().schema.manifest;
    const r = await deliverLane<SessionRowArgs>(SESSIONS, storage, env, {
      self: src.self,
      fn: src.fn,
      maxBytes: DELIVERY_BYTES,
      // The subscriber as the app names it now, not as it did when the event was queued.
      send: (target, rows, l) => (shardStub(env as EmberEnv, manifest, target) as unknown as Shard).authSessionEvents(target, src.self, rows.map((x) => ({ ...x, fn: src.fn })), l),
    });
    // The journal may hold more, or a `to` that fails: the alarm looks at it once everything has run.
    if (r.next !== null) await armAt(storage, r.next);
  }

  /**
   * One pass of `lane` at its app shards (§5.2): per target, never parked, under the queue's lineage (#396), then a page of
   * the announcement of a newer epoch. Answers what it sent and when the next pass is due (null: nothing waits).
   */
  async function deliverLane<A extends { key: string }>(
    lane: Lane,
    storage: DurableObjectStorage,
    env: Record<string, unknown>,
    o: { self: number; fn: string; maxBytes?: number; send(target: string, rows: Array<{ pseq: number; fn: string; args: A }>, lineage: InboxLineage): Promise<InboxAnswer | number> },
  ): Promise<{ delivered: number; failed: number; next: number | null }> {
    const { sql, transaction } = dbOf(storage);
    const { send, self } = o;
    const counts = { delivered: 0, failed: 0 };
    const { epoch, why } = await outboxEpoch(lane, storage, env, self);
    const lineage: InboxLineage = { epoch, why, fn: o.fn };
    const ends: LineageEnd[] = [];
    const late = lateOf(storage);
    // The epoch a late answer was sent under is still this queue's: else its numbers say nothing of these rows.
    const current = () => lane.lineages.get(sql)?.epoch === epoch;
    let pace = lane.pace.get(sql);
    if (!pace) lane.pace.set(sql, (pace = { fresh: 0, retry: 0 }));
    let next = await drainTargets<A>({
      sql,
      queue: lane.queue,
      ...(o.maxBytes === undefined ? {} : { maxBytes: o.maxBytes }),
      tx: transaction,
      now: Date.now,
      batch,
      delay: (a) => Math.min(cap, base * 2 ** (a - 1)),
      warnAfter: maxAttempts,
      send: (target, rows) => send(target, rows, lineage),
      timeoutMs: sendTimeout,
      late: {
        ...late,
        current,
        async then(at) {
          if (!ends.length) return late.then(at);
          await endLineage(lane, storage, env, self, epoch, ends.splice(0));
          await armAt(storage, Date.now());
        },
      },
      pace,
      counts,
      lineage,
      onEnd: (e) => ends.push(e),
    });
    // #396 m2: a newer epoch told to every app shard this shard sent rows to, a page per pass.
    // A target that failed is retried until it answers (#396 re-check, residual 3): durable, with a capped backoff, since an
    // app shard this shard sends no further row to would otherwise keep the erased rows until its own next delivery.
    // A late answer may have ended this lineage while the pass waited: what is owed now is the newer one's, sent under it.
    const over = () => ({ ...counts, next: Date.now() });
    if (!current()) return over();
    const owed = readAnnouncement(sql, lane, transaction);
    if (owed && owed.epoch !== epoch) transaction(() => dropAnnouncement(sql, lane));
    else if (owed) {
      const noneLeft = () => sql.exec(`SELECT 1 FROM ${UNTOLD} WHERE "queue" = ? LIMIT 1`, lane.announceKey).toArray().length === 0;
      /** The app shards a late answer came from during this pass: told, whatever the pass itself saw of them. */
      const answered = new Set<string>();
      // A late answer: that app shard was told, so it is not told again.
      const told = async (t: string) => {
        if (ends.length) {
          await endLineage(lane, storage, env, self, epoch, ends.splice(0));
          return armAt(storage, Date.now());
        }
        answered.add(t);
        transaction(() => {
          const a = readAnnouncement(sql, lane);
          if (a?.epoch !== epoch) return;
          sql.exec(`DELETE FROM ${UNTOLD} WHERE "queue" = ? AND "target" = ?`, lane.announceKey, t);
          if (a.cursor === null && noneLeft()) dropAnnouncement(sql, lane);
        });
      };
      const common = { sql, queue: lane.queue, source: self, lineage, send, timeoutMs: sendTimeout, late: { waitMs: late.waitMs, open: late.open, current, told }, onEnd: (e: LineageEnd) => ends.push(e) };
      // As many as there is room for among the open sends (#597): by their number alone, since these hold no rows.
      const room = () => Math.max(0, Math.min(ANNOUNCE_PAGE, OPEN_SENDS - late.open.size));
      const due = sql.exec(`SELECT "target", "tries" FROM ${UNTOLD} WHERE "queue" = ? AND "at" <= ? ORDER BY "at" LIMIT ?`, lane.announceKey, Date.now(), room()).toArray().map((r) => ({ t: String(r.target), tries: Number(r.tries) }));
      const failed = new Map<string, { tries: number; at: number }>();
      // One without an answer yet is due past its timeout: until then the answer it may give counts.
      const again = (t: string, tries: number, out: string[]) => failed.set(t, { tries, at: Date.now() + (out.includes(t) ? sendTimeout : 0) + announceDelay(tries) });
      if (due.length) {
        const asked = await announceLineage({ ...common, after: "", only: due.map((d) => d.t) });
        for (const { t, tries } of due) if (asked.failed.includes(t)) again(t, tries + 1, asked.out);
      }
      let { cursor } = owed;
      if (cursor !== null && room() > 0) {
        const page = await announceLineage({ ...common, after: cursor, limit: room() });
        cursor = page.after;
        for (const t of page.failed) again(t, 1, page.out);
      }
      if (!current()) return over();
      // An answer proved this lineage over: the newer one before anything here is marked told, or an object that dies between
      // the two would have lost the refusal.
      if (ends.length) {
        await endLineage(lane, storage, env, self, epoch, ends.splice(0));
        return over();
      }
      // Nothing was due and no page went: nothing is written, unless a late answer was the last one.
      const idle = !due.length && !failed.size && cursor === owed.cursor && !(cursor === null && noneLeft());
      const left = idle || transaction(() => {
        for (const { t } of due) if (!failed.has(t)) sql.exec(`DELETE FROM ${UNTOLD} WHERE "queue" = ? AND "target" = ?`, lane.announceKey, t);
        for (const [t, f] of failed) if (!answered.has(t)) putUntold(sql, lane, t, f);
        const end = cursor === null && noneLeft();
        if (end) dropAnnouncement(sql, lane);
        else writeAnnouncement(sql, lane, epoch, cursor);
        return !end;
      });
      for (const [t, { tries }] of failed) {
        if (tries === maxAttempts && !answered.has(t)) console.warn(`ember: auth ${lane.queue.label}: lineage ${epoch} still not announced to ${t} after ${tries} tries (retrying every ${announceDelay(tries)} ms)`);
      }
      if (left) {
        const at = cursor !== null ? Date.now() : Number(sql.exec(`SELECT MIN("at") AS "at" FROM ${UNTOLD} WHERE "queue" = ?`, lane.announceKey).one().at);
        next = Math.min(next ?? Infinity, room() > 0 ? at : Math.max(at, openUntil(late.open)));
      }
    }
    // #396: an answer proved this lineage over: nothing of it was deleted; a newer epoch, sent at once.
    if (ends.length) {
      await endLineage(lane, storage, env, self, epoch, ends.splice(0));
      next = Date.now();
    }
    return { ...counts, next };
  }

  /**
   * A profile row's arguments as they leave: without the `user` fields the config hides now (#507). A row written before a
   * deploy hid one still holds it, and so does a delete's, whose fields may come from a journal row as old.
   */
  const shownArgs = <A extends { user: object }>(sql: SqlStorage, args: A): A => {
    const hidden = owners.get(sql)?.[AUTH_HIDDEN_USER]?.();
    if (!hidden?.size) return args;
    return { ...args, user: Object.fromEntries(Object.entries(args.user).filter(([k]) => !hidden.has(k))) };
  };

  async function drain(storage: DurableObjectStorage, env: Record<string, unknown>, loadUser?: UserLoader, shard?: AppSyncShard) {
    const { sql, transaction } = dbOf(storage);
    ensureOutbox(storage);
    const on = isEnabled();
    const recovered = (loadUser || shard) && on ? await recover(storage, loadUser, shard) : 0;
    if (!on) discardJournal(sql);
    const manifest = getEmberConfig().schema.manifest;
    if (shard) {
      // N > 1 (#217 c5c, §5.2): per target app shard, never parked, into its per-user inbox (`Shard.authInbox`).
      sql.exec(SYNC_OUT_DDL);
      const r = await deliverLane<SyncRowArgs>(PROFILE, storage, env, { self: shard.self, fn, maxBytes: DELIVERY_BYTES, send: (target, rows, l) => (shardStub(env as EmberEnv, manifest, target) as unknown as Shard).authInbox(target, shard.self, rows.map((d) => ({ ...d, args: shownArgs(sql, d.args) })), l) });
      const counts = { delivered: r.delivered, failed: r.failed };
      let next = r.next;
      if (hasJournal(sql)) {
        const j = sql.exec(`SELECT MIN(at) AS at FROM ${USER_JOURNAL_TABLE}`).toArray()[0];
        if (j && j.at !== null) next = Math.min(next ?? Infinity, (j.at as number) + grace);
      }
      if (next !== null) await armAt(storage, next); // never later than what a late answer armed meanwhile
      return { ...counts, recovered };
    }
    const headDue = (): number | null => (sql.exec(`SELECT next_at FROM _ember_outbox WHERE dead = 0 ORDER BY seq LIMIT 1`).toArray()[0]?.next_at as number | undefined) ?? null;
    let delivered = 0;
    let failed = 0;
    const late = lateOf(storage);
    const wait = Math.min(late.waitMs, sendTimeout);
    const turn = Date.now();
    const rows = sql.exec(`SELECT seq, key, fn, shard, args, attempts, next_at FROM _ember_outbox WHERE dead = 0 ORDER BY seq LIMIT ?`, batch).toArray();
    for (const r of rows) {
      // In order: a row waiting for its retry holds back the ones after it (a user's create before its update). And one
      // turn: sessions and replication wait for it, so what is left after a second comes next time.
      if ((r.next_at as number) > Date.now() || Date.now() - turn > wait) break;
      const attempts = (r.attempts as number) + 1;
      const took = () => sql.exec(`DELETE FROM _ember_outbox WHERE seq = ?`, r.seq);
      /** True when the row is parked, which lets the ones behind it go. */
      const lost = (e: unknown): boolean => {
        const err = e instanceof Error ? e.message : String(e);
        if (attempts < maxAttempts) {
          sql.exec(`UPDATE _ember_outbox SET attempts = ?, next_at = ?, last_error = ? WHERE seq = ?`, attempts, Date.now() + announceDelay(attempts), err, r.seq);
          return false;
        }
        console.error(`ember: auth outbox row ${r.key} (${r.fn} → ${r.shard}) failed ${attempts} times, parked: ${err}`);
        sql.exec(`UPDATE _ember_outbox SET attempts = ?, dead = 1, last_error = ? WHERE seq = ?`, attempts, err, r.seq);
        return true;
      };
      /** No answer is no refusal: it never parks the row (its call may still run), and its backoff grows by itself. */
      const silent = (from: number, ms: number) => {
        ensureMeta(sql);
        const before = sql.exec(`SELECT value FROM ${META} WHERE key = 'outbox_silent'`).toArray()[0]?.value;
        const was = typeof before === "string" ? (JSON.parse(before) as { seq: number; n: number }) : null;
        const n = was?.seq === r.seq ? was!.n + 1 : 1;
        transaction(() => {
          sql.exec(`INSERT INTO ${META} (key, value) VALUES ('outbox_silent', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, JSON.stringify({ seq: r.seq, n }));
          sql.exec(`UPDATE _ember_outbox SET next_at = ?, last_error = ? WHERE seq = ?`, from + announceDelay(n), `no answer within ${ms} ms`, r.seq);
        });
        if (n === maxAttempts) console.warn(`ember: auth outbox row ${r.key} (${r.fn} → ${r.shard}) got no answer ${n} times (retried, not parked; the rows behind it wait)`);
      };
      const started = Date.now();
      const sent = settled(async () => {
        const stub = shardStub(env as EmberEnv, manifest, r.shard as string) as unknown as Shard;
        // `dedupKey`: a delivery that ran after it was given up on, and is sent again, runs once.
        const out = await stub.mutation(r.shard as string, r.fn as string, shownArgs(sql, JSON.parse(r.args as string) as UserSyncArgs), null, true, { dedupKey: r.key as string });
        if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
      });
      const answer = await within(sent, wait);
      if (answer?.ok) {
        took();
        delivered++;
        continue;
      }
      failed++;
      if (answer) {
        if (lost(answer.error)) continue;
        break;
      }
      if (wait === sendTimeout) {
        silent(Date.now(), wait);
        break;
      }
      // #597: the turn goes on without it. It is due again after its timeout, and until then its answer counts.
      silent(started + sendTimeout, wait);
      const rest = async () => {
        const a = await within(sent, started + sendTimeout - Date.now());
        if (!a) return; // due as written
        if (a.ok) took();
        else lost(a.error);
        const at = headDue();
        if (at !== null) await armAt(storage, at);
      };
      keepOpen(late.open, started + sendTimeout, 0, "retry", `auth outbox row ${r.key} → ${r.shard}`, rest());
      break;
    }
    // Wake up for the head row only: rows behind it are held back until it is delivered or parked, so an earlier
    // `next_at` further down the queue must not schedule the alarm (it would re-fire in a tight loop until the head's
    // backoff expires).
    let next = headDue();
    // Journal rows still inside their grace period: come back when the oldest one expires.
    if (loadUser && hasJournal(sql)) {
      const j = sql.exec(`SELECT MIN(at) AS at FROM ${USER_JOURNAL_TABLE}`).toArray()[0];
      if (j && j.at !== null) next = Math.min(next ?? Infinity, (j.at as number) + grace);
    }
    if (next !== null) await armAt(storage, next);
    return { delivered, failed, recovered };
  }

  /**
   * The methods of the Auth class whose end looks at the journals: every one it has or inherits, but for those that run
   * before the tables are there (the constructor arms after them) and the alarm, which looks for itself.
   */
  const callsOf = (Auth: abstract new (...args: never[]) => object): Set<string> => {
    const names = new Set<string>();
    for (let proto = Auth.prototype as object | null; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
      for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(proto))) if (typeof d.value === "function") names.add(name);
    }
    for (const name of ["constructor", "alarm", "boot", "migrate"]) names.delete(name);
    return names;
  };
  /**
   * The end of a call: rows it journaled wait for their conversion's time (now, or the end of its backoff). Never the call's
   * failure: what it wrote is committed (a caller told that a sign-in failed signs in twice), and the rows stay in the
   * journal, where the next call or start finds them.
   */
  const armForWrites = async (o: { ctx: DurableObjectState }) => {
    try {
      const { storage } = o.ctx;
      const { sql } = dbOf(storage);
      if (reader?.journalPending(sql)) await armAt(storage, replicaConversion.at(sql));
      if (sessionsReady.has(sql) && sessionsOf(o) && sessionsJournaled(sql)) await armAt(storage, sessionConversion.at(sql));
    } catch (e) {
      console.error("ember: auth outbox: the alarm for what a call wrote could not be set (it waits for the next call or start)", e);
    }
  };
  /** #1011: the end of a call, for `stay-awake.ts`; and of the alarm's own work. Never the failure of either. */
  const keepAwake = async (o: { ctx: DurableObjectState }, what: "called" | "alarmed") => {
    try {
      const { storage } = o.ctx;
      // Not where the alarm may send nothing: it sets its own there, minutes apart (`alarmOnce`), or none.
      const held = o as { [AUTH_STOPPED]?: () => string | null; [AUTH_FIELDS]?: () => Promise<void> | null };
      if (!held[AUTH_STOPPED]?.() && !held[AUTH_FIELDS]?.()) await awake[what](storage, dbOf(storage).sql);
    } catch (e) {
      console.error("ember: auth outbox: the alarm that keeps the object awake could not be set (the next call sets it)", e);
    }
  };

  /** The Auth class's "my alarm has work" method (`@freecorps/ember-auth`'s `OWN_ALARM`, the same registered symbol). */
  const OWN_ALARM = Symbol.for("ember.auth.ownAlarm");
  /** Why the Auth shard serves nothing (`@freecorps/ember-auth`'s `AUTH_STOPPED`, #217 c6d), or null. */
  const AUTH_STOPPED = Symbol.for("ember.auth.stopped");
  /** What to wait for before anything is sent (`@freecorps/ember-auth`'s `AUTH_FIELDS`, #507): it rejects when nothing may be. */
  const AUTH_FIELDS = Symbol.for("ember.auth.fields");
  /** The alarm's turn once `fields` lets it send. Else the rows stay, with an alarm set: no boot looks for a row without one. */
  const alarmOnce = async (storage: DurableObjectStorage, fields: Promise<void>, run: () => unknown) => {
    const answer = await within(settled(() => fields), sendTimeout);
    if (answer?.ok) return run();
    if (!answer) console.error(`ember: auth outbox sends nothing: a plugin's init has not ended after ${sendTimeout} ms; tried again in ${INIT_RETRY_MS / 60_000} minutes`);
    const hidden = answer?.error instanceof Error && answer.error.name === "AuthFieldHidden";
    await storage.setAlarm(alarmTime(Date.now() + (hidden ? FIELDS_RETRY_MS : INIT_RETRY_MS)));
  };
  /** The storage, with `setAlarm` reporting each call (the rest untouched). */
  const noticingSetAlarm = (storage: DurableObjectStorage, noticed: () => void): DurableObjectStorage =>
    new Proxy(storage, {
      get(target, p) {
        if (p === "setAlarm") return (...a: Parameters<DurableObjectStorage["setAlarm"]>) => (noticed(), target.setAlarm(...a));
        const v: unknown = Reflect.get(target, p, target);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });

  return {
    async onUserChange(event, user, ctx) {
      const { storage } = ctx;
      if (!isEnabled()) return discardJournal(dbOf(storage).sql);
      const u = plainUser(user);
      const key = `${event}:${u.id}:${crypto.randomUUID()}`;
      const now = Date.now();
      const { sql, transaction } = dbOf(storage);
      // The wrapped class creates the table when the object starts (`ensureOutbox`). Not `ensureOutbox` here: this hook
      // may run inside Better Auth's transaction, and a DDL rolled back with it must not be remembered as done.
      if (!outboxReady.has(sql)) sql.exec(DDL);
      const journal = hasJournal(sql);
      const shard = ctx.shard;
      if (!shard && isShardedAuth(sql)) {
        // #217 c5c review A B1: at N > 1 a row is taken from the shard's consistent read (its `uver`), never written in
        // N = 1's format, which an app shard could not order. A caller that left the read out writes nothing; the
        // journal row its write left stays, and the alarm's recovery sends the user's current state after the grace.
        console.error(`ember: auth profile sync: a ${event} of user ${u.id} reached the outbox without the Auth shard's consistent read (ctx.shard) at N > 1; no row written, recovered from the journal`);
        await armAt(storage, now + grace);
        return;
      }
      // The outbox row and the consumption of the trigger's journal row commit together. At N > 1 (#217 c5c) the row is
      // the consistent read's, never the hook's argument (a write may have committed since): `auth-sync-out.ts`.
      let armed: Promise<void> | undefined;
      transaction(() => {
        if (shard) recordSync(sql, shard, { id: u.id, event, old: u, key, fn, now, plain: plainUser, target: shardOf });
        else record(sql, event, u, key, now, false); // not sharded: checked above (one lookup per hook, re-check C C-1)
        if (journal) {
          sql.exec(
            `DELETE FROM ${USER_JOURNAL_TABLE} WHERE seq = (SELECT MIN(seq) FROM ${USER_JOURNAL_TABLE} WHERE user_id = ? AND event = ?)`,
            u.id, event,
          );
        }
        // Inside: neither is saved without the other. Nothing at boot looks for a row whose alarm is missing.
        armed = storage.setAlarm(alarmTime(now));
      });
      await armed;
    },
    wrap<C extends abstract new (...args: any[]) => object>(Auth: C): C {
      const stoppedWhy = (o: object): string | null => (o as { [AUTH_STOPPED]?: () => string | null })[AUTH_STOPPED]?.() ?? null;
      type Base = { ctx: DurableObjectState; env: Record<string, unknown> };
      abstract class WithOutbox extends (Auth as unknown as abstract new (...args: any[]) => Base) {
        // #217 c6d: on an Auth shard that serves nothing (`AuthShardsChanged`), this wrap's own calls are refused too, its
        // alarm does nothing, and its constructor writes nothing (no DDL, no alarm); the status answers the Auth class's line.
        static {
          const proto = WithOutbox.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
          for (const m of Object.getOwnPropertyNames(WithOutbox.prototype)) {
            const f = Object.getOwnPropertyDescriptor(WithOutbox.prototype, m)?.value as unknown;
            if (typeof f !== "function" || m === "constructor" || m === "authStatus") continue;
            proto[m] = function (this: WithOutbox, ...a: unknown[]) {
              const why = stoppedWhy(this);
              if (why === null) {
                const run = () => (f as (...a: unknown[]) => unknown).apply(this, a);
                const fields = (this as { [AUTH_FIELDS]?: () => Promise<void> | null })[AUTH_FIELDS]?.();
                if (!fields) return run();
                return m === "alarm" ? alarmOnce(this.ctx.storage, fields, run) : fields.then(run);
              }
              return m === "alarm" ? Promise.resolve() : Promise.reject(Object.assign(new Error(`AuthShardsChanged: ${why}`), { name: "AuthShardsChanged" }));
            };
          }
        }
        constructor(...args: any[]) {
          super(...args);
          owners.set(dbOf(this.ctx.storage).sql, this as AppSyncOwner);
          // After a crash the journal may hold changes whose hook never ran: make sure an alarm will look at them.
          const storage = this.ctx.storage;
          void this.ctx.blockConcurrencyWhile(async () => {
            // The Auth class's boot ran first (its constructor's, queued before this one): a refused shard writes nothing.
            if (stoppedWhy(this) !== null) return;
            try {
              // Profile sync on: the outbox table exists before the first hook (which then runs no DDL). A wrong `fn`
              // (not a mutation) is reported by the hook as before.
              if (isEnabled()) ensureOutbox(storage);
            } catch (e) {
              console.error("ember: auth outbox setup failed", e);
            }
            try {
              if (sessionsOf(this)) await armForSessions(storage);
              else dropSessions(storage);
            } catch (e) {
              console.error("ember: auth session events setup failed", e);
            }
            try {
              if (reader) {
                await noticeRestore(storage);
                if (moved.has(dbOf(storage).sql)) await armAt(storage, Date.now());
                // Replication: unconverted journal rows, queued rows, or a first boot with it enabled (bootstrap).
                const due = replicationDue(dbOf(storage).sql);
                if (due !== null) await armAt(storage, due);
                await armForJournal(storage);
              }
              if (!hasJournal(dbOf(storage).sql)) return;
              const j = dbOf(storage).sql.exec(`SELECT MIN(at) AS at FROM ${USER_JOURNAL_TABLE}`).toArray()[0];
              if (j && j.at !== null && (await storage.getAlarm()) === null) await storage.setAlarm(alarmTime((j.at as number) + grace));
            } catch (e) {
              console.error("ember: auth outbox journal check failed", e);
            }
          });
        }
        async alarm(info?: AlarmInvocationInfo) {
          awake.turn(dbOf(this.ctx.storage).sql);
          // The alarm this handler runs for, and whether the turns below set another: the Auth class's own alarm then
          // keeps theirs when it is earlier, rather than reading it as the running one (#217 c2, review A-2). Only when
          // that alarm has work (the uniqueness directory on an Auth shard): at N = 1 nothing more is read.
          const own = (Auth.prototype as { alarm?: (info?: AlarmInvocationInfo, running?: number | null) => Promise<void> }).alarm;
          const hasWork = (this as { [OWN_ALARM]?: () => boolean })[OWN_ALARM]?.() === true;
          let rearmed = false;
          const running = hasWork ? await this.ctx.storage.getAlarm() : undefined;
          const storage = hasWork ? noticingSetAlarm(this.ctx.storage, () => (rearmed = true)) : this.ctx.storage;
          const self = this as unknown as { userForSync?: UserLoader } & AppSyncOwner;
          await drain(storage, this.env, typeof self.userForSync === "function" ? (id) => self.userForSync!(id) : undefined, self[APP_SYNC]?.());
          const sessions = sessionSourceOf(this);
          if (sessions) await drainSessions(storage, this.env, sessions);
          const turn = reader ? await replicate(storage, this.env) : null;
          // The Auth class's own alarm (the uniqueness directory's on Auth shards, #217 c2; none at N = 1), last: the
          // turns above may move the alarm later, and it moves it back to what it still needs.
          if (typeof own === "function") await own.call(this, info, hasWork ? (rearmed ? null : running) : undefined);
          // What the conversion left (a longer journal, a `to` that fails), and the sessions that alarm's own writes ended.
          if (sessions && sessionsJournaled(dbOf(storage).sql)) await armAt(storage, sessionConversion.at(dbOf(storage).sql));
          // Org data written since the replication turn ended: by that alarm (D-94's backfill), or by a request while it
          // ran, which leaves an alarm already due as it is, and that alarm then replaces it with its own next one (#584).
          if (reader && hasWork) await armForJournal(storage);
          await keepAwake(this, "alarmed");
          // Still out: the app shards slower than a second, and a waiting snapshot's asks (one per home, each bounded),
          // which never hold the turns above (re-check C m-1). The alarm stays open for them until something is due
          // (#597): the next alarm waits for this one to end, and so does what it would deliver.
          const { open } = lateOf(this.ctx.storage);
          if (turn?.asked) keepOpen(open, Date.now() + sendTimeout, 0, "retry", "a waiting snapshot's asks", turn.asked);
          await holdWhileAlone(this.ctx.storage, open);
        }
        /** #217 c5c: this Auth shard's profile sync (`AppSyncShard`), or a refusal at N = 1. */
        #appSync(): AppSyncShard {
          const s = (this as AppSyncOwner)[APP_SYNC]?.();
          if (!s || !isEnabled()) throw new Error("auth profile sync to app shards: not an Auth shard at N > 1 with profile sync on");
          return s;
        }
        /** A user's current state for an app shard's late row (§5.2 `userForSync`, routed here by the user's id). */
        async appSyncRow(userId: string) {
          const r = this.#appSync().read(userId);
          return "deleted" in r ? r : { user: plainUser(r.user), uver: r.uver };
        }
        /**
         * #396: the current state of a page of users homed here (at most `APP_SYNC_ROWS`), one call for an app shard's
         * reconciles (a new lineage reconciles every user it holds from this shard). One answer per id, in order; a user
         * that cannot be read (homed elsewhere) is answered its error, alone.
         */
        async appSyncRows(userIds: string[]): Promise<Array<AppSyncRead | { error: string }>> {
          const s = this.#appSync();
          if (!Array.isArray(userIds) || userIds.length > APP_SYNC_ROWS || userIds.some((id) => typeof id !== "string")) throw new Error(`appSyncRows: at most ${APP_SYNC_ROWS} user ids`);
          return userIds.map((id) => {
            try {
              const r = s.read(id);
              return "deleted" in r ? r : { user: plainUser(r.user), uver: r.uver };
            } catch (e) {
              return { error: e instanceof Error ? e.message : String(e) };
            }
          });
        }
        /**
         * `GET /api/_ember/auth/status` at N > 1 (§9, #217 c6): the Auth shard's status with profile sync's lines, which
         * this wrap writes: the rows waiting to leave, and the app shards it sends to (the first `SYNC_TARGETS_LISTED`,
         * one index seek each), whose `status().authInbox` the endpoint sums.
         */
        async authStatus(): Promise<object> {
          const own = (Auth.prototype as { authStatus?: () => Promise<object> }).authStatus;
          if (typeof own !== "function") throw new Error("authStatus: this Auth class does not report its status");
          let status = await own.call(this);
          if (!("shardsChanged" in status) && sessionsOf(this)) {
            const sql = dbOf(this.ctx.storage).sql;
            const n = (table: string) => Number(sql.exec(`SELECT COUNT(*) AS n FROM "${table}"`).one().n);
            // The status writes nothing: before the boot made the tables it says so.
            status = { ...status, sessionEvents: sessionsReady.has(sql) ? { journal: n(SESSION_JOURNAL_TABLE), queued: n(SESSION_OUTBOX), convert: sessionConversion.failure(sql, true) } : null };
          }
          if ("shardsChanged" in status || !(this as AppSyncOwner)[APP_SYNC]?.() || !isEnabled()) return status;
          const sql = dbOf(this.ctx.storage).sql;
          // The status writes nothing: an outbox the boot could not set up is reported as unknown, never built here.
          if (!outboxReady.has(sql)) return { ...status, syncTargets: { shards: [], truncated: true } };
          const shards: string[] = [];
          for (let after = ""; shards.length <= SYNC_TARGETS_LISTED; ) {
            const t = sql.exec(`SELECT MIN("target") AS "t" FROM "_ember_auth_user_sev" WHERE "target" > ?`, after).one().t;
            if (t === null) break;
            shards.push((after = String(t)));
          }
          const depth = Number(sql.exec("SELECT COUNT(*) AS n FROM _ember_outbox WHERE dead = 0").one().n);
          return { ...status, syncOutboxDepth: depth, syncTargets: { shards: shards.slice(0, SYNC_TARGETS_LISTED), truncated: shards.length > SYNC_TARGETS_LISTED } };
        }
        /** The app shards this shard sent a user's profile rows to (`ember auth events skip` without `--app-shard`). */
        async appSyncTargets(userId: string): Promise<string[]> {
          this.#appSync();
          return dbOf(this.ctx.storage).sql.exec(`SELECT "target" FROM "_ember_auth_user_sev" WHERE "userId" = ? AND "kind" = 'profile' ORDER BY "target"`, userId).toArray().map((r) => String(r.target));
        }
        /**
         * The audit after a restore of app shard `target` (§10.1, D-90): every user whose latest row to it from this shard
         * is above the restored mark gets its current row again, a user first sent after the restore point included. One
         * page per call, in its own transaction (review A M2): the app shard keeps the cursor and asks for the next.
         */
        async appSyncAudit(target: string, mark: number, cursor?: AuditCursor, epoch?: string | null): Promise<AuditPage> {
          const s = this.#appSync();
          const int = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
          if (!isValidShardName(target) || !int(mark) || (cursor !== undefined && (!int(cursor.after) || !int(cursor.until))) || (epoch !== undefined && epoch !== null && typeof epoch !== "string")) throw new Error(`appSyncAudit: invalid target ${JSON.stringify(target)}, mark ${mark}, cursor ${JSON.stringify(cursor)} or epoch ${JSON.stringify(epoch)}`);
          const { sql, transaction } = dbOf(this.ctx.storage);
          if (!outboxReady.has(sql)) ensureOutbox(this.ctx.storage);
          // #396 (M1): a mark of another lineage than this shard's (it was restored, or its outbox rebuilt, since the app
          // shard's bookmark) says nothing of this numbering: audited from 0, every user sent to `target`. So is a mark
          // with no epoch (null: recorded before #396): nothing ties it to this numbering, even when this shard's epoch is
          // its first (a restore to before that first epoch mints `first` too). No epoch argument at all: an app shard
          // before #396, asked as before. Once from 0, every page of that audit is (`all`).
          let all = cursor?.all === true;
          if (epoch !== undefined && !all) {
            const cur = epoch === null ? null : await outboxEpoch(PROFILE, this.ctx.storage, this.env, s.self);
            all = epoch === null || epoch !== cur!.epoch;
            if (all && cursor) cursor = undefined; // proved another lineage mid-audit: its pages start over from 0
          }
          const from = all ? 0 : mark;
          const now = Date.now();
          return transaction((): AuditPage => {
            const until = cursor?.until ?? lastOutboxSeq(sql);
            const users = auditUsers(sql, s.self, target, from, { after: cursor?.after ?? 0, until, limit: auditPage });
            const sent = users.filter((u) => recordSync(sql, s, { id: u.userId, event: "update", key: `audit:${u.userId}:${crypto.randomUUID()}`, fn, now, plain: plainUser, target: shardOf, to: target })).length;
            if (sent) void this.ctx.storage.setAlarm(alarmTime(now)); // with the rows, as in `onUserChange`
            return { sent, next: users.length === auditPage ? { after: users.at(-1)!.pseq, until, ...(all ? { all: true } : {}) } : null };
          });
        }
        /** #235: the app's subscription, or a refusal; the tables exist. */
        #sessions(): SessionSource {
          const src = sessionSourceOf(this);
          if (!src) throw new Error("auth session events: this app does not subscribe to them (ember.replicate.events.session)");
          ensureSessions(dbOf(this.ctx.storage).sql);
          return src;
        }
        /** RPC from app shard `target`: the sessions of `users` as they are, sent through the queue behind their events. */
        async sessionResync(target: string, users: Array<{ userId: string; reason: ResyncReason }>): Promise<void> {
          const src = this.#sessions();
          if (!isValidShardName(target) || !Array.isArray(users) || users.length > SESSION_RESYNC_USERS || users.some((u) => typeof u?.userId !== "string" || (u.reason !== "gap" && u.reason !== "restore"))) throw new Error(`sessionResync: a shard name and at most ${SESSION_RESYNC_USERS} users`);
          const { sql, transaction } = dbOf(this.ctx.storage);
          const now = Date.now();
          transaction(() => {
            resyncSessions(sql, src, target, users, now);
            void this.ctx.storage.setAlarm(alarmTime(now));
          });
        }
        /** RPC: a page of the audit after a restore of app shard `target`, as `appSyncAudit`: from 0 under another epoch. */
        async sessionAudit(target: string, mark: number, cursor: AuditCursor | undefined, epoch: string | null): Promise<AuditPage> {
          const src = this.#sessions();
          const int = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
          if (!isValidShardName(target) || !int(mark) || (cursor !== undefined && (!int(cursor.after) || !int(cursor.until))) || (epoch !== null && typeof epoch !== "string")) throw new Error(`sessionAudit: invalid target ${JSON.stringify(target)}, mark ${mark}, cursor ${JSON.stringify(cursor)} or epoch ${JSON.stringify(epoch)}`);
          let page = cursor;
          let all = page?.all === true;
          if (!all && (epoch === null || epoch !== (await outboxEpoch(SESSIONS, this.ctx.storage, this.env, src.self)).epoch)) {
            all = true;
            page = undefined;
          }
          const { sql, transaction } = dbOf(this.ctx.storage);
          const now = Date.now();
          return transaction(() => {
            const answer = auditSessions(sql, src, target, all ? 0 : mark, page, now, auditPage);
            if (answer.sent) void this.ctx.storage.setAlarm(alarmTime(now));
            return all && answer.next ? { ...answer, next: { ...answer.next, all: true } } : answer;
          });
        }
        /** RPC (`ember auth events skip --kind session` without `--app-shard`): the app shards a user's events were sent to. */
        async sessionTargets(userId: string): Promise<string[]> {
          this.#sessions();
          return dbOf(this.ctx.storage).sql.exec(`SELECT "target" FROM "${SESSION_SEV_TABLE}" WHERE "userId" = ? ORDER BY "target"`, userId).toArray().map((r) => String(r.target));
        }
        /** Resync one org shard (or every one: `null`) from the Auth DO's current rows (admin endpoint). */
        async replicaResync(shard: string | null): Promise<{ ok: true; targets: number } | { ok: false; error: string }> {
          if (!reader) return { ok: false, error: "replication is not enabled (ember.replicate in auth.config.ts)" };
          const { sql, transaction } = dbOf(this.ctx.storage);
          ensureReplication(sql);
          const targets = shard === null ? reader.allTargets(sql) : [shard];
          if (shard !== null && (!isValidShardName(shard) || !shard.startsWith(`${opts.replicate!.shardKind}:`))) {
            return { ok: false, error: `${shard} is not a ${opts.replicate!.shardKind} shard` };
          }
          // D-95: only an org's home snapshots it (the admin endpoint routes there; a call that reached another is refused).
          const s = owners.get(sql)?.[APP_SYNC]?.();
          const home = shard !== null && s ? s.homeOf(shard.slice(opts.replicate!.shardKind.length + 1)) : undefined;
          if (s && home !== undefined && home !== s.self) return { ok: false, error: `${shard} is homed on Auth shard ${home}, not ${s.self}: only its home snapshots it (D-95)` };
          const now = Date.now();
          transaction(() => {
            for (const t of targets) requestSnapshot(sql, t, now);
          });
          await armAt(this.ctx.storage, now);
          return { ok: true, targets: targets.length };
        }
        /** Replication state: journal backlog and targets (pending, parked, errors). */
        async replicaStatus(shard?: string): Promise<AuthReplicationStatus> {
          const sql = dbOf(this.ctx.storage).sql;
          const maxAttempts = opts.replication?.maxAttempts ?? 10;
          if (!reader) return { enabled: false, journal: 0, convert: null, targets: [], next: null, outbox: { seq: 0, depth: 0, parked: 0, oldestAt: null }, maxAttempts, waiting: { count: 0, oldestSince: null, oldest: null } };
          ensureReplication(sql);
          const journal = reader.journalCount(sql);
          return { enabled: true, journal, convert: replicaConversion.failure(sql, true), targets: replicationTargets(sql, shard ? { target: shard } : {}), next: nextReplicationAt(sql), outbox: replicationOutbox(sql), maxAttempts, waiting: replicationWaits(sql) };
        }
        /** Pending and parked rows (inspection, tests). */
        async outbox(): Promise<OutboxRow[]> {
          ensureOutbox(this.ctx.storage);
          return dbOf(this.ctx.storage).sql
            .exec(`SELECT seq, key, fn, shard, event, attempts, next_at, dead, last_error FROM _ember_outbox ORDER BY seq`)
            .toArray() as unknown as OutboxRow[];
        }
      }
      // A row the triggers journal (org data, #584; sessions, #235) is delivered now, not at the next alarm, whatever call
      // wrote it. Every method of the class, not a list of those that write: two lists in a row missed one (`remote` and
      // `deliver`, another Auth shard's request at N > 1; `lookupSession`, which deletes an expired session). A call that
      // journaled nothing costs one seek per journal.
      for (const name of callsOf(Auth)) {
        if (Object.hasOwn(WithOutbox.prototype, name)) continue; // this wrap's own (`authStatus`), which writes nothing
        const orig = (Auth.prototype as Record<string, unknown>)[name] as (...x: unknown[]) => unknown;
        Object.defineProperty(WithOutbox.prototype, name, {
          configurable: true,
          writable: true,
          value: function (this: Base, ...a: unknown[]) {
            const r = orig.apply(this, a);
            // A method that answers at once is the object's own helper: the call it serves looks when it ends.
            // Another Auth shard's `queryKey` is no use of the object: it is asked by that one's daily audit, in the alarm.
            return r instanceof Promise ? r.finally(() => armForWrites(this).then(() => (name === "queryKey" ? undefined : keepAwake(this, "called")))) : r;
          },
        });
      }
      Object.defineProperty(WithOutbox, "name", { value: (Auth as { name?: string }).name || "Auth" });
      return WithOutbox as unknown as C;
    },
    drain,
    ...(opts.replicate
      ? {
          replicas: {
            tables: replicaTablesOfSpec(opts.replicate),
            sources: {
              auth: (env: EmberEnv) => {
                const stub = singletonStub<ReplicationSourceRpc>(env, "auth", opts.binding ? { binding: opts.binding } : {});
                if (!stub) throw new Error(`auth replication: missing Durable Object binding ${opts.binding ?? "AUTH"}`);
                return stub;
              },
            },
          },
        }
      : {}),
  };
}
