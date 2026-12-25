// What the main entry's agent gives a model of a thread that `/convex` wrote (one table has both): a tool's result right
// after its call, wherever in the order it was saved. A call and a result that are both left out would have the model
// not know that the tool ran.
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

/** What the main entry's agent gives the model for a new prompt in the thread. */
function given(): string[] {
  const lib = (name: string, args: unknown): any => h.mutate(`@agent/lib:${name}`, args);
  const { responseId } = lib("send", { threadId, prompt: { parts: [{ type: "text", text: "and now?" }] }, generate: { action: "&api:reply", agentName: "desk" } });
  const { context } = lib("start", { messageId: responseId, recentMessages: 50 }) as { context: Array<{ role: string; parts: Array<{ type: string; text?: string; toolCallId?: string }> }> };
  return context.map((m) => `${m.role}: ${m.parts.map((p) => (p.type === "tool-call" ? `call ${p.toolCallId}` : p.type === "tool-result" ? `result ${p.toolCallId}` : p.text)).join(", ")}`);
}
const answers = () => h.sql(`SELECT "answers" FROM "agent$messages" WHERE "role" = 'tool' ORDER BY "order", "stepOrder"`).map((r: any) => r.answers as string | null);
const forget = () => h.driver.exec(`UPDATE "agent$messages" SET "answers" = NULL`);
const call = (...ids: string[]): Message => ({ role: "assistant", content: ids.map((toolCallId) => ({ type: "tool-call", toolCallId, toolName: "find", input: {} })) }) as Message;
const result = (...ids: string[]): Message => ({ role: "tool", content: ids.map((toolCallId) => ({ type: "tool-result", toolCallId, toolName: "find", output: { type: "text", value: toolCallId } })) }) as Message;
const say = (content: string): Message => ({ role: "assistant", content });
const ask: Message = { role: "user", content: "hi" };
const REQUEST = { role: "assistant", content: [{ type: "tool-call", toolCallId: "x", toolName: "find", input: {} }, { type: "tool-approval-request", approvalId: "a", toolCallId: "x" }] } as unknown as Message;
const DECISION = { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a", approved: true }] } as unknown as Message;

describe.each([["as it is saved now", false], ["saved before `answers`", true]])("messages that the app saved, %s", (_, isOld) => {
  test.each<[string, Message[], string[]]>([
    ["two calls of a step, each with its result", [ask, call("x", "y"), result("x"), result("y")], ["assistant: call x, call y", "tool: result x", "tool: result y"]],
    ["a call, its approval, its result", [ask, REQUEST, DECISION, result("x")], ["assistant: call x", "tool: result x"]],
    ["a call, a text, its result", [ask, call("x"), say("One moment."), result("x")], ["assistant: call x", "tool: result x", "assistant: One moment."]],
    ["one message with the results of two steps", [ask, call("x"), call("y"), result("x", "y")], ["assistant: call x", "tool: result x", "assistant: call y", "tool: result y"]],
    ["one id again in the next step", [ask, call("x"), result("x"), call("x"), say("One moment."), result("x")], ["assistant: call x", "tool: result x", "assistant: call x", "tool: result x", "assistant: One moment."]],
    ["a call that has no result", [ask, call("x", "y"), say("One moment."), result("y")], ["assistant: call y", "tool: result y", "assistant: One moment."]],
  ])("%s", (_what, messages, want) => {
    mutation((ctx) => saveMessages(ctx, c, { threadId, messages }));
    if (isOld) forget();
    // (A decision alone says nothing that the main entry's parts have.)
    expect(given().filter((x) => x !== "tool: ")).toEqual(["user: hi", ...want, "user: and now?"]);
  });

  test("one at a time, in the order of the prompt", () => {
    const { messageId: promptMessageId } = mutation((ctx) => saveMessage(ctx, c, { threadId, prompt: "hi" }));
    for (const message of [call("x", "y"), result("x"), say("One moment."), result("y")]) mutation((ctx) => saveMessage(ctx, c, { threadId, promptMessageId, message }));
    if (isOld) forget();
    expect(given()).toEqual(["user: hi", "assistant: call x, call y", "tool: result x", "tool: result y", "assistant: One moment.", "user: and now?"]);
  });
});

test("a result that two open calls of the order may have is of neither", () => {
  mutation((ctx) => saveMessages(ctx, c, { threadId, messages: [ask, call("x"), call("x"), say("One moment."), result("x")] }));
  forget();
  expect(given()).toEqual(["user: hi", "assistant: One moment.", "user: and now?"]);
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

  test.each([["", false], [", as rows from before `answers`", true]])("a call that was approved, and ran%s", async (_, isOld) => {
    const agent = agentOf([REMOVE], [{ type: "text", text: "Done." }]);
    await action((ctx) => agent.generateText(ctx, { threadId }, { prompt: "hi" }));
    const { messageId } = mutation((ctx) => agent.approveToolCall(ctx, { threadId, approvalId: requestOf() }));
    await action((ctx) => agent.generateText(ctx, { threadId }, { promptMessageId: messageId }));
    expect(ran).toEqual(["n1"]);
    expect(answers()).toEqual([steps()[1]!._id]);
    if (isOld) forget();
    expect(given()).toEqual(["user: hi", "assistant: call r", "tool: result r", "assistant: Done.", "user: and now?"]);
  });

  test.each([["", false], [", as rows from before `answers`", true]])("the browser's result came after a text, beside a call that waits for its approval%s", async (_, isOld) => {
    const agent = agentOf([REMOVE, PLACE], [{ type: "text", text: "Done." }]);
    const first = await action((ctx) => agent.generateText(ctx, { threadId }, { prompt: "hi" }));
    expect(first.text).toBe("");
    mutation((ctx) => saveMessage(ctx, c, { threadId, promptMessageId: steps()[0]!._id, message: say("Waiting for you.") }));
    // (The app saves it, with the prompt that it is an answer in: `addToolOutput` refuses one once the step went on.)
    mutation((ctx) => saveMessage(ctx, c, { threadId, promptMessageId: steps()[0]!._id, message: result("p") }));
    expect(answers()).toEqual([null]);
    if (isOld) forget();
    // (The other call has no decision yet.)
    expect(given()).toEqual(["user: hi", "assistant: call p", "tool: result p", "assistant: Waiting for you.", "user: and now?"]);
  });
});
