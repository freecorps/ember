// `ember migrate convex`: handlers as most apps have them, with the types that Convex generates from a schema, and no cast. None of them
// can fail or share anything, so none may get a manual item. A rule that is tried on interfaces written by hand does not show what it
// refuses here: a field of a `Doc` is no property that something declares. A new rule that says no to a form gets its neighbours a row here.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const GENERATED = {
  "schema.ts": `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ items: defineTable({ title: v.string(), count: v.number(), ownerId: v.optional(v.id("items")), tags: v.optional(v.array(v.string())) }).index("by_owner", ["ownerId"]) });
`,
  "_generated/dataModel.d.ts": `import type { DataModelFromSchemaDefinition, DocumentByName } from "convex/server";
import type { GenericId } from "convex/values";
import schema from "../schema.js";
export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
export type Doc<T extends "items"> = DocumentByName<DataModel, T>;
export type Id<T extends "items"> = GenericId<T>;
`,
  "_generated/server.d.ts": `import type { GenericQueryCtx, QueryBuilder } from "convex/server";
import type { DataModel } from "./dataModel.js";
export declare const query: QueryBuilder<DataModel, "public">;
export type QueryCtx = GenericQueryCtx<DataModel>;
`,
};
const HELPERS = `async function many(ctx: QueryCtx, ids: Id<"items">[]) { return (await Promise.all(ids.map((id) => ctx.db.get(id)))).length; }
async function tell(ctx: QueryCtx, x: unknown) { await ctx.db.query("items").collect(); return JSON.stringify(x); }
function list(ctx: QueryCtx, id: Id<"items">, { desc = true }: { desc?: boolean } = {}) { return ctx.db.query("items").withIndex("by_owner", (q) => q.eq("ownerId", id)).order(desc ? "desc" : "asc").collect(); }
function one(ctx: QueryCtx, id: Id<"items">) { let by = id; if (id === "items:z") { by = id; } return ctx.db.get(by); }
const RULES = [/\\s+/g, /[^a-z-]/g];
const PATTERNS = { space: /\\s+/g, word: /\\w+/ } as const;
function slug(text: string) { let out = text.toLowerCase(); for (const re of RULES) out = out.replace(re, "-"); return out; }
const clean = (text: string) => text.replace(PATTERNS.space, " ").match(PATTERNS.word)?.[0];
function mark(text: string, re: RegExp) { return text.replace(re, (m) => "<b>" + m + "</b>"); }
`;
/** Beside a read, in a `Promise.all` whose failure is caught. */
const CAUGHT: Array<[later: string, value: unknown]> = [
  ["many(ctx, rows.map((r) => r._id))", 2],
  ["many(ctx, [...new Set(rows.map((r) => r._id))])", 2],
  ["many(ctx, Array.from(new Set(rows.map((r) => r._id))))", 2],
  ["many(ctx, rows.flatMap((r) => (r.ownerId ? [r.ownerId] : [])))", 1],
  ['many(ctx, rows.map((r) => r.ownerId).filter((x): x is Id<"items"> => x !== undefined))', 1],
  ["many(ctx, Object.values(by))", 1],
  ["tell(ctx, Object.keys(by).length)", "1"],
  ["tell(ctx, rows.filter((r) => r.count > 1).length)", "1"],
  ["tell(ctx, row.title.trim().toLowerCase())", '"b c"'],
  ["tell(ctx, Math.min(...rows.map((r) => r.count)))", "1"],
  ['tell(ctx, parseInt("7", 10) + Number.parseFloat("1.5"))', "8.5"],
  ["tell(ctx, JSON.stringify({ id }))", JSON.stringify('{"id":"items:a"}')],
  ["tell(ctx, day * 1000 - 5)", "4995"],
  ["tell(ctx, row.tags?.map((t) => t.toUpperCase()) ?? [])", '["X"]'],
];
/** For each of a list, or in calls that go on by turns. */
const MORE: Array<[body: string, value: unknown]> = [
  ["try { return (await Promise.all(rows.map(({ _id }) => ctx.db.get(_id)))).length; } catch { return null; }", 2],
  ["try { return (await Promise.all(rows.filter((r) => r.ownerId).map((r) => ctx.db.get(r.ownerId!)))).length; } catch { return null; }", 1],
  ["try { return (await Promise.all(ids.map((i) => list(ctx, i)))).length; } catch { return null; }", 2],
  ["try { return (await Promise.all(ids.map((i) => one(ctx, i)))).length; } catch { return null; }", 2],
  ['try { return (await Promise.all([ctx.db.get(id), ctx.db.query("items").filter((q) => q.and(q.eq(q.field("ownerId"), id), q.gt(q.field("count"), day))).collect()])).length; } catch { return null; }', 2],
  ["return await Promise.all(rows.map(async (r) => { await ctx.db.get(id); const s = slug(r.title); await ctx.db.get(id); return s + slug(r.title); }));", ["aa", "b-cb-c"]],
  ["return await Promise.all(rows.map(async (r) => { await ctx.db.get(id); const s = clean(r.title); await ctx.db.get(id); return [s, clean(r.title)]; }));", [["a", "a"], ["B", "B"]]],
  ['const re = new RegExp("a", "gi"); return await Promise.all(rows.map(async (r) => { await ctx.db.get(id); const s = mark(r.title, re); await ctx.db.get(id); return s + mark(r.title, re); }));', ["<b>a</b><b>a</b>", "B cB c"]],
  ["return await Promise.all(rows.map(async (r) => { const by = { ...r, owner: null as string | null }; by.owner = (await ctx.db.get(r.ownerId ?? id))?.title ?? null; return [by.title, by.owner]; }));", [["a", "B c"], ["B c", "a"]]],
];
const BODIES: Array<[string, unknown]> = [...CAUGHT.map(([later, value]): [string, unknown] => [`try { return (await Promise.all([ctx.db.get(id), ${later}]))[1]; } catch { return null; }`, value]), ...MORE];
const ROWS: Rows = {
  items: [
    { _id: "items:a", _creationTime: 1, title: "a", count: 1, ownerId: "items:b" },
    { _id: "items:b", _creationTime: 2, title: "B c", count: 2, tags: ["x"] },
  ],
};
const ARGS = { id: "items:a", other: "items:b", ids: ["items:a", "items:b"], day: 5 };
const SOURCE = `import { query, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { v } from "convex/values";
${HELPERS}${BODIES.map(([body], i) => `export const f${i} = query({ args: { id: v.id("items"), other: v.id("items"), ids: v.array(v.id("items")), day: v.number() }, handler: async (ctx, { id, other, ids, day }) => { const rows = await ctx.db.query("items").collect(); const row = await ctx.db.get(other); if (!row) return null; const by: Record<string, Id<"items">> = { x: id }; void ids; void day; void by; ${body} } });\n`).join("")}`;
const MODULES = { "convex/values": { v: new Proxy({}, { get: () => () => ({}) }) } };

let r: MigrateResult;
beforeAll(() => {
  const dir = join(TMP, `migrate-ordinary-${process.pid}`, "convex");
  for (const [name, text] of Object.entries({ ...GENERATED, "a.ts": SOURCE })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
}, 60_000);
it("no handler gets a manual item", () => {
  expect(r.findings.filter((x) => x.severity === "manual").map((x) => x.message)).toEqual([]);
  expect(r.outputs["a.ts"]).not.toMatch(/\bawait\b/);
});
it.each(BODIES.map(([body, value], i) => [body, value, i] as const))("answers the same: %s", async (_, value, i) => {
  const was = await runConvex(load(SOURCE, `f${i}`, MODULES), ARGS, ROWS);
  expect(was).toMatchObject({ value });
  expect(runEmber(load(r.outputs["a.ts"]!, `f${i}`, MODULES), ARGS, ROWS)).toEqual(was);
});
