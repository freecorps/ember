// The tables of triggers that a loop registers, where they are not written in the loop (src/migrate/table-lists.ts, #240): a list of
// another file, one that is worked out, a condition on the name, and a loop that registers by itself. Each app that converts runs as it
// was written, under convex-helpers, and converted: the same rows, in the same order. What is not known for sure refuses, and the item
// names what is not read.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildSync } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { app, HEAD, root } from "./migrate-app.ts";
import { converts, DEFS, NEW } from "./migrate-registry-app.ts";
import { filesOf, named, reading, READS, REFUSED, says, SHELVES, TSCONFIG } from "./migrate-trigger-lists-forms.ts";

const DB = `MutationCtx["db"]`;
/** The same, of `docs` alone. */
const docs = (what: string) => says(what).replace("change.newDoc?.by ?? change.newDoc?.body", 'change.newDoc?.body ?? ""');
/** The list of a file that others read too. */
const FIRST = `export const FIRST = ["docs"] as const;\nexport const NOTED = [...FIRST, "audit"] as const;\nexport type Noted = (typeof NOTED)[number];\nexport const isNoted = (name: string): name is Noted => (NOTED as readonly string[]).includes(name);\n`;
const PACKAGE = { "../shared/package.json": JSON.stringify({ name: "@acme/shared", version: "0.0.0", type: "module", exports: "./index.ts" }), "../shared/index.ts": SHELVES };
const said = (a: { r: { findings: { severity: string; code: string; message: string }[] } }) => a.r.findings.filter((f) => f.severity === "review" && f.code === "trigger" && /^the loop over/.test(f.message)).map((f) => f.message);

