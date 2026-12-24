// The `Agent` of `/convex` on the real engine, with the AI SDK's own calls over scripted models: what a generation saves and
// when, what is left of one that dies, is called again, or is stopped.
import { actionGeneric, componentsOf, defineApp, defineSchema, defineTable, mutationGeneric, unsafeRef, v, type ActionCtx, type FunctionReference, type MutationCtx } from "@freecorps/ember-server";
import { dynamicTool, generateText, jsonSchema, NoObjectGeneratedError, Output, streamText, tool } from "ai";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { Agent, agent, createThread, createTool, hasSuccessfulToolCall, listMessages, listUIMessages, mockModel, saveMessage, saveMessages, startGeneration, stepCountIs, type AgentComponent, type AgentOptions, type Message, type MessageDoc, type MockModelArgs } from "../src/convex.ts";
import { harness } from "./harness.ts";

const app = defineApp().use(agent, { config: { search: true } });
const c: AgentComponent = componentsOf(app).agent;

let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = {
  api: {
    mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }),
    act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }),
    note: mutationGeneric({ args: { text: v.string() }, handler: (ctx, { text }) => (ctx.db.insert("notes" as never, { text } as never), `noted ${text}`) }),
  },
};
/** Called before each write of an action: what it returns is waited for. */
let hold: (name: string) => Promise<void> | undefined;
const open = () => harness({ schema: defineSchema({ tables: { notes: defineTable({ text: v.string() }) } }), functions, app, beforeMutation: (name) => hold(name) });
let h: ReturnType<typeof open>;
beforeEach(() => {
  hold = () => undefined;
  h = open();
});

const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const action = <R>(f: (ctx: ActionCtx) => Promise<R>): Promise<R> => ((act = f), h.runAction("api:act", {}) as Promise<R>);
const thread = (args = {}) => run((ctx) => createThread(ctx, c, args));
const ask = (threadId: string, prompt: string) => run((ctx) => saveMessage(ctx, c, { threadId, prompt }).messageId);
const list = (threadId: string): MessageDoc[] => run((ctx) => listMessages(ctx, c, { threadId, paginationOpts: { numItems: 100, cursor: null } })).page.reverse();
/** A thread in short: `order.stepOrder role status what`. */
const short = (threadId: string) =>
  list(threadId).map((m) => {
    const content = m.message?.content ?? "";
    const what = typeof content === "string" ? content : (content as Array<{ type: string; text?: string; toolCallId?: string }>).map((p) => p.text ?? `${p.type}:${p.toolCallId}`).join(" ");
    return `${m.order}.${m.stepOrder} ${m.message?.role} ${m.status === "success" ? "" : `${m.status}${m.error ? `(${m.error})` : ""} `}${what}`.trim();
  });
const stored = () => ["threads", "messages", "messageDetails", "deltas"].flatMap((t) => h.sql(`SELECT * FROM "agent$${t}"`));

const text = (t: string) => ({ type: "text" as const, text: t });
const call = (id: string, name = "find", input: object = { q: id }) => ({ type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) });
/** A model that says each of `steps` in turn. */
const model = (...steps: NonNullable<MockModelArgs["contentSteps"]>) => mockModel({ contentSteps: steps });
const make = (languageModel: AgentOptions["languageModel"], more: Partial<AgentOptions> = {}) => new Agent(c, { name: "bot", languageModel, instructions: "be brief", ...more });
const query = jsonSchema<{ q: string }>({ type: "object", properties: { q: { type: "string" } }, required: ["q"] });
const never = new Promise<never>(() => {});
const find = (found: string[] = []) => createTool({ description: "finds", inputSchema: query, execute: async (_ctx, { q }) => (found.push(q), `found ${q}`) });
const said = (m: ReturnType<typeof mockModel>, i: number) => m.doGenerateCalls[i]!.prompt.map((p) => `${p.role}: ${typeof p.content === "string" ? p.content : (p.content as Array<{ type: string; text?: string; toolCallId?: string }>).map((x) => x.text ?? `${x.type}:${x.toolCallId}`).join(" ")}`);

