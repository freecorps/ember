// `ember migrate convex` (#245): what a module keeps, and is the same for every tenant that asks: a `let` that only tests write, a
// number that is made once of a constant list of the module, a key of the environment, and what a package made, given to a package
// that is given nothing else. Each beside the ways to write it where it may not be: those have an item.
import { describe, expect, it } from "vitest";
import { type Files, migrateFiles, onConvex, onEmber } from "./migrate-oracle.ts";

const Q = 'import { query, action, type QueryCtx } from "./_generated/server";\n';
/** A query that reads a row, and gives `what`. */
const see = (what: string) => `export const see = query({ args: {}, handler: async (ctx: QueryCtx, { id }: { id: string }) => { const row = (await ctx.db.get(id as any)) as { open: boolean } | null; return [row?.open, ${what}]; } });\n`;
/** The items about what a module keeps. */
const kept = (files: Files): string[] => migrateFiles(files).findings.filter((f) => f.code === "module-state").map((f) => `${f.severity}: ${f.message}`);
type Rows = Record<string, Files>;
const converts = (rows: Rows) => it.each(Object.entries(rows))("%s", (_name, files) => expect(kept(files)).toEqual([]));
const stays = (rows: Rows) => it.each(Object.entries(rows))("%s", (_name, files) => expect(kept(files).filter((x) => x.startsWith("manual"))).not.toEqual([]));

describe("a `let` that only tests write", () => {
  const LAMP = (set = "export function setLamp(f: (() => number) | null) { lamp = f; }", lamp = "let lamp: (() => number) | null = null;") => `${lamp}\n${set}\nexport const light = (): number => (lamp ? lamp() : 7);\n`;
  const app = (lamp: string, more = "", files: Files = {}): Files => ({ "lamp.ts": lamp, "b.ts": `${Q}import { light } from "./lamp";\n${more}\n${see("light()")}`, "b.test.ts": 'import { test } from "vitest";\nimport { setLamp } from "./lamp";\ntest("x", () => { setLamp(() => 1); setLamp(null); });\n', ...files });
  converts({
    "by a function that a test calls": app(LAMP()),
    "by one that nothing calls": app(LAMP(), "", { "b.test.ts": "export {};\n" }),
    "by an arrow function": app(LAMP("export const setLamp = (f: (() => number) | null): void => { lamp = f; };")),
    "by one that `test.setup.ts` calls": app(LAMP(), "", { "test.setup.ts": 'import { setLamp } from "./lamp";\nexport const setup = () => setLamp(() => 1);\n' }),
    "a list": { "b.ts": `${Q}type Rule = { name: string };\nconst RULES: readonly Rule[] = [{ name: "a" }];\nlet extra: readonly Rule[] = [];\nexport function setExtra(r?: readonly Rule[]) { extra = r ?? []; }\n${see("[...RULES, ...extra].map((r) => r.name)")}` },
  });
  stays({
    "a deployed file calls it": app(LAMP(), 'import { setLamp } from "./lamp";\nexport const dim = action({ args: {}, handler: async () => { setLamp(() => 2); } });'),
    "a deployed file that only imports it": app(LAMP(), 'import { setLamp } from "./lamp";'),
    "one that hands it on as a value": app(LAMP(), 'import { setLamp } from "./lamp";\nexport const LAMPS = { setLamp };'),
    "one that gives it another name": app(LAMP(), 'export { setLamp as dim } from "./lamp";'),
    "one that gives out all of the module": app(LAMP(), 'export * from "./lamp";'),
    "one that takes a member by a key": app(LAMP(), 'import * as all from "./lamp";\nexport const dim = action({ args: {}, handler: async (_ctx, { by }: { by: string }) => { (all as any)[by](() => 2); } });'),
    "one that loads the module later": app(LAMP(), 'export const dim = action({ args: {}, handler: async () => { const all: any = await import("./lamp"); all["set" + "Lamp"](() => 2); } });'),
    "a file beside the functions, that they import": app(LAMP(), 'import { dim } from "../lib/dim";\nexport const dimmed = action({ args: {}, handler: async () => dim() });', { "../lib/dim.ts": 'import { setLamp } from "../convex/lamp";\nexport const dim = () => setLamp(() => 2);\n' }),
    "a test that the app imports": app(LAMP(), 'import { dim } from "./dim.test";\nexport const dimmed = action({ args: {}, handler: async () => dim() });', { "dim.test.ts": 'import { setLamp } from "./lamp";\nexport const dim = () => setLamp(() => 2);\n' }),
    "a function of its module calls it": app(LAMP("export function setLamp(f: (() => number) | null) { lamp = f; }\nexport function dim() { setLamp(() => 2); }"), 'import { dim } from "./lamp";\nexport const dimmed = action({ args: {}, handler: async () => dim() });'),
    "the default export": app(LAMP("export default function setLamp(f: (() => number) | null) { lamp = f; }"), "", { "b.test.ts": "export {};\n" }),
    "another function writes it too": app(LAMP("export function setLamp(f: (() => number) | null) { lamp = f; }\nexport function dim() { lamp = () => 2; }"), 'import { dim } from "./lamp";\nexport const dimmed = action({ args: {}, handler: async () => dim() });'),
    "it is a Convex function": app(LAMP('import { action } from "./_generated/server";\nexport const setLamp = action({ args: {}, handler: async () => { lamp = () => 2; } });').replace(/^(let.*)\n(import.*)\n/, "$2\n$1\n"), "", { "b.test.ts": "export {};\n" }),
  });
});

