/**
 * #217 c4a (docs/design/auth-sharding.md §3, §18 c4a row): the Worker's routing at N > 1 (`shards/route.ts`) against fake
 * shards that record which shard each call reached.
 *
 * - the walk: every row of `AUTH_ROUTES`, each of its route keys alone, reaches the shard that key names, in the
 *   rule's order (§3.1);
 * - one redirect, never two (`AuthRouteLoop`), and the credential lookup's `{ home }` followed as that redirect;
 * - the probe: one owner, none, two, a shard that does not answer;
 * - the route cookies (gotcha 15, RB12), the Worker's refusal of a whole-tier route, a client's routing headers dropped;
 * - the limiter's routing (D-c9) and its unreachable shard (D-c14);
 * - the verifier's per-shard key caches and the `/jwks` union.
 */
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { describe, expect, it, vi } from "vitest";
import { ACTIVE_ORG_HEADER, AUTH_ROUTES, importPlaceKey, noRouteRedirect, ORG_SHARD_HEADER, place, ROUTE_KEY_HEADER, ROUTE_REDIRECT_HEADER, ROUTED_SHARD_HEADER, taggedRandom, withoutRoutingHeaders, type AuthRoute, type AuthRouteKey, type AuthRouteOptions } from "../../src/routing.ts";
import type { CredentialLookup } from "../../src/password.ts";
import { routedFetch, routeRequest, sendRouted, type RouteHost, type RouteStub } from "../../src/shards/route.ts";
import { busyAnswer, lazyConsume, localConsume, routedRateLimit, type RateLimitContext } from "../../src/shards/rate-limit.ts";
import { createVerifier, JwksUnavailable } from "../../src/verify-core.ts";

const N = 4;
const KEY = "5a".repeat(32);
const SECRET = "test-secret-test-secret-test-secret-0123456789";
const ORIGIN = "http://localhost:8787";
const placeKey = importPlaceKey(KEY);
const dirShard = async (kind: string, key: string) => (await place(await placeKey, `${kind}:${key}`)) % N;
/** A tagged id (or token) of a bucket of shard `k`. */
const onShard = (k: number) => taggedRandom(k + N * 7);

type Call = { shard: number; method: string; request?: Request; opts?: Partial<AuthRouteOptions> | undefined; arg?: unknown };
/** N fake shards: `handle` answers what `answer` says (200 by default), every call recorded with its shard. */
function world(o: { answer?: (shard: number, r: Request, opts?: Partial<AuthRouteOptions>) => Response | Promise<Response>; owns?: (shard: number) => boolean | Promise<boolean>; hash?: (shard: number, by: CredentialLookup) => string | null | { home: number } } = {}) {
  const calls: Call[] = [];
  const stub = (k: number): RouteStub => ({
    async handle(request: Request, _plan?: unknown, opts?: Partial<AuthRouteOptions>) {
      calls.push({ shard: k, method: "handle", request, opts });
      return o.answer ? o.answer(k, request, opts) : new Response("{}", { status: 200 });
    },
    async credentialHash(by: CredentialLookup) {
      calls.push({ shard: k, method: "credentialHash", arg: by });
      return o.hash ? o.hash(k, by) : null;
    },
    async ownsVerification(kind, token) {
      calls.push({ shard: k, method: "ownsVerification", arg: [kind, token] });
      return o.owns ? o.owns(k) : false;
    },
  });
  const host: RouteHost = { n: N, project: "acme", apiKeyHeader: "x-api-key", placeKey: () => placeKey, secret: () => SECRET, stub: (_e, k) => stub(k) };
  const handled = () => calls.filter((c) => c.method === "handle").map((c) => c.shard);
  return { host, calls, handled };
}

/** A route cookie the Worker sets, as a browser sends it back: through a request the Worker answers. */
async function routeCookies(): Promise<{ flow: (k: number) => Promise<string>; home: (k: number) => Promise<string>; org: (k: number) => Promise<string> }> {
  const flow = async (k: number) => {
    const w = world();
    const r = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-in/social`, { method: "POST", headers: { authorization: `Bearer ${onShard(k)}` } }), "/sign-in/social", {}, null);
    return r.headers.getSetCookie().find((c) => c.startsWith("acme.auth_route="))!.split(";")[0]!;
  };
  const home = async (k: number) => {
    const w = world({ answer: () => new Response("{}", { headers: { "set-cookie": `acme.session_token=${onShard(k)}.sig; Path=/; HttpOnly` } }) });
    const r = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/get-session`), "/get-session", {}, null);
    return r.headers.getSetCookie().find((c) => c.startsWith("acme.auth_home="))!.split(";")[0]!;
  };
  // #217 c5b3: the DO names the active organization's shard (`ORG_SHARD_HEADER`) and the Worker turns it into `auth_org`.
  const org = async (k: number) => {
    const w = world({ answer: () => new Response("{}", { headers: { [ORG_SHARD_HEADER]: String(k) } }) });
    const r = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/organization/set-active`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${onShard(1)}` } }), "/organization/set-active", {}, null);
    expect(r.headers.has(ORG_SHARD_HEADER)).toBe(false);
    const cookie = r.headers.getSetCookie().find((c) => c.startsWith("acme.auth_org="))?.split(";")[0];
    expect(cookie, `no auth_org cookie (status ${r.status})`).toBeDefined();
    return cookie!;
  };
  return { flow, home, org };
}

/** A path for a route (its `:param`s filled) and the param values. */
/** A reset token's shape in Better Auth 1.7.28 (`generateId(24)`): the probe asks no shard about another. */
const RESET_TOKEN = "ResetToken0123456789abcd";
const pathOf = (route: string) => route.replace(/:([A-Za-z]+)/g, (_m, p: string) => (p === "token" ? RESET_TOKEN : `param-${p}`));
const params = (route: string) => [...route.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]!);

