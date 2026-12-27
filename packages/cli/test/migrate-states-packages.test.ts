// What an app gives to a package that gets a `ctx` with what a builder kept (packaged.ts): it converts when all of it is seen whole, as it is written:
// no type says enough, and the item of the rest says how to write it. Shapes that no type tells, run in both, are in migrate-states-unseen.test.ts.
import { describe, expect, it } from "vitest";
import { app, HEAD } from "./migrate-app.ts";
import { BOXES, boxes, convertsHere, K, LOOSE, MIXED, PRE, reasons, used, type Files } from "./migrate-states-app.ts";

const HINTS = `${boxes("hit, onAny, type HookOptions")}import { hitDeep, Meter, onDeep, type DeepOptions, type MeterOptions } from "loose";\n`;
const metered = (pre: string) => used(`meter.take(ctx, "a");`, pre);
/** Options of a package that takes a `ctx`: by a type, that says too little or that says it is plain data, and as the item says to write them. */
const UNSAID: ReadonlyArray<readonly [name: string, byType: string, plain: string, inPlace: string]> = [
  ["a callback that gets data", `const of = (): { rate?: number; onOver?: MeterOptions["onOver"] } => ({ rate: 1 });\nconst meter = new Meter({}, of());`, "const of = (): { rate: number } => ({ rate: 1 });\nconst meter = new Meter({}, of());", "const meter = new Meter({}, { rate: 1, onOver: (name) => { void name; } });"],
  ["a record of `any`", "const of = (): Record<string, any> => ({ a: 1 });\nconst meter = new Meter({}, { meta: of() });", "const of = (): Record<string, number> => ({ a: 1 });\nconst meter = new Meter({}, { meta: of() });", "const meta: Record<string, any> = { a: 1 };\nconst meter = new Meter({}, { meta });"],
  ["the package's own options", "const of = (): MeterOptions => ({ rate: 1 });\nconst meter = new Meter({}, of());", "const o: { rate: number } = Object.freeze({ rate: 1 });\nconst meter = new Meter({}, o);", "const o: MeterOptions = { rate: 1 };\nconst meter = new Meter({}, o);"],
  ["a member of type `unknown`", "const of = (): { rate: number; meta: { by: unknown } } => ({ rate: 1, meta: { by: 1 } });\nconst meter = new Meter({}, of());", "const of = (): { rate: number; meta: { by: number } } => ({ rate: 1, meta: { by: 1 } });\nconst meter = new Meter({}, of());", "const meter = new Meter({}, { rate: 1, meta: { by: 1 } });"],
];
/** What the app gives a package, seen whole: a primitive, or the literal that makes it, in a constant that nothing else touches. */
const SAFE: ReadonlyArray<readonly [name: string, pre: string, files?: Files, imports?: string]> = [
  ["a constant whose members are read too", "const LIMITS = { rate: 1, by: { day: 2 } };\nconst meter = new Meter({}, LIMITS);\nexport const perDay = LIMITS.by.day * LIMITS.rate;"],
  ["a constant in another", "const META = { a: 1 };\nconst LIMITS: MeterOptions = { rate: 1, meta: META };\nconst meter = new Meter({}, LIMITS);"],
  ["a constant that two calls get", "const LIMITS = { rate: 1 };\nconst meter = new Meter({}, LIMITS);\nexport const other = new Meter({}, { ...LIMITS });"],
  ["one of two literals, by a name that is assigned", `let day = "a";\nday = "b";\nconst meter = new Meter({}, day === "b" ? { rate: 1 } : { meta: { day } });`],
  ["a function that cannot tell a `ctx`", `const over = (name: string): void => { void name; };\nconst meter = new Meter({}, { onOver: over });\nover("a");`],
  ["of another file", "", { "meters.ts": `import { Meter } from "loose";\nconst LIMITS = { rate: 1 };\nexport const meter = new Meter({}, LIMITS);\n` }, `import { meter } from "./meters";\n`],
  ["and what the package answers goes on", `const meter = new Meter({}, { rate: 1 });\nexport const take = async (ctx: MutationCtx, name: string) => { const got = meter.take(ctx, name, { key: name + 1 }); if (!got.ok) throw new Error("denied"); return got; };`],
];

