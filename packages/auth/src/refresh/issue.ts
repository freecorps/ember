/**
 * Grant issuance on the Auth DO (docs/design/auth-refresh.md §2.2, §2.5, §5.1; slice b3): what the DO reads from an
 * answer Better Auth produced (the JWT it signed, the `session_data` it set), `slide`, `cd`, the caller's own session
 * token for `x-ember-grant-reset`, and the claims drift comparison. The SQL checks and the headers are `worker.ts`'s.
 */
import { symmetricDecodeJWT } from "better-auth/crypto";
import type { CapturedSession } from "../options.ts";
import { withoutRegisteredClaims } from "./claims.ts";
import { hash16 } from "./grant.ts";
import type { SecretConfig } from "./keys.ts";

/** `S` (§3.5): the clock skew every pair of clocks stays within, 1 s. */
export const SKEW_MS = 1000;
/** No grant when `p` exceeds this many bytes of JSON (§2.2 step 3). */
export const MAX_P_BYTES = 3000;
/** The request header a client sends to force the DO path (`client-fresh`, §5.1). */
export const GRANT_HEADER = "x-ember-grant";
/** The internal answer headers (§2.2): the grant, and the reset of the caller's grant (§5.1). Stripped by the Worker. */
export const REFRESH_HEADER = "x-ember-refresh";
export const RESET_HEADER = "x-ember-grant-reset";

const utf8 = new TextEncoder();

/**
 * `slide` (§2.2 step 4): 0 when Better Auth never slides the session on a GET (`dontRememberMe`,
 * `disableSessionRefresh`, `deferSessionRefresh`); otherwise `max(expiresAt − expiresIn + updateAge, at0)`, so with
 * `updateAge: 0` a slide is due at once and every refresh takes the DO path, which slides it.
 */
export function slideOf(c: CapturedSession, at0: number): number {
  if (c.neverSlides) return 0;
  return Math.max(c.session.expiresAt - c.expiresIn * 1000 + c.updateAge * 1000, at0);
}

function fromB64url(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (ch) => ch.charCodeAt(0));
}

/** A JWT's payload (not verified: the DO signed it in this answer), or null. */
export function jwtPayload(jwt: unknown): Record<string, unknown> | null {
  if (typeof jwt !== "string") return null;
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(fromB64url(part))) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `p` (the payload minus registered claims, §2.6) and `iat` of the JWT the answer carries: `/token`'s body
 * (`{ token }`), `/get-session`'s `set-auth-jwt`. Null when the answer carries none.
 */
export async function answerJwt(path: string, response: Response): Promise<{ p: Record<string, unknown>; iat: number } | null> {
  const payload = jwtPayload(await answerToken(path, response));
  if (!payload || typeof payload.iat !== "number") return null;
  return { p: withoutRegisteredClaims(payload).claims, iat: payload.iat };
}

/** The JWT a minting answer carries: `/get-session`'s `set-auth-jwt`, else the JSON body's `token`. */
async function answerToken(path: string, response: Response): Promise<unknown> {
  if (path === "/get-session") return response.headers.get("set-auth-jwt");
  if ((response.headers.get("content-type") ?? "").includes("application/json")) return ((await response.clone().json().catch(() => null)) as { token?: unknown } | null)?.token;
  return null;
}

/**
 * The `sid` and `sub` of the JWT a minting answer carries, read unverified (the DO just signed it), or null (#320): the
 * session and user whose `s:`/`u:` rows the final check looks for when nothing was captured. `sid` is the claim
 * revocation matches too (`revokeSockets({ claim: "sid" })`).
 */
export async function answerIdentity(path: string, response: Response): Promise<{ sid: string; sub: string } | null> {
  const payload = jwtPayload(await answerToken(path, response));
  return payload && typeof payload.sid === "string" && typeof payload.sub === "string" ? { sid: payload.sid, sub: payload.sub } : null;
}

/**
 * Better Auth's answer to `route` for a request without a session (D-42), built: `/token`'s 401 (its
 * `sessionMiddleware`'s `UNAUTHORIZED`), `/get-session`'s `null`. Only the fallback of a last run that minted all the
 * same: it expires no cookie (Better Auth's own answer does, the caller's next request then). A differential test holds
 * it equal to Better Auth's.
 */
