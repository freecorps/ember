// The app-side helper: `new Agent(components.agent, { model, instructions, tools, action })`. Mutations save prompts
// and schedule responses (sync, same transaction); `agent.action()` is the app's internalAction that runs the
// model (D6: I/O only in actions), streams deltas, executes tools and records usage.

import { functionHandleFrom, internalActionGeneric, isE2eeEnvelope, v, type ActionCtx, type ArgsType, type ArgsValidator, type FileId, type FunctionReference, type PaginationOpts, type RegisteredAction } from "@freecorps/ember-server";
import { isValidator, toJsonSchema, withDefaults, type GenericValidator, type Visibility } from "@freecorps/ember-values";
import { aiSdk, isLanguageModel, type LanguageModelLike } from "./ai-sdk.ts";
import { SEAL_FILES, SEAL_TOO_LARGE, type AgentMessage, type AgentThread, type ContextMessage, type MessagePart, type MessageRole, type StreamDelta, type Unsealable, type Usage } from "./component.ts";
import { withRetry, type AgentModel, type ModelMessage, type ModelPart, type ModelToolSpec, type RetryOptions } from "./model.ts";
import { generateObject, type GenerateObjectOptions, type GenerateObjectResult, type ObjectSchema, type SchemaType } from "./object.ts";

// ------------------------------------------------------------------------------------------------ component api

type Ref<T extends "query" | "mutation", A, R> = FunctionReference<T, "public", A, R>;
type Page<T> = { page: T[]; isDone: boolean; continueCursor: string };
type PromptArg = { role?: "user" | "assistant" | "tool" | "system"; parts: MessagePart[]; metadata?: unknown };
type GenerateArg = { action: string; onUsage?: string; agentName?: string };
type Started = { runId: string; threadId: string; userId?: string; /** The thread's (with `zeroAccess`). */ owner?: string; agentName?: string; context: ContextMessage[] };
/** What `turnToSeal` returns: a batch of a thread's finished messages in clear (`unsealable`: cannot be sealed, no content). */
type SealBatch = { threadId: string; userId?: string; table: string; messages: Array<{ _id: string; order: number; role: MessageRole; parts: MessagePart[]; text: string; error?: string; hash: string; unsealable?: Unsealable }>; more: boolean; from?: number; resumeOrder?: number };

/** What `components.<name>` of the agent component looks like (structural: any install name works). */
export interface AgentComponentApi {
  lib: {
    createThread: Ref<"mutation", { userId?: string; title?: string; summary?: string; metadata?: unknown }, string>;
    getThread: Ref<"query", { threadId: string }, AgentThread | null>;
    listThreads: Ref<"query", { userId?: string; paginationOpts: PaginationOpts }, Page<AgentThread>>;
    updateThread: Ref<"mutation", { threadId: string; patch: { title?: string; summary?: string; status?: "active" | "archived"; metadata?: unknown } }, AgentThread>;
    deleteThread: Ref<"mutation", { threadId: string }, boolean>;
    send: Ref<"mutation", { threadId: string; userId?: string; prompt?: PromptArg; generate?: GenerateArg; zeroAccess?: boolean }, { messageId?: string; responseId?: string; order: number }>;
    getMessage: Ref<"query", { messageId: string }, AgentMessage | null>;
    listMessages: Ref<"query", ListMessagesArgs, ListMessagesResult>;
    searchMessages: Ref<"query", { text: string; threadId?: string; userId?: string; limit?: number }, AgentMessage[]>;
    abort: Ref<"mutation", { threadId?: string; messageId?: string; reason?: string; seal?: boolean; action?: string }, number>;
    retry: Ref<"mutation", { messageId: string }, boolean>;
    start: Ref<"mutation", { messageId: string; recentMessages: number; search?: { limit: number } }, Started | { failed: true } | null>;
    appendDelta: Ref<"mutation", { messageId: string; runId: string; seq: number; text: string }, boolean>;
    finishStep: Ref<"mutation", { messageId: string; runId: string; parts: MessagePart[]; usage?: Usage; finishReason?: string; model?: string; provider?: string; zeroAccess?: boolean }, { ok: boolean; toolMessageId?: string; failed?: true }>;
    toolResults: Ref<"mutation", { messageId: string; runId: string; parts: MessagePart[]; next: boolean; model?: string; zeroAccess?: boolean }, { ok: boolean; nextMessageId?: string; failed?: true }>;
    fail: Ref<"mutation", { messageId: string; runId: string; error: string; usage?: Usage; model?: string; provider?: string; zeroAccess?: boolean }, boolean>;
    turnToSeal: Ref<"query", { messageId: string; skip?: string[]; beforeOrder?: number; resume?: boolean }, SealBatch | null>;
    setSealResume: Ref<"mutation", { threadId: string; order?: number }, boolean>;
    sealTurn: Ref<"mutation", { items: Array<{ id: string; hash: string; sealed?: unknown; unsealable?: Unsealable }> }, { sealed: number; dropped: string[]; deferred?: string[] }>;
    expireRuns: Ref<"mutation", { messageId: string; maxRunMs: number; zeroAccess?: boolean }, number>;
  };
}

export type StreamArgs = { kind: "list" | "page" };
export type ListMessagesArgs = { threadId: string; paginationOpts?: PaginationOpts; streamArgs?: StreamArgs; excludeToolMessages?: boolean };
export type ListMessagesResult = Page<AgentMessage> & { streams?: StreamDelta[] };

/** What the app's `onUsage` mutation receives, once per model step (in the transaction that records it). */
export type UsageEvent = { threadId: string; messageId: string; userId?: string; agentName?: string; model?: string; provider?: string; usage: Usage };

// ------------------------------------------------------------------------------------------------ ctx shapes

/** Query/mutation ctx: the component's functions run synchronously, in the caller's transaction. */
type SyncCtx = { db: unknown; runQuery(fn: unknown, args?: unknown): unknown; runMutation?(fn: unknown, args?: unknown): unknown };
/** Action ctx: each call is its own transaction. */
type AsyncCtx = { runAction(fn: unknown, args?: unknown): Promise<unknown>; runQuery(fn: unknown, args?: unknown): Promise<unknown>; runMutation(fn: unknown, args?: unknown): Promise<unknown> };
type AnyCtx = SyncCtx | AsyncCtx;

function mutate<R>(ctx: AnyCtx, what: string, fn: unknown, args: unknown): R | Promise<R> {
  if (!ctx.runMutation) throw new Error(`agent.${what} needs a mutation or action ctx`);
  return ctx.runMutation(fn, args) as R | Promise<R>;
}

// ------------------------------------------------------------------------------------------------ tools

/** What a tool handler gets: the generation action's ctx plus where the call came from. */
export type ToolCtx = ActionCtx & { threadId: string; messageId: string; toolCallId: string; userId?: string; agentName: string };

