// What may come to a `ctx` with what a builder kept, case by case (trigger-writes.ts, `strayUse`; states.ts, `readsOf`; packaged.ts): the app does the same as
// in Convex, or the builder refuses. The combinations are in migrate-states-ways.test.ts. And what the flush and the triggers beside it become.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { app, HEAD, root } from "./migrate-app.ts";
import { ADD, BOXES, boxes, check, convertsHere, INDEX, input, K, lend, LOOSE, MAYBE, MIXED, PRE, reasons, TRIGGER, used, type Files } from "./migrate-states-app.ts";

const HINTS = `${boxes("hit, onAny, type HookOptions")}import { hitDeep, Meter, onDeep, type DeepOptions, type MeterOptions } from "loose";\n`;
const metered = (pre: string) => used(`meter.take(ctx, "a");`, pre);
/** Options of a package that takes a `ctx`: as they refuse, and as the item says to write them. */
const UNSAID: ReadonlyArray<readonly [name: string, refuses: string, converts: string]> = [
  ["a callback that gets data", `const of = (): { rate?: number; onOver?: MeterOptions["onOver"] } => ({ rate: 1 });\nconst meter = new Meter({}, of());`, "const meter = new Meter({}, { rate: 1, onOver: (name) => { void name; } });"],
  ["a record of `any`", "const of = (): Record<string, any> => ({ a: 1 });\nconst meter = new Meter({}, { meta: of() });", "const of = (): Record<string, number> => ({ a: 1 });\nconst meter = new Meter({}, { meta: of() });"],
  ["the package's own options", "const of = (): MeterOptions => ({ rate: 1 });\nconst meter = new Meter({}, of());", "const of = (): { rate: number } => ({ rate: 1 });\nconst meter = new Meter({}, of());"],
  ["a member of type `unknown`", "const of = (): { rate: number; meta: { by: unknown } } => ({ rate: 1, meta: { by: 1 } });\nconst meter = new Meter({}, of());", "const of = (): { rate: number; meta: { by: number } } => ({ rate: 1, meta: { by: 1 } });\nconst meter = new Meter({}, of());"],
];