describe("the tables of a loop that registers triggers", () => {
  it("in a list of another file, with a spread, that is read elsewhere too", async () => {
    const { text, a } = await converts(`import { isNoted, NOTED, type Noted } from "./lists";\n${NEW}export const size = [NOTED.length, isNoted("docs"), NOTED.map((name) => name.length)];\nfunction tally<T extends Noted>(table: T) { triggers.register(table, ${says("tally")}); }\nfor (const table of NOTED) tally(table);\n`, { "lists.ts": FIRST });
    expect(text).toContain(`export const docsTrigger = tally("docs");\nexport const auditTrigger = trigger(tally("audit"), { nested: false });`);
    expect(said(a)).toEqual(["the loop over `NOTED` became one trigger for each table that it goes over now: docs, audit. The names come from `NOTED` (lists.ts:2). A table that is added there later has no trigger in Ember: write its `export const` here too, and put it in ember/triggers.ts"]);
  }, 60_000);

  it("worked out by a package of the same repository, with a condition on the name, and a helper that is given the ctx whole", async () => {
    const line = `async function line(ctx: { innerDb: ${DB}; scheduler: MutationCtx["scheduler"] }, by: string) { await ctx.innerDb.insert("audit", { by: "s " + by }); }\n`;
    const { text, a } = await converts(`import { type Kind, SHELVES, type Shelf, STOCK } from "@acme/shared";\n${NEW}${line}const rankOf = (shelf: { rank: number }) => shelf.rank;\nexport const rank = (kind: Kind) => { const shelf = SHELVES[kind]; return rankOf(shelf); };\nfunction index<T extends Shelf>(table: T) { triggers.register(table, async (ctx: any, change) => { if (change.operation === "insert") await line(ctx, table); }); }\nfor (const table of STOCK) {\n  // Notes have none.\n  if (table !== "audit") index(table);\n}\ntriggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && change.newDoc.by !== "outer") await ctx.innerDb.insert("audit", { by: "outer" }); });\n`, PACKAGE);
    expect(text).toContain(`// Notes have none.\nexport const docsTrigger = index("docs");\nexport const auditTrigger = trigger(`);
    expect(text).toMatch(/function line\(ctx: TriggerCtx, by: string\)/);
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger\],\n {2}audit: \[auditTrigger\]/);
    expect(said(a)).toEqual([expect.stringMatching(/^the loop over `STOCK` became one trigger for each table that it goes over now: docs\. The names come from `STOCK` \(.*shared\/index\.ts:5\)/)]);
  }, 60_000);

  it("whose triggers the loop registers by itself: a function of the table", async () => {
    const { text, a } = await converts(`${NEW}for (const table of ["docs", "audit"] as const) {\n  // No row goes.\n  triggers.register(table, async (ctx: any, change: any) => {\n    if (change.operation === "update" && table !== "docs") throw new Error(\`\${table} \${change.id} stays\`);\n    if (change.operation === "insert" && change.newDoc.body) await ctx.db.insert("audit", { by: "s " + table });\n  });\n}\n`);
    expect(text).toMatch(/\n\/\/ No row goes\.\nconst triggerOn = \(table: "docs" \| "audit"\) => \(ctx: TriggerCtx, change: any\) => \{[^]*\};\nexport const docsTrigger = triggerOn\("docs"\);\nexport const auditTrigger = triggerOn\("audit"\);/);
    // (The names are written in the loop: there is no other place to add one.)
    expect(said(a)).toEqual([]);
  }, 60_000);
  it("which it is a function of, by names that the file does not have", async () => {
    const { text } = await converts(`import { NOTED } from "./lists";\n${NEW}export const triggerOn = 1;\nfor (const table of NOTED) triggers.register(table, ${says("one")});\nfor (const table of NOTED) if (table === "docs") triggers.register(table, async function (ctx: any, change: any) { if (change.newDoc?.body === "new") await ctx.innerDb.insert("audit", { by: "s two " + table }); });\n`, { "lists.ts": FIRST });
    expect(text).toMatch(/const triggerOn2 = \(table: "docs" \| "audit"\) => \(ctx[^]*const triggerOn3 = \(table: "docs"\) => function \(ctx[^]*export const docsTrigger2 = triggerOn3\("docs"\);/);
  }, 60_000);

  it("in several loops, beside one of its own: they run in the order of Convex", async () => {
    // (Each function is written after what is registered before it.)
    const { text, a, out } = await converts(`import { NOTED } from "./lists";\nimport { STOCK, type Shelf } from "@acme/shared";\n${NEW}const table = "own";\nfunction last(table: Shelf) { triggers.register(table, ${says("last")}); }\ntriggers.register("docs", ${docs("first")});\nfor (const table of STOCK) { if (!(table === "audit")) last2(table); }\nfor (const table of NOTED) triggers.register(table, ${says("mid")});\nfunction last2(table: Shelf) { triggers.register(table, ${says("second")}); }\ntriggers.register("docs", ${docs("fourth")});\nfor (const table of STOCK) last(table);\nexport const all = customMutation(mutation, customCtx(triggers.wrapDB as any))({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return (await ctx.db.query("audit").collect()).map((row: any) => row.by); } } as any);\n`, { "lists.ts": FIRST, ...PACKAGE }, ["add2", "all"]);
    expect(a.r.outputs["triggers.ts"]).toContain("docs: [docsTrigger, docsTrigger2, docsTrigger3, docsTrigger4, docsTrigger5]");
    expect(text).toMatch(/docsTrigger2 = last2\("docs"\)[^]*docsTrigger3 = triggerOn\("docs"\)[^]*docsTrigger5 = last\("docs"\)/);
    const rows = (out.all!.original[1] as { value: string[] }).value.filter((by) => by.startsWith("s"));
    expect(rows).toEqual(["s first own new", "s second docs new", "s mid docs new", "s fourth own new", "s last docs new"]);
  }, 60_000);

  const each = (list: string, of = "LIST") => `${list}\nfor (const table of ${of}) triggers.register(table, ${says("x")});\n`;
  it.each<[form: string, source: string]>([
    ["a `Set`", each(`const LIST = new Set(["docs", "audit"] as const);\nexport const has = (x: any) => LIST.has(x);`)],
    ["the keys of an object, by its values", each(`const RANKS = { docs: 1, audit: 2, gone: 0 } as const;\nconst LIST = Object.entries(RANKS).filter(([, rank]) => rank !== 0).map(([name]) => name as "docs" | "audit");`)],
    ["the keys of an object of objects, by what these have", each(`const BY = { docs: { on: true }, audit: { on: true }, gone: { on: false } } as const;\nconst LIST = Object.entries(BY).filter(([, x]) => x.on).map(([k]) => k as "docs" | "audit");\nexport const also = Object.entries(BY).map((e) => e[0].length);`)],
    ["the values of an object", each(`const BY = { a: { to: "docs" }, b: { to: "audit" } } as const;\nconst LIST = Object.values(BY).map(({ to }) => to);`)],
    ["those with a member", each(`const BY = { a: { to: "docs" }, b: { to: "audit" }, c: { to: "gone", old: true } } as const;\nconst LIST = (Object.keys(BY) as (keyof typeof BY)[]).filter((k) => (BY[k] as { old?: boolean }).old !== true && (k as string) !== "d").map((k) => BY[k].to) as ("docs" | "audit")[];`)],
    ["a member of an object that has it", each(`const FIRST = ["docs"] as const;\nconst ALL = { first: FIRST, all: [...FIRST, "audit"], tell: (x: string) => x } as const;\nexport const n = [ALL.all.length, ALL.tell("x")];`, "ALL.all")],
    ["an object with a list that is changed, which no name comes from", each(`const LOOKS = ["a"] as const;\n(LOOKS as unknown as string[]).push("b");\nconst BY = { a: { to: "docs", looks: LOOKS }, b: { to: "audit", looks: LOOKS } } as const;\nconst LIST = Object.values(BY).map((x) => x.to);`)],
    ["those that a list leaves", `const LIST = ["docs", "audit"] as const;\nconst SKIP = ["audit"] as const;\nfor (const table of LIST) if (!(SKIP as readonly string[]).includes(table)) triggers.register(table, ${says("x")});\nfor (const table of LIST) if ((SKIP as readonly string[]).includes(table)) triggers.register(table, ${says("y")});\n`],
    ["a list written there, with a spread", each(`const FIRST = ["docs"] as const;`, `[...FIRST, "audit"] as const`)],
  ])("from %s", async (_, source) => {
    const { a } = await converts(`${NEW}${source}`);
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger\],\n {2}audit: \[auditTrigger\]/);
  }, 60_000);

  it("in a condition that asks another list, which the item names too", async () => {
    const { a } = await converts(`import { NOTED } from "./lists";\n${NEW}const SKIP = new Set(["audit"]);\nconst KINDS = { docs: { on: true }, audit: { on: false } } as const;\nfor (const table of NOTED) if (!SKIP.has(table)) triggers.register(table, ${says("x")});\nfor (const table of NOTED) {\n  if (KINDS[table].on == true) triggers.register(table, ${says("y")});\n}\n`, { "lists.ts": FIRST });
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger, docsTrigger2\],?\n/);
    expect(said(a)).toEqual([expect.stringMatching(/ now: docs\. The names come from `NOTED` \(lists\.ts:2\)\..* Which of them have it is asked of `SKIP` \(b\.ts:\d+\), and a change there changes nothing here$/), expect.stringMatching(/ Which of them have it is asked of `KINDS` \(b\.ts:\d+\), and a change there changes nothing here$/)]);
  }, 60_000);

  it("of files that name each other's types alone, and of a package whose types and code are one file", async () => {
    const index = `import type { Row } from "./rows";\nimport { type Other } from "./rows";\nexport const FIRST = { docs: 1 } as const;\nexport type Of = Row | Other;\n`;
    await converts(`import { ALL } from "@acme/own/lists";\n${NEW}const LIST = Object.keys(ALL) as (keyof typeof ALL)[];\nfor (const table of LIST) triggers.register(table, ${says("x")});\n`, {
      "../own/package.json": JSON.stringify({ name: "@acme/own", version: "0.0.0", type: "module", exports: { "./*": { types: "./src/*.ts", default: "./src/*.ts" } } }),
      // (Without `verbatimModuleSyntax`, which keeps an import of which only types are named.)
      "../own/tsconfig.json": "{}",
      "../own/src/first.ts": index,
      "../own/src/rows.ts": `import { FIRST } from "./first";\nexport interface Row { of: keyof typeof FIRST }\nexport type Other = string;\nexport const ROWS = { ...FIRST, audit: 2 } as const;\n`,
      "../own/src/lists.ts": `export { ROWS as ALL } from "./rows";\n`,
    });
  }, 60_000);

  // (What has nothing of the list may be another file in Convex: a part of a package, or one of npm that calls `require`.)
  it.each(["the list's own file", "the loop's file"])("where %s loads a file that has another one in its place in Convex", async (by) => {
    const ticks = `import { tick } from "@acme/store/ticks";\nimport { old } from "oldies";\nexport const late = () => [tick, old];\n`;
    const isList = by === "the list's own file";
    const { a } = await converts(`import { NAMES } from "@acme/store/names";\n${isList ? "" : ticks}${NEW}for (const table of NAMES) triggers.register(table, ${says("x")});\n`, {
      "../store/package.json": JSON.stringify({ name: "@acme/store", version: "0.0.0", type: "module", exports: { "./names": "./names.ts", "./ticks": { convex: "./ticks.convex.ts", default: "./ticks.ts" } } }),
      "../store/names.ts": `${isList ? ticks : ""}export const NAMES = ["docs", "audit"] as const;\n`,
      "../store/ticks.ts": "export const tick = 1;\n",
      "../store/ticks.convex.ts": "export const tick = 2;\n",
      "../node_modules/oldies/package.json": JSON.stringify({ name: "oldies", version: "0.0.0", main: "index.js", types: "index.d.ts" }),
      "../node_modules/oldies/index.js": `exports.old = require("./in");\n`,
      "../node_modules/oldies/in.js": "module.exports = 1;\n",
      "../node_modules/oldies/index.d.ts": "export declare const old: number;\n",
    });
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger\],\n {2}audit: \[auditTrigger\]/);
  }, 60_000);

  it("in a file of JavaScript, whose output has no types", async () => {
    const js = (list: string) => `import { Triggers } from "convex-helpers/server/triggers";\n${list}export const triggers = new Triggers();\n`;
    const fn = says("x").replaceAll(": any", "").replace("newDoc?.by", "newDoc?.by");
    const { a } = await converts(`import { triggers } from "./t";\n`, {
      "lists.ts": FIRST,
      "t.js": `${js(`import { NOTED } from "./lists";\n`)}const index = (table) => triggers.register(table, ${fn});\nfor (const table of NOTED) index(table);\nfor (const table of NOTED) if (table === "docs") triggers.register(table, ${fn});\ntriggers.register("docs", async (ctx, change) => { if (change.newDoc?.body === "new") await ctx.innerDb.insert("audit", { by: "s plain" }); });\n`,
    });
    const text = a.r.outputs["t.js"]!;
    expect(text).toMatch(/const triggerOn = \(table\) => \(ctx, change\) => \{[^]*export const docsTrigger3 = \(ctx, change\) => \{/);
    expect(text).not.toMatch(/TriggerCtx|Change<|register/);
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger, docsTrigger2, docsTrigger3\],\n {2}audit: \[auditTrigger\]/);
  }, 60_000);

  it("a list of a module outside the folder that has a copy", async () => {
    const { a } = await converts(`import { NOTED } from "../backend/lists";\n${NEW}for (const table of NOTED) triggers.register(table, ${says("x")});\n`, { "../backend/lists.ts": `import { v } from "convex/values";\nimport { FIRST } from "./first";\nexport const NOTED = [...FIRST, "audit"] as const;\nexport const noted = v.union(...NOTED.map((name) => v.literal(name)));\n`, "../backend/first.ts": `export const FIRST = ["docs"] as const;\n` });
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger\],\n {2}audit: \[auditTrigger\]/);
  }, 60_000);

  it.each([["mts", {}], ["mjs", {}], ["mts", { "t.ts": "export const t = 1;\n" }]] as const)("in a `.%s` file, which its output is imported by (beside %o)", async (end, more) => {
    const of = (fn: string) => (end === "mts" ? fn : fn.replaceAll(": any", ""));
    const { a } = await converts(`import { triggers } from "./t.mjs";\n`, {
      "lists.ts": FIRST,
      ...more,
      [`t.${end}`]: `import { Triggers } from "convex-helpers/server/triggers";\nimport { NOTED } from "./lists";\nexport const triggers = new Triggers${end === "mts" ? "<any>" : ""}();\nfor (const table of NOTED) triggers.register(table, ${of(says("x"))});\ntriggers.register("docs", ${of(docs("plain")).replace("+ table +", '+ "docs" +')});\n`,
    });
    expect(a.r.outputs["triggers.ts"]).toContain('} from "./t.mjs";');
    const out = buildSync({ entryPoints: [join(a.dir, "ember/triggers.ts")], bundle: true, write: false, metafile: true, format: "esm", logLevel: "silent", conditions: ["@freecorps/ember-source"] });
    expect(Object.keys(out.metafile.inputs).filter((f) => f.endsWith(`ember/t.${end}`))).toHaveLength(1);
  }, 60_000);

  it("what a comment says to TypeScript of the code that was there is not said of the output", async () => {
    const wrong = "async (ctx: any, change: { operation: \"insert\"; newDoc: { body: number } }) => { if ((change.newDoc as any)?.body === \"new\") await ctx.innerDb.insert(\"audit\", { by: \"s plain\" }); }";
    const { text } = await converts(`// @ts-expect-error a1: of the registry\nconst triggers: Triggers<any> = new Triggers<any>(1);\nconst LIST = ["docs", "audit"] as const;\ntriggers.register("docs",\n  // @ts-expect-error a2: the type of the change\n  ${wrong});\n/* @ts-expect-error a3 */\ntriggers.register("docs", ${wrong});\nfunction index(table: "docs" | "audit") {\n  // @ts-expect-error a4\n  triggers.register(table, ${wrong});\n}\nfor (const table of LIST) {\n  // @ts-expect-error a5\n  index(table);\n}\nfor (const table of LIST) {\n  // @ts-ignore a6\n  triggers.register(table, ${wrong});\n}\n`);
    expect(text).not.toContain("@ts-expect-error");
    expect(text).toContain("// a1: of the registry\n");
    for (const c of ["// @ts-ignore a2: the type of the change", "/* @ts-ignore a3 */", "// @ts-ignore a4", "// @ts-ignore a5", "// @ts-ignore a6"]) expect(text).toContain(c);
  }, 60_000);

  it("in a file of JavaScript, what is documented as a type is a comment, and a file that was checked is not", async () => {
    const fn = (what: string) => says(what).replaceAll(": any", "");
    const { a } = await converts(`import { triggers } from "./t";\n`, {
      "lists.ts": FIRST,
      "t.js": `// @ts-check\nimport { Triggers } from "convex-helpers/server/triggers";\nimport { NOTED } from "./lists";\n/** @type {Triggers<any, any>} */\nexport const triggers = new Triggers();\n/**\n * Notes it.\n * @param {string} table\n * @returns {void}\n */\nfunction index(table) { triggers.register(table, ${fn("x")}); }\n/** @type {(table: string) => void} */\nconst late = (table) => triggers.register(table, ${fn("y")});\nfor (const table of NOTED) index(table);\nfor (const table of NOTED) late(table);\n/** @type {void} */\ntriggers.register("docs", ${fn("z").replace("+ table +", '+ "docs" +')});\n`,
    });
    const text = a.r.outputs["t.js"]!;
    expect(text).toMatch(/^\/\/ @ts-nocheck\n/);
    expect(text).not.toContain("/**");
    expect(text).toContain("/*\n * Notes it.");
    expect(a.r.findings.filter((f) => /was checked/.test(f.message)).map((f) => [f.file, f.severity])).toEqual([["t.js", "review"]]);
  }, 60_000);

  it("and every comment that is outside the function stays", async () => {
    const { text } = await converts(`${NEW}const LIST = ["docs", "audit"] as const;\nfunction index(table: "docs" | "audit") {\n  // c1\n  triggers.register(/* c2 */ table, // c3\n    /* c4 */ ${says("a")} /* c5 */,\n  ); // c6\n}\nfunction give(table: "docs" | "audit") {\n  return /* i1 */ triggers.register(table, ${says("d")} /* i2 */) /* i3 */; // i4\n}\nfor (const table of LIST) give(table);\nconst make = (table: "docs" | "audit") => /* d1 */ triggers.register(table, /* d2 */ ${says("b")}); // d3\nfor (const table of LIST) { // e1\n  index(table); // e2\n  // e3\n}\nfor (const table of /* f1 */ LIST) {\n  /* f2 */ if (table !== "audit") { // f3\n    make(table);\n  } // f4\n}\nfor (const table of LIST) { // g1\n  triggers.register(table, /* g2 */ ${says("c")}, /* g3 */); // g4\n} // g5\ntriggers.register( // h1\n  "docs", /* h2 */ async (ctx: any, change: any) => { /* h3 */ if (change.newDoc?.body === "new") await ctx.innerDb.insert("audit", { by: "s plain" }); } // h4\n); // h5\n`);
    for (const c of ["c1", "c2", "c3", "c4", "c5", "c6", "d1", "d2", "d3", "e1", "e2", "e3", "f1", "f2", "f3", "f4", "g1", "g2", "g3", "g4", "g5", "h1", "h2", "h3", "h4", "h5", "i1", "i2", "i3", "i4"]) expect([c, text.split(new RegExp(`(?:// |/\\* )${c}\\b`)).length - 1]).toEqual([c, 1]);
  }, 60_000);
});

