// `ember migrate convex` (#238): the elements of a `Promise.all` that read and write one row, by whatever name the function that
// does it is called and whatever it is given. In Convex all of them read before one wrote; one after another, each sees what the
// ones before it wrote. The list converts, and has an item to review. Each row that has one is shown to answer something else.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { mutation, type MutationCtx } from "./_generated/server";
type ItemId = string & { __tableName: "items" };
type Item = { _id: ItemId; _creationTime: number; n: number; to?: ItemId };
async function bump(ctx: MutationCtx, id: ItemId): Promise<number> {
  const n = ((await ctx.db.get(id)) as Item | null)?.n ?? 0;
  await ctx.db.patch(id, { n: n + 1 });
  return n;
}
async function quiet(_ctx: MutationCtx, _id: ItemId): Promise<number> { return 0; }
`;
const ROWS: Rows = { items: ["a", "b", "c"].map((x, i) => ({ _id: `items:${x}`, _creationTime: i, n: 1, to: "items:b" })) };
const ARGS = { ids: ["items:a", "items:b", "items:c"], id: "items:b", key: "bump", on: true };
let seq = 0;
/** `more`: what is declared beside the mutation, which gives what `Promise.all(list)` does. */
function run(list: string, more = "") {
  const source = `${HEAD}${more}\nexport const f = mutation({ handler: async (ctx: MutationCtx, { ids, id, key, on }: { ids: ItemId[]; id: ItemId; key: "bump" | "quiet"; on: boolean }) => { void key; void on; void id; ${list.includes("return") && !list.startsWith("ids") ? list : `return await Promise.all(${list});`} } });\n`;
  const dir = join(TMP, `migrate-shared-rows-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { source, out: r.outputs["a.ts"]!, said: r.findings.filter((x) => x.severity === "manual" || x.code === "parallel-writes").map((x) => `${x.severity} ${x.code}`) };
}
const both = async ({ source, out }: { source: string; out: string }) => [await runConvex(load(source, "f"), ARGS, ROWS), runEmber(load(out, "f"), ARGS, ROWS)] as const;

