/**
 * Q12's Worker path units (docs/design/get-session-worker.md §2, §7 "Worker path units"), over the Node fake DO: every
 * `/get-session` reason and where it is decided, `b` tampered with, of another `sid`, of the wrong kind, past the inflate
 * cap; M3 (a query string, a `POST`, the path off: one plain `handle`, no admission, also with the 4 slots full);
 * admission shared with `/token`; a cold isolate; the colo grant; and pacing (D-b20): a request the Worker cannot serve
 * costs the DO exactly one call, with a failing DO and a failing cache. Fake clocks for every protocol time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealBody, type GrantBody } from "../../src/refresh/body.ts";
import { hash16, openGrant, type GrantPayload } from "../../src/refresh/grant.ts";
import type { AuthRefreshStaticSettings } from "../../src/settings.ts";
import { A, FakeAuth, FakeCache, gate, ISSUER, makePath, pathOptions, refresh, T0, TOKEN, tokenRequest, waitUntil, type Clock } from "./refresh-fake-do.ts";

let clock: Clock;
let fake: FakeAuth;
beforeEach(async () => {
  clock = { t: T0 };
  fake = await new FakeAuth(clock).init();
});

const ISO = "2027-01-01T00:00:00.000Z";
const SESSION = { expiresAt: ISO, token: "", createdAt: ISO, updatedAt: ISO, ipAddress: "", userAgent: "", userId: "u1", id: "s1" };
const USER = { name: "A", email: "a@example.com", emailVerified: false, image: null, createdAt: ISO, updatedAt: ISO, id: "u1" };
const OUT: GrantBody = { k: "out", s: SESSION, u: USER, h: [] };

const settingsOf = (getSession: AuthRefreshStaticSettings["getSession"] | null = { on: true }): AuthRefreshStaticSettings => {
  const base = pathOptions(fake, clock).settings;
  return getSession === null ? base : { ...base, getSession };
};
const gsPath = (getSession?: AuthRefreshStaticSettings["getSession"] | null, over: Parameters<typeof makePath>[2] = {}) => makePath(fake, clock, { settings: settingsOf(getSession), ...over });

/** A grant for `TOKEN` whose body is `body`, sealed for `ids` (the grant's own by default). */
async function withBody(over: Partial<GrantPayload> = {}, body: GrantBody = OUT, ids?: { sid: string; th: string }) {
  const sid = over.sid ?? "s1";
  const b = await sealBody(fake.subkeys.body, ids ?? { sid, th: await hash16(TOKEN) }, body);
  return fake.grant(TOKEN, { b, bk: body.k, ...over });
}

function gsRequest(o: { grant?: string | null; method?: string; query?: string; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, ...o.headers };
  if (o.grant) headers["x-ember-grant"] = o.grant;
  return new Request(`${ISSUER}/api/auth/get-session${o.query ?? ""}`, { method: o.method ?? "GET", headers });
}

/** One `/get-session` through the path: what it decided, its answer, and the DO calls it made. */
async function getSession(path: ReturnType<typeof makePath>, req: Request, ctx?: { waitUntil(p: Promise<unknown>): void }) {
  const before = structuredClone(path.stats);
  const calls = { ...fake.calls };
  const r = await path.send(req, {}, ctx, undefined);
  const served = path.stats.getSessions > before.getSessions;
  const reason = (Object.keys(path.stats.getSessionFallbacks) as Array<keyof typeof before.getSessionFallbacks>).find((k) => path.stats.getSessionFallbacks[k] > before.getSessionFallbacks[k]) ?? null;
  // `/token`'s counters never move for a `/get-session`.
  expect(path.stats.refreshes).toBe(before.refreshes);
  expect(path.stats.refreshFallbacks).toEqual(before.refreshFallbacks);
  const doCalls = { signingKey: fake.calls.signingKey - calls.signingKey, invalidations: fake.calls.invalidations - calls.invalidations, handle: fake.calls.handle - calls.handle };
  return { served, reason, r, text: await r.clone().text(), doCalls, grant: r.headers.get("set-auth-grant") };
}

