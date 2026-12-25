// The failure of a load of a cache that is gone when it is caught (#238): the run that made the cache has ended by what comes after,
// so a load that still runs in Convex reads for nobody. A whole app, as such apps are: a factory gives functions that keep what they
// load, and answers `null` where one fails; its mutations fire triggers, have an `onSuccess`, and write after that run has ended; and
// another file has a `Proxy` of the database. Each app runs as it was written, under convex and convex-helpers, and converted.
import { describe, expect, it } from "vitest";
import { answered, app, holes } from "./migrate-app.ts";

const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ docs: defineTable({ body: v.string(), depth: v.optional(v.number()), next: v.optional(v.id("docs")) }), audit: defineTable({ by: v.string() }) });
`;
/** A database whose `insert` says who wrote: the rest is what the one that it is over has. */
const SIGNED = `import type { MutationCtx } from "./_generated/server";
type Db = MutationCtx["db"];
export function signed(db: Db, by: string): Db {
  const insert = (async (table: "audit", row: { by: string }) => await db.insert(table, { by: row.by + " of " + by })) as Db["insert"];
  return new Proxy(db, {
    get(target, key) {
      if (key === "insert") return insert;
      const has: unknown = Reflect.get(target, key, target);
      return typeof has === "function" ? has.bind(target) : has;
    },
  });
}
`;
const HEAD = `import { stream } from "convex-helpers/server/stream";
import { customMutation } from "convex-helpers/server/customFunctions";
import { type Change, Triggers } from "convex-helpers/server/triggers";
import { v } from "convex/values";
import type { DataModel, Doc, Id, TableNames } from "./_generated/dataModel";
import { action, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import schema from "./schema";
import { signed } from "./signed";
type Any = QueryCtx | MutationCtx;
`;
/** Fires a trigger for each barrel, and writes to one once the handler is done. */
const BUILDER = `const triggers = new Triggers<DataModel, MutationCtx>();
async function noted<T extends TableNames>(ctx: MutationCtx, change: Change<any, DataModel, T>) {
  const row = change.newDoc ?? change.oldDoc;
  await ctx.db.insert("audit", { by: change.operation + " " + String((row as { body?: string } | null)?.body) });
}
triggers.register("docs", async (ctx, change) => { await noted(ctx, change); });
const noting = customMutation(mutation, { args: {}, input: async (ctx) => { const own = triggers.wrapDB(ctx); return { ctx: own, args: {}, onSuccess: async () => { for (const d of await ctx.db.query("docs").collect()) await own.db.patch(d._id, { depth: 9 }); } }; } });
`;
const FACTORY = `type Cellar = { min: number };
type Memo = { ripe: Map<string, Promise<boolean>> };
const newMemo = (): Memo => ({ ripe: new Map() });
/** What may be anything, by its type: that Proxy too. */
const HOUSE = JSON.parse('{"least":0}');
async function taste(ctx: Any, cellar: Cellar, id: Id<"docs">): Promise<boolean> {
  const barrel = await ctx.db.get(id);
  if (!barrel?.next) throw new Error("no barrel after it");
  const next = await ctx.db.get(barrel.next);
  if (!next) throw new Error("the next one is gone");
  return (next.depth ?? 0) > cellar.min + HOUSE.least;
}
function tasted(ctx: Any, cellar: Cellar, memo: Memo, id: Id<"docs">): Promise<boolean> {
  const hit = memo.ripe.get(id);
  if (hit) return hit;
  const p = taste(ctx, cellar, id);
  memo.ripe.set(id, p);
  return p;
}
async function bothRipe(ctx: Any, cellar: Cellar, memo: Memo, id: Id<"docs">): Promise<boolean> {
  const barrel = await ctx.db.get(id);
  const two = barrel?.next ? [id, barrel.next] : [id];
  return (await Promise.all(two.map((x) => tasted(ctx, cellar, memo, x)))).every((x) => x);
}
function palateOf(ctx: Any, cellar: Cellar) {
  const memo = newMemo();
  return { ripe: async (id: Id<"docs">): Promise<boolean | null> => { return await bothRipe(ctx, cellar, memo, id).catch(() => null); } };
}
type Palate = ReturnType<typeof palateOf>;
async function labelOf(ctx: Any, cellar: Cellar, id: Id<"docs">, given: { palate?: Palate } = {}): Promise<string> {
  const palate = given.palate ?? palateOf(ctx, cellar);
  const [one, two] = await eachOf([id, id], palate.ripe);
  return String(one) + String(two);
}
async function eachOf<T, R>(of: readonly T[], f: (x: T) => Promise<R>): Promise<R[]> { return await Promise.all(of.map((x) => f(x))); }
`;
/** Three barrels, each before the next; the last is before none. */
const FILL = `const third = await ctx.db.insert("docs", { body: "c", depth: 3 }); const second = await ctx.db.insert("docs", { body: "b", depth: 2, next: third }); const first = await ctx.db.insert("docs", { body: "a", depth: 1, next: second }); const all = [first, second, third, args.id];`;
const LABELS = `const says: string[] = []; for (const id of all) { says.push(await labelOf(ctx, { min: 1 }, id)); await ctx.db.patch(id, { depth: 7 }); } return says;`;
const FUNCTIONS = `export const bottle = noting({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} ${LABELS} } });
export const shown = query({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const palate = palateOf(ctx, { min: 1 }); return [await palate.ripe(args.id), await labelOf(ctx, { min: 2 }, args.id, { palate }), await labelOf(ctx, { min: 0 }, args.id)]; } });
export const poor = query({ args: { id: v.id("docs") }, handler: async (ctx, _args) => { const palate = palateOf(ctx, { min: 1 }); const all = await stream(ctx.db, schema).query("docs").filterWith(async (d) => (await palate.ripe(d._id)) === null).take(3); return all.map((d) => d.body); } });
export const counted = action({ args: { id: v.id("docs") }, handler: async () => (await eachOf([1, 2], async (x) => x + 1)).length });
export const stock = mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const db = signed(ctx.db, "cellar"); await db.insert("audit", { by: "stock" }); await db.patch(args.id, { depth: 4 }); return (await db.get(args.id))?.depth; } });
`;
const CALLS = [{ fn: "bottle", kind: "mutation" }, { fn: "shown", kind: "query" }, { fn: "stock", kind: "mutation" }, { fn: "counted", kind: "action" }, { fn: "poor", kind: "query" }] as const;
/** Writes what the loads read before, and after, what it is given to run. */
const ASIDE = `async function visit(ctx: Any, id: Id<"docs">, by: { cellar: Cellar; memo: Memo }): Promise<string> { const d = await ctx.db.get(id); return String(d?.body) + String(await bothRipe(ctx, by.cellar, by.memo, id)); }
function roundOf(ctx: Any, cellar: Cellar) { const seen = newMemo(); return { visit: async (id: Id<"docs">) => { const d = await ctx.db.get(id); return [d?.body, await visit(ctx, id, { cellar, memo: seen }).catch(() => "none")]; } }; }
async function away<T>(ctx: MutationCtx, id: Id<"docs">, work: () => Promise<T>): Promise<T> { const d = await ctx.db.get(id); if (d) await ctx.db.patch(id, { depth: 0 }); try { const out = await work(); if (d) await ctx.db.patch(id, { next: id }); return out; } finally { if (d) await ctx.db.patch(id, { depth: 3 }); } }
`;
/** Other ways to have such an object, and to hand it on: each says what it is of all that are given. */
const all = (says: string) => `handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { says.push(${says}); await ctx.db.patch(id, { depth: 7 }); } return says; }`;
const FORMS: Record<string, string> = {
  "two caches, and the time of the run as a default": `function agedOf(ctx: Any, cellar: Cellar, at = Date.now()) {
  const memo = newMemo();
  const casks = new Map<string, Promise<Doc<"docs"> | null>>();
  const cask = (id: Id<"docs">) => { let p = casks.get(id); if (!p) { p = ctx.db.get(id); casks.set(id, p); } return p; };
  return { old: async (id: Id<"docs">) => { try { const d = await cask(id); return d !== null && d._creationTime <= at && (await tasted(ctx, cellar, memo, id)); } catch { return null; } } };
}
async function oldOnes(ctx: Any, cellar: Cellar, id: Id<"docs">) { const aged = agedOf(ctx, cellar); return [await aged.old(id), await aged.old(id)]; }
export const f = noting({ args: { id: v.id("docs") }, ${all("await oldOnes(ctx, { min: 1 }, id)")} });
`,
  "in a spread of what was given": `type Given = { palate?: Palate; mark?: string };
