// The same call made again at a prompt, over `/convex`. The first part is the public `retryReply.test.ts` of
// @convex-dev/agent 0.7.14 (src/vercel/client, commit 3d2a7be81464cb9bdde693d64dd5cc155547b554; Convex, Inc., Apache License
// 2.0, ./convex-example/LICENSE) on this package's harness, its assertions as they are. What asks for approval is in `convex-approvals.test.ts`. Not here:
// what an ended stream still lists, `failPendingSteps`, and the keys saved by an earlier beta of theirs. The second part is this entry's own.
import { actionGeneric, componentsOf, defineApp, defineSchema, mutationGeneric, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { generateText, Output, type JSONValue, type ToolSet } from "ai";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod/v4";
import { Agent, agent as component, createThread, createTool, isStepCount, listMessages, mockModel, saveMessage, saveMessages, startGeneration, type AgentComponent, type AgentOptions, type Message, type MessageDoc, type MockModelArgs } from "../src/convex.ts";
import { harness } from "./harness.ts";

type Content = NonNullable<MockModelArgs["content"]>;
const app = defineApp().use(component, { config: { search: true } });
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }) } };
const open = () => harness({ schema: defineSchema({ tables: {} }), functions, app });
let h: ReturnType<typeof open>;
beforeEach(() => void (h = open()));
const mutation = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const action = <R>(f: (ctx: ActionCtx) => Promise<R>): Promise<R> => ((act = f), h.runAction("api:act", {}) as Promise<R>);
/** Every message of a thread, oldest first. */
function docs(threadId: string): MessageDoc[] {
  const all: MessageDoc[] = [];
  for (let cursor: string | null = null; ; ) {
    const r = mutation((ctx) => listMessages(ctx, c, { threadId, paginationOpts: { numItems: 100, cursor } }));
    all.push(...r.page);
    if (r.isDone) return all.reverse();
    cursor = r.continueCursor;
  }
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const text = (text: string): Content => [{ type: "text", text }];
const call = (toolName: string, toolCallId = `${toolName}1`, input = "{}"): Content => [{ type: "tool-call", toolCallId, toolName, input }];
const result = (toolCallId: string, value: string, toolName = "ask"): Message => ({ role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value } }] });

/** An agent whose model gives these outputs in order, at a saved prompt. */
function setup(...outputs: (Content | Error)[]) {
  const counts = { model: 0, lookup: 0, usage: 0, slow: 0 };
  // The first slow call hangs, as the call of an action that died does.
  const cut = { started: () => {} };
  const prompts: unknown[] = [];
  const next = () => {
    const output = outputs[counts.model++] ?? new Error("no output queued");
    if (output instanceof Error) throw output;
    return output;
  };
  const finishReason = { unified: "stop" as const, raw: undefined };
  const languageModel = mockModel({
    doGenerate: async ({ prompt }) => (prompts.push(prompt), { content: next(), finishReason, usage, warnings: [] }),
    doStream: async () => {
      const content = next();
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            for (const part of content) {
              if (part.type === "tool-call" || part.type === "tool-result") c.enqueue(part);
              if (part.type !== "text") continue;
              c.enqueue({ type: "text-start", id: "t" });
              c.enqueue({ type: "text-delta", id: "t", delta: part.text });
              c.enqueue({ type: "text-end", id: "t" });
            }
            c.enqueue({ type: "finish", finishReason, usage });
            c.close();
          },
        }),
      };
    },
  });
  const make = (name: string, more: Partial<AgentOptions> = {}) =>
    new Agent<object, ToolSet>(c, {
      name,
      languageModel,
      stopWhen: isStepCount(3),
      callSettings: { maxRetries: 0 },
      usageHandler: async () => void counts.usage++,
      tools: {
        lookup: createTool({ inputSchema: z.object({}), execute: async () => (counts.lookup++, "found") }),
        ask: createTool({ inputSchema: z.object({}) }),
        slow: createTool({
          inputSchema: z.object({}),
          execute: async () => {
            if (counts.slow++ === 0) {
              cut.started();
              await new Promise(() => {});
            }
            return "slow";
          },
        }),
      },
      ...more,
    });
  const agent = make("a");
  const threadId = mutation((ctx) => createThread(ctx, c, {}));
  const { messageId: promptMessageId } = mutation((ctx) => agent.saveMessage(ctx, { threadId, prompt: "Go" }));
  const at = { promptMessageId };
  return {
    counts,
    cut,
    prompts,
    make,
    agent,
    other: make("b"),
    threadId,
    at,
    run: action,
    generate: (args: object = {}, by = agent) => action(async (ctx) => (await by.generateText(ctx, { threadId }, { ...at, ...args })).text),
    rows: () => docs(threadId).map((m) => [m.message?.role, m.status, m.text]),
    /** What each row says, in order: a text, or its calls and results. */
    says: () => docs(threadId).map((m) => m.text ?? (m.message!.content as Array<{ type: string; toolCallId: string }>).map((p) => `${p.type === "tool-call" ? "?" : "="}${p.toolCallId}`).join(" ")),
  };
}

