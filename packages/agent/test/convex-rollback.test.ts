// Going back from `/convex` to the main entry, or to a release without `/convex` (#239): the same tables but one, which
// stays (`packages/cli/test/schema-fingerprints.test.ts` holds the main entry's). And forward again.
import { actionGeneric, componentsOf, defineApp, defineComponent, defineSchema, mutationGeneric, unsafeRef, v, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { jsonSchema } from "ai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { functions as component, message, mutation, schema as tables } from "../src/component.ts";
import * as convex from "../src/convex.ts";
import { zeroAccessHistory } from "../src/e2ee.ts";
import { NO_SEAL_KEY, Agent, agent, mockModel, type AgentComponentApi } from "../src/index.ts";
import { harness } from "./harness.ts";

const c = componentsOf(defineApp().use(convex.agent)).agent;
const api = c as unknown as AgentComponentApi;
const main = new Agent(api, { name: "main", model: mockModel([{ text: "again" }]), action: unsafeRef("api:generate") as never });
const { publicKey } = generateHpkeKeyPair(HPKE_CLASSIC);
const answers = mockModel([{ text: "secret-answer" }]);
const stream = vi.spyOn(answers, "stream");
/** An `Agent` that seals its history. */
const sealing = new Agent(api, {
  name: "sealing",
  model: answers,
  action: unsafeRef("api:seal") as never,
  zeroAccessHistory: zeroAccessHistory({ key: () => ({ scope: "user:u", epoch: 1, wkm: "hpke-x25519", publicKey }) }),
});
const all = { numItems: 100, cursor: null };

let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }), generate: main.action(), seal: sealing.action() } };
type Driver = ReturnType<typeof harness>["driver"];
/** A shard with either entry's component; `driver`: the one another release left. */
function open(component: typeof agent | typeof convex.agent, driver?: Driver, beforeMutation?: (name: string) => Promise<void> | undefined) {
  const h = harness({ schema: defineSchema({ tables: {} }), functions, app: defineApp().use(component as typeof agent), ...(driver ? { driver } : {}), ...(beforeMutation ? { beforeMutation } : {}) });
  const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
  return { ...h, run, list: (threadId: string) => run((ctx) => convex.listMessages(ctx, c, { threadId, paginationOpts: all }).page), details: () => h.sql(`SELECT * FROM "agent$messageDetails"`).length };
}
const image = (n: number): convex.Message => ({ role: "user", content: [{ type: "text", text: `t${n}` }, { type: "image", image: `https://x.test/${n}.png` }] });
const texts = (h: ReturnType<typeof open>) => ["messages", "deltas"].flatMap((t) => h.sql(`SELECT "text" FROM "agent$${t}"`).map((r) => r.text));
beforeEach(() => void stream.mockClear());
afterEach(() => void vi.mocked(console.error).mockRestore?.());

test("back to the main entry and forward: every message is whole, with no index to wait for", async () => {
  const before = open(convex.agent);
  const [kept, gone] = before.run((ctx) => [1, 2].map((n) => {
    const threadId = convex.createThread(ctx, c, { userId: "u" });
    convex.saveMessages(ctx, c, { threadId, messages: [image(n), { role: "assistant", content: `r${n}` }] });
    return threadId;
  })) as [string, string];
  const docs = before.list(kept);

  const back = open(agent, before.driver);
  expect(back.run((ctx) => main.listMessages(ctx, { threadId: kept, paginationOpts: all })).page.map((m) => [m.role, m.text, m.parts.length])).toEqual([["assistant", "r1", 1], ["user", "t1", 1]]);
  back.run((ctx) => main.saveMessage(ctx, { threadId: kept, text: "while away" }));
  // This release does not know the details of what it deletes.
  back.run((ctx) => main.deleteThread(ctx, gone));
  await back.tick();
  expect(back.details()).toBe(4);

  // No backfill ran here: a read of an index not ready would throw `IndexNotReady`.
  const forward = open(convex.agent, before.driver);
  expect(forward.list(kept)).toEqual([expect.objectContaining({ message: { role: "user", content: "while away" } }), ...docs]);
  expect(forward.list(gone)).toEqual([]);
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect(forward.details()).toBe(2);
  expect(forward.list(kept).slice(1)).toEqual(docs);
});

