/**
 * Grant issuance on the Auth DO (docs/design/auth-refresh.md §2.2, §2.5, §5.1; slice b3): what the DO reads from an
 * answer Better Auth produced (the JWT it signed, the `session_data` it set), `slide`, `cd`, the caller's own session
 * token for `x-ember-grant-reset`, and the claims drift comparison. The SQL checks and the headers are `worker.ts`'s.
 */
import { symmetricDecodeJWT } from "better-auth/crypto";
import type { CapturedSession } from "../options.ts";
import { bodyOf, sealBody, sessionAnswerOf, type GrantBody } from "./body.ts";
import { withoutRegisteredClaims } from "./claims.ts";
import { parseCookies, sessionDataDigest, signedCookie, type SessionData } from "./cookie.ts";
import type { SecretConfig } from "./keys.ts";
import { bearerToken, GRANT_HEADER, REFRESH_HEADER, RESET_HEADER, SKEW_MS } from "./wire.ts";

export { GRANT_HEADER, REFRESH_HEADER, RESET_HEADER, SKEW_MS };
/** No grant when `p` exceeds this many bytes of JSON (§2.2 step 3). */
export const MAX_P_BYTES = 3000;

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
 * The content of the `session_data` an answer set (`{ session, user, updatedAt, version }`), as the Auth DO hashes it
 * into `cd` and builds a grant's body from it (get-session-worker.md §1.2). Compact: the payload is base64url JSON
 * (`{ session: <content>, expiresAt, signature }`); JWE: decrypted under the secret config Better Auth encrypted it
 * with. Null when the answer sets none or it does not decode.
 */
export async function setSessionData(value: string | null, strategy: "compact" | "jwe", secret: SecretConfig): Promise<SessionData | null> {
  if (!value) return null;
  try {
    let data: { session?: unknown; user?: unknown; version?: unknown } | null;
    if (strategy === "jwe") data = (await symmetricDecodeJWT(decodeURIComponent(value), secret as never, "better-auth-session")) as typeof data;
    else data = (JSON.parse(new TextDecoder().decode(fromB64url(decodeURIComponent(value)))) as { session?: typeof data }).session ?? null;
    if (!data || typeof data.session !== "object" || typeof data.user !== "object") return null;
    return data as SessionData;
  } catch {
    return null;
  }
}

/**
 * `cd` (§2.1): the first 16 bytes of SHA-256 of the decoded `session_data` content (`setSessionData`), JSON
 * `[session, user, version]`, which a re-issue with a fresh `maxAge` keeps (b7 checks it against the cookie it
 * re-issues). Undefined when the answer sets no `session_data` or it does not decode.
 */
export async function cookieDigest(value: string | null, strategy: "compact" | "jwe", secret: SecretConfig): Promise<string | undefined> {
  const data = await setSessionData(value, strategy, secret);
  return data ? sessionDataDigest(data) : undefined;
}

/**
 * The grant's body (get-session-worker.md §1.2): from the `session_data` content the answer set (`"cc"`), else from
 * the session it answered with (`"out"`), sealed under `Kb` for `(sid, th)`. None unless the body answers exactly what
 * Better Auth did (`expected`): `/get-session`'s own bytes, or on `/token` the session `getSessionFromCtx` resolved,
 * as `/get-session` would output it (`cap.out`).
 */
export async function grantBodyFor(o: {
  cap: CapturedSession;
  content: SessionData | null;
  hidden: ReadonlySet<string>;
  expected: string;
  th: string;
  kb: CryptoKey;
}): Promise<{ sealed: string; k: GrantBody["k"] } | null> {
  const body = o.content ? bodyOf({ content: o.content, hidden: o.hidden }) : bodyOf({ out: o.cap.out });
  if (!body || sessionAnswerOf(body, o.cap.session.token) !== o.expected) return null;
  return { sealed: await sealBody(o.kb, { sid: o.cap.session.id, th: o.th }, body), k: body.k };
}

/** The claim names whose values differ between two payloads (JSON-compared), sorted (§2.5). */
export function driftedClaims(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

/**
 * The session token Better Auth would use for this request (§5.1, the precedence of §2.3 check 1): a bearer that
 * verifies (`<token>.<sig>` signed under the secret, URL-decoded; a raw token only when the app's bearer plugin lacks
 * `requireSignature`), whatever cookies the request also carries; else the signed session cookie. Null when neither.
 */
export async function requestSessionToken(request: Request, o: { secret: string; cookieName: string; requireSignature: boolean }): Promise<string | null> {
  const bearer = await bearerToken(request, o);
  // A bearer the plugin took replaced the session cookie, whether or not the session read then accepts it (b5-2).
  if (bearer !== "none") return bearer.token;
  // As better-call's `getSignedCookie` reads it (b7): the first cookie of the exact name, a padded signature.
  return signedCookie(parseCookies(request.headers.get("cookie") ?? ""), o.cookieName, o.secret);
}