describe("a number that is made once of a constant list", () => {
  interface Parts { spec: string; lists: string; measure: string; more: string; kept: string; ask: string; use: string }
  const app = (p: Partial<Parts> = {}): Files => {
    const { spec, lists, measure, more, kept, ask, use } = {
      spec: "let size: number | undefined; return { name: spec.name, size: () => (size ??= JSON.stringify({ name: spec.name, about: spec.about }).length) };",
      lists: 'const READS = [defineRule({ name: "a", about: "b" }), defineRule({ name: "c", about: "dd" })];\nconst WRITES = [defineRule({ name: "e", about: "f" })];',
      measure: "const measure = () => [...READS, ...WRITES].reduce((sum, r) => sum + r.size(), 0) + guide(true).length;",
      more: "", kept: "let measured: number | undefined;", ask: "export function baseSize() { return (measured ??= measure()); }", use: "baseSize()", ...p };
    return { "a.ts": `${Q}interface Rule { name: string; size: () => number }
function defineRule(spec: { name: string; about: string }): Rule { ${spec} }
${lists}
const guide = (strict: boolean) => ["one", strict ? "two" : "three"].join("\\n");
${measure}
${more}
${kept}
${ask}
${see(`${use}, READS.map((r) => r.name)`)}` };
  };
  const by = (fn: string, given = "") => ({ measure: `const measure = () => [...READS, ...WRITES].${fn}${given};` });
  const rows: Rows = {
    "by the members of all in it": app(),
    "a text": app({ measure: 'const measure = () => READS.reduce((all, r) => all + r.name, "");', kept: "let measured: string | undefined;" }),
    "by a function with a block": app({ measure: "function measure() { const all = [...READS, ...WRITES]; const n = all.reduce((sum, r) => { return sum + r.size(); }, 0); return n + guide(false).length; }" }),
    "of a size that is made each time": app({ spec: "return { name: spec.name, size: () => spec.about.length };" }),
  };
  converts(rows);
  it.each(Object.entries(rows))("answers the same: %s", async (_name, files) => expect(await onEmber({ ...files, ...migrateFiles(files).outputs })).toEqual(await onConvex(files)));
  // (A sum that begins with one of the list is no number for sure: the list is frozen, which is said.)
  it("`reduce` without a first value", () => expect(migrateFiles(app({ ...by("reduce((sum: any, r: any) => sum + r.size())"), kept: "let measured: any;" })).findings.map((f) => f.code)).toContain("frozen-constant"));
  stays({
    "a list that a call adds to": app({ more: 'export const add = action({ args: {}, handler: async (_ctx, { about }: { about: string }) => { WRITES.push(defineRule({ name: "g", about })); } });' }),
    "a list that is given out": app({ more: "export const all = action({ args: {}, handler: async () => later(READS) });\nconst later = (x: Rule[]) => { x.pop(); };" }),
    "a member that is written later": app({ more: "export const swap = action({ args: {}, handler: async (_ctx, { n }: { n: number }) => { READS[0]!.size = () => n; } });" }),
    "a member that goes by the time": app({ spec: "return { name: spec.name, size: () => Date.now() };" }),
    "one that is drawn": app({ spec: "let size: number | undefined; return { name: spec.name, size: () => (size ??= Math.random()) };" }),
    "one that counts": app({ spec: "let size = 0; return { name: spec.name, size: () => ++size };" }),
    "an argument": app({ measure: "const measure = (more: number) => READS.reduce((sum, r) => sum + r.size(), 0) + more;", ask: "export function baseSize(more: number) { return (measured ??= measure(more)); }", use: "baseSize(id.length)" }),
    "a `let` that a call writes": app({ more: "let rate = 1;\nexport const setRate = action({ args: {}, handler: async (_ctx, { to }: { to: number }) => { rate = to; } });", measure: "const measure = () => READS.reduce((sum, r) => sum + r.size() * rate, 0);" }),
    "`reduce` with the list": app(by("reduce((sum, r, _i, all) => { all.pop(); return sum + r.size(); }, 0)")),
    "an object that who asks writes to": app({ use: "baseSize().push(id.length)", measure: "const measure = () => READS.reduce((all, r) => { all.push(r.size()); return all; }, [] as number[]);", kept: "let measured: number[] | undefined;" }),
    "another function that writes it": app({ more: "export const reset = action({ args: {}, handler: async (_ctx, { to }: { to: number }) => { measured = to; } });" }),
  });
});

