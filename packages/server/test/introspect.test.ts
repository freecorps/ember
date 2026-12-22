// Schema introspection (#245): `schema.doc("t")`, `schema.id("t")`, `schema.tables.t.export()`, as Convex's answer
// (checked against `convex` 1.52.0), and what they are for: code that walks a schema to erase one tenant's rows. There a
// `?? []` over a missing accessor skips a table and still reports success, so the walker below runs on the engine.
import { describe, expect, test } from "vitest";
import type { GenericValidator } from "@freecorps/ember-values";
import { composeApp, defineApp, defineSchema, defineTable, v, withReplicas, type SchemaDefinition } from "../src/index.ts";
import { fresh } from "./fixtures.ts";

const kinds = (x: GenericValidator): unknown => (x.kind === "object" ? Object.fromEntries(Object.entries(x.fields).map(([k, f]) => [k, `${f.kind}${f.isOptional === "optional" ? "?" : ""}`])) : x.kind === "union" ? x.members.map(kinds) : x.kind);

describe("schema.doc() and schema.id()", () => {
  const schema = defineSchema({
    users: defineTable({ name: v.string(), age: v.optional(v.number()) }),
    events: defineTable(v.union(v.object({ kind: v.literal("a"), user: v.id("users") }), v.union(v.object({ kind: v.literal("b") }), v.object({ kind: v.literal("c"), n: v.number() })))),
  });

  test("an object table: its fields, then _id and _creationTime", () => {
    const doc = schema.doc("users");
    expect(Object.entries(kinds(doc) as object)).toEqual([["name", "string"], ["age", "float64?"], ["_id", "id"], ["_creationTime", "float64"]]);
    expect(doc.fields._id.tableName).toBe("users");
    expect(doc.validate({ _id: "users_01", _creationTime: 1, name: "Ada" })).toEqual({ ok: true });
    expect(doc.validate({ name: "Ada" })).toMatchObject({ ok: false });
  });

  test("a union table: every variant, nested unions kept as declared", () => {
    const doc = schema.doc("events");
    expect(kinds(doc)).toEqual([
      { kind: "literal", user: "id", _id: "id", _creationTime: "float64" },
      [{ kind: "literal", _id: "id", _creationTime: "float64" }, { kind: "literal", n: "float64", _id: "id", _creationTime: "float64" }],
    ]);
    expect(doc.members[0].fields._id.tableName).toBe("events");
    // The table's own validator is untouched.
    expect(kinds(schema.tables.events.validator)).toEqual([{ kind: "literal", user: "id" }, [{ kind: "literal" }, { kind: "literal", n: "float64" }]]);
  });

  test("what doc() accepts is what the engine returns", () => {
    const e = fresh({ schema });
    const user = e.insert("users", { name: "Ada" });
    const rows = [user, e.insert("events", { kind: "a", user }), e.insert("events", { kind: "c", n: 1 })];
    for (const id of rows) {
      const doc = e.run((db) => db.get(id as never)).value;
      expect(schema.doc(id === user ? "users" : "events").validate(doc)).toEqual({ ok: true });
    }
  });

  test("id(): the table's id; a table that is not in the schema is a named error, for both", () => {
    expect(schema.id("users")).toMatchObject({ kind: "id", tableName: "users", isOptional: "required" });
    expect(() => schema.id("user" as never)).toThrow('schema.id("user"): the table is not in this schema. Tables in this schema: users, events');
    expect(() => schema.doc("user" as never)).toThrow('schema.doc("user"): the table is not in this schema');
    expect(() => schema.doc("constructor" as never)).toThrow("is not in this schema");
  });

  test("an .e2ee() table: the stored document (fields in clear, _e2ee, _bi_*), what a query returns", () => {
    const sealed = (mode: "required" | "optional") =>
      defineSchema({ mail: defineTable({ folder: v.string(), subject: v.string() }).e2ee({ scope: "org", mode, fields: ["subject"], blindIndexes: { subject: { field: "subject" } } }) });
    expect(kinds(sealed("required").doc("mail"))).toEqual({ folder: "string", _e2ee: "object", _bi_subject: "string?", _id: "id", _creationTime: "float64" });
    expect(kinds(sealed("optional").doc("mail"))).toEqual({ folder: "string", subject: "string?", _e2ee: "object?", _bi_subject: "string?", _id: "id", _creationTime: "float64" });
  });

  test("a composed schema and one with replica tables answer for the app's tables", () => {
    const composed = composeApp({ schema, app: defineApp() }).schema as typeof schema;
    expect(kinds(composed.doc("users"))).toEqual(kinds(schema.doc("users")));
    const withAuth = withReplicas(schema, [{ name: "auth:member", source: "auth", idType: "string", fields: [{ name: "role", type: "string", optional: false }] }]);
    expect(kinds(withAuth.doc("users"))).toEqual(kinds(schema.doc("users")));
    expect(() => withAuth.doc("auth:member" as never)).toThrow("is not in this schema");
  });
});

