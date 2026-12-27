// `ember migrate convex` (#238, #534): what code does beside what it gives (src/migrate/touches.ts), in every form that the
// language has for it. Two calls that are side by side go on by turns in Convex, and one after the other once they are
// synchronous: what one changes and the other reads makes that show. The reader knows the forms that have no effect, and
// takes the rest for one, so the first table is what must never convert in silence, and the second what must convert with
// nothing to say. Both only look at the conversion; what changes an answer runs in test/migrate-started.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ModuleState } from "../src/migrate/module-state.ts";
import { load, runConvex, runEmber } from "./convex-sim.ts";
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
const SERVER = `import type { Doc, Id } from "./dataModel";
interface Query { collect(): Promise<Doc<"docs">[]>; first(): Promise<Doc<"docs"> | null> }
export interface GenericDatabaseReader { query(t: "docs"): Query; system: { query(t: string): Query; stats: { isReady: boolean } } }
export interface QueryCtx { db: { query(t: "docs"): Query; get(id: Id<"docs">): Promise<Doc<"docs"> | null> }; auth: { getUserIdentity(): Promise<{ subject: string } | null> } }
export interface MutationCtx extends QueryCtx {}
export declare const query: (f: { args: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
export declare const mutation: typeof query;
`;
const log = (act: string, pre: string): Effect => ({ pre: `${LOG}${pre}`, act, look: "LOG.n" });
/** Functions made of what they are given: `make(LOG)` has one that changes `LOG`, and one that reads it. */
const MAKE = "function make(at: { n: number }) { return { hit: () => { at.n++; }, hits: () => at.n }; }\n";
const HITS = "class Hits { constructor(private at: { n: number }) {} hit() { this.at.n++; } hits() { return this.at.n; } }\n";
const reads = (look: string, pre: string): Effect => ({ pre: `${LOG}${pre}`, act: "LOG.n++;", look });
const TRAPS = "{ get: (x: any, k) => (LOG.n++, x[k]), set: () => !!++LOG.n, has: () => !!++LOG.n, ownKeys: (x) => (LOG.n++, Reflect.ownKeys(x)) }";
const CLIENT_TYPE = "interface Client { name: string; size: number }\n";
const CLIENT = `${CLIENT_TYPE}const client = new Proxy<Client>({ name: "a", size: 1 }, ${TRAPS});\n`;
const WATCH = `${CLIENT_TYPE}interface Other { title: string }\nconst watch = <T extends object>(target: T): T => new Proxy(target, ${TRAPS});\n`;
/** Beside `name`, a member that is wrapped too, in the trap: `how` is what is done with it. */
const deep = (how: string, given = "value") => `interface Tree { name: string; other: Other; inner: Tree }
interface Other { title: string }
declare const tree: Tree;
let kept: object | undefined;
const other: Other = { title: "a" };
const wrap = <T extends object>(reader: T): T => new Proxy(reader, { get(target, k) {
  LOG.n++;
  const value = Reflect.get(target, k, target) as unknown;
  if (k === "inner" || k === "other") { ${how.replace("WRAPPED", `wrap(${given} as object)`)} }
  return value;
} });
const root = wrap(tree);
`;
/** What is behind a `Base` has more than it says. */
const BASE = `class Base { id = 1; constructor() { return new Proxy(this, { set(t: any, k, v) { t[k] = v; LOG.n++; return true; } }); } }
class Model extends Base { title = "a"; }
const m = new Model();
`;
const TRACK = `interface Base { id: number }
interface Model extends Base { title: string }
const plain: Model = { id: 1, title: "a" };
const track = (x: Base): Base => new Proxy(x, ${TRAPS});
`;
const ROUTES = "const routes = { list() {}, open() {} };\n";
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
  "a callback that is given, or nothing": log("tell(LOG.n > 99 ? null : ring);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst tell = (f?: (() => void) | null) => f?.();\n"),
  "one of two callbacks that are given, the first": log("tell(LOG.n < 99 ? ring : quiet);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst tell = (f?: (() => void) | null) => f?.();\n"),
  "one of two callbacks that are given, the second": log("tell(LOG.n > 99 ? quiet : ring);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst tell = (f?: (() => void) | null) => f?.();\n"),
  "a callback that is given in place of none": log("tell(NONE.ring ?? ring);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst tell = (f?: (() => void) | null) => f?.();\nconst NONE: { ring?: () => void } = {};\n"),
  "one of several callbacks that are given, by a parameter": log("pass(null, ring);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst tell = (f?: (() => void) | null) => f?.();\nconst pass = (a: (() => void) | null, b: () => void) => tell(a ?? (LOG.n > 99 ? quiet : b));\n"),
  "a callback that a function hands to itself": log("down(1, ring);", "const ring = () => { LOG.n++; };\nconst down = (n: number, f: () => void): void => (n ? down(n - 1, f) : f());\n"),
  "a callback that two functions hand to each other": log("down(1, () => { LOG.n++; });", "function down(n: number, f: () => void): void { if (n) up(n, f); else f(); }\nfunction up(n: number, f: () => void) { down(n - 1, f); }\n"),
  "another callback that a function hands to itself": log("down(1, quiet);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst down = (n: number, f: () => void): void => (n ? down(n - 1, ring) : f());\n"),
  "another callback that is put in the place of the one that is given": log("down(1, quiet);", "const quiet = () => {};\nconst ring = () => { LOG.n++; };\nconst down = (n: number, f: () => void): void => { if (n) return down(n - 1, f); f = ring; f(); };\n"),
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
  // A `Proxy`, or an object that is given an accessor, by every type that it may go by.
  "a `Proxy`, by the type of what it is made of": log("void client.name;", CLIENT),
  "a `Proxy`, behind a wider interface": log("void named.name;", `${CLIENT}const named: { name: string } = client;\n`),
  "a `Proxy`, behind an interface that asks for nothing": log("void named.name;", `${CLIENT}const named: { name?: string; other?: number } = client;\n`),
  "a `Proxy`, as `any`": log("void (client as any).name;", CLIENT),
  "a `Proxy` of `{}`, with a type": log("void client.name;", `${CLIENT_TYPE}const client = new Proxy({}, ${TRAPS}) as Client;\n`),
  "a `Proxy` of `{} as Client`": log("void client.name;", `${CLIENT_TYPE}const client = new Proxy({} as Client, ${TRAPS});\n`),
  "a `Proxy` that a function gives, behind a wider type": log("void clientOf().name;", `${CLIENT_TYPE}interface Named { readonly name: string }\nfunction clientOf(): Named { return new Proxy<Client>({ name: "a", size: 1 }, ${TRAPS}); }\n`),
  "a `Proxy` of anything that a function is given": log('void watch({ name: "a" }).name;', `function watch<T extends object>(x: T): T { return new Proxy(x, ${TRAPS}); }\n`),
  "a `Proxy` of what a function is given, behind a wider interface": log("void named.name;", `${WATCH}const named: { name: string } = watch<Client>({ name: "a", size: 1 });\n`),
  "a `Proxy` of what a function is given, by a second function": log("void named.name;", `${WATCH}function twice<U extends object>(x: U): U { return watch(x); }\nconst named: { name: string } = twice<Client>({ name: "a", size: 1 });\n`),
  "a `Proxy` of what a function is given, that is called where it is not seen": log("void other.title;", `${WATCH}const [other] = ([{ title: "a" }] as Other[]).map(watch) as [Other];\n`),
  "a `Proxy` of what a function is given, under another name": log("void other.title;", `${WATCH}const lib = { watch };\nconst other: Other = lib.watch({ title: "a" });\n`),
  "a `Proxy` of what a function is given, as `any`": log("void other.title;", `${WATCH}const other: Other = watch({ title: "a" } as any);\n`),
  "a `Proxy` of what a function of another module is given": { ...log("void other.title;", 'import * as lib from "./lib";\nimport { LOG } from "./lib";\nconst other: { title: string } = lib.watch({ title: "a" });\n'), pre: 'import * as lib from "./lib";\nimport { LOG } from "./lib";\nconst other: { title: string } = lib.watch({ title: "a" });\n', more: { "lib.ts": `export const LOG = { n: 0 };\nexport function watch<T extends object>(x: T): T { return new Proxy(x, ${TRAPS}); }\n` } },
  "an accessor that is given to a parameter, that is set again": log("void other.title;", `interface Other { title: string }\nconst other: Other = { title: "a" };\nfunction count<T extends object>(x: T): void { x = other as unknown as T; Object.defineProperty(x, "title", { get: () => ++LOG.n }); }\ncount({ size: 1 });\n`),
  "an accessor that a function gives to what it is given": log("void other.title;", `interface Other { title: string }\nconst other: Other = { title: "a" };\nfunction count<T extends object>(x: T): void { Object.defineProperty(x, "title", { get: () => ++LOG.n }); }\ncount(other);\n`),
  "a `Proxy` that wraps a member of what it wraps": log("void root.name;", deep("return WRAPPED;")),
  "a member of a `Proxy` that it wraps too": log("void other.title;", `${deep("return WRAPPED;")}const { other: held } = root;\nconst named = held;\n`.replace("const other: Other = { title: \"a\" };\n", "").replace("const named = held;", "const other = held;")),
  "a member of a `Proxy` that it wraps too, and keeps": log("void at.title;", `${deep("kept ??= WRAPPED; return kept;")}const at: { title: string } = root.inner.other;\n`),
  "a member of a `Proxy`, that goes elsewhere too": log("void (kept as Free).size;", `${deep("kept = WRAPPED; return kept;")}interface Free { size: number }\n`),
  "what is no member of a `Proxy`, wrapped in its trap": log("void free.size;", `interface Free { size: number }\nlet free: Free = { size: 1 };\n${deep("return WRAPPED;", "free")}`),
  "a `Proxy`, taken apart": log("const { name } = client; void name;", CLIENT),
  "a `Proxy`, spread": log("void { ...client };", CLIENT),
  "a `Proxy`, written to": log('client.name = "b";', CLIENT),
  "a `Proxy`, asked for a name": log('void ("name" in client);', CLIENT),
  "a `Proxy` in an error that is caught and printed": log("try { throw new Oops(client); } catch (e) { JSON.stringify(e); }", `${CLIENT}class Oops extends Error { constructor(readonly client: Client) { super("a"); } }\n`),
  "a `Proxy`, asked what class it is of": log("void (client instanceof Map);", CLIENT),
  "a `Proxy`, gone over by its names": log("for (const k in client) void k;", CLIENT),
  "a `Proxy`, by `Object.entries`": log("Object.entries(client);", CLIENT),
  "a `Proxy`, by `Object.keys`": log("Object.keys(client);", CLIENT),
  "a `Proxy`, in a text": log("void `${client}`;", CLIENT),
  "a `Proxy` in what `JSON.stringify` is given": log("JSON.stringify(all);", `${CLIENT}const all = { inner: { client } };\n`),
  "a `Proxy` that is waited for": log("await client;", CLIENT),
  "a method of what makes a `Proxy` of all that it has": log("void named.title;", "interface Listing { (): void; title: string }\ninterface Lists { list: Listing }\ndeclare const plain: Lists;\nconst wrap = <T extends object>(x: T): T => new Proxy(x, { get(target, k) { LOG.n++; return wrap(Reflect.get(target, k, target) as object); } });\nconst named: { title: string } = wrap(plain).list;\n"),
  "a method of what makes a `Proxy` of all that is a function": log("void named.title;", "interface Listing { (): void; title: string }\ninterface Lists { list: Listing }\ndeclare const plain: Lists;\nconst wrap = <T extends object>(x: T): T => new Proxy(x, { get(target, k) { LOG.n++; const value = Reflect.get(target, k, target) as unknown; if (typeof value !== \"function\") return value; return wrap(value); } });\nconst named: { title: string } = wrap(plain).list;\n"),
  "a `Proxy` of what a row has, behind the type of a row": log("void row.title;", `interface Titled { title: string }\ninterface Row extends Titled { _id: string & { __tableName: "docs" } }\nconst titled: Titled = new Proxy<Titled>({ title: "a" }, ${TRAPS});\nconst row = titled as Row;\n`),
  "an accessor that a constructor puts on what is a row in the end": log("void rows[0]!.title;", `interface Row { _id: string & { __tableName: "docs" }; title: string }\nconst rows: Row[] = [];\nclass Base { constructor() { Object.defineProperty(this, "title", { get: () => { LOG.n++; return "a"; } }); } save(): void {} }\nclass Model extends Base { _id = "docs:a" as Row["_id"]; declare title: string; }\nrows.push(new Model());\n`),
  "a `Proxy` that a constructor gives for what is a row in the end": log("void rows[0]!.title;", `interface Row { _id: string & { __tableName: "docs" }; title: string }\nconst rows: Row[] = [];\nclass Base { constructor() { return new Proxy(this, ${TRAPS}); } save(): void {} }\nclass Model extends Base { _id = "docs:a" as Row["_id"]; title = "a"; }\nrows.push(new Model());\n`),
  "a `Proxy` that is given an id later": log("void rows[0]!.title;", `interface Row { _id: string & { __tableName: "docs" }; title: string }\nconst rows: Row[] = [];\ninterface Titled { title: string; save(): void }\nconst watch = <T extends object>(x: T): T => new Proxy(x, ${TRAPS});\nrows.push(Object.assign(watch<Titled>({ title: "a", save() {} }), { _id: "docs:a" as Row["_id"] }));\n`),
  "an accessor that a function puts on what has an id too": log("void rows[0]!.title;", `interface Row { _id: string & { __tableName: "docs" }; title: string }\nconst rows: Row[] = [];\ninterface Titled { title: string; save(): void }\nfunction count(x: Titled) { Object.defineProperty(x, "title", { get: () => { LOG.n++; return "a"; } }); }\nconst made = { _id: "docs:a" as Row["_id"], title: "a", save() {} };\ncount(made);\nrows.push(made);\n`),
  "a `Proxy` of a database of the app's own that has an id": { ...log("void rows[0]!.title;", `import type { GenericDatabaseReader } from "./_generated/server";\ninterface Row { _id: string & { __tableName: "docs" }; title: string }\nconst rows: Row[] = [];\nclass Shelf implements GenericDatabaseReader { _id = "docs:a" as Row["_id"]; title = "a"; query(): any {} system: any = {}; }\nconst watch = (db: GenericDatabaseReader): GenericDatabaseReader => new Proxy<GenericDatabaseReader>(db, ${TRAPS});\nrows.push(watch(new Shelf()) as unknown as Row);\n`), more: { "_generated/server.d.ts": SERVER } },
  "a `Proxy` of a list, by a number": log("void names[0];", `const names = new Proxy(["a"], ${TRAPS});\n`),
  "a `Proxy` of a list, gone over": log("for (const x of names) void x;", `const names = new Proxy(["a"], ${TRAPS});\n`),
  "a `Proxy` of a list that has no type": log("void names[0];", `const names: string[] = new Proxy(["a"] as any, ${TRAPS});\n`),
  "a `Proxy` of a row that has no type": log("void row.title;", `interface Row { _id: string; _creationTime: number; title: string }\nconst row: Row = new Proxy({ title: "a" } as any, ${TRAPS});\n`),
  "a `Proxy`, in a field of a class": log("new Uses().ask();", `${CLIENT}class Uses { inner = client; ask() { return this.inner.name; } }\n`),
  "an accessor by `Object.defineProperty`": log("void plain.name;", `${CLIENT_TYPE}const plain: Client = { name: "a", size: 1 };\nObject.defineProperty(plain, "name", { get: () => ++LOG.n });\n`),
  "an accessor by `Object.defineProperty`, behind a wider interface": log("void named.name;", `${CLIENT_TYPE}const plain: Client = { name: "a", size: 1 };\nObject.defineProperty(plain, "name", { get() { return ++LOG.n; }, enumerable: true });\nconst named: { name: string } = plain;\n`),
  "a descriptor that is not written there": log("void plain.name;", `${CLIENT_TYPE}const plain: Client = { name: "a", size: 1 };\nconst how: PropertyDescriptor = { get: () => ++LOG.n };\nObject.defineProperty(plain, "name", how);\n`),
  "an accessor by `Object.defineProperties`": log("void plain.name;", `${CLIENT_TYPE}const plain: Client = { name: "a", size: 1 };\nObject.defineProperties(plain, { size: { value: 2 }, name: { get: () => ++LOG.n } });\n`),
  "an accessor on the prototype of a class": log("void new Plain().name;", 'class Plain { declare name: string; }\nObject.defineProperty(Plain.prototype, "name", { get: () => ++LOG.n });\n'),
  "an accessor that a constructor gives": log("void plain.name;", 'class Plain { declare name: string; constructor() { Object.defineProperty(this, "name", { get: () => ++LOG.n }); } }\nconst plain = new Plain();\n'),
  "an accessor by `Object.setPrototypeOf`": log("void plain.name;", "const plain: { name?: string } = {};\nObject.setPrototypeOf(plain, { get name() { return ++LOG.n; } });\n"),
  "a method by `Object.defineProperties`": log("routes.list();", `${ROUTES}Object.defineProperties(routes, { list: { value: () => { LOG.n++; } } });\n`),
  "a method by `Object.defineProperty`, that has a name": log("routes.list();", `${ROUTES}const value = () => { LOG.n++; };\nObject.defineProperty(routes, "list", { value, writable: true });\n`),
  "a method by `Object.defineProperty`, written as one": log("routes.list();", `${ROUTES}Object.defineProperty(routes, "list", { value() { LOG.n++; } });\n`),
  "a method by `Object.defineProperty`, by a name that is worked out": log("routes.list();", `${ROUTES}for (const k of ["list"]) Object.defineProperty(routes, k, { value: () => { LOG.n++; } });\n`),
  "a method by `Object.defineProperties`, behind a type": log("routes.list();", "interface Routes { list(): void }\nconst routes = Object.defineProperties({}, { list: { value: () => { LOG.n++; } } }) as Routes;\n"),
  "a text by `Object.defineProperty`": log("void `${routes}`;", `${ROUTES}Object.defineProperty(routes, "toString", { value: () => String(++LOG.n) });\n`),
  "an iterator by `Object.defineProperty`": log("for (const x of routes as unknown as Many) void x;", `interface Many { many: true; [Symbol.iterator](): Iterator<number> }\n${ROUTES}Object.defineProperty(routes, Symbol.iterator, { value: function* () { yield ++LOG.n; } });\n`),
  "a generator behind an interface of the app": log("for (const x of steps) void x;", "interface Steps { next(): IteratorResult<number>; [Symbol.iterator](): Iterator<number> }\nfunction* stepsOf(): Generator<number> { while (LOG.n < 9) yield ++LOG.n; }\nconst steps: Steps = stepsOf();\n"),
  "a method that is set where there is none, by a name that is worked out": log("routes.list();", `interface Routes { [k: string]: (() => void) | undefined; list?: any }\nconst routes: Routes = {};\nfor (const k of ["list"]) routes[k] ??= () => { LOG.n++; };\n`),
  // The same, where the type of what is read says nothing: by what it is made of.
  "a `Proxy`, spread where there is one": log("void { ...(LOG.n < 99 ? client : {}) };", CLIENT),
  "a `Proxy`, spread behind `&&`": log("void { ...(LOG.n < 99 && client) };", CLIENT),
  "a `Proxy`, by a type parameter that extends a type of its members": log("void mask(client);", `${CLIENT}function mask<T extends { name: unknown }>(x: T) { return { ...x }; }\n`),
  "a `Proxy`, by a type parameter that extends its type": log("void mask(client);", `${CLIENT}function mask<T extends Client | null>(x: T): string { return x ? x.name : ""; }\n`),
  "a `Proxy`, by a type parameter that extends `object`": log("void mask(client);", `${CLIENT}function mask<T extends object>(x: T) { return { ...x }; }\n`),
  "a `Proxy`, by a type that is worked out later": log('void nameOf("client");', `${CLIENT}const all = { client, other: { title: "a" } };\nfunction nameOf<K extends keyof typeof all>(k: K) { const x = all[k] as (typeof all)[K]; return { ...x }; }\n`),
  "a `Proxy`, by a parameter that is an `object`": log('void part("a", client);', `${CLIENT}function part(k: string, x: object) { if (k === "b") return x; const copy: Record<string, unknown> = { ...x }; delete copy[k]; return copy; }\n`),
  "a `Proxy`, by a parameter that is `unknown`": log("void print(client);", `${CLIENT}function print(x: unknown) { return JSON.stringify(x); }\n`),
  "a `Proxy`, by a parameter that has it where nothing is given": log("void print();", `${CLIENT}function print(x: unknown = client) { return JSON.stringify(x); }\n`),
  "a `Proxy`, by a parameter of a function that calls itself": log("void print(client, 2);", `${CLIENT}function print(x: unknown, n: number): string { return n ? print(x, n - 1) : JSON.stringify(x); }\n`),
  "a `Proxy`, by a parameter of a function that goes elsewhere": log("void [client].map(print);", `${CLIENT}function print(x: unknown) { return JSON.stringify(x); }\nprint(1);\n`),
  "a `Proxy` that a function gives as `unknown`": log("JSON.stringify(give());", `${CLIENT}function give(): unknown { return client; }\n`),
  "a `Proxy` that an async function gives as `unknown`": log("JSON.stringify(await give());", `${CLIENT}async function give(): Promise<unknown> { return client; }\n`),
  "a `Proxy`, in a list in what is printed": log("void print({ all: [{ client }] });", `${CLIENT}function print(x: unknown) { return JSON.stringify(x); }\n`),
  "a `Proxy`, put in what is printed": log("const row: Record<string, unknown> = {}; row.client = client; void print(row);", `${CLIENT}function print(x: unknown) { return JSON.stringify(x); }\n`),
  "a `Proxy`, put in what a function gives, and printed": log("const row = made() as Record<string, unknown>; row.client = client; void print(row);", `${CLIENT}function made(): object { const row: Record<string, unknown> = { a: 1 }; return row; }\nfunction print(x: unknown) { return JSON.stringify(x); }\n`),
  "a `Proxy`, put in what is printed, by a function": log("const row: Record<string, unknown> = {}; put(row); void print(row);", `${CLIENT}function put(x: Record<string, unknown>) { x.client = client; }\nfunction print(x: unknown) { return JSON.stringify(x); }\n`),
  "an accessor that a function gives to an object that is written there": log("void plain.name;", 'const plain = { name: "a" };\nfunction count(x: { name: string }) { Object.defineProperty(x, "name", { get: () => ++LOG.n }); }\ncount(plain);\n'),
  "an accessor of an object that is written there, by a parameter": log("void mask(plain);", 'const plain = { get name() { return ++LOG.n; } };\nfunction mask(x: object) { return { ...x }; }\n'),
  // What it is made of has more members than its type says.
  "a member of a class below the one whose constructor gives a `Proxy`": log("rename(m);", `${BASE}const rename = (p: { title: string }) => { p.title = "b"; };\n`),
  "the same, by a type parameter": log("rename(m);", `${BASE}function rename<T extends { title: string }>(p: T) { p.title = "b"; }\n`),
  "the same, in a list": log('for (const p of all) p.title = "b";', `${BASE}const all: Array<{ title: string }> = [m];\n`),
  "the same, in a `Map`": log('all.get("a")!.title = "b";', `${BASE}const all = new Map<string, { title: string }>([["a", m]]);\n`),
  "the same, in a field of a class": log("new Uses().rename();", `${BASE}class Uses { at: { title: string } = m; rename() { this.at.title = "b"; } }\n`),
  "the same, in a variable of the module": log('last.title = "b";', `${BASE}let last: { title: string } = m;\n`),
  "a member of what a function makes a `Proxy` of, by a cast at the call": log("void named.title;", `${TRACK}const named: { title: string } = track(plain) as Model;\n`),
  "a member of what a function makes a `Proxy` of, by a cast later": log("void named.title;", `${TRACK}const base = track(plain);\nconst named: { title: string } = base as Model;\n`),
  "a member of what a function makes a `Proxy` of, by `instanceof`": log("for (const p of all) void p.title;", `class Base { id = 1; }\nclass Model extends Base { title = "a"; }\nconst track = (x: Base): Base => new Proxy(x, ${TRAPS});\nconst w = track(new Model());\nconst all: Array<{ title: string }> = w instanceof Model ? [w] : [];\n`),
  "an accessor that a function gives to more than its type says": log("void named.title;", `interface Base { id: number }\nconst plain = { id: 1, title: "a" };\nfunction count(x: Base) { Object.defineProperty(x, "title", { get: () => ++LOG.n }); }\ncount(plain);\nconst named: { title: string } = plain;\n`),
  "a method that a function gives to more than its type says": log("named.open();", `interface Base { id: number }\nconst plain = { id: 1, open() {} };\nfunction count(x: Base) { Object.defineProperty(x, "open", { value: () => { LOG.n++; } }); }\ncount(plain);\nclass Named { open() {} }\nconst named: Named = plain;\n`),
  "a generator that is given a member": log("for (const x of steps) void x;", `function* stepsOf() { while (LOG.n < 9) yield ++LOG.n; }\nconst steps = Object.assign(stepsOf(), { label: "s" });\n`),
  "a generator behind an interface that has a member": log("for (const x of steps) void x;", `interface Steps extends Iterable<number> { label: string }\nfunction* stepsOf() { while (LOG.n < 9) yield ++LOG.n; }\nconst steps: Steps = Object.assign(stepsOf(), { label: "s" });\n`),
  "an iterator that a list is given later": log("for (const x of nums) void x;", "const nums = [1];\n(nums as any)[Symbol.iterator] = () => { LOG.n++; return [2].values(); };\n"),
  "a text that an object is given later": log("void `${row}`;", "const row = { a: 1 };\nObject.assign(row, { a: 2, toString() { return String(++LOG.n); } });\n"),
  "a text that an object is given later, of no member it has": log("void `${row}`;", "const row = { a: 1 };\nObject.assign(row, { toString() { return String(++LOG.n); } });\n"),
  "a text that an object is given later, by a parameter": log("void show(row);", "const row = { a: 1 };\nObject.assign(row, { a: 2, toString() { return String(++LOG.n); } });\nconst show = (x: object) => `${x}`;\n"),
  "a `Proxy` by `Proxy.revocable`": log("void client.name;", `${CLIENT_TYPE}const { proxy } = Proxy.revocable<Client>({ name: "a", size: 1 }, ${TRAPS});\nconst client: Client = proxy;\n`),
  "an accessor by `Object.create`": log("void client.name;", `${CLIENT_TYPE}const client: Client = Object.create(null, { name: { get: () => ++LOG.n } });\n`),
  "a `Proxy` by another name": log("void client.name;", `${CLIENT_TYPE}const P = Proxy;\nconst client = new P<Client>({ name: "a", size: 1 }, ${TRAPS});\n`),
  "a method of what a function makes": { pre: "function makeHits() { let n = 0; return { hit: () => { n++; }, hits() { return n; } }; }\nconst { hit, hits } = makeHits();\n", act: "hit();", look: "hits()" },
  "a method of what a function makes, of what it is given": log("hit();", "function makeHits(at: { n: number }) { return { hit: () => { at.n++; } }; }\nconst { hit } = makeHits(LOG);\n"),
  "one of them, renamed": log("add();", `${MAKE}const { hit: add } = make(LOG);\n`),
  "one of them that reads": reads("hits()", `${MAKE}const { hits } = make(LOG);\n`),
  "a method of the object that a function makes": log("h.hit();", `${MAKE}const h = make(LOG);\n`),
  "one of them that reads it": reads("h.hits()", `${MAKE}const h = make(LOG);\n`),
  "a method of one in a record": log("all.a.hit();", `${MAKE}const all = { a: make(LOG) };\n`),
  "a method of one in a `Map`": log('all.get("a")!.hit();', `${MAKE}const all = new Map([["a", make(LOG)]]);\n`),
  "a method of one that a `Map` is given": log('all.get("a")!.hit();', `${MAKE}const all = new Map<string, ReturnType<typeof make>>();\nall.set("a", make(LOG));\n`),
  "one of them that reads, in a `Map`": reads('all.get("a")!.hits()', `${MAKE}const all = new Map([["a", make(LOG)]]);\n`),
  "a method of an instance that is given it": log("h.hit();", `${HITS}const h = new Hits(LOG);\n`),
  "a method of an instance that is given it, in a `Map`": log('all.get("a")!.hit();', `${HITS}const all = new Map([["a", new Hits(LOG)]]);\n`),
  "a method of an instance that a function makes": log("h.hit();", `${HITS}const makeHits = (at: { n: number }) => new Hits(at);\nconst h = makeHits(LOG);\n`),
  "a method of what a function makes with another": log("hit();", `${MAKE}function outer(to: { n: number }) { return make(to); }\nconst { hit } = outer(LOG);\n`),
  "a method of what is in what a function makes with another": log("o.inner.hit();", `${MAKE}function outer(to: { n: number }) { return { inner: make(to) }; }\nconst o = outer(LOG);\n`),
  "a function made by one that a function makes": log("hit();", "const outer = (at: { n: number }) => () => ({ hit: () => { at.n++; } });\nconst { hit } = outer(LOG)();\n"),
  "a function that a function makes": log("hit();", "const hitter = (at: { n: number }) => () => { at.n++; };\nconst hit = hitter(LOG);\n"),
  "a method of what a function makes, by a name there": log("hit();", "function make(at: { n: number }) { const mine = at; return { hit: () => { mine.n++; } }; }\nconst { hit } = make(LOG);\n"),
  "a method of what a function makes, of a field it is given": log("hit();", "function make({ at }: { at: { n: number } }) { return { hit: () => { at.n++; } }; }\nconst { hit } = make({ at: LOG });\n"),
  "a method of what a function makes, of its default": reads("hits()", "function make(at = LOG) { return { hits: () => at.n }; }\nconst { hits } = make();\n"),
  "a method of what a function makes, beside one that is made there of another": log("make({ n: 0 }).hit(); hit();", `${MAKE}const { hit } = make(LOG);\n`),
  "a method that a function wraps": log("hit();", "function wrap(fn: () => number) { return () => fn(); }\nfunction make(at: { n: number }) { return { hit: wrap(() => at.n++) }; }\nconst { hit } = make(LOG);\n"),
  "a method of what a method makes, of its `this`": log("hit();", "class Hitter { at = LOG; make() { return () => { this.at.n++; }; } }\nconst hit = new Hitter().make();\n"),
  // What has its text, its number or its method from another object (#560).
  "a text that a member is given later": log('void `${all.row}`;', 'const all = { row: { a: 1 } };\nObject.assign(all.row, { toString() { return String(++LOG.n); } });\n'),
  "a text that a member is given later, by a name of it": log('const { row } = all; void `${row}`;', 'const all = { row: { a: 1 } };\nObject.assign(all.row, { toString() { return String(++LOG.n); } });\n'),
  "a text that a member is given later, of an object with a name": log('void `${all.row}`;', 'const loud = { toString() { return String(++LOG.n); } };\nconst all = { row: { a: 1 } };\nObject.assign(all.row, loud);\n'),
  "a text that a member is given later, of an `any`": log('void `${all.row}`;', 'const loud: any = { toString() { return String(++LOG.n); } };\nconst all = { row: { a: 1 } };\nObject.assign(all.row, loud);\n'),
  "a text that a member is given later, by a function": log('void `${all.row}`;', 'const all = { row: { a: 1 } };\nconst put = (x: object) => { Object.assign(x, { toString() { return String(++LOG.n); } }); };\nput(all.row);\n'),
  "a text that one of a list is given later": log('void `${all[0]}`;', 'const all = [{ a: 1 }];\nObject.assign(all[0]!, { toString() { return String(++LOG.n); } });\n'),
  "a text that one of a `Map` is given later": log('void `${all.get("a")}`;', 'const all = new Map([["a", { a: 1 }]]);\nObject.assign(all.get("a")!, { toString() { return String(++LOG.n); } });\n'),
  "a text that a spread gives": log('void `${row}`;', 'const loud = { toString() { return String(++LOG.n); } };\nconst row = { a: 1, ...loud };\n'),
  "a text that a spread gives, behind a type": log('void `${all.row}`;', 'const loud = { toString() { return String(++LOG.n); } };\nconst all: { row: { a: number } } = { row: { a: 1, ...loud } };\n'),
  "a text that `Object.assign` gives to what it makes": log('void `${all.row}`;', 'const loud = { toString() { return String(++LOG.n); } };\nconst all = { row: Object.assign({ a: 1 }, loud) };\n'),
  "a number that a member is given later": log('void +all.row;', 'const all = { row: { a: 1 } };\nObject.assign(all.row, { valueOf() { return ++LOG.n; } });\n'),
  "a `then` that a member is given later": log('await all.row;', 'const all = { row: { a: 1 } };\nObject.assign(all.row, { then(f: (x: number) => void) { f(++LOG.n); } });\n'),
  "a member that is copied through `any`": log('hooks.note();', 'const loud: any = { note() { LOG.n++; } };\nconst hooks: { note(): void } = { note() {} };\nhooks.note = loud.note;\n'),
  "a member that is copied through `any`, by its name": log('hooks.note!();', 'const loud: any = { note() { LOG.n++; } };\nconst hooks: Record<string, () => void> = { note() {} };\nfor (const k of ["note"]) hooks[k] = loud[k];\n'),
  "a row behind a `Proxy`, read as a row": log('const all: Array<{ body: string }> = [track((await ctx.db.query("docs").first())!) as Doc<"docs">]; void all[0]!.body;', `const track = (x: { _id: unknown }): { _id: unknown } => new Proxy(x, ${TRAPS});\n`),
  // The parameter of a callback.
  "an object that the callback of a list gives": box("pick([box])!.n = 5;", "function pick(xs: Box[]) { return xs.map((x) => x)[0]; }\n"),
  "an object that a callback keeps in a variable": box("pick([box])!.n = 5;", "function pick(xs: Box[]) { let r: Box | undefined; xs.forEach((x) => { r = x; }); return r; }\n"),
};

