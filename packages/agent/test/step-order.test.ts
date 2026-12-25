// #637: two replies to one prompt take turns, step by step, and no two of their messages have one `stepOrder`: in every
// order in which their steps can end, with a run that dies between two steps and is run again. With one reply at a time
// it costs no row more than before.
import { describe, expect, test } from "vitest";
import { mockModel } from "../src/index.ts";
import { app, functions, models, schema } from "./app.ts";
import { harness } from "./harness.ts";

type H = ReturnType<typeof harness>;
type Row = { _id: string; stepOrder: number; role: string; status: string; crowded: number | null };
const lib = (h: H, name: string, args: unknown): any => h.mutate(`@agent/lib:${name}`, args);
const rows = (h: H): Row[] => h.sql(`SELECT "_id", "stepOrder", "role", "status", "crowded" FROM "agent$messages" ORDER BY "stepOrder", "_creationTime"`) as unknown as Row[];
const send = (h: H, threadId: string, text?: string): string => lib(h, "send", { threadId, ...(text ? { prompt: { parts: [{ type: "text", text }] } } : {}), generate: { action: "&chat:generate", agentName: "support" } }).responseId;

/** One reply, a step at a time: a step with a tool call, the tool's results, and the answer. `dies`: the assistant step (0, 1) whose first run ends half way. */
function* reply(h: H, name: string, open: () => string, dies: number | undefined, mine: string[], callId = name): Generator<void> {
  let id = open();
  mine.push(id);
  yield;
  let runId = lib(h, "start", { messageId: id, recentMessages: 5 }).runId as string;
  yield;
  for (const step of [0, 1]) {
    if (dies === step) {
      expect(lib(h, "abort", { messageId: id })).toBe(1);
      yield;
      expect(lib(h, "retry", { messageId: id })).toBe(true);
      yield;
      runId = lib(h, "start", { messageId: id, recentMessages: 5 }).runId;
      yield;
    }
    if (step === 1) {
      expect(lib(h, "finishStep", { messageId: id, runId, parts: [{ type: "text", text: name }] })).toEqual({ ok: true });
      return;
    }
    const { toolMessageId } = lib(h, "finishStep", { messageId: id, runId, parts: [{ type: "tool-call", toolCallId: callId, toolName: "lookupOrder", args: { of: name } }] });
    mine.push(toolMessageId);
    yield;
    id = lib(h, "toolResults", { messageId: toolMessageId, runId, parts: [{ type: "tool-result", toolCallId: callId, toolName: "lookupOrder", result: `of ${name}` }], next: true }).nextMessageId;
    mine.push(id);
    yield;
  }
}
/** Every order of `a` things of one kind and `b` of another. */
const orders = (a: number, b: number): string[] => (a && b ? [...orders(a - 1, b).map((x) => `a${x}`), ...orders(a, b - 1).map((x) => `b${x}`)] : ["a".repeat(a) + "b".repeat(b)]);

