// `ember migrate convex` (#238, #534): a Promise that is not awaited where it is made (src/migrate/started.ts). It is always
// truthy, its error comes later, and a generator is read once: once the call is synchronous each of those is different, so
// the function stays async, with an item. Each case is an access check, called by nobody and by someone signed in, as it was
// written and converted (migrate-app.ts): it answers and writes the same, or it is refused.
import { seededRandom } from "@freecorps/ember-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answered, app, type App, type Call, HEAD, holes, REFUSED } from "./migrate-app.ts";
import { answers, migrateFiles } from "./migrate-oracle.ts";

/** What the cases call. Each has its own copy of what it uses: one that has to stay async would keep the others async too. */
const HELPERS: Record<string, string> = {
  signedIn: "async function signedIn(ctx: QueryCtx): Promise<boolean> { return (await ctx.auth.getUserIdentity()) !== null; }",
  guard: 'async function guard(ctx: QueryCtx) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return true; }',
  save: 'async function save(ctx: MutationCtx, by: string) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); await ctx.db.insert("audit", { by }); return true; }',
  each: "async function* each(ctx: QueryCtx) { yield await signedIn(ctx); }",
  saves: 'async function* saves(ctx: MutationCtx) { yield await ctx.db.insert("audit", { by: "a" }); yield await ctx.db.insert("audit", { by: "b" }); }',
  allow: 'async function allow<T>(ctx: QueryCtx, x: T) { await ctx.db.query("docs").first(); return !!(await x); }',
  same: "async function same<T>(ctx: QueryCtx, x: T) { return x; }",
  gate: 'async function gate<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); if (extra && !(await extra)) return false; return true; }',
  given: "async function given<T>(ctx: QueryCtx, x: T) { if (x) return x; return true; }",
  every: 'async function every(ctx: QueryCtx, xs: boolean[]) { await ctx.db.query("docs").first(); for await (const ok of xs) if (!ok) return false; return true; }',
  again: 'async function* again(ctx: QueryCtx, xs: boolean[]) { await ctx.db.query("docs").first(); yield* xs; }',
  fill: "function fill(to: any[], make: () => any) { to.push(make()); }",
  R: "const R: any = { signedIn };",
  Box: "class Box<T> { p: T; constructor(p: T) { this.p = p; } }",
  rest: "const rest = <T,>(...xs: T[]) => xs;",
  self: "const self = <T,>(x: T) => x;",
  twice: "const twice = <T,>(x: T) => self(x);",
  run: "const run = <T,>(f: () => T) => f();",
};
/** `code` with a copy of every helper it uses before it, under names of its own. */
function own(code: string, id: number, more: Record<string, string> = {}): string {
  const all = { ...HELPERS, ...more };
  const used = new Set<string>();
  const find = (text: string): void => {
    for (const [name, is] of Object.entries(all)) if (!used.has(name) && !new RegExp(`function\\*? ${name}\\b|const ${name}\\b`).test(code) && new RegExp(`(?<![."'\\w])${name}\\b(?!")`).test(text)) used.add(name), find(is);
  };
  find(code);
  const mine = (text: string): string => [...used].reduce((t, name) => t.replace(new RegExp(`(?<![."'\\w])${name}\\b(?!")`, "g"), `${name}_${id}`), text);
  return `${Object.keys(all).filter((x) => used.has(x)).map((x) => `${mine(all[x]!)}\n`).join("")}${mine(code)}`;
}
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
    "an order that waits": { body: `const less: any = async () => ((await signedIn(ctx)) ? -1 : 1); const xs: any[] = ["a", "secret"].sort((a, b) => less(a, b)); if (xs[0] !== "a") return "sorted"; if (!(await signedIn(ctx))) ${DENIED}` },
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
    "a statement of its own in a `try`": { body: 'try { guard(ctx); } catch { return "caught"; }' },
    "a name that nothing reads, in a `try`": { body: 'try { const p = guard(ctx); } catch { return "caught"; }' },
    "a statement of its own, in a function called in a `try`": { pre: "async function tell(ctx: QueryCtx) { guard(ctx); }", body: 'try { await tell(ctx); } catch { return "caught"; }' },
    "the same, two calls away": { pre: "async function tell1(ctx: QueryCtx) { void guard(ctx); }\nasync function tell2(ctx: QueryCtx) { await tell1(ctx); }", body: 'try { await tell2(ctx); } catch { return "caught"; }' },
    "the same, given by its name": { body: 'const tell3 = () => { guard(ctx); }; try { [1].forEach(tell3); } catch { return "caught"; }' },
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
  "it goes where it is not followed": {
    "a member that is handed on": { pre: "async function t1r<T>(ctx: QueryCtx, o: { extra?: T }) { await ctx.db.query(\"docs\").first(); return await o.extra; }\nasync function t1<T>(ctx: QueryCtx, o: { extra?: T }) { if (!o.extra) return true; return await t1r(ctx, o); }", body: `if (!(await t1(ctx, { extra: signedIn(ctx) }))) ${DENIED}` },
    "a member that is put in a list": { pre: "async function t2<T>(ctx: QueryCtx, o: { extra?: T }) { const ps: unknown[] = []; if (o.extra) ps.push(o.extra); await ctx.db.query(\"docs\").first(); return (await Promise.all(ps)).every(Boolean); }", body: `if (!(await t2(ctx, { extra: signedIn(ctx) }))) ${DENIED}` },
    "a list that a helper filters": { pre: "async function t3<T>(ctx: QueryCtx, xs: T[]) { await ctx.db.query(\"docs\").first(); for (const x of xs.filter(Boolean)) if (!(await x)) return false; return true; }", body: `if (!(await t3(ctx, [signedIn(ctx), id ? signedIn(ctx) : null]))) ${DENIED}` },
    "the same, as the rest of its arguments": { pre: "async function t4<T>(ctx: QueryCtx, ...xs: T[]) { await ctx.db.query(\"docs\").first(); for (const x of xs.filter(Boolean)) if (!(await x)) return false; return true; }", body: `if (!(await t4(ctx, signedIn(ctx), id ? signedIn(ctx) : null))) ${DENIED}` },
    "a field of a class": { pre: "class Gate<T> { constructor(private x: T) {} has() { return !!this.x; } async ok(ctx: QueryCtx) { await ctx.db.query(\"docs\").first(); return await this.x; } }", body: `const g = new Gate(signedIn(ctx)); if (g.has() && !(await g.ok(ctx))) ${DENIED}` },
    "a member that may have none": { body: `const box = { p: id ? signedIn(ctx) : undefined }; if (box.p && !(await allow(ctx, box.p))) ${DENIED}` },
    "a list of objects": { body: `const jobs = [1, 2].map((x) => ({ x, p: signedIn(ctx) })); for (const j of jobs.filter((j) => j.p)) if (!(await allow(ctx, j.p))) ${DENIED}` },
    "the values of an object": { body: `for (const p of Object.values({ a: signedIn(ctx), b: null }).filter(Boolean)) if (!(await allow(ctx, p))) ${DENIED}` },
    "a Map": { body: `const m = new Map<string, Promise<boolean>>(); m.set("a", signedIn(ctx)); const p = m.get("a"); if (p && !(await allow(ctx, p))) ${DENIED}` },
    "a pattern inside a pattern": { body: `const { a: { p } } = { a: { p: signedIn(ctx) } }; if (p && !(await allow(ctx, p))) ${DENIED}` },
  },
  "its error is caught in another function": {
    "a callback given by its name": { kind: "mutation", body: 'const ps: any[] = []; const add = (x: string) => { ps.push(save(ctx, x)); }; try { ["a"].forEach(add); } catch { void 0; } await Promise.all(ps);' },
    "a `try` around the `await` of a parameter": { pre: "async function e2<T>(ctx: QueryCtx, p: T) { try { return await p; } catch { await ctx.db.query(\"docs\").first(); return \"caught\"; } }", body: "return await e2(ctx, guard(ctx));" },
    "the same, over a list": { pre: "async function e3<T>(ctx: QueryCtx, xs: T[]) { try { for (const x of xs) await x; return true; } catch { await ctx.db.query(\"docs\").first(); return \"caught\"; } }", body: "return await e3(ctx, [guard(ctx)]);" },
    "the same, of a member": { pre: "async function e4<T>(ctx: QueryCtx, o: { p: T }) { try { return await o.p; } catch { await ctx.db.query(\"docs\").first(); return \"caught\"; } }", body: "return await e4(ctx, { p: guard(ctx) });" },
    "a function there that waits": { body: 'const p = guard(ctx); const wait = async () => await p; try { await wait(); } catch { return "caught"; }' },
    "a function that is kept, and called in a `try`": { body: 'const kept: any = { on: [async () => guard(ctx)] }; try { for (const f of kept.on.concat()) f(); } catch { return "caught"; }' },
    "a function that is given to a package": { body: 'const f: any = keep(async () => { await guard(ctx); }); try { f(); } catch { return "caught"; }' },
    "a function there that returns it": { body: 'const p = guard(ctx); const wait = () => p; try { await wait(); } catch { return "caught"; }' },
    "a function that makes the callback": { kind: "mutation", pre: "const starter = (ctx: MutationCtx, ps: any[]) => (x: string) => { ps.push(save(ctx, x)); };", body: 'const ps: any[] = []; try { ["a"].forEach(starter(ctx, ps)); } catch { void 0; } await Promise.all(ps);' },
    "a function that calls the callback": { kind: "mutation", pre: "const twice = (f: (x: string) => void) => { f(\"a\"); f(\"b\"); };", body: 'const ps: any[] = []; const add = (x: string) => { ps.push(save(ctx, x)); }; try { twice(add); } catch { void 0; } await Promise.all(ps);' },
    "an object that holds it": { pre: "function e8(ctx: QueryCtx) { return { p: guard(ctx) }; }\nasync function wait8<T>(ctx: QueryCtx, x: T) { await ctx.db.query(\"docs\").first(); return await x; }", body: "let s: any; try { s = e8(ctx); } catch { s = null; } await wait8(ctx, s?.p);" },
    "a constructor that starts it": { pre: "class E9 { p: any; constructor(ctx: QueryCtx) { this.p = guard(ctx); } }\nasync function wait9<T>(ctx: QueryCtx, x: T) { await ctx.db.query(\"docs\").first(); return await x; }", body: "let s: any; try { s = new E9(ctx); } catch { s = null; } await wait9(ctx, s?.p);" },
  },
  "what runs between the call and its `await`": {
    "a way out": { body: 'const p = guard(ctx); if (id) return "none"; await p;' },
    "a way out, in a `try`": { body: 'try { const p = guard(ctx); if (id) return "none"; await p; } catch { return "caught"; }' },
    "a variable that is set, in a `try`": { body: 'let n = 0; try { const p = guard(ctx); n = 1; await p; } catch { return String(n); }' },
    "a list that is changed, in a `try`": { body: 'const log: string[] = []; try { const p = guard(ctx); log.push("a"); await p; } catch { return log.join(); }' },
    "a write, in a `try`": { kind: "mutation", body: 'try { const p = guard(ctx); await ctx.db.insert("audit", { by: "b" }); await p; } catch { return "caught"; }' },
    "a write, in a function that is called in a `try`": { kind: "mutation", pre: 'async function both(ctx: MutationCtx) { const p = guard(ctx); await ctx.db.insert("audit", { by: "b" }); await p; }', body: 'try { await both(ctx); } catch { return "caught"; }' },
    "a write, of a call that writes": { kind: "mutation", body: 'const p = save(ctx, "a"); await ctx.db.insert("audit", { by: "b" }); await p;' },
    "a read, of a call that writes": { kind: "mutation", body: 'const p = save(ctx, "a"); const n = (await ctx.db.query("audit").collect()).length; await p; return n;' },
    "a write, of a call that reads": { kind: "mutation", pre: 'async function count(ctx: MutationCtx) { await signedIn(ctx); return (await ctx.db.query("audit").collect()).length; }', body: 'const p = count(ctx); await ctx.db.insert("audit", { by: "b" }); return await p;' },
    "a write, before it is given to what waits": { kind: "mutation", pre: "async function wait(ctx: MutationCtx, p: Promise<boolean>) { return await p; }", body: 'const p = save(ctx, "a"); await ctx.db.insert("audit", { by: "b" }); await wait(ctx, p);' },
    "a write, in what it is given to": { kind: "mutation", pre: 'async function later(ctx: MutationCtx, p: Promise<boolean>) { await ctx.db.insert("audit", { by: "b" }); return await p; }', body: 'await later(ctx, save(ctx, "a"));' },
    "a write, before it is returned": { kind: "mutation", pre: 'async function two(ctx: MutationCtx) { const p = save(ctx, "a"); await ctx.db.insert("audit", { by: "b" }); return p; }', body: "await two(ctx);" },
    "a write, in the loop that fills a list": { kind: "mutation", body: 'const ps: any[] = []; for (const by of ["a", "b"]) { ps.push(save(ctx, by)); await ctx.db.insert("audit", { by: `${by}2` }); } await Promise.all(ps);' },
    "a read, and a way out, of a call that cannot fail": { converts: true, body: `const p = signedIn(ctx); const row = await ctx.db.get(id); if (!row) return "none"; if (!(await p)) ${DENIED}` },
    "the others of a list, in a `try`": { kind: "mutation", body: 'try { await Promise.all([guard(ctx), ctx.db.insert("audit", { by: "b" })]); } catch { return "caught"; }' },
    "the others of a list with a name, in a `try`": { kind: "mutation", body: 'try { const ps = [guard(ctx), ctx.db.insert("audit", { by: "b" })]; await Promise.all(ps); } catch { return "caught"; }' },
    "the same call, for each of a list, in a `try`": { kind: "mutation", pre: 'async function one(ctx: MutationCtx, by: string) { if (by === "a") throw new Error("denied"); await ctx.db.insert("audit", { by }); }', body: 'try { await Promise.all(["a", "b"].map((by) => one(ctx, by))); } catch { return "caught"; }' },
    "the same, in a function that is called in a `try`": { kind: "mutation", pre: 'async function one1(ctx: MutationCtx, by: string) { if (by === "a") throw new Error("denied"); await ctx.db.insert("audit", { by }); }\nasync function every1(ctx: MutationCtx) { await Promise.all(["a", "b"].map((by) => one1(ctx, by))); }\nasync function up(ctx: MutationCtx) { await every1(ctx); }', body: 'try { await up(ctx); } catch { return "caught"; }' },
    "the same, where nothing catches it": { converts: true, kind: "mutation", pre: 'async function one2(ctx: MutationCtx, by: string) { if (!(await signedIn(ctx))) throw new Error("denied"); await ctx.db.insert("audit", { by }); }\nasync function every2(ctx: MutationCtx) { await Promise.all(["a", "b"].map((by) => one2(ctx, by))); }', body: "await every2(ctx);" },
    "a way out, after the loop that fills a list": { converts: true, body: `const ps: any[] = []; for (const _ of [1, 2]) ps.push(signedIn(ctx)); if (ps.length !== 2) return "none"; if (!(await Promise.all(ps)).every(Boolean)) ${DENIED}` },
    "nothing, in a loop with a way out": { converts: true, body: `for (;;) { if (await signedIn(ctx)) break; ${DENIED} }` },
  },
  "`Promise.all` gives an array of its own": {
    "a list that is emptied": { converts: true, body: `const batch: Array<Promise<boolean>> = [signedIn(ctx)]; const results = await Promise.all(batch); batch.length = 0; if (!results.length || results.some((x) => !x)) ${DENIED}` },
    "a list that is filled again": { converts: true, kind: "mutation", body: 'const batch: any[] = []; let n = 0; for (const by of ["a", "b"]) { batch.push(ctx.db.insert("audit", { by })); const done = await Promise.all(batch); batch.push(1); n += done.length; } return n;' },
    "a result that is changed": { converts: true, pre: "const KINDS = [1, 2];", body: "const mine = await Promise.all(KINDS); mine.push(3); return mine.length;" },
    "values, by a parameter": { pre: "async function sum(ctx: QueryCtx, xs: number[]) { await ctx.db.query(\"docs\").first(); const mine = await Promise.all(xs); xs.length = 0; return mine.length; }", body: "return await sum(ctx, [1, 2, 3]);" },
  },
};
const head = HEAD.replace('import { secured } from', 'import { keep, secured } from').replace('from "./_generated/server";\nimport { action', 'from "./_generated/server";\nimport type { Doc } from "./_generated/dataModel";\nimport { action');
const fnOf = (name: string, c: Case) => own(`${c.pre ? `${c.pre}\n` : ""}export const ${name} = ${c.kind ?? "query"}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${c.body}\nreturn "secret"; } });\n`, Number(name.slice(1)) || 0);
/** Whether the function converts, by what was written of it. */
const isAsync = (a: App, name: string) => new RegExp(`const ${name} = \\w+\\(\\{[^\\n]*handler: async`).test(a.text);