/** What the codemod says of the triggers of an app with settings of its own; nothing when they convert. (`→ lib/k.ts`: a link to that.) */
let apps = 0;
const ownApp = (b: string, options: object, files: Record<string, string>, head = HEAD): string => {
  const dir = join(root, `own-${++apps}`);
  const all = { "convex/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, allowJs: true, ...options } }), "convex/b.ts": `${head}${b}for (const table of LIST) triggers.register(table, async (ctx: any) => { await ctx.db.get(table); });\n${DEFS}`, ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    if (text.startsWith("→ ")) symlinkSync(join(dir, text.slice(2)), join(dir, path));
    else writeFileSync(join(dir, path), text);
  }
  if (files["px/package.json"]) {
    mkdirSync(join(dir, "node_modules/@acme"), { recursive: true });
    symlinkSync(join(dir, "px"), join(dir, "node_modules/@acme/px"), "dir");
  }
  const r = migrateConvex({ src: join(dir, "convex"), dryRun: true });
  const manual = r.findings.find((f) => f.file === "b.ts" && /not every trigger of its `Triggers`/.test(f.message))?.message;
  expect(/docsTrigger = /.test(r.outputs["b.ts"]!)).toBe(!manual);
  // (No file is left out for an error of the codemod.)
  if (manual) expect(r.outputs["b.ts"]).toContain('notMigrated("guarded")');
  return manual?.split("known for sure: ")[1] ?? (manual ? REFUSES : "");
};
const REFUSES = "(of which the item names no list)";
const LIST = `const LIST = ["docs", "audit"] as const;\n`;
const TWO = `export const LIST = ["docs", "audit"] as const;\n`;
const DOCS = `export const LIST = ["docs"] as const;\n`;
const NODE = { module: "NodeNext", moduleResolution: "NodeNext" };
const px = (exports: object, more: Record<string, string> = {}) => ({ "package.json": JSON.stringify({ name: "own", type: "module" }), "px/package.json": JSON.stringify({ name: "@acme/px", version: "0.0.0", type: "module", exports }), "px/index.ts": TWO, "px/dist/index.js": `export const LIST = ["docs"];\n`, ...more });
const FROM_PX = `import { LIST } from "@acme/px";\n${NEW}`;
const BASE = { module: "ESNext", moduleResolution: "Bundler", baseUrl: "." };
const ALL = `import { ALL } from "constants/tables";\n${NEW}const LIST = Object.keys(ALL) as ("docs" | "audit")[];\n`;
const TABLES = `import { CORE } from "labels";\nexport const ALL = { ...CORE, audit: "Audit" } as const;\n`;
const CORE = `export const CORE = { docs: "Docs" } as const;\n`;

