// The codemod's cost on a large app (#238 item 6): what it does grows with the app, not with its square. A walk of the
// whole project for each exported variable took a 1,000-file app from one minute to four. Counted in work, not in time:
// the nodes visited, the names resolved and the types asked for, on an app and on one four times as large.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts, { type default as tsTypes } from "typescript";
import { describe, expect, it, vi } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";
import { analysisOf } from "./references-check.ts";

const count = vi.hoisted(() => ({ nodes: 0, names: 0, types: 0, looks: 0, members: 0, most: Infinity }));
// What the codemod asks of TypeScript, counted (what TypeScript does by itself is not).
vi.mock("typescript", async (original) => {
  const { default: ts } = await original<{ default: typeof tsTypes }>();
  const forEachChild: typeof ts.forEachChild = (node, one, many) => {
    if (++count.nodes > count.most) throw new Error(`more than ${count.most} nodes visited`);
    return ts.forEachChild(node, one, many);
  };
  // (What is walked again and again of what is known already asks nothing else.)
  const isIdentifier: typeof ts.isIdentifier = (node): node is tsTypes.Identifier => {
    if (++count.looks > 5 * count.most) throw new Error(`a node asked more than ${5 * count.most} times whether it is a name`);
    return ts.isIdentifier(node);
  };
  const createProgram = (...args: unknown[]) => {
    const program = (ts.createProgram as (...a: unknown[]) => tsTypes.Program)(...args);
    const checker = program.getTypeChecker();
    const at = checker.getSymbolAtLocation.bind(checker);
    checker.getSymbolAtLocation = (node) => {
      count.names++;
      return at(node);
    };
    const typeAt = checker.getTypeAtLocation.bind(checker);
    checker.getTypeAtLocation = (node) => {
      count.types++;
      return typeAt(node);
    };
    const memberAt = checker.getTypeOfSymbol.bind(checker);
    checker.getTypeOfSymbol = (symbol) => {
      count.members++;
      return memberAt(symbol);
    };
    return program;
  };
  return { default: { ...ts, forEachChild, isIdentifier, createProgram } };
});

/** Helpers that every module gives its constants to, and gets them back from. */
const HELPERS = `export const same = <T>(x: T): T => x;
export function orElse<T>(x: T, other?: T): T {
  const given = other ?? x;
  return given;
}
`;
/** One module of the app: exported constants, a load, a cache of them, writes, handlers, and calls into the module before it. */
const file = (i: number) => {
  const prev = i ? `import { LIMIT as PREV, load as loadPrev, save as savePrev } from "./m${i - 1}";\n` : "";
  return `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { orElse, same } from "./helpers";
${prev}export const LIMIT = ${i};
export const NAMES = ["a", "b"];
export const LABELS: Record<string, string> = { a: "A" };
export function labels(on: boolean) {
  const own = orElse(LABELS, on ? same(LABELS) : undefined);
  return [own.a, same(orElse(NAMES)).length, same(NAMES)[0]];
}
type Id<T extends string> = string & { __tableName: T };
type Row = { _id: Id<"t${i}">; _creationTime: number; name: string };
export async function load(ctx: QueryCtx, id: Id<"t${i}">): Promise<Row | null> {
  return await ctx.db.get(id);
}
async function loadAll(ctx: QueryCtx, ids: Id<"t${i}">[]) {
  const cache = new Map<string, Promise<Row | null>>();
  const one = (id: Id<"t${i}">) => {
    if (!cache.has(id)) cache.set(id, load(ctx, id));
    return cache.get(id)!;
  };
  return await Promise.all(ids.map(one));
}
export async function save(ctx: MutationCtx, id: Id<"t${i}">, name: string) {
  const held = load(ctx, id);
  const row = await held;
  if (!row || NAMES.length > LIMIT${i ? " + PREV" : ""}) return;
  await ctx.db.patch(id, { name: LABELS[name] ?? name });${i ? "\n  await savePrev(ctx, name as never, name);" : ""}
}
export const list = query({ handler: async (ctx, { ids }: { ids: Id<"t${i}">[] }) => await loadAll(ctx, ids) });
export const rename = mutation({ handler: async (ctx: MutationCtx, { id }: { id: Id<"t${i}"> }) => {${i ? "\n  await loadPrev(ctx, id as never);" : ""}
  await save(ctx, id, "b");
} });
`;
};