// A generation's rows say whose they are in `runId`, which the main entry's component only reads of a row under way.
test("a generation of `/convex`, opened by the main entry's component and back: the same call still finds its reply", async () => {
  const says = convex.mockModel({ contentSteps: [[{ type: "tool-call", toolCallId: "a", toolName: "look", input: "{}" }], [{ type: "text", text: "found" }]] });
  const look = convex.createTool({ inputSchema: jsonSchema({}), execute: async () => "x" });
  const bot = new convex.Agent(c, { name: "bot", languageModel: says, tools: { look }, maxSteps: 3 });
  const go = (h: ReturnType<typeof open>, args: object) => ((act = (ctx) => bot.generateText(ctx, { threadId }, args)), h.runAction("api:act", {}) as Promise<{ text: string }>);
  const before = open(convex.agent);
  const threadId = before.run((ctx) => convex.createThread(ctx, c));
  const { messageId: promptMessageId } = before.run((ctx) => convex.saveMessage(ctx, c, { threadId, prompt: "go" }));
  await go(before, { promptMessageId });
  const docs = before.list(threadId);

  const back = open(agent, before.driver);
  expect(back.run((ctx) => main.listMessages(ctx, { threadId, paginationOpts: all })).page.map((m) => [m.role, m.status, m.text])).toEqual([["assistant", "success", "found"], ["tool", "success", ""], ["assistant", "success", ""], ["user", "success", "go"]]);
  const { responseId } = back.run((ctx) => main.sendMessage(ctx, { threadId, text: "and now" }));
  await back.tick();
  expect(back.run((ctx) => main.listMessages(ctx, { threadId, paginationOpts: all })).page[0]).toMatchObject({ _id: responseId, status: "success", text: "again" });

  const forward = open(convex.agent, before.driver);
  expect(forward.list(threadId).slice(2)).toEqual(docs);
  expect([(await go(forward, { promptMessageId })).text, says.doGenerateCalls.length]).toEqual(["found", 2]);
  await go(forward, { promptMessageId, regenerate: true });
  expect(forward.list(threadId).filter((m) => m.order === 0).map((m) => m.message!.role)).toEqual(["assistant", "tool", "assistant", "user"]);
});

// Two replies to one prompt (#637): `toolSteps` has a row for a tool message that another reply keeps from its step.
test("what deletes a message deletes its row of `toolSteps`; an earlier release leaves it, for purgeOrphans", async () => {
  /** An earlier release's component: it deletes messages, and knows no `toolSteps`. */
  const earlier = defineComponent({
    name: "agent",
    schema: tables,
    functions: { lib: { ...component.lib, drop: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => void ctx.db.delete(message(ctx, id)!._id) }) } },
  }) as unknown as typeof agent;
  const h = open(convex.agent);
  const lib = (name: string, args: unknown): any => h.mutate(`@agent/lib:${name}`, args);
  const beside = () => h.sql(`SELECT "_id" FROM "agent$toolSteps"`).length;
  /** A thread, and in it a tool message that is not right after its step. */
  const thread = (): [string, string] => {
    const threadId = h.run((ctx) => convex.createThread(ctx, c));
    const send = (prompt?: object): string => lib("send", { threadId, ...prompt, generate: { action: "&api:generate", agentName: "a" } }).responseId;
    const messageId = send({ prompt: { parts: [{ type: "text", text: "go" }] } });
    const { runId } = lib("start", { messageId, recentMessages: 5 });
    send();
    return [threadId, lib("finishStep", { messageId, runId, parts: [{ type: "tool-call", toolCallId: "one", toolName: "look", args: {} }] }).toolMessageId];
  };
  const [[whole], [, one], [, other], [, left], [, kept]] = [thread(), thread(), thread(), thread(), thread()];
  expect(beside()).toBe(5);
  h.run((ctx) => main.deleteThread(ctx, whole));
  expect(beside()).toBe(4);
  h.run((ctx) => ctx.runMutation(c.messages.deleteByIds, { messageIds: [one] }));
  expect(beside()).toBe(3);
  // One that the app made another message of since.
  h.run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: other, result: { status: "success" } }));
  h.run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId: other, patch: { message: { role: "user", content: "never mind" } } }));
  h.run((ctx) => ctx.runMutation(c.messages.deleteByIds, { messageIds: [other] }));
  expect(beside()).toBe(2);
  open(earlier, h.driver).mutate("@agent/lib:drop", { id: left });
  expect(beside()).toBe(2);
  const forward = open(convex.agent, h.driver);
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect(h.sql(`SELECT "_id" FROM "agent$toolSteps"`).map((r) => String(r._id).split("_").at(-1))).toEqual([kept.split("_").at(-1)]);
});

