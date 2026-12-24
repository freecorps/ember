// The public example of @convex-dev/agent 0.7.14 over `/convex` (#239): its threads (./convex-example, unchanged but for
// what the file's header says) and its test, `threads.test.ts` of the same folder and commit (Convex, Inc., Apache License
// 2.0, ./convex-example/LICENSE), over `convexTest`. What `t.run` runs is synchronous.
import { actionGeneric, internalMutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createThread, listMessages } from "../src/convex.ts";
import { api, components } from "./convex-example/_generated/api.ts";
import type { ActionCtx } from "./convex-example/_generated/server.ts";
import * as basic from "./convex-example/chat/basic.ts";
import * as withoutAgent from "./convex-example/chat/withoutAgent.ts";
import { agent } from "./convex-example/agents/simple.ts";
import app from "./convex-example/ember.config.ts";
import { script } from "./convex-example/modelsForDemo.ts";
import * as objects from "./convex-example/objects/generateObject.ts";
import schema from "./convex-example/schema.ts";
import * as threads from "./convex-example/threads.ts";
import { updateThreadTitle } from "./convex-example/tools/updateThreadTitle.ts";
import * as usageHandler from "./convex-example/usage_tracking/usageHandler.ts";

/** A file of the app in a thread, as the main entry's `Agent` saves one. */
const files = {
  add: actionGeneric({
    args: { threadId: v.string() },
    handler: async (ctx, { threadId }): Promise<void> => {
      const file = await ctx.storage.store(new Blob(["hi"], { type: "text/plain" }));
      await ctx.runMutation(unsafeRef<"mutation">("files:save"), { threadId, file });
    },
  }),
  check: actionGeneric({ args: { threadId: v.string() }, handler: async (ctx, { threadId }): Promise<boolean> => (await threads.authorizeThreadAccess(ctx as unknown as ActionCtx, threadId, true), true) }),
  retitle: actionGeneric({
    args: { threadId: v.string() },
    handler: async (ctx, { threadId }): Promise<void> => {
      const { thread } = await agent.continueThread(ctx, { threadId });
      await thread.generateText({ prompt: "call it Plans", tools: { updateThreadTitle } });
    },
  }),
  save: internalMutationGeneric({
    args: { threadId: v.string(), file: v.string() },
    handler: (ctx, { threadId, file }) => void ctx.runMutation(components.agent.lib.send, { threadId, prompt: { parts: [{ type: "file", file: file as never, mimeType: "text/plain", filename: "a.txt" }] } }),
  }),
};

let t: ReturnType<typeof convexTest>;
beforeEach(() => {
  script.length = 0;
  t = convexTest(schema, { threads, files, "chat/basic": basic, "chat/withoutAgent": withoutAgent, "objects/generateObject": objects, "usage_tracking/usageHandler": usageHandler }, { app });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  t.close();
});
const text = (x: string) => [{ type: "text" as const, text: x }];
const paginationOpts = { numItems: 10, cursor: null };

test("Agent createThread", async () => {
  const threadId = await t.run((ctx) => {
    return createThread(ctx, components.agent, {
      title: "Hello, world!",
    });
  });
  const thread = await t.query(components.agent.threads.getThread, {
    threadId,
  });
  expect(thread).toMatchObject({
    title: "Hello, world!",
  });
});

test("its functions", async () => {
  const first = await t.mutation(api.threads.createNewThread, { title: "a", initialMessage: { role: "user", content: "hi" } });
  await t.mutation(api.threads.createNewThread, {});
  const page = await t.query(api.threads.listThreads, { paginationOpts: { numItems: 10, cursor: null } });
  expect(page.page.map((x) => [x.title, x.userId])).toEqual([[undefined, "test user"], ["a", "test user"]]);
  expect(await t.query(api.threads.getThreadDetails, { threadId: first })).toEqual({ title: "a" });
  const messages = await t.run((ctx) => listMessages(ctx, components.agent, { threadId: first, paginationOpts: { numItems: 10, cursor: null } }));
  expect(messages.page).toMatchObject([{ message: { role: "user", content: "hi" }, userId: "test user" }]);
});

test("authorizeThreadAccess, in an action", async () => {
  const theirs = await t.run((ctx) => createThread(ctx, components.agent, { userId: "somebody else" }));
  const mine = await t.mutation(api.threads.createNewThread, {});
  const check = (threadId: string) => t.action(unsafeRef<"action">("files:check"), { threadId });
  await expect(check(theirs)).rejects.toThrow(/does not match thread user/);
  expect(await check(mine)).toBe(true);
});

