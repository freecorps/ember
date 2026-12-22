// `ember migrate convex` (#238): a call that may run more than one function (src/migrate/reach.ts). The checker names one
// declaration for `RULES[kind].visible`, a method a subclass overrides or a `let` assigned twice, and another may do I/O:
// without its `await`, `if (!(await rule.visible(...)))` is false for a Promise and the check passes for everyone. Each
// case runs, before and after the conversion, with the function that is not the first: an access check that says no.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, action, type QueryCtx, type MutationCtx, type ActionCtx } from "./_generated/server";
type Doc = { _id: string; open: boolean };
async function item(ctx: QueryCtx, id: string): Promise<Doc | null> {
  return (await ctx.db.get(id as never)) as Doc | null;
}
const open = async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await item(ctx, id))?.open;
`;
/** An entry that reads the database, and one that asks another service. */
const DB = "{ visible: async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await item(ctx, id))?.open }";
const IO = '{ visible: async (ctx: QueryCtx, id: string): Promise<boolean> => (await fetch("https://rules.example/" + id)).ok }';
/** The handler: `gate` is an expression that is false for what the test asks. */
const gate = (e: string, before = "") => `export const see = query({ handler: async (ctx: QueryCtx, { id, kind }: { id: string; kind: "a" | "b" }) => {
  ${before}
  if (!(await ${e})) return "denied";
  return "secret";
} });
`;

let seq = 0;
function snippet(text: string): MigrateResult {
  const dir = join(TMP, `migrate-reach-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), HEAD + text);
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
type Handler = (ctx: unknown, args: unknown) => unknown;
/** Runs `see` with a database that answers as Convex's (a Promise) or as Ember's, and a service that says no. */
async function run(source: string, sync: boolean, asked: string[]): Promise<unknown> {
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: { see?: Handler } = {};
  const builder = (d: { handler: Handler } | Handler) => (typeof d === "function" ? d : d.handler);
  new Function("exports", "require", "fetch", js)(exports, () => ({ query: builder, action: builder }), (url: string) => (asked.push(url), Promise.resolve({ ok: false })));
  const get = () => ({ _id: "x", open: true });
  return await exports.see!({ db: { get: sync ? get : () => Promise.resolve(get()) } }, { id: "x", kind: "b" });
}
const handlerFinding = (r: MigrateResult) => r.findings.find((f) => f.severity === "manual" && f.code === "async-handler")?.message ?? "";

