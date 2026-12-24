// `saveStreamDeltas`: what a `streamText` says, written in the thread's stream while it says it, with the options and the
// chunks of `@convex-dev/agent` 0.7.14; and the calls that list, read and stop streams.
import { smoothStream, toUIMessageChunk, type ChunkDetector, type StreamTextTransform, type TextStreamPart, type ToolSet, type UIMessageChunk } from "ai";
import type { AgentComponent } from "./component.ts";
import { compressUIMessageChunks } from "./chunks.ts";
import { defined, whenDone, type Out, type ReadsCtx, type WritesCtx } from "./client.ts";
import { clean } from "./steps.ts";
import { chunkJson } from "./streams.ts";
import type { StreamArgs, StreamDelta, StreamMessage, SyncStreamsReturnValue } from "./validators.ts";

export type StreamingOptions = {
  /** The model's sources too. Default false. */
  sendSources?: boolean | undefined;
  /** The least that is written at once: up to a word's end, a line's, or a match. Default: up to punctuation or a space. */
  chunking?: "word" | "line" | RegExp | ChunkDetector | undefined;
  /** The least time between two writes, in milliseconds. Default 250. */
  throttleMs?: number | undefined;
  /** Returns at once, as without deltas: the action has to wait for the stream itself. Default false: the call returns at its end. */
  returnImmediately?: boolean | undefined;
};
export const DEFAULT_STREAMING_OPTIONS = { sendSources: false, chunking: /[\p{P}\s]/u, throttleMs: 250, returnImmediately: false } satisfies StreamingOptions;

type Chosen = { [K in keyof StreamingOptions]-?: NonNullable<StreamingOptions[K]> };
export const optionsOf = (o: boolean | StreamingOptions | undefined): Chosen | undefined => (o ? { ...DEFAULT_STREAMING_OPTIONS, ...(o === true ? {} : (defined(o) as Partial<Chosen>)) } : undefined);
/** Cuts what a model says where `chunking` says. */
export const chunked = (chunking: NonNullable<StreamingOptions["chunking"]>): StreamTextTransform<ToolSet> => smoothStream({ delayInMs: null, chunking });

/** A stream times out 10 minutes after its last write: one that has nothing to say for 5 says that it goes on. */
const KEEPALIVE_MS = 5 * 60_000;
const KEEPALIVE_RETRY_MS = [15_000, 30_000, 60_000];
/** The most a delta holds, as JSON; a part larger than that is not in the stream (its message has it, once saved). */
const DELTA_CHARS = 256 * 1024;

export type Writer = {
  /** A part of the AI SDK's stream. Never waits, never throws. */
  add(part: TextStreamPart<ToolSet>): void;
  /** Once all that was added is written, or the stream has stopped. */
  flush(): Promise<void>;
  /** Writes nothing more. */
  close(): void;
};
/**
 * Writes a stream: one write at a time, `throttleMs` apart, each with all that came since the one before. A write that
 * fails is made once more; then `stop` is called with why, as when the stream was ended elsewhere.
 */
