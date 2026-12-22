// Types of schema introspection (#245): what `schema.doc`, `schema.id` and `schema.tables.t.validator` are, and code
// written over Convex's `Validator<any, any, any>` that narrows on `.kind`. Checked by `tsc -b`.
import { defineSchema, defineTable, v, type DataModelFromSchema, type GenericId, type QueryBuilder } from "../src/index.ts";
import type { GenericValidator, Infer, Validator } from "@freecorps/ember-values";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({
  users: defineTable({ name: v.string(), tags: v.optional(v.array(v.string())) }).index("by_name", ["name"]),
  events: defineTable(v.union(v.object({ kind: v.literal("a"), by: v.id("users") }), v.object({ kind: v.literal("b"), n: v.number() }))),
});
type DM = DataModelFromSchema<typeof schema>;

const user = schema.doc("users");
const event = schema.doc("events");
assert<Equal<Infer<typeof user>, DM["users"]["document"]>>();
assert<Equal<Infer<typeof event>, DM["events"]["document"]>>();
assert<Equal<typeof user.fields._id.tableName, "users">>();
assert<Equal<typeof user.fields.tags.element.kind, "string">>();
assert<Equal<(typeof event.members)[1]["fields"]["n"]["kind"], "float64">>();
assert<Equal<(typeof event.members)[0]["fields"]["_id"]["tableName"], "events">>();
assert<Equal<typeof schema.tables.events.validator.kind, "union">>();
assert<Equal<(typeof schema.tables.events.validator.members)[0]["fields"]["by"]["tableName"], "users">>();
const userId = schema.id("users");
assert<Equal<Infer<typeof userId>, GenericId<"users">>>();
// @ts-expect-error a table that is not in the schema
void schema.doc("user");
// @ts-expect-error a table that is not in the schema
void schema.id("user");

// An `.e2ee()` table: the stored document's fields, by mode.
const sealed = <const M extends "required" | "optional">(mode: M) =>
  defineSchema({ tables: { mail: defineTable({ folder: v.string(), subject: v.string() }).e2ee({ scope: "org", mode, fields: ["subject"], blindIndexes: { subject: { field: "subject" } } }) } });
const required = sealed("required").doc("mail");
const optional = sealed("optional").doc("mail");
assert<Equal<keyof typeof required.fields, "folder" | "_e2ee" | "_bi_subject" | "_id" | "_creationTime">>();
assert<Equal<keyof typeof optional.fields, "folder" | "subject" | "_e2ee" | "_bi_subject" | "_id" | "_creationTime">>();
assert<Equal<typeof optional.fields.subject.isOptional, "optional">>();
assert<Equal<typeof required.fields._e2ee.fields.scope.kind, "string">>();

declare const query: QueryBuilder<DM, "public">;
export const list = query({ args: { by: schema.id("users") }, returns: v.array(schema.doc("users")), handler: (ctx) => ctx.db.query("users").collect() });

/** As a Convex app writes it. */
export function idsIn(x: Validator<any, any, any>): string[] {
  if (x.kind === "id") return [x.tableName];
  if (x.kind === "union") return x.members.flatMap((m) => idsIn(m));
  if (x.kind === "object") return Object.values(x.extend({ extra: v.string() }).fields).flatMap((f) => idsIn(f));
  if (x.kind === "array") return idsIn(x.element);
  if (x.kind === "record") return [...idsIn(x.key), ...idsIn(x.value)];
  // @ts-expect-error a scalar has no members
  return x.members;
}
export const all: string[] = Object.values(schema.tables).flatMap((t) => idsIn(t.validator));
export const generic = (x: GenericValidator) => idsIn(x);
