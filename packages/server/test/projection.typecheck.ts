// `defineProjection` (docs/design/projections.md): the tables that `map` reads, the value and the fields a list is ordered by
// are typed by the schema and by `value`. Checked by `tsc -b`.
import { defineProjection as untyped, defineSchema, defineTable, v, type DataModelFromSchema, type DefineProjection, type DirectoryReader, type ProjectionDefinition } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({
  tables: {
    orders: defineTable({ status: v.string(), amount: v.number() }).index("by_status", ["status"]).aggregate("total", { by: [], sum: ["amount"] }),
    notes: defineTable({ body: v.string() }),
  },
});
const defineProjection = untyped as unknown as DefineProjection<DataModelFromSchema<typeof schema>>;
const base = { from: ["orders"], shard: "org", version: 1 } as const;

export const summary = defineProjection("orgSummary", {
  ...base,
  value: v.object({ open: v.number(), first: v.nullable(v.string()), more: v.optional(v.string()), tags: v.array(v.string()) }),
  orderBy: ["open", "first"],
  map: ({ db }) => ({ open: db.query("orders").withIndex("by_status", (q) => q.eq("status", "open")).collect().length + (db.aggregate("orders", "total").get([])?.sum.amount ?? 0), first: null, tags: [] }),
});
type Parts = typeof summary extends ProjectionDefinition<infer N, infer V, infer O> ? [N, V, O] : never;
assert<Equal<Parts[0], "orgSummary">>();
assert<Equal<Parts[2], "open" | "first">>();
assert<Equal<Parts[1]["first"], string | null>>();

declare const directory: DirectoryReader<DataModelFromSchema<typeof schema>>;
const rows = directory.projection(summary);
type Row = NonNullable<Awaited<ReturnType<typeof rows.get>>["row"]>;
assert<Equal<Row["value"]["first"], string | null>>();
void rows.list({ orderBy: "first", order: "desc" });
// @ts-expect-error not one of its orderBy
void rows.list({ orderBy: "tags" });

defineProjection("a", {
  ...base,
  value: v.object({ n: v.number() }),
  // @ts-expect-error `from` does not name the table
  map: ({ db }) => ({ n: db.query("notes").collect().length }),
});
// @ts-expect-error no such table
defineProjection("b", { ...base, from: ["nope"], value: v.object({ n: v.number() }), map: () => ({ n: 1 }) });
// @ts-expect-error not the declared value
defineProjection("c", { ...base, value: v.object({ n: v.number() }), map: () => ({ n: "1" }) });
// @ts-expect-error a row without the field would be missing from the list
defineProjection("d", { ...base, value: v.object({ n: v.optional(v.number()) }), orderBy: ["n"], map: () => ({}) });
// @ts-expect-error an array has no order
defineProjection("e", { ...base, value: v.object({ n: v.array(v.number()) }), orderBy: ["n"], map: () => ({ n: [] }) });
// @ts-expect-error a Promise
defineProjection("f", { ...base, value: v.object({ n: v.number() }), map: async () => ({ n: 1 }) });
// @ts-expect-error no clock
defineProjection("g", { ...base, value: v.object({ n: v.number() }), map: (ctx) => ({ n: ctx.now }) });