describe("generateText", () => {
  test("saves the prompt and its answer, with the thread before it", async () => {
    const id = thread({ userId: "u1" });
    run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "user", content: "one" }, { role: "assistant", content: "1" }] }));
    const m = model([text("2")]);
    const seen: unknown[] = [];
    const bot = make(m, { usageHandler: async (_ctx, a) => void seen.push([a.userId, a.threadId === id, a.agentName, a.model, a.provider, a.usage.totalTokens]) });
    const r = await action((ctx) => bot.generateText(ctx, { threadId: id }, { prompt: "two" }));
    expect(r.text).toBe("2");
    expect(said(m, 0)).toEqual(["system: be brief", "user: one", "assistant: 1", "user: two"]);
    expect(short(id)).toEqual(["0.0 user one", "0.1 assistant 1", "1.0 user two", "1.1 assistant 2"]);
    const [, , prompt, answer] = list(id);
    expect(r).toMatchObject({ promptMessageId: prompt!._id, messageId: prompt!._id, order: 1 });
    expect(r.savedMessages!.map((x) => x._id)).toEqual([prompt!._id, answer!._id]);
    expect(answer).toMatchObject({ userId: "u1", agentName: "bot", model: "mock-model-id", provider: "mock-provider", finishReason: "stop", usage: { promptTokens: 3, completionTokens: 10, totalTokens: 13 } });
    expect(seen).toEqual([["u1", true, "bot", "mock-model-id", "mock-provider", 13]]);
  });

  test("answers a saved message, which stays the only one", async () => {
    const id = thread();
    const promptMessageId = ask(id, "hi");
    ask(id, "later");
    const m = model([text("hello")]);
    await action((ctx) => make(m).generateText(ctx, { threadId: id }, { promptMessageId }));
    expect(said(m, 0)).toEqual(["system: be brief", "user: hi"]); // not what came after it
    expect(short(id)).toEqual(["0.0 user hi", "0.1 assistant hello", "1.0 user later"]);
  });

  test("a step under way is a pending message, in the row its answer takes", async () => {
    const id = thread();
    let answer!: () => void;
    const slow = mockModel({ doGenerate: () => new Promise((done) => (answer = () => done({ content: [text("hello")], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] }))), doStream: () => never });
    const going = action((ctx) => make(slow).generateText(ctx, { threadId: id }, { prompt: "hi" }));
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect(short(id)).toEqual(["0.0 user hi", "0.1 assistant pending"]);
    const pending = list(id)[1]!._id;
    answer();
    await going;
    expect(list(id)[1]).toMatchObject({ _id: pending, status: "success", text: "hello" });
    expect(h.sql(`SELECT "status" FROM "agent$messages"`)).toEqual([{ status: "success" }, { status: "success" }]);
  });

  test("each step of a tool's use, one row a result; its ctx has whose it is", async () => {
    const id = thread({ userId: "u1" });
    const got: unknown[] = [];
    const tools = { find: createTool({ inputSchema: query, execute: async (ctx, { q }, o) => (got.push([ctx.userId, ctx.threadId === id, ctx.promptMessageId, (ctx.agent as unknown as Agent).options.name, o.toolCallId]), `found ${q}`) }) };
    const m = model([text("let me see"), call("a"), call("b")], [text("done")]);
    const r = await action((ctx) => make(m, { tools, maxSteps: 3 }).generateText(ctx, { threadId: id }, { prompt: "go" }));
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant let me see tool-call:a tool-call:b", "0.2 tool tool-result:a", "0.3 tool tool-result:b", "0.4 assistant done"]);
    expect(got).toEqual([["u1", true, r.promptMessageId, "bot", "a"], ["u1", true, r.promptMessageId, "bot", "b"]]);
    expect(said(m, 1).slice(1)).toEqual(["user: go", "assistant: let me see tool-call:a tool-call:b", "tool: tool-result:a tool-result:b"]);
    expect(r.savedMessages!.map((x) => x._id)).toEqual(list(id).map((x) => x._id));
  });

  test("rawRequestResponseHandler: of each step", async () => {
    const id = thread();
    const seen: unknown[] = [];
    const m = model([call("a")], [text("done")]);
    const bot = make(m, { tools: { find: find() }, maxSteps: 2, rawRequestResponseHandler: async (_ctx, { request, response, agentName, threadId }) => void seen.push([agentName, threadId === id, typeof request, typeof response.id]) });
    await action((ctx) => bot.generateText(ctx, { threadId: id }, { prompt: "go" }));
    expect(seen).toEqual([["bot", true, "object", "string"], ["bot", true, "object", "string"]]);
  });

  test("a dynamic tool (MCP) is one in the UI too, and the model does not hear of the mark", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const m = model([call("a")], [text("done")]);
    const bot = make(m, { tools: { find: dynamicTool({ inputSchema: query, execute: async () => "x" }) }, maxSteps: 2 });
    await action((ctx) => bot.generateText(ctx, { threadId: id }, { promptMessageId }));
    const ui = run((ctx) => listUIMessages(ctx, c, { threadId: id, paginationOpts: { numItems: 10, cursor: null } })).page;
    expect(ui[1]!.parts[1]).toMatchObject({ type: "dynamic-tool", toolName: "find", toolCallId: "a", state: "output-available", output: "x" });
    const next = model([text("ok")]);
    await action((ctx) => make(next).generateText(ctx, { threadId: id }, { prompt: "and now" }));
    expect(said(next, 0)).toContain("tool: tool-result:a");
    expect(JSON.stringify(next.doGenerateCalls[0]!.prompt)).not.toContain("convexAgent");
  });

  test("onStepFinish and onFinish are the call's own, after the saves", async () => {
    const id = thread();
    const heard: string[] = [];
    const args = { prompt: "go", onStepFinish: () => void heard.push("step"), onFinish: () => void heard.push(`end ${short(id).length}`) };
    await action((ctx) => make(model([call("a")], [text("done")]), { tools: { find: find() }, maxSteps: 2 }).generateText(ctx, { threadId: id }, args));
    expect(heard).toEqual(["step", "step", "end 4"]);
  });

  test("one step without maxSteps or stopWhen; a call's stopWhen in place of the agent's", async () => {
    const tools = { find: find() };
    const steps = async (more: Partial<AgentOptions>, args = {}) => {
      const m = model([call("a")], [call("b")], [text("done")]);
      await action((ctx) => make(m, { tools, ...more }).generateText(ctx, { threadId: thread() }, { prompt: "go", ...args }));
      return m.doGenerateCalls.length;
    };
    expect(await steps({})).toBe(1);
    expect(await steps({ maxSteps: 2 })).toBe(2);
    expect(await steps({ stopWhen: stepCountIs(3) })).toBe(3);
    expect(await steps({ stopWhen: stepCountIs(3) }, { stopWhen: hasSuccessfulToolCall("find") })).toBe(1);
  });

  test("a model that fails: the message says so, and the error is the caller's", async () => {
    const id = thread();
    await expect(action((ctx) => make(mockModel({ fail: { error: "no quota" } })).generateText(ctx, { threadId: id }, { prompt: "hi" }, {}))).rejects.toThrow("no quota");
    expect(short(id)).toEqual(["0.0 user hi", "0.1 assistant failed(no quota)"]);
    // The next one goes on, without the failed one.
    const m = model([text("ok")]);
    await action((ctx) => make(m).generateText(ctx, { threadId: id }, { prompt: "again" }));
    expect(said(m, 0)).toEqual(["system: be brief", "user: hi", "user: again"]);
  });

  test("a second step that fails keeps the first", async () => {
    const id = thread();
    let n = 0;
    const m = mockModel({ doGenerate: async () => {
      if (n++) throw new Error("gone");
      return { content: [call("a")], finishReason: { unified: "tool-calls", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
    }, doStream: () => never });
    await expect(action((ctx) => make(m, { tools: { find: find() }, maxSteps: 3, callSettings: { maxRetries: 0 } }).generateText(ctx, { threadId: id }, { prompt: "go" }))).rejects.toThrow("gone");
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant failed(gone)"]);
  });

  test("citations: a text's are kept, those of an empty one are not; the sources are", async () => {
    const id = thread();
    const source = { type: "source" as const, sourceType: "url" as const, id: "s", url: "https://example.com/s" };
    const cited = { source, startIndex: 0, endIndex: 1, citedText: "s" };
    await action((ctx) => make(model([source, { ...text("yes"), citations: [cited] } as never])).generateText(ctx, { threadId: id }, { prompt: "go" }));
    await action((ctx) => make(model([source, { ...text(""), citations: [cited] } as never, text("no")])).generateText(ctx, { threadId: id }, { prompt: "go" }));
    const answers = list(id).filter((m) => m.message!.role === "assistant");
    expect(answers.map((m) => [m.message!.content, m.sources])).toEqual([
      [[{ ...text("yes"), citations: [cited] }], [source]],
      [[text("no")], [source]],
    ]);
  });

  test("a tool's result too large for a row: its step is not saved, and the generation fails", async () => {
    const id = thread();
    const big = createTool({ inputSchema: query, execute: async () => "x".repeat(2 << 20) });
    await expect(action((ctx) => make(model([call("a")], [text("done")]), { tools: { find: big }, maxSteps: 3 }).generateText(ctx, { threadId: id }, { prompt: "go" }))).rejects.toMatchObject({ code: "DocumentTooLarge" });
    expect(short(id)).toEqual(["0.0 user go", expect.stringMatching(/^0\.1 assistant failed\(DocumentTooLarge: .*\)$/)]);
  });

  test("saveMessages: nothing, or all that was given; without a thread nothing", async () => {
    const id = thread();
    const messages = [{ role: "user" as const, content: "a" }, { role: "assistant" as const, content: "b" }];
    await action((ctx) => make(model([text("x")])).generateText(ctx, { threadId: id }, { prompt: "hi" }, { storageOptions: { saveMessages: "none" } }));
    expect(list(id)).toEqual([]);
    const r = await action((ctx) => make(model([text("x")])).generateText(ctx, { userId: "u1" }, { prompt: "hi" }));
    await expect(action((ctx) => make(model([text("x")])).generateText(ctx, {}, { prompt: "hi" }))).rejects.toThrow("specify userId or threadId");
    expect([r.text, r.savedMessages, list(id)]).toEqual(["x", [], []]);
    await action((ctx) => make(model([text("x")])).generateText(ctx, { threadId: id }, { messages, prompt: "hi" }, { storageOptions: { saveMessages: "all" } }));
    expect(short(id)).toEqual(["0.0 user a", "0.1 assistant b", "1.0 user hi", "1.1 assistant x"]);
    await action((ctx) => make(model([text("y")])).generateText(ctx, { threadId: id }, { messages, prompt: "more" }));
    expect(short(id).slice(4)).toEqual(["2.0 user more", "2.1 assistant y"]);
  });

  test("an output that does not parse is no answer: the message fails, and the same call asks again", async () => {
    const id = thread();
    const promptMessageId = ask(id, "hi");
    const output = Output.object({ schema: jsonSchema<{ n: number }>({ type: "object", properties: { n: { type: "number" } } }) });
    const m = model([text("not json")], [text('{"n":1}')]);
    const go = () => action((ctx) => make(m).generateText(ctx, { threadId: id }, { promptMessageId, output }));
    await expect(go().then((r) => r.output)).rejects.toSatisfy((e) => NoObjectGeneratedError.isInstance(e));
    const r = await go();
    expect(r.output).toEqual({ n: 1 });
    expect(list(id).map((x) => x.status)).toEqual(["success", "failed", "success"]);
  });
});

