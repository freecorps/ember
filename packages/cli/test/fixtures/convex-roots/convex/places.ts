import { v } from "convex/values";
import { query } from "./_generated/server";
import { placeCard, placeWithGeo } from "./lib/places";

export const card = query({
  args: { id: v.id("places") },
  handler: async (ctx, { id }) => {
    return await placeCard(ctx, id);
  },
});

export const cards = query({
  args: { ids: v.array(v.id("places")) },
  handler: async (ctx, { ids }) => {
    return await Promise.all(ids.map((id) => placeWithGeo(ctx, id)));
  },
});

export const pair = query({
  args: { a: v.id("places"), b: v.id("places") },
  handler: async (ctx, { a, b }) => {
    const [x, y] = await Promise.all([placeCard(ctx, a), ctx.db.get(b)]);
    return { x, y };
  },
});

export const all = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("places").collect();
  },
});
