// The public example of @convex-dev/agent 0.7.14 over `/convex` (#239): its threads (./convex-example, unchanged but for
// what the file's header says) and its test, `threads.test.ts` of the same folder and commit (Convex, Inc., Apache License
// 2.0, ./convex-example/LICENSE), over `convexTest`. What `t.run` runs is synchronous.
import { actionGeneric, httpRouter, internalMutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createThread, deriveUIMessagesFromDeltas, listMessages } from "../src/convex.ts";
import { api, components, internal } from "./convex-example/_generated/api.ts";
import type { ActionCtx } from "./convex-example/_generated/server.ts";
import * as basic from "./convex-example/chat/basic.ts";
import * as streamAbort from "./convex-example/chat/streamAbort.ts";
import * as streaming from "./convex-example/chat/streaming.ts";
import * as withoutAgent from "./convex-example/chat/withoutAgent.ts";
import { agent } from "./convex-example/agents/simple.ts";
import { ending, script } from "./convex-example/modelsForDemo.ts";
import * as objects from "./convex-example/objects/generateObject.ts";
import schema from "./convex-example/schema.ts";
import * as threads from "./convex-example/threads.ts";
import component from "../src/test.ts";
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

const http = httpRouter();
http.route({ path: "/streamText", method: "POST", handler: streaming.streamOverHttp });

let t: ReturnType<typeof convexTest>;
beforeEach(() => {
  script.length = 0;
  t = convexTest(schema, { threads, files, "chat/basic": basic, "chat/streamAbort": streamAbort, "chat/streaming": streaming, "chat/withoutAgent": withoutAgent, "objects/generateObject": objects, "usage_tracking/usageHandler": usageHandler, http: { default: http } });
  component.register(t);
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

const SOON = { timeout: 4000 };
const story = "Once upon a time there was a lighthouse, and nobody in it had ever seen the sea.";
const live = (threadId: string) => t.query(api.chat.streaming.listThreadMessages, { threadId, paginationOpts, streamArgs: { kind: "list" } });

test("chat/streaming: a mutation schedules the reply, which a query has while it is written", async () => {
  const threadId = await t.mutation(api.threads.createNewThread, {});
  script.push([{ type: "tool-call", toolCallId: "n1", toolName: "getCharacterNames", input: '{"count":2}' }], text(story));
  let end!: () => void;
  ending.until = new Promise((r) => (end = r));
  await t.mutation(api.chat.streaming.initiateAsyncStreaming, { threadId, prompt: "a story" });
  const during = await vi.waitFor(async () => {
    const { streams } = await live(threadId);
    expect(streams).toMatchObject({ kind: "list", messages: [{ status: "streaming", order: 0, stepOrder: 1, agentName: "Story Agent", format: "UIMessageChunk" }] });
    return streams?.kind === "list" ? streams.messages[0]!.streamId : "";
  }, SOON);
  const { streams } = await vi.waitFor(async () => {
    const r = await t.query(api.chat.streaming.listStreamingMessages, { threadId, streamArgs: { kind: "deltas", cursors: [{ streamId: during, cursor: 0 }] } });
    expect(JSON.stringify(r.streams)).toContain("lighthouse");
    return r;
  }, SOON);
  end();
  ending.until = undefined;
  const chunks = streams?.kind === "deltas" ? streams.deltas : [];
  expect((await deriveUIMessagesFromDeltas(threadId, [{ streamId: during, status: "streaming", order: 0, stepOrder: 1 }], chunks))[0]!.text).toMatch(/^Once upon a time/);
  const after = await vi.waitFor(async () => {
    const r = await live(threadId);
    expect(r.streams).toEqual({ kind: "list", messages: [] });
    return r;
  }, SOON);
  expect(after.page.map((m) => [m.role, m.status, m.text])).toEqual([["user", "success", "a story"], ["assistant", "success", story]]);
  expect(after.page[1]!.parts.map((p) => p.type)).toEqual(["step-start", "tool-getCharacterNames", "text"]);
});

test("chat/streaming: in one action, without deltas, and over HTTP", async () => {
  const threadId = await t.mutation(api.threads.createNewThread, {});
  script.push(text("one"), text("two words"), text("over http"));
  await t.action(api.chat.streaming.streamOneShot, { threadId, prompt: "a" });
  expect((await live(threadId)).page.map((m) => m.text)).toEqual(["a", "one"]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await t.action(api.chat.streaming.streamTextWithoutSavingDeltas, { prompt: "b" })).toMatchObject({ text: "two words", toolCalls: [], toolResults: [] });
  expect(log.mock.calls.flat().join("")).toBe("two words");
  log.mockRestore();
  const response = await t.fetch("/streamText", { method: "POST", body: JSON.stringify({ threadId, prompt: "c" }) });
  expect(await response.text()).toBe("over http");
  const { page } = await t.query(api.chat.basic.listThreadMessages, { threadId, paginationOpts });
  expect([page[0]!.text, page[1]!._id]).toEqual(["over http", response.headers.get("X-Message-Id")]);
});

test("chat/streamAbort: by its order and by its id; what it had said is kept as failed", async () => {
  const quiet = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")].map((x) => x.mockImplementation(() => {}));
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join(" ");
  script.push(text(lines), text("line 0"), text(lines));
  const threadOf = (title: string) => t.run((ctx) => ctx.runQuery(components.agent.threads.listThreadsByUserId, { paginationOpts: { numItems: 10, cursor: null } }).page.find((x) => x.title === title)?._id);
  const stopped = async (threadId: string, said = /^line 0\n/) => {
    const { page, streams } = await live(threadId);
    expect(streams).toEqual({ kind: "list", messages: [] });
    expect(page.at(-1)).toMatchObject({ role: "assistant", status: "failed", text: expect.stringMatching(said) });
    expect(page.at(-1)!.text.length).toBeLessThan(lines.length);
  };
  await t.action(api.chat.streamAbort.streamThenAbortAsync, {});
  await stopped((await threadOf("Thread with aborted message"))!, /^$/); // at its first word, before a delta has one
  await t.action(api.chat.streamAbort.streamThenUseAbortSignal, {});
  // It awaits the whole answer (no `returnImmediately`) before it sets the time of its signal, as in Convex.
  expect((await live((await threadOf("Thread using abortSignal"))!)).page.at(-1)).toMatchObject({ status: "success", text: "line 0" });
  const threadId = await t.mutation(api.threads.createNewThread, {});
  const answer = t.action(api.chat.streaming.streamOneShot, { threadId, prompt: "a" });
  await vi.waitFor(async () => {
    const { deltas } = (await t.query(components.agent.streams.listDeltas, { threadId, cursors: (await t.query(api.chat.streamAbort.list, { threadId })).map((x) => ({ streamId: x.streamId, cursor: 0 })) })) as { deltas: unknown[] };
    expect(JSON.stringify(deltas)).toContain("line 0");
  }, SOON);
  await t.mutation(internal.chat.streamAbort.abortStreamByStreamId, { threadId });
  await answer;
  await stopped(threadId);
  expect(await t.query(api.chat.streamAbort.list, { threadId })).toEqual([]);
  for (const x of quiet) x.mockRestore();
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
