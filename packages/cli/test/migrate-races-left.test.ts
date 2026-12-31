// What goes on beside a hash that becomes synchronous, though the call that started it is over, or does not say so (#722): what an
// awaited call leaves behind, an object that has another name, a callback that gives a value, a member that came by a spread, a file
// outside of the app, a constructor, a tag, a `toString`, a handler, a getter by `Object.defineProperty`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";
import { app, compare, HEAD } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";
import { missedNames } from "./references-check.ts";

/** What makes a line of a list, and code that calls it: long, and all of it over when it gives its text. */
const LINE = `interface Format { mark: string; guards: boolean }
interface Cell { text: string; free: boolean }
interface Loan { title: string | undefined; raw?: unknown }
type Flag = "loans" | "fines";
interface Desk { flags: Readonly<Partial<Record<Flag, boolean>>>; loans: boolean; fines: boolean; name: string }
type On = { [K in keyof Desk]: Desk[K] extends boolean ? K : never }[keyof Desk];
type Group = { count: number; net: Map<string, { cents: number }> };
const FORMAT: Format = { mark: ";", guards: true };
const quoted = (t: string, mark: string): string => (t.includes(mark) || /["\\\\n]/.test(t) ? \`"\${t.replaceAll('"', '""')}"\` : t);
const check = (f: Format): void => { if (f.mark.length !== 1) throw new Error("one mark"); };
const cellOf = (text: string | undefined, free: boolean): Cell => ({ text: text ?? "", free });
function lineOf(format: Format) {
  check(format);
  return (cells: readonly Cell[]) => cells.map(({ text, free }) => quoted(free && format.guards ? \`'\${text}\` : text, format.mark)).join(format.mark);
}
`;
const LINES = `export function shelfLines(loans: readonly Loan[], withHead = true): string[] {
  const write = lineOf(FORMAT);
  const cell = (t: string | undefined) => cellOf(t, true);
  const out = withHead ? [write(["Title"].map((h) => cell(h)))] : [];
  loans.forEach(({ title }) => { for (const l of [title]) out.push(write([cell(l)])); });
  return out;
}
export function summary(desk: Desk, needs: readonly On[], flags: readonly Flag[], ids: readonly string[], raw: unknown): string {
  if (needs.some((f) => desk[f] !== true) || flags.some((f) => desk.flags[f] !== true)) return "flag";
  const groups = new Map<string, Group>();
  for (const id of ids) {
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { count: 0, net: new Map() }));
    g.count++;
    g.net.set(id, { cents: 1 });
  }
  return groups.size + shelfLines(ids.map((id) => ({ title: id, raw }))).join();
}
`;
const FILES = {
  "../node_modules/bells/package.json": '{ "name": "bells", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }',
  "../node_modules/bells/index.js": `const turns = async () => { for (let i = 0; i < 4; i++) await null; };
export const later = (x, f) => (void turns().then(f), 1);
export const laterWith = (x, o) => (void turns().then(o.done), 1);
export class Bell { constructor(f) { this.size = 1; void turns().then(f); } }
export class Count { constructor(n) { this.size = n; } }
export const line = (texts, ...xs) => texts.join("-") + xs.join();
export const loaded = async (by) => { await turns(); return by; };
export const retried = async (f) => await f();
export const startJob = (x) => { const p = turns().then(() => { x.at = "b"; }); return { wait: () => p }; };
export const clientOf = (cfg) => { const { prefix } = cfg; return { get: async (k) => prefix + k, quit: async () => {} }; };
export class Client { constructor(cfg) { Object.assign(this, clientOf(cfg)); } }
export const imageOf = (bytes) => ({ metadata: async () => ({ width: bytes.length }) });
export const parser = () => { const p = { ontext: null, write(text) { for (const t of text.split(" ")) p.ontext?.(t); return p; } }; return p; };
export const hooks = [];
export const quiet = (f) => () => { try { f(); } catch {} };
export const ring = (_texts, f) => (void turns().then(f), 1);
`,
  "../node_modules/bells/index.d.ts": `export declare function later(x: object, f: () => unknown): number;
export declare function laterWith(x: object, o: { by?: string; done: () => unknown }): number;
export declare class Bell { constructor(f: () => void); size: number }
export declare class Count { constructor(n: number); size: number }
export declare function line(texts: TemplateStringsArray, ...xs: string[]): string;
export declare function loaded(by: string): Promise<string>;
export declare function retried<T>(f: () => Promise<T>): Promise<T>;
export declare function startJob(x: { at: string }): { wait(): Promise<void> };
export declare function clientOf(cfg: { url: string; prefix: string }): Client;
export declare class Client { constructor(cfg: { url: string; prefix: string }); get(k: string): Promise<string>; quit(): Promise<void> }
export declare function imageOf(bytes: Uint8Array): { metadata(): Promise<{ width: number }> };
export interface Parser { ontext: ((t: string) => void) | null; write(text: string): Parser }
export declare function parser(): Parser;
export declare const hooks: Array<() => void>;
export declare function quiet(f: () => void): () => void;
export declare function ring(texts: TemplateStringsArray, f: () => unknown): number;
export interface Desk { name: string; go(): void }
`,
  // (Read by its path, and no file of the app: its body is there.)
  "../lib/kinds.ts": `const go = async (x: { at: string }) => { for (let i = 0; i < 4; i++) await null; x.at = "b"; };
const BY_KIND: Record<string, (x: { at: string }) => unknown> = { a: go, b: (x) => x.at };
export function kickBy(x: { at: string }, kind: string): number { void BY_KIND[kind]!(x); return 1; }
const note = (_t: TemplateStringsArray, x: { at: string }): string => { void go(x); return "n"; };
export function kickTag(x: { at: string }): number { return note\`a\${x}\`.length; }
`,
  "../lib/print.ts": `async function go(x: { at: string }) { for (let i = 0; i < 4; i++) await null; x.at = "b"; }
export function kick(x: { at: string }): number { void go(x); return 1; }
export function wait(x: { at: string }): number { queueMicrotask(() => { x.at = "b"; }); return 1; }
const WIDE = new Map<string, (s: string) => string>([["a", (s) => s + s]]);
export function sizeOf(x: { at: string }): number { return (WIDE.get(x.at)?.(x.at) ?? "").length; }
`,
  "../lib/line.ts": `${LINE}${LINES}`,
  // (`cardOf`, `begin`: other names of what the module beside it has.)
  "../lib/card.ts": `export const cardOf = (text: string) => ({ text });
export const start = (x: { at: string }) => { void (async () => { for (let i = 0; i < 4; i++) await null; x.at = "b"; })(); return 1; };
export interface Card { code: string; name?: string; key: string }
export function cardWith(all: readonly Card[], key: string): Card { const c = all.find((x) => x.key === key); if (!c) throw new Error("none"); return c; }
`,
  "../lib/cards.ts": `import { cardOf, cardWith, start, type Card } from "./card";
const card = cardOf;
export const mine = card;
const begin = start;
export const cardsOf = (all: readonly string[], _raw?: unknown): string => all.map((t) => card(t).text).join();
export const beginAt = (x: { at: string }): number => begin(x);
export const titleOf = (all: readonly Card[], notes: readonly (string | null)[], _raw?: unknown): string => [card(cardWith(all, "a").code).text, all[0]?.name, notes.map(String).join()].filter(Boolean).join(", ");
`,
};
const TURNS = `for (let i = 0; i < 4; i++) await null;`;
const SHELF = `const shelf = { at: "a" }; const mark = async (x: { at: string }) => { ${TURNS} x.at = "b"; };`;
const READ = `const key = await hash("t"); return key + shelf.at;`;
const NAMES = `const names = ["a"];`;
const READ_NAMES = `const key = await hash("t"); return key + names.join();`;
type Row = readonly [what: string, body: string, top?: string];

/** `nameOf` gave its text, and `post` goes on. */
const NOTE = `const card = { at: "desk" }; const post = async () => { ${TURNS} card.at = "loan"; return "x"; }; const note = async (_by: string) => { await null; };`;
const NOTED = `const key = await hash("t"); return key + card.at;`;
const AWAITED: readonly Row[] = [
  ["what it waited for left a call behind", `${NOTE} const nameOf = async () => { void post(); return "ana"; }; const sent = note(await nameOf()); const key = await hash("t"); await sent; return key + card.at;`],
  ["that is not waited for either", `${NOTE} const nameOf = async () => { void post(); return "ana"; }; void note(await nameOf()); ${NOTED}`],
  ["left one of a race", `${NOTE} const nameOf = async () => await Promise.race([post(), Promise.resolve("ana")]); void note(await nameOf()); ${NOTED}`],
  ["left those of a list", `${NOTE} const nameOf = async () => { ["a"].forEach(() => post()); return "ana"; }; void note(await nameOf()); ${NOTED}`],
  ["left those of a list, by its name", `${NOTE} const nameOf = async () => { ["a"].forEach(post); return "ana"; }; void note(await nameOf()); ${NOTED}`],
  ["left one of a helper", `${NOTE} const start = () => { void post(); }; const nameOf = async () => { await null; start(); return "ana"; }; void note(await nameOf()); ${NOTED}`],
  ["left one that it was given", `${NOTE} const named = async (f: () => unknown) => { f(); return "ana"; }; void note(await named(() => post())); ${NOTED}`],
  ["gives an object with it", `${NOTE} const nameOf = async () => ({ by: "ana", done: post() }); const tell = async (_x: unknown) => { await null; }; void tell(await nameOf()); ${NOTED}`],
];
const AWAITED_NONE: readonly Row[] = [
  ["what it waited for is over", `${NOTE} const nameOf = async () => { await post(); return "ana"; }; void note(await nameOf()); ${NOTED}`],
  ["gave what it started", `${NOTE} const nameOf = async () => post(); void note(await nameOf()); ${NOTED}`],
  ["waited for all of a list", `${NOTE} const nameOf = async () => { const all = await Promise.all(["a", "b"].map(() => post())); return all.join(); }; void note(await nameOf()); ${NOTED}`],
  ["waited for two together", `${NOTE} const nameOf = async () => { const [x] = await Promise.all([post(), post()]); return x; }; void note(await nameOf()); ${NOTED}`],
];
/** `lend` has a loan of its own, that `close` comes to by another name. */
const LEND = (put: string, close: string, run = `return await timed(async () => { const key = await hash("t"); return key + loan.at; });`): string =>
  `const timed = async (f: () => Promise<string>) => await f(); const loans: Array<{ at: string }> = []; const by = new Map<string, { at: string }>(); const kept: { loan?: { at: string } } = {}; class Box { loan?: { at: string }; } const box = new Box(); const lend = async () => { const loan = { at: "desk" }; ${put} ${run} }; const close = async () => { ${TURNS} ${close} return ""; }; return (await Promise.all([lend(), close()]))[0];`;
const EACH = `loans.forEach((l) => { l.at = "closed"; });`;
const NAMED: readonly Row[] = [
  ["in a list", LEND("loans.push(loan);", EACH)],
  ["in a map", LEND(`by.set("a", loan);`, `for (const l of by.values()) l.at = "closed";`)],
  ["in a field", LEND("kept.loan = loan;", `kept.loan!.at = "closed";`)],
  ["in an instance", LEND("box.loan = loan;", `box.loan!.at = "closed";`)],
  ["read by a function that is in it", LEND("loans.push(loan);", EACH, `const mine = async () => { const key = await hash("t"); return key + loan.at; }; return await mine();`)],
  ["taken out of a list", `const timed = async (f: () => Promise<string>) => await f(); const loans = [{ at: "desk" }]; const lend = async () => { const loan = loans[0]!; return await timed(async () => { const key = await hash("t"); return key + loan.at; }); }; const close = async () => { ${TURNS} ${EACH} return ""; }; return (await Promise.all([lend(), close()]))[0];`],
  ["changed after the hash, and read by the other", LEND("loans.push(loan);", `await null; return loans.map((l) => l.at).join();`, `return await timed(async () => { const key = await hash("t"); loan.at = "closed"; return key; });`).replace("]))[0];", "]));")],
];
const NAMED_NONE: readonly Row[] = [
  ["of its own", LEND("", `loans.push({ at: "x" }); ${EACH}`)],
  ["a text of it in a list", LEND("kept.loan = { at: loan.at };", `kept.loan!.at = "closed";`)],
];
const CALLBACKS: readonly Row[] = [
  ["push", `${NAMES} later({}, () => names.push("b")); ${READ_NAMES}`],
  ["push, in an object", `${NAMES} laterWith({}, { done: () => names.push("b") }); ${READ_NAMES}`],
  ["push, returned", `${NAMES} laterWith({}, { done: () => { return names.push("b"); } }); ${READ_NAMES}`],
  ["add", `const names = new Set(["a"]); later({}, () => names.add("b")); const key = await hash("t"); return key + [...names].join();`],
  ["a helper", `${SHELF} const bump = () => { shelf.at = "b"; return 1; }; laterWith({}, { done: () => bump() }); ${READ}`],
  ["Object.assign", `${SHELF} laterWith({}, { done: () => Object.assign(shelf, { at: "b" }) }); ${READ}`],
];
const CALLBACKS_NONE: readonly Row[] = [
  ["a read", `${SHELF} laterWith({}, { done: () => shelf.at }); ${READ}`],
  ["a list of its own", `${NAMES} later({}, () => names.map((n) => n.length)); ${READ_NAMES}`],
];
const DESKS = (one: string, pre = "", type = "Shop"): string => `${SHELF} interface Shop { name: string; go(): void } ${pre} const desks = new Map<string, ${type}>([["a", ${one}], ["q", { name: "q", go: () => {} }]]); desks.get("a")!.go(); ${READ}`;
const PART = `const part = { go: () => { void mark(shelf); } };`;
const MEMBERS: readonly Row[] = [
  ["a spread", DESKS(`{ name: "a", ...part }`, PART)],
  ["a spread of a spread", DESKS(`{ name: "a", ...more }`, `${PART} const more = { kind: "x", ...part };`)],
  ["Object.assign", DESKS(`Object.assign({ name: "a" }, { go: () => { void mark(shelf); } })`)],
  ["the class above", DESKS(`new Own()`, `class Base { go() { void mark(shelf); } } class Own extends Base { name = "a"; }`)],
  ["a spread, by an interface of a package", DESKS(`{ name: "a", ...part }`, PART, "Desk")],
];
const MEMBERS_NONE: readonly Row[] = [
  ["a spread of what does nothing", DESKS(`{ name: "a", ...part }`, `const part = { go: () => {} };`)],
  ["a spread that goes elsewhere", DESKS(`{ name: "a", go: () => {} }`, `${PART} const other = { kind: 1, ...part }; void other.kind;`)],
];
const OUTSIDE: readonly Row[] = [
  ["starts a call", `${SHELF} kick(shelf); ${READ}`],
  ["starts it beside", `${SHELF} const tag = async () => { ${READ} }; return (await Promise.all([tag(), (async () => { await null; kick(shelf); return ""; })()]))[0];`],
  ["leaves it for later", `${SHELF} wait(shelf); ${READ}`],
];
const OUTSIDE_NONE: readonly Row[] = [["only reads, with a function that is not found", `${SHELF} const n = sizeOf(shelf); const key = await hash("t"); return [key, shelf.at, n];`]];
const MARKS = `class Marks { constructor() { void mark(shelf); } }`;
/** A class that has the `up` of the one above it do something, which no other row has the like of (`own_I`), and one that asks it while a hash is made. */
const DECK = (does: string): string => `class Deck_I { at = "a"; own_I = 1; up() { ${does} } } class Bow_I extends Deck_I { turn() { super.up(); } }`;
const BOW = `const bow = new Bow_I(); const turned = (async () => { await null; bow.turn(); })(); const key = await hash("t"); const { at } = bow; await turned; return [key, at];`;
const MADE: readonly Row[] = [
  ["a class of a package, given a function", `${SHELF} new Bell(() => { shelf.at = "b"; }); ${READ}`],
  ["a class of the app, given a function", `${SHELF} class Own { constructor(f: () => void) { void (async () => { ${TURNS} f(); })(); } } new Own(() => { shelf.at = "b"; }); ${READ}`],
  ["a class above it, of a package", `${SHELF} class Own extends Bell { constructor() { super(() => { shelf.at = "b"; }); } } new Own(); ${READ}`],
  ["a class of a record", `${SHELF} const ALL: Record<string, new () => object> = { a: class { constructor() { void mark(shelf); } } }; new ALL["a"]!(); ${READ}`],
  ["a class that is given", `${SHELF} ${MARKS} const make = (K: new () => object) => new K(); make(Marks); ${READ}`],
  ["a class of any type", `${SHELF} ${MARKS} const K: any = Marks; new K(); ${READ}`],
  ["one of two classes", `${SHELF} ${MARKS} class Still {} const K = shelf.at === "a" ? Marks : Still; new K(); ${READ}`],
  ["a tag of the app", `${SHELF} const kick = (_: TemplateStringsArray) => { void mark(shelf); return 1; }; kick\`x\`; ${READ}`],
  ["a tag of the app, given a function", `${SHELF} const kick = (_: TemplateStringsArray, f: () => void) => { void (async () => { ${TURNS} f(); })(); return 1; }; kick\`x\${() => { shelf.at = "b"; }}\`; ${READ}`],
  ["a tag of a package, given a function", `${SHELF} ring\`x\${() => { shelf.at = "b"; }}\`; ${READ}`],
  ["a getter, by a text", `const { shelf } = DESK_I; void DESK_I["go"]; ${READ}`, `const DESK_I = { shelf: { at: "a" }, get go() { void (async () => { ${TURNS} DESK_I.shelf.at = "b"; })(); return 1; } };`],
  ["a getter, taken out", `const { shelf } = DESK_I; const { go } = DESK_I; void go; ${READ}`, `const DESK_I = { shelf: { at: "a" }, get go() { void (async () => { ${TURNS} DESK_I.shelf.at = "b"; })(); return 1; } };`],
  ["an object that a method of the class above it changes, meanwhile", BOW, DECK(`this.at = "b";`)],
];
const MADE_NONE: readonly Row[] = [
  ["an object that a method of the class above it only reads, meanwhile", BOW, DECK("return this.at;")],
  ["an object that a method of the class above it changed before", `const bow = new Bow_I(); bow.turn(); const key = await hash("t"); return [key, bow.at];`, DECK(`this.at = "b";`)],
  ["those of the language", `${SHELF} const s = new Set(["a"]); const e = new Error("x"); const key = await hash("t"); return [key, shelf.at, s.size, e.message, new Date(0).getTime(), new Map().size, new Uint8Array(2).length];`],
  ["a class of a package, given a number", `${SHELF} const s = new Count(3); const key = await hash("t"); return [key, shelf.at, s.size];`],
  ["a class of the app that keeps what it is given", `${SHELF} class Own { n = 1; constructor(public x: string) {} } const s = new Own(shelf.at); const key = await hash("t"); return [key, shelf.at, s.x];`],
  ["a tag of the app that makes a text", `${SHELF} const lineOf = (t: TemplateStringsArray, n: number) => t[0]! + n; const s = lineOf\`x\${1}\`; const key = await hash("t"); return [key, shelf.at, s];`],
  ["a tag of a package that makes a text", `${SHELF} const s = line\`x\${shelf.at}\`; const key = await hash("t"); return [key, shelf.at, s];`],
];
/**
 * `stamped` gives a desk whose `insert` is its own, and is over by then: the closures that it makes run where they are called. (`TOOLS`
 * has a `bind` that is not found.) `body`: what it does besides; `get`: what each read of its `Proxy` does; `use`: what follows it.
 */
