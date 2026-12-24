// The component of `/convex`: the main one's tables, functions and dashboard, a table beside them for what an AI SDK
// message has and Ember's parts do not, and `@convex-dev/agent` 0.7.14's functions under its own module paths, so that
// `ctx.runQuery(components.agent.threads.getThread, ...)` keeps working.
import { defineComponent, defineSchema, defineTable, EmberError, paginationOptsValidator, v, type ComponentApi, type OrderedQuery, type PaginationOpts, type PaginationResult } from "@freecorps/ember-server";
import * as main from "../component.ts";
import { DELETE_BATCH, deleteSome, fitting, internalMutation, message, mustThread, mutation, query, thread, type Ctx, type ReadCtx } from "../component.ts";
import { extractText, isTool, joinContent, splitContent, storedMessage, type Overlay } from "./content.ts";
import { vMessage, vMessagePatch, vMessageStatus, vMessageWithMetadata, vThreadStatus, type Message, type MessageDoc, type MessageStatus, type ThreadDoc, type Usage } from "./validators.ts";

type Row = main.MessageDoc;
/** The fields of a doc that are not the row's: as they were saved. */
type Kept = Pick<MessageDoc, "providerMetadata" | "sources" | "warnings" | "reasoning" | "reasoningDetails" | "providerOptions" | "usage"> & { messageOptions?: Message["providerOptions"] };
type Details = { content?: Overlay; fields?: Kept };

const schema = defineSchema({
  tables: {
    ...main.schema.tables,
    /**
     * What a message has besides its row, for the messages that have any. No index: the row's `_id` is the message's
     * with this table's prefix, so a read of it never waits for a backfill after a rollback. `v.any()`: what they hold
     * may grow, the table's shape does not.
     */
    messageDetails: defineTable({ content: v.optional(v.any()), fields: v.optional(v.any()) }),
  },
});
// A helper of the main component takes this one's ctx: it has its tables and one more.
type Db = { get(id: string): (Details & { _id: string }) | null; insert(table: "messageDetails", doc: Details, options: { id: string }): string; replace(id: string, doc: Details): void; delete(id: string): void };
const detailsDb = (ctx: ReadCtx) => ctx.db as unknown as Db;
const detailsId = (message: string) => message.replace(/messages(_[^_]+)$/, "messageDetails$1");
const messageId = (details: string) => details.replace(/messageDetails(_[^_]+)$/, "messages$1");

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

