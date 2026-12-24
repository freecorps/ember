// Triggers that Convex did not load (#642), and those of several files: one registered in a file that the function's own file does not import ran for none of its
// writes, and in Ember it runs for all. Each app runs as it was written, under convex-helpers, and converted.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

const REGISTRY = `import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import { mutation } from "./_generated/server";
export const triggers = new Triggers<any>();
export const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));
`;
/** Notes each document that is new: on \`docs\` unless told. */
const registers = (table = "docs", if_ = `change.newDoc?.body === "new"`) => `triggers.register("${table}", async (ctx: any, change: any) => { if (${if_}) await ctx.db.insert("audit", { by: "seen in ${table}" }); });\n`;
const FAR = `import { triggers } from "./registry";\nexport const LIMIT = 3;\nexport class Base {}\nexport type What = { what: string };\n${registers()}`;
const add = (name: string, by = "guarded") => `export const ${name} = ${by}({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return 1; } } as any);\n`;
const IMPORT = `import { guarded } from "./registry";\n`;

const ITEM = /^this file registers /;
let n = 0;
const run = async (b: string, files: Record<string, string> = {}) => {
  const a = await app(`loads-${++n}`, `${HEAD}${b}`, { "registry.ts": REGISTRY, "far.ts": FAR, ...files });
  const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
  expect(out.add!.original[1]).toEqual({ value: 1 });
  return { items: a.r.findings.filter((f) => ITEM.test(f.message)), differs: Object.keys(holes(out)).length > 0, all: a.r.findings };
};

const root = join(TMP, `migrate-loads-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });\n`;
const write = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  convexGenerated(dir);
};

