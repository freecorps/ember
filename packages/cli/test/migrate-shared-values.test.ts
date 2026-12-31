// `ember migrate convex` (#728, #810): what two calls of one `Promise.all` share, and what changes it, under a form that hides it: an object
// that goes by the type of a text, one object twice in a list, a getter put on a row under another type or by another name of
// `Object.defineProperty`, a regular expression with a `y` (touches.ts). In Convex the two go on by turns, and each reads before the other
// has written; once synchronous the second reads what the first wrote.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { items: [{ _id: "items:a", _creationTime: 1, title: "a", count: 0 }, { _id: "items:b", _creationTime: 2, title: "b", count: 0 }] };
const ARGS = { id: "items:a", ids: ["items:a", "items:b"] };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-shared-values-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message), asked: r.findings.filter((x) => x.code === "parallel-writes").map((x) => x.message) };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
async function converts(source: string, value: unknown) {
  const { out, said } = migrate(source);
  expect(said).toEqual([]);
  expect(out).toMatch(/handler: \(ctx/);
  const was = await runConvex(load(source, "f"), ARGS, ROWS);
  expect(was).toMatchObject({ value });
  expect(runEmber(load(out, "f"), ARGS, ROWS)).toEqual(was);
}
async function stays(source: string, value: unknown, why: string) {
  expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value });
  const { out, said } = migrate(source);
  expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
  expect(said).toEqual([expect.stringContaining(why)]);
}
const SHARED = "of which an item reads or changes what another one changes";
const query = (body: string, more = "") => `import { query, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; title: string; count: number };
type Tally = { n: number };
interface Slot { at?: number }
${more}
export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id, ids }: { id: Id; ids: Id[] }) => { ${body} } });
`;

describe("an object that goes by the type of a text", () => {
  /** Two calls add 1 to `read.n`, each to what it read before it waited. */
  const tally = (made: string, read: string) => query(`${made} await Promise.all(ids.map(async (id) => { const seen = ${read}.n; await ctx.db.get(id); ${read}.n = seen + 1; })); return ${read}.n;`);
  it.each([
    ["a text", "const tally = { n: 0 } as unknown as string;", "(tally as unknown as Tally)"],
    ["a number", "const tally = { n: 0 } as unknown as number;", "(tally as unknown as Tally)"],
    ["one of some texts", 'const tally = { n: 0 } as unknown as "a" | "b";', "(tally as unknown as Tally)"],
    ["an id", "const tally = { n: 0 } as unknown as Id;", "(tally as unknown as Tally)"],
    ["a text, and an `any` where it is changed", "const tally = { n: 0 } as unknown as string;", "(tally as any)"],
    ["a text, given by an `any`", "const made: any = { n: 0 }; const tally: string = made;", "(tally as unknown as Tally)"],
    ["a text, in an object", "const kit = { tally: { n: 0 } as unknown as string };", "(kit.tally as unknown as Tally)"],
  ])("is changed in memory, as %s", (_, made, read) => stays(tally(made, read), 1, SHARED));
  it("is changed in memory, as a parameter that is a text", () => {
    const bump = "async function bump(ctx: QueryCtx, id: Id, tally: string) { const t = tally as unknown as Tally; const seen = t.n; await ctx.db.get(id); t.n = seen + 1; }";
    return stays(query("const tally = { n: 0 } as unknown as string; await Promise.all(ids.map((id) => bump(ctx, id, tally))); return (tally as unknown as Tally).n;", bump), 1, SHARED);
  });
  // (The change says nothing of it: what is made there does.)
  const T = "const tally = { n: 0 } as unknown as string;";
  const OF = "(tally as unknown as Tally).n";
  const steps = (put: string, read = OF) => `${T} await Promise.all(ids.map(async (id) => { const seen = ${read}; await ctx.db.get(id); ${put} })); return ${read};`;
  it.each<[string, string, unknown, string?]>([
    ["by `Object.assign` to an `any`", steps("Object.assign(tally as any, { n: seen + 1 });"), 1],
    ["by a function that casts", steps("to<Tally>(tally).n = seen + 1;", "to<Tally>(tally).n"), 1, "const to = <X>(x: unknown): X => x as X;"],
    ["in a member of what a function is given", `${T} await Promise.all(ids.map((_, i) => bump(ctx, { i, tally }))); return ${OF};`, 1, 'async function bump(ctx: QueryCtx, o: { i: number; tally: string }) { const t = o.tally as unknown as Tally; const seen = t.n; await ctx.db.get("items:a" as Id); t.n = seen + 1; }'],
    ["a list that is pushed to", "const l = [] as unknown as string; await Promise.all(ids.map(async (id) => { const seen = (l as unknown as string[]).length; await ctx.db.get(id); (l as unknown as string[]).push(id + seen); })); return (l as unknown as string[]).join();", "items:a0,items:b0"],
  ])("is changed in memory, %s", (_, body, value, more) => stays(query(body, more), value, SHARED));
  it.each([
    ["an id that is cast to `any`", "return await Promise.all(ids.map(async (x) => { const r = (await ctx.db.get(x as any)) as Item; const o = (await ctx.db.get(id as any)) as Item; return r.title + o.title; }));", ["aa", "ba"]],
    ["a text that is one", "const label = String(id) as string; return await Promise.all(ids.map(async (x) => { const r = (await ctx.db.get(x)) as Item; return label + r.title; }));", ["items:aa", "items:ab"]],
  ])("is none: %s", (_, body, value) => converts(query(body), value));
});