export function noSessionAnswer(route: string): Response {
  return route === "/token" ? Response.json({ message: "Unauthorized", code: "UNAUTHORIZED" }, { status: 401 }) : Response.json(null);
}

/** Whether `p` fits in a grant (§2.2 step 3). */
export const pFits = (p: Record<string, unknown>) => utf8.encode(JSON.stringify(p)).length <= MAX_P_BYTES;

/**
 * The value of cookie `name` an answer sets: the cookie itself, else its chunks (`<name>.<i>`) joined in order, as
 * Better Auth's `getChunkedCookie` reads them. Null when the answer expires it or does not set it.
 */
export function setCookieValue(setCookies: string[], name: string): string | null {
  const chunks: Array<[number, string]> = [];
  let whole: string | null = null;
  for (const sc of setCookies) {
    const [pair = "", ...attrs] = sc.split(";");
    const i = pair.indexOf("=");
    if (i < 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    const expired = v === "" || attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
    if (k === name) whole = expired ? null : v;
    else if (k.startsWith(`${name}.`) && /^\d+$/.test(k.slice(name.length + 1)) && !expired) chunks.push([Number(k.slice(name.length + 1)), v]);
  }
  if (whole !== null) return whole;
  return chunks.length ? chunks.sort((a, b) => a[0] - b[0]).map((c) => c[1]).join("") : null;
}

/**
 * `cd` (§2.1): the first 16 bytes of SHA-256 of the decoded `session_data` content, JSON `[session, user, version]`,
 * which a re-issue with a fresh `maxAge` keeps (b7 checks it against the cookie it re-issues). Compact: the payload is
 * base64url JSON (`{ session: { session, user, updatedAt, version }, expiresAt, signature }`); JWE: decrypted under the
 * secret config Better Auth encrypted it with. Undefined when the answer sets no `session_data` or it does not decode.
 */
export async function cookieDigest(value: string | null, strategy: "compact" | "jwe", secret: SecretConfig): Promise<string | undefined> {
  if (!value) return undefined;
  try {
    let data: { session?: unknown; user?: unknown; version?: unknown } | null;
    if (strategy === "jwe") data = (await symmetricDecodeJWT(decodeURIComponent(value), secret as never, "better-auth-session")) as typeof data;
    else data = (JSON.parse(new TextDecoder().decode(fromB64url(decodeURIComponent(value)))) as { session?: typeof data }).session ?? null;
    if (!data || typeof data.session !== "object" || typeof data.user !== "object") return undefined;
    return await hash16(JSON.stringify([data.session, data.user, data.version ?? "1"]));
  } catch {
    return undefined;
  }
}

/** The claim names whose values differ between two payloads (JSON-compared), sorted (§2.5). */
export function driftedClaims(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

const fromAnyB64 = (s: string) => fromB64url(s.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_"));

/** Whether `sig` (base64 or base64url, padded or not) is HMAC-SHA256(`secret`, `value`), as the bearer plugin checks it. */
async function signedBy(secret: string, value: string, sig: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("HMAC", key, fromAnyB64(sig) as Uint8Array<ArrayBuffer>, utf8.encode(value));
  } catch {
    return false;
  }
}

const tryDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * The session token Better Auth would use for this request (§5.1, the precedence of §2.3 check 1): a bearer that
 * verifies (`<token>.<sig>` signed under the secret, URL-decoded; a raw token only when the app's bearer plugin lacks
 * `requireSignature`), whatever cookies the request also carries; else the signed session cookie. Null when neither.
 */
export async function requestSessionToken(request: Request, o: { secret: string; cookieName: string; requireSignature: boolean }): Promise<string | null> {
  const auth = request.headers.get("authorization");
  if (auth && auth.slice(0, 7).toLowerCase() === "bearer ") {
    const token = auth.slice(7).trim();
    if (token && !token.includes(".")) {
      if (!o.requireSignature) return token;
    } else if (token) {
      const [value = "", sig = ""] = (token.includes("%") ? tryDecode(token) : token).split(".");
      if (value && sig && (await signedBy(o.secret, value, sig))) return value;
    }
  }
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== o.cookieName) continue;
    const v = tryDecode(part.slice(i + 1).trim());
    const dot = v.lastIndexOf(".");
    if (dot > 0 && (await signedBy(o.secret, v.slice(0, dot), v.slice(dot + 1)))) return v.slice(0, dot);
  }
  return null;
}
