// `saveStreamDeltas` of `/convex` on the real engine: what is written while a reply is, and what is left when it ends,
// is stopped, deleted or cut at any write.
import { actionGeneric, componentsOf, defineApp, defineSchema, mutationGeneric, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { jsonSchema } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortStream, Agent, agent, createThread, createTool, deriveUIMessagesFromDeltas, listMessages, listStreams, mockModel, saveMessage, syncStreams, toUIMessages, type AgentComponent, type MessageDoc, type StreamDelta, type StreamingOptions } from "../src/convex.ts";
import { harness } from "./harness.ts";

const app = defineApp().use(agent);
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }) } };
let h: ReturnType<typeof harness>;
let before: (name: string, args: any) => Promise<void> | undefined;
const shard = (limits?: Record<string, number>) => {
  before = () => undefined;
  h = harness({ schema: defineSchema({ tables: {} }), functions, app, beforeMutation: (name, a) => before(name.replace("@agent/", ""), a), ...(limits ? { limits } : {}) });
};
beforeEach(() => shard());
afterEach(() => void vi.useRealTimers());
const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const action = <R>(f: (ctx: ActionCtx) => Promise<R>): Promise<R> => ((act = f), h.runAction("api:act", {}) as Promise<R>);
const count = (table: string) => (h.sql(`SELECT count(*) n FROM "agent$${table}"`) as Array<{ n: number }>)[0]!.n;
/** Rows of the two tables, and jobs. */
const left = () => [count("streams"), count("streamChunks"), h.jobs().length];
const NONE = [0, 0, 0];
const thread = () => run((ctx) => createThread(ctx, c));
const docs = (threadId: string): MessageDoc[] => run((ctx) => listMessages(ctx, c, { threadId, paginationOpts: { numItems: 50, cursor: null } })).page.reverse();
const brief = (threadId: string) => docs(threadId).map((m) => `${m.order}.${m.stepOrder} ${m.message!.role} ${m.status}${m.error ? `(${m.error})` : ""} ${m.text ?? "-"}`);
const streams = (threadId: string) => run((ctx) => listStreams(ctx, c, { threadId }));
const deltasOf = (threadId: string, streamId: string, cursor = 0) => run((ctx) => syncStreams(ctx, c, { threadId, streamArgs: { kind: "deltas", cursors: [{ streamId, cursor }] } })) as { deltas: StreamDelta[]; more?: true };
const chunksOf = (threadId: string, streamId: string) => deltasOf(threadId, streamId).deltas.flatMap((d) => d.parts as Array<{ type: string }>);

const find = createTool({ description: "f", inputSchema: jsonSchema<{ q: string }>({ type: "object" }), execute: async () => "found" });
const call = (id: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "find", input: '{"q":"x"}' });
const said = (text: string) => ({ type: "text" as const, text });
const TWO_STEPS = [[said("Let me look, now."), call("a")], [said("It is here, and there. Done.")]];
const modelOf = (contentSteps: any[] = TWO_STEPS, chunkDelayInMs = 1) => mockModel({ contentSteps, chunkDelayInMs });
const botOf = (languageModel: any = modelOf(), more: object = {}) => new Agent(c, { name: "bot", languageModel, maxSteps: 5, tools: { find }, ...more });
const NOW: StreamingOptions = { throttleMs: 0 };
const go = (threadId: string, bot = botOf(), args: object = {}, saveStreamDeltas: boolean | StreamingOptions = NOW) => action((ctx) => bot.streamText(ctx, { threadId }, { prompt: "go", ...args }, { saveStreamDeltas }));
const DONE = ["0.0 user success go", "0.1 assistant success Let me look, now.", "0.2 tool success -", "0.3 assistant success It is here, and there. Done."];