describe("a trigger in a file that the function does not load", () => {
  it.each<[how: string, b: string, files?: Record<string, string>]>([
    ["nothing imports it", `${IMPORT}${add("add")}`],
    ["only a type of it is imported", `${IMPORT}import type { What } from "./far";\nexport const none: What[] = [];\n${add("add")}`],
    ["an `import()` that does not run", `${IMPORT}export const later = async () => (await import("./far")).LIMIT;\n${add("add")}`],
    ["another file of functions imports it", `${IMPORT}${add("add")}`, { "other.ts": `import { v } from "convex/values";\nimport { guarded } from "./registry";\nimport "./far";\n${add("addToo")}` }],
    ["the write is of a trigger that is loaded", `import { guarded } from "./registry";\n${add("add")}`, { "registry.ts": REGISTRY + registers(), "far.ts": `import { triggers } from "./registry";\n${registers("audit", `change.newDoc?.by === "seen in docs"`)}` }],
    ["the handler wraps its own `ctx`", `import { triggers } from "./registry";\nexport const add = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { await triggers.wrapDB(ctx).db.insert("docs", { body: "new" }); return 1; } });\n`],
  ])("has an item: %s", async (_, b, files) => {
    const { items, differs } = await run(b, files);
    expect(differs).toBe(true);
    expect(items.map((f) => [f.file, f.severity])).toEqual([["far.ts", "manual"]]);
    expect(items[0]!.message).toMatch(/This may write there from a file that did not load it for sure .*: `add` \(b\.ts:\d+\)\. Decide/);
  }, 60_000);

  it.each<[how: string, b: string, files?: Record<string, string>]>([
    ["imported to be loaded", `${IMPORT}import "./far";\n${add("add")}`],
    ["by the file of the builder", `${IMPORT}${add("add")}`.replace("./registry", "./builders"), { "builders.ts": `import "./far";\nexport { guarded } from "./registry";\n` }],
    ["through others", `${IMPORT}import "./all";\n${add("add")}`, { "all.ts": `export * from "./some";\n`, "some.ts": `import "./far";\nexport const SOME = 1;\n` }],
    ["for a value of it", `${IMPORT}import { LIMIT } from "./far";\nexport const max = { LIMIT };\n${add("add")}`],
    ["for all of it", `${IMPORT}import * as far from "./far";\nexport const max = far.LIMIT;\n${add("add")}`],
    ["given on", `${IMPORT}export { LIMIT } from "./far";\n${add("add")}`],
    ["the file of the `Triggers` has it", `${IMPORT}${add("add")}`, { "registry.ts": REGISTRY + registers(), "far.ts": "export const LIMIT = 3;\n" }],
    ["it is of a table that nothing writes to there", `${IMPORT}${add("add")}`, { "far.ts": `import { triggers } from "./registry";\n${registers("audit", "false")}` }],
  ])("has none: %s", async (_, b, files) => {
    const { items, differs } = await run(b, files);
    expect(differs).toBe(false);
    expect(items).toEqual([]);
  }, 60_000);

  it.each([
    ["over the one that wraps", `(guarded, customCtx(async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return {}; }) as any)`],
    ["that wraps", `(mutation, customCtx(async (ctx: any) => { const own = triggers.wrapDB(ctx); await own.db.insert("docs", { body: "new" }); return {}; }) as any)`],
  ])("the write of a builder's own function counts by the files of what is built with it: %s", async (_, over) => {
    const files = { "over.ts": `import { customCtx, customMutation } from "convex-helpers/server/customFunctions";\nimport { mutation } from "./_generated/server";\nimport { guarded, triggers } from "./registry";\nexport const plain = guarded;\nexport const over = customMutation${over};\n` };
    const b = `import { over } from "./over";\nexport const add = over({ args: { id: v.id("docs") }, handler: async () => 1 } as any);\n`;
    const { items, differs } = await run(b, files);
    expect(differs).toBe(true);
    expect(items.map((f) => f.message)).toEqual([expect.stringContaining("`add` (b.ts:")]);
    const loaded = await run(`import "./far";\n${b}`, files);
    expect(loaded).toMatchObject({ items: [], differs: false });
  }, 60_000);
  it("one that a loop registers there on several tables is one item", async () => {
    const far = `import { triggers } from "./registry";\nconst TABLES = ["docs", "audit"] as const;\nconst note = (table: (typeof TABLES)[number]) =>\n  triggers.register(table, async (ctx: any, change: any) => { if (change.newDoc?.body === "new") await ctx.db.insert("audit", { by: "seen" }); });\nfor (const table of TABLES) note(table);\n`;
    const { items, differs } = await run(`${IMPORT}${add("add")}`, { "far.ts": far });
    expect(differs).toBe(true);
    expect(items.map((f) => f.message)).toEqual([expect.stringContaining("registers triggers on `docs`, `audit`.")]);
    expect(await run(`${IMPORT}import "./far";\n${add("add")}`, { "far.ts": far })).toMatchObject({ items: [], differs: false });
  }, 60_000);
  it("names only the functions of the files that do not load it", async () => {
    const other = `import { v } from "convex/values";\nimport { guarded } from "./registry";\n${add("addToo")}`;
    const { items, differs } = await run(`${IMPORT}import "./far";\n${add("add")}`, { "other.ts": other });
    expect(differs).toBe(false);
    expect(items.map((f) => f.message)).toEqual([expect.stringMatching(/: `addToo` \(other\.ts:3\)\. Decide/)]);
  }, 60_000);
  it("a function without `wrapDB` is named once, by the item that says so", async () => {
    const { items, all } = await run(add("add", "mutation"));
    expect(items).toEqual([]);
    expect(all.find((f) => /without `wrapDB`/.test(f.message))?.message).toContain("`add` (b.ts:9)");
  }, 60_000);
});

