// The agent component (PLAN §12, §22 L12): threads, messages and streaming deltas in the caller's shard.
//
// One response, per user prompt (all in the shard of the thread):
//   lib:send (mutation, in the caller's transaction) ─ user message + assistant placeholder (pending) + a job that
//       runs the app's generation action (a function handle: `agent.action()`, exported by the app)
//   app action ─ lib:start (pending → streaming, fenced by a fresh runId; returns the context window)
//       → model stream → lib:appendDelta (small `deltas` rows, every ~100 ms; returns false once aborted)
//       → lib:finishStep (final parts, usage, onUsage handle in the same transaction; deltas deleted)
//       → tool calls: a `tool` message (streaming while the tools run) → lib:toolResults → next assistant step
//   lib:abort ─ pending: job cancelled; streaming: the partial text is kept, status "aborted"; the action stops at
//       its next write (every write is fenced by status + runId).
// Text being streamed lives in `deltas`, not in the message row: a live `listMessages` query sees each batch as one
// small inserted row (rowdiff/vdiff patch), and the message row changes once, when the step finishes.
// Deltas are compacted as they come (DELTA_FANOUT): every 16th batch merges the 15 rows before it into one, every
// 256th merges those, and so on, so a re-run of the live query reads a few dozen rows at most instead of every batch
// of the answer so far (that was O(K) per batch, O(K²) per answer and subscriber).

import {
  componentBuilders,
  DEFAULT_LIMITS,
  defineComponent,
  E2EE_LIMITS,
  defineSchema,
  defineTable,
  EmberError,
  paginationOptsValidator,
  sha256Hex,
  v,
  type ComponentBinding,
  type ComponentCtx,
  type DashboardSpecInput,
  type DataModelFromSchema,
  type GenericId,
  type Infer,
  unsafeRef,
  type PatchValue,
} from "@freecorps/ember-server";
import { encodeJsonStable, valueSize } from "@freecorps/ember-values";

export const usageValidator = v.object({ inputTokens: v.number(), outputTokens: v.number(), totalTokens: v.number() });

/** One part of a message: text, reasoning, a tool call, a tool result, or a file (`v.file()`, refcounted). */
export const partValidator = v.union(
  v.object({ type: v.literal("text"), text: v.string() }),
  v.object({ type: v.literal("reasoning"), text: v.string() }),
  v.object({ type: v.literal("tool-call"), toolCallId: v.string(), toolName: v.string(), args: v.any() }),
  v.object({ type: v.literal("tool-result"), toolCallId: v.string(), toolName: v.string(), result: v.any(), isError: v.optional(v.boolean()) }),
  v.object({ type: v.literal("file"), file: v.file(), mimeType: v.string(), filename: v.optional(v.string()) }),
);

/**
 * Why a message could not be sealed (`AgentMessage.unsealable`, `zeroAccessHistory`): `"too-large"`, its sealed form
 * would pass the document limit (`SEAL_TOO_LARGE`); `"files"`, its file ids cannot be bound in an envelope
 * (`SEAL_FILES`).
 */
export const unsealableValidator = v.union(v.literal("too-large"), v.literal("files"));
export const roleValidator = v.union(v.literal("user"), v.literal("assistant"), v.literal("tool"), v.literal("system"));
export const messageStatusValidator = v.union(v.literal("pending"), v.literal("streaming"), v.literal("success"), v.literal("failed"), v.literal("aborted"));
export const streamArgsValidator = v.optional(v.object({ kind: v.union(v.literal("list"), v.literal("page")) }));

export type MessagePart = Infer<typeof partValidator>;
export type MessageRole = Infer<typeof roleValidator>;
export type MessageStatus = Infer<typeof messageStatusValidator>;
export type Unsealable = Infer<typeof unsealableValidator>;
export type Usage = Infer<typeof usageValidator>;

export const schema = defineSchema({
  tables: {
    threads: defineTable({
      /** Owner (the app's user id, opaque here). Access control is the app's: it checks this before calling. */
      userId: v.optional(v.string()),
      title: v.optional(v.string()),
      summary: v.optional(v.string()),
      status: v.union(v.literal("active"), v.literal("archived")),
      metadata: v.optional(v.any()),
      /** Token totals of every model call in the thread. */
      usage: usageValidator,
      /** `order` of the last prompt (the next one gets +1). */
      lastOrder: v.number(),
      updatedAt: v.number(),
      /**
       * `zeroAccessHistory`: where the next `Agent.sealTurn` resumes its scan of `by_thread_seal` (`order` below
       * which it starts), written when a call stopped with sealable turns left behind messages the seal hook kept
       * failing on, cleared once a pass from it reaches the thread's oldest turn. An object, so it lives in `_json`:
       * no column, no index (the migration is a `noop`).
       */
      sealResume: v.optional(v.object({ order: v.number() })),
    })
      .index("by_user", ["userId", "updatedAt"])
      // The dashboard's thread list (`dashboard:threads`): every thread by activity, and one status by activity.
      .index("by_updated", ["updatedAt"])
      .index("by_status", ["status", "updatedAt"]),
    messages: defineTable({
      thread: v.id("threads"),
      userId: v.optional(v.string()),
      agentName: v.optional(v.string()),
      /** One per prompt: the user message and every step of its response share it. */
      order: v.number(),
      /** 0 = the prompt; 1, 2, ... = the response's steps (assistant / tool). */
      stepOrder: v.number(),
      role: roleValidator,
      parts: v.array(partValidator),
      /** The text parts joined (what `searchMessages` and the context search look at). */
      text: v.string(),
      status: messageStatusValidator,
      model: v.optional(v.string()),
      provider: v.optional(v.string()),
      usage: v.optional(usageValidator),
      finishReason: v.optional(v.string()),
      error: v.optional(v.string()),
      metadata: v.optional(v.any()),
      /** The generation run that owns this message while it streams (fences duplicate or stale actions). */
      runId: v.optional(v.string()),
      /** Pending generation job (cancelled by abort). */
      job: v.optional(v.string()),
      /** Handle of the app's generation action (`agent.action()`), kept for `retry`. */
      action: v.optional(v.string()),
      /** Handle of the app's usage mutation (`onUsage`), called in the transaction that records a step's usage. */
      onUsage: v.optional(v.string()),
      /**
       * `zeroAccessHistory` (docs/design/e2ee.md §9.2 `agent`): once its turn finished, the message's parts and text
       * sealed to the thread's scope PUBLIC key (an `hpke-*` `E2eeEnvelope` bound to this message's id); `text` is then
       * empty and `parts` keeps only its file parts (their refcounts). `v.any()`: in `_json`, no column, no index.
       */
      sealed: v.optional(v.any()),
      /**
       * When `sealTurn` wrote `sealed` (absent on every other row, and cleared with `sealed` by `retry`): the rows of a
       * thread still to look at for a seal are the ones without it (`by_thread_seal`), so a thread's sealed history is
       * never read again.
       */
      sealedAt: v.optional(v.number()),
      /**
       * `zeroAccessHistory`: set by `sealTurn` (with `sealedAt`, never with `sealed`) on a finished message that could
       * never be sealed: `"too-large"`, its sealed form could not fit (`SEAL_TOO_LARGE`: a row written before the
       * write-time refusal, a custom seal hook's larger envelope, a lowered document limit), or `"files"`, its file ids
       * cannot be bound in an envelope (`SEAL_FILES`: more than 256 distinct, or one an envelope refuses). Its content
       * was dropped instead of kept in clear forever: `text` empty, `parts` only its file parts, no `error`. No column,
       * no index. (`"files"` since 0.12: widening a `_json` field, no migration.)
       */
      unsealable: v.optional(unsealableValidator),
    })
      .index("by_thread", ["thread", "order", "stepOrder"])
      .index("by_thread_status", ["thread", "status"])
      // `zeroAccessHistory`: the rows of a thread not sealed yet (`sealedAt` absent), by turn (`turnToSeal` reads it newest first).
      .index("by_thread_seal", ["thread", "sealedAt", "order"])
      // Only for an install with `{ search: true }` (`omitIndexes` below): FTS5 rows on every message write otherwise.
      .searchIndex("search_text", { searchField: "text", filterFields: ["thread", "userId"] }),
    /**
     * Text of messages being streamed, in batches; deleted when the step finishes, fails or is aborted. `reasoning`:
     * the model's reasoning streamed in the same batch (absent when there was none).
     */
    deltas: defineTable({ thread: v.id("threads"), message: v.id("messages"), seq: v.number(), text: v.string(), reasoning: v.optional(v.string()) })
      // One index serves both a message's deltas (thread + message) and a thread's purge (thread alone).
      .index("by_thread", ["thread", "message", "seq"]),
    /**
     * Of a tool message that another reply to its prompt keeps from coming right after its step (#637): that step. Its
     * `_id` is the message's with this table's prefix (`sibling`), so there is no index. Not a field of `messages`: a
     * release from before it refuses a shard in which a message has a field it does not know, and leaves a table it does
     * not know as it is (`packages/cli/test/component-rollback.test.ts`).
     */
    toolSteps: defineTable({ step: v.id("messages") }),
  },
});
/** The id of `table` with the end of `id`, or with `end`: an id of a component starts with the component's name. */
export const sibling = (id: string, table: string, end = id.slice(id.lastIndexOf("_") + 1)) => id.replace(/[A-Za-z]+_[^_]+$/, `${table}_${end}`);

export type AgentInstallConfig = {
  /**
   * Ask `ember deploy` for the Workers AI binding `EMBER_AI` (what `workersAi()` uses). Default true; set false when
   * the app only uses other providers.
   */
  workersAi?: boolean;
  /**
   * Full-text search over messages (`searchMessages`, `contextOptions.searchOtherMessages`): a `searchIndex` (FTS5)
   * kept by every message insert and text change. Default false since 0.10: an install without it writes no FTS rows,
   * and search there fails with `ValidationError`. Set true to keep it (an install that searched before: the same
   * index, so nothing is rebuilt when it is set in the deploy that upgrades); turning it on later backfills it.
   */
  search?: boolean;
};

/** The error of a message that was not generated, since the thread's `zeroAccessHistory` key could not be had. Its action's next attempt runs it again, or `retry`. */
export const NO_SEAL_KEY = "agent: no key to seal this turn with, so it was not generated";
const SEARCH_OFF = "agent: full-text search is off; install the component with { config: { search: true } }";
const searchOn = (ctx: { component: { config: AgentInstallConfig | undefined } }) => ctx.component.config?.search === true;
/** The search index, only in an install with `{ search: true }`. */
export function checkSearch(ctx: { component: { config: AgentInstallConfig | undefined } }) {
  if (!searchOn(ctx)) throw new EmberError("ValidationError", SEARCH_OFF);
}

export const { query, mutation, internalMutation, internalQuery } = componentBuilders<typeof schema, AgentInstallConfig | undefined>();