/** `boxes`, with functions that give back an object by a type of their own, at once or later. */
const BACK: Files = {
  ...BOXES,
  "../node_modules/boxes/index.js": `${BOXES["../node_modules/boxes/index.js"]}let named;
export const onItem = (o) => { named = o; hits.push(o); };
export const lastNamed = () => named;
export const keepNamed = (o) => { hits.push(o); return o; };
export const made = (fn) => fn();
export const placed = (o) => ({ at: 1 });
let id = 0;
const stamp = (o) => Object.assign(o, { id: ++id });
const items = [];
export const add = (o) => { items.push(stamp(o)); hits.push(o); };
export const last = () => items.at(-1);
export const find = (n) => items.find((o) => !n || o.id);
export const dict = last;
export const use = (o) => { o.name ??= "b"; o.size ??= 1; items.push(o); hits.push(o); };
export const settings = last;
const own = { name: "own" };
hits.push(own);
export const defaults = () => own;
class Registry { add(o) { add(o); } last() { return last(); } async load() { return last(); } }
export const registry = () => new Registry();
export const slow = { promised: async (c) => named, later: async (c) => named, loading: async (c) => named, frozen: async (c) => named, record: async (c) => ({ a: named }), map: async (c) => new Map([["a", named]]), set: async (c) => new Set([named]) };
export const onText = (o) => { hits.push(o); };
`,
  "../node_modules/boxes/index.d.ts": `${BOXES["../node_modules/boxes/index.d.ts"]}export interface Named { name: string }
export declare function onItem(o: Named): void;
export declare function lastNamed(): Named;
export declare function keepNamed(o: Named): Named;
export declare function made<T>(fn: () => T): T;
export declare function placed(o: Named): { at: number };
export interface Stamped { id: number; name: string }
export declare function add(o: Named): void;
export declare function last(): Stamped;
export declare function find(): Named;
export declare function find(id: number): Stamped;
export declare function dict(): Record<string, string>;
export declare function use(o: { name?: string; size?: number }): void;
export declare function settings(): { name: string; size: number };
export declare function defaults(): { name: string };
declare class Registry { add(o: Named): void; last(): Stamped; load(): Promise<Stamped>; }
export declare function registry(): Registry;
export interface Loading<T> { then<A>(done: (value: T) => A): Loading<A>; }
export declare const slow: {
  promised(c: AnyCtx): Promise<Named>; later(c: AnyCtx): PromiseLike<Named>; loading(c: AnyCtx): Loading<Named>; frozen(c: AnyCtx): Promise<Readonly<Named>>;
  record(c: AnyCtx): Promise<Record<string, Named>>; map(c: AnyCtx): Promise<Map<string, Named>>; set(c: AnyCtx): Promise<Set<Named>>;
};
export declare function onText(o: string): void;
`,
};

