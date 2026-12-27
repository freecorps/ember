// `ember migrate convex` (#238): caches of Promises and writes of a `Promise.all`, in the shapes that an app of some size
// gives them: a run object that is handed down helpers and may come in an optional argument, a memo kept by `ctx.db`
// whose failed load is caught, writes in a helper that a record of functions holds. Each shape has rows that convert, whose
// output does what the original does (convex-sim.ts), and rows that stay, each with the reason its item gives.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, mutation, internalMutation, type QueryCtx, type MutationCtx } from "./_generated/server";
import { customMutation, customCtx } from "convex-helpers/server/customFunctions";
type Id<T extends string> = string & { __tableName: T };
type Item = { _id: Id<"items">; _creationTime: number; name: string };
type ItemId = Id<"items">;
async function sure(ctx: QueryCtx, id: ItemId): Promise<Item> {
  const d = await ctx.db.get(id);
  if (!d) throw new Error("no item " + id);
  return d as Item;
}
async function log(ctx: MutationCtx, name: string) {
  await ctx.db.insert("logs", { name });
}
`;
const ARGS = "{ ids, id }: { ids: ItemId[]; id: ItemId }";
const f = (body: string, kind = "mutation", name = "f") => `export const ${name} = ${kind}({ handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, ${ARGS}) => {\n  ${body}\n} });\n`;
let seq = 0;
/** The types of the ctx, for what is asked of a row's type. (Without them it is `any`.) */
const TYPED = `type Row = { _id: string; _creationTime: number; name: string };
type Reader = { get(id: string): Promise<Row | null>; query(table: string): { collect(): Promise<Row[]> } };
export type QueryCtx = { db: Reader };
export type MutationCtx = { db: Reader & { insert(table: string, doc: object): Promise<string>; patch(id: string, doc: object): Promise<null>; delete(id: string): Promise<null> } };
export declare const query: (def: { args?: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
export declare const mutation: (def: { args?: object; handler: (ctx: MutationCtx, args: any) => unknown }) => unknown;
export declare const internalMutation: typeof mutation;
`;
function run(source: string, types?: string) {
  const dir = join(TMP, `migrate-cache-shapes-${process.pid}-${seq++}`, "convex");
  const file = join(dir, "a.ts");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, HEAD + source);
  if (types) {
    mkdirSync(join(dir, "_generated"));
    writeFileSync(join(dir, "_generated/server.d.ts"), types);
  }
  writeFileSync(join(dir, "../package.json"), "{}");
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  const out = r.outputs["a.ts"] ?? HEAD + source;
  const said = (is: (x: MigrateResult["findings"][number]) => boolean) => r.findings.filter(is).map((x) => x.message).join("\n");
  return { out, why: said((x) => x.severity === "manual"), review: said((x) => x.severity === "review"), kept: said((x) => x.code === "kept-load") };
}
const builder = Object.assign((def: unknown): unknown => def, { use: (): unknown => builder });
const HELPERS = { "convex-helpers": { asyncMap: async (list: any, f: any) => Promise.all([...(await list)].map(f)) }, "./_generated/server": { query: builder, mutation: builder, internalMutation: builder }, "convex-helpers/server/customFunctions": { customMutation: () => builder, customCtx: builder } };
/** What `go` gives when `Math.random` gives the same numbers, in turn, to each run: one that draws another time, or in another order, answers otherwise. */
function rolled<T>(go: () => T): T {
  let n = 0;
  const random = vi.spyOn(Math, "random").mockImplementation(() => ++n / 1000);
  const back = () => random.mockRestore();
  const r = go();
  if (r instanceof Promise) return r.finally(back) as T;
  back();
  return r;
}
/** What the converted function answers and writes against the original: rows that are there, that are missing, that are asked for twice. */
async function same(source: string, out: string, name = "f", helpers: Record<string, unknown> = HELPERS): Promise<void> {
  const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:a", "items:b"], ["items:x", "items:x", "items:c"], ["items:c", "items:x", "items:a"], []])
    for (const id of ["items:x", "items:b"]) {
      const kept = rolled(() => runEmber(load(out, name, helpers), { ids, id }, rows));
      expect(kept).toEqual(await rolled(() => runConvex(load(HEAD + source, name, helpers), { ids, id }, rows)));
    }
}
/** `f` converts, with nothing left to do but `item`, and is the `same`. */
async function converts(source: string, keeps?: RegExp, helpers?: Record<string, unknown>, item = /^$/, types?: string): Promise<string> {
  const { out, why, kept } = run(source, types);
  expect(why).toMatch(item);
  if (keeps) expect(kept).toMatch(keeps);
  else expect(kept).toBe("");
  expect(out).toMatch(/export const f = \w+\(\{ (args: \{\}, )?handler: (go|\(ctx)/);
  await same(source, out, "f", helpers);
  return out;
}
/** What would answer otherwise as a cache of results, for the reason `why`: it holds what `keep` gives, and does what the original does. */
async function keeps(source: string, why: RegExp): Promise<void> {
  expect(await converts(source, why)).toMatch(/\bkeep\(\(\) => /);
}
/**
 * `f` stays, for the list it has, and the cache converts: Ember refuses to run `f`, where Convex answers, and `g`, which asks
 * the same cache again once a failure is caught, is the `same`.
 */
async function staysAlone(source: string, why: RegExp): Promise<void> {
  const more = `${source}${f('const out: string[] = []; for (const k of [id, ...ids, id]) { try { out.push((await known(ctx, k)).name); } catch (e) { out.push((e as Error).message); } await ctx.db.patch("items:b" as ItemId, { name: "late" }); } return out;', "mutation", "g")}`;
  const { out, why: said } = run(more);
  expect(said).toMatch(why);
  expect(said).not.toMatch(/mutation g stays async/);
  const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:b"], ["items:x", "items:c"]]) {
    expect(await runConvex(load(HEAD + more, "f", HELPERS), { ids, id: "items:b" }, rows)).toHaveProperty("value");
    expect(runEmber(load(out, "f", HELPERS), { ids, id: "items:b" }, rows)).toMatchObject({ error: "AsyncHandler" });
  }
  await same(more, out, "g");
}
/** What stays async, which Ember refuses to run, with an item that says why. */
function stays(source: string, why: RegExp, types?: string): void {
  const r = run(source, types);
  expect(r.why).toMatch(why);
  expect(r.out).toMatch(/export const f = \w+\(\{ (args: \{\}, )?handler: (go|async)/);
}

describe("a run object that is handed down helpers", () => {
  const RUN = `type Run = { items: Map<ItemId, Promise<Item>>; names: string[] };
const newRun = (): Run => ({ items: new Map(), names: [] });
async function itemOf(ctx: MutationCtx, run: Run, id: ItemId) {
  let p = run.items.get(id);
  if (!p) {
    p = sure(ctx, id);
    run.items.set(id, p);
  }
  return await p;
}
async function ship(ctx: MutationCtx, args: { ids: ItemId[]; run?: Run }) {
  const run = args.run ?? newRun();
  for (const k of args.ids) {
    const d = await itemOf(ctx, run, k);
    run.names.push(d.name);
    await ctx.db.patch(k, { name: d.name + "!" });
  }
  return run.names;
}
`;
  const g = (builder: string, handler = "async (ctx: MutationCtx, args: { ids: ItemId[] }) => await ship(ctx, args)") => `export const f = ${builder}({ args: {}, handler: ${handler} });\n`;
  it.each<[string, string]>([
    ["whose helper is given the arguments of a mutation, and may be given a run in them", RUN + g("mutation")],
    ["the same, called by the app with a run too", `${RUN}${g("mutation")}${f("const run = newRun(); await ship(ctx, { ids, run }); return await ship(ctx, { ids: [id], run });", "mutation", "g")}`],
    ["the same, behind a builder that only adds to the ctx", `const own = customMutation(mutation, customCtx(async () => ({ who: "me" })));\n${RUN}${g("own")}`],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source)).toContain("items: Map<ItemId, Item>;");
  });
  it.each<[string, string]>([
    ["where the app calls the mutation's function by itself", `${RUN}${g("mutation")}${f("return await (f as any)(ctx, { ids: [id], run: newRun() });", "mutation", "g")}`],
    ["where the builder adds a run to the arguments", `${RUN}const own = customMutation(mutation, { args: {}, input: async () => ({ ctx: {}, args: { run: newRun() } }) });\n${g("own")}`],
    ["where the arguments are spread by the builder", `${RUN}const more = { run: newRun() };\nconst own = customMutation(mutation, { args: {}, input: async () => ({ ctx: {}, args: { ...more } }) });\n${g("own")}`],
  ])("%s: stays", (_, source) => {
    stays(source, /not every call of which can be followed|outlives a call|was not converted/);
  });
});

describe("a constant that is read by a function that calls itself", () => {
  const SHELVES = `interface Shelf { key: string; of: ReadonlySet<string>; fields: { name: string; unit?: string }[] }
const LIST: Shelf[] = [{ key: "a", of: new Set(["a"]), fields: [{ name: "a", unit: "kg" }] }, { key: "b", of: new Set(["b"]), fields: [{ name: "b" }] }];
const SHELVES: ReadonlyMap<string, Shelf> = new Map(LIST.map((x) => [x.key, x]));
`;
  const Q = f("const d = await ctx.db.get(id) as Item | null; const out: string[] = []; for (const k of ids) out.push(unitOf(((await ctx.db.get(k)) as Item | null)?.name ?? \"a\", SHELVES.get(d?.name ?? \"a\"), 0)); return out;", "query");
  const through = (inner: string, more = "") => `${SHELVES}${more}function unitOf(name: string, shelf: Shelf | undefined, depth: number): string {
  const next = (to: string): string => (depth > 2 ? to : unitOf(to, shelf, depth + 1));
  ${inner}
  return shelf?.fields.find((x) => x.name === name)?.unit ?? (shelf?.of.has(name) ? "each" : next(shelf?.key ?? "a"));
}
${Q}`;
  it.each<[string, string]>([
    ["by a closure", through("")],
    ["by its name", through("if (depth < 1) return unitOf(name, shelf, depth + 1);")],
    ["by another function", through("if (depth < 1) return again(name, shelf, depth);", "function again(name: string, shelf: Shelf | undefined, depth: number): string { return unitOf(name, shelf, depth + 1); }\n")],
  ])("%s: converts", async (_, source) => {
    await converts(source);
  });
  it.each<[string, string]>([
    ["that also writes to it", through('if (shelf && depth > 1) shelf.fields.push({ name, unit: "new" });')],
    ["that writes to it in the closure", through('const put = (to: string): string => { shelf?.fields.push({ name: to }); return next(to); };\n  if (depth === 1) return put(name);')],
    ["and by another that writes to it", through("if (depth < 1) return again(name, shelf, depth);", "function again(name: string, shelf: Shelf | undefined, depth: number): string { if (depth > 1) shelf!.fields.length = 0; return unitOf(name, shelf, depth + 1); }\n")],
    ["and by another that gives it back to who writes to it", through("if (depth < 1) { const s = again(shelf, depth); if (s) s.key = name; }", "function again(shelf: Shelf | undefined, depth: number): Shelf | undefined { return depth > 2 ? shelf : again(shelf, depth + 1); }\n")],
  ])("%s: stays", (_, source) => {
    stays(source, /outlives a call/);
  });
});

const ONE = `const memos = new WeakMap<object, Map<string, Promise<Item>>>();
function known(ctx: QueryCtx, id: ItemId) {
  let memo = memos.get(ctx.db);
  if (!memo) {
    memo = new Map();
    memos.set(ctx.db, memo);
  }
  let hit = memo.get(id);
  if (!hit) {
    hit = sure(ctx, id);
    memo.set(id, hit);
  }
  return hit;
}
`;
const ANY = `const memos = new WeakMap<object, Map<string, Promise<unknown>>>();
function memoized<T>(ctx: QueryCtx, key: string, load: () => Promise<T>): Promise<T> {
  let memo = memos.get(ctx.db);
  if (!memo) {
    memo = new Map();
    memos.set(ctx.db, memo);
  }
  const hit = memo.get(key);
  if (hit) return hit as Promise<T>;
  const started = load();
  memo.set(key, started);
  return started;
}
const known = (ctx: QueryCtx, id: ItemId) => memoized(ctx, "item:" + id, () => sure(ctx, id));
`;

describe("a memo kept by `ctx.db`, whose failed load is caught", () => {
  const NAMES = "const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch (e) { out.push((e as Error).message); } }";
  const all = `async function namesOf(ctx: MutationCtx, ids: ItemId[]) { ${NAMES} return out; }\n`;
  const PUT = 'await ctx.db.insert("items", { name: "new" });';
  const both = (rows: Array<[string, string]>) => rows.flatMap(([name, s]) => [[`${name}, for one table`, ONE + s], [`${name}, for any load`, ANY + s]] as Array<[string, string]>);
  // (It only reads, and nothing that runs from the `catch` on writes what it reads: a second load fails the same way.)
  it.each(both([
    ["in a query", f(`${NAMES} return out;`, "query")],
    ["in a mutation that writes another table after it", f(`${NAMES} await log(ctx, out.join()); ${NAMES.replace("const out: string[] = [];", "")} return out;`)],
    ["in a mutation that wrote the table before it", f(`for (const k of ids) if (await ctx.db.get(k)) await ctx.db.patch(k, { name: "was" }); ${NAMES} return out;`)],
    ["in a helper, whose caller wrote it before", `${all}${f(`${PUT} return [await namesOf(ctx, ids), await namesOf(ctx, ids)];`)}`],
    ["in a helper of a record, whose caller writes another table", `${all}const JOBS = { namesOf };\n${f("const a = await JOBS.namesOf(ctx, ids); await log(ctx, a.join()); return [a, await JOBS.namesOf(ctx, ids)];")}`],
    ["in a mutation that asks after it how much was read", `const enough = async (ctx: MutationCtx) => { if ((await ctx.meta.getTransactionMetrics()).documentsRead.used > 99) throw new Error("too many"); };\n${f(`${NAMES} await enough(ctx); return out;`)}`],
    ["caught nowhere, and the table is written", f(`const d = await known(ctx, id); await ctx.db.patch(id, { name: "x" }); return [d.name, (await known(ctx, id)).name];`)],
  ]))("%s: converts", async (_, source) => {
    expect(await converts(source)).toMatch(/new WeakMap<object, Map<string, (Item|unknown)>>/);
  });
  it.each(both([
    ["written after it", f(`${NAMES} ${PUT} return [out, (await known(ctx, id)).name];`)],
    ["written in the `catch`", f(NAMES.replace("out.push((e as Error).message);", PUT) + " return out;")],
    ["written in the `catch`, by a function of a record", `async function make(ctx: MutationCtx) { ${PUT} }\nconst JOBS = { make };\n${f(NAMES.replace("out.push((e as Error).message);", "await JOBS.make(ctx);") + " return out;")}`],
    ["written in a `finally` on the way", f(`const out: string[] = []; for (const k of ids) { try { try { out.push((await known(ctx, k)).name); } finally { ${PUT} } } catch { out.push("?"); } } return out;`)],
    ["written by the next turn of the loop", f(`const out: string[] = []; for (const k of ids) { await ctx.db.patch(id, { name: k }); try { out.push((await known(ctx, k)).name); } catch { out.push("?"); } } return out;`)],
    ["written by the caller of who catches", `${all}${f(`const a = await namesOf(ctx, ids); ${PUT} return [a, await namesOf(ctx, ids)];`)}`],
    ["written by who calls it through a record", `${all}const JOBS = { namesOf };\n${f(`const a = await JOBS.namesOf(ctx, ids); ${PUT} return [a, await JOBS.namesOf(ctx, ids)];`)}`],
    ["written by who calls a mutation's function by its name", `async function go(ctx: MutationCtx, ${ARGS}) { ${NAMES} return out; }\nexport const g = mutation({ handler: go });\n${f(`const a = await go(ctx, { ids, id }); ${PUT} return [a, await go(ctx, { ids, id })];`)}`],
    ["written by a mutation it calls", `export const make = internalMutation({ handler: async (ctx: MutationCtx) => { ${PUT} } });\n${f(`${NAMES} await ctx.runMutation("a:make" as never, {}); ${NAMES.replace("const out: string[] = [];", "")} return out;`)}`],
  ]))("%s: keeps", async (_, source) => {
    await keeps(source, /in Convex `memos` keeps the failed load and answers the next one that asks with the same error, .* \(it reads a table that \w+ \(a\.ts:\d+\) writes\)/);
  });
  it.each(both([
    ["written by the other elements of a list", f(`const out: string[] = []; await Promise.all(ids.map(async (k) => { try { out.push((await known(ctx, k)).name); } catch { ${PUT} } })); return out;`)],
  ]))("%s: stays, and the cache converts", async (_, source) => {
    await staysAlone(source, /mutation f stays async .* has several, which in Convex go on by turns, and one may write what another one loads/);
  });
});

describe("a failed load that is caught, and may not be the same load the next time", () => {
  const MAYBE = `async function maybe(ctx: QueryCtx, id: ItemId, strict: boolean | number): Promise<Item | null> {
  const d = await ctx.db.get(id);
  if (!d && strict) throw new Error("no " + strict);
  return d as Item | null;
}
`;
  const GIVEN = `${MAYBE}const memos = new WeakMap<object, Map<string, Promise<Item | null>>>();
function known(ctx: QueryCtx, id: ItemId, strict: boolean | number) {
  let memo = memos.get(ctx.db);
  if (!memo) {
    memo = new Map();
    memos.set(ctx.db, memo);
  }
  let hit = memo.get(id);
  if (!hit) {
    hit = maybe(ctx, id, strict);
    memo.set(id, hit);
  }
  return hit;
}
`;
  const FIRST = 'for (const k of ids) if (await ctx.db.get(k)) await ctx.db.patch(k, { name: "was" });';
  const TWICE = 'const out: string[] = []; try { out.push((await known(ctx, id, true))?.name ?? "none"); } catch { out.push("failed"); } out.push((await known(ctx, id, false))?.name ?? "none"); return out;';
  const COUNTED = "let n = 0; const out: string[] = []; for (const k of ids) { n++; try { out.push((await known(ctx, k, n))?.name ?? \"none\"); } catch (e) { out.push((e as Error).message); } } return out;";
  const NAMES = "const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch { out.push(\"?\"); } }";
  const made = (load: string, more = "") => `${MAYBE}${more}${ANY.slice(0, ANY.indexOf("const known"))}${load}\n`;
  /** Of a memo of the call itself, which is a constant of it. */
  const own = (key: string, load: string, before = "", then = "") => MAYBE + f(`${before} const cache = new Map<string, Promise<Item | null>>(); const get = (k: ItemId, strict = true) => { let p = cache.get(${key}); if (!p) { p = ${load}; cache.set(${key}, p); } return p; }; const out: string[] = []; for (const k of ids) { try { out.push((await get(k))?.name ?? "none"); } catch { out.push("?"); } ${then} } return out;`, "query");
  it.each<[string, string, RegExp]>([
    ["what it is given is not in the key, in a map that a helper makes for its caller", `${MAYBE}type Run = { items?: Map<ItemId, Promise<Item | null>> };\nasync function known(ctx: QueryCtx, run: Run, id: ItemId, strict: boolean) { run.items ??= new Map<ItemId, Promise<Item | null>>(); let p = run.items.get(id); if (!p) { p = maybe(ctx, id, strict); run.items.set(id, p); } return await p; }\n${f(TWICE.replaceAll("ctx, id", "ctx, run, id").replace("const out", "const run: Run = {}; const out"), "query")}`, /`strict` \(line \d+\) is not in its key/],
    ["what it is given is not in the key", GIVEN + f(FIRST + TWICE), /`strict` \(line \d+\) is not in its key/],
    ["the same, in a query", GIVEN + f(TWICE, "query"), /`strict` \(line \d+\) is not in its key/],
    ["the same, in a mutation that never writes the table", GIVEN + f(`await log(ctx, "x"); ${TWICE}`), /`strict` \(line \d+\) is not in its key/],
    ["a count is in its error", GIVEN + f(FIRST + COUNTED), /`strict` \(line \d+\) is not in its key/],
    ["it reads what the app puts on the ctx", `async function moded(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d && !(ctx as any).mode) throw new Error("no"); return (d ?? { name: "was" }) as Item; }\n${ONE.replace("sure(ctx, id)", "moded(ctx, id)")}${f(`${FIRST} ${NAMES} (ctx as any).mode = 1; ${NAMES.replace("const out: string[] = [];", "")} return out;`)}`, /it reads what may be changed/],
    ["the same, by a name in brackets", `async function moded(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d && !(ctx as any)["mode"]) throw new Error("no"); return (d ?? { name: "was" }) as Item; }\n${ONE.replace("sure(ctx, id)", "moded(ctx, id)")}${f(`${NAMES} return out;`, "query")}`, /it reads what may be changed/],
    ["two loads have one key", made('const known = (ctx: QueryCtx, id: ItemId) => memoized(ctx, "k", () => maybe(ctx, id, true));') + f("const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k))!.name); } catch { out.push(\"?\"); } } return out;", "query"), /`id` \(line \d+\) is not in its key/],
    ["another load may have its key", made('const known = (ctx: QueryCtx, id: ItemId) => memoized(ctx, "item:" + id, () => sure(ctx, id));\nconst loose = (ctx: QueryCtx, id: ItemId) => memoized(ctx, `item:${id}`, () => maybe(ctx, id, false));') + f(`${NAMES} for (const k of ids) out.push((await loose(ctx, k))?.name ?? "none"); return out;`, "query"), /another load may have its key \(a\.ts:\d+\)/],
    ["its key does not tell two names apart", made('const known = (ctx: QueryCtx, id: ItemId, n: number) => memoized(ctx, "item" + n + id, () => maybe(ctx, id, n));') + f('const out: string[] = []; let n = 0; for (const k of ids) { n += 1; try { out.push((await known(ctx, k, n))?.name ?? "none"); } catch { out.push("?"); } } return out;', "query"), /what its key says is not known/],
    ["an object is written into its key", made('const known = (ctx: QueryCtx, of: { id: ItemId }) => memoized(ctx, "item:" + of, () => sure(ctx, of.id));') + f('const out: string[] = []; for (const id of ids) { try { out.push((await known(ctx, { id })).name); } catch { out.push("?"); } } return out;', "query"), /what its key says is not known|it reads what may be changed/],
    ["a function that it runs has a name from around it", made('const known = (ctx: QueryCtx, id: ItemId, strict: boolean) => { const load = async () => await maybe(ctx, id, strict); return memoized(ctx, "item:" + id, load); };') + f(TWICE, "query"), /`strict` \(line \d+\) is not in its key/],
    ["not in the key of a memo of the call", own("k", "maybe(ctx, k, strict)", "", "try { await get(k, false); } catch { out.push(\"!\"); }"), /`strict` \(line \d+\) is not in its key/],
    ["a variable of the call that changes", own("k", "maybe(ctx, k, n)", "let n = 0;", "n++;"), /it reads what may be changed|`n` \(line \d+\) is not in its key/],
    ["options that change", own("k", "maybe(ctx, k, opts.strict)", "const opts = { strict: true };", "opts.strict = false;"), /it reads what may be changed/],
    ["one of two, by what it is told", own("k", "strict ? sure(ctx, k) : maybe(ctx, k, false)", "", "try { await get(k, false); } catch { out.push(\"!\"); }"), /another load may have its key/],
    ["a random number is in its error", `async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Error("no " + Math.random()); return d as Item; }\n${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}${f(`${NAMES} return out;`, "query")}`, /it has `Math\.random` \(a\.ts:\d+\) in it/],
    ["a random id is in its error", `async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Error("no " + crypto.randomUUID()); return d as Item; }\n${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}${f(`${NAMES} return out;`, "query")}`, /it has `crypto\.randomUUID` \(a\.ts:\d+\) in it/],
  ])("%s: keeps", async (_, source, why) => {
    await keeps(source, why);
  });
  it.each<[string, string]>([
    ["what it is given is the same for all that ask", GIVEN.replace("strict: boolean | number) {", "strict: boolean | number) {").replace("maybe(ctx, id, strict);\n    memo", "maybe(ctx, id, true);\n    memo") + f(TWICE, "query")],
    ["two names are in the key, with a sign between them", made('const known = (ctx: QueryCtx, id: ItemId, n: number) => memoized(ctx, `item:${n}:${id}`, () => maybe(ctx, id, n));') + f("let n = 0; const out: string[] = []; for (const k of ids) { n++; try { out.push((await known(ctx, k, n))?.name ?? \"none\"); } catch (e) { out.push((e as Error).message); } } return out;", "query")],
    ["the key has a name of its own", made('const known = (ctx: QueryCtx, id: ItemId) => { const key = `item:${id}`; return memoized(ctx, key, () => sure(ctx, id)); };') + f(`${NAMES} return out;`, "query")],
    ["other loads have other keys", made('const known = (ctx: QueryCtx, id: ItemId) => memoized(ctx, "item:" + id, () => sure(ctx, id));\nconst loose = (ctx: QueryCtx, id: ItemId) => memoized(ctx, "loose:" + id, () => maybe(ctx, id, false));') + f(`${NAMES} for (const k of ids) out.push((await loose(ctx, k))?.name ?? "none"); return out;`, "query")],
    ["the same load is written twice", made('const known = (ctx: QueryCtx, id: ItemId) => memoized(ctx, "item:" + id, () => sure(ctx, id));\nconst again = (ctx: QueryCtx, one: ItemId) => memoized(ctx, "item:" + one, () => sure(ctx, one));') + f(`${NAMES} for (const k of ids) { try { out.push((await again(ctx, k)).name); } catch { out.push("!"); } } return out;`, "query")],
    ["what the call was given, by a memo of the call", own("k", "maybe(ctx, k, most)", "const most = ids.length;")],
  ])("%s: converts", async (_, source) => {
    await converts(source);
  });
});

describe("the error of a failed load, which is another object when it is loaded again", () => {
  const FIRST = 'for (const k of ids) if (await ctx.db.get(k)) await ctx.db.patch(k, { name: "was" });';
  const names = (then: string, before = "", after = "") => `const out: unknown[] = []; ${before} for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch (e) { ${then} } } ${after} return out;`;
  it.each<[string, string]>([
    ["it is kept", f(FIRST + names("errs.add(e);", "const errs = new Set<unknown>();", "out.push(errs.size);"))],
    ["it is kept, in a query", f(names("errs.add(e);", "const errs = new Set<unknown>();", "out.push(errs.size);"), "query")],
    ["it is compared with the one before", f(FIRST + names("if (e === last) same++; last = e;", "let last: unknown; let same = 0;", "out.push(same);"))],
    ["it is written to", f(FIRST + names('(e as Error).message += "!"; out.push((e as Error).message);'))],
    ["it is written to where it is thrown again", f(names("out.push((e as Error).message);").replace("out.push((await known(ctx, k)).name);", 'try { out.push((await known(ctx, k)).name); } catch (x) { (x as Error).message += "!"; throw x; }'), "query")],
    ["a member of it is an object", f(names("const d = (e as any).data; out.push(d === last); last = d;", "let last: unknown;"), "query")],
    ["its stack is read", f(names("out.push((e as Error).stack!.length > 0);"), "query")],
    ["it is taken apart", f(names("out.push(message);").replace("catch (e)", "catch ({ message })"), "query")],
    ["it is kept in a name, and handed on after the `try`", f(names("shown = e;", "let shown: unknown; const errs = new Set<unknown>();", "").replace("shown = e; } }", "shown = e; } out.push(errs.has(shown)); errs.add(shown); }"), "query")],
    ["the same, where another one threw it again", f(names("shown = e;", "let shown: unknown; const errs = new Set<unknown>();", "").replace("out.push((await known(ctx, k)).name);", 'try { out.push((await known(ctx, k)).name); } catch (x) { console.warn("no", x); throw x; }').replace("shown = e; } }", "shown = e; } out.push(errs.has(shown)); errs.add(shown); }"), "query")],
    ["the same, in who calls who throws it again", `async function one(ctx: QueryCtx, id: ItemId) { try { return (await known(ctx, id)).name; } catch (x) { if (x instanceof Error) console.warn("no", x.message); throw x; } }\n${f(names("shown = e;", "let shown: unknown; const errs = new Set<unknown>();", "").replace("(await known(ctx, k)).name", "await one(ctx, k)").replace("shown = e; } }", "shown = e; } out.push(errs.has(shown)); errs.add(shown); }"), "query")}`],
    ["the same, in who calls it", `async function one(ctx: QueryCtx, id: ItemId) { return (await known(ctx, id)).name; }\n${f(names("shown = e;", "let shown: unknown; const errs = new Set<unknown>();", "").replace("(await known(ctx, k)).name", "await one(ctx, k)").replace("shown = e; } }", "shown = e; } out.push(errs.has(shown)); errs.add(shown); }"), "query")}`],
    ["a handler keeps it", f("const errs = new Set<unknown>(); for (const k of ids) await known(ctx, k).catch((e) => void errs.add(e)); return errs.size;", "query")],
  ])("%s: keeps", async (_, source) => {
    await keeps(ONE + source, /at a\.ts:\d+ more is done with the error than to read its message/);
  });
  it("it is handed on, to what outlives the call: stays", () => {
    stays(ONE + `const seen = new WeakSet<object>();\nfunction isNew(e: unknown) { const was = seen.has(e as object); seen.add(e as object); return !was; }\n${f(names("out.push(isNew(e));"), "query")}`, /`seen` outlives a call/);
  });
  it.each<[string, string]>([
    ["it is logged", names('console.log("failed", { e }, e); out.push("?");')],
    ["it is asked what it is", names('if (!(e instanceof Error)) throw e; out.push(e.message.includes("items:x") ? e.message : "other");')],
    ["its text is taken", names("out.push(e instanceof Error ? e.message : String(e));")],
  ])("%s: converts", async (_, body) => {
    await converts(ONE + f(body, "query"));
    await converts(ONE + f(FIRST + body));
  });
});

describe("what a mutation writes, that does not run once the load has failed", () => {
  const one = (body: string) => ONE + f(body);
  it.each<[string, string]>([
    ["after a `catch` that ends the call", one('let d: Item; try { d = await known(ctx, id); } catch { return "missing"; } await ctx.db.patch(id, { name: "x" }); return [d.name, (await known(ctx, id)).name];')],
    ["on the other side of an `if`", one('if (ids.length > 2) { try { return (await known(ctx, id)).name; } catch { return "?"; } } else { await ctx.db.insert("items", { name: "new" }); return 1; }')],
    ["the same, where the call goes on", one('const out: string[] = []; if (ids.length > 2) { try { out.push((await known(ctx, id)).name); } catch { out.push("?"); } } else { await ctx.db.insert("items", { name: "new" }); } return out;')],
  ])("%s: converts", async (_, source) => {
    await converts(source);
  });
  it.each<[string, string]>([
    ["in the `finally` around a `catch` that ends the call", `async function one(ctx: MutationCtx, id: ItemId) { try { try { return (await known(ctx, id)).name; } catch { return "?"; } } finally { await ctx.db.insert("items", { name: "new" }); } }\n${f("return [await one(ctx, id), await one(ctx, id)];")}`],
    ["after a `catch` that ends the call, whose own failure another one gets", `function check(n: number) { if (n) throw new Error("no"); }\n${f('const out: string[] = []; try { try { out.push((await known(ctx, id)).name); } catch { check(ids.length); return ["?"]; } } catch { out.push("!"); } await ctx.db.insert("items", { name: "new" }); try { out.push((await known(ctx, id)).name); } catch { out.push("?"); } return out;')}`],
    ["after a `catch` that may go on to the next turn", f('for (const k of ids) { try { await known(ctx, k); } catch { if (k === id) continue; return "?"; } } await ctx.db.insert("items", { name: "new" }); return 1;')],
    ["by the caller of who ends in the `catch`", `async function one(ctx: MutationCtx, id: ItemId) { try { return (await known(ctx, id)).name; } catch { return "?"; } }\n${f('const a = await one(ctx, id); await ctx.db.insert("items", { name: "new" }); return [a, await one(ctx, id)];')}`],
    ["in a loop around both sides of an `if`", f('const out: string[] = []; for (const k of ids) { if (k === id) { try { out.push((await known(ctx, k)).name); } catch { out.push("?"); } } else { await ctx.db.insert("items", { name: "new" }); } } return out;')],
    ["by a literal id", f('const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch { out.push("?"); } await ctx.db.patch("items:a" as ItemId, { name: "x" }); } return out;')],
    ["in a `catch` that throws it again, inside the one that ends it", f('const out: string[] = []; try { try { out.push((await known(ctx, id)).name); } catch (e) { await ctx.db.insert("items", { name: "new" }); throw e; } } catch { out.push("?"); } return out;')],
  ])("%s: keeps", async (_, source) => {
    await keeps(ONE + source, /it reads a table that \w+ \(a\.ts:\d+\) writes/);
  });
  it.each<[string, string, RegExp]>([
    ["before the load, by the next element of a list", f('const out: string[] = []; await Promise.all(ids.map(async (k) => { if (k !== id) await ctx.db.patch(id, { name: k }); try { out.push((await known(ctx, id)).name); } catch { out.push("?"); } })); return out;'), /mutation f stays async .* has several, which in Convex go on by turns/],
    ["before the load, by the next element that a function is given, by its name", f('const out: string[] = []; async function one(k: ItemId) { if (k !== id) await ctx.db.insert("items", { name: k }); try { out.push((await known(ctx, id)).name); } catch { out.push("?"); } } await Promise.all(ids.map(one)); return out;'), /mutation f stays async .* has several, which in Convex go on by turns/],
    ["before the load, by the next element that a function of a record is given", f('const out: string[] = []; async function one(k: ItemId) { if (k !== id) await ctx.db.insert("items", { name: k }); try { out.push((await known(ctx, id)).name); } catch { out.push("?"); } } const JOBS = { one }; await Promise.all(ids.map(JOBS.one)); return out;'), /mutation f stays async .* has several, which in Convex go on by turns/],
    ["before the load, by the next element that a function of a `Map` is given", f('const out: string[] = []; async function one(k: ItemId) { if (k !== id) await ctx.db.insert("items", { name: k }); try { out.push((await known(ctx, id)).name); } catch { out.push("?"); } } const JOBS = new Map([["one", one]]); await Promise.all(ids.map(JOBS.get("one")!)); return out;'), /mutation f stays async .*`JOBS\.get\("one"\)!` is not a function the analysis can see/],
  ])("%s: stays, and the cache converts", async (_, source, why) => {
    await staysAlone(ONE + source, why);
  });
  it("by who calls a query's function, a method of a class: stays", () => {
    const go = `class Shop { static async go(ctx: QueryCtx, ${ARGS}) { const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch { out.push("?"); } } return out; } }\nexport const g = query({ handler: Shop.go });\n`;
    stays(ONE + go + f('const a = await Shop.go(ctx, { ids, id }); await ctx.db.insert("items", { name: "new" }); return [a, await Shop.go(ctx, { ids, id })];'), /what else runs with it is not known/);
  });
});

describe("a `Promise.all` of writes in a helper that is not only called by its name", () => {
  const ALL = `async function wipe(ctx: MutationCtx, ids: ItemId[]) {\n  await Promise.all(ids.map((x) => ctx.db.delete(x)));\n}\n`;
  it.each<[string, string, boolean]>([
    ["a record of functions", `${ALL}const JOBS = { wipe };\n${f("await JOBS.wipe(ctx, ids); return 1;")}`, false],
    ["an exported record", `${ALL}export const JOBS = { wipe };\n${f("await JOBS.wipe(ctx, ids); return 1;")}`, false],
    ["the function of a mutation, by its name", `${ALL}async function go(ctx: MutationCtx, ${ARGS}) { await wipe(ctx, ids); return id; }\nexport const f = mutation({ handler: go });\n`, false],
    ["the same, called by another too", `${ALL}async function go(ctx: MutationCtx, ${ARGS}) { await wipe(ctx, ids); return id; }\nexport const g = mutation({ handler: go });\n${f("return await go(ctx, { ids, id });")}`, false],
    ["a record, caught where it is called", `${ALL}const JOBS = { wipe };\n${f("try { await JOBS.wipe(ctx, ids); } catch { return 0; } return 1;")}`, true],
    ["a record, caught where one of two calls is", `${ALL}const JOBS = { wipe };\n${f("await JOBS.wipe(ctx, ids); return 1;", "mutation", "g")}${f("try { await JOBS.wipe(ctx, ids); } catch { return 0; } return 1;")}`, true],
  ])("%s: converts", async (_, source, isCaught) => {
    const out = await converts(source);
    expect(out.includes("runAll(ids.map((x) => () => ctx.db.delete(x)))")).toBe(isCaught);
  });
  // (`runAll` starts what it is given, and these have started: it converts only where no `catch` is on the way.)
  const HELD = `async function wipe(ctx: MutationCtx, ids: ItemId[]) {\n  const all = ids.map((x) => ctx.db.delete(x));\n  await Promise.all(all);\n  return ids.length;\n}\n`;
  it("a list that is made before: converts, for nothing catches it", async () => {
    expect(await converts(`${HELD}const JOBS = { wipe };\n${f("return await JOBS.wipe(ctx, ids);")}`)).not.toContain("runAll");
  });
  it.each<[string, string, RegExp]>([
    ["caught where the record is called", `const JOBS = { wipe };\n${f("try { return await JOBS.wipe(ctx, ids); } catch { return 0; }")}`, /`Promise\.all\(.*, whose failure is caught at a\.ts:\d+/],
    ["caught in the caller of who calls the record", `const JOBS = { wipe };\nasync function all(ctx: MutationCtx, ids: ItemId[]) { return await JOBS.wipe(ctx, ids); }\n${f("try { return await all(ctx, ids); } catch { return 0; }")}`, /`Promise\.all\(.*, whose failure is caught at a\.ts:\d+/],
    ["a record that goes where it is not seen", `import { start } from "some-lib";\nconst JOBS = { wipe };\nstart(JOBS);\n${f("return await JOBS.wipe(ctx, ids);")}`, /`Promise\.all\(.*, whose failure may be caught at a\.ts:\d+/],
  ])("%s: stays", (_, source, why) => {
    stays(HELD + source, why);
  });
  it("in a trigger that a record holds: stays, for what catches the write that wakes it is not on its way", () => {
    const r = run(`${HELD}import { Triggers } from "convex-helpers/server/triggers";\nconst triggers = new Triggers<any, any>();\nasync function onItem(ctx: MutationCtx, change: any) { await wipe(ctx, change.newDoc?.ids ?? []); }\nconst ON = { item: onItem };\ntriggers.register("items", ON.item);\nconst own = customMutation(mutation, customCtx(triggers.wrapDB));\nexport const f = own({ handler: async (ctx: MutationCtx, ${ARGS}) => { try { await ctx.db.insert("items", { name: "x" }); } catch { return 0; } return 1; } });\n`);
    expect(r.why).toMatch(/whose failure may be caught at a\.ts:\d+ while the mutation goes on/);
    expect(r.out).toContain("async function wipe(");
  });
});