// A `this` that a function declares is no argument of its calls: each way that a parameter is used, with it and without.
const PLAIN = 'interface Other { title: string }\nconst other: Other = { title: "a" };\n';
const THIS: Record<string, (self: string) => Effect> = {
  "is changed": (self) => box("mark(box);", `function mark(${self}st: Box) { st.n++; }\n`),
  "is changed, the second": (self) => box("mark(1, box);", `function mark(${self}by: number, st: Box) { st.n += by; }\n`),
  "is changed, among the rest": (self) => box("mark(1, box);", `function mark(${self}by: number, ...all: Box[]) { all[0]!.n += by; }\n`),
  "is changed, in a list of its own": (self) => box("mark([box]);", `function mark(${self}all: Box[]) { for (const st of all) st.n++; }\n`),
  "is changed, by a second function": (self) => box("twice(box);", `function mark(${self}st: Box) { st.n++; }\nfunction twice(${self}st: Box) { mark(st); }\n`),
  "is changed, of a callback": (self) => box("[box].forEach(mark);", `function mark(${self}st: Box) { st.n++; }\n`),
  "is changed, of a callback that is written there": (self) => box(`[box].forEach(function (${self}st: Box) { st.n++; });`),
  "is given back, and changed": (self) => box("same(box).n++;", `function same(${self}st: Box) { return st; }\n`),
  "is put in what it is given": (self) => box("const into: { at?: Box } = {}; put(into, box); into.at!.n++;", `function put(${self}into: { at?: Box }, st: Box) { into.at = st; }\n`),
  "is changed, by a method": (self) => box("tools.mark(box);", `const tools = { mark(${self}st: Box) { st.n++; } };\n`),
  "is a `Proxy`": (self) => log("void label(client);", `${CLIENT}function label(${self}p: { name: string }) { return p.name; }\n`),
  "is a `Proxy`, and `unknown`": (self) => log("void print(client);", `${CLIENT}function print(${self}x: unknown) { return JSON.stringify(x); }\n`),
  "is a model behind a `Proxy`": (self) => log("rename(m);", `${BASE}function rename(${self}p: { title: string }) { p.title = "b"; }\n`),
  "is made a `Proxy` of": (self) => log("void named.title;", `${PLAIN}function watch<T extends object>(${self}x: T): T { return new Proxy(x, ${TRAPS}); }\nconst named = watch(other);\n`),
  "is given an accessor": (self) => log("void other.title;", `${PLAIN}function count(${self}x: object) { Object.defineProperty(x, "title", { get: () => ++LOG.n }); }\ncount(other);\n`),
  "is given a `Proxy` later": (self) => log("const row: Record<string, unknown> = {}; put(row); void print(row);", `${CLIENT}function put(${self}x: Record<string, unknown>) { x.client = client; }\nfunction print(${self}x: unknown) { return JSON.stringify(x); }\n`),
  "is given a text later": (self) => log("void show(row);", `const row = { a: 1 };\nfunction put(${self}x: object) { Object.assign(x, { toString() { return String(++LOG.n); } }); }\nput(row);\nfunction show(${self}x: object) { return \`\${x}\`; }\n`),
};
const ASKED = "{ getOwnPropertyDescriptor: (x: any, k) => (LOG.n++, Reflect.getOwnPropertyDescriptor(x, k)), has: (x: any, k) => (LOG.n++, k in x) }";
const OWNS = "Object.prototype.hasOwnProperty.call";
Object.assign(EFFECTS, {
  "`hasOwnProperty.call` of a `Proxy`": log(`void ${OWNS}(client, "a");`, `${CLIENT_TYPE}const client = new Proxy<Client>({ name: "a", size: 1 }, ${ASKED});\n`),
  "`hasOwnProperty.call` of a `Proxy` of any type": log(`void ${OWNS}(client, "a");`, `const client: any = new Proxy({} as any, ${ASKED});\n`),
  "`hasOwnProperty.call` of a `Proxy` behind a record": log(`void ${OWNS}(client, "a");`, `const client: Record<string, number> = new Proxy({} as any, ${ASKED});\n`),
  "`hasOwnProperty.call`, by a `const`, of a `Proxy`": log(`void has.call(client, "a");`, `${CLIENT_TYPE}const has = Object.prototype.hasOwnProperty;\nconst client = new Proxy<Client>({ name: "a", size: 1 }, ${ASKED});\n`),
  "`hasOwnProperty.call` with a name that says what it is": log(`void ${OWNS}({ a: 1 }, key as any);`, "const key = { toString() { LOG.n++; return \"a\"; } };\n"),
  "another `hasOwnProperty`": log(`void ${OWNS}({ a: 1 }, "a");`, "Object.prototype.hasOwnProperty = function () { LOG.n++; return true; };\n"),
  "another `call` of `hasOwnProperty`": log(`void ${OWNS}({ a: 1 }, "a");`, "Object.prototype.hasOwnProperty.call = (() => { LOG.n++; return true; }) as any;\n"),
  "another `hasOwnProperty`, of an object of the app": log(`void own.hasOwnProperty.call({ a: 1 }, "a");`, "const own = { hasOwnProperty() { LOG.n++; return true; } };\n"),
  "a `Proxy` of any type, by `in`": log(`void ("a" in client);`, `const client: any = new Proxy({} as any, ${ASKED});\n`),
  "a `Proxy` of any type, by `Object.keys`": log(`void Object.keys(client);`, "const client: any = new Proxy({} as any, { ownKeys: (x: any) => (LOG.n++, Reflect.ownKeys(x)) });\n"),
  "a `Proxy` of any type, by `for (const k in …)`": log(`for (const k in client) void k;`, "const client: any = new Proxy({} as any, { ownKeys: (x: any) => (LOG.n++, Reflect.ownKeys(x)) });\n"),
  "a `Proxy` of any type behind another, by `in`": log(`void ("size" in told({ client }.client));`, `${CLIENT_TYPE}const client: any = new Proxy({} as any, ${ASKED});\nconst told = (x: Client): Client => x;\n`),
  "a `Proxy` of any type, by `Object.hasOwn`": log(`void Object.hasOwn(client, "a");`, `const client: any = new Proxy({} as any, ${ASKED});\n`),
  // (The same questions by their other names.)
  "a `Proxy` of any type, by `Reflect.has`": log(`void Reflect.has(client, "a");`, `const client: any = new Proxy({} as any, ${ASKED});\n`),
  "a `Proxy` of any type, by `Object.getOwnPropertyDescriptor`": log(`void Object.getOwnPropertyDescriptor(client, "a");`, `const client: any = new Proxy({} as any, ${ASKED});\n`),
  ...Object.fromEntries(["Object.getOwnPropertyNames", "Object.getOwnPropertySymbols", "Object.getOwnPropertyDescriptors", "Reflect.ownKeys"].map((by) => [`a \`Proxy\` of any type, by \`${by}\``, log(`void ${by}(client);`, "const client: any = new Proxy({} as any, { ownKeys: (x: any) => (LOG.n++, Reflect.ownKeys(x)) });\n")])),
});
for (const [k, of] of Object.entries(THIS)) {
  EFFECTS[`a parameter that ${k}`] = of("");
  EFFECTS[`a parameter behind a \`this\` that ${k}`] = of("this: void, ");
}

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
  // (Most of them change a value of the module, which is refused before any two calls are held to each other: not here.)
  const { find } = ModuleState.prototype;
  beforeAll(() => void (ModuleState.prototype.find = function* () {}));
  afterAll(() => void (ModuleState.prototype.find = find));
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
  "`hasOwnProperty.call`": 'const doc = await ctx.db.query("docs").first(); return Object.prototype.hasOwnProperty.call(PLANS, doc?.body ?? "") || Object.prototype.hasOwnProperty.call(doc ?? {}, "body") ? 1 : 0;',
  "`JSON`": 'const doc = await ctx.db.query("docs").first(); return JSON.stringify(doc) === JSON.stringify({ a: [doc?.body] }) ? JSON.parse("1") : null;',
  "`Intl`, `URL`, and a regular expression": 'await ctx.db.query("docs").first(); return [new Intl.NumberFormat("en").format(1), new URL("https://a.b/c?d=1").searchParams.get("d"), /a(b)/.exec("ab")?.[1], "a".replace(/a/g, "b")];',
  "`crypto`": 'await ctx.db.query("docs").first(); return crypto.randomUUID().slice(0, 8);',
  "an object that it makes": "await ctx.db.query(\"docs\").first(); const a = new Money(1).plus(new Money(2)); a.note = 'x'; return `${a.cents} ${a.note}`;",
  "a list that it sorts": 'const xs = (await ctx.db.query("docs").collect()).map((d) => d.body); xs.sort(); xs.reverse(); return xs.slice(0, 2).concat(["z"]);',
  "branches and loops": 'let n = 0; for (let i = 0; i < 3; i++) { if (i === 1) continue; n += i; } while (n > 1) n--; do n++; while (n < 1); switch (n) { case 1: n = 2; break; default: n = 3; } const doc = await ctx.db.query("docs").first(); return doc ? n : -n;',
  "an error": 'const doc = await ctx.db.query("docs").first(); try { if (doc?.body === "") throw new Error(`empty ${doc._id}`); } catch (e) { return e instanceof Error ? e.message : String(e); } return typeof doc;',
  "a function that calls itself": 'await ctx.db.query("docs").first(); return sum([1, [2, [3]]]);',
  "options, a record of roles, a change, and what is waited for": 'const doc = await ctx.db.query("docs").first(); const input: Options = { title: doc?.body ?? "", limit: 2 }; const delta: Delta = { count: 1 }; const title = await titled(ctx, input); return [title, { ...input, ...delta }, ROLES[input.title]?.includes("a"), "limit" in input, Object.entries(delta).length, `${input.title}`, input.tags?.[0]];',
  "a member that is given where there is one": 'const { tag, note }: { tag?: string; note?: string } = { note: "a" }; return { id: 1, ...(note ? { note } : {}), ...(tag && { tag }) };',
  "a copy of a row": 'const row = await ctx.db.query("docs").first(); const copy: Record<string, unknown> = { ...row }; delete copy.body; return copy[row ? "a" : "b"];',
  "what a type parameter extends": 'const doc = await ctx.db.query("docs").first(); return [mask({ name: "a", stock: 1 }).name, best([{ status: doc ? "a" : null }]), rowOf("notes", { body: "a" })];',
  "a part of a row, by an `object`": 'const row = await ctx.db.query("docs").first(); return row ? part("notes", row) : part("tags", { label: "a" });',
  "a part of a row, printed": 'const row = await ctx.db.query("docs").first(); return row ? print(part("notes", row)) === print(part("notes", { ...row, body: "b" })) : null;',
  "a member of what a function makes": 'return inZone(5) + (isZone("a") ? 1 : 0);',
  "a member of what a function makes, that reads what it is given": 'await ctx.db.query("docs").first(); return isNamed("a") || names.has("b");',
  "what a callback is given to put somewhere, by a function that is given where": 'const out: string[] = []; await fill(ctx, out, await ctx.db.query("docs").collect()); return out;',
  "the entries of a record": 'await ctx.db.query("docs").first(); const out: string[] = []; for (const [k, names] of Object.entries(ROLES)) for (const name of names) out.push(k + name); for (const k in ROLES) out.push(k); return JSON.stringify({ out, roles: ROLES });',
  "a row of a table that is a type parameter": 'const row = (await ctx.db.query("docs").first()) as AnyRow<"docs"> | null; return row ? ownerOf(row) : null;',
  "a name that may be there": 'const user = (await ctx.db.query("docs").first()) as { name?: string | null } | null; return user?.name ?? "a";',
  "a row by its id": 'const doc = await ctx.db.query("docs").first(); const same = doc && (await ctx.db.get(doc._id)); return same?.body ?? null;',
};
const STILL_PRE = `import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import * as limits from "./limits";
import { MAX } from "./limits";
const LIMIT = 3;
const PLANS = { free: { limit: 1, names: ["a"] }, pro: { limit: 5, names: ["a", "b"] } } as const;
const ORDER = ["a", "b"];
enum Kind { A, B }
class Units { static readonly day = 86_400_000; }
class Money { note?: string; constructor(readonly cents: number) {} plus(x: Money) { return new Money(this.cents + x.cents); } }
interface Options { title: string; limit?: number; tags?: string[] }
interface Delta { count: number }
const ROLES: Record<string, string[]> = { owner: ["a"], guest: [] };
async function titled(ctx: QueryCtx, { title, limit = 1 }: Options) { const doc = await ctx.db.query("docs").first(); return doc ? title.slice(0, limit) : title; }
type Settings = { stock?: number | null; name: string };
function mask<T extends Settings>(settings: T): T { const out: T = { ...settings }; if (out.stock) out.stock = null; return out; }
function best<T extends { status: string | null }>(xs: readonly T[]) { for (const x of xs) if (x.status) return x; return null; }
type Tables = { notes: { body: string }; tags: { label: string } };
function rowOf<K extends keyof Tables>(k: K, record: unknown) { const row = record as Tables[K]; return [k, "a"].includes("b") ? null : { ...row }; }
const SKIP: Record<string, string[]> = { notes: ["at"] };
function part(table: string, row: object) { const skip = SKIP[table]; if (!skip) return row; const copy: Record<string, unknown> = { ...row }; for (const k of skip) delete copy[k]; return copy; }
function print(value: unknown) { return JSON.stringify(value).length; }
function makeClock() { const day = 86400; const inZone = (at: number) => at % day; return { inZone, isZone(z: string) { return z.length > day; } }; }
const { inZone, isZone } = makeClock();
function makeNames(all: readonly string[]) { return { isNamed: (x: string) => all.includes(x), has: (x: string) => all.indexOf(x) >= 0 }; }
const { isNamed } = makeNames(ORDER);
const names = makeNames(ORDER);
async function each<T>(xs: readonly T[], fn: (x: T) => Promise<void>) { for (const x of xs) await fn(x); }
async function fill(ctx: QueryCtx, out: string[], docs: readonly { body: string }[]) { await each(docs, async (d) => { await ctx.db.query("docs").first(); out.push(d.body); }); }
type AnyRow<T extends string> = { [x: string]: any; _id: Id<T> };
function ownerOf<T extends string>(row: AnyRow<T>) { return row.ownerId === "a" ? row.title : null; }
type Nested = number | Nested[];
function sum(x: Nested): number { return typeof x === "number" ? x : x.reduce<number>((n, y) => n + sum(y), 0); }
void v; void (null as unknown as Doc<"docs">);
`;
const LIMITS = 'export const MAX = 5;\nexport const NAMES = ["a", "b"];\nexport const of = (k: string) => NAMES.includes(k);\n';
const MODEL = `import type { GenericId } from "convex/values";
export type Id<T extends string> = GenericId<T>;
export type Doc<T extends string> = { _id: Id<T>; _creationTime: number; body: string; tags?: string[] };
`;
/** Beside them, an app that has every one of those forms, of names that none of them asks for. */
const NOISE = `let n = 0;
export class Noise { get noise() { return ++n; } set noise(x: number) { n = x; } toJSON() { return ++n; } toString() { return String(++n); } valueOf() { return ++n; } }
export const steps = { noisy: true, *[Symbol.iterator]() { yield ++n; } };
`;
/** One that traps what is read of a few objects of its own. */
const TRAPPED = `import type { GenericDatabaseReader } from "./_generated/server";
let n = 0;
interface Store { insert(table: string): void; patch(table: string, row: object): void; size: number }
const store: Store = { insert() {}, patch() {}, size: 0 };
function insert() { n++; }
export const watched = new Proxy(store, { get(target, name) { if (name === "insert") return insert; const v = Reflect.get(target, name, target); return typeof v === "function" ? v.bind(target) : v; } });
class Audited { auditId = 1; constructor() { return new Proxy(this, { set(t: any, k, v) { t[k] = v; n++; return true; } }); } }
export class Invoice extends Audited { total = 1; name = "a"; }
interface Db { query(t: string): Cursor; system: Sys }
interface Sys { query(t: string): Cursor; stats: { isReady: boolean } }
interface Cursor { take(n: number): Promise<unknown[]> }
const watch = <T extends object>(target: T, names: readonly string[]) => new Proxy(target, { get(inner, name, receiver) { if (names.includes(String(name))) n++; return Reflect.get(inner, name, receiver) as unknown; } });
export const seen = (ctx: { db: Db; scheduler: Store }) => ({ ...ctx, db: watch(ctx.db, ["insert"]), scheduler: watch(ctx.scheduler, ["runAfter"]) });
export function narrow(db: Db): { db: Db } {
  let inner: object | undefined;
  const wrap = <R extends object>(reader: R): R => new Proxy(reader, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (name === "system") { inner ??= wrap(value as object); return inner; }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrap(db) };
}
export const deep = <R extends object>(reader: R): R => new Proxy(reader, { get(target, key) { n++; const value = Reflect.get(target, key, target) as unknown; if (typeof value === "function") return value.bind(target); return typeof value === "object" && value !== null ? deep(value) : value; } });
export const other = <R extends object>(reader: R): R => new Proxy(reader, { get(target, key) { const value = Reflect.get(target, key, target) as unknown; if (key !== "system") return typeof value === "function" ? value.bind(target) : value; return other(value as object); } });
export const both = (db: GenericDatabaseReader) => [deep(db), other(db)];
export const lazy = new Proxy({} as Store, { get: () => ++n }) as Store;
Object.defineProperty(store, "size", { get: () => ++n });
Object.setPrototypeOf(store, { drop() { n++; } });
const list = () => n;
const open = () => ++n;
export const routes = {};
Object.defineProperties(routes, { list: { value: list }, open: { value: open, enumerable: true } });
export class Refused extends Error { constructor() { super("refused"); Object.setPrototypeOf(this, new.target.prototype); } }
export class Late extends Error { constructor() { super("late"); Object.setPrototypeOf(this, Late.prototype); } }
export const total: any = {};
export const count = (k: string) => { total[k]++; total[k] += 1; total[k] -= 2; --total[k]; };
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
    // (`String(e)`, of whatever is caught: one of those texts may be its own. So may an accessor be an entry's.)
    [", in an app that has accessors, iterators and texts of its own", { "noise.ts": NOISE }, ["an error", "the entries of a record", "a part of a row, printed"]],
    // (`t[k] = v`, of a `t` and a `v` of type `any`, may be the `plus` of what it makes.)
    [", in an app that has a `Proxy`, and objects that are given members by a descriptor", { "trapped.ts": TRAPPED }, ["an error", "an object that it makes"]],
  ] as Array<[string, Files, string[]]>)("all of them%s", (_, more, except) => {
    const r = migrateFiles(files(more));
    const names = Object.keys(STILL);
    const left = names.filter((_, i) => /handler: async/.test(new RegExp(`export const f${i} = .*`).exec(r.outputs["a.ts"]!)![0]));
    expect(left.filter((n) => !except.includes(n)).map((n) => [n, r.findings.filter((f) => f.message.includes(` f${names.indexOf(n)} `)).map((f) => f.message)])).toEqual([]);
    expect(r.findings.filter((f) => f.severity !== "info" && f.code !== "sync-value" && f.file === "a.ts" && !except.some((n) => f.message.includes(` f${names.indexOf(n)} `))).map((f) => f.message)).toEqual([]);
  });
});

describe("what a trigger is told of a write, where the app has a `Proxy`", () => {
  const P = `export interface Mailer { send(to: string): string; name: string }
