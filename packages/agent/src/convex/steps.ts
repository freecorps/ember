// What the AI SDK gives for a step or an object, as the messages a save takes, and back: a finished reply as the answer of
// a model, for the AI SDK to give its result again.
import type { CallWarning, GenerateObjectResult, LanguageModelUsage, ModelMessage, StepResult, ToolSet } from "ai";
import type { Context } from "./tools.ts";
import { marked, same, sentOptions, storedMessage, type AnyMessage } from "./content.ts";
import type { ModelContent, Model } from "./mock.ts";
import type { Message, MessageDoc, MessageWithMetadata, ProviderOptions, Usage } from "./validators.ts";

type Fields = Record<string, unknown>;
/** What the model said each call's input is, as its text, by the call's id. */
export type ModelInputs = Map<string, { toolName: string; input: string }>;
export type ModelOrMetadata = string | { modelId: string; provider: string } | { model: string; provider: string };
/** `"openai/gpt-5"`, a gateway's name of a model: the model, and its provider. */
export const modelName = (m: ModelOrMetadata) => (typeof m === "string" ? m.slice(m.indexOf("/") + 1) : "modelId" in m ? m.modelId : m.model);
export const providerName = (m: ModelOrMetadata) => (typeof m === "string" ? m.split("/")[0]! : m.provider);

/** Without the undefined fields at any depth, which a call to the component does not take, and dates as JSON has them. */
export function clean<T>(x: T): T {
  if (Array.isArray(x)) return x.map((y) => clean(y ?? null)) as T;
  if (typeof x !== "object" || x === null || ArrayBuffer.isView(x) || x instanceof ArrayBuffer) return x;
  if (typeof (x as { toJSON?: unknown }).toJSON === "function") return (x as unknown as { toJSON(): T }).toJSON();
  return Object.fromEntries(Object.entries(x).flatMap(([k, y]) => (y === undefined ? [] : [[k, clean(y)]]))) as T;
}

const usageOf = (u: LanguageModelUsage): Usage =>
  clean({
    promptTokens: u.inputTokens,
    completionTokens: u.outputTokens,
    totalTokens: u.totalTokens,
    reasoningTokens: u.outputTokenDetails?.reasoningTokens,
    cachedInputTokens: u.inputTokenDetails?.cacheReadTokens,
    nonCachedInputTokens: u.inputTokenDetails?.noCacheTokens,
    cacheWriteInputTokens: u.inputTokenDetails?.cacheWriteTokens,
    textOutputTokens: u.outputTokenDetails?.textTokens,
    raw: u.raw,
  }) as Usage;
const warningsOf = (w: CallWarning[] | undefined) => (w?.length ? (clean(w) as MessageWithMetadata["warnings"]) : undefined);

/**
 * What the model said a call's input is, where the tool's schema made something else of it: kept with the call, as Convex
 * does, for the call to be given again as the model made it (`answerOf`).
 */
function withInput(p: Fields, inputs: ModelInputs): Fields {
  const said = inputs.get(String(p.toolCallId));
  if (said?.toolName !== p.toolName) return p;
  let input: unknown;
  try {
    input = said!.input.trim() ? JSON.parse(said!.input) : {};
  } catch {
    return p; // the AI SDK keeps it as it is
  }
  return same(input, clean(p.input ?? {})) ? p : marked(p, { inputSchemaInput: JSON.stringify(input) });
}

