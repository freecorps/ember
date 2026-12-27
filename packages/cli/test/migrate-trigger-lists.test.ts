// The tables of triggers that a loop registers, where they are not written in the loop (src/migrate/table-lists.ts, #240): a list of
// another file, one that is worked out, a condition on the name, and a loop that registers by itself. Each app that converts runs as it
// was written, under convex-helpers, and converted: the same rows, in the same order. What is not known for sure refuses, and the item
// names what is not read.
import { beforeAll, describe, expect, it } from "vitest";
import { app, HEAD } from "./migrate-app.ts";
import { converts, DEFS, NEW } from "./migrate-registry-app.ts";
import { named, reading, READS, REFUSED, says, SHELVES } from "./migrate-trigger-lists-forms.ts";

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
    ["the values of an object", each(`const BY = { a: { to: "docs" }, b: { to: "audit" } } as const;\nconst LIST = Object.values(BY).map(({ to }) => to);`)],
    ["those with a member", each(`const BY = { a: { to: "docs" }, b: { to: "audit" }, c: { to: "gone", old: true } } as const;\nconst LIST = (Object.keys(BY) as (keyof typeof BY)[]).filter((k) => (BY[k] as { old?: boolean }).old !== true && (k as string) !== "d").map((k) => BY[k].to) as ("docs" | "audit")[];`)],
    ["a member of an object that has it", each(`const FIRST = ["docs"] as const;\nconst ALL = { first: FIRST, all: [...FIRST, "audit"], tell: (x: string) => x } as const;\nexport const n = [ALL.all.length, ALL.tell("x")];`, "ALL.all")],
    ["an object with a list that is changed, which no name comes from", each(`const LOOKS = ["a"] as const;\n(LOOKS as unknown as string[]).push("b");\nconst BY = { a: { to: "docs", looks: LOOKS }, b: { to: "audit", looks: LOOKS } } as const;\nconst LIST = Object.values(BY).map((x) => x.to);`)],
    ["a list written there, with a spread", each(`const FIRST = ["docs"] as const;`, `[...FIRST, "audit"] as const`)],
  ])("from %s", async (_, source) => {
    const { a } = await converts(`${NEW}${source}`);
    expect(a.r.outputs["triggers.ts"]).toMatch(/docs: \[docsTrigger\],\n {2}audit: \[auditTrigger\]/);
  }, 60_000);
});

describe("a list that is not known for sure refuses, and the item says what is not read", () => {
  let r: Awaited<ReturnType<typeof app>>["r"];
  beforeAll(async () => {
    const files = [...Object.values(REFUSED).map(([source]) => source), ...Object.values(READS).map(reading)].flatMap((source, i) => [[`f${i}.ts`, `${HEAD}${source.replaceAll('"./k"', `"./k${i}"`).replaceAll('"./self"', `"./f${i}"`)}${DEFS}`], [`k${i}.ts`, SHELVES]]);
    ({ r } = await app("trigger-lists", `${HEAD}export const one = query({ args: {}, handler: async () => 1 });\n`, { ...Object.fromEntries(files), "three.ts": `${HEAD}${reading(`export const all = () => [KINDS.sort(), STOCK.pop(), delete (SHELVES as any).late, STOCK.shift()];\n`)}${DEFS}`, "k.ts": SHELVES, "two.ts": `${HEAD}${NEW}const FIRST = ["docs"] as const;\n(FIRST as unknown as string[]).pop();\nconst stock = () => "audit" as const;\nconst LIST = [...FIRST, stock()] as const;\nfor (const table of LIST) triggers.register(table, ${says("x")});\n${DEFS}`, "../node_modules/guards/lists.d.ts": `export declare const LIST: readonly ["docs", "audit"];\n` }, true));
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