const SERVER = `type Reader = { get(id: string): Promise<unknown> };
type Runs = { runQuery(ref: unknown, args: object): Promise<any> };
export type QueryCtx = Runs & { db: Reader };
export type MutationCtx = Runs & { db: Reader & { insert(table: string, doc: object): Promise<string> } };
export declare const mutation: (def: { args?: object; handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
`;
const ITEMS = `import { mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; _creationTime: number; name: string };
async function sure(ctx: QueryCtx, id: Id): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Error("no item"); return d as Item; }
`;
/** `n` helpers, each of which calls the next one. */
const inTurn = (n: number) => Array.from({ length: n }, (_, i) => `async function h${i}(ctx: MutationCtx, id: Id): Promise<number> { const d = await sure(ctx, id); return d.name.length${i + 1 < n ? ` + (await h${i + 1}(ctx, id))` : ""}; }\n`).join("");
const handlers = (n: number, builder: string, body: (i: number) => string) => Array.from({ length: n }, (_, i) => `export const f${i} = ${builder}({ args: {}, handler: async (ctx: MutationCtx, { ids, id }: { ids: Id[]; id: Id }) => { ${body(i)} return await h0(ctx, id); } });\n`).join("");
/** `n` handlers that catch a load of a memo that they all use, and then write and run the same `n` helpers. */
const memos = (n: number) => `${ITEMS}const memos = new WeakMap<object, Map<string, Promise<unknown>>>();
function memoized<T>(ctx: QueryCtx, key: string, load: () => Promise<T>): Promise<T> {
  let memo = memos.get(ctx.db);
  if (!memo) { memo = new Map(); memos.set(ctx.db, memo); }
  const hit = memo.get(key);
  if (hit) return hit as Promise<T>;
  const started = load();
  memo.set(key, started);
  return started;
}
${Array.from({ length: n }, (_, i) => `const known${i} = (ctx: QueryCtx, id: Id) => memoized(ctx, \`item${i}:\${id}\`, async () => (await sure(ctx, id)).name);\n`).join("")}${inTurn(n)}${handlers(n, "mutation", (i) => `const out: string[] = []; for (const k of ids) { try { out.push(await known${i}(ctx, k)); } catch (e) { out.push((e as Error).message); } } await ctx.db.insert("logs", { name: out.join() });`)}`;
/** Twelve layers of `n` helpers that hash in the end, each of which calls three of the next one, one of them beside what it does; and `n` long actions that call the first layer. */
const hashes = (n: number) => `import { action, mutation } from "./_generated/server";
const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
const LABELS: Record<string, string> = { a: "A" };
const turn = () => Promise.resolve();
${Array.from({ length: 12 }, (_, l) => Array.from({ length: n }, (_, i) => `async function l${l}_${i}(book: { title: string }, out: string[]) {
  let left = 0;
  const mine: string[] = [];
  const next = async (k: number): Promise<string> => k + ${l < 11 ? `(await l${l + 1}_${i}(book, []))` : "(await hash(book.title))"};
  for (const c of await next(1)) { left++; mine.push(LABELS[c] ?? c); }
  const held = ${l < 11 ? `l${l + 1}_${(i + 1) % n}(book, [])` : "book.title"};
  await turn();
  mine.push(await held, ${l < 11 ? `await l${l + 1}_${(i + 2) % n}(book, mine)` : "book.title"});
  out.push(mine.join());
  return mine.join() + left;
}
`).join("")).join("")}${Array.from({ length: n }, (_, i) => `export const f${i} = action({ args: {}, handler: async (_ctx, { title }: { title: string }) => {
  const seen: string[] = [];
  let all = 0;
${Array.from({ length: 30 }, (_, k) => `  const s${k} = await l0_${(i + k) % n}({ title: title + ${k} }, seen);\n  all += s${k}.length;\n`).join("")}  const both = await Promise.all([l0_${i}({ title }, []), l0_${(i + 1) % n}({ title }, [])]);
  return [both, seen, all];
} });
`).join("")}`;
/** `n` handlers that catch a `Promise.all` whose trigger adds to a set on the ctx, and then run the same `n` helpers. */
const caught = (n: number) => `${ITEMS}import { customMutation, customCtx } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
type Run = { names: Set<string> };
const triggers = new Triggers<any, MutationCtx>();
triggers.register("logs", async (ctx, change: { newDoc: { name: string } | null }) => { const run = (ctx as { run?: Run }).run; if (run && change.newDoc) run.names.add(change.newDoc.name); });
const own = customMutation(mutation, customCtx(triggers.wrapDB));
async function tell(ctx: MutationCtx, id: Id) { const d = await sure(ctx, id); await ctx.db.insert("logs", { name: d.name }); }
${inTurn(n)}${handlers(n, "own", () => "try { await Promise.all(ids.map((x) => tell(ctx, x))); } catch (e) { console.warn(e); }")}`;
/** `n` functions that one function gives, which runs what it is given, each called by ten handlers. */
const loaders = (n: number) => `${ITEMS}const guard = (load: (ctx: QueryCtx, id: Id) => Promise<Item>) => async (ctx: QueryCtx, id: Id) => { const d = await load(ctx, id); return d.name.length; };
${Array.from({ length: n }, (_, i) => `const g${i} = guard(async (ctx, id) => await sure(ctx, id));\n`).join("")}${inTurn(1)}${handlers(n, "mutation", (i) => Array.from({ length: 10 }, (_, j) => `await g${(i + j) % n}(ctx, id);`).join(" "))}`;
/**
 * `n` helpers, each of which calls the next two, gives functions of its own to two others that run them, and calls the one it is given;
 * `n` actions that run the helpers out of a table, for each item of a list. `isShared`: what one of those functions changes, the other reads after a hash.
 */
const given = (n: number, isShared: boolean) => `import { action, mutation } from "./_generated/server";
const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
type Say = (x: string) => void;
const once = async (f: () => Promise<string>, done: Say) => { const x = await f(); done(x); return x; };
const both = async (f: () => Promise<string>, g: () => Promise<string>) => await Promise.all([f(), g()]);
${Array.from({ length: n }, (_, i) => `async function a${i}(title: string, say: Say): Promise<string> {
  let own = 0;
  const mine: string[] = [];
  const key = ${i + 1 < n ? `await a${i + 1}(title, (x) => { x.trim(); })` : "await hash(title)"};
  const two = await both(async () => { const k = await hash(key + own); return k + ${isShared ? "mine.length" : "title"}; }, async () => { await Promise.resolve(); return ${i + 2 < n ? `await a${i + 2}(title, say)` : "title"}; });
  await once(async () => await hash(title), (x) => { ${isShared ? "mine.push(x); own++;" : "x.trim();"} });
  say(key);
  return two.join() + own + mine.length;
}
`).join("")}const RUNS: Record<string, (title: string) => Promise<string>> = { ${Array.from({ length: n }, (_, i) => `r${i}: async (title) => await a${i}(title, (x) => { x.trim(); })`).join(", ")} };
${Array.from({ length: n }, (_, i) => `export const f${i} = action({ args: {}, handler: async (_ctx, { names, title }: { names: string[]; title: string }) => {
  const one = await a${i}(title, (x) => { x.trim(); });
  return [one, await Promise.all(names.map(async (k) => await RUNS[k]!(title)))];
} });
`).join("")}`;
/** A mutation with `n` shelves that hold each other, through what fills them and what is picked of them, and `n` pairs of writes that are started together over some of them. */
const linked = (n: number) => `${ITEMS}type Shelf = { at: string; next?: Shelf; all: Shelf[] };
function fill(of: Shelf, by: Shelf, last: Shelf) { of.next = by; of.all.push(last, pick(by)); }
function pick(of: Shelf): Shelf { return of.next ?? of.all[0] ?? of; }
export const f = mutation({ args: {}, handler: async (ctx: MutationCtx, { id }: { id: Id }) => {
${Array.from({ length: n }, (_, i) => `  const s${i}: Shelf = { at: "a", all: [] };\n`).join("")}${Array.from({ length: n }, (_, i) => `  fill(s${i}, s${(i + 1) % n}, pick(s${(i + 2) % n}));
  s${i}.all.push(s${(i + 3) % n}, pick(s${(i + 5) % n}));
  const note${i} = async () => { const { name } = await sure(ctx, id); pick(s${i}).at = name; await ctx.db.insert("notes", { name }); };
`).join("")}${Array.from({ length: n }, (_, i) => `  await Promise.all([note${i}(), note${(i + 1) % n}()]);\n`).join("")}} });
`;
/** An object with `n` loads, made by each of `n` handlers and handed to a helper that asks for two of them, by way of another. */
const desk = (n: number) => `${ITEMS}const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };
type Desk = { ${Array.from({ length: n }, (_, i) => `l${i}: () => Promise<Item>;`).join(" ")} };
function newDesk(ctx: QueryCtx, id: Id): Desk { return { ${Array.from({ length: n }, (_, i) => `l${i}: once(async () => await sure(ctx, id)),`).join(" ")} }; }
${Array.from({ length: n }, (_, i) => `async function u${i}(desk: Desk) { return (await desk.l${i}()).name + (await desk.l${(i + 1) % n}()).name; }\nconst by${i} = async (desk: Desk) => await u${i}(desk);\n`).join("")}${inTurn(1)}${handlers(n, "mutation", (i) => `const desk = newDesk(ctx, id); await by${i}(desk);`)}`;
/** `n` helpers in a chain that are given an object with loads, on the ctx too and as an option, each of which a handler starts with. */
const handed = (n: number) => `${ITEMS}const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };
type Desk = { one: () => Promise<Item>; two: () => Promise<Item> };
type Ctx = MutationCtx & { say?: (x: string) => string };
const own = (ctx: MutationCtx): Ctx => ({ ...ctx, say: (x: string) => x });
function newDesk(ctx: Ctx, id: Id): Desk { return { one: once(async () => await sure(ctx, id)), two: once(async () => await sure(ctx, id)) }; }
${Array.from({ length: n }, (_, i) => `async function a${i}(ctx: Ctx, desk: Desk): Promise<string> { ctx.say?.("a"); ${i ? `await a${i - 1}(ctx, desk); ` : ""}return (await desk.one()).name; }
async function b${i}(ctx: Ctx, id: Id, given: { desk?: Desk } = {}): Promise<string> { const desk = given.desk ?? newDesk(ctx, id); await a${i}(ctx, desk); ${i ? `await b${i - 1}(ctx, id, { desk }); ` : ""}return (await desk.two()).name; }
`).join("")}${inTurn(1)}${handlers(n, "mutation", (i) => `await b${i}(own(ctx), id);`)}`;
/** The same as `caught`, in an app that gives the ctx to a package in `n` places. */
const allowed = (n: number) => `import { allows } from "some-limits";\n${caught(n).replaceAll("=> { try {", "=> { if (!allows(ctx)) return 0; try {")}`;
/** `n` helpers that take one member of the ctx, beside `n` objects, casts and calls that might bring another one. */
const parts = (n: number) => `${ITEMS}${Array.from({ length: n }, (_, i) => `interface Box${i} { id: Id; at: number }
async function names${i}(ctx: { runQuery: QueryCtx["runQuery"] }, box: Box${i}) { const rows: { name: string }[] = await ctx.runQuery("names", { id: box.id }); return rows.length + box.at; }
`).join("")}${handlers(n, "mutation", (i) => `const box = { ...{ id }, at: ids.length } as Box${i}; const n = await names${i}(ctx, box); if (n > 99) return n;`)}${inTurn(1)}`;
/** `n` types of a package that all name each other, and actions that call it before a hash. */
const typed = (calls: number, n: number): Record<string, string> => ({
  "../node_modules/desk/package.json": '{ "name": "desk", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }',
  "../node_modules/desk/index.d.ts": `${Array.from({ length: n }, (_, i) => `export interface T${i} { ${Array.from({ length: n }, (_, j) => `f${j}: T${(i + j + 1) % n};`).join(" ")} }`).join("\n")}\nexport declare function look(x: unknown): T0;\n`,
  "a.ts": `import { action, mutation } from "./_generated/server"; import { look } from "desk"; const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
