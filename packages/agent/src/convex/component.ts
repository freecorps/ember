// The component of `/convex`: the main one's tables, functions and dashboard, a table beside them for what an AI SDK
// message has and Ember's parts do not, and `@convex-dev/agent` 0.7.14's functions under its own module paths, so that
// `ctx.runQuery(components.agent.threads.getThread, ...)` keeps working.
import { defineComponent, defineSchema, defineTable, EmberError, paginationOptsValidator, stableHash, unsafeRef, v, type ComponentApi, type Infer, type OrderedQuery, type PaginationOpts, type PaginationResult } from "@freecorps/ember-server";
import { decodeJson, encodeJson, encodeJsonStable } from "@freecorps/ember-values";
import * as main from "../component.ts";
import { DELETE_BATCH, deleteSome, fitting, internalMutation, message, mustThread, mutation, query, thread, type Ctx, type ReadCtx } from "../component.ts";
import { LOOKUP, planAnswers, stepWaits } from "./approvals.ts";
import { extractText, isTool, joinContent, sortedByThread, splitContent, storedMessage, type Overlay } from "./content.ts";
import { append, deleteChunks, endStream, heartbeat, listDeltas, moveStream, openStream, rearm, sibling, stepSaved, streamMessage, streamTables, theStream, timedOut } from "./streams.ts";
import { vMessage, vMessagePatch, vMessageStatus, vMessageWithMetadata, vProviderOptions, vThreadStatus, vToolResultOutput, vToolResultPart, type Message, type MessageDoc, type MessageStatus, type MessageWithMetadata, type StreamDelta, type StreamMessage, type ThreadDoc, type Usage } from "./validators.ts";

type Row = main.MessageDoc;
/** The fields of a doc that are not the row's: as they were saved. */
type Kept = Pick<MessageDoc, "providerMetadata" | "sources" | "warnings" | "reasoning" | "reasoningDetails" | "providerOptions" | "usage"> & {
  messageOptions?: Message["providerOptions"];
};
type Details = { content?: Overlay; fields?: Kept };
/** `of`: the content they belong to (`contentKey`). */
type StoredDetails = Details & { of: string };
/** An approved call that a generation began to run. `at`: the message with its result, once that is saved. */
type Claim = { approvalId: string; run: string; at?: string | undefined };

const schema = defineSchema({
  tables: {
    ...main.schema.tables,
    /**
     * What a message has besides its row, for the messages that have any. No index: the row's `_id` is the message's
     * with this table's prefix, so a read of it never waits for a backfill after a rollback. `v.any()`: what they hold
     * may grow, the table's shape does not. `of`: `contentKey` of the message they were written for. No other
     * column: an earlier release refuses its own schema while a row has one it does not know.
     */
    messageDetails: defineTable({ of: v.string(), content: v.optional(v.any()), fields: v.optional(v.any()) }),
    /**
     * Of each message that asked for approvals, which of its calls a generation began to run, and none of what they say.
     * Its `_id` is the message's too. Written with the message, so that its absence says that nobody can tell what ran,
     * and nothing runs (`claimApproval`). A release that does not know the table leaves it as it is.
     */
    approvalClaims: defineTable({ claims: v.array(v.object({ approvalId: v.string(), run: v.string(), at: v.optional(v.string()) })) }),
    ...streamTables,
  },
});
// A helper of the main component takes this one's ctx: it has its tables and more.
type Db = { get(id: string): StoredDetails | null; insert(table: "messageDetails", doc: StoredDetails, options: { id: string }): string; replace(id: string, doc: StoredDetails): void; delete(id: string): void };
const detailsDb = (ctx: ReadCtx) => ctx.db as unknown as Db;
const detailsId = (message: string) => sibling(message, "messageDetails");
const messageId = (details: string) => sibling(details, "messages");
const claimsDb = (ctx: ReadCtx) => ctx.db as unknown as { get(id: string): { _id: string; claims: Claim[] } | null; insert(table: "approvalClaims", doc: { claims: Claim[] }, options: { id: string }): string; patch(id: string, doc: { claims: Claim[] }): void; delete(id: string): void };
const claimsId = (message: string) => sibling(message, "approvalClaims");
/**
 * What a message says, as a short text. A component that does not know the details (the main entry's, an earlier
 * release's) may write another content in the row (`retry`, a seal): the details of the one before are then nobody's.
 */
function contentKey(m: Row): string {
  const s = encodeJsonStable([m.role, m.parts, m.status, m.error ?? null, m.model ?? null, m.provider ?? null, m.finishReason ?? null, m.usage ?? null, m.sealedAt ?? null]);
  return `${stableHash(s).toString(36)}-${s.length.toString(36)}`;
}
/** Why a generation has ended, if it has: its open row (`pendingId`) is not its own any more. */
function stoppedOf(ctx: Ctx, { pendingId, runId }: { pendingId: string; runId: string }): { stopped?: string } {
  const m = message(ctx, pendingId);
  return m && main.owned(ctx, m._id, runId) ? {} : { stopped: m?.error ?? "The generation has ended" };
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

/** `zeroAccessHistory` of the main entry: its content is not in the row any more, or was dropped. */
const isSealed = (m: Row) => m.sealed !== undefined || m.sealedAt !== undefined;
const sealedPrompt = (id: string) => bad(`message ${id} is sealed (zeroAccessHistory): its content cannot be given to a model`);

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
    stream: streamMark(ctx, m),
  }) as MessageDoc;
}

const threadDoc = (t: main.ThreadDoc): ThreadDoc => defined({ _id: t._id as string, _creationTime: t._creationTime, userId: t.userId, title: t.title, summary: t.summary, status: t.status }) as ThreadDoc;

const asks = ({ content }: { content?: Overlay | undefined }): boolean => !!content?.approvals?.some((o) => o.part.type === "tool-approval-request");
/** Writes (or removes) what `m` has besides its row, as the row is now. */
function writeDetails(ctx: Ctx, m: Row, { content, fields }: Details, known = true) {
  const db = detailsDb(ctx);
  const at = detailsId(m._id);
  const more = { ...(content ? { content } : {}), ...(fields && Object.keys(fields).length ? { fields } : {}) };
  const there = known ? db.get(at) : null;
  if (!Object.keys(more).length) return void (there && db.delete(at));
  const doc = { of: contentKey(m), ...more };
  try {
    // Not again for one that asked before: if its claims are gone, nobody can tell what was begun, and nothing is.
    if (asks({ content }) && !(there && asks(there)) && !claimsDb(ctx).get(claimsId(m._id))) claimsDb(ctx).insert("approvalClaims", { claims: [] }, { id: claimsId(m._id) });
    if (there) return db.replace(at, doc);
    db.insert("messageDetails", doc, { id: at });
  } catch (e) {
    if (!(e instanceof Error) || !/maxIdAgeMs/.test(e.message)) throw e;
    throw bad(`message ${m._id} is too old to get content or metadata Ember's parts do not hold (over 30 days): save a new message instead`);
  }
}

// ---------------------------------------------------------------------------------------------------------- links

/**
 * Where a row comes from, in its `runId`: the generation that made it (`run`), the message it answers (`to`), which of
 * the replies to that one it is a step of (`key`) and which of the run's saves wrote it (`save`). A row the app saved with
 * `promptMessageId` has only `to`. The main entry's component reads `runId` of a row under way only, and clears it on the
 * rows it ends or seals: a `key` is a hash of what was asked. `cut`, on a prompt: the replies to it that are being deleted (`Cut`).
 * `stream`: the end of the id of the stream the generation writes, on the row that is under way, and on those it ended
 * with: a reader that sees one of these needs the stream no more. The other steps have none, as it still goes on; but the
 * first, where the stream starts, has it with a `+`.
 */