describe("a generation that does not end", () => {
  test("an action that dies between two steps, called again: each step is saved once, and it goes on from there", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const found: string[] = [];
    const tools = { find: find(found) };
    let asked = 0;
    const dead = mockModel({ doGenerate: async () => {
      if (asked++) return never; // the action dies here
      return { content: [call("a")], finishReason: { unified: "tool-calls", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
    }, doStream: () => never });
    void action((ctx) => make(dead, { tools, maxSteps: 3 }).generateText(ctx, { threadId: id }, { promptMessageId }));
    await vi.waitFor(() => expect(asked).toBe(2));
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant pending"]);
    const m = model([text("done")]);
    const r = await action((ctx) => make(m, { tools, maxSteps: 3 }).generateText(ctx, { threadId: id }, { promptMessageId }));
    expect(r.text).toBe("done");
    expect(found).toEqual(["a"]);
    expect(said(m, 0).slice(1)).toEqual(["user: go", "assistant: tool-call:a", "tool: tool-result:a"]);
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant failed(Restarting)", "0.4 assistant done"]);
  });

  /**
   * A generation of two calls and an answer, cut at one of its writes, then the same call again. `dies`: the action is gone
   * there; `throws`: the write's error reaches it. `made`: whether the write had been made. `left`: the thread between the two;
   * `tools`: every run of a tool; `asked`: the calls to the model the second time.
   */
  const whole = ["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant tool-call:b", "0.4 tool tool-result:b", "0.5 assistant done"];
  const CUTS: Array<[write: string, k: number, made: boolean, left: { dies: string[]; throws: string[] }, tools: string, asked: number]> = [
    ["its beginning", 0, false, { dies: whole.slice(0, 1), throws: whole.slice(0, 1) }, "ab", 3],
    ["its beginning", 0, true, { dies: [...whole.slice(0, 1), "0.1 assistant pending"], throws: [...whole.slice(0, 1), "0.1 assistant pending"] }, "ab", 3],
    ["its first step", 1, false, { dies: [...whole.slice(0, 1), "0.1 assistant pending"], throws: [...whole.slice(0, 1), "0.1 assistant failed(cut)"] }, "aab", 3],
    ["its first step", 1, true, { dies: [...whole.slice(0, 3), "0.3 assistant pending"], throws: [...whole.slice(0, 3), "0.3 assistant failed(cut)"] }, "ab", 2],
    ["its second step", 2, false, { dies: [...whole.slice(0, 3), "0.3 assistant pending"], throws: [...whole.slice(0, 3), "0.3 assistant failed(cut)"] }, "abb", 2],
    ["its second step", 2, true, { dies: [...whole.slice(0, 5), "0.5 assistant pending"], throws: [...whole.slice(0, 5), "0.5 assistant failed(cut)"] }, "ab", 1],
    ["its answer", 3, false, { dies: [...whole.slice(0, 5), "0.5 assistant pending"], throws: [...whole.slice(0, 5), "0.5 assistant failed(cut)"] }, "ab", 1],
    ["its answer", 3, true, { dies: whole, throws: whole }, "ab", 0],
  ];
  describe.each(["dies", "throws"] as const)("cut at a write: the action %s", (how) => {
    test.each(CUTS)("at %s (write %i, made: %s)", async (_, k, made, left, tools, asked) => {
      const id = thread();
      const promptMessageId = ask(id, "go");
      const found: string[] = [];
      const bot = (m: AgentOptions["languageModel"]) => make(m, { tools: { find: find(found) }, maxSteps: 5, callSettings: { maxRetries: 0 } });
      let writes = 0;
      const cut = action(async (ctx) => {
        const runMutation = async (ref: never, args: never) => {
          const here = writes++ === k;
          const write = () => (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args);
          if (!here) return write();
          if (made) await write();
          if (how === "dies") return never;
          throw new Error("cut");
        };
        return bot(model([call("a")], [call("b")], [text("done")])).generateText({ ...ctx, runMutation } as unknown as ActionCtx, { threadId: id }, { promptMessageId });
      });
      if (how === "throws") await expect(cut).rejects.toThrow("cut");
      else {
        void cut;
        await vi.waitFor(() => expect([writes, short(id)]).toEqual([k + 1, left.dies]));
      }
      expect(short(id)).toEqual(left[how]);
      const answers = [[call("a")], [call("b")], [text("done")]].slice(3 - (asked || 3));
      const m = model(...answers);
      const r = await action((ctx) => bot(m).generateText(ctx, { threadId: id }, { promptMessageId }));
      expect([r.text, found.join(""), m.doGenerateCalls.length]).toEqual(["done", tools, asked]);
      // Every step is there once, in order; between them at most the row the cut one had open, failed.
      const rows = short(id);
      expect(rows.filter((x) => !x.includes("failed(")).map((x) => x.replace(/^\S+ /, ""))).toEqual(whole.map((x) => x.replace(/^\S+ /, "")));
      expect(rows.filter((x) => x.includes("failed("))).toEqual(left[how].filter((x) => /pending|failed/.test(x)).map((x) => x.replace("pending", "failed(Restarting)")));
      expect(list(id).filter((x) => x.status === "pending")).toEqual([]);
    });
  });

  test("one that comes back after another took its place saves nothing more", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    let answer!: (x: string) => void;
    const slow = mockModel({ doGenerate: () => new Promise((done) => (answer = (x) => done({ content: [text(x)], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] }))), doStream: () => never });
    const first = action((ctx) => make(slow).generateText(ctx, { threadId: id }, { promptMessageId }));
    first.catch(() => {});
    await vi.waitFor(() => expect(answer).toBeDefined());
    await action((ctx) => make(model([text("second")])).generateText(ctx, { threadId: id }, { promptMessageId }));
    answer("first");
    await expect(first).rejects.toThrow("Restarting");
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant failed(Restarting)", "0.2 assistant second"]);
  });

  test("a save whose answer is lost is not made twice", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    // The step is saved, and the action dies before it hears of it.
    const saved = action(async (ctx) => {
      const runMutation = async (ref: never, args: never) => {
        const r = await (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args);
        if ("next" in (args as object)) await never;
        return r;
      };
      return make(model([text("done")])).generateText({ ...ctx, runMutation } as unknown as ActionCtx, { threadId: id }, { promptMessageId });
    });
    void saved;
    await vi.waitFor(() => expect(short(id)).toEqual(["0.0 user go", "0.1 assistant done"]));
    const m = model([text("another")]);
    const r = await action((ctx) => make(m).generateText(ctx, { threadId: id }, { promptMessageId }));
    expect([r.text, m.doGenerateCalls.length]).toEqual(["done", 0]);
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant done"]);
  });

  test("a prompt deleted while the model answers: the answer is not saved, and nothing of it stays", async () => {
    const id = thread();
    const promptMessageId = ask(id, "a question");
    const bot: Agent = make(mockModel({ doGenerate: async () => {
      run((ctx) => bot.deleteMessage(ctx, { messageId: promptMessageId }));
      return { content: [text("a secret")], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
    }, doStream: () => never }));
    await expect(action((ctx) => bot.generateText(ctx, { threadId: id }, { promptMessageId }))).rejects.toThrow("deleted");
    expect(short(id)).toEqual(["0.1 assistant failed(Message deleted)"]);
    expect(JSON.stringify(stored(), (_, x: unknown) => (typeof x === "bigint" ? String(x) : x))).not.toMatch(/secret|question/);
  });

  test("a prompt deleted under it: the generation ends, and leaves nothing in the shard", async () => {
    const id = thread();
    const promptMessageId = ask(id, "a secret");
    const ran: string[] = [];
    const bot: Agent = make(model([call("a")], [text("done")]), { maxSteps: 3, tools: { find: createTool({ inputSchema: query, execute: async (ctx, { q }) => (ran.push(q), await ctx.runMutation(c.threads.deleteAllForThreadIdAsync, { threadId: id }), "a secret") }) } });
    await expect(action((ctx) => bot.generateText(ctx, { threadId: id }, { promptMessageId }))).rejects.toThrow();
    await h.tick();
    expect(ran).toEqual(["a"]);
    expect(stored()).toEqual([]);
  });
});