// The tables of a stream are not known there: they stay as they are, in no reader's way.
test("a reply that was streaming at the switch: read, deleted and answered again on each side", async () => {
  const bot = new convex.Agent(c, { name: "bot", languageModel: convex.mockModel({ contentSteps: [[{ type: "text", text: "One, two, three, four, five." }]], chunkDelayInMs: 1 }) });
  const deltas = { saveStreamDeltas: { throttleMs: 0 } };
  let writes = 0;
  let cut = () => {};
  const before = open(convex.agent, undefined, (name) => {
    if (!name.endsWith("streams:append") || ++writes % 5) return undefined;
    cut();
    return new Promise(() => {});
  });
  const streams = () => ["streams", "streamChunks"].map((t) => before.sql(`SELECT "_id" FROM "agent$${t}"`).length);
  const [kept, gone] = before.run((ctx) => [convex.createThread(ctx, c), convex.createThread(ctx, c)]) as [string, string];
  for (const threadId of [kept, gone]) {
    const died = new Promise<void>((r) => (cut = r));
    act = (ctx) => bot.streamText(ctx, { threadId }, { prompt: "go" }, deltas);
    void before.runAction("api:act", {});
    await died;
  }
  expect(streams()).toEqual([2, 2]);

  const back = open(agent, before.driver);
  back.run((ctx) => main.sendMessage(ctx, { threadId: kept, text: "and now" }));
  await back.tick();
  expect(back.run((ctx) => main.listMessages(ctx, { threadId: kept, paginationOpts: all })).page.map((m) => [m.role, m.status, m.text])).toEqual([["assistant", "success", "again"], ["user", "success", "and now"], ["assistant", "streaming", ""], ["user", "success", "go"]]);
  back.run((ctx) => main.deleteThread(ctx, gone));
  await back.tick();
  expect(streams()).toEqual([2, 2]);

  const forward = open(convex.agent, before.driver);
  expect([kept, gone].map((threadId) => forward.run((ctx) => convex.listStreams(ctx, c, { threadId })).length)).toEqual([1, 0]);
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect(streams()).toEqual([1, 1]);
  // Another answer to its prompt ends the one that no action writes any more, with what it had said.
  const promptMessageId = forward.list(kept).at(-1)!._id;
  act = (ctx) => bot.streamText(ctx, { threadId: kept }, { promptMessageId }, deltas);
  await forward.runAction("api:act", {});
  expect(streams()).toEqual([0, 0]);
  expect(forward.list(kept).slice(2).map((m) => [m.status, m.text])).toEqual([["success", "One, two, three, four, five."], ["failed", "One, two, "], ["success", "go"]]);
});