export interface AgentTool<Args = unknown, Ret = unknown> {
  description?: string;
  args: ArgsValidator;
  handler: (ctx: ToolCtx, args: Args) => Ret | Promise<Ret>;
}

/**
 * A tool the model can call: `args` are Ember validators (sent to the model as JSON Schema, checked before the
 * handler runs; `.describe()` texts become descriptions). The handler runs in the generation action: it may
 * `ctx.runQuery` / `runMutation` / `runAction`. A throw becomes an error result the model sees.
 */
export function tool<A extends ArgsValidator, R>(def: { description?: string; args: A; handler: (ctx: ToolCtx, args: ArgsType<A>) => R | Promise<R> }): AgentTool<ArgsType<A>, R> {
  return def;
}

// ------------------------------------------------------------------------------------------------ options

type ActionRef = FunctionReference<"action", Visibility, { messageId: string }, unknown> | string;
type UsageRef = FunctionReference<"mutation", Visibility, UsageEvent, unknown> | string;

export interface AgentOptions {
  /** Saved on messages (`agentName`) and given to tools. */
  name: string;
  /** An AgentModel (`workersAi(...)`, `mockModel(...)`, `defineModel(...)`) or an AI SDK LanguageModel. */
  model: AgentModel | LanguageModelLike;
  /** System prompt. */
  instructions?: string;
  tools?: Record<string, AgentTool<never, unknown>>;
  /** Model calls per response (each tool round is one more). Default 1 without tools, 5 with. */
  maxSteps?: number;
  /** The app's export of `agent.action()` (e.g. `internal.assistant.generate`): what `sendMessage` schedules. */
  action: ActionRef;
  /**
   * Zero-access history (docs/design/e2ee.md §9.2 `agent`; `zeroAccessHistory()` of `@freecorps/ember-agent/e2ee`):
   * when a turn finishes (success, failure or abort), each of its messages is sealed to the thread's scope PUBLIC key
   * and its text, parts and error are removed from the row (each run seals every finished message of the thread still
   * in clear). Honest limits: the model provider and the Worker see the prompt and the answer in transit; while the
   * turn runs, prompt, deltas and answer sit in clear in the shard, and a run that died before sealing leaves its turn
   * in clear until the next run of the thread; thread title/summary/metadata stay in clear; the shard's
   * point-in-time recovery (30 days) and FTS segments not yet merged may still hold them; later turns get no context
   * from sealed messages (the client opens them and resends what the model should see). Label such threads
   * "zero-access", never "e2ee" (`AgentMessage.zeroAccess`).
   */
  zeroAccessHistory?: ZeroAccessHistory;
  /** A mutation called with a `UsageEvent` for every step, in the transaction that records it (billing, limits). */
  onUsage?: UsageRef;
  contextOptions?: {
    /** Messages of the thread before the prompt sent to the model. Default 20. */
    recentMessages?: number;
    /** Also send up to `limit` older messages matching the prompt (full-text search over the thread). */
    searchOtherMessages?: { limit: number };
  };
  /**
   * Delta batching: a write every `throttleMs` (default 200) or `maxChars` (default 4000) characters, at most one in
   * flight (text that arrives meanwhile joins the next one). `false`: no deltas, one write per step.
   */
  streaming?: false | { throttleMs?: number; maxChars?: number };
  callSettings?: { temperature?: number; maxOutputTokens?: number };
  /**
   * Retries of a model call that fails before its first delta with 429 / 5xx (or an error marked `isRetryable`),
   * waiting `Retry-After` when the error has one. Once text, reasoning or a tool call streamed, an error fails the
   * step as before (no repeated text). Default `{ maxAttempts: 3, initialBackoffMs: 500, maxBackoffMs: 20_000 }`;
   * `false`: no retries.
   */
  retry?: RetryOptions | false;
}

export type SendMessageArgs = {
  threadId: string;
  /** The prompt as text (or `parts`, e.g. with files). Neither: answer the thread as it is (after `saveMessage`). */
  text?: string;
  parts?: MessagePart[];
  /** Overrides the thread's owner on the saved messages. */
  userId?: string;
  metadata?: unknown;
};

/**
 * Default `streaming.maxChars`: a delta row per this many characters at most (the `throttleMs` timer usually comes
 * first). Each write is a mutation, an index write and an invalidation of the stream subscriptions: few and larger.
 */
export const DEFAULT_MAX_CHARS = 4000;

/** `sealTurn`: at most this many batches of `turnToSeal` per call (a long thread in clear is sealed over runs). */
const SEAL_ROUNDS = 20;
/**
 * `sealTurn`: at most this many messages the seal hook could not seal are carried in `turnToSeal`'s `skip` (N2, at
 * most 50 there). Since #203 the call does not stop there: it moves a cursor (`beforeOrder`, a range of
 * `by_thread_seal`) below the turns it already went through, so `skip` only holds the failures of the turn the cursor
 * is in, and the rows above the cursor are never read again. When the call ends with sealable turns left behind
 * failing messages, the cursor is stored on the thread (`threads.sealResume`) and the next call starts there: older
 * messages behind any number of failing newer ones are reached. One turn holding more than this many failing
 * messages is passed whole (its later messages wait for a pass that starts above it).
 */
const SEAL_SKIP = 50;
/** Default `ZeroAccessHistory.maxRunMs`: a run streaming for longer is taken as dead (`expireRuns`). */
export const DEFAULT_MAX_RUN_MS = 60 * 60_000;

/**
 * Errors thrown by the app's own `zeroAccessHistory` hooks (`key`, `seal`) during `sealTurn`: after a successful
 * generation they are the action's error (the app sees its key service fail; the next run seals what this one left).
 * Any other sealing error (the component's query or mutation: a read limit, a lost RPC) is only logged there, so a
 * failure that would repeat on every run never fails an otherwise successful generation.
 */
const hookErrors = new WeakSet<object>();
const fromHook = async <T>(p: () => Promise<T> | T): Promise<T> => {
  try {
    return await p();
  } catch (e) {
    // A primitive (a hook that throws a string) cannot go in the WeakSet: it is wrapped, keeping it as `cause`.
    const err = typeof e === "object" && e !== null ? e : Object.assign(new Error(errorText(e)), { cause: e });
    hookErrors.add(err);
    throw err;
  }
};
/**
 * What a `seal` hook must return: a structurally valid `hpke-*` envelope for the thread's key (scope, epoch, mode)
 * that binds exactly the message's file ids (`files`: the same set, N3 of the fifth round; an envelope without them
 * would leave the files' refcounts to parts the envelope does not vouch for). Checked in the action, so a broken
 * hook is the hook's error (the action's), not a component error after it.
 */