describe("retryReply.test.ts", () => {
  test("a retry after the reply was saved returns it: no model call, no usage, no second reply", async () => {
    const s = setup(text("First"), text("Second"));
    expect([await s.generate(), await s.generate()]).toEqual(["First", "First"]);
    expect(s.counts).toEqual({ model: 1, lookup: 0, usage: 1, slow: 0 });
    expect(s.rows()).toEqual([
      ["user", "success", "Go"],
      ["assistant", "success", "First"],
    ]);
  });

  test("a retry of a failed reply continues after its saved tool call, and a retry after that returns the reply", async () => {
    const s = setup(call("lookup"), new Error("boom"), text("Done"));
    await expect(s.generate()).rejects.toThrow("boom");
    expect([await s.generate(), await s.generate()]).toEqual(["Done", "Done"]);
    expect(s.counts).toMatchObject({ model: 3, lookup: 1 });
  });

  test("streamText returns a finished reply too, with saved deltas and generateText's reply", async () => {
    const s = setup(text("First"), text("Second"));
    const stream = () =>
      s.run(async (ctx) => {
        const result = await s.agent.streamText(ctx, { threadId: s.threadId }, s.at, { saveStreamDeltas: true });
        await result.consumeStream();
        return result.text;
      });
    expect([await stream(), await stream(), await s.generate()]).toEqual(["First", "First", "First"]);
    expect(s.counts.model).toBe(1);
    expect(s.rows()).toHaveLength(2);
  });

  test("generateObject returns its finished object, and a text call at the prompt gets its own reply", async () => {
    const s = setup(text('{"n":1}'), text("Words"));
    const object = () => s.run(async (ctx) => (await s.agent.generateObject(ctx, { threadId: s.threadId }, { ...s.at, schema: z.object({ n: z.number() }) })).object);
    expect([await object(), await object()]).toEqual([{ n: 1 }, { n: 1 }]);
    expect(await s.generate()).toBe("Words");
  });

  test.each([
    { output: "array" as const, model: '{"elements":[{"n":1}]}', args: { output: "array" as const, schema: z.object({ n: z.number() }) }, object: [{ n: 1 }] },
    { output: "enum" as const, model: '{"result":"red"}', args: { output: "enum" as const, enum: ["red", "blue"] }, object: "red" },
    { output: "no-schema" as const, model: '{"x":1}', args: { output: "no-schema" as const }, object: { x: 1 } },
  ])("generateObject with output: $output returns its finished object again", async ({ model, args, object }) => {
    const s = setup(text(model), text("unused"));
    const run = () => s.run(async (ctx) => (await s.agent.generateObject(ctx, { threadId: s.threadId }, { ...s.at, ...(args as { output: "no-schema" }) })).object as JSONValue);
    expect([await run(), await run(), s.counts.model]).toEqual([object, object, 1]);
  });

  test("an action where two agents and a second pass answer one message is safe to run again", async () => {
    const s = setup(...["1", "2", "3", "4"].map(text));
    const job = async (now: string) => [await s.generate({ instructions: `It is ${now}` }), await s.generate({}, s.other), await s.generate({ prompt: "Shorter" })];
    expect([await job("9:00"), await job("9:01")]).toEqual([
      ["1", "2", "3"],
      ["1", "2", "3"],
    ]);
    expect([await s.generate({ regenerate: true }), await s.generate(), await s.generate({}, s.other)]).toEqual(["4", "4", "2"]);
    expect(s.counts.model).toBe(4);
  });

  test("regenerate: true replaces only its own reply: another agent's and a follow-up's stay", async () => {
    const s = setup(...["Long", "Other", "Short", "New"].map(text));
    await s.generate();
    await s.generate({}, s.other);
    await s.generate({ prompt: "Make it shorter" });
    expect(await s.generate({ regenerate: true })).toBe("New");
    expect(s.rows().map((row) => row[2])).toEqual(["Go", "Other", "Short", "New"]);
  });

  test("a retry after its action died mid-tool runs the call again", async () => {
    const s = setup(call("slow"), call("slow"), text("Done"));
    const started = new Promise<void>((resolve) => (s.cut.started = resolve));
    void s.generate().catch(() => {});
    await started;
    expect(await s.generate()).toBe("Done");
    expect(s.counts).toMatchObject({ model: 3, slow: 2 });
  });

  test("a retry of a reply waiting on a client tool's output returns it", async () => {
    const s = setup(call("ask"), text("Again"));
    await s.generate();
    await s.generate();
    expect(s.counts.model).toBe(1);
  });

  test("regenerate: true replaces a reply saved before replies had keys, and a follow-up keeps it", async () => {
    const s = setup(text("Short"), text("New"));
    mutation((ctx) => ctx.runMutation(c.messages.addMessages, { threadId: s.threadId, ...s.at, agentName: "a", messages: [{ message: { role: "assistant", content: "Old" } }] }));
    await s.generate({ prompt: "Make it shorter", regenerate: true });
    const followed = s.rows().map((row) => row[2]);
    await s.generate({ regenerate: true });
    expect([followed, s.rows().map((row) => row[2])]).toEqual([
      ["Go", "Old", "Short"],
      ["Go", "Short", "New"],
    ]);
  });

  test("a retried reply doesn't run its tools again", async () => {
    const s = setup(call("lookup"), text("Done"));
    expect([await s.generate(), await s.generate()]).toEqual(["Done", "Done"]);
    expect(s.counts).toMatchObject({ model: 2, lookup: 1 });
  });

  test("replyKey tells apart two replies whose instructions differ, and images tell apart two prompts", async () => {
    const s = setup(...["1", "2", "3", "4"].map(text));
    const image = (byte: number) => ({ prompt: [{ role: "user" as const, content: [{ type: "file" as const, data: new Uint8Array([byte]).buffer, mediaType: "image/png" }] }] });
    expect([
      await s.generate(),
      await s.generate({ instructions: "Rhyme.", replyKey: "rhyme" }),
      await s.generate(image(1)),
      await s.generate(image(2)),
      await s.generate({ instructions: "Rhyme.", replyKey: "rhyme" }),
      await s.generate(image(1)),
    ]).toEqual(["1", "2", "3", "4", "2", "3"]);
  });

  test("a retry of a reply waiting on a client tool that was removed says the client's output never came", async () => {
    const s = setup(call("ask"), text("Again"));
    await s.generate();
    const errors = await s.run(async (ctx) => {
      const result = await s.agent.generateText(ctx, { threadId: s.threadId }, { ...s.at, tools: {} });
      return result.steps.flatMap((step) => step.content.flatMap((part) => (part.type === "tool-error" ? [String(part.error)] : [])));
    });
    expect(errors).toEqual(["Error: The client's output for this call never came, and the tool ask is no longer available"]);
  });

  test("a structured-output call at a prompt a prose call answered gets its own reply", async () => {
    const s = setup(text("Words"), text('{"n":1}'));
    expect(await s.generate()).toBe("Words");
    const output = await s.run(async (ctx) => (await s.agent.generateText(ctx, { threadId: s.threadId }, { ...s.at, output: Output.object({ schema: z.object({ n: z.number() }) }) })).output);
    expect({ output, model: s.counts.model }).toEqual({ output: { n: 1 }, model: 2 });
  });

  const searched: Content = [
    { type: "tool-call", toolCallId: "search1", toolName: "web_search", input: "{}", providerExecuted: true },
    { type: "tool-result", toolCallId: "search1", toolName: "web_search", result: "results" },
    ...text("Not JSON"),
  ];
  // An executed call's step is the last when the call may take one step.
  const rejected = {
    text: { first: text("Not JSON"), steps: 3 },
    "a provider-executed call": { first: searched, steps: 3 },
    "an executed call as its last step": { first: call("lookup"), steps: 1 },
  };
  test.each([
    ["generateText", "text"],
    ["streamText", "text"],
    ["generateText", "a provider-executed call"],
    ["streamText", "a provider-executed call"],
    ["generateText", "an executed call as its last step"],
    ["streamText", "an executed call as its last step"],
  ] as const)("%s: a reply with %s the AI SDK rejects as output isn't returned again", async (method, reply) => {
    const { first, steps } = rejected[reply];
    const s = setup(first, text('{"n":1}'));
    const object = () =>
      s.run(async (ctx) => {
        const args = { ...s.at, stopWhen: isStepCount(steps), output: Output.object({ schema: z.object({ n: z.number() }) }) };
        if (method === "generateText") return (await s.agent.generateText(ctx, { threadId: s.threadId }, args)).output;
        const result = await s.agent.streamText(ctx, { threadId: s.threadId }, args);
        await result.consumeStream();
        return await result.output;
      });
    await expect(object()).rejects.toThrow("No object generated");
    const replyStatuses = s.rows().slice(1).map((row) => row[1]);
    expect(new Set(replyStatuses)).toEqual(new Set(["failed"]));
    expect({ output: await object(), model: s.counts.model }).toEqual({ output: { n: 1 }, model: 2 });
  });

  test("two agents with one replyKey keep their own replies", async () => {
    const s = setup(...["Mine", "Other", "New"].map(text));
    const key = { replyKey: "summary" };
    await s.generate(key);
    await s.generate(key, s.other);
    expect([await s.generate(key, s.other), await s.generate({ ...key, regenerate: true }), await s.generate(key, s.other)]).toEqual(["Other", "New", "Other"]);
  });

  test("two runs of the call at once save one reply", async () => {
    const s = setup(text("One"), text("Two"));
    await Promise.allSettled([s.generate(), s.generate()]);
    expect(s.rows().filter((r) => r[0] === "assistant" && r[1] === "success")).toHaveLength(1);
  });

  test("streamText with output keeps a reply that ended on a call to ask", async () => {
    const s = setup(call("ask"));
    await s.run(async (ctx) => {
      const result = await s.agent.streamText(ctx, { threadId: s.threadId }, { ...s.at, output: Output.object({ schema: z.object({ n: z.number() }) }) });
      await result.consumeStream();
      await Promise.resolve(result.output).catch(() => {});
    });
    expect(s.rows().map((row) => row[1])).toEqual(["success", "success"]);
  });

  test("a retry of a reply waiting on a call gets it back when another reply's call to the prompt reuses the call's id", async () => {
    const s = setup(call("ask", "call_0"), call("lookup", "call_0"), text("Found"));
    await s.generate({ replyKey: "waits" });
    expect(await s.generate({ replyKey: "looks" })).toBe("Found");
    const retried = await s.run(async (ctx) => {
      const result = await s.agent.generateText(ctx, { threadId: s.threadId }, { ...s.at, replyKey: "waits" });
      return { text: result.text, calls: result.toolCalls.map((part) => part.toolName) };
    });
    expect(retried).toEqual({ text: "", calls: ["ask"] });
    expect(s.counts).toMatchObject({ model: 3, lookup: 1 });
  });

  test("a retry of a reply waiting on a call gets it back after the app saves a call that reuses the call's id", async () => {
    const s = setup(call("ask"), text("Again"));
    await s.generate();
    mutation((ctx) => s.agent.saveMessage(ctx, { threadId: s.threadId, ...s.at, message: { role: "assistant", content: [{ type: "tool-call", toolCallId: "ask1", toolName: "ask", input: {} }] } }));
    const retried = await s.run(async (ctx) => (await s.agent.generateText(ctx, { threadId: s.threadId }, s.at)).toolCalls.map((part) => part.toolName));
    expect({ retried, model: s.counts.model }).toEqual({ retried: ["ask"], model: 1 });
  });

  test.each(["no parent", "the prompt as parent"])("a tool result saved by hand with %s continues the reply", async (parent) => {
    const s = setup(call("ask"), text("Answered"));
    await s.generate();
    mutation((ctx) => s.agent.saveMessage(ctx, { threadId: s.threadId, ...(parent === "no parent" ? {} : s.at), message: result("ask1", "42") }));
    expect(await s.generate()).toBe("Answered");
  });
});

