import type { ActionCtx, QueryCtx } from "./_generated/server.ts";

export function getAuthUserId(_ctx: QueryCtx | ActionCtx) {
  return "test user";
}
