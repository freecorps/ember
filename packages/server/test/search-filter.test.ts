// The `.eq()` of a search on a filter field (#517) against the oracle, `.filter()` with the same value: every type of value Ember
// stores, on a field with a column, one in `_json`, and one inside an object.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, v, type Engine } from "../src/index.ts";
import { stringifyValue } from "@freecorps/ember-values";
import { VALUES } from "./search-filter-values.ts";

const scalar = { s: v.string(), n: v.number(), i: v.int64(), b: v.boolean(), y: v.bytes(), z: v.nullable(v.number()) };
const columns = Object.keys(scalar);
const optional = Object.fromEntries(Object.entries(scalar).map(([k, x]) => [k, v.optional(x as never)])) as Record<string, any>;
const schema = defineSchema({
  tables: {
    t: defineTable({ text: v.string(), any: v.optional(v.any()), in: v.optional(v.object({ x: v.optional(v.any()) })), ...optional } as any)
      .searchIndex("find", { searchField: "text", filterFields: ["any", "in.x", ...columns] as never }),
  },
});

const open = () => {
  const driver = createNodeSqliteDriver();
  const e = createEngine({ schema, functions: {}, driver });
  e.migrate();
  return { e, driver };
};
const write = (e: Engine, docs: Record<string, unknown>[]) =>
  e.runMutation(internalMutationGeneric({ handler: ((ctx: any) => docs.map((d) => ctx.db.insert("t", { text: "word", ...d }))) as never }) as never).value as string[];
/** The ids that the search's `.eq()` gives, and those that `.filter()` gives. */
function both(e: Engine, field: string, value: unknown, n?: number) {
  const run = (build: (s: any) => any, filter: boolean) =>
    e.runQuery(
      internalQueryGeneric({
        handler: ((ctx: any) => {
          let q = ctx.db.query("t").withSearchIndex("find", build);
          if (filter) q = q.filter((f: any) => f.eq(f.field(field), value));
          return (n === undefined ? q.collect() : q.take(n)).map((d: any) => d._id);
        }) as never,
      }) as never,
    ).value as string[];
  return [run((s) => s.search("text", "word").eq(field, value), false), run((s) => s.search("text", "word"), true)] as const;
}
const typed = (k: string, x: unknown) => ({ s: typeof x === "string", n: typeof x === "number", i: typeof x === "bigint", b: typeof x === "boolean", y: x instanceof Uint8Array, z: x === null || typeof x === "number" })[k];

describe("a search's .eq() gives what .filter() gives", () => {
  test.each(["any", "in.x", ...columns])("%s: every value, stored and asked for", (field) => {
    const { e } = open();
    const at = (x: unknown) => (field === "in.x" ? { in: { x } } : { [field]: x });
    const stored = VALUES.filter((x) => !columns.includes(field) || typed(field, x));
    write(e, [...stored, ...stored].map(at));
    write(e, [{}]);
    let hits = 0;
    for (const x of [...VALUES, undefined]) {
      const [eq, oracle] = both(e, field, x);
      expect(eq, `${field} = ${x === undefined ? "undefined" : stringifyValue(x)}`).toEqual(oracle);
      expect(both(e, field, x, 1)[0]).toEqual(oracle.slice(0, 1));
      // (A lone surrogate is not text: a column gives it back as U+FFFD.)
      if (stored.includes(x) && !(field === "s" && x === "\ud800")) expect(eq.length).toBeGreaterThanOrEqual(2);
      hits += eq.length;
    }
    expect(hits).toBeGreaterThan(stored.length);
  });

  test("a value that an old row still has in `_json`, beside the column it has since", () => {
    const { e, driver } = open();
    const [a, b] = write(e, [{ s: "here" }, { s: "there" }]);
    driver.exec(`UPDATE "t" SET "s" = NULL, "_json" = '{"s":"there"}' WHERE "_id" = ?`, a!);
    expect(both(e, "s", "there")).toEqual([[a, b], [a, b]]);
    expect(both(e, "s", "here")).toEqual([[], []]);
    // Patched since by a version before 0.10: the column is set, and the document has what `_json` holds.
    driver.exec(`UPDATE "t" SET "s" = 'later' WHERE "_id" = ?`, a!);
    expect(both(e, "s", "there")).toEqual([[a, b], [a, b]]);
    expect(both(e, "s", "later")).toEqual([[], []]);
  });

  test("the value is found among more matches than a search returns", () => {
    const { e } = open();
    const at = 1500;
    const values = [Uint8Array.of(1), NaN, 7n, { a: [1] }];
    for (let i = 0; i < 3; i++) write(e, Array.from({ length: at / 3 }, () => ({ any: "x" })));
    const ids = write(e, values.map((any) => ({ any })));
    expect(values.map((x) => both(e, "any", x)[0])).toEqual(ids.map((id) => [id]));
  });
});