type DM = DataModelFromSchema<typeof schema>;
export type Ctx = ComponentCtx<typeof schema, AgentInstallConfig | undefined>["mutation"];
export type ReadCtx = ComponentCtx<typeof schema, AgentInstallConfig | undefined>["query"];
export type MessagesInfo = DM["messages"];
export type MessageDoc = MessagesInfo["document"];
export type ThreadDoc = DM["threads"]["document"];
type DeltaDoc = DM["deltas"]["document"];
type MId = GenericId<"messages">;
/** A patch (an `undefined` field is removed). */
type MessagePatch = PatchValue<Omit<MessageDoc, "_id" | "_creationTime">>;
type TId = GenericId<"threads">;

/** A message as the helpers return it (no internal run fields). */
export type AgentMessage = {
  _id: string;
  _creationTime: number;
  threadId: string;
  order: number;
  stepOrder: number;
  role: MessageRole;
  parts: MessagePart[];
  text: string;
  status: MessageStatus;
  userId?: string;
  agentName?: string;
  model?: string;
  provider?: string;
  usage?: Usage;
  finishReason?: string;
  error?: string;
  metadata?: unknown;
  /** `zeroAccessHistory`: the sealed content (open it on the client: `openAgentMessage` of `/e2ee`). */
  sealed?: unknown;
  /** True for a sealed message: label it "zero-access" (the model and the server saw it in transit), never "e2ee". */
  zeroAccess?: true;
  /**
   * `zeroAccessHistory`: the message could not be sealed and its content was dropped: no `sealed`, empty `text`, only
   * file parts. `"too-large"`: its sealed form would pass the 2 MiB document limit (`SEAL_TOO_LARGE`); `"files"`: its
   * file ids cannot be bound in an envelope (`SEAL_FILES`). Show a placeholder.
   */
  unsealable?: Unsealable;
};

export type AgentThread = {
  _id: string;
  _creationTime: number;
  userId?: string;
  title?: string;
  summary?: string;
  status: "active" | "archived";
  metadata?: unknown;
  usage: Usage;
  updatedAt: number;
};

/**
 * A batch of streamed text: `text` of the deltas of a message, in `seq` order, is what has streamed so far (and
 * `reasoning`, the model's reasoning so far, when it streams one).
 */
export type StreamDelta = { _id: string; message: string; seq: number; text: string; reasoning?: string };

/** A message as the model sees it (context window). */
export type ContextMessage = { _id: string; role: MessageRole; parts: MessagePart[]; order: number; stepOrder: number };

export const ZERO: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
export const DELETE_BATCH = 200;
/**
 * Delta compaction factor: the batch with seq `n` where `n + 1` is a multiple of 16^k (k ≥ 1) merges the rows of
 * seqs `[n + 1 - 16^k, n]` into the first one. Rows per streaming message stay under 15 per level (16^level ≥ batches).
 */
export const DELTA_FANOUT = 16;

/** At most 500 characters of a timeline detail (null when empty). */
const clip = (s: string): string | null => (s.length > 500 ? `${s.slice(0, 500)}…` : s || null);

/** A message with no text (a tool call, a tool result): its tool parts, one line each (args/result as JSON, bounded). */
function toolSummary(parts: readonly MessagePart[]): string {
  const json = (x: unknown) => {
    try {
      const s = JSON.stringify(x) ?? "";
      return s.length > 200 ? `${s.slice(0, 200)}…` : s;
    } catch {
      return "…";
    }
  };
  return parts
    .map((p) => (p.type === "tool-call" ? `→ ${p.toolName}(${json(p.args)})` : p.type === "tool-result" ? `← ${p.toolName}${p.isError ? " (error)" : ""}: ${json(p.result)}` : null))
    .filter((x): x is string => x !== null)
    .join("\n");
}

export const textOf = (parts: readonly MessagePart[]) =>
  parts
    .filter((p): p is Extract<MessagePart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");

function publicMessage(m: MessageDoc): AgentMessage {
  const out: AgentMessage = { _id: m._id, _creationTime: m._creationTime, threadId: m.thread, order: m.order, stepOrder: m.stepOrder, role: m.role, parts: m.parts, text: m.text, status: m.status };
  if (m.userId !== undefined) out.userId = m.userId;
  if (m.agentName !== undefined) out.agentName = m.agentName;
  if (m.model !== undefined) out.model = m.model;
  if (m.provider !== undefined) out.provider = m.provider;
  if (m.usage !== undefined) out.usage = m.usage;
  if (m.finishReason !== undefined) out.finishReason = m.finishReason;
  if (m.error !== undefined) out.error = m.error;
  if (m.metadata !== undefined) out.metadata = m.metadata;
  // Sealed AND nothing of it left in clear: a message that got new content after its seal (a retry before 0.11) is
  // not labelled zero-access, the sealer replaces its stale seal.
  if (m.sealed !== undefined && !clearContent(m)) {
    out.sealed = m.sealed;
    out.zeroAccess = true;
  } else if (m.unsealable !== undefined) {
    out.unsealable = m.unsealable;
    out.zeroAccess = true;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ zero-access seal

/** The messages of one turn (same thread and `order`). */
const turnOfOrder = (ctx: ReadCtx, thread: MessageDoc["thread"], order: number): MessageDoc[] =>
  ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => q.eq("thread", thread).eq("order", order))
    .collect();
const turnOf = (ctx: ReadCtx, m: MessageDoc): MessageDoc[] => turnOfOrder(ctx, m.thread, m.order);
const lastOfOrder = (ctx: ReadCtx, thread: MessageDoc["thread"], order: number): MessageDoc | null =>
  ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => q.eq("thread", thread).eq("order", order))
    .order("desc")
    .first();
/**
 * Where the run of `m` puts its next step: after the last message of the order, which is `m` unless another reply to the
 * prompt (or the app) put one there since. So two replies never share a `stepOrder` (#637), and one at a time reads no row.
 */
const nextStep = (ctx: Ctx, m: MessageDoc): number =>
  (ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("order", m.order).gt("stepOrder", m.stepOrder))
    .order("desc")
    .first()?.stepOrder ?? m.stepOrder) + 1;
const toolStepId = (m: { _id: MId }) => sibling(m._id, "toolSteps") as GenericId<"toolSteps">;
/** Deletes what `toolSteps` says of a message, before the message: whatever its role is now (`updateMessage` of `/convex` changes it). */
export function clearToolStep(ctx: Ctx, m: { _id: MId }) {
  if (ctx.db.get(toolStepId(m))) ctx.db.delete(toolStepId(m));
}
/**
 * A turn no generation step answered yet (only saved messages): what a later `sendMessage` without a prompt reads. A
 * saved message is always step 0 of its own turn (`send` with a prompt opens a new `order`), whatever its role; a
 * generation step (the response, its tool messages, its next steps) is always step 1 or more. So a saved message
 * with `role: "assistant"` does not count as an answer. Two indexed reads (the turn's first row, its first generation
 * step), however long the turn.
 */
const unansweredOrder = (ctx: ReadCtx, thread: MessageDoc["thread"], order: number): boolean =>
  ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", thread).eq("order", order)).first() !== null &&
  ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", thread).eq("order", order).gt("stepOrder", 0)).first() === null;
/**
 * The turns of a thread the sealer leaves alone (`turnToSeal` and `sealTurn` read it once per thread): the turns still
 * running (a step pending or streaming: its prompt is what its next step reads) and the thread's last turn while
 * nothing answered it yet (`saveMessage`, then `sendMessage` without a prompt). Its reads are one row per running message
 * of the thread (pending or streaming: one per queued `sendMessage`, so they grow with the thread's queue) and two
 * index probes, never a finished turn's rows: a turn of thousands of finished steps costs the same as one of two.
 */
