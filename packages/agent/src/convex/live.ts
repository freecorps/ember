// What the hooks of `/convex/react` show of the replies being written. They read the saved messages and the streams by
// queries of their own, and a stream is deleted by the save that ends it: `advance` decides, from whatever each of them
// says now, what a stream still says that no message does, so that a reply is never gone, twice, or shorter than it was,
// also while one query is behind the other (each is answered on its own after a reconnect). No React and no `ai` here.
import { joinText, sorted } from "./content.ts";
import { isToolPart, joinPart, messagesOf, NOTHING, ownerOf, reduceChunks, type Reduced, type UIPart } from "./chunks.ts";
import type { UIMessage } from "./ui.ts";
import type { Message, MessageDoc, StreamDelta, StreamMessage } from "./validators.ts";

type Placed = { order: number; stepOrder: number };
/** What is read of a saved message, a doc or a UI message. */
export type LiveRow = Placed & { status: string; role?: string; message?: { role: string } | undefined; text?: string | undefined; stream?: MessageDoc["stream"] };
export type LiveStream = {
  info: StreamMessage;
  /** The end of what was received, and the one asked from: it follows behind, since a new one is a new subscription. */
  cursor: number;
  asked: number;
  /** How many deltas came since `asked`. */
  since: number;
  said: Reduced;
  /** Whether all it had said, when it was first asked for, came: before that the messages say more. */
  ready: boolean;
  /** Whether a message named it as being written. */
  seen: boolean;
  /** While it was listed, a message that names no stream was being written in its order. */
  open: boolean;
  /** The listing does not have it any more. */
  gone: boolean;
  /** Listed still, but a finished message, of those that name no stream, has all it says: the listing is behind. */
  over: boolean;
  createdAt: number;
};
export type LiveState = { key: string | undefined; listed: StreamMessage[] | undefined; streams: { readonly [id: string]: LiveStream } };
export const nothingLive = (key: string | undefined): LiveState => ({ key, listed: undefined, streams: {} });

/** How many deltas are received before the next ones are asked from their end; a page that was cut asks at once. */
const ASK_AGAIN = 32;
export const cursorsOf = (s: LiveState) => Object.values(s.streams).map(({ info, asked }) => ({ streamId: info.streamId, cursor: asked }));

/** Whether the saved messages have all that a stream said. */
function isOver(info: StreamMessage, marks: Array<Placed & { streamId: string; live: boolean }>): boolean {
  const mine = marks.filter((m) => m.streamId === info.streamId);
  // One page of them may be behind another: all that name it have to say so.
  if (mine.length) return mine.every((m) => !m.live);
  // Its messages go on in a later reply to the same prompt, which names its own stream.
  return marks.some((m) => m.order === info.order && !m.live && m.streamId > info.streamId);
}

const isOpen = (r: LiveRow) => r.status === "pending" || r.status === "streaming";
/**
 * Whether these rows, of messages that do not name their streams, are a reply that is over: a save opens the next step's
 * row as it writes one, and one that is asked again ends the one before it as failed.
 */
const areOver = (rows: LiveRow[]) => rows.some((r) => !r.stream) && (!rows.some(isOpen) || rows.some((r) => r.status === "failed"));

/**
 * `s` with what the queries say now: `listed` the streams, `answer` what the ones of `cursorsOf(s)` said. `s` itself when
 * nothing is new. Without `rows`, for a reader of the streams alone, one goes as soon as it ends.
 */
