// What a validator says about itself (#245): `kind`, `isOptional` and the parts of the composite ones, as Convex's
// answer (checked against `convex` 1.52.0). Code that walks a schema reads them with `?? []`, so a missing one is not an
// error there: it is a table silently skipped.
import { describe, expect, expectTypeOf, test } from "vitest";
import { v, validatorFromShape, type GenericId, type GenericValidator, type Validator, type VId, type VOptional, type VString } from "../src/index.ts";

/** Everything a walker can read, as data. */
const read = (x: GenericValidator): unknown => {
  const head = { kind: x.kind, isOptional: x.isOptional };
  switch (x.kind) {
    case "id":
      return { ...head, tableName: x.tableName };
    case "literal":
      return { ...head, value: x.value };
    case "array":
      return { ...head, element: read(x.element) };
    case "record":
      return { ...head, key: read(x.key), value: read(x.value) };
    case "object":
      return { ...head, fields: Object.fromEntries(Object.entries(x.fields).map(([k, f]) => [k, read(f)])) };
    case "union":
      return { ...head, members: x.members.map(read) };
    default:
      return head;
  }
};
const req = (kind: string, more: object = {}) => ({ kind, isOptional: "required", ...more });
const opt = (kind: string, more: object = {}) => ({ kind, isOptional: "optional", ...more });

const CASES: Array<[string, GenericValidator, unknown]> = [
  ["v.string()", v.string(), req("string")],
  ["v.number()", v.number(), req("float64")],
  ["v.float64()", v.float64(), req("float64")],
  ["v.int64()", v.int64(), req("int64")],
  ["v.boolean()", v.boolean(), req("boolean")],
  ["v.null()", v.null(), req("null")],
  ["v.bytes()", v.bytes(), req("bytes")],
  ["v.any()", v.any(), req("any")],
  ["v.unsafeAny()", v.unsafeAny(), req("any")],
  ["v.file() (Ember's own)", v.file(), req("file")],
  ["v.id()", v.id("users"), req("id", { tableName: "users" })],
  ["v.literal(string)", v.literal("a"), req("literal", { value: "a" })],
  ["v.literal(bigint)", v.literal(5n), req("literal", { value: 5n })],
  ["v.array()", v.array(v.id("users")), req("array", { element: req("id", { tableName: "users" }) })],
  ["v.record()", v.record(v.int64()), req("record", { key: req("string"), value: req("int64") })],
  ["v.object()", v.object({ a: v.string(), b: v.optional(v.number()) }), req("object", { fields: { a: req("string"), b: opt("float64") } })],
  ["v.union()", v.union(v.string(), v.id("t")), req("union", { members: [req("string"), req("id", { tableName: "t" })] })],
  ["v.nullable()", v.nullable(v.id("t")), req("union", { members: [req("id", { tableName: "t" }), req("null")] })],
  ["v.optional(scalar)", v.optional(v.string()), opt("string")],
  ["v.optional(id)", v.optional(v.id("t")), opt("id", { tableName: "t" })],
  ["v.optional(literal)", v.optional(v.literal(1)), opt("literal", { value: 1 })],
  ["v.optional(array)", v.optional(v.array(v.string())), opt("array", { element: req("string") })],
  ["v.optional(record)", v.optional(v.record(v.string())), opt("record", { key: req("string"), value: req("string") })],
  ["v.optional(object)", v.optional(v.object({ a: v.string() })), opt("object", { fields: { a: req("string") } })],
  ["v.optional(union)", v.optional(v.union(v.string(), v.null())), opt("union", { members: [req("string"), req("null")] })],
  ["v.optional(v.optional())", v.optional(v.optional(v.string())), opt("string")],
  ["x.optional()", v.id("t").optional(), opt("id", { tableName: "t" })],
  ["refined string", v.string().min(1).email(), req("string")],
  ["refined number", v.number().int().positive(), req("float64")],
  ["refined array", v.array(v.id("t")).min(1).max(3), req("array", { element: req("id", { tableName: "t" }) })],
  ["optional, then refined", v.optional(v.array(v.id("t"))).nonempty(), opt("array", { element: req("id", { tableName: "t" }) })],
  ["described union", v.union(v.string(), v.null()).describe("x"), req("union", { members: [req("string"), req("null")] })],
  ["described object", v.object({ a: v.id("t") }).describe("x"), req("object", { fields: { a: req("id", { tableName: "t" }) } })],
  [".default() (optional for callers)", v.array(v.string()).default([]), opt("array", { element: req("string") })],
  ["pick of an optional object", v.optional(v.object({ a: v.string(), b: v.number() })).pick("a"), opt("object", { fields: { a: req("string") } })],
  ["partial()", v.object({ a: v.string() }).partial(), req("object", { fields: { a: opt("string") } })],
  ["extend()", v.object({ a: v.string() }).extend({ b: v.id("t") }), req("object", { fields: { a: req("string"), b: req("id", { tableName: "t" }) } })],
  ["omit() after describe()", v.object({ a: v.string(), b: v.number() }).describe("x").omit("a"), req("object", { fields: { b: req("float64") } })],
  [
    "nested",
    v.object({ owner: v.optional(v.union(v.object({ ids: v.array(v.record(v.id("t"))) }), v.null())) }),
    req("object", { fields: { owner: opt("union", { members: [req("object", { fields: { ids: req("array", { element: req("record", { key: req("string"), value: req("id", { tableName: "t" }) }) }) } }), req("null")] }) } }),
  ],
];

