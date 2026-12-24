// The validators and types `@convex-dev/agent` 0.7.14 exports, over Ember's `v`. Left out: the options `/convex` refuses
// (README, "Coming from Convex").
import { v, type GenericValidator, type Infer } from "@freecorps/ember-server";

const s = v.string();
const text = v.optional(s);
const n = v.optional(v.number());
const anything = v.optional(v.any());

export const vProviderOptions = v.record(v.record(v.any()));
export const vProviderMetadata = vProviderOptions;
export type ProviderOptions = Infer<typeof vProviderOptions>;
export type ProviderMetadata = ProviderOptions;

const sent = { providerOptions: v.optional(vProviderOptions) };
const meta = { ...sent, providerMetadata: v.optional(vProviderMetadata) };

export const vMessageStatus = v.union(v.literal("pending"), v.literal("success"), v.literal("failed"));
export type MessageStatus = Infer<typeof vMessageStatus>;

// ------------------------------------------------------------------------------------------- parts of a message

const reference = v.object({ type: v.literal("reference"), reference: v.record(s) });
const data = v.union(s, v.bytes(), reference);

const urlSource = { sourceType: v.literal("url"), id: s, url: s, title: text, ...meta };
const documentSource = v.object({ type: v.literal("source"), sourceType: v.literal("document"), id: s, mediaType: s, title: s, filename: text, ...meta });
const sourcePart = v.union(v.object({ type: v.literal("source"), ...urlSource }), documentSource);
export type SourcePart = Infer<typeof sourcePart>;
export const vSource = v.union(v.object({ type: v.optional(v.literal("source")), ...urlSource }), documentSource);

const citation = v.object({ source: sourcePart, startIndex: n, endIndex: n, citedText: text });
const textPart = v.object({ type: v.literal("text"), text: s, citations: v.optional(v.array(citation)), ...meta });
/** `mimeType`: the name of `mediaType` before AI SDK 5. */
const imagePart = v.object({ type: v.literal("image"), image: data, mediaType: text, mimeType: text, ...sent });
const filePart = v.object({ type: v.literal("file"), data, filename: text, mediaType: text, mimeType: text, ...meta });
const reasoningPart = v.object({ type: v.literal("reasoning"), text: s, signature: text, ...meta });
const reasoningFilePart = v.object({ type: v.literal("reasoning-file"), url: text, data: v.optional(v.union(s, v.bytes())), mediaType: s, ...meta });
const customPart = v.object({ type: v.literal("custom"), kind: s, ...meta });
const redactedPart = v.object({ type: v.literal("redacted-reasoning"), data: s, ...meta });
/** `args`: the name of `input` before AI SDK 5. One of them is there. */
const toolCallPart = v.object({ type: v.literal("tool-call"), toolCallId: s, toolName: s, input: anything, args: anything, providerExecuted: v.optional(v.boolean()), title: text, toolMetadata: v.optional(v.record(v.any())), ...meta });

const outputText = v.union(v.literal("text"), v.literal("error-text"));
const outputJson = v.union(v.literal("json"), v.literal("error-json"));
const fileId = v.union(s, v.record(s));
/** The part of a tool result's `content`: AI SDK 7's `file`, and the names before it. */
const contentPart = v.union(
  v.object({ type: v.literal("text"), text: s, ...sent }),
  v.object({
    type: v.literal("file"),
    data: v.union(v.object({ type: v.literal("url"), url: s }), reference, v.object({ type: v.literal("data"), data: v.union(s, v.bytes()) }), v.object({ type: v.literal("text"), text: s })),
    mediaType: s,
    filename: text,
    ...sent,
  }),
  v.object({ type: v.literal("media"), data: s, mediaType: s }),
  v.object({ type: v.literal("file-data"), data: s, mediaType: s, filename: text, ...sent }),
  v.object({ type: v.literal("file-url"), url: s, mediaType: text, ...sent }),
  v.object({ type: v.union(v.literal("file-id"), v.literal("image-file-id")), fileId, ...sent }),
  v.object({ type: v.union(v.literal("file-reference"), v.literal("image-file-reference")), providerReference: v.record(s), ...sent }),
  v.object({ type: v.literal("image-data"), data: s, mediaType: s, ...sent }),
  v.object({ type: v.literal("image-url"), url: s, ...sent }),
  v.object({ type: v.literal("custom"), ...sent }),
);
export const vToolResultOutput = v.union(
  v.object({ type: outputText, value: s, ...sent }),
  v.object({ type: outputJson, value: v.any(), ...sent }),
  v.object({ type: v.literal("execution-denied"), reason: text, ...sent }),
  v.object({ type: v.literal("content"), value: v.array(contentPart), ...sent }),
);
export type ToolResultOutput = Infer<typeof vToolResultOutput>;
/** `result`: the name of `output` before AI SDK 5. */
export const vToolResultPart = v.object({ type: v.literal("tool-result"), toolCallId: s, toolName: s, output: v.optional(vToolResultOutput), result: anything, isError: v.optional(v.boolean()), args: anything, providerExecuted: v.optional(v.boolean()), ...meta });

