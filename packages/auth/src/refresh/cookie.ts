/**
 * The cookie transport of the Worker refresh (docs/design/auth-refresh.md §2.3 check 1, §2.4; slice b7), without Better
 * Auth: cookie names and attributes as its `createCookieGetter` builds them, the session cookie read as better-call's
 * `getSignedCookie` reads it, `Set-Cookie` as better-call's `serializeCookie` writes it, and `session_data` decoded,
 * checked against the grant's `cd` and re-issued in its strategy with Better Auth's chunking (`session-store.mjs`). The
 * JWE strategy imports `better-auth/crypto` on first use; nothing else here loads Better Auth.
 */
import type { AuthRefreshCookieSettings, RefreshCookieAttributes } from "../settings.ts";
import { hash16 } from "./grant.ts";
import { b64url, fromB64url, signedBy, tryDecode } from "./wire.ts";

export type CookieSpec = { name: string; attributes: RefreshCookieAttributes };
export type AuthCookies = { sessionToken: CookieSpec; sessionData: CookieSpec; dontRemember: CookieSpec; grant: CookieSpec };

const SECURE_PREFIX = "__Secure-";
/** The grant cookie is not set past this many bytes (§2.4). */
export const MAX_GRANT_COOKIE = 3800;
/** Better Auth's per-cookie byte ceiling and chunk limit (`session-store.mjs`). */
const MAX_COOKIE_SIZE = 4050;
const MAX_COOKIE_CHUNKS = 100;
const utf8 = new TextEncoder();

/**
 * The cookies the Worker reads or writes, as Better Auth's `createCookieGetter` builds them for `prefix` (the project)
 * and the static issuer; the grant cookie `<prefix>.session_grant` mirrors the session cookie's `Secure`, `SameSite`,
 * `Domain` and `Partitioned`, `HttpOnly`, `Path=<basePath>` (§2.4).
 */
export function authCookiesOf(c: AuthRefreshCookieSettings, o: { prefix: string; issuer: string; basePath: string; cookieCacheMaxAge: number | undefined }): AuthCookies {
  const secure = c.useSecureCookies ?? o.issuer.startsWith("https://");
  const pre = secure ? SECURE_PREFIX : "";
  const domain = c.crossSubDomain ? c.crossSubDomain.domain || new URL(o.issuer).hostname : undefined;
  const make = (k: "session_token" | "session_data" | "dont_remember", override: RefreshCookieAttributes = {}): CookieSpec => ({
    name: `${pre}${c.cookies?.[k]?.name || `${o.prefix}.${k}`}`,
    attributes: { secure, sameSite: "lax", path: "/", httpOnly: true, ...(domain ? { domain } : {}), ...c.defaultAttributes, ...override, ...c.cookies?.[k]?.attributes },
  });
  const sessionToken = make("session_token");
  const t = sessionToken.attributes;
  return {
    sessionToken,
    sessionData: make("session_data", { maxAge: o.cookieCacheMaxAge || 300 }),
    dontRemember: make("dont_remember"),
    grant: {
      name: `${pre}${o.prefix}.session_grant`,
      attributes: { httpOnly: true, path: o.basePath, ...(t.secure !== undefined ? { secure: t.secure } : {}), ...(t.sameSite ? { sameSite: t.sameSite } : {}), ...(t.domain ? { domain: t.domain } : {}), ...(t.partitioned ? { partitioned: true } : {}) },
    },
  };
}

/** A `Cookie` header as better-call's `parseCookies` reads it: the first value of a name wins, quotes stripped, URL-decoded. */
export function parseCookies(str: string): Map<string, string> {
  const cookies = new Map<string, string>();
  let index = 0;
  while (index < str.length) {
    const eq = str.indexOf("=", index);
    if (eq === -1) break;
    let end = str.indexOf(";", index);
    if (end === -1) end = str.length;
    else if (end < eq) {
      index = str.lastIndexOf(";", eq - 1) + 1;
      continue;
    }
    const key = str.slice(index, eq).trim();
    if (!cookies.has(key)) {
      let val = str.slice(eq + 1, end).trim();
      if (val.codePointAt(0) === 34) val = val.slice(1, -1);
      cookies.set(key, tryDecode(val));
    }
    index = end + 1;
  }
  return cookies;
}

