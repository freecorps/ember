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
import { authStaticSettings, defineAuth } from "@freecorps/ember-auth";
import { emberAuth } from "@freecorps/ember-auth/worker";
import { emberAuthLazy } from "@freecorps/ember-auth/lazy";
import { singletonCallsBetween, singletonTotals, type SingletonCounts } from "@freecorps/ember-runtime";
import { selfFetch } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";
import authConfig from "../ember/auth.config.ts";
import { auth as workerAuth, lazyRefreshConfig, refreshConfig } from "./worker.ts";

type Calls = { counts: SingletonCounts; calls: string[] };
const NONE: Calls = { counts: { global: 0, system: 0, auth: 0 }, calls: [] };
/** The allowlist's entries this file meets (packages/runtime/test/singleton-allowlist.ts, same names). */
const ALLOWED = {
  sessionCheck: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.lookupSession"] },
  jwksFetch: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.getJwks"] },
  authCommands: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.applyCommands"] },
  // The same one call, from any shard but `global:main`.
  tenantCommands: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.applyTenantCommands"] },
  // One per read, one per write (`auth.applyCommands`, or `auth.applyTenantCommands`).
  authAdmin: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.readRows"] },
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
/** `/get-session` answered by the Worker and its fallbacks (#217 Q12): `/token`'s reasons and its own four. */
const ZERO_GET_SESSION = {
  getSessions: 0,
  getSessionFallbacks: { ...ZERO_REFRESH.refreshFallbacks, "no-body": 0, off: 0, method: 0, query: 0 },
};
type Fallback = keyof typeof ZERO_REFRESH.refreshFallbacks;
type GetSessionFallback = keyof typeof ZERO_GET_SESSION.getSessionFallbacks;
/** The refresh counters with these set (everything else 0). */
const refreshStats = (
  o: { refreshes?: number; fallbacks?: Partial<Record<Fallback, number>>; feedDo?: number; getSessions?: number; gsFallbacks?: Partial<Record<GetSessionFallback, number>> } = {},
) => ({
  ...ZERO_REFRESH,
  refreshes: o.refreshes ?? 0,
  refreshFallbacks: { ...ZERO_REFRESH.refreshFallbacks, ...o.fallbacks },
  feedReads: { colo: 0, do: o.feedDo ?? 0 },
  getSessions: o.getSessions ?? 0,
  getSessionFallbacks: { ...ZERO_GET_SESSION.getSessionFallbacks, ...o.gsFallbacks },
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

  it("a mutation's Auth command is one applyCommands from the shard's alarm (authCommands, #235); the next mutation none", async () => {
    const eva = await signUp("Eva");
    const nameOf = () => runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_i, state: DurableObjectState) => state.storage.sql.exec(`SELECT "name" FROM "user" WHERE "id" = ?`, eva.id).one().name);
    // Through the shard's own stub (uncounted): of these two shards only global:main may rename a user,
    // and the Worker's route to it would count as `global`.
    const mutate = (shard: string, fn: string, args: unknown) => async () =>
      expect(await (shardStub(shard) as unknown as { mutation(s: string, f: string, a: unknown, i: null, internal: boolean): Promise<unknown> }).mutation(shard, fn, args, null, false)).toMatchObject({ ok: true });
    await mutate("global:main", "testing:clearUploads", {})();
    expect(await singletonCalls(mutate("global:main", "testing:renameUser", { userId: eva.id, name: "Renamed" })), "one command").toEqual(ALLOWED.authCommands);
    expect(await nameOf()).toBe("Renamed");
    expect(await singletonCalls(mutate("global:main", "testing:clearUploads", {})), "none").toEqual(NONE);
    // A non-global shard makes the same one call; Auth refuses the command.
    const shard = `org:commands-${Date.now()}`;
    await mutate(shard, "testing:clearUploads", {})();
    await until(() => registeredAt(shard), (at) => at !== null);
    expect(await singletonCalls(mutate(shard, "testing:renameUser", { userId: eva.id, name: "Refused" })), "an org shard's").toEqual(ALLOWED.tenantCommands);
    expect(await nameOf()).toBe("Renamed");
  });

  it("ctx.authAdmin (authAdmin, #235): an action's read is one readRows, its write one command; an action that uses neither none", async () => {
    const eva = await signUp("Eva");
    let out: unknown;
    const counted = (shard: string, op: string) =>
      singletonCalls(async () => (out = await (await selfFetch(`${BASE}/api/action`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "testing:authAdmin", args: { op, userId: eva.id }, shard }) })).json()));
    const { counts } = ALLOWED.authAdmin;
    expect(await counted("global:main", "read"), "read").toEqual(ALLOWED.authAdmin);
    expect(out).toMatchObject({ ok: true, value: { id: eva.id, name: "Eva" } });
    expect(await counted("global:main", "write"), "write").toEqual({ counts, calls: ["auth.applyCommands"] });
    expect(out).toMatchObject({ ok: true, value: { id: eva.id, name: "Renamed" } });
    expect(await counted("org:admin", "write"), "an org shard's write").toEqual({ counts, calls: ["auth.applyTenantCommands"] });
    expect(out).toMatchObject({ ok: false, error: { code: "CommandRefused" } });
    expect(await counted("global:main", "none"), "none").toEqual(NONE);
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
      // No grant yet: the cold isolate fetches the key first (a colo grant is looked up under Kc(token), #217 b6),
      // finds none, and takes the DO path, which issues one (and puts it in the colo cache).
      let first: { jwt: string; grant: string | null } | null = null;
      const cold = await singletonCalls(async () => (first = await refresh(lazy, token)));
      expect(cold, "cold isolate, no grant").toEqual({ counts: { global: 0, system: 0, auth: 2 }, calls: ["auth.signingKey", "auth.handle"] });
      const grant = first!.grant!;
      expect(grant).toMatch(/^eg1\./);
      expect(await singletonCalls(async () => refresh(lazy, token, grant)), "warm, the grant").toEqual(NONE);
      // The lazy form reports the refresh counters only: one DO-path refresh (no grant), one Worker mint.
      expect(lazy.workerStats()).toEqual(refreshStats({ refreshes: 1, fallbacks: { "no-grant": 1 } }));
      let jwt = "";
      expect(
        await singletonCalls(async () => {
          for (let i = 0; i < 3; i++) jwt = (await refresh(lazy, token, grant)).jwt;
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

    it("an old client without a grant: the DO path once, then the colo grant; a bearer client that keeps a cookie jar the Worker's", async () => {
      // Its own Auth object and Worker path (A = 60 s): no feed refresh a clock decided falls inside a measure.
      const lazy = emberAuthLazy(async () => ({ default: lazyRefreshConfig }), { project: PROJECT, binding: "AUTH_LAZY", instance: `jar-${Date.now()}-${n++}`, static: authStaticSettings(lazyRefreshConfig) });
      const up = await authFetch(lazy, "/sign-up/email", { body: { email: `jar-${Date.now()}-${n++}@example.test`, password: "correct horse battery staple", name: "Jar" } });
      const token = up.res.headers.get("set-auth-token")!;
      const jar = up.res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
      expect(jar).toMatch(/session_token=/);
      const old = async () => {
        const { res } = await authFetch(lazy, "/token", { token });
        expect(res.status).toBe(200);
      };
      // Its first /token takes the DO path (no grant anywhere; a cold isolate's key first, for the colo lookup), whose
      // grant the Worker puts in the colo cache under Kc(token) (#217 b6): from then on the Worker serves it from there.
      expect(await singletonCalls(old), "old client: the DO path").toEqual({ counts: { global: 0, system: 0, auth: 2 }, calls: ["auth.signingKey", "auth.handle"] });
      expect(lazy.workerStats()).toEqual(refreshStats({ fallbacks: { "no-grant": 1 } }));
      expect(await singletonCalls(old), "old client: the colo grant").toEqual(NONE);
      expect(lazy.workerStats()).toEqual(refreshStats({ refreshes: 1, fallbacks: { "no-grant": 1 } }));
      const { grant } = await refresh(lazy, token);
      const withJar = async () => {
        const { res } = await authFetch(lazy, "/token", { token, cookie: jar, grant: grant! });
        expect(res.status).toBe(200);
        // The `session_data` it carries matches the grant's `cd`: re-issued (#217 b7); no grant cookie for a bearer.
        expect(res.headers.getSetCookie().map((c) => c.slice(0, c.indexOf("=")))).toEqual([`${PROJECT}.session_data`]);
        expect(res.headers.get("set-auth-grant")).toMatch(/^eg1\./);
      };
      expect(await singletonCalls(withJar), "bearer + cookie jar: the Worker path").toEqual(NONE);
      expect(lazy.workerStats()).toEqual(refreshStats({ refreshes: 3, fallbacks: { "no-grant": 1 } }));
    });

    it("a cookie client (#217 b7): the DO path once, then the Worker with the grant cookie and session_data re-issued; a jar without it is served from the colo grant; sign-out clears it", async () => {
      // Its own Auth object (`emberAuthLazy` with the static settings the CLI embeds), whose Worker path is cold.
      const a = emberAuthLazy(async () => ({ default: lazyRefreshConfig }), { project: PROJECT, binding: "AUTH_LAZY", instance: `cookie-${Date.now()}-${n++}`, static: authStaticSettings(lazyRefreshConfig) });
      const [TOKEN, DATA, GRANT] = ["session_token", "session_data", "session_grant"].map((k) => `${PROJECT}.${k}`) as [string, string, string];
      let jar = new Map<string, string>();
      /** The jar after an answer's `Set-Cookie`s (an empty value or `Max-Age=0` removes the cookie): what it set, by name. */
      const take = (res: Response) => {
        const set = res.headers.getSetCookie();
        for (const c of set) {
          const [k, v] = [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1, c.indexOf(";") < 0 ? undefined : c.indexOf(";"))];
          if (v === "" || /max-age=0(;|$)/i.test(c)) jar.delete(k);
          else jar.set(k, v);
        }
        return set.map((c) => c.slice(0, c.indexOf("="))).sort();
      };
      const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      let set: string[] = [];
      let jwt = "";
      const get = (x: typeof a) => async () => {
        const { res, json } = await authFetch(x, "/token", { cookie: cookie() });
        expect(res.status).toBe(200);
        set = take(res);
        jwt = json!.token as string;
      };
      const up = await authFetch(a, "/sign-up/email", { body: { email: `cookie-${Date.now()}-${n++}@example.test`, password: "correct horse battery staple", name: "Cookie" } });
      expect(take(up.res)).toEqual([DATA, TOKEN]);
      // Cold, no grant: the key (for the colo lookup), then the DO path; its grant comes back as the grant cookie.
      expect(await singletonCalls(get(a)), "cold, no grant").toEqual({ counts: { global: 0, system: 0, auth: 2 }, calls: ["auth.signingKey", "auth.handle"] });
      expect(set).toEqual([DATA, GRANT]);
      expect(a.workerStats()).toEqual(refreshStats({ fallbacks: { "no-grant": 1 } }));
      // Warm: the Worker mints from the grant cookie, sets the next one and re-issues `session_data`.
      for (let i = 0; i < 3; i++) {
        const before = jar.get(DATA);
        expect(await singletonCalls(get(a)), `warm ${i}`).toEqual(NONE);
        expect(set).toEqual([DATA, GRANT]);
        expect(jar.get(DATA)).not.toBe(before);
      }
      expect(a.workerStats()).toEqual(refreshStats({ refreshes: 3, fallbacks: { "no-grant": 1 } }));
      expect(await a.verify(jwt)).toMatchObject({ subject: expect.any(String) });
      // The re-issued cache is the one the Worker's verifier reads: a cookie-authenticated request, no DO call.
      const viaCookie = async () => expect(await a.verifyRequestDetailed(new Request(`${BASE}/api/query`, { headers: { cookie: cookie() } }))).toMatchObject({ via: "cookie-cache" });
      expect(await singletonCalls(viaCookie), "cookie-authenticated request").toEqual(NONE);
      // A jar that dropped the grant cookie: the colo grant the DO answer put. No DO call (several isolates sharing
      // one colo entry: refresh-colo.test.ts, with a fake cache; this test's isolate is one).
      jar.delete(GRANT);
      expect(await singletonCalls(get(a)), "no grant cookie: the colo grant").toEqual(NONE);
      expect(set).toEqual([DATA, GRANT]);
      expect(a.workerStats()).toEqual(refreshStats({ refreshes: 4, fallbacks: { "no-grant": 1 } }));
      // Sign-out expires the session cookie, and the grant cookie with it.
      const out = await authFetch(a, "/sign-out", { body: {}, cookie: cookie() });
      expect(out.res.status).toBe(200);
      take(out.res);
      expect([...jar.keys()].filter((k) => k === TOKEN || k === GRANT)).toEqual([]);
      expect(a.loaded(), "the lazy Worker never loaded Better Auth").toBe(false);
    });

    it("a cookie request in an app with `ember.claims` (#651): one session check each, for the claims of now", async () => {
      const a = emberAuthLazy(async () => ({ default: refreshConfig }), { project: PROJECT, binding: "AUTH", instance: `claims-${Date.now()}-${n++}`, static: authStaticSettings(refreshConfig) });
      const up = await authFetch(a, "/sign-up/email", { body: { email: `claims-${Date.now()}-${n++}@example.test`, password: "correct horse battery staple", name: "Claims" } });
      const cookie = up.res.headers.getSetCookie().map((c) => c.slice(0, c.indexOf(";"))).join("; ");
      expect(cookie).toContain(`${PROJECT}.session_data=`);
      const viaCookie = async () =>
        expect(await a.verifyRequestDetailed(new Request(`${BASE}/api/query`, { headers: { cookie } }))).toMatchObject({ via: "session", identity: { claims: { platformRole: null } } });
      for (let i = 0; i < 3; i++) expect(await singletonCalls(viaCookie), `request ${i}`).toEqual(ALLOWED.sessionCheck);
    });

    describe("/get-session served in the Worker (#217 Q12, docs/design/get-session-worker.md §6, scenario getSession)", () => {
      type A = Parameters<typeof authFetch>[0];
      /**
       * A Worker path on Auth object `instance` (`AUTH_LAZY`, its DO config `lazyRefreshConfig`). Paths are shared per
       * isolate by binding, instance and static settings (`sharedRefreshPath`): another `feedMaxAgeMs` (≥ the DO's 60 s,
       * so no clock decides inside a measure) is another isolate's path, cold, over the same object and keys.
       */
      const lazyOn = (instance: string, o: { feedMaxAgeMs?: number; getSession?: false } = {}) => {
        const cfg = o.getSession === false ? defineAuth({ ...lazyRefreshConfig, ember: { ...lazyRefreshConfig.ember, refresh: { ...lazyRefreshConfig.ember!.refresh!, getSession: false } } }) : lazyRefreshConfig;
        const s = authStaticSettings(cfg)!;
        const settings = o.feedMaxAgeMs ? { ...s, refresh: { ...s.refresh!, feedMaxAgeMs: o.feedMaxAgeMs } } : s;
        // The same config the static settings came from, though no measure here loads it (`loaded()` stays false). The
        // Auth DO's own config is the AUTH_LAZY class's (`lazyRefreshConfig`): what is measured is the Worker's dispatch.
        return emberAuthLazy(async () => ({ default: cfg }), { project: PROJECT, binding: "AUTH_LAZY", instance, static: settings });
      };
      /** `GET /get-session` as a bearer client, with a grant or none: the answer, the grant and the JWT it carries. */
      const getSession = async (a: A, token: string, o: { grant?: string | null; url?: string } = {}) => {
        const headers: Record<string, string> = { authorization: `Bearer ${token}` };
        if (o.grant) headers["x-ember-grant"] = o.grant;
        const res = (await a.fetch(new Request(o.url ?? `${BASE}/api/auth/get-session`, { headers }), env as never, { waitUntil: () => undefined }))!;
        // Every answer here is JSON (Better Auth's `null` for no session): a body that does not parse fails the test.
        const text = await res.text();
        const json = JSON.parse(text) as { session?: { id: string; token: string }; user?: { email: string } } | null;
        return { status: res.status, text, json, grant: res.headers.get("set-auth-grant"), jwt: res.headers.get("set-auth-jwt") };
      };
      const signUpOn = async (a: A, name: string) => {
        const email = `${name}-${Date.now()}-${n++}@example.test`.toLowerCase();
        const up = await authFetch(a, "/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
        expect(up.res.status).toBe(200);
        return { email, token: up.res.headers.get("set-auth-token")! };
      };
      const ONE_HANDLE: Calls = { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.handle"] };

      it("cold or warm, with a grant or none, a colo host or workers.dev, a query string, getSession: false: exact Auth DO calls", async () => {
        const instance = `gs-${Date.now()}-${n++}`;
        const a = lazyOn(instance);
        const ana = await signUpOn(a, "Ana");
        let r: Awaited<ReturnType<typeof getSession>> | null = null;
        const as = (fn: () => Promise<Awaited<ReturnType<typeof getSession>>>) => async () => void (r = await fn());

        // Cold, no grant, a host with a colo cache: the key first (the colo grant is looked up under Kc(token)), no
        // colo grant, the DO path, whose answer carries the grant (and puts it in the colo cache, §3.3).
        expect(await singletonCalls(as(() => getSession(a, ana.token))), "cold, no grant, colo host").toEqual({ counts: { global: 0, system: 0, auth: 2 }, calls: ["auth.signingKey", "auth.handle"] });
        expect(r!.json?.user?.email).toBe(ana.email);
        const grant = r!.grant!;
        expect(grant).toMatch(/^eg1\./);
        expect(a.workerStats()).toEqual(refreshStats({ gsFallbacks: { "no-grant": 1 } }));

        // Warm, the grant: the Worker answers, the session the DO answered and a JWT that verifies.
        const doAnswer = r!.json;
        expect(await singletonCalls(as(() => getSession(a, ana.token, { grant }))), "warm, the grant").toEqual(NONE);
        expect(r!.status).toBe(200);
        expect(r!.json).toEqual(doAnswer);
        expect(r!.grant).toMatch(/^eg1\./);
        expect(await a.verify(r!.jwt!)).toMatchObject({ subject: expect.any(String) });
        expect(a.workerStats()).toEqual(refreshStats({ getSessions: 1, gsFallbacks: { "no-grant": 1 } }));
        // Warm, no grant: Ana's colo grant (the DO answer put it); another session has none, one DO call, then it has.
        expect(await singletonCalls(as(() => getSession(a, ana.token))), "warm, no grant, Ana's colo grant").toEqual(NONE);
        const bo = await signUpOn(a, "Bo");
        expect(await singletonCalls(as(() => getSession(a, bo.token))), "warm, no grant, no colo grant").toEqual(ONE_HANDLE);
        expect(r!.json?.user?.email).toBe(bo.email);
        expect(await singletonCalls(as(() => getSession(a, bo.token))), "warm, no grant, Bo's colo grant").toEqual(NONE);
        expect(a.workerStats()).toEqual(refreshStats({ getSessions: 3, gsFallbacks: { "no-grant": 2 } }));

        // A query string, a POST: one plain DO call each, no key and no admission (M3).
        expect(await singletonCalls(as(() => getSession(a, ana.token, { grant, url: `${BASE}/api/auth/get-session?disableCookieCache=true` }))), "query string").toEqual(ONE_HANDLE);
        expect(r!.json?.user?.email).toBe(ana.email);
        // Better Auth refuses a POST without deferSessionRefresh (405); the Worker passes it on as is.
        const post = async () => expect((await authFetch(a, "/get-session", { token: ana.token, grant, body: {} })).res.status).toBe(405);
        expect(await singletonCalls(post), "POST").toEqual(ONE_HANDLE);
        expect(a.workerStats()).toEqual(refreshStats({ getSessions: 3, gsFallbacks: { "no-grant": 2, query: 1, method: 1 } }));

        // Cold, the grant: one signingKey (its answer carries the open page, the snapshot), then the Worker answers.
        const cold = lazyOn(instance, { feedMaxAgeMs: 61_000 });
        expect(await singletonCalls(as(() => getSession(cold, ana.token, { grant }))), "cold, the grant").toEqual({ counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.signingKey"] });
        expect(r!.json).toEqual(doAnswer);
        expect(cold.workerStats()).toEqual(refreshStats({ getSessions: 1 }));
        // Cold, no grant, on workers.dev, where the Cache API stores nothing: no colo tier, so no key wait either.
        const dev = lazyOn(instance, { feedMaxAgeMs: 62_000 });
        expect(await singletonCalls(as(() => getSession(dev, ana.token, { url: "https://app.example.workers.dev/api/auth/get-session" }))), "cold, no grant, workers.dev").toEqual(ONE_HANDLE);
        expect(r!.json?.user?.email).toBe(ana.email);
        expect(dev.workerStats()).toEqual(refreshStats({ gsFallbacks: { "no-grant": 1 } }));
        // getSession: false: every /get-session one plain DO call, a grant or none.
        const off = lazyOn(instance, { getSession: false });
        // The value form spreads: the off settings are the app's, with only getSession turned off.
        const { getSession: offGs, ...offRest } = authStaticSettings(defineAuth({ ...lazyRefreshConfig, ember: { ...lazyRefreshConfig.ember, refresh: { ...lazyRefreshConfig.ember!.refresh!, getSession: false } } }))!.refresh!;
        const { getSession: onGs, ...onRest } = authStaticSettings(lazyRefreshConfig)!.refresh!;
        expect([offGs, onGs]).toEqual([{ on: false, why: "ember.refresh.getSession is false" }, { on: true }]);
        expect(offRest).toEqual(onRest);
        expect(await singletonCalls(as(() => getSession(off, ana.token, { grant }))), "getSession: false").toEqual(ONE_HANDLE);
        expect(r!.json?.user?.email).toBe(ana.email);
        expect(off.workerStats()).toEqual(refreshStats({ gsFallbacks: { off: 1 } }));
        expect(a.loaded() || cold.loaded() || dev.loaded() || off.loaded(), "no lazy Worker loaded Better Auth").toBe(false);
      });

      it("the launch shape: a stored grant after an idle longer than A, one feed read, then the Worker answers", async () => {
        const kim = await signUp("Launch");
        const first = await getSession(workerAuth, kim.token); // the DO path: the grant the app stores
        const grant = first.grant!;
        await getSession(workerAuth, kim.token, { grant }); // this isolate's key and snapshot
        await sleep(2_100); // A = feedMaxAge = 2 s: the open page's colo copy has expired too
        const before = workerAuth.workerStats();
        let r: Awaited<ReturnType<typeof getSession>> | null = null;
        const calls = await singletonCalls(async () => (r = await getSession(workerAuth, kim.token, { grant })));
        const d = delta(before, workerAuth.workerStats());
        expect(r!.json).toEqual(first.json);
        // As /token's idle test: a feed read slower than the wait (a loaded machine) takes the DO path as feed-stale.
        if (d.getSessions === 1) {
          expect(calls, "idle past A").toEqual({ counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.invalidations"] });
          expect(d).toEqual({ ...NO_VERIFY, ...refreshStats({ getSessions: 1, feedDo: 1 }) });
        } else {
          expect(calls, "idle past A, the read slower than the wait").toEqual({ counts: { global: 0, system: 0, auth: 2 }, calls: ["auth.invalidations", "auth.handle"] });
          expect(d).toEqual({ ...NO_VERIFY, ...refreshStats({ gsFallbacks: { "feed-stale": 1 }, feedDo: 1 }) });
        }
      });

      it("a sign-out elsewhere: the Worker's last session answer within B, then the DO's null", async () => {
        const B = 3_000; // feedMaxAge 2 s + S 1 s (test/worker.ts)
        const lee = await signUp("Elsewhere");
        const grant = (await getSession(workerAuth, lee.token)).grant!;
        const served = await getSession(workerAuth, lee.token, { grant });
        expect(served.json?.session).toBeTruthy();
        // Another device signs this session out; the client holding the grant keeps asking.
        expect((await authFetch(workerAuth, "/sign-out", { token: lee.token, body: {} })).res.status).toBe(200);
        const signedOutAt = Date.now();
        let lastSession = signedOutAt;
        let last: Awaited<ReturnType<typeof getSession>>;
        for (;;) {
          last = await getSession(workerAuth, lee.token, { grant });
          if (last.text === "null") break;
          expect(last.json?.session?.id, "a session answer").toBe(served.json!.session!.id);
          lastSession = Date.now();
          expect(Date.now() - signedOutAt, "a session answer past B").toBeLessThan(B + 1_000);
          await sleep(100);
        }
        expect(lastSession - signedOutAt).toBeLessThanOrEqual(B);
        expect(last.status).toBe(200);
        expect(last.grant ?? "", "no grant with a null session").toBe("");
      });
    });
  });
});