function unsealableOrders(ctx: ReadCtx, thread: MessageDoc["thread"]): Set<number> {
  const out = new Set<number>();
  for (const status of ["pending", "streaming"] as const) {
    for (const x of ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", thread).eq("status", status)).collect()) out.add(x.order);
  }
  const t = ctx.db.get(thread);
  if (t && unansweredOrder(ctx, thread, t.lastOrder)) out.add(t.lastOrder);
  return out;
}

const FINISHED = new Set<MessageStatus>(["success", "failed", "aborted"]);
/** Messages `sealTurn` takes per call (the action loops while the query says there are more). */
const SEAL_BATCH = 50;
/**
 * Plaintext bytes (the canonical JSON to seal) `turnToSeal` returns per call, besides the count: the batch stops once
 * it holds this much (always at least one message), so 50 rows of 2 MiB never sit in one isolate (S2).
 */
const SEAL_BYTES = 8 * 1024 * 1024;
/**
 * `turnToSeal` reads `by_thread_seal` in pages of this many rows (plus one peeked), not one slice of 51: a page of
 * 2 MiB rows is ~18 MiB decoded, which `paginate` ends early within the read budget (#465); the scan stops as soon as
 * the batch is full by count or by bytes, or the budget holds no other message.
 */
const SEAL_PAGE = 8;
/**
 * The rows `turnToSeal` reads from `by_thread_seal` per call: at most SEAL_BATCH + 1 candidates (one more tells
 * "there is more"; a page's peeked row on top), however long the thread, its sealed history or its finished turns.
 * The turns it must skip (`unsealableOrders`) cost no row of it: it reads only the ranges of `order` between them, so
 * 500 newer turns still pending never fill the slice and hide an older finished turn (CodeRabbit r4733696647). What
 * does grow is `unsealableOrders`: one row per running message of the thread.
 */
const SEAL_SCAN = SEAL_BATCH + 1;

/**
 * `zeroAccessHistory` size bound. A sealed row holds `sealed` instead of its content: an envelope whose `ct` is the
 * canonical JSON of the sealed fields (`encodeJsonStable` of `{ role, parts, text, error }`, what `sealToPublicKey`
 * encrypts) plus the 16-byte tag, and the 2 MiB document limit applies to it; `sealToPublicKey` itself refuses a
 * plaintext over `E2EE_LIMITS.ct` minus the tag. JSON escaping makes that form up to 6× the text (quotes, backslashes
 * and newlines double, control characters take six bytes), so a row that fits in clear may not fit sealed: a row of
 * ~2 MiB of plain text, or of ~1.4 MB of quotes.
 * `SEAL_OVERHEAD` bounds every other envelope field but `files` (`__e2ee`, `alg`, a scope of up to 256 characters,
 * `epoch`, a `wk` of up to 1,168 bytes, `wkm`, `iv`, `kc`, `gid`, `fv`, with their keys) plus the `sealed`,
 * `sealedAt` and `unsealable` keys: about 3.2 KB, rounded up.
 */
const SEAL_OVERHEAD = 4096;
const GCM_TAG = 16;
/** The engine's document limit (`DEFAULT_LIMITS.documentSize`, 2 MiB; a project can only lower it). */
export const DOCUMENT_SIZE = DEFAULT_LIMITS.documentSize;

// ------------------------------------------------------------------------------------------------ read budget (#236)

/**
 * Whole messages this transaction may still read within its `bytesRead` limit (`ctx.meta`: the app's, 16 MiB by
 * default; a nested call spends its caller's), less `again` bytes the next read reads a second time. A message not read
 * yet counts at the document limit (no stored message is larger); one already read has cost its stored size, which
 * `remaining` no longer holds. What `paginate` cannot do by itself is sized against it: a search (no cursor), deletes
 * (each reads its row twice), whether a loop of pages goes on. `paginate` itself ends a page early within the budget
 * (#465), so a page is one read.
 */
export const fitting = (ctx: ReadCtx, again = 0): number => Math.floor((ctx.meta.getTransactionMetrics().bytesRead.remaining - again) / DOCUMENT_SIZE);
export const bytesUsed = (ctx: ReadCtx): number => ctx.meta.getTransactionMetrics().bytesRead.used;

/**
 * `take(n)` of a search within the read budget: a search has no cursor, so it runs again for more, each run reading
 * again what the one before read (at what that cost) plus as many more as what is left can hold. Best first, as
 * before; fewer results once another might not fit, or once they are `enough`. `spare` documents stay free for the caller.
 */
export function takeWithin<T>(ctx: ReadCtx, take: (n: number) => T[], n: number, enough: (out: T[]) => boolean = () => false, spare = 0): T[] {
  const kept = spare * DOCUMENT_SIZE;
  let k = Math.min(n, fitting(ctx, kept));
  if (k < 1) return [];
  let before = ctx.meta.getTransactionMetrics();
  let out = take(k);
  while (out.length === k && k < n && !enough(out)) {
    const now = ctx.meta.getTransactionMetrics();
    const more = Math.min(n, k + fitting(ctx, kept + now.bytesRead.used - before.bytesRead.used));
    // Small documents: their number is what runs out first (and SQLite's rows, two or three for each).
    if (more <= k || now.documentsRead.remaining < 2 * more || now.rowsRead.remaining < 2 * (now.rowsRead.used - before.rowsRead.used)) break;
    before = now;
    out = take(more);
    k = more;
  }
  return out;
}
/** What a refused (or dropped) message says: its sealed form would not fit in a document. */
export const SEAL_TOO_LARGE = "agent: message too large to seal (zeroAccessHistory): its sealed form would pass the 2 MiB document limit";
/**
 * What a refused (or dropped) message says: its file ids cannot be bound in an envelope (`sealToPublicKey` refuses
 * them: more than `E2EE_LIMITS.files` distinct ids, or one that is empty, over `E2EE_LIMITS.fileId` characters,
 * ill-formed, or holds `,` or U+0000, the rule of the envelope's canonical `files`).
 */
export const SEAL_FILES = `agent: message cannot be sealed (zeroAccessHistory): an envelope binds at most ${E2EE_LIMITS.files} distinct file ids, each a well-formed string of 1 to ${E2EE_LIMITS.fileId} characters with no ',' nor U+0000`;
/** An `abort` or `fail` reason is cut to this many characters when the row could not be sealed with it whole (N1). */
const REASON_MAX = 1000;
/** A lone surrogate (an ill-formed string: the AAD encoder refuses it). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/**
 * The file ids of `files` an envelope can bind (`boundedFiles` and `canonicalFiles` of `@freecorps/ember-e2ee`): at
 * most `E2EE_LIMITS.files` distinct, each non-empty, at most `E2EE_LIMITS.fileId` code units, well-formed, with no
 * `,` nor U+0000. Returns the distinct ids, or null when the envelope would refuse them.
 */
function sealableFiles(files: readonly MessagePart[]): string[] | null {
  const seen = new Set<string>();
  for (const p of files) {
    if (p.type !== "file") continue;
    const id = String(p.file);
    if (id.length === 0 || id.length > E2EE_LIMITS.fileId || id.includes(",") || id.includes("\u0000") || LONE_SURROGATE.test(id)) return null;
    seen.add(id);
    if (seen.size > E2EE_LIMITS.files) return null;
  }
  return [...seen];
}

type SealedContent = Pick<MessageDoc, "role" | "parts" | "text" | "error">;
/** Bytes of what `Agent.sealTurn` seals for this row (`sealToPublicKey` encodes `encodeJsonStable(fields)`). */
function sealedPlaintextSize(m: SealedContent): number {
  const fields: Record<string, unknown> = { role: m.role, parts: m.parts, text: m.text };
  if (m.error !== undefined) fields.error = m.error;
  // `valueSize` of a string is its UTF-8 length + 2.
  return valueSize(encodeJsonStable(fields)) - 2;
}
type SealFit = { fits: true; plaintext: number } | { fits: false; plaintext: number; reason: Unsealable };
/**
 * Whether the row (as it will be written, or as it is stored: the same answer) can be sealed: its file ids bound by
 * an envelope (`sealableFiles`), its plaintext within `sealToPublicKey`'s cap, and the sealed row (the row without its
 * content, the envelope bound, the file ids the envelope repeats) within the document limit. Measured like the
 * engine's `checkDoc`: the stored fields, without `_id` and `_creationTime`, so a prompt checked before its insert
 * and the same row read back at seal time get the same answer (S1, fifth round). `plaintext`: the bytes a seal
 * encrypts (what `SEAL_BYTES` counts).
 */
function sealFit(row: SealedContent & Record<string, unknown>): SealFit {
  const plaintext = sealedPlaintextSize(row);
  const files = row.parts.filter((p) => p.type === "file");
  const ids = sealableFiles(files);
  if (ids === null) return { fits: false, plaintext, reason: "files" };
  const { _id, _creationTime, ...fields } = row;
  void _id;
  void _creationTime;
  const rest = valueSize({ ...fields, parts: files, text: "", error: undefined, sealed: undefined, sealedAt: 0, runId: undefined });
  const sealedRow = rest + SEAL_OVERHEAD + valueSize(ids) + plaintext + GCM_TAG;
  return plaintext + GCM_TAG <= E2EE_LIMITS.ct && sealedRow <= DOCUMENT_SIZE ? { fits: true, plaintext } : { fits: false, plaintext, reason: "too-large" };
}
/** What a message that could not be sealed for `reason` says. */
const unsealableText = (reason: Unsealable) => (reason === "files" ? SEAL_FILES : SEAL_TOO_LARGE);
/**
 * Write-time refusal (`zeroAccess`): a prompt that could not be sealed is never saved in clear (`DocumentTooLarge`
 * with `SEAL_TOO_LARGE`, or `ValidationError` with `SEAL_FILES`).
 */
function refuseUnsealable(row: SealedContent & Record<string, unknown>) {
  const f = sealFit(row);
  if (f.fits) return;
  if (f.reason === "files") throw new EmberError("ValidationError", SEAL_FILES);
  throw new EmberError("DocumentTooLarge", `${SEAL_TOO_LARGE} (${f.plaintext} bytes to seal)`);
}
/**
 * Write-time refusal for a step's content (`zeroAccess`). A reason of the patch (`fail`'s or `abort`'s) that keeps
 * the row from being sealed is cut to `REASON_MAX` characters first: the streamed text it came with is kept when that
 * fits (N1, fifth round). Otherwise the patch keeps no content (parts but its files, text) and says why in `error`
 * (after its own, cut, reason when that still fits). Returns whether it dropped the content (`finishStep` and
 * `toolResults` then fail the step).
 */
function dropUnsealable(m: MessageDoc, patch: MessagePatch): boolean {
  const merged = () => ({ ...m, ...patch }) as MessageDoc;
  let fit = sealFit(merged());
  if (fit.fits) return false;
  if (patch.error !== undefined && patch.error.length > REASON_MAX) {
    patch.error = `${patch.error.slice(0, REASON_MAX)}…`;
    fit = sealFit(merged());
    if (fit.fits) return false;
  }
  const why = unsealableText(fit.reason);
  const own = patch.error;
  patch.parts = merged().parts.filter((p) => p.type === "file");
  patch.text = "";
  patch.error = own ? `${own}; ${why}` : why;
  if (own && fit.reason === "too-large" && !sealFit(merged()).fits) patch.error = why;
  return true;
}

/**
 * What a step whose row the engine refused says (`DocumentTooLarge`: the project's `documentSize` is lower than the
 * 2 MiB `sealFit` assumes, and a component cannot read it): its content was dropped so the step could end.
 */
export const MESSAGE_TOO_LARGE = "agent: message too large for the project's document limit: its content was dropped";
/**
 * Writes a step's patch (`finishStep`, `toolResults`, `fail`, `stop`), never leaving the row `streaming`: with
 * `zeroAccess`, content that could not be sealed is dropped first (`dropUnsealable`); and when the engine refuses the
 * row (`DocumentTooLarge`, with or without `zeroAccess`: a project with a lower `documentSize`), its content is
 * dropped too (file parts kept, `error` says why, after the patch's own reason cut to `REASON_MAX`) and the row
 * written again (CodeRabbit r4734006391). `failed`: what a dropped step also gets (its status). Returns whether the
 * content was dropped. The engine checks a document before it writes anything, so its refusal leaves the
 * transaction as it was.
 */
function writeStep(ctx: Ctx, m: MessageDoc, patch: MessagePatch, zeroAccess: boolean, failed?: MessagePatch): boolean {
  const dropped = zeroAccess && dropUnsealable(m, patch);
  if (dropped && failed) Object.assign(patch, failed);
  const tryPatch = () => {
    try {
      ctx.db.patch(m._id, patch);
      return true;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "DocumentTooLarge") throw err;
      return false;
    }
  };
  if (tryPatch()) return dropped;
  // An oversized reason first (N1): the content it came with is kept when the row then fits.
  const own = dropped ? undefined : patch.error;
  const cut = own !== undefined && own.length > REASON_MAX ? `${own.slice(0, REASON_MAX)}…` : own;
  if (cut !== own) {
    patch.error = cut;
    if (tryPatch()) return false;
  }
  patch.parts = ({ ...m, ...patch } as MessageDoc).parts.filter((p) => p.type === "file");
  patch.text = "";
  patch.error = cut ? `${cut}; ${MESSAGE_TOO_LARGE}` : MESSAGE_TOO_LARGE;
  if (failed) Object.assign(patch, failed);
  ctx.db.patch(m._id, patch);
  return true;
}

/** Content of the row still in clear (what a seal moves into `sealed`): text, non-file parts or the error. */
const clearContent = (m: MessageDoc) => m.text !== "" || m.parts.some((p) => p.type !== "file") || m.error !== undefined;
/**
 * A finished message not sealed yet. There is no "new content after its seal" case any more: only `sealTurn` writes
 * `sealed`, always with `sealedAt` and the content removed, and `retry` (refused on a sealed turn) clears both, so a
 * row with `sealed` never gets clear content back through the component. A row edited beside its seal by hand is
 * not reported zero-access (`publicMessage` checks `clearContent`); resealing it is not this function's job.
 */
const needsSeal = (m: MessageDoc) => FINISHED.has(m.status) && m.sealed === undefined && m.sealedAt === undefined;
/**
 * What `sealTurn` compares before it writes a seal (the CAS of `turnToSeal` → `sealTurn`): the whole content, so a
 * retry or an edit in between (even one with the same text and part count) leaves the row for the next call.
 */
