// `v.blob()` (docs/design/blob-fields.md §2): the content where something is sent, the reference where something is stored or answered.
import { describe, expect, expectTypeOf, test } from "vitest";
import { isBlobRef, toJsonSchema, v, validate, validatorFromShape, type BlobContent, type BlobRef, type HasBlob, type Infer, type MapBlobRefs, type WithBlobContent } from "../src/index.ts";

const REF = { id: "b_1", size: 3 };

describe("v.blob()", () => {
  test("is content, unless a reference is asked for", () => {
    const s = v.blob().shape;
    for (const ok of ["", "text", new Uint8Array(3)]) {
      expect(validate(s, ok).ok).toBe(true);
      expect(validate(s, ok, { blobs: "reference" }).ok).toBe(false);
    }
    expect(validate(s, REF)).toMatchObject({ ok: false, message: expect.stringContaining("the content of a blob (a string or bytes)") });
    expect(validate(s, REF, { blobs: "reference" }).ok).toBe(true);
    for (const bad of [null, 1, ["a"], {}]) expect([validate(s, bad).ok, validate(s, bad, { blobs: "reference" }).ok]).toEqual([false, false]);
  });

  test("a reference is an id and a size, and nothing else", () => {
    for (const bad of [{ id: "b" }, { size: 1 }, { id: 1, size: 1 }, { ...REF, size: -1 }, { ...REF, size: 1.5 }, { ...REF, size: NaN }, { ...REF, url: "x" }, [REF], "b_1", null]) expect(isBlobRef(bad)).toBe(false);
    expect([isBlobRef(REF), isBlobRef({ id: "b", size: 0 })]).toEqual([true, true]);
  });

  test("the choice reaches every part of a type, and names the place", () => {
    const s = v.object({ list: v.array(v.object({ data: v.blob() })), by: v.record(v.blob()), maybe: v.optional(v.union(v.null(), v.blob())) }).shape;
    const of = (x: unknown) => ({ list: [{ data: x }], by: { a: x }, maybe: x });
    expect([validate(s, of("a")).ok, validate(s, of(REF), { blobs: "reference" }).ok]).toEqual([true, true]);
    expect(validate(s, { ...of("a"), maybe: null }).ok).toBe(true);
    expect(validate(s, { ...of("a"), list: [{ data: REF }] })).toMatchObject({ ok: false, path: expect.stringMatching(/list.*0.*data/) });
    expect(validate(s, { ...of(REF), by: { a: "a" } }, { blobs: "reference" })).toMatchObject({ ok: false, path: expect.stringMatching(/by.*a/) });
    // The rule for a value that a union refuses says which one it is, too.
    expect([validate(s, { ...of("a"), maybe: REF }).ok, validate(s, { ...of(REF), maybe: "a" }, { blobs: "reference" }).ok]).toEqual([false, false]);
  });

  test("stands in a union beside null alone, also through another union", () => {
    expect(() => v.union(v.blob(), v.null())).not.toThrow();
    expect(() => v.nullable(v.blob())).not.toThrow();
    for (const other of [v.string(), v.bytes(), v.any(), v.object({ id: v.string(), size: v.number() }), v.union(v.null(), v.number())]) expect(() => v.union(other as never, v.blob())).toThrow("goes with v.null() only");
  });

  test("its JSON Schema is the content, or the reference", () => {
    const shape = v.object({ body: v.blob(), more: v.optional(v.array(v.blob())) }).shape;
    const content = { anyOf: [{ type: "string" }, toJsonSchema(v.bytes().shape)], "x-ember-blob": true };
    const reference = { type: "object", properties: { id: { type: "string" }, size: { type: "integer", minimum: 0 } }, required: ["id", "size"], additionalProperties: false, "x-ember-blob": true };
    expect(toJsonSchema(shape)).toMatchObject({ properties: { body: content, more: { items: content } } });
    expect(toJsonSchema(shape, "reference")).toMatchObject({ properties: { body: reference, more: { items: reference } } });
  });

  test("says what it is, and goes through its shape", () => {
    const x = v.optional(v.blob());
    expect([v.blob().kind, v.blob().isOptional, x.isOptional, v.blob().shape]).toEqual(["blob", "required", "optional", { kind: "blob" }]);
    expect(validatorFromShape(v.object({ a: v.blob() }).shape).shape).toEqual(v.object({ a: v.blob() }).shape);
  });

  test("types: the reference in a document, the content in arguments, and other types are left as they were", () => {
    const doc = v.object({ title: v.string(), body: v.blob(), list: v.array(v.object({ data: v.nullable(v.blob()) })), by: v.record(v.blob()), raw: v.bytes() });
    type Doc = Infer<typeof doc>;
    expectTypeOf<Doc["body"]>().toEqualTypeOf<BlobRef>();
    type Args = WithBlobContent<typeof doc, Doc>;
    expectTypeOf<Args["body"]>().toEqualTypeOf<BlobContent>();
    expectTypeOf<Args["list"][number]["data"]>().toEqualTypeOf<BlobContent | null>();
    expectTypeOf<Args["by"][string]>().toEqualTypeOf<BlobContent>();
    expectTypeOf<Args["raw"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<HasBlob<typeof doc>>().toEqualTypeOf<true>();
    const none = v.object({ a: v.string(), b: v.array(v.any()), c: v.union(v.null(), v.number()) });
    expectTypeOf<HasBlob<typeof none>>().toEqualTypeOf<false>();
    expectTypeOf<WithBlobContent<typeof none, Infer<typeof none>>>().toEqualTypeOf<Infer<typeof none>>();
    // A string is no reference in a document.
    expectTypeOf<string>().not.toMatchTypeOf<BlobRef>();
    expectTypeOf<{ id: string; size: number }>().not.toMatchTypeOf<BlobRef>();
    expectTypeOf<MapBlobRefs<unknown, 1>>().toEqualTypeOf<unknown>();
  });
});
