// The public example of tool approval of @convex-dev/agent 0.7.14 over `/convex` (#239): `chat/approval.ts` and
// `agents/approval.ts` (./convex-example, unchanged but for what each file's header says), and their tests,
// `chat/approval.test.ts` and `approval.test.ts` of the same folder and commit (Convex, Inc., Apache License 2.0,
// ./convex-example/LICENSE), over `convexTest`. The second one had copies of the example's functions: here they are its own.
import { internalActionGeneric, mutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Agent, createThread, createTool, getThreadMetadata, listMessages, mockModel, saveMessage, saveMessages, stepCountIs } from "../src/convex.ts";
import { z } from "zod/v4";
import { api, components } from "./convex-example/_generated/api.ts";
import * as approval from "./convex-example/chat/approval.ts";
import app from "./convex-example/ember.config.ts";
import { script } from "./convex-example/modelsForDemo.ts";
import schema from "./convex-example/schema.ts";
import * as threads from "./convex-example/threads.ts";
import * as usageHandler from "./convex-example/usage_tracking/usageHandler.ts";

let t: ReturnType<typeof convexTest>;
beforeEach(() => void (script.length = 0));
afterEach(() => {
  vi.useRealTimers();
  t.close();
});

describe("submitApproval", () => {
  beforeEach(() => void vi.useFakeTimers());
  function setup(approvalIds: string[]) {
    const went: object[] = [];
    const generateResponse = internalActionGeneric({ args: { promptMessageId: v.string(), threadId: v.string() }, handler: async (_, args) => void went.push(args) });
    t = convexTest(schema, { threads, "chat/approval": { ...approval, generateResponse } }, { app });
    const made = t.run((ctx) => {
      const threadId = createThread(ctx, components.agent, {});
      saveMessages(ctx, components.agent, {
        threadId,
        messages: [
          { role: "user", content: "Delete both files" },
          { role: "assistant", content: approvalIds.flatMap((approvalId) => [{ type: "tool-call" as const, toolCallId: `call-${approvalId}`, toolName: "deleteFile", input: { filename: `${approvalId}.txt` } }, { type: "tool-approval-request" as const, toolCallId: `call-${approvalId}`, approvalId }]) },
        ],
      });
      return threadId;
    });
    return {
      decide: async (approvalId: string, approved = true) => t.mutation(api.chat.approval.submitApproval, { threadId: await made, approvalId, approved }),
      /** What the generations that were scheduled go on from. */
      scheduled: async () => (await t.finishAllScheduledFunctions(vi.runAllTimers), went),
      continuation: async (promptMessageId: string) => ({ threadId: await made, promptMessageId }),
    };
  }

  test("continues once, after the last of parallel decisions", async () => {
    const { decide, scheduled, continuation } = setup(["a", "b"]);
    await decide("a");
    expect(await scheduled()).toEqual([]);
    const { messageId } = await decide("b");
    expect(await scheduled()).toEqual([await continuation(messageId)]);
  });

  test("continues when a step's decisions fill the lookup window", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `a${i}`);
    const { decide, scheduled, continuation } = setup(ids);
    for (const id of ids.slice(0, -1)) await decide(id);
    expect(await scheduled()).toEqual([]);
    const { messageId } = await decide(ids.at(-1)!);
    expect(await scheduled()).toEqual([await continuation(messageId)]);
  }, 30_000);

  test("continues after a single decision", async () => {
    const { decide, scheduled, continuation } = setup(["a"]);
    const { messageId } = await decide("a");
    expect(await scheduled()).toEqual([await continuation(messageId)]);
  });

  test("counts a denial as a decision", async () => {
    const { decide, scheduled, continuation } = setup(["a", "b"]);
    await decide("a");
    const { messageId } = await decide("b", false);
    expect(await scheduled()).toEqual([await continuation(messageId)]);
  });

  test("rejects a decision for a step that already continued", async () => {
    const { decide, scheduled, continuation } = setup(["a"]);
    const { messageId } = await decide("a");
    await expect(decide("a", false)).rejects.toThrow(/already handled/);
    expect(await scheduled()).toEqual([await continuation(messageId)]);
  });
});