const contentHash = (m: MessageDoc) =>
  sha256Hex(JSON.stringify([m.status, m.role, m.parts, m.text, m.error ?? null, m.sealed === undefined], (_k, x: unknown) => (typeof x === "bigint" ? `${x}n` : x)));

function publicThread(t: ThreadDoc): AgentThread {
  const out: AgentThread = { _id: t._id, _creationTime: t._creationTime, status: t.status, usage: t.usage, updatedAt: t.updatedAt };
  if (t.userId !== undefined) out.userId = t.userId;
  if (t.title !== undefined) out.title = t.title;
  if (t.summary !== undefined) out.summary = t.summary;
  if (t.metadata !== undefined) out.metadata = t.metadata;
  return out;
}

const publicDelta = (d: DeltaDoc): StreamDelta => (d.reasoning ? { _id: d._id, message: d.message, seq: d.seq, text: d.text, reasoning: d.reasoning } : { _id: d._id, message: d.message, seq: d.seq, text: d.text });

export function thread(ctx: ReadCtx, id: string): ThreadDoc | null {
  const tid = ctx.db.normalizeId("threads", id);
  return tid ? ctx.db.get(tid) : null;
}
export function message(ctx: ReadCtx, id: string): MessageDoc | null {
  const mid = ctx.db.normalizeId("messages", id);
  return mid ? ctx.db.get(mid) : null;
}
export function mustThread(ctx: ReadCtx, id: string): ThreadDoc {
  const t = thread(ctx, id);
  if (!t) throw new EmberError("ValidationError", `agent: unknown thread ${id}`);
  return t;
}
const isHandle = (s: string | undefined) => s === undefined || s.startsWith("&");

const deltasOf = (ctx: ReadCtx, m: { _id: MId; thread: GenericId<"threads"> }) =>
  ctx.db.query("deltas").withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("message", m._id)).collect();
/** Deletes the deltas of `m` and returns their text and reasoning (in seq order): one read for both. */
function takeDeltas(ctx: Ctx, m: { _id: MId; thread: GenericId<"threads"> }): { text: string; reasoning: string } {
  let text = "";
  let reasoning = "";
  for (const d of deltasOf(ctx, m)) {
    text += d.text;
    if (d.reasoning) reasoning += d.reasoning;
    ctx.db.delete(d._id);
  }
  return { text, reasoning };
}
export const clearDeltas = (ctx: Ctx, m: { _id: MId; thread: GenericId<"threads"> }) => void takeDeltas(ctx, m);

/** Writes batch `seq` of `m`, merging it with the batches before it on a compaction boundary (DELTA_FANOUT). */
function writeDelta(ctx: Ctx, m: { _id: MId; thread: GenericId<"threads"> }, seq: number, text: string, reasoning?: string) {
  let span = 1;
  while (Number.isSafeInteger(seq) && seq >= 0 && (seq + 1) % (span * DELTA_FANOUT) === 0) span *= DELTA_FANOUT;
  const row = { thread: m.thread, message: m._id, seq, text, ...(reasoning ? { reasoning } : {}) };
  if (span === 1) {
    ctx.db.insert("deltas", row);
    return;
  }
  // The rows of [seq + 1 - span, seq): already merged into at most 15 per level below `span`.
  const rows = ctx.db.query("deltas").withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("message", m._id).gte("seq", seq + 1 - span).lt("seq", seq)).collect();
  const [first, ...rest] = rows;
  if (!first) {
    ctx.db.insert("deltas", row);
    return;
  }
  const merged = rows.map((d) => d.reasoning ?? "").join("") + (reasoning ?? "");
  ctx.db.patch(first._id, { text: rows.map((d) => d.text).join("") + text, ...(merged ? { reasoning: merged } : {}) });
  for (const d of rest) ctx.db.delete(d._id);
}

export const addUsage = (a: Usage, b: Usage): Usage => ({ inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, totalTokens: a.totalTokens + b.totalTokens });

/**
 * Adds a step's usage to its thread (with `thread`: more fields for the same write) and calls the app's onUsage handle
 * (in this transaction; a throw is undone and logged).
 */
function recordUsage(ctx: Ctx, m: MessageDoc, usage: Usage | undefined, model: string | undefined, provider: string | undefined, thread?: { updatedAt: number }) {
  if (!usage) {
    if (thread) ctx.db.patch(m.thread, thread);
    return;
  }
  const t = ctx.db.get(m.thread);
  if (t) ctx.db.patch(t._id, { ...thread, usage: addUsage(t.usage, usage) });
  if (!m.onUsage) return;
  try {
    ctx.runMutation(unsafeRef<"mutation">(m.onUsage), {
      threadId: m.thread,
      messageId: m._id,
      ...(m.userId !== undefined ? { userId: m.userId } : {}),
      ...(m.agentName !== undefined ? { agentName: m.agentName } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      usage,
    });
  } catch (e) {
    console.error(`agent: onUsage for message ${m._id} failed: ${errorText(e)}`);
  }
}

const isSealedRow = (x: MessageDoc) => x.sealed !== undefined || x.sealedAt !== undefined;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const resultsIn = (x: MessageDoc): string[] => x.parts.flatMap((p) => (p.type === "tool-result" ? [p.toolCallId] : []));

/**
 * The step whose calls a tool message answers: the one that `toolSteps` names, or else the one right before it. Null: it is
 * not among `xs`. Undefined: nothing says. The app saved the message (it has no `action`), or it is one of a release that
 * put two replies on one `stepOrder`, and either could be meant.
 */
function stepOf(ctx: ReadCtx, t: MessageDoc, xs: readonly MessageDoc[]): string | null | undefined {
  if (t.role !== "tool" || t.action === undefined) return undefined;
  const named = ctx.db.get(toolStepId(t));
  if (named) return named.step;
  const at = (stepOrder: number) => xs.filter((x) => x.order === t.order && x.stepOrder === stepOrder);
  const before = at(t.stepOrder - 1);
  if (before.length > 1 || at(t.stepOrder).length > 1) return undefined;
  return before[0]?._id ?? null;
}

/**
 * What a model takes of these, where two replies to one prompt took turns (#637): the results of a step (`stepOf`) right
 * after it, never without it, and no call of a step (it has an `action`) that has no result, as another reply is still at
 * it, or it was stopped. Providers reject both. (The app may have saved one since, also after another message of the user:
 * the call stays then.) All else stays as it is and where it is.
 */
function paired(ctx: ReadCtx, xs: readonly MessageDoc[]): MessageDoc[] {
  const steps = new Map(xs.map((x) => [x, stepOf(ctx, x, xs)]));
  return xs.flatMap((x) => {
    if (steps.get(x) !== undefined) return []; // with its step
    if (x.role !== "assistant" || x.action === undefined) return [x];
    const results = xs.filter((t) => steps.get(t) === x._id);
    const has = new Set([x, ...results, ...xs.filter((t) => t.role === "tool" && steps.get(t) === undefined && t.order >= x.order)].flatMap(resultsIn));
    const parts = x.parts.filter((p) => p.type !== "tool-call" || has.has(p.toolCallId));
    if (parts.length === x.parts.length) return [x, ...results];
    // (Reasoning alone is no message.)
    return parts.some((p) => p.type !== "reasoning") ? [{ ...x, parts }, ...results] : [];
  });
}

/** The context window for the message at (order, stepOrder): the last `recent` messages before it, plus search hits. */
function contextFor(ctx: ReadCtx, m: MessageDoc, recent: number, search: { text: string; limit: number } | undefined): ContextMessage[] {
  // A sealed message (`zeroAccessHistory`) is not readable here: the client resends what the model should see.
  const usable = (x: MessageDoc) => x.sealed === undefined && x.sealedAt === undefined && (x.status === "success" || (x.status === "aborted" && x.text !== ""));
  const sameTurn = ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("order", m.order).lt("stepOrder", m.stepOrder))
    .collect()
    .filter(usable);
  const earlier: MessageDoc[] = [];
  if (recent > sameTurn.length) {
    // `paginate`, not `take`: within the read budget it ends early (#465), so a thread of large messages gives a shorter
    // window, newest kept.
    const page = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", m.thread).lt("order", m.order)).order("desc").paginate({ numItems: recent * 2, cursor: null });
    for (const x of page.page) {
      if (!usable(x)) continue;
      earlier.push(x);
      if (earlier.length + sameTurn.length >= recent) break;
    }
    earlier.reverse();
  }
  let window = paired(ctx, [...earlier, ...sameTurn]);
  // A window never starts in the middle of a tool exchange (providers reject a tool result without its call).
  while (window.length && (window[0]!.role === "tool" || (window[0]!.role === "assistant" && window[0]!.parts.some((p) => p.type === "tool-call") && window[0]!.order !== m.order))) window = window.slice(1);
  const out: ContextMessage[] = [];
  if (search && search.limit > 0 && search.text.trim()) {
    const inWindow = new Set(window.map((x) => x._id));
    const first = window[0];
    const before = (x: MessageDoc) => !first || x.order < first.order || (x.order === first.order && x.stepOrder < first.stepOrder);
    // `start` refused a search before writing anything; this guards any other caller.
    checkSearch(ctx);
    const hits = takeWithin(ctx, (n) => ctx.db.query("messages").withSearchIndex("search_text", (q) => q.search("text", search.text).eq("thread", m.thread)).take(n), search.limit + recent + 1)
      .filter((x) => !inWindow.has(x._id) && x._id !== m._id && (x.role === "user" || x.role === "assistant") && x.text !== "" && usable(x) && before(x))
      .slice(0, search.limit)
      .sort((a, b) => a.order - b.order || a.stepOrder - b.stepOrder);
    // Text only: a hit's tool calls would have no results in the window.
    for (const x of hits) out.push({ _id: x._id, role: x.role, parts: [{ type: "text", text: x.text }], order: x.order, stepOrder: x.stepOrder });
  }
  for (const x of window) out.push({ _id: x._id, role: x.role, parts: x.parts, order: x.order, stepOrder: x.stepOrder });
  return out;
}

/**
 * Deletes up to DELETE_BATCH rows of a thread (deltas, then messages); true when more may be left. A delete reads its
 * document again, so a batch also ends where the read budget does (`fitting`, #236), and the next batch goes on.
 * `also`: deletes what `/convex` keeps beside each message, at most one document. `max`: rows per batch.
 */
export function deleteSome(ctx: Ctx, t: TId, also?: (m: MessageDoc) => void, max = DELETE_BATCH): boolean {
  let n = 0;
  for (const table of ["deltas", "messages"] as const) {
    for (;;) {
      // Each row is read twice: by the take and by its delete.
      const k = Math.min(max - n, Math.floor(fitting(ctx) / (also ? 4 : 2)));
      if (k < 1) return true;
      const rows =
        table === "deltas" ? ctx.db.query("deltas").withIndex("by_thread", (q) => q.eq("thread", t)).take(k) : ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", t)).take(k);
      for (const x of rows) {
        if ("job" in x && x.job) ctx.scheduler.cancel(x.job);
        if ("parts" in x) {
          also?.(x);
          clearToolStep(ctx, x);
        }
        ctx.db.delete(x._id);
        n++;
      }
      if (rows.length < k) break;
    }
  }
  return n >= max;
}

