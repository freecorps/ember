// The helpers of `@convex-dev/agent` 0.7.14 over the component: threads and messages. In a query or a mutation they return
// their value (PLAN D6), in an action a Promise.
import { EmberError, type FunctionReference, type PaginationOpts, type PaginationResult } from "@freecorps/ember-server";
import type { AgentComponent } from "./component.ts";
import { storedMessage, type AnyMessage } from "./content.ts";
import type { MessageDoc, MessageStatus, MessageWithMetadata, ThreadDoc } from "./validators.ts";

type Run<T extends "query" | "mutation"> = (ref: FunctionReference<T, "public" | "internal", never, unknown>, args: never) => unknown;
export type ReadsCtx = { runQuery: Run<"query"> };
export type WritesCtx = ReadsCtx & { runMutation: Run<"mutation"> };
/** A value in a query or a mutation, a Promise in an action. */
export type Out<Ctx, T> = Ctx extends { db: object } ? T : Promise<T>;

const isPromise = (x: unknown): x is Promise<unknown> => typeof (x as Promise<unknown> | null | undefined)?.then === "function";
/** `f` of what a call returned, now or when it comes. */
export const whenDone = <Ctx, T, R>(x: unknown, f: (x: T) => R) => (isPromise(x) ? x.then((y) => f(y as T)) : f(x as T)) as Out<Ctx, R>;
/** `args` without its undefined fields: the wire has no undefined. */
export const defined = (args: object) => Object.fromEntries(Object.entries(args).filter(([, x]) => x !== undefined)) as never;
const read = (ctx: ReadsCtx, ref: unknown, args: object) => ctx.runQuery(ref as never, defined(args));
const write = (ctx: WritesCtx, ref: unknown, args: object) => ctx.runMutation(ref as never, defined(args));

// ------------------------------------------------------------------------------------------------------- threads

/** Creates a thread; its id. */
export function createThread<Ctx extends WritesCtx>(ctx: Ctx, component: AgentComponent, args: { userId?: string | null | undefined; title?: string | undefined; summary?: string | undefined } = {}): Out<Ctx, string> {
  return whenDone<Ctx, ThreadDoc, string>(write(ctx, component.threads.createThread, { userId: args.userId ?? undefined, title: args.title, summary: args.summary }), (t) => t._id);
}
/** A thread's fields; throws when there is no such thread. */
export function getThreadMetadata<Ctx extends ReadsCtx>(ctx: Ctx, component: AgentComponent, args: { threadId: string }): Out<Ctx, ThreadDoc> {
  return whenDone<Ctx, ThreadDoc | null, ThreadDoc>(read(ctx, component.threads.getThread, { threadId: args.threadId }), (t) => {
    if (!t) throw new EmberError("ValidationError", "Thread not found");
    return t;
  });
}
export type ThreadPatch = { [K in "title" | "summary" | "status" | "userId"]?: ThreadDoc[K] | undefined };
export function updateThreadMetadata<Ctx extends WritesCtx>(ctx: Ctx, component: AgentComponent, args: { threadId: string; patch: ThreadPatch }): Out<Ctx, ThreadDoc> {
  return write(ctx, component.threads.updateThread, { threadId: args.threadId, patch: defined(args.patch) }) as Out<Ctx, ThreadDoc>;
}

// ------------------------------------------------------------------------------------------------------ messages

/** Messages of a thread, newest first, in the shape `usePaginatedQuery` takes. */
export function listMessages<Ctx extends ReadsCtx>(
  ctx: Ctx,
  component: AgentComponent,
  args: { threadId: string; paginationOpts: PaginationOpts; excludeToolMessages?: boolean | undefined; statuses?: MessageStatus[] | undefined },
): Out<Ctx, PaginationResult<MessageDoc>> {
  const { threadId, paginationOpts, excludeToolMessages, statuses } = args;
  const empty: PaginationResult<MessageDoc> = { page: [], isDone: true, continueCursor: paginationOpts.cursor ?? "" };
  const page = paginationOpts.numItems === 0 ? ("db" in ctx ? empty : Promise.resolve(empty)) : read(ctx, component.messages.listMessagesByThreadId, { order: "desc", threadId, paginationOpts, excludeToolMessages, statuses });
  return page as Out<Ctx, PaginationResult<MessageDoc>>;
}

