/**
 * Better Auth's rate limiter as `resolveAuthOptions` configures it (#285): on by default in a deployed app, off under
 * `ember dev` (`local`), the app's explicit `rateLimit.enabled` winning either way; stored in the Auth DO's SQLite;
 * `/get-session`, `/token` and `/ok` exempt unless the app names them; with `routable` (the Auth DO), requests no
 * endpoint serves skipped by every rule; keyed on Cloudflare's `cf-connecting-ip` unless the app names its own headers.
 * test/rate-limit.test.ts runs it in a real Auth DO.
 */
import type { BetterAuthOptions } from "better-auth";
import { describe, expect, it } from "vitest";
import { defineAuth } from "../../src/index.ts";
import { LOCAL_DEV_VAR, RATE_LIMIT_EXEMPT_PATHS, RATE_LIMIT_IP_HEADERS, resolveAuthOptions } from "../../src/options.ts";

type Rules = NonNullable<NonNullable<BetterAuthOptions["rateLimit"]>["customRules"]>;
const EXEMPT = { "/get-session": false, "/token": false, "/ok": false } as const;

const deployed = (c: Parameters<typeof defineAuth>[0]) => resolveAuthOptions(defineAuth(c), { project: "p" });
const local = (c: Parameters<typeof defineAuth>[0]) => resolveAuthOptions(defineAuth(c), { project: "p", local: true });
const current = { window: 10, max: 3 };
const req = (path: string, method = "POST") => new Request(`https://app.test/api/auth${path}`, { method });
/** What Better Auth does with a rule (`resolveRateLimitConfig`): a function is called, anything else used as is. */
const apply = async (rules: Rules, key: string, request: Request) => {
  const rule = rules[key];
  return typeof rule === "function" ? rule(request, current) : rule;
};

describe("resolveAuthOptions: rateLimit.enabled", () => {
  it("defaults to on in a deployed app (no `local`, or `local: false`), with database storage", () => {
    expect(deployed({}).rateLimit).toEqual({ enabled: true, storage: "database", customRules: EXEMPT });
    expect(resolveAuthOptions(defineAuth({}), { project: "p", local: false }).rateLimit).toEqual({ enabled: true, storage: "database", customRules: EXEMPT });
  });

  it("defaults to off under ember dev (`local: true`), storage unchanged", () => {
    expect(local({}).rateLimit).toEqual({ enabled: false, storage: "database", customRules: EXEMPT });
  });

  it("the dev signal is a var of its own, not EMBER_ENV (which `ember deploy --env local` sets too)", () => {
    expect(LOCAL_DEV_VAR).toBe("EMBER_LOCAL_DEV");
  });

  it("the app's explicit setting wins both ways", () => {
    expect(deployed({ rateLimit: { enabled: false } }).rateLimit).toMatchObject({ enabled: false, storage: "database" });
    expect(local({ rateLimit: { enabled: true } }).rateLimit).toMatchObject({ enabled: true, storage: "database" });
  });

  it("keeps the app's other rateLimit settings and its own storage", () => {
    expect(deployed({ rateLimit: { window: 30, max: 50 } }).rateLimit).toEqual({ enabled: true, window: 30, max: 50, storage: "database", customRules: EXEMPT });
    expect(deployed({ rateLimit: { storage: "memory" } }).rateLimit).toEqual({ enabled: true, storage: "memory", customRules: EXEMPT });
  });

  it("the function form (`defineAuth(env => ...)`) gets the same default", () => {
    const factory = defineAuth(() => ({ emailAndPassword: { enabled: true } }));
    expect(resolveAuthOptions(factory.factory({}), { project: "p" }).rateLimit).toEqual({ enabled: true, storage: "database", customRules: EXEMPT });
  });
});

describe("resolveAuthOptions: the default exemptions (customRules)", () => {
  it("/get-session, /token and /ok are not limited (session-bound or health)", () => {
    expect(RATE_LIMIT_EXEMPT_PATHS).toEqual(["/get-session", "/token", "/ok"]);
    expect(deployed({}).rateLimit?.customRules).toEqual(EXEMPT);
  });

  it("the app's own rule for one of them wins, and its rules come first (Better Auth uses the first key that matches)", () => {
    const own = { window: 60, max: 20 };
    const rules = deployed({ rateLimit: { customRules: { "/sign-in/*": { window: 60, max: 5 }, "/token": own } } }).rateLimit!.customRules!;
    expect(rules).toEqual({ "/sign-in/*": { window: 60, max: 5 }, "/token": own, "/get-session": false, "/ok": false });
    expect(Object.keys(rules)).toEqual(["/sign-in/*", "/token", "/get-session", "/ok"]);
  });
});

