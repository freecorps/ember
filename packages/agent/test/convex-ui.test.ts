// `toUIMessages` and `listUIMessages` of `/convex`: what a thread is for the AI SDK's UI. The parts are read by the SDK
// itself (`validateUIMessages`, `convertToModelMessages`), and come from the real component where that matters.
import { componentsOf, defineApp, defineSchema, mutationGeneric, type MutationCtx } from "@freecorps/ember-server";
import { convertToModelMessages, validateUIMessages } from "ai";
import { describe, expect, test } from "vitest";
import { agent, createThread, docsToModelMessages, listMessages, listUIMessages, saveMessages, toUIMessages, type Message, type MessageDoc } from "../src/convex.ts";
import { harness } from "./harness.ts";

let next = 0;
const doc = (order: number, stepOrder: number, message: Message, more: Partial<MessageDoc> = {}): MessageDoc => ({ _id: `m${next++}`, _creationTime: 1, threadId: "t", order, stepOrder, status: "success", tool: message.role === "tool" || (Array.isArray(message.content) && message.content.some((p) => p.type === "tool-call")), message, ...more });
const user = (content: Extract<Message, { role: "user" }>["content"]): Message => ({ role: "user", content });
const says = (content: Extract<Message, { role: "assistant" }>["content"]): Message => ({ role: "assistant", content });
const call = (toolCallId: string, input: unknown = {}, more = {}): Message => says([{ type: "tool-call", toolCallId, toolName: "find", input, ...more }]);
const result = (toolCallId: string, output: unknown, more = {}): Message => ({ role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "find", output: output as never, ...more }] });
const signed = (id: string) => ({ openai: { itemId: id } });
const partsOf = (...docs: MessageDoc[]) => toUIMessages(docs).flatMap((m) => m.parts);
/** The tool parts of one reply, given what its tool answered. */
const found = (output: unknown, more = {}) => partsOf(doc(0, 0, call("c", { q: 1 })), doc(0, 1, result("c", output, more))).filter((p) => p.type === "tool-find");

describe("a reply", () => {
  test("is one message over its calls and results, in any order; the next reply is another", () => {
    const docs = [doc(0, 0, user("find x")), doc(0, 1, call("c1"), { agentName: "a", userId: "u" }), doc(0, 2, result("c1", { type: "text", value: "x" })), doc(0, 3, says("here"), { status: "pending" }), doc(0, 4, says("more")), doc(1, 0, says("later"))];
    const ui = toUIMessages([...docs].reverse());
    expect(ui.map((m) => [m.role, m.id, m.key, m.status, m.text])).toEqual([
      ["user", docs[0]!._id, "t-0-0", "success", "find x"],
      ["assistant", docs[1]!._id, "t-0-1", "pending", "here"],
      ["assistant", docs[4]!._id, "t-0-4", "success", "more"],
      ["assistant", docs[5]!._id, "t-1-0", "success", "later"],
    ]);
    expect(ui[1]).toMatchObject({ agentName: "a", userId: "u", order: 0, stepOrder: 1 });
    expect(ui[1]!.parts.map((p) => p.type)).toEqual(["step-start", "tool-find", "text"]);
  });
  test("a system message ends one", () => {
    expect(toUIMessages([doc(0, 0, call("c")), doc(0, 1, { role: "system", content: "be kind" }), doc(0, 2, says("ok"))]).map((m) => [m.role, m.text])).toEqual([["assistant", ""], ["system", "be kind"], ["assistant", "ok"]]);
  });
  test("a call left open in one order does not take the reply of the next", () => {
    expect(toUIMessages([doc(0, 0, call("c")), doc(1, 0, says("b"))])).toHaveLength(2);
  });
  test("a failed step keeps its results, and its retry is another", () => {
    const ui = toUIMessages([doc(0, 0, call("c"), { status: "failed" }), doc(0, 1, result("c", { type: "text", value: "x" }), { status: "failed" }), doc(0, 2, says("again"))]);
    expect(ui.map((m) => [m.status, m.parts.length])).toEqual([["failed", 2], ["success", 1]]);
  });
  test("while it streams", () => {
    const [m] = toUIMessages([{ ...doc(0, 0, says([{ type: "text", text: "a" }, { type: "tool-call", toolCallId: "c", toolName: "find", input: {} }]), { status: "pending" }), streaming: true, metadata: { n: 1 } }]);
    expect(m).toMatchObject({ status: "streaming", metadata: { n: 1 }, parts: [{ type: "text", state: "streaming" }, { type: "step-start" }, { type: "tool-find", state: "input-streaming" }] });
  });
  test("a call that streams shows its own provider metadata only", () => {
    const streaming = { ...doc(0, 0, call("c"), { providerMetadata: signed("all") }), streaming: true };
    expect(partsOf(streaming)[1]).not.toHaveProperty("callProviderMetadata");
    expect(partsOf({ ...streaming, streaming: false } as MessageDoc)[1]).toHaveProperty("callProviderMetadata", signed("all"));
  });
  test("without its content there is none", () => {
    const { message: _, ...empty } = doc(0, 0, says("x"));
    expect(toUIMessages([empty])).toEqual([]);
  });
});

