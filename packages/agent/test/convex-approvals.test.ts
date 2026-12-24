// Tool calls that wait for the user, over `/convex`. The first parts are public tests of @convex-dev/agent 0.7.14
// (src/vercel/client and src/component, commit 3d2a7be81464cb9bdde693d64dd5cc155547b554; Convex, Inc., Apache License 2.0,
// ./convex-example/LICENSE) on this package's harness, their assertions as they are: `approval.test.ts`,
// `clientTools.test.ts`, the approvals of `retryReply.test.ts`, and of `approvalClaims.test.ts` what is not of a turn or a
// mutation tool that runs with its step. The last part is this entry's own: a tool that runs once, whatever dies.
import { actionGeneric, componentsOf, defineApp, defineSchema, mutationGeneric, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { generateText, Output, tool, type LanguageModelUsage, type ToolSet } from "ai";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod/v4";
import { Agent, agent as component, createThread, createTool, isStepCount, listMessages, listUIMessages, mockModel, saveMessage, stepCountIs, type AgentComponent, type AgentOptions, type Message, type MessageDoc, type MockLanguageModel, type MockModelArgs } from "../src/convex.ts";
import { harness } from "./harness.ts";

type Content = NonNullable<MockModelArgs["content"]>;
const app = defineApp().use(component);
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }) } };
/** Called before each write of an action, by its name. */
let before: (name: string, args: any) => Promise<void> | undefined;
let h: ReturnType<typeof harness>;
beforeEach(() => {
  before = () => undefined;
  h = harness({ schema: defineSchema({ tables: {} }), functions, app, beforeMutation: (name, args) => before(name.replace("@agent/", ""), args) });
});
const mutation = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const action = <R>(f: (ctx: ActionCtx) => Promise<R>): Promise<R> => ((act = f), h.runAction("api:act", {}) as Promise<R>);
type Part = { type: string; toolCallId?: string; approvalId?: string; approved?: boolean; toolName?: string; output?: { type: string; value?: unknown } };
const partsOf = (m: { message?: { content: unknown } | undefined }) => (Array.isArray(m.message?.content) ? (m.message.content as Part[]) : []);
/** Every message of a thread, oldest first. */
const docs = (threadId: string): MessageDoc[] => mutation((ctx) => listMessages(ctx, c, { threadId, paginationOpts: { numItems: 100, cursor: null } })).page.reverse();
const ui = (threadId: string) => mutation((ctx) => listUIMessages(ctx, c, { threadId, paginationOpts: { numItems: 100, cursor: null } })).page;
const resultsIn = (messages: MessageDoc[]) => messages.flatMap((m) => (m.message!.role === "tool" ? partsOf(m).filter((p) => p.type === "tool-result") : []));
const requestsIn = (messages: MessageDoc[]) => messages.flatMap((m) => partsOf(m).filter((p) => p.type === "tool-approval-request").map((p) => p.approvalId!));
const NOW = { saveStreamDeltas: { throttleMs: 0 } };

