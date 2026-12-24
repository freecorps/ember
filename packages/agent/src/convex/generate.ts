// A generation of `/convex`: the AI SDK runs the steps, and this saves them, one row at a time, as `@convex-dev/agent`
// 0.7.14's `startGeneration` does. A generation ends once: answered, or failed with what it had finished saved.
import { EmberError, type ActionCtx as AnyActionCtx } from "@freecorps/ember-server";
import { asSchema, isStepCount, jsonSchema, NoObjectGeneratedError, tool, type GenerateObjectResult, type Instructions, type LanguageModel, type LanguageModelCallOptions, type LanguageModelRequestMetadata, type LanguageModelResponseMetadata, type LanguageModelUsage, type ModelMessage, type PrepareStepFunction, type RequestOptions, type StepResult, type StopCondition, type ToolSet } from "ai";
import { resolveLanguageModel } from "ai/internal";
import { isWaiting, partsOf, stepWaits, type Part } from "./approvals.ts";
import { approvedCalls } from "./claims.ts";
import type { AgentComponent } from "./component.ts";
import { defined, type WritesCtx } from "./client.ts";
import { storedMessage, type AnyMessage } from "./content.ts";
import { fetchContextWithPrompt, promptArray, type ContextHandlerArgs, type ContextOptions } from "./context.ts";
import { streamParts, type Model } from "./mock.ts";
import { answerOf, clean, modelName, objectMessage, providerName, stepMessages, type ModelInputs, type ModelOrMetadata } from "./steps.ts";
import { approvalPolicy, withCtx, type Context, type ToolCtx } from "./tools.ts";
import type { StreamingOptions } from "./writer.ts";
import type { Agent } from "./agent.ts";
import type { MessageDoc, MessageWithMetadata, ProviderMetadata, ProviderOptions } from "./validators.ts";

export type ActionCtx = Pick<AnyActionCtx, "runQuery" | "runMutation" | "runAction" | "storage" | "auth">;
export type AgentLanguageModel = string | Model;
export type AgentCallSettings = LanguageModelCallOptions & Omit<RequestOptions<ToolSet>, "timeout">;

export type StorageOptions = {
  /** `"promptAndOutput"` (the default): the prompt, or the last of `messages`, and the answer. `"all"`: every message given too. `"none"`: nothing. */
  saveMessages?: "all" | "none" | "promptAndOutput" | undefined;
};
type Whose = { userId: string | undefined; threadId: string | undefined; agentName: string | undefined; promptMessageId?: string | undefined };
/** Called after each step (or object) with what it used. */
export type UsageHandler = (ctx: ActionCtx, args: Whose & { usage: LanguageModelUsage; providerMetadata: ProviderMetadata | undefined; model: string; provider: string }) => void | Promise<void>;
/** Called after each step (or object) with the provider's request and response. */
export type RawRequestResponseHandler = (ctx: ActionCtx, args: Whose & { request: LanguageModelRequestMetadata; response: LanguageModelResponseMetadata }) => void | Promise<void>;
/** The messages for the model, from what the thread, a search and the call give; their order without it is `allMessages`. */
export type ContextHandler = (ctx: ActionCtx, args: ContextHandlerArgs) => ModelMessage[] | Promise<ModelMessage[]>;

export type Options = {
  contextOptions?: ContextOptions | undefined;
  storageOptions?: StorageOptions | undefined;
  usageHandler?: UsageHandler | undefined;
  contextHandler?: ContextHandler | undefined;
};
export type Config = Options & {
  languageModel?: AgentLanguageModel;
  rawRequestResponseHandler?: RawRequestResponseHandler | undefined;
  /** The settings of every call; a call's own come first. */
  callSettings?: AgentCallSettings | undefined;
  providerOptions?: ProviderOptions | undefined;
  /** How many steps a generation may take (1), without a `stopWhen`. A tool's call is one, the answer after it another. */
  maxSteps?: number | undefined;
};

