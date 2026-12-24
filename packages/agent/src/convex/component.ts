// The component of `/convex`: the main one's tables, functions and dashboard, a table beside them for what an AI SDK
// message has and Ember's parts do not, and `@convex-dev/agent` 0.7.14's functions under its own module paths, so that
// `ctx.runQuery(components.agent.threads.getThread, ...)` keeps working.
import { defineComponent, defineSchema, defineTable, EmberError, paginationOptsValidator, stableHash, v, type ComponentApi, type OrderedQuery, type PaginationOpts, type PaginationResult } from "@freecorps/ember-server";
import { encodeJsonStable } from "@freecorps/ember-values";
import * as main from "../component.ts";
import { DELETE_BATCH, deleteSome, fitting, internalMutation, message, mustThread, mutation, query, thread, type Ctx, type ReadCtx } from "../component.ts";
import { extractText, isTool, joinContent, sortedByThread, splitContent, storedMessage, type Overlay } from "./content.ts";
import { vMessage, vMessagePatch, vMessageStatus, vMessageWithMetadata, vThreadStatus, type Message, type MessageDoc, type MessageStatus, type MessageWithMetadata, type ThreadDoc, type Usage } from "./validators.ts";

type Row = main.MessageDoc;
/** The fields of a doc that are not the row's: as they were saved. */
type Kept = Pick<MessageDoc, "providerMetadata" | "sources" | "warnings" | "reasoning" | "reasoningDetails" | "providerOptions" | "usage"> & {
  messageOptions?: Message["providerOptions"];
  /** A generation's: which of the replies `to` a prompt it is a step of (`begin`). */
  reply?: { key: string; to: string };
};
type Details = { content?: Overlay; fields?: Kept };
/** `of`: the content they belong to (`contentKey`). */
type StoredDetails = Details & { of: string };

const schema = defineSchema({
  tables: {
    ...main.schema.tables,
    /**
     * What a message has besides its row, for the messages that have any. No index: the row's `_id` is the message's
     * with this table's prefix, so a read of it never waits for a backfill after a rollback. `v.any()`: what they hold
     * may grow, the table's shape does not. `of`: `contentKey` of the message they were written for.
     */
    messageDetails: defineTable({ of: v.string(), content: v.optional(v.any()), fields: v.optional(v.any()) }),
  },
});
// A helper of the main component takes this one's ctx: it has its tables and one more.
type Db = { get(id: string): StoredDetails | null; insert(table: "messageDetails", doc: StoredDetails, options: { id: string }): string; replace(id: string, doc: StoredDetails): void; delete(id: string): void };
const detailsDb = (ctx: ReadCtx) => ctx.db as unknown as Db;
const detailsId = (message: string) => message.replace(/messages(_[^_]+)$/, "messageDetails$1");
const messageId = (details: string) => details.replace(/messageDetails(_[^_]+)$/, "messages$1");
/**
 * What a message says, as a short text. A component that does not know the details (the main entry's, an earlier
 * release's) may write another content in the row (`retry`, a seal): the details of the one before are then nobody's.
 */
function contentKey(m: Row): string {
  const s = encodeJsonStable([m.role, m.parts, m.status, m.error ?? null, m.model ?? null, m.provider ?? null, m.finishReason ?? null, m.usage ?? null, m.sealedAt ?? null]);
  return `${stableHash(s).toString(36)}-${s.length.toString(36)}`;
}
function detailsOf(ctx: ReadCtx, m: Row): Details | null {
  const d = detailsDb(ctx).get(detailsId(m._id));
  return d && d.of === contentKey(m) ? d : null;
}