/** better-call's `getSignedCookie`: the value before the last dot when the 44-character padded signature verifies; else null. */
export async function signedCookie(cookies: Map<string, string>, name: string, secret: string): Promise<string | null> {
  const v = cookies.get(name);
  if (!v) return null;
  const dot = v.lastIndexOf(".");
  if (dot < 1) return null;
  const sig = v.slice(dot + 1);
  if (sig.length !== 44 || !sig.endsWith("=")) return null;
  return (await signedBy(secret, v.slice(0, dot), sig, true)) ? v.slice(0, dot) : null;
}

/** Better Auth's `getChunkedCookie`: the cookie itself, else its chunks `<name>.<i>` (canonical indexes) joined in order. */
export function chunkedCookie(cookies: Map<string, string>, name: string): string | null {
  const whole = cookies.get(name);
  if (whole) return whole;
  const chunks = [...cookies.keys()].filter((n) => isChunk(n, name)).map((n) => [Number(n.slice(name.length + 1)), cookies.get(n)!] as const);
  return chunks.length ? chunks.sort((a, b) => a[0] - b[0]).map((c) => c[1]).join("") : null;
}

/** `<name>.<i>` with a canonical index (Better Auth's `parseCookieChunkIndex`). */
function isChunk(k: string, name: string): boolean {
  if (!k.startsWith(`${name}.`)) return false;
  const s = k.slice(name.length + 1);
  const i = Number(s);
  return Number.isSafeInteger(i) && i >= 0 && String(i) === s;
}

/** better-call's `serializeCookie` (value URL-encoded; `__Secure-`/`__Host-`, `Partitioned` and `SameSite=None` force `Secure`). */
export function serializeCookie(name: string, value: string, a: RefreshCookieAttributes): string {
  const o = { ...a };
  const lower = name.toLowerCase();
  if (lower.startsWith("__host-")) Object.assign(o, { secure: true, path: "/", domain: undefined });
  else if (lower.startsWith("__secure-")) o.secure = true;
  if (o.partitioned === true || o.sameSite?.toLowerCase() === "none") o.secure = true;
  let c = `${name}=${encodeURIComponent(value)}`;
  if (typeof o.maxAge === "number" && o.maxAge >= 0) c += `; Max-Age=${Math.floor(o.maxAge)}`;
  if (o.domain) c += `; Domain=${o.domain}`;
  if (o.path) c += `; Path=${o.path}`;
  if (o.httpOnly) c += "; HttpOnly";
  if (o.secure) c += "; Secure";
  if (o.sameSite) c += `; SameSite=${o.sameSite.charAt(0).toUpperCase() + o.sameSite.slice(1)}`;
  if (o.partitioned) c += "; Partitioned";
  return c;
}

/** Whether an answer's `Set-Cookie` expires cookie `name` (an empty value or `Max-Age=0`): the grant cookie goes with it. */
export function expires(setCookies: string[], name: string): boolean {
  return setCookies.some((sc) => {
    const [pair = "", ...attrs] = sc.split(";");
    const i = pair.indexOf("=");
    return i > 0 && pair.slice(0, i).trim() === name && (pair.slice(i + 1).trim() === "" || attrs.some((x) => /^\s*max-age\s*=\s*0\s*$/i.test(x)));
  });
}

/** The cookie cache's decoded content, as the Auth DO hashes it into `cd` (`issue.ts`' `cookieDigest`). */
export type SessionData = { session: Record<string, unknown>; user: Record<string, unknown>; updatedAt?: unknown; version?: unknown };

/** `cd` (§2.1): the first 16 bytes of SHA-256 of `[session, user, version]`, which a re-issue keeps. */
export const sessionDataDigest = (d: SessionData) => hash16(JSON.stringify([d.session, d.user, d.version ?? "1"]));

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asData = (v: unknown): SessionData | null => (isObj(v) && isObj(v.session) && isObj(v.user) ? (v as SessionData) : null);
const crypto$ = () => import("better-auth/crypto");

/**
 * `session_data` as Better Auth's `getCookieCache` accepts it (signature or decryption, its own expiry and the embedded
 * session's, the configured `version`), returned raw, as the Auth DO hashed it into `cd`; null otherwise.
 */