describe("a Promise that is not awaited where it is made", () => {
  for (const [title, cases] of Object.entries(CASES))
    it(title, async () => {
      const names = Object.keys(cases);
      const a = await app(`started-${title.replace(/\W+/g, "-")}`, `${head}${names.map((n, i) => fnOf(`f${i}`, cases[n]!)).join("")}`);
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
        const first = migrateFiles({ "b.ts": `${head}${fnOf("f0", c)}` });
        const again = migrateFiles({ "b.ts": first.outputs["b.ts"]! });
        if (Object.keys(again.outputs).length) left.push(n);
      }
    // (Where nothing waits in the same function, what was async cannot be told from what never was: docs/migrate-from-convex.md.)
    expect(left).toEqual(["in a function that is not async"]);
  }, 240_000);

  it("a parameter that is tested and awaited has an item, whoever calls it", async () => {
    const { r } = await app("started-params", `${head}
export async function gate<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); if (extra && !(await extra)) return false; return true; }
export async function pass(ctx: QueryCtx, extra?: any) { await ctx.db.query("docs").first(); if (extra) return extra; return true; }
export async function given<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); if (extra) return extra; return true; }
export async function asked<T>(ctx: QueryCtx, extra?: T) { await ctx.db.query("docs").first(); const is = Boolean(extra); return is && (await extra); }
export async function plain(ctx: QueryCtx, extra?: string) { await ctx.db.query("docs").first(); if (extra) return extra; return "none"; }
`, {}, true);
    const why = (name: string) => r.findings.find((f) => f.severity === "manual" && f.message.startsWith(`${name} `))?.message ?? "";
    for (const name of ["gate", "pass", "given", "asked"]) expect(why(name)).toMatch(/uses `.*?` \(line \d+\) without waiting for `extra`, which it awaits elsewhere/);
    expect(why("plain")).toBe("");
  });

  it("the item names the call, the place, and what to write", async () => {
    const { r } = await app("started-items", `${head}${HELPERS.signedIn}
${HELPERS.guard}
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
    expect(why("tested")).toContain("uses `p && !(await p)` (line 14) without waiting for `signedIn(ctx)`: it is a Promise there, always truthy, and once synchronous it is the value. Await it first, and test what it gives (line 14)");
    expect(why("tried")).toContain("calls `guard(ctx)` inside a `try` that does not wait for it: its error skips that `try`, and once synchronous would reach it. Await it there, or call it outside the `try` (line 18)");
    expect(why("looped")).toContain("loops over `ids.map(() => signedIn(ctx))` with `for await`, and what it gives is not known here");
    expect(r.roots.roots.map((x) => [x.kind, x.label])).toContainEqual(["started-promise", "guard(ctx)"]);
  });
});

// A `.then()` that stays on a call that gives its value now: a value has none, and the code around it may swallow that.
describe("a `.then()` that stays waits for a Promise, as it did", () => {
  const CALLS = { "a value": "local(ctx)", "a Promise": "remote(true)", "an error": "guard(ctx)", "a call of ctx": "ctx.auth.getUserIdentity()" };
  const THENS = {
    "a callback that waits": ".then((x) => remote(!!x))",
    "one that does not": ".then((x) => !x)",
    "two callbacks": '.then((x) => !!x, (e) => `late ${e.message}`)',
    "a catch alone": ".catch((e) => `caught ${e.message}`)",
    "a catch that is not known": ".catch(handlers.on)",
    "a finally alone": '.finally(() => { log.push("finally"); })',
    "a finally that waits": '.finally(async () => { await remote(1); log.push("finally"); })',
    "one after the other": '.then((x) => remote(!!x)).catch(() => "caught").finally(() => { log.push("finally"); })',
    "`this` and `arguments`": ".then((x) => remote([x, arguments.length, typeof this]))",
  };
  const AROUND: Record<string, (x: string) => string> = {
    "": (x) => `const got = await ${x}; log.push(String(got));`,
    "in a `try`": (x) => `try { const got = await ${x}; if (!got) return "denied"; log.push(String(got)); } catch (e) { log.push("swallowed"); }`,
    "returned in a `try`": (x) => `try { return ${x}; } catch (e) { return "swallowed"; }`,
    "left alone, twice, after no `;`": (x) => `log.push("a")\n  ${x}.then((y) => y)\n  log.push("b")`,
    "left alone, after no `;`": (x) => `log.push("a")\n  ${x}\n  log.push("b")`,
    "in a list": (x) => `const all = await Promise.all([${x}, 1]); log.push(String(all));`,
    "by a name": (x) => x.replace(/^(.*?\))(\.(?:then|catch|finally)\([^]*)$/, (_, call: string, then: string) => `const p = ${call};\n  try { log.push(String(await p${then})); } catch (e) { log.push("swallowed"); }`),
  };
  const cases = (["", "await remote(0); "] as const).flatMap((first) =>
    Object.entries(CALLS).flatMap(([c, call]) => Object.entries(THENS).flatMap(([t, then]) => Object.entries(AROUND).map(([around, write]) => ({ name: `${c}, ${t}${around && `, ${around}`}${first && ", in a function that waits"}`, body: `${first}${write(`${call}${then}`)}`, first })))));
  const text = `import type { QueryCtx } from "./_generated/server";
const handlers: any = { on: (e: Error) => `+"`on ${e.message}`"+` };
async function remote<T>(x: T) { await fetch("x"); return x; }
${cases.map((c, i) => own(`export async function f${i}(ctx: QueryCtx) {\n  const log: string[] = [];\n  ${c.body}\n  return log.join();\n}\n`, i, { local: "async function local(ctx: QueryCtx) { return (await ctx.auth.getUserIdentity()) !== null; }" })).join("")}`;

  it("answers the same for nobody and for someone signed in", async () => {
    const r = migrateFiles({ "a.ts": text });
    const converted = { "a.ts": r.outputs["a.ts"]! };
    for (const user of [null, "ana"]) {
      const [was, is] = [await answers({ "a.ts": text }, "convex", user), await answers(converted, "ember", user)];
      const bad = cases.flatMap((c, i) => (JSON.stringify(was[`f${i}`]) === JSON.stringify(is[`f${i}`]) ? [] : [[c.name, was[`f${i}`], is[`f${i}`]]]));
      // (What nothing waits for runs at once in a function that converts, and its error comes out: docs/migrate-from-convex.md.)
      const left = (call: string, then: string, got: string) => ["left alone, twice", "left alone"].map((x) => [`${call}, ${then}, ${x}, after no \`;\``, "a,b", got]);
      expect(bad, String(user)).toEqual([...left("a value", "a finally alone", "a,finally,b"), ...(user ? [] : left("an error", "one that does not", "denied")), ...left("an error", "a finally alone", user ? "a,finally,b" : "denied"), ...left("a call of ctx", "a finally alone", "a,finally,b")]);
    }
    expect(r.findings.filter((f) => f.code === "then-on-value")).toEqual([]);
    // What stays async for it says so. (In a function that converts, `.then(f)` with an `f` that does too is `f(x)`.)
    const isSync = (i: number) => new RegExp(`export function f${i}\\(`).test(converted["a.ts"]);
    expect(cases.filter((c, i) => c.first && isSync(i))).toEqual([]);
    expect([...new Set(cases.filter((_, i) => isSync(i)).map((c) => c.name))].length).toBeGreaterThan(10);
    for (const [i, c] of cases.entries()) if (!isSync(i)) expect(r.findings.some((f) => f.message.startsWith(`f${i} stays async`)), c.name).toBe(true);
  }, 120_000);

  it("keeps the item where it cannot be written so: under a `yield`", () => {
    const r = migrateFiles({ "a.ts": `import type { QueryCtx } from "./_generated/server";\n${HELPERS.signedIn!.replace("ctx: QueryCtx", "ctx: QueryCtx, x?: unknown")}\nexport async function* f(ctx: QueryCtx) {\n  yield await signedIn(ctx).then(() => fetch("x"));\n  yield await signedIn(ctx, yield 1).then(() => fetch("x"));\n}\n` });
    expect(r.outputs["a.ts"]).toContain('yield await (async () => signedIn(ctx))().then(() => fetch("x"));');
    expect(r.outputs["a.ts"]).toContain('yield await signedIn(ctx, yield 1).then(() => fetch("x"));');
    expect(r.findings.filter((f) => f.code === "then-on-value").map((f) => [f.severity, f.line])).toEqual([["manual", 5]]);
  });
});