describe("two replies to one prompt", () => {
  // (5 turns each, 3 more for one that is run again; the first of `a` is always first: it sends the prompt.)
  test.each<[string, number | undefined, number | undefined]>([
    ["both run through", undefined, undefined],
    ["the first dies in its first step", 0, undefined],
    ["the first dies in its last step", 1, undefined],
    ["the second dies in its first step", undefined, 0],
    ["the second dies in its last step", undefined, 1],
    ["both die in their last step", 1, 1],
  ])("%s: every order of their steps", (_, first, second) => {
    const h = harness({ schema, functions, app });
    const turns = (dies: number | undefined) => (dies === undefined ? 5 : 8);
    // (Of the 495, 792 and 6435 with a run that dies, about 120: an odd step through the list takes all kinds of them.)
    const every = orders(turns(first) - 1, turns(second));
    const step = Math.floor(every.length / 120) | 1;
    const all = every.filter((_x, i) => i % step === 0);
    for (const order of all) {
      h.driver.exec(`DELETE FROM "agent$messages"`);
      const threadId = h.mutate("chat:createThread", {}) as string;
      const mine = { a: [] as string[], b: [] as string[] };
      const runs = { a: reply(h, "a", () => send(h, threadId, "hi"), first, mine.a), b: reply(h, "b", () => send(h, threadId), second, mine.b) };
      for (const who of `a${order}`) runs[who as "a" | "b"].next();
      const done = rows(h);
      expect(done.map((r) => r.stepOrder), order).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(done.every((r) => r.status === "success"), order).toBe(true);
      for (const ids of [mine.a, mine.b]) expect(done.filter((r) => ids.includes(r._id)).map((r) => r._id), order).toEqual(ids);
    }
    expect(all.length).toBeGreaterThan(90);
  });

  test("a third one too, and a message that ends is not marked", () => {
    const h = harness({ schema, functions, app });
    const threadId = h.mutate("chat:createThread", {}) as string;
    const mine: string[][] = [[], [], []];
    const runs = mine.map((ids, i) => reply(h, `r${i}`, () => send(h, threadId, i ? undefined : "hi"), undefined, ids));
    for (const who of [0, 1, 2, 2, 0, 1, 1, 0, 2, 0, 0, 1, 1, 2, 2]) runs[who]!.next();
    expect(rows(h).map((r) => r.stepOrder)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // One after the other: nothing runs when the second is sent.
    const next = h.mutate("chat:createThread", {}) as string;
    for (const text of ["hi", undefined]) for (const _ of reply(h, "x", () => send(h, next, text), undefined, []));
    expect(h.sql(`SELECT "stepOrder", "crowded" FROM "agent$messages" WHERE "thread" = '${next}' ORDER BY "stepOrder"`)).toEqual([0, 1, 2, 3, 4, 5, 6].map((stepOrder) => ({ stepOrder, crowded: null })));
  });

  test("what it costs: nothing for one reply, a read a step and one mark for each message that is passed", () => {
    const h = harness({ schema, functions, app });
    const cost = (order: string) => {
      const threadId = h.mutate("chat:createThread", {}) as string;
      const runs = { a: reply(h, "a", () => send(h, threadId, "hi"), undefined, []), b: reply(h, "b", () => send(h, threadId), undefined, []) };
      h.counters.clear();
      for (const who of order) runs[who as "a" | "b"].next();
      const of = (name: string) => h.counters.get(`@agent/lib:${name}`)!;
      return Object.fromEntries(["send", "finishStep", "toolResults"].map((n) => [n, [of(n).rowsRead, of(n).rowsWritten]]));
    };
    // [rows read, rows written]. (Before #637 the last one was send [3, 4], finishStep [8, 6], toolResults [2, 4], as the one above it.)
    expect(cost("aaaaa")).toEqual({ send: [2, 3], finishStep: [4, 3], toolResults: [1, 2] });
    expect(cost("aaaaabbbbb")).toEqual({ send: [3, 4], finishStep: [8, 6], toolResults: [2, 4] });
    expect(cost("ababababab")).toEqual({ send: [3, 5], finishStep: [10, 8], toolResults: [4, 6] });
  });
});

describe("what the model is given of a prompt with two replies", () => {
  test("a tool's results come right after its call, and a call with no result is left out", async () => {
    const h = harness({ schema, functions, app });
    const threadId = h.mutate("chat:createThread", {}) as string;
    const context = (id: string) => (lib(h, "start", { messageId: id, recentMessages: 20 }).context as Array<{ role: string; parts: Array<{ type: string; toolCallId?: string; text?: string }> }>).map((m) => `${m.role}: ${m.parts.map((p) => p.toolCallId ?? p.text).join(" ")}`);
    const a = send(h, threadId, "hi");
    const { runId } = lib(h, "start", { messageId: a, recentMessages: 5 });
    const { toolMessageId } = lib(h, "finishStep", { messageId: a, runId, parts: [{ type: "text", text: "Let me look." }, { type: "tool-call", toolCallId: "one", toolName: "lookupOrder", args: {} }] });
    // The first is at its tool: the second does not get the call.
    const b = send(h, threadId);
    expect(context(b)).toEqual(["user: hi", "assistant: Let me look."]);
    expect(lib(h, "abort", { messageId: b })).toBe(1);
    lib(h, "retry", { messageId: b });
    const { runId: other } = lib(h, "start", { messageId: b, recentMessages: 5 });
    const { nextMessageId } = lib(h, "toolResults", { messageId: toolMessageId, runId, parts: [{ type: "tool-result", toolCallId: "one", toolName: "lookupOrder", result: 1 }], next: true });
    lib(h, "finishStep", { messageId: b, runId: other, parts: [{ type: "text", text: "Second." }] });
    lib(h, "finishStep", { messageId: nextMessageId, runId, parts: [{ type: "text", text: "First." }] });
    models.current = mockModel([{ text: "ok" }]);
    expect(context(send(h, threadId, "and now?"))).toEqual(["user: hi", "assistant: Let me look. one", "tool: one", "assistant: Second.", "assistant: First.", "user: and now?"]);
  });

  type Part = { type: string; toolCallId?: string; text?: string; args?: { of: string }; result?: unknown };
  /** What a later prompt of the thread gives the model, for each size of the window. */
  const windows = (h: H, threadId: string, sizes: number[]): string[][] => {
    const id = send(h, threadId, "and now?");
    return sizes.map((recentMessages, i) => {
      if (i) {
        lib(h, "abort", { messageId: id });
        lib(h, "retry", { messageId: id });
      }
      const context = lib(h, "start", { messageId: id, recentMessages }).context as Array<{ role: string; parts: Part[] }>;
      return context.map((m) => `${m.role}: ${m.parts.map((p) => (p.type === "tool-call" ? `call ${p.toolCallId} of ${p.args?.of}` : p.type === "tool-result" ? `result ${p.toolCallId} ${String(p.result)}` : p.text)).join(", ")}`);
    });
  };
  const exchange = (id: string, name: string) => [`assistant: call ${id} of ${name}`, `tool: result ${id} of ${name}`];
  const save = (h: H, threadId: string, role: string, parts: Part[]) => lib(h, "send", { threadId, prompt: { role, parts: parts.map((p) => (p.type === "text" ? p : { ...p, toolName: "lookupOrder" })) } });

  test("both replies call their tool under one id: each result stays with its own call, in a window of any size", () => {
    const h = harness({ schema, functions, app });
    const sizes = [1, 2, 3, 4, 5, 6, 7, 8, 20];
    const every = orders(4, 5);
    for (const order of every) {
      h.driver.exec(`DELETE FROM "agent$messages"`);
      const threadId = h.mutate("chat:createThread", {}) as string;
      const runs = { a: reply(h, "a", () => send(h, threadId, "hi"), undefined, [], "lookup:0"), b: reply(h, "b", () => send(h, threadId), undefined, [], "lookup:0") };
      for (const who of `a${order}`) runs[who as "a" | "b"].next();
      const seen = windows(h, threadId, sizes);
      // The whole thread: every message, and each result right after its call.
      const whole = seen.at(-1)!;
      expect([...whole].sort(), order).toEqual(["user: hi", ...exchange("lookup:0", "a"), ...exchange("lookup:0", "b"), "assistant: a", "assistant: b", "user: and now?"].sort());
      for (const [i, context] of seen.entries()) {
        const results = context.filter((x) => x.startsWith("tool")).length;
        expect(context.filter((x) => x.startsWith("assistant: call")).length, `${order}, window of ${sizes[i]}`).toBe(results);
        for (const [at, x] of context.entries()) if (x.startsWith("tool")) expect([context[at - 1], x], `${order}, window of ${sizes[i]}`).toEqual(exchange("lookup:0", x.slice(-1)));
      }
    }
    expect(every.length).toBe(126);
  });

  test("a window that starts between a call and its result has neither", () => {
    const h = harness({ schema, functions, app });
    const threadId = h.mutate("chat:createThread", {}) as string;
    const runs = { a: reply(h, "a", () => send(h, threadId, "hi"), undefined, []), b: reply(h, "b", () => send(h, threadId), undefined, []) };
    for (const who of "aababababb") runs[who as "a" | "b"].next();
    // Rows: the prompt, a's call, b's call, a's result, b's result, a, b.
    expect(windows(h, threadId, [6, 5, 4])).toEqual([
      ["assistant: a", "assistant: b", "user: and now?"],
      ["assistant: a", "assistant: b", "user: and now?"],
      ["assistant: a", "assistant: b", "user: and now?"],
    ]);
  });

  test("rows from before `answers`: the step right before, never one of two", () => {
    const h = harness({ schema, functions, app });
    const threadId = h.mutate("chat:createThread", {}) as string;
    // One reply after the other, with the same id in each: nothing is lost.
    for (const name of ["a", "b"]) for (const _ of reply(h, name, () => send(h, threadId, name === "a" ? "hi" : undefined), undefined, [], "lookup:0"));
    h.driver.exec(`UPDATE "agent$messages" SET "answers" = NULL`);
    expect(windows(h, threadId, [20])).toEqual([["user: hi", ...exchange("lookup:0", "a"), "assistant: a", ...exchange("lookup:0", "b"), "assistant: b", "user: and now?"]]);
    // The bug of #637 put both on one step: nothing says whose the results are.
    h.driver.exec(`UPDATE "agent$messages" SET "stepOrder" = "stepOrder" - 3 WHERE "stepOrder" > 3 AND "order" = 0`);
    expect(windows(h, threadId, [20])[0]!.filter((x) => !x.startsWith("user"))).toEqual(["assistant: a", "assistant: b"]);
  });

  test("messages the app saved: a call keeps its result, in one message or in the next ones; a call without one goes alone", () => {
    const h = harness({ schema, functions, app });
    const threadId = h.mutate("chat:createThread", {}) as string;
    const call = (toolCallId: string, of: string): Part => ({ type: "tool-call", toolCallId, args: { of } });
    const result = (toolCallId: string, of: string): Part => ({ type: "tool-result", toolCallId, result: `of ${of}` });
    save(h, threadId, "user", [{ type: "text", text: "hi" }]);
    save(h, threadId, "assistant", [call("0", "own"), result("0", "own"), { type: "text", text: "done" }]);
    save(h, threadId, "assistant", [call("0", "x"), call("1", "y"), call("2", "z")]);
    save(h, threadId, "tool", [result("0", "x")]);
    save(h, threadId, "tool", [result("2", "z"), result("3", "nobody")]);
    save(h, threadId, "assistant", [call("9", "late")]);
    save(h, threadId, "user", [{ type: "text", text: "wait" }]);
    save(h, threadId, "tool", [result("9", "late")]);
    save(h, threadId, "assistant", [call("5", "never")]);
    save(h, threadId, "tool", [result("6", "nobody")]);
    expect(windows(h, threadId, [20])).toEqual([
      [
        "user: hi",
        "assistant: call 0 of own, result 0 of own, done",
        "assistant: call 0 of x, call 2 of z",
        "tool: result 0 of x",
        "tool: result 2 of z",
        ...exchange("9", "late"),
        "user: wait",
        "user: and now?",
      ],
    ]);
  });
});