function docOf(ctx: ReadCtx, m: Row, d: Details | null = detailsDb(ctx).get(detailsId(m._id))): MessageDoc {
  const { messageOptions, ...kept } = d?.fields ?? {};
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

/** Writes (or removes) what `id`'s message has besides its row. */
function writeDetails(ctx: Ctx, id: string, { content, fields }: Details, known = true) {
  const db = detailsDb(ctx);
  const at = detailsId(id);
  const doc = { ...(content ? { content } : {}), ...(fields && Object.keys(fields).length ? { fields } : {}) };
  const there = known && db.get(at) !== null;
  if (!Object.keys(doc).length) return void (there && db.delete(at));
  if (there) return db.replace(at, doc);
  try {
    db.insert("messageDetails", doc, { id: at });
  } catch (e) {
    if (!(e instanceof Error) || !/maxIdAgeMs/.test(e.message)) throw e;
    throw bad(`message ${id} is too old to get content or metadata Ember's parts do not hold (over 30 days): save a new message instead`);
  }
}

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
  if (!isDone) ctx.scheduler.runAfter(0, "threads:_deleteAllForThreadIdAsync", { threadId, ...(limit !== undefined ? { limit } : {}) });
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

/**
 * A page of messages with their docs, within the read budget: the query's page takes a third of what is left, and one
 * whose details would not fit ends before the first that might not. `keep` runs after the page is read, so the query is
 * read again until the page is full.
 */
function pageOf(ctx: ReadCtx, range: () => OrderedQuery<main.MessagesInfo>, keep: (m: Row) => boolean, opts: PaginationOpts): PaginationResult<MessageDoc> {
  const page: MessageDoc[] = [];
  for (let cursor = opts.cursor; ; ) {
    const { used, remaining } = ctx.meta.getTransactionMetrics().bytesRead;
    const bytes = Math.max(1, Math.min(opts.maximumBytesRead ?? Infinity, Math.floor(remaining / 3)));
    const r = range().paginate({ ...opts, cursor, numItems: opts.endCursor ? opts.numItems : opts.numItems - page.length, maximumBytesRead: bytes });
    const again = main.bytesUsed(ctx) - used;
    for (const [i, m] of r.page.entries()) {
      if (i && fitting(ctx, again) < 1) return { page, isDone: false, continueCursor: range().paginate({ cursor, numItems: i }).continueCursor };
      if (keep(m)) page.push(docOf(ctx, m));
    }
    if (r.isDone || opts.endCursor || page.length >= opts.numItems || fitting(ctx) < 3) return { page, isDone: r.isDone, continueCursor: r.continueCursor };
    cursor = r.continueCursor;
  }
}

// ------------------------------------------------------------------------------------------------------- functions

const NO_SEAL =
  'agent: zeroAccessHistory is not available in the component of @freecorps/ember-agent/convex (it keeps more of a message than the seal covers): install `agent` from "@freecorps/ember-agent" to use it';
type Fn = { handler: (ctx: Ctx, args: never) => unknown };
/** `f` with another handler. */
const over = <F extends object>(f: F, handler: (ctx: Ctx, args: never) => unknown): F => ({ ...f, handler });
/** `f` refused, before it writes anything, when its args ask for a seal. */
const unsealed = <F extends object>(f: F, asks: (args: { zeroAccess?: boolean }) => boolean): F =>
  over(f, (ctx, args) => {
    if (asks(args)) throw new EmberError("ValidationError", NO_SEAL);
    return (f as Fn).handler(ctx, args);
  });

const threadId = v.string();
const deleteThreadArgs = { threadId, limit: v.optional(v.number().int().min(1)) };
const { lib } = main.functions;

const functions = {
  lib: {
    ...lib,
    deleteThread: over(lib.deleteThread, (ctx, a: { threadId: string }) => thread(ctx, a.threadId) !== null && (deleteThread(ctx, a.threadId), true)),
    /** The jobs of a deletion the main entry's component had started. */
    deleteBatch: over(lib.deleteBatch, (ctx, a: { threadId: string }) => void deleteThread(ctx, a.threadId)),
    send: unsealed(lib.send, (a) => a.zeroAccess === true),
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

  messages: {
    addMessages: mutation({
      args: { threadId, userId: v.optional(v.string()), agentName: v.optional(v.string()), promptMessageId: v.optional(v.string()), order: v.optional(v.union(v.number(), v.literal("next"))), messages: v.array(vMessageWithMetadata) },
      handler: (ctx, a): { messages: MessageDoc[] } => {
        const t = mustThread(ctx, a.threadId);
        const userId = a.userId || t.userId;
        if (typeof a.order === "number" && !(Number.isSafeInteger(a.order) && a.order >= 0 && a.order < Number.MAX_SAFE_INTEGER)) throw bad("order must be a non-negative safe integer less than Number.MAX_SAFE_INTEGER");
        if (a.order !== undefined && a.promptMessageId !== undefined) throw bad("order and promptMessageId cannot both be provided");
        const lastOf = (order?: number) =>
          ctx.db
            .query("messages")
            .withIndex("by_thread", (q) => (order === undefined ? q.eq("thread", t._id) : q.eq("thread", t._id).eq("order", order)))
            .order("desc")
            .first();
        // The place of the message before the first one, as Convex finds it.
        let lastOrder = t.lastOrder;
        let order = -1;
        let step = -1;
        let failure: string | undefined;
        if (a.order === "next") order = ++lastOrder;
        else if (a.order !== undefined) {
          order = a.order;
          step = lastOf(order)?.stepOrder ?? -1;
        } else if (a.promptMessageId !== undefined) {
          const prompt = message(ctx, a.promptMessageId);
          if (!prompt || prompt.thread !== t._id) throw bad(`parent message ${a.promptMessageId} not found`);
          if (STATUS[prompt.status] === "failed") failure = prompt.error ?? "The prompt message failed";
          order = prompt.order;
          step = lastOf(order)!.stepOrder;
        } else if (a.messages[0]?.message.role !== "user") {
          const last = lastOf();
          if (last) [order, step] = [last.order, last.stepOrder];
        }
        let usage = t.usage;
        const messages = a.messages.map(({ message: given, status, text: _, usage: used, model, provider, finishReason, error, ...fields }, i) => {
          if (given.role === "user" && !(i === 0 && a.order !== undefined)) [order, step] = [++lastOrder, 0];
          else [order, step] = [Math.max(order, 0), step + 1];
          const stored = storedMessage(given);
          const { parts, overlay } = splitContent(stored);
          const tokens = used && splitUsage(used);
          if (tokens) usage = main.addUsage(usage, tokens.usage);
          const id = ctx.db.insert(
            "messages",
            defined({ thread: t._id, order, stepOrder: step, role: stored.role, parts, text: main.textOf(parts), status: failure !== undefined ? ("failed" as const) : (status ?? "success"), error: failure ?? error, userId, agentName: a.agentName, model, provider, finishReason, usage: tokens?.usage }),
          );
          const details: Details = { ...(overlay ? { content: overlay } : {}), fields: defined({ ...fields, usage: tokens?.kept, messageOptions: stored.providerOptions }) as Kept };
          writeDetails(ctx, id, details, false);
          return docOf(ctx, ctx.db.get(id)!, details);
        });
        ctx.db.patch(t._id, { lastOrder: Math.max(lastOrder, order), updatedAt: ctx.now, ...(usage !== t.usage ? { usage } : {}) });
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
        const { message: given, status, error, model, provider, finishReason, ...fields } = a.patch;
        const before = detailsDb(ctx).get(detailsId(m._id));
        const stored = given && storedMessage(given);
        const split = stored && splitContent(stored);
        ctx.db.patch(m._id, { ...defined({ status, error, model, provider, finishReason }), ...(stored && split ? { role: stored.role, parts: split.parts, text: main.textOf(split.parts) } : {}) });
        const { messageOptions, ...kept } = before?.fields ?? {};
        const options = stored ? stored.providerOptions : messageOptions;
        const content = split ? split.overlay : before?.content;
        writeDetails(ctx, m._id, { ...(content ? { content } : {}), fields: defined({ ...kept, ...fields, messageOptions: options }) as Kept });
        return docOf(ctx, ctx.db.get(m._id)!);
      },
    }),

    deleteByIds: mutation({
      args: { messageIds: v.array(v.string()) },
      handler: (ctx, a): string[] => {
        const found = [...new Set(a.messageIds)].flatMap((id) => message(ctx, id) ?? []);
        for (const m of found) deleteMessage(ctx, m);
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
        let last: Row | undefined;
        for (let n = 0; ; n++) {
          const m = from(a.startOrder, a.startStepOrder ?? 0).first() ?? after().first();
          const isDone = !m || !inRange(m);
          // A message and its details are read twice each.
          if (isDone || n === 64 || (n && fitting(ctx) < 4)) return { isDone, ...(last ? { lastOrder: last.order, lastStepOrder: last.stepOrder } : {}) };
          deleteMessage(ctx, (last = m));
        }
      },
    }),

    /**
     * Deletes the details of messages deleted by a component that does not know them: the main entry's, or an earlier
     * release's, after a rollback. A batch per job, over every message of the shard with details.
     */
    purgeOrphans: mutation({ args: {}, handler: (ctx) => purge(ctx, null) }),
    _purgeOrphans: internalMutation({ args: { cursor: v.string() }, handler: (ctx, a) => purge(ctx, a.cursor || null) }),
  },
};

function purge(ctx: Ctx, cursor: string | null): void {
  const table = ctx.db as unknown as { query(t: "messageDetails"): OrderedQuery<main.MessagesInfo> };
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
    if (message(ctx, messageId(d._id))) kept++;
    else detailsDb(ctx).delete(d._id);
  }
  if (next !== null) ctx.scheduler.runAfter(0, "messages:_purgeOrphans", { cursor: next });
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
