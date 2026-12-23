// The apps of the tests of what a builder keeps for its triggers (migrate-states.test.ts, migrate-states-forms.test.ts).
import { expect } from "vitest";
import { app, compare, HEAD, holes, type App } from "./migrate-app.ts";

export const reasons = (a: App, builder = "lend") => a.r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;
export const SIGNED = `if (!(await ctx.auth.getUserIdentity())) throw new Error("denied");`;
/** Two books, and what the state has by then. */
export const ADD = (builder: string, more = "") => `${builder}({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { const book = await ctx.db.get(id); for (const n of [1, 2]) await ctx.db.insert("docs", { body: book.body + n }); ${more} return book.body; } } as any)`;
export const TRIGGER = `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.touched.add(change.newDoc!.body); });`;
export const INDEX = `const reindex = async (ctx: MutationCtx, bodies: Set<string>) => { for (const by of bodies) await ctx.db.insert("audit", { by }); };`;
/** (Not the row the test itself writes.) */
export const NEW = `const isNew = (change: any) => change.operation === "insert" && change.newDoc.body !== "secret";\n`;
export const PRE = `const triggers = new Triggers<any, any>();\n${NEW}`;
export const input = (o: { made?: string; ctx?: string; hook?: string; before?: string; more?: string } = {}) =>
  `{ args: {}, input: async (ctx) => { ${o.before ?? ""} ${o.made ?? "const touched = new Set<string>();"} return { ctx: ${o.ctx ?? "triggers.wrapDB({ ...ctx, touched })"}, args: {}, onSuccess: ${o.hook ?? "async () => { await reindex(ctx, touched); }"} ${o.more ?? ""} }; } }`;

export interface Case {
  source: string;
  files?: Record<string, string>;
  /** The functions called, `lendFn` when none is said. */
  calls?: string[];
  stops?: RegExp;
  /** Every call fails, in both. */
  fails?: boolean;
  /** What the one manual item about the state says. */
  manual?: RegExp;
  has?: Array<string | RegExp>;
}
export const lend = (custom: string, pre = `${TRIGGER}\n${INDEX}`, more = "") => `${pre}\nexport const lend = customMutation(mutation, ${custom});\nexport const lendFn = ${ADD("lend", more)};\n`;