test("a stream whose timeout came due while away: purgeOrphans gives it another, and it ends", async () => {
  const before = open(convex.agent);
  const begin = () => {
    const threadId = before.run((ctx) => convex.createThread(ctx, c));
    const { streamId } = before.run((ctx) => ctx.runMutation(c.generations.begin, { threadId, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
    const say = (h: typeof before, start: number, parts: object[]) => h.run((ctx) => ctx.runMutation(c.streams.append, { streamId, start, end: start + 1, parts: JSON.stringify(parts), steps: start ? [] : [0] }));
    say(before, 0, [{ type: "start-step" }, { type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta: "Some." }]);
    return { threadId, say };
  };
  const one = begin();
  const back = open(agent, before.driver);
  // The job is not known there: it fails, and is not made again.
  const [job] = before.jobs();
  expect(() => back.mutate(job!.fn, job!.args)).toThrow(/not found/);
  const forward = open(convex.agent, before.driver);
  const live = begin();
  forward.advance(9 * 60_000);
  live.say(forward, 1, [{ type: "text-delta", id: "a", delta: " More." }]);
  forward.advance(2 * 60_000);
  const status = (id: string) => forward.list(id)[0]!;
  expect([one, live].map((x) => status(x.threadId).status)).toEqual(["pending", "pending"]);
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect(status(one.threadId)).toMatchObject({ status: "failed", error: "Stream timed out", text: "Some." });
  expect(status(live.threadId).status).toBe("pending");
  // One job each, whatever it had.
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect(forward.jobs()).toHaveLength(1);
  forward.advance(9 * 60_000);
  await forward.tick();
  expect(status(live.threadId)).toMatchObject({ status: "failed", text: "Some. More." });
  expect(forward.jobs()).toEqual([]);
});

// The main entry's `retry` writes another answer over a message whose details it does not know.
test("an answer made while away has nothing of the one it replaced", async () => {
  const before = open(convex.agent);
  const threadId = before.run((ctx) => convex.createThread(ctx, c));
  const { responseId } = before.run((ctx) => main.sendMessage(ctx, { threadId, text: "hi" }));
  await before.tick();
  const old = { status: "failed" as const, message: { role: "assistant" as const, content: "again", providerOptions: { p: { old: true } } }, reasoning: "old" };
  before.run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId: responseId!, patch: old }));
  expect(before.list(threadId)[0]).toMatchObject(old);

  const back = open(agent, before.driver);
  expect(back.run((ctx) => main.retry(ctx, responseId!))).toBe(true);
  await back.tick();

  const forward = open(convex.agent, before.driver);
  // The same text at the same cost, and still another message.
  const [answer] = forward.list(threadId);
  expect(answer).toMatchObject({ status: "success" });
  expect(answer!.message).toEqual({ role: "assistant", content: [{ type: "text", text: "again" }] });
  expect(answer).not.toHaveProperty("reasoning");
  // An update of it starts from what it is.
  expect(forward.run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId: responseId!, patch: { finishReason: "stop" } }))).toEqual({ ...answer, finishReason: "stop" });
});

test("purgeOrphans: also the details of a content that is no longer there", async () => {
  const before = open(convex.agent);
  const threadId = before.run((ctx) => convex.createThread(ctx, c));
  before.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: [image(1), image(2)] }));
  before.sql(`UPDATE "agent$messages" SET "error" = 'x' WHERE "order" = 0`);
  before.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  expect(before.details()).toBe(1);
  expect(before.list(threadId)[0]!.message).toEqual(image(2));
});

test("a thread being deleted goes on being deleted by the main entry", async () => {
  const before = open(convex.agent);
  const threadId = before.run((ctx) => convex.createThread(ctx, c));
  for (let i = 0; i < 5; i++) before.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: Array.from({ length: 90 }, (_, k) => image(k)) }));
  before.run((ctx) => ctx.runMutation(c.threads.deleteAllForThreadIdAsync, { threadId }));
  const [job] = before.jobs();
  expect(before.sql(`SELECT count(*) AS n FROM "agent$messages"`)).toEqual([{ n: 250 }]);

  const back = open(agent, before.driver);
  back.mutate(job!.fn, job!.args);
  await back.tick();
  expect(["messages", "threads"].flatMap((t) => back.sql(`SELECT "_id" FROM "agent$${t}"`))).toEqual([]);
});

// ------------------------------------------------------------------------------------------------- zeroAccessHistory

/** A shard where the main entry's component took a turn of `sealing`, not generated yet, and its job. */
function inFlight() {
  const h = open(agent);
  const { threadId, responseId } = h.run((ctx) => {
    const threadId = sealing.createThread(ctx, { userId: "u" });
    return { threadId, responseId: sealing.sendMessage(ctx, { threadId, text: "secret-prompt" }).responseId! };
  });
  return { h, threadId, responseId, job: h.jobs()[0]! };
}

test("a turn that was to be sealed, generated after the switch to /convex, fails with no answer stored", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { h, threadId, responseId, job } = inFlight();
  const now = open(convex.agent, h.driver);
  await now.runAction(job.fn, job.args);
  expect(now.list(threadId)[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/zeroAccessHistory is not available/), message: { content: [] } });
  expect(texts(now)).toEqual(["secret-prompt", ""]);
  // The model never saw the prompt.
  expect(stream).not.toHaveBeenCalled();
  // Back in the main entry the turn can be run again, and is sealed.
  const back = open(agent, h.driver);
  back.run((ctx) => sealing.retry(ctx, responseId));
  await back.tick();
  expect(stream).toHaveBeenCalledTimes(1);
  expect(texts(back)).toEqual(["", ""]);
});

