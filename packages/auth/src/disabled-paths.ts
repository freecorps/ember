/**
 * Better Auth's `disabledPaths` as the Worker and the Auth DO read them (#358): the one place for the rule, so the
 * Worker never answers a path Better Auth would answer 404 (`/token` renewed from a grant, `/jwks` from the verifier's
 * cache, the captcha and the password work, and from #217 Q12 `/get-session`). Plain data, no Better Auth: the Worker,
 * the lazy entry and the CLI load it.
 *
 * Better Auth's router (`onRequest` in better-auth `api/index.mjs`) answers 404 when
 * `(ctx.options.disabledPaths || []).includes(normalizePathname(url, basePath))`. Applied as is here:
 * - the request's path loses its trailing slashes and the base path (`betterAuthPath`);
 * - the entries are compared verbatim, never normalized: `"/token"` disables `<basePath>/token` and `<basePath>/token/`,
 *   while `"/token/"`, `"<basePath>/token"` or `"/Token"` disable nothing a request there reaches;
 * - a string instead of an array is read by `String.prototype.includes`, a substring test (`disabledPaths: "/token"`
 *   also disables `"/"`), and any other truthy value makes Better Auth throw on every request.
 */

/** `disabledPaths` as Better Auth's `.includes` reads it: an array (its string entries), a string, or none. */
export type DisabledPaths = readonly string[] | string;

/**
 * The `disabledPaths` value of a config or of Better Auth's resolved options (`ctx.options`), as Better Auth's router
 * reads it: an array (only its string entries can match a path), a string (substring test), `[]` for a falsy value
 * (`|| []`). Null: a truthy value that is neither, on which Better Auth's `.includes` throws (every request fails).
 */
export function disabledPathsOf(value: unknown): DisabledPaths | null {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter((p): p is string => typeof p === "string");
  if (typeof value === "string") return value;
  return null;
}

/**
 * The path Better Auth's router compares with `disabledPaths` (`normalizePathname` of `@better-auth/core/utils/url`,
 * from a pathname): trailing slashes dropped, then the base path stripped (the base path itself is `"/"`); a path
 * outside the base path stays whole. Case-sensitive, as Better Auth's.
 */
export function betterAuthPath(pathname: string, basePath: string): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  const base = basePath.replace(/\/+$/, "");
  if (base === "") return path;
  if (path === base) return "/";
  if (path.startsWith(base + "/")) return path.slice(base.length).replace(/\/+$/, "") || "/";
  return path;
}

/**
 * Whether the Worker must leave a request to `pathname` under `basePath` to Better Auth, given `disabledPaths`: Better
 * Auth answers it with its own 404, or (`null`: a value it cannot read, `disabledPathsOf`) fails every request, so
 * the Worker serves none itself.
 */
export function disabledByBetterAuth(disabledPaths: DisabledPaths | null | undefined, pathname: string, basePath: string): boolean {
  if (disabledPaths === null) return true;
  return disabledPaths !== undefined && disabledPaths.length > 0 && disabledPaths.includes(betterAuthPath(pathname, basePath));
}

/** What `isDisabledAuthPath` reads of the static settings (`AuthStaticSettings`). */
export interface DisabledPathSettings {
  basePath: string;
  /** Null: a `disabledPaths` Better Auth cannot read (every auth path goes to the DO). */
  disabledPaths?: DisabledPaths | null;
}

/** Whether `disabledPaths` leaves `path` to Better Auth (its 404, or its failure on an unreadable value): the Worker only forwards it to the DO. */
export function isDisabledAuthPath(path: string, s: DisabledPathSettings): boolean {
  return disabledByBetterAuth(s.disabledPaths, path, s.basePath);
}

/**
 * Why the Worker must not serve `route` itself (a route relative to the base path, without a trailing slash: `"/token"`,
 * `"/get-session"`), or null: Better Auth's `disabledPaths` (`value`: the config's, or the resolved options') disables
 * it, or is a value Ember cannot read as a list (a truthy non-array, non-string: Better Auth throws on it), in which
 * case the conservative answer is to serve nothing in the Worker. `#358`: with `/token`, `ember.refresh` mode
 * `"worker"` is off on both sides (no Worker refresh path, an Auth DO with no feed and no grant).
 */
export function workerRefreshOffReason(value: unknown, route: string): string | null {
  const d = disabledPathsOf(value);
  if (d === null) return `Better Auth's disabledPaths is a ${typeof value}, not an array of paths, so Ember cannot tell whether Better Auth serves ${route}`;
  if (!d.includes(route)) return null;
  return typeof d === "string"
    ? `Better Auth's disabledPaths is the string ${JSON.stringify(d)}, which Better Auth reads by substring, so it answers ${route} 404 and the Worker must not serve it`
    : `Better Auth's disabledPaths lists ${JSON.stringify(route)}, so Better Auth answers it 404 and the Worker must not serve it`;
}
