// Bench-only stand-in for `@freecorps/ember-auth/lazy` in R8's bench app (docs/spikes/remote/auth-shards-r8.md, #250).
// `scripts/auth-r8.ts` aliases the package entry to this file when it bundles the app (`WORKER_BUILD_OPTIONS.alias`,
// as B1 did), so nothing here ships in a package. Unlike B1's shim it leaves every auth route alone: `/token` and
// `/get-session` take the real Worker and DO paths of `ember.refresh.mode: "worker"` (b5, Q12). It changes four
// things, and only these:
//
//   1. N > 1, through the one adapter (`adapter.ts` `shardSettings`): nothing since c6d (#420), since auth.config.ts
//      carries `ember.shards`; the adapter only tells the bench routes N.
//   2. Bench routes under `/api/auth/_bench/`, behind the admin token: `seed` imports synthetic users through the
//      Auth DO's own `importAuthTables` RPC on each user's home shard (Better Auth's adapter, the directory's
//      reservations, the triggers: what `ember import` writes); `lookup` runs `lookupSession` by session id on the
//      session's shard (the Auth DO's part of a `sensitive` check); `status` answers each shard's `authStatus()` and
//      its Durable Object id (the analytics read Cloudflare's per-object counters by it).
//   3. The calibration (D-107, every R8 build, bench routes only): each Auth shard runs a fixed workload on demand
//      (`benchBurn(units)`: a fixed pure-JS loop and a fixed SQLite read of no table, a recursive CTE, per unit; no
//      write), and reports its own colo (`benchColo`: one `cdn-cgi/trace` fetch from the Durable Object, so the
//      datacenter is the object's, never the caller's). The orchestrator calls it in otherwise idle minutes, so
//      Cloudflare's per-object CPU for those minutes is CPU per unit per shard. `/api/auth/_bench/burn`.
//   4. In the local dry run only (`probe` in the build's define, never in a deployed bundle): each Auth shard counts
//      the rows its SQL statements wrote (workerd's `cursor.rowsWritten`, PR #415's probe) and its method calls, and
//      the isolate counts every call made through the package's Auth stubs (the Worker's and one shard's to another:
//      the Auth namespace's requests, what Cloudflare's invocation counters count remotely) by publishing the
//      count-only hook `@freecorps/ember-auth` reports to (`Symbol.for("ember.singletonStub")`, stub.ts) before the
//      runtime does (the generated entry calls `emberAuthLazy` before `createEmberWorker`; the runtime keeps a hook
//      that is already there, so in the dry run its own singleton metrics miss the Auth calls). All answered by
//      `/api/auth/_bench/probe`. And the decoupling test's knob (`/api/auth/_bench/slow`, probe build only): one shard's
//      `handle` and `lookupSession` calls queue behind each other and wait `serviceMs` each (a shard that serves at most
//      1000 / serviceMs of them per second, saturated by design), and its calibration units cost `burnFactor` times
//      as much (a slow host). A wait, not a CPU burn: locally every Auth object runs in one isolate on one thread, so a
//      burn on one shard would stall all eight and test nothing.
import { emberAuthLazy as realEmberAuthLazy } from "../../../../packages/auth/src/lazy.ts";
import { authShardName, authStub } from "../../../../packages/auth/src/stub.ts";
import { benchLayout, shardSettings } from "./adapter.ts";
import { shardOf } from "../../../../packages/auth/src/routing.ts";
import { credsOf, layoutOf, type UserClass } from "./derive.ts";
import { burn, type BurnSql } from "./calibration.ts";

export * from "../../../../packages/auth/src/lazy.ts";

type Env = Record<string, unknown>;
type SeedBody = { run: string; key: string; from: number; count: number; hash: string; now: number; cls?: UserClass };

const json = (body: unknown, status = 200) => Response.json(body, { status });
const BINDING = "AUTH";
const INSTANCE = "auth";