async function cardOf(ctx: Any, cellar: Cellar, id: Id<"docs">, isShort: boolean, given: Given = {}) { const palate = given.palate ?? palateOf(ctx, cellar); return (given.mark ?? "-") + (isShort ? "" : String(await palate.ripe(id))); }
async function cardsOf(ctx: Any, cellar: Cellar, ids: Id<"docs">[], given: Given = {}) { const own = { ...given, palate: given.palate ?? palateOf(ctx, cellar) }; return await Promise.all(ids.map(async (id) => cardOf(ctx, cellar, id, false, own))); }
export const f = noting({ args: { id: v.id("docs") }, ${all('await cardsOf(ctx, { min: 1 }, [id, id], { mark: "+" })')} });
`,
  "a member that may not be there": `async function firstOf(ctx: Any, ids: Id<"docs">[], isRipe?: Palate["ripe"]) { const are = (await ctx.db.get(ids[0]!)) && isRipe ? await Promise.all(ids.map(isRipe)) : []; return are.map(String).join(); }
async function firstIn(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); return (await firstOf(ctx, [id, id], palate.ripe)) + (await firstOf(ctx, [id])); }
export const f = noting({ args: { id: v.id("docs") }, ${all("await firstIn(ctx, { min: 1 }, id)")} });
`,
  "a closure in a literal that is given on": `async function lineOf(of: { now: string; next: () => Promise<boolean | null> }) { return of.now + String(await of.next()); }
