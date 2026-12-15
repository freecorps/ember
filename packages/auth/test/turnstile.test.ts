/**
 * Turnstile on the auth routes (ember.json `auth.turnstile`), with the documented test secrets
 * (https://developers.cloudflare.com/turnstile/troubleshooting/testing/) and the dummy token `XXXX.DUMMY.TOKEN.XXXX`
 * the test site keys produce. Siteverify is the local fake of `siteverify-fake.ts` (#265: no outbound request, so a
 * network problem cannot fail the suite); `EMBER_LIVE_TURNSTILE=1` runs the same tests against Cloudflare's live
 * endpoint. Siteverify out of reach (unreachable, past the timeout, an error status) is always the fake.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuthConfig } from "../src/index.ts";
import { TURNSTILE_SITEVERIFY_URL, TURNSTILE_VERIFY_TIMEOUT_MS } from "../src/turnstile.ts";
import { emberAuth } from "../src/worker.ts";
import config from "./auth.config.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { DUMMY_TOKEN as TOKEN, FAIL, installFakeSiteverify, liveTurnstile, PASS, SPENT, type FakeSiteverify, type SiteverifyMode } from "./siteverify-fake.ts";

const password = "correct horse battery staple";
/** Not a test secret, and no production one either. */
const UNKNOWN_SECRET = "0x4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const LIVE = liveTurnstile(env as { EMBER_LIVE_TURNSTILE?: string });

/** The fake siteverify of the running test (null when `EMBER_LIVE_TURNSTILE=1`). */
let fake: FakeSiteverify | null = null;
beforeEach(() => {
  fake = LIVE ? null : installFakeSiteverify();
});
afterEach(() => {
  const f = fake;
  fake = null;
  f?.restore();
  // No outbound request but siteverify's (#265).
  if (f) expect(f.unexpected).toEqual([]);
});
/** The siteverify calls the gate made (unknown live: the assertions on them run against the fake only). */
const siteverifyCalls = () => fake?.calls;

// Worker side only: the Auth DO behind the AUTH binding is the test Worker's (the gate never reaches it on rejection).
const gated = (
  secret: string | null,
  turnstile: Parameters<typeof emberAuth>[1]["turnstile"] = true,
  basePath?: { basePath: string | undefined },
) => {
  const e = { ...(env as unknown as Record<string, unknown>), ...(secret ? { TURNSTILE_SECRET_KEY: secret } : {}) };
  const resolved = basePath ? resolveAuthConfig(config, e) : null;
  const auth = emberAuth(resolved ? ({ ...resolved, basePath: basePath!.basePath } as typeof resolved) : config, { project: "acme", turnstile, env: e });
  const call = async (path: string, body?: unknown, token?: string) => {
    const headers = new Headers({ origin: ORIGIN, "cf-connecting-ip": "203.0.113.7" });
    if (body !== undefined) headers.set("content-type", "application/json");
    if (token) headers.set("x-captcha-response", token);
    const res = (await auth.fetch(new Request(`${ORIGIN}${path}`, { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), e))!;
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json };
  };
  /** The raw answer of the Worker's auth handler: null when the path is not the Auth DO's (the app serves it). */
  const raw = (path: string, method = "GET") => auth.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN, "cf-connecting-ip": "203.0.113.7" } }), e);
  return { auth, call, raw };
};