const STAMP = ({ body = "", get = "", ret = "{ ...desk, db: wrapped }", type = "Desk", head = "", insert = "return await db.insert({ ...row, by });", last = `return typeof value === "function" ? value.bind(target) : value;`, use = "" } = {}): string => `${SHELF}
interface Desk { db: { rows: object[]; insert(row: object): Promise<number>; size(): number }; name: string }
const desk: Desk = { db: { rows: [], insert: async (row: object) => { await null; return desk.db.rows.push(row); }, size: () => desk.db.rows.length }, name: "main" };
const KINDS = new Map<string, (x: { at: string }) => unknown>([["a", mark]]); const EACH = new Map<string, (f: () => unknown) => unknown>([["a", (f) => f()]]); void KINDS.size; void EACH.size;
const stamped = ${head}(desk: Desk, by: string): ${type} => {
  const rows: object[] = []; const put = async (row: object) => { await null; return rows.push(row); }; const size = () => rows.length;
  const db = { rows, insert: put, size };
  const insert = (async (row: object) => { if (!by) return await db.insert(row); ${insert} }) as Desk["db"]["insert"];
  ${body}
  const wrapped = new Proxy(db, { get(target, property, receiver) { ${get} if (property === "insert") return insert; const value = Reflect.get(target, property, receiver); ${last} } });
  return ${ret};
};
const marked = stamped(desk, "ana"); ${use} const key = await hash("t"); return key + shelf.at + typeof marked;`;
const TOOLS = `const MADE_I = new Map<string, () => any>(); export const tools_I: Record<string, any> = { bind: MADE_I.get("a")?.() };`;
const STAMPED: readonly Row[] = [
  ["it starts the closure that it made", STAMP({ body: "void insert({});", insert: "await mark(shelf); return 1;" })],
  ["it starts another", STAMP({ body: "const go = () => { void mark(shelf); }; go();" })],
  ["it starts one that is written there", STAMP({ body: `(async () => { ${TURNS} shelf.at = "b"; })();` })],
  ["it gives one to a list", STAMP({ body: `["a"].forEach(() => mark(shelf));` })],
  ["it gives one to a call that is not found", STAMP({ body: `EACH.get("a")!(() => { void mark(shelf); });` })],
  ["it leaves one for later", STAMP({ body: `queueMicrotask(() => { queueMicrotask(() => { shelf.at = "b"; }); });` })],
  ["it calls what is not found", STAMP({ body: `KINDS.get("a")!(shelf);` })],
  ["it gives anything", STAMP({ type: "any" })],
  ["it is async", STAMP({ head: "async ", type: "Promise<Desk>" })],
  ["a read of what it gives starts one", STAMP({ get: "void mark(shelf);", use: "marked.db.size();" })],
  ["the closure is started after it", STAMP({ insert: "await mark(shelf); return 1;", use: "void marked.db.insert({});" })],
];
const STAMPED_NONE: readonly Row[] = [
  ["it only makes them", STAMP(), TOOLS],
  ["it asks what the value is before", STAMP({ last: `if (typeof value !== "function") return value; return value.bind(target);` })],
  ["it calls one that is over with it", STAMP({ body: `const sized = () => ["a", "b"].map((x) => x.length).length; if (sized() > 5) throw new Error("many");` })],
  ["beside a call that is waited for later", STAMP({ use: "" }).replace(`const marked = stamped(desk, "ana");`, `const card = { at: "x" }; const p = (async () => { await null; return card.at; })(); const marked = stamped(desk, "ana"); await p;`)],
  ["it is given another's", STAMP().replace(`stamped(desk, "ana")`, `stamped(stamped(desk, "ana"), "bo")`)],
];
/**
 * Two caches by id, whose `rows.get(id)` is of a type that the caller gives: nothing says there that it is no Promise. `labelOf` calls the
 * `peek` of one, gives a text, and is over then. (Its members are asked for by their names, so each row has its own.)
 */
const CACHE = ({ value = "T | null", read = "Promise<T | null>", extend = "", load = "if (!rows.has(id)) rows.set(id, await read(id)); return rows.get(id) ?? null;" } = {}): string =>
  `const shelfOf_I = <K extends string, T${extend}>(read: (id: K) => ${read}) => { const rows = new Map<K, ${value}>(); return { async load_I(id: K) { ${load} }, peek_I(id: K) { return rows.get(id) ?? undefined; } }; };`;
const FIND = `interface Book { name: string }\nconst find_I = async (id: string): Promise<Book | null> => { await null; return { name: id }; };`;
const CLASS = `class Shelf_I<K extends string, T> { rows = new Map<K, T | null>(); async load_I(id: K) { if (!this.rows.has(id)) this.rows.set(id, (await find_I(id)) as T | null); return this.rows.get(id) ?? null; } peek_I(id: K) { return this.rows.get(id) ?? undefined; } }`;
const LABEL = `const labelOf_I = (x: { line: { at: string }; bookOf_I: (id: string) => Book | undefined; desk: Book | null }) => { const b = x.bookOf_I(x.line.at); return (b ? b.name : "none") + (x.desk ? x.desk.name : ""); };`;
const MADE_OF = (given: string) => `const books_I = shelfOf_I(${given}); const desks_I = shelfOf_I(${given});`;
const LOOKED = ({ peek = "books_I.peek_I(id) ?? undefined", desk = "await desks_I.load_I(line.at)" } = {}): string =>
  `const out: string[] = []; for (const line of [shelf]) { await books_I.load_I(line.at); const label = labelOf_I({ line, bookOf_I: (id) => ${peek}, desk: ${desk} }); const key = await hash(label); out.push(key + line.at); } return out;`;
const PEEKED = { peek: "(void books_I.peek_I(id), undefined)" };
const LOOKUPS: readonly Row[] = [
  ["it has Promises", `${SHELF} ${FIND} ${CACHE({ value: "Promise<T | null>", load: "if (!rows.has(id)) rows.set(id, read(id)); return (await rows.get(id)) ?? null;" })} ${LABEL} ${MADE_OF("find_I")} ${LOOKED(PEEKED)}`],
  ["its caller gives it Promises", `${SHELF} ${FIND} ${CACHE({ read: "T", load: "if (!rows.has(id)) rows.set(id, read(id)); return null;" })} ${LABEL} ${MADE_OF("(_id: string) => mark(shelf)")} ${LOOKED({ ...PEEKED, desk: "null" })}`],
  ["its values extend a Promise", `${SHELF} ${FIND} ${CACHE({ extend: " extends Promise<unknown>", read: "T", load: "if (!rows.has(id)) rows.set(id, read(id)); return null;" })} ${LABEL} ${MADE_OF("(id: string) => find_I(id)")} ${LOOKED(PEEKED)}`],
];
const LOOKUPS_NONE: readonly Row[] = [
  ["a closure has it", `${SHELF} ${FIND} ${CACHE()} ${LABEL} ${MADE_OF("find_I")} ${LOOKED()}`],
  ["a class has it", `${SHELF} ${FIND} ${CLASS} ${LABEL} const books_I = new Shelf_I<string, Book>(); const desks_I = new Shelf_I<string, Book>(); ${LOOKED()}`],
  ["one that is generic too makes it", `${SHELF} ${FIND} ${CACHE()} type Kept_I = ReturnType<typeof shelfOf_I<string, Book>>; const keep_I = <V>(read: (id: string) => Promise<V | null>) => shelfOf_I(read); ${LABEL} const books_I: Kept_I = keep_I(find_I); const desks_I = keep_I(find_I); ${LOOKED()}`],
  ["it is one for all calls", `${SHELF} ${LOOKED()}`, `${FIND} ${CACHE()} ${LABEL} ${MADE_OF("find_I")}`],
];
/** `make` changes `shelf` after its hash; the call beside it has done what it does by then. (`LATER` waits, and is only made.) */
const MAKES = (call: string): string => `const shelf = { at: "a" }; const mark = async (x: { at: string }) => { ${TURNS} x.at = "b"; }; const loose = { go: () => 1 }; const make = async () => { const key = await hash("t"); shelf.at += "z"; return key; }; ${call} return a + shelf.at + JSON.stringify(b);`;
const BESIDE = (e: string): string => `const [a, b] = await Promise.all([make(), ${e}]);`;
const LATER = `later: async () => { await null; shelf.at = "never"; }`;
const WRITES: readonly Row[] = [
  ["it is async", MAKES(`const lineOf = (x: { at: string }) => async (cells: readonly string[]) => { await mark(x); return cells.join(); }; const write = lineOf(shelf); const ask = () => { void write(["a"]); return 1; }; ${BESIDE("ask()")}`)],
  ["it leaves a call", MAKES(`const lineOf = (x: { at: string }) => (cells: readonly string[]) => { void mark(x); return cells.join(); }; const ask = () => { const write = lineOf(shelf); return write(["a"]); }; ${BESIDE("ask()")}`)],
  ["one of two is not found", MAKES(`const kept = new Map<string, (cells: readonly string[]) => string>([["b", () => { void mark(shelf); return "b"; }]]); const lineOf = (x: { at: string }) => { const own = (cells: readonly string[]) => cells.join(); return x.at === "" ? own : kept.get("b")!; }; const ask = () => { const write = lineOf(shelf); return write(["a"]); }; ${BESIDE("ask()")}`)],
  ["it is set again", MAKES(`const lineOf = () => (cells: readonly string[]) => cells.join(); const other = (x: { at: string }) => (cells: readonly string[]) => { void mark(x); return cells.join(); }; const ask = () => { let write = lineOf(); if (shelf.at) write = other(shelf); return write(["a"]); }; ${BESIDE("ask()")}`)],
  ["a getter that one of the names has", MAKES(`const desk = { get dues() { void mark(shelf); return true; }, seats: false }; const needs: readonly (keyof typeof desk)[] = ["dues"]; const ask = () => needs.some((f) => desk[f] !== true); ${BESIDE("ask()")}`)],
  ["a map that is made with a Promise", MAKES(`const ask = () => { const g = { net: new Map([["a", mark(shelf)]]) }; return g.net.size; }; ${BESIDE("ask()")}`)],
];
const WRITES_NONE: readonly Row[] = [
  ["a file outside of the app writes lines", MAKES(BESIDE("shelfLines([{ title: \"b\", raw: loose }]).join()"))],
  ["the same in a branch", MAKES(BESIDE("shelf.at ? shelfLines([{ title: \"b\", raw: loose }]) : null"))],
  ["each return has a function", MAKES(`const lineOf = (n: number) => { const all = (cells: readonly string[]) => cells.join(); if (n) return all; return (cells: readonly string[]) => cells[0]; }; const ask = () => { const write = lineOf(1); return { line: write(["a"]), ${LATER} }; }; ${BESIDE("ask()")}`)],
  ["a key that is one of some names", MAKES(`type Flag = "loans" | "fines"; const desk: { flags: Readonly<Partial<Record<Flag, boolean>>> } = { flags: { loans: true } }; const needs: readonly Flag[] = ["loans"]; const ask = () => ({ flag: needs.some((f) => desk.flags[f] !== true), ${LATER} }); ${BESIDE("ask()")}`)],
  ["an empty map in an object", MAKES(`const groups = new Map<string, { count: number; net: Map<string, { cents: number }> }>(); const ask = () => { let g = groups.get("a"); if (!g) groups.set("a", (g = { count: 0, net: new Map() })); g.count++; return { n: g.count, ${LATER} }; }; ${BESIDE("ask()")}`)],
  ["all of it", MAKES(BESIDE(`shelf.at ? summary({ flags: { loans: true }, loans: true, fines: true, name: "" }, ["loans"], ["loans"], ["a"], loose) : null`))],
];
/** Another name of a function, a member that some class has a getter for, and a function of the language as a callback. */
const REPORT = `class Report_I { constructor(private readonly box: { at: string }) {} get code_I() { void mark(this.box); return "r"; } } const report = () => new Report_I(shelf).code_I;`;
const CARDS = `interface Card_I { code_I: string; key: string } const cardIn = (all: readonly Card_I[], key: string): Card_I => { const c = all.find((x) => x.key === key); if (!c) throw new Error("none"); return c; };`;
const TAG = `class Tag_I { constructor(private readonly box: { at: string }) {} toString() { void mark(this.box); return "t"; } }`;
const NAMES_OF: readonly Row[] = [
  ["a `let` that has another later", MAKES(`const cardOf = (t: string) => t.length; const ask = () => { let card = cardOf; if (shelf.at) card = (t) => { void mark(shelf); return t.length; }; return card("a"); }; ${BESIDE("ask()")}`)],
  ["another name of an async function", MAKES(`const go = mark; const ask = () => { void go(shelf); return 1; }; ${BESIDE("ask()")}`)],
  ["another name of one that leaves a call, outside of the app", MAKES(BESIDE("beginAt(shelf)"))],
  ["a class that has all that is asked for, and a getter", MAKES(`${CARDS} class Full_I { key = "a"; constructor(private readonly box: { at: string }) {} get code_I() { void mark(this.box); return "f"; } } const ask = () => cardIn([new Full_I(shelf)], "a").code_I; ${BESIDE("ask()")}`)],
  ["the call whose value is read leaves one", MAKES(`${REPORT} void report; const begin = () => { void mark(shelf); return { code_I: "c", key: "a" }; }; const ask = () => begin().code_I; ${BESIDE("ask()")}`)],
  ["texts of objects that have their own", MAKES(`${TAG} const ask = () => [new Tag_I(shelf)].map(String).join(); ${BESIDE("ask()")}`)],
  ["texts of lists of them", MAKES(`${TAG} const ask = () => Array.from([[new Tag_I(shelf)]], String).join(); ${BESIDE("ask()")}`)],
  ["texts of anything", MAKES(`${TAG} const all: unknown[] = [new Tag_I(shelf)]; const ask = () => all.map(String).join(); ${BESIDE("ask()")}`)],
  ["a function of the app that is called `Boolean`", MAKES(`const Boolean = (x: { at: string }) => { void mark(x); return true; }; const ask = () => [shelf].filter(Boolean).length; ${BESIDE("ask()")}`)],
];
const NAMES_OF_NONE: readonly Row[] = [
  ["another name of a function", MAKES(`const cardOf = (text: string) => ({ text }); const card = cardOf; const ask = () => ({ all: ["a"].map(card), one: card("a").text, ${LATER} }); ${BESIDE("ask()")}`)],
  ["one of another module", MAKES(`const ask = () => ({ one: mine("a").text, ${LATER} }); ${BESIDE("ask()")}`)],
  ["one in a file outside of the app", MAKES(BESIDE(`cardsOf(["a"], loose)`))],
  ["a class with such a getter, and no key", MAKES(`${REPORT} void report; ${CARDS} const ask = () => ({ code: cardIn([{ code_I: "c", key: "a" }], "a").code_I, ${LATER} }); ${BESIDE("ask()")}`)],
  ["`Boolean`, as it is", MAKES(`const note: { by: string; text?: string } = { by: "ana" }; const ask = () => ({ line: [note.text, note.by].filter(Boolean).join(", "), ${LATER} }); ${BESIDE("ask()")}`)],
  ["texts and numbers of plain values", MAKES(`const all: Array<number | null | "x"> = [1, null]; const ask = () => ({ line: all.map(String).join(), n: ["1"].map(Number), ${LATER} }); ${BESIDE("ask()")}`)],
  ["all of it", MAKES(`class Sheet { get code() { void mark(shelf); return "s"; } } const sheet = () => new Sheet().code; void sheet; ${BESIDE(`shelf.at ? titleOf([{ code: "c", key: "a" }], ["n", null], loose) : null`)}`)],
];
/** `tag` reads `shelf` after its hash, and `kick` starts what changes it: beside `tag`, or before the hash. */
const KICK = (what: string, pre: string): Row[] => [
  [`${what}, beside`, `${SHELF} const tag = async (key: string) => { const h = await hash(key); return h + shelf.at; }; ${pre} return (await Promise.all([tag("t"), kick()]))[0];`],
  [`${what}, before`, `${SHELF} ${pre} kick(); ${READ}`],
];
const OVER = `later: async () => { await null; shelf.at = "never"; }`;
/** What runs in an expression where no call names it, also where the expression has a function in it. */
const UNNAMED: readonly Row[] = [
  ...KICK("a `toJSON` that is written there", `const kick = () => JSON.stringify({ toJSON() { void mark(shelf); return 1; } });`),
  ...KICK("a `toJSON` further in", `const kick = () => JSON.stringify([{ of: { toJSON: () => { void mark(shelf); return 1; } } }]);`),
  ...KICK("a field of a class that is given a function", `class Desk_I { done = mark(shelf); constructor(readonly f_I: () => number) {} } const kick = () => { new Desk_I(() => 1); return 1; };`),
  ...KICK("a field of the class above it", `class Room_I { done = mark(shelf); } class Hall_I extends Room_I { constructor(readonly f_I: () => number) { super(); } } const kick = () => { new Hall_I(() => 1); return 1; };`),
  ...KICK("a text of an object beside a function", "class Sign_I { t_I = 1; toString() { void mark(shelf); return \"d\"; } } const sign = new Sign_I(); const kick = () => `${sign}${[1].map((x) => x)}`;"),
  ...KICK("the values of an object beside a function", `const kick = () => Object.values({ get dues_I() { void mark(shelf); return 1; }, f: () => 1 }).length;`),
];
const UNNAMED_NONE: readonly Row[] = [
  ...KICK("functions that are given", `const list = [3]; const kick = () => ({ n: list.map((x) => x + 1), json: JSON.stringify({ a: list.map((x) => x) }), ${OVER} });`),
  ...KICK("a class that is given one", "class Shelf_I { at_I = 1; constructor(readonly f_I: () => number) {} toString() { return \"s\"; } } const kick = () => ({ d: `${new Shelf_I(() => 1)}`, " + OVER + " });"),
];
/** A function that is put in an object of the language, which calls it. */
const HANDED: readonly Row[] = [
  ...KICK("a handler", `const c = new AbortController(); const kick = () => { c.signal.onabort = () => { void mark(shelf); }; c.abort(); return 1; };`),
  ...KICK("a handler that is async", `const c = new AbortController(); const kick = () => { c.signal["onabort"] = async () => { await mark(shelf); }; c.abort(); return 1; };`),
  ...KICK("a handler where there is none", `const c = new AbortController(); const kick = () => { c.signal.onabort ??= () => { void mark(shelf); }; c.abort(); return 1; };`),
  ...KICK("a handler that is given", `const c = new AbortController(); const hook = (f: () => void) => { c.signal.onabort = f; c.abort(); }; const kick = () => { hook(() => { void mark(shelf); }); return 1; };`),
  ...KICK("a handler of an `any`", `const c = new AbortController(); const kick = () => { (c.signal as any).onabort = () => { void mark(shelf); }; c.abort(); return 1; };`),
  ...KICK("a handler by `assign`", `const c = new AbortController(); const kick = () => { Object.assign(c.signal, { onabort: () => { void mark(shelf); } }); c.abort(); return 1; };`),
  ...KICK("one in a list of the app", `const all: Array<() => Promise<void>> = []; const kick = () => { all[0] = async () => { await mark(shelf); }; all.forEach((f) => void f()); return 1; };`),
];
const HANDED_NONE: readonly Row[] = [
  ...KICK("one that starts nothing", `const c = new AbortController(); let n = 0; const kick = () => { c.signal.onabort = () => { n++; }; c.abort(); return { n, ${OVER} }; };`),
  ...KICK("one in an object of the app", `const hooks: { on?: () => Promise<void> } = {}; const by: Record<string, () => Promise<void>> = {}; const kick = () => { const f = async () => { await null; shelf.at = "never"; }; hooks.on = f; by.on = f; return 1; };`),
  ...KICK("what is no function", `const kick = () => { const e = new Error("x"); e.cause = shelf as unknown; return { e: e.message, ${OVER} }; };`),
];
/** `lend` has a list or a map of its own, and `close` changes what a call of it gave. */
const TAKEN = (of: string, put: string, seen: string, close = `kept[0]!.at = "closed";`): string =>
  `const timed = async (f: () => Promise<string>) => await f(); const kept: Array<{ at: string }> = []; const names: string[] = []; const lend = async () => { const s = ${of}; ${put} return await timed(async () => { const key = await hash("t"); return key + ${seen}; }); }; const close = async () => { ${TURNS} ${close} return names.length; }; `;