/** Converts it, runs it in both, and asks what the case says. */
export async function check(name: string, c: Case) {
  const a = await app(`states-${name}`, `${HEAD}${/export const triggers/.test(Object.values(c.files ?? {}).join()) ? "" : PRE}${c.source}`, c.files);
  const calls = c.calls ?? ["lendFn"];
  const why = reasons(a);
  if (c.stops) {
    expect(why, a.text).toMatch(c.stops);
    expect(calls.filter((fn) => !a.refuses(fn))).toEqual([]);
    expect(a.text).not.toContain("defineTxnState(");
    // The trigger that would find nothing refuses too.
    expect(a.r.findings.some((f) => f.code === "trigger" && f.severity === "manual")).toBe(true);
    return a;
  }
  expect(why, a.text).toBeUndefined();
  const out = await compare(a, calls.map((fn) => ({ fn, kind: "mutation" as const })));
  expect(holes(out), a.text).toEqual({});
  for (const x of Object.values(out)) expect(x.converted.some((r) => "value" in r)).toBe(!c.fails);
  // (`as any`, in every handler here.)
  expect((a.gen.warnings ?? []).filter((w) => !/return type could not be inferred/.test(w))).toEqual([]);
  // (A function built without the builder also has the item about the triggers its writes fire now.)
  expect(a.r.findings.filter((f) => f.severity === "manual" && !(c.manual && f.code === "trigger-builder")).map((f) => f.message)).toEqual(c.manual ? [expect.stringMatching(c.manual)] : []);
  expect(a.r.findings.some((f) => f.code === "txn-state")).toBe(true);
  for (const h of c.has ?? []) expect(a.text).toMatch(typeof h === "string" ? new RegExp(h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : h);
  return a;
}

// ----------------------------------------------------------------------------------------------- the ways a `ctx` with it goes (migrate-states-ways.test.ts, migrate-states-held.test.ts)

export type Files = Record<string, string>;
let ways = 0;
/** Whether it converts; when it does, both answer and write the same. */
export async function convertsHere(source: string, files: Files = {}, imports = ""): Promise<boolean> {
  const text = `${HEAD}${imports}${PRE}${source}`;
  if (reasons(await app(`way-${++ways}`, text, files, true))) return false;
  const a = await app(`way-${ways}-run`, text, files);
  expect(holes(await compare(a, [{ fn: "lendFn", kind: "mutation" }])), a.text).toEqual({});
  return true;
}
export const MAYBE = "type Maybe = { touched?: Set<string> };";
/** `K`: the name, as nothing here writes it: no type and no member's name says that it is asked for. */
export const K = `const K: string = ["tou", "ched"].join("");`;
export const used = (use: string, pre = "") => lend(input(), `${TRIGGER}\n${INDEX}\n${MAYBE}\ntype LoanCtx = MutationCtx & { touched: Set<string> };\n${K}\nlet count = 0;\n${pre}`, use);

/** A package that hands back what it is given, and one that only takes it. */
export const BOXES: Files = {
  "../node_modules/boxes/package.json": JSON.stringify({ name: "boxes", version: "0.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
  "../node_modules/boxes/index.js": `export const box = (value) => ({ value });
export class Box { constructor(x) { this.x = x; } get() { return this.x; } }
export const list = (x) => [x];
export const hide = (x) => x;
export const run = ({ ctx, fn }) => { fn(ctx); };
export const wrap = (fns) => fns;
const kept = [];
export const onEvent = (fn) => { kept.push(fn); };
export const emit = (ctx) => { for (const fn of kept) fn(ctx); };
const hits = [];
export const onHit = (o) => { hits.push(o); };
export const hit = (c, by) => { for (const o of hits) o.onHit?.(c); };
export const onNamed = (name, fn) => { void name; void fn; };
export const names = (x) => Object.keys(x);
export const has = (x, k) => k in x;
export const callPut = (c) => { c.put?.(c); };
export const callIn = (o) => { o.ctx.put?.(o.ctx); };
export const mark = (c, by) => { c.touched?.add(by); };
export const markAny = (c, by) => { c.touched?.add(by); };
export const fill = (c, out) => { out.c = c; };
export const limiter = { hooks: [], on(fn) { this.hooks.push(fn); }, limit(c, name) { for (const fn of this.hooks) fn(c); return { ok: true }; } };
export const define = (base, def) => base(def);
export class Tree { constructor(c, o) { this.o = o; } insert(ctx, doc) { this.o.sortKey(doc); return null; } leak(ctx, doc) { this.o.sortKey(ctx); } }
export class Pool { constructor(c, o) { this.o = o; } }
export class Limiter { constructor(c, o = {}) { this.o = o; this.hooks = []; } on(fn) { this.hooks.push(fn); } limit(ctx, name) { this.o.onLimit?.(ctx); for (const fn of this.hooks) fn(ctx); return { ok: !!ctx.db }; } self(ctx) { return { ok: true, held: ctx }; } }
`,
  "../node_modules/meters/package.json": JSON.stringify({ name: "meters", version: "0.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
  "../node_modules/meters/index.js": "export class Meter { limit(c, n) { return { ok: !!c.db && !!n }; } }",
  "../node_modules/meters/index.d.ts": "export declare class Meter { limit(c: { db: unknown }, name: string): { ok: boolean } }",
  "../node_modules/boxes/index.d.ts": `export interface AnyCtx { db: unknown }
export declare function box<T>(value: T): { value: T };
export declare class Box<T> { constructor(x: T); get(): T; }
export declare function list<T>(x: T): T[];
export declare function hide(x: object): object;
export declare function run<C>(o: { ctx: C; fn: (c: C) => void }): void;
export declare function wrap<T>(fns: T): T;
export declare function onEvent(fn: (ctx: AnyCtx) => void): void;
export declare function emit(ctx: AnyCtx): void;
export interface HookOptions { name?: string; onHit?: (c: any) => void }
export declare function onHit(o: HookOptions): void;
export declare function hit(ctx: AnyCtx, by: string): void;
export interface PoolOptions { onComplete: (ctx: any, job: { id: string }) => any }
export declare function onNamed(name: string, fn: (c: any) => void): void;
export declare function names(x: AnyCtx | object): string[];
export declare function has(x: any, k: string): boolean;
export declare function callPut(c: AnyCtx): void;
export declare function callIn(o: { ctx: AnyCtx }): void;
export declare function mark(c: { db: unknown; touched?: Set<string> }, by: string): void;
export declare function markAny(c: { db: unknown; [key: string]: unknown }, by: string): void;
export declare function fill(c: AnyCtx, out: object): void;
export declare const limiter: { on(fn: (ctx: AnyCtx) => void): void; limit(ctx: AnyCtx, name: string): { ok: boolean } };
export declare function define<T>(base: T, def: any): any;
export declare class Tree { constructor(component: unknown, o: { sortKey: (doc: any) => any }); insert(ctx: AnyCtx, doc: any): null; leak(ctx: AnyCtx, doc: any): void; }
export declare class Pool { constructor(component: unknown, o: PoolOptions); }
export declare class Limiter { constructor(component: unknown, o?: { rate?: number; onLimit?: (ctx: AnyCtx) => void }); on(fn: (ctx: AnyCtx) => void): void; limit(ctx: AnyCtx, name: string): { ok: boolean }; self(ctx: AnyCtx): { ok: boolean; held: unknown }; }
`,
};
export const boxes = (names: string) => `import { ${names} } from "boxes";\n`;