describe("approval.test.ts", () => {
  const usage: LanguageModelUsage[] = [];
  beforeEach(() => void (usage.length = 0));
  const deleteFile = createTool({ description: "Delete a file", inputSchema: z.object({ filename: z.string() }), needsApproval: () => true, execute: async (_ctx, input) => `Deleted: ${input.filename}` });
  const renameFile = createTool({ description: "Rename a file", inputSchema: z.object({ oldName: z.string(), newName: z.string() }), needsApproval: () => true, execute: async (_ctx, input) => `Renamed: ${input.oldName} → ${input.newName}` });
  // Validation rewrites `note`: validating the approved input again would rewrite it twice.
  const wire = createTool({
    description: "Wire money",
    inputSchema: z.object({ amount: z.number(), note: z.string().transform((s) => `NOTE:${s.trim().toUpperCase()}`), currency: z.string().default("USD") }),
    needsApproval: true,
    execute: async (_ctx, input) => ({ wired: input }),
  });
  const agentOf = (tools: ToolSet, calls: Array<[toolCallId: string, toolName: string, input: object]>, answer: string) =>
    new Agent(c, {
      name: "approval-test",
      tools,
      languageModel: mockModel({ contentSteps: [calls.map(([toolCallId, toolName, input]) => ({ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) })), [{ type: "text", text: answer }]] }),
      stopWhen: stepCountIs(5),
      usageHandler: async (_ctx, args) => void usage.push(args.usage),
    });
  /** Asks, answers each request, and goes on from the last answer. */
  async function flow(agent: Agent<object, any>, o: { approved?: boolean; between?: (threadId: string) => void; recentMessages?: number } = {}) {
    const threadId = mutation((ctx) => createThread(ctx, c, { userId: "u" }));
    const first = await action((ctx) => agent.generateText(ctx, { threadId }, { prompt: "go" }));
    const ids = requestsIn(first.savedMessages!);
    o.between?.(threadId);
    let messageId = "";
    for (const approvalId of ids) ({ messageId } = mutation((ctx) => (o.approved === false ? agent.denyToolCall(ctx, { threadId, approvalId, reason: "This file is important" }) : agent.approveToolCall(ctx, { threadId, approvalId }))));
    const second = await action((ctx) => agent.generateText(ctx, { threadId }, { promptMessageId: messageId }, o.recentMessages === undefined ? {} : { contextOptions: { recentMessages: o.recentMessages } }));
    return { threadId, ids, first, second, messageId, all: docs(threadId) };
  }
  const deleting = (toolCallId = "tc-approve") => agentOf({ deleteFile }, [[toolCallId, "deleteFile", { filename: "test.txt" }]], "Done! I deleted test.txt.");
  const DELETED = [{ type: "tool-result", toolCallId: "tc-approve", toolName: "deleteFile", output: { type: "text", value: "Deleted: test.txt" } }];

  test("approve: generate → approval request → approve → tool executes → final text", async () => {
    const r = await flow(deleting());
    expect([r.first.text, r.second.text]).toEqual(["", "Done! I deleted test.txt."]);
    expect(r.first.savedMessages!.length).toBeGreaterThanOrEqual(2);
    expect(r.second.savedMessages!.length).toBeGreaterThanOrEqual(1);
    expect(r.all.map((m) => m.message!.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(resultsIn(r.all)).toEqual(DELETED);
    expect(usage.length).toBeGreaterThanOrEqual(2);
    expect(usage.at(-1)!.inputTokenDetails).toBeDefined();
    expect(usage.at(-1)!.outputTokenDetails).toBeDefined();
  });

  test("deny: generate → approval request → deny → model acknowledges denial", async () => {
    const r = await flow(agentOf({ deleteFile }, [["tc-deny", "deleteFile", { filename: "secret.txt" }]], "OK, I won't delete that file."), { approved: false });
    expect([r.first.text, r.second.text]).toEqual(["", "OK, I won't delete that file."]);
    expect(r.all.map((m) => m.message!.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(usage.length).toBeGreaterThanOrEqual(2);
  });

  test("multi-tool: approve two tool calls from the same step", async () => {
    const r = await flow(agentOf({ deleteFile, renameFile }, [["tc-multi-1", "deleteFile", { filename: "old.txt" }], ["tc-multi-2", "renameFile", { oldName: "a.txt", newName: "b.txt" }]], "Done! Deleted old.txt and renamed a.txt to b.txt."));
    expect(r.ids).toHaveLength(2);
    expect([r.first.text, r.second.text]).toEqual(["", "Done! Deleted old.txt and renamed a.txt to b.txt."]);
    expect(resultsIn(r.all).map((p) => p.toolCallId).sort()).toEqual(["tc-multi-1", "tc-multi-2"]);
  });

  test("approve remains valid with an intervening thread message", async () => {
    let between = 0;
    const r = await flow(deleting(), { between: (threadId) => void (between = mutation((ctx) => saveMessage(ctx, c, { threadId, prompt: "Intervening user message" })).message.order) });
    expect(r.second.text).toBe("Done! I deleted test.txt.");
    const answer = r.all.find((m) => m._id === r.messageId)!;
    expect(answer.order).toBe(r.all.find((m) => requestsIn([m]).length)!.order);
    expect(between).toBeGreaterThan(answer.order);
  });

  test("approve continues its turn when recentMessages is 0 (#559)", async () => {
    const r = await flow(deleting(), { recentMessages: 0 });
    expect(r.second.text).toBe("Done! I deleted test.txt.");
    expect(resultsIn(r.all)).toEqual(DELETED);
  });

  test("approve runs a tool whose input schema transforms its input", async () => {
    const r = await flow(agentOf({ wire }, [["tc-wire", "wire", { amount: 7, note: "  rent  " }]], "Wired."));
    expect(resultsIn(r.all).map((p) => p.output)).toEqual([{ type: "json", value: { wired: { amount: 7, note: "NOTE:RENT", currency: "USD" } } }]);
    expect(r.second.text).toBe("Wired.");
  });
});

describe("clientTools.test.ts", () => {
  const locationInput = z.object({ precise: z.boolean() });
  const executed: string[] = [];
  const tools = {
    // (The type of a tool without `execute` is no `ToolSet`'s under `exactOptionalPropertyTypes`, which Convex's tests lack.)
    getLocation: tool({ inputSchema: locationInput }) as ToolSet[string],
    askName: tool({ inputSchema: z.object({}) }) as ToolSet[string],
    deleteFile: createTool({ inputSchema: z.object({ filename: z.string() }), needsApproval: true, execute: async (_ctx, { filename }) => (executed.push(filename), `Deleted ${filename}`) }),
    lookup: createTool({ inputSchema: z.object({ q: z.string() }), execute: async (_ctx, { q }) => `Found ${q}` }),
  };
  const byName: ToolSet = { ...tools, web_search: tool({ type: "provider", id: "test.web_search", args: {}, isProviderExecuted: true, inputSchema: z.object({}) } as never) };
  const pick = (names: string[]) => Object.fromEntries(names.map((n) => [n, byName[n]!]));
  const callIds: Record<string, string> = { getLocation: "tc-client", deleteFile: "tc-delete", lookup: "tc-server" };
  const PARIS = "You are in Paris.";
  const city = { city: "Paris" };
  function toolCall(entry: string) {
    const [toolName = "", toolCallId = callIds[toolName]!] = entry.split(":");
    return { type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(toolName === "deleteFile" ? { filename: "a.txt" } : toolName === "lookup" ? { q: "a" } : { precise: true }) };
  }
  /** An agent whose model makes the calls of `steps`, and says where they are. */
  function setup(steps = [["getLocation"]]) {
    executed.length = 0;
    const model = mockModel({ contentSteps: [...steps.map((s) => s.map((e) => (e === "text" ? { type: "text" as const, text: PARIS } : toolCall(e)))), [{ type: "text", text: PARIS }]] }) as MockLanguageModel;
    const agent = new Agent(c, { name: "client", tools, languageModel: model, stopWhen: stepCountIs(5) });
    const s = {
      agent,
      threadId: mutation((ctx) => createThread(ctx, c)),
      start: async () => {
        await action((ctx) => agent.generateText(ctx, { threadId: s.threadId }, { prompt: "Where am I?" }));
        return s;
      },
      go: async (promptMessageId: string | undefined, args: object = {}, by: Agent<object, any> = agent) => {
        const { text } = await action((ctx) => by.generateText(ctx, { threadId: s.threadId }, { promptMessageId, ...args }));
        return { text, prompt: JSON.parse(JSON.stringify(model.doGenerateCalls.at(-1)!.prompt)) as any[] };
      },
      output: (o: object = {}, by: Agent<object, any> = agent) => mutation((ctx) => by.addToolOutput(ctx, { threadId: s.threadId, tool: "getLocation", toolCallId: "tc-client", output: city, ...o } as never)),
      decide: (approved = true) => {
        const [approvalId] = requestsIn(docs(s.threadId));
        return mutation((ctx) => agent[approved ? "approveToolCall" : "denyToolCall"](ctx, { threadId: s.threadId, approvalId: approvalId! }));
      },
      /** Past the check of `addToolOutput`, as an app calling the component can. */
      componentOutput: (toolName: string) => mutation((ctx) => ctx.runMutation(c.messages.respondToToolCallApprovals, { threadId: s.threadId, decisions: [], outputs: [{ toolCallId: callIds[toolName]!, toolName, output: { type: "json", value: city } }] })),
      onFirst: (message: Message) => mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, promptMessageId: docs(s.threadId)[0]!._id, message })),
      rows: () => docs(s.threadId).map((m) => `${m.order}.${m.stepOrder} ${m.status} ${m.message!.role}:${partsOf(m).map((p) => p.type).join(",") || "text"}`),
      results: () => resultsIn(docs(s.threadId)),
      toolParts: () => ui(s.threadId).flatMap((m) => m.parts).filter((p) => p.type === "tool-getLocation"),
    };
    return s;
  }
  const roles = (prompt: any[]) => prompt.filter((m) => m.role !== "system").map((m) => [m.role, ...(Array.isArray(m.content) ? m.content.map((p: any) => p.type) : [])].join(":"));
  /** Providers with strict turns need each call answered by the very next message. */
  function expectEveryCallAnsweredNext(prompt: any[]) {
    for (const [i, m] of prompt.entries()) {
      const calls = m.role === "assistant" && Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "tool-call" && !p.providerExecuted).map((p: any) => p.toolCallId) : [];
      if (!calls.length) continue;
      expect(prompt[i + 1]?.role).toBe("tool");
      expect(prompt[i + 1].content.filter((p: any) => p.type === "tool-result").map((p: any) => p.toolCallId).sort()).toEqual([...calls].sort());
    }
  }

  test("createTool defines a client tool without execute, but not one that needs approval", () => {
    expect(createTool({ inputSchema: locationInput }).execute).toBeUndefined();
    expect(() => createTool({ inputSchema: locationInput, needsApproval: true })).toThrow(/cannot need approval/);
  });

  test("generateText: the output is saved next to its call and the continuation sees call then result", async () => {
    const s = await setup().start();
    expect(s.toolParts()).toEqual([expect.objectContaining({ toolCallId: "tc-client", state: "input-available", input: { precise: true } })]);
    const order = docs(s.threadId).at(-1)!.order;
    mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, prompt: "in between" }));
    const { messageId } = s.output();
    expect(docs(s.threadId).find((m) => m._id === messageId)!.order).toBe(order);
    expect(s.toolParts()).toEqual([expect.objectContaining({ state: "output-available", output: city })]);
    const next = await s.go(messageId);
    expect(next.text).toBe(PARIS);
    expect(roles(next.prompt)).toEqual(["user:text", "assistant:tool-call", "tool:tool-result"]);
    expect(next.prompt.at(-1).content[0]).toMatchObject({ toolCallId: "tc-client", toolName: "getLocation", output: { type: "json", value: city } });
  });

  test("an output of undefined is saved as json", async () => {
    const s = await setup().start();
    s.output({ output: undefined });
    expect(s.results()).toEqual([expect.objectContaining({ toolCallId: "tc-client", output: { type: "json", value: null } })]);
  });

  test("errorText saves an error result the model sees", async () => {
    const s = await setup().start();
    const { messageId } = s.output({ output: undefined, state: "output-error", errorText: "Permission denied" });
    expect(s.toolParts()).toEqual([expect.objectContaining({ state: "output-error", errorText: "Permission denied" })]);
    expect((await s.go(messageId)).prompt.at(-1).content[0]).toMatchObject({ toolCallId: "tc-client", output: { type: "error-text", value: "Permission denied" } });
  });

  type S = ReturnType<typeof setup>;
  test.each<[string, string[], (s: S) => unknown, RegExp]>([
    ["a second output for the same call", ["getLocation"], (s) => (s.output(), s.output()), /Tool call tc-client was already handled/],
    ["an output after an approval", ["deleteFile"], (s) => (s.decide(), s.componentOutput("deleteFile")), /Tool call tc-delete was already handled/],
    [
      "an approval after a result",
      ["deleteFile"],
      (s) => (s.onFirst({ role: "tool", content: [{ type: "tool-result", toolCallId: "tc-delete", toolName: "deleteFile", output: { type: "text", value: "Deleted a.txt" } }] }), s.decide()),
      /Approval .* was already handled/,
    ],
    ["an output naming another client tool", ["getLocation"], (s) => s.output({ tool: "askName", output: "done" }), /Tool call tc-client is a call to getLocation, not askName/],
    ["an output for a tool the agent doesn't have", ["getLocation"], (s) => s.output({ tool: "nope" }), /Tool nope is not in the agent's tools/],
    ["an output for a server tool", ["lookup"], (s) => s.output({ tool: "lookup", toolCallId: "tc-server" }), /Tool lookup is not a client tool: it has execute/],
    ["an output for an agent's client tool left out of the tools passed", ["getLocation"], (s) => s.output({ tools: pick(["lookup"]) }), /Tool getLocation is not in the tools passed/],
    ["an output for a call awaiting approval", ["deleteFile"], (s) => s.componentOutput("deleteFile"), /Tool call tc-delete is awaiting approval/],
    [
      "an output for a provider-executed call",
      ["deleteFile"],
      (s) => (s.onFirst({ role: "assistant", content: [{ type: "tool-call", toolCallId: "tc-provider", toolName: "web_search", input: {}, providerExecuted: true }] }), s.output({ tool: "web_search", toolCallId: "tc-provider", tools: pick(["web_search"]) })),
      /Tool call tc-provider is provider-executed/,
    ],
    ["an output for an unknown toolCallId", ["getLocation"], (s) => s.output({ toolCallId: "nope" }), /Tool call nope was not found in the last 100 messages/],
  ])("%s is rejected", async (_, names, f, error) => {
    const s = await setup([names]).start();
    expect(() => f(s)).toThrow(error);
  });

  test("the tools passed replace the agent's, as they do for a generation", async () => {
    const s = await setup().start();
    s.output({ tools: pick(["getLocation"]) }, new Agent(c, { name: "m", tools: pick(["lookup"]), languageModel: mockModel() }));
    expect(s.results()).toEqual([expect.objectContaining({ toolCallId: "tc-client", output: { type: "json", value: city } })]);
  });

  test("an output is rejected once a generation without the client tool continued the step", async () => {
    const s = await setup().start();
    const { deleteFile, lookup } = tools;
    await s.go(docs(s.threadId).at(-1)!._id, { tools: { deleteFile, lookup } });
    expect(() => s.output()).toThrow(/Tool call tc-client was not answered before its step continued/);
  });

  test("an output is rejected once a concurrent generation on its order is pending", async () => {
    const s = setup();
    mutation((ctx) => ctx.runMutation(c.generations.begin, { threadId: s.threadId, messages: [{ message: { role: "user", content: "Where am I?" } }] }));
    const [prompt] = docs(s.threadId);
    s.onFirst({ role: "assistant", content: [{ type: "tool-call", toolCallId: "tc-client", toolName: "getLocation", input: { precise: true } }] });
    mutation((ctx) => ctx.runMutation(c.generations.begin, { threadId: s.threadId, promptMessageId: prompt!._id, messages: [], replyKey: "other" }));
    expect(() => s.output()).toThrow(/Tool call tc-client was not answered before its step continued/);
  });

  test("an output after a newer prompt is saved on its call's order and continues that order", async () => {
    const s = await setup([["getLocation"], ["text"]]).start();
    const save = (prompt: string) => mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, prompt })).messageId;
    expect(roles((await s.go(save("Anything else?"))).prompt)).toEqual(["user:text", "user:text"]);
    expect(roles((await s.go(s.output().messageId)).prompt)).toEqual(["user:text", "assistant:tool-call", "tool:tool-result"]);
    const after = await s.go(save("Thanks"));
    expectEveryCallAnsweredNext(after.prompt);
    expect(roles(after.prompt)).toEqual(["user:text", "assistant:tool-call", "tool:tool-result", "assistant:text", "user:text", "assistant:text", "user:text"]);
  });

  test("a step with two client calls continues from either output once both are saved", async () => {
    const s = await setup([["getLocation", "getLocation:tc-client-2"]]).start();
    const first = s.output();
    s.output({ toolCallId: "tc-client-2", output: { city: "Lyon" } });
    const next = await s.go(first.messageId);
    expect(next.text).toBe(PARIS);
    expectEveryCallAnsweredNext(next.prompt);
  });

  test.each<[string, (s: S) => string]>([
    ["addToolOutput", (s) => s.output().messageId],
    ["the app itself, with no parent", (s) => mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, message: { role: "tool", content: [{ type: "tool-result", toolCallId: "tc-client", toolName: "getLocation", output: { type: "json", value: city } }] } })).messageId],
  ])("a step with a client call and an approved call continues from the output saved by %s", async (_, save) => {
    const s = await setup([["getLocation", "deleteFile"]]).start();
    s.decide();
    const next = await s.go(save(s));
    expect(next.text).toBe(PARIS);
    expect(executed).toEqual(["a.txt"]);
    expect(next.prompt.filter((m) => m.role === "tool").flatMap((m) => m.content).filter((p: any) => p.type === "tool-result")).toEqual(
      expect.arrayContaining([expect.objectContaining({ toolCallId: "tc-client", output: { type: "json", value: city } }), expect.objectContaining({ toolCallId: "tc-delete", output: { type: "text", value: "Deleted a.txt" } })]),
    );
  });

  test("a continuation that failed is retried from the same output", async () => {
    const s = await setup().start();
    const { messageId } = s.output();
    await expect(s.go(messageId, {}, new Agent(c, { name: "client", tools, languageModel: mockModel({ fail: true }) }))).rejects.toThrow(/Mock error message/);
    const next = await s.go(messageId);
    expect(next.text).toBe(PARIS);
    expectEveryCallAnsweredNext(next.prompt);
  });

  test("a client call in a stream that failed takes no output, and its step is retried", async () => {
    const s = setup([]);
    const failing = new Agent(c, { name: "client", tools, stopWhen: stepCountIs(5), languageModel: mockModel({ contentSteps: [[toolCall("getLocation")]], fail: true }) });
    const { messageId } = mutation((ctx) => saveMessage(ctx, c, { threadId: s.threadId, prompt: "Where am I?" }));
    await action(async (ctx) => (await failing.streamText(ctx, { threadId: s.threadId }, { promptMessageId: messageId, onError: () => {} }, { saveStreamDeltas: { chunking: "word", throttleMs: 0 } })).consumeStream()).catch(() => {});
    const failed = "0.1 failed assistant:tool-call";
    expect(s.rows()).toEqual(["0.0 success user:text", failed]);
    expect(() => s.output()).toThrow(/Tool call tc-client is in a failed step/);
    expect((await s.go(messageId)).text).toBe(PARIS);
    expect(s.rows()).toEqual(["0.0 success user:text", failed, "0.2 success assistant:text"]);
  });
});

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const text = (text: string): Content => [{ type: "text", text }];
const call = (toolName: string, toolCallId = `${toolName}1`, input = "{}"): Content => [{ type: "tool-call", toolCallId, toolName, input }];
/** An agent whose model gives these outputs in order, at a saved prompt. `guarded` needs approval. */
function setup(...outputs: (Content | Error)[]) {
  const counts = { model: 0, guarded: 0 };
  const prompts: any[][] = [];
  const next = () => {
    const output = outputs[counts.model++] ?? new Error("no output queued");
    if (output instanceof Error) throw output;
    return output;
  };
  const finishReason = { unified: "stop" as const, raw: undefined };
  const languageModel = mockModel({
    doGenerate: async ({ prompt }) => (prompts.push(prompt), { content: next(), finishReason, usage, warnings: [] }),
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      const content = next();
      return {
        stream: new ReadableStream({
          start(x) {
            x.enqueue({ type: "stream-start", warnings: [] });
            for (const p of content) {
              if (p.type !== "text") x.enqueue(p as never);
              else for (const q of [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: p.text }, { type: "text-end", id: "t" }]) x.enqueue(q as never);
            }
            x.enqueue({ type: "finish", finishReason, usage });
            x.close();
          },
        }),
      };
    },
  });
  const guard = (more: object = {}) => createTool({ inputSchema: z.object({}), needsApproval: true, execute: async () => (counts.guarded++, "guarded"), ...more } as never);
  const make = (name: string, more: Partial<AgentOptions> = {}) =>
    new Agent<object, ToolSet>(c, { name, languageModel, stopWhen: isStepCount(3), callSettings: { maxRetries: 0 }, tools: { guarded: guard(), ask: createTool({ inputSchema: z.object({}) }), lookup: createTool({ inputSchema: z.object({}), execute: async () => "found" }) }, ...more });
  const agent = make("a");
  const threadId = mutation((ctx) => createThread(ctx, c, { userId: "u" }));
  const { messageId } = mutation((ctx) => agent.saveMessage(ctx, { threadId, prompt: "Go" }));
  const s = {
    counts,
    prompts,
    guard,
    make,
    agent,
    threadId,
    at: { promptMessageId: messageId },
    call: (args: object = {}, by = agent, options: object = {}) => action((ctx) => by.generateText(ctx, { threadId }, { ...s.at, ...args }, options)),
    generate: async (args: object = {}, by = agent, options: object = {}) => (await s.call(args, by, options)).text,
    stream: (args: object = {}, by = agent) => action(async (ctx) => (await by.streamText(ctx, { threadId }, { ...s.at, ...args }, NOW)).text),
    ids: () => requestsIn(docs(threadId)),
    /** Answers the last request; what a generation goes on from. */
    decide: (approved = true, approvalId = s.ids().at(-1)!) => ({ promptMessageId: mutation((ctx) => agent[approved ? "approveToolCall" : "denyToolCall"](ctx, { threadId, approvalId })).messageId }),
    rows: () => docs(threadId).map((m) => [m.message!.role, m.status, m.text]),
    results: () => resultsIn(docs(threadId)).map((p) => p.output),
    /** What the last model call was told of the tool. */
    told: () => prompts.at(-1)!.flatMap((m) => (m.role === "tool" ? m.content : [])).filter((p: Part) => p.type === "tool-result").map((p: Part) => p.output),
  };
  return s;
}
const STARTED = { type: "error-text", value: "This approved call was started by an earlier generation that saved no result, so it was not run again. It may have taken effect." };

