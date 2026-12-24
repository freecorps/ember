// A message's content in its three shapes: the AI SDK's (`ModelMessage`: URLs, bytes, the names of its version), the one a
// `MessageDoc` holds (`Message`: values Ember stores, today's names), and Ember's `parts`, with what these cannot hold
// beside them (`Overlay`).
import { encodeJsonStable, validate } from "@freecorps/ember-values";
import { EmberError } from "@freecorps/ember-server";
import type { ModelMessage } from "ai";
import { textOf, type MessagePart } from "../component.ts";
import { vToolResultOutput, type Message, type MessageContentPart, type MessageDoc, type ProviderOptions, type ToolResultOutput } from "./validators.ts";

type Fields = Record<string, unknown>;
export type AnyMessage = ModelMessage | Message;
const isRecord = (x: unknown): x is Fields => typeof x === "object" && x !== null;
const isBytes = (x: unknown): x is ArrayBuffer | Uint8Array => x instanceof ArrayBuffer || x instanceof Uint8Array;
/** `{ openai: "file-1" }`: the ids of a file by provider. */
const isReference = (x: unknown): x is Record<string, string> => isRecord(x) && !isBytes(x) && !(x instanceof URL) && !("type" in x) && Object.values(x).every((id) => typeof id === "string");
const defined = (x: Fields): Fields => Object.fromEntries(Object.entries(x).filter(([, y]) => y !== undefined));

export function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

// --------------------------------------------------------------------------------------------- to a stored message

/** A file's bytes or address as they are stored: a string, bytes or a provider's reference. */
export function serializeDataOrUrl(x: unknown): string | Uint8Array {
  const y = storedData(x);
  if (isRecord(y) && !isBytes(y)) throw new EmberError("ValidationError", "agent: a provider's file reference has no data nor URL");
  return y as string | Uint8Array;
}
function storedData(x: unknown): unknown {
  if (typeof x === "string") return x;
  if (x instanceof URL) return x.toString();
  if (isBytes(x)) return new Uint8Array(x);
  if (isReference(x)) return { type: "reference", reference: x };
  switch (isRecord(x) ? x.type : undefined) {
    case "reference":
      return x;
    case "data":
      return storedData((x as Fields).data);
    case "url":
      return String((x as Fields).url);
    case "text":
      return base64(new TextEncoder().encode((x as { text: string }).text));
  }
  throw new EmberError("ValidationError", "agent: a file part needs a string, a URL, bytes or a provider's reference");
}

/** What a tool returned, as an output: an output already, a text, or JSON. */
export const outputOf = (result: unknown): ToolResultOutput =>
  typeof result === "string" ? { type: "text", value: result } : validate(vToolResultOutput.shape, result).ok ? (result as ToolResultOutput) : { type: "json", value: result ?? null };

function storedOutput(output: unknown): unknown {
  if (!isRecord(output) || typeof output.type !== "string") return outputOf(output);
  if (output.type !== "content" || !Array.isArray(output.value)) return output;
  const value = output.value.map((p: unknown) => {
    if (!isRecord(p) || p.type !== "file" || !isRecord(p.data)) return p;
    const d = p.data;
    return { ...p, data: d.type === "url" ? { type: "url", url: String(d.url) } : d.type === "data" ? { type: "data", data: storedData(d.data) } : d };
  });
  return { ...output, value };
}

/** The fields kept of each part, besides `type`, `providerOptions` and `providerMetadata`. */
const FIELDS: Record<string, readonly string[]> = {
  text: ["text", "citations"],
  image: [],
  file: ["filename"],
  reasoning: ["text", "signature"],
  "reasoning-file": ["mediaType"],
  custom: ["kind"],
  "redacted-reasoning": ["data"],
  source: ["sourceType", "id", "url", "title", "mediaType", "filename"],
  "tool-call": ["toolCallId", "toolName", "providerExecuted", "title", "toolMetadata"],
  "tool-result": ["toolCallId", "toolName", "providerExecuted"],
  "tool-approval-request": ["approvalId", "toolCallId", "isAutomatic", "signature", "reason", "inputSchemaInput"],
  "tool-approval-response": ["approvalId", "approved", "reason", "providerExecuted"],
};

