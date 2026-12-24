// Triggers that Convex did not load (#642), and those of several files: one registered in a file that the function's own file does not import ran for none of its
// writes, and in Ember it runs for all. Each app runs as it was written, under convex-helpers, and converted.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build } from "esbuild";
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
const FAR = `import { triggers } from "./registry";\nexport const LIMIT = 3;\nexport type What = { what: string };\n${registers()}`;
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
  const root = join(TMP, `migrate-loads-${process.pid}`);
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const FNS = `import { v } from "convex/values";\n${IMPORT}`;
  // What esbuild keeps, as the CLI of Convex runs it, is what the codemod says is loaded.
  it.each<[how: string, b: string, kept: boolean, config?: { pkg?: object; ts?: object }]>([
    ["an import", `${FNS}import "./far";\n${add("add")}`, true],
    ["a type", `${FNS}import { What } from "./far";\nexport const none: What[] = [];\n${add("add")}`, false],
    ["a value that only a type names", `${FNS}import { LIMIT } from "./far";\nexport type Max = typeof LIMIT;\n${add("add")}`, false],
    ["a type, under `verbatimModuleSyntax`", `${FNS}import { LIMIT } from "./far";\nexport type Max = typeof LIMIT;\n${add("add")}`, true, { ts: { verbatimModuleSyntax: true } }],
    ["an import, in a package with no side effects", `${FNS}import "./far";\n${add("add")}`, false, { pkg: { sideEffects: false } }],
    ["a value, in a package with no side effects", `${FNS}import { LIMIT } from "./far";\nexport const max = LIMIT;\n${add("add")}`, true, { pkg: { sideEffects: false } }],
  ])("%s", async (how, b, kept, config = {}) => {
    const dir = join(root, how.replace(/\W+/g, "-"));
    const files = { "package.json": JSON.stringify({ name: "library", ...config.pkg }), "convex/tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true, skipLibCheck: true, ...config.ts } }), "convex/schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });\n`, "convex/registry.ts": REGISTRY, "convex/far.ts": FAR, "convex/b.ts": b };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    convexGenerated(dir);
    const { outputFiles } = await build({ entryPoints: [join(dir, "convex/b.ts")], bundle: true, write: false, format: "esm", platform: "browser", external: ["convex", "convex-helpers"], logLevel: "silent" });
    expect(outputFiles[0]!.text.includes("seen in docs")).toBe(kept);
    const { findings } = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    expect(findings.filter((f) => ITEM.test(f.message))).toHaveLength(kept ? 0 : 1);
  }, 60_000);
});
