// The tools of `/convex`: `createTool` of `@convex-dev/agent` 0.7.14 over the AI SDK's `tool`. A tool reads the ctx of the
// generation that runs it from itself (`this.ctx`), where `withCtx` puts it.
import type { ActionCtx, FunctionReference } from "@freecorps/ember-server";
import { tool, type FlexibleSchema, type ModelMessage, type StopCondition, type Tool, type ToolExecutionOptions, type ToolSet } from "ai";
import { resolveToolApproval } from "ai/internal";
import type { ProviderOptions } from "./validators.ts";
import type { Agent } from "./agent.ts";

/** What the AI SDK carries through a call for its tools (`toolsContext`). */
export type Context = Record<string, unknown>;
type ModelOutput = Awaited<ReturnType<NonNullable<Tool["toModelOutput"]>>>;

export type ToolCtx = ActionCtx & { agent?: Agent; userId?: string; threadId?: string; promptMessageId?: string };

type Input<T> = [T] extends [never] ? unknown : T;
type Awaitable<T> = T | PromiseLike<T>;
type Execute<INPUT, OUTPUT, Ctx, TOOL_CONTEXT extends Context> = (
  ctx: Ctx,
  input: INPUT,
  /** `idempotencyKey` throws, as Convex's does in a generation that is not durable: a retry asks the model for new calls. */
  options: ToolExecutionOptions<TOOL_CONTEXT> & { idempotencyKey: () => Promise<string> },
) => AsyncIterable<OUTPUT> | PromiseLike<OUTPUT>;
type MutationArgs<INPUT, ARGS> = (input: INPUT, ids: { userId?: string; threadId?: string }) => NoInfer<ARGS>;
/** What answers a call: `execute`, one mutation, or neither (the app does). */
type Runs<INPUT, OUTPUT, Ctx, TOOL_CONTEXT extends Context, ARGS> =
  | { execute?: Execute<INPUT, OUTPUT, Ctx, TOOL_CONTEXT>; mutation?: never; mutationArgs?: never }
  | ({ /** The one mutation a call runs, whose return is the call's output. */ mutation: FunctionReference<"mutation", "public" | "internal", ARGS, OUTPUT>; execute?: never } & ([INPUT] extends [ARGS] ? { mutationArgs?: MutationArgs<INPUT, ARGS> } : { mutationArgs: MutationArgs<INPUT, ARGS> }));

export type ToolDefinition<INPUT, OUTPUT, Ctx extends ToolCtx, TOOL_CONTEXT extends Context, ARGS> = {
  description?: string | ((options: { context: NoInfer<TOOL_CONTEXT> }) => string);
  title?: string;
  providerOptions?: ProviderOptions;
  metadata?: Tool["metadata"];
  contextSchema?: FlexibleSchema<TOOL_CONTEXT>;
  inputSchema: FlexibleSchema<INPUT>;
  outputSchema?: FlexibleSchema<OUTPUT>;
  inputExamples?: Array<{ input: NoInfer<INPUT> }>;
  /** Whether a call waits for the user (`Agent.approveToolCall`). Asked again when the generation goes on: a throw then fails it before the tool runs. */
  needsApproval?: boolean | ((ctx: Ctx, input: Input<INPUT>, options: { toolCallId: string; messages: ModelMessage[]; context: TOOL_CONTEXT }) => Awaitable<boolean>);
  strict?: boolean;
  /** The ctx, for a tool made in an action and given to the AI SDK itself. */
  ctx?: Ctx;
  onInputStart?: (ctx: Ctx, options: ToolExecutionOptions<TOOL_CONTEXT>) => Awaitable<void>;
  onInputDelta?: (ctx: Ctx, options: { inputTextDelta: string } & ToolExecutionOptions<TOOL_CONTEXT>) => Awaitable<void>;
  onInputAvailable?: (ctx: Ctx, options: { input: Input<INPUT> } & ToolExecutionOptions<TOOL_CONTEXT>) => Awaitable<void>;
  toModelOutput?: (ctx: Ctx, options: { toolCallId: string; input: Input<INPUT>; output: [OUTPUT] extends [never] ? unknown : NoInfer<OUTPUT> }) => Awaitable<ModelOutput>;
} & Runs<INPUT, OUTPUT, Ctx, TOOL_CONTEXT, ARGS>;

const NO_CTX = "To use a Convex tool, you must either provide the ctx at definition time (dynamically in an action), or use the Agent to call it (which injects the ctx, userId and threadId)";
const noKey = async (): Promise<string> => {
  throw new Error("idempotencyKey needs a durable generation: a retry of a plain one asks the model for new calls");
};
const ACCEPTS_CTX = "__acceptsCtx";
type Bound = { ctx?: ToolCtx };
type AnyFn = (...args: never[]) => unknown;

/** Whether `execute` yields its outputs: known before it is called, as the AI SDK asks it. */
export const yields = (execute: AnyFn) => typeof (execute.prototype as { [Symbol.asyncIterator]?: unknown } | undefined)?.[Symbol.asyncIterator] === "function";

