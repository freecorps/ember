// A replicated group of the cap's 20,000 rows reaches a new shard in the pull layout (#809), on workerd with Miniflare's
// R2: written on global:main through mutations, published, and loaded by the shard's first request in one applier call
// (more SQLite rows than any function's limits allow), with triggers that make it a commit of more changes than a JavaScript call takes
// arguments (about 120,000). The engine's side: packages/server/test/replica-limits.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { defineSchema, defineShard, defineTable, defineTriggers, defineTxnState, mutation, query, v, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { GROUP_MAX_ROWS, HEAD_KEY, replicasTest, type Head, type Publisher } from "../src/replicated-publish.ts";
import { resetPullHeads, type Puller } from "../src/replicated-pull.ts";
import { byHand, runAlarm } from "./alarms.ts";
import { appWithoutScreens } from "./components-app.ts";
import { config } from "./worker.ts";

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
type Db = { insert(table: string, doc: Record<string, unknown>): string; query(table: string): { collect(): unknown[] } };
const db = (ctx: QueryCtx | MutationCtx) => ctx.db as unknown as Db;
const BATCH = 5_000;
/** Rows that the triggers add for each price: one from a transaction state's flush, the others at once. */
const EXTRA = 6;
const skus = defineTxnState("skus", { create: () => [] as string[], flush: (ctx, all) => { for (const sku of all) db(ctx as unknown as MutationCtx).insert("notes", { sku }); } });
const cfg: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({
    shards: { team: defineShard({ key: v.string() }) },
    tables: { prices: defineTable({ sku: v.string(), region: v.string(), cents: v.number() }).index("by_sku", ["sku"]).index("by_region", ["region", "sku"]).index("by_cents", ["cents"]).replicated(), notes: defineTable({ sku: v.string() }) },
  }),
  // On the copies alone: the source has rows of its own to write in each mutation.
  triggers: defineTriggers({
    prices: (ctx: MutationCtx, c: { newDoc?: { sku: string } | null }) => {
      if (ctx.shard === "global:main" || !c.newDoc) return;
      for (let i = 1; i < EXTRA; i++) db(ctx).insert("notes", { sku: c.newDoc.sku });
      ctx.txn.get(skus).push(c.newDoc.sku);
    },
  } as never),
  functions: {
    p: {
      fill: mutation({
        args: { from: v.number(), n: v.number() },
        limits: { rowsWritten: 65_536 },
        handler: (ctx: MutationCtx, a: { from: number; n: number }) => {
          for (let i = a.from; i < a.from + a.n; i++) db(ctx).insert("prices", { sku: `sku-${i}`, region: `r${i % 7}`, cents: i });
        },
      }),
      count: query({ handler: (ctx: QueryCtx) => db(ctx).query("prices").collect().length, limits: { rowsRead: 524_288, documentsRead: 131_072 } }),
    },
  },
};
const gm = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const fill = (from: number, n: number) => gm().mutation("global:main", "p:fill", { from, n }, null);

beforeAll(() => {
  createEmberWorker(cfg);
  replicasTest.debounceMs = 0;
  replicasTest.waitMs = 60_000; // the first request waits for its check
  resetPullHeads();
});
afterAll(() => {
  for (const k of Object.keys(replicasTest)) delete replicasTest[k as keyof typeof replicasTest];
  resetPullHeads();
  setEmberConfig(config);
});

it("a new shard's first request loads a group at the cap; a commit past the cap is still refused at the source", async () => {
  // Its alarm waits until all are there: a turn between two fills makes a snapshot of the first and a delta of the rest.
  await byHand(gm(), async () => {
    for (let i = 0; i < GROUP_MAX_ROWS; i += BATCH) expect(await fill(i, BATCH)).toMatchObject({ ok: true });
  });
  expect(await fill(GROUP_MAX_ROWS, 1)).toMatchObject({ ok: false, error: { code: "LimitExceeded", data: { limit: "replicatedGroup", rows: GROUP_MAX_ROWS + 1 } } });
  await runAlarm(gm());
  await runInDurableObject(gm(), async (i: Shard) => void (await (i as unknown as { publisher: Publisher }).publisher.turn()));
  const head = JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text()) as Head;
  expect(Object.values(head.groups)[0]!.snap.rows).toBe(GROUP_MAX_ROWS);

  const t = "team:cap";
  const stub = env.SHARD.get(env.SHARD.idFromName(t));
  expect(await stub.query(t, "p:count", {}, null)).toMatchObject({ ok: true, value: GROUP_MAX_ROWS });
  expect(await runInDurableObject(stub, (i: Shard) => (i as unknown as { pullerMemo: Puller }).pullerMemo.stats)).toMatchObject({ switches: 1, failures: 0 });
  expect(await runInDurableObject(stub, (_i, state) => Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM "notes"`).one().n))).toBe(EXTRA * GROUP_MAX_ROWS);
}, 60_000);
