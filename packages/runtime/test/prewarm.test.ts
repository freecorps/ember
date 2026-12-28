// #243: an auth answer that hands out a JWT wakes the tenant's shard. The auth hook here is a stand-in that reports
// claims (`minted`); the real one is in packages/auth/test/prewarm.test.ts, and both together in
// examples/files-auth-jobs/test/prewarm.test.ts.
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { defineSchema, defineShard, defineTable, fromAuth, query, v } from "@freecorps/ember-server";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { setEmberConfig, type EmberAuthHook } from "../src/config.ts";
import { setMetricsSink } from "../src/metrics.ts";
import { singletonTotals } from "../src/singletons.ts";
import { shardStub, SOON, timersIn } from "./helpers.ts";
import { config } from "./worker.ts";

type Claims = Record<string, unknown>;
/** What the next auth answer reports; null: an answer that hands out nothing. */
let report: { claims: Claims; kinds: Record<string, string> } | null = null;
const auth: EmberAuthHook = {
  verify: () => null,
  fetch(request, _env, ctx, minted) {
    if (!new URL(request.url).pathname.includes("/api/auth/")) return null; // mounted: the public path, mount included
    const r = report;
    if (r) ctx!.waitUntil(Promise.resolve().then(() => minted?.(r.claims, r.kinds)));
    return Response.json({ token: "jwt" });
  },
};
const tables = { notes: defineTable({ text: v.string() }) };
const list = (shard: "org" | "room") => query({ shard: shard === "org" ? { org: fromAuth("org") } : { room: "id" }, args: { id: v.string() }, handler: () => [] } as never);
const declared = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables });
/** A Worker isolate of its own: what it reached lately is its own. */
const isolate = (app: { schema: typeof declared; functions: Record<string, Record<string, unknown>>; basePath?: string } = { schema: declared, functions: {} }) => createEmberWorker({ ...app, auth } as never);
afterAll(() => setEmberConfig(config as EmberConfig));
afterEach(() => {
  report = null;
  setMetricsSink(null);
  vi.restoreAllMocks();
});

const ORG = { org: "org" };
const orgId = () => `pw-${crypto.randomUUID().slice(0, 8)}`;
/** The shards woken by one auth request, and how the answer came. */
async function ask(worker: ReturnType<typeof isolate>, claims: Claims | null, kinds: Record<string, string> = ORG, o: { warm?: () => Promise<unknown>; init?: RequestInit; path?: string } = {}) {
  report = claims && { claims, kinds };
  const woken: string[] = [];
  const names = new Map<unknown, string>();
  const SHARD = {
    idFromName: (name: string) => { const id = env.SHARD.idFromName(name); names.set(id, name); return id; },
    get: (id: DurableObjectId, opts?: unknown) => {
      const real = env.SHARD.get(id, opts as never) as unknown as { warm(s: string): Promise<unknown> };
      return { warm: (s: string) => (woken.push(s), o.warm ? o.warm() : real.warm(s)) };
    },
  };
  const ctx = createExecutionContext();
  const res = await worker.fetch!(new Request(`http://ember${o.path ?? "/api/auth/token"}`, o.init) as never, { ...env, SHARD } as never, ctx);
  const body = await res.json();
  return { woken, status: res.status, body, settled: () => waitOnExecutionContext(ctx) };
}
const prewarms = (shard: string) => runInDurableObject(shardStub(shard), (i: Shard) => (i as unknown as { stats: { prewarms: number } }).stats.prewarms);