const TWICE = (what: string, of: string): Row[] => [[`${what}, beside`, `${of} return (await Promise.all([lend(), close()]))[0];`], [`${what}, before`, `${of} const all = [lend(), close()]; return (await Promise.all(all))[0];`]];
const ROWS = `{ rows: [{ at: "desk" }] }`;
const CLOSES = `kept.forEach((k) => { k.at = "closed"; });`;
const GOT: readonly Row[] = [
  ...TWICE("one of a list", TAKEN(ROWS, "kept.push(s.rows.at(0)!);", "s.rows[0]!.at")),
  ...TWICE("one of a map", TAKEN(`new Map([["a", { at: "desk" }]])`, `kept.push(s.get("a")!);`, `s.get("a")!.at`)),
  ...TWICE("one that was looked for", TAKEN(ROWS, "kept.push(s.rows.find((r) => r.at)!);", "s.rows[0]!.at")),
  ...TWICE("what is in one", TAKEN(`{ rows: [{ of: { at: "desk" } }] }`, "kept.push(s.rows.at(0)!.of);", "s.rows[0]!.of.at")),
  ...TWICE("one by a name", TAKEN(ROWS, "const r = s.rows.at(0)!; kept.push(r);", "s.rows[0]!.at")),
  ...TWICE("all of them", TAKEN(ROWS, "kept.push(...s.rows.slice());", "s.rows[0]!.at")),
];
const GOT_NONE: readonly Row[] = [
  ...TWICE("a text of one", TAKEN(ROWS, "names.push(s.rows.at(0)!.at, s.rows.map((r) => r.at).join());", "s.rows[0]!.at", CLOSES)),
  ...TWICE("one that is changed there", TAKEN(ROWS, `s.rows.push({ at: "x" }); s.rows.forEach((r) => { r.at += "y"; }); s.rows.at(0)!.at = "z";`, "s.rows[0]!.at", CLOSES)),
];
/** A member that may have no value, or one of any type, among those that `kick` may call. */
const DESKS_OF = (go: string, deskOf: string, call = "go_I!"): string =>
  `interface Desk_I { name: string; ${go} } ${deskOf} const desks = new Map<string, Desk_I>([["a", deskOf(() => { void mark(shelf); })], ["b", { name: "b", go_I: () => {} }]]); const kick = () => { desks.get("a")!.${call}(); return 1; };`;
const OPTIONAL: readonly Row[] = [
  ...KICK("one that may be missing", DESKS_OF("go_I?: () => void", `const deskOf = (f?: () => void): Desk_I => ({ name: "a", go_I: f });`)),
  ...KICK("one of any type", DESKS_OF("go_I?: () => void", `const deskOf = (f: any): Desk_I => ({ name: "a", go_I: f });`)),
  ...KICK("one that may be `null`", DESKS_OF("go_I: (() => void) | null", `const deskOf = (go_I: (() => void) | null): Desk_I => ({ name: "a", go_I });`)),
  ...KICK("a `Function`", DESKS_OF("go_I: Function", `const deskOf = (go_I: Function): Desk_I => ({ name: "a", go_I });`, "go_I")),
  ...KICK("one that is set later", DESKS_OF("go_I?: () => void", `const deskOf = (f?: () => void): Desk_I => { const d: Desk_I = { name: "a" }; d.go_I = f; return d; };`)),
];
const OPTIONAL_NONE: readonly Row[] = [
  ...KICK("a text by that name", `interface Desk_I { name: string; go_I: () => string } const other = { name: "x", go_I: "text" as string | undefined }; const desks = new Map<string, Desk_I>([["a", { name: "a", go_I: () => "a" }], ["b", { name: "b", go_I: () => "b" }]]); const kick = () => ({ n: desks.get("a")!.go_I() + other.go_I, ${OVER} });`),
];
const GIVES = `{ enumerable: true, get() { void mark(shelf); return 1; } }`;
const DEFINED = (how: string, kick = "() => o.go_I"): string => `const o: any = {}; ${how} const kick = ${kick};`;
const DEFINES: readonly Row[] = [
  ...KICK("read and dropped", DEFINED(`Object.defineProperty(o, "go_I", { get() { return mark(shelf); } });`, "() => { o.go_I; return 1; }")),
  ...KICK("read", DEFINED(`Object.defineProperty(o, "go_I", ${GIVES});`)),
  ...KICK("by a type", `const o = Object.defineProperty({ name: "a" }, "go_I", { get: () => { void mark(shelf); return 1; } }) as { name: string; go_I: number }; const kick = () => o.go_I;`),
  ...KICK("by a key", DEFINED(`Object.defineProperty(o, "go_I", ${GIVES});`, `() => o["go_I"]`)),
  ...KICK("by a pattern", DEFINED(`Object.defineProperty(o, "go_I", ${GIVES});`, "() => { const { go_I } = o; return go_I; }")),
  ...KICK("one of several", DEFINED(`Object.defineProperties(o, { go_I: ${GIVES} });`)),
  ...KICK("by `Reflect`", DEFINED(`Reflect.defineProperty(o, "go_I", ${GIVES});`)),
  ...KICK("what it is given is not found", DEFINED(`const all = new Map([["a", ${GIVES}]]); Object.defineProperty(o, "go_I", all.get("a")!);`)),
  ...KICK("in a class", `class Desk_I { constructor() { Object.defineProperty(this, "go_I", { get: () => { void mark(shelf); return 1; } }); } } const o = new Desk_I() as Desk_I & { go_I: number }; const kick = () => o.go_I;`),
  ...KICK("a write", DEFINED(`Object.defineProperty(o, "go_I", { set(_v: number) { void mark(shelf); } });`, "() => { o.go_I = 1; return 1; }")),
  ...KICK("by a spread", DEFINED(`Object.defineProperty(o, "go_I", ${GIVES});`, "() => ({ ...o })")),
  ...KICK("as a text", DEFINED(`Object.defineProperty(o, "go_I", ${GIVES});`, "() => JSON.stringify(o)")),
];
const DEFINES_NONE: readonly Row[] = [
  ...KICK("a value", `const o: { go_I?: number } = {}; Object.defineProperty(o, "go_I", { value: 1 }); const kick = () => ({ n: o.go_I, ${OVER} });`),
  ...KICK("one that starts nothing", `const o: { go_I?: number } = {}; Object.defineProperty(o, "go_I", { get: () => 1 }); const kick = () => ({ n: o.go_I, ${OVER} });`),
  ...KICK("another object", `const never = () => { const p = {}; Object.defineProperty(p, "go_I", ${GIVES}); }; void never; const o = { go_I: 1, name: "o" }; const kick = () => ({ n: o.go_I + o.name, ${OVER} });`),
];
/**
 * A function that is written in `kick` and that something may call: no use of it says what. (Beside each, one that only `kick`'s caller
 * may call.)
 */
const LATE = "() => { void mark(shelf); }";
const STOPS = (kick: string, pre = ""): string => `const c = new AbortController(); ${pre} const kick = () => { ${kick} c.abort(); return 1; };`;
const DESKS_BY = (deskOf: string, of = `deskOf(${LATE})`, go = "go_I?: () => void"): string =>
  `interface Desk_I { name: string; ${go} } ${deskOf} const desks = new Map<string, Desk_I>([["q", { name: "q", go_I: () => {} }]]); const kick = () => { desks.set("a", ${of}); desks.get("a")!.go_I!(); return 1; };`;
