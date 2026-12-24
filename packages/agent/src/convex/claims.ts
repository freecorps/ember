// The approved calls of a generation that goes on from decisions, as `@convex-dev/agent` 0.7.14 runs them: each is claimed
// before its tool runs, so that it runs once whatever becomes of the action, and its result is saved as soon as there is
// one, before the model is called.
import { EmberError } from "@freecorps/ember-server";
import type { ModelMessage, Tool, ToolExecutionOptions, ToolResultPart, ToolSet } from "ai";
import { createToolModelOutput } from "ai/internal";
import type { AgentComponent } from "./component.ts";
import type { WritesCtx } from "./client.ts";
import { partsOf } from "./approvals.ts";
import { marked, modelPart, storedMessage } from "./content.ts";
import { clean, errorToString } from "./steps.ts";
import { yields } from "./tools.ts";
import type { MessageContentPart, ToolResultOutput } from "./validators.ts";

export const STARTED_ELSEWHERE = "This approved call was started by an earlier generation that saved no result, so it was not run again. It may have taken effect.";
export const SECOND_CALL = "An approval continuation's agent.start args run one AI SDK call: call agent.start again to run another";

export const TWICE = "The model used the id of this call for another call of the same step, so neither was run. Call the tool again, once for each.";
const STOPPED = "This approved call was stopped before it ended. It may have taken effect.";
const isTooLarge = (e: unknown) => (e as { code?: unknown } | null)?.code === "DocumentTooLarge";
/** In place of a result that no message can hold. */
const unsaved = (error: unknown) => (isTooLarge(error) ? "This approved call ran, and its result was too large to be saved. It is not run again." : `This approved call ran, and its result could not be saved: ${errorToString(error)}. It is not run again.`);

/** The decided calls without a result, by their ids. */
export type Decided = {
  /** The message that asked. */
  requestId: string;
  calls: Map<string, { approvalId: string; /** The one with the decision. */ messageId: string; /** Its tool is not of a known type. */ dynamic: boolean; /** The provider runs it, and there is nothing to claim. */ byProvider: boolean; /** The step asked for two calls with this id. */ twice: boolean }>;
};
type Run = { threadId: string; runId: string; pendingId: string };
type Claimed = { kind: "run" } | { kind: "refused" } | { kind: "result"; part: object } | { stopped: string };
type Execute = (this: Tool, input: unknown, options: ToolExecutionOptions<never>) => unknown;

/**
 * Whether the AI SDK runs `toolCallId` for a decision, and not for a step: it does so for what the last message says
 * yes to, with the messages it was given, which may be a copy of the ones this package made.
 */
function isDecided(messages: readonly ModelMessage[], toolCallId: string): boolean {
  const last = messages.at(-1);
  if (last?.role !== "tool") return false;
  const yes = new Set(partsOf(last).flatMap((p) => (p.type === "tool-approval-response" && p.approved ? [p.approvalId] : [])));
  return yes.size > 0 && messages.some((m) => partsOf(m).some((p) => p.type === "tool-approval-request" && p.toolCallId === toolCallId && yes.has(p.approvalId)));
}

