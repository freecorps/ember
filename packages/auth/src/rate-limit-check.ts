/**
 * Early rate-limit check run inside the Auth DO before Worker-side password hashing (#288).
 *
 * Ports Better Auth 1.7's `resolveRateLimitConfig` and `onRequestRateLimit` over the DO's already-initialized
 * `auth.$context` (`getIP`, `createRateLimitKey` and `normalizePathname` come straight from `@better-auth/core`), so
 * refused password requests return Better Auth's exact 429 without rebuilding Better Auth's router or running scrypt.
 * When `storage` is `"memory"` (whose `Map` is private to Better Auth's module) and no `customStorage` is set, returns
 * `"memory"` so the DO delegates to Better Auth's own handler with `rateLimitProbe` instead.
 */
import type { BetterAuthOptions } from "better-auth";
import { createRateLimitKey, getIP } from "@better-auth/core/utils/ip";
import { normalizePathname } from "@better-auth/core/utils/url";
import type { SerializedResponse } from "./password.ts";
import { routerBasePath } from "./routes.ts";
import type { ConsumeAnswer, RateLimitRule } from "./shards/rate-limit.ts";

export const NO_TRUSTED_IP_KEY = "no-trusted-ip";

export interface SpecialRateLimitRule {
  pathMatcher: (path: string) => boolean;
  window: number;
  max: number;
}

/** Better Auth 1.7's `getDefaultSpecialRules()`. Tested for parity in `test/node/rate-limit-check.test.ts`. */
export const DEFAULT_SPECIAL_RULES: readonly SpecialRateLimitRule[] = [
  {
    pathMatcher: (path) =>
      path.startsWith("/sign-in") ||
      path.startsWith("/sign-up") ||
      path.startsWith("/change-password") ||
      path.startsWith("/change-email"),
    window: 10,
    max: 3,
  },
  {
    pathMatcher: (path) =>
      path === "/request-password-reset" ||
      path === "/send-verification-email" ||
      path.startsWith("/forget-password") ||
      path === "/email-otp/send-verification-otp" ||
      path === "/email-otp/request-password-reset",
    window: 60,
    max: 3,
  },
];

const REGEXP_SPECIAL = new Set(["-", "^", "$", "+", ".", "(", ")", "|", "[", "]", "{", "}", "*", "?", "\\"]);
const escapeRegExpChar = (char: string) => (REGEXP_SPECIAL.has(char) ? `\\${char}` : char);

const wildcardCache = new Map<string, RegExp>();

/**
 * Better Auth's `wildcardMatch(pattern)(sample)` with separator `"/"` (exact port of `better-auth/dist/utils/wildcard.mjs`),
 * compiled once per pattern.
 */
export function wildcardMatch(pattern: string, sample: string): boolean {
  let re = wildcardCache.get(pattern);
  if (!re) {
    const separatorMatcher = "[/\\\\]";
    const wildcard = "[^/\\\\]";
    const requiredSeparator = `${separatorMatcher}+?`;
    const optionalSeparator = `${separatorMatcher}*?`;
    const segments = pattern.split("/");
    let result = "";
    for (let s = 0; s < segments.length; s++) {
      const segment = segments[s]!;
      const nextSegment = segments[s + 1];
      let currentSeparator = "";
      if (!segment && s > 0) continue;
      if (s === segments.length - 1) currentSeparator = optionalSeparator;
      else if (nextSegment !== "**") currentSeparator = requiredSeparator;
      if (segment === "**") {
        if (currentSeparator) {
          result += s === 0 ? "" : currentSeparator;
          result += `(?:${wildcard}*?${currentSeparator})*?`;
        }
        continue;
      }
      for (let c = 0; c < segment.length; c++) {
        const char = segment[c]!;
        if (char === "\\") {
          if (c < segment.length - 1) {
            result += escapeRegExpChar(segment[c + 1]!);
            c++;
          }
        } else if (char === "?") result += wildcard;
        else if (char === "*") result += `${wildcard}*?`;
        else result += escapeRegExpChar(char);
      }
      result += currentSeparator;
    }
    re = new RegExp(`^${result}$`);
    if (wildcardCache.size >= 512) wildcardCache.clear();
    wildcardCache.set(pattern, re);
  }
  return re.test(sample);
}