const waitFor = async (cond: () => boolean) => {
  while (!cond()) await new Promise((r) => setTimeout(r, 2));
};

describe("the answer (§1.3)", () => {
  it("served from b: Better Auth's body with the request's token, its headers, a JWT from g.p, the derived grant", async () => {
    const path = gsPath();
    const g = await withBody();
    const a = await getSession(path, gsRequest({ grant: g }));
    expect(a).toMatchObject({ served: true, reason: null, doCalls: { signingKey: 1, invalidations: 0, handle: 0 } });
    expect(a.text).toBe(JSON.stringify({ session: { ...SESSION, token: TOKEN }, user: USER }));
    expect(Object.fromEntries([...a.r.headers].filter(([k]) => k !== "set-auth-jwt" && k !== "set-auth-grant"))).toEqual({
      "content-type": "application/json",
      "cache-control": "no-store",
      pragma: "no-cache",
      "access-control-expose-headers": "set-auth-jwt",
    });
    expect(a.r.headers.getSetCookie()).toEqual([]);
    const jwt = await fake.verify(a.r.headers.get("set-auth-jwt")!);
    expect(jwt.payload).toMatchObject({ sub: "u1", email: "a@example.com" });
    // The derived grant keeps b: the next request is served from it, with no DO call.
    const next = (await openGrant(a.grant!, () => fake.subkeys.grant))!.payload;
    expect(next.b).toBe((await openGrant(g, () => fake.subkeys.grant))!.payload.b);
    expect(await getSession(path, gsRequest({ grant: a.grant }))).toMatchObject({ served: true, doCalls: { signingKey: 0, invalidations: 0, handle: 0 } });
  });

  it("h drops the body's session fields, keys in their order; a column named __proto__ stays a column", async () => {
    const path = gsPath();
    const s = { ...SESSION, hidden: "x", ["__proto__"]: "p" } as Record<string, unknown>;
    Object.defineProperty(s, "__proto__", { value: "p", enumerable: true, configurable: true, writable: true });
    const body: GrantBody = { k: "cc", s, u: USER, h: ["hidden"] };
    const a = await getSession(path, gsRequest({ grant: await withBody({}, body) }));
    expect(a.served).toBe(true);
    expect(Object.keys(JSON.parse(a.text).session as object)).toEqual([...Object.keys(SESSION), "__proto__"]);
  });
});

