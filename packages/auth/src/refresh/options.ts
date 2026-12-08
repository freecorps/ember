/**
 * `ember.refresh` (docs/design/auth-refresh.md §2.6, §11 row 1): its types, the `AuthDuration` parser, and the one check
 * `defineAuth`, the static settings and the Auth DO all apply, so a value one of them accepts the others read the same
 * way. Plain data, no Better Auth: `defineAuth` and the Worker load it.
 */

/** A string Better Auth's own duration parser reads (`"10s"`, `"24h"`), or a number of **seconds**. */
export type AuthDuration = string | number;

/** `ember.refresh` (§11 row 1). */
export type RefreshSettings = {
  /** `"worker"`: the Worker renews `/token` from a grant when the feed says nothing changed (§2). `"do"`: today. */
  mode: "do" | "worker";
  /** A: how old the Worker's view of the feed may be (and so how late a revocation may reach it). Default `"10s"`, 2–60 s. */
  feedMaxAge?: AuthDuration;
  /** How long a grant renews without the DO before it reconfirms there. Default `"24h"`. */
  reconfirmAfter?: AuthDuration;
  /** How long the feed keeps its rows exact. Default `"1h"`. */
  feedRetention?: AuthDuration;
  /** Bump when a `claims` change must reach tokens before `reconfirmAfter` (D-b10). Default 0. */
  claimsVersion?: number;
  /** The window a `claimsVersion` bump spreads its renewals over, or `"auto"` (live sessions / 150 per s). Default `"auto"`. */
  claimsRollout?: AuthDuration | "auto";
  /** Columns no claim reads and the app writes often: writing them invalidates no grant (§2.6). */
  ignoreColumns?: { user?: string[]; session?: string[] };
};

// Better Auth's `utils/time.mjs`, constant for constant: the result is `Math.round(n * unitMs / 1000)`, and rounding
// the same float product is what keeps `exp - iat` equal to the DO's for every fractional TTL ("2.175m": 130 s).
const SEC = 1e3;
const MIN = SEC * 60;
const HOUR = MIN * 60;
const DAY = HOUR * 24;
const WEEK = DAY * 7;
const MONTH = DAY * 30;
const YEAR = DAY * 365.25;
const DURATION_RE = /^(\+|-)? ?(\d+|\d+\.\d+) ?(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mo|years?|yrs?|y)(?: (ago|from now))?$/i;
const UNIT_MS: Record<string, number> = {
  years: YEAR, year: YEAR, yrs: YEAR, yr: YEAR, y: YEAR,
  months: MONTH, month: MONTH, mo: MONTH,
  weeks: WEEK, week: WEEK, w: WEEK,
  days: DAY, day: DAY, d: DAY,
  hours: HOUR, hour: HOUR, hrs: HOUR, hr: HOUR, h: HOUR,
  minutes: MIN, minute: MIN, mins: MIN, min: MIN, m: MIN,
  seconds: SEC, second: SEC, secs: SEC, sec: SEC, s: SEC,
};

/**
 * `ember.jwtTtl` in seconds, as Better Auth's jwt plugin reads a string `expirationTime` (`exp = iat + sec(ttl)`,
 * `better-auth/dist/utils/time.mjs`), without loading Better Auth. Default `"5m"`. Null when the Worker cannot mint
 * with it: a number, which Better Auth reads as an absolute `exp` (§2.6), or a string it would refuse.
 */
export function jwtTtlSeconds(ttl: unknown): number | null {
  if (ttl === undefined) return 300;
  if (typeof ttl !== "string") return null;
  const m = DURATION_RE.exec(ttl);
  if (!m || (m[4] && m[1])) return null;
  const unit = UNIT_MS[m[3]!.toLowerCase()];
  if (unit === undefined) return null;
  const ms = parseFloat(m[2]!) * unit;
  return Math.round((m[1] === "-" || m[4] === "ago" ? -ms : ms) / 1000);
}

/**
 * An `AuthDuration` (`ember.refresh`, docs/design/auth-refresh.md §2.6) in milliseconds: a string Better Auth's own
 * parser reads (`"10s"`, `"24h"`; no sign, no "ago"), or a number of **seconds**, Better Auth's unit for
 * `expiresIn`/`updateAge`. Null for anything else, a negative or non-finite value included. Not rounded: the caller
 * decides what a fraction of a millisecond means.
 */
