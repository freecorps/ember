// `@freecorps/ember-agent/convex` on the real engine: what a message of the AI SDK is after a save, where messages land,
// what a delete leaves behind.
import { actionGeneric, componentsOf, defineApp, defineSchema, defineTable, mutationGeneric, unsafeRef, v, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { validate } from "@freecorps/ember-values";
import { modelMessageSchema, type ModelMessage } from "ai";
import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import { agent, createThread, docsToModelMessages, getThreadMetadata, listMessages, saveMessage, saveMessages, toModelMessage, updateThreadMetadata, vMessageDoc, type AgentComponent, type Message, type MessageDoc } from "../src/convex.ts";
import { Agent, mockModel, type AgentComponentApi } from "../src/index.ts";
import { harness, T0 } from "./harness.ts";

const app = defineApp().use(agent);
const c: AgentComponent = componentsOf(app).agent;
const DAY = 24 * 60 * 60_000;

const main = new Agent(c as unknown as AgentComponentApi, { name: "main", model: mockModel([{ text: "x" }]), action: unsafeRef("api:generate") as never });

let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }), generate: main.action() } };
const open = (more = {}) => harness({ schema: defineSchema({ tables: { notes: defineTable({ text: v.string() }) } }), functions, app, ...more });
let h: ReturnType<typeof open>;
beforeEach(() => void (h = open()));

const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const thread = (args = {}) => run((ctx) => createThread(ctx, c, args));
const save = (threadId: string, messages: Array<ModelMessage | Message>, more = {}): MessageDoc[] => run((ctx) => saveMessages(ctx, c, { threadId, messages, ...more }).messages);
const all = { numItems: 100, cursor: null };
const list = (threadId: string, more = {}) => run((ctx) => listMessages(ctx, c, { threadId, paginationOpts: all, ...more }));
const at = (docs: MessageDoc[]) => docs.map((d) => [d.order, d.stepOrder]);
/** Every value of the component's tables, as text: what is left in the shard. */
const stored = (...tables: string[]) => (tables.length ? tables : ["threads", "messages", "messageDetails", "deltas"]).flatMap((t) => h.sql(`SELECT * FROM "agent$${t}"`).map((r) => JSON.stringify(r, (_, x: unknown) => (typeof x === "bigint" ? String(x) : x instanceof Uint8Array ? Buffer.from(x).toString("latin1") : x))));
const user = (content: string): Message => ({ role: "user", content });
const says = (content: string): Message => ({ role: "assistant", content });

// --------------------------------------------------------------------------------------------------------- content