/** The key of `customRules` that Better Auth applies to `path`: the first that matches it, a glob or the path itself. */
const customRuleOf = (rules: Record<string, unknown>, path: string): string | undefined =>
  Object.keys(rules).find((p) => (p.includes("*") ? wildcardMatch(p, path) : p === path));

/**
 * The routes with one bucket for all values of their parameter (Better Auth 1.7.28): the value is a guess at a secret, or a
 * provider's name, which anyone can make up to have the route answer without a limit. Only browsers call them, each with one
 * value or two. A route that one address calls for many users (SCIM, `/scim/v2/Users/:userId`) is not here, nor what
 * is not known: an endpoint of the app's own or of another plugin.
 */
const ONE_BUCKET = new Set([
  "/reset-password/:token",
  "/callback/:id",
  "/callback/:id/oauth-proxy",
  "/sso/callback/:providerId",
  "/sso/saml2/sp/acs/:providerId",
  "/sso/saml2/sp/slo/:providerId",
  "/sso/saml2/logout/:providerId",
]);

/**
 * The bucket of a request (#291). Better Auth's key is `<ip>|<path>`, the path as it came: on a route with path parameters
 * each value has a bucket of its own, which writes a row and is never full. For `ONE_BUCKET` it is the route's pattern and
 * the rule that counts (`<ip>|/callback/:id 100/10s`): values under different rules (a function of the app's, a plugin's
 * `pathMatcher`) share no count. The app's rules match the path as ever: one that names a single path (`/callback/github`)
 * keeps that path's own bucket, and what a glob of the app's matches is counted apart from the rest of the route.
 */
export async function patternKey(key: string, rule: RateLimitRule, patternOf: (path: string) => Promise<string | undefined>, customRules: Record<string, unknown> | undefined): Promise<string> {
  const at = key.indexOf("|");
  const path = key.slice(at + 1);
  const pattern = await patternOf(path);
  if (pattern === undefined || !ONE_BUCKET.has(pattern)) return key;
  const name = customRuleOf(customRules ?? {}, path);
  if (name !== undefined && !name.includes("*")) return key;
  return `${key.slice(0, at)}|${pattern}${name === undefined ? "" : ` ${name}`} ${rule.max}/${rule.window}s`;
}

type CustomRuleEntry =
  | false
  | RateLimitRule
  | ((request: Request, current: RateLimitRule) => RateLimitRule | false | Promise<RateLimitRule | false>);

/** Subset of Better Auth's `$context` read by `earlyRateLimitCheck`. */
export interface EarlyRateLimitContext {
  baseURL?: string;
  options: BetterAuthOptions;
  rateLimit: {
    enabled: boolean;
    window: number;
    max: number;
    storage?: string;
    customRules?: Record<string, CustomRuleEntry>;
  };
  logger: { warn(message: string): void };
}

/** Better Auth's exact 429 response (`rateLimitResponse` in `better-auth/dist/api/rate-limiter/index.mjs`). */
export function serializedRateLimitResponse(retryAfter: number): SerializedResponse {
  return {
    status: 429,
    statusText: "Too Many Requests",
    headers: [
      ["content-type", "application/json"],
      ["x-retry-after", retryAfter.toString()],
    ],
    body: JSON.stringify({ message: "Too many requests. Please try again later." }),
  };
}

let ipWarningLogged = false;