describe("a call that may run a function with I/O keeps its await", () => {
  const SEVERAL = /which may run more than one function \(a\.ts:\d+/;
  const STAYS: Record<string, [code: string, why: RegExp]> = {
    "an entry of a record": [`const RULES = { a: ${DB}, b: ${IO} };\n${gate("RULES[kind].visible(ctx, id)")}`, SEVERAL],
    "an entry held in a const": [`const RULES = { a: ${DB}, b: ${IO} };\n${gate("rule.visible(ctx, id)", "const rule = RULES[kind];")}`, SEVERAL],
    "one of two objects": [`const A = ${DB};\nconst B = ${IO};\n${gate("rule.visible(ctx, id)", 'const rule = kind === "a" ? A : B;')}`, SEVERAL],
    "an object with a method": [`const A = { async visible(ctx: QueryCtx, id: string) { return !!(await item(ctx, id))?.open; } };\nconst B = ${IO};\n${gate('(kind === "a" ? A : B).visible(ctx, id)')}`, SEVERAL],
    "a `let` object": [`const A = ${DB};\nconst B = ${IO};\n${gate("rule.visible(ctx, id)", 'let rule = A;\n  if (kind === "b") rule = B;')}`, SEVERAL],
    "a `let` function": [gate("visible(id)", 'let visible = async (id: string) => await open(ctx, id);\n  if (kind === "b") visible = async (id: string) => (await fetch(id)).ok;'), SEVERAL],
    "a field written later": [`const A = ${DB};\nA.visible = async (_ctx, id) => (await fetch(id)).ok;\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "a field written under a computed name": [`const A = ${DB};\nfor (const k of ["visible"] as const) A[k] = async (_ctx, id) => (await fetch(id)).ok;\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "a field written through `any`": [`const A = ${DB};\n(A as any).visible = async (_ctx: unknown, id: string) => (await fetch(id)).ok;\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "Object.assign": [`const A = ${DB};\nObject.assign(A, ${IO});\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "a field of a nested object, replaced": [`const LIB = { rules: ${DB} };\nLIB.rules = ${IO};\n${gate("LIB.rules.visible(ctx, id)")}`, SEVERAL],
    "a parameter with the type of another object": [`const A = ${DB};\nasync function see1(ctx: QueryCtx, rule: typeof A, id: string) {\n  return await rule.visible(ctx, id);\n}\n${gate(`see1(ctx, ${IO}, id)`)}`, SEVERAL],
    "a method a subclass overrides": [
      `class Base {\n  async visible(ctx: QueryCtx, id: string) { return !!(await item(ctx, id))?.open; }\n}\nclass Remote extends Base {\n  async visible(_ctx: QueryCtx, id: string) { return (await fetch(id)).ok; }\n}\nasync function see1(ctx: QueryCtx, rule: Base, id: string) {\n  return await rule.visible(ctx, id);\n}\n${gate("see1(ctx, new Remote(), id)")}`,
      SEVERAL,
    ],
    "`this.visible()`, overridden": [
      `class Base {\n  async visible(ctx: QueryCtx, id: string) { return !!(await item(ctx, id))?.open; }\n  async check(ctx: QueryCtx, id: string) { return await this.visible(ctx, id); }\n}\nclass Remote extends Base {\n  async visible(_ctx: QueryCtx, id: string) { return (await fetch(id)).ok; }\n}\n${gate("new Remote().check(ctx, id)")}`,
      SEVERAL,
    ],
    "an abstract method": [`abstract class Base {\n  abstract visible(ctx: QueryCtx, id: string): Promise<boolean>;\n}\nclass Remote extends Base {\n  async visible(_ctx: QueryCtx, id: string) { return (await fetch(id)).ok; }\n}\n${gate("rule.visible(ctx, id)", "const rule: Base = new Remote();")}`, /`visible` \(a\.ts:8\), whose declaration has no body/],
    "overloads: the body decides": [`function visible(ctx: QueryCtx, id: string): Promise<boolean>;\nfunction visible(ctx: QueryCtx, id: string, deep: boolean): Promise<boolean>;\nasync function visible(_ctx: unknown, id: string, _deep?: boolean) { return (await fetch(id)).ok; }\n${gate("visible(ctx, id)")}`, /`visible` \(a\.ts:9\), an async function/],
    "an interface with two implementations": [`interface Rule { visible(ctx: QueryCtx, id: string): Promise<boolean> }\nconst A: Rule = ${DB};\nconst B: Rule = ${IO};\n${gate('(kind === "a" ? A : B).visible(ctx, id)')}`, /a Promise \(Promise<boolean>\)/],
    "a default parameter": [`async function see1(ctx: QueryCtx, id: string, visible = open) {\n  return await visible(ctx, id);\n}\n${gate("see1(ctx, id, async (_ctx, id) => (await fetch(id)).ok)")}`, /a Promise \(Promise<boolean>\)/],
  };
  for (const [name, [code, why]] of Object.entries(STAYS))
    it(name, async () => {
      const r = snippet(code);
      const [was, is]: [string[], string[]] = [[], []];
      expect(await run(HEAD + code, false, was)).toBe("denied");
      expect(await run(r.outputs["a.ts"]!, true, is)).toBe("denied");
      expect(is).toEqual(was);
      expect(is).toHaveLength(1);
      expect(r.outputs["a.ts"]).toMatch(/export const see = query\(\{ handler: async \(/);
      expect(handlerFinding(r)).toMatch(why);
    });

  it("an interface that extends an ActionCtx too, in any of its declarations, is an action's", () => {
    const r = snippet("interface Both extends QueryCtx {}\ninterface Both extends ActionCtx {}\nexport async function load(ctx: Both, id: string) {\n  return await ctx.db.get(id as never);\n}\n");
    expect(r.outputs["a.ts"]).toContain("export async function load(ctx: Both, id: string) {\n  return await ctx.db.get(");
  });

  it("an id of either system table has no one method", () => {
    const r = snippet('type Id<T extends string> = string & { __tableName: T };\nexport const f = query({ handler: async (ctx, { id }: { id: Id<"_storage"> | Id<"_scheduled_functions"> }) => await ctx.db.system.get(id) });\n');
    expect(r.outputs["a.ts"]).toContain("ctx.db.system.get(id)");
    expect(r.findings.map((f) => `${f.severity} ${f.code}`)).toContain("manual system-table");
  });
});

describe("a call that certainly runs one function converts, whatever else has the name", () => {
  const OTHER = `export const OTHER = ${IO};\n`;
  const CONVERTS: Record<string, string> = {
    "a const object": `${OTHER}const A = ${DB};\n${gate("A.visible(ctx, id)")}`,
    "a const of it, frozen": `${OTHER}const A = Object.freeze(${DB});\n${gate("rule.visible(ctx, id)", "const rule = A;")}`,
    "a nested object": `${OTHER}const LIB = { rules: ${DB} };\n${gate("LIB.rules.visible(ctx, id)")}`,
    "an object a helper returns": `${OTHER}function rules(ctx: QueryCtx) {\n  return { visible: async (id: string) => !!(await item(ctx, id))?.open };\n}\n${gate("rules(ctx).visible(id)")}`,
    "a new instance": `${OTHER}class Rule {\n  async visible(ctx: QueryCtx, id: string) { return !!(await item(ctx, id))?.open; }\n}\nclass Remote extends Rule {\n  async visible(_ctx: QueryCtx, id: string) { return (await fetch(id)).ok; }\n}\nexport const remote = new Remote();\n${gate("rule.visible(ctx, id)", "const rule = new Rule();")}`,
    "a static method, and the instance it makes": `${OTHER}class Remote {\n  static async load(_ctx: any) { return (await fetch("x")) as any; }\n  async visible(_ctx: any, id: any) { return (await fetch(id)).ok; }\n}\nexport const remote = Remote;\nclass Rule {\n  static async load(ctx: QueryCtx, id: string) {\n    if (!(await item(ctx, id))) return null;\n    return new Rule();\n  }\n  async visible(ctx: any, id: any) { return !!(await item(ctx, id))?.open; }\n}\n${gate("rule!.visible(ctx, id)", "const rule = await Rule.load(ctx, id);")}`,
    "objects of another shape": `export const trap = { set: (obj: any, prop: any, value: any) => { obj[prop] = value; return Reflect.set(obj, prop, value); } };\nexport const OTHER = { visible: true, label: "x" };\nexport const MORE = { visible: async (n: number[]) => (await fetch(String(n))).status };\nconst A = ${DB};\nasync function see1(ctx: QueryCtx, rule: typeof A, id: string) {\n  return await rule.visible(ctx, id);\n}\n${gate("see1(ctx, A, id)")}`,
    "overloads": `function visible(ctx: QueryCtx, id: string): Promise<boolean>;\nfunction visible(ctx: QueryCtx, id: string, deep: boolean): Promise<boolean>;\nasync function visible(ctx: QueryCtx, id: string, _deep?: boolean) { return !!(await item(ctx, id))?.open; }\n${gate("visible(ctx, id)")}`,
  };
  for (const [name, code] of Object.entries(CONVERTS))
    it(name, async () => {
      const r = snippet(code);
      expect(await run(HEAD + code, false, [])).toBe("secret");
      expect(await run(r.outputs["a.ts"]!, true, [])).toBe("secret");
      expect(r.outputs["a.ts"]).toContain("export const see = query({ handler: (ctx: QueryCtx");
      expect(handlerFinding(r)).toBe("");
      if (name === "overloads") expect(r.outputs["a.ts"]).toContain("function visible(ctx: QueryCtx, id: string): boolean;\nfunction visible(ctx: QueryCtx, id: string, deep: boolean): boolean;\nfunction visible(");
    });
});
