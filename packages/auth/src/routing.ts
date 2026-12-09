/**
 * Auth shards (#217 c, docs/design/auth-sharding.md §2–§3): tags, `shardOf`, the keyed placement hash and the route
 * table, in a module with no imports, so `lazy.ts` and `worker.ts` route with it without evaluating Better Auth.
 *
 * - A tagged id or session token is 33 characters: `e` + the virtual bucket `v` in 3 base-36 characters + 29 random
 *   alphanumerics (§2.2, D-c2). `v` is in [0, 4096); the physical shard is `v mod N`, N a power of two from 1 to 64.
 * - A tagged API key ends with the 5-character suffix `-e<v in 3 base-36 characters>` (§2.2, A16).
 * - Anything else is legacy and routes to shard 0.
 *
 * Nothing here runs at N = 1 (§2.2 last line): the callers only reach it under the internal `testShards` flag
 * (`shards/flag.ts`) with N > 1.
 */

/** Virtual buckets (D-c2): a split from N to 2N changes only the `mod`, never a tag. */
export const AUTH_BUCKETS = 4096;
/** The largest number of Auth shards (D-c15). */
export const MAX_AUTH_SHARDS = 64;
/** A tagged id or token: `e` + 3 base-36 characters + 29 random characters. */
export const TAGGED_LENGTH = 33;
const TAG_LENGTH = 4;
const API_KEY_SUFFIX_LENGTH = 5;
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE36 = /^[0-9a-z]{3}$/;

/** Whether `n` is a valid number of Auth shards: a power of two from 1 to 64 (§2.1). */
export const isAuthShardCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_AUTH_SHARDS && (n & (n - 1)) === 0;

const checkBucket = (v: number): number => {
  if (!Number.isInteger(v) || v < 0 || v >= AUTH_BUCKETS) throw new RangeError(`auth: a virtual bucket is an integer in [0, ${AUTH_BUCKETS}) (got ${v})`);
  return v;
};

/** `tag(v) = "e" + v.toString(36).padStart(3, "0")` (§2.2). */
export const tag = (v: number): string => "e" + checkBucket(v).toString(36).padStart(3, "0");

/** The bucket of a 3-character base-36 tag body, or undefined when it is not one (or is past the last bucket). */
const bucketOfBody = (body: string): number | undefined => {
  if (!BASE36.test(body)) return undefined;
  const v = parseInt(body, 36);
  return v < AUTH_BUCKETS ? v : undefined;
};

/** The virtual bucket of a tagged id or session token (§2.2), or undefined for a legacy or malformed value. */
export function bucketOfTag(id: unknown): number | undefined {
  if (typeof id !== "string" || id.length !== TAGGED_LENGTH || id[0] !== "e") return undefined;
  return bucketOfBody(id.slice(1, TAG_LENGTH));
}

/** The shard of a bucket at N shards. */
export const shardOfBucket = (v: number, n: number): number => v % n;

/** `shardOf(id)` (§2.2): the tag's bucket mod N, or shard 0 for a legacy or malformed value. */
export const shardOf = (id: unknown, n: number): number => {
  const v = bucketOfTag(id);
  return v === undefined ? 0 : v % n;
};

/** `n` random alphanumerics (Better Auth's `generateId` alphabet), with no modulo bias. */
export function randomAlnum(n: number): string {
  let out = "";
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      // 248 = 4 × 62: bytes at or above it are dropped, so every character is equally likely.
      if (b < 248 && out.length < n) out += ALNUM[b % 62];
    }
  }
  return out;
}

/** A new tagged id or token in bucket `v`: `tag(v)` + 29 random alphanumerics (≈ 172 bits, D-c2). */
export const taggedRandom = (v: number): string => tag(v) + randomAlnum(TAGGED_LENGTH - TAG_LENGTH);

/** A random bucket of shard `shard` at N shards (`v mod N = shard`): an anonymous user's (§2.3). */
export function randomBucketOf(shard: number, n: number): number {
  const slots = AUTH_BUCKETS / n;
  const r = crypto.getRandomValues(new Uint32Array(1))[0]! % slots; // 4096 / N divides 2³²: no bias
  return r * n + shard;
}

/** A bucket of shard `shard` that keeps the high bits of `v` (§2.3: `(v − v mod N) + X`). */
export const keepHighBits = (v: number, shard: number, n: number): number => v - (v % n) + shard;

/** The API-key suffix of bucket `v`: `-e<v in 3 base-36 characters>` (§2.2, A16). */
export const apiKeySuffix = (v: number): string => "-" + tag(v);

