import { getAuthUser as emberGetAuthUser, safeGetAuthUser } from "./authCompat";
import { query } from "./_generated/server";

export const getAuthUser = query({ args: {}, handler: (ctx) => emberGetAuthUser(ctx) });

export const getCurrentUser = query({
  args: {},
  handler: (ctx) => (safeGetAuthUser(ctx)) ?? null,
});