describe("a tool's part", () => {
  const base = { type: "tool-find", toolCallId: "c", input: { q: 1 } };
  test.each([
    ["a text", { type: "text", value: "x" }, {}, { state: "output-available", output: "x" }],
    ["JSON", { type: "json", value: { a: null } }, {}, { state: "output-available", output: { a: null } }],
    ["an error's text", { type: "error-text", value: "no" }, {}, { state: "output-error", output: "no", errorText: "no" }],
    ["an error's JSON", { type: "error-json", value: { code: 1n } }, {}, { state: "output-error", output: { code: 1n }, errorText: '{"code":"1"}' }],
    ["a text in an error's JSON", { type: "error-json", value: "no" }, {}, { state: "output-error", output: "no", errorText: "no" }],
    ["a failed call", { type: "json", value: 4n }, { isError: true }, { state: "output-error", output: 4n, errorText: "4" }],
    ["a denial", { type: "execution-denied", reason: "never" }, {}, { state: "output-denied", approval: { id: "", approved: false, reason: "never" } }],
  ])("%s", (_, output, more, shown) => {
    expect(found(output, more)).toEqual([{ ...base, ...shown }]);
  });
  test("a result joins the last open call with its id, and stays alone without one", () => {
    const text = (value: string) => ({ type: "text", value });
    const docs = [doc(0, 0, call("c", 1)), doc(0, 1, result("c", text("one"))), doc(0, 2, call("c", 2)), doc(0, 3, result("c", text("two")))];
    const tools = (...d: MessageDoc[]) => partsOf(...d).flatMap((p) => ("toolCallId" in p ? [[p.input, p.output]] : []));
    expect(tools(...docs)).toEqual([[1, "one"], [2, "two"]]);
    expect(tools(docs[1]!)).toEqual([[undefined, "one"]]);
    // The first call has no result: the result is the second's. And a second result is no call's.
    expect(tools(docs[0]!, docs[2]!, docs[3]!)).toEqual([[1, undefined], [2, "two"]]);
    expect(tools(...docs.slice(0, 2), doc(0, 4, result("c", text("again"))))).toEqual([[1, "one"], [undefined, "again"]]);
  });
  test("a dynamic tool (MCP) is a `dynamic-tool` with its name, by the mark Convex saves in the part", () => {
    const mark = { providerOptions: { convexAgent: { dynamic: true } } }; // `withToolDetails` in its streaming/toolDetails.ts
    const text = { type: "text", value: "x" };
    const shown = { type: "dynamic-tool", toolName: "find", toolCallId: "c" };
    expect(partsOf(doc(0, 0, call("c", { q: 1 }, mark)), doc(0, 1, result("c", text, mark)))[1]).toEqual({ ...shown, input: { q: 1 }, state: "output-available", output: "x" });
    expect(partsOf(doc(0, 1, result("c", text, mark)))).toEqual([{ ...shown, state: "output-available", output: "x" }]); // its call in another page
    expect(partsOf(doc(0, 0, { ...call("c", {}, { providerOptions: { ...mark.providerOptions, ...signed("s") } }) }))[1]).toMatchObject({ type: "dynamic-tool", callProviderMetadata: signed("s") });
    // The call says what it is, whatever its result does.
    expect(partsOf(doc(0, 0, call("c", {}, mark)), doc(0, 1, result("c", text)))[1]).toMatchObject({ type: "dynamic-tool", output: "x" });
    expect(partsOf(doc(0, 0, call("c")), doc(0, 1, result("c", text, mark)))[1]).toEqual({ type: "tool-find", toolCallId: "c", input: {}, state: "output-available", output: "x" });
  });
  test("has the title, the metadata and the two sides' provider metadata", () => {
    const docs = [doc(0, 0, call("c", {}, { title: "Find", toolMetadata: { a: 1 }, providerExecuted: true, providerOptions: signed("call") })), doc(0, 1, result("c", { type: "text", value: "x" }, { providerOptions: signed("result") }))];
    expect(partsOf(...docs)[1]).toMatchObject({ title: "Find", toolMetadata: { a: 1 }, providerExecuted: true, callProviderMetadata: signed("call"), resultProviderMetadata: signed("result") });
  });
});

