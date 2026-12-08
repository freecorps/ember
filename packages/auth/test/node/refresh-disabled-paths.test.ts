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
import { betterAuthPath, workerRefreshOffReason } from "../../src/refresh/options.ts";
import { refreshSettingsOf, withInternalRefreshForTests } from "../../src/refresh/test-flag.ts";
import { isDisabledAuthPath, sameStaticSettings, staticSettingsOfResolved } from "../../src/settings.ts";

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
      expect(workerRefreshOffReason(resolved) !== null).toBe(c.disabled);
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
      'auth: ember.refresh mode "worker" is off (Better Auth\'s disabledPaths lists "/token", so Better Auth answers it 404 and the Worker must not renew it): every /token goes to the Auth DO, which issues no grant',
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
