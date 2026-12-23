// `ember migrate convex` (#238, #534): what code does beside what it gives (src/migrate/touches.ts), in every form that the
// language has for it. Two calls that are side by side go on by turns in Convex, and one after the other once they are
// synchronous: what one changes and the other reads makes that show. The reader knows the forms that have no effect, and
// takes the rest for one, so the first table is what must never convert in silence, and the second what must convert with
// nothing to say. Both only look at the conversion; what changes an answer runs in test/migrate-started.test.ts.
import { describe, expect, it } from "vitest";
import { type Files, migrateFiles } from "./migrate-oracle.ts";

const HEAD = 'import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";\n';
const WAIT = "await ctx.auth.getUserIdentity();";
const BOX = "interface Box { n: number; k?: string; inner?: Box }\nconst box: Box = { n: 0 };\n";
const LOG = "const LOG = { n: 0 };\n";
const SEQ = "class Seq { n = 0; get next() { return ++this.n; } }\nconst seq = new Seq();\n";
const ROWS = '(await ctx.db.query("audit").collect()).length';

interface Effect {
  /** Beside the functions, in the module. */
  pre: string;
  act: string;
  look: string;
  more?: Files;
}
const box = (act: string, pre = ""): Effect => ({ pre: `${BOX}${pre}`, act, look: "box.n" });
const log = (act: string, pre: string): Effect => ({ pre: `${LOG}${pre}`, act, look: "LOG.n" });
const PUT: Files = {
  "node_modules/acme-put/package.json": '{ "name": "acme-put", "version": "1.0.0", "types": "index.d.ts" }',
  "node_modules/acme-put/index.d.ts": "export declare function put(x: object): void;\nexport declare function patch(x: object, f: () => void): void;\n",
};
const EFFECTS: Record<string, Effect> = {
  // An accessor.
  "a getter": { pre: SEQ, act: "void seq.next;", look: "seq.n" },
  "a getter, by a pattern": { pre: SEQ, act: "const { next } = seq; void next;", look: "seq.n" },
  "a getter, by a pattern of a parameter": { pre: `${SEQ}const nextOf = ({ next }: Seq) => next;\n`, act: "nextOf(seq);", look: "seq.n" },
  "a getter, by a pattern in a pattern": { pre: `${SEQ}const all = { seq };\n`, act: "const { seq: { next } } = all; void next;", look: "seq.n" },
  "a getter, by its name in quotes": { pre: SEQ, act: 'void seq["next"];', look: "seq.n" },
  "a getter, by a name that is worked out": { pre: `${SEQ}const KEYS = ["next"] as const;\n`, act: "for (const k of KEYS) void seq[k];", look: "seq.n" },
  "a getter behind an interface": { pre: `${SEQ}interface Counter { readonly next: number }\nconst counter: Counter = seq;\n`, act: "void counter.next;", look: "seq.n" },
  "a getter of a value without a type": { pre: SEQ, act: "void (seq as any).next;", look: "seq.n" },
  "a private getter": { pre: "class Own { n = 0; get #next() { return ++this.n; } step() { return this.#next; } }\nconst seq = new Own();\n", act: "seq.step();", look: "seq.n" },
  "a getter of an object that is spread": log("void { ...made };", "const made = { get next() { return ++LOG.n; } };\n"),
  "a getter of an object, by `Object.values`": log("Object.values(made);", "const made = { get next() { return ++LOG.n; } };\n"),
  "a getter that inserts a row": { pre: 'const lift = (ctx: MutationCtx) => ({ get lifted() { void ctx.db.insert("audit", { by: "x" }); return true; } });\n', act: "void lift(ctx).lifted;", look: ROWS },
  "a setter": { pre: "class Seat { v = 0; set n(x: number) { this.v = x; } }\nconst seat = new Seat();\n", act: "seat.n = 5;", look: "seat.v" },
  "a setter, by `Object.assign`": { pre: "class Seat { v = 0; set n(x: number) { this.v = x; } }\nconst seat = new Seat();\n", act: "Object.assign(seat, { n: 5 });", look: "seat.v" },
  "a setter that keeps what it is given": { pre: `${BOX}class Seat { v?: Box; set b(x: Box) { this.v = x; x.n++; } }\nconst seat = new Seat();\n`, act: "seat.b = box;", look: "box.n" },
  "a setter that inserts a row": { pre: 'class Seat { constructor(readonly ctx: MutationCtx) {} set by(x: string) { void this.ctx.db.insert("audit", { by: x }); } }\n', act: 'const seat = new Seat(ctx); seat.by = "x";', look: ROWS },
  // A value that is given where there is none.
  "a default of a parameter": log("at();", "const at = (n = ++LOG.n) => n;\n"),
  "a default in the pattern of a parameter": log("at({});", "const at = ({ n = ++LOG.n }: { n?: number }) => n;\n"),
  "a default in the pattern of a constructor": log("new At({});", "class At { constructor({ n = ++LOG.n }: { n?: number }) { void n; } }\n"),
  "a default in the pattern of a variable, changed": box("const { b = box }: { b?: Box } = {}; b.n = 5;"),
  // A method that is another one.
  "an overridden method": log("q.note();", "class Quiet { note() {} }\nclass Loud extends Quiet { override note() { LOG.n++; } }\nconst q: Quiet = new Loud();\n"),
  "an overridden method that inserts a row": { pre: 'class Quiet { constructor(readonly ctx: MutationCtx) {} note() {} }\nclass Loud extends Quiet { override note() { void this.ctx.db.insert("audit", { by: "x" }); } }\nconst tell = (q: Quiet) => q.note();\n', act: "tell(new Loud(ctx));", look: ROWS },
  "an overridden method, called by `this`": log("new Loud().tell();", "class Quiet { note() {} tell() { this.note(); } }\nclass Loud extends Quiet { override note() { LOG.n++; } }\n"),
  "a method of the class above it": log("new Quiet().note();", "class Loud { note() { LOG.n++; } }\nclass Quiet extends Loud { override note() { super.note(); } }\n"),
  "an abstract method": log("tell(new Loud());", "abstract class Quiet { abstract note(): void }\nclass Loud extends Quiet { note() { LOG.n++; } }\nconst tell = (q: Quiet) => q.note();\n"),
  "another object of the same type": log("tell(loud);", "const quiet = { note() {} };\nconst loud = { note() { LOG.n++; } };\nconst tell = (q: typeof quiet) => q.note();\n"),
  "another object of the same type, given on": log("[1].forEach(loud.note);", "const loud: { note: () => void } = { note: () => {} };\nloud.note = () => { LOG.n++; };\n"),
  "a member that is set later": log("hooks.note();", "const hooks = { note: () => {} };\nhooks.note = () => { LOG.n++; };\n"),
  "a member that is set later, by its name in quotes": log("hooks.note();", 'const hooks = { note: () => {} };\nhooks["note"] = () => { LOG.n++; };\n'),
  "a member that is set later, by `Object.assign`": log("hooks.note();", "const hooks: { note: () => void } = { note: () => {} };\nObject.assign(hooks, { note: () => { LOG.n++; } });\n"),
  "a member that is set later, where it may be missing": log("hooks.note?.();", "const hooks: { note?: () => void } = {};\nhooks.note = () => { LOG.n++; };\n"),
  // A function that is called by something else.
  "`.call()`": box("bump.call(box);", "function bump(this: Box) { this.n++; }\n"),
  "`.apply()`": box("bump.apply(null, [box]);", "function bump(x: Box) { x.n++; }\n"),
  "`.bind()`": box("bump.bind(null, box)();", "function bump(x: Box) { x.n++; }\n"),
  "`Reflect.set`": box('Reflect.set(box, "n", 5);'),
  "`Reflect.apply`": box("Reflect.apply(bump, null, [box]);", "function bump(x: Box) { x.n++; }\n"),
  "`Object.defineProperty`": box('Object.defineProperty(box, "n", { value: 5 });'),
  "a `Proxy`": log("void watched.n;", "const watched = new Proxy({ n: 1 }, { get: () => ++LOG.n });\n"),
  "a tagged template": log("note`x`;", "const note = (_: TemplateStringsArray) => { LOG.n++; };\n"),
  "a callback that is given": log("tell(() => { LOG.n++; });", "const tell = (f: () => void) => f();\n"),
  "an iterator that is gone over": log("for (const _ of steps) void 0;", "const steps = { *[Symbol.iterator]() { yield ++LOG.n; } };\n"),
  "an iterator that is spread": log("void [...steps];", "const steps = { *[Symbol.iterator]() { yield ++LOG.n; } };\n"),
  "an iterator that is taken apart": log("const [a] = steps; void a;", "const steps = { *[Symbol.iterator]() { yield ++LOG.n; } };\n"),
  "an iterator, by `Array.from`": log("Array.from(steps);", "const steps = { *[Symbol.iterator]() { yield ++LOG.n; } };\n"),
  "an iterator, by `new Set`": log("new Set(steps);", "const steps = { *[Symbol.iterator]() { yield ++LOG.n; } };\n"),
  "a generator that was made elsewhere": log("steps.next();", "function* stepsOf() { while (true) yield ++LOG.n; }\nconst steps = stepsOf();\n"),
  "a `toJSON`": log("JSON.stringify(row);", "const row = { toJSON() { return ++LOG.n; } };\n"),
  "a `toJSON`, deeper": log("JSON.stringify({ rows: [row] });", "const row = { toJSON() { return ++LOG.n; } };\n"),
  "a `toString`, in a template": log("void `${row}`;", "class Row { toString() { return String(++LOG.n); } }\nconst row = new Row();\n"),
  "a `toString`, by `String`": log("String(row);", "class Row { toString() { return String(++LOG.n); } }\nconst row = new Row();\n"),
  "a `toString`, by `join`": log('[row].join("");', "class Row { toString() { return String(++LOG.n); } }\nconst row = new Row();\n"),
  "a `valueOf`, added": log("void (row + 1);", "const row: any = { valueOf: () => ++LOG.n };\n"),
  "a `valueOf`, compared": log("void (row < other);", "class Row { valueOf() { return ++LOG.n; } }\nconst row = new Row();\nconst other = new Row();\n"),
  "a `valueOf`, by a sign": log("void +row;", "const row: any = { valueOf: () => ++LOG.n };\n"),
  "a `Symbol.toPrimitive`": log("void `${row}`;", "const row: any = { [Symbol.toPrimitive]: () => ++LOG.n };\n"),
  // A write in another form.
  "a member": box("box.n = 5;"),
  "a member, counted": box("box.n++;"),
  "a member that is deleted": box("delete (box as any).n;"),
  "a member, where it is empty": box("box.n ||= 5;"),
  "a member that a loop sets": box("for (box.n of [5]) void 0;"),
  "a member that a loop over names sets": { pre: BOX, act: "for (box.k in { a: 1 }) void 0;", look: "box.k" },
  "a member in a pattern": box("[box.n] = [5];"),
  "a member in a pattern by names": box("({ n: box.n } = { n: 5 });"),
  "a variable in a pattern": { pre: "let n = 0;\n", act: "[n] = [5];", look: "n" },
  "a variable": { pre: "let n = 0;\n", act: "n++;", look: "n" },
  "a static member": { pre: "class Kept { static n = 0; }\n", act: "Kept.n++;", look: "Kept.n" },
  "a static member, by a method of it": { pre: "class Kept { static n = 0; static add() { this.n++; } }\n", act: "Kept.add();", look: "Kept.n" },
  "a field of a class that is made": log("new Kept();", "class Kept { n = ++LOG.n; }\n"),
  "`arguments`": box("bump(box);", "function bump(_: Box) { arguments[0].n = 5; }\n"),
  "a list": { pre: "const xs = [2, 1];\n", act: "xs.sort();", look: "xs[0]" },
  "the length of a list": { pre: "const xs = [2, 1];\n", act: "xs.length = 0;", look: "xs.length" },
  "a list that is added to": { pre: "const xs: number[] = [];\n", act: "xs.push(1);", look: "xs.length" },
  "a `Map`": { pre: "const m = new Map<string, number>();\n", act: 'm.set("a", 1);', look: 'm.get("a")' },
  "a `Set`": { pre: "const m = new Set<string>();\n", act: 'm.add("a");', look: 'm.has("a")' },
  "what `crypto` fills": { pre: "const bytes = new Uint8Array(1);\n", act: "crypto.getRandomValues(bytes);", look: "bytes[0]" },
  // An object under another name.
  "a list that has another name later": box("xs[0]!.n = 5;", "const xs: Box[] = [];\nlet ys: Box[] = [];\nys = xs;\nys.push(box);\n"),
  "a list in an object": box("xs[0]!.n = 5;", "const xs: Box[] = [];\nconst all = { xs };\nall.xs.push(box);\n"),
  "an object that a loop puts in each": box("xs[0]!.inner!.n = 5;", "const xs: Box[] = [{ n: 1 }];\nfor (const x of xs) x.inner = box;\n"),
  "an object that a callback puts in each": box("xs[0]!.inner!.n = 5;", "const xs: Box[] = [{ n: 1 }];\nxs.forEach((x) => { x.inner = box; });\n"),
  "an object that is put in one of a list": box("xs[0]!.inner!.n = 5;", "const xs: Box[] = [{ n: 1 }];\nxs.at(0)!.inner = box;\n"),
  "an object that `Object.assign` puts in": box("one.inner!.n = 5;", "const one: Box = { n: 1 };\nObject.assign(one, { inner: box });\n"),
  "what a function gives that calls itself with its arguments turned round": box("pick({ n: 0 }, box, 1).n = 5;", "function pick(a: Box, b: Box, k: number): Box { return k > 0 ? pick(b, a, k - 1) : a; }\n"),
  "a list that such a function fills": box("const xs: Box[] = []; fill(xs, [], 1); xs[0]!.n = 5;", "function fill(a: Box[], b: Box[], k: number): void { if (k > 0) fill(b, a, k - 1); else b.push(box); }\n"),
  // What another module has.
  "a variable of a module that is taken whole": { pre: 'import * as state from "./state";\n', act: "state.bump();", look: "state.count", more: { "state.ts": "export let count = 0;\nexport const bump = () => { count++; };\n" } },
  "the same, by its name in quotes": { pre: 'import * as state from "./state";\n', act: "state.bump();", look: 'state["count"]', more: { "state.ts": "export let count = 0;\nexport const bump = () => { count++; };\n" } },
  "an object of a module that is taken whole": { pre: 'import * as state from "./state";\nimport { box } from "./state";\n', act: "state.box.n = 5;", look: "box.n", more: { "state.ts": "export const box = { n: 0 };\n" } },
  "an object that a package has": { pre: 'import { tally } from "acme-tally";\n', act: "tally.set(5);", look: "tally.get()" },
  "a member of it": { pre: 'import { tally } from "acme-tally";\n', act: "tally.total.add(5);", look: "tally.total.now()" },
  // Others, by what they are found by.
  "a getter of the class above it, by `super`": log("new B().go();", "class A { get v() { return ++LOG.n; } }\nclass B extends A { go() { return super.v; } }\n"),
  "a getter behind a type parameter": { pre: `${SEQ}const nextOf = <T extends { next: number }>(x: T) => x.next;\n`, act: "nextOf(seq);", look: "seq.n" },
  "a method that is set on a prototype": log("new Q().note();", "class Q { note() {} }\nQ.prototype.note = () => { LOG.n++; };\n"),
  "a class that a function makes": log("new M().note();", "class Q { note() {} }\nconst mix = (B: typeof Q) => class extends B { override note() { LOG.n++; } };\nconst M = mix(Q);\n"),
  "a method of an object that was spread": log("q.note();", "const loud = { note() { LOG.n++; } };\nconst q = { ...loud };\n"),
  "a method of an object that was made of another": log("q.note();", "const loud = { note() { LOG.n++; } };\nconst q: typeof loud = Object.create(loud);\n"),
  "a function that a `Map` holds": log('hs.get("a")!();', 'const hs = new Map([["a", () => { LOG.n++; }]]);\n'),
  "a function that a list holds": log("hs[0]!();", "const hs = [() => { LOG.n++; }];\n"),
  "one of two functions": log("(LOG.n > 5 ? a : b)();", "const a = () => {};\nconst b = () => { LOG.n++; };\n"),
  "what two closures have": { pre: "const mk = () => { let n = 0; return { inc: () => ++n, get: () => n }; };\nconst c = mk();\n", act: "c.inc();", look: "c.get()" },
  "an object that a class keeps": { pre: "class S { static i?: S; n = 0; static get() { return (S.i ??= new S()); } }\n", act: "S.get().n++;", look: "S.get().n" },
  "an object that is put in one by its own method": box("new H().with(box).set();", "class H { b?: Box; with(b: Box) { this.b = b; return this; } set() { this.b!.n = 5; } }\n"),
  "an object that is thrown": box("try { throw box; } catch (e) { (e as Box).n = 5; }"),
  "an object that a generator gives": box("for (const b of g()) b.n = 5;", "function* g() { yield box; }\n"),
  "an object that an async function gives back": box("(await same(box)).n = 5;", "const same = async (b: Box) => b;\n"),
  "an object that `reduce` gives": box("xs.reduce((a) => a).n = 5;", "const xs = [box, box];\n"),
  "an object in one that is copied": box("({ ...wrap }).box.n = 5;", "const wrap = { box };\n"),
  "an object by a pattern of a parameter": box("set([box]);", "const set = ([b]: Box[]) => { b!.n = 5; };\n"),
  "an object by a rest parameter": box("set(box);", "const set = (...bs: Box[]) => { bs[0]!.n = 5; };\n"),
  "where a regular expression is": { pre: "const re = /a/g;\n", act: 're.test("aa");', look: "re.lastIndex" },
  "the same, by a parameter": { pre: "const re = /a/g;\nconst t = (r: RegExp) => r.test('aa');\n", act: "t(re);", look: "re.lastIndex" },
  "a date": { pre: "const d = new Date(0);\n", act: "d.setTime(5);", look: "d.getTime()" },
  "a `URL`": { pre: 'const u = new URL("https://a.b/?c=1");\n', act: 'u.pathname = "/x";', look: "u.href" },
  "`Headers`": { pre: "const h = new Headers();\n", act: 'h.append("a", "b");', look: 'h.get("a")' },
  "an iterator of the language that was made elsewhere": { pre: "const it = [1, 2, 3].values();\n", act: "it.next();", look: "it.next().value" },
  "a function with a variable of its own": { pre: "const mk = () => { let n = 0; return () => ++n; };\nconst c = mk();\n", act: "c();", look: "c()" },
  "a member of a function": { pre: "function f() {}\nf.n = 0;\n", act: "f.n = 5;", look: "f.n" },
  "a variable of a namespace": { pre: "namespace N { export let n = 0; export const bump = () => { n++; }; }\n", act: "N.bump();", look: "N.n" },
  "a member of `globalThis`": { pre: "", act: "(globalThis as any).n = 5;", look: "(globalThis as any).n" },
  "a member of `process.env`": { pre: "", act: 'process.env.X = "5";', look: "process.env.X" },
  "a member of `Error`": { pre: "", act: "Error.stackTraceLimit = 5;", look: "Error.stackTraceLimit" },
  "`Math.random` that is set": { pre: "", act: "Math.random = () => 5;", look: "Math.random()" },
  "a member of `Array.prototype`": { pre: "", act: "(Array.prototype as any).x = 5;", look: "([] as any).x" },
  "a listener": { pre: "const t = new EventTarget();\nlet n = 0;\nt.addEventListener(\"a\", () => { n++; });\n", act: 't.dispatchEvent(new Event("a"));', look: "n" },
  "a listener that is a member": { pre: "const t = new AbortController();\nlet n = 0;\nt.signal.onabort = () => { n++; };\n", act: "t.abort();", look: "n" },
  "an object that a module exports by default": { pre: 'import o from "./other";\n', act: "o.go();", look: "o.n", more: { "other.ts": "export default { n: 0, go() { this.n++; } };\n" } },
  "a variable of another module": { pre: 'import { n, go } from "./other";\n', act: "go();", look: "n", more: { "other.ts": "export let n = 0;\nexport const go = () => { n++; };\n" } },
  "a write by its name in quotes": { pre: "", act: 'void ctx["db"].insert("audit", { by: "x" });', look: ROWS },
  "a write that has a name": { pre: "", act: 'const { insert } = ctx.db; void insert("audit", { by: "x" });', look: ROWS },
  "a write in a function that keeps the ctx": { pre: 'const addTo = (ctx: MutationCtx) => (by: string) => ctx.db.insert("audit", { by });\n', act: 'void addTo(ctx)("x");', look: ROWS },
  "a write by a ctx that the module keeps": { pre: "let kept: MutationCtx;\n", act: 'kept = ctx; void kept.db.insert("audit", { by: "x" });', look: ROWS },
  "a write in a function that a `Map` holds": { pre: 'const hs = new Map([["a", (ctx: MutationCtx) => ctx.db.insert("audit", { by: "x" })]]);\n', act: 'void hs.get("a")!(ctx);', look: ROWS },
  // By a type of the language that is made of another one.
  "a getter behind `Readonly`": { pre: `${SEQ}const view: Readonly<Seq> = seq;\n`, act: "void view.next;", look: "seq.n" },
  "a getter behind `Pick`": { pre: `${SEQ}const nextOf = (s: Pick<Seq, "next">) => s.next;\n`, act: "nextOf(seq);", look: "seq.n" },
  "a getter of an object behind `Record`": log("void seq.next;", 'const seq: Record<"next", number> = { get next() { return ++LOG.n; } };\n'),
  "a `toJSON` behind `Readonly`": log("JSON.stringify(row);", "class Row { toJSON() { return ++LOG.n; } }\nconst row: Readonly<Row> = new Row();\n"),
  "an iterator behind `Readonly`": log("for (const x of nums) void x;", "class Nums { *[Symbol.iterator]() { yield ++LOG.n; } }\nconst nums: Readonly<Nums> = new Nums();\n"),
  "a package that is given a ctx behind `Pick`": { pre: 'import { put } from "acme-put";\nconst note = (c: Pick<MutationCtx, "db">) => put(c);\n', act: "note(ctx);", look: ROWS, more: PUT },
  "a package that is given a ctx in one behind `Readonly`": { pre: 'import { put } from "acme-put";\nconst note = (o: Readonly<{ ctx: MutationCtx }>) => put(o);\n', act: "note({ ctx });", look: ROWS, more: PUT },
  // A class without a name of its own.
  "a getter of a class in a variable": { pre: "const Seq = class { n = 0; get next() { return ++this.n; } };\nconst seq = new Seq();\n", act: "void seq.next;", look: "seq.n" },
  "an overridden method of a class in a variable": log("tell(new Loud());", "class Quiet { note() {} }\nconst Loud = class extends Quiet { override note() { LOG.n++; } };\nconst tell = (q: Quiet) => q.note();\n"),
  // A member that is set where nothing names it.
  "a member that is set later, by a name that is worked out": log("hooks.note();", 'const hooks = { note: () => {} };\nfor (const k of ["note"] as const) hooks[k] = () => { LOG.n++; };\n'),
  "a member that is set later, by `Object.assign` of another object": log("hooks.note();", "const hooks = { note: () => {} };\nconst loud = { note: () => { LOG.n++; } };\nObject.assign(hooks, loud);\n"),
  "a member that is set later, by `Reflect.set`": log("hooks.note();", 'const hooks = { note: () => {} };\nReflect.set(hooks, "note", () => { LOG.n++; });\n'),
  "a member that is set later, by a package": { pre: `${LOG}import { patch } from "acme-put";\nconst hooks = { note: () => {} };\npatch(hooks, () => { LOG.n++; });\n`, act: "hooks.note();", look: "LOG.n", more: PUT },
  // One buffer, under two names.
  "a list of bytes that is a view of another": { pre: "const bytes = new Uint8Array(4);\n", act: "new Uint8Array(bytes.buffer)[0] = 5;", look: "bytes[0]" },
  "a `DataView`": { pre: "const bytes = new Uint8Array(4);\n", act: "new DataView(bytes.buffer).setUint8(0, 5);", look: "bytes[0]" },
  "a getter with a type argument": log("void tools.id<string>;", "const tools = { get id() { LOG.n++; return <T,>(x: T) => x; } };\n"),
  // The parameter of a callback.
  "an object that the callback of a list gives": box("pick([box])!.n = 5;", "function pick(xs: Box[]) { return xs.map((x) => x)[0]; }\n"),
  "an object that a callback keeps in a variable": box("pick([box])!.n = 5;", "function pick(xs: Box[]) { let r: Box | undefined; xs.forEach((x) => { r = x; }); return r; }\n"),
};

