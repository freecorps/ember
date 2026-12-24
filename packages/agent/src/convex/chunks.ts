// What a stream carries, the AI SDK's `UIMessageChunk`s, made into the parts of a UI message, as its `readUIMessageStream`
// and `@convex-dev/agent` 0.7.14 make them. The hooks, `deriveUIMessagesFromDeltas` and the component, which keeps what a
// reply that was cut had said, all read a stream with this. No `ai` here: it goes to browsers.
import type { UIMessageChunk } from "ai";

type Fields = Record<string, unknown>;
export type UIPart = Fields & { type: string };
/** The parts so far, and what a later chunk needs to go on from them. */
export type Reduced = {
  parts: UIPart[];
  /** The part each open text or reasoning goes in, by `kind:id`. */
  open: Record<string, number>;
  metadata?: unknown;
};
export const NOTHING: Reduced = { parts: [], open: {} };

/** `parts` with what follows in the same text, reasoning or tool input joined, to save and send less. */
export function compressUIMessageChunks(parts: UIMessageChunk[]): UIMessageChunk[] {
  const out: UIMessageChunk[] = [];
  for (const p of parts) {
    const last = out.at(-1);
    if ((p.type === "text-delta" || p.type === "reasoning-delta") && last?.type === p.type && last.id === p.id) out[out.length - 1] = { ...last, ...p, delta: last.delta + p.delta };
    else if (p.type === "tool-input-delta" && last?.type === p.type && last.toolCallId === p.toolCallId) out[out.length - 1] = { ...last, inputTextDelta: last.inputTextDelta + p.inputTextDelta };
    else out.push(p);
  }
  return out;
}

/** The value the start of a JSON text says so far; undefined when that is nothing. */
export function partialJson(text: string): unknown {
  const parse = (s: string): { value: unknown } | undefined => {
    try {
      return { value: JSON.parse(s) as unknown };
    } catch {
      return undefined;
    }
  };
  const whole = parse(text);
  if (whole) return whole.value;
  let closers = "";
  let inString = false;
  let end = text.length; // without an escape that is not whole
  // Where the text can be cut to leave whole values: before a comma, or after what opens an object or an array.
  let cut: { at: number; closers: string } | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === "\\") {
        const next = i + (text[i + 1] === "u" ? 6 : 2);
        if (next > text.length) end = i;
        i = next - 1;
      } else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") cut = { at: i + 1, closers: (closers = (c === "{" ? "}" : "]") + closers) };
    else if (c === "}" || c === "]") closers = closers.slice(1);
    else if (c === ",") cut = { at: i, closers };
  }
  const closed = inString ? `${text.slice(0, end)}"` : text.replace(/(?<=^|[\s,:[])(?:t|tr|tru|f|fa|fal|fals|n|nu|nul)$/, (x) => ["true", "false", "null"].find((w) => w.startsWith(x))!).replace(/(?<=\d)(?:\.|[eE][-+]?)$/, "");
  return (parse(closed + closers) ?? (cut && parse(text.slice(0, cut.at) + cut.closers)))?.value;
}

const isRecord = (x: unknown): x is Fields => typeof x === "object" && x !== null && !Array.isArray(x);
const defined = (x: Fields): Fields => Object.fromEntries(Object.entries(x).filter(([, y]) => y !== undefined));
/** Message metadata as the AI SDK merges it: records at any depth. */
function merged(a: unknown, b: unknown): unknown {
  if (!isRecord(a) || !isRecord(b)) return b;
  const out: Fields = { ...a };
  for (const [k, x] of Object.entries(b)) if (x !== undefined && k !== "__proto__") out[k] = merged(out[k], x);
  return out;
}

export const isToolPart = (p: { type: string }): boolean => p.type === "dynamic-tool" || p.type.startsWith("tool-");
export const toolNameOf = (p: Fields): string => (p.type === "dynamic-tool" ? String(p.toolName) : String(p.type).slice(5));

