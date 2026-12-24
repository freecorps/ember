// The counters cron of a platform console as a projection (#249's fourth criterion, docs/migrate-from-convex.md "A cron that counts
// for every tenant"). First the cron as such an app has it: every few minutes it goes over all the tenants, counts in each, and writes
// a row of its own table. Then one `defineProjection` instead. A random history of the tenants' writes, and of time, has to leave
// both with the same numbers.
import {
  defineApp, defineProjection as untyped, defineSchema, defineShard, defineTable, dueArgs, internalAction, internalMutationGeneric as internalMutation, internalQueryGeneric as internalQuery, queryGeneric as query, unsafeRef, v,
  type ActionCtx, type DatabaseReader, type DatabaseWriter, type DataModelFromSchema, type DefineProjection,
} from "@freecorps/ember-server";
import { expect, test } from "vitest";
import { emberTest, type EmberTest } from "../src/index.ts";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    members: defineTable({ email: v.string(), role: v.union(v.literal("owner"), v.literal("staff")), active: v.boolean() }).index("by_active", ["active"]),
    orders: defineTable({ status: v.union(v.literal("open"), v.literal("done"), v.literal("canceled")), total: v.number() }).aggregate("byStatus", { by: ["status"], sum: ["total"] }),
    // What passes its date by itself: the due index writes it, so there is a change to project. `map` has no clock.
    invoices: defineTable({ status: v.union(v.literal("open"), v.literal("overdue"), v.literal("paid")), amount: v.number(), dueAt: v.number() })
      .index("by_due", ["status", "dueAt"])
      .due("dueAt", unsafeRef<"mutation">("invoices:overdue"), { where: { status: "open" } })
      .aggregate("byStatus", { by: ["status"], sum: ["amount"] }),
    files: defineTable({ bytes: v.number() }).aggregate("all", { by: [], sum: ["bytes"] }),
    // Only the cron's.
    orgStats: defineTable({ org: v.string(), stats: v.any(), at: v.number() }).index("by_org", ["org"]),
  },
});
type DM = DataModelFromSchema<typeof schema>;
type Reader = DatabaseReader<DM>;
type Writer = DatabaseWriter<DM>;

type Stats = { staff: number; openOrders: number; revenue: number; overdue: number; owed: number; bytes: number; lastOrderAt: number | null };

// ------------------------------------------------------------------ before: the cron

/** Reads every row of the tenant, compares dates with the clock. */
const count = internalQuery({
  shard: "org",
  args: { now: v.number() },
  handler: (ctx, { now }): Stats | null => {
    const db = ctx.db as unknown as Reader;
    const [members, orders, invoices, files] = [db.query("members").collect(), db.query("orders").collect(), db.query("invoices").collect(), db.query("files").collect()];
    if (!members.length && !orders.length && !invoices.length && !files.length) return null;
    const late = invoices.filter((i) => i.status !== "paid" && i.dueAt <= now);
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    return {
      staff: members.filter((m) => m.active).length,
      openOrders: orders.filter((o) => o.status === "open").length,
      revenue: sum(orders.filter((o) => o.status === "done").map((o) => o.total)),
      overdue: late.length,
      owed: sum(late.map((i) => i.amount)),
      bytes: sum(files.map((f) => f.bytes)),
      lastOrderAt: orders.length ? Math.max(...orders.map((o) => o._creationTime)) : null,
    };
  },
});
const save = internalMutation({
  args: { rows: v.array(v.object({ org: v.string(), stats: v.any() })), at: v.number() },
  handler: (ctx, { rows, at }) => {
    const db = ctx.db as unknown as Writer;
    for (const r of rows) {
      const old = db.query("orgStats").withIndex("by_org", (q) => q.eq("org", r.org)).first();
      if (old && r.stats === null) db.delete(old._id);
      else if (old) db.patch(old._id, { stats: r.stats, at });
      else if (r.stats !== null) db.insert("orgStats", { org: r.org, stats: r.stats, at });
    }
  },
});
const recount = internalAction({
  args: { now: v.number() },
  handler: async (ctx, { now }) => {
    const all = await ctx.shards.fanOut("org", unsafeRef<"query">("stats:count"), { now });
    const rows = all.map((r) => {
      if (!r.ok) throw new Error(`${r.shard}: ${r.error.message}`);
      return { org: r.shard, stats: r.value as Stats | null };
    });
    await ctx.runMutation(unsafeRef<"mutation">("stats:save"), { rows, at: now });
  },
});

// ------------------------------------------------------------------ after: one projection

const defineProjection = untyped as unknown as DefineProjection<DM>;
const orgStats = defineProjection("orgStats", {
  from: ["members", "orders", "invoices", "files"],
  shard: "org",
  version: 1,
  value: v.object({ staff: v.number(), openOrders: v.number(), revenue: v.number(), overdue: v.number(), owed: v.number(), bytes: v.number(), lastOrderAt: v.nullable(v.number()) }),
  orderBy: ["overdue", "owed"],
  to: "global:main",
  maxRows: 1_000,
  map: ({ db }) => {
    const orders = (status: "open" | "done") => db.aggregate("orders", "byStatus").get([status]);
    const late = db.aggregate("invoices", "byStatus").get(["overdue"]);
    return {
      staff: db.query("members").withIndex("by_active", (q) => q.eq("active", true)).collect().length,
      openOrders: orders("open")?.count ?? 0,
      revenue: orders("done")?.sum.total ?? 0,
      overdue: late?.count ?? 0,
      owed: late?.sum.amount ?? 0,
      bytes: db.aggregate("files", "all").get([])?.sum.bytes ?? 0,
      lastOrderAt: db.query("orders").order("desc").first()?._creationTime ?? null,
    };
  },
});
const overdue = internalMutation({
  args: dueArgs("invoices"),
  handler: (ctx, { ids }) => {
    for (const id of ids) (ctx.db as unknown as Writer).patch(id as never, { status: "overdue" } as never);
  },
});

