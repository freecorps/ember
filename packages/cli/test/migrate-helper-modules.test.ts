// `ember migrate convex`: convex-helpers by each way to name a module (#581). What the codemod does not convert has an item and keeps its import.
import { describe, expect, it } from "vitest";
import { migrateFiles } from "./migrate-oracle.ts";

const SCHEMA = `import { defineSchema, defineTable } from "convex/server"; import { v } from "convex/values"; export default defineSchema({ books: defineTable({ name: v.string(), n: v.number() }).index("by_name", ["name"]), loans: defineTable({ book: v.id("books") }).index("by_book", ["book"]) });`;
const TOP = `import { v } from "convex/values";\nimport { query, mutation, action } from "./_generated/server";\nimport schema from "./schema";\nimport type { DataModel } from "./_generated/dataModel";\n`;

/** Each module that the codemod knows: a file, the names it uses, and its code with a `$` before each of them. */
const MODULES: Record<string, [module: string, names: string[], code: string]> = {
  "relationships.ts": ["convex-helpers/server/relationships", ["getAll", "getOneFrom", "getManyFrom"], `export const f = query({ args: { ids: v.array(v.id("books")) }, handler: async (ctx, { ids }) => { const a = await $getAll(ctx.db, ids); const b = await $getOneFrom(ctx.db, "books", "by_name", "x", "name"); const c = await $getManyFrom(ctx.db, "loans", "by_book", ids[0]!, "book"); return { a, b, c }; } });`],
  "plain.ts": ["convex-helpers", ["asyncMap", "pick", "omit", "nullThrows"], `export const f = query({ args: { ids: v.array(v.id("books")) }, handler: async (ctx, { ids }) => { const a = await $asyncMap(ids, (id) => ctx.db.get(id)); return { a, p: $pick({ x: 1, y: 2 }, ["x"]), o: $omit({ x: 1, y: 2 }, ["x"]), n: $nullThrows(a[0]) }; } });`],
  "custom.ts": ["convex-helpers/server/customFunctions", ["customQuery", "customCtx"], `export const q = $customQuery(query, $customCtx(async (ctx) => ({ me: "x" })));\nexport const f = q({ args: {}, handler: async (ctx) => await ctx.db.query("books").collect() });`],
  "triggers.ts": ["convex-helpers/server/triggers", ["Triggers"], `const triggers = new $Triggers<DataModel>();\ntriggers.register("books", async (ctx, change) => { console.log(change.id); });\nexport const f = mutation({ args: {}, handler: async (ctx0) => { const ctx = triggers.wrapDB(ctx0); await ctx.db.insert("books", { name: "a", n: 1 }); } });`],
  "stream.ts": ["convex-helpers/server/stream", ["stream", "mergedStream"], `export const f = query({ args: {}, handler: async (ctx) => { const a = $stream(ctx.db, schema).query("books").withIndex("by_name", (q) => q.eq("name", "a")); const b = $stream(ctx.db, schema).query("books").withIndex("by_name", (q) => q.eq("name", "b")); return await $mergedStream([a, b], ["_creationTime"]).take(5); } });`],
  "pages.ts": ["convex-helpers/server/pagination", ["paginator", "getPage"], `export const f = query({ args: { o: v.any() }, handler: async (ctx, { o }) => { const p = await $getPage(ctx, { table: "books" }); return [p, await $paginator(ctx.db, schema).query("books").paginate(o)]; } });`],
  "sessions.ts": ["convex-helpers/server/sessions", ["SessionIdArg", "vSessionId"], `export const f = query({ args: $SessionIdArg, handler: async (ctx, { sessionId }) => sessionId });\nexport const h = query({ args: { s: $vSessionId }, handler: async (ctx, a) => a.s });`],
  "validators.ts": ["convex-helpers/validators", ["literals", "nullable", "partial"], `export const f = query({ args: { a: $literals("x", "y"), b: $nullable(v.string()), c: v.object($partial({ z: v.string() })) }, handler: async (ctx, a) => a.a });`],
  "filter.ts": ["convex-helpers/server/filter", ["filter"], `export const f = query({ args: {}, handler: async (ctx) => await $filter(ctx.db.query("books"), (b) => b.n > 1).collect() });`],
  "zod.ts": ["convex-helpers/server/zod", ["zCustomQuery", "zid"], `export const q = $zCustomQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nexport const f = q({ args: { id: $zid("books") }, handler: async (ctx, { id }) => await ctx.db.get(id) });`],
  "rows.ts": ["convex-helpers/server/rowLevelSecurity", ["wrapDatabaseReader"], `export const f = query({ args: {}, handler: async (ctx) => { const db = $wrapDatabaseReader(ctx, ctx.db, { books: { read: async () => true } }); return await db.query("books").collect(); } });`],
  "crud.ts": ["convex-helpers/server/crud", ["crud"], `export const { create, read } = $crud(schema, "books");`],
  "http.ts": ["convex-helpers/server/cors", ["corsRouter"], `import { httpRouter } from "convex/server";\nimport { httpAction } from "./_generated/server";\nconst http = httpRouter();\nconst cors = $corsRouter(http);\ncors.route({ path: "/a", method: "GET", handler: httpAction(async () => new Response("")) });\nexport default http;`],
  "retries.ts": ["convex-helpers/server/retries", ["makeActionRetrier"], `export const { runWithRetries, retry } = $makeActionRetrier("retries:retry");`],
  "moves.ts": ["convex-helpers/server/migrations", ["makeMigration"], `import { internalMutation } from "./_generated/server";\nconst migration = $makeMigration(internalMutation, { migrationTable: "books" as never });\nexport const up = migration({ table: "books", migrateOne: async (ctx, b) => { await ctx.db.patch(b._id, { n: 2 }); } });`],
  "limits.ts": ["convex-helpers/server/rateLimit", ["defineRateLimits"], `export const { checkRateLimit } = $defineRateLimits({ a: { kind: "token bucket", rate: 1, period: 1000 } });`],
};

