// The `Agent` class of `@convex-dev/agent` 0.7.14, over the AI SDK's own calls: a generation's context, saves and end come
// from `generate.ts`. Threads and messages are the component's, as the standalone functions'.
import { EmberError, type PaginationOpts, type PaginationResult } from "@freecorps/ember-server";
import {
  generateObject,
  generateText,
  NoObjectGeneratedError,
  streamObject,
  streamText,
  type FlexibleSchema,
  type GenerateObjectResult,
  type GenerateTextResult,
  type InferSchema,
  type Instructions,
  type JSONValue,
  type ModelMessage,
  type Output as AIOutput,
  type PrepareStepFunction,
  type StepResult,
  type StopCondition,
  type StreamTextResult,
  type StreamTextTransform,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import type { Part, ToolCallApprovalDecision } from "./approvals.ts";
import { refuseGenerate } from "./claims.ts";
import { createThread, defined, getThreadMetadata, listMessages, saveMessage, saveMessages, updateThreadMetadata, type MessageMetadata, type Out, type ReadsCtx, type SaveMessageArgs, type SaveMessagesArgs, type ThreadPatch, type WritesCtx } from "./client.ts";
import type { AgentComponent } from "./component.ts";
import { storedMessage, type AnyMessage } from "./content.ts";
import { fetchContextMessages, type ContextOptions } from "./context.ts";
import { begin, errorToString, refuseOptions, savedRequest, Stopped, type ActionCtx, type AgentCallSettings, type AgentLanguageModel, type AgentPrompt, type CallArgs, type CallOptions, type Config, type Generation, type GenerationOutput, type GenerationOutputMetadata, type Kind, type Options } from "./generate.ts";
import { clean, modelName, objectMessage, providerName, stepMessages, type ModelOrMetadata } from "./steps.ts";
import type { Context, ToolCtx } from "./tools.ts";
import { chunked, deltaWriter, optionsOf, syncStreams, type StreamingOptions } from "./writer.ts";
import type { MessageDoc, MessageStatus, StreamArgs, StreamMessage, SyncStreamsReturnValue, ThreadDoc } from "./validators.ts";

type Whose = { userId?: string | null | undefined; threadId?: string | undefined };
/** `saveStreamDeltas`: clients see the answer while it is written (`syncStreams`), `true` with `DEFAULT_STREAMING_OPTIONS`. */
type StreamTextOptions = Options & { saveStreamDeltas?: boolean | StreamingOptions | undefined };
type ToolsOf<AgentTools extends ToolSet, TOOLS extends ToolSet | undefined> = TOOLS extends undefined ? AgentTools : Exclude<TOOLS, undefined>;
type AnyOutput = AIOutput.Output<unknown, unknown, unknown>;
type TextOutput = AIOutput.Output<string, string, never>;

type SdkArgs<F extends (args: never) => unknown> = Omit<Parameters<F>[0], "model" | "prompt" | "messages" | "system" | "instructions" | "onStepFinish" | "tools">;
export type TextArgs<AgentTools extends ToolSet, TOOLS extends ToolSet | undefined = undefined, OUTPUT extends AnyOutput = TextOutput, C extends Context = Context> = SdkArgs<typeof generateText<ToolsOf<AgentTools, TOOLS>, C, OUTPUT>> &
  AgentPrompt & { /** In place of the agent's. */ tools?: TOOLS; /** The name of `onStepEnd` before. */ onStepFinish?: Parameters<typeof generateText<ToolsOf<AgentTools, TOOLS>, C, OUTPUT>>[0]["onStepEnd"] };
export type StreamingTextArgs<AgentTools extends ToolSet, TOOLS extends ToolSet | undefined = undefined, OUTPUT extends AnyOutput = TextOutput, C extends Context = Context> = SdkArgs<typeof streamText<ToolsOf<AgentTools, TOOLS>, C, OUTPUT>> &
  AgentPrompt & { tools?: TOOLS; onStepFinish?: Parameters<typeof streamText<ToolsOf<AgentTools, TOOLS>, C, OUTPUT>>[0]["onStepEnd"] };

export type ObjectMode = "object" | "array" | "enum" | "no-schema";
type ModeOf<SCHEMA extends FlexibleSchema<unknown>> = InferSchema<SCHEMA> extends string ? "enum" : "object";
type ResultOf<SCHEMA extends FlexibleSchema<unknown>, MODE> = MODE extends "array" ? Array<InferSchema<SCHEMA>> : InferSchema<SCHEMA>;
type ObjectArgs<F extends (args: never) => unknown, SCHEMA, RESULT> = AgentPrompt & Omit<Parameters<F>[0], "model" | "prompt" | "messages" | "system" | "instructions"> & { schema?: SCHEMA; enum?: RESULT[] };
export type GenerateObjectArgs<SCHEMA extends FlexibleSchema<unknown> = FlexibleSchema<JSONValue>, MODE extends ObjectMode = ModeOf<SCHEMA>, RESULT = ResultOf<SCHEMA, MODE>> = ObjectArgs<typeof generateObject<SCHEMA, MODE, RESULT>, SCHEMA, RESULT>;
export type StreamObjectArgs<SCHEMA extends FlexibleSchema<unknown> = FlexibleSchema<JSONValue>, MODE extends ObjectMode = ModeOf<SCHEMA>, RESULT = ResultOf<SCHEMA, MODE>> = ObjectArgs<typeof streamObject<SCHEMA, MODE, RESULT>, SCHEMA, RESULT>;

type Meta = GenerationOutputMetadata;
type InThread = Required<GenerationOutputMetadata>;
/** A thread to generate in: the agent's calls, with its id and user already given. */
export interface Thread<AgentTools extends ToolSet> {
  threadId: string;
  getMetadata(): Promise<ThreadDoc>;
  updateMetadata(patch: ThreadPatch): Promise<ThreadDoc>;
  generateText<TOOLS extends ToolSet | undefined = undefined, OUTPUT extends AnyOutput = TextOutput, C extends Context = Context>(args: TextArgs<AgentTools, TOOLS, OUTPUT, C>, options?: Options): Promise<GenerateTextResult<ToolsOf<AgentTools, TOOLS>, C, OUTPUT> & InThread>;
  streamText<TOOLS extends ToolSet | undefined = undefined, OUTPUT extends AnyOutput = TextOutput, C extends Context = Context>(args: StreamingTextArgs<AgentTools, TOOLS, OUTPUT, C>, options?: StreamTextOptions): Promise<StreamTextResult<ToolsOf<AgentTools, TOOLS>, C, OUTPUT> & InThread>;
  generateObject<SCHEMA extends FlexibleSchema<unknown> = FlexibleSchema<JSONValue>, MODE extends ObjectMode = ModeOf<SCHEMA>, RESULT = ResultOf<SCHEMA, MODE>>(args: GenerateObjectArgs<SCHEMA, MODE, RESULT>, options?: Options): Promise<GenerateObjectResult<RESULT> & InThread>;
  streamObject<SCHEMA extends FlexibleSchema<unknown> = FlexibleSchema<JSONValue>, MODE extends ObjectMode = ModeOf<SCHEMA>, RESULT = ResultOf<SCHEMA, MODE>>(args: StreamObjectArgs<SCHEMA, MODE, RESULT>, options?: Options): Promise<ReturnType<typeof streamObject<SCHEMA, MODE, RESULT>> & InThread>;
}

export interface AgentOptions<AgentTools extends ToolSet = ToolSet, CustomCtx extends object = object> extends Config {
  /** Kept with its messages, and what tells its replies from another agent's. */
  name: string;
  languageModel: AgentLanguageModel;
  instructions?: Instructions;
  tools?: AgentTools;
  stopWhen?: StopCondition<NoInfer<AgentTools>> | Array<StopCondition<NoInfer<AgentTools>>>;
  /** The AI SDK's `prepareStep`, with the ctx of a tool first; a call's own comes in its place. */
  prepareStep?(ctx: ToolCtx & CustomCtx, step: Parameters<PrepareStepFunction<NoInfer<AgentTools>>>[0]): ReturnType<PrepareStepFunction<NoInfer<AgentTools>>>;
}

/** `over` on `base`, field by field: an undefined one keeps the base's. */
const merged = <T extends object>(base: T | undefined, over: T | undefined): T | undefined => (over ? ({ ...base, ...(defined(over) as object) } as T) : base);
const optionsOver = (agent: Config, call: Options & Whose = {}): Config & Whose => {
  const contextOptions = merged(agent.contextOptions, call.contextOptions);
  const searchOptions = merged(agent.contextOptions?.searchOptions, call.contextOptions?.searchOptions);
  return { ...merged<object>(agent, call), contextOptions: contextOptions && { ...contextOptions, ...(searchOptions ? { searchOptions } : {}) }, storageOptions: merged(agent.storageOptions, call.storageOptions) };
};

/** The hooks of the AI SDK's calls, as this file wraps them. */
type Hooks = { prepareStep?: CallArgs["prepareStep"]; onStepEnd?: (step: unknown) => unknown; onStepFinish?: (step: unknown) => unknown; onEnd?: (event: unknown) => unknown; onFinish?: (event: unknown) => unknown; onAbort?: (event: unknown) => unknown; onError?: (event: { error: unknown }) => unknown };
const metaOf = (g: Generation): Meta => ({ ...(g.promptMessageId !== undefined ? { promptMessageId: g.promptMessageId, messageId: g.promptMessageId } : {}), order: g.order, savedMessages: g.getSavedMessages() });
/** The hooks every text generation has: the step before one is saved as it starts. */
const textHooks = (g: Generation, given: Hooks, stepError: () => string | undefined = () => undefined) => ({
  prepareStep: async (step: Parameters<NonNullable<CallArgs["prepareStep"]>>[0]) => {
    await g.beforeStep(step);
    const chosen = await g.args.prepareStep(step);
    g.updateModel((chosen?.model ?? step.model) as ModelOrMetadata);
    return chosen;
  },
  onStepEnd: async (step: StepResult<ToolSet, Context>) => {
    await g.endStep(step, stepError());
    await (given.onStepEnd ?? given.onStepFinish)?.(step);
  },
});

/**
 * An agent: a model, its instructions and its tools, with the thread's messages for its context and its answers saved in it.
 *
 *   const agent = new Agent(components.agent, { name: "Support", languageModel: openai.chat("gpt-5"), instructions: "..." });
 *   await agent.generateText(ctx, { threadId }, { promptMessageId }); // in an action
 */
export class Agent<CustomCtx extends object = object, AgentTools extends ToolSet = ToolSet> {
  constructor(
    public component: AgentComponent,
    public options: AgentOptions<AgentTools, CustomCtx>,
  ) {
    refuseOptions(options);
  }

  // ----------------------------------------------------------------------------------------------------- threads

  /** Creates a thread; in an action, with the calls to generate in it. */
  createThread(ctx: ActionCtx & CustomCtx & { db?: never }, args?: { userId?: string | null | undefined; title?: string | undefined; summary?: string | undefined }): Promise<{ threadId: string; thread: Thread<AgentTools> }>;
  createThread<Ctx extends WritesCtx & { db: object }>(ctx: Ctx, args?: { userId?: string | null | undefined; title?: string | undefined; summary?: string | undefined }): { threadId: string };
  createThread(ctx: WritesCtx, args: { userId?: string | null | undefined; title?: string | undefined; summary?: string | undefined } = {}): unknown {
    const made: unknown = createThread(ctx, this.component, args);
    if (typeof made === "string") return { threadId: made };
    return (made as Promise<string>).then(async (threadId) => ({ threadId, ...(await this.continueThread(ctx as unknown as ActionCtx & CustomCtx, { threadId, userId: args.userId })) }));
  }
  /** The calls to generate in a thread. */
  async continueThread(ctx: ActionCtx & CustomCtx, args: { threadId: string; userId?: string | null | undefined }): Promise<{ thread: Thread<AgentTools> }> {
    const { threadId } = args;
    return {
      thread: {
        threadId,
        getMetadata: () => getThreadMetadata(ctx as ReadsCtx, this.component, { threadId }),
        updateMetadata: (patch: ThreadPatch) => updateThreadMetadata(ctx as unknown as WritesCtx, this.component, { threadId, patch }),
        generateText: this.generateText.bind(this, ctx, args),
        streamText: this.streamText.bind(this, ctx, args),
        generateObject: this.generateObject.bind(this, ctx, args),
        streamObject: this.streamObject.bind(this, ctx, args),
      } as unknown as Thread<AgentTools>,
    };
  }
  getThreadMetadata<Ctx extends ReadsCtx>(ctx: Ctx, args: { threadId: string }): Out<Ctx, ThreadDoc> {
    return getThreadMetadata(ctx, this.component, args);
  }
  updateThreadMetadata<Ctx extends WritesCtx>(ctx: Ctx, args: { threadId: string; patch: ThreadPatch }): Out<Ctx, ThreadDoc> {
    return updateThreadMetadata(ctx, this.component, args);
  }
  /** Deletes a thread and all it holds, `pageSize` messages at a time: the first here, the rest scheduled. */
  deleteThreadAsync<Ctx extends WritesCtx>(ctx: Ctx, args: { threadId: string; pageSize?: number | undefined }): Out<Ctx, { isDone: boolean }> {
    return this.write(ctx, this.component.threads.deleteAllForThreadIdAsync, { threadId: args.threadId, limit: args.pageSize });
  }

  // -------------------------------------------------------------------------------------------------- generations

  private begin(ctx: ActionCtx, args: object, options: Options & Whose, kind: Kind): Promise<Generation> {
    const a = args as CallArgs;
    const { name, instructions, tools, stopWhen, prepareStep, ...config } = this.options;
    const call = { ...a, tools: a.tools ?? tools, instructions: a.instructions ?? a.system ?? instructions, stopWhen: a.stopWhen ?? stopWhen } as CallArgs;
    return begin(ctx, this.component, call, { ...optionsOver(config, options), agentName: name, agent: this as unknown as Agent, agentPrepareStep: prepareStep as CallOptions["agentPrepareStep"] }, kind);
  }

  /**
   * The args for a call of the AI SDK you make yourself, and what saves its steps (`save`) and ends it (`fail`). It always
   * generates: a reply it made to the same `promptMessageId` is replaced.
   */
  async start<const T extends object, TOOLS extends ToolSet | undefined = undefined>(ctx: ActionCtx & CustomCtx, args: T & AgentPrompt & { tools?: TOOLS; abortSignal?: AbortSignal | undefined }, options: Options & Whose = {}): Promise<Started<T, ToolsOf<AgentTools, TOOLS>>> {
    return started<T, ToolsOf<AgentTools, TOOLS>>(await this.begin(ctx, args, options, "start"));
  }

  /** The AI SDK's `generateText`, with the thread's messages before the prompt, and the prompt and each step saved. */
  async generateText<TOOLS extends ToolSet | undefined = undefined, OUTPUT extends AnyOutput = TextOutput, C extends Context = Context>(ctx: ActionCtx & CustomCtx, thread: Whose, args: TextArgs<AgentTools, TOOLS, OUTPUT, C>, options?: Options): Promise<GenerateTextResult<ToolsOf<AgentTools, TOOLS>, C, OUTPUT> & Meta> {
    const given = args as Hooks;
    const g = await this.begin(ctx, args, { ...thread, ...options }, "generateText");
    try {
      const result = await generateText({
        ...(g.args as object),
        ...textHooks(g, given),
        onEnd: async (event: unknown) => {
          await g.end();
          await (given.onEnd ?? given.onFinish)?.(event);
        },
      } as unknown as Parameters<typeof generateText>[0]);
      await g.end();
      return Object.assign(result, metaOf(g)) as unknown as GenerateTextResult<ToolsOf<AgentTools, TOOLS>, C, OUTPUT> & Meta;
    } catch (error) {
      await g.fail(error);
      throw error;
    }
  }

  /**
   * The AI SDK's `streamText`, as `generateText`. The answer is saved whoever reads the stream; an action has to wait for its
   * end (`await result.consumeStream()`). With `saveStreamDeltas` in a thread, clients see it while it is written, and the
   * call returns at its end, unless `returnImmediately`.
   */
  async streamText<TOOLS extends ToolSet | undefined = undefined, OUTPUT extends AnyOutput = TextOutput, C extends Context = Context>(ctx: ActionCtx & CustomCtx, thread: Whose, args: StreamingTextArgs<AgentTools, TOOLS, OUTPUT, C>, options?: StreamTextOptions): Promise<StreamTextResult<ToolsOf<AgentTools, TOOLS>, C, OUTPUT> & Meta> {
    const given = args as Hooks & { experimental_transform?: StreamTextTransform<ToolSet> | Array<StreamTextTransform<ToolSet>>; output?: unknown; abortSignal?: AbortSignal };
    const g = await this.begin(ctx, args, { ...thread, ...options }, "streamText");
    const streaming = optionsOf(thread.threadId === undefined ? undefined : options?.saveStreamDeltas);
    // The stream ended elsewhere, or could not be written: the model is stopped, and the generation fails with that.
    const cut = new AbortController();
    const why = () => (cut.signal.aborted ? cut.signal.reason : given.abortSignal?.reason) as unknown;
    const writer = streaming && g.streamId ? deltaWriter(ctx as never, this.component, { streamId: g.streamId, throttleMs: streaming.throttleMs, sendSources: streaming.sendSources, tools: (g.args.tools ?? {}) as ToolSet, stop: (error) => cut.abort(error) }) : undefined;
    if (writer) g.onFlush(writer.flush);
    let failure: { error: unknown } | undefined; // an error part: of the last step, as none comes after one that failed (`stopWhen`)
    let stepError: string | undefined;
    let finished = false;
    let stopped = false;
    let aborted: { event: unknown } | undefined;
    const finish = async () => {
      finished = true;
      await (stepError === undefined ? g.end() : g.fail(failure?.error ?? stepError));
    };
    const transforms = [given.experimental_transform ?? [], streaming ? chunked(streaming.chunking) : []].flat().map((t): StreamTextTransform<ToolSet> => (o) => t({ ...o, stopStream: () => ((stopped = true), o.stopStream()) }));
    // The generation ends where its stream does, before the result resolves. One that ends without `finish` was aborted, or
    // cut off by an error or by a transform.
    const last: StreamTextTransform<ToolSet> = () =>
      new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
        async transform(part, controller) {
          savedRequest(part as unknown as Part, g.requests);
          if (part.type === "error") failure = { error: part.error };
          if (part.type === "finish-step") stepError = failure ? errorToString(failure.error) : part.finishReason === "error" ? "The generation failed" : undefined;
          writer?.add(part);
          if (part.type === "finish") await finish();
          controller.enqueue(part);
        },
        async flush() {
          if (aborted) {
            await g.fail(why() ?? "streamText aborted");
            await Promise.resolve(given.onAbort?.(aborted.event)).catch(() => {});
          } else if (!finished && (failure || stopped)) {
            finished = true;
            await g.fail(failure?.error ?? "The generation stopped before its step ended").catch((e: unknown) => {
              if (e !== failure?.error) throw e;
            });
          }
        },
      });
    const result = streamText({
      ...(g.args as object),
      ...textHooks(g, given, () => stepError),
      ...(writer ? { abortSignal: AbortSignal.any([cut.signal, ...(given.abortSignal ? [given.abortSignal] : [])]) } : {}),
      experimental_transform: [...transforms, last],
      onAbort: (event: unknown) => void (aborted = { event }),
      onEnd: async (event: unknown) => {
        await g.end();
        await (given.onEnd ?? given.onFinish)?.(event);
      },
    } as unknown as Parameters<typeof streamText>[0]);
    if (given.output !== undefined) {
      // Checked by the AI SDK once the answer is saved: one that does not parse is no answer.
      const output = Promise.resolve(result.output).catch(async (error: unknown) => {
        if (NoObjectGeneratedError.isInstance(error)) await g.fail(error);
        throw error;
      });
      output.catch(() => {});
      Object.defineProperty(result, "output", { get: () => output });
    }
    // To its end, whoever reads it.
    let broken: { error: unknown } | undefined;
    const done = Promise.resolve(result.consumeStream({ onError: (error) => void (broken ??= { error }) }))
      .then(() => (broken ? g.fail(broken.error) : g.end()))
      .finally(() => writer?.close());
    done.catch(() => {});
    if (streaming && !streaming.returnImmediately) {
      // One that was ended elsewhere stays as that left it: the caller sees it no other way than when a delta finds it so.
      const error = await done.then(
        () => broken?.error,
        (e: unknown) => e,
      );
      if (error !== undefined && !(error instanceof Stopped)) throw error;
    }
    return Object.assign(result, metaOf(g)) as unknown as StreamTextResult<ToolsOf<AgentTools, TOOLS>, C, OUTPUT> & Meta;
  }

  /** The AI SDK's `generateObject`: the object is saved as its JSON. Deprecated there: `generateText` with an `output`. */
  async generateObject<SCHEMA extends FlexibleSchema<unknown> = FlexibleSchema<JSONValue>, MODE extends ObjectMode = ModeOf<SCHEMA>, RESULT = ResultOf<SCHEMA, MODE>>(ctx: ActionCtx & CustomCtx, thread: Whose, args: GenerateObjectArgs<SCHEMA, MODE, RESULT>, options?: Options): Promise<GenerateObjectResult<RESULT> & Meta> {
    const g = await this.begin(ctx, args, { ...thread, ...options }, "generateObject");
    try {
      const result = (await generateObject(objectArgs(g))) as unknown as GenerateObjectResult<RESULT>;
      await g.save({ object: result });
      return Object.assign(result, metaOf(g));
    } catch (error) {
      await g.fail(error);
      throw error;
    }
  }

  /** The AI SDK's `streamObject`, as `generateObject`. Nothing runs until its stream is read, as in the AI SDK:
   * an action reads it, and then waits for its `object`. */
  async streamObject<SCHEMA extends FlexibleSchema<unknown> = FlexibleSchema<JSONValue>, MODE extends ObjectMode = ModeOf<SCHEMA>, RESULT = ResultOf<SCHEMA, MODE>>(ctx: ActionCtx & CustomCtx, thread: Whose, args: StreamObjectArgs<SCHEMA, MODE, RESULT>, options?: Options): Promise<ReturnType<typeof streamObject<SCHEMA, MODE, RESULT>> & Meta> {
    const given = args as Hooks;
    const g = await this.begin(ctx, args, { ...thread, ...options }, "streamObject");
    type Event = { object: unknown; error: unknown } & Pick<GenerateObjectResult<unknown>, "usage" | "warnings" | "response" | "providerMetadata">;
    let saved: () => void;
    let unsaved: (error: unknown) => void;
    const end = new Promise<void>((resolve, reject) => ([saved, unsaved] = [resolve, reject]));
    end.catch(() => {});
    const failed = async (error: unknown) => {
      await g.fail(error).catch(() => {});
      unsaved(error);
    };
    const stream = streamObject({
      ...objectArgs(g),
      onError: async (event: { error: unknown }) => {
        await failed(event.error);
        await given.onError?.(event);
      },
      onFinish: async (event: Event) => {
        const { object, error, usage, warnings, response, providerMetadata } = event;
        try {
          if (error !== undefined) throw error;
          await g.save({ object: { object, finishReason: "stop", usage, warnings, request: await stream.request, response, providerMetadata } as unknown as GenerateObjectResult<unknown> });
          saved();
        } catch (e) {
          await failed(e); // the AI SDK drops what this hook throws
        }
        await given.onFinish?.(event);
      },
    } as unknown as Parameters<typeof streamObject>[0]);
    // Whoever waits for the object waits for its save.
    const object = Promise.resolve(stream.object).then(async (x) => (await end, x), async (error: unknown) => (await failed(error), Promise.reject(error)));
    object.catch(() => {});
    Object.defineProperty(stream, "object", { value: object });
    return Object.assign(stream, metaOf(g)) as unknown as ReturnType<typeof streamObject<SCHEMA, MODE, RESULT>> & Meta;
  }

  // ----------------------------------------------------------------------------------------------------- messages

  /** Saves one message as the agent's: a `prompt` of the user, or any. */
  saveMessage<Ctx extends WritesCtx>(ctx: Ctx, args: SaveMessageArgs & { skipEmbeddings?: boolean | undefined }): Out<Ctx, { messageId: string; message: MessageDoc; repeated: boolean }> {
    return saveMessage(ctx, this.component, { agentName: this.options.name, ...args });
  }
  saveMessages<Ctx extends WritesCtx>(ctx: Ctx, args: SaveMessagesArgs & { skipEmbeddings?: boolean | undefined }): Out<Ctx, { messages: MessageDoc[]; repeated: boolean }> {
    return saveMessages(ctx, this.component, { agentName: this.options.name, ...args });
  }
  listMessages<Ctx extends ReadsCtx>(ctx: Ctx, args: { threadId: string; paginationOpts: PaginationOpts; excludeToolMessages?: boolean | undefined; statuses?: MessageStatus[] | undefined }): Out<Ctx, PaginationResult<MessageDoc>> {
    return listMessages(ctx, this.component, args);
  }
  /** What the hooks ask with `streamArgs`, for the app's query to return as `streams`. */
  syncStreams<Ctx extends ReadsCtx>(ctx: Ctx, args: { threadId: string; streamArgs?: StreamArgs | undefined; includeStatuses?: StreamMessage["status"][] | undefined }): Out<Ctx, SyncStreamsReturnValue | undefined> {
    return syncStreams(ctx, this.component, args);
  }
  /** The messages a generation would be given, before its prompt. In an action. */
  fetchContextMessages(ctx: ActionCtx, args: { userId: string | undefined; threadId: string | undefined; searchText?: string | undefined; targetMessageId?: string | undefined; messages?: AnyMessage[] | undefined; upToAndIncludingMessageId?: string | undefined; contextOptions: ContextOptions | undefined }): Promise<MessageDoc[]> {
    return fetchContextMessages(ctx, this.component, { ...args, contextOptions: optionsOver(this.options, { contextOptions: args.contextOptions }).contextOptions });
  }
  /** Saves a step you generated yourself, after the message it answers. */
  async saveStep<TOOLS extends ToolSet>(ctx: ActionCtx, args: { userId?: string | undefined; threadId: string; promptMessageId: string; step: StepResult<TOOLS>; model?: string | undefined; provider?: string | undefined }): Promise<{ messages: MessageDoc[] }> {
    return this.add(ctx, args, stepMessages(args.step as unknown as StepResult<ToolSet, Context>, this.by(args)));
  }
  async saveObject(ctx: ActionCtx, args: { userId: string | undefined; threadId: string; promptMessageId: string; model: string | undefined; provider: string | undefined; result: GenerateObjectResult<unknown>; metadata?: MessageMetadata | undefined }): Promise<{ messages: MessageDoc[] }> {
    return this.add(ctx, args, [objectMessage(args.result, this.by({ model: args.model ?? args.metadata?.model, provider: args.provider ?? args.metadata?.provider }))]);
  }

  // ---------------------------------------------------------------------------------------- approvals and outputs

  /**
   * Approves a tool call that waits for the user, in a mutation. The generation goes on when the app calls the agent with
   * the `messageId` this returns as its `promptMessageId`, once each request of the step has its decision. Whoever may
   * call this may make the tool run: check the thread's user first.
   */
  approveToolCall<Ctx extends WritesCtx>(ctx: Ctx, args: Answer): Out<Ctx, { messageId: string }> {
    return this.decide(ctx, args, true);
  }
  /** Denies one: the model is told, with the `reason`. */
  denyToolCall<Ctx extends WritesCtx>(ctx: Ctx, args: Answer): Out<Ctx, { messageId: string }> {
    return this.decide(ctx, args, false);
  }
  /** Decides several calls of one step: all, or none. */
  respondToToolCallApprovals<Ctx extends WritesCtx>(ctx: Ctx, args: { threadId: string; decisions: ToolCallApprovalDecision[]; /** Refused. */ generate?: undefined }): Out<Ctx, { messageId: string }> {
    refuseGenerate(args);
    return this.write(ctx, this.component.messages.respondToToolCallApprovals, { threadId: args.threadId, agentName: this.options.name, decisions: args.decisions.map((d) => defined(d)) });
  }
  /**
   * Saves the output of a call the app answers itself (a tool without `execute`), in a mutation. The generation goes on
   * with the `messageId` this returns, once every such call of the step has its output. `tools`: the ones the generation
   * was given, when they were not the agent's.
   */
  addToolOutput<Ctx extends WritesCtx>(ctx: Ctx, args: { threadId: string; tool: string; toolCallId: string; tools?: ToolSet | undefined; /** Refused. */ generate?: undefined } & ({ state?: "output-available" | undefined; output: unknown; errorText?: undefined } | { state: "output-error"; errorText: string; output?: undefined })): Out<Ctx, { messageId: string }> {
    refuseGenerate(args);
    const { threadId, tool, toolCallId } = args;
    const tools: ToolSet = args.tools ?? this.options.tools ?? {};
    if (!Object.hasOwn(tools, tool)) throw new EmberError("ValidationError", `agent: Tool ${tool} is not in ${args.tools ? "the tools passed" : "the agent's tools"}`);
    if (tools[tool]!.execute) throw new EmberError("ValidationError", `agent: Tool ${tool} is not a client tool: it has execute`);
    const output = args.state === "output-error" ? { type: "error-text", value: args.errorText } : typeof args.output === "string" ? { type: "text", value: args.output } : { type: "json", value: clean(args.output ?? null) };
    return this.write(ctx, this.component.messages.respondToToolCallApprovals, { threadId, agentName: this.options.name, decisions: [], outputs: [{ toolCallId, toolName: tool, output }] });
  }
  private decide<Ctx extends WritesCtx>(ctx: Ctx, { threadId, approvalId, reason, generate }: Answer, approved: boolean): Out<Ctx, { messageId: string }> {
    return this.respondToToolCallApprovals(ctx, { threadId, decisions: [{ approvalId, approved, reason }], generate });
  }

  /** Ends a pending message. One that ended keeps its end. */
  finalizeMessage<Ctx extends WritesCtx>(ctx: Ctx, args: { messageId: string; result: { status: "failed"; error: string } | { status: "success" } }): Out<Ctx, null> {
    return this.write(ctx, this.component.messages.finalizeMessage, args);
  }
  updateMessage<Ctx extends WritesCtx>(ctx: Ctx, args: { messageId: string; patch: { message: AnyMessage; status: "success" | "error"; error?: string | undefined; reasoning?: string | undefined; reasoningDetails?: MessageDoc["reasoningDetails"] } }): Out<Ctx, MessageDoc> {
    const { message, status, ...rest } = args.patch;
    return this.write(ctx, this.component.messages.updateMessage, { messageId: args.messageId, patch: defined({ ...rest, message: storedMessage(message), status: status === "success" ? "success" : "failed" }) });
  }
  deleteMessage<Ctx extends WritesCtx>(ctx: Ctx, args: { messageId: string }): Out<Ctx, string[]> {
    return this.deleteMessages(ctx, { messageIds: [args.messageId] });
  }
  deleteMessages<Ctx extends WritesCtx>(ctx: Ctx, args: { messageIds: string[] }): Out<Ctx, string[]> {
    return this.write(ctx, this.component.messages.deleteByIds, { messageIds: args.messageIds });
  }
  /** From (startOrder, startStepOrder) to before (endOrder, endStepOrder). `isDone` false: call it again from the last ones it answers. */
  deleteMessageRange<Ctx extends WritesCtx>(ctx: Ctx, args: { threadId: string; startOrder: number; startStepOrder?: number | undefined; endOrder: number; endStepOrder?: number | undefined }): Out<Ctx, { isDone: boolean; lastOrder?: number; lastStepOrder?: number }> {
    return this.write(ctx, this.component.messages.deleteByOrder, args);
  }

  private write<Ctx extends WritesCtx, R>(ctx: Ctx, ref: unknown, args: object): Out<Ctx, R> {
    return (ctx as WritesCtx).runMutation(ref as never, defined(args)) as Out<Ctx, R>;
  }
  private by(args: { model?: string | undefined; provider?: string | undefined }): ModelOrMetadata {
    const { languageModel } = this.options;
    return { model: args.model ?? modelName(languageModel), provider: args.provider ?? providerName(languageModel) };
  }
  private add(ctx: ActionCtx, { threadId, userId, promptMessageId }: { threadId: string; userId?: string | undefined; promptMessageId: string }, messages: object[]) {
    return (ctx as unknown as WritesCtx).runMutation(this.component.messages.addMessages as never, defined({ threadId, userId, promptMessageId, agentName: this.options.name, messages: clean(messages) })) as Promise<{ messages: MessageDoc[] }>;
  }
}