const bad = (message: string) => new EmberError("ValidationError", `agent: ${message}`);
const defined = <T extends object>(x: T) => Object.fromEntries(Object.entries(x).filter(([, y]) => y !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };

// ---------------------------------------------------------------------------------------------------------- docs

const STATUS: Record<Row["status"], MessageStatus> = { pending: "pending", streaming: "pending", success: "success", failed: "failed", aborted: "failed" };

/** The row's part of a usage, and the whole one when the row does not say it all. */
function splitUsage(u: Usage): { usage: main.Usage; kept?: Usage } {
  const { promptTokens, completionTokens, totalTokens, ...more } = u;
  const usage = { inputTokens: promptTokens ?? 0, outputTokens: completionTokens ?? 0, totalTokens: totalTokens ?? (promptTokens ?? 0) + (completionTokens ?? 0) };
  const whole = promptTokens !== undefined && completionTokens !== undefined && totalTokens !== undefined && !Object.keys(more).length;
  return whole ? { usage } : { usage, kept: u };
}

function docOf(ctx: ReadCtx, m: Row, d: Details | null = detailsOf(ctx, m)): MessageDoc {
  const { messageOptions, reply: _, ...kept } = d?.fields ?? {};
  const content = joinContent(m.role, m.parts, d?.content, (file) => ctx.storage.getUrl(file));
  const message = defined({ role: m.role, content, providerOptions: messageOptions }) as Message;
  const reasoning = typeof content === "string" ? [] : (content as Array<{ type: string; text?: string }>).filter((p) => p.type === "reasoning");
  const usage = m.usage && { promptTokens: m.usage.inputTokens, completionTokens: m.usage.outputTokens, totalTokens: m.usage.totalTokens };
  return defined({
    _id: m._id as string,
    _creationTime: m._creationTime,
    threadId: m.thread as string,
    userId: m.userId,
    agentName: m.agentName,
    order: m.order,
    stepOrder: m.stepOrder,
    status: STATUS[m.status],
    message,
    tool: isTool(message),
    text: extractText(message),
    model: m.model,
    provider: m.provider,
    finishReason: m.finishReason,
    error: m.error,
    usage,
    ...(reasoning.length && kept.reasoning === undefined && kept.reasoningDetails === undefined ? { reasoning: reasoning.map((p) => p.text).join("") || undefined, reasoningDetails: reasoning } : {}),
    ...kept,
  }) as MessageDoc;
}

const threadDoc = (t: main.ThreadDoc): ThreadDoc => defined({ _id: t._id as string, _creationTime: t._creationTime, userId: t.userId, title: t.title, summary: t.summary, status: t.status }) as ThreadDoc;

/** Writes (or removes) what `m` has besides its row, as the row is now. */
function writeDetails(ctx: Ctx, m: Row, { content, fields }: Details, known = true) {
  const db = detailsDb(ctx);
  const at = detailsId(m._id);
  const more = { ...(content ? { content } : {}), ...(fields && Object.keys(fields).length ? { fields } : {}) };
  const there = known && db.get(at) !== null;
  if (!Object.keys(more).length) return void (there && db.delete(at));
  const doc = { of: contentKey(m), ...more };
  if (there) return db.replace(at, doc);
  try {
    db.insert("messageDetails", doc, { id: at });
  } catch (e) {
    if (!(e instanceof Error) || !/maxIdAgeMs/.test(e.message)) throw e;
    throw bad(`message ${m._id} is too old to get content or metadata Ember's parts do not hold (over 30 days): save a new message instead`);
  }
}

// ---------------------------------------------------------------------------------------------------------- saves

/** The last message of a thread, or of one of its orders. */
const lastOf = (ctx: ReadCtx, t: Row["thread"], order?: number) =>
  ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => (order === undefined ? q.eq("thread", t) : q.eq("thread", t).eq("order", order)))
    .order("desc")
    .first();

type Who = { userId?: string | undefined; agentName?: string | undefined };
/** A message given to a save: its row's fields, its details, its tokens. `failure`: what it answers failed. */
function rowOf({ message: given, status, text: _, usage: used, model, provider, finishReason, error, ...fields }: MessageWithMetadata, who: Who, failure?: string, reply?: Kept["reply"]) {
  const stored = storedMessage(given);
  const { parts, overlay } = splitContent(stored);
  const tokens = used && splitUsage(used);
  const mine = stored.role === "assistant" ? reply : undefined;
  return {
    row: defined({ role: stored.role, parts, text: main.textOf(parts), status: failure !== undefined ? ("failed" as const) : (status ?? "success"), error: failure ?? error, userId: who.userId, agentName: who.agentName, model, provider, finishReason, usage: tokens?.usage }),
    details: { ...(overlay ? { content: overlay } : {}), fields: defined({ ...fields, usage: tokens?.kept, messageOptions: stored.providerOptions, reply: mine }) as Kept } satisfies Details,
    usage: tokens?.usage,
  };
}
type At = { order: number; stepOrder: number };
function insertRow(ctx: Ctx, t: Row["thread"], at: At, { row, details }: ReturnType<typeof rowOf>): MessageDoc {
  const saved = ctx.db.get(ctx.db.insert("messages", { thread: t, ...at, ...row }))!;
  writeDetails(ctx, saved, details, false);
  return docOf(ctx, saved, details);
}

type SaveArgs = Who & { threadId: string; promptMessageId?: string; order?: number | "next"; messages: MessageWithMetadata[] };
/** Saves messages where Convex does; their docs, and the place of the last. */
function save(ctx: Ctx, a: SaveArgs): { messages: MessageDoc[]; at: At } {
  const t = mustThread(ctx, a.threadId);
  const who = { userId: a.userId || t.userId, agentName: a.agentName };
  if (typeof a.order === "number" && !(Number.isSafeInteger(a.order) && a.order >= 0 && a.order < Number.MAX_SAFE_INTEGER)) throw bad("order must be a non-negative safe integer less than Number.MAX_SAFE_INTEGER");
  if (a.order !== undefined && a.promptMessageId !== undefined) throw bad("order and promptMessageId cannot both be provided");
  // The place of the message before the first one, as Convex finds it.
  let lastOrder = t.lastOrder;
  let order = -1;
  let step = -1;
  let failure: string | undefined;
  if (a.order === "next") order = ++lastOrder;
  else if (a.order !== undefined) {
    order = a.order;
    step = lastOf(ctx, t._id, order)?.stepOrder ?? -1;
  } else if (a.promptMessageId !== undefined) {
    const prompt = message(ctx, a.promptMessageId);
    if (!prompt || prompt.thread !== t._id) throw bad(`parent message ${a.promptMessageId} not found`);
    if (STATUS[prompt.status] === "failed") failure = prompt.error ?? "The prompt message failed";
    order = prompt.order;
    step = lastOf(ctx, t._id, order)!.stepOrder;
  } else if (a.messages[0]?.message.role !== "user") {
    const last = lastOf(ctx, t._id);
    if (last) [order, step] = [last.order, last.stepOrder];
  }
  let usage = t.usage;
  const messages = a.messages.map((given, i) => {
    if (given.message.role === "user" && !(i === 0 && a.order !== undefined)) [order, step] = [++lastOrder, 0];
    else [order, step] = [Math.max(order, 0), step + 1];
    const x = rowOf(given, who, failure);
    if (x.usage) usage = main.addUsage(usage, x.usage);
    return insertRow(ctx, t._id, { order, stepOrder: step }, x);
  });
  ctx.db.patch(t._id, { lastOrder: Math.max(lastOrder, order), updatedAt: ctx.now, ...(usage !== t.usage ? { usage } : {}) });
  return { messages, at: { order, stepOrder: step } };
}