describe("a key of the environment, kept with what it is made of", () => {
  interface Parts { type: string; derive: string; test: string; put: string; back: string; secret: string; args: string; given: string; more: string; use: string }
  const app = (p: Partial<Parts> = {}): Files => {
    const { type, derive, test, put, back, secret, args, given, more, use } = {
      type: "{ secret: string; key: Promise<CryptoKey> } | null = null",
      derive: 'const derive = async () => { const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)); return await crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt"]); };',
      test: "kept?.secret !== secret", put: "{ secret, key: derive() }", back: "return await kept.key;", secret: "env.BOOK_SECRET", args: "", given: "", more: "", use: "const key = await keyOf(GIVEN);", ...p };
    return { "b.ts": `import { env } from "./_generated/server";\n${Q}${more}
let kept: ${type};
async function keyOf(${args}): Promise<any> {
  const secret = ${secret};
  if (!secret) throw new Error("no secret");
  if (${test}) {
    ${derive}
    kept = ${put};
  }
  ${back}
}
export const seal = action({ args: {}, handler: async (_ctx, { text }: { text: string }) => { ${use.replace("GIVEN", given)} return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, key, new TextEncoder().encode(text))).length; } });
${see("1")}` };
  };
  const importOf = (bytes: string, before = "") => `const derive = async () => { ${before} return await crypto.subtle.importKey("raw", ${bytes}, "AES-GCM", false, ["encrypt"]); };`;
  converts({
    "by a function around the secret alone": app(),
    "asked with `!kept ||`": app({ test: "!kept || kept.secret !== secret" }),
    "by `process.env`": app({ secret: "process.env.BOOK_SECRET" }),
    "by `deriveKey`": app({ derive: 'const derive = async () => { const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveKey"]); return await crypto.subtle.deriveKey({ name: "PBKDF2", salt: new TextEncoder().encode("books"), iterations: 10, hash: "SHA-256" }, raw, { name: "AES-GCM", length: 256 }, false, ["encrypt"]); };' }),
  });
  stays({
    "an argument in it": app({ args: "shelf: string", given: "text", derive: importOf("new TextEncoder().encode(secret + shelf)") }),
    "a row in it": app({ args: "ctx: any", given: "_ctx", derive: importOf("new TextEncoder().encode(secret + (await ctx.runQuery(\"b:pepper\")))") }),
    "a `let` of the module in it": app({ more: "let pepper = \"\";\nexport const setPepper = action({ args: {}, handler: async (_ctx, { to }: { to: string }) => { pepper = to; } });", derive: importOf("new TextEncoder().encode(secret + pepper)") }),
    "compared with something else": app({ args: "shelf: string", given: "text", test: "kept?.secret !== shelf" }),
    "asked only whether there is one": app({ args: "shelf: string", given: "text", secret: "shelf", test: "!kept" }),
    "kept with an argument": app({ args: "shelf: string", given: "text", secret: "shelf" }),
    "what it is compared with is another variable": app({ put: "{ secret: env.OTHER_SECRET!, key: derive() }" }),
    "one more thing of the call beside it": app({ type: "{ secret: string; by: string; key: Promise<CryptoKey> } | null = null", args: "shelf: string", given: "text", put: "{ secret, by: shelf, key: derive() }" }),
    "bytes, which who gets them may write to": app({ type: "{ secret: string; key: Promise<any> } | null = null", derive: "const derive = async () => new Uint8Array(await crypto.subtle.digest(\"SHA-256\", new TextEncoder().encode(secret)));" }),
    "a key that is drawn": app({ derive: 'const derive = async () => await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]) as CryptoKey;' }),
    "a salt that is drawn": app({ derive: importOf("salt", "const salt = crypto.getRandomValues(new Uint8Array(32));") }),
    "a time in it": app({ derive: importOf("new TextEncoder().encode(secret + Date.now())") }),
    "a package's function in it": app({ more: 'import { stretch } from "guards";', derive: importOf("stretch(secret)") }),
    "it is given out whole": app({ back: "return kept;" }),
    "it is given out by a second function": app({ more: "export const peek = action({ args: {}, handler: async () => kept?.secret });" }),
    "a second write": app({ more: "export const forget = action({ args: {}, handler: async (_ctx, { to }: { to: string }) => { kept = { secret: to, key: Promise.reject(new Error(to)) }; } });" }),
    "a member that is written": app({ args: "shelf: string", given: "text", back: "const was = kept.key; kept.key = Promise.resolve(shelf as any); return await was;" }),
    "a member that is written in a query": app({ more: "export const swap = query({ args: {}, handler: async (_ctx: QueryCtx, { to }: { to: string }) => { if (kept) kept.secret = to; return 1; } });" }),
  });
});

