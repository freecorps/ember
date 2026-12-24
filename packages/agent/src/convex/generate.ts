// A generation of `/convex`: the AI SDK runs the steps, and this saves them, one row at a time, as `@convex-dev/agent`
// 0.7.14's `startGeneration` does. A generation ends once: answered, or failed with what it had finished saved.
import { EmberError, type ActionCtx as AnyActionCtx } from "@freecorps/ember-server";
import { asSchema, isStepCount, jsonSchema, NoObjectGeneratedError, tool, type GenerateObjectResult, type Instructions, type LanguageModel, type LanguageModelCallOptions, type LanguageModelRequestMetadata, type LanguageModelResponseMetadata, type LanguageModelUsage, type ModelMessage, type PrepareStepFunction, type RequestOptions, type StepResult, type StopCondition, type ToolSet } from "ai";
import type { AgentComponent } from "./component.ts";
import { defined, type WritesCtx } from "./client.ts";
import { isTool, storedMessage, type AnyMessage } from "./content.ts";
import { fetchContextWithPrompt, promptArray, type ContextHandlerArgs, type ContextOptions } from "./context.ts";
import { streamParts, type Model } from "./mock.ts";
import { answerOf, clean, modelName, objectMessage, providerName, stepMessages, type ModelOrMetadata } from "./steps.ts";
import { refuseApprovals, withCtx, type Context, type ToolCtx } from "./tools.ts";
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
  toolApproval?: unknown;
  output?: unknown;
  schema?: unknown;
  enum?: unknown;
  onStepFinish?: unknown;
};
export type CallOptions = Config & { userId?: string | null | undefined; threadId?: string | undefined; agentName: string; agent?: Agent | undefined; agentPrepareStep?: ((ctx: ToolCtx, step: StepArgs) => ReturnType<PrepareStep>) | undefined; saveStreamDeltas?: unknown };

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
/** Names a call's reply among those to its prompt: the same call, made again, has the same. */
async function replyKeyOf(args: CallArgs, agentName: string, kind: Kind): Promise<string> {
  const key = `${kind === "start" ? "start" : kind.endsWith("Object") ? "object" : "text"}:${JSON.stringify(agentName)}`;
  if (args.replyKey !== undefined) return `${key}:key:${JSON.stringify(args.replyKey)}`;
  const format = await formatOf(args);
  if (args.prompt === undefined && !args.messages?.length && format === undefined) return key;
  const asked = JSON.stringify([args.prompt, args.messages, format], (_, x: unknown) => (x instanceof ArrayBuffer ? [...new Uint8Array(x)] : x));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(asked)));
  return `${key}:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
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
/** The tools of a call whose answer is a saved one: nothing runs, a tool it no longer has is there. */
function answered(tools: ToolSet, doc: MessageDoc): ToolSet {
  const there = Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, { ...t, execute: undefined, onInputStart: undefined, onInputDelta: undefined, onInputAvailable: undefined } as unknown as ToolSet[string]]));
  const content = doc.message?.content;
  for (const p of typeof content === "string" || !content ? [] : (content as Array<{ type: string; toolName?: string }>)) if (p.type === "tool-call" && !(p.toolName! in there)) there[p.toolName!] = tool({ inputSchema: jsonSchema({}) });
  return there;
}

const refuse = (what: string) => {
  throw new EmberError("ValidationError", `agent: ${what} is not supported by @freecorps/ember-agent/convex`);
};
/** What Convex's calls take and this entry does not: refused, never ignored. */
export function refuseOptions(o: object) {
  for (const k of ["embeddingModel", "textEmbeddingModel", "onSaveMessages", "zeroAccessHistory"]) if ((o as Record<string, unknown>)[k] !== undefined) refuse(k);
  if ((o as { saveStreamDeltas?: unknown }).saveStreamDeltas) throw new EmberError("ValidationError", "agent: saveStreamDeltas is not supported yet by @freecorps/ember-agent/convex");
}

class Stopped extends Error {}
type Begun = { messages: MessageDoc[]; pending: MessageDoc; runId: string } | { reply: MessageDoc };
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
  refuseOptions(opts);
  refuseApprovals(args.tools, args.toolApproval);
  const store = opts.storageOptions?.saveMessages ?? "promptAndOutput";
  const saves = threadId !== undefined && store !== "none";
  let userId = opts.userId ?? undefined;
  if (userId === undefined && threadId && (!saves || opts.contextHandler)) userId = ((await (ctx as unknown as WritesCtx).runQuery(component.threads.getThread as never, { threadId } as never)) as { userId?: string } | null)?.userId;
  const context = () => fetchContextWithPrompt(ctx, component, { userId, threadId, prompt: args.prompt, messages: args.messages, promptMessageId: args.promptMessageId, contextOptions: opts.contextOptions, contextHandler: opts.contextHandler });

  // At a prompt it is read once this generation has it: the reply it replaces is gone then.
  let read = args.promptMessageId === undefined ? await context() : undefined;
  const input = promptArray(args.prompt);
  const given = args.promptMessageId !== undefined ? [] : store === "all" ? [...(args.messages ?? []), ...input] : input.length ? input : (args.messages ?? []).slice(-1);
  const replyKey = saves && args.promptMessageId !== undefined ? await replyKeyOf(args, agentName, kind) : undefined;
  const call = <R>(ref: unknown, a: object) => (ctx as unknown as WritesCtx).runMutation(ref as never, defined(a)) as Promise<R>;
  const begun = saves
    ? await call<Begun>(component.generations.begin, { threadId, userId, agentName, promptMessageId: args.promptMessageId, replyKey, regenerate: args.regenerate || kind === "start" || undefined, messages: given.map((m) => ({ message: clean(storedMessage(m)) })) })
    : undefined;
  const reply = begun && "reply" in begun ? begun.reply : undefined;
  const open = begun && "pending" in begun ? begun : undefined;
  const promptMessageId = open?.messages.at(-1)?._id ?? args.promptMessageId;
  userId ??= reply?.userId ?? open?.pending.userId;
  const savedMessages: MessageDoc[] = reply ? [reply] : [...(open?.messages ?? [])];
  let pending = open?.pending._id;
  let lastSaved: MessageDoc[] = [];
  let active: ModelOrMetadata = model;

  const failOpen = (error: unknown) => (open ? call(component.generations.fail, { threadId, runId: open.runId, error: errorToString(error) }) : undefined);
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
  const persist = (messages: MessageWithMetadata[], next: boolean): Promise<void> => {
    if (!open) return Promise.resolve();
    const done = saving.then(async () => {
      const r = await call<Saved>(component.generations.saveStep, { threadId, order: open.pending.order, messageId: pending, runId: open.runId, userId, agentName, promptMessageId, replyKey, messages, next });
      if ("stopped" in r) throw new Stopped(r.stopped);
      pending = r.pending?._id;
      lastSaved = r.messages;
      savedMessages.push(...r.messages);
    });
    saving = done.catch(() => {});
    return done;
  };
  const rowsOf = (o: Output, error?: string) => ("step" in o ? stepMessages(o.step, active, error, o.responseMessages) : [objectMessage(o.object, active)]);
  const report = async (o: Output) => {
    const out = "step" in o ? o.step : o.object;
    const whose = { userId, threadId, agentName, promptMessageId };
    await opts.rawRequestResponseHandler?.(ctx, { ...whose, request: out.request, response: out.response as LanguageModelResponseMetadata });
    const by = "step" in o ? (o.step.model ?? active) : active;
    if (out.usage) await opts.usageHandler?.(ctx, { ...whose, model: modelName(by), provider: providerName(by), usage: out.usage, providerMetadata: out.providerMetadata as ProviderMetadata | undefined });
  };

  /** The step that ended: saved by the next one's start, or by the end, so that no reader sees a gap between the two. */
  let held: { step: Step; error?: string | undefined } | undefined;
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
          if (last) await persist(rowsOf(last, last.error), false);
          state.answered = true;
          return;
        } catch (error) {
          broken = { error };
        }
      }
      state.error = (failed ?? broken)!.error;
      try {
        // A step that ended keeps its messages, and the one after it fails.
        if (unsaved && !broken) await persist(rowsOf(unsaved, unsaved.error), unsaved.error === undefined);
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

  const toolCtx: ToolCtx = Object.assign(Object.create(ctx) as ToolCtx, defined({ userId, threadId, promptMessageId, agent: opts.agent }));
  const tools = withCtx(args.tools, toolCtx);
  const forText = kind !== "generateObject" && kind !== "streamObject";
  const agentStep = opts.agentPrepareStep;
  const chosen: PrepareStep | undefined = args.prepareStep ?? (agentStep && forText ? (step) => agentStep(toolCtx, step) : undefined);
  const prepareStep: PrepareStep = async (step) => {
    if (ended || broken) await over();
    return reply ? undefined : chosen?.(step);
  };
  const { promptMessageId: _, messages: _m, prompt: _p, system, instructions, onStepFinish: _f, regenerate: _r, replyKey: _k, toolApproval: _t, include, experimental_include, ...rest } = args;
  const raw = opts.rawRequestResponseHandler ? { requestBody: true, ...(kind === "generateText" || kind === "generateObject" ? { responseBody: true } : {}) } : undefined;
  const wanted = { ...raw, ...(defined({ ...experimental_include, ...include }) as object) } as Record<string, boolean>;
  const aiArgs = {
    ...opts.callSettings,
    ...rest,
    providerOptions: "providerOptions" in args ? args.providerOptions : opts.providerOptions,
    model: (reply ? answering(reply, forText ? undefined : args) : model) as LanguageModel,
    messages: reply ? [{ role: "user" as const, content: "-" }] : read.messages,
    instructions: instructions ?? system,
    allowSystemInMessages: args.allowSystemInMessages ?? true,
    stopWhen: reply ? isStepCount(1) : [...[args.stopWhen ?? isStepCount(opts.maxSteps ?? 1)].flat(), () => held?.error !== undefined],
    tools: reply ? answered(tools, reply) : tools,
    ...(Object.keys(wanted).length ? { include: wanted } : {}),
    prepareStep,
  };

  return {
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
    beforeStep: async (step: { stepNumber: number }) => {
      if (reply || step.stepNumber === 0) return;
      if (ended || broken) return over();
      const last = held;
      held = undefined;
      if (!last) return;
      try {
        await persist(rowsOf(last, last.error), true);
      } catch (error) {
        broken ??= { error };
        throw error;
      }
    },
    endStep: async (step: Step, error?: string) => {
      if (reply) return;
      if (!ended && !broken) held = { step, error };
      await report({ step });
    },
    /** Where the AI SDK finished; throws if a save failed. */
    end: () => (reply ? Promise.resolve() : settle()),
    fail: async (error: unknown) => {
      if (reply) return;
      // An answer the AI SDK refuses once it is saved is no answer: the same call asks the model again.
      if (ended?.answered && NoObjectGeneratedError.isInstance(error) && !lastSaved.some((m) => m.message && isTool(m.message))) {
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
      try {
        await persist(rowsOf(o), next);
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
