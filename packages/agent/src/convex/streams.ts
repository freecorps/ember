// What a reply says while it is written: one row for each stream that is being written (`streams`), and its deltas
// (`streamChunks`), which go when the reply is saved, fails or is deleted. No index, so that neither table ever waits for a
// backfill: a stream is found from the open row of its generation, whose link names it, and its chunks from its tail.
import { defineTable, EmberError, v } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { fitting, type Ctx, type ReadCtx } from "../component.ts";
import { messagesOf, NOTHING, reduceChunks } from "./chunks.ts";
import type { StreamDelta, StreamMessage } from "./validators.ts";

export const streamTables = {
  /** `by`: what `StreamMessage` says about who writes. */
  streams: defineTable({ thread: v.id("threads"), order: v.number(), stepOrder: v.number(), by: v.any() }),
  /**
   * The tail of a stream (the row whose `_id` is the stream's, with this table's prefix) is written with every delta: it
   * holds the last ones, and once they are `SEAL` long they go to a row of their own, written once. `v.any()`: what they
   * hold may grow, the tables' shapes do not.
   */
  streamChunks: defineTable({ stream: v.string(), deltas: v.any(), tail: v.optional(v.any()) }),
};
type By = Pick<StreamMessage, "userId" | "agentName" | "model" | "provider" | "providerOptions">;
type Stream = { _id: string; thread: string; order: number; stepOrder: number; by: By };
/** `parts`: as JSON, since what a tool says may have keys that a stored value may not. */
type Delta = { start: number; end: number; parts: string };
type Tail = {
  /** Of the last write, a heartbeat's too. */
  at: number;
  job?: string;
  /** Where each step starts, and how many of them are saved as messages. */
  steps: number[];
  saved: number;
  /** The chunks that are full: their ids without the prefix, and where they end. */
  full: Array<[id: string, end: number]>;
};
type Chunk = { _id: string; stream: string; deltas: Delta[]; tail?: Tail };

/**
 * How many characters of deltas the tail holds before they get a row of their own. It is written again with each delta, so
 * a small one costs less per delta, and a large one makes fewer rows to write and read: at 8 KB, 1.01 rows and 6 to 7 KB
 * written per delta of 60 characters, and 2.1 rows read by a subscriber (`test/convex-stream-cost.test.ts`).
 */
const SEAL = 8 * 1024;
/** What a query of the deltas reads at most, in chunks' characters, and gives in deltas. */
const PAGE = 2 * 1024 * 1024;
export const TIMEOUT_MS = 10 * 60_000;

// A helper of the main component takes this one's ctx: it has its tables and these.
type Rows = { streams: Stream; streamChunks: Chunk };
type Db = {
  get<T extends keyof Rows>(id: string & { __table?: T }): Rows[T] | null;
  insert<T extends keyof Rows>(table: T, doc: Omit<Rows[T], "_id">, options?: { id: string }): string;
  patch(id: string, doc: Partial<Chunk>): void;
  delete(id: string): void;
};
const db = (ctx: ReadCtx) => ctx.db as unknown as Db;
/** The id of `table` with the end of `id`, or with `end`: an id of a component starts with the component's name. */
export const sibling = (id: string, table: string, end = id.slice(id.lastIndexOf("_") + 1)) => id.replace(/[A-Za-z]+_[^_]+$/, `${table}_${end}`);
const endOf = (id: string) => id.slice(id.lastIndexOf("_") + 1);
const streamAt = (ctx: ReadCtx, id: string): Stream | null => (/(^|\W)streams_[^_]+$/.test(id) ? db(ctx).get<"streams">(id) : null);
const chunkAt = (ctx: ReadCtx, id: string): Chunk | null => db(ctx).get<"streamChunks">(id);
const tailOf = (ctx: ReadCtx, stream: string) => chunkAt(ctx, sibling(stream, "streamChunks")) as (Chunk & { tail: Tail }) | null;