function checkSealed(e: unknown, key: ZeroAccessKey, files: readonly string[]): void {
  const want = new Set(files);
  const got: readonly string[] | undefined = isE2eeEnvelope(e) ? (e.files ?? []) : undefined;
  const sameFiles = got !== undefined && got.length === want.size && new Set(got).size === got.length && got.every((f) => want.has(f));
  if (!isE2eeEnvelope(e) || (e.wkm !== "hpke-x25519" && e.wkm !== "hpke-x25519-mlkem768") || e.wkm !== key.wkm || e.scope !== key.scope || e.epoch !== key.epoch || !sameFiles) {
    throw new Error(`agent: zeroAccessHistory.seal must return an hpke-* E2eeEnvelope sealed to the thread's key (${key.wkm}, ${key.scope}, epoch ${key.epoch}) binding the message's file ids`);
  }
}
/** The prefix of every sealing failure this module logs (`zeroAccessHistory`): grep for it, or pass `onSealError`. */
const SEAL_LOG = "agent: zero-access seal failed";
/** `IndexNotReady`: `by_thread_seal` still backfilling (the deploy that added it); this call seals nothing. */
const indexNotReady = (e: unknown) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === "IndexNotReady";

/** An error's text; never throws (a cyclic value, a throwing getter or `toString`: called in `finally` and `catch`). */
const errorText = (e: unknown): string => {
  try {
    if (e instanceof Error) return String(e.message);
    if (typeof e === "string") return e;
    return JSON.stringify(e) ?? String(e);
  } catch {
    try {
      return String(e);
    } catch {
      return "unprintable error";
    }
  }
};

type PreparedTool = { name: string; spec: ModelToolSpec; validator: GenericValidator; def: AgentTool<unknown, unknown> };

/** The error of a message that was not generated, since the thread's `zeroAccessHistory` key could not be had (`retry` runs it again). */
export const NO_SEAL_KEY = "agent: no key to seal this turn with, so it was not generated";

/** What `key` answered is no key, and does not say that the thread stays in clear. */
class NoSealKey extends Error {}
/** The key to seal the thread to, "clear" when the app says that it has none to have, null for "no key". Throws the app's own error, or `NoSealKey`. */
const sealKeyOf = (za: ZeroAccessHistory, ctx: ActionCtx, t: { threadId: string; userId?: string }): Promise<ZeroAccessKey | "clear" | null> =>
  fromHook(async () => {
    const answer: unknown = await za.key(ctx, { threadId: t.threadId, ...(t.userId !== undefined ? { userId: t.userId } : {}) });
    const wrong = (what: string) => new NoSealKey(`agent: zeroAccessHistory.key ${what} (thread ${t.threadId}). Return a key, \`{ sealed: false }\` (in clear) or \`null\` (no key)`);
    if (answer === undefined) throw wrong("returned nothing (a forgotten `return`?)");
    if (answer === null) {
      if (za.requireSealed) throw new NoSealKey(`agent: thread ${t.threadId} has no zero-access key, and requireSealed is set: give it one, or return \`{ sealed: false }\` for a thread in clear`);
      return null;
    }
    if (typeof answer !== "object") throw wrong("answered no object");
    if ("sealed" in answer) {
      // A key's row with a column of that name says nothing about the thread: never "in clear".
      if (["scope", "epoch", "wkm", "publicKey"].some((f) => f in answer)) throw wrong("answered `sealed` beside the fields of a key");
      if (answer.sealed === false) return "clear";
      throw wrong("answered `sealed` with something else than `false`");
    }
    const k = answer as { [K in keyof ZeroAccessKey]?: unknown };
    const isKey = typeof k.scope === "string" && k.scope && Number.isSafeInteger(k.epoch) && (k.epoch as number) >= 0 && (k.wkm === "hpke-x25519" || k.wkm === "hpke-x25519-mlkem768") && k.publicKey instanceof Uint8Array && k.publicKey.length;
    if (!isKey) throw wrong("answered an object that is no key (`{ scope, epoch, wkm, publicKey }`)");
    return answer as ZeroAccessKey;
  });

/** What `AgentOptions.zeroAccessHistory` takes (`zeroAccessHistory()` of `@freecorps/ember-agent/e2ee` builds it). */
export interface ZeroAccessHistory {
  /**
   * The thread's scope public key, or `{ sealed: false }`: this thread stays in clear. `null` ("no key") stays in clear
   * too, unless `requireSealed`. Nothing (a forgotten `return`), or any other answer, is an error: the answer is not
   * generated, the message fails (`NO_SEAL_KEY`) and the action with it. So it is asked before the model is called, and
   * again when the turn is sealed (`null` there, after a key before the model, is an error too). A throw stops only the
   * seal, and the turn is in clear until a later run seals it, unless `requireSealed`: then it is as a wrong answer.
   */
  key(ctx: ActionCtx, thread: { threadId: string; userId?: string }): Promise<ZeroAccessKeyAnswer> | ZeroAccessKeyAnswer;
  /**
   * `null` from `key`, and a throw of it, are errors as a wrong answer is: no reply is generated for a thread that the
   * app forgot, or whose key row is missing. Set it: a query of the app with a forgotten `return` answers `null` to
   * `key`, and without this only one warning in the log tells you (once per isolate and agent).
   */
  requireSealed?: boolean;
  /** Throws for a key that `seal` can never seal to: such a key is a wrong answer. `zeroAccessHistory()` gives it. */
  check?(key: ZeroAccessKey): Promise<void> | void;
  /** Seals one message's fields to `key` for `doc` (`sealToPublicKey`), binding `files` in the AAD. */
  seal(o: { doc: { shard: string; table: string; docId: string }; key: ZeroAccessKey; fields: Record<string, unknown>; files: string[] }): Promise<unknown>;
  /**
   * Called once per sealing failure of `sealTurn` (besides the `agent: zero-access seal failed` log line), so a failure
   * that repeats is seen: `"hook"` (`key` or `seal` threw, `key` gave no answer that it may give, or `seal` returned no valid `hpke-*` envelope: those messages
   * stay in clear, the rest of the batch is sealed, the action then fails), `"component"` (the component's query or
   * mutation threw: logged only after a successful generation), `"too-large"` (messages whose sealed form could not
   * fit) and `"files"` (messages whose file ids an envelope cannot bind: more than 256 distinct, or one it refuses):
   * the content of those two was dropped (`unsealable`). A throw of this callback is logged and ignored.
   */
  onSealError?(e: ZeroAccessSealError): void;
  /**
   * A run still streaming this long after it started is taken as dead (its action was evicted or crashed) and its
   * steps aborted before the thread is sealed (`expireRuns`), so its turn does not stay in clear. Default
   * `DEFAULT_MAX_RUN_MS` (1 hour): keep it above the longest run you expect (all its steps and tool calls).
   */
  maxRunMs?: number;
}
export type ZeroAccessSealError = { reason: "hook" | "component" | Unsealable; error: unknown; threadId?: string; messageIds: string[] };
/** What `ZeroAccessHistory.key` may answer: a key, "this thread is in clear", or "no key". */
export type ZeroAccessKeyAnswer = ZeroAccessKey | { sealed: false } | null;
export type ZeroAccessKey = { scope: string; epoch: number; wkm: "hpke-x25519" | "hpke-x25519-mlkem768"; publicKey: Uint8Array };

