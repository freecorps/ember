// What the main entry's agent gives a model of a thread that `/convex` wrote (one table has both): each message as it was
// saved, and where. Which call a saved result is of, nothing says for sure; a call and a result that were left out would
// have the model not know that the tool ran, and run it again.
import { actionGeneric, componentsOf, defineApp, defineSchema, mutationGeneric, v, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { beforeEach, describe, expect, test } from "vitest";
import { z } from "zod/v4";
import { Agent, agent as component, createThread, createTool, listMessages, mockModel, saveMessage, saveMessages, stepCountIs, type AgentComponent, type Message, type MockModelArgs } from "../src/convex.ts";
import { harness } from "./harness.ts";

const app = defineApp().use(component);
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }), reply: actionGeneric({ args: { messageId: v.string() }, handler: () => null }) } };
let h: ReturnType<typeof harness>;
let threadId: string;
const mutation = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const action = <R>(f: (ctx: ActionCtx) => Promise<R>): Promise<R> => ((act = f), h.runAction("api:act", {}) as Promise<R>);
beforeEach(() => {
  h = harness({ schema: defineSchema({ tables: {} }), functions, app });
  threadId = mutation((ctx) => createThread(ctx, c, { userId: "ana" }));
});

type Part = { type: string; text?: string; toolCallId?: string };
type Row = { _id: string; order: number; role: string; parts: Part[] };
const lib = (name: string, args: unknown): any => h.mutate(`@agent/lib:${name}`, args);
/** What the main entry's agent gives the model for a new prompt in the thread. */
function context(recentMessages = 50): Row[] {
  const { responseId } = lib("send", { threadId, prompt: { parts: [{ type: "text", text: "and now?" }] }, generate: { action: "&api:reply", agentName: "desk" } });
  const { context: rows } = lib("start", { messageId: responseId, recentMessages });
  lib("abort", { messageId: responseId });
  return rows;
}
const said = (rows: Row[]) => rows.map((m) => `${m.role}: ${m.parts.map((p) => (p.type === "tool-call" ? `call ${p.toolCallId}` : p.type === "tool-result" ? `result ${p.toolCallId}` : p.text)).join(", ")}`);
/** The last messages of the thread as they are, which is what it gave before #637: only a tool exchange that the window cuts is left out. */
function asSaved(recentMessages: number): Row[] {
  const rows = (h.sql(`SELECT "_id" FROM "agent$messages" WHERE "status" = 'success' ORDER BY "order", "stepOrder"`) as Array<{ _id: string }>).map((r) => h.query("@agent/lib:getMessage", { messageId: r._id }) as Row);
  const { order } = rows.at(-1)!;
  const last = rows.slice(-Math.max(recentMessages, 1));
  while (last.length && (last[0]!.role === "tool" || (last[0]!.role === "assistant" && last[0]!.order !== order && last[0]!.parts.some((p) => p.type === "tool-call")))) last.shift();
  return last;
}
const call = (...ids: string[]): Message => ({ role: "assistant", content: ids.map((toolCallId) => ({ type: "tool-call", toolCallId, toolName: "find", input: {} })) }) as Message;
const result = (...ids: string[]): Message => ({ role: "tool", content: ids.map((toolCallId) => ({ type: "tool-result", toolCallId, toolName: "find", output: { type: "text", value: toolCallId } })) }) as Message;
const say = (content: string): Message => ({ role: "assistant", content });
const ask: Message = { role: "user", content: "hi" };
const REQUEST = { role: "assistant", content: [{ type: "tool-call", toolCallId: "x", toolName: "find", input: {} }, { type: "tool-approval-request", approvalId: "a", toolCallId: "x" }] } as unknown as Message;
const DECISION = { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a", approved: true }] } as unknown as Message;

describe("messages that the app saved are given as they were saved", () => {
  test.each<[string, Message[], string[]]>([
    ["two calls of a step, each with its result", [ask, call("x", "y"), result("x"), result("y")], ["assistant: call x, call y", "tool: result x", "tool: result y"]],
    ["a call, its approval, its result", [ask, REQUEST, DECISION, result("x")], ["assistant: call x", "tool: ", "tool: result x"]],
    ["a call, a text, its result", [ask, call("x"), say("One moment."), result("x")], ["assistant: call x", "assistant: One moment.", "tool: result x"]],
    ["one id for the calls of two steps", [ask, call("0"), call("0"), result("0"), result("0")], ["assistant: call 0", "assistant: call 0", "tool: result 0", "tool: result 0"]],
    ["a call and its result in one message", [ask, { role: "assistant", content: [...(call("x").content as []), ...(result("x").content as [])] } as unknown as Message], ["assistant: call x, result x"]],
  ])("%s", (_, messages, want) => {
    mutation((ctx) => saveMessages(ctx, c, { threadId, messages }));
    expect(said(context())).toEqual(["user: hi", ...want, "user: and now?"]);
  });

  test("a result that came after another message of the user, in the order of that one", () => {
    for (const message of [ask, call("x"), { role: "user", content: "wait" } as Message, result("x")]) mutation((ctx) => saveMessage(ctx, c, { threadId, message }));
    expect(said(context())).toEqual(["user: hi", "assistant: call x", "user: wait", "tool: result x", "user: and now?"]);
  });

  test("any messages, in a window of any size", () => {
    // (A small generator with a seed: each failure comes again.)
    let seed = 637;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const ids = ["0", "1", "x"];
    const some = (): string[] => Array.from({ length: 1 + pick(2) }, () => ids[pick(3)]!);
    const KINDS = [() => ask, () => call(...some()), () => call(...some()), () => result(...some()), () => result(...some()), () => say("One moment."), () => DECISION];
    for (let n = 0; n < 60; n++) {
      threadId = mutation((ctx) => createThread(ctx, c, { userId: "ana" }));
      h.driver.exec(`DELETE FROM "agent$messages"`);
      const messages = [ask, ...Array.from({ length: 3 + pick(8) }, () => KINDS[pick(KINDS.length)]!())];
      if (pick(2)) mutation((ctx) => saveMessages(ctx, c, { threadId, messages }));
      else for (const message of messages) mutation((ctx) => saveMessage(ctx, c, { threadId, message }));
      const recent = 1 + pick(messages.length + 2);
      const got = context(recent);
      // (The new prompt is of the order that is asked, so it is always there.)
      expect(got.map((m) => [m._id, m.parts]), `${n}: ${messages.length} messages, window of ${recent}`).toEqual(asSaved(recent).map((m) => [m._id, m.parts]));
    }
  });
});

describe("a run of `/convex`", () => {
  const ran: string[] = [];
  const tools = {
    remove: createTool({ description: "Removes a note", inputSchema: z.object({ id: z.string() }), needsApproval: true, execute: async (_ctx, { id }) => (ran.push(id), `removed ${id}`) }),
    place: createTool({ description: "Asks the browser", inputSchema: z.object({}) }),
  };
  type Content = NonNullable<MockModelArgs["content"]>;
  const agentOf = (...contentSteps: Content[]) => new Agent(c, { name: "desk", tools, stopWhen: stepCountIs(4), languageModel: mockModel({ contentSteps }) });
  const REMOVE: Content[number] = { type: "tool-call", toolCallId: "r", toolName: "remove", input: `{"id":"n1"}` };
  const PLACE: Content[number] = { type: "tool-call", toolCallId: "p", toolName: "place", input: "{}" };
  const steps = () => mutation((ctx) => listMessages(ctx, c, { threadId, paginationOpts: { numItems: 50, cursor: null } })).page.reverse();
  const requestOf = () => (steps().flatMap((m) => m.message!.content as unknown as Array<{ type: string; approvalId: string }>).find((p) => p.type === "tool-approval-request")!).approvalId;
  beforeEach(() => void (ran.length = 0));

  test("a call that was approved, and ran", async () => {
    const agent = agentOf([REMOVE], [{ type: "text", text: "Done." }]);
    await action((ctx) => agent.generateText(ctx, { threadId }, { prompt: "hi" }));
    const { messageId } = mutation((ctx) => agent.approveToolCall(ctx, { threadId, approvalId: requestOf() }));
    await action((ctx) => agent.generateText(ctx, { threadId }, { promptMessageId: messageId }));
    expect(ran).toEqual(["n1"]);
    expect(said(context())).toEqual(["user: hi", "assistant: call r", "tool: result r", "assistant: Done.", "user: and now?"]);
  });

  test("one saved message with the browser's result and the approval of an earlier step's call: both stay", async () => {
    const agent = agentOf([{ type: "text", text: "Done." }]);
    const REQUESTED = { role: "assistant", content: [{ type: "tool-call", toolCallId: "r", toolName: "remove", input: { id: "n1" } }, { type: "tool-approval-request", approvalId: "a", toolCallId: "r" }] } as unknown as Message;
    const BOTH = { role: "tool", content: [...(result("p").content as []), { type: "tool-approval-response", approvalId: "a", approved: true }] } as unknown as Message;
    const { messages } = mutation((ctx) => saveMessages(ctx, c, { threadId, messages: [ask, call("p"), REQUESTED, BOTH] }));
    await action((ctx) => agent.generateText(ctx, { threadId }, { promptMessageId: messages.at(-1)!._id }));
    expect(ran).toEqual(["n1"]);
    expect(said(context())).toEqual(["user: hi", "assistant: call p", "assistant: call r", "tool: result p, result r", "assistant: Done.", "user: and now?"]);
  });

  test("a run of the main entry was stopped at its call, and the app saved the result after the user's next message", () => {
    const { responseId } = lib("send", { threadId, prompt: { parts: [{ type: "text", text: "hi" }] }, generate: { action: "&api:reply", agentName: "desk" } });
    const { runId } = lib("start", { messageId: responseId, recentMessages: 10 });
    lib("finishStep", { messageId: responseId, runId, parts: [{ type: "tool-call", toolCallId: "x", toolName: "find", args: {} }], model: "m", provider: "p", finishReason: "tool-calls" });
    lib("abort", { threadId });
    for (const message of [{ role: "user", content: "wait" } as Message, result("x")]) mutation((ctx) => saveMessage(ctx, c, { threadId, message }));
    expect(said(context())).toEqual(["user: hi", "assistant: call x", "user: wait", "tool: result x", "user: and now?"]);
  });

  test("the browser's result came after a text", async () => {
    const agent = agentOf([PLACE], [{ type: "text", text: "Done." }]);
    await action((ctx) => agent.generateText(ctx, { threadId }, { prompt: "hi" }));
    const promptMessageId = steps()[0]!._id;
    for (const message of [say("Waiting for you."), result("p")]) mutation((ctx) => saveMessage(ctx, c, { threadId, promptMessageId, message }));
    expect(said(context())).toEqual(["user: hi", "assistant: call p", "assistant: Waiting for you.", "tool: result p", "user: and now?"]);
  });
});
