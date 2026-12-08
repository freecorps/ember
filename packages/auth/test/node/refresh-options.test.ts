/**
 * `ember.refresh` (docs/design/auth-refresh.md §2.6, §11 rows 1–2): `defineAuth`'s checks, the static settings the CLI
 * embeds (absent unless the mode is "worker"; `sameStaticSettings` treats absent as equal), the api-key plugin's
 * headers read off its own hook, and `ember codegen`'s `ignoreColumns` check.
 */
import { apiKey } from "@better-auth/api-key";
import { bearer } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { authRefreshOptions, authStaticSettings as staticOf, authTablesManifest, defineAuth } from "../../src/index.ts";
import { resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { refreshOptionsOf } from "../../src/refresh/options.ts";
import { refreshSettingsOf } from "../../src/refresh/test-flag.ts";
import { sameStaticSettings } from "../../src/settings.ts";

/** A config object's static settings (never null for one). */
const authStaticSettings = (c: Parameters<typeof staticOf>[0]) => staticOf(c)!;
const bad = (refresh: unknown, extra: Record<string, unknown> = {}) => () => defineAuth({ emailAndPassword: { enabled: true }, ember: { refresh, ...extra } as never });

describe("defineAuth: ember.refresh", () => {
  it("accepts the documented shapes, with defaults", () => {
    expect(refreshOptionsOf({ refresh: { mode: "worker" } }, "t")).toEqual({
      mode: "worker",
      feedMaxAgeMs: 10_000,
      reconfirmAfterMs: 86_400_000,
      feedRetentionMs: 3_600_000,
      claimsVersion: "0",
      claimsRollout: "auto",
      ignoreColumns: {},
    });
    expect(
      refreshOptionsOf({ refresh: { mode: "worker", feedMaxAge: 2, reconfirmAfter: "12h", feedRetention: "30m", claimsVersion: 3, claimsRollout: "90s", ignoreColumns: { user: ["lastSeenAt"] } }, jwtTtl: "1m" }, "t"),
    ).toEqual({ mode: "worker", feedMaxAgeMs: 2_000, reconfirmAfterMs: 43_200_000, feedRetentionMs: 1_800_000, claimsVersion: "3", claimsRollout: 90_000, ignoreColumns: { user: ["lastSeenAt"] } });
    expect(refreshOptionsOf({ refresh: { mode: "do" } }, "t")?.mode).toBe("do");
    expect(refreshOptionsOf({}, "t")).toBeNull();
    expect(() => defineAuth({ ember: { refresh: { mode: "worker", claimsRollout: 0 } } })).not.toThrow();
  });

  it("refuses anything else, naming the option", () => {
    expect(bad("worker")).toThrow(/ember\.refresh must be an object/);
    expect(bad({})).toThrow(/ember\.refresh\.mode must be "do" or "worker"/);
    expect(bad({ mode: "edge" })).toThrow(/mode must be "do" or "worker"/);
    expect(bad({ mode: "worker", feedMaxage: "5s" })).toThrow(/has no option "feedMaxage"/);
    expect(bad({ mode: "worker", feedMaxAge: "1s" })).toThrow(/feedMaxAge must be a duration .* from 2 to 60 s/);
    expect(bad({ mode: "worker", feedMaxAge: "61s" })).toThrow(/feedMaxAge/);
    expect(bad({ mode: "worker", feedMaxAge: "-5s" })).toThrow(/feedMaxAge/);
    expect(bad({ mode: "worker", reconfirmAfter: "5 minutes ago" })).toThrow(/reconfirmAfter/);
    expect(bad({ mode: "worker", reconfirmAfter: 0 })).toThrow(/reconfirmAfter .* above 0/);
    expect(bad({ mode: "worker", feedRetention: "soon" })).toThrow(/feedRetention/);
    // claimsRollout: "auto" or a whole number of milliseconds (b5-1); a fraction of one is refused.
    expect(bad({ mode: "worker", claimsRollout: "fast" })).toThrow(/claimsRollout/);
    expect(bad({ mode: "worker", claimsRollout: 0.0005 })).toThrow(/claimsRollout .* whole milliseconds/);
    // A whole number of milliseconds written in seconds, whatever the float: 1.001 s is 1,001 ms.
    expect(authRefreshOptions(defineAuth({ ember: { refresh: { mode: "worker", claimsRollout: 1.001 } } }))?.claimsRollout).toBe(1_001);
    expect(authRefreshOptions(defineAuth({ ember: { refresh: { mode: "worker", claimsRollout: "1.001s" } } }))?.claimsRollout).toBe(1_001);
    expect(bad({ mode: "worker", claimsVersion: 1.5 })).toThrow(/claimsVersion must be a whole number/);
    expect(bad({ mode: "worker", claimsVersion: "2" })).toThrow(/claimsVersion/);
    expect(bad({ mode: "worker", ignoreColumns: { member: ["x"] } })).toThrow(/ignoreColumns has no table "member"/);
    expect(bad({ mode: "worker", ignoreColumns: { user: "lastSeenAt" } })).toThrow(/ignoreColumns\.user must be an array/);
  });

  it('mode "worker" refuses a numeric jwtTtl (an absolute exp to Better Auth) and one under 4 × (feedMaxAge + 2 s)', () => {
    expect(bad({ mode: "worker" }, { jwtTtl: 300 })).toThrow(/jwtTtl as a string duration/);
    expect(bad({ mode: "worker", feedMaxAge: "10s" }, { jwtTtl: "47s" })).toThrow(/at least 4 × \(feedMaxAge \+ 2 s\), 48 s/);
    expect(() => defineAuth({ ember: { refresh: { mode: "worker", feedMaxAge: "10s" }, jwtTtl: "48s" } })).not.toThrow();
    // "do" mode keeps today's (pre-existing) behavior.
    expect(() => defineAuth({ ember: { refresh: { mode: "do" }, jwtTtl: 300 } })).not.toThrow();
  });

  it("ember codegen checks ignoreColumns against the tables (never a column a grant or Ember's claims read)", () => {
    const cfg = (ignoreColumns: unknown) => defineAuth({ ember: { refresh: { mode: "worker", ignoreColumns } as never } });
    expect(() => authTablesManifest(cfg({ session: ["ipAddress"], user: ["image"] }))).not.toThrow();
    expect(() => authTablesManifest(cfg({ user: ["lastSeenAt"] }))).toThrow(/ignoreColumns\.user: "lastSeenAt" is not a column of user/);
    expect(() => authTablesManifest(cfg({ session: ["token"] }))).toThrow(/token cannot be ignored/);
    expect(() => authTablesManifest(cfg({ user: ["email"] }))).toThrow(/email cannot be ignored/);
  });
});

describe("static settings (§11 row 2)", () => {
  it("absent unless the mode is worker; what the Worker needs otherwise", () => {
    expect(authStaticSettings(defineAuth({})).refresh).toBeUndefined();
    expect(authStaticSettings(defineAuth({ ember: { refresh: { mode: "do" } } })).refresh).toBeUndefined();
    expect(authStaticSettings(defineAuth({ ember: { refresh: { mode: "worker", feedMaxAge: "5s", reconfirmAfter: "1h" }, jwtTtl: "10m" } })).refresh).toEqual({
      mode: "worker",
      feedMaxAgeMs: 5_000,
      reconfirmAfterMs: 3_600_000,
      jwtTtlS: 600,
      requireSignature: false,
      apiKeyHeaders: [],
      apiKeyCustomGetter: false,
      feedRetentionMs: 3_600_000,
      cookie: {},
      cookieCache: { maxAge: 300, strategy: "compact", version: "1" },
      getSession: { on: true },
    });
    expect(authStaticSettings(defineAuth({ plugins: [bearer({ requireSignature: true })], ember: { refresh: { mode: "worker" } } })).refresh?.requireSignature).toBe(true);
  });

  it("the static cookieCache and feedRetentionMs are what the Auth DO resolves (resolveAuthOptions, refreshOptionsOf), not a copy of their defaults", () => {
    const configs: Array<Record<string, unknown>> = [
      {},
      { ember: { cookieCacheMaxAge: 120 } },
      { session: { cookieCache: { maxAge: 60, strategy: "jwe", version: "7" } } },
      { session: { cookieCache: { enabled: true } }, ember: { cookieCacheMaxAge: 45 } },
      { session: { cookieCache: { version: () => "2" } } },
      { session: { cookieCache: { enabled: false } } },
    ];
    for (const c of configs) {
      const ember = { ...(c.ember as object), refresh: { mode: "worker", feedRetention: "2h" } };
      const config = defineAuth({ ...c, ember } as never);
      const resolved = resolveAuthOptions(resolveAuthConfig(config, {}), { project: "acme" });
      const cc = resolved.session!.cookieCache!;
      const expected = cc.enabled ? { maxAge: cc.maxAge, strategy: cc.strategy ?? "compact", version: cc.version === undefined ? "1" : typeof cc.version === "string" ? cc.version : null } : undefined;
      const s = authStaticSettings(config).refresh!;
      expect(s.cookieCache, JSON.stringify(c)).toEqual(expected);
      expect(s.feedRetentionMs).toBe(refreshOptionsOf(ember, "test")!.feedRetentionMs);
    }
  });

  it("the cookie transport's settings (b7): Better Auth's cookie options as plain data, the cookie cache as resolved", () => {
    const of = (o: Record<string, unknown>) => authStaticSettings(defineAuth({ ...o, ember: { refresh: { mode: "worker" }, ...(o.ember as object) } } as never)).refresh!;
    expect(
      of({
        advanced: {
          useSecureCookies: true,
          crossSubDomainCookies: { enabled: true, domain: "example.com" },
          defaultCookieAttributes: { sameSite: "none", partitioned: true },
          cookies: { session_token: { name: "sid", attributes: { path: "/app" } }, session_data: { name: "sd" } },
        },
      }).cookie,
    ).toEqual({
      useSecureCookies: true,
      crossSubDomain: { domain: "example.com" },
      defaultAttributes: { sameSite: "none", partitioned: true },
      cookies: { session_token: { name: "sid", attributes: { path: "/app" } }, session_data: { name: "sd" } },
    });
    // Cross-subdomain without a domain: the issuer's hostname, at run time. Disabled: no domain.
    expect(of({ advanced: { crossSubDomainCookies: { enabled: true } } }).cookie).toEqual({ crossSubDomain: {} });
    expect(of({ advanced: { crossSubDomainCookies: { enabled: false, domain: "x.com" } } }).cookie).toEqual({});
    // An attribute the Worker cannot carry (an `expires` Date): no cookie settings, cookie requests are `no-token`.
    expect(of({ advanced: { defaultCookieAttributes: { expires: new Date() } } }).cookie).toBeUndefined();
    expect(of({ advanced: { cookies: { session_token: { attributes: { expires: new Date() } } } } }).cookie).toBeUndefined();
    // The cookie cache: off, `maxAge` from the session config or `ember.cookieCacheMaxAge`, the strategy, the version.
    expect(of({ session: { cookieCache: { enabled: false } } }).cookieCache).toBeUndefined();
    expect(of({ session: { cookieCache: { enabled: true, maxAge: 60, strategy: "jwe", version: "7" } } }).cookieCache).toEqual({ maxAge: 60, strategy: "jwe", version: "7" });
    expect(of({ ember: { cookieCacheMaxAge: 120 } }).cookieCache).toEqual({ maxAge: 120, strategy: "compact", version: "1" });
    // A function version: the Worker cannot compute it, so it never re-issues (`version: null`).
    expect(of({ session: { cookieCache: { enabled: true, version: () => "2" } } }).cookieCache).toEqual({ maxAge: 300, strategy: "compact", version: null });
  });

  it("cookieCache.version folds into cv (b7): a string other than the default is `<claimsVersion>:<version>`", () => {
    const cv = (cookieCache?: Record<string, unknown>) => authRefreshOptions(defineAuth({ ...(cookieCache ? { session: { cookieCache } } : {}), ember: { refresh: { mode: "worker", claimsVersion: 3 } } } as never))!.claimsVersion;
    // `~b<bv>`: the default output schema's version, folded while the Worker serves `/get-session` (get-session-worker.md
    // §1.2). A golden value: it changes the deployed cv of every app on the default schema. A function version turns
    // `/get-session` off (G5), so no suffix.
    const B = "~bYoA6oIjsKXZB3fcuH2kjvQ";
    expect(cv()).toBe(`3${B}`);
    expect(cv({ enabled: true, version: "1" })).toBe(`3${B}`);
    expect(cv({ enabled: true, version: () => "2" })).toBe("3");
    expect(cv({ enabled: true, version: "2" })).toBe(`3:2${B}`);
    // Anything else Better Auth would read as "1": refused in mode "worker", never ignored; mode "do" is unchanged.
    expect(() => cv({ enabled: true, version: 2 })).toThrow('defineAuth: session.cookieCache.version must be a string or a function (Better Auth reads anything else as "1"), got number');
    expect(() => defineAuth({ session: { cookieCache: { enabled: true, version: 2 } }, ember: { refresh: { mode: "do" } } } as never)).not.toThrow();
  });

  it("the folded cv is one string on both sides of ember deploy's comparison: what the Auth DO boots with is what authRefreshOptions answers", () => {
    for (const version of [undefined, "1", "2", () => "2"]) {
      const config = defineAuth({ session: { cookieCache: { enabled: true, ...(version ? { version } : {}) } }, ember: { refresh: { mode: "worker", claimsVersion: 3 } } } as never);
      const resolved = resolveAuthConfig(config, {});
      expect(refreshSettingsOf({}, resolved)!.claimsVersion).toBe(authRefreshOptions(config)!.claimsVersion);
    }
  });

  it("reads the api-key plugin's headers off its own session hook, every configuration that creates sessions; a custom getter turns the path off", () => {
    const of = (plugin: unknown) => authStaticSettings(defineAuth({ plugins: [plugin as never], ember: { refresh: { mode: "worker" } } })).refresh!;
    expect(of(apiKey({ enableSessionForAPIKeys: true }))).toMatchObject({ apiKeyHeaders: ["x-api-key"], apiKeyCustomGetter: false });
    expect(of(apiKey({ enableSessionForAPIKeys: true, apiKeyHeaders: ["X-Key", "x-other"] }))).toMatchObject({ apiKeyHeaders: ["x-key", "x-other"], apiKeyCustomGetter: false });
    // No configuration creates sessions: Better Auth never reads a key for a session.
    expect(of(apiKey())).toMatchObject({ apiKeyHeaders: [], apiKeyCustomGetter: false });
    expect(of(apiKey({ enableSessionForAPIKeys: true, customAPIKeyGetter: (ctx) => new URL(ctx.request!.url).searchParams.get("key") }))).toMatchObject({ apiKeyCustomGetter: true });
  });

  it("sameStaticSettings: absent refresh (an older CLI) is no difference; two different ones are", () => {
    const on = authStaticSettings(defineAuth({ ember: { refresh: { mode: "worker" } } }));
    const { refresh: _r, ...off } = on;
    expect(sameStaticSettings(on, off)).toBe(true);
    expect(sameStaticSettings(off, on)).toBe(true);
    expect(sameStaticSettings(on, { ...on, refresh: { ...on.refresh!, feedMaxAgeMs: 5_000 } })).toBe(false);
  });

  it("authRefreshOptions: what ember deploy compares with the deployed Auth DO", () => {
    expect(authRefreshOptions(defineAuth({}))).toBeNull();
    expect(authRefreshOptions(defineAuth({ ember: { refresh: { mode: "worker", claimsVersion: 2, claimsRollout: "1h" } } }))).toEqual({ claimsVersion: "2~bYoA6oIjsKXZB3fcuH2kjvQ", claimsRollout: 3_600_000, getSession: { on: true }, ignoreColumns: {} });
    expect(authRefreshOptions(defineAuth({ ember: { refresh: { mode: "worker", claimsVersion: 2, claimsRollout: "1h", getSession: false } } }))).toEqual({
      claimsVersion: "2",
      claimsRollout: 3_600_000,
      getSession: { on: false, why: "ember.refresh.getSession is false" },
      ignoreColumns: {},
    });
  });
});