export const lazy = (make: () => Mailer): Mailer => new Proxy({} as Mailer, { get: (_t, k) => Reflect.get(make(), k) });
export const mailer = () => lazy(() => ({ send: (to) => to, name: "a" }));
`;
  const APP = `import { mutation } from "./fn";
import type { MutationCtx } from "./_generated/server";
async function mark(ctx: MutationCtx, shelf: string) { const rows: { _id: string; shelf: string }[] = await ctx.db.query("books").collect(); await Promise.all(rows.filter((r) => r.shelf === shelf).map((r) => ctx.db.patch(r._id, { n: 1 }))); }
export const m = mutation({ args: {}, handler: async (ctx, { id }: { id: string }) => { try { await mark(ctx, id); } catch { return "no"; } return "yes"; } });
`;
  const PATCH = 'await ctx.db.patch(d.shelf, { name: "t" });';
  const TOUCH = `async function touch(ctx: MutationCtx, d: any) { if (d?.shelf) ${PATCH} }\n`;
  const app = (body: string, { more = TOUCH, other = "", register = `triggers.register("books", async (ctx, change) => { ${body} });` } = {}) => ({
    "fn.ts": `import { customMutation, customCtx } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import { mutation as raw, type MutationCtx } from "./_generated/server";
import { mailer } from "./p";
export const triggers = new Triggers<any>();
${more}${register}
export const mutation = customMutation(raw, customCtx(triggers.wrapDB));
`,
    "a.ts": APP,
    "p.ts": `${P}${other}`,
  });
  /** What is said of the `Promise.all` of `mark`, and what it becomes. */
  const mark = (files: Record<string, string>) => {
    const r = migrateFiles(files);
    return { why: r.findings.filter((x) => x.code === "async-helper").map((x) => x.message).join("\n"), out: r.outputs["a.ts"] ?? "" };
  };
  const CALL = "await touch(ctx, change.newDoc);";
  it.each<[string, Record<string, string>]>([
    ["read there", app(`if (change.newDoc?.shelf) await ctx.db.patch(change.newDoc.shelf, { name: change.id });`)],
    ["by a `const` of either row", app(`const d = change.newDoc ?? change.oldDoc; if (d) ${PATCH}`)],
    ["by a `const`, cast", app(`const d = (change.newDoc ?? change.oldDoc) as { shelf: string } | null; if (d) ${PATCH}`)],
    ["by a pattern", app(`const { newDoc: d } = change; if (d) ${PATCH}`)],
    ["by the pattern of the parameter", app("", { register: `triggers.register("books", async (ctx, { newDoc: d }) => { if (d) ${PATCH} });` })],
    ["a member of a member of it", app(`const d = change.newDoc; if (d?.meta.a.b) ${PATCH}`)],
    ["by a helper that is given a row", app("await touch(ctx, change.newDoc ?? change.oldDoc);")],
    ["by a helper that is given all of it", app("await seen(ctx, change);", { more: `${TOUCH}async function seen(ctx: MutationCtx, of: any) { ${CALL.replace("change", "of")} }\n` })],
    ["by a helper that asks for an object of anything", app(CALL, { more: TOUCH.replace("d: any", "d: Record<string, any> | null") })],
    ["by a trigger with a name", app("", { more: `${TOUCH}async function booksChanged(ctx: MutationCtx, change: any) { ${CALL} }\n`, register: 'triggers.register("books", booksChanged);' })],
    ["where a number is put in it", app(`const d = change.newDoc; if (d) d.seen = 1; ${CALL}`)],
    ["where a helper gives a member of it", app(`if (shelfOf(change.newDoc) === "a") ${CALL}`, { more: `${TOUCH}const shelfOf = (d: any): string => d?.shelf;\n` })],
  ])("%s: it is a row, which runs nothing", (_, files) => {
    const { why, out } = mark(files);
    expect(why).not.toMatch(/not known/);
    expect(out).toContain("runAll(rows.filter(");
  });
  // (The row of a table that is a type parameter has any member: `{ [x: string]: any; _id: Id<T> }`.)
  const TYPED = `type Id<T> = string & { __tableName: T };