/** Three functions: the effect in one of two calls, in the callback of a list, and in a function that both of these call. */
const code = ({ pre, act, look }: Effect) => `${HEAD}${pre}
export const element = mutation({ args: {}, handler: async (ctx) => {
  const acts = async (): Promise<unknown> => { ${WAIT} ${act} return 1; };
  const looks = async (): Promise<unknown> => { return ${look}; };
  return await Promise.all([looks(), acts()]);
} });
export const callback = mutation({ args: {}, handler: async (ctx) => {
  return await Promise.all(["a", "b"].map(async (): Promise<unknown> => { const was = ${look}; ${WAIT} ${act} return was; }));
} });
async function acts(ctx: MutationCtx): Promise<unknown> { ${act} return ctx; }
async function looks(ctx: MutationCtx): Promise<unknown> { await ctx.db.query("docs").first(); return ${look}; }
export const helper = mutation({ args: {}, handler: async (ctx) => {
  const later = async () => { ${WAIT} await acts(ctx); };
  return await Promise.all([looks(ctx), later()]);
} });
`;
describe("an effect never converts in silence", () => {
  it.each(Object.entries(EFFECTS))("%s", (_, x) => {
    const r = migrateFiles({ "a.ts": code(x), ...x.more });
    for (const name of ["element", "callback", "helper"]) {
      const said = r.findings.filter((f) => f.severity !== "info" && f.code !== "sync-value" && (f.message.startsWith(`${name}: `) || f.message.includes(` ${name} stays async because`))).map((f) => `${f.severity} ${f.message}`);
      const isAsync = new RegExp(`export const ${name} = mutation\\(\\{ args: \\{\\}, handler: async`).test(r.outputs["a.ts"]!);
      expect(isAsync || said.length > 0, `${name}\n${r.outputs["a.ts"]}`).toBe(true);
      if (isAsync) expect(said.join("\n"), name).toMatch(/^manual /m);
    }
  });
});

