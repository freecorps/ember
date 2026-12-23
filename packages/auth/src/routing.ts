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

/**
 * The fingerprint of `K_place` (#217 c6d, §11.1) each Auth shard records at its first boot and `ember auth shards
 * restore-place-key` compares: 16 bytes of SHA-256 over a label and the key's 32 bytes, as hex. The same key in hex or
 * base64url gives the same one; it reveals nothing of the key.
 */
export async function placeKeyFingerprint(raw: string): Promise<string> {
  const key = decodeKey(raw);
  if (key.length !== 32) throw new Error("auth: the placement key K_place is 32 bytes");
  const label = new TextEncoder().encode("ember-auth-place-key-fingerprint\0");
  const msg = new Uint8Array(label.length + 32);
  msg.set(label);
  msg.set(key, label.length);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", msg));
  return Array.from(h.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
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

/**
 * Better Auth session tokens are `generateId(32)` (32 alphanumerics), sent by the bearer plugin as is or signed
 * (`<token>.<sig>`, possibly URL-encoded). On Auth shards (#217 c) they are 33: `e` + a 3-character tag + 29
 * alphanumerics (docs/design/auth-sharding.md §2.2); accepted always (§15 row 1), so a Worker rolled back to this
 * version still accepts tagged tokens. The API-key plugin's default keys are `<prefix><64 letters>`, which never
 * match; a custom `customKeyGenerator` that issues exactly this shape is not accepted as a bearer (use its header).
 * The Auth DO's `lookupSession` reads a bearer by it, and `queryShard` routes one the same way.
 */
export const isSessionTokenShape = (token: string) => /^[A-Za-z0-9]{32,33}(?:$|[.%])/.test(token);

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

/** The route keys of §3.1, in the order a rule lists them (`shards/route.ts` resolves them in the Worker). */
export type AuthRouteKey =
  | "session"
  | "id"
  | "email"
  | "username"
  | "phone"
  | "slug"
  | "sso"
  | "verifyEmailJwt"
  | "flowCookie"
  | "homeHint"
  | "activeOrg"
  | "probe"
  | "stripe"
  | "shard0";

/** The directory kinds a route pre-reserves (§4.2), named as `_ember_auth_dir.kind` (§5.1). */
export type AuthDirectoryKind = "email" | "username" | "phone" | "account" | "passkey" | "wallet" | "slug" | "ssoProvider";

/**
 * What the fan-out probe asks every shard about (§3.1 step 5): the verification row a token-only link names, by the
 * identifier Better Auth stores for it (`Auth.ownsVerification`).
 */
export type AuthProbeKind = "reset" | "deleteUser" | "state" | "expo" | "oneTimeToken" | "magicLink" | "siwe";

/** One endpoint's rule (§3.2): its route keys, tried in order, and what the Worker does around it. */
export interface AuthRoute {
  by: readonly AuthRouteKey[];
  /**
   * The ids the endpoint's rule names (§3.1 step 1a), in this order: from the path, then the query of a GET or the body of
   * any other method (never the query of a POST, which the endpoint does not read). A value with `@` is no id (an email).
   */
  ids?: readonly string[];
  /** The keys the endpoint may create (pre-reserved, §4.2). */
  reserves?: readonly AuthDirectoryKind[];
  /** A directory key's field when it is not the kind's usual one (`email`, `username`, `phoneNumber`, `slug`). */
  field?: string;
  /** The key's directory shard answers `x-ember-auth-route` when its holder lives elsewhere (§3: one redirect). */
  redirect?: true;
  /** The answer sets the flow cookie `auth_route` (§3.1 step 4.1). */
  flow?: true;
  probe?: AuthProbeKind;
}

const SESSION: AuthRoute = { by: ["session"] };
const EMAIL: AuthRoute = { by: ["email"], redirect: true };
const PHONE: AuthRoute = { by: ["phone"], redirect: true };
/**
 * An organization route (§3.2) by the ids its endpoint reads in Better Auth 1.7.28, in the endpoint's own precedence
 * (each names O by its tag), then the session; `slug` only where the endpoint reads `organizationSlug`. Never by an id
 * the endpoint does not read (gotcha 23: a client's extra `organizationId` steered accept-invitation, review A-2). An
 * endpoint that falls back to the session's active organization (§6.9 "active org") names none: then the `auth_org`
 * cookie, else the session (#217 c5b3), and the shard reached checks the session's active organization (`activeOrg`).
 */
const org = (ids: readonly string[], slug?: "slug"): AuthRoute =>
  slug ? { by: ["id", "slug", "activeOrg", "session"], ids, field: "organizationSlug", redirect: true } : { by: ["id", "activeOrg", "session"], ids };
const ORG = org(["organizationId"]);
const ORG_OR_SLUG = org(["organizationId"], "slug");
const INVITATION: AuthRoute = { by: ["id", "session"], ids: ["invitationId"] };
const TEAM: AuthRoute = { by: ["id", "session"], ids: ["teamId"] };
const ORG_TEAM = org(["organizationId", "teamId"]);
const BY_USER: AuthRoute = { by: ["id", "session"], ids: ["userId"] };
const OAUTH_START: AuthRoute = { by: ["session", "homeHint"], flow: true, reserves: ["email", "account"] };
const OAUTH_CALLBACK: AuthRoute = { by: ["flowCookie", "probe"], probe: "state" };
const SSO_PROVIDER: AuthRoute = { by: ["sso"], field: "providerId", redirect: true };
const SSO_ADMIN: AuthRoute = { by: ["id", "session"], ids: ["organizationId"] };

/**
 * The route table (§3.2), keyed by path relative to `basePath` (`:name` is a path parameter): Better Auth core and every
 * plugin §8 audits. A test checks it against Better Auth's endpoint list (`test/node/shard-route-audit.test.ts`). A
 * path not listed routes by the session tag, else to shard 0.
 */
export const AUTH_ROUTES: Readonly<Record<string, AuthRoute>> = {
  // Core: the caller's session (§3.2's first row).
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
  "/link-social": { by: ["session"], flow: true, reserves: ["account"] },
  "/get-access-token": SESSION,
  "/refresh-token": SESSION,
  "/account-info": SESSION,
  "/change-email": { by: ["session"], reserves: ["email"] },
  // Core: keyed by an email, and the token-only links.
  "/sign-up/email": { by: ["email"], reserves: ["email", "username"] },
  "/sign-in/email": EMAIL,
  "/request-password-reset": EMAIL,
  "/send-verification-email": EMAIL,
  "/reset-password": { by: ["probe"], probe: "reset" },
  "/reset-password/:token": { by: ["probe"], probe: "reset" },
  "/delete-user/callback": { by: ["probe"], probe: "deleteUser" },
  "/verify-email": { by: ["verifyEmailJwt"], redirect: true, reserves: ["email"] },
  "/sign-in/social": OAUTH_START,
  "/callback/:id": OAUTH_CALLBACK,
  "/jwks": { by: ["shard0"] },
  "/ok": { by: ["shard0"] },
  "/error": { by: ["shard0"] },
  // admin: the user an action names, else the admin's own session; the user list is §9's scatter (#217 c6b), run on
  // the admin's home after the plugin's own check (the router's `listing`).
  "/admin/create-user": { by: ["email"], reserves: ["email"] },
  "/admin/list-users": SESSION,
  "/admin/get-user": { by: ["id", "session"], ids: ["id"] },
  "/admin/set-role": BY_USER,
  "/admin/ban-user": BY_USER,
  "/admin/unban-user": BY_USER,
  "/admin/impersonate-user": BY_USER,
  "/admin/list-user-sessions": BY_USER,
  // Its body is `{ sessionToken }` (1.7.28 `admin/routes.mjs:664`): the session's tag names its user's home (review B-3).
  "/admin/revoke-user-session": { by: ["id", "session"], ids: ["sessionToken"] },
  "/admin/revoke-user-sessions": BY_USER,
  "/admin/remove-user": BY_USER,
  "/admin/set-user-password": BY_USER,
  "/admin/update-user": BY_USER,
  "/admin/stop-impersonating": SESSION,
  "/admin/has-permission": SESSION,
  // anonymous
  "/sign-in/anonymous": { by: ["homeHint"] },
  "/delete-anonymous-user": SESSION,
  // emailOTP: the send and the check meet on the email's home.
  "/email-otp/send-verification-otp": EMAIL,
  "/email-otp/check-verification-otp": EMAIL,
  "/email-otp/verify-email": EMAIL,
  "/sign-in/email-otp": EMAIL,
  "/email-otp/request-password-reset": EMAIL,
  "/email-otp/reset-password": EMAIL,
  "/forget-password/email-otp": EMAIL,
  "/email-otp/request-email-change": SESSION,
  "/email-otp/change-email": { by: ["session"], reserves: ["email"] },
  // magicLink: Ember's tokens carry the tag; a legacy token is probed.
  "/sign-in/magic-link": EMAIL,
  "/magic-link/verify": { by: ["id", "probe"], ids: ["token"], probe: "magicLink", reserves: ["email"] },
  // multiSession: the active session; the other cookies are read by tag (§4.4).
  "/multi-session/list-device-sessions": SESSION,
  "/multi-session/set-active": SESSION,
  "/multi-session/revoke": SESSION,
  // oneTap: an ID token, no session yet.
  "/one-tap/callback": { by: ["session", "homeHint"], reserves: ["email", "account"] },
  // oneTimeToken
  "/one-time-token/generate": SESSION,
  "/one-time-token/verify": { by: ["probe"], probe: "oneTimeToken" },
  // openAPI
  "/open-api/generate-schema": { by: ["shard0"] },
  "/reference": { by: ["shard0"] },
  // organization (§6.9): the org, team or invitation an endpoint names, else the slug through the directory, else the
  // session's active org (`auth_org`, then the session: #217 c5b3).
  "/organization/create": { by: ["session"], reserves: ["slug"] },
  "/organization/check-slug": { by: ["slug"] },
  "/organization/get-full-organization": ORG_OR_SLUG,
  "/organization/get-organization": ORG_OR_SLUG,
  "/organization/update": ORG,
  "/organization/delete": ORG,
  // §3.2: by the session (H); the member row is read at O by the organization's tag.
  "/organization/set-active": SESSION,
  "/organization/get-active-member": { by: ["activeOrg", "session"] },
  "/organization/get-active-member-role": ORG_OR_SLUG,
  "/organization/has-permission": ORG,
  "/organization/leave": ORG,
  "/organization/list-members": ORG_OR_SLUG,
  "/organization/remove-member": org(["organizationId", "memberIdOrEmail"]),
  "/organization/update-member-role": org(["organizationId", "memberId"]),
  "/organization/invite-member": ORG,
  "/organization/list-invitations": ORG,
  "/organization/get-invitation": { by: ["id", "session"], ids: ["id"] },
  "/organization/accept-invitation": INVITATION,
  "/organization/reject-invitation": INVITATION,
  "/organization/cancel-invitation": INVITATION,
  "/organization/create-team": ORG,
  "/organization/update-team": TEAM,
  "/organization/remove-team": ORG_TEAM,
  "/organization/list-teams": ORG,
  "/organization/list-team-members": TEAM,
  "/organization/add-team-member": ORG_TEAM,
  "/organization/remove-team-member": ORG_TEAM,
  "/organization/set-active-team": TEAM,
  // Dynamic access control (`dynamicAccessControl`): roles are the organization's rows.
  "/organization/create-role": ORG,
  "/organization/delete-role": ORG,
  "/organization/get-role": ORG,
  "/organization/list-roles": ORG,
  "/organization/update-role": ORG,
  "/organization/list": SESSION,
  "/organization/list-user-teams": SESSION,
  "/organization/list-user-invitations": { by: ["session"] },
  // phoneNumber: every endpoint by the phone, so the code's send and check meet.
  "/phone-number/send-otp": PHONE,
  "/phone-number/verify": PHONE,
  "/sign-in/phone-number": PHONE,
  "/phone-number/request-password-reset": PHONE,
  "/phone-number/reset-password": PHONE,
  // siwe (1.7.28): the nonce request names no wallet, so the nonce row is found by the flow cookie, else probed by the
  // nonce the signed message carries (c4a as built).
  "/siwe/nonce": { by: ["session", "homeHint"], flow: true },
  "/siwe/get-nonce": { by: ["session", "homeHint"], flow: true },
  "/siwe/verify": { by: ["flowCookie", "probe"], probe: "siwe" },
  // twoFactor: the session, else the flow cookie of the sign-in that answered `twoFactorRedirect`.
  "/two-factor/enable": SESSION,
  "/two-factor/disable": SESSION,
  "/two-factor/get-totp-uri": SESSION,
  "/two-factor/generate-backup-codes": SESSION,
  "/two-factor/send-otp": { by: ["session", "flowCookie"] },
  "/two-factor/verify-otp": { by: ["session", "flowCookie"] },
  "/two-factor/verify-totp": { by: ["session", "flowCookie"] },
  "/two-factor/verify-backup-code": { by: ["session", "flowCookie"] },
  // username
  "/sign-in/username": { by: ["username"], redirect: true },
  "/is-username-available": { by: ["username"], redirect: true },
  // passkey
  "/passkey/generate-register-options": SESSION,
  "/passkey/verify-registration": SESSION,
  "/passkey/list-user-passkeys": SESSION,
  "/passkey/delete-passkey": SESSION,
  "/passkey/update-passkey": SESSION,
  "/passkey/generate-authenticate-options": { by: ["session", "homeHint"], flow: true },
  // §3.1 4.1: a session present wins over the flow cookie.
  "/passkey/verify-authentication": { by: ["session", "flowCookie"] },
  // apiKey: the session, or the org a key belongs to; a verify by the key's suffix (`apiKeyShardOf`).
  "/api-key/create": { by: ["id", "session"], ids: ["organizationId"] },
  "/api-key/get": { by: ["id", "session"], ids: ["id"] },
  "/api-key/update": { by: ["id", "session"], ids: ["keyId"] },
  "/api-key/delete": { by: ["id", "session"], ids: ["keyId"] },
  "/api-key/list": { by: ["id", "session"], ids: ["organizationId"] },
  // sso (§6.6): the start by the session, the email or the provider; the callbacks by the flow cookie, else the
  // provider through the directory (IdP-initiated SAML) or the state's probe.
  "/sign-in/sso": { by: ["session", "email", "sso"], flow: true, redirect: true },
  "/sso/callback": OAUTH_CALLBACK,
  "/sso/callback/:providerId": OAUTH_CALLBACK,
  "/sso/saml2/sp/acs/:providerId": { by: ["flowCookie", "sso"], field: "providerId", redirect: true },
  "/sso/saml2/sp/slo/:providerId": SSO_PROVIDER,
  "/sso/saml2/logout/:providerId": SSO_PROVIDER,
  "/sso/saml2/sp/metadata": SSO_PROVIDER,
  "/sso/get-provider": SSO_PROVIDER,
  "/sso/register": SSO_ADMIN,
  "/sso/providers": SESSION,
  "/sso/update-provider": SSO_PROVIDER,
  "/sso/delete-provider": SSO_PROVIDER,
  "/sso/request-domain-verification": SSO_PROVIDER,
  "/sso/verify-domain": SSO_PROVIDER,
  // expo (A7): the proxy opens in the system browser, with no cookie and no session.
  "/expo-authorization-proxy": { by: ["probe"], probe: "expo", flow: true },
  // stripe: the webhook by the customer through the directory; subscriptions by their reference.
  "/stripe/webhook": { by: ["stripe"], redirect: true },
  "/subscription/upgrade": { by: ["id", "session"], ids: ["referenceId"] },
  "/subscription/cancel": { by: ["id", "session"], ids: ["referenceId"] },
  "/subscription/restore": { by: ["id", "session"], ids: ["referenceId"] },
  "/subscription/list": { by: ["id", "session"], ids: ["referenceId"] },
  "/subscription/billing-portal": { by: ["id", "session"], ids: ["referenceId"] },
  "/subscription/success": SESSION,
  // genericOAuth
};

const PATTERNS = Object.keys(AUTH_ROUTES)
  .filter((p) => p.includes("/:"))
  .map((p) => ({ p, parts: p.split("/") }));

/** The rule of `route` (a path relative to `basePath`, trailing slashes ignored) and its path parameters, or undefined. */
export function authRouteMatch(route: string): { rule: AuthRoute; params: Record<string, string> } | undefined {
  const r = route.replace(/\/+$/, "") || "/";
  if (Object.hasOwn(AUTH_ROUTES, r)) return { rule: AUTH_ROUTES[r]!, params: {} };
  const parts = r.split("/");
  for (const { p, parts: want } of PATTERNS) {
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    if (want.every((w, i) => (w.startsWith(":") ? !!parts[i] && ((params[w.slice(1)] = safeDecode(parts[i]!)), true) : w === parts[i]))) return { rule: AUTH_ROUTES[p]!, params };
  }
  return undefined;
}

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The rule of `route` (`authRouteMatch` without its parameters), or undefined. */
export const authRouteOf = (route: string): AuthRoute | undefined => authRouteMatch(route)?.rule;

/**
 * The shard of a route that names the caller's session first (§3.1 step 1b): the credential's tag, else its API-key
 * suffix; none or legacy: shard 0. A rule that does not list `session` never follows an unverified tag (review A F4):
 * the Worker resolves its keys (`shards/route.ts`); here it answers shard 0, the fallback of a session lookup.
 */
export function routeShard(o: { route: string; headers: Headers; project: string; n: number; apiKeyHeader?: string | null }): number {
  const rule = authRouteOf(o.route);
  if (rule && !rule.by.includes("session")) return 0;
  return credentialShard(requestCredential(o.headers, o.project, o.apiKeyHeader), o.n);
}

/** The shard of a credential (`requestCredential`): its tag, else its API-key suffix; none or legacy: shard 0. */
export function credentialShard(c: { session?: string; apiKey?: string }, n: number): number {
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
  let shard: number | undefined;
  const check = (k: string): boolean => {
    const s = (bucketOfApiKey(k) ?? 0) % o.n;
    if (shard === undefined) shard = s;
    else if (shard !== s) return false;
    return true;
  };
  const header = o.apiKeyHeader ? o.headers.get(o.apiKeyHeader) : null;
  if (header && !check(header.trim())) return undefined;
  const auth = o.headers.get("authorization");
  if (auth && /^bearer /i.test(auth)) {
    const t = tokenPart(auth.slice(7));
    if (bucketOfTag(t) === undefined && !check(t)) return undefined;
  }
  const body = o.body;
  if (typeof body === "object" && body !== null && typeof (body as { key?: unknown }).key === "string" && (body as { key: string }).key) {
    if (!check((body as { key: string }).key)) return undefined;
  }
  return shard;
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
 * The endpoints a server-side `api()` call runs on the organization's home (#589, #604), by path (`addMember` has none:
 * by its name), and what names the organization there, as Better Auth reads it: the body's `organizationId` alone, that or
 * the session's active one, or the invitation (its id is its organization's bucket). Each writes `member`, `teamMember` or
 * `team` rows in a transaction and uses the answer (`deleteMany`, `incrementOne`), which a transaction on another shard
 * cannot have (§4.2). Over HTTP every organization route goes there already.
 */
export const ORG_HOME_CALLS: ReadonlyMap<string, "organizationId" | "organizationId or active" | "invitationId"> = new Map([
  ["addMember", "organizationId or active"],
  ["/organization/remove-member", "organizationId or active"],
  ["/organization/add-team-member", "organizationId or active"],
  ["/organization/remove-team", "organizationId or active"],
  ["/organization/leave", "organizationId"],
  ["/organization/delete", "organizationId"],
  ["/organization/accept-invitation", "invitationId"],
] as const);

/**
 * The shard of a session lookup (`AuthRpc.lookupSession`): a JWT's `sid` by its tag (a session id, or an API key's id
 * for a key-minted JWT, both placed by their owner), a bearer by its tag (a session token) or its suffix (an API key),
 * the request headers as `routeShard` reads them; legacy values: shard 0. A bearer's kind is the Auth DO's (#424):
 * with API keys on, one that is not session-shaped (`isSessionTokenShape`) is an API key, routed by its suffix only,
 * as `apiKeyShardOf` names the shard whose rows answer it; anything else is a session token, by its tag. A tag and a
 * shape that disagree (a 33-character `e…` value ending in `-`) thus reach the shard the router expects, and a
 * malformed credential answers no session there, never a router refusal.
 */
export function queryShard(q: { sessionId: string } | { token: string } | { headers: [string, string][] }, o: { n: number; project: string; apiKeyHeader?: string | null }): number {
  if ("sessionId" in q) return shardOf(q.sessionId, o.n);
  if ("token" in q) {
    if (o.apiKeyHeader && !isSessionTokenShape(q.token)) return (bucketOfApiKey(q.token.trim()) ?? 0) % o.n;
    return shardOf(tokenPart(q.token), o.n);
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

/** The error code of a list page the router refuses (§9): unbounded, or holding past N × (offset + limit) = 10,000 rows. A 400. */
export const AUTH_LIST_TOO_DEEP = "AuthListTooDeep";

/** An `AuthListTooDeep` error: a client's page, refused before any shard is asked. */
export function listTooDeep(message: string): Error {
  const e = new Error(`${AUTH_LIST_TOO_DEEP}: ${message}`);
  e.name = AUTH_LIST_TOO_DEEP;
  return e;
}

/** The HTTP status of a failure the router recorded that is no Better Auth `APIError`: a client's page 400, else 500. */
export const failureStatus = (f: Error): number => (f.name === AUTH_LIST_TOO_DEEP ? 400 : 500);

/**
 * #217 c5b3 (§3.1 step 4.3): the Worker routed an organization request by the session's active organization (the
 * `auth_org` cookie, else the session), so the shard reached checks it and may answer the one redirect to its shard.
 * Set or removed by the Worker on every routed request, never a client's; absent on the redirect's re-send.
 */
export const ACTIVE_ORG_HEADER = "x-ember-auth-active-org";
/**
 * #217 c5b3: the shard of the session's active organization, as the DO knows it after a request (empty: none), which
 * the Worker turns into the `auth_org` cookie and never forwards. Internal.
 */
export const ORG_SHARD_HEADER = "x-ember-auth-org";

/** The DO's answer naming the shard a keyed request belongs to (§3): the Worker re-sends there, once. Internal. */
export const ROUTE_REDIRECT_HEADER = "x-ember-auth-route";
/**
 * The directory key the Worker routed a keyed request by (`kind:key`, the key URI-encoded), for that shard's redirect
 * check (§3). Set or removed by the Worker on every routed request, never a client's.
 */
export const ROUTE_KEY_HEADER = "x-ember-auth-route-key";

/**
 * A client's request without the internal routing headers (§2.1, §3): both entry points strip them first, before any
 * branch, so no path forwards a client's (review A-1). The request itself when it carries neither.
 */
export function withoutRoutingHeaders(request: Request): Request {
  if (!request.headers.has(ROUTED_SHARD_HEADER) && !request.headers.has(ROUTE_KEY_HEADER) && !request.headers.has(ACTIVE_ORG_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(ROUTED_SHARD_HEADER);
  headers.delete(ROUTE_KEY_HEADER);
  headers.delete(ACTIVE_ORG_HEADER);
  return new Request(request, { headers });
}

/**
 * A shard's answer on a path the Worker does not route by a directory key: one naming a home (`x-ember-auth-route`, a
 * redirect only `sendRouted` follows) is never forwarded to the client, but answered `AuthRouteLoop` (500, logged).
 */
export function noRouteRedirect(res: Response): Response {
  const to = res.headers.get(ROUTE_REDIRECT_HEADER);
  if (to === null) {
    if (!res.headers.has(ORG_SHARD_HEADER)) return res;
    const headers = new Headers(res.headers);
    headers.delete(ORG_SHARD_HEADER);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  void res.body?.cancel().catch(() => {});
  console.error(`ember: auth ${AUTH_ROUTE_LOOP}: an Auth shard answered a redirect to ${to} on a path the Worker does not route by a key`);
  return Response.json({ code: AUTH_ROUTE_LOOP, message: `${AUTH_ROUTE_LOOP}: an internal redirect is never forwarded` }, { status: 500 });
}

/** The directory kinds the Worker names in `x-ember-auth-route-key` (`shards/route.ts` `routeRequest`). */
const ROUTE_KEY_KINDS = new Set(["email", "username", "phone", "slug", "ssoProvider", "stripeCustomer"]);

/** `x-ember-auth-route-key`'s `kind:key`, or null when it is malformed (no kind the Worker names, an empty key, a bad escape). */
export function parseRouteKey(header: string): { kind: string; key: string } | null {
  const sep = header.indexOf(":");
  if (sep <= 0 || !ROUTE_KEY_KINDS.has(header.slice(0, sep))) return null;
  try {
    const key = decodeURIComponent(header.slice(sep + 1));
    return key ? { kind: header.slice(0, sep), key } : null;
  } catch {
    return null;
  }
}

/**
 * `request` naming the Auth shard it is routed to (§2.1) and the directory key it was routed by, or none: the routing
 * headers a client sent are replaced or removed, never kept (gotcha 23). Every send to a shard at N > 1 goes through it.
 */
export function withRoutedShard(request: Request, shard: number, dirKey?: string, activeOrg?: true): Request {
  const headers = new Headers(request.headers);
  headers.set(ROUTED_SHARD_HEADER, String(shard));
  if (dirKey === undefined) headers.delete(ROUTE_KEY_HEADER);
  else headers.set(ROUTE_KEY_HEADER, dirKey);
  if (activeOrg) headers.set(ACTIVE_ORG_HEADER, "1");
  else headers.delete(ACTIVE_ORG_HEADER);
  return new Request(request, { headers });
}

/** The routes whose JSON bodies carry pre-reservation keys (`shards/reservations.ts` `bodyKeys`). */
export const BODY_KEY_ROUTES: ReadonlySet<string> = new Set(["/sign-up/email", "/admin/create-user", "/update-user", "/organization/create"]);

/** Raw string fields extracted from a buffered JSON body for pre-reservation (`bodyKeys`), avoiding a second parse in the DO. */
export interface AuthRouteBodyFields {
  email?: string;
  username?: string;
  slug?: string;
}

/**
 * Routing facts passed to `AuthRpc.handle` via `AuthHandleOptions` instead of request headers (§2.1, §3, #250), so the
 * Auth DO never has to rebuild the `Headers` and `Request` to strip them.
 */
export interface AuthRouteOptions {
  /** The shard index the Worker routed this request to (replaces `x-ember-auth-shard`). */
  shard: number;
  /** The directory key (`kind:key`, URI-encoded) the Worker routed by (replaces `x-ember-auth-route-key`). */
  routeKey?: string;
  /** Whether the Worker routed by active organization (replaces `x-ember-auth-active-org`). */
  activeOrg?: true;
  /** Raw pre-reservation fields already parsed from the buffered JSON body (replaces `request.clone().json()` on the DO). */
  bodyFields?: AuthRouteBodyFields;
}

/** The error code of a malformed `x-ember-auth-route-key` (400): refused before anything runs. */
export const AUTH_BAD_ROUTE_KEY = "AuthBadRouteKey";

/** The error code of a routed body over Better Auth's 1 MiB limit (413): refused before the Worker buffers more. */
export const AUTH_BODY_TOO_LARGE = "AuthBodyTooLarge";

/** The error code of a second redirect (§3, §15 row 24): the Worker follows one and never more. */
export const AUTH_ROUTE_LOOP = "AuthRouteLoop";