describe("table.export()", () => {
  test("Convex's keys; `_creationTime` is not in an index's fields", () => {
    const t = defineTable({ org: v.id("orgs"), title: v.string().min(1), n: v.optional(v.int64()), vec: v.array(v.number()) })
      .index("by_org", ["org"])
      .index("by_org_title", ["org", "title"])
      .searchIndex("search", { searchField: "title", filterFields: ["org"] })
      .vectorIndex("near", { vectorField: "vec", dimensions: 64 });
    expect(t.export()).toEqual({
      indexes: [
        { indexDescriptor: "by_org", fields: ["org"] },
        { indexDescriptor: "by_org_title", fields: ["org", "title"] },
      ],
      searchIndexes: [{ indexDescriptor: "search", searchField: "title", filterFields: ["org"] }],
      vectorIndexes: [{ indexDescriptor: "near", vectorField: "vec", dimensions: 64, filterFields: [] }],
      stagedDbIndexes: [],
      stagedSearchIndexes: [],
      stagedVectorIndexes: [],
      documentType: {
        type: "object",
        value: {
          org: { fieldType: { type: "id", tableName: "orgs" }, optional: false },
          title: { fieldType: { type: "string" }, optional: false },
          n: { fieldType: { type: "bigint" }, optional: true },
          vec: { fieldType: { type: "array", value: { type: "number" } }, optional: false },
        },
      },
      stagedDocumentType: undefined,
      sparseIndexes: [],
      otherIndexes: [],
    });
    expect(t[" indexes"]()).toEqual(t.export().indexes);
  });

  test("documentType of the other kinds, in Convex's encoding", () => {
    const type = (x: GenericValidator) => (defineTable({ x }).export().documentType as unknown as { value: { x: { fieldType: unknown } } }).value.x.fieldType;
    expect(type(v.literal(5n))).toEqual({ type: "literal", value: { $integer: "BQAAAAAAAAA=" } });
    expect(type(v.literal(-1n))).toEqual({ type: "literal", value: { $integer: "//////////8=" } });
    expect(type(v.record(v.boolean()))).toEqual({ type: "record", keys: { type: "string" }, values: { fieldType: { type: "boolean" }, optional: false } });
    expect(type(v.nullable(v.file()))).toEqual({ type: "union", value: [{ type: "file" }, { type: "null" }] });
    expect(defineTable(v.union(v.object({ a: v.literal(1) }), v.object({ b: v.null() }))).export().documentType).toEqual({
      type: "union",
      value: [
        { type: "object", value: { a: { fieldType: { type: "literal", value: 1 }, optional: false } } },
        { type: "object", value: { b: { fieldType: { type: "null" }, optional: false } } },
      ],
    });
  });

  test("what Convex has no word for is listed apart, never dropped nor passed off as a full index", () => {
    const t = defineTable({ org: v.string(), key: v.optional(v.string()), n: v.number() })
      .index("by_org_key", ["org", "key"], { sparse: true })
      .aggregate("total", { by: ["org"], sum: ["n"] });
    expect(t.export()).toMatchObject({
      indexes: [],
      sparseIndexes: [{ indexDescriptor: "by_org_key", fields: ["org", "key"] }],
      otherIndexes: [{ indexDescriptor: "total", config: { by: ["org"], sum: ["n"] } }],
    });
  });

  test("a copy: changing it does not change the table", () => {
    const t = defineTable({ a: v.string() }).index("by_a", ["a"]);
    t.export().indexes[0]!.fields.push("b");
    t.export().indexes.pop();
    expect(t.export().indexes).toEqual([{ indexDescriptor: "by_a", fields: ["a"] }]);
  });
});

/**
 * Erases one tenant's rows as a Convex app does, from the schema alone: the dotted paths where a document may name the
 * tenant, an index led by one of them when there is one, else a scan. Written with the `?? []` such code has.
 */