const options = { openai: { itemId: "i1" } };
const call = { type: "tool-call", toolCallId: "c1", toolName: "find" } as const;
const result = { type: "tool-result", toolCallId: "c1", toolName: "find" } as const;
/** By name: a message, the one its doc holds, and (when it is not the first) the one the model gets. */
const CASES: Record<string, [given: ModelMessage | Message, doc: Message, model?: unknown]> = {
  "a prompt": [user("hi"), user("hi")],
  "an empty prompt": [user(""), user("")],
  "a system message": [{ role: "system", content: "be kind", providerOptions: options }, { role: "system", content: "be kind", providerOptions: options }],
  "a reply as a string": [says("hello"), says("hello")],
  "a reply in parts": [{ role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b", providerOptions: options }] }, { role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b", providerOptions: options }] }],
  "no parts": [{ role: "assistant", content: [] }, { role: "assistant", content: [] }],
  "a prompt of one part": [{ role: "user", content: [{ type: "text", text: "a" }] }, { role: "user", content: [{ type: "text", text: "a" }] }],
  "files around a text": [
    { role: "user", content: [{ type: "image", image: new URL("https://x.test/a.png") }, { type: "text", text: "what is it?" }, { type: "file", data: new Uint8Array([1, 2, 3]).buffer, mediaType: "application/pdf", filename: "a.pdf" }] },
    { role: "user", content: [{ type: "image", image: "https://x.test/a.png" }, { type: "text", text: "what is it?" }, { type: "file", data: new Uint8Array([1, 2, 3]), mediaType: "application/pdf", filename: "a.pdf" }] },
    { role: "user", content: [{ type: "file", data: new URL("https://x.test/a.png"), mediaType: "image" }, { type: "text", text: "what is it?" }, { type: "file", data: new Uint8Array([1, 2, 3]), mediaType: "application/pdf", filename: "a.pdf" }] },
  ],
  "a provider's file": [
    { role: "user", content: [{ type: "file", data: { type: "reference", reference: { openai: "file-1" } }, mediaType: "image/png" }] },
    { role: "user", content: [{ type: "file", data: { type: "reference", reference: { openai: "file-1" } }, mediaType: "image/png" }] },
  ],
  "reasoning and a call": [
    { role: "assistant", content: [{ type: "reasoning", text: "hmm", providerOptions: options }, { type: "text", text: "let me see" }, { ...call, input: { q: "x" }, providerExecuted: true }] },
    { role: "assistant", content: [{ type: "reasoning", text: "hmm", providerOptions: options }, { type: "text", text: "let me see" }, { ...call, input: { q: "x" }, args: { q: "x" }, providerExecuted: true }] },
    { role: "assistant", content: [{ type: "reasoning", text: "hmm", providerOptions: options }, { type: "text", text: "let me see" }, { ...call, input: { q: "x" }, providerExecuted: true }] },
  ],
  "the names of AI SDK 4": [
    { role: "assistant", content: [{ ...call, args: { q: 1 } }, { type: "file", data: "aGk=", mimeType: "text/plain" }] } as Message,
    { role: "assistant", content: [{ ...call, input: { q: 1 }, args: { q: 1 } }, { type: "file", data: "aGk=", mediaType: "text/plain" }] },
    { role: "assistant", content: [{ ...call, input: { q: 1 } }, { type: "file", data: "aGk=", mediaType: "text/plain" }] },
  ],
  "results of every kind": [
    {
      role: "tool",
      content: [
        { ...result, output: { type: "text", value: "a" } },
        { ...result, output: { type: "json", value: { b: [1] } } },
        { ...result, output: { type: "json", value: "a string" } },
        { ...result, output: { type: "error-text", value: "no" } },
        { ...result, output: { type: "error-json", value: { code: 1 }, providerOptions: options } },
        { ...result, output: { type: "execution-denied", reason: "never" } },
        { ...result, output: { type: "content", value: [{ type: "text", text: "see" }, { type: "file", data: { type: "url", url: new URL("https://x.test/b.png") }, mediaType: "image/png" }] } },
      ],
    },
    {
      role: "tool",
      content: [
        { ...result, output: { type: "text", value: "a" } },
        { ...result, output: { type: "json", value: { b: [1] } } },
        { ...result, output: { type: "json", value: "a string" } },
        { ...result, output: { type: "error-text", value: "no" } },
        { ...result, output: { type: "error-json", value: { code: 1 }, providerOptions: options } },
        { ...result, output: { type: "execution-denied", reason: "never" } },
        { ...result, output: { type: "content", value: [{ type: "text", text: "see" }, { type: "file", data: { type: "url", url: "https://x.test/b.png" }, mediaType: "image/png" }] } },
      ],
    },
    expect.objectContaining({ role: "tool" }),
  ],
  "a result of AI SDK 4": [
    { role: "tool", content: [{ ...result, result: { n: 1 } }, { ...result, result: "t", isError: true }] },
    { role: "tool", content: [{ ...result, output: { type: "json", value: { n: 1 } } }, { ...result, output: { type: "text", value: "t" }, isError: true }] },
  ],
};

describe("a message", () => {
  test.each(Object.entries(CASES))("%s: its doc, again, and what the model gets", (_, [given, doc, model = doc]) => {
    const id = thread();
    const [saved] = save(id, [given]);
    expect(saved!.message).toEqual(doc);
    const [read] = list(id).page;
    expect(read).toEqual(saved);
    expect(validate(vMessageDoc.shape, read)).toMatchObject({ ok: true });
    // Saved as it was read, it is the same: a doc's message can be saved in another thread.
    expect(save(thread(), [read!.message!])[0]!.message).toEqual(doc);
    const sent = toModelMessage(read!.message!);
    expect(sent).toEqual(model);
    expect(modelMessageSchema.safeParse(sent).error).toBeUndefined();
  });

  test("its content is stored once", () => {
    save(thread(), [{ role: "assistant", content: [{ type: "reasoning", text: "think-1", providerOptions: options }, { ...call, input: { q: "input-1" }, title: "Find" }] }, { role: "tool", content: [{ ...result, output: { type: "content", value: [{ type: "text", text: "output-1" }] } }] }]);
    const text = stored("messageDetails").join();
    expect(text).toContain("itemId");
    for (const once of ["think-1", "input-1", "output-1"]) expect(text).not.toContain(once);
  });

  test("a plain one has no details", () => {
    save(thread(), [user("a"), { role: "assistant", content: [{ type: "text", text: "b" }] }], { metadata: [{}, { model: "m", provider: "p", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } }] });
    expect(stored("messages")).toHaveLength(2);
    expect(stored("messageDetails")).toEqual([]);
  });

  test("what was said of it comes back, and what is derived from it", () => {
    const metadata = {
      model: "m",
      provider: "p",
      finishReason: "tool-calls",
      providerMetadata: options,
      sources: [{ type: "source", sourceType: "url", id: "s", url: "https://x.test" }],
      warnings: [{ type: "other", message: "w" }],
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, reasoningTokens: 1, raw: { any: "thing" } },
    } as const;
    const id = thread({ userId: "u1" });
    const [doc] = save(id, [{ role: "assistant", content: [{ type: "reasoning", text: "a" }, { type: "reasoning", text: "b" }, { type: "text", text: "x" }, { type: "text", text: "y" }, { ...call, input: {} }] }], { agentName: "bot", metadata: [metadata] });
    expect(doc).toEqual({ ...metadata, _id: doc!._id, _creationTime: doc!._creationTime, threadId: id, userId: "u1", agentName: "bot", order: 0, stepOrder: 0, status: "success", tool: true, text: "x y", reasoning: "ab", reasoningDetails: [{ type: "reasoning", text: "a" }, { type: "reasoning", text: "b" }], message: doc!.message });
    expect(list(id).page).toEqual([doc]);
  });

  test("a value Ember cannot store is refused", () => {
    expect(() => save(thread(), [{ role: "assistant", content: [{ ...call, input: { $ref: "x" } }] }])).toThrow(/may not start with '\$'/);
  });
});