const unsignedJwt = (payload: object) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`;

describe("the walk: every route of AUTH_ROUTES, each route key alone (§3.1)", () => {
  /** Each route key, put on a request alone, and the shard it names. */
  async function keyed(path: string, rule: AuthRoute, by: AuthRouteKey, cookies: Awaited<ReturnType<typeof routeCookies>>) {
    const headers = new Headers({ "content-type": "application/json" });
    const body: Record<string, unknown> = {};
    switch (by) {
      case "session":
        headers.set("authorization", `Bearer ${onShard(1)}`);
        return { headers, body, shard: 1 };
      case "id":
        body[rule.ids![0]!] = onShard(2);
        return { headers, body, shard: 2 };
      case "email":
        body.email = "Walk@Example.test";
        return { headers, body, shard: await dirShard("email", "walk@example.test") };
      case "username":
        body[rule.field ?? "username"] = "Walker";
        return { headers, body, shard: await dirShard("username", "walker") };
      case "phone":
        body[rule.field ?? "phoneNumber"] = "+15550001111";
        return { headers, body, shard: await dirShard("phone", "+15550001111") };
      case "slug":
        body[rule.field ?? "slug"] = "walk-org";
        return { headers, body, shard: await dirShard("slug", "walk-org") };
      case "sso":
        if (!path.includes("param-providerId")) body[rule.field ?? "providerId"] = "walk-idp";
        return { headers, body, shard: await dirShard("ssoProvider", path.includes("param-providerId") ? "param-providerId" : "walk-idp") };
      case "verifyEmailJwt":
        body.token = unsignedJwt({ userId: onShard(3), email: "x@y.test" });
        return { headers, body, shard: 3 };
      case "flowCookie":
        headers.set("cookie", await cookies.flow(2));
        return { headers, body, shard: 2 };
      case "homeHint":
        headers.set("cookie", await cookies.home(3));
        return { headers, body, shard: 3 };
      case "activeOrg":
        // The cookie picks a shard only beside a session, whose shard (1) it then wins over.
        headers.set("cookie", await cookies.org(3));
        headers.set("authorization", `Bearer ${onShard(1)}`);
        return { headers, body, shard: 3 };
      case "stripe":
        body.data = { object: { customer: "cus_walk" } };
        return { headers, body, shard: await dirShard("stripeCustomer", "cus_walk") };
      case "probe": {
        const token = rule.probe === "reset" ? RESET_TOKEN : "probe-token";
        if (rule.probe === "state") body.state = token;
        else if (rule.probe === "expo") body.authorizationURL = `https://idp.test/authorize?state=${token}`;
        else if (rule.probe === "siwe") body.message = `example.test wants you to sign in\n\nNonce: abcdef123456\nIssued At: now`;
        else if (!path.includes(RESET_TOKEN)) body.token = token;
        // The owner the fake shards report: shard 3.
        return { headers, body, shard: 3 };
      }
      case "shard0":
        return { headers, body, shard: 0 };
    }
  }

  it("reaches the shard the first key present names, for every row and every key of its rule", async () => {
    const cookies = await routeCookies();
    let rows = 0;
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      rows++;
      const path = pathOf(route);
      for (const by of rule.by) {
        const k = await keyed(path, rule, by, cookies);
        // A key the path itself carries (a `:token` probe, a `:providerId`) is present for every key after it.
        const w = world({ owns: (s) => s === 3 });
        const request = new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: k.headers, body: JSON.stringify(k.body) });
        const res = await routedFetch(w.host, request, route.includes(":") ? path : route, {}, null);
        expect(res.status, `${route} by ${by}`).toBe(200);
        // Every key before `by` is absent, so `by` decides, unless the path carries an earlier one.
        const earlier = rule.by.slice(0, rule.by.indexOf(by));
        if (earlier.some((e) => (e === "sso" && params(route).includes("providerId")) || (e === "probe" && params(route).includes("token")))) continue;
        expect(w.handled(), `${route} by ${by}`).toEqual([k.shard]);
        // The shard is passed via `AuthHandleOptions` AND mirrored on transitional headers for older DOs (§2.1, #250).
        const last = w.calls.at(-1)!;
        expect(last.opts?.shard).toBe(k.shard);
        expect(last.request!.headers.get(ROUTED_SHARD_HEADER)).toBe(String(k.shard));
        expect(last.request!.headers.get(ROUTE_KEY_HEADER)).toBe(last.opts?.routeKey ?? null);
        expect(last.request!.headers.has(ACTIVE_ORG_HEADER)).toBe(last.opts?.activeOrg === true);
      }
    }
    expect(rows).toBeGreaterThan(140);
  });

  it("no key at all: shard 0 (§3.1 step 6), and an unlisted path by its session", async () => {
    const w = world();
    await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), "/sign-in/email", {}, null);
    await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/some-plugin/endpoint`, { headers: { authorization: `Bearer ${onShard(2)}` } }), "/some-plugin/endpoint", {}, null);
    expect(w.handled()).toEqual([0, 2]);
  });

  it("a legacy (untagged) id routes to shard 0; a client's routing headers never reach a shard", async () => {
    const w = world();
    const r = new Request(`${ORIGIN}/api/auth/organization/get-full-organization?organizationId=${"a".repeat(32)}`, {
      headers: { [ROUTED_SHARD_HEADER]: "3", [ROUTE_KEY_HEADER]: "email:victim%40x.test" },
    });
    await routedFetch(w.host, r, "/organization/get-full-organization", {}, null);
    expect(w.handled()).toEqual([0]);
    const sent = w.calls[0]!;
    expect(sent.opts?.shard).toBe(0);
    expect(sent.opts?.routeKey).toBeUndefined();
    expect(sent.request!.headers.get(ROUTED_SHARD_HEADER)).toBe("0");
    expect(sent.request!.headers.get(ROUTE_KEY_HEADER)).toBeNull();
  });

});

describe("the routed body's 1 MiB cap (§3)", () => {
  const MiB = 1024 * 1024;
  const CHUNK = 64 * 1024;
  /** A body of `total` bytes in 64 KiB chunks, pulled on demand: `pulled` is what the reader asked for, `cancelled` its end. */
  function body(total: number) {
    const s = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (s.pulled >= total) return c.close();
          const n = Math.min(CHUNK, total - s.pulled);
          s.pulled += n;
          c.enqueue(new Uint8Array(n).fill(0x20));
        },
        cancel() {
          s.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, s };
  }
  const signIn = (stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: stream, duplex: "half" } as RequestInit);

  for (const [what, headers] of [
    ["chunked (no Content-Length)", {}],
    ["a lying Content-Length", { "content-length": "100" }],
  ] as const) {
    it(`${what} over the cap: 413, the read stopped at the cap, the rest never read, nothing sent`, async () => {
      const w = world();
      const { stream, s } = body(8 * MiB);
      const res = await routedFetch(w.host, signIn(stream, headers), "/sign-in/email", {}, null);
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: "AuthBodyTooLarge" });
      expect(s.pulled).toBeLessThanOrEqual(MiB + 2 * CHUNK);
      expect(s.cancelled).toBe(true);
      expect(w.calls).toEqual([]);
    });
  }

  it("a declared Content-Length over the cap: 413 before any byte is read", async () => {
    const w = world();
    const { stream, s } = body(2 * MiB);
    const res = await routedFetch(w.host, signIn(stream, { "content-length": String(2 * MiB) }), "/sign-in/email", {}, null);
    expect(res.status).toBe(413);
    expect(s.pulled).toBe(0);
    expect(w.calls).toEqual([]);
  });

  it("a body at the cap, chunked, is buffered whole and routed by its fields", async () => {
    const w = world();
    const json = JSON.stringify({ email: "a@b.test", password: "pw", pad: "" });
    const text = json.replace('"pad":""', `"pad":"${"x".repeat(MiB - json.length)}"`);
    expect(text.length).toBe(MiB);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const bytes = new TextEncoder().encode(text);
        for (let at = 0; at < bytes.length; at += CHUNK) c.enqueue(bytes.slice(at, at + CHUNK));
        c.close();
      },
    });
    const res = await routedFetch(w.host, signIn(stream), "/sign-in/email", {}, null);
    expect(res.status).toBe(200);
    expect(w.handled()).toEqual([await dirShard("email", "a@b.test")]);
    expect((await w.calls[0]!.request!.text()).length).toBe(MiB);
  });
});

describe("one redirect (§3)", () => {
  const signIn = () => new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.test", password: "pw" }) });
  const redirect = (k: number) => new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: String(k) } });

  it("the key's directory shard names its home: re-sent there once, body and key header intact", async () => {
    const d = await dirShard("email", "a@b.test");
    const home = (d + 1) % N;
    const w = world({ answer: (k) => (k === d ? redirect(home) : new Response("ok")) });
    const res = await routedFetch(w.host, signIn(), "/sign-in/email", {}, null);
    expect(await res.text()).toBe("ok");
    expect(w.handled()).toEqual([d, home]);
    const again = w.calls[1]!;
    expect(await again.request!.json()).toEqual({ email: "a@b.test", password: "pw" });
    expect(again.opts?.shard).toBe(home);
    expect(again.opts?.routeKey).toBe("email:a%40b.test");
    expect(again.request!.headers.get(ROUTED_SHARD_HEADER)).toBe(String(home));
    expect(again.request!.headers.get(ROUTE_KEY_HEADER)).toBe("email:a%40b.test");
  });

  it("a second redirect is never followed: 500 AuthRouteLoop", async () => {
    const d = await dirShard("email", "a@b.test");
    const w = world({ answer: (k) => redirect((k + 1) % N) });
    const res = await routedFetch(w.host, signIn(), "/sign-in/email", {}, null);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthRouteLoop" });
    expect(w.handled()).toEqual([d, (d + 1) % N]);
    // A redirect to itself or out of range is a loop too.
    for (const to of [String(d), "9", "x"]) {
      const v = world({ answer: () => new Response(null, { headers: { [ROUTE_REDIRECT_HEADER]: to } }) });
      expect((await routedFetch(v.host, signIn(), "/sign-in/email", {}, null)).status).toBe(500);
      expect(v.handled()).toEqual([d]);
    }
  });

  it("the password plan's lookup answered { home }: credentialHash at the home, then handle there (3 DO calls)", async () => {
    const d = await dirShard("email", "a@b.test");
    const home = (d + 2) % N;
    const w = world({ hash: (k) => (k === d ? { home } : "$hash") });
    const res = await routedFetch(w.host, signIn(), "/sign-in/email", {}, async (req, lookup) => {
      const by = { email: ((await req.clone().json()) as { email: string }).email };
      const hash = await lookup(by);
      return { request: req, plan: { hashes: [], verdicts: hash ? [{ hash, password: "pw", ok: true }] : [] } as never };
    });
    expect(res.status).toBe(200);
    expect(w.calls.map((c) => [c.method, c.shard])).toEqual([["credentialHash", d], ["credentialHash", home], ["handle", home]]);
  });

  it("A18: a lookup its directory shard answers itself (unknown, or homed there) pads with one lookup elsewhere, fixed per key; a session's does not", async () => {
    const plan: Parameters<typeof routedFetch>[4] = async (req, lookup) => {
      const body = (await req.clone().json()) as { email?: string };
      const hash = await lookup(body.email ? { email: body.email } : { headers: [...req.headers.entries()] });
      return { request: req, plan: { hashes: [], verdicts: hash ? [{ hash, password: "pw", ok: true }] : [] } as never };
    };
    const d = await dirShard("email", "a@b.test");
    for (const known of [false, true]) {
      const pads: number[] = [];
      for (let i = 0; i < 3; i++) {
        const w = world({ hash: (k) => (known && k === d ? "$hash" : null) });
        expect((await routedFetch(w.host, signIn(), "/sign-in/email", {}, plan)).status).toBe(200);
        const seen = w.calls.map((c) => [c.method, c.shard] as const);
        // The same three DO calls as a user homed elsewhere, the request served on D.
        expect(seen.map(([m]) => m)).toEqual(["credentialHash", "credentialHash", "handle"]);
        expect([seen[0]![1], seen[2]![1]]).toEqual([d, d]);
        expect(seen[1]![1]).not.toBe(d);
        pads.push(seen[1]![1]);
      }
      expect(new Set(pads).size, "the pad's shard is fixed per key").toBe(1);
    }
    // The pad never changes the sign-in (D-83 (a)): its shard down, the same plan reaches the same shard, and the
    // failure is logged and counted, then dropped.
    for (const known of [true, false]) {
      const down = world({ hash: (k) => (k === d ? (known ? "$hash" : null) : (() => { throw new Error("down"); })()) });
      const stats = { padFailures: 0 };
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const plans: unknown[] = [];
      const res = await routedFetch({ ...down.host, stats }, signIn(), "/sign-in/email", {}, async (req, lookup) => {
        const out = await plan(req, lookup);
        plans.push(out.plan);
        return out;
      });
      expect(res.status).toBe(200);
      expect(down.handled()).toEqual([d]);
      expect(plans).toEqual([{ hashes: [], verdicts: known ? [{ hash: "$hash", password: "pw", ok: true }] : [] }]);
      expect(stats.padFailures).toBe(1);
      expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining("the timing pad's lookup on Auth shard")]);
      errors.mockRestore();
    }
    // The pad's shard is the key's as the directory normalizes it (review B-5): an email's case never moves it.
    const padsOf = async (email: string) => {
      const w = world();
      await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "pw" }) }), "/sign-in/email", {}, plan);
      return w.calls.filter((c) => c.method === "credentialHash").map((c) => c.shard);
    };
    expect(await padsOf("A@B.TEST")).toEqual(await padsOf("a@b.test"));
    // Every failure of the pad is dropped, logged and counted, never the sign-in's (D-83 (a), Gitar r4861441197, B-5):
    // its placement throwing (WebCrypto), and its shard not answering within the pad's timeout.
    for (const [what, fails] of [
      ["the pad's placement throws", (w: ReturnType<typeof world>): RouteHost => {
        let n = 0;
        return { ...w.host, placeKey: () => (n++ === 0 ? placeKey : Promise.reject(new Error("WebCrypto failed"))) };
      }],
      ["the pad's shard never answers", (w: ReturnType<typeof world>): RouteHost => ({ ...w.host, padTimeoutMs: 20 })],
    ] as const) {
      for (const known of [true, false]) {
        const w = world({ hash: (k) => (k === d ? (known ? "$hash" : null) : (new Promise<never>(() => {}) as never)) });
        const stats = { padFailures: 0 };
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        const plans: unknown[] = [];
        const res = await routedFetch({ ...fails(w), stats }, signIn(), "/sign-in/email", {}, async (req, lookup) => {
          const out = await plan(req, lookup);
          plans.push(out.plan);
          return out;
        });
        expect([what, known, res.status]).toEqual([what, known, 200]);
        expect(w.handled()).toEqual([d]);
        expect(plans).toEqual([{ hashes: [], verdicts: known ? [{ hash: "$hash", password: "pw", ok: true }] : [] }]);
        expect(stats.padFailures).toBe(1);
        expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/the timing pad's lookup.* failed \(dropped, the sign-in goes on\): (WebCrypto failed|no answer within 20 ms)$/)]);
        errors.mockRestore();
      }
    }
    // A session's lookup (change-password) has no home to hide: one lookup.
    const s = world();
    const req = new Request(`${ORIGIN}/api/auth/change-password`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${onShard(2)}` }, body: JSON.stringify({ currentPassword: "pw", newPassword: "pw2" }) });
    expect((await routedFetch(s.host, req, "/change-password", {}, plan)).status).toBe(200);
    expect(s.calls.map((c) => [c.method, c.shard])).toEqual([["credentialHash", 2], ["handle", 2]]);
  });
});