type Link = { run?: string | undefined; to?: string | undefined; key?: string | undefined; save?: string | undefined; cut?: string | undefined; stream?: string | undefined };
const linked = (l: Link): string | undefined => [l.run, l.to, l.key, l.save, l.cut, l.stream].map((x) => x ?? "").join("|").replace(/\|+$/, "") || undefined;
function linkOf({ runId = "" }: { runId?: string | undefined }) {
  const [run = "", to = "", key = "", save = "", cut = "", stream = ""] = runId.split("|");
  return { run, to, key, save, cut, stream };
}
/** The id of the stream in a row's link. */
function streamOf(m: Row): string | undefined {
  const { stream } = linkOf(m);
  return stream ? sibling(m._id, "streams", stream.replace("+", "")) : undefined;
}
/** What a doc says of the stream of its row: `live` while it goes on. */
function streamMark(ctx: ReadCtx, m: Row): MessageDoc["stream"] {
  const streamId = streamOf(m);
  return streamId === undefined ? undefined : { streamId, live: STATUS[m.status] === "pending" || (linkOf(m).stream.endsWith("+") && !!theStream(ctx, streamId)) };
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
function rowOf({ message: given, status, text: _, usage: used, model, provider, finishReason, error, ...fields }: MessageWithMetadata, who: Who, failure?: string) {
  const stored = storedMessage(given);
  const { parts, overlay } = splitContent(stored);
  const tokens = used && splitUsage(used);
  return {
    row: defined({ role: stored.role, parts, text: main.textOf(parts), status: failure !== undefined ? ("failed" as const) : (status ?? "success"), error: failure ?? error, userId: who.userId, agentName: who.agentName, model, provider, finishReason, usage: tokens?.usage }),
    details: { ...(overlay ? { content: overlay } : {}), fields: defined({ ...fields, usage: tokens?.kept, messageOptions: stored.providerOptions }) as Kept } satisfies Details,
    usage: tokens?.usage,
  };
}
type At = { order: number; stepOrder: number };
type StepOf = { _id: string; calls: readonly string[] };
/** The last of `steps` that made every call that a tool message has a result of: the main entry gives the model the two together. */
const answeredBy = (row: { role: string; parts: Row["parts"] }, steps: readonly StepOf[]): string | undefined => {
  const ids = row.role === "tool" ? resultsOf(row) : [];
  return ids.length ? steps.findLast((s) => ids.every((id) => s.calls.includes(id)))?._id : undefined;
};
/** `steps`: those that the message may have the results of, the last one last. */
function insertRow(ctx: Ctx, t: Row["thread"], at: At, { row, details }: ReturnType<typeof rowOf>, link: Link, steps: readonly StepOf[] = []): MessageDoc {
  const saved = ctx.db.get(ctx.db.insert("messages", defined({ thread: t, ...at, ...row, runId: linked(link), answers: answeredBy(row, steps) })))!;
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
  const steps: StepOf[] = [];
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
    steps.push({ _id: prompt._id, calls: callsOf(prompt) });
  } else if (a.messages[0]?.message.role !== "user") {
    const last = lastOf(ctx, t._id);
    if (last) {
      [order, step] = [last.order, last.stepOrder];
      steps.push({ _id: last._id, calls: callsOf(last) });
    }
  }
  let usage = t.usage;
  const messages = a.messages.map((given, i) => {
    if (given.message.role === "user" && !(i === 0 && a.order !== undefined)) [order, step] = [++lastOrder, 0];
    else [order, step] = [Math.max(order, 0), step + 1];
    const x = rowOf(given, who, failure);
    if (x.usage) usage = main.addUsage(usage, x.usage);
    const saved = insertRow(ctx, t._id, { order, stepOrder: step }, x, { to: a.promptMessageId }, steps);
    steps.push({ _id: saved._id, calls: callsOf(x.row) });
    return saved;
  });
  ctx.db.patch(t._id, { lastOrder: Math.max(lastOrder, order), updatedAt: ctx.now, ...(usage !== t.usage ? { usage } : {}) });
  return { messages, at: { order, stepOrder: step } };
}

// ----------------------------------------------------------------------------------------------------- generations

/**
 * A step a generation of `/convex` is about to make: a row like the one a step of the main entry's `Agent` streams into,
 * so that what stops, lists or deletes one does the other. `runId` is the generation's, the same for all its steps.
 */
function openStep(ctx: Ctx, t: Row["thread"], at: At, who: Who, runId: string, stream?: string): MessageDoc {
  const id = ctx.db.insert("messages", defined({ thread: t, ...at, role: "assistant" as const, parts: [], text: "", status: "streaming" as const, runId, userId: who.userId, agentName: who.agentName }), stream === undefined ? undefined : { id: sibling(stream, "messages") as Row["_id"] });
  return docOf(ctx, ctx.db.get(id)!, null);
}
const vStreamed = v.object({ model: v.optional(v.string()), provider: v.optional(v.string()), providerOptions: v.optional(vProviderOptions) });
/** The first of a generation, whose `stream`, if it writes one, starts with it: their ids have the same end. */
function openFirst(ctx: Ctx, t: Row["thread"], at: At, who: Who, link: Link, stream: Infer<typeof vStreamed> | undefined): { pending: MessageDoc; runId: string; streamId?: string } {
  const s = stream && openStream(ctx, { thread: t, ...at }, defined({ ...who, ...stream }));
  const runId = linked({ ...link, stream: s?.name })!;
  return { pending: openStep(ctx, t, at, who, runId, s?.id), runId, ...(s ? { streamId: s.id } : {}) };
}
const callsOf = (m: Pick<Row, "parts">) => m.parts.flatMap((p) => (p.type === "tool-call" ? [p.toolCallId] : []));
const resultsOf = (m: Pick<Row, "parts">) => m.parts.flatMap((p) => (p.type === "tool-result" ? [p.toolCallId] : []));
/** The content of a row, for its parts: no URL of a file. */
const contentOf = (ctx: ReadCtx, m: Row) => joinContent(m.role, m.parts, detailsOf(ctx, m)?.content, () => null);
type Decision = { type: string; approvalId: string; approved: boolean };
/** The decisions a tool message has: Ember's parts say nothing of them. */
const decisionsOf = (ctx: ReadCtx, m: Row): Decision[] => (m.role === "tool" ? (contentOf(ctx, m) as unknown as Decision[]).filter((p) => p.type === "tool-approval-response") : []);
type ResultPart = { type: string; toolCallId?: string };
const resultIn = (ctx: ReadCtx, m: Row | null, toolCallId: string) => (m ? (contentOf(ctx, m) as unknown as ResultPart[]).find((p) => p.type === "tool-result" && p.toolCallId === toolCallId) : undefined);
/**
 * Where a result goes that does not fit in the message with its decision: before what its generation is about to say, or
 * after all when it has ended. Not after what another one said since: a provider wants a result before that.
 */