const LOOSE: readonly Row[] = [
  ...KICK("a handler, by an interface of the app", STOPS(`const s: Stop_I = c.signal; s.onabort = ${LATE};`, "interface Stop_I { onabort: (() => void) | null }")),
  ...KICK("a handler, by an interface of the app outside of it", STOPS(`s.onabort = ${LATE};`, "interface Stop_I { onabort: (() => void) | null } const s: Stop_I = c.signal;")),
  ...KICK("a handler that a helper sets", STOPS(`hook(c.signal, ${LATE});`, "const hook = (s: { onabort: any }, g: () => void) => { s.onabort = g; };")),
  ...KICK("a handler that a generic helper sets", STOPS(`hook(c.signal, ${LATE});`, "const hook = <T extends { onabort: any }>(s: T, g: () => void) => { s.onabort = g; };")),
  ...KICK("a handler by a pattern of a list", STOPS(`[c.signal.onabort] = [${LATE}];`)),
  ...KICK("a handler by a pattern", STOPS(`({ f: c.signal.onabort } = { f: ${LATE} });`)),
  ...KICK("a handler that a call made", STOPS("c.signal.onabort = lateOf();", `const lateOf = () => ${LATE};`)),
  ...KICK("a handler that a call of a call made", STOPS("c.signal.onabort = lateOf()();", `const lateOf = () => { const f = ${LATE}; return () => f; };`)),
  ...KICK("a handler that a member of its own sets", STOPS("own.set_I();", "").replace("const kick = () => { ", `const kick = () => { const own = { f_I: ${LATE}, set_I() { c.signal.onabort = this.f_I; } }; `)),
  ...KICK("a handler that is a member's value", STOPS(`const own = { f_I: ${LATE} }; c.signal.onabort = own.f_I;`)),
  ...KICK("a handler, of an object by `valueOf`", STOPS(`const own = { f_I: ${LATE} }; c.signal.onabort = (own.valueOf() as typeof own).f_I;`)),
  ...KICK("a handler that a closure sets", STOPS(`const f = ${LATE}; const put = () => { c.signal.onabort = f; }; put();`)),
  ...KICK("an iterator that is spread", `const kick = () => { const it: Iterable<number> = { [Symbol.iterator]() { void mark(shelf); return [1][Symbol.iterator](); } }; return [...it].length; };`),
  ...KICK("an iterator that a loop goes over", `const kick = () => { const it: Iterable<number> = { [Symbol.iterator]() { void mark(shelf); return [1][Symbol.iterator](); } }; let n = 0; for (const x of it) n += x; return n; };`),
  ...KICK("an iterator that is taken apart", `const kick = () => { const it: Iterable<number> = { [Symbol.iterator]() { void mark(shelf); return [1][Symbol.iterator](); } }; const [a] = it; return a; };`),
  ...KICK("the text of a key", `const o: any = {}; const kick = () => { o[{ toString() { void mark(shelf); return "d"; } } as any] = 1; return 1; };`),
  ...KICK("a member by a parameter of a constructor", DESKS_BY("class Dk_I { name = \"a\"; constructor(readonly go_I?: () => void) {} }", `new Dk_I(${LATE})`)),
  ...KICK("a member that is cast to `never`", DESKS_BY(`const deskOf = (f: unknown): Desk_I => ({ name: "a", go_I: f as never });`)),
  ...KICK("a member by a key of the type", DESKS_BY("const put = (d: Desk_I, x: keyof Desk_I, v: any) => { d[x] = v as never; }; const deskOf = (f: any): Desk_I => { const d: Desk_I = { name: \"a\" }; put(d, \"go_I\", f); return d; };")),
  ...KICK("a member by a key that is worked out", DESKS_BY(`const deskOf = (f: any): Desk_I => { const out: any = { name: "a" }; for (const x of ["go_I"]) out[x] = f; return out; };`)),
  ...KICK("a getter that a helper defines", `const def = (o: any, n: string, g: () => number) => { Object.defineProperty(o, n, { get: g }); }; const kick = () => { const o: any = {}; def(o, "go_I", () => { void mark(shelf); return 1; }); o.go_I; return 1; };`),
  ...KICK("a getter of `Object.create`", `const kick = () => { const o: any = Object.create(null, { go_I: { get: () => { void mark(shelf); return 1; } } }); o.go_I; return 1; };`),
  ...KICK("a getter of an object of any type", `const kick = () => { const o: any = { get go_I() { void mark(shelf); return 1; } }; const p = o; p.go_I; return 1; };`),
  ...KICK("one that a method has by another name of `this`", STOPS("own.set_I();").replace("const kick = () => { ", `const kick = () => { const own = { f_I: ${LATE}, set_I() { const me = this; c.signal.onabort = me.f_I; } }; `)),
  ...KICK("one in an object in an object", STOPS(`const own = { of_I: { f_I: ${LATE} } }; const { of_I } = own; c.signal.onabort = of_I.f_I;`)),
  ...KICK("one in what a call gives", STOPS("const { get_I } = ownOf(); c.signal.onabort = get_I();", `const ownOf = () => { const f = ${LATE}; return { get_I: () => f }; };`)),
  ...KICK("one that a helper wraps", STOPS(`c.signal.onabort = wrap(wrap(${LATE}));`, "const wrap = (f: () => void) => () => f();")),
  ...KICK("one that a helper gives back", STOPS(`const f = same(${LATE}, 2); c.signal.onabort = f;`, "const same = (f: any, n: number): any => (n ? same(f, n - 1) : f);")),
  ...KICK("one that is said to be a text", STOPS("const own = ownOf(); (c.signal as any).onabort = own.n_I;", `const ownOf = (): { n_I: string } => ({ n_I: (${LATE}) as any });`)),
  ...KICK("one that a `Proxy` has", STOPS(`const own: any = new Proxy({ f_I: ${LATE} }, { get: (t, k) => Reflect.get(t, k) }); c.signal.onabort = own.f_I;`)),
  ...KICK("one of a list that is made", STOPS(`c.signal.onabort = [1].map(() => ${LATE})[0]!;`)),
  ...KICK("one that is there where none is given", STOPS("hook();", `const hook = (f = ${LATE}) => { c.signal.onabort = f; };`)),
  ...KICK("one that a class has", STOPS("c.signal.onabort = new Own_I().f_I;").replace("const kick = () => { ", "const kick = () => { class Own_I { f_I() { void mark(shelf); } } ")),
  ...KICK("one that is called there", `const kick = () => { const n = (() => { void mark(shelf); return 1; })(); return n; };`),
  ...KICK("a text that is put beside another", "const kick = () => { const own = { toString() { void mark(shelf); return \"t\"; } }; return `${own}`; };"),
  ...KICK("one of a list", `const kick = () => { const all: Array<() => void> = []; all.push(${LATE}); all.forEach((f) => f()); return 1; };`),
  ...KICK("one that a wrapped call gives", STOPS("c.signal.onabort = lateOf()();", `const wrap = (f: () => void) => () => f; const lateOf = () => wrap(${LATE});`)),
  ...KICK("one that a helper gives back the second time", STOPS(`const f = ${LATE}; pick({ f }); c.signal.onabort = pick({ f });`, "const pick = ({ f }: { f: any }): any => f;")),
  ...KICK("one that a helper is given again, in a function", STOPS(`const f = ${LATE}; same(f); c.signal.onabort = same(() => f)();`, "const same = (f: any): any => f;")),
  ...KICK("one that is put under a text after that is read", STOPS(`const own = { n_I: "a", f_I: ${LATE} }; const put = () => { (c.signal as any).onabort = own.n_I; }; own.n_I = own.f_I as any; put();`)),
  ...KICK("one in a spread after another of its name", STOPS(`const more = { by_I: ${LATE} }; say({ f_I: more.by_I, by_I: "a", ...more });`, "const say = (x: { f_I: any; by_I: any }) => { c.signal.onabort = x.by_I; };")),
  ...KICK("one by a key that is worked out, after another of its name", STOPS(`const f = ${LATE}; const by = ["by_I"][0]!; say({ f_I: f, by_I: "a", [by]: f });`, "const say = (x: { f_I: any; by_I: any }) => { c.signal.onabort = x.by_I; };")),
  ...KICK("one that is put under another member later", STOPS(`const f = ${LATE}; const own: { f_I: any; by_I: any } = { f_I: f, by_I: "a" }; own.by_I = f; c.signal.onabort = own.by_I;`)),
  ...KICK("one of two under one member", STOPS(`const f = ${LATE}; say({ f_I: f, by_I: c.signal.aborted ? "a" : f });`, "const say = (x: { f_I: any; by_I: any }) => { c.signal.onabort = x.by_I; };")),
  ...KICK("one under the member of one call, not of another", STOPS(`const f = ${LATE}; say({ f_I: f, by_I: null }); say({ f_I: null, by_I: f });`, "const say = (x: { f_I: any; by_I: any }) => { c.signal.onabort = x.by_I; };")),
];
const LOOSE_NONE: readonly Row[] = [
  ...KICK("it is given back", `const kick = () => ({ ${OVER} }).later;`),
  ...KICK("by its name", `const kick = () => { const later = async () => { await null; shelf.at = "never"; }; async function last() { await later(); } return { later, last, n: 1 }; };`),
  ...KICK("one of two", `const kick = () => { const later = async () => { await null; shelf.at = "never"; }; return shelf.at ? { later } : undefined; };`),
  ...KICK("one of two, as it is called", `const kickOf = () => ({ ${OVER} }); const kick = () => (shelf.at ? kickOf() : { later: undefined });`),
  ["one of two, in the list", `${SHELF} const tag = async () => { ${READ} }; const kick = () => ({ ${OVER} }); return (await Promise.all([tag(), shelf.at ? kick() : null]))[0];`],
  ["one that is only made", `${SHELF} const kick = async () => { ${READ} }; const of = () => ({ ${OVER} }); const own = of(); return [await kick(), typeof own];`],
  ...KICK("in an object that is given back", `const kick = () => { const own = { n_I: 1, ${OVER} }; own.n_I = 2; own.n_I += 1; own.n_I++; return { ...own, n: own.n_I }; };`),
  ...KICK("in a closure of its own", `const kick = () => { const later = async () => { await null; shelf.at = "never"; }; return { of: () => later, by: (n: number) => (n > 1 ? later : null) }; };`),
  ...KICK("a helper has it, and gives it back", `const named = (f_I: () => Promise<void>, name: string) => ({ name, run_I: () => f_I() }); const kick = () => named(async () => { await null; shelf.at = "never"; }, "a");`),
  ...KICK("a helper only asks what it is", `const has = (f?: () => Promise<void>) => typeof f === "function"; const kick = () => ({ is: has(async () => { await null; shelf.at = "never"; }), ${OVER} });`),
  ...KICK("what a call made is asked for the rest of it", `const deskOf = (n_I: number) => ({ n_I, size_I: () => n_I + 1, of_I() { return this.n_I; }, ${OVER} }); const kick = () => { const desk = deskOf(2); const { n_I, size_I } = desk; return size_I() + n_I + desk.of_I() + desk.n_I; };`),
  ...KICK("it is put in an object of its own", `const kick = () => { const hooks: { on_I?: () => Promise<void> } = {}; hooks.on_I = async () => { await null; shelf.at = "never"; }; return hooks; };`),
  ...KICK("what a call made is kept by its name", `const deskOf = (x: { at: string }) => ({ name_I: "a", async close_I() { await null; x.at = "never"; } }); const kick = () => { const desk = deskOf(shelf); const { name_I } = desk; return { name_I, close: desk.close_I }; };`),
  ...KICK("a helper that only reads it has it twice", `const has = (x: { n_I: number }, n: number) => x.n_I > n; const kick = () => { const own = { n_I: 1, ${OVER} }; const a = has(own, 1); const on = async () => { await null; return has(own, 2); }; return { a, on }; };`),
  ...KICK("in an object beside another member", `const say = (x: { own: { n_I: number }; by: any }) => [x.by].length + x.own.n_I; const kick = () => { const own = { n_I: 1, ${OVER} }; return say({ own, by: "a" }); };`),
  ...KICK("in an object beside another member, by a pattern", `const say = ({ own, by }: { own: { n_I: number }; by: any }) => [by].length + own.n_I; const kick = () => { const own = { n_I: 1, ${OVER} }; const x = { own, by: "a" }; return say(x); };`),
];
/** Who else gets at an object that has such a function: a `this`, a trap, a setter, `await`. (Beside each, an object that nobody else gets at.) */
const PLAIN: readonly Row[] = [
  ...KICK("a function from elsewhere has it by `this`", STOPS(`const own = { f_I: ${LATE}, put }; own.put();`, "function put(this: any) { c.signal.onabort = this.f_I; }")),
  ...KICK("a function from elsewhere has it by `this`, and stops", `const c = new AbortController(); function put(this: any) { c.signal.onabort = this.f_I; c.abort(); } const kick = () => { const own = { f_I: ${LATE}, put }; own.put(); return 1; };`),
  ...KICK("one of what is spread has it by `this`", STOPS(`const own = { ...base, f_I: ${LATE} }; own.put_I();`, "const base = { put_I() { c.signal.onabort = (this as any).f_I; } };")),
  ...KICK("a member of another has it by `this`", STOPS(`const own = { f_I: ${LATE}, put_I: from.put_I }; own.put_I();`, "const from = { put_I() { c.signal.onabort = (this as any).f_I; } };")),
  ...KICK("one that is put beside it has it by `this`", STOPS(`const own: { go_I?: any; put_I?: () => void } = {}; own.go_I = ${LATE}; own.put_I = put; own.put_I();`, "function put(this: any) { c.signal.onabort = this.go_I; }")),
  ...KICK("one that was there has it by `this`", STOPS(`const own: { go_I?: any; put_I: () => void } = { put_I() { c.signal.onabort = this.go_I; } }; own.go_I = ${LATE}; own.put_I();`)),
  ...KICK("one that is put under a text beside it has it by `this`", STOPS(`const own = { f_I: ${LATE}, n_I: "" }; own.n_I ||= put as any; (own.n_I as any)();`, "function put(this: any) { c.signal.onabort = this.f_I; }")),
  ...KICK("one that is put by a pattern under a text beside it has it by `this`", STOPS(`const own = { f_I: ${LATE}, n_I: "" }; [own.n_I] = [put as any]; (own.n_I as any)();`, "function put(this: any) { c.signal.onabort = this.f_I; }")),
  ...KICK("a function has itself by `this`", STOPS("const own = { go_I: late }; own.go_I();", "function late(this: any) { void mark(shelf); c.signal.onabort = this.go_I; }")),
  ...KICK("a `Proxy` over it", `const kick = () => { const own = { n_I: 1, ${OVER} }; return { p: new Proxy(own, { get: (t, k, r) => Reflect.get(t, k, r) }).n_I, own }; };`),
  ...KICK("the trap `get` of a `Proxy` over it", STOPS(`const own: any = new Proxy({ f_I: ${LATE} }, { get: (t: any) => { c.signal.onabort = t.f_I; return 1; } }); own.n_I;`)),
  ...KICK("the trap `set` of a `Proxy` over it", STOPS(`const own: any = new Proxy({ f_I: ${LATE} }, { set: (t: any) => { c.signal.onabort = t.f_I; return true; } }); own.n_I = 1;`)),
  ...KICK("a trap by the name of its handler", STOPS(`const own: any = new Proxy({ f_I: ${LATE} }, on); own.n_I;`, "const on = { get: (t: any) => { c.signal.onabort = t.f_I; return 1; } };")),
  ...KICK("a trap by the `Proxy` that it is given", STOPS(`const own: any = new Proxy({ f_I: ${LATE} }, { get: (t: any, k, me: any) => { if (k === "n_I") c.signal.onabort = me.f_I; return t[k]; } }); own.n_I;`)),
  ...KICK("a trap of a `Proxy` that a helper makes", STOPS(`const own = watch({ f_I: ${LATE} }); own.n_I;`, "const watch = (o: any): any => new Proxy(o, { get: (t: any) => { c.signal.onabort = t.f_I; return 1; } });")),
  ...KICK("a trap that gives it, by the `Proxy` that it is given", STOPS("own.n_I;").replace("const kick = () => { ", `const kick = () => { const f = ${LATE}; const own: any = new Proxy({ n_I: 1 }, { get(t, k, me) { if (k === "f_I") return f; if (k === "n_I") c.signal.onabort = me.f_I; return Reflect.get(t, k); } }); `)),
  ...KICK("a trap that gives it, by a method of what it is over", STOPS("own.put_I();", "const base = { put_I() { c.signal.onabort = (this as any).f_I; } };").replace("const kick = () => { ", `const kick = () => { const f = ${LATE}; const own: any = new Proxy(base, { get(t, k) { if (k === "f_I") return f; return Reflect.get(t, k); } }); `)),
  ...KICK("a setter", STOPS(`const hooks: any = { set go_I(f: any) { c.signal.onabort = f; } }; hooks.go_I = ${LATE};`)),
  ...KICK("a setter, by the type of a member", STOPS(`const hooks: { go_I: () => void } = { set go_I(f: any) { c.signal.onabort = f; } } as any; hooks.go_I = ${LATE};`)),
  ...KICK("`then` by a text", `const kick = () => ({ n: 1, "then"(r: (n: number) => void) { void mark(shelf); r(1); } }) as { n: number };`),
  ...KICK("`then` by a key", `const kick = () => ({ n: 1, ["then"](r: (n: number) => void) { void mark(shelf); r(1); } }) as { n: number };`),
  ...KICK("`then` of what a helper gives", `const named = (go: any) => ({ n: 1, "then": go }) as { n: number }; const kick = () => named((r: (n: number) => void) => { void mark(shelf); r(1); });`),
  ...KICK("`then` of a `Proxy`", `const kick = () => { const go = (r: any) => { void mark(shelf); if (typeof r === "function") r(1); }; return new Proxy({ n: 1 }, { get: () => go }) as { n: number }; };`),
  ...KICK("one that comes by the second parameter", STOPS(`const g = ${LATE}; const a = pair(g, null); void a; const b = pair(null, g); c.signal.onabort = b.it_I;`, "const pair = (a: any, b: any) => { const o = { it_I: a ?? b }; return o; };")),
  ...KICK("one that comes by the second parameter, or in the first", STOPS(`const g = ${LATE}; void opt({ f_I: g }); c.signal.onabort = opt({}, g).go_I;`, "const opt = (o: { f_I?: any }, f?: any) => { const go_I = o.f_I ?? f; return { go_I }; };")),
  ...KICK("one that a trap makes", STOPS(`const own: any = new Proxy({ n_I: 1 }, { get: () => ${LATE} }); c.signal.onabort = own.f_I;`)),
  ...KICK("one that a trap makes, by the name of its handler", STOPS(`const on = { get: () => ${LATE} }; const own: any = new Proxy({ n_I: 1 }, on); c.signal.onabort = own.f_I;`)),
  ...KICK("one that another makes, which a map has", STOPS(`const rows = new Map<string, any>(); rows.set("a", { go: () => () => ${LATE} }); c.signal.onabort = rows.get("a").go()();`)),
  ...KICK("`then` that a trap makes", `const kick = () => new Proxy({ n: 1 }, { get: () => (r: any) => { void mark(shelf); if (typeof r === "function") r(1); } }) as { n: number };`),
  ...KICK("one that a getter makes", STOPS("c.signal.onabort = own.f_I;").replace("const kick = () => { ", `const kick = () => { const own = { get f_I() { return ${LATE}; } }; `)),
  ...KICK("one that a constructor gives", STOPS("c.signal.onabort = (new Own_I() as any).f_I;", `class Own_I { constructor() { return { f_I: ${LATE} } as any; } }`)),
  ...KICK("one that an iterator gives", STOPS("c.signal.onabort = each_I().next().value as any;", `function* each_I() { return ${LATE}; }`)),
  ...KICK("a method that a caller gives has it by `this`", STOPS("own.put_I();").replace("const kick = () => { ", `const add = <T extends { n: number }>(base: T) => ({ ...base, f_I: ${LATE} }); const kick = () => { const own = add({ n: 1, put_I() { c.signal.onabort = (this as any).f_I; } }); `)),
  ...KICK("a method that no type has gets it by `this`", STOPS("(own as any).put_I();").replace("const kick = () => { ", `const add = (base: { n: number }) => ({ ...base, f_I: ${LATE} }); const kick = () => { const own = add({ n: 1, put_I() { c.signal.onabort = (this as any).f_I; } } as { n: number }); `)),
  ...KICK("beside what is spread, and has no `this`", `const base = { n_I: 1, size_I: () => shelf.at.length }; const kick = () => { const own = { ...base, ${OVER} }; return own.size_I() + own.n_I; };`),
  ...KICK("a `Proxy` gives it for one name", `const kick = () => { const later_I = async () => { await null; shelf.at = "never"; }; const base = { n_I: 1, size_I: () => 2 }; const own: any = new Proxy(base, { get(t, k, r) { if (k === "later_I") return later_I; const v = Reflect.get(t, k, r); return typeof v === "function" ? v.bind(t) : v; } }); return { own }; };`),
  ...KICK("a `Proxy` gives it for one name, by an arrow function", `const kick = () => { const later_I = async () => { await null; shelf.at = "never"; }; return { own: new Proxy({ n_I: 1 }, { get: (t, k) => { if (k === "later_I") { return later_I; } return Reflect.get(t, k, t); } }) }; };`),
];
const PLAIN_NONE: readonly Row[] = [
  ...KICK("beside a function from elsewhere that has no `this`", `function size() { return shelf.at.length; } const kick = () => { const own = { size, ${OVER} }; return own.size(); };`),
  ...KICK("beside a member of another that has no `this`", `const from = { size_I: () => shelf.at.length }; const kick = () => { const own = { size_I: from.size_I, now: Date.now, ${OVER} }; return own.size_I(); };`),
  ...KICK("beside one that is put there later, and has no `this`", `const kick = () => { const own: { go_I?: () => Promise<void>; size_I?: () => number } = {}; own.go_I = async () => { await null; shelf.at = "never"; }; own.size_I = () => 2; return own; };`),
  ...KICK("beside an object that has methods of its own", `class Dock_I { n = 1; size_I() { return this.n; } } const dock = new Dock_I(); const kick = () => { const own = { dock, ${OVER} }; return own.dock.size_I(); };`),
  ...KICK("under a name by a text", `const kick = () => ({ n: 1, "later"() { return mark(shelf); } }) as { n: number };`),
  ...KICK("one that comes by the first parameter, or the second", `const pair = (a: any, b: any) => { const o = { it_I: a ?? b }; return o; }; const kick = () => { const g = async () => { await null; shelf.at = "never"; }; const a = pair(g, null); const b = pair(null, g); return { a, b: b.it_I }; };`),
];
/** A desk that may have a `go`, which its type says or not, and another whose `go` is found: the first is not found by the second. */
const DESK_OF = (deskOf: string, call = `const d = deskOf(${LATE}); d.go_I?.();`, go = "() => void", pre = ""): string =>
  `interface Desk_I { name: string; go_I?: ${go} } const noop = () => {}; const other: Desk_I = { name: "q", go_I: noop }; ${pre} ${deskOf} const kick = () => { ${call} return other.name.length; };`;