/** `true`: it converts. */
const CASES: Record<string, Record<string, readonly [source: string, files?: Files, imports?: string, converts?: true | undefined]>> = {
  "a file that is not converted": {
    "a parameter of no type": [used(`note(ctx, "n");`), { "../shared/note.ts": `export const note = (ctx: any, by: string): void => { ctx.touched?.add(by); };\n` }, `import { note } from "../shared/note";\n`],
    "a parameter with a type": [used(`note(ctx, "n");`), { "../shared/note.ts": `export const note = (ctx: { touched?: Set<string> }, by: string): void => { ctx.touched?.add(by); };\n` }, `import { note } from "../shared/note";\n`],
    "through a converted one": [used(`tell(ctx);`), { "tell.ts": `import { note } from "../shared/note";\nexport const tell = (ctx: any): void => { note(ctx, "n"); };\n`, "../shared/note.ts": `export const note = (ctx: any, by: string): void => { ctx.touched?.add(by); };\n` }, `import { tell } from "./tell";\n`],
    "a definition in it": [used(""), { "../shared/more.ts": `import { lend } from "../convex/b";\nexport const more = lend({ args: {}, handler: async (ctx: any) => { ctx["tou" + "ched"].add("m"); return 1; } });\n`, "all.ts": `export { more } from "../shared/more";\n` }],
  },
  "a type the app wrote": {
    "an optional member": [used(`put(ctx, "x");`, "const put = (marks: Maybe, by: string): void => { marks.touched?.add(by); };")],
    "a pattern": [used(`put(ctx, "x");`, "const put = ({ touched }: Maybe, by: string): void => { touched?.add(by); };")],
    "inside an object": [used(`put({ ctx, by: "x" });`, "const put = (o: { ctx: Maybe; by: string }): void => { o.ctx.touched?.add(o.by); };")],
    "a copy": [used(`const c: Maybe = { ...ctx }; c.touched?.add("x");`)],
    "a condition": [used(`const c: Maybe = count ? {} : ctx; c.touched?.add("x");`)],
    "a list": [used(`const all: Maybe[] = [ctx]; all[0]!.touched?.add("x");`)],
    "what a generic function gives back": [used(`same<Maybe>(ctx).touched?.add("x");`, "const same = <T,>(x: T): T => x;")],
    "a helper of a trigger": [lend(input(), `${MAYBE}\nconst put = (marks: Maybe, by: string): void => { marks.touched?.add(by); };\ntriggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) put(ctx, change.newDoc!.body); });\n${INDEX}`)],
    "a helper of a trigger by another member": [lend(input(), `${MAYBE}\nconst put = (marks: Maybe, by: string): void => { marks.touched?.add(by); };\ntriggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); put(ctx, "x"); } });\n${INDEX}`)],
    "a required member": [used(`put(ctx, "x");`, "const put = (marks: { touched: Set<string> }, by: string): void => { marks.touched.add(by); };")],
    "an interface": [used(`put(ctx, "x");`, "interface Marks { readonly touched?: ReadonlySet<string>; db: unknown }\nconst put = (marks: Marks, by: string): void => { (marks.touched as Set<string> | undefined)?.add(by); };")],
    "an object that is none, beside one that is": [used(`put(ctx); put({ touched: new Set<string>() } as LoanCtx);`, "const put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "an object that is none, from a function": [used(`put(ctx); put(fake());`, "const fake = (): any => ({ touched: new Set<string>() });\nconst put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "an object that is none, in a name": [used(`put(ctx); const mine: any = { touched: new Set<string>() }; put(mine);`, "const put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "an object that is none, written to": [used(`put(ctx); const mine: any = {}; mine.touched = new Set<string>(); put(mine);`, "const put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "one of something else": [used(`tally({ touched: 2, by: "x" }); const mine = { touched: new Set(["m"]) }; mine.touched.add("x");`, "const tally = (o: { touched: number; by: string }): number => o.touched + 1;"), {}, "", true],
  },
  "a package": {
    "gives it back in an object": [used(`const c: LoanCtx = ctx; box(c).value.touched?.add("p");`), BOXES, boxes("box")],
    "keeps it in a class": [used(`const c: LoanCtx = ctx; new Box(c).get().touched?.add("p");`), BOXES, boxes("Box")],
    "gives it back in a list": [used(`const c: LoanCtx = ctx; for (const x of list(c)) x.touched?.add("p");`), BOXES, boxes("list")],
    "gives it back as an object": [used(`(hide(ctx) as LoanCtx).touched?.add("p");`), BOXES, boxes("hide")],
    "gives it back by a name": [used(`(hide(ctx) as any)[K]?.add("p");`), BOXES, boxes("hide")],
    "gives it to a function": [used(`run({ ctx, fn: (c: Maybe) => { c.touched?.add("p"); } });`), BOXES, boxes("run")],
    "gives back the app's functions": [used(`TOOLS.put(ctx, "p");`, "const put = (c: Maybe, by: string): void => { c.touched?.add(by); };\nconst TOOLS = wrap({ put });"), BOXES, boxes("wrap")],
    "gives back the app's functions, by a name": [used(`TOOLS.put(ctx, "p");`, "const put = (c: any, by: string): void => { c[K]?.add(by); };\nconst TOOLS = wrap({ put });"), BOXES, boxes("wrap")],
    "calls one it was given before": [used("emit(ctx);", "onEvent((c: any) => { c[K]?.add(\"p\"); });"), BOXES, boxes("emit, onEvent")],
    "calls one it was made with": [used(`limiter.limit(ctx, "x");`, `const limiter = new Limiter({}, { onLimit: (c: any) => { c[K]?.add("p"); } });`), BOXES, boxes("Limiter")],
    "calls one it was made with, in a constant": [used(`limiter.limit(ctx, "x");`, `const options = { rate: 1, onLimit: (c: any) => { c[K]?.add("p"); } } as { rate: number };\nconst limiter = new Limiter({}, options);`), BOXES, boxes("Limiter")],
    "calls one it was given by a method": [used(`limiter.limit(ctx, "x");`, `const limiter = new Limiter({});\nlimiter.on((c: any) => { c[K]?.add("p"); });`), BOXES, boxes("Limiter")],
    "is one of the app's classes": [used(`limiter.limit(ctx, "x");`, `class Mine extends Limiter { limit(c: any, by: string) { c[K]?.add(by); return super.limit(c, by); } }\nconst limiter: Limiter = new Mine({});`), BOXES, boxes("Limiter")],
    "is an object of the app": [used(`limiter.limit(ctx, "x");`, `const limiter = { limit: (c: any, by: string) => { c[K]?.add(by); return { ok: true }; } } as unknown as Limiter;`), BOXES, boxes("Limiter")],
    "is given a member with it": [used(`const c = { ...ctx, onLimit: (y: any) => { y[K]?.add("p"); } }; new Limiter({}, c).limit(c, "x");`), BOXES, boxes("Limiter")],
    "answers more than data": [used(`(limiter.self(ctx).held as any)[K]?.add("p");`, "const limiter = new Limiter({});"), BOXES, boxes("Limiter")],
    "tells its names": [used(`if (names(ctx).includes(K)) await ctx.db.insert("audit", { by: "there" });`), BOXES, boxes("names")],
    "tells whether it is there": [used(`if (has(ctx, K)) await ctx.db.insert("audit", { by: "there" });`), BOXES, boxes("has")],
    "that has no types": [used("take(ctx);"), { "../node_modules/plain/package.json": JSON.stringify({ name: "plain", version: "0.0.0", type: "module", main: "index.js" }), "../node_modules/plain/index.js": "export const take = () => {};\n" }, `import { take } from "plain";\n`],
    "only takes it": [used(`if (!limiter.limit(ctx, "x").ok) throw new Error("denied");`, "const limiter = new Limiter({}, { rate: 1 });"), BOXES, boxes("Limiter"), true],
  },
  "what holds it": {
    "a callback of a Promise": [used(`await Promise.resolve(ctx).then((c: any) => { c[K]?.add("x"); });`)],
    "the `this` of a call": [used(`put.call(ctx, "x");`, "function put(this: any, by: string): void { this[K]?.add(by); }")],
    "the `this` of a method": [used("o.put();".replace("o", "const o = { ctx, put(): void { (this as any).ctx[K]?.add(\"x\"); } }; o"))],
    "the `this` of a method of the copy": [used(`const c: any = { ...ctx, ...TOOLS }; c.put();`, `const TOOLS = { put(this: any): void { this[K]?.add("x"); } };`)],
    "names that hold one another": [used(`let a: any; let b: any; let c: any; let d: any; for (const i of [1, 2, 3, 4, 5]) { d?.[K]?.add("x" + i); d = c; c = b; b = a; a = ctx; }`)],
    "a name of the function around": [used(`let c: any; const set = (x: any): void => { c = x; }; set(ctx); c[K]?.add("x");`)],
    "one of several objects": [used(`const o = count ? { c: {} as any } : { c: ctx }; o.c[K]?.add("x");`)],
    "one of several, the other first": [used(`const o = { other: { a: 1 }, c: ctx }; const { other, ...rest } = o; (rest as any).c[K]?.add("x");`)],
    "what a function that calls itself gives back": [used(`last(ctx, 2)[K]?.add("x"); again(ctx, 1)[K]?.add("y");`, "const last = (c: any, i: number): any => (i ? again(c, i - 1) : c);\nconst again = (c: any, i: number): any => last(c, i);")],
    "a value of its own": [used(`ctx.valueOf()[K]?.add("x");`)],
    "a function without a name": [used(`const later = () => ctx; later()[K]?.add("x");`)],
    "a proxy": [used(`new Proxy(ctx, {})[K]?.add("x");`)],
    "a list's method": [used(`[1].reduce((c: any) => { c[K]?.add("x"); return c; }, ctx);`)],
    "a list made of it": [used(`for (const c of Array.from([ctx])) c[K]?.add("x");`)],
    "a pattern of a list": [used(`const [c] = [ctx]; c[K]?.add("x");`)],
    "an object that grows": [used(`let o: any = {}; for (const i of [1, 2, 3]) o = { o, c: ctx }; o.o.o.c[K]?.add("x");`)],
    "a setter": [used(`const o: any = { set c(x: any) { x[K]?.add("x"); } }; o.c = ctx;`)],
    "a trigger's helper in a file that is not converted": [lend(input(), `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); put(ctx); } });\n${INDEX}`), { "../shared/notes.ts": `const K: string = ["tou", "ched"].join("");\nexport const put = (c: any): void => { c[K]?.add("x"); };\n` }, `import { put } from "../shared/notes";\n`],
    "a getter": [used(`const o = { get c() { return ctx; } }; o.c[K]?.add("x");`)],
    "a default": [used(`put(undefined, ctx);`, "const put = (by: any, ctx: any, c = ctx): void => { c[K]?.add(\"x\"); };")],
    "an error": [used(`try { throw ctx; } catch (e: any) { e[K]?.add("x"); }`)],
    "a generator": [used(`for (const c of each(ctx)) c[K]?.add("x");`, "function* each(c: any) { yield c; }")],
    "a tag": [used("put`${ctx}`;", "const put = (_: any, c: any): void => { c[K]?.add(\"x\"); };")],
    "a class field": [used(`class Note { c = ctx; } new Note().c[K]?.add("x");`)],
  },
  "a function that is another by then": {
    "assigned": [used(`put(ctx);`, "let put = (_: any): void => {};\nput = (c: any): void => { c[K]?.add(\"x\"); };")],
    "one of two": [used(`(count ? skip : put)(ctx);`, "const skip = (_: any): void => {};\nconst put = (c: any): void => { c[K]?.add(\"x\"); };")],
    "one of two, in a name": [used(`const f = count ? skip : put; f(ctx);`, "const skip = (_: any): void => {};\nconst put = (c: any): void => { c[K]?.add(\"x\"); };")],
    "after a comma": [used("(0, put)(ctx);", "const put = (c: any): void => { c[K]?.add(\"x\"); };")],
    "in a list": [used("[put][0]!(ctx);", "const put = (c: any): void => { c[K]?.add(\"x\"); };")],
    "a module's": [used("notes.put(ctx);"), { "notes.ts": `const K: string = ["tou", "ched"].join("");\nexport const put = (c: any): void => { c[K]?.add("x"); };\n` }, `import * as notes from "./notes";\n`],
    "a module's, with a read": [used("notes.put(ctx);"), { "notes.ts": `import type { MutationCtx } from "./_generated/server";\nexport const put = (ctx: MutationCtx & { touched: Set<string> }): void => { ctx.touched.add("x"); };\n` }, `import * as notes from "./notes";\n`, true],
    "a class that extends another": [used("new Night().put(ctx);", "class Desk { put(c: any): void {} }\nclass Night extends Desk { put(c: any): void { c[K]?.add(\"x\"); super.put(c); } }")],
    "a class's field": [used("new Desk().put(ctx);", "class Desk { put = (c: any): void => { c[K]?.add(\"x\"); }; }")],
    "a member that was changed": [used(`TOOLS.put(ctx);`, "const TOOLS = { put: (_: any): void => {} };\nTOOLS.put = (c: any): void => { c[K]?.add(\"x\"); };")],
    "a method that was changed": [used(`desk.put(ctx);`, "class Desk { put(_: any): void {} }\nconst desk = new Desk();\ndesk.put = (c: any): void => { c[K]?.add(\"x\"); };")],
    "an object of the type of a class": [used(`desk.put(ctx);`, "class Desk { put(_: any): void {} }\nconst desk: Desk = { put: (c: any): void => { c[K]?.add(\"x\"); } };")],
    "a default that is not used": [used(`tell(ctx, TOOLS.get("put"));`, "const skip = (_: any): void => {};\nconst put = (c: any): void => { c[K]?.add(\"x\"); };\nconst TOOLS = new Map([[\"put\", put]]);\nconst tell = (c: any, f: any = skip): void => { f(c); };")],
    "a method of a class": [used(`new Desk().put(ctx, "x");`, "class Desk { put(ctx: LoanCtx, by: string): void { ctx.touched.add(by); } }"), {}, "", true],
  },
  "a copy with another in its place": {
    "written there": [used(`put({ ...ctx, touched: new Set(["mine"]) });`, "const put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "spread after it": [used(`put({ ...ctx, ...mine() });`, "const mine = (): any => ({ touched: new Set([\"mine\"]) });\nconst put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "assigned after it": [used(`put(Object.assign({}, ctx, mine()));`, "const mine = (): any => ({ touched: new Set([\"mine\"]) });\nconst put = (ctx: LoanCtx): void => { ctx.touched.add(\"x\"); };")],
    "with other members": [used(`put({ ...ctx, more: 1, ...{ other: 2 } });`, "const put = (ctx: LoanCtx & { more: number; other: number }): void => { ctx.touched.add(\"x\" + ctx.more + ctx.other); };"), {}, "", true],
  },
  "a function of the app that the package has": {
    ...Object.fromEntries(
      [
        ["a statement", "onEvent(EV);"],
        ["in a constant", "const stop = onEvent(EV);"],
        ["exported", "export const off = onEvent(EV);"],
        ["returned", "const on = () => { return onEvent(EV); };\non();"],
        ["in an argument", "const id = (x: any) => x;\nid(onEvent(EV));"],
        ["by a name", "const hooks = { fn: EV };\nconst stop = onEvent(hooks.fn);"],
        ["by a name of any type", "const fn: any = EV;\nconst stop = onEvent(fn);"],
        ["put on it", "(limiter as any).hooks.push(EV);\nconst emit2 = (c: any) => { limiter.limit(c, \"x\"); };"],
      ].map(([name, pre]) => [`given ${name}`, [used(/limiter/.test(pre!) ? "emit2(ctx);" : "emit(ctx);", pre!.replace("EV", `(c: any) => { c[K]?.add("p"); }`)), BOXES, boxes("emit, onEvent, limiter")] as const]),
    ),
    "on the `ctx` itself": [lend(input({ ctx: "triggers.wrapDB({ ...ctx, touched, put })" }), `${TRIGGER}\n${INDEX}\n${K}\nconst put = (c: any): void => { c[K]?.add("p"); };`, "callPut(ctx);"), BOXES, boxes("callPut")],
    "on the `ctx`, inside an object": [lend(input({ ctx: "triggers.wrapDB({ ...ctx, touched, put })" }), `${TRIGGER}\n${INDEX}\n${K}\nconst put = (c: any): void => { c[K]?.add("p"); };`, "const o = { ctx }; callIn(o);"), BOXES, boxes("callIn")],
    "on a copy, not known": [used("callPut({ ...ctx, put: pick() });", `const put = (c: any): void => { c[K]?.add("p"); };\nconst pick = (): any => put;`), BOXES, boxes("callPut")],
    "put on the `ctx`": [used("(ctx as any).put = put; callPut(ctx);", `const put = (c: any): void => { c[K]?.add("p"); };`), BOXES, boxes("callPut")],
    "in the options, afterwards": [used(`own.limit(ctx, "x");`, `const options: { rate: number } = { rate: 1 };\n(options as any).onLimit = (c: any): void => { c[K]?.add("p"); };\nconst own = new Limiter({}, options);`), BOXES, boxes("Limiter")],
    "none, and the `ctx` holds a `Set`": [used("callIn({ ctx });"), BOXES, boxes("callIn"), true],
  },
  "what a package may ask for": {
    "the key, by its name": [used(`mark(ctx, "x");`), BOXES, boxes("mark")],
    "any key": [used(`markAny(ctx, "x");`), BOXES, boxes("markAny")],
    "an object to put it in": [used(`const out: any = {}; fill(ctx, out); out.c[K]?.add("x");`), BOXES, boxes("fill")],
    "an object of the package": [used(`limiter.limit(ctx, "x");`, `const use = (l: any) => { l.on((c: any) => { c[K]?.add("p"); }); };\nuse(limiter);`), BOXES, boxes("limiter")],
    "a name, given to another package with a function": [used("meter.limit(ctx, name);", `const name = "x";\nconst meter = new Meter();\nonNamed(name, (c: any) => { c[K]?.add("p"); });`), BOXES, `${boxes("onNamed")}import { Meter } from "meters";\n`, true],
    "an object that holds one": [used(`deps.own.limit(ctx, "x");`, `const deps = { own: new Limiter({}) };\ndeps.own.on((c: any) => { c[K]?.add("p"); });`), BOXES, boxes("Limiter")],
  },
  "options with a callback, by a type of the package": Object.fromEntries(
    (
      [
        ["a `let`", "let options: HookOptions = OF;\nonHit(options);"],
        ["a `let` that gets them later", "let options: HookOptions;\noptions = OF;\nonHit(options);"],
        ["a `let` of any object", "let options: object = OF;\nonHit(options);"],
        ["a parameter", "const wire = (options: HookOptions): void => { onHit(options); };\nwire(OF);"],
        ["a member of a parameter", "const wire = (o: { options: HookOptions }): void => { onHit(o.options); };\nwire({ options: OF });"],
        ["what a function makes", "const make = (): HookOptions => OF;\nonHit(make());"],
        ["a list", "const wire = (all: HookOptions[]): void => { onHit(...(all as [HookOptions])); };\nwire([OF]);"],
        ["a `let` that has none", "let options: { name: string } = { name: \"a\" };\nonHit(options);", true],
        ["a parameter that has none", "const wire = (name: string): void => { onHit({ name }); };\nwire(\"a\");", true],
      ] as Array<[string, string, true?]>
    ).map(([name, pre, same]) => [name, [used(`hit(ctx, "x");`, pre.replace("OF", `{ onHit: (c) => { c[K]?.add("p"); } }`)), BOXES, boxes("hit, onHit, type HookOptions"), same] as const]),
  ),
  // What the language or another package gives back is still what the app gave it.
  "options with a callback, through a call": Object.fromEntries(
    (
      [
        ["a copy, in a constant", "const options = Object.assign({}, OF as HookOptions);\nonHit(options);"],
        ["a copy, in a `let`", "let options = Object.assign({}, OF as HookOptions);\nonHit(options);"],
        ["a copy of a parameter", "const wire = (o: HookOptions): void => { onHit(Object.assign({}, o)); };\nwire(OF);"],
        ["a copy that a `let` of any object gets later", "let options: object;\noptions = Object.assign({}, OF as HookOptions);\nonAny(options);"],
        ["frozen", "const o: HookOptions = OF;\nonHit(Object.freeze(o));"],
        ["frozen, of a parameter", "const wire = (o: HookOptions): void => { onHit(Object.freeze(o)); };\nwire(OF);"],
        ["a `Map` that is made with it", "const all = new Map<string, HookOptions>([[\"a\", OF]]);\nonHit(all.get(\"a\")!);"],
        ["a `Map` that gets it", "const all = new Map<string, HookOptions>();\nall.set(\"a\", OF);\nonHit(all.get(\"a\")!);"],
        ["the `Map` itself", "const all = new Map<string, HookOptions>();\nall.set(\"a\", OF);\nonAll(all);"],
        ["the values of a record", "const all: Record<string, HookOptions> = { a: OF };\nonHit(Object.values(all)[0]!);"],
        ["the values of a parameter", "const wire = (all: Record<string, HookOptions>): void => { onHit(Object.values(all)[0]!); };\nwire({ a: OF });"],
        ["found in a list", "const all: HookOptions[] = [OF];\nonHit(all.find((o) => !o.name)!);"],
        ["another package's, of both", "const o: HookOptions = OF;\nonHit(defaults(o, { name: \"a\" }));"],
        ["another package's, of a parameter", "const wire = (o: HookOptions): void => { onHit(withDefaults(o, { name: \"a\" })); };\nwire(OF);"],
        ["another package's, by a type of its own", "onHit(named(OF));"],
        ["an object of another package", "const held = new Holder<HookOptions>(OF);\nonHit(held.value);"],
        ["one with a member that a `ctx` has too", "let options: StoreOptions = OF;\nonStore(options);"],
        ["the same, in a parameter", "const wire = (o: StoreOptions): void => { onStore(o); };\nwire(OF);"],
        ["taken out of an object", "const { options } = { options: OF as HookOptions };\nonHit(options);"],
        ["taken out of a parameter", "const wire = ({ options }: { options: HookOptions }): void => { onHit(options); };\nwire({ options: OF });"],
        ["of another file", "onHit(options);", undefined, { "wiring.ts": "WIRED" }],
        ["of another file, frozen", "onHit(Object.freeze(options));", undefined, { "wiring.ts": "WIRED" }],
        ["of a file that is not converted", "onHit(options);", undefined, { "../shared/wiring.ts": "WIRED" }],
        ["a copy that has none", "onHit(Object.assign({}, { name: \"a\" }));", true],
        ["a parameter that has none, frozen", "const wire = (o: { name: string }): void => { onHit(Object.freeze(o)); };\nwire({ name: \"a\" });", true],
        ["a `Map` that has none", "const all = new Map<string, { name: string }>([[\"a\", { name: \"a\" }]]);\nonHit(all.get(\"a\")!);", true],
        ["another package's that has none", "onHit(defaults({ name: \"a\" }, { by: 1 }));", true],
      ] as Array<[string, string, true?, Files?]>
    ).map(([name, pre, same, more = {}]) => {
      const of = `{ onHit: (c) => { c[K]?.add("p"); } }`;
      const wired = `import type { HookOptions } from "boxes";\n${K}\nexport const options: HookOptions = ${of};\n`;
      const files = Object.fromEntries(Object.keys(more).map((f) => [f, wired]));
      const from = Object.keys(files).map((f) => `import { options } from "./${f}";\n`).join("").replace("./../", "../").replace('.ts"', '"');
      return [name, [used(`hit(ctx, "x");`, pre.replace("OF", of)), { ...BOXES, ...MIXED, ...files }, `${boxes("hit, onAll, onAny, onHit, onStore, type HookOptions, type StoreOptions")}import { defaults, Holder, named, withDefaults } from "mixed";\n${from}`, same] as const];
    }),
  ),
  "a callback of the package": Object.fromEntries(
    (
      [
        ["reads members of a document", "(doc: any) => doc._creationTime", true],
        ["makes a list of them", "(doc: any) => [doc.body, -doc._creationTime, `${doc.kind}`]", true],
        ["calls the language's methods", "(doc: any) => String(doc.body).toLowerCase().slice(0, 3)", true],
        ["chooses", "({ body, kind = \"a\" }: any) => (body === \"x\" ? null : Math.max(1, kind.length))", true],
        ["calls a function that does", "(doc: any) => bodyOf(doc)", true],
        ["is a function that does", "bodyOf", true],
        ["has a type", "(doc: { body: string }) => doc.body.length", true],
        ["ranks them by a constant", "(doc: any) => RANK[doc.kind] ?? 0", true],
        ["ranks them by a list", "(doc: any) => ORDER[doc._creationTime] ?? \"z\"", true],
        ["finds a function by a computed key", "(doc: any) => { (OWN as any)[\"p\" + \"ut\"](doc); return 1; }"],
        ["keeps it in each of a list outside", "(doc: any) => { lists.forEach((s) => { s.last = doc; }); return 1; }"],
        ["keeps it in a member of what is outside", "(doc: any) => { const s: any = store.inner; s.kept = doc; return 1; }"],
        ["keeps it in a member, by its text", "(doc: any) => { const s: any = store[\"inner\"]; s.kept = doc; return 1; }"],
        ["reads the key", "(doc: any) => { doc.touched?.add(\"p\"); return 1; }"],
        ["reads it deeper", "(doc: any) => { doc.a?.b?.touched?.add(\"p\"); return 1; }"],
        ["takes it out", "({ touched }: any) => { touched?.add(\"p\"); return 1; }"],
        ["reads a computed key", "(doc: any) => { doc[K]?.add(\"p\"); return 1; }"],
        ["lists its members", "(doc: any) => { for (const x of Object.values(doc)) (x as any)?.add?.(\"p\"); return 1; }"],
        ["asks for each", "(doc: any) => { for (const x in doc) doc[x]?.add?.(\"p\"); return 1; }"],
        ["reads `this`", "function (this: any, doc: any) { this?.a; return 1; }"],
        ["reads `arguments`", "function (doc: any) { arguments[0][K]?.add(\"p\"); return 1; }"],
        ["calls a function that reads it", "(doc: any) => { put(doc); return 1; }"],
        ["calls what is not known", "(doc: any) => { TOOLS.get(\"put\")!(doc); return 1; }"],
        ["keeps it outside", "(doc: any) => { last = doc; return 1; }"],
        ["keeps it in another name of what is outside", "(doc: any) => { const s: any = store; s.kept = doc; return 1; }"],
        ["keeps it in what is found outside", "(doc: any) => { const s: any = stores.get(\"a\"); s.kept = doc; return 1; }"],
        ["keeps it in a list", "(doc: any) => { all.push(doc); return 1; }"],
      ] as Array<[string, string, true?]>
    ).map(([name, fn, same]) => [
      name,
      [used(`tree.leak(ctx, { a: 1 } as any);`.replace("leak", same ? "insert" : "leak"), `const bodyOf = (doc: any) => doc.body?.length ?? 0;\nconst put = (c: any): void => { c[K]?.add("p"); };\nconst TOOLS = new Map([["put", put]]);\nlet last: any;\nconst all: any[] = [];\nconst store: any = { inner: {} };\nconst lists: any[] = [store];\nconst RANK: Record<string, number> = { a: 1, b: 2 };\nconst ORDER = [\"x\", \"y\"] as const;\nconst OWN = { put };\nconst stores = new Map([["a", store]]);\nconst tree = new Tree({}, { sortKey: ${fn} });`).replace("{ a: 1 } as any", same ? `{ body: "x", kind: "b", _creationTime: 1 }` : `"x"`), BOXES, boxes("Tree"), same],
    ]),
  ),
  "a function of the app in options whose type does not say": Object.fromEntries(
    (
      [
        ["a record of `any`", "const wire = (o: Record<string, any>): void => { onAny(o); };\nwire(OF);"],
        ["a record of `unknown`", "const wire = (o: Record<string, unknown>): void => { onAny(o); };\nwire(OF);"],
        ["a member of type `any`", "const wire = (o: { name?: string; onHit: any }): void => { onAny(o); };\nwire(OF);"],
        ["a member of type `unknown`", "const wire = (o: { onHit: unknown }): void => { onAny(o); };\nwire(OF);"],
        ["five levels down", "const wire = (o: DeepOptions): void => { onDeep(o); };\nwire({ a: { b: { c: { d: { e: OF } } } } });", "hitDeep"],
        ["all of them optional", "const wire = (o: Partial<HookOptions>): void => { onAny(o); };\nwire(OF);"],
        ["a callback that says it gets a text", "const wire = (o: { onHit: (by: string) => void }): void => { onAny(o); };\nwire(OF);"],
      ] as Array<[string, string, string?]>
    ).map(([name, pre, by = "hit"]) => [name, [used(`${by}(ctx, "x");`, pre.replace("OF", `{ onHit: (c: any) => { c[K]?.add("p"); } }`)), { ...BOXES, ...LOOSE }, HINTS]]),
  ),
  // (Nothing there takes the `ctx`, but the types say no more of it than of those above.)
  "options of plain data, by a type that does not say so": Object.fromEntries(UNSAID.map(([name, of]) => [name, [metered(of), { ...BOXES, ...LOOSE }, HINTS]])),
  "the same, by a type that says it, or in place": Object.fromEntries(
    [...UNSAID.map(([name, , of]) => [name, of] as const), ["options in a constant", "const o: MeterOptions = { rate: 1 };\nconst meter = new Meter({}, o);"] as const].map(([name, of]) => [name, [metered(of), { ...BOXES, ...LOOSE }, HINTS, true]]),
  ),
  "something made from it": {
    "a getter of it": [used("put(box.mine);".replace("box", "{ c: ctx, get mine() { return (this as any).c; } }"), `const put = (c: any): void => { c[K]?.add("x"); };`)],
    "a getter, in a constant": [used("const o = { c: ctx, get mine(): any { return this.c; } }; put(o.mine);", `const put = (c: any): void => { c[K]?.add("x"); };`)],
    "a setter": [used("const o = { c: ctx, set go(by: string) { put(this.c, by); } }; o.go = \"x\";", `const put = (c: any, by: string): void => { c[K]?.add(by); };`)],
    "a getter of a prototype": [used("const o: any = { __proto__: { get mine(): any { return (this as any).c; } }, c: ctx }; put(o.mine);", `const put = (c: any): void => { c[K]?.add("x"); };`)],
    "what a generator answers": [used("put(each(ctx).next().value);", `function* each(c: any): any { return c; }\nconst put = (c: any): void => { c[K]?.add("x"); };`)],
    "what a function that calls itself wraps": [used("put(wrap(ctx, 2).c.c);", `const wrap = (c: any, n: number): any => (n ? { c: wrap(c, n - 1) } : c);\nconst put = (c: any): void => { c[K]?.add("x"); };`)],
    "what a function that calls itself gives back": [used("put(same(ctx, 2));", "const same = (c: LoanCtx, n: number): LoanCtx => (n ? same(c, n - 1) : c);\nconst put = (c: LoanCtx): void => { c.touched.add(\"x\"); };"), {}, "", true],
    "a function that calls itself, and answers none": [used("walk(ctx, 2);", "const walk = (c: LoanCtx, n: number): number => { c.touched.add(\"w\" + n); return n ? walk(c, n - 1) + 1 : 0; };"), {}, "", true],
  },
  "a method of the `ctx`, beside a function that reads `this`": {
    "one the builder put there": [lend(input({ ctx: "triggers.wrapDB({ ...ctx, touched, now: () => 1 })" }), `${TRIGGER}\n${INDEX}\nfunction other(this: any) { return this?.a; }`, "ctx.now(); void other;"), {}, "", true],
    "one that takes the `ctx`": [lend(input({ ctx: "triggers.wrapDB({ ...ctx, touched, put })" }), `${TRIGGER}\n${INDEX}\nfunction other(this: any) { return this?.a; }\nconst put = (c: any, by: string): void => { c.db; void by; };`, "ctx.put(ctx, \"x\"); void other;"), {}, "", true],
    "one that reads `this`": [lend(input({ ctx: "triggers.wrapDB({ ...ctx, touched, put })" }), `${TRIGGER}\n${INDEX}\n${K}\nfunction put(this: any) { this[K].add("x"); }`, "ctx.put();")],
  },
};
describe.each(Object.entries(CASES))("%s", (_, cases) => {
  it.each(Object.entries(cases))("%s", async (name, [source, files, imports, same]) => void expect(await convertsHere(source, files, imports), name).toBe(same ?? false), 60_000);
});

describe("options that may have a function of the app, by their type", () => {
  it.each(UNSAID)("%s: the item says what converts it", async (name, refuses) => {
    const a = await app(`held-unsaid-${name.replace(/\W+/g, "-")}`, `${HEAD}${HINTS}${PRE}${metered(refuses)}`, { ...BOXES, ...LOOSE }, true);
    expect(reasons(a)).toContain('`meter.take(ctx, "a")` (b.ts:');
    expect(reasons(a)).toContain("write what the app gives that package in place, or give it a type of plain data (no `any`, no `unknown`, no callback)");
  }, 60_000);
});

/** A builder over it. */
const over = (mod: string, handler = `async (ctx: any) => { return 1; }`) =>
  `${TRIGGER}\n${INDEX}\n${K}\nexport const lend = customMutation(mutation, ${input()});\nexport const over = customMutation(lend, ${mod});\nexport const lendFn = over({ args: { id: v.id("docs") }, handler: ${handler} } as any);\n`;
describe("a builder over it, or a definition", () => {
  it.each(
    Object.entries({
      "puts it in a member": over("customCtx((ctx: any) => ({ self: ctx }))", `async (ctx: any) => { ctx.self[K]?.add("o"); return 1; }`),
      "puts it in a member, with an input": over("{ args: {}, input: async (ctx: any) => ({ ctx: { ...ctx, self: ctx }, args: {} }) }", `async (ctx: any) => { ctx.self[K]?.add("o"); return 1; }`),
      "puts another in its place": over("customCtx((ctx: any) => mine())", `async (ctx: any) => { ctx.touched.add("o"); return 1; }`).replace("export const over", `const mine = (): any => ({ ...Object.fromEntries([[K, new Set(["mine"])]]) });\nexport const over`),
      "asks in its `onSuccess`": over(`{ args: {}, input: async (ctx: any) => ({ ctx: {}, args: {}, onSuccess: ({ ctx }: any) => { ctx?.[K]?.add("o"); } }) }`),
      "asks in its own function": over(`{ args: {}, input: async (ctx: any) => { ctx[K]?.add("o"); return { ctx: {}, args: {} }; } }`),
      "has another handler spread after it": `${lend(input())}const other: any = { handler: async (ctx: any) => { ctx[${`["tou", "ched"].join("")`}]?.add("o"); return 1; } };\nexport const more = lend({ args: {}, handler: async () => 1, ...other });\n`,
      "has a handler that was changed": `${lend(input())}let run = async (_: any): Promise<number> => 1;\nrun = async (ctx: any) => { ctx[${`["tou", "ched"].join("")`}]?.add("o"); return 1; };\nexport const more = lend({ args: {}, handler: run });\n`,
    }),
  )("%s", async (_, source) => void expect(await convertsHere(source)).toBe(false), 60_000);
  it("adds members of its own", async () => void expect(await convertsHere(over(`customCtx((ctx: any) => ({ more: 1 }))`, `async (ctx: any) => { ctx.touched.add("o" + ctx.more); return 1; }`))).toBe(true), 60_000);
});

describe("the parameters of a flush", () => {
  const CHECKED = `async () => { await state(ctx, touched); if (touched.size > 9) throw new Error("many"); }`;
  it.each([
    ["a function called `state`", input({ hook: "async () => { await state(ctx, touched); }" }), INDEX.replace("reindex", "state"), "flush: (ctx, state2) => state(ctx, state2)"],
    ["a function called `state`, with a check", input({ hook: CHECKED }), INDEX.replace("reindex", "state"), /\(ctx, state2\) => \{\s+state\(ctx, state2\);\s+if \(state2\.size > 9\)/],
    ["a function called `ctx`", input({ hook: "async () => { await write(ctx, touched); }" }).replace(/\bctx\b/g, "c").replace("{ ctx: ", "{ ctx: ").replace("{ c: ", "{ ctx: ").replace("write(", "ctx("), INDEX.replace("reindex", "ctx").replace("(ctx: ", "(c: ").replace("await ctx.db", "await c.db"), "flush: (ctx2, state) => ctx(ctx2, state)"],
    ["a check that asks a function called `state`", input({ hook: `async () => { await reindex(ctx, touched); if (state(touched)) throw new Error("many"); }` }), `${INDEX}\nconst state = (all: Set<string>) => all.size > 9;`, "if (state(state2)) throw"],
  ])("%s", async (name, custom, pre, has) => void (await check(`flush-${name.replace(/\W+/g, "-")}`, { source: lend(custom, `${TRIGGER}\n${pre}`), has: [has] })), 60_000);
  it("a record called `state`", async () => {
    const record = `const state = { words: { create: () => new Set<string>(), flush: async (ctx: MutationCtx, run: Set<string>) => { for (const by of run) await ctx.db.insert("audit", { by }); } } } as const;
const KEYS = Object.keys(state) as (keyof typeof state)[];
triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ctx.words.add(change.newDoc!.body); });
const start = () => Object.fromEntries(KEYS.map((k) => [k, state[k].create()])) as any;`;
    await check("flush-record", { source: lend("{ args: {}, input: async (ctx) => { const running: any = triggers.wrapDB({ ...ctx, ...start() }); return { ctx: running, args: {}, onSuccess: async () => { for (const k of KEYS) await state[k].flush(running, running[k]); } }; } }", record), has: ["flush: (ctx, state2) => state.words.flush(ctx, state2)"] });
  }, 60_000);
});

let n = 0;
describe("`innerDb`, beside a trigger that may write to any table", () => {
  const SIBLING = `triggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && !change.newDoc.by.startsWith("s")) await ctx.innerDb.insert("audit", { by: "s" + change.newDoc.by }); });`;
  const nested = (made: string, use: string) => `${PRE}triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) ${use} });\n${SIBLING}\nexport const lend = customMutation(mutation, { args: {}, input: async (ctx) => { ${made} } });\nexport const lendFn = ${ADD("lend")};\n`;
  it.each([
    ["a function the builder kept", nested(`const running: any = triggers.wrapDB({ ...ctx, put: async (by: string) => { await running.db.insert("audit", { by }); } }); return { ctx: running, args: {} };`, "await ctx.put(change.newDoc!.body);")],
    ["the `ctx` the builder kept in an object", nested("const box: any = {}; const running: any = triggers.wrapDB({ ...ctx, box }); box.ctx = running; return { ctx: running, args: {} };", `await ctx.box.ctx.db.insert("audit", { by: change.newDoc!.body });`)],
  ])("%s: the sibling is not `nested: false`", async (_, source) => {
    const a = await app(`sibling-${++n}`, `${HEAD}${source}`, {}, true);
    const text = readFileSync(join(root, `sibling-${n}`, "ember", "b.ts"), "utf8");
    // (In Convex that write runs the sibling, and its own does not.)
    expect(text).not.toContain("nested: false");
    expect(a.r.findings.filter((f) => f.severity === "manual" && f.code === "trigger" && /audit/.test(f.message))).toHaveLength(1);
  }, 60_000);
  it("data that the builder kept: it is", async () => {
    await app(`sibling-${++n}`, `${HEAD}${PRE}${lend(input(), `${TRIGGER}\n${SIBLING}\n${INDEX}`)}`, {}, true);
    expect(readFileSync(join(root, `sibling-${n}`, "ember", "b.ts"), "utf8")).toContain("nested: false");
  }, 60_000);
});
