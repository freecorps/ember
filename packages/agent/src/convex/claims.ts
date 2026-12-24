// The approved calls of a generation that goes on from decisions, as `@convex-dev/agent` 0.7.14 runs them: each is claimed
// before its tool runs, so that it runs once whatever becomes of the action, and its result is saved with its decision
// before the model is called.
import { EmberError } from "@freecorps/ember-server";
import type { ModelMessage, Tool, ToolExecutionOptions, ToolResultPart, ToolSet } from "ai";
import { createToolModelOutput } from "ai/internal";
import type { AgentComponent } from "./component.ts";
import type { WritesCtx } from "./client.ts";
import { marked, modelPart, storedMessage } from "./content.ts";
import { clean } from "./steps.ts";
import { yields } from "./tools.ts";
import type { MessageContentPart, ToolResultOutput } from "./validators.ts";

export const STARTED_ELSEWHERE = "This approved call was started by an earlier generation that saved no result, so it was not run again. It may have taken effect.";
export const SECOND_CALL = "An approval continuation's agent.start args run one AI SDK call: call agent.start again to run another";

/** The decided calls without a result, by their ids. */
export type Decided = {
  /** The message that asked. */
  requestId: string;
  calls: Map<string, { approvalId: string; /** The one with the decision. */ messageId: string; /** Its tool is not of a known type. */ dynamic: boolean }>;
};
type Run = { threadId: string; runId: string; pendingId: string };
type Answered = { kind: "run" } | { kind: "refused" } | { kind: "result"; part: object } | { stopped: string };
type Execute = (this: Tool, input: unknown, options: ToolExecutionOptions<never>) => unknown;