/** What a step's own content says of its parts and its response messages do not: a call's title, that its tool is dynamic, a text's citations. */
function withDetails(content: readonly Fields[], messages: Message[], inputs: ModelInputs): Message[] {
  const calls = new Map(content.flatMap((p) => (p.type === "tool-call" ? [[p.toolCallId, p] as const] : [])));
  // A text that is empty may not be in the messages. Texts that do not match one to one keep no citations.
  const isText = (p: Fields) => p.type === "text" && p.text !== "";
  const texts = content.filter(isText);
  const said = messages.flatMap((m) => (m.role === "assistant" && typeof m.content !== "string" ? (m.content as Fields[]).filter(isText) : []));
  const cited = texts.length === said.length ? new Map(said.map((p, i) => [p, texts[i]!.citations])) : new Map<Fields, unknown>();
  return messages.map((m) => {
    if (typeof m.content === "string") return m;
    return {
      ...m,
      content: (m.content as Fields[]).map((p) => {
        if (p.type === "tool-approval-request") return p;
        const { title, toolMetadata, dynamic } = calls.get(p.toolCallId) ?? ({} as Fields);
        if (p.type === "tool-result") return dynamic ? marked(p, { dynamic: true }) : p;
        return { ...(p.type === "tool-call" ? withInput(dynamic ? marked(p, { dynamic: true }) : p, inputs) : p), ...(title !== undefined ? { title } : {}), ...(toolMetadata !== undefined ? { toolMetadata } : {}), ...(cited.get(p) !== undefined ? { citations: cited.get(p) } : {}) };
      }),
    } as Message;
  });
}

/** The rows of a step: the assistant's, then one per tool result, and per answer a policy gave. With an `error`, failed ones. */
export function stepMessages<TOOLS extends ToolSet, C extends Context>(step: StepResult<TOOLS, C>, model: ModelOrMetadata, error?: string, response: readonly ModelMessage[] = step.response.messages, inputs: ModelInputs = new Map()): MessageWithMetadata[] {
  const by = step.model ?? model;
  const sources = step.sources.length ? { sources: step.sources } : {};
  const failed = error === undefined ? {} : { status: "failed" as const, error };
  const hasTools = response.at(-1)?.role === "tool";
  const messages = withDetails(step.content as unknown as Fields[], (response.length ? response : [{ role: "assistant" as const, content: [] }]).map((m) => storedMessage(m as AnyMessage)), inputs);
  const said = { model: modelName(by), provider: providerName(by), providerMetadata: step.providerMetadata, usage: usageOf(step.usage), warnings: warningsOf(step.warnings), finishReason: step.finishReason, ...(hasTools ? {} : sources) };
  let first = true;
  return clean(
    messages.flatMap((message): object[] => {
      if (message.role !== "tool") return [{ message, ...said, ...failed }];
      return message.content.map((part) => {
        const row = { message: { ...message, content: [part] }, ...(first ? sources : {}), ...failed };
        first = false;
        return row;
      });
    }),
  ) as MessageWithMetadata[];
}

/** The row of an object: its JSON. */
export const objectMessage = (r: GenerateObjectResult<unknown>, model: ModelOrMetadata): MessageWithMetadata =>
  clean({
    message: storedMessage({ role: "assistant", content: JSON.stringify(r.object) }),
    model: modelName(model),
    provider: providerName(model),
    providerMetadata: r.providerMetadata,
    finishReason: r.finishReason,
    usage: usageOf(r.usage),
    warnings: warningsOf(r.warnings),
  }) as MessageWithMetadata;

