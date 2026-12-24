// `saveStreamDeltas` of `/convex` when things go wrong: the action dies at any of its writes, a write fails, a model is
// silent for long, or another release of the component ran for a while.
import { actionGeneric, componentsOf, defineApp, defineSchema, mutationGeneric, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { jsonSchema } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortStream, Agent, agent, createThread, createTool, listMessages, listStreams, mockModel, syncStreams, type AgentComponent, type MessageDoc, type StreamDelta } from "../src/convex.ts";
import { harness } from "./harness.ts";

const app = defineApp().use(agent);
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }) } };
let h: ReturnType<typeof harness>;
let before: (name: string, args: any) => Promise<void> | undefined;
beforeEach(() => {
  before = () => undefined;
  h = harness({ schema: defineSchema({ tables: {} }), functions, app, beforeMutation: (name, a) => before(name.replace("@agent/", ""), a) });
});
afterEach(() => void vi.useRealTimers());
const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
const action = <R>(f: (ctx: ActionCtx) => Promise<R>): Promise<R> => ((act = f), h.runAction("api:act", {}) as Promise<R>);
const count = (table: string) => h.sql(`SELECT "_id" FROM "agent$${table}"`).length;
/** Rows of the two tables, and jobs. */
const left = () => [count("streams"), count("streamChunks"), h.jobs().length];
const NONE = [0, 0, 0];
const thread = () => run((ctx) => createThread(ctx, c));
const docs = (threadId: string): MessageDoc[] => run((ctx) => listMessages(ctx, c, { threadId, paginationOpts: { numItems: 50, cursor: null } })).page.reverse();
const brief = (threadId: string) => docs(threadId).map((m) => `${m.order}.${m.stepOrder} ${m.message!.role} ${m.status}${m.error ? `(${m.error})` : ""} ${m.text ?? "-"}`);
const streams = (threadId: string) => run((ctx) => listStreams(ctx, c, { threadId }));
const chunksOf = (threadId: string, streamId: string) =>
  (run((ctx) => syncStreams(ctx, c, { threadId, streamArgs: { kind: "deltas", cursors: [{ streamId, cursor: 0 }] } })) as { deltas: StreamDelta[] }).deltas.flatMap((d) => d.parts as Array<{ type: string; delta?: string }>);

const find = createTool({ description: "f", inputSchema: jsonSchema<{ q: string }>({ type: "object" }), execute: async () => "found" });
const said = (text: string) => ({ type: "text" as const, text });
const TWO_STEPS = [[said("Let me look, now."), { type: "tool-call" as const, toolCallId: "a", toolName: "find", input: '{"q":"x"}' }], [said("It is here, and there. Done.")]];
const modelOf = (contentSteps: any[] = TWO_STEPS) => mockModel({ contentSteps, chunkDelayInMs: 1 });
const botOf = (languageModel: any = modelOf()) => new Agent(c, { name: "bot", languageModel, maxSteps: 5, tools: { find } });
const NOW = { saveStreamDeltas: { throttleMs: 0 } };
const go = (threadId: string, bot = botOf()) => action((ctx) => bot.streamText(ctx, { threadId }, { prompt: "go" }, NOW));
const DONE = ["0.0 user success go", "0.1 assistant success Let me look, now.", "0.2 tool success -", "0.3 assistant success It is here, and there. Done."];
/** Lets due jobs run after `ms`. */
const later = (ms: number) => (h.advance(ms), h.tick());