function placeOfResult(ctx: Ctx, decision: Row, a: { pendingId: string; runId: string }): number {
  const last = lastOf(ctx, decision.thread, decision.order)!.stepOrder;
  const open = message(ctx, a.pendingId);
  if (open && open.order === decision.order && main.owned(ctx, open._id, a.runId)) {
    ctx.db.patch(open._id, { stepOrder: last + 1 });
    moveStream(ctx, streamOf(open), last + 1);
    return open.stepOrder;
  }
  const since = rowsWithin(ctx, () => ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", decision.thread).eq("order", decision.order).gt("stepOrder", decision.stepOrder)));
  for (let next = since.next(); ; next = since.next()) {
    if (next.done ? !next.value : next.value.role !== "tool" && next.value.status !== "failed") throw new EmberError("DocumentTooLarge", "agent: the result does not fit in the message with the decision, and the thread went on after it");
    if (next.done) return last + 1;
  }
}
const approval = (id: string) => `approval ${id}`;
/** What a step waits for the app to send, by what answers it: a result of a call, a decision. */
function waitingFor(ctx: ReadCtx, m: Row): Set<string> {
  if (!callsOf(m).some((id) => !resultsOf(m).includes(id))) return new Set();
  const { approvals, outputs } = stepWaits([{ content: contentOf(ctx, m) }]);
  return new Set([...outputs, ...approvals.values(), ...[...approvals.keys()].map(approval)]);
}

/** What a look at a prompt's answers keeps free of the read budget, in documents: for what follows it in the transaction. */
const SPARE = 3;
/** The rows of `range`, while the budget has room for them; its return: whether these were all. */
function* rowsWithin(ctx: ReadCtx, range: () => OrderedQuery<main.MessagesInfo>): Generator<Row, boolean> {
  let cursor: string | null = null;
  for (let numItems = 4; ; numItems = Math.min(numItems * 4, 256)) {
    const { bytesRead, documentsRead } = ctx.meta.getTransactionMetrics();
    // A page reads one row more than it gives.
    const room = bytesRead.remaining - (SPARE + 1) * main.DOCUMENT_SIZE;
    if (cursor !== null && (room <= 0 || documentsRead.remaining < SPARE_DOCUMENTS)) return false;
    const r: PaginationResult<Row> = range().paginate({ numItems, cursor, maximumBytesRead: Math.max(1, room) });
    yield* r.page;
    if (r.isDone) return true;
    cursor = r.continueCursor;
  }
}
/** What is kept of a row that comes after a reply: enough to tell whether it answers a call of it. */
type Later = { to: string; app: boolean; calls: string[]; /** The calls and approvals it answers. */ answers: string[] };
/**
 * A look at a prompt's answers that one transaction could not end: the generation's action goes on with it (`begin`).
 * `top`: the last message of the order when it began; another one there now, and the look begins again. `ids`: what is to
 * be deleted, once that is known, and `token` whose deletion it is (`Cut`); `gone`: it was, over several transactions,
 * in which the same call made elsewhere may have answered. `ready`: all was read, only the budget was short.
 */
type Look = { top?: string; before?: number; later?: Later[]; after?: number; chain?: string[]; calls?: Array<[id: string, goes: boolean]>; last?: string; ids?: string[]; token?: string; gone?: boolean; ready?: boolean };
const topOf = (ctx: ReadCtx, prompt: Row) => {
  const m = lastOf(ctx, prompt.thread, prompt.order);
  return m ? `${m._id}:${m.status}` : "";
};
const answers = (ctx: ReadCtx, prompt: Row) => (from: number, to: number, order: "asc" | "desc") => () =>
  ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", prompt.thread).eq("order", prompt.order).gt("stepOrder", from).lt("stepOrder", to)).order(order);

/**
 * The finished reply `key` to a prompt, if there is one: its last good step, when the model does not go on from it, as
 * it does from a tool's result, or once a call the app answers has its result, or its decision. Read from the newest row.
 *
 * A result the app saved is for the last call before it with its id, whichever reply that call is of; saved with the
 * call's message as its `promptMessageId`, for that one.
 */
function finishedReply(ctx: ReadCtx, prompt: Row, key: string, look: Look): { reply: Row | null } | { look: Look } {
  const later = [...(look.later ?? [])];
  let before = look.before ?? Infinity;
  const rows = rowsWithin(ctx, answers(ctx, prompt)(prompt.stepOrder, Math.min(before, Number.MAX_SAFE_INTEGER), "desc"));
  for (;;) {
    const next = rows.next();
    if (next.done) return next.value ? { reply: null } : { look: { before, later } };
    const m = next.value;
    before = m.stepOrder;
    if (m.status !== "success") continue;
    const l = linkOf(m);
    if (l.key !== key || l.to !== prompt._id) {
      later.push({ to: l.to, app: !l.run, calls: callsOf(m), answers: [...resultsOf(m), ...decisionsOf(ctx, m).map((p) => approval(p.approvalId))] });
      continue;
    }
    if (m.role !== "assistant") return { reply: null };
    const waiting = waitingFor(ctx, m);
    if (!waiting.size) return { reply: m };
    for (const x of later.reverse()) {
      if (x.to === m._id ? x.calls.length + x.answers.length > 0 : x.app && (!x.to || x.to === prompt._id) && x.answers.some((id) => waiting.has(id))) return { reply: null };
      for (const id of x.calls) waiting.delete(id);
    }
    return { reply: m };
  }
}

type Whose = { key: string; /** Of a call that asks for nothing but an answer: a keyless message its agent saved there is its reply too, as in Convex. */ plain?: string | undefined };
/**
 * What a reply to a prompt is made of, oldest first: its steps, what answers any of them, and what answers that, whoever
 * saved it; the results the app saved for its calls (as `finishedReply` tells them). `upTo`: only up to that step, of a
 * reply that is being deleted; else nothing, unless its last good message ends it.
 */
function replyChain(ctx: ReadCtx, prompt: Row, { key, plain }: Whose, look: Look, upTo?: number): { chain: string[]; upTo: number } | { look: Look } {
  const chain = new Set(look.chain);
  const calls = new Map(look.calls);
  let { after = prompt.stepOrder, last } = look;
  const rows = rowsWithin(ctx, answers(ctx, prompt)(after, upTo === undefined ? Number.MAX_SAFE_INTEGER : upTo + 1, "asc"));
  for (;;) {
    const next = rows.next();
    if (next.done) {
      if (!next.value) return { look: { after, chain: [...chain], calls: [...calls], ...(last !== undefined ? { last } : {}) } };
      break;
    }
    const m = next.value;
    after = m.stepOrder;
    if (STATUS[m.status] === "pending") continue;
    const l = linkOf(m);
    const results = resultsOf(m);
    const goes =
      m.role === "tool" && !l.run && (!l.to || l.to === prompt._id)
        ? results.length > 0 && results.every((id) => calls.get(id))
        : l.to === prompt._id
          ? l.key === key || (!l.key && plain !== undefined && m.agentName === plain)
          : chain.has(l.to);
    if (goes) chain.add(m._id);
    if (m.status !== "success") continue;
    for (const id of callsOf(m)) calls.set(id, goes);
    // A result the app saved ends nothing and begins nothing: one saved twice, or late, comes after the answer.
    if (goes && (m.role !== "tool" || l.run)) last = m._id;
  }
  const end = last === undefined ? null : message(ctx, last);
  const ends = upTo !== undefined || (end?.role === "assistant" && !waitingFor(ctx, end).size);
  return { chain: ends ? [...chain] : [], upTo: after };
}

/** A reply that is being deleted, up to a step; `token`: by which deletion, for no other one to say that it ended. */
type Cut = { upTo: number; token: string };
const cutsOf = (prompt: Row) =>
  new Map(linkOf(prompt).cut.split(",").flatMap((x): Array<[key: string, cut: Cut]> => {
    const [key, upTo, token] = x.split(":");
    return key && token ? [[key, { upTo: Number(upTo), token }]] : [];
  }));
function setCuts(ctx: Ctx, prompt: Row, cuts: Map<string, Cut>) {
  if (STATUS[prompt.status] === "pending") return; // its `runId` is its run's
  ctx.db.patch(prompt._id, { runId: linked({ ...linkOf(prompt), cut: [...cuts].map(([key, c]) => `${key}:${c.upTo}:${c.token}`).join(",") }) });
}
/** Says that the deletion `token` ended, if it is still the one under way. */
function endCut(ctx: Ctx, prompt: Row, token: string) {
  const cuts = [...cutsOf(prompt)];
  const others = cuts.filter(([, c]) => c.token !== token);
  if (others.length < cuts.length) setCuts(ctx, prompt, new Map(others));
}
/** Deletes `ids` from the last one, as many as a transaction may: what is left. A result goes before its call, and what answers one stops. */
function deleteLast(ctx: Ctx, ids: string[]): string[] {
  const left = [...ids];
  const gone = new Set<string>();
  let t: Row["thread"] | undefined;
  // A message and its details are read twice each; the rest is for what follows.
  for (let n = 0; n < DELETE_BATCH && left.length && fitting(ctx) >= 6; n++) {
    const m = message(ctx, left.pop()!);
    if (!m) continue;
    deleteMessage(ctx, m);
    gone.add(m._id);
    t = m.thread;
  }
  if (t) for (const m of underWayIn(ctx, t)) if (gone.has(linkOf(m).to)) end(ctx, m, "Restarting");
  return left;
}

/** The rows a repeated save (`saveStep`) had written, when its answer was lost; null when it had not. */
function savedBefore(ctx: ReadCtx, t: Row["thread"], a: { order: number; runId: string; save: number; messages: unknown[]; next: boolean }, first: Row | null): { messages: MessageDoc[]; pending: MessageDoc | null } | { stopped: string } | null {
  const { run } = linkOf(a);
  const inOrder = () => ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", t).eq("order", a.order).gte("stepOrder", first?.stepOrder ?? 0));
  const found: Row[] = [];
  for (const m of rowsWithin(ctx, () => inOrder().order(first ? "asc" : "desc"))) {
    const l = linkOf(m);
    if (l.run !== run || !l.save) continue;
    if (Number(l.save) === a.save) found.push(m);
    else if (!first) break;
    if (found.length === a.messages.length) break;
  }
  if (!found.length) return null;
  if (!first) found.reverse();
  const messages = found.map((m) => docOf(ctx, m));
  if (!a.next) return { messages, pending: null };
  const opened = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", t).eq("order", a.order).gt("stepOrder", found.at(-1)!.stepOrder)).first();
  if (opened?.runId === a.runId && opened.status === "streaming") return { messages, pending: docOf(ctx, opened, null) };
  return { stopped: (opened?.runId === a.runId ? opened.error : undefined) ?? "The pending message is gone" };
}

// -------------------------------------------------------------------------------------------------------- deletes

function deleteDetails(ctx: Ctx, m: Row) {
  const at = detailsId(m._id);
  if (detailsDb(ctx).get(at)) detailsDb(ctx).delete(at);
  const claims = claimsId(m._id);
  if (claimsDb(ctx).get(claims)) claimsDb(ctx).delete(claims);
}
/** A message and all it has. Its generation, if any, stops: its job is cancelled, its next write finds no message. */
function deleteMessage(ctx: Ctx, m: Row) {
  if (m.job) ctx.scheduler.cancel(m.job);
  main.clearDeltas(ctx, m);
  dropStream(ctx, m);
  deleteDetails(ctx, m);
  ctx.db.delete(m._id);
}
const running = (ctx: ReadCtx, t: Row["thread"], status: "pending" | "streaming") => ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", t).eq("status", status)).collect();
const underWayIn = (ctx: Ctx, t: Row["thread"]) => [...running(ctx, t, "pending"), ...running(ctx, t, "streaming")];
/** Deletes the stream a row under way is written with: its next delta finds none, and its action stops. */
function dropStream(ctx: Ctx, m: Row) {
  const id = STATUS[m.status] === "pending" && streamOf(m);
  if (id) endStream(ctx, id, false);
}
/**
 * Stops what is being generated in the orders of deleted messages, as Convex: nothing answers a prompt that is gone.
 * What it streamed goes too, where `main.stop` would keep it: the row does not say whether its agent seals its history.
 */
function stopGenerations(ctx: Ctx, deleted: Row[]) {
  for (const t of new Set(deleted.map((m) => m.thread))) {
    const orders = new Set(deleted.flatMap((m) => (m.thread === t ? [m.order] : [])));
    for (const m of underWayIn(ctx, t)) {
      if (!orders.has(m.order)) continue;
      main.clearDeltas(ctx, m);
      dropStream(ctx, m);
      main.stop(ctx, m, "Message deleted", false);
    }
  }
}
/** Ends a message under way with what it had streamed: with an `error`, failed. */
function end(ctx: Ctx, m: Row, error?: string) {
  main.stop(ctx, m, error ?? "", false);
  ctx.db.patch(m._id, error === undefined ? { status: "success", error: undefined, runId: m.runId?.includes("|") ? m.runId : undefined } : { status: "failed" });
  keepStreamed(ctx, m);
}
/** The error of a reply that ended well by hand, when not all that its stream had said could be kept. */
const NOT_KEPT = "agent: not all of what the reply had said could be stored";
type Said = ReturnType<typeof rowOf>;
/**
 * Stores what `make` gives in the row `messageId`, or in a new one after it at `stepOrder`; its id, or null when it was
 * refused. In a transaction of its own inside this one, so that whatever refuses it (a key the engine does not take, a
 * document over the project's limit, one too deep to go through) leaves nothing of it, and what ends the reply goes on.
 */
function keepRow(ctx: Ctx, messageId: string, make: () => Said, stepOrder?: number): string | null {
  try {
    const x = make();
    const said = encodeJson([x.row, x.details] as never);
    if (said.length > main.DOCUMENT_SIZE / 4) return null;
    return ctx.runMutation(unsafeRef<"mutation">("streams:_keep"), defined({ messageId, said, stepOrder })) as string;
  } catch {
    return null;
  }
}
/**
 * After something stopped `was`, a row that was under way: what its stream said in the steps that no save has is stored in
 * it, and in rows after it, with its status. Its stream is deleted. What cannot be stored is left out, with all after it,
 * and the reply has failed then, whatever ended it: whatever a reply said, it can be stopped.
 */
function keepStreamed(ctx: Ctx, was: Row) {
  const id = streamOf(was);
  const m = id ? message(ctx, was._id) : null;
  if (!id || !m || STATUS[m.status] === "pending") return;
  const s = theStream(ctx, id);
  const { said, all } = endStream(ctx, id, true);
  const status = m.status === "success" ? "success" : "failed";
  const as = ({ role, content, sources }: (typeof said)[number], end: { status: "success" | "failed"; error?: string | undefined }) => rowOf(defined({ message: { role, content } as Message, sources, ...end, model: s?.by.model, provider: s?.by.provider }) as MessageWithMetadata, m);
  const step = said.length > 1 ? lastOf(ctx, m.thread, m.order)!.stepOrder : 0;
  const kept: Array<{ id: string; said: (typeof said)[number] }> = [];
  let refused = !all;
  for (const [i, x] of said.entries()) {
    // Its text at least, when it is a call that cannot be stored: a reader has seen it.
    const text = x.role === "assistant" ? x.content.filter((p) => p.type === "text") : [];
    const store = (said: typeof x) => {
      const id = keepRow(ctx, m._id, () => as(said, { status, error: m.error }), i > 0 ? step + i : undefined);
      if (id !== null) kept.push({ id, said });
      return id !== null;
    };
    if (store(x)) continue;
    refused = true;
    if (text.length && text.length < x.content.length) store({ ...x, content: text });
    break;
  }
  if (!refused || status === "failed") return;
  const failed = { status: "failed", error: NOT_KEPT } as const;
  if (!kept.length) ctx.db.patch(m._id, failed);
  for (const x of kept) if (keepRow(ctx, x.id, () => as(x.said, failed)) === null) ctx.db.patch(message(ctx, x.id)!._id, failed);
}
/** One batch of a thread's deletion; the thread's row goes with the last one. */
function deleteThreadStep(ctx: Ctx, threadId: string, max?: number): boolean {
  const t = thread(ctx, threadId);
  if (!t) return true;
  if (deleteSome(ctx, t._id, (m) => (dropStream(ctx, m), deleteDetails(ctx, m)), max)) return false;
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

/** `f` of the main entry's component, which may stop the row `messageId`, or the ones of a thread: their streams end too. */
function keeping(ctx: Ctx, messageId: string, threadId: string, seal: boolean | undefined, f: () => unknown): unknown {
  const one = message(ctx, messageId);
  const t = one ? null : thread(ctx, threadId);
  const rows = (one ? [one] : t ? running(ctx, t._id, "streaming") : []).filter((m) => STATUS[m.status] === "pending" && streamOf(m));
  const r = f();
  for (const m of rows) {
    if (seal && STATUS[message(ctx, m._id)?.status ?? "failed"] !== "pending") dropStream(ctx, m);
    else keepStreamed(ctx, m);
  }
  return r;
}

const threadId = v.string();
const deleteThreadArgs = { threadId, limit: v.optional(v.number().int().min(1)) };

const vPurged = v.union(v.literal("messageDetails"), v.literal("streams"), v.literal("streamChunks"), v.literal("approvalClaims"));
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
      return keeping(ctx, a.messageId ?? "", a.threadId ?? "", seal, () => call(lib.abort, ctx, a));
    }),
    expireRuns: over(lib.expireRuns, (ctx, a: { messageId: string; maxRunMs: number; zeroAccess?: boolean }) => {
      const m = a.zeroAccess ? message(ctx, a.messageId) : null;
      for (const x of m ? running(ctx, m.thread, "streaming") : []) if (main.runExpired(ctx, x, a.maxRunMs)) main.clearDeltas(ctx, x);
      return keeping(ctx, "", message(ctx, a.messageId)?.thread ?? "", a.zeroAccess, () => call(lib.expireRuns, ctx, a));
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
     * and nothing is written; with `regenerate` that one is deleted, for the new one to take its place. `look`: this
     * transaction could not read, or delete, all it has to; called again with it, it goes on.
     *
     * A reply too large to be deleted at once goes from its end, a batch a transaction. Its prompt says so from the first
     * one (`cut`) and a job deletes the rest whatever becomes of the action: the same call, made meanwhile, ends the
     * deletion before it generates, and never goes on from what is left.
     */
    begin: mutation({
      args: {
        threadId,
        userId: v.optional(v.string()),
        agentName: v.optional(v.string()),
        promptMessageId: v.optional(v.string()),
        messages: v.array(vMessageWithMetadata),
        replyKey: v.optional(v.string()),
        /** `Whose.plain` */
        plain: v.optional(v.boolean()),
        regenerate: v.optional(v.boolean()),
        look: v.optional(v.any()),
        /** Writes what it says while it says it (`streams.append`), and who does. Not for a finished reply. */
        stream: v.optional(vStreamed),
      },
      handler: (ctx, a): { messages: MessageDoc[]; pending: MessageDoc; runId: string; streamId?: string } | { reply: MessageDoc } | { look: unknown } => {
        const t = mustThread(ctx, a.threadId);
        const who = { userId: a.userId || t.userId, agentName: a.agentName };
        const run = `${ctx.now.toString(36)}-${Math.floor(ctx.random() * 2 ** 48).toString(36)}`;
        if (a.promptMessageId === undefined) {
          const { messages, at } = save(ctx, a);
          if (at.order < 0) ctx.db.patch(t._id, { lastOrder: 0 });
          return { messages, ...openFirst(ctx, t._id, { order: Math.max(at.order, 0), stepOrder: at.stepOrder + 1 }, who, { run, to: messages.at(-1)?._id }, a.stream) };
        }
        const prompt = message(ctx, a.promptMessageId);
        if (!prompt || prompt.thread !== t._id) throw bad(`parent message ${a.promptMessageId} not found`);
        if (STATUS[prompt.status] === "failed") throw bad(prompt.error ?? "the prompt message failed");
        if (isSealed(prompt)) throw sealedPrompt(prompt._id);
        const key = a.replyKey;
        const underWay = underWayIn(ctx, t._id).filter((m) => m.order === prompt.order);
        const restart = () => {
          for (const m of underWay.splice(0)) end(ctx, m, "Restarting");
        };
        if (key !== undefined) {
          const given = (a.look ?? {}) as Look;
          if (given.ids) {
            const ids = deleteLast(ctx, given.ids);
            if (ids.length) return { look: { ids, token: given.token } };
            endCut(ctx, prompt, given.token!);
            return { look: { gone: true } };
          }
          const gone = given.gone ? { gone: true } : {};
          const look: Look = given.top !== undefined && given.top !== topOf(ctx, prompt) ? gone : given;
          const again = (x: Look) => ({ look: { ...gone, ...x, top: look.top ?? topOf(ctx, prompt) } });
          const cut = cutsOf(prompt).get(key);
          let deleted = false;
          if (!look.ready) {
            if (cut || (a.regenerate && !look.gone)) {
              const r = replyChain(ctx, prompt, { key, plain: a.plain ? a.agentName : undefined }, look, cut?.upTo);
              if ("look" in r) return again(r.look);
              if (r.chain.length) {
                // From the first batch: what goes on in between would answer what is deleted.
                restart();
                const ids = deleteLast(ctx, r.chain);
                deleted = true;
                if (ids.length) {
                  const token = cut?.token ?? run;
                  if (!cut) setCuts(ctx, prompt, cutsOf(prompt).set(key, { upTo: r.upTo, token }));
                  ctx.scheduler.runAfter(0, "generations:_deleteReply", { promptMessageId: prompt._id, token, ids });
                  return { look: { ids, token } };
                }
              }
              if (cut) endCut(ctx, prompt, cut.token);
            } else {
              const r = finishedReply(ctx, prompt, key, look);
              if ("look" in r) return again(r.look);
              const same = (m: Row) => linkOf(m).key === key && linkOf(m).to === prompt._id;
              if (r.reply && !underWay.some(same)) return { reply: docOf(ctx, r.reply) };
            }
            if (fitting(ctx) < 2) return deleted ? { look: { gone: true } } : again({ ready: true });
          }
        }
        restart();
        ctx.db.patch(t._id, { updatedAt: ctx.now });
        return { messages: [], ...openFirst(ctx, t._id, { order: prompt.order, stepOrder: lastOf(ctx, t._id, prompt.order)!.stepOrder + 1 }, who, { run, to: prompt._id, key }, a.stream) };
      },
    }),
    /** The rest of a reply `begin` had begun to delete. (Its key is not in the args: a job is kept after it ran.) */
    _deleteReply: internalMutation({
      args: { promptMessageId: v.string(), token: v.string(), ids: v.array(v.string()) },
      handler: (ctx, a) => {
        const ids = deleteLast(ctx, a.ids);
        const prompt = ids.length ? null : message(ctx, a.promptMessageId);
        if (ids.length) ctx.scheduler.runAfter(0, "generations:_deleteReply", { ...a, ids });
        else if (prompt) endCut(ctx, prompt, a.token);
      },
    }),
    /**
     * Saves a step at the end of the generation's order, its first message in the row opened for it (`messageId`), and
     * with `next` opens the row of the next one. `save`: its number among the run's; one that was made already, whose
     * answer was lost (`again`: the caller saw it fail), is answered as it was, and nothing is written. `stopped`: why
     * nothing was written, once that row, or the prompt, is no longer there for it. The last one deletes the stream.
     */
    saveStep: mutation({
      args: { threadId, order: v.number(), messageId: v.optional(v.string()), runId: v.string(), save: v.number(), again: v.optional(v.boolean()), userId: v.optional(v.string()), agentName: v.optional(v.string()), messages: v.array(vMessageWithMetadata), next: v.boolean() },
      handler: (ctx, a): { messages: MessageDoc[]; pending: MessageDoc | null } | { stopped: string } => {
        const t = thread(ctx, a.threadId);
        const at = t && a.messageId !== undefined ? message(ctx, a.messageId) : null;
        const m = at && main.owned(ctx, at._id, a.runId);
        const link = { ...linkOf(a), save: String(a.save) };
        if (a.next) link.stream = link.stream && a.messageId?.endsWith(`_${link.stream}`) ? `${link.stream}+` : "";
        if (t && !m && (at ? at.runId === linked(link) : a.messageId === undefined && a.again)) {
          const before = savedBefore(ctx, t._id, a, at);
          if (before) return before;
        }
        if (!t || (a.messageId !== undefined ? !m : link.to && !message(ctx, link.to))) return { stopped: at ? (at.error ?? "The pending message has its answer already") : "The prompt message was deleted" };
        const who = { userId: a.userId || t.userId, agentName: a.agentName };
        const given = a.messages.map((x) => rowOf(x, who));
        const messages: MessageDoc[] = [];
        const stream = m && streamOf(m);
        if (stream) a.next ? stepSaved(ctx, stream) : endStream(ctx, stream, false);
        if (m && given[0]) {
          main.clearDeltas(ctx, m);
          ctx.db.patch(m._id, { ...given[0].row, runId: linked(link) });
          const row = ctx.db.get(m._id)!;
          writeDetails(ctx, row, given[0].details, false);
          messages.push(docOf(ctx, row, given[0].details));
        }
        let step = given.length > messages.length || a.next ? (lastOf(ctx, t._id, a.order)?.stepOrder ?? -1) : 0;
        const steps = messages.map((y, i): StepOf => ({ _id: y._id, calls: callsOf(given[i]!.row) }));
        for (const x of given.slice(messages.length)) {
          const saved = insertRow(ctx, t._id, { order: a.order, stepOrder: ++step }, x, a.next ? { ...link, stream: undefined } : link, steps);
          messages.push(saved);
          steps.push({ _id: saved._id, calls: callsOf(x.row) });
        }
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

  /** What a generation says while it says it: `saveStreamDeltas`, `syncStreams`. */
  streams: {
    append: mutation({
      args: { streamId: v.string(), start: v.number(), end: v.number(), parts: v.string(), steps: v.array(v.number()) },
      handler: (ctx, a): { stopped?: string } => (append(ctx, a) ? {} : { stopped: whyStopped(ctx, a.streamId) }),
    }),
    heartbeat: mutation({ args: { streamId: v.string() }, handler: (ctx, { streamId }): { stopped?: string } => (heartbeat(ctx, streamId) ? {} : { stopped: whyStopped(ctx, streamId) }) }),
    /** The streams of a thread, the newest first. The only status is `"streaming"`: one that ended is deleted. */
    list: query({
      args: { threadId, startOrder: v.optional(v.number()), statuses: v.optional(v.array(v.union(v.literal("streaming"), v.literal("finished"), v.literal("aborted")))) },
      handler: (ctx, a): StreamMessage[] => {
        const t = thread(ctx, a.threadId);
        if (!t || (a.statuses && !a.statuses.includes("streaming"))) return [];
        const streams = running(ctx, t._id, "streaming").flatMap((m) => theStream(ctx, streamOf(m) ?? "") ?? []);
        return streams.filter((s) => s.order >= (a.startOrder ?? 0)).sort((x, y) => y.order - x.order || y.stepOrder - x.stepOrder).map(streamMessage);
      },
    }),
    listDeltas: query({
      args: { threadId, cursors: v.array(v.object({ streamId: v.string(), cursor: v.number() })) },
      handler: (ctx, a): { deltas: StreamDelta[]; more?: true } => listDeltas(ctx, a.threadId, a.cursors),
    }),
    /** Stops the generation that writes a stream: what it said is kept. False when it had ended. */
    abort: mutation({ args: { streamId: v.string(), reason: v.string() }, handler: (ctx, a): boolean => stopStream(ctx, a.streamId, a.reason) }),
    /** Those of an order. A generation without a stream goes on, as in Convex. */
    abortByOrder: mutation({
      args: { threadId, order: v.number(), reason: v.string() },
      handler: (ctx, a): boolean => {
        const t = thread(ctx, a.threadId);
        const found = (t ? running(ctx, t._id, "streaming") : []).filter((m) => m.order === a.order && streamOf(m));
        for (const m of found) end(ctx, m, a.reason);
        return found.length > 0;
      },
    }),
    _timeout: internalMutation({ args: { streamId: v.string() }, handler: (ctx, { streamId }) => void (theStream(ctx, streamId) && timedOut(ctx, streamId) && stopStream(ctx, streamId, "Stream timed out")) }),
    /** `keepRow`. `said`: a row and its details, as JSON, which may have keys that an argument may not. */
    _keep: internalMutation({
      args: { messageId: v.string(), said: v.string(), stepOrder: v.optional(v.number()) },
      handler: (ctx, { messageId, said, stepOrder }): string => {
        const [row, details] = decodeJson(said) as unknown as [Said["row"], Said["details"]];
        const m = message(ctx, messageId)!;
        if (stepOrder !== undefined) return insertRow(ctx, m.thread, { order: m.order, stepOrder }, { row, details, usage: undefined }, { ...linkOf(m), save: undefined, cut: undefined })._id;
        ctx.db.patch(m._id, row);
        writeDetails(ctx, ctx.db.get(m._id)!, details);
        return m._id;
      },
    }),
    _deleteChunks: internalMutation({ args: { ids: v.array(v.string()) }, handler: (ctx, a) => deleteChunks(ctx, a.ids) }),
  },

  messages: {
    addMessages: mutation({
      args: { threadId, userId: v.optional(v.string()), agentName: v.optional(v.string()), promptMessageId: v.optional(v.string()), order: v.optional(v.union(v.number(), v.literal("next"))), messages: v.array(vMessageWithMetadata) },
      handler: (ctx, a): { messages: MessageDoc[] } => {
        const { messages } = save(ctx, a);
        return { messages };
      },
    }),

    /**
     * Saves the answers of the app to one step: decisions on its approval requests, and outputs of the calls it left to
     * the app. All in one message, after the last one of the step's order, or none.
     */
    respondToToolCallApprovals: mutation({
      args: {
        threadId,
        agentName: v.optional(v.string()),
        decisions: v.array(v.object({ approvalId: v.string(), approved: v.boolean(), reason: v.optional(v.string()) })),
        outputs: v.optional(v.array(v.object({ toolCallId: v.string(), toolName: v.string(), output: vToolResultOutput }))),
      },
      handler: (ctx, a): { messageId: string } => {
        const t = mustThread(ctx, a.threadId);
        const rows = rowsWithin(ctx, () => ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", t._id)).order("desc"));
        function* read() {
          for (let n = 0; n < LOOKUP; n++) {
            const { value: m, done } = rows.next();
            if (done) return m;
            yield { id: m._id as string, order: m.order, role: m.role, status: STATUS[m.status], content: contentOf(ctx, m) };
          }
          return true;
        }
        const { requestId, content } = planAnswers(read(), { decisions: a.decisions, outputs: a.outputs ?? [] }, a.threadId);
        const { messages } = save(ctx, defined({ threadId: a.threadId, agentName: a.agentName, promptMessageId: requestId, messages: [{ message: { role: "tool", content } as unknown as Message }] }) as SaveArgs);
        return { messageId: messages[0]!._id };
      },
    }),
    /**
     * Before a generation runs an approved call: `run`, and no other will; `result`: the one it has already; `refused`:
     * one began to run it and saved no result, or none can tell. `stopped`: this generation has ended, and runs nothing.
     */
    claimApproval: mutation({
      args: { threadId, runId: v.string(), pendingId: v.string(), requestId: v.string(), messageId: v.string(), approvalId: v.string(), toolCallId: v.string() },
      handler: (ctx, a): { kind: "run" } | { kind: "refused" } | { kind: "result"; part: unknown } | { stopped: string } => {
        const { stopped } = stoppedOf(ctx, a);
        if (stopped !== undefined) return { stopped };
        const mine = message(ctx, a.pendingId)!;
        const request = message(ctx, a.requestId);
        const decision = message(ctx, a.messageId);
        const said = request?.thread === mine.thread ? (contentOf(ctx, request) as unknown as Array<Decision & { toolCallId?: string }>) : [];
        if (!decision || decision.thread !== mine.thread || !said.some((p) => p.type === "tool-approval-request" && p.approvalId === a.approvalId && p.toolCallId === a.toolCallId) || !decisionsOf(ctx, decision).some((p) => p.approvalId === a.approvalId && p.approved)) throw bad(`no approval ${a.approvalId} of call ${a.toolCallId} was found`);
        const row = claimsDb(ctx).get(claimsId(a.requestId));
        const claim = row?.claims.find((x) => x.approvalId === a.approvalId);
        const part = resultIn(ctx, message(ctx, claim?.at ?? ""), a.toolCallId) ?? resultIn(ctx, decision, a.toolCallId);
        if (part) return { kind: "result", part };
        if (!row || claim) return { kind: "refused" };
        claimsDb(ctx).patch(row._id, { claims: [...row.claims, { approvalId: a.approvalId, run: linkOf(a).run }] });
        return { kind: "run" };
      },
    }),
    /**
     * Saves the result of an approved or denied call, before the model is given it: in the message with its decision, or
     * in one of its own when they do not fit together. The first one stays, but that of the generation that ran the call
     * takes the place of what another put there, once. Also what a generation that has ended ran is saved; it is told
     * (`stopped`), and calls no model. Throws, and nothing is saved, when the result fits nowhere.
     */
    answerApproval: mutation({
      args: { threadId, runId: v.string(), pendingId: v.string(), requestId: v.string(), approvalId: v.string(), messageId: v.string(), part: vToolResultPart },
      handler: (ctx, a): { stopped?: string } => {
        const m = message(ctx, a.messageId);
        const row = claimsDb(ctx).get(claimsId(a.requestId));
        const claim = row?.claims.find((x) => x.approvalId === a.approvalId);
        const { run } = linkOf(a);
        const has = !!resultIn(ctx, m, a.part.toolCallId);
        const saved = claim?.at !== undefined && !!resultIn(ctx, message(ctx, claim.at), a.part.toolCallId);
        // Deleted, or answered.
        if (m?.thread !== a.threadId || !decisionsOf(ctx, m).some((p) => p.approvalId === a.approvalId) || saved || (has && claim?.run !== run)) return stoppedOf(ctx, a);
        const put = (own: boolean) => ctx.runMutation(unsafeRef<"mutation">("messages:_putResult"), { ...a, own }) as string;
        let at: string;
        try {
          at = put(false);
        } catch (error) {
          if (has) throw error;
          at = put(true);
        }
        if (row && (claim?.run === run || at !== m._id)) claimsDb(ctx).patch(row._id, { claims: [...row.claims.filter((x) => x !== claim), { approvalId: a.approvalId, run: claim?.run ?? run, at }] });
        return stoppedOf(ctx, a);
      },
    }),
    /** `answerApproval`, one of its two ways; the message it is in. In a transaction of its own: the other one follows it. */
    _putResult: internalMutation({
      args: { threadId, runId: v.string(), pendingId: v.string(), requestId: v.string(), approvalId: v.string(), messageId: v.string(), part: vToolResultPart, own: v.boolean() },
      handler: (ctx, a): string => {
        const m = message(ctx, a.messageId)!;
        const saying = (content: unknown[]) => storedMessage({ role: "tool", content } as unknown as Message);
        if (a.own) return insertRow(ctx, m.thread, { order: m.order, stepOrder: placeOfResult(ctx, m, a) }, rowOf({ message: saying([a.part]) } as MessageWithMetadata, m), { to: linkOf(m).to || a.requestId }, [{ _id: a.requestId, calls: [a.part.toolCallId] }])._id;
        const content = contentOf(ctx, m) as unknown as ResultPart[];
        const at = content.findIndex((p) => p.type === "tool-result" && p.toolCallId === a.part.toolCallId);
        const { parts, overlay } = splitContent(saying(at < 0 ? [...content, a.part] : content.with(at, a.part as ResultPart)));
        const { fields } = detailsOf(ctx, m) ?? {};
        ctx.db.patch(m._id, { parts, text: main.textOf(parts), answers: a.requestId });
        writeDetails(ctx, ctx.db.get(m._id)!, { ...(overlay ? { content: overlay } : {}), ...(fields ? { fields } : {}) });
        return m._id;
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
        /** For a model: without the sealed messages, which say nothing here, and not up to one of them. */
        forModel: v.optional(v.boolean()),
      },
      handler: (ctx, a): PaginationResult<MessageDoc> => {
        const t = ctx.db.normalizeId("threads", a.threadId);
        if (!t) return { page: [], isDone: true, continueCursor: "" };
        // Bounds the orders, not the steps, and keeps the tool messages of its own order: as Convex.
        const last = a.upToAndIncludingMessageId === undefined ? undefined : message(ctx, a.upToAndIncludingMessageId);
        const upTo = last?.thread === t ? last.order : undefined;
        if (a.forModel && last && isSealed(last)) throw sealedPrompt(last._id);
        const tools = (m: Row) => m.role === "tool" || (m.role === "assistant" && m.parts.some((p) => p.type === "tool-call"));
        return pageOf(
          ctx,
          () => ctx.db.query("messages").withIndex("by_thread", (q) => (upTo === undefined ? q.eq("thread", t) : q.eq("thread", t).lte("order", upTo))).order(a.order),
          (m) => !(a.forModel && isSealed(m)) && (!a.statuses || a.statuses.includes(STATUS[m.status])) && !(a.excludeToolMessages && m.order !== upTo && tools(m)),
          a.paginationOpts ?? { numItems: 100, cursor: null },
        );
      },
    }),

    getMessagesByIds: query({
      args: { messageIds: v.array(v.string()), threadId: v.optional(v.string()), userId: v.optional(v.string()), forModel: v.optional(v.boolean()) },
      handler: (ctx, a): Array<MessageDoc | null> =>
        a.messageIds.map((id) => {
          const m = message(ctx, id);
          if (!m || (a.threadId !== undefined && m.thread !== a.threadId) || (a.userId !== undefined && m.userId !== a.userId)) return null;
          if (a.forModel && isSealed(m)) throw sealedPrompt(id);
          return docOf(ctx, m);
        }),
    }),

    /** Changes a finished message. */
    updateMessage: mutation({
      args: { messageId: v.string(), patch: vMessagePatch },
      handler: (ctx, a): MessageDoc => {
        const m = message(ctx, a.messageId);
        if (!m) throw bad(`message ${a.messageId} not found`);
        if (STATUS[m.status] === "pending") throw bad(`message ${a.messageId} is pending: its generation ends it`);
        if (isSealed(m)) throw bad(`message ${a.messageId} is sealed (zeroAccessHistory): its content is not changed here`);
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
        const usable = (m: Row) => m.status === "success" && !isSealed(m) && !isTool({ role: m.role, content: m.parts }) && before(m);
        // What cannot be used is left out after the index, so the search goes on past it: to 1,024 hits (the engine's limit,
        // and Convex's) or as far as the transaction can read.
        const hits = main.takeWithin(
          ctx,
          (k) => ctx.db.query("messages").withSearchIndex("search_text", (q) => (t ? q.search("text", a.text).eq("thread", t) : q.search("text", a.text).eq("userId", user!))).take(k),
          1024,
          (found) => found.filter(usable).length >= a.limit,
          1,
        );
        const docs: MessageDoc[] = [];
        for (const m of hits.filter(usable).slice(0, a.limit)) {
          if (docs.length && fitting(ctx) < 1) break; // its details might not fit
          docs.push(docOf(ctx, m));
        }
        return sortedByThread(docs);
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
     * main entry's, or an earlier release's, after a rollback; and the streams of replies such a one ended. Those that go
     * on get their timeout again. A batch per job, over every message of the shard with details.
     */
    purgeOrphans: mutation({ args: {}, handler: (ctx) => purge(ctx, { cursor: "", all: false }) }),
    /**
     * Deletes every message's details, and stops the replies that write a stream: what stays is what the main entry's
     * component sees. Before going back to it with `zeroAccessHistory`, whose seal would leave them in clear.
     */
    purgeDetails: mutation({ args: {}, handler: (ctx) => purge(ctx, { cursor: "", all: true }) }),
    _purge: internalMutation({ args: { cursor: v.string(), all: v.boolean(), table: v.optional(vPurged) }, handler: (ctx, a) => purge(ctx, a) }),
  },
};

/** Ends the generation that writes a stream, with what it said. */
function stopStream(ctx: Ctx, streamId: string, reason: string): boolean {
  const s = theStream(ctx, streamId);
  const m = s && running(ctx, s.thread as Row["thread"], "streaming").find((x) => streamOf(x) === streamId);
  if (m) end(ctx, m, reason);
  else if (s) endStream(ctx, streamId, false);
  return !!m;
}
/** Why a stream that is gone ended: what the last message of its order says, when that is one it ended with. */
function whyStopped(ctx: ReadCtx, streamId: string): string {
  const first = message(ctx, sibling(streamId, "messages"));
  const last = first && ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", first.thread).eq("order", first.order)).order("desc").take(4).find((m) => m.status === "failed" && streamOf(m) === streamId);
  return last?.error ?? "The stream has ended";
}

/** The tables only this entry's component knows, in the order they are purged. */
const PURGED = ["messageDetails", "streams", "streamChunks", "approvalClaims"] as const;
type Purged = { messageDetails: StoredDetails; streams: { thread: string }; streamChunks: { stream: string }; approvalClaims: object };
type Purge = { cursor: string; all: boolean; table?: (typeof PURGED)[number] | undefined };
/** Deletes a row, with `all` or when nothing needs it. False: it stays. */
const purged: { [T in keyof Purged]: (ctx: Ctx, row: Purged[T] & { _id: string }, all: boolean) => boolean } = {
  messageDetails(ctx, d, all) {
    const m = all ? null : message(ctx, messageId(d._id));
    if (m && d.of === contentKey(m)) return false;
    detailsDb(ctx).delete(d._id);
    return true;
  },
  streams(ctx, s, all) {
    const m = running(ctx, s.thread as Row["thread"], "streaming").find((x) => streamOf(x) === s._id);
    // Its job may have run, and failed, in a component that does not know it: nothing else would end it.
    if (m && !all) return rearm(ctx, s._id), false;
    endStream(ctx, s._id, false);
    if (m) end(ctx, m, "The details of the messages were deleted");
    return true;
  },
  streamChunks(ctx, c) {
    if (theStream(ctx, c.stream)) return false;
    deleteChunks(ctx, [c._id]);
    return true;
  },
  approvalClaims(ctx, c, all) {
    if (!all && message(ctx, messageId(c._id))) return false;
    claimsDb(ctx).delete(c._id);
    return true;
  },
};
function purge(ctx: Ctx, { cursor, all, table = PURGED[0] }: Purge): void {
  type AnyRow = Purged[typeof table] & { _id: string };
  const pages = ctx.db as unknown as { query(t: string): { paginate(o: PaginationOpts): PaginationResult<AnyRow> } };
  const { used, remaining } = ctx.meta.getTransactionMetrics().bytesRead;
  const r = pages.query(table).paginate({ numItems: DELETE_BATCH, cursor: cursor || null, maximumBytesRead: Math.max(1, Math.floor(remaining / 4)) });
  const again = main.bytesUsed(ctx) - used;
  const drop = purged[table] as (ctx: Ctx, row: AnyRow, all: boolean) => boolean;
  let next: string | null = r.isDone ? null : r.continueCursor;
  let kept = 0;
  for (const [i, row] of r.page.entries()) {
    // What it is of and its delete might not fit: the next job starts after the ones that stay.
    if (i && fitting(ctx, again) < 2) {
      next = kept ? pages.query(table).paginate({ numItems: kept, cursor: cursor || null }).continueCursor : cursor;
      break;
    }
    if (!drop(ctx, row, all)) kept++;
  }
  const then = next === null ? PURGED[PURGED.indexOf(table) + 1] : table;
  if (then) ctx.scheduler.runAfter(0, "messages:_purge", { cursor: next ?? "", all, table: then });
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
