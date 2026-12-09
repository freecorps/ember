/**
 * Q12's pieces (docs/design/get-session-worker.md §1.2, §1.5, G11): the static probe (`getSessionStaticOf`) and its
 * wildcard against Better Auth's own, the body version `bv` and the claims-version record it feeds (a hide is W = 0,
 * Q12 turned on or off is no rollout, a restart is nothing), and the body's seal (a fresh salt each time, `h`, the cap).
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth } from "../../src/define.ts";
import { resolveAuthOptions, type CapturedSession } from "../../src/options.ts";
import { bodyOf, openBody, sealBody, sessionAnswerOf, type GrantBody } from "../../src/refresh/body.ts";
import { bodyVersionOf, hiddenSince, outputSchemaOf, visibleNamesOf, withBodyVersion } from "../../src/refresh/body-version.ts";
import { recordClaimsVersion, type FeedSettings } from "../../src/refresh/feed.ts";
import { getSessionStaticOf, wildcardMatches } from "../../src/refresh/get-session-static.ts";
import { workerRefreshOffReason } from "../../src/disabled-paths.ts";
import { resolvedGetSessionOffReason } from "../../src/refresh/body-version.ts";
import { grantBodyFor } from "../../src/refresh/issue.ts";
import { grantSubkeys } from "../../src/refresh/mint.ts";
import { refreshSettingsOf } from "../../src/refresh/test-flag.ts";
import { b64url } from "../../src/refresh/wire.ts";
import { FakeAuth, ISSUER, makePath, pathOptions, T0, TOKEN } from "./refresh-fake-do.ts";
import { hash16 } from "../../src/refresh/grant.ts";

const options = (config: Record<string, unknown> = {}) => resolveAuthOptions(defineAuth({ emailAndPassword: { enabled: true }, ...config } as never), { project: "acme", secret: "s".repeat(40), baseURL: "https://app.example", local: true });

describe("the static probe (§1.5, G5, G8)", () => {
  const on = (config: Record<string, unknown>) => getSessionStaticOf(config as never).on;

  it("plugin endpoints, hooks, middlewares, onRequest/onResponse", () => {
    expect(on({ plugins: [{ id: "x", endpoints: { getSession: {} } }] })).toBe(false);
    expect(on({ plugins: [{ id: "x", endpoints: { mine: { path: "/get-session" } } }] })).toBe(false);
    expect(on({ plugins: [{ id: "x", endpoints: { mine: { path: "/other" } } }] })).toBe(true);
    // Hook matchers: probed with { path, method }; anything else they read, or a throw, counts as matching.
    expect(on({ plugins: [{ id: "x", hooks: { after: [{ matcher: (c: { path: string }) => c.path === "/sign-in/email" }] } }] })).toBe(true);
    expect(on({ plugins: [{ id: "x", hooks: { before: [{ matcher: (c: { path: string }) => c.path.startsWith("/get-") }] } }] })).toBe(false);
    expect(on({ plugins: [{ id: "x", hooks: { after: [{ matcher: (c: { headers: unknown }) => !c.headers }] } }] })).toBe(false);
    expect(on({ plugins: [{ id: "x", hooks: { after: [{ matcher: () => { throw new Error("no"); } }] } }] })).toBe(false);
    expect(on({ plugins: [{ id: "x", hooks: { after: [{ matcher: "not a function" }] } }] })).toBe(false);
    // Audited ones (§1.5's table) are not probed.
    expect(on({ plugins: [{ id: "jwt", hooks: { after: [{ matcher: () => true }] } }, { id: "bearer", hooks: { before: [{ matcher: () => true }], after: [{ matcher: () => true }] } }] })).toBe(true);
    expect(on({ plugins: [{ id: "api-key", hooks: { before: [{ matcher: () => true }], after: [{ matcher: () => true }] } }] })).toBe(false);
    // Router middlewares, rou3 semantics.
    for (const [path, matches] of [
      ["/**", true],
      ["/get-session", true],
      ["/*", true],
      ["/:any", true],
      ["/get-session/**", true],
      ["/sign-up/*", false],
      ["/get-session/x", false],
      ["/organization/**", false],
    ] as const) {
      expect(on({ plugins: [{ id: "x", middlewares: [{ path }] }] }), path).toBe(!matches);
    }
    expect(on({ plugins: [{ id: "expo", onRequest: () => undefined }] })).toBe(true);
    expect(on({ plugins: [{ id: "passkey", onRequest: () => undefined }] })).toBe(false);
    expect(on({ plugins: [{ id: "expo", onResponse: () => undefined }] })).toBe(false);
  });

  it("captcha: resolved from its endpoints as the plugin resolves them", () => {
    const c = (endpoints?: unknown) => on({ plugins: [{ id: "captcha", onRequest: () => undefined, options: endpoints === undefined ? {} : { endpoints } }] });
    expect(c()).toBe(true);
    expect(c([])).toBe(true);
    expect(c(["/sign-up/email"])).toBe(true);
    expect(c(["/get-session"])).toBe(false);
    expect(c(["/*"])).toBe(false);
    expect(c(["/get-*"])).toBe(false);
    expect(c(["/**"])).toBe(false);
    expect(c(["/sign-*/**"])).toBe(true);
    expect(c([42])).toBe(false);
  });

  it("the limiter: the first customRules key that matches decides; false exempts; disabled never applies", () => {
    const r = (rateLimit: unknown) => on({ rateLimit });
    expect(r(undefined)).toBe(true);
    expect(r({ customRules: { "/sign-in/*": { window: 1, max: 1 } } })).toBe(true);
    expect(r({ customRules: { "/get-session": { window: 1, max: 1 } } })).toBe(false);
    expect(r({ customRules: { "/get-session": false } })).toBe(true);
    expect(r({ customRules: { "/get-*": false, "/get-session": { window: 1, max: 1 } } })).toBe(true);
    expect(r({ customRules: { "/**": { window: 1, max: 1 } } })).toBe(false);
    expect(r({ customRules: { "/get-session": () => ({ window: 1, max: 1 }) } })).toBe(false);
    expect(r({ enabled: false, customRules: { "/get-session": { window: 1, max: 1 } } })).toBe(true);
  });

  it("the order of reasons, the session options, and the app hooks (G8)", () => {
    expect(getSessionStaticOf({})).toEqual({ on: true });
    expect(getSessionStaticOf({ ember: { refresh: { getSession: false } }, disabledPaths: ["/get-session"] }).why).toBe("ember.refresh.getSession is false");
    expect(getSessionStaticOf({ disabledPaths: ["/get-session"], plugins: [{ id: "x", onResponse: () => 1 }] }).why).toMatch(/disabledPaths/);
    // #358's rule (`workerRefreshOffReason`, disabled-paths.ts): a string is Better Auth's substring test, a truthy
    // value that is neither an array nor a string is unreadable: off, never guessed.
    expect(getSessionStaticOf({ disabledPaths: "nope" as never })).toEqual({ on: true });
    expect(getSessionStaticOf({ disabledPaths: "/get-session,/token" as never })).toEqual({ on: false, why: expect.stringMatching(/by substring/) });
    expect(getSessionStaticOf({ disabledPaths: {} as never })).toEqual({ on: false, why: expect.stringMatching(/not an array of paths/) });
    expect(getSessionStaticOf({ disabledPaths: ["/token", 3] as never })).toEqual({ on: true });
    expect(on({ session: { deferSessionRefresh: true } })).toBe(false);
    expect(on({ account: { storeAccountCookie: true } })).toBe(false);
    expect(on({ session: { cookieCache: { enabled: true, version: () => "2" } } })).toBe(false);
    expect(on({ session: { cookieCache: { enabled: false, version: () => "2" } } })).toBe(true);
    expect(on({ session: { cookieCache: { enabled: true, version: "2" } } })).toBe(true);
    const h = { before: () => 1, after: () => 1 };
    expect(getSessionStaticOf({ hooks: h })).toEqual({ on: false, why: expect.stringMatching(/hooks\.before and hooks\.after run on every path.*getSession: true/), hooks: ["hooks.before", "hooks.after"] });
    expect(getSessionStaticOf({ hooks: { after: h.after }, ember: { refresh: { getSession: true } } })).toEqual({ on: true, hooks: ["hooks.after"] });
    // An opt-in does not override any other reason.
    expect(getSessionStaticOf({ hooks: h, session: { deferSessionRefresh: true }, ember: { refresh: { getSession: true } } }).on).toBe(false);
  });

  it("/get-session's disabledPaths: what the static probe and the Auth DO read (#358's rule, per route)", () => {
    const why = (d: unknown) => workerRefreshOffReason(d, "/get-session");
    expect(why(undefined)).toBeNull();
    expect(why(null)).toBeNull();
    expect(why([])).toBeNull();
    expect(why(["/token/", "/get-session/"])).toBeNull(); // Better Auth compares entries verbatim
    expect(why(["/token/", "/get-session"])).toMatch(/lists "\/get-session"/);
    expect(why("/get-session")).toMatch(/by substring/);
    expect(why({})).toMatch(/not an array of paths/);
    // The Auth DO: the resolved options' disabledPaths, then their output schema against the config's.
    expect(resolvedGetSessionOffReason({ disabledPaths: ["/get-session"] }, {})).toMatch(/lists "\/get-session"/);
    expect(resolvedGetSessionOffReason({ disabledPaths: ["/token/"] }, {})).toBeNull();
    expect(resolvedGetSessionOffReason({ user: { additionalFields: { a: { type: "string" } } } }, {})).toMatch(/output schema/);
  });

  it("wildcardMatches is Better Auth's wildcardMatch (differential over patterns and paths)", async () => {
    const { wildcardMatch } = (await import(new URL("./utils/wildcard.mjs", import.meta.resolve("better-auth")).href)) as { wildcardMatch: (p: string) => (s: string) => boolean };
    const patterns = ["/get-session", "/get-*", "/*", "/**", "/**/session", "/get-?ession", "/*/get-session", "/get-session/**", "**", "*", "/get\\-session", "/get\\*", "/a/**/b", "/**/get-*", "get-session", "/get-session/", "/sign-*/**"];
    const paths = ["/get-session", "/get-session/", "/get-sessions", "/a/get-session", "/get-session/x", "/sign-in/email", "/a/b", "/a/x/y/b", "/get*", "get-session", "/"];
    for (const p of patterns) for (const s of paths) expect(wildcardMatches(p, s), `${p} ~ ${s}`).toBe(wildcardMatch(p)(s));
  });
});