describe("the reasons (§2), and where each is decided", () => {
  it("a grant with no b: no-body, decided from the MACed payload before any wait (a warm isolate: no DO read)", async () => {
    const path = gsPath();
    await getSession(path, gsRequest({ grant: await withBody() }));
    const a = await getSession(path, gsRequest({ grant: await fake.grant(TOKEN) }));
    expect(a).toMatchObject({ served: false, reason: "no-body", doCalls: { signingKey: 0, invalidations: 0, handle: 1 } });
  });

  it("a k = out body on a request that sets session_data: no-body before any wait", async () => {
    const base = settingsOf();
    const path = makePath(fake, clock, { settings: { ...base, cookie: {}, cookieCache: { maxAge: 300, strategy: "compact", version: "1" } } });
    await getSession(path, gsRequest({ grant: await withBody() }));
    // A bearer request carrying the session cookie: Better Auth sets session_data, which an "out" body cannot create.
    const a = await getSession(path, gsRequest({ grant: await withBody(), headers: { cookie: "__Secure-acme.session_token=x" } }));
    expect(a).toMatchObject({ served: false, reason: "no-body", doCalls: { signingKey: 0, invalidations: 0, handle: 1 } });
    // A cc body serves it.
    const cc = await getSession(path, gsRequest({ grant: await withBody({}, { ...OUT, k: "cc" }), headers: { cookie: "__Secure-acme.session_token=x" } }));
    expect(cc.served).toBe(true);
  });

  it("a request with cookies and no static cookie settings: no-body (the Worker cannot tell what they hold)", async () => {
    const path = gsPath();
    expect((await getSession(path, gsRequest({ grant: await withBody(), headers: { cookie: "a=b" } }))).reason).toBe("no-body");
  });

  it("b tampered with: the grant's MAC (bad-grant); a b of another sid or token, or whose ids are not the grant's: no-body", async () => {
    const path = gsPath();
    const g = await withBody();
    const [eg, kid, payload, mac] = g.split(".");
    const p = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/"))) as GrantPayload;
    const flipped = { ...p, b: p.b!.slice(0, -2) + (p.b!.endsWith("AA") ? "BA" : "AA") };
    const tampered = [eg, kid, btoa(JSON.stringify(flipped)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""), mac].join(".");
    expect((await getSession(path, gsRequest({ grant: tampered }))).reason).toBe("bad-grant");
    // MAC-valid, sealed for another session or token (the AAD): it does not open.
    expect((await getSession(path, gsRequest({ grant: await withBody({}, OUT, { sid: "s2", th: await hash16(TOKEN) }) }))).reason).toBe("no-body");
    expect((await getSession(path, gsRequest({ grant: await withBody({}, OUT, { sid: "s1", th: await hash16("other") }) }))).reason).toBe("no-body");
    // MAC-valid, sealed for this session, but naming other rows.
    for (const body of [
      { ...OUT, s: { ...SESSION, id: "s2" } },
      { ...OUT, s: { ...SESSION, userId: "u2" } },
      { ...OUT, u: { ...USER, id: "u2" } },
    ]) {
      expect((await getSession(path, gsRequest({ grant: await withBody({}, body) }))).reason).toBe("no-body");
    }
    // A kind in the clear that is not b's own (a DO never issues one): b's k decides.
    const lying = await fake.grant(TOKEN, { b: await sealBody(fake.subkeys.body, { sid: "s1", th: await hash16(TOKEN) }, OUT), bk: "cc" });
    const cookies = makePath(fake, clock, { settings: { ...settingsOf(), cookie: {}, cookieCache: { maxAge: 300, strategy: "compact", version: "1" } } });
    expect((await getSession(cookies, gsRequest({ grant: lying, headers: { cookie: "__Secure-acme.session_token=x" } }))).reason).toBe("no-body");
  });

  it("a b that inflates past 64 KiB: no-body (it deflates to a few hundred bytes, so the grant carries it)", async () => {
    const path = gsPath();
    const g = await withBody({}, { ...OUT, u: { ...USER, bio: "a".repeat(70_000) } });
    expect(g.length).toBeLessThan(3800);
    expect((await getSession(path, gsRequest({ grant: g }))).reason).toBe("no-body");
    // Just under the cap: served.
    expect((await getSession(path, gsRequest({ grant: await withBody({}, { ...OUT, u: { ...USER, bio: "a".repeat(60_000) } }) }))).served).toBe(true);
  });

  it("the checks /token takes, unchanged: no-grant, token-mismatch, expired, slide-due, client-fresh", async () => {
    const path = gsPath();
    expect((await getSession(path, gsRequest())).reason).toBe("no-grant");
    expect((await getSession(path, gsRequest({ grant: await withBody(), headers: { authorization: "Bearer other" } }))).reason).toBe("token-mismatch");
    expect((await getSession(path, gsRequest({ grant: await withBody({ exp: clock.t }) }))).reason).toBe("expired");
    expect((await getSession(path, gsRequest({ grant: await withBody({ slide: clock.t - 1 }) }))).reason).toBe("slide-due");
    expect((await getSession(path, gsRequest({ grant: "none" }))).reason).toBe("client-fresh");
  });

  it("a cold isolate: checks 1-2 first, then the key wait, with /token's DO calls", async () => {
    // Each case on a fresh isolate, against /token on another fresh one: the same reason and the same DO calls.
    const g = await withBody();
    for (const [grant, reason] of [
      [null, "no-grant"],
      ["junk", "bad-grant"],
      ["eg1.gone.e30.AA", "bad-grant"],
      [g, null],
    ] as const) {
      const a = await getSession(gsPath(), gsRequest({ grant }));
      const before = { ...fake.calls };
      const t = await refresh(gsPath(), tokenRequest({ grant }));
      const tokenCalls = { signingKey: fake.calls.signingKey - before.signingKey, invalidations: fake.calls.invalidations - before.invalidations, handle: fake.calls.handle - before.handle };
      expect({ reason: a.reason, served: a.served }, String(grant)).toEqual({ reason, served: reason === null });
      expect(t.reason, String(grant)).toBe(reason);
      expect(a.doCalls, String(grant)).toEqual(tokenCalls);
    }
  });

  it("a bare `?` is no query string (URL drops it; Better Auth parses none): served", async () => {
    expect((await getSession(gsPath(), gsRequest({ grant: await withBody(), query: "?" }))).served).toBe(true);
  });
});