function eraseTenant(schema: SchemaDefinition<any, any>, e: ReturnType<typeof fresh>, tenant: string): Record<string, number> {
  type Any = { kind?: string; tableName?: string; fields?: Record<string, Any>; members?: Any[]; element?: Any; value?: Any };
  const holdsTenant = (x: Any): boolean =>
    (x.kind === "id" && x.tableName === "tenants") || Object.values(x.fields ?? {}).some(holdsTenant) || (x.members ?? []).some(holdsTenant) || (x.element ? holdsTenant(x.element) : false) || (x.kind === "record" && !!x.value && holdsTenant(x.value));
  const names = (x: unknown): boolean => x === tenant || (typeof x === "object" && x !== null && Object.values(x).some(names));
  const erased: Record<string, number> = {};
  for (const name of Object.keys(schema.tables)) {
    if (name === "tenants" || !holdsTenant(schema.doc(name) as Any)) continue;
    // Only an index over every row may stand for a scan, and only where every document has the tenant at its lead.
    const doc = schema.doc(name) as Any;
    const lead = (f: string) => (doc.members ?? [doc]).every((m) => m.fields?.[f]?.kind === "id" && m.fields[f].tableName === "tenants" && (m.fields[f] as GenericValidator).isOptional === "required");
    const index = (schema.tables[name].export().indexes as Array<{ indexDescriptor: string; fields: string[] }>).find((i) => lead(i.fields[0]!));
    erased[name] = e.tx((db) => {
      const rows = index
        ? db.query(name).withIndex(index.indexDescriptor as never, (q: any) => q.eq(index.fields[0], tenant)).collect()
        : db.query(name).collect().filter(names);
      for (const r of rows) db.delete((r as any)._id);
      return rows.length;
    }).value;
  }
  return erased;
}

describe("a walker that erases one tenant's rows", () => {
  const tenant = v.id("tenants");
  const schema = defineSchema({
    tenants: defineTable({ name: v.string() }),
    // Object tables: the field at the top, optional, nullable, and refined.
    notes: defineTable({ tenant, body: v.string() }).index("by_tenant", ["tenant"]),
    drafts: defineTable({ tenant: v.optional(tenant), body: v.string() }),
    invites: defineTable({ from: v.nullable(tenant) }),
    // Its only index led by the tenant is sparse: it leaves out the rows without `key`.
    keys: defineTable({ tenant, key: v.optional(v.string()) }).index("by_tenant_key", ["tenant", "key"], { sparse: true }),
    // Union tables: in every variant, in one variant only, and in a nested union.
    events: defineTable(v.union(v.object({ kind: v.literal("a"), tenant }), v.object({ kind: v.literal("b"), tenant, n: v.number() }))).index("by_tenant", ["tenant"]),
    links: defineTable(v.union(v.object({ kind: v.literal("tenant"), target: tenant }), v.union(v.object({ kind: v.literal("url"), url: v.string() }), v.object({ kind: v.literal("both"), of: v.optional(tenant) })))),
    // Nested: an object, a refined array, a record and a union inside an optional one.
    audits: defineTable({ scope: v.optional(v.object({ who: v.union(v.object({ tenant }), v.null()) })) }),
    shares: defineTable({ with: v.array(tenant).min(1).max(9) }),
    grants: defineTable({ by: v.record(v.object({ tenant: v.optional(tenant).describe("who") })) }),
    // Names no tenant.
    settings: defineTable({ key: v.string() }),
  });

  test("every table that names the tenant is visited, every row of it goes, and nobody else's", () => {
    const e = fresh({ schema });
    const [a, b] = ["A", "B"].map((name) => e.insert("tenants", { name })) as [string, string];
    for (const t of [a, b]) {
      e.insert("notes", { tenant: t, body: "x" });
      e.insert("drafts", { tenant: t, body: "x" });
      e.insert("invites", { from: t });
      e.insert("keys", { tenant: t });
      e.insert("keys", { tenant: t, key: "k" });
      e.insert("events", { kind: "a", tenant: t });
      e.insert("events", { kind: "b", tenant: t, n: 1 });
      e.insert("links", { kind: "tenant", target: t });
      e.insert("links", { kind: "both", of: t });
      e.insert("audits", { scope: { who: { tenant: t } } });
      e.insert("shares", { with: [t] });
      e.insert("grants", { by: { x: { tenant: t } } });
    }
    e.insert("drafts", { body: "nobody's" });
    e.insert("invites", { from: null });
    e.insert("links", { kind: "url", url: "u" });
    e.insert("audits", { scope: { who: null } });
    e.insert("settings", { key: "k" });
    const rows = () => Object.keys(schema.tables).flatMap((t) => e.run((db) => db.query(t).collect()).value as Array<Record<string, unknown>>);
    const before = rows();

    expect(eraseTenant(schema, e, a)).toEqual({ notes: 1, drafts: 1, invites: 1, keys: 2, events: 2, links: 2, audits: 1, shares: 1, grants: 1 });
    const after = rows();
    expect(JSON.stringify(after.filter((r) => r._id !== a))).not.toContain(a);
    expect(after).toEqual(before.filter((r) => r._id === a || !JSON.stringify(r).includes(a)));
  });
});
