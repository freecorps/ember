// `defineComponent({ jobFailed })` (#549): a component is told when one of its scheduled jobs fails for good. A kill is a
// real one, `ctx.abort()` inside the handler, which local workerd's own alarms then retry.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { anyComponents, componentBuilders, defineApp, defineComponent, defineSchema, defineTable, internalAction, internalMutation, jobFailedArgs, mutation, query, unsafeRef, v } from "@freecorps/ember-server";
import { WorkflowManager, workflows, type WorkflowStep } from "@freecorps/ember-workflows";
import { vOnCompleteArgs, Workpool, workpool } from "@freecorps/ember-workpool";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, Shard } from "../src/index.ts";
import { JOB_KILLED } from "../src/killed-jobs.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

/** The object each shard runs in now. */
const objects = new Map<string, DurableObjectState>();
const dead = new WeakSet<DurableObjectState>();
/** When a shard was last killed, until `look` gave back what was lost. */
const killedAt = new Map<string, number>();
/** What ran, per shard, whether or not it was committed. */
const calls = new Map<string, string[]>();
const called = (s: string, what: string) => void calls.set(s, [...(calls.get(s) ?? []), what]);
const count = (s: string, what: string) => (calls.get(s) ?? []).filter((c) => c === what).length;
const kill = (s: string): never => {
  const ctx = objects.get(s)!;
  dead.add(ctx);
  killedAt.set(s, Date.now());
  ctx.abort("killed by the test");
  throw new Error("killed");
};

const heardSchema = defineSchema({ tables: { heard: defineTable({ jobId: v.string(), fn: v.string(), args: v.any(), error: v.string() }), wrote: defineTable({ n: v.number() }) } });
const own = componentBuilders<typeof heardSchema, undefined>();
const how = v.union(v.literal("fine"), v.literal("throws"), v.literal("kills"));
const jobArgs = { s: v.string(), how, deaf: v.optional(v.boolean()), pad: v.optional(v.string()) };
const make = (name: string, jobFailed: boolean) =>
  defineComponent({
    name,
    schema: heardSchema,
    functions: {
      lib: {
        all: own.query({ args: {}, handler: (ctx) => ctx.db.query("heard").collect() }),
        put: own.mutation({ args: jobArgs, handler: (ctx, a) => ctx.scheduler.runAfter(0, "lib:work", a) }),
        putAction: own.mutation({ args: jobArgs, handler: (ctx, a) => ctx.scheduler.runAfter(0, "lib:act", a) }),
        work: own.internalMutation({
          args: jobArgs,
          handler: (ctx, a) => {
            called(a.s, "work");
            ctx.db.insert("wrote", { n: 1 });
            if (a.how === "kills") kill(a.s);
            if (a.how === "throws") throw new Error(`an ordinary failure${"\n".repeat(a.pad ? 20_000 : 0)}`);
          },
        }),
        act: own.internalAction({
          args: jobArgs,
          handler: async () => {
            throw new Error("the action failed");
          },
        }),
        heard: own.internalMutation({
          args: jobFailedArgs,
          handler: (ctx, a) => {
            if ((a.args as { deaf?: boolean } | null)?.deaf) throw new Error("the notice fails too");
            ctx.db.insert("heard", a);
          },
        }),
      },
    },
    ...(jobFailed ? { jobFailed: "lib:heard" } : {}),
  });

