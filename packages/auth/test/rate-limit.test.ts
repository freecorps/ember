// Better Auth's rate limiter with Ember's defaults (#285): on in a deployed app, keyed on Cloudflare's
// `cf-connecting-ip` (never on a client-chosen `x-forwarded-for`), stored in the Auth DO's own SQLite; off under
// `ember dev` (`EMBER_LOCAL_DEV=1`); `/get-session`, `/token` and `/ok` exempt; requests no endpoint serves (random
// paths, CORS preflights) never reach it. The Auth DOs are `AUTH_RL*` of test/worker.ts: a config that says nothing
// about `rateLimit`.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Client, rnd } from "./helpers.ts";
import { rlAuth, rlCustomAuth, rlLazyAuth, rlMemoryAuth } from "./worker.ts";

type Which = "rl" | "rl-local" | "rl-named" | "rl-lazy" | "rl-custom" | "rl-memory";
const PASSWORD = "correct horse battery staple";
let last = 0;
/** A fresh documentation-range address (RFC 5737), so tests never share a bucket. */
const ip = (net = "198.51.100") => `${net}.${(last = (last % 254) + 1)}`;
const ns = (which: Which): DurableObjectNamespace =>
  ({
    rl: env.AUTH_RL,
    "rl-local": env.AUTH_RL_LOCAL,
    "rl-named": env.AUTH_RL_NAMED,
    "rl-lazy": env.AUTH_RL_LAZY,
    "rl-custom": env.AUTH_RL_CUSTOM,
    "rl-memory": env.AUTH_RL_MEMORY,
  })[which];
const stub = (which: Which) => ns(which).get(ns(which).idFromName("auth"));

