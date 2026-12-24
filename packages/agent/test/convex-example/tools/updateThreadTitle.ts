// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/tools/updateThreadTitle.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports.
// See the docs at https://docs.convex.dev/agents/tools
import { createTool } from "../../../src/convex.ts";
import { components } from "../_generated/api.ts";
import { z } from "zod/v3";

export const updateThreadTitle = createTool({
  inputSchema: z.object({
    title: z.string().describe("The new title for the thread"),
  }),
  description:
    "Update the title of the current thread. It will respond with 'updated' if it succeeded",
  execute: async (ctx, input) => {
    if (!ctx.threadId) {
      console.warn("updateThreadTitle called without a threadId");
      return "missing or invalid threadId";
    }
    await ctx.runMutation(components.agent.threads.updateThread, {
      threadId: ctx.threadId,
      patch: { title: input.title },
    });
    return "updated";
  },
});