/** An empty `workerStats()` (every counter at 0): a refused captcha reaches none of them. */
const NO_WORK = {
  workerHashes: 0,
  workerVerifies: 0,
  refreshes: 0,
  refreshFallbacks: {
    "api-key": 0,
    "bad-grant": 0,
    "claims-version": 0,
    "client-fresh": 0,
    "cookie-cache": 0,
    "cookie-cache-missing": 0,
    "do-disabled": 0,
    error: 0,
    expired: 0,
    "feed-epoch": 0,
    "feed-floor": 0,
    "feed-stale": 0,
    "iat-behind": 0,
    invalidated: 0,
    "no-grant": 0,
    "no-issuer": 0,
    "no-key": 0,
    "no-token": 0,
    reconfirm: 0,
    "slide-due": 0,
    spilled: 0,
    "token-mismatch": 0,
  },
  feedReads: { colo: 0, do: 0 },
  admissionHeld: 0,
  claimsDrift: 0,
  // /get-session served in the Worker (#217 Q12): /token's reasons and its own four.
  getSessions: 0,
  getSessionFallbacks: {
    "api-key": 0,
    "bad-grant": 0,
    "claims-version": 0,
    "client-fresh": 0,
    "cookie-cache": 0,
    "cookie-cache-missing": 0,
    "do-disabled": 0,
    error: 0,
    expired: 0,
    "feed-epoch": 0,
    "feed-floor": 0,
    "feed-stale": 0,
    "iat-behind": 0,
    invalidated: 0,
    "no-grant": 0,
    "no-issuer": 0,
    "no-key": 0,
    "no-token": 0,
    reconfirm: 0,
    "slide-due": 0,
    spilled: 0,
    "token-mismatch": 0,
    "no-body": 0,
    off: 0,
    method: 0,
    query: 0,
  },
};

