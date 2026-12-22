/**
 * Unit and parity tests for the early rate-limit check (#288):
 * - `earlyRateLimitCheck` matches Better Auth's own `onRequestRateLimit` on rules, IP resolution (IPv4, IPv6 /64,
 *   `cf-connecting-ip`, `no-trusted-ip`, `disableIpTracking`), `customRules` (object, glob, function, `false`),
 *   plugin rules, `disabledPaths`, `rateLimit.enabled: false`, and every storage backend;
 * - `preparePasswordPlan` checks the limiter before starting any scrypt work (verify, hash-only, hash+verify,
 *   missing lookup key, N > 1 redirect `alreadyChecked`, and gradual-deploy fallback against older DOs).
 */
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { username } from "better-auth/plugins";
import { describe, expect, it, vi } from "vitest";
import { defineAuth } from "../../src/index.ts";
import { resolveAuthOptions, type PasswordHooks } from "../../src/options.ts";
import { precheckForStub, preparePasswordPlan, type CredentialLookup, type RateLimitRequest } from "../../src/password.ts";
import { DEFAULT_SPECIAL_RULES, earlyRateLimitCheck, serializedRateLimitResponse, wildcardMatch, type EarlyRateLimitContext } from "../../src/rate-limit-check.ts";
import { localConsume, type RateLimitContext, type RateLimitRule } from "../../src/shards/rate-limit.ts";

const ORIGIN = "https://app.test";
const SECRET = "test-secret-test-secret-test-secret-0123456789";

function makeHasher() {
  const calls = { hash: 0, verify: 0 };
  const hasher: PasswordHooks = {
    hash: async (pw) => {
      calls.hash++;
      return `h:${pw}`;
    },
    verify: async ({ hash, password }) => {
      calls.verify++;
      return hash === `h:${password}`;
    },
  };
  return { hasher, calls };
}

const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("wildcardMatch parity with Better Auth", () => {
  it("matches exact, *, **, ? and escaped characters", () => {
    expect(wildcardMatch("/sign-in/*", "/sign-in/email")).toBe(true);
    expect(wildcardMatch("/sign-in/*", "/sign-in/email/extra")).toBe(false);
    expect(wildcardMatch("/sign-in/**", "/sign-in/email/extra")).toBe(true);
    expect(wildcardMatch("/**", "/")).toBe(true);
    expect(wildcardMatch("/**", "/sign-in/email")).toBe(true);
    expect(wildcardMatch("/**", "/a/b/c")).toBe(true);
    expect(wildcardMatch("/a?c", "/abc")).toBe(true);
    expect(wildcardMatch("/a?c", "/a/c")).toBe(false);
    expect(wildcardMatch("/a\\*b", "/a*b")).toBe(true);
    expect(wildcardMatch("/a\\*b", "/axb")).toBe(false);
  });
});