/** The agents (by name) that were warned in this isolate of a `null` from `key` without `requireSealed`. */
const warned = new Set<string>();

export class Agent {
  readonly model: AgentModel;
  /** `model` with the retries of `options.retry` (what a step calls). */
  private readonly streamModel: AgentModel;
  private readonly tools: Map<string, PreparedTool>;

  constructor(
    readonly component: AgentComponentApi,
    readonly options: AgentOptions,
  ) {
    const model = isLanguageModel(options.model) ? aiSdk(options.model) : options.model;
    this.model = model;
    this.streamModel = options.retry === false ? model : withRetry(model, options.retry ?? {});
    this.tools = new Map(
      Object.entries(options.tools ?? {}).map(([name, t]) => {
        const validator: GenericValidator = isValidator(t.args) ? t.args : (v.object(t.args as Record<string, GenericValidator>) as GenericValidator);
        const spec: ModelToolSpec = { name, parameters: toJsonSchema(validator.shape) as Record<string, unknown> };
        if (t.description !== undefined) spec.description = t.description;
        return [name, { name, spec, validator, def: t as AgentTool<unknown, unknown> }];
      }),
    );
  }

  private get maxSteps() {
    return this.options.maxSteps ?? (this.tools.size ? 5 : 1);
  }

  // -------------------------------------------------------------------------------------------- threads

  createThread(ctx: SyncCtx, args?: { userId?: string; title?: string; summary?: string; metadata?: unknown }): string;
  createThread(ctx: AsyncCtx, args?: { userId?: string; title?: string; summary?: string; metadata?: unknown }): Promise<string>;
  createThread(ctx: AnyCtx, args: { userId?: string; title?: string; summary?: string; metadata?: unknown } = {}) {
    return mutate<string>(ctx, "createThread", this.component.lib.createThread, args);
  }

  getThread(ctx: SyncCtx, threadId: string): AgentThread | null;
  getThread(ctx: AsyncCtx, threadId: string): Promise<AgentThread | null>;
  getThread(ctx: AnyCtx, threadId: string) {
    return ctx.runQuery(this.component.lib.getThread, { threadId });
  }

  /** A user's threads, most recently updated first. */
  listThreads(ctx: SyncCtx, args: { userId?: string; paginationOpts: PaginationOpts }): Page<AgentThread>;
  listThreads(ctx: AsyncCtx, args: { userId?: string; paginationOpts: PaginationOpts }): Promise<Page<AgentThread>>;
  listThreads(ctx: AnyCtx, args: { userId?: string; paginationOpts: PaginationOpts }) {
    return ctx.runQuery(this.component.lib.listThreads, args);
  }

  updateThread(ctx: SyncCtx, threadId: string, patch: { title?: string; summary?: string; status?: "active" | "archived"; metadata?: unknown }): AgentThread;
  updateThread(ctx: AsyncCtx, threadId: string, patch: { title?: string; summary?: string; status?: "active" | "archived"; metadata?: unknown }): Promise<AgentThread>;
  updateThread(ctx: AnyCtx, threadId: string, patch: { title?: string; summary?: string; status?: "active" | "archived"; metadata?: unknown }) {
    return mutate<AgentThread>(ctx, "updateThread", this.component.lib.updateThread, { threadId, patch });
  }

  /** Deletes the thread, its messages and deltas (large threads finish in background batches). */
  deleteThread(ctx: SyncCtx, threadId: string): boolean;
  deleteThread(ctx: AsyncCtx, threadId: string): Promise<boolean>;
  deleteThread(ctx: AnyCtx, threadId: string) {
    return mutate<boolean>(ctx, "deleteThread", this.component.lib.deleteThread, { threadId });
  }

  // -------------------------------------------------------------------------------------------- messages

  private generateArg(ctx: object): GenerateArg {
    const g: GenerateArg = { action: functionHandleFrom(ctx, this.options.action), agentName: this.options.name };
    if (this.options.onUsage !== undefined) g.onUsage = functionHandleFrom(ctx, this.options.onUsage);
    return g;
  }

  private sendArgs(ctx: object, a: SendMessageArgs, generate: boolean) {
    const out: { threadId: string; userId?: string; prompt?: PromptArg; generate?: GenerateArg; zeroAccess?: boolean } = { threadId: a.threadId };
    if (a.userId !== undefined) out.userId = a.userId;
    const parts = a.parts ?? (a.text !== undefined ? [{ type: "text" as const, text: a.text }] : undefined);
    if (parts) out.prompt = { parts, ...(a.metadata !== undefined ? { metadata: a.metadata } : {}) };
    if (generate) out.generate = this.generateArg(ctx);
    // `zeroAccessHistory`: a prompt whose sealed form would not fit is refused (`DocumentTooLarge`, `SEAL_TOO_LARGE`).
    if (this.options.zeroAccessHistory) out.zeroAccess = true;
    return out;
  }

  /**
   * Saves the user's message and schedules the response: an assistant message (`pending`, then `streaming`) and
   * the generation job, atomically with the caller's mutation (a mutation that fails afterwards leaves neither).
   */
  sendMessage(ctx: SyncCtx, args: SendMessageArgs): { messageId?: string; responseId: string; order: number };
  sendMessage(ctx: AsyncCtx, args: SendMessageArgs): Promise<{ messageId?: string; responseId: string; order: number }>;
  sendMessage(ctx: AnyCtx, args: SendMessageArgs) {
    return mutate(ctx, "sendMessage", this.component.lib.send, this.sendArgs(ctx, args, true));
  }

  /** Saves a message without generating a response (`role` default "user"). */
  saveMessage(ctx: SyncCtx, args: SendMessageArgs & { role?: "user" | "assistant" | "system" }): { messageId: string; order: number };
  saveMessage(ctx: AsyncCtx, args: SendMessageArgs & { role?: "user" | "assistant" | "system" }): Promise<{ messageId: string; order: number }>;
  saveMessage(ctx: AnyCtx, args: SendMessageArgs & { role?: "user" | "assistant" | "system" }) {
    const a = this.sendArgs(ctx, args, false);
    if (!a.prompt) throw new Error("agent.saveMessage needs text or parts");
    if (args.role) a.prompt.role = args.role;
    return mutate(ctx, "saveMessage", this.component.lib.send, a);
  }

  /**
   * Messages of a thread, newest first. `streamArgs: { kind: "list" }` returns only the live deltas (what
   * `useThreadMessages` subscribes to next to the pages); `{ kind: "page" }` adds the deltas of the page's
   * streaming messages (one query for both).
   */
  listMessages(ctx: SyncCtx, args: ListMessagesArgs): ListMessagesResult;
  listMessages(ctx: AsyncCtx, args: ListMessagesArgs): Promise<ListMessagesResult>;
  listMessages(ctx: AnyCtx, args: ListMessagesArgs) {
    const a: ListMessagesArgs = { threadId: args.threadId };
    if (args.paginationOpts) a.paginationOpts = args.paginationOpts;
    if (args.streamArgs) a.streamArgs = args.streamArgs;
    if (args.excludeToolMessages) a.excludeToolMessages = true;
    return ctx.runQuery(this.component.lib.listMessages, a);
  }