describe("pre-warm at a JWT handed out (#243)", () => {
  it("wakes the shard the claims name, once per window in this isolate, and again after it", async () => {
    const w = isolate();
    const org = orgId();
    const a = await ask(w, { org });
    await a.settled();
    expect(a).toMatchObject({ status: 200, body: { token: "jwt" }, woken: [`org:${org}`] });
    expect(await prewarms(`org:${org}`)).toBe(1);
    const b = await ask(w, { org });
    await b.settled();
    expect(b.woken).toEqual([]);
    // Another organization is not held back by the first.
    const other = orgId();
    const c = await ask(w, { org: other });
    await c.settled();
    expect(c.woken).toEqual([`org:${other}`]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    const d = await ask(w, { org });
    await d.settled();
    expect(d.woken).toEqual([`org:${org}`]);
  });

  it("the request names no shard: a header, a parameter, a body, or a token of its own", async () => {
    const forged = `x.${btoa(JSON.stringify({ org: "victim" }))}.y`;
    const r = await ask(isolate(), {}, ORG, {
      path: `/api/auth/token?shard=org:victim&org=victim&token=${forged}`,
      init: { method: "POST", body: JSON.stringify({ org: "victim", token: forged }), headers: { authorization: `Bearer ${forged}`, "x-ember-shard": "org:victim", "set-auth-jwt": forged, org: "victim" } },
    });
    await r.settled();
    expect(r).toMatchObject({ status: 200, woken: [] });
  });

  it("wakes nothing without a claim, with one that is no shard name, or for an answer that hands out nothing", async () => {
    const w = isolate();
    for (const claims of [null, {}, { org: "" }, { org: null }, { org: ["a"] }, { org: { id: "a" } }, { org: "a b\n" }, { org: "x".repeat(600) }, { Org: "a" }]) {
      const r = await ask(w, claims);
      await r.settled();
      expect(r.woken, JSON.stringify(claims)).toEqual([]);
    }
  });

  it("never global:main, nor a kind the app does not have; a kind named by mistake is said once", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // An app that declares no kinds and has a function in `global:main`: `global` is one of its kinds then.
    const all = query({ shard: "global", args: {}, handler: () => [] } as never);
    const w = isolate({ schema: defineSchema({ tables }) as never, functions: { notes: { all, list: list("org") } } });
    const before = singletonTotals().counts;
    for (let i = 0; i < 2; i++) {
      const r = await ask(w, { org: "main", t: "t1" }, { global: "org", nosuchkind: "t", _dir: "t" });
      await r.settled();
      expect(r.woken).toEqual([]);
    }
    expect(singletonTotals().counts).toEqual(before);
    expect(said.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("nosuchkind"))).toHaveLength(1);
  });

  it("a schema that declares no kinds: the ones its functions name, so the default wakes no shard of an app without organizations", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const schema = defineSchema({ tables }) as never;
    const by = async (kind: "org" | "room") => {
      const r = await ask(isolate({ schema, functions: { notes: { list: list(kind) } } }), { org: "k1" });
      await r.settled();
      return r.woken;
    };
    expect([await by("org"), await by("room")]).toEqual([["org:k1"], []]);
    expect(said).not.toHaveBeenCalled();
  });

  it("an app mounted under a path wakes them too", async () => {
    const org = orgId();
    const r = await ask(isolate({ schema: declared, functions: {}, basePath: "/ember" }), { org }, ORG, { path: "/ember/api/auth/token" });
    await r.settled();
    expect(r).toMatchObject({ status: 200, body: { token: "jwt" }, woken: [`org:${org}`] });
  });

  it("the wake is the request's own (`ctx.waitUntil`), which lasts until it is over; the answer does not", async () => {
    let end!: () => void;
    let r!: Awaited<ReturnType<typeof ask>>;
    const timers = await timersIn(async () => {
      r = await ask(isolate(), { org: "slow" }, ORG, { warm: () => new Promise<void>((ok) => (end = ok)) });
      await vi.waitFor(() => expect(r.woken).toEqual(["org:slow"]), SOON);
    });
    expect(timers).toEqual([10_000]); // the wake's own limit: nothing waits before it
    expect(r).toMatchObject({ status: 200, body: { token: "jwt" } });
    let over = false;
    const settled = r.settled().then(() => (over = true));
    for (let i = 0; i < 20; i++) await new Promise((ok) => setTimeout(ok, 0));
    expect([r.woken, over]).toEqual([["org:slow"], false]);
    end();
    await settled;
  });

  it("the pre-warm of a caller's own token says nothing when it fails: the caller chose the name", async () => {
    const points: unknown[][] = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push((p?.blobs ?? []) as unknown[]) });
    const w = isolate({ schema: declared, functions: { notes: { list: list("org") } } });
    const r = await ask(w, null, ORG, {
      path: "/api/query",
      warm: () => Promise.reject(new Error("overloaded")),
      init: { method: "POST", headers: { authorization: "Bearer junkjunkjunkjunk", "content-type": "application/json" }, body: JSON.stringify({ fn: "notes:list", args: { id: "x" }, shard: "org:anything" }) },
    });
    await r.settled();
    expect([r.status, r.woken]).toEqual([401, ["org:anything"]]);
    expect(JSON.stringify(points)).not.toContain("anything");
  });

  it("a wake that fails changes nothing of the answer and is counted, not logged; so is one that hangs", async () => {
    const points: unknown[][] = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push((p?.blobs ?? []) as unknown[]) });
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = await ask(isolate(), { org: "f1" }, ORG, { warm: () => Promise.reject(new Error("overloaded")) });
    expect(failed).toMatchObject({ status: 200, body: { token: "jwt" } });
    await failed.settled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hung = await ask(isolate(), { org: "h1" }, ORG, { warm: () => new Promise(() => undefined) });
      // The answer is whole while the wake hangs.
      expect(hung).toMatchObject({ status: 200, body: { token: "jwt" } });
      await vi.advanceTimersByTimeAsync(10_000);
      await hung.settled();
    } finally {
      vi.useRealTimers();
    }
    expect(points.filter((b) => b[4] === "prewarm").map((b) => [b[2], b[5], b[7]])).toEqual([["org", "failed", "org:f1"], ["org", "timeout", "org:h1"]]);
    expect(said).not.toHaveBeenCalled();
  });
});