/**
 * A tool that is called with the action's ctx, `userId`, `threadId`, `promptMessageId` and the `agent` first: the AI SDK's
 * `tool`, in Convex's form.
 */
export function createTool<INPUT, OUTPUT, Ctx extends ToolCtx = ToolCtx, TOOL_CONTEXT extends Context = Context, ARGS = Record<string, unknown>>(def: ToolDefinition<INPUT, OUTPUT, Ctx, TOOL_CONTEXT, ARGS>): Tool<INPUT, OUTPUT, TOOL_CONTEXT> {
  const { ctx, execute, mutation, mutationArgs, needsApproval, ...rest } = def as unknown as Record<string, unknown> & { ctx?: Ctx; execute?: AnyFn; mutation?: FunctionReference<"mutation">; mutationArgs?: MutationArgs<unknown, unknown>; needsApproval?: unknown };
  for (const [old, now] of [["args", "inputSchema"], ["handler", "execute"]] as const) if (old in rest) throw new Error(`createTool: \`${old}\` was removed in @convex-dev/agent 0.6. Rename it to \`${now}\``);
  if (!rest.inputSchema) throw new Error("To use a Convex tool, you must provide an `inputSchema`");
  if (mutation && execute) throw new Error("A tool takes mutation or execute, not both");
  if (needsApproval && !mutation && !execute) throw new Error("A client tool (one without execute) cannot need approval. Ask the user in the client before the call's output is saved.");
  const run = mutation ? (c: Ctx, input: unknown) => c.runMutation(mutation, (mutationArgs ? mutationArgs(input, { ...(c.userId !== undefined ? { userId: c.userId } : {}), ...(c.threadId !== undefined ? { threadId: c.threadId } : {}) }) : input) as never) : execute;
  const withCtx = (f: AnyFn, needed = false) =>
    function (this: Bound, ...args: unknown[]) {
      if (needed && !this.ctx) throw new Error(NO_CTX);
      return f.call(this, ...([this.ctx, ...args] as never[]));
    };
  const out: Record<string, unknown> = { ...rest, type: "function", [ACCEPTS_CTX]: true, ctx };
  for (const k of ["onInputStart", "onInputDelta", "onInputAvailable", "toModelOutput"]) if (rest[k]) out[k] = withCtx(rest[k] as AnyFn);
  if (needsApproval) out.needsApproval = typeof needsApproval === "function" ? withCtx(needsApproval as AnyFn, true) : true;
  if (run) {
    const call = withCtx(run as AnyFn, true);
    const keyed = (options: object) => ({ ...options, idempotencyKey: noKey });
    out.execute = yields(run as AnyFn)
      ? async function* (this: Bound, input: unknown, options: object) {
          yield* call.call(this, input, keyed(options)) as AsyncIterable<unknown>;
        }
      : function (this: Bound, input: unknown, options: object) {
          return call.call(this, input, keyed(options));
        };
  }
  return tool(out as never) as unknown as Tool<INPUT, OUTPUT, TOOL_CONTEXT>;
}

/** `tools` with the ctx of a generation in those of `createTool`. */
export const withCtx = (tools: ToolSet | undefined, ctx: ToolCtx): ToolSet => Object.fromEntries(Object.entries(tools ?? {}).map(([name, t]) => [name, ACCEPTS_CTX in t ? ({ ...t, ctx } as unknown as ToolSet[string]) : t]));

type Asked = Omit<Parameters<typeof resolveToolApproval>[0], "toolApproval">;
/**
 * The `toolApproval` of a call: what `own`, or else the tool, says. The user is not asked for a tool of the app's
 * (`tools`), which has nothing to run. `waiting`: calls of a saved reply that ask as they did, whatever is said now.
 */
export function approvalPolicy(own: unknown, tools: ToolSet, waiting: ReadonlySet<string> = new Set()) {
  return async (asked: Asked) => {
    const { toolCall } = asked;
    if (waiting.has(toolCall.toolCallId)) return { type: "user-approval" as const };
    const status = await resolveToolApproval({ ...asked, toolApproval: own as never });
    const t = Object.hasOwn(tools, toolCall.toolName) ? tools[toolCall.toolName] : undefined;
    if (status.type === "user-approval" && !toolCall.providerExecuted && t && !t.execute) throw new Error(`The tool ${toolCall.toolName} has no execute, so a call to it can't wait for approval, as toolApproval asked. Ask the user in the client before calling addToolOutput.`);
    return status;
  };
}

/** Stops once the last step has a result of `toolName`: one that failed does not count, as it does in the AI SDK's `hasToolCall`. */
export function hasSuccessfulToolCall<TOOLS extends ToolSet = ToolSet, CONTEXT extends Context = Context>(toolName: string): StopCondition<TOOLS, CONTEXT> {
  return ({ steps }) => steps.at(-1)?.content.some((p) => p.type === "tool-result" && p.toolName === toolName) ?? false;
}