  getMessage(ctx: SyncCtx, messageId: string): AgentMessage | null;
  getMessage(ctx: AsyncCtx, messageId: string): Promise<AgentMessage | null>;
  getMessage(ctx: AnyCtx, messageId: string) {
    return ctx.runQuery(this.component.lib.getMessage, { messageId });
  }

  /** Full-text search over a thread's (or a user's) messages. */
  searchMessages(ctx: SyncCtx, args: { text: string; threadId?: string; userId?: string; limit?: number }): AgentMessage[];
  searchMessages(ctx: AsyncCtx, args: { text: string; threadId?: string; userId?: string; limit?: number }): Promise<AgentMessage[]>;
  searchMessages(ctx: AnyCtx, args: { text: string; threadId?: string; userId?: string; limit?: number }) {
    return ctx.runQuery(this.component.lib.searchMessages, args);
  }

  /**
   * Stops a response: a pending one never runs; a streaming one keeps its text so far. Returns how many. With
   * `zeroAccessHistory`, this Agent's action is scheduled once to seal the thread (whoever's rows were stopped).
   */
  abort(ctx: SyncCtx, target: { threadId: string } | { messageId: string }, reason?: string): number;
  abort(ctx: AsyncCtx, target: { threadId: string } | { messageId: string }, reason?: string): Promise<number>;
  abort(ctx: AnyCtx, target: { threadId: string } | { messageId: string }, reason?: string) {
    const seal = this.options.zeroAccessHistory ? { seal: true, action: functionHandleFrom(ctx, this.options.action) } : {};
    return mutate<number>(ctx, "abort", this.component.lib.abort, { ...target, ...(reason !== undefined ? { reason } : {}), ...seal });
  }

  /** Runs a failed or aborted step again. */
  retry(ctx: SyncCtx, messageId: string): boolean;
  retry(ctx: AsyncCtx, messageId: string): Promise<boolean>;
  retry(ctx: AnyCtx, messageId: string) {
    return mutate<boolean>(ctx, "retry", this.component.lib.retry, { messageId });
  }

  // -------------------------------------------------------------------------------------------- generation

  /** The generation action: export it (`export const generate = assistant.action()`) and pass it as `action`. */
  action(): RegisteredAction<"internal", { messageId: string }, null> {
    return internalActionGeneric({
      args: { messageId: v.string() },
      handler: async (ctx: ActionCtx, { messageId }: { messageId: string }) => {
        await this.run(ctx, messageId);
        return null;
      },
    }) as RegisteredAction<"internal", { messageId: string }, null>;
  }

  /** Generates the response for a pending assistant message (what `action()` runs); with `zeroAccessHistory`, then seals the turn. */
  async run(ctx: ActionCtx, messageId: string): Promise<void> {
    let failed = false;
    const run: { key?: "had" | "wrong" } = {};
    try {
      // "failed": the step failed and `generate` recorded it (`lib.fail`, a refusal) without throwing: the seal that
      // follows is best effort as after a throw (CodeRabbit r4733881527).
      failed = (await this.generate(ctx, messageId, run)) === "failed";
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      // After a failed generation the seal is best effort: its own error (the key lookup, the mutation) is logged and
      // never replaces the generation's. After a successful one only the app's hooks' errors (`hookErrors`) fail the
      // action; the component's are logged. Either way the next run of the thread seals what this one left.
      // After `NO_SEAL_KEY` (reported by `generate`) nothing is sealed: a sealed turn could not be run again.
      if (this.options.zeroAccessHistory && run.key !== "wrong") {
        await this.seal(ctx, messageId, run.key === "had").catch((e: unknown) => {
          if (!failed && typeof e === "object" && e !== null && hookErrors.has(e)) throw e;
          console.error(`${SEAL_LOG} after a ${failed ? "failed" : "successful"} generation: ${errorText(e)}`);
        });
      }
    }
  }

  /**
   * `zeroAccessHistory`: seals every finished message of `messageId`'s thread not sealed yet (this turn's prompt and
   * steps, and what an earlier run left in clear: an action that died, a key lookup that threw, an abort) to the
   * thread's public key: text, parts and `error`. A message being streamed, or changed meanwhile, is left for the
   * next call. Returns how many were sealed. Call it from your own action (a cron) to seal a thread with no next turn.
   */
  sealTurn(ctx: ActionCtx, messageId: string): Promise<number> {
    return this.seal(ctx, messageId, false);
  }

  private reportSeal(reason: ZeroAccessSealError["reason"], error: unknown, messageIds: string[], threadId: string | undefined): void {
    try {
      this.options.zeroAccessHistory?.onSealError?.({ reason, error, messageIds, ...(threadId !== undefined ? { threadId } : {}) });
    } catch (e) {
      console.error(`agent: zeroAccessHistory.onSealError threw: ${errorText(e)}`);
    }
  }

  /** `null` from `key` without `requireSealed` leaves the thread in clear: said once, for it may be a forgotten `return`. */
  private warnInClear(threadId: string): void {
    const name = this.options.name;
    if (warned.has(name)) return;
    warned.add(name);
    console.warn(`agent: zeroAccessHistory.key of ${name} answered null (thread ${threadId}): threads without a key stay in clear. Set requireSealed to make that an error, or answer { sealed: false } for a thread that is in clear on purpose`);
  }