export function deltaWriter(ctx: WritesCtx, component: AgentComponent, o: { streamId: string; throttleMs: number; sendSources: boolean; tools: ToolSet; stop: (why: unknown) => void }): Writer {
  const { streamId } = o;
  const waiting: UIMessageChunk[] = [];
  const invalid = new Set<string>();
  let cursor = 0;
  let last = -Infinity;
  let over = false;
  let writing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    over = true;
    waiting.length = 0;
    clearTimeout(timer);
    clearTimeout(alive);
  };
  const fail = (why: unknown) => {
    if (over) return;
    close();
    o.stop(why);
  };
  const call = async (ref: unknown, args: object) => {
    const r = (await ctx.runMutation(ref as never, { streamId, ...args } as never)) as { stopped?: string };
    if (r.stopped !== undefined) fail(new Error(r.stopped));
  };
  const keepAlive = (failures = 0) => {
    clearTimeout(alive);
    if (over) return;
    alive = setTimeout(() => {
      call(component.streams.heartbeat, {}).then(
        () => keepAlive(),
        () => keepAlive(failures + 1),
      );
    }, KEEPALIVE_RETRY_MS[failures - 1] ?? KEEPALIVE_MS);
  };
  /** What one delta takes of what waits: to the start of the next step, which begins a delta, or as much as fits. */
  const take = () => {
    const start = cursor;
    const parts: UIMessageChunk[] = [];
    let chars = 0;
    let step = false;
    while (waiting.length) {
      const next = waiting[0]!;
      if (next.type === "start-step") {
        if (parts.length) break;
        step = true;
      }
      const part = clean(next);
      const size = chunkJson(part).length;
      if (parts.length && chars + size > DELTA_CHARS) break;
      waiting.shift();
      cursor++;
      if (size > DELTA_CHARS) continue;
      chars += size;
      parts.push(part);
    }
    return { start, end: cursor, parts: chunkJson(compressUIMessageChunks(parts)), steps: step ? [start] : [] };
  };
  const write = () => {
    clearTimeout(timer);
    timer = undefined;
    writing = (async () => {
      const delta = take();
      last = Date.now();
      try {
        await call(component.streams.append, delta).catch(() => call(component.streams.append, delta));
      } catch (error) {
        fail(error);
      }
      writing = undefined;
      keepAlive();
      if (!over && waiting.length) later();
    })();
  };
  const later = () => {
    if (writing || timer || over) return;
    const wait = last + o.throttleMs - Date.now();
    if (wait <= 0) write();
    else timer = setTimeout(write, wait);
  };
  return {
    add(part) {
      if (over || part.type === "start" || part.type === "finish" || part.type === "abort" || part.type === "error") return;
      if (part.type === "tool-call" && part.invalid) invalid.add(part.toolCallId);
      // The AI SDK gives an error for an invalid call, which its input's error has said already.
      if (part.type === "tool-error" && !part.providerExecuted && invalid.delete(part.toolCallId)) return;
      const chunk = toUIMessageChunk(part, { tools: o.tools, sendSources: o.sendSources });
      if (!chunk) return;
      waiting.push(chunk);
      later();
    },
    async flush() {
      while (!over && (writing || waiting.length)) {
        if (!writing) write();
        await writing;
      }
    },
    close,
  };
}

// ---------------------------------------------------------------------------------------------------------- calls

type Status = StreamMessage["status"];
/** The streams of a thread that are being written. One that ended is deleted: the messages have what it said. */
export function listStreams<Ctx extends ReadsCtx>(ctx: Ctx, component: AgentComponent, args: { threadId: string; startOrder?: number | undefined; includeStatuses?: Status[] | undefined }): Out<Ctx, StreamMessage[]> {
  return ctx.runQuery(component.streams.list as never, defined({ threadId: args.threadId, startOrder: args.startOrder, statuses: args.includeStatuses })) as Out<Ctx, StreamMessage[]>;
}
/** What the hooks ask with `streamArgs`, for the app's query to return as `streams`. */
export function syncStreams<Ctx extends ReadsCtx>(ctx: Ctx, component: AgentComponent, args: { threadId: string; streamArgs?: StreamArgs | undefined; includeStatuses?: Status[] | undefined }): Out<Ctx, SyncStreamsReturnValue | undefined> {
  const { threadId, streamArgs, includeStatuses } = args;
  if (!streamArgs) return ("db" in ctx ? undefined : Promise.resolve(undefined)) as Out<Ctx, SyncStreamsReturnValue | undefined>;
  if (streamArgs.kind === "list") return whenDone<Ctx, StreamMessage[], SyncStreamsReturnValue>(listStreams(ctx, component, { threadId, startOrder: streamArgs.startOrder, includeStatuses }), (messages) => ({ kind: "list", messages }));
  return whenDone<Ctx, { deltas: StreamDelta[]; more?: true }, SyncStreamsReturnValue>(ctx.runQuery(component.streams.listDeltas as never, { threadId, cursors: streamArgs.cursors } as never), (r) => ({ kind: "deltas", ...r }));
}
/** Stops the generation that writes a stream, or those of an order: what it had said is kept, as failed. False when none was. */
export function abortStream<Ctx extends WritesCtx>(ctx: Ctx, component: AgentComponent, args: { reason: string } & ({ streamId: string } | { threadId: string; order: number })): Out<Ctx, boolean> {
  const { reason } = args;
  const done = "streamId" in args ? ctx.runMutation(component.streams.abort as never, { reason, streamId: args.streamId } as never) : ctx.runMutation(component.streams.abortByOrder as never, { reason, threadId: args.threadId, order: args.order } as never);
  return done as Out<Ctx, boolean>;
}
