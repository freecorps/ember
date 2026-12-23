// `ember migrate convex` (#238, #534): a Promise that is not awaited where it is made (src/migrate/started.ts). It is always
// truthy, its error comes later, and a generator is read once: once the call is synchronous each of those is different, so
// the function stays async, with an item. Each case is an access check, called by nobody and by someone signed in, as it was
// written and converted (migrate-app.ts): it answers and writes the same, or it is refused.
import { seededRandom } from "@freecorps/ember-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answered, app, type App, type Call, compare, HEAD, holes, REFUSED } from "./migrate-app.ts";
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
  grant: `async function grant(ctx: MutationCtx) { ${"await ctx.auth.getUserIdentity(); ".repeat(3)}await ctx.db.insert("audit", { by: "admin" }); return true; }`,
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
/** A step that does nothing. */
const WAIT = "await ctx.auth.getUserIdentity();";
const CASES: Record<string, Record<string, Case>> = {
  "an iterator is read once": {
    "a direct call of a generator": { converts: true, body: `for await (const ok of each(ctx)) if (!ok) ${DENIED}` },
    "an array written there": { body: `for await (const ok of [signedIn(ctx), signedIn(ctx)]) if (!ok) ${DENIED}` },
    "a mutation over a direct call": { converts: true, kind: "mutation", body: "for await (const _ of saves(ctx)) void 0;" },
    "a generator under another name": { pre: "const other: (ctx: QueryCtx) => AsyncGenerator<boolean> = each;", body: `for await (const ok of other(ctx)) if (!ok) ${DENIED}` },
    "a generator of an object": { pre: "const G: any = { each };", body: `for await (const ok of G.each(ctx)) if (!ok) ${DENIED}` },
    "a generator of a typed object": { pre: "const H = { each };", body: `for await (const ok of H.each(ctx)) if (!ok) ${DENIED}` },
    "one that is handed to a helper": { pre: "async function every(ctx: QueryCtx, xs: any) { await ctx.db.query(\"docs\").first(); for await (const ok of xs) if (!ok) return false; return true; }", body: `if (!(await every(ctx, each(ctx)))) ${DENIED}` },
    "the same, typed as a list": { pre: "async function all(ctx: QueryCtx, xs: boolean[]) { await ctx.db.query(\"docs\").first(); for await (const ok of xs) if (!ok) return false; return true; }", body: `if (!(await all(ctx, each(ctx) as any))) ${DENIED}` },
    "a mutation that writes for each": { kind: "mutation", pre: "async function put(ctx: MutationCtx, xs: any[]) { for await (const by of xs) await ctx.db.insert(\"audit\", { by }); }\nfunction* names() { yield \"a\"; yield \"b\"; }", body: "await put(ctx, names() as any);" },
    "a generator that yields Promises": { pre: "function* later(ctx: QueryCtx) { yield signedIn(ctx); }", body: `for await (const ok of later(ctx)) if (!ok) ${DENIED}` },
    "a `yield*` of a direct call": { pre: "async function* both(ctx: QueryCtx) { yield* each(ctx); yield* [signedIn(ctx)]; }", body: `for await (const ok of both(ctx)) if (!ok) ${DENIED}` },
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
    "a list that is awaited": { body: `const ps: Array<Promise<boolean>> = [signedIn(ctx)]; ps.push(signedIn(ctx)); const all = [...ps, signedIn(ctx)]; if (all.length !== 3 || !(await Promise.all(all)).every(Boolean)) ${DENIED}` },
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
    "awaited in the same `try`": { body: 'try { const p = guard(ctx); const ps = [guard(ctx)]; await p; await Promise.all(ps); await Promise.all([1, 2].map(() => guard(ctx))); return await guard(ctx); } catch { return "caught"; }' },
    "all of it in a function called in a `try`": { pre: "async function inside(ctx: QueryCtx) { const p = guard(ctx); return await p; }", body: 'try { await inside(ctx); } catch { return "caught"; }' },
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
    "a read, and a way out, of a call that cannot fail": { body: `const p = signedIn(ctx); const row = await ctx.db.get(id); if (!row) return "none"; if (!(await p)) ${DENIED}` },
    "the others of a list, in a `try`": { converts: true, kind: "mutation", body: 'try { await Promise.all([guard(ctx), ctx.db.insert("audit", { by: "b" })]); } catch { return "caught"; }' },
    "the others of a list with a name, in a `try`": { kind: "mutation", body: 'try { const ps = [guard(ctx), ctx.db.insert("audit", { by: "b" })]; await Promise.all(ps); } catch { return "caught"; }' },
    "the same call, for each of a list, in a `try`": { converts: true, kind: "mutation", pre: 'async function one(ctx: MutationCtx, by: string) { if (by === "a") throw new Error("denied"); await ctx.db.insert("audit", { by }); }', body: 'try { await Promise.all(["a", "b"].map((by) => one(ctx, by))); } catch { return "caught"; }' },
    "the same, in a function that is called in a `try`": { converts: true, kind: "mutation", pre: 'async function one1(ctx: MutationCtx, by: string) { if (by === "a") throw new Error("denied"); await ctx.db.insert("audit", { by }); }\nasync function every1(ctx: MutationCtx) { await Promise.all(["a", "b"].map((by) => one1(ctx, by))); }\nasync function up(ctx: MutationCtx) { await every1(ctx); }', body: 'try { await up(ctx); } catch { return "caught"; }' },
    "the same, where nothing catches it": { converts: true, kind: "mutation", pre: 'async function one2(ctx: MutationCtx, by: string) { if (!(await signedIn(ctx))) throw new Error("denied"); await ctx.db.insert("audit", { by }); }\nasync function every2(ctx: MutationCtx) { await Promise.all(["a", "b"].map((by) => one2(ctx, by))); }', body: "await every2(ctx);" },
    "a way out, after the loop that fills a list": { body: `const ps: any[] = []; for (const _ of [1, 2]) ps.push(signedIn(ctx)); if (ps.length !== 2) return "none"; if (!(await Promise.all(ps)).every(Boolean)) ${DENIED}` },
    "nothing, in a loop with a way out": { converts: true, body: `for (;;) { if (await signedIn(ctx)) break; ${DENIED} }` },
  },
  "`Promise.all` gives an array of its own": {
    "a list that is emptied": { body: `const batch: Array<Promise<boolean>> = [signedIn(ctx)]; const results = await Promise.all(batch); batch.length = 0; if (!results.length || results.some((x) => !x)) ${DENIED}` },
    "a list that is filled again": { kind: "mutation", body: 'const batch: any[] = []; let n = 0; for (const by of ["a", "b"]) { batch.push(ctx.db.insert("audit", { by })); const done = await Promise.all(batch); batch.push(1); n += done.length; } return n;' },
    "a result that is changed": { converts: true, pre: "const KINDS = [1, 2];", body: "const mine = await Promise.all(KINDS); mine.push(3); return mine.length;" },
    "values, by a parameter": { pre: "async function sum(ctx: QueryCtx, xs: number[]) { await ctx.db.query(\"docs\").first(); const mine = await Promise.all(xs); xs.length = 0; return mine.length; }", body: "return await sum(ctx, [1, 2, 3]);" },
  },
  "every call may fail, and its error may be seen": {
    "P1: a parameter with a default": { pre: 'async function sub1(ctx: QueryCtx) { return (await ctx.auth.getUserIdentity())?.subject; }\nasync function pass1<T>(ctx: QueryCtx, name: T | string = "ana") { return (await name) === "ana"; }', body: `if (!(await pass1(ctx, sub1(ctx)))) ${DENIED}` },
    "A1: a getter of a class": { pre: "class Seat1 { constructor(readonly ctx: QueryCtx) {} get admin() { return signedIn(this.ctx); } }", body: `const s = new Seat1(ctx); if (s.admin && !(await allow(ctx, s.admin))) ${DENIED}` },
    "A2: a getter of a class, awaited alone": { pre: "class Seat2 { constructor(readonly ctx: QueryCtx) {} get admin() { return signedIn(this.ctx); } }", body: `const s = new Seat2(ctx); if (!(await s.admin)) ${DENIED}` },
    "A3: a getter of an object": { body: `const s = { get admin() { return signedIn(ctx); } }; if (s.admin && !(await allow(ctx, s.admin))) ${DENIED}` },
    "B1: a member of null, in a `try`": { pre: 'async function owner1(ctx: QueryCtx) { const who = await ctx.auth.getUserIdentity(); return who!.subject; }', body: `try { const me = owner1(ctx); if (!(await ctx.auth.getUserIdentity())) ${DENIED} await me; } catch { return "public"; }` },
    "B1: `JSON.parse`, in a `try`": { pre: 'async function parse1(ctx: QueryCtx) { const who = await ctx.auth.getUserIdentity(); return JSON.parse(who ? "1" : "x"); }', body: `try { const me = parse1(ctx); if (!(await ctx.auth.getUserIdentity())) ${DENIED} await me; } catch { return "public"; }` },
    "B2: a row that is not there, by a helper": { kind: "mutation", pre: 'async function touch2(ctx: MutationCtx, id: Id<"docs">) { await ctx.auth.getUserIdentity(); await ctx.db.patch(id, { body: "x" }); }', body: 'let refused = false; await ctx.db.delete(id); try { const p = touch2(ctx, id); refused = true; await p; refused = false; } catch { void 0; } if (refused) return "refused";' },
    "B3: a row that is not there, patched there": { kind: "mutation", body: 'let refused = false; await ctx.db.delete(id); try { const p = ctx.db.patch(id, { body: "x" }); refused = true; await p; refused = false; } catch { void 0; } if (refused) return "refused";' },
    "B4: the row of the other": { converts: true, kind: "mutation", pre: 'async function me4(ctx: MutationCtx) { const who = await ctx.auth.getUserIdentity(); return who!.subject; }\nasync function log4(ctx: MutationCtx) { await ctx.db.insert("audit", { by: "seen" }); }', body: 'try { await Promise.all([me4(ctx), log4(ctx)]); } catch { return "caught"; }' },
    "C1: dropped, under a `.catch()`": { pre: "async function banned1(ctx: QueryCtx) { guard(ctx); return true; }", body: `if (await banned1(ctx).catch(() => false)) ${DENIED}` },
    "C2: `Promise.all(...).then(...).catch(...)`": { converts: true, kind: "mutation", pre: 'async function log2(ctx: MutationCtx) { await ctx.db.insert("audit", { by: "seen" }); }', body: 'const n = await Promise.all([guard(ctx), log2(ctx)]).then((x) => x.length).catch(() => 0); if (!n) return "caught";' },
    "C3: the same, in a function under a `.catch()`": { converts: true, kind: "mutation", pre: 'async function log3(ctx: MutationCtx) { await ctx.db.insert("audit", { by: "seen" }); }\nasync function both3(ctx: MutationCtx) { await Promise.all([guard(ctx), log3(ctx)]); return true; }', body: 'if (!(await both3(ctx).catch(() => false))) return "caught";' },
    "C3: kept in a name, in a function under a `.catch()`": { pre: 'async function kept3(ctx: QueryCtx, st: { on: boolean }) { const p = guard(ctx); st.on = true; await p; }', body: 'const st = { on: false }; await kept3(ctx, st).catch(() => null); if (st.on) return "on";' },
    "D1: a member that is set, in a function called in a `try`": { pre: "async function set1(ctx: QueryCtx, st: any) { const p = guard(ctx); st.refused = true; await p; st.refused = false; }", body: 'const st: any = {}; try { await set1(ctx, st); } catch { void 0; } if (st.refused) return "refused";' },
    "D2: set by a helper": { body: 'let refused = false; const refuse = () => { refused = true; }; try { const p = guard(ctx); refuse(); await p; refused = false; } catch { void 0; } if (refused) return "refused";' },
    "D3: put in a list by a helper": { pre: "const note3 = (to: string[], x: string) => { to.push(x); };", body: 'const why: string[] = []; try { const p = guard(ctx); note3(why, "guard"); await p; why.length = 0; } catch { void 0; } if (why.length) return "refused";' },
    "D4: `delete`": { body: 'const st: any = { ok: true }; try { const p = guard(ctx); delete st.ok; await p; st.ok = true; } catch { void 0; } if (!st.ok) return "refused";' },
    "D5: a method of which the result is kept": { body: 'const why: string[] = []; try { const p = guard(ctx); const n = why.push("guard"); await p; why.length = n - 1; } catch { void 0; } if (why.length) return "refused";' },
    "D6: the same, of a Map": { body: 'const st = new Map<string, boolean>(); try { const p = guard(ctx); const m = st.set("refused", true); await p; m.clear(); } catch { void 0; } if (st.get("refused")) return "refused";' },
    "F1: a `yield` between them": { pre: "async function* gen1(ctx: QueryCtx) { const p = guard(ctx); yield 1; await p; yield 2; }", body: "let n = 0; try { for await (const x of gen1(ctx)) n = x; } catch { return `seen ${n}`; }" },
    "F2: a `yield` between them, and a write for each": { kind: "mutation", pre: "async function* gen2(ctx: MutationCtx) { const p = guard(ctx); yield 1; await p; yield 2; }", body: 'try { for await (const x of gen2(ctx)) await ctx.db.insert("audit", { by: String(x) }); } catch { return "caught"; }' },
    "G1: a `map` of the app's own": { body: 'const safe: any = { map: (f: () => unknown) => { try { return [f()]; } catch { return []; } } }; await Promise.all(safe.map(() => guard(ctx)));' },
    "G1: the same, with the type of an array": { body: 'const safe = { map: (f: () => unknown) => { try { return [f()]; } catch { return []; } } } as unknown as string[]; await Promise.all(safe.map(() => guard(ctx)));' },
    "8: the same Promise, given twice to one function, the second in a `try`": { pre: "async function wait8b<T>(ctx: QueryCtx, x: T) { return await x; }", body: 'const p = guard(ctx); if (!id) await wait8b(ctx, p); try { await wait8b(ctx, p); } catch { return "caught"; }' },
  },
  "calls take turns at each `await`": {
    "one reads what the other writes": { kind: "mutation", pre: `async function isAdmin1(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }`, body: `const [, ok] = await Promise.all([grant(ctx), isAdmin1(ctx)]); if (!ok) ${DENIED}` },
    "the other way round": { kind: "mutation", pre: `async function isAdmin2(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const [ok] = await Promise.all([isAdmin2(ctx), grant(ctx)]); if (ok) return "admin";` },
    "by a `get`": { kind: "mutation", pre: `async function lift(ctx: MutationCtx, id: Id<"docs">) { ${WAIT} ${WAIT} await ctx.db.patch(id, { body: "admin" }); }\nasync function isLifted(ctx: MutationCtx, id: Id<"docs">) { return (await ctx.db.get(id))?.body === "admin"; }`, body: `const [, ok] = await Promise.all([lift(ctx, id), isLifted(ctx, id)]); if (!ok) ${DENIED}` },
    "of a table that is not known": { kind: "mutation", pre: `async function isAdmin3(ctx: MutationCtx, table: any) { return (await ctx.db.query(table).first()) !== null; }`, body: `const [, ok] = await Promise.all([grant(ctx), isAdmin3(ctx, "audit")]); if (!ok) ${DENIED}` },
    "by a direct write, before it reads": { kind: "mutation", pre: `async function isAdmin4(ctx: MutationCtx) { ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const [ok] = await Promise.all([isAdmin4(ctx), ctx.db.insert("audit", { by: "x" })]); if (ok) return "admin";` },
    "a direct write that comes first": { converts: true, kind: "mutation", pre: `async function isAdmin5(ctx: MutationCtx) { ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const [, ok] = await Promise.all([ctx.db.insert("audit", { by: "x" }), isAdmin5(ctx)]); if (!ok) ${DENIED}` },
    "direct calls": { converts: true, kind: "mutation", body: `const [, rows] = await Promise.all([ctx.db.insert("audit", { by: "x" }), ctx.db.query("audit").collect(), ctx.db.insert("audit", { by: "y" })]); if (rows.length !== 1) ${DENIED}` },
    "of two tables": { converts: true, kind: "mutation", pre: `async function hasDoc(ctx: MutationCtx) { ${WAIT} return (await ctx.db.query("docs").first()) !== null; }`, body: `const [, ok] = await Promise.all([grant(ctx), hasDoc(ctx)]); if (!ok) ${DENIED}` },
    "with a name": { kind: "mutation", pre: `async function isAdmin6(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }`, body: `const p = grant(ctx); const q = isAdmin6(ctx); await p; if (!(await q)) ${DENIED}` },
    "dropped": { kind: "mutation", pre: `async function isAdmin7(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }`, body: `void grant(ctx); if (!(await isAdmin7(ctx))) ${DENIED}` },
  },
  "left alone, and seen by what comes after": {
    "a function that writes a variable": { body: `let seen = false; const mark = async () => { await ctx.db.get(id); ${WAIT} seen = true; }; mark(); if (seen) return "late";` },
    "a `finally` that does": { body: `let seen = false; signedIn(ctx).finally(() => { seen = true; }); if (seen) return "late";` },
    "a write of its own": { converts: true, kind: "mutation", body: `void ctx.db.insert("audit", { by: "x" }); if ((await ctx.db.query("audit").collect()).length !== 1) ${DENIED}` },
  },
  "calls that only read": {
    "with a function of a package that is given texts": { converts: true, kind: "mutation", pre: `async function policy1(ctx: QueryCtx) { const doc = await ctx.db.query("docs").first(); const roles = [doc!.body]; return allows(roles, "secret"); }\nasync function limits1(ctx: QueryCtx) { ${WAIT} return (await ctx.db.query("audit").collect()).length; }`, body: `const [ok, n] = await Promise.all([policy1(ctx), limits1(ctx)]); if (!ok || n) ${DENIED}` },
    "with what a package made of the ctx": { kind: "mutation", pre: `async function put2(ctx: MutationCtx) { ${WAIT} open(ctx).put("x"); return true; }\nasync function isPut2(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const [no] = await Promise.all([isPut2(ctx), put2(ctx)]); if (no) return "admin";` },
    "the same, under a name": { kind: "mutation", pre: `async function put3(ctx: MutationCtx) { const store = open(ctx); ${WAIT} store.put("x"); return true; }\nasync function isPut3(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const [no] = await Promise.all([isPut3(ctx), put3(ctx)]); if (no) return "admin";` },
    "that call a function they are given": { kind: "mutation", pre: `async function put4(ctx: MutationCtx, then: (x: number) => unknown) { ${WAIT} [1].forEach(then); return true; }\nasync function isPut4(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const later = (n: number) => { void ctx.db.insert("audit", { by: String(n) }); }; const [no] = await Promise.all([isPut4(ctx), put4(ctx, later)]); if (no) return "admin";` },
    "with a getter that writes": { kind: "mutation", pre: `const lift5 = (ctx: MutationCtx) => ({ get lifted() { void ctx.db.insert("audit", { by: "x" }); return true; } });\nasync function put5(ctx: MutationCtx) { ${WAIT} return lift5(ctx).lifted; }\nasync function isPut5(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`, body: `const [no] = await Promise.all([isPut5(ctx), put5(ctx)]); if (no) return "admin";` },
    "three with names, and a query between": { converts: true, pre: `class Denied6 extends Error { code: string; constructor(what: string) { super(what); this.code = what; } }\nasync function count6(ctx: QueryCtx) { let n = 0; for (const doc of await ctx.db.query("docs").collect()) { if (!allows([doc.body], "secret")) throw new Denied6("denied"); n++; } return n; }`, body: `const a = count6(ctx); const b = count6(ctx); const rows = ctx.db.query("docs").collect(); const c = count6(ctx); const [x, y, docs, z] = await Promise.all([a, b, rows, c]); if (x + y + z !== 3 || docs.length !== 1) ${DENIED}` },
    "names, one of which counts for the others": { pre: `let asked7 = 0;\nasync function count7(ctx: QueryCtx) { ${WAIT} return ++asked7; }\nasync function seen7(ctx: QueryCtx) { return asked7; }`, body: `const a = count7(ctx); const b = seen7(ctx); const [x, y] = await Promise.all([a, b]); if (x !== y + 1) return "late";` },
    "in a list, one of which counts for the others": { pre: `let asked8 = 0;\nasync function count8(ctx: QueryCtx) { ${WAIT} return ++asked8; }\nasync function seen8(ctx: QueryCtx) { return asked8; }`, body: `const [x, y] = await Promise.all([count8(ctx), seen8(ctx)]); if (x !== y + 1) return "late";` },
    "in a list, one of which fills an object for another": { pre: `async function fill9(ctx: QueryCtx, box: { ok?: boolean }) { ${WAIT} box.ok = true; return true; }\nasync function full9(ctx: QueryCtx, box: { ok?: boolean }) { return !!box.ok; }`, body: `const box = {}; const [, full] = await Promise.all([fill9(ctx, box), full9(ctx, box)]); if (full) return "late";` },
    "a name read beside what changes it": { pre: `async function bump10(ctx: QueryCtx, box: { n: number }) { ${WAIT} box.n++; return true; }`, body: `const box = { n: 0 }; const p = bump10(ctx, box); const n = box.n; await p; if (n) return "late";` },
    "a `Promise.all` in one": { converts: true, body: `const [docs, ok] = await Promise.all([Promise.all([id, id].map((x) => ctx.db.get(x))), signedIn(ctx)]); if (!ok || docs.length !== 2 || !docs.every(Boolean)) ${DENIED}` },
    "a `Promise.all` with a name": { converts: true, body: `const all = Promise.all([id, id].map((x) => ctx.db.get(x))); const is = signedIn(ctx); const [docs, ok] = await Promise.all([all, is]); if (!ok || docs.length !== 2 || !docs.every(Boolean)) ${DENIED}` },
    "a `Promise.all` in one, that writes what the other reads": { kind: "mutation", pre: `async function isAdmin8(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }`, body: `const [, ok] = await Promise.all([Promise.all([grant(ctx)]), isAdmin8(ctx)]); if (!ok) ${DENIED}` },
    "the same, with a name": { kind: "mutation", pre: `async function isAdmin9(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }`, body: `const ps = [grant(ctx)]; const all = Promise.all(ps); const [, ok] = await Promise.all([all, isAdmin9(ctx)]); if (!ok) ${DENIED}` },
    "a `Promise.all` left alone, that fails": { kind: "mutation", body: `const all = Promise.all([guard(ctx)]); await ctx.db.insert("audit", { by: "x" }); try { await all; } catch { return "caught"; }` },
    "a branch of a conditional": { converts: true, body: `const [doc, ok] = await Promise.all([id ? ctx.db.get(id) : null, signedIn(ctx)]); if (!ok || !doc) ${DENIED}` },
  },
  "what a call changes that others may see": {
    "a function of a package that is given what only it has": { converts: true, pre: `const LIMITS11 = { docs: 1 };\ntype Org11 = { roles: string[] };\nasync function rights11(ctx: QueryCtx, org: Org11) { ${WAIT} return allows(org.roles, "secret") && LIMITS11.docs === 1; }\nasync function limits11(ctx: QueryCtx) { return (await ctx.db.query("docs").collect()).length <= LIMITS11.docs; }`, body: `const org = { roles: ["secret"] }; const [ok, fits] = await Promise.all([rights11(ctx, org), limits11(ctx)]); if (!ok || !fits) ${DENIED}` },
    "the same, in a function that is called in a `try`": { converts: true, pre: `type Org12 = { roles: string[] };\nasync function rights12(ctx: QueryCtx, org: Org12) { const doc = await ctx.db.query("docs").first(); const mine = { roles: [...org.roles, doc!.body] }; return allows(mine.roles, "secret"); }\nasync function limits12(ctx: QueryCtx) { const by: Record<string, string[]> = {}; for (const doc of await ctx.db.query("docs").collect()) (by[doc.body] ??= []).push(doc._id); return by; }\nasync function both12(ctx: QueryCtx) { const org = { roles: [] as string[] }; return await Promise.all([rights12(ctx, org), limits12(ctx)]); }`, body: `try { const [ok, by] = await both12(ctx); if (!ok || !by.secret) ${DENIED} } catch { return "caught"; }` },
    "a package that is given what the other reads": { pre: `type Org13 = { roles: string[] };\nasync function rights13(ctx: QueryCtx, org: Org13) { ${WAIT} return allows(org.roles, "secret"); }\nasync function size13(ctx: QueryCtx, org: Org13) { ${WAIT} return org.roles.length; }`, body: `const org = { roles: ["secret"] }; const [ok, n] = await Promise.all([rights13(ctx, org), size13(ctx, org)]); if (!ok || n !== 1) ${DENIED}` },
    "an object in another one": { pre: `async function fill14(ctx: QueryCtx, to: { box: { ok?: boolean } }) { ${WAIT} to.box.ok = true; }\nasync function full14(ctx: QueryCtx, box: { ok?: boolean }) { return !!box.ok; }`, body: `const box = {}; const wrap = { box }; const [, full] = await Promise.all([fill14(ctx, wrap), full14(ctx, box)]); if (full) return "late";` },
    "an object that was put in a list": { pre: `async function fill15(ctx: QueryCtx, all: { ok?: boolean }[]) { ${WAIT} for (const x of all) x.ok = true; }\nasync function full15(ctx: QueryCtx, box: { ok?: boolean }) { return !!box.ok; }`, body: `const box = {}; const all: { ok?: boolean }[] = []; all.push(box); const [, full] = await Promise.all([fill15(ctx, all), full15(ctx, box)]); if (full) return "late";` },
    "an object that a function put in a list": { pre: `const add16 = (all: { ok?: boolean }[], x: { ok?: boolean }) => { all.push(x); };\nasync function fill16(ctx: QueryCtx, all: { ok?: boolean }[]) { ${WAIT} for (const x of all) x.ok = true; }\nasync function full16(ctx: QueryCtx, box: { ok?: boolean }) { return !!box.ok; }`, body: `const box = {}; const all: { ok?: boolean }[] = []; add16(all, box); const [, full] = await Promise.all([fill16(ctx, all), full16(ctx, box)]); if (full) return "late";` },
    "an object that a function gives": { pre: `const STATE17: { ok?: boolean } = {};\nconst state17 = () => STATE17;\nasync function fill17(ctx: QueryCtx) { ${WAIT} const st = state17(); st.ok = true; }\nasync function full17(ctx: QueryCtx) { return !!STATE17.ok; }`, body: `delete STATE17.ok; const [, full] = await Promise.all([fill17(ctx), full17(ctx)]); if (full) return "late";` },
    "a function that is named, for each of a list": { pre: `const mark18 = (x: { ok?: boolean }) => { x.ok = true; };\nasync function fill18(ctx: QueryCtx, all: { ok?: boolean }[]) { ${WAIT} all.forEach(mark18); }\nasync function full18(ctx: QueryCtx, all: { ok?: boolean }[]) { return !!all[0]!.ok; }`, body: `const all = [{}]; const [, full] = await Promise.all([fill18(ctx, all), full18(ctx, all)]); if (full) return "late";` },
    "`this`": { pre: `class Box19 { ok = false; async fill(ctx: QueryCtx) { ${WAIT} this.ok = true; } async full(ctx: QueryCtx) { return this.ok; } }`, body: `const box = new Box19(); const [, full] = await Promise.all([box.fill(ctx), box.full(ctx)]); if (full) return "late";` },
    "what a callback gives": { pre: `const BOXES29: Record<string, { n: number }> = { a: { n: 0 } };\nasync function bump29(ctx: QueryCtx) { ${WAIT} const all = ["a"].map((k) => BOXES29[k]!); all[0]!.n++; }\nasync function seen29(ctx: QueryCtx) { return BOXES29.a!.n; }`, body: `const was = BOXES29.a!.n; const [, n] = await Promise.all([bump29(ctx), seen29(ctx)]); if (n !== was) return "late";` },
    "the same, of a callback by its name": { pre: `const BOXES30: Record<string, { n: number }> = { a: { n: 0 } };\nconst boxOf30 = (k: string) => BOXES30[k]!;\nasync function bump30(ctx: QueryCtx) { ${WAIT} const all = ["a"].map(boxOf30); all[0]!.n++; }\nasync function seen30(ctx: QueryCtx) { return BOXES30.a!.n; }`, body: `const was = BOXES30.a!.n; const [, n] = await Promise.all([bump30(ctx), seen30(ctx)]); if (n !== was) return "late";` },
    "a member of a class": { pre: `class Asked27 { static n = 0; }\nasync function bump27(ctx: QueryCtx) { ${WAIT} Asked27.n++; }\nasync function seen27(ctx: QueryCtx) { return Number(Asked27.n); }`, body: `const was = Asked27.n; const [, n] = await Promise.all([bump27(ctx), seen27(ctx)]); if (n !== was) return "late";` },
    "maps, lists and members of what each made": { converts: true, pre: `const put28 = (to: string[], x: string) => { to.push(x); };\nasync function groups28(ctx: QueryCtx) { const by = new Map<string, string[]>(); for (const doc of await ctx.db.query("docs").collect()) { let one = by.get(doc.body); if (!one) { one = []; by.set(doc.body, one); } put28(one, doc._id); } const st = { list: [...by.keys()], n: 0 }; st.n++; const { list } = st; list.push("x"); return st; }`, body: `const [a, b] = await Promise.all([groups28(ctx), groups28(ctx)]); if (a.n !== 1 || b.list.length !== 2) ${DENIED}` },
    "a `let` that is set to what is its own": { converts: true, pre: `async function found20(ctx: QueryCtx) { let found: string[] = []; if (await signedIn(ctx)) found = []; for (const doc of await ctx.db.query("docs").collect()) found.push(doc.body); return found; }`, body: `const [a, b] = await Promise.all([found20(ctx), found20(ctx)]); if (a.length !== 1 || b.length !== 1) ${DENIED}` },
    "a `let` that is set to what it is given": { pre: `async function found21(ctx: QueryCtx, all?: string[]) { let found: string[] = []; if (all) found = all; for (const doc of await ctx.db.query("docs").collect()) found.push(doc.body); return found; }\nasync function size21(ctx: QueryCtx, all: string[]) { return all.length; }`, body: `const all: string[] = []; const [, n] = await Promise.all([found21(ctx, all), size21(ctx, all)]); if (n) return "late";` },
    "`Math`, `Date.UTC`, and a list it made that is turned round": { converts: true, pre: `async function last22(ctx: QueryCtx) { const rows = (await ctx.db.query("docs").take(20)).reverse(); const more = await ctx.db.query("docs").collect().then((all) => all.sort((a, b) => a.body.localeCompare(b.body))); return Math.hypot(rows.length, 0) + Math.sign(more.length) + Date.UTC(1970, 0, 1); }`, body: `const [a, b] = await Promise.all([last22(ctx), last22(ctx)]); if (a !== 2 || b !== 2) ${DENIED}` },
    "a list it is given, that is turned round": { pre: `async function last23(ctx: QueryCtx, all: string[]) { ${WAIT} return all.reverse()[0]; }\nasync function first23(ctx: QueryCtx, all: string[]) { return all[0]; }`, body: `const all = ["a", "b"]; const [, x] = await Promise.all([last23(ctx, all), first23(ctx, all)]); if (x === "b") return "late";` },
    "an index range under a name": { converts: true, kind: "mutation", pre: `async function of24(ctx: MutationCtx, after?: string) { return await ctx.db.query("docs").withIndex("by_creation_time", (q) => { const scoped = q.gte("_creationTime", 1); return after ? scoped.lt("_creationTime", Number(after)) : scoped; }).collect(); }`, body: `const [rows] = await Promise.all([of24(ctx), grant(ctx)]); if (rows.length !== 1) ${DENIED}` },
    "the same, of the table that is written": { kind: "mutation", pre: `async function of25(ctx: MutationCtx, after?: string) { ${WAIT} ${WAIT} ${WAIT} return await ctx.db.query("audit").withIndex("by_creation_time", (q) => { const scoped = q.gte("_creationTime", 1); return after ? scoped.lt("_creationTime", Number(after)) : scoped; }).collect(); }`, body: `const [rows] = await Promise.all([of25(ctx), grant(ctx)]); if (rows.length) return "admin";` },
    "two that change one row": { kind: "mutation", pre: `async function late26(ctx: MutationCtx, id: Id<"docs">) { ${WAIT} ${WAIT} await ctx.db.patch(id, { body: "late" }); }\nasync function soon26(ctx: MutationCtx, id: Id<"docs">) { await ctx.db.patch(id, { body: "soon" }); }`, body: `await Promise.all([late26(ctx, id), soon26(ctx, id)]); if ((await ctx.db.get(id))!.body === "late") return "late";` },
    "closures that add to one `Set`, and set one literal": { converts: true, body: `const seen = new Set<string>(); let cut = false; const a = async () => { for (const doc of await ctx.db.query("docs").collect()) { if (seen.size > 5) return; seen.add(doc.body); } cut = true; }; const b = async () => { for (const doc of await ctx.db.query("audit").collect()) seen.add(doc.by); cut = true; }; await Promise.all([a(), b()]); if (!cut || !seen.has("secret") || !(await signedIn(ctx))) ${DENIED}`.replace("if (seen.size > 5) return; ", "") },
    "closures, one of which asks the `Set`": { body: `const seen = new Set<string>(); let n = 0; const a = async () => { ${WAIT} seen.add("a"); }; const b = async () => { n = seen.size; }; await Promise.all([a(), b()]); if (n) return "late";` },
    "closures that push to one list": { body: `const all: string[] = []; const a = async () => { ${WAIT} all.push("a"); }; const b = async () => { all.push("b"); }; await Promise.all([a(), b()]); if (all[0] === "a") return "late";` },
    "closures that set two literals": { body: `let last = ""; const a = async () => { ${WAIT} last = "a"; }; const b = async () => { last = "b"; }; await Promise.all([a(), b()]); if (last === "b") return "late";` },
    // (What a function gives is worked out once: what its own call gives it is still looked up for each call.)
    "what a function gives, first of its own and then of a shared object": { pre: `const same31 = (x: { n: number }) => x;\nconst BOX31 = { n: 0 };\nasync function bump31(ctx: QueryCtx) { const mine = same31({ n: 1 }); mine.n++; ${WAIT} const box = same31(BOX31); box.n++; return mine.n; }\nasync function was31(ctx: QueryCtx) { return Number(BOX31.n); }`, body: `const was = BOX31.n; const [, n] = await Promise.all([bump31(ctx), was31(ctx)]); if (n === was) return "late";` },
    "the same, only of its own": { converts: true, pre: `const same32 = (x: { n: number }) => x;\nconst BOX32 = { n: 0 };\nasync function bump32(ctx: QueryCtx) { const mine = same32({ n: 1 }); mine.n++; ${WAIT} return mine.n; }\nasync function was32(ctx: QueryCtx) { return Number(same32(BOX32).n); }`, body: `const [m, n] = await Promise.all([bump32(ctx), was32(ctx)]); if (m !== 2 || n !== 0) ${DENIED}` },
    "functions that call each other, asked from both ends": { pre: `type Link33 = { n: number; next?: Link33 };\nconst END33: Link33 = { n: 0 };\nfunction even33(x: Link33): Link33 { return x.next ? odd33(x.next) : x; }\nfunction odd33(x: Link33): Link33 { return x.next ? even33(x.next) : END33; }\nasync function read33(ctx: QueryCtx) { const mine: Link33 = { n: 1 }; even33(mine).n++; return mine.n; }\nasync function bump33(ctx: QueryCtx) { ${WAIT} const mine: Link33 = { n: 1 }; odd33(mine).n++; return mine.n; }\nasync function was33(ctx: QueryCtx) { return Number(END33.n); }`, body: `await read33(ctx); const was = END33.n; const [, n] = await Promise.all([bump33(ctx), was33(ctx)]); if (n === was) return "late";` },
  },
  // (Each item starts, and goes on by turns with the others: what one sees of another is not what it sees once each is done.)
  "the items of one list take turns too": {
    "M2: a list that each asks and adds to": { body: `const seen: string[] = []; const oks = await Promise.all(["a", "a"].map(async (k) => { const dup = seen.includes(k); ${WAIT} seen.push(k); return dup; })); if (!oks.some(Boolean)) ${DENIED}` },
    "M1: a flag that each sets, and clears after": { body: `let busy = false; const were = await Promise.all([1, 2].map(async () => { const was = busy; busy = true; ${WAIT} busy = false; return was; })); if (were.some(Boolean)) ${DENIED}` },
    "H1: a member that each reads and writes": { body: `const box = { n: 0 }; await Promise.all([1, 2].map(async () => { const n = box.n; ${WAIT} box.n = n + 1; })); return String(box.n);` },
    "H5: the same, in a function": { pre: `async function add5(ctx: QueryCtx, box: { n: number }) { const n = box.n; ${WAIT} box.n = n + 1; }`, body: "const box = { n: 0 }; await Promise.all([1, 2].map((_) => add5(ctx, box))); return String(box.n);" },
    "M7: a count, and a row that it is written in after": { kind: "mutation", body: `let n = 0; await Promise.all(["a", "b"].map(async (k) => { n++; ${WAIT} await ctx.db.insert("audit", { by: \`\${k}:\${n}\` }); })); return n;` },
    "M4: a callback by its name": { body: `const box = { n: 0 }; const add = async (_: number) => { const n = box.n; ${WAIT} box.n = n + 1; }; await Promise.all([1, 2].map(add)); return String(box.n);` },
    "I3: a list that has a name": { body: `const box = { n: 0 }; const all = [1, 2].map(async () => { const n = box.n; ${WAIT} box.n = n + 1; }); await Promise.all(all); return String(box.n);` },
    "two calls for each, of which one reads what that of the other changes": { pre: `async function look9(ctx: QueryCtx, box: { n: number }) { return box.n; }\nasync function add9(ctx: QueryCtx, box: { n: number }) { ${WAIT} box.n++; return 0; }`, body: "const box = { n: 0 }; const all = await Promise.all([1, 2].flatMap((_) => [look9(ctx, box), add9(ctx, box)])); return all.join();" },
    "the item after it, by the list that a callback is given": { body: `const all = [{ n: 0 }, { n: 0 }]; const got = await Promise.all(all.map(async (x, i, xs) => { const next = xs[i - 1]?.n; ${WAIT} x.n = 1; return next ?? 0; })); return got.join();` },
    "variables of its own": { converts: true, body: `const got = await Promise.all(["a", "b"].map(async (k) => { const mine: string[] = []; let n = 0; ${WAIT} mine.push(k); n++; return mine.length + n; })); if (got.join() !== "2,2") ${DENIED}` },
    "a count, and a row that it is written in at once": { converts: true, kind: "mutation", body: 'let n = 0; await Promise.all(["a", "b"].map(async (k) => { n++; await ctx.db.insert("audit", { by: `${k}:${n}` }); })); return n;' },
    "a flag that each sets, and none asks": { converts: true, body: `let any = false; await Promise.all([1, 2].map(async () => { ${WAIT} any = true; })); if (!any) ${DENIED}` },
  },
  // The table of them all is in test/migrate-touches.test.ts: these change what is answered.
  "an effect that no call names": {
    "a getter": { pre: `class Seq1 { n = 0; get next() { return ++this.n; } }\nconst seq1 = new Seq1();\nasync function look1(ctx: QueryCtx) { return seq1.n; }\nasync function act1(ctx: QueryCtx) { ${WAIT} return seq1.next; }`, body: 'const was = seq1.n; const [, n] = await Promise.all([act1(ctx), look1(ctx)]); if (n !== was) return "late";' },
    "a getter, by a pattern": { pre: `class Seq2 { n = 0; get next2() { return ++this.n; } }\nconst seq2 = new Seq2();\nasync function look2(ctx: QueryCtx) { return seq2.n; }\nasync function act2(ctx: QueryCtx) { ${WAIT} const { next2 } = seq2; return next2; }`, body: 'const was = seq2.n; const [, n] = await Promise.all([act2(ctx), look2(ctx)]); if (n !== was) return "late";' },
    "a setter that inserts a row": { kind: "mutation", pre: `class Seat3 { constructor(readonly ctx: MutationCtx) {} set by3(x: string) { void this.ctx.db.insert("audit", { by: x }); } }\nasync function look3(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }\nasync function act3(ctx: MutationCtx) { ${WAIT} ${WAIT} const seat = new Seat3(ctx); seat.by3 = "x"; }`, body: 'const [, is] = await Promise.all([act3(ctx), look3(ctx)]); if (is) return "admin";' },
    "a default in the pattern of a parameter": { pre: `let at4 = 0;\nconst of4 = ({ at = ++at4 }: { at?: number }) => at;\nasync function look4(ctx: QueryCtx) { return at4; }\nasync function act4(ctx: QueryCtx) { ${WAIT} return of4({}); }`, body: 'const was = at4; const [, n] = await Promise.all([act4(ctx), look4(ctx)]); if (n !== was) return "late";' },
    "an overridden method": { pre: `const log5 = { n: 0 };\nclass Quiet5 { note5() {} }\nclass Loud5 extends Quiet5 { override note5() { log5.n++; } }\nconst q5: Quiet5 = new Loud5();\nasync function look5(ctx: QueryCtx) { return log5.n; }\nasync function act5(ctx: QueryCtx) { ${WAIT} q5.note5(); }`, body: 'const was = log5.n; const [, n] = await Promise.all([act5(ctx), look5(ctx)]); if (n !== was) return "late";' },
    "an overridden method that inserts a row": { kind: "mutation", pre: `class Quiet6 { constructor(readonly ctx: MutationCtx) {} note6() {} }\nclass Loud6 extends Quiet6 { override note6() { void this.ctx.db.insert("audit", { by: "x" }); } }\nconst tell6 = (q: Quiet6) => q.note6();\nasync function look6(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }\nasync function act6(ctx: MutationCtx) { ${WAIT} ${WAIT} tell6(new Loud6(ctx)); }`, body: 'const [, is] = await Promise.all([act6(ctx), look6(ctx)]); if (is) return "admin";' },
    "another object of the same type": { pre: `const log7 = { n: 0 };\nconst quiet7 = { note7() {} };\nconst loud7 = { note7() { log7.n++; } };\nconst tell7 = (q: typeof quiet7) => q.note7();\nasync function look7(ctx: QueryCtx) { return log7.n; }\nasync function act7(ctx: QueryCtx) { ${WAIT} tell7(loud7); }`, body: 'const was = log7.n; const [, n] = await Promise.all([act7(ctx), look7(ctx)]); if (n !== was) return "late";' },
    "a member that is set later": { pre: `const log8 = { n: 0 };\nconst hooks8 = { note8: () => {} };\nhooks8.note8 = () => { log8.n++; };\nasync function look8(ctx: QueryCtx) { return log8.n; }\nasync function act8(ctx: QueryCtx) { ${WAIT} hooks8.note8(); }`, body: 'const was = log8.n; const [, n] = await Promise.all([act8(ctx), look8(ctx)]); if (n !== was) return "late";' },
    "`.call()`": { pre: `const box9 = { n: 0 };\nfunction bump9(this: { n: number }) { this.n++; }\nasync function see9(ctx: QueryCtx) { return box9.n; }\nasync function act9(ctx: QueryCtx) { ${WAIT} bump9.call(box9); }`, body: 'const was = box9.n; const [, n] = await Promise.all([act9(ctx), see9(ctx)]); if (n !== was) return "late";' },
    "`Reflect.set`": { pre: `const box10 = { n: 0 };\nasync function look10(ctx: QueryCtx) { return box10.n; }\nasync function act10(ctx: QueryCtx) { ${WAIT} Reflect.set(box10, "n", box10.n + 1); }`, body: 'const was = box10.n; const [, n] = await Promise.all([act10(ctx), look10(ctx)]); if (n !== was) return "late";' },
    "an iterator of its own": { pre: `const log11 = { n: 0 };\nconst steps11 = { *[Symbol.iterator]() { yield ++log11.n; } };\nasync function look11(ctx: QueryCtx) { return log11.n; }\nasync function act11(ctx: QueryCtx) { ${WAIT} return [...steps11]; }`, body: 'const was = log11.n; const [, n] = await Promise.all([act11(ctx), look11(ctx)]); if (n !== was) return "late";' },
    "a `toJSON` of its own": { pre: `const log12 = { n: 0 };\nconst row12 = { toJSON() { return ++log12.n; } };\nasync function look12(ctx: QueryCtx) { return log12.n; }\nasync function act12(ctx: QueryCtx) { ${WAIT} return JSON.stringify({ row12 }); }`, body: 'const was = log12.n; const [, n] = await Promise.all([act12(ctx), look12(ctx)]); if (n !== was) return "late";' },
    "a member that a loop sets": { pre: `const box13 = { n: 0 };\nasync function look13(ctx: QueryCtx) { return box13.n; }\nasync function act13(ctx: QueryCtx) { ${WAIT} for (box13.n of [box13.n + 1]) void 0; }`, body: 'const was = box13.n; const [, n] = await Promise.all([act13(ctx), look13(ctx)]); if (n !== was) return "late";' },
    "a list that is filled by another name": { pre: `const box14 = { n: 0 };\nconst xs14: { n: number }[] = [];\nlet ys14: { n: number }[] = [];\nys14 = xs14;\nys14.push(box14);\nasync function look14(ctx: QueryCtx) { return box14.n; }\nasync function act14(ctx: QueryCtx) { ${WAIT} xs14[0]!.n++; }`, body: 'const was = box14.n; const [, n] = await Promise.all([act14(ctx), look14(ctx)]); if (n !== was) return "late";' },
    "a function that calls itself with its arguments turned round": { pre: `const box15 = { n: 0 };\nfunction pick15(a: { n: number }, b: { n: number }, k: number): { n: number } { return k > 0 ? pick15(b, a, k - 1) : a; }\nasync function look15(ctx: QueryCtx) { return box15.n; }\nasync function act15(ctx: QueryCtx) { ${WAIT} pick15({ n: 0 }, box15, 1).n++; }`, body: 'const was = box15.n; const [, n] = await Promise.all([act15(ctx), look15(ctx)]); if (n !== was) return "late";' },
    "an object that a package has": { pre: `async function look16(ctx: QueryCtx) { return tally.get(); }\nasync function act16(ctx: QueryCtx) { ${WAIT} tally.set(tally.get() + 1); }`, body: 'const was = tally.get(); const [, n] = await Promise.all([act16(ctx), look16(ctx)]); if (n !== was) return "late";' },
    "a variable of a module that is taken whole": { pre: `async function look17(ctx: QueryCtx) { return state.count; }\nasync function act17(ctx: QueryCtx) { ${WAIT} state.bump(); }`, body: 'const was = state.count; const [, n] = await Promise.all([act17(ctx), look17(ctx)]); if (n !== was) return "late";' },
    "the same calls, of what has no effect": { converts: true, pre: `class Money18 { constructor(readonly cents: number) {} plus18(x: Money18) { return new Money18(this.cents + x.cents); } }\nconst RATES18 = { a: 1, b: 2 } as const;\nasync function sum18(ctx: QueryCtx) { let all = new Money18(0); for (const doc of await ctx.db.query("docs").collect()) { const { body, ...rest } = doc; all = all.plus18(new Money18(RATES18.b * body.length + Object.keys(rest).length)); } return JSON.stringify({ n: all.cents }); }`, body: `const [a, b] = await Promise.all([sum18(ctx), sum18(ctx)]); if (a !== b) ${DENIED}` },
  },
  "a list of calls": {
    "of a `Set`": { converts: true, body: `const docs = await Promise.all([...new Set([id, id])].map((x) => ctx.db.get(x))); if (docs.length !== 1 || !(await signedIn(ctx))) ${DENIED}` },
    "of `Array.from`, a part of it": { converts: true, body: `const docs = await Promise.all(Array.from(new Set([id, id])).slice(0, 50).map((x) => ctx.db.get(x))); if (docs.length !== 1 || !(await signedIn(ctx))) ${DENIED}` },
    "of an array of the module": { converts: true, pre: 'const BODIES10 = ["secret", "other"] as const;', body: `const all = await Promise.all(BODIES10.map((x) => ctx.db.query(x === "other" ? "audit" : "docs").collect())); if (all.flat().length !== 1 || !(await signedIn(ctx))) ${DENIED}` },
    "of what a query collected, and a part of it": { converts: true, body: `const rows = await ctx.db.query("docs").collect(); const some = rows.filter((x) => x.body === "secret"); const docs = await Promise.all(some.map((x) => ctx.db.get(x._id))); if (docs.length !== 1 || !(await signedIn(ctx))) ${DENIED}` },
    "`flatMap` to arrays that are written there": { converts: true, body: `const all = await Promise.all([1, 2].flatMap(() => [signedIn(ctx), signedIn(ctx)])); if (all.length !== 4 || !all.every(Boolean)) ${DENIED}` },
    "`flatMap` to what is no array there": { body: `const all = await Promise.all([1, 2].flatMap((x) => (x === 1 ? [signedIn(ctx)] : signedIn(ctx)) as any)); if (all.length !== 2 || !all.every(Boolean)) ${DENIED}` },
    "what a receiver gives that keeps it": { body: 'const mine: any[] = []; const own: any = { map: (f: () => unknown) => { mine.push(f()); return mine; } }; const got = await Promise.all(own.map(() => signedIn(ctx))); got.push(1); if (mine.length !== 1) return "shared";' },
  },
};
const STATE = { "state.ts": "export let count = 0;\nexport const bump = () => { count++; };\n" };
const cased = (code: string) => `import { tally } from "tally";\nimport * as state from "./state";\n${head}${code}`;
const head = HEAD.replace('import { secured } from', 'import { allows, open } from "rules"; import { keep, secured } from').replace('from "./_generated/server";\nimport { action', 'from "./_generated/server";\nimport type { Doc, Id } from "./_generated/dataModel";\nimport { action');
const fnOf = (name: string, c: Case) => own(`${c.pre ? `${c.pre}\n` : ""}export const ${name} = ${c.kind ?? "query"}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${c.body}\nreturn "secret"; } });\n`, Number(name.slice(1)) || 0);
/** Whether the function converts, by what was written of it. */
const isAsync = (a: App, name: string) => new RegExp(`const ${name} = \\w+\\(\\{[^\\n]*handler: async`).test(a.text);

