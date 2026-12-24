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
const KEPT: Array<[what: string, body: string, more?: string]> = [
  ["none", `${MAY} ${ASK}`],
  ["another member", `${MAY} may.shelf = far; ${ASK}`],
  ["another object that has the name", `const other: { book?: unknown } = {}; other.book = row; ${MAY} ${ASK}`],
  ["a record of what is not known", `const out: Record<string, any> = {}; out[key] = row; Object.assign(out, { book: row }); ${MAY} return [await may.book(row), Object.keys(out).length];`],
];

describe("a function of an object that is given another", () => {
  it.each(WRITTEN)("stays awaited: %s", (_, body, more) => {
    const { out, manual } = convert(body, more);
    expect(manual).toContainEqual(expect.stringMatching(/^query ask stays async because it awaits `(may|desk|RULES)\.book\(row\)`, whose function is assigned again/));
    expect(out).toMatch(/await (may|desk|RULES)\.book\(row\)/);
  });
  it.each(KEPT)("converts: %s", (_, body, more) => {
    const { out, manual } = convert(body, more);
    expect(manual).toEqual([]);
    expect(out).not.toMatch(/await (may|desk)\./);
  });
});