describe("a stream", () => {
  it("is listed with who writes it and what it says, and goes with the save that ends it", async () => {
    const id = thread();
    const seen: unknown[] = [];
    before = (name) => {
      if (name !== "generations:saveStep") return;
      const [s] = streams(id);
      seen.push(s, chunksOf(id, s!.streamId).map((p) => p.type).join(" "), docs(id).at(-1)!.stream);
      return undefined;
    };
    const r = await go(id, botOf(), { providerOptions: { p: { x: 1 } } });
    // The call returned at the end.
    expect(brief(id)).toEqual(DONE);
    expect(await r.text).toBe("It is here, and there. Done.");
    const streamId = (seen[0] as { streamId: string }).streamId;
    expect(seen).toEqual([
      { streamId, status: "streaming", format: "UIMessageChunk", order: 0, stepOrder: 1, agentName: "bot", model: "mock-model-id", provider: "mock-provider", providerOptions: { p: { x: 1 } } },
      expect.stringMatching(/^start-step text-start (text-delta )+text-end tool-input-available tool-output-available finish-step$/),
      { streamId, live: true },
      seen[0],
      expect.stringMatching(/finish-step start-step text-start (text-delta )+text-end finish-step$/),
      { streamId, live: true },
    ]);
    expect(docs(id).map((m) => m.stream)).toEqual([undefined, { streamId, live: false }, undefined, { streamId, live: false }]);
    expect(left()).toEqual(NONE);
    expect(streams(id)).toEqual([]);
    expect(deltasOf(id, streamId)).toEqual({ kind: "deltas", deltas: [] });
    // What Convex's client asks for: no arguments, no answer; nothing is ever listed as finished.
    expect(run((ctx) => syncStreams(ctx, c, { threadId: id, streamArgs: undefined }) === undefined)).toBe(true);
    expect(run((ctx) => listStreams(ctx, c, { threadId: id, includeStatuses: ["finished", "aborted"] }))).toEqual([]);
  });

  it("says what its messages say", async () => {
    const id = thread();
    let live: unknown;
    before = (name, a) => {
      if (name !== "generations:saveStep" || a.next) return;
      const [s] = streams(id);
      return deriveUIMessagesFromDeltas(id, [s!], deltasOf(id, s!.streamId).deltas).then(([m]) => void (live = m));
    };
    await go(id);
    const [, saved] = toUIMessages(docs(id));
    const parts = (m: any) => m.parts.filter((p: any) => p.type !== "step-start").map(({ type, text, state, input, output, toolCallId }: any) => ({ type, text, state, input, output, toolCallId }));
    expect(live).toMatchObject({ id: `stream:${saved!.stream!.streamId}`, key: saved!.key, order: 0, stepOrder: 1, role: "assistant", status: "streaming", text: saved!.text, agentName: "bot" });
    expect(parts(live)).toEqual(parts(saved));
  });

  it("returnImmediately: the call returns before the end, as without deltas", async () => {
    const id = thread();
    await action(async (ctx) => {
      const r = await botOf().streamText(ctx, { threadId: id }, { prompt: "go" }, { saveStreamDeltas: { ...NOW, returnImmediately: true } });
      expect(brief(id).at(-1)).toBe("0.1 assistant pending -");
      await r.consumeStream();
    });
    expect(brief(id)).toEqual(DONE);
    expect(left()).toEqual(NONE);
  });

  it("writes at most once per throttleMs, each time all that came", async () => {
    const id = thread();
    const at: number[] = [];
    before = (name) => (name === "streams:append" ? void at.push(Date.now()) : undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let over = false;
    const reply = go(id, botOf(modelOf([[said("a b c d e f g h i j k l m n o p q r s t u v w x y z")]], 5)), {}, { throttleMs: 60 }).finally(() => (over = true));
    while (!over) await vi.advanceTimersByTimeAsync(1);
    await reply;
    // The last ones come at once, before the save.
    const gaps = at.slice(1, -1).map((t, i) => t - at[i]!);
    expect(gaps.length).toBeGreaterThan(0);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(55);
    expect(at.length).toBeLessThan(12);
    expect(brief(id)[1]).toBe("0.1 assistant success a b c d e f g h i j k l m n o p q r s t u v w x y z");
  });

  it("chunking and sendSources are the app's", async () => {
    const id = thread();
    const said_: string[] = [];
    before = (name) => {
      if (name === "generations:saveStep") for (const p of chunksOf(id, streams(id)[0]!.streamId) as any[]) said_.push(p.delta ?? p.type);
      return undefined;
    };
    const source = { type: "source" as const, sourceType: "url" as const, id: "s", url: "https://x.test" };
    await go(id, botOf(modelOf([[said("one two\nthree"), source]])), {}, { ...NOW, chunking: "line", sendSources: true });
    expect(said_.filter((x) => x !== "start-step" && x !== "finish-step")).toEqual(["text-start", "one two\n", "three", "text-end", "source-url"]);
    said_.length = 0;
    await go(id, botOf(modelOf([[source, said("x")]])));
    expect(said_).not.toContain("source-url");
  });

  it("does not hold a part too large for a delta: its message does", async () => {
    const id = thread();
    const big = "x".repeat(300 * 1024);
    const types: string[] = [];
    before = (name) => (name === "generations:saveStep" && types.push(...chunksOf(id, streams(id)[0]!.streamId).map((p) => p.type)), undefined);
    await go(id, botOf(modelOf(), { tools: { find: createTool({ inputSchema: jsonSchema({}), execute: async () => big }) } }));
    expect(types).toContain("tool-input-available");
    expect(types).not.toContain("tool-output-available");
    expect((docs(id)[2]!.message!.content as any[])[0].output.value).toBe(big);
  });
});

describe("a long stream", () => {
  /** A stream, to write in by hand. */
  function open(id = thread()) {
    const { streamId } = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: id, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
    const append = (start: number, text: string, end = start + 1) => run((ctx) => ctx.runMutation(c.streams.append, { streamId, start, end, parts: JSON.stringify([{ type: "text-delta", id: "t", delta: text }]), steps: start ? [] : [0] }));
    return { id, streamId, append };
  }
  it("is in rows written once, but for the last few KB", () => {
    const { id, streamId, append } = open();
    for (let i = 0; i < 400; i++) append(i, String(i).padEnd(100, "."));
    const rows = h.sql(`SELECT * FROM "agent$streamChunks"`).map((r) => ({ n: JSON.stringify(r).length }));
    expect(rows.length).toBeGreaterThan(5);
    for (const { n } of rows) expect(n).toBeLessThan(16 * 1024);
    for (const cursor of [0, 1, 57, 399, 400]) expect(deltasOf(id, streamId, cursor).deltas.map((d) => d.start)).toEqual(Array.from({ length: 400 - cursor }, (_, i) => cursor + i));
    run((ctx) => abortStream(ctx, c, { streamId, reason: "x" }));
    expect(left()).toEqual(NONE);
    expect(docs(id)[1]!.text).toBeUndefined(); // no text-start: nothing to keep
  });
  it("is read in parts the transaction can hold", () => {
    const { id, streamId, append } = open();
    for (let i = 0; i < 12; i++) append(i, "x".repeat(250 * 1024));
    const starts: number[] = [];
    let asked = 0;
    for (let cursor = 0; ; asked++) {
      const r = deltasOf(id, streamId, cursor);
      starts.push(...r.deltas.map((d) => d.start));
      if (!r.more) break;
      cursor = r.deltas.at(-1)!.end;
    }
    expect([asked, starts]).toEqual([1, Array.from({ length: 12 }, (_, i) => i)]);
  });
  it("of more rows than a transaction deletes goes in jobs", async () => {
    const { streamId, append } = open();
    for (let i = 0; i < 70; i++) append(i, "x".repeat(8 * 1024));
    expect(count("streamChunks")).toBe(71);
    expect(run((ctx) => abortStream(ctx, c, { streamId, reason: "x" }))).toBe(true);
    expect([count("streams"), count("streamChunks")]).toEqual([0, 7]);
    await h.tick();
    expect(left()).toEqual(NONE);
  });
  it("that says more than a message holds is stopped all the same, without it", async () => {
    const { id, streamId } = open();
    const part = (i: number, x: object[]) => run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: i, end: i + 1, parts: JSON.stringify(x), steps: i ? [] : [0] }));
    part(0, [{ type: "start-step" }, { type: "text-start", id: "t" }]);
    for (let i = 1; i < 12; i++) part(i, [{ type: "text-delta", id: "t", delta: "x".repeat(250 * 1024) }]);
    expect(run((ctx) => abortStream(ctx, c, { streamId, reason: "x" }))).toBe(true);
    expect(docs(id)[1]).toMatchObject({ status: "failed", error: "x" });
    expect(docs(id)[1]!.text).toBeUndefined();
    await h.tick();
    expect(left()).toEqual(NONE);
  });
  it("answers once per stream, and no more than a page, whatever is asked", () => {
    const { id, streamId, append } = open();
    append(0, "x".repeat(7000));
    append(1, "y");
    const ask = (cursors: Array<{ streamId: string; cursor: number }>) => run((ctx) => syncStreams(ctx, c, { threadId: id, streamArgs: { kind: "deltas", cursors } })) as { deltas: StreamDelta[]; more?: true };
    expect(ask(Array.from({ length: 1000 }, (_, i) => ({ streamId, cursor: i % 2 }))).deltas.map((d) => d.start)).toEqual([0, 1]);
    // The end of a stream counts too: 320 that have 7.5 KB each in it.
    const many = Array.from({ length: 320 }, () => {
      const s = open(id);
      s.append(0, "x".repeat(7500));
      return s.streamId;
    });
    const got = new Set<string>();
    let answers = 0;
    for (let left = many; left.length; answers++) {
      const r = ask(left.map((s) => ({ streamId: s, cursor: 0 })));
      expect(JSON.stringify(r).length).toBeLessThan(2.2 * 1024 * 1024);
      for (const d of r.deltas) got.add(d.streamId);
      expect(!!r.more).toBe(got.size < many.length);
      left = many.filter((s) => !got.has(s));
    }
    expect([answers, got.size]).toEqual([2, 320]);
  });
  it("is kept up to 512 KB when it is stopped, and of more nothing", () => {
    const kept = [100, 300].map((kb) => {
      const { id, streamId } = open();
      for (let i = 0; i < 2; i++) run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: i, end: i + 1, parts: JSON.stringify([...(i ? [] : [{ type: "start-step" }, { type: "text-start", id: "t" }]), { type: "text-delta", id: "t", delta: "x".repeat(kb * 512) }]), steps: i ? [] : [0] }));
      run((ctx) => abortStream(ctx, c, { streamId, reason: "x" }));
      return docs(id)[1]!.text?.length;
    });
    expect(kept).toEqual([100 * 1024, undefined]);
  });
  it("is stopped by its order only: not another's, nor a reply that writes none", () => {
    const { id, streamId } = open();
    const { streamId: other } = open(id);
    const plain = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: id, promptMessageId: docs(id)[0]!._id, regenerate: true, messages: [] })) as { pending: MessageDoc };
    expect(plain.pending.order).toBe(0);
    expect(run((ctx) => abortStream(ctx, c, { threadId: id, order: 7, reason: "x" }))).toBe(false);
    run((ctx) => abortStream(ctx, c, { threadId: id, order: 0, reason: "x" }));
    expect(streams(id).map((s) => s.streamId)).toEqual([other]);
    expect(streams(id).some((s) => s.streamId === streamId)).toBe(false);
    expect(docs(id).find((m) => m._id === plain.pending._id)).toMatchObject({ status: "pending" });
  });
  it("tells its writer why it was stopped, not why a later one of its order was", () => {
    const { id, streamId, append } = open();
    run((ctx) => abortStream(ctx, c, { streamId, reason: "the first" }));
    const again = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: id, promptMessageId: docs(id)[0]!._id, regenerate: false, messages: [], stream: {} })) as { streamId: string };
    run((ctx) => abortStream(ctx, c, { streamId: again.streamId, reason: "the second" }));
    expect(append(0, "a")).toEqual({ stopped: "the first" });
  });
  it("takes a delta made again as made, and refuses a gap", () => {
    const { id, streamId, append } = open();
    expect(append(0, "a")).toEqual({});
    expect(append(1, "b")).toEqual({});
    expect(append(1, "b")).toEqual({});
    expect(append(0, "a")).toEqual({});
    expect(() => append(3, "d")).toThrow(/starts at 3, and the stream is at 2/);
    expect(deltasOf(id, streamId).deltas.map((d) => [d.start, d.end])).toEqual([[0, 1], [1, 2]]);
  });
  it("of another thread, or that is none, says nothing", () => {
    const { id, streamId, append } = open();
    append(0, "a");
    expect(deltasOf(thread(), streamId).deltas).toEqual([]);
    for (const bad of ["", "x", id, streamId.replace("streams_", "streamChunks_")]) expect(deltasOf(id, bad).deltas).toEqual([]);
  });
});