/** `true`: it converts. */
const CASES: Record<string, Record<string, readonly [source: string, files?: Files, imports?: string, converts?: true | undefined]>> = {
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
        ["a `let` that has none", "let options: { name: string } = { name: \"a\" };\nonHit(options);"],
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
        ["a copy that has none", "onHit(Object.assign({}, { name: \"a\" }));"],
        ["a parameter that has none, frozen", "const wire = (o: { name: string }): void => { onHit(Object.freeze(o)); };\nwire({ name: \"a\" });"],
        ["a `Map` that has none", "const all = new Map<string, { name: string }>([[\"a\", { name: \"a\" }]]);\nonHit(all.get(\"a\")!);"],
        ["another package's that has none", "onHit(defaults({ name: \"a\" }, { by: 1 }));"],
      ] as Array<[string, string, true?, Files?]>
    ).map(([name, pre, same, more = {}]) => {
      const of = `{ onHit: (c) => { c[K]?.add("p"); } }`;
      const wired = `import type { HookOptions } from "boxes";\n${K}\nexport const options: HookOptions = ${of};\n`;
      const files = Object.fromEntries(Object.keys(more).map((f) => [f, wired]));
      const from = Object.keys(files).map((f) => `import { options } from "./${f}";\n`).join("").replace("./../", "../").replace('.ts"', '"');
      return [name, [used(`hit(ctx, "x");`, pre.replace("OF", of)), { ...BOXES, ...MIXED, ...files }, `${boxes("hit, onAll, onAny, onHit, onStore, type HookOptions, type StoreOptions")}import { defaults, Holder, named, withDefaults } from "mixed";\n${from}`, same] as const];
    }),
  ),
  // What a package answers may be what the app gave it: a function that is put on the one is on the other.
  "an object that a package gives back": Object.fromEntries(
    (
      [
        ["under another name", "const opts = wrap(o);\nput(opts);\nonHit(o);"],
        ["by `Object.assign`", "const opts = wrap(o);\nObject.assign(opts, HOOK);\nonHit(o);"],
        ["to a function of the app", "put(wrap(o));\nonHit(o);"],
        ["in an object, to a function of the app", "put(box(o).value);\nonHit(o);"],
        ["by a function that returns it", "const again = () => wrap(o);\nput(again());\nonHit(o);"],
        ["in a list", "[wrap(o)].forEach(put);\nonHit(o);"],
        ["in a literal that it is given", "put(wrap({ inner: o }).inner);\nonHit(o);"],
        ["in a list that it is given", "put(wrap([o])[0]!);\nonHit(o);"],
        ["spread from a list", "put(wrap([...[o]])[0]!);\nonHit(o);"],
        ["one of two", "put(wrap(K ? o : { name: \"b\" }));\nonHit(o);"],
        ["from another call", "put(wrap(box(o).value));\nonHit(o);"],
        ["two literals down", "put(wrap({ a: [{ inner: o }] }).a[0]!.inner);\nonHit(o);"],
        ["by a callback that has it", "put(made(() => o));\nonHit(o);"],
        ["by a callback that has it in a literal", "put(made(() => ({ inner: o })).inner);\nonHit(o);"],
        ["by one it made with it", "const held = new Box(o);\nput(held.get());\nonHit(o);"],
        ["later, by another call", "onItem(o);\nput(lastNamed());\nonHit(o);"],
        ["that was made in place", "put(keepNamed({ name: \"a\" }));"],
        ["that was made in place, later", "onItem({ name: \"a\" });\nput(lastNamed());"],
        ["and nothing is put on it", "const { name } = wrap(o);\nonHit(o);\nexport const said = name + wrap(o).name;", true],
        // (By a type of its own, that what it was given has not.)
        ["with more on it", "add(o);\nObject.assign(last(), HOOK);"],
        ["with its defaults", "use(o);\nObject.assign(settings(), HOOK);"],
        ["by one of two signatures", "add(o);\nObject.assign(find(1), HOOK);"],
        ["by an object of its own", "const reg = registry();\nreg.add(o);\nObject.assign(reg.last(), HOOK);"],
        ["as a record", "interface Cfg { name: string }\nconst cfg: Cfg = { name: \"a\" };\nadd(cfg);\nObject.assign(dict(), HOOK);"],
        ["that is the package's own", "Object.assign(defaults(), HOOK);"],
        ["after an `await`", "const reg = registry();\nreg.add(o);\nexport const later = async () => { Object.assign(await reg.load(), HOOK); };"],
        ["and is no such object", "const at = placed({ name: \"a\" });\nput(at);"],
        ["and is no such object, and is read", "const { at } = placed({ name: \"a\" });\nexport const said = at + placed({ name: \"b\" }).at;", true],
        // (What a call that gets the `ctx` answers has the type of what the app gave, in a type of the language or of the package.)
        ...(
          [
            ["promised", "await slow.promised(ctx)"],
            ["promised by less than a `Promise`", "await slow.later(ctx)"],
            ["promised by the package's own promise", "await slow.loading(ctx)"],
            ["in a record", "(await slow.record(ctx)).a!"],
            ["read-only", "await slow.frozen(ctx)"],
            ["in a `Map`", "(await slow.map(ctx)).get(\"a\")!"],
            ["in a `Set`", "[...(await slow.set(ctx))][0]!"],
          ] as const
        ).map(([name, got]) => [`by a call with the \`ctx\`: ${name}`, `onItem(o);\nexport const late = async (ctx: MutationCtx) => { put(${got}); };`] as [string, string]),
        ["by a call with the `ctx`, that has another type", "export const take = async (ctx: MutationCtx) => { const got = limiter.limit(ctx, \"a\"); return got; };", true],
      ] as Array<[string, string, true?]>
    ).map(([name, pre, same]) => [
      name,
      [
        used(`hit(ctx, "x");`, `const HOOK = { onHit: (c: any) => { c[K]?.add("p"); } };\nconst put = (x: { onHit?: (c: any) => void }): void => { x.onHit = HOOK.onHit; };\nconst o = { name: "a" };\n${pre}`),
        BACK,
        boxes("add, box, Box, defaults, dict, find, hit, keepNamed, last, lastNamed, limiter, made, onHit, onItem, placed, registry, settings, slow, use, wrap"),
        same,
      ],
    ]),
  ),
  // (An object with a function on it, whose type is a text's too.)
  "a text by its type": Object.fromEntries(
    (
      [
        ["with a callback on it", `Object.assign("lend", { onHit: (c: any) => { c[K]?.add("p"); } })`],
        ["with one deeper", `Object.assign("lend", { by: { onHit: (c: any) => { c[K]?.add("p"); } } })`],
        ["with anything on it", `Object.assign("lend", { onHit: ((c: any) => { c[K]?.add("p"); }) as any })`],
        ["with an object on it that has one, by a type without it", `Object.assign("lend", NAMED)`],
        ["with a brand", `"lend" as string & { __tag: "a" }`, true],
        ["with a brand by a symbol", `"lend" as string & { readonly [TAG]: { a: true } }`, true],
        ["an id", `"lend" as Id<"docs">`, true],
      ] as Array<[string, string, true?]>
    ).map(([name, of, same]) => [name, [used(`hit(ctx, "x");`, `declare const TAG: unique symbol;\nconst HOOKED = { by: "a", onHit: (c: any) => { c[K]?.add("p"); } };\nconst NAMED: { by: string } = HOOKED;\nonText(${of});`), BACK, `${boxes("hit, onText")}import type { Id } from "./_generated/dataModel";\n`, same]]),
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
        ["ranks them by a constant with no type", "(doc: any) => PLACE[doc.kind as \"a\"] ?? 0", true],
        ["ranks them by a list", "(doc: any) => ORDER[doc._creationTime] ?? \"z\"", true],
        ["finds a function by a computed key", "(doc: any) => { (OWN as any)[\"p\" + \"ut\"](doc); return 1; }"],
        ["keeps it in each of a list outside", "(doc: any) => { lists.forEach((s) => { s.last = doc; }); return 1; }"],
        ["gives each of a list outside to what may be a function", "(_: any) => { made.forEach(later); return 1; }"],
        ["gives each of a list outside to a member that may be one", "(_: any) => { made.forEach(OWN2.put); return 1; }"],
        ["gives each of a list outside to what it was given", "(doc: any) => { lists.forEach(doc.each); return 1; }"],
        ["keeps it in a member of what is outside", "(doc: any) => { const s: any = store.inner; s.kept = doc; return 1; }"],
        ["keeps it in a member, by its text", "(doc: any) => { const s: any = store[\"inner\"]; s.kept = doc; return 1; }"],
        ["keeps it in what a constant got later", "(doc: any) => { const s: any = LATER[doc.kind ?? \"a\"]; s.kept = doc; return 1; }"],
        ["keeps it in what a constant was assigned", "(doc: any) => { const s: any = GIVEN[doc.kind ?? \"a\"]; s.kept = doc; return 1; }"],
        ["keeps it in what a constant has by a cast", "(doc: any) => { const s: any = CAST[doc.kind ?? \"a\"]; s.kept = doc; return 1; }"],
        ["keeps it in a member of what a constant with no type has", "(doc: any) => { const s: any = STORED[doc.kind ?? \"a\"]; s.kept = doc; return 1; }"],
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
      [used(`tree.leak(ctx, { a: 1 } as any);`.replace("leak", same ? "insert" : "leak"), `const bodyOf = (doc: any) => doc.body?.length ?? 0;\nconst put = (c: any): void => { c[K]?.add("p"); };\nconst TOOLS = new Map([["put", put]]);\nlet last: any;\nconst all: any[] = [];\nconst store: any = { inner: {} };\nconst lists: any[] = [store];\nconst made: any[] = [];\nlet later: any = put;\nconst OWN = { put };\nconst OWN2: any = OWN;\nconst RANK: Record<string, number> = { a: 1, b: 2 };\nconst PLACE = { a: 1, b: 2 };\nconst STORED = { a: store };\nconst ORDER = ["x", "y"] as const;\nconst LATER: Record<string, number> = { a: 1 };\nLATER.a = store;\nconst GIVEN: Record<string, number> = { a: 1 };\nObject.assign(GIVEN, { a: store });\nconst CAST: Record<string, number> = { a: store as unknown as number };\nconst stores = new Map([["a", store]]);\nconst tree = new Tree({}, { sortKey: ${fn} });`).replace("{ a: 1 } as any", same ? `{ body: "x", kind: "b", _creationTime: 1 }` : `"x"`), BOXES, boxes("Tree"), same],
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
  // (Nothing there takes the `ctx`. A type is a lower bound: it does not say so, whatever it is.)
  "options of plain data, by a type": Object.fromEntries(UNSAID.flatMap(([name, byType, plain]) => [[name, byType] as const, [`${name}, by a type of plain data`, plain] as const]).map(([name, of]) => [name, [metered(of), { ...BOXES, ...LOOSE }, HINTS]])),
  "the same, in place": Object.fromEntries(UNSAID.map(([name, , , of]) => [name, [metered(of), { ...BOXES, ...LOOSE }, HINTS, true]])),
  "options that are seen whole": Object.fromEntries(SAFE.map(([name, of, files = {}, from = ""]) => [name, [metered(of), { ...BOXES, ...LOOSE, ...files }, from ? HINTS.replace("Meter, ", "") + from : HINTS, true]])),
};
describe.each(Object.entries(CASES))("%s", (_, cases) => {
  it.each(Object.entries(cases))("%s", async (name, [source, files, imports, same]) => void expect(await convertsHere(source, files, imports), name).toBe(same ?? false), 60_000);
});

describe("options that may have a function of the app, by their type", () => {
  it.each(UNSAID)("%s: the item says what converts it", async (name, refuses) => {
    const a = await app(`held-unsaid-${name.replace(/\W+/g, "-")}`, `${HEAD}${HINTS}${PRE}${metered(refuses)}`, { ...BOXES, ...LOOSE }, true);
    expect(reasons(a)).toContain('`meter.take(ctx, "a")` (b.ts:');
    expect(reasons(a)).toContain("write each thing that the app gives that package in place, or in a constant that nothing else uses: a text or a number, or a literal of them. No type is enough");
    expect(reasons(a)).toContain("write the options in the call, or read the members of the answer (`const { ok } = …`)");
  }, 60_000);
});