describe("the same call again", () => {
  test("gives the reply it gave, without the model; regenerate puts another in its place", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const m = model([call("a")], [text("one")], [text("two")]);
    const found: string[] = [];
    const bot = make(m, { tools: { find: find(found) }, maxSteps: 3 });
    const go = (args = {}) => action((ctx) => bot.generateText(ctx, { threadId: id }, { promptMessageId, ...args }));
    const first = await go();
    const again = await go();
    expect([again.text, again.usage.totalTokens, again.finishReason, again.savedMessages!.map((x) => x._id)]).toEqual(["one", 13, "stop", [list(id).at(-1)!._id]]);
    expect([first.text, m.doGenerateCalls.length, found]).toEqual(["one", 2, ["a"]]);
    const usage = run((ctx) => ctx.runQuery(c.lib.getThread, { threadId: id }))!.usage;
    const other = await go({ regenerate: true });
    expect(other.text).toBe("two");
    expect(said(m, 2).slice(1)).toEqual(["user: go"]);
    expect(list(id).map((x) => x.text)).toEqual(["go", "two"]);
    expect(run((ctx) => ctx.runQuery(c.lib.getThread, { threadId: id }))!.usage!.outputTokens).toBeGreaterThan(usage!.outputTokens!);
  });

  test.each([["dies", false], ["dies", true], ["throws", false], ["throws", true]] as const)("cut at its `fail`: the action %s (made: %s)", async (how, made) => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const found: string[] = [];
    const go = (ctx: ActionCtx, m: AgentOptions["languageModel"]) => make(m, { tools: { find: find(found) }, maxSteps: 3, callSettings: { maxRetries: 0 } }).generateText(ctx, { threadId: id }, { promptMessageId });
    const failing = model([call("a")]);
    const generate = failing.doGenerate.bind(failing);
    let asked = 0;
    failing.doGenerate = (o) => (asked++ ? Promise.reject(new Error("gone")) : generate(o));
    let writes = 0; // begin, the first step's save, fail
    const cut = action((ctx) => {
      const runMutation = async (ref: never, args: never) => {
        const write = () => (ctx.runMutation as (ref: never, args: never) => Promise<unknown>)(ref, args);
        if (writes++ !== 2) return write();
        if (made) await write();
        if (how === "dies") return never;
        throw new Error("cut");
      };
      return go({ ...ctx, runMutation } as unknown as ActionCtx, failing);
    });
    const saved = ["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a"];
    if (how === "throws") await expect(cut).rejects.toThrow("cut");
    else void cut;
    // Not made, the row it had open stays pending, whoever hears of it.
    await vi.waitFor(() => expect([writes, short(id)]).toEqual([3, [...saved, made ? "0.3 assistant failed(gone)" : "0.3 assistant pending"]]));
    const m = model([text("done")]);
    expect((await action((ctx) => go(ctx, m))).text).toBe("done");
    expect([found, m.doGenerateCalls.length]).toEqual([["a"], 1]);
    expect(short(id)).toEqual([...saved, `0.3 assistant failed(${made ? "gone" : "Restarting"})`, "0.4 assistant done"]);
  });

  test("regenerate that dies: the old reply is gone, and the same call goes on from the new one's steps", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const found: string[] = [];
    const go = (m: AgentOptions["languageModel"], args = {}) => action((ctx) => make(m, { tools: { find: find(found) }, maxSteps: 3 }).generateText(ctx, { threadId: id }, { promptMessageId, ...args }));
    await go(model([text("one")]));
    const dying = mockModel({ contentSteps: [[call("a")], [text("lost")]] });
    const generate = dying.doGenerate.bind(dying);
    let n = 0;
    dying.doGenerate = (o) => (n++ ? never : generate(o));
    void go(dying, { regenerate: true });
    await vi.waitFor(() => expect([n, short(id)]).toEqual([2, ["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant pending"]]));
    expect((await go(model([text("two")]), { regenerate: true })).text).toBe("two");
    expect([found, short(id)]).toEqual([["a"], ["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant failed(Restarting)", "0.4 assistant two"]]);
  });

  test("regenerate leaves what the app saved after the prompt; what answers the reply goes with it", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const bot = make(model([text("one")], [text("two")]));
    const go = (args = {}) => action((ctx) => bot.generateText(ctx, { threadId: id }, { promptMessageId, ...args }));
    const reply = (await go()).savedMessages!.at(-1)!._id;
    for (const [to, content] of [[promptMessageId, "a note"], [reply, "on the reply"]] as const) run((ctx) => saveMessage(ctx, c, { threadId: id, promptMessageId: to, message: { role: "assistant", content } }));
    await go({ regenerate: true });
    expect(short(id)).toEqual(["0.0 user go", "0.2 assistant a note", "0.3 assistant two"]);
  });

  test("another agent, another prompt for it or another replyKey has a reply of its own", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const m = model(...["1", "2", "3", "4", "5", "6"].map((x) => [text(x)]));
    const go = (name: string, args = {}) => action((ctx) => make(m, { name }).generateText(ctx, { threadId: id }, { promptMessageId, ...args })).then((r) => r.text);
    for (let i = 0; i < 2; i++) expect([await go("a"), await go("b"), await go("a", { prompt: "in French" }), await go("a", { prompt: "in Greek" }), await go("a", { replyKey: "x" }), await go("b", { replyKey: "x" })]).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(m.doGenerateCalls.length).toBe(6);
  });

  test("a call the app answers: the reply goes on once its result is saved", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const m = model([call("a", "confirm")], [text("done")]);
    const bot = make(m, { tools: { confirm: tool({ inputSchema: query }) }, maxSteps: 3 });
    const go = () => action((ctx) => bot.generateText(ctx, { threadId: id }, { promptMessageId }));
    expect((await go()).toolCalls.map((x) => x.toolCallId)).toEqual(["a"]);
    expect((await go()).toolCalls.map((x) => x.toolCallId)).toEqual(["a"]); // still not answered
    expect(m.doGenerateCalls.length).toBe(1);
    run((ctx) => saveMessage(ctx, c, { threadId: id, promptMessageId, message: { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "confirm", output: { type: "text", value: "yes" } }] } }));
    expect((await go()).text).toBe("done");
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant done"]);
  });
});