describe("one object twice in a list", () => {
  const IT = "async (r) => { const seen = r.count; await ctx.db.get(id); r.count = seen + 1; }";
  const each = (list: string, pre = "", more = "") => query(`const row = (await ctx.db.get(id)) as Item; const other = (await ctx.db.get(ids[1]!)) as Item; ${pre} await Promise.all(${list}.map(${IT})); return [row.count, other.count];`, more);
  it.each([
    ["written twice", "[row, row]", ""],
    ["under two names", "[row, same]", "const same = row;"],
    ["in a list that has a name", "list", "const list = [row, row];"],
    ["on one side of a condition", "[row, id ? row : other]", ""],
    ["in a list that is spread", "[row, ...[row]]", ""],
    ["as two members of an object", "[kit.a, kit.b]", "const kit = { a: row, b: row };"],
    ["put there by steps", "list", "const list: Item[] = []; list.push(row); list.push(row);"],
    ["put there beside itself", "list", "const list = [row]; list.push(row);"],
    ["by `concat`", "rows.concat(rows)", "const rows = [row];"],
    ["by `fill`", "new Array<Item>(2).fill(row)", ""],
    ["by `Array.from`", "Array.from({ length: 2 }, () => row)", ""],
    ["by a `map` that gives one", "ids.map(() => row)", ""],
  ])("is changed by both: %s", (_, list, pre) => stays(each(list, pre), [1, 0], SHARED));
  it("is changed by both, where it is no row", () =>
    stays(query("const box = { n: 0 }; await Promise.all([box, box].map(async (r) => { const seen = r.n; await ctx.db.get(id); r.n = seen + 1; })); return box.n;"), 1, SHARED));
  // (A list of which nothing is known is most often one of rows that differ, and that code is ordinary: it converts, and a person is asked.)
  it.each([
    ["by its places", "list", "const list: Item[] = []; list[0] = row; list[1] = row;"],
    ["by `Array.of`", "Array.of(row, row)"],
    ["by `concat` of another list", "[row].concat([row])"],
    ["by `splice`", "list", "const list = [row]; list.splice(0, 0, row);"],
    ["in a loop", "list", "const list: Item[] = []; for (const _ of ids) list.push(row);"],
    ["by `flatMap`", "[row].flatMap((r) => [r, r])"],
    ["by a function that gives both", "both(row)", "", "const both = (r: Item): Item[] => [r, r];"],
    ["by a function that gives one each time", "ids.map(() => pick())", "const pick = () => row;"],
    ["as a member of two objects", "[{ row }, { row }].map((o) => o.row)"],
    ["in a `Map`", "[...m.values()]", "const m = new Map([[1, row], [2, row]]);"],
    ["in an object", "Object.values(o)", "const o = { a: row, b: row };"],
    ["put in a list of rows that were read", "rows", "const rows = [row]; rows.unshift(rows[0]!);"],
  ])("is asked about, and converts: %s", async (_, list, pre = "", more = "") => {
    const source = each(list, pre, more);
    const { out, said, asked } = migrate(source);
    expect(said).toEqual([]);
    expect(asked).toEqual([expect.stringContaining("if one object is in the list twice, in Convex both change it by turns, and now one after the other")]);
    expect([await runConvex(load(source, "f"), ARGS, ROWS), runEmber(load(out, "f"), ARGS, ROWS)]).toMatchObject([{ value: [1, 0] }, { value: [2, 0] }]);
  });
  it("two rows convert", () => converts(each("[row, other]"), [1, 1]));
  it("two rows that are put there by steps convert", () => converts(each("list", "const list: Item[] = []; list.push(row); list.push(other);"), [1, 1]));
  it("rows that are put there in a loop convert", () => converts(each("list", "const list: Item[] = []; for (const r of [row, other]) list.push(r);"), [1, 1]));
  it("two objects that are made there convert", () =>
    converts(query("const a = { n: 0 }; const b = { n: 1 }; await Promise.all([a, b].map(async (r) => { const seen = r.n; await ctx.db.get(id); r.n = seen + 1; })); return [a.n, b.n];"), [1, 2]));
  it("one that is only read converts", () =>
    converts(query("const row = (await ctx.db.get(id)) as Item; return await Promise.all([row, row].map(async (r) => { const x = (await ctx.db.get(r._id)) as Item; return r.title + x.title; }));"), ["aa", "aa"]));
});