  /** `sealTurn`. `hadKey`: `key` gave one before this run called the model. */
  private async seal(ctx: ActionCtx, messageId: string, hadKey: boolean): Promise<number> {
    const za = this.options.zeroAccessHistory;
    if (!za) return 0;
    let n = 0;
    let threadId: string | undefined;
    const report = (reason: ZeroAccessSealError["reason"], error: unknown, messageIds: string[]) => this.reportSeal(reason, error, messageIds, threadId);
    // Messages the seal hook could not seal in this call: reported once, passed by the cursor below (N2), and the
    // first one's error thrown at the end, once the rest of the thread is written.
    let hookFailure: { error: unknown } | null = null;
    /**
     * Reports a failure that stops this call, then throws it (`run` decides whether it is the action's). After a
     * message the seal hook could not seal (`hookFailure`, below), a component failure is logged and the hook's error
     * thrown instead: it stays the action's error.
     */
    const stop = (reason: "hook" | "component", error: unknown, messageIds: string[]): never => {
      report(reason, error, messageIds);
      if (reason === "component" && hookFailure) {
        console.error(`${SEAL_LOG}: ${errorText(error)}`);
        throw hookFailure.error;
      }
      throw error;
    };
    // A run of this thread that died mid-stream (its action evicted or crashed) is aborted first: its turn is then
    // finished, so it is sealed below instead of staying `streaming` (and in clear) until someone aborts it.
    // Its own failure is reported and logged, and the sealing goes on (the turns that did finish still get sealed).
    try {
      await ctx.runMutation(this.component.lib.expireRuns, { messageId, maxRunMs: za.maxRunMs ?? DEFAULT_MAX_RUN_MS, zeroAccess: true });
    } catch (e) {
      console.error(`${SEAL_LOG}: expireRuns: ${errorText(e)}`);
      report("component", e, []);
    }
    const end = (): number => {
      if (hookFailure) throw hookFailure.error;
      return n;
    };
    // The scan's cursor (#203, #207): `turnToSeal` reads only turns below `cursor`. Every call starts from the top so
    // newly completed turns are sealed immediately (never left in clear behind a historical `threads.sealResume`
    // cursor); if a saved historical cursor exists and a top batch hits failures above it, the scan jumps to the saved
    // cursor so failing newer messages do not starve older turns. Reaching the oldest turn clears `sealResume`.
    let cursor: number | undefined;
    let savedResume: number | undefined;
    let first = true;
    let fromResume = false;
    let skipped: Array<{ id: string; order: number }> = [];
    /** Stores (`order`) or clears where the next call resumes; best effort (a failure is logged, the seal stands). */
    const saveResume = async (order: number | undefined) => {
      if (threadId === undefined) return;
      try {
        await ctx.runMutation(this.component.lib.setSealResume, { threadId, ...(order !== undefined ? { order } : {}) });
      } catch (e) {
        console.error(`${SEAL_LOG}: setSealResume: ${errorText(e)}`);
        report("component", e, []);
      }
    };
    for (let round = 0; round < SEAL_ROUNDS; round++) {
      // The deploy that added `by_thread_seal` backfills it on shards with messages: until it is ready, nothing is
      // sealed (the turns of that window stay in clear) and a later run, once it is, seals them.
      let t: SealBatch | null;
      const skip = skipped.map((x) => x.id);
      try {
        t = await ctx.runQuery(this.component.lib.turnToSeal, {
          messageId,
          ...(skip.length ? { skip } : {}),
          ...(cursor !== undefined ? { beforeOrder: cursor } : {}),
        });
      } catch (e) {
        if (indexNotReady(e)) return end();
        return stop("component", e, []);
      }
      if (first) {
        first = false;
        savedResume = t?.resumeOrder;
      }
      if (t) threadId = t.threadId;
      if (!t || !t.messages.length) {
        // Nothing left below `cursor` (or anywhere in the thread on round 0): clear any stored resume point.
        if (t && savedResume !== undefined) await saveResume(undefined);
        return end();
      }
      const turn = t;
      const ids = turn.messages.map((m) => m._id);
      const key = await sealKeyOf(za, ctx, turn).catch((e: unknown) => stop("hook", e, ids));
      if (key === null) {
        // (`hookErrors`: the action's error, as the hook's others.)
        if (hadKey) await fromHook(() => Promise.reject(new NoSealKey(`agent: zeroAccessHistory.key gave a key when the run began and null when it ended (thread ${turn.threadId}): the turn stays in clear until a later run has the key`))).catch((e: unknown) => stop("hook", e, ids));
        this.warnInClear(turn.threadId);
      }
      if (key === null || key === "clear") return end();
      // Each message on its own (B3): one the hook cannot seal leaves only itself in clear, the others are written.
      // A message `turnToSeal` found too large to seal is sent as `unsealable` (no content: the mutation drops it).
      const settled = await Promise.allSettled(
        turn.messages.map(async (m) => {
          if (m.unsealable) return { id: m._id, hash: m.hash, unsealable: m.unsealable };
          const files = m.parts.flatMap((p) => (p.type === "file" ? [String(p.file)] : []));
          const fields: Record<string, unknown> = { role: m.role, parts: m.parts, text: m.text };
          if (m.error !== undefined) fields.error = m.error;
          const sealed = await fromHook(async () => {
            // A copy: a hook that changes the array it gets cannot change the set its envelope is checked against
            // (CodeRabbit r4734133300).
            const e = await za.seal({ doc: { shard: ctx.shard, table: turn.table, docId: m._id }, key, fields, files: [...files] });
            checkSealed(e, key, files);
            return e;
          });
          return { id: m._id, hash: m.hash, sealed };
        }),
      );
      const items: Array<{ id: string; hash: string; sealed?: unknown; unsealable?: Unsealable }> = [];
      const failed: Array<{ id: string; error: unknown }> = [];
      settled.forEach((r, i) => (r.status === "fulfilled" ? items.push(r.value) : failed.push({ id: ids[i]!, error: r.reason })));
      // The hook's own failure: reported and recorded before the mutation (a mutation that throws then still ends
      // with the hook's error, CodeRabbit r4734133303), skipped by the next batches, thrown once the rest is written
      // (the action's error after a successful generation).
      if (failed.length) {
        report("hook", failed[0]!.error, failed.map((f) => f.id));
        hookFailure ??= { error: failed[0]!.error };
      }
      let done: { sealed: number; dropped: string[]; deferred?: string[] } = { sealed: 0, dropped: [] };
      if (items.length) {
        try {
          done = await ctx.runMutation(this.component.lib.sealTurn, { items });
        } catch (e) {
          return stop("component", e, items.map((x) => x.id));
        }
      }
      n += done.sealed + done.dropped.length;
      // A dropped message's reason is the one `turnToSeal` gave it (`sealTurn` checks it again and writes its own:
      // the same one); a sealed item the mutation dropped did not fit its document (`"too-large"`).
      const reasons = new Map(turn.messages.map((m) => [m._id, m.unsealable ?? ("too-large" as const)]));
      for (const why of ["too-large", "files"] as const) {
        const of = done.dropped.filter((id) => reasons.get(id) === why);
        if (!of.length) continue;
        console.error(`${SEAL_LOG}: ${of.length} message(s) of thread ${turn.threadId} ${why === "files" ? "with file ids an envelope cannot bind" : "too large to seal"}, content dropped (${of.join(", ")})`);
        report(why, new Error(why === "files" ? SEAL_FILES : SEAL_TOO_LARGE), of);
      }
      // The cursor moves below the turns this batch went through: every row above the batch's oldest turn was
      // looked at (sealed, dropped, failed, changed meanwhile or running), so the next batch starts at that turn and
      // carries only that turn's failures in `skip`. Past SEAL_SKIP of them, the cursor passes the turn whole.
      // The items `sealTurn` left for lack of read budget (#236, `deferred`: the batch's oldest ones) are read again by
      // the next batch: the cursor stays above the newest of them.
      const deferred = new Set(done.deferred ?? []);
      const later = turn.messages.filter((m) => deferred.has(m._id)).map((m) => m.order);
      const oldest = later.length ? Math.max(...later) : Math.min(...turn.messages.map((m) => m.order));
      const orderOf = new Map(turn.messages.map((m) => [m._id, m.order]));
      skipped = [...skipped, ...failed.map((f) => ({ id: f.id, order: orderOf.get(f.id)! }))].filter((x) => x.order === oldest);
      cursor = oldest + 1;
      if (skipped.length > SEAL_SKIP) {
        cursor = oldest;
        skipped = [];
      }
      if (savedResume !== undefined && cursor <= savedResume) fromResume = true;
      // Nothing left below the cursor: the scan started from the top and reached the oldest turn.
      if (!turn.more && !deferred.size) {
        if (savedResume !== undefined) await saveResume(undefined);
        return end();
      }
      // Nothing moved in this batch (every turn changed meanwhile): the cursor already passed them, so it is not
      // stored (Mira, #207): the next call starts where this one did and takes them.
      if (!(done.sealed + done.dropped.length + failed.length)) return end();
      // While scanning from the top above a saved historical cursor: once a batch hits failures, jump to the saved
      // historical cursor so failing newer messages do not spend the remaining budget before older turns are reached.
      if (!fromResume && savedResume !== undefined && cursor > savedResume && failed.length) {
        cursor = savedResume;
        skipped = [];
        fromResume = true;
      }
    }
    // The rounds ran out with sealable turns left: every round whose batch said nothing is left below the cursor
    // (`!turn.more`) returned above, so the last one said `more`. The next call resumes at the cursor (Mira, #207),
    // whether this pass left failures behind, continued a stored point, or only ran out of rounds on a long thread (it
    // then seals newly completed turns from the top first and goes on below the cursor).
    if (cursor !== undefined) await saveResume(cursor);
    return end();
  }