const RULES = "const RULES: Record<string, (ctx: MutationCtx, id: ItemId) => Promise<number>> = { bump, quiet };\n";
const TWICE = "async function twice(run: (id: ItemId) => Promise<number>, x: ItemId, y: ItemId) { return [await run(x), await run(y)]; }\n";
const ROWS_BY = (does: string): string => `const rows = ((await ctx.db.query("items").collect()) as Item[]).map((row) => row); ${does} return await Promise.all(rows.map(async (row) => await bump(ctx, row._id)));`;
/** `[what, the list, what is declared beside it]` */
const SHARED: Array<[what: string, list: string, more?: string]> = [
  // By what the function is called.
  ["by its name", "ids.map(async (_) => await bump(ctx, id))"],
  ["a member of an object that a helper is given", "return await all(ctx, ids, id, { bump });", "async function all(ctx: MutationCtx, ids: ItemId[], id: ItemId, o: { bump: typeof bump }) { return await Promise.all(ids.map(async (_) => await o.bump(ctx, id))); }\n"],
  ["a member under another name", "const o = { put: bump }; return await Promise.all(ids.map(async (_) => await o.put(ctx, id)));"],
  ["one of a record, by a key", "ids.map(async (_) => await RULES[key]!(ctx, id))", RULES],
  ["one of a list", "ids.map(async (_) => await STEPS[0]!(ctx, id))", "const STEPS = [bump];\n"],
  ["a member of one of two objects", "const o = on ? { put: bump } : { put: quiet }; return await Promise.all(ids.map(async (_) => await o.put(ctx, id)));"],
  ["a member of what a factory gives, in an option", "return await all(ctx, ids, id, { may: made(ctx) });", "const made = (ctx: MutationCtx) => ({ put: async (id: ItemId) => await bump(ctx, id) });\nasync function all(_ctx: MutationCtx, ids: ItemId[], id: ItemId, o: { may?: ReturnType<typeof made> }) { return await Promise.all(ids.map(async (_) => (o.may ? await o.may.put(id) : 0))); }\n"],
  ["a member, called in a helper of the element", "const o = { put: bump }; return await Promise.all(ids.map(async (_) => await one(ctx, id, o)));", "async function one(ctx: MutationCtx, id: ItemId, o: { put: typeof bump }) { return await o.put(ctx, id); }\n"],
  // By what it is given.
  ["for the element, and then for another row", "ids.map(async (x) => { await bump(ctx, x); return await bump(ctx, id); })"],
  ["by two helpers, one of them for the element", "ids.map(async (x) => { await one(ctx, x); return await two(ctx, id); })", "async function one(ctx: MutationCtx, k: ItemId) { return await bump(ctx, k); }\nasync function two(ctx: MutationCtx, k: ItemId) { return await bump(ctx, k); }\n"],
  ["by a helper that calls itself with the next id", "ids.map(async (x) => await walk(ctx, x, 1))", "async function walk(ctx: MutationCtx, k: ItemId, more: number): Promise<number> { const row = (await ctx.db.get(k)) as Item | null; const n = await bump(ctx, k); return more && row?.to ? await walk(ctx, row.to, more - 1) : n; }\n"],
  ["by a function that a helper is given, and calls twice", "ids.map(async (x) => await twice(async (k) => await bump(ctx, k), x, id))", TWICE],
  // By a name that is given something else.
  ["a name of the element that is given another", "ids.map(async (x) => { let at = x; at = id; return await bump(ctx, at); })"],
  ["the element, given another", "ids.map(async (x) => { x = id; return await bump(ctx, x); })"],
  ["a name that is given another in one case", "ids.map(async (x) => { let at = x; if (on) at = id; return await bump(ctx, at); })"],
  ["a parameter of a helper that is given another", "ids.map(async (x) => await one(ctx, x))", "const B = \"items:b\" as ItemId;\nasync function one(ctx: MutationCtx, k: ItemId) { k = B; return await bump(ctx, k); }\n"],
  ["the `_id` of a row, given another", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; return await Promise.all(rows.map(async ({ _id }) => { _id = id; return await bump(ctx, _id); }));"],
  ["a row whose `_id` is written to", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; return await Promise.all(rows.map(async (one) => { const row = { ...one }; const at: Item = row; at._id = id; return await via(ctx, one, at); }));", "async function via(ctx: MutationCtx, _: Item, row: Item) { return await bump(ctx, row._id); }\n"],
  ["the row of the element, whose `_id` is written to", "ids.map(async (x) => { const row = { ...((await ctx.db.get(x)) as Item) }; return await own(ctx, row, id); })", "async function own(ctx: MutationCtx, row: Item, id: ItemId) { row._id = id; return await bump(ctx, row._id); }\n"],
  ["one that is taken where there is none", "ids.map(async (x) => await one(ctx, on ? undefined : x))", "async function one(ctx: MutationCtx, k: ItemId = \"items:b\" as ItemId) { return await bump(ctx, k); }\n"],
  // By a list that is made of what is one for all of them.
  ["objects made here, whose `_id` is one for all", "const them = ids.map((i) => ({ _id: id, i })); return await Promise.all(them.map(async (one) => await bump(ctx, one._id)));"],
  ["the same, taken out by a pattern", "const them = ids.map((i) => ({ _id: id, i })); return await Promise.all(them.map(async ({ _id }) => await bump(ctx, _id)));"],
  ["a list of one id", "ids.map(() => id).map(async (x) => await bump(ctx, x))"],
  ["a list that has it twice", "[id, id].map(async (x) => await bump(ctx, x))"],
  ["a list and itself", "ids.concat(ids).map(async (x) => await bump(ctx, x))"],
  ["each id and another", "ids.flatMap((x) => [x, id]).map(async (x) => await bump(ctx, x))"],
  ["rows that a helper adds to, given after others that are spread", ROWS_BY("fill(...TWO, rows, id);"), "const TWO: [number, number] = [1, 2];\nfunction fill(_a: number, _b: number, to: Item[], id: ItemId) { to.push({ ...to[0]!, _id: id }); }\n"],
  ["rows that a helper adds to, by a rest parameter", ROWS_BY("fill(id, [], rows);"), "function fill(id: ItemId, ...lists: Item[][]) { lists[1]!.push({ ...lists[1]![0]!, _id: id }); }\n"],
  ["rows that are spread into a helper, which writes to the second", ROWS_BY("mark(id, ...(rows as [Item, Item, Item]));"), "function mark(id: ItemId, _a: Item, b: Item, c: Item) { c._id = id; void b; }\n"],
  // By a method that puts what the list has in another place of it, and is given only numbers.
  ["rows that are copied within their list", ROWS_BY("rows.copyWithin(0, 1);")],
  ["the same, by another name of the list", ROWS_BY("const all = rows; all.copyWithin(0, 1);")],
  ["the same, by an object that has the list", ROWS_BY("const box = { rows }; box.rows.copyWithin(0, 1);")],
  ["the same, in a helper", ROWS_BY("shift(rows);"), "function shift(of: Item[]) { of.copyWithin(0, 1); }\n"],
  ["the same, by the text of its name", ROWS_BY('rows["copyWithin"](0, 1);')],
  ["the same, by a key", ROWS_BY('const how = on ? "copyWithin" : "slice"; rows[how](0, 1);')],
  ["ids that are copied within a copy", "const them = [...ids]; them.copyWithin(0, 1); return await Promise.all(them.map(async (x) => await bump(ctx, x)));"],
  ["a copy that gets one more", "const them = [...ids]; them.push(id); return await Promise.all(them.map(async (x) => await bump(ctx, x)));"],
  ["a copy whose first is another", "const them = [...ids]; them[0] = id; return await Promise.all(them.map(async (x) => await bump(ctx, x)));"],
  ["a copy that a helper puts one more in", "const them = [...ids]; more(them, id); return await Promise.all(them.map(async (x) => await bump(ctx, x)));", "function more(to: ItemId[], x: ItemId) { to.push(x); }\n"],
  ["rows that are given another `_id`", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; const them = rows.map((row) => ({ ...row, _id: id })); return await Promise.all(them.map(async (row) => await bump(ctx, row._id)));"],
  ["a list of one that gets one more", "const them = [{ _id: id, i: 0 }]; them.push({ _id: id, i: 1 }); return await Promise.all(them.map(async (one) => await bump(ctx, one._id)));"],
  ["one row for all", "const row = (await ctx.db.get(id)) as Item; return await Promise.all(ids.map(() => row).map(async (one) => await bump(ctx, one._id)));"],
  ["a list that a helper is given", "return await all(ctx, ids.map(() => id));", "async function all(ctx: MutationCtx, them: ItemId[]) { return await Promise.all(them.map(async (x) => await bump(ctx, x))); }\n"],
];
const OWN: Array<[what: string, list: string, more?: string]> = [
  ["by its name", "ids.map(async (x) => await bump(ctx, x))"],
  ["twice, by two names", "ids.map(async (x) => { const at = x; await bump(ctx, x); return await bump(ctx, at); })"],
  ["a member of an object", "const o = { put: bump }; return await Promise.all(ids.map(async (x) => await o.put(ctx, x)));"],
  ["one of a record, by a key", "ids.map(async (x) => await RULES[key]!(ctx, x))", RULES],
  ["its row", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; return await Promise.all(rows.map(async (row) => await bump(ctx, row._id)));"],
  ["the `_id` of its row", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; return await Promise.all(rows.map(async ({ _id }) => await bump(ctx, _id)));"],
  ["a copy of the list", "[...new Set(ids)].map(async (x) => await bump(ctx, x))"],
  ["a copy that a helper reads", "const them = [...ids]; if (count(them) > 9) return []; return await Promise.all(them.map(async (x) => await bump(ctx, x)));", "function count(of: ItemId[]) { return of.length; }\n"],
  ["a list of one", "[id].map(async (x) => await bump(ctx, x))"],
  ["a list of one object that is made there", "const them = [{ _id: id, i: 0 }]; return await Promise.all(them.map(async (one) => await bump(ctx, one._id)));"],
  ["some of the rows", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; return await Promise.all(rows.filter((row) => row.n > 0).map(async ({ _id }) => await bump(ctx, _id)));"],
  ["the ids of the rows", "const rows = (await ctx.db.query(\"items\").collect()) as Item[]; return await Promise.all(rows.map((row) => row._id).map(async (x) => await bump(ctx, x)));"],
  ["the rows of the ids", "const rows = (await Promise.all(ids.map((x) => ctx.db.get(x)))) as Item[]; return await Promise.all(rows.map(async (row) => await bump(ctx, row._id)));"],
  ["a list that a helper is given", "return await all(ctx, ids);", "async function all(ctx: MutationCtx, them: ItemId[]) { return await Promise.all(them.map(async (x) => await bump(ctx, x))); }\n"],
  ["rows in another order", ROWS_BY("rows.sort((a, b) => b._creationTime - a._creationTime); rows.reverse();")],
  ["fewer rows", ROWS_BY("rows.pop(); rows.splice(1, 1);")],
  ["fewer rows, by the length", ROWS_BY("rows.length = 2;")],
  ["rows that an iterator reads", ROWS_BY("rows.entries().next();")],
  ["rows of which a text is read by a method of its own", ROWS_BY("void rows[0]!._id.substr(0, 2);")],
  ["rows that a helper counts, given after others that are spread", ROWS_BY("sizeOf(...TWO, rows);"), "const TWO: [number, number] = [1, 2];\nfunction sizeOf(_a: number, _b: number, of: Item[]) { return of.length; }\n"],
  ["rows that a helper counts, by a rest parameter", ROWS_BY("sizeOf(id, [], rows);"), "function sizeOf(_: ItemId, ...lists: Item[][]) { return lists[1]!.length; }\n"],
];

describe("the elements of a `Promise.all` that read and write one row", () => {
  it.each(SHARED)("%s: an item to review", async (_, list, more) => {
    const r = run(list, more);
    expect(r.said).toContain("review parallel-writes");
    const [convex, ember] = await both(r);
    expect(ember).not.toEqual(convex);
  });
  it.each(OWN)("each its own, %s: none", async (_, list, more) => {
    const r = run(list, more);
    expect(r.said).toEqual([]);
    const [convex, ember] = await both(r);
    expect(ember).toEqual(convex);
  });
});
