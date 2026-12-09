// Singleton guard (PLAN D16, #221), the `pull` scenario (#220 slice 2, docs/design/replicated-snapshots.md §14, C1):
// a target's pull reads R2 only. A check, a catch-up and a switch, on a warm shard, a cold one (evicted) and a warm one
// again, make no RPC to `global:main`, System or Auth: exactly NONE (singleton-allowlist.ts), with no new entry. It
// needs the replicated tables' test flag, so it is the `replicas` project's (vitest.config.ts), apart from
// singleton-guard.test.ts, which runs the build that ships. `global:main`'s own writes and publishing happen between
// the measured windows (they are `global:main`'s work, not a call to it).
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineSchema, defineShard, defineTable, mutation, query, v, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { HEAD_KEY, replicasTest, type Head, type Publisher } from "../src/replicated-publish.ts";
import { resetPullHeads, STALENESS_MS, type Puller } from "../src/replicated-pull.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { appWithoutScreens } from "./components-app.ts";
import { sleep } from "./helpers.ts";
import { ALLOWED, NONE, type Calls } from "./singleton-allowlist.ts";
import { config } from "./worker.ts";

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
type Db = { insert(t: string, d: Record<string, unknown>): string; query(t: string): { collect(): Array<Record<string, unknown>> } };
const cfg: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({ shards: { team: defineShard({ key: v.string() }) }, tables: { rates: defineTable({ base: v.string() }).replicated() } }),
  functions: {
    g: {
      put: mutation({ args: { base: v.string() }, handler: (ctx: MutationCtx, a: { base: string }) => (ctx.db as unknown as Db).insert("rates", a) }),
      rates: query({ handler: (ctx: QueryCtx) => (ctx.db as unknown as Db).query("rates").collect().length }),
    },
  },
};

const SETTLE_MS = 150;
async function singletonCalls(fn: () => Promise<unknown>): Promise<Calls> {
  await sleep(SETTLE_MS);
  const before = singletonTotals();
  await fn();
  await sleep(SETTLE_MS);
  const after = singletonTotals();
  return { counts: { global: after.counts.global - before.counts.global, system: after.counts.system - before.counts.system, auth: after.counts.auth - before.counts.auth }, calls: singletonCallsBetween(before, after) };
}

const stub = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const gm = () => stub("global:main");
let fake = Date.now() + 86_400_000;
/**
 * Drives global:main's publisher until it has published everything (its log is collected only up to a published head):
 * each turn awaited inside the object, a turn its alarm began joined (`turn()` is single-flight). Bounded by a count of
 * turns, never by time; a failure says the state it last saw.
 */
