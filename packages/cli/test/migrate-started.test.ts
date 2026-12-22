// `ember migrate convex` (#238, #534): a Promise that is not awaited where it is made (src/migrate/started.ts). It is always
// truthy, its error comes later, and a generator is read once: once the call is synchronous each of those is different, so
// the function stays async, with an item. Each case is an access check, called by nobody and by someone signed in, as it was
// written and converted (migrate-app.ts): it answers and writes the same, or it is refused.
import { seededRandom } from "@freecorps/ember-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answered, app, type App, type Call, HEAD, holes, REFUSED } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const COMMON = `async function signedIn(ctx: QueryCtx): Promise<boolean> { return (await ctx.auth.getUserIdentity()) !== null; }
async function guard(ctx: QueryCtx) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return true; }
async function save(ctx: MutationCtx, by: string) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); await ctx.db.insert("audit", { by }); return true; }
async function* each(ctx: QueryCtx) { yield await signedIn(ctx); }
async function* saves(ctx: MutationCtx) { yield await ctx.db.insert("audit", { by: "a" }); yield await ctx.db.insert("audit", { by: "b" }); }
`;
// The original leaves Promises alone that fail (`try { ps.push(guard(ctx)) } catch {}` and no more): Convex says so in its log.
let others: NodeJS.UnhandledRejectionListener[] = [];
const ignore = () => {};
beforeAll(() => {
  others = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection").on("unhandledRejection", ignore);
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 0));
  process.off("unhandledRejection", ignore);
  for (const f of others) process.on("unhandledRejection", f);
});
interface Case {
  body: string;
  /** Beside it, in the module. */
  pre?: string;
  kind?: "mutation";
  /** It becomes synchronous: what is asked is exact. The others stay async. */
  converts?: true;
}
const DENIED = 'return "denied";';
const CASES: Record<string, Record<string, Case>> = {
  "an iterator is read once": {
    "a direct call of a generator": { converts: true, body: `for await (const ok of each(ctx)) if (!ok) ${DENIED}` },
    "an array written there": { converts: true, body: `for await (const ok of [signedIn(ctx), signedIn(ctx)]) if (!ok) ${DENIED}` },
    "a mutation over a direct call": { converts: true, kind: "mutation", body: "for await (const _ of saves(ctx)) void 0;" },
    "a generator under another name": { pre: "const other: (ctx: QueryCtx) => AsyncGenerator<boolean> = each;", body: `for await (const ok of other(ctx)) if (!ok) ${DENIED}` },
    "a generator of an object": { pre: "const G: any = { each };", body: `for await (const ok of G.each(ctx)) if (!ok) ${DENIED}` },
    "a generator of a typed object": { pre: "const H = { each };", body: `for await (const ok of H.each(ctx)) if (!ok) ${DENIED}` },
    "one that is handed to a helper": { pre: "async function every(ctx: QueryCtx, xs: any) { await ctx.db.query(\"docs\").first(); for await (const ok of xs) if (!ok) return false; return true; }", body: `if (!(await every(ctx, each(ctx)))) ${DENIED}` },
    "the same, typed as a list": { pre: "async function all(ctx: QueryCtx, xs: boolean[]) { await ctx.db.query(\"docs\").first(); for await (const ok of xs) if (!ok) return false; return true; }", body: `if (!(await all(ctx, each(ctx) as any))) ${DENIED}` },
    "a mutation that writes for each": { kind: "mutation", pre: "async function put(ctx: MutationCtx, xs: any[]) { for await (const by of xs) await ctx.db.insert(\"audit\", { by }); }\nfunction* names() { yield \"a\"; yield \"b\"; }", body: "await put(ctx, names() as any);" },
    "a generator that yields Promises": { pre: "function* later(ctx: QueryCtx) { yield signedIn(ctx); }", body: `for await (const ok of later(ctx)) if (!ok) ${DENIED}` },
    "a `yield*` of a direct call": { converts: true, pre: "async function* both(ctx: QueryCtx) { yield* each(ctx); yield* [signedIn(ctx)]; }", body: `for await (const ok of both(ctx)) if (!ok) ${DENIED}` },
    "a `yield*` of what is given": { pre: "async function* only(ctx: QueryCtx, xs: any) { await ctx.db.query(\"docs\").first(); yield* xs; }", body: `for await (const ok of only(ctx, each(ctx))) if (!ok) ${DENIED}` },
  },
  "a Promise is always truthy": {
    "a const that may have none": { body: `const p = id ? signedIn(ctx) : undefined; if (p && !(await p)) ${DENIED}` },
    "one that is put in a list if there is one": { body: `const ps: Array<Promise<boolean>> = []; const p = id ? signedIn(ctx) : undefined; if (p) ps.push(p); if (!(await Promise.all(ps)).every(Boolean)) ${DENIED}` },
    "a parameter that may be left out": { pre: "async function gate<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query(\"docs\").first(); if (extra && !(await extra)) return false; return true; }", body: `if (!(await gate(ctx, signedIn(ctx)))) ${DENIED}` },
    "a parameter that is returned": { pre: "async function or(ctx: QueryCtx, extra: any) { await ctx.db.query(\"docs\").first(); if (extra) return extra; return true; }", body: `if (!(await or(ctx, signedIn(ctx)))) ${DENIED}` },
    "a parameter that another awaits": { pre: "async function inner<T>(ctx: QueryCtx, x: T) { await ctx.db.query(\"docs\").first(); return await x; }\nasync function outer<T>(ctx: QueryCtx, x: T) { if (x && !(await inner(ctx, x))) return false; return true; }", body: `if (!(await outer(ctx, signedIn(ctx)))) ${DENIED}` },
    "a write that is skipped": { kind: "mutation", pre: "async function old(ctx: MutationCtx) { return await ctx.db.query(\"audit\").first(); }", body: 'const is = old(ctx); if (is) { if (!(await is)) await ctx.db.insert("audit", { by: "x" }); }' },
    "`instanceof Promise`": { body: `const r = signedIn(ctx); const ok = r instanceof Promise ? await r : true; if (!ok) ${DENIED}` },
    "the same, of a parameter": { pre: "async function settle(ctx: QueryCtx, r: any) { await ctx.db.query(\"docs\").first(); return r instanceof Promise ? await r : true; }", body: `if (!(await settle(ctx, signedIn(ctx)))) ${DENIED}` },
    "`typeof r?.then`": { pre: "async function then(ctx: QueryCtx, r: any) { await ctx.db.query(\"docs\").first(); return typeof r?.then === \"function\" ? await r : true; }", body: `if (!(await then(ctx, signedIn(ctx)))) ${DENIED}` },
    "a function that says what it is": { pre: "const isPromise = (x: any): x is Promise<unknown> => typeof x?.then === \"function\";", body: `const r: any = signedIn(ctx); const ok = isPromise(r) ? await r : true; if (!ok) ${DENIED}` },
    "a member": { body: `const box: any = {}; box.p = signedIn(ctx); if (box.p && !(await box.p)) ${DENIED}` },
    "a member under its own name": { body: `const box: any = { p: signedIn(ctx) }; const { p } = box; if (box.p && !(await p)) ${DENIED}` },
    "`??` and an `await` of both": { pre: "async function first(ctx: QueryCtx, x: any) { return await (x ?? ctx.db.query(\"docs\").first()); }\nasync function who(ctx: QueryCtx) { return await ctx.auth.getUserIdentity(); }", body: `if (!(await first(ctx, who(ctx)))) ${DENIED}` },
    "a list without what is not there": { body: `const oks = await Promise.all([true, signedIn(ctx)].filter(Boolean)); if (!oks.every(Boolean)) ${DENIED}` },
    "the same, by a name": { body: `const ps = [signedIn(ctx)]; const some = ps.filter((p) => p); if (!(await Promise.all(some)).every(Boolean)) ${DENIED}` },
    "how many of a list there are": { body: `const ps = [signedIn(ctx)]; if (!ps.filter(Boolean).length) return "none"; if (!(await Promise.all(ps)).every(Boolean)) ${DENIED}` },
    "what it is as a text": { body: `const p = signedIn(ctx); if (String(p) === "false") return "none"; if (!(await p)) ${DENIED}` },
    "one of a list": { body: `const ps = [signedIn(ctx)]; const p = ps[0]; if (p && !(await p)) ${DENIED}` },
    "each of a list": { body: `for (const p of [signedIn(ctx)]) if (p && !(await p)) ${DENIED}` },
    "a list, emptied one by one": { body: `const ps = [signedIn(ctx)]; let p; while ((p = ps.pop())) if (!(await p)) ${DENIED}` },
    "in a function inside": { body: `const p = id ? signedIn(ctx) : undefined; const is = async () => (p ? await p : true); if (!(await is())) ${DENIED}` },
    "in a function that is not async": { pre: "function either(ctx: QueryCtx) { const p = signedIn(ctx); if (p) return p; return Promise.resolve(true); }", body: `if (!(await either(ctx))) ${DENIED}` },
    "a const that is awaited": { converts: true, body: `const p = signedIn(ctx); const n = 1; if (!(await p) || n > 1) ${DENIED}` },
    "one that is returned": { converts: true, pre: "async function same(ctx: QueryCtx) { const p = signedIn(ctx); return p; }", body: `if (!(await same(ctx))) ${DENIED}` },
    "a list that is awaited": { converts: true, body: `const ps: Array<Promise<boolean>> = [signedIn(ctx)]; ps.push(signedIn(ctx)); const all = [...ps, signedIn(ctx)]; if (all.length !== 3 || !(await Promise.all(all)).every(Boolean)) ${DENIED}` },
    "what was awaited is tested": { converts: true, body: `const row = await ctx.db.get(id); if (!row || !(await signedIn(ctx))) ${DENIED}` },
    "a document that is tested, and awaited": { converts: true, pre: 'async function has(ctx: QueryCtx, row: Doc<"docs"> | null) { if (!row) return false; const is = await row; return !!is && (await signedIn(ctx)); }', body: `if (!(await has(ctx, await ctx.db.get(id)))) ${DENIED}` },
  },
  "an error comes when it is awaited": {
    "a list filled in a `try`": { body: 'const ps: Array<Promise<boolean>> = []; try { ps.push(guard(ctx)); } catch { void 0; } await Promise.all(ps);' },
    "a mutation, the same": { kind: "mutation", body: 'const ps: Array<Promise<boolean>> = []; for (const by of ["a", "b"]) { try { ps.push(save(ctx, by)); } catch { void 0; } } await Promise.all(ps);' },
    "filled by a callback in a `try`": { body: 'const ps: Array<Promise<boolean>> = []; try { [1, 2].forEach(() => { ps.push(guard(ctx)); }); } catch { void 0; } await Promise.all(ps);' },
    "filled by a function called in a `try`": { pre: "function fill(ctx: QueryCtx, ps: Array<Promise<boolean>>) { ps.push(guard(ctx)); }", body: 'const ps: Array<Promise<boolean>> = []; try { fill(ctx, ps); } catch { void 0; } await Promise.all(ps);' },
    "a const returned in a `try`": { pre: "async function safe(ctx: QueryCtx) { try { const p = guard(ctx); return p; } catch { return true; } }", body: "await safe(ctx);" },
    "a call returned in a `try`": { pre: "async function safe2(ctx: QueryCtx) { try { return guard(ctx); } catch { return true; } }", body: "await safe2(ctx);" },
    "a `finally` that writes": { kind: "mutation", pre: 'async function last(ctx: MutationCtx) { try { return ctx.db.query("audit").collect(); } finally { await ctx.db.insert("audit", { by: "x" }); } }', body: "return (await last(ctx)).length;" },
    "started in a `try`, awaited after it": { body: `let p: Promise<boolean> | null = null; try { p = guard(ctx); } catch { p = null; } await p;` },
    "filled by a function that is given it": { pre: "function put(to: any[], make: () => any) { to.push(make()); }", body: 'const ps: any[] = []; try { put(ps, () => guard(ctx)); } catch { void 0; } await Promise.all(ps);' },
    "the same, awaited in a `try`": { pre: "function put2(to: any[], make: () => any) { to.push(make()); }", body: 'const ps: any[] = []; put2(ps, () => guard(ctx)); try { await Promise.all(ps); } catch { return "caught"; }' },
    "a callback of what is awaited": { converts: true, pre: "async function run<T>(ctx: QueryCtx, f: (c: any) => T) { await ctx.db.query(\"docs\").first(); return await f(ctx); }", body: 'try { await run(ctx, (c) => guard(c)); } catch { return "caught"; }' },
    "started before the `try` that waits": { pre: "async function before(ctx: QueryCtx) { const p = guard(ctx); try { return await p; } catch { return false; } }", body: "return await before(ctx);" },
    "awaited in a `try` inside": { body: 'let is = "a"; try { const p = guard(ctx); try { await p; } catch { is = "b"; } } catch { is = "c"; } return is;' },
    "left alone in a `try`": { body: 'try { void guard(ctx).catch(() => null); guard(ctx).then(() => 1, () => 2); } catch { return "caught"; }' },
    "awaited in the same `try`": { converts: true, body: 'try { const p = guard(ctx); const ps = [guard(ctx)]; await p; await Promise.all(ps); await Promise.all([1, 2].map(() => guard(ctx))); return await guard(ctx); } catch { return "caught"; }' },
    "all of it in a function called in a `try`": { converts: true, pre: "async function inside(ctx: QueryCtx) { const p = guard(ctx); return await p; }", body: 'try { await inside(ctx); } catch { return "caught"; }' },
  },
  "`Promise.all` gives an array of its own": {
    "a list that is emptied": { converts: true, body: `const batch: Array<Promise<boolean>> = [signedIn(ctx)]; const results = await Promise.all(batch); batch.length = 0; if (!results.length || results.some((x) => !x)) ${DENIED}` },
    "a list that is filled again": { converts: true, kind: "mutation", body: 'const batch: any[] = []; let n = 0; for (const by of ["a", "b"]) { batch.push(ctx.db.insert("audit", { by })); const done = await Promise.all(batch); batch.push(1); n += done.length; } return n;' },
    "a result that is changed": { converts: true, pre: "const KINDS = [1, 2];", body: "const mine = await Promise.all(KINDS); mine.push(3); return mine.length;" },
    "values, by a parameter": { pre: "async function sum(ctx: QueryCtx, xs: number[]) { await ctx.db.query(\"docs\").first(); const mine = await Promise.all(xs); xs.length = 0; return mine.length; }", body: "return await sum(ctx, [1, 2, 3]);" },
  },
};
const head = HEAD.replace('from "./_generated/server";\nimport { action', 'from "./_generated/server";\nimport type { Doc } from "./_generated/dataModel";\nimport { action');
const fnOf = (name: string, c: Case) => `${c.pre ? `${c.pre}\n` : ""}export const ${name} = ${c.kind ?? "query"}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${c.body}\nreturn "secret"; } });\n`;
/** Whether the function converts, by what was written of it. */
const isAsync = (a: App, name: string) => new RegExp(`const ${name} = \\w+\\(\\{[^\\n]*handler: async`).test(a.text);

describe("a Promise that is not awaited where it is made", () => {
  for (const [title, cases] of Object.entries(CASES))
    it(title, async () => {
      const names = Object.keys(cases);
      const a = await app(`started-${title.replace(/\W+/g, "-")}`, `${head}${COMMON}${names.map((n, i) => fnOf(`f${i}`, cases[n]!)).join("")}`);
      const out = await answered(a, names.map((n, i): Call => ({ fn: `f${i}`, kind: cases[n]!.kind ?? "query" })));
      const label = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([f, x]) => [names[Number(f.slice(1))], x]));
      expect(label(holes(out))).toEqual({});
      expect(names.filter((_, i) => !isAsync(a, `f${i}`))).toEqual(names.filter((n) => cases[n]!.converts));
      // Each that stays async says so; the others answer, and leave nothing to do.
      const items = a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
      for (const [i, n] of names.entries()) {
        const converts = !!cases[n]!.converts;
        expect(items.some((m) => m.includes(` f${i} stays async`)), n).toBe(!converts);
        expect(out[`f${i}`]!.converted.includes(REFUSED), n).toBe(!converts);
      }
    }, 120_000);

  it("the codemod changes nothing when it runs again on what it wrote", () => {
    const left: string[] = [];
    for (const cases of Object.values(CASES))
      for (const [n, c] of Object.entries(cases)) {
        const first = migrateFiles({ "b.ts": `${head}${COMMON}${fnOf("f", c)}` });
        const again = migrateFiles({ "b.ts": first.outputs["b.ts"]! });
        if (Object.keys(again.outputs).length) left.push(n);
      }
    // (Where nothing waits in the same function, what was async cannot be told from what never was: docs/migrate-from-convex.md.)
    expect(left).toEqual(["a parameter that another awaits", "in a function that is not async", "filled by a function called in a `try`", "a const returned in a `try`", "a call returned in a `try`", "filled by a function that is given it", "the same, awaited in a `try`"]);
  }, 240_000);

  it("the item names the call, the place, and what to write", async () => {
    const { r } = await app("started-items", `${head}${COMMON}
export const tested = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => {
  const p = id ? signedIn(ctx) : undefined;
  if (p && !(await p)) return "denied";
} });
export const tried = query({ args: {}, handler: async (ctx) => {
  try {
    return guard(ctx);
  } catch {
    return false;
  }
} });
export const looped = query({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => {
  for await (const ok of ids.map(() => signedIn(ctx))) if (!ok) return "denied";
} });
`, {}, true);
    const why = (name: string) => r.findings.find((f) => f.message.includes(` ${name} stays async`))!.message;
    expect(why("tested")).toContain("uses `p && !(await p)` (line 18) without waiting for `signedIn(ctx)`: it is a Promise there, always truthy, and once synchronous it is the value. Await it first, and test what it gives (line 18)");
    expect(why("tried")).toContain("calls `guard(ctx)` inside a `try` that does not wait for it: its error skips that `try`, and once synchronous would reach it. Await it there, or call it outside the `try` (line 22)");
    expect(why("looped")).toContain("loops over `ids.map(() => signedIn(ctx))` with `for await`, and what it gives is not known here");
    expect(r.roots.roots.map((x) => [x.kind, x.label])).toContainEqual(["started-promise", "guard(ctx)"]);
  });
});

// The same, at random: what is asked, how it is started and held, where, and what is done with it.
const SEED = Number(process.env.EMBER_BUILDERS_SEED ?? 1);
const ASKS = ["signedIn(ctx)", "guard(ctx)", "R.signedIn(ctx)", "ctx.auth.getUserIdentity()", "signedIn(ctx).then((x) => x)"];
/** How it is started (`S` is the call), and the name of what holds it. */
const STARTS: Array<{ code: string; of: "one" | "list" | "loop" }> = [
  { of: "one", code: "const p = S;" },
  { of: "one", code: "const p: any = id ? S : S;" },
  { of: "one", code: "const p = id ? S : undefined;" },
  { of: "one", code: "let p: any; IN{ p = S; }" },
  { of: "one", code: "const box = { p: S }; const { p } = box;" },
  { of: "one", code: "const [p] = [S];" },
  { of: "one", code: "const p = same(ctx, S);" },
  { of: "list", code: "const ps: Array<Promise<any>> = [S]; ps.push(S);" },
  { of: "list", code: "const ps = [1, 2].map(() => S);" },
  { of: "list", code: "const ps: any[] = []; IN{ ps.push(S); }" },
  { of: "list", code: "const ps: any[] = []; IN{ for (const _ of [1, 2]) ps.push(S); }" },
  { of: "list", code: "const ps: any[] = []; IN{ [1, 2].forEach(() => { ps.push(S); }); }" },
  { of: "list", code: "const ps: any[] = []; IN{ fill(ps, () => S); }" },
  { of: "loop", code: "const xs = () => each(ctx);" },
  { of: "loop", code: "async function* xs() { yield S; }" },
  { of: "loop", code: "const made: any = [S]; const xs = () => made;" },
  { of: "loop", code: "function* xs() { yield S; }" },
];
const USES: Record<"one" | "list" | "loop", string[]> = {
  one: [
    "if (!(await p)) NO", "const got = await p; if (!got) NO", "const all = await Promise.all([p, S]); if (all.some((x) => !x)) NO",
    "if (!(await p)) NO", "if (p && !(await p)) NO", "if (!p || !(await p)) NO", "const ok = p instanceof Promise ? await p : true; if (!ok) NO", "if (p) { const ok = await p; if (!ok) NO }", "const all: any[] = []; if (p) all.push(p); if (!(await Promise.all(all)).every(Boolean)) NO",
    "if (!(await gate(ctx, p))) NO", "if (!(await given(ctx, p))) NO", "if (!(await (p ?? true))) NO", "const [ok] = await Promise.all([p]); if (!ok) NO", 'const ok = typeof p?.then === "function" ? await p : true; if (!ok) NO', "const q = p; if (q !== undefined && !(await p)) NO",
  ],
  list: [
    "if (!(await Promise.all(ps)).every(Boolean)) NO", "const got = await Promise.all(ps); ps.length = 0; if (!got.length || !got.every(Boolean)) NO", "if (!(await Promise.all(ps.filter(Boolean))).every(Boolean)) NO", "for (const p of ps) if (p && !(await p)) NO", "for await (const ok of ps) if (!ok) NO",
    "let p; while ((p = ps.shift())) if (!(await p)) NO", "const got = await Promise.all(ps); ps.splice(0, ps.length, true); if (got.some((x) => !x)) NO", "await Promise.all(ps); const rest = [...ps]; if (!(await Promise.all(rest)).every(Boolean)) NO",
  ],
  loop: ["for await (const ok of xs()) if (!ok) NO", "const it: any = xs(); for await (const ok of it) if (!ok) NO", "if (!(await every(ctx, xs() as any))) NO", "for await (const ok of again(ctx, xs() as any)) if (!ok) NO"],
};
const TRIES = ["X", "X", "X", 'try { X } catch { log.push("a"); }', 'try { X } finally { log.push("b"); }'];
it("random Promises, started and awaited apart: the same answer, or a refusal", async () => {
  const random = seededRandom(SEED);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  let text = `${head}${COMMON}const R: any = { signedIn };