export type AgentPrompt = {
  instructions?: Instructions | undefined;
  /** The name of `instructions` before. */
  system?: Instructions | undefined;
  /** With `promptMessageId`, it takes that message's place for the model, and is not saved. */
  prompt?: string | ModelMessage[] | undefined;
  /** Before the prompt. */
  messages?: ModelMessage[] | undefined;
  /** The message to answer. What answers it already comes after it. */
  promptMessageId?: string | undefined;
  /** Another reply in place of the one this call gave to `promptMessageId`. Without it, the same call gives that one again. */
  regenerate?: boolean | undefined;
  /** Tells an agent's replies to one message apart, when nothing else of the call does (its `instructions` do not). */
  replyKey?: string | undefined;
  model?: AgentLanguageModel | undefined;
};
export type GenerationOutputMetadata = {
  promptMessageId?: string;
  /** Of the prompt and its answers. */
  order?: number;
  /** The messages saved, the prompt too if the call saved it. */
  savedMessages?: MessageDoc[];
  /** The name of `promptMessageId` before. */
  messageId?: string;
};

export type Kind = "start" | "generateText" | "streamText" | "generateObject" | "streamObject";
type Step = StepResult<ToolSet, Context>;
type Output = { step: Step; responseMessages?: ModelMessage[] } | { object: GenerateObjectResult<unknown> };
type PrepareStep = PrepareStepFunction<ToolSet, Context>;
type StepArgs = Parameters<PrepareStep>[0];
/** The args of the AI SDK's call and of this entry, as this file reads them. */
export type CallArgs = AgentPrompt & {
  tools?: ToolSet | undefined;
  stopWhen?: StopCondition<ToolSet, Context> | Array<StopCondition<ToolSet, Context>> | undefined;
  prepareStep?: PrepareStep | undefined;
  abortSignal?: AbortSignal | undefined;
  allowSystemInMessages?: boolean | undefined;
  providerOptions?: ProviderOptions | undefined;
  include?: Record<string, boolean | undefined> | undefined;
  experimental_include?: Record<string, boolean | undefined> | undefined;
  repairToolCall?: unknown;
  /** The name of `repairToolCall` before. */
  experimental_repairToolCall?: unknown;
  toolApproval?: unknown;
  output?: unknown;
  schema?: unknown;
  enum?: unknown;
  onStepFinish?: unknown;
};
export type CallOptions = Config & { userId?: string | null | undefined; threadId?: string | undefined; agentName: string; agent?: Agent | undefined; agentPrepareStep?: ((ctx: ToolCtx, step: StepArgs) => ReturnType<PrepareStep>) | undefined; saveStreamDeltas?: boolean | StreamingOptions | undefined };

/** An error as a message keeps it: its message and a provider's code, 1024 characters at most. */
export function errorToString(error: unknown): string {
  const of = (e: unknown, depth = 0): { message?: string; code?: string } => {
    if (typeof e === "string") return { message: e };
    if (typeof e !== "object" || e === null || depth > 2) return {};
    const { message, code, error: inner, data } = e as { message?: unknown; code?: unknown; error?: unknown; data?: unknown };
    const more = of(inner ?? data, depth + 1);
    // A provider's own words are inside what the AI SDK throws.
    const text = e instanceof Error ? (more.message ?? (message ? String(message) : e.name)) : typeof message === "string" && message ? message : more.message;
    const c = typeof code === "string" || typeof code === "number" ? String(code) : more.code;
    return { ...(text ? { message: text } : {}), ...(c ? { code: c } : {}) };
  };
  const { message, code } = of(error);
  let text = message && code && !message.startsWith(`${code}:`) ? `${code}: ${message}` : (message ?? code);
  if (text === undefined) {
    try {
      text = typeof error === "object" ? JSON.stringify(error) : String(error);
    } catch {
      text = "Unknown error";
    }
  }
  return text.length > 1024 ? `${text.slice(0, 1023).replace(/[\ud800-\udbff]$/, "")}…` : text;
}

