// Promises kept before they are awaited (#238 item 6): in a cache, in a variable, and handed to a helper.
import { v } from "@freecorps/ember-server";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

/** One read per user, a missing one too; `count` says how many reads there were. */
function userLoader(ctx: QueryCtx, count: { reads: number }): (id: Id<"users">) => Doc<"users"> | null {
  const cache = new Map<Id<"users">, Doc<"users"> | null>();
  return (id) => {
    let p = cache.get(id);
    if (p === undefined) {
      count.reads++;
      p = ctx.db.get(id);
      cache.set(id, p);
    }
    return p;
  };
}

/** The first team, read once per call of a function: the cache is keyed by its `ctx`. */
const teams = new WeakMap<QueryCtx, Doc<"teams"> | null>();
function firstTeam(ctx: QueryCtx) {
  if (!teams.has(ctx)) teams.set(ctx, ctx.db.query("teams").first());
  return teams.get(ctx) as Doc<"teams"> | null;
}

function remember<V>(cache: Map<string, V>, key: string, make: () => V): V {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const made = make();
  cache.set(key, made);
  return made;
}

function each<T, R>(list: readonly T[], fn: (item: T) => R): R[] {
  const out: R[] = [];
  for (const item of list) out.push(fn(item));
  return out;
}

export const authorNames = query({
  args: { ids: v.array(v.id("users")) },
  handler: (ctx, { ids }) => {
    const count = { reads: 0 };
    const load = userLoader(ctx, count);
    const names = ids.map((id) => load(id)?.name ?? null);
    const again = each(ids, load);
    const team = firstTeam(ctx);
    return { names, again: again.map((u) => u?.name ?? null), reads: count.reads, sameTeam: team?._id === firstTeam(ctx)?._id };
  },
});

export const lengths = query({
  args: { ids: v.array(v.id("notes")), first: v.optional(v.id("notes")) },
  handler: (ctx, { ids, first }) => {
    const cache = new Map<string, number>();
    let made = 0;
    const lengthOf = (id: Id<"notes">) => {
      made++;
      return ctx.db.get(id)?.body.length ?? 0;
    };
    const all = ids.map((id) => remember(cache, id, () => lengthOf(id)));
    // Started only when asked for, and asked whether it was.
    const head = first ? ctx.db.get(first) : undefined;
    return { all, made, kept: ([...cache.values()]).length, head: head !== undefined ? (head?.body ?? "missing") : "not asked" };
  },
});

/** The cache answers what it read first, also after the row is written. */
export const renameTwice = mutation({
  args: { id: v.id("notes") },
  handler: (ctx, { id }) => {
    const cache = new Map<Id<"notes">, Doc<"notes"> | null>();
    const load = (key: Id<"notes">) => {
      const p = cache.has(key) ? (cache.get(key) as Doc<"notes"> | null) : ctx.db.get(key);
      cache.set(key, p);
      return p;
    };
    let stats: Doc<"notes">[] | null = null;
    const allNotes = () => (stats ??= ctx.db.query("notes").collect());
    const before = load(id);
    const count = allNotes().length;
    ctx.db.patch(id, { body: `${before?.body}!` });
    return { before: before?.body, after: load(id)?.body, stored: ctx.db.get(id)?.body, same: allNotes().length === count };
  },
});
