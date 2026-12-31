// `ember migrate convex` (#774): a function that never waits, and takes an entry out of a cache of Promises. In a cache of values the
// entry is the value: it has no `then`, and is no `Promise`. So what each such function does with it is asked (`asPromise` in caches.ts),
// and the cache stays one of Promises where a value would not do. Nor does a value for a test: the Promise of a row that is not there
// counts as there. No type says that a result is not empty (`row!`), so a test is written as `has`, or it has an item.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { items: [{ _id: "items:a", _creationTime: 1, title: "a" }] };
const ARGS = { id: "items:a" };
/** The Promise of a row that is not there counts as there, and its result does not. */
const NO_ROW = { id: "items:none" };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-cache-entries-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
/** `watch` never waits, and does `body` with the cache of `kit`, which has the item by then. */
const app = (body: string, { kit = "kit: Kit", more = "" } = {}) => `import { query, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; title: string };
type Kit = { items: Map<Id, Promise<Item | null>> };
function itemOf(ctx: QueryCtx, id: Id, kit: Kit): Promise<Item | null> {
  const hit = kit.items.get(id);
  if (hit) return hit;
  const made = ctx.db.get(id) as Promise<Item | null>;
  kit.items.set(id, made);
  return made;
}
${more}
function watch(${kit}, id: Id): unknown { ${body} }
export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id }: { id: Id }) => {
  const kit: Kit = { items: new Map() };
  const item = await itemOf(ctx, id, kit);
  return [item?.title, watch(kit, id)];
} });
`;
type Extra = { kit?: string; more?: string };