describe("the file that runs, in an app with settings of its own", () => {
  it.each<[form: string, says: RegExp, b: string, options: object, files: Record<string, string>]>([
    ["a package with types under `import`, by the resolution of Node", /px\/index\.ts is read, and \S*px\/dist\/index\.js runs/, FROM_PX, NODE, px({ import: { types: "./index.ts", default: "./dist/index.js" } })],
    ["the same, with other types under `require`", /px\/index\.ts is read, and \S*px\/dist\/index\.js runs/, FROM_PX, NODE, px({ import: { types: "./index.ts", default: "./dist/index.js" }, require: { types: "./index.d.cts", default: "./dist/index.cjs" } }, { "px/index.d.cts": "export declare const LIST: readonly string[];\n", "px/dist/index.cjs": "exports.LIST = [];\n" })],
    ["a package of one file, by the resolution of Node", /^$/, FROM_PX, NODE, px({ import: "./index.ts" })],
    ["a cycle by a folder that is called as a module of Node", /loads this one too/, `import { n } from "./labels";\nexport const m = n;\n${ALL}`, BASE, { "convex/constants/tables.ts": TABLES, "convex/labels.ts": `import { ALL } from "constants/tables";\n${CORE}export const n = () => Object.keys(ALL).length;\n` }],
    ["a file with a twin in such a folder", /constants\/tables\.ts is read, and \S*constants\/tables\.tsx runs/, `import { LIST } from "constants/tables";\n${NEW}`, BASE, { "convex/constants/tables.ts": TWO, "convex/constants/tables.tsx": DOCS }],
    ["such a folder, beside a module of Node", /^$/, `import { EventEmitter } from "events";\nexport const e = EventEmitter;\n${ALL}`, BASE, { "convex/constants/tables.ts": TABLES, "convex/labels.ts": CORE }],
    ["a file that is a link, whose own is changed", /k\.ts is a link to a file in another place/, `import "../lib/set";\nimport { LIST } from "./k";\n${NEW}`, BASE, { "convex/k.ts": "→ lib/k.ts", "lib/k.ts": TWO, "lib/set.ts": `import { LIST } from "./k";\n(LIST as any).pop();\n` }],
    ["a file of a folder that is a link, which another changes by its own path", /k\.ts is read as two files, and is one in Convex/, `import "../set";\nimport { LIST } from "./way/k";\n${NEW}`, BASE, { "convex/way": "→ lib", "lib/k.ts": TWO, "set.ts": `import { LIST } from "./lib/k";\n(LIST as any).pop();\n` }],
    ["a file of a folder that is a link, and has another file beside it", /core\.ts is read, and \S*own\/core\.ts runs/, `import { LIST } from "./way/k";\n${NEW}`, BASE, { "convex/way": "→ own/lib", "own/lib/k.ts": `import { C } from "../core";\nexport const LIST = [...C, "audit"] as const;\n`, "own/core.ts": "export const C = [] as const;\n", "convex/core.ts": `export const C = ["docs"] as const;\n` }],
    ["the same, of a file that is given the list, and is there by its own path too", /core\.ts is read, and \S*own\/core\.ts runs/, `import "./way/mid";\nimport "../own/lib/mid";\n${FROM_PX}`, BASE, px({ ".": "./index.ts" }, { "convex/way": "→ own/lib", "own/lib/mid.ts": `import { LIST } from "@acme/px";\nimport { sizeOf } from "../core";\nsizeOf(LIST);\n`, "own/core.ts": "export const sizeOf = (all: readonly string[]) => all.length;\n", "convex/core.ts": "export const sizeOf = (all: readonly string[]) => all.length;\n" })],
    ["a folder that is a link", /^$/, `import { LIST } from "./way/k";\n${NEW}`, BASE, { "convex/way": "→ lib", "lib/k.ts": TWO }],
  ])("%s", (_, says, b, options, files) => {
    expect(ownApp(b, options, files)).toMatch(says);
  });
  // (`Triggers` is a name that others may have.)
  it.each<[form: string, b: string, files: Record<string, string>]>([
    ["a class of the app over the one of convex-helpers", `import { Triggers as Base } from "convex-helpers/server/triggers";\nclass Triggers extends Base<any> {}\n${LIST}const triggers = new Triggers();\n`, {}],
    ["a package that exports it again", `import { Triggers } from "@acme/px";\n${LIST}${NEW}`, px({ ".": "./index.ts" }, { "px/index.ts": `export { Triggers } from "convex-helpers/server/triggers";\n` })],
  ])("a loop refuses on the `Triggers` of %s", (_, b, files) => {
    const head = HEAD.replace(/^import \{ Triggers \}.*\n/m, "");
    expect(head).not.toBe(HEAD);
    expect(ownApp(b, BASE, files, head)).toBe(REFUSES);
  });
});

