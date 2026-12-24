// The codemod's cost on a large app (#238 item 6): what it does grows with the app, not with its square. A walk of the
// whole project for each exported variable took a 1,000-file app from one minute to four. Counted in work, not in time:
// the nodes visited, the names resolved and the types asked for, on an app and on one four times as large.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type tsTypes from "typescript";
import { describe, expect, it, vi } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const count = vi.hoisted(() => ({ nodes: 0, names: 0, types: 0 }));
// What the codemod asks of TypeScript, counted (what TypeScript does by itself is not).
vi.mock("typescript", async (original) => {
  const { default: ts } = await original<{ default: typeof tsTypes }>();
  const forEachChild: typeof ts.forEachChild = (node, one, many) => {
    count.nodes++;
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
type Runs = { runQuery(ref: unknown, args: object): Promise<any> };
export type QueryCtx = Runs & { db: Reader };
export type MutationCtx = Runs & { db: Reader & { insert(table: string, doc: object): Promise<string> } };
export declare const mutation: (def: { args?: object; handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
`;
const HEAD = `import { mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; _creationTime: number; name: string };
async function sure(ctx: QueryCtx, id: Id): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Error("no item"); return d as Item; }
`;
/** `n` helpers, each of which calls the next one. */
const chain = (n: number) => Array.from({ length: n }, (_, i) => `async function h${i}(ctx: MutationCtx, id: Id): Promise<number> { const d = await sure(ctx, id); return d.name.length${i + 1 < n ? ` + (await h${i + 1}(ctx, id))` : ""}; }\n`).join("");
const handlers = (n: number, builder: string, body: (i: number) => string) => Array.from({ length: n }, (_, i) => `export const f${i} = ${builder}({ args: {}, handler: async (ctx: MutationCtx, { ids, id }: { ids: Id[]; id: Id }) => { ${body(i)} return await h0(ctx, id); } });\n`).join("");
/** `n` handlers that catch a `Promise.all` whose trigger adds to a set on the ctx, and then run the same `n` helpers. */
const caught = (n: number) => `${HEAD}import { customMutation, customCtx } from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
type Run = { names: Set<string> };
const triggers = new Triggers<any, MutationCtx>();
triggers.register("logs", async (ctx, change: { newDoc: { name: string } | null }) => { const run = (ctx as { run?: Run }).run; if (run && change.newDoc) run.names.add(change.newDoc.name); });
const own = customMutation(mutation, customCtx(triggers.wrapDB));
async function tell(ctx: MutationCtx, id: Id) { const d = await sure(ctx, id); await ctx.db.insert("logs", { name: d.name }); }
${chain(n)}${handlers(n, "own", () => "try { await Promise.all(ids.map((x) => tell(ctx, x))); } catch (e) { console.warn(e); }")}`;
/** `n` handlers that catch a load of a memo that they all use, and then write and run the same `n` helpers. */
const memos = (n: number) => `${HEAD}const memos = new WeakMap<object, Map<string, Promise<unknown>>>();
function memoized<T>(ctx: QueryCtx, key: string, load: () => Promise<T>): Promise<T> {
  let memo = memos.get(ctx.db);
  if (!memo) { memo = new Map(); memos.set(ctx.db, memo); }
  const hit = memo.get(key);
  if (hit) return hit as Promise<T>;
  const started = load();
  memo.set(key, started);
  return started;
}
${Array.from({ length: n }, (_, i) => `const known${i} = (ctx: QueryCtx, id: Id) => memoized(ctx, \`item${i}:\${id}\`, async () => (await sure(ctx, id)).name);\n`).join("")}${chain(n)}${handlers(n, "mutation", (i) => `const out: string[] = []; for (const k of ids) { try { out.push(await known${i}(ctx, k)); } catch (e) { out.push((e as Error).message); } } await ctx.db.insert("logs", { name: out.join() });`)}`;

/** The same as `caught`, in an app that gives the ctx to a package in `n` places. */
const given = (n: number) => `import { allows } from "some-limits";\n${caught(n).replaceAll("=> { try {", "=> { if (!allows(ctx)) return 0; try {")}`;
/** `n` helpers that take one member of the ctx, beside `n` objects, casts and calls that might bring another one. */
const parts = (n: number) => `${HEAD}${Array.from({ length: n }, (_, i) => `interface Box${i} { id: Id; at: number }
async function names${i}(ctx: { runQuery: QueryCtx["runQuery"] }, box: Box${i}) { const rows: { name: string }[] = await ctx.runQuery("names", { id: box.id }); return rows.length + box.at; }
`).join("")}${handlers(n, "mutation", (i) => `const box = { ...{ id }, at: ids.length } as Box${i}; const n = await names${i}(ctx, box); if (n > 99) return n;`)}${chain(1)}`;

/** The nodes visited, the names resolved and the types asked for by a run on an app of `n` modules. */
function work(n: number, source?: (n: number) => string): { nodes: number; names: number; types: number; manual: string[]; out: string } {
  const dir = join(TMP, `migrate-scale-${process.pid}-${n}`, "convex");
  mkdirSync(dir, { recursive: true });
  if (source) {
    mkdirSync(join(dir, "_generated"));
    writeFileSync(join(dir, "_generated/server.d.ts"), SERVER);
    mkdirSync(join(dir, "../node_modules/some-limits"), { recursive: true });
    writeFileSync(join(dir, "../node_modules/some-limits/index.d.ts"), "export declare function allows(ctx: unknown): boolean;\n");
    writeFileSync(join(dir, "a.ts"), source(n));
  } else {
    writeFileSync(join(dir, "helpers.ts"), HELPERS);
    for (let i = 0; i < n; i++) writeFileSync(join(dir, `m${i}.ts`), file(i));
  }
  count.nodes = count.names = count.types = 0;
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { ...count, out: r.outputs["a.ts"] ?? "", manual: r.findings.filter((f) => f.severity === "manual").map((f) => f.message) };
  } finally {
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
  it.each<[string, (n: number) => string, RegExp]>([
    ["caught calls, each before the same chain of helpers", caught, /runAll\(/g],
    ["caught calls, in an app that gives the ctx to a package (which stay)", given, /await Promise\.all\(ids\.map/g],
    ["helpers that take one member of the ctx", parts, /\nfunction names\d+\(ctx/g],
    ["loads of one memo that are caught, each before the same chain of helpers", memos, /= mutation\(\{ args: \{\}, handler: \(ctx/g],
  ])("grows with the %s", (_, source, done) => {
    work(1, source);
    const small = work(20, source);
    const large = work(80, source);
    expect(small.out.match(done)?.length).toBeGreaterThanOrEqual(20);
    expect(large.out.match(done)?.length).toBeGreaterThanOrEqual(80);
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });
});