describe("what a package made, given to a package's function that is given nothing else", () => {
  interface Parts { from: string; before: string; spec: string; given: string; inside: string; schema: string; json: string; more: string }
  /** No package is installed here, so no type says whose anything is. */
  const app = (p: Partial<Parts> = {}): Files => {
    const { from, before, spec, given, inside, schema, json, more } = {
      from: 'import { strictObject, object, string } from "guards";\nimport { asJson } from "packer";', before: "const base = strictObject({ to: string() });",
      spec: "schema: any", given: "schema: base", inside: "", schema: "spec.schema", json: "const full = structuredClone(await asJson(SCHEMA).json); return full;", more: "", ...p };
    return { "b.ts": `${Q}${from}
${before}
interface Tool { name: string; json: (by: string) => Promise<unknown> }
function defineTool(spec: { name: string; ${spec} }): Tool { ${inside} return { name: spec.name, json: async (by) => { ${json.replace("SCHEMA", schema)} } }; }
export const TOOLS = [defineTool({ name: "a", ${given} }), defineTool({ name: "b", schema: strictObject({ by: string() }) } as any)];
${more}
export const pack = action({ args: {}, handler: async (_ctx, { by }: { by: string }) => await Promise.all(TOOLS.map((t) => t.json(by))) });
${see("TOOLS.map((t) => t.name)")}` };
  };
  const wrapped = { before: "const strict = (fields: any) => object(fields).strict();", given: "schema: undefined", schema: "schema" };
  converts({
    "under a name of what a factory is given": app(),
    "written out there": app({ given: "schema: strictObject({ to: string() })" }),
    "taken out of it": app({ inside: "const { schema } = spec;", schema: "schema" }),
    "taken out by another name": app({ inside: "const { schema: of } = spec;", schema: "of" }),
    "by a function of the app that gives it back": app({ ...wrapped, inside: "const schema = strict({ to: string() });" }),
    "that a call only looks at": app({ json: "return JSON.stringify((await asJson(SCHEMA).json).parts);" }),
  });
  stays({
    "beside something of the call": app({ json: "const full = structuredClone(await asJson(SCHEMA, by).json); return full;" }),
    "beside a function": app({ json: "const full = structuredClone(await asJson(SCHEMA, () => by).json); return full;" }),
    "one that a call writes to": app({ more: "export const mark = action({ args: {}, handler: async (_ctx, { to }: { to: string }) => { base.note = to; } });" }),
    "one that a call gives instead": app({ json: "spec.schema = strictObject({ by }); const full = structuredClone(await asJson(SCHEMA).json); return full;" }),
    "an object of the app": app({ given: "schema: { to: 1 }" }),
    "an object of the app in one of the calls": app({ more: 'export const EXTRA = defineTool({ name: "c", schema: { list: [] as string[] } });' }),
    "one of the app that is put there later": app({ inside: "if (!spec.schema) spec.schema = { list: [] };" }),
    "one of the app that another function may put there": app({ before: "const base = strictObject({ to: string() });\nconst fill = (of: any) => { of.schema = { list: [] }; };", inside: "fill(spec);" }),
    "a function of the app that may give its own": app({ ...wrapped, before: "const strict = (fields: any) => (fields.to ? object(fields) : { list: [] });", inside: "const schema = strict({ to: string() });" }),
    "what comes back is written to": app({ json: "const full = await asJson(SCHEMA).json; full.by = by; return full;" }),
    "a part of what comes back is": app({ json: "const full = await asJson(SCHEMA).json; delete full.parts.to; return full;" }),
    "a method of what is not known": app({ json: "const full = structuredClone(await (spec as any).pack(SCHEMA).json); return full;" }),
  });
});
