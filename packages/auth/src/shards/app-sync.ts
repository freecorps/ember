/**
 * Profile sync to app shards at N > 1, the user's home H side (docs/design/auth-sharding.md §5.2, §10.1, #217 c5c).
 *
 * - **The consistent read.** A profile row leaves H with the `uver` of the very state it carries: the user row and its
 *   meta `uver` (`refs.ts`) are read by one SQLite statement, so no write can fall between them. The hook's own
 *   argument is not used for a live user: Better Auth runs `databaseHooks.*.after` after the write, and another write
 *   can commit before it runs, which would pair older fields with a newer `uver` (and the receiver would then drop the
 *   newer row as not newer).
 * - **`_ember_auth_user_sev`** (the note's name; only its `profile` rows exist until #235 adds session events, D-89):
 *   per (user, target app shard), the queue the user's latest profile row travelled in, as its source shard and that
 *   source's outbox sequence `pseq`. The runtime's outbox writes it in the row's own transaction; an app shard's audit
 *   after a restore selects the users with `pseq` above its restored mark (D-90). Pruned with the meta tombstone.
 */
import { AUTH_MISROUTED, shardOf } from "../routing.ts";
import type { ColumnSpec, SqlLike, TableSpec } from "../ddl.ts";

/** The registered symbol of the Auth class's method answering its `AppSyncShard` (none at N = 1). */
export const APP_SYNC = Symbol.for("ember.auth.appSync");
export const USER_SEV_TABLE = "_ember_auth_user_sev";

export const USER_SEV_DDL = [
  `CREATE TABLE IF NOT EXISTS "${USER_SEV_TABLE}" ("userId" TEXT NOT NULL, "target" TEXT NOT NULL, "kind" TEXT NOT NULL, "sev" INTEGER, "source" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, PRIMARY KEY ("userId", "target", "kind")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${USER_SEV_TABLE}_pseq" ON "${USER_SEV_TABLE}" ("target", "source", "pseq")`,
];

/** A user's state on its home: its row (hidden fields left out) and `uver`, or its delete (`uver` while the meta tombstone lasts). */
export type SyncRead = { user: Record<string, unknown> & { id: string }; uver: number } | { deleted: true; uver: number | null };

/** What the runtime's outbox wrap adds to an Auth shard at N > 1: profile sync's calls from app shards (RPC). */
export interface AppSyncRpc {
  appSyncRow(userId: string): Promise<SyncRead>;
  appSyncTargets(userId: string): Promise<string[]>;
  /** One page of the restore audit (`cursor`: the previous page's `next`; `next` null once done). */
  appSyncAudit(target: string, mark: number, cursor?: { after: number; until: number }): Promise<{ sent: number; next: { after: number; until: number } | null }>;
}

/**
 * `EmberAuthHook.appSync` (both entry points, `emberAuth` and `emberAuthLazy`): a user's row and targets come from its
 * home (`home`: its id's tag), the audit after a restore asks shard k.
 */
export function appSyncHook<E>(n: number, stub: (env: E, k: number) => unknown, home: (userId: string) => number) {
  const rpc = (env: E, k: number) => stub(env, k) as AppSyncRpc;
  return {
    shards: n,
    row: (env: E, userId: string) => rpc(env, home(userId)).appSyncRow(userId),
    targets: (env: E, userId: string) => rpc(env, home(userId)).appSyncTargets(userId),
    audit: (env: E, k: number, target: string, mark: number, cursor?: { after: number; until: number }) => rpc(env, k).appSyncAudit(target, mark, cursor),
  };
}

/** Auth shard k's replication source name (§6.5): `auth` for shard 0, `auth:<k>` otherwise (k < `MAX_AUTH_SHARDS`). */
export const replicaSourceOf = (k: number): string => (k === 0 ? "auth" : `auth:${k}`);

type ReplicaResult = { ok: true; targets: number | null } | { ok: false; error: string };
interface ReplicaSourceRpc {
  replicaResync(shard: string | null): Promise<ReplicaResult>;
  replicaStatus(shard?: string): Promise<unknown>;
}
/** `EmberAuth.appSync.replicas`: what `replicaFamilyHook` returns. */
export interface ReplicaFamily<E> {
  at(env: E, shard: string): ReplicaSourceRpc;
  resyncAll(env: E): Promise<Record<string, ReplicaResult>>;
  statusAll(env: E): Promise<Record<string, unknown>>;
}
/** One fan-out call's bound (D-95): a shard that does not answer is reported, never waited on. */
const MEMBER_DEADLINE_MS = 2_000;

/**
 * The admin endpoints' `auth` replication source at N > 1 (D-95): a target `org:X` is reached at X's home only (its
 * tag: an org's replicas come from there alone); without a target every shard is asked, keyed by actual source, each
 * call bounded (`deadline`: a test's gate, else 2 s) and failing alone.
 */