describe("the probe (§3.1 step 5)", () => {
  const reset = () => new Request(`${ORIGIN}/api/auth/reset-password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: RESET_TOKEN, newPassword: "x" }) });

  it("asks every shard, then sends once to the one owner", async () => {
    const w = world({ owns: (k) => k === 2 });
    await routedFetch(w.host, reset(), "/reset-password", {}, null);
    expect(w.calls.filter((c) => c.method === "ownsVerification").map((c) => c.shard).sort()).toEqual([0, 1, 2, 3]);
    expect(w.calls.find((c) => c.method === "ownsVerification")!.arg).toEqual(["reset", RESET_TOKEN]);
    expect(w.handled()).toEqual([2]);
  });

  it("no owner or two owners: shard 0 (Better Auth's INVALID_TOKEN)", async () => {
    for (const owns of [() => false, (k: number) => k === 1 || k === 3]) {
      const w = world({ owns });
      await routedFetch(w.host, reset(), "/reset-password", {}, null);
      expect(w.handled()).toEqual([0]);
    }
  });

  it("a shard that does not answer: the owner found elsewhere still serves; none found answers 503, nothing sent", async () => {
    const found = world({ owns: (k) => (k === 1 ? Promise.reject(new Error("down")) : k === 3) });
    await routedFetch(found.host, reset(), "/reset-password", {}, null);
    expect(found.handled()).toEqual([3]);
    const lost = world({ owns: (k) => (k === 1 ? Promise.reject(new Error("down")) : false) });
    const res = await routedFetch(lost.host, reset(), "/reset-password", {}, null);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(await res.json()).toMatchObject({ code: "AuthRemoteUnavailable" });
    expect(lost.handled()).toEqual([]);
  });
});

describe("route cookies (§3.1 step 4, gotcha 15, RB12)", () => {
  it("a flow route sets auth_route for 10 minutes, HttpOnly and SameSite=Lax; a shard index and its MAC only", async () => {
    const w = world();
    const res = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-in/social`, { method: "POST", headers: { authorization: `Bearer ${onShard(1)}` } }), "/sign-in/social", {}, null);
    const c = res.headers.getSetCookie();
    expect(c).toHaveLength(1);
    expect(c[0]).toMatch(/^acme\.auth_route=1\.[A-Za-z0-9_-]{22}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
  });

  it("a user who asked not to be remembered gets a browser-session flow cookie (no Max-Age)", async () => {
    const w = world();
    const res = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-in/social`, { method: "POST", headers: { cookie: "acme.dont_remember=true" } }), "/sign-in/social", {}, null);
    expect(res.headers.getSetCookie()[0]).not.toMatch(/Max-Age/);
    // So does an answer that sets it (a sign-in with rememberMe: false that continues with two-factor).
    const tf = world({ answer: () => new Response("{}", { headers: [["set-cookie", "acme.two_factor=x; Path=/"], ["set-cookie", "acme.dont_remember=true; Path=/"]] }) });
    const r2 = await routedFetch(tf.host, new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), "/sign-in/email", {}, null);
    const flow = r2.headers.getSetCookie().find((s) => s.startsWith("acme.auth_route="))!;
    expect(flow).not.toMatch(/Max-Age/);
  });

  it("a session cookie set brings auth_home (400 days), on https with the __Secure- prefix and Secure", async () => {
    const t = onShard(3);
    const w = world({ answer: () => new Response("{}", { headers: { "set-cookie": `__Secure-acme.session_token=${t}.sig; Max-Age=604800; Path=/; HttpOnly; Secure` } }) });
    const res = await routedFetch(w.host, new Request(`https://app.test/api/auth/get-session`, { headers: { authorization: `Bearer ${t}` } }), "/get-session", {}, null);
    const home = res.headers.getSetCookie().find((s) => s.includes("auth_home"))!;
    expect(home).toMatch(/^__Secure-acme\.auth_home=3\.[A-Za-z0-9_-]{22}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=34560000$/);
    // A sign-out's expiring session cookie sets no hint (the old one is kept, RB12).
    const out = world({ answer: () => new Response("{}", { headers: { "set-cookie": `acme.session_token=; Max-Age=0; Path=/` } }) });
    const r2 = await routedFetch(out.host, new Request(`${ORIGIN}/api/auth/sign-out`, { method: "POST", headers: { authorization: `Bearer ${t}` } }), "/sign-out", {}, null);
    expect(r2.headers.getSetCookie().some((s) => s.includes("auth_home"))).toBe(false);
  });

  it("auth_home names the token's shard, not its bucket: bucket 7 at N = 4 is shard 3, and the next request reaches it (Mira r4861950105)", async () => {
    const t = taggedRandom(7);
    const w = world({ answer: () => new Response("{}", { headers: { "set-cookie": `acme.session_token=${t}.sig; Max-Age=604800; Path=/; HttpOnly` } }) });
    const res = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/get-session`, { headers: { authorization: `Bearer ${t}` } }), "/get-session", {}, null);
    expect(w.handled()).toEqual([3]);
    const home = res.headers.getSetCookie().find((c) => c.startsWith("acme.auth_home="))!.split(";")[0]!;
    expect(home).toMatch(/^acme\.auth_home=3\.[A-Za-z0-9_-]{22}$/);
    // Read back: `/sign-in/anonymous` is keyed by the home hint alone, so only the cookie can name shard 3.
    const next = world();
    await routedFetch(next.host, new Request(`${ORIGIN}/api/auth/sign-in/anonymous`, { method: "POST", body: "{}", headers: { cookie: home, "content-type": "application/json" } }), "/sign-in/anonymous", {}, null);
    expect(next.handled()).toEqual([3]);
  });

  it("beside a browser-session session cookie (`dont_remember`), the home hint is a browser-session cookie too (gotcha 15)", async () => {
    const t = onShard(2);
    // Better Auth's answer to a sign-in with `rememberMe: false`: the session cookie without Max-Age, and `dont_remember`.
    const w = world({ answer: () => new Response("{}", { headers: [["set-cookie", `acme.session_token=${t}.sig; Path=/; HttpOnly; SameSite=Lax`], ["set-cookie", "acme.dont_remember=true.sig; Path=/; HttpOnly"]] }) });
    const res = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST" }), "/sign-in/email", {}, null);
    const home = res.headers.getSetCookie().find((c) => c.includes("auth_home"))!;
    expect(home).toMatch(/^acme\.auth_home=2\.[A-Za-z0-9_-]{22}; Path=\/; HttpOnly; SameSite=Lax$/);
    // A later answer on a request that carries `dont_remember` and a persistent hint from an earlier remembered sign-in:
    // the hint is re-set without Max-Age, so the browser keeps it only for the session; never refreshed for 400 days.
    const earlier = (await (await routeCookies()).home(2)).split("=")[1]!;
    const again = world({ answer: () => new Response("{}", { headers: { "set-cookie": `acme.session_token=${t}.sig; Max-Age=604800; Path=/` } }) });
    const r2 = await routedFetch(again.host, new Request(`${ORIGIN}/api/auth/get-session`, { headers: { cookie: `acme.dont_remember=true.sig; acme.auth_home=${earlier}` } }), "/get-session", {}, null);
    const rehome = r2.headers.getSetCookie().filter((c) => c.includes("auth_home"));
    expect(rehome).toHaveLength(1);
    expect(rehome[0]).toMatch(/^acme\.auth_home=2\.[A-Za-z0-9_-]{22}; Path=\/; HttpOnly; SameSite=Lax$/);
  });

  it("a forged or another kind's cookie is ignored: the next key decides", async () => {
    const { flow, home } = await routeCookies();
    const f = await flow(2);
    const forged = f.replace(/^acme\.auth_route=2\./, "acme.auth_route=3.");
    const asHome = f.replace("auth_route", "auth_home");
    for (const cookie of [forged, `acme.auth_route=${(await home(2)).split("=")[1]}`]) {
      const w = world();
      await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/two-factor/verify-totp`, { method: "POST", body: "{}", headers: { cookie, "content-type": "application/json" } }), "/two-factor/verify-totp", {}, null);
      expect(w.handled()).toEqual([0]);
    }
    const w = world();
    await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/two-factor/verify-totp`, { method: "POST", body: "{}", headers: { cookie: f, "content-type": "application/json" } }), "/two-factor/verify-totp", {}, null);
    expect(w.handled()).toEqual([2]);
    expect(asHome).toContain("auth_home");
  });

  it("an error answer sets no flow cookie", async () => {
    const w = world({ answer: () => new Response("{}", { status: 400 }) });
    const r = await routeRequest(w.host, new Request(`${ORIGIN}/api/auth/sign-in/social`, { method: "POST" }), "/sign-in/social", {});
    const res = await sendRouted(w.host, r, {}, (req, k) => w.host.stub({}, k).handle(req));
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

describe("the limiter's shard (D-c9, D-c14)", () => {
  const rule = { window: 10, max: 3 };
  it("counts a key on place(rl:key) mod N: here locally, elsewhere by the consume RPC", async () => {
    for (let i = 0; i < 8; i++) {
      const key = `203.0.113.${i}|/sign-in/email`;
      const own = (await place(await placeKey, `rl:${key}`)) % N;
      const seen: string[] = [];
      for (const self of [0, 1, 2, 3]) {
        const rl = routedRateLimit({
          n: N,
          self,
          placeKey: () => placeKey,
          local: async () => (seen.push(`local@${self}`), { allowed: true, retryAfter: null }),
          remote: async (k) => (seen.push(`remote@${k}`), { allowed: false, retryAfter: 7 }),
        });
        const a = await rl.consume(key, rule);
        expect(a).toEqual(self === own ? { allowed: true, retryAfter: null } : { allowed: false, retryAfter: 7 });
      }
      expect(seen.sort()).toEqual([`local@${own}`, ...[0, 1, 2].map(() => `remote@${own}`)].sort());
    }
  });

  it("an unreachable shard fails the request closed: AUTH_BUSY (503, Retry-After: 1), never let through", async () => {
    const key = "198.51.100.9|/sign-in/email";
    const own = (await place(await placeKey, `rl:${key}`)) % N;
    const rl = routedRateLimit({ n: N, self: (own + 1) % N, placeKey: () => placeKey, local: async () => ({ allowed: true, retryAfter: null }), remote: () => Promise.reject(new Error("down")) });
    const busy = await rl.consume(key, rule).then(() => null, (e: unknown) => e);
    expect(busy).toMatchObject({ statusCode: 503, body: { code: "AUTH_BUSY" } });
    // Thrown in Better Auth's `onRequest`, outside its router's catch: the shard answers it as Better Auth would.
    const res = busyAnswer(busy);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(await res.json()).toMatchObject({ code: "AUTH_BUSY" });
    const other = new Error("not ours");
    expect(() => busyAnswer(other)).toThrow(other);
  });

  /** `localConsume`'s rows in memory, every call a turn of the event loop apart (so concurrent calls interleave). */
  function memoryLimiter(): RateLimitContext {
    const rows = new Map<string, { key: string; count: number; lastRequest: number }>();
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const holds = (row: { key: string; count: number; lastRequest: number }, where: Array<{ field: string; value: unknown; operator?: string }>) =>
      where.every((w) => {
        const v = row[w.field as keyof typeof row] as number | string;
        const x = w.value as number | string;
        return w.operator === "lt" ? v < x : w.operator === "gt" ? v > x : w.operator === "lte" ? v <= x : v === x;
      });
    return {
      adapter: {
        async findMany({ where }) {
          await tick();
          return [...rows.values()].filter((r) => holds(r, where)).map((r) => ({ ...r }));
        },
        async create({ data }) {
          await tick();
          if (rows.has(data.key as string)) throw new Error("UNIQUE constraint failed: rateLimit.key");
          rows.set(data.key as string, data as never);
          return data;
        },
        async incrementOne({ where, increment, set }) {
          await tick();
          const row = [...rows.values()].find((r) => holds(r, where));
          if (!row) return null;
          for (const [f, by] of Object.entries(increment)) (row as unknown as Record<string, number>)[f]! += by;
          Object.assign(row, set);
          return row;
        },
        async deleteMany() {
          return 0;
        },
      },
      rateLimit: { window: 10 },
      options: {},
      runInBackgroundOrAwait: (p) => p,
      logger: { error: () => {} },
    };
  }

  it("the shard's consumer is built once: concurrent first calls share it, and the budget is exact", async () => {
    const ctx = memoryLimiter();
    let builds = 0;
    const consume = lazyConsume(
      () => new Promise<RateLimitContext>((r) => setTimeout(() => r(ctx), 5)),
      (c) => (builds++, localConsume(c)),
    );
    const answers = await Promise.all(Array.from({ length: 20 }, () => consume("203.0.113.7|/sign-in/email", { window: 10, max: 5 })));
    expect(builds).toBe(1);
    expect(answers.filter((a) => a.allowed)).toHaveLength(5);
    expect(answers.filter((a) => !a.allowed).every((a) => a.retryAfter !== null && a.retryAfter > 0)).toBe(true);
  });

  it("a failed build is not kept: the next call builds again", async () => {
    const ctx = memoryLimiter();
    let attempts = 0;
    const consume = lazyConsume(async () => {
      if (attempts++ === 0) throw new Error("context not ready");
      return ctx;
    });
    const first = await Promise.allSettled([consume("k", { window: 10, max: 1 }), consume("k", { window: 10, max: 1 })]);
    expect(first.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(attempts).toBe(1);
    expect(await consume("k", { window: 10, max: 1 })).toEqual({ allowed: true, retryAfter: null });
    expect(attempts).toBe(2);
  });
});

describe("the verifier's per-shard keys and the /jwks union (§15 row 10)", () => {
  async function keyOn(shard: number) {
    const { privateKey, publicKey } = await generateKeyPair("EdDSA", { extractable: true });
    const kid = onShard(shard);
    return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "EdDSA" } };
  }
  const sign = (k: { kid: string; privateKey: CryptoKey }) =>
    new SignJWT({ sub: "u" }).setProtectedHeader({ alg: "EdDSA", kid: k.kid }).setIssuedAt().setExpirationTime("5m").sign(k.privateKey);

  it("a token signed on shard 3 verifies against shard 3's keys, fetched from shard 3 alone", async () => {
    const keys = await Promise.all([0, 1, 2, 3].map(keyOn));
    const fetched: number[] = [];
    const v = createVerifier({
      jwks: { fetch: () => Promise.reject(new Error("unused at N > 1")), shards: { n: N, fetch: async (k) => (fetched.push(k), { keys: [keys[k]!.jwk] }), shardOfKid: (kid) => Number(kid ? (parseInt(kid.slice(1, 4), 36) % N) : 0) } },
      lookup: async () => null,
    });
    expect(await v.verify(await sign(keys[3]!))).toMatchObject({ subject: "u" });
    expect(fetched).toEqual([3]);
    expect(await v.verify(await sign(keys[1]!))).toMatchObject({ subject: "u" });
    expect(fetched).toEqual([3, 1]);
    // The union: every shard's set, fetched over its own cache.
    const union = (await v.publicJwks()) as JSONWebKeySet;
    expect(union.keys.map((k) => k.kid).sort()).toEqual(keys.map((k) => k.kid).sort());
  });

  it("one shard's set cannot be fetched: JwksUnavailable, never a partial set; an empty shard adds none", async () => {
    const keys = await Promise.all([0, 1, 2].map(keyOn));
    const shardOfKid = (kid: string | undefined) => (kid ? parseInt(kid.slice(1, 4), 36) % N : 0);
    const down = createVerifier({ jwks: { fetch: () => Promise.reject(new Error("unused")), shards: { n: N, fetch: async (k) => (k === 2 ? Promise.reject(new Error("down")) : { keys: k < 3 ? [keys[k]!.jwk] : [] }), shardOfKid } }, lookup: async () => null });
    await expect(down.publicJwks()).rejects.toBeInstanceOf(JwksUnavailable);
    const empty = createVerifier({ jwks: { fetch: () => Promise.reject(new Error("unused")), shards: { n: N, fetch: async (k) => ({ keys: k < 3 ? [keys[k]!.jwk] : [] }), shardOfKid } }, lookup: async () => null });
    expect(((await empty.publicJwks()) as JSONWebKeySet).keys).toHaveLength(3);
  });

  it("a shard with no key yet is fetched again on the next request; a shard with keys is not, within the TTL", async () => {
    const keys = await Promise.all([0, 1, 2, 3].map(keyOn));
    const shardOfKid = (kid: string | undefined) => (kid ? parseInt(kid.slice(1, 4), 36) % N : 0);
    const fetched: number[] = [];
    let minted = false;
    const v = createVerifier({
      jwks: { fetch: () => Promise.reject(new Error("unused")), shards: { n: N, fetch: async (k) => (fetched.push(k), { keys: k < 3 || minted ? [keys[k]!.jwk] : [] }), shardOfKid } },
      lookup: async () => null,
    });
    expect(((await v.publicJwks()) as JSONWebKeySet).keys).toHaveLength(3);
    expect(fetched.sort()).toEqual([0, 1, 2, 3]);
    minted = true; // shard 3 mints its first key
    fetched.length = 0;
    const union = (await v.publicJwks()) as JSONWebKeySet;
    expect(union.keys.map((k) => k.kid).sort()).toEqual(keys.map((k) => k.kid).sort());
    expect(fetched).toEqual([3]);
    fetched.length = 0;
    await v.publicJwks();
    expect(fetched).toEqual([]);
  });
});

describe("review A and Mira's third round on #381", () => {
  const post = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}, query = "") =>
    new Request(`${ORIGIN}/api/auth${path}${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("a POST's ids come from its body, never its query (A-2); a value with @ is no id; org rows by the ids their endpoint reads", async () => {
    const via = async (request: Request, route: string) => {
      const w = world();
      await routedFetch(w.host, request, route, {}, null);
      return w.handled();
    };
    // accept-invitation: by the invitation id; a client's ?organizationId= never steers it.
    expect(await via(post("/organization/accept-invitation", { invitationId: onShard(2) }, {}, `?organizationId=${onShard(1)}`), "/organization/accept-invitation")).toEqual([2]);
    // ... nor does an organizationId in the body, which the endpoint does not read.
    expect(await via(post("/organization/reject-invitation", { invitationId: onShard(3), organizationId: onShard(1) }), "/organization/reject-invitation")).toEqual([3]);
    // remove-member by memberIdOrEmail: an id names O; an email is no id (the session decides).
    expect(await via(post("/organization/remove-member", { memberIdOrEmail: onShard(3) }), "/organization/remove-member")).toEqual([3]);
    expect(await via(post("/organization/remove-member", { memberIdOrEmail: "a@b.test" }, { authorization: `Bearer ${onShard(1)}` }), "/organization/remove-member")).toEqual([1]);
    expect(await via(post("/organization/update-member-role", { memberId: onShard(2), role: "admin" }), "/organization/update-member-role")).toEqual([2]);
    // set-active by the session (§3.2: the member row is read at O); passkey verify: the session before the flow cookie.
    expect(await via(post("/organization/set-active", { organizationId: onShard(2) }, { authorization: `Bearer ${onShard(1)}` }), "/organization/set-active")).toEqual([1]);
    const flow = await (await routeCookies()).flow(2);
    expect(await via(post("/passkey/verify-authentication", {}, { authorization: `Bearer ${onShard(1)}`, cookie: flow }), "/passkey/verify-authentication")).toEqual([1]);
    // A GET reads its query.
    expect(await via(new Request(`${ORIGIN}/api/auth/organization/list-team-members?teamId=${onShard(3)}`), "/organization/list-team-members")).toEqual([3]);
  });

  it("a POST's directory keys come from its body, never its query; a GET's from its query, never its body (review B-1)", async () => {
    const via = async (request: Request, route: string) => {
      const w = world();
      await routedFetch(w.host, request, route, {}, null);
      const call = w.calls.find((c) => c.method === "handle")!;
      expect(call.request!.headers.get(ROUTE_KEY_HEADER)).toBe(call.opts?.routeKey ?? null);
      return { handled: w.handled(), key: call.opts?.routeKey ?? null };
    };
    const [a, b] = ["a@query.test", "b@body.test"];
    // A client's `?email=` on a POST names neither the shard nor the route key: the body's email does.
    expect(await via(post("/sign-in/email", { email: b, password: "x" }, {}, `?email=${a}`), "/sign-in/email")).toEqual({ handled: [await dirShard("email", b)], key: `email:${encodeURIComponent(b)}` });
    expect(await via(post("/request-password-reset", { email: b }, {}, `?email=${a}`), "/request-password-reset")).toEqual({ handled: [await dirShard("email", b)], key: `email:${encodeURIComponent(b)}` });
    expect((await via(post("/sign-in/username", { username: "bob", password: "x" }, {}, "?username=alice"), "/sign-in/username")).handled).toEqual([await dirShard("username", "bob")]);
    expect((await via(post("/organization/check-slug", { slug: "body-slug" }, {}, "?slug=query-slug"), "/organization/check-slug")).handled).toEqual([await dirShard("slug", "body-slug")]);
    expect((await via(post("/sso/delete-provider", { providerId: "body-p" }, {}, "?providerId=query-p"), "/sso/delete-provider")).handled).toEqual([await dirShard("ssoProvider", "body-p")]);
    // The query alone on a POST: no key (shard 0 answers Better Auth's validation error, no route key sent).
    expect(await via(post("/sign-in/email", { password: "x" }, {}, `?email=${a}`), "/sign-in/email")).toEqual({ handled: [0], key: null });
    // A GET reads its query, never a body.
    expect((await via(new Request(`${ORIGIN}/api/auth/sso/get-provider?providerId=query-p`), "/sso/get-provider")).handled).toEqual([await dirShard("ssoProvider", "query-p")]);
    // revoke-user-session by the session token it reads (B-3), never a client's userId.
    expect((await via(post("/admin/revoke-user-session", { sessionToken: onShard(3), userId: onShard(1) }, { authorization: `Bearer ${onShard(2)}` }), "/admin/revoke-user-session")).handled).toEqual([3]);
    // /reset-password reads the body's token, then the query's (Better Auth's `ctx.body.token || ctx.query?.token`).
    const owner = world({ owns: (k) => k === 2 });
    await routedFetch(owner.host, post("/reset-password", { newPassword: "x" }, {}, `?token=${"A".repeat(24)}`), "/reset-password", {}, null);
    expect(owner.handled()).toEqual([2]);
  });

  it("a token no link of its kind can carry asks no shard (A-8): shard 0 answers", async () => {
    for (const token of ["short", "x".repeat(25), "has spaces in it 0123456"]) {
      const w = world({ owns: () => true });
      await routedFetch(w.host, post("/reset-password", { token, newPassword: "x" }), "/reset-password", {}, null);
      expect(w.calls.map((c) => `${c.method}@${c.shard}`)).toEqual(["handle@0"]);
    }
    const w = world({ owns: (s) => s === 2 });
    await routedFetch(w.host, post("/one-time-token/verify", { token: "y".repeat(257) }), "/one-time-token/verify", {}, null);
    expect(w.calls.map((c) => c.method)).toEqual(["handle"]);
  });

  it("a route cookie from another N fails its MAC (A-12): the next key decides", async () => {
    const flow = await (await routeCookies()).flow(2);
    const w = world();
    const eight: RouteHost = { ...w.host, n: 8 };
    await routedFetch(eight, new Request(`${ORIGIN}/api/auth/callback/google?state=s`, { headers: { cookie: flow } }), "/callback/google", {}, null);
    // No owner found by the probe (the fakes own nothing): shard 0, never the cookie's 2.
    expect(w.handled()).toEqual([0]);
  });

  it("a legacy (untagged) session token sets no home hint: never a guessed shard (Mira r4860754298)", async () => {
    const w = world({ answer: () => new Response("{}", { headers: { "set-cookie": `acme.session_token=${"L".repeat(32)}.sig; Max-Age=604800; Path=/` } }) });
    const res = await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/get-session`), "/get-session", {}, null);
    expect(res.headers.getSetCookie().some((c) => c.includes("auth_home"))).toBe(false);
  });

  it("a start without a hint keeps its drawn shard as the browser's hint, so a second tab's start goes there too (A-9)", async () => {
    const w = world();
    const first = await routedFetch(w.host, post("/sign-in/social", { provider: "google" }), "/sign-in/social", {}, null);
    const set = first.headers.getSetCookie();
    const drawn = w.handled()[0]!;
    expect(set.find((c) => c.startsWith("acme.auth_home="))).toMatch(new RegExp(`^acme\\.auth_home=${drawn}\\.[A-Za-z0-9_-]{22}; Path=/; HttpOnly; SameSite=Lax$`));
    const cookie = set.map((c) => c.split(";")[0]).join("; ");
    for (let i = 0; i < 4; i++) await routedFetch(w.host, post("/sign-in/social", { provider: "google" }, { cookie }), "/sign-in/social", {}, null);
    expect(new Set(w.handled())).toEqual(new Set([drawn]));
  });

  it("a misrouted consume is AuthMisrouted (500, logged), never AUTH_BUSY; an unreachable shard is AUTH_BUSY (Mira r4860754353)", async () => {
    const key = "198.51.100.7|/sign-in/email";
    const own = (await place(await placeKey, `rl:${key}`)) % N;
    const rule = { window: 10, max: 3 };
    const at = (remote: () => Promise<{ misrouted: string }>) => routedRateLimit({ n: N, self: (own + 1) % N, placeKey: () => placeKey, local: async () => ({ allowed: true, retryAfter: null }), remote });
    // The shard's refusal is a value (`{ misrouted }`, what `Auth.consume` answers: workerd's own test in
    // shards-routing.test.ts sends a real one), never matched on an error's message.
    const misrouted = await at(async () => ({ misrouted: `AuthMisrouted: routed to Auth shard ${own}, reached 9` })).consume(key, rule).then(() => null, (e: unknown) => e);
    const res = busyAnswer(misrouted);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthMisrouted" });
    for (const thrown of [new Error("down"), new Error("AuthMisrouted: a message alone proves nothing")]) {
      const down = await at(() => Promise.reject(thrown)).consume(key, rule).then(() => null, (e: unknown) => e);
      expect(busyAnswer(down).status).toBe(503);
    }
  });

  it("the internal headers: a client's are stripped first; a shard's redirect on an unrouted path is never forwarded (A-1)", async () => {
    const r = withoutRoutingHeaders(new Request(`${ORIGIN}/x`, { headers: { [ROUTED_SHARD_HEADER]: "2", [ROUTE_KEY_HEADER]: "email:a%40b.test", cookie: "c=1" } }));
    expect([r.headers.get(ROUTED_SHARD_HEADER), r.headers.get(ROUTE_KEY_HEADER), r.headers.get("cookie")]).toEqual([null, null, "c=1"]);
    const plain = new Request(`${ORIGIN}/x`);
    expect(withoutRoutingHeaders(plain)).toBe(plain);
    const leaked = noRouteRedirect(new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: "3" } }));
    expect(leaked.status).toBe(500);
    expect(leaked.headers.get(ROUTE_REDIRECT_HEADER)).toBeNull();
    expect(await leaked.json()).toMatchObject({ code: "AuthRouteLoop" });
    const ok = new Response("ok");
    expect(noRouteRedirect(ok)).toBe(ok);
  });
});

describe("the auth_org cookie (#217 c5b3, §3.1 step 4.3): it only picks the shard that checks the session's active org", () => {
  const ACTIVE = "/organization/get-full-organization";
  const req = (cookie?: string) =>
    new Request(`${ORIGIN}/api/auth${ACTIVE}`, { headers: { authorization: `Bearer ${onShard(2)}`, ...(cookie ? { cookie } : {}) } });
  /** Shards answering as the DO does: `from` redirects to `to` when the call carries the check; `to` serves. */
  const redirecting = (from: number, to: number) =>
    world({
      answer: (k, _r, opts) =>
        k === from && opts?.activeOrg ? new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: String(to) } }) : new Response("{}", opts?.activeOrg ? { headers: { [ORG_SHARD_HEADER]: String(k) } } : {}),
    });
  const orgCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith("acme.auth_org="))?.split(";")[0];

  it("no cookie: the session's shard checks and redirects once; the re-send carries no check, and the answer sets the cookie to the org's shard", async () => {
    const w = redirecting(2, 1);
    const res = await routedFetch(w.host, req(), ACTIVE, {}, null);
    expect(res.status).toBe(200);
    expect(w.handled()).toEqual([2, 1]);
    // Seeded (the re-send keeps the check, so it may redirect again): the second call carries it, caught here.
    expect(w.calls.map((c) => c.opts?.activeOrg === true)).toEqual([true, false]);
    expect(w.calls.map((c) => c.request?.headers.has(ACTIVE_ORG_HEADER))).toEqual([true, false]);
    expect(w.calls.map((c) => c.request?.headers.get(ROUTED_SHARD_HEADER))).toEqual(["2", "1"]);
    expect(res.headers.has(ORG_SHARD_HEADER)).toBe(false);
    const cookie = orgCookie(res)!;
    expect(cookie).toMatch(/^acme\.auth_org=1\./);
    // With it, straight to shard 1, which checks: one call, and no new cookie (it already names 1).
    const again = redirecting(2, 1);
    const res2 = await routedFetch(again.host, req(cookie), ACTIVE, {}, null);
    expect(again.handled()).toEqual([1]);
    expect(again.calls[0]!.opts?.activeOrg).toBe(true);
    expect(again.calls[0]!.request!.headers.has(ACTIVE_ORG_HEADER)).toBe(true);
    expect(again.calls[0]!.request!.headers.get(ROUTED_SHARD_HEADER)).toBe("1");
    expect(orgCookie(res2)).toBeUndefined();
    // Header-only (older DO) reading of the same new-Worker requests produces identical redirect and cookie behavior.
    const oldDo = world({
      answer: (k, r) =>
        k === 2 && r.headers.has(ACTIVE_ORG_HEADER)
          ? new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: "1" } })
          : new Response("{}", r.headers.has(ACTIVE_ORG_HEADER) ? { headers: { [ORG_SHARD_HEADER]: String(k) } } : {}),
    });
    const resOld = await routedFetch(oldDo.host, req(), ACTIVE, {}, null);
    expect(resOld.status).toBe(200);
    expect(oldDo.handled()).toEqual([2, 1]);
    expect(orgCookie(resOld)).toMatch(/^acme\.auth_org=1\./);
  });

  it("a forged MAC (its first character changed, #391), or no session beside it: the cookie is ignored, the session decides", async () => {
    const cookie = (await routeCookies()).org;
    const valid = await cookie(3);
    const [name, value] = valid.split("=") as [string, string];
    const [k, mac] = value.split(".") as [string, string];
    const forged = `${name}=${k}.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`;
    // The MAC alone differs: the cookie keeps its shape, so it is refused by the MAC check, not by its form.
    expect(forged).not.toBe(valid);
    expect(forged.length).toBe(valid.length);
    const w = world();
    await routedFetch(w.host, req(forged), ACTIVE, {}, null);
    expect(w.handled()).toEqual([2]);
    // No session: no shard is asked to check an active org (Better Auth's 401 comes from shard 0).
    const w2 = world();
    await routedFetch(w2.host, new Request(`${ORIGIN}/api/auth${ACTIVE}`, { headers: { cookie: valid } }), ACTIVE, {}, null);
    expect(w2.handled()).toEqual([0]);
    expect(w2.calls[0]!.opts?.activeOrg).toBeUndefined();
    expect(w2.calls[0]!.request!.headers.has(ACTIVE_ORG_HEADER)).toBe(false);
    expect(w2.calls[0]!.request!.headers.get(ROUTED_SHARD_HEADER)).toBe("0");
  });

  it("an id or slug the request names wins over the cookie and carries no check; a client's own check header is dropped", async () => {
    const valid = await (await routeCookies()).org(3);
    const w = world();
    const id = onShard(0);
    await routedFetch(w.host, new Request(`${ORIGIN}/api/auth${ACTIVE}?organizationId=${id}`, { headers: { authorization: `Bearer ${onShard(2)}`, cookie: valid, [ACTIVE_ORG_HEADER]: "1" } }), ACTIVE, {}, null);
    expect(w.handled()).toEqual([0]);
    expect(w.calls[0]!.opts?.activeOrg).toBeUndefined();
    expect(w.calls[0]!.request!.headers.has(ACTIVE_ORG_HEADER)).toBe(false);
  });

  it("an answer naming no active org clears a cookie the request carried; one naming none without a cookie sets nothing", async () => {
    const valid = await (await routeCookies()).org(3);
    const none = world({ answer: () => new Response("null", { headers: { [ORG_SHARD_HEADER]: "" } }) });
    const cleared = await routedFetch(none.host, req(valid), ACTIVE, {}, null);
    expect(cleared.headers.getSetCookie().find((c) => c.startsWith("acme.auth_org="))).toMatch(/^acme\.auth_org=; .*Max-Age=0/);
    const fresh = await routedFetch(none.host, req(), ACTIVE, {}, null);
    expect(fresh.headers.getSetCookie()).toEqual([]);
    expect(fresh.headers.has(ORG_SHARD_HEADER)).toBe(false);
  });

  it("a legacy (untagged) session token: a valid cookie is not followed; the token's own shard checks (Mira r4902676948)", async () => {
    const valid = await (await routeCookies()).org(3);
    const legacy = "LegacyToken0123456789abcdefABCDEF";
    const w = world();
    await routedFetch(w.host, new Request(`${ORIGIN}/api/auth${ACTIVE}`, { headers: { authorization: `Bearer ${legacy}`, cookie: valid } }), ACTIVE, {}, null);
    // Seeded (the cookie taken beside any session): shard 3 would be asked, caught here.
    expect(w.handled()).toEqual([0]);
    expect(w.calls[0]!.opts?.activeOrg).toBe(true);
    expect(w.calls[0]!.request!.headers.has(ACTIVE_ORG_HEADER)).toBe(true);
    expect(w.calls[0]!.request!.headers.get(ROUTED_SHARD_HEADER)).toBe("0");
  });

  it("sign-up passes pre-parsed bodyFields via AuthHandleOptions; non-JSON or non-object bodies yield {} and non-pre-reserve routes omit it (#250)", async () => {
    const w = world();
    await routedFetch(w.host, new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "New@Example.test", username: "newuser", password: "pw", name: "N" }) }), "/sign-up/email", {}, null);
    expect(w.calls[0]!.opts?.bodyFields).toEqual({ email: "New@Example.test", username: "newuser" });
    // Non-JSON content type (form-urlencoded) and non-object JSON bodies produce `{}` (no pre-reserved keys, matching DO `#bodyKeys`).
    for (const [headers, body] of [
      [{ "content-type": "application/x-www-form-urlencoded" }, "email=form%40example.test&password=pw"],
      [{ "content-type": "application/json" }, JSON.stringify(["not", "an", "object"])],
      [{ "content-type": "application/json" }, JSON.stringify("just-a-string")],
      [{ "content-type": "application/json" }, "null"],
      [{ "content-type": "application/json" }, "{broken json"],
    ] as const) {
      const wn = world();
      await routedFetch(wn.host, new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers, body }), "/sign-up/email", {}, null);
      expect(wn.calls[0]!.opts?.bodyFields, body).toEqual({});
    }
    const w2 = world();
    await routedFetch(w2.host, new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "New@Example.test", password: "pw" }) }), "/sign-in/email", {}, null);
    expect(w2.calls[0]!.opts?.bodyFields).toBeUndefined();
  });

  it("the cookie is set only when the answer moves it from the one the request carried, whichever key routed it (Mira r4902676953)", async () => {
    const cookies = await routeCookies();
    const naming = (k: number) => world({ answer: () => new Response("{}", { headers: { [ORG_SHARD_HEADER]: String(k) } }) });
    const byId = (cookie?: string) => new Request(`${ORIGIN}/api/auth${ACTIVE}?organizationId=${onShard(0)}`, { headers: { authorization: `Bearer ${onShard(2)}`, ...(cookie ? { cookie } : {}) } });
    // Routed by the id to 0, the cookie already naming 0: nothing moved, no Set-Cookie.
    const same = await routedFetch(naming(0).host, byId(await cookies.org(0)), ACTIVE, {}, null);
    expect(same.headers.getSetCookie()).toEqual([]);
    expect(same.headers.has(ORG_SHARD_HEADER)).toBe(false);
    // The same with the cookie naming 3: moved, set to 0.
    const moved = await routedFetch(naming(0).host, byId(await cookies.org(3)), ACTIVE, {}, null);
    expect(orgCookie(moved)).toMatch(/^acme\.auth_org=0\./);
    // A browser with none gets it the first time, and not again once it carries it.
    const first = await routedFetch(naming(2).host, req(), ACTIVE, {}, null);
    expect(orgCookie(first)).toMatch(/^acme\.auth_org=2\./);
    const after = await routedFetch(naming(2).host, req(orgCookie(first)), ACTIVE, {}, null);
    expect(after.headers.getSetCookie()).toEqual([]);
  });
});