async function lineIn(ctx: Any, cellar: Cellar, id: Id<"docs">) { const palate = palateOf(ctx, cellar); return await lineOf({ now: "x", next: () => palate.ripe(id) }); }
export const f = noting({ args: { id: v.id("docs") }, ${all("await lineIn(ctx, { min: 1 }, id)")} });
`,
  "options that a function makes of the cache": `const rulesOf = (memo: Memo) => ({ memo, isStrict: true });
async function strictly(ctx: Any, cellar: Cellar, id: Id<"docs">, rules: { memo: Memo; isStrict: boolean }) { return (await tasted(ctx, cellar, rules.memo, id)) && rules.isStrict; }
function strictOf(ctx: Any, cellar: Cellar) { const memo = newMemo(); return { ripe: async (id: Id<"docs">) => await strictly(ctx, cellar, id, rulesOf(memo)).catch(() => null) }; }
async function strictIn(ctx: Any, cellar: Cellar, id: Id<"docs">) { const strict = strictOf(ctx, cellar); return [await strict.ripe(id), await strict.ripe(id)]; }
export const f = noting({ args: { id: v.id("docs") }, ${all("await strictIn(ctx, { min: 1 }, id)")} });
`,
  "a function that is over in the `try`": `async function checked(ctx: Any, cellar: Cellar, id: Id<"docs">) { const memo = newMemo(); if (!(await bothRipe(ctx, cellar, memo, id))) throw new Error("not ripe"); }
async function isSound(ctx: Any, cellar: Cellar, id: Id<"docs">) { try { await checked(ctx, cellar, id); return true; } catch (e) { if (e instanceof RangeError) throw e; return false; } }
export const f = noting({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { if (!(await isSound(ctx, { min: 1 }, id))) continue; says.push((await ctx.db.get(id))?.body); await ctx.db.patch(id, { depth: 7 }); } return says; } });
`,
  "made in the `try`, of a function that writes when it is over": `export const f = noting({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { try { const memo = newMemo(); says.push(await bothRipe(ctx, { min: 1 }, memo, id), await tasted(ctx, { min: 1 }, memo, id)); } catch { says.push("none"); } await ctx.db.patch(id, { depth: 7 }); } return says; } });
`,
  "one load, made in the `try`, beside a query that asks again": `export const f = noting({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { try { const memo = newMemo(); says.push(await tasted(ctx, { min: 1 }, memo, id), await tasted(ctx, { min: 1 }, memo, id)); } catch { says.push("none"); } await ctx.db.patch(id, { depth: 7 }); } return says; } });
export const other = query({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const memo = newMemo(); const says: unknown[] = []; for (const _ of [1, 2]) { try { says.push(await tasted(ctx, { min: 1 }, memo, args.id)); } catch { says.push("none"); } } return says; } });
`,
  "in what a function is given to run, that writes before and after it": `async function aside(ctx: MutationCtx, id: Id<"docs">, work: () => Promise<string>) { await ctx.db.patch(id, { depth: 5 }); const says = await work(); await ctx.db.patch(id, { depth: 0 }); return says; }
export const f = noting({ args: { id: v.id("docs") }, ${all("await aside(ctx, id, async () => await labelOf(ctx, { min: 1 }, id))")} });
`,
  "caught in a closure, of an object that is gone in what is given to run": `${ASIDE}async function rounds(ctx: Any, ids: Id<"docs">[]) { const round = roundOf(ctx, { min: 1 }); const says: unknown[] = []; for (const id of ids) says.push(await round.visit(id), await round.visit(id)); return says; }
