/**
 * #250 review round 1 (findings 1 & 4): `emberAuthLazy` at N > 1 delivers `opts.shard` (and never leaves client
 * `x-ember-auth-*` routing headers) on every lazy branch:
 * 1. disabled path (`disabledPaths`),
 * 2. no Turnstile / no password work,
 * 3. after Turnstile / no password work,
 * 4. password plan (with and without Turnstile),
 * both with Worker refresh off and with `refresh: { mode: "worker" }`.
 * Also verifies `RefreshPath.send` lets its own `refresh`/`prev` decision win over a loosely-typed `routing` spread.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_ORG_HEADER, ROUTE_KEY_HEADER, ROUTED_SHARD_HEADER, shardOf, taggedRandom, type AuthRouteOptions } from "../../src/routing.ts";
import { RefreshPath, type RefreshStub } from "../../src/refresh/worker-path.ts";

const ORIGIN = "https://app.test";
const PLACE_KEY = "5a".repeat(32);
const SECRET = "lazy-shards-opts-secret-0123456789";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  env: { EMBER_AUTH_SHARDS: "4", EMBER_AUTH_PLACE_KEY: "5a".repeat(32) },
}));

const { defineAuth, authStaticSettings } = await import("../../src/index.ts");
const { emberAuthLazy } = await import("../../src/lazy.ts");
const { emberAuth } = await import("../../src/worker.ts");

interface Call {
  shard: number;
  path: string;
  plan: unknown;
  opts: Record<string, unknown> | undefined;
  headers: Headers;
}

/** Fake 4-shard `AUTH` namespace enforcing the DO's shard self-check (`opts.shard === self`). */
function fakeCluster() {
  const calls: Call[] = [];
  const ns = {
    idFromName: (name: string) => name,
    get: (id: string) => {
      const m = /:(\d+)$/.exec(id);
      const self = m ? Number(m[1]) : 0;
      return {
        async credentialHash() {
          return null;
        },
        async handle(request: Request, plan?: unknown, opts?: Record<string, unknown>) {
          calls.push({ shard: self, path: new URL(request.url).pathname, plan, opts, headers: new Headers(request.headers) });
          if (opts?.shard !== self) {
            return Response.json({ code: "AuthMisrouted", message: `wrong shard opts=${String(opts?.shard)} on ${self}` }, { status: 500 });
          }
          return Response.json({ ok: true, shard: self }, { status: 200 });
        },
      };
    },
  };
  const env = {
    AUTH: ns,
    BETTER_AUTH_SECRET: SECRET,
    EMBER_AUTH_SHARDS: "4",
    EMBER_AUTH_PLACE_KEY: PLACE_KEY,
    TURNSTILE_SECRET_KEY: "test-turnstile-secret",
  } as never;
  return { env, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("emberAuthLazy at N = 4: every lazy branch forwards opts.shard and strips client routing headers (#250)", () => {
  for (const refreshMode of ["off", "worker"] as const) {
    it(`refresh = ${refreshMode}: disabled path, no gate/no password, after Turnstile, and password plan all deliver opts.shard`, async () => {
      const config = defineAuth({
        baseURL: ORIGIN,
        emailAndPassword: { enabled: true },
        disabledPaths: ["/disabled-test"],
        ember: {
          shards: 4,
          ...(refreshMode === "worker" ? { refresh: { mode: "worker" } } : {}),
        },
      });
      const known = authStaticSettings(config)!;
      const base = emberAuthLazy(async () => ({ default: config }), { project: `lazy-${refreshMode}`, static: known });
      const gated = emberAuthLazy(async () => ({ default: config }), {
        project: `lazy-ts-${refreshMode}`,
        static: known,
        turnstile: { endpoints: ["/request-password-reset", "/sign-up/email"] },
      });

      const tok = taggedRandom(2);
      expect(shardOf(tok, 4)).toBe(2);
      const lie = {
        [ROUTED_SHARD_HEADER]: "0",
        [ROUTE_KEY_HEADER]: "email:victim%40example.com",
        [ACTIVE_ORG_HEADER]: "1",
      };

      // 1. Disabled path
      {
        const { env, calls } = fakeCluster();
        const res = await base.fetch(new Request(`${ORIGIN}/api/auth/disabled-test`, { headers: { authorization: `Bearer ${tok}`, ...lie } }), env);
        expect(res!.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.shard).toBe(2);
        expect(calls[0]!.opts?.shard).toBe(2);
        expect(calls[0]!.headers.has(ROUTED_SHARD_HEADER)).toBe(false);
        expect(calls[0]!.headers.has(ROUTE_KEY_HEADER)).toBe(false);
        expect(calls[0]!.headers.has(ACTIVE_ORG_HEADER)).toBe(false);
      }

      // 2. No Turnstile, no password work
      {
        const { env, calls } = fakeCluster();
        const res = await base.fetch(new Request(`${ORIGIN}/api/auth/get-session`, { headers: { authorization: `Bearer ${tok}`, ...lie } }), env);
        expect(res!.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.shard).toBe(2);
        expect(calls[0]!.opts?.shard).toBe(2);
        expect(calls[0]!.headers.has(ROUTED_SHARD_HEADER)).toBe(false);
        expect(calls[0]!.headers.has(ROUTE_KEY_HEADER)).toBe(false);
        expect(calls[0]!.headers.has(ACTIVE_ORG_HEADER)).toBe(false);
      }

      // Stub Turnstile siteverify to pass for branches 3 and 4.
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ success: true })),
      );

      // 3. After Turnstile, no password work
      {
        const { env, calls } = fakeCluster();
        const res = await gated.fetch(
          new Request(`${ORIGIN}/api/auth/request-password-reset`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-captcha-response": "ok-token", ...lie },
            body: JSON.stringify({ email: "alice@example.com", redirectTo: "/reset" }),
          }),
          env,
        );
        expect(res!.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.opts?.shard).toBe(calls[0]!.shard);
        expect(calls[0]!.opts?.routeKey).toBe("email:alice%40example.com");
        expect(calls[0]!.headers.has(ROUTED_SHARD_HEADER)).toBe(false);
        expect(calls[0]!.headers.has(ROUTE_KEY_HEADER)).toBe(false);
        expect(calls[0]!.headers.has(ACTIVE_ORG_HEADER)).toBe(false);
      }

      // 4. Password plan (both with and without Turnstile)
      for (const [label, auth] of [
        ["no-turnstile", base],
        ["turnstile", gated],
      ] as const) {
        const { env, calls } = fakeCluster();
        const res = await auth.fetch(
          new Request(`${ORIGIN}/api/auth/sign-up/email`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-captcha-response": "ok-token", ...lie },
            body: JSON.stringify({ email: `${label}@example.com`, password: "password-123456", name: "Alice" }),
          }),
          env,
        );
        expect(res!.status, label).toBe(200);
        expect(calls, label).toHaveLength(1);
        expect(calls[0]!.opts?.shard, label).toBe(calls[0]!.shard);
        expect(calls[0]!.opts?.bodyFields, label).toEqual({ email: `${label}@example.com` });
        expect(calls[0]!.plan, label).toBeTruthy();
        expect(calls[0]!.headers.has(ROUTED_SHARD_HEADER), label).toBe(false);
        expect(calls[0]!.headers.has(ROUTE_KEY_HEADER), label).toBe(false);
        expect(calls[0]!.headers.has(ACTIVE_ORG_HEADER), label).toBe(false);
      }

      // Lazy Worker never needed to load Better Auth for any of the four branches.
      expect(base.loaded()).toBe(false);
      expect(gated.loaded()).toBe(false);
    });
  }
});