// ----------------------------------------------------------------------------------------------------- generations

/**
 * A step a generation of `/convex` is about to make: a row like the one a step of the main entry's `Agent` streams into,
 * so that what stops, lists or deletes one does the other. `runId` is the generation's, the same for all its steps.
 */
function openStep(ctx: Ctx, t: Row["thread"], at: At, who: Who, runId: string): MessageDoc {
  const id = ctx.db.insert("messages", defined({ thread: t, ...at, role: "assistant" as const, parts: [], text: "", status: "streaming" as const, runId, userId: who.userId, agentName: who.agentName }));
  return docOf(ctx, ctx.db.get(id)!, null);
}
/** The end of the `runId`s of one reply: a step under way has no details to keep its key in. */
const replyTag = (reply: Kept["reply"]) => (reply ? `-${stableHash(encodeJsonStable([reply.key, reply.to])).toString(36)}` : "");
type CallPart = { toolCallId: string };
const callsOf = (m: Row) => m.parts.flatMap((p) => (p.type === "tool-call" ? [p.toolCallId] : []));
const resultsOf = (m: Row) => m.parts.flatMap((p) => (p.type === "tool-result" ? [(p as CallPart).toolCallId] : []));
/** The calls of a step that nothing in it answers: a tool without `execute`, for the app to answer. */
const openCalls = (m: Row) => callsOf(m).filter((id) => !resultsOf(m).includes(id));

/** What a prompt has after it, oldest first, the steps of `reply` among them (the ended ones), and its last good one. */
function answersOf(ctx: ReadCtx, prompt: Row, reply: NonNullable<Kept["reply"]>) {
  const rows = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", prompt.thread).eq("order", prompt.order).gt("stepOrder", prompt.stepOrder)).collect();
  const steps = rows.filter((m) => {
    if (m.role !== "assistant" || STATUS[m.status] === "pending") return false;
    const of = detailsOf(ctx, m)?.fields?.reply;
    return of ? of.key === reply.key && of.to === reply.to : (m.runId?.endsWith(replyTag(reply)) ?? false); // one that failed keeps its run's id
  });
  return { rows, steps, last: steps.findLast((m) => m.status === "success") };
}
/** Whether a reply's last step ended it: the model does not go on from it, as it does once a call of it is answered. */
const endsReply = ({ rows, last }: ReturnType<typeof answersOf>) => !!last && !rows.some((m) => m.stepOrder > last.stepOrder && m.status === "success" && resultsOf(m).some((id) => callsOf(last).includes(id)));

// -------------------------------------------------------------------------------------------------------- deletes

function deleteDetails(ctx: Ctx, m: Row) {
  const at = detailsId(m._id);
  if (detailsDb(ctx).get(at)) detailsDb(ctx).delete(at);
}
/** A message and all it has. Its generation, if any, stops: its job is cancelled, its next write finds no message. */
function deleteMessage(ctx: Ctx, m: Row) {
  if (m.job) ctx.scheduler.cancel(m.job);
  main.clearDeltas(ctx, m);
  deleteDetails(ctx, m);
  ctx.db.delete(m._id);
}
const running = (ctx: Ctx, t: Row["thread"], status: "pending" | "streaming") => ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", t).eq("status", status)).collect();
/**
 * Stops what is being generated in the orders of deleted messages, as Convex: nothing answers a prompt that is gone.
 * What it streamed goes too, where `main.stop` would keep it: the row does not say whether its agent seals its history.
 */
function stopGenerations(ctx: Ctx, deleted: Row[]) {
  for (const t of new Set(deleted.map((m) => m.thread))) {
    const orders = new Set(deleted.flatMap((m) => (m.thread === t ? [m.order] : [])));
    for (const m of [...running(ctx, t, "pending"), ...running(ctx, t, "streaming")]) {
      if (!orders.has(m.order)) continue;
      main.clearDeltas(ctx, m);
      main.stop(ctx, m, "Message deleted", false);
    }
  }
}
/** Ends a message under way with what it had streamed: with an `error`, failed. */
function end(ctx: Ctx, m: Row, error?: string) {
  main.stop(ctx, m, error ?? "", false);
  ctx.db.patch(m._id, error === undefined ? { status: "success", error: undefined, runId: undefined } : { status: "failed" });
}
/** One batch of a thread's deletion; the thread's row goes with the last one. */
function deleteThreadStep(ctx: Ctx, threadId: string, max?: number): boolean {
  const t = thread(ctx, threadId);
  if (!t) return true;
  if (deleteSome(ctx, t._id, (m) => deleteDetails(ctx, m), max)) return false;
  ctx.db.delete(t._id);
  return true;
}
function deleteThread(ctx: Ctx, threadId: string, limit?: number): { isDone: boolean } {
  const isDone = deleteThreadStep(ctx, threadId, limit);
  // Without a limit, the job the main entry's component has too: it goes on after a rollback.
  if (!isDone && limit === undefined) ctx.scheduler.runAfter(0, "lib:deleteBatch", { threadId });
  else if (!isDone) ctx.scheduler.runAfter(0, "threads:_deleteAllForThreadIdAsync", { threadId, limit });
  return { isDone };
}
/** One batch of the first of the user's threads; true when none is left. */
function deleteUser(ctx: Ctx, userId: string): boolean {
  const t = ctx.db.query("threads").withIndex("by_user", (q) => q.eq("userId", userId)).first();
  if (!t) return true;
  deleteThreadStep(ctx, t._id);
  ctx.scheduler.runAfter(0, "users:_deleteAllForUserIdAsync", { userId });
  return false;
}