  /** "failed": a step failed and was recorded (`lib.fail`, or refused as too large to seal); "done" otherwise. */
  private async generate(ctx: ActionCtx, messageId: string, run: { key?: "had" | "wrong" }): Promise<"done" | "failed"> {
    const lib = this.component.lib;
    const ctxOpts = this.options.contextOptions ?? {};
    // `zeroAccessHistory`: a step whose sealed form would not fit fails (`SEAL_TOO_LARGE`), nothing of it kept in clear.
    const za = this.options.zeroAccessHistory ? { zeroAccess: true } : {};
    const started = await ctx.runMutation(lib.start, {
      messageId,
      ...za,
      recentMessages: ctxOpts.recentMessages ?? 20,
      ...(ctxOpts.searchOtherMessages ? { search: { limit: ctxOpts.searchOtherMessages.limit } } : {}),
    });
    if (!started) return "done"; // aborted before it ran, or a duplicate delivery
    if ("failed" in started) return "failed"; // `start` failed the step (a context search with search off)
    const { runId } = started;
    const model = this.streamModel;
    const meta = { model: model.modelId, provider: model.provider };
    // No key, no answer: it would be saved in clear. (The prompt is in the thread since `sendMessage`: a later run seals it.)
    const zah = this.options.zeroAccessHistory;
    if (zah) {
      try {
        // (The thread's owner, never a message's own `userId`.)
        const key = await sealKeyOf(zah, ctx, { threadId: started.threadId, ...(started.owner !== undefined ? { userId: started.owner } : {}) });
        if (key === null) this.warnInClear(started.threadId);
        else if (key !== "clear") {
          try {
            await zah.check?.(key);
          } catch (e) {
            throw new NoSealKey(`agent: zeroAccessHistory.key answered a key that nothing can be sealed to (thread ${started.threadId}): ${errorText(e)}`);
          }
          run.key = "had";
        }
      } catch (e) {
        // (Without `requireSealed`, a key service that is down for a moment costs no answer: the turn is sealed when it
        // ends, or by a later run.)
        if (e instanceof NoSealKey || zah.requireSealed) {
          run.key = "wrong";
          console.error(`${SEAL_LOG}: ${errorText(e)}`);
          this.reportSeal("hook", e, [messageId], started.threadId);
          await ctx.runMutation(lib.fail, { messageId, runId, error: NO_SEAL_KEY, ...meta, ...za });
          throw e;
        }
      }
    }
    const history: ModelMessage[] = await Promise.all(started.context.map(async (m) => ({ role: m.role, content: await this.modelParts(ctx, m.parts) })));
    const streaming = this.options.streaming === false ? null : { throttleMs: this.options.streaming?.throttleMs ?? 200, maxChars: this.options.streaming?.maxChars ?? DEFAULT_MAX_CHARS };
    const specs = [...this.tools.values()].map((t) => t.spec);
    let current = messageId;
    /**
     * A step mutation (`finishStep`, `toolResults`) that threw (a value the engine refuses: tool JSON nested 6,000
     * deep, say) fails its step through `fail`, as a model error does, instead of leaving the turn `streaming`: the
     * sealer skips a running turn, so its prompt stayed in clear forever (S2, fifth round). When `fail` cannot record
     * it (the step is no longer this run's, or `fail` throws too), the original error is rethrown.
     */
    const stepThrew = async (id: string, e: unknown, usage?: Usage): Promise<"failed"> => {
      const recorded = await ctx.runMutation(lib.fail, { messageId: id, runId, error: errorText(e), ...(usage ? { usage } : {}), ...meta, ...za }).catch(() => false);
      if (!recorded) throw e;
      return "failed";
    };

    for (let step = 0; step < this.maxSteps; step++) {
      const abort = new AbortController();
      let text = "";
      let reasoning = "";
      let pending = "";
      /** Reasoning not written yet (it goes in the same delta rows as the text). */
      let pendingReasoning = "";
      let seq = 0;
      let last = Date.now();
      let usage: Usage | undefined;
      let finishReason: string | undefined;
      const calls: Array<{ toolCallId: string; toolName: string; args: unknown }> = [];
      // Deltas are pipelined: the stream is not paused while `appendDelta` runs, and at most one is in flight (text
      // that arrives meanwhile is coalesced into the next one, written when it returns if a batch is due). Seqs are
      // taken in write order, and a write starts only after the previous one returned: deltas land in order.
      let inflight: Promise<void> | null = null;
      /** `aborted`: an `appendDelta` returned false (the message was aborted). `failure`: one threw (rethrown by the stream loop, as when it was awaited inline). */
      const writes: { aborted: boolean; failure: { error: unknown } | null } = { aborted: false, failure: null };
      const buffered = () => pending.length + pendingReasoning.length;
      const due = () => streaming !== null && (buffered() >= streaming.maxChars || Date.now() - last >= streaming.throttleMs);
      /** Starts writing the buffered text (and reasoning) as one delta row (none may be in flight). */
      const send = (): void => {
        last = Date.now();
        const chunk = pending;
        const thought = pendingReasoning;
        pending = "";
        pendingReasoning = "";
        inflight = ctx.runMutation(lib.appendDelta, { messageId: current, runId, seq: seq++, text: chunk, ...(thought ? { reasoning: thought } : {}) }).then(
          (ok) => {
            inflight = null;
            if (!ok) {
              writes.aborted = true;
              abort.abort();
            } else if (buffered() && due()) send();
          },
          (error: unknown) => {
            inflight = null;
            writes.failure ??= { error };
          },
        );
      };
      /** Waits for the delta in flight (and the one it may chain; a loop, not a recursion: each runs from a `.then`). */
      const idle = async () => {
        while (inflight) await inflight;
      };
      /** `idle`, then rethrows a write that threw. */
      const settled = async () => {
        await idle();
        if (writes.failure) throw writes.failure.error;
      };
      /**
       * Before `fail`: waits for the writes in flight, then writes what is left, also after a write that threw (the
       * text buffered while it ran does not depend on it: only that write's own chunk is lost, as when it was awaited
       * inline). A throw of this last write is dropped: the step fails either way.
       */
      const flushForFail = async () => {
        await idle();
        if (writes.aborted || !buffered()) return;
        send();
        await idle();
      };
      try {
        const events = await model.stream({ ...(this.options.instructions ? { system: this.options.instructions } : {}), messages: history, tools: specs, signal: abort.signal, env: ctx.env, ...this.options.callSettings });
        for await (const ev of events) {
          if (writes.aborted) return "done";
          if (writes.failure) throw writes.failure.error;
          if (ev.type === "text-delta") {
            text += ev.text;
            if (!streaming) continue;
            pending += ev.text;
            if (!inflight && due()) send();
          } else if (ev.type === "reasoning-delta") {
            // Streamed like the text (models that expose their reasoning): the UI shows it while it is written.
            reasoning += ev.text;
            if (!streaming) continue;
            pendingReasoning += ev.text;
            if (!inflight && due()) send();
          }
          else if (ev.type === "tool-call") calls.push({ toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args });
          else if (ev.type === "finish") {
            usage = ev.usage;
            finishReason = ev.finishReason;
          } else if (ev.type === "error") throw ev.error instanceof Error ? ev.error : new Error(errorText(ev.error));
        }
        // No last flush: finishStep writes the whole text (and deletes the deltas) in one transaction, and it is
        // fenced like appendDelta (an abort meanwhile makes it return ok: false). The delta in flight lands first.
        await settled();
        if (writes.aborted) return "done";
      } catch (e) {
        if (abort.signal.aborted) return "done";
        // What streamed so far stays on the failed message (`fail` keeps the deltas' text).
        await flushForFail();
        await ctx.runMutation(lib.fail, { messageId: current, runId, error: errorText(e), ...(usage ? { usage } : {}), ...meta, ...za });
        return "failed";
      }

      const parts: MessagePart[] = [];
      if (reasoning) parts.push({ type: "reasoning", text: reasoning });
      if (text) parts.push({ type: "text", text });
      for (const c of calls) parts.push({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, args: c.args ?? {} });
      let done: { ok: boolean; toolMessageId?: string; failed?: true };
      try {
        done = await ctx.runMutation(lib.finishStep, { messageId: current, runId, parts, ...(usage ? { usage } : {}), ...(finishReason !== undefined ? { finishReason } : {}), ...meta, ...za });
      } catch (e) {
        return stepThrew(current, e, usage);
      }
      if (!done.ok) return done.failed ? "failed" : "done";
      if (!done.toolMessageId) return "done";
      history.push({ role: "assistant", content: parts.map((p) => p as ModelPart) });

      // The step's tool calls run concurrently (results in call order).
      const toolMessageId = done.toolMessageId;
      const results: MessagePart[] = await Promise.all(calls.map((c) => this.callTool(ctx, started, toolMessageId, c)));
      const next = step + 1 < this.maxSteps;
      let r: { ok: boolean; nextMessageId?: string; failed?: true };
      try {
        r = await ctx.runMutation(lib.toolResults, { messageId: toolMessageId, runId, parts: results, next, model: model.modelId, ...za });
      } catch (e) {
        return stepThrew(toolMessageId, e);
      }
      if (!r.ok) return r.failed ? "failed" : "done";
      if (!r.nextMessageId) return "done";
      history.push({ role: "tool", content: results.map((p) => p as ModelPart) });
      current = r.nextMessageId;
    }
    return "done";
  }