type Generated = Awaited<ReturnType<Model["doGenerate"]>>;
const fileData = (x: unknown) => (typeof x === "string" && /^https?:/.test(x) ? { type: "url", url: new URL(x) } : { type: "data", data: x });
/** What the model answered in a saved step, as it would answer it again. `object`: how an object call asked for it. */
export function answerOf(doc: MessageDoc, object?: { output?: unknown }): Generated {
  const given = doc.message?.content ?? [];
  const calls = new Map(typeof given === "string" ? [] : (given as Fields[]).flatMap((p) => (p.type === "tool-call" ? [[p.toolCallId, p] as const] : [])));
  const content = (typeof given === "string" ? [{ type: "text", text: given }] : (given as Fields[])).flatMap((p): Fields[] => {
    const options = p.providerMetadata ?? sentOptions(p.providerOptions as ProviderOptions | undefined);
    const meta = options ? { providerMetadata: options } : {};
    switch (p.type) {
      case "text":
        return [{ type: "text", text: object ? enveloped(String(p.text), object.output) : p.text, ...(p.citations ? { citations: p.citations } : {}), ...meta }];
      case "reasoning":
        return [{ type: "reasoning", text: p.text, ...meta }];
      case "file":
      case "reasoning-file":
        return [{ type: p.type, mediaType: p.mediaType, data: fileData(p.url ?? p.data), ...meta }];
      case "tool-call":
        return [{ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: (p.providerOptions as ProviderOptions | undefined)?.convexAgent?.inputSchemaInput ?? JSON.stringify(p.input ?? {}), ...(p.providerExecuted ? { providerExecuted: true } : {}), ...meta }];
      case "tool-approval-request":
        // Of a call the provider runs, the model asks; of the others the AI SDK does, when `begin` says so.
        return calls.get(p.toolCallId)?.providerExecuted ? [{ type: p.type, approvalId: p.approvalId, toolCallId: p.toolCallId, ...meta }] : [];
      case "tool-result": {
        const o = p.output as { type: string; value?: unknown };
        return [{ type: "tool-result", toolCallId: p.toolCallId, toolName: p.toolName, result: o.value ?? null, ...(o.type.startsWith("error-") ? { isError: true } : {}), ...meta }];
      }
    }
    return [];
  });
  const u = doc.usage ?? {};
  const reason = doc.finishReason === undefined || doc.finishReason === "unknown" ? "other" : doc.finishReason;
  return {
    content: [...content, ...(doc.sources ?? []).map((s) => ({ ...s, type: "source" }))] as unknown as ModelContent[],
    finishReason: { unified: reason, raw: undefined },
    usage: {
      inputTokens: { total: u.promptTokens, noCache: u.nonCachedInputTokens, cacheRead: u.cachedInputTokens, cacheWrite: u.cacheWriteInputTokens },
      outputTokens: { total: u.completionTokens, text: u.textOutputTokens, reasoning: u.reasoningTokens },
      ...(u.raw ? { raw: u.raw as NonNullable<Generated["usage"]["raw"]> } : {}),
    },
    warnings: (doc.warnings ?? []) as Generated["warnings"],
    ...(doc.providerMetadata ? { providerMetadata: doc.providerMetadata as NonNullable<Generated["providerMetadata"]> } : {}),
  };
}
/** The AI SDK asks a model for an array or an enum in an object of its own. */
const enveloped = (json: string, output: unknown) => (output === "array" ? `{"elements":${json}}` : output === "enum" ? `{"result":${json}}` : json);

/** An error as a message keeps it: its message and a provider's code, 1024 characters at most. */
export function errorToString(error: unknown): string {
  const of = (e: unknown, depth = 0): { message?: string; code?: string } => {
    if (typeof e === "string") return { message: e };
    if (typeof e !== "object" || e === null || depth > 2) return {};
    const { message, code, error: inner, data } = e as { message?: unknown; code?: unknown; error?: unknown; data?: unknown };
    const more = of(inner ?? data, depth + 1);
    // A provider's own words are inside what the AI SDK throws.
    const text = e instanceof Error ? (more.message ?? (message ? String(message) : e.name)) : typeof message === "string" && message ? message : more.message;
    const c = typeof code === "string" || typeof code === "number" ? String(code) : more.code;
    return { ...(text ? { message: text } : {}), ...(c ? { code: c } : {}) };
  };
  const { message, code } = of(error);
  let text = message && code && !message.startsWith(`${code}:`) ? `${code}: ${message}` : (message ?? code);
  if (text === undefined) {
    try {
      text = typeof error === "object" ? JSON.stringify(error) : String(error);
    } catch {
      text = "Unknown error";
    }
  }
  return text.length > 1024 ? `${text.slice(0, 1023).replace(/[\ud800-\udbff]$/, "")}…` : text;
}