/**
 * Stops a pending or streaming message: the job is cancelled, the streamed text kept (with `zeroAccess`, dropped when
 * the row could then not be sealed: `dropUnsealable`).
 */
export function stop(ctx: Ctx, m: MessageDoc, reason: string, zeroAccess: boolean) {
  if (m.job) ctx.scheduler.cancel(m.job);
  const patch: MessagePatch = { status: "aborted", error: reason, job: undefined };
  const { text, reasoning } = takeDeltas(ctx, m);
  if ((text || reasoning) && m.status === "streaming" && m.role === "assistant") {
    patch.parts = [
      ...(reasoning ? [{ type: "reasoning" as const, text: reasoning }] : []),
      ...m.parts.filter((p) => p.type !== "text" && (!reasoning || p.type !== "reasoning")),
      ...(text ? [{ type: "text" as const, text }] : []),
    ];
    patch.text = text;
  }
  writeStep(ctx, m, patch, zeroAccess);
}

/** Whether a message that failed with `NO_SEAL_KEY` is generated again by itself: its job, which only such a one keeps (`fail`), has an attempt left. */
function runsAgain(ctx: Ctx, m: MessageDoc): boolean {
  const job = m.status === "failed" && m.error === NO_SEAL_KEY && m.job !== undefined ? ctx.scheduler.get(m.job) : null;
  return job?.state.kind === "pending" || job?.state.kind === "inProgress";
}

/** What a step of a run `expireRuns` found dead says. */
export const RUN_EXPIRED = "agent: run expired (its action stopped before finishing the step)";
/** When run `runId` started (`start` writes `<ctx.now in base 36>-<random>`); undefined when it does not say. */
function runStart(runId: string | undefined): number | undefined {
  const head = runId?.split("-")[0];
  if (!head || !/^[0-9a-z]+$/.test(head)) return undefined;
  const t = parseInt(head, 36);
  return Number.isSafeInteger(t) ? t : undefined;
}

/** A `streaming` message whose run started more than `maxRunMs` ago. */
export const runExpired = (ctx: ReadCtx, m: MessageDoc, maxRunMs: number): boolean => ctx.now - (runStart(m.runId) ?? Infinity) > maxRunMs;

/**
 * `expireRuns`: how long past `maxRunMs` a `pending` message whose job the scheduler no longer knows may wait before it
 * is taken as dead (the job's retries with backoff, an hour at most each by default, and the actions Queue's lease).
 */
export const PENDING_GRACE_MS = 60 * 60_000;
/**
 * A `pending` message whose generation can never start: every `pending` row has a job (`send`, `retry`), which it loses
 * when it leaves `pending` (with `zeroAccess`, when its step ends). A job that ended (failed after its last attempt, succeeded without starting
 * the step, cancelled) never will; a job the scheduler does not know (past its retention, or no job reader) only by age.
 */
function pendingDead(ctx: Ctx, x: MessageDoc, maxRunMs: number): boolean {
  const job = x.job === undefined ? null : ctx.scheduler.get(x.job);
  if (job) return job.state.kind === "failed" || job.state.kind === "success" || job.state.kind === "canceled";
  return ctx.now - x._creationTime > maxRunMs + PENDING_GRACE_MS;
}

/** The streaming message of run `runId`, or null when it was aborted, finished or taken by another run. */
export function owned(ctx: ReadCtx, id: string, runId: string): MessageDoc | null {
  const m = message(ctx, id);
  return m && m.status === "streaming" && m.runId === runId ? m : null;
}

const generationValidator = v.object({
  /** Handle of the app's generation action (`agent.action()`). */
  action: v.string(),
  onUsage: v.optional(v.string()),
  agentName: v.optional(v.string()),
});

function schedule(ctx: Ctx, id: MId, action: string): string {
  return ctx.scheduler.runAfter(0, action, { messageId: id });
}