describe("validator introspection", () => {
  test.each(CASES)("%s", (_name, validator, expected) => {
    expect(read(validator)).toEqual(expected);
    // Read back from a manifest's shape: the same answers.
    expect(read(validatorFromShape(JSON.parse(JSON.stringify(validator.shape)), validator.isOptional === "optional"))).toEqual(expected);
  });

  test("every kind of v.* is in the table", () => {
    const kinds = new Set(CASES.map(([, x]) => x.shape.kind));
    expect([...kinds].sort()).toEqual(["any", "array", "boolean", "bytes", "file", "id", "int64", "literal", "null", "number", "object", "record", "string", "union"]);
  });

  test("the parts are the validators given, refinements and descriptions included", () => {
    const item = v.string().min(3).describe("a tag");
    expect(v.array(item).element).toBe(item);
    expect(v.optional(v.array(item)).element).toBe(item);
    expect(v.record(item).value).toBe(item);
    expect(v.union(item, v.null()).members[0]).toBe(item);
    expect(v.object({ item }).fields.item).toBe(item);
    const back = validatorFromShape(v.object({ item: v.optional(item) }).shape);
    expect(back.kind === "object" && back.fields.item).toMatchObject({ description: "a tag", isOptional: "optional", shape: item.shape });
  });

  test("a validator and its parts are frozen: changing them could not change what is validated", () => {
    const fields = { a: v.string() };
    const o = v.object(fields);
    expect(() => Object.assign(o.fields, { b: v.number() })).toThrow();
    expect(() => (v.union(v.string(), v.null()).members as GenericValidator[]).push(v.number())).toThrow();
    // The caller's own map stays theirs.
    Object.assign(fields, { b: v.number() });
    expect(Object.keys(o.fields)).toEqual(["a"]);
  });

  test("types: `kind` narrows a `Validator<any, any, any>`, and v.optional keeps the parts", () => {
    const tables = (x: Validator<any, any, any>): string[] => {
      switch (x.kind) {
        case "id":
          return [x.tableName];
        case "array":
          return tables(x.element);
        case "record":
          return [...tables(x.key), ...tables(x.value)];
        case "object":
          return Object.values(x.fields).flatMap(tables);
        case "union":
          return x.members.flatMap(tables);
        default:
          return [];
      }
    };
    const doc = v.object({ a: v.optional(v.array(v.union(v.id("x"), v.record(v.id("y"))))) });
    expect(tables(doc)).toEqual(["x", "y"]);

    expectTypeOf(doc.fields.a.kind).toEqualTypeOf<"array">();
    expectTypeOf(doc.fields.a.isOptional).toEqualTypeOf<"optional">();
    expectTypeOf(doc.fields.a.element.members[0].tableName).toEqualTypeOf<"x">();
    expectTypeOf(v.nullable(v.string()).members[0]).toEqualTypeOf<VString>();
    expectTypeOf(v.literal("a").value).toEqualTypeOf<"a">();
    expectTypeOf<VOptional<VId<GenericId<"t">>>>().toEqualTypeOf<VId<GenericId<"t">, "optional">>();
  });

  test("v.record(keys, values), as Convex's, from untyped code: refused, never the keys' validator taken as the values'", () => {
    const record = v.record as unknown as (...args: unknown[]) => unknown;
    expect(() => record(v.id("users"), v.number())).toThrow("write v.record(values)");
    expect(() => record(v.string(), v.number())).toThrow("write v.record(values)");
    // @ts-expect-error one argument: the values'
    expect(() => v.record(v.string(), v.number())).toThrow();
  });
});
