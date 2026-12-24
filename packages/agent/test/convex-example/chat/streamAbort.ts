// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/chat/streamAbort.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports, no async/await in a query or a mutation.
// See the docs at https://docs.convex.dev/agents/messages
import { v } from "@freecorps/ember-server";
import { components } from "../_generated/api.ts";
import {
  query,
  action,
  mutation,
  internalMutation,
} from "../_generated/server.ts";
import { abortStream, createThread, listStreams } from "../../../src/convex.ts";
import { agent } from "../agents/simple.ts";
import { smoothStream } from "ai";
import { authorizeInQuery } from "../threads.ts";

/**
 * Abort a stream by its order
 */
export const abortStreamByOrder = mutation({
  args: { threadId: v.string(), order: v.number() },
  handler: (ctx, { threadId, order }) => {
    authorizeInQuery(ctx, threadId);
    if (
      abortStream(ctx, components.agent, {
        threadId,
        order,
        reason: "Aborting explicitly",
      })
    ) {
      console.log("Aborted stream", threadId, order);
    } else {
      console.log("No stream found", threadId, order);
    }
  },
});

// Test it out by streaming a message and then aborting it
export const streamThenAbortAsync = action({
  args: {},
  handler: async (ctx) => {
    const threadId = await createThread(ctx, components.agent, {
      title: "Thread with aborted message",
    });
    const result = await agent.streamText(
      ctx,
      { threadId },
      {
        prompt: "Write an essay on the importance of effusive dialogue",
        experimental_transform: smoothStream({ chunking: "line" }),
        onError: (error) => {
          console.error(error);
        },
      },
      { saveStreamDeltas: { chunking: "line", returnImmediately: true } },
    );
    let canceled = false;
    try {
      for await (const chunk of result.textStream) {
        console.log(chunk);
        if (!canceled) {
          await abortStream(ctx, components.agent, {
            threadId,
            order: result.order!,
            reason: "Aborting explicitly",
          });
          canceled = true;
        }
      }
    } catch (error) {
      console.warn("Catching what should be an AbortError", error);
    }
  },
});

/**
 * Abort a stream by its streamId
 */

export const list = query({
  args: { threadId: v.string() },
  handler: (ctx, { threadId }) => {
    return listStreams(ctx, components.agent, { threadId });
  },
});

export const abortStreamByStreamId = internalMutation({
  args: { threadId: v.string() },
  handler: (ctx, { threadId }) => {
    const streams = listStreams(ctx, components.agent, { threadId });
    for (const stream of streams) {
      console.log("Aborting stream", stream);
      abortStream(ctx, components.agent, {
        reason: "Aborting via async call",
        streamId: stream.streamId,
      });
    }
    if (!streams.length) {
      console.log("No streams found");
    }
  },
});

/**
 * Abort a stream with the abortSignal parameter
 */

export const streamThenUseAbortSignal = action({
  args: {},
  handler: async (ctx) => {
    const threadId = await createThread(ctx, components.agent, {
      title: "Thread using abortSignal",
    });
    const abortController = new AbortController();
    const result = await agent.streamText(
      ctx,
      { threadId },
      {
        prompt: "Write an essay on the importance of effusive dialogue",
        abortSignal: abortController.signal,
        experimental_transform: smoothStream({ chunking: "line" }),
      },
      { saveStreamDeltas: { chunking: "line" } },
    );
    setTimeout(() => {
      abortController.abort();
    }, 1000);
    try {
      for await (const chunk of result.textStream) {
        console.log(chunk);
      }
    } catch (error) {
      console.warn("Catching what should be an AbortError", error);
    }
    await result.consumeStream();
  },
});
