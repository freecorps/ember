import { customMutation } from "convex-helpers/server/customFunctions";
import type { MutationCtx } from "./_generated/server";
import { internalMutation as rawInternalMutation } from "./_generated/server";
import { withLog } from "./logged";

// The triggers wrapper of a real app: it changes the ctx and adds no argument.
const customization = { args: {}, input: withLog };
export const internalMutation = customMutation(rawInternalMutation, customization);

// This one hands its handlers an argument that no caller passes.
export const timedMutation = customMutation(rawInternalMutation, {
  args: {},
  input: async (ctx: MutationCtx) => ({ ctx, args: { cutoff: Date.now() - 1000 } }),
});
