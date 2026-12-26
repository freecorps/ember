// The locks of a canal (migrate-owner-gone-package.test.ts, #238): how deep the water is past each, kept by a cache that is given or
// made, the object of closures that has it, and who is first of those that may be passed.
const TYPES = 'import type { MutationCtx, QueryCtx } from "./_generated/server";\nimport type { Doc, Id } from "./_generated/dataModel";\nexport type Any = QueryCtx | MutationCtx;\nexport type Lock = Doc<"docs">;\n';
/** What is kept of the locks of a canal: how deep the water is past each, and which locks are near it. */
const CHARTS = `import type { Any, Lock } from "./types";
import type { Id } from "./_generated/dataModel";
type Depths = { past: Map<string, Promise<number>> };
export type Charts = Depths & { near: Map<string, Promise<Lock[]>> };
const newDepths = (): Depths => ({ past: new Map() });
export function newCharts(): Charts { return { ...newDepths(), near: new Map() }; }
async function sound(ctx: Any, id: Id<"docs">): Promise<number> {
  const lock = await ctx.db.get(id);
  const next = lock?.next && (await ctx.db.get(lock.next));
  if (!next || next.depth === 7) throw new Error("no lock to be let down to");
  return next.depth ?? 0;
}
function depthPast(ctx: Any, id: Id<"docs">, depths: Depths): Promise<number> {
  const known = depths.past.get(id);
  if (known) return known;
  const asked = sound(ctx, id);
  depths.past.set(id, asked);
  return asked;
}
async function nearTo(ctx: Any, id: Id<"docs">, charts: Charts) {
  const known = charts.near.get(id);
  if (known) return known;
  const asked = ctx.db.query("docs").take(9);
  charts.near.set(id, asked);
  return asked;
}
export type How = { charts?: Charts; day?: number };
export async function draftAt(ctx: Any, least: number, lock: Lock, how: How = {}): Promise<number> {
  const charts = how.charts ?? newCharts();
  const near = (await nearTo(ctx, lock._id, charts)).filter((x) => x._id === lock._id || x._id === lock.next);
  const depths = await Promise.all(near.map((x) => depthPast(ctx, x._id, charts)));
  return (how.day ?? Date.now()) > 0 ? Math.max(least, ...depths) : least;
}
export async function isDeep(ctx: Any, least: number, lock: Lock, how: How = {}) { return (await draftAt(ctx, least, lock, how)) > least; }
`;
const PILOT = `import type { Any, Lock } from "./types";
import { isDeep, newCharts } from "./charts";
export type Pilot = { pass: (lock: Lock) => Promise<boolean | null>; moor: (lock: Lock) => Promise<boolean> };
function lazily<T>(make: () => Promise<T>) { let made: Promise<T> | undefined; return () => (made ??= make()); }
async function leastOf(ctx: Any) { return ((await ctx.db.query("docs").first())?.depth ?? 1) - 1; }
export function pilotOf(ctx: Any, isKnown: boolean, day: number = Date.now()): Pilot {
  const least = lazily(() => leastOf(ctx));
  const charts = newCharts();
  const others = newCharts();
  return {
    pass: async (lock) => {
      if (!isKnown) return false;
      return await isDeep(ctx, await least(), lock, { charts, day }).catch(() => null);
    },
    moor: async (lock) => isKnown && (lock.depth ?? 0) > 1 && (await isDeep(ctx, await least(), lock, { charts: others, day }).catch(() => false)),
  };
}
`;
const LOG = `import type { Any, Lock } from "./types";
import { type Pilot, pilotOf } from "./pilot";
export async function leaderOf(ctx: Any, lock: Lock, most: number, may?: (lock: Lock) => Promise<boolean | null>): Promise<Lock | null> {
  for (const x of await ctx.db.query("docs").take(most)) if (x._id !== lock._id && (!may || (await may(x)))) return x;
  return null;
}
export type Given = { pilot?: Pilot; label?: string };
export async function lineOf(ctx: Any, lock: Lock, given: Given = {}) {
  const pilot = given.pilot ?? pilotOf(ctx, true);
  const may = pilot.pass;
  return { led: (await leaderOf(ctx, lock, 9, may))?.body, label: given.label };
}
`;
export const FILES = { "types.ts": TYPES, "charts.ts": CHARTS, "pilot.ts": PILOT, "log.ts": LOG };