/** What a save says about a message besides its content. */
export type MessageMetadata = { [K in Exclude<keyof MessageWithMetadata, "message">]?: MessageWithMetadata[K] | undefined };
type SaveArgs = {
  threadId: string;
  userId?: string | null | undefined;
  agentName?: string | undefined;
  /** The order of the first message: a number, or `"next"` for one after the thread's last. Not with `promptMessageId`. */
  order?: number | "next" | undefined;
  /** The message these answer: they get its `order`, at the next `stepOrder`s. */
  promptMessageId?: string | undefined;
};
export type SaveMessagesArgs = SaveArgs & { messages: AnyMessage[]; /** By the index of its message. */ metadata?: MessageMetadata[] | undefined };
export type SaveMessageArgs = SaveArgs & { metadata?: MessageMetadata | undefined } & ({ prompt: string; message?: undefined } | { prompt?: undefined; message: AnyMessage });

/** What Convex's saves take and this entry does not: refused, never ignored. */
const REFUSED = ["idempotencyKey", "embedding", "embeddings", "pendingMessageId", "failPendingSteps"];
function refuse(args: object, metadata: readonly object[] = []) {
  for (const k of REFUSED) {
    const x = (args as Record<string, unknown>)[k];
    // An empty key is no key left out: Convex refuses it too.
    if (x || x === "") throw new EmberError("ValidationError", `agent: saving messages with ${k} is not supported by @freecorps/ember-agent/convex`);
  }
  if (metadata.some((m) => (m as { fileIds?: unknown[] } | undefined)?.fileIds?.length)) throw new EmberError("ValidationError", "agent: metadata.fileIds is not supported by @freecorps/ember-agent/convex: keep a v.file() of the app's with the message");
}

/** Saves messages in a thread; their docs. */
export function saveMessages<Ctx extends WritesCtx>(ctx: Ctx, component: AgentComponent, args: SaveMessagesArgs): Out<Ctx, { messages: MessageDoc[]; repeated: boolean }> {
  refuse(args, args.metadata);
  const { threadId, userId, agentName, order, promptMessageId, metadata } = args;
  const messages = args.messages.map((m, i) => {
    const { fileIds: _, ...more } = (metadata?.[i] ?? {}) as MessageMetadata & { fileIds?: string[] };
    return defined({ ...more, message: storedMessage(m) });
  });
  return whenDone<Ctx, { messages: MessageDoc[] }, { messages: MessageDoc[]; repeated: boolean }>(write(ctx, component.messages.addMessages, { threadId, userId: userId ?? undefined, agentName, order, promptMessageId, messages }), (r) => ({ ...r, repeated: false }));
}

/** Saves one message, or a `prompt` as the user's. */
export function saveMessage<Ctx extends WritesCtx>(ctx: Ctx, component: AgentComponent, args: SaveMessageArgs): Out<Ctx, { messageId: string; message: MessageDoc; repeated: boolean }> {
  const { prompt, message, metadata, ...rest } = args;
  const messages: AnyMessage[] = [prompt !== undefined ? { role: "user", content: prompt } : message!];
  return whenDone<Ctx, { messages: MessageDoc[]; repeated: boolean }, { messageId: string; message: MessageDoc; repeated: boolean }>(saveMessages(ctx, component, { ...rest, messages, metadata: metadata && [metadata] }), ({ messages: [saved], repeated }) => ({
    messageId: saved!._id,
    message: saved!,
    repeated,
  }));
}
