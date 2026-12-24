// Projections in the Node harness (docs/design/projections.md, #249): `ctx.directory.projection` over the shards' and the
// buckets' own code. Windows, limits and lost calls are the runtime's (packages/runtime/test/projections.test.ts).
import { action, componentBuilders, defineApp, defineComponent, defineProjection, defineSchema, defineTable, internalAction, v, type ActionCtx } from "@freecorps/ember-server";
import { describe, expect, test, vi } from "vitest";
import { emberTest, type EmberTest } from "../src/index.ts";

const schema = defineSchema({ tables: { orders: defineTable({ amount: v.number(), at: v.optional(v.int64()) }).aggregate("total", { by: [], sum: ["amount"] }) } });
let fail = false;
const totals = defineProjection("totals", {
  from: ["orders"],
  shard: "org",
  version: 1,
  value: v.object({ total: v.number(), last: v.nullable(v.int64()) }),
  orderBy: ["total", "last"],
  map: ({ db }) => {
    if (fail) throw new Error("map is broken");
    const rows = db.query("orders").collect() as unknown as Array<{ at?: bigint }>;
    return { total: (db as unknown as { aggregate(t: string, n: string): { get(g: unknown[]): { sum: { amount: number } } | null } }).aggregate("orders", "total").get([])?.sum.amount ?? 0, last: rows.at(-1)?.at ?? null };
  },
});
const read = {
  args: { op: v.string(), a: v.any() },
  handler: (ctx: unknown, { op, a }: { op: string; a: unknown }) => {
    const p = (ctx as ActionCtx).directory.projection(totals) as unknown as Record<string, (a: unknown) => Promise<unknown>>;
    return p[op]!(a);
  },
};
const none = defineSchema({ tables: {} });
const other = defineComponent({ name: "other", schema: none, functions: { lib: { read: componentBuilders<typeof none>().internalAction(read as never) } } });
const harness = () => emberTest({ schema, modules: { admin: { read: internalAction(read), open: action(read) } }, app: defineApp({ projections: [totals] }).use(other) });

type Db = { insert(t: string, d: unknown): string; delete(id: string): void };
const db = <R>(t: EmberTest, shard: string, fn: (db: Db) => R) => t.run((ctx) => fn((ctx as unknown as { db: Db }).db), { shard });
type Page = { rows: Array<{ shard: string; value: { total: number; last: bigint | null }; at: number }>; cursor: string | null; complete: boolean };
const ask = async <R = Page>(t: EmberTest, op: string, a: unknown, fn = "admin:read") => (await (t as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(fn, { op, a }, "global:main")) as R;
const list = async (t: EmberTest, o: object = {}) => (await ask(t, "list", o)).rows.map((r) => [r.shard, r.value.total]);

describe("ctx.directory.projection in emberTest", () => {
  test("has a row for each shard of its kind with something in its tables, of what is committed now, with the declared types", async () => {
    using t = harness();
    expect(await ask(t, "list", {})).toEqual({ rows: [], cursor: null, complete: true, failing: 0 });
    const id = await db(t, "org:a", (d) => (d.insert("orders", { amount: 5 }), d.insert("orders", { amount: 2, at: 9n })));
    await db(t, "org:b", (d) => d.insert("orders", { amount: 30 }));
    await db(t, "user:1", (d) => d.insert("orders", { amount: 1 }));
    expect(await list(t)).toEqual([["org:a", 7], ["org:b", 30]]);
    expect(await list(t, { orderBy: "total", order: "desc" })).toEqual([["org:b", 30], ["org:a", 7]]);
    expect(await list(t, { orderBy: "last" })).toEqual([["org:b", 30], ["org:a", 7]]);
    await db(t, "org:a", (d) => d.delete(id));
    expect(await ask(t, "get", "org:a")).toMatchObject({ row: { shard: "org:a", value: { total: 5, last: null } }, complete: true });
    expect(await ask(t, "getMany", ["org:b", "org:none"])).toMatchObject({ rows: [{ shard: "org:b" }], complete: true });
    // A tenant whose rows are all deleted has none.
    await db(t, "org:b", (d) => (d as unknown as { query(t: string): { collect(): Array<{ _id: string }> } }).query("orders").collect().forEach((r) => d.delete(r._id)));
    expect(await ask(t, "list", {})).toMatchObject({ rows: [{ shard: "org:a" }], complete: true, failing: 0 });
  });

  test("hold() keeps commits out of the rows until deliver()", async () => {
    using t = harness();
    await db(t, "org:a", (d) => d.insert("orders", { amount: 1 }));
    expect(await list(t)).toEqual([["org:a", 1]]);
    t.directory.hold();
    await db(t, "org:a", (d) => d.insert("orders", { amount: 1 }));
    expect(await list(t)).toEqual([["org:a", 1]]);
    await t.directory.deliver();
    expect(await list(t)).toEqual([["org:a", 2]]);
  });

  test("a map that throws: its error is printed, the row of before stays and is counted, and one that never was is missing", async () => {
    using t = harness();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await db(t, "org:a", (d) => d.insert("orders", { amount: 1 }));
    fail = true;
    try {
      expect(await ask(t, "list", {})).toEqual({ rows: [], cursor: null, complete: false, failing: 1 });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/projection totals: map failed in org:a/), expect.objectContaining({ message: "map is broken" }));
      fail = false;
      expect(await list(t)).toEqual([["org:a", 1]]);
      fail = true;
      await db(t, "org:a", (d) => d.insert("orders", { amount: 1 }));
      expect(await ask(t, "list", {})).toMatchObject({ rows: [{ shard: "org:a", value: { total: 1 } }], complete: true, failing: 1 });
      expect(await ask(t, "get", "org:a")).toMatchObject({ row: { value: { total: 1 } }, failing: true });
    } finally {
      fail = false;
    }
    expect(await ask(t, "list", {})).toMatchObject({ rows: [{ value: { total: 2 } }], failing: 0 });
  });

  test("a public action and a component's function have none, and failNext makes a read fail", async () => {
    using t = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(ask(t, "list", {}, "admin:open")).rejects.toMatchObject({ code: "DirectoryForbidden" });
    await expect(ask(t, "list", {}, "@other/lib:read")).rejects.toThrow(/not a projection of this app/);
    t.directory.failNext(1);
    await expect(ask(t, "get", "org:a")).rejects.toMatchObject({ code: "Unavailable" });
    expect(await ask(t, "get", "org:a")).toEqual({ row: null, complete: true, failing: false });
  });

  test("the app is refused when a projection does not fit its schema", () => {
    const bad = defineProjection("bad", { from: ["nope" as never], shard: "org", version: 1, value: v.object({ n: v.number() }), map: () => ({ n: 1 }) });
    expect(() => emberTest({ schema, modules: {}, app: defineApp({ projections: [bad] }) })).toThrow(/the schema has no table nope/);
  });
});
