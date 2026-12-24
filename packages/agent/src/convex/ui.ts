// The docs of a thread as the AI SDK's UI messages, as `@convex-dev/agent` 0.7.14 shows them: a reply with its tool calls
// and their results is one message.
import { v, type PaginationOpts, type PaginationResult, type Validator } from "@freecorps/ember-server";
import type { UIMessage as AIUIMessage, UIDataTypes, UITools } from "ai";
import type { AgentComponent } from "./component.ts";
import { joinPart, requestOf, type UIPart } from "./chunks.ts";
import { listMessages, whenDone, type Out, type ReadsCtx } from "./client.ts";
import { base64, extractText, isDynamic, joinText, modelPart, sorted, storedMessage } from "./content.ts";
import { vMessageDoc, vMessageStatus, vPaginationResult, vSyncStreamsReturnValue, type MessageDoc, type MessageStatus, type ProviderMetadata, type SourcePart, type SyncStreamsReturnValue } from "./validators.ts";

type Fields = Record<string, unknown>;
export type UIStatus = "streaming" | MessageStatus;
export type UIMessage<METADATA = unknown, DATA_PARTS extends UIDataTypes = UIDataTypes, TOOLS extends UITools = UITools> = AIUIMessage<METADATA, DATA_PARTS, TOOLS> & {
  /** The same for a message while it streams and after. */
  key: string;
  order: number;
  stepOrder: number;
  status: UIStatus;
  agentName?: string | undefined;
  userId?: string | undefined;
  /** The text parts, joined with a space. */
  text: string;
  _creationTime: number;
  /** Of a reply written with `saveStreamDeltas`: the last stream its messages name. */
  stream?: MessageDoc["stream"];
};
type Doc<METADATA> = MessageDoc & { streaming?: boolean | undefined; metadata?: METADATA | undefined };

const defined = (x: Fields): Fields => Object.fromEntries(Object.entries(x).filter(([, y]) => y !== undefined));

/**
 * The docs of each UI message. A reply goes on over its tool calls and their results; after a failure, a retry is new. What
 * a stream still says is a message of its own, for the hooks to put the stream in its place (and join the two again).
 */
function grouped<D extends MessageDoc>(docs: D[]): D[][] {
  const groups: D[][] = [];
  const starts = new Set(docs.flatMap((d) => (d.stream?.live ? [d.stream.streamId.split("_").at(-1)] : [])));
  let reply: D[] | undefined;
  for (const d of sorted(docs)) {
    const role = d.message?.role;
    if (!role) continue;
    const last = reply?.at(-1);
    const isReply = role === "assistant" || role === "tool";
    if (reply && last && isReply && !starts.has(d._id.split("_").at(-1)) && last.order === d.order && (last.status !== "failed" || role === "tool")) reply.push(d);
    else groups.push((reply = [d]));
    if (!isReply || (role === "assistant" && !d.tool)) reply = undefined;
  }
  return groups;
}

// ---------------------------------------------------------------------------------------------------------- parts

const own = (p: Fields) => (p.providerOptions ?? p.providerMetadata) as ProviderMetadata | undefined;

/** Where a browser gets a file: its URL, or its bytes in one. */
function fileUrl(x: unknown, mediaType: unknown): string {
  if (x instanceof URL) return x.toString();
  if (typeof x === "string") return /^[a-z][a-z\d+.-]*:/i.test(x) ? x : `data:${mediaType};base64,${x}`;
  return `data:${mediaType};base64,${base64(x as Uint8Array)}`;
}

function filePart(p: Fields): UIPart {
  const at = p.data as Fields | string | Uint8Array | URL;
  const mediaType = p.mediaType ?? "application/octet-stream";
  const shown = { type: "file", mediaType, filename: p.filename, providerMetadata: p.providerOptions };
  // A provider's file has no URL: a stored reference, or the bare one an image gives.
  if (typeof at !== "string" && !(at instanceof URL) && !(at instanceof Uint8Array)) return { ...shown, url: "", providerReference: at.type === "reference" ? at.reference : at };
  return { ...shown, url: fileUrl(at, mediaType) };
}

