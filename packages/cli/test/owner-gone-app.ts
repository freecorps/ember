// The app of the tests about a cache that is gone when the failure of one of its loads is caught (migrate-owner-gone*.test.ts, #238):
// barrels, each before the next, a factory that keeps what it has tasted of them, and a builder whose mutations fire triggers.
import { answered, app } from "./migrate-app.ts";

export const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ docs: defineTable({ body: v.string(), depth: v.optional(v.number()), next: v.optional(v.id("docs")) }), audit: defineTable({ by: v.string() }) });
`;
/** A database whose `insert` says who wrote: the rest is what the one that it is over has. */
export const SIGNED = `import type { MutationCtx } from "./_generated/server";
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
export const HEAD = `import { stream } from "convex-helpers/server/stream";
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
export const BUILDER = `const triggers = new Triggers<DataModel, MutationCtx>();
async function noted<T extends TableNames>(ctx: MutationCtx, change: Change<any, DataModel, T>) {
  const row = change.newDoc ?? change.oldDoc;
  await ctx.db.insert("audit", { by: change.operation + " " + String((row as { body?: string } | null)?.body) });
}
triggers.register("docs", async (ctx, change) => { await noted(ctx, change); });
const noting = customMutation(mutation, { args: {}, input: async (ctx) => { const own = triggers.wrapDB(ctx); return { ctx: own, args: {}, onSuccess: async () => { for (const d of await ctx.db.query("docs").collect()) await own.db.patch(d._id, { depth: 9 }); } }; } });
`;
export const FACTORY = `type Cellar = { min: number };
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
export const FILL = `const third = await ctx.db.insert("docs", { body: "c", depth: 3 }); const second = await ctx.db.insert("docs", { body: "b", depth: 2, next: third }); const first = await ctx.db.insert("docs", { body: "a", depth: 1, next: second }); const all = [first, second, third, args.id];`;
/** The handler of a mutation that says it of all that are there, and then changes each. */
export const all = (says: string) => `handler: async (ctx, args) => { ${FILL} const says: unknown[] = []; for (const id of all) { says.push(${says}); await ctx.db.patch(id, { depth: 7 }); } return says; }`;
/** What a mutation answers that asks, writes what the failed load reads, and asks again. */
export const twice = (first: string, second: string, own = "") => `mutation({ args: { id: v.id("docs") }, handler: async (ctx, args) => { ${own} const says: unknown[] = [${first}]; await ctx.db.patch(args.id, { next: args.id, depth: 9 }); says.push(${second}); return says; } });
`;
let n = 0;
export const run = async (b: string, files: Record<string, string>, calls: ReadonlyArray<{ fn: string; kind: "query" | "mutation" | "action" }>) => {
  const a = await app(`owner-gone-${++n}`, b, { "schema.ts": SCHEMA, "signed.ts": SIGNED, ...files });
  const out = await answered(a, calls);
  // (An id is another one there.)
  const text = (rows: unknown) => JSON.stringify(rows).replace(/"docs[|_]\w+"/g, '"id"');
  for (const x of Object.values(out)) if (x.wrote && text(x.wrote.want) === text(x.wrote.have)) delete x.wrote;
  return { a, out, isAsync: (fn: string) => new RegExp(`${fn} = \\w+\\(\\{[^\\n]*handler: async`).test(a.text) };
};
