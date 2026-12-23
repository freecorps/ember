// The schema side of global indexes (docs/design/routing.md §3.1, §3.2, #248): what `defineSchema` refuses, the manifest
// entry, the index's id, and a component's. What a shard and a bucket keep is gidx.test.ts.
import { describe, expect, test } from "vitest";
import { composeApp, defineApp, defineComponent, defineSchema, defineTable, GLOBAL_INDEXES_MAX, globalIndexId, v } from "../src/index.ts";

const identities = () => defineTable({ org: v.string(), provider: v.string(), email: v.optional(v.string()) });
const one = (options?: { global?: boolean }) => defineSchema({ tables: { identities: identities().index("by_provider_email", ["provider", "email"], options) } }).manifest;

describe("defineSchema", () => {
  test("the manifest names the index beside its table; without the option nothing changes", () => {
    const [plain, off, on] = [one(), one({ global: false }), one({ global: true })];
    expect(off).toEqual(plain);
    expect(plain.tables.identities).not.toHaveProperty("global");
    // Never change this id: the entries already stored are under it.
    expect(on.tables.identities!.global).toEqual([{ index: "by_provider_email", id: globalIndexId("", "identities", "by_provider_email", ["provider", "email"]) }]);
    expect(on.tables.identities!.global![0]!.id).toMatchInlineSnapshot(`"c81014e9b1f4bcf9"`);
    expect(on.hash).not.toBe(plain.hash);
    expect(on.tables.identities!.indexes).toEqual(plain.tables.identities!.indexes);
  });

  test("the id tells apart what a plain join would not", () => {
    const ids = [
      globalIndexId("", "a", "b", ["c"]),
      globalIndexId("a", "", "b", ["c"]),
      globalIndexId("", "ab", "", ["c"]),
      globalIndexId("", "a", "b", ["c", ""]),
      globalIndexId("", "a", "bc", []),
      globalIndexId("", "a", "b", ["d"]),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  test.each<[string, () => unknown, RegExp]>([
    ["a replicated table", () => defineTable({ a: v.string() }).index("i", ["a"], { global: true }).replicated(), /Table t: index i: \{ global: true \}: a \.replicated\(\) table/],
    ["a time field", () => defineTable({ a: v.string() }).index("i", ["a", "_creationTime"], { global: true }), /_creationTime/],
    ["a value that is not a boolean", () => defineTable({ a: v.string() }).index("i", ["a"], { global: 1 as unknown as true }), /global must be a boolean/],
  ])("refuses %s", (_, table, error) => {
    expect(() => defineSchema({ tables: { t: table() as ReturnType<typeof identities> } })).toThrow(error);
  });

  test("refuses a blind index and an encrypted field", () => {
    const sealed = () => defineTable({ org: v.string(), email: v.optional(v.string()) }).e2ee({ mode: "optional", scope: "org", fields: ["email"], blindIndexes: { email: { field: "email" } } });
    expect(() => defineSchema({ tables: { t: sealed().index("i", ["_bi_email"], { global: true }) } })).toThrow(/_bi_email is a blind index, keyed per organization/);
    expect(() => defineSchema({ tables: { t: sealed().index("i", ["email"] as never, { global: true }) } })).toThrow(/encrypted|e2ee/);
  });

  test("refuses more than the most an app may have", () => {
    const tables = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, defineTable({ a: v.string() }).index("i", ["a"], { global: true })]));
    expect(Object.keys(defineSchema({ tables: tables(GLOBAL_INDEXES_MAX) }).manifest.tables)).toHaveLength(GLOBAL_INDEXES_MAX);
    expect(() => defineSchema({ tables: tables(GLOBAL_INDEXES_MAX + 1) })).toThrow(/65 global indexes: at most 64/);
  });
});

describe("a component's global indexes", () => {
  const component = (name: string, omit?: string[]) =>
    defineComponent({ name, schema: defineSchema({ tables: { identities: identities().index("by_email", ["email"], { global: true }) } }), functions: {}, ...(omit ? { omitIndexes: () => omit } : {}) });
  const compose = (...of: Array<ReturnType<typeof component>>) =>
    composeApp({ schema: defineSchema({ tables: { identities: identities().index("by_email", ["email"], { global: true }) } }), app: of.reduce((app, c) => app.use(c), defineApp()) }).schema.manifest;

  test("have an id of their own per install, over the component's name of the table", () => {
    const { tables } = compose(component("mail"), component("calendar"));
    const ids = Object.values(tables).flatMap((t) => (t.global ?? []).map((g) => g.id));
    expect(ids.sort()).toEqual(["", "mail", "calendar"].map((path) => globalIndexId(path, "identities", "by_email", ["email"])).sort());
  });

  test("cannot be omitted by the install", () => {
    expect(() => compose(component("mail", ["identities.by_email"]))).toThrow(/index by_email is \{ global: true \}, so the install cannot omit it/);
  });
});