describe("earlyRateLimitCheck parity against Better Auth", () => {
  async function makeWorld(config: Parameters<typeof defineAuth>[0] = {}, routable: (req: Request) => boolean = () => true) {
    const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [], jwks: [], rateLimit: [] };
    const options = resolveAuthOptions(defineAuth({ emailAndPassword: { enabled: true }, ...config }), {
      project: "p",
      baseURL: ORIGIN,
      secret: SECRET,
      database: memoryAdapter(db),
      routable,
    });
    const auth = betterAuth(options);
    const ctx = (await auth.$context) as unknown as EarlyRateLimitContext & RateLimitContext;
    const consume = localConsume(ctx);
    return { db, auth, ctx, consume };
  }

  it("matches Better Auth's 429 status, statusText, headers and JSON body exactly", async () => {
    const w = await makeWorld();
    const ip = "198.51.100.10";
    // Better Auth's default special rule for /sign-in/email: 3 per 10 s.
    for (let i = 0; i < 3; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toBeNull();
    }
    const early = await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume);
    expect(early).not.toBeNull();
    expect(early).not.toBe("memory");
    if (!early || early === "memory") throw new Error("expected 429");

    // Compare against Better Auth's own handler on the very same saturated bucket.
    const ba = await w.auth.handler(jsonPost("/sign-in/email", { email: "a@b.test", password: "pw" }, { "cf-connecting-ip": ip, origin: ORIGIN }));
    expect(early.status).toBe(ba.status);
    expect(early.statusText).toBe(ba.statusText);
    expect(early.body).toBe(await ba.text());
    expect(new Headers(early.headers).get("content-type")).toBe(ba.headers.get("content-type"));
    const earlyRetry = Number(new Headers(early.headers).get("x-retry-after"));
    const baRetry = Number(ba.headers.get("x-retry-after"));
    expect(earlyRetry).toBeGreaterThan(0);
    expect(earlyRetry).toBeLessThanOrEqual(10);
    expect(Math.abs(earlyRetry - baRetry)).toBeLessThanOrEqual(1);
  });

  // #497, the security review's m1: the rule is read at each request, so the prune must not use the window it had at boot.
  it.each(["the Auth DO's early check", "Better Auth's handler"])("a rule whose window grows keeps its rows when another key prunes: %s", async (via) => {
    const rule = { window: 60, max: 1 };
    const [slow, fast] = ["198.51.100.41", "198.51.100.42"];
    const w = await makeWorld({ rateLimit: { customRules: { "/sign-in/email": rule, "/sign-in/username": { window: 10, max: 5 } } }, plugins: [username()] });
    const status = async (ip: string) => {
      // The other key has its own rule: a limiter learns a longer window from the rule it counts.
      const request = jsonPost(ip === slow ? "/sign-in/email" : "/sign-in/username", { email: "a@b.test", password: "pw" }, { "cf-connecting-ip": ip, origin: ORIGIN });
      if (via === "Better Auth's handler") return (await w.auth.handler(request)).status;
      const r = await earlyRateLimitCheck(request, w.ctx, w.consume);
      return r === null || r === "memory" ? r : r.status;
    };
    const age = (ip: string, seconds: number) => {
      const row = w.db.rateLimit!.find((r) => String(r.key).includes(ip))!;
      row.lastRequest = Number(row.lastRequest) - seconds * 1000;
    };
    await status(slow);
    await status(fast);
    rule.window = 3600;
    age(slow, 120);
    age(fast, 60);
    // The fast key's window is over: it counts again, and prunes.
    expect(await status(fast)).not.toBe(429);
    expect(await status(slow)).toBe(429);
  });

  it("normalizes IPv6 addresses to the default /64 (same bucket across host bits)", async () => {
    const w = await makeWorld();
    for (let i = 1; i <= 3; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": `2001:db8:abcd:1::${i}` }), w.ctx, w.consume)).toBeNull();
    }
    const blocked = await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": "2001:db8:abcd:1::ff" }), w.ctx, w.consume);
    expect(blocked).toMatchObject({ status: 429 });
    // Another /64 is unaffected.
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": "2001:db8:abcd:2::1" }), w.ctx, w.consume)).toBeNull();
  });

  it("ignores client-chosen x-forwarded-for and falls back to no-trusted-ip when cf-connecting-ip is absent", async () => {
    // Better Auth's getIP uses 127.0.0.1 in NODE_ENV=test, so either way x-forwarded-for is ignored and all requests share one bucket.
    const w = await makeWorld();
    for (let i = 1; i <= 3; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "x-forwarded-for": `203.0.113.${i}` }), w.ctx, w.consume)).toBeNull();
    }
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "x-forwarded-for": "203.0.113.99" }), w.ctx, w.consume)).toMatchObject({ status: 429 });
  });

  it("honors rateLimit.enabled: false and disableIpTracking: true", async () => {
    const off = await makeWorld({ rateLimit: { enabled: false } });
    const spy = vi.fn(off.consume);
    for (let i = 0; i < 6; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": "198.51.100.1" }), off.ctx, spy)).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();

    const noIp = await makeWorld({ advanced: { ipAddress: { disableIpTracking: true } } });
    const spy2 = vi.fn(noIp.consume);
    for (let i = 0; i < 6; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": "198.51.100.1" }), noIp.ctx, spy2)).toBeNull();
    }
    expect(spy2).not.toHaveBeenCalled();
  });

  it("honors customRules: object, glob, false exemption, and async function reading headers/body", async () => {
    const w = await makeWorld({
      rateLimit: {
        customRules: {
          "/sign-in/email": { window: 10, max: 2 },
          "/sign-up/*": false,
          "/change-password": async (req) => {
            const body = (await req.clone().json().catch(() => ({}))) as { tight?: boolean };
            return body.tight ? { window: 10, max: 1 } : { window: 10, max: 5 };
          },
        },
      },
    });
    const ip = "198.51.100.20";
    // /sign-in/email: max 2
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toBeNull();
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toBeNull();
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toMatchObject({ status: 429 });

    // /sign-up/*: false (exempt)
    for (let i = 0; i < 5; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-up/email", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toBeNull();
    }

    // /change-password: function inspecting body -> max 1 when tight: true
    expect(await earlyRateLimitCheck(jsonPost("/change-password", { tight: true }, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toBeNull();
    expect(await earlyRateLimitCheck(jsonPost("/change-password", { tight: true }, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toMatchObject({ status: 429 });
  });

  it("honors plugin rateLimit rules, disabledPaths, customStorage, secondary-storage, and memory fallback", async () => {
    const plugin: BetterAuthPlugin = {
      id: "custom-rl-plugin",
      rateLimit: [{ pathMatcher: (p) => p === "/reset-password", window: 10, max: 1 }],
    };
    const w = await makeWorld({ plugins: [plugin] });
    const ip = "198.51.100.30";
    expect(await earlyRateLimitCheck(jsonPost("/reset-password", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toBeNull();
    expect(await earlyRateLimitCheck(jsonPost("/reset-password", {}, { "cf-connecting-ip": ip }), w.ctx, w.consume)).toMatchObject({ status: 429 });

    const dis = await makeWorld({ disabledPaths: ["/sign-in/email"] });
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), dis.ctx, dis.consume)).toMatchObject({ status: 404, body: "Not Found" });

    const mem = await makeWorld({ rateLimit: { storage: "memory" } });
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), mem.ctx, mem.consume)).toBe("memory");

    const seen: Array<{ key: string; rule: RateLimitRule }> = [];
    const custom = await makeWorld({
      rateLimit: {
        customStorage: {
          async consume(key, rule) {
            seen.push({ key, rule });
            return seen.length <= 1 ? { allowed: true, retryAfter: null } : { allowed: false, retryAfter: 7 };
          },
        },
      },
    });
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), custom.ctx, custom.consume)).toBeNull();
    const refused = await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), custom.ctx, custom.consume);
    expect(refused).toMatchObject({ status: 429 });
    expect(new Headers((refused as { headers: [string, string][] }).headers).get("x-retry-after")).toBe("7");

    let count = 0;
    const secAuth = betterAuth(
      resolveAuthOptions(
        {
          emailAndPassword: { enabled: true },
          rateLimit: { storage: "secondary-storage" },
          secondaryStorage: {
            get: async () => null,
            set: async () => {},
            delete: async () => {},
            increment: async () => ++count,
          },
        } as never,
        { project: "p", baseURL: ORIGIN, secret: SECRET, database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], rateLimit: [] }), routable: () => true },
      ),
    );
    const secCtx = (await secAuth.$context) as unknown as EarlyRateLimitContext;
    // `secondaryStorage.increment` counts, never the database consume (Mira 4933813038: that it is not called is the point).
    const unused = async (): Promise<never> => {
      throw new Error("the database consume must not run under secondary-storage");
    };
    for (let i = 0; i < 3; i++) {
      expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), secCtx, unused)).toBeNull();
    }
    expect(await earlyRateLimitCheck(jsonPost("/sign-in/email", {}, { "cf-connecting-ip": ip }), secCtx, unused)).toMatchObject({ status: 429 });
    expect(count).toBe(4);
  });

  it("DEFAULT_SPECIAL_RULES covers Better Auth's password/email special paths", () => {
    for (const p of ["/sign-in/email", "/sign-in/username", "/sign-up/email", "/change-password", "/change-email"]) {
      const r = DEFAULT_SPECIAL_RULES.find((x) => x.pathMatcher(p));
      expect(r, p).toMatchObject({ window: 10, max: 3 });
    }
    for (const p of ["/request-password-reset", "/send-verification-email", "/forget-password", "/email-otp/send-verification-otp", "/email-otp/request-password-reset"]) {
      const r = DEFAULT_SPECIAL_RULES.find((x) => x.pathMatcher(p));
      expect(r, p).toMatchObject({ window: 60, max: 3 });
    }
  });
});