describe("an entry of a cache of Promises", () => {
  it.each<[string, string, unknown, string, Extra?]>([
    ["has its `then` called", "const kept = kit.items.get(id)!; void kept.then((x) => x?.title); return 1;", 1, "kept.then"],
    ["has its `then` called, by an `any`", "const kept = (kit as any).items.get(id); kept.then((x: Item) => x.title); return 1;", 1, "kept.then"],
    ["has its `then` called, of a parameter that is an `any`", "const kept = kit.items.get(id); void kept.then((x: Item) => x.title); return 1;", 1, "kept.then", { kit: "kit: any" }],
    ["has its `finally` called", "const kept = kit.items.get(id)!; void kept.finally(() => 1); return 1;", 1, "kept.finally"],
    ["is asked whether it is a `Promise`", "const kept = kit.items.get(id); return kept instanceof Promise;", true, "kept instanceof Promise"],
    ["is asked for it where it is taken out", "return kit.items.get(id) instanceof Promise;", true, "instanceof Promise"],
    ["is asked for it by a variable that gets it later", "let kept; kept = kit.items.get(id); return kept instanceof Promise;", true, "kept"],
    ["is asked whether it has a `then`", 'const kept = kit.items.get(id)!; return "then" in kept;', true, '"then" in kept'],
    ["is asked for the type of its `then`", "const kept = (kit as any).items.get(id); return typeof kept?.then;", "function", "kept?.then"],
    ["is read as the value that it is not", 'return (kit as any).items.get(id)?.title ?? "none";', "none", "title"],
    ["is made a text", "return String(kit.items.get(id));", "[object Promise]", "String(kit.items.get(id))"],
    ["is asked by a function of the app that is given it", "return isOne(kit.items.get(id));", true, "x instanceof Promise", { more: "function isOne(x: unknown): boolean { return x instanceof Promise; }" }],
    ["is asked by who calls the function that gives it", "return peek(kit, id) instanceof Promise;", true, "peek(kit, id) instanceof Promise", { more: "function peek(kit: Kit, id: Id) { return kit.items.get(id); }" }],
  ])("stays a Promise where it %s", async (_, body, answer, at, extra) => {
    const source = app(body, extra);
    expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value: ["a", answer] });
    const { out, said } = migrate(source);
    expect(out).toContain("items: Map<Id, Promise<Item | null>>");
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toContain("may need an entry of it to be a Promise, and once synchronous it is the value. `await` the entry there, and use what it gives");
    expect(said.join("\n")).toContain(at);
  });
  it.each<[string, string, unknown, Extra?]>([
    ["by its truth", "const kept = kit.items.get(id); return kept ? 1 : 0;", 1],
    ["by `if`, and is put in the cache again", "const kept = kit.items.get(id); if (kept) kit.items.set(id, kept); return !!kept;", true],
    ["by `!`", 'const kept = kit.items.get(id); if (!kept) return "cold"; return "warm";', "warm"],
    ["by `!== undefined`", "const kept = kit.items.get(id); return kept !== undefined;", true],
    ["by `=== undefined`", "const kept = kit.items.get(id); return kept === undefined;", false],
    ["by `!== undefined`, and is put in the cache again", "const kept = kit.items.get(id); if (kept !== undefined) kit.items.set(id, kept); return kit.items.size;", 1],
    ["by `!= null`", "const kept = kit.items.get(id); return kept != null;", true],
    ["by `=== null`", "const kept = kit.items.get(id); return kept === null;", false],
    ["by `??`", "const kept = kit.items.get(id) ?? null; return kept === null;", false],
    ["by `??`, of the name", 'const kept = kit.items.get(id); const it = kept ?? "none"; return it === "none";', false],
    ["by `&&`", "const kept = kit.items.get(id); return (kept && 1) === 1;", true],
    ["by who calls the function that gives it", "return peek(kit, id) ? 1 : 0;", 1, { more: "function peek(kit: Kit, id: Id) { return kit.items.get(id); }" }],
    ["by `!== undefined`, by who calls the function that gives it", "return peek(kit, id) !== undefined;", true, { more: "function peek(kit: Kit, id: Id) { return kit.items.get(id); }" }],
  ])("stays a Promise where a name of it is asked whether it is there: %s", async (_, body, answer, extra) => {
    const source = app(body, extra);
    expect(await runConvex(load(source, "f"), NO_ROW, ROWS)).toMatchObject({ value: [undefined, answer] });
    const { out, said } = migrate(source);
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toContain("asks by its value whether an entry of it is there: a Promise always counts as there, and once synchronous a result with nothing in it does not. Ask `kit.items.has(key)`");
  });
  it.each<[string, string, unknown, Extra?]>([
    ["is asked whether it is there", "return kit.items.get(id) !== undefined;", true],
    ["is asked whether it is there, by its truth", "return kit.items.get(id) ? 1 : 0;", 1],
    ["is asked whether it is there, by an `any`", "return !!(kit as any).items.get(id);", true],
    ["is asked whether it is not there", "return kit.items.get(id) === undefined;", false],
    ["is asked whether it is there, by `== null`", "return kit.items.get(id) == null;", false],
    ["is counted by its key", "return kit.items.has(id);", true],
    ["is put in the cache again", "kit.items.set(id, kit.items.get(id)!); return kit.items.size;", 1],
  ])("is its value where it %s", async (_, body, answer, extra) => {
    const source = app(body, extra);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toMatch(/handler: \(ctx/);
    for (const [args, title] of [[ARGS, "a"], [NO_ROW, undefined]] as const) {
      const was = await runConvex(load(source, "f"), args, ROWS);
      expect(was).toMatchObject({ value: [title, answer] });
      expect(runEmber(load(out, "f"), args, ROWS)).toEqual(was);
    }
  });
});