export const f = noting({ args: { id: v.id("docs") }, ${all("await away(ctx, id, async () => { const n = await rounds(ctx, [id, args.id]); return [n, 1]; })")} });
`,
  "two loads side by side, in a load that is kept": `type Hold = { deep: Map<string, Promise<number>>; total?: Promise<{ depth: number; isAny: boolean }> };
const newHold = (): Hold => ({ deep: new Map() });
function deepOf(ctx: Any, hold: Hold, id: Id<"docs">) { const hit = hold.deep.get(id); if (hit) return hit; const p = (async () => { const d = await ctx.db.get(id); if (!d?.depth) throw new Error("no depth"); return d.depth; })(); hold.deep.set(id, p); return p; }
async function anyOf(ctx: Any, cellar: Cellar) { const all = await ctx.db.query("docs").collect(); if (all.length > 40) throw new Error("too many"); return all.some((d) => (d.depth ?? 0) > cellar.min); }
async function totalOf(ctx: Any, cellar: Cellar, id: Id<"docs">, at = Date.now(), hold: Hold = newHold()) { return (hold.total ??= (async () => { const [depth, isAny] = await Promise.all([deepOf(ctx, hold, id), anyOf(ctx, cellar)]); return { depth, isAny: isAny || depth > at }; })()); }
async function totals(ctx: Any, id: Id<"docs">) { const hold = newHold(); const one = async () => { try { return (await totalOf(ctx, { min: 1 }, id, 5, hold)).isAny; } catch { return "none"; } }; return [await one(), await one()]; }
export const f = noting({ args: { id: v.id("docs") }, ${all("await totals(ctx, id)")} });
`,
  "a small function that is given what to load": `type Sights = { docs: Map<string, Promise<boolean>>; nexts: Map<string, Promise<boolean>> };
const newSights = (): Sights => ({ docs: new Map(), nexts: new Map() });
function once<T>(kept: Map<string, Promise<T>>, key: string, read: () => Promise<T>) { const hit = kept.get(key); if (hit) return hit; const pending = read(); kept.set(key, pending); return pending; }
function isDeep(ctx: Any, cellar: Cellar, id: Id<"docs">, sights: Sights) { return once(sights.docs, id, async () => { const d = await ctx.db.get(id); return !!d && (d.depth ?? 0) > cellar.min; }); }
function isNext(ctx: Any, id: Id<"docs">, at: number, sights: Sights) { return once(sights.nexts, id, async () => { const d = await ctx.db.get(id); return !!d?.next && at > 0 && (await ctx.db.get(d.next)) !== null; }); }
async function isShown(ctx: Any, cellar: Cellar, d: Doc<"docs">, options: { sights?: Sights; at?: number } = {}) { const sights = options.sights ?? newSights(); const at = options.at ?? Date.now(); if (await isDeep(ctx, cellar, d._id, sights)) return true; return await isNext(ctx, d._id, at, sights); }
async function shownOf(ctx: Any, cellar: Cellar, rows: Doc<"docs">[], options: { sights?: Sights; at?: number } = {}) { const sights = options.sights ?? newSights(); const is = await Promise.all(rows.map((d) => isShown(ctx, cellar, d, { ...options, sights }))); return rows.filter((_, i) => is[i]); }
export const f = noting({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { const rows = await ctx.db.query("docs").collect(); says.push((await shownOf(ctx, { min: 2 }, rows)).map((d) => d.body), await isShown(ctx, { min: 1 }, rows[0]!)); await ctx.db.patch(id, { depth: 7 }); } return says; } });
`,
  "a small function that is given what to load, by what a kit has": `type Sights = { docs: Map<string, Promise<boolean>>; nexts: Map<string, Promise<boolean>> };
