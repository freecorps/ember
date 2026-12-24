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

/** Deletes an order once its user said so: how often it did is in the thread's summary, in the shard. */
const cancel = createTool({
  description: "Cancels an order",
  inputSchema: jsonSchema<{ id: string }>({ type: "object", properties: { id: { type: "string" } }, required: ["id"] }),
  needsApproval: true,
  execute: async (ctx, { id }) => {
    const { summary = "" } = (await ctx.runQuery(component.threads.getThread, { threadId: ctx.threadId! }))!;
    await ctx.runMutation(component.threads.updateThread, { threadId: ctx.threadId!, patch: { summary: `${summary}${id};` } });
    return `${id} cancelled`;
  },
});
const careful = new Agent(component, {
  name: "careful",
  languageModel: mockModel({
    doStream: (o) => mockModel({ content: o.prompt.at(-1)!.role === "tool" ? [{ type: "text", text: "All right." }] : [{ type: "tool-call", toolCallId: "c1", toolName: "cancel", input: '{"id":"A-1"}' }] }).doStream(o),
  }),
  tools: { cancel },
  maxSteps: 3,
});

export const convex = {
  ask: mutationGeneric({
    args: {},
    handler: (ctx) => {
      const threadId = createThread(ctx, component, { userId: "ana" });
      const { messageId } = saveMessage(ctx, component, { threadId, prompt: "cancel A-1" });
      ctx.scheduler.runAfter(0, unsafeRef<"action">("convex:careful"), { threadId, promptMessageId: messageId });
      return threadId;
    },
  }),
  answer: mutationGeneric({
    args: { threadId: v.string(), approvalId: v.string(), approved: v.boolean() },
    handler: (ctx, { approved, ...args }) => {
      const { messageId } = approved ? careful.approveToolCall(ctx, args) : careful.denyToolCall(ctx, { ...args, reason: "not that one" });
      ctx.scheduler.runAfter(0, unsafeRef<"action">("convex:careful"), { threadId: args.threadId, promptMessageId: messageId });
      return messageId;
    },
  }),
  careful: internalActionGeneric({
    args: { threadId: v.string(), promptMessageId: v.string() },
    handler: async (ctx, { threadId, promptMessageId }) => void (await careful.streamText(ctx, { threadId }, { promptMessageId }, { saveStreamDeltas: true })),
  }),
  /** The same call again, by a client that did not see its end. */
  carefulAgain: actionGeneric({
    args: { threadId: v.string(), promptMessageId: v.string() },
    handler: async (ctx, { threadId, promptMessageId }) => (await careful.streamText(ctx, { threadId }, { promptMessageId })).text,
  }),
  /** Three calls approved together, whose results do not fit in one message, and one of them in none: what the thread has of each. */
  large: actionGeneric({
    args: {},
    handler: async (ctx) => {
      const sizes = [1_200_000, 1_200_000, 2_300_000];
      const fetch = createTool({ inputSchema: jsonSchema<{ n: number }>({ type: "object", properties: { n: { type: "number" } }, required: ["n"] }), needsApproval: true, execute: async (_ctx, { n }) => "x".repeat(sizes[n]!) });
      const reader = new Agent(component, { name: "reader", languageModel: mockModel({ contentSteps: [sizes.map((_, n) => ({ type: "tool-call" as const, toolCallId: `f${n}`, toolName: "fetch", input: JSON.stringify({ n }) })), [{ type: "text", text: "Read." }]] }), tools: { fetch }, maxSteps: 3 });
      const threadId = await createThread(ctx, component, {});
      const asked = await reader.generateText(ctx, { threadId }, { prompt: "read them" });
      const decisions = asked.savedMessages!.flatMap((m) => m.message!.content as Array<{ type: string; approvalId?: string }>).flatMap((p) => (p.type === "tool-approval-request" ? [{ approvalId: p.approvalId!, approved: true }] : []));
      const { messageId } = await reader.respondToToolCallApprovals(ctx, { threadId, decisions });
      const { text } = await reader.generateText(ctx, { threadId }, { promptMessageId: messageId });
      const { page } = await reader.listMessages(ctx, { threadId, paginationOpts: { numItems: 20, cursor: null } });
      const results = page.reverse().flatMap((m) => (m.message!.role === "tool" ? (m.message!.content as Array<{ type: string; output?: { value: string } }>) : [])).flatMap((p) => (p.type === "tool-result" ? [p.output!.value] : []));
      return { text, results: results.map((x) => (x.length > 1000 ? x.length : x)).sort() };
    },
  }),
  cancelled: queryGeneric({ args: { threadId: v.string() }, handler: (ctx, { threadId }) => ctx.runQuery(component.threads.getThread, { threadId })!.summary ?? "" }),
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
