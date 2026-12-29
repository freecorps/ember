// `.retain()` (docs/design/cold-tier.md §7.2): `by` is a number field or `_creationTime`, and `where` holds values that its
// fields can have. Checked by `tsc -b`.
import { defineSchema, defineTable, v } from "../src/index.ts";

const orders = () =>
  defineTable({ status: v.union(v.literal("open"), v.literal("closed")), closedAt: v.optional(v.number()), note: v.string(), at: v.object({ paid: v.union(v.number(), v.null()) }) })
    .index("by_status_closed", ["status", "closedAt"])
    .index("by_paid", ["at.paid"]);

export const ok = defineSchema({
  tables: {
    orders: orders().retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }),
    nested: orders().retain({ hot: 1000, by: "at.paid", aggregates: "hot" }),
    events: defineTable({ body: v.string() }).retain({ hot: "2y", by: "_creationTime" }).index("by_body", ["body"]),
    variants: defineTable(v.union(v.object({ kind: v.literal("a"), at: v.number() }), v.object({ kind: v.literal("b") }))).retain({ hot: "1d", by: "_creationTime", where: { kind: "a" } }),
  },
});

// @ts-expect-error a string field is no time
orders().retain({ hot: "30d", by: "note" });
// @ts-expect-error an unknown field
orders().retain({ hot: "30d", by: "closed" });
// @ts-expect-error a value that the field cannot have
orders().retain({ hot: "30d", by: "closedAt", where: { status: "done" } });
// @ts-expect-error an unknown field in where
orders().retain({ hot: "30d", by: "closedAt", where: { state: "closed" } });
// @ts-expect-error not a time
orders().retain({ hot: "a month", by: "closedAt" });
// @ts-expect-error `by` says what `hot` counts from
orders().retain({ hot: "30d" });
