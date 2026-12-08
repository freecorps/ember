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
import { authStaticSettings } from "@freecorps/ember-auth";
import { emberAuth } from "@freecorps/ember-auth/worker";
import { emberAuthLazy } from "@freecorps/ember-auth/lazy";
import { singletonCallsBetween, singletonTotals, type SingletonCounts } from "@freecorps/ember-runtime";
import { selfFetch } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";
import authConfig from "../ember/auth.config.ts";
import { auth as workerAuth, lazyRefreshConfig } from "./worker.ts";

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

/** The Worker refresh's counters (#217 b5) at zero, spelled out: a counter added, renamed or moved fails below. */
const ZERO_REFRESH = {
  refreshes: 0,
  refreshFallbacks: {
    "api-key": 0,
    "bad-grant": 0,
    "claims-version": 0,
    "client-fresh": 0,
    "cookie-cache": 0,
    "cookie-cache-missing": 0,
    "do-disabled": 0,
    error: 0,
    expired: 0,
    "feed-epoch": 0,
    "feed-floor": 0,
    "feed-stale": 0,
    "iat-behind": 0,
    invalidated: 0,
    "no-grant": 0,
    "no-issuer": 0,
    "no-key": 0,
    "no-token": 0,
    reconfirm: 0,
    "slide-due": 0,
    spilled: 0,
    "token-mismatch": 0,
  },
  feedReads: { colo: 0, do: 0 },
  admissionHeld: 0,
  claimsDrift: 0,
};
type Fallback = keyof typeof ZERO_REFRESH.refreshFallbacks;
/** The refresh counters with these set (everything else 0). */
const refreshStats = (o: { refreshes?: number; fallbacks?: Partial<Record<Fallback, number>>; feedDo?: number } = {}) => ({
  ...ZERO_REFRESH,
  refreshes: o.refreshes ?? 0,
  refreshFallbacks: { ...ZERO_REFRESH.refreshFallbacks, ...o.fallbacks },
  feedReads: { colo: 0, do: o.feedDo ?? 0 },
});
/** Each numeric counter of `after` less `before` (the same shape): what one step changed. */
function delta<T>(before: T, after: T): T {
  if (typeof after === "number") return ((after as number) - (before as number)) as T;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(after as object)) out[k] = delta((before as Record<string, unknown>)[k], (after as Record<string, unknown>)[k]);
  return out as T;
}
/** `emberAuth`'s own counters besides the refresh's (its JWT checks): none moved in a refresh. */
const NO_VERIFY = { workerHashes: 0, workerVerifies: 0 };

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

  describe("Worker refresh (ember.refresh mode \"worker\", #217 b5)", () => {
    const PROJECT = "files-auth-jobs";
    /** `/api/auth/*` through `a.fetch` (the Worker's auth handler), as a bearer client. */
    const authFetch = async (a: { fetch(r: Request, e?: never, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response | null> }, path: string, o: { token?: string; grant?: string; body?: unknown; cookie?: string } = {}) => {
      const headers: Record<string, string> = { origin: BASE };
      if (o.body !== undefined) headers["content-type"] = "application/json";
      if (o.token) headers.authorization = `Bearer ${o.token}`;
      if (o.grant) headers["x-ember-grant"] = o.grant;
      if (o.cookie) headers.cookie = o.cookie;
      const request = new Request(`${BASE}/api/auth${path}`, { method: o.body === undefined ? "GET" : "POST", headers, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) });
      const res = (await a.fetch(request, env as never, { waitUntil: () => undefined }))!;
      return { res, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
    };
    /** `/token` with the session token and a grant: the JWT and the next grant. */
    const refresh = async (a: Parameters<typeof authFetch>[0], token: string, grant?: string) => {
      const { res, json } = await authFetch(a, "/token", { token, ...(grant ? { grant } : {}) });
      expect(res.status).toBe(200);
      return { jwt: json!.token as string, grant: res.headers.get("set-auth-grant") };
    };

    it("cold isolate: one signingKey (its open page is the snapshot); warm: auth 0; the answers verify and route", async () => {
      // `emberAuthLazy` with the static settings the CLI embeds (Better Auth never loads in this isolate), on its own
      // Auth object: a Worker path no request has used yet.
      const lazy = emberAuthLazy(async () => ({ default: lazyRefreshConfig }), { project: PROJECT, binding: "AUTH_LAZY", instance: `refresh-${Date.now()}-${n++}`, static: authStaticSettings(lazyRefreshConfig) });
      const email = `refresh-${Date.now()}-${n++}@example.test`;
      const up = await authFetch(lazy, "/sign-up/email", { body: { email, password: "correct horse battery staple", name: "Refresh" } });
      expect(up.res.status).toBe(200);
      const token = up.res.headers.get("set-auth-token")!;
      // No grant yet: the DO path, which issues one.
      const first = await refresh(lazy, token);
      expect(first.grant).toMatch(/^eg1\./);
      const cold = await singletonCalls(async () => refresh(lazy, token, first.grant!));
      expect(cold, "cold isolate").toEqual({ counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.signingKey"] });
      // The lazy form reports the refresh counters only: one DO-path refresh (no grant), one Worker mint.
      expect(lazy.workerStats()).toEqual(refreshStats({ refreshes: 1, fallbacks: { "no-grant": 1 } }));
      let jwt = "";
      expect(
        await singletonCalls(async () => {
          for (let i = 0; i < 3; i++) jwt = (await refresh(lazy, token, first.grant!)).jwt;
        }),
        "warm",
      ).toEqual(NONE);
      expect(lazy.workerStats()).toEqual(refreshStats({ refreshes: 4, fallbacks: { "no-grant": 1 } }));
      expect(lazy.loaded(), "the lazy Worker never loaded Better Auth").toBe(false);
      expect(await lazy.verify(jwt)).toMatchObject({ subject: expect.any(String) });
    });

    it("an isolate idle longer than A: one feed read (invalidations), then the Worker mints", async () => {
      const ana = await signUp("Idle");
      const { grant } = await refresh(workerAuth, ana.token);
      await refresh(workerAuth, ana.token, grant!); // this isolate's key and snapshot
      await sleep(2_100); // A = feedMaxAge = 2 s
      const before = workerAuth.workerStats();
      const calls = await singletonCalls(async () => refresh(workerAuth, ana.token, grant!));
      const d = delta(before, workerAuth.workerStats());
      // The feed read, then the Worker mints. Its wait is real time (250 ms per run, D-b20): a feed read slower than that
      // (a loaded machine) takes the DO path as feed-stale, exactly so, never anything else.
      if (d.refreshes === 1) {
        expect(calls, "idle past A").toEqual({ counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.invalidations"] });
        expect(d).toEqual({ ...NO_VERIFY, ...refreshStats({ refreshes: 1, feedDo: 1 }) });
      } else {
        expect(calls, "idle past A, the read slower than the wait").toEqual({ counts: { global: 0, system: 0, auth: 2 }, calls: ["auth.invalidations", "auth.handle"] });
        expect(d).toEqual({ ...NO_VERIFY, ...refreshStats({ fallbacks: { "feed-stale": 1 }, feedDo: 1 }) });
      }
    });

    it("an old client without a grant takes the DO path; a bearer client that keeps a cookie jar the Worker's", async () => {
      const up = await selfFetch(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({ email: `jar-${Date.now()}-${n++}@example.test`, password: "correct horse battery staple", name: "Jar" }),
      });
      const token = up.headers.get("set-auth-token")!;
      const jar = up.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
      expect(jar).toMatch(/session_token=/);
      const old = async () => {
        const r = await selfFetch(`${BASE}/api/auth/token`, { headers: { origin: BASE, authorization: `Bearer ${token}` } });
        expect(r.status).toBe(200);
      };
      await old();
      const before = workerAuth.workerStats();
      expect(await singletonCalls(old), "old client: the DO path").toEqual({ counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.handle"] });
      expect(delta(before, workerAuth.workerStats())).toEqual({ ...NO_VERIFY, ...refreshStats({ fallbacks: { "no-grant": 1 } }) });
      const { grant } = await refresh(workerAuth, token);
      const withJar = async () => {
        const r = await selfFetch(`${BASE}/api/auth/token`, { headers: { origin: BASE, authorization: `Bearer ${token}`, cookie: jar, "x-ember-grant": grant! } });
        expect(r.status).toBe(200);
        expect(r.headers.getSetCookie()).toEqual([]);
        expect(r.headers.get("set-auth-grant")).toMatch(/^eg1\./);
      };
      await withJar();
      const minted = workerAuth.workerStats();
      expect(await singletonCalls(withJar), "bearer + cookie jar: the Worker path").toEqual(NONE);
      expect(delta(minted, workerAuth.workerStats())).toEqual({ ...NO_VERIFY, ...refreshStats({ refreshes: 1 }) });
    });
  });
});