describe("triggers registered in more files than the one of the `Triggers`", () => {
  const says = (by: string) => `import { triggers } from "./registry";\n${registers().replace("seen in docs", by)}`;
  it.each<[how: string, files: Record<string, string>, wrote: string[]]>([
    ["one of the same name in each", { "all.ts": `import "./far";\nimport "./more";\n`, "far.ts": says("far"), "more.ts": says("more") }, ["far", "more"]],
    ["in the order they are loaded", { "all.ts": `import "./more";\nimport "./far";\n`, "far.ts": says("far"), "more.ts": says("more") }, ["more", "far"]],
    ["one that loads the other", { "all.ts": `import "./far";\n`, "far.ts": `import "./more";\n${says("far")}`, "more.ts": says("more") }, ["more", "far"]],
    ["beside those of a file that is ember/triggers.ts", { "all.ts": `import "./far";\n`, "registry.ts": `export { guarded, triggers } from "./triggers";\n`, "triggers.ts": REGISTRY + registers().replace("seen in docs", "own"), "far.ts": says("far") }, ["own", "far"]],
  ])("%s", async (_, files, wrote) => {
    const a = await app(`loads-${++n}`, `${HEAD}${IMPORT}import "./all";\n${add("add")}`, { "registry.ts": REGISTRY, ...files });
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect(holes(await compare(a, [{ fn: "add", kind: "mutation" }]))).toEqual({});
    const rows = await a.t.run((ctx) => (ctx.db.query("audit" as never).collect() as Array<{ by: string }>).map((x) => x.by));
    expect(rows).toEqual(wrote);
    // (Two imports of one name are a syntax error, which the tests' own loader lets through.)
    const names = [...a.r.outputs["triggers.ts"]!.matchAll(/^import \{ (.*) \} from/gm)].flatMap((m) => m[1]!.split(", ").map((x) => x.split(" as ").at(-1)));
    expect(new Set(names).size).toBe(names.length);
    expect(Object.values(a.r.outputs).join("\n")).not.toMatch(/new Triggers|convex-helpers\/server/);
  }, 60_000);
  it("the order that each file of functions loads them in is not one: an item", async () => {
    const other = (a: string, b: string) => `import { v } from "convex/values";\n${IMPORT}import "./${a}";\nimport "./${b}";\n${add("addToo")}`;
    const order = async (files: Record<string, string>) => {
      const a = await app(`loads-${++n}`, `${HEAD}${IMPORT}import "./far";\nimport "./more";\n${add("add")}`, { "registry.ts": REGISTRY, "far.ts": says("far"), "more.ts": says("more"), ...files });
      const differs = Object.keys(holes(await compare(a, [{ fn: "add", kind: "mutation" }]))).length > 0;
      return { differs, items: a.r.findings.filter((f) => /^the triggers on `docs` are registered in 2 files/.test(f.message)) };
    };
    const { differs, items } = await order({ "aa.ts": other("more", "far") });
    expect(differs).toBe(true);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: "manual", message: expect.stringMatching(/ember\/triggers\.ts: more\.ts, far\.ts\)\. It is another one for the functions of b\.ts\./) });
    expect(await order({ "aa.ts": other("far", "more") })).toEqual({ differs: false, items: [] });
  }, 60_000);
  it.each<[how: string, files: Record<string, string>, barrel: RegExp]>([
    ["exported from there", { "registry.ts": REGISTRY + registers(), "barrel.ts": `export { triggers, guarded } from "./registry";\n` }, /^export \{ guarded \} from "\.\/registry";\n$/],
    ["alone, by another name", { "registry.ts": REGISTRY + registers(), "barrel.ts": `export { triggers as all } from "./registry";\nexport { guarded } from "./registry";\n` }, /^\s*export \{ guarded \} from "\.\/registry";\n$/],
    ["imported and exported", { "registry.ts": REGISTRY, "barrel.ts": `import { triggers, guarded } from "./registry";\nexport { guarded, triggers };\n`, "far.ts": FAR.replace("./registry", "./barrel") }, /^import \{ guarded \} from "\.\/registry";\nexport \{ guarded \};\n$/],
    ["in a list of its own file", { "registry.ts": `${REGISTRY.replace("export const triggers", "const triggers")}${registers()}export { triggers };\n`, "barrel.ts": `export * from "./registry";\n` }, /./],
  ])("a file that hands the `Triggers` on goes without it: %s", async (_, files, barrel) => {
    const a = await app(`loads-${++n}`, `${HEAD}import { guarded } from "./barrel";\n${files["far.ts"] ? `import "./far";\n` : ""}${add("add")}`, files);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect(holes(await compare(a, [{ fn: "add", kind: "mutation" }]))).toEqual({});
    expect(a.r.outputs["barrel.ts"] ?? files["barrel.ts"]).toMatch(barrel);
    expect(Object.values(a.r.outputs).join("\n")).not.toMatch(/\btriggers\b(?!\.ts)/);
  }, 60_000);
  it.each<[how: string, files: Record<string, string>]>([
    ["the `Triggers` alone", { "far.ts": `import { Triggers } from "convex-helpers/server/triggers";\nexport const triggers = new Triggers<any>();\n`, "registry.ts": REGISTRY.replace(`import { Triggers } from "convex-helpers/server/triggers";`, `import { triggers } from "./far";`).replace(/export const triggers .*\n/, "") + registers(), "barrel.ts": `export * from "./far";\nexport const MAX = 3;\n` }],
    ["an export of them alone", { "registry.ts": REGISTRY + registers(), "far.ts": `export { triggers } from "./registry";\n`, "barrel.ts": `export * from "./far";\nexport const MAX = 3;\n` }],
  ])("a file that had only that is still a module: %s", async (_, files) => {
    const { r, dir } = await app(`loads-${++n}`, `${HEAD}import { MAX } from "./barrel";\nexport const add = mutation({ args: { id: v.id("docs") }, handler: async () => MAX });\n`, files);
    expect(r.outputs["far.ts"]).toBe("export {};\n");
    const program = ts.createProgram([join(dir, "ember/barrel.ts")], { noEmit: true, skipLibCheck: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler });
    expect(ts.getPreEmitDiagnostics(program, program.getSourceFile(join(dir, "ember/barrel.ts"))).map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))).toEqual([]);
  }, 60_000);
  it("the file that is ember/triggers.ts and one that registers there load each other: an item", () => {
    const at = (files: Record<string, string>) => {
      const dir = join(root, `cycle-${++n}`);
      write(dir, { "convex/schema.ts": SCHEMA, ...files });
      return migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") }).findings.filter((f) => f.code === "triggers-file" && f.severity === "manual");
    };
    const b = `import { v } from "convex/values";\nimport { guarded, triggers } from "./triggers";\n${registers()}`;
    expect(at({ "convex/triggers.ts": REGISTRY, "convex/b.ts": b + add("add") })).toMatchObject([{ file: "b.ts", message: expect.stringContaining("a cycle") }]);
    expect(at({ "convex/triggers.ts": REGISTRY, "convex/b.ts": b.replace("guarded, ", "") })).toEqual([]);
  });
  it("what one reads of its `ctx` decides for the builder there too", async () => {
    const viewer = REGISTRY.replace("customCtx(triggers.wrapDB as any)", `customCtx((ctx: any) => triggers.wrapDB({ ...ctx, viewer: "x" }) as any)`);
    const reads = (what: string) => `import { triggers } from "./registry";\n${registers().replace('"seen in docs"', what)}`;
    const { r } = await app(`loads-${++n}`, `${HEAD}${IMPORT}import "./far";\n${add("add")}`, { "registry.ts": viewer, "far.ts": reads("ctx.viewer") }, true);
    expect(r.outputs["registry.ts"]).toContain(`notMigrated("guarded")`);
    // Who is calling, where a builder gives the triggers another `ctx.auth`.
    const auth = viewer.replace(`viewer: "x"`, "auth: { getUserIdentity: async () => null }");
    const asks = await app(`loads-${++n}`, `${HEAD}${IMPORT}import "./far";\n${add("add")}`, { "registry.ts": auth, "far.ts": reads(`(await ctx.auth.getUserIdentity())?.subject ?? "nobody"`) }, true);
    expect(asks.r.outputs["far.ts"]).toContain("is not migrated yet: it asks who is calling");
  }, 60_000);
});