describe("other parts", () => {
  const bytes = new Uint8Array([104, 105]);
  test.each([
    ["a URL", { type: "file", data: "https://x.test/a.pdf", mediaType: "application/pdf", filename: "a.pdf" }, { mediaType: "application/pdf", url: "https://x.test/a.pdf", filename: "a.pdf" }],
    ["bytes", { type: "file", data: bytes, mediaType: "text/plain" }, { mediaType: "text/plain", url: "data:text/plain;base64,aGk=" }],
    ["base64", { type: "file", data: "aGk=", mediaType: "text/plain" }, { mediaType: "text/plain", url: "data:text/plain;base64,aGk=" }],
    ["a data URL", { type: "file", data: "data:text/plain,hi", mediaType: "text/plain" }, { mediaType: "text/plain", url: "data:text/plain,hi" }],
    ["an image", { type: "image", image: "https://x.test/a.png", mediaType: "image/png" }, { mediaType: "image/png", url: "https://x.test/a.png" }],
    ["a provider's file", { type: "file", data: { type: "reference", reference: { openai: "f1" } }, mediaType: "image/png" }, { mediaType: "image/png", url: "", providerReference: { openai: "f1" } }],
    ["a provider's image", { type: "image", image: { type: "reference", reference: { openai: "f1" } } }, { mediaType: "image", url: "", providerReference: { openai: "f1" } }],
  ])("a file: %s", (_, part, shown) => {
    expect(partsOf(doc(0, 0, user([part as never])))).toEqual([{ type: "file", ...shown }]);
  });
  test("reasoning files, custom parts, sources in the content and beside it", () => {
    const url = { type: "source", sourceType: "url", id: "s1", url: "https://x.test", title: "X" } as const;
    const file = { sourceType: "document", type: "source", id: "s2", mediaType: "application/pdf", title: "Y", filename: "y.pdf" } as const;
    const content = [{ type: "reasoning-file", data: bytes, mediaType: "text/plain" }, { type: "reasoning-file", url: "https://x.test/r", mediaType: "text/plain" }, { type: "custom", kind: "openai.note", providerOptions: signed("n") }, url] as const;
    expect(partsOf(doc(0, 0, says([...content]), { sources: [file] }))).toEqual([
      { type: "reasoning-file", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" },
      { type: "reasoning-file", mediaType: "text/plain", url: "https://x.test/r" },
      { type: "custom", kind: "openai.note", providerMetadata: signed("n") },
      { type: "source-url", sourceId: "s1", url: "https://x.test", title: "X" },
      { type: "source-document", sourceId: "s2", mediaType: "application/pdf", title: "Y", filename: "y.pdf" },
    ]);
  });
  test("a message's provider metadata is on each part, until one has its own", () => {
    const plain = [{ type: "reasoning", text: "r" }, { type: "text", text: "a" }] as const;
    const all = { providerMetadata: signed("all") };
    expect(partsOf(doc(0, 0, says([...plain]), all))).toMatchObject([all, all]);
    expect(partsOf(doc(0, 0, says([{ ...plain[0], providerOptions: signed("r") }, plain[1]]), all))).toEqual([{ type: "reasoning", text: "r", state: "done", providerMetadata: signed("r") }, { type: "text", text: "a", state: "done" }]);
  });
  test("the reasoning and the text beside a content are shown when it has none", () => {
    expect(partsOf(doc(0, 0, says("a"), { reasoning: "r" })).map((p) => p.type)).toEqual(["reasoning", "text"]);
    expect(partsOf(doc(0, 0, says([{ type: "reasoning", text: "r" }]), { reasoning: "r" })).map((p) => p.type)).toEqual(["reasoning"]);
    expect(toUIMessages([doc(0, 0, says([]), { text: "a" })])).toMatchObject([{ text: "a", parts: [{ type: "text", text: "a" }] }]);
  });
});

// ---------------------------------------------------------------------------------------------- over the component

const app = defineApp().use(agent);
const c = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
const h = harness({ schema: defineSchema({ tables: {} }), functions: { api: { run: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }) } }, app });
const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:run", {}) as R);