/** The bucket of an API key's suffix, or undefined for a legacy key (no suffix: shard 0). */
export function bucketOfApiKey(key: unknown): number | undefined {
  if (typeof key !== "string" || key.length <= API_KEY_SUFFIX_LENGTH) return undefined;
  const s = key.slice(-API_KEY_SUFFIX_LENGTH);
  return s[0] === "-" && s[1] === "e" ? bucketOfBody(s.slice(2)) : undefined;
}

/** The placement key `K_place` (§2.2, B22): 32 bytes, as an HMAC-SHA-256 key. */
export type PlaceKey = CryptoKey;

/** Imports `K_place` from 32 raw bytes, or their base64url / hex text. */
export async function importPlaceKey(raw: Uint8Array | string): Promise<PlaceKey> {
  // A copy: its own ArrayBuffer (never a shared one), and the caller's array is not kept.
  const bytes: Uint8Array<ArrayBuffer> = typeof raw === "string" ? decodeKey(raw) : new Uint8Array(raw);
  if (bytes.length !== 32) throw new Error("auth: the placement key K_place is 32 bytes");
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

function decodeKey(s: string): Uint8Array<ArrayBuffer> {
  if (/^[0-9a-f]{64}$/i.test(s)) return Uint8Array.from(s.match(/../g)!, (h) => parseInt(h, 16));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

/**
 * `place(key) = uint16(HMAC-SHA-256(K_place, key)[0..2]) mod 4096` (§2.2, B22): keyed, so nobody without `K_place` can
 * aim a set of emails at one shard. A directory key of kind `kind` is placed as `place(kind + ":" + key)`.
 */
export async function place(k: PlaceKey, key: string): Promise<number> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(key)));
  return ((mac[0]! << 8) | mac[1]!) % AUTH_BUCKETS;
}

/** The session token in a Better Auth session cookie or bearer value: the part before the signature, URL-decoded. */
function tokenPart(v: string): string {
  let s = v.trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    /* kept as sent: a malformed value routes to shard 0 at worst */
  }
  const dot = s.indexOf(".");
  return dot === -1 ? s : s.slice(0, dot);
}

/** The first cookie named `name` in a `Cookie` header, or null. */
function cookieValue(header: string, name: string): string | null {
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1);
  }
  return null;
}

/**
 * The caller's own credential (§3.1 step 1b), only to route: the bearer token (the bearer plugin reads it before the
 * cookie), else the session cookie `<project>.session_token` (or its `__Secure-` form). Unverified: a forged value can
 * only misroute, and the shard it reaches refuses it or answers Better Auth's normal error.
 */
export function requestCredential(headers: Headers, project: string, apiKeyHeader?: string | null): { session?: string; apiKey?: string } {
  const auth = headers.get("authorization");
  if (auth && /^bearer /i.test(auth)) return { session: tokenPart(auth.slice(7)) };
  if (apiKeyHeader) {
    const key = headers.get(apiKeyHeader);
    if (key) return { apiKey: key.trim() };
  }
  const cookie = headers.get("cookie");
  if (!cookie) return {};
  const v = cookieValue(cookie, `__Secure-${project}.session_token`) ?? cookieValue(cookie, `${project}.session_token`);
  return v === null ? {} : { session: tokenPart(v) };
}

/**
 * The route keys of §3.1, in the order they are tried. c1 acts on the session tag only (`session`, and `apiKey` for
 * a suffixed key); the directory keys, the verification JWT, the route cookies and the probe are c4's, and until then
 * such a request goes to shard 0 (§3.1 step 6).
 */
export type AuthRouteKey =
  | "session"
  | "id"
  | "email"
  | "username"
  | "phone"
  | "wallet"
  | "slug"
  | "sso"
  | "verifyEmailJwt"
  | "flowCookie"
  | "homeHint"
  | "orgCookie"
  | "probe"
  | "stripe"
  | "shard0";

/** The directory kinds a route pre-reserves (§4.2), named as `_ember_auth_dir.kind` (§5.1). */
export type AuthDirectoryKind = "email" | "username" | "phone" | "account" | "passkey" | "wallet" | "slug" | "ssoProvider" | "ssoDomain";

/** One endpoint's rule (§3.2): its route keys, tried in order, and the keys it may create (pre-reserved by c3b). */
export interface AuthRoute {
  by: readonly AuthRouteKey[];
  /** The ids the endpoint's rule names (§3.1 step 1a), read from the path, query or body. */
  ids?: readonly string[];
  reserves?: readonly AuthDirectoryKind[];
}