test("a turn that failed for want of a key, and whose job runs again after the switch to /convex, is not generated", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { h, threadId, responseId, job } = inFlight();
  h.run((ctx) => {
    const { runId } = ctx.runMutation(c.lib.start, { messageId: responseId, recentMessages: 1, zeroAccess: true } as never) as unknown as { runId: string };
    ctx.runMutation(c.lib.fail, { messageId: responseId, runId, error: NO_SEAL_KEY, zeroAccess: true });
  });
  const now = open(convex.agent, h.driver);
  await now.runAction(job.fn, job.args);
  expect(stream).not.toHaveBeenCalled();
  expect(now.list(threadId)[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/zeroAccessHistory is not available/), message: { content: [] } });
});

test("a turn of another agent's, run by one that seals: no answer stored either", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const h = open(convex.agent);
  const threadId = h.run((ctx) => convex.createThread(ctx, c));
  const { responseId } = h.run((ctx) => main.sendMessage(ctx, { threadId, text: "hi" }));
  h.run((ctx) => main.abort(ctx, { messageId: responseId! }));
  h.run((ctx) => main.retry(ctx, responseId!));
  await h.runAction("api:seal", { messageId: responseId });
  expect(h.list(threadId)[0]).toMatchObject({ status: "failed", message: { content: [] } });
  expect(texts(h)).toEqual(["hi", ""]);
});

test.each(["finishStep", "toolResults", "fail"] as const)("a step running at the switch: %s stores nothing of it", (end) => {
  const { h, threadId, responseId } = inFlight();
  const { runId } = h.run((ctx) => ctx.runMutation(c.lib.start, { messageId: responseId, recentMessages: 1 })) as { runId: string };
  h.run((ctx) => ctx.runMutation(c.lib.appendDelta, { messageId: responseId, runId, seq: 0, text: "secret-answer" }));
  const step = { messageId: responseId, runId, zeroAccess: true };
  const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  const parts = [{ type: "text" as const, text: "secret-answer" }];
  const now = open(convex.agent, h.driver);
  const r = now.run((ctx): unknown => {
    if (end === "finishStep") return ctx.runMutation(c.lib.finishStep, { ...step, parts, usage });
    return end === "fail" ? ctx.runMutation(c.lib.fail, { ...step, error: "secret-answer", usage }) : ctx.runMutation(c.lib.toolResults, { ...step, parts, next: true });
  });
  expect(r).toEqual(end === "fail" ? true : { ok: false, failed: true });
  expect(now.list(threadId)[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/zeroAccessHistory is not available/) });
  expect(now.list(threadId)).toHaveLength(2);
  expect(texts(now)).toEqual(["secret-prompt", ""]);
  // What it cost is still counted.
  if (end !== "toolResults") expect(now.run((ctx) => main.getThread(ctx, threadId))!.usage).toEqual(usage);
});