describe("streamText", () => {
  const read = async (s: AsyncIterable<string>) => {
    let all = "";
    for await (const x of s) all += x;
    return all;
  };
  test("its steps are saved, whoever reads it", async () => {
    for (const reads of [true, false]) {
      const id = thread();
      const m = model([call("a")], [text("all of it")]);
      const ended: string[] = [];
      await action(async (ctx) => {
        const r = await make(m, { tools: { find: find() }, maxSteps: 3 }).streamText(ctx, { threadId: id }, { prompt: "go", onFinish: ({ text }) => void ended.push(text) });
        if (reads) expect(await read(r.textStream)).toBe("all of it");
        await r.consumeStream();
        expect(short(id).at(-1)).toBe("0.3 assistant all of it"); // by its end
      });
      expect(short(id)).toEqual(["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant all of it"]);
      expect(ended).toEqual(["all of it"]);
    }
  });

  test("the same call again streams the same reply", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const m = model([text("one two")]);
    const go = () => action(async (ctx) => read((await make(m).streamText(ctx, { threadId: id }, { promptMessageId })).textStream));
    expect([await go(), await go(), m.doStreamCalls.length]).toEqual(["one two", "one two", 1]);
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant one two"]);
  });

  test("an error in the stream fails the message, with what the step had said", async () => {
    const id = thread();
    await action(async (ctx) => {
      const r = await make(mockModel({ content: [text("half")], fail: { error: "cut off" } })).streamText(ctx, { threadId: id }, { prompt: "go", onError: () => {} });
      await r.consumeStream();
    });
    expect(list(id)[1]).toMatchObject({ status: "failed", error: expect.stringContaining("cut off"), text: "half" });
  });

  test("an error part is of its own step: no step comes after it, and one the AI SDK tries again is not failed", async () => {
    /** The first call's stream with an error before `at`: the provider goes on after it. */
    const erring = (at: string, ...steps: Parameters<typeof model>) => {
      const m = model(...steps);
      const doStream = m.doStream.bind(m);
      let n = 0;
      m.doStream = async (o) => {
        const r = await doStream(o);
        return n++ ? r : { ...r, stream: r.stream.pipeThrough(new TransformStream({ transform: (p, k) => (p.type === at && k.enqueue({ type: "error", error: new Error("hiccup") }), k.enqueue(p)) })) };
      };
      return m;
    };
    const tools = { find: find() };
    const go = async (m: ReturnType<typeof model>, args = {}) => {
      const id = thread();
      await action(async (ctx) => (await make(m, { tools, maxSteps: 3 }).streamText(ctx, { threadId: id }, { prompt: "go", onError: () => {}, ...args })).consumeStream());
      return short(id);
    };
    // The AI SDK alone goes on to the next step; here the reply ends with the step that failed.
    const alone = erring("finish", [call("a")], [text("done")]);
    await streamText({ model: alone, prompt: "go", tools: { find: tool({ inputSchema: query, execute: () => "x" }) }, stopWhen: stepCountIs(3), onError: () => {} }).consumeStream();
    expect(alone.doStreamCalls).toHaveLength(2);
    const m = erring("finish", [call("a")], [text("done")]);
    expect(await go(m)).toEqual(["0.0 user go", "0.1 assistant failed(hiccup) tool-call:a", "0.2 tool failed(hiccup) tool-result:a"]);
    expect(m.doStreamCalls).toHaveLength(1);
    const retried = erring("text-start", [text("half")], [text("whole")]);
    expect(await go(retried, { streamRetries: 1 })).toEqual(["0.0 user go", "0.1 assistant whole"]);
    expect(retried.doStreamCalls).toHaveLength(2);
  });

  test("an abort ends it: failed, with the reason", async () => {
    const id = thread();
    const stop = new AbortController();
    const aborted = vi.fn();
    await action(async (ctx) => {
      const r = await make(mockModel({ content: [text("a b c d e f")], chunkDelayInMs: 5 })).streamText(ctx, { threadId: id }, { prompt: "go", abortSignal: stop.signal, onAbort: aborted });
      let n = 0;
      for await (const _ of r.textStream) if (++n === 2) stop.abort("enough");
      await vi.waitFor(() => expect(list(id)[1]!.status).toBe("failed"));
    });
    expect(list(id)[1]!.error).toContain("enough");
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  test("a transform that stops the stream, and one that drops its end", async () => {
    const pass = (drop: string) => () => new TransformStream({ transform: (p: { type: string }, k) => (p.type === drop ? undefined : k.enqueue(p)) });
    const id = thread();
    await action(async (ctx) => (await make(model([text("said")])).streamText(ctx, { threadId: id }, { prompt: "go", experimental_transform: pass("finish") as never })).consumeStream());
    await vi.waitFor(() => expect(short(id)).toEqual(["0.0 user go", "0.1 assistant said"]));
    const other = thread();
    const stops = ({ stopStream }: { stopStream: () => void }) => new TransformStream({ transform: (p: { type: string }, k) => (p.type === "text-delta" ? stopStream() : k.enqueue(p)) });
    await action(async (ctx) => (await make(model([text("a b c")])).streamText(ctx, { threadId: other }, { prompt: "go", experimental_transform: stops as never })).consumeStream());
    await vi.waitFor(() => expect(list(other)[1]!.status).not.toBe("pending"));
  });
});

describe("objects", () => {
  const schema = jsonSchema<{ n: number }>({ type: "object", properties: { n: { type: "number" } }, required: ["n"] });
  test("generateObject saves its JSON, and the same call gives it again", async () => {
    const id = thread();
    const promptMessageId = ask(id, "count");
    const m = model([text('{"n":1}')]);
    const go = () => action((ctx) => make(m).generateObject(ctx, { threadId: id }, { promptMessageId, schema }));
    expect([(await go()).object, (await go()).object, m.doGenerateCalls.length]).toEqual([{ n: 1 }, { n: 1 }, 1]);
    expect(short(id)).toEqual(["0.0 user count", '0.1 assistant {"n":1}']);
    expect(list(id)[1]).toMatchObject({ finishReason: "stop", usage: { totalTokens: 13 }, model: "mock-model-id" });
  });
  test("an array and an enum, again too", async () => {
    const id = thread();
    const promptMessageId = ask(id, "count");
    const array = model([text('{"elements":[{"n":1},{"n":2}]}')]);
    const one = model([text('{"result":"b"}')]);
    for (let i = 0; i < 2; i++) {
      expect((await action((ctx) => make(array).generateObject(ctx, { threadId: id }, { promptMessageId, output: "array", schema }))).object).toEqual([{ n: 1 }, { n: 2 }]);
      expect((await action((ctx) => make(one).generateObject(ctx, { threadId: id }, { promptMessageId, output: "enum", enum: ["a", "b"] }))).object).toBe("b");
    }
    expect([array.doGenerateCalls.length, one.doGenerateCalls.length]).toEqual([1, 1]);
    expect(short(id)).toEqual(["0.0 user count", '0.1 assistant [{"n":1},{"n":2}]', '0.2 assistant "b"']);
  });
  test("one that does not parse fails", async () => {
    const id = thread();
    await expect(action((ctx) => make(model([text("no")])).generateObject(ctx, { threadId: id }, { prompt: "count", schema }))).rejects.toThrow();
    expect(list(id)[1]!.status).toBe("failed");
  });
  test("streamObject", async () => {
    const id = thread();
    const read = async (r: { partialObjectStream: AsyncIterable<unknown>; object: Promise<unknown> }) => {
      for await (const _ of r.partialObjectStream);
      return r.object;
    };
    const object = await action(async (ctx) => read(await make(model([text('{"n": 1}')])).streamObject(ctx, { threadId: id }, { prompt: "count", schema })));
    expect(object).toEqual({ n: 1 });
    expect(short(id)).toEqual(["0.0 user count", '0.1 assistant {"n":1}']);
    const bad = thread();
    await expect(action(async (ctx) => read(await make(model([text("no")])).streamObject(ctx, { threadId: bad }, { prompt: "count", schema, onError: () => {} })))).rejects.toThrow();
    expect(list(bad)[1]!.status).toBe("failed");
  });
});

describe("the AI SDK called by the app", () => {
  test("startGeneration: its args, saves and end", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    const m = model([call("a")], [text("done")]);
    const saved = await action(async (ctx) => {
      const g = await startGeneration(ctx, c, { promptMessageId, tools: { find: find() }, stopWhen: stepCountIs(3) }, { agentName: "mine", threadId: id, languageModel: m });
      await generateText({ ...(g.args), onStepFinish: async (step) => g.save({ step }, step.finishReason !== "stop" || step.toolCalls.length > 0) });
      return g.getSavedMessages();
    });
    expect(saved.map((x) => x.agentName)).toEqual(["mine", "mine", "mine"]);
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant tool-call:a", "0.2 tool tool-result:a", "0.3 assistant done"]);
  });
  test("an abort or `fail` ends it, and a save after that is refused", async () => {
    for (const how of ["abort", "fail"]) {
      const id = thread();
      const stop = new AbortController();
      await action(async (ctx) => {
        const g = await make(model([text("x")])).start(ctx, { prompt: "go", abortSignal: stop.signal }, { threadId: id });
        if (how === "abort") stop.abort("enough");
        else await g.fail("enough");
        await vi.waitFor(() => expect(list(id)[1]!.status).toBe("failed"));
        const r = await generateText({ model: model([text("late")]), prompt: "x" });
        await expect(g.save({ step: r.steps[0]! })).rejects.toBeDefined();
      });
      expect(short(id)).toEqual(["0.0 user go", "0.1 assistant failed(enough)"]);
    }
  });
  test("saveStep and saveObject put what the app made after its prompt", async () => {
    const id = thread();
    const promptMessageId = ask(id, "go");
    await action(async (ctx) => {
      const bot = make(model([text("x")]));
      const r = await generateText({ model: model([text("mine")]), prompt: "x" });
      await bot.saveStep(ctx, { threadId: id, promptMessageId, step: r.steps[0]! });
    });
    expect(short(id)).toEqual(["0.0 user go", "0.1 assistant mine"]);
  });
});