export function advance(s: LiveState, now: { listed?: StreamMessage[] | undefined; answer?: { deltas: StreamDelta[]; more?: boolean | undefined } | undefined; rows?: readonly LiveRow[] | undefined; at: number }): LiveState {
  const listed = now.listed ?? s.listed;
  if (!listed) return s;
  const { rows = [] } = now;
  const marks = rows.flatMap((r) => (r.stream ? [{ order: r.order, stepOrder: r.stepOrder, ...r.stream }] : []));
  const infos = new Map(listed.map((x) => [x.streamId, x]));
  const streams: Record<string, LiveStream> = {};
  for (const id of new Set([...Object.keys(s.streams), ...infos.keys()])) {
    const before = s.streams[id];
    const info = infos.get(id) ?? before!.info;
    if (isOver(info, marks)) continue;
    const marked = marks.some((m) => m.streamId === id);
    const next: LiveStream = { ...(before ?? { cursor: 0, asked: 0, since: 0, said: NOTHING, ready: false, seen: false, open: false, over: false, createdAt: now.at }), info: before?.info.stepOrder === info.stepOrder ? before.info : info, gone: !infos.has(id) };
    next.seen ||= marked;
    const mine = rows.filter((r) => r.order === info.order);
    // Of one that went on after another, a UI message begins where that one did: then all of the order says it.
    const placed = mine.filter((r) => r.stepOrder >= info.stepOrder);
    next.open ||= !next.gone && mine.some(isOpen);
    // A stream that ended while the messages still show it as being written: they are behind. When they showed it and do
    // not any more it was deleted, and when they do not name streams at all, the ones in its place say whether it is over.
    if (next.gone && (!now.rows || (!marked && (next.seen || areOver(placed.length ? placed : next.open ? mine : []))))) continue;
    if (before && now.answer) {
      const parts: unknown[] = [];
      for (const d of now.answer.deltas) {
        if (d.streamId !== id || d.start !== next.cursor) continue;
        parts.push(...d.parts);
        next.cursor = d.end;
        next.since++;
      }
      next.said = reduceChunks(next.said, parts);
      // An answer without any is also what a stream that ended gives, whose messages may be here already.
      if (parts.length && !now.answer.more) next.ready = true;
      if (next.cursor > next.asked && (now.answer.more || next.since >= ASK_AGAIN)) Object.assign(next, { asked: next.cursor, since: 0 });
    }
    const text = next.open && !placed.length && !mine.some((r) => r.stream || isOpen(r)) ? joinText(next.said.parts) : "";
    next.over = text !== "" && mine.some((r) => r.status === "success" && (r.role ?? r.message?.role) === "assistant" && r.text?.endsWith(text));
    streams[id] = before && (Object.keys(next) as Array<keyof LiveStream>).every((k) => next[k] === before[k]) ? before : next;
  }
  const ids = Object.keys(streams);
  const same = ids.length === Object.keys(s.streams).length && ids.every((id) => streams[id] === s.streams[id]);
  return same && listed === s.listed ? s : { ...s, listed, streams: same ? s.streams : streams };
}

/**
 * The streams that ended and that no message ever named: the messages are behind, or the app's query leaves its reply out.
 * The hooks wait `HOLD_MS` for them, then `forget`.
 */
export const heldOf = (s: LiveState): string[] => Object.keys(s.streams).filter((id) => s.streams[id]!.gone && !s.streams[id]!.seen);
export const HOLD_MS = 5000;
export const forget = (s: LiveState, ids: string[]): LiveState => ({ ...s, streams: Object.fromEntries(Object.entries(s.streams).filter(([id]) => !ids.includes(id))) });

const messages = new WeakMap<LiveStream, UIMessage>();
/** What a stream says so far, as `@convex-dev/agent` shows it. The same object while it says no more. */
export function liveMessage(threadId: string, s: LiveStream): UIMessage {
  const made = messages.get(s);
  if (made) return made;
  const message = uiMessageOf(threadId, s.info, s.said, s.createdAt);
  messages.set(s, message);
  return message;
}
export function uiMessageOf(threadId: string, info: StreamMessage, said: Reduced, createdAt: number): UIMessage {
  return {
    id: `stream:${info.streamId}`,
    key: `${threadId}-${info.order}-${info.stepOrder}`,
    order: info.order,
    stepOrder: info.stepOrder,
    status: "streaming",
    ...(info.agentName !== undefined ? { agentName: info.agentName } : {}),
    text: joinText(said.parts),
    _creationTime: createdAt,
    role: "assistant",
    parts: said.parts as unknown as UIMessage["parts"],
    ...(said.metadata !== undefined ? { metadata: said.metadata } : {}),
    stream: { streamId: info.streamId, live: true },
  };
}
export type StreamedDoc = MessageDoc & { streaming: boolean };
/** The same as message docs, one per message its saves will write. */
export function liveDocs(threadId: string, m: UIMessage, info: StreamMessage): StreamedDoc[] {
  const said = messagesOf(m.parts as unknown as UIPart[]);
  // Nothing yet, but its row is not shown beside it.
  return (said.length ? said : [{ role: "assistant" as const, content: [], sources: undefined }]).map(({ role, content, sources }, i) => {
    const tool = role === "tool" || content.some((p) => p.type === "tool-call");
    const reasoning = content.filter((p) => p.type === "reasoning").map((p) => p.text).join("");
    const { model, provider, agentName, userId } = info;
    return Object.fromEntries(
      Object.entries({
        _id: `${m.id}-${i}`,
        id: m.id,
        _creationTime: m._creationTime,
        threadId,
        order: m.order,
        stepOrder: m.stepOrder + i,
        status: "pending",
        streaming: true,
        message: { role, content } as unknown as Message,
        tool,
        text: role === "tool" ? undefined : joinText(content as UIPart[]) || undefined,
        reasoning: reasoning || undefined,
        sources,
        agentName,
        userId,
        model,
        provider,
        finishReason: tool ? "tool-calls" : "stop",
        stream: m.stream,
      }).filter(([, x]) => x !== undefined),
    ) as unknown as StreamedDoc;
  });
}

