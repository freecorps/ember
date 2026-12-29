/**
 * #651: the same user and session give the same claims whichever credential came. Each one is compared with the JWT minted
 * from it, plain and `sensitive`, on one Auth object and on two Auth shards; and what `ember.claims` failing does.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { APIError } from "better-auth/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmberAuth, SessionInfo, SessionQuery } from "../src/worker.ts";
import { appClaimsOf } from "../src/app-claims.ts";
import { authStub } from "../src/stub.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { claimsAuth, claimsShardsAuth, claimsSwitch, plainAuth, PlainAuth } from "./worker.ts";

const password = "correct horse battery staple";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const claimsOf = (jwt: string): Record<string, unknown> => {
  const { iss: _i, aud: _a, sub: _s, exp: _e, iat: _t, ...claims } = JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
  return claims;
};
const expOf = (jwt: string): number => JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))).exp as number;
afterEach(() => void (claimsSwitch.claims = () => ({})));

async function signedUp(a: EmberAuth) {
  const jar = new Map<string, string>();
  const cookies = (...names: string[]) => [...jar].filter(([k]) => !names.length || names.some((n) => k.startsWith(n))).map(([k, v]) => `${k}=${v}`).join("; ");
  const req = async (path: string, body?: unknown, headers: Record<string, string> = { cookie: cookies() }) => {
    const res = (await a.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: body === undefined ? "GET" : "POST", headers: { origin: ORIGIN, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })))!;
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1).split(";")[0]!];
      if (v) jar.set(k, v);
      else jar.delete(k);
    }
    return { status: res.status, json: (await res.json().catch(() => null)) as any, token: res.headers.get("set-auth-token") };
  };
  const email = `c-${rnd()}@x.test`;
  const up = await req("/sign-up/email", { email, password, name: "Cleo" });
  expect(up.status).toBe(200);
  expect((await req("/organization/create", { name: "Acme", slug: `acme-${rnd()}` })).status).toBe(200);
  // The active organization is in the session now: a new cookie cache has it too.
  await req("/get-session?disableCookieCache=true");
  const key = (await req("/api-key/create", { name: "ci" })).json.key as string;
  const jwtOf = async (headers?: Record<string, string>) => (await req("/token", undefined, headers)).json?.token as string;
  return { email, id: up.json.user.id as string, token: up.token!, key, cookies, req, jwt: () => jwtOf(), keyJwt: () => jwtOf({ "x-api-key": key }) };
}
const request = (cookie: string) => new Request(`${ORIGIN}/x`, { headers: { cookie } });

describe.each([
  ["one Auth object", claimsAuth, "AUTH_CLAIMS", 1],
  ["two Auth shards", claimsShardsAuth, "AUTH_CLAIMS_SHARDS", 2],
] as const)("%s", (_name, a, binding, n) => {
  const sql = async (statement: string, ...params: unknown[]) => {
    const rows: Record<string, SqlStorageValue>[] = [];
    for (let k = 0; k < n; k++) {
      const stub = n === 1 ? env[binding].get(env[binding].idFromName("auth")) : authStub(env as unknown as Record<string, unknown>, binding, "auth", { shard: k });
      rows.push(...(await runInDurableObject(stub as never, (_i, s: DurableObjectState) => s.storage.sql.exec(statement, ...params).toArray())));
    }
    return rows;
  };

  it("every credential gives the claims of the JWT minted from it, a name replaced or taken out included", async () => {
    claimsSwitch.claims = ({ user, session }) => ({
      role: user.role ?? "none",
      email: `masked:${user.id}`,
      org: undefined,
      tenant: session.activeOrganizationId ?? "key",
      note: user.note ?? "hidden",
      since: user.createdAt,
      deep: { list: [1, { a: undefined, b: null }] },
      sid: "forged",
      exp: 1,
    });
    const u = await signedUp(a);
    await sql(`UPDATE "user" SET role = 'admin', note = 'secret' WHERE id = ?`, u.id);
    const jwt = await u.jwt();
    const claims = claimsOf(jwt);
    expect(claims).toMatchObject({ role: "admin", email: `masked:${u.id}`, name: "Cleo", emailVerified: false, note: "hidden", deep: { list: [1, { b: null }] } });
    expect(typeof claims.since).toBe("string");
    expect(claims.sid).not.toBe("forged");
    expect(claims).not.toHaveProperty("org");
    expect(claims.tenant).toEqual(expect.any(String));

    const all = u.cookies();
    const cache = all.split("; ").find((c) => c.startsWith("acme.session_data="))!;
    expect(cache).toBeDefined();
    const token = all.split("; ").find((c) => c.startsWith("acme.session_token="))!;
    for (const sensitive of [false, true]) {
      const o = { sensitive };
      const got = {
        jwt: await a.verify(jwt, o),
        session: await a.verify(u.token, o),
        "a request with both cookies": await a.verifyRequest(request(all), o),
        "a request with the cache alone": await a.verifyRequest(request(cache), o),
        "a request with the session cookie alone": await a.verifyRequest(request(token), o),
        "the cache as a token": await a.verify(cache.slice(cache.indexOf("=") + 1), o),
      };
      for (const [name, identity] of Object.entries(got)) expect({ name, sensitive, subject: identity?.subject, claims: identity?.claims }).toEqual({ name, sensitive, subject: u.id, claims });
    }

    // An API key: the session that its plugin makes up, for the mint and for each check alike.
    const keyJwt = await u.keyJwt();
    const keyClaims = claimsOf(keyJwt);
    expect(keyClaims).toMatchObject({ role: "admin", tenant: "key", email: `masked:${u.id}` });
    for (const [name, credential, sensitive] of [["key", u.key, false], ["key", u.key, true], ["its JWT", keyJwt, false], ["its JWT", keyJwt, true]] as const) {
      expect({ name, sensitive, claims: (await a.verify(credential, { sensitive }))?.claims }).toEqual({ name, sensitive, claims: keyClaims });
    }
  });

  it("a cookie cache left by somebody else next to the session cookie: the session cookie says who it is", async () => {
    claimsSwitch.claims = ({ user }) => ({ who: user.id });
    const [one, two] = [await signedUp(a), await signedUp(a)];
    const part = (u: typeof one, name: string) => u.cookies().split("; ").filter((c) => c.startsWith(name)).join("; ");
    const mixed = request(`${part(one, "acme.session_data")}; ${part(two, "acme.session_token")}`);
    for (const sensitive of [false, true]) expect((await a.verifyRequest(mixed, { sensitive }))?.claims?.who).toBe(two.id);
  });

  it("a claim that changed counts at the next check of the session, and a live check ends with its JWT", async () => {
    claimsSwitch.claims = ({ user }) => ({ role: user.role ?? null });
    const u = await signedUp(a);
    await sql(`UPDATE "user" SET role = 'admin' WHERE id = ?`, u.id);
    const jwt = await u.jwt();
    await sql(`UPDATE "user" SET role = 'none' WHERE id = ?`, u.id);
    expect((await a.verify(jwt))?.claims?.role).toBe("admin");
    const live = await a.verify(jwt, { sensitive: true });
    expect(live?.claims?.role).toBe("none");
    expect(live?.exp).toBe(expOf(jwt));
    expect((await a.verify(u.token))?.claims?.role).toBe("none");
    expect((await a.verifyRequest(request(u.cookies())))?.claims?.role).toBe("none");
  });

  it("ember.claims that throws, refuses or hangs on a fetch: could not check, never an identity without its claims", async () => {
    const u = await signedUp(a);
    const [jwt, keyJwt] = [await u.jwt(), await u.keyJwt()];
    // Not a spy, which would pass for Ember's bounded fetch: that one is installed over this, as over the platform's.
    const real = globalThis.fetch;
    globalThis.fetch = () => new Promise<Response>(() => undefined);
    const failures: [string, () => Promise<Record<string, unknown>>][] = [
      ["throws", async () => { throw new Error("injected: no answer"); }],
      // Better Auth's own word for a refused credential, from the app: still no answer.
      ["an APIError", async () => { throw new APIError("UNAUTHORIZED", { message: "injected" }); }],
      ["a value JSON cannot carry", async () => ({ n: 1n })],
      ["a value no JWT can carry", async () => ({ f: () => 1 })],
      ["never settles", () => new Promise(() => undefined)],
      ["hangs", async () => ({ status: (await fetch("https://claims.test/")).status })],
    ];
    try {
      for (const [name, claims] of failures) {
        claimsSwitch.claims = claims;
        for (const [credential, sensitive] of [[u.token, false], [u.token, true], [jwt, true], [u.key, false], [keyJwt, true]] as const) {
          await expect(a.verify(credential, { sensitive }), name).rejects.toThrow(/ember\.claims failed/);
        }
        await expect(a.verifyRequest(request(u.cookies())), name).rejects.toThrow(/ember\.claims failed/);
        // Nothing to ask: the JWT has its claims. And none is minted without them.
        expect((await a.verify(jwt))?.subject, name).toBe(u.id);
        // (There an `APIError` of the app is the answer, as anywhere in Better Auth.)
        expect(await u.req("/token"), name).toMatchObject({ status: name === "an APIError" ? 401 : 500 });
      }
    } finally {
      globalThis.fetch = real;
    }
    claimsSwitch.claims = () => ({ ok: true });
    expect((await a.verify(u.token))?.claims?.ok).toBe(true);
    // An ended session is still no session, whatever `ember.claims` would do.
    claimsSwitch.claims = () => { throw new Error("injected"); };
    await sql(`DELETE FROM "session" WHERE "userId" = ?`, u.id);
    expect(await a.verify(u.token)).toBeNull();
    expect(await a.verify(jwt, { sensitive: true })).toBeNull();
  });

  it("a value that JSON changes is changed for every credential", async () => {
    claimsSwitch.claims = () => ({ at: new Date(0), money: new (class { cents = 5; toJSON() { return "5 cents"; } })(), none: Number.NaN });
    const u = await signedUp(a);
    const claims = claimsOf(await u.jwt());
    expect(claims).toMatchObject({ at: "1970-01-01T00:00:00.000Z", money: { cents: 5 }, none: null });
    expect((await a.verify(u.token))?.claims).toEqual(claims);
  });

  it("a claims function that calls the app with its own session: it ends, for the lookups and for the mint, and nothing goes on", async () => {
    const u = await signedUp(a);
    let runs = 0;
    claimsSwitch.claims = async ({ session }) => {
      runs++;
      return { mine: (await a.verify(session.token as string))?.subject };
    };
    const line = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(a.verify(u.token)).rejects.toThrow(/ember\.claims failed: .*must not call this app with the session it is given/);
      expect((await u.req("/token")).status).toBeGreaterThanOrEqual(500);
      // Over is when no run starts for 300 ms, three times what a run has here. One look after a fixed time does not tell: a call that
      // was on its way for longer than that finds the chain gone and starts one more, which ends too. One that goes on gets to 100.
      for (let before = -1; before !== runs && runs < 100; ) {
        before = runs;
        await sleep(300); // nothing happens: no event shows it
      }
      expect(runs).toBeLessThan(100);
    } finally {
      line.mockRestore();
    }
    claimsSwitch.claims = () => ({ ok: true });
    expect((await a.verify(u.token))?.claims?.ok).toBe(true);
  });

  it("a reset of the Auth object takes the runs it had with it: the session's next checks have their places", async () => {
    const u = await signedUp(a);
    for (let i = 0; i < 2; i++) {
      let runs = 0;
      claimsSwitch.claims = () => (runs++, new Promise(() => undefined));
      const lost: Promise<string>[] = [];
      // Ten that go on at the reset: on a slow machine the first of them are out of time before the last ones come.
      let over = true;
      for (; runs < 10; await sleep(1)) {
        if (!over) continue;
        [runs, over] = [0, false];
        const ten = Array.from({ length: 10 }, () => a.verify(u.token).then(() => "answered", () => "failed"));
        lost.push(...ten);
        void Promise.all(ten).then(() => (over = true));
      }
      for (let k = 0; k < n; k++) {
        const stub = n === 1 ? env[binding].get(env[binding].idFromName("auth")) : authStub(env as unknown as Record<string, unknown>, binding, "auth", { shard: k });
        await runInDurableObject(stub as never, (_i, s: DurableObjectState) => s.abort("test: a reset")).catch(() => {});
      }
      expect(new Set(await Promise.all(lost))).toEqual(new Set(["failed"]));
    }
    claimsSwitch.claims = async () => (await sleep(1), { ok: true });
    expect(await Promise.all([a.verify(u.token), u.jwt().then((jwt) => a.verify(jwt))])).toMatchObject([{ claims: { ok: true } }, { claims: { ok: true } }]);
  });

  it("an admin revoke has its own answer from ember.claims: with 300 checks of the user waiting, after some that hung, and where it fails", async () => {
    const revoke = (userId: string) => a.admin.revoke(env as never, { userId });
    const hang = () => new Promise<never>(() => undefined);
    const line = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The checks have every place of the session, and the rest of them wait in line.
      const one = await signedUp(a);
      let runs = 0;
      claimsSwitch.claims = () => (runs++, hang());
      const checks = Array.from({ length: 300 }, () => a.verify(one.token).then(() => "answered", () => "failed"));
      let over = false;
      void Promise.race(checks).then(() => (over = true));
      while (runs < 16 && !over) await sleep(1);
      claimsSwitch.claims = () => ({ tenant: "t1" });
      const first = await revoke(one.id);
      expect(first).toMatchObject({ revoked: 1, claims: { tenant: ["t1"], email: [one.email] } });
      expect(first.partial).toBeUndefined();
      await Promise.all(checks);

      // One check ran out of time and another is still going: nothing of the session starts.
      const two = await signedUp(a);
      claimsSwitch.claims = hang;
      const out = a.verify(two.token).then(() => "answered", () => "failed");
      await sleep(60);
      const going = a.verify(two.token).then(() => "answered", () => "failed");
      expect(await out).toBe("failed");
      claimsSwitch.claims = () => ({ tenant: "t2" });
      const second = await revoke(two.id);
      expect(second).toMatchObject({ revoked: 1, claims: { tenant: ["t2"], email: [two.email] } });
      expect(second.partial).toBeUndefined();
      await going;

      // It hangs for the revoke too: what does not come from it is there, and the sessions end.
      const three = await signedUp(a);
      claimsSwitch.claims = hang;
      const third = await revoke(three.id);
      expect(third).toMatchObject({ revoked: 1, claims: { email: [three.email], sid: [expect.any(String)] } });
      expect(third.claims).not.toHaveProperty("tenant");
      expect(third.partial).toContain("email");
      expect(third.partial).not.toContain("sid");
      claimsSwitch.claims = () => ({});
      expect(await a.verify(three.token)).toBeNull();
    } finally {
      line.mockRestore();
    }
  });

  it("a check by cookies does not extend the session, whose cookie it cannot renew; a session token's does", async () => {
    const u = await signedUp(a);
    // Two days old, of seven: `updateAge` is one.
    const due = new Date(Date.now() + 5 * 86_400_000).toISOString();
    await sql(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`, due, u.id);
    const ends = async () => Date.parse(String((await sql(`SELECT "expiresAt" FROM "session" WHERE "userId" = ?`, u.id))[0]!.expiresAt));
    for (const cookie of [u.cookies(), u.cookies("acme.session_token")]) {
      for (const sensitive of [false, true]) expect((await a.verifyRequest(request(cookie), { sensitive }))?.subject).toBe(u.id);
    }
    expect(await ends()).toBe(Date.parse(due));
    expect((await a.verify(u.token))?.subject).toBe(u.id);
    expect(await ends()).toBeGreaterThan(Date.parse(due) + 86_400_000);
  });

  it("an identity from a session ends as a JWT minted now would, or with the session", async () => {
    const u = await signedUp(a);
    expect(a.renews()).toBe(true);
    const now = Date.now() / 1000;
    for (const token of [u.token, u.key, u.cookies("acme.session_data").split("=")[1]!]) {
      const exp = (await a.verify(token))?.exp;
      expect(exp).toBeGreaterThan(now + 290);
      expect(exp).toBeLessThan(now + 320);
    }
    const soon = Math.floor(now) + 60;
    await sql(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`, new Date(soon * 1000).toISOString(), u.id);
    expect((await a.verifyRequest(request(u.cookies())))?.exp).toBe(soon);
  });
});

it("without ember.claims nothing is added: the cookie cache answers alone, and a lookup says what it said", async () => {
  const u = await signedUp(plainAuth);
  // A session token's identity holds as long as the session, and no socket asks again.
  expect(plainAuth.renews()).toBe(false);
  expect((await plainAuth.verify(u.token))?.exp).toBeGreaterThan(Date.now() / 1000 + 6 * 86_400);
  const lookups = vi.fn();
  const proto = PlainAuth.prototype as unknown as { lookupSession(q: SessionQuery): Promise<SessionInfo | null> };
  const own = proto.lookupSession;
  proto.lookupSession = async function (q) {
    const s = await own.call(this, q);
    lookups(s);
    return s;
  };
  try {
    expect((await plainAuth.verifyRequestDetailed(request(u.cookies())))?.via).toBe("cookie-cache");
    expect(lookups).not.toHaveBeenCalled();
    const claims = claimsOf(await u.jwt());
    expect((await plainAuth.verify(u.token))?.claims).toEqual(claims);
    expect((await plainAuth.verify(await u.jwt(), { sensitive: true }))?.claims).toEqual(claims);
    expect(lookups).toHaveBeenCalledTimes(2);
    for (const [s] of lookups.mock.calls) expect(s).not.toHaveProperty("claims");
  } finally {
    proto.lookupSession = own;
  }
});

describe("the time of ember.claims (`appClaimsOf`)", () => {
  const session = { session: { id: "s1" }, user: { id: "u1" } } as never;
  const run = (claims: () => Promise<Record<string, unknown>>, fetchTimeoutMs: number) => appClaimsOf({ ember: { claims, fetchTimeoutMs } } as never)!;
  const outcome = (p: Promise<unknown>) => p.then(() => "answered", (e: Error) => e.message);

  it("a run that hangs takes nobody with it while others end: those in line go on", async () => {
    let ms = 0;
    const claims = run(() => (ms ? sleep(ms).then(() => ({})) : new Promise(() => undefined)), 600);
    const hung = outcome(claims(session));
    ms = 30;
    expect(await outcome(claims(session))).toBe("answered");
    await sleep(520);
    // At the end of the hung one, some 50 ms from now, many of these are in line.
    const others = Array.from({ length: 60 }, () => outcome(claims(session)));
    expect(await hung).toMatch(/did not settle within 600 ms/);
    expect(new Set(await Promise.all(others))).toEqual(new Set(["answered"]));
  });

  it("many at once: each has its own run, some after others, and all are answered", async () => {
    let [runs, now, most] = [0, 0, 0];
    const claims = run(async () => {
      most = Math.max(most, ++now);
      const n = ++runs;
      await sleep(5);
      now--;
      return { n };
    }, 5_000);
    const got = (await Promise.all(Array.from({ length: 60 }, () => claims(session)))) as { n: number }[];
    expect(new Set(got.map((x) => x.n)).size).toBe(60);
    expect(most).toBe(16);
  });

  it.each([1, 30])("one that calls itself through the app, %d ms at each step: it ends as a whole, and the next one has its answer", async (ms) => {
    let [runs, calls] = [0, true];
    const claims = run(async () => {
      runs++;
      await sleep(ms);
      return calls ? { mine: await claims(session) } : {};
    }, 150);
    expect(await outcome(claims(session))).toMatch(/must not call this app/);
    // The last one ends within a step.
    await sleep(100);
    const before = runs;
    expect(before).toBeLessThanOrEqual(16);
    await sleep(300);
    expect(runs).toBe(before);
    calls = false;
    expect(await outcome(claims(session))).toBe("answered");
  });

  // On a clock of the test's own: what is checked here is who ends when, whatever the pace of the machine.
  const clocked = async (test: () => Promise<void>) => {
    vi.useFakeTimers();
    try {
      await test();
    } finally {
      vi.useRealTimers();
    }
  };

  it("a run that began late in its call's time and runs out of it says nothing of those behind it, while others end", () =>
    clocked(async () => {
      const claims = run(() => sleep(400).then(() => ({})), 1_000);
      // 16 end at 400 ms and 16 at 800; the last 16 begin there, and run out of time at 1,000.
      const early = Promise.all(Array.from({ length: 48 }, () => outcome(claims(session))));
      await vi.advanceTimersByTimeAsync(900);
      const later = Promise.all(Array.from({ length: 30 }, () => outcome(claims(session))));
      await vi.advanceTimersByTimeAsync(150);
      expect((await early).filter((o) => o === "answered").length).toBe(32);
      const next = outcome(claims(session));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(new Set([...(await later), await next])).toEqual(new Set(["answered"]));
    }));

  it("nobody waits for longer than the time of one, in line or not", () =>
    clocked(async () => {
      const claims = run(() => sleep(140).then(() => ({})), 200);
      const from = Date.now();
      const all = Promise.all(Array.from({ length: 200 }, () => outcome(claims(session)).then((o) => ({ o, at: Date.now() - from }))));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(Math.max(...(await all).map((x) => x.at))).toBe(200);
      expect((await all).filter((x) => x.o === "answered").length).toBe(16);
      // Every place is free again.
      const again = Promise.all(Array.from({ length: 16 }, () => outcome(claims(session))));
      await vi.advanceTimersByTimeAsync(200);
      expect(new Set(await again)).toEqual(new Set(["answered"]));
    }));
});