describe("the body version bv (§1.2, G11)", () => {
  it("a golden value for the default schema; a new visible field, a hidden one and a removed one each change it", () => {
    const base = outputSchemaOf(options());
    expect(bodyVersionOf(base)).toBe("YoA6oIjsKXZB3fcuH2kjvQ");
    expect(withBodyVersion("3", base)).toBe("3~bYoA6oIjsKXZB3fcuH2kjvQ");
    const visible = outputSchemaOf(options({ user: { additionalFields: { plan: { type: "string", required: false } } } }));
    const hidden = outputSchemaOf(options({ user: { additionalFields: { plan: { type: "string", required: false, returned: false } } } }));
    const all = new Set([bodyVersionOf(base), bodyVersionOf(visible), bodyVersionOf(hidden)]);
    expect(all.size).toBe(3);
    // A field hidden or removed: hiddenSince names it; added: nothing.
    expect(hiddenSince(visibleNamesOf(visible), visibleNamesOf(hidden))).toEqual(["user.plan"]);
    expect(hiddenSince(visibleNamesOf(visible), visibleNamesOf(base))).toEqual(["user.plan"]);
    expect(hiddenSince(visibleNamesOf(base), visibleNamesOf(visible))).toEqual([]);
    // A plugin's returned: false session field is visible in session_data, not in the answer (h).
    const plugin = outputSchemaOf(options({ plugins: [{ id: "p", schema: { session: { fields: { secret: { type: "string", required: false, returned: false } } } } }] }));
    expect(plugin[2]).toContain("secret");
    expect(plugin[3]).not.toContain("secret");
  });

  it("bv does not depend on the project: ember deploy's (no options, project \"ember\") is the Auth DO's (its own project)", () => {
    const config = defineAuth({ emailAndPassword: { enabled: true }, user: { additionalFields: { plan: { type: "string", required: false, returned: false } } }, ember: { refresh: { mode: "worker", getSession: true } } } as never);
    const deploy = refreshSettingsOf({}, config)!.claimsVersion;
    for (const project of ["acme", "zz-other"]) {
      const o = resolveAuthOptions(config, { project, secret: "s".repeat(40), baseURL: "https://app.example", local: true });
      expect(refreshSettingsOf({}, config, o)!.claimsVersion).toBe(deploy);
    }
    expect(deploy).toMatch(/~b[\w-]{22}$/);
  });
});

