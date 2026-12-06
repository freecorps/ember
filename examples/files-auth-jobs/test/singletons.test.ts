// Singleton guard (PLAN D16, #221) with the real Auth Durable Object and Better Auth organizations: what
// packages/runtime/test/singleton-guard.test.ts cannot show with its stand-in auth. Every singleton RPC this isolate
// makes is counted (runtime singletons.ts; the Auth DO's through `@freecorps/ember-auth`'s stub and the runtime's
// count-only hook), and each measure asserts exact counts: 0 in steady state, else one entry of the allowlist
// (`ALLOWED` in packages/runtime/test/singleton-allowlist.ts, repeated here with its name: this project cannot import
// the runtime's tests).
//
// The JWKS entry is measured on fresh verifiers (`emberAuth(...)` made in the test): a new Worker isolate starts with
// one. The test's own isolate is not restarted (Durable Objects are evicted, the Worker's module state stays).
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { emberAuth } from "@freecorps/ember-auth/worker";
import { singletonCallsBetween, singletonTotals, type SingletonCounts } from "@freecorps/ember-runtime";
import { selfFetch } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";
import authConfig from "../ember/auth.config.ts";

type Calls = { counts: SingletonCounts; calls: string[] };
const NONE: Calls = { counts: { global: 0, system: 0, auth: 0 }, calls: [] };
/** The allowlist's entries this file meets (packages/runtime/test/singleton-allowlist.ts, same names). */
const ALLOWED = {
  sessionCheck: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.lookupSession"] },
  jwksFetch: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.getJwks"] },
} satisfies Record<string, Calls>;

const BASE = "http://localhost:8787";
const SETTLE_MS = 150;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The singleton RPCs this isolate made while `fn` ran (and settled), in order. */
async function singletonCalls(fn: () => Promise<unknown>): Promise<Calls> {
  await sleep(SETTLE_MS);
  const before = singletonTotals();
  await fn();
  await sleep(SETTLE_MS);
  const after = singletonTotals();
  const counts = { global: after.counts.global - before.counts.global, system: after.counts.system - before.counts.system, auth: after.counts.auth - before.counts.auth };
  return { counts, calls: singletonCallsBetween(before, after) };
}

async function until<T>(f: () => Promise<T> | T, ok: (x: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const x = await f();
    if (ok(x)) return x;
    if (Date.now() > end) throw new Error(`until: timed out (last: ${JSON.stringify(x)})`);
    await sleep(20);
  }
}

/** `/api/auth/*` as a non-browser client (bearer session token). */
async function authCall(path: string, o: { token?: string; body?: unknown } = {}) {
  const res = await selfFetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return { json, token: res.headers.get("set-auth-token") };
}

let n = 0;
async function signUp(name: string) {
  const email = `${name}-${Date.now()}-${n++}@example.test`.toLowerCase();
  const r = await authCall("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  const jwt = (await authCall("/token", { token })).json!.token as string;
  return { token, jwt, id: (r.json!.user as { id: string }).id };
}

/** `POST /api/query` with a bearer token: the HTTP path a non-browser client takes. */
async function query(fn: string, args: unknown, shard: string, token: string) {
  const res = await selfFetch(`${BASE}/api/query`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as { ok: boolean; value?: unknown; error?: unknown };
  expect(body, `${fn} on ${shard}`).toMatchObject({ ok: true });
  return body.value;
}

const shardStub = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const registeredAt = (shard: string) =>
  runInDurableObject(shardStub(shard), (_i, state: DurableObjectState) => {
    const row = state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'catalog_registered'").toArray()[0] as { v: string } | undefined;
    return row ? Number(row.v) : null;
  });
/** Evicted once its registration is recorded (a cold run never registers again then). */
async function evict(shard: string): Promise<void> {
  await until(() => registeredAt(shard), (at) => at !== null);
  await evictDurableObject(shardStub(shard));
}

describe("singleton guard with the real Auth DO (PLAN D16)", () => {
  it(`a session token (not a JWT) is one lookupSession per request (sessionCheck, #217); a JWT none, warm or cold`, async () => {
    const ana = await signUp("Ana");
    const shard = `org:singletons-${Date.now()}`;
    // The Worker's verifier has its JWKS (whatever this isolate did before), and the shard is registered.
    await query("users:me", {}, shard, ana.jwt);
    await until(() => registeredAt(shard), (at) => at !== null);
    const me = async (token: string) => expect(await query("users:me", {}, shard, token)).toMatchObject({ id: ana.id });
    expect(await singletonCalls(() => me(ana.jwt)), "JWT, warm").toEqual(NONE);
    expect(await singletonCalls(() => me(ana.token)), "session token").toEqual(ALLOWED.sessionCheck);
    expect(await singletonCalls(() => me(ana.token)), "session token, again: no cache").toEqual(ALLOWED.sessionCheck);
    await evict(shard);
    expect(await singletonCalls(() => me(ana.jwt)), "JWT, cold shard").toEqual(NONE);
    expect(await singletonCalls(() => me(ana.token)), "session token, cold shard").toEqual(ALLOWED.sessionCheck);
  });

  it("a fresh verifier without an embedded JWKS fetches it once (jwksFetch, #217); with one embedded, never", async () => {
    const ana = await signUp("Bia");
    const fresh = emberAuth(authConfig, { project: "files-auth-jobs" });
    expect(await singletonCalls(async () => expect(await fresh.verify(ana.jwt)).toMatchObject({ subject: ana.id })), "first JWT").toEqual(ALLOWED.jwksFetch);
    expect(await singletonCalls(async () => expect(await fresh.verify(ana.jwt)).toMatchObject({ subject: ana.id })), "next JWT").toEqual(NONE);
    // `EMBER_AUTH_JWKS` (what `ember deploy` embeds): the keys come with the Worker.
    const jwks = (await authCall("/jwks")).json as unknown as { keys: Array<Record<string, unknown>> };
    expect(jwks.keys.length).toBeGreaterThan(0);
    const embedded = emberAuth(authConfig, { project: "files-auth-jobs", jwks });
    expect(await singletonCalls(async () => expect(await embedded.verify(ana.jwt)).toMatchObject({ subject: ana.id })), "embedded JWKS").toEqual(NONE);
  });

  it("a replication target kind (org: Better Auth organizations, and the .replicated() fxRates): 0 warm and cold once registered", async () => {
    const ana = await signUp("Cris");
    const org = (await authCall("/organization/create", { token: ana.token, body: { name: "Guard", slug: `guard-${Date.now()}-${n++}` } })).json as { id: string };
    const shard = `org:${org.id}`;
    // The org's rows reach its shard through the Auth DO's replication outbox (its alarm), the shard registers.
    const auth = env.AUTH.get(env.AUTH.idFromName("auth"));
    const jwt = (await authCall("/token", { token: ana.token })).json!.token as string;
    await until(
      async () => {
        await runDurableObjectAlarm(auth as never);
        return query("orgs:overview", {}, shard, jwt);
      },
      (o) => o !== null,
    );
    await until(() => registeredAt(shard), (at) => at !== null);
    const steady = async () => {
      expect(await query("orgs:overview", {}, shard, jwt)).not.toBeNull();
      expect(await query("rates:rate", { base: "USD", quote: "BRL" }, shard, jwt)).toMatchObject({ status: expect.anything() });
    };
    expect(await singletonCalls(steady), "warm").toEqual(NONE);
    await evict(shard);
    expect(await singletonCalls(steady), "cold").toEqual(NONE);
    expect(await singletonCalls(steady), "warm again").toEqual(NONE);
  });
});