test("docsToModelMessages leaves out the empty ones", () => {
  const docs = save(thread(), [user("a"), { role: "assistant", content: [] }, says("b")]);
  expect(docsToModelMessages(docs)).toEqual([user("a"), says("b")]);
});

// --------------------------------------------------------------------------------------------------------- threads

test("threads: made, read, changed", () => {
  const id = thread({ userId: "u1", title: "t" });
  expect(run((ctx) => getThreadMetadata(ctx, c, { threadId: id }))).toEqual({ _id: id, _creationTime: T0, userId: "u1", title: "t", status: "active" });
  expect(run((ctx) => updateThreadMetadata(ctx, c, { threadId: id, patch: { title: "t2", userId: "u2", status: "archived" } }))).toMatchObject({ title: "t2", userId: "u2", status: "archived" });
  expect(() => run((ctx) => getThreadMetadata(ctx, c, { threadId: "nope" }))).toThrow("Thread not found");
});

test("the calls of an action are promises", async () => {
  act = async (ctx) => {
    const threadId = await createThread(ctx, c, { userId: null });
    const { messageId } = await saveMessage(ctx, c, { threadId, prompt: "hi" });
    const none = await listMessages(ctx, c, { threadId, paginationOpts: { numItems: 0, cursor: null } });
    return { messageId, none, page: await listMessages(ctx, c, { threadId, paginationOpts: all }) };
  };
  const r = (await h.runAction("api:act", {})) as { messageId: string; none: unknown; page: { page: MessageDoc[] } };
  expect(r.none).toEqual({ page: [], isDone: true, continueCursor: "" });
  expect(r.page.page.map((m) => [m._id, m.text])).toEqual([[r.messageId, "hi"]]);
});

test("the users with threads, page by page", () => {
  for (const userId of ["b", "a", "c", "a", undefined]) thread({ userId });
  const page = (paginationOpts: object) => run((ctx) => ctx.runQuery(c.users.listUsersWithThreads, { paginationOpts } as never)) as { page: string[]; isDone: boolean; continueCursor: string };
  const first = page({ numItems: 2, cursor: null });
  expect(first).toMatchObject({ page: ["a", "b"], isDone: false });
  expect(page({ numItems: 2, cursor: first.continueCursor })).toMatchObject({ page: ["c"], isDone: true });
  // A page pinned by its end takes the users that came between.
  thread({ userId: "aa" });
  expect(page({ numItems: 2, cursor: null, endCursor: first.continueCursor })).toEqual({ page: ["a", "aa", "b"], isDone: false, continueCursor: "b" });
  // Also when nobody is left in it: it ends where it did.
  expect(page({ numItems: 2, cursor: "c", endCursor: "d" })).toEqual({ page: [], isDone: false, continueCursor: "d" });
});

// ---------------------------------------------------------------------------------------------- orders of messages

describe("where a message lands", () => {
  test("a user's opens an order, the others follow the last", () => {
    const id = thread();
    expect(at(save(id, [says("greeting")]))).toEqual([[0, 0]]);
    expect(at(save(id, [user("a"), says("b"), says("c"), user("d")]))).toEqual([[1, 0], [1, 1], [1, 2], [2, 0]]);
    expect(at(save(id, [says("e")]))).toEqual([[2, 1]]);
  });
  test("an answer to a prompt gets its order", () => {
    const id = thread();
    const [a] = save(id, [user("a"), user("b")]);
    expect(at(save(id, [says("to a"), user("c")], { promptMessageId: a!._id }))).toEqual([[0, 1], [2, 0]]);
    expect(() => save(id, [says("x")], { promptMessageId: a!._id.replace(/.$/, (c) => (c === "0" ? "1" : "0")) })).toThrow(/not found/);
    expect(() => save(thread(), [says("x")], { promptMessageId: a!._id })).toThrow(/not found/);
  });
  test("an answer to a failed prompt is failed", () => {
    const id = thread();
    const [a] = save(id, [user("a")], { metadata: [{ status: "failed", error: "why" }] });
    expect(save(id, [says("b")], { promptMessageId: a!._id })).toMatchObject([{ status: "failed", error: "why", order: 0, stepOrder: 1 }]);
  });
  test("an order asked for", () => {
    const id = thread();
    expect(at(save(id, [says("a"), says("b")], { order: "next" }))).toEqual([[0, 0], [0, 1]]);
    expect(at(save(id, [user("c")], { order: 0 }))).toEqual([[0, 2]]);
    expect(at(save(id, [user("d")], { order: 5 }))).toEqual([[5, 0]]);
    expect(at(save(id, [user("e")]))).toEqual([[6, 0]]);
    for (const order of [-1, 1.5, Number.MAX_SAFE_INTEGER]) expect(() => save(id, [user("x")], { order })).toThrow(/order must be/);
    expect(() => save(id, [user("x")], { order: 1, promptMessageId: "m" })).toThrow(/cannot both/);
  });
});