describe("a cache in an object that has functions beside it, which are not all seen", () => {
  // (What `pick` gives is not followed: only what the app has of functions with a `this` tells what `desk.count()` may be.)
  const DESK = (count: string, more = "") => `type Desk = { count: () => number; items: Map<ItemId, Promise<Item>> };
const pick = <T>(x: T): T => [x].pop()!;
${more}const newDesk = (n: number): Desk => ({ count: pick<any>(${count}), items: new Map() });
async function itemOf(ctx: MutationCtx, desk: Desk, id: ItemId) {
  let p = desk.items.get(id);
  if (!p) desk.items.set(id, (p = sure(ctx, id)));
  return (await p).name + desk.count();
}
${f("const desk = newDesk(ids.length);\n  const out: unknown[] = [];\n  for (const k of ids) out.push(await itemOf(ctx, desk, k), desk.count());\n  return out;")}`;
  const COUNT = "[...this.items.values()].filter((p: any) => p instanceof Promise).length";
  it.each<[string, string]>([
    ["where the app has no `this`", DESK("() => n")],
    ["where only a class of its own says `this`, whose methods are called on it", DESK("() => n + room.seats()", "class Room { n = 1; seats() { return this.n; } }\nconst room = new Room();\n")],
    ["where a class that extends `Error` says it, and what the language has is asked by its prototype", DESK("() => (has(\"a\") ? n : n + new Lost(\"x\").kind.length)", 'class Lost extends Error { kind: string; constructor(m: string) { super(m); this.name = "Lost"; this.kind = m; } }\nconst TOOLS = { a: 1 };\nconst has = (name: string) => Object.prototype.hasOwnProperty.call(TOOLS, name) && Array.prototype.slice.call([1]).length === 1;\n')],
    ["where a member that is no function has the name of its method", DESK("() => n + room.seats() + at.seats", "class Room { items = new Map(); seats() { return this.items.size; } }\nconst room = new Room();\nconst at = { seats: 1 };\n")],
    ["where a method that is taken off its object asks for no cache", DESK("() => n + seats.length", "class Room { n = 1; seats() { return this.n; } }\nconst { seats } = new Room();\n")],
    ["where a value of any type is read by its index", DESK("() => n + room.seats() + LIST[n]", "class Room { items = new Map(); seats() { return this.items.size; } }\nconst room = new Room();\nconst LIST: any = [1, 2, 3, 4, 5, 6, 7];\n")],
    ["where an arrow function in a method of a class says it", DESK("() => n + room.seats()", "class Room { n = [1]; seats() { return this.n.map((x) => x + this.n.length)[0]!; } }\nconst room = new Room();\n")],
  ])("%s: converts", async (_, source) => void expect(await converts(source)).toContain("items: Map<ItemId, Item>"));
  it.each<[string, string]>([
    ["where a function says `this`", DESK("count", `function count(this: any) { return ${COUNT}; }\n`)],
    ["where a function expression does", DESK(`function (this: any) { return ${COUNT}; }`)],
    ["where a method of an object does, which is taken off it", DESK("ROOM.count", `const ROOM: any = { count() { return ${COUNT}; } };\n`)],
    ["where a method of a class is taken off its object", DESK("new Room().count", `class Room { items = new Map(); count() { return ${COUNT}; } }\n`)],
    ["the same, by a quoted name", DESK('new Room()["count"]', `class Room { items = new Map(); count() { return ${COUNT}; } }\n`)],
    ["the same, by a pattern", DESK("count", `class Room { items = new Map(); count() { return ${COUNT}; } }\nconst { count } = new Room();\n`)],
    ["the same, by a name that is worked out", DESK("(new Room() as any)[KEY]", `class Room { items = new Map(); count() { return ${COUNT}; } }\nconst KEY = ["count"].join("");\n`)],
    ["the same, by a pattern with such a name", DESK("count", `class Room { items = new Map(); count() { return ${COUNT}; } }\nconst KEY = ["count"].join("") as "count";\nconst { [KEY]: count } = new Room();\n`)],
    ["where a method of a class is taken off its prototype", DESK("Object.values(Object.getOwnPropertyDescriptors(Room.prototype))[1]!.value", `class Room { items = new Map(); count() { return ${COUNT}; } }\n`)],
    ["where one is taken off by a value of any type", DESK("(new Room() as any).count", `class Room { items = new Map(); count() { return ${COUNT}; } }\n`)],
    ["where one is, off the prototype of an object", DESK('(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(new Room()), "count") as any).value', `class Room { items = new Map(); count() { return ${COUNT}; } }\n`)],
    ["where one is, off a class that has a name of the language", DESK("Object.prototype.count", `class Object { items = new Map(); count() { return ${COUNT}; } }\n`)],
    ["where one hands `this` on", DESK("new Room().count", `class Room { items = new Map(); count() { return sizeOf(this); } }\nconst sizeOf = (o: any) => [...o.items.values()].filter((p: any) => p instanceof Promise).length;\n`)],
    ["where one asks by a name that is worked out", DESK("new Room().count", `class Room { items = new Map(); count() { return ${COUNT.replace("this.items", '(this as any)[["items"].join("")]')}; } }\n`)],
    ["where a function in a method of a class says it", DESK("new Room().of()", `class Room { of() { return function (this: any) { return ${COUNT}; }; } }\n`)],
    ["where a field of a class is a function that says it", DESK("new Room().of", `class Room { of = function (this: any) { return ${COUNT}; }; }\n`)],
    ["where a getter of a class gives one that is bound to nothing", DESK("new Room().count", `class Room { get of() { return this.count; } items = new Map(); count() { return ${COUNT}; } }\n`)],
  ])("%s: stays", (_, source) => stays(source, /`desk\.count\(\)` \(a\.ts:\d+\) uses it where the analysis does not look/));
});