async function same<T>(ctx: QueryCtx, x: T) { return x; }
async function gate<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); if (extra && !(await extra)) return false; return true; }
async function given<T>(ctx: QueryCtx, x: T) { if (x) return x; return true; }
async function every(ctx: QueryCtx, xs: boolean[]) { await ctx.db.query("docs").first(); for await (const ok of xs) if (!ok) return false; return true; }
async function* again(ctx: QueryCtx, xs: boolean[]) { await ctx.db.query("docs").first(); yield* xs; }
function fill(to: any[], make: () => any) { to.push(make()); }\n`;
  const calls: Call[] = [];
  const N = 160;
  for (let i = 0; i < N; i++) {
    const start = pick(STARTS);
    const code = start.code.replace(/IN\{ (.*?) \}(?= |$)/, (_, x: string) => pick(TRIES).replace("X", () => x)).replaceAll("S;", `${pick(ASKS)};`).replaceAll("S]", `${pick(ASKS)}]`).replaceAll("S)", `${pick(ASKS)})`).replaceAll("S :", `${pick(ASKS)} :`);
    const use = pick(TRIES).replace("X", () => pick(USES[start.of]).replace("S]", () => `${pick(ASKS)}]`).replaceAll("NO", 'return `denied ${log}`;'));
    text += `export const r${i} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const log: string[] = []; ${pick(TRIES).replace("X", () => `${code} ${use}`)} return \`secret \${log}\`; } });\n`;
    calls.push({ fn: `r${i}`, kind: "query" });
  }
  const a = await app(`started-random-${SEED}`, text);
  const out = await answered(a, calls);
  const bad = holes(out);
  // A check that is written there may refuse a Promise that the original waited for: never the other way.
  const refused = (x: unknown) => /AsyncHandler|given a Promise/.test(JSON.stringify(x));
  for (const [fn, x] of Object.entries(bad)) if (x.converted.every((c, i) => refused(c) || c === REFUSED || JSON.stringify(c) === JSON.stringify(x.original[i]))) delete bad[fn];
  expect(Object.fromEntries(Object.entries(bad).map(([fn, x]) => [text.split("\n").find((l) => l.includes(` ${fn} =`)), x])), `seed ${SEED}`).toEqual({});
  // (It is not that every one is refused.)
  expect(calls.filter((c) => out[c.fn]!.converted.every((x) => x !== REFUSED && !refused(x))).length).toBeGreaterThan(N / 40);
}, 240_000);