// ----------------------------------------------------------------------------------------------------------- lists

/** A page goes on to fill itself while this many documents may still be read (of 16,384): the rest is the caller's. */
const SPARE_DOCUMENTS = 4096;
/**
 * A page of messages with their docs, within the read budget: the query's page takes a third of what is left (in bytes
 * and in documents), and one whose details would not fit ends before the first that might not. `keep` runs after the
 * page is read, so the query is read again until the page is full, or shorter once the budget runs low.
 */
function pageOf(ctx: ReadCtx, range: () => OrderedQuery<main.MessagesInfo>, keep: (m: Row) => boolean, opts: PaginationOpts): PaginationResult<MessageDoc> {
  const page: MessageDoc[] = [];
  for (let cursor = opts.cursor; ; ) {
    const { used, remaining } = ctx.meta.getTransactionMetrics().bytesRead;
    const bytes = Math.max(1, Math.min(opts.maximumBytesRead ?? Infinity, Math.floor(remaining / 3)));
    const rows = Math.max(1, Math.min(opts.numItems - page.length, Math.floor(ctx.meta.getTransactionMetrics().documentsRead.remaining / 3)));
    const r = range().paginate({ ...opts, cursor, numItems: opts.endCursor ? opts.numItems : rows, maximumBytesRead: bytes });
    const again = main.bytesUsed(ctx) - used;
    for (const [i, m] of r.page.entries()) {
      if (i && fitting(ctx, again) < 1) return { page, isDone: false, continueCursor: range().paginate({ cursor, numItems: i }).continueCursor };
      if (keep(m)) page.push(docOf(ctx, m));
    }
    if (r.isDone || opts.endCursor || page.length >= opts.numItems || fitting(ctx) < 3 || ctx.meta.getTransactionMetrics().documentsRead.remaining < SPARE_DOCUMENTS) return { page, isDone: r.isDone, continueCursor: r.continueCursor };
    cursor = r.continueCursor;
  }
}

// ------------------------------------------------------------------------------------------------------- functions

const { lib } = main.functions;
const NO_SEAL =
  'agent: zeroAccessHistory is not available in the component of @freecorps/ember-agent/convex (it keeps more of a message than the seal covers): install `agent` from "@freecorps/ember-agent" to use it, after a run of this one\'s messages.purgeDetails';
type Fn = { handler: (ctx: Ctx, args: never) => unknown };
/** `f` with another handler. */
const over = <F extends object>(f: F, handler: (ctx: Ctx, args: never) => unknown): F => ({ ...f, handler });
const call = (f: object, ctx: Ctx, args: object) => (f as Fn).handler(ctx, args as never);
/** `f` refused, before it writes anything, when its args ask for a seal. */
const unsealed = <F extends object>(f: F, asks: (args: { zeroAccess?: boolean }) => boolean): F =>
  over(f, (ctx, args) => {
    if (asks(args)) throw new EmberError("ValidationError", NO_SEAL);
    return call(f, ctx, args);
  });
type Step = { messageId: string; runId: string; zeroAccess?: boolean; usage?: main.Usage; model?: string; provider?: string };
/**
 * What ends a step (`f`), for a run that was to be sealed: it began before this component was installed. A throw would
 * leave the step running with what it streamed, so it fails instead: its usage is counted, nothing it says is stored.
 */
const failsUnsealed = <F extends object>(f: F, refused: unknown): F =>
  over(f, (ctx, a: Step) => {
    const m = a.zeroAccess === true ? main.owned(ctx, a.messageId, a.runId) : null;
    if (!m) return call(f, ctx, a);
    main.clearDeltas(ctx, m);
    const { messageId, runId, usage, model, provider } = a;
    call(lib.fail, ctx, defined({ messageId, runId, usage, model, provider, error: NO_SEAL }));
    return refused;
  });
/**
 * A step `f` opened, after the last message of its order: the app may have saved one there (`promptMessageId`) since
 * the step before it began.
 */
const afterLast = <F extends object>(f: F): F =>
  over(f, (ctx, a) => {
    const r = call(f, ctx, a) as { toolMessageId?: string; nextMessageId?: string };
    const m = message(ctx, r.toolMessageId ?? r.nextMessageId ?? "");
    const other = m && ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("order", m.order).gte("stepOrder", m.stepOrder)).order("desc").take(2).find((x) => x._id !== m._id);
    if (other) ctx.db.patch(m._id, { stepOrder: other.stepOrder + 1 });
    return r;
  });

const threadId = v.string();
const deleteThreadArgs = { threadId, limit: v.optional(v.number().int().min(1)) };

