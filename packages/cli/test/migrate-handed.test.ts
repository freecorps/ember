// `ember migrate convex` (#238): a Promise that a function is handed, or hands on. A helper that became synchronous
// checks what it asks of its own ctx (callers.ts); what comes to it by a parameter, a field or a callback is checked
// where its `await` was (awaits.ts). Each is an access check, called from a query and from an action, by someone signed
// in and by nobody, as it was written and converted (migrate-app.ts): it answers the same, or fails.
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it, vi } from "vitest";
import { type App, app, type Call, compare, HEAD, type Outcome } from "./migrate-app.ts";

const IDENTITY = 'type Identity = { subject: string };\n';
const fnOf = (kind: "query" | "action", name: string, body: string) => `export const ${name} = ${kind}({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body}\nreturn "secret"; } });\n`;

/**
 * What is written with the check, and how code with a ctx, `C`, asks it. `direct`: how a query asks it with nothing in
 * between, which has to answer as the original did. `open`: it stays asynchronous, with an item. `stays`: so does
 * the query that asks it `direct`ly. `only`: no action calls it.
 */
const CASES: Record<string, { pre: string; ask: string; direct?: string; open?: true; stays?: true; only?: "query" }> = {
  "1: a generic helper that awaits what a callback gives": {
    pre: `async function present<T>(ctx: QueryCtx, load: (c: any) => T) { const row = await load(ctx); if (!row) throw new Error("denied"); return row; }
const R: any = { present };
R.signedIn = async function (this: any, c: any) { await this.present(c, (x: any) => x.auth.getUserIdentity()); };`,
    direct: 'await present(ctx, (x: any) => x.auth.getUserIdentity());',
    ask: "await R.signedIn(C);",
  },
  "2: a value of a type parameter": {
    pre: `async function must<T>(ctx: QueryCtx, x: T) { if (!(await x)) throw new Error("denied"); }
const R: any = { must };
R.signedIn = async function (this: any, c: any) { await this.must(c, c.auth.getUserIdentity()); };`,
    direct: 'await must(ctx, (ctx as any).auth.getUserIdentity());',
    // (Nor is a parameter.)
    stays: true,
    ask: "await R.signedIn(C);",
  },
  "3: a parameter typed as the value": {
    pre: `${IDENTITY}async function must(ctx: QueryCtx, who: Identity | null) { const is = await who; if (!is) throw new Error("denied"); }
const R: any = { must };
R.signedIn = async function (this: any, c: any) { await this.must(c, c.auth.getUserIdentity()); };`,
    direct: 'await must(ctx, (ctx as any).auth.getUserIdentity());',
    // (Nor is a parameter.)
    stays: true,
    ask: "await R.signedIn(C);",
  },
  "4: a field that holds the Promise": {
    pre: `${IDENTITY}async function must(ctx: QueryCtx, s: { who: Identity | null }) { if (!(await s.who)) throw new Error("denied"); }
const R: any = { must };
R.signedIn = async function (this: any, c: any) { await this.must(c, { who: c.auth.getUserIdentity() }); };`,
    direct: 'await must(ctx, { who: (ctx as any).auth.getUserIdentity() });',
    // (A member is not followed: it stays async, with an item.)
    stays: true,
    ask: "await R.signedIn(C);",
  },
  "5: a helper that returns an `any` parameter": {
    pre: `async function same(ctx: QueryCtx, x: any) { return x; }
const R: any = { same };
R.signedIn = async function (this: any, c: any) { if (!(await this.same(c, c.auth.getUserIdentity()))) throw new Error("denied"); };`,
    direct: 'if (!(await same(ctx, (ctx as any).auth.getUserIdentity()))) throw new Error("denied");',
    // (Nor is a parameter.)
    stays: true,
    ask: "await R.signedIn(C);",
  },
  "5: the result of an `any` callback": {
    open: true,
    pre: `async function from(ctx: QueryCtx, src: any) { return src(); }
async function signedIn(ctx: QueryCtx, src: any) { if (!(await from(ctx, src))) throw new Error("denied"); }
const R: any = { signedIn };
R.run = async function (this: any, c: any) { await this.signedIn(c, () => c.auth.getUserIdentity()); };`,
    ask: "await R.run(C);",
  },
  "5: the same, of one that never was async": {
    open: true,
    pre: `function from(ctx: QueryCtx, src: any) { return src(); }
async function signedIn(ctx: QueryCtx, src: any) { if (!(await from(ctx, src))) throw new Error("denied"); }
const R: any = { signedIn };
R.run = async function (this: any, c: any) { await this.signedIn(c, () => c.auth.getUserIdentity()); };`,
    ask: "await R.run(C);",
  },
  "6: a check that returns void, while the function passed stays async": {
    only: "query",
    pre: `async function guarded(ctx: QueryCtx, check: (c: QueryCtx) => void) { await check(ctx); }
const signedIn = async (c: any) => { await sleep(); if (!(await c.auth.getUserIdentity())) throw new Error("denied"); };
const sleep = () => new Promise<void>((r) => setTimeout(r, 0));`,
    ask: "await guarded(C, signedIn);",
  },
  "7: a helper that returns what a library of no type gives": {
    open: true,
    only: "query",
    pre: `const lib: any = { user: async (c: any) => { await new Promise<void>((r) => setTimeout(r, 0)); return await c.auth.getUserIdentity(); } };
async function viewer(ctx: QueryCtx) { return lib.user(ctx); }
async function known(ctx: QueryCtx) { return viewer(ctx); }`,
    ask: 'if (!(await viewer(C))) throw new Error("denied"); if (!(await known(C))) throw new Error("denied");',
  },
};
const refused = (o: Outcome) => "error" in o && /Promise|AsyncHandler/.test(o.error);
/** What the converted app gets: the original's answer, or a refusal of the Promise. */
async function ends(a: App, calls: readonly Call[]) {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const out = await compare(a, calls);
  log.mockRestore();
  for (const [fn, x] of Object.entries(out)) {
    expect(x.original, fn).toEqual([{ error: "denied" }, { value: "secret" }]);
    expect(x.wrote, fn).toBeUndefined();
  }
  return Object.fromEntries(Object.entries(out).map(([fn, x]) => [fn, x.converted.map((o, i) => (JSON.stringify(o) === JSON.stringify(x.original[i]) ? "same" : refused(o) ? "refused" : JSON.stringify(o)))]));
}

