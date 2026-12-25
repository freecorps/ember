import { Migrations } from "@convex-dev/migrations";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";

export const migrations = new Migrations<DataModel>(components.migrations);

export const addCodes = migrations.define({
  table: "bookings",
  migrateOne: async (ctx, booking) => {
    if (booking.code === undefined) await ctx.db.patch(booking._id, { code: `B-${booking.userId}` });
  },
});
export const run = migrations.runner(internal.migrations.addCodes);