describe("a Promise that is not awaited where it is made", () => {
  for (const [title, cases] of Object.entries(CASES))
    it(title, async () => {
      const names = Object.keys(cases);
      const a = await app(`started-${title.replace(/\W+/g, "-")}`, cased(names.map((n, i) => fnOf(`f${i}`, cases[n]!)).join("")), STATE);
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

  it.each(Object.entries(CASES))("the codemod changes nothing when it runs again on what it wrote: %s", (_, cases) => {
    const left: string[] = [];
    for (const [n, c] of Object.entries(cases)) {
      const first = migrateFiles({ "b.ts": cased(fnOf("f0", c)), ...STATE });
      const again = migrateFiles({ "b.ts": first.outputs["b.ts"]!, ...STATE });
      if (Object.keys(again.outputs).length) left.push(n);
    }
    expect(left).toEqual([]);
  }, 240_000);

  it("a handler that is not async becomes one when it stays, so that Ember refuses it", async () => {
    const a = await app("started-plain-handler", cased(own(`export const f0 = query({ args: { id: v.id("docs") }, handler: (ctx, { id }): string => { const p = signedIn(ctx); if (p) return "in"; return ctx.db.get(id) ? "there" : "none"; } });\n`, 0)), STATE);
    const out = await answered(a, [{ fn: "f0", kind: "query" }]);
    expect(out.f0!.original).toEqual([{ value: "in" }, { value: "in" }]);
    expect(out.f0!.converted).toContain(REFUSED);
    expect(a.r.findings.some((f) => f.severity === "manual" && f.message.includes(" f0 stays async"))).toBe(true);
  });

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

// `ids.map(...)` of what only its type says is an array: another object may be there, by a cast, and only one that has a `map`.
describe("a list that is one by its type", () => {
  const load = (type: string) => `async function load(ctx: QueryCtx, ids: ${type}) { return await Promise.all(ids.map((id: any) => ctx.db.get(id as Id<"docs">))); }
export const f = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; const [doc] = await load(ctx, [id]); return doc!.body; } });
`;
  const run = async (name: string, code: string) => {
    const a = await app(`started-list-${name}`, `${head}${code}`);
    const f = await answered(a, [{ fn: "f", kind: "query" }]);
    expect(holes(f)).toEqual({});
    return { converts: !f.f!.converted.includes(REFUSED), items: a.r.findings.filter((x) => x.severity === "manual").map((x) => x.message).join("\n") };
  };
  it("converts: an array, a tuple, one that may be missing", async () => {
    for (const [i, type] of ['Id<"docs">[]', 'readonly Id<"docs">[]', '[Id<"docs">]', 'Array<Id<"docs">> | [Id<"docs">]'].entries()) expect(await run(`typed-${i}`, load(type)), type).toEqual({ converts: true, items: "" });
  });
  it("converts an argument that its validator says is one, where nothing has a type", () => {
    const by = (args: string, handler = "async (ctx, { ids }) => await Promise.all(ids.map((id: any) => ctx.db.get(id)))") => {
      const { findings } = migrateFiles({ "b.ts": `import { v } from "convex/values";\nimport { query } from "./_generated/server";\nexport const f = query({ args: ${args}, handler: ${handler} });\n` });
      return findings.filter((x) => x.severity === "manual").map((x) => x.message).join();
    };
    const ARRAY = '{ ids: v.array(v.id("docs")) }';
    for (const handler of [undefined, "async (ctx, { ids: all }) => await Promise.all(all.map((id: any) => ctx.db.get(id)))", "async (ctx, args) => await Promise.all(args.ids.map((id: any) => ctx.db.get(id)))"]) expect(by(ARRAY, handler), handler).toBe("");
    for (const args of ["{ ids: v.any() }", '{ all: v.array(v.id("docs")) }', '{ ids: v.array(v.id("docs")), ...more }']) expect(by(args), args).toContain("on what is not known to be an array");
    for (const handler of ["async (ctx, { ids }) => { ids = own; return await Promise.all(ids.map((id: any) => ctx.db.get(id))); }", "async (ctx, { all: ids }) => await Promise.all(ids.map((id: any) => ctx.db.get(id)))"]) expect(by(ARRAY, handler), handler).toContain("on what is not known to be an array");
  });
  it("converts beside a `map` that is no function", async () => {
    const fold = `type Folded = { text: string; map: number[] };
export function fold(text: string): Folded { const map: number[] = []; for (let i = 0; i < text.length; i++) map.push(i); return { text, map }; }
`;
    expect(await run("folded", fold + load('Id<"docs">[]'))).toEqual({ converts: true, items: "" });
  });
  it("converts beside a `map` that is given no function", async () => {
    const own = `type Columns = { map: (cell: string) => string | null; flatMap(cell: string): string[] };
export const columns: Columns = { map: (cell) => cell || null, flatMap: (cell) => [cell] };
`;
    expect(await run("cells", own + load('Id<"docs">[]'))).toEqual({ converts: true, items: "" });
  });
  it.each(["(f: any) => unknown", "(f: unknown) => unknown", "<F>(f: F) => unknown", "(f: string | ((x: string) => unknown)) => unknown"])("has an item beside a `map` that may be given a function: %s", async (type) => {
    // (By its type alone: what it does with it is not asked.)
    const { converts, items } = await run(`given-${type.length}`, `const kept: any[] = [];\nexport const own: { map: ${type} } = { map: (f: any) => { kept.push(f("x")); return kept; } };\n${load('Id<"docs">[]')}`);
    expect(converts).toBe(false);
    expect(items).toMatch(/in an app that has a `map` of its own \(b\.ts:\d+\)/);
  });
  it.each(["any", "{ map(f: (id: string) => unknown): any }", 'Id<"docs">[] | { map(f: (id: string) => unknown): any }'])("has an item: %s", async (type) => {
    const { converts, items } = await run(`open-${type.length}`, load(type).replace("return doc!", "return (doc as any)!"));
    expect(converts).toBe(false);
    expect(items).toContain("load stays async because");
    if (type === "any") expect(items).toMatch(/on what is not known to be an array: .* If it is an array, write `\[\.\.\.ids\]\.map\(\.\.\.\)`/);
  });
  it.each([
    ["a method", "map(f: any) { kept.push(f(\"x\")); return kept; }"],
    ["a function", "map: (f: any) => { kept.push(f(\"x\")); return kept; }"],
    ["a name in quotes", "[\"map\"](f: any) { kept.push(f(\"x\")); return kept; }"],
  ])("has an item in an app that has a `map` of its own, which it names: %s", async (_, member) => {
    // (What `own` gives keeps the Promises: `Promise.all` makes a new list of it, and `kept` is not that one.)
    const { converts, items } = await run(`own-${member.length}`, `const kept: any[] = [];\nexport const own = { ${member} };\n${load('Id<"docs">[]')}`);
    expect(converts).toBe(false);
    expect(items).toMatch(/what only its type says is an array, in an app that has a `map` of its own \(b\.ts:\d+\)/);
  });
  it("copies what a `map` of the app gives, which may be kept", async () => {
    const { r } = await app("started-list-kept", `${head}const kept: any[] = [];
const own: any = { map(f: any) { kept.push(f("x")); return kept; } };
export const f = query({ args: {}, handler: async (ctx) => { await ctx.db.query("docs").first(); const all = await Promise.all(own.map((x: string) => x)); all.push("y"); return kept.length; } });
`, {}, true);
    expect(r.outputs["b.ts"]).not.toMatch(/const all = own\.map/);
  });
});

// A package of the same repository is read for what it does: its source is in the program.
describe("functions of a workspace package, in calls that are side by side", () => {
  const PRICES = `const DEFAULTS: Record<string, string> = { a: "secret", b: "other" };
const RATES = new Map(Object.entries(DEFAULTS));
const ALL = ["secret", "other"];
const SEEN: string[] = [];
const MEMO = new Map<string, { n: number }>();
export function namesOf(raw: string | string[]) { return (Array.isArray(raw) ? raw : raw.split(",")).map((x) => RATES.get(x) ?? x).filter((x) => x !== null); }
export function planOf(names: readonly string[]) { return { names: ALL.filter((n) => names.includes(n)), isFull: names.length === ALL.length }; }
export const isAllowed = (roles: readonly string[], what: string) => roles.includes(what);
export function firstOf(rows: string[]) { return rows.sort()[0]!; }
export function noteOf(x: string) { SEEN.push(x); return SEEN.length; }
export function memoOf(key: string) { let hit = MEMO.get(key); if (!hit) { hit = { n: MEMO.size }; MEMO.set(key, hit); } return hit; }
export function drop(ctx: any) { void ctx.db.insert("audit", { by: "x" }); }
export function put({ db }: any) { void db.insert("audit", { by: "x" }); }
export class Tally { static n = 0; get next() { return ++Tally.n; } }
`;
  const TYPES = `export declare function namesOf(raw: string | string[]): string[];
export declare function planOf(names: readonly string[]): { names: string[]; isFull: boolean };
export declare const isAllowed: (roles: readonly string[], what: string) => boolean;
`;
  const SOURCE = { "../shared/package.json": '{ "name": "@acme/shared", "type": "module", "exports": "./src/prices.ts" }', "../shared/src/prices.ts": PRICES };
  const isPut = (name: string) => `async function ${name}(ctx: MutationCtx) { ${WAIT} ${WAIT} ${WAIT} ${WAIT} return (await ctx.db.query("audit").first()) !== null; }`;
  const READS: Case = { converts: true, pre: `const EVERY = planOf(["secret", "other"]);
async function readPlan(ctx: QueryCtx) { const row = await ctx.db.query("docs").first(); return row ? planOf(namesOf(row.body)) : EVERY; }
async function readRules(ctx: QueryCtx) { ${WAIT} const rows = await ctx.db.query("docs").collect(); const plan = rows.length ? planOf(namesOf(rows.map((x) => x.body))) : EVERY; return isAllowed(plan.names, "secret"); }`, body: `const [plan, ok] = await Promise.all([readPlan(ctx), readRules(ctx)]); if (!ok || plan.isFull) ${DENIED}` };
  const SHARED: Record<string, Case> = {
    "that read": READS,
    "one that sorts what it is given": { pre: `async function first(ctx: QueryCtx, all: string[]) { ${WAIT} return firstOf(all); }\nasync function was(ctx: QueryCtx, all: string[]) { return all[0]; }`, body: `const all = ["b", "a"]; const [, x] = await Promise.all([first(ctx, all), was(ctx, all)]); if (x === "a") return "late";` },
    "one that sorts what each made": { converts: true, pre: `async function mine(ctx: QueryCtx) { return firstOf((await ctx.db.query("docs").collect()).map((x) => x.body)); }`, body: `const [a, b] = await Promise.all([mine(ctx), mine(ctx)]); if (a !== "secret" || a !== b) ${DENIED}` },
    "one that keeps what it is given": { pre: `async function late(ctx: QueryCtx) { ${WAIT} return noteOf("late"); }\nasync function soon(ctx: QueryCtx) { return noteOf("soon"); }`, body: `const [a, b] = await Promise.all([late(ctx), soon(ctx)]); if (a < b) return "late";` },
    "one with a memo": { pre: `async function late2(ctx: QueryCtx, key: string) { ${WAIT} return memoOf(key).n; }\nasync function soon2(ctx: QueryCtx, key: string) { return memoOf(key).n; }`, body: `const key = String(noteOf("key")); const [a, b] = await Promise.all([late2(ctx, "a" + key), soon2(ctx, "b" + key)]); if (a < b) return "late";` },
    "a getter that counts": { pre: `async function late3(ctx: QueryCtx) { ${WAIT} return new Tally().next; }\nasync function soon3(ctx: QueryCtx) { return new Tally().next; }`, body: `const [a, b] = await Promise.all([late3(ctx), soon3(ctx)]); if (a < b) return "late";` },
    "one that writes with the ctx it is given": { kind: "mutation", pre: `async function put4(ctx: MutationCtx) { ${WAIT} drop(ctx); return true; }\n${isPut("isPut4")}`, body: `const [no] = await Promise.all([isPut4(ctx), put4(ctx)]); if (no) return "admin";` },
    "one that writes with a part of it": { kind: "mutation", pre: `async function put5(ctx: MutationCtx) { ${WAIT} put(ctx); return true; }\n${isPut("isPut5")}`, body: `const [no] = await Promise.all([isPut5(ctx), put5(ctx)]); if (no) return "admin";` },
  };
  const using = head.replace("import { keep,", 'import { drop, firstOf, isAllowed, memoOf, namesOf, noteOf, planOf, put, Tally } from "@acme/shared"; import { keep,');
  it("converts those that change nothing that the other has, and has an item for the rest", async () => {
    const names = Object.keys(SHARED);
    const a = await app("started-shared", `${using}${names.map((n, i) => fnOf(`f${i}`, SHARED[n]!)).join("")}`, SOURCE);
    const out = await answered(a, names.map((n, i): Call => ({ fn: `f${i}`, kind: SHARED[n]!.kind ?? "query" })));
    expect(Object.fromEntries(Object.entries(holes(out)).map(([f, x]) => [names[Number(f.slice(1))], x]))).toEqual({});
    expect(names.filter((_, i) => !isAsync(a, `f${i}`))).toEqual(names.filter((n) => SHARED[n]!.converts));
    for (const [i, n] of names.entries()) if (!SHARED[n]!.converts) expect(a.r.findings.some((f) => f.message.includes(` f${i} stays async`) && f.message.includes(" beside ")), n).toBe(true);
    // Nothing of the package is converted, or reported.
    expect(Object.keys(a.r.outputs).filter((f) => f.includes("shared"))).toEqual([]);
    expect(a.r.findings.filter((f) => f.file.includes("shared"))).toEqual([]);
  });
  // Each function calls the one before it twice: 2^17 ways down, of which each function is read once.
  it("reads each function of a long chain once", async () => {
    const LEVELS = 17;
    const chain = (end: string) =>
      `export interface Box { n: number; a?: Box; b?: Box }\nconst KEPT: Box = { n: 0 };\nexport function f0(x: Box, y: Box): Box { return ${end}; }\n` +
      Array.from({ length: LEVELS }, (_, i) => `export function f${i + 1}(x: Box, y: Box): Box { return { n: 1, a: f${i}(x, y), b: f${i}(y, x) }; }\n`).join("");
    const code = `import { query } from "./_generated/server";\nimport type { QueryCtx } from "./_generated/server";\nimport { f${LEVELS} as made, type Box } from "@acme/shared";
async function one(ctx: QueryCtx, x: Box) { await ctx.db.query("docs").first(); const y = made(x, x); y.a!.n++; return y.n; }
export const f = query({ args: {}, handler: async (ctx) => { const [p, r] = await Promise.all([one(ctx, { n: 1 }), one(ctx, { n: 2 })]); return p + r; } });\n`;
    const of = async (name: string, end: string) => (await app(name, code, { ...SOURCE, "../shared/src/prices.ts": chain(end) })).r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
    expect(await of("started-chain-own", "{ n: x.n }")).toEqual([]);
    expect((await of("started-chain-kept", "KEPT")).join()).toMatch(/calls `one\(ctx, \{ n: 1 \}\)` beside `one\(ctx, \{ n: 2 \}\)`/);
  });
  it("has an item where only its types are there", async () => {
    const { r } = await app("started-shared-types", `${using}${fnOf("f0", READS)}`, { "../shared/package.json": '{ "name": "@acme/shared", "type": "module", "main": "./index.js", "types": "./index.d.ts" }', "../shared/index.d.ts": TYPES, "../shared/index.js": "" }, true);
    expect(r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join()).toMatch(/calls `readPlan\(ctx\)` beside `readRules\(ctx\)`/);
  });
});

// What two calls add to one `Set` is the same, maybe in another order.
it("calls that add to one `Set` convert, to review", async () => {
  const body = (add: string) => `const seen = new Set<string>(); const a = async () => { for (const doc of await ctx.db.query("docs").collect()) ${add}; }; const b = async () => { for (const doc of await ctx.db.query("audit").collect()) seen.add(doc.by); }; await Promise.all([a(), b()]); return seen.has("secret") ? "secret" : "denied";`;
  const code = (name: string, add: string) => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body(add)} } });\n`;
  const a = await app("started-adds", `${head}${code("f0", "seen.add(doc.body)")}${code("f1", "if (seen.add(doc.body).size > 5) break")}`);
  const out = await answered(a, [{ fn: "f0", kind: "query" }, { fn: "f1", kind: "query" }]);
  expect(holes(out)).toEqual({});
  expect(["f0", "f1"].map((f) => isAsync(a, f))).toEqual([false, true]);
  expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringMatching(/^f0: `a\(\)` and `b\(\)` add to one `Set` \(b\.ts:\d+\)/)]]);
});

it("items that only add to one list convert, to review", async () => {
  const body = (n: string) => `const out: string[] = []; await Promise.all([1, 2].map(async (k) => { const row = k === 1 ? await ctx.db.get(id) : null; ${n}out.push(row ? "found" : "none"); })); return out.length === 2 ? "secret" : "denied";`;
  const code = (name: string, n = "") => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body(n)} } });\n`;
  const a = await app("started-pushes", `${head}${code("f0")}${code("f1", "if (out.length > 5) return; ")}`);
  const out = await answered(a, [{ fn: "f0", kind: "query" }, { fn: "f1", kind: "query" }]);
  expect(holes(out)).toEqual({});
  expect(["f0", "f1"].map((f) => isAsync(a, f))).toEqual([false, true]);
  expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringMatching(/^f0: each item of `\[1, 2\]\.map\(.*` adds to one list or `Set` \(b\.ts:\d+\)/)]]);
});
it("items that change an object they are given convert, to review where it may be in the list twice", async () => {
  const code = (name: string, list: string) => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const all = ${list}; await Promise.all(all.map(async (x) => { const row = await ctx.db.get(id); x.body = row!.body.toUpperCase(); })); return all[0]!.body; } });\n`;
  const a = await app("started-given", `${head}${code("f0", 'await ctx.db.query("docs").collect()')}${code("f1", '[{ body: "" }]')}`);
  expect(holes(await answered(a, [{ fn: "f0", kind: "query" }, { fn: "f1", kind: "query" }]))).toEqual({});
  expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
  expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringMatching(/^f1: each item of `all\.map\(.*` changes what it is given/)]]);
});

// Of several calls that fail, the first to do so is seen in Convex, and the first of the list once they are synchronous.
describe("which error is seen", () => {
  const PRE = `async function row(ctx: QueryCtx) { await ctx.db.query("docs").first(); await ctx.db.query("audit").first(); throw new Error("missing"); }
async function guard(ctx: QueryCtx) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return true; }
async function one(ctx: QueryCtx, k: number) { for (let i = 0; i < k; i++) await ctx.db.query("docs").first(); throw new Error(k === 1 ? "denied" : "missing"); }
async function fine(ctx: QueryCtx) { return (await ctx.db.query("docs").collect()).length; }
async function subject(ctx: QueryCtx) { await ctx.db.query("docs").first(); await ctx.db.query("audit").first(); const who = await ctx.auth.getUserIdentity(); return who!.subject; }
const told = (e: Error) => (e.message === "denied" ? "denied" : "public");
`;
  const IS = 'return (e as Error).message === "denied" ? "denied" : "public";';
  const REVIEW: Record<string, string> = {
    "K5: two calls": `try { await Promise.all([row(ctx), guard(ctx)]); } catch (e) { ${IS} }`,
    "K4: two items of a list": `try { await Promise.all([3, 1].map((k) => one(ctx, k))); } catch (e) { ${IS} }`,
    "an error that is handed on": "try { await Promise.all([row(ctx), guard(ctx)]); } catch (e) { throw new Error((e as Error).message); }",
    "a `.catch()`": "return await Promise.all([row(ctx), guard(ctx)]).then(() => \"public\").catch((e) => told(e));",
    "one that fails with no `throw`": `try { await Promise.all([subject(ctx), guard(ctx)]); } catch (e) { ${IS} }`,
    "the same, with a `.catch()`": 'return await Promise.all([subject(ctx), guard(ctx)]).then(() => "public").catch(told);',
    "one that is not known to fail": `try { await Promise.all([guard(ctx), fine(ctx)]); } catch (e) { ${IS} }`,
    "a `.catch()` of a function by its name": 'return await Promise.all([row(ctx), guard(ctx)]).then(() => "public").catch(told);',
  };
  const NOTHING: Record<string, string> = {
    "one that only asks who calls": `try { await Promise.all([ctx.auth.getUserIdentity(), guard(ctx)]); } catch (e) { ${IS} }`,
    "no `catch`": "await Promise.all([row(ctx), guard(ctx)]);",
    "a `catch` that does not look at it": 'try { await Promise.all([row(ctx), guard(ctx)]); } catch { return "failed"; }',
    "the same, that has a name for it": 'try { await Promise.all([row(ctx), guard(ctx)]); } catch (e) { return "failed"; }',
    "a `finally`": "try { await Promise.all([row(ctx), guard(ctx)]); } finally { void 0; }",
  };
  it("converts, and names the two where a `catch` of the function looks at it", async () => {
    const all = { ...REVIEW, ...NOTHING };
    const names = Object.keys(all);
    const a = await app("started-errors", `${head}${PRE}${names.map((n, i) => `export const f${i} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${all[n]}\nreturn "secret"; } });\n`).join("")}`);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    const said = a.r.findings.filter((f) => f.code === "parallel-errors");
    for (const [i, n] of names.entries()) expect(said.filter((f) => f.message.startsWith(`f${i}: `)).map((f) => f.severity), n).toEqual(n in REVIEW ? ["review"] : []);
    expect(said[0]!.message).toMatch(/^f0: `row\(ctx\)` and `guard\(ctx\)` may both fail, and the error is looked at \(b\.ts:\d+\)/);
    expect(said[1]!.message).toMatch(/^f1: two items of `\[3, 1\]\.map\(\(k\) => one\(ctx, k\)\)` may both fail/);
    // What it is about: nobody gets the first error of the list, and got that of the check.
    const out = await compare(a, [{ fn: "f0", kind: "query" }]);
    expect([out.f0!.original[0], out.f0!.converted[0]]).toEqual([{ value: "denied" }, { value: "public" }]);
  });
  it("K6: under names, in a `try`, it stays as it is", async () => {
    const a = await app("started-errors-names", `${head}${PRE}export const f0 = query({ args: { id: v.id("docs") }, handler: async (ctx) => { try { const a = row(ctx); const b = guard(ctx); await b; await a; } catch (e) { ${IS} } return "secret"; } });\n`);
    expect(holes(await answered(a, [{ fn: "f0", kind: "query" }]))).toEqual({});
    expect(isAsync(a, "f0")).toBe(true);
  });
});

// The items of `ids.map(write)` go on by turns too, and each may see what the ones before it wrote. It converts, to review.
describe("the same write for each of a list", () => {
  const each = (name: string, body: string) => `export const ${name} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; ${/\bl\b/.test(body) ? "const lines = [{ by: id, _id: id, n: 1 }]; " : ""}await Promise.all(${/\bl\b/.test(body) ? "lines" : "[id]"}.map(async (${/\bl\b/.test(body) ? "l" : "x"}) => { ${body} })); return "secret"; } });\n`;
  const REVIEW = {
    upsert: 'const row = await ctx.db.query("audit").first(); if (!row) await ctx.db.insert("audit", { by: "x" });',
    "a get of another row": 'const one = await ctx.db.get(id); await ctx.db.patch(x, { body: `${one!.body}!` });',
    "a row by a member, that two may have": "const doc = await ctx.db.get(l.by); await ctx.db.patch(l.by, { body: `${doc!.body}${l.n}` });",
    "the same, in a function": "await touch(ctx, l.by);",
    "a row by a member, only written": 'await ctx.db.query("audit").first(); await ctx.db.patch(l.by, { body: `${l.n}` });',
    "in a function": 'await put(ctx, "x");',
    "by a trigger": 'const n = (await ctx.db.query("audit").collect()).length; await ctx.db.patch(x, { body: String(n) });',
  };
  const PLAIN = {
    "of the row itself": "const doc = await ctx.db.get(x); await ctx.db.patch(x, { body: `${doc!.body}!` });",
    "of the row itself, in a function": "await touch(ctx, x);",
    "of the row itself, by its own `_id`": "const doc = await ctx.db.get(l._id); await ctx.db.patch(l._id, { body: `${doc!.body}!` });",
    "of the row itself, by the `_id` that it has": "const doc = await ctx.db.get(x); await ctx.db.patch(doc!._id, { body: `${doc!.body}!` });",
    "of a row by a member, at once": "await ctx.db.patch(l.by, { body: `${l.n}` });",
    "of a row that it made": 'await ctx.db.query("docs").first(); const made = await ctx.db.insert("audit", { by: "x" }); await ctx.db.patch(made, { by: "y" });',
    "of two tables": 'const doc = await ctx.db.query("docs").first(); await ctx.db.insert("audit", { by: doc!.body });',
    "that only writes": 'await ctx.db.insert("audit", { by: "x" });',
  };
  const pre = `async function put(ctx: MutationCtx, by: string) { const row = await ctx.db.query("audit").first(); if (!row) await ctx.db.insert("audit", { by }); }