function feedDb() {
  const d = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec(q, ...params) {
      const st = d.prepare(q);
      const rows = st.columns().length ? (st.all(...(params as never[])) as Record<string, unknown>[]) : (st.run(...(params as never[])), []);
      return { toArray: () => rows };
    },
  };
  return sql;
}

describe("the claims-version record with bv (G11)", () => {
  const settings = (claimsVersion: string): FeedSettings => ({ claimsVersion, claimsRollout: "auto", reconfirmAfterMs: 86_400_000, feedRetentionMs: 3_600_000, ignoreColumns: {} });

  it("Q12 turned on, then off: no rollout (W null); a restart: nothing; a field hidden: W = 0, named in the warning", () => {
    const visibleOpts = options({ user: { additionalFields: { plan: { type: "string", required: false } } } });
    const hiddenOpts = options({ user: { additionalFields: { plan: { type: "string", required: false, returned: false } } } });
    const sql = feedDb();
    migrate(sql, visibleOpts);
    sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
    const [vs, hs] = [outputSchemaOf(visibleOpts), outputSchemaOf(hiddenOpts)];
    const rec = (cv: string, visible: ReturnType<typeof visibleNamesOf> | null, now: number) => recordClaimsVersion(sql, visibleOpts, settings(cv), now, visible);
    expect(rec("0", null, 0).record).toMatchObject({ cv: "0", cvW: 0 });
    // On: a pre-Q12 cv gets the suffix, with no rollout.
    expect(rec(withBodyVersion("0", vs), visibleNamesOf(vs), 1).record).toMatchObject({ cv: withBodyVersion("0", vs), cvW: null, cv1: "0" });
    // A restart: unchanged, no warning.
    expect(rec(withBodyVersion("0", vs), visibleNamesOf(vs), 2)).toMatchObject({ record: { cvAt: 1 }, warnings: [] });
    // A field hidden: W = 0 and a warning that names it.
    const hid = rec(withBodyVersion("0", hs), visibleNamesOf(hs), 3);
    expect(hid.record).toMatchObject({ cv: withBodyVersion("0", hs), cvW: 0 });
    expect(hid.warnings.join("\n")).toMatch(/no longer shows user\.plan.*at once, not spread/);
    // Off: the suffix dropped, no rollout.
    expect(rec("0", null, 4).record).toMatchObject({ cv: "0", cvW: null });
    // On again (with a claims bump) within reconfirmAfter of the off: the grants with a body from before (cv1 of the off
    // record) could still pass check 7, so a new epoch in the suffix, and W = 0 (D-70).
    const back = rec(withBodyVersion("1", hs), visibleNamesOf(hs), 5);
    expect(back.record).toMatchObject({ cv: `${withBodyVersion("1", hs)}.1`, cvW: 0, cv1: "0", cv2: withBodyVersion("0", hs) });
    expect(back.warnings.join("\n")).toMatch(/served in the Worker again within reconfirmAfter of turning it off: .* at once, so no body from before is served/);
    // A restart: the epoch stays folded in, nothing recorded.
    expect(rec(withBodyVersion("1", hs), visibleNamesOf(hs), 6)).toMatchObject({ record: { cvAt: 5 }, warnings: [] });
  });

  it("a hide always changes cv: bv hashes each hidden list, and a removal changes the names", () => {
    const base = { type: "string", required: false };
    const cvOf = (config: Record<string, unknown>) => withBodyVersion("0", outputSchemaOf(options(config)));
    const shown = cvOf({ user: { additionalFields: { plan: base } }, session: { additionalFields: { tier: base } } });
    for (const hidden of [
      { user: { additionalFields: { plan: { ...base, returned: false } } }, session: { additionalFields: { tier: base } } },
      { user: { additionalFields: { plan: base } }, session: { additionalFields: { tier: { ...base, returned: false } } } },
      { user: { additionalFields: {} }, session: { additionalFields: { tier: base } } },
    ]) expect(cvOf(hidden)).not.toBe(shown);
  });

  it("Q12 on, off, then on again with a field hidden: W = 0 while the on-era grants can still pass check 7, and the Worker refuses their bodies at once", async () => {
    const R = 86_400_000;
    const visibleOpts = options({ user: { additionalFields: { plan: { type: "string", required: false } } } });
    const hiddenOpts = options({ user: { additionalFields: { plan: { type: "string", required: false, returned: false } } } });
    const [vs, hs] = [outputSchemaOf(visibleOpts), outputSchemaOf(hiddenOpts)];
    const run = (offFor: number) => {
      const sql = feedDb();
      migrate(sql, visibleOpts);
      sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
      const rec = (cv: string, visible: ReturnType<typeof visibleNamesOf> | null, now: number) => recordClaimsVersion(sql, visibleOpts, settings(cv), now, visible);
      rec(withBodyVersion("0", vs), visibleNamesOf(vs), T0 - offFor - 2);
      expect(rec("0", null, T0 - offFor - 1).record).toMatchObject({ cv: "0", cvW: null });
      return rec(withBodyVersion("0", hs), visibleNamesOf(hs), T0);
    };
    // Within reconfirmAfter of turning it off: the grants on the on-era cv (now cv2) still carry user.plan in b.
    const back = run(R / 2);
    expect(back.record).toMatchObject({ cv: `${withBodyVersion("0", hs)}.1`, cvAt: T0, cvW: 0, cv1: "0", cv2: withBodyVersion("0", vs) });
    expect(back.warnings.join("\n")).toMatch(new RegExp(`no longer shows user\\.plan: every grant on claims version 0 or ${withBodyVersion("0", vs)} .*at once, not spread`));
    // The Worker under that record: such a grant's body is not served, at once (check 7), and the DO answers.
    const clock = { t: T0 };
    const fake = await new FakeAuth(clock).init();
    fake.cv = back.record;
    const path = makePath(fake, clock, { settings: { ...pathOptions(fake, clock).settings, getSession: { on: true } } });
    const ISO = "2027-01-01T00:00:00.000Z";
    const body: GrantBody = {
      k: "out",
      s: { expiresAt: ISO, token: "", createdAt: ISO, updatedAt: ISO, ipAddress: "", userAgent: "", userId: "u1", id: "s1" },
      u: { name: "A", email: "a@example.com", emailVerified: false, image: null, createdAt: ISO, updatedAt: ISO, id: "u1", plan: "pro" },
      h: [],
    };
    const b = await sealBody(fake.subkeys.body, { sid: "s1", th: await hash16(TOKEN) }, body);
    const g = await fake.grant(TOKEN, { cv: withBodyVersion("0", vs), b, bk: "out" });
    const r = await path.send(new Request(`${ISSUER}/api/auth/get-session`, { headers: { authorization: `Bearer ${TOKEN}`, "x-ember-grant": g } }), {}, undefined, undefined);
    expect(path.stats.getSessions).toBe(0);
    expect(path.stats.getSessionFallbacks["claims-version"]).toBe(1);
    expect(fake.calls.handle).toBe(1);
    expect(await r.text()).not.toContain("pro");
    // Past it, no grant with a body on the old names passes check 7 any more: the toggle takes no rollout, no epoch.
    expect(run(R).record).toMatchObject({ cv: withBodyVersion("0", hs), cvW: null });
  });

  it("Q12 on, off, then on again with the same output (D-70): a new epoch, so a grant whose body predates the off is not current, W = 0", async () => {
    const R = 86_400_000;
    const o = options({});
    const vs = outputSchemaOf(o);
    const sql = feedDb();
    migrate(sql, o);
    sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
    const rec = (cv: string, visible: ReturnType<typeof visibleNamesOf> | null, now: number) => recordClaimsVersion(sql, o, settings(cv), now, visible);
    const on = withBodyVersion("0", vs);
    rec(on, visibleNamesOf(vs), T0 - 2);
    rec("0", null, T0 - 1);
    const back = rec(on, visibleNamesOf(vs), T0);
    // Without the epoch the cv would be `on` again: the grants from before the off would be current.
    expect(back.record).toMatchObject({ cv: `${on}.1`, cvW: 0, cv1: "0", cv2: on });
    const clock = { t: T0 };
    const fake = await new FakeAuth(clock).init();
    fake.cv = back.record;
    const path = makePath(fake, clock, { settings: { ...pathOptions(fake, clock).settings, getSession: { on: true } } });
    const ISO = "2027-01-01T00:00:00.000Z";
    const body: GrantBody = { k: "out", s: { expiresAt: ISO, token: "", createdAt: ISO, updatedAt: ISO, ipAddress: "", userAgent: "", userId: "u1", id: "s1" }, u: { name: "A", email: "a@example.com", emailVerified: false, image: null, createdAt: ISO, updatedAt: ISO, id: "u1" }, h: [] };
    const b = await sealBody(fake.subkeys.body, { sid: "s1", th: await hash16(TOKEN) }, body);
    const send = async (cv: string) => path.send(new Request(`${ISSUER}/api/auth/get-session`, { headers: { authorization: `Bearer ${TOKEN}`, "x-ember-grant": await fake.grant(TOKEN, { cv, b, bk: "out" }) } }), {}, undefined, undefined);
    await send(on);
    expect({ served: path.stats.getSessions, refused: path.stats.getSessionFallbacks["claims-version"], handle: fake.calls.handle }).toEqual({ served: 0, refused: 1, handle: 1 });
    // A grant the DO issues now, on the new cv, is served.
    await send(`${on}.1`);
    expect(path.stats.getSessions).toBe(1);
  });
});