const SESSION: AuthRoute = { by: ["session"] };

/**
 * The route table (§3.2), keyed by path relative to `basePath`: Better Auth core and the audited plugins. c1 ships
 * the skeleton: every session-tagged endpoint of §3.2's first row and the keyed entry points; c4 completes it with a
 * test against Better Auth's endpoint list. A path not listed routes by the session tag, else to shard 0.
 */
export const AUTH_ROUTES: Readonly<Record<string, AuthRoute>> = {
  "/get-session": SESSION,
  "/token": SESSION,
  "/sign-out": SESSION,
  "/list-sessions": SESSION,
  "/revoke-session": SESSION,
  "/revoke-sessions": SESSION,
  "/revoke-other-sessions": SESSION,
  "/update-user": SESSION,
  "/change-password": SESSION,
  "/verify-password": SESSION,
  "/update-session": SESSION,
  "/delete-user": SESSION,
  "/list-accounts": SESSION,
  "/unlink-account": SESSION,
  "/link-social": { by: ["session"], reserves: ["account"] },
  "/get-access-token": SESSION,
  "/refresh-token": SESSION,
  "/account-info": SESSION,
  "/change-email": { by: ["session"], reserves: ["email"] },
  "/sign-up/email": { by: ["email"], reserves: ["email", "username"] },
  "/sign-in/email": { by: ["email"] },
  "/request-password-reset": { by: ["email"] },
  "/send-verification-email": { by: ["email"] },
  "/reset-password": { by: ["probe"] },
  "/delete-user/callback": { by: ["probe"] },
  "/verify-email": { by: ["verifyEmailJwt", "email"], reserves: ["email"] },
  "/sign-in/social": { by: ["session", "homeHint"], reserves: ["email", "account"] },
  "/sign-in/username": { by: ["username"] },
  "/sign-in/magic-link": { by: ["email"] },
  "/magic-link/verify": { by: ["id", "probe"], ids: ["token"], reserves: ["email"] },
  "/sign-in/anonymous": { by: ["homeHint"] },
  "/organization/create": { by: ["session"], reserves: ["slug"] },
  "/organization/check-slug": { by: ["slug"] },
  "/admin/create-user": { by: ["email"], reserves: ["email"] },
  "/jwks": { by: ["shard0"] },
  "/ok": { by: ["shard0"] },
  "/error": { by: ["shard0"] },
};

/** The rule of `route` (a path relative to `basePath`, trailing slashes ignored), or undefined. */
export function authRouteOf(route: string): AuthRoute | undefined {
  const r = route.replace(/\/+$/, "") || "/";
  return Object.hasOwn(AUTH_ROUTES, r) ? AUTH_ROUTES[r] : undefined;
}

/**
 * The shard a `<basePath>/*` request goes to under c1 (§3.1): for a route the table routes by the session (or one it
 * does not list), the shard of the caller's credential (a session token's tag, or an API key's suffix, also as a
 * bearer); every other listed route (keyed by an email, a username, a slug, the probe, or shard 0) goes to shard 0
 * whatever credential it carries, until c4 routes it by its key (§3.1 step 6). An unverified tag never picks the shard
 * of a keyed route.
 */
export function routeShard(o: { route: string; headers: Headers; project: string; n: number; apiKeyHeader?: string | null }): number {
  const rule = authRouteOf(o.route);
  if (rule && !rule.by.includes("session")) return 0;
  return credentialShard(requestCredential(o.headers, o.project, o.apiKeyHeader), o.n);
}

/** The shard of a credential (`requestCredential`): its tag, else its API-key suffix; none or legacy: shard 0. */
function credentialShard(c: { session?: string; apiKey?: string }, n: number): number {
  const v = c.session !== undefined ? (bucketOfTag(c.session) ?? bucketOfApiKey(c.session)) : c.apiKey !== undefined ? bucketOfApiKey(c.apiKey) : undefined;
  return v === undefined ? 0 : v % n;
}

/**
 * The shard the API keys of a request name (§8, review A-1 on #374): the key header's suffix, an untagged bearer's (a
 * session token is tagged), an `api()` body's `key`; a legacy key (no suffix) is shard 0's, as `credentialShard` routes
 * it. None, or keys naming two shards: undefined. The adapter's router answers an API key's lookup by its hash from
 * this shard's rows only when it is the one named here (a hash names no shard).
 */
