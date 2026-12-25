// Promises kept before they are awaited (#238 item 6): in a cache, in a variable, and handed to a helper.
import { v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

/** One read per user, a missing one too; `reads` has the id of each. */
function userLoader(ctx: QueryCtx, reads: string[]): (id: Id<"users">) => Promise<Doc<"users"> | null> {
  const cache = new Map<Id<"users">, Promise<Doc<"users"> | null>>();
  return (id) => {
    let p = cache.get(id);
    if (!p) {
      reads.push(id);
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
    const reads: string[] = [];
    const load = userLoader(ctx, reads);
    const names = await Promise.all(ids.map(async (id) => (await load(id))?.name ?? null));
    const again = await each(ids, load);
    const team = await firstTeam(ctx);
    return { names, again: again.map((u) => u?.name ?? null), reads: reads.length, sameTeam: team?._id === (await firstTeam(ctx))?._id };
  },
});

export const lengths = query({
  args: { ids: v.array(v.id("notes")), first: v.optional(v.id("notes")) },
  handler: async (ctx, { ids, first }) => {
    const cache = new Map<string, Promise<number>>();
    const lengthOf = async (id: Id<"notes">) => (await ctx.db.get(id))?.body.length ?? 0;
    const all: number[] = [];
    for (const id of ids) all.push(await remember(cache, id, () => lengthOf(id)));
    const rows = new Map<Id<"notes">, Promise<Doc<"notes"> | null>>();
    for (const id of ids) if (!rows.has(id)) rows.set(id, ctx.db.get(id));
    const kept = (await Promise.all([...rows.values()])).length;
    return { all, kept, head: first ? ((await ctx.db.get(first))?.body ?? "missing") : "not asked" };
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

/** What one call has loaded: a load that failed is remembered too. */
type Loaded = { teams: Map<string, Promise<number>>; labels: Map<string, Promise<string>> };
function once<T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  const made = make();
  cache.set(key, made);
  return made;
}
async function teamsCalled(ctx: QueryCtx, name: string): Promise<number> {
  const all = await ctx.db.query("teams").collect();
  let count = 0;
  for (const team of all) if (team.name === name) count++;
  if (count === 0) throw new Error(`no team ${name}`);
  return count;
}
const labelOf = (ctx: QueryCtx, loaded: Loaded, name: string): Promise<string> =>
  once(loaded.labels, name, async () => {
    const count = await once(loaded.teams, name, () => teamsCalled(ctx, name));
    return `${name}: ${count}`;
  });

/** A team that is not there is made, and still answers as it did in this call. */
export const ensureTeams = mutation({
  args: { names: v.array(v.string()) },
  handler: async (ctx, { names }) => {
    const loaded: Loaded = { teams: new Map(), labels: new Map() };
    const out: string[] = [];
    for (const name of names) {
      try {
        out.push(await labelOf(ctx, loaded, name));
      } catch (e) {
        out.push((e as Error).message);
        await ctx.db.insert("teams", { name, limits: {} });
      }
    }
    return out;
  },
});
