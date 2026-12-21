import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { geocode } from "./geo";

/** Level 1: reads the database and awaits the shared root. */
export async function placeWithGeo(ctx: QueryCtx, id: Id<"places">) {
  const place = await ctx.db.get(id);
  if (!place) return null;
  return { ...place, geo: await geocode(place.address) };
}

/** Level 2: only awaits level 1. */
export async function placeCard(ctx: QueryCtx, id: Id<"places">) {
  const p = await placeWithGeo(ctx, id);
  return p && { title: p.name, geo: p.geo };
}
