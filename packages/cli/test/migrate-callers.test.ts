// Who may call a function (`ember migrate convex`, src/migrate/callers.ts and records.ts): one that only queries and
// mutations call becomes synchronous, however its calls are written; with an action among them, or a use that cannot be
// followed, the check keeps its `await`. Each app runs as it was written and converted (migrate-app.ts).
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { pathToFileURL } from "node:url";
import { actionGeneric, defineSchema, queryGeneric, seededRandom, unsafeRef } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, it, vi } from "vitest";
import { Analysis } from "../src/migrate/analyze.ts";
import { ModuleState } from "../src/migrate/module-state.ts";
import { WORK } from "../src/migrate/records.ts";
import { migrateFiles } from "./migrate-oracle.ts";
import { answered, app, compare, HEAD, holes, REFUSED, root, textOf, type Call } from "./migrate-app.ts";

const CHECK = `const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject };`;
const fnOf = (kind: "query" | "mutation" | "action", name: string, body: string) => `export const ${name} = ${kind}({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body}\nreturn "secret"; } });\n`;
const RIGHT = [{ error: "denied" }, { value: "secret" }];

/** A helper `F`: what is written with it, and how code that has a ctx, `C`, gets it called. */
const SHAPES: Record<string, { pre: string; call: string; files?: Record<string, string> }> = {
  record: { pre: `const R: Record<string, (ctx: any) => Promise<any>> = { one: async (ctx) => { await F(ctx); }, two: async (ctx) => { await F(ctx); } };`, call: `const kind: string = "one"; const run = R[kind] as (ctx: any) => Promise<any>; await run(C);` },
  nested: { pre: `const R = { a: { label: "a", visible: async ({ ctx }: { ctx: QueryCtx }) => { await F(ctx); } }, b: { label: "b", visible: async (_: { ctx: QueryCtx }) => {} } } as const;`, call: `const kind = "a" as "a" | "b"; const label: string = R[kind].label; void label; await R[kind].visible({ ctx: C });` },
  held: { pre: `const R = { docs: { remove: F }, audit: { remove: F } };`, call: `const table = "docs" as "docs" | "audit"; const op = R[table]; await op.remove(C);` },
  destructured: { pre: `const R = { docs: { remove: F }, audit: { remove: F } };`, call: `const { remove: go } = R["docs"]; await go(C);` },
  values: { pre: `const R = { one: { run: F }, two: { run: F } };`, call: `for (const r of Object.values(R)) await r.run(C);` },
  entries: { pre: `const R = { one: F, two: F };`, call: `for (const [name, run] of Object.entries(R)) if (name) await run(C);` },
  mapped: { pre: `const R = [{ run: F }, { run: F }];`, call: `await Promise.all(R.map((r) => r.run(C)));` },
  found: { pre: `const R = [{ is: "one", run: F }];`, call: `const r = R.find((x) => x.is === "one"); await r!.run(C);` },
  spread: { pre: `const base = { one: F }; const R = { ...base, two: F };`, call: `await R["one"](C);` },
  method: { pre: `const R = { async inner(ctx: any) { await F(ctx); }, async one(ctx: any) { await this.inner(ctx); } };`, call: `await R.one(C);` },
  alias: { pre: `const R = F;`, call: `await R(C);` },
  picked: { pre: `const pickF = (kind: string) => (kind === "one" ? F : F);`, call: `await pickF("one")(C);` },
  record_of: { pre: `const R = { one: F }; const getF = (kind: "one") => R[kind];`, call: `const run = getF("one"); await run(C);` },
  given: { pre: `const withF = async (ctx: any, step: (ctx: any) => Promise<any>) => { await step(ctx); };`, call: `await withF(C, F);` },
  inline: { pre: `const withF = async (ctx: any, step: (inner: any) => Promise<any>) => { await step(ctx); };`, call: `await withF(C, async (inner) => { await F(inner); });` },
  option: { pre: `const withF = async (ctx: any, { step }: { step: (ctx: any) => Promise<any> }) => { await step(ctx); };`, call: `await withF(C, { step: F });` },
  rest: { pre: `const withF = async (ctx: any, ...steps: Array<(ctx: any) => Promise<any>>) => { for (const step of steps) await step(ctx); };`, call: `await withF(C, F, F);` },
  twice: { pre: `const innerF = async (ctx: any, step: (ctx: any) => Promise<any>) => { await step(ctx); }; const withF = async (ctx: any, step: (ctx: any) => Promise<any>) => { await innerF(ctx, step); };`, call: `await withF(C, F);` },
  imported: { pre: `import { recordF } from "./FILE";`, call: `await recordF.one(C);`, files: { FILE: `import type { QueryCtx } from "./_generated/server";\nasync function deep(ctx: QueryCtx) { ${CHECK} }\nexport const recordF = { one: async (ctx: QueryCtx) => { await deep(ctx); } };\n` } },
  frozen: { pre: `const R = Object.freeze({ one: F });`, call: `await R.one(C);` },
  made: { pre: `function openF(kind: string) { return async (ctx: any) => { if (kind) await F(ctx); }; }\nconst R = { front: { open: openF("front") }, back: { open: openF("back") } };`, call: `const door = "front" as "front" | "back"; await R[door].open(C);` },
  asKey: { pre: `const seenF = new WeakMap<object, Map<string, number>>(); const R = { run: F };\nconst withF = async (ctx: any, held: typeof R) => { seenF.get(held)?.set("a", 1); if (seenF.has(held)) seenF.delete(held); await held.run(ctx); };`, call: `await withF(C, R);` },
  // (The uses of the object count, not those of its type.)
  typed: { pre: `interface doorF { open(ctx: any): any }\nconst R: doorF = { async open(ctx: QueryCtx) { await F(ctx); } };`, call: `await R.open(C);` },
  typedAny: { pre: `const R: any = { ["open"]: F };`, call: `await R.open(C);` },
  typedGiven: { pre: `interface doorF { open(ctx: any): any }\nconst R: doorF = { open: F };\nconst withF = async (ctx: any, door: doorF) => { await door.open(ctx); };`, call: `await withF(C, R);` },
};
/** Ways for an action to run `F` that the names alone do not show: what is written, and what the action does. */
const HIDDEN: Record<string, [string, string]> = {
  library: ["const R = { one: F }; const heldF: any = keep(R);", "await heldF.one(ctx);"],
  libraryMember: ["const R = { one: F }; const heldF: any = keep(R.one);", "await heldF(ctx);"],
  written: ["const R: any = {}; R.one = F;", "await R.one(ctx);"],
  assigned: ["const R: any = {}; Object.assign(R, { one: F });", "await R.one(ctx);"],
  inMap: ["const R = { one: F }; const mapF = new Map<string, any>(Object.entries(R));", `await mapF.get("one")(ctx);`],
  inField: ["const R = { one: F }; class HF { r: any = R; }", "await new HF().r.one(ctx);"],
  inGetter: ["const R = { one: F }; const gF: any = { get r() { return R; } };", "await gF.r.one(ctx);"],
  self: ["const keptF: any = {}; const R = { one: F, share() { keptF.r = this; } }; R.share();", "await keptF.r.one(ctx);"],
  selfArrow: ["const keptF: any = {}; const R = { one: F, share() { const go = () => { keptF.r = this; }; go(); } }; R.share();", "await keptF.r.one(ctx);"],
  bound: ["const R = { one: F }; const boundF: any = R.one.bind(null);", "await boundF(ctx);"],
  reflected: ["const R = { one: F };", `await (Reflect.get(R, "one") as any)(ctx);`],
  rest: ["const R = { one: F, two: 2 };", "const { two, ...others } = R; void two; await (others as any).one(ctx);"],
  inKeys: ["const R = { one: F };", "for (const k in R) await (R as any)[k](ctx);"],
  inValues: ["const R = { one: F };", "await ([...Object.values(R)][0] as any)(ctx);"],
  optional: ["const R: any = { one: F };", "await R?.one?.(ctx);"],
  keptByHelper: ["let keptF: any; const withF = (_: any, step: any) => { keptF = step; };", "withF(ctx, F); await keptF(ctx);"],
  keptInline: ["let keptF: any; const withF = (step: any) => { keptF = step; };", "await keptF(ctx);"],
  back: ["const backF = (x: any) => x;", "await backF(F)(ctx);"],
  backLater: ["const backF = async () => F;", "await ((await backF()) as any)(ctx);"],
  backThen: ["const backF = async () => F;", "await backF().then((f: any) => f(ctx));"],
  resolved: ["", "await Promise.resolve(F).then((f: any) => f(ctx));"],
  thrown: ["", "try { throw F; } catch (f) { await (f as any)(ctx); }"],
  yielded: ["function* genF() { yield F; }", "for (const f of genF()) await (f as any)(ctx);"],
  args: ["async function argsF(..._: any[]) { await arguments[1](arguments[0]); }", "await argsF(ctx, F);"],
  spreadCall: ["const goF = async (...xs: any[]) => { await xs[1](xs[0]); };", "await goF(...[ctx, F]);"],
  destructuring: ["const R = { one: F }; let outF: any; ({ one: outF } = R);", "await outF(ctx);"],
  callback: ["const R = [F];", "await Promise.all(R.map((f: any, _i, all) => all[0] && f(ctx)));"],
  reduced: ["const R = [F];", "await R.reduce(async (p: any, f: any) => { await p; await f(ctx); }, Promise.resolve());"],
  deepWrite: ["const R: any = { a: { b: {} } }; const inF = R.a; inF.b.one = F;", "await R.a.b.one(ctx);"],
  tagged: ["const tagF = (_: any, f: any) => f;", "await (tagF`${F}` as any)(ctx);"],
  newed: ["class NF { constructor(public f: any) {} }", "await new NF(F).f(ctx);"],
  later: ["const lateF: any[] = [];", "lateF.push({ run: F }); await lateF[0].run(ctx);"],
  comma: ["const cF: any = (0, F);", "await cF(ctx);"],
  proxied: ["const R = { one: F }; const pF: any = new Proxy(R, {});", "await pF.one(ctx);"],
  defined: [`const R: any = {}; Object.defineProperty(R, "one", { value: F });`, "await R.one(ctx);"],
  fromEntries: [`const R: any = Object.fromEntries([["one", F]]);`, "await R.one(ctx);"],
  copied: ["const R = { one: F }; const copyF: any = Object.assign({}, R);", "await copyF.one(ctx);"],
  spreadInto: ["const R = { one: F }; const copyF: any = { ...R };", "await copyF.one(ctx);"],
  arrayFrom: ["const R = [F]; const listF: any = Array.from(R);", "await listF[0](ctx);"],
  spreadList: ["const R = [F]; const listF: any[] = [...R];", "await listF[0](ctx);"],
  at: ["const R: any[] = [F];", "await R.at(0)(ctx);"],
  popped: ["const R: any[] = [F];", "const f = R.pop(); R.push(f); await f(ctx);"],
  settled: ["", "const [f] = await Promise.all([F]); await (f as any)(ctx);"],
  onGlobal: ["(globalThis as any).F = F;", "await (globalThis as any).F(ctx);"],
  getter: ["const R: any = { get one() { return F; } };", "await R.one(ctx);"],
  computed: [`const keyF = "o" + "ne"; const R: any = { [keyF]: F };`, "await R.one(ctx);"],
  reassigned: ["let varF: any = async () => {}; varF = F;", "await varF(ctx);"],
  defaulted: ["const goF = async (ctx: any, step: any = F) => { await step(ctx); };", "await goF(ctx);"],
  defaultedMember: ["const goF = async (ctx: any, { step = F }: any = {}) => { await step(ctx); };", "await goF(ctx);"],
  wrapped: ["const wrapF = (f: any) => async (inner: any) => { await f(inner); }; const readyF: any = wrapF(F);", "await readyF(ctx);"],
  curried: ["const curryF = (f: any) => (_: string) => (inner: any) => f(inner);", `await curryF(F)("x")(ctx);`],
  thunk: ["const thunkF = () => F;", "await (thunkF() as any)(ctx);"],
  iife: ["", "await ((() => F)() as any)(ctx);"],
  called: ["", "await (F as any).call(null, ctx);"],
  applied: ["", "await (F as any).apply(null, [ctx]);"],
  staticField: ["class SF { static run: any = F; }", "await SF.run(ctx);"],
  inherited: ["class IF { async run(ctx: any) { await F(ctx); } } class ZF extends IF {}", "await new ZF().run(ctx);"],
  prototype: ["class PF {} (PF.prototype as any).run = F;", "await (new PF() as any).run(ctx);"],
  created: ["const R: any = Object.create({ one: F });", "await R.one(ctx);"],
  mergedLater: ["const R: any = {}; for (const [k, f] of Object.entries({ one: F })) R[k] = f;", "await R.one(ctx);"],
  nullish: ["const R: any = {}; R.one ??= F;", "await R.one(ctx);"],
  switched: ["const pickF = (k: string): any => { switch (k) { case \"one\": return F; default: return null; } };", `await pickF("one")(ctx);`],
  given: ["const eachF = async (fs: any[], ctx: any) => { for (const f of fs) await f(ctx); };", "await eachF([F], ctx);"],
  recursive: ["const loopF = async (f: any, ctx: any, n: number): Promise<void> => { if (n) return loopF(f, ctx, n - 1); await f(ctx); };", "await loopF(F, ctx, 2);"],
  thisCall: ["const R = { inner: F, async one(ctx: any) { await (this as any).inner(ctx); } };", "await R.one(ctx);"],
  symbol: ["const symF = Symbol(); const R: any = { [symF]: F };", "await R[symF](ctx);"],
  entriesMap: ["const R = { one: F };", "await Promise.all(Object.entries(R).map(([, f]) => (f as any)(ctx)));"],
  keysMap: ["const R: any = { one: F };", "await Promise.all(Object.keys(R).map((k) => R[k](ctx)));"],
  setOf: ["const setF = new Set<any>([F]);", "for (const f of setF) await f(ctx);"],
  json: ["const holdF: any = { list: [{ deep: { run: F } }] };", "for (const { deep: { run } } of holdF.list) await run(ctx);"],
  logical: ["const maybeF: any = null; const chosenF: any = maybeF || F;", "await chosenF(ctx);"],
  typedField: ["interface doorF { open(ctx: any): any }\nconst R: doorF = { open: F }; const houseF: { door?: doorF } = {}; houseF.door = R;", "await houseF.door!.open(ctx);"],
  typedList: ["interface doorF { open(ctx: any): any }\nconst R: doorF = { open: F }; const doorsF: doorF[] = []; doorsF.push(R);", "await doorsF[0]!.open(ctx);"],
  inNamespace: ["namespace spaceF { export const run = F; }", "await (spaceF as any).run(ctx);"],
  inNamespaceRecord: ["namespace spaceF { export const all = { run: F }; }\nconst anyF: any = spaceF;", "await anyF.all.run(ctx);"],
  classValue: ["const R: any = { Guard: class { async run(ctx: any) { await F(ctx); } } };", "await new R.Guard().run(ctx);"],
  classBlock: ["const keptF: any = {}; class guardF { async run(ctx: any) { await F(ctx); } static { keptF.G = this; } }", "await new keptF.G().run(ctx);"],
  classStatic: ["const keptF: any = {}; class guardF { async run(ctx: any) { await F(ctx); } static me = (keptF.G = this); }", "await new keptF.G().run(ctx);"],
  classMakes: ["const keptF: any = {}; class guardF { async run(ctx: any) { await F(ctx); } static { keptF.g = new guardF(); } }", "await keptF.g.run(ctx);"],
  classInner: ["const keptF: any = {}; const guardF = class innerF { async run(ctx: any) { await F(ctx); } static { keptF.G = innerF; } }; void guardF;", "await new keptF.G().run(ctx);"],
  classInnerLater: ["const keptF: any = {}; const guardF = class innerF { async run(ctx: any) { await F(ctx); } keep() { keptF.G = innerF; } }; new guardF().keep();", "await new keptF.G().run(ctx);"],
  holderExtends: ["const keptF: any = {}; const mixF = (x: any) => { keptF.r = x; return class {}; }; const R = { one: F, share() { class innerF extends mixF(this) {} void innerF; } }; R.share();", "await keptF.r.one(ctx);"],
  holderKey: [`const keptF: any = {}; const nameF = (x: any) => { keptF.r = x; return "x"; }; const R = { one: F, share() { return class { [nameF(this)]() {} }; } }; R.share();`, "await keptF.r.one(ctx);"],
  holderDefault: ["const keptF: any = {}; const R = { one: F, share(x: any = this) { keptF.r = x; } }; R.share();", "await keptF.r.one(ctx);"],
  mapKeys: ["const seenF = new Map<any, number>(); const R = { one: F }; seenF.set(R, 1);", "await [...seenF.keys()][0].one(ctx);"],
  mapValue: ["const seenF = new WeakMap<object, any>(); const idF = {}; seenF.set(idF, { one: F });", "await seenF.get(idF).one(ctx);"],
  notAMap: ["const keptF: any = {}; const seenF = { get(x: any) { keptF.r = x; } }; const R = { one: F }; seenF.get(R);", "await keptF.r.one(ctx);"],
  mapChanged: ["const keptF: any = {}; const seenF = new Map<any, any>(); (seenF as any).get = (x: any) => { keptF.r = x; }; const R = { one: F }; seenF.get(R);", "await keptF.r.one(ctx);"],
  madeToo: ["function openF(_: string) { return async (ctx: any) => { await F(ctx); }; }\nconst R = { front: { open: openF(\"front\") } };", `await openF("side")(ctx);`],
  optionalMember: ["const R: { one?: any } = { one: F };", "await R.one?.(ctx);"],
};
/** Written for the app: names of its own for each shape. */
/** Those of the review of #536: what each keeps, how an action gets it, and what the query that uses `F` does first. */
const DROPPED: Record<string, [string, string, string?, string?]> = {
  then: ["const loadF = async (): Promise<any> => ({ user: F });", "await loadF().then((g) => g.user(ctx));"],
  thenPicked: ["const loadF = async () => ({ user: F });", "await loadF().then(({ user }) => user(ctx as any));"],
  thenPassed: ["const loadF = async () => ({ user: F });", "const g: any = await loadF().then((x) => x); await g.user(ctx);"],
  caught: ["const loadF = async () => ({ user: F });", "const g = await loadF().catch(() => null); await g!.user(ctx);"],
  finally: ["const loadF = async () => ({ user: F });", "const g = await loadF().finally(() => {}); await g.user(ctx);"],
  thenClosure: ["const loadF = async (kind: string) => ({ user: async (c: any) => { if (kind) await F(c); } });", `await loadF("a").then((g) => g.user(ctx));`],
  thenAny: ["const loadF: any = async () => ({ user: F });", "await loadF().then((g: any) => g.user(ctx));"],
  thenAcross: [`import { loadF } from "./FILE";`, "await loadF().then((g) => g.user(ctx));", "", `import { F } from "./b";\nexport const loadF = async () => ({ user: F });\n`],
  byRecord: [
    "interface PolicyF { rule(kind: string): (c: any) => Promise<any> } class OrgF implements PolicyF { rule(kind: string) { return async (c: any) => { if (kind) await F(c); }; } } const R: Record<string, PolicyF> = { org: new OrgF() };",
    `await R["org" as string]!.rule("x")(ctx);`,
  ],
  byAbstract: ["abstract class RootF { abstract make(): any; async run(c: any) { await this.make()(c); } } class LeafF extends RootF { make() { return F; } } const madeF: RootF = new LeafF();", "await madeF.run(ctx);"],
  byInterface: ["interface MakerF { make(): any } class LocalF implements MakerF { make() { return F; } } const madeF: MakerF = new LocalF();", "await madeF.make()(ctx);"],
  byBase: ["class BaseF { make(): any { return null; } } class SubF extends BaseF { override make() { return async (c: any) => { await F(c); }; } } const madeF: BaseF = new SubF();", "await madeF.make()(ctx);"],
  byStatic: ["class HereF { static make() { return { one: F }; } } const madeF: any = HereF;", "await madeF.make().one(ctx);"],
  thisApart: ["async function stepF(this: any, c: any) { await this.need(c); } const R = { need: F, run: stepF };", "await R.run(ctx);"],
  thisMixin: ["const baseF = { async run(this: any, c: any) { await this.need(c); } }; const R = { need: F, ...baseF };", "await R.run(ctx);"],
  thisBorrowed: ["const baseF = { async run(this: any, c: any) { await this.need(c); } }; const R = { need: F, run: baseF.run };", "await R.run(ctx);"],
  thisWrapped: ["const sameF = <T,>(x: T): T => x; const R = { need: F, run: sameF(async function (this: any, c: any) { await this.need(c); }) };", "await R.run(ctx);"],
  thisEither: ["const R = { need: F, run: Date.now() > 0 ? async function (this: any, c: any) { await this.need(c); } : async () => {} };", "await R.run(ctx);"],
  thisMade: ["const makeF = () => ({ need: F, run: stepF }); async function stepF(this: any, c: any) { await this.need(c); }", "await makeF().run(ctx);"],
  thisStored: ["const keptF: any = {}; const keepF = (x: any) => { keptF.r = x; }; const R = { need: F, share() { keepF(this); } }; R.share();", "await keptF.r.need(ctx);"],
  entryAt: ["const R = { one: F };", "for (const e of Object.entries(R)) await (e.at(-1) as any)(ctx);"],
  entryPop: ["const R = { one: F };", "for (const e of Object.entries(R)) await (e.pop() as any)(ctx);"],
  entrySlice: ["const R = { one: F };", "for (const e of Object.entries(R)) await (e.slice(1)[0] as any)(ctx);"],
  entryConcat: ["const R = { one: F };", "for (const e of Object.entries(R)) await ((e as any[]).concat([])[1] as any)(ctx);"],
  entryMap: ["const R = { one: F };", `for (const e of Object.entries(R)) await Promise.all((e as any[]).map((x) => (typeof x === "function" ? x(ctx) : null)));`],
  entrySpread: ["const R = { one: F };", "for (const e of Object.entries(R)) await ([0, ...e][2] as any)(ctx);"],
  orWritten: ["const R: any = { one: F }; const otherF = async () => {};", "const f = (R.one ??= otherF); await f(ctx);"],
  orWrittenLater: ["const R: any = { need: F }; const getF = () => (R.need ||= null);", "await getF()(ctx);"],
  thisParameter: ["function giveF(this: any, step: any) { return step; }", "await (giveF as any)(F)(ctx);"],
  defaulted: ["", "let a: any; ({ a = F } = {} as any); await a(ctx);"],
  indexPattern: ["const R = [F];", "const { 0: first } = R; await (first as any)(ctx);"],
  afterSpread: ["const twoF: any[] = [async () => {}, async () => {}]; const keptF: any = {}; const keepItF = (f: any) => { keptF.f = f; }; const R: any[] = [...twoF, keepItF, async () => {}]; R[2](F);", "await keptF.f(ctx);"],
  whole: ["const R = { one: F };", "await (R.valueOf() as any).one(ctx);"],
  prototype: ["const R = { one: F }; const childF: any = { __proto__: R };", "await childF.one(ctx);"],
  // A function written in a query with a ctx of its own.
  inlineMember: ["const keptF: any = {};", "await keptF.r.run(ctx);", "keptF.r = { run: async (c: any) => { await F(c); } };"],
  inlineWrapped: ["const keptF: any = {}; const sameF = (x: any) => ({ x });", "await keptF.r.x(ctx);", "keptF.r = sameF(async (c: any) => { await F(c); });"],
  inlineLibrary: ["const keptF: any = {};", "await keptF.r(ctx);", "keptF.r = keep(async (c: any) => { await F(c); });"],
  inlineHelper: ["const keptF: any = {}; const holdF = (x: any) => { keptF.r = { x }; };", "await keptF.r.x(ctx);", "holdF(async (c: any) => { await F(c); });"],
  // A reference in a query that an action calls: it is not the synchronous copy.
  stored: ["const keptF: any = {};", "await keptF.f(ctx);", "keptF.f = F;"],
  storedKey: ["const mapF = new Map<any, number>();", "for (const f of mapF.keys()) await f(ctx);", "mapF.set(F, 1);"],
  storedSet: ["const setF = new Set<any>();", "for (const f of setF) await f(ctx);", "setF.add(F);"],
  storedMember: ["const keptF: any = {};", "await keptF.r.one(ctx);", "keptF.r = { one: F };"],
  // (The same, by a package: a query may not write to a variable of the module at all, migrate-module-state.test.ts.)
  handed: ["", "await F(ctx);", "keep(F);"],
  handedKey: ["", "await F(ctx);", "keep(new Map<any, number>([[F, 1]]));"],
  handedSet: ["", "await F(ctx);", "keep(new Set<any>([F]));"],
  handedMember: ["", "await F(ctx);", "keep({ r: { one: F } });"],
  ownName: ["const keptF: any = {}; const goF = async function me(c: any): Promise<void> { keptF.f = me; await F(c); };", "await keptF.f(ctx);", "await goF(ctx);"],
  ownMap: ["const keptF: any = {}; const listF = { map(f: any) { keptF.f = f; } }; listF.map(F);", "await keptF.f(ctx);"],
  ownThen: ["const keptF: any = {}; const laterF = { then(f: any) { keptF.f = f; } }; laterF.then(F);", "await keptF.f(ctx);"],
  reduced: ["const keptF: any = {}; keptF.f = [1].reduce((x: any) => x, F as any);", "await keptF.f(ctx);"],
  mapThis: ["const keptF: any = {}; [1].map(function (this: any) { keptF.f = this.f; }, { f: F });", "await keptF.f(ctx);"],
};

