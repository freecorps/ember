// #503: the first request after a deploy finds a new index over few rows ready: the migration that wakes the shard built it
// (server `smallIndexes`; what fits is tested in packages/server/test/index-build.test.ts). A kill in the middle of the
// build is in test/turn-guard.test.ts.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineTable, mutationGeneric, v } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getEmberConfig, indexBuildBudgetOf, setEmberConfig, type EmberConfig } from "../src/config.ts";
import { INDEX_BUILD_BUDGET, INDEX_BUILD_MARK } from "../src/index-budget.ts";
import { forgetVerifiedInIsolate } from "../src/shard.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { functionsV2, schemaV2 } from "./app.ts";
import { createEmberWorker } from "../src/worker.ts";
import { api, shardStub } from "./helpers.ts";
import { config, input } from "./worker.ts";

type Budget = EmberConfig["indexBuildBudget"];
/** The next deploy (`by_priority` is new), under a budget; undefined: the default. */
const v2 = (indexBuildBudget: Budget): EmberConfig => ({ ...config, schema: schemaV2, functions: functionsV2, indexBuildBudget }) as EmberConfig;
const mark = (shard: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", INDEX_BUILD_MARK).toArray());
/** A shard with `n` messages, then the deploy, and its first request. */
async function deployed(shard: string, n: number, budget: Budget) {
  for (let i = 0; i < n; i++) expect((await api("mutation", { fn: "messages:send", args: { channel: "m", body: `m${i}` }, shard })).body.ok).toBe(true);
  setEmberConfig(v2(budget));
  await evictDurableObject(shardStub(shard));
  return (await api("query", { fn: "messages:byPriority", args: { min: 0 }, shard })).body;
}

beforeEach(() => setEmberConfig(config));
afterEach(() => setEmberConfig(config));

describe("a new index on a small shard (#503)", () => {
  it("by default is ready for the first request after the deploy, with nothing left for the alarm", async () => {
    const shard = "idx503:small";
    expect(await deployed(shard, 9, undefined)).toMatchObject({ ok: true, value: [] });
    const i = await shardStub(shard).inspect();
    expect([i.backfilling, i.stats.migrated, i.stats.backfillSteps]).toEqual([false, 1, 0]);
    expect(await shardStub(shard).status(shard)).toMatchObject({ ready: true, staged: [] });
    expect(await mark(shard)).toEqual([]);
    // Its keys are the rows' own, and later writes keep them.
    const ids = (await api("query", { fn: "messages:list", args: { channel: "m" }, shard })).body.value.map((m: { _id: string }) => m._id);
    expect((await api("mutation", { fn: "messages:setPriority", args: { id: ids[3], priority: 5 }, shard })).body.ok).toBe(true);
    expect((await api("query", { fn: "messages:byPriority", args: { min: 0 }, shard })).body.value).toEqual(["m3"]);
  });

  for (const [name, budget] of [["over the budget", { rows: 10, bytes: 1_000_000 }], ["with the option off", false]] as const) {
    it(`${name} is staged: IndexNotReady, listed in the status, then built by the alarm`, async () => {
      const shard = `idx503:${name.replaceAll(" ", "-")}`;
      expect(await deployed(shard, 9, budget)).toMatchObject({ ok: false, error: { code: "IndexNotReady" } });
      await expect.poll(async () => (await shardStub(shard).status(shard)).ready, { timeout: 10_000 }).toBe(true);
      // 9 rows, 2 per alarm turn.
      expect((await shardStub(shard).inspect()).stats.backfillSteps).toBeGreaterThanOrEqual(5);
      expect(await mark(shard)).toEqual([]);
      expect((await api("query", { fn: "messages:byPriority", args: { min: 0 }, shard })).body).toMatchObject({ ok: true, value: [] });
    });
  }

  it("the mark is written, and waited for, only by a boot that builds: one for each shard and deploy", async () => {
    const shard = "idx503:mark";
    expect((await api("mutation", { fn: "messages:send", args: { channel: "m", body: "m" }, shard })).body.ok).toBe(true);
    type Inst = { boot(): Promise<void>; cfg: EmberConfig; setMeta(k: string, v: string): void };
    /** The marks that a boot under `c` writes. */
    const marks = (c: EmberConfig) =>
      runInDurableObject(shardStub(shard), async (inst, s) => {
        const i = inst as unknown as Inst;
        setEmberConfig(c);
        i.cfg = getEmberConfig();
        forgetVerifiedInIsolate(s.id.toString());
        const real = (Object.getPrototypeOf(i) as Inst).setMeta;
        const seen: string[] = [];
        i.setMeta = function (k, v) {
          if (k === INDEX_BUILD_MARK) seen.push(v);
          return real.call(i, k, v);
        };
        await i.boot();
        i.setMeta = real;
        return seen;
      });
    expect(await marks(v2(false))).toEqual([]);
    expect(await marks(config)).toEqual([]);
    expect(await marks(v2({ rows: 1, bytes: 1_000 }))).toEqual([]);
    expect(await marks(config)).toEqual([]);
    expect(await marks(v2(undefined))).toEqual([schemaV2.manifest.version]);
    expect(await marks(v2(undefined))).toEqual([]);
  });

  it("a mark of another version does not count: the kill was another build's", async () => {
    const shard = "idx503:other-mark";
    expect((await api("mutation", { fn: "messages:send", args: { channel: "m", body: "m" }, shard })).body.ok).toBe(true);
    const put = (version: string) => runInDurableObject(shardStub(shard), (_i, s) => void s.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES (?, ?)", INDEX_BUILD_MARK, version));
    await put("another version");
    setEmberConfig(v2(undefined));
    await evictDurableObject(shardStub(shard));
    expect((await api("query", { fn: "messages:byPriority", args: { min: 0 }, shard })).body).toMatchObject({ ok: true, value: [] });
    expect((await shardStub(shard).inspect()).stats.backfillSteps).toBe(0);
    expect(await mark(shard)).toEqual([]);
  });

  it("the budget is two whole numbers or false: createEmberWorker refuses the rest, and names the option", () => {
    expect(indexBuildBudgetOf({})).toEqual(INDEX_BUILD_BUDGET);
    expect(indexBuildBudgetOf({ indexBuildBudget: false })).toBeUndefined();
    expect(indexBuildBudgetOf({ indexBuildBudget: { rows: 0, bytes: 5 } })).toEqual({ rows: 0, bytes: 5 });
    const bytes = 1_000;
    for (const bad of [{ rows: Infinity, bytes }, { rows: 2000.5, bytes }, { rows: -1, bytes }, { rows: NaN, bytes }, { rows: 1e18, bytes }, { rows: "5", bytes }, { rows: 5n, bytes }, { rows: 2_000 }, { bytes }, { rows: 5, bytes: Infinity }, {}, 2_000, true, null]) {
      expect(() => createEmberWorker({ ...input, indexBuildBudget: bad as never }), String(bad)).toThrow(/createEmberWorker: indexBuildBudget must be false or \{ rows, bytes \}, both whole numbers from 0 \(got /);
    }
    expect(() => indexBuildBudgetOf({ indexBuildBudget: { rows: 2000.5 } as never })).toThrow("(got { rows: 2000.5, bytes: undefined })");
  });

  it("a table over the budget costs the migration one row more than the budget, whatever its size", async ({ annotate }) => {
    const from = defineSchema({ tables: { t: defineTable({ a: v.string() }) } });
    const to = defineSchema({ tables: { t: defineTable({ a: v.string() }).index("by_a", ["a"]) } });
    const read: Record<string, number> = {};
    for (const budget of [undefined, INDEX_BUILD_BUDGET]) {
      read[budget ? "on" : "off"] = await runInDurableObject(shardStub(`idx503:look-${budget ? "on" : "off"}`), (_i, s) => {
        const d = new DoSqlDriver(s.storage);
        const e1 = createEngine({ schema: from, driver: d });
        e1.migrate();
        e1.runMutation(mutationGeneric((ctx: any) => { for (let i = 0; i < 6_000; i++) ctx.db.insert("t", { a: `a${i}` }); }) as never);
        const before = d.rowsRead;
        expect(createEngine({ schema: to, driver: d, ...(budget ? { indexBuildBudget: budget } : {}) }).migrate().staged).toHaveLength(1);
        return d.rowsRead - before;
      });
    }
    annotate(`rows read by the migration, 6,000 rows: ${JSON.stringify(read)}`);
    expect(read.on! - read.off!).toBeLessThanOrEqual(INDEX_BUILD_BUDGET.rows + 1);
  });
});
