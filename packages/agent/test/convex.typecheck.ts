// Types of `/convex` (compiled by `tsc -b`, never run): what a Convex app writes has the types it expects.
import { componentsOf, defineApp, type ActionCtx, type MutationCtx, type PaginationResult, type QueryCtx } from "@freecorps/ember-server";
import { generateText, jsonSchema, Output, tool, type GenerateTextResult, type ModelMessage, type UIMessage as AIUIMessage } from "ai";
import { Agent, agent, createThread, createTool, docsToModelMessages, getThreadMetadata, listMessages, listUIMessages, saveMessage, saveMessages, startGeneration, toModelMessage, toUIMessages, type AgentComponent, type Config, type Message, type MessageDoc, type ThreadDoc, type ToolCtx, type UIMessage } from "../src/convex.ts";
import { agent as main } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._: T[]) => {};

declare const q: QueryCtx;
declare const m: MutationCtx;
declare const a: ActionCtx;
declare const given: ModelMessage;
declare const stored: Message;
const c = componentsOf(defineApp().use(agent)).agent;

// A value in a query or a mutation, a Promise in an action.
const id = createThread(m, c, { userId: null, title: undefined });
const later = createThread(a, c);
const thread = getThreadMetadata(q, c, { threadId: "t" });
const page = listMessages(q, c, { threadId: "t", paginationOpts: { numItems: 1, cursor: null }, statuses: ["success"] });
is<Equal<typeof id, string>>();
is<Equal<typeof later, Promise<string>>>();
is<Equal<typeof thread, ThreadDoc>>();
is<Equal<typeof page, PaginationResult<MessageDoc>>>();
is<Equal<ReturnType<typeof toModelMessage>, ModelMessage>>();

// Messages of the AI SDK and stored ones, together.
const { messages } = saveMessages(m, c, { threadId: id, messages: [given, stored, { role: "user", content: "x" }], metadata: [{}, { model: "m", usage: { totalTokens: 1 } }] });
is<Equal<typeof messages, MessageDoc[]>>();
const { messageId, message } = saveMessage(m, c, { threadId: id, prompt: "x", promptMessageId: undefined });
is<Equal<typeof messageId, string>>();
is<Equal<typeof message, MessageDoc>>();
docsToModelMessages(messages) satisfies ModelMessage[];

// @ts-expect-error a query does not write
createThread(q, c);
// @ts-expect-error a prompt or a message
saveMessage(m, c, { threadId: id });
// @ts-expect-error a pending message is a generation's
saveMessage(m, c, { threadId: id, prompt: "x", metadata: { status: "pending" } });
// @ts-expect-error refused at runtime too
saveMessage(m, c, { threadId: id, prompt: "x", idempotencyKey: "k" });
// @ts-expect-error the main entry's component has none of these functions
componentsOf(defineApp().use(main)).agent satisfies AgentComponent;

// UI messages: the AI SDK's, with the app's own tools and metadata.
type Tools = { find: { input: { q: string }; output: number } };
const ui = toUIMessages<{ n: number }, never, Tools>([]);
is<Equal<typeof ui, UIMessage<{ n: number }, never, Tools>[]>>();
ui satisfies AIUIMessage<{ n: number }, never, Tools>[];
const uiPage = listUIMessages(q, c, { threadId: "t", paginationOpts: { numItems: 1, cursor: null } });
is<Equal<typeof uiPage, PaginationResult<UIMessage>>>();

// Agents: the AI SDK's types of a call, with the agent's tools or the call's own.
const q1 = jsonSchema<{ q: string }>({});
const find = createTool({ inputSchema: q1, execute: async (ctx, { q }, { toolCallId }) => (ctx satisfies ToolCtx, toolCallId satisfies string, q.length) });
const model = {} as Exclude<NonNullable<Config["languageModel"]>, string>;
const bot = new Agent(c, { name: "bot", languageModel: model, instructions: "i", tools: { find }, stopWhen: ({ steps }) => steps.length > 3, maxSteps: 3, prepareStep: (ctx, { stepNumber }) => (ctx.threadId satisfies string | undefined, stepNumber ? { activeTools: ["find"] } : undefined) });
const inAction = async () => {
  const r = await bot.generateText(a, { threadId: "t", userId: null }, { prompt: "x", temperature: 1, onStepFinish: (step) => void (step.text satisfies string) }, { contextOptions: { recentMessages: 3 }, storageOptions: { saveMessages: "all" } });
  for (const x of r.toolResults) if (!x.dynamic) is<Equal<[typeof x.toolName, typeof x.input, typeof x.output], ["find", { q: string }, number]>>();
  is<Equal<typeof r.savedMessages, MessageDoc[] | undefined>>();
  r satisfies GenerateTextResult<{ find: typeof find }, Record<string, unknown>, Output.Output<string, string, never>>;
  const own = await bot.generateText(a, {}, { promptMessageId: "m", tools: { other: tool({ inputSchema: q1, execute: async () => true }) }, output: Output.object({ schema: jsonSchema<{ n: number }>({}) }) });
  is<Equal<typeof own.output, { n: number }>>();
  for (const x of own.toolCalls) if (!x.dynamic) is<Equal<typeof x.toolName, "other">>();
  const s = await bot.streamText(a, { threadId: "t" }, { messages: [given] });
  for await (const part of s.textStream) part satisfies string;
  const o = await bot.generateObject(a, { threadId: "t" }, { prompt: "x", schema: jsonSchema<{ n: number }>({}) });
  is<Equal<typeof o.object, { n: number }>>();
  // A thread's calls know which prompt they saved.
  const { thread, threadId } = await bot.createThread(a, { userId: "u" });
  is<Equal<typeof threadId, string>>();
  const t = await thread.generateText({ prompt: "x" });
  is<Equal<typeof t.promptMessageId, string>>();
  // The AI SDK's own call, with the args of `start` or `startGeneration`.
  const g = await startGeneration(a, c, { promptMessageId: "m", tools: { find }, temperature: 1 }, { agentName: "x", threadId: "t", languageModel: model });
  is<Equal<typeof g.args.temperature, 1>>();
  const mine = await generateText({ ...g.args, onStepEnd: (step) => g.save({ step }, true) });
  for (const x of mine.toolCalls) if (!x.dynamic) is<Equal<typeof x.toolName, "find">>();
  await generateText({ ...(await bot.start(a, { prompt: "x" }, { threadId: "t" })).args });
};
void inAction;
is<Equal<ReturnType<typeof bot.createThread<MutationCtx>>, { threadId: string }>>();
is<Equal<ReturnType<typeof bot.listMessages<QueryCtx>>, PaginationResult<MessageDoc>>>();
is<Equal<ReturnType<typeof bot.listMessages<ActionCtx>>, Promise<PaginationResult<MessageDoc>>>>();
// @ts-expect-error a mutation does not generate
void bot.generateText(m, { threadId: "t" }, { prompt: "x" });
// @ts-expect-error no vector search, so no embedding model
new Agent(c, { name: "x", languageModel: model, embeddingModel: model });
// @ts-expect-error renamed in @convex-dev/agent 0.6
createTool({ args: q1, handler: async () => 1 });
// @ts-expect-error a mutation or an execute
createTool({ inputSchema: q1, execute: async () => 1, mutation: c.threads.updateThread });