const own = (shape: string, text: string) => text.replace(/\bR\b/g, `R_${shape}`).replace(/\b([a-z]*)F\b/g, `$1F_${shape}`).replaceAll("FILE", `file_${shape}`);

/**
 * What a query keeps in a variable of the module is refused by itself (migrate-module-state.test.ts), so what this file
 * asks of who finds it there, and calls it, is asked with that rule off.
 */
async function withoutState<T>(run: () => Promise<T>): Promise<T> {
  const { find } = ModuleState.prototype;
  ModuleState.prototype.find = function* () {};
  try {
    return await run();
  } finally {
    ModuleState.prototype.find = find;
  }
}

describe("ember migrate convex: who may call a function", () => {
  const source = (extra: (shape: string, call: string) => string) => {
    const imports: string[] = [];
    const files: Record<string, string> = {};
    let text = "";
    for (const [shape, s] of Object.entries(SHAPES)) {
      const pre = own(shape, s.pre);
      if (pre.startsWith("import ")) imports.push(pre);
      for (const [f, t] of Object.entries(s.files ?? {})) files[`${own(shape, f)}.ts`] = own(shape, t);
      text += `async function F_${shape}(ctx: QueryCtx) { ${CHECK} }\n${pre.startsWith("import ") ? "" : pre}\n${fnOf("query", `${shape}_q`, own(shape, s.call).replace(/\bC\b/g, "ctx"))}${extra(shape, own(shape, s.call))}`;
    }
    return { text: `${HEAD}import { keep } from "guards";\n${imports.join("\n")}\n${text}`, files };
  };

  it("one that only queries and mutations call becomes synchronous, however it is called", async () => {
    const { text, files } = source((shape, call) => fnOf("mutation", `${shape}_m`, call.replace(/\bC\b/g, "ctx")));
    const a = await app("callers-known", text, files);
    const calls = Object.keys(SHAPES).flatMap((s): Call[] => [{ fn: `${s}_q`, kind: "query" }, { fn: `${s}_m`, kind: "mutation" }]);
    const out = await answered(a, calls);
    expect(holes(out)).toEqual({});
    for (const c of calls) expect([RIGHT, [REFUSED, REFUSED]], c.fn).toContainEqual(out[c.fn]!.converted);
    expect(a.r.findings.filter((f) => /not only queries and mutations/.test(f.message)).map((f) => f.message)).toEqual([]);
    for (const s of Object.keys(SHAPES)) if (s !== "imported") expect(a.text, s).toContain(`\nfunction F_${s}(`);
  }, 120_000);

  it("two records of one interface are two: an action that uses one says nothing of the other", async () => {
    const door = (name: string) => `async function check_${name}(ctx: QueryCtx) { ${CHECK} }\nconst ${name}: Door = { async open(ctx: QueryCtx) { await check_${name}(ctx); } };\n`;
    const a = await app("callers-two-typed", `${HEAD}interface Door { open(ctx: any): any }\n${door("front")}${door("back")}${fnOf("query", "front_q", "await front.open(ctx);")}${fnOf("query", "back_q", "await back.open(ctx);")}${fnOf("action", "back_a", "await back.open(ctx as any);")}`);
    const out = await answered(a, [{ fn: "front_q", kind: "query" }, { fn: "back_q", kind: "query" }, { fn: "back_a", kind: "action" }]);
    expect(holes(out)).toEqual({});
    expect(out.back_a!.converted).toEqual(RIGHT);
    expect(a.text).toContain("\nfunction check_front(");
    expect(a.text).toContain("\nasync function check_back(");
  }, 60_000);

  it("with an action among the callers, or an end out of sight, the check keeps its `await`", async () => {
    const { text, files } = source((shape, call) => fnOf("action", `${shape}_a`, call.replace(/\bC\b/g, "(ctx as any)")));
    const a = await app("callers-action", text, files);
    const calls = Object.keys(SHAPES).flatMap((s): Call[] => [{ fn: `${s}_q`, kind: "query" }, { fn: `${s}_a`, kind: "action" }]);
    const out = await answered(a, calls);
    expect(holes(out)).toEqual({});
    for (const s of Object.keys(SHAPES)) expect(out[`${s}_a`]!.converted, s).toEqual(RIGHT);
  }, 120_000);

  it("an action that gets it out of sight keeps the check", async () => {
    let text = "";
    for (const [name, [pre, body]] of Object.entries(HIDDEN)) {
      const inline = name === "keptInline" ? own(name, "withF(async (inner: any) => { await F(inner); });") : "";
      text += `async function F_${name}(ctx: QueryCtx) { ${CHECK} }\n${own(name, pre)}\n${fnOf("query", `${name}_q`, `${inline} await F_${name}(ctx);`)}${fnOf("action", `${name}_a`, own(name, body).replace(/\(ctx([,)])/g, "(ctx as any$1"))}`;
    }
    const a = await app("callers-hidden", `${HEAD}import { keep } from "guards";\n${text}`);
    // (What a query keeps for the action is there once the query ran.)
    const names = Object.keys(HIDDEN);
    const out = await answered(a, names.flatMap((n): Call[] => [{ fn: `${n}_q`, kind: "query" }, { fn: `${n}_a`, kind: "action" }]));
    expect(holes(out)).toEqual({});
    for (const n of names) expect(out[`${n}_a`]!.converted, n).toEqual(RIGHT);
  }, 120_000);

  it("a use that is not followed is a caller nobody sees: the action keeps its check, and does not need the one at run time", async () => {
    let text = "";
    const files: Record<string, string> = {};
    for (const [name, [pre, body, first = "", file]] of Object.entries(DROPPED)) {
      if (file) files[`file_${name}.ts`] = own(name, file);
      const as = (code: string) => own(name, code).replace(/\(ctx([,)])/g, "(ctx as any$1");
      text += `${file ? "export " : ""}async function F_${name}(ctx: QueryCtx) { ${CHECK} }\n${own(name, pre)}\n${fnOf("query", `${name}_q`, `${as(first)} await F_${name}(ctx);`)}${fnOf("action", `${name}_a`, as(body))}`;
    }
    const a = await app("callers-dropped", `${HEAD}import { keep } from "guards";\n${text}`, files);
    const names = Object.keys(DROPPED);
    const out = await answered(a, names.flatMap((n): Call[] => [{ fn: `${n}_q`, kind: "query" }, { fn: `${n}_a`, kind: "action" }]));
    for (const n of ["stored", "storedKey", "storedSet", "storedMember"]) expect(a.r.findings.filter((f) => f.severity === "manual" && new RegExp(`query ${n}_q stays async because it uses \`(kept|map|set)F_${n}\` .*, which outlives a call, and`).test(f.message)), n).toHaveLength(1);
    for (const n of ["handed", "handedKey", "handedSet", "handedMember"]) expect(a.r.findings.filter((f) => f.severity === "manual" && f.message.includes(`hands F_${n} on`)), n).toHaveLength(1);
    expect(Object.fromEntries(names.filter((n) => JSON.stringify(out[`${n}_a`]!.converted) !== JSON.stringify(RIGHT)).map((n) => [n, out[`${n}_a`]]))).toEqual({});
    expect(holes(out)).toEqual({});
  }, 120_000);

  it("a helper made synchronous refuses to run in an action, for each thing that is a Promise there; its error cannot be ignored", async () => {
    // What each asks of its ctx, and whether it is only what an action has not (there it fails as it did in Convex).
    const ASKS: Record<string, [string, string?]> = {
      auth: ["await ctx.auth.getUserIdentity()"],
      authThen: ["await ctx.auth.getUserIdentity().then((x) => x)"],
      authAll: ["(await Promise.all([ctx.auth.getUserIdentity(), null]))[0]"],
      authTaken: ["await auth.getUserIdentity()", "const { auth } = ctx;"],
      authHanded: ["await askedAuth(ctx.auth)"],
      storageUrl: ["await ctx.storage.getUrl(args.file)"],
      scheduled: ["await ctx.scheduler.runAfter(0, args.fn, {})"],
      ran: ["await ctx.runQuery(args.fn, {})"],
      system: ["await ctx.db.system.get(args.file as Id<\"_storage\">)"],
      db: ["await ctx.db.query(\"docs\").first()"],
    };
    const text = Object.entries(ASKS).map(([n, [ask, before = ""]]) => `export async function ${n}(ctx: QueryCtx & MutationCtx, args: any) { try { ${before} if (!(${ask})) return "denied"; } catch { return "failed"; } return "secret"; }\nexport const ${n}_q = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { return await ${n}(ctx, {}); } });\n`).join("");
    // The default of a parameter is asked before the body runs. (Its type says it is no Promise: the `await` of it goes.)
    const DEFAULTS: Record<string, string> = {
      defaulted: `ctx: QueryCtx, _args?: any, who: Who = ctx.auth.getUserIdentity() as any`,
      defaultedMember: `ctx: QueryCtx, { who = ctx.auth.getUserIdentity() as any }: { who?: Who } = {}`,
      defaultedDeep: `ctx: QueryCtx, _args?: any, { on: [who = ctx.auth.getUserIdentity() as any] }: { on: [Who?] } = { on: [] }`,
      defaultedTaken: `{ auth, who = auth.getUserIdentity() as any }: QueryCtx & { who?: Who }`,
      defaultedAsks: `ctx: QueryCtx, _args?: any, ask: () => Who = () => ctx.auth.getUserIdentity() as any`,
      defaultedAsksTaken: `ctx: QueryCtx, _args?: any, ask: () => Who = () => { const { auth } = ctx; return auth.getUserIdentity() as any; }`,
      defaultedThen: `ctx: QueryCtx, _args?: any, who: Who = ctx.auth.getUserIdentity().then((x) => x) as any`,
    };
    const defaults = Object.entries(DEFAULTS).map(([n, params]) => `export async function ${n}(${params}) { if (!(await ${params.includes("ask:") ? "ask()" : "who"})) return "denied"; return "secret"; }\nexport const ${n}_q = query({ args: { id: v.id("docs") }, handler: async (ctx) => { return await ${n}(ctx); } });\n`).join("");
    const a = await app("callers-refuse", `${HEAD}type Who = { subject: string } | null;\n${defaults}import type { Id } from "./_generated/dataModel";\nasync function askedAuth(auth: QueryCtx["auth"]) { return await auth.getUserIdentity(); }\n${text}export const own = query({ args: { id: v.id("docs") }, handler: async (ctx) => { const { auth } = ctx; const who = (await ctx.auth.getUserIdentity()) ?? (await auth.getUserIdentity()); if (!who) throw new Error("denied"); return "secret"; } });\n`);
    const made = (await import(pathToFileURL(join(a.dir, "ember", "b.ts")).href)) as Record<string, (ctx: unknown, args: unknown) => unknown>;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const got: Record<string, string> = {};
    for (const name of [...Object.keys(ASKS), ...Object.keys(DEFAULTS)]) {
      const act = actionGeneric({ args: {}, handler: async (ctx) => made[name]!(ctx, { file: "x", fn: unsafeRef("m:none") }) as string });
      const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { m: { act, none: queryGeneric({ args: {}, handler: () => null }) } } });
      got[name] = await t.action(unsafeRef("m:act"), {}).then(String, (e: { code: string }) => e.code);
    }
    log.mockRestore();
    // (A default that is a Promise is waited for in the body, by the name of the parameter: that stays async, and answers in an
    // action as it did, src/migrate/started.ts. One that is a function is asked there.)
    const kept = Object.keys(DEFAULTS).filter((n) => !n.startsWith("defaultedAsks"));
    expect(got).toEqual({ ...Object.fromEntries([...Object.keys(ASKS), ...Object.keys(DEFAULTS)].map((n) => [n, kept.includes(n) ? "denied" : "AsyncHandler"])), db: "failed" });
    // And in a query each answers as it did, or has an item.
    const asked = await answered(a, Object.keys(DEFAULTS).map((n): Call => ({ fn: `${n}_q`, kind: "query" })));
    for (const [n, x] of Object.entries(asked)) expect(x.converted, n).toEqual(kept.includes(n.slice(0, -2)) ? [REFUSED, REFUSED] : [{ value: "denied" }, { value: "secret" }]);
    expect(holes(asked)).toEqual({});
    // A handler written where it is registered has a ctx that nothing else gives.
    const own = a.text.slice(a.text.indexOf("export const own"));
    expect(own).not.toContain("syncValue");
    expect(own).toContain("ctx.auth.getUserIdentity() ?? auth.getUserIdentity()");
  }, 60_000);

  // A check goes through a random chain of values, and comes out of it in a query, and in an action half the time.
  const SEED = Number(process.env.EMBER_BUILDERS_SEED ?? 1);
  /** What holds the value of `x`, what it needs before, and how the value is got back. */
  const WRAPS: Array<(x: string, n: string) => { pre?: string; is: string; get: (v: string) => string }> = [
    (x) => ({ is: `{ a: ${x}, b: 1 }`, get: (v) => `${v}.a` }),
    (x) => ({ is: `{ a: ${x} } as const`, get: (v) => `${v}["a"]` }),
    (x) => ({ is: `{ a: ${x}, c: ${x} } as Record<string, any>`, get: (v) => `${v}["a" as string]` }),
    (x) => ({ is: `[${x}]`, get: (v) => `${v}[0]!` }),
    (x) => ({ is: `[{ id: "a", run: ${x} }]`, get: (v) => `${v}.find((o: any) => o.id === "a")!.run` }),
    (x) => ({ is: `[...[${x}]].slice()`, get: (v) => `${v}[0]!` }),
    (x) => ({ is: `Object.freeze({ a: ${x} })`, get: (v) => `${v}.a` }),
    (x) => ({ is: `{ ...{ a: ${x} } }`, get: (v) => `${v}.a` }),
    (x) => ({ is: `{ a: ${x} }`, get: (v) => `(Object.values(${v}) as any[])[0]` }),
    (x) => ({ is: `{ a: ${x} }`, get: (v) => `(Object.entries(${v}) as any[])[0][1]` }),
    (x) => ({ is: `(() => ${x})`, get: (v) => `${v}()` }),
    (x) => ({ is: `((kind: string) => (kind ? ${x} : null) as any)`, get: (v) => `${v}("a")` }),
    (x, n) => ({ pre: `const same${n} = (x: any) => x;`, is: `same${n}(${x})`, get: (v) => v }),
    (x, n) => ({ pre: `const box${n} = (x: any) => ({ a: x });`, is: `box${n}(${x})`, get: (v) => `${v}.a` }),
    (x) => ({ is: x, get: (v) => `(${v} as any)` }),
    (x, n) => ({ pre: `const seen${n} = new WeakMap<any, number>(); const mark${n} = (x: any) => { if (!seen${n}.has(x)) seen${n}.set(x, 1); return x; };`, is: `mark${n}(${x})`, get: (v) => v }),
    (x) => ({ is: `(null as any) ?? ${x}`, get: (v) => v }),
    (x) => ({ is: `new Map<string, any>([["a", ${x}]])`, get: (v) => `${v}.get("a")` }),
    (x) => ({ is: `Object.assign({} as any, { a: ${x} })`, get: (v) => `${v}.a` }),
    (x) => ({ is: `keep({ a: ${x} })`, get: (v) => `${v}.a` }),
    (x, n) => ({ pre: `class Box${n} { constructor(readonly a: any) {} }`, is: `new Box${n}(${x})`, get: (v) => `${v}.a` }),
    (x, n) => ({ pre: `const late${n}: any = {}; late${n}.a = ${x};`, is: `late${n}`, get: (v) => `${v}.a` }),
  ];
  /** The first of a chain, sometimes: functions that a factory makes, each calling the check. */
  const OPENER: (typeof WRAPS)[number] = (x, n) => ({ pre: `const opener${n} = (kind: string) => async (c: any) => { if (kind) await ${x}(c); };`, is: `{ a: opener${n}("a"), b: opener${n}("b") }`, get: (v) => `${v}[("a" as string) as "a" | "b"]` });
  /** How what came out, `x`, is called with `c`. */
  const RUNS: Array<(x: string, c: string, n: string) => string> = [
    (x, c) => `await (${x})(${c});`,
    (x, c) => `const run = ${x}; await run(${c});`,
    (x, c) => `for (const run of [${x}]) await (run as any)(${c});`,
    (x, c) => `const step = async (run: any, inner: any) => { await run(inner); }; await step(${x}, ${c});`,
    (x, c, n) => `await given${n}(${c}, { run: ${x} });`,
    (x, c, n) => `await given${n}(${c}, { run: async (inner: any) => { await (${x})(inner); } });`,
    (x, c) => `const { run } = { run: ${x} }; await (run as any)(${c});`,
    (x, c) => `await (${x} as any).call(null, ${c});`,
    (x, c) => `await Promise.all([${x}].map((run: any) => run(${c})));`,
  ];
  it("random chains: an action keeps its check, a query answers the same or refuses", async () => {
    const random = seededRandom(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
    const calls: Call[] = [];
    let text = "";
    let only = 0;
    for (let i = 0; i < 150; i++) {
      text += `async function check${i}(ctx: QueryCtx) { ${CHECK} }\nasync function given${i}(ctx: any, o: { run: any }) { await o.run(ctx); }\n`;
      let value = `check${i}`;
      let get = (v: string) => v;
      const depth = 1 + Math.floor(random() * 4);
      for (let d = 0; d < depth; d++) {
        const w = (d === 0 && random() < 0.2 ? OPENER : pick(WRAPS))(value, `${i}_${d}`);
        text += `${w.pre ?? ""}\n${pick(["const", "const", "const", "export const", "let"])} v${i}_${d} = ${w.is};\n`;
        value = `v${i}_${d}`;
        const outer = get;
        get = (v) => outer(w.get(v));
      }
      const use = (c: string) => pick(RUNS)(get(value), c, String(i));
      text += fnOf("query", `q${i}`, use("ctx"));
      calls.push({ fn: `q${i}`, kind: "query" });
      if (random() < 0.5) {
        text += fnOf("action", `a${i}`, use("ctx as any"));
        calls.push({ fn: `a${i}`, kind: "action" });
      } else only++;
    }
    const a = await app(`callers-random-${SEED}`, `${HEAD}import { keep } from "guards";\n${text}`);
    const out = await answered(a, calls);
    expect(holes(out), `seed ${SEED}`).toEqual({});
    for (const c of calls) if (c.kind === "action") expect(out[c.fn]!.converted, `seed ${SEED} ${c.fn}`).toEqual(RIGHT);
    // (It is not that everything stays as it was.)
    const sync = calls.filter((c) => c.kind === "query" && a.text.includes(`\nfunction check${c.fn.slice(1)}(`)).length;
    expect(sync).toBeGreaterThan(only / 8);
  }, 120_000);

  // Callbacks that an official component runs in a mutation or a query of its own (apis.ts `COMPONENT_CALLBACKS`).
  const CALLBACKS: Record<string, { make: string; call: (fn: string) => string; other: (fn: string) => string }> = {
    migrations: { make: `import { Migrations } from "@convex-dev/migrations";\nconst migrations = new Migrations<any>({} as any);`, call: (f) => `migrations.define({ table: "docs", migrateOne: ${f} })`, other: (f) => `migrations.define({ table: "docs", later: ${f} } as any)` },
    helpers: { make: `import { makeMigration } from "convex-helpers/server/migrations";\nconst migration = makeMigration(mutation as any, { migrationTable: "migrations" });`, call: (f) => `migration({ table: "docs", migrateOne: ${f} } as any)`, other: (f) => `makeMigration(action as any, { migrationTable: "m" })({ table: "docs", migrateOne: ${f} } as any)` },
    workpool: { make: `import { Workpool } from "@convex-dev/workpool";\nconst pool = new Workpool({} as any, {});`, call: (f) => `pool.defineOnComplete({ context: v.any(), handler: ${f} })`, other: (f) => `(pool as any).enqueueAction({} as any, { handler: ${f} })` },
    rateLimiter: { make: `import { RateLimiter } from "@convex-dev/rate-limiter";\nconst limiter = new RateLimiter({} as any, {});`, call: (f) => `limiter.hookAPI("send", { key: ${f} })`, other: (f) => `(limiter as any).limit("send", { key: ${f} })` },
    r2: { make: `import { R2 } from "@convex-dev/r2";\nconst r2 = new R2({} as any);`, call: (f) => `r2.clientApi({ checkUpload: ${f} })`, other: (f) => `(r2 as any).store({ checkUpload: ${f} })` },
    otherPackage: { make: `import { Migrations } from "@convex-dev/migrations";\nimport { Migrations as Own } from "own-migrations";\nconst migrations = new Migrations<any>({} as any); const mine = new Own({} as any);`, call: (f) => `migrations.define({ migrateOne: ${f} })`, other: (f) => `mine.define({ migrateOne: ${f} })` },
  };
  it.each(Object.entries(CALLBACKS))("a callback a component runs in a mutation of its own is a known caller: %s", async (name, { make, call, other }) => {
    const text = (made: string) => `${HEAD}${make}\nexport async function check(ctx: QueryCtx) { ${CHECK} }\n${fnOf("query", "q", "await check(ctx);")}export const made = ${made};\n`;
    for (const f of ["async (ctx: any) => { await check(ctx); }", "check"]) {
      const known = await app(`callback-${name}-${f.length}`, text(call(f)), {}, true);
      expect(known.r.outputs["b.ts"], f).toContain("export function check(ctx: QueryCtx)");
      const unknown = await app(`callback-other-${name}-${f.length}`, text(other(f)), {}, true);
      expect(unknown.r.outputs["b.ts"], f).toContain("export async function check(ctx: QueryCtx)");
      expect(unknown.r.outputs["b.ts"], f).toContain("export function checkSync(ctx: QueryCtx)");
    }
  }, 60_000);

  /** More of what JavaScript has: not all of it is followed. */
  const WILD: typeof WRAPS = [
    ...WRAPS,
    (x, n) => ({ pre: `const load${n} = async () => ({ a: ${x} });`, is: `load${n}`, get: (v) => `(await ${v}().then((g: any) => g)).a` }),
    (x, n) => ({ pre: `const load${n} = async () => ({ a: ${x} });`, is: `load${n}`, get: (v) => `(await ${v}().catch(() => null as any)).a` }),
    (x) => ({ is: `Promise.resolve(${x})`, get: (v) => `(await ${v})` }),
    (x, n) => ({ pre: `interface Maker${n} { make(): any } class Local${n} implements Maker${n} { make() { return ${x}; } }`, is: `new Local${n}() as Maker${n}`, get: (v) => `${v}.make()` }),
    (x, n) => ({ pre: `class Here${n} { static make() { return ${x}; } }`, is: `Here${n} as any`, get: (v) => `${v}.make()` }),
    (x) => ({ is: `{ a: ${x}, give() { return this.a; } }`, get: (v) => `${v}.give()` }),
    (x, n) => ({ pre: `const base${n} = { give(this: any) { return this.a; } };`, is: `{ a: ${x}, ...base${n} }`, get: (v) => `(${v} as any).give()` }),
    (x, n) => ({ pre: `function give${n}(this: any) { return this.a; }`, is: `{ a: ${x}, give: give${n} }`, get: (v) => `(${v} as any).give()` }),
    (x) => ({ is: `{ a: ${x} }`, get: (v) => `(Object.entries(${v})[0] as any[]).at(-1)` }),
    (x) => ({ is: `{ a: ${x} }`, get: (v) => `([0, ...(Object.entries(${v})[0] as any[])] as any[])[2]` }),
    (x) => ({ is: `{ a: ${x} } as any`, get: (v) => `(${v}.a ??= null)` }),
    (x) => ({ is: `{ __proto__: { a: ${x} } } as any`, get: (v) => `${v}.a` }),
    (x) => ({ is: `Object.create({ a: ${x} })`, get: (v) => `${v}.a` }),
    (x) => ({ is: `{ a: ${x} }`, get: (v) => `(${v}.valueOf() as any).a` }),
    (x) => ({ is: `{ get a() { return ${x}; } }`, get: (v) => `${v}.a` }),
    (x) => ({ is: `(function* () { yield ${x}; })`, get: (v) => `([...${v}()] as any[])[0]` }),
    (x) => ({ is: `new Proxy({ a: ${x} } as any, {})`, get: (v) => `${v}.a` }),
    (x) => ({ is: `{ [Symbol.for("a")]: ${x} } as any`, get: (v) => `${v}[Symbol.for("a")]` }),
    (x) => ({ is: `((f: any = ${x}) => f)`, get: (v) => `${v}()` }),
    (x) => ({ is: `((_: TemplateStringsArray, f: any) => f)\`\${${x}}\``, get: (v) => v }),
    (x) => ({ is: `(() => { try { throw ${x}; } catch (e) { return e as any; } })()`, get: (v) => v }),
    (x) => ({ is: `new Set<any>([${x}])`, get: (v) => `[...${v}][0]` }),
    (x) => ({ is: `Object.fromEntries([["a", ${x}]]) as any`, get: (v) => `${v}.a` }),
    (x) => ({ is: `[0, ${x}] as any[]`, get: (v) => `${v}.reduce((_: any, f: any) => f)` }),
    (x) => ({ is: `[${x}] as any[]`, get: (v) => `${v}.toReversed().concat([])[0]` }),
    (x, n) => ({ pre: `const first${n} = (list: any) => { const { 0: f } = list; return f; };`, is: `[${x}] as any[]`, get: (v) => `first${n}(${v})` }),
    (x) => ({ is: `(0, ${x}) as any`, get: (v) => v }),
    (x, n) => ({ pre: `let kept${n}: any; const put${n} = (o: { f: any }) => { ({ f: kept${n} } = o); }; put${n}({ f: ${x} });`, is: `(() => kept${n})`, get: (v) => `${v}()` }),
    (x, n) => ({ pre: `const all${n}: any[] = []; all${n}[all${n}.length] = ${x};`, is: `all${n}`, get: (v) => `${v}[0]` }),
    (x, n) => ({ pre: `const all${n}: any = {}; Object.defineProperty(all${n}, "a", { value: ${x} });`, is: `all${n}`, get: (v) => `${v}.a` }),
  ];
  /** What only a function has: first in a chain. */
  const FIRST: typeof WRAPS = [
    OPENER,
    (x) => ({ is: `(${x} as any).bind(null)`, get: (v) => v }),
    (x) => ({ is: `((...given: any[]) => (${x} as any)(...given))`, get: (v) => v }),
  ];
  it("random chains of anything: no action lets anyone in; what is not followed fails with the check at run time", async () => {
    const random = seededRandom(SEED + 1000);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
    const calls: Call[] = [];
    const how: Record<string, string> = {};
    let text = "";
    for (let i = 0; i < 150; i++) {
      let own = `async function check${i}(ctx: QueryCtx) { ${CHECK} }\nasync function given${i}(ctx: any, o: { run: any }) { await o.run(ctx); }\n`;
      let value = `check${i}`;
      let get = (v: string) => v;
      for (let d = 0, depth = 1 + Math.floor(random() * 3); d < depth; d++) {
        const w = pick(d === 0 && random() < 0.2 ? FIRST : WILD)(value, `${i}_${d}`);
        own += `${w.pre ?? ""}\n${pick(["const", "const", "let"])} v${i}_${d} = ${w.is};\n`;
        value = `v${i}_${d}`;
        const outer = get;
        get = (v) => outer(w.get(v));
      }
      own += `${fnOf("query", `q${i}`, `await check${i}(ctx);`)}${fnOf("action", `a${i}`, pick(RUNS)(get(value), "ctx as any", String(i)))}`;
      how[`a${i}`] = own;
      text += own;
      calls.push({ fn: `q${i}`, kind: "query" }, { fn: `a${i}`, kind: "action" });
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await app(`callers-wild-${SEED}`, `${HEAD}import { keep } from "guards";\n${text}`);
    const out = await answered(a, calls);
    log.mockRestore();
    const isCheck = (o: unknown) => /^threw: syncValue\(\) was given a Promise/.test((o as { error?: string }).error ?? "");
    const late = calls.filter((c) => c.kind === "action" && out[c.fn]!.converted.every(isCheck)).map((c) => c.fn);
    const wrong = calls.filter((c) => !late.includes(c.fn) && JSON.stringify(out[c.fn]!.converted) !== JSON.stringify(RIGHT)).map((c) => [how[c.fn] ?? c.fn, out[c.fn]]);
    expect(wrong, `seed ${SEED}`).toEqual([]);
    // (What the one at run time catches is what this analysis misses: it should stay rare.)
    expect(late.length, late.map((f) => how[f]).join("\n")).toBeLessThan(150 / 20);
    if (process.env.EMBER_WILD_OUT) appendFileSync(process.env.EMBER_WILD_OUT, `${JSON.stringify({ seed: SEED, late: late.length, sync: calls.filter((c) => a.text.includes(`\nfunction check${c.fn.slice(1)}(`) && c.kind === "query").length, how: late.map((f) => how[f]) })}\n`);
  }, 120_000);

  it("a class or a member with a decorator is anyone's", async () => {
    const pre = "const kept: any = {}; const take = (x: any, _: any): any => { kept.x = x; };";
    for (const [name, text] of Object.entries({ whole: "@take class Guard { async run(ctx: QueryCtx) { await check(ctx); } }", member: "class Guard { @take async run(ctx: QueryCtx) { await check(ctx); } }" })) {
      const { r } = await app(`callers-decorated-${name}`, `${HEAD}${pre}\nasync function check(ctx: QueryCtx) { ${CHECK} }\n${text}\n${fnOf("query", "q", "await new Guard().run(ctx); await check(ctx);")}`, {}, true);
      expect(r.outputs["b.ts"]).toContain("\nasync function check(");
    }
  }, 60_000);

  // (`property`: a function in a field of a class is never converted.)
  // A query makes the object and keeps it, so nothing in the action names its class; only the class it is typed by.
  const NIGHT: Record<string, { members: string; made?: string; args?: string }> = {
    param: { members: "async check(ctx: QueryCtx) { CHECK }", args: "ctx" },
    property: { members: "check = async (ctx: QueryCtx) => { CHECK };", args: "ctx" },
    among: { members: "async check({ ctx }: { ctx: QueryCtx; seat: number }) { CHECK }", args: "{ ctx, seat: 1 }" },
    deeper: { members: "async check(o: { at: { ctx: QueryCtx } }) { const { ctx } = o.at; CHECK }", args: "{ at: { ctx } }" },
    listed: { members: "async check([ctx]: [QueryCtx]) { CHECK }", args: "[ctx]" },
    untyped: { members: "async check(o: { c: any }) { const ctx: QueryCtx = o.c; CHECK }", args: "{ c: ctx }" },
    field: { members: "constructor(private readonly ctx: QueryCtx) { super(); } async check() { const { ctx } = this; CHECK }", made: "ctx" },
    fieldOf: { members: "constructor(private readonly auth: Auth) { super(); } async check() { const ctx = { auth: this.auth }; CHECK }", made: "ctx.auth" },
    helper: { members: "constructor(private readonly ctx: QueryCtx) { super(); } async check() { await this.inner(); } async inner() { const { ctx } = this; CHECK }", made: "ctx" },
  };
  it("a method that an action calls by the type of the class it overrides keeps its check, wherever its ctx is", async () => {
    for (const [name, { members, made = "", args = "" }] of Object.entries(NIGHT)) {
      const { r } = await app(
        `callers-heir-${name}`,
        `${HEAD}class Desk { ${name === "property" ? "check: (_: any) => Promise<any> = async () => {};" : "async check(_?: any): Promise<any> {}"} }\nclass Night extends Desk { ${members.replace("CHECK", CHECK)} }\nlet kept: Desk | undefined;\n${fnOf("query", "q", `const desk = new Night(${made}); kept = desk; await desk.check(${args});`)}${fnOf("action", "a", `await kept!.check(${args});`)}`,
        {},
        true,
      );
      expect(r.outputs["b.ts"], name).toContain("await ctx.auth.getUserIdentity()");
      expect(r.findings.filter((f) => f.severity === "manual").map((f) => f.message).join("\n"), name).toMatch(name === "property" ? /q stays async/ : /not only queries and mutations may call it \(`(this|kept!)\.(check|inner)/);
    }
  }, 120_000);
  it("not one that has no ctx: who calls it by the class above says nothing of the others", async () => {
    const { r } = await withoutState(() => app(
      "callers-heir-data",
      `${HEAD}abstract class Shelf { abstract isOpen(row: { body: string }): boolean; first(rows: { body: string }[]) { return rows.find((x) => this.isOpen(x)); } }
class Books extends Shelf { rows = [{ body: "secret" }]; isOpen(row: { body: string }) { return row.body.length > this.rows.length; } static async load(ctx: QueryCtx) { ${CHECK} } }
const kept: { shelf?: Shelf } = {};
${fnOf("query", "q", "await Books.load(ctx); kept.shelf = new Books();")}${fnOf("action", "a", `kept.shelf?.first([{ body: "x" }]);`)}`,
      {},
      true,
    ));
    expect(r.outputs["b.ts"]).toContain("static load(ctx: QueryCtx)");
    expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
  }, 60_000);
  // The limit of the index: a call by a type that only looks like the class, or by none. The check fails there, for everyone.
  it("a method that an action calls by another type, or by `any`, refuses there: no check passes unseen", async () => {
    const LIKE: Record<string, [string, string, string]> = {
      any: ["let kept: any;", "kept = desk;", "await kept.check(ctx);"],
      caught: ["let kept: any;", "kept = desk;", "try { await kept.check(ctx); } catch {}"],
      typed: ["let kept: { check(ctx: any): Promise<unknown> } | undefined;", "kept = desk;", "await kept!.check(ctx);"],
      twin: ["class Like { async check(_: any): Promise<any> {} }\nlet kept: Like | undefined;", "kept = desk;", "await kept!.check(ctx);"],
      listed: ["const kept: any[] = [];", "kept[0] = desk;", "await kept[0].check(ctx);"],
      byName: ["const kept = new Map<string, any>();", `kept.set("a", desk);`, `await kept.get("a").check(ctx);`],
      given: ["let kept: any; const by = async (d: { check(ctx: any): Promise<unknown> }, ctx: any) => await d.check(ctx);", "kept = desk;", "await by(kept, ctx);"],
    };
    const pre = Object.entries(LIKE).map(([n, [before]]) => before.replace(/\b(kept|by|Like)\b/g, `$1_${n}`)).join("\n");
    const own = (n: string, text: string) => text.replace(/\b(kept|by|Like)\b/g, `$1_${n}`);
    const text = `${HEAD}class Desk { async check(ctx: QueryCtx) { ${CHECK} } }\nclass Night extends Desk {}\n${pre}\n${Object.entries(LIKE).map(([n, [, keep, call]]) => fnOf("query", `${n}Q`, `const desk = new ${n === "any" ? "Night" : "Desk"}(); ${own(n, keep)} await desk.check(ctx);`) + fnOf("action", `${n}A`, own(n, call))).join("")}`;
    const names = Object.keys(LIKE);
    const kept = (await app("callers-like-kept", text)).r.findings.filter((f) => f.code === "module-state").map((f) => /`(\w+)`/.exec(f.message)![1]);
    expect(kept).toEqual(names.map((n) => `kept_${n}`));
    const a = await withoutState(() => app("callers-like", text));
    const out = await answered(a, names.flatMap((n): Call[] => [{ fn: `${n}Q`, kind: "query" }, { fn: `${n}A`, kind: "action" }]));
    for (const n of names) {
      expect(out[`${n}Q`]!.converted, n).toEqual(RIGHT);
      expect(out[`${n}A`]!.original, n).toEqual(n === "caught" ? [{ value: "secret" }, { value: "secret" }] : RIGHT);
      expect(out[`${n}A`]!.converted, n).toEqual([{ error: expect.stringContaining("syncValue() was given a Promise") }, { error: expect.stringContaining("syncValue() was given a Promise") }]);
    }
  }, 60_000);

  // The function of a query that something else keeps, and an action calls: by a name that is not followed, or its own.
  const KEPT: Record<string, [pre: string, handler: (fn: string) => string, call: string]> = {
    member: ["const kept: any = {};", (fn) => `kept.check = ${fn}`, "await kept.check(ctx)"],
    variable: ["let kept: any;", (fn) => `(kept = ${fn})`, "await kept(ctx)"],
    store: ["const store: any[] = []; const keep = <T,>(f: T): T => { store.push(f); return f; };", (fn) => `keep(${fn}) as any`, "await store[0](ctx)"],
    computed: [`const k: string = "check"; const box: any = {};`, (fn) => `(box.all = { check: ${fn} } as any)[k]`, "await box.all[k](ctx)"],
    itself: ["const kept: any = {};", (fn) => fn.replace("async (ctx: any) => {", "async function me(ctx: any): Promise<any> { kept.me = me;"), `await (kept.me ?? (() => "none"))(ctx)`],
  };
  it.each(Object.entries(KEPT))("the function of a query that is kept for an action never answers for nobody there: %s", async (name, [pre, handler, call]) => {
    const args = `args: { id: v.id("docs") }`;
    const text = `${HEAD}${pre}\nexport const q = query({ ${args}, handler: ${handler(`async (ctx: any) => { ${CHECK.replace(/return .*/, "")} return "secret"; }`)} });\nexport const act = action({ ${args}, handler: async (ctx) => ${call} });\n`;
    const answers = async (a: Awaited<ReturnType<typeof app>>) => {
      const out = await compare(a, [{ fn: "q", kind: "query" }, { fn: "act", kind: "action" }]);
      expect(out.act!.original).toEqual([{ error: "denied" }, { value: "secret" }]);
      return out;
    };
    const both = (of: string) => [1, 2].map(() => ({ error: expect.stringMatching(of) }));
    // Known by its own name, it is a query's and would become synchronous: in the action the check fails, for everyone.
    if (name === "itself") {
      const out = await withoutState(async () => await answers(await app("callers-kept-itself-known", text)));
      expect([out.q!.converted, out.act!.converted]).toEqual([out.q!.original, both("syncValue\\(\\) was given a Promise")]);
    }
    const out = await answers(await app(`callers-kept-${name}`, text));
    expect([out.q!.converted, out.act!.converted]).toEqual([both("returned a Promise"), out.act!.original]);
  }, 60_000);

  // (The rest of its registry is not converted, so the builder over it refuses.)
  it("a trigger registered in a loop or by a function runs in a mutation; one of another registry does not", async () => {
    const text = (made: string) => `${HEAD}${made}
export async function check(ctx: QueryCtx) { ${CHECK} }
for (const table of ["docs", "audit"] as const) registry.register(table, async (ctx: any) => { await check(ctx); });
function watch(table: "docs" | "audit") { registry.register(table, async (ctx: any) => { await check(ctx); }); }
watch("docs");
${fnOf("query", "q", "await check(ctx);")}`;
    const known = await app("callers-triggers", text("const registry = new Triggers<any>();"), {}, true);
    expect(known.r.outputs["b.ts"]).toContain("export function check(");
    const own = await app("callers-triggers-own", text("const registry = { register(_: string, f: any) { (globalThis as any).kept = f; } };"), {}, true);
    expect(own.r.outputs["b.ts"]).toContain("export async function check(");
  }, 60_000);

  it("reads an object typed in the comments of a JavaScript file", async () => {
    const held = `/** @typedef {{ user: (ctx: any) => Promise<void> }} Checks */\n/** @type {Checks} */\nexport const checks = { async user(ctx) { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); } };\n`;
    const { r } = await app("callers-jsdoc", `${HEAD}import { checks } from "./held";\n${fnOf("query", "q", "await checks.user(ctx);")}${fnOf("action", "a", "await checks.user(ctx);")}`, { "held.js": held }, true);
    expect(textOf(r, "held.js", held)).toContain("async user(ctx) { const who = await ");
  }, 60_000);

  it("an unknown caller is one root, named once with the call that is not understood", async () => {
    const chain = Array.from({ length: 6 }, (_, i) => `export async function step${i}(ctx: QueryCtx) { await ${i ? `step${i - 1}` : "check"}(ctx); return ${i}; }`).join("\n");
    const { r } = await app(
      "callers-root",
      `${HEAD}import { keep } from "guards";
export async function check(ctx: QueryCtx) { ${CHECK} }
${chain}
const own = { async admin(ctx: QueryCtx) { await step5(ctx); }, async owner(ctx: QueryCtx) { await step5(ctx); } };
export const kept: any = keep(own);
${[1, 2, 3].map((i) => fnOf("query", `q${i}`, "await step5(ctx); await own.admin(ctx); await own.owner(ctx);")).join("")}${fnOf("query", "copied", "await step5(ctx);")}`,
      {},
      true,
    );
    expect(r.roots.roots.map((x) => [x.kind, x.label, x.items.length])).toEqual([["unknown-caller", "keep(own)", 5]]);
    expect([r.roots.rootItems, r.roots.rootCauses]).toEqual([1, 1]);
    // Each copy names it too, whatever is between.
    const twins = r.findings.filter((f) => f.code === "sync-twin");
    expect(twins).toHaveLength(7);
    for (const f of twins) expect(f.message).toContain("`keep(own)`, b.ts:");
  }, 60_000);

  it("a function inside a helper that stays async has no item of its own for who calls it", async () => {
    const { r } = await app("callers-nested", `${HEAD}import { keep } from "guards";
async function check(ctx: QueryCtx) { ${CHECK} }
export async function audit(ctx: QueryCtx) {
  await send(ctx);
  const each = async (name: string) => { await check(ctx); return name; };
  await Promise.all(["a", "b"].map(async (x) => { await each(x); }));
  void keep(async () => { await check(ctx); });
  void keep({ load: async () => { await check(ctx); } });
}
async function send(ctx: QueryCtx) { await check(ctx); await fetch("https://example.com"); }
export const kept: any = keep(audit);
${fnOf("query", "q", "await audit(ctx); await check(ctx);")}`, {}, true);
    const of = (code: string) => r.findings.filter((f) => f.code === code).map((f) => f.message.split(" ")[0]);
    expect(of("async-callback")).toEqual([]);
    // (The helper has: it is what to change.)
    expect([...of("async-helper"), ...of("mixed-ctx"), ...of("sync-twin")]).toContain("audit");
  }, 60_000);

  it.each([["the same", "r"], ["a copy", "({ ...r, kind: 1 })"], ["through another", "same(same(r))"]])("the work grows with the app, not with its square, when a helper gives back what it is given: %s", (_, body) => {
    const work = (rules: number) => {
      const dir = join(root, `rules-${rules}-${body.length}`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "a.ts");
      const ns = Array.from({ length: rules }, (_, i) => i);
      writeFileSync(file, `declare const k: "r0"; declare const ctx: any;\nconst same = <T,>(r: T): T => r;\nconst rule = <T extends object>(r: T) => ${body};\n${ns.map((i) => `export const r${i} = rule({ see: async (c: any) => { await c.auth.getUserIdentity(); }, edit: async (c: any) => { await c.auth.getUserIdentity(); } });\n`).join("")}const RULES = { ${ns.map((i) => `r${i}`).join(", ")} };\nexport const go = async () => { await RULES[k].see(ctx); await RULES[k].edit(ctx); };\n`);
      const program = ts.createProgram([file], { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, noEmit: true, types: [] });
      const a = new Analysis(program, new Set([file]), () => "a.ts");
      a.run();
      return a.followed;
    };
    expect(work(80)).toBeLessThan(2.2 * work(40));
  });

  it.each([["is all read, since each is followed once", 0], ["ends the reading of the whole app, and not only of one function, when there is no room for it", WORK - 20]])("an app of helpers that take helpers, each calling the next three times, %s", (_, before) => {
    const dir = join(root, `layers-${before}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "a.ts");
    const [layers, guards] = [12, 20];
    const layer = (i: number) => `const layer${i} = async (ctx: any, f: (c: any) => Promise<void>) => { ${i === layers ? "await f(ctx);" : `await layer${i + 1}(ctx, f); `.repeat(3)} };\n`;
    writeFileSync(file, `declare const ctx: any;\n${Array.from({ length: layers + 1 }, (_, i) => layer(i)).join("")}${Array.from({ length: guards }, (_, i) => `const guard${i} = async (c: any) => { await c.auth.getUserIdentity(); };\nexport const go${i} = async () => { await layer0(ctx, guard${i}); };\n`).join("")}`);
    const program = ts.createProgram([file], { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, noEmit: true, types: [] });
    const a = new Analysis(program, new Set([file]), () => "a.ts");
    a.followed = before;
    a.run();
    const of = program.getSourceFile(file)!.statements.flatMap((s) => (ts.isVariableStatement(s) && s.declarationList.declarations[0]!.name.getText().startsWith("guard") ? [s.declarationList.declarations[0]!.initializer as ts.ArrowFunction] : []));
    expect(of).toHaveLength(guards);
    // (A walk of each way through the layers would be 3 ** 12 for each guard.)
    if (!before) {
      for (const fn of of) expect(a.callers.unseen(fn)).toBeUndefined();
      expect(a.followed).toBeLessThan(5_000);
      return;
    }
    // What was not read is not known.
    for (const fn of of) expect(a.callers.unseen(fn)).toBeDefined();
    // (It ended because there was too much, not because nothing was read.)
    expect(a.followed).toBe(WORK);
  }, 60_000);

  it("every function a callee may be, or none", () => {
    const dir = join(root, "called-at");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "a.ts");
    writeFileSync(
      file,
      `declare const k: string; declare function lib(x: unknown): any;
type Check = (input: string) => boolean | Promise<boolean>;
const RULES: Record<string, Check> = { one: async (s) => s === "a", two: (s) => s === "b" };
const nested = { a: { run: () => 1 }, b: { run: () => 2 } } as const;
const lost: Record<string, Check> = { one: async () => true }; lib(lost);
const written: Record<string, Check> = { one: async () => true }; written[k] = lib(1);
export const calls = async () => { await RULES[k]!("a"); await RULES["one"]!("a"); nested[k as "a"].run(); await lost[k]!("a"); await written[k]!("a"); await lib(1)("a"); };
`,
    );
    const program = ts.createProgram([file], { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, noEmit: true, types: [] });
    const a = new Analysis(program, new Set([file]), () => "a.ts");
    a.run();
    const seen: Array<string[] | undefined> = [];
    const visit = (n: ts.Node, inside: boolean): void => {
      if (inside && ts.isCallExpression(n) && n.expression.getText() !== "lib") seen.push(a.callers.records.calledAt(n.expression)?.map((f) => f.getText()));
      ts.forEachChild(n, (x) => visit(x, inside || (ts.isVariableDeclaration(n) && n.name.getText() === "calls")));
    };
    visit(program.getSourceFile(file)!, false);
    expect(seen).toEqual([[`async (s) => s === "a"`, `(s) => s === "b"`], [`async (s) => s === "a"`], ["() => 1", "() => 2"], undefined, undefined, undefined]);
  });

  // Each `ask(…)` is one that is asked for: what it may call.
  const asked = (name: string, code: string) => {
    const dir = join(root, `asked-${name}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "a.ts");
    writeFileSync(file, `import { query, type QueryCtx } from "./server";\ndeclare const n: number;\ntype Desk = { load: () => string; other?: () => string };\n${code}`);
    writeFileSync(join(dir, "server.ts"), "export type QueryCtx = { db: { get(id: string): Promise<string> } };\nexport declare const query: (f: { args: {}; handler: (ctx: QueryCtx) => unknown }) => unknown;\n");
    const program = ts.createProgram([file], { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, noEmit: true, types: [] });
    const a = new Analysis(program, new Set([file]), () => "a.ts");
    a.run();
    const seen: Record<string, string[] | undefined> = {};
    const visit = (n: ts.Node): void => {
      // (Marked by a comment: `/* one *\/ desk.load()`.)
      const mark = ts.isCallExpression(n) ? /^\/\* (\w+) \*\/$/.exec(n.getFullText().trimStart().split(" desk")[0]!.split(" ctx")[0]!)?.[1] : undefined;
      if (mark) seen[mark] ??= a.callers.records.calledAt((n as ts.CallExpression).expression)?.map((f) => f.getText()).sort();
      ts.forEachChild(n, visit);
    };
    visit(program.getSourceFile(file)!);
    return { seen, followed: a.followed };
  };
  it("what a helper may call is what each of its callers gives it, whichever is asked for first", () => {
    const code = (order: readonly number[]) => `${order.map((i) => ["const a = () => { const desk: Desk = { load: () => \"a\" }; /* a */ desk.load(); give(desk); };", "const b = () => { const desk: Desk = { load: () => \"b\" }; /* b */ desk.load(); give(desk); };"][i]).join("\n")}
function give(desk: Desk): void { /* both */ desk.load(); same(desk).load(); const back = same(desk); use(back); }
function same(desk: Desk): Desk { return desk; }
function use(desk: Desk): void { if (n) use(desk); /* through */ desk.load(); }
const c = () => { const desk = same({ load: () => "c" }); /* c */ desk.load(); };`;
    const both = ['() => "a"', '() => "b"'];
    for (const [i, order] of [[0, 1], [1, 0]].entries()) expect(asked(`two-${i}`, code(order)).seen).toEqual({ a: ['() => "a"'], b: ['() => "b"'], both, through: both, c: ['() => "c"'] });
  });
  it("what a query is given comes from no call of the app: beside what one gives, it is not known", () => {
    const code = (more: string) => `async function read(ctx: { db: { get(id: string): Promise<string> } }) { return await /* it */ ctx.db.get("a"); }
export const f = async () => await read({ db: { get: async () => "mine" } });
${more}`;
    expect(asked("own", code("")).seen).toEqual({ it: ['async () => "mine"'] });
    expect(asked("real", code("export const g = query({ args: {}, handler: async (ctx: QueryCtx) => await read(ctx) });")).seen).toEqual({ it: undefined });
  });
  it("a helper that names no member of what it is given is left out, unless a function there has it by `this`", () => {
    const code = (more: string, read = "") => `type Room = { desk?: Desk; note?: () => unknown };
function none(room: Room): void { if (n) copy(room); }
function copy(room: Room): void { const all = { ...room, at: n }; last(all); ${more} }
function last(room: Room & { at: number }): void { if (room.at) return; ${read} }
export const f = () => { const desk: Desk = { load: () => "mine" }; const room: Room = { desk }; none(room); /* it */ desk.load(); };`;
    const mine = { it: ['() => "mine"'] };
    expect(asked("left-out", code("")).seen).toEqual(mine);
    // (Each puts another `load` there.)
    expect(asked("named", code("", 'room.desk!.load = () => "other";')).seen).toEqual({ it: undefined });
    expect(asked("this", code('const late = { ...room, note() { this.desk!.load = () => "other"; } }; late.note();')).seen).toEqual({ it: undefined });
    expect(asked("whole", code("Object.values(room).forEach((x: any) => { x.load = () => 1; });")).seen).toEqual({ it: undefined });
  });
  it("two helpers that hand an object to each other: each is asked for once, and has what all give", () => {
    const code = (n: number) => `${Array.from({ length: n }, (_, i) => `function h${i}(desk: Desk, left: number): void { /* h${i} */ desk.load(); if (left) { ${Array.from({ length: n }, (_, j) => `h${j}(desk, left - 1); `).join("")}} }\nexport const f${i} = () => { const desk: Desk = { load: () => "${i}" }; h${i}(desk, 1); };\n`).join("")}`;
    const { seen, followed } = asked("circle", code(6));
    const all = Array.from({ length: 6 }, (_, i) => `() => "${i}"`);
    expect(seen).toEqual(Object.fromEntries(all.map((_, i) => [`h${i}`, all])));
    expect(followed).toBeLessThan(2_000);
  });
  it("an app that is too large to follow is said to be, once, at the line where it stopped", () => {
    const files = { "a.ts": `${HEAD}async function check(ctx: QueryCtx) { ${CHECK} }\n${fnOf("query", "q", "await check(ctx);")}` };
    const said = () => migrateFiles(files).findings.filter((f) => f.code === "follow-limit").map((f) => [f.severity, f.file, /1,000,000 for the app/.test(f.message)]);
    expect(said()).toEqual([]);
    const { run } = Analysis.prototype;
    vi.spyOn(Analysis.prototype, "run").mockImplementation(function (this: Analysis) {
      this.followed = WORK;
      run.call(this);
    });
    try {
      expect(said()).toEqual([["review", "a.ts", true]]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