// ------------------------------------------------------------------ the calibration (D-107)

/** The decoupling test's knob per object id (probe build only, set through `benchSlow`). */
type SlowKnob = { serviceMs: number; burnFactor: number; tail: Promise<void> };
const slowKnobs = new Map<string, SlowKnob>();
/** The calls the knob queues: the DO paths of `gs`/`r` (`handle`) and of `lk`/`se` (`lookupSession`). */
const SLOWED = new Set(["handle", "lookupSession"]);

/** The calibration's methods on every Auth shard of an R8 build. `probe`: the dry run (no colo: no Internet request). */
function benched<C extends abstract new (...a: never[]) => object>(Base: C, probe: boolean): C {
  const states = new WeakMap<object, DurableObjectState>();
  const colos = new WeakMap<object, Promise<string | null>>();
  // @ts-expect-error a mixin over the Auth DO class: its constructor is (ctx, env)
  class Benched extends Base {
    constructor(ctx: DurableObjectState, env: Env) {
      // @ts-expect-error see above
      super(ctx, env);
      states.set(this, ctx);
    }
    /** `units` calibration units (times the dry run's `burnFactor` on a slowed shard). */
    benchBurn(units: number): { units: number; check: number } {
      const ctx = states.get(this)!;
      if (!(Number.isInteger(units) && units > 0 && units <= 10_000)) throw new Error("r8: benchBurn takes 1 to 10,000 units");
      const factor = probe ? (slowKnobs.get(ctx.id.toString())?.burnFactor ?? 1) : 1;
      return { units, check: burn(ctx.storage.sql as unknown as BurnSql, units * factor) };
    }
    /** This object's colo (Cloudflare's trace, fetched once from the object); null in the dry run. */
    benchColo(): Promise<string | null> {
      if (probe) return Promise.resolve(null);
      let c = colos.get(this);
      if (!c) {
        c = fetch("https://cloudflare.com/cdn-cgi/trace")
          .then((r) => r.text())
          .then((t) => /^colo=(\w+)$/m.exec(t)?.[1] ?? null)
          .catch(() => null);
        colos.set(this, c);
      }
      return c;
    }
  }
  return Benched as unknown as C;
}

