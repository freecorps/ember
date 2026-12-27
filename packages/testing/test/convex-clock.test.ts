// `finishAllScheduledFunctions(vi.runAllTimers)` moves the clock while a scheduled action runs. The action's own deadline must not
// pass while it works, and one that sleeps must still wake up.
import { defineSchema, defineTable, internalActionGeneric as internalAction, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v, type ActionCtx } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "../src/convex-test.ts";

const MINUTE = 60_000;
const schema = defineSchema({ log: defineTable({ what: v.string(), at: v.number() }) });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Work that the harness hears nothing of, for `n` turns of the event loop. */
const realTimeout = setTimeout;
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => realTimeout(resolve, 0));
};
/** A body that takes its time to be read. */
class SlowBlob extends Blob {
  override async arrayBuffer() {
    await turns(40);
    return super.arrayBuffer();
  }
}
/** `work` within five minutes, by the clock that the test moves. */
async function inTime(ctx: ActionCtx, name: string, work: () => Promise<unknown>): Promise<void> {
  const from = Date.now();
  let late = false;
  const deadline = setTimeout(() => void (late = true), 5 * MINUTE);
  await work();
  clearTimeout(deadline);
  await note(ctx, `${name} ${late || Date.now() !== from ? "late" : "in time"}`);
}
const note = (ctx: ActionCtx, what: string) => ctx.runMutation(unsafeRef<"mutation">("jobs:note"), { what });

/** A model's answer: a stream of a `fetch` that the test stubs. */
async function answer(signal: AbortSignal): Promise<string> {
  const res = await fetch("https://model.example/v1", { signal });
  const text = new TextDecoder();
  let all = "";
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    signal.throwIfAborted();
    all += text.decode(part, { stream: true });
  }
  return all;
}
/** Several calls and a stream, all of it within five minutes. */
async function digest(ctx: ActionCtx, name: string): Promise<void> {
  const stop = new AbortController();
  const deadline = setTimeout(() => stop.abort(new Error("too late")), 5 * MINUTE);
  const step = async (what: string) => {
    stop.signal.throwIfAborted();
    await note(ctx, `${name} ${what}`);
  };
  try {
    for (const i of [1, 2, 3]) await step(String(i));
    let bytes = 0;
    for (let i = 0; i < 20; i++) {
      const id = await ctx.storage.store(new Blob(["x".repeat(100_000), String(i)]));
      stop.signal.throwIfAborted();
      bytes += (await (await ctx.storage.get(id))!.arrayBuffer()).byteLength;
    }
    await step(`${bytes} bytes`);
    await step(await answer(stop.signal));
    await ctx.runAction(unsafeRef<"action">("jobs:nap"), { ms: 0, what: `${name} nested` });
    await step("done");
  } catch (e) {
    await note(ctx, `${name} failed: ${(e as Error).message}`);
  } finally {
    clearTimeout(deadline);
  }
}

const jobs = {
  note: mutation({ args: { what: v.string() }, handler: (ctx, { what }) => void ctx.db.insert("log", { what, at: ctx.now }) }),
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((l) => l.what) }),
  digest: internalAction({ args: { name: v.string() }, handler: (ctx, { name }) => digest(ctx, name) }),
  nap: internalAction({ args: { ms: v.number(), what: v.string() }, handler: async (ctx, { ms, what }) => {
    if (ms) await sleep(ms);
    await note(ctx, what);
  } }),
  /** A call that is long under way, and then a moment without one. */
  slowCall: internalAction({ handler: (ctx) => inTime(ctx, "a slow call", async () => {
    await ctx.storage.store(new SlowBlob(["x"]));
    await turns(3);
  }) }),
  slowStart: internalAction({ handler: (ctx) => inTime(ctx, "a slow start", () => turns(3)) }),
  launch: internalAction({ handler: async (ctx) => {
    await ctx.scheduler.runAfter(10_000, unsafeRef<"action">("jobs:slowStart"), {});
    await sleep(60 * MINUTE);
    await turns(20);
  } }),
  nested: internalAction({ handler: (ctx) => ctx.runAction(unsafeRef<"action">("jobs:nap"), { ms: 60 * MINUTE, what: "slept inside" }) }),
  poll: internalAction({ handler: async (ctx) => {
    for (let i = 0; i < 100; i++) {
      if (((await ctx.runQuery(unsafeRef<"query">("jobs:log"), {})) as string[]).includes("ready")) return note(ctx, "seen");
      await sleep(1000);
    }
    await note(ctx, "given up");
  } }),
  start: mutation({ args: { jobs: v.array(v.object({ fn: v.string(), args: v.record(v.any()), after: v.optional(v.number()) })) }, handler: (ctx, { jobs }) => {
    for (const j of jobs) ctx.scheduler.runAfter(j.after ?? 0, unsafeRef<"action">(`jobs:${j.fn}`), j.args);
  } }),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream<Uint8Array>({
    async start(c) {
      for (const word of ["a ", "short ", "answer"]) {
        await Promise.resolve();
        c.enqueue(new TextEncoder().encode(word));
      }
      c.close();
    },
  })));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(...list: Array<{ fn: string; args?: object; after?: number }>): Promise<{ log: string[]; ms: number }> {
  using t = convexTest(schema, { jobs });
  await t.mutation(unsafeRef<"mutation">("jobs:start"), { jobs: list.map((j) => ({ args: {}, ...j })) });
  const from = Date.now();
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return { log: (await t.query(unsafeRef<"query">("jobs:log"), {})) as string[], ms: Date.now() - from };
}
const DIGEST = (name: string) => [`${name} 1`, `${name} 2`, `${name} 3`, `${name} 2000030 bytes`, `${name} a short answer`, `${name} nested`, `${name} done`];

