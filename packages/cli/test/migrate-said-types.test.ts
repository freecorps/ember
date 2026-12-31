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
  ])("stays async where %s", async (_, pre, fill) => stays(ROW(pre, fill), [1, "a"]));

  it.each<[string, string, string]>([
    ["nothing is", GUARD, `${READ} rows.push({ _id: "items:a" as Id<"items">, title: "a" });`],
    ["a guard says it of a row that was read", GUARD, `${READ} const it: unknown = await ctx.db.get("items:a" as Id<"items">); if (isRow(it)) rows.push(it);`],
    ["a cast says it of a row that was read", "", `${READ} rows.push((await ctx.db.get("items:a" as Id<"items">)) as unknown as Row);`],
    ["a cast says it of what was parsed", "", `${READ} rows.push(JSON.parse('{"title":"a"}') as Row);`],
    ["a cast says it of an object that is written there", "", `${READ} rows.push({ title: "a" } as unknown as Row);`],
    ["a cast says it of an object of a type that has no `Proxy`", "interface Other { heading: string; title: string }", `${READ} const other: Other = { heading: "b", title: "a" }; rows.push(other as unknown as Row);`],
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