/** `messages`: the array the AI SDK is given. It runs the approved calls with that one, and the calls of a step with others. */
export function approvedCalls(ctx: WritesCtx, component: AgentComponent, run: Run, decided: Decided, messages: ModelMessage[]) {
  const { calls, requestId } = decided;
  const begun = new Set<string>();
  /** What each call gave, as the model reads it, until it is saved. */
  const ran = new Map<string, ToolResultPart>();
  /** What went wrong outside a tool: it fails the generation, and is no result of the call. */
  const failed = new Map<string, unknown>();

  /** The result the call has already; undefined: it is this generation's to run. */
  const claim = async (toolCallId: string): Promise<{ output: ToolResultOutput } | undefined> => {
    // A string: the AI SDK gives it to the model as it is, and an Error with its name first.
    if (begun.has(toolCallId)) throw SECOND_CALL;
    begun.add(toolCallId);
    const { approvalId, messageId } = calls.get(toolCallId)!;
    let r: Answered;
    try {
      r = (await ctx.runMutation(component.messages.claimApproval as never, { ...run, requestId, messageId, approvalId, toolCallId } as never)) as Answered;
      if ("stopped" in r) throw new Error(r.stopped);
    } catch (error) {
      failed.set(toolCallId, error);
      throw error;
    }
    if (r.kind === "run") return undefined;
    if (r.kind === "refused") throw STARTED_ELSEWHERE;
    const { output } = modelPart(r.part as never) as { output: ToolResultOutput };
    if (output.type === "error-text") throw output.value;
    return { output };
  };

  const claimed = (toolName: string, tool: Tool): Tool => {
    const execute = tool.execute as Execute | undefined;
    if (!execute) return tool;
    const keep = async (toolCallId: string, input: unknown, output: unknown, errorMode: "none" | "text") => {
      if (failed.has(toolCallId) || (errorMode === "text" && output === SECOND_CALL)) return;
      try {
        ran.set(toolCallId, { type: "tool-result", toolCallId, toolName, output: await createToolModelOutput({ toolCallId, input, output, tool, errorMode }) });
      } catch (error) {
        failed.set(toolCallId, error);
      }
    };
    /** A saved result, as the model read it: the tool's `toModelOutput` has made it already. */
    const saved = new Map<string, ToolResultOutput>();
    async function* go(this: Tool, input: unknown, options: ToolExecutionOptions<never>): AsyncGenerator<unknown> {
      const id = options.toolCallId;
      let last: unknown;
      try {
        const has = await claim(id);
        if (has) {
          if (tool.toModelOutput) saved.set(id, has.output);
          yield "value" in has.output ? has.output.value : undefined;
          return;
        }
        const result = await execute!.call(this, input, options);
        if (typeof (result as AsyncIterable<unknown> | null | undefined)?.[Symbol.asyncIterator] === "function") {
          for await (const x of result as AsyncIterable<unknown>) yield (last = x);
        } else yield (last = result);
      } catch (error) {
        await keep(id, input, error, "text");
        throw error;
      }
      await keep(id, input, last, "none");
    }
    const mine = (options: ToolExecutionOptions<never>) => (options.messages as ModelMessage[]) === messages && calls.has(options.toolCallId);
    const wrapped = yields(execute as never)
      ? async function* (this: Tool, input: unknown, options: ToolExecutionOptions<never>) {
          yield* (mine(options) ? go : execute).call(this, input, options) as AsyncIterable<unknown>;
        }
      : function (this: Tool, input: unknown, options: ToolExecutionOptions<never>) {
          if (!mine(options)) return execute.call(this, input, options);
          return (async () => {
            let last: unknown;
            for await (const x of go.call(this, input, options)) last = x;
            return last;
          })();
        };
    const convert = tool.toModelOutput as ((this: Tool, o: { toolCallId: string }) => unknown) | undefined;
    return {
      ...tool,
      execute: wrapped,
      ...(convert
        ? {
            toModelOutput(this: Tool, o: { toolCallId: string }) {
              const has = saved.get(o.toolCallId);
              saved.delete(o.toolCallId);
              return has ?? convert.call(this, o);
            },
          }
        : {}),
    } as unknown as Tool;
  };

  /** Saves what `response` says of these calls; what is left of it. Throws what went wrong outside them. */
  const save = async (response: readonly ModelMessage[]): Promise<ModelMessage[]> => {
    const results: ToolResultPart[] = [];
    const left = response.flatMap((m): ModelMessage[] => {
      if (m.role !== "tool") return [m];
      const content = m.content.filter((p) => {
        if (p.type !== "tool-result" || !calls.has(p.toolCallId)) return true;
        if (failed.has(p.toolCallId)) return false;
        if (p.output.type === "error-text" && p.output.value === SECOND_CALL) throw new Error(SECOND_CALL);
        results.push(p);
        ran.delete(p.toolCallId);
        return false;
      });
      return content.length ? [{ ...m, content }] : [];
    });
    if (results.length) {
      const args = results.map((p) => {
        const { approvalId, messageId, dynamic } = calls.get(p.toolCallId)!;
        const part = (storedMessage({ role: "tool", content: [p] }).content as MessageContentPart[])[0]!;
        return { approvalId, messageId, part: dynamic ? marked(part, { dynamic: true }) : part };
      });
      const { stopped } = (await ctx.runMutation(component.messages.answerApprovals as never, clean({ ...run, requestId, results: args }) as never)) as { stopped?: string };
      if (stopped !== undefined) throw new Error(stopped);
    }
    if (failed.size) throw [...failed.values()][0];
    return left;
  };
  const saves = new WeakMap<object, Promise<ModelMessage[]>>();
  return {
    tools: (tools: ToolSet): ToolSet => Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, claimed(name, t as Tool)])) as ToolSet,
    /** Before the first step: `save` of what the AI SDK did before it, once for each of its calls. */
    answer: (step: { responseMessages: readonly ModelMessage[] }): Promise<ModelMessage[]> => {
      const saving = saves.get(step) ?? save(step.responseMessages);
      saves.set(step, saving);
      return saving;
    },
    /** What `answer` was not called for: a caller of `agent.start` may give the AI SDK a `prepareStep` of its own. */
    answerRan: async () => {
      if (ran.size || failed.size) await save([{ role: "tool", content: [...ran.values()] }]);
    },
  };
}

/** Refuses `generate` of Convex's answers: it starts a durable turn, which this entry does not have. */
export function refuseGenerate({ generate }: { generate?: unknown }) {
  if (generate !== undefined) throw new EmberError("ValidationError", "agent: generate is not supported by @freecorps/ember-agent/convex: schedule the action that goes on with the messageId this returns");
}