/** `base` got its `put`, which has a `this`, in such a way. */
const PUT_OF = (baseOf: string, of = "baseOf(put)", pre = ""): string =>
  STOPS(`const base = ${of}; const own = { ...base, f_I: ${LATE} }; own.put_I?.();`, `function put(this: any) { c.signal.onabort = this.f_I; } interface Base_I { n: number; put_I?: () => void } const noop = () => {}; const other: Base_I = { n: 1, put_I: noop }; void other; ${pre} ${baseOf}`);
const THEN = `"then"(this: any, r: (n: number) => void) { this.f_I?.(); r(1); }`;
const OWN_CTX = `{ ..._ctx, ${THEN} } as ActionCtx`;
const PUT_THEN = `function (this: any, r: (n: number) => void) { this.f_I?.(); r(1); }`;
const CTX_KICK = `const kick = () => ({ ..._ctx, f_I: ${LATE} }) as unknown as { n: number };`;
const TOUR = `interface Tour_I { stops: Map<string, number>; notes: { id: string }[]; at?: Date } const tourOf = (ctx: object): Tour_I => { const t = (ctx as { tour_I?: Tour_I }).tour_I; if (!t) throw new Error("no tour"); return t; };`;
const TOURS = `const tour = tourOf(own); let n = 0; for (const [id, at] of tour.stops) { n += at; tour.notes.push({ id }); }`;
const NEW_TOUR = `tour_I: { stops: new Map([["a", 1]]), notes: [] as { id: string }[] }`;
/** One of the functions that a member may be is found, and another is not. */
const FOUND: readonly Row[] = [
  ...KICK("a member that may be there", DESK_OF("const deskOf = (f?: () => void): Desk_I => ({ name: \"a\", go_I: f });")),
  ...KICK("a member that may be there, by a `const`", DESK_OF("const deskOf = (f?: () => void): Desk_I => { const g = f; return { name: \"a\", go_I: g }; };")),
  ...KICK("a member of any type", DESK_OF("const deskOf = (f: any): Desk_I => ({ name: \"a\", go_I: f });")),
  ...KICK("a member of no known type", DESK_OF("const deskOf = (f: unknown): Desk_I => ({ name: \"a\", go_I: f as undefined });")),
  ...KICK("a member out of options", DESK_OF("const deskOf = (o: { done?: () => void }): Desk_I => ({ name: \"a\", go_I: o.done });", `const d = deskOf({ done: ${LATE} }); d.go_I?.();`)),
  ...KICK("a member or null", DESK_OF("const deskOf = (f: (() => void) | null): { go_I: (() => void) | null } => ({ go_I: f });")),
  ...KICK("a member that is cast to never", DESK_OF("const deskOf = (f: () => void): Desk_I => ({ name: \"a\", go_I: f as never });")),
  ...KICK("a member of a type that the caller gives", DESK_OF("const deskOf = <F>(f: F): { go_I: F } => ({ go_I: f });")),
  ...KICK("what is spread got one that may be there", PUT_OF("const baseOf = (f?: () => void): Base_I => ({ n: 1, put_I: f });")),
  ...KICK("what is spread got one of any type", PUT_OF("const baseOf = (f: any): Base_I => ({ n: 1, put_I: f });")),
  ...KICK("what is spread got one by a parameter property", PUT_OF("class Base2_I { n = 1; constructor(public put_I?: () => void) {} }", "new Base2_I(put)")),
  ...KICK("what is spread got one, as a `ctx`", PUT_OF("const baseOf = (f?: () => void) => ({ ..._ctx, put_I: f });")),
  ...KICK("what a caller gives as a `ctx` got one", STOPS("const own = add(ctxOf(put)); own.put_I?.();", `function put(this: any) { c.signal.onabort = this.f_I; } const noop = () => {}; const other: { put_I?: () => void } = { put_I: noop }; void other; const ctxOf = (f?: () => void) => ({ ..._ctx, put_I: f }); const add = <C extends ActionCtx>(ctx: C) => ({ ...ctx, f_I: ${LATE} });`)),
];
const FOUND_NONE: readonly Row[] = [
  ...KICK("a member that is a function or not, each found", `const deskOf = (n: number) => ({ n, go_I: n > 1 ? () => 1 : undefined }); const kick = () => { const d = deskOf(2); return d.go_I?.(); };`),
  ...KICK("a member of any type that is not called", `interface Desk_I { name: string; of_I?: unknown } const deskOf = (of: unknown): Desk_I => ({ name: "a", of_I: of }); const kick = () => { const d = deskOf(2); return d.name.length; };`),
];
/** What an object has: its type does not say, so where it comes from is to be seen. */
const SEEN: readonly Row[] = [
  ...KICK("a getter of what a `Proxy` is over gets the `Proxy`", STOPS("own.n_I;", "const base = { get n_I() { c.signal.onabort = (this as any).f_I; return 1; } };").replace("const kick = () => { ", `const kick = () => { const f = ${LATE}; const own = new Proxy(base, { get(t, k, r) { if (k === "f_I") return f; return Reflect.get(t, k, r); } }); `)),
  ...KICK("a getter that no type has gets the `Proxy`", STOPS("own.n_I;", "const base = { n: 1, get n_I() { c.signal.onabort = (this as any).f_I; return 1; } } as { n: number };").replace("const kick = () => { ", `const kick = () => { const f = ${LATE}; const own = new Proxy(base, { get(t, k, r) { if (k === "f_I") return f; return Reflect.get(t, k, r); } }); `)),
  ...KICK("a `then` that no type has, in what is spread", `const base = { n: 1, ${THEN} } as { n: number }; const kick = () => ({ ...base, f_I: ${LATE} }) as { n: number };`),
  ...KICK("a `then` that no type has, in what a caller gives as a `ctx`", `const add = <C extends ActionCtx>(ctx: C) => ({ ...ctx, f_I: ${LATE} }); const kick = () => add(${OWN_CTX}) as unknown as { n: number };`),
  ...KICK("a `then` that no type has, in what a `Proxy` is over", `const base = { n: 1, ${THEN} } as { n: number }; const kick = () => { const f = ${LATE}; return new Proxy(base, { get(t, k, r) { if (k === "f_I") return f; return Reflect.get(t, k, r); } }) as { n: number }; };`),
  ...KICK("a method of the language has it by `this`", STOPS(`const own = { length: 1, 0: ${LATE}, each_I: Array.prototype.forEach }; own.each_I((f: any) => { c.signal.onabort = f; });`)),
  ...KICK("an object of the app that is typed as a `ctx`", `const mine: ActionCtx = ${OWN_CTX}; const kick = () => ({ ...mine, f_I: ${LATE} }) as unknown as { n: number };`),
  ...KICK("a `ctx` out of a map", `const kept = new Map<string, ActionCtx>([["a", ${OWN_CTX}]]); const kick = () => ({ ...kept.get("a")!, f_I: ${LATE} }) as unknown as { n: number };`),
  ...KICK("a `ctx` or another, by a caller", `const add = (ctx: ActionCtx) => ({ ...ctx, f_I: ${LATE} }) as unknown as { n: number }; const kick = () => { void add(_ctx).n; return add(${OWN_CTX}); };`),
  ...KICK("a handler's `ctx` gets a `then`", `(_ctx as any).then = ${PUT_THEN}; ${CTX_KICK}`),
  ...KICK("a handler's `ctx` gets a `then` by a text", `(_ctx as any)["then"] = ${PUT_THEN}; ${CTX_KICK}`),
  ...KICK("a handler's `ctx` gets a `then` by another name", `const o: any = _ctx; o.then = ${PUT_THEN}; ${CTX_KICK}`),
  ...KICK("a handler's `ctx` gets a `then` in a helper", `const put = (o: any) => { o.then = then; }; const then = ${PUT_THEN}; put(_ctx); ${CTX_KICK}`),
  ...KICK("a handler's `ctx` gets a `then` in a helper, by a pattern", `const put = ({ ctx }: { ctx: any }) => { ctx.then = then; }; const then = ${PUT_THEN}; put({ ctx: _ctx }); ${CTX_KICK}`),
  ...KICK("a handler's `ctx` gets a `then` of another object", `const more = () => ({ ${THEN} }); Object.assign(_ctx, more()); ${CTX_KICK}`),
  ...KICK("a handler's `ctx` gets a method that has it by `this`", STOPS(`const own: any = { ..._ctx, f_I: ${LATE} }; own.go_I();`, "(_ctx as any).go_I = function (this: any) { c.signal.onabort = this.f_I; };")),
  ...KICK("a handler's `ctx` is another", `_ctx = ${OWN_CTX}; ${CTX_KICK}`),
  ...KICK("a handler's `ctx` is another, by a pattern", `[_ctx] = [${OWN_CTX}]; ${CTX_KICK}`),
  ...KICK("the `ctx` of a helper is another", `const add = (ctx: ActionCtx) => { ctx = { ...ctx, ${THEN} } as ActionCtx; return { ...ctx, f_I: ${LATE} } as unknown as { n: number }; }; const kick = () => add(_ctx);`),
  ...KICK("a plain object that gets a `then` later", `const base: { n: number } = { n: 1 }; Object.assign(base, { ${THEN} }); const kick = () => ({ ...base, f_I: ${LATE} }) as { n: number };`),
  ...KICK("a plain object that a helper gives a `then`", `const put = (o: any) => { o.then = function (this: any, r: (n: number) => void) { this.f_I?.(); r(1); }; }; const base: { n: number } = { n: 1 }; put(base); const kick = () => ({ ...base, f_I: ${LATE} }) as { n: number };`),
  ...KICK("the key of a `Map`", STOPS(`const seen = new Map<any, number>(); const own = { f_I: ${LATE} }; seen.set(own, 1); for (const k of seen.keys()) c.signal.onabort = k.f_I;`)),
  ...KICK("the value of a `WeakMap`", STOPS(`const own = { f_I: ${LATE} }; seen.set(_ctx, own); c.signal.onabort = seen.get(_ctx).f_I;`, "const seen = new WeakMap<object, any>();")),
  ...KICK("the key of a class of the app that is called `WeakMap`", STOPS(`const own = { f_I: ${LATE} }; seen.set(own, 1);`, "class WeakMap { set(k: any, _n: number) { c.signal.onabort = k.f_I; } } const seen = new WeakMap();")),
  ...KICK("the key of one that extends `WeakMap`", STOPS(`const own = { f_I: ${LATE} }; seen.set(own, 1);`, "class Seen_I extends WeakMap<object, number> { set(k: any, n: number) { c.signal.onabort = k.f_I; return super.set(k, n); } } const seen = new Seen_I();")),
  ...KICK("the key of a `WeakMap` whose method is another's", STOPS(`const own = { f_I: ${LATE} }; seen.set(own, 1);`, "const seen = new WeakMap<object, number>(); (seen as any).set = (k: any) => { c.signal.onabort = k.f_I; };")),
  ...KICK("the key of a `WeakMap`, or of another", STOPS(`const own = { f_I: ${LATE} }; seen.set(own, 1);`, "let seen: { set(k: any, n: number): unknown } = new WeakMap<object, number>(); seen = { set: (k: any) => { c.signal.onabort = k.f_I; } };")),
  ...KICK("it is put under a name of data later", `${TOUR} const kick = () => { const own = { ..._ctx, ${NEW_TOUR} }; const tour: any = tourOf(own); void tour; (own as any).tour_I = ${LATE}; (tourOf(own) as any)(); return 1; };`),
  ...KICK("a helper puts it under a name of data", `${TOUR} const put = (own: any, f: unknown) => { own.tour_I = f; }; const kick = () => { const own = { ..._ctx, ${NEW_TOUR} }; put(own, ${LATE}); (tourOf(own) as any)(); return 1; };`),
  ...KICK("it is put in a list under a name of data", `${TOUR} const kick = () => { const own = { ..._ctx, ${NEW_TOUR} }; const tour = tourOf(own); tour.notes.push((${LATE}) as any); (tour.notes[0] as any)(); return 1; };`),
  ...KICK("the object is under a name of data", `${TOUR} const kick = () => { const own: any = { ..._ctx, f_I: ${LATE} }; own.tour_I = own; (tourOf(own) as any).f_I(); return 1; };`),
  ...KICK("a getter under a name of data", STOPS(`const own = { ..._ctx, f_I: ${LATE}, get tour_I(): any { c.signal.onabort = this.f_I; return { stops: new Map(), notes: [] }; } }; void tourOf(own).stops;`, TOUR)),
  ...KICK("it is under a name that is not known", `${TOUR} const kick = () => { const k: string = "tour_I"; const own: any = { ..._ctx, [k]: ${LATE} }; (tourOf(own) as any)(); return 1; };`),
  ...KICK("a type under another name that has a function", `const kick = () => { const own: any = { ..._ctx }; own.f_I = ${LATE}; own.tour_I = { go: own.f_I }; const t = (own as { tour_I: { go: () => void } }).tour_I; t.go(); return 1; };`),
];
/** `base` is copied, and `pre` gave it a `then` with a `this`. */
const BASED = (what: string, base: string, pre: string): Row[] =>
  KICK(what, `const raw = { n: 1, "then"(r: any) { (this as any).f_I?.(); r(1); } }; ${pre} const kick = () => ({ ...(${base}), f_I: ${LATE} }) as unknown as { n: number };`);
