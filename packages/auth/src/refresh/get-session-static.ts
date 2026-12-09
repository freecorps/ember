/**
 * Whether the Worker may answer `/get-session` for an app (docs/design/get-session-worker.md §1.5, G5, G8; #217 Q12),
 * decided at build from the config, as `settings.ts` reads the api-key headers: plain data in the static settings, no
 * Better Auth. The path is off, and every `/get-session` one plain Auth DO call as before, when the config can change
 * the answer in a way the Worker cannot reproduce. Plugin surfaces that run on every path are probed, except the
 * audited ones, which are inert on a non-sliding `GET /get-session` or reproduced by the Worker (§1.5's table).
 */
import { disabledPathsOf } from "./options.ts";

/** `AuthRefreshStaticSettings.getSession`: on or off, why it is off, and the app hooks an opt-in skips (G8). */
export type GetSessionStatic = { on: boolean; why?: string; hooks?: string[] };

const ROUTE = "/get-session";

/**
 * §1.5's audited plugins: by id, the surfaces that need no probe (captcha's `onRequest` is resolved from its options).
 * The id is trusted: another plugin that reuses one of these ids skips the probe on those surfaces, as Better Auth
 * itself treats a plugin id as its identity (`hasPlugin`, `getPlugin`). A plugin's own `/get-session` endpoint is
 * refused whatever its id. (Review A of #364, n1; get-session-worker.md, Q12 as built.)
 */
const AUDITED: Record<string, { before?: true; after?: true; onRequest?: true | "endpoints" }> = {
  jwt: { after: true },
  bearer: { before: true, after: true },
  "multi-session": { after: true },
  "one-time-token": { after: true },
  "last-login-method": { after: true },
  "api-key": { before: true },
  expo: { onRequest: true },
  captcha: { onRequest: "endpoints" },
};

/** Better Auth's default captcha endpoints (`plugins/captcha/constants.mjs`). */
const CAPTCHA_DEFAULT_ENDPOINTS = ["/sign-up/email", "/sign-in/email", "/request-password-reset"];

/**
 * Better Auth's `wildcardMatch(pattern)(path)` (`utils/wildcard.mjs`, separator `/`), the matcher of `customRules` keys
 * and captcha endpoints: `*` and `?` stay within a segment, `**` spans segments, `\` escapes. A differential test holds
 * it equal to Better Auth's.
 */
export function wildcardMatches(pattern: string, path: string): boolean {
  const esc = (c: string) => ("-^$+.()|[]{}*?\\".includes(c) ? `\\${c}` : c);
  const sep = "[/\\\\]";
  const wild = "[^/\\\\]";
  const segments = pattern.split("/");
  let re = "";
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s]!;
    if (!seg && s > 0) continue;
    const cur = s === segments.length - 1 ? `${sep}*?` : segments[s + 1] !== "**" ? `${sep}+?` : "";
    if (seg === "**") {
      if (cur) re += (s === 0 ? "" : cur) + `(?:${wild}*?${cur})*?`;
      continue;
    }
    for (let c = 0; c < seg.length; c++) {
      const ch = seg[c]!;
      if (ch === "\\") {
        if (c < seg.length - 1) re += esc(seg[++c]!);
      } else re += ch === "?" ? wild : ch === "*" ? `${wild}*?` : esc(ch);
    }
    re += cur;
  }
  return new RegExp(`^${re}$`).test(path);
}

/** A router middleware path (rou3: `**` the rest, `*` or `:name` one segment) that can match `/get-session`. */
function middlewareMatches(path: unknown): boolean {
  if (typeof path !== "string") return true;
  const m = (p: string[], t: string[]): boolean => {
    const [h, ...rest] = p;
    if (h === undefined) return t.length === 0;
    if (h.startsWith("**")) return true;
    return t.length > 0 && (h === "*" || h.startsWith(":") || h === t[0]) && m(rest, t.slice(1));
  };
  return m(path.split("/").filter(Boolean), ["get-session"]);
}

/**
 * Whether a hook's matcher accepts `{ path: "/get-session", method: "GET" }`. Anything else it reads, a throw, or a
 * matcher that is not a function counts as accepting: the probe cannot tell what it does there.
 */
function hookMatches(matcher: unknown): boolean {
  if (typeof matcher !== "function") return true;
  let unknown = false;
  const ctx = new Proxy({}, { get: (_t, k) => (k === "path" ? ROUTE : k === "method" ? "GET" : ((unknown = true), undefined)) });
  try {
    return !!(matcher as (c: unknown) => unknown)(ctx) || unknown;
  } catch {
    return true;
  }
}

type Plugin = {
  id?: unknown;
  endpoints?: Record<string, { path?: unknown } | undefined>;
  hooks?: { before?: Array<{ matcher?: unknown }>; after?: Array<{ matcher?: unknown }> };
  middlewares?: Array<{ path?: unknown }>;
  onRequest?: unknown;
  onResponse?: unknown;
  options?: { endpoints?: unknown };
};