describe("the agent's threads and messages", () => {
  test("in a mutation a value; in an action a thread to generate in", async () => {
    const bot = make(model([text("hello")]));
    const { threadId } = run((ctx) => bot.createThread(ctx, { userId: "u1", title: "a" }));
    expect(run((ctx) => bot.getThreadMetadata(ctx, { threadId }))).toMatchObject({ userId: "u1", title: "a" });
    const id = await action(async (ctx) => {
      const { thread: t, threadId: made } = await bot.createThread(ctx, { userId: "u2" });
      const r = await t.generateText({ prompt: "hi" });
      expect(r.savedMessages.map((m) => m.userId)).toEqual(["u2", "u2"]);
      await t.updateMetadata({ title: "b" });
      expect(await t.getMetadata()).toMatchObject({ _id: made, title: "b" });
      return made;
    });
    expect(short(id)).toEqual(["0.0 user hi", "0.1 assistant hello"]);
  });
  test("messages are the agent's; a message under way is ended, not updated; and what is deleted is gone", async () => {
    const bot = make(model([text("x")]));
    const id = thread();
    const [one, two] = run((ctx) => [bot.saveMessage(ctx, { threadId: id, prompt: "one" }), bot.saveMessages(ctx, { threadId: id, messages: [{ role: "assistant", content: "two" }] })] as const);
    expect(list(id).map((m) => m.agentName)).toEqual(["bot", "bot"]);
    await action((ctx) => bot.start(ctx, { prompt: "three" }, { threadId: id }));
    const pending = list(id).at(-1)!;
    expect(() => run((ctx) => bot.updateMessage(ctx, { messageId: pending._id, patch: { message: { role: "assistant", content: "no" }, status: "success" } }))).toThrow();
    run((ctx) => bot.finalizeMessage(ctx, { messageId: pending._id, result: { status: "failed", error: "gave up" } }));
    run((ctx) => bot.finalizeMessage(ctx, { messageId: pending._id, result: { status: "success" } })); // it ended already
    run((ctx) => bot.updateMessage(ctx, { messageId: two.messages[0]!._id, patch: { message: { role: "assistant", content: "2" }, status: "error", error: "wrong" } }));
    expect(short(id)).toEqual(["0.0 user one", "0.1 assistant failed(wrong) 2", "1.0 user three", "1.1 assistant failed(gave up)"]);
    run((ctx) => bot.deleteMessage(ctx, { messageId: one.messageId }));
    run((ctx) => bot.deleteMessageRange(ctx, { threadId: id, startOrder: 1, endOrder: 2 }));
    expect(short(id)).toEqual(["0.1 assistant failed(wrong) 2"]);
    run((ctx) => bot.deleteThreadAsync(ctx, { threadId: id }));
    await h.tick();
    expect(stored()).toEqual([]);
  });
  test("fetchContextMessages: what a generation would read", async () => {
    const id = thread();
    run((ctx) => saveMessages(ctx, c, { threadId: id, messages: ["a", "b", "c"].map((content) => ({ role: "user" as const, content })) }));
    const docs = await action((ctx) => make(model([]), { contextOptions: { recentMessages: 2 } }).fetchContextMessages(ctx, { userId: undefined, threadId: id, contextOptions: undefined }));
    expect(docs.map((d) => d.text)).toEqual(["b", "c"]);
  });
});