export function replicaFamilyHook<E>(n: number, stub: (env: E, k: number) => unknown, home: (id: string) => number, deadline?: () => Promise<unknown> | undefined): ReplicaFamily<E> {
  const rpc = (env: E, k: number) => stub(env, k) as ReplicaSourceRpc;
  const each = async <T>(env: E, f: (r: ReplicaSourceRpc) => Promise<T>): Promise<Record<string, T | { ok: false; error: string }>> => {
    const all = await Promise.all(
      Array.from({ length: n }, async (_, k) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const gate = deadline?.() ?? new Promise((r) => (timer = setTimeout(r, MEMBER_DEADLINE_MS)));
        const late = gate.then(() => { throw new Error(`Auth shard ${k} did not answer in time`); });
        try {
          return [replicaSourceOf(k), await Promise.race([f(rpc(env, k)), late])] as const;
        } catch (e) {
          return [replicaSourceOf(k), { ok: false as const, error: e instanceof Error ? e.message : String(e) }] as const;
        } finally {
          clearTimeout(timer);
          late.catch(() => undefined);
        }
      }),
    );
    return Object.fromEntries(all);
  };
  return {
    /** The source a target's replicas come from: its home (the id after the kind, by tag). */
    at: (env: E, shard: string) => rpc(env, home(shard.slice(shard.indexOf(":") + 1))),
    resyncAll: (env: E) => each(env, (r) => r.replicaResync(null)),
    statusAll: (env: E) => each(env, (r) => r.replicaStatus()),
  };
}

export interface AppSyncShard {
  self: number;
  n: number;
  /** The Auth shard an id is homed on (its tag): an org's replicas come from there alone (#217 c5b2, D-95). */
  homeOf(id: string): number;
  /** D-94: a user's replica fields from this shard's member-user copy (physical columns), null, or `stale`. */
  replicaUser(userId: string): Record<string, unknown> | null | "stale";
  /** Re-check B: asks the homes of `stale` users (bounded calls, each failing alone); answers what each said. */
  askHomes(userIds: readonly string[]): Promise<string>;
  /** The consistent read of a user homed here (`AuthMisrouted` otherwise: a user homed elsewhere is never answered `deleted`). */
  read(userId: string): SyncRead;
}

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

/**
 * A column as the hook's argument carries it after `plainUser`: dates as ms (integer arithmetic on the stored ISO text:
 * a `julianday` product is a float and truncates a millisecond away), booleans as JSON, JSON kinds parsed.
 */
function value(c: ColumnSpec, col: string): string {
  if (c.kind === "date") return `(CAST(strftime('%s', ${col}) AS INTEGER) * 1000 + CAST(substr(strftime('%f', ${col}), 4, 3) AS INTEGER))`;
  if (c.kind === "boolean") return `CASE WHEN ${col} IS NULL THEN NULL WHEN ${col} THEN json('true') ELSE json('false') END`;
  if (c.kind === "json" || c.kind?.endsWith("[]")) return `CASE WHEN ${col} IS NULL THEN NULL ELSE json(${col}) END`;
  return col;
}

/** `json_object` of the user row's fields, in chunks of 63 pairs (SQLite's argument limit) merged by `json_patch`. */
export function userJsonSql(user: TableSpec, hidden: ReadonlySet<string>, alias: string): string {
  const pairs = user.columns.filter((c) => !hidden.has(c.field)).map((c) => `'${c.field.replaceAll("'", "''")}', ${value(c, `${alias}.${q(c.name)}`)}`);
  const chunks: string[] = [];
  for (let i = 0; i < pairs.length; i += 63) chunks.push(`json_object(${pairs.slice(i, i + 63).join(", ")})`);
  return chunks.reduce((a, b) => `json_patch(${a}, ${b})`);
}

export function createAppSync(o: { sql: SqlLike; specs: readonly TableSpec[]; hidden: () => ReadonlySet<string>; self: number; n: number; replicaUser?: (userId: string) => Record<string, unknown> | null | "stale"; askHomes?: (userIds: readonly string[]) => Promise<string> }): AppSyncShard {
  const user = o.specs.find((t) => t.key === "user");
  const id = user?.columns.find((c) => c.field === "id")?.name;
  if (!user || !id) throw new Error("auth: no user table for profile sync");
  // Built once per hidden-field set (the Auth DO computes it in its constructor), never with another set.
  let stmt: { hidden: ReadonlySet<string>; sql: string } | null = null;
  return {
    self: o.self,
    n: o.n,
    homeOf: (id) => shardOf(id, o.n),
    replicaUser: o.replicaUser ?? (() => null),
    askHomes: o.askHomes ?? (async () => ""),
    read(userId) {
      if (shardOf(userId, o.n) !== o.self) throw Object.assign(new Error(`${AUTH_MISROUTED}: user ${userId} is not homed on Auth shard ${o.self}`), { name: AUTH_MISROUTED });
      const hidden = o.hidden();
      if (stmt?.hidden !== hidden) stmt = { hidden, sql: `SELECT (SELECT ${userJsonSql(user, hidden, "u")} FROM ${q(user.name)} u WHERE u.${q(id)} = ?) AS "row", (SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = ?) AS "uver"` };
      const r = o.sql.exec(stmt.sql, userId, userId).toArray()[0];
      const uver = r?.uver === null || r?.uver === undefined ? null : Number(r.uver);
      if (r?.row === null || r?.row === undefined) return { deleted: true, uver };
      return { user: JSON.parse(String(r.row)) as Record<string, unknown> & { id: string }, uver: uver ?? 0 };
    },
  };
}