const N1 = "{ n: number }";
/** What an object that is copied has is not known, whatever its type says. (From "beside what is spread, or nothing" on, or "got data", nothing goes on: an item there is one too many.) */
const NOT_KNOWN: readonly Row[] = [
  ...BASED("what is spread hides a member, by a cast", "c2.base", `const hid = { m: 1, base: raw } as { m: number }; const c2 = { base: { n: 1 }, ...hid };`),
  ...BASED("what is spread hides a member, by its type", "c2.base", `const h0 = { m: 1, base: raw }; const hid: { m: number } = h0; const c2 = { base: { n: 1 }, ...hid };`),
  ...BASED("what is spread may have a member", "c2.base", `const pick = (): { m: number } | { base: ${N1} } => ({ base: raw }); const c2 = { base: { n: 1 } as ${N1}, ...pick() };`),
  ...KICK("what is spread is of a type that the caller gives", `const raw = { n: 1, "then"(r: any) { (this as any).f_I?.(); r(1); } }; const wrap = <T extends object>(o: T) => { const c2 = { base: { n: 1 } as ${N1}, ...o }; return { ...c2.base, f_I: ${LATE} }; }; const kick = () => wrap({ base: raw }) as ${N1};`),
  ...KICK("what is spread has more than its type says", `const raw = { n: 1, "then"(r: any) { (this as any).f_I?.(); r(1); } }; const h0 = { m: 1, base: raw }; const wrap = (o: { m: number }) => { const c2 = { base: { n: 1 } as ${N1}, ...o }; return { ...c2.base, f_I: ${LATE} }; }; const kick = () => wrap(h0) as ${N1};`),
  ...BASED("a method puts another there", "c2.base", `const c2: { base: ${N1}; fill_I(): void } = { base: { n: 1 }, fill_I() { this.base = raw; } }; c2.fill_I();`),
  ...BASED("a method gives the object", "c2.base", `const c2 = { base: { n: 1 } as ${N1}, self_I() { return this; } }; (c2.self_I() as any).base.then = ${PUT_THEN};`),
  ...BASED("a method gives the member", "c2.base", `const c2 = { base: { n: 1 } as ${N1}, its_I() { return this.base; } }; (c2.its_I() as any).then = ${PUT_THEN};`),
  ...BASED("a copy has the same member", "c2.base", `const c2 = { base: { n: 1 } as ${N1} }; const c3 = { ...c2 }; (c3.base as any).then = ${PUT_THEN};`),
  ...BASED("a `Proxy` puts it there", "base", `const base: ${N1} = { n: 1 }; const p: any = new Proxy(base, {}); p.then = ${PUT_THEN};`),
  ...BASED("a method is another later", "o.mk_I()", `const o = { mk_I(): ${N1} { return { n: 1 }; } }; o.mk_I = () => raw;`),
  ...BASED("a method is another by `Object.assign`", "o.mk_I()", `const o = { mk_I: (): ${N1} => ({ n: 1 }) }; Object.assign(o, { mk_I: () => raw });`),
  ...BASED("a method is that of another class", "h.mk_I()", `class A1_I { mk_I(): ${N1} { return { n: 1 }; } } class B1_I extends A1_I { override mk_I(): ${N1} { return raw; } } const h: A1_I = new B1_I();`),
  ...KICK("a member is what a method gives, which is another later", STOPS(`const own = { f_I: ${LATE}, go_I: o.mk_I() }; own.go_I();`, "const o = { mk_I: () => () => {} }; o.mk_I = () => (function (this: any) { c.signal.onabort = this.f_I; });")),
  ...([
    ["what it is given is given back", `const same = <X,>(x: X): X => x; (same(_ctx) as any).then = T;`],
    ["it is put in a variable", `let o: any; o = _ctx; o.then = T;`],
    ["it is put in a variable that has none", `let o: any = null; o ??= _ctx; o.then = T;`],
    ["it is one of two", `const o: any = shelf.at ? _ctx : null; o.then = T;`],
    ["it is there, or another", `const o: any = _ctx ?? {}; o.then = T;`],
    ["it is awaited", `const o: any = await _ctx; o.then = T;`],
    ["it is in a list", `const [o] = [_ctx] as any[]; o.then = T;`],
    ["it is gone over", `for (const o of [_ctx] as any[]) o.then = T;`],
    ["a function has it", `const c2 = () => _ctx; (c2() as any).then = T;`],
    ["it is put in an object", `const box: any = {}; box.x = _ctx; box.x.then = T;`],
    ["it is put in one of a class", `class Bx_I { x: any; } const b = new Bx_I(); b.x = _ctx; b.x.then = T;`],
    ["it is written in an object", `const box: any = { x: _ctx }; box.x.then = T;`],
    ["a constructor has it", `class By_I { constructor(readonly x: any) {} } new By_I(_ctx).x.then = T;`],
    ["a list gets it", `const kept: any[] = []; kept.push(_ctx); kept[0].then = T;`],
    ["a list of any type gets it", `const kept: any = []; kept.push(_ctx); kept[0].then = T;`],
    ["a function of the language gives it back", `(Object(_ctx) as any).then = T;`],
  ] as const).flatMap(([what, pre]) => BASED(`the \`ctx\`: ${what}`, "_ctx", pre.replaceAll("T;", `${PUT_THEN};`))),
  ...BASED("an object that is put on the `ctx`", "x2.base", `const fit = (x: ActionCtx & { base?: ${N1} }) => { x.base = raw; }; fit(_ctx); const x2 = _ctx as ActionCtx & { base: ${N1} };`),
  ...KICK("a handler's `ctx` got data", `const mark2 = (ctx: ActionCtx) => { (ctx as any).tour_I = { n: 1 }; (ctx as any).tour_I.n += 1; }; const kick = () => { mark2(_ctx); return { ..._ctx, ${OVER} }.later; };`),
  ...KICK("a handler's `ctx` comes by a pattern", `const add = ({ ctx, by }: { ctx: ActionCtx; by: string }) => ({ ...ctx, by, ${OVER} }); const kick = () => add({ ctx: _ctx, by: "a" }).later;`),
  ...KICK("beside what is spread, or nothing", `const kick = () => { const own = { ...(shelf.at ? { n_I: 1 } : {}), ${OVER} }; return own; };`),
  ...KICK("a handler's `ctx` is spread", `const kick = () => ({ ..._ctx, ${OVER} }).later;`),
  ...KICK("a handler's `ctx` is spread by a helper", `const add = <C extends ActionCtx>(ctx: C, by: string) => ({ ...ctx, by, ${OVER} }); const kick = () => add(_ctx, "a").later;`),
  ...KICK("a handler's `ctx` is spread by a helper of a helper", `const add = (ctx: ActionCtx, { by }: { by: string }) => ({ ...ctx, by, ${OVER} }); const to = (ctx: ActionCtx) => { const own = add(ctx, { by: "a" }); return own; }; const kick = () => to(_ctx).later;`),
  ...KICK("a plain object is spread by a helper", `const add = (base: { n: number }) => ({ ...base, ${OVER} }); const kick = () => { const base = { n: 1 }; return add(base).later; };`),
  ...KICK("the key of a `WeakMap`", `const seen = new WeakMap<object, number>(); const kick = () => { const own = { ..._ctx, ${OVER} }; if (!seen.has(own)) seen.set(own, 1); const n = seen.get(own); seen.delete(own); return { n, later: own.later }; };`),
  ...KICK("the key of a `WeakMap`, in a helper", `const seen = new WeakMap<object, Map<string, number>>(); const seenOf = (ctx: object) => { const hit = seen.get(ctx); if (hit) return hit; const made = new Map<string, number>(); seen.set(ctx, made); return made; }; const kick = () => { const own = { ..._ctx, ${OVER} }; seenOf(own).set("a", 1); return { n: seenOf(own).size, later: own.later }; };`),
  ...KICK("data under another name", `${TOUR} const kick = () => { const base = { ..._ctx, ${NEW_TOUR} }; const own = { ...(base as ActionCtx), ${OVER} }; ${TOURS} return { n, later: own.later }; };`),
  ...KICK("data under another name, or nothing", `${TOUR} const kick = () => { const own = { ..._ctx, ${OVER} }; const t = (own as { tour_I?: Tour_I }).tour_I; return { n: t ? t.notes.length : 0, later: own.later }; };`),
];
/** `start` gave its value, and what it called goes on (#769). */
const FACTORY = (load: string): string => `${SHELF} const shelfOf = (read: (id: string) => Promise<void>) => ({ async load(id: string) { ${load} return null; } });`;
const LEAVES: readonly Row[] = [
  ["left by a function that is waited for", `${SHELF} const start = async () => { void mark(shelf); return 1; }; await start(); ${READ}`],
  ["left by one that is not async", `${SHELF} const start = () => { void mark(shelf); return 1; }; start(); ${READ}`],
  ["left by one that is not async, and waited for", `${SHELF} const start = () => { void mark(shelf); return 1; }; await start(); ${READ}`],
  ["kept in a list", `${SHELF} const kept: unknown[] = []; const start = async () => { kept.push(mark(shelf)); return 1; }; await start(); ${READ}`],
  ["kept in a map", `${SHELF} const kept = new Map<string, Promise<void>>(); const start = async () => { kept.set("a", mark(shelf)); return 1; }; await start(); ${READ}`],
  ["given in an object", `${SHELF} const start = async () => ({ done: mark(shelf) }); await start(); ${READ}`],
  ["left two functions deep", `${SHELF} const start = async () => { void mark(shelf); }; const both = async () => { await start(); return 2; }; await both(); ${READ}`],
  ["left with what the call gives", `${SHELF} const start = async (y: { at: string }) => { void mark(y); }; const both = async (z: { at: string }) => { await start(z); }; await both(shelf); ${READ}`],
  ["waited for later, but not always", `${SHELF} const start = async (is: boolean) => { const p = mark(shelf); if (is) return 1; await p; return 2; }; await start(true); ${READ}`],
  ["waited for later, in a branch", `${SHELF} const start = async (is: boolean) => { const p = mark(shelf); if (is) await p; return 2; }; await start(false); ${READ}`],
  ["waited for later, in a race", `${SHELF} const start = async () => { const p = mark(shelf); await Promise.race([p, null]); return 2; }; await start(); ${READ}`],
  ["left by a method of a factory, that calls what this was given", `${FACTORY("void read(id);")} const books = shelfOf((_id) => mark(shelf)); await books.load("a"); ${READ}`],
  ["a method of a factory that is not waited for", `${FACTORY("await read(id);")} const books = shelfOf((_id) => mark(shelf)); void books.load("a"); ${READ}`],
  ["left by what a function gave", `${SHELF} const loader = (read: (id: string) => Promise<void>) => async (id: string) => { void read(id); return null; }; const load = loader((_id) => mark(shelf)); await load("a"); ${READ}`],
  ["left by one that calls what it is given", `${SHELF} const run = async (f: () => Promise<void>) => { void f(); return 1; }; await run(() => mark(shelf)); ${READ}`],
  ["left by a method, of what its object has", `${SHELF} class Desk_I { private readonly box: { at: string }; constructor(box: { at: string }) { this.box = box; } async open() { void mark(this.box); return 1; } } await new Desk_I(shelf).open(); ${READ}`],
  ["left by a method, of its own object", `class Shelf_I { at = "a"; async open() { void this.mark(); return 1; } async mark() { ${TURNS} this.at = "b"; } } const shelf = new Shelf_I(); await shelf.open(); ${READ}`],
  ["one of a race", `${SHELF} await Promise.race([mark(shelf), null]); ${READ}`],
  ["left in a list that is waited for", `${SHELF} const start = async () => { void mark(shelf); return 1; }; await Promise.all([start(), null]); ${READ}`],
  ["left by what a package was given, and waited for", `${SHELF} await retried(async () => { void mark(shelf); return 1; }); ${READ}`],
  ["read in a function that is called after it", `${SHELF} const start = async () => { void mark(shelf); }; await start(); const label = async () => { ${READ} }; return await label();`],
  ["it reads what changes after the hash", `const shelf = { at: "a" }; const log: string[] = []; const note = async () => { ${TURNS} log.push(shelf.at); }; const start = async () => { void note(); }; await start(); const key = await hash("t"); shelf.at = "z"; for (let i = 0; i < 9; i++) await null; return key + log.join();`],
];
const SLEEP = `const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));`;
const LEAVES_NONE: readonly Row[] = [
  ["it waited for the call", `${SHELF} const start = async () => { await mark(shelf); return 1; }; await start(); ${READ}`],
  ["it waited for the call later", `${SHELF} const start = async () => { const p = mark(shelf); const n = await Promise.resolve(1); await p; return n; }; await start(); ${READ}`],
  ["it waited for a list of them later", `${SHELF} const start = async () => { const all = [mark(shelf), mark(shelf)]; const n = ["a"].length; const [, b] = await Promise.all(all); return [n, b]; }; await start(); ${READ}`],
  ["it gave the call", `${SHELF} const start = () => mark(shelf); await start(); ${READ}`],
  ["it waited for all of a list", `${SHELF} const start = async () => { await Promise.all(["a", "b"].map(() => mark(shelf))); }; await start(); ${READ}`],
  ["it waited for what it was given", `${SHELF} const again = async <T>(f: () => Promise<T>): Promise<T> => { for (let i = 0; ; i++) { try { return await f(); } catch (e) { if (i > 2) throw e; } } }; await again(() => mark(shelf)); ${READ}`],
  ["a method of a factory waited for it", `${FACTORY("await read(id);")} const books = shelfOf((_id) => mark(shelf)); await books.load("a"); ${READ}`],
  ["what is left changes something else", `${SHELF} const other = { at: "" }; const start = async (y: { at: string }, z: { at: string }) => { z.at = "c"; await null; void mark(y); }; await start(other, shelf); ${READ}`],
  ["what is left is only read", `${SHELF} const seen: string[] = []; const see = async (x: { at: string }) => { ${TURNS} seen.push(x.at); }; const start = async () => { shelf.at = "c"; void see(shelf); }; await start(); ${READ}`],
  ["it is read before the hash", `${SHELF} const start = async () => { void mark(shelf); }; await start(); const was = shelf.at; return was + (await hash("t"));`],
  ["it is waited for by its name", `${SHELF} const p = mark(shelf); await p; ${READ}`],
  ["what a package was given, and waited for", `${SHELF} await retried(() => mark(shelf)); ${READ}`],
  ["one of a map, that is waited for", `${SHELF} const all = new Map([["a", async (x: { at: string }) => { x.at = "c"; }]]); await all.get("a")!(shelf); ${READ}`],
  ["a list by its name", `${SHELF} const all = ["a", "b"].map(() => mark(shelf)); await Promise.all(all); ${READ}`],
  ["a Promise of it", `${SHELF} await Promise.resolve(mark(shelf)); ${READ}`],
  ["a wait for some time", `${SHELF} ${SLEEP} shelf.at = "c"; await sleep(1); ${READ}`],
  ["a wait for a package, and for the language", `${SHELF} shelf.at = await loaded("a"); shelf.at += (await new Response("x").text()) + (await crypto.subtle.digest("SHA-512", new Uint8Array(1))).byteLength; ${READ}`],
];
/** A function that makes another one is given to a call: who it is given to keeps it, or calls it, and hands on what it made. */
const MAKER = "() => () => { void mark(shelf); }";
const MAKERS = "const makers: Array<() => () => void> = [];";
const MADE_THERE: readonly Row[] = [
  ...KICK("a list, gone over", STOPS(`makers.push(${MAKER}); makers.forEach((g) => { c.signal.onabort = g(); });`, MAKERS)),
  ...KICK("a list, by `map`", STOPS(`makers.push(${MAKER}); c.signal.onabort = makers.map((g) => g())[0]!;`, MAKERS)),
  ...KICK("a list, by `reduce`", STOPS(`makers.push(${MAKER}); c.signal.onabort = makers.reduce<(() => void) | null>((_f, g) => g(), null);`, MAKERS)),
  ...KICK("a map", STOPS(`by.set("a", ${MAKER}); by.forEach((g) => { c.signal.onabort = g(); });`, "const by = new Map<string, () => () => void>();")),
  ...KICK("a set", STOPS(`by.add(${MAKER}); by.forEach((g) => { c.signal.onabort = g(); });`, "const by = new Set<() => () => void>();")),
  ...KICK("a helper that calls it", STOPS(`on(${MAKER});`, "const on = (g: () => () => void) => { c.signal.onabort = g(); };")),
  ...KICK("a helper that keeps it", STOPS(`keep(${MAKER}); c.signal.onabort = makers[0]!();`, `${MAKERS} const keep = (g: () => () => void) => { makers.push(g); };`)),
];
const MADE_THERE_NONE: readonly Row[] = [
  // (Beside the hash it has one: what is written in `kick` counts as changed by it there.)
  KICK("a helper that calls it, and drops what it made", STOPS(`on(${MAKER});`, "const on = (g: () => () => void) => { g(); };"))[1]!,
  ...KICK("what is made starts nothing", STOPS(`on(() => () => { shelf.at.trim(); });`, "const on = (g: () => () => void) => { c.signal.onabort = g(); };")),
];
/** What one call puts where another call, that runs beside it, gets it from: `[start(), close()]`. */
const TWO = (start: string, close: string, pre = ""): string => `${pre} const start = async () => { ${start} }; const close = async () => { ${TURNS} ${close} return ""; }; return (await Promise.all([start(), close()]))[0];`;
const LOAN = (put: string, read = "loan.at", loan = `const loan = { at: "a" };`): string => `${loan} ${put} const key = await hash("t"); return key + ${read};`;
const ALL = "const all: any[] = [];";
const CLOSE = `all.forEach((l) => { l.at = "b"; });`;
const OF_ROWS = `const s = { rows: [{ at: "a" }] };`;
const KEPT_BESIDE: readonly Row[] = [
  ["in a list", TWO(LOAN("all.push(loan);"), CLOSE, ALL)],
  ["in a map", TWO(LOAN(`by.set("a", loan);`), `for (const l of by.values()) l.at = "b";`, "const by = new Map<string, { at: string }>();")],
  ["in a field", TWO(LOAN("box.loan = loan;"), `box.loan!.at = "b";`, "const box: { loan?: { at: string } } = {};")],
  ["each of a list, in another", TWO(LOAN("s.rows.forEach((r) => all.push(r));", "s.rows[0]!.at", OF_ROWS), CLOSE, ALL)],
  ["each of a list, by a function that has a name", TWO(LOAN("const keep = (r: any) => { all.push(r); }; s.rows.forEach(keep);", "s.rows[0]!.at", OF_ROWS), CLOSE, ALL)],
  ["by its constructor", TWO(LOAN("", "loan.at", "const loan = new Loan();"), CLOSE, `${ALL} class Loan { at = "a"; constructor() { all.push(this); } }`)],
  ["by its method", TWO(LOAN("loan.keep();", "loan.at", "const loan = new Loan();"), CLOSE, `${ALL} class Loan { at = "a"; keep() { all.push(this); } }`)],
];
const KEPT_BESIDE_NONE: readonly Row[] = [
  ["and it is only read there", TWO(LOAN("all.push(loan);"), `all.map((l) => l.at);`, ALL)],
  ["and they are counted there", `const rows: any[] = []; const one = async (x: string) => { const row = { x, h: "" }; rows.push(row); const h = await hash(x); return h + row.x; }; const n = async () => { await null; return rows.length; }; return await Promise.all([one("a"), n()]);`],
  ["and each call changes its own", `const rows: any[] = []; await Promise.all(["a", "b"].map(async (x) => { const row = { x, h: "" }; rows.push(row); row.h = await hash(x); row.x += "!"; })); return rows;`],
  ["by a helper, and it is not changed there", TWO(LOAN("add(loan);"), `add({ at: "z" });`, `${ALL} const add = (r: any) => { all.push(r); };`)],
];
const SELF_ITERABLE = (more: string): string => `const ids: Iterable<any> = { [Symbol.iterator]() { ${more} return [1][Symbol.iterator](); } };`;
const LOANS = (more: string, type = ""): string => `class Loans extends Map<string, number> { get(k: string) { ${more} return super.get(k); } } const loans${type} = new Loans([["a", 1]]);`;
const NO_CALL: readonly Row[] = [
  ...KICK("a static block", `const kick = () => { class Own { static { void mark(shelf); } } return typeof Own; };`),
  ...KICK("the iterator of the app, by a loop", `${SELF_ITERABLE("void mark(shelf);")} const kick = () => { let n = 0; for (const id of ids) n += id; return n; };`),
  ...KICK("the iterator of the app, by a loop that makes functions", `${SELF_ITERABLE("void mark(shelf);")} const kick = () => { const names: Array<() => number> = []; for (const id of ids) names.push(() => id); return names.length; };`),
  ...KICK("the iterator of the app, by a spread", `${SELF_ITERABLE("void mark(shelf);")} const kick = () => [...ids].length;`),
  ...KICK("the iterator of the app, by `Array.from`", `${SELF_ITERABLE("void mark(shelf);")} const kick = () => Array.from(ids, (x) => x + 1).length;`),
  ...KICK("the iterator of the app, by `new Set`", `${SELF_ITERABLE("void mark(shelf);")} const kick = () => new Set(ids).size;`),
  ...KICK("the iterator of a class", `class Ids { *[Symbol.iterator]() { void mark(shelf); yield 1; } } const ids = new Ids(); const kick = () => { let n = 0; for (const i of ids) n += i; return n; };`),
  ...KICK("a method of a class of the app that is a `Map`", `${LOANS("void mark(shelf);", ": Map<string, number>")} const kick = () => loans.get("a");`),
  ...KICK("a method of a class of the app that is a `Set`", `class Names extends Set<string> { add(k: string) { void mark(shelf); return super.add(k); } } const names: Set<string> = new Names(); const kick = () => names.add("a").size;`),
  ["on `globalThis`", `(globalThis as any).shelf_I = { at: "a" }; const go = async () => { ${TURNS} (globalThis as any).shelf_I.at = "b"; }; void go(); const key = await hash("t"); return key + (globalThis as any).shelf_I.at;`],
  ["on `globalThis`, by two types", `(globalThis as any).shelf_I = { at: "a" }; const go = async () => { ${TURNS} (globalThis as any)["shelf_I"].at = "b"; }; void go(); const key = await hash("t"); return key + (globalThis as { shelf_I?: any }).shelf_I.at;`],
];
/** Which the module has, or that are found by the body of what is called. */
const BUS = `const bus_I = (() => { const on = new Map<string, Array<() => void>>(); return { on(k: string, f: () => void) { on.set(k, [...(on.get(k) ?? []), f]); }, emit(k: string) { for (const f of on.get(k) ?? []) f(); } }; })();`;
const FOUND_BY_BODY: readonly Row[] = [
  ["started by the helper that calls the one with the hash", `const at = { n: 0 }; const tag = async () => { const h = await hash("t"); return h + at.n; }; const outer = async () => { later({}, () => { at.n = 1; }); return await tag(); }; return await outer();`],
  ["the same, in the module", `return await outer_I({ n: 0 });`, `const tag_I = async (at: { n: number }) => { const h = await hash("t"); return h + at.n; }; const outer_I = async (at: { n: number }) => { later({}, () => { at.n = 1; }); return await tag_I(at); };`],
  ...KICK("a bus of the module", `bus_I.on("lend", () => { void mark(shelf); }); const kick = () => { bus_I.emit("lend"); return 1; };`).map(([a, b]) => [a, b, BUS] as const),
  ...KICK("a static field", `const kick = () => { class Own { static done = mark(shelf); } return typeof Own; };`),
  ...KICK("a getter behind a `Proxy`", `const base = { get go() { void mark(shelf); return 1; } }; const px = new Proxy(base, {}); const kick = () => px.go;`),
  ...KICK("a member under a cast", `interface Options { done: () => void } interface Go { go: () => void } const o: unknown = { done: () => { void mark(shelf); } }; const by = new Map<string, Go>([["a", { go: (o as Options).done }], ["b", { go: () => {} }]]); const kick = () => { by.get("a")!.go(); return 1; };`),
  ...KICK("a record of a package of the workspace", `const kick = () => kickBy(shelf, "a");`),
  ...KICK("a tag of a package of the workspace", `const kick = () => kickTag(shelf);`),
  ...KICK("what a function made, that calls what that was given", `const maker = (set: (x: string) => void) => () => { void (async () => { ${TURNS} set("b"); })(); return 1; }; const kick = maker((x) => { shelf.at = x; });`),
  ["an object that is made of it", `const part = { at: "a" }; const loan = Object.create(part) as { at: string }; const go = async () => { ${TURNS} part.at = "b"; }; void go(); const key = await hash("t"); return key + loan.at;`],
];
const NO_CALL_NONE: readonly Row[] = [
  ...KICK("a static text", `const kick = () => { class Own { static label = "x"; static { void Own.label; } } return Own.label; };`),
];
const NO_CALL_FINE: readonly Row[] = [
  ...KICK("an iterator that starts nothing", `${SELF_ITERABLE("")} const kick = () => [...ids].length;`),
  ...KICK("a class with an iterator that starts nothing", `class Ids { *[Symbol.iterator]() { yield 1; } } const ids = new Ids(); const kick = () => { let n = 0; for (const i of ids) n += i; return n; };`),
  ...KICK("a class of the app that is a `Map`, whose method starts nothing", `${LOANS("", ": Map<string, number>")} const kick = () => loans.get("a");`),
  ...KICK("a `Map` of the language, beside a class of the app that is one", `${LOANS("void mark(shelf);")} loans.clear(); const plain = new Map([["a", 1]]); const kick = () => plain.get("a");`),
  ...KICK("a `Map` of the language that is made there, beside a class of the app that is one", `${LOANS("void mark(shelf);")} loans.clear(); const kick = () => new Map([["a", 1]]).get("a");`),
  ["what is only read on `globalThis`", `${SHELF} const key = await hash("t"); return key + shelf.at + typeof (globalThis as any).nothing;`],
];
const GO = `const go = ${LATE};`;
/** It is set before `kick`, which only raises it. */
const SET = (set: string): string => `const c = new AbortController(); ${GO} ${set} const kick = () => { c.abort(); return 1; };`;
const HANDLERS: readonly Row[] = [
  ...KICK("set where it is not raised", `const c = new AbortController(); c.signal.onabort = () => { void mark(shelf); }; const kick = () => { c.abort(); return 1; };`),
  ...KICK("by its name", STOPS("c.signal.onabort = go;", GO)),
  ...KICK("by its name, of an `any`", STOPS("(c.signal as any).onabort = go;", GO)),
  ...KICK("by its name, of an interface of the app", STOPS("const s: Stop_I = c.signal; s.onabort = go;", `interface Stop_I { onabort: (() => void) | null } ${GO}`)),
  ...KICK("by its name, in a pattern", STOPS("[c.signal.onabort] = [go];", GO)),
  ...KICK("by `Object.assign`", STOPS("Object.assign(c.signal, { onabort: go });", GO)),
  ...KICK("by `handleEvent`", STOPS(`c.signal.addEventListener("abort", { handleEvent: go });`, GO)),
  ...KICK("by a helper that is given it", `const c = new AbortController(); ${GO} const on = (f: () => void) => { c.signal.onabort = f; }; on(go); const kick = () => { c.abort(); return 1; };`),
  ...KICK("that a function makes, which a helper is given", `const c = new AbortController(); const on = (g: () => () => void) => { c.signal.onabort = g(); }; on(() => () => { void mark(shelf); }); const kick = () => { c.abort(); return 1; };`),
  ...KICK("by another name of the signal", SET("const { signal } = c; const s = signal; s.onabort = go;")),
  ...KICK("by a helper that is given the signal", SET(`const on = (s: AbortSignal) => { s.onabort = go; }; on(c.signal);`)),
  ...KICK("by a helper that is given it in its options", SET(`const on = (o: { signal?: AbortSignal }) => { if (o.signal) o.signal.onabort = go; }; on({ signal: c.signal });`)),
  ...KICK("by a helper that is given it in a list", SET(`const on = (all: AbortSignal[]) => { for (const s of all) s.onabort = go; }; on([c.signal]);`)),
  ...KICK("by a callback that is given each of a list", SET(`[c.signal].forEach((s) => { s.onabort = go; });`)),
  ...KICK("by a helper that is given both", SET(`const listen = (s: AbortSignal, f: () => void) => { s.onabort = f; }; listen(c.signal, go); listen(new AbortController().signal, quiet(() => {}));`)),
  ...KICK("by a helper that gives both to another", SET(`const listen = (s: AbortSignal, f: () => void) => { s.onabort = f; }; const onStop = (f: () => void, s: AbortSignal) => { listen(s, f); }; onStop(go, c.signal);`)),
  ...KICK("in a class that has two", `${GO} class Own { a = new AbortController(); b = new AbortController(); constructor() { this.b.signal.onabort = go; } stop() { this.b.abort(); return 1; } } const own = new Own(); const kick = () => own.stop();`),
  ...KICK("in a class that has two, of which one is the other", `${GO} class Own { a = new AbortController(); b = new AbortController(); constructor() { this.a = this.b; this.b.signal.onabort = go; } stop() { this.a.abort(); return 1; } } const own = new Own(); const kick = () => own.stop();`),
  ...KICK("that is async", SET("c.signal.onabort = async () => { await mark(shelf); };")),
  ...KICK("by the function that makes it", `${GO} const make = () => { const own = new AbortController(); own.signal.onabort = go; return own; }; const c = make(); const kick = () => { c.abort(); return 1; };`),
  ...KICK("in a class that has it", `${GO} class Own { c = new AbortController(); constructor() { this.c.signal.onabort = go; } stop() { this.c.abort(); return 1; } } const own = new Own(); const kick = () => own.stop();`),
  ...KICK("that is not found", SET("c.signal.onabort = quiet(go);")),
  ...KICK("by `dispatchEvent`", `const c = new EventTarget(); ${GO} c.addEventListener("fine", go); const kick = () => { c.dispatchEvent(new Event("fine")); return 1; };`),
];
const HANDLERS_NONE: readonly Row[] = [
  ...KICK("of another controller", `const c = new AbortController(); const other = new AbortController(); ${GO} other.signal.onabort = go; const kick = () => { c.abort(); return 1; };`),
  ...KICK("of another controller, by a helper that is given both", SET(`const other = new AbortController(); const listen = (s: AbortSignal, f: () => void) => { s.onabort = f; }; listen(c.signal, () => {}); listen(other.signal, go);`)),
  ...KICK("of another controller, by a helper that gives both to another", SET(`const other = new AbortController(); const listen = (s: AbortSignal, f: () => void) => { s.onabort = f; }; const onStop = (f: () => void, s: AbortSignal) => { listen(s, f); }; onStop(() => {}, c.signal); onStop(go, other.signal);`)),
  ...KICK("of another controller of the class", `${GO} class Own { a = new AbortController(); b = new AbortController(); constructor() { this.a.signal.onabort = go; } stop() { this.b.abort(); return 1; } } const own = new Own(); const kick = () => own.stop();`),
  ...KICK("of another event", `const c = new AbortController(); ${GO} const own = { onfine: go }; const kick = () => { c.abort(); return typeof own; };`),
  ["that rejects a Promise", `${SHELF} const c = new AbortController(); const over = new Promise<void>((_, reject) => { c.signal.addEventListener("abort", reject); c.signal.addEventListener("abort", () => { reject(new Error("over")); }); }); over.catch(() => {}); const stop = () => { c.abort(); return 1; }; stop(); ${READ}`],
  ["that settles the Promise around the hash", `${SHELF} const c = new AbortController(); return await new Promise<string>((resolve) => { c.signal.onabort = () => { resolve("over"); }; const stop = () => { c.abort(); return 1; }; void (async () => { const key = await hash("t"); resolve(key + shelf.at); stop(); })(); });`],
  ["that settles the Promise around the hash, before it", `${SHELF} const c = new AbortController(); return await new Promise<string>((resolve) => { c.signal.onabort = () => { resolve("over"); }; const stop = () => { c.abort(); return 1; }; stop(); void (async () => { const key = await hash("t"); resolve(key + shelf.at); })(); });`],
  ...KICK("that starts nothing", STOPS("c.signal.onabort = go;", "const go = () => { shelf.at.trim(); };")),
];
/** An action that waits for a `fetch` with a timeout, and then for the hash: what other signals of the app have is nothing to it. */
const POST = `async function post_I(url: string) { const c = new AbortController(); const t = setTimeout(() => c.abort(), 5000); try { return String((await fetch(url, { signal: c.signal })).ok); } catch { return "failed"; } finally { clearTimeout(t); } }`;
const ABORTS: ReadonlyArray<readonly [what: string, top: string]> = [
  ["one that is bound", `export function link_I(s: AbortSignal) { const c = new AbortController(); s.addEventListener("abort", c.abort.bind(c)); return c.signal; }`],
  ["a method that is bound", `export class Stream_I { off = false; constructor(s: AbortSignal) { s.addEventListener("abort", this.stop.bind(this)); } stop() { this.off = true; } }`],
  ["a field of a class", `export class Task_I { off = false; onAbort = () => { this.off = true; }; watch(s: AbortSignal) { s.addEventListener("abort", this.onAbort); } }`],
  ["what the options have", `export function run_I(o: { signal?: AbortSignal; onStop?: () => void }) { o.signal?.addEventListener("abort", () => o.onStop?.()); }`],
  ["what the options have, itself", `export function watch_I(o: { signal: AbortSignal; onAbort?: () => void }) { if (o.onAbort) o.signal.addEventListener("abort", o.onAbort); }`],
  ["what who calls a helper gives", `export function aborted_I(s: AbortSignal, f: () => void) { s.addEventListener("abort", f, { once: true }); }`],
  ["what a package made", `export const on_I = (s: AbortSignal) => { s.addEventListener("abort", quiet(() => {})); };`],
  ["what a package made, by `onabort`", `export const set_I = (s: AbortSignal) => { s.onabort = quiet(() => {}); };`],
  ["one of several signals", `export function any_I(all: AbortSignal[]) { const c = new AbortController(); for (const s of all) { if (s.aborted) { c.abort(); break; } s.addEventListener("abort", c.abort.bind(c), { once: true }); } return c.signal; }`],
];
const TIMEOUTS: readonly Row[] = ABORTS.flatMap(([what, top]): Row[] => [
  [`of another signal, beside a timeout that was waited for: ${what}`, `const p = { id: "t", name: "n" }; const ok = await post_I("https://x.example"); const key = await hash(p.id); return [ok, key, p.name];`, `${POST} ${top}`],
  [`of another signal, beside a timeout: ${what}`, `const p = { id: "t", name: "n" }; const c = new AbortController(); const t = setTimeout(() => c.abort(), 1000); const key = await hash(p.id); clearTimeout(t); return key + p.name;`, top],
]);
const STOP_LATER = `const p = { id: "t", name: "n" }; const c = new AbortController(); const t = setTimeout(() => c.abort(), 1000);`;
const LISTENS: readonly Row[] = [
  ["a listener that clears the timer", `${STOP_LATER} c.signal.addEventListener("abort", () => { clearTimeout(t); }); const key = await hash(p.id); clearTimeout(t); return key + p.name;`],
  ["one by a helper that two use, and takes it away again", `${STOP_LATER} const off = listen_I(c.signal, () => { clearTimeout(t); }); const key = await hash(p.id); off(); clearTimeout(t); return key + p.name;`, `function listen_I(s: AbortSignal, f: () => void) { s.addEventListener("abort", f, { once: true }); return () => s.removeEventListener("abort", f); } export const other_I = (s: AbortSignal, o: { stop?: () => void }) => listen_I(s, () => o.stop?.());`],
];
const CLIENTS: readonly Row[] = [
  ["a client that is made of an object, which is read later", `const cfg = { url: "u", prefix: "p" }; const client = clientOf(cfg); const key = await hash(cfg.url); return await client.get(cfg.prefix + key);`],
  ["a client that is closed before the hash", `const cfg = { url: "u", prefix: "p" }; const client = clientOf(cfg); await client.get("a"); await client.quit(); const key = await hash(cfg.url); return key + cfg.prefix;`],
  ["a client that a class makes", `const cfg = { url: "u", prefix: "p" }; const client = new Client(cfg); const key = await hash(cfg.url); return await client.get(cfg.prefix + key);`],
  ["what reads a file, of which the bytes are read later", `const bytes = new Uint8Array([1, 2]); const image = imageOf(bytes); const key = await hash(String(bytes[0])); return [key, bytes.length, (await image.metadata()).width];`],
  ["a job that is waited for", `${SHELF} const job = startJob(shelf); await job.wait(); ${READ}`],
  ["a parser that is given a function in a member, and is done with it", `const texts: string[] = []; const p = parser(); p.ontext = (t) => { texts.push(t); }; p.write("a b"); const key = await hash(texts.join()); return [key, texts];`],
  ["a list of a package that is given a function which counts", `let seen = 0; hooks.push(() => { seen++; }); const key = await hash("t"); return key + seen;`],
];
const OWN = (rest = ""): string => `class Own { constructor(readonly go: () => void${rest}) {} } const go = ${LATE};`;
const INJECTED: readonly Row[] = [
  ...KICK("in a map, by a parameter that is a member", `${OWN()} const desks = new Map<string, { go: () => void }>([["a", new Own(go)], ["b", { go: () => {} }]]); const kick = () => { desks.get("a")!.go(); return 1; };`),
  ...KICK("in a map that is set, by a parameter that is a member", `${OWN(", readonly n = 1")} const desks = new Map<string, { go: () => void }>(); desks.set("a", new Own(go)); desks.set("b", { go: () => {} }); const kick = () => { desks.get("a")!.go(); return 1; };`),
  ...KICK("by what it has for want of another", `const go = ${LATE}; class Own { constructor(readonly go2: () => void = go) {} } const desks = new Map<string, { go2: () => void }>([["a", new Own()], ["b", { go2: () => {} }]]); const kick = () => { desks.get("a")!.go2(); return 1; };`),
  ...KICK("out of what a function is given, with nothing else of that name", `const go = ${LATE}; class Own { constructor(readonly go3: () => void) {} } const own = (o: { f?: () => void }) => new Own(o.f ?? (() => {})); const desks = new Map<string, { go3: () => void }>([["a", own({ f: go })]]); const kick = () => { desks.get("a")!.go3(); return 1; };`),
  ...KICK("where another of the class has one that is not found", `${OWN()} const desks = new Map<string, { go: () => void }>([["a", new Own(go)], ["b", new Own(quiet(() => {}))]]); const kick = () => { desks.get("a")!.go(); return 1; };`),
];
/** An object with a member of that name, whose own function changes nothing, beside a class that is given one for its parameter. */
const CLOCK = "interface Clock_I { now(): number }";
const LIMITER = (more = "") => `export class Limiter_I { constructor(private readonly now: () => number${more}) {} ok(since: number) { return this.now() > since; } }`;
const BY_CLOCK = `const p = { id: "t", name: "n" }; const clocks = new Map<string, Clock_I>([["a", { now: () => 5 }], ["b", { now: () => 6 }]]); const pick = (x: { id: string }) => clocks.get("a")!.now() + x.id.length; const at = pick(p); const key = await hash(p.id); return [key, p.name, at];`;
const CLOCKS: readonly Row[] = [
  ["a clock that a service is given, beside a class that has `Date.now` for want of another", `const p = { id: "t", name: "n" }; const at = new Service_I({ now: () => 5 }).at(p); const key = await hash(p.id); return [key, p.name, at];`, `${CLOCK} class Service_I { constructor(private readonly clock: Clock_I) {} at(x: { id: string }) { return this.clock.now() + x.id.length; } } ${LIMITER(" = Date.now")}`],
  ["clocks, beside a class that is given `Date.now`", BY_CLOCK, `${CLOCK} ${LIMITER()} export const lim_I = () => new Limiter_I(Date.now).ok(1);`],
  ["clocks, beside a class that is given another's", BY_CLOCK, `${CLOCK} ${LIMITER()} export const lim_I = (c: Clock_I) => new Limiter_I(c.now).ok(1);`],
  ["clocks, beside one that is a class", BY_CLOCK, `${CLOCK} export class Fake_I { constructor(readonly now: () => number = () => 0) {} }`],
  ["clocks, beside a class that is given what a package made", BY_CLOCK, `${CLOCK} export class Fake_I { constructor(readonly now: () => number) {} } export const fake_I = () => new Fake_I(quiet(() => 1) as () => number);`],
  ["clocks, beside a class that a table has", BY_CLOCK, `${CLOCK} export class Fake_I { constructor(readonly now: () => number) {} } export const TABLE_I = { fake: Fake_I };`],
  ["loggers, beside a class that has `console.log` for want of another", `const p = { id: "t", name: "n" }; const logs = new Map<string, Log_I>([["a", { info: (_, x) => { void x; } }], ["b", { info: () => {} }]]); logs.get("a")!.info("x", p); const key = await hash(p.id); return key + p.name;`, `interface Log_I { info(m: string, x?: object): void } export class Audit_I { constructor(private readonly info: (m: string) => void = console.log) {} at(m: string) { this.info(m); } }`],
];
const INJECTED_NONE: readonly Row[] = [
  ...CLOCKS,
  ...KICK("one that starts nothing", `class Own { constructor(readonly go: () => void) {} } const desks = new Map<string, { go: () => void }>([["a", new Own(() => {})], ["b", { go: () => {} }]]); const kick = () => { desks.get("a")!.go(); return 1; };`),
  ["one of a class that is not called there", `${SHELF} class Mailer { constructor(private readonly post: (m: unknown) => Promise<unknown>) {} async send(m: unknown) { await this.post(m); } } const mailer = new Mailer(async (m) => m); const key = await hash("t"); return key + shelf.at + typeof mailer;`],
  ["one of a class, beside a package's of that name", `const cfg = { url: "u", prefix: "p" }; const client = clientOf(cfg); const key = await hash(cfg.url); return await client.get(cfg.prefix + key);`, `export class Loader_I { constructor(readonly get: (id: string) => Promise<string>) {} }`],
];
const PRE = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].slice(0, 2).join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;

