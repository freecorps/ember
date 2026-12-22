import { internalAction, internalMutation } from "./_generated/server";

// A read model over every tenant (#249).
export const rollup = internalMutation({
  args: {},
  handler: async (ctx) => {
    const orgs = await ctx.db.query("orgs").collect();
    const users = await ctx.db.query("users").collect();
    await ctx.db.insert("usage", { orgs: orgs.length, users: users.length });
  },
});
export const ping = internalAction({
  args: {},
  handler: async () => {
    await fetch("https://status.example.com/heartbeat");
  },
});
