// `chat/human.ts` of the public example of @convex-dev/agent 0.7.14 over `/convex` (#239): a person who answers in the
// place of the agent, and one the model asks by a tool call (./convex-example, unchanged but for what the file's header
// says; Convex, Inc., Apache License 2.0, ./convex-example/LICENSE). The example has no test of it: this one is ours.
import { anyApi, type ApiFromModules, type FilterApi } from "@freecorps/ember-server";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { listMessages } from "../src/convex.ts";
import { agent } from "./convex-example/agents/simple.ts";
import { api, components } from "./convex-example/_generated/api.ts";
import * as human from "./convex-example/chat/human.ts";
import app from "./convex-example/ember.config.ts";
import { languageModel, script } from "./convex-example/modelsForDemo.ts";
import schema from "./convex-example/schema.ts";
import * as threads from "./convex-example/threads.ts";
import * as usageHandler from "./convex-example/usage_tracking/usageHandler.ts";

type Human = ApiFromModules<{ "chat/human": typeof human }>;
const { getMessages, sendMessageFromUser, ask } = (anyApi as unknown as FilterApi<Human, "public">).chat.human;
const { sendMessageFromHumanAgent, humanResponseAsToolCall } = (anyApi as unknown as FilterApi<Human, "internal">).chat.human;

let t: ReturnType<typeof convexTest>;
beforeEach(() => {
  script.length = 0;
  t = convexTest(schema, { threads, "chat/human": human, "usage_tracking/usageHandler": usageHandler }, { app });
});
afterEach(() => {
  vi.restoreAllMocks();
  t.close();
});
const paginationOpts = { numItems: 20, cursor: null };
const shown = (threadId: string) => t.query(getMessages, { threadId, paginationOpts, streamArgs: { kind: "list" } });
const saved = async (threadId: string) => (await t.run((ctx) => listMessages(ctx, components.agent, { threadId, paginationOpts }))).page.reverse();
const text = (x: string) => [{ type: "text" as const, text: x }];
const asks = (toolCallId: string, question: string) => [{ type: "tool-call" as const, toolCallId, toolName: "askHuman", input: JSON.stringify({ question }) }];

test("a person answers as the agent: messages of their own, and no model is asked", async () => {
  const model = vi.spyOn(languageModel, "doGenerate");
  const threadId = await t.mutation(api.threads.createNewThread, {});
  await t.mutation(sendMessageFromUser, { threadId, message: "Is anybody there?" });
  const first = await t.mutation(sendMessageFromHumanAgent, { threadId, agentName: "Alex", message: "I am." });
  await t.mutation(sendMessageFromHumanAgent, { threadId, agentName: "Kim", message: "So am I." });
  const { page, streams } = await shown(threadId);
  expect(page.map((m) => [m.role, m.text, m.agentName, m.order, m.stepOrder])).toEqual([
    ["user", "Is anybody there?", undefined, 0, 0],
    ["assistant", "I am.", "Alex", 1, 0],
    ["assistant", "So am I.", "Kim", 2, 0],
  ]);
  expect(streams).toEqual({ kind: "list", messages: [] });
  expect((await saved(threadId))[1]!._id).toBe(first);
  expect(model).not.toHaveBeenCalled();
});

test("the model asks a person by a tool call, and goes on from the answer", async () => {
  const model = vi.spyOn(languageModel, "doGenerate");
  const threadId = await t.mutation(api.threads.createNewThread, {});
  script.push(asks("h1", "Are we open on Sunday?"), text("Yes, until noon."));
  const r = await t.action(ask, { threadId, question: "Open on Sunday?" });
  expect(r).toEqual({ response: "", supportRequests: [{ toolCallId: "h1", question: "Are we open on Sunday?" }], promptMessageId: (await saved(threadId))[0]!._id });
  expect((await shown(threadId)).page.at(-1)!.parts.at(-1)).toMatchObject({ type: "tool-askHuman", toolCallId: "h1", state: "input-available", input: { question: "Are we open on Sunday?" } });
  expect(model).toHaveBeenCalledTimes(1);

  await t.run((ctx) => void ctx.scheduler.runAfter(0, humanResponseAsToolCall, { threadId, toolCallId: "h1", humanName: "Alex", response: "Until noon", promptMessageId: r.promptMessageId! }));
  await vi.waitFor(async () => expect((await saved(threadId)).at(-1)).toMatchObject({ text: "Yes, until noon.", status: "success" }));
  expect(model).toHaveBeenCalledTimes(2);
  // What the model read: its question, and the person's answer to it.
  expect(model.mock.calls[1]![0].prompt.slice(-3)).toMatchObject([
    { role: "user", content: [{ type: "text", text: "Open on Sunday?" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "h1", toolName: "askHuman", input: { question: "Are we open on Sunday?" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "h1", toolName: "askHuman", output: { type: "text", value: "Until noon" } }] },
  ]);
  const all = await saved(threadId);
  expect(all.map((m) => [m.message!.role, m.order, m.stepOrder, m.status])).toEqual([["user", 0, 0, "success"], ["assistant", 0, 1, "success"], ["tool", 0, 2, "success"], ["assistant", 0, 3, "success"]]);
  expect(all[2]).toMatchObject({ agentName: agent.options.name, provider: "human", providerMetadata: { human: { name: "Alex" } } });
  // One reply, for whoever reads the thread.
  const { page } = await shown(threadId);
  expect(page).toHaveLength(2);
  expect(page[1]).toMatchObject({ role: "assistant", text: "Yes, until noon.", status: "success" });
  expect(page[1]!.parts.find((p) => p.type === "tool-askHuman")).toMatchObject({ state: "output-available", output: "Until noon" });
});