async function published(): Promise<Head> {
  let last: { publisher: boolean; nextAt?: number | null; lastError?: string | null; log?: number } | null = null;
  for (let n = 0; n < 10; n++) {
    last = await runInDurableObject(gm(), async (inst: Shard, st) => {
      const p = (inst as unknown as { publisher: Publisher | null }).publisher;
      if (!p) return { publisher: false };
      await p.turn();
      const hasLog = st.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_ember_bcast_log'").one().n === 1;
      const log = hasLog ? Number(st.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_log").one().n) : 0;
      return { publisher: true, nextAt: p.nextAt(), lastError: p.lastError, log };
    });
    if (last.publisher && last.log === 0 && last.lastError === null && (last.nextAt === null || last.nextAt! > Date.now() + 1_000)) {
      const o = await env.EMBER_REPLICAS.get(HEAD_KEY);
      if (o) return JSON.parse(await o.text()) as Head;
    }
  }
  throw new Error(`global:main never settled after 10 turns: ${JSON.stringify(last)}`);
}
const count = async (shard: string) => ((await stub(shard).query(shard, "g:rates", {}, null)) as unknown as { value: number }).value;
const stats = (shard: string) => runInDurableObject(stub(shard), (i: Shard) => ({ ...(i as unknown as { pullerMemo: Puller }).pullerMemo.stats }));

const knobs = { ...replicasTest };
beforeAll(async () => {
  createEmberWorker(cfg);
  replicasTest.debounceMs = 0;
  replicasTest.pullNow = () => fake;
  replicasTest.waitMs = 10_000;
  resetPullHeads();
  await evictDurableObject(gm()).catch(() => undefined);
  expect(await gm().mutation("global:main", "g:put", { base: "EUR" }, null)).toMatchObject({ ok: true });
  await published();
});
afterAll(() => {
  // Back to what the module set, not cleared: another file's defaults survive this one.
  for (const k of Object.keys(replicasTest)) delete replicasTest[k as keyof typeof replicasTest];
  Object.assign(replicasTest, knobs);
  resetPullHeads();
  setEmberConfig(config);
});

describe("singleton guard: the `pull` scenario (§14)", () => {
  it("a check, a catch-up and a switch: 0 on a warm, a cold and a warm-again shard of the target kind", async () => {
    const shard = `team:guard-pull-${Date.now()}`;
    // First contact: the catalog's registration with global:main (allowed, removedBy #218: it stays the catalog's RPC
    // in the pull layout, D-73, where it writes the catalog's row only), then the load.
    const first = await singletonCalls(() => count(shard));
    expect(first).toEqual(ALLOWED.firstRegistration.expect);
    let rows = 1;
    expect(await count(shard)).toBe(rows);
    /** One round: a catch-up (a write published), a switch (a new lineage), a check that finds nothing new. */
    const round = async (label: string) => {
      expect(await gm().mutation("global:main", "g:put", { base: label }, null)).toMatchObject({ ok: true });
      await published();
      fake += STALENESS_MS;
      expect(await singletonCalls(async () => expect(await count(shard)).toBe(++rows)), `${label}: catch-up`).toEqual(NONE);
      const s0 = await stats(shard);
      // A new lineage: the head deleted, global:main restarted (its boot check starts one), a write published.
      await env.EMBER_REPLICAS.delete(HEAD_KEY);
      await evictDurableObject(gm()).catch(() => undefined);
      expect(await gm().mutation("global:main", "g:put", { base: `${label}-new` }, null)).toMatchObject({ ok: true });
      await published();
      expect(((JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text()) as Head).tl[0])).toBeGreaterThan(0);
      fake += STALENESS_MS;
      expect(await singletonCalls(async () => expect(await count(shard)).toBe(++rows)), `${label}: switch`).toEqual(NONE);
      fake += STALENESS_MS;
      expect(await singletonCalls(async () => expect(await count(shard)).toBe(rows)), `${label}: check`).toEqual(NONE);
      const s1 = await stats(shard);
      expect(s1.switches).toBe(s0.switches + 1);
    };
    await round("warm");
    await evictDurableObject(stub(shard));
    await round("cold");
    await round("warm-again");
  });

  it("D-73: a pull target makes no replication-only RPC: neither the post-restore resync nor the buckets announcement", async () => {
    const shard = `team:guard-only-${Date.now()}`;
    expect(await count(shard)).toBeGreaterThan(0); // registered (the catalog's call) and holding a pull copy
    type Target = { replicatedAfterRestore(): void; announcePending(name: string): Promise<void>; getMeta(k: string): string | null; setMeta(k: string, v: string): void };
    const restored = () => runInDurableObject(stub(shard), (i: Shard) => (i as unknown as Target).replicatedAfterRestore());
    const announced = (pending: string) =>
      runInDurableObject(stub(shard), async (i: Shard) => {
        const t = i as unknown as Target;
        t.setMeta("bcast_pending", pending);
        await t.announcePending(shard);
        return t.getMeta("bcast_pending");
      });
    // Restored (its marks went back) and owing an announcement or a resync: no call, the owed request kept.
    expect(await singletonCalls(restored)).toEqual(NONE);
    for (const pending of ["announce", "resync"]) {
      let left: string | null = null;
      expect(await singletonCalls(async () => (left = await announced(pending)))).toEqual(NONE);
      expect(left).toBe(pending);
    }
    // The guard is observable: the same target mid-migration (`migrating`) without a pull copy asks push for a fresh
    // copy (one registerShard RPC to global:main), as a push target does.
    await runInDurableObject(stub(shard), (_i: Shard, st) => void st.storage.sql.exec("DELETE FROM _ember_replicas WHERE source = 'global:main#pull'"));
    replicasTest.layout = "migrating";
    try {
      const calls = await singletonCalls(restored);
      expect(calls.calls).toEqual(["global.registerShard"]);
    } finally {
      delete replicasTest.layout;
      await runInDurableObject(stub(shard), (i: Shard) => void (i as unknown as { deleteMeta(k: string): void }).deleteMeta("bcast_pending"));
    }
  });
});