test("what a save of Convex takes and this one does not is refused, with nothing written", () => {
  const id = thread();
  for (const more of [{ idempotencyKey: "k" }, { idempotencyKey: "" }, { embeddings: { model: "m", vectors: [[1]] } }, { pendingMessageId: "m" }, { failPendingSteps: true }]) expect(() => save(id, [user("a")], more)).toThrow(`${Object.keys(more)[0]} is not supported`);
  expect(() => save(id, [user("a")], { metadata: [{ fileIds: ["f"] }] })).toThrow(/fileIds is not supported/);
  expect(save(id, [], { failPendingSteps: false, metadata: [] })).toEqual([]);
  expect(stored("messages")).toEqual([]);
});

test("the parts of an approval are saved, each at its place, and given back", () => {
  const id = thread();
  const asked: Message = {
    role: "assistant",
    content: [
      { type: "text", text: "May I?" },
      { ...call, input: {}, args: {} },
      { type: "tool-approval-request", approvalId: "a", toolCallId: call.toolCallId, isAutomatic: false, signature: "s", reason: "costly", inputSchemaInput: { x: 1 } },
      { type: "text", text: "Or not?" },
      { type: "tool-approval-request", approvalId: "b", toolCallId: "other" },
    ],
  };
  const decided: Message = { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a", approved: false, reason: "no", providerExecuted: true }, { ...result, output: { type: "execution-denied", reason: "no" } }] };
  const docs = save(id, [user("a"), asked, decided]);
  expect(docs.map((d) => d.message)).toEqual([{ role: "user", content: "a" }, asked, decided]);
  expect(list(id).page.map((d) => d.message)).toEqual([decided, asked, { role: "user", content: "a" }]);
  // Not among the parts a release without approvals shows: it refuses to.
  const kept = stored("messageDetails").map((r) => JSON.parse(JSON.parse(r)._json).content) as Array<{ parts?: Array<{ part: { type?: string } }>; approvals: object[] }>;
  expect(kept.map((x) => x.approvals.length)).toEqual([2, 1]);
  expect(kept.flatMap((x) => x.parts ?? []).some((o) => o.part.type?.startsWith("tool-approval-"))).toBe(false);
});

// ------------------------------------------------------------------------------------------------- lists and updates

test("lists: by status, without tools, up to a message, by id", () => {
  const id = thread({ userId: "u1" });
  const tools: Message[] = [{ role: "assistant", content: [{ ...call, input: {} }] }, { role: "tool", content: [{ ...result, output: { type: "text", value: "x" } }] }];
  const docs = save(id, [user("a"), ...tools, says("b"), user("c"), ...tools, says("d")], { metadata: [{}, {}, {}, { status: "failed" }] });
  const places = (r: { page: MessageDoc[] }) => at(r.page);
  expect(places(list(id, { excludeToolMessages: true }))).toEqual([[1, 3], [1, 0], [0, 3], [0, 0]]);
  expect(places(list(id, { statuses: ["failed"] }))).toEqual([[0, 3]]);
  // A page is full whatever was left out.
  expect(places(list(id, { excludeToolMessages: true, paginationOpts: { numItems: 2, cursor: null } }))).toEqual([[1, 3], [1, 0]]);
  const upTo = (more: object) => run((ctx) => ctx.runQuery(c.messages.listMessagesByThreadId, { threadId: id, order: "asc", upToAndIncludingMessageId: docs[0]!._id, ...more })) as { page: MessageDoc[] };
  // As Convex: the whole order of the message, tools and all.
  expect(places(upTo({ excludeToolMessages: true }))).toEqual([[0, 0], [0, 1], [0, 2], [0, 3]]);
  // A message of another thread bounds nothing here.
  const [elsewhere] = save(thread(), [user("z")]);
  expect(places(upTo({ upToAndIncludingMessageId: elsewhere!._id }))).toHaveLength(8);
  const byIds = (more = {}) => run((ctx) => ctx.runQuery(c.messages.getMessagesByIds, { messageIds: [docs[4]!._id, "nope", docs[0]!._id], ...more })) as Array<MessageDoc | null>;
  expect(byIds()).toEqual([docs[4], null, docs[0]]);
  expect(byIds({ threadId: thread() })).toEqual([null, null, null]);
  expect(byIds({ userId: "u2" })).toEqual([null, null, null]);
});

test("a page whose messages and details do not fit the read budget ends early, and the next goes on", () => {
  h = open({ limits: { bytesRead: 8 * 1024 * 1024 } });
  const id = thread();
  const big = (n: number) => `data:${"x".repeat(1_200_000)}${n}`;
  for (let i = 0; i < 9; i++) save(id, [i % 3 ? { role: "user", content: [{ type: "text", text: String(i) }, { type: "image", image: big(i) }] } : user(`${i}${"y".repeat(500_000)}`)]);
  const seen: string[] = [];
  let pages = 0;
  for (let cursor: string | null = null; ; pages++) {
    const r = list(id, { paginationOpts: { numItems: 100, cursor } });
    seen.push(...r.page.map((m) => m.text![0]!));
    if (r.isDone) break;
    cursor = r.continueCursor;
  }
  expect(seen).toEqual([..."876543210"]);
  expect(pages).toBeGreaterThan(0);
});

test("a page that finds few of what it looks for ends before the document limit, and the next goes on", () => {
  h = open({ limits: { documentsRead: 6000 } });
  const id = thread();
  for (let i = 0; i < 13; i++) save(id, Array.from({ length: 500 }, (_, k) => user(`${i}.${k}`)), { metadata: i ? [] : [{ status: "failed" }] });
  const seen: MessageDoc[] = [];
  let pages = 1;
  for (let cursor: string | null = null; ; pages++) {
    const r = list(id, { statuses: ["failed"], paginationOpts: { numItems: 100, cursor } });
    seen.push(...r.page);
    if (r.isDone) break;
    cursor = r.continueCursor;
  }
  expect(seen.map((m) => m.text)).toEqual(["0.0"]);
  expect(pages).toBeGreaterThan(1);
  // One page of more messages with details than the limit holds is shorter.
  h = open({ limits: { documentsRead: 600 } });
  const full = thread();
  save(full, Array.from({ length: 250 }, (_, i) => secret(i)));
  save(full, Array.from({ length: 150 }, (_, i) => secret(i)));
  const page = list(full, { paginationOpts: { numItems: 400, cursor: null } });
  expect(page).toMatchObject({ isDone: false, page: { length: 200 } });
  expect(list(full, { paginationOpts: { numItems: 200, cursor: page.continueCursor } }).page).toHaveLength(200);
});

describe("updateMessage", () => {
  const update = (messageId: string, patch: object) => run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId, patch } as never)) as MessageDoc;
  test("changes what it is given", () => {
    const id = thread();
    const [a] = save(id, [{ role: "user", content: [{ type: "image", image: "https://x.test/secret.png" }] }], { metadata: [{ providerMetadata: options }] });
    expect(update(a!._id, { status: "failed", error: "e", reasoning: "r" })).toEqual({ ...a, status: "failed", error: "e", reasoning: "r" });
    expect(update(a!._id, { message: says("new") })).toEqual({ ...a, status: "failed", error: "e", reasoning: "r", text: "new", message: says("new") });
    expect(stored().join()).not.toContain("secret.png");
    expect(list(id).page[0]).toMatchObject({ text: "new", providerMetadata: options });
  });
  test("a message with nothing left beside its row has no details", () => {
    const [a] = save(thread(), [says("a")]);
    expect(stored("messageDetails")).toHaveLength(1);
    update(a!._id, { message: user("b") });
    expect(stored("messageDetails")).toEqual([]);
  });
  test("over 30 days old: only what its row holds", () => {
    const [a] = save(thread(), [user("a")]);
    h.advance(31 * DAY);
    expect(update(a!._id, { message: user("b") })).toMatchObject({ text: "b" });
    expect(() => update(a!._id, { message: says("c") })).toThrow(/too old to get content/);
    expect(list(a!.threadId).page[0]).toMatchObject({ text: "b", message: user("b") });
  });
});