const newSights = (): Sights => ({ docs: new Map(), nexts: new Map() });
function once<T>(kept: Map<string, Promise<T>>, key: string, read: () => Promise<T>) { const hit = kept.get(key); if (hit) return hit; const pending = read(); kept.set(key, pending); return pending; }
function isDeep(ctx: Any, cellar: Cellar, id: Id<"docs">, sights: Sights) { return once(sights.docs, id, async () => { const d = await ctx.db.get(id); return !!d && (d.depth ?? 0) > cellar.min; }); }
function isNext(ctx: Any, id: Id<"docs">, at: number, sights: Sights) { return once(sights.nexts, id, async () => { const d = await ctx.db.get(id); return !!d?.next && at > 0 && (await ctx.db.get(d.next)) !== null; }); }
async function isShown(ctx: Any, cellar: Cellar, d: Doc<"docs">, options: { sights?: Sights; at?: number } = {}) { const sights = options.sights ?? newSights(); const at = options.at ?? Date.now(); if (await isDeep(ctx, cellar, d._id, sights)) return true; return await isNext(ctx, d._id, at, sights); }
async function shownOf(ctx: Any, cellar: Cellar, rows: Doc<"docs">[], options: { sights?: Sights; at?: number } = {}) { const sights = options.sights ?? newSights(); const is = await Promise.all(rows.map((d) => isShown(ctx, cellar, d, { ...options, sights }))); return rows.filter((_, i) => is[i]); }
type Rack = { ripes: Map<string, Promise<number>>; shown: Sights };
type Shelf = { kind: "all" } | { kind: "some"; bins: ReadonlySet<string> };
async function shelfOf(ctx: Any, id: Id<"docs">): Promise<Shelf> { const d = await ctx.db.get(id); return d?.next ? { kind: "some", bins: new Set([String(d.next)]) } : { kind: "all" }; }
async function open(ctx: Any, shelf: Shelf, d: Doc<"docs">, options: { sights?: Sights; at?: number } = {}) { if (shelf.kind === "some" && !shelf.bins.has(String(d._id)) && !(await isShown(ctx, { min: 1 }, d, options))) throw new Error("shut"); return d; }
function rackOf(ctx: Any, id: Id<"docs">, at?: number) { const rack: Rack = { ripes: new Map(), shown: newSights() }; const shelf = () => shelfOf(ctx, id); return { see: async (d: Doc<"docs">) => { const on = await shelf(); return on.kind === "all" || (await isShown(ctx, { min: 1 }, d, { sights: rack.shown, at })); }, name: async (d: Doc<"docs">) => (await open(ctx, await shelf(), d, { sights: rack.shown, at })).body }; }
async function told(ctx: Any, id: Id<"docs">) { try { const rack = rackOf(ctx, id); const rows = await ctx.db.query("docs").collect(); return [await Promise.all(rows.map((d) => rack.see(d))), await rack.name(rows[0]!)]; } catch { return "shut"; } }
async function pages(ctx: Any) { const sights = newSights(); const says: unknown[] = []; for (const min of [2, 2]) says.push((await shownOf(ctx, { min }, await ctx.db.query("docs").collect(), { sights })).length); return says; }
export const f = noting({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { says.push(await told(ctx, id), await pages(ctx)); await ctx.db.patch(id, { depth: 7 }); says.push(await told(ctx, id), await isShown(ctx, { min: 0 }, (await ctx.db.get(id))!, { sights: newSights() })); } return says; } });
`,
  "a test of a tree, in a query": `type Rule = { all: Rule[] } | { body: string } | { isRipe: boolean };
async function fits(rule: Rule, test: (rule: Rule) => Promise<boolean>): Promise<boolean> { const go = async (r: Rule): Promise<boolean> => { if (!("all" in r)) return await test(r); for (const x of r.all) if (!(await go(x))) return false; return true; }; return await go(rule); }
function linkedOf(ctx: Any, cellar: Cellar) { const memo = newMemo(); const rows = new Map<string, Promise<Doc<"docs"> | null>>(); return { ripe: async (id: Id<"docs">) => await bothRipe(ctx, cellar, memo, id).catch(() => null), bodyOf: async (id: Id<"docs">) => { let p = rows.get(id); if (!p) { p = ctx.db.get(id); rows.set(id, p); } return (await p)?.body; } }; }
async function isPicked(ctx: Any, rule: Rule, id: Id<"docs">) { const linked = linkedOf(ctx, { min: 1 }); return await fits(rule, async (r) => ("body" in r ? (await linked.bodyOf(id)) === r.body : "isRipe" in r && (await linked.ripe(id)) === r.isRipe)); }
export const f = query({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const says: unknown[] = []; for (const d of await ctx.db.query("docs").collect()) says.push(await isPicked(ctx, { all: [{ body: d.body }, { all: [{ isRipe: false }] }] }, d._id), await isPicked(ctx, { body: "a" }, args.id)); return says; } });
`,
  "beside a ctx with a database of its own": `function limited(db: QueryCtx["db"]): QueryCtx["db"] { let n = 0; const ask = ((table: "docs") => { if (++n > 9) throw new Error("too many"); return db.query(table); }) as QueryCtx["db"]["query"]; return new Proxy(db, { get(target, key) { if (key === "query") return ask; const has: unknown = Reflect.get(target, key, target); return typeof has === "function" ? has.bind(target) : has; } }); }
