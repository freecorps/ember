// Types of `/convex` (compiled by `tsc -b`, never run): what a Convex app writes has the types it expects.
import { componentsOf, defineApp, type ActionCtx, type MutationCtx, type FunctionReference, type PaginationOpts, type PaginationResult, type QueryCtx } from "@freecorps/ember-server";
import { generateText, jsonSchema, Output, tool, type GenerateTextResult, type ModelMessage, type UIMessage as AIUIMessage } from "ai";
import { abortStream, Agent, agent, createThread, createTool, docsToModelMessages, getThreadMetadata, listMessages, listUIMessages, saveMessage, saveMessages, startGeneration, syncStreams, toModelMessage, toUIMessages, type AgentComponent, type Config, type Message, type MessageDoc, type StreamArgs, type StreamMessage, type SyncStreamsReturnValue, type ThreadDoc, type ToolCtx, type UIMessage } from "../src/convex.ts";
// @ts-expect-error no writer of streams of one's own: a stream is of a message that is saved
import { DeltaStreamer } from "../src/convex.ts";
// @ts-expect-error nor its hook
import { useStreamingText } from "../src/convex/react.ts";
import { optimisticallySendMessage, useStreamingThreadMessages, useStreamingUIMessages, useThreadMessages, useUIMessages } from "../src/convex/react.ts";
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

// Approvals: answered in a mutation, or an action.
is<Equal<ReturnType<typeof bot.approveToolCall<MutationCtx>>, { messageId: string }>>();
is<Equal<ReturnType<typeof bot.denyToolCall<ActionCtx>>, Promise<{ messageId: string }>>>();
bot.respondToToolCallApprovals(m, { threadId: "t", decisions: [{ approvalId: "a", approved: false, reason: "no" }] });
bot.addToolOutput(m, { threadId: "t", tool: "find", toolCallId: "c", output: 1 });
bot.addToolOutput(m, { threadId: "t", tool: "find", toolCallId: "c", state: "output-error", errorText: "no" });
// @ts-expect-error a query answers nothing
bot.approveToolCall(q, { threadId: "t", approvalId: "a" });
// @ts-expect-error no durable turns
bot.approveToolCall(m, { threadId: "t", approvalId: "a", generate: {} });
createTool({ inputSchema: q1, needsApproval: async (ctx, input) => (ctx satisfies { threadId?: string }, input satisfies { q: string }, true), execute: async () => 1 });

// Streams: an option of a call of `streamText` only.
void bot.streamText(a, { threadId: "t" }, { prompt: "x" }, { saveStreamDeltas: { chunking: /x/, throttleMs: 1, sendSources: true, returnImmediately: true } });
// @ts-expect-error not of one that does not stream
void bot.generateText(a, { threadId: "t" }, { prompt: "x" }, { saveStreamDeltas: true });
// @ts-expect-error nor of an object's
void bot.streamObject(a, { threadId: "t" }, { prompt: "x", schema: q1 }, { saveStreamDeltas: true });
const streams = syncStreams(q, c, { threadId: "t", streamArgs: {} as StreamArgs | undefined });
is<Equal<typeof streams, SyncStreamsReturnValue | undefined>>();
is<Equal<ReturnType<typeof bot.syncStreams<ActionCtx>>, Promise<SyncStreamsReturnValue | undefined>>>();
is<Equal<ReturnType<typeof abortStream<MutationCtx>>, boolean>>();
({}) as StreamMessage["status"] satisfies "streaming" | "finished" | "aborted";
// @ts-expect-error a query does not stop one
abortStream(q, c, { streamId: "s", reason: "x" });

// Hooks: over the app's query, with its other args and the fields it adds to a message.
type Listed<M, Args = object, More = object> = FunctionReference<"query", "public", { threadId: string; paginationOpts: PaginationOpts } & Args, PaginationResult<M> & More, never, null>;
type Streams = { streams?: SyncStreamsReturnValue | undefined };
declare const uiOf: Listed<UIMessage & { liked: boolean }, { streamArgs?: StreamArgs; team: string }, Streams>;
declare const docsOf: Listed<MessageDoc, { streamArgs?: StreamArgs }, Streams>;
declare const plain: Listed<UIMessage>;
declare const only: FunctionReference<"query", "public", { threadId: string; streamArgs?: StreamArgs }, Streams, never, null>;
export const Hooks = () => {
  const { results } = useUIMessages(uiOf, { threadId: "t", team: "a" }, { initialNumItems: 1, stream: true });
  is<Equal<(typeof results)[number], UIMessage & { liked: boolean }>>();
  for (const x of useThreadMessages(docsOf, { threadId: "t" }, { initialNumItems: 1, stream: true }).results) ({ streaming: x.streaming, key: x.key, id: x._id }) satisfies { streaming: boolean; key: string; id: string };
  is<Equal<ReturnType<typeof useStreamingUIMessages<typeof only>>, UIMessage[] | undefined>>();
  useStreamingUIMessages(only, "skip");
  useStreamingThreadMessages(docsOf, { threadId: "t", startOrder: 1 });
  optimisticallySendMessage(uiOf);
  useUIMessages(plain, { threadId: "t" }, { initialNumItems: 1 });
  // @ts-expect-error a query without `streamArgs` and `streams` has none to show
  useUIMessages(plain, { threadId: "t" }, { initialNumItems: 1, stream: true });
  // @ts-expect-error the app's own args
  useUIMessages(uiOf, { threadId: "t" }, { initialNumItems: 1 });
  // @ts-expect-error message docs, not UI messages
  useUIMessages(docsOf, { threadId: "t" }, { initialNumItems: 1 });
  return [DeltaStreamer, useStreamingText];
};
