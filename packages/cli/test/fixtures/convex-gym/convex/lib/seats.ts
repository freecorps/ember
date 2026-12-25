import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export const isFull = (seats: number, taken: number): boolean => taken >= seats;

export async function seatsLeft(ctx: QueryCtx, c: Doc<"classes">): Promise<number> {
  const taken = await ctx.db
    .query("bookings")
    .withIndex("by_class", (q) => q.eq("classId", c._id))
    .collect();
  return isFull(c.seats, taken.length) ? 0 : c.seats - taken.length;
}