export const f = query({ args: { id: v.id("docs") }, handler: async (ctx, args) => await labelOf(ctx, { min: 1 }, args.id) });
export const own = query({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const own = { ...ctx, db: limited(ctx.db) }; const says: unknown[] = [args.id === undefined]; for (const d of await own.db.query("docs").collect()) says.push(await labelOf(ctx, { min: 1 }, d._id)); return says; } });
`,
};
/** Its hook changes what the loads read, and asks for them again, of the cache that the handler has had. */
const AGAIN = `async function again(ctx: MutationCtx, memo: Memo) { const says: string[] = []; for (const d of await ctx.db.query("docs").collect()) { await ctx.db.patch(d._id, { next: d._id, depth: 9 }); try { says.push(String(await tasted(ctx, { min: 1 }, memo, d._id))); } catch { says.push("none"); } } await ctx.db.insert("audit", { by: says.join() }); }
const sharing = customMutation(mutation, { args: {}, input: async (ctx) => { const memo = newMemo(); return { ctx: { memo }, args: {}, onSuccess: async () => { await again(ctx, memo); } }; } });
`;
/** What a mutation answers that asks, writes what the failed load reads, and asks again. */
const twice = (first: string, second: string, own = "") => `mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${own} const says: unknown[] = [${first}]; await ctx.db.patch(args.id, { next: args.id, depth: 9 }); says.push(${second}); return says; } });
`;
/** What keeps its item: the object, or its cache, is asked again when what it reads has changed. A hook closes its builder. */
const HELD: Record<string, string> = {
  "the hook asks the cache itself": `${AGAIN}export const o = sharing({ args: { id: v.id("docs") }, handler: async (ctx, args) => { try { return await bothRipe(ctx, { min: 1 }, ctx.memo, args.id); } catch { return null; } } });
`,
  "who calls gives it, and writes": `export const o = ${twice("await palate.ripe(args.id)", "await labelOf(ctx, { min: 1 }, args.id, { palate })", "const palate = palateOf(ctx, { min: 1 });")}`,
  "who calls gives it, for a spread": `async function cardsOf(ctx: Any, ids: Id<"docs">[], given: { palate?: Palate } = {}) { const own = { ...given, palate: given.palate ?? palateOf(ctx, { min: 1 }) }; return await Promise.all(ids.map(async (id) => String(await own.palate.ripe(id)))); }
export const o = ${twice("await palate.ripe(args.id)", "await cardsOf(ctx, [args.id], { palate })", "const palate = palateOf(ctx, { min: 1 });")}`,
  "the literal with its closure is kept": `type Last = { of?: { next: () => Promise<boolean | null> } };
async function lineOf(ctx: Any, last: Last, of: { now: string; next: () => Promise<boolean | null> }) { last.of = of; return of.now + String(await of.next()); }
async function lineIn(ctx: Any, last: Last, id: Id<"docs">) { const palate = palateOf(ctx, { min: 1 }); return await lineOf(ctx, last, { now: "x", next: () => palate.ripe(id) }); }
export const o = ${twice("await lineIn(ctx, last, args.id)", "await last.of!.next()", "const last: Last = {};")}`,
  "a cast says that it is a text": `type Last = { f?: string };
async function lineOf(ctx: Any, last: Last, of: { now: string }) { last.f = of.now; return (await ctx.db.query("docs").collect()).length; }
async function lineIn(ctx: Any, last: Last, id: Id<"docs">) { const palate = palateOf(ctx, { min: 1 }); return [await lineOf(ctx, last, { now: palate.ripe as unknown as string }), await palate.ripe(id)]; }
export const o = ${twice("await lineIn(ctx, last, args.id)", 'await (last.f as unknown as Palate["ripe"])(args.id)', "const last: Last = {};")}`,
  "what makes the options keeps the cache": `type Last = { memo?: Memo };
const rulesOf = (last: Last, memo: Memo) => { last.memo = memo; return { memo, isStrict: true }; };
function strictOf(ctx: Any, last: Last) { const memo = newMemo(); return { ripe: async (id: Id<"docs">) => await bothRipe(ctx, { min: 1 }, rulesOf(last, memo).memo, id).catch(() => null) }; }
async function strictIn(ctx: Any, last: Last, id: Id<"docs">) { const strict = strictOf(ctx, last); return await strict.ripe(id); }
export const o = ${twice("await strictIn(ctx, last, args.id)", "await bothRipe(ctx, { min: 1 }, last.memo!, args.id).catch(() => null)", "const last: Last = {};")}`,
  "the default is a cache of who calls": `async function sharedIn(ctx: Any, all: Memo, id: Id<"docs">) { const sharedOf = (memo = all) => ({ ripe: async (x: Id<"docs">) => await bothRipe(ctx, { min: 1 }, memo, x).catch(() => null) }); return await sharedOf().ripe(id); }