describe("refused before anything is written", () => {
  const go = (more: Partial<AgentOptions>, args: object = {}, options: object = {}) => async () => {
    const id = thread();
    const m = model([call("a")]);
    await expect(action((ctx) => make(m, more).generateText(ctx, { threadId: id }, { prompt: "go", ...args } as never, options))).rejects.toThrow(/not supported/);
    await expect(action((ctx) => make(m, more).streamText(ctx, { threadId: id }, { prompt: "go", ...args } as never, options))).rejects.toThrow(/not supported/);
    await expect(action((ctx) => make(m, more).start(ctx, { prompt: "go", ...args } as never, { threadId: id, ...options }))).rejects.toThrow(/not supported/);
    expect([list(id), m.doGenerateCalls.length, m.doStreamCalls.length]).toEqual([[], 0, 0]);
  };
  const execute = async () => "x";
  test("a tool that needs approval, of createTool", go({ tools: { find: createTool({ inputSchema: query, needsApproval: true, execute }) } }));
  test("one that asks when it is called", go({ tools: { find: createTool({ inputSchema: query, needsApproval: async () => false, execute }) } }));
  test("one of the AI SDK, given to the call", go({}, { tools: { find: tool({ inputSchema: query, needsApproval: true, execute }) } }));
  test("toolApproval", go({ tools: { find: find() } }, { toolApproval: { find: "user-approval" } }));
  test("saveStreamDeltas, where nothing streams or is saved", async () => {
    const id = thread();
    const m = model([call("a")]);
    const on = { saveStreamDeltas: true };
    await expect(action((ctx) => make(m).generateText(ctx, { threadId: id }, { prompt: "go" }, on as never))).rejects.toThrow("an option of a call of streamText only");
    await expect(action((ctx) => make(m).start(ctx, { prompt: "go" }, { threadId: id, ...on } as never))).rejects.toThrow("an option of a call of streamText only");
    await expect(action((ctx) => make(m).streamText(ctx, { threadId: id }, { prompt: "go" }, { ...on, storageOptions: { saveMessages: "none" } }))).rejects.toThrow("not supported");
    expect([m.doGenerateCalls.length, m.doStreamCalls.length, stored()]).toEqual([0, 0, []]);
  });
  test("what the agent is made with", () => {
    for (const k of ["embeddingModel", "textEmbeddingModel", "onSaveMessages", "zeroAccessHistory"]) expect(() => make(model([]), { [k]: {} } as never)).toThrow(`${k} is not supported`);
  });
  test("a prompt that failed, or is not there", async () => {
    const id = thread();
    const [failed] = run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "user", content: "x" }], metadata: [{ status: "failed", error: "no" }] }).messages);
    const m = model([text("x")]);
    for (const promptMessageId of [failed!._id, "nothing"]) await expect(action((ctx) => make(m).generateText(ctx, { threadId: id }, { promptMessageId }))).rejects.toThrow();
    expect([list(id).length, m.doGenerateCalls.length]).toEqual([1, 0]);
  });
});

describe("createTool", () => {
  const use = async (t: unknown, steps = [[call("a")], [text("done")]]) => {
    const id = thread({ userId: "u1" });
    await action((ctx) => make(mockModel({ contentSteps: steps }), { tools: { find: t } as never, maxSteps: 2 }).generateText(ctx, { threadId: id }, { prompt: "go" }));
    return (list(id).find((m) => m.tool && m.message!.role === "tool")!.message as Extract<Message, { role: "tool" }>).content[0] as unknown as { output: unknown };
  };
  test("one mutation in place of execute", async () => {
    const mutation = unsafeRef<"mutation">("api:note") as FunctionReference<"mutation", "public", { text: string }, string>;
    expect((await use(createTool({ inputSchema: query, mutation, mutationArgs: ({ q }, { userId }) => ({ text: `${userId}:${q}` }) }))).output).toEqual({ type: "text", value: "noted u1:a" });
    expect(h.sql("SELECT text FROM notes").map((r) => (r as { text: string }).text)).toEqual(["u1:a"]);
  });
  test("one that yields: its last output is the result", async () => {
    expect((await use(createTool({ inputSchema: query, async *execute(_ctx, { q }) { yield `${q} 1`; yield `${q} 2`; } }))).output).toEqual({ type: "text", value: "a 2" });
  });
  test("an error, and the key it does not have, are the call's result", async () => {
    expect((await use(createTool({ inputSchema: query, execute: async (): Promise<string> => { throw new Error("nope"); } }))).output).toEqual({ type: "error-text", value: "Error: nope" });
    expect((await use(createTool({ inputSchema: query, execute: async (_ctx, _i, o) => o.idempotencyKey() }))).output).toMatchObject({ type: "error-text", value: expect.stringContaining("durable") });
  });
  test("the names of before, and one without a ctx", async () => {
    expect(() => createTool({ args: query, handler: async () => 1 } as never)).toThrow("Rename it to `inputSchema`");
    expect(() => createTool({ inputSchema: query, handler: async () => 1 } as never)).toThrow("Rename it to `execute`");
    expect(() => find().execute!({ q: "a" }, {} as never)).toThrow("provide the ctx");
    expect(() => createTool({ inputSchema: query, needsApproval: true } as never)).toThrow("client tool");
  });
});