type Board = { query(t: string): { withIndex(i: string): { order(o: "desc"): { collect(): Array<{ shard: string; owed: number }> } } } };
const modules = {
  stats: { count, save, recount },
  invoices: { overdue },
  console: {
    /** A page of the console that stays live. */
    board: query({ shard: "global", args: {}, handler: (ctx) => (ctx.db as unknown as Board).query("projection:orgStats").withIndex("by_owed").order("desc").collect().map((r) => [r.shard, r.owed]) }),
    all: internalAction({
      args: {},
      handler: async (ctx) => {
        const p = (ctx as unknown as ActionCtx<DM>).directory.projection(orgStats);
        const out: Array<{ shard: string; value: unknown }> = [];
        for (let cursor: string | null | undefined; cursor !== null; ) {
          const page: Awaited<ReturnType<typeof p.list>> = await p.list({ limit: 2, ...(cursor ? { cursor } : {}) });
          if (!page.complete || page.failing) throw new Error("not every tenant is in the list");
          out.push(...page.rows);
          cursor = page.cursor;
        }
        return out;
      },
    }),
  },
};

// ------------------------------------------------------------------ the same numbers

/** mulberry32. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
};

const action = (t: EmberTest, fn: string, args: unknown = {}) => (t as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(fn, args, "global:main");

/** What the console shows by the cron, right after it ran, and by the projection. */
async function both(t: EmberTest) {
  await action(t, "stats:recount", { now: t.now() });
  const cron = await t.run((ctx) => (ctx.db as unknown as Reader).query("orgStats").withIndex("by_org").collect().map((r) => ({ shard: r.org, value: r.stats as Stats })), { shard: "global:main" });
  const projection = ((await action(t, "console:all")) as Array<{ shard: string; value: Stats }>).map(({ shard, value }) => ({ shard, value }));
  return { cron, projection: projection.sort((a, b) => (a.shard < b.shard ? -1 : 1)) };
}

test.each([1, 2, 3, 4])("a random history of the tenants leaves the cron and the projection with the same rows (seed %i)", async (seed) => {
  using t = emberTest({ schema, modules, app: defineApp({ projections: [orgStats] }), now: T0 });
  const rnd = random(seed);
  const pick = <T,>(xs: readonly T[]): T | undefined => xs[Math.floor(rnd() * xs.length)];
  const seen = { overdue: 0, left: 0 };
  let before = new Set<string>();
  for (let i = 1; i <= 240; i++) {
    const now = t.now();
    await t.run((ctx) => {
      const db = ctx.db as unknown as Writer;
      const some = <T extends "members" | "orders" | "invoices" | "files">(table: T) => pick(db.query(table).collect());
      const n = 1 + Math.floor(rnd() * 500);
      const step = Math.floor(rnd() * 24);
      if (step < 3) db.insert("members", { email: `m${i}@example.com`, role: rnd() < 0.2 ? "owner" : "staff", active: rnd() < 0.8 });
      else if (step < 5) { const m = some("members"); if (m) db.patch(m._id, { active: !m.active }); }
      else if (step < 9) db.insert("orders", { status: "open", total: n });
      else if (step < 12) { const o = some("orders"); if (o) db.patch(o._id, { status: rnd() < 0.7 ? "done" : "canceled" }); }
      else if (step < 13) { const o = some("orders"); if (o) db.delete(o._id); }
      else if (step < 17) db.insert("invoices", { status: "open", amount: n, dueAt: now + Math.floor((rnd() * 6 - 1) * DAY) });
      else if (step < 19) { const x = some("invoices"); if (x) db.patch(x._id, { status: "paid" }); }
      else if (step < 21) db.insert("files", { bytes: n * 1_024 });
      else if (step < 22) { const f = some("files"); if (f) db.delete(f._id); }
      // A tenant that leaves: all of its rows go.
      else for (const table of ["members", "orders", "invoices", "files"] as const) for (const r of db.query(table).collect()) db.delete(r._id);
    }, { shard: `org:${pick(["a", "b", "c", "d", "e"])}` });
    if (rnd() < 0.3) await t.advance(Math.floor(rnd() * DAY));
    if (i % 12) continue;
    // Brings what is due at this moment, which the cron counts by the clock.
    await t.due.run();
    const { cron, projection } = await both(t);
    expect(projection).toEqual(cron);
    const board = (await t.query(unsafeRef<"query">("console:board"), {}, { shard: "global:main" })) as Array<[string, number]>;
    expect(new Map(board)).toEqual(new Map(cron.map((r) => [r.shard, r.value.owed])));
    expect(board.map(([, owed]) => owed)).toEqual(cron.map((r) => r.value.owed).sort((x, y) => y - x));
    seen.overdue += cron.filter((r) => r.value.overdue).length;
    const listed = new Set(cron.map((r) => r.shard));
    seen.left += [...before].filter((org) => !listed.has(org)).length;
    before = listed;
  }
  // The history had what the comparison is for.
  expect(seen.overdue).toBeGreaterThan(10);
  expect(seen.left).toBeGreaterThan(2);
});