it("an action's deadline does not pass while it works: several calls, a file, a stream, another action", async () => {
  const { log } = await run({ fn: "digest", args: { name: "news" } });
  expect(log).toEqual(DIGEST("news"));
});

it("an action that sleeps wakes up, also inside another", async () => {
  const { log, ms } = await run({ fn: "nap", args: { ms: 60 * MINUTE, what: "slept" } }, { fn: "nested" });
  expect(log.sort()).toEqual(["slept", "slept inside"]);
  expect(ms).toBeGreaterThanOrEqual(60 * MINUTE);
});

it("the clock stands while a call is under way, for a moment after it, and as a job starts", async () => {
  expect((await run({ fn: "slowCall" })).log).toEqual(["a slow call in time"]);
  // (The clock has just moved to it, as the one that scheduled it sleeps, and that one says nothing as it wakes up.)
  expect((await run({ fn: "launch" })).log).toEqual(["a slow start in time"]);
});

it("one job sleeps while another works", async () => {
  const { log } = await run({ fn: "nap", args: { ms: 60 * MINUTE, what: "slept" } }, { fn: "digest", args: { name: "news" } });
  expect(log).toEqual([...DIGEST("news"), "slept"]);
});

it("an action that polls sees what a later job writes", async () => {
  const { log } = await run({ fn: "poll" }, { fn: "nap", args: { ms: 10_000, what: "ready" } });
  expect(log).toEqual(["ready", "seen"]);
});

describe("the rounds of finishAllScheduledFunctions", () => {
  /** `chain`: jobs one after the other, `ms` apart. `fork`: a job without an end, and one that is far ahead. */
  const lines = {
    chain: mutation({ args: { n: v.number(), ms: v.number() }, handler: (ctx, { n, ms }) => {
      ctx.db.insert("log", { what: `chain ${n}`, at: ctx.now });
      if (n > 1) ctx.scheduler.runAfter(ms, unsafeRef<"mutation">("lines:chain"), { n: n - 1, ms });
    } }),
    forever: mutation({ args: { ms: v.number() }, handler: (ctx, { ms }) => void ctx.scheduler.runAfter(ms, unsafeRef<"mutation">("lines:forever"), { ms }) }),
    fork: mutation({ args: { ms: v.number() }, handler: (ctx, { ms }) => {
      ctx.scheduler.runAfter(ms, unsafeRef<"mutation">("lines:forever"), { ms });
      ctx.scheduler.runAfter(60 * MINUTE, unsafeRef<"mutation">("lines:chain"), { n: 1, ms });
    } }),
    log: query({ handler: (ctx) => ctx.db.query("log").collect().map((l) => l.what) }),
  };
  const start = async (fn: "chain" | "forever" | "fork", args: object) => {
    const t = convexTest(schema, { lines });
    await t.mutation(unsafeRef<"mutation">(`lines:${fn}`), args as never);
    return { t, log: () => t.query(unsafeRef<"query">("lines:log"), {}) as Promise<string[]> };
  };
  /** Moves the clock at every `n`th call: the turns between wait, however fast the machine is. */
  const every = (n: number) => {
    let calls = 0;
    return () => void (++calls % n === 0 && vi.runAllTimers());
  };

  it("a turn that waits for a timer is none", async () => {
    const { t, log } = await start("chain", { n: 5, ms: 1000 });
    // Four sets of jobs, with nineteen turns before each.
    await t.finishAllScheduledFunctions(every(20), 5);
    expect(await log()).toEqual(["chain 5", "chain 4", "chain 3", "chain 2", "chain 1"]);
  });

  it("nor is one under real timers", async () => {
    vi.useRealTimers();
    const { t, log } = await start("chain", { n: 5, ms: 5 });
    await t.finishAllScheduledFunctions(() => undefined, 5);
    expect(await log()).toHaveLength(5);
  });

  it("each is a set of jobs that ran, and one more has to be allowed than there are, as in convex-test", async () => {
    const { t } = await start("chain", { n: 5, ms: 1000 });
    await expect(t.finishAllScheduledFunctions(vi.runAllTimers, 4)).rejects.toThrow(/after 4 rounds.*maxIterations/);
    const again = await start("chain", { n: 5, ms: 1000 });
    await again.t.finishAllScheduledFunctions(vi.runAllTimers, 5);
  });

  it.each(["fake", "real"])("a job without an end is an error, that names what waits and how often each ran (%s timers)", async (timers) => {
    if (timers === "real") vi.useRealTimers();
    const { t } = await start("fork", { ms: 1000 / (timers === "real" ? 200 : 1) });
    const e = await t.finishAllScheduledFunctions(timers === "real" ? () => undefined : () => vi.advanceTimersByTime(1000), 7).then(() => "no error", (e: Error) => e.message);
    expect(e).toMatch(/still pending after 7 rounds/);
    expect(e).toMatch(/Pending: lines:forever \(due .*lines:chain \(due /);
    // (Two of them within one turn, where a real clock jumps.)
    expect(Number(/Ran meanwhile: lines:forever (\d+) times/.exec(e)![1])).toBeGreaterThanOrEqual(7);
    t.close();
  });

  it("a timer that never fires is given up after twenty turns, and what is left waits on", async () => {
    const { t } = await start("chain", { n: 2, ms: 1000 });
    let turns = 0;
    await t.finishAllScheduledFunctions(() => void turns++, 5);
    expect(turns).toBeGreaterThanOrEqual(20);
    expect(turns).toBeLessThanOrEqual(25);
    expect((await t.ember()).scheduled()).toHaveLength(1);
  });
});
