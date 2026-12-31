// `ember migrate convex` (#669, #703): an object behind a `Proxy` that the app says is a row, by a type guard, a cast or an `any`, and the
// functions of the language that ask an object for more than a member (`Database.rename` and `ASKS_OF` in touches.ts). A read of it runs
// the trap, which counts it. In Convex the two calls go on by turns, and the one that waits sees the count; once synchronous it has
// answered before the read.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { items: [{ _id: "items:a", _creationTime: 1, title: "a" }] };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-said-types-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
async function converts(source: string, value: unknown) {
  const { out, said } = migrate(source);
  expect(said).toEqual([]);
  const was = await runConvex(load(source, "f"), {}, ROWS);
  expect(was).toMatchObject({ value });
  expect(runEmber(load(out, "f"), {}, ROWS)).toEqual(was);
}
async function stays(source: string, value: unknown) {
  expect(await runConvex(load(source, "f"), {}, ROWS)).toMatchObject({ value });
  const { out, said } = migrate(source);
  expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
  expect(said).toEqual([expect.stringContaining("query f stays async because it calls `seen()` beside `shown()`")]);
}

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type Id<T extends string> = string & { __tableName: T };
`;
/** `fill` puts one row in `rows`, and `pre` is beside the function. */
const ROW = (pre: string, fill: string) => `${HEAD}interface Row { _id: Id<"items">; title: string }
interface Titled { title: string; save(): void }
function watch(x: Titled, log: { n: number }): Titled {
  return new Proxy(x, { get(target, key) { log.n++; return Reflect.get(target, key) as unknown; } });
}
${pre}
export const f = query({ args: {}, handler: async (ctx: QueryCtx, _: object) => {
  const log = { n: 0 };
  const rows: Row[] = [];
  ${fill}
  const seen = async () => { await ctx.db.get("items:a" as Id<"items">); return log.n; };
  const shown = async () => rows[0]!.title;
  return await Promise.all([seen(), shown()]);
} });
`;
const GUARD = 'const isRow = (x: unknown): x is Row => typeof x === "object" && x !== null && "title" in x;';
const MADE = 'watch({ title: "a", save() {} }, log)';
const IT = `const it: unknown = ${MADE};`;
/** The `Proxy` is in the app, and what is said to be a row is something else. (It counts one read, before the two calls.) */
const READ = `void ${MADE}.title;`;

describe("a `Proxy` that is said to be a row", () => {
  it.each<[string, string, string]>([
    ["a guard says it, of an `unknown`", GUARD, `${IT} if (isRow(it)) rows.push(it);`],
    ["a guard says it, of an `any`", GUARD.replace("x: unknown", "x: any"), `${IT} if (isRow(it)) rows.push(it);`],
    ["a guard says it, of a type with less", 'const isRow = (x: { title: string }): x is Row => x.title !== "";', `const it: { title: string } = ${MADE}; if (isRow(it)) rows.push(it); log.n = 0;`],
    ["a method that is a guard says it", 'const kit = { isRow(x: unknown): x is Row { return typeof x === "object"; } };', `${IT} if (kit.isRow(it)) rows.push(it);`],
    ["a guard says it of each of a list", GUARD, `const all: unknown[] = [${MADE}]; rows.push(...all.filter(isRow));`],
    ["a guard that is written there says it of each of a list", "", `const all: unknown[] = [${MADE}]; rows.push(...all.filter((x): x is Row => typeof x === "object"));`],
    ["a guard says it of a whole list", "const areRows = (x: unknown): x is Row[] => Array.isArray(x);", `const all: unknown = [${MADE}]; if (areRows(all)) rows.push(...all);`],
    ["a guard says it by the type that its caller names", 'function isA<T>(x: unknown): x is T { return typeof x === "object"; }', `${IT} if (isA<Row>(it)) rows.push(it);`],
    ["an assertion says it", 'function isRow(x: unknown): asserts x is Row { if (typeof x !== "object") throw new Error("no"); }', `${IT} isRow(it); rows.push(it);`],
    ["a cast says it, by way of `unknown`", "", `rows.push(${MADE} as unknown as Row);`],
    ["a cast says it of an `unknown`", "", `${IT} rows.push(it as Row);`],
    ["a cast says it of the list that it is in", "", `const all = [${MADE}]; rows.push(...(all as unknown as Row[]));`],
    ["a cast says it of the object that it is in", "", `const all = { at: ${MADE} }; rows.push((all as unknown as { at: Row }).at);`],
    ["a cast says it of the `Map` that it is in", "", `const all = new Map<string, unknown>([["a", ${MADE}]]); rows.push((all as Map<string, Row>).get("a")!);`],
    ["it goes where a row is asked for as an `any`", "", `const it: any = ${MADE}; rows.push(it);`],
    ["a function says it by the type that its caller names", "function to<T>(x: unknown): T { return x as T; }", `${IT} rows.push(to<Row>(it));`],
    ["one of the overloads of a function says it", "function to(x: Titled): Row;\nfunction to(x: unknown): unknown { return x; }", `rows.push(to(${MADE}));`],
    ["it is a member of an `any`", "", `const by: any = { at: ${MADE} }; rows.push(by.at);`],
    ["it is one of a list that is an `any`", "", `const by: any = [${MADE}]; rows.push(by[0]);`],
    ["it is taken out of an `any` by its name", "", `const by: any = { at: ${MADE} }; const { at } = by; rows.push(at);`],
    ["a function of an `any` gives it", "", `const px = ${MADE}; const by: any = { at: () => px }; rows.push(by.at());`],
    ["it is put in an `any` later", "", `const by: any = {}; by.at = ${MADE}; rows.push(by.at);`],
    ["it is pushed to an `any`", "", `const by: any = []; by.push(${MADE}); rows.push(by[0]);`],
    ["it is in a `Map` that is an `any`", "", `const by: any = new Map([[1, ${MADE}]]); rows.push(by.get(1));`],
    ["it is a member of an `any` that a function is given", "const take = (o: any, to: Row[]) => { to.push(o.at); };", `take({ at: ${MADE} }, rows);`],
    ["a name with the type of a row gets it by an `any`", "", `const r: Row = ${MADE} as any; rows.push(r);`],
    ["a name that is an `any` gets it later", "", `let it: any; it = ${MADE}; rows.push(it);`],
    ["all of a list that is an `any` go there", "", `const by: any = [${MADE}]; rows.push(...by);`],
    ["all of a list that is an `any` go in another", "", `const by: any = [${MADE}]; const all: Row[] = [...by]; rows.push(...all);`],
    ["each of a list that is an `any` goes there", "", `const by: any = [${MADE}]; for (const r of by) rows.push(r);`],
    ["a `map` of an `any` gives it", "", `const by: any = [${MADE}]; rows.push(...by.map((r: any) => r));`],
    ["it is put in an `any` by another name", "", `const by: any = {}; const same = by; same.at = ${MADE}; rows.push(by.at);`],
    ["`Object.assign` puts it in an `any`", "", `const by: any = {}; Object.assign(by, { at: ${MADE} }); rows.push(by.at);`],
    ["a function of the app is given both", "const put = (o: any, x: unknown) => { o.at = x; };", `const by: any = {}; put(by, ${MADE}); rows.push(by.at);`],
    ["a function of the app puts it in what it is given", "const fill = (o: any, log: { n: number }) => { o.at = watch({ title: \"a\", save() {} }, log); };", "const by: any = {}; fill(by, log); rows.push(by.at);"],
    ["a function puts it in what it is given after a spread", "const fill = (n: number, o: any, log: { n: number }) => { o.at = watch({ title: \"a\", save() {} }, log); };", "const by: any = {}; const none: [] = []; const one: [number] = [1]; fill(...none, ...one, by, log); rows.push(by.at);"],
    ["a function puts it in what a spread gives it", "const fill = (o: any, log: { n: number }) => { o.at = watch({ title: \"a\", save() {} }, log); };", "const by: any = {}; const both: [any, { n: number }] = [by, log]; fill(...both); rows.push(both[0].at);"],
    ["a function puts it in the last of all that it is given", "const fill = (log: { n: number }, ...all: any[]) => { all[1].at = watch({ title: \"a\", save() {} }, log); };", "const by: any = {}; fill(log, 1, by); rows.push(by.at);"],
    ["the values of an `any`, by a cast", "", `const by: any = { at: ${MADE} }; rows.push(...(Object.values(by) as Row[]));`],
    ["the values of a `Map` of an `any`", "", `const all = new Map<string, any>(); all.set("a", ${MADE}); rows.push(...all.values());`],
    ["one of two members of an `any`", "", `const by: any = { at: ${MADE}, to: ${MADE} }; rows.push(log.n === 0 ? by.at : by.to);`],
    ["a function of the app gives an `any` that it is in", "", `const make = (): any => ({ at: ${MADE} }); rows.push(make().at);`],
  ])("stays async where %s", async (_, pre, fill) => stays(ROW(pre, fill), [1, "a"]));

  it.each<[string, string, string]>([
    ["nothing is", GUARD, `${READ} rows.push({ _id: "items:a" as Id<"items">, title: "a" });`],
    ["a guard says it of a row that was read", GUARD, `${READ} const it: unknown = await ctx.db.get("items:a" as Id<"items">); if (isRow(it)) rows.push(it);`],
    ["a cast says it of a row that was read", "", `${READ} rows.push((await ctx.db.get("items:a" as Id<"items">)) as unknown as Row);`],
    ["a cast says it of what was parsed", "", `${READ} rows.push(JSON.parse('{"title":"a"}') as Row);`],
    ["a cast says it of an object that is written there", "", `${READ} rows.push({ title: "a" } as unknown as Row);`],
    ["a cast says it of an object of a type that has no `Proxy`", "interface Other { heading: string; title: string }", `${READ} const other: Other = { heading: "b", title: "a" }; rows.push(other as unknown as Row);`],
    ["a member of an `any` goes there that has no `Proxy`", "", `${READ} const by: any = { at: { _id: "items:a", title: "a" } }; rows.push(by.at);`],
    ["a member of what was parsed goes there", "", `${READ} const by: any = JSON.parse('{"at":{"title":"a"}}'); rows.push(by.at);`],
    ["all of what was parsed go there", "", `${READ} const by: any = JSON.parse('[{"title":"a"}]'); by.push({ title: "b" }); rows.push(...by);`],
    ["all of a list go there that is logged beside the `Proxy`", "", `const px = ${MADE}; void px.title; const by: any = JSON.parse('[{"title":"a"}]'); console.log(typeof px, by.length); rows.push(...by);`],
    ["the values of what was parsed go there", "", `${READ} const by: any = JSON.parse('{"at":{"title":"a"}}'); rows.push(...(Object.values(by) as Row[]));`],
    ["the values of a `Map` of an `any` go there", "", `${READ} const all = new Map<string, any>(); all.set("a", JSON.parse('{"title":"a"}')); rows.push(...all.values());`],
    ["an `any` goes there of which nothing is known", "const made: () => any = () => ({ title: \"a\" });", `${READ} rows.push(made());`],
  ])("converts, and answers the same, where %s", async (_, pre, fill) => converts(ROW(pre, fill), [1, "a"]));
});

/** `touch` asks `ask` of an object behind a `Proxy` that counts every trap. */
const ASKED = (ask: string) => `${HEAD}function touch(x: object) { ${ask}; }
export const f = query({ args: {}, handler: async (ctx: QueryCtx, _: object) => {
  const log = { n: 0 };
  const count = <T,>(x: T): T => { log.n++; return x; };
  const watched: object = new Proxy({ name: "a" } as object, {
    get: (o: any, k) => count(o[k]), has: (o, k) => count(k in o), ownKeys: (o) => count(Reflect.ownKeys(o)), isExtensible: (o) => count(Object.isExtensible(o)),
    getOwnPropertyDescriptor: (o, k) => count(Reflect.getOwnPropertyDescriptor(o, k)), getPrototypeOf: (o) => count(Object.getPrototypeOf(o)),
  });
  const seen = async () => { await ctx.db.get("items:a" as Id<"items">); return log.n > 0; };
  const shown = async () => { touch(watched); return 1; };
  return await Promise.all([seen(), shown()]);
} });
`;
describe("what asks an object that may be a `Proxy`", () => {
  const ASKS = [
    'Reflect.has(x, "name")', "Object.getOwnPropertyNames(x)", 'Object.getOwnPropertyDescriptor(x, "name")', "Object.getPrototypeOf(x)", "Reflect.getPrototypeOf(x)",
    "Object.isFrozen(x)", "Object.isSealed(x)", "Object.isExtensible(x)", "Map.prototype.isPrototypeOf(x)", 'Reflect.get(x, "name")',
    'const R = Reflect; R.has(x, "name")', 'const R = Reflect; R.get(x, "name")', 'globalThis.Reflect.has(x, "name")',
  ];
  it.each(ASKS)("stays async: %s", async (ask) => stays(ASKED(ask), [true, 1]));
  it.each(["Object.is(x, 1)", "Array.isArray(x)", "void typeof x"])("converts, and answers the same: %s", async (ask) => converts(ASKED(ask), [false, 1]));
});