describe("context", () => {
  const history = (id: string) => run((ctx) => saveMessages(ctx, c, { threadId: id, messages: ["apples", "pears", "plums"].flatMap((x): Message[] => [{ role: "user", content: x }, { role: "assistant", content: `about ${x}` }]) }));
  const given = async (id: string, more: Partial<AgentOptions>, args = {}) => {
    const m = model([text("x")]);
    await action((ctx) => make(m, { instructions: "i", ...more }).generateText(ctx, { threadId: id }, { prompt: "pears", ...args }, { storageOptions: { saveMessages: "none" } }));
    return said(m, 0).slice(1);
  };
  test("recentMessages, search, and a contextHandler over them", async () => {
    const id = thread({ userId: "u1" });
    history(id);
    expect(await given(id, { contextOptions: { recentMessages: 2 } })).toEqual(["user: plums", "assistant: about plums", "user: pears"]);
    expect(await given(id, { contextOptions: { recentMessages: 0 } })).toEqual(["user: pears"]);
    expect(await given(id, { contextOptions: { recentMessages: 1, searchOptions: { limit: 5, textSearch: true } } })).toEqual(["user: pears", "assistant: about pears", "user: plums", "assistant: about plums", "user: pears"]);
    const seen: unknown[] = [];
    expect(await given(id, { contextOptions: { recentMessages: 1 }, contextHandler: async (_ctx, a) => (seen.push([a.userId, a.threadId === id, a.recent.length, a.inputPrompt.length]), a.allMessages.slice(-1)) })).toEqual(["user: pears"]);
    expect(seen).toEqual([["u1", true, 2, 1]]); // the order of the last one, whole
  });
  test("a search finds only what is before the message to answer, and needs the install's `search`", async () => {
    const id = thread();
    const promptMessageId = ask(id, "pears");
    run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "assistant", content: "about pears, later" }] }));
    ask(id, "more pears");
    const contextOptions = { recentMessages: 0, searchOptions: { limit: 5, textSearch: true } };
    const m = model([text("x")], [text("y")]);
    await action((ctx) => make(m, { contextOptions }).generateText(ctx, { threadId: id }, { promptMessageId }));
    expect(said(m, 0).slice(1)).toEqual(["user: pears", "assistant: about pears, later"]); // the order it is in, no search
    h = harness({ schema: defineSchema({ tables: {} }), functions, app: defineApp().use(agent) }) as typeof h;
    const other = thread();
    await expect(action((ctx) => make(m, { contextOptions }).generateText(ctx, { threadId: other }, { prompt: "pears" }))).rejects.toThrow("search is off");
    expect(list(other)).toEqual([]);
  });
  test("a search goes on past the hits it cannot use, as far as it can read", async () => {
    const pears = Array.from({ length: 400 }, () => ({ message: { role: "assistant" as const, content: "pears" }, status: "failed" as "failed" | "success" }));
    // The one to find says it once among other words: every other hit ranks before it.
    const filled = (after: typeof pears) => {
      const id = thread();
      run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "user", content: `pears ${"and other fruit ".repeat(20)}` }] }));
      const target = ask(id, "what of them?");
      for (let i = 0; i < after.length; i += 100) run((ctx) => ctx.runMutation(c.messages.addMessages, { threadId: id, messages: after.slice(i, i + 100) }));
      return (targetMessageId?: string) => run((ctx) => ctx.runQuery(c.messages.searchMessages, { threadId: id, text: "pears", limit: 5, ...(targetMessageId ? { targetMessageId } : {}) })).map((m) => m.text!.slice(0, 15)).concat(targetMessageId ? [] : [target]);
    };
    const failed = filled(pears)();
    expect(failed[0]).toBe("pears and other");
    const later = filled(pears.map((m) => ({ ...m, status: "success" })));
    const all = later();
    expect(all.slice(0, 5)).toEqual(Array(5).fill("pears"));
    expect(later(all[5])).toEqual(["pears and other"]);
    // Past what one transaction reads: nothing, and no error (the README's row).
    expect(filled([...pears, ...pears])()).toHaveLength(1);
  });
  test("a search of messages with large details gives fewer, instead of failing", () => {
    const id = thread();
    for (let i = 0; i < 8; i++) run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "assistant", content: `pears ${"x".repeat(900_000)}`, providerOptions: { p: { v: "o".repeat(1_500_000) } } }] }));
    const found = run((ctx) => ctx.runQuery(c.messages.searchMessages, { threadId: id, text: "pears", limit: 8 }));
    expect(found.length).toBeGreaterThan(1);
    expect(found.length).toBeLessThan(8);
  });
  test("a search goes on past the texts of tool calls", async () => {
    const id = thread();
    run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "user", content: `pears ${"and other fruit ".repeat(20)}` }] }));
    for (let i = 0; i < 100; i++) run((ctx) => saveMessages(ctx, c, { threadId: id, messages: [{ role: "assistant", content: [text("pears"), { type: "tool-call", toolCallId: `c${i}`, toolName: "find", input: {} }] }, { role: "tool", content: [{ type: "tool-result", toolCallId: `c${i}`, toolName: "find", output: { type: "text", value: "x" } }] }] }));
    expect(run((ctx) => ctx.runQuery(c.messages.searchMessages, { threadId: id, text: "pears", limit: 5 })).map((m) => m.text)).toEqual([expect.stringContaining("and other fruit")]);
  });
  test("vectorSearch is refused, and the model is not asked", async () => {
    const contextOptions = { searchOptions: { limit: 5, vectorSearch: true } };
    const m = model([text("x")]);
    const id = thread();
    const go = (args: object) => action((ctx) => make(m, { contextOptions }).generateText(ctx, { threadId: id }, args));
    await expect(go({ prompt: "pears" })).rejects.toThrow("searchOptions.vectorSearch is not supported");
    expect(list(id)).toEqual([]);
    // At a saved prompt the context is read once the reply is open: that fails with it.
    const promptMessageId = ask(id, "pears");
    await expect(go({ promptMessageId })).rejects.toThrow("searchOptions.vectorSearch is not supported");
    expect(short(id)).toEqual(["0.0 user pears", expect.stringMatching(/^0\.1 assistant failed\(.*searchOptions\.vectorSearch is not supported.*\)$/)]);
    expect(m.doGenerateCalls).toEqual([]);
  });
  test("of the user's other threads, only when asked", async () => {
    const other = thread({ userId: "u1" });
    history(other);
    history(thread({ userId: "u2" }));
    const id = thread({ userId: "u1" });
    const searchOptions = { limit: 5, textSearch: true };
    expect(await given(id, { contextOptions: { searchOptions } })).toEqual(["user: pears"]);
    expect(await given(id, { contextOptions: { searchOptions, searchOtherThreads: true } })).toEqual(["user: pears", "assistant: about pears", "user: pears"]);
  });
});