describe("a stream that says what cannot be stored", () => {
  const TEXT = "Let me look, now.";
  /** Replies with an answer of the tool, or an input, that no document may hold. */
  const stepsOf = (input: string) => [[said(TEXT), { ...call("a"), input }], [said("It is here.")]];
  const answering = (output: unknown) => ({ tools: { find: createTool({ inputSchema: jsonSchema({}), execute: async () => output as never }) } });
  const REF = { schema: { $ref: "#/x" } };
  const inResult = () => botOf(modelOf(stepsOf('{"q":"x"}')), answering(REF));
  const inInput = () => botOf(modelOf(stepsOf('{"$filter":"x"}')), answering("ok"));
  const rowsOf = (id: string) => docs(id).slice(1).map((m) => [m.message!.role, m.status, m.text ?? "", (m.message!.content as any[]).map((p) => p.type).join()]);

  it.each([
    ["a tool's result", inResult, [["assistant", "failed", TEXT, "text,tool-call"]]],
    ["a call's input", inInput, [["assistant", "failed", TEXT, "text"]]],
  ])("in %s: the reply fails with why, as without deltas, and keeps the rest", async (_, bot, rows) => {
    const id = thread();
    await expect(go(id, bot())).rejects.toThrow("may not start with '$'");
    expect(rowsOf(id)).toEqual(rows);
    expect(docs(id)[1]!.error).toMatch(/may not start with '\$'/);
    expect(left()).toEqual(NONE);
    const plain = thread();
    await action(async (ctx) => (await bot().streamText(ctx, { threadId: plain }, { prompt: "go" }, {})).consumeStream()).catch(() => {});
    expect(docs(plain)[1]!.error).toBe(docs(id)[1]!.error);
    // The same call again is not kept from its answer by what the first one left.
    await action((ctx) => botOf(modelOf([[said("Fine.")]])).streamText(ctx, { threadId: id }, { promptMessageId: docs(id)[0]!._id }, { saveStreamDeltas: NOW }));
    expect(docs(id).at(-1)).toMatchObject({ status: "success", text: "Fine." });
  });

  /** A stream that has said `output` for its call, or a call with `input`, and that nobody writes any more. */
  function stuck(input: object = { q: "x" }, output: unknown = REF) {
    const id = thread();
    const { streamId } = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: id, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
    const parts = [{ type: "start-step" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: TEXT }, { type: "text-end", id: "t" }, { type: "tool-input-available", toolCallId: "a", toolName: "find", input }, { type: "tool-output-available", toolCallId: "a", output }, { type: "finish-step" }];
    run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: 0, end: parts.length, parts: JSON.stringify(parts), steps: [0] }));
    return { id, streamId };
  }
  it.each<[string, (x: { id: string; streamId: string }) => unknown, string]>([
    ["abortStream", ({ streamId }) => run((ctx) => abortStream(ctx, c, { streamId, reason: "enough" })), "enough"],
    ["abortStream by the order", ({ id }) => run((ctx) => abortStream(ctx, c, { threadId: id, order: 0, reason: "enough" })), "enough"],
    ["finalizeMessage", ({ id }) => run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: docs(id).at(-1)!._id, result: { status: "failed", error: "enough" } })), "enough"],
    ["finalizeMessage, as one that ended well", ({ id }) => run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: docs(id).at(-1)!._id, result: { status: "success" } })), "agent: not all of what the reply had said could be stored"],
    ["lib.abort", ({ id }) => run((ctx) => ctx.runMutation(c.lib.abort, { threadId: id })), "aborted"],
    ["its timeout", () => (h.advance(11 * 60_000), h.tick()), "Stream timed out"],
    ["another reply to its prompt", ({ id }) => action((ctx) => botOf(modelOf([[said("Fine.")]])).streamText(ctx, { threadId: id }, { promptMessageId: docs(id)[0]!._id, regenerate: true }, { saveStreamDeltas: NOW })), "Restarting"],
  ])("%s ends it", async (_, stop, error) => {
    for (const [x, types] of [[stuck(), "text,tool-call"], [stuck({ $filter: "x" }), "text"]] as const) {
      await stop(x);
      expect(rowsOf(x.id)[0]).toEqual(["assistant", "failed", TEXT, types]);
      expect(docs(x.id)[1]!.error).toBe(error);
      expect(streams(x.id)).toEqual([]);
    }
    expect(left()).toEqual(NONE);
  });
  it("one that cannot be read ends too", () => {
    const { id, streamId } = stuck();
    run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: 7, end: 8, parts: "[{", steps: [] }));
    expect(run((ctx) => abortStream(ctx, c, { streamId, reason: "enough" }))).toBe(true);
    expect(rowsOf(id)).toEqual([["assistant", "failed", "", ""]]);
    expect(left()).toEqual(NONE);
  });
  it("one that cannot be read has failed, also when it is ended by hand as one that ended well", () => {
    const { id, streamId } = stuck();
    run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: 7, end: 8, parts: "[{", steps: [] }));
    run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: docs(id).at(-1)!._id, result: { status: "success" } }));
    expect(rowsOf(id)).toEqual([["assistant", "failed", "", ""]]);
    expect(docs(id)[1]!.error).toBe("agent: not all of what the reply had said could be stored");
    expect(left()).toEqual(NONE);
  });
  it("one of more than a transaction reads has failed as well, with what it began with", () => {
    const { id, streamId } = stuck({ q: "x" }, "found");
    for (let i = 7; i < 47; i++) run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: i, end: i + 1, parts: JSON.stringify([{ type: "data-x", transient: true, data: "x".repeat(250 * 1024) }]), steps: [] }));
    run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: docs(id).at(-1)!._id, result: { status: "success" } }));
    expect(rowsOf(id)).toEqual([["assistant", "failed", TEXT, "text,tool-call"], ["tool", "failed", "", "tool-result"]]);
  });
  it("one that ended well by hand is a success when all of it is kept", () => {
    const { id } = stuck({ q: "x" }, "found");
    run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: docs(id).at(-1)!._id, result: { status: "success" } }));
    expect(rowsOf(id)).toEqual([["assistant", "success", TEXT, "text,tool-call"], ["tool", "success", "", "tool-result"]]);
  });

  it("in a project whose documents are smaller: it fails without its text", async () => {
    shard({ documentSize: 64 * 1024 });
    const id = thread();
    await expect(go(id, botOf(modelOf([[said("word ".repeat(8000))]], 0)), {}, { throttleMs: 100 })).rejects.toMatchObject({ code: "DocumentTooLarge" });
    expect(rowsOf(id)).toEqual([["assistant", "failed", "", ""]]);
    expect(left()).toEqual(NONE);
    // The same when it is stopped: the stream could hold it, in rows of 8 KB.
    const other = thread();
    const { streamId } = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: other, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
    for (let i = 0; i < 6; i++) {
      const parts = [...(i ? [] : [{ type: "start-step" }, { type: "text-start", id: "t" }]), { type: "text-delta", id: "t", delta: "x".repeat(8000) }];
      run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: i, end: i + 1, parts: JSON.stringify(parts), steps: i ? [] : [0] }));
    }
    expect(run((ctx) => abortStream(ctx, c, { streamId, reason: "enough" }))).toBe(true);
    expect(rowsOf(other)).toEqual([["assistant", "failed", "", ""]]);
    expect(docs(other)[1]!.error).toBe("enough");
    expect(left()).toEqual(NONE);
  });

  it("in such a project a reply goes on when a delta does not fit, in smaller ones, without what fits in none", async () => {
    shard({ documentSize: 24 * 1024 });
    const id = thread();
    const seen: Array<{ type: string; delta?: string }> = [];
    // The first write takes long: what comes meanwhile is more than a document.
    let slow = true;
    before = (name) => {
      if (name === "generations:saveStep") seen.push(...chunksOf(id, streams(id)[0]!.streamId));
      if (name !== "streams:append" || !slow) return undefined;
      slow = false;
      return new Promise((r) => setTimeout(r, 60));
    };
    const words = Array.from({ length: 6 }, (_, i) => said(String(i).repeat(1500)));
    await go(id, botOf(modelOf([[...words, call("a")], [said("Done.")]], 0), answering("z".repeat(9000))));
    expect(docs(id).map((m) => m.status)).toEqual(["success", "success", "success", "success"]);
    const text = seen.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("");
    expect(text.length).toBeGreaterThan(9000);
    expect(left()).toEqual(NONE);
  });

  const cyclic: Record<string, unknown> = {};
  cyclic.me = cyclic;
  let deep: unknown = 1;
  for (let i = 0; i < 3000; i++) deep = [deep];
  it.each([["a function", { f: () => 1 }], ["a circle", cyclic], ["a very deep list", deep]])("%s that a tool gave: it ends as without deltas", async (_, output) => {
    const errors: unknown[] = [];
    const on = (e: unknown) => void errors.push(e);
    process.on("unhandledRejection", on);
    const ends: unknown[] = [];
    for (const saveStreamDeltas of [undefined, NOW]) {
      const id = thread();
      const threw = await action(async (ctx) => {
        const r = await botOf(undefined, answering(output)).streamText(ctx, { threadId: id }, { prompt: "go", onError: () => {} }, saveStreamDeltas ? { saveStreamDeltas } : {});
        await r.consumeStream();
      }).then(() => "", (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 10));
      ends.push(docs(id).map((m) => [m.message!.role, m.status, m.error]));
      if (saveStreamDeltas) expect(docs(id).every((m) => m.status !== "pending"), threw).toBe(true);
      expect(left()).toEqual(NONE);
    }
    process.off("unhandledRejection", on);
    expect(ends[1]).toEqual(ends[0]);
    expect(errors).toEqual([]);
  });
});