// ----------------------------------------------------------------------------------------------------- this entry's own

describe("two replies with the same call ids", () => {
  test("regenerate leaves the other's result, and one the app saved for a call of its own", async () => {
    const s = setup(call("lookup", "call_0"), text("A"), call("lookup", "call_0"), text("B"), text("A2"));
    await s.generate();
    await s.generate({}, s.other);
    mutation((ctx) => saveMessages(ctx, c, { threadId: s.threadId, ...s.at, messages: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "call_0", toolName: "ask", input: {} }] }, result("call_0", "the app's")] }));
    expect(s.says()).toEqual(["Go", "?call_0", "=call_0", "A", "?call_0", "=call_0", "B", "?call_0", "=call_0"]);
    expect(await s.generate({ regenerate: true })).toBe("A2");
    expect(s.says()).toEqual(["Go", "?call_0", "=call_0", "B", "?call_0", "=call_0", "A2"]);
    expect(await s.generate({}, s.other)).toBe("B");
  });

  test("a result saved with the call's message as its prompt is for that call", async () => {
    const s = setup(call("ask", "call_0"), call("ask", "call_0"), text("A"));
    await s.generate();
    await s.generate({}, s.other);
    const mine = docs(s.threadId)[1]!._id;
    mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, promptMessageId: mine, message: result("call_0", "42") }));
    await s.generate({}, s.other); // still waits
    expect(s.counts.model).toBe(2);
    expect(await s.generate()).toBe("A");
  });

  test("a result between the call and another use of its id is the call's", async () => {
    const s = setup(call("ask", "call_0"), call("lookup", "call_0"), text("B"), text("A"));
    await s.generate();
    mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, ...s.at, message: result("call_0", "42") }));
    expect(await s.generate({}, s.other)).toBe("B");
    expect(await s.generate()).toBe("A");
  });
});

