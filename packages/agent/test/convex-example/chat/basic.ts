// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/chat/basic.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports, no async/await in a query or a mutation, and
// without `generateResponseEquivalent` (`asTextAction` is not in this entry).
// See the docs at https://docs.convex.dev/agents/messages
import { components, internal } from "../_generated/api.ts";
import { action, internalAction, mutation, query } from "../_generated/server.ts";
import { listMessages, saveMessage } from "../../../src/convex.ts";
import { v } from "@freecorps/ember-server";
import { agent } from "../agents/simple.ts";
import { authorizeInQuery, authorizeThreadAccess } from "../threads.ts";
import { paginationOptsValidator } from "@freecorps/ember-server";

/**
 * OPTION 1 (BASIC):
 * Generating via a single action call
 */

export const generateTextInAnAction = action({
  args: { prompt: v.string(), threadId: v.string() },
  handler: async (ctx, { prompt, threadId }) => {
    await authorizeThreadAccess(ctx, threadId);
    const result = await agent.generateText(ctx, { threadId }, { prompt });
    return result.text;
  },
});

/**
 * OPTION 2 (RECOMMENDED):
 * Generating via a mutation & async action
 * This enables optimistic updates on the client.
 */

// Save a user message, and kick off an async response.
export const sendMessage = mutation({
  args: { prompt: v.string(), threadId: v.string() },
  handler: (ctx, { prompt, threadId }) => {
    authorizeInQuery(ctx, threadId);
    const { messageId } = saveMessage(ctx, components.agent, {
      threadId,
      prompt,
    });
    ctx.scheduler.runAfter(0, internal.chat.basic.generateResponse, {
      threadId,
      promptMessageId: messageId,
    });
  },
});

// Generate a response to a user message.
// Any clients listing the messages will automatically get the new message.
export const generateResponse = internalAction({
  args: { promptMessageId: v.string(), threadId: v.string() },
  handler: async (ctx, { promptMessageId, threadId }) => {
    await agent.generateText(ctx, { threadId }, { promptMessageId });
  },
});

/**
 * Query & subscribe to messages & threads
 */

export const listThreadMessages = query({
  args: {
    threadId: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  handler: (ctx, args) => {
    const { threadId, paginationOpts } = args;
    authorizeInQuery(ctx, threadId);
    const messages = listMessages(ctx, components.agent, {
      threadId,
      paginationOpts,
    });
    // You could add more fields here, join with other tables, etc.
    return messages;
  },
});
