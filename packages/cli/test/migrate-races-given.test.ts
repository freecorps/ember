// A function that is given to a helper, and awaits a hash that becomes synchronous (#898): what runs beside another call of that helper is
// nothing to it (frames.ts). `$`: the number of the row, so that each hash has its own item.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";

const SHARED = `const encoder = new TextEncoder();
const turn = () => Promise.resolve();
type Plan = { at: string; n: number };
type Work = () => Promise<string>;
const late = async (p: Plan) => { for (let i = 0; i < 3; i++) await turn(); p.at = "z"; p.n += 10; return ""; };\n`;
const RUN = `const run$ = async (f: Work) => { const x = await f(); return x; };`;
const OUTER = `${RUN} const outer$ = async (g: Work) => { const x = await run$(g); return x + "o"; };`;
const AGAIN = `const run$ = async (f: Work, left = 2): Promise<string> => { try { return await f(); } catch (e) { if (!left) throw e; return await run$(f, left - 1); } };`;
const LOOP = `const run$ = async (f: Work, times = 3) => { let last: unknown; for (let i = 0; i < times; i++) { try { return await f(); } catch (e) { last = e; } } throw last; };`;
const TWO = `const run$ = async (f: Work, g: Work) => { const x = await f(); return x + (await g()); };`;
/** Reads the plan after its hash; another hash, that reads nothing. */
const READS = `async () => { const key = await hash$("a"); return plan.at + key; }`;
const OTHER = `async () => await hash$("b")`;
const COUNTS = `async () => { plan.n++; const key = await hash$("a"); return plan.n + key; }`;
const beside = (call: string) => `const [other] = await Promise.all([${call}, late(plan)]); return other;`;
type Row = readonly [what: string, helpers: string, body: string];

const NONE: readonly Row[] = [
  ["another function", RUN, `const mine = await run$(${READS}); const other = await Promise.all([run$(${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function, by its name", RUN, `const reads = ${READS}; const plain = ${OTHER}; const mine = await run$(reads); const other = await Promise.all([run$(plain), late(plan)]); return [mine, other[0]];`],
  ["another function, that is declared", `${RUN} async function plain$() { return await hash$("b"); }`, `const mine = await run$(${READS}); const other = await Promise.all([run$(plain$), late(plan)]); return [mine, other[0]];`],
  ["another function, by way of a second helper", OUTER, `const mine = await outer$(${READS}); const other = await Promise.all([outer$(${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function, that a second helper is not between", OUTER, `const mine = await outer$(${READS}); const other = await Promise.all([run$(${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function, of a helper that tries again", LOOP, `const mine = await run$(${READS}); const other = await Promise.all([run$(${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function, of a method", `const kit$ = { run: async (f: Work) => { const x = await f(); return x; } };`, `const mine = await kit$.run(${READS}); const other = await Promise.all([kit$.run(${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function beside another run of the helper, while this one counts", RUN, `const mine = await run$(${COUNTS}); const other = await Promise.all([1, 2].map(async () => await run$(${OTHER}))); return [mine, other];`],
];
const ITEM: ReadonlyArray<readonly [...Row, late: string]> = [
  ["it", RUN, beside(`run$(${READS})`), "plan.at"],
  ["it, by way of a second helper", OUTER, beside(`outer$(${READS})`), "plan.at"],
  ["it, of a helper that calls itself", AGAIN, beside(`run$(${READS})`), "plan.at"],
  ["it, of a helper that tries again", LOOP, beside(`run$(${READS})`), "plan.at"],
  // (What it calls in its `catch` is what any call gives it.)
  ["another function, of a helper that calls itself after a failure", AGAIN, `const mine = await run$(${READS}); const other = await Promise.all([run$(${OTHER}), late(plan)]); return [mine, other[0]];`, "plan.at"],
  ["it, by a name that both calls give", RUN, `const reads = ${READS}; const mine = await run$(reads); const other = await Promise.all([run$(reads), late(plan)]); return [mine, other[0]];`, "plan.at"],
  ["it, or another", RUN, `const reads = ${READS}; const plain = ${OTHER}; ${beside(`run$(plan.n ? plain : reads)`)}`, "plan.at"],
  ["it, by a name that had another", RUN, `const reads = ${READS}; let f: Work = ${OTHER}; f = reads; ${beside("run$(f)")}`, "plan.at"],
  ["it, in a list that is spread", RUN, `const all: [Work] = [${READS}]; ${beside("run$(...all)")}`, "plan.at"],
  ["it, as the second of two", TWO, beside(`run$(async () => "", ${READS})`), "plan.at"],
  ["it, as the second of two after a spread of none", TWO, `const none: [] = []; ${beside(`run$(...none, async () => "", ${READS})`)}`, "plan.at"],
  ["it, before another, after a spread of two", `const run$ = async (_: number, __: number, f: Work, g: Work) => { const x = await f(); return x + (await g()); };`, `const two: [number, number] = [1, 2]; ${beside(`run$(...two, ${READS}, async () => "")`)}`, "plan.at"],
  ["it, which the helper calls by the name of the first", `const run$ = async (f: Work, g: Work) => { f = g; const x = await f(); return x; };`, beside(`run$(async () => "", ${READS})`), "plan.at"],
  ["another, which calls it", RUN, `const reads = ${READS}; ${beside("run$(async () => (await reads()) + 1)")}`, "plan.at"],
  ["it, where a parameter of the second helper has another name in the first", `const run$ = async (g: Work, f: Work) => { const x = await f(); return x + (await g()); }; const outer$ = async (f: Work, g: Work) => await run$(f, g);`, beside(`outer$(async () => "", ${READS})`), "plan.at"],
  ["it twice, which counts", RUN, `const each = ${COUNTS}; const x = run$(each); await turn(); const y = run$(each); return [await x, await y];`, "plan.n"],
];
const rows = [...NONE, ...ITEM];
const hashOf = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].slice(0, 2).join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;

describe("a function that is given to a helper, beside another call of that helper which is given", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const text = rows.map(([, more, body], i) => `${hashOf(i)}${more}\nexport const ask$ = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { const plan: Plan = { at: "a", n: 0 }; ${body} } });\n`.replaceAll("$", String(i)));
    a = await app("races-given", `${HEAD}${SHARED}${text.join("")}`);
    out = await compare(a, rows.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  const itemsOf = (i: number) => a.r.findings.filter((f) => f.severity === "manual" && f.message.includes(`mutation add${i} `)).map((f) => f.message);
  it.each(NONE.map(([what], i) => [what, i] as const))("%s: converts, and answers the same", (_, i) => {
    expect(itemsOf(i)).toEqual([]);
    expect(a.r.outputs["b.ts"]).not.toContain(`async function hash${i}(`);
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
  });
  it.each(ITEM.map(([what, , , late], i) => [what, i + NONE.length, late] as const))("%s: is an item", (_, i, late) => {
    expect(itemsOf(i)).toEqual([expect.stringContaining(`before \`${late}\` (b.ts:`)]);
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
  });
});