const sourcePart = (s: SourcePart | NonNullable<MessageDoc["sources"]>[number]): UIPart =>
  s.sourceType === "url"
    ? { type: "source-url", url: s.url, sourceId: s.id, providerMetadata: s.providerMetadata, title: s.title }
    : { type: "source-document", mediaType: s.mediaType, sourceId: s.id, title: s.title, filename: s.filename, providerMetadata: s.providerMetadata };

/** The type of a call's or a result's part, from the saved one. */
const typeOf = (p: Fields): UIPart => (isDynamic(p) ? { type: "dynamic-tool", toolName: p.toolName } : { type: `tool-${p.toolName}` });
/** A part that says no more of its call than an approval does: not its tool, and a decision not even its id. */
const ofApproval = (toolCallId: unknown, state: string, approval: Fields): UIPart => ({ type: "dynamic-tool", toolName: "", toolCallId, state, approval });

function resultPart(p: Fields, kind: UIPart, providerMetadata: unknown): UIPart {
  const { type, value, reason } = p.output as { type: string; value?: unknown; reason?: string };
  const part = { ...kind, toolCallId: p.toolCallId };
  if (type === "execution-denied") return { ...part, state: "output-denied", approval: defined({ id: "", approved: false, reason }) };
  const out = { ...part, output: value, ...(providerMetadata ? { resultProviderMetadata: providerMetadata } : {}) };
  if (!p.isError && !type.startsWith("error-")) return { ...out, state: "output-available" };
  const json = type === "error-json" && typeof value !== "string";
  return { ...out, state: "output-error", errorText: json ? JSON.stringify(value, (_, x: unknown) => (typeof x === "bigint" ? String(x) : x)) : String(value) };
}

/** Adds to `out` the parts of one doc. */
function addParts(out: UIPart[], d: Doc<unknown>, text: string) {
  const state = d.streaming ? "streaming" : "done";
  const m = storedMessage(d.message!);
  const content = (typeof m.content === "string" ? [] : m.content) as Fields[];
  // A doc whose parts have no metadata shows its own on each; else each part shows its own only, so that a signature
  // never lands on another part.
  const some = content.some(own);
  const metadata = (p?: Fields) => {
    const providerMetadata = some ? p && own(p) : d.providerMetadata;
    return providerMetadata ? { providerMetadata } : {};
  };
  const isReply = m.role === "assistant" || m.role === "tool";
  if (isReply && d.reasoning && !content.some((p) => p.type === "reasoning" || p.type === "redacted-reasoning")) out.push({ type: "reasoning", text: d.reasoning, state, ...metadata() });
  if (m.role === "system" || (text && !content.length)) out.push({ type: "text", text, state, ...metadata() });
  const decided = new Set(content.flatMap((p) => (p.type === "tool-approval-response" ? [p.approvalId] : [])));
  for (const stored of content) {
    const p = modelPart(stored) as Fields;
    switch (p.type) {
      case "text":
        out.push({ type: "text", text: p.text, state, ...metadata(p), ...(isReply && stored.citations ? { citations: stored.citations } : {}) });
        break;
      case "reasoning":
        out.push({ type: "reasoning", text: p.text, state, ...metadata(p) });
        break;
      case "file":
        out.push(filePart(p));
        break;
      case "reasoning-file":
        out.push({ type: "reasoning-file", mediaType: p.mediaType, url: fileUrl(stored.url ?? stored.data, p.mediaType), providerMetadata: p.providerOptions });
        break;
      case "custom":
        out.push({ type: "custom", kind: p.kind, providerMetadata: p.providerOptions });
        break;
      case "source":
        out.push(sourcePart(stored as SourcePart));
        break;
      case "tool-call": {
        const mine = d.streaming ? own(p) : metadata(p).providerMetadata;
        out.push({ type: "step-start" });
        out.push({ ...typeOf(stored), title: stored.title, toolMetadata: stored.toolMetadata, toolCallId: p.toolCallId, input: p.input, providerExecuted: p.providerExecuted, state: d.streaming ? "input-streaming" : "input-available", callProviderMetadata: mine });
        break;
      }
      case "tool-result":
        joinPart(out, resultPart(p, typeOf(stored), metadata(p).providerMetadata), decided);
        break;
      case "tool-approval-request":
        joinPart(out, ofApproval(p.toolCallId, "approval-requested", requestOf(p)));
        break;
      case "tool-approval-response":
        joinPart(out, ofApproval("", p.approved ? "approval-responded" : "output-denied", defined({ id: p.approvalId, approved: p.approved, reason: p.reason })));
    }
  }
  if (isReply) for (const s of d.sources ?? []) out.push(sourcePart(s));
}