const functions = {
  lib: {
    ...lib,
    deleteThread: over(lib.deleteThread, (ctx, a: { threadId: string }) => thread(ctx, a.threadId) !== null && (deleteThread(ctx, a.threadId), true)),
    /** The jobs of a deletion the main entry's component had started. */
    deleteBatch: over(lib.deleteBatch, (ctx, a: { threadId: string }) => void deleteThread(ctx, a.threadId)),
    send: unsealed(lib.send, (a) => a.zeroAccess === true),
    /** Asked for a seal, these two end a step without what it streamed: that takes no sealer, and nothing else would. */
    abort: over(lib.abort, (ctx, { seal, action: _, ...a }: { messageId?: string; threadId?: string; reason?: string; seal?: boolean; action?: string }) => {
      const t = seal && a.messageId === undefined ? thread(ctx, a.threadId ?? "") : null;
      const one = seal && a.messageId !== undefined ? message(ctx, a.messageId) : null;
      for (const m of t ? running(ctx, t._id, "streaming") : one ? [one] : []) main.clearDeltas(ctx, m);
      return call(lib.abort, ctx, a);
    }),
    expireRuns: over(lib.expireRuns, (ctx, a: { messageId: string; maxRunMs: number; zeroAccess?: boolean }) => {
      const m = a.zeroAccess ? message(ctx, a.messageId) : null;
      for (const x of m ? running(ctx, m.thread, "streaming") : []) if (main.runExpired(ctx, x, a.maxRunMs)) main.clearDeltas(ctx, x);
      return call(lib.expireRuns, ctx, a);
    }),
    /** Another answer in the same row: nothing of the one before stays. */
    retry: over(lib.retry, (ctx, a: { messageId: string }) => {
      const again = call(lib.retry, ctx, a);
      if (again) deleteDetails(ctx, message(ctx, a.messageId)!);
      return again;
    }),
    /** Asked for a seal, the step fails before the model is called, as for a search on an install without one. */
    start: over(lib.start, (ctx, a: { messageId: string; zeroAccess?: boolean }) => {
      const m = message(ctx, a.messageId);
      if (!a.zeroAccess || m?.status !== "pending") return call(lib.start, ctx, a);
      ctx.db.patch(m._id, { status: "failed", error: NO_SEAL, job: undefined });
      return { failed: true };
    }),
    finishStep: failsUnsealed(afterLast(lib.finishStep), { ok: false, failed: true }),
    toolResults: failsUnsealed(afterLast(lib.toolResults), { ok: false, failed: true }),
    fail: failsUnsealed(lib.fail, true),
    turnToSeal: unsealed(lib.turnToSeal, () => true),
    sealTurn: unsealed(lib.sealTurn, () => true),
  },

  threads: {
    createThread: mutation({
      args: { userId: v.optional(v.string()), title: v.optional(v.string()), summary: v.optional(v.string()) },
      handler: (ctx, a): ThreadDoc => threadDoc(mustThread(ctx, lib.createThread.handler(ctx, a) as string)),
    }),
    getThread: query({
      args: { threadId },
      handler: (ctx, a): ThreadDoc | null => {
        const t = thread(ctx, a.threadId);
        return t && threadDoc(t);
      },
    }),
    /** By `updatedAt` (the thread's last activity), where Convex's are by creation. */
    listThreadsByUserId: query({
      args: { userId: v.optional(v.string()), order: v.optional(v.union(v.literal("asc"), v.literal("desc"))), paginationOpts: v.optional(paginationOptsValidator) },
      handler: (ctx, a): PaginationResult<ThreadDoc> => {
        const r = ctx.db.query("threads").withIndex("by_user", (q) => q.eq("userId", a.userId)).order(a.order ?? "desc").paginate(a.paginationOpts ?? { cursor: null, numItems: 100 });
        return { ...r, page: r.page.map(threadDoc) };
      },
    }),
    updateThread: mutation({
      args: { threadId, patch: v.object({ title: v.optional(v.string()), summary: v.optional(v.string()), status: v.optional(vThreadStatus), userId: v.optional(v.string()) }) },
      handler: (ctx, a): ThreadDoc => {
        const t = mustThread(ctx, a.threadId);
        ctx.db.patch(t._id, { ...a.patch, updatedAt: ctx.now });
        return threadDoc(ctx.db.get(t._id)!);
      },
    }),
    /** Deletes the thread and all it holds, `limit` rows at a time: the first batch here, the rest scheduled. */
    deleteAllForThreadIdAsync: mutation({ args: deleteThreadArgs, handler: (ctx, a): { isDone: boolean } => deleteThread(ctx, a.threadId, a.limit) }),
    _deleteAllForThreadIdAsync: internalMutation({ args: deleteThreadArgs, handler: (ctx, a): { isDone: boolean } => deleteThread(ctx, a.threadId, a.limit) }),
  },

  users: {
    /** The ids of the users with threads, in order. */
    listUsersWithThreads: query({
      args: { paginationOpts: paginationOptsValidator },
      handler: (ctx, { paginationOpts: { cursor, endCursor, numItems } }): PaginationResult<string> => {
        const page: string[] = [];
        let after = cursor ?? "";
        while (endCursor || page.length < numItems) {
          const t = ctx.db.query("threads").withIndex("by_user", (q) => (endCursor ? q.gt("userId", after).lte("userId", endCursor) : q.gt("userId", after))).first();
          if (!t) return { page, isDone: !endCursor, continueCursor: endCursor ?? after };
          page.push((after = t.userId!));
        }
        return { page, isDone: false, continueCursor: after };
      },
    }),
    /** Deletes a user's threads, a batch per job. True when there was none. */
    deleteAllForUserIdAsync: mutation({ args: { userId: v.string() }, handler: (ctx, a): boolean => deleteUser(ctx, a.userId) }),
    _deleteAllForUserIdAsync: internalMutation({ args: { userId: v.string() }, handler: (ctx, a): boolean => deleteUser(ctx, a.userId) }),
  },

  generations: {
    /**
     * Opens a generation: saves its input, or takes the message `promptMessageId`, and adds the row its first step goes
     * in. At a prompt, what was under way there fails ("Restarting"). `reply`: a finished reply with the same `replyKey`,
     * and nothing is written; with `regenerate` that one is deleted, for the new one to take its place.
     */
    begin: mutation({
      args: { threadId, userId: v.optional(v.string()), agentName: v.optional(v.string()), promptMessageId: v.optional(v.string()), messages: v.array(vMessageWithMetadata), replyKey: v.optional(v.string()), regenerate: v.optional(v.boolean()) },
      handler: (ctx, a): { messages: MessageDoc[]; pending: MessageDoc; runId: string } | { reply: MessageDoc } => {
        const t = mustThread(ctx, a.threadId);
        const who = { userId: a.userId || t.userId, agentName: a.agentName };
        const reply = a.promptMessageId !== undefined && a.replyKey !== undefined ? { key: a.replyKey, to: a.promptMessageId } : undefined;
        const runId = `${ctx.now.toString(36)}-${Math.floor(ctx.random() * 2 ** 48).toString(36)}${replyTag(reply)}`;
        if (a.promptMessageId === undefined) {
          const { messages, at } = save(ctx, a);
          if (at.order < 0) ctx.db.patch(t._id, { lastOrder: 0 });
          return { messages, pending: openStep(ctx, t._id, { order: Math.max(at.order, 0), stepOrder: at.stepOrder + 1 }, who, runId), runId };
        }
        const prompt = message(ctx, a.promptMessageId);
        if (!prompt || prompt.thread !== t._id) throw bad(`parent message ${a.promptMessageId} not found`);
        if (STATUS[prompt.status] === "failed") throw bad(prompt.error ?? "the prompt message failed");
        const answers = reply && answersOf(ctx, prompt, reply);
        if (answers?.last && endsReply(answers)) {
          const { rows, steps, last } = answers;
          const underWay = rows.some((m) => STATUS[m.status] === "pending" && m.runId?.endsWith(replyTag(reply)));
          if (!a.regenerate && !underWay) return { reply: docOf(ctx, last) };
          if (a.regenerate && !openCalls(last).length) {
            const calls = new Set(steps.flatMap(callsOf));
            const results = rows.filter((m) => m.role === "tool" && resultsOf(m).some((id) => calls.has(id)));
            for (const m of [...steps, ...results]) deleteMessage(ctx, m);
          }
        }
        for (const m of [...running(ctx, t._id, "pending"), ...running(ctx, t._id, "streaming")]) if (m.order === prompt.order) end(ctx, m, "Restarting");
        ctx.db.patch(t._id, { updatedAt: ctx.now });
        return { messages: [], pending: openStep(ctx, t._id, { order: prompt.order, stepOrder: lastOf(ctx, t._id, prompt.order)!.stepOrder + 1 }, who, runId), runId };
      },
    }),
    /**
     * Saves a step at the end of the generation's order, its first message in the row opened for it (`messageId`), and
     * with `next` opens the row of the next one. `stopped`: why nothing was written, once that row, or the prompt, is no
     * longer there for it.
     */
    saveStep: mutation({
      args: { threadId, order: v.number(), messageId: v.optional(v.string()), runId: v.string(), userId: v.optional(v.string()), agentName: v.optional(v.string()), promptMessageId: v.optional(v.string()), replyKey: v.optional(v.string()), messages: v.array(vMessageWithMetadata), next: v.boolean() },
      handler: (ctx, a): { messages: MessageDoc[]; pending: MessageDoc | null } | { stopped: string } => {
        const t = thread(ctx, a.threadId);
        const m = t && a.messageId !== undefined ? main.owned(ctx, a.messageId, a.runId) : null;
        if (!t || (a.messageId !== undefined ? !m : a.promptMessageId !== undefined && !message(ctx, a.promptMessageId))) {
          const now = a.messageId === undefined ? null : message(ctx, a.messageId);
          return { stopped: now ? (now.error ?? "The pending message has its answer already") : "The prompt message was deleted" };
        }
        const reply = a.promptMessageId !== undefined && a.replyKey !== undefined ? { key: a.replyKey, to: a.promptMessageId } : undefined;
        const who = { userId: a.userId || t.userId, agentName: a.agentName };
        const given = a.messages.map((x) => rowOf(x, who, undefined, reply));
        const messages: MessageDoc[] = [];
        if (m && given[0]) {
          main.clearDeltas(ctx, m);
          ctx.db.patch(m._id, { ...given[0].row, runId: undefined });
          const row = ctx.db.get(m._id)!;
          writeDetails(ctx, row, given[0].details, false);
          messages.push(docOf(ctx, row, given[0].details));
        }
        let step = given.length > messages.length || a.next ? (lastOf(ctx, t._id, a.order)?.stepOrder ?? -1) : 0;
        for (const x of given.slice(messages.length)) messages.push(insertRow(ctx, t._id, { order: a.order, stepOrder: ++step }, x));
        const usage = given.reduce((sum, x) => (x.usage ? main.addUsage(sum, x.usage) : sum), t.usage);
        ctx.db.patch(t._id, { updatedAt: ctx.now, ...(usage !== t.usage ? { usage } : {}) });
        return { messages, pending: a.next ? openStep(ctx, t._id, { order: a.order, stepOrder: step + 1 }, who, a.runId) : null };
      },
    }),
    /** Ends a generation that failed: the row it left open, whichever that is. */
    fail: mutation({
      args: { threadId, runId: v.string(), error: v.string() },
      handler: (ctx, a) => {
        const t = thread(ctx, a.threadId);
        for (const m of t ? running(ctx, t._id, "streaming") : []) if (m.runId === a.runId) end(ctx, m, a.error);
      },
    }),
  },

  messages: {
    addMessages: mutation({
      args: { threadId, userId: v.optional(v.string()), agentName: v.optional(v.string()), promptMessageId: v.optional(v.string()), order: v.optional(v.union(v.number(), v.literal("next"))), messages: v.array(vMessageWithMetadata) },
      handler: (ctx, a): { messages: MessageDoc[] } => {
        const { messages } = save(ctx, a);
        return { messages };
      },
    }),

    listMessagesByThreadId: query({
      args: {
        threadId,
        excludeToolMessages: v.optional(v.boolean()),
        order: v.union(v.literal("asc"), v.literal("desc")),
        paginationOpts: v.optional(paginationOptsValidator),
        statuses: v.optional(v.array(vMessageStatus)),
        upToAndIncludingMessageId: v.optional(v.string()),
      },
      handler: (ctx, a): PaginationResult<MessageDoc> => {
        const t = ctx.db.normalizeId("threads", a.threadId);
        if (!t) return { page: [], isDone: true, continueCursor: "" };
        // Bounds the orders, not the steps, and keeps the tool messages of its own order: as Convex.
        const last = a.upToAndIncludingMessageId === undefined ? undefined : message(ctx, a.upToAndIncludingMessageId);
        const upTo = last?.thread === t ? last.order : undefined;
        const tools = (m: Row) => m.role === "tool" || (m.role === "assistant" && m.parts.some((p) => p.type === "tool-call"));
        return pageOf(
          ctx,
          () => ctx.db.query("messages").withIndex("by_thread", (q) => (upTo === undefined ? q.eq("thread", t) : q.eq("thread", t).lte("order", upTo))).order(a.order),
          (m) => (!a.statuses || a.statuses.includes(STATUS[m.status])) && !(a.excludeToolMessages && m.order !== upTo && tools(m)),
          a.paginationOpts ?? { numItems: 100, cursor: null },
        );
      },
    }),

    getMessagesByIds: query({
      args: { messageIds: v.array(v.string()), threadId: v.optional(v.string()), userId: v.optional(v.string()) },
      handler: (ctx, a): Array<MessageDoc | null> =>
        a.messageIds.map((id) => {
          const m = message(ctx, id);
          return m && (a.threadId === undefined || m.thread === a.threadId) && (a.userId === undefined || m.userId === a.userId) ? docOf(ctx, m) : null;
        }),
    }),

    /** Changes a finished message. */
    updateMessage: mutation({
      args: { messageId: v.string(), patch: vMessagePatch },
      handler: (ctx, a): MessageDoc => {
        const m = message(ctx, a.messageId);
        if (!m) throw bad(`message ${a.messageId} not found`);
        if (STATUS[m.status] === "pending") throw bad(`message ${a.messageId} is pending: its generation ends it`);
        if (m.sealed !== undefined || m.sealedAt !== undefined) throw bad(`message ${a.messageId} is sealed (zeroAccessHistory): its content is not changed here`);
        const { message: given, status, error, model, provider, finishReason, ...fields } = a.patch;
        const before = detailsOf(ctx, m);
        const stored = given && storedMessage(given);
        const split = stored && splitContent(stored);
        ctx.db.patch(m._id, { ...defined({ status, error, model, provider, finishReason }), ...(stored && split ? { role: stored.role, parts: split.parts, text: main.textOf(split.parts) } : {}) });
        const { messageOptions, ...kept } = before?.fields ?? {};
        const options = stored ? stored.providerOptions : messageOptions;
        const content = split ? split.overlay : before?.content;
        const row = ctx.db.get(m._id)!;
        writeDetails(ctx, row, { ...(content ? { content } : {}), fields: defined({ ...kept, ...fields, messageOptions: options }) as Kept });
        return docOf(ctx, row);
      },
    }),

    /** Ends a pending message as it is, with what it had streamed. One that ended keeps its end. */
    finalizeMessage: mutation({
      args: { messageId: v.string(), result: v.union(v.object({ status: v.literal("success") }), v.object({ status: v.literal("failed"), error: v.string() })) },
      handler: (ctx, { messageId, result }) => {
        const m = message(ctx, messageId);
        if (!m) throw bad(`message ${messageId} not found`);
        if (STATUS[m.status] === "pending") end(ctx, m, result.status === "failed" ? result.error : undefined);
      },
    }),

    /** Finished messages that say `text`, of a thread or of a user's threads, in the order the model reads them. */
    searchMessages: query({
      args: { text: v.string(), threadId: v.optional(v.string()), searchAllMessagesForUserId: v.optional(v.string()), targetMessageId: v.optional(v.string()), limit: v.number().int().min(1).max(100) },
      handler: (ctx, a): MessageDoc[] => {
        const user = a.searchAllMessagesForUserId;
        if (user === undefined && a.threadId === undefined) throw bad("specify userId or threadId");
        main.checkSearch(ctx);
        const t = user === undefined ? ctx.db.normalizeId("threads", a.threadId!) : undefined;
        if (t === null) return [];
        const target = a.targetMessageId === undefined ? null : message(ctx, a.targetMessageId);
        const before = (m: Row) => !target || m.thread !== target.thread || m.order < target.order || (m.order === target.order && m.stepOrder < target.stepOrder);
        const usable = (m: Row) => m.status === "success" && !isTool({ role: m.role, content: m.parts }) && before(m);
        // The filter comes after the index: more is taken while it leaves too few.
        for (let n = a.limit * 2; ; n *= 2) {
          const hits = main.takeWithin(ctx, (k) => ctx.db.query("messages").withSearchIndex("search_text", (q) => (t ? q.search("text", a.text).eq("thread", t) : q.search("text", a.text).eq("userId", user!))).take(k), n);
          const found = hits.filter(usable).slice(0, a.limit);
          if (found.length === a.limit || hits.length < n || n > 400) return sortedByThread(found.map((m) => docOf(ctx, m)));
        }
      },
    }),

    deleteByIds: mutation({
      args: { messageIds: v.array(v.string()) },
      handler: (ctx, a): string[] => {
        const found = [...new Set(a.messageIds)].flatMap((id) => message(ctx, id) ?? []);
        for (const m of found) deleteMessage(ctx, m);
        stopGenerations(ctx, found);
        return found.map((m) => m._id);
      },
    }),
    /** From (startOrder, startStepOrder) to before (endOrder, endStepOrder), 64 messages at most: `isDone` false, go on. */
    deleteByOrder: mutation({
      args: { threadId, startOrder: v.number(), startStepOrder: v.optional(v.number()), endOrder: v.number(), endStepOrder: v.optional(v.number()) },
      handler: (ctx, a): { isDone: boolean; lastOrder?: number; lastStepOrder?: number } => {
        const t = thread(ctx, a.threadId);
        if (!t) return { isDone: true };
        const inRange = (m: Row) => m.order < a.endOrder || (m.order === a.endOrder && m.stepOrder < (a.endStepOrder ?? 0));
        const from = (order: number, step: number) => ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", t._id).eq("order", order).gte("stepOrder", step));
        const after = () => ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", t._id).gt("order", a.startOrder).lte("order", a.endOrder));
        const gone: Row[] = [];
        for (;;) {
          const m = from(a.startOrder, a.startStepOrder ?? 0).first() ?? after().first();
          const isDone = !m || !inRange(m);
          // A message and its details are read twice each; then what a generation it stops had streamed, twice too.
          if (isDone || gone.length === 64 || (gone.length && fitting(ctx) < 6)) {
            stopGenerations(ctx, gone);
            const last = gone.at(-1);
            return { isDone, ...(last ? { lastOrder: last.order, lastStepOrder: last.stepOrder } : {}) };
          }
          deleteMessage(ctx, m);
          gone.push(m);
        }
      },
    }),

    /**
     * Deletes the details of messages deleted, or given another content, by a component that does not know them: the
     * main entry's, or an earlier release's, after a rollback. A batch per job, over every message of the shard with details.
     */
    purgeOrphans: mutation({ args: {}, handler: (ctx) => purge(ctx, null, false) }),
    /**
     * Deletes every message's details: what stays is what the main entry's component sees. Before going back to it with
     * `zeroAccessHistory`, whose seal would leave them in clear.
     */
    purgeDetails: mutation({ args: {}, handler: (ctx) => purge(ctx, null, true) }),
    _purge: internalMutation({ args: { cursor: v.string(), all: v.boolean() }, handler: (ctx, a) => purge(ctx, a.cursor || null, a.all) }),
  },
};

