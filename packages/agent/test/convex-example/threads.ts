// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/threads.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ./LICENSE). Changed: the imports, no async/await
// in a query or a mutation (`getThreadDetails` calls `authorizeInQuery`, `authorizeThreadAccess` without its awaits: a
// query cannot wait for the one that also takes an action).
import { components } from "./_generated/api.ts";
import { agent } from "./agents/simple.ts";

import { v } from "@freecorps/ember-server";
import {
  action,
  type ActionCtx,
  mutation,
  type MutationCtx,
  query,
  type QueryCtx,
} from "./_generated/server.ts";
import { paginationOptsValidator } from "@freecorps/ember-server";
import {
  createThread,
  getThreadMetadata,
  saveMessage,
  vMessage,
} from "../../src/convex.ts";
import { getAuthUserId } from "./utils.ts";
import { z } from "zod/v3";
import { Output } from "ai";

export const listThreads = query({
  args: {
    paginationOpts: paginationOptsValidator,
  },
  handler: (ctx, args) => {
    const userId = getAuthUserId(ctx);
    const threads = ctx.runQuery(
      components.agent.threads.listThreadsByUserId,
      { userId, paginationOpts: args.paginationOpts },
    );
    return threads;
  },
});

export const createNewThread = mutation({
  args: { title: v.optional(v.string()), initialMessage: v.optional(vMessage) },
  handler: (ctx, { title, initialMessage }) => {
    const userId = getAuthUserId(ctx);
    const threadId = createThread(ctx, components.agent, {
      userId,
      title,
    });
    if (initialMessage) {
      saveMessage(ctx, components.agent, {
        threadId,
        message: initialMessage,
      });
    }
    return threadId;
  },
});

export const getThreadDetails = query({
  args: { threadId: v.string() },
  handler: (ctx, { threadId }) => {
    authorizeInQuery(ctx, threadId);
    const { title, summary } = getThreadMetadata(ctx, components.agent, {
      threadId,
    });
    return { title, summary };
  },
});

export const updateThreadTitle = action({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    await authorizeThreadAccess(ctx, threadId);
    const { thread } = await agent.continueThread(ctx, { threadId });
    const {
      output: { title, summary },
    } = await thread.generateText(
      {
        output: Output.object({
          description:
            "Generate a title and summary for the thread. The title should be a single sentence that captures the main topic of the thread. The summary should be a short description of the thread that could be used to describe it to someone who hasn't read it.",
          schema: z.object({
            title: z.string().describe("The new title for the thread"),
            summary: z.string().describe("The new summary for the thread"),
          }),
        }),
        prompt: "Generate a title and summary for this thread.",
      },
      { storageOptions: { saveMessages: "none" } },
    );
    await thread.updateMetadata({ title, summary });
  },
});

export async function authorizeThreadAccess(
  ctx: QueryCtx | MutationCtx | ActionCtx,
  threadId: string,
  requireUser?: boolean,
) {
  const userId = await getAuthUserId(ctx);
  if (requireUser && !userId) {
    throw new Error("Unauthorized: user is required");
  }
  const { userId: threadUserId } = await getThreadMetadata(
    ctx,
    components.agent,
    { threadId },
  );
  if (requireUser && threadUserId !== userId) {
    throw new Error("Unauthorized: user does not match thread user");
  }
}

export function authorizeInQuery(
  ctx: QueryCtx | MutationCtx,
  threadId: string,
  requireUser?: boolean,
) {
  const userId = getAuthUserId(ctx);
  if (requireUser && !userId) {
    throw new Error("Unauthorized: user is required");
  }
  const { userId: threadUserId } = getThreadMetadata(
    ctx,
    components.agent,
    { threadId },
  );
  if (requireUser && threadUserId !== userId) {
    throw new Error("Unauthorized: user does not match thread user");
  }
}
