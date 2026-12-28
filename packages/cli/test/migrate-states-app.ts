// The apps of the tests of what a builder keeps for its triggers (migrate-states.test.ts, migrate-states-forms.test.ts).
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { afterAll, expect } from "vitest";
import { app, compare, convert, HEAD, holes, start, type App } from "./migrate-app.ts";

export const reasons = (a: Pick<App, "r">, builder = "lend") => a.r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;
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

const converted: Array<[name: string, dir: string]> = [];
/** The errors of Ember's types in all that the codemod wrote for these apps: one program for all of them, for most of its time is in the types they share. */
const typeErrorsOf = (apps: typeof converted): string[] => {
  const files = apps.flatMap(([name, dir]) => (readdirSync(join(dir, "ember"), { recursive: true }) as string[]).filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !/^_generated\b/.test(f)).map((f) => ({ name, f, path: join(dir, "ember", f) })));
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, allowJs: true, skipLibCheck: true, allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], types: [] };
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), (f) => f, options);
  // (Each app has packages of its own, and TypeScript takes two of one name and version for the same: without their ids it does not.)
  host.resolveModuleNameLiterals = (names, from, to, o, sf) => names.map((n) => {
    const r = ts.resolveModuleName(n.text, from, o, host, cache, to, ts.getModeForUsageLocation(sf, n, o));
    if (!r.resolvedModule) return r;
    const { packageId: _, ...resolvedModule } = r.resolvedModule;
    return { ...r, resolvedModule };
  });
  const program = ts.createProgram(files.map((x) => x.path), options, host);
  return files.flatMap(({ name, f, path }) => ts.getPreEmitDiagnostics(program, program.getSourceFile(path)).map((d) => `${name}: ${f}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`));
};
// (Before the apps are removed: the hooks run from the last to the first.)
afterAll(() => void expect(typeErrorsOf(converted).join("\n")).toBe(""), 120_000);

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
  converted.push([name, a.dir]);
  for (const h of c.has ?? []) expect(a.text).toMatch(typeof h === "string" ? new RegExp(h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : h);
  return a;
}

// ----------------------------------------------------------------------------------------------- the ways a `ctx` with it goes (migrate-states-ways.test.ts, migrate-states-held.test.ts)

export type Files = Record<string, string>;
let ways = 0;
/** Whether it converts; when it does, both answer and write the same. */
export async function convertsHere(source: string, files: Files = {}, imports = ""): Promise<boolean> {
  const text = `${HEAD}${imports}${PRE}${source}`;
  const c = convert(`way-${++ways}`, text, files);
  if (reasons(c)) return false;
  const a = await start(c);
  expect(holes(await compare(a, [{ fn: "lendFn", kind: "mutation" }])), a.text).toEqual({});
  converted.push([`${expect.getState().currentTestName} (${basename(a.dir)})`, a.dir]);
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
export const onStore = onHit;
export const onAny = onHit;
export const onAll = (all) => { for (const o of all.values()) hits.push(o); };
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
export interface StoreOptions { storage?: string; auth?: { by: string }; onHit?: (c: any) => void }
export declare function onStore(o: StoreOptions): void;
export declare function onAny(o: object): void;
export declare function onAll(all: Map<string, HookOptions>): void;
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
/** Another package, that gives back what it is given. */
export const MIXED: Files = {
  "../node_modules/mixed/package.json": JSON.stringify({ name: "mixed", version: "0.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
  "../node_modules/mixed/index.js": `export const defaults = (o, d) => ({ ...d, ...o });\nexport const withDefaults = defaults;\nexport const named = (o) => ({ ...o, name: "m" });\nexport class Holder { constructor(o) { this.o = o; } get value() { return this.o; } }\n`,
  "../node_modules/mixed/index.d.ts": `export declare function defaults<T, U>(o: T, d: U): T & U;\nexport declare function withDefaults<T>(o: T, d: Partial<T>): T;\nexport declare function named(o: { name?: string; onHit?: (c: any) => void }): { name?: string; onHit?: (c: any) => void };\nexport declare class Holder<T> { constructor(o: T); get value(): T; }\n`,
};
/** A package whose types say little of what it takes: options five levels down, `any` and `unknown` among them, a callback that gets a name. */
export const LOOSE: Files = {
  "../node_modules/loose/package.json": JSON.stringify({ name: "loose", version: "0.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
  "../node_modules/loose/index.js": `const hits = [];
export const onDeep = (o) => { hits.push(o); };
export const hitDeep = (c, by) => { for (const o of hits) o?.a?.b?.c?.d?.e?.onHit?.(c); };
export class Meter { constructor(c, o) { this.o = o; } take(ctx, name, o) { this.o?.onOver?.(name); return { ok: !!ctx.db }; } }
`,
  "../node_modules/loose/index.d.ts": `export interface AnyCtx { db: unknown }
export interface DeepOptions { a?: { b?: { c?: { d?: { e?: { onHit?: (c: any) => void } } } } } }
export declare function onDeep(o: DeepOptions): void;
export declare function hitDeep(c: AnyCtx, by: string): void;
export interface MeterOptions { rate?: number; meta?: Record<string, any>; onOver?: (name: string) => void }
export declare class Meter { constructor(c: unknown, o?: MeterOptions); take(ctx: AnyCtx, name: string, o?: { key?: string; meta?: unknown }): { ok: boolean }; }
`,
};
export const boxes = (names: string) => `import { ${names} } from "boxes";\n`;