/** Loads by the type that they say, which an empty result may have: a row that is not there, `""`, `0`, `false`. */
const LOADS: Array<[name: string, type: string, body: string]> = [
  ["a row or `null`", "Item | null", "return row;"],
  ["`row!`", "Item", "return row!;"],
  ["`row as Item`", "Item", "return row as Item;"],
  ["`rows[0]` of an `Item[]`", "Item", "const rows: Item[] = row ? [row] : []; return rows[0];"],
  ["a member of a `Record`", "Item", "const by: Record<string, Item> = {}; if (row) by[id] = row; return by[id];"],
  ["a text", "string", 'return row ? row.title : "";'],
  ["a number", "number", "return row ? 1 : 0;"],
  ["a boolean", "boolean", "return !!row;"],
  ["a text that goes by `{}`", "{}", 'return row ? row.title : "";'],
  ["a text that goes by `{ length: number }`", "{ length: number }", 'return row ? row.title : "";'],
];
const loader = (type: string, body: string, { memo, write = "" }: { memo: string; write?: string }, more: string, inner: string) => `import { ${write ? "mutation, type MutationCtx as QueryCtx" : "query, type QueryCtx"} } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; title: string };
type Kit = { items: Map<Id, Promise<${type}>> };
async function loadOf(ctx: QueryCtx, id: Id): Promise<${type}> { ${write}const row = (await ctx.db.get(id)) as Item | null; ${body} }
function itemOf(ctx: QueryCtx, id: Id, kit: Kit): Promise<${type}> { ${memo} }
${more}export const f = ${write ? "mutation" : "query"}({ args: {}, handler: async (ctx: QueryCtx, { id }: { id: Id }) => { const kit: Kit = { items: new Map() }; ${inner} } });
`;
const HAS = "if (!kit.items.has(id)) kit.items.set(id, loadOf(ctx, id)); return kit.items.get(id)!;";
const TESTS: Array<[test: string, there: unknown]> = [
  ["KEPT ? 1 : 0", 1],
  ["!KEPT", false],
  ["KEPT !== undefined", true],
  ["KEPT === undefined", false],
  ["KEPT != null", true],
];
const same = async (source: string, out: string, value?: unknown) => {
  for (const args of [ARGS, NO_ROW]) {
    const was = await runConvex(load(source, "f"), args, ROWS);
    if (value !== undefined) expect(was).toMatchObject({ value });
    expect(runEmber(load(out, "f"), args, ROWS)).toEqual(was);
  }
};