// --------------------------------------------------------------------------------------------------------- deletes

const secret = (n: number): Message => ({ role: "user", content: [{ type: "text", text: `secret-text-${n}` }, { type: "image", image: `https://x.test/secret-image-${n}` }] });

describe("a delete leaves nothing of the content", () => {
  const call = (f: (ctx: MutationCtx) => unknown) => run(f);
  const range = (threadId: string, more: object) => call((ctx) => ctx.runMutation(c.messages.deleteByOrder, { threadId, ...more } as never)) as { isDone: boolean; lastOrder?: number; lastStepOrder?: number };

  test("by ids, with the generation of a message", async () => {
    const id = thread();
    const docs = save(id, [secret(1), secret(2)]);
    const sent = run((ctx) => main.sendMessage(ctx, { threadId: id, text: "secret-prompt" }));
    expect(h.jobs()).toHaveLength(1);
    const ids = [docs[0]!._id, docs[0]!._id, "nope", docs[1]!._id, sent.messageId!, sent.responseId!];
    expect(call((ctx) => ctx.runMutation(c.messages.deleteByIds, { messageIds: ids }))).toEqual([docs[0]!._id, docs[1]!._id, sent.messageId, sent.responseId]);
    expect(h.jobs()).toEqual([]);
    expect(stored("messages", "messageDetails", "deltas")).toEqual([]);
  });

  test("a message being streamed, and what it streamed", () => {
    const id = thread();
    const { responseId } = run((ctx) => main.sendMessage(ctx, { threadId: id, text: "hi" }));
    const { runId } = call((ctx) => ctx.runMutation(c.lib.start, { messageId: responseId!, recentMessages: 1 })) as { runId: string };
    const delta = (seq: number) => call((ctx) => ctx.runMutation(c.lib.appendDelta, { messageId: responseId!, runId, seq, text: "secret-delta" }));
    expect(delta(0)).toBe(true);
    expect(stored("deltas").join()).toContain("secret-delta");
    call((ctx) => ctx.runMutation(c.messages.deleteByIds, { messageIds: [responseId!] }));
    expect(stored("deltas")).toEqual([]);
    expect(delta(1)).toBe(false);
    expect(stored("deltas")).toEqual([]);
  });

  describe("a prompt, and what answers it", () => {
    const remove: Record<string, (ctx: MutationCtx, threadId: string, id: string) => unknown> = {
      "by ids": (ctx, _, id) => ctx.runMutation(c.messages.deleteByIds, { messageIds: [id] }),
      "by order": (ctx, threadId) => ctx.runMutation(c.messages.deleteByOrder, { threadId, startOrder: 0, endOrder: 0, endStepOrder: 1 }),
    };
    const send = (threadId: string) => run((ctx) => main.sendMessage(ctx, { threadId, text: "hi" }));
    test.each(Object.keys(remove))("%s: a reply not begun never is", async (how) => {
      const id = thread();
      const { messageId, responseId } = send(id);
      const next = send(id);
      run((ctx) => remove[how]!(ctx, id, messageId!));
      expect(h.jobs()).toHaveLength(1);
      await h.tick();
      expect(list(id).page).toMatchObject([
        { _id: next.responseId, status: "success", text: "x" },
        { _id: next.messageId },
        { _id: responseId, status: "failed", error: "Message deleted", message: { content: [] } },
      ]);
    });
    test.each(Object.keys(remove))("%s: a reply being written stops", (how) => {
      const id = thread();
      const { messageId, responseId } = send(id);
      const { runId } = call((ctx) => ctx.runMutation(c.lib.start, { messageId: responseId!, recentMessages: 1 })) as { runId: string };
      call((ctx) => ctx.runMutation(c.lib.appendDelta, { messageId: responseId!, runId, seq: 0, text: "half a reply" }));
      run((ctx) => remove[how]!(ctx, id, messageId!));
      const parts = [{ type: "text" as const, text: "late" }];
      expect(call((ctx) => ctx.runMutation(c.lib.finishStep, { messageId: responseId!, runId, parts }))).toEqual({ ok: false });
      expect(list(id).page).toMatchObject([{ _id: responseId, status: "failed", error: "Message deleted", message: { content: [] } }]);
      expect(stored().join()).not.toContain("half a reply");
    });
  });

  test("by order, large messages, the last one of a generation that streamed a lot: in turns", () => {
    const id = thread();
    const big = (n: number): Message => ({ role: "user", content: [{ type: "text", text: `${n}${"y".repeat(1_000_000)}` }, { type: "image", image: `${n}${"x".repeat(2_000_000)}` }] });
    for (let i = 0; i < 6; i++) save(id, [big(i)]);
    const { responseId } = run((ctx) => main.sendMessage(ctx, { threadId: id }));
    const { runId } = call((ctx) => ctx.runMutation(c.lib.start, { messageId: responseId!, recentMessages: 0 })) as { runId: string };
    for (let seq = 0; seq < 2; seq++) call((ctx) => ctx.runMutation(c.lib.appendDelta, { messageId: responseId!, runId, seq, text: "z".repeat(490_000) }));
    let turns = 1;
    // Its last turn leaves the reply, which it stops.
    while (!range(id, { startOrder: 0, endOrder: 5, endStepOrder: 1 }).isDone) turns++;
    expect(turns).toBeGreaterThan(1);
    expect(stored("messageDetails", "deltas")).toEqual([]);
    expect(list(id).page).toMatchObject([{ _id: responseId, error: "Message deleted" }]);
  });

  test("by order, a range open at its end", () => {
    const id = thread();
    save(id, [secret(0), says("0.1"), secret(1), says("1.1"), says("1.2"), secret(2)]);
    expect(range(id, { startOrder: 0, startStepOrder: 1, endOrder: 1, endStepOrder: 2 })).toEqual({ isDone: true, lastOrder: 1, lastStepOrder: 1 });
    expect(at(list(id).page)).toEqual([[2, 0], [1, 2], [0, 0]]);
    expect(stored().join()).not.toContain("secret-image-1");
    expect(range(id, { startOrder: 0, endOrder: 2 })).toMatchObject({ isDone: true });
    expect(at(list(id).page)).toEqual([[2, 0]]);
    expect(range(id, { startOrder: 5, endOrder: 9 })).toEqual({ isDone: true });
  });

  test("by order, in turns of 64", () => {
    const id = thread();
    save(id, Array.from({ length: 70 }, (_, i) => secret(i)));
    expect(range(id, { startOrder: 0, endOrder: 100 })).toEqual({ isDone: false, lastOrder: 63, lastStepOrder: 0 });
    expect(range(id, { startOrder: 63, endOrder: 100 })).toEqual({ isDone: true, lastOrder: 69, lastStepOrder: 0 });
    expect(stored("messages", "messageDetails")).toEqual([]);
  });

  test.each<[string, (ctx: MutationCtx, id: string) => unknown]>([
    ["Convex's", (ctx, id) => ctx.runMutation(c.threads.deleteAllForThreadIdAsync, { threadId: id, limit: 3 })],
    ["the main entry's", (ctx, id) => ctx.runMutation(c.lib.deleteThread, { threadId: id })],
    ["the user's", (ctx) => ctx.runMutation(c.users.deleteAllForUserIdAsync, { userId: "u1" })],
  ])("a thread: %s", async (_, remove) => {
    const other = thread({ userId: "u2" });
    save(other, [secret(1000)]);
    const id = thread({ userId: "u1" });
    for (let i = 0; i < 25; i++) save(id, Array.from({ length: 10 }, (_, k) => secret(i * 10 + k)));
    run((ctx) => remove(ctx, id));
    expect(h.jobs()).not.toEqual([]);
    await h.tick();
    expect(stored("messages")).toHaveLength(1);
    expect(stored("messageDetails")).toHaveLength(1);
    expect(stored("threads")).toHaveLength(1);
    expect(list(other).page).toMatchObject([{ text: "secret-text-1000" }]);
  });
});

