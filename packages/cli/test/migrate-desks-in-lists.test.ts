// `ember migrate convex` (#245): an object that a factory gives (`{ sees, opens }`) in each of a list that a `map` makes:
// `await Promise.all(found.map(async (pair) => ({ ...pair, more: { desk } })))`. Its functions are followed into the list and out of
// it, so the helpers that call them convert, and the app answers and writes what it did (migrate-app.ts). Where one of the
// list may have another object, they stay.
import { beforeAll, describe, expect, it } from "vitest";
import { type App, app, compare, HEAD, holes, type Call } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

/** A row goes through two helpers with its options, and the last one makes a desk when it is given none. */
const DESKS = `type Row = { _id: string; body: string };
interface Desk { sees: (book: Row) => Promise<boolean>; opens: (box: Row) => Promise<boolean> }
function makeDesk(ctx: QueryCtx, shelf: string): Desk { return { sees: async (book) => (await ctx.db.get(book._id as any)) !== null && shelf !== "", opens: async (box) => (await ctx.db.get(box._id as any)) === null }; }
interface More { lamp?: Row; limit?: number; desk?: Desk }
async function toRow(ctx: QueryCtx, row: Row, more: More) { const desk = more.desk ?? makeDesk(ctx, "none"); return [(await desk.sees(row)) ? row.body : null, await desk.opens(row), more.lamp?.body, more.limit]; }
async function toRows(ctx: QueryCtx, rows: Row[], more: More) { const out: unknown[] = []; for (const row of rows) out.push(await toRow(ctx, row, more)); return out; }`;
const FOUND = 'const found: { row: Row; rows: Row[] }[] = []; for (const id of ids) { const row = (await ctx.db.get(id as any)) as Row | null; if (row) found.push({ row, rows: [row, row] }); } const desk = makeDesk(ctx, "a");';
/** `each`: what the first `map` gives of `pair`. */
const ready = (each: string) => `const ready = await Promise.all(found.map(async (pair) => { const lamp = (await ctx.db.get(pair.row._id as any)) as Row | null; ${each.includes("return ") ? each : `return ${each};`} }));`;
const SHAPE = "{ ...pair, more: { lamp: lamp ?? undefined, limit: 5, desk } satisfies More }";
const OUT = "return await Promise.all(ready.map(async (pair, i) => [i, await toRows(ctx, pair.rows, pair.more)]));";