function purge(ctx: Ctx, cursor: string | null, all: boolean): void {
  const table = ctx.db as unknown as { query(t: "messageDetails"): { paginate(o: PaginationOpts): PaginationResult<StoredDetails & { _id: string }> } };
  const { used, remaining } = ctx.meta.getTransactionMetrics().bytesRead;
  const r = table.query("messageDetails").paginate({ numItems: DELETE_BATCH, cursor, maximumBytesRead: Math.max(1, Math.floor(remaining / 4)) });
  const again = main.bytesUsed(ctx) - used;
  let next: string | null = r.isDone ? null : r.continueCursor;
  let kept = 0;
  for (const [i, d] of r.page.entries()) {
    // Its message and its delete might not fit: the next job starts after the ones that stay.
    if (i && fitting(ctx, again) < 2) {
      next = kept ? table.query("messageDetails").paginate({ numItems: kept, cursor }).continueCursor : (cursor ?? "");
      break;
    }
    const m = all ? null : message(ctx, messageId(d._id));
    if (m && d.of === contentKey(m)) kept++;
    else detailsDb(ctx).delete(d._id);
  }
  if (next !== null) ctx.scheduler.runAfter(0, "messages:_purge", { cursor: next, all });
}

export const agent = defineComponent({
  name: "agent",
  schema,
  functions: { ...functions, dashboard: main.dashboardFunctions },
  dashboard: main.dashboard(functions.lib.deleteThread),
  config: main.configValidator,
  bindings: main.bindings,
  omitIndexes: main.omitIndexes,
});
/** `components.<name>` of this entry's component. */
export type AgentComponent = ComponentApi<typeof agent>;