/** How far a tool call has got: its state only goes forward, and a result ends it. */
const STAGE: Record<string, number> = { "input-streaming": 0, "input-available": 1, "approval-requested": 2, "approval-responded": 3, "output-denied": 4, "output-available": 5, "output-error": 5 };
const stageOf = (p: Fields) => STAGE[String(p.state)] ?? 0;
type Approval = Fields & { id: string };
/**
 * The part that `p`, which says more of a tool call, belongs to: the one with its approval, else of those of its call
 * without a result the last one that was decided in its message (`beside`: approval ids), the last that does not wait
 * for the user, or the last. A page may hold a request without its call, whose tool it does not say, and a decision without
 * its request, known by the approval's id alone. -1: none.
 */
export function ownerOf(parts: readonly UIPart[], p: UIPart, beside?: ReadonlySet<unknown>): number {
  const approvalOf = (x: UIPart) => (x.approval as Approval | undefined)?.id;
  const id = approvalOf(p);
  const at = id ? parts.findIndex((x) => isToolPart(x) && approvalOf(x) === id) : -1;
  if (at >= 0 || !p.toolCallId) return at;
  const open = parts.flatMap((x, i) => (isToolPart(x) && x.toolCallId === p.toolCallId && (!toolNameOf(p) || toolNameOf(x) === toolNameOf(p)) && stageOf(x) < 5 ? [i] : []));
  return open.findLast((i) => beside?.has(approvalOf(parts[i]!))) ?? open.findLast((i) => parts[i]!.state !== "approval-requested") ?? open.at(-1) ?? -1;
}
/** Adds `p` to `parts`: laid over the part it belongs to, which keeps what it is, its approval's id and the later state. */
export function joinPart(parts: UIPart[], p: UIPart, beside?: ReadonlySet<unknown>): void {
  const i = ownerOf(parts, p, beside);
  if (i < 0) return void parts.push(p);
  const owner = parts[i]!;
  const { type: _, toolName: _n, toolCallId: _c, state, approval, ...rest } = p;
  const answer = approval as Approval | undefined;
  const asked = owner.approval as Approval | undefined;
  parts[i] = { ...owner, ...defined(rest), ...(stageOf(p) >= stageOf(owner) ? { state } : {}), ...(answer ? { approval: { ...asked, ...defined(answer), id: asked?.id ?? answer.id } } : {}) };
}

/** What a UI part says of a request, from the chunk or the saved part. */
export const requestOf = (p: Fields): Approval => defined({ id: p.approvalId, inputSchemaInput: p.inputSchemaInput, requestReason: p.reason, isAutomatic: p.isAutomatic, signature: p.signature }) as Approval;

