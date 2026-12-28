// The replicated tables' publisher without its test flag (#220 slice 1, docs/design/replicated-snapshots.md D-r15):
// the `runtime` project builds without `__EMBER_REPLICAS_TEST__`, as a deployed Worker does, and binds `EMBER_REPLICAS`
// (wrangler.test.jsonc). `global:main` with `.replicated()` tables must then run today's push path only: nothing is
// written to the bucket, no publisher table exists, the push drain delivers to a target, the admin status has no
// `publish`. Since #220 slice 3 the layout decides, not the flag: a binding without `EMBER_REPLICAS_LAYOUT` (an
// environment `ember replicas migrate` has not moved) is this push path; the capabilities list `replicas/publish`
// (level 31) since the shipped build serves it where the layout is. The flag-on behaviour: replicated-publish-shard.test.ts.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineSchema, defineShard, defineTable, mutation, query, v, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { appEnv, indexEnv, indexOverlay, setEmberConfig } from "../src/config.ts";
import { REPLICAS_TEST_FLAG } from "../src/replicated-publish.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { runAlarm } from "./alarms.ts";
import { appWithoutScreens } from "./components-app.ts";
import { sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
type Db = { insert(table: string, doc: Record<string, unknown>): unknown; query(table: string): { collect(): unknown[] } };
const inertConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({
    shards: { team: defineShard({ key: v.string() }) },
    tables: { rates: defineTable({ base: v.string(), rate: v.number() }).replicated() },
  }),
  functions: {
    t: {
      putRate: mutation({ args: { base: v.string() }, handler: (ctx: MutationCtx, a: { base: string }) => (ctx.db as unknown as Db).insert("rates", { base: a.base, rate: 1 }) }),
      rates: query({ handler: (ctx: QueryCtx) => (ctx.db as unknown as Db).query("rates").collect().length }),
    },
  },
};

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
let worker: ReturnType<typeof createEmberWorker>;
async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`http://ember${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(path.startsWith("/api/_ember/") ? { authorization: "Bearer admin-secret" } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    env as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return (await res.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  worker = createEmberWorker(inertConfig);
  for (const name of ["global:main", "team:inert"]) {
    await evictDurableObject(byName(name)).catch((e: unknown) => {
      if (!/not currently running/.test(String(e))) throw e;
    });
  }
});
afterAll(() => setEmberConfig(config));

describe("appEnv (D-r18): the env app code sees", () => {
  it("never shows EMBER_REPLICAS, and stays a live view of the env it covers", () => {
    // An env without the binding yet: still a view (memoized), and a binding added later never shows through it.
    const plain: Record<string, unknown> = { A: 1 };
    const early = appEnv(plain);
    expect(early).not.toBe(plain);
    expect(appEnv(plain)).toBe(early);
    expect({ ...early }).toEqual({ A: 1 });
    plain.EMBER_REPLICAS = { late: true };
    plain.C = 3;
    expect(early.EMBER_REPLICAS).toBeUndefined();
    expect("EMBER_REPLICAS" in early).toBe(false);
    expect(Object.keys(early)).toEqual(["A", "C"]);
    expect(appEnv(plain).EMBER_REPLICAS).toBeUndefined();
    const bound: Record<string, unknown> = { A: 1, EMBER_REPLICAS: {} };
    const seen = appEnv(bound);
    expect(seen.EMBER_REPLICAS).toBeUndefined();
    expect("EMBER_REPLICAS" in seen).toBe(false);
    expect(Object.keys(seen)).toEqual(["A"]);
    expect({ ...seen }).toEqual({ A: 1 });
    expect(Object.getOwnPropertyDescriptor(seen, "EMBER_REPLICAS")).toBeUndefined();
    // Changed in place after the first call: the same view, current, still without the bucket.
    bound.B = 2;
    bound.EMBER_REPLICAS = { other: true };
    expect(appEnv(bound)).toBe(seen);
    expect({ ...appEnv(bound) }).toEqual({ A: 1, B: 2 });
    expect(appEnv(bound).EMBER_REPLICAS).toBeUndefined();
  });

  it("external indexes get the same view (review A7; defineAuth's factory: packages/auth/test/node/define-ember.test.ts)", () => {
    const bound = { A: 1, EMBER_REPLICAS: {} } as unknown as Parameters<typeof indexEnv>[1];
    let overlaySaw: Record<string, unknown> | null = null;
    const cfg = { externalIndexes: { env: (e: Record<string, unknown>) => ((overlaySaw = e), { X: 2 }) } } as unknown as EmberConfig;
    expect(indexEnv(cfg, bound)).toEqual({ A: 1, X: 2 });
    expect(indexEnv({} as EmberConfig, bound).EMBER_REPLICAS).toBeUndefined();
    indexOverlay(cfg, bound);
    expect(overlaySaw!.EMBER_REPLICAS).toBeUndefined();
  });
});

describe("without the test flag (the build that ships)", () => {
  it("has the flag off and the binding present", () => {
    expect(REPLICAS_TEST_FLAG).toBe(false);
    expect(env.EMBER_REPLICAS).toBeDefined();
  });

  it("global:main pushes as today and writes nothing to EMBER_REPLICAS", async () => {
    expect(await call("/api/mutation", { fn: "t:putRate", args: { base: "EUR" }, shard: "global:main" })).toMatchObject({ ok: true });
    // A target registers (its first call) and gets its copy by push.
    expect(await call("/api/query", { fn: "t:rates", args: {}, shard: "team:inert" })).toMatchObject({ ok: true });
    let copied = 0;
    for (let n = 0; n < 300 && copied !== 1; n++) {
      await runAlarm(byName("global:main"));
      copied = Number(((await call("/api/query", { fn: "t:rates", args: {}, shard: "team:inert" })) as { value: number }).value);
      if (copied !== 1) await sleep(10);
    }
    expect(copied).toBe(1);
    // The target pulls nothing (#220 slice 2): no puller, and its only replica row is push's mark (no pull row).
    const tgt = await runInDurableObject(byName("team:inert"), (i: Shard, s) => ({ puller: (i as unknown as { pullerMemo?: unknown }).pullerMemo ?? null, rows: s.storage.sql.exec("SELECT source FROM _ember_replicas ORDER BY source").toArray() }));
    expect(tgt).toEqual({ puller: null, rows: [{ source: "global:main" }] });
    expect((await env.EMBER_REPLICAS.list()).objects).toEqual([]);
    const tables = await runInDurableObject(byName("global:main"), (_i: Shard, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '_ember_rep_%'").toArray());
    expect(tables).toEqual([]);
    const meta = await runInDurableObject(byName("global:main"), (_i: Shard, s) => s.storage.sql.exec("SELECT k FROM _ember_bcast_meta WHERE k LIKE 'pub_%'").toArray());
    expect(meta).toEqual([]);
  });

  it("the admin status has no `publish` without the layout (capabilities list `replicas/publish` since level 31)", async () => {
    const status = (await call("/api/_ember/replicas?source=global:main")) as { ok: boolean; sources: Record<string, Record<string, unknown>> };
    expect(status.ok).toBe(true);
    expect(status.sources["global:main"]).not.toHaveProperty("publish");
    const caps = (await call("/api/_ember/capabilities")) as { features: string[] };
    expect(caps.features).toContain("replicas/publish");
  });
});
