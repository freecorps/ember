// Better Auth's rate limiter with Ember's defaults (#285): on in a deployed app, keyed on Cloudflare's
// `cf-connecting-ip` (never on a client-chosen `x-forwarded-for`), stored in the Auth DO's own SQLite; off under
// `ember dev` (`EMBER_LOCAL_DEV=1`); `/get-session`, `/token` and `/ok` exempt; requests no endpoint serves (random
// paths, CORS preflights) never reach it. The Auth DOs are `AUTH_RL*` of test/worker.ts: a config that says nothing
// about `rateLimit`.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Client, rnd } from "./helpers.ts";

type Which = "rl" | "rl-local" | "rl-named" | "rl-lazy";
const PASSWORD = "correct horse battery staple";
let last = 0;
/** A fresh documentation-range address (RFC 5737), so tests never share a bucket. */
const ip = (net = "198.51.100") => `${net}.${(last = (last % 254) + 1)}`;
const ns = (which: Which): DurableObjectNamespace =>
  ({ rl: env.AUTH_RL, "rl-local": env.AUTH_RL_LOCAL, "rl-named": env.AUTH_RL_NAMED, "rl-lazy": env.AUTH_RL_LAZY })[which];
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
