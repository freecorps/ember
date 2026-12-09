// Users and sessions for the Ember Dashboard (docs/design/contracts.md "Dashboard"): read through Better Auth's own
// adapter inside the `Auth` Durable Object, and revoked the way Better Auth revokes (its session rows). What leaves
// the DO is deliberately narrow: no password hashes, no `account` rows, and never a session's `token` (a bearer
// credential) — a session is shown and revoked by its id.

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
  /** Offset of the page (the previous answer's `next`). */
  cursor?: number;
  limit?: number;
}

export async function listUsers(adapter: AdminAdapter, o: UserQuery = {}): Promise<{ users: AdminUser[]; total: number; next: number | null }> {
  const limit = Math.max(1, Math.min(200, Math.floor(o.limit ?? 50)));
  const offset = Math.max(0, Math.floor(o.cursor ?? 0));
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

/**
 * What the runtime derives "sign out everywhere"'s shards from (`POST /api/_ember/auth/revoke`, catalog §7.2, W22):
 * per claim name Ember's own tokens carry (`definePayload`), the values this Auth DO knows for `userId`. Read before
 * the sessions are deleted. `email` and `name` from the user row, `emailVerified` (a boolean: never a shard key), and,
 * when `orgs` (the `organization` plugin on one Auth DO), `org`: every organization the user is a member of plus every
 * session's active one (a member removed since keeps a token naming it until it expires). A claim left out is not
 * known: its `fromAuth` kinds are reported `underived` (`sid`, which is per session, and `ember.claims`' custom
 * claims, which only a token carries). Undefined when the user row is not found: nothing is derived.
 */
export async function revokeClaims(adapter: AdminAdapter, userId: string, o: { orgs: boolean }): Promise<Record<string, string[]> | undefined> {
  const [user] = (await adapter.findMany({ model: "user", where: [{ field: "id", value: userId }], limit: 1 })) as Array<Record<string, unknown>>;
  if (!user) return undefined;
  const one = (v: unknown) => (typeof v === "string" && v ? [v] : []);
  const claims: Record<string, string[]> = { email: one(user.email), name: one(user.name), emailVerified: [] };
  if (!o.orgs) return claims;
  try {
    const members = (await adapter.findMany({ model: "member", where: [{ field: "userId", value: userId }], limit: REVOKE_CLAIM_ROWS })) as Array<Record<string, unknown>>;
    const sessions = (await adapter.findMany({ model: "session", where: [{ field: "userId", value: userId }], limit: REVOKE_CLAIM_ROWS })) as Array<Record<string, unknown>>;
    // A full page may not be all of them: the claim is then not known, never a partial list taken as complete.
    if (members.length < REVOKE_CLAIM_ROWS && sessions.length < REVOKE_CLAIM_ROWS) {
      claims.org = [...new Set([...members.map((m) => m.organizationId), ...sessions.map((s) => s.activeOrganizationId)].flatMap(one))].sort();
    }
  } catch {
    // No `member` model (the plugin's tables are not there): `org` is not known.
  }
  return claims;
}