// ------------------------------------------------------------------------------------------------------- messages

/** The UI messages of `docs`, in any order. They have no model, provider nor usage. */
export function toUIMessages<METADATA = unknown, DATA_PARTS extends UIDataTypes = UIDataTypes, TOOLS extends UITools = UITools>(docs: Doc<METADATA>[]): UIMessage<METADATA, DATA_PARTS, TOOLS>[] {
  return grouped(docs).map((group) => {
    const first = group[0]!;
    const last = group.at(-1)!;
    const parts: UIPart[] = [];
    let text = "";
    for (const d of group) addParts(parts, d, (text = extractText(d.message!) || d.text || ""));
    const role = first.message!.role === "tool" ? "assistant" : first.message!.role;
    return defined({
      id: first._id,
      _creationTime: first._creationTime,
      order: first.order,
      stepOrder: first.stepOrder,
      status: last.streaming ? "streaming" : last.status,
      key: `${first.threadId}-${first.order}-${first.stepOrder}`,
      text: role === "assistant" ? joinText(parts as Array<{ type: string }>) : text,
      role,
      agentName: role === "user" ? undefined : first.agentName,
      userId: first.userId,
      parts: parts.map(defined),
      metadata: group.find((d) => d.metadata)?.metadata,
      stream: group.findLast((d) => d.stream)?.stream,
    }) as unknown as UIMessage<METADATA, DATA_PARTS, TOOLS>;
  });
}

/** `listMessages` as UI messages. A page can end between a call and its result: each side is then in its own page. */
export function listUIMessages<Ctx extends ReadsCtx>(ctx: Ctx, component: AgentComponent, args: { threadId: string; paginationOpts: PaginationOpts }): Out<Ctx, PaginationResult<UIMessage>> {
  return whenDone<Ctx, PaginationResult<MessageDoc>, PaginationResult<UIMessage>>(listMessages(ctx, component, args), (r) => ({ ...r, page: toUIMessages(r.page) }));
}

// ----------------------------------------------------------------------------------------------------------- returns

/** The `returns` of a query for `useThreadMessages`: `listMessages`, with `streams` from `syncStreams`. */
export const vStreamMessagesReturnValue = v.object({ ...vPaginationResult(vMessageDoc).fields, streams: vSyncStreamsReturnValue });
// The parts and the metadata depend on the app's tools and data: they are not checked, but typed.
const vUIMessage = v.object({
  id: v.string(),
  role: v.union(v.literal("system"), v.literal("user"), v.literal("assistant")),
  parts: v.array(v.any()),
  metadata: v.optional(v.any()),
  key: v.string(),
  order: v.number(),
  stepOrder: v.number(),
  status: v.union(v.literal("streaming"), vMessageStatus),
  agentName: v.optional(v.string()),
  userId: v.optional(v.string()),
  text: v.string(),
  _creationTime: v.number(),
  stream: vMessageDoc.fields.stream,
});
/** The `returns` of a query for `useUIMessages`: `listUIMessages`, with `streams` from `syncStreams`. */
export const vStreamUIMessagesReturnValue = v.object({ ...vPaginationResult(vUIMessage).fields, streams: vSyncStreamsReturnValue }) as unknown as Validator<PaginationResult<UIMessage> & { streams?: SyncStreamsReturnValue }>;
