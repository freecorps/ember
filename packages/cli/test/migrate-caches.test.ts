// `ember migrate convex` (#238 item 6) on caches of Promises: a `Map` filled with loads as they are asked for, a single
// `let` slot, a module-level `WeakMap` keyed by `ctx`. They convert when every use is seen, every load is synchronous,
// and an entry that holds `null` is still told from one that is missing. Each pattern has its before/after and the case
// where the function stays as it was, with a manual item that names the replacement. The fixture app
// (fixtures/convex-app/convex/caches.ts) runs the converted ones on the engine; packages/server/test/ctx-identity.test.ts
// holds what the `WeakMap` rests on.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, rootsJson, type MigrateResult } from "../src/migrate/index.ts";
import { load, runConvex, runEmber, unchecked } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { action, query, mutation, type ActionCtx, type QueryCtx, type MutationCtx } from "./_generated/server";
type Id<T extends string> = string & { __tableName: T };
type Item = { _id: Id<"items">; _creationTime: number; name: string };
type ItemId = Id<"items">;
async function item(ctx: QueryCtx, id: ItemId): Promise<Item | null> {
  return await ctx.db.get(id);
}
async function sure(ctx: QueryCtx, id: ItemId): Promise<Item> {
  const d = await ctx.db.get(id);
  if (!d) throw new Error("no item");
  return d as Item;
}
async function twin(ctx: QueryCtx, id: ItemId): Promise<Item | null> {
  const d = await sure(ctx, id);
  return await ctx.db.query("items").withIndex("by_name", (q) => q.eq("name", d.name)).first();
}
async function nick(ctx: QueryCtx, id: ItemId): Promise<string | undefined> {
  return (await item(ctx, id))?.name;
}
async function size(ctx: QueryCtx, id: ItemId): Promise<number> {
  return (await sure(ctx, id)).name.length;
}
`;
let seq = 0;
function run(source: string, head = HEAD) {
  const text = `${head}// --\n${source}`;
  const dir = join(TMP, `migrate-caches-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), text);
  writeFileSync(join(dir, "../package.json"), "{}");
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  const out = r.outputs["a.ts"] ?? text;
  const manual = r.findings.filter((x) => x.severity === "manual");
  const code = out.slice(out.indexOf("// --\n") + 6);
  return { r, manual, code, head: out.slice(0, out.indexOf("// --\n")), out: unchecked(code), why: manual.map((x) => x.message).join("\n") };
}
const q = (body: string, args = "{ ids, id }: { ids: ItemId[]; id: ItemId }") => `export const f = query({ handler: async (ctx, ${args}) => {\n${body}\n} });\n`;
const m = (body: string) => `export const f = mutation({ handler: async (ctx: MutationCtx, { ids, id }: { ids: ItemId[]; id: ItemId }) => {\n${body}\n} });\n`;
const sync = (s: string) => s.replace("handler: async ", "handler: ");
/** What stays, but for a call that is synchronous now and has a `.then()` or a `.finally()` after it: that still waits for a Promise. */
const stays = (s: string) => s.replace(/(item\(ctx, id\)|ctx\.db\.query\("items"\)\.collect\(\))(?=\.(then|finally)\()/g, "(async () => $1)()");
const NULLABLE = "  const cache = new Map<ItemId, Promise<Item | null>>();\n";
const LOAD = (load: string) => `  const load = (key: ItemId) => {
    let p = cache.get(key);
    if (!p) {
      p = ${load}(ctx, key);
      cache.set(key, p);
    }
    return p;
  };\n`;

/** It holds what `keep` gives, since results alone would answer otherwise (`why`), and the converted `f` does what the original does. */
async function keeps(source: string, why: RegExp): Promise<void> {
  const { r, manual } = run(source);
  expect(manual.map((x) => x.message)).toEqual([]);
  expect(r.findings.filter((x) => x.code === "kept-load").map((x) => x.message).join("\n")).toMatch(why);
  const out = r.outputs["a.ts"]!;
  expect(out).toMatch(/\bkeep\(\(\) => /);
  const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
  for (const ids of [["items:a", "items:a", "items:b"], ["items:x", "items:x", "items:c"], ["items:c", "items:x"], []])
    for (const id of ["items:x", "items:b"]) expect(runEmber(load(out, "f"), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + source, "f"), { ids, id }, rows));
}

describe("a cache that converts", () => {
  it.each<[string, string, string]>([
    [
      "a cached null is still cached: `!p` asks for undefined",
      q(`${NULLABLE}${LOAD("item")}  return await Promise.all(ids.map((k) => load(k)));`),
      sync(q(`  const cache = new Map<ItemId, Item | null>();\n${LOAD("item").replace("!p", "p === undefined")}  return ids.map((k) => load(k));`)),
    ],
    [
      "a result that is always an object keeps its tests",
      q(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  return (await load(id)).name;`),
      sync(q(`  const cache = new Map<ItemId, Item>();\n${LOAD("sure")}  return load(id).name;`)),
    ],
    [
      "`cache.get(key) ?? load(key)`",
      q(`${NULLABLE}  const p = cache.get(id) ?? item(ctx, id);\n  cache.set(id, p);\n  return await p;`),
      sync(q("  const cache = new Map<ItemId, Item | null>();\n  const p = cache.has(id) ? (cache.get(id) as Item | null) : item(ctx, id);\n  cache.set(id, p);\n  return p;")),
    ],
    [
      "`||` over a result that can be 0, and a bare test",
      q("  const cache = new Map<ItemId, Promise<number>>();\n  const p = cache.get(id) || size(ctx, id);\n  cache.set(id, p);\n  if (!cache.get(id)) return -1;\n  return (await p) + (await (cache.get(id) ?? size(ctx, id)));"),
      sync(q("  const cache = new Map<ItemId, number>();\n  const p = cache.has(id) ? cache.get(id)! : size(ctx, id);\n  cache.set(id, p);\n  if (!cache.has(id)) return -1;\n  return p + (cache.has(id) ? cache.get(id)! : size(ctx, id));")),
    ],
    [
      "`has`, and the `!` that would now hide the null",
      q(`${NULLABLE}  if (!cache.has(id)) cache.set(id, item(ctx, id));\n  return (await cache.get(id)!)?.name;`),
      sync(q("  const cache = new Map<ItemId, Item | null>();\n  if (!cache.has(id)) cache.set(id, item(ctx, id));\n  return (cache.get(id) as Item | null)?.name;")),
    ],
    [
      "a result that can be undefined, asked with `has`",
      q("  const cache = new Map<ItemId, Promise<string | undefined>>();\n  if (!cache.has(id)) cache.set(id, nick(ctx, id));\n  return await cache.get(id)!;"),
      sync(q("  const cache = new Map<ItemId, string | undefined>();\n  if (!cache.has(id)) cache.set(id, nick(ctx, id));\n  return cache.get(id);")),
    ],
    [
      "every value of the cache, awaited together",
      q(`${NULLABLE}  for (const k of ids) if (!cache.has(k)) cache.set(k, item(ctx, k));\n  const a = await Promise.all(cache.values());\n  return [a, await Promise.all([...cache.values()]), await Promise.all(Array.from(cache.values()))];`),
      sync(q("  const cache = new Map<ItemId, Item | null>();\n  for (const k of ids) if (!cache.has(k)) cache.set(k, item(ctx, k));\n  const a = [...cache.values()];\n  return [a, [...cache.values()], Array.from(cache.values())];")),
    ],
    [
      "an entry put there with `Promise.resolve`",
      q(`${NULLABLE}  const d = await item(ctx, id);\n  cache.set(id, Promise.resolve(d));\n  return await cache.get(id);`),
      sync(q("  const cache = new Map<ItemId, Item | null>();\n  const d = item(ctx, id);\n  cache.set(id, d);\n  return cache.get(id);")),
    ],
    [
      "a mutation that writes what is cached: the cache still answers what it read first",
      m(`${NULLABLE}${LOAD("item")}  const before = await load(id);\n  await ctx.db.patch(id, { name: "new" });\n  return [before, await load(id)];`),
      sync(m(`  const cache = new Map<ItemId, Item | null>();\n${LOAD("item").replace("!p", "!cache.has(key)").replace("cache.set(key, p)", "cache.set(key, p as Item | null)").replace("return p;", "return p as Item | null;")}  const before = load(id);\n  ctx.db.patch(id, { name: "new" });\n  return [before, load(id)];`)),
    ],
    [
      "a `let` slot that a function inside fills",
      q("  let pending: Promise<Item | null> | null = null;\n  const get = () => (pending ??= item(ctx, id));\n  return [await get(), await get()];"),
      sync(q("  let pending: Item | null | undefined = undefined;\n  const get = () => (pending !== undefined ? pending : (pending = item(ctx, id)));\n  return [get(), get()];")),
    ],
    [
      "a `let` slot filled in an `if`, and by a statement",
      q("  let p: Promise<Item | null> | undefined;\n  const get = async () => {\n    if (!p) p = item(ctx, id);\n    return await p;\n  };\n  p ??= item(ctx, id);\n  return await get();"),
      sync(q("  let p: Item | null | undefined;\n  const get = () => {\n    if (p === undefined) p = item(ctx, id);\n    return p;\n  };\n  if (p === undefined) p = item(ctx, id);\n  return get();")),
    ],
  ])("%s", (_, before, after) => {
    const r = run(before);
    expect(r.why).toBe("");
    expect(r.out).toBe(after);
  });

  it("a factory that returns the loader, alone or in an object, with its type", () => {
    const r = run(`function loader(ctx: QueryCtx): (id: ItemId) => Promise<Item | null> {
${NULLABLE}${LOAD("item").replace("const load =", "return").replace(/;\n$/, ";\n")}}
function loaders(ctx: QueryCtx) {
${NULLABLE}${LOAD("item")}  return { load };
}
${q("  const one = loader(ctx);\n  const { load } = loaders(ctx);\n  const all = loaders(ctx);\n  return [await Promise.all(ids.map(one)), await load(id), await all.load(id)];")}`);
    expect(r.why).toBe("");
    expect(r.out).toContain("function loader(ctx: QueryCtx): (id: ItemId) => Item | null {");
    expect(r.out.match(/if \(p === undefined\)/g)).toHaveLength(2);
    expect(r.out).toContain(sync(q("  const one = loader(ctx);\n  const { load } = loaders(ctx);\n  const all = loaders(ctx);\n  return [ids.map(one), load(id), all.load(id)];")));
  });

  it("a cache handed to helpers, generic ones and optional ones too, under a type of its own", () => {
    const r = run(`type Cache = Map<ItemId, Promise<Item | null>>;
async function name(ctx: QueryCtx, id: ItemId, cache?: Cache) {
  const hit = cache?.get(id);
  if (hit) return (await hit)?.name;
  const p = item(ctx, id);
  cache?.set(id, p);
  return (await p)?.name;
}
async function remember<V>(cache: Map<string, Promise<V>>, key: string, make: () => Promise<V>): Promise<V> {
  let p = cache.get(key);
  if (!p) cache.set(key, (p = make()));
  return await p;
}
${q("  const cache: Cache = new Map();\n  const other = new Map<string, Promise<Item | null>>();\n  return [await name(ctx, id, cache), await name(ctx, id), await remember(other, id, () => item(ctx, id))];")}`);
    expect(r.why).toBe("");
    expect(r.out).toBe(`type Cache = Map<ItemId, Item | null>;
function name(ctx: QueryCtx, id: ItemId, cache?: Cache) {
  const hit = cache?.get(id);
  if (cache?.has(id)) return (hit as Item | null)?.name;
  const p = item(ctx, id);
  cache?.set(id, p);
  return p?.name;
}
function remember<V>(cache: Map<string, V>, key: string, make: () => V): V {
  let p = cache.get(key);
  if (!cache.has(key)) cache.set(key, (p = make()));
  return p as V;
}
${sync(q("  const cache: Cache = new Map();\n  const other = new Map<string, Item | null>();\n  return [name(ctx, id, cache), name(ctx, id), remember(other, id, () => item(ctx, id))];"))}`);
  });

  it("a module-level WeakMap keyed by ctx: one entry per call, or one cache per call", () => {
    const r = run(`const first = new WeakMap<QueryCtx, Promise<Item | null>>();
const caches = new WeakMap<QueryCtx, Map<ItemId, Promise<Item | null>>>();
function cacheFor(ctx: QueryCtx): Map<ItemId, Promise<Item | null>> {
  let c = caches.get(ctx);
  if (!c) {
    c = new Map();
    caches.set(ctx, c);
  }
  return c;
}
async function current(ctx: QueryCtx, id: ItemId) {
  if (!first.has(ctx)) first.set(ctx, item(ctx, id));
  const cache = cacheFor(ctx);
  if (!cache.has(id)) cache.set(id, first.get(ctx)!);
  return await cache.get(id);
}
${q("  return (await current(ctx, id))?.name;")}`);
    expect(r.why).toBe("");
    expect(r.out).toBe(`const first = new WeakMap<QueryCtx, Item | null>();
const caches = new WeakMap<QueryCtx, Map<ItemId, Item | null>>();
function cacheFor(ctx: QueryCtx): Map<ItemId, Item | null> {
  let c = caches.get(ctx);
  if (!c) {
    c = new Map();
    caches.set(ctx, c);
  }
  return c;
}
function current(ctx: QueryCtx, id: ItemId) {
  if (!first.has(ctx)) first.set(ctx, item(ctx, id));
  const cache = cacheFor(ctx);
  if (!cache.has(id)) cache.set(id, first.get(ctx) as Item | null);
  return cache.get(id);
}
${sync(q("  return current(ctx, id)?.name;"))}`);
  });

  it("a cache filled in a `forEach`", () => {
    const r = run(q(`${NULLABLE}  ids.forEach((k) => cache.set(k, item(ctx, k)));\n  return await Promise.all(cache.values());`));
    expect(r.why).toBe("");
    expect(r.out).toContain("  ids.forEach((k) => cache.set(k, item(ctx, k)));\n  return [...cache.values()];");
  });

  // A `this` that a function declares is no argument of its calls: the same code, and the same items, as without it.
  const CACHED = `async function cached(SELFcache: Map<ItemId, Promise<Item | null>>, ctx: QueryCtx, id: ItemId): Promise<Item | null> {\n  let p = cache.get(id);\n  if (p === undefined) {\n    p = item(ctx, id);\n    cache.set(id, p);\n  }\n  return await p;\n}\n`;
  const EACH = "async function each<B>(SELFids: ItemId[], fn: (id: ItemId) => Promise<B>): Promise<B[]> {\n  const out: Promise<B>[] = [];\n  for (const id of ids) out.push(fn(id));\n  return Promise.all(out);\n}\n";
  it.each<[string, string, boolean]>([
    ["a cache handed to a helper", `${CACHED}${q(`${NULLABLE}  return [await cached(cache, ctx, id), await cached(cache, ctx, id)];`)}`, true],
    ["a cache handed to a helper that keeps it", `const kept: unknown[] = [];\nfunction keep(SELFcache: Map<ItemId, Promise<Item | null>>) {\n  kept.push(cache);\n}\n${CACHED}${q(`${NULLABLE}  const one = await cached(cache, ctx, id);\n  keep(cache);\n  return [one, await cached(cache, ctx, id)];`)}`, false],
    ["a function handed to a helper", `${EACH}${q("  return await each(ids, async (id) => await item(ctx, id));")}`, true],
    ["a function that waits for I/O, handed to a helper", `${EACH}${q("  return await each(ids, async (id) => { await fetch(id); return await item(ctx, id); });")}`, false],
    ["the callback of a `.then()`", `function done(SELFx: Item | null) {\n  return x?.name;\n}\n${q("  return await item(ctx, id).then(done);")}`, true],
    ["the callback of a `.then()` that takes nothing", `function done(SELFLAST) {\n  return 1;\n}\n${q("  return await item(ctx, id).then(done);")}`, true],
    ["the callback of writes that may fail", `async function wipe(SELFctx: MutationCtx, id: ItemId) {\n  await ctx.db.delete(id);\n}\n${m("  try {\n    await Promise.all(ids.map((x) => wipe(ctx, x)));\n  } catch {\n    return 0;\n  }")}`, true],
  ])("behind a `this`: %s", (_, text, converts) => {
    const of = (self: string) => run(text.replaceAll("SELFLAST", self.replace(", ", "")).replaceAll("SELF", self));
    const [plain, own] = [of(""), of("this: void, ")];
    expect(own.out.replaceAll("this: void, ", "").replaceAll("this: void", "")).toBe(plain.out);
    expect(own.why).toBe(plain.why);
    expect(plain.manual.length === 0).toBe(converts);
  });

  it("a second run changes nothing", () => {
    const once = run(q(`${NULLABLE}${LOAD("item")}  let one: Promise<Item | null> | null = null;\n  const get = () => (one ??= load(id));\n  return [await get(), await get()];`));
    const again = `${once.code}import { v } from "@freecorps/ember-server";\nexport const key = v.string();\n`; // (as an app that was converted has it)
    const twice = run(again, once.head);
    expect(twice.code).toBe(again);
    expect(twice.manual).toEqual([]);
  });
});