describe("auth.turnstile (Better Auth captcha, provider cloudflare-turnstile)", () => {
  it("sign-up without a token is 400 MISSING_RESPONSE and costs no password hash", async () => {
    const { auth, call } = gated(PASS);
    const r = await call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" });
    expect(r).toMatchObject({ status: 400, json: { code: "MISSING_RESPONSE" } });
    expect(auth.workerStats().workerHashes).toBe(0);
    // No token, no siteverify call.
    if (fake) expect(fake.calls).toEqual([]);
  });

  it("the always-pass test secret lets sign-up and sign-in through with the dummy token", async () => {
    const { call } = gated(PASS);
    const email = `t-${rnd()}@vip.test`;
    const up = await call("/api/auth/sign-up/email", { email, password, name: "T" }, TOKEN);
    expect(up.status).toBe(200);
    expect(up.json.user.email).toBe(email);
    // One siteverify call: the secret, the request's token and the client's address (cf-connecting-ip).
    if (fake) expect(fake.calls).toEqual([{ secret: PASS, response: TOKEN, remoteip: "203.0.113.7" }]);
    expect((await call("/api/auth/sign-in/email", { email, password })).json.code).toBe("MISSING_RESPONSE");
    const inn = await call("/api/auth/sign-in/email", { email, password }, TOKEN);
    expect(inn.status).toBe(200);
  });

  it("the always-fail and token-spent test secrets are 403 VERIFICATION_FAILED", async () => {
    for (const secret of [FAIL, SPENT]) {
      const { auth, call } = gated(secret);
      const r = await call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" }, TOKEN);
      expect(r).toMatchObject({ status: 403, json: { code: "VERIFICATION_FAILED" } });
      expect((await call("/api/auth/sign-in/email", { email: "a@b.test", password }, TOKEN)).status).toBe(403);
      // Every counter, the Worker refresh's too (#217 b5): a refused captcha reaches none of them.
      expect(auth.workerStats()).toEqual(NO_WORK);
    }
  });

  it("other routes are not gated; custom endpoints replace the defaults", async () => {
    const { call } = gated(FAIL);
    expect((await call("/api/auth/get-session")).status).toBe(200);
    const custom = gated(FAIL, { endpoints: ["/sign-in/email"] });
    expect((await custom.call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" })).status).toBe(200);
    expect((await custom.call("/api/auth/sign-in/email", { email: "a@b.test", password }, TOKEN)).status).toBe(403);
  });

  it("custom endpoints are gated whatever the method (a GET endpoint too); CORS preflights pass", async () => {
    const custom = gated(FAIL, { endpoints: ["/get-session"] });
    expect(await custom.call("/api/auth/get-session")).toMatchObject({ status: 400, json: { code: "MISSING_RESPONSE" } });
    expect((await custom.call("/api/auth/get-session", undefined, TOKEN)).status).toBe(403);
    const pre = await custom.auth.fetch(
      new Request(`${ORIGIN}/api/auth/get-session`, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "GET" } }),
      { ...(env as unknown as Record<string, unknown>), TURNSTILE_SECRET_KEY: FAIL },
    );
    expect(pre?.status).not.toBe(400);
    expect(pre?.status).not.toBe(403);
  });

  it("an expectedAction the token was not minted for is rejected", async () => {
    const { call } = gated(PASS, { expectedAction: "signup" });
    expect((await call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" }, TOKEN)).status).toBe(403);
  });

  it("without TURNSTILE_SECRET_KEY the protected routes fail closed (500 CAPTCHA_NOT_CONFIGURED)", async () => {
    const { call } = gated(null);
    expect(await call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" }, TOKEN)).toMatchObject({ status: 500, json: { code: "CAPTCHA_NOT_CONFIGURED" } });
    expect((await call("/api/auth/get-session")).status).toBe(200);
    if (fake) expect(fake.calls).toEqual([]);
  });

  it("refuses a captcha() plugin in auth.config.ts next to auth.turnstile", () => {
    const base = resolveAuthConfig(config, {});
    const withPlugin = { ...base, plugins: [...(base.plugins ?? []), { id: "captcha" }] } as typeof base;
    expect(() => emberAuth(withPlugin, { project: "acme", turnstile: true })).toThrow(/mutually exclusive/);
  });
});

describe(`siteverify (${LIVE ? "Cloudflare's live endpoint" : "the local fake"}): the documented test-secret answers`, () => {
  // What the tests above rely on. Live, this is the check that Cloudflare still answers as the fake does.
  it("pass, fail, spent, a missing token, an unknown secret; the dummy token and any other token alike", async () => {
    const verify = async (secret: string, response: string) => {
      const res = await fetch(TURNSTILE_SITEVERIFY_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret, response, remoteip: "203.0.113.7" }) });
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      const a = (await res.json()) as { success: boolean; "error-codes": string[]; hostname?: string; action?: string };
      return { status: res.status, success: a.success, codes: a["error-codes"], ...(a.success ? { hostname: a.hostname, action: a.action ?? "" } : {}) };
    };
    const passed = { status: 200, success: true, codes: [], hostname: "example.com", action: "" };
    for (const token of [TOKEN, "not-the-dummy-token"]) {
      expect(await verify(PASS, token)).toEqual(passed);
      expect(await verify(FAIL, token)).toEqual({ status: 200, success: false, codes: ["invalid-input-response"] });
      expect(await verify(SPENT, token)).toEqual({ status: 200, success: false, codes: ["timeout-or-duplicate"] });
    }
    for (const secret of [PASS, FAIL, SPENT]) expect(await verify(secret, "")).toEqual({ status: 200, success: false, codes: ["missing-input-response"] });
    expect(await verify(UNKNOWN_SECRET, TOKEN)).toEqual({ status: 400, success: false, codes: ["invalid-input-secret"] });
  });

  it("a secret siteverify does not know (HTTP 400): the protected routes fail closed, 500 UNKNOWN_ERROR", async () => {
    const { auth, call } = gated(UNKNOWN_SECRET);
    expect(await call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" }, TOKEN)).toMatchObject({ status: 500, json: { code: "UNKNOWN_ERROR" } });
    expect(auth.workerStats()).toEqual(NO_WORK);
  });
});

describe("siteverify out of reach: the protected routes fail closed (500 UNKNOWN_ERROR, Better Auth's)", () => {
  /** The fake in `mode`, live runs included (a failure is never Cloudflare's to produce on demand). */
  const outOfReach = (mode: SiteverifyMode) => {
    fake?.restore();
    fake = installFakeSiteverify(mode);
    return fake;
  };
  const signUp = (call: ReturnType<typeof gated>["call"]) => call("/api/auth/sign-up/email", { email: `t-${rnd()}@vip.test`, password, name: "T" }, TOKEN);

  it("unreachable (the request throws): 500, no account, one attempt, never retried", async () => {
    const f = outOfReach("unreachable");
    const { auth, call } = gated(PASS);
    expect(await signUp(call)).toMatchObject({ status: 500, json: { code: "UNKNOWN_ERROR" } });
    expect(f.calls).toHaveLength(1);
    expect(auth.workerStats()).toEqual(NO_WORK);
    // The same request goes through once siteverify answers again: the 500 was the outage's, not a stuck state.
    f.mode = "contract";
    expect((await signUp(call)).status).toBe(200);
  });

  it("an error status or a body that is not an answer: 500", async () => {
    for (const mode of [{ status: 503 }, { status: 500, body: JSON.stringify({ success: true }) }, { status: 200, body: "" }] satisfies SiteverifyMode[]) {
      const f = outOfReach(mode);
      const { auth, call } = gated(PASS);
      expect([mode, await signUp(call)]).toMatchObject([mode, { status: 500, json: { code: "UNKNOWN_ERROR" } }]);
      expect(f.calls).toHaveLength(1);
      expect(auth.workerStats().workerHashes).toBe(0);
    }
  });

  it(`no answer: aborted after ${TURNSTILE_VERIFY_TIMEOUT_MS} ms, then 500`, async () => {
    const f = outOfReach("hang");
    // The gate's own bound (`AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS)`), fired by the test instead of waiting 10 s.
    const timers: Array<{ ms: number; controller: AbortController }> = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      timers.push({ ms, controller });
      return controller.signal;
    });
    try {
      const { auth, call } = gated(PASS);
      let settled = false;
      const pending = signUp(call).finally(() => (settled = true));
      await vi.waitFor(() => expect(f.calls).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(settled).toBe(false);
      expect(timers.map((t) => t.ms)).toEqual([TURNSTILE_VERIFY_TIMEOUT_MS]);
      timers[0]!.controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      expect(await pending).toMatchObject({ status: 500, json: { code: "UNKNOWN_ERROR" } });
      expect(auth.workerStats().workerHashes).toBe(0);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("basePath (#293): an empty one is Better Auth's default", () => {
  const signUp = (g: ReturnType<typeof gated>, path: string, token?: string) => g.call(path, { email: `t-${rnd()}@vip.test`, password, name: "T" }, token);

  it("an empty basePath sends only /api/auth/* to the Auth DO, and Turnstile still guards its paths", async () => {
    for (const basePath of ["", undefined]) {
      const g = gated(FAIL, true, { basePath });
      // Not the Auth DO's: the app serves them (null), as Better Auth's router would not.
      for (const path of ["/", "/other", "/sign-up/email", "/api/authx/sign-up/email"]) expect([basePath, path, await g.raw(path)]).toEqual([basePath, path, null]);
      expect([basePath, await g.raw("/other", "POST")]).toEqual([basePath, null]);
      expect((await g.call("/api/auth/get-session")).status).toBe(200);
      expect(await signUp(g, "/api/auth/sign-up/email")).toMatchObject({ status: 400, json: { code: "MISSING_RESPONSE" } });
      expect(await signUp(g, "/api/auth/sign-up/email", TOKEN)).toMatchObject({ status: 403, json: { code: "VERIFICATION_FAILED" } });
      expect(g.auth.workerStats().workerHashes).toBe(0);
    }
  });

  it("a custom basePath is unchanged: its own paths only, gated", async () => {
    const g = gated(FAIL, true, { basePath: "/auth" });
    for (const path of ["/api/auth/sign-up/email", "/api/auth/get-session", "/other", "/"]) expect([path, await g.raw(path)]).toEqual([path, null]);
    expect(await signUp(g, "/auth/sign-up/email")).toMatchObject({ status: 400, json: { code: "MISSING_RESPONSE" } });
    expect(await signUp(g, "/auth/sign-up/email", TOKEN)).toMatchObject({ status: 403, json: { code: "VERIFICATION_FAILED" } });
  });
});