export const o = ${twice("await sharedIn(ctx, all, args.id)", "await sharedIn(ctx, all, args.id)", "const all = newMemo();")}`,
  "it is made before the `try`": `export const o = mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const memo = newMemo(); const says: unknown[] = []; for (const _ of [1, 2]) { try { says.push(await bothRipe(ctx, { min: 1 }, memo, args.id)); } catch { says.push("none"); } await ctx.db.patch(args.id, { next: args.id, depth: 9 }); } return says; } });
`,
  "it is made in the `try`, and kept": `export const o = mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const last: { memo?: Memo } = {}; const says: unknown[] = []; for (const _ of [1, 2]) { try { const memo = last.memo ?? newMemo(); last.memo = memo; says.push(await bothRipe(ctx, { min: 1 }, memo, args.id)); } catch { says.push("none"); } await ctx.db.patch(args.id, { next: args.id, depth: 9 }); } return says; } });
`,
  "the object is made outside of what is given to run": `${ASIDE}export const o = mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const round = roundOf(ctx, { min: 1 }); const says: unknown[] = []; for (const _ of [1, 2]) says.push(await away(ctx, args.id, async () => await round.visit(args.id))); return says; } });
`,
  "what is given to run gives the object out": `${ASIDE}export const o = mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const got = await away(ctx, args.id, async () => { const round = roundOf(ctx, { min: 1 }); return { round, first: await round.visit(args.id) }; }); return [got.first, await got.round.visit(args.id)]; } });
`,
  "a stream with its closure is kept": `type Last = { rows?: () => Promise<string[]> };