/** Why a plugin turns the path off, or null. */
function pluginOff(p: Plugin): string | null {
  const id = typeof p?.id === "string" ? p.id : "(no id)";
  const audited = AUDITED[id] ?? {};
  for (const [key, e] of Object.entries(p?.endpoints ?? {})) {
    if (key === "getSession" || e?.path === ROUTE) return `plugin "${id}" has its own /get-session endpoint`;
  }
  for (const when of ["before", "after"] as const) {
    if (audited[when]) continue;
    if ((p?.hooks?.[when] ?? []).some((h) => hookMatches(h?.matcher))) return `plugin "${id}" has a ${when} hook that runs on /get-session`;
  }
  if ((p?.middlewares ?? []).some((m) => middlewareMatches(m?.path))) return `plugin "${id}" has a router middleware on /get-session`;
  if (p?.onRequest !== undefined) {
    if (audited.onRequest === "endpoints") {
      const list = p.options?.endpoints;
      const endpoints = Array.isArray(list) && list.length ? list : CAPTCHA_DEFAULT_ENDPOINTS;
      if (endpoints.some((e) => typeof e !== "string" || (e.includes("*") ? wildcardMatches(e, ROUTE) : e === ROUTE))) return `plugin "${id}" checks a captcha on /get-session`;
    } else if (!audited.onRequest) return `plugin "${id}" has an onRequest hook, which runs on every path`;
  }
  if (p?.onResponse !== undefined) return `plugin "${id}" has an onResponse hook, which runs on every path`;
  return null;
}

/**
 * Whether Better Auth's rate limiter applies to `/get-session` (§1.5, D-67): enabled (a deployed app's default), and the
 * first `customRules` key that matches is the app's and is anything but `false` (a function counts as applying). With
 * no app key matching, Ember's own `"/get-session": false` (`RATE_LIMIT_EXEMPT_PATHS`) does.
 */
function limited(rateLimit: unknown): string | null {
  const r = rateLimit as { enabled?: unknown; customRules?: unknown } | undefined;
  if (r?.enabled === false || typeof r?.customRules !== "object" || r.customRules === null) return null;
  const key = Object.keys(r.customRules).find((p) => (p.includes("*") ? wildcardMatches(p, ROUTE) : p === ROUTE));
  if (key === undefined || (r.customRules as Record<string, unknown>)[key] === false) return null;
  return `rateLimit.customRules[${JSON.stringify(key)}] applies Better Auth's rate limiter to /get-session`;
}

/**
 * Why Better Auth's `disabledPaths` turns `/get-session` off (#358's rule for `/token`, per route), or null. Better Auth
 * runs `(disabledPaths || []).includes(path)`: an array lists `"/get-session"` verbatim, and anything else that is set
 * (a string, through an untyped value) matches by substring, which Ember does not reproduce: off. The static probe
 * reads the config; the Auth DO reads Better Auth's resolved options at boot (a plugin's `init` can add to them).
 */
export function getSessionDisabledReason(disabledPaths: unknown): string | null {
  if (disabledPaths === undefined || disabledPaths === null) return null;
  if (!Array.isArray(disabledPaths)) return "Better Auth's disabledPaths is not an array (Better Auth then matches paths by substring)";
  return disabledPathsOf({ disabledPaths }).includes(ROUTE) ? 'Better Auth\'s disabledPaths lists "/get-session" (Better Auth answers it 404)' : null;
}

/**
 * `getSession` of the static settings, for a config whose `ember.refresh.mode` is `"worker"` (G5, G8, §1.5): the first
 * reason found turns it off. `getSession: true` keeps it on with app hooks and names them in `hooks`.
 */
export function getSessionStaticOf(config: {
  disabledPaths?: unknown;
  plugins?: readonly unknown[] | undefined;
  hooks?: unknown;
  session?: unknown;
  account?: unknown;
  rateLimit?: unknown;
  ember?: { refresh?: unknown } | undefined;
}): GetSessionStatic {
  const off = (why: string): GetSessionStatic => ({ on: false, why });
  const opt = (config.ember?.refresh as { getSession?: unknown } | undefined)?.getSession;
  if (opt === false) return off("ember.refresh.getSession is false");
  const disabled = getSessionDisabledReason(config.disabledPaths);
  if (disabled) return off(disabled);
  for (const p of (config.plugins ?? []) as Plugin[]) {
    const why = pluginOff(p);
    if (why) return off(why);
  }
  const session = config.session as { deferSessionRefresh?: unknown; cookieCache?: { enabled?: unknown; version?: unknown } } | undefined;
  if (session?.deferSessionRefresh) return off("session.deferSessionRefresh moves slides to POST /get-session");
  if ((config.account as { storeAccountCookie?: unknown } | undefined)?.storeAccountCookie) return off("account.storeAccountCookie: the answer re-sets account_data, which only the Auth DO can");
  // `!== false`, not Better Auth's `=== true`: this reads the config, and Ember turns the cache on when `enabled` is
  // absent (`resolveAuthOptions`: `enabled: cookieCache?.enabled ?? true`).
  if (session?.cookieCache?.enabled !== false && typeof session?.cookieCache?.version === "function") return off("session.cookieCache.version is a function (computed per session)");
  const limit = limited(config.rateLimit);
  if (limit) return off(limit);
  const h = config.hooks as { before?: unknown; after?: unknown } | undefined;
  const hooks = [h?.before ? "hooks.before" : null, h?.after ? "hooks.after" : null].filter((x): x is string => x !== null);
  if (hooks.length && opt !== true) return { on: false, why: `the app's ${hooks.join(" and ")} run on every path, so the Worker would skip them on /get-session: set ember.refresh.getSession: true if they need not run there`, hooks };
  return hooks.length ? { on: true, hooks } : { on: true };
}
