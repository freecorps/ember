// A group of mutations closes once those that ran have read and written 8 MiB together (docs/design/partial-writes.md §6,
// #493): the rest run in the next group, in order, and none fails because of it. That each group is kept when a later one is
// killed: turn-guard.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineApp, defineSchema, defineTable, mutation, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type MutationOutcome, type Shard } from "../src/index.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

const MiB = 1024 * 1024;
type Db = { insert(t: string, d: Record<string, unknown>): string; query(t: string): { first(): unknown } };
const db = (ctx: unknown) => (ctx as { db: Db }).db;
const functions = {
  g: {
    /** Writes `mib` MiB. */
    write: mutation({
      args: { n: v.number(), mib: v.number(), fail: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        db(ctx).insert("docs", { n: a.n, body: "x".repeat(a.mib * MiB) });
        if (a.fail) throw new Error("rolled back");
        return a.n;
      },
    }),
    /** Reads the first document `times` times. */
    read: mutation({
      args: { n: v.number(), times: v.number() },
      handler: (ctx, a) => {
        for (let i = 0; i < a.times; i++) db(ctx).query("docs").first();
        db(ctx).insert("seen", { n: a.n });
      },
    }),
  },
};
beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  createEmberWorker({ ...base, app: defineApp({}), schema: defineSchema({ tables: { docs: defineTable({ n: v.number(), body: v.string() }), seen: defineTable({ n: v.number() }) } }), functions });
});
afterAll(() => setEmberConfig(config));

type Call = { fn: string; args: Record<string, unknown>; dedupKey?: string };
let shards = 0;
/** The calls, all waiting for the same group commit, on a new shard: their outcomes, and what each commit wrote. */
async function together(calls: Call[], first?: (i: Shard, shard: string) => unknown) {
  const shard = `big:${++shards}`;
  await shardStub(shard).warm(shard);
  return runInDurableObject(shardStub(shard), async (i: Shard, s) => {
    await first?.(i, shard);
    const all = (q: string) => s.storage.sql.exec(q).toArray();
    const from = Number(all("SELECT coalesce(max(version), 0) AS v FROM _ember_changes")[0]!.v);
    const done: number[] = [];
    const out: MutationOutcome[] = await Promise.all(calls.map((c, k) => i.mutation(shard, c.fn, c.args, null, true, c.dedupKey ? { dedupKey: c.dedupKey } : {}).finally(() => done.push(k))));
    const { stats, version } = await i.inspect();
    return { out, done, sizes: stats.batchSizes.slice(first ? 1 : 0), commits: version - from, docs: all("SELECT n FROM docs ORDER BY _rowid").map((r) => r.n), seen: all("SELECT n FROM seen ORDER BY _rowid").map((r) => r.n) };
  });
}
const writes = (n: number, mib = 1): Call[] => Array.from({ length: n }, (_, k) => ({ fn: "g:write", args: { n: k, mib } }));
const upTo = (n: number) => Array.from({ length: n }, (_, k) => k);
const one = (i: Shard, shard: string) => i.mutation(shard, "g:write", { n: -1, mib: 1 }, null, true);

describe("a group of mutations", () => {
  it("closes at 8 MiB written, and the rest run in the next ones, in order", async () => {
    const r = await together(writes(20));
    expect(r.out.map((o) => (o.ok ? o.value : o.error))).toEqual(upTo(20));
    expect(r).toMatchObject({ sizes: [8, 8, 4], commits: 3, docs: upTo(20), done: upTo(20) });
    expect(r.out.map((o) => (o as { version: number }).version)).toEqual([...Array(8).fill(1), ...Array(8).fill(2), ...Array(4).fill(3)]);
  });

  it("counts what they read too", async () => {
    const r = await together(upTo(6).map((n) => ({ fn: "g:read", args: { n, times: 4 } })), one);
    expect(r).toMatchObject({ sizes: [2, 2, 2], commits: 3, seen: upTo(6) });
  });

  it("small ones still share one", async () => {
    expect(await together(upTo(60).map((n) => ({ fn: "g:read", args: { n, times: 0 } })))).toMatchObject({ sizes: [60], commits: 1 });
  });

  it("one that fails is undone alone, and fails nothing it did not run with", async () => {
    const calls = writes(12);
    calls[2]!.args.fail = true;
    const r = await together(calls);
    expect(r.out.map((o) => o.ok)).toEqual(upTo(12).map((n) => n !== 2));
    expect(r).toMatchObject({ sizes: [8, 4], docs: upTo(12).filter((n) => n !== 2) });
  });

  it("the same mutation sent twice runs once, in whichever group", async () => {
    const calls = writes(10).map((c, k) => ({ ...c, dedupKey: `k${k}` }));
    const r = await together([calls[9]!, ...calls.slice(0, 9), calls[8]!, calls[9]!, calls[0]!]);
    expect(r.out.map((o) => (o as { value: unknown }).value)).toEqual([9, ...upTo(9), 8, 9, 0]);
    expect(r.docs).toEqual([9, ...upTo(9)]);
    expect(r.sizes).toEqual([8, 2]);
  });

  it("a commit that fails is told only to the mutations in it", async () => {
    const r = await together(writes(10), (i) => {
      const inst = i as unknown as { recordCommit(...a: unknown[]): number };
      const real = inst.recordCommit;
      inst.recordCommit = () => {
        inst.recordCommit = real;
        throw new Error("the disk is gone");
      };
    });
    expect(r.out.map((o) => o.ok)).toEqual([...Array(8).fill(false), true, true]);
    expect(r.docs).toEqual([8, 9]);
  });
});

it("a group of scheduled mutations closes at 8 MiB too: the rest stay due and run in the same alarm", async () => {
  const shard = "big:jobs";
  await shardStub(shard).warm(shard);
  const r = await runInDurableObject(shardStub(shard), async (i: Shard, s) => {
    await one(i, shard);
    for (const n of upTo(5)) await i.enqueueJob(shard, { fn: "g:read", args: { n, times: 4 }, runAt: Date.now() + 3_600_000 });
    s.storage.sql.exec("UPDATE _jobs SET run_at = 1");
    const from = (await i.inspect()).version;
    await i.alarm();
    return { commits: (await i.inspect()).version - from, seen: s.storage.sql.exec("SELECT n FROM seen ORDER BY _rowid").toArray().map((x) => x.n), jobs: s.storage.sql.exec("SELECT state, attempts, count(*) AS n FROM _jobs GROUP BY 1, 2").toArray() };
  });
  expect(r).toEqual({ commits: 3, seen: upTo(5), jobs: [{ state: "success", attempts: 1, n: 5 }] });
});