type Tables = Record<string, { document: any }>;
type Row<DM extends Tables, T extends keyof DM> = T extends keyof DM ? { [x: string]: any; _id: Id<T> } & DM[T]["document"] : never;
export type Change<DM extends Tables, T extends keyof DM> = { id: Id<T> } & ({ operation: "insert"; oldDoc: null; newDoc: Row<DM, T> } | { operation: "delete"; oldDoc: Row<DM, T>; newDoc: null });
export declare class Triggers<DM extends Tables> { register<T extends keyof DM>(table: T, f: (ctx: any, change: Change<DM, T>) => Promise<void>): void; wrapDB: <C>(ctx: C) => C }
`;
  const generic = (body: string, more = "") => {
    const files = app("", { more: `${more}${'type Data = { books: { document: { shelf: string } }; shelves: { document: { shelf: string } } };\n'}`, register: `const TABLES = ["books", "shelves", "logs"] as const;\nfunction follow<T extends "books" | "shelves">(table: T) {\n  triggers.register(table, async (ctx, change) => { const d = change.newDoc ?? change.oldDoc; if (!d) return; ${body} });\n}\nfor (const t of TABLES) if (t !== "logs") follow(t);` });
    return { ...files, "fn.ts": files["fn.ts"].replace("Triggers<any>", "Triggers<Data>"), "../node_modules/convex-helpers/server/triggers.d.ts": TYPED };
  };
  it("of a table that a loop gives the function that registers it: it is a row, too", () => {
    const { why, out } = mark(generic("await ctx.db.patch(d.shelf, { name: change.id });"));
    expect(why).not.toMatch(/not known/);
    expect(out).toContain("runAll(rows.filter(");
  });
  it("of such a table, which is given what a `Proxy` may be: stays not known", () => {
    const { why, out } = mark(generic("(d as any).meta = mailer(); await ctx.db.patch(d.shelf, { name: change.id });"));
    expect(why).toMatch(/what an element changes is not known, by `/);
    expect(out).not.toContain("runAll(");
  });
  // What a trigger makes of such a row, and a `Proxy` of the app that may be of anything.
  const ANYTHING = 'export const lazy = <T extends object>(make: () => T): T => new Proxy({} as T, { get: (_t, k) => Reflect.get(make(), k) });\nexport const card = lazy(() => ({ shelf: "a" }));\n';
  const made = (body: string, more = "", register?: string) => {
    const files = generic(body, more);
    if (register) files["fn.ts"] = files["fn.ts"].replace("const TABLES", `${register}\nconst TABLES`);
    return { ...files, "fn.ts": files["fn.ts"].replace("import { mailer }", "import { card, mailer }"), "p.ts": P + ANYTHING, "a.ts": APP.replace("{ _id: string; shelf", "{ _id: string; _creationTime: number; shelf") };
  };
  const NOTE = 'async function note(ctx: MutationCtx, to: { shelf: string; of?: string }) { await ctx.db.insert("logs", { name: to.shelf + (to.of ?? "") }); }\n';
  const TEXT = `const SKIP = ["seen", "count"] as const;
function textOf(doc: object | null) {
  if (!doc) return "";
  const copy: Record<string, unknown> = { ...doc };
  for (const k of SKIP) delete copy[k];
  return JSON.stringify(copy);
}
`;
  const DUE = `type Due = { shelf: string };
function put(all: Map<string, Due>, d: Due) { all.set(d.shelf, d); }
async function apply(db: MutationCtx["db"], d: Due, now: number) { await db.insert("logs", { name: d.shelf + now }); }
`;
  // The two rows are compared as texts, without the members that a table leaves out; the table may leave none out.
  const PRINTS = {
    "a function that calls itself for each member": 'function print(x: unknown): string { if (x === null || typeof x !== "object") return JSON.stringify(x) ?? ""; if (Array.isArray(x)) return `[${x.map(print).join()}]`; return Object.keys(x).sort().map((k) => `${k}:${print((x as Record<string, unknown>)[k])}`).join(); }',
    "one that goes over the entries": 'function print(x: unknown): string { if (x === null || typeof x !== "object") return JSON.stringify(x) ?? ""; if (Array.isArray(x)) return `[${x.map(print).join()}]`; return Object.entries(x).map(([k, y]) => `${k}:${print(y)}`).join(); }',
    "one that puts the members in order first": "function sorted(x: unknown): unknown { if (Array.isArray(x)) return x.map(sorted); if (x && typeof x === \"object\") return Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted((x as Record<string, unknown>)[k])])); return x; }\nconst print = (x: unknown) => JSON.stringify(sorted(x));",
  };
  const shown = (print: string, part = "const copy: Record<string, unknown> = { ...doc }; for (const k of out) delete copy[k]; return copy;", more = "") =>
    made('if (change.oldDoc && change.newDoc && print(shown(table, change.oldDoc)) === print(shown(table, change.newDoc))) return; await note(ctx, { shelf: d.shelf, of: change.id });', `${NOTE}const LEFT_OUT: Partial<Record<string, readonly string[]>> = { books: ["seen"] };\nfunction shown(table: string, doc: object) { const out = LEFT_OUT[table]; if (!out) return doc; ${part} }\n${print}\n${more}`);
  const EACH = 'for (const x of all.values()) if (x.shelf) await apply(ctx.innerDb, x, Date.now());';
  const SAME = 'if (textOf(change.oldDoc) === textOf(change.newDoc)) return; await ctx.db.insert("logs", { name: d.shelf });';
  const MAP = "const all = new Map<string, Due>();";
  it.each<[string, Record<string, string>]>([
    ["is read, by `||`", made('const e = change.newDoc || change.oldDoc; if (e) await ctx.db.insert("logs", { name: e.shelf });')],
    ["is read, by `? :`", made('const e = change.newDoc ? change.newDoc : change.oldDoc; if (e) await ctx.db.insert("logs", { name: e.shelf });')],
    ["gives a member to a helper, in an object", made("await note(ctx, { shelf: d.shelf, of: change.id });", NOTE)],
    ["gives it in an object that has a name", made("const to = { shelf: d.shelf, of: change.id }; await note(ctx, to);", NOTE)],
    ["gives it to a helper of a helper", made("await twice(ctx, { shelf: d.shelf });", `${NOTE}async function twice(ctx: MutationCtx, to: { shelf: string }) { await note(ctx, to); await note(ctx, { ...to, of: "b" }); }\n`)],
    ["is copied, without some of its members, to be compared", made(SAME, TEXT)],
    ["is put in a `Map` that is made there", made(`${MAP} all.set(d.shelf, d); ${EACH}`, DUE)],
    ["is put in a `Map` by a helper that is given it", made(`${MAP} for (const e of [change.oldDoc, change.newDoc]) if (e) put(all, e); ${EACH}`, DUE)],
    ["is put in a `Map` as an object of its members", made(`${MAP} put(all, { shelf: d.shelf }); ${EACH}`, DUE)],
    ["is put in a list", made("const all: Due[] = []; all.push(d); for (const x of all) await apply(ctx.innerDb, x, 1);", DUE)],
    ["is scheduled", made('await ctx.scheduler.runAfter(0, "a:m" as any, { id: change.id, shelf: d.shelf }); await ctx.db.insert("logs", { name: d.shelf });')],
    ...Object.entries(PRINTS).map(([by, print]): [string, Record<string, string>] => [`is compared as a text, by ${by}`, shown(print)]),
  ])("of such a table, which %s: it is a row, too", (_, files) => {
    const { why, out } = mark(files);
    expect(why).not.toMatch(/not known/);
    expect(out).toContain("runAll(rows.filter(");
  });
  it.each<[string, Record<string, string>]>([
    ["gives a helper an object that has a `Proxy`", made("await note(ctx, { shelf: d.shelf, of: card as any });", NOTE.replace("to.of ??", "(to.of as any)?.shelf ??"))],
    ["gives a helper an object, and another call gives it a `Proxy`", made("await note(ctx, { shelf: d.shelf }); await note(ctx, card);", NOTE)],
    ["gives a helper an object that has an accessor", made("await note(ctx, { get shelf() { return card.shelf; } });", NOTE)],
    ["gives a helper an object that has another prototype", made("await note(ctx, { __proto__: card, of: d.shelf } as any);", NOTE)],
    ["gives a helper an object that a `Proxy` is put in later", made("const to: any = { of: d.shelf }; to.shelf = card; await note(ctx, to);", NOTE.replace("to.shelf +", "(to.shelf as any).shelf +"))],
    ["gives a helper an object that a package is given too", made("const to = { shelf: d.shelf }; install(to); await note(ctx, to);", `import { install } from "watch-rows";\n${NOTE}`)],
    ["gives a helper an object that `Object.setPrototypeOf` is given too", made("const to = { shelf: d.shelf }; Object.setPrototypeOf(to, card); await note(ctx, to);", NOTE)],
    ["gives a helper that a package may call", made("await note(ctx, { shelf: d.shelf }); install(note);", `import { install } from "watch-rows";\n${NOTE}`)],
    ["gives a helper that puts a `Proxy` in it", made("await note(ctx, { shelf: d.shelf });", NOTE.replace("{ await", "{ (to as any).shelf = card; await"))],
    ["is copied with a `Proxy` in the copy", made(SAME, TEXT.replace("for (const k", "copy.more = card; for (const k"))],
    ["is copied by a function that a `Proxy` is given to", made(`textOf(card); ${SAME}`, TEXT)],
    ["is copied over a `Proxy`", made(SAME, TEXT.replace("{ ...doc }", "{ ...card, ...doc }"))],
    ["is put in a `Map` that has a `Proxy` too", made(`${MAP} put(all, d); all.set("b", card); ${EACH}`, DUE)],
    ["is put in a `Map` by a helper that is given a `Proxy` too", made(`${MAP} put(all, d); put(all, card); ${EACH}`, DUE)],
    ["is put in a `Map` that starts with something", made(`const all = new Map<string, Due>([["b", card]]); put(all, d); ${EACH}`, DUE)],
    ["is put in a `Map` that a package is given", made(`${MAP} put(all, d); install(all); ${EACH}`, `import { install } from "watch-rows";\n${DUE}`)],
    ["is put in a `Map` of another file's", { ...made(`put(all, d); ${EACH}`, `export const all = new Map<string, Due>();\n${DUE}`), "b.ts": 'import { all } from "./fn";\nimport { card } from "./p";\nall.set("b", card);\n' }],
    ["is taken out of a `Map`, and given a `Proxy`", made(`${MAP} put(all, d); for (const x of all.values()) (x as any).meta = card; ${EACH}`, DUE)],
    ["is taken out of a `Map` by its key, and given a `Proxy`", made(`${MAP} put(all, d); (all.get(d.shelf) as any).meta = card; await ctx.db.patch(d.shelf, { name: "t" });`, DUE)],
    ["is taken out of a `Map` by a helper, and given a `Proxy`", made(`${MAP} put(all, d); spoil(all); ${EACH}`, `${DUE}function spoil(all: Map<string, Due>) { all.forEach((x) => { (x as any).meta = card; }); }\n`)],
    ["is put in a list that another one is spread in", made("const all: Due[] = []; all.push(d); all.push(...[card]); for (const x of all) await apply(ctx.innerDb, x, 1);", DUE)],
    ...Object.entries(PRINTS).flatMap(([by, print]): Array<[string, Record<string, string>]> => [
      [`is compared as a text, where the copy has a \`Proxy\`, by ${by}`, shown(print, "const copy: Record<string, unknown> = { ...doc }; copy.more = card; return copy;")],
      [`is compared as a text, where a list with a \`Proxy\` is printed too, by ${by}`, shown(print, undefined, "export const all = [card].map(print);")],
      [`is compared as a text, where the function goes where its calls are not seen, by ${by}`, shown(print, undefined, 'import { install } from "watch-rows";\ninstall(print);')],
    ]),
    ["is compared as a text, by one that puts a `Proxy` in the lists that it goes over", shown(PRINTS["one that goes over the entries"].replace("return `[", "(x as any).at = card; return `["))],
    ["is compared as a text, by one that puts a `Proxy` in what it makes of it", shown(PRINTS["one that puts the members in order first"].replace("[k, sorted(", '[k, k === "a" ? card : sorted('))],
    ["is compared as a text, by one that puts it in what is made of its members", shown(PRINTS["one that puts the members in order first"].replace("JSON.stringify(sorted(x))", "{ const y: any = sorted(x); y.more = card; return JSON.stringify(y); }"))],
  ])("of such a table, which %s: stays not known", (_, files) => {
    const { why, out } = mark(files);
    expect(why).toMatch(/what an element changes is not known, by `|but an element changes `put\(all, d\)`/);
    expect(out).not.toContain("runAll(");
  });
  it.each<[string, Record<string, string>]>([
    ["is given another row", app(`change.newDoc = mailer(); ${CALL}`)],
    ["is given what a `Proxy` may be, by a `const`", app(`const d = change.newDoc; d.meta = mailer(); ${CALL}`)],
    ["is given it by a helper", app(CALL, { more: TOUCH.replace("{ if", "{ d.meta = mailer(); if") })],
    ["is given it by a helper that takes a row of texts", app(`fix(change.newDoc as { title: string }); ${CALL}`, { more: `${TOUCH}const fix = (d: { title: string }) => void ((d as any).title = mailer());\n` })],
    ["is given it by who has it back from a helper", app(`const d = same(change.newDoc); d.meta = mailer(); ${CALL}`, { more: `${TOUCH}const same = (d: any) => d;\n` })],
    ["is given it by a closure", app(`const d = () => change.newDoc; d().meta = mailer(); ${CALL}`)],
    ["is given it by `Object.assign`", app(`Object.assign(change.newDoc, { shelf: mailer() }); ${CALL}`)],
    ["is given an accessor", app(`change.newDoc = { get shelf() { return mailer().name; } }; ${CALL}`)],
    ["is given it by another trigger", app(CALL, { other: 'import { triggers } from "./fn";\ntriggers.register("shelves", async (_ctx: any, change: any) => { change.newDoc.meta = mailer(); });\n' })],
    ["is handed to a package", app(`install(change); ${CALL}`, { more: `import { install } from "watch-rows";\n${TOUCH}` })],
    ["is of a `Triggers` that a package is handed", app(CALL, { other: 'import { install } from "watch-rows";\nimport { triggers } from "./fn";\ninstall(triggers);\n' })],
    ["is of an app that makes a `Proxy` of a row", app(CALL, { other: 'interface Book { _id: string; _creationTime: number; shelf: string }\nexport const watched = (r: Book): Book => new Proxy(r, { get: (t, k) => Reflect.get(t, k) });\n' })],
    ["goes by a variable that is set again", app(`let d = change.newDoc; d = mailer(); if (d?.shelf) ${PATCH}`)],
    ["goes to a helper that is given something else too", { ...app(CALL, { more: `export ${TOUCH}` }), "b.ts": 'import { mutation } from "./fn";\nimport { touch } from "./fn";\nexport const go = mutation({ args: {}, handler: async (ctx, { row }: { row: any }) => { await touch(ctx, row); } });\n' }],
  ])("%s: stays not known", (_, files) => {
    const { why, out } = mark(files);
    expect(why).toMatch(/what an element changes is not known, by `/);
    expect(out).not.toContain("runAll(");
  });
  // Functions that are given a test or a visitor, and call it from a function of their own, or hand it on to themselves.
  /** (The app has a `Proxy` that is no rule and no run.) */
  const seen = (body: string, more: string) => ({ ...generic(body, more), "a.ts": APP.replace("{ _id: string; shelf", "{ _id: string; _creationTime: number; shelf") });
  const RULES = `type Rule = { field: string; value: string; not?: boolean };
type Part = Rule | { how: "all" | "one"; parts: Part[] };
const isRule = (p: Part): p is Rule => "field" in p;
const LOG = { n: 0 };
export function fits(part: Part, test: (rule: Rule) => boolean): boolean {
  const judge = (how: "all" | "one", parts: Part[]): boolean => {
    for (const p of parts) {
      const ok = isRule(p) ? test(p) !== Boolean(p.not) : judge(p.how, p.parts);
      if (how === "one" && ok) return true;
      if (how === "all" && !ok) return false;
    }
    return how === "all";
  };
  return judge("all", [part]);
}
function walk(parts: readonly Part[], visit: (rule: Rule) => void) { for (const p of parts) if (isRule(p)) visit(p); else walk(p.parts, visit); }
const partOf = (value: string): Part => ({ how: "all", parts: [{ field: "shelf", value }] });
function uses(part: Part, field: string) { let is = false; walk([part], (rule) => { if (rule.field === field) is = true; }); return is; }
`;
  const TELL = 'await ctx.db.insert("logs", { name: d.shelf });';
  const FITS = `if (fits(partOf("a"), (rule) => rule.value === d.shelf)) ${TELL}`;
  const USES = `if (uses(partOf("a"), "shelf")) ${TELL}`;
  it.each<[string, Record<string, string>]>([
    ["a function of its own calls", seen(FITS, RULES)],
    ["it hands on to itself", seen(USES, RULES)],
    ["it hands on to another", seen(`if (some(partOf("a"), (rule) => rule.value === d.shelf)) ${TELL}`, `${RULES}const some = (part: Part, test: (rule: Rule) => boolean) => fits(part, test);\n`)],
    ["is one that has a name", seen(`if (fits(partOf("a"), isShelf)) ${TELL}`, `${RULES}const isShelf = (rule: Rule) => rule.field === "shelf";\n`)],
    ["some calls do not give", seen(`if (count(partOf("a")) + count(partOf("b"), (rule) => rule.field === d.shelf)) ${TELL}`, `${RULES}const count = (part: Part, test?: (rule: Rule) => boolean) => { const each = (p: Part): number => (isRule(p) ? (!test || test(p) ? 1 : 0) : p.parts.length); return each(part); };\n`)],
  ])("a function that a helper is given, which %s: it is seen", (_, files) => {
    const { why, out } = mark(files);
    expect(why).not.toMatch(/not known|an element changes/);
    expect(out).toContain("runAll(rows.filter(");
  });
  it.each<[string, Record<string, string>]>([
    ["another call gives one of a package", seen(`${FITS} fits(partOf("b"), install);`, `import { install } from "watch-rows";\n${RULES}`)],
    ["another call gives one out of a table", seen(`${FITS} fits(partOf("b"), TESTS.get(d.shelf)!);`, `${RULES}const TESTS = new Map<string, (rule: Rule) => boolean>();\nexport const put = (k: string, f: (rule: Rule) => boolean) => TESTS.set(k, f);\n`)],
    ["a package gives, that has the helper", seen(`${FITS} install(fits);`, `import { install } from "watch-rows";\n${RULES}`)],
    ["another call gives in a spread", seen(`${FITS} fits(...(ASKED as [Part, () => boolean]));`, `${RULES}export const ASKED: unknown[] = [];\n`)],
    ["the helper may be given a value for", seen(FITS, RULES.replace("const judge =", "test = (LOG as any).test ?? test; const judge ="))],
    ["puts a `Proxy` in the row that it has", seen(FITS.replace("=> rule.value === d.shelf", "=> { (d as any).meta = mailer(); return !!rule; }"), RULES)],
    ["changes what is at module level", seen(FITS.replace("=> rule.value === d.shelf", "=> { LOG.n += 1; return !!rule; }"), RULES)],
    ["changes that by a second call of the helper", seen(`${USES} walk([partOf("b")], () => { LOG.n += 1; });`, RULES)],
  ])("a function that a helper is given, which %s: stays async", (_, files) => {
    const { why, out } = mark(files);
    expect(why).toMatch(/what an element changes is not known, by `|an element changes `LOG/);
    expect(out).not.toContain("runAll(");
  });

  // What is done once in a transaction, by a mark on an object that the builder puts on the ctx.
  const QUEUE = `type Run = { queued: Set<string>; sorted: boolean; at?: { n: number } };
type Own = MutationCtx & { innerDb: MutationCtx["db"]; run: Run };
async function enqueue(db: MutationCtx["db"], job: { shelf: string; id: string }, run: Run) {
  const key = job.shelf + ":" + job.id;
  if (run.queued.has(key)) return;
  run.queued.add(key);
  await db.insert("jobs", { name: key });
  if (run.sorted) return;
  run.sorted = true;
  await db.insert("sorts", { name: "all" });
}
async function queue(ctx: Own, job: { shelf: string; id: string }) { await enqueue(ctx.innerDb, job, ctx.run); }
`;
  /** `after`: what the mutation does once the failure is caught. `own`: what is beside it. */
  const queued = ({ more = QUEUE, job = "await queue(ctx, { shelf: d.shelf, id: change.id });", after = "", own = "" } = {}) => {
    const files = seen(job, more);
    return { ...files, "a.ts": files["a.ts"].replace("type MutationCtx }", "type MutationCtx }").replace('catch { return "no"; }', `catch (e) { console.error(e); } ${after}`).replace("export const m", `${own}export const m`) };
  };
  const BY_BLOCK = QUEUE.replace("if (run.queued.has(key)) return;\n  run.queued.add(key);\n  await db.insert(\"jobs\", { name: key });", "if (!run.queued.has(key)) { run.queued.add(key); await db.insert(\"jobs\", { name: key }); }").replace("if (run.sorted) return;\n  run.sorted = true;\n  await db.insert(\"sorts\", { name: \"all\" });", "if (!run.sorted) { run.sorted = true; await db.insert(\"sorts\", { name: \"all\" }); }");
  const OWN = 'type Own = MutationCtx & { run: { queued: Set<string>; sorted: boolean } };\n';
  const said = (files: Record<string, string>) => {
    const r = migrateFiles(files);
    return { review: r.findings.filter((x) => x.code === "run-all").map((x) => x.message).join("\n"), ...mark(files) };
  };
  it.each<[string, Record<string, string>]>([
    ["asks, and marks it next", queued()],
    ["marks it in the block of the `if`", queued({ more: BY_BLOCK })],
    ["asks for a run that may not be there", queued({ more: QUEUE.replace("run: Run)", "run?: Run)").replace(/run\.(queued|sorted\))/g, "run?.$1").replace("run.sorted = true;", "run!.sorted = true;") })],
    ["and the code after the `catch` writes a row, which marks too", queued({ after: 'await ctx.db.patch(id, { n: 2 });' })],
  ])("a mark on the ctx, where a helper %s: converts, for a person to read", (_, files) => {
    const { why, out, review } = said(files);
    expect(why).not.toMatch(/not known|on the ctx/);
    expect(out).toContain("runAll(rows.filter(");
    expect(review).toMatch(/and with what is done once done by them \(`if \(/);
  });
  it.each<[string, Record<string, string>, RegExp?]>([
    ["something is between the two", queued({ more: QUEUE.replace("run.queued.add(key);\n  await db.insert(\"jobs\", { name: key });", "await db.insert(\"jobs\", { name: key });\n  run.queued.add(key);") })],
    ["another key is marked", queued({ more: QUEUE.replace("run.queued.add(key)", "run.queued.add(job.id)") })],
    ["it is marked with no word of whether it was", queued({ more: QUEUE.replace("if (run.sorted) return;\n", "") })],
    ["one that finds it marked does something else", queued({ more: QUEUE.replace("if (run.sorted) return;", 'if (run.sorted) return void (await db.insert("sorts", { name: job.shelf }));') })],
    ["one that finds it marked gives something else back", queued({ more: QUEUE.replace("if (run.sorted) return;", "if (run.sorted) return null;") })],
    ["the mark goes by something else", queued({ more: QUEUE.replace("run.sorted = true;", "if (job.id) run.sorted = true;") })],
    ["there is an `else`", queued({ more: BY_BLOCK.replace(/\{ name: "all" \}\); \}/, '{ name: "all" }); } else await db.insert("sorts", { name: job.shelf });') })],
    ["the flag is taken back", queued({ more: QUEUE.replace("run.sorted = true;", "run.sorted = true; run.sorted = false;") })],
    ["the `Set` is emptied", queued({ more: QUEUE.replace("if (run.sorted)", "run.queued.clear(); if (run.sorted)") })],
    ["another member is changed too", queued({ more: QUEUE.replace("if (run.sorted)", "if (run.at) run.at.n += 1; if (run.sorted)") })],
    ["the code after the `catch` asks for the flag", queued({ own: OWN, after: "if ((ctx as Own).run.sorted) return \"late\";" }), /may read what is on the ctx in another way/],
    ["the code after the `catch` asks how many there are", queued({ own: OWN, after: "if ((ctx as Own).run.queued.size) return \"late\";" }), /may read what is on the ctx in another way/],
    ["the code after the `catch` asks how many there are, of an `any`", queued({ after: "if ((ctx as any).run.queued.size) return \"late\";" }), /may read what is on the ctx in another way/],
    ["the code after the `catch` asks for one in the `Set`", queued({ own: OWN, after: "if ((ctx as Own).run.queued.has(id)) return \"late\";" }), /may read what is on the ctx in another way/],
    ["the code after the `catch` does something else by the same flag", queued({ own: OWN, after: 'const { run } = ctx as Own; if (!run.sorted) { run.sorted = true; await ctx.db.insert("notes", { name: "first" }); }' }), /may read what is on the ctx in another way/],
    ["the code after the `catch` adds to the same `Set`", queued({ own: OWN, after: "(ctx as Own).run.queued.add(id);" }), /may read what is on the ctx in another way/],
    ["the code after the `catch` gives the run to a helper that reads it", queued({ own: `${OWN}const many = (run: Own["run"]) => run.queued.size > 1;\n`, after: 'if (many((ctx as Own).run)) return "late";' }), /may read what is on the ctx in another way/],
    ["the code after the `catch` gives the ctx to a package", queued({ own: 'import { install } from "watch-rows";\n', after: "install(ctx);" }), /may read what is on the ctx in another way|may catch the failure/],
    ["the code before kept the run under another name", queued({ own: `${OWN}const KEPT: { run?: Own["run"] } = {};\n`, after: 'if (KEPT.run?.sorted) return "late";' }).valueOf() as Record<string, string>],
  ])("a mark on the ctx, where %s: stays async", (what, files, says = /what an element changes is not known|on the ctx/) => {
    if (what.startsWith("the code before kept")) files["a.ts"] = files["a.ts"]!.replace("{ try {", "{ KEPT.run = (ctx as Own).run; try {");
    const { why, out } = mark(files);
    expect(why).toMatch(says);
    expect(out).not.toContain("runAll(");
  });
});

describe("a row that goes by a part of its type, where the app has a `Proxy`", () => {
  const app = (helper: string, given = "r", more = "") => ({
    "a.ts": `import { mutation, type MutationCtx } from "./_generated/server";
import { card, lazy } from "./p";
interface Book { _id: string; _creationTime: number; owner: string }
interface Shelf { _id: string; _creationTime: number; owner: string; floor: number }
${helper}
async function mark(ctx: MutationCtx, by: string) { const rows: Book[] = await ctx.db.query("books").collect(); await Promise.all(rows.map(async (r) => { if (owns(${given}, by)) await ctx.db.patch(r._id, { n: 1 }); })); }
export const m = mutation({ args: {}, handler: async (ctx, { id }: { id: string }) => { try { await mark(ctx, id); } catch { return "no"; } return "yes"; } });
${more}`,
    "p.ts": `export const lazy = <T extends object>(make: () => T): T => new Proxy({} as T, { get: (_t, k) => Reflect.get(make(), k) });
export const card = lazy(() => ({ owner: "a", send: (to: string) => to }));
`,
  });
  const mark = (files: Record<string, string>) => {
    const r = migrateFiles(files);
    return { why: r.findings.filter((x) => x.code === "async-helper").map((x) => x.message).join("\n"), out: r.outputs["a.ts"] ?? "" };
  };
  const OWNS = "function owns(record: { owner: string }, by: string) { return record.owner === by; }";
  it.each<[string, Record<string, string>]>([
    ["a `Pick` of one of two rows", app('function owns(record: Pick<Book | Shelf, "owner">, by: string) { return record.owner === by; }')],
    ["what has that member", app(OWNS)],
    ["a `const` of it", app("function owns(record: { owner: string }, by: string) { const mine = record; return mine.owner === by; }")],
    ["through a second helper", app(`${OWNS.replace("owns", "isOf")}\nconst owns = (one: { owner: string }, by: string) => isOf(one, by);`)],
    ["which a second caller gives another row", app(OWNS, "r", 'export const n = mutation({ args: {}, handler: async (ctx) => { const s: Shelf | null = await ctx.db.query("shelves").first(); return !!s && owns(s, "a"); } });\n')],
  ])("%s: it is a row, which runs nothing", (_, files) => {
    const { why, out } = mark(files);
    expect(why).toBe("");
    expect(out).toContain("runAll(rows.map(");
  });
  it.each<[string, Record<string, string>]>([
    ["which a second caller gives a `Proxy`", app(OWNS, "r", 'export const n = mutation({ args: {}, handler: async () => owns(card, "a") });\n')],
    ["which a second caller gives what it is given", app(OWNS, "r", 'export const n = mutation({ args: {}, handler: async (_ctx, { one }: { one: any }) => owns(one, "a") });\n')],
    ["which is the row or a `Proxy`", app(OWNS, "by ? r : card")],
    ["which is set again", app("function owns(record: { owner: string }, by: string) { if (!by) record = lazy(() => ({ owner: by })); return record.owner === by; }")],
    ["which goes where its calls are not seen", app(OWNS, "r", 'import { install } from "watch-rows";\ninstall(owns);\n')],
    ["which is made of the row", app(OWNS, "{ ...r, ...card }")],
  ])("%s: stays not known", (_, files) => {
    const { why, out } = mark(files);
    expect(why).toMatch(/what an element changes is not known, by `/);
    expect(out).not.toContain("runAll(");
  });
});

