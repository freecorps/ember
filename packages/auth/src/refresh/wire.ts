/**
 * What the Auth DO and the Worker share about the refresh wire (docs/design/auth-refresh.md §2–§3): the headers, the
 * page and spill formats with their MAC inputs, the row hash and the filter index, and the bearer check of §2.3 check
 * 1. WebCrypto only: no Better Auth, no DDL, so the Worker path (`worker-path.ts`) loads it without either.
 */
import type { AuthFeedPage, AuthFeedSpill } from "./feed.ts";

/** `S` (§3.5): the clock skew every pair of clocks stays within, 1 s. */
export const SKEW_MS = 1000;
/** The request header a client sends its grant in, or `none` to force the DO path (`client-fresh`, §5.1). */
export const GRANT_HEADER = "x-ember-grant";
/** The response header that hands the client its grant (§2.4); empty: drop the grant (§5.1). */
export const SET_GRANT_HEADER = "set-auth-grant";
/** The internal answer headers (§2.2): the grant, and the reset of the caller's grant (§5.1). Stripped by the Worker. */
export const REFRESH_HEADER = "x-ember-refresh";
export const RESET_HEADER = "x-ember-grant-reset";
/** The internal answer header of a DO renewal whose claims drift check (§2.5) found a difference; stripped by the Worker. */
export const DRIFT_HEADER = "x-ember-claims-drift";

/** An answer without the internal headers (§2.2): the Worker strips them from every DO answer, whatever the mode. */
export function withoutInternalHeaders(r: Response): Response {
  if (!r.headers.has(REFRESH_HEADER) && !r.headers.has(RESET_HEADER) && !r.headers.has(DRIFT_HEADER)) return r;
  const headers = new Headers(r.headers);
  headers.delete(REFRESH_HEADER);
  headers.delete(RESET_HEADER);
  headers.delete(DRIFT_HEADER);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
}

/** Sequence numbers per page (§3.3). */
export const PAGE_SIZE = 4096;
/** Pages one `invalidations({ from })` answer carries at most (§3.3). */
export const MAX_PAGES = 8;
/** Bytes per row on the wire: `seq − PAGE_SIZE·n` as a big-endian u16, then `Kf(k)[0..12]` (§3.3). */
export const ROW_BYTES = 14;
export const pageOf = (seq: number) => Math.floor(seq / PAGE_SIZE);

/** Bits of the spill filter's index: 2²³ bits, 1 MiB (§3.3). */
export const FILTER_BITS = 23;
export const FILTER_BYTES = 2 ** FILTER_BITS / 8;

const utf8 = new TextEncoder();

export const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/** `Kc(token)` (§2.4): the colo grant's key, which neither reveals nor confirms a token. */
export async function kcOf(kc: CryptoKey, token: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", kc, utf8.encode(token))));
}

/** `x-ember-grant-reset`'s value when it names the caller's colo grant (`Kc(token)`, 43 characters); `"1"` from an older DO. */
export const resetKcOf = (v: string | null): string | null => (v && /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null);

/** base64url (no padding) to bytes, or null when it is not base64url. */
export function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** The bytes a page's `mac` covers: every other field, in the order of `AuthFeedPage` (b2-5). */
export function pageMacInput(p: Omit<AuthFeedPage, "mac">): Uint8Array<ArrayBuffer> {
  return utf8.encode(
    JSON.stringify(["ember/feed-page/v1", p.ep, p.kid, p.n, p.closed, p.head, p.at, p.floor, p.spill && [p.spill.from, p.spill.to], p.cv, p.cvAt, p.cvW, p.cv1, p.cvAt1, p.cvW1, p.cv2, p.rows]),
  ) as Uint8Array<ArrayBuffer>;
}

/** The bytes a filter's `mac` covers: its own tag (b2-16: the pages' is `ember/feed-page/v1`), then every other field. */
export function spillMacInput(f: Omit<AuthFeedSpill, "mac">): Uint8Array<ArrayBuffer> {
  return utf8.encode(JSON.stringify(["ember/feed-spill/v1", f.ep, f.kid, f.from, f.to, f.bits])) as Uint8Array<ArrayBuffer>;
}

/** The 12-byte keyed hash of a row's key (`Kf(k)[0..12]`): no id leaves the DO. */
export async function hashRowKey(kf: CryptoKey, k: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", kf, utf8.encode(k)), 0, 12);
}

/**
 * A key's filter index: the first 23 bits, big-endian, of its row hash `Kf(k)[0..12]` (the 24 bits of bytes 0–2 shifted
 * right by one), the same hash the pages carry, so the Worker derives it from `Kf("s:" + sid)` and `Kf("u:" + sub)`.
 */
export function filterIndex(h: Uint8Array): number {
  return ((h[0]! << 16) | (h[1]! << 8) | h[2]!) >>> 1;
}

/** Whether bit `i` is set in `bits` (bit `i` is `0x80 >> (i % 8)` of byte `i / 8`). */
export function filterHas(bits: Uint8Array, i: number): boolean {
  return (bits[i >> 3]! & (0x80 >> (i & 7))) !== 0;
}