describe("a run that was streaming at the switch", () => {
  /** Its reply, with what it streamed; `clear`: the tables of the component that have any of it. */
  function streaming() {
    const { h, threadId, responseId, job } = inFlight();
    const { runId } = h.run((ctx) => ctx.runMutation(c.lib.start, { messageId: responseId, recentMessages: 1 })) as { runId: string };
    h.run((ctx) => ctx.runMutation(c.lib.appendDelta, { messageId: responseId, runId, seq: 0, text: "secret-answer", reasoning: "secret-answer" }));
    const now = open(convex.agent, h.driver);
    const clear = () => ["threads", "messages", "messageDetails", "deltas"].filter((t) => now.sql(`SELECT * FROM "agent$${t}"`).some((r) => Object.values(r).some((x) => String(x).includes("secret-answer"))));
    expect(clear()).toEqual(["deltas"]);
    return { now, threadId, responseId, runId, job, clear };
  }
  const ended = (error: RegExp) => ({ status: "failed", error: expect.stringMatching(error), message: { role: "assistant", content: [] } });

  test("and died: its job, delivered again, ends it with nothing of the answer", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { now, threadId, job, clear } = streaming();
    // Not before its time: it may still be alive.
    now.advance(30 * 60_000);
    await now.runAction(job.fn, job.args);
    expect(now.list(threadId)[0]).toMatchObject({ status: "pending" });
    expect(clear()).toEqual(["deltas"]);
    now.advance(3 * 60 * 60_000);
    await now.runAction(job.fn, job.args);
    expect(now.list(threadId)[0]).toMatchObject(ended(/run expired/));
    expect(clear()).toEqual([]);
    // What the job cannot do here is said: nothing of the thread is sealed.
    expect(log.mock.calls.join()).toMatch(/zeroAccessHistory is not available/);
    expect(stream).not.toHaveBeenCalled();
  });

  test.each(["messageId", "threadId"] as const)("aborted by its agent, by %s", (by) => {
    const { now, threadId, responseId, clear } = streaming();
    expect(now.run((ctx) => sealing.abort(ctx, by === "messageId" ? { messageId: responseId } : { threadId }))).toBe(1);
    expect(now.list(threadId)[0]).toMatchObject(ended(/^aborted$/));
    expect(clear()).toEqual([]);
    // No job to seal it: there is no sealer here.
    expect(now.jobs()).toEqual([]);
  });

  test.each(["by ids", "by order"])("and alive, its prompt deleted %s", (how) => {
    const { now, threadId, responseId, runId, clear } = streaming();
    const prompt = now.list(threadId)[1]!._id;
    now.run((ctx): unknown => (how === "by ids" ? ctx.runMutation(c.messages.deleteByIds, { messageIds: [prompt] }) : ctx.runMutation(c.messages.deleteByOrder, { threadId, startOrder: 0, endOrder: 0, endStepOrder: 1 })));
    expect(now.list(threadId)).toMatchObject([ended(/^Message deleted$/)]);
    expect(clear()).toEqual([]);
    expect(now.run((ctx) => ctx.runMutation(c.lib.appendDelta, { messageId: responseId, runId, seq: 1, text: "secret-answer" }))).toBe(false);
    expect(clear()).toEqual([]);
  });
});

test("purgeDetails, before going back: the main entry seals all there is of a message", async () => {
  const before = open(convex.agent);
  const threadId = before.run((ctx) => convex.createThread(ctx, c, { userId: "u" }));
  for (let k = 0; k < 3; k++) before.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: Array.from({ length: 90 }, (_, i) => image(i)) }));
  before.run((ctx) => ctx.runMutation(c.messages.purgeDetails, {}));
  expect(before.jobs()).toHaveLength(1);
  await before.tick();
  expect(before.details()).toBe(0);
  expect(before.list(threadId)[0]!.message).toEqual({ role: "user", content: "t89" });

  const back = open(agent, before.driver);
  back.run((ctx) => sealing.sendMessage(ctx, { threadId, text: "secret-prompt" }));
  await back.tick();
  expect(new Set(texts(back))).toEqual(new Set([""]));
});

