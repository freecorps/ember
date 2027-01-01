// The four-range probe uses its own declaration so the single-shard app stays unchanged.
import { defineSchema, defineTable, mutationGeneric, v } from "@freecorps/ember-server";
import { rangeArguments } from "../../../packages/server/src/range-arguments.ts";

const schema = defineSchema({ tables: {
  orders: defineTable({ n: v.number() }),
  lines: defineTable({ order: v.id("orders") }, { idPrefix: "line" }).within("orders", "order"),
} });
const put = mutationGeneric({
  args: { target: v.optional(v.id("lines")), other: v.optional(v.id("lines")) },
  handler: () => null,
});
export const locate = rangeArguments(schema, "probe:put", put.args);
