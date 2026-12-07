// Better Auth's rate limiter with Ember's defaults (#285): on in a deployed app, keyed on Cloudflare's
// `cf-connecting-ip` (never on a client-chosen `x-forwarded-for`), stored in the Auth DO's own SQLite; off under
// `ember dev` (`EMBER_ENV=local`). The Auth DOs are `AUTH_RL` and `AUTH_RL_LOCAL` of test/worker.ts: a config that
// says nothing about `rateLimit`.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Client, rnd } from "./helpers.ts";

const PASSWORD = "correct horse battery staple";
/** A fresh documentation-range address (RFC 5737), so tests never share a bucket. */
const ip = (net = "198.51.100") => `${net}.${1 + Math.floor(Math.random() * 254)}`;

async function signUp(which: "rl" | "rl-local", email: string) {
  // From another network: sign-up has a bucket of its own anyway (`<ip>|/sign-up/email`), this keeps it obvious.
  const r = await new Client().req("/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "R" }, headers: { "x-auth": which, "cf-connecting-ip": ip("192.0.2") } });
  expect(r.status).toBe(200);
}

const signIn = (which: "rl" | "rl-local", email: string, headers: Record<string, string>) =>
  new Client().req("/api/auth/sign-in/email", { body: { email, password: PASSWORD }, headers: { "x-auth": which, ...headers } });

const rows = (ns: DurableObjectNamespace) =>
  runInDurableObject(ns.get(ns.idFromName("auth")), (_i, state) =>
    state.storage.sql.exec(`SELECT "key", "count" FROM "rateLimit" ORDER BY "key"`).toArray() as Array<{ key: string; count: number }>,
  );

describe("Better Auth rate limiting, deployed defaults (#285)", () => {
  it("the options the Auth DO runs: enabled, database storage, keyed on cf-connecting-ip", async () => {
    const options = await runInDurableObject(env.AUTH_RL.get(env.AUTH_RL.idFromName("auth")), (i) => (i as unknown as { options: { rateLimit?: unknown; advanced?: { ipAddress?: unknown } } }).options);
    expect(options.rateLimit).toEqual({ enabled: true, storage: "database" });
    expect(options.advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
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

    let other = ip();
    while (other === attacker) other = ip();
    expect((await signIn("rl", email, { "cf-connecting-ip": other })).status).toBe(200);
    // Still limited after the other address's success.
    expect((await signIn("rl", email, { "cf-connecting-ip": attacker })).status).toBe(429);

    // The buckets are rows of the Auth DO's own SQLite, one per (address, path).
    const mine = (await rows(env.AUTH_RL)).filter((r) => r.key === `${attacker}|/sign-in/email` || r.key === `${other}|/sign-in/email`);
    expect(mine).toEqual(
      [
        { key: `${attacker}|/sign-in/email`, count: 3 },
        { key: `${other}|/sign-in/email`, count: 1 },
      ].sort((a, b) => (a.key < b.key ? -1 : 1)),
    );
  });

  it("under ember dev (EMBER_ENV=local) the same config is not limited", async () => {
    const options = await runInDurableObject(env.AUTH_RL_LOCAL.get(env.AUTH_RL_LOCAL.idFromName("auth")), (i) => (i as unknown as { options: { rateLimit?: unknown } }).options);
    expect(options.rateLimit).toEqual({ enabled: false, storage: "database" });
    const email = `rl-local-${rnd()}@x.test`;
    await signUp("rl-local", email);
    const one = ip();
    const statuses: number[] = [];
    for (let n = 0; n < 6; n++) statuses.push((await signIn("rl-local", email, { "cf-connecting-ip": one })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
    expect((await rows(env.AUTH_RL_LOCAL)).filter((r) => r.key.startsWith(`${one}|`))).toEqual([]);
  });
});