export const functions = {
  lib: {
    createThread: mutation({
      args: { userId: v.optional(v.string()), title: v.optional(v.string()), summary: v.optional(v.string()), metadata: v.optional(v.any()) },
      returns: v.string(),
      handler: (ctx, a) => {
        const doc: Omit<ThreadDoc, "_id" | "_creationTime"> = { status: "active", usage: ZERO, lastOrder: -1, updatedAt: ctx.now };
        if (a.userId !== undefined) doc.userId = a.userId;
        if (a.title !== undefined) doc.title = a.title;
        if (a.summary !== undefined) doc.summary = a.summary;
        if (a.metadata !== undefined) doc.metadata = a.metadata;
        return ctx.db.insert("threads", doc);
      },
    }),

    getThread: query({
      args: { threadId: v.string() },
      handler: (ctx, { threadId }): AgentThread | null => {
        const t = thread(ctx, threadId);
        return t ? publicThread(t) : null;
      },
    }),

    /** Threads of a user, most recently updated first. */
    listThreads: query({
      args: { userId: v.optional(v.string()), paginationOpts: paginationOptsValidator },
      handler: (ctx, { userId, paginationOpts }) => {
        const r = ctx.db
          .query("threads")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .order("desc")
          .paginate(paginationOpts);
        return { ...r, page: r.page.map(publicThread) };
      },
    }),

    updateThread: mutation({
      args: {
        threadId: v.string(),
        patch: v.object({ title: v.optional(v.string()), summary: v.optional(v.string()), status: v.optional(v.union(v.literal("active"), v.literal("archived"))), metadata: v.optional(v.any()) }),
      },
      handler: (ctx, { threadId, patch }): AgentThread => {
        const t = mustThread(ctx, threadId);
        ctx.db.patch(t._id, { ...patch, updatedAt: ctx.now });
        return publicThread(ctx.db.get(t._id)!);
      },
    }),

    /** Deletes a thread with its messages and deltas (in batches: big threads finish in scheduled jobs). */
    deleteThread: mutation({
      args: { threadId: v.string() },
      returns: v.boolean(),
      handler: (ctx, { threadId }) => {
        const t = thread(ctx, threadId);
        if (!t) return false;
        if (deleteSome(ctx, t._id)) ctx.scheduler.runAfter(0, "lib:deleteBatch", { threadId: t._id });
        else ctx.db.delete(t._id);
        return true;
      },
    }),

    deleteBatch: internalMutation({
      args: { threadId: v.id("threads") },
      handler: (ctx, { threadId }) => {
        if (deleteSome(ctx, threadId)) ctx.scheduler.runAfter(0, "lib:deleteBatch", { threadId });
        else if (ctx.db.get(threadId)) ctx.db.delete(threadId);
      },
    }),

    /**
     * Saves a prompt (optional) and, with `generate`, an assistant placeholder plus the job that streams it — all in
     * the caller's transaction. Without `prompt`, the response answers the thread as it is.
     */
    send: mutation({
      args: {
        threadId: v.string(),
        userId: v.optional(v.string()),
        prompt: v.optional(v.object({ role: v.optional(roleValidator), parts: v.array(partValidator), metadata: v.optional(v.any()) })),
        generate: v.optional(generationValidator),
        /** `zeroAccessHistory` (the `Agent` sends it): a prompt whose sealed form would not fit is refused (`SEAL_TOO_LARGE`). */
        zeroAccess: v.optional(v.boolean()),
      },
      handler: (ctx, a): { messageId?: string; responseId?: string; order: number } => {
        const t = mustThread(ctx, a.threadId);
        if (!a.prompt && !a.generate) throw new EmberError("ValidationError", "agent: send needs a prompt or generate");
        if (a.generate && (!a.generate.action.startsWith("&") || !isHandle(a.generate.onUsage))) {
          throw new EmberError("ValidationError", "agent: generate.action and onUsage must be function handles");
        }
        const userId = a.userId ?? t.userId;
        let order = t.lastOrder;
        let messageId: MId | undefined;
        if (a.prompt) {
          order = t.lastOrder + 1;
          const doc: Omit<MessageDoc, "_id" | "_creationTime"> = { thread: t._id, order, stepOrder: 0, role: a.prompt.role ?? "user", parts: a.prompt.parts, text: textOf(a.prompt.parts), status: "success" };
          if (userId !== undefined) doc.userId = userId;
          if (a.prompt.metadata !== undefined) doc.metadata = a.prompt.metadata;
          if (a.zeroAccess) refuseUnsealable(doc);
          messageId = ctx.db.insert("messages", doc);
        }
        const out: { messageId?: string; responseId?: string; order: number } = { order: Math.max(order, 0) };
        if (messageId) out.messageId = messageId;
        if (a.generate) {
          if (order < 0) throw new EmberError("ValidationError", "agent: nothing to answer in an empty thread");
          // After a prompt inserted here, the turn holds only it (step 0): no read for the next step. A prompt opens
          // order `lastOrder + 1`, which nothing holds yet: only `send` creates orders, and it always moves
          // `lastOrder` to them; a response without a prompt, tool messages and next steps use an existing order.
          const stepOrder = messageId ? 1 : (lastOfOrder(ctx, t._id, order)?.stepOrder ?? 0) + 1;
          const action = a.generate.action;
          const doc: Omit<MessageDoc, "_id" | "_creationTime"> = { thread: t._id, order, stepOrder, role: "assistant", parts: [], text: "", status: "pending", action };
          if (userId !== undefined) doc.userId = userId;
          if (a.generate.agentName !== undefined) doc.agentName = a.generate.agentName;
          if (a.generate.onUsage !== undefined) doc.onUsage = a.generate.onUsage;
          // Written once, with the job that generates it (no insert and then a patch).
          out.responseId = ctx.db.insert("messages", (rid) => ({ ...doc, job: schedule(ctx, rid, action) }));
        }
        ctx.db.patch(t._id, { lastOrder: Math.max(order, t.lastOrder), updatedAt: ctx.now });
        return out;
      },
    }),

    getMessage: query({
      args: { messageId: v.string() },
      handler: (ctx, { messageId }): AgentMessage | null => {
        const m = message(ctx, messageId);
        return m ? publicMessage(m) : null;
      },
    }),

    /**
     * Messages of a thread, newest first (`paginationOpts`). `streamArgs: { kind: "list" }` returns only the deltas of
     * messages being streamed (`streams`, an empty page); `{ kind: "page" }` returns the page plus the deltas of its
     * streaming messages, for a client that reads both from one query.
     */
    listMessages: query({
      args: { threadId: v.string(), paginationOpts: v.optional(paginationOptsValidator), streamArgs: streamArgsValidator, excludeToolMessages: v.optional(v.boolean()) },
      handler: (ctx, a): { page: AgentMessage[]; isDone: boolean; continueCursor: string; streams?: StreamDelta[] } => {
        // The id only, not the thread row: a read of it would re-run every page and stream subscription on each
        // thread write (`lastOrder`/`updatedAt` per message, usage, title). Same result: a thread's messages and
        // deltas are deleted before its row (`deleteThread`), so a thread that is gone has none. Only an empty page
        // reads the row, so a thread that is gone keeps its answer (cursor "", as an id of no thread).
        const tid = ctx.db.normalizeId("threads", a.threadId);
        if (a.streamArgs?.kind === "list") {
          const streams = tid ? ctx.db.query("deltas").withIndex("by_thread", (q) => q.eq("thread", tid)).collect().map(publicDelta) : [];
          return { page: [], isDone: true, continueCursor: "", streams };
        }
        if (!tid) return { page: [], isDone: true, continueCursor: "", ...(a.streamArgs ? { streams: [] } : {}) };
        // A page of large messages ends early within the read budget (#465), its cursor where it stopped. With
        // `{ kind: "page" }` it leaves a document's worth of budget for its messages' deltas.
        const opts = a.paginationOpts ?? { numItems: 50, cursor: null };
        const r = ctx.db
          .query("messages")
          .withIndex("by_thread", (q) => q.eq("thread", tid))
          .order("desc")
          .paginate(a.streamArgs?.kind === "page" ? { ...opts, maximumBytesRead: Math.max(1, Math.min(opts.maximumBytesRead ?? Infinity, ctx.meta.getTransactionMetrics().bytesRead.remaining - DOCUMENT_SIZE)) } : opts);
        if (!r.page.length && !ctx.db.get(tid)) return { page: [], isDone: true, continueCursor: "", ...(a.streamArgs ? { streams: [] } : {}) };
        const docs = a.excludeToolMessages ? r.page.filter((m) => m.role !== "tool") : r.page;
        const out: { page: AgentMessage[]; isDone: boolean; continueCursor: string; streams?: StreamDelta[] } = { page: docs.map(publicMessage), isDone: r.isDone, continueCursor: r.continueCursor };
        if (a.streamArgs?.kind === "page") out.streams = docs.filter((m) => m.status === "streaming").flatMap((m) => deltasOf(ctx, m).map(publicDelta));
        return out;
      },
    }),

    /** Full-text search over a thread's (or a user's) messages, best first. */
    searchMessages: query({
      args: { text: v.string(), threadId: v.optional(v.string()), userId: v.optional(v.string()), limit: v.optional(v.number()) },
      handler: (ctx, a): AgentMessage[] => {
        if (a.threadId === undefined && a.userId === undefined) throw new EmberError("ValidationError", "agent: searchMessages needs threadId or userId");
        checkSearch(ctx);
        const t = a.threadId === undefined ? undefined : thread(ctx, a.threadId);
        if (a.threadId !== undefined && !t) return [];
        // Within the read budget (#236): fewer results (still best first) once another might not fit.
        const hits = takeWithin(
          ctx,
          (n) =>
            ctx.db
              .query("messages")
              .withSearchIndex("search_text", (q) => {
                let s = q.search("text", a.text);
                if (t) s = s.eq("thread", t._id);
                if (a.userId !== undefined) s = s.eq("userId", a.userId);
                return s;
              })
              .take(n),
          Math.min(a.limit ?? 10, 100),
        );
        return hits.map(publicMessage);
      },
    }),

    /** Aborts the pending/streaming messages of a thread, or one message; one that failed with `NO_SEAL_KEY` too while its job has an attempt left. Returns how many. */
    abort: mutation({
      /**
       * `seal` (the `Agent` sends it with `zeroAccessHistory`): write-time refusal of the stopped steps (`stop`), and
       * `action`, the handle of THAT Agent's generation action, is scheduled once more on one stopped message, so the
       * aborted turns are sealed even when no run is left to do it (aborted before it started, or its isolate died).
       * Never a stopped row's own `action`: a thread can hold rows of a plain Agent, whose action does not seal
       * (CodeRabbit r4734133315). Without `action` nothing is scheduled.
       */
      args: { threadId: v.optional(v.string()), messageId: v.optional(v.string()), reason: v.optional(v.string()), seal: v.optional(v.boolean()), action: v.optional(v.string()) },
      returns: v.number(),
      handler: (ctx, a) => {
        const reason = a.reason ?? "aborted";
        const stopped: MessageDoc[] = [];
        if (a.messageId !== undefined) {
          const m = message(ctx, a.messageId);
          if (!m || (m.status !== "pending" && m.status !== "streaming" && !runsAgain(ctx, m))) return 0;
          stop(ctx, m, reason, a.seal === true);
          stopped.push(m);
        } else {
          if (a.threadId === undefined) throw new EmberError("ValidationError", "agent: abort needs threadId or messageId");
          const t = thread(ctx, a.threadId);
          if (!t) return 0;
          for (const status of ["pending", "streaming"] as const) {
            for (const m of ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", t._id).eq("status", status)).collect()) {
              stop(ctx, m, reason, a.seal === true);
              stopped.push(m);
            }
          }
          // (Only the last message of a thread runs again: `start`.)
          const m = ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", t._id).eq("status", "failed")).order("desc").first();
          if (m && runsAgain(ctx, m)) {
            stop(ctx, m, reason, a.seal === true);
            stopped.push(m);
          }
        }
        // One run seals the whole thread (`turnToSeal`): its `start` finds the message aborted and only seals.
        if (a.seal && a.action !== undefined && stopped[0]) schedule(ctx, stopped[0]._id, a.action);
        return stopped.length;
      },
    }),

    /**
     * `zeroAccessHistory` (`Agent.sealTurn` calls it first): aborts the `streaming` messages of `messageId`'s thread
     * whose run started more than `maxRunMs` ago (`runId` carries its start), with `RUN_EXPIRED`. A run's action that
     * died (an evicted or crashed isolate, a deploy) never finishes its steps, and a redelivery of its job finds them
     * `streaming` and does nothing (`start`), so without this its turn stayed `streaming`, skipped by the sealer, its
     * prompt in clear until someone aborted it. A live run past that age loses its steps (its next write finds them
     * aborted and stops). A `pending` message whose generation can no longer start is aborted the same way (advisory
     * (a), sixth round): its job ended without starting it (`failed` after its last attempt, `success`, `canceled`),
     * or, when the scheduler no longer knows the job (past its retention, or no job reader), the row is older than
     * `maxRunMs` + `PENDING_GRACE_MS`; otherwise the sealer skipped its turn and its prompt stayed in clear forever.
     * Reads one row per running message of the thread, like `unsealableOrders`, plus one job per pending one.
     * Returns how many it aborted.
     */
    expireRuns: mutation({
      args: { messageId: v.string(), maxRunMs: v.number(), zeroAccess: v.optional(v.boolean()) },
      returns: v.number(),
      handler: (ctx, a) => {
        const m = message(ctx, a.messageId);
        if (!m) return 0;
        let n = 0;
        for (const x of ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", m.thread).eq("status", "streaming")).collect()) {
          if (!runExpired(ctx, x, a.maxRunMs)) continue;
          stop(ctx, x, RUN_EXPIRED, a.zeroAccess === true);
          n++;
        }
        for (const x of ctx.db.query("messages").withIndex("by_thread_status", (q) => q.eq("thread", m.thread).eq("status", "pending")).collect()) {
          if (!pendingDead(ctx, x, a.maxRunMs)) continue;
          stop(ctx, x, RUN_EXPIRED, a.zeroAccess === true);
          n++;
        }
        return n;
      },
    }),

    /** Runs a failed or aborted assistant step again (same handle). False when it cannot be retried. */
    retry: mutation({
      args: { messageId: v.string() },
      returns: v.boolean(),
      handler: (ctx, { messageId }) => {
        const m = message(ctx, messageId);
        if (!m || m.role !== "assistant" || !m.action || (m.status !== "failed" && m.status !== "aborted")) return false;
        // A turn already sealed (`zeroAccessHistory`): its prompt is not readable here, so a retry would answer nothing.
        // The client opens it and sends it again (`sendMessage`) instead.
        // A message whose content was dropped (`unsealable`, `sealedAt` without `sealed`) is no different.
        if (isSealedRow(m) || turnOf(ctx, m).some(isSealedRow)) return false;
        clearDeltas(ctx, m);
        // `sealed: undefined`: never set here (refused above), kept so no stale seal can survive a reset.
        ctx.db.patch(m._id, { status: "pending", parts: [], text: "", error: undefined, sealed: undefined, sealedAt: undefined, unsealable: undefined, usage: undefined, finishReason: undefined, runId: undefined, job: schedule(ctx, m._id, m.action) });
        return true;
      },
    }),

    // ------------------------------------------------------------------- the generation run (called by agent.action())

    /**
     * pending → streaming, owned by a fresh runId; returns the context window. Null: aborted, or a duplicate job.
     * `{ failed: true }`: the step was failed here (a context search on an install without search).
     *
     * A message that failed with `NO_SEAL_KEY` starts again when its job does: the runtime runs an action that threw once
     * more, the model was not called, and the app may have its key by then. Not once the thread went on (its answer would
     * come before what the user wrote since), nor when a part of the turn is sealed: `noKey` then, and nothing is sealed.
     */
    start: mutation({
      /** `zeroAccess`: the run's end will be sealed. Gives the thread's owner (`owner`), whom the key is asked for; the component of `/convex` refuses it. */
      args: { messageId: v.string(), recentMessages: v.number(), search: v.optional(v.object({ limit: v.number() })), zeroAccess: v.optional(v.boolean()) },
      handler: (ctx, a): { runId: string; threadId: string; userId?: string; owner?: string; agentName?: string; context: ContextMessage[] } | { failed: true; noKey?: true } | null => {
        const m = message(ctx, a.messageId);
        const isAgain = m?.status === "failed" && m.error === NO_SEAL_KEY;
        if (!m || (m.status !== "pending" && !isAgain)) return null;
        if (isAgain) {
          const last = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", m.thread)).order("desc").first();
          if (!a.zeroAccess || last?._id !== m._id || turnOf(ctx, m).some(isSealedRow)) return { failed: true, noKey: true };
        }
        // `contextOptions.searchOtherMessages` on an install without search: checked before the message is touched,
        // and the step fails with the reason (a throw would leave it pending while its job is retried and gives up).
        // `{ failed: true }`: the step failed and is recorded, unlike `null` (nothing to do), so the seal that follows
        // is best effort as after any failed generation (CodeRabbit r4734133311).
        if (a.search && !searchOn(ctx)) {
          ctx.db.patch(m._id, { status: "failed", error: SEARCH_OFF, job: undefined });
          return { failed: true };
        }
        const runId = `${ctx.now.toString(36)}-${Math.floor(ctx.random() * 2 ** 48).toString(36)}`;
        ctx.db.patch(m._id, { status: "streaming", runId, job: a.zeroAccess ? m.job : undefined, ...(isAgain ? { error: undefined } : {}) });
        // The prompt of this turn is what the context search looks for.
        const prompt = a.search ? ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("order", m.order).eq("stepOrder", 0)).unique() : null;
        const context = contextFor(ctx, m, a.recentMessages, a.search && prompt ? { text: prompt.text, limit: a.search.limit } : undefined);
        const owner = a.zeroAccess ? ctx.db.get(m.thread)?.userId : undefined;
        return { runId, threadId: m.thread, ...(m.userId !== undefined ? { userId: m.userId } : {}), ...(owner !== undefined ? { owner } : {}), ...(m.agentName !== undefined ? { agentName: m.agentName } : {}), context };
      },
    }),

    /** A batch of streamed text. False once the message was aborted (or another run owns it): the action stops. */
    appendDelta: mutation({
      args: { messageId: v.string(), runId: v.string(), seq: v.number(), text: v.string(), reasoning: v.optional(v.string()) },
      returns: v.boolean(),
      handler: (ctx, a) => {
        const m = owned(ctx, a.messageId, a.runId);
        if (!m) return false;
        writeDelta(ctx, m, a.seq, a.text, a.reasoning);
        return true;
      },
    }),

    /**
     * A finished model step: final parts and usage (onUsage in this transaction), deltas deleted. With tool calls,
     * a `tool` message is opened (streaming while the tools run) and returned.
     */
    /**
     * `zeroAccessHistory`: the finished messages of the turn of `messageId` (same thread and `order`; success, failed
     * or aborted) not sealed yet, and the component's physical messages table (what the seal binds in its AAD).
     */
    turnToSeal: query({
      /**
       * `skip`: messages this call of `Agent.sealTurn` already gave the seal hook, which could not seal them (they
       * stay in clear for the next run): left out, so the call goes on past them (N2, fifth round). At most
       * SEAL_BATCH ids: the rows read grow by that many at most.
       */
      /**
       * `beforeOrder`: only turns with `order` below it (the cursor of `Agent.sealTurn`, a range of `by_thread_seal`:
       * the turns above it are never read). `resume`: without `beforeOrder`, start below the thread's `sealResume`
       * (returned as `from`), so a call goes on where an earlier one stopped behind failing messages.
       */
      args: { messageId: v.string(), skip: v.optional(v.array(v.string()).max(SEAL_BATCH)), beforeOrder: v.optional(v.number()), resume: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("messages", a.messageId);
        const m = id ? ctx.db.get(id) : null;
        if (!m) return null;
        const thread = ctx.db.get(m.thread);
        const from = a.beforeOrder ?? (a.resume ? thread?.sealResume?.order : undefined);
        const name = (ctx as unknown as { component: { name?: string } }).component.name ?? "agent";
        // The whole thread, not only this turn: a turn whose action died (isolate killed, CPU limit, a deploy), whose
        // key lookup threw, or that was aborted outside a run is sealed by the next run of the thread.
        // Never a turn still running, nor the thread's last turn while unanswered (`unsealableOrders`).
        const running = unsealableOrders(ctx, m.thread);
        const skip = new Set(a.skip ?? []);
        // The key is the thread's, so its owner is the thread's stored `userId`, never this message's: `send` keeps a
        // per-message `userId` override on the prompt and response rows only, and one such row must not pick the key
        // every row of the thread is sealed to (CodeRabbit r4733881536).
        const owner = thread?.userId;
        // Only the rows not sealed yet, a bounded slice of them, newest turn first: a thread's sealed history is never
        // read again, and one that ran for long before `zeroAccessHistory` is sealed over the next calls. The skipped
        // turns are jumped over, not read: one range of `order` per gap between them (an empty range reads nothing).
        // Read in pages (SEAL_PAGE), and the batch stops at SEAL_BATCH messages or SEAL_BYTES of plaintext (at least
        // one): the rows it holds, and what the action seals, stay a few MiB whatever the rows' sizes.
        // A message that could not be sealed (`sealFit`: too large, or file ids an envelope refuses) goes back without
        // its content, marked `unsealable`: `sealTurn` drops its content, so it is never picked again and never fails
        // the batch (B2, B3; B1 of the fifth round).
        // `from` (the caller's cursor) is one more upper bound: the turns at or above it are never read.
        type Out = { _id: string; order: number; role: MessageRole; parts: MessagePart[]; text: string; error?: string; hash: string; unsealable?: Unsealable };
        const messages: Out[] = [];
        let bytes = 0;
        let more = false;
        const cuts = [...running].filter((o) => from === undefined || o < from).sort((x, y) => y - x);
        for (let i = 0; i <= cuts.length && !more; i++) {
          const hi = i > 0 ? cuts[i - 1] : from;
          const lo = cuts[i];
          if (hi !== undefined && lo !== undefined && hi - lo <= 1) continue;
          let cursor: string | null = null;
          while (!more) {
            // A page ends early within the read budget (#465); no other page once it might not hold one more message:
            // `more`, and the next call goes on.
            if (messages.length && fitting(ctx) < 1) {
              more = true;
              break;
            }
            const r = ctx.db
              .query("messages")
              .withIndex("by_thread_seal", (q) => {
                const b = q.eq("thread", m.thread).eq("sealedAt", undefined);
                const low = lo === undefined ? b : b.gt("order", lo);
                return hi === undefined ? low : low.lt("order", hi);
              })
              .order("desc")
              .paginate({ numItems: SEAL_PAGE, cursor });
            for (const x of r.page) {
              if (!needsSeal(x) || running.has(x.order) || skip.has(x._id)) continue;
              if (messages.length >= SEAL_BATCH || bytes >= SEAL_BYTES) {
                more = true;
                break;
              }
              const fit = sealFit(x);
              if (!fit.fits) {
                messages.push({ _id: x._id, order: x.order, role: x.role, parts: [], text: "", hash: contentHash(x), unsealable: fit.reason });
                continue;
              }
              bytes += fit.plaintext;
              messages.push({ _id: x._id, order: x.order, role: x.role, parts: x.parts, text: x.text, ...(x.error !== undefined ? { error: x.error } : {}), hash: contentHash(x) });
            }
            if (r.isDone) break;
            cursor = r.continueCursor;
          }
        }
        const resumeOrder = thread?.sealResume?.order;
        return {
          threadId: m.thread,
          ...(owner !== undefined ? { userId: owner } : {}),
          table: `${name.split("/").join("$")}$messages`,
          messages,
          more,
          ...(from !== undefined ? { from } : {}),
          ...(resumeOrder !== undefined ? { resumeOrder } : {}),
        };
      },
    }),
    /**
     * `zeroAccessHistory`: stores (or, without `order`, clears) where the next `Agent.sealTurn` of the thread resumes
     * (`threads.sealResume`). One row written, nothing read but the thread.
     */
    setSealResume: mutation({
      args: { threadId: v.string(), order: v.optional(v.number()) },
      handler: (ctx, a): boolean => {
        const id = ctx.db.normalizeId("threads", a.threadId);
        const t = id ? ctx.db.get(id) : null;
        if (!t) return false;
        if ((t.sealResume?.order ?? undefined) === a.order) return true;
        ctx.db.patch(t._id, { sealResume: a.order === undefined ? undefined : { order: a.order } });
        return true;
      },
    }),
    /**
     * `zeroAccessHistory`: replaces each message's content (text, non-file parts, error) by its seal, if it is still
     * the content that was sealed (`hash` of `turnToSeal`; a retry or an edit in between: skipped). An item marked
     * `unsealable` (by `turnToSeal`), or whose sealed row would pass the document limit, has its content dropped
     * instead (`unsealable`: the reason `sealFit` gives here again, `"too-large"` for a sealed row over the limit;
     * `sealedAt`): one message never fails the batch, and a message that cannot be sealed is never kept in clear.
     * Returns how many were sealed and the ids dropped. Within the read budget (#236): an item reads its message twice
     * (here and its write), so past the first, the items that might not fit are left in clear for the next call
     * (`deferred`, only when there are some).
     */
    sealTurn: mutation({
      args: { items: v.array(v.object({ id: v.string(), hash: v.string(), sealed: v.optional(v.any()), unsealable: v.optional(unsealableValidator) })) },
      handler: (ctx, a): { sealed: number; dropped: string[]; deferred?: string[] } => {
        if (a.items.length > SEAL_BATCH) throw new EmberError("ValidationError", `agent: sealTurn takes at most ${SEAL_BATCH} items`);
        let n = 0;
        // Read once per thread, not once per item: re-reading each item's turn cost items × the turn's rows, and a
        // turn of ~330 rows (50 × 330 > 16,384) failed every call with TooManyDocumentsRead, so nothing in the thread
        // was sealed again. Now a call reads at most SEAL_BATCH rows, their threads and the threads' running rows.
        const skip = new Map<string, Set<number>>();
        const skipOf = (thread: MessageDoc["thread"]) => {
          let s = skip.get(thread);
          if (!s) skip.set(thread, (s = unsealableOrders(ctx, thread)));
          return s;
        };
        const dropped: string[] = [];
        for (const [i, it] of a.items.entries()) {
          if (i > 0 && fitting(ctx) < 2) return { sealed: n, dropped, deferred: a.items.slice(i).map((x) => x.id) };
          const id = ctx.db.normalizeId("messages", it.id);
          const m = id ? ctx.db.get(id) : null;
          if (it.sealed !== undefined) {
            const e = it.sealed as { __e2ee?: unknown; wkm?: unknown } | null;
            if (!e || e.__e2ee !== 1 || (e.wkm !== "hpke-x25519" && e.wkm !== "hpke-x25519-mlkem768")) throw new EmberError("ValidationError", "agent: sealTurn takes zero-access (hpke-*) envelopes");
          } else if (it.unsealable === undefined) throw new EmberError("ValidationError", "agent: a sealTurn item needs sealed or unsealable");
          if (!m || !needsSeal(m) || contentHash(m) !== it.hash) continue;
          if (skipOf(m.thread).has(m.order)) continue;
          const files = m.parts.filter((p) => p.type === "file");
          let reason: Unsealable = "too-large";
          if (it.sealed !== undefined) {
            // (`runId`: the component of `/convex` keeps a hash of what was asked there.)
            const patch = { parts: files, text: "", error: undefined, sealed: it.sealed, sealedAt: ctx.now, runId: undefined };
            const { _id, _creationTime, ...rest } = { ...m, ...patch };
            void _id;
            void _creationTime;
            // Checked before the write (the engine's own measure), and the engine's refusal caught (a project with a
            // lower document limit): the message is dropped, the batch goes on.
            if (valueSize(rest) <= DOCUMENT_SIZE) {
              try {
                ctx.db.patch(m._id, patch);
                n++;
                continue;
              } catch (err) {
                if ((err as { code?: unknown } | null)?.code !== "DocumentTooLarge") throw err;
              }
            }
          } else {
            const fit = sealFit(m);
            if (fit.fits) continue; // marked unsealable, but it fits: never drop what a seal can hold
            reason = fit.reason;
          }
          ctx.db.patch(m._id, { parts: files, text: "", error: undefined, sealedAt: ctx.now, unsealable: reason, runId: undefined });
          dropped.push(m._id);
        }
        return { sealed: n, dropped };
      },
    }),

    finishStep: mutation({
      args: {
        messageId: v.string(),
        runId: v.string(),
        parts: v.array(partValidator),
        usage: v.optional(usageValidator),
        finishReason: v.optional(v.string()),
        model: v.optional(v.string()),
        provider: v.optional(v.string()),
        /** `zeroAccessHistory`: a step whose sealed form would not fit fails with `SEAL_TOO_LARGE`, its content dropped. */
        zeroAccess: v.optional(v.boolean()),
      },
      handler: (ctx, a): { ok: boolean; toolMessageId?: string; failed?: true } => {
        const m = owned(ctx, a.messageId, a.runId);
        if (!m) return { ok: false };
        clearDeltas(ctx, m);
        const patch: MessagePatch = { parts: a.parts, text: textOf(a.parts), status: "success", runId: undefined, job: undefined };
        if (a.usage) patch.usage = a.usage;
        if (a.finishReason !== undefined) patch.finishReason = a.finishReason;
        if (a.model !== undefined) patch.model = a.model;
        if (a.provider !== undefined) patch.provider = a.provider;
        // Refused at write time (could not be sealed, or over the project's document limit): the step fails (the run
        // stops: ok false), nothing of it is kept.
        const refused = writeStep(ctx, m, patch, a.zeroAccess === true, { status: "failed" });
        recordUsage(ctx, m, a.usage, a.model, a.provider, { updatedAt: ctx.now });
        if (refused) return { ok: false, failed: true };
        if (!a.parts.some((p) => p.type === "tool-call")) return { ok: true };
        const tool: Omit<MessageDoc, "_id" | "_creationTime"> = { thread: m.thread, order: m.order, stepOrder: nextStep(ctx, m), role: "tool", parts: [], text: "", status: "streaming", runId: a.runId };
        if (m.userId !== undefined) tool.userId = m.userId;
        if (m.agentName !== undefined) tool.agentName = m.agentName;
        // Carried for the next assistant step (`toolResults`), so it does not read this step back.
        if (m.action !== undefined) tool.action = m.action;
        if (m.onUsage !== undefined) tool.onUsage = m.onUsage;
        const _id = ctx.db.insert("messages", tool);
        if (tool.stepOrder !== m.stepOrder + 1) ctx.db.insert("toolSteps", { step: m._id }, { id: toolStepId({ _id }) });
        return { ok: true, toolMessageId: _id };
      },
    }),

    /** Tool results of a step; with `next`, opens the next assistant step (streaming, same run). */
    toolResults: mutation({
      args: { messageId: v.string(), runId: v.string(), parts: v.array(partValidator), next: v.boolean(), model: v.optional(v.string()), zeroAccess: v.optional(v.boolean()) },
      handler: (ctx, a): { ok: boolean; nextMessageId?: string; failed?: true } => {
        const m = owned(ctx, a.messageId, a.runId);
        if (!m) return { ok: false };
        const patch: MessagePatch = { parts: a.parts, status: "success", runId: undefined, ...(a.next ? {} : { finishReason: "tool-calls" }) };
        // Tool results that could not be sealed (`zeroAccessHistory`: `SEAL_TOO_LARGE`) or stored (the project's
        // document limit: `MESSAGE_TOO_LARGE`) fail the step.
        if (writeStep(ctx, m, patch, a.zeroAccess === true, { status: "failed", finishReason: undefined })) return { ok: false, failed: true };
        if (!a.next) return { ok: true };
        // The step's own action/onUsage (`finishStep` copies them on the tool message); a tool message from before
        // 0.10 has neither: read from the step before it. That step always exists: `finishStep` inserts a tool message
        // only after the assistant step it answers (so never step 0), and a turn's messages are deleted only with the
        // whole thread.
        const prev =
          m.action !== undefined
            ? m
            : ctx.db
                .query("messages")
                .withIndex("by_thread", (q) => q.eq("thread", m.thread).eq("order", m.order).lt("stepOrder", m.stepOrder))
                .order("desc")
                .first();
        const doc: Omit<MessageDoc, "_id" | "_creationTime"> = { thread: m.thread, order: m.order, stepOrder: nextStep(ctx, m), role: "assistant", parts: [], text: "", status: "streaming", runId: a.runId };
        if (m.userId !== undefined) doc.userId = m.userId;
        if (m.agentName !== undefined) doc.agentName = m.agentName;
        if (prev?.action !== undefined) doc.action = prev.action;
        if (prev?.onUsage !== undefined) doc.onUsage = prev.onUsage;
        return { ok: true, nextMessageId: ctx.db.insert("messages", doc) };
      },
    }),

    /** The step failed (model error): the streamed text is kept, status "failed" (`retry` runs it again). */
    fail: mutation({
      args: { messageId: v.string(), runId: v.string(), error: v.string(), usage: v.optional(usageValidator), model: v.optional(v.string()), provider: v.optional(v.string()), zeroAccess: v.optional(v.boolean()) },
      returns: v.boolean(),
      handler: (ctx, a) => {
        const m = owned(ctx, a.messageId, a.runId);
        if (!m) return false;
        const { text, reasoning } = takeDeltas(ctx, m);
        const parts: MessagePart[] = [...(reasoning ? [{ type: "reasoning" as const, text: reasoning }] : []), ...(text ? [{ type: "text" as const, text }] : [])];
        const patch: MessagePatch = { status: "failed", error: a.error, runId: undefined, job: a.error === NO_SEAL_KEY ? m.job : undefined, parts, text };
        if (a.usage) patch.usage = a.usage;
        if (a.model !== undefined) patch.model = a.model;
        if (a.provider !== undefined) patch.provider = a.provider;
        // Streamed text that could not be sealed (`zeroAccessHistory`: `SEAL_TOO_LARGE` in `error`) or stored (the
        // project's document limit) is dropped; an oversized error is cut first.
        writeStep(ctx, m, patch, a.zeroAccess === true);
        recordUsage(ctx, m, a.usage, a.model, a.provider);
        return true;
      },
    }),
  },
};

