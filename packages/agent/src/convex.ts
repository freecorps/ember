/**
 * `@freecorps/ember-agent/convex`: the names, shapes and types of `@convex-dev/agent` 0.7.14 over this package's threads
 * and messages, its `Agent` over the AI SDK (`ai`, an optional peer) included, so that a Convex app keeps its calls:
 *
 *   // ember/ember.config.ts
 *   import { agent } from "@freecorps/ember-agent/convex";
 *   export default defineApp().use(agent);
 *
 *   // ember/threads.ts
 *   import { createThread, saveMessage } from "@freecorps/ember-agent/convex";
 *   export const start = mutation({
 *     args: { text: v.string() },
 *     handler: (ctx, { text }) => {
 *       const threadId = createThread(ctx, components.agent, { title: text });
 *       saveMessage(ctx, components.agent, { threadId, prompt: text });
 *       return threadId;
 *     },
 *   });
 *
 * In a query or a mutation the calls return their value (PLAN D6), in an action a Promise. What else is not as in
 * Convex: README.md, "Coming from Convex".
 */
export { agent, type AgentComponent } from "./convex/component.ts";
export { createThread, getThreadMetadata, listMessages, saveMessage, saveMessages, updateThreadMetadata, type SaveMessageArgs, type SaveMessagesArgs } from "./convex/client.ts";
export { docsToModelMessages, extractText, isTool, serializeDataOrUrl, sorted, toModelMessage, toModelMessage as deserializeMessage } from "./convex/content.ts";
export { listUIMessages, toUIMessages, vStreamMessagesReturnValue, vStreamUIMessagesReturnValue, type UIMessage } from "./convex/ui.ts";
export {
  vAssistantMessage,
  vContent,
  vMessage,
  vMessageDoc,
  vPaginationResult,
  vProviderMetadata,
  vSource,
  vStreamArgs,
  vSystemMessage,
  vThreadDoc,
  vToolMessage,
  vUsage,
  vUserMessage,
  type Message,
  type MessageDoc,
  type ProviderMetadata,
  type SourcePart,
  type StreamArgs,
  type StreamDelta,
  type StreamMessage,
  type SyncStreamsReturnValue,
  type ThreadDoc,
  type Usage,
} from "./convex/validators.ts";
export { Agent, startGeneration, type AgentOptions, type GenerateObjectArgs, type StreamingTextArgs, type Started, type StreamObjectArgs, type TextArgs, type Thread } from "./convex/agent.ts";
export { fetchContextMessages, fetchContextWithPrompt, filterOutOrphanedToolMessages, type ContextOptions } from "./convex/context.ts";
export { type Config, type ContextHandler, type GenerationOutputMetadata, type RawRequestResponseHandler, type StorageOptions, type UsageHandler } from "./convex/generate.ts";
export { mockModel, type MockLanguageModel, type MockModelArgs } from "./convex/mock.ts";
export { compressUIMessageChunks } from "./convex/chunks.ts";
export { deriveUIMessagesFromDeltas } from "./convex/live.ts";
export { abortStream, DEFAULT_STREAMING_OPTIONS, listStreams, syncStreams, type StreamingOptions } from "./convex/writer.ts";
export type { ToolCallApprovalDecision } from "./convex/approvals.ts";
export { createTool, hasSuccessfulToolCall, type ToolCtx } from "./convex/tools.ts";
export { isStepCount, stepCountIs } from "ai";
export type { AgentInstallConfig } from "./component.ts";