// ------------------------------------------------------------------------------------------------- the main entry

test("the main entry reads the same threads, its messages are docs", async () => {
  const id = thread();
  save(id, [secret(1)]);
  const { messageId } = run((ctx) => main.saveMessage(ctx, { threadId: id, text: "from main" }));
  run((ctx) => main.sendMessage(ctx, { threadId: id }));
  expect(run((ctx) => main.listMessages(ctx, { threadId: id, paginationOpts: all })).page.at(-1)).toMatchObject({ text: "secret-text-1", parts: [{ type: "text" }] });
  const { page } = list(id);
  expect(page).toMatchObject([
    { status: "pending", message: { role: "assistant", content: [] }, order: 1, stepOrder: 1 },
    { _id: messageId, status: "success", message: { role: "user", content: "from main" }, order: 1 },
    { order: 0 },
  ]);
  expect(() => run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId: page[0]!._id, patch: { message: says("x") } }))).toThrow(/is pending/);
});

test("a reply run again has nothing of the one it replaces", async () => {
  const id = thread();
  const { responseId } = run((ctx) => main.sendMessage(ctx, { threadId: id, text: "hi" }));
  run((ctx) => main.abort(ctx, { messageId: responseId! }));
  run((ctx) => ctx.runMutation(c.messages.updateMessage, { messageId: responseId!, patch: { message: { role: "assistant", content: "Sorry", providerOptions: options }, reasoning: "secret-reason" } }));
  expect(run((ctx) => main.retry(ctx, responseId!))).toBe(true);
  expect(stored("messageDetails")).toEqual([]);
  await h.tick();
  expect(list(id).page[0]).toMatchObject({ status: "success", message: { role: "assistant", content: [{ type: "text", text: "x" }] } });
  // One that cannot be is left whole.
  const [kept] = save(id, [says("done")]);
  expect(run((ctx) => main.retry(ctx, kept!._id))).toBe(false);
  expect(list(id).page[0]).toEqual(kept);
});