describe("Example Approval E2E (exercises usageHandler + insertRawUsage)", () => {
  const call = (toolCallId: string, toolName: string, input: object) => ({ type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(input) });
  /** Sends a message, answers each request of its reply as a client that shows `approval-requested` parts does. */
  async function flow(calls: ReturnType<typeof call>[], answer: string, approved: boolean, reason?: string, asks = true) {
    t = convexTest(schema, { threads, "chat/approval": approval, "usage_tracking/usageHandler": usageHandler }, { app });
    script.push(calls, [{ type: "text", text: answer }]);
    const threadId = await t.mutation(api.threads.createNewThread, {});
    await t.mutation(api.chat.approval.sendMessage, { threadId, prompt: "go" });
    /** Until the reply is written: the model's words come in real time. */
    const replied = (n: number) => vi.waitFor(async () => {
      const last = await t.run((ctx) => listMessages(ctx, components.agent, { threadId, paginationOpts: { numItems: 30, cursor: null } }).page.filter((m) => m.message?.role === "assistant"));
      expect([last.length, last[0]?.status]).toEqual([n, "success"]);
    }, { timeout: 5000 });
    await replied(asks ? 1 : 2);
    const parts = async () => {
      const { page } = await t.query(api.chat.approval.listThreadMessages, { threadId, paginationOpts: { numItems: 20, cursor: null }, streamArgs: { kind: "list" } });
      return page.flatMap((m) => m.parts) as unknown as Array<{ type: string; state?: string; approval?: { id: string }; output?: unknown; text?: string }>;
    };
    const asked = (await parts()).filter((p) => p.state === "approval-requested");
    for (const { approval: a } of asked) await t.mutation(api.chat.approval.submitApproval, { threadId, approvalId: a!.id, approved, ...(reason ? { reason } : {}) });
    if (asks) await replied(2);
    const usage = await t.run((ctx) => ctx.db.query("rawUsage" as never).collect() as unknown as object[]);
    const saved = await t.run((ctx) => listMessages(ctx, components.agent, { threadId, paginationOpts: { numItems: 30, cursor: null } }).page.length);
    return { asked, parts: await parts(), usage, saved };
  }

  test("approve flow: streamText → approval → tool executes → usageHandler persists", async () => {
    const r = await flow([call("tc-1", "deleteFile", { filename: "important.txt" })], "I deleted the file important.txt.", true);
    expect(r.asked).toHaveLength(1);
    expect(r.parts.at(-1)!.text).toBe("I deleted the file important.txt.");
    expect(r.parts.find((p) => p.type === "tool-deleteFile")).toMatchObject({ state: "output-available", output: "Successfully deleted file: important.txt" });
    expect(r.saved).toBeGreaterThanOrEqual(4);
    expect(r.usage.length).toBeGreaterThanOrEqual(2);
    const tokens = { promptTokens: expect.any(Number), completionTokens: expect.any(Number), totalTokens: expect.any(Number) };
    for (const doc of r.usage) expect(doc).toMatchObject({ usage: tokens, billingPeriod: expect.any(String), userId: "test user", agentName: "Approval Demo Agent" });
  });

  test("multi-tool approval: two tools need approval → both approved → both execute", async () => {
    const r = await flow([call("tc-multi-1", "deleteFile", { filename: "data.csv" }), call("tc-multi-2", "transferMoney", { amount: 500, toAccount: "savings" })], "Done! Deleted data.csv and transferred $500.", true);
    expect(r.asked).toHaveLength(2);
    expect(r.parts.at(-1)!.text).toBe("Done! Deleted data.csv and transferred $500.");
    expect(r.parts.filter((p) => p.state === "output-available").map((p) => p.output)).toEqual(["Successfully deleted file: data.csv", "Transferred $500 to account savings"]);
    expect(r.saved).toBeGreaterThanOrEqual(4);
  });

  test("deny flow: streamText → denial → model responds → usageHandler persists", async () => {
    const r = await flow([call("tc-2", "deleteFile", { filename: "secret.txt" })], "Understood, I won't delete that file.", false, "This file is important");
    expect(r.parts.at(-1)!.text).toBe("Understood, I won't delete that file.");
    expect(r.parts.find((p) => p.type === "tool-deleteFile")).toMatchObject({ state: "output-denied", approval: { approved: false, reason: "This file is important" } });
    expect(r.saved).toBeGreaterThanOrEqual(4);
    expect(r.usage.length).toBeGreaterThanOrEqual(2);
  });

  test("an amount the tool's needsApproval lets through asks nobody", async () => {
    const r = await flow([call("tc-3", "transferMoney", { amount: 50, toAccount: "savings" })], "Transferred.", true, undefined, false);
    expect(r.asked).toEqual([]);
    expect(r.parts.at(-1)!.text).toBe("Transferred.");
  });
});