${Array.from({ length: calls }, (_, i) => `export const ask${i} = action({ args: {}, handler: async () => { const shelf = { at: "a" }; look(shelf); const key = await hash("t"); return key + shelf.at; } });`).join("\n")}\n`,
});
/** How many functions of each helper call the next one. */
const WAYS = 4;
/**
 * Three kits of loads that share a memo, in a `finally` and with their failure caught; `n` labels that make the kits, or are given them,
 * and hand their functions down through helpers, each of which calls the next one in `WAYS` ways; `n` mutations that write after two
 * labels, and `n` queries that hand such a function to a package.
 */
const kits = (n: number) => {
  const all = <T>(m: number, one: (i: number) => T) => Array.from({ length: m }, (_, i) => one(i));
  const is = "is: (id: Id) => Promise<boolean | null>";
  const down = (k: number, l: number) => `${all(WAYS, (w) => `async function v${l}${w}_${k}(ctx: Any, id: Id, ${is}): Promise<string> { return (await h${l - 1}_${k}(ctx, id, is)) + "${w}"; }\n`).join("")}async function h${l}_${k}(ctx: Any, id: Id, ${is}): Promise<string> { ${all(WAYS - 1, (w) => `if (id.length > ${9 - w}) return await v${l}${w}_${k}(ctx, id, is);`).join(" ")} return await v${l}${WAYS - 1}_${k}(ctx, id, is); }\n`;
  return `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { pick, tally } from "pick-kit";