describe("a stream whose action dies, or whose writes fail", () => {
  /** What a reply writes, by name. */
  async function writes() {
    const names: string[] = [];
    before = (name) => void names.push(name);
    await go(thread());
    return names;
  }

  it("cut at any write: ten minutes after the last one nothing is left, and what was said is kept", async () => {
    const names = await writes();
    const whole = "Let me look, now.It is here, and there. Done.";
    const kept: number[] = [];
    for (let n = 1; n < names.length; n++) {
      const id = thread();
      let i = 0;
      // The process is gone: nothing of it goes on.
      const dead = new Promise<void>((r) => {
        before = () => (++i > n ? (r(), new Promise(() => {})) : undefined);
      });
      void go(id).catch(() => {});
      await dead;
      expect(brief(id).at(-1), `after ${n} writes`).toMatch(/pending/);
      expect(streams(id)).toHaveLength(1);
      await later(9 * 60_000);
      expect(streams(id)).toHaveLength(1);
      const had = chunksOf(id, streams(id)[0]!.streamId).map((p) => p.delta ?? "").join("");
      await later(60_000);
      expect(left(), `after ${n} writes`).toEqual(NONE);
      const now = docs(id);
      expect(now.at(-1)).toMatchObject({ status: "failed", error: "Stream timed out" });
      expect(now.slice(1).map((m) => m.text ?? "").join("")).toBe(had);
      expect(whole.startsWith(had)).toBe(true);
      kept.push(had.length);
      // The same call again answers the prompt.
      before = () => undefined;
      await action((ctx) => botOf().streamText(ctx, { threadId: id }, { promptMessageId: now[0]!._id }, NOW));
      expect(brief(id).slice(-3).map((x) => x.slice(4))).toEqual(DONE.slice(1).map((x) => x.slice(4)));
      expect(left()).toEqual(NONE);
    }
    expect(kept).toEqual(kept.toSorted((a, b) => a - b));
    expect(kept.at(-1)).toBe(whole.length);
  }, 30_000);

  it("a delta whose answer is lost is written once, whichever it is", async () => {
    const names = await writes();
    for (let n = 2; n <= names.length; n++) {
      if (names[n - 1] !== "streams:append") continue;
      const id = thread();
      let i = 0;
      before = (name, a) => {
        if (++i !== n) return undefined;
        h.mutate(`@agent/${name}`, a);
        throw new Error("lost");
      };
      await go(id);
      expect(brief(id), `write ${n}`).toEqual(DONE);
      expect(left()).toEqual(NONE);
    }
  });

  it("a write that fails twice stops the model, and the reply fails with that", async () => {
    const id = thread();
    let calls = 0;
    const model = modelOf([[said("Let me look, now. ".repeat(40))]]);
    before = (name) => {
      if (name === "streams:append" && ++calls > 3) throw new Error("no more room");
      return undefined;
    };
    await go(id, botOf(model));
    expect(calls).toBe(5);
    expect(brief(id)[1]).toMatch(/^0\.1 assistant failed\(no more room\) Let/);
    expect(model.doStreamCalls[0]!.abortSignal!.aborted).toBe(true);
    expect(left()).toEqual(NONE);
  });

  it("a model that thinks for long is not timed out: the stream says that it goes on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const id = thread();
    const names: string[] = [];
    let fail = 1;
    before = (name) => {
      names.push(name);
      if (name === "streams:heartbeat" && fail-- > 0) throw new Error("lost");
      return undefined;
    };
    let answer!: () => void;
    const model = modelOf([[said("Done.")]]);
    const { doStream } = model;
    model.doStream = async (o) => {
      const r = await doStream.call(model, o);
      const wait = new TransformStream({
        async transform(p, out) {
          if (p.type === "text-delta") await new Promise<void>((x) => (answer = x));
          out.enqueue(p);
        },
      });
      return { ...r, stream: r.stream.pipeThrough(wait) };
    };
    const reply = go(id, botOf(model));
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      await later(60_000);
    }
    expect(streams(id)).toHaveLength(1);
    expect(names.filter((x) => x === "streams:heartbeat").length).toBeGreaterThanOrEqual(5);
    answer();
    await vi.advanceTimersByTimeAsync(5000);
    await reply;
    expect(brief(id)[1]).toBe("0.1 assistant success Done.");
    expect(left()).toEqual(NONE);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("what another release leaves", () => {
  const purge = async (all: boolean) => {
    run((ctx) => ctx.runMutation(all ? c.messages.purgeDetails : c.messages.purgeOrphans, {}));
    await h.tick();
  };
  function some(n: number) {
    const id = thread();
    const { streamId } = run((ctx) => ctx.runMutation(c.generations.begin, { threadId: id, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
    run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: 0, end: 1, parts: '[{"type":"start-step"}]', steps: [0] }));
    for (let i = 1; i <= n; i++) run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: i, end: i + 1, parts: JSON.stringify([{ type: "x", text: "secret".repeat(1500) }]), steps: [] }));
    return { id, streamId };
  }
  /** Ends the reply of a thread as a release that knows no streams does. */
  const endElsewhere = (id: string) => h.sql(`UPDATE "agent$messages" SET "status" = 'success', "runId" = NULL WHERE "thread" = '${id}' AND "stepOrder" = 1`);

  it("purgeOrphans: the streams of replies it ended, and not one that goes on", async () => {
    const live = some(3);
    const ended = some(3);
    endElsewhere(ended.id);
    expect([count("streams"), count("streamChunks")]).toEqual([2, 8]);
    // It is in no listing meanwhile.
    expect(streams(ended.id)).toEqual([]);
    await purge(false);
    expect([count("streams"), count("streamChunks")]).toEqual([1, 4]);
    expect(chunksOf(live.id, live.streamId)).toHaveLength(4);
    run((ctx) => abortStream(ctx, c, { streamId: live.streamId, reason: "x" }));
    expect([count("streams"), count("streamChunks")]).toEqual([0, 0]);
  });

  it("purgeOrphans: chunks whose stream is gone, and no other", async () => {
    const live = some(3);
    const gone = some(3);
    // Its deletion went on in a job that such a release did not know.
    h.sql(`DELETE FROM "agent$streams" WHERE "_id" = '${gone.streamId}'`);
    expect(count("streamChunks")).toBe(8);
    await purge(false);
    expect([count("streams"), count("streamChunks")]).toEqual([1, 4]);
    expect(chunksOf(live.id, live.streamId)).toHaveLength(4);
  });

  it("one it ended goes by itself too, once its time is over", async () => {
    const ended = some(3);
    endElsewhere(ended.id);
    await later(11 * 60_000);
    expect(left()).toEqual(NONE);
    expect(brief(ended.id)[1]).toMatch(/success/);
  });

  it("purgeDetails: those that go on too, and their replies stop", async () => {
    const live = some(3);
    await purge(true);
    expect(left()).toEqual(NONE);
    expect(brief(live.id)[1]).toMatch(/failed\(The details of the messages were deleted\)/);
    for (const t of ["messages", "messageDetails"]) expect(JSON.stringify(h.sql(`SELECT * FROM "agent$${t}"`))).not.toContain("secret");
  });

  it("many of them, a batch per job", async () => {
    for (let i = 0; i < 70; i++) endElsewhere(some(1).id);
    await purge(false);
    expect([count("streams"), count("streamChunks")]).toEqual([0, 0]);
  });
});