/** The streams to show, in order, once they are ready. */
export const shownOf = (s: LiveState, o: { startOrder?: number | undefined; skipStreamIds?: readonly string[] | undefined } = {}): LiveStream[] =>
  Object.values(s.streams)
    .filter(({ info, ready, over }) => ready && !over && info.order >= (o.startOrder ?? 0) && !o.skipStreamIds?.includes(info.streamId))
    .sort((a, b) => a.info.order - b.info.order || a.info.stepOrder - b.info.stepOrder);
type Saved = Placed & { stream?: MessageDoc["stream"]; message?: { role: string } | undefined; parts?: readonly { type: string }[] };
/** Of a row that begins with results, those: a tool message, or the UI message of a page that begins with one. */
function resultsOf<R extends Saved>(r: R): R | undefined {
  if (!r.parts) return r.message?.role === "tool" ? r : undefined;
  const end = r.parts.findIndex((p) => !isToolPart(p as UIPart));
  return end === 0 || !r.parts.length ? undefined : end < 0 ? r : { ...r, parts: r.parts.slice(0, end), text: "" };
}
/**
 * The saved messages that no shown stream says: one says its order from its start on, but for what another ended with,
 * and for results before its first message: they took its place, and the listing, which is behind, has it there yet.
 */
export function withoutStreamed<R extends Saved>(rows: readonly R[], streams: readonly StreamMessage[]): R[] {
  const from = new Map<number, number>();
  const shown = new Set(streams.map((s) => s.streamId));
  for (const s of streams) from.set(s.order, Math.min(s.stepOrder, from.get(s.order) ?? Infinity));
  const isBefore = (r: R) => r.stepOrder < (from.get(r.order) ?? Infinity);
  const first = new Map<number, number>();
  for (const r of rows) if (!isBefore(r) && resultsOf(r) !== r) first.set(r.order, Math.min(r.stepOrder, first.get(r.order) ?? Infinity));
  return rows.flatMap((r) => {
    if (isBefore(r) || (r.stream?.live === false && !shown.has(r.stream.streamId))) return [r];
    return r.stepOrder <= (first.get(r.order) ?? Infinity) ? (resultsOf(r) ?? []) : [];
  });
}

/** Joins again a reply that the end of a page, or a stream that goes on after its first messages, cut in two. */
export function combineUIMessages<M extends UIMessage>(list: M[]): M[] {
  const out: M[] = [];
  for (const m of list) {
    const last = out.at(-1);
    const parts = m.parts as unknown as UIPart[];
    const before = (last?.parts ?? []) as unknown as UIPart[];
    // After a failure a retry is a reply of its own, but the result of a call is the call's.
    const isResult = !!parts[0] && isToolPart(parts[0]) && ownerOf(before, parts[0]) >= 0;
    if (!last || last.role !== "assistant" || m.role !== "assistant" || last.order !== m.order || (last.status === "failed" && !isResult)) {
      out.push(m);
      continue;
    }
    const joined = [...before];
    for (const [i, p] of parts.entries()) {
      if (isToolPart(p) && parts[i - 1]?.type !== "step-start") joinPart(joined, p);
      else joined.push(p);
    }
    const { status, metadata = last.metadata, agentName = last.agentName, stream = last.stream } = m;
    out[out.length - 1] = { ...last, ...Object.fromEntries(Object.entries({ metadata, agentName, stream }).filter(([, x]) => x !== undefined)), status, parts: joined as unknown as M["parts"], text: joinText(joined) };
  }
  return out;
}
/** The UI messages of a thread's pages with the streams in their places. */
export const mergeUIMessages = (threadId: string, rows: readonly UIMessage[], streams: readonly LiveStream[]): UIMessage[] =>
  combineUIMessages(sorted([...withoutStreamed(rows, streams.map((s) => s.info)), ...streams.map((s) => liveMessage(threadId, s))]));

/** The UI messages of streams from their deltas, for a server that reads them itself: as `@convex-dev/agent`, async. */
export async function deriveUIMessagesFromDeltas(threadId: string, streamMessages: StreamMessage[], allDeltas: StreamDelta[]): Promise<UIMessage[]> {
  const messages = streamMessages.map((info) => {
    const parts: unknown[] = [];
    let cursor = 0;
    const deltas = allDeltas.filter((d) => d.streamId === info.streamId).sort((a, b) => a.start - b.start);
    for (const d of deltas) {
      if (d.start !== cursor) continue;
      parts.push(...d.parts);
      cursor = d.end;
    }
    if (deltas.some((d) => d.start > cursor)) console.warn(`agent: the deltas of ${info.streamId} given have a gap at ${cursor}: its message ends there`);
    return uiMessageOf(threadId, info, reduceChunks(NOTHING, parts), Date.now());
  });
  return sorted(messages);
}