describe("retryReply.test.ts", () => {
  const requested = (r: { content: Array<{ type: string }> }) => r.content.flatMap((p) => (p.type === "tool-approval-request" ? [(p as unknown as { approvalId: string }).approvalId] : []));

  test("a retry while a tool call waits for approval asks nothing again, and the decision continues it once", async () => {
    const s = setup(call("guarded"), text("Approved"), text("Again"));
    const [approvalId] = requested(await s.call());
    expect(requested(await s.call())).toEqual([approvalId]);
    expect(s.counts.model).toBe(1);
    const decided = s.decide();
    expect([await s.generate(decided), await s.generate(decided)]).toEqual(["Approved", "Approved"]);
    expect(s.counts).toMatchObject({ model: 2, guarded: 1 });
  });

  test("a retry while a tool call waits for approval keeps asking, even when its toolApproval now approves", async () => {
    const s = setup(call("guarded"), text("Again"));
    const asked = requested(await s.call());
    const again = await s.call({ toolApproval: () => "approved" });
    expect(requested(again)).toEqual(asked);
    expect(asked).toHaveLength(1);
    expect(again.content.some((p) => (p.type as string) === "tool-error")).toBe(false);
    expect(s.counts).toEqual({ model: 1, guarded: 0 });
  });

  test("a retry waiting for approval returns its request after another agent answers the prompt", async () => {
    const s = setup(call("guarded"), text("Other"), text("Again"));
    const asked = requested(await s.call());
    await s.generate({}, s.make("b"));
    expect(requested(await s.call())).toEqual(asked);
    expect(s.counts.model).toBe(2);
  });

  test("streamText replaying an approval request streams its saved approval id", async () => {
    const s = setup(call("guarded"), text("Again"));
    const all = async <T,>(stream: AsyncIterable<T>) => {
      const out: T[] = [];
      for await (const x of stream) out.push(x);
      return out;
    };
    const streamed = () =>
      action(async (ctx) => {
        const r = await s.agent.streamText(ctx, { threadId: s.threadId }, s.at);
        const [full, chunks] = await Promise.all([all(r.fullStream), all(r.toUIMessageStream())]);
        return [full, chunks].map((x) => (x as Part[]).flatMap((p) => (p.type === "tool-approval-request" ? [p.approvalId] : [])));
      });
    const first = await streamed();
    expect(await streamed()).toEqual(first);
    expect(first[0]).toHaveLength(1);
    expect(s.counts.model).toBe(1);
  });

  test("a structured-output reply whose provider-executed call asks for approval keeps its request open", async () => {
    const s = setup([{ type: "tool-call", toolCallId: "m1", toolName: "mcp_tool", input: "{}", providerExecuted: true, dynamic: true }, { type: "tool-approval-request", approvalId: "p1", toolCallId: "m1" }]);
    const output = Output.object({ schema: z.object({ n: z.number() }) });
    const error = await action(async (ctx) => (await s.agent.generateText(ctx, { threadId: s.threadId }, { ...s.at, output })).output).catch((e: Error) => e.message);
    expect(error).toContain("No object generated");
    s.decide(true, "p1");
    expect(s.rows()).toEqual([["user", "success", "Go"], ["assistant", "success", undefined], ["tool", "success", undefined]]);
  });

  test.each(["ask", "guarded"])("streamText with output keeps a reply that ended on a call to %s", async (name) => {
    const s = setup(call(name));
    await action(async (ctx) => {
      const r = await s.agent.streamText(ctx, { threadId: s.threadId }, { ...s.at, output: Output.object({ schema: z.object({ n: z.number() }) }) });
      await r.consumeStream();
      await Promise.resolve(r.output).catch(() => {});
    });
    expect(s.rows().map((r) => r[1])).toEqual(["success", "success"]);
  });

  test("a retry of a reply waiting for approval doesn't run the tool, even if it no longer needs approval", async () => {
    const s = setup(call("guarded"));
    const tools = { guarded: s.guard({ needsApproval: async () => false }) };
    await s.generate();
    await s.generate({ tools });
    await s.generate({ tools, toolApproval: { guarded: "approved" } });
    expect(s.counts).toEqual({ model: 1, guarded: 0 });
  });

  test.each<[string, object]>([
    ["the tool", {}],
    ["the caller's toolApproval, a policy per tool,", { toolApproval: { ask: "user-approval" } }],
    ["the caller's toolApproval, a policy function,", { toolApproval: () => "user-approval" }],
  ])("a retry of a reply waiting on a call that asked nothing asks for approval if %s now asks", async (_, policy) => {
    const s = setup(call("ask"));
    await s.generate();
    const asked = await s.call({ tools: { ask: s.guard("toolApproval" in policy ? { needsApproval: undefined } : {}) }, ...policy });
    expect(requested(asked)).toHaveLength(1);
    expect(s.counts).toEqual({ model: 1, guarded: 0 });
  });
});

