// Users and sessions for the Ember Dashboard (docs/design/contracts.md "Dashboard"): read through Better Auth's own
// adapter inside the `Auth` Durable Object, and revoked the way Better Auth revokes (its session rows). What leaves
// the DO is deliberately narrow: no password hashes, no `account` rows, and never a session's `token` (a bearer
// credential) — a session is shown and revoked by its id.

import type { AuthSession } from "./define.ts";
import { withoutReservedClaims } from "./refresh/claims.ts";

type Where = { field: string; value: unknown; operator?: "contains"; connector?: "AND" | "OR"; mode?: "insensitive" };

/** The slice of Better Auth's adapter these helpers use. */
export interface AdminAdapter {
  findMany(o: { model: string; where?: Where[]; limit?: number; offset?: number; sortBy?: { field: string; direction: "asc" | "desc" } }): Promise<unknown[]>;
  count(o: { model: string; where?: Where[] }): Promise<number>;
  deleteMany(o: { model: string; where: Array<{ field: string; value: unknown }> }): Promise<number>;
}

export interface AdminUser {
  id: string;
  email: string | null;
  name: string | null;
  emailVerified: boolean;
  image: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface AdminSession {
  id: string;
  userId: string;
  createdAt: number | null;
  updatedAt: number | null;
  expiresAt: number | null;
  ipAddress: string | null;
  userAgent: string | null;
  /** Expired sessions are listed (until Better Auth cleans them up) but no longer valid. */
  active: boolean;
}

const time = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};
const strOrNull = (v: unknown) => (typeof v === "string" ? v : null);

export function toAdminUser(u: Record<string, unknown>): AdminUser {
  return {
    id: String(u.id),
    email: strOrNull(u.email),
    name: strOrNull(u.name),
    emailVerified: u.emailVerified === true || u.emailVerified === 1,
    image: strOrNull(u.image),
    createdAt: time(u.createdAt),
    updatedAt: time(u.updatedAt),
  };
}

/** A session without its token. */
export function toAdminSession(s: Record<string, unknown>, now = Date.now()): AdminSession {
  const expiresAt = time(s.expiresAt);
  return {
    id: String(s.id),
    userId: String(s.userId),
    createdAt: time(s.createdAt),
    updatedAt: time(s.updatedAt),
    expiresAt,
    ipAddress: strOrNull(s.ipAddress),
    userAgent: strOrNull(s.userAgent)?.slice(0, 300) ?? null,
    active: expiresAt !== null && expiresAt > now,
  };
}

export interface UserQuery {
  /** Part of the email or name (any case). */
  q?: string;
  /** Offset of the page (the previous answer's `next`); at N Auth shards the opaque cursor it answered (§9). */
  cursor?: number | string;
  limit?: number;
  /** At N Auth shards: list this shard's users only (the dashboard's picker); `partial`'s. */
  shard?: number;
}

/**
 * D-105: `partial: true` asks for the answer at every N, partial-capable (`UserList`): at N Auth shards the opaque
 * cursor, `shard`, and while a shard is missing its users later, `missingShards` and no `total` (§9). Without it the
 * answer is N = 1's, whole (`total` a number, `next` an offset), and at N Auth shards a missing shard throws
 * `AuthRemoteUnavailable`. Not a `UserQuery` field, so a `UserQuery` keeps N = 1's answer type.
 */
export type UserListQuery = UserQuery & { partial?: boolean };

/** `admin.users` with `partial: true` (D-105): N = 1's answer, or at N Auth shards §9's page (`TierUsers`). */
export interface UserList {
  users: AdminUser[];
  /** Absent while a shard is missing: a partial sum is never a total. */
  total?: number;
  /** N = 1's offset, or at N Auth shards the opaque cursor; null at the end. */
  next: number | string | null;
  /** At N Auth shards: N. */
  shards?: number;
  missingShards?: Array<{ shard: number; error: string }>;
}

/** A user's place in the order of the list at N Auth shards (§9): its stored `createdAt` and its id. */
export type UserPosition = [at: string | number, id: string];

/** One Auth shard's page at N > 1 (§9): its users after the position asked, each with its position, and its count. */
export interface ShardUsersPage {
  shard: number;
  users: AdminUser[];
  at: UserPosition[];
  total: number;
}

type Rows = { exec(sql: string, ...p: unknown[]): { toArray(): Record<string, unknown>[] } };
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