describe("M3: never the Worker path (one plain handle, no admission)", () => {
  const cases: Array<[string, () => ReturnType<typeof makePath>, (g: string) => Request, string]> = [
    ["a query string", () => gsPath(), (g) => gsRequest({ grant: g, query: "?disableCookieCache=true" }), "query"],
    ["a POST", () => gsPath(), (g) => gsRequest({ grant: g, method: "POST" }), "method"],
    ["the path off (getSession: false)", () => gsPath({ on: false, why: "ember.refresh.getSession is false" }), (g) => gsRequest({ grant: g }), "off"],
    ["static settings from an older CLI (no getSession)", () => gsPath(null), (g) => gsRequest({ grant: g }), "off"],
  ];
  for (const [name, mk, req, reason] of cases) {
    it(`${name}: ${reason}, refresh: false, also while the 4 slots are full`, async () => {
      const path = mk();
      const g = await withBody();
      const a = await getSession(path, req(g));
      expect(a).toMatchObject({ served: false, reason, doCalls: { signingKey: 0, invalidations: 0, handle: 1 } });
      expect(fake.handled.at(-1)).toEqual({ refresh: false });
      // The 4 slots held by DO calls that do not return.
      const release = gate<void>();
      fake.handleGate = release.p;
      const blockers = [0, 1, 2, 3].map(() => refresh(path, tokenRequest()));
      await waitFor(() => fake.calls.handle === 5);
      // The plain call goes straight to the DO: no hold.
      const p = path.send(req(g), {}, undefined, undefined);
      await waitFor(() => fake.calls.handle === 6);
      expect(path.stats.admissionHeld).toBe(0);
      release.resolve();
      await Promise.all([p, ...blockers]);
    });
  }

  it("the path off logs its reason once", async () => {
    const errors: string[] = [];
    const real = console.error;
    console.error = (m: string) => void errors.push(m);
    try {
      const path = gsPath({ on: false, why: "app hooks (hooks.after) run on every path" });
      for (let i = 0; i < 3; i++) await getSession(path, gsRequest());
    } finally {
      console.error = real;
    }
    expect(errors).toEqual(['ember: auth refresh mode "worker": the Worker does not answer /get-session (app hooks (hooks.after) run on every path): every /get-session takes the Auth DO']);
  });

  it("/get-session/ (a trailing slash) and other routes are one plain call, as before", async () => {
    const path = gsPath();
    await path.send(new Request(`${ISSUER}/api/auth/get-session/`, { headers: { authorization: `Bearer ${TOKEN}` } }), {}, undefined, undefined);
    expect(fake.handled.at(-1)).toEqual({ refresh: false });
    expect(path.stats.getSessionFallbacks).toEqual(expect.objectContaining({ off: 0, query: 0, method: 0 }));
  });
});

