// Who may call a function (`ember migrate convex`, src/migrate/callers.ts and records.ts): one that only queries and
// mutations call becomes synchronous, however its calls are written; with an action among them, or a use that cannot be
// followed, the check keeps its `await`. Each app runs as it was written and converted (migrate-app.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { Analysis } from "../src/migrate/analyze.ts";
import { answered, app, HEAD, holes, REFUSED, root, type Call } from "./migrate-app.ts";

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
const own = (shape: string, text: string) => text.replace(/\bR\b/g, `R_${shape}`).replace(/\b([a-z]*)F\b/g, `$1F_${shape}`).replaceAll("FILE", `file_${shape}`);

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
  ];
  // (In a query its `await` is lost, whoever calls: #534's.)
  const IN_ACTIONS = [...RUNS, (x: string, c: string) => `await Promise.all([${x}].map((run: any) => run(${c})));`];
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
      const use = (c: string) => pick(c === "ctx" ? RUNS : IN_ACTIONS)(get(value), c, String(i));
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

  it("a class or a member with a decorator is anyone's", async () => {
    const pre = "const kept: any = {}; const take = (x: any, _: any): any => { kept.x = x; };";
    for (const [name, text] of Object.entries({ whole: "@take class Guard { async run(ctx: QueryCtx) { await check(ctx); } }", member: "class Guard { @take async run(ctx: QueryCtx) { await check(ctx); } }" })) {
      const { r } = await app(`callers-decorated-${name}`, `${HEAD}${pre}\nasync function check(ctx: QueryCtx) { ${CHECK} }\n${text}\n${fnOf("query", "q", "await new Guard().run(ctx); await check(ctx);")}`, {}, true);
      expect(r.outputs["b.ts"]).toContain("\nasync function check(");
    }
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
    expect(r.outputs["held.js"] ?? held).toContain("async user(ctx) { const who = await ");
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
});
