/**
 * The JWT an auth answer hands out, as the Worker reads it (`emberAuth` and `emberAuthLazy` alike: nothing here loads
 * Better Auth), and `ember.prewarm` (#243, contracts.md "Pre-warm of the tenant's shard"): the runtime is told the
 * claims of each JWT that `/token` or `/get-session` answered, so that it wakes the tenant's shard before the client
 * asks for it.
 */
import { withoutRegisteredClaims } from "./refresh/claims.ts";
import type { WaitUntil } from "./refresh/worker-path.ts";

/**
 * `ember.prewarm`: which shards are woken when a JWT is handed out. `{ <shard kind>: "<claim>" }`, as in
 * `shard: { org: fromAuth("org") }`; false for none. Default `{ org: "org" }`: the active organization's shard.
 */
export type PrewarmOption = false | Readonly<Record<string, string>>;

/** Told the claims of a JWT that this answer hands out, and `ember.prewarm`'s shard kinds with the claim of each. */
export type Minted = (claims: Record<string, unknown>, kinds: Readonly<Record<string, string>>) => void;

export const DEFAULT_PREWARM: Readonly<Record<string, string>> = Object.freeze({ org: "org" });
/** The kind of a shard name, as the runtime reads one (`SHARD_RE`, shard-name.ts): another would be accepted here and never woken. */
const KIND = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** A valid `ember.prewarm`, or undefined (the default); anything else throws, so a typo never turns it on or off. */
export function prewarmOf(x: unknown, who: string): PrewarmOption | undefined {
  if (x === undefined || x === false) return x;
  const bad = (why: string) => new Error(`${who}: ember.prewarm must be false or { "<shard kind>": "<claim>" }, like { org: "org" } (${why})`);
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw bad(`got ${JSON.stringify(x)}`);
  for (const [kind, claim] of Object.entries(x)) {
    if (!KIND.test(kind)) throw bad(`${JSON.stringify(kind)} is no shard kind`);
    if (kind === "global") throw bad("global:main serves every tenant and is never woken for one");
    if (typeof claim !== "string" || !claim) throw bad(`${kind} must name a claim`);
  }
  return { ...(x as Record<string, string>) };
}

export function fromB64url(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (ch) => ch.charCodeAt(0));
}

/** A JWT's payload, read and not verified, or null. */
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

/** A 200 of `route` that carries a JWT: `/token`, or `/get-session` with Better Auth's `set-auth-jwt`. */
export const mintsJwt = (route: string, response: Response) => route === "/token" || (route === "/get-session" && response.headers.has("set-auth-jwt"));

/** The JWT a minting answer carries: `/get-session`'s `set-auth-jwt`, else the JSON body's `token`. */
export async function answerToken(path: string, response: Response): Promise<unknown> {
  if (path === "/get-session") return response.headers.get("set-auth-jwt");
  if ((response.headers.get("content-type") ?? "").includes("application/json")) return ((await response.clone().json().catch(() => null)) as { token?: unknown } | null)?.token;
  return null;
}

/**
 * Tells `minted` the claims of the JWT that `response` hands out, after the answer (`ctx.waitUntil`; without one, never):
 * that JWT's own claims, and nothing of the request. Not told: `?disableCookieCache=true`, another deployment's check of
 * a session (`remoteAuth`), whose shards are not here. `prewarm` undefined: not known (settings that an older CLI built),
 * so nothing is told.
 *
 * The token is read, not verified. It is what Better Auth or the Worker signed, unless a hook of the app writes the answer's
 * `token` itself: that app then decides what is woken. A wake gives no access and answers nothing, and anyone can cause one
 * already, by calling a shard with a token that is about to be refused.
 *
 * Never throws: the answer, with its cookies, does not depend on it.
 */
export function tellMinted(request: Request, response: Response | null, basePath: string, prewarm: PrewarmOption | undefined, ctx: WaitUntil | undefined, minted: Minted | undefined): void {
  if (!minted || !prewarm || response?.status !== 200 || request.method !== "GET" || typeof ctx?.waitUntil !== "function") return;
  try {
    const url = new URL(request.url);
    const route = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname;
    if (!mintsJwt(route, response) || url.searchParams.get("disableCookieCache") === "true") return;
    ctx.waitUntil(
      // The body is cloned before this returns: the answer is still unread.
      answerToken(route, response)
        .then((jwt) => {
          const payload = jwtPayload(jwt);
          if (payload) minted(withoutRegisteredClaims(payload).claims, prewarm);
        })
        .catch(() => undefined),
    );
  } catch {
    // No pre-warm, then.
  }
}