describe.each(LOADS)("a test of an entry whose load gives %s", (_, type, body) => {
  it.each(TESTS)("`%s`: has an item by a name in a function that never waits, and is `has` elsewhere", async (test, there) => {
    const get = "kit.items.get(id)";
    const by = `const kept = ${get}; return ${test.replace("KEPT", "kept")};`;
    const direct = `return ${test.replace("KEPT", get)};`;
    const named = loader(type, body, { memo: HAS }, `function watch(kit: Kit, id: Id): unknown { ${by} }\n`, "await itemOf(ctx, id, kit); return watch(kit, id);");
    expect(await runConvex(load(named, "f"), NO_ROW, ROWS)).toMatchObject({ value: there });
    expect(migrate(named).said.join("\n")).toContain("Ask `kit.items.has(key)`");
    for (const source of [
      loader(type, body, { memo: HAS }, `function watch(kit: Kit, id: Id): unknown { ${direct} }\n`, "await itemOf(ctx, id, kit); return watch(kit, id);"),
      loader(type, body, { memo: HAS }, "", `await itemOf(ctx, id, kit); ${direct}`),
      loader(type, body, { memo: HAS }, "", `await itemOf(ctx, id, kit); ${by}`),
    ]) {
      const { out, said } = migrate(source);
      expect(said).toEqual([]);
      expect(out).toMatch(/return !?\(?kit\.items\.has\(id\)/);
      await same(source, out, there);
    }
  });
  // The test decides only whether to load. An empty result is loaded again, which gives the same; a load that writes is not made twice.
  it.each<[string, string]>([
    ["`if (hit) return hit`", "const hit = kit.items.get(id); if (hit) return hit; const made = loadOf(ctx, id); kit.items.set(id, made); return made;"],
    ["`if (hit !== undefined) return hit`", "const hit = kit.items.get(id); if (hit !== undefined) return hit; const made = loadOf(ctx, id); kit.items.set(id, made); return made;"],
    ["`let p`, `if (!p)`", "let p = kit.items.get(id); if (!p) { p = loadOf(ctx, id); kit.items.set(id, p); } return p;"],
    ["`??`", "const p = kit.items.get(id) ?? loadOf(ctx, id); kit.items.set(id, p); return p;"],
    ["`has`", HAS],
    ["a test of the call", "if (!kit.items.get(id)) kit.items.set(id, loadOf(ctx, id)); return kit.items.get(id)!;"],
  ])("the memo itself converts: %s", async (_, memo) => {
    for (const write of ["", 'await ctx.db.insert("logs", { id }); ']) {
      const source = loader(type, body, { memo, write }, "", "const x = await itemOf(ctx, id, kit); const y = await itemOf(ctx, id, kit); return [x, y, x === y];");
      const { out, said } = migrate(source);
      expect(said).toEqual([]);
      expect(out).toMatch(/handler: \(ctx/);
      await same(source, out);
    }
  });
});

/** A handler with a cache of rows. `more`: a function beside it. */
const inHandler = (body: string, { map = "Map<Id, Promise<Item | null>>", more = "" } = {}) => `import { query, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; title: string };
type Kit = { items: ${map} };
async function loadOf(ctx: QueryCtx, id: Id): Promise<Item> { const row = (await ctx.db.get(id)) as Item | null; return row!; }
${more}
export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id }: { id: Id }) => { const map: ${map} = new Map(); const a = "items:a" as Id; const none = "items:none" as Id; ${body} } });
`;
const PUT = "map.set(id, loadOf(ctx, id)); await map.get(id); ";

describe("an entry that may be set to nothing", () => {
  const OPEN = { map: "Map<Id, Promise<Item | null> | undefined>" };
  const PEEK = { more: "function peek(map: Map<Id, Promise<Item | null>>, id: Id): Promise<Item | null> { return map.get(id)!; }" };
  it.each<[string, string, unknown, Parameters<typeof inHandler>[1]?]>([
    ["`undefined`", `${PUT}map.set(id, undefined); const k = map.get(id); return k ? 1 : 0;`, 0, OPEN],
    ["`undefined`, asked with `===`", `${PUT}map.set(id, undefined); const k = map.get(id); return k === undefined;`, true, OPEN],
    ["`undefined`, asked by the call", `${PUT}map.set(id, undefined); return map.get(id) ? 1 : 0;`, 0, OPEN],
    ["a load by a condition", "for (const i of [id, none]) map.set(i, i === id ? undefined : loadOf(ctx, i)); await map.get(none); const k = map.get(id); return k ? 1 : 0;", 0, OPEN],
    ["`undefined!`", `${PUT}map.set(id, undefined!); const k = map.get(id); return k !== undefined;`, false],
    ["`undefined as any`", `${PUT}map.set(id, undefined as any); return map.get(id) !== undefined;`, false],
    ["an entry that is not there", `${PUT}map.set(id, map.get(none)!); const k = map.get(id); return k ? 1 : 0;`, 0],
    ["an entry that is not there, by a name", `${PUT}const no = map.get(none)!; map.set(id, no); return map.get(id) ? 1 : 0;`, 0],
    ["what a function gives for one that is not there", `${PUT}map.set(id, peek(map, none)); return map.get(id) ? 1 : 0;`, 0, PEEK],
    ["a name that a load leaves empty again", `${PUT}let p: Promise<Item> | undefined = loadOf(ctx, id); await p; p = undefined; map.set(id, p!); return map.get(id) ? 1 : 0;`, 0],
  ])("%s: its key is there and it is not, so the cache stays", async (_, body, value, more) => {
    const source = inHandler(body, more);
    expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value });
    const { out, said } = migrate(source);
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(/is not known to be a Promise, and where it is `undefined` its key is there and no entry is: put only Promises in `map`, `delete` the key instead, and ask `map\.has\(key\)`/);
  });
  it.each<[string, string, unknown]>([
    ["its key is deleted", `${PUT}map.delete(id); const k = map.get(id); return k ? 1 : 0;`, 0],
    ["both branches load", "map.set(id, id === none ? loadOf(ctx, none) : loadOf(ctx, id)); await map.get(id); const k = map.get(id); return k ? 1 : 0;", 1],
    ["a name has a load by then", "let p = map.get(id); if (!p) p = loadOf(ctx, id); map.set(id, p); await p; return map.get(id) ? 1 : 0;", 1],
    ["it is put there again only where it is there", `${PUT}const kept = map.get(id); if (kept) map.set(id, kept); return map.get(id) ? 1 : 0;`, 1],
  ])("converts where %s", async (_, body, value) => {
    const source = inHandler(body);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("map.has(id) ? 1 : 0");
    await same(source, out, value);
  });
});