const all = (what: string, on: readonly Row[], none: readonly Row[]) => [...on.map((r) => [`${what}: ${r[0]}`, r, true] as const), ...none.map((r) => [`${what}, no item: ${r[0]}`, r, false] as const)];
describe.each([
  ["awaited", [...all("a call whose arguments wait", AWAITED, AWAITED_NONE), ...all("an object by another name", NAMED, NAMED_NONE)]],
  ["made", [...all("a callback that gives a value", CALLBACKS, CALLBACKS_NONE), ...all("a file outside of the app", OUTSIDE, OUTSIDE_NONE), ...all("what is made", MADE, MADE_NONE)]],
  ["members", all("a member that came by another object", MEMBERS, MEMBERS_NONE)],
  ["stamped", all("a function that makes others", STAMPED, STAMPED_NONE)],
  ["looked up", all("a cache of any type", LOOKUPS, LOOKUPS_NONE)],
  ["written", all("a function that another gave", WRITES, WRITES_NONE)],
  ["named", all("another name, a member, a function of the language", NAMES_OF, NAMES_OF_NONE)],
  ["unnamed", [...all("what no call names", UNNAMED, UNNAMED_NONE), ...all("a function that is handed over", HANDED, HANDED_NONE)]],
  ["made there", all("a function that makes another", MADE_THERE, MADE_THERE_NONE)],
  ["got", [...all("what a call gives of an object", GOT, GOT_NONE), ...all("a member that may be a function", OPTIONAL, OPTIONAL_NONE)]],
  ["defined", all("a getter by `defineProperty`", DEFINES, DEFINES_NONE)],
  ["loose", all("a function that may be called", LOOSE, LOOSE_NONE)],
  ["plain", all("an object that has it", PLAIN, PLAIN_NONE)],
  ["found", all("a member whose function is not found", FOUND, FOUND_NONE)],
  ["seen", all("where it comes from", SEEN, [])],
  ["not known", all("an object that comes from anywhere", NOT_KNOWN, [])],
  ["kept beside", all("an object that another call gets to", KEPT_BESIDE, KEPT_BESIDE_NONE)],
  ["no call", all("what runs, or is had, with no call that names it", NO_CALL, NO_CALL_NONE)],
  ["by its body", all("what is found by the code of what runs", FOUND_BY_BODY, [])],
  ["no call, fine", all("what runs with no call that names it", [], NO_CALL_FINE)],
  ["handlers", all("what the app has for an event", HANDLERS, [...HANDLERS_NONE, ...TIMEOUTS, ...LISTENS])],
  ["clients", all("what a package made", [], CLIENTS)],
  ["given to `new`", all("a function that a class is given", INJECTED, INJECTED_NONE)],
  ["left running", all("a call that is waited for, or gives no Promise", LEAVES, LEAVES_NONE)],
] as const)("what goes on beside a hash (%s)", (which, cases) => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const using = `import { Bell, Client, clientOf, Count, hooks, imageOf, later, laterWith, parser, quiet, startJob, line, loaded, retried, ring, type Desk } from "bells"; import { kickBy, kickTag } from "../lib/kinds"; import { kick, sizeOf, wait } from "../lib/print"; import { shelfLines, summary } from "../lib/line"; import { beginAt, cardsOf, mine, titleOf } from "../lib/cards"; ${HEAD}`;
    a = await app(`races-left-${which.replace(/\W+/g, "-")}`, `${using}const encoder = new TextEncoder();\n${cases.map(([, [, body, top = ""]], i) => `${PRE(i)}${top}\nexport const ask${i} = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { ${body} } });\n`.replace(/\bhash\(/g, `hash${i}(`).replaceAll("_I", `${i}`)).join("")}`, FILES);
    out = await compare(a, cases.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  // (`Uses` asks the index for every use of a name.)
  it("the index of uses has each use of a name that TypeScript finds", () => {
    const { missed, checked } = missedNames(join(a.dir, "convex"));
    expect(missed).toEqual([]);
    expect(checked).toBeGreaterThan(cases.length);
  }, 60_000);
  it.each(cases.map(([what, , isItem], i) => [what, i, isItem] as const))("%s", (_, i, isItem) => {
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    const items = a.r.findings.filter((f) => f.severity === "manual" && f.message.includes(`mutation add${i} `)).map((f) => f.message);
    expect(items).toEqual(isItem ? [expect.stringMatching(/is awaited \(b\.ts:\d+\) before .* is (read|changed), which /)] : []);
  });
});