describe("the grant subkeys", () => {
  it("Kb's raw bits and the grant key's are zeroed when an import throws", async () => {
    const real = crypto.subtle.importKey.bind(crypto.subtle);
    for (const failing of [1, 2]) {
      const seen: Uint8Array[] = [];
      let n = 0;
      const spy = vi.spyOn(crypto.subtle, "importKey").mockImplementation(((format: string, data: Uint8Array, ...rest: unknown[]) => {
        if (format === "raw") {
          seen.push(data);
          if (++n === failing) return Promise.reject(new Error("import failed"));
        }
        return (real as (...a: unknown[]) => Promise<CryptoKey>)(format, data, ...rest);
      }) as never);
      try {
        await expect(grantSubkeys(b64url(crypto.getRandomValues(new Uint8Array(32))), "acme")).rejects.toThrow("import failed");
      } finally {
        spy.mockRestore();
      }
      // 1: the grant key itself; 2: Kb's bits.
      expect(seen).toHaveLength(failing);
      expect(seen.every((b) => b.length === 32 && b.every((x) => x === 0))).toBe(true);
    }
  });
});

describe("the body's seal (§1.2)", () => {
  const ISO = "2027-01-01T00:00:00.000Z";
  const session = { expiresAt: ISO, token: "tok", createdAt: ISO, updatedAt: ISO, ipAddress: "", userAgent: "", userId: "u1", id: "s1", plugin: "x" };
  const user = { name: "A", email: "a@example.com", emailVerified: false, image: null, createdAt: ISO, updatedAt: ISO, id: "u1" };

  it("two bodies of the same rows differ (a fresh salt); each opens only for its (sid, th)", async () => {
    const { body: kb } = await grantSubkeys(b64url(crypto.getRandomValues(new Uint8Array(32))), "acme");
    const cap = { session: { id: "s1", token: "tok", userId: "u1", expiresAt: 0 }, out: { session, user } } as unknown as CapturedSession;
    const expected = JSON.stringify({ session, user });
    const [a, b] = [await grantBodyFor({ cap, content: null, hidden: new Set(), expected, th: "th", kb }), await grantBodyFor({ cap, content: null, hidden: new Set(), expected, th: "th", kb })];
    expect(a!.sealed).not.toBe(b!.sealed);
    expect(await openBody(kb, { sid: "s1", th: "th" }, a!.sealed)).toEqual(await openBody(kb, { sid: "s1", th: "th" }, b!.sealed));
    expect(await openBody(kb, { sid: "s1", th: "other" }, a!.sealed)).toBeNull();
    expect(await openBody(kb, { sid: "s2", th: "th" }, a!.sealed)).toBeNull();
    // A body that does not reproduce the answer is not issued (the DO's guard).
    expect(await grantBodyFor({ cap, content: null, hidden: new Set(), expected: "{}", th: "th", kb })).toBeNull();
  });

  it("cc: h names the hidden fields present; the answer drops them; the token is blanked in b, restored in the answer", async () => {
    const body = bodyOf({ content: { session, user, updatedAt: 1, version: "1" }, hidden: new Set(["plugin", "absent"]) })!;
    expect(body).toEqual({ k: "cc", s: { ...session, token: "" }, u: user, h: ["plugin"], v: "1" } satisfies GrantBody);
    const { plugin: _p, ...shown } = session;
    expect(sessionAnswerOf(body, "tok")).toBe(JSON.stringify({ session: shown, user }));
    const { body: kb } = await grantSubkeys(b64url(crypto.getRandomValues(new Uint8Array(32))), "acme");
    expect(await openBody(kb, { sid: "s1", th: "t" }, await sealBody(kb, { sid: "s1", th: "t" }, body))).toEqual(body);
    expect(await openBody(kb, { sid: "s1", th: "t" }, "not base64url!")).toBeNull();
  });
});
