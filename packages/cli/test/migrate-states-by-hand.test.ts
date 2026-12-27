// The port by hand of docs/migrate-from-convex.md "A builder that keeps what its triggers add": its two blocks are read from the
// document. The first runs as it is written, under convex-helpers. The second is put over what the codemod made of it, is type-checked,
// and leaves the same rows.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { anyApi, type GenericShards, type GenericTables, type SchemaDefinition, type TriggersDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import { app, root } from "./migrate-app.ts";
import { oracle } from "./convex-oracle.ts";
import { typeErrors } from "./migrate-registry-app.ts";

const doc = readFileSync(join(import.meta.dirname, "../../../docs/migrate-from-convex.md"), "utf8");
const section = doc.slice(doc.indexOf("**A builder that keeps what its triggers add"), doc.indexOf("**Official components"));
/** The files of the blocks, each under its `// <path>`. */
const blocks = Object.fromEntries(
  [...section.matchAll(/```ts\n([\s\S]*?)```/g)].flatMap(([, text]) => text!.split(/^(?=\/\/ (?:convex|ember)\/[\w.]+\n)/m)).map((text) => [/^\/\/ (\S+)\n/.exec(text)![1]!, text]),
);

const TABLES = {
  loans: "{ reader: v.string() }", books: "{ shelf: v.string() }", notices: "{ reader: v.string(), loans: v.number() }", stocktakes: "{ shelf: v.string() }",
};
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }), ${Object.entries(TABLES).map(([t, fields]) => `${t}: defineTable(${fields})`).join(", ")} });
`;
const IMPORTS = `import { customMutation } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import type { DataModel } from "./_generated/dataModel";
import { mutation, type MutationCtx } from "./_generated/server";
`;
const LEND = `import { v } from "convex/values";
import { libraryMutation } from "./library";
export const lend = libraryMutation({
  args: { readers: v.array(v.string()) },
  handler: async (ctx, { readers }) => {
    for (const reader of readers) await ctx.db.insert("loans", { reader });
    const book = await ctx.db.insert("books", { shelf: "a" });
    await ctx.db.patch(book, { shelf: "b" });
    await ctx.db.patch(book, { shelf: "a" });
  },
});
`;

it("runs both blocks of the document: the same rows", async () => {
  expect(Object.keys(blocks)).toEqual(["convex/library.ts", "ember/library.ts", "ember/triggers.ts"]);
  const { r } = await app("by-hand", LEND, { "schema.ts": SCHEMA, "library.ts": `${IMPORTS}${blocks["convex/library.ts"]}` }, true);
  const dir = join(root, "by-hand");
  const readers = ["ana", "bo", "ana"];
  const want = { loans: readers.map((reader) => ({ reader })), books: [{ shelf: "a" }], notices: [{ reader: "ana", loans: 2 }, { reader: "bo", loans: 1 }], stocktakes: [{ shelf: "a" }, { shelf: "b" }] };
  const plain = (rows: unknown[] = []) => rows.map((row) => Object.fromEntries(Object.entries(row as object).filter(([k]) => !k.startsWith("_"))));

  const original = await oracle(dir);
  original.reset();
  await original.call("lend", { readers });
  const rows = original.rows();
  expect(Object.fromEntries(Object.keys(want).map((table) => [table, plain(rows[table])]))).toEqual(want);

  // The items that the document says it has.
  const manual = r.findings.filter((f) => f.severity === "manual");
  expect(manual.map((f) => f.code)).toEqual(["trigger", "trigger", "custom-builder"]);
  for (const f of manual.slice(0, 2)) {
    expect(f.message).toMatch(/^the trigger on (loans reads ctx\.readers|books reads ctx\.shelves), which the builder `libraryMutation` \(library\.ts:\d+\) added/);
    expect(section).toContain(/migrate-from-convex\.md "([^"]+)"/.exec(f.message)![1]);
  }

  // The second, over what it made of these files.
  for (const file of ["library.ts", "triggers.ts"]) writeFileSync(join(dir, "ember", file), blocks[`ember/${file}`]!);
  expect((await codegen(loadProject(dir))).warnings.filter((w) => /library|triggers|runs/.test(w))).toEqual([]);
  expect(typeErrors(dir, ["library.ts", "triggers.ts", "b.ts"])).toEqual([]);
  const load = async (file: string) => (await import(pathToFileURL(join(dir, "ember", file)).href)) as Record<string, unknown>;
  const [schema, triggers, b] = [await load("schema.ts"), await load("triggers.ts"), await load("b.ts")];
  const t = emberTest({ schema: schema.default as SchemaDefinition<GenericTables, GenericShards>, modules: { b }, triggers: triggers.default as TriggersDefinition });
  await t.mutation(anyApi.b!.lend, { readers });
  expect(await t.run((ctx) => Object.fromEntries(Object.keys(want).map((table) => [table, plain(ctx.db.query(table as never).collect())])))).toEqual(want);
}, 60_000);