test("the main entry's seal leaves no hash of what a call of `/convex` asked for", async () => {
  const before = open(convex.agent);
  const threadId = before.run((ctx) => convex.createThread(ctx, c, { userId: "u" }));
  const { messageId: promptMessageId } = before.run((ctx) => convex.saveMessage(ctx, c, { threadId, prompt: "go" }));
  const look = convex.createTool({ inputSchema: jsonSchema({}), execute: async () => "x" });
  const languageModel = convex.mockModel({ contentSteps: [[{ type: "tool-call", toolCallId: "a", toolName: "look", input: "{}" }], [{ type: "text", text: "found" }]] });
  const bot = new convex.Agent(c, { name: "bot", languageModel, tools: { look }, maxSteps: 3, callSettings: { maxRetries: 0 } });
  const go = (args: object) => ((act = (ctx) => bot.generateText(ctx, { threadId }, args)), before.runAction("api:act", {}));
  await go({ promptMessageId, prompt: "guess me" });
  // One that failed, and one too large to be sealed: its content is dropped.
  await expect(go({ promptMessageId, prompt: "guess me too", model: convex.mockModel({ fail: true }) })).rejects.toThrow();
  const links = before.sql(`SELECT "runId" FROM "agent$messages" WHERE "runId" IS NOT NULL`).map((r) => String(r.runId).split("|"));
  const keys = new Set(links.map((l) => l[2]!));
  expect([links.length, keys.size, keys.has("")]).toEqual([4, 2, false]);
  before.sql(`UPDATE "agent$messages" SET "runId" = '|||||' WHERE "role" = 'user' RETURNING "_id"`);
  before.run((ctx) => ctx.runMutation(c.messages.purgeDetails, {}));
  await before.tick();

  const back = open(agent, before.driver);
  const found = back.sql(`SELECT "_id" FROM "agent$messages" WHERE "text" = 'found'`)[0]!._id as string;
  const { messages } = back.run((ctx) => ctx.runQuery(c.lib.turnToSeal, { messageId: found })) as { messages: Array<{ _id: string; hash: string }> };
  back.run((ctx) => ctx.runMutation(c.lib.sealTurn, { items: messages.filter((m) => m._id === found).map(({ _id: id, hash }) => ({ id, hash, unsealable: "too-large" as const })) }));
  back.run((ctx) => sealing.sendMessage(ctx, { threadId, text: "secret-prompt" }));
  await back.tick();
  expect(new Set(texts(back))).toEqual(new Set([""]));
  expect(back.sql(`SELECT "runId" FROM "agent$messages" WHERE "runId" IS NOT NULL`)).toEqual([]);
  const kept = ["threads", "messages", "messageDetails", "deltas"].flatMap((t) => back.sql(`SELECT * FROM "agent$${t}"`)).map((r) => JSON.stringify(r)).join();
  for (const key of keys) expect(kept).not.toContain(key);
});

test("a message sealed by the main entry: its doc is empty, and it is not changed", async () => {
  const { h, threadId } = inFlight();
  await h.tick();
  const now = open(convex.agent, h.driver);
  const [answer] = now.list(threadId);
  expect(answer).toMatchObject({ status: "success", message: { role: "assistant", content: [] } });
  expect(() => now.run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId: answer!._id, patch: { message: { role: "assistant", content: "clear" } } }))).toThrow(/is sealed/);
  expect(texts(now)).toEqual(["", ""]);
});

// ---------------------------------------------------------------------------------------------------------- approvals

/** A thread whose approved call was begun, by an action that died before it saved what the call gave. */
async function begunCall() {
  const ran: string[] = [];
  const pay = convex.createTool({ inputSchema: jsonSchema({}), needsApproval: true, execute: async () => (ran.push("paid"), "paid") });
  const says = convex.mockModel({ contentSteps: [[{ type: "tool-call", toolCallId: "a", toolName: "pay", input: "{}" }], [{ type: "text", text: "done" }]] });
  const bot = new convex.Agent(c, { name: "bot", languageModel: says, tools: { pay }, maxSteps: 3 });
  const go = (h: ReturnType<typeof open>, args: object) => ((act = (ctx) => bot.generateText(ctx, { threadId }, args)), h.runAction("api:act", {}) as Promise<{ text: string }>);
  let cut = false;
  const h = open(convex.agent, undefined, (name) => (cut && name.endsWith("answerApproval") ? Promise.reject(new Error("cut")) : undefined));
  const threadId = h.run((ctx) => convex.createThread(ctx, c));
  await go(h, { prompt: "go" });
  const [request] = h.list(threadId);
  const { approvalId } = (request!.message!.content as Array<{ type: string; approvalId: string }>).find((p) => p.type === "tool-approval-request")!;
  const { messageId } = h.run((ctx) => bot.approveToolCall(ctx, { threadId, approvalId }));
  cut = true;
  await expect(go(h, { promptMessageId: messageId })).rejects.toThrow("cut");
  expect(ran).toEqual(["paid"]);
  return { h, threadId, request: request!, ran, claims: () => h.sql(`SELECT * FROM "agent$approvalClaims"`).length, goOn: (at: ReturnType<typeof open>) => go(at, { promptMessageId: messageId }) };
}