test("steps of a generation land after what the app saves in their order meanwhile", () => {
  const id = thread();
  const { messageId, responseId } = run((ctx) => main.sendMessage(ctx, { threadId: id, text: "hi" }));
  const lib = <T>(f: (ctx: MutationCtx) => unknown) => run(f) as T;
  const { runId } = lib<{ runId: string }>((ctx) => ctx.runMutation(c.lib.start, { messageId: responseId!, recentMessages: 1 }));
  const note = (text: string) => save(id, [says(text)], { promptMessageId: messageId });
  note("a");
  const { toolMessageId } = lib<{ toolMessageId: string }>((ctx) => ctx.runMutation(c.lib.finishStep, { messageId: responseId!, runId, parts: [{ type: "tool-call", toolCallId: "c1", toolName: "find", args: {} }] }));
  note("b");
  const { nextMessageId } = lib<{ nextMessageId: string }>((ctx) => ctx.runMutation(c.lib.toolResults, { messageId: toolMessageId, runId, parts: [{ type: "tool-result", toolCallId: "c1", toolName: "find", result: 1 }], next: true }));
  expect(list(id).page.reverse().map((m) => [m.stepOrder, m.message!.role, m._id === toolMessageId || m._id === nextMessageId || m._id === responseId])).toEqual([
    [0, "user", false],
    [1, "assistant", true],
    [2, "assistant", false],
    [3, "tool", true],
    [4, "assistant", false],
    [5, "assistant", true],
  ]);
});