const flow = new WorkflowManager(anyComponents.workflows);
const pool = new Workpool(anyComponents.workpool, { maxParallelism: 1 });
const forgetful = new Workpool(anyComponents.workpool, { maxParallelism: 1, retentionMs: 0 });
/** Workflows wait here, in their handler, until the test lets them go. */
const gates = new Map<string, { open: () => void; opened: Promise<void> }>();
const gate = (s: string) => {
  if (!gates.has(s)) {
    let open = () => {};
    const opened = new Promise<void>((ok) => (open = ok));
    gates.set(s, { open, opened });
  }
  return gates.get(s)!;
};
const hold = (s: string) => {
  called(s, "hold");
  return gate(s).opened;
};
const ref = (name: string) => unsafeRef<"mutation">(name) as never;
/** `ctx`, for calls by names that the types do not know. */
type Loose = { runMutation(fn: unknown, args: unknown): unknown; runQuery(fn: unknown, args: unknown): unknown; scheduler: { runAfter(ms: number, fn: unknown, args: unknown): unknown } };
const loose = (ctx: unknown) => ctx as Loose;
const context = v.object({ s: v.string(), label: v.string(), kills: v.optional(v.boolean()) });
type Context = { s: string; label: string; kills?: boolean };
const complete = (ctx: unknown, c: Context, result: unknown) => {
  called(c.s, `onComplete:${c.label}`);
  (ctx as { db: { insert(t: string, d: unknown): void } }).db.insert("done", { label: c.label, result });
  if (c.kills) kill(c.s);
};
/** Over the 1 MiB a stored value may have: the mutation that records it always throws. */
const TOO_BIG = 3_000_000;
/** The workflows that take their shard's name. */
const WITH_S = new Set(["batch", "fan", "again", "event", "dies", "charge"]);
const functions = {
  flows: {
    tooBig: flow.define({ handler: async () => "x".repeat(TOO_BIG) }),
    caught: flow.define({
      handler: async (step: WorkflowStep) => {
        try {
          await step.runAction("app:big", {});
        } catch (e) {
          return `caught: ${(e as Error).message}`;
        }
        return "not caught";
      },
    }),
    quick: flow.define({ handler: async () => "ok" }),
    fan: flow.define({
      args: { s: v.string() },
      handler: async (step: WorkflowStep, { s }) => {
        await Promise.all([step.runAction("app:rest", { ms: 0 }), step.runAction("app:rest", { ms: 300 })]);
        await step.runMutation("app:mark", { s });
        await hold(s);
        return "ok";
      },
    }),
    /** Beside an action, the batch waits for an event. What follows it may kill, before or after a step of its own. */
    batch: flow.define({
      args: { s: v.string() },
      handler: async (step: WorkflowStep, { s }) => {
        await Promise.all([step.runAction("app:rest", { ms: 0 }), step.waitForEvent("go")]);
        if (s.endsWith("step")) {
          await step.runMutation("app:mark", { s });
          await sleep(100); // the step is on disk when the kill comes
        }
        if (!s.endsWith("fine")) kill(s);
        return "ok";
      },
    }),
    again: flow.define({
      args: { s: v.string() },
      handler: async (step: WorkflowStep, { s }) => step.runAction("app:second", { s }, { retry: { maxAttempts: 2, initialBackoffMs: 600_000 } }), // the test says when it is over
    }),
    event: flow.define({
      args: { s: v.string() },
      handler: async (step: WorkflowStep, { s }) => {
        await step.waitForEvent("go", { timeoutMs: 3_600_000 });
        await step.runMutation("app:mark", { s });
        await hold(s);
        return "ok";
      },
    }),
    charge: flow.define({
      args: { s: v.string() },
      handler: async (step: WorkflowStep, { s }) => {
        const [, , then, retries] = s.split(":");
        try {
          await step.runAction("app:charge", { s }, ...(retries === "retry" ? [{ retry: { maxAttempts: 2, initialBackoffMs: 1 } }] : []));
        } catch {
          return "compensated";
        }
        if (then === "mutation") await step.runMutation("app:die", { s });
        return "charged";
      },
    }),
    dies: flow.define({
      args: { s: v.string() },
      handler: async (step: WorkflowStep, { s }) => {
        await step.runAction("app:rest", { ms: 0 });
        await step.runMutation("app:mark", { s });
        await step.runMutation("app:die", { s });
      },
    }),
  },
  app: {
    rest: internalAction({ args: { ms: v.number() }, handler: async (_ctx, a) => sleep(a.ms) }),
    second: internalAction({
      args: { s: v.string() },
      handler: async (_ctx, a) => {
        called(a.s, "second");
        if (count(a.s, "second") === 1) throw new Error("the first attempt");
        return "ok";
      },
    }),
    charge: internalAction({ args: { s: v.string() }, handler: async (_ctx, a) => (called(a.s, "charge"), "paid") }),
    enqueueCharge: mutation({
      args: { s: v.string() },
      handler: (ctx, { s }) => pool.enqueueAction(ctx as never, ref("app:charge"), { s } as never, { onComplete: ref("app:itemDone"), context: { s, label: "charge", kills: true } } as never),
    }),
    steps: query({ args: { id: v.string() }, handler: (ctx, a) => loose(ctx).runQuery(unsafeRef("@workflows/lib:steps"), a) }),
    mark: internalMutation({ args: { s: v.string() }, handler: () => null }),
    die: internalMutation({ args: { s: v.string() }, handler: (_ctx, a) => kill(a.s) }),
    go: mutation({ args: { id: v.string() }, handler: (ctx, a) => flow.sendEvent(ctx as never, a.id as never, "go" as never, null as never) }),
    heardBy: query({ args: { fns: v.array(v.string()) }, handler: (ctx, a) => a.fns.map((fn) => loose(ctx).runQuery(unsafeRef(fn), {})) }),
    big: internalAction({ args: {}, handler: async () => "x".repeat(TOO_BIG) }),
    start: mutation({
      args: { flow: v.string(), contexts: v.array(context) },
      handler: (ctx, a) => a.contexts.map((c) => flow.start(ctx as never, unsafeRef<"action">(`flows:${a.flow}`) as never, (WITH_S.has(a.flow) ? { s: c.s } : {}) as never, { onComplete: ref("app:flowDone"), context: c } as never)),
    }),
    flowDone: internalMutation({ args: { workflowId: v.string(), outcome: v.any(), context }, handler: (ctx, a) => complete(ctx, a.context, a.outcome) }),
    item: internalMutation({
      args: { s: v.string(), label: v.string(), kills: v.optional(v.boolean()) },
      handler: (_ctx, a) => {
        called(a.s, `item:${a.label}`);
        if (a.kills) kill(a.s);
      },
    }),
    enqueue: mutation({
      args: { items: v.array(v.object({ s: v.string(), label: v.string(), kills: v.optional(v.boolean()), lastKills: v.optional(v.boolean()) })) },
      handler: (ctx, a) => a.items.map(({ lastKills, ...x }) => pool.enqueueMutation(ctx as never, ref("app:item"), x as never, { onComplete: ref("app:itemDone"), context: { s: x.s, label: x.label, kills: lastKills ?? false } } as never)),
    }),
    enqueueForgotten: mutation({
      args: { s: v.string(), label: v.string(), lastKills: v.boolean() },
      handler: (ctx, { s, label, lastKills }) => forgetful.enqueueMutation(ctx as never, ref("app:item"), { s, label, kills: true } as never, { onComplete: ref("app:itemDone"), context: { s, label, kills: lastKills } } as never),
    }),
    itemDone: internalMutation({
      args: vOnCompleteArgs,
      handler: (ctx, a) => {
        const c = a.context as Context;
        called(c.s, `itemDone:${c.label}:${pool.status(ctx as never, a.workId as never)?.state ?? "gone"}`);
        complete(ctx, c, a.result);
      },
    }),
    putTold: mutation({ args: { fn: v.string(), a: v.any() }, handler: (ctx, { fn, a }) => loose(ctx).runMutation(unsafeRef(fn), a) }),
    putPlain: mutation({ args: {}, handler: (ctx) => loose(ctx).scheduler.runAfter(0, unsafeRef("app:plain"), {}) }),
    seen: query({
      args: { flows: v.array(v.string()), items: v.array(v.string()) },
      handler: (ctx, a) => ({
        heard: loose(ctx).runQuery(unsafeRef("@told/lib:all"), {}),
        done: (ctx as unknown as { db: { query(t: string): { collect(): unknown[] } } }).db.query("done").collect(),
        flows: a.flows.map((id) => flow.status(ctx as never, id)),
        items: a.items.map((id) => pool.status(ctx as never, id as never)),
        stats: pool.stats(ctx as never),
      }),
    }),
    plain: internalMutation({
      args: {},
      handler: () => {
        throw new Error("the app's own job");
      },
    }),
  },
};
// Action jobs run in the shard: no queue, and none of the shared worker's recorder.
const { crons: _c, triggers: _t, dispatchAction: _d, ...base } = config;
const app = {
  ...base,
  app: defineApp({}).use(make("told", true)).use(make("quiet", false)).use(make("outer", true).use(make("silent", false)).use(make("hears", true))).use(workflows).use(workpool),
  schema: defineSchema({ tables: { done: defineTable({ label: v.string(), result: v.any() }) } }),
  functions,
  scheduler: { ...config.scheduler, backoffBaseMs: 20, maxAttempts: 2 },
};