describe("approvalClaims.test.ts", () => {
  function approved() {
    const threadId = mutation((ctx) => createThread(ctx, c));
    const save = (message: Message) => mutation((ctx) => saveMessage(ctx, c, { threadId, message })).messageId;
    save({ role: "user", content: "Order." });
    const requestId = save({ role: "assistant", content: [{ type: "tool-call", toolCallId: "c0", toolName: "place", input: {} }, { type: "tool-approval-request", approvalId: "a0", toolCallId: "c0" }] });
    const { messageId } = mutation((ctx) => ctx.runMutation(c.messages.respondToToolCallApprovals, { threadId, decisions: [{ approvalId: "a0", approved: true }] }));
    /** A generation that goes on from the decision, of an agent of its own: two may be under way. */
    const begin = (key: string) => {
      const r = mutation((ctx) => ctx.runMutation(c.generations.begin, { threadId, promptMessageId: messageId, replyKey: key, messages: [] })) as { runId: string; pending: MessageDoc };
      const run = { threadId, runId: r.runId };
      const part = (toolCallId: string, value: string) => ({ type: "tool-result" as const, toolCallId, toolName: "place", output: { type: "text" as const, value } });
      const answers = (...results: Array<[approvalId: string, toolCallId: string, value: string]>) => mutation((ctx) => ctx.runMutation(c.messages.answerApprovals, { ...run, requestId, results: results.map(([approvalId, toolCallId, value]) => ({ approvalId, messageId, part: part(toolCallId, value) })) }));
      return { claim: () => mutation((ctx) => ctx.runMutation(c.messages.claimApproval, { ...run, pendingId: r.pending._id, requestId, messageId, approvalId: "a0", toolCallId: "c0" })), answers, answer: (value: string) => answers(["a0", "c0", value]) };
    };
    return { threadId, begin, results: () => resultsIn(docs(threadId)).map((p) => p.output!.value) };
  }

  test("the claimant's result replaces a stand-in, and no other generation's result replaces a result", () => {
    const { begin, results } = approved();
    const first = begin("1");
    expect(first.claim()).toEqual({ kind: "run" });
    const second = begin("2"); // Ends the first, whose tool goes on.
    expect(second.claim()).toEqual({ kind: "refused" });
    second.answer("not run again");
    expect(results()).toEqual(["not run again"]);
    first.answer("placed");
    expect(results()).toEqual(["placed"]);
    begin("3").answer("not run again");
    expect(results()).toEqual(["placed"]);
  });

  test("a claim reuses the result its decision already holds", () => {
    const { begin } = approved();
    const first = begin("1");
    first.claim();
    first.answer("placed");
    expect(begin("2").claim()).toEqual({ kind: "result", part: expect.objectContaining({ type: "tool-result", toolCallId: "c0", output: { type: "text", value: "placed" } }) });
  });

  test("a result for an approval its decision row doesn't hold is not saved in that row", () => {
    const { begin, results } = approved();
    begin("1").answers(["a0", "c0", "placed"], ["a9", "c9", "forged"]);
    expect(results()).toEqual(["placed"]);
  });

  test("a thread's deletion deletes its claims", async () => {
    const { threadId, begin } = approved();
    begin("1").claim();
    mutation((ctx) => ctx.runMutation(c.threads.deleteAllForThreadIdAsync, { threadId }));
    await h.tick();
    for (const t of ["messages", "messageDetails"]) expect(h.sql(`SELECT * FROM "agent$${t}"`)).toEqual([]);
  });
});
