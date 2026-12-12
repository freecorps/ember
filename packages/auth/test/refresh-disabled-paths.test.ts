/**
 * #358: `ember.refresh` mode `"worker"` honours Better Auth's `disabledPaths`. An app that issued grants, then lists
 * `/token` (and `/jwks`) in `disabledPaths`: a `worker`-mode Worker built from that config has no refresh path, so a
 * bearer request with its grant, a cookie request with its grant cookie, and a bearer request whose grant sits in the
 * colo cache each get Better Auth's own 404 (the answer of the Auth DO's Better Auth instance itself, compared byte
 * for byte), with exactly one call to the Auth DO (`handle`) and no mint. The DO booted under that config serves no
 * feed (`signingKey()` refuses), so no Worker could mint either. The controls show each transport minted in the
 * Worker before. Requests go straight to `emberAuth.fetch` / `emberAuthLazy.fetch` without an `ExecutionContext`: no
 * background feed refresh runs, so the counts are the request's own.
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REFRESH_HEADER } from "../src/refresh/issue.ts";
import type { AuthRpc } from "../src/worker.ts";
import { ORIGIN, rnd, worker } from "./helpers.ts";
import { feedAuthOf, feedDefaults, feedSwitch, feedWorkerOf } from "./worker.ts";

const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const GRANT = /^eg1\./;
const HOOK = Symbol.for("ember.singletonStub");
const g = globalThis as unknown as Record<symbol, unknown>;

type Form = "full" | "lazy";
/** Which Worker (`feedWorkerOf`): `BASE` serves /token, `OFF` lists `DISABLED_PATHS`. */
type Kind = { disabled?: boolean; plugin?: boolean; turnstile?: boolean; unreadable?: boolean };
const BASE: Kind = {};
const OFF: Kind = { disabled: true };
type Answer = { status: number; body: string; grant: string | null; jwt: string | null; cookies: string[] };