let worker: ReturnType<typeof createEmberWorker>;
/** The action jobs that the shards with a `consumer` sent to it. */
const queues = new Map<string, unknown[]>();
/** Jobs the consumer is running, per shard. */
const consuming = new Map<string, number>();
/**
 * From here on this shard's action jobs run in the Worker, as the Queue's consumer runs them: they outlive the shard's
 * object, and its alarm does not wait for one that is still running. Until `stop`.
 */
function consumer(s: string): { stop: () => void } {
  const sent: unknown[] = [];
  queues.set(s, sent);
  let on = true;
  void (async () => {
    for (; on; await sleep(20)) {
      for (const body of sent.splice(0)) {
        consuming.set(s, (consuming.get(s) ?? 0) + 1);
        void worker.queue!({ queue: "ember-actions", messages: [{ body, attempts: 1, timestamp: new Date(), ack: () => {}, retry: () => {} }] } as never, env as never, {} as never).finally(() => consuming.set(s, consuming.get(s)! - 1));
      }
    }
  })();
  return { stop: () => void (on = false) };
}

const realAlarm = Shard.prototype.alarm;
beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  Shard.prototype.alarm = function (this: Shard, info?: AlarmInvocationInfo) {
    const x = this as unknown as { shardName?: string; ctx: DurableObjectState; cfg: object };
    if (x.shardName) objects.set(x.shardName, x.ctx);
    const sent = queues.get(x.shardName ?? "");
    if (sent) x.cfg = { ...x.cfg, dispatchAction: async (_env: unknown, msg: unknown) => void sent.push(msg) };
    return realAlarm.call(this, info);
  };
  worker = createEmberWorker(app as never);
});
afterAll(() => {
  Shard.prototype.alarm = realAlarm;
  setEmberConfig(config);
  vi.restoreAllMocks();
});