/** Opens a stream; its name in a link. */
export function openStream(ctx: Ctx, at: { thread: string; order: number; stepOrder: number }, by: By): { name: string; id: string } {
  const id = db(ctx).insert("streams", { ...at, by });
  const job = ctx.scheduler.runAfter(TIMEOUT_MS, "streams:_timeout", { streamId: id });
  db(ctx).insert("streamChunks", { stream: id, deltas: [], tail: { at: ctx.now, job, steps: [], saved: 0, full: [] } }, { id: sibling(id, "streamChunks") });
  return { name: endOf(id), id };
}
export const theStream = streamAt;
/** The first step of a stream is at another place of its order now. */
export function moveStream(ctx: Ctx, id: string | undefined, stepOrder: number) {
  if (id !== undefined && streamAt(ctx, id)) (ctx.db as unknown as { patch(id: string, doc: Partial<Stream>): void }).patch(id, { stepOrder });
}
export const streamMessage = (s: Stream): StreamMessage => ({ streamId: s._id, status: "streaming", format: "UIMessageChunk", order: s.order, stepOrder: s.stepOrder, ...s.by });

/** Adds a delta. One made again, its answer lost, adds nothing. False: the stream has ended. */
export function append(ctx: Ctx, a: { streamId: string; start: number; end: number; parts: string; steps: number[] }): boolean {
  const c = streamAt(ctx, a.streamId) && tailOf(ctx, a.streamId);
  if (!c) return false;
  const end = c.deltas.at(-1)?.end ?? c.tail.full.at(-1)?.[1] ?? 0;
  if (a.end <= end) return true;
  if (a.start !== end) throw new EmberError("ValidationError", `agent: a delta of ${a.streamId} starts at ${a.start}, and the stream is at ${end}`);
  const deltas = [...c.deltas, { start: a.start, end: a.end, parts: a.parts }];
  const tail: Tail = { ...c.tail, at: ctx.now, steps: [...c.tail.steps, ...a.steps] };
  if (deltas.reduce((n, d) => n + d.parts.length, 0) < SEAL) db(ctx).patch(c._id, { deltas, tail });
  else {
    const id = db(ctx).insert("streamChunks", { stream: c.stream, deltas });
    db(ctx).patch(c._id, { deltas: [], tail: { ...tail, full: [...tail.full, [endOf(id), a.end]] } });
  }
  return true;
}
/** A stream with nothing to say for a while goes on. False: it has ended. */
export function heartbeat(ctx: Ctx, streamId: string): boolean {
  const c = streamAt(ctx, streamId) && tailOf(ctx, streamId);
  if (c) db(ctx).patch(c._id, { tail: { ...c.tail, at: ctx.now } });
  return !!c;
}
const lookAgain = (ctx: Ctx, c: Chunk & { tail: Tail }, streamId: string, left: number) =>
  db(ctx).patch(c._id, { tail: { ...c.tail, job: ctx.scheduler.runAfter(Math.max(0, left), "streams:_timeout", { streamId }) } });
const leftOf = (ctx: Ctx, c: { tail: Tail }) => c.tail.at + TIMEOUT_MS - ctx.now;
/** Whether nothing was written for `TIMEOUT_MS`; else its job looks again when that could be. */
export function timedOut(ctx: Ctx, streamId: string): boolean {
  const c = tailOf(ctx, streamId);
  if (!c || leftOf(ctx, c) <= 0) return true;
  lookAgain(ctx, c, streamId, leftOf(ctx, c));
  return false;
}
/** Gives a stream its timeout again, in place of the one it may have lost. */
export function rearm(ctx: Ctx, streamId: string) {
  const c = tailOf(ctx, streamId);
  if (!c) return;
  if (c.tail.job) ctx.scheduler.cancel(c.tail.job);
  lookAgain(ctx, c, streamId, leftOf(ctx, c));
}
/** One more step of the stream is saved as messages. */
export function stepSaved(ctx: Ctx, streamId: string) {
  const c = tailOf(ctx, streamId);
  if (c) db(ctx).patch(c._id, { tail: { ...c.tail, saved: c.tail.saved + 1 } });
}