/**
 * An Auth shard's own users after `after` (§9), newest first, ties by id, both descending as SQLite orders them, read
 * from its own table: `listUsers`' adapter is the router's at N > 1, which never reads a whole table. The page walks the
 * `user(createdAt)` index; `q` matches as `listUsers`' does (the adapter's insensitive `contains`, on the email or name).
 */
export function listShardUsers(sql: Rows, t: { table: string; col: (field: string) => string }, o: { q?: string | undefined; limit: number; after?: UserPosition | null | undefined }): Omit<ShardUsersPage, "shard"> {
  const [id, at] = [ident(t.col("id")), ident(t.col("createdAt"))];
  const q = o.q?.trim().slice(0, 100).toLowerCase();
  const match = q ? `(instr(LOWER(${ident(t.col("email"))}), ?) > 0 OR instr(LOWER(${ident(t.col("name"))}), ?) > 0)` : "";
  const where = [...(o.after ? [`(${at}, ${id}) < (?, ?)`] : []), ...(match ? [match] : [])];
  const rows = sql.exec(`SELECT * FROM ${ident(t.table)}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${at} DESC, ${id} DESC LIMIT ?`, ...(o.after ?? []), ...(q ? [q, q] : []), o.limit).toArray();
  // A first page that is short holds every match: its length is the count, without a second scan (as `listUsers`).
  const total = !o.after && rows.length < o.limit ? rows.length : Number(sql.exec(`SELECT COUNT(*) AS n FROM ${ident(t.table)}${match ? ` WHERE ${match}` : ""}`, ...(q ? [q, q] : [])).toArray()[0]?.n ?? 0);
  const field = (r: Record<string, unknown>) => Object.fromEntries(["id", "email", "name", "emailVerified", "image", "createdAt", "updatedAt"].map((f) => [f, r[t.col(f)]]));
  return { users: rows.map((r) => toAdminUser(field(r))), at: rows.map((r) => [r[t.col("createdAt")] as UserPosition[0], String(r[t.col("id")])]), total };
}

export async function listUsers(adapter: AdminAdapter, o: UserQuery = {}): Promise<{ users: AdminUser[]; total: number; next: number | null }> {
  const limit = Math.max(1, Math.min(200, Math.floor(o.limit ?? 50)));
  const offset = Math.max(0, Math.floor(Number(o.cursor) || 0));
  const q = o.q?.trim().slice(0, 100);
  const where = q
    ? [
        // Both OR: the adapter groups OR conditions as (email ... OR name ...).
        { field: "email", value: q, operator: "contains" as const, mode: "insensitive" as const, connector: "OR" as const },
        { field: "name", value: q, operator: "contains" as const, mode: "insensitive" as const, connector: "OR" as const },
      ]
    : undefined;
  // Newest first through the `user(createdAt)` index (ddl.ts): a page reads its rows, not the whole table.
  const rows = (await adapter.findMany({ model: "user", ...(where ? { where } : {}), limit, offset, sortBy: { field: "createdAt", direction: "desc" } })) as Array<Record<string, unknown>>;
  // A short page that is not past the end ends the list: its offset plus its rows is the total, without a second
  // scan (a search `q` reads every row). An empty page past the end still counts.
  const total = rows.length < limit && (rows.length > 0 || offset === 0) ? offset + rows.length : await adapter.count({ model: "user", ...(where ? { where } : {}) });
  return { users: rows.map(toAdminUser), total, next: offset + rows.length < total ? offset + rows.length : null };
}

export async function listSessions(adapter: AdminAdapter, userId: string): Promise<AdminSession[]> {
  const rows = (await adapter.findMany({ model: "session", where: [{ field: "userId", value: userId }], limit: 200, sortBy: { field: "createdAt", direction: "desc" } })) as Array<Record<string, unknown>>;
  return rows.map((r) => toAdminSession(r));
}

/**
 * Ends one session (`sessionId`) or every session of `userId`: the rows go, so the session token stops working and
 * no new JWT is issued for it. A JWT already issued lives out its short TTL (5 min) unless the app's shards revoke the
 * identity too (the runtime does it for the shards it is given: `revokeSockets`).
 */
export async function revokeSessions(adapter: AdminAdapter, o: { userId: string; sessionId?: string }): Promise<{ revoked: number }> {
  const where = [{ field: "userId", value: o.userId }, ...(o.sessionId ? [{ field: "id", value: o.sessionId }] : [])];
  return { revoked: await adapter.deleteMany({ model: "session", where }) };
}

/** The most rows of one kind `revokeClaims` reads: a user with more is answered without that claim (not known). */
export const REVOKE_CLAIM_ROWS = 1_000;

