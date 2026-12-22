// Promises kept before they are awaited (#238 item 6): in a cache, in a variable, and handed to a helper.
import { v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

/** One read per user, a missing one too; `count` says how many reads there were. */
function userLoader(ctx: QueryCtx, count: { reads: number }): (id: Id<"users">) => Promise<Doc<"users"> | null> {
  const cache = new Map<Id<"users">, Promise<Doc<"users"> | null>>();
  return (id) => {
    let p = cache.get(id);
    if (!p) {
      count.reads++;
      p = ctx.db.get(id);
      cache.set(id, p);
    }
    return p;
  };
}

/** The first team, read once per call of a function: the cache is keyed by its `ctx`. */
const teams = new WeakMap<QueryCtx, Promise<Doc<"teams"> | null>>();
async function firstTeam(ctx: QueryCtx) {
  if (!teams.has(ctx)) teams.set(ctx, ctx.db.query("teams").first());
  return await teams.get(ctx)!;
}

async function remember<V>(cache: Map<string, Promise<V>>, key: string, make: () => Promise<V>): Promise<V> {
  const hit = cache.get(key);
  if (hit) return await hit;
  const made = make();
  cache.set(key, made);
  return await made;
}

async function each<T, R>(list: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const item of list) out.push(await fn(item));
  return out;
}

export const authorNames = query({
  args: { ids: v.array(v.id("users")) },
  handler: async (ctx, { ids }) => {
    const count = { reads: 0 };
    const load = userLoader(ctx, count);
    const names = await Promise.all(ids.map(async (id) => (await load(id))?.name ?? null));
    const again = await each(ids, load);
    const team = await firstTeam(ctx);
    return { names, again: again.map((u) => u?.name ?? null), reads: count.reads, sameTeam: team?._id === (await firstTeam(ctx))?._id };
  },
});

export const lengths = query({
  args: { ids: v.array(v.id("notes")), first: v.optional(v.id("notes")) },
  handler: async (ctx, { ids, first }) => {
    const cache = new Map<string, Promise<number>>();
    let made = 0;
    const lengthOf = async (id: Id<"notes">) => {
      made++;
      return (await ctx.db.get(id))?.body.length ?? 0;
    };
    const all = await Promise.all(ids.map((id) => remember(cache, id, () => lengthOf(id))));
    // Started only when asked for, and asked whether it was.
    const head = first ? ctx.db.get(first) : null;
    return { all, made, kept: (await Promise.all([...cache.values()])).length, head: head ? ((await head)?.body ?? "missing") : "not asked" };
  },
});

/** The cache answers what it read first, also after the row is written. */
export const renameTwice = mutation({
  args: { id: v.id("notes") },
  handler: async (ctx, { id }) => {
    const cache = new Map<Id<"notes">, Promise<Doc<"notes"> | null>>();
    const load = (key: Id<"notes">) => {
      const p = cache.get(key) ?? ctx.db.get(key);
      cache.set(key, p);
      return p;
    };
    let stats: Promise<Doc<"notes">[]> | null = null;
    const allNotes = () => (stats ??= ctx.db.query("notes").collect());
    const before = await load(id);
    const count = (await allNotes()).length;
    await ctx.db.patch(id, { body: `${before?.body}!` });
    return { before: before?.body, after: (await load(id))?.body, stored: (await ctx.db.get(id))?.body, same: (await allNotes()).length === count };
  },
});