describe("resolveAuthOptions: requests no endpoint serves (`routable`, the Auth DO)", () => {
  const known = new Set(["POST /api/auth/sign-in/email", "GET /api/auth/token"]);
  const routable = (r: Request) => known.has(`${r.method} ${new URL(r.url).pathname}`);
  const withRoutes = (c: Parameters<typeof defineAuth>[0]) => resolveAuthOptions(defineAuth(c), { project: "p", routable }).rateLimit!.customRules!;

  it("a catch-all /** leaves a routable request's rule as is and skips the rest (false: no bucket, no row)", async () => {
    const rules = withRoutes({});
    expect(Object.keys(rules)).toEqual(["/get-session", "/token", "/ok", "/**"]);
    expect(await apply(rules, "/**", req("/sign-in/email"))).toEqual(current);
    expect(await apply(rules, "/**", req("/no-such-endpoint"))).toBe(false);
    // A CORS preflight is a method no endpoint takes.
    expect(await apply(rules, "/**", req("/sign-in/email", "OPTIONS"))).toBe(false);
    expect(rules["/token"]).toBe(false);
  });

  it("the app's rules skip unroutable requests too, and apply as written to the others", async () => {
    const fn = (_r: Request, c: { window: number; max: number }) => ({ window: c.window * 2, max: 1 });
    const rules = withRoutes({ rateLimit: { customRules: { "/sign-in/*": { window: 60, max: 5 }, "/x/*": fn, "/**": { window: 1, max: 1000 } } } });
    expect(Object.keys(rules)).toEqual(["/sign-in/*", "/x/*", "/**", "/get-session", "/token", "/ok"]);
    expect(await apply(rules, "/sign-in/*", req("/sign-in/email"))).toEqual({ window: 60, max: 5 });
    expect(await apply(rules, "/sign-in/*", req("/sign-in/nope"))).toBe(false);
    expect(await apply(rules, "/x/*", req("/sign-in/email"))).toEqual({ window: 20, max: 1 });
    expect(await apply(rules, "/**", req("/whatever"))).toBe(false);
    expect(await apply(rules, "/**", req("/token", "GET"))).toEqual({ window: 1, max: 1000 });
  });

  it("without `routable` (codegen, unit callers) no rule is wrapped", () => {
    const own = { window: 60, max: 5 };
    expect(deployed({ rateLimit: { customRules: { "/sign-in/*": own } } }).rateLimit!.customRules!["/sign-in/*"]).toBe(own);
  });
});

describe("resolveAuthOptions: the app's rule windows stay visible to Better Auth's prune", () => {
  type Plugin = { id: string; rateLimit?: { pathMatcher: (path: string) => boolean; window: number; max: number }[] };
  const windowsPlugin = (c: Parameters<typeof defineAuth>[0], routable = true) =>
    (resolveAuthOptions(defineAuth(c), { project: "p", ...(routable ? { routable: () => true } : {}) }).plugins as Plugin[]).filter(
      (p) => p.id === "ember-rate-limit-windows",
    );

  it("with `routable`, a plugin carries the longest window of the app's object rules under a rule that matches no path", () => {
    const fn = () => ({ window: 99_999, max: 1 });
    const [plugin, ...more] = windowsPlugin({ rateLimit: { customRules: { "/a": { window: 3600, max: 1 }, "/b/*": { window: 60, max: 5 }, "/c": false, "/d": fn } } });
    expect(more).toEqual([]);
    expect(plugin!.rateLimit).toHaveLength(1);
    const [rule] = plugin!.rateLimit!;
    expect(rule).toMatchObject({ window: 3600, max: 1 });
    for (const path of ["/a", "/b/x", "/sign-in/email", "/", ""]) expect(rule!.pathMatcher(path)).toBe(false);
  });

  it("no plugin without an app object rule, or without `routable` (Better Auth then sees the object rules itself)", () => {
    expect(windowsPlugin({})).toEqual([]);
    expect(windowsPlugin({ rateLimit: { customRules: { "/c": false, "/d": () => ({ window: 1, max: 1 }) } } })).toEqual([]);
    expect(windowsPlugin({ rateLimit: { customRules: { "/a": { window: 3600, max: 1 } } } }, false)).toEqual([]);
  });
});

describe("resolveAuthOptions: the client IP the limiter keys on", () => {
  it("is cf-connecting-ip by default (Better Auth's own default, x-forwarded-for, is client-chosen)", () => {
    expect(RATE_LIMIT_IP_HEADERS).toEqual(["cf-connecting-ip"]);
    expect(deployed({}).advanced).toEqual({ cookiePrefix: "p", ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } });
    expect(local({}).advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
  });

  it("keeps the app's other ipAddress and advanced settings next to the default header", () => {
    const o = deployed({ advanced: { useSecureCookies: true, ipAddress: { ipv6Subnet: 48, trustedProxies: ["10.0.0.0/8"] } } });
    expect(o.advanced).toEqual({ useSecureCookies: true, cookiePrefix: "p", ipAddress: { ipv6Subnet: 48, trustedProxies: ["10.0.0.0/8"], ipAddressHeaders: ["cf-connecting-ip"] } });
  });

  it("the app's own headers win; Ember reads an empty list as unset (cf-connecting-ip), where Better Auth would fall back to x-forwarded-for", () => {
    expect(deployed({ advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip"] } } }).advanced?.ipAddress).toEqual({ ipAddressHeaders: ["x-real-ip"] });
    expect(deployed({ advanced: { ipAddress: { ipAddressHeaders: [] } } }).advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
  });

  it("disableIpTracking stays the app's choice (Better Auth then attributes no request, so it limits none)", () => {
    expect(deployed({ advanced: { ipAddress: { disableIpTracking: true } } }).advanced?.ipAddress).toEqual({ disableIpTracking: true, ipAddressHeaders: ["cf-connecting-ip"] });
  });
});