/** What `chunks` add to `before`, which stays as it is. One that says nothing here (a part it goes on is not there) is skipped. */
export function reduceChunks(before: Reduced, chunks: readonly unknown[]): Reduced {
  if (!chunks.length) return before;
  const parts = [...before.parts];
  const open = { ...before.open };
  /** The calls whose input is JSON that has grown: read once, at the end. */
  const partial = new Set<unknown>();
  let metadata = before.metadata;
  const change = (i: number, x: Fields) => void (parts[i] = { ...parts[i]!, ...defined(x) });
  // A model may use an id again: the call is the last one with it.
  const callAt = (id: unknown) => parts.findLastIndex((p) => isToolPart(p) && p.toolCallId === id);
  const push = (x: Fields) => parts.push(defined(x) as UIPart);
  for (const chunk of chunks) {
    if (!isRecord(chunk) || typeof chunk.type !== "string") continue;
    const { type, id, toolCallId, providerMetadata } = chunk;
    const call = callAt(toolCallId);
    const [kind, what] = /^(text|reasoning)-(start|delta|end)$/.exec(chunk.type)?.slice(1) ?? [];
    if (kind) {
      const key = `${kind}:${String(id)}`;
      const at = open[key];
      if (what === "start") open[key] = push({ type: kind, id: kind === "reasoning" ? id : undefined, text: "", state: "streaming", providerMetadata }) - 1;
      else if (at === undefined) console.warn(`agent: a stream's ${chunk.type} of ${kind} ${String(id)}, which did not start, is skipped`);
      else if (what === "delta") change(at, { text: String(parts[at]!.text) + String(chunk.delta ?? ""), providerMetadata });
      else {
        change(at, { state: "done", citations: chunk.citations, providerMetadata });
        delete open[key];
      }
      continue;
    }
    const tool = { type: chunk.dynamic === true ? "dynamic-tool" : `tool-${String(chunk.toolName)}`, toolName: chunk.dynamic === true ? chunk.toolName : undefined, toolCallId };
    const about = { providerExecuted: chunk.providerExecuted, title: chunk.title, toolMetadata: chunk.toolMetadata };
    switch (type) {
      case "tool-input-start":
        push({ ...tool, state: "input-streaming", ...about, callProviderMetadata: providerMetadata, inputEncoding: chunk.inputEncoding });
        break;
      case "tool-input-delta": {
        if (call < 0) break;
        const rawInput = String(parts[call]!.rawInput ?? "") + String(chunk.inputTextDelta ?? "");
        const isText = parts[call]!.inputEncoding === "text";
        change(call, { rawInput, input: isText ? rawInput : undefined });
        if (!isText) partial.add(toolCallId);
        break;
      }
      case "tool-input-available":
      case "tool-input-error": {
        const error = type === "tool-input-error";
        // An id whose input is whole already is of a call before this one.
        const i = call >= 0 && parts[call]!.state === "input-streaming" ? call : push(tool) - 1;
        const { input: _, rawInput: _r, inputEncoding: _i, ...rest } = parts[i]!;
        parts[i] = rest as UIPart;
        change(i, { state: error ? "output-error" : "input-available", input: chunk.input, ...about, ...(error ? { errorText: chunk.errorText, resultProviderMetadata: providerMetadata } : { callProviderMetadata: providerMetadata }) });
        partial.delete(toolCallId);
        break;
      }
      case "tool-output-available":
      case "tool-output-error": {
        if (call < 0) break;
        const { output: _, errorText: _e, preliminary: _p, ...rest } = parts[call]!;
        parts[call] = rest as UIPart;
        change(call, type === "tool-output-error" ? { state: "output-error", errorText: chunk.errorText } : { state: "output-available", output: chunk.output, preliminary: chunk.preliminary });
        change(call, { providerExecuted: chunk.providerExecuted, toolMetadata: chunk.toolMetadata, resultProviderMetadata: providerMetadata });
        break;
      }
      case "tool-approval-request":
        if (call >= 0) change(call, { state: "approval-requested", approval: requestOf(chunk) });
        break;
      case "tool-approval-response": {
        const i = parts.findIndex((p) => isToolPart(p) && (p.approval as Approval | undefined)?.id === chunk.approvalId);
        if (i >= 0) change(i, { state: "approval-responded", approval: { ...(parts[i]!.approval as Approval), ...defined({ approved: chunk.approved, reason: chunk.reason }) }, providerExecuted: chunk.providerExecuted });
        break;
      }
      case "tool-output-denied":
        if (call >= 0) change(call, { state: "output-denied", approval: { id: "", ...(parts[call]!.approval as Approval | undefined), approved: false } });
        break;
      case "start-step":
        push({ type: "step-start" });
        break;
      case "finish-step":
        for (const k of Object.keys(open)) delete open[k];
        break;
      case "source-url":
      case "source-document":
      case "file":
      case "reasoning-file":
      case "custom":
        push(chunk);
        break;
      case "start":
      case "finish":
      case "message-metadata":
        if (chunk.messageMetadata != null) metadata = merged(metadata, chunk.messageMetadata);
        break;
      default: {
        if (!chunk.type.startsWith("data-") || chunk.transient === true) break;
        const i = id === undefined ? -1 : parts.findIndex((p) => p.type === type && p.id === id);
        if (i < 0) push({ type, id, data: chunk.data });
        else change(i, { data: chunk.data });
      }
    }
  }
  for (const id of partial) change(callAt(id), { input: partialJson(String(parts[callAt(id)]!.rawInput)) });
  return { parts, open, ...(metadata !== undefined ? { metadata } : {}) };
}