// The body of a function that is called twice side by side, and as the callback of a list.
const STILL: Record<string, string> = {
  "the fields of a row": 'const doc = await ctx.db.query("docs").first(); return doc ? doc.body.length + (doc.tags?.[0]?.length ?? 0) : 0;',
  "a row taken apart, and spread": 'const doc = await ctx.db.query("docs").first(); if (!doc) return null; const { body, tags = [], ...rest } = doc; return { ...rest, ...doc, body, first: tags[0] };',
  "rows that are gone over": 'const out: string[] = []; for (const doc of await ctx.db.query("docs").collect()) { const [a, b] = doc.tags ?? []; out.push(`${doc._id} ${a} ${b}`); } return out;',
  "rows by a method of the list": 'const docs = await ctx.db.query("docs").collect(); return docs.filter((d) => d.body !== "x").map((d) => ({ ...d, n: d.body.length })).sort((a, b) => a.n - b.n).reduce((n, d) => n + d.n, 0);',
  "a `Map` and a `Set` of its own": 'const by = new Map<string, string[]>(); const seen = new Set<string>(); for (const d of await ctx.db.query("docs").collect()) { const all = by.get(d.body) ?? []; all.push(d._id); by.set(d.body, all); seen.add(d.body); } return [...by].map(([k, v]) => [k, v.length, seen.has(k)] as const);',
  "an object of its own": 'const n: Record<string, number> = {}; for (const d of await ctx.db.query("docs").collect()) n[d.body] = (n[d.body] ?? 0) + 1; return Object.entries(n).map(([k, v]) => `${k}: ${v}`).join(", ");',
  "constants of the module": 'const doc = await ctx.db.query("docs").first(); const plan = PLANS[doc?.body === "pro" ? "pro" : "free"]; return plan.limit > LIMIT ? plan.names.includes("a") : ORDER.indexOf("a") + PLANS.free.limit;',
  "constants of another module": 'await ctx.db.query("docs").first(); return [limits.MAX, limits.NAMES.length, limits.of("a"), MAX];',
  "an enum, and a class with nothing but static values": 'await ctx.db.query("docs").first(); return [Kind.A, Kind[Kind.B], Units.day];',
  "texts and numbers": 'const doc = await ctx.db.query("docs").first(); const s = (doc?.body ?? "").trim().toLowerCase().split(",").map(Number).filter(Boolean); return Math.max(...s, 0) + parseInt("1", 10) + Number("2") + +"3";',
  "dates": 'const doc = await ctx.db.query("docs").first(); const at = new Date(doc?._creationTime ?? 0); at.setUTCHours(0); return at.getTime() + Date.UTC(1970, 0, 1);',
  "`JSON`": 'const doc = await ctx.db.query("docs").first(); return JSON.stringify(doc) === JSON.stringify({ a: [doc?.body] }) ? JSON.parse("1") : null;',
  "`Intl`, `URL`, and a regular expression": 'await ctx.db.query("docs").first(); return [new Intl.NumberFormat("en").format(1), new URL("https://a.b/c?d=1").searchParams.get("d"), /a(b)/.exec("ab")?.[1], "a".replace(/a/g, "b")];',
  "`crypto`": 'await ctx.db.query("docs").first(); return crypto.randomUUID().slice(0, 8);',
  "an object that it makes": "await ctx.db.query(\"docs\").first(); const a = new Money(1).plus(new Money(2)); a.note = 'x'; return `${a.cents} ${a.note}`;",
  "a list that it sorts": 'const xs = (await ctx.db.query("docs").collect()).map((d) => d.body); xs.sort(); xs.reverse(); return xs.slice(0, 2).concat(["z"]);',
  "branches and loops": 'let n = 0; for (let i = 0; i < 3; i++) { if (i === 1) continue; n += i; } while (n > 1) n--; do n++; while (n < 1); switch (n) { case 1: n = 2; break; default: n = 3; } const doc = await ctx.db.query("docs").first(); return doc ? n : -n;',
  "an error": 'const doc = await ctx.db.query("docs").first(); try { if (doc?.body === "") throw new Error(`empty ${doc._id}`); } catch (e) { return e instanceof Error ? e.message : String(e); } return typeof doc;',
  "a function that calls itself": 'await ctx.db.query("docs").first(); return sum([1, [2, [3]]]);',
  "a row by its id": 'const doc = await ctx.db.query("docs").first(); const same = doc && (await ctx.db.get(doc._id)); return same?.body ?? null;',
};
const STILL_PRE = `import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import * as limits from "./limits";
import { MAX } from "./limits";
const LIMIT = 3;
const PLANS = { free: { limit: 1, names: ["a"] }, pro: { limit: 5, names: ["a", "b"] } } as const;
const ORDER = ["a", "b"];
enum Kind { A, B }
class Units { static readonly day = 86_400_000; }
class Money { note?: string; constructor(readonly cents: number) {} plus(x: Money) { return new Money(this.cents + x.cents); } }
type Nested = number | Nested[];
function sum(x: Nested): number { return typeof x === "number" ? x : x.reduce<number>((n, y) => n + sum(y), 0); }
void v; void (null as unknown as Doc<"docs">);
`;
const LIMITS = 'export const MAX = 5;\nexport const NAMES = ["a", "b"];\nexport const of = (k: string) => NAMES.includes(k);\n';
const MODEL = `import type { GenericId } from "convex/values";
export type Id<T extends string> = GenericId<T>;
export type Doc<T extends string> = { _id: Id<T>; _creationTime: number; body: string; tags?: string[] };
`;
const SERVER = `import type { Doc, Id } from "./dataModel";
interface Query { collect(): Promise<Doc<"docs">[]>; first(): Promise<Doc<"docs"> | null> }
export interface QueryCtx { db: { query(t: "docs"): Query; get(id: Id<"docs">): Promise<Doc<"docs"> | null> }; auth: { getUserIdentity(): Promise<{ subject: string } | null> } }
export interface MutationCtx extends QueryCtx {}
export declare const query: (f: { args: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
export declare const mutation: typeof query;
`;
/** Beside them, an app that has every one of those forms, of names that none of them asks for. */
const NOISE = `let n = 0;
export class Noise { get noise() { return ++n; } set noise(x: number) { n = x; } toJSON() { return ++n; } toString() { return String(++n); } valueOf() { return ++n; } }
export const steps = { noisy: true, *[Symbol.iterator]() { yield ++n; } };
`;
describe("what has no effect converts, with nothing to say", () => {
  const files = (more: Files): Files => ({
    "a.ts": `${HEAD}${STILL_PRE}${Object.values(STILL).map((body, i) => `async function r${i}(ctx: QueryCtx) { ${body} }\nexport const f${i} = query({ args: {}, handler: async (ctx) => [await Promise.all([r${i}(ctx), r${i}(ctx)]), await Promise.all([1, 2].map(async () => { ${WAIT} ${body} }))] });\n`).join("")}`,
    "limits.ts": LIMITS,
    "_generated/dataModel.d.ts": MODEL,
    "_generated/server.d.ts": SERVER,
    ...more,
  });
  it.each([
    ["", {}, []],
    // (`String(e)`, of whatever is caught: one of those texts may be its own.)
    [", in an app that has accessors, iterators and texts of its own", { "noise.ts": NOISE }, ["an error"]],
  ] as Array<[string, Files, string[]]>)("all of them%s", (_, more, except) => {
    const r = migrateFiles(files(more));
    const names = Object.keys(STILL);
    const left = names.filter((_, i) => /handler: async/.test(new RegExp(`export const f${i} = .*`).exec(r.outputs["a.ts"]!)![0]));
    expect(left.filter((n) => !except.includes(n)).map((n) => [n, r.findings.filter((f) => f.message.includes(` f${names.indexOf(n)} `)).map((f) => f.message)])).toEqual([]);
    expect(r.findings.filter((f) => f.severity !== "info" && f.code !== "sync-value" && f.file === "a.ts" && !except.some((n) => f.message.includes(` f${names.indexOf(n)} `))).map((f) => f.message)).toEqual([]);
  });
});