// ------------------------------------------------------------------------------------------------ dashboard

/** What the dashboard's screen reads (module `dashboard`, internal: never part of the component's API). */
export const dashboardFunctions = {
  /**
   * Threads in this shard by activity, most recent first: one user's (`by_user`; a status filters that user's), one
   * status's (`by_status`) or all (`by_updated`). Each page is a range of an index, never a scan of the table.
   */
  threads: internalQuery({
    args: { userId: v.optional(v.string()), status: v.optional(v.union(v.literal("active"), v.literal("archived"))), paginationOpts: paginationOptsValidator },
    handler: (ctx, a) => {
      const q =
        a.userId !== undefined
          ? ctx.db.query("threads").withIndex("by_user", (r) => r.eq("userId", a.userId)).order("desc")
          : a.status !== undefined
            ? ctx.db.query("threads").withIndex("by_status", (r) => r.eq("status", a.status!)).order("desc")
            : ctx.db.query("threads").withIndex("by_updated").order("desc");
      const page = (a.userId !== undefined && a.status !== undefined ? q.filter((f) => f.eq(f.field("status"), a.status!)) : q).paginate(a.paginationOpts);
      return {
        ...page,
        // `lastOrder` is the order of the last prompt, -1 before the first one.
        page: page.page.map((t) => ({ _id: t._id, userId: t.userId ?? null, title: t.title ?? null, status: t.status, prompts: t.lastOrder + 1, tokens: t.usage.totalTokens ?? null, updatedAt: t.updatedAt })),
      };
    },
  }),
  /** One thread with its last 100 messages, oldest first (a timeline); null when unknown. */
  thread: internalQuery({
    args: { threadId: v.string() },
    handler: (ctx, { threadId }) => {
      const t = thread(ctx, threadId);
      if (!t) return null;
      // `paginate`, not `take`: within the read budget it ends early (#465), the newest messages that fit.
      const messages = ctx.db
        .query("messages")
        .withIndex("by_thread", (q) => q.eq("thread", t._id))
        .order("desc")
        .paginate({ numItems: 100, cursor: null })
        .page.reverse()
        .map((m) => ({ at: m._creationTime, title: `${m.role}${m.agentName ? ` (${m.agentName})` : ""}${m.model ? ` · ${m.model}` : ""}`, status: m.status, detail: m.unsealable ? (m.unsealable === "files" ? "content dropped: its file ids cannot be sealed" : "content dropped: too large to seal") : (m.error ?? clip(m.text || toolSummary(m.parts))) }));
      return { ...publicThread(t), messages };
    },
  }),
};

