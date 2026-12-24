// `ember migrate convex` (#238): caches of Promises and writes of a `Promise.all`, in the shapes that an app of some size
// gives them: a run object that is handed down helpers and may come in an optional argument, a memo kept by `ctx.db`
// whose failed load is caught, writes in a helper that a record of functions holds. Each shape has rows that convert, whose
// output does what the original does (convex-sim.ts), and rows that stay, each with the reason its item gives.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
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
function run(source: string) {
  const dir = join(TMP, `migrate-cache-shapes-${process.pid}-${seq++}`, "convex");
  const file = join(dir, "a.ts");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, HEAD + source);
  writeFileSync(join(dir, "../package.json"), "{}");
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  const out = r.outputs["a.ts"] ?? HEAD + source;
  return { out, why: r.findings.filter((x) => x.severity === "manual").map((x) => x.message).join("\n") };
}
const builder = Object.assign((def: unknown): unknown => def, { use: (): unknown => builder });
const HELPERS = { "./_generated/server": { query: builder, mutation: builder, internalMutation: builder }, "convex-helpers/server/customFunctions": { customMutation: () => builder, customCtx: builder } };
/** The converted `f` against the original: rows that are there, that are missing, that are asked for twice. */
async function converts(source: string): Promise<string> {
  const { out, why } = run(source);
  expect(why).toBe("");
  expect(out).toMatch(/export const f = \w+\(\{ (args: \{\}, )?handler: (go|\(ctx)/);
  const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:a", "items:b"], ["items:x", "items:x", "items:c"], ["items:c", "items:x", "items:a"], []])
    for (const id of ["items:x", "items:b"]) expect(runEmber(load(out, "f", HELPERS), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + source, "f", HELPERS), { ids, id }, rows));
  return out;
}
/** What stays async, which Ember refuses to run, with an item that says why. */
function stays(source: string, why: RegExp): void {
  const r = run(source);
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

describe("a memo kept by `ctx.db`, whose failed load is caught", () => {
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
    ["written by the other elements of a list", f(`const out: string[] = []; await Promise.all(ids.map(async (k) => { try { out.push((await known(ctx, k)).name); } catch { ${PUT} } })); return out;`)],
  ]))("%s: stays", (_, source) => {
    stays(source, /in Convex `memos` keeps the failed load and answers the next one that asks with the same error, .* \(it reads a table that \w+ \(a\.ts:\d+\) writes\)/);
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
    ["a record that goes where it is not seen", `import { start } from "some-lib";\nconst JOBS = { wipe };\nstart(JOBS);\n${f("return await JOBS.wipe(ctx, ids);")}`, /`Promise\.all\(.*, whose failure may be caught at a\.ts:\d+|not only queries and mutations may call it/],
  ])("%s: stays", (_, source, why) => {
    stays(HELD + source, why);
  });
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