type Any = QueryCtx | MutationCtx;
type Id = string & { __tableName: "docks" };
type Dock = { _id: Id; name: string; depth: number; next: Id };
type Who = { min: number };
${all(3, (k) => `type Memo${k} = { deep${k}: Map<string, Promise<boolean>> };
async function sound${k}(ctx: Any, who: Who, id: Id): Promise<boolean> { const d = (await ctx.db.get(id)) as Dock | null; if (!d) throw new Error("no dock"); const next = (await ctx.db.get(d.next)) as Dock | null; return !!next && next.depth > who.min; }
function deepOf${k}(ctx: Any, who: Who, memo: Memo${k}, id: Id): Promise<boolean> { const hit = memo.deep${k}.get(id); if (hit) return hit; const p = sound${k}(ctx, who, id); memo.deep${k}.set(id, p); return p; }
async function both${k}(ctx: Any, who: Who, memo: Memo${k}, id: Id): Promise<boolean> {
  let left = 1;
  try { const d = (await ctx.db.get(id)) as Dock | null; const at = d ? [id, d.next] : [id]; return (await Promise.all(at.map((x) => deepOf${k}(ctx, who, memo, x)))).every((x) => x); } finally { left--; }
}
function kitOf${k}(ctx: Any, who: Who) { const memo: Memo${k} = { deep${k}: new Map() }; return { isDeep: async (id: Id): Promise<boolean | null> => { return await both${k}(ctx, who, memo, id).catch(() => null); } }; }
type Kit${k} = ReturnType<typeof kitOf${k}>;
async function h0_${k}(ctx: Any, id: Id, ${is}): Promise<string> { const d = (await ctx.db.get(id)) as Dock | null; return d && (await is(d.next)) ? d.name : "-"; }
${down(k, 1)}${down(k, 2)}`).join("")}type Opts = { ${all(3, (k) => `k${k}?: Kit${k}`).join("; ")} };
${all(n, (i) => `async function label${i}(ctx: Any, who: Who, id: Id, opts: Opts = {}): Promise<string> { ${all(3, (k) => `const k${k} = opts.k${k} ?? kitOf${k}(ctx, who);`).join(" ")} return [${all(3, (k) => `await h2_${k}(ctx, id, k${k}.isDeep), await k${k}.isDeep(id)`).join(", ")}].join(); }
export const save${i} = mutation({ args: {}, handler: async (ctx: MutationCtx, { ids }: { ids: Id[] }) => { const who = { min: ${i} }; const says: string[] = []; for (const id of ids) { says.push(await label${i}(ctx, who, id)); says.push(await label${(i + 1) % n}(ctx, who, id)); await ctx.db.insert("docks", { depth: 7 }); } return says; } });
export const report${i} = query({ args: {}, handler: async (ctx: QueryCtx) => { const kit = kitOf${i % 3}(ctx, { min: ${i} }); const all = await pick(ctx.db, async (id: Id) => await h2_${i % 3}(ctx, id, kit.isDeep)); return all.length + tally(${i}); } });
`).join("")}`;
};
/** `n` async helpers, each of which awaits the next two, the last ones the first again: what each does before, and a query that awaits the first. */
const circle = (n: number, first: (i: number) => string, order: (all: string[]) => string[] = (all) => all) => `import { query } from "./_generated/server";
const encoder = new TextEncoder();
${order(Array.from({ length: n }, (_, i) => `async function f${i}(x: string): Promise<string> { ${first(i)} if (!x) return x; await f${(i + 2) % n}(x); return await f${(i + 1) % n}(x); }\n`)).join("")}export const q = query({ args: {}, handler: async () => await f0("a") });
`;
const WAITS = " await fetch(x);";
const HASHES = `await crypto.subtle.digest("SHA-256", encoder.encode(x));`;
/** One that hashes and awaits something real, and `n` that give back its Promise, each by way of the one before it. */
const passed = (n: number) => `import { query } from "./_generated/server";
const encoder = new TextEncoder();
async function f0(x: string): Promise<string> { ${HASHES} await fetch(x); return x; }
${Array.from({ length: n }, (_, i) => `const f${i + 1} = (x: string) => f${i}(x);\n`).join("")}export const q = query({ args: {}, handler: async () => await f${n}("a") });
`;
/** Layers of a plain function that gives back one of two helpers, each of which awaits the next layer: `n` functions, the last ones in a circle. */
const layered = (n: number) => `import { query } from "./_generated/server";
const encoder = new TextEncoder();
${Array.from({ length: n / 3 }, (_, l) => {
  const [k, next] = [l * 3, l * 3 + 3];
  const helper = (i: number) => `async function f${i}(x: string): Promise<string> { ${HASHES} ${next < n ? `return await f${next}(x);` : `await f${k}(x);${WAITS} return x;`} }\n`;
  return `function f${k}(x: string): Promise<string> { if (x) return f${k + 1}(x); return f${k + 2}(x); }\n${helper(k + 1)}${helper(k + 2)}`;
}).join("")}export const q = query({ args: {}, handler: async () => await f0("a") });
`;
/** `n` functions that are not `async`, and a query that awaits the first: what each of them gives back. */
const handOn = (n: number, body: (i: number, next: (by: number) => string) => string, type = "", more = "") => `import { query } from "./_generated/server";
import { svc } from "acme-svc";
const encoder = new TextEncoder();
async function hash(x: string): Promise<string> { return String(new Uint8Array(${HASHES.slice(0, -1)}).length); }
async function real(x: string): Promise<string> {${WAITS} return x; }
${Array.from({ length: n }, (_, i) => `function f${i}(x: string)${type} { ${body(i, (by) => `f${(i + by) % n}(x)`)} }\n`).join("")}${more}export const q = query({ args: {}, handler: async () => await f0("a") });
`;
const TYPED = ": Promise<string>";
const inCircle = (last: string) => (n: number) => handOn(n, (i, next) => `if (x === "${i}") return hash(x); return x ? ${next(1)} : ${i === n - 1 ? last : next(2)};`, TYPED);
/** `n` helpers that hand one object of no known type to each other, three ways at each step, and what each does with it. */
const inRecord = (n: number) => `import { query, type QueryCtx } from "./_generated/server";
import { svc } from "acme-svc";
${Array.from({ length: n }, (_, i) => `function f${i}(ctx: QueryCtx, x: string): Promise<any> { if (x === "${i}") return ctx.db.get(x as any); return ${i === n - 1 ? "svc.load(x)" : "RULES[x]!(ctx, x)"}; }\n`).join("")}const RULES: Record<string, (ctx: QueryCtx, x: string) => Promise<any>> = { ${Array.from({ length: n }, (_, i) => `f${i}`).join(", ")} };
export const q = query({ args: {}, handler: async (ctx, args: any) => await f0(ctx, args.x) });
`;
const handRound = (n: number, does: string) => `import { query } from "./_generated/server";
${Array.from({ length: n }, (_, i) => `async function f${i}(kit: any, x: string): Promise<unknown> { if (x === "z") return ${does}; ${[1, 2, 3].map((by) => `if (x === "${by}") return await f${(i + by) % n}(kit, x);`).join(" ")} return x; }\n`).join("")}export const q = query({ args: {}, handler: async (ctx) => await f0({ db: ctx.db }, "a") });
`;
/** `n` objects that each have what the one before has, and a `run` of their own that calls it. */
const spread = (n: number) => `import { query } from "./_generated/server";
const encoder = new TextEncoder();
async function hash(x: string): Promise<string> { ${HASHES} return x; }
${Array.from({ length: n }, (_, i) => `const o${i} = { ${i ? `...o${i - 1}, ` : ""}run: async (x: string): Promise<string> => ${i ? `await o${i - 1}.run(x)` : "await hash(x)"} };\n`).join("")}export const q = query({ args: {}, handler: async (ctx, args: any) => await o${n - 1}.run(args.x) });
`;
const PICK = {
  "../node_modules/pick-kit/package.json": '{ "name": "pick-kit", "version": "0.0.0", "types": "index.d.ts" }',
  "../node_modules/pick-kit/index.d.ts": "export declare function pick<T>(db: unknown, f: (id: any) => Promise<T>): Promise<T[]>;\nexport declare function tally(n: number): number;\n",
};
interface Work {
  nodes: number;
  names: number;
  types: number;
  /** How often a node is asked whether it is a name. */
  looks: number;
  /** The steps by which functions are followed, of which an app has only so many (records.ts). */
  followed: number;
  /** The same, for whose cache one is (one-load.ts). */
  owned: number;
  members: number;
  out: string;
  manual: string[];
  review: string[];
}
/** The nodes visited, the names resolved and the types asked for by a run on an app of `n` modules. */
const work = (n: number): Work => workOf({ "helpers.ts": HELPERS, ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}.ts`, file(i)])) });
/** `most`: the nodes after which it is given up. */
function workOf(files: Record<string, string>, most = Infinity): Work {
  const dir = join(TMP, `migrate-scale-${process.pid}`, "convex");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  Object.assign(count, { nodes: 0, names: 0, types: 0, looks: 0, members: 0, most });
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    const of = (severity: string) => r.findings.filter((f) => f.severity === severity).map((f) => `${f.code}: ${f.message}`);
    return { ...count, followed: r.followed, owned: r.owned, out: r.outputs["a.ts"] ?? "", manual: of("manual"), review: of("review") };
  } finally {
    count.most = Infinity;
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

describe("the codemod's work", () => {
  it("grows with the app, not with its square", () => {
    work(1); // (what is loaded once)
    const small = work(20);
    const large = work(80);
    expect(small.manual).toEqual([]);
    expect(large.manual).toEqual([]);
    expect(small.nodes).toBeGreaterThan(1_000);
    expect(small.names).toBeGreaterThan(1_000);
    // Four times the modules: about four times the work.
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });

  // (The items of a list take turns at a component that a helper of a helper calls: each helper is followed once, not each way to it.)
  const LIMITER = `import { RateLimiter } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";
import { mutation, type MutationCtx } from "./_generated/server";
const limiter = new RateLimiter(components.rateLimiter, { ask: { kind: "token bucket", rate: 1, period: 1000 } });
`;
  const ends = {
    "a component": `(await limiter.limit(ctx, "ask", { key })).ok`,
    "any table": `await ctx.db.patch(key as never, { late: true })`,
  };
  const go = (first: string) => `export const go = mutation({ handler: async (ctx: MutationCtx, { keys }: { keys: string[] }) => { await Promise.all(keys.map(async (key) => { await ${first}(ctx, key); })); } });\n`;
  const helper = (name: string, body: string) => `async function ${name}(ctx: MutationCtx, key: string) { ${body} }\n`;
  const chain = (n: number, end: string) => LIMITER + helper("h0", `return ${end};`) + Array.from({ length: n }, (_, i) => helper(`h${i + 1}`, `await h${i}(ctx, key); await h${i}(ctx, key);`)).join("") + go(`h${n}`);
  /** Three layers of `n` helpers, each of which calls ten of the next one. */
  const layers = (n: number, end: string) =>
    LIMITER + [0, 1, 2].flatMap((l) => Array.from({ length: n }, (_, i) => helper(`l${l}_${i}`, l === 2 ? `return ${end};` : Array.from({ length: 10 }, (_, j) => `await l${l + 1}_${(i + j) % n}(ctx, key);`).join(" ")))).join("") +
    helper("all", Array.from({ length: n }, (_, i) => `await l0_${i}(ctx, key);`).join(" ")) + go("all");
  it.each(Object.entries(ends))("does not follow each way through the helpers of a list's items to %s", (what, end) => {
    const most = 2_000_000;
    const turns = (w: Work) => w.review.filter((m) => m.startsWith("parallel-writes: ") && m.includes("calls @convex-dev/rate-limiter more than once")).length;
    for (const [small, large] of [[chain(25, end), chain(50, end)], [layers(50, end), layers(100, end)]] as const) {
      const [a, b] = [workOf({ "a.ts": small }, most), workOf({ "a.ts": large }, most)];
      expect(b.nodes / a.nodes).toBeLessThan(2.5);
      expect(b.names / a.names).toBeLessThan(2.5);
      expect([a, b].map(turns)).toEqual(what === "a component" ? [1, 1] : [0, 0]);
    }
  });
  it("grows with the calls that a hash is far below, in twelve layers of helpers", () => {
    const [small, large] = [8, 32].map((n) => workOf({ "a.ts": hashes(n) }, 20_000_000)) as [Work, Work];
    expect([small, large].map((w) => w.manual.length)).toEqual([0, 0]);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });
  // (What is kept of who changes what is no node visited: it is counted by what is put in a map. It was 13 and 145 times as much.)
  it.each([["", false], [", which share a variable", true]] as const)("grows with the helpers that are given functions%s, however many calls are above a hash", (_, isShared) => {
    const put = Map.prototype.set;
    const sets = (n: number): number => {
      let all = 0;
      Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
        if (++all > 20_000_000) throw new Error("more than 20,000,000 entries put in maps");
        return put.call(this, k, v) as Map<unknown, unknown>;
      };
      try {
        expect(workOf({ "a.ts": given(n, isShared) }).manual).toEqual([]);
      } finally {
        Map.prototype.set = put;
      }
      return all;
    };
    sets(1); // (what is loaded once)
    const [small, large] = [sets(20), sets(80)];
    expect(small).toBeGreaterThan(20_000);
    // (Four times the app, and not sixteen times the work. `sets(1)` parses the libraries: before it did, their 90,000 entries were in
    // both numbers, and the bound was 8. 12 without them lets less through: 0.9 and 1.4 million entries, where it was 1.3 and 1.7.)
    expect(large / small).toBeLessThan(12);
  });
  // (Why a helper stays async is asked of those that it awaits: once for each way through them, 35 in a circle took a minute and a half.)
  it.each<[string, (n: number) => string, string]>([
    ["await each other in a circle", (n) => circle(n, () => ""), "awaits `f0` (a.ts:3), an async function that is not a database helper"],
    ["hash and await each other in a circle, one of them something real too", (n) => circle(n, (i) => HASHES + (i === 3 ? WAITS : "")), "awaits `fetch`"],
    ["give back each other's Promise", passed, "awaits `fetch`"],
    ["lead into a circle, two ways at each step", (n) => layered(n - (n % 3)), "query q stays async because it awaits `f0`"],
  ])("grows with the helpers that %s, not with the ways through them", (_, code, why) => {
    const [small, large] = [50, 200].map((n) => workOf({ "a.ts": code(n) }, 4_000_000)) as [Work, Work];
    for (const w of [small, large]) expect(w.manual).toEqual([expect.stringContaining(why)]);
    // (Less than the square: each that drops out of those that become synchronous is asked anew.)
    expect(large.nodes / small.nodes).toBeLessThan(16);
  });
  // (What a function that is not `async` hands on was asked once for each way through those that it gives back: 28 of them took 7 seconds, and 30 twice that.)
  it.each<[string, (n: number) => string, string | undefined]>([
    ["give back one of the next two", (n) => handOn(n, (i, next) => `return ${i + 2 < n ? `x ? ${next(1)} : ${next(2)}` : "hash(x)"};`), undefined],
    ["give back any of the next six", (n) => handOn(n, (i, next) => `${[1, 2, 3, 4, 5, 6].map((k) => `if (x === "${k}") return ${i + k < n ? next(k) : "hash(x)"}; `).join("")}return x;`), undefined],
    ["do so in a circle", inCircle("hash(x)"), undefined],
    ["do so in a circle with a call of no known type", inCircle("svc.load(x)"), "awaits `svc.load(x)`, of no known type"],
    ["do so before such a call, whose type each of them has", (n) => handOn(n, (i, next) => `if (x === "${i}") return hash(x); return ${i + 2 < n ? `x ? ${next(1)} : ${next(2)}` : "svc.load(x)"};`), 'awaits `f0("a")`, of no known type'],
    ["do so in a circle with one that stays async", inCircle("real(x)"), "query q stays async because it awaits `f0`"],
    ["are in one record, and call any of it", inRecord, "query q stays async because it awaits `svc.load(x)`, of no known type"],
  ])("grows with the functions that %s, not with the ways through them", (_, code, why) => {
    const [small, large] = [30, 120].map((n) => workOf({ "a.ts": code(n) }, 4_000_000)) as [Work, Work];
    for (const w of [small, large]) expect(w.manual).toEqual(why ? [expect.stringContaining(why)] : []);
    // (Of each of them all that it leads to is asked: that is the square, and no more.)
    expect(large.nodes / small.nodes).toBeLessThan(20);
  });
  // (Who hands an object to a helper was followed twelve steps up, on each way: three helpers that call each other took minutes.)
  it.each([["loads by it", "await kit.db.load(x)"], ["reads a member of it", "kit.load"]])("grows with the helpers that hand an object round, each of which %s", (_, does) => {
    const [small, large] = [20, 80].map((n) => workOf({ "a.ts": handRound(n, does) }, 4_000_000)) as [Work, Work];
    for (const w of [small, large]) expect(w.manual).toEqual([expect.stringContaining("query q stays async because it awaits `f0`")]);
    expect(large.looks / small.looks).toBeLessThan(16);
  });
  it("grows with the objects that have what the one before has, each with a function of the same name", () => {
    const [small, large] = [20, 80].map((n) => workOf({ "a.ts": spread(n) }, 4_000_000)) as [Work, Work];
    for (const w of [small, large]) expect(w.manual).toEqual([expect.stringContaining("query q stays async because it awaits `run`")]);
    expect(large.looks / small.looks).toBeLessThan(10);
  });
  const ORDERS = [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]];
  const inOrder = (by: number[]) => (all: string[]) => by.map((i) => all[i]!);
  it.each<[string, (i: number) => string, boolean]>([
    ["one of which hashes and awaits something real too", (i) => HASHES + (i === 1 ? WAITS : ""), false],
    ["one of which awaits something real only", (i) => (i === 1 ? WAITS : HASHES), false],
    ["which all only hash", () => HASHES, true],
  ])("gives the same for a circle of helpers, %s, in whatever order they are written", (_, first, isSync) => {
    for (const by of ORDERS) {
      const w = workOf({ "a.ts": circle(4, first, inOrder(by)) });
      expect(w.manual).toEqual(isSync ? [] : [expect.stringContaining("query q stays async because it awaits `f0`")]);
      // (No file is written where nothing changes.)
      expect(w.out.match(/^(async )?function f\d/gm)?.sort()).toEqual(isSync ? [0, 1, 2, 3].map((i) => `function f${i}`) : undefined);
    }
  });
  it("says of each helper of a circle why it stays async, whichever of them is asked first", () => {
    const { a } = analysisOf(() => workOf({ "a.ts": circle(4, (i) => HASHES + (i === 3 ? WAITS : "")) }));
    const helpers = [0, 1, 2, 3].map((i) => [...a.candidates.keys()].find((f) => a.nameOf(f) === `f${i}`)!);
    const [f0, f2, f3] = [0, 2, 3].map((i) => `\`f${i}\` (a.ts:${3 + i})`);
    const real = "stays async because it awaits `fetch` (I/O: an action-only call)";
    const none = ", an async function that is not a database helper";
    const says = [
      `stays async because it awaits ${f2}, which stays async because it awaits ${f0}${none}`,
      `stays async because it awaits ${f3}, which ${real}`,
      `stays async because it awaits ${f0}, which stays async because it awaits ${f2}${none}`,
      real,
    ];
    for (const by of ORDERS) for (const i of by) expect(a.hashStays(helpers[i]!)?.why).toBe(says[i]);
  });
  // What each helper of a small app says by itself, and what the item says, as when no answer was kept. `…`: one of which no reason is known.
  const HASH = (i: number, body: string) => `async function f${i}(x: string): Promise<string> { ${HASHES} ${body} return x; }`;
  const uses = (...of: number[]) => of.map((i) => `export function use${i}(x: string) { keep(f${i}(x)); }`);
  const asks = (...of: number[]) => of.map((i) => `export const q${i} = query({ args: {}, handler: async () => await f${i}("a") });`);
  const UNKNOWN = "`f1(x)`, of no known type (unresolved import?)";
  it.each<[string, string[], Array<string | undefined>, Record<number, string>]>([
    // (On the way to `f0`, `f1` is asked with `f0` open, and says less than by itself, which is what `f3` gives back.)
    ["a helper that is asked on two ways, one of them out of the circle", [
      `async function f0(x: string): Promise<string> { ${HASHES} const p = f1(x); await p; }`, `async function f1(x: string): Promise<string> { return await f2(x); }`,
      "function f2(x: string) { return x ? f0(x) : f0(x); }", "function f3(x: string) { return f0(x); return f1(x); }", ...asks(3),
    ], [
      "stays async because it awaits `f1`, which awaits `f2`, which stays as it is because it returns `f0` …",
      "awaits `f2`, which stays as it is because it returns `f0`, which stays async because it awaits `f1` …",
      "stays as it is because it returns `f0`, which stays async because it awaits `f1` …",
      "stays as it is because it returns `f1`, which awaits `f2`, which stays as it is because it returns `f0`, which stays async because it awaits `f1` …",
    ], { 3: "awaits `f3`, which stays as it is because it returns `f1`, which awaits `f2`, which stays as it is because it returns `f0`, which stays async because it awaits `f1` …" }],
    // (`f4` takes the answer of `f0`, which met only itself, for `f1`: `f1` is in the circle all the same, and is open when `f3` asks for `f0`.)
    ["a helper that takes the answer of the first one of a circle", [
      HASH(0, "await f1(x);"), "function f1(x: string): any { return f0(x); }", ...uses(3), HASH(3, "await f0(x);"),
      'function f2(x: string) { if (x === "1") return f4(x); if (x === "2") return f3(x); return f0(x); }', HASH(4, "await f0(x); await f1(x);"), ...uses(4), ...asks(2),
    ], [
      `stays async because it awaits ${UNKNOWN}`, `returns \`f0\`, which stays async because it awaits ${UNKNOWN}`,
      `stays as it is because it returns \`f3\`, which awaits \`f0\`, which stays async because it awaits ${UNKNOWN}`,
      `awaits \`f0\`, which stays async because it awaits ${UNKNOWN}`, `awaits \`f0\`, which stays async because it awaits ${UNKNOWN}`,
    ], { 2: `awaits \`f2\`, which stays as it is because it returns \`f3\`, which awaits \`f0\`, which stays async because it awaits ${UNKNOWN}` }],
    // (`f4` gives back a Promise that its type hides: `q4` was converted with no item when what a kept answer had met was forgotten.)
    ["helpers of two circles, whose types hide the Promise", [
      ...uses(2, 3), HASH(0, "await f6(x);"), "function f1(x: string): Promise<string> { return f4(x); }", "function f2(x: string): Promise<string> { return f0(x); }",
      HASH(3, "await f0(x); await f2(x);"), "function f4(x: string): object { return f5(x); return f2(x); }", HASH(5, "await f3(x); await f1(x);"), "function f6(x: string): object { return f5(x); }", ...uses(0), ...asks(4, 6),
    ], [
      "awaits `f6`, which returns `f5`, which stays async because it awaits `f3` …", undefined, "returns `f0`, which awaits `f6`, which returns `f5`, which stays async because it awaits `f3` …",
      "awaits `f0`, which awaits `f6`, which returns `f5`, which stays async because it awaits `f3` …", "returns `f5`, which stays async because it awaits `f3` …", "stays async because it awaits `f3` …", "returns `f5`, which stays async because it awaits `f3` …",
    ], { 4: "awaits `f4`, which returns `f5`, which stays async because it awaits `f3` …", 6: "awaits `f6`, which returns `f5`, which stays async because it awaits `f3` …" }],
    // (What is said while the reason of `f1` is looked for is not what `f2` says to `f0`.)
    ["a circle that is met again while the reason of one of it is looked for", [
      "async function f0(x: string) { await f1(x); await f2(x); return x; }", HASH(1, "await f2(x);"), "async function f2(x: string) { await f1(x); return x; }", ...uses(0, 2), ...asks(0),
    ], ["awaits `f1`, which stays async because it awaits `f2` …", "stays async because it awaits `f2` …", "awaits `f1`, which stays async because it awaits `f2` …"], { 0: "awaits `f0`, which awaits `f2`, which only hashes, and has a use that is not known to do the same with its value as with its Promise: `f2(x)`" }],
    ["plain functions that give each other back, before a circle", [
      'function f0(x: string): Promise<string> { if (x === "1") return f1(x); return f2(x); }', 'function f1(x: string) { if (x === "0") return f0(x); return f3(x); }', "function f2(x: string) { return f4(x); }",
      HASH(3, "await f4(x);"), "async function f4(x: string) { await f3(x); return x; }", ...uses(4), ...asks(0),
    ], [
      "stays as it is because it returns `f1`, which stays as it is because it returns `f0` …",
      "stays as it is because it is given back as a Promise by `f0`, which returns `f1`, which stays as it is because it returns `f3`, which stays async because it awaits `f4` …",
      "returns `f4`, which awaits `f3`, which stays async because it awaits `f4` …", "stays async because it awaits `f4` …", "awaits `f3`, which stays async because it awaits `f4` …",
    ], { 0: "awaits `f0`, which stays as it is because it returns `f1`, which stays as it is because it returns `f0` …" }],
    // (`f1` lost its reason when what takes an answer that holds only on one way was kept for the others.)
    ["a helper that asks two others of a circle, each of which leads to it on another way", [
      ...uses(4), HASH(0, "await f5(x);"), HASH(1, "await f0(x); await f2(x);"), HASH(2, "await f4(x);"), "function f3(x: string): any { return f0(x); }", HASH(4, "await f3(x);"), HASH(5, "await f3(x); await f2(x);"), ...uses(1, 2, 5),
    ], [
      "stays async because it awaits `f5` …", "awaits `f0`, which stays async because it awaits `f5` …", "awaits `f4`, which awaits `f3`, which returns `f0`, which stays async because it awaits `f5` …",
      "returns `f0`, which stays async because it awaits `f5` …", "awaits `f3`, which returns `f0`, which stays async because it awaits `f5` …", "awaits `f3`, which returns `f0`, which stays async because it awaits `f5` …",
    ], {}],
  ])("says of a circle what each helper says by itself: %s", (_, code, says, items) => {
    const short = (why: string | undefined) => why?.replace(/ \(a\.ts:\d+\)/g, "").replaceAll(", an async function that is not a database helper", " …");
    const { r, a } = analysisOf(() => workOf({ "a.ts": `import { query } from "./_generated/server";\nconst encoder = new TextEncoder();\nfunction keep(x: unknown) { return !!x; }\n${code.join("\n")}\n` }));
    const helpers = a.program.getSourceFiles().flatMap((sf) => (sf.fileName.endsWith("/convex/a.ts") ? sf.statements.filter(ts.isFunctionDeclaration) : []));
    expect(says.map((_x, i) => short(a.hashStays(helpers.find((f) => f.name!.text === `f${i}`)!)?.why))).toEqual(says);
    expect(r.manual.map(short)).toEqual(Object.entries(items).map(([i, why]) => expect.stringContaining(`query q${i} stays async because it ${why}`)));
    expect(r.out).not.toContain("handler: () =>");
  });
  it("grows with the objects that hold each other, however many ways lead from one to another", () => {
    const [small, large] = [6, 24].map((n) => workOf({ "_generated/server.d.ts": SERVER, "a.ts": linked(n) }, 2_000_000)) as [Work, Work];
    expect([small, large].map((w) => w.manual.length)).toEqual([1, 1]);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });
  // (Types that name each other, as a generator writes them: each was gone into anew for each way that led to it, by each call.)
  it("grows with the types of a package, however many of its calls stand beside a hash", () => {
    const [few, many, wide] = ([[1, 15], [10, 15], [10, 60]] as const).map(([calls, n]) => workOf(typed(calls, n))) as [Work, Work, Work];
    expect([few, many, wide].map((w) => w.manual)).toEqual([[], [], []]);
    expect(few.members).toBeGreaterThan(15 * 15);
    expect(many.members / few.members).toBeLessThan(1.5);
    // (Four times as many types, each with four times as many members.)
    expect(wide.members / many.members).toBeLessThan(20);
  });
  it("grows with the loads of one memo that are caught, each before the same chain of helpers", () => {
    const [small, large] = [20, 80].map((n) => workOf({ "_generated/server.d.ts": SERVER, "a.ts": memos(n) })) as [Work, Work];
    const done = (w: Work) => w.out.match(/= mutation\(\{ args: \{\}, handler: \(ctx/g)?.length;
    expect([small, large].map(done)).toEqual([20, 80]);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });
  it("grows with the loads of one object and with those who are handed it, not with the one times the other", () => {
    const [small, large] = [40, 160].map((n) => workOf({ "_generated/server.d.ts": SERVER, "a.ts": desk(n) })) as [Work, Work];
    expect([small, large].map((w) => w.out.match(/= mutation\(\{ args: \{\}, handler: \(ctx/g)?.length)).toEqual([40, 160]);
    expect(large.followed / small.followed).toBeLessThan(5);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
  });
  it("grows with the helpers that hand an object and the ctx to each other, not with the ways from one to the last", () => {
    const [small, large] = [15, 60].map((n) => workOf({ "_generated/server.d.ts": SERVER, "a.ts": handed(n) })) as [Work, Work];
    expect([small, large].map((w) => w.out.match(/= mutation\(\{ args: \{\}, handler: \(ctx/g)?.length)).toEqual([15, 60]);
    expect(large.followed / small.followed).toBeLessThan(5);
    // (So long a chain that it is not followed to its end: that is said, and nothing breaks.)
    const { followed, review } = workOf({ "_generated/server.d.ts": SERVER, "a.ts": handed(400) });
    expect(review.filter((m) => m.startsWith("follow-limit: "))).toHaveLength(1);
    expect(followed).toBeLessThan(500_000);
  });
  it("grows with the members that are read of what a parser gives, not with each of them times the uses of all", () => {
    const parsed = (n: number) => `import { mutation, type MutationCtx } from "./_generated/server";
async function save(ctx: MutationCtx, raw: string) { const input = JSON.parse(raw); ${Array.from({ length: n }, (_, i) => `if (input.k${i}) await ctx.db.patch(input.k${i}, { n: ${i} });`).join(" ")} return input.id; }
const SAVES: Record<string, (ctx: MutationCtx, raw: string) => Promise<any>> = { one: async (ctx, raw) => await save(ctx, raw) };
export const f = mutation({ args: {}, handler: async (ctx: MutationCtx, a: any) => await SAVES[a.kind]!(ctx, a.raw) });
`;
    const [small, large] = [20, 80].map((n) => workOf({ "_generated/server.d.ts": SERVER, "a.ts": parsed(n) })) as [Work, Work];
    expect([small, large].map((w) => w.manual)).toEqual([[], []]);
    expect(large.followed / small.followed).toBeLessThan(5);
  });
  it.each<[string, (n: number) => string, RegExp]>([
    ["caught calls, each before the same chain of helpers", caught, /runAll\(/g],
    ["caught calls, in an app that gives the ctx to a package (which stay)", allowed, /await Promise\.all\(ids\.map/g],
    ["helpers that take one member of the ctx", parts, /\nfunction names\d+\(ctx/g],
    ["loads of one memo that are kept, for what follows writes what they read", (n) => memos(n).replaceAll('insert("logs"', 'insert("items"'), /= mutation\(\{ args: \{\}, handler: \(ctx/g],
    ["functions that one function gives, each called by several others", loaders, /= mutation\(\{ args: \{\}, handler: \(ctx/g],
  ])("grows with the %s", (_, source, done) => {
    const [small, large] = [20, 80].map((n) => workOf({ "_generated/server.d.ts": SERVER, "../node_modules/some-limits/index.d.ts": "export declare function allows(ctx: unknown): boolean;\n", "a.ts": source(n) })) as [Work, Work];
    expect([small, large].map((w) => w.out.match(done)?.length)).toEqual([20, 80]);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
    expect(large.looks / small.looks).toBeLessThan(5);
  });
  // (Each owner of a cache that was asked about followed all who are given its functions again, on each way through the helpers.)
  it("grows with those who make a cache and hand its functions on, not with them times the ways through the helpers", () => {
    const [small, large] = [20, 80].map((n) => workOf({ ...PICK, "_generated/server.d.ts": `${SERVER}export declare const query: (def: { args?: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;\n`, "a.ts": kits(n) }, 40_000_000)) as [Work, Work];
    expect([small, large].map((w) => w.out.match(/save\d+ = mutation\(\{ args: \{\}, handler: \(ctx/g)?.length)).toEqual([20, 80]);
    expect(large.owned / small.owned).toBeLessThan(5);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
    expect(large.looks / small.looks).toBeLessThan(5);
  });
  // (What a spread takes was asked again for each member of the name that is called: the members times the spreads times those that call.)
  it("grows with the members of one name and with the literals that have a spread, not with the one times the other", () => {
    const piers = (n: number) => `${kits(2)}declare const gate: { pier: { note(at: number): string } };
export const useGate = () => gate.pier.note(1);
${Array.from({ length: n }, (_, i) => `interface Row${i} { id: string; f${i}: number; g${i}?: string }
const pier${i} = { at${i}: ${i}, note(at: number) { return at + "${i}"; } };
declare const gate${i}: { at${i}: number; note(at: number): string };
export const say${i} = (to: string[]) => { to.push(gate${i}.note(${i}), pier${i}.note(1)); };
export const rows${i} = (r: Row${i}, x: { id: string; h${i}: boolean }) => [{ ...r, a: 1 }, { ...x, b: 2 }, { ...r, ...x }, { ...(r.g${i} ? { g: r.g${i} } : {}), c: 3 }];
`).join("")}`;
    const [small, large] = [20, 80].map((n) => workOf({ ...PICK, "_generated/server.d.ts": `${SERVER}export declare const query: (def: { args?: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;\n`, "a.ts": piers(n) })) as [Work, Work];
    // (The calls are reached: their functions are followed.)
    expect(large.followed - small.followed).toBeGreaterThan(60 * 3);
    expect(large.types / small.types).toBeLessThan(5);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.looks / small.looks).toBeLessThan(5);
  });
  // (Two ways at each step: a function that is made was put down once for each way that leads to it.)
  it("grows with the steps by which a function is handed on, not with the ways through them", () => {
    const steps = (n: number) => `import { action, mutation } from "./_generated/server"; const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
type Shelf = { at: number };
const m0 = (s: Shelf) => () => { void (async () => { await null; s.at += 1; })(); };
${Array.from({ length: n }, (_, i) => `const m${i + 1} = (s: Shelf) => (s.at ? m${i}(s) : m${i}(s));`).join("\n")}
const kick = (shelf: Shelf) => { const own = { go: m${n}(shelf) }; own.go(); };
export const run = action({ args: {}, handler: async () => {
  const shelf = { at: 1 };
  kick(shelf);
  const key = await hash("t");
  return key + shelf.at;
} });
`;
    const [small, large] = [20, 80].map((n) => workOf({ "a.ts": steps(n) }, 2_000_000)) as [Work, Work];
    expect([small, large].map((w) => w.manual.length)).toEqual([1, 1]);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });
});