export function apiKeyShardOf(o: { headers: Headers; body?: unknown; n: number; apiKeyHeader?: string | null }): number | undefined {
  const keys: string[] = [];
  const header = o.apiKeyHeader ? o.headers.get(o.apiKeyHeader) : null;
  if (header) keys.push(header.trim());
  const auth = o.headers.get("authorization");
  if (auth && /^bearer /i.test(auth)) {
    const t = tokenPart(auth.slice(7));
    if (bucketOfTag(t) === undefined) keys.push(t);
  }
  const body = o.body;
  if (typeof body === "object" && body !== null && typeof (body as { key?: unknown }).key === "string" && (body as { key: string }).key) keys.push((body as { key: string }).key);
  const shards = new Set(keys.map((k) => (bucketOfApiKey(k) ?? 0) % o.n));
  return shards.size === 1 ? [...shards][0] : undefined;
}

/** The fields of a server-side `api()` input that name an owner by its tagged id (§4.1's owner rule). */
const API_OWNER_FIELDS = ["userId", "organizationId", "teamId", "sessionId", "referenceId"] as const;

/**
 * The shard of a server-side `AuthRpc.api` call: the shard of the credential its headers carry, else of a suffixed API
 * key in its body (`verifyApiKey`), else of the first owner id its body or query names (`userId`, `organizationId`, `teamId`, `sessionId`, `referenceId`, then a `sessionToken`
 * by its tag; body before query); none of them: shard 0 (a keyed call, as `routeShard` sends one). Under c1 ids naming
 * two shards were refused; since c3a the shard serving the call reaches the other's rows through the adapter's router
 * (§4.1), so the credential's shard serves it: its session is read there.
 */
export function apiShard(input: { body?: unknown; query?: Record<string, unknown>; headers?: [string, string][] }, o: { n: number; project: string; apiKeyHeader?: string | null }): number {
  const c = requestCredential(new Headers(input.headers ?? []), o.project, o.apiKeyHeader);
  if (c.session !== undefined || c.apiKey !== undefined) return credentialShard(c, o.n);
  // An API key in the body (`verifyApiKey`, server-only): its suffix's shard, the one holding its row (§8, review A-1).
  // A legacy key (no suffix) routes as before: by an owner id, else shard 0.
  const key = bucketOfApiKey(typeof input.body === "object" && input.body !== null ? (input.body as { key?: unknown }).key : undefined);
  if (key !== undefined) return key % o.n;
  for (const src of [input.body, input.query]) {
    if (typeof src !== "object" || src === null) continue;
    const r = src as Record<string, unknown>;
    for (const f of API_OWNER_FIELDS) if (typeof r[f] === "string" && r[f]) return shardOf(r[f], o.n);
    if (typeof r.sessionToken === "string" && r.sessionToken) return shardOf(tokenPart(r.sessionToken), o.n);
  }
  return 0;
}

/**
 * The shard of a session lookup (`AuthRpc.lookupSession`): a JWT's `sid` by its tag (a session id, or an API key's id
 * for a key-minted JWT, both placed by their owner), a bearer by its tag (a session token) or its suffix (an API key),
 * the request headers as `routeShard` reads them; legacy values: shard 0.
 */
export function queryShard(q: { sessionId: string } | { token: string } | { headers: [string, string][] }, o: { n: number; project: string; apiKeyHeader?: string | null }): number {
  if ("sessionId" in q) return shardOf(q.sessionId, o.n);
  if ("token" in q) {
    const t = tokenPart(q.token);
    if (bucketOfTag(t) !== undefined) return shardOf(t, o.n);
    const v = bucketOfApiKey(q.token);
    return v === undefined ? 0 : v % o.n;
  }
  return routeShard({ route: "/get-session", headers: new Headers(q.headers), project: o.project, n: o.n, apiKeyHeader: o.apiKeyHeader ?? null });
}

/** The request header the Worker names the shard it routed to (§2.1): the shard refuses another index. */
export const ROUTED_SHARD_HEADER = "x-ember-auth-shard";

/** The error code of a request that reached a shard other than the one its route names (§2.1, §15 row 24). */
export const AUTH_MISROUTED = "AuthMisrouted";

/** The error code of a call no one shard can answer yet (§15 row 24): a cross-shard call, or one a later slice routes. */
export const AUTH_NOT_ROUTABLE = "AuthNotRoutable";

/** An `AuthNotRoutable` error: refused, never answered from a shard that does not hold what it asks. */
export function notRoutable(message: string): Error {
  const e = new Error(`${AUTH_NOT_ROUTABLE}: ${message}`);
  e.name = AUTH_NOT_ROUTABLE;
  return e;
}