const CONVERTED: Record<string, string> = {
  "after a spread of what it was made of": `${ready(SHAPE)} ${OUT}`,
  "without a spread": `${ready("{ rows: pair.rows, more: { lamp: lamp ?? undefined, desk } }")} ${OUT}`,
  "by itself": `${ready("{ ...pair, limit: lamp ? 1 : 2, desk }")} return await Promise.all(ready.map(async ({ rows, limit, desk }) => await toRows(ctx, rows, { limit, desk })));`,
  "with a name first": `${ready("const more: More = { desk }; const one = { ...pair, more }; return one;")} ${OUT}`,
  "in a list that is gone through": `${ready(SHAPE)} const out: unknown[] = []; for (const { rows, more } of ready) out.push(await toRows(ctx, rows, more)); return out;`,
  "in one of the list": `${ready(SHAPE)} return await toRows(ctx, ready[0]!.rows, ready[0]!.more);`,
  "in a list of a list": `${ready(SHAPE)} const again = await Promise.all(ready.map(async (pair) => ({ rows: pair.rows, more: { ...pair.more, limit: 9 } }))); return await Promise.all(again.map(async (pair) => await toRows(ctx, pair.rows, pair.more)));`,
  "in a list that waits for nothing": `const ready = found.map((pair) => ({ ...pair, more: { desk } })); return await Promise.all(ready.map(async (pair) => await toRows(ctx, pair.rows, pair.more)));`,
  "another of the same factory in one of them": `${ready("return ids.length > 5 ? { ...pair, more: { limit: 1, desk } } : { ...pair, more: { limit: 2, desk: makeDesk(ctx, '') } };")} ${OUT}`,
};
const manualOf = (r: App["r"]) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.line}: ${f.message}`);
const NAMES = /\b(Row|Desk|makeDesk|More|toRow|toRows)\b/g;

describe("an object with functions in each of a list, as it was made", () => {
  const all = Object.values(CONVERTED);
  let a: App;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const code = all.map((use, i) => `${DESKS}\nexport const see${i} = query({ args: { id: v.id("docs") }, handler: async (ctx: QueryCtx, args: any) => { const ids: string[] = [args.id, args.id]; ${FOUND} ${use} } });\n`.replace(NAMES, `$1${i}`));
    a = await app("desks-in-lists", HEAD + code.join(""));
    out = await compare(a, all.map((_, i): Call => ({ fn: `see${i}`, kind: "query" })), [undefined]);
  }, 120_000);
  it("converts and says nothing", () => expect(manualOf(a.r)).toEqual([]));
  it.each(Object.keys(CONVERTED).map((name, i) => [name, i] as const))("answers the same: %s", (_name, i) => {
    const got = out[`see${i}`]!;
    expect(got.original[0]).toHaveProperty("value");
    expect(holes({ [`see${i}`]: got })).toEqual({});
  });
});

const PRE = 'import { query, type QueryCtx } from "./_generated/server";\nconst far = async (_: { body: string }) => (await fetch("https://books.example")).ok;\nconst others = (): Desk => ({ sees: far, opens: far });\ndeclare const ext: any;\n';
const OTHER = "{ sees: far, opens: far }";
const STAYS: Record<string, string> = {
  "it is another object": `${ready(`{ ...pair, more: { desk: ${OTHER} } }`)} ${OUT}`,
  "another factory's": `${ready("{ ...pair, more: { desk: others() } }")} ${OUT}`,
  "it is another object sometimes": `${ready(`{ ...pair, more: { desk: lamp ? desk : ${OTHER} } as More }`)} ${OUT}`,
  "another return gives another": `${ready(`if (!lamp) return { ...pair, more: { desk: ${OTHER} } as More }; return ${SHAPE};`)} ${OUT}`,
  "a function of it is written after": `${ready(SHAPE)} ready[0]!.more.desk.sees = far; ${OUT}`,
  "a function of it is written by its first name": `${ready(SHAPE)} desk.sees = far; ${OUT}`,
  "it is replaced in a loop": `${ready("{ ...pair, more: { desk } as More }")} for (const one of ready) one.more.desk = ${OTHER}; ${OUT}`,
  "the options are replaced in a loop": `${ready("{ ...pair, more: { desk } as More }")} for (const one of ready) one.more = { desk: ${OTHER} }; ${OUT}`,
  "it is replaced by a map, that is given the list": `${ready("{ ...pair, more: { desk } as More }")} ready.map((one, _i, all) => { all[0]!.more = { desk: ${OTHER} }; return one; }); ${OUT}`,
  "it is replaced through one of the list": `${ready("{ ...pair, more: { desk } as More }")} const [first] = ready; first!.more = { desk: ${OTHER} }; ${OUT}`,
  "one of the list is replaced": `${ready("{ ...pair, more: { desk } as More }")} ready[0] = { ...ready[0]!, more: { desk: ${OTHER} } }; ${OUT}`,
  "one is added to the list": `${ready("{ ...pair, more: { desk } as More }")} ready.push({ ...found[0]!, more: { desk: ${OTHER} } }); ${OUT}`,
  "one is put first in the list": `${ready("{ ...pair, more: { desk } as More }")} ready.unshift({ ...found[0]!, more: { desk: ${OTHER} } }); ${OUT}`,
  "the list is filled with another": `${ready("{ ...pair, more: { desk } as More }")} ready.fill({ ...found[0]!, more: { desk: ${OTHER} } }); ${OUT}`,
  "another is merged into one of the list": `${ready("{ ...pair, more: { desk } as More }")} Object.assign(ready[0]!, { more: { desk: ${OTHER} } }); ${OUT}`,
  "one is added to the Promises": `const jobs = found.map(async (pair) => ({ ...pair, more: { desk } as More })); jobs.push(Promise.resolve({ ...found[0]!, more: { desk: ${OTHER} } })); const ready = await Promise.all(jobs); ${OUT}`,
  "a spread after it has another": `const own = found.map(() => ({ more: { desk: ${OTHER} } as More })); ${ready("{ ...pair, more: { desk } as More, ...own[0]! }")} ${OUT}`,
  "a spread after it is not known": `${ready('{ ...pair, more: { desk } as More, ...JSON.parse("{}") }')} ${OUT}`,
  "a key that is computed after it": `const key = ids.length ? "more" : "less"; ${ready(`{ ...pair, more: { desk } as More, [key]: { desk: ${OTHER} } }`)} ${OUT}`,
  "one of the options is, after a spread of them": `${ready(SHAPE)} const again = ready.map((pair) => ({ ...pair, more: { ...pair.more, desk: ${OTHER} } })); return await Promise.all(again.map(async (pair) => await toRows(ctx, pair.rows, pair.more)));`,
  "the list goes to what is not seen": `${ready("{ ...pair, more: { desk } as More }")} ext(ready); ${OUT}`,
  "the object that is given back is kept, and written to": `const kept: any[] = []; ${ready("const one = { ...pair, more: { desk } as More }; kept.push(one); return one;")} kept[0].more = { desk: ${OTHER} }; ${OUT}`,
  "the list may be another": `let ready = found.map((pair) => ({ ...pair, more: { desk } as More })); if (ids.length) ready = found.map((pair) => ({ ...pair, more: { desk: ${OTHER} } })); ${OUT}`,
  "the callback goes to another list too, which has another": `const one = async (pair: { rows: Row[]; more: More }) => await toRows(ctx, pair.rows, pair.more); ${ready(SHAPE)} const second = found.map((pair) => ({ rows: pair.rows, more: { desk: ${OTHER} } })); return [await Promise.all(ready.map(one)), await Promise.all(second.map(one))];`,
  "the `map` is not the array's": `const ready = { map: async (f: (pair: { rows: Row[]; more: More }, i: number) => Promise<unknown>) => await f({ rows: found[0]!.rows, more: { desk: ${OTHER} } }, 0) }; await toRows(ctx, found[0]!.rows, { desk }); return await ready.map(async (pair, i) => [i, await toRows(ctx, pair.rows, pair.more)]);`,
};
describe("stays async, with an item, where", () => {
  it.each(Object.entries(STAYS))("%s", (_name, use) => {
    const r = migrateFiles({ "b.ts": `${PRE}${DESKS}\nexport const see = query({ args: {}, handler: async (ctx: QueryCtx, { ids }: { ids: string[] }) => { ${FOUND} ${use} } });\n` });
    expect(manualOf(r).join("\n")).toMatch(/see stays async/);
    expect(r.outputs["b.ts"] ?? "").not.toMatch(/export const see = query\(\{ args: \{\}, handler: \(/);
  });
});