test("a saved thread: the AI SDK takes its UI messages, and makes of them what the model gets", async () => {
  const source = { type: "source", sourceType: "url", id: "s1", url: "https://x.test", title: "X" } as const;
  const messages: Message[] = [
    user([{ type: "text", text: "what is it?" }, { type: "file", data: "https://x.test/a.png", mediaType: "image/png" }]),
    says([{ type: "reasoning", text: "hmm", providerOptions: signed("r") }, { type: "text", text: "let me see", citations: [{ source, startIndex: 0, endIndex: 3 }] }, { type: "tool-call", toolCallId: "c1", toolName: "find", input: { q: "x" } }]),
    result("c1", { type: "json", value: { hits: [1] } }),
    says([{ type: "text", text: "a cat" }]),
  ];
  const id = run((ctx) => createThread(ctx, c));
  run((ctx) => void saveMessages(ctx, c, { threadId: id, messages }));
  const args = { threadId: id, paginationOpts: { numItems: 10, cursor: null } };
  const listed = run((ctx) => listUIMessages(ctx, c, args));
  const docs = run((ctx) => listMessages(ctx, c, args));
  expect(listed).toMatchObject({ isDone: true, page: [{ role: "user" }, { role: "assistant", text: "let me see a cat" }] });
  expect(listed.page).toEqual(toUIMessages(docs.page));
  expect(listed.page[1]!.parts[1]).toMatchObject({ type: "text", citations: [{ startIndex: 0, endIndex: 3 }] });

  await validateUIMessages({ messages: listed.page });
  // Their order is not the same: as in Convex, only a call starts a step, so the SDK puts the last text before the result.
  const parts = (all: ReturnType<typeof docsToModelMessages>) => all.flatMap((m) => (m.content as Array<{ type: string; text?: string; input?: unknown; output?: unknown }>).map((p) => JSON.stringify([p.type, p.text ?? p.input ?? p.output]))).sort();
  expect(parts(await convertToModelMessages(listed.page))).toEqual(parts(docsToModelMessages(docs.page)));
});

test("a saved dynamic tool keeps its mark, which the model does not get", () => {
  const id = run((ctx) => createThread(ctx, c));
  const options = { convexAgent: { dynamic: true }, ...signed("s") };
  const messages = [user("x"), call("c1", {}, { providerOptions: options }), result("c1", { type: "text", value: "y" }, { providerOptions: { convexAgent: { dynamic: true } } })];
  run((ctx) => void saveMessages(ctx, c, { threadId: id, messages }));
  const args = { threadId: id, paginationOpts: { numItems: 10, cursor: null } };
  expect(run((ctx) => listUIMessages(ctx, c, args)).page[1]!.parts[1]).toMatchObject({ type: "dynamic-tool", toolName: "find", output: "y", callProviderMetadata: signed("s") });
  const docs = run((ctx) => listMessages(ctx, c, args)).page.reverse();
  expect(docs.map((d) => d.message)).toMatchObject(messages);
  const [, sent, answered] = docsToModelMessages(docs).map((m) => (m.content as Array<{ providerOptions?: unknown }>)[0]);
  expect([sent!.providerOptions, "providerOptions" in answered!]).toEqual([signed("s"), false]);
});

test("redacted reasoning goes to the model with its data", () => {
  const id = run((ctx) => createThread(ctx, c));
  run((ctx) => void saveMessages(ctx, c, { threadId: id, messages: [user("x"), says([{ type: "redacted-reasoning", data: "secret", providerOptions: { anthropic: { a: 1 } } }, { type: "text", text: "y" }])] }));
  const docs = run((ctx) => listMessages(ctx, c, { threadId: id, paginationOpts: { numItems: 10, cursor: null } })).page.reverse();
  expect(docsToModelMessages(docs)[1]!.content).toEqual([{ type: "reasoning", text: "", providerOptions: { anthropic: { a: 1, redactedData: "secret" } } }, { type: "text", text: "y" }]);
});

test("a page that ends between a call and its result shows each side, in its own", () => {
  const id = run((ctx) => createThread(ctx, c));
  run((ctx) => void saveMessages(ctx, c, { threadId: id, messages: [user("x"), call("c1"), result("c1", { type: "text", value: "y" })] }));
  const page = (cursor: string | null) => run((ctx) => listUIMessages(ctx, c, { threadId: id, paginationOpts: { numItems: 1, cursor } }));
  const newest = page(null);
  expect(newest.page).toMatchObject([{ parts: [{ type: "tool-find", state: "output-available", output: "y" }] }]);
  expect(page(newest.continueCursor).page).toMatchObject([{ parts: [{ type: "step-start" }, { type: "tool-find", state: "input-available" }] }]);
});