/** Of a call that waits for an answer; `isAutomatic`: a policy gave it. `reason`, `inputSchemaInput`: as the AI SDK has them. */
const approvalRequestPart = v.object({ type: v.literal("tool-approval-request"), approvalId: s, toolCallId: s, isAutomatic: v.optional(v.boolean()), signature: text, reason: text, inputSchemaInput: anything, ...meta });
const approvalResponsePart = v.object({ type: v.literal("tool-approval-response"), approvalId: s, approved: v.boolean(), reason: text, providerExecuted: v.optional(v.boolean()), ...meta });

const userContent = v.union(s, v.array(v.union(textPart, imagePart, filePart)));
const assistantContent = v.union(s, v.array(v.union(textPart, filePart, reasoningPart, reasoningFilePart, customPart, redactedPart, toolCallPart, vToolResultPart, sourcePart, approvalRequestPart)));
const toolContent = v.array(v.union(vToolResultPart, approvalResponsePart));
export const vContent = v.union(userContent, assistantContent, toolContent);
export type MessageContentPart = Exclude<Infer<typeof vContent>, string>[number];

export const vUserMessage = v.object({ role: v.literal("user"), content: userContent, ...sent });
export const vAssistantMessage = v.object({ role: v.literal("assistant"), content: assistantContent, ...sent });
export const vToolMessage = v.object({ role: v.literal("tool"), content: toolContent, ...sent });
export const vSystemMessage = v.object({ role: v.literal("system"), content: s, ...sent });
export const vMessage = v.union(vUserMessage, vAssistantMessage, vToolMessage, vSystemMessage);
export type Message = Infer<typeof vMessage>;

// ------------------------------------------------------------------------------------------------ message docs

export const vUsage = v.object({
  promptTokens: n,
  completionTokens: n,
  totalTokens: n,
  reasoningTokens: n,
  cachedInputTokens: n,
  nonCachedInputTokens: n,
  cacheWriteInputTokens: n,
  textOutputTokens: n,
  raw: v.optional(v.record(v.any())),
});
export type Usage = Infer<typeof vUsage>;

const finishReason = v.union(v.literal("stop"), v.literal("length"), v.literal("content-filter"), v.literal("tool-calls"), v.literal("error"), v.literal("other"), v.literal("unknown"), v.literal("interrupted"));
const warning = v.union(
  v.object({ type: v.union(v.literal("unsupported"), v.literal("compatibility")), feature: s, details: text }),
  v.object({ type: v.literal("deprecated"), setting: s, message: s }),
  v.object({ type: v.literal("unsupported-setting"), setting: s, details: text }),
  v.object({ type: v.literal("unsupported-tool"), tool: v.any(), details: text }),
  v.object({ type: v.literal("other"), message: s }),
);
const reasoningDetails = v.array(v.union(reasoningPart, v.object({ type: v.literal("text"), text: s, signature: text }), v.object({ type: v.literal("redacted"), data: s })));