// The threads' screen in the Ember Dashboard (contracts.md "Declarative screens"): threads live per shard.
export const dashboard = (deleteThread: typeof functions.lib.deleteThread): DashboardSpecInput => ({
  label: "Agent",
  icon: "bot",
  description: "Threads and their messages (a timeline of prompts, steps and tool calls); archive or delete a thread.",
  tabs: [
    {
      id: "threads",
      label: "Threads",
      blocks: [
        {
          kind: "table",
          id: "threads",
          query: dashboardFunctions.threads,
          columns: [
            { label: "Title", path: "title" },
            { label: "User", path: "userId", format: "code" },
            { label: "Status", path: "status", format: "badge" },
            { label: "Prompts", path: "prompts", format: "number" },
            { label: "Tokens", path: "tokens", format: "number" },
            { label: "Updated", path: "updatedAt", format: "ago" },
          ],
          detail: {
            query: dashboardFunctions.thread,
            fromRow: { threadId: "_id" },
            sections: [
              { kind: "kv", items: [{ label: "Title", path: "title" }, { label: "Summary", path: "summary" }, { label: "Status", path: "status", format: "badge" }, { label: "Usage", path: "usage", format: "json" }] },
              { kind: "timeline", label: "Messages", path: "messages", time: "at", title: "title", status: "status", detail: "detail" },
            ],
          },
          rowActions: [
            { id: "archive", label: "Archive", fn: functions.lib.updateThread, args: { patch: { status: "archived" } }, fromRow: { threadId: "_id" } },
            { id: "delete", label: "Delete", fn: deleteThread, fromRow: { threadId: "_id" }, destructive: true, description: "Deletes the thread with its messages." },
          ],
        },
      ],
    },
  ],
});

export const configValidator = v.optional(v.object({ workersAi: v.optional(v.boolean()), search: v.optional(v.boolean()) }));
export const bindings = (config: AgentInstallConfig | undefined): ComponentBinding[] => (config?.workersAi === false ? [] : [{ type: "ai", name: "EMBER_AI" }]);
// The FTS5 index only where search is on (AgentInstallConfig.search).
export const omitIndexes = (config: AgentInstallConfig | undefined) => (config?.search === true ? [] : ["messages.search_text"]);

export const agent = defineComponent({
  name: "agent",
  schema,
  functions: { ...functions, dashboard: dashboardFunctions },
  dashboard: dashboard(functions.lib.deleteThread),
  config: configValidator,
  bindings,
  omitIndexes,
});
