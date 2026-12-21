import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { geocode } from "./lib/geo";
import { mailer } from "./lib/mailer";
import { placeCard } from "./lib/places";

export const throttle = mutation({
  args: { ids: v.array(v.id("places")) },
  handler: async (ctx, { ids }) => {
    await Promise.all(
      ids.map(async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await ctx.db.patch(id, { touched: true });
      }),
    );
  },
});

export const both = mutation({
  args: { id: v.id("places") },
  handler: async (ctx, { id }) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return await placeCard(ctx, id);
  },
});

export const notify = mutation({
  args: { ids: v.array(v.id("places")), address: v.string() },
  handler: async (ctx, { ids, address }) => {
    // Drops on geocode before its callback is scanned: the report reads `mailer.send`'s declared type.
    await geocode(address);
    await Promise.all(
      ids.map(async (id) => {
        await mailer.send(id);
        await ctx.db.patch(id, { touched: true });
      }),
    );
  },
});
