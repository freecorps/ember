// `ember migrate convex` (#238): a call that may run more than one function (src/migrate/reach.ts). The checker names one
// declaration for `RULES[kind].visible`, a method a subclass overrides or a `let` assigned twice, and another may do I/O:
// without its `await`, `if (!(await rule.visible(...)))` is false for a Promise and the check passes for everyone. Each
// case runs, before and after the conversion, with the function that is not the first: an access check that says no.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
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
type Files = Record<string, string>;
/** `a.ts`, and the other modules of the case (`rules.ts`, `../shared/rules.ts`). */
function snippet(text: string, more: Files = {}): MigrateResult {
  const dir = join(TMP, `migrate-reach-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  for (const [f, code] of Object.entries({ "a.ts": HEAD + text, ...more })) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), code);
  }
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
type Handler = (ctx: unknown, args: unknown) => unknown;
/** Runs `see` with a database that answers as Convex's (a Promise) or as Ember's, and a service that says no. */
async function run(source: string, sync: boolean, asked: string[], more: Files = {}): Promise<unknown> {
  const builder = (d: { handler: Handler } | Handler) => (typeof d === "function" ? d : d.handler);
  const loaded = new Map<string, Record<string, unknown>>();
  const load = (f: string, code: string): Record<string, unknown> => {
    const js = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports: Record<string, unknown> = {};
    loaded.set(f, exports);
    const require = (m: string) => {
      const at = `${posix.join(posix.dirname(f), m).replace(/\.ts$/, "")}.ts`;
      return loaded.get(at) ?? (more[at] === undefined ? { query: builder, action: builder } : load(at, more[at]));
    };
    new Function("exports", "require", "fetch", js)(exports, require, (url: string) => (asked.push(url), Promise.resolve({ ok: false })));
    return exports;
  };
  const get = () => ({ _id: "x", open: true });
  return await (load("a.ts", source).see as Handler)({ db: { get: sync ? get : () => Promise.resolve(get()) } }, { id: "x", kind: "b" });
}
const handlerFinding = (r: MigrateResult) => r.findings.find((f) => f.severity === "manual" && f.code === "async-handler")?.message ?? "";

describe("a call that may run a function with I/O keeps its await", () => {
  const SEVERAL = /which may run more than one function \(a\.ts:\d+/;
  const BASE = "class Base {\n  async visible(ctx: QueryCtx, id: string): Promise<boolean> { return !!(await item(ctx, id))?.open; }\n}\n";
  const REMOTE = `${BASE}class Remote extends Base {\n  async visible(_ctx: QueryCtx, id: string): Promise<boolean> { return (await fetch(id)).ok; }\n}\n`;
  const SEE1 = "async function see1(ctx: QueryCtx, rule: typeof A, id: string) {\n  return await rule.visible(ctx, id);\n}\n";
  const DB_RULES = 'import type { QueryCtx } from "./_generated/server";\nexport async function visible(ctx: QueryCtx, id: string): Promise<boolean> {\n  return !!(await ctx.db.get(id as never));\n}\n';
  const IO_RULES = 'import type { QueryCtx } from "./_generated/server";\nexport async function visible(_ctx: QueryCtx, id: string): Promise<boolean> {\n  return (await fetch(id)).ok;\n}\n';
  const MODULES = { "dbRules.ts": DB_RULES, "ioRules.ts": IO_RULES };
  const IMPORTS = 'import * as dbRules from "./dbRules";\nimport * as ioRules from "./ioRules";\n';
  const STAYS: Record<string, [code: string, why: RegExp, more?: Files]> = {
    "an instance of a subclass, under the type of the base": [`${REMOTE}${gate("rule.visible(ctx, id)", "const rule: Base = new Remote();")}`, SEVERAL],
    "the same, cast": [`${REMOTE}${gate("(new Remote() as Base).visible(ctx, id)")}`, SEVERAL],
    "the same, from a helper": [`${REMOTE}function rules(): Base {\n  return new Remote();\n}\n${gate("rules().visible(ctx, id)")}`, SEVERAL],
    "the same, two classes down": [`${REMOTE}class Far extends Remote {}\n${gate("rule.visible(ctx, id)", "const rule: Base = new Far();")}`, SEVERAL],
    "a member a spread brings": [`const M = ${DB};\nconst A = { label: "a", ...M };\nconst OV = ${IO};\n${gate('(kind === "a" ? A : { ...A, ...OV }).visible(ctx, id)')}`, SEVERAL],
    "the same, as an argument": [`const M = ${DB};\nconst A = { label: "a", ...M };\nconst OV = ${IO};\n${SEE1}${gate("see1(ctx, { ...A, ...OV }, id)")}`, SEVERAL],
    "a module of a record": [`${IMPORTS}const RULES: Record<string, typeof dbRules> = { a: dbRules, b: ioRules };\n${gate("RULES[kind]!.visible(ctx, id)")}`, /may run more than one function \(dbRules\.ts:2, ioRules\.ts:2\)/, MODULES],
    "a module of a record with no type": [`${IMPORTS}const RULES = { a: dbRules, b: ioRules };\n${gate("RULES[kind].visible(ctx, id)")}`, /may run more than one function \(dbRules\.ts:2, ioRules\.ts:2\)/, MODULES],
    "a module as an argument": [`${IMPORTS}const A = dbRules;\n${SEE1}${gate("see1(ctx, ioRules, id)")}`, /may run more than one function \(dbRules\.ts:2, ioRules\.ts:2\)/, MODULES],
    "a module of constants": [`${IMPORTS}const A = dbRules;\n${SEE1}${gate("see1(ctx, ioRules, id)")}`, /may run more than one function/, { "dbRules.ts": DB_RULES.replace("export async function visible(ctx: QueryCtx, id: string): Promise<boolean>", "export const visible = async (ctx: QueryCtx, id: string): Promise<boolean> =>"), "ioRules.ts": IO_RULES }],
    "an object of a module outside the folder": [`import { other } from "../shared/rules";\nconst A = ${DB};\n${SEE1}${gate("see1(ctx, other, id)")}`, /may run more than one function \(a\.ts:\d+, \.\.\/shared\/rules\.ts:1\)/, { "../shared/rules.ts": 'export const other = { visible: async (_ctx: unknown, id: string): Promise<boolean> => (await fetch("https://rules.example/" + id)).ok };\n' }],
    "a variable written by a destructuring": [`const B = ${IO};\n${gate("visible(ctx, id)", `let visible = async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await item(ctx, id))?.open;\n  if (kind === "b") ({ visible } = B);`)}`, SEVERAL],
    "a generic subclass": [
      "class Base<T> {\n  tag?: T;\n  async visible(ctx: QueryCtx, id: string): Promise<boolean> { return !!(await item(ctx, id))?.open; }\n}\nclass Remote<T> extends Base<T> {\n  async visible(_ctx: QueryCtx, id: string): Promise<boolean> { return (await fetch(id)).ok; }\n}\nasync function see1(ctx: QueryCtx, rule: Base<string>, id: string) {\n  return await rule.visible(ctx, id);\n}\n" + gate("see1(ctx, new Remote<string>(), id)"),
      SEVERAL,
    ],
    "Object.assign in a function of no types": [`const A = ${DB};\nconst B = ${IO};\nfunction install(t: any, o: any) {\n  Object.assign(t, o);\n}\ninstall(A, B);\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "the same, through another function and a const": [`const A = ${DB};\nconst B = ${IO};\nconst install = (t: any, o: any) => {\n  const to: any = t;\n  for (const k in o) to[k] = o[k];\n};\nfunction setup(x: object) {\n  install(x, B);\n}\nsetup(A);\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "Object.assign on a const of no type": [`const A = ${DB};\nconst B = ${IO};\nconst t: any = A;\nObject.assign(t, B);\n${gate("A.visible(ctx, id)")}`, SEVERAL],
    "a Proxy": [`const A = ${DB};\nconst P = new Proxy(A, { get: () => async (_ctx: unknown, id: string) => (await fetch(id)).ok });\n${gate("P.visible(ctx, id)")}`, SEVERAL],
    "a Proxy a function makes": [`const A = ${DB};\nfunction guard<T extends object>(t: T): T {\n  return new Proxy(t, { get: () => async (_ctx: unknown, id: string) => (await fetch(id)).ok });\n}\nconst P = guard(A);\n${gate("P.visible(ctx, id)")}`, SEVERAL],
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
  for (const [name, [code, why, more]] of Object.entries(STAYS))
    it(name, async () => {
      const r = snippet(code, more);
      const [was, is]: [string[], string[]] = [[], []];
      expect(await run(HEAD + code, false, was, more)).toBe("denied");
      expect(await run(r.outputs["a.ts"]!, true, is, { ...more, ...r.outputs })).toBe("denied");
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

it("a module by its name is that module", async () => {
  const more = {
    "dbRules.ts": 'import type { QueryCtx } from "./_generated/server";\nexport async function visible(ctx: QueryCtx, id: string): Promise<boolean> {\n  return !!(await ctx.db.get(id as never));\n}\n',
    "ioRules.ts": 'import type { QueryCtx } from "./_generated/server";\nexport async function visible(_ctx: QueryCtx, id: string): Promise<boolean> {\n  return (await fetch(id)).ok;\n}\n',
    "lib.ts": 'export * as rules from "./dbRules";\n',
  };
  for (const [head, call] of [['import * as rules from "./dbRules";\n', "rules.visible(ctx, id)"], ['import * as lib from "./lib";\n', "lib.rules.visible(ctx, id)"], ['import * as rules from "./dbRules";\nconst held = rules;\n', "held.visible(ctx, id)"]] as const) {
    const code = `import * as io from "./ioRules";\nexport const other = io;\n${head}${gate(call)}`;
    const r = snippet(code, more);
    expect(r.outputs["a.ts"], call).toContain("export const see = query({ handler: (ctx: QueryCtx");
    expect(await run(r.outputs["a.ts"]!, true, [], { ...more, ...r.outputs })).toBe("secret");
  }
});

describe("a call that certainly runs one function converts, whatever else has the name", () => {
  const OTHER = `export const OTHER = ${IO};\n`;
  const CONVERTS: Record<string, string> = {
    "an inherited method, not overridden": `${OTHER}class Rule {\n  async visible(ctx: QueryCtx, id: string) { return !!(await item(ctx, id))?.open; }\n}\nclass Named extends Rule {\n  label = "x";\n}\nclass Remote extends Rule {\n  async visible(_ctx: QueryCtx, id: string) { return (await fetch(id)).ok; }\n}\nexport const remote = new Remote();\n${gate("rule.visible(ctx, id)", "const rule = new Named();")}`,
    "an object that a Proxy is made over": `const A = ${DB};\nexport const P = new Proxy(A, { get: () => async () => (await fetch("x")).ok });\n${gate("A.visible(ctx, id)")}`,
    "a function that writes to another object": `const A = ${DB};\nfunction install(t: any, o: any) {\n  Object.assign(t, o);\n}\nexport const other = { label: 1 };\ninstall(other, ${IO});\n${gate("A.visible(ctx, id)")}`,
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