describe("regenerate after a client tool's result was answered", () => {
  test.each(["the prompt", "nothing", "the call"])("a result saved at %s: the call, its result and what answered it are replaced", async (parent) => {
    const s = setup(call("ask"), text("Old"), text("New"));
    await s.generate();
    const promptMessageId = parent === "nothing" ? undefined : parent === "the call" ? docs(s.threadId)[1]!._id : s.at.promptMessageId;
    const { messageId } = mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, promptMessageId, message: result("ask1", "42") }));
    expect(await s.generate({ promptMessageId: messageId })).toBe("Old");
    expect(s.says()).toEqual(["Go", "?ask1", "=ask1", "Old"]);
    expect(await s.generate({ regenerate: true })).toBe("New");
    expect(s.says()).toEqual(["Go", "New"]);
  });

  test.each(["the prompt", "nothing", "the call"])("saved twice at %s, before or after the answer: still one reply, and one to replace", async (parent) => {
    const s = setup(call("ask"), text("Old"), text("New"));
    await s.generate();
    const at = parent === "nothing" ? undefined : parent === "the call" ? docs(s.threadId)[1]!._id : s.at.promptMessageId;
    const save = () => mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, promptMessageId: at, message: result("ask1", "42") })).messageId;
    const promptMessageId = save();
    expect(await s.generate({ promptMessageId })).toBe("Old");
    save();
    expect(await s.generate({ regenerate: true })).toBe("New");
    expect(s.says()).toEqual(["Go", "New"]);
    expect(JSON.stringify(s.prompts[2])).not.toContain("Old");
  });

  test.each(["the prompt", "nothing", "the call"])("a late result, at %s, for a call the server answered", async (parent) => {
    const s = setup(call("lookup"), text("Old"), text("New"));
    await s.generate();
    mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, promptMessageId: parent === "nothing" ? undefined : parent === "the call" ? docs(s.threadId)[1]!._id : s.at.promptMessageId, message: result("lookup1", "late", "lookup") }));
    expect(await s.generate({ regenerate: true })).toBe("New");
    expect(s.says()).toEqual(["Go", "New"]);
    expect(JSON.stringify(s.prompts[2])).not.toContain("Old");
  });

  test("a result nothing answered yet, saved twice: not replaced", async () => {
    const s = setup(call("ask"), text("New"));
    await s.generate();
    for (let i = 0; i < 2; i++) mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, ...s.at, message: result("ask1", "42") }));
    await s.generate({ regenerate: true });
    expect(s.says()).toEqual(["Go", "?ask1", "=ask1", "=ask1", "New"]);
  });

  test("one that still waits is not replaced", async () => {
    const s = setup(call("ask"), text("New"));
    await s.generate();
    await s.generate({ regenerate: true });
    expect(s.says()).toEqual(["Go", "?ask1", "New"]);
  });
});