async function pick(ctx: Any, last: Last) { const palate = palateOf(ctx, { min: 1 }); const poor = stream(ctx.db, schema).query("docs").filterWith(async (d) => (await palate.ripe(d._id)) === null); last.rows = async () => (await poor.take(3)).map((d) => d.body); return await last.rows(); }
export const o = ${twice("await pick(ctx, last)", "await last.rows!()", "const last: Last = {};")}`,
};
/** Other ways to put an object before the database, of which a read may do more than answer: what is given back for `new Proxy(db, …)`. */
const PROXIES: Record<string, string> = {
  "it has a `set` too": "return new Proxy(db, { get(target, key) { return key === \"insert\" ? insert : Reflect.get(target, key, target); }, set() { return false; } });",
  "it has a `has` too": "return new Proxy(db, { get(target, key) { return key === \"insert\" ? insert : Reflect.get(target, key, target); }, has() { return true; } });",
  "a read writes": "const seen: { key?: unknown } = {}; return new Proxy(db, { get(target, key) { seen.key = key; return key === \"insert\" ? insert : Reflect.get(target, key, target); } });",
  "a read counts": "let n = 0; return new Proxy(db, { get(target, key) { n++; return key === \"insert\" && n < 9 ? insert : Reflect.get(target, key, target); } });",
  "a read calls a function": "const tell = (key: unknown) => { void db.insert(\"audit\", { by: String(key) }); }; return new Proxy(db, { get(target, key) { tell(key); return key === \"insert\" ? insert : Reflect.get(target, key, target); } });",
  "its handler comes by a name": "const how: ProxyHandler<Db> = { get(target, key) { return key === \"insert\" ? insert : Reflect.get(target, key, target); } }; return new Proxy(db, how);",
  "its handler is made by a function": "const how = (): ProxyHandler<Db> => ({ get(target, key) { return key === \"insert\" ? insert : Reflect.get(target, key, target); } }); return new Proxy(db, how());",
  "it is made by `Object.defineProperty`": "return Object.defineProperty({ ...db }, \"least\", { get: () => insert }) as Db;",
  "it is made by `Object.create`": "return Object.create(db, { least: { get: () => insert } }) as Db;",
};
let n = 0;
const run = async (b: string, files: Record<string, string> = {}, calls: ReadonlyArray<{ fn: string; kind: "query" | "mutation" | "action" }> = CALLS) => {
  const a = await app(`owner-gone-${++n}`, b, { "schema.ts": SCHEMA, "signed.ts": SIGNED, ...files });
  const out = await answered(a, calls);
  // (An id is another one there.)
  const text = (rows: unknown) => JSON.stringify(rows).replace(/"docs[|_]\w+"/g, '"id"');
  for (const x of Object.values(out)) if (x.wrote && text(x.wrote.want) === text(x.wrote.have)) delete x.wrote;
  return { a, out, isAsync: (fn: string) => new RegExp(`${fn} = \\w+\\(\\{[^\\n]*handler: async`).test(a.text) };
};

describe("a caught failure of a load whose cache is gone by then", () => {
  it("in a whole app: converts, and answers and writes the same", async () => {
    const { a, out, isAsync } = await run(HEAD + BUILDER + FACTORY + FUNCTIONS);
    expect(holes(out)).toEqual({});
    expect(["bottle", "shown"].map(isAsync)).toEqual([false, false]);
    expect([out.bottle, out.shown].map((x) => x!.converted)).toEqual([out.bottle, out.shown].map((x) => x!.original));
    // (Not for the cache: the `Proxy` is one of the ctx's `db`, and a `stream` is not converted.)
    expect(a.r.findings.filter((f) => f.severity === "manual" && f.code.startsWith("async")).map((f) => / (poor|stock) stays async/.exec(f.message)?.[1])).toEqual(["poor", "stock"]);
  }, 60_000);
  it.each(Object.entries(FORMS).map(([name, code]) => ({ name, code })))("$name", async ({ code }) => {
    const { out, isAsync } = await run(HEAD + BUILDER + FACTORY + code, {}, [{ fn: "f", kind: code.includes("const f = query(") ? "query" : "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("f")).toBe(false);
    expect(out.f!.converted).toEqual(out.f!.original);
  }, 60_000);
  it.each(Object.entries(HELD).map(([name, code]) => ({ name, code })))("not where $name", async ({ code }) => {
    const { a, out, isAsync } = await run(HEAD + FACTORY + code, {}, [{ fn: "o", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("o")).toBe(true);
    expect(a.r.findings.filter((f) => f.message.startsWith("tasted stays async")).map((f) => f.message)).toEqual([expect.stringContaining("keeps the failed load")]);
    // (One that is not converted answers nobody in Ember: it is refused.)
    expect(out.o!.converted).toEqual([{ error: "refused" }, { error: "refused" }]);
  }, 60_000);
  // (Another run of it writes, while the loads of this one are still on, and have not failed.)
  it.each([
    ["in the callback of a list", "await Promise.all(ids.map(async (id) => { const says = await rounds(ctx, ids); await ctx.db.patch(id, { depth: 9 }); return says; }))"],
    ["in the callback of a list, of a cache that is gone in the `try`", "await Promise.all(ids.map(async (id) => { let says: unknown[] = []; try { const memo = newMemo(); for (const x of ids) says.push(await bothRipe(ctx, { min: 1 }, memo, x)); } catch { says = [\"none\"]; } await ctx.db.patch(id, { depth: 9 }); return says; }))"],
    ["in one given to a function that runs it for each", "await eachOf(ids, async (id) => { const says = await rounds(ctx, ids); await ctx.db.patch(id, { depth: 9 }); return says; })"],
    ["in one given to a function that runs it twice at once", "await twiceOf(async () => { const says = await rounds(ctx, ids); await ctx.db.patch(ids[0]!, { depth: 9 }); return says; })"],
    ["in one that is given on to such a function", "await onOf(async () => { const says = await rounds(ctx, ids); await ctx.db.patch(ids[0]!, { depth: 9 }); return says; })"],
    ["in what a function is given to run, in a list", "await Promise.all(ids.map(async (id) => await away(ctx, id, async () => await rounds(ctx, ids))))"],
  ])("not where another run may be on: %s", async (_, says) => {
    const { out, isAsync } = await run(`${HEAD}${FACTORY}${ASIDE}async function rounds(ctx: Any, ids: Id<"docs">[]) { const round = roundOf(ctx, { min: 1 }); const says: unknown[] = []; for (const id of ids) says.push(await round.visit(id)); return says; }
async function twiceOf<T>(work: () => Promise<T>) { return await Promise.all([work(), work()]); }
async function onOf<T>(work: () => Promise<T>) { return await twiceOf(work); }
export const o = mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${FILL} const ids = all.slice(0, 3); return ${says}; } });
`, {}, [{ fn: "o", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("o")).toBe(true);
  }, 60_000);
  // (What may be anything may be that one. Its database is not one that `bottle` has.)
  it.each(Object.entries(PROXIES).map(([name, code]) => ({ name, code })))("not beside a `Proxy` or the like of which more is to be known: $name", async ({ code }) => {
    const a = await app(`owner-gone-${++n}`, HEAD + BUILDER + FACTORY + FUNCTIONS, { "schema.ts": SCHEMA, "signed.ts": SIGNED.replace(/return new Proxy[^]*?\n {2}\}\);/, () => code) });
    expect(a.text).toMatch(/bottle = \w+\(\{[^\n]*handler: async/);
    expect(a.r.findings.filter((f) => f.message.startsWith("tasted stays async")).map((f) => f.message)).toEqual([expect.stringContaining("HOUSE.least")]);
  }, 60_000);
});
