import { query } from "./_generated/server";

export const getCurrentUser = query({
  args: {},
  handler: (ctx) => {
    const user = ctx.auth.getUserIdentity();
    return user && { _id: user.subject, name: user.claims!.name!, email: user.claims!.email! };
  },
});