test("a provider's call without its result does not keep a reply open", async () => {
  const s = setup([{ type: "tool-call", toolCallId: "p1", toolName: "web_search", input: "{}", providerExecuted: true }, ...text("One")], text("Two"));
  expect([await s.generate(), await s.generate()]).toEqual(["One", "One"]);
  await s.generate({ regenerate: true });
  expect(s.says()).toEqual(["Go", "Two"]);
});

test("without its details a reply is still the same call's", async () => {
  const s = setup(text("One"), text("Two"));
  await s.generate();
  mutation((ctx) => ctx.runMutation(c.messages.purgeDetails, {}));
  await h.tick();
  expect(await s.generate()).toBe("One");
  expect(s.says()).toEqual(["Go", "One"]);
});

test("one that died, ended by hand with success, is the reply: an empty one", async () => {
  const s = setup(call("slow"), text("Another"));
  const started = new Promise<void>((resolve) => (s.cut.started = resolve));
  void s.generate().catch(() => {});
  await started;
  mutation((ctx) => s.agent.finalizeMessage(ctx, { messageId: docs(s.threadId)[1]!._id, result: { status: "success" } }));
  expect([await s.generate(), s.counts.model]).toEqual(["", 1]);
});

test("a tool that spreads its ctx has the ctx's functions, in a generation of its own too", async () => {
  const s = setup(call("sub"), text("inner"), text("outer"));
  const inner = s.other;
  const threadId = mutation((ctx) => createThread(ctx, c, {}));
  const sub = createTool({
    inputSchema: z.object({}),
    execute: async (ctx): Promise<string> => {
      await ctx.runQuery(c.threads.getThread, { threadId: s.threadId });
      return (await inner.generateText({ ...ctx, orgId: "o" } as ActionCtx, { threadId }, { prompt: "sub" })).text;
    },
  });
  expect(await s.generate({ tools: { sub } })).toBe("outer");
  expect(docs(s.threadId)[2]!.message!.content).toEqual([expect.objectContaining({ output: { type: "text", value: "inner" } })]);
  expect(docs(threadId).map((m) => m.text)).toEqual(["sub", "inner"]);
});

