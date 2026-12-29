// `storedKeys` (ddl.ts) says which columns of a row hold index keys and what is in them, for every storage format. Here it is
// held against the tables themselves: the columns SQLite has, and the bytes that each way of writing a row leaves in them.
import { describe, expect, test } from "vitest";
import { storedKeyOf, storedKeys } from "../src/ddl.ts";
import { readStorage } from "../src/storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, decodeRow, defineSchema, defineTable, indexOfKeyColumn, mutationGeneric, tableLayout, v, type SchemaDefinition } from "../src/index.ts";

const table = () => defineTable({ org: v.string(), at: v.number(), note: v.optional(v.string()) }).index("by_org", ["org", "at"]).index("by_note", ["note"], { sparse: true });
const schemaOf = (t: ReturnType<typeof table>) => defineSchema({ rows: t }) as unknown as SchemaDefinition;
const schema = schemaOf(table());

const functions = {
  t: {
    add: mutationGeneric({ args: { org: v.string(), at: v.number(), note: v.optional(v.string()) }, handler: (ctx: any, a: any) => ctx.db.insert("rows", a) }),
    move: mutationGeneric({ args: { id: v.string(), org: v.string(), note: v.optional(v.string()) }, handler: (ctx: any, { id, ...a }: any) => ctx.db.patch(id, { org: a.org, note: a.note }) }),
    put: mutationGeneric({ args: { id: v.string(), org: v.string(), at: v.number() }, handler: (ctx: any, { id, ...a }: any) => ctx.db.replace(id, a) }),
  },
};

const FORMATS = [
  { name: "classic", o: { tableStorage: "classic" as const }, columns: ["_k_by_creation_time", "_k_by_org", "_k_by_note"] },
  { name: "compact 2", o: { compactFormat: 2 as const }, columns: ["_k_by_creation_time", "_k_by_org", "_k_by_note"] },
  { name: "compact 3", o: { compactFormat: 3 as const }, columns: ["_k_by_org", "_k_by_note"] },
];

type Driver = ReturnType<typeof createNodeSqliteDriver>;
const keyColumnsOf = (d: Driver) => d.exec(`SELECT name FROM pragma_table_info('rows')`).rows.map((r) => String(r.name)).filter((c) => indexOfKeyColumn(c) !== undefined);

/** Every row's key columns against `storedKeyOf` of its document. Returns how many keys were compared. */
function checkRows(d: Driver, s: SchemaDefinition): number {
  const t = s.manifest.tables.rows!;
  const keys = storedKeys(t, readStorage((sql, ...p) => d.exec(sql, ...p).rows, "rows"));
  const layout = tableLayout("rows", t);
  let n = 0;
  for (const row of d.exec(`SELECT * FROM "rows"`).rows) {
    for (const k of keys) {
      const want = storedKeyOf(k, decodeRow(layout, row));
      expect(row[k.column] === null ? null : Buffer.from(row[k.column] as Uint8Array).toString("hex"), `${k.column} of ${String(row._id)}`).toBe(want && Buffer.from(want).toString("hex"));
      n++;
    }
  }
  return n;
}

describe.each(FORMATS)("stored keys: $name", ({ o, columns }) => {
  test("the columns of the table are the ones storedKeys names, and every write fills them", () => {
    const d = createNodeSqliteDriver();
    const e = createEngine({ schema, driver: d, functions, ...o });
    e.migrate();
    expect(keyColumnsOf(d)).toEqual(columns);
    expect(storedKeys(schema.manifest.tables.rows!, readStorage((sql, ...p) => d.exec(sql, ...p).rows, "rows")).map((k) => k.column)).toEqual(columns);
    const add = (args: Record<string, unknown>) => e.runMutation("t:add", args).value as string;
    const [a, b] = [add({ org: "a", at: 1, note: "n" }), add({ org: "b", at: -0 })];
    add({ org: "c", at: 3 });
    expect(checkRows(d, schema)).toBe(3 * columns.length);
    e.runMutation("t:move", { id: a, org: "z" });
    e.runMutation("t:move", { id: b, org: "b", note: "m" });
    expect(checkRows(d, schema)).toBe(3 * columns.length);
    e.runMutation("t:put", { id: a, org: "y", at: 7 });
    expect(checkRows(d, schema)).toBe(3 * columns.length);
  });

  test("an index added later is filled, and one taken off leaves no column", () => {
    const d = createNodeSqliteDriver();
    const first = createEngine({ schema, driver: d, functions, ...o });
    first.migrate();
    for (let i = 0; i < 5; i++) first.runMutation("t:add", { org: `o${i % 2}`, at: i, ...(i % 2 ? { note: `n${i}` } : {}) });
    const next = schemaOf(defineTable({ org: v.string(), at: v.number(), note: v.optional(v.string()) }).index("by_org", ["org", "at"]).index("by_at", ["at"]) as unknown as ReturnType<typeof table>);
    const e = createEngine({ schema: next, driver: d, functions, ...o });
    e.migrate();
    while (!e.backfillStep(2).done);
    expect(keyColumnsOf(d)).toEqual([...columns.filter((c) => c !== "_k_by_note"), "_k_by_at"]);
    expect(checkRows(d, next)).toBe(5 * columns.length);
  });
});
