// `DataModelFromSchema` gives what it did when it was a conditional type (#725). Checked by `tsc -b`.
import { defineSchema, defineTable, v, type DatabaseReader, type DataModelFromSchema, type GenericDataModel, type QueryBuilder, type QueryCtx, type SchemaDefinition, type TableDefinition } from "../src/index.ts";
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

// Code without a schema of its own: `any`, a schema of any tables, one passed as a type parameter, and no tables.
type Loose = DataModelFromSchema<any>;
type LooseWas = Before<any>;
assert<Equal<keyof Loose, keyof LooseWas>>();
assert<Equal<Loose[string]["document"], LooseWas[string]["document"]>>();
assert<Equal<Loose[string]["fieldPaths"], LooseWas[string]["fieldPaths"]>>();
assert<Equal<Loose[string]["indexes"], LooseWas[string]["indexes"]>>();
assert<Equal<Loose[string]["ext"], LooseWas[string]["ext"]>>();
type Base = DataModelFromSchema<SchemaDefinition>;
type BaseWas = Before<SchemaDefinition>;
assert<Equal<keyof Base, keyof BaseWas>>();
assert<Equal<Base[string]["document"], BaseWas[string]["document"]>>();
assert<Equal<Base[string]["fieldPaths"], BaseWas[string]["fieldPaths"]>>();
assert<Equal<Base[string]["indexes"], BaseWas[string]["indexes"]>>();
assert<Equal<Base[string]["ext"], BaseWas[string]["ext"]>>();
type OfAny = DataModelFromSchema<SchemaDefinition<any, any>>;
type OfAnyWas = Before<SchemaDefinition<any, any>>;
assert<Equal<keyof OfAny, keyof OfAnyWas>>();
assert<Equal<OfAny[string]["document"], OfAnyWas[string]["document"]>>();
assert<Equal<OfAny[string]["indexes"], OfAnyWas[string]["indexes"]>>();
/** A builder and a ctx over each of them, as a library writes them. */
type Usable<DM extends GenericDataModel> = [QueryBuilder<DM, "public">, QueryCtx<DM>, DatabaseReader<DM>];
type _Usable = [Usable<Loose>, Usable<Base>, Usable<OfAny>];
export const generic = <S extends SchemaDefinition>(ctx: QueryCtx<DataModelFromSchema<S>>): QueryCtx<DataModelFromSchema<S>>["db"] => ctx.db;
assert<Equal<DataModelFromSchema<SchemaDefinition<{}, {}>>, {}>>();

// What is not one schema differs from before (#725). No schema at all: nothing can be read, as nothing could of `never`.
assert<Equal<DataModelFromSchema<{ users: string }>, { [table: string]: never }>>();
// A union of schemas: the tables that all of them have, not a union of data models.
const other = defineSchema({ users: defineTable({ nick: v.string() }), logs: defineTable({ line: v.string() }) });
type Either = DataModelFromSchema<typeof schema | typeof other>;
assert<Equal<keyof Either, "users">>();
assert<Equal<keyof Before<typeof schema | typeof other>, "users">>();
