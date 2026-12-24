// CORS of the functions' HTTP routes, for the origins of `defineApp({ origins })` (#729). contracts.md "Origins".
import type { AppOrigins } from "@freecorps/ember-server";

/**
 * The routes that a page on another origin may read: those that run a function by its name with the caller's bearer
 * token, and nothing else. Not `/api/_ember/*` (the admin endpoints) nor `/api/auth/*` (cookies); `/api/storage/*` and the
 * app's own HTTP routes write their headers themselves.
 */
const FUNCTIONS = /^\/api\/(query|mutation|action)(\/.+)?$/;

/** What those routes read of a request, and no other header. No credentials: a cookie never comes with a page's call. */
const PREFLIGHT = {
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "authorization, content-type, x-ember-shard",
  // Chromium's own maximum.
  "access-control-max-age": "7200",
};

/** `serve`'s answer to a request for `path` (without the mount), readable by a page of an origin in the list. */
export async function withOrigins(origins: AppOrigins, request: Request, env: object, path: string, serve: () => Promise<Response>): Promise<Response> {
  if (!FUNCTIONS.test(path)) return serve();
  const origin = request.headers.get("origin");
  const allowed = origins.allowed(env);
  const listed = origin !== null && allowed.has(origin) ? { "access-control-allow-origin": origin } : null;
  // Answered here: no token is read and no Durable Object woken.
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { vary: "Origin", ...(listed && { ...listed, ...PREFLIGHT }) } });
  const answer = await serve();
  // After the edge cache was read and written (`getQuery`): what it holds is without an origin.
  const headers = new Headers(answer.headers);
  headers.append("vary", "Origin");
  if (listed) {
    headers.set("access-control-allow-origin", listed["access-control-allow-origin"]);
    headers.set("access-control-expose-headers", "retry-after");
  }
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}
