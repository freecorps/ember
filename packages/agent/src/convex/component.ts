// The component of `/convex`: the main one's tables, functions and dashboard, a table beside them for what an AI SDK
// message has and Ember's parts do not, and `@convex-dev/agent` 0.7.14's functions under its own module paths, so that
// `ctx.runQuery(components.agent.threads.getThread, ...)` keeps working.
import { defineComponent, defineSchema, defineTable, EmberError, paginationOptsValidator, stableHash, v, type ComponentApi, type OrderedQuery, type PaginationOpts, type PaginationResult } from "@freecorps/ember-server";
import { encodeJsonStable } from "@freecorps/ember-values";
import * as main from "../component.ts";
import { DELETE_BATCH, deleteSome, fitting, internalMutation, message, mustThread, mutation, query, thread, type Ctx, type ReadCtx } from "../component.ts";
import { extractText, isTool, joinContent, splitContent, storedMessage, type Overlay } from "./content.ts";
import { vMessage, vMessagePatch, vMessageStatus, vMessageWithMetadata, vThreadStatus, type Message, type MessageDoc, type MessageStatus, type ThreadDoc, type Usage } from "./validators.ts";

type Row = main.MessageDoc;
/** The fields of a doc that are not the row's: as they were saved. */
type Kept = Pick<MessageDoc, "providerMetadata" | "sources" | "warnings" | "reasoning" | "reasoningDetails" | "providerOptions" | "usage"> & { messageOptions?: Message["providerOptions"] };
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
          const row = ctx.db.get(id)!;
          writeDetails(ctx, row, details, false);
          return docOf(ctx, row, details);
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