it("the full entry point (`emberAuth`) strips a client's routing headers too, on a routed path and on a disabled one (#436)", async () => {
  const auth = emberAuth(defineAuth({ baseURL: ORIGIN, emailAndPassword: { enabled: true }, disabledPaths: ["/disabled-test"], ember: { shards: 4 } }), { project: "full" });
  for (const path of ["/disabled-test", "/get-session"]) {
    const { env, calls } = fakeCluster();
    const headers = { authorization: `Bearer ${taggedRandom(2)}`, [ROUTED_SHARD_HEADER]: "0", [ROUTE_KEY_HEADER]: "email:victim%40example.com", [ACTIVE_ORG_HEADER]: "1" };
    const res = await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { headers }), env);
    expect([path, res!.status, calls.map((c) => [c.shard, c.opts?.shard, [...c.headers.keys()]])]).toEqual([path, 200, [[2, 2, ["authorization"]]]]);
  }
});

describe("RefreshPath.send opts spread order (#250 review finding 4)", () => {
  it("explicit refresh and prev fields always win over a loosely-typed routing object", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const stub: RefreshStub = {
      handle: async (_req, _plan, opts) => {
        seen.push(opts as Record<string, unknown> | undefined);
        return Response.json({ ok: true }, { status: 200 });
      },
      invalidations: async () => {
        throw new Error("unused");
      },
      signingKey: async () => {
        throw new Error("unused");
      },
    };
    const path = new RefreshPath({
      instance: "AUTH/auth:1",
      project: "acme",
      basePath: "/api/auth",
      settings: authStaticSettings(defineAuth({ baseURL: ORIGIN, ember: { refresh: { mode: "worker" } } }))!.refresh!,
      issuer: () => ORIGIN,
      secret: () => SECRET,
      stub: () => stub,
    });
    // Loosely-typed routing carrying colliding `refresh` and `prev` keys.
    const dirty = { shard: 1, refresh: true, prev: "forged-prev" } as unknown as AuthRouteOptions;
    // Non-refresh path (POST /sign-out): `refresh` must stay `false` and stray `prev` must be stripped.
    await path.send(new Request(`${ORIGIN}/api/auth/sign-out`, { method: "POST" }), {}, undefined, undefined, undefined, dirty);
    expect(seen[0]).toEqual({ shard: 1, refresh: false });
    expect("prev" in (seen[0] ?? {})).toBe(false);
    // Refresh fallback path WITH x-ember-grant header: `refresh` must stay `true` and `prev` from header must win.
    const dirtyFalse = { shard: 1, refresh: false, prev: "forged-prev" } as unknown as AuthRouteOptions;
    await path.send(
      new Request(`${ORIGIN}/api/auth/token`, { headers: { authorization: `Bearer ${taggedRandom(1)}`, "x-ember-grant": "real-prev" } }),
      {},
      undefined,
      undefined,
      undefined,
      dirtyFalse,
    );
    expect(seen[1]).toEqual({ shard: 1, refresh: true, prev: "real-prev" });
    // Refresh fallback path WITH NO x-ember-grant header: stray `prev` on `routing` must NOT survive (Mira round 2).
    await path.send(
      new Request(`${ORIGIN}/api/auth/token`, { headers: { authorization: `Bearer ${taggedRandom(1)}` } }),
      {},
      undefined,
      undefined,
      undefined,
      dirtyFalse,
    );
    expect(seen[2]).toEqual({ shard: 1, refresh: true });
    expect("prev" in (seen[2] ?? {})).toBe(false);
  });
});
