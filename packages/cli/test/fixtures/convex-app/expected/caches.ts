// Promises kept before they are awaited (#238 item 6): in a cache, in a variable, and handed to a helper.
import { type Kept, keep, syncValues, syncValue, v } from "@freecorps/ember-server";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

/** One read per user, a missing one too; `reads` has the id of each. */
function userLoader(ctx: QueryCtx, reads: string[]): (id: Id<"users">) => Doc<"users"> | null {
  const cache = new Map<Id<"users">, Doc<"users"> | null>();
  return (id) => {
    let p = cache.get(id);
    if (!cache.has(id)) {
      reads.push(id);
      p = ctx.db.get(id);
      cache.set(id, p as Doc<"users"> | null);
    }
    return p as Doc<"users"> | null;
  };
}

/** The first team, read once per call of a function: the cache is keyed by its `ctx`. */
const teams = new WeakMap<QueryCtx, Doc<"teams"> | null>();
function firstTeam(ctx: QueryCtx) {
  if (!teams.has(ctx)) teams.set(ctx, ctx.db.query("teams").first());
  return syncValue(teams.get(ctx) as Doc<"teams"> | null);
}

function remember<V>(cache: Map<string, V>, key: string, make: () => V): V {
  const hit = cache.get(key);
  if (cache.has(key)) return syncValue(hit as V);
  const made = make();
  cache.set(key, made);
  return syncValue(made);
}

function each<T, R>(list: readonly T[], fn: (item: T) => R): R[] {
  const out: R[] = [];
  for (const item of list) out.push(syncValue(fn(item)));
  return out;
}

export const authorNames = query({
  args: { ids: v.array(v.id("users")) },
  handler: (ctx, { ids }) => {
    const reads: string[] = [];
    const load = userLoader(ctx, reads);
    const names = syncValues(ids.map((id) => syncValue(syncValue(load(id))?.name ?? null)));
    const again = each(ids, load);
    const team = firstTeam(ctx);
    return { names, again: again.map((u) => u?.name ?? null), reads: reads.length, sameTeam: team?._id === firstTeam(ctx)?._id };
  },
});

export const lengths = query({
  args: { ids: v.array(v.id("notes")), first: v.optional(v.id("notes")) },
  handler: (ctx, { ids, first }) => {
    const cache = new Map<string, number>();
    const lengthOf = (id: Id<"notes">) => syncValue(ctx.db.get(id)?.body.length ?? 0);
    const all: number[] = [];
    for (const id of ids) all.push(remember(cache, id, () => lengthOf(id)));
    const rows = new Map<Id<"notes">, Doc<"notes"> | null>();
    for (const id of ids) if (!rows.has(id)) rows.set(id, ctx.db.get(id));
    const kept = (syncValues([...rows.values()])).length;
    return { all, kept, head: first ? (ctx.db.get(first)?.body ?? "missing") : "not asked" };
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
    const before = syncValue(load(id));
    const count = syncValue(allNotes()).length;
    ctx.db.patch(id, { body: `${before?.body}!` });
    return { before: before?.body, after: syncValue(load(id))?.body, stored: ctx.db.get(id)?.body, same: syncValue(allNotes()).length === count };
  },
});

/** What one call has loaded: a load that failed is remembered too. */
type Loaded = { teams: Map<string, Kept<number>>; labels: Map<string, Kept<string>> };
function once<T>(cache: Map<string, Kept<T>>, key: string, make: () => T): T {
  const hit = cache.get(key);
  if (hit) return hit.read();
  const made = keep(() => make());
  cache.set(key, made);
  return made.read();
}
function teamsCalled(ctx: QueryCtx, name: string): number {
  const all = ctx.db.query("teams").collect();
  let count = 0;
  for (const team of all) if (team.name === name) count++;
  if (count === 0) throw new Error(`no team ${name}`);
  return syncValue(count);
}
const labelOf = (ctx: QueryCtx, loaded: Loaded, name: string): string =>
  once(loaded.labels, name, () => {
    const count = once(loaded.teams, name, () => teamsCalled(ctx, name));
    return `${name}: ${count}`;
  });

/** A team that is not there is made, and still answers as it did in this call. */
export const ensureTeams = mutation({
  args: { names: v.array(v.string()) },
  handler: (ctx, { names }) => {
    const loaded: Loaded = { teams: new Map(), labels: new Map() };
    const out: string[] = [];
    for (const name of names) {
      try {
        out.push(labelOf(ctx, loaded, name));
      } catch (e) {
        out.push((e as Error).message);
        ctx.db.insert("teams", { name, limits: {} });
      }
    }
    return out;
  },
});