export function authDurationMs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v * 1000 : null;
  if (typeof v !== "string") return null;
  const m = DURATION_RE.exec(v);
  if (!m || m[1] || m[4]) return null;
  const unit = UNIT_MS[m[3]!.toLowerCase()];
  return unit === undefined ? null : parseFloat(m[2]!) * unit;
}

/** `ember.refresh`'s defaults (§11 row 1). */
export const REFRESH_DEFAULTS = { feedMaxAge: "10s", reconfirmAfter: "24h", feedRetention: "1h" } as const;
/** `feedMaxAge` (A) bounds (§3.5). */
export const FEED_MAX_AGE_MS = { min: 2_000, max: 60_000 } as const;


/** `ember.refresh`, checked, with its defaults, in milliseconds. */
export interface RefreshOptions {
  mode: "do" | "worker";
  feedMaxAgeMs: number;
  reconfirmAfterMs: number;
  feedRetentionMs: number;
  /** As the pages carry it (`cv`). */
  claimsVersion: string;
  claimsRollout: number | "auto";
  ignoreColumns: { user?: string[]; session?: string[] };
}

/**
 * `ember.refresh` checked (§2.6), or null when absent; throws with `who` for anything else, so a typo never turns the
 * mode off or stretches a bound. Durations are whole milliseconds (`claimsRollout` an integer number of them, b5-1).
 * `ignoreColumns` is checked for shape here and against the tables by `ember codegen` and the DO (`feedDDL`).
 */
export function refreshOptionsOf(ember: { refresh?: unknown; jwtTtl?: unknown } | undefined, who: string): RefreshOptions | null {
  const r = ember?.refresh;
  if (r === undefined) return null;
  const bad = (what: string): never => {
    throw new Error(`${who}: ember.refresh${what}`);
  };
  if (typeof r !== "object" || r === null || Array.isArray(r)) bad(' must be an object, like { mode: "worker" }');
  const o = r as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!REFRESH_KEYS.has(k)) bad(` has no option ${JSON.stringify(k)}`);
  if (o.mode !== "do" && o.mode !== "worker") bad('.mode must be "do" or "worker"');
  const ms = (k: string, dflt: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = authDurationMs(o[k] ?? dflt);
    // A whole number of milliseconds up to float error: 1.001 s is 1,001 ms, though 1.001 × 1000 is 1000.9999999999999.
    const v = raw !== null && Math.abs(raw - Math.round(raw)) < 1e-6 ? Math.round(raw) : raw;
    if (v === null || !Number.isSafeInteger(v) || v < min || v > max) {
      bad(`.${k} must be a duration (a string like "10s" or a number of seconds) of whole milliseconds${max < Number.MAX_SAFE_INTEGER ? ` from ${min / 1000} to ${max / 1000} s` : min > 0 ? ", above 0" : ""}`);
    }
    return v!;
  };
  const feedMaxAgeMs = ms("feedMaxAge", REFRESH_DEFAULTS.feedMaxAge, FEED_MAX_AGE_MS.min, FEED_MAX_AGE_MS.max);
  const reconfirmAfterMs = ms("reconfirmAfter", REFRESH_DEFAULTS.reconfirmAfter, 1);
  const feedRetentionMs = ms("feedRetention", REFRESH_DEFAULTS.feedRetention, 1);
  const claimsRollout = o.claimsRollout === undefined || o.claimsRollout === "auto" ? "auto" : ms("claimsRollout", "0s", 0);
  const cv = o.claimsVersion ?? 0;
  if (typeof cv !== "number" || !Number.isSafeInteger(cv) || cv < 0) bad(".claimsVersion must be a whole number from 0 (bump it when a claims change must reach tokens sooner)");
  const ignoreColumns: RefreshOptions["ignoreColumns"] = {};
  const ig = o.ignoreColumns;
  if (ig !== undefined) {
    if (typeof ig !== "object" || ig === null || Array.isArray(ig)) bad('.ignoreColumns must be an object, like { user: ["lastSeenAt"] }');
    for (const [t, cols] of Object.entries(ig as object)) {
      if (t !== "user" && t !== "session") bad(`.ignoreColumns has no table ${JSON.stringify(t)} (only user and session)`);
      if (!Array.isArray(cols) || !cols.every((c) => typeof c === "string" && c.length > 0)) bad(`.ignoreColumns.${t} must be an array of column names`);
      ignoreColumns[t as "user" | "session"] = [...(cols as string[])];
    }
  }
  if (o.mode === "worker") {
    // A number is an absolute `exp` to Better Auth (§2.6); a Worker token is born up to A + S + 1 s old (§5).
    const ttl = jwtTtlSeconds(ember?.jwtTtl);
    if (ttl === null) bad(' mode "worker" needs ember.jwtTtl as a string duration, like "5m" (Better Auth reads a number as an absolute expiry)');
    if (ttl! * 1000 < 4 * (feedMaxAgeMs + 2_000)) bad(` mode "worker" needs ember.jwtTtl of at least 4 × (feedMaxAge + 2 s), ${(4 * (feedMaxAgeMs + 2_000)) / 1000} s`);
  }
  return { mode: o.mode as "do" | "worker", feedMaxAgeMs, reconfirmAfterMs, feedRetentionMs, claimsVersion: String(cv), claimsRollout, ignoreColumns };
}