const convert = (line: (module: string, names: string[]) => string, before: string) => {
  const files = Object.fromEntries(Object.entries(MODULES).map(([file, [module, names, code]]) => [file, `${TOP}${line(module, names)}\n${code.replaceAll("$", before)}\n`]));
  const { findings, outputs } = migrateFiles({ "schema.ts": SCHEMA, ...files });
  return Object.fromEntries(
    Object.entries(MODULES).map(([file, [, names]]) => {
      // (Without its comments: a builder that is not converted is quoted in one.)
      const text = (outputs[file] ?? "").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      const code = text.replace(/^import .*$/gm, "");
      const said = findings.filter((x) => x.file === file && x.code === "convex-helpers");
      expect(said.every((x) => x.severity === "manual"), file).toBe(true);
      return [file, { codes: findings.filter((x) => x.file === file).map((x) => `${x.severity} ${x.code}`).sort(), items: said.map((x) => /^convex-helpers `(?:H\.)?(\w+)`/.exec(x.message)?.[1]).sort(), left: names.filter((n) => new RegExp(before ? `\\bH\\.${n}\\b` : `\\b${n}\\b`).test(code)).sort(), imports: /convex-helpers/.test(text), hints: said.map((x) => x.message.slice(x.message.indexOf("no automatic port"))).sort() }];
    }),
  );
};
const convertOne = (files: Record<string, string>) => {
  const { findings, outputs } = migrateFiles({ "schema.ts": SCHEMA, ...files });
  return { items: findings.filter((x) => x.code === "convex-helpers").map((x) => `${x.file}:${x.line} ${/^convex-helpers `(.*?)` \(/.exec(x.message)?.[1]}`), outputs, findings };
};

