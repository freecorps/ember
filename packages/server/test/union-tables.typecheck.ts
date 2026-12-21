// Types of union tables (#245, docs/design/union-tables.md "Types"): `Doc<"t">` is the union of the variants (with
// the system fields), narrowed by a discriminator as in Convex; writes take one variant, a mixed document is a type
// error; indexes take the fields of every variant. Checked by `tsc -b`.
import { defineSchema, defineTable, v, type DataModelFromSchema, type GenericId, type MutationBuilder, type QueryBuilder } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({
  tables: {
    events: defineTable(
      v.union(
        v.object({ kind: v.literal("click"), page: v.string(), x: v.number() }),
        v.object({ kind: v.literal("view"), page: v.string(), durationMs: v.number(), referrer: v.optional(v.string()) }),
      ),
    )
      .index("by_page", ["page"])
      .index("by_x", ["x"], { sparse: true }),
  },
});
type DM = DataModelFromSchema<typeof schema>;
type Event = DM["events"]["document"];

assert<
  Equal<
    Event,
    | { _id: GenericId<"events">; _creationTime: number; kind: "click"; page: string; x: number }
    | { _id: GenericId<"events">; _creationTime: number; kind: "view"; page: string; durationMs: number; referrer?: string }
  >
>();
assert<Equal<DM["events"]["fieldPaths"], "kind" | "page" | "x" | "durationMs" | "referrer" | "_creationTime" | "_id">>();

declare const query: QueryBuilder<DM, "public">;
declare const mutation: MutationBuilder<DM, "public">;
declare const id: GenericId<"events">;

export const read = query({
  handler: (ctx) => {
    const e = ctx.db.get(id);
    if (!e) return null;
    // Narrowed by the discriminator.
    if (e.kind === "click") {
      assert<Equal<typeof e.x, number>>();
      // @ts-expect-error a view's field, not a click's
      void e.durationMs;
      return e.x;
    }
    assert<Equal<typeof e.durationMs, number>>();
    return e.page;
  },
});

export const write = mutation({
  handler: (ctx) => {
    ctx.db.insert("events", { kind: "click", page: "/", x: 1 });
    ctx.db.insert("events", { kind: "view", page: "/", durationMs: 2 });
    // @ts-expect-error a click with a view's field and without its own
    ctx.db.insert("events", { kind: "click", page: "/", durationMs: 2 });
    ctx.db.replace(id, { kind: "view", page: "/", durationMs: 2 });
    ctx.db.patch(id, { page: "/b" });
  },
});

// Only an object or a union of objects is a table (each refused at runtime too, schema.ts `defineTable`): types only,
// never called.
export function onlyObjectTables() {
  // @ts-expect-error not an object
  defineTable(v.string());
  // @ts-expect-error not an object
  defineTable(v.array(v.string()));
  // @ts-expect-error a record has no fields to store
  defineTable(v.record(v.string()));
  // @ts-expect-error a union member that is not an object
  defineTable(v.union(v.object({ a: v.string() }), v.string()));
  // @ts-expect-error a union with null
  defineTable(v.union(v.object({ a: v.string() }), v.null()));
  // @ts-expect-error a union table is required
  defineTable(v.optional(v.union(v.object({ a: v.string() }), v.object({ b: v.string() }))));
  defineTable(v.object({ a: v.string() }));
  defineTable(v.union(v.object({ a: v.string() }), v.object({ b: v.string() })));
}