describe("a cache in a field of an object made for the call", () => {
  const CACHES = `type Caches = { items: Map<ItemId, Promise<Item | null>>; sizes: Map<ItemId, Promise<number>> };\n`;
  const PENDING = CACHES.replace(" }", "; pending?: Promise<Item | null> }");
  const NEW = "{ items: new Map(), sizes: new Map() }";
  const CACHED = `${CACHES}function cached(ctx: QueryCtx, key: ItemId, caches?: Caches): Promise<Item | null> {
  const hit = caches?.items.get(key);
  if (hit) return hit;
  const p = item(ctx, key);
  caches?.items.set(key, p);
  return p;
}
async function row(ctx: QueryCtx, key: ItemId, caches?: Caches) {
  const d = await cached(ctx, key, caches);
  if (!d) return null;
  let n = caches?.sizes.get(key);
  if (!n) {
    n = size(ctx, key);
    caches?.sizes.set(key, n);
  }
  return { name: d.name, size: await n };
}
`;
  /** The converted handler against the original, on ids some of which are missing or asked for twice. */
  const same = async (source: string, out: string) => {
    const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name })), logs: [] };
    for (const ids of [["items:a", "items:a", "items:b"], ["items:x", "items:x", "items:c"], ["items:c"], []])
      for (const id of ["items:x", "items:b"]) expect(runEmber(load(`import { syncValue, syncValues } from "@freecorps/ember-server";\n${HEAD_SYNC}${out}`, "f"), { ids, id }, rows)).toEqual(await runConvex(load(HEAD + source, "f"), { ids, id }, rows));
  };
  const HEAD_SYNC = HEAD.replace(/async function/g, "function").replace(/\bawait /g, "").replace(/Promise<(Item \| null|Item|string \| undefined|number)>/g, "$1");
  const plain = (s: string) => sync(s).replace(/async function/g, "function").replace(/async \(/g, "(").replace(/\bawait /g, "").replace(/Promise<(Item \| null|Item|number)>/g, "$1");

  it("handed down, optional: every field is a cache of its own", async () => {
    const source = `${CACHED}${q(`  const caches: Caches = ${NEW};\n  const out = [];\n  for (const k of ids) out.push(await row(ctx, k, caches));\n  return [out, await row(ctx, id), caches.items.size];`)}`;
    const r = run(source);
    expect(r.why).toBe("");
    expect(r.out).toContain("type Caches = { items: Map<ItemId, Item | null>; sizes: Map<ItemId, number> };");
    expect(r.out).toContain("  const hit = caches?.items.get(key);\n  if (hit !== undefined) return hit;\n  const p = item(ctx, key);\n  caches?.items.set(key, p);\n  return p;");
    expect(r.out).toContain("  let n = caches?.sizes.get(key);\n  if (n === undefined) {\n    n = size(ctx, key);");
    expect(r.out).not.toMatch(/await|async|Promise/);
    await same(source, r.code);
  });

  it.each<[string, string, string?, ((s: string) => string)?]>([
    ["inferred, with no type", q("  const env = { cache: new Map<ItemId, Promise<Item | null>>() };\n  if (!env.cache.has(id)) env.cache.set(id, item(ctx, id));\n  return await env.cache.get(id)!;"), "", (s) => s.replace("env.cache.get(id)!", "env.cache.get(id) as Item | null")],
    ["read through `[...]`", q(`  const caches: Caches = ${NEW};\n  const k = "items" as const;\n  if (!caches[k].has(id)) caches[k].set(id, item(ctx, id));\n  return await caches.items.get(id)!;`), CACHES, (s) => s.replace("caches.items.get(id)!", "caches.items.get(id) as Item | null")],
    ["asked by its value through the object", q(`  const caches: Caches = ${NEW};\n  const out = [];\n  for (const k of ids) {\n    if (!caches.items.get(k)) caches.items.set(k, item(ctx, k));\n    out.push(await caches.items.get(k)!);\n  }\n  return out;`), CACHES, (s) => s.replace("!caches.items.get(k)", "!caches.items.has(k)").replace("caches.items.get(k)!", "caches.items.get(k) as Item | null")],
    ["made by a function, taken apart", q("  const { items, sizes: ns } = newCaches();\n  for (const k of ids) {\n    if (!items.has(k)) items.set(k, item(ctx, k));\n    if (await items.get(k)) ns.set(k, size(ctx, k));\n  }\n  return [items.size, await Promise.all(ns.values())];"), `${CACHES}const newCaches = (): Caches => (${NEW});\n`, (s) => s.replace("Promise.all(ns.values())", "[...ns.values()]")],
    ["a default parameter, an interface, a field that is given a new map", `${q("  const caches: Caches = { items: new Map() };\n  const a = await get(ctx, id, caches);\n  caches.items = new Map();\n  return [a, await get(ctx, id, caches), await get(ctx, id), caches.items.size];")}`, "interface Caches {\n  items: Map<ItemId, Promise<Item | null>>;\n}\nasync function get(ctx: QueryCtx, k: ItemId, caches: Caches = { items: new Map() }) {\n  if (!caches.items.has(k)) caches.items.set(k, item(ctx, k));\n  return await caches.items.get(k)!;\n}\n", (s) => s.replace("caches.items.get(k)!", "caches.items.get(k) as Item | null")],
    ["inside another object, and spread into one", q(`  const opts: Opts = { limit: 2, caches: ${NEW} };\n  const more = { ...opts, limit: 3 };\n  const out = [];\n  for (const k of ids.slice(0, more.limit)) out.push(await get(ctx, k, more));\n  return [out, await get(ctx, id, { limit: 1 })];`), `${CACHES}type Opts = { limit: number; caches?: Caches };\nasync function get(ctx: QueryCtx, k: ItemId, { caches }: Opts) {\n  if (!caches) return await item(ctx, k);\n  if (!caches.items.has(k)) caches.items.set(k, item(ctx, k));\n  return await caches.items.get(k)!;\n}\n`, (s) => s.replace("caches.items.get(k)!", "caches.items.get(k) as Item | null")],
    ["kept per call in a module-level WeakMap", q("  const out = [];\n  for (const k of ids) out.push(await get(ctx, k));\n  return out;"), `${CACHES}const byCtx = new WeakMap<object, Caches>();\nfunction cachesFor(ctx: QueryCtx): Caches {\n  let c = byCtx.get(ctx);\n  if (!c) byCtx.set(ctx, (c = ${NEW}));\n  return c;\n}\nasync function get(ctx: QueryCtx, k: ItemId) {\n  const { items } = cachesFor(ctx);\n  if (!items.has(k)) items.set(k, item(ctx, k));\n  return await items.get(k)!;\n}\n`, (s) => s.replace("items.get(k)!", "items.get(k) as Item | null")],
    ["one Promise in a field: tested, then given", q(`  const caches: Caches = ${NEW};\n  const first = async () => {\n    if (!caches.pending) caches.pending = item(ctx, id);\n    return await caches.pending;\n  };\n  return [await first(), await first()];`), PENDING, (s) => s.replace("if (!caches.pending)", "if (caches.pending === undefined)")],
    ["one Promise in a field, through `??=`", q(`  const caches: Caches = ${NEW};\n  return [await one(ctx, id, caches), await one(ctx, id, caches)];`), `${PENDING}const one = (ctx: QueryCtx, k: ItemId, caches: Caches) => (caches.pending ??= item(ctx, k));\n`, (s) => s.replace("(caches.pending ??= item(ctx, k))", "(caches.pending !== undefined ? caches.pending : (caches.pending = item(ctx, k)))")],
    ["one Promise in a field, whose result is never empty", q("  const c: { n?: Promise<Item[]> } = {};\n  const all = () => (c.n ??= everyItem(ctx));\n  return [(await all()).length, (await all()).length];"), 'async function everyItem(ctx: QueryCtx): Promise<Item[]> {\n  return await ctx.db.query("items").collect();\n}\n', (s) => s.replace("n?: Promise<Item[]>", "n?: Item[]").replace("Promise<Item[]>", "Item[]").replace(/\((all\(\))\)/g, "$1").replace(/\((all\(\))\)/g, "$1")],
  ])("%s", async (_, body, before = "", edit = (s) => s) => {
    const source = before + body;
    const r = run(source);
    expect(r.why).toBe("");
    expect(r.out).toBe(edit(plain(source)));
    await same(source, r.code);
  });

  const MEMO = `function memo<V>(cache: Map<string, Promise<V>>, key: string, read: () => Promise<V>) {
  const hit = cache.get(key);
  if (hit) return hit;
  const p = read();
  cache.set(key, p);
  return p;
}
`;
  const BY_DB = `const byDb = new WeakMap<object, Map<string, Promise<unknown>>>();
async function once<T>(ctx: QueryCtx, key: string, load: () => Promise<T>): Promise<T> {
  let entries = byDb.get(ctx.db);
  if (!entries) {
    entries = new Map();
    byDb.set(ctx.db, entries);
  }
  const hit = entries.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const p = load();
  entries.set(key, p);
  return p;
}
`;
  const CONTEXT = `${CACHES}type Context = { first: Item | null; caches: Caches };
async function boundary(ctx: QueryCtx, id: ItemId): Promise<Context> {
  const first = await item(ctx, id);
  return { first, caches: ${NEW} };
}
async function get(ctx: QueryCtx, k: ItemId, caches: Pick<Caches, "items" | "sizes">, ns: Caches["sizes"]) {
  if (!caches.items.has(k)) caches.items.set(k, item(ctx, k));
  const d = await caches.items.get(k)!;
  if (d && !ns.has(k)) ns.set(k, size(ctx, k));
  return [d, await ns.get(k)];
}
async function build(ctx: QueryCtx, c: Context, ids: ItemId[]) {
  const out = [];
  for (const k of ids) out.push(await get(ctx, k, c.caches, c.caches.sizes));
  return [out, c.first];
}
`;
  const typed = (s: string) => s.replace("caches.items.get(k)!", "caches.items.get(k) as Item | null");
  it.each<[string, string, string, ((s: string) => string)?]>([
    ["a helper that is given the map and the load", q(`  const caches: Caches = ${NEW};\n  const out = [];\n  for (const k of ids) out.push(await memo(caches.items, k, async () => await item(ctx, k)));\n  return [out, await memo(caches.items, id, () => item(ctx, id)), ids.length ? await memo(caches.sizes, "n", async () => 0) : null];`), CACHES + MEMO, (s) => s.replace("if (hit) return hit;", "if (cache.has(key)) return hit as V;")],
    ["the same, over results that can be undefined", q("  const cache = new Map<string, Promise<string | undefined>>();\n  const out = [];\n  for (const k of [...ids, id, id]) out.push((await memo(cache, k, () => nick(ctx, k))) ?? null);\n  return [out, cache.size];"), MEMO, (s) => s.replace("if (hit) return hit;", "if (cache.has(key)) return hit as V;").replace("(memo(cache, k, () => nick(ctx, k)))", "memo(cache, k, () => nick(ctx, k))")],
    ["the same, for anything, kept per call by `ctx.db`", q("  const out = [];\n  for (const k of ids) out.push(await once(ctx, `i:${k}`, () => item(ctx, k)), (await once(ctx, `n:${k}`, () => nick(ctx, k))) ?? null);\n  return out;"), BY_DB, (s) => s.replace("Promise<unknown>", "unknown").replace("load: () => Promise<T>): Promise<T>", "load: () => T): T").replace("as Promise<T>", "as T").replace("if (hit) return hit;", "if (entries.has(key)) return hit as T;").replace("(once(ctx, `n:${k}`, () => nick(ctx, k)))", "once(ctx, `n:${k}`, () => nick(ctx, k))")],
    ["a field of what an async helper returns, handed on with no variable, by parts of its type", q("  return await build(ctx, await boundary(ctx, id), ids);"), CONTEXT, (s) => typed(s).replace("Promise<Context>", "Context")],
    ["the same, taken from a `Promise.all`", q("  const [c, d] = await Promise.all([boundary(ctx, id), item(ctx, id)]);\n  return [await build(ctx, c, ids), d];"), CONTEXT, (s) => typed(s).replace("Promise<Context>", "Context").replace("Promise.all([boundary(ctx, id), item(ctx, id)])", "[boundary(ctx, id), item(ctx, id)]")],
    ["made by a factory that a record holds", q("  const kind = ids.length > 9 ? \"two\" : \"one\";\n  return [await RUNS[kind]!().load(ctx, id), await RUNS.one!().load(ctx, id)];"), `type Run = { load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null> };\nfunction createRun(): Run {\n  const cache = new Map<ItemId, Promise<Item | null>>();\n  return {\n    load: async (ctx: QueryCtx, id: ItemId) => {\n      if (!cache.has(id)) cache.set(id, item(ctx, id));\n      return await cache.get(id)!;\n    },\n  };\n}\nconst RUNS: Record<string, () => Run> = { one: createRun, two: createRun };\n`, (s) => s.replace("cache.get(id)!", "cache.get(id) as Item | null")],
    ["a result that can be undefined, asked by its value", q(`  const cache = new Map<ItemId, Promise<string | undefined>>();\n${LOAD("nick")}  return [(await load(id)) ?? null, (await load(id)) ?? null, cache.size];`), "", (s) => s.replace("if (!p) {", "if (!cache.has(key)) {").replace(/\((load\(id\))\)/g, "$1")],
    ["the same through `??`", q("  const cache = new Map<ItemId, Promise<string | undefined>>();\n  cache.set(id, nick(ctx, id));\n  return (await (cache.get(id) ?? nick(ctx, id))) ?? null;"), "", (s) => s.replace("((cache.get(id) ?? nick(ctx, id)))", "(cache.has(id) ? cache.get(id) : nick(ctx, id))")],
    ["a result of an unknown type", q("  const cache = new Map<ItemId, Promise<any>>();\n  cache.set(id, item(ctx, id));\n  return [await (cache.get(id) ?? item(ctx, id))];"), "", (s) => s.replace("Promise<any>", "any").replace("(cache.get(id) ?? item(ctx, id))", "cache.has(id) ? cache.get(id) : item(ctx, id)")],
  ])("%s", async (_, body, before, edit = (s) => s) => {
    const source = before + body;
    const r = run(source);
    expect(r.why).toBe("");
    expect(r.out).toBe(edit(plain(source).replace(/Promise<(V|string \| undefined)>/g, "$1")));
    await same(source, r.code);
  });

  it.each<[string, string, RegExp]>([
    ["the entry may have changed before it is asked for", q("  const cache = new Map<ItemId, Promise<string | undefined>>();\n  const hit = cache.get(id);\n  cache.set(id, nick(ctx, id));\n  if (hit) return await hit;\n  return await cache.get(id);"), /`hit` \(an entry of the cache `cache`: .*Ask `cache\.has\(key\)`/],
    ["the key may have", q("  const cache = new Map<ItemId, Promise<string | undefined>>();\n  let k = id;\n  const hit = cache.get(k);\n  k = ids[0]!;\n  if (hit) return await hit;\n  cache.set(k, nick(ctx, k));\n  return await cache.get(k);"), /`hit` \(an entry of the cache `cache`: .*Ask `cache\.has\(key\)`/],
    ["the entry may have at the next turn of the `for` that begins with it", q("  const cache = new Map<ItemId, Promise<string | undefined>>();\n  const out: string[] = [];\n  for (const hit = cache.get(id); out.length < 2; ) {\n    if (hit) out.push((await hit) ?? \"none\");\n    else out.push(\"new\");\n    cache.set(id, nick(ctx, id));\n  }\n  return [out, await cache.get(id)];"), /`hit` \(an entry of the cache `cache`: .*Ask `cache\.has\(key\)`/],
    ["a helper with the map and the load, one of whose loads is I/O", `${MEMO}${q("  const cache = new Map<string, Promise<Item | null>>();\n  return await memo(cache, id, () => item(ctx, id));")}export const g = action({ handler: async (_ctx, { u }: { u: string }) => await memo(new Map<string, Promise<string>>(), u, async () => await (await fetch(u)).text()) });\n`, /`memo` \(a\.ts:24\), which stays async because/],
    ["a type taken apart by keys that are not written there", `${CACHES}type Key = "items";\nasync function get(ctx: QueryCtx, id: ItemId, caches: Pick<Caches, Key>) {\n  if (!caches.items.has(id)) caches.items.set(id, item(ctx, id));\n  return await caches.items.get(id)!;\n}\n${q(`  const caches: Caches = ${NEW};\n  return await get(ctx, id, caches);`)}`, /`Pick<Caches, Key>` \(a\.ts:26\) uses it where the analysis does not look/],
    ["made by a factory that a map holds: the reason is that its calls are not seen", `type Run = { load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null> };\nfunction createRun(): Run {\n  const cache = new Map<ItemId, Promise<Item | null>>();\n  return {\n    load: async (ctx: QueryCtx, id: ItemId) => {\n      if (!cache.has(id)) cache.set(id, item(ctx, id));\n      return await cache.get(id)!;\n    },\n  };\n}\nconst RUNS = new Map<string, () => Run>([["one", createRun]]);\n${q("  return await RUNS.get(\"one\")!().load(ctx, id);")}`, /load takes a query\/mutation ctx, and not only queries and mutations may call it \(`\{ load: async/],
  ])("negative: %s", (_, source, why) => {
    const r = run(source);
    expect(r.out).toBe(stays(source));
    expect(r.why).toMatch(why);
    expect(r.why).not.toContain("lives as long as the isolate");
  });

  const USE = "  if (!caches.items.has(id)) caches.items.set(id, item(ctx, id));\n  return await caches.items.get(id)!;";
  it.each<[string, string, RegExp]>([
    ["at module level", `${CACHES}const caches: Caches = ${NEW};\n${q(USE)}`, /it is at module level: one isolate serves several shards/],
    ["made at module level and handed over", `${CACHES}function keep(caches: Caches) {\n  return async (ctx: QueryCtx, id: ItemId) => {\n${USE}\n  };\n}\nconst get = keep(${NEW});\n${q("  return await get(ctx, id);")}`, /at module level|lives as long as the isolate/],
    ["read by a name that is computed", `${CACHES}${q(`  const caches: Caches = ${NEW};\n  const all = Object.values(caches);\n${USE.replace("return", "if (all.length) return")}`)}`, /`Object\.values\(caches\)` \(a\.ts:27\) uses it where the analysis does not look\. Give its object only to functions of the project, and use each field by its name/],
    ["read by a method of the object", `${q("  const caches = {\n    items: new Map<ItemId, Promise<Item | null>>(),\n    get(k: ItemId) {\n      return this.items.get(k);\n    },\n  };\n  caches.items.set(id, item(ctx, id));\n  return await caches.get(id);")}`, /`this\.items` \(a\.ts:28\) uses it where the analysis does not look/],
    ["handed to code outside the project", `import { log } from "./other";\n${CACHES}${q(`  const caches: Caches = ${NEW};\n  log(caches);\n${USE}`)}`, /`log\(caches\)` \(a\.ts:28\) uses it where the analysis does not look/],
    ["one Promise in a field that starts as `null`, which its load can answer too", `type Caches = { pending: Promise<Item | null> | null };\n${q("  const caches: Caches = { pending: null };\n  if (!caches.pending) caches.pending = item(ctx, id);\n  return await caches.pending;")}`, /`caches\.pending` can be `null` while nothing was loaded, and its load can answer `null` too\. Leave it `undefined` until then/],
    ["the same, given by a conditional", `type Caches = { pending?: Promise<Item | null> | null };\n${q("  const caches: Caches = {};\n  caches.pending = ids.length ? item(ctx, id) : null;\n  if (!caches.pending) return 1;\n  return await caches.pending;")}`, /`caches\.pending` can be `null` while nothing was loaded, and its load can answer `null` too\. Leave it `undefined` until then/],
    ["one Promise in a field, cleared when it ends", `type Caches = { pending?: Promise<Item | null> };\n${q("  const caches: Caches = {};\n  const p = item(ctx, id).finally(() => {\n    caches.pending = undefined;\n  });\n  caches.pending = p;\n  return await caches.pending;")}`, /the `\.finally` at a\.ts:28 changes it when a load ends/],
    ["one Promise in a field that may answer `undefined`", `type Caches = { pending?: Promise<string | undefined> };\n${q("  const caches: Caches = {};\n  if (!caches.pending) caches.pending = nick(ctx, id);\n  return await caches.pending;")}`, /a result can be `undefined`.*Keep beside it whether it was loaded/],
    ["b. started outside the `try` it is awaited in", `type Caches = { pending?: Promise<Item> };\n${q("  const caches: Caches = {};\n  caches.pending = sure(ctx, id);\n  try {\n    return await caches.pending;\n  } catch {\n    return null;\n  }")}`, /`sure\(ctx, id\)` \(line 27\), whose failure is caught at a\.ts:28, starts what `caches\.pending` holds, and is waited for elsewhere.*start it and await it in the same `try`/],
    ["c. started, then a write, then awaited", `type Caches = { items: Map<ItemId, Promise<Item | null>> };\n${m('  const caches: Caches = { items: new Map() };\n  caches.items.set(id, twin(ctx, id));\n  await ctx.db.patch(id, { name: "x" });\n  return await caches.items.get(id)!;')}`, /`twin\(ctx, id\)` \(line 27\) starts what `caches\.items` holds, and it is waited for later \(a\.ts:29\): it reads a table that f \(a\.ts:25\) writes/],
  ])("negative: %s", (_, source, why) => {
    const r = run(source);
    expect(r.out).toBe(stays(source));
    expect(r.why).toMatch(why);
  });

  it.each<[string, string, RegExp]>([
    ["a helper with the map and the load, whose failure is caught, and asked again after a write", `${MEMO}${m('  const cache = new Map<string, Promise<Item>>();\n  try {\n    await memo(cache, id, () => sure(ctx, id));\n  } catch {\n    await ctx.db.insert("items", { name: "x" });\n  }\n  return await memo(cache, id, () => sure(ctx, id));')}`, /in Convex `cache` keeps the failed load/],
    ["a failed load, asked for again after a write", `type Caches = { pending?: Promise<Item> };\n${m('  const caches: Caches = {};\n  const get = () => (caches.pending ??= sure(ctx, id));\n  try {\n    await get();\n  } catch {\n    await ctx.db.insert("items", { name: "x" });\n  }\n  return (await get()).name;')}`, /in Convex `caches\.pending` keeps the failed load/],
  ])("%s: keeps", async (_, source, why) => {
    await keeps(source, why);
  });

  it("one field that stays does not keep the others", () => {
    const source = `async function remote(k: string): Promise<string> { return (await fetch("https://example.com/" + k)).text(); }
type Caches = { items: Map<ItemId, Promise<Item | null>>; pages: Map<string, Promise<string>> };
export const g = action({ handler: async (_ctx, { id }: { id: ItemId }) => {
  const caches: Pick<Caches, "pages"> = { pages: new Map() };
  caches.pages.set(id, remote(id));
  return await caches.pages.get(id);
} });
async function get(ctx: QueryCtx, k: ItemId, caches: { items: Map<ItemId, Promise<Item | null>> }) {
  if (!caches.items.has(k)) caches.items.set(k, item(ctx, k));
  return await caches.items.get(k)!;
}
${q("  return await get(ctx, id, { items: new Map() });")}`;
    const r = run(source);
    expect(r.out).toContain("function get(ctx: QueryCtx, k: ItemId, caches: { items: Map<ItemId, Item | null> })");
    expect(r.out).toContain("pages: Map<string, Promise<string>>");
  });
  it("a factory that is handed the load, called inside the function: its cache is the call's own, and holds results", async () => {
    const source = `function memoize(load: (id: ItemId) => Promise<Item | null>) {
  const cache = new Map<ItemId, Promise<Item | null>>();
  return (id: ItemId) => {
    if (!cache.has(id)) cache.set(id, load(id));
    return cache.get(id)!;
  };
}
${q("  const cached = memoize((k) => item(ctx, k));\n  return await cached(id);")}`;
    const r = run(source);
    expect(r.why).toBe("");
    expect(r.out).toContain("function memoize(load: (id: ItemId) => Item | null) {");
    expect(r.out).toContain("const cache = new Map<ItemId, Item | null>();");
    expect(r.out).toContain("export const f = query({ handler: (ctx");
    await same(source, r.code);
  });
});

describe("a cache that stays as it was", () => {
  it.each<[string, string, RegExp[]]>([
    ["a comparison with null, which a Promise never is", q(`${NULLABLE}  if (cache.get(id) === null) return null;\n  cache.set(id, item(ctx, id));\n  return await cache.get(id)!;`), [/compares it with `null`, which it never was in Convex/]],
    ["a key that is computed where it is asked for", q(`${NULLABLE}  return await (cache.get(ids.pop()!) ?? item(ctx, id));`), [/a key that is computed there\. Put the key in a `const`/]],
    ["an entry removed when its load ends", q(`${NULLABLE}  const p = item(ctx, id).finally(() => cache.delete(id));\n  cache.set(id, p);\n  return await p;`), [/the `\.finally` at a\.ts:26 changes it when a load ends/, /remove it, the cache lives as long as the call/]],
    ["a queue per key", m('  const tails = new Map<string, Promise<unknown>>();\n  const before = tails.get("a") ?? Promise.resolve();\n  const next = before.then(() => ctx.db.patch(id, { name: "x" }));\n  tails.set("a", next);\n  await next;'), [/it is a queue: each entry waits for the one before/, /runs alone in its shard, so nothing has to wait: run the work directly/]],
    ["a queue in a variable", m('  let tail: Promise<unknown> = Promise.resolve();\n  for (const k of ids) tail = tail.then(() => ctx.db.patch(k, { name: "x" }));\n  await tail;'), [/`tail` \(a\.ts:25\), a queue/, /run the work directly/]],
    ["a load that is I/O", `async function remote(id: string): Promise<string> { return (await fetch("https://example.com/" + id)).text(); }\n${q("  const cache = new Map<string, Promise<string>>();\n  await item(ctx, id);\n  cache.set(id, remote(id));\n  return await cache.get(id);")}`, [/which holds `remote\(id\)`: `remote` \(a\.ts:24\), an async function/]],
    ["a cache passed where it is not followed", `import { log } from "./other";\n${q(`${NULLABLE}  log(cache);\n  cache.set(id, item(ctx, id));\n  return await cache.get(id);`)}`, [/`log\(cache\)` \(a\.ts:27\) uses it where the analysis does not look/]],
    ["`Promise.allSettled` over a cache", q(`${NULLABLE}  cache.set(id, item(ctx, id));\n  return await Promise.allSettled(cache.values());`), [/`Promise\.allSettled` \(no synchronous form: catch each error inside the callback, in a `try`, and use `Promise\.all`\)/]],
    ["`Promise.race`", q("  return await Promise.race([item(ctx, id), item(ctx, ids[0]!)]);"), [/`Promise\.race` \(no synchronous form: nothing runs at the same time/, /do it in an action/]],
  ])("%s", (_, source, whys) => {
    const r = run(source);
    expect(r.out).toBe(stays(source));
    for (const w of whys) expect(r.why).toMatch(w);
  });

  it.each([
    ["given to the handlers", `import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\nimport { query as base } from "./_generated/server";\nexport const mine = customQuery(base, customCtx(async (ctx: QueryCtx) => {\n  const cache = new Map<ItemId, Promise<Item | null>>();\n  const get = (id: ItemId) => { let p = cache.get(id); if (!p) { p = item(ctx, id); cache.set(id, p); } return p; };\n  return { get };\n}));\n`],
    ["one slot, given to the handlers", `import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\nimport { query as base } from "./_generated/server";\nexport const mine = customQuery(base, customCtx(async (ctx: QueryCtx) => {\n  let p: Promise<Item | null> | undefined;\n  const get = () => (p ??= item(ctx, "a" as ItemId));\n  return { get };\n}));\n`],
    ["waited for there", `import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\nimport { query as base } from "./_generated/server";\nexport const mine = customQuery(base, customCtx(async (ctx: QueryCtx) => {\n  const cache = new Map<ItemId, Promise<Item | null>>();\n  const get = (id: ItemId) => { let p = cache.get(id); if (!p) { p = item(ctx, id); cache.set(id, p); } return p; };\n  return { me: await get("a" as ItemId), it: await get("a" as ItemId) };\n}));\n`],
  ])("made inside a call at the top of a module (%s): the file converts or has its items, and the codemod does not fail", (_, source) => {
    expect(run(source).manual.length).toBeGreaterThan(0);
  });

  it("made inside a call at the top of a module, in a helper that a function of the app wraps: each call of it is seen, so it converts", () => {
    const r = run(`const timed = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A) => f(...a);\nexport const named = timed(async (ctx: QueryCtx, id: ItemId) => {\n  const cache = new Map<ItemId, Promise<Item | null>>();\n  const get = (id: ItemId) => { let p = cache.get(id); if (!p) { p = item(ctx, id); cache.set(id, p); } return p; };\n  return (await get(id))?.name;\n});\n`);
    expect(r.why).toBe("");
    expect(r.code).toContain("const cache = new Map<ItemId, Item | null>();");
    expect(r.code).not.toMatch(/async|await|Promise/);
  });

  it("in a class: the field is named, not each call", () => {
    const source = `class Loader {
  private cache = new Map<ItemId, Promise<Item | null>>();
  private one?: Promise<Item | null>;
  constructor(private ctx: QueryCtx) {}
  load(id: ItemId) {
    let p = this.cache.get(id);
    if (!p) this.cache.set(id, (p = item(this.ctx, id)));
    return p;
  }
  first(id: ItemId) {
    return (this.one ??= item(this.ctx, id));
  }
}
${q("  const l = new Loader(ctx);\n  return [await l.load(id), await l.load(ids[0]!), await l.first(id)];")}`;
    const r = run(source);
    expect(r.out).toBe(source);
    expect(r.why).toMatch(/`l\.load\(id\)`, from a cache of Promises kept in an object or a class \(a\.ts:25\)/);
    expect((JSON.parse(rootsJson(r.r)) as { roots: Array<{ key: string }> }).roots.map((x) => x.key).sort()).toEqual(["promise-cache:cache@a.ts:25", "promise-cache:one@a.ts:26"]);
  });

  it("used by a helper that actions call too", () => {
    const source = `async function both(ctx: QueryCtx | ActionCtx, id: ItemId, get: (id: ItemId) => Promise<Item | null>) {
${NULLABLE}  if (!cache.has(id)) cache.set(id, get(id));
  return await cache.get(id);
}
${q("  return await both(ctx, id, (k) => item(ctx, k));")}`;
    const r = run(source);
    expect(r.out).toBe(source);
    expect(r.why).toMatch(/`both` \(a\.ts:24\), which also takes an ActionCtx, uses it\. Give queries and mutations a helper of their own/);
  });

  it("one root for the cache, however many functions and awaits read it", () => {
    const source = `const cache = new Map<ItemId, Promise<Item | null>>();
async function load(ctx: QueryCtx, id: ItemId) {
  if (!cache.has(id)) cache.set(id, item(ctx, id));
  return await cache.get(id)!;
}
${q("  return [await load(ctx, id), await cache.get(ids[0]!), await cache.get(ids[1]!)];")}`;
    const r = run(source);
    expect(r.out).toBe(source);
    const roots = (JSON.parse(rootsJson(r.r)) as { roots: Array<{ key: string; blastRadius: number }> }).roots;
    expect(roots.map((x) => x.key)).toEqual(["promise-cache:cache@a.ts:24"]);
    expect(rootsJson(run(source).r)).toEqual(rootsJson(r.r));
  });
});

describe("a load whose error or steps would come at another point", () => {
  it.each<[string, string, RegExp[]]>([
    ["b. started outside the `try` it is awaited in", q("  const cache = new Map<ItemId, Promise<Item>>();\n  for (const k of ids) cache.set(k, sure(ctx, k));\n  const out = [];\n  for (const k of ids) {\n    try {\n      out.push(await cache.get(k)!);\n    } catch {\n      out.push(null);\n    }\n  }\n  return out;"), [/`sure\(ctx, k\)` \(line 26\), whose failure is caught at a\.ts:29, starts what `cache` holds, and is waited for elsewhere \(a\.ts:30\)/]],
    ["b. in a slot", q("  let p: Promise<Item>;\n  if (id) p = sure(ctx, id);\n  else p = sure(ctx, ids[0]!);\n  try {\n    return (await p).name;\n  } catch {\n    return null;\n  }"), [/`sure\(ctx, id\)`: it is a Promise there/]],
    ["b. in two functions", q("  const cache = new Map<ItemId, Promise<Item>>();\n  const start = (k: ItemId) => void cache.set(k, sure(ctx, k));\n  const end = async (k: ItemId) => {\n    try {\n      return await cache.get(k)!;\n    } catch {\n      return null;\n    }\n  };\n  start(id);\n  return await end(id);"), [/`sure\(ctx, k\)` \(line 26\), whose failure is caught at a\.ts:28, starts what `cache` holds, and is waited for elsewhere \(a\.ts:29\)/]],
    ["c. started, then a write, then awaited", m('  const cache = new Map<ItemId, Promise<Item | null>>();\n  for (const k of ids) cache.set(k, twin(ctx, k));\n  await ctx.db.patch(id, { name: "x" });\n  return await cache.get(id)!;'), [/`twin\(ctx, k\)` \(line 26\) starts what `cache` holds, and it is waited for later \(a\.ts:28\): it reads a table that f \(a\.ts:24\) writes/]],
    ["c. started by a call nobody waits for", m(`${NULLABLE}${LOAD("twin")}  void load(id);\n  await ctx.db.patch(id, { name: "x" });\n  return await load(id);`), [/calls `load\(id\)` without waiting for it, and it starts what a cache keeps for whoever asks next/]],
    ["a failed load, caught and counted", q(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  try {\n    await load(id);\n  } catch {\n    return cache.size;\n  }\n  return -1;`), [/`sure\(ctx, key\)` \(line 29\), whose failure is caught at a\.ts:34: in Convex `cache` keeps the failed load, which line 37 finds/]],
    ["an entry that marks what was visited", q("  const seen = new Map<ItemId, Promise<void>>();\n  const walk = async (key: ItemId): Promise<void> => {\n    if (seen.has(key)) return;\n    const next = visit(key);\n    seen.set(key, next);\n    await next;\n  };\n  const visit = async (key: ItemId): Promise<void> => {\n    const d = await twin(ctx, key);\n    if (d) await walk(d._id);\n  };\n  await walk(id);\n  return seen.size;"), [/`visit\(key\)` \(line 28\) comes back to line 27, which only asks whether it is in `seen`: in Convex the entry is there while the load runs/, /Mark what was visited in a `Set`/]],
    ["a `let` given a Promise in each branch", q("  let p: Promise<Item | null>;\n  if (id) p = item(ctx, id);\n  else p = sure(ctx, ids[0]!);\n  return (await p)?.name;"), [/`item\(ctx, id\)`: it is a Promise there/]],
    ["the same in a slot", m('  let p: Promise<Item> | undefined;\n  const get = () => (p ??= sure(ctx, id));\n  try {\n    await get();\n  } catch {\n    await ctx.db.insert("items", { name: "x" });\n  }\n  return (await get()).name;'), [/in Convex `p` keeps the failed load/, /Let the error end the call, or keep the failure yourself/]],
  ])("%s", (_, source, whys) => {
    const r = run(source);
    expect(r.out).toBe(stays(source));
    for (const w of whys) expect(r.why).toMatch(w);
  });

  it.each<[string, string]>([
    ["a mutation that catches a failed load and writes another table before it asks again", m(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  try {\n    await load(id);\n  } catch {\n    await ctx.db.insert("log", { name: "x" });\n  }\n  return await load(id);`)],
    ["a failed load that the same load, written twice, asks for", q("  const cache = new Map<ItemId, Promise<Item>>();\n  const one = (k: ItemId) => {\n    if (!cache.has(k)) cache.set(k, sure(ctx, k));\n    return cache.get(k)!;\n  };\n  const other = (id: ItemId) => {\n    if (!cache.has(id)) cache.set(id, sure(ctx, id));\n    return cache.get(id)!;\n  };\n  try {\n    await one(id);\n  } catch {}\n  return await other(id);")],
    ["a query that catches a failed load: asked again, it fails the same way", q(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  try {\n    await load(id);\n  } catch {\n    return null;\n  }\n  return await load(id);`)],
    ["a mutation that lets the error end it", m(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  try {\n    await load(id);\n  } catch (e) {\n    throw new Error("no " + e);\n  }\n  await ctx.db.insert("items", { name: "x" });\n  return await load(id);`)],
    ["a write to another table between the start and the await", m('  const cache = new Map<ItemId, Promise<Item | null>>();\n  for (const k of ids) cache.set(k, twin(ctx, k));\n  await ctx.db.insert("audit", { at: 0 });\n  return await cache.get(id)!;')],
  ])("converts %s", (_, source) => {
    const r = run(source);
    expect(r.why).toBe("");
    expect(r.out).not.toMatch(/await|handler: async/);
  });

  it.each<[string, string, RegExp]>([
    ["a failed load, caught and asked for again", m(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  try {\n    await load(id);\n  } catch {\n    await ctx.db.insert("items", { name: "x" });\n  }\n  return await load(id);`), /`sure\(ctx, key\)` \(line 29\), whose failure is caught at a\.ts:34: in Convex `cache` keeps the failed load and answers the next one that asks with the same error/,],
    ["a failed load in a loop that also writes what it reads", m(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  for (const k of ids) {\n    try {\n      await load(k);\n    } catch {\n      await ctx.db.insert("items", { name: "x" });\n    }\n  }\n  return null;`), /in Convex `cache` keeps the failed load/],
    ["a failed load, asked again by a caller after its write", `async function tryLoad(load: (k: ItemId) => Promise<Item>, k: ItemId) {\n  try {\n    await load(k);\n  } catch {}\n}\n${m(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  await tryLoad(load, id);\n  await ctx.db.patch(id, { name: "x" });\n  return await load(id);`)}`, /in Convex `cache` keeps the failed load/],
    ["a failed load that another load of the same entry would find", q(`  const cache = new Map<ItemId, Promise<Item | null>>();\n  const one = (k: ItemId) => {\n    if (!cache.has(k)) cache.set(k, sure(ctx, k));\n    return cache.get(k)!;\n  };\n  const other = (k: ItemId) => {\n    if (!cache.has(k)) cache.set(k, twin(ctx, k));\n    return cache.get(k)!;\n  };\n  try {\n    await one(id);\n  } catch {}\n  return await other(id);`), /keeps the failed load, which line \d+ finds/],
    ["a mutation that catches a failed load and writes after the last time it asks", m(`  const cache = new Map<ItemId, Promise<Item>>();\n${LOAD("sure")}  let n = 0;\n  for (const k of ids) {\n    try {\n      n += (await load(k)).name.length;\n    } catch {}\n  }\n  const last = await load(id);\n  await ctx.db.patch(id, { name: last.name + n });\n  return n;`), /in Convex `cache` keeps the failed load.*it reads a table that f \(a\.ts:24\) writes/],
  ])("%s: keeps", async (_, source, why) => {
    await keeps(source, why);
  });
});

describe("a module-level WeakMap", () => {
  it("keyed by ctx.db, which is made for one call as ctx is", () => {
    const r = run(`const caches = new WeakMap<QueryCtx["db"], Map<ItemId, Promise<Item | null>>>();
const names = new WeakMap<object, string>();
function cacheFor(ctx: QueryCtx) {
  let c = caches.get(ctx.db);
  if (!c) caches.set(ctx.db, (c = new Map()));
  return c;
}
${q("  const { db } = ctx;\n  const cache = cacheFor(ctx);\n  if (!cache.has(id)) cache.set(id, item(ctx, id));\n  const d = await cache.get(id)!;\n  if (d) names.set(db, d.name);\n  return names.get(db);")}`);
    expect(r.why).toBe("");
    expect(r.out).toContain('const caches = new WeakMap<QueryCtx["db"], Map<ItemId, Item | null>>();');
    expect(r.out).not.toMatch(/await|handler: async/);
  });

  it.each<[string, string]>([
    ["something the db is in", "ctx.db.query"],
    ["another part of ctx", "ctx.storage"],
  ])("keyed by %s is refused", (_, key) => {
    const r = run(`const cache = new WeakMap<object, Promise<Item | null>>();\n${q(`  if (!cache.has(${key})) cache.set(${key}, item(ctx, id));\n  return await cache.get(${key})!;`)}`);
    expect(r.why).toMatch(/keys it by something other than `ctx`: one isolate serves several shards/);
    expect(r.out).toContain("handler: async (ctx");
  });

  const trigger = (key: string, cache: string, body: string) => `import { Triggers } from "convex-helpers/server/triggers";
const cache = new WeakMap<object, ${cache}>();
async function first(ctx: QueryCtx, id: ItemId) {
${body.replaceAll("KEY", key)}
}
const triggers = new Triggers();
triggers.register("items", async (ctx: MutationCtx, change: { id: ItemId }) => {
  const d = await first(ctx, change.id);
  if (d) await ctx.db.insert("log", { name: d.name });
});
${q("  return await first(ctx, id);")}`;
  it.each<[string, string]>([
    ["of Promises, keyed by ctx", trigger("ctx", "Promise<Item | null>", "  if (!cache.has(KEY)) cache.set(KEY, item(ctx, id));\n  return await cache.get(KEY)!;")],
    ["of Promises, keyed by ctx.db", trigger("ctx.db", "Promise<Item | null>", "  if (!cache.has(KEY)) cache.set(KEY, item(ctx, id));\n  return await cache.get(KEY)!;")],
    ["of documents", trigger("ctx", "Item", "  const hit = cache.get(KEY);\n  if (hit) return hit;\n  const d = await item(ctx, id);\n  if (d) cache.set(KEY, d);\n  return d;")],
  ])("read by a trigger is refused: the triggers of a mutation share one ctx (%s)", (_, source) => {
    const r = run(source);
    expect(r.why).toMatch(/keyed by `ctx` and used by trigger items: in Convex each change that fires a trigger has a `ctx` of its own/);
    expect(r.out).toContain("async function first(");
  });
});

describe("what a module-level variable keeps of the database", () => {
  const SHARDS = /one isolate serves several shards, so one tenant's rows could answer another's call\. Make it inside the function, or in a module-level `WeakMap` keyed by `ctx`/;
  it.each<[string, string, RegExp]>([
    ["Promises by id", `const cache = new Map<ItemId, Promise<Item | null>>();\n${q("  if (!cache.has(id)) cache.set(id, item(ctx, id));\n  return await cache.get(id)!;")}`, /the cache `cache` \(a\.ts:24\), which stays one of Promises: it is at module level/],
    ["one Promise", `let pending: Promise<Item | null> | undefined;\n${q("  return await (pending ??= item(ctx, id));")}`, /`pending` \(a\.ts:24\), a Promise kept at module level/],
    ["a WeakMap keyed by something else", `const cache = new WeakMap<object, Promise<Item | null>>();\n${q("  const d = await sure(ctx, id);\n  cache.set(d, item(ctx, id));\n  return await cache.get(d)!;")}`, /`cache\.set\(d, item\(ctx, id\)\)` keys it by something other than `ctx`/],
    ["documents by id", `const cache = new Map<ItemId, Item | null>();\n${q("  const hit = cache.get(id);\n  if (hit) return hit;\n  const d = await item(ctx, id);\n  cache.set(id, d);\n  return d;")}`, /`cache` \(a\.ts:24\), which outlives a call, and `cache\.set\(id, d\)` \(a\.ts:29\) may change it/],
    ["documents in an object", `const byId: Record<string, Item> = {};\n${q("  return (byId[id] ??= await sure(ctx, id));")}`, /`byId` \(a\.ts:24\), which outlives a call, and `byId\[id\] \?\?= await sure\(ctx, id\)` \(a\.ts:26\) may change it/],
    ["a field of a row", `let title: string | undefined;\n${q("  if (title === undefined) {\n    const d = await sure(ctx, id);\n    title = d.name;\n  }\n  return title;")}`, /`title` \(a\.ts:24\), which outlives a call, and `title = d\.name` \(a\.ts:28\) may change it/],
    ["rows, through another name of it", `const names: string[] = [];\n${q("  const list = names;\n  list.push((await sure(ctx, id)).name);\n  return list.length;")}`, /`names` \(a\.ts:24\), which outlives a call, and `list\.push\(\(await sure\(ctx, id\)\)\.name\)` \(a\.ts:27\) may change it/],
    ["rows, in an array it holds", `const byName = new Map<string, string[]>();\n${q("  const d = await sure(ctx, id);\n  const list = byName.get(d.name) ?? [];\n  list.push(d._id);\n  return list.length;")}`, /`byName` \(a\.ts:24\), which outlives a call, and `list\.push\(d\._id\)` \(a\.ts:28\) may change it/],
    ["rows, in a field taken out of it", `const state = { names: [] as string[] };\n${q("  const { names } = state;\n  names.push((await sure(ctx, id)).name);\n  return names.length;")}`, /`state` \(a\.ts:24\), which outlives a call, and `names\.push\(\(await sure\(ctx, id\)\)\.name\)` \(a\.ts:27\) may change it/],
    ["who is signed in", `let me: unknown;\n${q("  me ??= await ctx.auth.getUserIdentity();\n  return me;")}`, /`me` \(a\.ts:24\), which outlives a call, and `me \?\?= await ctx\.auth\.getUserIdentity\(\)` \(a\.ts:26\) may change it/],
    ["rows, through a plain helper", `const seen: string[] = [];\nfunction keep(names: string[]) { seen.push(...names); }\n${q('  const all = await ctx.db.query("items").collect();\n  keep(all.map((d: Item) => d.name));\n  return all.length;')}`, /`seen` \(a\.ts:24\), which outlives a call, and `seen\.push\(\.\.\.names\)` \(a\.ts:25\) may change it/],
    ["rows, in a cache handed to a helper", `const cache = new Map<string, string>();\nfunction put(to: Map<string, string>, key: string, d: Item) { to.set(key, d.name); }\n${q("  put(cache, id, await sure(ctx, id));\n  return cache.get(id);")}`, /`cache` \(a\.ts:24\), which outlives a call, and `to\.set\(key, d\.name\)` \(a\.ts:25\) may change it/],
    ["rows, in a static field", `class Names { static all: string[] = []; }\n${q("  Names.all.push((await sure(ctx, id)).name);\n  return Names.all;")}`, /`all` \(a\.ts:24\), which outlives a call, and `Names\.all\.push\(\(await sure\(ctx, id\)\)\.name\)` \(a\.ts:26\) may change it/],
    ["rows, in an instance made at module level", `class Names {\n  private byId = new Map<string, string>();\n  put(key: string, name: string) { this.byId.set(key, name); }\n  of(key: string) { return this.byId.get(key); }\n}\nconst names = new Names();\n${q("  names.put(id, (await sure(ctx, id)).name);\n  return names.of(id);")}`, /`names` \(a\.ts:29\), which outlives a call, and `this\.byId\.set\(key, name\)` \(a\.ts:26\) may change it/],
    ["rows, on globalThis", q("  (globalThis as any).last = await sure(ctx, id);\n  return (globalThis as any).last;"), /`globalThis\.last` \(a\.ts:25\)/],
    ["a loader made at module level", `function memoize(load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null>) {\n  const cache = new Map<ItemId, Promise<Item | null>>();\n  return (ctx: QueryCtx, id: ItemId) => {\n    if (!cache.has(id)) cache.set(id, load(ctx, id));\n    return cache.get(id)!;\n  };\n}\nconst cached = memoize(item);\n${q("  return await cached(ctx, id);")}`, /the cache `cache` \(a\.ts:25\), which stays one of Promises: it lives as long as the isolate/],
    ["the same, of documents", `function memoize(load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null>) {\n  const cache = new Map<ItemId, Item | null>();\n  return async (ctx: QueryCtx, id: ItemId) => {\n    if (!cache.has(id)) cache.set(id, await load(ctx, id));\n    return cache.get(id)!;\n  };\n}\nconst cached = memoize(item);\n${q("  return await cached(ctx, id);")}`, /`cache` \(a\.ts:25\), which outlives a call, and `cache\.set\(id, await load\(ctx, id\)\)` \(a\.ts:27\) may change it/],
  ])("%s: the function stays async, so Ember refuses it", (_, source, why) => {
    const r = run(source);
    // (`item` is synchronous, and the type of a function that is given it says so.)
    expect(r.out).toBe(source.replace("(load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null>)", "(load: (ctx: QueryCtx, id: ItemId) => Item | null)"));
    expect(r.why).toMatch(why);
    expect(r.why).toMatch(SHARDS);
  });

  it("a handler that is not async becomes one, so that it is refused too", () => {
    const source = `const names: string[] = [];
export const f = query({ handler: (ctx) => {
  if (names.length) return names;
  return ctx.db.query("items").collect().then((all: Item[]) => {
    names.push(...all.map((d) => d.name));
    return names;
  });
} });
`;
    const r = run(source);
    expect(r.why).toMatch(SHARDS);
    expect(r.out).toBe(stays(source).replace("handler: (ctx)", "handler: async (ctx)"));
  });

  it.each<[string, string]>([
    ["a constant that a local starts from", `const LIMIT = 500;\nexport const NAMES = ["a", "b"];\n${q("  let left = LIMIT;\n  let all = NAMES;\n  const rows = await ctx.db.query(\"items\").collect();\n  left -= rows.length;\n  all = rows.map((d: Item) => d.name);\n  return [left, all, (await item(ctx, id))?.name];")}`],
    ["a constant given to a parameter that is changed", `const PAGE = 10;\nfunction pages(size = PAGE, n: number) { size += n; return size; }\n${q("  const d = await sure(ctx, id);\n  return pages(PAGE, d.name.length);")}`],
    ["a component's client", `import { Counter } from "counter-client";\nconst counter = new Counter({} as never);\n${m('  const d = await sure(ctx, id);\n  counter.add(ctx, d.name, 1);\n  return d.name;')}`],
  ])("%s is left alone", (_, source) => {
    const r = run(source);
    expect(r.why).toBe("");
    expect(r.out).toMatch(/export const f = (query|mutation)\(\{ handler: \(ctx/);
  });

  // (What it keeps does not matter, nor who uses it: nothing here shows that it is no tenant's.)
  it.each<[string, string, string, string]>([
    ["what is computed from its key alone", `const cache = new Map<string, RegExp>();\nfunction re(source: string) {\n  let r = cache.get(source);\n  if (!r) cache.set(source, (r = new RegExp(source)));\n  return r;\n}\n${q("  return re((await sure(ctx, id)).name).test(id);")}`, "cache", "async"],
    ["what never comes from the database", `let calls = 0;\n${q("  calls++;\n  return await item(ctx, id);")}`, "calls", "async"],
    ["what only actions use", `const tokens = new Map<string, string>();\nexport const g = action({ handler: async (ctx) => {\n  tokens.set("a", await ctx.runQuery("a:f" as never, {}));\n} });\n${q("  return await item(ctx, id);")}`, "tokens", ""],
  ])("%s: an item where it is declared", (_, source, name, keeps) => {
    const r = run(source);
    expect(r.manual.filter((x) => x.code === "module-state").map((x) => x.message)).toEqual([expect.stringMatching(new RegExp(`^.${name}. outlives a call`))]);
    expect(r.out.includes("export const f = query({ handler: async (ctx")).toBe(!!keeps);
  });

  it("a builder is no cache: a thousand of them, each made from the one before, are not too deep for TypeScript", () => {
    const N = 1200;
    // (From the last to the first, so that the type of each asks for all those under it.)
    const many = Array.from({ length: N }, (_, i) => `const m${N - i} = customAction(${i === N - 1 ? "action" : `m${N - i - 1}`}, customCtx(async () => ({ k: 1 })));\n`).join("");
    const cache = "const names = new Map<string, Item | null>();\n";
    const r = run(`import { customCtx, customAction } from "convex-helpers/server/customFunctions";\n${many}${cache}export const g = m${N}({ args: {}, handler: async () => 1 } as any);\n${q("  const d = await item(ctx, id);\n  names.set(id, d);\n  return names.get(id);")}`);
    // What is a cache of the module's, beside them, is still seen.
    expect(r.manual.filter((x) => x.code === "async-handler").map((x) => x.message)).toEqual([expect.stringMatching(/^query f stays async because .*`names`.*, which outlives a call, and `names\.set\(id, d\)`/)]);
  });

  it("the same factory called in both: neither changes", () => {
    const source = `function memoize(load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null>) {
  const cache = new Map<ItemId, Promise<Item | null>>();
  return (ctx: QueryCtx, id: ItemId) => {
    if (!cache.has(id)) cache.set(id, load(ctx, id));
    return cache.get(id)!;
  };
}
const cached = memoize(item);
${q("  const own = memoize(item);\n  return [await own(ctx, id), await cached(ctx, id)];")}`;
    const r = run(source);
    expect(r.why).toMatch(SHARDS);
    // (But for the type of what is given `item`, which is synchronous now.)
    expect(r.out).toBe(source.replace("(load: (ctx: QueryCtx, id: ItemId) => Promise<Item | null>)", "(load: (ctx: QueryCtx, id: ItemId) => Item | null)"));
  });
});