describe("migrate convex: a module of convex-helpers under one name (#581)", () => {
  const named = convert((m, names) => `import { ${names.join(", ")} } from "${m}";`, "");

  it("by name: what is still used has an item and its import", () => {
    for (const [file, x] of Object.entries(named)) expect({ items: x.items, imports: x.imports }, file).toEqual({ items: x.left, imports: x.left.length > 0 });
    // (Some modules convert whole, others not at all: the rows below compare with something.)
    expect(Object.entries(named).filter(([, x]) => !x.left.length).map(([file]) => file)).toEqual(["custom.ts", "triggers.ts", "stream.ts"]);
  });

  it("`import * as H`: the same members convert, and every item is the same", () => {
    const space = convert((m) => `import * as H from "${m}";`, "H.");
    expect(space).toEqual(named);
  });

  it.each([
    ["import H from", (m: string) => `import H from "${m}";`],
    ["import H = require", (m: string) => `import H = require("${m}");`],
  ])("`%s`: each member that is still used has its item, and the import stays", (_, line) => {
    for (const [file, x] of Object.entries(convert(line, "H."))) {
      expect({ items: x.items, imports: x.imports }, file).toEqual({ items: x.left, imports: x.left.length > 0 });
      expect(x.items, file).toEqual(expect.arrayContaining(named[file]!.items));
      expect(x.hints, file).toEqual(expect.arrayContaining(named[file]!.hints));
    }
  });

  it("an `import H = require` that nothing uses goes", () => {
    const { items, outputs } = convertOne({ "a.ts": `import H = require("convex-helpers");\nexport const n = 1;\n` });
    expect(items).toEqual([]);
    expect(outputs["a.ts"]).toBe("export const n = 1;\n");
  });
});

describe("migrate convex: convex-helpers without an import of its names (#581)", () => {
  const R = "convex-helpers/server/relationships";
  const F = (code: string) => `${TOP}${code}\n`;

  it.each<[string, string, string[]]>([
    ["members taken out of it", `import * as H from "${R}";\nexport const { getAll, getOneFrom: one } = H;\nexport const many = H["getManyFrom"];`, ["6 getAll", "6 getOneFrom", '7 H["getManyFrom"]']],
    ["handed on whole", `import * as H from "${R}";\nexport const all = [H];\nexport { H };`, ["6 H"]],
    ["another name for it", `import * as H from "${R}";\nconst K = H;\nexport const one = K.getOneFrom;`, ["7 K.getOneFrom"]],
    ["a default beside names", `import H, { getAll } from "${R}";\nexport const both = [getAll, H.getOneFrom];`, ["5 getAll", "6 H.getOneFrom"]],
    ["a default beside a namespace", `import D, * as H from "${R}";\nexport const both = [H.getAll, D.getOneFrom];`, ["6 D.getOneFrom", "6 H.getAll"]],
    ["require()", `const H = require("${R}");\nexport const one = H.getOneFrom;`, ["6 H.getOneFrom"]],
    ["require() with names", `const { getAll } = require("${R}");\nexport const one = getAll;`, ["5 getAll"]],
    ["import()", `export const f = action({ args: {}, handler: async () => { const { pick } = await import("convex-helpers"); return pick({ a: 1 }, ["a"]); } });`, ["5 pick"]],
    ["import(), not awaited", `export const f = action({ args: {}, handler: async () => { const all = import("convex-helpers"); return (await all).pick({ a: 1 }, ["a"]); } });`, ['5 import("convex-helpers")']],
    ["export of names", `export { getAll, getOneFrom as one } from "${R}";`, ["5 getAll", "5 getOneFrom"]],
    ["export of all", `export * from "${R}";`, [`5 export * from "${R}";`]],
    ["a type of a namespace", `import type * as H from "convex-helpers";\nexport type B = H.BetterOmit<{ a: 1 }, "a">;`, ["6 H.BetterOmit"]],
    ["a type by import()", `export type B = import("convex-helpers").BetterOmit<{ a: 1 }, "a">;`, ["5 BetterOmit"]],
  ])("%s", (_, code, wanted) => {
    const { items, outputs } = convertOne({ "a.ts": F(code) });
    expect([...items].sort()).toEqual(wanted.map((x) => `a.ts:${x}`));
    expect(outputs["a.ts"]).toContain("convex-helpers");
  });

  it("one that is only loaded has no item for a name, and no other package has one", () => {
    expect(convertOne({ "a.ts": `import "${R}";\nexport const n = 1;\n`, "b.ts": `import K = require("convex-helpers-of-mine");\nexport * from "./a";\nexport const k = [K, require("other"), import("./a")];\n` }).items).toEqual([]);
  });
});