describe("a cache that may not be there itself", () => {
  it.each<[string, unknown, unknown]>([
    ["return { isCached: KEPT !== undefined };", { isCached: true }, { isCached: false }],
    ["return { isCached: KEPT != null };", { isCached: true }, { isCached: false }],
    ["return { isCached: !!KEPT, isCold: !KEPT };", { isCached: true, isCold: false }, { isCached: false, isCold: true }],
    ["return { isCold: KEPT === undefined };", { isCold: false }, { isCold: true }],
    ['return (KEPT !== undefined) === false ? "cold" : "warm";', "warm", "cold"],
    ['return KEPT !== undefined ? "warm" : "cold";', "warm", "cold"],
    ['if (KEPT !== undefined && id) return "warm"; return "cold";', "warm", "cold"],
  ])("%s", async (test, there, none) => {
    const get = "kk?.items.get(id)";
    for (const body of [`const k = ${get}; ${test.replaceAll("KEPT", "k")}`, test.replaceAll("KEPT", get)]) {
      const source = inHandler(`${PUT}const kit: Kit = { items: map }; const kk = pick(kit, id); ${body}`, { more: 'function pick(kit: Kit, id: Id): Kit | undefined { return id === "items:a" ? kit : undefined; }' });
      expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value: there });
      expect(await runConvex(load(source, "f"), NO_ROW, ROWS)).toMatchObject({ value: none });
      const { out, said } = migrate(source);
      expect(said).toEqual([]);
      expect(out).toContain("kk?.items.has(id)");
      await same(source, out);
    }
  });
  it("nor its map: `maps.get(name)?.get(id) !== undefined`", async () => {
    const source = inHandler(`const maps = new Map<string, Map<Id, Promise<Item>>>(); if (id === a) maps.set("y", new Map()); maps.get("y")?.set(id, loadOf(ctx, id)); await maps.get("y")?.get(id); return { isCached: maps.get("y")?.get(id) !== undefined };`);
    expect(await runConvex(load(source, "f"), NO_ROW, ROWS)).toMatchObject({ value: { isCached: false } });
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    await same(source, out);
  });
});

describe("a test of an entry by which more is done than to load it, where the row is missing and its type hides that", () => {
  it.each<[string, string, unknown]>([
    ["it waits, and gives something else", `${PUT}const k = map.get(id); if (k) { await k; return "there"; } return "cold";`, "there"],
    ["it loads another", `${PUT}let p = map.get(id); if (!p) p = loadOf(ctx, a); return (await p) ? 1 : 0;`, 0],
    ["it loads another, by `||`", `${PUT}const k = map.get(id); return (await (k || loadOf(ctx, a))) ? 1 : 0;`, 0],
    ["it gives it in an object", `${PUT}const k = map.get(id); return k ? { v: (await k) ?? "none" } : null;`, { v: "none" }],
    ["it counts, and waits", `${PUT}let hits = 0; const k = map.get(id); if (k) { hits++; await k; } return hits;`, 1],
    ["it counts what it loads", "let loads = 0; for (const i of [id, id]) { let p = map.get(i); if (!p) { loads++; p = loadOf(ctx, i); map.set(i, p); } await p; } return loads;", 1],
    ["another function loads it for that key", `map.set(id, loadOf(ctx, a)); await map.get(id); map.set(none, loadOf(ctx, none)); const hit = map.get(none); if (hit) return (await hit) ?? "none"; const made = loadOf(ctx, a); map.set(none, made); return await made;`, "none"],
  ])("%s", async (_, body, value) => {
    const source = inHandler(body, { map: "Map<Id, Promise<Item>>" });
    expect(await runConvex(load(source, "f"), NO_ROW, ROWS)).toMatchObject({ value });
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toMatch(/map\.has\(/);
    await same(source, out);
  });
  it("the mutation writes its row between two loads", async () => {
    const source = inHandler('const itemOf = (key: Id) => { let p = map.get(key); if (!p) { p = loadOf(ctx, key); map.set(key, p); } return p; }; const first = (await itemOf(id)) ?? "none"; await ctx.db.patch(id, { title: "late" }); return [first, (await itemOf(id)) ?? "none"];', { map: "Map<Id, Promise<Item>>" })
      .replace("query, type QueryCtx", "mutation, type MutationCtx as QueryCtx").replace("= query(", "= mutation(").replace("return row!;", 'return row?.title === "late" ? row : undefined!;');
    expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value: ["none", "none"] });
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    await same(source, out);
  });
});