/**
 * Evaluates Better Auth's rate-limit config and consumes one slot from the configured storage.
 * - `null`: allowed (consumed once, or exempt / disabled / unroutable).
 * - `SerializedResponse`: refused (429 from the limiter, or 404 from `disabledPaths`).
 * - `"memory"`: `storage: "memory"` without `customStorage`; caller should run Better Auth's own handler with `rateLimitProbe`.
 */
export async function earlyRateLimitCheck(
  req: Request,
  ctx: EarlyRateLimitContext,
  databaseConsume: (key: string, rule: RateLimitRule) => Promise<ConsumeAnswer>,
): Promise<SerializedResponse | null | "memory"> {
  if (!ctx.rateLimit.enabled) return null;
  const basePath = routerBasePath(ctx.baseURL, ctx.options.basePath);
  const path = normalizePathname(req.url, basePath);
  const disabledPaths: unknown = ctx.options.disabledPaths;
  if (Array.isArray(disabledPaths) ? disabledPaths.includes(path) : typeof disabledPaths === "string" && disabledPaths.includes(path)) {
    return { status: 404, statusText: "Not Found", headers: [], body: "Not Found" };
  }
  const customStorage = ctx.options.rateLimit?.customStorage as { consume(key: string, rule: RateLimitRule): Promise<ConsumeAnswer> } | undefined;
  if (!customStorage && ctx.rateLimit.storage === "memory") return "memory";

  let currentWindow = ctx.rateLimit.window;
  let currentMax = ctx.rateLimit.max;
  const ip = getIP(req, ctx.options);
  if (!ip && ctx.options.advanced?.ipAddress?.disableIpTracking) return null;
  if (!ip && !ipWarningLogged) {
    ctx.logger.warn(
      "Rate limiting could not determine a client IP and is falling back to a single shared per-path bucket. Ensure your runtime forwards a trusted client IP header, then set `advanced.ipAddress.ipAddressHeaders` or `advanced.ipAddress.trustedProxies` so the address can be resolved.",
    );
    ipWarningLogged = true;
  }
  const key = createRateLimitKey(ip ?? NO_TRUSTED_IP_KEY, path);
  const specialRule = DEFAULT_SPECIAL_RULES.find((rule) => rule.pathMatcher(path));
  if (specialRule) {
    currentWindow = specialRule.window;
    currentMax = specialRule.max;
  }
  for (const plugin of ctx.options.plugins ?? []) {
    if (plugin.rateLimit) {
      const matched = plugin.rateLimit.find((rule) => rule.pathMatcher(path));
      if (matched) {
        currentWindow = matched.window;
        currentMax = matched.max;
        break;
      }
    }
  }
  if (ctx.rateLimit.customRules) {
    const matchedKey = customRuleOf(ctx.rateLimit.customRules, path);
    if (matchedKey) {
      const customRule = ctx.rateLimit.customRules[matchedKey];
      const resolved = typeof customRule === "function" ? await customRule(req, { window: currentWindow, max: currentMax }) : customRule;
      if (resolved) {
        currentWindow = resolved.window;
        currentMax = resolved.max;
      }
      if (resolved === false) return null;
    }
  }

  const rule: RateLimitRule = { window: currentWindow, max: currentMax };
  let answer: ConsumeAnswer;
  if (customStorage) {
    answer = await customStorage.consume(key, rule);
  } else if (ctx.rateLimit.storage === "secondary-storage") {
    const inc = (ctx.options.secondaryStorage as { increment?: (k: string, ttl: number) => Promise<number> } | undefined)?.increment;
    if (!inc) throw new Error("Secondary-storage rate limiting requires SecondaryStorage.increment.");
    const ttl = rule.window ?? ctx.options.rateLimit?.window ?? 10;
    answer = (await inc(key, ttl)) <= rule.max ? { allowed: true, retryAfter: null } : { allowed: false, retryAfter: rule.window };
  } else {
    answer = await databaseConsume(key, rule);
  }
  if (!answer.allowed) return serializedRateLimitResponse(answer.retryAfter ?? currentWindow);
  return null;
}