export async function decodeSessionData(value: string, o: { strategy: "compact" | "jwe"; secret: string; version: string; now: number }): Promise<SessionData | null> {
  let data: SessionData | null;
  if (o.strategy === "jwe") {
    const d: unknown = await (await crypto$()).symmetricDecodeJWT(value, o.secret, "better-auth-session").catch(() => null);
    // Its expiry on the Worker clock, as `getSession` compares `exp` (absent: not expired).
    if (isObj(d) && typeof d.exp === "number" && d.exp * 1000 < o.now) return null;
    data = asData(d);
  } else {
    const bytes = fromB64url(value);
    if (!bytes) return null;
    let outer: unknown;
    try {
      outer = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
    if (!isObj(outer) || !isObj(outer.session) || typeof outer.expiresAt !== "number" || typeof outer.signature !== "string") return null;
    const sig = outer.signature;
    if (!/^[A-Za-z0-9_-]+$/.test(sig) || !(await signedBy(o.secret, JSON.stringify({ ...outer.session, expiresAt: outer.expiresAt }), sig))) return null;
    if (outer.expiresAt < o.now) return null;
    data = asData(outer.session);
  }
  if (!data || (data.version ?? "1") !== o.version) return null;
  // As `getSession` reads it: an embedded session whose `expiresAt` is not a date, or is past, is no cache.
  const t = new Date(data.session.expiresAt as string).getTime();
  return Number.isFinite(t) && t >= o.now ? data : null;
}

/**
 * The `Set-Cookie` values that re-issue `data` as Better Auth's `setCookieCache` writes it (`updatedAt` now, `maxAge`
 * from the cookie's attributes) and chunks it: every chunk the request carried expired, then the value whole or in
 * `<name>.<i>` chunks, or nothing past 100 chunks (Better Auth then skips the cache, expiring the old one).
 */
export async function reissueSessionData(data: SessionData, o: { strategy: "compact" | "jwe"; secret: string; spec: CookieSpec; cookies: Map<string, string>; now: number }): Promise<string[]> {
  const attrs = o.spec.attributes;
  const maxAge = attrs.maxAge || 300;
  const body = { ...data, updatedAt: o.now };
  let value: string;
  if (o.strategy === "jwe") value = await (await crypto$()).symmetricEncodeJWT(body, o.secret, "better-auth-session", maxAge);
  else {
    const expiresAt = o.now + (attrs.maxAge || 60) * 1000;
    const key = await crypto.subtle.importKey("raw", utf8.encode(o.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(JSON.stringify({ ...body, expiresAt })))));
    value = b64url(utf8.encode(JSON.stringify({ session: body, expiresAt, signature })));
  }
  return chunkSetCookies(o.spec, value, o.cookies);
}

/** Better Auth's session store `clean()`: every chunk of `spec` the request carried, expired. */
function expiredChunks(spec: CookieSpec, cookies: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of cookies.keys()) if (n === spec.name || isChunk(n, spec.name)) out.set(n, serializeCookie(n, "", { ...spec.attributes, maxAge: 0 }));
  return out;
}

/** The `Set-Cookie` values that expire the request's `session_data` (with the cookie cache off, `session.mjs:45-48`). */
export const cleanSetCookies = (spec: CookieSpec, cookies: Map<string, string>): string[] => [...expiredChunks(spec, cookies).values()];

/** Better Auth's session store `chunk()`: the request's own chunks expired, then `value` whole or in chunks (none past 100). */
export function chunkSetCookies(spec: CookieSpec, value: string, cookies: Map<string, string>): string[] {
  const { name, attributes: attrs } = spec;
  const out = expiredChunks(spec, cookies);
  const size = MAX_COOKIE_SIZE - serializeCookie(`${name}.99`, "", attrs).length;
  const count = size > 0 ? Math.ceil(value.length / size) : Infinity;
  if (count <= 1) out.set(name, serializeCookie(name, value, attrs));
  else if (count <= MAX_COOKIE_CHUNKS) for (let i = 0; i < count; i++) out.set(`${name}.${i}`, serializeCookie(`${name}.${i}`, value.slice(i * size, (i + 1) * size), attrs));
  return [...out.values()];
}