describe("a Promise that is handed on is never taken for its value", () => {
  it.each(Object.entries(CASES))("%s", async (name, { pre, ask, direct, open, stays, only }) => {
    const kinds = only ? [only] : (["query", "action"] as const);
    const text = `${HEAD}${pre}\n${kinds.map((k) => fnOf(k, k[0]!, ask.replaceAll("C", k === "query" ? "ctx" : "(ctx as any)"))).join("")}${direct ? fnOf("query", "direct", direct) : ""}`;
    const a = await app(`handed-${name.replace(/\W+/g, "-")}`, text);
    const got = await ends(a, [...kinds.map((kind) => ({ fn: kind[0]!, kind })), ...(direct ? [{ fn: "direct", kind: "query" as const }] : [])]);
    // (In a query `R.signedIn` stays async, which Ember refuses. The action of an `open` one still waits.)
    expect(got).toEqual({ q: ["refused", "refused"], ...(only ? {} : { a: open ? ["same", "same"] : ["refused", "refused"] }), ...(direct ? { direct: stays ? ["refused", "refused"] : ["same", "same"] } : {}) });
    if (stays) expect(a.r.findings.some((f) => f.code === "async-handler" && f.message.includes(" direct stays async"))).toBe(true);
    const items = a.r.findings.filter((f) => f.code === (open ? "async-helper" : "sync-value"));
    expect(items.map((f) => f.severity)).toContain(open ? "manual" : "review");
  });
});

it("a loop over a query that was awaited reads its documents: a query is no Promise", async () => {
  const a = await app("handed-query-loop", `${HEAD}${fnOf("query", "q", `const rows = await ctx.db.query("docs").order("desc");
    let seen = 0;
    for await (const row of rows) if (row.body) seen++;
    if (!(await ctx.auth.getUserIdentity()) || seen !== 1) throw new Error("denied");`)}`);
  expect(await ends(a, [{ fn: "q", kind: "query" }])).toEqual({ q: ["same", "same"] });
  expect(a.text).toContain("for (const row of rows.collect())");
  expect(a.r.findings.filter((f) => f.severity !== "info")).toEqual([]);
});