test("an approved call that was begun is not run again after a time at the main entry, nor while its claim is unknown", async () => {
  const { h, threadId, ran, goOn } = await begunCall();
  const docs = h.list(threadId);
  const back = open(agent, h.driver);
  expect(back.run((ctx) => main.listMessages(ctx, { threadId, paginationOpts: all })).page.map((m) => [m.role, m.status])).toEqual([["assistant", "failed"], ["tool", "success"], ["assistant", "success"], ["user", "success"]]);
  back.run((ctx) => main.saveMessage(ctx, { threadId, text: "while away" }));

  const forward = open(convex.agent, h.driver);
  expect(forward.list(threadId).slice(1)).toEqual(docs);
  expect((await goOn(forward)).text).toBe("done");
  expect(ran).toEqual(["paid"]);
  expect(JSON.stringify(forward.list(threadId))).toContain("It may have taken effect");
});

test("a request whose claims are gone runs nothing: nobody can tell what ran", async () => {
  const { h, threadId, ran, goOn } = await begunCall();
  h.sql(`DELETE FROM "agent$approvalClaims"`);
  await goOn(open(convex.agent, h.driver));
  expect(ran).toEqual(["paid"]);
  expect(JSON.stringify(h.list(threadId))).toContain("It may have taken effect");
});

test("claims go with a thread the main entry deleted, once purgeOrphans runs, and with purgeDetails", async () => {
  const one = await begunCall();
  one.h.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await one.h.tick();
  expect(one.claims()).toBe(1);
  const back = open(agent, one.h.driver);
  back.run((ctx) => main.deleteThread(ctx, one.threadId));
  await back.tick();
  expect(one.claims()).toBe(1);
  const forward = open(convex.agent, one.h.driver);
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect([one.claims(), forward.details()]).toEqual([0, 0]);

  const two = await begunCall();
  two.h.run((ctx) => ctx.runMutation(c.messages.purgeDetails, {}));
  await two.h.tick();
  expect(two.claims()).toBe(0);
});

// A release refuses its own schema while a row has a column it does not know (`Schema migration refused`): what is new
// goes in a table of its own, or inside `content` and `fields`.
test("messageDetails has the columns of the release that made it", async () => {
  const { h } = await begunCall();
  const columns = h.sql(`SELECT * FROM "agent$messageDetails"`).flatMap((r) => [...Object.keys(r), ...Object.keys(JSON.parse(String(r._json)))]);
  expect([...new Set(columns)].filter((k) => !k.startsWith("_")).sort()).toEqual(["content", "fields", "of"]);
});

// ------------------------------------------------------------------------------------------------------- purgeOrphans

test("purgeOrphans goes through a shard in jobs, and misses none", async () => {
  const h = open(convex.agent);
  const threadId = h.run((ctx) => convex.createThread(ctx, c));
  const ids: string[] = [];
  for (let k = 0; k < 5; k++) ids.push(...h.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: Array.from({ length: 90 }, (_, i) => image(i)) }).messages.map((m) => m._id)));
  // Every other message gone as a component that knows no details deletes it.
  h.sql(`DELETE FROM "agent$messages" WHERE "_rowid" % 2 = 0`);
  const left = h.sql(`SELECT count(*) AS n FROM "agent$messages"`)[0]!.n;
  h.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  expect(h.jobs()).toHaveLength(1);
  await h.tick();
  expect(h.details()).toBe(Number(left));
  expect(ids.length).toBeGreaterThan(Number(left));
});

// A page of small details whose messages are large, and one of large details: neither fits in a transaction.
test.each<[string, (i: number) => convex.Message]>([
  ["messages", (i) => ({ role: "user", content: [{ type: "text", text: "y".repeat(900_000), providerOptions: { p: { i } } }] })],
  ["details", (i) => ({ role: "user", content: [{ type: "image", image: `${i}${"x".repeat(1_500_000)}` }] })],
])("purgeOrphans within the read budget: large %s", async (_, message) => {
  const h = open(convex.agent);
  const threadId = h.run((ctx) => convex.createThread(ctx, c));
  for (let i = 0; i < 24; i++) h.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: [message(i)] }));
  h.sql(`DELETE FROM "agent$messages" WHERE "order" % 3 = 0`);
  h.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await h.tick();
  expect(h.details()).toBe(16);
  expect(h.sql(`SELECT count(*) AS n FROM "agent$messages"`)[0]!.n).toBe(16);
});