/** What a call asks for besides a text, for its key. */
async function formatOf({ output, schema, enum: values }: CallArgs): Promise<unknown> {
  if (typeof output === "object" && output !== null) {
    const format = (await (output as { responseFormat?: unknown }).responseFormat) as { type?: string } | undefined;
    return format?.type === "text" ? undefined : format;
  }
  return output === undefined && schema === undefined && values === undefined ? undefined : { output, schema: schema === undefined ? undefined : await asSchema(schema as Parameters<typeof asSchema>[0]).jsonSchema, enum: values };
}
/** Names a call's reply among those to its prompt: the same call, made again, has the same. `plain`: it asks for nothing but an answer. */
async function replyKeyOf(args: CallArgs, agentName: string, kind: Kind): Promise<{ replyKey: string; plain: boolean }> {
  const format = args.replyKey === undefined ? await formatOf(args) : undefined;
  const plain = args.replyKey === undefined && args.prompt === undefined && !args.messages?.length && format === undefined;
  const asked = args.replyKey !== undefined ? { key: args.replyKey } : plain ? null : [args.prompt, args.messages, format];
  const whole = JSON.stringify([kind === "start" ? "start" : kind.endsWith("Object") ? "object" : "text", agentName, asked], (_, x: unknown) => (x instanceof ArrayBuffer ? [...new Uint8Array(x)] : x));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(whole)));
  return { replyKey: [...hash.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join(""), plain };
}

/** `model`, with what it says each call's input is put in `inputs` by the call's id: the AI SDK gives it as the tool's schema made it. */
function heard(model: AgentLanguageModel, inputs: ModelInputs, wrapped: WeakSet<object>): AgentLanguageModel {
  const m = typeof model === "string" ? resolveLanguageModel(model) : model;
  if (wrapped.has(m)) return m;
  const hear = (p: { type: string }) => {
    const { type, toolCallId, toolName, input } = p as { type: string; toolCallId: string; toolName: string; input: string };
    if (type === "tool-call") inputs.set(toolCallId, { toolName, input });
  };
  const own = <T>(value: T) => ({ value, enumerable: true });
  const out = Object.create(m, {
    // Read from the model itself: a getter of its class may need more than its prototype.
    specificationVersion: own(m.specificationVersion),
    provider: own(m.provider),
    modelId: own(m.modelId),
    supportedUrls: own(m.supportedUrls),
    doGenerate: own(async (options: Parameters<Model["doGenerate"]>[0]) => {
      const r = await m.doGenerate(options);
      r.content.forEach(hear);
      return r;
    }),
    doStream: own(async (options: Parameters<Model["doStream"]>[0]) => {
      const r = await m.doStream(options);
      const listen = new TransformStream<{ type: string }, { type: string }>({ transform: (p, controller) => (hear(p), controller.enqueue(p)) });
      return { ...r, stream: (r.stream as ReadableStream<{ type: string }>).pipeThrough(listen) };
    }),
  }) as Model;
  wrapped.add(out);
  return out;
}

/** A model that gives a saved answer, in place of one that would be asked. */
function answering(doc: MessageDoc, object?: { output?: unknown }): Model {
  const answer = answerOf(doc, object);
  return {
    specificationVersion: "v4",
    provider: doc.provider ?? "",
    modelId: doc.model ?? "",
    supportedUrls: {},
    doGenerate: async () => answer,
    doStream: async () => ({ stream: new ReadableStream({ start: (c) => (streamParts(answer).forEach((p) => c.enqueue(p)), c.close()) }) }),
  };
}
/** The tools of a call whose answer is a saved one: nothing runs. A call of a tool that is gone, still waiting for the app, says so. */
function answered(tools: ToolSet, doc: MessageDoc): ToolSet {
  const there = Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, { ...t, execute: undefined, onInputStart: undefined, onInputDelta: undefined, onInputAvailable: undefined } as unknown as ToolSet[string]]));
  const content = doc.message?.content;
  for (const p of typeof content === "string" || !content ? [] : (content as Array<{ type: string; toolName: string; providerExecuted?: boolean }>)) {
    if (p.type !== "tool-call" || p.toolName in there) continue;
    const execute = async () => {
      throw new Error(`The client's output for this call never came, and the tool ${p.toolName} is no longer available`);
    };
    there[p.toolName] = { ...tool({ inputSchema: jsonSchema({}) }), ...(p.providerExecuted ? {} : { execute }) } as ToolSet[string];
  }
  return there;
}