type Answer = { threadId: string; approvalId: string; reason?: string | undefined; /** Refused: it is of Convex's durable turns. */ generate?: undefined };

/** An object call takes no tools, no steps, and no `include`d messages. */
function objectArgs(g: Generation): Parameters<typeof generateObject>[0] {
  const { tools: _, stopWhen: _s, prepareStep: _p, toolApproval: _t, enum: values, ...rest } = g.args as Record<string, unknown>;
  return { ...rest, ...(values !== undefined ? { enum: values } : {}) } as unknown as Parameters<typeof generateObject>[0];
}

/** What `start` gives: the args for the AI SDK's call, and what saves its steps and ends it. */
export type Started<T extends object, TOOLS extends ToolSet> = {
  args: Omit<T, "model" | "prompt" | "messages" | "tools" | "system" | "instructions" | "abortSignal"> & { model: Exclude<AgentLanguageModel, string>; messages: ModelMessage[]; instructions?: Instructions; tools?: TOOLS; prompt?: never } & AgentCallSettings;
  order: number;
  stepOrder: number;
  userId: string | undefined;
  promptMessageId: string | undefined;
  /** The model of the steps to come, if it is another: kept with each. */
  updateModel(model: ModelOrMetadata | undefined): void;
  /** Saves a step, or an object. `createPendingMessage`: another step comes, and its row is opened. */
  save<S extends ToolSet, C extends Context>(toSave: { step: StepResult<S, C>; responseMessages?: ModelMessage[] } | { object: GenerateObjectResult<unknown> }, createPendingMessage?: boolean): Promise<void>;
  /** Ends it, failed. */
  fail(reason: unknown): Promise<void>;
  getSavedMessages(): MessageDoc[];
};
const started = <T extends object, TOOLS extends ToolSet>(g: Generation): Started<T, TOOLS> => ({
  args: g.args as unknown as Started<T, TOOLS>["args"],
  order: g.order,
  stepOrder: g.stepOrder,
  userId: g.userId,
  promptMessageId: g.promptMessageId,
  updateModel: g.updateModel,
  save: (toSave, createPendingMessage) => g.save(toSave as unknown as GenerationOutput, createPendingMessage),
  fail: g.fail,
  getSavedMessages: g.getSavedMessages,
});

/** `Agent.start`, without an agent. */
export async function startGeneration<const T extends object, TOOLS extends ToolSet = ToolSet>(ctx: ActionCtx, component: AgentComponent, args: T & AgentPrompt & { tools?: TOOLS; abortSignal?: AbortSignal | undefined }, options: Config & Whose & { agentName: string }): Promise<Started<T, TOOLS>> {
  return started<T, TOOLS>(await begin(ctx, component, args as CallArgs, options, "start"));
}