function storedPart(p: Fields): Fields[] {
  const type = String(p.type);
  const keep = FIELDS[type];
  if (!keep) return []; // as Convex: a part it does not know is left out
  const out: Fields = { type };
  for (const k of [...keep, "providerOptions", "providerMetadata"]) if (p[k] !== undefined) out[k] = p[k];
  if (type === "image" || type === "file") {
    const key = type === "image" ? "image" : "data";
    out[key] = storedData(p[key]);
    const mediaType = p.mediaType ?? p.mimeType;
    if (mediaType !== undefined) out.mediaType = mediaType;
  } else if (type === "reasoning-file") {
    const isUrl = p.url !== undefined || p.data instanceof URL || (isRecord(p.data) && p.data.type === "url");
    out[isUrl ? "url" : "data"] = isUrl && p.url !== undefined ? String(p.url) : storedData(p.data);
  } else if (type === "tool-call") {
    out.input = out.args = p.input ?? p.args ?? {};
  } else if (type === "tool-result") {
    out.output = p.output !== undefined ? storedOutput(p.output) : outputOf(p.result);
    if (p.isError) out.isError = true;
  }
  return [out];
}

/** Throws for what is no message of the AI SDK's: a `UIMessage` has `parts` and no `content`. */
export function assertMessages(messages: readonly unknown[]): void {
  for (const m of messages) {
    const content = isRecord(m) ? m.content : undefined;
    if (typeof content !== "string" && !Array.isArray(content)) throw new EmberError("ValidationError", "agent: a message needs a content, a text or an array of parts: a UIMessage goes through convertToModelMessages first");
    if (Array.isArray(content) && !content.every((p) => isRecord(p) && typeof p.type === "string")) throw new EmberError("ValidationError", "agent: each part of a message's content needs a type, a string");
  }
}

/** A message as it is stored: no URL nor `ArrayBuffer`, today's names. The same when it is stored already. */
export function storedMessage(m: AnyMessage): Message {
  assertMessages([m]);
  const content = typeof m.content === "string" ? m.content : (m.content as unknown as Fields[]).flatMap(storedPart);
  return { role: m.role, content, ...(m.providerOptions ? { providerOptions: m.providerOptions } : {}) } as Message;
}

// ----------------------------------------------------------------------------------------------- to a model message