describe("preparePasswordPlan with early rate-limit precheck", () => {
  const refused429 = () => {
    const r = serializedRateLimitResponse(9);
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers: r.headers });
  };

  it("verify path (/sign-in/email): 429 skips scrypt and returns exact response; allowed sets rateLimitChecked", async () => {
    const { hasher, calls } = makeHasher();
    const lookup = vi.fn(async (_by: CredentialLookup) => "h:pw");

    const denied = await preparePasswordPlan(jsonPost("/sign-in/email", { email: "a@b.test", password: "pw" }), "/sign-in/email", hasher, lookup, undefined, {
      lookupWithRateLimit: async () => ({ response: refused429() }),
    });
    expect(denied.response?.status).toBe(429);
    expect(denied.plan).toBeUndefined();
    expect(calls).toEqual({ hash: 0, verify: 0 });
    expect(lookup).not.toHaveBeenCalled();

    const allowed = await preparePasswordPlan(jsonPost("/sign-in/email", { email: "a@b.test", password: "pw" }), "/sign-in/email", hasher, lookup, undefined, {
      lookupWithRateLimit: async () => ({ hash: "h:pw", rateLimitChecked: true }),
    });
    expect(allowed.response).toBeUndefined();
    expect(allowed.plan).toEqual({ hashes: [], verdicts: [{ hash: "h:pw", password: "pw", ok: true }], rateLimitChecked: true });
    expect(calls).toEqual({ hash: 0, verify: 1 });
  });

  it("hash-only path (/sign-up/email): 429 skips scrypt; allowed sets rateLimitChecked", async () => {
    const { hasher, calls } = makeHasher();
    const lookup = vi.fn(async () => null);

    const denied = await preparePasswordPlan(jsonPost("/sign-up/email", { email: "a@b.test", password: "pw", name: "A" }), "/sign-up/email", hasher, lookup, undefined, {
      checkRateLimit: async () => ({ response: refused429() }),
    });
    expect(denied.response?.status).toBe(429);
    expect(calls).toEqual({ hash: 0, verify: 0 });

    const allowed = await preparePasswordPlan(jsonPost("/sign-up/email", { email: "a@b.test", password: "pw", name: "A" }), "/sign-up/email", hasher, lookup, undefined, {
      checkRateLimit: async () => ({ rateLimitChecked: true }),
    });
    expect(allowed.response).toBeUndefined();
    expect(allowed.plan).toEqual({ hashes: [["pw", "h:pw"]], verdicts: [], rateLimitChecked: true });
    expect(calls).toEqual({ hash: 1, verify: 0 });
  });

  it("hash+verify path (/change-password): 429 skips BOTH newPassword hash and currentPassword verify", async () => {
    const { hasher, calls } = makeHasher();
    const lookup = vi.fn(async () => "h:old");

    const denied = await preparePasswordPlan(jsonPost("/change-password", { currentPassword: "old", newPassword: "new" }), "/change-password", hasher, lookup, undefined, {
      lookupWithRateLimit: async () => ({ response: refused429() }),
    });
    expect(denied.response?.status).toBe(429);
    expect(calls).toEqual({ hash: 0, verify: 0 });

    const allowed = await preparePasswordPlan(jsonPost("/change-password", { currentPassword: "old", newPassword: "new" }), "/change-password", hasher, lookup, undefined, {
      lookupWithRateLimit: async () => ({ hash: "h:old", rateLimitChecked: true }),
    });
    expect(allowed.response).toBeUndefined();
    expect(allowed.plan).toEqual({
      hashes: [["new", "h:new"]],
      verdicts: [{ hash: "h:old", password: "old", ok: true }],
      rateLimitChecked: true,
    });
    expect(calls).toEqual({ hash: 1, verify: 1 });
  });

  it("verify path with missing lookup key still checks rate limit before running the dummy hash", async () => {
    const { hasher, calls } = makeHasher();
    const lookup = vi.fn(async () => null);
    const checkRateLimit = vi.fn(async (_rl: RateLimitRequest) => ({ response: refused429() }));

    const denied = await preparePasswordPlan(jsonPost("/sign-in/email", { password: "pw" }), "/sign-in/email", hasher, lookup, undefined, { checkRateLimit });
    expect(denied.response?.status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledTimes(1);
    expect(calls).toEqual({ hash: 0, verify: 0 });
  });

  it("alreadyChecked skips precheck (no double counting across N > 1 redirects) and keeps rateLimitChecked", async () => {
    const { hasher, calls } = makeHasher();
    const lookup = vi.fn(async () => "h:pw");
    const lookupWithRateLimit = vi.fn(async () => ({ hash: "h:pw", rateLimitChecked: true }));

    const res = await preparePasswordPlan(jsonPost("/sign-in/email", { email: "a@b.test", password: "pw" }), "/sign-in/email", hasher, lookup, undefined, {
      alreadyChecked: true,
      lookupWithRateLimit,
    });
    expect(lookupWithRateLimit).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(res.plan?.rateLimitChecked).toBe(true);
    expect(calls).toEqual({ hash: 0, verify: 1 });
  });

  it("precheckForStub falls back cleanly against an older Auth DO (gradual deploy)", async () => {
    const oldStub = {
      credentialHash: async () => "h:pw",
      rateLimitCheck: async () => {
        throw new TypeError('The RPC receiver does not implement the method "rateLimitCheck"');
      },
    };
    const p = precheckForStub(oldStub);
    expect(await p.lookupWithRateLimit!({ email: "a@b.test" }, { url: `${ORIGIN}/api/auth/sign-in/email`, method: "POST", headers: [] })).toEqual({
      hash: "h:pw",
      rateLimitChecked: false,
    });
    expect(await p.checkRateLimit!({ url: `${ORIGIN}/api/auth/sign-up/email`, method: "POST", headers: [] })).toEqual({
      rateLimitChecked: false,
    });
  });
});
