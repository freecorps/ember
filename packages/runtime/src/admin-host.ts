// `ember.json` `"workersDev": "admin"` (#1044): on the Worker's own workers.dev address only the operators' API answers, and the
// routes that say they are for operators (`adminHost: true`).
import { isReservedPath, matchRoute, type HttpRoute } from "@freecorps/ember-server";

/**
 * The binding with that address' host name, exact: `ember deploy` sends it. Never `*.workers.dev`: a render server in front of the backend
 * is often on that domain itself, and its calls through a service binding carry its own host.
 */
export const ADMIN_HOST_VAR = "EMBER_ADMIN_HOST";

/** The admin endpoints, but for the one without a token: the browsers' latency batches (rum.ts). */
const isAdminPath = (path: string) => path.startsWith("/api/_ember/") && path !== "/api/_ember/rum";

/**
 * Whether `request` came to the operators' address for something else, which gets a 404 before a token is read or an object woken. `pathOf`: its
 * path without the mount; `routes`: the app's and its components', of which those with `adminHost` answer. The final dot of a fully qualified name names the same host, and a port is not compared: Cloudflare serves several.
 */
export function notForAdminHost(request: Request, env: object, pathOf: (url: URL) => string, routes: readonly HttpRoute[] = []): boolean {
  const host = (env as Record<string, unknown>)[ADMIN_HOST_VAR];
  if (typeof host !== "string" || !host) return false;
  const url = new URL(request.url);
  if (url.hostname.replace(/\.$/, "") !== host.toLowerCase()) return false;
  const path = pathOf(url);
  return !isAdminPath(path) && !isAdminRoute(routes, request.method, path);
}

/** The route that would answer, by the Worker's own match: never one of its own paths, which it serves before a broad `pathPrefix`. */
function isAdminRoute(routes: readonly HttpRoute[], method: string, path: string): boolean {
  if (isReservedPath(path)) return false;
  const hit = matchRoute(routes, method, path);
  return !!hit && "route" in hit && hit.route.adminHost === true;
}