const inside = <T>(shard: string, f: (i: Shard, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Shard, s));
type Job = { job_id: string; fn: string; state: string; attempts: number; last_error: string | null };
type Seen = {
  jobs: Job[];
  heard: Array<{ jobId: string; fn: string; args: unknown; error: string }>;
  done: Array<{ label: string; result: Record<string, unknown> }>;
  flows: Array<Record<string, unknown> | null>;
  items: Array<Record<string, unknown> | null>;
  stats: Record<string, unknown>;
};
type Out = { ok: boolean; value: unknown; error?: unknown };
const call = async <T>(shard: string, fn: string, args: unknown): Promise<T> => {
  const r = (await inside(shard, async (i, s) => {
    (i as unknown as { setMeta(k: string, v: string): void }).setMeta("catalog_registered", String(Date.now()));
    void s;
    return i.mutation(shard, fn, args as never, null, true);
  })) as unknown as Out;
  expect(r, fn).toMatchObject({ ok: true });
  return r.value as T;
};
const look = (shard: string, flows: string[], items: string[]): Promise<Seen> =>
  inside(shard, async (i, s) => {
    // An action that ran in a killed object is lost with it: the job comes back now, not after its 5 minutes. One the
    // consumer ran is not: its outcome reaches the new object (#566).
    if (killedAt.has(shard) && !dead.has(s) && !consuming.get(shard)) {
      const at = killedAt.get(shard)!;
      killedAt.delete(shard);
      if (s.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE state = 'running' AND updated_at <= ? RETURNING id", at).toArray().length) await s.storage.setAlarm(Date.now());
    }
    const r = (await i.query(shard, "app:seen", { flows, items } as never, null, true)) as unknown as Out;
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return { ...(r.value as Omit<Seen, "jobs">), jobs: s.storage.sql.exec("SELECT job_id, fn, state, attempts, last_error FROM _jobs ORDER BY id").toArray() as Job[] };
  });
/** Polls until `f` holds and no job is left to run; a poll may meet the object as it dies. */
async function until(shard: string, f: (x: Seen) => boolean, o: { flows?: string[]; items?: string[] } = {}): Promise<Seen> {
  const end = Date.now() + 50_000;
  let last: Seen | undefined;
  let error: unknown;
  for (;;) {
    last = await look(shard, o.flows ?? [], o.items ?? []).catch((e) => ((error = e), last));
    if (last && f(last)) return last;
    if (Date.now() > end) throw new Error(`${shard}: not seen in time: ${String(error)} ${JSON.stringify(last).slice(0, 2500)} ${JSON.stringify(calls.get(shard))}`);
    await sleep(100);
  }
}
const ended = (j: Job) => j.state === "success" || j.state === "failed";
/** Every job but the workpool's tick, which waits for minutes. */
const over = (x: Seen) => x.jobs.filter((j) => j.fn !== "@workpool/lib:tick").every(ended);
const jobsOf = (x: Seen, fn: string) => x.jobs.filter((j) => j.fn === fn);
const KILLED = expect.stringMatching(/^JobKilled: /) as unknown as string;

describe.concurrent("a component's own job", { timeout: 60_000 }, () => {
  for (const [how, error] of [["throws", expect.stringMatching(/an ordinary failure/)], ["kills", KILLED]] as const) {
    it(`${how}: its component hears once, when the attempts are used up`, async () => {
      const s = `heard:${how}`;
      const args = { s, how };
      const job = await call<string>(s, "app:putTold", { fn: "@told/lib:put", a: args });
      const x = await until(s, (y) => over(y) && y.jobs.length === 2);
      expect(jobsOf(x, "@told/lib:work")).toMatchObject([{ state: "failed", attempts: 2 }]);
      expect(x.heard).toMatchObject([{ jobId: job, fn: "lib:work", args, error }]);
      expect(jobsOf(x, "@told/lib:heard")).toMatchObject([{ state: "success", attempts: 1 }]);
    });
  }

  it("an action job: the same", async () => {
    const s = "heard:action";
    await call(s, "app:putTold", { fn: "@told/lib:putAction", a: { s, how: "throws" } });
    expect((await until(s, (y) => over(y) && y.jobs.length === 2)).heard).toMatchObject([{ fn: "lib:act", error: expect.stringMatching(/the action failed/) }]);
  });

  it("the notice's own failure tells nobody", async () => {
    const s = "heard:deaf";
    await call(s, "app:putTold", { fn: "@told/lib:put", a: { s, how: "throws", deaf: true } });
    const x = await until(s, (y) => over(y) && y.jobs.length >= 2);
    await sleep(1_000);
    expect((await look(s, [], [])).jobs).toHaveLength(2);
    expect(jobsOf(x, "@told/lib:heard")).toMatchObject([{ state: "failed", attempts: 2 }]);
  });

  it("nothing is written for a job that ends well, a component that names no handler, or the app's own job", async () => {
    const s = "heard:quiet";
    await call(s, "app:putTold", { fn: "@told/lib:put", a: { s, how: "fine" } });
    await call(s, "app:putTold", { fn: "@quiet/lib:put", a: { s, how: "throws" } });
    await call(s, "app:putPlain", {});
    const x = await until(s, over);
    expect(x.jobs.map((j) => [j.fn, j.state])).toEqual([["@told/lib:work", "success"], ["@quiet/lib:work", "failed"], ["app:plain", "failed"]]);
  });

  /** The most bytes a value (and a row) may have here (`SQLITE_TOOBIG`). */
  const rowLimit = (st: DurableObjectState): number => {
    let [fits, over] = [1_000_000, 64_000_000];
    while (over - fits > 1) {
      const n = Math.floor((fits + over) / 2);
      try {
        st.storage.sql.exec("SELECT length(?)", "x".repeat(n)).toArray();
        fits = n;
      } catch {
        over = n;
      }
    }
    return fits;
  };

  for (const fn of ["work", "act"]) {
    it(`${fn}: arguments that do not parse: the job fails all the same, and the notice comes without them`, async () => {
      const s = `heard:torn:${fn}`;
      await inside(s, async (i, st) => {
        await i.enqueueJob(s, { fn: `@told/lib:${fn}`, kind: fn === "act" ? "action" : "mutation", args: { s, how: "fine" }, runAt: Date.now() + 3_600_000 } as never);
        st.storage.sql.exec("UPDATE _jobs SET args = '{', run_at = 1");
        await st.storage.setAlarm(Date.now() + 1);
      });
      const x = await until(s, (y) => over(y) && y.heard.length === 1);
      expect(jobsOf(x, `@told/lib:${fn}`)).toMatchObject([{ state: "failed", attempts: 2 }]);
      expect(x.heard).toMatchObject([{ fn: `lib:${fn}`, args: null }]);
    });
  }

  // The job's row takes its error (cut to 8,192), and the notice, where each line break is two characters, does not fit;
  // then not even the job's row does.
  for (const [room, kept] of [[12_000, 8_192], [5_000, null]] as const) it(`arguments ${room} bytes under a row's size: the job fails, and the notice comes without them, its error cut`, async () => {
    const s = `heard:big:${room}`;
    const pad = "x".repeat((await inside(s, (_i, st) => rowLimit(st))) - room);
    await inside(s, (i) => i.enqueueJob(s, { fn: "@told/lib:work", args: { s, how: "throws", pad }, runAt: Date.now() } as never));
    const x = await until(s, (y) => over(y) && y.heard.length === 1);
    expect(x.heard).toMatchObject([{ fn: "lib:work", args: null }]);
    expect(x.heard[0]!.error).toHaveLength(500);
    expect(jobsOf(x, "@told/lib:work")).toMatchObject([{ state: "failed", attempts: 2 }]);
    expect(jobsOf(x, "@told/lib:work")[0]!.last_error?.length ?? null).toBe(kept);
  });

  it("arguments that leave no room for the error of a kill: the second kill still counts as one, and the job fails", async () => {
    const s = "heard:full";
    await inside(s, async (i, st) => {
      const limit = rowLimit(st);
      const at = Date.now() + 3_600_000;
      let spare = false; // room for the lease, not for the error
      for (let room = 0; ; room += 20) {
        if (spare) st.storage.sql.exec("DELETE FROM _jobs");
        const { ok } = await i.enqueueJob(s, { fn: "@told/lib:work", args: { s, how: "kills", pad: "x".repeat(limit - room) }, runAt: at } as never).then(() => ({ ok: true }), () => ({ ok: false }));
        if (spare) break;
        spare = ok;
        if (room > 1_000) throw new Error("no row that large");
      }
      expect(st.storage.sql.exec("SELECT COUNT(*) AS n FROM _jobs").one().n).toBe(1);
      expect(() => st.storage.sql.exec("UPDATE _jobs SET last_error = ?", `${JOB_KILLED.code}: ${JOB_KILLED.message}`)).toThrow(/too big/i);
      st.storage.sql.exec("UPDATE _jobs SET run_at = 1");
      await st.storage.setAlarm(Date.now() + 1);
    });
    const x = await until(s, (y) => over(y) && y.heard.length === 1);
    expect(jobsOf(x, "@told/lib:work")).toMatchObject([{ state: "failed", attempts: 2, last_error: "" }]);
    expect(x.heard).toMatchObject([{ fn: "lib:work", args: null, error: KILLED }]);
  });

  it("a nested install's failed job: told to that install, never to the one around it", async () => {
    const s = "heard:nested";
    for (const fn of ["@outer/@silent/lib:put", "@outer/@hears/lib:put"]) await call(s, "app:putTold", { fn: `&${fn}`, a: { s, how: "throws" } });
    const x = await until(s, (y) => over(y) && y.jobs.length === 3);
    expect(x.jobs.map((j) => [j.fn, j.state])).toEqual([["@outer/@silent/lib:work", "failed"], ["@outer/@hears/lib:work", "failed"], ["@outer/@hears/lib:heard", "success"]]);
    const heard = await inside(s, async (i) => ((await i.query(s, "app:heardBy", { fns: ["@outer/lib:all", "&@outer/@hears/lib:all"] } as never, null, true)) as unknown as Out).value);
    expect(heard).toMatchObject([[], [{ fn: "lib:work" }]]);
  });

  it("the notice and the failure are one write: neither without the other", async () => {
    const s = "heard:atomic";
    const [state, notices] = await inside(s, async (i, st) => {
      await i.enqueueJob(s, { fn: "@told/lib:work", args: { s, how: "fine" }, runAt: Date.now() + 3_600_000, maxAttempts: 1 } as never);
      const x = i as unknown as { failJob(job: unknown, e: unknown): void; driver: { transaction(f: () => void): void }; insertJob(j: unknown): unknown };
      const insert = x.insertJob;
      x.insertJob = () => {
        throw new Error("the notice cannot be written");
      };
      const job = st.storage.sql.exec("SELECT * FROM _jobs").one();
      expect(() => x.driver.transaction(() => x.failJob(job, { code: "x", message: "y" }))).toThrow(/cannot be written/);
      x.insertJob = insert;
      return [st.storage.sql.exec("SELECT state FROM _jobs").one().state, st.storage.sql.exec("SELECT 1 FROM _jobs WHERE fn = '@told/lib:heard'").toArray().length];
    });
    expect([state, notices]).toEqual(["pending", 0]);
  });
});

describe.concurrent("workflows", { timeout: 60_000 }, () => {
  const start = (s: string, name: string, contexts: Array<Record<string, unknown>> = [{ label: name }]) => call<string[]>(s, "app:start", { flow: name, contexts: contexts.map((c) => ({ s, ...c })) });

  it("whose lib:drive always fails: the workflow fails and its onComplete runs", async () => {
    const s = "flow:drive";
    const x = await until(s, over, { flows: await start(s, "tooBig") });
    expect(jobsOf(x, "@workflows/lib:drive")).toMatchObject([{ state: "failed", attempts: 2 }]);
    expect(x.flows).toMatchObject([{ status: "failed", error: jobsOf(x, "@workflows/lib:drive")[0]!.last_error }]);
    expect(x.done).toMatchObject([{ label: "tooBig", result: { kind: "failed" } }]);
  });

  it("whose lib:runAction always fails: the step fails, and the workflow can handle it", async () => {
    const s = "flow:action";
    const x = await until(s, over, { flows: await start(s, "caught") });
    expect(jobsOf(x, "@workflows/lib:runAction")).toMatchObject([{ state: "failed", attempts: 2 }]);
    expect(x.flows).toMatchObject([{ status: "completed", result: expect.stringMatching(/^caught: /) }]);
    expect(x.done).toMatchObject([{ label: "caught", result: { kind: "success" } }]);
  });

  /** The object that ran action job `n` is lost after the job's last commit, before it says so: its last attempt lapsed. */
  const lapse = (s: string, n: number, fn = "runAction") =>
    inside(s, async (_i, st) => {
      const id = st.storage.sql.exec("SELECT id FROM _jobs WHERE fn = ? ORDER BY id", `@workflows/lib:${fn}`).toArray()[n]!.id as number;
      st.storage.sql.exec("UPDATE _jobs SET state = 'running', attempts = 1, run_at = 1, last_error = 'JobKilled: before' WHERE id = ?", id);
      await st.storage.setAlarm(Date.now() + 1);
    });
  const told = (x: Seen) => jobsOf(x, "@workflows/lib:jobFailed").some((j) => j.state === "success");
  const held = async (s: string) => {
    for (let n = 0; count(s, "hold") === 0; n++) {
      if (n > 200) throw new Error(`${s}: not held: ${JSON.stringify(await look(s, [], []))}`);
      await sleep(50);
    }
  };

  it("whose lib:runAction is given up after its step settled: the sibling that drives on is left alone", async () => {
    const s = "flow:sibling";
    const queue = consumer(s);
    const flows = await start(s, "fan");
    await held(s);
    await lapse(s, 0);
    expect((await until(s, told, { flows })).flows).toMatchObject([{ status: "running" }]);
    gate(s).open();
    expect((await until(s, over, { flows })).flows).toMatchObject([{ status: "completed", result: "ok" }]);
    queue.stop();
  });

  it("whose lib:drive is given up after it started a batch: the event of the batch, whenever it comes, drives on", async () => {
    const s = "flow:batch:fine";
    const flows = await start(s, "batch");
    await until(s, (y) => over(y) && jobsOf(y, "@workflows/lib:runAction").length === 1, { flows });
    await lapse(s, 0, "drive");
    const waiting = await until(s, (y) => over(y) && told(y), { flows });
    expect(jobsOf(waiting, "@workflows/lib:drive")).toMatchObject([{ state: "failed", last_error: KILLED }]);
    expect(waiting.flows).toMatchObject([{ status: "running", current: { kind: "event" } }]);
    await call(s, "app:go", { id: flows[0] });
    expect((await until(s, (y) => over(y) && y.flows[0]!.status !== "running", { flows })).flows).toMatchObject([{ status: "completed", result: "ok" }]);
  });

  for (const [what, stepCount] of [["the handler", 2], ["a step", 3]] as const) {
    it(`whose lib:drive always kills after a batch, past ${what}: the workflow fails`, async () => {
      const s = `flow:batch:${what === "a step" ? "step" : "at-once"}`;
      const flows = await start(s, "batch");
      await until(s, (y) => over(y) && jobsOf(y, "@workflows/lib:runAction").length === 1, { flows });
      await call(s, "app:go", { id: flows[0] });
      const x = await until(s, (y) => over(y) && y.done.length === 1, { flows });
      expect(jobsOf(x, "@workflows/lib:drive")).toMatchObject([{ state: "success" }, { state: "failed", attempts: 2, last_error: KILLED }]);
      expect(x.flows).toMatchObject([{ status: "failed", stepCount, error: KILLED }]);
    });
  }

  it("whose lib:runAction is given up after it scheduled its step's next attempt: that one still counts", async () => {
    const s = "flow:next";
    const flows = await start(s, "again");
    await until(s, (y) => jobsOf(y, "@workflows/lib:runAction").length === 2);
    await lapse(s, 0);
    expect((await until(s, told, { flows })).flows).toMatchObject([{ status: "running", current: { attempts: 1 } }]);
    await inside(s, async (_i, st) => {
      // The shard's own alarm is there for the retry, before the test brings both forward.
      const [retry] = st.storage.sql.exec<{ run_at: number }>("SELECT run_at FROM _jobs WHERE fn = '@workflows/lib:runAction' AND state = 'pending'").toArray();
      expect((await st.storage.getAlarm()) ?? Infinity).toBeLessThanOrEqual(retry!.run_at);
      const waits = st.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE fn = '@workflows/lib:runAction' AND state = 'pending' AND run_at > ? RETURNING id", Date.now(), Date.now() + 60_000).toArray();
      expect(waits).toHaveLength(1);
      await st.storage.setAlarm(Date.now());
    });
    expect((await until(s, over, { flows })).flows).toMatchObject([{ status: "completed", result: "ok" }]);
    expect(count(s, "second")).toBe(2);
  });

  it("whose lib:wake is given up as its event comes: the drive after the event is left alone", async () => {
    const s = "flow:event";
    const queue = consumer(s);
    const flows = await start(s, "event");
    const x = await until(s, (y) => jobsOf(y, "@workflows/lib:wake").length === 1, { flows });
    await call(s, "app:go", { id: flows[0] });
    await held(s);
    const args = { jobId: jobsOf(x, "@workflows/lib:wake")[0]!.job_id, fn: "lib:wake", args: { id: flows[0], index: 0 }, error: "JobKilled: x" };
    await inside(s, (i) => i.enqueueJob(s, { fn: "@workflows/lib:jobFailed", args, runAt: Date.now() } as never));
    expect((await until(s, told, { flows })).flows).toMatchObject([{ status: "running" }]);
    gate(s).open();
    expect((await until(s, (y) => y.flows[0]!.status !== "running", { flows })).flows).toMatchObject([{ status: "completed", result: "ok" }]);
    queue.stop();
  });

  for (const where of ["queue", "shard"]) {
    for (const then of ["mutation", "onComplete"]) {
      for (const retries of ["once", "retry"]) {
        it(`${where}, ${then}, ${retries}: an action that succeeded is never recorded as failed because what follows it kills`, async () => {
          const s = `charge:${where}:${then}:${retries}`;
          const queue = where === "queue" ? consumer(s) : null;
          const flows = await start(s, "charge", [{ label: "charge", kills: then === "onComplete" }]);
          const x = await until(s, (y) => over(y) && y.flows[0]!.status !== "running" && (then === "mutation" ? y.done.length : jobsOf(y, "@workflows/lib:onComplete").length) === 1, { flows });
          const steps = await inside(s, async (i) => ((await i.query(s, "app:steps", { id: flows[0] } as never, null, true)) as unknown as Out).value);
          expect(steps).toMatchObject([{ index: 0, status: "done", result: "paid", attempts: 1 }]);
          // The drive after the step is what fails, with its own error.
          expect(x.flows).toMatchObject([{ status: "failed", stepCount: 1, error: jobsOf(x, "@workflows/lib:drive")[1]!.last_error }]);
          expect(jobsOf(x, "@workflows/lib:drive")).toMatchObject([{ state: "success" }, { state: "failed", attempts: 2 }]);
          expect(jobsOf(x, "@workflows/lib:runAction")).toMatchObject([{ state: "success" }]);
          // In the shard, the first kill takes the only copy of the result with it.
          expect(count(s, "charge")).toBe(where === "queue" ? 1 : 2);
          if (then === "mutation") expect(x.done).toMatchObject([{ result: { kind: "failed" } }]);
          else expect(jobsOf(x, "@workflows/lib:onComplete")).toMatchObject([{ state: "failed", attempts: 2 }]);
          queue?.stop();
        });
      }
    }
  }

  it("whose lib:runAction always kills as it drives on after its step: the workflow fails", async () => {
    const s = "flow:dies";
    const x = await until(s, (y) => over(y) && y.done.length === 1, { flows: await start(s, "dies") });
    expect(jobsOf(x, "@workflows/lib:runAction")).toMatchObject([{ state: "failed", last_error: KILLED }]);
    expect(x.flows).toMatchObject([{ status: "failed", stepCount: 2, error: KILLED }]);
  });

  it("an onComplete that always kills: only its own job fails, and the shard's other workflows go on", async () => {
    const s = "flow:killer";
    const flows = await start(s, "quick", [{ label: "bad", kills: true }, { label: "good" }]);
    const x = await until(s, (y) => over(y) && jobsOf(y, "@workflows/lib:onComplete").length > 0, { flows });
    expect(x.flows).toMatchObject([{ status: "failed", error: KILLED }, { status: "completed" }]);
    expect(jobsOf(x, "@workflows/lib:onComplete")).toMatchObject([{ state: "failed", last_error: KILLED }]);
    expect(x.done.map((d) => d.label)).toEqual(["good"]);
  });
});

describe.concurrent("the workpool", { timeout: 60_000 }, () => {
  const enqueue = (s: string, items: Array<Record<string, unknown>>) => call<string[]>(s, "app:enqueue", { items: items.map((x) => ({ s, ...x })) });
  const ticks = (x: Seen) => jobsOf(x, "@workpool/lib:tick").filter((j) => j.state !== "pending");

  it("an item that always kills is settled without the tick, and the one behind it runs", async () => {
    const s = "pool:item";
    const items = await enqueue(s, [{ label: "bad", kills: true }, { label: "good" }]);
    const x = await until(s, (y) => over(y) && y.done.length === 2, { items });
    expect(x.items).toMatchObject([{ state: "finished", result: { kind: "failed", error: KILLED } }, { state: "finished", result: { kind: "success" } }]);
    expect(x.done.map((d) => [d.label, d.result.kind])).toEqual([["bad", "failed"], ["good", "success"]]);
    expect(count(s, "item:good")).toBe(1);
    expect(ticks(x)).toEqual([]);
  });

  for (const where of ["queue", "shard"]) {
    it(`${where}: an action item that succeeded is finished as such when its onComplete always kills`, async () => {
      const s = `pool:charge:${where}`;
      const queue = where === "queue" ? consumer(s) : null;
      const items = [await call<string>(s, "app:enqueueCharge", { s })];
      const x = await until(s, (y) => over(y) && jobsOf(y, "@workpool/lib:onComplete").length === 1, { items });
      expect(x.items).toMatchObject([{ state: "finished", result: { kind: "success", returnValue: "paid" } }]);
      expect(jobsOf(x, "@workpool/lib:onComplete")).toMatchObject([{ state: "failed", attempts: 2 }]);
      expect(count(s, "charge")).toBe(where === "queue" ? 1 : 2);
      queue?.stop();
    });
  }

  it("an onComplete that always kills fails alone, and the pool goes on", async () => {
    const s = "pool:callback";
    const items = await enqueue(s, [{ label: "bad", lastKills: true }, { label: "good" }]);
    const x = await until(s, (y) => over(y) && y.done.length === 1 && jobsOf(y, "@workpool/lib:onComplete").some((j) => j.state === "failed"), { items });
    expect(x.items).toMatchObject([{ state: "finished", result: { kind: "failed", error: KILLED } }, { state: "finished", result: { kind: "success" } }]);
    expect(x.done.map((d) => d.label)).toEqual(["good"]);
    expect(x.stats).toMatchObject({ running: 0, pending: 0 });
    expect(ticks(x)).toEqual([]);
  });

  for (const lastKills of [false, true]) {
    it(`with retentionMs 0, an item is there for an onComplete that ${lastKills ? "kills" : "ends well"}, and is deleted after it`, async () => {
      const s = `pool:forgotten:${lastKills}`;
      const id = await call<string>(s, "app:enqueueForgotten", { s, label: "x", lastKills });
      const x = await until(s, (y) => over(y) && jobsOf(y, "@workpool/lib:onComplete").length === 1, { items: [id] });
      expect(new Set((calls.get(s) ?? []).filter((c) => c.startsWith("itemDone:")))).toEqual(new Set(["itemDone:x:finished"]));
      expect(jobsOf(x, "@workpool/lib:onComplete")).toMatchObject([{ state: lastKills ? "failed" : "success" }]);
      expect(x.items).toEqual([null]);
    });
  }
});
