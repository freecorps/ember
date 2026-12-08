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
import { afterEach, describe, expect, it } from "vitest";
import { ORIGIN, rnd, worker } from "./helpers.ts";
import { feedDefaults, feedSwitch, feedWorkerOf } from "./worker.ts";

const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const GRANT = /^eg1\./;
const HOOK = Symbol.for("ember.singletonStub");
const g = globalThis as unknown as Record<symbol, unknown>;

type Form = "full" | "lazy";
type Answer = { status: number; body: string; grant: string | null; cookies: string[] };

const request = (path: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`${ORIGIN}/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const answer = async (r: Response): Promise<Answer> => ({ status: r.status, body: await r.text(), grant: r.headers.get("set-auth-grant"), cookies: r.headers.getSetCookie() });

/** `path` through a Worker of the feed object `name`, and the Auth DO RPCs it made (the runtime's count-only hook). */
async function through(name: string, disabled: boolean, form: Form, path: string, headers: Record<string, string>, body?: unknown) {
  const calls: string[] = [];
  Object.defineProperty(g, HOOK, { value: (_kind: string, method: string) => void calls.push(method), configurable: true, writable: true });
  try {
    const w = feedWorkerOf(name, disabled)[form];
    const r = await w.fetch(request(path, headers, body));
    return { ...(await answer(r!)), calls };
  } finally {
    delete g[HOOK];
  }
}

const stubOf = (name: string) => env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name));

/** What the Auth DO's own Better Auth answers to `path` (no Ember code in between). */
async function betterAuth(name: string, path: string, headers: Record<string, string>): Promise<Answer> {
  return runInDurableObject(stubOf(name), async (instance) => {
    const inner = (instance as unknown as { inner: { auth: { handler(r: Request): Promise<Response> } } }).inner;
    return answer(await inner.auth.handler(request(path, headers)));
  });
}

const pair = (setCookie: string) => setCookie.split(";")[0]!;
const cookieNamed = (cookies: string[], name: string) => cookies.map(pair).find((c) => c.startsWith(`${name}=`)) ?? null;

describe("Worker refresh and Better Auth's disabledPaths (#358)", () => {
  afterEach(() => void Object.assign(feedSwitch, feedDefaults));

  it("bearer, cookie and colo grants to a disabled /token: Better Auth's 404, one DO call, no mint (full and lazy)", async () => {
    const name = `disabled-${rnd()}`;
    // The app as it was: /token served, grants issued for each transport.
    const up = await through(name, false, "full", "/sign-up/email", {}, { email: `d-${rnd()}@example.com`, password: "correct horse battery staple", name: "D" });
    expect(up.status).toBe(200);
    const sessionCookie = cookieNamed(up.cookies, "acme.session_token")!;
    expect(sessionCookie).not.toBeNull();
    const session = decodeURIComponent(sessionCookie.slice(sessionCookie.indexOf("=") + 1));
    // A bearer request that sends no grant: the DO path, its grant handed back and put in the colo cache.
    const bearerFirst = await through(name, false, "full", "/token", { authorization: `Bearer ${session}` });
    expect(bearerFirst).toMatchObject({ status: 200, grant: expect.stringMatching(GRANT) });
    const grant = bearerFirst.grant!;
    // A cookie request: the grant cookie.
    const cookieFirst = await through(name, false, "full", "/token", { cookie: sessionCookie });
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
    const base = feedWorkerOf(name, false).full;
    for (const [leg, headers] of Object.entries(legs)) {
      const before = base.workerStats();
      const r = await through(name, false, "full", "/token", headers);
      expect(r.status, leg).toBe(200);
      expect(JSON.parse(r.body).token, leg).toMatch(JWT);
      const after = base.workerStats();
      const fellBack = Object.entries(after.refreshFallbacks).filter(([k, n]) => n > before.refreshFallbacks[k as keyof typeof before.refreshFallbacks]).map(([k]) => k);
      expect({ minted: after.refreshes - before.refreshes, fellBack }, leg).toEqual({ minted: 1, fellBack: [] });
      expect(r.calls, leg).not.toContain("handle");
    }

    // The deploy that lists /token and /jwks in disabledPaths: the object boots under that config.
    feedSwitch.variant = "noToken";
    await evictDurableObject(stubOf(name));
    await runInDurableObject(stubOf(name), () => undefined);
    // The DO serves no feed: `signingKey()` refuses, so no Worker can mint from it either.
    const key = (await (await worker.fetch(`${ORIGIN}/__test/signing-key?ns=AUTH_FEED&name=${name}`)).json()) as { ok: boolean; name?: string };
    expect(key).toEqual(expect.objectContaining({ ok: false }));
    expect(JSON.stringify(key)).toContain("RefreshDisabled");

    const off = feedWorkerOf(name, true);
    for (const form of ["full", "lazy"] as const) {
      for (const [leg, headers] of Object.entries(legs)) {
        for (const path of ["/token", "/token/"]) {
          const label = `${form}, ${leg}, ${path}`;
          const ba = await betterAuth(name, path, headers);
          expect(ba, label).toEqual({ status: 404, body: "Not Found", grant: null, cookies: [] });
          const r = await through(name, true, form, path, headers);
          expect({ status: r.status, body: r.body, grant: r.grant, cookies: r.cookies }, label).toEqual(ba);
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
    const served = await through(name, false, "full", "/jwks", {});
    expect(served.status).toBe(200);
    expect(Array.isArray(JSON.parse(served.body).keys)).toBe(true);
    feedSwitch.variant = "noToken";
    await evictDurableObject(stubOf(name));
    await runInDurableObject(stubOf(name), () => undefined);
    const ba = await betterAuth(name, "/jwks", {});
    expect(ba).toEqual({ status: 404, body: "Not Found", grant: null, cookies: [] });
    for (const form of ["full", "lazy"] as const) {
      const r = await through(name, true, form, "/jwks", {});
      expect({ status: r.status, body: r.body, grant: r.grant, cookies: r.cookies }, form).toEqual(ba);
      expect(r.calls, form).toEqual(["handle"]);
    }
    expect(feedWorkerOf(name, true).lazy.loaded()).toBe(false);
  });
});