describe("a list that is not known for sure refuses, and the item says what is not read", () => {
  let r: Awaited<ReturnType<typeof app>>["r"];
  beforeAll(async () => {
    const rows = [...Object.values(REFUSED).map(([source, , , more]) => [source, more] as const), ...Object.values(READS).map((use) => [reading(use), undefined] as const)];
    const files = rows.flatMap(([source, more], i) => Object.entries(filesOf(i, `${HEAD}${source}${DEFS}`, more)));
    ({ r } = await app("trigger-lists", `${HEAD}export const one = query({ args: {}, handler: async () => 1 });\n`, { ...Object.fromEntries(files), "three.ts": `${HEAD}${reading(`export const all = () => [KINDS.sort(), STOCK.pop(), delete (SHELVES as any).late, STOCK.shift()];\n`)}${DEFS}`, "k.ts": SHELVES, "tsconfig.json": TSCONFIG, "two.ts": `${HEAD}${NEW}const FIRST = ["docs"] as const;\n(FIRST as unknown as string[]).pop();\nconst stock = () => "audit" as const;\nconst LIST = [...FIRST, stock()] as const;\nfor (const table of LIST) triggers.register(table, ${says("x")});\n${DEFS}`, "../node_modules/guards/lists.d.ts": `export declare const LIST: readonly ["docs", "audit"];\n` }, true));
  }, 120_000);
  it.each(Object.entries(REFUSED).map(([form, [, at, why]], i) => [form, `f${i}.ts`, at, why] as const))("%s", (_, file, at, why) => {
    const found = r.findings.filter((f) => f.severity === "manual" && f.file === file && /not every trigger of its `Triggers` was converted/.test(f.message));
    const all = named(found[0]?.message ?? "");
    const cut = at.length > 58 ? at.slice(0, 58) : at;
    expect(all.filter(([text, by]) => text.includes(cut) && why.test(by)), found[0]?.message).toHaveLength(1);
    // Nothing of it is converted: the builder over it refuses every call.
    expect(r.outputs[file]).toMatch(/triggers\.register\(/);
    expect(r.outputs[file]).not.toMatch(/Trigger = /);
  });
  it("up to three uses are named, of all that the list is made of", () => {
    const message = r.findings.find((f) => f.file === "three.ts" && /not every trigger/.test(f.message))!.message;
    expect(message).toContain("Not converted, the first three: `delete (SHELVES as any).late` (three.ts:");
    expect(message).toContain(", so the tables of `for (const table of STOCK)` are not known for sure: it may be changed there; `");
    expect(named(message).map(([text]) => text)).toEqual(["delete (SHELVES as any).late", "KINDS.sort()", "STOCK.pop()"]);
  });
  it("a use that changes the list is named beside what is not read of it", () => {
    const message = r.findings.find((f) => f.file === "two.ts" && /not every trigger/.test(f.message))!.message;
    expect(named(message)).toEqual([["(FIRST as unknown as string[]).pop()", "it may be changed there"], ["stock()", "what a call gives is not worked out"]]);
  });
  it.each(Object.keys(READS).map((use, i) => [use, `f${Object.keys(REFUSED).length + i}.ts`] as const))("but not for a use that changes nothing: %s", (_, file) => {
    expect(r.outputs[file]).toMatch(/export const docsTrigger = index\("docs"\);\nexport const auditTrigger = trigger\(index\("audit"\), \{ nested: false \}\);/);
  });
});