/** The local dry run's probe: rows written and RPCs by method, per Auth DO instance (in memory). */
interface ProbeCounts {
  rowsWritten: number;
  statements: number;
  rpc: Record<string, number>;
}
function probed<C extends abstract new (...a: never[]) => object>(Base: C): C {
  // Per object id, in module scope: workerd evicts an idle object and builds a new instance, which must not reset its
  // counts (the dry run read negative deltas when they lived on the instance). The isolate outlives the instances.
  const counts = new Map<string, ProbeCounts>();
  const open = new Map<string, Array<{ rowsWritten: number }>>();
  const ids = new WeakMap<object, string>();
  // @ts-expect-error a mixin over the Auth DO class: its constructor is (ctx, env)
  class Probed extends Base {
    constructor(ctx: DurableObjectState, env: Env) {
      const id = ctx.id.toString();
      if (!counts.has(id)) counts.set(id, { rowsWritten: 0, statements: 0, rpc: {} });
      if (!open.has(id)) open.set(id, []);
      const cursors = open.get(id)!;
      const sql = ctx.storage.sql;
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", { value: (q: string, ...p: unknown[]) => { const c = exec(q, ...(p as never[])); cursors.push(c); return c; } });
      // @ts-expect-error see above
      super(ctx, env);
      ids.set(this, id);
    }
    /** Folds the cursors read so far (the adapter reads each one whole within its call) and answers the totals. */
    benchProbe(): ProbeCounts {
      const id = ids.get(this)!;
      const c = counts.get(id)!;
      for (const cur of open.get(id)!.splice(0)) {
        c.rowsWritten += cur.rowsWritten;
        c.statements++;
      }
      return { rowsWritten: c.rowsWritten, statements: c.statements, rpc: { ...c.rpc } };
    }
    /** The decoupling test's knob on this object: `serviceMs` 0 turns it off and lets the queued calls through at once. */
    benchSlow(o: { serviceMs: number; burnFactor?: number }): { serviceMs: number; burnFactor: number } {
      const id = ids.get(this)!;
      const k = slowKnobs.get(id) ?? { serviceMs: 0, burnFactor: 1, tail: Promise.resolve() };
      k.serviceMs = Math.max(0, o.serviceMs);
      k.burnFactor = Math.max(1, Math.floor(o.burnFactor ?? 1));
      slowKnobs.set(id, k);
      return { serviceMs: k.serviceMs, burnFactor: k.burnFactor };
    }
  }
  // Every method of the class's chain counted, as `auth-outbox.ts` wraps its own (the RPC entry points are methods).
  // Methods only: an accessor (the lazy class's private `inner` getter) is never read off the prototype.
  const methods = new Map<string, unknown>();
  for (let p = Base.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p))
    for (const k of Object.getOwnPropertyNames(p)) {
      const d = Object.getOwnPropertyDescriptor(p, k);
      if (!methods.has(k) && d && "value" in d) methods.set(k, d.value);
    }
  for (const [name, orig] of methods) {
    // The bench's own methods (the probe, the calibration, the knob) are neither counted nor slowed.
    if (name === "constructor" || name.startsWith("bench")) continue;
    if (typeof orig !== "function") continue;
    Object.defineProperty(Probed.prototype, name, {
      configurable: true,
      writable: true,
      value: function (this: object, ...a: unknown[]) {
        const id = ids.get(this);
        const c = id === undefined ? undefined : counts.get(id);
        if (c) c.rpc[name] = (c.rpc[name] ?? 0) + 1;
        const knob = id === undefined ? undefined : slowKnobs.get(id);
        if (knob && knob.serviceMs > 0 && SLOWED.has(name)) {
          // One at a time, `serviceMs` each, read at the call's turn (0 lets the queue through at once).
          const turn = knob.tail.then(() => (knob.serviceMs > 0 ? new Promise<void>((ok) => setTimeout(ok, knob.serviceMs)) : undefined));
          knob.tail = turn;
          return turn.then(() => (orig as (...x: unknown[]) => unknown).apply(this, a));
        }
        return (orig as (...x: unknown[]) => unknown).apply(this, a);
      },
    });
  }
  return Probed as unknown as C;
}

/** The dry run's count of calls through the package's Auth stubs, by method (null: another hook was there first). */
const stubCalls: Record<string, number> = {};
let tapped = false;
function tapStubCalls(): void {
  const HOOK = Symbol.for("ember.singletonStub");
  if (tapped || (globalThis as Record<symbol, unknown>)[HOOK] !== undefined) return;
  Object.defineProperty(globalThis, HOOK, {
    value: (kind: string, method: string) => {
      if (kind === "auth") stubCalls[method] = (stubCalls[method] ?? 0) + 1;
    },
    writable: false,
    configurable: false,
  });
  tapped = true;
}