// Every way to keep it, by everything that is done with it, by where the `try` is. `$S` is the call.
interface Route {
  /** What holds it. */
  make: string;
  /** How it is read of `h`, that holds it. */
  read: string;
  /** What `h` is taken out of, when it is no plain name. */
  into?: string;
}
const ROUTES: Record<string, Route> = {
  "a name": { make: "$S", read: "h" },
  "a member": { make: "{ p: $S }", read: "h.p" },
  "a nested member": { make: "{ a: { p: $S } }", read: "h.a.p" },
  "a class field": { make: "new Box($S)", read: "h.p" },
  "a list": { make: "[$S]", read: "h[0]" },
  "a filtered list": { make: "[$S, null].filter((x) => x !== null)", read: "h[0]" },
  "a Map": { make: "new Map<string, any>([[\"a\", $S]])", read: "h.get(\"a\")" },
  "a rest parameter": { make: "rest($S)", read: "h[0]" },
  "a pattern": { make: "{ p: $S }", read: "h", into: "{ p: h }" },
  "an argument": { make: "self($S)", read: "h" },
  "two arguments deep": { make: "twice($S)", read: "h" },
  "a callback by its name": { make: "run(start)", read: "h" },
  "a constructor": { make: "new Made(ctx)", read: "h.p" },
  "a returned object": { make: "started(ctx)", read: "h.p" },
};
const DONE: Record<string, string> = {
  tested: "if ($P && !(await $P)) NO",
  compared: "if ($P !== false && !(await $P)) NO",
  "awaited later": 'await ctx.db.insert("audit", { by: "later" }); if (!(await $P)) NO',
  "awaited in another function": "if (!(await allow(ctx, $P))) NO",
  "awaited in a list": "if (!(await Promise.all([$P, true])).every(Boolean)) NO",
};
const WHERE: Record<string, (h: string, make: string, use: string) => string> = {
  "no `try`": (h, make, use) => `const ${h} = ${make}; ${use}`,
  "no `try`, and no type": (h, make, use) => `const ${h}: any = ${make}; ${use}`,
  "the call in a `try`": (h, make, use) => `let h: any; try { ${h === "h" ? `h = ${make}` : `(${h} = ${make})`}; } catch { log.push("a"); } ${use}`,
  "the `await` in a `try`": (h, make, use) => `const ${h} = ${make}; try { ${use} } catch { log.push("b"); }`,
  "both in one `try`": (h, make, use) => `try { const ${h} = ${make}; ${use} } catch { log.push("c"); }`,
};
/** The rows that are known to be the same: the others stay async. (`save` writes: after what `allow` reads, in Convex.) */
const PLAIN = ["a name, awaited in another function: an answer", "a name, awaited in a list: an answer", "an argument, awaited in another function: an answer", "two arguments deep, awaited in another function: an answer", "a callback by its name, awaited in another function: an answer", "a name, awaited in a list: an error", "a callback by its name, awaited in another function: an error"];
const CONVERTED: Record<string, string[]> = { "no `try`": PLAIN, "no `try`, and no type": PLAIN, "the call in a `try`": [], "the `await` in a `try`": [], "both in one `try`": ["a name, awaited in a list: an answer", "a name, awaited in a list: an error"] };
describe("every way to keep it, and everything done with it", () => {
  for (const [where, write] of Object.entries(WHERE))
    it(where, async () => {
      const rows: Array<{ row: string; text: string; more: Record<string, string> }> = [];
      for (const [asked, S] of [["an answer", "signedIn(ctx)"], ["an error", 'save(ctx, "a")']] as const) {
        const more = { Made: `class Made { p: any; constructor(ctx: MutationCtx) { this.p = ${S}; } }`, started: `const started = (ctx: MutationCtx) => ({ p: ${S} });` };
        for (const [route, { make, read, into }] of Object.entries(ROUTES))
          for (const [done, use] of Object.entries(DONE)) {
            const made = make.replace("$S", () => S);
            const body = write(into ?? "h", made, use.replaceAll("$P", () => read).replaceAll("NO", "return `denied ${log}`;"));
            rows.push({ row: `${route}, ${done}: ${asked}`, more, text: `const log: string[] = []; ${make.includes("start)") ? `const start = () => ${S}; ` : ""}${body}` });
          }
      }
      const text = rows.map((r, i) => own(`export const f${i} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${r.text} return \`secret \${log}\`; } });\n`, i, r.more)).join("");
      const a = await app(`started-table-${where.replace(/\W+/g, "-")}`, `${head}${text}`);
      const out = await answered(a, rows.map((_, i): Call => ({ fn: `f${i}`, kind: "mutation" })));
      expect(Object.fromEntries(Object.entries(holes(out)).map(([f, x]) => [rows[Number(f.slice(1))]!.row, { ...x, code: rows[Number(f.slice(1))]!.text }]))).toEqual({});
      // What is known to be the same still converts.
      const converted = rows.filter((_, i) => !isAsync(a, `f${i}`)).map((r) => r.row);
      expect(converted).toEqual(CONVERTED[where]);
    }, 240_000);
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
  let text = head;
  const calls: Call[] = [];
  const N = 160;
  for (let i = 0; i < N; i++) {
    const start = pick(STARTS);
    const code = start.code.replace(/IN\{ (.*?) \}(?= |$)/, (_, x: string) => pick(TRIES).replace("X", () => x)).replaceAll("S;", `${pick(ASKS)};`).replaceAll("S]", `${pick(ASKS)}]`).replaceAll("S)", `${pick(ASKS)})`).replaceAll("S :", `${pick(ASKS)} :`);
    const use = pick(TRIES).replace("X", () => pick(USES[start.of]).replace("S]", () => `${pick(ASKS)}]`).replaceAll("NO", 'return `denied ${log}`;'));
    text += own(`export const r${i} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const log: string[] = []; ${pick(TRIES).replace("X", () => `${code} ${use}`)} return \`secret \${log}\`; } });\n`, i);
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
