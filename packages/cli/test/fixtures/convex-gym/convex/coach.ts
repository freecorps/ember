import { createThread, listMessages, saveMessage } from "@convex-dev/agent";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { mutation, query } from "./_generated/server";

export const ask = mutation({
  args: { text: v.string() },
  handler: async (ctx, { text }) => {
    const threadId = await createThread(ctx, components.agent, { title: "Training" });
    await saveMessage(ctx, components.agent, { threadId, prompt: text });
    return threadId;
  },
});

export const messages = query({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    const { page } = await listMessages(ctx, components.agent, { threadId, paginationOpts: { numItems: 10, cursor: null } });
    return page.map((m) => m.text);
  },
});