  /**
   * One model call for an object matching `schema` (a `v.*` validator, or an object of validators): the schema goes
   * to the model as JSON Schema (response format) and the answer is parsed and validated (`ObjectGenerationError`
   * otherwise). Uses the agent's model, instructions, call settings and retries; nothing is saved to a thread.
   */
  generateObject<S extends ObjectSchema>(ctx: { env: Record<string, unknown> }, opts: Omit<GenerateObjectOptions<S>, "env">): Promise<GenerateObjectResult<SchemaType<S>>> {
    const system = [this.options.instructions, opts.system].filter(Boolean).join("\n\n");
    return generateObject(this.model, {
      ...this.options.callSettings,
      ...opts,
      ...(system ? { system } : {}),
      env: ctx.env,
      retry: opts.retry ?? this.options.retry ?? {},
    });
  }

  private async callTool(ctx: ActionCtx, run: Started, messageId: string, c: { toolCallId: string; toolName: string; args: unknown }): Promise<MessagePart> {
    const base = { type: "tool-result" as const, toolCallId: c.toolCallId, toolName: c.toolName };
    const t = this.tools.get(c.toolName);
    if (!t) return { ...base, result: `Unknown tool ${c.toolName}`, isError: true };
    const args = withDefaults(t.validator.shape, c.args ?? {});
    const check = t.validator.validate(args);
    if (!check.ok) return { ...base, result: `Invalid arguments${check.path ? ` at ${check.path}` : ""}: ${check.message}`, isError: true };
    const toolCtx: ToolCtx = Object.assign(Object.create(ctx) as ActionCtx, {
      threadId: run.threadId,
      messageId,
      toolCallId: c.toolCallId,
      agentName: this.options.name,
      ...(run.userId !== undefined ? { userId: run.userId } : {}),
    });
    try {
      const result = await t.def.handler(toolCtx, args);
      return { ...base, result: result === undefined ? null : result };
    } catch (e) {
      return { ...base, result: errorText(e), isError: true };
    }
  }

  /** Stored parts → model parts (files become short-lived URLs). */
  private async modelParts(ctx: ActionCtx, parts: MessagePart[]): Promise<ModelPart[]> {
    // URLs of the files fetched concurrently; parts keep their order (a file without a URL is dropped).
    const out = await Promise.all(
      parts.map(async (p): Promise<ModelPart | null> => {
        if (p.type !== "file") return p;
        const url = await ctx.storage.getUrl(p.file as FileId);
        return url ? { type: "file", url, mimeType: p.mimeType, ...(p.filename !== undefined ? { filename: p.filename } : {}) } : null;
      }),
    );
    return out.filter((p): p is ModelPart => p !== null);
  }
}
