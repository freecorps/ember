// `DataModelFromSchema` gives what it did when it was a conditional type (#725). Checked by `tsc -b`.
import { defineSchema, defineTable, v, type DataModelFromSchema, type SchemaDefinition, type TableDefinition } from "../src/index.ts";
import type { BlindIndexPathsOf, DocWithE2ee, FieldPathsOf, SystemIndexes } from "../src/schema.ts";
import type { Expand } from "@freecorps/ember-values";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

/** As it was, but for `blobs`, checked by itself below. */
type Before<SD> =
  SD extends SchemaDefinition<infer T, any>
    ? { [Name in keyof T & string]: T[Name] extends TableDefinition<infer V, infer I, infer E> ? { document: DocWithE2ee<Name, V, E>; fieldPaths: FieldPathsOf<V> | "_id" | BlindIndexPathsOf<E>; indexes: Expand<I & SystemIndexes>; ext: E } : never }
    : never;

const schema = defineSchema({
  users: defineTable({ name: v.string(), age: v.optional(v.number()), boss: v.optional(v.id("users")) }).index("by_name", ["name"]).index("by_age", ["age", "name"]),
  events: defineTable(v.union(v.object({ kind: v.literal("a"), by: v.id("users") }), v.object({ kind: v.literal("b"), n: v.number() }))).index("by_kind", ["kind"]),
  pages: defineTable({ html: v.blob() }),
  secrets: defineTable({ orgId: v.string(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["body"], blindIndexes: { body: { field: "body" } } }),
});
type DM = DataModelFromSchema<typeof schema>;
type Was = Before<typeof schema>;

assert<Equal<keyof DM, "users" | "events" | "pages" | "secrets">>();
type Part = "document" | "fieldPaths" | "indexes" | "ext";
type Same<T extends keyof DM & keyof Was> = { [P in Part]: Equal<DM[T][P], Was[T][P]> }[Part];
assert<Same<"users">>();
assert<Same<"events">>();
assert<Same<"pages">>();
assert<Same<"secrets">>();
assert<Equal<DM["users"], Was["users"]>>();
assert<Equal<DM["pages"]["blobs"], true>>();
// @ts-expect-error a table without a v.blob() says nothing about them
type _NoBlobs = DM["users"]["blobs"];

// No tables, any table, and what is no schema: nothing of the last one can be read.
assert<Equal<DataModelFromSchema<SchemaDefinition<{}, {}>>, {}>>();
assert<Equal<DataModelFromSchema<SchemaDefinition>[string]["document"], Before<SchemaDefinition>[string]["document"]>>();
assert<Equal<DataModelFromSchema<{ users: string }>[string], never>>();