async function signUp(which: Which, email: string, client = new Client()) {
  // From another network: sign-up has a bucket of its own anyway (`<ip>|/sign-up/email`), this keeps it obvious.
  const r = await client.req("/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "R" }, headers: { "x-auth": which, "cf-connecting-ip": ip("192.0.2") } });
  expect(r.status).toBe(200);
  return client;
}

const signIn = (which: Which, email: string, headers: Record<string, string>) =>
  new Client().req("/api/auth/sign-in/email", { body: { email, password: PASSWORD }, headers: { "x-auth": which, ...headers } });

const rows = (which: Which) =>
  runInDurableObject(stub(which), (_i, state) => state.storage.sql.exec(`SELECT "key", "count" FROM "rateLimit" ORDER BY "key"`).toArray() as Array<{ key: string; count: number }>);
const options = (which: Which) =>
  runInDurableObject(stub(which), (i) => (i as unknown as { options: { rateLimit?: Record<string, unknown>; advanced?: { ipAddress?: unknown } } }).options);

async function fourSignIns(which: Which, email: string, headers: (n: number) => Record<string, string>) {
  const statuses: number[] = [];
  for (let n = 0; n < 4; n++) statuses.push((await signIn(which, email, headers(n))).status);
  return statuses;
}

describe("Better Auth rate limiting, deployed defaults (#285)", () => {
  it("the options the Auth DO runs: enabled, database storage, the default exemptions, keyed on cf-connecting-ip", async () => {
    const o = await options("rl");
    expect(o.rateLimit).toMatchObject({ enabled: true, storage: "database" });
    expect(Object.keys(o.rateLimit!.customRules as object)).toEqual(["/get-session", "/token", "/ok", "/**"]);
    expect(o.advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
  });

  it("the 4th quick sign-in from one IP answers 429, whatever x-forwarded-for says; another IP is unaffected", async () => {
    const email = `rl-${rnd()}@x.test`;
    await signUp("rl", email);
    const attacker = ip();
    const statuses: number[] = [];
    for (let n = 0; n < 4; n++) {
      // A fresh x-forwarded-for on every try: the limiter must not read it.
      const r = await signIn("rl", email, { "cf-connecting-ip": attacker, "x-forwarded-for": `203.0.113.${n + 1}` });
      statuses.push(r.status);
      if (n === 3) {
        expect(r.json).toEqual({ message: "Too many requests. Please try again later." });
        const retry = Number(r.headers.get("x-retry-after"));
        expect(retry).toBeGreaterThan(0);
        expect(retry).toBeLessThanOrEqual(10);
      }
    }
    expect(statuses).toEqual([200, 200, 200, 429]);

    const other = ip();
    expect((await signIn("rl", email, { "cf-connecting-ip": other })).status).toBe(200);
    // Still limited after the other address's success.
    expect((await signIn("rl", email, { "cf-connecting-ip": attacker })).status).toBe(429);

    // The buckets are rows of the Auth DO's own SQLite, one per (address, path).
    const mine = (await rows("rl")).filter((r) => r.key === `${attacker}|/sign-in/email` || r.key === `${other}|/sign-in/email`);
    expect(mine).toEqual(
      [
        { key: `${attacker}|/sign-in/email`, count: 3 },
        { key: `${other}|/sign-in/email`, count: 1 },
      ].sort((a, b) => (a.key < b.key ? -1 : 1)),
    );
  });

  it("without cf-connecting-ip (a service binding, say) every request shares one bucket per path, x-forwarded-for ignored", async () => {
    const email = `rl-nohdr-${rnd()}@x.test`;
    await signUp("rl", email);
    expect(await fourSignIns("rl", email, (n) => ({ "x-forwarded-for": `203.0.113.${50 + n}` }))).toEqual([200, 200, 200, 429]);
    const keys = (await rows("rl")).map((r) => r.key);
    // Better Auth's shared key for requests it cannot attribute (its NODE_ENV=test fallback would be 127.0.0.1).
    expect(keys.filter((k) => k.endsWith("|/sign-in/email") && !/^\d+\.\d+\.\d+\.\d+\|/.test(k))).toEqual(["no-trusted-ip|/sign-in/email"]);
    expect(keys.some((k) => k.startsWith("203.0.113."))).toBe(false);
  });

  it("/token, /get-session and /ok are exempt: 150 JWT refreshes from one IP all answer 200 and write no row", async () => {
    const client = await signUp("rl", `rl-token-${rnd()}@x.test`);
    const one = ip();
    const headers = { "x-auth": "rl", "cf-connecting-ip": one };
    const statuses = new Set<number>();
    for (let n = 0; n < 150; n++) statuses.add((await client.req("/api/auth/token", { headers })).status);
    for (let n = 0; n < 120; n++) statuses.add((await client.req("/api/auth/get-session", { headers })).status);
    for (let n = 0; n < 120; n++) statuses.add((await client.req("/api/auth/ok", { headers })).status);
    expect([...statuses]).toEqual([200]);
    expect((await rows("rl")).filter((r) => r.key.startsWith(`${one}|`))).toEqual([]);
  });

  it("requests no endpoint serves never reach the limiter: 50 random paths and CORS preflights from one IP write no row", async () => {
    const one = ip();
    const statuses = new Set<number>();
    for (let n = 0; n < 50; n++) {
      const r = await new Client().req(`/api/auth/no-such-${rnd()}`, { body: {}, headers: { "x-auth": "rl", "cf-connecting-ip": one } });
      statuses.add(r.status);
    }
    for (let n = 0; n < 10; n++) {
      const r = await new Client().req("/api/auth/sign-in/email", { method: "OPTIONS", headers: { "x-auth": "rl", "cf-connecting-ip": one } });
      statuses.add(r.status);
    }
    expect([...statuses]).toEqual([404]);
    expect((await rows("rl")).filter((r) => r.key.startsWith(`${one}|`))).toEqual([]);
    // The same address is still limited on a real endpoint.
    const email = `rl-after-${rnd()}@x.test`;
    await signUp("rl", email);
    expect(await fourSignIns("rl", email, () => ({ "cf-connecting-ip": one }))).toEqual([200, 200, 200, 429]);
  });

  it("a route with a path parameter has one bucket: distinct values from one IP write one row, and are refused past the route's max (#291)", async () => {
    const one = ip();
    const statuses: number[] = [];
    // Better Auth's default on such a route: 100 per 10 s. A run of requests with no such gap never starts over.
    for (let n = 0; n < 105; n++) statuses.push((await new Client().req(`/api/auth/callback/p${n}`, { headers: { "x-auth": "rl", "cf-connecting-ip": one } })).status);
    expect(statuses.map((s) => s === 429)).toEqual(Array.from({ length: 105 }, (_, n) => n >= 100));
    expect((await rows("rl")).filter((r) => r.key.startsWith(`${one}|`))).toEqual([{ key: `${one}|/callback/:id 100/10s`, count: 100 }]);
  });

  it("the generated Worker's form (emberAuthLazy) gets the same default", async () => {
    expect((await options("rl-lazy")).rateLimit).toMatchObject({ enabled: true, storage: "database" });
    const email = `rl-lazy-${rnd()}@x.test`;
    await signUp("rl-lazy", email);
    const one = ip();
    expect(await fourSignIns("rl-lazy", email, () => ({ "cf-connecting-ip": one }))).toEqual([200, 200, 200, 429]);
  });

  it("a deployed environment named `local` (EMBER_ENV=local, no EMBER_LOCAL_DEV) is limited", async () => {
    expect((await options("rl-named")).rateLimit).toMatchObject({ enabled: true });
    const email = `rl-named-${rnd()}@x.test`;
    await signUp("rl-named", email);
    const one = ip();
    expect(await fourSignIns("rl-named", email, () => ({ "cf-connecting-ip": one }))).toEqual([200, 200, 200, 429]);
  });

  it("under ember dev (EMBER_LOCAL_DEV=1) the same config is not limited", async () => {
    expect((await options("rl-local")).rateLimit).toMatchObject({ enabled: false, storage: "database" });
    const email = `rl-local-${rnd()}@x.test`;
    await signUp("rl-local", email);
    const one = ip();
    const statuses: number[] = [];
    for (let n = 0; n < 6; n++) statuses.push((await signIn("rl-local", email, { "cf-connecting-ip": one })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
    expect((await rows("rl-local")).filter((r) => r.key.startsWith(`${one}|`))).toEqual([]);
  });
});

describe("rate-limit check before password hashing (#288)", () => {
  const ORIGIN = "http://localhost:8787";
  const spyBinding = (binding: keyof typeof env) => {
    const calls: string[] = [];
    const real = env[binding] as DurableObjectNamespace;
    const wrapped = {
      ...(env as unknown as Record<string, unknown>),
      [binding]: {
        idFromName: (n: string) => real.idFromName(n),
        get: (id: DurableObjectId) => {
          const s = real.get(id) as unknown as Record<string, unknown>;
          return new Proxy(s, {
            get: (_t, k) =>
              typeof k !== "string" || k === "then"
                ? undefined
                : (...a: unknown[]) => {
                    calls.push(k);
                    return (s[k] as (...x: unknown[]) => unknown)(...a);
                  },
          });
        },
      },
    } as never;
    return { calls, env: wrapped };
  };

  const directPost = async (a: typeof rlAuth | typeof rlLazyAuth, path: string, body: unknown, headers: Record<string, string>, e: Record<string, unknown>) => {
    const res = await a.fetch(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      e as never,
    );
    return { status: res!.status, statusText: res!.statusText, headers: res!.headers, json: await res!.json() };
  };

  it("refused sign-in (429) never runs scrypt, makes 1 DO RPC (no handle), and never reveals password correctness", async () => {
    const email = `rl-nohash-in-${rnd()}@x.test`;
    await signUp("rl", email);
    const attacker = ip();
    const spy = spyBinding("AUTH_RL");

    // 3 allowed requests: each runs 1 verify and 2 RPCs (credentialHash + handle), counted once.
    for (let i = 0; i < 3; i++) {
      spy.calls.length = 0;
      const w0 = rlAuth.workerStats();
      const r = await directPost(rlAuth, "/sign-in/email", { email, password: PASSWORD }, { "cf-connecting-ip": attacker }, spy.env);
      expect(r.status).toBe(200);
      expect(spy.calls).toEqual(["credentialHash", "handle"]);
      expect(rlAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(1);
    }

    // 4th (right password) and 5th (wrong password): identical 429, 0 scrypt, 1 RPC (credentialHash only, no handle).
    for (const pw of [PASSWORD, "wrong-password-123"]) {
      spy.calls.length = 0;
      const w0 = rlAuth.workerStats();
      const d0 = await rlAuth.stub().stats();
      const r = await directPost(rlAuth, "/sign-in/email", { email, password: pw }, { "cf-connecting-ip": attacker }, spy.env);
      expect(r.status).toBe(429);
      expect(r.statusText).toBe("Too Many Requests");
      expect(r.json).toEqual({ message: "Too many requests. Please try again later." });
      expect(Number(r.headers.get("x-retry-after"))).toBeGreaterThan(0);
      expect(Number(r.headers.get("x-retry-after"))).toBeLessThanOrEqual(10);
      expect(spy.calls).toEqual(["credentialHash"]);
      expect(rlAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(0);
      expect(rlAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);
      const d1 = await rlAuth.stub().stats();
      expect(d1.localHashes - d0.localHashes).toBe(0);
    }

    // Still counted exactly 3 in the DO's SQLite.
    const row = (await rows("rl")).find((x) => x.key === `${attacker}|/sign-in/email`);
    expect(row).toEqual({ key: `${attacker}|/sign-in/email`, count: 3 });
  });

  it("refused sign-up (429) never runs scrypt and makes 1 DO RPC (rateLimitCheck only, no handle)", async () => {
    const attacker = ip();
    const spy = spyBinding("AUTH_RL");
    for (let i = 0; i < 3; i++) {
      spy.calls.length = 0;
      const w0 = rlAuth.workerStats();
      const r = await directPost(rlAuth, "/sign-up/email", { email: `rl-su-${i}-${rnd()}@x.test`, password: PASSWORD, name: "U" }, { "cf-connecting-ip": attacker }, spy.env);
      expect(r.status).toBe(200);
      expect(spy.calls).toEqual(["rateLimitCheck", "handle"]);
      expect(rlAuth.workerStats().workerHashes - w0.workerHashes).toBe(1);
    }

    spy.calls.length = 0;
    const w0 = rlAuth.workerStats();
    const d0 = await rlAuth.stub().stats();
    const r = await directPost(rlAuth, "/sign-up/email", { email: `rl-su-4-${rnd()}@x.test`, password: PASSWORD, name: "U" }, { "cf-connecting-ip": attacker }, spy.env);
    expect(r.status).toBe(429);
    expect(r.json).toEqual({ message: "Too many requests. Please try again later." });
    expect(Number(r.headers.get("x-retry-after"))).toBeGreaterThan(0);
    expect(spy.calls).toEqual(["rateLimitCheck"]);
    expect(rlAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);
    expect((await rlAuth.stub().stats()).localHashes - d0.localHashes).toBe(0);
    expect((await rows("rl")).find((x) => x.key === `${attacker}|/sign-up/email`)).toEqual({ key: `${attacker}|/sign-up/email`, count: 3 });
  });

  it("the object says whether its limiter is on: the Worker's build cannot know (#454)", async () => {
    const asked = { url: `https://app.test/api/auth/sign-up/email`, method: "POST", headers: [["cf-connecting-ip", ip()]] as [string, string][] };
    const says = async (which: Which) => (stub(which) as unknown as ReturnType<typeof rlAuth.stub>).rateLimitCheck(asked);
    expect([await says("rl"), await says("rl-local")]).toEqual([null, false]);
  });

  it("refused change-password (429) skips BOTH newPassword hash and currentPassword verify with 1 DO RPC", async () => {
    const email = `rl-cp-${rnd()}@x.test`;
    const client = await signUp("rl", email);
    const attacker = ip();
    const spy = spyBinding("AUTH_RL");

    let cur = PASSWORD;
    for (let i = 0; i < 3; i++) {
      const next = `${PASSWORD}-${i}`;
      spy.calls.length = 0;
      const w0 = rlAuth.workerStats();
      const r = await directPost(
        rlAuth,
        "/change-password",
        { currentPassword: cur, newPassword: next },
        { "cf-connecting-ip": attacker, cookie: client.cookieHeader() },
        spy.env,
      );
      expect(r.status).toBe(200);
      expect(spy.calls).toEqual(["credentialHash", "handle"]);
      expect(rlAuth.workerStats().workerHashes - w0.workerHashes).toBe(1);
      expect(rlAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(1);
      cur = next;
    }

    spy.calls.length = 0;
    const w0 = rlAuth.workerStats();
    const r = await directPost(
      rlAuth,
      "/change-password",
      { currentPassword: cur, newPassword: "new-password-after-limit" },
      { "cf-connecting-ip": attacker, cookie: client.cookieHeader() },
      spy.env,
    );
    expect(r.status).toBe(429);
    expect(r.json).toEqual({ message: "Too many requests. Please try again later." });
    expect(spy.calls).toEqual(["credentialHash"]);
    expect(rlAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);
    expect(rlAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(0);
    expect((await rows("rl")).find((x) => x.key === `${attacker}|/change-password`)).toEqual({ key: `${attacker}|/change-password`, count: 3 });
  });

  it("emberAuthLazy refuses the 4th sign-in and sign-up with 1 DO RPC and 0 scrypt", async () => {
    const email = `rl-lazy-288-${rnd()}@x.test`;
    await signUp("rl-lazy", email);
    const attacker = ip();
    const spy = spyBinding("AUTH_RL_LAZY");

    for (let i = 0; i < 3; i++) {
      const r = await directPost(rlLazyAuth, "/sign-in/email", { email, password: PASSWORD }, { "cf-connecting-ip": attacker }, spy.env);
      expect(r.status).toBe(200);
    }
    spy.calls.length = 0;
    const d0 = await rlLazyAuth.stub().stats();
    const r4 = await directPost(rlLazyAuth, "/sign-in/email", { email, password: PASSWORD }, { "cf-connecting-ip": attacker }, spy.env);
    expect(r4.status).toBe(429);
    expect(r4.json).toEqual({ message: "Too many requests. Please try again later." });
    expect(spy.calls).toEqual(["credentialHash"]);
    const d1 = await rlLazyAuth.stub().stats();
    expect([d1.plannedVerifies - d0.plannedVerifies, d1.plannedHashes - d0.plannedHashes, d1.localHashes - d0.localHashes]).toEqual([0, 0, 0]);
  });

  it("customRules (object max, false exemption, and dynamic function rule) are honoured before hashing", async () => {
    const email = `rl-custom-${rnd()}@x.test`;
    const c = new Client();
    // /sign-up/email is exempt (false): 5 sign-ups from the same IP all succeed and write 0 rateLimit rows.
    const signupIp = ip();
    for (let i = 0; i < 5; i++) {
      const target = i === 0 ? c : new Client();
      const r = await target.req("/api/auth/sign-up/email", {
        body: { email: i === 0 ? email : `rl-custom-${i}-${rnd()}@x.test`, password: PASSWORD, name: "C" },
        headers: { "x-auth": "rl-custom", "cf-connecting-ip": signupIp },
      });
      expect(r.status).toBe(200);
    }
    expect((await rows("rl-custom")).filter((x) => x.key === `${signupIp}|/sign-up/email`)).toEqual([]);

    // /sign-in/email has custom max: 2 -> 2 allowed, 3rd is 429 with 0 scrypt.
    const signinIp = ip();
    const statuses: number[] = [];
    for (let i = 0; i < 2; i++) statuses.push((await signIn("rl-custom", email, { "cf-connecting-ip": signinIp })).status);
    const w0 = rlCustomAuth.workerStats();
    const refusedIn = await signIn("rl-custom", email, { "cf-connecting-ip": signinIp });
    statuses.push(refusedIn.status);
    expect(statuses).toEqual([200, 200, 429]);
    expect(rlCustomAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(0);
    expect(rlCustomAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);

    // /change-password function rule: with x-tight: 1 -> max 1, 2nd is 429 with 0 scrypt.
    const cpIp = ip();
    const cp1 = await c.req("/api/auth/change-password", {
      body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-next` },
      headers: { "x-auth": "rl-custom", "cf-connecting-ip": cpIp, "x-tight": "1" },
    });
    expect(cp1.status).toBe(200);
    const w1 = rlCustomAuth.workerStats();
    const cp2 = await c.req("/api/auth/change-password", {
      body: { currentPassword: `${PASSWORD}-next`, newPassword: `${PASSWORD}-third` },
      headers: { "x-auth": "rl-custom", "cf-connecting-ip": cpIp, "x-tight": "1" },
    });
    expect(cp2.status).toBe(429);
    expect(rlCustomAuth.workerStats().workerHashes - w1.workerHashes).toBe(0);
    expect(rlCustomAuth.workerStats().workerVerifies - w1.workerVerifies).toBe(0);
  });

  it("IPv6 addresses in the same /64 share a bucket and refuse the 4th without scrypt", async () => {
    const email = `rl-v6-${rnd()}@x.test`;
    await signUp("rl", email);
    const prefix = `2001:db8:288:${(++last).toString(16)}`;
    for (let i = 1; i <= 3; i++) {
      expect((await signIn("rl", email, { "cf-connecting-ip": `${prefix}::${i}` })).status).toBe(200);
    }
    const w0 = rlAuth.workerStats();
    const r4 = await signIn("rl", email, { "cf-connecting-ip": `${prefix}::99` });
    expect(r4.status).toBe(429);
    expect(rlAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(0);
    expect(rlAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);
  });

  it("storage: 'memory' also refuses the 4th sign-in with 1 DO RPC and 0 scrypt", async () => {
    const email = `rl-mem-${rnd()}@x.test`;
    const up = await new Client().req("/api/auth/sign-up/email", {
      body: { email, password: PASSWORD, name: "M" },
      headers: { "x-auth": "rl-memory", "cf-connecting-ip": ip("192.0.2") },
    });
    expect(up.status).toBe(200);
    const attacker = ip();
    const spy = spyBinding("AUTH_RL_MEMORY");
    for (let i = 0; i < 3; i++) {
      expect((await directPost(rlMemoryAuth, "/sign-in/email", { email, password: PASSWORD }, { "cf-connecting-ip": attacker }, spy.env)).status).toBe(200);
    }
    spy.calls.length = 0;
    const w0 = rlMemoryAuth.workerStats();
    const r4 = await directPost(rlMemoryAuth, "/sign-in/email", { email, password: PASSWORD }, { "cf-connecting-ip": attacker }, spy.env);
    expect(r4.status).toBe(429);
    expect(r4.json).toEqual({ message: "Too many requests. Please try again later." });
    expect(spy.calls).toEqual(["credentialHash"]);
    expect(rlMemoryAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(0);
    expect(rlMemoryAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);
  });
});