// The same, at random: what asks (of `ctx`, or of a service that takes a while), what holds the Promise on its way, how
// the helper is typed, and how it waits.
const SEED = Number(process.env.EMBER_BUILDERS_SEED ?? 1);
const HOLDS: Array<{ is: (x: string) => string; get: (v: string) => string; type?: string }> = [
  { is: (x) => x, get: (v) => v, type: "T" },
  { is: (x) => x, get: (v) => v, type: "Identity | null" },
  { is: (x) => x, get: (v) => v, type: "unknown" },
  { is: (x) => `{ a: ${x} }`, get: (v) => `${v}.a`, type: "{ a: T }" },
  { is: (x) => `{ a: ${x} }`, get: (v) => `${v}.a`, type: "{ a?: Identity | null }" },
  { is: (x) => `{ ...{ a: ${x} } }`, get: (v) => `${v}["a"]` },
  { is: (x) => `[${x}]`, get: (v) => `${v}[0]!`, type: "T[]" },
  { is: (x) => `[[${x}]]`, get: (v) => `${v}.flat()[0]` },
  { is: (x) => `() => ${x}`, get: (v) => `${v}()`, type: "() => T" },
  { is: (x) => `() => ${x}`, get: (v) => `${v}()`, type: "() => void" },
  { is: (x) => `new Map<string, any>([["a", ${x}]])`, get: (v) => `${v}.get("a")`, type: "Map<string, any>" },
  { is: (x) => `Object.assign({} as any, { a: ${x} })`, get: (v) => `${v}.a` },
  { is: (x) => `new Box(${x})`, get: (v) => `${v}.a`, type: "Box" },
  { is: (x) => `new Box(${x})`, get: (v) => `${v}.read()`, type: "Box" },
];
const WAITS: Array<(x: string) => string> = [
  (x) => `return await (${x});`,
  (x) => `return ${x};`,
  (x) => `const got = ${x}; return await got;`,
  (x) => `let got: any = null; got = ${x}; return await got;`,
  (x) => `const [got] = await Promise.all([${x}]); return got;`,
  (x) => `const all: any[] = []; all.push(${x}); return (await Promise.all(all))[0];`,
  (x) => `const list = [1].map(() => ${x}); return (await Promise.all(list))[0];`,
  (x) => `for await (const got of [${x}] as any[]) return got; return null;`,
  (x) => `const { got } = { got: ${x} } as any; return await got;`,
  (x) => `const o: any = {}; o.got = ${x}; return await o.got;`,
  (x) => `return ctx ? await (ctx ? ${x} : null) : null;`,
  (x) => `return (await given(ctx, ${x})) ?? null;`,
  (x) => `return await (async () => ${x})();`,
  (x) => `try { return await (${x}); } finally { void 0; }`,
];
it("random Promises, handed on: the same answer, or a refusal", async () => {
  const random = seededRandom(SEED);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  let text = `${HEAD}${IDENTITY}class Box { constructor(readonly a: any) {} read() { return this.a; } }
async function given<T>(ctx: QueryCtx, x: T) { return x; }
const slow: any = async (c: any) => { await new Promise<void>((r) => setTimeout(r, 0)); return await c.auth.getUserIdentity(); };\n`;
  const calls: Call[] = [];
  const asks = new Map<string, string>();
  for (let i = 0; i < 240; i++) {
    const hold = pick(HOLDS);
    const type = hold.type && random() < 0.7 ? hold.type : "any";
    text += `async function take${i}<T>(ctx: QueryCtx, v: ${type}): Promise<any> { ${pick(WAITS)(hold.get("v"))} }\n`;
    const call = random() < 0.5 ? `take${i}` : `R${i}.take`;
    if (call.startsWith("R")) text += `const R${i}: any = { take: take${i} };\n`;
    const ask = pick(["c.auth.getUserIdentity()", "slow(c)"]);
    for (const kind of ["query", "action"] as const) {
      const fn = `${kind[0]}${i}`;
      text += fnOf(kind, fn, `const c: any = ctx; if (!(await ${call}(c, ${hold.is(ask)} as any))) throw new Error("denied");`);
      calls.push({ fn, kind });
      asks.set(fn, ask);
    }
  }
  const a = await app(`handed-random-${SEED}`, text);
  const got = await ends(a, calls);
  const at = (n: string) => `seed ${SEED} ${n}: ${text.split("\n").filter((l) => new RegExp(`\\b(take|R)?${n.slice(1)}\\b|\\b${n}\\b|take${n.slice(1)}\\b`).test(l)).join("\n")}`;
  for (const [fn, xs] of Object.entries(got)) for (const x of xs) expect(["same", "refused"], at(fn)).toContain(x);
  // (It is not that everything is refused.)
  const answered = calls.filter((c) => c.kind === "query" && asks.get(c.fn)!.startsWith("c.") && got[c.fn]!.every((x) => x === "same")).length;
  expect(answered).toBeGreaterThan(5);
}, 120_000);