describe("admission is shared with /token (§2)", () => {
  // Date is faked and frozen: a hold and the class-1 window (both real time in production) run out only when the test
  // moves Date, never under the machine's load.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
  afterEach(() => void vi.useRealTimers());
  it("one class-1 turn per session per 10 s across both routes", async () => {
    const path = gsPath(undefined, { hold: { ms: 60_000, jitterMs: 0 } });
    const release = gate<void>();
    fake.handleGate = release.p;
    const first = [0, 1, 2, 3].map(() => refresh(path, tokenRequest()));
    await waitFor(() => fake.calls.handle === 4);
    const order: string[] = [];
    const tagged = <T>(tag: string, p: Promise<T>) => p.then((r) => (order.push(tag), r));
    const c2 = tagged("class2", refresh(path, tokenRequest({ grant: "junk" })));
    await waitFor(() => path.stats.admissionHeld === 1);
    const c1 = tagged("class1", refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { sid: "a", exp: clock.t }) })));
    await waitFor(() => path.stats.admissionHeld === 2);
    // The same session on /get-session within 10 s: class 2 now, behind the first class-2 request.
    const again = tagged("again", getSession(path, gsRequest({ grant: await withBody({ sid: "a", exp: clock.t }) })));
    await waitFor(() => path.stats.admissionHeld === 3);
    fake.handleGate = null;
    release.resolve();
    await Promise.all([...first, c2, c1, again]);
    expect(order).toEqual(["class1", "class2", "again"]);
  });
});

describe("the colo grant and pacing (D-b20): a request the Worker cannot serve costs the DO one call", () => {
  let cache: FakeCache;
  beforeEach(() => {
    cache = new FakeCache(clock);
  });

  it("a DO answer to a /get-session that sent no grant is put under Kc(token); another isolate serves from it", async () => {
    const g = await withBody();
    fake.answerHeaders = async () => ({ "x-ember-refresh": g });
    const [a, b] = [gsPath(undefined, { cache: () => cache, instance: "auth" }), gsPath(undefined, { cache: () => cache, instance: "auth" })];
    expect(await getSession(a, gsRequest())).toMatchObject({ served: false, reason: "no-grant", doCalls: { handle: 1 } });
    expect(cache.keys("grant")).toHaveLength(1);
    const r = await getSession(b, gsRequest());
    expect(r).toMatchObject({ served: true, doCalls: { handle: 0 } });
    expect(r.text).toBe(JSON.stringify({ session: { ...SESSION, token: TOKEN }, user: USER }));
  });

  it("a failing DO: 20 /get-session with a grant on a cold isolate cost one key fetch per A/2 and one handle each", async () => {
    const path = gsPath();
    const g = await withBody();
    fake.disabled = true;
    const reasons = new Set<string | null>();
    let handle = 0;
    fake.handleHook = async () => void handle++;
    for (let i = 0; i < 20; i++) {
      clock.t += 10;
      reasons.add((await getSession(path, gsRequest({ grant: g }), waitUntil())).reason);
    }
    expect([...reasons]).toEqual(["do-disabled"]);
    expect(fake.calls.signingKey).toBe(1);
    expect(handle).toBe(20);
    // A/2 later, one more key fetch, then paced again.
    clock.t += A / 2;
    for (let i = 0; i < 5; i++) await getSession(path, gsRequest({ grant: g }));
    expect(fake.calls.signingKey).toBe(2);
    expect(fake.calls.handle).toBe(25);
  });

  it("a DO whose handle throws: each /get-session still costs exactly one handle (no retry)", async () => {
    const path = gsPath();
    fake.handleHook = async () => {
      throw new Error("overloaded");
    };
    for (let i = 0; i < 5; i++) await expect(path.send(gsRequest({ grant: await fake.grant(TOKEN) }), {}, undefined, undefined)).rejects.toThrow("overloaded");
    expect(fake.calls.handle).toBe(5);
  });

  it("a failing cache: a miss; /get-session without a grant costs one handle each and no extra DO read", async () => {
    cache.failing = true;
    const path = gsPath(undefined, { cache: () => cache, instance: "auth" });
    fake.answerHeaders = async () => ({ "x-ember-refresh": await withBody() });
    // Warm: the key and P held.
    await getSession(path, gsRequest({ grant: await withBody() }));
    const k0 = { ...fake.calls };
    for (let i = 0; i < 10; i++) {
      clock.t += 100;
      const a = await getSession(path, gsRequest());
      expect(a).toMatchObject({ served: false, reason: "no-grant", doCalls: { handle: 1 } });
    }
    expect(fake.calls.signingKey - k0.signingKey).toBe(0);
    expect(fake.calls.invalidations - k0.invalidations).toBe(0);
    expect(fake.calls.handle - k0.handle).toBe(10);
  });
});