async function touch(ctx: MutationCtx, key: Id<"docs">) { const doc = await ctx.db.get(key); await ctx.db.patch(key, { body: \`\${doc!.body}!\` }); }
`;
  it("converts, and says what it reads of what the others write", async () => {
    const cases = { ...REVIEW, ...PLAIN };
    const names = Object.keys(cases).filter((n) => n !== "by a trigger") as Array<keyof typeof cases>;
    const a = await app("started-each", `${head}${pre}${names.map((n, i) => each(`f${i}`, cases[n])).join("")}`);
    const out = await answered(a, names.map((_, i): Call => ({ fn: `f${i}`, kind: "mutation" })));
    expect(holes(out)).toEqual({});
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    const said = a.r.findings.filter((f) => f.code === "parallel-writes");
    for (const [i, n] of names.entries()) expect(said.filter((f) => f.message.startsWith(`f${i}: `)).map((f) => f.severity), n).toEqual(n in REVIEW ? ["review"] : []);
    expect(said.find((f) => f.message.startsWith(`f${names.indexOf("a row by a member, only written")}: `))!.message).toMatch(/`ctx\.db\.patch\(l\.by, .*` changes a row of `docs` for each item of `lines\.map\(.*`, by an id that two of them may have/);
    expect(said[0]!.message).toMatch(/reads `audit`, which `\[id\]\.map\(.*` also writes for each item: in Convex the items read before any of them wrote, and now each sees what the ones before it wrote/);
  });
  const triggers = `import { Triggers } from "convex-helpers/server/triggers";
const triggers = new Triggers<any>();
triggers.register("docs", async (ctx: any, change: any) => { if (change.newDoc) await ctx.db.insert("audit", { by: "trigger" }); });
const written = customMutation(mutation, customCtx(triggers.wrapDB));
`;
  it("counts what a trigger writes", async () => {
    const body = each("f0", REVIEW["by a trigger"]).replace("mutation(", "written(");
    const a = await app("started-each-trigger", `${head.replace(/import \{ Triggers \}.*\n/, "")}${triggers}${body}`);
    const out = await answered(a, [{ fn: "f0", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(a.r.findings.filter((f) => f.code === "parallel-writes").map((f) => f.message)).toEqual([expect.stringContaining("reads `audit`")]);
  });
  it("has an item when a trigger writes what another call reads", async () => {
    const code = `async function isSeen(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }
export const f0 = written({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; const [, seen] = await Promise.all([ctx.db.patch(id, { body: "x" }), isSeen(ctx)]); return seen ? "seen" : "secret"; } });
`;
    const a = await app("started-trigger", `${head.replace(/import \{ Triggers \}.*\n/, "")}${triggers}${code}`);
    expect(holes(await answered(a, [{ fn: "f0", kind: "mutation" }]))).toEqual({});
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join()).toContain("f0 stays async because it calls `ctx.db.patch(id, { body: \"x\" })` beside `isSeen(ctx)`, and one reads or changes what the other writes");
  });
  // convex-helpers does the writes to tables that have triggers one after the other, each with its triggers (one lock).
  const beside = async (name: string, on: string, list: string, more = "") => {
    const code = `${triggers.replace(/^triggers\.register.*\n/m, on)}${more}
export const f0 = written({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) return "denied"; const more = [await ctx.db.insert("docs", { body: "b" }), await ctx.db.insert("docs", { body: "c" })]; await Promise.all([${list}]); return (await ctx.db.query("audit").collect()).map((x) => x.by).join() || "secret"; } });
`;
    const a = await app(`started-beside-${name}`, `${head.replace(/import \{ Triggers \}.*\n/, "")}${code}`);
    // (What a trigger keeps at module level is refused by itself, so the converted app does not run.)
    const out = /innerDb\.insert|fired/.test(on) ? {} : await answered(a, [{ fn: "f0", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    return { out: out.f0!, items: a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join("\n") };
  };
  const COUNTS = 'triggers.register("docs", async (ctx: any, change: any) => { const n = (await ctx.db.query("audit").collect()).length; await ctx.db.insert("audit", { by: `${change.operation} ${n}` }); });\n';
  it.each([
    ["two writes", 'ctx.db.patch(id, { body: "x" }), ctx.db.insert("docs", { body: "d" })'],
    ["a write for each of a list, twice", '...more.map((x) => ctx.db.delete(x)), ...[id].map((x) => ctx.db.patch(x, { body: "x" }))'],
    ["a write for each, and one more", 'ctx.db.delete(id), ...more.map((x) => ctx.db.patch(x, { body: "x" })), ctx.db.insert("docs", { body: "d" })'],
  ])("converts writes to tables that have triggers side by side: %s", async (name, list) => {
    const { out, items } = await beside(name.length.toString(), COUNTS, list);
    expect(items).toBe("");
    expect(out.converted).toEqual(out.original);
    expect(JSON.stringify(out.converted)).toMatch(/insert 0,insert 1,(update|delete) 2/);
  });
  it.each([
    ["a write to a table without triggers, which one reads", COUNTS, 'ctx.db.patch(id, { body: "x" }), ctx.db.insert("audit", { by: "x" })', ""],
    ["a write that is given what a trigger changes", 'triggers.register("docs", async () => { fired.n++; });\n', 'ctx.db.patch(id, { body: "x" }), ctx.db.insert("docs", { body: `${fired.n}` })', "const fired = { n: 0 };\n"],
    ["a function that writes", COUNTS, 'ctx.db.patch(id, { body: "x" }), put(ctx)', 'async function put(ctx: MutationCtx) { await ctx.auth.getUserIdentity(); await ctx.db.insert("docs", { body: "d" }); }\n'],
    ["what a trigger writes by `innerDb`", 'triggers.register("docs", async (ctx: any) => { await ctx.innerDb.insert("audit", { by: "inner" }); });\n', 'ctx.db.patch(id, { body: "x" }), isPut(ctx)', 'async function isPut(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }\n'],
  ])("has an item: %s", async (name, on, list, more) => {
    const { items } = await beside(name.length.toString(), on, list, more);
    // (What `fired` keeps is refused before the two are held to each other: in the trigger, and where it is read.)
    if (on.includes("fired")) expect(items.split("\n")).toEqual([expect.stringMatching(/^trigger docs stays async because it uses `fired`/), expect.stringContaining("was not converted, and refuses every call"), expect.stringMatching(/^`fired` outlives a call.*`fired\.n\+\+` \(b\.ts:11\)/), expect.stringMatching(/ f0 stays async because it uses `fired`/)]);
    else expect(items).toMatch(/calls `.*` beside `/);
  });
  it("knows what a trigger reads by `innerDb`", async () => {
    const on = 'triggers.register("docs", async (ctx: any) => { await ctx.innerDb.query("audit").first(); });\n';
    // (It runs: a read by `innerDb` becomes one by `ctx.db`.)
    const { out, items } = await beside("inner", on, 'ctx.db.patch(id, { body: "x" }), isPut(ctx)', 'async function isPut(ctx: MutationCtx) { return (await ctx.db.query("audit").first()) !== null; }\n');
    expect(items).toBe("");
    expect(out.converted).toEqual(out.original);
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
      // (Left alone, with an error that nothing handles: `guard(ctx);`. The simulator ignores it; Convex fails the function.)
      const unheard = ["left alone, twice, after no `;`", "left alone, after no `;`"].map((x) => [`an error, one that does not, ${x}`, "a,b", "denied"]);
      expect(bad, String(user)).toEqual(user ? [] : unheard);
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
/** The rows that are known to be the same: a name whose every use waits for it, outside a `try`. The others stay async. */
const PLAIN = ["a name, awaited in a list: an answer", "a name, awaited in a list: an error"];
const CONVERTED: Record<string, string[]> = { "no `try`": PLAIN, "no `try`, and no type": PLAIN };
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
      expect(converted).toEqual(CONVERTED[where] ?? []);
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
/** Known to convert, each of them: a name, outside a `try`, whose every use waits for it (not `R.signedIn(ctx)`, a call through a record). */
const KNOWN = {
  asks: ASKS.filter((x) => !x.startsWith("R.")),
  starts: ["const p = S;", "const p = id ? S : undefined;"],
  uses: ["if (!(await p)) NO", "const got = await p; if (!got) NO", "const all = await Promise.all([p, S]); if (all.some((x) => !x)) NO", "const [ok] = await Promise.all([p]); if (!ok) NO"],
};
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
  for (let i = N; i < N + 24; i++) {
    const body = `${pick(KNOWN.starts)} ${pick(KNOWN.uses)}`.replace(/\bS(?=[;\] ])/g, () => pick(KNOWN.asks)).replaceAll("NO", 'return `denied ${log}`;');
    text += own(`export const r${i} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const log: string[] = []; ${body} return \`secret \${log}\`; } });\n`, i);
    calls.push({ fn: `r${i}`, kind: "query" });
  }
  const a = await app(`started-random-${SEED}`, text);
  const out = await answered(a, calls);
  const bad = holes(out);
  expect(Object.fromEntries(Object.entries(bad).map(([fn, x]) => [text.split("\n").find((l) => l.includes(` ${fn} =`)), x])), `seed ${SEED}`).toEqual({});
  // It is not that every one is refused, or fails at a check that is written there: some of the random ones convert, and all of the known ones.
  const refused = (x: unknown) => /AsyncHandler|given a Promise/.test(JSON.stringify(x));
  const converts = (c: Call) => out[c.fn]!.converted.every((x) => x !== REFUSED && !refused(x));
  expect(calls.slice(N).filter((c) => !converts(c)).map((c) => text.split("\n").find((l) => l.includes(` ${c.fn} =`))), `seed ${SEED}`).toEqual([]);
  expect(calls.slice(0, N).filter(converts).length).toBeGreaterThan(N / 40);
}, 240_000);