describe("a getter that is put on a row", () => {
  /** The getter counts each read of the title: the first of both, and then the second of both. */
  const turns = (put: string, more = "", read = "row.title") => query(`const row = (await ctx.db.get(id)) as Item; let n = 0; const get = () => "n" + ++n; ${put} return await Promise.all(["l", "r"].map(async (side) => { const one = ${read}; await ctx.db.get(id); return [side, one, ${read}]; }));`, more);
  const TURNS = [["l", "n1", "n3"], ["r", "n2", "n4"]];
  it.each<[string, string, string?, string?]>([
    ["by its name in quotes", 'Object["defineProperty"](row, "title", { get });'],
    ["by its name in quotes, of `Reflect`", 'Reflect["defineProperty"](row, "title", { get });'],
    ["by a name that is worked out", 'Object[("define" + "Property") as "defineProperty"](row, "title", { get });'],
    ["by a variable that is taken out of `Object`", 'const { defineProperty } = Object; defineProperty(row, "title", { get });'],
    ["by a variable with a name of its own", 'const { defineProperty: put } = Object; put(row, "title", { get });'],
    ["under another type", 'Object.defineProperty(row as unknown as Slot, "title", { get });'],
    ["under another type, several at once", "Object.defineProperties(row as unknown as Slot, { title: { get } });"],
    ["under another type, by a function that is given it", "mark(row as unknown as Slot, get);", 'function mark(of: Slot, get: () => string) { Object.defineProperty(of, "title", { get }); }'],
    ["under another type, by a prototype", "Object.setPrototypeOf(row as unknown as Slot, { get turn() { return get(); } });", "", "(row as any).turn"],
    ["under another type, that a name gets by an `any`", 'const slot: Slot = row as any; Object.defineProperty(slot, "title", { get });'],
    ["under another type, that a name gets out of an `any`", 'const by: any = { row }; const slot: Slot = by.row; Object.defineProperty(slot, "title", { get });'],
    ["by a variable that gets it out of `Object` later", 'let put: typeof Object.defineProperty; ({ defineProperty: put } = Object); put(row, "title", { get });'],
  ])("%s", (_, put, more, read) => stays(turns(put, more, read), TURNS, SHARED));
  it.each([
    ["another object that is there under that type", 'const slot = { title: "b" }; Object.defineProperty(slot as unknown as Slot, "title", { get });'],
    ["another object, by its name in quotes", 'const box = { at: 1 }; Object["defineProperty"](box, "x", { get });'],
    ["none: another function is taken out of `Object`", "const { keys } = Object; keys(row);"],
  ])("converts where it is on %s", (_, put) => converts(turns(put), [["l", "a", "a"], ["r", "a", "a"]]));
});

