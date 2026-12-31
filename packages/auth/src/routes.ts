/**
 * Better Auth's router as a yes/no (`ResolveOptions.routable`): would this request reach an endpoint? Better Auth runs
 * its rate limiter in the router's `onRequest`, before route matching (better-call 1.4 `router.mjs`), so a path no
 * endpoint serves, or a method no endpoint takes (a CORS preflight), would cost a limiter row before its 404. This
 * table is built like better-call's (same `rou3` matcher, same endpoints, same skips) and answers with the router's
 * own 404 rules: outside `basePath`, an empty path or `//`, a trailing slash the route does not have (unless
 * `advanced.skipTrailingSlashes`), no route for the method.
 */
import { addRoute, createRouter, findRoute } from "rou3";
import { authBasePath } from "./types.ts";

type Endpoint = { path?: unknown; options?: { method?: unknown; metadata?: { SERVER_ONLY?: unknown } } };

export type AuthRoutes = (request: Request, basePath: string, skipTrailingSlashes: boolean) => boolean;

/** What the Auth DO asks both tables with, read once from Better Auth's context. */
export interface RouteTable {
  routes: AuthRoutes;
  pattern: ReturnType<typeof authRoutePatterns>;
  basePath: string;
  skipTrailingSlashes: boolean;
}

/**
 * The base path Better Auth's router strips: `new URL(ctx.baseURL).pathname` (`router()` in `api/index.mjs`). Without a
 * configured base URL, the handler derives it from the request with `options.basePath || "/api/auth"` (`auth/base.mjs`):
 * `||`, so an empty `basePath` is the default there.
 */
export function routerBasePath(baseURL: string | undefined, basePath: string | undefined): string {
  return baseURL ? new URL(baseURL).pathname : authBasePath(basePath);
}

/** The endpoints the router serves, from `auth.api` (Better Auth copies each endpoint's `path` and `options` onto it: `toAuthEndpoints`). */
function* served(api: Record<string, unknown>): Generator<{ path: string; methods: unknown[] }> {
  for (const value of Object.values(api)) {
    const endpoint = value as Endpoint | undefined;
    if (!endpoint?.options || typeof endpoint.path !== "string" || !endpoint.path) continue;
    if (endpoint.options.metadata?.SERVER_ONLY) continue;
    yield { path: endpoint.path, methods: Array.isArray(endpoint.options.method) ? endpoint.options.method : [endpoint.options.method] };
  }
}

/**
 * The pattern (`/callback/:id`) of the route with parameters that serves a path below the base path, whatever the method
 * (the rate limiter's key has none); undefined for a path that an endpoint names as it is, or that none serves.
 */
export function authRoutePatterns(api: Record<string, unknown>): (path: string) => string | undefined {
  const router = createRouter<{ path: string }>();
  for (const { path } of served(api)) addRoute(router, "", path, { path });
  return (path) => {
    const pattern = findRoute(router, "", path)?.data?.path;
    return pattern === path ? undefined : pattern;
  };
}

/** From `auth.api`. */
export function authRoutes(api: Record<string, unknown>): AuthRoutes {
  const router = createRouter<{ path: string }>();
  for (const { path, methods } of served(api)) for (const method of methods) addRoute(router, method as string, path, { path });
  return (request, basePath, skipTrailingSlashes) => {
    let pathname: string;
    try {
      pathname = new URL(request.url).pathname;
    } catch {
      // Unparseable: the router throws on it too (a 500, never a 404). Counted: a limiter that a malformed URL skipped
      // would be a way around it, and an unknown answer is always "limited".
      return true;
    }
    const base = basePath && basePath !== "/" ? basePath.replace(/\/+$/, "") : "";
    let path = pathname;
    if (base) {
      if (!pathname.startsWith(`${base}/`)) return false;
      path = pathname.slice(base.length);
    }
    if (path.length === 0 || /\/{2,}/.test(path)) return false;
    const route = findRoute(router, request.method, path);
    if (path.endsWith("/") !== route?.data?.path?.endsWith("/") && !skipTrailingSlashes) return false;
    return !!route?.data;
  };
}