describe("a tool whose schema changes its input", () => {
  const n = z.object({ n: z.string().transform(Number) });
  test.each(["generateText", "streamText"] as const)("%s: the call comes back as it was, from the model's own input", async (method) => {
    const s = setup(call("count", "n1", '{"n":"5"}'));
    const go = () =>
      s.run(async (ctx) => {
        const r = await s.agent[method](ctx, { threadId: s.threadId }, { ...s.at, tools: { count: createTool({ inputSchema: n }) } });
        return ((await r.content) as Array<{ type: string; input: unknown; invalid?: boolean; dynamic?: boolean }>).map(({ type, input, invalid, dynamic }) => ({ type, input, invalid, dynamic }));
      });
    const first = await go();
    expect(first).toEqual([{ type: "tool-call", input: { n: 5 }, invalid: undefined, dynamic: undefined }]);
    expect(await go()).toEqual(first);
    expect(s.counts.model).toBe(1);
    expect(docs(s.threadId)[1]!.message!.content).toEqual([expect.objectContaining({ input: { n: 5 }, providerOptions: { convexAgent: { inputSchemaInput: '{"n":"5"}' } } })]);
  });

  test("the model of a later call does not hear of it; one whose input is the same keeps nothing", async () => {
    const s = setup([...call("count", "n1", '{"n":"5"}'), ...call("lookup")], text("Done"));
    const count = createTool({ inputSchema: n, execute: async (_ctx, input) => input.n + 1 });
    expect(await s.generate({ tools: { count, lookup: s.agent.options.tools!.lookup! } })).toBe("Done");
    expect(JSON.stringify(s.prompts[1])).toContain('"input":{"n":5}');
    expect(JSON.stringify(s.prompts)).not.toContain("convexAgent");
    expect((docs(s.threadId)[1]!.message!.content as object[])[1]).not.toHaveProperty("providerOptions");
  });

  test("a call the app repaired comes back repaired, and is not repaired again; a model of `prepareStep` is heard too", async () => {
    const s = setup(call("count", "n1", '{"m":"5"}'));
    const other = mockModel({ content: call("count", "n1", '{"m":"6"}') });
    let repairs = 0;
    const go = () =>
      s.run(async (ctx) => {
        const r = await s.agent.generateText(ctx, { threadId: s.threadId }, { ...s.at, tools: { count: createTool({ inputSchema: n }) }, prepareStep: () => ({ model: other }), repairToolCall: async ({ toolCall }) => (repairs++, { ...toolCall, input: toolCall.input.replace("m", "n") }) });
        return r.toolCalls.map((x) => [x.input, x.invalid]);
      });
    expect([await go(), await go(), repairs, s.counts.model]).toEqual([[[{ n: 6 }, undefined]], [[{ n: 6 }, undefined]], 1, 0]);
  });

  test("a model whose class has its version as a getter over a private field", async () => {
    class Private {
      #version = "v4" as const;
      #model = mockModel({ content: call("count", "n1", '{"n":"5"}') });
      get specificationVersion() {
        return this.#version;
      }
      get provider() {
        return this.#model.provider;
      }
      get modelId() {
        return this.#model.modelId;
      }
      get supportedUrls() {
        return this.#model.supportedUrls;
      }
      doGenerate: ReturnType<typeof mockModel>["doGenerate"] = (o) => this.#model.doGenerate(o);
      doStream: ReturnType<typeof mockModel>["doStream"] = (o) => this.#model.doStream(o);
    }
    const s = setup();
    const bot = s.make("a", { languageModel: new Private(), tools: { count: createTool({ inputSchema: n }) } });
    expect(await s.run(async (ctx) => (await bot.generateText(ctx, { threadId: s.threadId }, s.at)).toolCalls.map((x) => x.input))).toEqual([{ n: 5 }]);
  });

  test("a model given by its name is the AI SDK's default provider's", async () => {
    const s = setup();
    const asked: string[] = [];
    vi.stubGlobal("AI_SDK_DEFAULT_PROVIDER", { languageModel: (id: string) => (asked.push(id), mockModel({ modelId: id, content: call("count", "n1", '{"n":"5"}') })) });
    try {
      const bot = s.make("a", { languageModel: "acme/one", tools: { count: createTool({ inputSchema: n }) } });
      const go = () => s.run(async (ctx) => (await bot.generateText(ctx, { threadId: s.threadId }, s.at)).toolCalls.map((x) => [x.input, x.invalid]));
      expect([await go(), await go(), asked]).toEqual([[[{ n: 5 }, undefined]], [[{ n: 5 }, undefined]], ["acme/one"]]);
      expect(docs(s.threadId)[1]).toMatchObject({ model: "acme/one", provider: "mock-provider" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a save whose answer was lost, made again by the caller", () => {
  /** Runs the AI SDK's part by hand: `lost`, which of the component's `saveStep`s says nothing of what it did. */
  const saving = (s: ReturnType<typeof setup>, lost: number) =>
    s.run(async (ctx) => {
      let n = 0;
      const runMutation = async (ref: never, args: never) => {
        const r = await (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args);
        if ("next" in (args as object) && n++ === lost) throw new Error("lost");
        return r;
      };
      const g = await startGeneration({ ...ctx, runMutation } as unknown as ActionCtx, c, s.at, { agentName: "x", threadId: s.threadId, languageModel: "x/y", usageHandler: async () => void s.counts.usage++ });
      const save = async (word: string, next: boolean) => {
        const object = { object: word, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } as never;
        await g.save({ object }, next).catch(() => g.save({ object }, next));
      };
      await save("one", true);
      await save("two", false);
      await save("three", false);
      return g.getSavedMessages().map((m) => m.text);
    });
  test.each([0, 1, 2])("save %i", async (lost) => {
    const s = setup();
    expect(await saving(s, lost)).toEqual(['"one"', '"two"', '"three"']);
    expect(s.rows()).toEqual([["user", "success", "Go"], ...['"one"', '"two"', '"three"'].map((x) => ["assistant", "success", x])]);
    expect(s.counts.usage).toBe(3);
    expect(mutation((ctx) => ctx.runQuery(c.lib.getThread, { threadId: s.threadId }))!.usage!.totalTokens).toBe(6);
  });

  test("a step with its results", async () => {
    const s = setup([...call("lookup", "a"), ...call("lookup", "b")], text("Done"));
    let steps = 0;
    await s.run(async (ctx) => {
      const runMutation = async (ref: never, args: never) => {
        const r = await (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args);
        if ("next" in (args as object) && steps++ === 0) throw new Error("lost");
        return r;
      };
      const g = await s.agent.start({ ...ctx, runMutation } as unknown as ActionCtx, s.at, { threadId: s.threadId });
      await generateText({ ...g.args, onStepEnd: async (step) => g.save({ step }, step.stepNumber === 0).catch(() => g.save({ step }, true)) } as Parameters<typeof generateText>[0]);
    });
    expect(s.says()).toEqual(["Go", "?a ?b", "=a", "=b", "Done"]);
  });
});

describe("a reply too large for one transaction", () => {
  const big = (n: number) => String(n % 10).repeat(1_900_000);
  /** `n` calls, each with a result of 1.9 MB, one a step. */
  const large = (n: number, ...then: (Content | Error)[]) => {
    const s = setup(...Array.from({ length: n }, (_, i) => call("read", `r${i}`)), ...then);
    let i = 0;
    const agent = s.make("a", { tools: { read: createTool({ inputSchema: z.object({}), execute: async () => big(i++) }), ask: createTool({ inputSchema: z.object({}) }) }, stopWhen: isStepCount(20) });
    return { ...s, agent, generate: (args: object = {}) => s.generate(args, agent) };
  };
  const steps = (n: number) => Array.from({ length: n }, (_, i) => [`?r${i}`, `=r${i}`]).flat();

  test("goes on after an error, comes back whole, and is replaced", async () => {
    const s = large(9, new Error("boom"), text("Done"), text("New"));
    await expect(s.generate()).rejects.toThrow("boom");
    expect(await s.generate()).toBe("Done");
    expect(await s.generate()).toBe("Done");
    expect(s.counts.model).toBe(11);
    expect(await s.generate({ regenerate: true })).toBe("New");
    expect(s.says()).toEqual(["Go", "New"]);
    await h.tick();
    expect(s.says()).toEqual(["Go", "New"]);
  });

  test("another reply after it does not hide it", async () => {
    const s = large(1, text("Mine"), ...Array.from({ length: 9 }, (_, i) => call("read", `r${i}`)), text("Other"));
    let i = 0;
    const other = s.make("b", { tools: { read: createTool({ inputSchema: z.object({}), execute: async () => big(i++) }) }, stopWhen: isStepCount(20) });
    await s.generate();
    await action((ctx) => other.generateText(ctx, { threadId: s.threadId }, { ...s.at }));
    expect([await s.generate(), s.counts.model]).toEqual(["Mine", 12]);
  });

  test("a deletion that dies between two batches: no result without its call, and nothing goes on from what is left", async () => {
    const s = large(9, text("Old"), text("New"), text("Newer"));
    await s.generate();
    const died = async () => {
      let writes = 0;
      void s.run((ctx) => {
        const runMutation = async (ref: never, args: never) => {
          const r = await (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args);
          const left = s.says();
          // What is left is the reply without its end.
          expect(left).toEqual(["Go", ...steps(9), "Old"].slice(0, left.length));
          if (left.length < 20) {
            writes++;
            await new Promise(() => {});
          }
          return r;
        };
        return s.agent.generateText({ ...ctx, runMutation } as unknown as ActionCtx, { threadId: s.threadId }, { ...s.at, regenerate: true });
      });
      await vi.waitFor(() => expect(writes).toBe(1));
      expect(s.says().length).toBeGreaterThan(2);
    };
    await died();
    // The same call without `regenerate`, before the job has run: the old reply is not there for it.
    expect(await s.generate()).toBe("New");
    expect(s.says()).toEqual(["Go", "New"]);
    await h.tick();
    expect(s.says()).toEqual(["Go", "New"]);
  });

  test("a deletion whose action is gone is ended by its job", async () => {
    const s = large(9, text("Old"));
    await s.generate();
    let died = false;
    void s.run((ctx) => {
      const runMutation = async (ref: never, args: never) => {
        const r = (await (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args)) as { look?: { ids?: string[] } };
        if (r.look?.ids?.length) await (died = true, new Promise(() => {}));
        return r;
      };
      return s.agent.generateText({ ...ctx, runMutation } as unknown as ActionCtx, { threadId: s.threadId }, { ...s.at, regenerate: true });
    });
    await vi.waitFor(() => expect(died).toBe(true));
    await h.tick();
    expect(s.says()).toEqual(["Go"]);
    expect(h.sql(`SELECT "runId" FROM "agent$messages"`)).toEqual([{ runId: null }]);
  });

  /** The call with `regenerate`, held after the first transaction that deletes and leaves some; `go`: lets it go on. */
  const held = async (s: ReturnType<typeof large>) => {
    let go!: () => void;
    let deletes = false;
    const wait = new Promise<void>((resolve) => (go = resolve));
    const answer = s.run(async (ctx) => {
      const runMutation = async (ref: never, args: never) => {
        const r = (await (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args)) as { look?: { ids?: string[] } } | undefined;
        if (r?.look?.ids?.length && !deletes) await ((deletes = true), wait);
        return r;
      };
      return (await s.agent.generateText({ ...ctx, runMutation } as unknown as ActionCtx, { threadId: s.threadId }, { ...s.at, regenerate: true })).text;
    });
    await vi.waitFor(() => expect(deletes).toBe(true));
    return { answer, go };
  };

  test("two that replace it at once: the one that comes later gives the other's answer", async () => {
    const s = large(9, text("Old"), text("New"), text("Newer"));
    await s.generate();
    const first = await held(s);
    expect(await s.generate({ regenerate: true })).toBe("New");
    first.go();
    expect(await first.answer).toBe("New");
    expect([s.says(), s.counts.model]).toEqual([["Go", "New"], 11]);
    await h.tick();
    expect(s.says()).toEqual(["Go", "New"]);
  });

  test("the job of an earlier deletion does not end a later one", async () => {
    const calls = (n: number) => Array.from({ length: n }, (_, i) => call("read", `n${i}`));
    const s = large(9, text("Old"), ...calls(9), text("New"), text("Newer"));
    await s.generate();
    const first = await held(s);
    const [job] = h.jobs();
    expect(await s.generate()).toBe("New");
    await held(s); // its action goes no further
    h.mutate(job!.fn, job!.args);
    // Half deleted: not given as a finished reply, and none is deleted that was.
    expect(await s.generate()).toBe("Newer");
    await h.tick();
    expect(s.says()).toEqual(["Go", "Newer"]);
    first.go();
    expect(await first.answer).toBe("Newer");
    expect(s.says()).toEqual(["Go", "Newer"]);
  });

  test("another agent that answers a result inside it stops with the first messages deleted", async () => {
    const s = large(9, call("ask"), text("Old"), text("New"));
    await s.generate();
    const { messageId } = mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, ...s.at, message: result("ask1", "42") }));
    await s.generate({ promptMessageId: messageId });
    let started!: () => void;
    let release!: () => void;
    const isOn = new Promise<void>((resolve) => (started = resolve));
    const until = new Promise<void>((resolve) => (release = resolve));
    const slow = s.make("b", { languageModel: mockModel({ doGenerate: async () => (started(), await until, { content: text("of b"), finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] }) }) });
    const other = action((ctx) => slow.generateText(ctx, { threadId: s.threadId }, { promptMessageId: messageId })).then(
      () => "saved",
      () => "stopped",
    );
    await isOn;
    const mine = await held(s);
    expect(docs(s.threadId).filter((m) => m.status === "pending")).toEqual([]);
    release();
    expect(await other).toBe("stopped");
    mine.go();
    expect(await mine.answer).toBe("New");
    await h.tick();
    expect(s.says().filter((x) => x === "of b")).toEqual([]);
  });

  test("a deletion's job says nothing of what was asked", async () => {
    const s = large(9, text("Old"));
    await s.generate();
    const key = String(h.sql(`SELECT "runId" FROM "agent$messages" WHERE "text" = 'Old'`)[0]!.runId).split("|")[2]!;
    expect(key.length).toBeGreaterThan(10);
    await held(s);
    expect(h.jobs()).toHaveLength(1);
    expect(JSON.stringify(h.jobs())).not.toContain(key);
  });
});

describe("what the context may not have", () => {
  test("a search without a thread, and without searchOtherThreads, is refused", async () => {
    const s = setup(text("x"), text("y"));
    const mine = mutation((ctx) => createThread(ctx, c, { userId: "u" }));
    mutation((ctx) => saveMessage(ctx, c, { threadId: mine, userId: "u", prompt: "pears are secret" }));
    const go = (contextOptions: object) => s.run((ctx) => s.agent.generateText(ctx, { userId: "u" }, { prompt: "pears" }, { contextOptions: { searchOptions: { limit: 5, textSearch: true }, ...contextOptions } }));
    await expect(go({})).rejects.toThrow("specify userId or threadId");
    expect(s.counts.model).toBe(0);
    await go({ searchOtherThreads: true });
    expect(JSON.stringify(s.prompts[0])).toContain("pears are secret");
  });

  /** A row the main entry's seal has been over, with its content still there to be seen. */
  const seal = (id: string) => h.sql(`UPDATE "agent$messages" SET "sealedAt" = 1 WHERE "_id" = '${id}' RETURNING "_id"`);
  test("a sealed prompt is refused, before anything is written", async () => {
    const s = setup(text("x"), text("y"), text("z"));
    seal(s.at.promptMessageId);
    const rows = s.rows();
    await expect(s.generate()).rejects.toThrow("is sealed (zeroAccessHistory)");
    await expect(s.run((ctx) => s.agent.generateText(ctx, { threadId: s.threadId }, s.at, { storageOptions: { saveMessages: "none" } }))).rejects.toThrow("is sealed (zeroAccessHistory)");
    expect([s.counts.model, s.rows()]).toEqual([0, rows]);
  });

  test("a sealed message is not in the context, nor what is left of it", async () => {
    const s = setup(text("x"));
    const file: Message = { role: "user", content: [{ type: "text", text: "see" }, { type: "file", data: "https://x.test/a.pdf", mediaType: "application/pdf" }] };
    const { messageId } = mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, message: file }));
    seal(messageId);
    await s.run((ctx) => s.agent.generateText(ctx, { threadId: s.threadId }, { prompt: "next" }));
    expect((s.prompts[0] as Array<{ role: string; content: unknown }>).map((m) => JSON.stringify(m.content))).toEqual([expect.stringContaining("Go"), expect.stringContaining("next")]);
  });
});
