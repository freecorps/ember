// A function of an object that is another by the time it is called: `may.book = async () => fetch(...); await may.book(row)`.
import { describe, expect, it } from "vitest";
import { migrateFiles } from "./migrate-oracle.ts";

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type Book = { _id: string; open: boolean };
function checks(ctx: QueryCtx) {
  return { book: async (b: Book) => (await ctx.db.get(b._id as any)) !== null, shelf: async (b: Book) => (await ctx.db.get(b._id as any)) === null };
}
type Checks = ReturnType<typeof checks>;
interface Rules { book: (b: Book) => Promise<boolean> }
const far = async (_: Book) => (await fetch("https://a.example")).ok;
const RULES = { book: async (b: Book) => b.open };
class Desk {
  ctx: QueryCtx;
  constructor(ctx: QueryCtx) { this.ctx = ctx; }
  async book(b: Book) { return (await this.ctx.db.get(b._id as any)) !== null; }
}
`;
const convert = (body: string, more = "") => {
  const r = migrateFiles({ "b.ts": `${HEAD}${more}\nexport const ask = query({ args: {}, handler: async (ctx: QueryCtx, { row, key }: { row: Book; key: "book" | "shelf" }) => { ${body} } });\n` });
  return { out: r.outputs["b.ts"]!, manual: r.findings.filter((f) => f.severity === "manual").map((f) => f.message) };
};
const MAY = `const may = checks(ctx);`;
const ASK = `return await may.book(row);`;
const OTHERS = `function others(): Checks { return { book: far, shelf: far }; }`;
const RUN = `async function run(may: Checks, row: Book) { return await may.book(row); }`;
const ASK_O = `return o.may ? await o.may.book(row) : null;`;
const ANOTHER = /whose function may be another: an object that goes by the same type has its own/;
/** `[what, body, what is declared beside it]` */
const WRITTEN: Array<[what: string, body: string, more?: string]> = [
  ["by its name", `${MAY} may.book = far; ${ASK}`],
  ["one written there", `${MAY} may.book = async () => (await fetch("https://b.example")).ok; ${ASK}`],
  ["by its name in brackets", `${MAY} may["book"] = far; ${ASK}`],
  ["by a key", `${MAY} may[key] = far; ${ASK}`],
  ["by any", `${MAY} (may as any).book = far; ${ASK}`],
  ["by another name of any type", `${MAY} const loose: any = may; loose.book = far; ${ASK}`],
  ["with `Object.assign`", `${MAY} Object.assign(may, { book: far }); ${ASK}`],
  ["with `Object.assign`, of what is not known", `${MAY} Object.assign(may, JSON.parse("{}")); ${ASK}`],
  ["with `Object.defineProperty`", `${MAY} Object.defineProperty(may, "book", { value: far }); ${ASK}`],
  ["with `Reflect.set`", `${MAY} Reflect.set(may, "book", far); ${ASK}`],
  ["as one of a list", `${MAY} [may.book] = [far]; ${ASK}`],
  ["by a helper", `${MAY} swap(may); ${ASK}`, `function swap(m: Checks) { m.book = far; }`],
  ["by a helper that has another type for it", `${MAY} swap(may); ${ASK}`, `function swap(m: Rules) { m.book = far; }`],
  ["by a helper, by any key", `${MAY} swap(may); ${ASK}`, `function swap(m: Record<string, (b: Book) => Promise<boolean>>) { for (const k of Object.keys(m)) m[k] = far; }`],
  ["at module level", `return await RULES.book(row);`, `RULES.book = far;`],
  ["of a class", `const desk = new Desk(ctx); desk.book = far; return await desk.book(row);`],
];
/** Of another object, which goes by the same type: the item names what runs, or that object where it is not known. */
const ANOTHERS: Array<[what: string, item: RegExp, body: string, more?: string]> = [
  ["of another factory that gives the same type", /`far`/, `const may = others(); ${ASK}`, OTHERS],
  ["of one of two factories", /`far`/, `const may = key === "book" ? checks(ctx) : others(); ${ASK}`, OTHERS],
  ["of an object that a helper is given by that type", /`run`/, `return await run(others(), row);`, `${OTHERS}\n${RUN}`],
  ["of an object that has the type of a constant", /`far`/, `const may: typeof RULES = { book: far }; ${ASK}`],
  ["of a type that may be missing", /`far`/, `const may = perhaps()!; ${ASK}`, `function perhaps(): Checks | undefined { return { book: far, shelf: far }; }`],
  ["of an object that is put in an option", ANOTHER, `const o: { may?: Checks } = {}; o.may = { book: far, shelf: far }; ${ASK_O}`],
  ["of an object with a name, that is put in an option", ANOTHER, `const mine = { book: far, shelf: far }; const o: { may?: Checks } = {}; o.may = mine; ${ASK_O}`],
  ["of an option of another type, that is handed on whole", ANOTHER, `const mine = { may: { book: far, shelf: far } }; const o: { may?: Checks } = {}; Object.assign(o, mine); const all: { may?: Checks }[] = []; all.push(mine); for (const one of all) if (one.may) return await one.may.book(row); ${ASK_O}`],
  ["of what is not known, by a cast", ANOTHER, `const may = JSON.parse("{}") as Checks; ${ASK}`],
  ["of one of two that the checker takes for one, beside what is not known", ANOTHER, `const may = key === "book" ? checks(ctx) : row.open ? mine() : loose(); ${ASK}`, `function mine() { return { book: far, shelf: far }; }\nfunction loose(): Checks { return JSON.parse("{}"); }`],
  ["of what a function that is handed over gives", /`by`/, `return await by(others, row);`, `${OTHERS}\nasync function by(make: () => Checks, row: Book) { return await make().book(row); }`],
  ["of a list", /`each`/, `return await each([others()], row);`, `${OTHERS}\nasync function each(all: Checks[], row: Book) { for (const may of all) if (await may.book(row)) return true; return false; }`],
];
const KEPT: Array<[what: string, body: string, more?: string]> = [
  ["none", `${MAY} ${ASK}`],
  ["another member", `${MAY} may.shelf = far; ${ASK}`],
  ["another object that has the name", `const other: { book?: unknown } = {}; other.book = row; ${MAY} ${ASK}`],
  ["another object of the type of one that is not called", `const other: typeof RULES = { book: far }; ${MAY} return [await may.book(row), typeof other];`],
  ["an object that has its own type", `const own = { book: async (b: Book) => b.open }; ${MAY} return [await may.book(row), await own.book(row)];`],
  ["one that is given the same", `const o: { may?: Checks } = { may: checks(ctx) }; ${ASK_O}`],
  ["one of a list of the same", `for (const may of [checks(ctx), checks(ctx)]) if (await may.book(row)) return true; return false;`],
  ["a record of what is not known", `const out: Record<string, any> = {}; out[key] = row; Object.assign(out, { book: row }); ${MAY} return [await may.book(row), Object.keys(out).length];`],
];

describe("a function of an object that is given another", () => {
  it.each(WRITTEN)("stays awaited: %s", (_, body, more) => {
    const { out, manual } = convert(body, more);
    expect(manual).toContainEqual(expect.stringMatching(/^query ask stays async because it awaits `(may|desk|RULES)\.book\(row\)`, whose function is assigned again/));
    expect(out).toMatch(/await (may|desk|RULES)\.book\(row\)/);
  });
  it.each(ANOTHERS)("stays awaited: %s", (_, item, body, more) => {
    const { out, manual } = convert(body, more);
    expect(manual).toContainEqual(expect.stringMatching(/^query ask stays async because /));
    expect(manual.join("\n")).toMatch(item);
    expect(out).toMatch(/await \w+(\.may|\(\))?\.book\(row\)/);
  });
  it.each(KEPT)("converts: %s", (_, body, more) => {
    const { out, manual } = convert(body, more);
    expect(manual).toEqual([]);
    expect(out).not.toMatch(/await (o\.)?(may|desk)\./);
  });
});