describe("a function that keeps the load it is given, which finds what it asks in a record", () => {
  const KEPT = `function kept(cache: Map<string, Promise<boolean>>, key: string, read: () => Promise<boolean>): Promise<boolean> {
  const hit = cache.get(key);
  if (hit) return hit;
  const pending = read();
  cache.set(key, pending);
  return pending;
}
`;
  const RULES = "type Kind = \"named\" | \"known\";\nconst RULES = { named: (d: Item | null) => !!d && d.name !== \"c\", known: (d: Item | null) => d !== null };\n";
  const LOADS = "const LOADS = { named: async (ctx: QueryCtx, id: ItemId) => { const d = (await ctx.db.get(id)) as Item | null; return !!d && d.name !== \"c\"; }, known: async (ctx: QueryCtx, id: ItemId) => (await ctx.db.get(id)) !== null };\n";
  const PICK = `async function isOpen(ctx: QueryCtx, id: ItemId, kind: Kind) { const d = (await ctx.db.get(id)) as Item | null; return RULES[kind](d); }\n`;
  // (All of them start, and are waited for together, in a mutation that writes elsewhere.)
  const USE = (load = "isOpen(ctx, id, id === ids[0] ? \"named\" : \"known\")") => `async function openOnes(ctx: QueryCtx, ids: ItemId[], cache: Map<string, Promise<boolean>>) {
  const open = await Promise.all(ids.map((id) => kept(cache, id, () => ${load})));
  return ids.filter((_, i) => open[i]);
}
${f('const cache = new Map<string, Promise<boolean>>();\n  const first = await openOnes(ctx, ids, cache);\n  await log(ctx, "x");\n  return [first, await openOnes(ctx, ids, cache)];')}`;
  const BY_LOAD = USE("LOADS[id === ids[0] ? \"named\" : \"known\"](ctx, id)");
  it.each<[string, string]>([
    ["by a key, of functions that look at a row", KEPT + RULES + PICK + USE()],
    ["the same, of the loads", KEPT + LOADS + BY_LOAD],
    ["the same, one of which writes before it waits for anything", KEPT + LOADS.replace("async (ctx: QueryCtx, id: ItemId) => (await ctx.db.get(id)) !== null", "async (ctx: QueryCtx, id: ItemId) => { await log(ctx as MutationCtx, id); return true; }") + BY_LOAD],
  ])("%s: converts", async (_, source) => void expect(await converts(source)).toContain("function kept(cache: Map<string, boolean>, key: string, read: () => boolean): boolean {"));
  it.each<[string, string, RegExp]>([
    ["one of which counts what it has seen", KEPT + RULES.replace("known: (d: Item | null) => d !== null", "known: (d: Item | null) => { seen.push(d); return d !== null; }").replace("const RULES", "const seen: unknown[] = [];\nconst RULES") + PICK + USE(), /`seen` \(a\.ts:\d+\), which outlives a call/],
    ["one that is not seen", KEPT + RULES + "const LAST = [RULES.known].pop()!;\n" + PICK.replace("return RULES[kind](d)", "return LAST(d)") + USE(), /it changes something, or may: what `LAST\(d\)` \(a\.ts:\d+\) does is not known/],
    ["which is given another later", 'import { action } from "./_generated/server";\n' + KEPT + RULES + "export const swap = (by: any) => { (RULES as any)[by.kind] = by.rule; };\nexport const swapped = action({ args: {}, handler: async (_ctx: any, by: any) => swap(by) });\n" + PICK + USE(), /`RULES` \(a\.ts:\d+\), which outlives a call/],
    ["which is given another by a function that nothing deployed names", KEPT + RULES + "export const swap = (by: any) => { (RULES as any)[by.kind] = by.rule; };\n" + PICK + USE(), /what `RULES\[kind\]\(d\)` \(a\.ts:\d+\) does is not known/],
    ["which a package makes", KEPT + RULES.replace(/const RULES = .*\n/, "").concat('import { RULES } from "some-rules";\n') + PICK + USE(), /RULES\[kind\]\(d\)/],
  ])("%s: stays", (_, source, why) => stays(source, why));
});

describe("an object of loads, each kept by a function that is given it", () => {
  // (`items` may hold `null` or a load that fails, by `id`; `logs` is read again after a write.)
  const ONCE = "const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };\n";
  const TYPE = "type Shown = { rows: Map<string, Promise<boolean>> };\ntype Desk = { items: () => Promise<Item[]>; logs: () => Promise<Named[]>; shown: Shown };\ntype Named = { _id: string; name: string };\nconst NONE: Named[] = [];\n";
  const LOADS = `const newShown = (): Shown => ({ rows: new Map() });
async function itemsOf(ctx: QueryCtx) { return (await ctx.db.query("items").collect()) as Item[]; }
async function logsOf(ctx: QueryCtx) { return (await ctx.db.query("logs").collect()) as Named[]; }
async function open(ctx: QueryCtx, id: ItemId) { const d = await ctx.db.get(id); return d !== null; }
function isShown(ctx: QueryCtx, id: ItemId, o: { cache: Shown }): Promise<boolean> {
  const hit = o.cache.rows.get(id);
  if (hit) return hit;
  const p = open(ctx, id);
  o.cache.rows.set(id, p);
  return p;
}
`;
  const BACK = "{ items: once(async () => await itemsOf(ctx)), logs: once(async () => (ids.length ? await logsOf(ctx) : NONE)), shown: newShown() }";
  const DESK = (back = BACK, before = ONCE, top = "") => `${TYPE}${top}${LOADS}function newDesk(ctx: QueryCtx, ids: ItemId[]): Desk {\n  ${before}  return ${back};\n}\n`;
  const HELP = `async function namesOf(ctx: QueryCtx, desk: Desk) {
  const out: string[] = [];
  for (const d of await desk.items()) if (await isShown(ctx, d._id, { cache: desk.shown })) out.push(d.name);
  return [...out, (await desk.logs()).length];
}
`;
  const USE = "const desk = newDesk(ctx, ids);\n  const first = await namesOf(ctx, desk);\n  await log(ctx, \"new\");\n  for (const k of ids) if (await isShown(ctx, k, { cache: desk.shown })) await ctx.db.patch(k, { name: \"other\" });\n  const [items, logs] = await Promise.all([desk.items(), desk.logs()]);\n  return [first, items.map((d) => d.name), logs.length, await namesOf(ctx, desk)];";
  it.each<[string, string]>([
    ["in an object with a cache, in handlers and in helpers", `${DESK()}${HELP}${f(USE)}`],
    ["the same, by a function at module level", `${DESK(BACK, "", ONCE)}${HELP}${f(USE)}`],
    ["the same, declared as a function", `${DESK(BACK, "", "function once<T>(load: () => Promise<T>) { let p: Promise<T> | undefined; return () => (p ??= load()); }\n")}${HELP}${f(USE)}`],
    ["the same, which asks with an `if`", `${DESK(BACK, "const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => { if (!p) p = load(); return p; }; };\n")}${HELP}${f(USE)}`],
    ["whose load gives back the Promise of another", `${DESK(BACK.replace("async () => await itemsOf(ctx)", "() => itemsOf(ctx)").replace("async () => (ids.length ? await logsOf(ctx) : NONE)", "() => logsOf(ctx)"))}${HELP}${f(USE)}`],
    ["which is not kept", `${DESK(BACK, "const once = <T>(load: () => Promise<T>) => () => load();\n")}${HELP}${f(USE)}`],
    ["written out, each with a variable of its own", `${DESK("{ items: () => (a ??= itemsOf(ctx)), logs: () => (b ??= logsOf(ctx)), shown: newShown() }", "let a: Promise<Item[]> | undefined;\n  let b: Promise<Named[]> | undefined;\n")}${HELP}${f(USE)}`],
    ["taken out of the object in a helper", `${DESK()}${HELP.replace("desk: Desk", "{ items, logs, shown }: Desk").replaceAll("desk.", "")}${f(USE)}`],
    ["of an object in another", `${DESK()}${HELP.replace("desk: Desk", "{ desk }: { desk: Desk }")}${f(USE.replaceAll("namesOf(ctx, desk)", "namesOf(ctx, { desk })"))}`],
    ["made by the helper where it is not given", `${DESK()}${HELP.replace("desk: Desk)", "o: { desk?: Desk }): Promise<any[]>").replace("const out", "const desk = o.desk ?? newDesk(ctx, []);\n  const out")}${f(USE.replaceAll("namesOf(ctx, desk)", "namesOf(ctx, ids.length ? { desk } : {})"))}`],
    ["which may be missing, and of a part of its type", `${DESK()}${HELP.replace("desk: Desk)", "desk?: Pick<Desk, \"items\" | \"logs\" | \"shown\">)").replace("const out", "if (!desk) return [];\n  const out")}${f(USE)}`],
    ["handed on by a helper that calls itself", `${DESK()}${HELP.replace("(ctx: QueryCtx, desk: Desk)", "(ctx: QueryCtx, desk: Desk, again = 1): Promise<any[]>").replace("const out", "if (again) return await namesOf(ctx, desk, again - 1);\n  const out")}${f(USE)}`],
    ["one of two objects", `${DESK()}${HELP}${f(USE.replace("const desk = newDesk(ctx, ids);", "const [a, b] = [newDesk(ctx, ids), newDesk(ctx, [])];\n  const desk = ids.length ? a : b;"))}`],
    ["whose loads share the cache", `${DESK(BACK.replace("shown: newShown()", "shown").replace("await logsOf(ctx)", "((await isShown(ctx, ids[0]!, { cache: shown })) ? await logsOf(ctx) : NONE)"), `${ONCE}  const shown = newShown();\n`)}${HELP}${f(USE)}`],
    ["whose load gives `undefined`, which counts as loaded", `type Desk = { last: () => Promise<string | undefined> };
${ONCE}async function lastOf(ctx: QueryCtx) { const d = (await ctx.db.query("logs").first()) as { name: string } | null; return d?.name; }
const newDesk = (ctx: QueryCtx): Desk => ({ last: once(async () => await lastOf(ctx)) });
async function told(desk: Desk) { return (await desk.last()) ?? "none"; }
${f('const desk = newDesk(ctx);\n  const first = await told(desk);\n  await log(ctx, "new");\n  return [first, await told(desk), ids.length];')}`],
    ["whose load gives `null`, which counts as loaded", `type Desk = { last: () => Promise<{ name: string } | null> };
${ONCE}async function lastOf(ctx: QueryCtx) { return (await ctx.db.query("logs").first()) as { name: string } | null; }
const newDesk = (ctx: QueryCtx): Desk => ({ last: once(async () => await lastOf(ctx)) });
async function told(desk: Desk) { return (await desk.last())?.name ?? "none"; }
${f('const desk = newDesk(ctx);\n  const first = await told(desk);\n  await log(ctx, "new");\n  return [first, await told(desk), ids.length];')}`],
    ["whose load gives 0, which counts as loaded", `type Desk = { count: () => Promise<number> };
${ONCE}const newDesk = (ctx: QueryCtx): Desk => ({ count: once(async (): Promise<number> => (await ctx.db.query("logs").collect()).length) });
async function told(desk: Desk) { return await desk.count(); }
${f('const desk = newDesk(ctx);\n  const first = await told(desk);\n  await log(ctx, "new");\n  return [first, await told(desk), ids.length];')}`],
  ])("%s: converts", async (_, source) => void expect(await converts(source)).not.toMatch(/Promise/));
  const LOADS_AT = `const once = <T>(load: (ctx: QueryCtx) => Promise<T>) => { let p: Promise<T> | undefined; return (ctx: QueryCtx) => (p ??= load(ctx)); };
async function itemsOf(ctx: QueryCtx) { return (await ctx.db.query("items").collect()) as Item[]; }
const ALL = once(itemsOf);
`;
  const OTHER = "const other = async (): Promise<Item[]> => { await new Promise((r) => setTimeout(r, 1)); return []; };\n";
  it.each<[string, string, RegExp]>([
    ["that one keeps for all calls", `${LOADS_AT}${f("return [(await ALL(ctx)).length, ids.length];")}`, /`p` \(a\.ts:\d+\), (which outlives a call|a Promise kept)|lives as long as the isolate|outlives a call/],
    ["given a load that waits for something else", `${OTHER}${DESK(BACK.replace("async () => await itemsOf(ctx)", "other"))}${HELP}${f(USE)}`, /`other` \(a\.ts:\d+\), an async function/],
    ["given such a load as the module loads, where what it gives has a `ctx` of its own", `${OTHER}const again = (load: () => Promise<Item[]>) => async (_ctx: QueryCtx) => [...(await load()), ...(await load())];\nconst both = again(other);\n${f("return [(await both(ctx)).length, ids.length];")}`, /gives, made at a\.ts:\d+ by `again`, its callback `other` \(a\.ts:\d+\), an async function/],
    ["the same, as a member of an object", `${OTHER}const again = (load: () => Promise<Item[]>) => async (_ctx: QueryCtx) => [...(await load()), ...(await load())];\nconst BOTH = { items: again(other) };\n${f("return [(await BOTH.items(ctx)).length, ids.length];")}`, /gives, made at a\.ts:\d+ by `again`, its callback `other` \(a\.ts:\d+\), an async function/],
    ["where one of two objects has such a load", `${OTHER}${DESK()}${HELP}${f(USE.replace("const desk = newDesk(ctx, ids);", "const desk: Desk = ids.length ? newDesk(ctx, ids) : { ...newDesk(ctx, ids), items: other };"))}`, /`other` \(a\.ts:\d+\), an async function/],
    ["where a call gives a helper another object", `${OTHER}${DESK()}${HELP}${f(USE.replace("return [", "await namesOf(ctx, { ...desk, items: other });\n  return ["))}`, /`other` \(a\.ts:\d+\), an async function/],
    ["set to another one later", `${OTHER}${DESK()}${HELP}${f(USE.replace("const first", "if (!ids.length) desk.items = other;\n  const first"))}`, /`desk\.items\(\)`, a Promise/],
    ["set to another one in a helper", `${OTHER}${DESK()}function quiet(d: Desk) { d.items = other; }\n${HELP}${f(USE.replace("const first", "if (!ids.length) quiet(desk);\n  const first"))}`, /`desk\.items\(\)`, a Promise/],
    ["set to another one with `Object.assign`", `${OTHER}${DESK()}${HELP}${f(USE.replace("const first", "if (!ids.length) Object.assign(desk, { items: other });\n  const first"))}`, /`desk\.items\(\)`, a Promise|where the analysis does not look/],
    ["set to another one by a method of the object", `${OTHER}${DESK(BACK.replace("shown: newShown()", "shown: newShown(), quiet() { this.items = other; }")).replace("shown: Shown };", "shown: Shown; quiet(): void };")}${HELP}${f(USE.replace("const first", "if (!ids.length) desk.quiet();\n  const first"))}`, /`desk\.items\(\)`, a Promise|where the analysis does not look/],
    ["in an object that a package is given", `import { log as send } from "./other";\n${DESK()}${HELP}${f(USE.replace("const first", "send(desk);\n  const first"))}`, /`desk\.items\(\)`, a Promise|where the analysis does not look/],
    ["by a function that is given its load in a way that is not seen", `${DESK(BACK.replace("once(async () => await itemsOf(ctx))", "[once].pop()!(async () => await itemsOf(ctx))"))}${HELP}${f(USE)}`, /a Promise|not every call/],
    ["by a function that puts another in the place of its load", `${OTHER}${DESK(BACK, "const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; if (!ids.length) load = other as any; return () => (p ??= load()); };\n")}${HELP}${f(USE)}`, /./],
    ["whose failure is caught, and which is asked for again", `type Desk = { one: () => Promise<Item> };
${ONCE}const newDesk = (ctx: QueryCtx, id: ItemId): Desk => ({ one: once(async () => await sure(ctx, id)) });
async function told(desk: Desk) { try { return (await desk.one()).name; } catch (e) { return e; } }
${f("const desk = newDesk(ctx, id);\n  const first = await told(desk);\n  return [first === (await told(desk)), ids.length];")}`, /caught/],
    ["whose failure is caught, which gives back the Promise of another, and which is asked for again", `type Desk = { one: () => Promise<Item> };
${ONCE}const newDesk = (ctx: QueryCtx, id: ItemId): Desk => ({ one: once(() => sure(ctx, id)) });
async function told(desk: Desk) { try { return (await desk.one()).name; } catch (e) { return e; } }
${f("const desk = newDesk(ctx, id);\n  const first = await told(desk);\n  return [first === (await told(desk)), ids.length];")}`, /caught/],
    ["whose load gives back a Promise that waits for something else", `${OTHER}${DESK(BACK.replace("async () => await itemsOf(ctx)", "() => other()"))}${HELP}${f(USE)}`, /`other` \(a\.ts:\d+\), an async function/],
    ["one of which writes what another reads, both at once", `${DESK(BACK.replace("async () => await itemsOf(ctx)", 'async () => { await log(ctx as MutationCtx, "a"); return await itemsOf(ctx); }'))}${HELP}${f("const desk = newDesk(ctx, ids);\n  const [items, logs] = await Promise.all([desk.items(), desk.logs()]);\n  return [items.length, logs.length, id];")}`, /beside `desk\.logs\(\)`/],
  ])("%s: stays", (_, source, why) => stays(source, why));
});

describe("a closure of a function that stays, with a cache", () => {
  const KEPT = `const timed = <A extends unknown[], R>(g: (...a: A) => R) => (...a: A) => g(...a);
export const named = timed(async (ctx: QueryCtx, id: ItemId) => {
  const cache = new Map<ItemId, Promise<Item>>();
  const get = (k: ItemId) => {
    let p = cache.get(k);
    if (!p) {
      p = sure(ctx, k);
      cache.set(k, p);
    }
    return p;
  };
  return (await get(id)).name;
});
`;
  it("an action may call it: the cache keeps its Promises, in its type too", () => {
    const { out, why } = run(`import { action } from "./_generated/server";\n${KEPT}export const g = action({ handler: async (ctx) => await named(ctx as never, "a" as never) });\n`);
    expect(why).toMatch(/not only queries and mutations may call it/);
    expect(out).toContain(KEPT);
  });
  it("nothing else calls it: converts whole", () => {
    const { out, why } = run(KEPT);
    expect(why).toBe("");
    expect(out).toContain("const cache = new Map<ItemId, Item>();");
    expect(out.slice(out.indexOf("export const named"))).not.toMatch(/async|await|Promise/);
  });
});

