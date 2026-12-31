/**
 * The limiter's bucket on a route with path parameters (#291): Better Auth keys it on the path as it came, so each value of
 * a parameter was a bucket and a row of its own, never refused. `resolveAuthOptions` with `routePattern` (the Auth DO)
 * keys it on the route's pattern. Real `betterAuth` over the memory adapter; `test/rate-limit.test.ts` has the real object.
 */
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { defineAuth } from "../../src/index.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { earlyRateLimitCheck, type EarlyRateLimitContext } from "../../src/rate-limit-check.ts";
import { authRoutePatterns } from "../../src/routes.ts";
import { localConsume, type RateLimitContext } from "../../src/shards/rate-limit.ts";

const ORIGIN = "https://app.test";
const IP = "203.0.113.9";

async function world(rateLimit: BetterAuthOptions["rateLimit"] = {}) {
  const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [], jwks: [], rateLimit: [] };
  let patterns: ReturnType<typeof authRoutePatterns>;
  let consume: ReturnType<typeof localConsume>;
  const options = resolveAuthOptions(defineAuth({ rateLimit }), {
    project: "p",
    baseURL: ORIGIN,
    secret: "x".repeat(40),
    database: memoryAdapter(db),
    routable: () => true,
    rateLimitStorage: { consume: (key, rule) => consume(key, rule) },
    routePattern: async (path) => patterns(path),
  });
  const auth = betterAuth(options);
  patterns = authRoutePatterns(auth.api as Record<string, unknown>);
  const ctx = (await auth.$context) as unknown as EarlyRateLimitContext & RateLimitContext;
  consume = localConsume(ctx);
  const request = (path: string) => new Request(`${ORIGIN}/api/auth${path}`, { headers: { "cf-connecting-ip": IP } });
  return {
    /** The request's status, 0 for one the limiter let through. */
    get: async (path: string) => ((await auth.handler(request(path))).status === 429 ? 429 : 0),
    early: async (path: string) => earlyRateLimitCheck(request(path), ctx, () => Promise.reject(new Error("not asked: the storage is Ember's"))),
    rows: () => Object.fromEntries(db.rateLimit!.map((r) => [String(r.key), r.count])),
  };
}
const values = (n: number, name = "p") => Array.from({ length: n }, (_, i) => `/callback/${name}${i}`);
const refused = async (get: (path: string) => Promise<number>, paths: string[]) => {
  const out: string[] = [];
  for (const p of paths) if ((await get(p)) === 429) out.push(p);
  return out;
};

describe("a route with path parameters has one bucket (#291)", () => {
  it("50 values from one address write one row, and are refused past the route's max", async () => {
    const w = await world({ window: 60, max: 30 });
    expect(await refused(w.get, values(50))).toEqual(values(50).slice(30));
    expect(w.rows()).toEqual({ [`${IP}|/callback/:id`]: 30 });
    // Another such route has a bucket of its own, and so has a path without parameters.
    expect(await refused(w.get, ["/reset-password/t1", "/reset-password/t2", "/error"])).toEqual([]);
    expect(w.rows()).toEqual({ [`${IP}|/callback/:id`]: 30, [`${IP}|/reset-password/:token`]: 2, [`${IP}|/error`]: 1 });
  });

  it("the check before a password hash counts in the same bucket", async () => {
    const w = await world({ window: 60, max: 2 });
    expect(await w.early("/callback/a")).toBeNull();
    expect(await w.get("/callback/b")).toBe(0);
    expect(await w.early("/callback/c")).toMatchObject({ status: 429 });
    expect(w.rows()).toEqual({ [`${IP}|/callback/:id`]: 2 });
  });

  it("the app's rules match the path as it came: one by name keeps its bucket, a glob's requests count apart, `false` is not counted", async () => {
    const w = await world({
      window: 60,
      max: 4,
      customRules: { "/callback/github": { window: 60, max: 1 }, "/callback/health": false, "/callback/g*": { window: 60, max: 2 } },
    });
    // The rest of the route first: none of it fills the buckets of the app's own, stricter rules.
    expect(await refused(w.get, values(6))).toEqual(["/callback/p4", "/callback/p5"]);
    expect(await refused(w.get, ["/callback/github", "/callback/github"])).toEqual(["/callback/github"]);
    expect(await refused(w.get, values(4, "g"))).toEqual(["/callback/g2", "/callback/g3"]);
    expect(await refused(w.get, Array<string>(8).fill("/callback/health"))).toEqual([]);
    expect(w.rows()).toEqual({ [`${IP}|/callback/:id`]: 4, [`${IP}|/callback/github`]: 1, [`${IP}|/callback/:id /callback/g*`]: 2 });
  });

  it("a storage of the app's own is asked with the same keys", async () => {
    const asked: string[] = [];
    const customStorage = {
      seen: asked,
      async consume(this: { seen: string[] }, key: string) {
        this.seen.push(key);
        return { allowed: true, retryAfter: null };
      },
    };
    const w = await world({ customStorage } as BetterAuthOptions["rateLimit"]);
    await refused(w.get, [...values(3), "/error"]);
    expect(asked).toEqual([...Array<string>(3).fill(`${IP}|/callback/:id`), `${IP}|/error`]);
    expect(w.rows()).toEqual({});
  });
});

describe("authRoutePatterns", () => {
  const api = (...endpoints: Array<[string, string | string[], object?]>) =>
    Object.fromEntries(endpoints.map(([path, method, metadata], i) => [`e${i}`, Object.assign(() => undefined, { path, options: { method, ...(metadata ? { metadata } : {}) } })]));

  it("names the pattern of a route with parameters; a path that an endpoint names, or none serves, has none", () => {
    const of = authRoutePatterns(api(["/callback/:id", ["GET", "POST"]], ["/callback/list", "GET"], ["/a/:x/b/:y", "POST"], ["/ok", "GET"], ["/hidden/:id", "GET", { SERVER_ONLY: true }]));
    expect(of("/callback/p1")).toBe("/callback/:id");
    expect(of("/callback/%2e%7C")).toBe("/callback/:id");
    expect(of("/a/1/b/2")).toBe("/a/:x/b/:y");
    for (const path of ["/callback/list", "/ok", "/callback", "/callback/a/b", "/hidden/1", "/none", "/"]) expect(of(path), path).toBeUndefined();
  });
});
