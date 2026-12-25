// The codemod's cost on a large app (#238 item 6): what it does grows with the app, not with its square. A walk of the
// whole project for each exported variable took a 1,000-file app from one minute to four. Counted in work, not in time:
// the nodes visited, the names resolved and the types asked for, on an app and on one four times as large.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type tsTypes from "typescript";
import { describe, expect, it, vi } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const count = vi.hoisted(() => ({ nodes: 0, names: 0, types: 0, members: 0, most: Infinity }));
// What the codemod asks of TypeScript, counted (what TypeScript does by itself is not).
vi.mock("typescript", async (original) => {
  const { default: ts } = await original<{ default: typeof tsTypes }>();
  const forEachChild: typeof ts.forEachChild = (node, one, many) => {
    if (++count.nodes > count.most) throw new Error(`more than ${count.most} nodes visited`);
    return ts.forEachChild(node, one, many);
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
  return { default: { ...ts, forEachChild, createProgram } };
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
export type QueryCtx = { db: Reader };
export type MutationCtx = { db: Reader & { insert(table: string, doc: object): Promise<string> } };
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
/** `n` types of a package that all name each other, and actions that call it before a hash. */
const typed = (calls: number, n: number): Record<string, string> => ({
  "../node_modules/desk/package.json": '{ "name": "desk", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }',
  "../node_modules/desk/index.d.ts": `${Array.from({ length: n }, (_, i) => `export interface T${i} { ${Array.from({ length: n }, (_, j) => `f${j}: T${(i + j + 1) % n};`).join(" ")} }`).join("\n")}\nexport declare function look(x: unknown): T0;\n`,
  "a.ts": `import { action, mutation } from "./_generated/server"; import { look } from "desk"; const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
${Array.from({ length: calls }, (_, i) => `export const ask${i} = action({ args: {}, handler: async () => { const shelf = { at: "a" }; look(shelf); const key = await hash("t"); return key + shelf.at; } });`).join("\n")}\n`,
});
interface Work {
  nodes: number;
  names: number;
  types: number;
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
  Object.assign(count, { nodes: 0, names: 0, types: 0, members: 0, most });
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    const of = (severity: string) => r.findings.filter((f) => f.severity === severity).map((f) => `${f.code}: ${f.message}`);
    return { ...count, out: r.outputs["a.ts"] ?? "", manual: of("manual"), review: of("review") };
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
  it.each([["", false, 8], [", which share a variable", true, 12]] as const)("grows with the helpers that are given functions%s, however many calls are above a hash", (_, isShared, most) => {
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
    // (Four times the app, and not sixteen times the work. The libraries are parsed by `sets(1)`: nothing of that is in these numbers.)
    expect(large / small).toBeLessThan(most);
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
  // (Two ways at each step: a function that is made was put down once for each way that leads to it.)
  it("grows with the steps by which a function is handed on, not with the ways through them", () => {
    const steps = (n: number) => `import { action, mutation } from "./_generated/server"; const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
type Shelf = { at: number };
const m0 = (s: Shelf) => () => { s.at += 1; };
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