describe("what a rule accepts, and nothing beside it", () => {
  const LOOP = "for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch (e) { out.push((e as Error).message); } }";
  const NEW = 'await ctx.db.insert("items", { name: "new" });';
  /** A `catch` that leaves inside another one, whose call goes on to write and to load again. */
  const inner = (body: string, before = "") => f(`${before} const out: string[] = []; try { for (const k of ids) { ${body} } } catch { out.push("none"); } ${NEW} ${LOOP} return out;`);
  /** The same in a function that is given something more. */
  const through = (then: string, param: string, given: string) => `async function go(ctx: MutationCtx, ids: ItemId[], id: ItemId, ${param}) {\n  const out: string[] = []; try { for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch { ${then} } } } catch { out.push("none"); } ${NEW} ${LOOP} return out;\n}\n${f(`return await go(ctx, ids, id, ${given});`)}`;
  const ends = (then: string, before = 'const last = (await ctx.db.get(id)) as Item | null;') => inner(`try { out.push((await known(ctx, k)).name); } catch { ${then} }`, before);
  it.each<[string, string]>([
    ["reads a member of what is not there", ends("return last!.name;")],
    ["reads a member of what a cast says is there", ends("return last.name;", "const last = (await ctx.db.get(id)) as Item;")],
    ["reads a member of an entry of a list", ends("return rows[0].name;", 'const rows = (await ctx.db.query("logs").collect()) as Item[];')],
    ["reads a member of a name that holds an entry of a list", ends("return first.name;", 'const rows = (await ctx.db.query("logs").collect()) as Item[]; const first = rows[0];')],
    ["takes apart what is not there", ends("const { name } = last; return name;", "const last = (await ctx.db.get(id)) as Item;")],
    ["spreads what is not there", ends("return [...names];", "const names = ((await ctx.db.get(id)) as unknown as { list: string[] } | null)?.list as string[];")],
    ["reads a getter that throws", `class Odd { get name(): string { throw new Error("no"); } }\n${ends("return odd.name;", "const odd = new Odd();")}`],
    ["logs a member of what is not there", ends('console.log(last.name); return "?";', "const last = (await ctx.db.get(id)) as Item;")],
    ["is around a `finally` that goes on to the next turn", f(`const out: string[] = []; for (const k of ids) { try { try { out.push((await known(ctx, k)).name); } catch { return out; } } finally { continue; } } ${NEW} ${LOOP} return out;`)],
    ["has a `finally` of its own that goes on to the next turn", f(`const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch { return out; } finally { continue; } } ${NEW} ${LOOP} return out;`)],
    ["has a `finally` that leaves the loop", f(`const out: string[] = []; for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch { return out; } finally { break; } } ${NEW} ${LOOP} return out;`)],
    ["has a `finally` that leaves a loop by its name", f(`const out: string[] = []; all: for (const k of ids) { for (const x of ids) { try { out.push((await known(ctx, x)).name + k); } catch { return out; } finally { break all; } } } ${NEW} ${LOOP} return out;`)],
    ["has a `finally` that writes and loads it again", f(`const out: string[] = []; try { out.push((await known(ctx, id)).name); } catch { return "?"; } finally { ${NEW} try { out.push((await known(ctx, id)).name); } catch (e) { await log(ctx, (e as Error).message); } } return out;`)],
    ["reads what an object holds by a cast", ends("return s.row.name;", "const s = { row: (await ctx.db.get(id)) as Item };")],
    ["reads what a helper puts in an object by a cast", `const held = (row: Item | null) => ({ row: row as Item });\n${ends("return s.row.name;", "const s = held((await ctx.db.get(id)) as Item | null);")}`],
    ["reads a member of an `any` that a function takes as a row", through("return row.name;", "row: Item", "(await ctx.db.get(id)) as any")],
    ["reads what an object holds by a `!`", ends("return s.row.name;", "const x = (await ctx.db.get(id)) as Item | null; const s = { row: x! };")],
    ["reads an entry of a list that an object holds", ends("return s.first.name;", "const rows = [(await ctx.db.get(id)) as Item]; const s = { first: rows[ids.length] };")],
    ["reads what a box is given by a cast", `class Box { constructor(readonly row: Item) {} }\n${ends("return s.row.name;", "const s = new Box((await ctx.db.get(id)) as Item);")}`],
    ["reads a field that a class says is there", `class Box { row!: Item; }\n${ends("return s.row.name;", "const s = new Box();")}`],
    ["reads a member of an `any` under a type", ends("return s.name;", "const raw: any = await ctx.db.get(id); const s: Item = raw;")],
    ["reads what an object is given later by a cast", ends("return s.row.name;", 'const s = { row: { name: "a" } as Item }; s.row = (await ctx.db.get(id)) as Item;')],
    ["reads a member of what a check that checks nothing says is there", `const isItem = (x: Item | null): x is Item => x !== undefined;\n${ends("return x.name;", 'const x = (await ctx.db.get(id)) as Item | null; if (!isItem(x)) return "no";')}`],
    ["reads a member of what an assertion that asserts nothing says is there", `function sureOf(x: Item | null): asserts x is Item {}\n${ends("return x.name;", "const x: Item | null = (await ctx.db.get(id)) as Item | null; sureOf(x);")}`],
    ["reads a member of what the call made", ends("return s.n;", "const s = { n: 1 };")],
    ["gives a name that is only said to be there", `declare const nowhere: unknown;\n${ends("return nowhere;")}`],
    ["gives a name that is declared after the `try`", ends("return late;").replace(LOOP, `const late = "a"; ${LOOP}`)],
    ["writes a symbol that a cast says is a text", ends("return `none of ${mark}`;", 'const mark = Symbol("a") as unknown as string;')],
    ["writes a text that it is given", through("console.warn(`none of ${s}`); return s;", "s: string", 'Symbol("a") as any')],
    ["adds a text to what it is given", through('return "none of " + s;', "s: string", 'Symbol("a") as any')],
    ["writes an `any` under a type", ends("return `none of ${s}`;", 'const raw: any = Symbol("a"); const s: string = raw;')],
  ])("a `catch` that ends the call, and %s: keeps", async (_, source) => {
    await keeps(ONE + source, /it reads a table that \w+ \(a\.ts:\d+\) writes/);
  });
  it("a `catch` that ends the call, and gives an object that a Promise waits for: stays", () => {
    stays(ONE + ends("return { then: odd };", 'const odd = (): never => { throw new Error("no"); };'), /returns `\{ then: odd \}`, a Promise/);
  });
  it.each<[string, string]>([
    ["with no validator", ""],
    ["that are checked for nothing", "args: { who: v.any() }, "],
  ])("a `catch` that ends the call, and reads a member of the arguments, %s: keeps", (_, args) => {
    const source = f(`const out: string[] = []; try { try { out.push((await known(ctx, id)).name); } catch { return who.name; } } catch { out.push("none"); } ${NEW} ${LOOP} return out;`);
    const r = run(`import { v } from "convex/values";\n${ONE}${source.replace("{ handler", `{ ${args}handler`).replace(ARGS, "{ ids, id, who }: { ids: ItemId[]; id: ItemId; who: { name: string } }")}`);
    expect(r.why).toBe("");
    expect(r.kept).toMatch(/it reads a table that \w+ \(a\.ts:\d+\) writes/);
    expect(r.out).toMatch(/\bkeep\(\(\) => /);
  });
  it.each<[string, string]>([
    ["gives a text", ends('return "?";')],
    ["gives a name, and logs", ends('console.warn("none", k, id); return out;')],
    ["gives nothing", ends("return;")],
    ["gives an object that is written out", ends('return { ok: false, id, of: [k, -1, null] };')],
    ["gives a name that a test has found, whole", ends('return last;')],
    ["writes a text of what is made as one", ends('console.warn(`${what}: none`, last); return "none of " + what + n;', 'const last = (await ctx.db.get(id)) as Item | null; const what = "a"; const n = 2 * 3;')],
    ["gives what a function is given", through("return s;", "s: string", '"a"')],
    ["gives a constant of the module", `const NONE = "none";\n${ends("return NONE;")}`],
  ])("a `catch` that ends the call inside another one, and %s: converts", async (_, source) => {
    await converts(ONE + source);
  });

  const ODD = `class Odd extends Error { n = 0; get next() { return ++this.n; } get code() { return ++this.n; } }
async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Odd("no " + id); return d as Item; }
${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}`;
  const OF = `class Odd extends Error { of = {}; }
async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Odd("no " + id); return d as Item; }
${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}`;
  const LISTED = `async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw { message: { id } }; return d as Item; }\n${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}`;
  const WRITTEN = `class Odd extends Error { n = 0; toString() { this.message += "!"; return "odd " + ++this.n; } }
async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Odd("no " + id); return d as Item; }
${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}`;
  const caught = (then: string, before = "", after = "") => f(`const out: unknown[] = []; ${before} for (const k of ids) { try { out.push((await known(ctx, k)).name); } catch (e) { ${then} } } ${after} return out;`, "query");
  const KEPT = "const errs = new Set<unknown>();";
  it.each<[string, string]>([
    ["thrown to a `catch` in it that keeps it", ONE + caught("try { throw e; } catch (x) { errs.add(x); }", KEPT, "out.push(errs.size);")],
    ["thrown in a function in it, whose handler keeps it", ONE + caught("await (async () => { throw e; })().catch((x) => errs.add(x));", KEPT, "out.push(errs.size);")],
    ["logged by a getter that counts", ODD + caught("console.log((e as Odd).next); out.push((e as Odd).n);")],
    ["read by a getter that counts", ODD + caught("out.push((e as Odd).next);")],
    ["read by a `code` that counts", ODD + caught("out.push((e as any).code);")],
    ["read by a `code` that counts, a number by its type", ODD + caught("out.push((e as Odd).code);")],
    ["read by a member that a cast says is a text", OF + caught("out.push((e as unknown as { of: string }).of === last); last = (e as unknown as { of: string }).of;", "let last: unknown;")],
    ["read by a `message` that is an object", LISTED + caught("out.push((e as any).message === last); last = (e as any).message;", "let last: unknown;")],
    ["read by a `message` that is an object, which a cast says is a text", LISTED + caught("out.push((e as Error).message === last); last = (e as Error).message;", "let last: unknown;")],
    ["taken as text, by a class that counts", WRITTEN + caught("out.push(`${e}`);")],
    ["taken as text, by a class that counts under a quoted name", WRITTEN.replace("toString()", '["toString"]()') + caught("out.push(`${e}`);")],
    ["taken as text, by a class whose function is put there later", `${WRITTEN.replace("toString() {", "text() {").replace("async function odd", 'Odd.prototype.toString = function () { return "odd"; };\nasync function odd')}${caught("out.push(`${e}`);")}`],
    ["logged as text, by a class whose value counts", WRITTEN.replace("toString()", "valueOf()") + caught('console.log("no " + e); out.push((e as Error).message);')],
    ["taken as text, by a class whose `name` counts", WRITTEN.replace("toString()", "get name()") + caught("out.push(`${e}`);")],
    ["logged as text, by a class that counts", WRITTEN + caught('console.log("no " + e); out.push((e as Error).message);')],
    ["logged in a template, by a class that counts", WRITTEN + caught("console.log(`no ${e}`); out.push((e as Error).message);")],
  ])("an error that is %s: keeps", async (_, source) => {
    await keeps(source, /at a\.ts:\d+ more is done with the error than to read its message/);
  });
  it.each<[string, string]>([
    ["of a class of errors, through `any`", ONE + caught("out.push((e as any).message);")],
    ["thrown again to the `catch` around", ONE + caught("out.push((e as Error).message);").replace("out.push((await known(ctx, k)).name);", "try { out.push((await known(ctx, k)).name); } catch (x) { throw x; }")],
    ["by its message in the log", ONE + caught('console.log("no", (e as Error).message, `${(e as Error).name}`); out.push("?");')],
  ])("an error that is read, %s: converts", async (_, source) => {
    await converts(source);
  });

  const MEMO = ANY.slice(0, ANY.indexOf("const known"));
  const BY = `async function by(ctx: QueryCtx, s: string | number, t: string | number = ""): Promise<Item> { const d = await ctx.db.get(("items:" + s) as ItemId); if (!d) throw new Error("no " + s + " of " + t); return d as Item; }\n`;
  const pair = (one: string, two: string) => `${BY}${MEMO}const one = (ctx: QueryCtx, s: string, n: number) => memoized(ctx, ${one}, () => by(ctx, s));\n${two}\n${f('const out: string[] = []; try { out.push((await one(ctx, "draft:a", 1)).name); } catch { out.push("?"); } try { out.push((await two(ctx, "a", 1)).name); } catch (e) { out.push((e as Error).message); } return out;', "query")}`;
  it.each<[string, string, RegExp]>([
    ["the same load, under a key that another one's may be", pair('"s:" + s', 'const two = (ctx: QueryCtx, s: string, n: number) => memoized(ctx, "s:draft:" + s, () => by(ctx, s));'), /another load may have its key \(a\.ts:\d+\)/],
    ["the same load, under a key with a name more", pair("`s:${s}`", "const two = (ctx: QueryCtx, s: string, n: number) => memoized(ctx, `s:${s}:${n}`, () => by(ctx, s));"), /another load may have its key \(a\.ts:\d+\)/],
    ["the same load by its words, of a part of the key in one and of the whole in the other", `${BY}${MEMO}const one = (ctx: QueryCtx, id: ItemId, n: number) => { const s = \`x:\${id}\`; return memoized(ctx, \`\${s}:\${n}\`, () => by(ctx, s)); };\nconst two = (ctx: QueryCtx, id: ItemId, n: number) => { const s = \`x:\${id}:\${n}\`; return memoized(ctx, s, () => by(ctx, s)); };\n${f('const out: string[] = []; try { out.push((await one(ctx, id, 1)).name); } catch { out.push("?"); } try { out.push((await two(ctx, id, 1)).name); } catch (e) { out.push((e as Error).message); } return out;', "query")}`, /another load may have its key \(a\.ts:\d+\)/],
    ["the same load, of a number and of a text", pair("`s:${s}`", "const two = (ctx: QueryCtx, _: string, n: number) => memoized(ctx, `s:${n}`, () => by(ctx, n));"), /another load may have its key \(a\.ts:\d+\)/],
    ["two texts, and the sign between them may be in one", `${BY}${MEMO}const two = (ctx: QueryCtx, s: string, t: string) => memoized(ctx, \`\${s}|\${t}\`, () => by(ctx, s, t));\n${f('const out: string[] = []; for (const [s, t] of [["1|2", "3"], ["1", "2|3"]] as [string, string][]) { try { out.push((await two(ctx, s, t)).name); } catch (e) { out.push((e as Error).message); } } return out;', "query")}`, /what its key says is not known/],
    ["a name that is a number or a text", `${BY}${MEMO}const two = (ctx: QueryCtx, id: ItemId, s: string | number) => memoized(ctx, \`\${id}:\${s}\`, () => by(ctx, s, typeof s));\n${f('const out: string[] = []; for (const s of [1, "1"]) { try { out.push((await two(ctx, id, s)).name); } catch (e) { out.push((e as Error).message); } } return out;', "query")}`, /what its key says is not known/],
    ["a random number that is taken out of `Math`", `async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const { random } = Math; const d = await ctx.db.get(id); if (!d) throw new Error("no " + random()); return d as Item; }\n${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}${caught("out.push((e as Error).message);")}`, /it has `random` \(a\.ts:\d+\) in it/],
    ["the same under another name, in a helper", `function roll() { const { random: some } = Math; return some(); }\nasync function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d) throw new Error("no " + roll()); return d as Item; }\n${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}${caught("out.push((e as Error).message);")}`, /it has `random` \(a\.ts:\d+\) in it/],
    ["what the app puts on `ctx.db`", `async function moded(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await ctx.db.get(id); if (!d && !(ctx.db as any).mode) throw new Error("no"); return (d ?? { name: "was" }) as Item; }\n${ONE.replace("sure(ctx, id)", "moded(ctx, id)")}${f(`const out: string[] = []; ${LOOP} (ctx.db as any).mode = 1; ${LOOP} return out;`)}`, /it reads what may be changed/],
    ["the same, of a name for `ctx.db`", `async function moded(ctx: QueryCtx, id: ItemId): Promise<Item> { const db = ctx.db as any; const d = await db.get(id); if (!d && !db.mode) throw new Error("no"); return (d ?? { name: "was" }) as Item; }\n${ONE.replace("sure(ctx, id)", "moded(ctx, id)")}${f(`const out: string[] = []; ${LOOP} (ctx.db as any).mode = 1; ${LOOP} return out;`)}`, /it reads what may be changed/],
  ])("a failed load, and %s: keeps", async (_, source, why) => {
    await keeps(source, why);
  });
  it.each<[string, string]>([
    ["that is not known", "const TOOLS: any = (globalThis as any).tools;\n"],
    ["of a global that the app declares a member of", "declare global { interface Math { roll(): number } }\nconst TOOLS = Math;\n"],
  ])("a failed load, and a function that is taken out by its name of an object %s: stays", (_, more) => {
    const name = more.includes("roll") ? "roll" : "random";
    stays(`${more}async function odd(ctx: QueryCtx, id: ItemId): Promise<Item> { const { ${name} } = TOOLS; const d = await ctx.db.get(id); if (!d) throw new Error("no " + ${name}()); return d as Item; }\n${ONE.replace("sure(ctx, id)", "odd(ctx, id)")}${caught("out.push((e as Error).message);")}`, new RegExp(`\`${name}\\(\\)\` \\(a\\.ts:\\d+\\)(, in a load, runs what| does) is not known`));
  });
  it.each<[string, string]>([
    ["written twice with the same part of its key", `${BY}${MEMO}const one = (ctx: QueryCtx, id: ItemId, n: number) => { const s = \`x:\${id}\`; return memoized(ctx, \`\${s}:\${n}\`, () => by(ctx, s)); };\nconst two = (ctx: QueryCtx, of: ItemId, n: number) => { const s = \`x:\${of}\`; return memoized(ctx, \`\${s}:\${n}\`, () => by(ctx, s)); };\n${f('const out: string[] = []; try { out.push((await one(ctx, id, 1)).name); } catch { out.push("?"); } try { out.push((await two(ctx, id, 1)).name); } catch (e) { out.push((e as Error).message); } return out;', "query")}`],
    ["written twice with the same key", pair('"s:" + s', "const two = (ctx: QueryCtx, one: string, n: number) => memoized(ctx, `s:${one}`, () => by(ctx, one));")],
    ["under keys that begin otherwise", pair('"one:" + s', 'const two = (ctx: QueryCtx, s: string, n: number) => memoized(ctx, "two:" + s, () => by(ctx, s));')],
  ])("a failed load %s: converts", async (_, source) => {
    await converts(source);
  });

  const RUN = `type Run = { items: Map<ItemId, Promise<Item>> };
const newRun = (): Run => ({ items: new Map() });
const lost = async (): Promise<Item> => ({ name: "kept" }) as Item;
async function ship(ctx: MutationCtx, args: { ids: ItemId[]; run?: Run }) {
  const run = args.run ?? newRun();
  const out: string[] = [];
  for (const k of args.ids) { let p = run.items.get(k); if (!p) { p = sure(ctx, k); run.items.set(k, p); } out.push((await p).name); }
  return out;
}
`;
  const MAP = 'new Map([["items:a", lost()]])';
  const g = (body: string, more = "") => `${RUN}${more}export const f = mutation({ args: {}, handler: async (ctx: MutationCtx, args: { ids: ItemId[]; run?: Run }) => { ${body} return await ship(ctx, args); } });\n`;
  it.each<[string, string]>([
    ["by a member", g('(args as any).run = { items: new Map([["items:a", lost()]]) };')],
    ["by `Object.assign`", g('Object.assign(args, { run: { items: new Map([["items:a", lost()]]) } });')],
    ["by another name", g('const all = args as any; all.run = { items: new Map([["items:a", lost()]]) };')],
    ["by a helper", g("fill(args);", 'function fill(args: any) { args.run = { items: new Map([["items:a", lost()]]) }; }\n')],
    ["by a name that is taken out of them", g(`const { run } = args; if (run) run.items = ${MAP};`)],
    ["by a name of its parameter", g(`if (run) run.items = ${MAP};`).replace("args: { ids", "{ ids, run }: { ids").replace("ship(ctx, args)", "ship(ctx, { ids, run })")],
    ["by a name for a member", g(`const run = args.run; if (run) run.items = ${MAP};`)],
    ["by a name for a name of a member", g(`const run = args.run; const all = run!; all.items = ${MAP};`)],
    // (Through `any`, where no type says that it is the same field.)
    ["by a name that is taken out of `any`", g(`const { run } = args as any; if (run) run.items = ${MAP};`)],
    ["by a name of its parameter, an `any`", g(`if (run) run.items = ${MAP};`).replace("args: { ids: ItemId[]; run?: Run }) => {", "{ ids, run }: any) => {").replace("ship(ctx, args)", "ship(ctx, { ids, run })")],
    ["by a name of its parameter, an `any` that is renamed", g(`if (all) all.items = ${MAP};`).replace("args: { ids: ItemId[]; run?: Run }) => {", "{ ids, run: all }: any) => {").replace("ship(ctx, args)", "ship(ctx, { ids, run: all })")],
    ["by an `any` for a member", g(`const run = args.run as any; if (run) run.items = ${MAP};`)],
    ["by an `any` for a member, by a computed name", g(`const run = args.run as any; const k = "items"; if (run) run[k] = ${MAP};`)],
    ["by a helper that takes a member as `any`", g("fill(args.run);", `function fill(run: any) { if (run) run.items = ${MAP}; }\n`)],
    ["by a helper that takes it apart as `any`", g("fill(args);", `function fill({ run }: any) { if (run) run.items = ${MAP}; }\n`)],
    ["by `Object.assign` to an `any`", g(`Object.assign(args.run as any, { items: ${MAP} });`)],
    ["by `Object.assign` of a run that is made elsewhere", g("const run = made(); Object.assign(args, { run });", `const made = (): any => ({ items: ${MAP} });\n`)],
    ["by a copy as `any` that holds the same run", g(`const all = { ...args } as any; all.run.items = ${MAP};`)],
    ["by the rest of its names as `any`", g(`const { ids, ...rest } = args as any; rest.run.items = ${MAP};`)],
    ["by an object that holds them as `any`", g(`const all = { args } as any; all.args.run.items = ${MAP};`)],
    ["by a function of a record", g("OF.fill(args.run);", `const OF: Record<string, any> = { fill: (run: any) => { run.items = ${MAP}; } };\n`)],
    ["by a function in it", g(`const fill = () => { const run = args.run as any; run.items = ${MAP}; }; fill();`)],
    ["by its own `arguments`", g(`arguments[1].run.items = ${MAP};`).replace("async (ctx: MutationCtx, args: { ids: ItemId[]; run?: Run }) => {", "async function (ctx: MutationCtx, args: { ids: ItemId[]; run?: Run }) {")],
    ["by what stands in for one that is not sent", g("").replace("args: { ids: ItemId[]; run?: Run }) => {", "{ ids, run = lazy() }: any) => {").replace("ship(ctx, args)", "ship(ctx, { ids, run })").replace("export const f", `const lazy = (): any => ({ items: ${MAP} });\nexport const f`)],
    ["by the method of a class that extends the one it names", g("const s: Base = new Sub(); s.go((args as any).run);", `class Base { go(run: any): void {} }\nclass Sub extends Base { go(run: any): void { if (run) run.items = ${MAP}; } }\n`)],
    ["by a list that holds an `any`", g(`for (const run of [args.run] as any[]) run.items = ${MAP};`)],
    ["by a member of a member", g(`args.run!.items = ${MAP};`)],
    ["by a member under a quoted name", g(`args["run"]!["items"] = ${MAP};`)],
    ["by a member under a name that is computed", g(`const k = "run" as "run"; args[k]!.items = ${MAP};`)],
    ["by a helper that is given a member", g("if (args.run) fill(args.run);", `function fill(run: Run) { run.items = ${MAP}; }\n`)],
    ["by a helper that takes it apart", g("fill(args);", `function fill({ run }: { run?: Run }) { if (run) run.items = ${MAP}; }\n`)],
    ["by a helper that is given all of them as `arguments`", g("const { run } = args as any; if (run) fill(run);", `function fill(_: any) { arguments[0].items = ${MAP}; }\n`)],
    ["by a helper of another object", g("OF.fill(args.run!);", `const OF = { fill: (run: any) => { run.items = ${MAP}; } };\n`)],
    ["by a package", g("fill(args.run!);", 'import { fill } from "some-runs";\n')],
    ["by `Object.assign` to a member", g(`if (args.run) Object.assign(args.run, { items: ${MAP} });`)],
    ["by a copy that holds the same run", g(`const all = { ...args }; all.run!.items = ${MAP};`)],
    ["by the rest of its names", g(`const { ids, ...rest } = args; rest.run!.items = ${MAP};`)],
    ["by an object that holds them", g(`const all = { args }; all.args.run!.items = ${MAP};`)],
    ["by a list that holds one", g(`for (const run of [args.run!]) run.items = ${MAP};`)],
    ["by one of two names", g(`const run = args.run ?? newRun(); run.items = ${MAP};`)],
    ["by taking apart into a member", g(`({ items: args.run!.items } = { items: ${MAP} });`)],
    ["by who made them anew", g(`(args.run as any) = { items: ${MAP} };`)],
  ])("a handler that puts a run in its own arguments, %s: stays", (_, source) => {
    stays(source, /not every call of which can be followed|which stays one of Promises/);
  });
  it.each<[string, string]>([
    ["reads a member", g("const all = args as any; if (all.run && !all.run.names) await log(ctx, 'has');")],
    ["takes them apart", g("const { run, ids } = args; if (run && !ids.length) return [];").replace("ship(ctx, args)", "ship(ctx, { ids, run })")],
    ["copies them", g("").replace("ship(ctx, args)", "ship(ctx, { ...args })")],
    ["writes to another member", g("args.ids = args.ids.slice(1); args.ids.reverse();")],
    ["hands a member to who reads it", g("await told(ctx, (args as any).run);", "async function told(ctx: MutationCtx, run: any) { const mine = run; if (mine) await log(ctx, 'has'); }\n")],
  ])("a handler that %s of its arguments: converts", async (_, source) => {
    await converts(source);
  });
});

describe("a failed load that is kept, as Convex keeps the Promise that failed", () => {
  const RUN = `type Run = { items: Map<string, Promise<Item>>; twins: Map<string, Promise<Item>>; first?: Promise<Item> };
const newRun = (): Run => ({ items: new Map(), twins: new Map() });
function itemOf(ctx: QueryCtx, run: Run, id: ItemId) {
  const hit = run.items.get(id);
  if (hit) return hit;
  const pending = sure(ctx, id);
  run.items.set(id, pending);
  return pending;
}
`;
  const MEMO = `type Run = { items: Map<string, Promise<Item>>; twins: Map<string, Promise<Item>> };
const newRun = (): Run => ({ items: new Map(), twins: new Map() });
function memo<T>(entries: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit) return hit;
  const pending = load();
  entries.set(key, pending);
  return pending;
}
const itemOf = (ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> => memo(run.items, id, () => sure(ctx, id));
`;
  // (What fails is written afterwards: loaded again, it would be there.)
  const LOOP = (ask = "itemOf(ctx, run, k)", made = "newRun()") => f(`const run = ${made}; const out: string[] = []; for (const k of ids) { try { out.push((await ${ask}).name); } catch (e) { out.push((e as Error).message); await ctx.db.patch(id, { name: "late" }); await log(ctx, "x"); } } for (const k of ids) await ctx.db.patch(k, { name: "new" }).catch(() => {}); for (const k of ids) { try { out.push((await ${ask}).name); } catch { out.push("still"); } } return out;`.replace(" for (const k of ids) await ctx.db.patch(k, { name: \"new\" }).catch(() => {});", ""));

  const KEPT = /in Convex `\S+` keeps the failed load/;
  it("an entry that is given a name, put in the cache and returned", async () => {
    const out = await converts(RUN + LOOP(), KEPT);
    expect(out).toContain('import { type Kept, keep } from "@freecorps/ember-server";');
    expect(out).toContain("type Run = { items: Map<string, Kept<Item>>; ");
    expect(out).toContain(`  const hit = run.items.get(id);
  if (hit) return hit.read();
  const pending = keep(() => sure(ctx, id));
  run.items.set(id, pending);
  return pending.read();`);
  });
  // (Convex waits for `undefined` where there is no Promise, whatever a `!` or a cast says.)
  const LACK = (ask: string, more = "") => `${RUN}${more}${LOOP().replace("return out;", `const none = "items:q"; void none; ${ask} return out;`)}`;
  const THERE = "function there(_ctx: QueryCtx, run: Run, k: string): Promise<Item> { return run.items.get(k)!; }\n";
  it.each<[string, string]>([
    ["with a `!`", LACK("out.push(String(await run.items.get(none)!));")],
    ["by a cast", LACK("out.push(String(await (run.items.get(none) as Promise<Item>)));")],
    ["with a `!`, under a name", LACK("const p = run.items.get(none)!; out.push(String(await p));")],
    ["in a list", LACK("out.push(String((await Promise.all([run.items.get(none)!]))[0]));")],
    ["by a helper that is waited for", LACK("out.push(String(await there(ctx, run, none)));", THERE)],
    ["by a helper that is async", LACK("out.push(String(await there(ctx, run, none).catch(() => 1)));", `async ${THERE}`)],
    ["where another one was put there", LACK('run.items.set("items:r", itemOf(ctx, run, id)); out.push(String(await run.items.get(none)!));').replace('itemOf(ctx, run, id)); out', 'sure(ctx, id)); out')],
  ])("an entry that is not there, asked for %s: keeps, and gives nothing", async (_, source) => {
    await keeps(source, KEPT);
  });
  it("an entry that is not there, given by a function that is not async to who does more than to wait for it: stays", () => {
    stays(LACK("out.push(String(await there(ctx, run, none).catch(() => 1)));", THERE), /may give no entry to who asks for it/);
  });
  it("a helper that is given the cache and the load", async () => {
    const out = await converts(MEMO + LOOP(), KEPT);
    expect(out).toContain(`function memo<T>(entries: Map<string, Kept<T>>, key: string, load: () => T): T {
  const hit = entries.get(key);
  if (hit) return hit.read();
  const pending = keep(() => load());
  entries.set(key, pending);
  return pending.read();`);
  });
  it("one Promise in a field, that a function written there loads", async () => {
    const out = await converts(`${RUN}async function firstOf(ctx: QueryCtx, run: Run, id: ItemId) {
  run.first ??= (async () => {
    const d = await ctx.db.get(id);
    if (!d) throw new Error("none");
    return d as Item;
  })();
  return run.first;
}
${LOOP("firstOf(ctx, run, k)")}`, KEPT);
    expect(out).toContain(`  run.first ??= keep(() => {
    const d = ctx.db.get(id);
    if (!d) throw new Error("none");
    return d as Item;
  });
  return run.first.read();`);
  });
  const TWIN = "const twinOf = (ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> => memo(run.twins, id, async () => { const d = await itemOf(ctx, run, id); return { ...d, name: d.name + d.name }; });\n";
  const FRESH = "({ items: new Map(), twins: new Map() })";
  const NAMED = "{ const items = new Map<string, Promise<Item>>(); const twins = new Map<string, Promise<Item>>(); return { items, twins }; }";
  /** The same two caches, taken out of their object by name. */
  const TAKEN = MEMO.replace("memo(run.items, id, ", "{ const { items } = run; return memo(items, id, ").replace("sure(ctx, id));\n", "sure(ctx, id)); };\n");
  const TAKES = "const twinOf = (ctx: QueryCtx, { items, twins: two }: Run, id: ItemId): Promise<Item> => memo(two, id, async () => { const d = await memo(items, id, () => sure(ctx, id)); return { ...d, name: d.name + d.name }; });\n";
  /** And handed on in another object. */
  const WITHIN = "type Trip = { run: Run };\nconst twinIn = (ctx: QueryCtx, trip: Trip, id: ItemId): Promise<Item> => memo(trip.run.twins, id, async () => { const d = await memo(trip.run.items, id, () => sure(ctx, id)); return { ...d, name: d.name + d.name }; });\n";
  it.each<[string, string]>([
    ["of a cache that another one's load asks, both put in their fields by name", MEMO.replace(FRESH, NAMED) + TWIN + LOOP("twinOf(ctx, run, k)")],
    ["of a cache that another one's load asks, both taken out of their object", TAKEN + TAKES + LOOP("twinOf(ctx, run, k)")],
    ["of a cache that another one's load asks, both in an object of an object", MEMO + WITHIN + LOOP("twinIn(ctx, { run }, k)")],
    ["of a cache that another one's load asks, one of them put there by a key", MEMO + TWIN + LOOP("twinOf(ctx, run, k)").replace("const out", 'run["twins"] = new Map(); const out')],
    ["asked for with `has`, and read by its key", `${RUN.replace(/  const hit = [\s\S]*?return pending;/, "  if (!run.items.has(id)) run.items.set(id, sure(ctx, id));\n  return run.items.get(id)!;")}${LOOP()}`],
    ["waited for where it is asked for", `${RUN.replace("function itemOf", "async function itemOf").replace("if (hit) return hit;", "if (hit) return (await hit) as Item;").replace("return pending;", "return await pending;")}${LOOP()}`],
    ["of a cache that another one's load asks", MEMO + TWIN + LOOP("twinOf(ctx, run, k)")],
    ["of a cache whose load asks another one, through a function", `${MEMO}${TWIN}const twinName = async (ctx: QueryCtx, run: Run, id: ItemId) => ({ name: (await twinOf(ctx, run, id)).name + "?" });\n${LOOP("twinName(ctx, run, k)")}`],
    ["one of two in a list whose failure is caught", RUN + LOOP("Promise.all([itemOf(ctx, run, k), itemOf(ctx, run, id)]))[0]!").replaceAll("(await Promise", "((await Promise")],
    ["one of many, whose failure is caught by who calls", `${RUN}const namesOf = async (ctx: QueryCtx, run: Run, ids: ItemId[]) => ({ name: (await Promise.all(ids.map((k) => itemOf(ctx, run, k)))).map((d) => d.name).join() });\n${LOOP("namesOf(ctx, run, ids)")}`],
    ["whose load writes before it fails", `${RUN.replace("sure(ctx, id)", "noted(ctx as MutationCtx, id)")}async function noted(ctx: MutationCtx, id: ItemId) { await log(ctx, "load " + id); return await sure(ctx, id); }\n${LOOP()}`],
    ["whose load asks one of a record of functions, none of which asks for an entry", MEMO.replace("() => sure(ctx, id));", 'async () => await FROM[id === "items:x" ? "sure" : "plain"]!(ctx, id));') + 'const FROM: Record<string, (ctx: QueryCtx, id: ItemId) => Promise<Item>> = { sure, plain: async (ctx, id) => (await ctx.db.get(id)) as Item };\n' + LOOP()],
  ])("%s: keeps", async (_, source) => {
    await keeps(source, KEPT);
  });
  // (What the load runs is found by a key, by a number, in an object: it asks for the entry that is being loaded.)
  const AGAIN = 'const again = async (ctx: QueryCtx, id: ItemId, run: Run): Promise<Item> => { const d = await ctx.db.get(id); return d ? (d as Item) : await itemOf(ctx, run, id); };\n';
  const by = (call: string, more: string) => MEMO.replace("() => sure(ctx, id));", `async () => await ${call});`) + AGAIN + more + LOOP();
  it.each<[string, string, RegExp?]>([
    ["one of a record, by a key", by('FROM[id === "items:x" ? "again" : "plain"](ctx, id, run)', "const FROM = { again, plain: sure };\n")],
    ["one of a record of any names", by("FROM[String(id.length % 2)]!(ctx, id, run)", 'const FROM: Record<string, typeof again> = { "0": again, "1": again };\n')],
    ["one of a record of functions written there", by('FROM["a"]!(ctx, id, run)', "const FROM: Record<string, typeof again> = { a: async (ctx, id, run) => await again(ctx, id, run) };\n")],
    ["the first of a list", by("FROM[0](ctx, id, run)", "const FROM = [again] as const;\n")],
    ["one of a record that is given something later", by('FROM["a"]!(ctx, id, run)', "const FROM: Record<string, typeof again> = {};\nFROM.a = again;\n"), /handed to `again` .*, not every call of which can be followed/],
    ["one that a function gives", by("pick(id)(ctx, id, run)", "const pick = (id: ItemId) => (id.length > 90 ? sure : again) as typeof again;\n"), /what `pick\(id\)\(ctx, id, run\)` .* does is not known/],
    ["one of any type", by("(FROM as any).a(ctx, id, run)", "const FROM = { a: again };\n"), /uses it where the analysis does not look/],
    ["one that has the ctx itself", by("asked(ctx, run)[id.length % 2]!(id)", "const asked = (ctx: QueryCtx, run: Run) => [(id: ItemId) => again(ctx, id, run), (id: ItemId) => again(ctx, id, run)];\n")],
    ["what an array is given, of a member that is set elsewhere", MEMO.replace("() => sure(ctx, id));", "async () => { [id].forEach((run as Stepped).step!); return await sure(ctx, id); });") + "type Stepped = Run & { step?: (id: ItemId) => void };\n" + LOOP(undefined, "((r: Stepped) => { r.step = (k) => { void itemOf(ctx, r, k).catch(() => {}); }; return r; })(newRun())"), /cannot change, since not only queries and mutations may call it \(`load\(\)`/],
    ["what an array is given, of any type", MEMO.replace("() => sure(ctx, id));", "async () => { [id].forEach((run as any).step); return await sure(ctx, id); });") + LOOP(undefined, "((r: any) => { r.step = (k: ItemId) => { void itemOf(ctx, r, k).catch(() => {}); }; return r as Run; })(newRun())"), /cannot change, since not only queries and mutations may call it \(`load\(\)`/],
  ])("whose load runs %s, which comes back: stays", (_, source, why = /in a load, may ask for an entry of it: in Convex that would wait for itself/) => {
    stays(source, why);
  });
  it.each<[string, string, RegExp]>([
    ["that comes back to its own cache, through the load of another", MEMO.replace("() => sure(ctx, id));", "async () => { const d = await ctx.db.get(id); return d ? (d as Item) : await twinOf(ctx, run, id); });") + TWIN + LOOP("twinOf(ctx, run, k)"), /in a load, may ask for an entry of it: in Convex that would wait for itself/],
    ["that asks another field, which may have the same map", MEMO.replace("({ items: new Map(), twins: new Map() })", "{ const items = new Map<string, Promise<Item>>(); return { items, twins: items }; }") + TWIN + LOOP("twinOf(ctx, run, k)"), /may ask for an entry of it|keeps the failed load/],
    ["that comes back to its own cache through two other fields", MEMO.replace("twins: Map<string, Promise<Item>> }", "twins: Map<string, Promise<Item>>; more: Map<string, Promise<Item>> }").replace("twins: new Map() }", "twins: new Map(), more: new Map() }").replace("() => sure(ctx, id));", "async () => { const d = await ctx.db.get(id); return d ? (d as Item) : await twinOf(ctx, run, id); });") + TWIN.replace("await itemOf(ctx, run, id)", "await moreOf(ctx, run, id)") + "const moreOf = (ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> => memo(run.more, id, async () => await itemOf(ctx, run, id));\n" + LOOP("twinOf(ctx, run, k)"), /in a load, may ask for an entry of it: in Convex that would wait for itself/],
    ["that asks another field, which one `const` gives both their map", MEMO.replace(FRESH, "{ const items = new Map<string, Promise<Item>>(); const twins = items; return { items, twins }; }") + TWIN + LOOP("twinOf(ctx, run, k)"), /may ask for an entry of it/],
    ["that asks another field, which is given the same map by its key", MEMO + TWIN + LOOP("twinOf(ctx, run, k)").replace("const out", 'run["twins"] = run.items; const out'), /may ask for an entry of it/],
    ["that asks its own field, taken out under the name of another", TAKEN + TAKES.replace("{ items, twins: two }", "{ twins: items, twins: two }") + LOOP("twinOf(ctx, run, k)"), /may ask for an entry of it/],
    ["that asks another field, in an object that has one map twice", MEMO + WITHIN + LOOP("twinIn(ctx, { run: { items: run.items, twins: run.items } }, k)"), /may ask for an entry of it/],
    ["that asks another field, which is given the same map later", MEMO + TWIN + LOOP("twinOf(ctx, run, k)").replace("const out", "run.twins = run.items; const out"), /may ask for an entry of it|keeps the failed load/],
    ["of a cache that is counted", `${RUN}${LOOP().replace("return out;", "return [out, run.items.size];")}`, /asks for more than one entry|finds, and once synchronous nothing is kept/],
    ["of a cache that is gone over", `${RUN}${LOOP().replace("return out;", "for (const p of run.items.values()) await p.catch(() => {}); return out;")}`, /run\.items|keeps the failed load/],
    ["of a cache that an entry is taken out of", `${RUN}${LOOP().replace("return out;", "run.items.delete(id); return out;")}`, /an entry is taken out of it/],
    ["whose start may fail before there is a Promise", `${RUN.replace("sure(ctx, id)", "early(ctx, id)")}function early(ctx: QueryCtx, id: ItemId): Promise<Item> { if (id === "items:x") throw new Error("early"); return sure(ctx, id); }\n${LOOP()}`, /early/],
    ["with another step before it is waited for", `${RUN.replace("function itemOf", "async function itemOf").replace("  return pending;", "  await ctx.db.get(id);\n  return await pending;")}${LOOP()}`, /it is waited for later/],
    ["of a cache that is handed an entry of no load", `${RUN.replace("  const hit", "  if (id === \"items:b\") run.items.set(\"b\", Promise.resolve({ name: \"b\" } as Item));\n  const hit")}${LOOP()}`, /is not one call that always gives a Promise/],
  ])("%s: stays", (_, source, why) => {
    stays(source, why);
  });
});

describe("several loads that a cache keeps, in one list whose failure is caught", () => {
  const RUN = `type Run = { items: Map<string, Promise<Item>>; first?: Promise<Item> };
const newRun = (): Run => ({ items: new Map() });
async function itemOf(ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> {
  const hit = run.items.get(id);
  if (hit) return await hit;
  const pending = sure(ctx, id);
  run.items.set(id, pending);
  return await pending;
}
async function firstOf(ctx: QueryCtx, run: Run): Promise<Item> {
  return (run.first ??= sure(ctx, "items:a" as ItemId));
}
`;
  const EACH = "ids.map((k) => itemOf(ctx, run, k))";
  // (What failed is there afterwards: loaded again, it would be another answer. And what is loaded later is another one too.)
  const LATE = 'for (const k of [id, ...ids]) await ctx.db.patch(k, { name: "late" });';
  const app = (list = EACH, { after = LATE, inCatch = 'out.push("failed");', last = "", more = "", kind = "mutation", load = "sure" } = {}) =>
    `${RUN.replace("= sure(ctx, id)", `= ${load}(ctx, id)`)}${more}${f(`const run = newRun(); const out: string[] = []; try { const got = await Promise.all(${list}); out.push("all " + got.length); } catch (e) { ${inCatch} } ${after} for (const k of [...ids, id]) { try { out.push((await itemOf(ctx, run, k)).name); } catch { out.push("still"); } } ${last}return out;`).replace("= mutation(", `= ${kind}(`)}`;
  const KEPT = /in Convex `\S+` keeps the failed load/;
  it("each of them is loaded, and the first failure is thrown", async () => {
    const out = await converts(app(), KEPT);
    expect(out).toContain("runAll(ids.map((k) => () => itemOf(ctx, run, k)))");
    expect(out).toContain("const pending = keep(() => sure(ctx, id));");
  });
  it.each<[string, string, string]>([
    ["written there", app('[itemOf(ctx, run, id), itemOf(ctx, run, "items:a" as ItemId)]'), 'runAll([() => itemOf(ctx, run, id), () => itemOf(ctx, run, "items:a" as ItemId)])'],
    ["one of which may be none", app("[firstOf(ctx, run), ids.length > 1 ? itemOf(ctx, run, id) : false]"), "runAll([() => firstOf(ctx, run), () => ids.length > 1 ? itemOf(ctx, run, id) : false])"],
    ["of which a part is taken", app("ids.map(async (k) => (await itemOf(ctx, run, k)).name)"), "runAll(ids.map((k) => () => syncValue(itemOf(ctx, run, k).name)))"],
    ["and a list of others", app(`[firstOf(ctx, run), ...${EACH}]`), "runAll([() => firstOf(ctx, run), ...ids.map((k) => () => itemOf(ctx, run, k))])"],
    ["one of which is such a list", app(`[firstOf(ctx, run), Promise.all(${EACH})]`), "runAll([() => firstOf(ctx, run), () => runAll(ids.map((k) => () => itemOf(ctx, run, k)))])"],
    ["with a plain read beside", app("[itemOf(ctx, run, id), ctx.db.get(ids[0] ?? id)]"), "runAll([() => itemOf(ctx, run, id), () => ctx.db.get(ids[0] ?? id)])"],
    ["in a helper, whose caller catches it", app("[1]", { after: `await quiet(ctx, run, ids); ${LATE}`, more: `async function all(ctx: QueryCtx, run: Run, ids: ItemId[]) { await Promise.all(${EACH}); }\nasync function quiet(ctx: QueryCtx, run: Run, ids: ItemId[]) { try { await all(ctx, run, ids); } catch {} }\n` }), "runAll(ids.map((k) => () => itemOf(ctx, run, k)))"],
    ["whose second step reads what nothing writes afterwards", app(EACH, { load: "two", more: 'async function two(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await sure(ctx, id); const all = await ctx.db.query("logs").collect(); return { ...d, name: d.name + all.length }; }\n' }), "runAll(ids.map((k) => () => itemOf(ctx, run, k)))"],
    ["behind a builder whose `onSuccess` writes something else", app(EACH, { kind: "own", more: 'const own = customMutation(mutation, { args: {}, input: async (ctx: MutationCtx) => ({ ctx: {}, args: {}, onSuccess: async () => { await log(ctx, "done"); } }) });\n' }), "runAll(ids.map((k) => () => itemOf(ctx, run, k)))"],
    ["behind a builder whose `onSuccess` writes what they read, once the cache is gone", app(EACH, { load: "two", kind: "own", more: 'async function two(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await sure(ctx, id); const all = await ctx.db.query("logs").collect(); return { ...d, name: d.name + all.length }; }\nconst own = customMutation(mutation, { args: {}, input: async (ctx: MutationCtx) => ({ ctx: {}, args: {}, onSuccess: async () => { await log(ctx, "done"); } }) });\n' }), "runAll(ids.map((k) => () => itemOf(ctx, run, k)))"],
    ["by the `asyncMap` of convex-helpers", app(`all`).replace("await Promise.all(all)", "await asyncMap(ids, (k) => itemOf(ctx, run, k))").replace("type Run", 'import { asyncMap } from "convex-helpers";\ntype Run'), "runAll(Array.from(ids, (k) => () => itemOf(ctx, run, k)))"],
  ])("%s: keeps", async (_, source, all) => {
    expect(await converts(source, KEPT)).toContain(all);
  });
  it("the `catch` looks at the error: it is to be read, since the first in time may be another one", async () => {
    const source = app(EACH, { inCatch: "out.push((e as Error).message);" });
    expect(run(source).review).toMatch(/became `runAll`/);
    await converts(source, KEPT);
    expect(run(app()).review).not.toMatch(/became `runAll`/);
  });
  /** The same list, filled by steps: `const all = []; if (…) all.push(…); await Promise.all(all);`. */
  const steps = (body: string, { type = ": Promise<Item>[]", got = "const got = await Promise.all(all);", ...more }: { type?: string; got?: string } & Parameters<typeof app>[1] = {}) =>
    app("all", { more: "const isOdd = (n: number): boolean => { if (n > 9) throw new Error(\"many\"); return n % 2 === 1; };\n", ...more }).replace("const got = await Promise.all(all);", `const kinds = new Set<string>(ids); const all${type} = []; ${body} ${got}`);
  const FIRST = "if (kinds.has(id)) all.push(itemOf(ctx, run, id));";
  const SECOND = 'all.push(itemOf(ctx, run, "items:a" as ItemId));';
  const THUNKS = [`const all: (() => Item)[] = [];`, "if (kinds.has(id)) all.push(() => itemOf(ctx, run, id));", 'all.push(() => itemOf(ctx, run, "items:a" as ItemId));', "runAll(all)"];
  it.each<[string, string, string[]]>([
    ["", steps(`${FIRST} ${SECOND}`), THUNKS],
    ["each on a condition", steps(`${FIRST} if (ids.length > 1) { ${SECOND} } else if (!ids.length) all.push(firstOf(ctx, run));`), ["else if (!ids.length) all.push(() => firstOf(ctx, run));", "runAll(all)"]],
    ["of an `Array<…>`", steps(`${FIRST} ${SECOND}`, { type: ": Array<Promise<Item>>" }), ["const all: Array<() => Item> = [];"]],
    ["of what may be none", steps(`${FIRST} ${SECOND} all.push(ctx.db.get(id));`, { type: ": Promise<Item | null>[]" }), ["const all: (() => (Item | null))[] = [];", "all.push(() => ctx.db.get(id));"]],
    ["whose elements are functions called there", steps(`all.push((async () => { const d = await itemOf(ctx, run, id); return d.name; })()); all.push((async () => (await itemOf(ctx, run, "items:a" as ItemId)).name)());`, { type: ": Promise<string>[]" }), ["const all: (() => string)[] = [];", "all.push(() => (() => {", "runAll(all)"]],
    ["of which a part is taken", steps(`${FIRST} ${SECOND}`, { got: "const got = (await Promise.all(all)).map((d) => d.name);" }), ["(runAll(all)).map("]],
    ["in a helper, whose caller catches it", app("[1]", { after: `await quiet(ctx, run, ids); ${LATE}`, more: `async function some(ctx: QueryCtx, run: Run, ids: ItemId[]) { const all: Promise<Item>[] = []; if (ids[0]) all.push(itemOf(ctx, run, ids[0])); if (ids[1]) all.push(itemOf(ctx, run, ids[1])); await Promise.all(all); }\nasync function quiet(ctx: QueryCtx, run: Run, ids: ItemId[]) { try { await some(ctx, run, ids); } catch {} }\n` }), ["if (ids[1]) all.push(() => itemOf(ctx, run, ids[1]));", "runAll(all)"]],
  ])("in a list that is filled by steps %s: keeps", async (_, source, has) => {
    const out = await converts(source, KEPT);
    for (const x of has) expect(out).toContain(x);
  });
  it.each<[string, string]>([
    ["on a condition that a function gives", steps(`${FIRST} if (isOdd(ids.length)) ${SECOND}`)],
    ["on a condition that reads", steps(`${FIRST} if (await ctx.db.get(id)) ${SECOND}`)],
    ["on what an element changes", steps(`let n = 0; all.push((async () => { n = 1; return await itemOf(ctx, run, id); })()); if (!n) ${SECOND}`)],
    ["with something else between", steps(`${FIRST} out.push("one"); ${SECOND}`)],
    ["with a write between", steps(`${FIRST} await log(ctx as MutationCtx, "x"); ${SECOND}`)],
    ["with a call after them", steps(`${FIRST} ${SECOND} isOdd(ids.length);`)],
    ["in a loop", steps(`for (const k of ids) all.push(itemOf(ctx, run, k));`)],
    ["two at a time", steps(`all.push(itemOf(ctx, run, id), itemOf(ctx, run, "items:a" as ItemId));`)],
    ["by a spread", steps(`${FIRST} all.push(...ids.map((k) => itemOf(ctx, run, k)));`)],
    ["by a closure", steps(`const put = () => { ${SECOND} }; ${FIRST} put();`)],
    ["by a helper", steps(`put(all, itemOf(ctx, run, id)); ${SECOND}`, { more: "const put = (to: Promise<Item>[], x: Promise<Item>) => { to.push(x); };\n" })],
    ["and is read by its length", steps(`${FIRST} ${SECOND}`, { got: "const got = await Promise.all(all); out.push(String(all.length));" })],
    ["and is waited for twice", steps(`${FIRST} ${SECOND}`, { got: "const got = await Promise.all(all); await Promise.all(all);" })],
    ["and is waited for after something else", steps(`${FIRST} ${SECOND}`, { got: "const got = [await log(ctx as MutationCtx, 'x'), ...(await Promise.all(all))];" })],
    ["and is waited for in another `try`", steps(`${FIRST} ${SECOND}`, { got: "let got: Item[] = []; try { got = await Promise.all(all); } finally { out.push('end'); }" })],
    ["and starts with one", steps(`${FIRST}`).replace("Promise<Item>[] = [];", 'Promise<Item>[] = [itemOf(ctx, run, "items:a" as ItemId)];')],
    ["and is declared outside of the function", `const all: Promise<Item>[] = [];\n${steps(`${FIRST} ${SECOND}`).replace("const all: Promise<Item>[] = []; if", "if")}`],
    ["and waits for a `race`", steps(`${FIRST} ${SECOND}`, { got: "const got = [await Promise.race(all)];" })],
  ])("in a list that is filled by steps %s: stays", (_, source) => {
    stays(source, /./);
  });
  const TWO = `async function two(ctx: QueryCtx, id: ItemId): Promise<Item> { await ctx.db.query("logs").collect(); return await sure(ctx, id); }
`;
  /** A load whose second step reads `logs`. */
  const LOGS = 'async function two(ctx: QueryCtx, id: ItemId): Promise<Item> { const d = await sure(ctx, id); const all = await ctx.db.query("logs").collect(); return { ...d, name: d.name + all.length }; }\n';
  it.each<[string, string, RegExp]>([
    ["whose second step reads what is written afterwards", app(EACH, { load: "two", more: TWO }), /still running in Convex when the failure is caught .* may read `items`, which is written after that/],
    ["one of which starts after another", app("ids.map(async (k) => { await firstOf(ctx, run); return await itemOf(ctx, run, k); })"), /may read `items`, which is written after that/],
    ["and a caller further up writes what they read", app("[1]", { load: "two", after: `await quiet(ctx, run, ids); ${LATE}`, more: `${TWO}async function quiet(ctx: QueryCtx, run: Run, ids: ItemId[]) { try { await Promise.all(${EACH}); } catch {} }\n` }), /may read `items`, which is written after that/],
    ["and a trigger of what is written writes what they read", app(EACH, { load: "two", kind: "own", more: `import { Triggers } from "convex-helpers/server/triggers";\n${LOGS}const triggers = new Triggers<any, MutationCtx>();\ntriggers.register("items", async (ctx) => { await log(ctx, "x"); });\nconst own = customMutation(mutation, customCtx(triggers.wrapDB));\n` }), /may read `logs`, which is written after that/],
    ["and an `onSuccess` writes what they read, of a cache that the builder makes", app(EACH, { load: "two", kind: "own", more: `${LOGS}const own = customMutation(mutation, { args: {}, input: async (ctx: MutationCtx) => ({ ctx: { run: newRun() }, args: {}, onSuccess: async () => { await log(ctx, "done"); } }) });\n` }).replace("const run = newRun();", "const { run } = ctx;").replace("async (ctx: MutationCtx, {", "async (ctx: MutationCtx & { run: Run }, {"), /may read `logs`, which is written after that/],
    ["and a builder may have an `onSuccess` that is not seen", app(EACH, { kind: "own", more: 'import { counted } from "some-builders";\nconst own = customMutation(mutation, counted);\n' }), /runs after the handler is not seen/],
    ["and what one is loaded by is changed afterwards", app(EACH, { load: "two", more: `let mark = "";\n${TWO.replace("return await sure(ctx, id);", "return { ...(await sure(ctx, id)), name: mark };").replace('"logs"', '"items"')}`, after: `mark = "x"; ${LATE}` }), /mark|is written after that/],
    ["one of which writes", app("ids.map(async (k) => { const d = await itemOf(ctx, run, k); await log(ctx, d.name); return d; })"), /an element writes|one may write|an element changes/],
    ["that are counted", app("ids.map(async (k) => { const d = await itemOf(ctx, run, k); out.push(d.name); return d; })"), /an element changes/],
    ["and who asks later whether one is there", app(EACH, { last: 'if (run.items.has("items:c")) out.push("there"); ' }), /asks whether one is there|is not known|finds, and once/],
    ["in a list that is made before", app("all", { more: "" }).replace("try { const got", `const all = ${EACH}; try { const got`), /has several, and a failure is caught|without waiting for/],
    ["one of which may fail before there is a Promise", app("ids.map((k) => early(ctx, run, k))", { more: 'function early(ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> { if (id === "items:x") throw new Error("early"); return itemOf(ctx, run, id); }\n' }), /may throw before it is a Promise/],
    ["by an `asyncMap`, one of which writes", app(`all`).replace("await Promise.all(all)", "await asyncMap(ids, async (k) => { const d = await itemOf(ctx, run, k); await log(ctx, d.name); return d; })").replace("type Run", 'import { asyncMap } from "convex-helpers";\ntype Run'), /an element writes|one may write|an element changes/],
  ])("%s: stays", (_, source, why) => {
    stays(source, why);
  });
});

describe("a list of several loads that cannot be `runAll`, in one of the functions that ask a cache", () => {
  /** `f` asks for the same load again once its failure is caught; `collect` has the list. */
  const app = (jobs: string, { some = "", list = "all", isOwn = false } = {}) => `type Reach = { a: Item; n: number };
type Box = { pending?: Promise<Reach> };
const newBox = (): Box => ({});
export async function reach(ctx: QueryCtx, id: ItemId, box: Box = newBox()): Promise<Reach> {
  return (box.pending ??= (async () => { const [a, rows] = await Promise.all([sure(ctx, id), ctx.db.query("logs").collect()]); return { a, n: rows.length }; })());
}
${some}async function collect(ctx: ${list === "all" ? "QueryCtx" : "MutationCtx"}, id: ItemId, kinds: ReadonlySet<string>${isOwn ? "" : ", box: Box"}) {
  const found = { items: [] as string[], isCut: false };
${isOwn ? "  const box = newBox();\n" : ""}  const jobs: Promise<void>[] = [];
  ${jobs}
  await Promise.all(jobs);
  return found;
}
export const g = mutation({ args: {}, handler: async (ctx, { id }: { id: ItemId }) => { ${isOwn ? "" : "const box = newBox(); "}try { return await collect(ctx, id, new Set(["a", "b"])${isOwn ? "" : ", box"}); } catch { return "no"; } } });
${f('const out: string[] = []; const box = newBox(); for (const at of [0, 1]) { try { out.push((await reach(ctx, id, box)).a.name + at); } catch { out.push("no"); } for (const k of [id, ...ids]) await ctx.db.patch(k, { name: "late" }); } return out;')}`;
  const push = (kind: string, more = "") => `if (kinds.has("${kind}")) jobs.push((async () => { const r = await reach(ctx, id, box); ${more}found.isCut ||= r.n > 9; found.items.push(r.a.name + "${kind}"); })());`;
  it("of one element: all of it converts", async () => {
    const out = await converts(app(push("a")), /in Convex `\S+` keeps the failed load/);
    await same(app(push("a")), out, "g");
    expect(out).toContain("return (box.pending ??= keep(() => {");
    expect(out).toContain("function collect(ctx: QueryCtx");
    expect(out).not.toContain("async");
  });
  it.each<[string, string, RegExp]>([
    ["whose elements push to one list", app(`${push("a")} ${push("b")}`), /`jobs` \(a\.ts:\d+\) has several, and a failure is caught .*an element changes `found/],
    ["one of which writes", app(`${push("a", 'await log(ctx, "x"); ')} ${push("b")}`, { list: "write" }), /`jobs` \(a\.ts:\d+\) has several, .*one may write what another one loads/],
    ["one of which may fail before there is a Promise", app("jobs.push(early(ctx, id, box)); jobs.push(early(ctx, id, box));", { some: 'function early(ctx: QueryCtx, id: ItemId, box: Box): Promise<void> { if (id === "items:x") throw new Error("early"); return pass(ctx, id, box); }\nasync function pass(ctx: QueryCtx, id: ItemId, box: Box): Promise<void> { await reach(ctx, id, box); }\n' }), /may throw before it is a Promise/],
  ])("%s: the function that has the list stays, and the load is kept for the others", async (_, source, why) => {
    const { out, why: said } = run(source);
    expect(said).toMatch(why);
    expect(said).not.toMatch(/reach stays async|mutation f stays async/);
    expect(out).toContain("async function collect(");
    expect(out).toContain("return (box.pending ??= keep(() => {");
    expect(out).toMatch(/export const f = mutation\(\{ handler: \(ctx/);
    await same(source, out);
  });
  const el = "(async () => { found.items.push((await reach(ctx, id, box)).a.name); })()";
  const TOOLS = 'import { retry, settleAll } from "some-tools";\n';
  const UNSEEN = /collect .*not all that waits for `\S+.*` \(a\.ts:\d+\) is seen: what `jobs\.push\(.*` \(a\.ts:\d+\) does with it is not followed/;
  it.each<[string, string, RegExp]>([
    ["a list that a loop fills", app(`for (const k of kinds) { const name = k + "!"; found.items.push(name); jobs.push(${el}); }`), UNSEEN],
    ["a list that a callback fills", app(`kinds.forEach(() => { jobs.push(${el}); });`), UNSEEN],
    ["a list that is made of something else too", app(`jobs.push(${el}); await log(ctx as MutationCtx, "x"); jobs.push(${el});`), UNSEEN],
    ["a list of a package", app("await settleAll([reach(ctx, id, box), reach(ctx, id, box)]);", { some: TOOLS }), /collect stays async because it awaits `settleAll\(/],
    ["what a package runs", app("await retry(() => reach(ctx, id, box));", { some: TOOLS }), /collect stays async because it awaits `retry\(/],
    ["a list whose elements are of a record that is written to", app("await Promise.all([{ ctx, id }, { ctx, id }].map(HOW.one));", { some: "const HOW = { one: async (o: { ctx: QueryCtx; id: ItemId }) => { await reach(o.ctx, o.id, newBox()); } };\nHOW.one = async () => {};\n" }), /collect stays async because it awaits `Promise\.all`, over/],
    ["a list whose elements are of a record, by a key that has no type", app("await Promise.all([{ ctx, id }, { ctx, id }].map((HOW as any)[id === \"items:x\" ? \"one\" : \"one\"]));", { some: "const HOW = { one: async (o: { ctx: QueryCtx; id: ItemId }) => { await reach(o.ctx, o.id, newBox()); } };\n" }), /collect stays async because it awaits `Promise\.all`, over/],
  ])("a load that goes on in %s, which is not followed: that function stays, and the load is kept for the others", async (_, source, why) => {
    const { out, why: said } = run(source);
    expect(said).toMatch(why);
    expect(said).not.toMatch(/reach stays async|mutation f stays async/);
    expect(out).toContain("async function collect(");
    expect(out).toContain("return (box.pending ??= keep(() => {");
    expect(out).toMatch(/export const g = mutation\(\{ args: \{\}, handler: async \(ctx/);
    expect(out).toMatch(/export const f = mutation\(\{ handler: \(ctx/);
    await same(source, out);
  });
  it("elements that a function of a record makes: all of it converts", async () => {
    const source = app("const HOW = { one: async (o: { ctx: QueryCtx; id: ItemId }) => { void o; await reach(ctx, id, box); } }; await Promise.all([{ ctx, id }, { ctx, id }].map(HOW.one));");
    const out = await converts(source, /in Convex `\S+` keeps the failed load/);
    await same(source, out, "g");
    expect(out).toContain("runAll([{ ctx, id }, { ctx, id }].map((x) => () => HOW.one(x)))");
    expect(out).toContain("function collect(ctx: QueryCtx");
    expect(out).not.toContain("async");
  });
  it("elements that a function of a record makes, each with a cache of its own: nobody can ask for the failed load again", async () => {
    const source = app("await Promise.all([{ ctx, id }, { ctx, id }].map(HOW.one));", { isOwn: true, some: "const HOW = { one: async (o: { ctx: QueryCtx; id: ItemId }) => { await reach(o.ctx, o.id, newBox()); } };\n" });
    const { out } = run(source);
    await same(source, out, "g");
    expect(out).not.toContain("runAll(");
    expect(out).not.toContain("async");
  });
  it.each<[string, string]>([
    ["a function that a package makes at module level", app("await fromAll(ctx, id);", { some: `${TOOLS}const fromAll = retry((ctx: QueryCtx, id: ItemId) => reach(ctx, id));\n` })],
    ["a function that is not async, whose caller does not wait", app("warm(ctx, id, box);", { some: `${TOOLS}function warm(ctx: QueryCtx, id: ItemId, box: Box): void { retry(reach(ctx, id, box)); }\n` })],
    ["a function that is not async and gives what a package makes", app("const got = warm(ctx, id, box); found.isCut = !got;", { some: `${TOOLS}function warm(ctx: QueryCtx, id: ItemId, box: Box) { return retry(reach(ctx, id, box)); }\n` })],
    ["an async function that one which is not async drops", app("go(ctx, id, box);", { some: `${TOOLS}async function warm(ctx: QueryCtx, id: ItemId, box: Box) { retry(reach(ctx, id, box)); }\nfunction go(ctx: QueryCtx, id: ItemId, box: Box): number { void warm(ctx, id, box); return 1; }\n` })],
    ["a function that an action runs too", app(`for (const k of kinds) { const name = k + "!"; found.items.push(name); jobs.push(${el}); }`) + 'export const act = action({ args: {}, handler: async (ctx) => await collect(ctx as unknown as QueryCtx, "items:a" as ItemId, new Set(["a"])) });\n'],
  ])("a load that goes on in %s: nothing of it converts, for Ember runs that one", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/mutation f stays async because it awaits `reach`/);
    expect(out).not.toContain("keep(");
    expect(out).toContain("box.pending ??= (async () => {");
  });
  it("in the function that has the cache itself: nothing of it converts", () => {
    stays(app(`${push("a")} ${push("b")}`).replace("await Promise.all(jobs);", 'if (box.pending) found.items.push("there"); await Promise.all(jobs);'), /found|jobs|box/);
  });
});

describe("a map of a cache that is made where it is first needed", () => {
  const RUN = "type Run = { items?: Map<ItemId, Promise<Item>>; size?: number };\n";
  const app = (body: string, more = "") =>
    `${RUN}${more}async function itemOf(ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> {\n  ${body}\n}\n${f('const run: Run = {}; const out: string[] = []; for (const k of [...ids, id]) { try { out.push((await itemOf(ctx, run, k)).name); } catch { out.push("none"); } await ctx.db.patch("items:b" as ItemId, { name: "late" }); } return out;')}`;
  const KEPT = /in Convex `\S+` keeps the failed load/;
  const PUT = "if (hit) return await hit; const p = sure(ctx, id);";
  it.each<[string, string]>([
    ["with its value taken there", app(`const items = (run.items ??= new Map()); const hit = items.get(id); ${PUT} items.set(id, p); return await p;`)],
    ["and asked for an entry there", app(`const hit = (run.items ??= new Map()).get(id); ${PUT} run.items.set(id, p); return await p;`)],
    ["and given an entry there", app(`const hit = run.items?.get(id); ${PUT} (run.items ??= new Map()).set(id, p); return await p;`)],
    ["before a load is put in it", app(`const hit = run.items?.get(id); ${PUT} run.items ??= new Map(); run.items.set(id, p); return await p;`)],
    ["by an assignment of what is there or a new one", app(`const items = (run.items = run.items ?? new Map()); const hit = items.get(id); ${PUT} items.set(id, p); return await p;`)],
  ])("%s: keeps", async (_, source) => {
    expect(await converts(source, KEPT)).toContain("items?: Map<ItemId, Kept<Item>>");
  });
  it.each<[string, string, RegExp]>([
    ["a new one for each load, while it goes on", app(`const hit = run.items?.get(id); ${PUT} run.items = new Map(); run.items.set(id, p); return await p;`), /it is waited for later/],
    ["by a function of the app, while the load goes on", app(`const hit = run.items?.get(id); ${PUT} run.items ??= made(run); run.items.set(id, p); return await p;`, "const made = (run: Run) => { run.size = 1; return new Map<ItemId, Promise<Item>>(); };\n"), /it is waited for later/],
    ["and the load asks whether it is there", app(`const hit = run.items?.get(id); ${PUT.replace("sure(ctx, id)", "seen(ctx, run, id)")} run.items ??= new Map(); run.items.set(id, p); return await p;`, 'async function seen(ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> { const d = await sure(ctx, id); return run.items ? d : { ...d, name: "first" }; }\n'), /it is waited for later|run\.items/],
    ["by a value that may hold what the app did not put there", app(`const items = (run.items ??= JSON.parse("{}")); const hit = items.get(id); ${PUT} items.set(id, p); return await p;`), /items/],
  ])("%s: stays", (_, source, why) => {
    stays(source, why);
  });
});

it("a load that a trigger waits for, by a function given to `register` by its name, is followed as in one that is written there", () => {
  const source = (given: string) => `import { Triggers } from "convex-helpers/server/triggers";
type Run = { first?: Promise<Item> };
async function firstOf(ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> { return (run.first ??= sure(ctx, id)); }
async function changed(ctx: MutationCtx, change: { id: string }) { const run: Run = {}; await firstOf(ctx, run, "items:a" as ItemId); }
const triggers = new Triggers<any, MutationCtx>();
triggers.register("logs", ${given});
const own = customMutation(mutation, customCtx(triggers.wrapDB));
${f('const run: Run = {}; let n = 0; try { await firstOf(ctx, run, id); } catch { n = 1; } await log(ctx, "x"); await ctx.db.patch(id, { name: "late" }); try { return (await firstOf(ctx, run, id)).name; } catch { return n; }', "own")}`;
  for (const given of ["changed", "async (ctx, change) => { await changed(ctx, change); }"]) {
    const r = run(source(given));
    expect(r.why).not.toMatch(/firstOf stays async/);
    expect(r.kept).toMatch(/in Convex `\S+` keeps the failed load/);
  }
});

describe("a ctx put in a field of an object that is written there", () => {
  const WATCH = `type Box = { ctx: MutationCtx; seen: string[] };
function watch(db: MutationCtx["db"], seen: string[]): MutationCtx["db"] {
  return { ...db, patch: async (id: ItemId, value: Partial<Item>) => { seen.push("patch " + id); await db.patch(id, value); seen.push("done"); } } as MutationCtx["db"];
}
async function name(ctx: MutationCtx, id: ItemId) { await ctx.db.patch(id, { name: "named" }); return (await sure(ctx, id)).name; }
`;
  const app = (body: string, more = "") => `${WATCH}${more}function boxed(ctx: MutationCtx): Box {\n  ${body}\n}\n${f('const box = boxed(ctx); try { box.seen.push(await name(box.ctx, id)); } catch { box.seen.push("failed"); } return box.seen;')}`;
  // (Its `patch` adds to a list after it has written, which another write of the same turn may come before in Convex: an item.)
  const MORE = /^The app puts its own `ctx\.db\.patch` here \(a\.ts:\d+\), which does more than [^\n]*$/;
  it.each<[string, string]>([
    ["in the literal", app("const seen: string[] = []; return { ctx: { ...ctx, db: watch(ctx.db, seen) }, seen };")],
    ["after it", app("const box: Box = { ctx, seen: [] }; box.ctx = { ...ctx, db: watch(ctx.db, box.seen) }; return box;")],
    ["after it, in a branch", app("const box: Box = { ctx, seen: [] }; if (box.seen.length === 0) box.ctx = { ...ctx, db: watch(ctx.db, box.seen) }; return box;")],
  ])("%s: converts", async (_, source) => {
    expect(await converts(source, undefined, undefined, MORE)).toContain("patch: (id: ItemId, value: Partial<Item>) => {");
  });
  const PUT = "box.ctx = { ...ctx, db: watch(ctx.db, box.seen) };";
  it.each<[string, string, RegExp]>([
    ["of an object that it is given", app("const box: Box = { ctx, seen: [] }; fill(box, ctx); return box;", `function fill(box: Box, ctx: MutationCtx) { ${PUT} }\n`), /to code that is not followed/],
    ["of one that a name may hold another in place of", app(`let box: Box = { ctx, seen: [] }; ${PUT} return box;`), /to code that is not followed/],
    ["of one that a function gives", app(`const box = empty(ctx); ${PUT} return box;`, "const empty = (ctx: MutationCtx): Box => ({ ctx, seen: [] });\n"), /to code that is not followed/],
    ["by a computed name", app(`const box: Box = { ctx, seen: [] }; const at = "ctx" as const; box[at] = { ...ctx, db: watch(ctx.db, box.seen) }; return box;`), /to code that is not followed/],
    ["that has a setter of its own", app(`const box: Box = { get ctx() { return ctx; }, set ctx(v) { kept.push(v); }, seen: [] }; ${PUT} return box;`, "const kept: MutationCtx[] = [];\n"), /to code that is not followed/],
    ["and the object goes to a package", app(`const box: Box = { ctx, seen: [] }; ${PUT} keepAll(box); return box;`, 'import { keepAll } from "some-lists";\n'), /to code that is not followed/],
  ])("%s: stays", (_, source, why) => {
    stays(source, why);
  });
});

describe("a ctx with a run on it, put in a field of an object that is written there", () => {
  /** Builders that do put on the ctx what they are told to: Convex's, and the middleware it becomes. */
  type Def = { handler: (ctx: object, args: unknown) => unknown };
  const mutation = Object.assign((def: Def) => def, { use: (by: Def) => (def: Def) => ({ handler: (ctx: object, args: unknown) => def.handler({ ...ctx, ...(by.handler(ctx, args) as { ctx: object }).ctx }, args) }) });
  const customMutation = (_: unknown, by: { input: (ctx: object) => Promise<{ ctx: object }> }) => (def: Def) => ({ handler: async (ctx: object, args: unknown) => def.handler({ ...ctx, ...(await by.input(ctx)).ctx }, args) });
  const BUILDERS = { "./_generated/server": { mutation, query: mutation, internalMutation: mutation }, "convex-helpers/server/customFunctions": { customMutation } };
  const RUN = `type Tour = { items: Map<string, Promise<Item | null>>; names: string[] };
const newTour = (): Tour => ({ items: new Map(), names: [] });
const own = customMutation(mutation, { args: {}, input: async () => ({ ctx: { tour: newTour() }, args: {} }) });
async function read(ctx: MutationCtx, id: ItemId): Promise<Item | null> { return (await ctx.db.get(id)) as Item | null; }
async function itemOf(ctx: MutationCtx, id: ItemId) {
  const run = (ctx as { tour?: Tour }).tour;
  if (!run) return await read(ctx, id);
  let p = run.items.get(id);
  if (!p) { p = read(ctx, id); run.items.set(id, p); }
  const d = await p;
  if (d) run.names.push(d.name);
  return d;
}
async function lend(ctx: MutationCtx, id: ItemId) {
  const d = await itemOf(ctx, id);
  if (!d) throw new Error("none");
  await ctx.db.insert("logs", { name: d.name });
  if (d.name === "b") throw new Error("bad");
}
`;
  const WATCH = `const watch = <T extends object>(on: T, names: readonly string[]): T => new Proxy(on, { get(o, k, r) {
    const f = Reflect.get(o, k, r);
    if (typeof k !== "string" || !names.includes(k) || typeof f !== "function") return f;
    return (...a: unknown[]) => { box.wrote = true; return f.apply(o, a); };
  } });`;
  const PUT = 'box.ctx = { ...ctx, db: watch(ctx.db, ["insert", "patch"]) };';
  const app = (body: string, more = "", use = "await lend(w.ctx, k);") => `${RUN}type Box = { wrote: boolean; ctx: MutationCtx };
${more}function watched(ctx: MutationCtx) {
  ${body}
  return box;
}
${f(`const said: unknown[] = []; for (const k of [...ids, id]) { const w = watched(ctx); try { ${use} } catch (e) { said.push(w.wrote ? "wrote" : String(e)); } await ctx.db.patch("items:b" as ItemId, { name: "late" }); } return [said, (await itemOf(ctx, id))?.name, (ctx as { tour?: Tour }).tour?.names];`, "own")}`;
  // (What the app's `Proxy` answers for the database is not seen whole: an item.)
  const OWN = /^The app puts its own `ctx\.db` here, and what it does is not known: [^\n]*$/;
  it.each<[string, string, RegExp?]>([
    ["in the literal", app("const box = { wrote: false, ctx: { ...ctx } };")],
    ["after it", app(`const box = { wrote: false, ctx }; ${WATCH} ${PUT}`), OWN],
    ["after it, where it has a type", app(`const box: Box = { wrote: false, ctx }; ${WATCH} ${PUT}`), OWN],
    ["after it, the same one", app("const box = { wrote: true, ctx }; box.ctx = ctx;")],
    ["after it, in a branch", app(`const box = { wrote: false, ctx }; ${WATCH} if (!box.wrote) ${PUT}`), OWN],
    ["after it, and taken out by its name", app(`const box = { wrote: false, ctx }; ${WATCH} ${PUT}`, "", "const { ctx: inner } = w; await lend(inner, k);"), OWN],
  ])("%s: converts", async (_, source, item) => {
    expect(await converts(source, /keeps the failed load/, BUILDERS, item)).toContain("items: Map<string, Kept<Item | null>>");
  });
  const PLAIN = "box.ctx = { ...ctx };";
  it.each<[string, string]>([
    ["of an object that it is given", app("const box = { wrote: false, ctx }; fill(box, ctx);", `function fill(box: Box, ctx: MutationCtx) { ${PLAIN} }\n`)],
    ["of one that a name may hold another in place of", app(`let box = { wrote: false, ctx }; ${PLAIN}`)],
    ["of one that a function gives", app(`const box = empty(ctx); ${PLAIN}`, "const empty = (ctx: MutationCtx): Box => ({ wrote: false, ctx });\n")],
    ["of one under another name", app("const box = { wrote: false, ctx }; const other = box; other.ctx = { ...ctx };")],
    ["by a computed name", app('const box = { wrote: false, ctx }; const at = "ctx" as const; box[at] = { ...ctx };')],
    ["in a function in it", app(`const box = { wrote: false, ctx }; const put = () => { ${PLAIN} }; put();`)],
    ["that the literal does not have", app(`const box = { wrote: false } as Box; ${PLAIN}`)],
    ["that has a setter of its own", app(`const box: Box = { wrote: false, get ctx() { return ctx; }, set ctx(v) { others.push(v); } }; ${PLAIN}`, "const others: MutationCtx[] = [];\n")],
    ["beside a method that reads the object by any name", app(`const box = { wrote: false, ctx, of(k: string) { return (this as any)[k]; } }; ${PLAIN}`)],
    ["by `Object.assign`", app("const box = { wrote: false, ctx }; Object.assign(box, { ctx: { ...ctx } });")],
  ])("%s: stays", (_, source) => {
    const r = run(source);
    expect(r.why).toMatch(/where the analysis does not look/);
    expect(r.out).toContain("items: Map<string, Promise<Item | null>>");
    expect(r.out).toMatch(/export const f = own\(\{ handler: async/);
  });
});

describe("a list of loads of a memo that is not async, whose failure is caught", () => {
  const app = ({ test = "!all", block = "all = new Map(); byDb.set(ctx.db, all);", more = "", rates = "(await sure(ctx, id)).name" } = {}) => `type Run = { asked: Map<string, number>; isOpen: boolean };
const byDb = new WeakMap<object, Map<string, Promise<unknown>>>();
${more}function memo<T>(ctx: QueryCtx, run: Run, key: string, load: () => Promise<T>): Promise<T> {
  let all = byDb.get(ctx.db);
  if (${test}) { ${block} }
  const there = all.get(key) as Promise<T> | undefined;
  if (there) return there;
  const p = load();
  all.set(key, p);
  return p;
}
const ratesOf = (ctx: QueryCtx, run: Run, id: ItemId) => memo(ctx, run, "rates:" + id, async () => ${rates});
const classesOf = (ctx: QueryCtx, run: Run, id: ItemId) => memo(ctx, run, "classes:" + id, async () => { const d = (await ctx.db.get(id)) as Item | null; return d ? d.name : "none"; });
async function both(ctx: QueryCtx, run: Run, id: ItemId) { const [r, c] = await Promise.all([ratesOf(ctx, run, id), classesOf(ctx, run, id)]); return r + c; }
${f('const run: Run = { asked: new Map(), isOpen: false }; const said: string[] = []; for (const k of [...ids, id, ...ids]) { try { said.push(await both(ctx, run, k)); } catch (e) { said.push(String(e)); } await ctx.db.patch("items:b" as ItemId, { name: "late" }); await ctx.db.patch("items:c" as ItemId, { name: "later" }); } return said;')}`;
  it.each<[string, string]>([
    ["that makes its map when it is first asked", app()],
    ["the same, asked by the memo", app({ test: "!all || !byDb.has(ctx.db)" })],
    ["the same, in one statement each", app({ test: "all === undefined", block: "const made = new Map<string, Promise<unknown>>(); byDb.set(ctx.db, made); all = made;" })],
  ])("%s: `runAll`", async (_, source) => {
    const out = await converts(source, /in Convex `\S+` keeps the failed load/);
    expect(out).toContain("runAll([() => ratesOf(ctx, run, id), () => classesOf(ctx, run, id)])");
  });
  // (What a load reads after its first step, the start of every element has put there in Convex. After `runAll`'s first, only its own.)
  const SEEN = "const seen = new WeakMap<object, string[]>();\n";
  it.each<[string, string, RegExp]>([
    ["and puts in another map what a load reads", app({ block: "all = new Map(); byDb.set(ctx.db, all); run.asked.set(key, 1);", rates: "(await sure(ctx, id)).name + run.asked.size" }), /an element changes `run: Run`/],
    ["and adds to a list", app({ more: SEEN, block: "all = new Map(); byDb.set(ctx.db, all); seen.get(ctx.db)!.push(key);" }), /an element changes `seen = /],
    ["by a function of the app", app({ more: 'const made = (key: string) => { if (key.endsWith("x")) throw new Error("no " + key); return new Map<string, Promise<unknown>>(); };\n', block: "all = made(key); byDb.set(ctx.db, all);" }), /an element may throw before it is a Promise/],
    ["where what an earlier load changes says so", app({ test: "!all || run.isOpen", rates: "{ const d = await sure(ctx, id); run.isOpen = true; return d.name; }" }), /what `run: Run` \(a\.ts:\d+\) does is not known/],
    ["or fails", app({ block: 'if (key === "rates:items:x") throw new Error("no"); all = new Map(); byDb.set(ctx.db, all);' }), /an element may throw before it is a Promise/],
  ])("%s: stays", (_, source, why) => {
    stays(source, why);
  });
});

describe("a load that a helper of no ctx waits for, which stays async for what a package does", () => {
  const MEMO = `import { grade } from "some-grader";
type Run = { items: Map<ItemId, Promise<Item>> };
function itemOf(ctx: QueryCtx, run: Run, id: ItemId): Promise<Item> { const hit = run.items.get(id); if (hit) return hit; const p = sure(ctx, id); run.items.set(id, p); return p; }
async function rated(rules: string[], input: { item: () => Promise<Item> }): Promise<boolean> { const about = { item: () => input.item() }; return await grade(rules, async (r: string) => (await about.item()).name === r); }
`;
  const LOOP = f('const run: Run = { items: new Map() }; const out: string[] = []; for (const k of [...ids, id]) { try { out.push((await itemOf(ctx, run, k)).name); } catch (e) { out.push((e as Error).message); } await ctx.db.patch("items:b" as ItemId, { name: "late" }); } return out;');
  const app = (body: string, more = "", kind = "query") => `${MEMO}${more}${LOOP}export const g = ${kind}({ args: {}, handler: async (ctx: QueryCtx, { ids, id }: { ids: ItemId[]; id: ItemId }) => { const run: Run = { items: new Map() }; void ids; ${body} } });\n`;
  const ASK = 'rated(["a"], { item: () => itemOf(ctx, run, id) })';
  it.each<[string, string]>([
    ["by the query itself", app(`return await ${ASK};`)],
    ["for each of a list", app('return await Promise.all(ids.map((k) => rated(["a"], { item: () => itemOf(ctx, run, k) })));')],
    ["by another such helper", app('return await both({ item: () => itemOf(ctx, run, id) });', 'async function both(input: { item: () => Promise<Item> }) { return (await rated(["a"], input)) && (await rated(["b"], input)); }\n')],
  ])("and is waited for %s: that one stays, and the load is kept for the others", async (_, source) => {
    const { out, why, kept } = run(source);
    expect(why).toMatch(/query g stays async because it awaits/);
    expect(why).not.toMatch(/itemOf stays async|mutation f stays async/);
    expect(kept).toMatch(/in Convex `\S+` keeps the failed load/);
    expect(out).toMatch(/export const g = query\(\{ args: \{\}, handler: async \(ctx/);
    await same(source, out);
  });
  it.each<[string, string]>([
    ["an action has it too", `${app(`return await ${ASK};`)}export const act = action({ args: {}, handler: async (ctx, { id }: { id: ItemId }) => { const run: Run = { items: new Map() }; return await rated(["a"], { item: () => itemOf(ctx as unknown as QueryCtx, run, id) }); } });\n`],
    ["one that calls it drops its Promise", app("late({ item: () => itemOf(ctx, run, id) }); return 1;", 'function late(input: { item: () => Promise<Item> }): number { void rated(["a"], input); return 1; }\n')],
    ["not every call of it is seen", app(`return await ${ASK};`, "export const TOOLS: Record<string, unknown> = {};\n(TOOLS as any)[String(Math.random())] = rated;\n")],
    ["it is handed on as a value", app(`return await ${ASK};`, 'import { retry } from "some-tools";\nexport const again = retry(rated);\n')],
  ])("and %s: nothing of it converts", (_, source) => {
    const { out, why } = run(source);
    expect(why).toMatch(/mutation f stays async because it awaits `itemOf`/);
    expect(out).not.toContain("keep(");
  });
});

describe("a load that goes on beside what comes after it, and changes variables of its own runs", () => {
  /** `known` waits for something else before it waits for its load, so the load may change nothing that is there outside of it. */
  const app = (of: string, more = "") => {
    // (What a load is given counts as read: the caller's `trip`, only where it has to do with it.)
    const [given, trip] = of.includes("trip.") ? ["trip", "trip: Trip"] : ["id", "id: ItemId"];
    return `type Trip = { counts: Map<string, Promise<number>>; names: Set<string> };
const rowsOf = async (ctx: QueryCtx, table: "items" | "logs") => await ctx.db.query(table).collect();
async function known(ctx: QueryCtx, trip: Trip, id: ItemId): Promise<number> { const hit = trip.counts.get(id); if (hit) return await hit; const p = count(ctx, ${given}); trip.counts.set(id, p); await ctx.db.get(id); return await p; }
async function count(ctx: QueryCtx, ${trip}): Promise<number> { const { names, cut } = await namesOf(ctx, ${given}); return cut ? -names.size : names.size; }
${more}async function namesOf(ctx: QueryCtx, ${trip}): Promise<{ names: Set<string>; cut: boolean }> {
  ${of}
}
${f("const trip: Trip = { counts: new Map(), names: new Set() }; const out: unknown[] = []; for (const k of [...ids, id]) out.push(await known(ctx, trip, k)); return [out, trip.names.size];", "query")}`;
  };
  const OWN = "const names = new Set<string>(); let cut = false;";
  const ADD = "for (const r of rows) { if (names.size > 1) { cut = true; break; } names.add(r.name); }";
  const END = "return { names, cut };";
  it.each<[string, string]>([
    ["by functions in it, one after the other", app(`${OWN} const all = async () => { const rows = await rowsOf(ctx, "items"); ${ADD} }; const more = async () => { const rows = await rowsOf(ctx, "logs"); ${ADD} }; await all(); await more(); ${END}`)],
    ["by one that another one in it calls", app(`${OWN} async function all(table: "items" | "logs") { for (const r of await rowsOf(ctx, table)) put(r.name); } const put = (name: string) => { cut = names.has(name); names.add(name); }; await all("items"); await all("logs"); ${END}`)],
    ["by what is run for each of a list", app(`${OWN} const rows = await rowsOf(ctx, "items"); rows.forEach((r) => { if (names.has(r.name)) cut = true; names.add(r.name); }); ${END}`)],
    ["by what is run with what is waited for", app(`${OWN} await rowsOf(ctx, "items").then((rows) => { ${ADD} }); const put = (more: Row[]) => { cut ||= more.length > 9; }; put(await rowsOf(ctx, "logs")); ${END}`, "type Row = { name: string };\n")],
    ["by what is run for each of a list, all waited for", app(`${OWN} const tables = ["items", "logs"] as const; await Promise.all(tables.map(async (table) => { for (const r of await rowsOf(ctx, table)) names.add(r.name); })); ${END}`)],
  ])("%s: converts", async (_, source) => {
    await converts(source, undefined, undefined, undefined, TYPED);
  });
  const LATER = /starts what `trip\.counts` holds, and it is waited for later \(a\.ts:\d+\): it changes something/;
  const ALL = `const all = async () => { const rows = await rowsOf(ctx, "items"); ${ADD} };`;
  it.each<[string, string]>([
    ["of the caller's", app(`const names = trip.names; let cut = false; ${ALL} await all(); ${END}`)],
    ["of the caller's, or its own", app(`const names = trip.names ?? new Set<string>(); let cut = false; ${ALL} await all(); ${END}`)],
    ["of its own, that are given the caller's later", app(`let names = new Set<string>(); let cut = false; const take = () => { names = trip.names; }; ${ALL} take(); await all(); ${END}`)],
    ["in a list of its own that has the caller's", app(`${OWN} const by = new Map([["a", trip.names]]); const all = async () => { for (const r of await rowsOf(ctx, "items")) by.get("a")!.add(r.name); }; await all(); ${END}`)],
    ["of its own, which the caller is given while it goes on", app(`${OWN} trip.names = names; ${ALL} await all(); ${END}`)],
    ["by a function that it gives back", app(`${OWN} ${ALL} await all(); return { names, cut, more: () => { cut = true; } } as { names: Set<string>; cut: boolean };`)],
    ["by a function that one that it gives back calls", app(`${OWN} const put = () => { cut = true; }; ${ALL} await all(); put(); return { names, cut, more: () => put() } as { names: Set<string>; cut: boolean };`)],
    ["by a function that it gives to another", app(`${OWN} ${ALL} await all(); run(() => { cut = true; }); ${END}`, "const run = (go: () => void) => { go(); };\n")],
    ["of a function that gave back what changes them", app(`const c = counter(); for (const r of await rowsOf(ctx, "items")) c.put(r.name); return { names: c.names, cut: c.isCut() };`, "const counter = () => { const names = new Set<string>(); let cut = false; return { names, put: (x: string) => { cut = names.has(x); names.add(x); }, isCut: () => cut }; };\n")],
  ])("variables %s: stays", (_, source) => {
    stays(source, LATER, TYPED);
  });
  it("a variable of the function that starts it: stays", () => {
    const source = `${f('const counts = new Map<string, Promise<number>>(); let cut = false; const count = async () => { const all = async () => { for (const r of await ctx.db.query("items").collect()) cut = r.name === "b"; }; await all(); return cut ? 1 : 0; }; const known = async (k: ItemId) => { const hit = counts.get(k); if (hit) return await hit; const p = count(); counts.set(k, p); await ctx.db.get(k); return await p; }; const out: unknown[] = []; for (const k of ids) out.push([await known(k), cut]); return out;', "query")}`;
    stays(source, /starts what `counts` holds, and it is waited for later \(a\.ts:\d+\): it changes something \(`cut = false`/, TYPED);
  });
  it.each<[string, string]>([
    ["are not waited for", app(`${OWN} ${ALL} void all(); ${END}`)],
    ["run with what is not waited for", app(`${OWN} void rowsOf(ctx, "items").then((rows) => { ${ADD} }); ${END}`)],
    ["may still go on when a failure is caught", app(`${OWN} ${ALL} const bad = async () => { cut = true; await sure(ctx, "items:x" as ItemId); }; try { await Promise.all([bad(), all()]); } catch { cut = false; } ${END}`)],
  ])("functions in it that %s: stays", (_, source) => {
    stays(source, /namesOf stays async/, TYPED);
  });
});

describe("a `Proxy` of anything in the app, and a load that reads a member of what may be one", () => {
  /** `known` starts its load before it waits for something else, so the load may do nothing but read, and `lengthOf` is given what may be a `Proxy`. */
  const app = (more: string, reads = 'return (tag.text ?? "").length;') => `type Trip = { lengths: Map<string, Promise<number>> };
type Tag = { text?: string; box?: { wide: number }; print?: () => string };
${more}
async function known(ctx: QueryCtx, trip: Trip, id: ItemId): Promise<number> { const hit = trip.lengths.get(id); if (hit) return await hit; const p = load(ctx, id); trip.lengths.set(id, p); await ctx.db.get(id); return await p; }
async function load(ctx: QueryCtx, id: ItemId): Promise<number> { const row = await ctx.db.get(id); return lengthOf(JSON.parse(JSON.stringify(row ? { text: row.name, box: { wide: 2 } } : {})) as Tag); }
export function lengthOf(tag: Tag): number { ${reads} }
${f("const trip: Trip = { lengths: new Map() }; const out: unknown[] = []; for (const k of [...ids, id]) out.push(await known(ctx, trip, k)); return out;", "query")}`;
  const over = (handler: string, more = "") => `${more}const view = <T extends object>(of: T): T => new Proxy(of, ${handler});\nexport const viewed = (of: unknown) => view(of as object);\n`;
  /** The database is one of Convex's, as in an app: of what else is there, nothing says that its `system` has no `system`. */
  const COUNTED = TYPED.replace("type Reader = {", "type Reader = GenericDatabaseReader;\nexport interface GenericDatabaseReader { system: { get(id: string): Promise<object | null> };");
  /** One that counts the calls of two members, and wraps a third, once. It goes by any type, so what is read may be it. */
  const counting = ({ calls = "view(of) as any", key = 'key === "system" && ', of = 'QueryCtx["db"]' } = {}) => `export function counting(of: ${of}) {
  let calls = 0;
  let inner: object | undefined;
  const view = <T extends object>(at: T): T => new Proxy(at, {
    get(to, key) {
      const has = Reflect.get(to, key, to) as unknown;
      if (key === "print" || key === "send") return (...args: unknown[]) => { calls++; if (calls > 99) throw new Error("many"); return (has as (...args: unknown[]) => unknown).apply(to, args); };
      if (${key}typeof has === "object" && has !== null) { inner ??= view(has); return inner; }
      return typeof has === "function" ? has.bind(to) : has;
    },
  });
  return { of: ${calls}, calls: () => calls };
}
`;
  const PLAIN = "{ get: (to, key) => Reflect.get(to, key) }";
  it.each<[string, string]>([
    ["with no `get`", app(over("{}"))],
    ["that gives what its target has", app(over(PLAIN))],
    ["that gives what its target has, by its key", app(over("{ get(to: any, key) { return to[key]; } }"))],
    ["that gives a function of its target bound to it", app(over('{ get(to, key, self) { const has = Reflect.get(to, key, self) as unknown; return typeof has === "function" ? has.bind(to) : has; } }'))],
    ["that gives a `Proxy` of what is in it", app(over('{ get(to, key) { const has = Reflect.get(to, key) as unknown; return typeof has === "object" && has !== null ? view(has) : has; } }'), "return tag.box?.wide ?? 0;")],
    ["that gives a function of its own for some names", app(counting())],
    ["that gives a function of its own for some names, and a pattern", app(counting(), 'const { text, box } = tag; return (text ?? "").length + (box ? box.wide : 0);')],
    ["that gives a function of its own for some names, and a text of all of it", app(counting(), "return JSON.stringify(tag).length + `${tag.text}`.length;")],
    ["that gives a function of its own for some names, and what was thrown", app(counting(), 'try { return (tag.text ?? "").length; } catch (e) { return (e as { data?: { n?: number } } | null)?.data?.n ?? 0; }')],
    ["that gives a function of its own, and a member that is none", app(over('{ get(to, key) { const has = Reflect.get(to, key) as unknown; return typeof has === "function" ? () => 1 : has; } }'))],
  ])("%s: converts", async (_, source) => {
    await converts(source, undefined, undefined, undefined, COUNTED);
  });
  const ANYTHING = /starts what `trip\.lengths` holds, and it is waited for later \(a\.ts:\d+\): it changes something/;
  it.each<[string, string]>([
    // By what its `get` does.
    ["whose `get` writes to the database", app(`export const viewed = (ctx: MutationCtx, of: unknown) => new Proxy(of as object, { get(to, key) { void ctx.db.insert("logs", { name: "read" }); return Reflect.get(to, key); } });\n`)],
    ["whose `get` starts a function of the app that writes", app(over('{ get(to, key) { void log(CTX.at!, "read"); return Reflect.get(to, key); } }', "const CTX: { at?: MutationCtx } = {};\n"))],
    ["whose `get` changes what it was made with", app("export const viewed = (seen: { n: number }, of: unknown) => new Proxy(of as object, { get(to, key) { seen.n++; return Reflect.get(to, key); } });\n")],
    ["whose `get` changes its target", app(over("{ get(to: any, key) { to.seen = true; return to[key]; } }"))],
    ["whose `get` calls what it was given", app("export const viewed = (of: unknown, on: (key: unknown) => void) => new Proxy(of as object, { get(to, key) { on(key); return Reflect.get(to, key); } });\n")],
    // By what its `get` gives.
    ["whose `get` gives an object of its own", app(over("{ get: () => ({ wide: 1 }) }"))],
    ["whose `get` gives what it was made with", app("export const viewed = (box: unknown, of: unknown) => new Proxy(of as object, { get(to, key) { return key === \"box\" ? box : Reflect.get(to, key); } });\n")],
    ["whose `get` gives another member", app(over('{ get: (to, key) => Reflect.get(to, key === "text" ? "name" : key) }'))],
    ["whose `get` gives a member of another object", app(over("{ get: (to, key) => Reflect.get(OTHER, key) }", "const OTHER: object = {};\n"))],
    ["whose `get` may throw", app(over('{ get(to, key) { if (!(key in to)) throw new Error("none"); return Reflect.get(to, key); } }'))],
    ["whose `get` is async", app(over("{ get: async (to, key) => Reflect.get(to, key) }"))],
    ["whose `get` has a `this`", app(over("{ get(to, key) { void this; return Reflect.get(to, key); } }"))],
    ["that keeps one `Proxy` for each name", app(counting({ key: "" }))],
    ["that keeps one `Proxy` for two targets", app(counting({ calls: "[view(of) as any, view({})]" }))],
    ["that keeps one `Proxy` of a member of what goes by no type", app(counting({ of: "unknown", calls: "view(of as object) as any" }))],
    ["that keeps one `Proxy` of a member of what an object of the app has", app(counting({ of: "{ system: { at: number } }" }))],
    ["that gives a function of its own, which is called", app(counting(), 'return tag.print ? tag.print().length : 0;')],
    // By its handler.
    ["whose handler has a name", app("const HANDLER: ProxyHandler<object> = { get: (to, key) => Reflect.get(to, key) };\nexport const viewed = (of: unknown) => new Proxy(of as object, HANDLER);\n")],
    ["whose handler has all of another", app(over("{ ...HANDLER }", "const HANDLER: ProxyHandler<object> = {};\n"))],
    ["whose handler has a name that is worked out", app(over("{ [TRAP]: (to: object, key: string) => Reflect.get(to, key) }", 'const TRAP: "get" | "has" = "get";\n'))],
    ["whose `get` has a name", app(over("{ get }", "const get = (to: object, key: string | symbol): unknown => Reflect.get(to, key);\n"))],
    ["whose handler has a `set` too", app(over("{ get: (to, key) => Reflect.get(to, key), set: () => true }"))],
    ["whose handler has a `has`", app(over("{ has: () => true }"))],
    ["that can be revoked", app(`export const viewed = (of: unknown) => Proxy.revocable(of as object, ${PLAIN});\n`)],
    ["beside one that is not known", app(`${over(PLAIN)}export const made = (of: object) => Object.create(of, {}) as unknown;\n`)],
  ])("%s: stays", (_, source) => {
    stays(source, ANYTHING, COUNTED);
  });
  const KEEPS = `const wrap = <R extends object>(of: R): R => new Proxy(of, { get(to, key) { const has = Reflect.get(to, key) as unknown; if (key === "at" && typeof has === "object" && has !== null) { kept ??= wrap(has); return kept; } return has; } });`;
  /** The same, and another member that has a `Proxy` by the same function: `at` of that one is kept in the same place. */
  const ALSO = KEEPS.replace("return has; }", 'if (key === "by" && typeof has === "object" && has !== null) return wrap(has); return has; }');
  const PAIR = (all: string, one: string, two: string) => `let kept: object | undefined; ${all} const one = async () => { await ctx.db.get(id); return ${one}; }; const two = async () => ${two}; return await Promise.all([one(), two()]);`;
  it.each<[string, string, string?]>([
    // (By the type of a row it is no `Proxy` of anything.)
    ["a row, whose `get` counts, and the count is read there", 'const row = await ctx.db.get(id); const seen = { n: 0 }; const at = new Proxy(row!, { get(to, key) { seen.n++; return Reflect.get(to, key); } }); const name = async () => { await ctx.db.get(id); return at.name; }; const count = async () => { await ctx.db.get(id); await ctx.db.get(id); return seen.n; }; return await Promise.all([count(), name()]);'],
    ["an object, which is changed through it", "const box = { n: 0 }; const at = new Proxy(box as object, {}) as { n: number }; const put = async () => { await ctx.db.get(id); at.n = 1; }; const see = async () => { await ctx.db.get(id); await ctx.db.get(id); return box.n; }; return await Promise.all([see(), put()]);"],
    ["an object, which one changes that is read through it", "const box = { n: 0 }; const at = new Proxy(box as object, {}) as { n: number }; const put = async () => { await ctx.db.get(id); box.n = 1; }; const see = async () => { await ctx.db.get(id); await ctx.db.get(id); return at.n; }; return await Promise.all([see(), put()]);"],
    ["an object, of which one takes a text", "const box = { n: 0 }; const at = new Proxy(box as object, {}) as { n: number }; const put = async () => { await ctx.db.get(id); box.n = 1; }; const see = async () => { await ctx.db.get(id); await ctx.db.get(id); return JSON.stringify(at); }; return await Promise.all([see(), put()]);"],
    ["an object, of which two members keep theirs in one place", PAIR(`${ALSO} const all = wrap({ at: { n: 1 }, by: { at: { n: 2 } } });`, "all.at.n", "all.by.at.n")],
    ["an object of any type, of which two members keep theirs in one place", PAIR(`${ALSO} const all = wrap({ at: { n: 1 }, by: { at: { n: 2 } } } as any);`, "all.at.n", "all.by.at.n")],
    ["an object of any type, of which two members keep theirs in one place, in a text", PAIR(`${ALSO} const all = wrap({ at: { n: 1 }, by: { at: { n: 2 } } } as any);`, "JSON.stringify(all.at)", "JSON.stringify(all.by.at)")],
    ["an object, of which the member that is kept has one of that name", PAIR(`${KEEPS} const all = wrap({ at: { n: 1, at: { n: 2 } } });`, "all.at.n", "all.at.at.n")],
    ["an object, of which nothing says what the member that is kept has", PAIR(`${KEEPS} const all = wrap({ at: { n: 1, at: { n: 2 } } } as any);`, "all.at.n", "all.at.at.n")],
    // (Who reads `at` first keeps what is there then.)
    ["an object, of which one member has a `Proxy` that is kept, and is set again", `const box = { at: { n: 0 } }; let kept: object | undefined; ${KEEPS} const all = wrap(box); const put = async () => { await ctx.db.get(id); box.at = { n: 1 }; }; const see = async () => { await ctx.db.get(id); await ctx.db.get(id); return all.at.n; }; return await Promise.all([see(), put()]);`],
    ["an object, of which one member has a `Proxy` that is kept, and is set through it", `const box = { at: { n: 0 } }; let kept: object | undefined; ${KEEPS} const all = wrap(box); const put = async () => { await ctx.db.get(id); all.at = { n: 1 }; }; const see = async () => { await ctx.db.get(id); await ctx.db.get(id); return all.at.n; }; return await Promise.all([see(), put()]);`],
  ])("over %s: stays", (_, body) => {
    stays(f(body, "query"), /one reads or changes what the other writes/, TYPED);
  });
});

describe("how much was read so far, beside a read", () => {
  const USED = "const used = async () => { await ctx.db.get(id); return (await ctx.meta.getTransactionMetrics()).documentsRead.used; };";
  const BY_TURNS = /in Convex they go on by turns, one step at each `await`/;
  it.each<[string, string]>([
    ["that is done after its own", `${USED} return await Promise.all([used(), ctx.db.get(id)]);`],
    ["in a call that goes on beside it", `${USED} const two = async () => { await ctx.db.get(id); return await ctx.db.get(id); }; return await Promise.all([two(), used()]);`],
    ["in the same call, for each of a list", "return await Promise.all(ids.map(async (k) => { await ctx.db.get(k); return (await ctx.meta.getTransactionMetrics()).documentsRead.used; }));"],
  ])("%s: stays", (_, body) => {
    stays(f(body, "query"), BY_TURNS);
  });
  it("that is done at once, before it: converts", async () => {
    await converts(f(`${USED} return await Promise.all([ctx.db.get(id), used()]);`, "query"));
  });
});

describe("a method that is asked what it changes while that is being read, for it calls itself on an object that it makes", () => {
  // (`fill` keeps the object that it is given, and writes to what the cart within it kept: the object that this call was given.)
  it("what it writes to is what another call reads: stays, where it would answer 0 for 1", async () => {
    const source = `class Cart { kept?: { n: number }; fill(at: { n: number }, deep: boolean): void { const inner = new Cart(); if (deep) inner.fill(at, false); if (inner.kept) inner.kept.n = 1; this.kept = at; } }
${f("const box = { n: 0 }; const mark = async () => { await ctx.db.get(id); new Cart().fill(box, true); }; const see = async () => { await ctx.db.get(id); await ctx.db.get(id); return box.n; }; return await Promise.all([see(), mark()]);", "query")}`;
    stays(source, /it calls `see\(\)` beside `mark\(\)`, and one reads or changes what the other writes/);
    expect(await runConvex(load(HEAD + source, "f", HELPERS), { ids: [], id: "items:b" }, { items: [] })).toMatchObject({ value: [1, undefined] });
  });
});