describe("what a bundle leaves out", () => {
  const FNS = `import { v } from "convex/values";\n${IMPORT}`;
  // Places where a name is a value; `true`: not one of those that are listed, so the item is there though esbuild keeps the import.
  const KEPT: Array<[how: string, text: string, item?: true]> = [
    ["in a function", "export function max() { for (const x of [1]) { if (x > LIMIT) return `${LIMIT}`; } }"],
    ["as a default", "export const max = ({ x = LIMIT } = {}) => x;"],
    ["as a key", "export const max = { [LIMIT]: 1, LIMIT };"],
    ["in a class", "export class Max { static n = LIMIT; [LIMIT] = 1; get x() { return LIMIT as number; } }"],
    ["as an argument with its type", "export const max = Math.max(LIMIT satisfies number, 1);"],
    ["as the default export", "export default LIMIT;"],
    ["in a `switch` in a `try`", "export const max = (x: number) => { try { switch (x) { case LIMIT: return 1; } } catch { return 2; } };"],
    ["in code that never runs", "export const max = () => { if (false) return LIMIT; };"],
    ["in an enum", "export enum Max { A = LIMIT }", true],
    ["in a namespace", "export namespace Max { export const n = LIMIT; }", true],
  ];
  // What esbuild keeps, as the CLI of Convex runs it, is what the codemod says is loaded. What it is not sure of has the item.
  it.each<[how: string, b: string, kept: boolean, config?: { pkg?: object; ts?: object; item?: true }]>([
    ["an import", `${FNS}import "./far";\n${add("add")}`, true],
    ["a type", `${FNS}import { What } from "./far";\nexport const none: What[] = [];\n${add("add")}`, false],
    ["a value that only a type names", `${FNS}import { LIMIT } from "./far";\nexport type Max = typeof LIMIT;\n${add("add")}`, false],
    ["a type, under `verbatimModuleSyntax`", `${FNS}import { LIMIT } from "./far";\nexport type Max = typeof LIMIT;\n${add("add")}`, true, { ts: { verbatimModuleSyntax: true } }],
    ["an import, in a package with no side effects", `${FNS}import "./far";\n${add("add")}`, false, { pkg: { sideEffects: false } }],
    ["what a class that is declared extends", `${FNS}import { Base } from "./far";\nexport declare class Later extends Base {}\n${add("add")}`, false],
    ["what a class extends", `${FNS}import { Base } from "./far";\nexport class Now extends Base {}\n${add("add")}`, true],
    ["what a class implements", `${FNS}import { Base } from "./far";\nexport class Now implements Base {}\n${add("add")}`, false],
    ["the name of a member of an interface", `${FNS}import { LIMIT } from "./far";\nexport interface Kept { [LIMIT]: 1 }\n${add("add")}`, false],
    ["that of an abstract member", `${FNS}import { LIMIT } from "./far";\nexport abstract class Kept { abstract [LIMIT]: number }\n${add("add")}`, false],
    ["that of a declared one", `${FNS}import { LIMIT } from "./far";\nexport class Kept { declare [LIMIT]: number }\n${add("add")}`, false],
    ["that of one without a value", `${FNS}import { LIMIT } from "./far";\nexport class Kept { [LIMIT]?: number }\n${add("add")}`, true, { item: true }],
    ["that of a signature", `${FNS}import { LIMIT } from "./far";\nexport class Kept { [LIMIT](x: string): void; [3](_x: any): void {} }\n${add("add")}`, false],
    ["that of a method", `${FNS}import { LIMIT } from "./far";\nexport class Kept { [LIMIT](): void {} }\n${add("add")}`, true],
    ["a type that is exported again as if it were a value", `${FNS}import { What } from "./far";\nexport { What };\n${add("add")}`, true],
    ["a value, in a package with no side effects", `${FNS}import { LIMIT } from "./far";\nexport const max = LIMIT;\n${add("add")}`, true, { pkg: { sideEffects: false }, item: true }],
    ["one that nothing takes from there", `${FNS}import { LIMIT } from "./far";\nconst max = LIMIT;\n${add("add")}`, false, { pkg: { sideEffects: false } }],
    ...KEPT.map(([how, text, item]): [string, string, boolean, { item?: true }] => [how, `${FNS}import { LIMIT } from "./far";\n${text}\n${add("add")}`, true, item ? { item } : {}]),
  ])("%s", async (how, b, kept, config = {}) => {
    const dir = join(root, how.replace(/\W+/g, "-"));
    const files = { "package.json": JSON.stringify({ name: "library", ...config.pkg }), "convex/tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true, skipLibCheck: true, ...config.ts } }), "convex/schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });\n`, "convex/registry.ts": REGISTRY, "convex/far.ts": FAR, "convex/b.ts": b };
    write(dir, files);
    const { outputFiles } = await build({ entryPoints: [join(dir, "convex/b.ts")], bundle: true, write: false, format: "esm", platform: "browser", external: ["convex", "convex-helpers"], logLevel: "silent" });
    expect(outputFiles[0]!.text.includes("seen in docs")).toBe(kept);
    const { findings } = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    expect(findings.filter((f) => ITEM.test(f.message))).toHaveLength(kept && !config.item ? 0 : 1);
  }, 60_000);
});