// ------------------------------------------------------------------------------------------------- to stored messages

type Said = { role: "assistant" | "tool"; content: Fields[]; sources?: Fields[] };
const options = (metadata: unknown, more?: Fields) => (metadata || more ? { providerOptions: { ...(metadata as Fields | undefined), ...more } } : {});

/**
 * The messages the parts of a stream stand for, as the saves of its steps would write them: for each step the assistant's,
 * then one per result of a tool and per answer to a request. A call whose input did not come whole is left out.
 */
export function messagesOf(parts: readonly UIPart[]): Said[] {
  const steps: UIPart[][] = [[]];
  for (const p of parts) {
    if (p.type === "step-start") steps.push([]);
    else steps.at(-1)!.push(p);
  }
  return steps.flatMap((step): Said[] => {
    const content: Fields[] = [];
    const sources: Fields[] = [];
    const results: Said[] = [];
    for (const p of step) {
      const meta = options(p.providerMetadata);
      if (p.type === "text") content.push({ type: "text", text: p.text, ...(p.citations ? { citations: p.citations } : {}), ...meta });
      else if (p.type === "reasoning") content.push({ type: "reasoning", text: p.text, ...meta });
      else if (p.type === "file") content.push(defined({ type: "file", data: p.url, mediaType: p.mediaType, filename: p.filename, ...meta }));
      else if (p.type === "reasoning-file") content.push({ type: "reasoning-file", url: p.url, mediaType: p.mediaType, ...meta });
      else if (p.type === "custom") content.push({ type: "custom", kind: p.kind, ...meta });
      else if (p.type === "source-url") sources.push(defined({ type: "source", sourceType: "url", id: p.sourceId, url: p.url, title: p.title, providerMetadata: p.providerMetadata }));
      else if (p.type === "source-document") sources.push(defined({ type: "source", sourceType: "document", id: p.sourceId, mediaType: p.mediaType, title: p.title, filename: p.filename, providerMetadata: p.providerMetadata }));
      else if (isToolPart(p) && p.state !== "input-streaming") {
        const mark = p.type === "dynamic-tool" ? { convexAgent: { dynamic: true } } : undefined;
        const by = { toolCallId: p.toolCallId, toolName: toolNameOf(p) };
        content.push(defined({ type: "tool-call", ...by, input: p.input ?? {}, providerExecuted: p.providerExecuted, title: p.title, toolMetadata: p.toolMetadata, ...options(p.callProviderMetadata, mark) }));
        const { id, approved, reason, requestReason, isAutomatic, signature, inputSchemaInput } = (p.approval ?? {}) as Partial<Approval>;
        if (id) content.push(defined({ type: "tool-approval-request", approvalId: id, toolCallId: p.toolCallId, isAutomatic, signature, reason: requestReason, inputSchemaInput }));
        if (id && approved !== undefined) results.push({ role: "tool", content: [defined({ type: "tool-approval-response", approvalId: id, approved, reason, providerExecuted: p.providerExecuted })] });
        if (approved === false && !p.providerExecuted) results.push({ role: "tool", content: [{ type: "tool-result", ...by, output: defined({ type: "execution-denied", reason }) }] });
        // A preliminary result is a tool's that still runs.
        if ((p.state !== "output-available" && p.state !== "output-error") || p.preliminary) continue;
        const value = p.output ?? null;
        const output = p.state === "output-error" ? { type: "error-text", value: String(p.errorText) } : typeof value === "string" ? { type: "text", value } : { type: "json", value };
        const result = { type: "tool-result", ...by, output, ...options(p.resultProviderMetadata, mark) };
        if (p.providerExecuted) content.push(result);
        else results.push({ role: "tool", content: [result] });
      }
    }
    return [...(content.length || sources.length ? [{ role: "assistant" as const, content, ...(sources.length ? { sources } : {}) }] : []), ...results];
  });
}