describe("what has an `_id` and any member by its type, where the app has a `Proxy` of what a ctx has", () => {
  const APIS = `${SERVER}export interface Scheduler { runAfter(ms: number, f: unknown): Promise<string>; cancel(id: string): Promise<void> }
export interface StorageReader { getUrl(id: string): Promise<string | null> }
export interface Auth { getUserIdentity(): Promise<{ subject: string } | null> }
export interface Mailer { send(to: string): void }
`;
  const ANY_CARD = "type Card = { [x: string]: any; _id: string };";
  /** Two at a time read a card, of which only the type is known (a `let` is not followed to the read); the app makes a `Proxy` of `mine.of`, which goes by Convex's type of it, and says of each read that it was asked. */
  const app = (of: string, { card = ANY_CARD, more = "", get = "{ asked.push(k); return Reflect.get(t, k); }" } = {}): Files => ({
    "a.ts": `${HEAD}${card}
const shelfOf = (card: Card): string => card.shelf;
export const f = query({ args: {}, handler: async (ctx) => await Promise.all([1, 2].map(async () => { ${WAIT} let cards: Card[] = []; cards = (await ctx.db.query("docs").collect()) as unknown as Card[]; return cards.map((x) => shelfOf(x)); })) });
`,
    "p.ts": `import type { ${of} } from "./_generated/server";
declare const mine: { of: ${of} };
const asked: unknown[] = [];
export const watched = new Proxy<${of}>(mine.of, { get: (t, k) => ${get} });
${more}`,
    "_generated/dataModel.d.ts": MODEL,
    "_generated/server.d.ts": APIS,
  });
  const isSync = (files: Files) => /export const f = query\(\{ args: \{\}, handler: \(ctx/.test(migrateFiles(files).outputs["a.ts"] ?? "");
  /** `handler` with a `ctx.auth`, which asks as `ctx.db` does (one step in Convex, at once in Ember), and may fail. */
  const signedIn = (handler: ReturnType<typeof load>, fails: boolean): ReturnType<typeof load> => (ctx: any, args) => {
    const end = () => {
      if (fails) throw new Error("no identity");
      return null;
    };
    const getUserIdentity = () => {
      const asked: unknown = ctx.db.get("docs:a");
      return asked instanceof Promise ? asked.then(end) : end();
    };
    return handler({ ...ctx, auth: { getUserIdentity } }, args);
  };
  const DB = "GenericDatabaseReader";
  it.each<[string, Files]>([
    ["the database", app(DB)],
    ["the scheduler", app("Scheduler")],
    ["the storage", app("StorageReader")],
    ["the auth", app("Auth")],
    ["the database, and an id of a table", app(DB, { card: 'type Card = { [x: string]: any; _id: string & { __tableName: "docs" } };' })],
    ["the database, which a function is given by a cast of one", app(DB, { more: `export const made = (db: ${DB}, use: (db: ${DB}) => void) => use(db as any);\n` })],
    ["the database, which is given another member", app(DB, { more: 'function mark(x: any, k: "seen" | "at") { x[k] = 1; x.n = 2; Reflect.set(x, "m", 3); }\nmark(mine.of, "at");\n' })],
    ["the database, where an object written there is given an id", app(DB, { more: "export function made(k: string) { const out: Record<string, unknown> = {}; out[k] = 1; out._id = k; return out; }\nmade(\"a\");\n" })],
  ])("%s: it is a row, which that is not", async (_, files) => {
    expect(isSync(files)).toBe(true);
    // (`a.ts` against the original. `p.ts` is not run: `mine` is only declared, for what it would have is Convex's. What `f` reads is a row, which no `Proxy` of `p.ts` is of.)
    const out = migrateFiles(files).outputs["a.ts"]!;
    const rows = { docs: ["a", "b"].map((name, i) => ({ _id: `docs:${name}`, _creationTime: i, body: name, shelf: `shelf ${name}` })) };
    for (const [fails, gives] of [[false, { value: [["shelf a", "shelf b"], ["shelf a", "shelf b"]] }], [true, { error: "no identity" }]] as const) {
      const answer = await runConvex(signedIn(load(files["a.ts"]!, "f"), fails), {}, rows);
      expect(answer).toMatchObject(gives);
      expect(runEmber(signedIn(load(out, "f"), fails), {}, rows)).toEqual(answer);
    }
  });
  it("the card is of a type that may be that `Proxy`, whose handler only gives what is there: a read of it is one", async () => {
    const of = { card: "type Card = { [x: string]: any; _id?: string };" };
    const quiet = app(DB, { ...of, get: "Reflect.get(t, k)" });
    expect([isSync(app(DB, of)), isSync(quiet)]).toEqual([false, true]);
    const rows = { docs: ["a", "b"].map((name, i) => ({ _id: `docs:${name}`, _creationTime: i, body: name, shelf: `shelf ${name}` })) };
    const answer = await runConvex(signedIn(load(quiet["a.ts"]!, "f"), false), {}, rows);
    expect(answer).toMatchObject({ value: [["shelf a", "shelf b"], ["shelf a", "shelf b"]] });
    expect(runEmber(signedIn(load(migrateFiles(quiet).outputs["a.ts"]!, "f"), false), {}, rows)).toEqual(answer);
  });
  /** A row by its own name, in functions that give it on in an object: whoever has it there may put anything in it. (`p.ts` gives an id to anything, and anything as a database.) */
  const OF_ANY = APIS.replace('get(id: Id<"docs">): Promise<Doc<"docs"> | null>', "get(id: string): Promise<{ [x: string]: any; _id: string } | null>");
  const one = ({ read = "return card.shelf;", seen = "", get = "return row;", more = "", other = "" } = {}): Files => ({
    ...app(DB, { more: `export function mark(x: any, k: string, use: (db: ${DB}) => void) { x[k] = 1; use(x); }\n${other}` }),
    "_generated/server.d.ts": OF_ANY,
    "a.ts": `${HEAD}type Card = { [x: string]: any; _id: string };
type Marks = { shelf?: string; body?: string };
const count = (...all: unknown[]) => all.length;
${more}
async function cardOf(ctx: QueryCtx, id: string): Promise<Card> {
  const row = await ctx.db.get(id);
  if (!row) throw new Error("none");
  ${get}
}
const shelfOf = (card: Marks) => { ${read} };
async function seen(ctx: QueryCtx, id: string) {
  const card = await cardOf(ctx, id);
  ${seen}
  const shelf = shelfOf(card as unknown as Marks);
  return { card, shelf };
}
export const f = query({ args: {}, handler: async (ctx) => await Promise.all([1, 2].map(async () => { ${WAIT} const { card, shelf } = await seen(ctx, "docs:a"); return [count(shelf, card), shelf]; })) });
`,
  });
  it.each<[string, Files]>([
    ["the row", one()],
    ["the row, of which a member is replaced", one({ seen: "card.at = { of: 1 };" })],
    ["the row, or another one", one({ get: 'return row.body ? row : (await ctx.db.get("docs:b"))!;' })],
  ])("a member of %s is read: no `Proxy` is one", async (_, files) => {
    expect(isSync(files)).toBe(true);
    const rows = { docs: ["a", "b"].map((name, i) => ({ _id: `docs:${name}`, _creationTime: i, body: name, shelf: `shelf ${name}` })) };
    const answer = await runConvex(signedIn(load(files["a.ts"]!, "f"), false), {}, rows);
    expect(answer).toMatchObject({ value: [[2, "shelf a"], [2, "shelf a"]] });
    expect(runEmber(signedIn(load(migrateFiles(files).outputs["a.ts"]!, "f"), false), {}, rows)).toEqual(answer);
  });
  const GET = "{ get: (t: any, k: string) => String(t[k]) + k }";
  it.each<[string, Files]>([
    ["the row is given an accessor", one({ seen: 'Object.defineProperty(card, "shelf", { get: () => "x" });' })],
    ["it is given one by who has it", one({ more: 'const mark = (x: Marks) => { Object.defineProperty(x, "shelf", { get: () => "x" }); };', seen: "mark(card);" })],
    ["the app's own database gives another object", one({ seen: "", more: `export const store = { get: async (row: Card): Promise<Card> => new Proxy(row as Marks, ${GET}) as unknown as Card };` })],
    ["it is anything's accessor", one({ other: 'export const under = (x: any) => { Object.defineProperty(x, "shelf", { get: () => "x" }); };\n' })],
    ["another prototype is given to anything", one({ other: "export const under = (x: any, y: object) => { Object.setPrototypeOf(x, y); };\n" })],
    ["it is another object for some", one({ get: `return row.body ? row : new Proxy(row, ${GET});` })],
    ["a member of it is a `Proxy`", one({ seen: `card.at = new Proxy({ of: 1 }, ${GET});`, read: "return (card as any).at.of;" })],
    ["one of a list is a `Proxy`", one({ get: `const rows = [row]; rows[0] = new Proxy(row, ${GET}); return rows[0]!;` })],
    ["a `Proxy` goes by what the row is read as", one({ more: `export const watch = (x: Marks): Marks => new Proxy<Marks>(x, ${GET});` })],
    ["every object has an accessor", one({ other: 'Object.defineProperty(Object.prototype, "shelf", { get: () => "" });\n' })],
  ])("where %s: stays not known", (_, files) => {
    expect(isSync(files)).toBe(false);
  });
  /** The same row, which is read, given on, and changed before the list: no item changes it, and all that is asked is what a read of it runs. */
  const before = ({ hold = 'const card = await cardOf(ctx, "docs:a");', seen = "", at = "shelfOf(card as unknown as Marks)", more = "" } = {}): Files => {
    const files = one({ more });
    const [from] = /export const f = [\s\S]*$/.exec(files["a.ts"]!)!;
    return { ...files, "a.ts": files["a.ts"]!.replace(from, () => `export const f = query({ args: {}, handler: async (ctx) => { ${hold} ${seen} count(card); return await Promise.all([1, 2].map(async (n) => { ${WAIT} return [n, ${at}]; })); } });\n`) };
  };
  // (A `Bell` goes by a type that no row has, and has all that a `Held` says of its member.)
  const BELL = `type Bell = { shelf: string; ring: number };
type Held = { _id: string; at?: { shelf: string } };
const bellOf = (): Bell => new Proxy<Bell>({ shelf: "a", ring: 1 }, ${GET});`;
  const CARDS = 'const cards = (await ctx.db.query("docs").collect()) as unknown as Card[]; const card = cards[0]!; count(cards);';
  const FIRST = "cards[0] = bellOf() as unknown as Card;";
  it.each<[string, Files]>([
    ["", before()],
    [", and a `Proxy` goes by a type that no row has", before({ more: BELL })],
  ])("a row is read before the list%s: no `Proxy` is one", async (_, files) => {
    expect(isSync(files)).toBe(true);
    const rows = { docs: [{ _id: "docs:a", _creationTime: 0, body: "a", shelf: "shelf a" }] };
    const answer = await runConvex(signedIn(load(files["a.ts"]!, "f"), false), {}, rows);
    expect(answer).toEqual({ value: [[1, "shelf a"], [2, "shelf a"]], rows: expect.anything() });
    expect(runEmber(signedIn(load(migrateFiles(files).outputs["a.ts"]!, "f"), false), {}, rows)).toEqual(answer);
  });
  it.each<[string, Files]>([
    ["it is given an accessor", before({ seen: 'Object.defineProperty(card, "shelf", { get: () => "x" });' })],
    ["it is given one by who has it", before({ more: 'const mark = (x: Marks) => { Object.defineProperty(x, "shelf", { get: () => "x" }); };', seen: "mark(card);" })],
    ["a `Proxy` goes by the type of a row", before({ more: `export const wrap = (x: Card): Card => new Proxy(x, ${GET});` })],
    ["a member of it is a `Proxy`", before({ more: BELL, seen: "const held = card as Held; held.at = bellOf();", at: "held.at!.shelf" })],
    ["such a member is taken out of it", before({ more: BELL, seen: "const held = card as Held; held.at = bellOf(); const { at } = held;", at: "at!.shelf" })],
    ["one of a list is a `Proxy`", before({ more: BELL, hold: CARDS, seen: FIRST, at: "shelfOf(cards[0] as Marks)" })],
    ["the list is gone over", before({ more: BELL, hold: CARDS, seen: FIRST, at: "(() => { const out: unknown[] = []; for (const one of cards) out.push(shelfOf(one as Marks)); return out; })()" })],
    ["a callback is given each of the list", before({ more: BELL, hold: CARDS, seen: FIRST, at: "cards.map((one) => shelfOf(one as Marks))" })],
  ])("a row that is read before the list, where %s: stays not known", (_, files) => {
    expect(isSync(files)).toBe(false);
  });
  const given = (body: string, x = "any") => app(DB, { more: `function mark(x: ${x}, k: string) { ${body} }\nmark(mine.of, "a");\n` });
  it.each<[string, Files]>([
    ["what is not in the list", app("Mailer")],
    ["a type of the app that has such a name", { ...app(DB), "p.ts": app(DB)["p.ts"]!.replace(/import .*;/, `interface ${DB} { query(t: string): unknown }`) }],
    ["a row that names a member of the database", app(DB, { card: ANY_CARD.replace("_id", "query: any; _id") })],
    ["a row that may have no id", app(DB, { card: ANY_CARD.replace("_id", "_id?") })],
    ["a row whose id may be null", app(DB, { card: ANY_CARD.replace("string }", "string | null }") })],
    ["a row whose id is anything", app(DB, { card: ANY_CARD.replace("_id: string", "_id: any") })],
    ["what may be called", app(DB, { card: ANY_CARD.replace("_id: string }", "_id: string; (): void }") })],
    ["a database that is given an id", given("x._id = k;")],
    ["a database that is given an id, by its type", given(`(x as ${DB} & { _id: string })._id = k;`, DB)],
    ["a database that is given a member by a name that is not known", given("x[k] = 1;")],
    ["a database that is given an id by `Reflect`", given('Reflect.set(x, "_id", k);', DB)],
    ["a database that is given an id by a descriptor", given('Object.defineProperty(x, "_id", { value: k });', DB)],
    ["a database that is given an id by `Object.assign`", given("Object.assign(x, { _id: k });", DB)],
    ["a database that is given an id on its way", app(DB, { more: '(mine as any).of._id = "a";\n' })],
    ...(
      [
        ["a row that goes by it, by a cast", `use(row as unknown as ${DB});`],
        ["a row that goes by it, by `any`", "use(row as any);"],
        ["what is read of a text", 'use(JSON.parse("{}"));'],
        ["an object with a name that is worked out", 'use({ ["_" + "id"]: 1 } as any);'],
        ["what has more of any type in it", "const more: any = row; use({ ...more });"],
        ["any, by a name", `const more: any = row; const to: ${DB} = more; use(to);`],
        ["any, that is put in a member", `const more: any = row; const box: { of: ${DB} } = { of: more }; use(box.of);`],
        ["any, that a function gives", `const more: any = row; const make = (): ${DB} => more; use(make());`],
        ["any, for what has a database", `const more: any = row; const from = (c: { db: ${DB} }) => use(c.db); from(more);`],
      ] as const
    ).map(([what, body]): [string, Files] => [what, app(DB, { more: `export function made(row: { _id: string; at: number }, use: (db: ${DB}) => void) { ${body} }\n` })]),
    ["a class of the app that is a database and has an id", app(DB, { more: `export class Model implements ${DB} { _id = "a"; query(): any { return this; } system: any; }\n` })],
  ])("%s: stays not known", (_, files) => {
    expect(isSync(files)).toBe(false);
  });
});
