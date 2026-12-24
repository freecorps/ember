// `/convex` in the workerd test app: its component under another name, next to the main entry's, and an agent that streams
// from the AI SDK over a scripted model, as `chat/streaming` of Convex's example does.
import { actionGeneric, componentsOf, defineApp, internalActionGeneric, mutationGeneric, paginationOptsValidator, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { jsonSchema } from "ai";
import { abortStream, Agent, agent, createThread, createTool, listUIMessages, mockModel, saveMessage, syncStreams, vStreamArgs, type AgentComponent } from "../../src/convex.ts";
import { app as base } from "../app.ts";

export const app = base.use(agent, { name: "convexAgent" });
const component: AgentComponent = componentsOf(defineApp().use(agent, { name: "convexAgent" })).convexAgent;

const lookup = createTool({
  description: "Looks an order up",
  inputSchema: jsonSchema<{ id: string }>({ type: "object", properties: { id: { type: "string" } }, required: ["id"] }),
  // The ctx is the action's own: it reads this shard.
  execute: async (ctx, { id }) => `${id}: ${(await ctx.runQuery(component.threads.getThread, { threadId: ctx.threadId! }))!.title}`,
});
const bot = new Agent(component, {
  name: "bot",
  languageModel: mockModel({ contentSteps: [[{ type: "tool-call", toolCallId: "c1", toolName: "lookup", input: '{"id":"A-1"}' }], [{ type: "text", text: "It is on its way." }]], chunkDelayInMs: 2 }),
  tools: { lookup },
  maxSteps: 3,
});

export const STORY = "The keeper of the lighthouse had never seen the sea; she had only heard of it, from the ships. ".repeat(6).trim();
const teller = new Agent(component, { name: "teller", languageModel: mockModel({ contentSteps: [[{ type: "tool-call", toolCallId: "c1", toolName: "lookup", input: '{"id":"A-1"}' }], [{ type: "text", text: STORY }]], chunkDelayInMs: 5 }), tools: { lookup }, maxSteps: 3 });

export const convex = {
  tell: mutationGeneric({
    args: {},
    handler: (ctx) => {
      const threadId = createThread(ctx, component, { title: "shipped" });
      const { messageId } = saveMessage(ctx, component, { threadId, prompt: "a story" });
      ctx.scheduler.runAfter(0, unsafeRef<"action">("convex:telling"), { threadId, promptMessageId: messageId });
      return threadId;
    },
  }),
  telling: internalActionGeneric({
    args: { threadId: v.string(), promptMessageId: v.string() },
    handler: async (ctx, { threadId, promptMessageId }) => void (await teller.streamText(ctx, { threadId }, { promptMessageId }, { saveStreamDeltas: { throttleMs: 30 } })),
  }),
  stop: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx, { threadId }) => abortStream(ctx, component, { threadId, order: 0, reason: "stopped" }) }),
  send: mutationGeneric({
    args: { prompt: v.string() },
    handler: (ctx, { prompt }) => {
      const threadId = createThread(ctx, component, { userId: "ana", title: "shipped" });
      const { messageId } = saveMessage(ctx, component, { threadId, prompt });
      ctx.scheduler.runAfter(0, unsafeRef<"action">("convex:generate"), { threadId, promptMessageId: messageId });
      return { threadId, promptMessageId: messageId };
    },
  }),
  generate: internalActionGeneric({
    args: { threadId: v.string(), promptMessageId: v.string() },
    handler: async (ctx, { threadId, promptMessageId }) => {
      const result = await bot.streamText(ctx, { threadId }, { promptMessageId });
      await result.consumeStream();
    },
  }),
  /** The same call again: its reply is there. */
  again: actionGeneric({
    args: { threadId: v.string(), promptMessageId: v.string() },
    handler: async (ctx, { threadId, promptMessageId }) => (await bot.generateText(ctx, { threadId }, { promptMessageId })).text,
  }),
  list: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx, args) => ({ ...listUIMessages(ctx, component, args), streams: syncStreams(ctx, component, args) }) }),
};