test("a file of the app's storage has its URL in a doc, never its id", async () => {
  const threadId = await t.run((ctx) => createThread(ctx, components.agent));
  await t.action(unsafeRef<"action">("files:add"), { threadId });
  const { page } = await t.run((ctx) => listMessages(ctx, components.agent, { threadId, paginationOpts: { numItems: 10, cursor: null } }));
  expect(page).toMatchObject([{ message: { role: "user", content: [{ type: "file", data: expect.stringMatching(/^https?:\/\//), mediaType: "text/plain", filename: "a.txt" }] } }]);
});

test("chat/basic: an answer in one action, and one scheduled by a mutation; each with its usage", async () => {
  vi.useFakeTimers();
  const threadId = await t.mutation(api.threads.createNewThread, {});
  script.push(text("lol"), text("idk"));
  expect(await t.action(api.chat.basic.generateTextInAnAction, { threadId, prompt: "a joke" })).toBe("lol");
  await t.mutation(api.chat.basic.sendMessage, { threadId, prompt: "another" });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const { page } = await t.query(api.chat.basic.listThreadMessages, { threadId, paginationOpts });
  expect(page.reverse().map((m) => [m.text, m.agentName, m.status])).toEqual([["a joke", "Basic Agent", "success"], ["lol", "Basic Agent", "success"], ["another", undefined, "success"], ["idk", "Basic Agent", "success"]]);
  const usage = await t.run((ctx) => ctx.db.query("rawUsage" as never).collect());
  expect(usage).toMatchObject([1, 2].map(() => ({ userId: "test user", agentName: "Basic Agent", model: "mock-model-id", usage: { promptTokens: 3, completionTokens: 10, totalTokens: 13 } })));
});

test("chat/withoutAgent: the AI SDK's own call, with a tool", async () => {
  vi.useFakeTimers();
  const threadId = await t.mutation(api.threads.createNewThread, {});
  vi.stubGlobal("fetch", async () => Response.json({ current: { temperature_2m: 70, apparent_temperature: 71, wind_speed_10m: 1, wind_gusts_10m: 2, weather_code: 0 } }));
  script.push([{ type: "tool-call", toolCallId: "w1", toolName: "getWeather", input: '{"latitude":1,"longitude":2}' }]);
  await t.mutation(api.chat.withoutAgent.initiateGeneration, { threadId, prompt: "the weather?" });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const { page } = await t.query(api.chat.basic.listThreadMessages, { threadId, paginationOpts });
  expect(page.reverse().map((m) => [m.stepOrder, m.message!.role, m.agentName])).toEqual([[0, "user", undefined], [1, "assistant", "My Agent"], [2, "tool", "My Agent"]]);
  expect(page[2]!.message!.content).toMatchObject([{ toolName: "getWeather", output: { type: "json", value: { temperature: "70°F", description: "Clear" } } }]);
});

test("objects/generateObject, and a thread's title", async () => {
  script.push(text('{"summary":"bread","steps":["cut","eat"]}'), text('{"result":"world"}'), text('{"elements":["cut","eat"]}'));
  expect(await t.action(api.objects.generateObject.createObject, {})).toEqual({ summary: "bread", steps: ["cut", "eat"] });
  expect(await t.action(api.objects.generateObject.createEnum, {})).toBe("world");
  expect(await t.action(api.objects.generateObject.createArray, {})).toEqual(["cut", "eat"]);
  const threadId = await t.mutation(api.threads.createNewThread, { initialMessage: { role: "user", content: "hi" } });
  script.push(text('{"title":"Greetings","summary":"A hello."}'));
  await t.action(api.threads.updateThreadTitle, { threadId });
  expect(await t.query(api.threads.getThreadDetails, { threadId })).toEqual({ title: "Greetings", summary: "A hello." });
  expect((await t.query(api.chat.basic.listThreadMessages, { threadId, paginationOpts })).page.length).toBe(1); // saveMessages: "none"
});

test("tools/updateThreadTitle writes with the ctx of its generation", async () => {
  const threadId = await t.mutation(api.threads.createNewThread, { title: "a" });
  script.push([{ type: "tool-call", toolCallId: "t1", toolName: "updateThreadTitle", input: '{"title":"Plans"}' }]);
  await t.action(unsafeRef<"action">("files:retitle"), { threadId });
  expect(await t.query(api.threads.getThreadDetails, { threadId })).toEqual({ title: "Plans" });
});