const request = (path: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`${ORIGIN}/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const answer = async (r: Response): Promise<Answer> => ({ status: r.status, body: await r.text(), grant: r.headers.get("set-auth-grant"), jwt: r.headers.get("set-auth-jwt"), cookies: r.headers.getSetCookie() });

/** `path` through a Worker of the feed object `name`, and the Auth DO RPCs it made (the runtime's count-only hook). */
async function through(name: string, kind: Kind, form: Form, path: string, headers: Record<string, string>, body?: unknown) {
  const calls: string[] = [];
  Object.defineProperty(g, HOOK, { value: (_kind: string, method: string) => void calls.push(method), configurable: true, writable: true });
  try {
    const w = feedWorkerOf(name, kind)[form];
    const r = await w.fetch(request(path, headers, body));
    return { ...(await answer(r!)), calls };
  } finally {
    delete g[HOOK];
  }
}

const stubOf = (name: string) => env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name));

/** What the Auth DO's own Better Auth answers to `path` (no Ember code in between). */
async function betterAuth(name: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Answer> {
  return runInDurableObject(stubOf(name), async (instance) => {
    const inner = (instance as unknown as { inner: { auth: { handler(r: Request): Promise<Response> } } }).inner;
    return answer(await inner.auth.handler(request(path, headers, body)));
  });
}

/** The object `name` booted again under the config variant `variant` (a deploy). */
async function reboot(name: string, variant: NonNullable<typeof feedSwitch.variant>) {
  feedSwitch.variant = variant;
  await runInDurableObject(stubOf(name), () => undefined);
  await evictDurableObject(stubOf(name));
  await runInDurableObject(stubOf(name), () => undefined);
}

/** `signingKey()` as a Worker sees it across the RPC boundary. */
const signingKey = async (name: string) => (await (await worker.fetch(`${ORIGIN}/__test/signing-key?ns=AUTH_FEED&name=${name}`)).json()) as { ok: boolean; name?: string };

const pair = (setCookie: string) => setCookie.split(";")[0]!;
const cookieNamed = (cookies: string[], name: string) => cookies.map(pair).find((c) => c.startsWith(`${name}=`)) ?? null;

describe("Worker refresh and Better Auth's disabledPaths (#358)", () => {
  // The feed's clock, the object's and its Workers', frozen: no snapshot ages past A and no A/2 pacing window ends
  // between two requests of a test, whatever the machine's load (#330).
  beforeEach(() => void (feedSwitch.clock = Date.now()));
  afterEach(() => void Object.assign(feedSwitch, feedDefaults));

  it("bearer, cookie and colo grants to a disabled /token: Better Auth's 404, one DO call, no mint (full and lazy)", async () => {
    const name = `disabled-${rnd()}`;
    // The app as it was: /token served, grants issued for each transport.
    const up = await through(name, BASE, "full", "/sign-up/email", {}, { email: `d-${rnd()}@example.com`, password: "correct horse battery staple", name: "D" });
    expect(up.status).toBe(200);
    const sessionCookie = cookieNamed(up.cookies, "acme.session_token")!;
    expect(sessionCookie).not.toBeNull();
    const session = decodeURIComponent(sessionCookie.slice(sessionCookie.indexOf("=") + 1));
    // A bearer request that sends no grant: the DO path, its grant handed back and put in the colo cache.
    const bearerFirst = await through(name, BASE, "full", "/token", { authorization: `Bearer ${session}` });
    expect(bearerFirst).toMatchObject({ status: 200, grant: expect.stringMatching(GRANT) });
    const grant = bearerFirst.grant!;
    // A cookie request: the grant cookie.
    const cookieFirst = await through(name, BASE, "full", "/token", { cookie: sessionCookie });
    expect(cookieFirst.status).toBe(200);
    expect(cookieNamed(cookieFirst.cookies, "acme.session_grant")).toMatch(/^acme\.session_grant=eg1\./);
    // The browser's jar after both answers: the session cookie, `session_data`, the grant cookie.
    const jar = new Map<string, string>();
    for (const c of [...up.cookies, ...cookieFirst.cookies].map(pair)) jar.set(c.slice(0, c.indexOf("=")), c);
    const cookie = [...jar.values()].join("; ");

    const legs: Record<string, Record<string, string>> = {
      "bearer + grant": { authorization: `Bearer ${session}`, "x-ember-grant": grant },
      "cookie + grant cookie": { cookie },
      "bearer + colo grant": { authorization: `Bearer ${session}` },
    };
    // Controls: each leg minted in the Worker (no DO call but the feed's own) while /token was served.
    const base = feedWorkerOf(name, BASE).full;
    for (const [leg, headers] of Object.entries(legs)) {
      const before = base.workerStats();
      const r = await through(name, BASE, "full", "/token", headers);
      expect(r.status, leg).toBe(200);
      expect(JSON.parse(r.body).token, leg).toMatch(JWT);
      const after = base.workerStats();
      const fellBack = Object.entries(after.refreshFallbacks).filter(([k, n]) => n > before.refreshFallbacks[k as keyof typeof before.refreshFallbacks]).map(([k]) => k);
      expect({ minted: after.refreshes - before.refreshes, fellBack }, leg).toEqual({ minted: 1, fellBack: [] });
      expect(r.calls, leg).not.toContain("handle");
    }

    // The deploy that lists /token and /jwks in disabledPaths: the object boots under that config.
    await reboot(name, "noToken");
    // The DO serves no feed: `signingKey()` refuses, so no Worker can mint from it either.
    const key = await signingKey(name);
    expect(key).toEqual(expect.objectContaining({ ok: false }));
    expect(JSON.stringify(key)).toContain("RefreshDisabled");

    const off = feedWorkerOf(name, OFF);
    for (const form of ["full", "lazy"] as const) {
      for (const [leg, headers] of Object.entries(legs)) {
        for (const path of ["/token", "/token/"]) {
          const label = `${form}, ${leg}, ${path}`;
          const ba = await betterAuth(name, path, headers);
          expect(ba, label).toEqual({ status: 404, body: "Not Found", grant: null, jwt: null, cookies: [] });
          const r = await through(name, OFF, form, path, headers);
          expect({ status: r.status, body: r.body, grant: r.grant, jwt: r.jwt, cookies: r.cookies }, label).toEqual(ba);
          expect(r.calls, label).toEqual(["handle"]);
        }
      }
    }
    // No refresh path was built: nothing minted, nothing fell back.
    expect(off.full.workerStats()).toMatchObject({ refreshes: 0 });
    expect(Object.values(off.full.workerStats().refreshFallbacks).every((n) => n === 0)).toBe(true);
    expect(off.lazy.loaded()).toBe(false);
  });

  it("a disabled /jwks: Better Auth's 404 through the Auth DO, never the Worker's cached key set", async () => {
    const name = `disabled-jwks-${rnd()}`;
    // Control: the Worker answers /jwks from its verifier's cache.
    const served = await through(name, BASE, "full", "/jwks", {});
    expect(served.status).toBe(200);
    expect(Array.isArray(JSON.parse(served.body).keys)).toBe(true);
    await reboot(name, "noToken");
    const ba = await betterAuth(name, "/jwks", {});
    expect(ba).toEqual({ status: 404, body: "Not Found", grant: null, jwt: null, cookies: [] });
    for (const form of ["full", "lazy"] as const) {
      const r = await through(name, OFF, form, "/jwks", {});
      expect({ status: r.status, body: r.body, grant: r.grant, jwt: r.jwt, cookies: r.cookies }, form).toEqual(ba);
      expect(r.calls, form).toEqual(["handle"]);
    }
    expect(feedWorkerOf(name, OFF).lazy.loaded()).toBe(false);
  });

  it("a disabled /sign-in/email (m2): the DO's 404, no Turnstile gate and no password plan in the Worker (full and lazy)", async () => {
    const name = `disabled-signin-${rnd()}`;
    await reboot(name, "noToken");
    const body = { email: `s-${rnd()}@example.com`, password: "correct horse battery staple" };
    const ba = await betterAuth(name, "/sign-in/email", {}, body);
    expect(ba).toEqual({ status: 404, body: "Not Found", grant: null, jwt: null, cookies: [] });
    // Controls: a Worker that does not know the path is disabled runs the gate (500: no secret bound, no network
    // call, no DO call) or the password plan (`credentialHash`, then the DO's 404).
    const gated = await through(name, { turnstile: true }, "full", "/sign-in/email", {}, body);
    expect({ status: gated.status, calls: gated.calls }).toEqual({ status: 500, calls: [] });
    expect(JSON.parse(gated.body)).toMatchObject({ code: "CAPTCHA_NOT_CONFIGURED" });
    const planned = await through(name, BASE, "full", "/sign-in/email", {}, body);
    expect({ status: planned.status, calls: planned.calls }).toEqual({ status: 404, calls: ["credentialHash", "handle"] });
    // Listed: forwarded as is, before the gate and the plan.
    for (const kind of [OFF, { disabled: true, turnstile: true }]) {
      for (const form of ["full", "lazy"] as const) {
        const label = `${form}, ${JSON.stringify(kind)}`;
        const w = feedWorkerOf(name, kind).full;
        const before = w.workerStats();
        const r = await through(name, kind, form, "/sign-in/email", {}, body);
        expect({ status: r.status, body: r.body, grant: r.grant, jwt: r.jwt, cookies: r.cookies }, label).toEqual(ba);
        expect(r.calls, label).toEqual(["handle"]);
        expect([w.workerStats().workerHashes, w.workerStats().workerVerifies], label).toEqual([before.workerHashes, before.workerVerifies]);
      }
      expect(feedWorkerOf(name, kind).lazy.loaded()).toBe(false);
    }
  });

  it("an unreadable disabledPaths (a number): the Worker serves no auth path itself, every one goes to the DO", async () => {
    const name = `disabled-unreadable-${rnd()}`;
    const UNREADABLE: Kind = { unreadable: true };
    const w = feedWorkerOf(name, UNREADABLE);
    expect(w.full.staticSettings.disabledPaths).toBeNull();
    expect(w.full.staticSettings.refresh).toBeUndefined();
    // The DO here reads none (its own config): what reaches it gets its answer, with one call each.
    const body = { email: `u-${rnd()}@example.com`, password: "correct horse battery staple" };
    for (const form of ["full", "lazy"] as const) {
      const before = w.full.workerStats();
      const jwks = await through(name, UNREADABLE, form, "/jwks", {});
      expect({ status: jwks.status, calls: jwks.calls }, form).toEqual({ status: 200, calls: ["handle"] });
      expect(Array.isArray(JSON.parse(jwks.body).keys), form).toBe(true);
      const signIn = await through(name, UNREADABLE, form, "/sign-in/email", {}, body);
      // The DO's own answer to the request as is (no Worker plan: under `strictHashing` it hashes nothing itself).
      const direct = await runInDurableObject(stubOf(name), async (instance) =>
        answer(await (instance as unknown as { inner: { handle(r: Request): Promise<Response> } }).inner.handle(request("/sign-in/email", {}, body))),
      );
      expect({ status: signIn.status, body: signIn.body, calls: signIn.calls }, form).toEqual({ status: direct.status, body: direct.body, calls: ["handle"] });
      expect([w.full.workerStats().workerHashes, w.full.workerStats().workerVerifies], form).toEqual([before.workerHashes, before.workerVerifies]);
    }
    expect(w.lazy.loaded()).toBe(false);
  });

  it("a plugin's init disables /token (B1): the DO issues no grant and refuses the key, so the Worker's /token is Better Auth's 404", async () => {
    const name = `disabled-plugin-${rnd()}`;
    // The app as it was: a session, and a grant the DO path issued.
    const up = await through(name, BASE, "full", "/sign-up/email", {}, { email: `p-${rnd()}@example.com`, password: "correct horse battery staple", name: "P" });
    expect(up.status).toBe(200);
    const sessionCookie = cookieNamed(up.cookies, "acme.session_token")!;
    const session = decodeURIComponent(sessionCookie.slice(sessionCookie.indexOf("=") + 1));
    // The reviewer's probe: /get-session (never disabled) hands out a grant from the DO path, and no isolate fetched a
    // key for it (a Worker of the version that adds the plugin starts in a new isolate). Asked of the DO as a Worker's
    // DO call asks (`refresh: true`): through this test's `BASE` Worker, #217 Q12 (on by default in mode "worker", G1)
    // would take /token's checks first and leave a key in the isolate's refresh path, which the `PLUGIN` Worker below
    // shares (the same static settings: they cannot see the plugin) as one isolate would, not as a new version's does.
    const issued = await (stubOf(name) as unknown as AuthRpc).handle(request("/get-session", { authorization: `Bearer ${session}` }), undefined, { refresh: true });
    expect(issued.status).toBe(200);
    await issued.text();
    const grant = issued.headers.get(REFRESH_HEADER)!;
    expect(grant).toMatch(GRANT);
    expect((await signingKey(name)).ok).toBe(true);

    // The deploy that adds the plugin: the config shows no disabledPaths, so the Worker still builds its refresh path.
    await reboot(name, "pluginNoToken");
    const PLUGIN: Kind = { plugin: true };
    const w = feedWorkerOf(name, PLUGIN);
    expect(w.full.staticSettings.refresh?.mode).toBe("worker");
    // The DO read Better Auth's resolved options at boot: the mode is off there.
    const key = await signingKey(name);
    expect(key.ok).toBe(false);
    expect(JSON.stringify(key)).toContain("RefreshDisabled");
    const ba = await betterAuth(name, "/token", { authorization: `Bearer ${session}` });
    expect(ba).toEqual({ status: 404, body: "Not Found", grant: null, jwt: null, cookies: [] });

    // /token with that grant: the cold isolate asks for the key once, the DO refuses it (`RefreshDisabled`:
    // `do-disabled`, no key call for A/2), and the DO path answers Better Auth's 404; the lazy form shares the path,
    // inside the pacing: the DO path only. The grant issued before the boot is redeemable nowhere (D-70).
    const headers = { authorization: `Bearer ${session}`, "x-ember-grant": grant };
    const before = w.full.workerStats();
    const expected = { full: ["signingKey", "handle"], lazy: ["handle"] };
    for (const form of ["full", "lazy"] as const) {
      const r = await through(name, PLUGIN, form, "/token", headers);
      expect({ status: r.status, body: r.body, grant: r.grant, jwt: r.jwt, cookies: r.cookies }, form).toEqual(ba);
      expect(r.calls, form).toEqual(expected[form]);
    }
    const after = w.full.workerStats();
    expect({ minted: after.refreshes - before.refreshes, disabled: after.refreshFallbacks["do-disabled"] - before.refreshFallbacks["do-disabled"] }).toEqual({ minted: 0, disabled: 2 });
    // /get-session (not disabled): Better Auth's answer, with no grant and no Ember JWT (a `set-auth-jwt` header is
    // Better Auth's own jwt plugin on a path the app left enabled: present exactly when Better Auth's is).
    const baSession = await betterAuth(name, "/get-session", { authorization: `Bearer ${session}` });
    expect(baSession.status).toBe(200);
    for (const form of ["full", "lazy"] as const) {
      const r = await through(name, PLUGIN, form, "/get-session", { authorization: `Bearer ${session}` });
      expect({ status: r.status, grant: r.grant, jwt: r.jwt !== null, calls: r.calls }, form).toEqual({ status: 200, grant: null, jwt: baSession.jwt !== null, calls: ["handle"] });
      expect(JSON.parse(r.body).session.token, form).toBe(JSON.parse(baSession.body).session.token);
    }
    expect(w.lazy.loaded()).toBe(false);
  });
});
