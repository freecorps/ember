/**
 * #358: Better Auth's `disabledPaths` as the Worker reads them, against Better Auth itself. Its router answers a 404
 * when `disabledPaths.includes(normalizePathname(url, basePath))`: the request's path loses its trailing slashes and
 * the base path, the entries are compared verbatim. So `"/token"` disables `<basePath>/token` and `<basePath>/token/`,
 * while `"/token/"`, `"<basePath>/token"` or `"/Token"` disable nothing. The Worker's own reading (`betterAuthPath`,
 * `isDisabledAuthPath`, `workerRefreshOffReason`, the static settings) must agree with it case by case, and the mode is
 * off on both sides (Worker static settings, Auth DO, `ember deploy`'s refresh options) exactly when `/token` is.
 */
import { normalizePathname } from "@better-auth/core/utils/url";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { authRefreshNotes, authRefreshOptions } from "../../src/codegen.ts";
import { defineAuth, resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { betterAuthPath, isDisabledAuthPath, workerRefreshOffReason } from "../../src/disabled-paths.ts";
import { refreshSettingsOf, withInternalRefreshForTests } from "../../src/refresh/test-flag.ts";
import { sameStaticSettings, staticSettingsOfResolved } from "../../src/settings.ts";

const ORIGIN = "https://app.test";
const SECRET = "disabled-paths-secret-disabled-paths-secret";

describe("betterAuthPath ≡ Better Auth's normalizePathname", () => {
  it("over trailing slashes, the base path, paths outside it", () => {
    const bases = ["/api/auth", "/api/auth/", "/auth", "/", ""];
    const paths = ["/api/auth/token", "/api/auth/token/", "/api/auth/token//", "/api/auth", "/api/auth/", "/api/authx/token", "/auth/token", "/auth/token/", "/token", "/token/", "/", "//", "/.well-known/openid-configuration", "/API/AUTH/token"];
    for (const base of bases) {
      for (const path of paths) expect(betterAuthPath(path, base), `${base} ${path}`).toBe(normalizePathname(`${ORIGIN}${path}`, base));
    }
  });
});

/** A config in `worker` mode with `disabledPaths` (and a base path). */
const configOf = (disabledPaths: string[] | undefined, basePath?: string) =>
  defineAuth({
    emailAndPassword: { enabled: true },
    ...(basePath ? { basePath } : {}),
    ...(disabledPaths ? { disabledPaths } : {}),
    ember: { refresh: { mode: "worker" } },
  });

/** Better Auth's answer to `GET <basePath><path>` with no session: 404 when disabled, else `/token`'s 401. */
async function betterAuthStatus(config: ReturnType<typeof configOf>, path: string): Promise<number> {
  const resolved = resolveAuthOptions(resolveAuthConfig(config, {}), { project: "p" });
  const db: Record<string, Array<Record<string, unknown>>> = { user: [], session: [], account: [], verification: [], jwks: [] };
  // `skipTrailingSlashes`: a served `/token/` is `/token` (401), so a 404 there is `disabledPaths`, not the router.
  const auth = betterAuth({ ...resolved, database: memoryAdapter(db), secret: SECRET, baseURL: ORIGIN, rateLimit: { enabled: false }, advanced: { ...resolved.advanced, skipTrailingSlashes: true } });
  const base = (resolved as { basePath?: string }).basePath ?? "/api/auth";
  const r = await auth.handler(new Request(`${ORIGIN}${base}${path}`, { headers: { origin: ORIGIN } }));
  return r.status;
}

describe("the Worker's reading of disabledPaths against Better Auth's 404 (differential)", () => {
  const cases: Array<{ entries: string[] | undefined; basePath?: string; disabled: boolean }> = [
    { entries: undefined, disabled: false },
    { entries: [], disabled: false },
    { entries: ["/token"], disabled: true },
    { entries: ["/sign-in/email", "/token"], disabled: true },
    // A trailing slash on the entry: never equal to a normalized path.
    { entries: ["/token/"], disabled: false },
    // The base path in the entry: Better Auth compares the path after it.
    { entries: ["/api/auth/token"], disabled: false },
    { entries: ["/api/auth/token/"], disabled: false },
    // Case: compared verbatim.
    { entries: ["/Token"], disabled: false },
    // Another base path.
    { entries: ["/token"], basePath: "/auth", disabled: true },
    { entries: ["/auth/token"], basePath: "/auth", disabled: false },
  ];
  for (const c of cases) {
    it(`${JSON.stringify(c.entries)}${c.basePath ? ` under ${c.basePath}` : ""}: /token ${c.disabled ? "disabled" : "served"}`, async () => {
      const config = configOf(c.entries, c.basePath);
      const base = c.basePath ?? "/api/auth";
      const resolved = resolveAuthConfig(config, {});
      const s = staticSettingsOfResolved(resolved as Parameters<typeof staticSettingsOfResolved>[0]);
      for (const path of ["/token", "/token/"]) {
        const status = await betterAuthStatus(config, path);
        expect(status, path).toBe(c.disabled ? 404 : 401);
        expect(isDisabledAuthPath(`${base}${path}`, s), path).toBe(c.disabled);
      }
      // The mode is off on every side exactly when /token is disabled.
      expect(workerRefreshOffReason((resolved as { disabledPaths?: unknown }).disabledPaths, "/token") !== null).toBe(c.disabled);
      expect(s.refresh === undefined).toBe(c.disabled);
      expect(refreshSettingsOf({}, resolved) === null).toBe(c.disabled);
      // The internal test flag too (it turns the mode on whatever the config says, never past disabledPaths).
      expect(refreshSettingsOf(withInternalRefreshForTests({}), resolved) === null).toBe(c.disabled);
      expect(authRefreshOptions(config) === null).toBe(c.disabled);
    });
  }
});

describe("what ember dev / ember deploy print (authRefreshNotes)", () => {
  it("one line when /token is disabled; one per entry that looks meant for /token but matches nothing; none otherwise", () => {
    expect(authRefreshNotes(configOf(["/token"]))).toEqual([
      'auth: ember.refresh mode "worker" is off (Better Auth\'s disabledPaths lists "/token", so Better Auth answers it 404 and the Worker must not serve it): every /token goes to the Auth DO, which issues no grant',
    ]);
    expect(authRefreshNotes(configOf(["/token/", "/api/auth/token", "/sign-in/email"]))).toEqual([
      'auth: disabledPaths lists "/token/", which Better Auth never matches (it compares entries verbatim with the path after "/api/auth", without a trailing slash): /token stays served, by the Worker refresh too; list "/token" to disable it',
      'auth: disabledPaths lists "/api/auth/token", which Better Auth never matches (it compares entries verbatim with the path after "/api/auth", without a trailing slash): /token stays served, by the Worker refresh too; list "/token" to disable it',
    ]);
    expect(authRefreshNotes(configOf(undefined))).toEqual([]);
    expect(authRefreshNotes(configOf(["/sign-in/email"]))).toEqual([]);
    // Mode "do" (or no ember.refresh): nothing to say.
    expect(authRefreshNotes(defineAuth({ emailAndPassword: { enabled: true }, disabledPaths: ["/token"] }))).toEqual([]);
    expect(authRefreshNotes(defineAuth({ emailAndPassword: { enabled: true }, disabledPaths: ["/token"], ember: { refresh: { mode: "do" } } }))).toEqual([]);
  });
});

describe("static settings", () => {
  it("carry disabledPaths only when there are some; a build and a runtime that disagree on them are not the same", () => {
    const of = (entries: string[] | undefined) => staticSettingsOfResolved(resolveAuthConfig(configOf(entries), {}) as Parameters<typeof staticSettingsOfResolved>[0]);
    expect(of(undefined).disabledPaths).toBeUndefined();
    expect(of([]).disabledPaths).toBeUndefined();
    expect(of(["/jwks", "/jwks"]).disabledPaths).toEqual(["/jwks"]);
    expect(sameStaticSettings(of(["/jwks"]), of(["/jwks"]))).toBe(true);
    expect(of(["/token", "/jwks"]).disabledPaths).toEqual(["/jwks", "/token"]);
    expect(sameStaticSettings(of(["/token", "/jwks"]), of(["/jwks", "/token"]))).toBe(true);
    expect(sameStaticSettings(of(undefined), of([]))).toBe(true);
    expect(sameStaticSettings(of(["/jwks"]), of(undefined))).toBe(false);
    expect(sameStaticSettings(of(["/token"]), of(undefined))).toBe(false);
    // A disabled path outside /token leaves the mode on.
    expect(of(["/jwks"]).refresh?.mode).toBe("worker");
  });
});

/** Better Auth built from `config` (Ember's resolved options), and its status for `GET <path>` with no session. */
function betterAuthOf(config: ReturnType<typeof defineAuth>) {
  const resolved = resolveAuthOptions(resolveAuthConfig(config, {}), { project: "p" });
  const db: Record<string, Array<Record<string, unknown>>> = { user: [], session: [], account: [], verification: [], jwks: [] };
  const auth = betterAuth({ ...resolved, database: memoryAdapter(db), secret: SECRET, baseURL: ORIGIN, rateLimit: { enabled: false } });
  // "throws": Better Auth's handler throws (its `.includes` on a value that has none).
  const status = async (path: string): Promise<number | "throws"> => {
    try {
      return (await auth.handler(new Request(`${ORIGIN}${path}`, { headers: { origin: ORIGIN } }))).status;
    } catch {
      return "throws";
    }
  };
  return { auth, status };
}

describe("disabledPaths that is not an array (m1): Better Auth's own reading, or the refresh off", () => {
  const worker = (disabledPaths: unknown) => defineAuth({ emailAndPassword: { enabled: true }, disabledPaths: disabledPaths as string[], ember: { refresh: { mode: "worker" } } });
  const sides = (config: ReturnType<typeof defineAuth>) => {
    const resolved = resolveAuthConfig(config, {}) as Parameters<typeof staticSettingsOfResolved>[0] & { disabledPaths?: unknown };
    const s = staticSettingsOfResolved(resolved);
    return {
      s,
      off: workerRefreshOffReason(resolved.disabledPaths, "/token") !== null,
      staticRefresh: s.refresh !== undefined,
      doRefresh: refreshSettingsOf({}, resolved) !== null,
      flagRefresh: refreshSettingsOf(withInternalRefreshForTests({}), resolved) !== null,
      deploy: authRefreshOptions(config) !== null,
    };
  };

  it("a string: Better Auth's substring test (`/token` and the base path itself 404), mirrored path by path; the refresh off", async () => {
    const config = worker("/token");
    const { status } = betterAuthOf(config);
    const { s, ...mode } = sides(config);
    expect(mode).toEqual({ off: true, staticRefresh: false, doRefresh: false, flagRefresh: false, deploy: false });
    expect(s.disabledPaths).toBe("/token");
    // `"/token".includes(path)`: `/token` and `/` (the base path) are disabled, `/ok` is not.
    for (const [path, disabled] of [["/api/auth/token", true], ["/api/auth/token/", true], ["/api/auth", true], ["/api/auth/ok", false]] as const) {
      expect(await status(path), path).toBe(disabled ? 404 : path.endsWith("/ok") ? 200 : 401);
      expect(isDisabledAuthPath(path, s), path).toBe(disabled);
    }
    expect(authRefreshNotes(config)).toEqual([
      'auth: ember.refresh mode "worker" is off (Better Auth\'s disabledPaths is the string "/token", which Better Auth reads by substring, so it answers /token 404 and the Worker must not serve it): every /token goes to the Auth DO, which issues no grant',
    ]);
  });

  it("another truthy value: Better Auth throws on every request; the refresh off, and the Worker leaves every auth path to the DO", async () => {
    for (const value of [{ token: true }, 1, true]) {
      const config = worker(value);
      const { status } = betterAuthOf(config);
      expect(await status("/api/auth/token"), JSON.stringify(value)).toBe("throws");
      const { s, ...mode } = sides(config);
      expect(mode, JSON.stringify(value)).toEqual({ off: true, staticRefresh: false, doRefresh: false, flagRefresh: false, deploy: false });
      // Kept as null: the static settings of a config without `disabledPaths` would let the Worker serve /jwks, the
      // captcha and the password plan while Better Auth fails every request.
      expect(s.disabledPaths).toBeNull();
      expect(sameStaticSettings(s, sides(worker(undefined)).s)).toBe(false);
      for (const path of ["/api/auth/jwks", "/api/auth/sign-in/email", "/api/auth/get-session", "/api/auth/token"]) {
        expect(await status(path), path).toBe("throws");
        expect(isDisabledAuthPath(path, s), path).toBe(true);
      }
      expect(authRefreshNotes(config)).toEqual([expect.stringMatching(new RegExp(`^auth: ember.refresh mode "worker" is off \\(Better Auth's disabledPaths is a ${typeof value}, not an array of paths`))]);
    }
  });

  it("a falsy value (`|| []`): none, the refresh on", async () => {
    for (const value of ["", null, false, 0]) {
      const config = worker(value);
      expect(await betterAuthOf(config).status("/api/auth/token"), JSON.stringify(value)).toBe(401);
      const { s, ...mode } = sides(config);
      expect(mode, JSON.stringify(value)).toEqual({ off: false, staticRefresh: true, doRefresh: true, flagRefresh: true, deploy: true });
      expect(s.disabledPaths).toBeUndefined();
    }
  });
});

describe("disabledPaths a plugin's init adds (B1): only Better Auth's resolved options show it", () => {
  it("Better Auth 404s /token; the config's reading cannot know, the resolved options' (what the Auth DO reads at boot) turns the refresh off", async () => {
    const plugin = { id: "disable-token", init: () => ({ options: { disabledPaths: ["/token"] } }) };
    const config = defineAuth({ emailAndPassword: { enabled: true }, plugins: [plugin as never], ember: { refresh: { mode: "worker" } } });
    const { auth, status } = betterAuthOf(config);
    expect(await status("/api/auth/token")).toBe(404);
    const options = ((await auth.$context) as { options: { disabledPaths?: unknown } }).options;
    expect(options.disabledPaths).toEqual(["/token"]);
    expect(workerRefreshOffReason(options.disabledPaths, "/token")).toBe('Better Auth\'s disabledPaths lists "/token", so Better Auth answers it 404 and the Worker must not serve it');
    // The config alone: the Worker builds its path (the DO refuses it: test/refresh-disabled-paths.test.ts).
    const resolved = resolveAuthConfig(config, {}) as Parameters<typeof staticSettingsOfResolved>[0];
    expect(staticSettingsOfResolved(resolved).refresh?.mode).toBe("worker");
  });
});