export function approvedCalls(ctx: WritesCtx, component: AgentComponent, run: Run, decided: Decided) {
  const { calls, requestId } = decided;
  const begun = new Set<string>();
  /** The calls whose result is saved, or is being saved: what the AI SDK says of them later is not. */
  const kept = new Set<string>();
  /** What went wrong outside a tool: it fails the generation, and is no result of the call. */
  const failed = new Map<string, unknown>();
  const saving = new Set<Promise<void>>();

  /** Saves the result of one call, alone, so that no other one is lost with it. */
  const save = async (part: ToolResultPart) => {
    const { toolCallId, toolName } = part;
    const { approvalId, messageId, dynamic } = calls.get(toolCallId)!;
    const answer = async (p: ToolResultPart) => {
      const stored = (storedMessage({ role: "tool", content: [p] }).content as MessageContentPart[])[0]!;
      const { stopped } = (await ctx.runMutation(component.messages.answerApproval as never, clean({ ...run, requestId, approvalId, messageId, part: dynamic ? marked(stored, { dynamic: true }) : stored }) as never)) as { stopped?: string };
      if (stopped !== undefined) failed.set(toolCallId, new Error(stopped));
    };
    const saved = answer(part)
      .catch((error: unknown) => (isTooLarge(error) ? Promise.reject(error) : answer(part)))
      // Written after all, its answer lost: that one stays.
      .catch((error: unknown) => answer({ type: "tool-result", toolCallId, toolName, output: { type: "error-text", value: unsaved(error) } }))
      .catch((error: unknown) => void failed.set(toolCallId, error));
    saving.add(saved);
    await saved;
    saving.delete(saved);
  };

  /** The result the call has already; undefined: it is this generation's to run. */
  const claim = async (toolCallId: string): Promise<{ output: ToolResultOutput } | undefined> => {
    // A string: the AI SDK gives it to the model as it is, and an Error with its name first.
    if (begun.has(toolCallId)) throw SECOND_CALL;
    begun.add(toolCallId);
    const { approvalId, messageId, twice } = calls.get(toolCallId)!;
    if (twice) throw TWICE;
    let r: Claimed;
    try {
      r = (await ctx.runMutation(component.messages.claimApproval as never, { ...run, requestId, messageId, approvalId, toolCallId } as never)) as Claimed;
      if ("stopped" in r) throw new Error(r.stopped);
    } catch (error) {
      failed.set(toolCallId, error);
      throw error;
    }
    if (r.kind === "run") return undefined;
    if (r.kind === "refused") throw STARTED_ELSEWHERE;
    kept.add(toolCallId);
    const { output } = modelPart(r.part as never) as { output: ToolResultOutput };
    if (output.type === "error-text") throw output.value;
    return { output };
  };

  const claimed = (toolName: string, tool: Tool): Tool => {
    const execute = tool.execute as Execute | undefined;
    if (!execute) return tool;
    // At once, and not with the AI SDK's answer: an abort, or another call that fails, leaves none.
    const keep = async (toolCallId: string, input: unknown, output: unknown, errorMode: "none" | "text") => {
      if (kept.has(toolCallId) || failed.has(toolCallId) || (errorMode === "text" && output === SECOND_CALL)) return;
      kept.add(toolCallId);
      const as = (output: ToolResultOutput) => save({ type: "tool-result", toolCallId, toolName, output: output as ToolResultPart["output"] });
      let result: ToolResultOutput;
      try {
        result = (await createToolModelOutput({ toolCallId, input, output, tool, errorMode })) as ToolResultOutput;
      } catch (error) {
        await as({ type: "error-text", value: unsaved(error) });
        failed.set(toolCallId, error);
        return;
      }
      await as(result);
    };
    /** A saved result, as the model read it: the tool's `toModelOutput` has made it already. */
    const saved = new Map<string, ToolResultOutput>();
    async function* go(this: Tool, input: unknown, options: ToolExecutionOptions<never>): AsyncGenerator<unknown> {
      const id = options.toolCallId;
      let last: unknown;
      let over = false;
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
          over = true;
        } else {
          over = true;
          await keep(id, input, (last = result), "none");
          yield last;
        }
      } catch (error) {
        over = true;
        await keep(id, input, error, "text");
        throw error;
      } finally {
        // The AI SDK reads no further once the generation was stopped, and the tool goes no further either.
        await (over ? keep(id, input, last, "none") : keep(id, input, last === undefined ? STOPPED : `${STOPPED} Its last output: ${typeof last === "string" ? last : JSON.stringify(last)}`, "text"));
      }
    }
    const mine = (options: ToolExecutionOptions<never>) => calls.get(options.toolCallId)?.byProvider === false && isDecided(options.messages as ModelMessage[], options.toolCallId);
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

  /** Until no result is on its way to its message. Throws what went wrong outside the calls. */
  const settled = async () => {
    while (saving.size) await Promise.all(saving);
    if (failed.size) throw [...failed.values()][0];
  };
  return {
    tools: (tools: ToolSet): ToolSet => Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, claimed(name, t as Tool)])) as ToolSet,
    /**
     * Before the first step: saves what the AI SDK answered in place of the tools (a no, an input that is refused); what
     * is left of its answer. The same again saves nothing new.
     */
    answer: async ({ responseMessages }: { responseMessages: readonly ModelMessage[] }): Promise<ModelMessage[]> => {
      const left: ModelMessage[] = [];
      for (const m of responseMessages) {
        if (m.role !== "tool") {
          left.push(m);
          continue;
        }
        const content: typeof m.content = [];
        for (const p of m.content) {
          if (p.type !== "tool-result" || !calls.has(p.toolCallId)) content.push(p);
          else if (p.output.type === "error-text" && p.output.value === SECOND_CALL) throw new Error(SECOND_CALL);
          else if (!kept.has(p.toolCallId) && !failed.has(p.toolCallId)) {
            kept.add(p.toolCallId);
            await save(p);
          }
        }
        if (content.length) left.push({ ...m, content });
      }
      await settled();
      return left;
    },
    settled,
  };
}

/** Refuses `generate` of Convex's answers: it starts a durable turn, which this entry does not have. */
export function refuseGenerate({ generate }: { generate?: unknown }) {
  if (generate !== undefined) throw new EmberError("ValidationError", "agent: generate is not supported by @freecorps/ember-agent/convex: schedule the action that goes on with the messageId this returns");
}