describe("a stream that is stopped", () => {
  /** Runs a reply and does `f` before its `n`th delta. */
  async function at(n: number, f: (id: string) => unknown, bot = botOf()) {
    const id = thread();
    let calls = 0;
    before = (name) => (name === "streams:append" && ++calls === n ? void f(id) : undefined);
    const error = await go(id, bot).then(
      () => undefined,
      (e: Error) => e,
    );
    return { id, error, calls: () => calls };
  }
  it.each([
    ["by its id", (id: string) => run((ctx) => abortStream(ctx, c, { streamId: streams(id)[0]!.streamId, reason: "enough" }))],
    ["by its order", (id: string) => run((ctx) => abortStream(ctx, c, { threadId: id, order: 0, reason: "enough" }))],
    ["as a pending message", (id: string) => run((ctx) => ctx.runMutation(c.messages.finalizeMessage, { messageId: docs(id).at(-1)!._id, result: { status: "failed", error: "enough" } }))],
  ])("%s: the model is too, and what it had said is kept", async (_, stop) => {
    const model = modelOf([[said("Let me look, now. ".repeat(40))]]);
    const { id, calls } = await at(4, stop, botOf(model));
    expect(brief(id)).toEqual(["0.0 user success go", expect.stringMatching(/^0\.1 assistant failed\(enough\) Let/)]);
    expect(calls()).toBeLessThan(12);
    expect(model.doStreamCalls[0]!.abortSignal!.aborted).toBe(true);
    expect(left()).toEqual(NONE);
    expect(run((ctx) => abortStream(ctx, c, { threadId: id, order: 0, reason: "again" }))).toBe(false);
  });

  it("in its second step: the first one stays as it was saved", async () => {
    let first = 0;
    const id = thread();
    before = (name, a) => {
      if (name === "generations:saveStep") first = a.save;
      if (name === "streams:append" && first && /look|here/.test(a.parts)) run((ctx) => abortStream(ctx, c, { threadId: id, order: 0, reason: "enough" }));
      return undefined;
    };
    await go(id, botOf(modelOf([[said("Let me look, now."), call("a")], [said("It is not. "), said("It is here, and there. Done.")]])));
    expect(brief(id)).toEqual([...DONE.slice(0, 3), expect.stringMatching(/^0\.3 assistant failed\(enough\) It is not\. +It is $/)]);
    expect(left()).toEqual(NONE);
  });

  it("with a call its tool had not answered, or had", async () => {
    let stop: () => void;
    let stopped: Promise<void>;
    const say = async (when: (name: string, parts?: string) => boolean, execute: () => Promise<string>) => {
      const id = thread();
      stopped = new Promise((r) => (stop = () => (run((ctx) => abortStream(ctx, c, { threadId: id, order: 0, reason: "enough" })), r())));
      let seen = false;
      before = (name, a) => {
        if (!seen && when(name, a.parts)) {
          seen = true;
          setTimeout(stop, name === "streams:append" ? 5 : 0);
          if (name !== "streams:append") return stopped;
        }
        return undefined;
      };
      await go(id, botOf(undefined, { tools: { find: createTool({ inputSchema: jsonSchema({}), execute }) } }));
      return docs(id).slice(1).map((m) => [m.message!.role, m.status, (m.message!.content as any[]).map((p) => p.type).join()]);
    };
    expect(await say((_, parts) => !!parts?.includes("tool-input-available"), () => stopped.then(() => new Promise((r) => setTimeout(() => r("found"), 55))))).toEqual([["assistant", "failed", "text,tool-call"]]);
    expect(await say((name) => name === "generations:saveStep", async () => "found")).toEqual([["assistant", "failed", "text,tool-call"], ["tool", "failed", "tool-result"]]);
    expect(left()).toEqual(NONE);
  });

  it("by the caller's signal, or an error of the model: what it had said is kept", async () => {
    const id = thread();
    const signal = new AbortController();
    let calls = 0;
    before = (name) => (name === "streams:append" && ++calls === 4 ? void signal.abort(new Error("enough")) : undefined);
    await go(id, botOf(), { abortSignal: signal.signal });
    expect(brief(id)[1]).toMatch(/^0\.1 assistant failed\(.*enough.*\) Let me/);
    const never = thread();
    await go(never, botOf(), { abortSignal: signal.signal }); // aborted before the call
    expect(brief(never)[1]).toMatch(/^0\.1 assistant failed\(.*enough.*\)/);
    const broken = modelOf();
    broken.doStream = async () => ({ stream: new ReadableStream({ start: (x) => (x.enqueue({ type: "stream-start", warnings: [] }), x.enqueue({ type: "text-start", id: "1" }), x.enqueue({ type: "text-delta", id: "1", delta: "Some of it. " }), x.enqueue({ type: "error", error: new Error("broken") }), x.close()) }) });
    const other = thread();
    // An error of the model does not make the call throw, as in Convex.
    await go(other, botOf(broken), { onError: () => {} });
    expect(brief(other)[1]).toMatch(/^0\.1 assistant failed\(.*broken.*\) Some of it\./);
    expect(left()).toEqual(NONE);
  });

  it("before what came last is written: that is kept too", async () => {
    const signal = new AbortController();
    const slow = modelOf();
    slow.doStream = async () => ({
      stream: new ReadableStream({
        start(x) {
          for (const p of [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: "One. " }, { type: "text-delta", id: "1", delta: "Two. " }]) x.enqueue(p as never);
          setTimeout(() => signal.abort(new Error("enough")), 30);
        },
      }),
    });
    const id = thread();
    await go(id, botOf(slow), { abortSignal: signal.signal }, { throttleMs: 60_000 });
    expect(brief(id)[1]).toMatch(/^0\.1 assistant failed\(.*enough.*\) One\. Two\./);
  });

  it("by a save that fails: the call throws it", async () => {
    const id = thread();
    before = (name) => {
      if (name === "generations:saveStep") throw new Error("no space");
      return undefined;
    };
    await expect(go(id)).rejects.toThrow("no space");
    expect(brief(id)).toEqual(["0.0 user success go", expect.stringMatching(/^0\.1 assistant failed\(.*no space.*\) Let me look, now\./), expect.stringMatching(/^0\.2 tool failed/)]);
    expect(left()).toEqual(NONE);
  });

  it.each([
    ["its message", (id: string) => run((ctx) => ctx.runMutation(c.messages.deleteByIds, { messageIds: [docs(id).at(-1)!._id] })), 1],
    ["its prompt", (id: string) => run((ctx) => ctx.runMutation(c.messages.deleteByIds, { messageIds: [docs(id)[0]!._id] })), 1],
    ["its order", (id: string) => run((ctx) => ctx.runMutation(c.messages.deleteByOrder, { threadId: id, startOrder: 0, endOrder: 1 })), 0],
    ["its thread", (id: string) => run((ctx) => ctx.runMutation(c.threads.deleteAllForThreadIdAsync, { threadId: id })), 0],
  ])("by the deletion of %s: nothing of what it said stays", async (_, remove, rows) => {
    await at(4, remove, botOf(modelOf([[said("secret one. ".repeat(40))]])));
    await h.tick();
    expect(count("messages")).toBe(rows);
    expect(left()).toEqual(NONE);
    for (const t of ["messages", "messageDetails", "streams", "streamChunks"]) expect(JSON.stringify(h.sql(`SELECT * FROM "agent$${t}"`))).not.toContain("secret");
  });

  it("by the main entry's calls: abort, and a run that is over its time", () => {
    for (const end of [
      (id: string) => ({ ref: c.lib.abort, args: { threadId: id } }),
      (id: string) => ({ ref: c.lib.abort, args: { messageId: docs(id).at(-1)!._id } }),
      (id: string) => ({ ref: c.lib.abort, args: { threadId: id, seal: true }, sealed: true }),
    ]) {
      const id = thread();
      const { streamId } = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: id, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
      run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: 0, end: 3, parts: '[{"type":"start-step"},{"type":"text-start","id":"a"},{"type":"text-delta","id":"a","delta":"Some."}]', steps: [0] }));
      const { ref, args, sealed } = end(id) as { ref: any; args: any; sealed?: boolean };
      run((ctx) => ctx.runMutation(ref, args));
      expect(docs(id)[1]).toMatchObject({ status: "failed" });
      expect(docs(id)[1]!.text ?? "").toBe(sealed ? "" : "Some.");
      expect(left()).toEqual(NONE);
    }
  });
});