const fromAnyB64 = (s: string): Uint8Array<ArrayBuffer> | null => fromB64url(s.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_"));

/** `atob`'s bytes (standard base64 only), as better-call reads a signed cookie's signature; null when it throws. */
const fromAtob = (s: string): Uint8Array<ArrayBuffer> | null => {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
};

/**
 * Whether `sig` is HMAC-SHA256(`secret`, `value`): read as the bearer plugin reads it (base64 or base64url, padded or
 * not), or, with `cookie`, as better-call reads a signed cookie's (`atob`: standard base64 only).
 */
export async function signedBy(secret: string, value: string, sig: string, cookie = false): Promise<boolean> {
  try {
    const bytes = cookie ? fromAtob(sig) : fromAnyB64(sig);
    if (!bytes) return false;
    const key = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("HMAC", key, bytes, utf8.encode(value));
  } catch {
    return false;
  }
}

export const tryDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * The bearer of a request as Better Auth's bearer plugin and session read take it (§2.3 check 1;
 * `BA:plugins/bearer/index.mjs`, better-call's `getSignedCookie`):
 * - `none`: no `Authorization: Bearer <token>`, or one the plugin leaves alone (its signature does not verify, or a
 *   raw token under `requireSignature`): Better Auth then reads the request's own cookies;
 * - `{ token }`: the plugin verifies it and replaces the session cookie with it, and the session read finds that
 *   token: `<token>.<sig>` (URL-decoded when it holds `%`) whose first two dot-parts verify and whose last part, the
 *   cookie's signature, is a padded base64 HMAC of everything before it; a raw token unless `requireSignature`;
 * - `{ token: null }`: the plugin verifies its first two dot-parts and replaces the session cookie, but the session read
 *   refuses the value (a third dot-part, an unpadded signature): Better Auth uses no session at all, whatever cookies
 *   the request carries.
 */
export async function bearerToken(request: Request, o: { secret: string; requireSignature: boolean }): Promise<"none" | { token: string | null }> {
  const auth = request.headers.get("authorization");
  if (!auth || auth.slice(0, 7).toLowerCase() !== "bearer ") return "none";
  const raw = auth.slice(7).trim();
  if (!raw) return "none";
  // A raw token: the plugin signs it itself, so it always verifies.
  if (!raw.includes(".")) return o.requireSignature ? "none" : { token: raw };
  const decoded = raw.includes("%") ? tryDecode(raw) : raw;
  const parts = decoded.split(".");
  if (!(await signedBy(o.secret, parts[0] ?? "", parts[1] ?? ""))) return "none";
  // The session cookie is now `decoded`; better-call reads it as `<value>.<signature>` split at the last dot, with a
  // 44-character padded signature over `value`.
  const dot = decoded.lastIndexOf(".");
  const value = decoded.slice(0, dot);
  const sig = decoded.slice(dot + 1);
  if (dot < 1 || sig.length !== 44 || !sig.endsWith("=")) return { token: null };
  return (await signedBy(o.secret, value, sig, true)) ? { token: value } : { token: null };
}

/** Why a `/token` request took the DO path (§11 row 9). */
export const FALLBACK_REASONS = [
  "client-fresh", "api-key", "cookie-cache", "cookie-cache-missing", "no-token", "no-grant", "bad-grant", "token-mismatch",
  "expired", "slide-due", "reconfirm", "feed-stale", "feed-epoch", "feed-floor", "spilled", "claims-version", "invalidated",
  "iat-behind", "no-key", "no-issuer", "do-disabled", "error",
] as const;
export type RefreshFallbackReason = (typeof FALLBACK_REASONS)[number];

/**
 * Why a `/get-session` took the Auth DO (docs/design/get-session-worker.md §2): `/token`'s reasons (never the two
 * `cookie-cache` ones), `no-body`, and the requests the Worker never serves, which take no admission: the path off for
 * the app (`off`), a `POST` (`method`), a query string (`query`), an api-key request or app (`api-key`) and no static
 * issuer (`no-issuer`; review A of #364, M1).
 */
export const GET_SESSION_FALLBACK_REASONS = [...FALLBACK_REASONS, "no-body", "off", "method", "query"] as const;
export type GetSessionFallbackReason = (typeof GET_SESSION_FALLBACK_REASONS)[number];

/** `EmberAuth.workerStats()`' refresh counters (§11 row 9), per isolate. */
export interface RefreshWorkerStats {
  /** `/token` answers the Worker minted. */
  refreshes: number;
  refreshFallbacks: Record<RefreshFallbackReason, number>;
  /** Feed page and spill reads (`Auth.invalidations`); `colo` stays 0 until the colo tier (b6). */
  feedReads: { do: number; colo: number };
  /** Fallbacks that found no free admission slot and waited. */
  admissionHeld: number;
  /** DO renewals whose claims drift check found a difference (§2.5, b3-7). */
  claimsDrift: number;
  /** `/get-session` answers the Worker served (get-session-worker.md, Q12), and those it sent to the Auth DO, by reason. */
  getSessions: number;
  getSessionFallbacks: Record<GetSessionFallbackReason, number>;
}

export const emptyRefreshStats = (): RefreshWorkerStats => ({
  refreshes: 0,
  refreshFallbacks: Object.fromEntries(FALLBACK_REASONS.map((r) => [r, 0])) as Record<RefreshFallbackReason, number>,
  feedReads: { do: 0, colo: 0 },
  admissionHeld: 0,
  claimsDrift: 0,
  getSessions: 0,
  getSessionFallbacks: Object.fromEntries(GET_SESSION_FALLBACK_REASONS.map((r) => [r, 0])) as Record<GetSessionFallbackReason, number>,
});