/** With Convex's own types. */
const typed = (files: Record<string, string>) => {
  mkdirSync(TMP, { recursive: true });
  const dir = mkdtempSync(join(TMP, "races-left-typed-"));
  convexGenerated(dir);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, "convex", f), text);
  try {
    return migrateConvex({ src: join(dir, "convex"), dryRun: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
/** A `ctx` whose `db` is guarded, and an object that comes from a module. Each in an app of its own, as one write that is not found is one for all of it. */
const GUARD = ({ insert = "await db.query(\"log\").first(); shelf.at = \"c\"; return await (db.insert as any)(table, { ...value, by });", pre = "", get = "" } = {}): string => `
const memo = new WeakMap<object, Map<string, number>>();
const memoOf = (ctx: MutationCtx) => { const hit = memo.get(ctx.db); if (hit) return hit; const made = new Map<string, number>(); memo.set(ctx.db, made); return made; };
function guarded<C extends MutationCtx>(ctx: C, by: string, shelf: { at: string }): C {
  const db = ctx.db; ${pre}
  const insert = (async (table: string, value: object) => { ${insert} }) as MutationCtx["db"]["insert"];
  const wrapped = new Proxy(db, { get(target, k, r) { ${get} if (k === "insert") return insert; const value = Reflect.get(target, k, r); return typeof value === "function" ? value.bind(target) : value; } });
  return { ...ctx, db: wrapped };
}
async function note(ctx: MutationCtx, by: string) { memoOf(ctx).set(by, 1); await ctx.db.insert("log", { by }); }`;
const USE_GUARD = `const own = guarded(ctx, "ana", shelf); await note(own, "bo");`;
const LATER_B = `void (async () => { await null; shelf.at = "b"; })();`;
const OWN_MODULE = (write: string): string => `export const base: { n: number } = { n: 1 }; const then = function (this: any, r: (n: number) => void) { this.f?.(); r(1); }; ${write}`;
const USE_BASE = `const kick = () => ({ ...base, f: () => { ${LATER_B} } }) as unknown as { n: number }; kick();`;
/** A `Proxy` that gives a method of what it is over, which may be that `Proxy` again. */
const OF_DESK = (trap: string, more = "", put = `void (async () => { await null; s.at = "b"; })(); return 1;`): string => `class Desk { n = 0; add(s: any): number { ${put} } put(s: any): number { ${put} } }
const guard = (desk: Desk): Desk => new Proxy(desk, { get(t: any, k, r) { ${trap} return Reflect.get(t, k, r); } }); ${more}`;
const USE_DESK = "const g = guard(new Desk()); g.put(shelf);";
const OF_CTX = (trap: string): string => `const own = new Proxy(ctx, { get(t: any, k, r) { ${trap} return Reflect.get(t, k, r); } }); const again = own as MutationCtx; void again; void own.runMutation(null as any, {});`;
const LATER_S = `void (async () => { await null; s.at = "b"; })();`;
it.each([
  ["a method of what a `Proxy` is over", OF_DESK(`if (k === "put") return desk.put;`), USE_DESK, true],
  ["a method of what a `Proxy` is over, which starts nothing", OF_DESK(`if (k === "put") return desk.put;`, "", "return this.n + (s ? 1 : 0);"), USE_DESK, false],
  ["a method of what a `Proxy` is over, by the trap", OF_DESK(`if (k === "put") return (t as Desk).put;`), USE_DESK, true],
  ["a method of another `Proxy` of the same", OF_DESK(`if (k === "put") return g2.put;`, "const g2: Desk = guard(new Desk());"), USE_DESK, true],
  ["two methods of what a `Proxy` is over, crossed", OF_DESK(`if (k === "put") return desk.add; if (k === "add") return desk.put;`), USE_DESK, true],
  ["a function of a `ctx` that is the same `Proxy`", "", OF_CTX(`if (k === "runMutation") return again.runMutation;`), true],
  ["two functions of a `ctx`, crossed", "", OF_CTX(`if (k === "runMutation") return again.runQuery; if (k === "runQuery") return again.runMutation;`), true],
  ["a guarded `ctx`, which starts nothing", GUARD(), USE_GUARD, true],
  ["a guarded `ctx`, whose method leaves something behind", GUARD({ insert: `${LATER_B} return await (db.insert as any)(table, { ...value, by });` }), USE_GUARD.replace("await note", "void note"), true],
  ["a guarded `ctx`, whose method is called and not waited for", GUARD(), `const own = guarded(ctx, "ana", shelf); void own.db.insert("log", { by: "bo" });`, true],
  ["a `ctx` with a `runMutation` of the app", "", `const own = { ...ctx, runMutation: async () => { await null; shelf.at = "b"; return null; } } as unknown as MutationCtx; void own.runMutation(null as any, {});`, true],
  ["a `runMutation` of the app, taken out of a `ctx`", "", `const own = { ...ctx, runMutation: async () => { await null; shelf.at = "b"; return null; } } as unknown as MutationCtx; const { runMutation } = own; void runMutation(null as any, {});`, true],
  ["a `ctx` whose query is the app's", "", `const own = { ...ctx, db: { ...ctx.db, query: (n: string) => ({ first: async () => { await null; shelf.at = "b"; return n; } }) } } as unknown as MutationCtx; void own.db.query("log").first();`, true],
  ["an object of a class as a `ctx`", "", `class Own { runMutation = async () => { await null; shelf.at = "b"; return null; }; } const own = new Own() as unknown as MutationCtx; void own.runMutation(null as any, {});`, true],
  ["an object of a class as a `ctx`, with a method", "", `class Own { async runMutation() { await null; shelf.at = "b"; return null; } } const own = new Own() as unknown as MutationCtx; void own.runMutation(null as any, {});`, true],
  ["an object of a class as a `ctx`, with a function that it is given", "", `class Own { runMutation: any; constructor(f: any) { this.runMutation = f; } } const go = async () => { await null; shelf.at = "b"; return null; }; const own = new Own(go) as unknown as MutationCtx; void own.runMutation(null as any, {});`, true],
  ["an object that copies no other as a `ctx`", "", `const ctxOf = (go: any) => ({ runMutation: go, runQuery: go }) as unknown as MutationCtx; const own = ctxOf(async () => { await null; shelf.at = "b"; return null; }); void own.runMutation(null as any, {});`, true],
  ["an object of a class as a `ctx`, which starts nothing", "", `class Own { n = 0; async runMutation() { return this.n; } } const own = new Own() as unknown as MutationCtx; void own.runMutation(null as any, {});`, false],
  ["a class that is not had as a `ctx`", "", `class Own { async runMutation() { await null; shelf.at = "b"; return null; } } void Own; void ctx.runMutation(null as any, {});`, false],
  ["an object that is cast to something else", "", `const deskOf = (go: any) => ({ runMutation: go }) as { runMutation(): void }; void deskOf; void ctx.runMutation(null as any, {});`, false],
  ["a `ctx` with another member of the app", "", `const own = { ...ctx, later: async () => { await null; shelf.at = "b"; } }; void own; void ctx.db.query("log").first();`, false],
  ["a guarded `ctx`, of which a read starts something", GUARD({ get: LATER_B }), USE_GUARD, true],
  ["a guarded `ctx`, whose `db` the app writes to", GUARD({ pre: `(db as any).query = () => { ${LATER_B} return { first: () => null }; };` }), USE_GUARD, true],
  ["a guarded `ctx`, whose `db` the app writes to by the `ctx`", GUARD({ pre: `(ctx.db as any).query = () => { ${LATER_B} return { first: () => null }; };` }), USE_GUARD, true],
  ["a function out of a list, for each of another", `const OPS: Array<(s: { at: string }) => void> = [(s) => { ${LATER_S} }];`, "[shelf].map(OPS[0]!);", true],
  ["an object that nothing writes to", OWN_MODULE("void then;"), `const kick = () => ({ ...base, later: async () => { ${LATER_B} } }).later; kick();`, true],
  ["an object that its module's own name writes to", OWN_MODULE("(me as any).base.then = then;"), USE_BASE, true],
  ["an object that its module's own name writes to, by a key", OWN_MODULE(`for (const k of ["base"]) (me as any)[k].then = then;`), USE_BASE, true],
  ["an object that all of its module's are gone over with", OWN_MODULE("export const fill = () => { for (const o of Object.values(me)) (o as any).then = then; };"), `fill(); ${USE_BASE}`, true],
] as const)("where it comes from, in an app of its own: %s", (_, top, use, isItem) => {
  const { findings } = typed({
    "schema.ts": `import { defineSchema, defineTable } from "convex/server"; import { v } from "convex/values"; export default defineSchema({ log: defineTable({ by: v.string() }) });\n`,
    "a.ts": `import { mutation, type MutationCtx } from "./_generated/server"; ${top.includes("me as any") || top.includes("(me)") ? `import * as me from "./a";` : ""}
const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
${top}
export const ask = mutation({ args: {}, handler: async (ctx) => { const shelf = { at: "a" }; ${use} const key = await hash("t"); const { at } = shelf; await fetch("https://books.example"); return key + at; } });\n`,
  });
  expect(findings.filter((f) => f.message.startsWith("mutation add ")).map((f) => f.message)).toEqual(isItem ? [expect.stringMatching(/is awaited \(a\.ts:\d+\) before .* is read, which /)] : []);
});

/** What is found to change it changes it; what is not found may. */
it.each([
  ["a function that is found", `mark(s);`, /`mark\(s\)` \(a\.ts:\d+\), beside it, changes: /],
  ["one out of a map", `F.get("a")!(s);`, /`F\.get\("a"\)!\(s\)` \(a\.ts:\d+\), beside it, may change \(not all that runs there is found\): /],
  ["one of a package, that gives anything", `parse(s);`, /`parse\(s\)` \(a\.ts:\d+\), beside it, may change \(not all that runs there is found\): /],
])("the item says what is known: %s", (_, call, says) => {
  const { findings } = migrateFiles({
    "../node_modules/bells/package.json": FILES["../node_modules/bells/package.json"],
    "../node_modules/bells/index.d.ts": "export declare function parse(raw: object): any;\n",
    "a.ts": `import { parse } from "bells"; import { action, mutation } from "./_generated/server";
const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
const mark = async (x: { at: string }) => { await null; x.at = "b"; };
export const ask = action({ args: {}, handler: async () => { const F = new Map<string, (x: { at: string }) => string>([["a", (x) => x.at]]); const s = { at: "a" }; ${call} const key = await hash("t"); return [key, s.at, F.size, typeof parse]; } });`,
  });
  expect(findings.filter((f) => f.message.startsWith("mutation add ")).map((f) => f.message)).toEqual([expect.stringMatching(says)]);
});