export const emberAuthLazy: typeof realEmberAuthLazy = (config, settings) => {
  const sharded = shardSettings(settings);
  if (sharded.probe) tapStubCalls();
  const auth = realEmberAuthLazy(config, sharded.settings);
  const base = "/api/auth";
  const at = (k: number) => (sharded.n > 1 ? { shard: k, ...(sharded.locationHint ? { locationHint: sharded.locationHint } : {}) } : undefined);
  const stubOf = <T>(env: Env, k: number) => authStub<T>(env, BINDING, INSTANCE, at(k));

  async function bench(request: Request, env: Env, route: string): Promise<Response> {
    const admin = env.EMBER_ADMIN_TOKEN;
    if (typeof admin !== "string" || !admin || request.headers.get("x-bench-token") !== admin) return json({ error: "no" }, 401);
    const bl = benchLayout(env, sharded);
    const layout = await layoutOf(bl.n, bl.placeKey);
    const shards = Array.from({ length: layout.n }, (_, k) => k);
    if (route === "/_bench/status") {
      const ns = env[BINDING] as DurableObjectNamespace;
      const out = await Promise.all(
        shards.map(async (k) => {
          const objectId = ns.idFromName(authShardName(INSTANCE, k)).toString();
          try {
            return { shard: k, objectId, status: await stubOf<{ authStatus(): Promise<unknown> }>(env, k).authStatus() };
          } catch (e) {
            return { shard: k, objectId, error: String(e).slice(0, 200) };
          }
        }),
      );
      return json({ n: layout.n, shards: out });
    }
    // The calibration (D-107): `calls` calls of `units` units on one shard, one after another, each timed by this
    // Worker (its clock advances on the call's I/O: wall time, the dry run's stand-in for Cloudflare's CPU counter),
    // then the shard's own colo.
    if (route === "/_bench/burn" && request.method === "POST") {
      const b = (await request.json().catch(() => null)) as { shard: number; units: number; calls: number } | null;
      if (!(b && Number.isInteger(b.shard) && b.shard >= 0 && b.shard < layout.n && Number.isInteger(b.units) && b.units > 0 && b.units <= 10_000 && Number.isInteger(b.calls) && b.calls > 0 && b.calls <= 200)) return json({ error: "bad burn" }, 400);
      const stub = stubOf<{ benchBurn(u: number): Promise<{ units: number; check: number }>; benchColo(): Promise<string | null> }>(env, b.shard);
      const ns = env[BINDING] as DurableObjectNamespace;
      // Per call: a failed call (an eviction, a reset) is counted and its message kept, the samples taken so far stay.
      // `callMs` and `units` hold the calls that completed, in order; `failedAt` the indexes of the ones that did not.
      const callMs: number[] = [];
      const failedAt: number[] = [];
      const errors: string[] = [];
      let units = 0;
      for (let i = 0; i < b.calls; i++) {
        const t0 = Date.now();
        try {
          units += (await stub.benchBurn(b.units)).units;
          callMs.push(Date.now() - t0);
        } catch (e) {
          failedAt.push(i);
          if (errors.length < 3) errors.push(String(e).slice(0, 200));
        }
      }
      const colo = await stub.benchColo().catch(() => null);
      return json({ shard: b.shard, objectId: ns.idFromName(authShardName(INSTANCE, b.shard)).toString(), units, callMs, failedAt, errors, colo });
    }
    if (route === "/_bench/slow" && request.method === "POST") {
      if (!sharded.probe) return json({ error: "no probe in this build" }, 404);
      const b = (await request.json()) as { shard: number; serviceMs: number; burnFactor?: number };
      if (!(Number.isInteger(b.shard) && b.shard >= 0 && b.shard < layout.n)) return json({ error: "bad shard" }, 400);
      return json({ shard: b.shard, ...(await stubOf<{ benchSlow(o: unknown): Promise<unknown> }>(env, b.shard).benchSlow({ serviceMs: b.serviceMs, burnFactor: b.burnFactor })) as object });
    }
    if (route === "/_bench/probe") {
      if (!sharded.probe) return json({ error: "no probe in this build" }, 404);
      const calls = tapped ? { ...stubCalls } : null;
      return json({ stubCalls: calls, shards: await Promise.all(shards.map(async (k) => ({ shard: k, ...(await stubOf<{ benchProbe(): Promise<ProbeCounts> }>(env, k).benchProbe()) }))) });
    }
    // The Auth DO's part of a `sensitive` check, as the verifier asks it (`verify-core.ts`: by the JWT's sid), on the
    // session's own shard.
    if (route === "/_bench/lookup") {
      const sid = request.headers.get("x-bench-sid") ?? "";
      const stub = stubOf<{ lookupSession(q: { sessionId: string }): Promise<unknown> }>(env, shardOf(sid, layout.n));
      return json({ found: (await stub.lookupSession({ sessionId: sid })) !== null });
    }
    if (route === "/_bench/seed" && request.method === "POST") {
      const b = (await request.json()) as SeedBody;
      const cls: UserClass = b.cls ?? "here";
      if (!(b.count > 0 && b.count <= 5000 && b.from >= 0) || cls === "unknown") return json({ error: "bad range" }, 400);
      const byShard = new Map<number, { user: Record<string, unknown>[]; account: Record<string, unknown>[]; session: Record<string, unknown>[] }>();
      for (let i = b.from; i < b.from + b.count; i++) {
        const c = await credsOf(b.key, layout, b.run, i, cls);
        let t = byShard.get(c.home);
        if (!t) byShard.set(c.home, (t = { user: [], account: [], session: [] }));
        t.user.push({ id: c.uid, name: `bench ${cls === "here" ? "" : cls + " "}${i}`, email: c.email, emailVerified: false, image: null, createdAt: b.now, updatedAt: b.now });
        t.account.push({ id: c.aid, accountId: c.uid, providerId: "credential", userId: c.uid, password: b.hash, createdAt: b.now, updatedAt: b.now });
        // Better Auth's defaults: 7-day sessions, slid once a day (`updateAge`): no slide during the run.
        t.session.push({ id: c.sid, token: c.token, userId: c.uid, expiresAt: b.now + 7 * 86_400_000, createdAt: b.now, updatedAt: b.now, ipAddress: `198.18.${(i >> 8) & 255}.${i & 255}`, userAgent: "ember-bench-r8" });
      }
      const t0 = Date.now();
      type Imported = { ok: boolean; imported?: Record<string, number>; skipped?: number; error?: string };
      const parts = await Promise.all(
        [...byShard].map(async ([k, tables]) => {
          const t1 = Date.now();
          // Each shard alone: a shard that throws (not only one that answers ok: false) is named, and the others'
          // results still come back. The batch stops the seed (the orchestrator throws on ok: false); a re-send is
          // safe, since every shard's import skips the rows it already committed.
          let r: Imported;
          try {
            r = await stubOf<{ importAuthTables(x: unknown): Promise<Imported> }>(env, k).importAuthTables({ tables });
          } catch (e) {
            r = { ok: false, error: `threw: ${String(e).slice(0, 200)}` };
          }
          return { shard: k, users: tables.user.length, ms: Date.now() - t1, ...r };
        }),
      );
      const bad = parts.filter((p) => !p.ok);
      return json({
        ok: !bad.length,
        ...(bad.length ? { error: `${bad.length} of ${parts.length} shards failed: ${bad.map((p) => `shard ${p.shard} (${p.error})`).join("; ")}`, failedShards: bad.map((p) => p.shard), shards: parts.map((p) => ({ shard: p.shard, ok: p.ok, imported: p.imported?.user ?? 0, skipped: p.skipped ?? 0 })) } : {}),
        imported: { user: parts.reduce((a, p) => a + (p.imported?.user ?? 0), 0) },
        skipped: parts.reduce((a, p) => a + (p.skipped ?? 0), 0),
        perShard: Object.fromEntries(parts.map((p) => [p.shard, p.users])),
        ms: Date.now() - t0,
        maxShardMs: Math.max(0, ...parts.map((p) => p.ms)),
      });
    }
    return json({ error: "not found" }, 404);
  }

  return {
    ...auth,
    Auth: sharded.probe ? probed(benched(auth.Auth, true)) : benched(auth.Auth, false),
    async fetch(request: Request, env?: Env, ctx?: Parameters<typeof auth.fetch>[2]) {
      const path = new URL(request.url).pathname;
      if (path.startsWith(`${base}/_bench/`)) return bench(request, env ?? {}, path.slice(base.length));
      return auth.fetch(request, env as never, ctx);
    },
  };
};