/** What a save may say about a message, and a doc gives back as it was said. */
export const metadataFields = {
  finishReason: v.optional(finishReason),
  model: text,
  provider: text,
  providerMetadata: meta.providerMetadata,
  sources: v.optional(v.array(vSource)),
  reasoning: text,
  reasoningDetails: v.optional(reasoningDetails),
  usage: v.optional(vUsage),
  warnings: v.optional(v.array(warning)),
  error: text,
};
/** A finished message: the pending ones are a generation's. */
const finished = v.optional(v.union(v.literal("success"), v.literal("failed")));
export const vMessageWithMetadata = v.object({ message: vMessage, text, status: finished, ...metadataFields });
export type MessageWithMetadata = Infer<typeof vMessageWithMetadata>;

export const vMessagePatch = v.object({
  message: v.optional(vMessage),
  status: finished,
  error: text,
  model: text,
  provider: text,
  ...sent,
  finishReason: metadataFields.finishReason,
  reasoning: text,
  reasoningDetails: metadataFields.reasoningDetails,
});

export const vMessageDoc = v.object({
  _id: s,
  _creationTime: v.number(),
  userId: text,
  threadId: s,
  order: v.number(),
  stepOrder: v.number(),
  status: vMessageStatus,
  agentName: text,
  ...sent,
  message: v.optional(vMessage),
  /** A tool call (assistant) or a tool result (tool). */
  tool: v.boolean(),
  text,
  ...metadataFields,
  // Never set here: vector search and the component's own files are Convex's.
  embeddingId: text,
  fileIds: v.optional(v.array(s)),
  id: text,
  /** Of a reply written with `saveStreamDeltas`: its stream, on the message that is being written, on its first one while later ones are, and on those that ended it. */
  stream: v.optional(v.object({ streamId: s, live: v.boolean() })),
});
export type MessageDoc = Infer<typeof vMessageDoc>;

export const vThreadStatus = v.union(v.literal("active"), v.literal("archived"));
export const vThreadDoc = v.object({ _id: s, _creationTime: v.number(), userId: text, title: text, summary: text, status: vThreadStatus });
export type ThreadDoc = Infer<typeof vThreadDoc>;

// ------------------------------------------------------------------------------------------------------ streams

/** What the hooks ask of the app's query, next to `paginationOpts`: the thread's streams, or what they said since a cursor. */
export const vStreamArgs = v.optional(
  v.union(
    v.object({ kind: v.literal("list"), startOrder: v.optional(v.number()) }),
    v.object({ kind: v.literal("deltas"), cursors: v.array(v.object({ streamId: s, cursor: v.number() })) }),
  ),
);
export type StreamArgs = Infer<typeof vStreamArgs>;
export const vStreamMessage = v.object({
  streamId: s,
  /** Here always `"streaming"`: a stream that ended is deleted, as what it said is saved. */
  status: v.union(v.literal("streaming"), v.literal("finished"), v.literal("aborted")),
  format: v.optional(v.union(v.literal("UIMessageChunk"), v.literal("TextStreamPart"))),
  order: v.number(),
  stepOrder: v.number(),
  userId: text,
  agentName: text,
  model: text,
  provider: text,
  ...sent,
});
export type StreamMessage = Infer<typeof vStreamMessage>;
export const vStreamDelta = v.object({
  /** Tells a live query which are new, for it to send only those. */
  _id: text,
  streamId: s,
  /** Of its first part in the stream, and of the one after its last. */
  start: v.number(),
  end: v.number(),
  parts: v.array(v.any()),
});
export type StreamDelta = Infer<typeof vStreamDelta>;
export const vSyncStreamsReturnValue = v.optional(
  v.union(
    v.object({ kind: v.literal("list"), messages: v.array(vStreamMessage) }),
    /** `more`: there are more from where these end. */
    v.object({ kind: v.literal("deltas"), deltas: v.array(vStreamDelta), more: v.optional(v.boolean()) }),
  ),
);
export type SyncStreamsReturnValue = NonNullable<Infer<typeof vSyncStreamsReturnValue>>;

export const vPaginationResult = <T extends GenericValidator>(item: T) => v.object({ page: v.array(item), continueCursor: s, isDone: v.boolean() });
