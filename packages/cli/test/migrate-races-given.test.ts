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
const SLOW = `const slow = async () => { for (let i = 0; i < 9; i++) await turn(); plan.at = "z"; }; const [, x] = await Promise.all([sign(), send(), slow()]); return x;`;
/** `send` is given nothing that waits, and reads the plan after `share`: late where that waits for the hash of `sign` too. */
const SENT = (sign = "share$", send = sign, more = "") => `${more} const sign = async () => await ${sign}(async () => await hash$("a")); const send = async () => { await ${send}(async () => ""); return plan.at; }; ${SLOW}`;
/** The same, where `sign` keeps the Promise and `send` waits for it. */
const KEPT = (keep: string, wait: string, more: string) => `${more} const sign = async () => { ${keep} }; const send = async () => { await run$(async () => ""); ${wait} return plan.at; }; ${SLOW}`;
const HASHED = `run$(async () => await hash$("a"))`;
/** `send` waits for a gate that `sign` opens after its hash. */
const OPENED = (sign: string, share = "share$") => `let open!: () => void; const gate = new Promise<void>((r) => { open = r; }); const sign = async () => { ${sign} }; const send = async () => { await ${share}(async () => "", () => {}); await gate; return plan.at; }; ${SLOW}`;
/** The same, where `share` opens it, by what `sign` gives it. */
const OPENS = (share: string) => OPENED(`return await ${share}(async () => await hash$("a"), () => open());`, share);
/** `share` knows of a hash that was started before. */
const FIRST = (body: string) => `const first = async () => await hash$("b"); let p: Promise<string> | undefined; const share = async (f: Work) => { ${body} }; p = first(); const sign = async () => await share(async () => await hash$("a")); const send = async () => { await share(async () => ""); return plan.at; }; ${SLOW}`;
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
  ["another function, of a helper that says how long it took", `const run$ = async (name: string, f: Work) => { const from = Date.now(); try { return await f(); } catch (e) { throw new Error(name.trim(), { cause: e }); } finally { console.log(name, (Date.now() - from).toFixed()); } };`, `const mine = await run$("a", ${READS}); const other = await Promise.all([run$("b", ${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function, of a helper that gives its Promise back", `const run$ = async (f: Work) => { return f(); };`, SENT("run$")],
  ["another function, of a helper that only calls it", `const run$ = (f: Work) => f();`, SENT("run$")],
  ["another function, where who has this call is given a text and a function that it gives on", `${RUN} const by$ = async (name: string, f: Work) => { const x = await run$(f); return name.trim() + x; };`, `const mine = await by$("a ", ${READS}); const other = await Promise.all([run$(${OTHER}), late(plan)]); return [mine, other[0]];`],
  ["another function, in a list that is awaited", RUN, `const mine = await Promise.all([1].map(async () => await run$(${READS}))); const other = await Promise.all([run$(${OTHER}), late(plan)]); return [mine, other[0]];`],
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
  // What waits for another call of the helper.
  ["another function, of a helper that shares the first Promise", `let p$: Promise<string> | undefined; const share$ = async (f: Work) => { p$ ??= f(); return await p$; };`, SENT(), "plan.at"],
  ["another function, of a helper that has a `Map` of those under way", ``, SENT("share", "share", `const all = new Map<string, Promise<string>>(); const share = async (f: Work) => { let p = all.get("k"); if (!p) { p = f(); all.set("k", p); } return await p; };`), "plan.at"],
  ["another function, of a helper that is given a `Map` of those under way", `const via$ = async (all: Map<string, Promise<string>>, f: Work) => { const p = all.get("k") ?? f(); all.set("k", p); return await p; };`, SENT("share", "share", `const all = new Map<string, Promise<string>>(); const share = async (f: Work) => await via$(all, f);`), "plan.at"],
  ["another function, of a helper that waits for the one before", `let tail$: Promise<unknown> = Promise.resolve(); const share$ = async (f: Work) => { const was = tail$; const p = f(); tail$ = p; await was; return await p; };`, SENT(), "plan.at"],
  ["another function, of a helper that waits for all that are under way", `const pending$: Promise<string>[] = []; const share$ = async (f: Work) => { const p = f(); pending$.push(p); await Promise.all(pending$); return await p; };`, SENT(), "plan.at"],
  ["another function, of a helper that lets one in at a time", `let busy$: Promise<void> | undefined; const share$ = async (f: Work) => { while (busy$) await busy$; let free!: () => void; busy$ = new Promise((r) => { free = r; }); try { return await f(); } finally { busy$ = undefined; free(); } };`, SENT(), "free()"],
  ["another function, of a helper that keeps the Promise of a second", `${RUN} let p$: Promise<string> | undefined; const share$ = async (f: Work) => { p$ ??= run$(f); return await p$; };`, SENT(), "plan.at"],
  ["another function, of a helper whose second shares it", `let p$: Promise<string> | undefined; const in$ = async (f: Work) => { p$ ??= f(); return await p$; }; const share$ = async (f: Work) => await in$(f);`, SENT(), "plan.at"],
  ["another function, of a helper that calls what it is given after it", `const share$ = async (f: Work, done: () => void) => { const x = await f(); done(); return x; };`, OPENS("share$"), "gate"],
  ["another function, of a helper that calls what it is given after a second helper", `${RUN} const share$ = async (f: Work, done: () => void) => { const x = await run$(f); done(); return x; };`, OPENS("share$"), "gate"],
  ["another function, of a helper that gives the language what to call after it", `const share$ = async (f: Work, done: () => void) => { const x = await f(); queueMicrotask(done); return x; };`, OPENS("share$"), "gate"],
  ["another function, of a helper that waits for another Promise as well", ``, FIRST("if (p) await p; const x = await f(); return x;"), "plan.at"],
  ["another function, of a helper that waits for another Promise, and then for a second helper", RUN, FIRST("if (p) await p; const x = await run$(f); return x;"), "plan.at"],
  ["another function, of a helper that may give another Promise back", ``, FIRST("if (!f.length && p) { await f(); return p; } return await f();"), "plan.at"],
  ["another function, of a helper that gives back what calls it", `const share$ = async (f: Work, done: () => void) => { const x = await f(); return { x, done: () => done() }; };`, OPENED(`const r = await share$(async () => await hash$("a"), () => open()); r.done(); return r.x;`), "gate"],
  ["another function, where who has this call is given what it calls after it", `const share$ = async (f: Work, _: () => void) => await f(); const by$ = async (done: () => void) => { const x = await share$(async () => await hash$("a"), () => {}); done(); return x; };`, OPENED(`return await by$(() => open());`), "gate"],
  ["another function, where who has this call is given that in an object", `const share$ = async (f: Work, _: () => void) => await f(); const by$ = async ({ done }: { done: () => void }) => { const x = await share$(async () => await hash$("a"), () => {}); done(); return x; };`, OPENED(`return await by$({ done: () => open() });`), "done();"],
  ["another function, of a helper that goes over another Promise", ``, FIRST("if (p) for await (const at of [p]) at.trim(); const x = await f(); return x;"), "plan.at"],
  ["another function, of a helper that calls what it is given by a template", `const share$ = async (f: Work, done: (at?: unknown) => void) => { const x = await f(); done\`\`; return x; };`, OPENS("share$"), "done``;"],
  ["another function, where who has this call goes by a `Map`", RUN, KEPT(`p = ALL.get("a")!(); return await p;`, `await p;`, `let p: Promise<string> | undefined; const ALL = new Map([["a", async () => await ${HASHED}]]);`), "p"],
  ["another function, where a list that is given on has this call", `${RUN} let p$: Promise<string> | undefined; const keep$ = async (all: Promise<string>[]) => { p$ = all[0]; return await p$!; };`, KEPT(`return await keep$([${HASHED}]);`, `await p$;`, ""), "p$"],
  ["another function, where who has this call goes by a list", RUN, KEPT(`p = ALL[plan.n]!(); return await p;`, `await p;`, `let p: Promise<string> | undefined; const ALL = [async () => await ${HASHED}];`), "p"],
  ["another function, where the Promise of this call is kept", RUN, KEPT(`p = ${HASHED}; return await p;`, `await p;`, `let p: Promise<string> | undefined;`), "p"],
  ["another function, where the Promise of this call is kept in an object", RUN, KEPT(`return await (box.p = ${HASHED});`, `await box.p;`, `const box: { p?: Promise<string> } = {};`), "box.p"],
  ["another function, where the Promise of this call is kept further up", RUN, KEPT(`p = mine(); return await p;`, `await p;`, `let p: Promise<string> | undefined; const mine = async () => await ${HASHED};`), "p"],
  ["another function, where the list of this call is kept", RUN, KEPT(`p = Promise.all([${HASHED}]); return (await p)[0];`, `await p;`, `let p: Promise<string[]> | undefined;`), "p"],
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
    expect(itemsOf(i)).toEqual([expect.stringContaining(`before \`${late.replaceAll("$", String(i))}\` (b.ts:`)]);
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
  });
});