/** Gives the requests of a saved step, made again by the AI SDK with ids of its own, the ones they were saved with. */
export function savedRequest(p: Part, saved: ReadonlyMap<string, Part>): void {
  const s = p.type === "tool-approval-request" ? saved.get(String(p.toolCallId ?? (p.toolCall as Part | undefined)?.toolCallId)) : undefined;
  if (s) Object.assign(p, { approvalId: s.approvalId }, s.signature !== undefined ? { signature: s.signature } : {});
}

const refuse = (what: string) => {
  throw new EmberError("ValidationError", `agent: ${what} is not supported by @freecorps/ember-agent/convex`);
};
/** What Convex's calls take and this entry does not: refused, never ignored. */
export function refuseOptions(o: object) {
  for (const k of ["embeddingModel", "textEmbeddingModel", "onSaveMessages", "zeroAccessHistory"]) if ((o as Record<string, unknown>)[k] !== undefined) refuse(k);
  if ((o as { saveStreamDeltas?: unknown }).saveStreamDeltas) throw new EmberError("ValidationError", "agent: saveStreamDeltas is an option of a call of streamText only");
}

export class Stopped extends Error {}
type Begun = { messages: MessageDoc[]; pending: MessageDoc; runId: string; streamId?: string } | { reply: MessageDoc };
type Repair = (options: { toolCall: { toolCallId: string } }) => Promise<{ toolCallId: string; toolName: string; input: string } | null>;
type Saved = { messages: MessageDoc[]; pending: MessageDoc | null } | { stopped: string };

/**
 * Begins a generation: saves its input, opens the row of its first step and gathers the messages for the model. `args` are
 * the AI SDK's; `beforeStep`, `endStep`, `end` and `fail` are for its hooks. `hooks: false`: the caller runs the AI SDK, and
 * an abort ends the generation from here.
 */