/**
 * The claims version the pages carry (`cv`, D-b10) with `session.cookieCache.version` folded in (b7): a string other
 * than Better Auth's default `"1"` makes `cv` `<claimsVersion>:<version>`, so changing it sends every grant to the DO
 * within the rollout, whose answers re-create `session_data` under the new version. The default, and a function (the
 * Worker never re-issues then), leave `cv` as it was, so turning b7 on is no rollout. Any other value (a number) is
 * refused: Better Auth would read it as `"1"` (`typeof version === "string"` or a function, else the default), so an
 * app that changes it would see no rollout and no new `session_data` (`defineAuth` calls this in mode `"worker"`).
 */
export function claimsVersionOf(claimsVersion: string, config: unknown, who = "auth"): string {
  const v = (config as { session?: { cookieCache?: { version?: unknown } } } | null)?.session?.cookieCache?.version;
  if (v !== undefined && typeof v !== "string" && typeof v !== "function") {
    throw new Error(`${who}: session.cookieCache.version must be a string or a function (Better Auth reads anything else as "1"), got ${typeof v}`);
  }
  return typeof v === "string" && v !== "1" ? `${claimsVersion}:${v}` : claimsVersion;
}

/**
 * Better Auth's `disabledPaths` of a config (#358): the string entries of the array, as its router reads them (`onRequest`
 * in better-auth `api/index.mjs`: `disabledPaths.includes(normalizedPath)`, so an entry that is no string matches
 * nothing). Anything else (absent, not an array) is none.
 */
export function disabledPathsOf(config: unknown): string[] {
  const d = (config as { disabledPaths?: unknown } | null | undefined)?.disabledPaths;
  return Array.isArray(d) ? d.filter((p): p is string => typeof p === "string") : [];
}

/**
 * The path Better Auth's router compares with `disabledPaths` (`normalizePathname` of `@better-auth/core/utils/url`,
 * from a pathname): trailing slashes dropped, then the base path stripped (the base path itself is `"/"`); a path
 * outside the base path stays whole. Entries are compared verbatim, never normalized: `"/token"` disables
 * `<basePath>/token` and `<basePath>/token/`, while `"/token/"`, `"<basePath>/token"` or `"/Token"` disable nothing
 * a request there reaches.
 */
export function betterAuthPath(pathname: string, basePath: string): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  const base = basePath.replace(/\/+$/, "");
  if (base === "") return path;
  if (path === base) return "/";
  if (path.startsWith(base + "/")) return path.slice(base.length).replace(/\/+$/, "") || "/";
  return path;
}

/** Whether Better Auth answers its own 404 for a request to `pathname` (`disabledPaths`, #358). */
export function disabledByBetterAuth(disabledPaths: readonly string[] | undefined, pathname: string, basePath: string): boolean {
  return disabledPaths !== undefined && disabledPaths.length > 0 && disabledPaths.includes(betterAuthPath(pathname, basePath));
}

/**
 * Why `ember.refresh` mode `"worker"` is off under this config (#358), or null: Better Auth's `disabledPaths` lists
 * `/token`, which Better Auth then answers with its own 404. The Worker would otherwise renew `/token` from a grant
 * without reaching Better Auth's router, so the mode is off on both sides: the Worker builds no refresh path, the Auth
 * DO serves no feed and issues no grant, and every request goes to Better Auth.
 */
export function workerRefreshOffReason(config: unknown): string | null {
  return disabledPathsOf(config).includes("/token") ? 'Better Auth\'s disabledPaths lists "/token", so Better Auth answers it 404 and the Worker must not renew it' : null;
}

const REFRESH_KEYS = new Set(["mode", "feedMaxAge", "reconfirmAfter", "feedRetention", "claimsVersion", "claimsRollout", "ignoreColumns"]);