const modelData = (x: unknown): unknown => (typeof x === "string" && /^https?:\/\//.test(x) ? new URL(x) : x);

/** A part of a tool result's `content` with AI SDK 7's names. */
function modelContentPart(p: Fields): unknown {
  const file = (data: Fields, mediaType: unknown) => defined({ type: "file", data, mediaType, filename: p.filename, providerOptions: p.providerOptions });
  const image = String(p.type).startsWith("image");
  switch (p.type) {
    case "file":
      return { ...p, data: (p.data as Fields).type === "url" ? { type: "url", url: new URL(String((p.data as Fields).url)) } : p.data };
    case "media":
    case "file-data":
    case "image-data":
      return file({ type: "data", data: p.data }, p.mediaType);
    case "file-url":
    case "image-url":
      return file({ type: "url", url: new URL(String(p.url)) }, image ? "image" : (p.mediaType ?? "application/octet-stream"));
    case "file-id":
    case "image-file-id":
      return typeof p.fileId === "string" ? p : file({ type: "reference", reference: p.fileId }, image ? "image" : "application/octet-stream");
    case "file-reference":
    case "image-file-reference":
      return file({ type: "reference", reference: p.providerReference }, image ? "image" : "application/octet-stream");
  }
  return p;
}

/** Whether a saved call or result is of a dynamic tool (MCP): Convex marks it in the part's options. */
export const isDynamic = (p: Fields): boolean => ((p.providerOptions as ProviderOptions | undefined)?.convexAgent as Fields | undefined)?.dynamic === true;
/** `p` with something of ours in its options, where Convex has it: `dynamic`, `inputSchemaInput` (`withInput`). */
export const marked = (p: Fields, mark: Fields): Fields => {
  const options = p.providerOptions as ProviderOptions | undefined;
  return { ...p, providerOptions: { ...options, convexAgent: { ...options?.convexAgent, ...mark } } };
};
/** The options of a saved part as the model gets them: without what is not for it (`isDynamic`). */
export function sentOptions(options: ProviderOptions | undefined): ProviderOptions | undefined {
  if (!options?.convexAgent) return options;
  const { convexAgent, ...others } = options;
  const { dynamic: _, inputSchemaInput: _i, toolMetadata: _m, toolMetadataEncoding: _e, ...rest } = convexAgent as Fields;
  const kept = Object.keys(rest).length ? { ...others, convexAgent: rest } : others;
  return Object.keys(kept).length ? (kept as ProviderOptions) : undefined;
}

export function modelPart(p: Fields): unknown {
  const own = (x: Fields) => defined({ type: p.type, providerOptions: sentOptions(p.providerOptions as ProviderOptions | undefined), providerMetadata: p.providerMetadata, ...x });
  switch (p.type) {
    case "text":
    case "reasoning":
      return own({ text: p.text });
    case "image":
      return own({ type: "file", data: isRecord(p.image) && !isBytes(p.image) ? p.image.reference : modelData(p.image), mediaType: p.mediaType ?? "image" });
    case "file":
      return own({ data: modelData(p.data), filename: p.filename, mediaType: p.mediaType });
    case "reasoning-file":
      return own({ data: p.url !== undefined ? { type: "url", url: new URL(String(p.url)) } : { type: "data", data: p.data }, mediaType: p.mediaType });
    case "redacted-reasoning":
      return own({ type: "reasoning", text: "", providerOptions: undefined, ...redacted(p) });
    case "tool-call":
      return own({ toolCallId: p.toolCallId, toolName: p.toolName, input: p.input, providerExecuted: p.providerExecuted });
    case "tool-result": {
      const output = p.output as ToolResultOutput;
      const value = output.type === "content" ? { type: "content", value: (output.value as Fields[]).map(modelContentPart) } : output;
      return own({ toolCallId: p.toolCallId, toolName: p.toolName, output: value, isError: p.isError });
    }
  }
  return p;
}
/** AI SDK 7 has no redacted reasoning: its data goes in the options of each provider. */
const redacted = (p: Fields): Fields => (p.providerOptions ? { providerOptions: Object.fromEntries(Object.entries(p.providerOptions).map(([k, x]) => [k, { ...(x as Fields), redactedData: p.data }])) } : {});

/** A message as the AI SDK takes it: URLs, `file` for `image`, today's names. */
export function toModelMessage(message: AnyMessage): ModelMessage {
  const m = storedMessage(message);
  return { ...m, content: typeof m.content === "string" ? m.content : (m.content as unknown as Fields[]).map(modelPart) } as ModelMessage;
}
/** The model messages of `docs`, without the empty ones. */
export const docsToModelMessages = (docs: MessageDoc[]): ModelMessage[] => docs.flatMap((d) => (d.message?.content.length ? [toModelMessage(d.message)] : []));

// ------------------------------------------------------------------------------------------------- what a doc says

export type MessageLike = { role: string; content: string | readonly { type: string; text?: unknown }[] };
const partsOf = (m: MessageLike) => (typeof m.content === "string" ? [] : m.content);

export const isTool = (m: MessageLike): boolean => m.role === "tool" || (m.role === "assistant" && partsOf(m).some((p) => p.type === "tool-call"));
export const joinText = (parts: readonly { type: string; text?: unknown }[]): string => parts.flatMap((p) => (p.type === "text" && p.text ? [String(p.text)] : [])).join(" ");
/** The text parts joined with a space; undefined for a tool message, and for an assistant's with none. */
export function extractText(m: MessageLike): string | undefined {
  if (m.role === "tool") return undefined;
  if (typeof m.content === "string") return m.content;
  return joinText(m.content) || (m.role === "assistant" ? undefined : "");
}
export const sorted = <T extends { order: number; stepOrder: number }>(messages: T[], order: "asc" | "desc" = "asc"): T[] =>
  [...messages].sort((a, b) => (a.order - b.order || a.stepOrder - b.stepOrder) * (order === "asc" ? 1 : -1));
/** The messages of each thread together and in order, the threads by where they first are in `messages`. */
export function sortedByThread<T extends { threadId: string; order: number; stepOrder: number }>(messages: T[]): T[] {
  return [...new Set(messages.map((m) => m.threadId))].flatMap((t) => sorted(messages.filter((m) => m.threadId === t)));
}

// --------------------------------------------------------------------------------------------------- Ember's parts

/** Ember's part for `p`; null when it has none (a file by its URL or bytes, a source, ...). */
function emberPart(p: Fields): MessagePart | null {
  const call = { toolCallId: String(p.toolCallId), toolName: String(p.toolName) };
  switch (p.type) {
    case "text":
    case "reasoning":
      return { type: p.type, text: String(p.text) };
    case "tool-call":
      return { type: "tool-call", ...call, args: p.input };
    case "tool-result": {
      const o = p.output as { type: string; value?: unknown; reason?: string };
      const denied = o.type === "execution-denied";
      return { type: "tool-result", ...call, result: denied ? (o.reason ?? "execution denied") : o.value, ...(denied || p.isError || o.type.startsWith("error-") ? { isError: true } : {}) };
    }
  }
  return null;
}
/** The stored part of an Ember part; `url` of a file of the app's storage. */
function fromEmberPart(p: MessagePart, url: (file: string) => string | null): Fields {
  switch (p.type) {
    case "tool-call":
      return { type: p.type, toolCallId: p.toolCallId, toolName: p.toolName, input: p.args, args: p.args };
    case "tool-result":
      return { type: p.type, toolCallId: p.toolCallId, toolName: p.toolName, output: { type: `${p.isError ? "error-" : ""}${typeof p.result === "string" ? "text" : "json"}`, value: p.result } };
    case "file":
      return defined({ type: p.type, data: url(p.file) ?? "", mediaType: p.mimeType, filename: p.filename });
  }
  return { ...p };
}

/**
 * What `parts` lack of a message's content. Each entry is about the part at `at` of the content: with `own`, a part
 * `parts` do not have; without, the fields that part has and Ember's does not. No text is there twice: an `output`
 * without its `value` has the result of Ember's part. `approvals`: the requests and decisions, each at its place once
 * the others are there. Apart, as an earlier release refuses to show a message that has one among its `parts`; that
 * release reads this one as if it had none, and keeps them when it changes something else of it.
 */
export type Overlay = { form?: "text" | "parts"; parts?: Array<{ at: number; own?: true; part: Fields }>; approvals?: Array<{ at: number; part: Fields }> };
const isApproval = (p: Fields) => String(p.type).startsWith("tool-approval-");

export const same = (a: unknown, b: unknown) => encodeJsonStable(a) === encodeJsonStable(b);
/** The form Convex gives a content of only one text: a string, but for the assistant's. */
const defaultForm = (role: string, content: readonly Fields[]) => (role === "system" || (role === "user" && content.length === 1 && content[0]!.type === "text") ? "text" : "parts");

/** A stored message as Ember's parts, and what they lack (undefined: nothing). */
export function splitContent(m: Message): { parts: MessagePart[]; overlay?: Overlay } {
  const all = (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content) as Fields[];
  const content = all.filter((p) => !isApproval(p));
  const approvals = all.flatMap((part, at) => (isApproval(part) ? [{ at, part }] : []));
  const parts: MessagePart[] = [];
  const over: NonNullable<Overlay["parts"]> = [];
  content.forEach((p, at) => {
    const part = emberPart(p);
    if (!part) return void over.push({ at, own: true, part: p });
    parts.push(part);
    const back = fromEmberPart(part, () => null);
    const extra = Object.fromEntries(Object.entries(p).filter(([k, x]) => !same(x, back[k])));
    if (extra.output) {
      const { value, ...rest } = extra.output as Fields;
      extra.output = value === undefined || same(value, (part as { result?: unknown }).result) ? rest : extra.output;
    }
    if (Object.keys(extra).length) over.push({ at, part: extra });
  });
  const form = typeof m.content === "string" ? "text" : "parts";
  const overlay: Overlay = { ...(form !== defaultForm(m.role, content) ? { form } : {}), ...(over.length ? { parts: over } : {}), ...(approvals.length ? { approvals } : {}) };
  return { parts, ...(Object.keys(overlay).length ? { overlay } : {}) };
}

/** `splitContent`'s way back. */
export function joinContent(role: string, parts: readonly MessagePart[], overlay: Overlay = {}, url: (file: string) => string | null): Message["content"] {
  const over = new Map(overlay.parts?.map((o) => [o.at, o]));
  const content: Fields[] = [];
  let next = 0;
  for (let at = 0; next < parts.length || over.get(at)?.own; at++) {
    const o = over.get(at);
    if (o?.own) {
      content.push(o.part);
      continue;
    }
    const part = parts[next++]!;
    const back = fromEmberPart(part, url);
    const output = o?.part.output as Fields | undefined;
    if (output && output.type !== "execution-denied" && !("value" in output)) back.output = { ...output, value: (back.output as Fields).value };
    else if (output) back.output = output;
    content.push({ ...back, ...o?.part, ...(output ? { output: back.output } : {}) });
  }
  const form = overlay.form ?? defaultForm(role, content);
  for (const { at, part } of overlay.approvals ?? []) content.splice(at, 0, part);
  return (form === "text" ? textOf(content as unknown as MessagePart[]) : content) as Message["content"];
}