export async function begin(ctx: ActionCtx, component: AgentComponent, args: CallArgs, opts: CallOptions, kind: Kind) {
  const { threadId, agentName } = opts;
  const model = args.model ?? opts.languageModel;
  if (!model) throw new Error("model is required");
  refuseOptions(kind === "streamText" ? { ...opts, saveStreamDeltas: undefined } : opts);
  const store = opts.storageOptions?.saveMessages ?? "promptAndOutput";
  const saves = threadId !== undefined && store !== "none";
  const streams = threadId !== undefined && !!opts.saveStreamDeltas;
  if (streams && !saves) throw new EmberError("ValidationError", 'agent: saveStreamDeltas with saveMessages "none" is not supported by @freecorps/ember-agent/convex: a stream is of a message that is saved');
  let userId = opts.userId ?? undefined;
  if (userId === undefined && threadId && (!saves || opts.contextHandler)) userId = ((await (ctx as unknown as WritesCtx).runQuery(component.threads.getThread as never, { threadId } as never)) as { userId?: string } | null)?.userId;
  const context = () => fetchContextWithPrompt(ctx, component, { userId, threadId, prompt: args.prompt, messages: args.messages, promptMessageId: args.promptMessageId, contextOptions: opts.contextOptions, contextHandler: opts.contextHandler, storageOptions: opts.storageOptions });

  // At a prompt it is read once this generation has it: the reply it replaces is gone then.
  let read = args.promptMessageId === undefined ? await context() : undefined;
  const input = promptArray(args.prompt);
  const given = args.promptMessageId !== undefined ? [] : store === "all" ? [...(args.messages ?? []), ...input] : input.length ? input : (args.messages ?? []).slice(-1);
  const whichReply = saves && args.promptMessageId !== undefined ? await replyKeyOf(args, agentName, kind) : undefined;
  const call = <R>(ref: unknown, a: object) => (ctx as unknown as WritesCtx).runMutation(ref as never, defined(a)) as Promise<R>;
  let begun: Begun | undefined;
  // More than once when what answers the prompt is too much for one transaction.
  for (let look: unknown; saves && !begun; ) {
    const r = await call<Begun | { look: unknown }>(component.generations.begin, { threadId, userId, agentName, promptMessageId: args.promptMessageId, ...whichReply, regenerate: args.regenerate || kind === "start" || undefined, messages: given.map((m) => ({ message: clean(storedMessage(m)) })), look, stream: streams ? clean({ model: modelName(model), provider: providerName(model), providerOptions: args.providerOptions ?? opts.providerOptions }) : undefined });
    if ("look" in r) look = r.look;
    else begun = r;
  }
  const reply = begun && "reply" in begun ? begun.reply : undefined;
  const open = begun && "pending" in begun ? begun : undefined;
  const promptMessageId = open?.messages.at(-1)?._id ?? args.promptMessageId;
  userId ??= reply?.userId ?? open?.pending.userId;
  const savedMessages: MessageDoc[] = reply ? [reply] : [...(open?.messages ?? [])];
  let pending = open?.pending._id;
  let lastSaved: MessageDoc[] = [];
  let active: ModelOrMetadata = model;

  /** Before a save, or the end of what is not saved: all that the stream says is written. */
  let flush: () => Promise<void> = async () => {};
  const failOpen = async (error: unknown) => {
    if (!open) return;
    await flush();
    await call(component.generations.fail, { threadId, runId: open.runId, error: errorToString(error) });
  };
  if (!read) {
    try {
      read = reply ? { messages: [], order: reply.order, stepOrder: reply.stepOrder } : await context();
    } catch (e) {
      await failOpen(e);
      throw e;
    }
  }
  const order = open?.pending.order ?? read.order;

  // ------------------------------------------------------------------------------------------------------- saves

  // One at a time, in the order they are made: each is written in the row the one before it opened.
  let saving: Promise<unknown> = Promise.resolve();
  // A save made again after it failed may have been written: its number tells the component, which answers what it saved.
  const numbered = new Map<object, { save: number; made: "no" | "unsure" | "yes" }>();
  const persist = (what: object, messages: MessageWithMetadata[], next: boolean): Promise<void> => {
    if (!open) return Promise.resolve();
    const it = numbered.get(what) ?? { save: numbered.size + 1, made: "no" as const };
    numbered.set(what, it);
    const done = saving.then(async () => {
      if (it.made === "yes") return;
      const again = it.made === "unsure" || undefined;
      await flush();
      it.made = "unsure";
      const r = await call<Saved>(component.generations.saveStep, { threadId, order: open.pending.order, messageId: pending, runId: open.runId, save: it.save, again, userId, agentName, messages, next });
      if ("stopped" in r) throw new Stopped(r.stopped);
      it.made = "yes";
      pending = r.pending?._id;
      lastSaved = r.messages;
      savedMessages.push(...r.messages);
    });
    saving = done.catch(() => {});
    return done;
  };
  const inputs: ModelInputs = new Map();
  const rowsOf = (o: Output, error?: string) => ("step" in o ? stepMessages(o.step, active, error, o.responseMessages, inputs) : [objectMessage(o.object, active)]);
  const report = async (o: Output) => {
    const out = "step" in o ? o.step : o.object;
    const whose = { userId, threadId, agentName, promptMessageId };
    await opts.rawRequestResponseHandler?.(ctx, { ...whose, request: out.request, response: out.response as LanguageModelResponseMetadata });
    const by = "step" in o ? (o.step.model ?? active) : active;
    if (out.usage) await opts.usageHandler?.(ctx, { ...whose, model: modelName(by), provider: providerName(by), usage: out.usage, providerMetadata: out.providerMetadata as ProviderMetadata | undefined });
  };

  /** The step that ended: saved by the next one's start, or by the end, so that no reader sees a gap between the two. */
  let held: { step: Step; responseMessages: ModelMessage[]; error?: string | undefined } | undefined;
  /** What the AI SDK answered before the first step, but for the calls that are claimed: saved with that step. */
  let initial: readonly ModelMessage[] = [];
  /** A save that failed: what the generation ends with. */
  let broken: { error: unknown } | undefined;
  type End = { done: Promise<void>; answered?: boolean; error?: unknown };
  let ended = undefined as End | undefined;
  const settle = (failed?: { error: unknown }): Promise<void> => {
    if (ended) return ended.done;
    const state: End = { done: Promise.resolve() };
    ended = state;
    const finish = async () => {
      await saving;
      const last = held;
      held = undefined;
      let unsaved = last;
      if (!broken && !failed) {
        unsaved = undefined; // saved here, or not at all: the save may have been written
        try {
          if (last) await persist(last.step, rowsOf(last, last.error), false);
          state.answered = true;
          return;
        } catch (error) {
          broken = { error };
        }
      }
      state.error = (failed ?? broken)!.error;
      try {
        // A step that ended keeps its messages, and the one after it fails.
        if (unsaved && !broken) await persist(unsaved.step, rowsOf(unsaved, unsaved.error), unsaved.error === undefined);
      } finally {
        await failOpen(state.error);
      }
      if (broken) throw broken.error;
    };
    state.done = finish();
    state.done.catch(() => {});
    return state.done;
  };
  const over = async (): Promise<never> => {
    if (broken) throw broken.error;
    await ended?.done.catch(() => {});
    throw ended?.error ?? new Error("The generation has ended");
  };
  if (kind === "start") args.abortSignal?.addEventListener("abort", () => void settle({ error: args.abortSignal!.reason ?? "abortSignal" }).catch(() => {}), { once: true });

  // -------------------------------------------------------------------------------------------- the AI SDK's args

  const toolCtx: ToolCtx = { ...ctx, ...(defined({ userId, threadId, promptMessageId, agent: opts.agent }) as object) } as ToolCtx;
  const forText = kind !== "generateObject" && kind !== "streamObject";
  const own = withCtx(args.tools, toolCtx);
  const approved = open && threadId !== undefined && read.decided && forText ? approvedCalls(ctx as unknown as WritesCtx, component, { threadId, runId: open.runId, pendingId: open.pending._id }, read.decided, read.messages) : undefined;
  const tools = approved ? approved.tools(own) : own;
  const requests = new Map(partsOf(reply?.message).flatMap((p) => (p.type === "tool-approval-request" ? [[p.toolCallId!, p] as const] : [])));
  const wrapped = new WeakSet<object>();
  const listening = (m: LanguageModel) => heard(m as AgentLanguageModel, inputs, wrapped) as LanguageModel;
  // A call the app repaired is saved as repaired: given again, it needs no other repair.
  const repair = (args.repairToolCall ?? args.experimental_repairToolCall) as Repair | undefined;
  const repairToolCall: Repair | undefined = repair && (async (o) => {
    const r = await repair(o);
    if (r) inputs.set(r.toolCallId, { toolName: r.toolName, input: r.input });
    return r;
  });
  const agentStep = opts.agentPrepareStep;
  const chosen: PrepareStep | undefined = args.prepareStep ?? (agentStep && forText ? (step) => agentStep(toolCtx, step) : undefined);
  const prepareStep: PrepareStep = async (step) => {
    // The caller of `start` may run the AI SDK again on the same args: a second one is refused here.
    if (approved && step.stepNumber === 0) await approved.answer(step);
    if (ended || broken) await over();
    const r = reply ? undefined : await chosen?.(step);
    return r?.model ? { ...r, model: listening(r.model) } : r;
  };
  const { promptMessageId: _, messages: _m, prompt: _p, system, instructions, onStepFinish: _f, regenerate: _r, replyKey: _k, toolApproval, include, experimental_include, repairToolCall: _c, experimental_repairToolCall: _e, ...rest } = args;
  const raw = opts.rawRequestResponseHandler ? { requestBody: true, ...(kind === "generateText" || kind === "generateObject" ? { responseBody: true } : {}) } : undefined;
  const wanted = { ...raw, ...(defined({ ...experimental_include, ...include }) as object) } as Record<string, boolean>;
  const aiArgs = {
    ...opts.callSettings,
    ...rest,
    providerOptions: "providerOptions" in args ? args.providerOptions : opts.providerOptions,
    model: reply ? (answering(reply, forText ? undefined : args) as LanguageModel) : listening(model as LanguageModel),
    messages: reply ? [{ role: "user" as const, content: "-" }] : read.messages,
    instructions: instructions ?? system,
    allowSystemInMessages: args.allowSystemInMessages ?? true,
    stopWhen: reply ? isStepCount(1) : [...[args.stopWhen ?? isStepCount(opts.maxSteps ?? 1)].flat(), () => held?.error !== undefined],
    tools: reply ? answered(tools, reply) : tools,
    ...(Object.keys(wanted).length ? { include: wanted } : {}),
    ...(repairToolCall && !reply ? { repairToolCall } : {}),
    prepareStep,
    ...(forText ? { toolApproval: approvalPolicy(toolApproval, own, new Set(requests.keys())) } : {}),
  };

  return {
    /** The requests of the saved reply this gives again, by their call's id (`savedRequest`). */
    requests,
    /** Of the stream to write; `onFlush`: what writes all it was given. */
    streamId: open?.streamId,
    onFlush: (f: () => Promise<void>) => void (flush = f),
    args: aiArgs,
    order: order ?? 0,
    stepOrder: open?.pending.stepOrder ?? read.stepOrder ?? 0,
    userId,
    promptMessageId,
    getSavedMessages: () => savedMessages,
    updateModel: (m: ModelOrMetadata | undefined) => {
      if (m && !reply) active = m;
    },
    /** Before a step: what the one before it said is saved, and this one's row opened. */
    beforeStep: async (step: { stepNumber: number; responseMessages: readonly ModelMessage[] }) => {
      if (reply) return;
      if (step.stepNumber === 0) {
        initial = approved ? await approved.answer(step) : [...step.responseMessages];
        return;
      }
      if (ended || broken) return over();
      const last = held;
      held = undefined;
      if (!last) return;
      try {
        await persist(last.step, rowsOf(last, last.error), true);
      } catch (error) {
        broken ??= { error };
        throw error;
      }
    },
    endStep: async (step: Step, error?: string) => {
      if (reply) {
        for (const p of [...step.content, ...step.response.messages.flatMap(partsOf)]) savedRequest(p as Part, requests);
        return;
      }
      if (!ended && !broken) held = { step, error, responseMessages: [...initial, ...step.response.messages] };
      initial = [];
      await report({ step });
    },
    /** Where the AI SDK finished; throws if a save failed. */
    end: () => (reply ? Promise.resolve() : settle()),
    fail: async (error: unknown) => {
      if (reply) return;
      // An answer the AI SDK refuses once it is saved is no answer: the same call asks the model again.
      if (ended?.answered && NoObjectGeneratedError.isInstance(error) && !isWaiting(stepWaits(lastSaved.map((m) => m.message)))) {
        for (const m of lastSaved.splice(0)) await call(component.messages.updateMessage, { messageId: m._id, patch: { status: "failed", error: errorToString(error) } });
      }
      return settle({ error });
    },
    /** Saves a step or an object now, for a caller that runs the AI SDK itself; `next`: and opens another step's row. */
    save: async (o: Output, next = false) => {
      if (reply) return;
      if (ended || broken) {
        await report(o); // it was made, and used, after the end
        return over();
      }
      let stopped: Stopped | undefined;
      if (approved && "step" in o) {
        try {
          await approved.answerRan();
        } catch (error) {
          await settle({ error }).catch(() => {});
          throw error;
        }
      }
      try {
        await persist("step" in o ? o.step : o.object, rowsOf(o), next);
      } catch (error) {
        if (!(error instanceof Stopped)) throw error;
        stopped = error;
        await settle({ error }).catch(() => {});
      }
      await report(o);
      if (stopped) throw stopped;
    },
  };
}
export type Generation = Awaited<ReturnType<typeof begin>>;
export type { Output as GenerationOutput };