/** `revokeClaims`' answer: per claim name the values the user's tokens may carry, and the names known only in part. */
export type RevokeClaims = { claims: Record<string, string[]>; partial: string[] };

/**
 * What the runtime derives "sign out everywhere"'s shards from (`POST /api/_ember/auth/revoke`, catalog §7.2, W22):
 * per claim name, the values this Auth DO knows that the tokens of `userId` may carry, read before the sessions are
 * deleted, from the computation that mints them (`definePayload`): `email`, `name` and `emailVerified` (a boolean,
 * never a shard key) from the user row, `sid` from the session rows, and, when `orgs` (the `organization` plugin on one
 * Auth DO), `org`: every organization the user is a member of plus every session's active one (a token minted before
 * a switch or a removal names one of these). `appClaims` (the app's `ember.claims`) runs over the same session rows,
 * reserved names dropped, and its values join the base ones, so an override (an `org` slug) or a custom claim is
 * derived as the tokens carry it. At its first failure (it is not asked again: the sessions' delete waits for this), and
 * when the sessions cannot be read whole, every claim it may override is `partial`, and the values known are still given;
 * `sid` is never the app's, and a claim only it knows is not known.
 * A claim read from a source that failed or was cut at {@link REVOKE_CLAIM_ROWS} rows is listed in `partial`; one it
 * leaves out is not known (`underived`). Undefined when the user row cannot be read: nothing is derived.
 *
 * Residual (stated): only current rows are read. A token minted before an `email` or `name` change (or before an
 * `ember.claims` input changed) carries the old value, whose shard is not derived; such a socket ends at its identity's
 * `exp`: the JWT's TTL (`ember.jwtTtl`, 5 min by default), or the session's `expiresAt` for a socket that authenticated
 * with the session token itself (`verify-core.ts`); its session row is deleted here either way.
 */
export async function revokeClaims(adapter: AdminAdapter, userId: string, o: { orgs: boolean; appClaims?: (session: AuthSession) => unknown }): Promise<RevokeClaims | undefined> {
  type Row = Record<string, unknown>;
  const read = async (model: string, field = "userId") => {
    try {
      // One row past the cap tells a source of exactly REVOKE_CLAIM_ROWS rows (whole) from a longer one (cut there).
      const rows = (await adapter.findMany({ model, where: [{ field, value: userId }], limit: REVOKE_CLAIM_ROWS + 1 })) as Row[];
      return { rows: rows.slice(0, REVOKE_CLAIM_ROWS), whole: rows.length <= REVOKE_CLAIM_ROWS };
    } catch {
      return null; // a model that is not there (the organization plugin's `member`), or a failed read
    }
  };
  const user = (await read("user", "id"))?.rows[0];
  if (!user) return undefined;
  const sessions = await read("session");
  const sets = new Map<string, Set<string>>();
  // As `fromAuth` routes it (`claimKey`): a non-empty string, a finite number as text; anything else names no shard.
  const add = (name: string, v: unknown) => {
    let set = sets.get(name);
    if (!set) sets.set(name, (set = new Set()));
    if (typeof v === "string" && v) set.add(v);
    else if (typeof v === "number" && Number.isFinite(v)) set.add(String(v));
  };
  const partial = new Set<string>();
  add("email", user.email);
  add("name", user.name);
  sets.set("emailVerified", new Set()); // a boolean in the token, whatever the row stores (0/1): never a shard key
  if (sessions) {
    for (const r of sessions.rows) add("sid", r.id);
    if (!sessions.whole) partial.add("sid");
  }
  if (o.orgs) {
    const members = await read("member");
    if (members || sessions) {
      for (const r of members?.rows ?? []) add("org", r.organizationId);
      for (const r of sessions?.rows ?? []) add("org", r.activeOrganizationId);
      if (!members?.whole || !sessions?.whole) partial.add("org");
    }
  }
  if (o.appClaims) {
    let whole = sessions?.whole ?? false;
    try {
      for (const session of sessions?.rows ?? []) {
        for (const [k, v] of Object.entries(withoutReservedClaims(await o.appClaims({ session, user } as AuthSession)).claims)) add(k, v);
      }
    } catch {
      whole = false;
    }
    // What it returns for a session it did not answer for is unknown: it may override any claim there but `sid` (its keys
    // are per session), so each is known only in part, never complete; the values read are still derived.
    if (!whole) for (const k of sets.keys()) if (k !== "sid") partial.add(k);
  }
  return { claims: Object.fromEntries([...sets].map(([k, v]) => [k, [...v].sort()])), partial: [...partial].sort() };
}