describe("a regular expression that both use", () => {
  const twice = (pre: string, body: string) => query(`${pre} return await Promise.all(["l", "r"].map(async (side) => { const one = ${body}; await ctx.db.get(id); return [side, one, ${body}]; }));`);
  // ("aa" has two: each finds one, the third time there is none, and the fourth starts again.)
  const PLACES = [["l", true, false], ["r", true, true]];
  it.each([
    ["`match`", "const re = /a/y;", '!!"aa".match(re)', PLACES],
    ["`replace`", "const re = /a/y;", '"aa".replace(re, "b")', [["l", "ba", "aa"], ["r", "ab", "ba"]]],
    ["`match`, made by `new RegExp`", 'const re = new RegExp("a", "y");', '!!"aa".match(re)', PLACES],
    ["`match`, made by `RegExp` of another", "const re = RegExp(/a/y);", '!!"aa".match(re)', PLACES],
    ["`match`, with flags that are not written there", 'const flags: string = "y"; const re = new RegExp("a", flags);', '!!"aa".match(re)', PLACES],
    ["`match`, in an object", "const kit = { re: /a/y };", '!!"aa".match(kit.re)', PLACES],
    ["`match`, of a parameter", 'const re = /a/y; const has = (r: RegExp) => !!"aa".match(r);', "has(re)", PLACES],
    ["`match`, of an `any`", "const re: any = /a/y;", '!!"aa".match(re)', PLACES],
    ["`match`, with a `y` that `compile` gives it", 'const re = /a/; re.compile("a", "y");', '!!"aa".match(re)', PLACES],
    ["`match`, by its symbol", "const re = /a/y;", '!!re[Symbol.match]("aa")', PLACES],
    ["`match`, made by another name of `RegExp`", 'const Re = RegExp; const re = new Re("a", "y");', '!!"aa".match(re)', PLACES],
    ["`match`, of a class that extends `RegExp`", 'class Re extends RegExp {} const re = new Re("a", "y");', '!!"aa".match(re)', PLACES],
    ["`match`, made by `Reflect.construct`", 'const re = Reflect.construct(RegExp, ["a", "y"]) as RegExp;', '!!"aa".match(re)', PLACES],
    ["`match`, with flags that a cast gives another type", 'const flags = "y" as string; const re = new RegExp("a", flags as "g");', '!!"aa".match(re)', PLACES],
  ])("goes on from its last place, with a `y`: %s", (_, pre, body, value) => stays(twice(pre, body), value, SHARED));
  it.each([
    ["no flag", "const re = /a/;", '!!"aa".match(re)', true],
    ["a `g`", "const re = /a/g;", '"aa".replace(re, "b")', "bb"],
    ["a `g` and a `y`", "const re = /a/gy;", '"aa".replace(re, "b")', "bb"],
    ["another flag, made by `new RegExp`", 'const re = new RegExp("a", "i");', '!!"aa".match(re)', true],
    ["a `y`, written in the call", "", '!!"aa".match(/a/y)', true],
    ["a `y`, asked by `search`", "const re = /a/y;", '"aa".search(re)', 0],
    ["a `g` and a `y`, asked by `matchAll`", "const re = /a/gy;", '[..."aa".matchAll(re)].length', 2],
    ["an `any`, in an app with no `y`", "const re: any = /a/;", '!!"aa".match(re)', true],
    ["`compile` with no `y`", 'const re = /b/; re.compile("a", "g");', '"aa".replace(re, "b")', "bb"],
    ["one of a list, in an app with no `y`", "const all = [/x/, /a/g];", '[...all].reduce((s, re) => s.replace(re, "b"), "aa")', "bb"],
    ["one of an object, in an app with no `y`", "const by = { a: /a/g } as const;", '"aa".replace(by.a, "b")', "bb"],
    ["one that is asked for by its constructor, with no `y`", 'const re = new RegExp("a", "gi"); const isRe = (x: object) => x.constructor === RegExp; const mark = (s: string, by: RegExp) => (isRe(by) ? s.replace(by, "b") : s);', 'mark("aa", re)', "bb"],
    ["a parameter, in an app with no `y`", 'const re = new RegExp("a", "gi"); const mark = (s: string, by: RegExp) => s.replace(by, "b");', 'mark("aa", re)', "bb"],
    ["flags that a condition gives, with no `y`", 'const re = new RegExp("a", ids.length > 1 ? "gi" : "g"); const mark = (s: string, by: RegExp) => s.replace(by, "b");', 'mark("aa", re)', "bb"],
  ])("starts again each time: %s", (_, pre, body, value) => converts(twice(pre, body), [["l", value, value], ["r", value, value]]));
});
