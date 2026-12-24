/** `defineApp({ origins })` in Better Auth (#729): the list is all that differs, and what an origin in it may do. */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import type { BetterAuthOptions } from "better-auth";
import { describe, expect, it } from "vitest";
import { resolveAuthOptions } from "../../src/options.ts";

const BASE = "https://api.example.com";
const APP = "https://app.example.com";
const EVIL = "https://evil.example.com";
const password = "correct horse battery staple";

// (Better Auth checks no origin in a test environment, unless it is told to.)
const world = (config: Partial<BetterAuthOptions> = {}, origins?: string[]) => {
  const db = { user: [], session: [], account: [], verification: [], jwks: [], rateLimit: [] };
  const options = resolveAuthOptions(
    { emailAndPassword: { enabled: true, sendResetPassword: async () => {} }, logger: { disabled: true }, advanced: { disableOriginCheck: false, disableCSRFCheck: false }, ...config } as BetterAuthOptions,
    { project: "acme", secret: "a-secret-of-the-tests-that-is-long-enough", baseURL: BASE, database: memoryAdapter(db), local: true, ...(origins && { origins }) },
  );
  const auth = betterAuth(options);
  let cookie = "";
  const call = async (path: string, body?: object, headers: Record<string, string> = {}) => {
    const res = await auth.handler(new Request(`${BASE}/api/auth${path}`, { method: body ? "POST" : "GET", headers: { ...(body && { "content-type": "application/json" }), ...(cookie && { cookie }), ...headers }, ...(body && { body: JSON.stringify(body) }) }));
    return { status: res.status, res, code: ((await res.clone().json().catch(() => null)) as { code?: string } | null)?.code };
  };
  const signUp = async () => {
    const { res } = await call("/sign-up/email", { email: "ana@example.com", password, name: "Ana" }, { origin: BASE });
    expect(res.status).toBe(200);
    cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    return res.headers.getSetCookie();
  };
  return { auth, options, call, signUp };
};

describe("the options", () => {
  it("only `trustedOrigins` differs, and nothing without an origin", () => {
    const rest = ({ trustedOrigins: _, plugins, database: __, ...o }: BetterAuthOptions) => JSON.stringify([o, plugins!.map((p) => p.id)]);
    const [before, none, after] = [world(), world({}, []), world({}, [APP])];
    expect([before.options.trustedOrigins, none.options.trustedOrigins, after.options.trustedOrigins]).toEqual([undefined, undefined, [APP]]);
    expect(rest(after.options)).toBe(rest(before.options));
    expect("trustedOrigins" in none.options).toBe(false);
  });

  it("the app's own stay, a list or a function of the request", async () => {
    const own = ["https://*.example.org", "myapp://"];
    expect(world({ trustedOrigins: own }, [APP]).options.trustedOrigins).toEqual([...own, APP]);
    expect(own).toHaveLength(2);
    const asked: unknown[] = [];
    const of = world({ trustedOrigins: async (request) => (asked.push(request), own) }, [APP]).options.trustedOrigins as (r?: Request) => Promise<string[]>;
    const request = new Request(BASE);
    expect([await of(request), await of(undefined), asked]).toEqual([[...own, APP], [...own, APP], [request, undefined]]);
    expect(await (world({ trustedOrigins: (() => undefined) as never }, [APP]).options.trustedOrigins as () => Promise<string[]>)()).toEqual([APP]);
  });
});

describe.each([
  ["a config without a list", {}],
  ["a config with one", { trustedOrigins: ["https://own.example.org"] }],
  ["a config with a function", { trustedOrigins: () => ["https://own.example.org"] }],
] as [string, Partial<BetterAuthOptions>][])("%s", (_, config) => {
  it("an origin of the list may call with the session's cookie; no other", async () => {
    const [before, after] = [world(config), world(config, [APP])];
    for (const w of [before, after]) await w.signUp();
    const update = async (w: typeof before, origin: string) => (await w.call("/update-user", { name: "B" }, { origin })).code ?? "ok";
    expect([await update(before, APP), await update(after, APP)]).toEqual(["INVALID_ORIGIN", "ok"]);
    for (const origin of [EVIL, `${APP}.evil.com`, `${APP}:8443`, "http://app.example.com", "https://xapp.example.com", "null"])
      expect([origin, await update(after, origin)]).toEqual([origin, await update(before, origin)]);
    expect(await update(after, EVIL)).toBe("INVALID_ORIGIN");
    expect(await update(after, BASE)).toBe("ok");
  });

  it("and be redirected to (`callbackURL`, `redirectTo`); no other", async () => {
    const [before, after] = [world(config), world(config, [APP])];
    const to = async (w: typeof before, url: string) => (await w.call("/sign-in/email", { email: "a@b.com", password, callbackURL: url }, { origin: BASE })).code;
    const reset = async (w: typeof before, url: string) => (await w.call("/request-password-reset", { email: "a@b.com", redirectTo: url }, { origin: BASE })).code ?? "ok";
    expect([await to(before, `${APP}/in`), await to(after, `${APP}/in`)]).toEqual(["INVALID_CALLBACK_URL", "INVALID_EMAIL_OR_PASSWORD"]);
    expect([await reset(before, `${APP}/in`), await reset(after, `${APP}/in`)]).toEqual(["INVALID_REDIRECT_URL", "ok"]);
    for (const url of [`${EVIL}/in`, `${APP}.evil.com/in`, `${APP}@evil.com/in`, `${APP}:8443/in`, "http://app.example.com/in", "//evil.com", "javascript:alert(1)", "myapp://in"]) {
      expect([url, await to(after, url)]).toEqual([url, "INVALID_CALLBACK_URL"]);
      expect([url, await reset(after, url)]).toEqual([url, "INVALID_REDIRECT_URL"]);
    }
  });
});

it("the cookies are the same, and no answer has a CORS header", async () => {
  const [before, after] = [world(), world({}, [APP])];
  const shape = (list: string[]) => list.map((c) => c.replace(/=[^;]*/, "="));
  const cookies = shape(await after.signUp());
  expect(cookies).toEqual(shape(await before.signUp()));
  expect(cookies.length).toBeGreaterThan(1);
  for (const c of cookies) expect(c).toMatch(/^__Secure-acme\..*HttpOnly.*SameSite=Lax/i);
  for (const path of ["/get-session", "/token", "/jwks", "/nope"]) {
    const cors = async (w: typeof before) => [...(await w.call(path, undefined, { origin: APP })).res.headers].filter(([k]) => k.startsWith("access-control"));
    // (`access-control-expose-headers` is the bearer plugin's; alone it opens nothing.)
    expect(await cors(after)).toEqual(await cors(before));
    expect((await cors(after)).map(([k]) => k)).not.toContain("access-control-allow-origin");
  }
  const preflight = await after.auth.handler(new Request(`${BASE}/api/auth/get-session`, { method: "OPTIONS", headers: { origin: APP, "access-control-request-method": "GET" } }));
  expect([preflight.status, preflight.headers.get("access-control-allow-origin")]).toEqual([404, null]);
});