test("the example of the package's README: only the thread's user makes the tool run", async () => {
  const removed: string[] = [];
  const files = new Agent(components.agent, {
    name: "Files",
    languageModel: mockModel({ contentSteps: [[{ type: "tool-call", toolCallId: "c", toolName: "deleteFile", input: '{"name":"a.txt"}' }], [{ type: "text", text: "Deleted." }]] }),
    tools: { deleteFile: createTool({ inputSchema: z.object({ name: z.string() }), needsApproval: true, execute: async (_ctx, { name }) => void removed.push(name) }) },
    stopWhen: stepCountIs(5),
  });
  const decide = mutationGeneric({
    args: { threadId: v.string(), decisions: v.array(v.object({ approvalId: v.string(), approved: v.boolean() })) },
    handler: (ctx, { threadId, decisions }) => {
      if (getThreadMetadata(ctx, components.agent, { threadId }).userId !== ctx.auth.require().subject) throw new Error("Not your thread");
      const { messageId } = files.respondToToolCallApprovals(ctx, { threadId, decisions });
      ctx.scheduler.runAfter(0, unsafeRef<"action">("files:goOn"), { threadId, promptMessageId: messageId });
    },
  });
  const goOn = internalActionGeneric({
    args: { threadId: v.string(), promptMessageId: v.string() },
    handler: async (ctx, { threadId, promptMessageId }) => {
      await files.generateText(ctx, { threadId }, { promptMessageId });
    },
  });
  vi.useFakeTimers();
  t = convexTest(schema, { files: { decide, goOn } }, { app });
  const at = await t.run((ctx) => {
    const threadId = createThread(ctx, components.agent, { userId: "ana" });
    const { messageId: promptMessageId } = saveMessage(ctx, components.agent, { threadId, prompt: "go" });
    ctx.scheduler.runAfter(0, unsafeRef<"action">("files:goOn"), { threadId, promptMessageId });
    return { threadId };
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const page = () => t.run((ctx) => listMessages(ctx, components.agent, { threadId: at.threadId, paginationOpts: { numItems: 30, cursor: null } }).page);
  const [asked] = await page();
  const decisions = (asked!.message!.content as Array<{ type: string; approvalId: string }>).filter((p) => p.type === "tool-approval-request").map(({ approvalId }) => ({ approvalId, approved: true }));
  expect(decisions).toHaveLength(1);
  const by = (subject: string) => t.withIdentity({ subject }).mutation(unsafeRef<"mutation">("files:decide"), { threadId: at.threadId, decisions });
  await expect(by("bob")).rejects.toThrow("Not your thread");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect([removed, (await page()).length]).toEqual([[], 2]);
  await by("ana");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect([removed, (await page())[0]!.text]).toEqual([["a.txt"], "Deleted."]);
});