test("what the main entry saved in parts is a doc in parts", () => {
  const id = thread();
  const parts = (...texts: string[]) => texts.map((text) => ({ type: "text" as const, text }));
  for (const p of [parts("a", "b"), parts("a")]) run((ctx) => ctx.runMutation(c.lib.send, { threadId: id, prompt: { parts: p } }));
  expect(list(id).page.map((m) => m.message!.content)).toEqual(["a", parts("a", "b")]);
});

test("a usage that does not say it all comes back as it was said", () => {
  const id = thread();
  const usages = [{ completionTokens: 3, totalTokens: 5 }, { promptTokens: 1, totalTokens: 5 }, { promptTokens: 1, completionTokens: 3 }] as Array<NonNullable<MessageDoc["usage"]>>;
  save(id, usages.map((_, i) => user(String(i))), { metadata: usages.map((usage) => ({ usage })) });
  expect(list(id).page.reverse().map((m) => m.usage)).toEqual(usages);
});

test("zeroAccessHistory is refused at the first call, with nothing written", () => {
  const sealed = new Agent(c as unknown as AgentComponentApi, { name: "s", model: mockModel([]), action: unsafeRef("api:generate") as never, zeroAccessHistory: { recipientPublicKey: () => null } as never });
  const id = thread();
  expect(() => run((ctx) => sealed.sendMessage(ctx, { threadId: id, text: "a secret" }))).toThrow(/zeroAccessHistory is not available.*install `agent` from "@freecorps\/ember-agent"/);
  expect(() => run((ctx) => sealed.saveMessage(ctx, { threadId: id, text: "a secret" }))).toThrow(/zeroAccessHistory is not available/);
  for (const [f, args] of [["turnToSeal", { messageId: "m" }], ["sealTurn", { items: [] }]] as const) expect(() => run((ctx) => (f === "turnToSeal" ? ctx.runQuery(c.lib[f], args as never) : ctx.runMutation(c.lib[f], args as never)))).toThrow(/zeroAccessHistory is not available/);
  expect(stored("messages")).toEqual([]);
  const { responseId } = run((ctx) => main.sendMessage(ctx, { threadId: id, text: "hi" }));
  // What ends a turn is not refused: it stores nothing (convex-rollback.test.ts), and schedules no sealer.
  expect(run((ctx) => sealed.abort(ctx, { messageId: responseId! }))).toBe(1);
  expect(h.jobs()).toEqual([]);
});

test("the other entries bundle nothing of /convex; an app that uses only its data, or the hooks, nothing of the AI SDK", async () => {
  /** The files that have code in the bundle. */
  const inputs = async (contents: string) => {
    const r = await esbuild.build({ stdin: { contents, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" }, bundle: true, write: false, format: "esm", conditions: ["@freecorps/ember-source"], external: ["react"], metafile: true, logLevel: "silent" });
    return Object.values(r.metafile.outputs).flatMap((o) => Object.entries(o.inputs).flatMap(([f, i]) => (i.bytesInOutput ? [f] : [])));
  };
  for (const entry of ["index", "react"]) expect((await inputs(`export * from "./src/${entry}.ts"`)).filter((f) => /src\/convex|packages\/e2ee|\.\.\/e2ee/.test(f))).toEqual([]);
  const sealed = await inputs('export * from "./src/e2ee.ts"');
  expect(sealed.some((f) => /\.\.\/e2ee\/src/.test(f))).toBe(true);
  expect(sealed.filter((f) => /src\/convex|node_modules\/(\.bun\/)?(ai|@ai-sdk)/.test(f))).toEqual([]);
  const data = await inputs('export { agent, createThread, docsToModelMessages, getThreadMetadata, listMessages, listUIMessages, saveMessage, saveMessages, toUIMessages, updateThreadMetadata, vMessageDoc } from "./src/convex.ts"');
  expect(data.filter((f) => /src\/convex/.test(f)).length).toBeGreaterThan(1);
  expect(data.filter((f) => /node_modules|convex\/(agent|generate|steps|tools|mock)\.ts/.test(f))).toEqual([]);
  const hooks = await inputs('export * from "./src/convex/react.ts"');
  expect(hooks.filter((f) => /src\/convex/.test(f)).length).toBeGreaterThan(1);
  expect(hooks.filter((f) => /node_modules\/(\.bun\/)?(ai|@ai-sdk)|convex\/(agent|generate|component|streams|writer)\.ts|src\/component\.ts/.test(f))).toEqual([]);
  expect((await inputs('export { Agent } from "./src/convex.ts"')).some((f) => /node_modules/.test(f))).toBe(true);
});