/** The deltas from `cursor` on, while `room` says that another chunk may be given (`read`: it was read); whether these are all. */
function* deltasFrom(ctx: ReadCtx, c: Chunk & { tail: Tail }, cursor: number, room: (read?: true) => boolean): Generator<Delta, boolean> {
  for (const [id, end] of c.tail.full) {
    if (end <= cursor) continue;
    if (!room()) return false;
    yield* (chunkAt(ctx, sibling(c._id, "streamChunks", id))?.deltas ?? []).filter((d) => d.end > cursor);
  }
  const last = c.deltas.filter((d) => d.end > cursor);
  if (last.length && !room(true)) return false;
  yield* last;
  return true;
}
const partsOf = (d: Delta) => decodeJson(d.parts) as unknown as unknown[];

/** What the streams of a thread said from each cursor on. `more`: not all of it, ask again from where this ends. */
export function listDeltas(ctx: ReadCtx, threadId: string, cursors: Array<{ streamId: string; cursor: number }>): { deltas: StreamDelta[]; more?: true } {
  const deltas: StreamDelta[] = [];
  let chars = 0;
  // One answer per stream, whatever is asked.
  const from = new Map<string, number>();
  for (const x of cursors) from.set(x.streamId, Math.min(x.cursor, from.get(x.streamId) ?? Infinity));
  for (const [streamId, cursor] of from) {
    // A client may ask for one that has ended.
    if (streamAt(ctx, streamId)?.thread !== threadId) continue;
    const c = tailOf(ctx, streamId);
    if (!c) continue;
    const all = deltasFrom(ctx, c, cursor, (read) => chars < PAGE && (read || fitting(ctx) >= 3));
    for (let next = all.next(); ; next = all.next()) {
      if (next.done) {
        if (next.value) break;
        return { deltas, more: true };
      }
      const d = next.value;
      chars += d.parts.length;
      // `_id`: a subscriber gets only the ones that are new.
      deltas.push({ _id: `${streamId}:${d.start}`, streamId, start: d.start, end: d.end, parts: partsOf(d) });
    }
  }
  return { deltas };
}

/** Deletes chunks, as many as the transaction may; a job deletes the rest. */
export function deleteChunks(ctx: Ctx, ids: string[]) {
  const left = [...ids];
  for (let n = 0; n < 64 && left.length && fitting(ctx) >= 4; n++) {
    const id = left.shift()!;
    if (chunkAt(ctx, id)) db(ctx).delete(id);
  }
  if (left.length) ctx.scheduler.runAfter(0, "streams:_deleteChunks", { ids: left });
}
/**
 * Ends a stream and deletes it. With `keep`, the messages of the steps that no save has: what they had said. `all`: it
 * could be read, to its end.
 */
export function endStream(ctx: Ctx, streamId: string, keep: boolean): { said: ReturnType<typeof messagesOf>; all: boolean } {
  const nothing = { said: [], all: true };
  const s = streamAt(ctx, streamId);
  if (!s) return nothing;
  const c = tailOf(ctx, streamId);
  db(ctx).delete(s._id);
  if (!c) return nothing;
  if (c.tail.job) ctx.scheduler.cancel(c.tail.job);
  const from = c.tail.steps[c.tail.saved];
  // Each step begins a delta.
  const deltas: Delta[] = [];
  let all = true;
  if (keep && from !== undefined) {
    const read = deltasFrom(ctx, c, from, (read) => read || fitting(ctx) >= 5);
    let next = read.next();
    for (; !next.done; next = read.next()) deltas.push(next.value);
    all = next.value;
  }
  deleteChunks(ctx, [c._id, ...c.tail.full.map(([id]) => sibling(c._id, "streamChunks", id))]);
  try {
    return { said: messagesOf(reduceChunks(NOTHING, deltas.flatMap(partsOf)).parts), all };
  } catch {
    return { said: [], all: false };
  }
}
export const chunkJson = (parts: unknown): string => encodeJson(parts as never);
