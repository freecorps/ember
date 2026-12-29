// `ember migrate convex`: the tables it suggests `.within()` for (src/migrate/within.ts, docs/design/within.md, #224). Each
// row is one way that a mutation may write a parent and its child, and whether it shows that they belong together. That the
// suggested line is one that `defineSchema` takes is checked on the same tables.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { afterAll, describe, expect, test } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `migrate-within-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  orders: defineTable({ total: v.number() }),
  lines: defineTable({ orderId: v.id("orders"), qty: v.number(), giftOf: v.optional(v.id("orders")), next: v.union(v.id("orders"), v.null()) }).index("by_order", ["orderId"]),
  notes: defineTable({ line: v.id("lines"), by: v.id("people") }),
});
`;
let n = 0;
/** The codemod on an app whose one module has `body` in a mutation, and `more` beside it. */
function run(body: string, more = "") {
  const dir = join(root, String(n++), "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "schema.ts"), SCHEMA);
  writeFileSync(join(dir, "shop.ts"), `import { mutation } from "./_generated/server";\n${more}\nexport const place = mutation({ args: {}, handler: async (ctx, args: any) => {\n${body}\n} });\n`);
  return migrateConvex({ src: dir, dryRun: true });
}
const found = (body: string, more?: string) => run(body, more).within.map((w) => `${w.table}.${w.field} in ${w.parent}`);
const LINES = ["lines.orderId in orders"];
const order = `const orderId = await ctx.db.insert("orders", { total: 1 });`;

describe("rows written together", () => {
  test.each<[string, string, string?]>([
    ["by name", `${order} await ctx.db.insert("lines", { orderId, qty: 1, next: null });`],
    ["in a loop, over a spread", `${order} for (const line of args.lines) await ctx.db.insert("lines", { ...line, orderId: orderId });`],
    ["in Promise.all", `${order} await Promise.all(args.lines.map((line: any) => ctx.db.insert("lines", { qty: line.qty, orderId, next: null })));`],
    ["the document in a constant", `${order} const doc = { orderId, qty: 1, next: null }; await ctx.db.insert("lines", doc);`],
    ["the insert in place", `await ctx.db.insert("lines", { orderId: await ctx.db.insert("orders", { total: 1 }), qty: 1, next: null });`],
    ["beside a patch of another table's field", `${order} await ctx.db.insert("lines", { orderId, qty: 1, next: null }); await ctx.db.patch("orders", orderId, { orderId: args.other });`],
    ["a helper that is given the id", `${order} await addLine(ctx, orderId);`, `async function addLine(ctx: any, order: any) { await ctx.db.insert("lines", { orderId: order, qty: 1, next: null }); }`],
    ["a helper that gives the id", `const orderId = await open(ctx); await ctx.db.insert("lines", { orderId, qty: 1, next: null });`, `const open = async (ctx: any) => { const id = await ctx.db.insert("orders", { total: 1 }); return id; };`],
    ["a helper that gives the id last, after others", `const orderId = await open(ctx, args.id); await ctx.db.insert("lines", { orderId, qty: 1, next: null });`, `const same = (id: any) => id;\nconst open = async (ctx: any, given: any) => { if (given) return same(given); if (ctx.old) return given; const id = await ctx.db.insert("orders", { total: 1 }); return same(id); };`],
    ["a helper that is given other ids first", `await addLine(ctx, args.id); await addLine(ctx, args.other); ${order} await addLine(ctx, orderId);`, `async function addLine(ctx: any, order: any) { await put(ctx, order); await put(ctx, order); }\nasync function put(ctx: any, order: any) { await ctx.db.insert("lines", { orderId: order, qty: 1, next: null }); }`],
  ])("%s", (_, body, more) => expect(found(body, more)).toEqual(LINES));

  test.each<[string, string, string?]>([
    ["an id from the caller", `await ctx.db.insert("lines", { orderId: args.orderId, qty: 1, next: null });`],
    ["a parent that was there", `const order = await ctx.db.query("orders").first(); await ctx.db.insert("lines", { orderId: order._id, qty: 1, next: null });`],
    ["a field that may be left out, or null", `${order} await ctx.db.insert("lines", { orderId: args.orderId, qty: 1, giftOf: orderId, next: orderId });`],
    ["a spread that may replace the field", `${order} await ctx.db.insert("lines", { orderId, ...args.line });`],
    ["a parent that is not in the schema", `const by = await ctx.db.insert("people", {}); await ctx.db.insert("notes", { line: args.line, by });`],
    ["the id of another table", `const orderId = await ctx.db.insert("notes", {}); await ctx.db.insert("lines", { orderId, qty: 1, next: null });`],
    ["a helper given another id", `${order} await addLine(ctx, args.id, orderId);`, `async function addLine(ctx: any, order: any, _seen: any) { await ctx.db.insert("lines", { orderId: order, qty: 1, next: null }); }`],
    ["an id that is only read as one", `const orderId = ctx.db.normalizeId("orders", args.id); await ctx.db.insert("lines", { orderId, qty: 1, next: null });`],
    ["a field that a patch of the table changes", `${order} await ctx.db.insert("lines", { orderId, qty: 1, next: null }); await ctx.db.patch("lines", args.id, { orderId: args.other });`],
    ["a field that a patch changes", `${order} const id = await ctx.db.insert("lines", { orderId, qty: 1, next: null }); await ctx.db.patch(id, { orderId: args.other });`],
    ["a field that a patch of some table changes", `${order} await ctx.db.insert("lines", { orderId, qty: 1, next: null });`, `export const move = mutation({ args: {}, handler: async (ctx, args: any) => { await ctx.db.patch(args.id, { orderId: args.to }); } });`],
    ["functions that call each other", `await ctx.db.insert("lines", { orderId: await one(ctx), qty: 1, next: null });`, `async function one(ctx: any): Promise<any> { return await two(ctx); }\nasync function two(ctx: any): Promise<any> { return await one(ctx); }`],
  ])("shows nothing: %s", (_, body, more) => expect(found(body, more)).toEqual([]));
});

test("the report says it, with every place, and nothing is rewritten", () => {
  const r = run(`${order}
await ctx.db.insert("lines", { orderId, qty: 1, next: null });
const line = await ctx.db.insert("lines", { orderId, qty: 2, next: null });
await ctx.db.insert("notes", { line, by: args.by });`);
  expect(r.within).toEqual([
    { table: "lines", parent: "orders", field: "orderId", at: ["shop.ts:5", "shop.ts:6"] },
    { table: "notes", parent: "lines", field: "line", at: ["shop.ts:7"] },
  ]);
  expect(r.report).toContain('| `lines` | `.within("orders", "orderId")` | `shop.ts:5`, `shop.ts:6` |');
  expect(Object.values(r.outputs).join("\n")).not.toContain(".within(");
  expect(r.findings.filter((f) => f.code.includes("within"))).toEqual([]);
  expect(run("return 1;").report).not.toContain("Rows that belong together");
  // `defineSchema` takes every suggestion, on the tables of the app.
  const tables: Record<string, any> = {
    orders: defineTable({ total: v.number() }),
    lines: defineTable({ orderId: v.id("orders"), qty: v.number() }).index("by_order", ["orderId"]),
    notes: defineTable({ line: v.id("lines") }),
  };
  for (const w of r.within) tables[w.table] = tables[w.table].within(w.parent, w.field);
  const made = defineSchema({ tables }).manifest.tables;
  expect([made.lines!.within, made.notes!.within]).toEqual([
    { table: "orders", field: "orderId", index: "by_order" },
    { table: "lines", field: "line", index: "by_line" },
  ]);
});
