// The workflows component end to end on the real engine (node:sqlite), with a small job runner standing in for
// the runtime's scheduler: mutation jobs run in the engine, action jobs run their handler with an ActionCtx that
// resolves references like the runtime does (scope-relative, handles, child public functions).
import {
  anyComponents,
  checkAccess,
  composeApp,
  createEngine,
  defineApp,
  defineSchema,
  defineTable,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  resolveReference,
  splitFunctionName,
  v,
  type Job,
  type ScheduledFunction,
} from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { describe, expect, test } from "vitest";
import { makeFunctionReference } from "@freecorps/ember-values";
import { WorkflowManager, workflows, type WorkflowStep } from "../src/index.ts";

/** Typed references to the step functions below (what `internal.steps.*` would be in an app). */
const ref = {
  double: makeFunctionReference<"query", { n: number }, number>("steps:double"),
  remote: makeFunctionReference<"action", { v: number }, number>("steps:remote"),
};

const T0 = 1_700_000_000_000;
const appWith = (maxSteps: number) => defineApp().use(workflows, { config: { maxSteps } });
const app = appWith(20);
const workflow = new WorkflowManager(anyComponents.workflows);

const schema = defineSchema({ tables: { saved: defineTable({ v: v.number() }), finished: defineTable({ outcome: v.any(), context: v.any() }) } });

const probe = { flaky: 0, remoteCalls: 0 };

const steps = {
  double: internalQueryGeneric({ args: { n: v.number() }, handler: (_ctx: any, { n }: { n: number }) => n * 2 }),
  save: internalMutationGeneric({ args: { v: v.number() }, handler: (ctx: any, a: { v: number }) => ctx.db.insert("saved", { v: a.v }) }),
  boom: internalMutationGeneric({
    args: {},
    handler: (ctx: any) => {
      ctx.db.insert("saved", { v: -1 });
      throw new Error("boom");
    },
  }),
  remote: internalActionGeneric({
    args: { v: v.number() },
    handler: async (_ctx: any, { v: x }: { v: number }) => {
      probe.remoteCalls++;
      if (probe.flaky > 0) {
        probe.flaky--;
        throw new Error("upstream 503");
      }
      return x + 100;
    },
  }),
  finished: internalMutationGeneric({ args: { workflowId: v.string(), outcome: v.any(), context: v.any() }, handler: (ctx: any, a: any) => ctx.db.insert("finished", { outcome: a.outcome, context: a.context }) }),
};

const flows = {
  main: workflow.define({
    args: { n: v.number() },
    handler: async (step: WorkflowStep, { n }) => {
      const d = await step.runQuery(ref.double, { n });
      await step.runMutation("steps:save", { v: d });
      await step.sleep(60_000);
      const ev = await step.waitForEvent<{ add: number }>("go", { timeoutMs: 3_600_000 });
      return step.runAction(ref.remote, { v: d + ev.add }, { retry: { maxAttempts: 3, initialBackoffMs: 10 } });
    },
  }),
  catchy: workflow.define({
    handler: async (step: WorkflowStep) => {
      try {
        await step.runMutation("steps:boom");
      } catch (e) {
        return `caught: ${(e as Error).message}`;
      }
    },
  }),
  remoteOnly: workflow.define({ handler: async (step: WorkflowStep) => step.runAction("steps:remote", { v: 1 }, { retry: { maxAttempts: 2, initialBackoffMs: 10 } }) }),
  waitOnly: workflow.define({ handler: async (step: WorkflowStep) => step.waitForEvent("ping", { timeoutMs: 1000 }) }),
  twoEvents: workflow.define({
    handler: async (step: WorkflowStep) => [await step.waitForEvent<number>("a"), await step.runQuery(ref.double, { n: 1 }), await step.waitForEvent<number>("b")],
  }),
  forever: workflow.define({
    handler: async (step: WorkflowStep) => {
      for (;;) await step.runQuery("steps:double", { n: 1 });
    },
  }),
  /** `n` synchronous steps (query + mutation alternating), then the sum. */
  chain: workflow.define({
    args: { n: v.number() },
    handler: async (step: WorkflowStep, { n }) => {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        if (i % 2) await step.runMutation("steps:save", { v: i });
        else sum += await step.runQuery(ref.double, { n: i });
      }
      return sum;
    },
  }),
  /** `n` action steps, each followed by a mutation step saving the running total. */
  actions: workflow.define({
    args: { n: v.number() },
    handler: async (step: WorkflowStep, { n }) => {
      let total = 0;
      for (let i = 0; i < n; i++) {
        total += await step.runAction(ref.remote, { v: i });
        await step.runMutation("steps:save", { v: total });
      }
      return total;
    },
  }),
  /** Two action steps in parallel, then a mutation with their sum. */
  parallel: workflow.define({
    handler: async (step: WorkflowStep) => {
      const [a, b] = await Promise.all([step.runAction(ref.remote, { v: 1 }, { retry: { maxAttempts: 3, initialBackoffMs: 10 } }), step.runAction(ref.remote, { v: 2 }, { retry: { maxAttempts: 3, initialBackoffMs: 10 } })]);
      await step.runMutation("steps:save", { v: a + b });
      return a + b;
    },
  }),
  /** Parallel query + mutation (both inline), then parallel branches that each continue with their own step. */
  parallelInline: workflow.define({
    handler: async (step: WorkflowStep) => {
      const [d] = await Promise.all([step.runQuery(ref.double, { n: 3 }), step.runMutation("steps:save", { v: 7 })]);
      const branch = async (n: number) => step.runQuery(ref.double, { n: (await step.runQuery(ref.double, { n })) + 1 });
      const [x, y] = await Promise.all([branch(d), branch(10)]);
      return [d, x, y];
    },
  }),
  /** Parallel branches at different microtask depths (B awaits once more between its steps). */
  uneven: workflow.define({
    handler: async (step: WorkflowStep) =>
      Promise.all([
        (async () => {
          const a1 = await step.runAction(ref.remote, { v: 1 }, { name: "A1" });
          const a2 = await step.runAction(ref.remote, { v: a1 }, { name: "A2" });
          return step.runQuery(ref.double, { n: a2 }, { name: "A3" });
        })(),
        (async () => {
          await step.runAction(ref.remote, { v: 2 }, { name: "B1" });
          await Promise.resolve();
          return step.runAction(ref.remote, { v: 3 }, { name: "B2" });
        })(),
      ]),
  }),
  /** A sleep and an event wait in parallel. */
  parallelWait: workflow.define({
    handler: async (step: WorkflowStep) => {
      const [, ev] = await Promise.all([step.sleep(1000), step.waitForEvent<number>("go", { timeoutMs: 5000 })]);
      return ev;
    },
  }),
  /** `n` actions in parallel. */
  fanOut: workflow.define({
    args: { n: v.number() },
    handler: async (step: WorkflowStep, { n }) => (await Promise.all(Array.from({ length: n }, (_, i) => step.runAction(ref.remote, { v: i })))).reduce((a, b) => a + b, 0),
  }),
  /** Two synchronous steps, a sleep, two more. */
  mixed: workflow.define({
    handler: async (step: WorkflowStep) => {
      await step.runMutation("steps:save", { v: 1 });
      const d = await step.runQuery(ref.double, { n: 2 });
      await step.sleep(1000);
      await step.runMutation("steps:save", { v: d });
      return step.runQuery(ref.double, { n: d });
    },
  }),
};

/** Not made by workflow.define: returns whatever outcome the workflow args say (a misused driver handle). */
const rogue = internalActionGeneric({ args: { workflowId: v.string(), args: v.any(), journal: v.any() }, handler: async (_ctx: any, a: any) => a.args.outcome });

const api = {
  start: mutationGeneric({
    args: { flow: v.string(), args: v.optional(v.any()), fail: v.optional(v.boolean()) },
    handler: (ctx: any, a: { flow: string; args?: unknown; fail?: boolean }) => {
      const id = workflow.start(ctx, a.flow.includes(":") ? a.flow : `flows:${a.flow}`, a.args ?? {}, { onComplete: "steps:finished", context: { flow: a.flow } });
      if (a.fail) throw new Error("caller failed");
      return id;
    },
  }),
  event: mutationGeneric({ args: { id: v.string(), event: v.string(), payload: v.optional(v.any()) }, handler: (ctx: any, a: any) => workflow.sendEvent(ctx, a.id, a.event, a.payload) }),
  cancel: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => workflow.cancel(ctx, a.id) }),
  cleanup: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => workflow.cleanup(ctx, a.id) }),
  status: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => workflow.status(ctx, a.id) }),
  finished: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("finished").collect().map((d: any) => ({ outcome: d.outcome, context: d.context })) }),
};

type Counters = { rowsRead: number; rowsWritten: number; scheduled: Record<string, number>; calls: Record<string, number> };

/**
 * Usage measured on the node:sqlite driver (rows returned / changed), before PR 2D → after:
 * `chain` n = 2: rowsWritten 11 → 7, rowsRead 16 → 7; n = 40: rowsRead 985 → 95, rowsWritten 182 → 102, drive jobs
 * 40 → 2 after the first. Rows read are still O(n²) in steps (each drive job reloads the whole journal), but the
 * journal is reloaded once per LOCAL_STEPS steps instead of once per step. `actions` n = 10 (PR 5c, actionStep):
 * rowsRead 165 → 145, reads 21 → 11.
 */
const BUDGET = { chain2Written: 7, chain2Read: 7, chain40Read: 95, chain40Written: 102, actions10Read: 145 };

function harness(opts: { app?: ReturnType<typeof appWith>; failMutation?: (name: string, n: number) => "before" | "after" | undefined; answer?: (name: string, value: any) => unknown } = {}) {
  let now = T0;
  const composed = composeApp({ schema, functions: { steps, flows, api, rogue: { driver: rogue } }, app: opts.app ?? app });
  const driver = createNodeSqliteDriver();
  /** Every job so far, as `ctx.scheduler.get` shows it. */
  const known = new Map<string, ScheduledFunction>();
  const scheduledFunctions = { get: (id: string) => structuredClone(known.get(id) ?? null), list: () => [...known.values()] };
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => now, scheduledFunctions });
  engine.migrate();
  const fns = new Map(Object.entries(composed.functions));
  let jobs: Job[] = [];
  const counters: Counters = { rowsRead: 0, rowsWritten: 0, scheduled: {}, calls: {} };
  const bump = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
  const commit = (r: { scheduled: Job[]; cancelled: string[] }) => {
    jobs.push(...r.scheduled);
    for (const j of r.scheduled) bump(counters.scheduled, j.fn);
    for (const j of r.scheduled) known.set(j.id, { id: j.id, _creationTime: now, name: j.fn, args: j.args, scheduledTime: j.runAt, state: { kind: "pending" }, attempts: 0 });
    jobs = jobs.filter((j) => !r.cancelled.includes(j.id));
  };
  const injected = (e: unknown) => e instanceof Error && e.message.startsWith("injected failure ");
  const mutate = (name: string, args: unknown) => {
    const n = bump(counters.calls, name);
    const fail = opts.failMutation?.(name, n);
    if (fail === "before") throw new Error(`injected failure before ${name}`);
    const r = engine.runMutation(name, args);
    counters.rowsRead += r.usage?.rowsRead ?? 0;
    counters.rowsWritten += r.usage?.rowsWritten ?? 0;
    commit(r);
    if (fail === "after") throw new Error(`injected failure after ${name}`);
    return r.value;
  };
  const query = (name: string, args: unknown) => {
    bump(counters.calls, name);
    const r = engine.runQuery(name, args);
    counters.rowsRead += r.usage?.rowsRead ?? 0;
    return opts.answer ? opts.answer(name, r.value) : r.value;
  };
  const ctxFor = (name: string): any => {
    const path = splitFunctionName(name).path;
    const res = (ref: unknown) => checkAccess(fns as any, resolveReference(path, ref as any)) && resolveReference(path, ref as any).name;
    return {
      runQuery: async (ref: unknown, a?: unknown) => query(res(ref) as string, a ?? {}),
      runMutation: async (ref: unknown, a?: unknown) => mutate(res(ref) as string, a ?? {}),
      runAction: async (ref: unknown, a?: unknown) => runAction(res(ref) as string, a ?? {}),
      env: {},
      now,
    };
  };
  const runAction = async (name: string, args: unknown) => (fns.get(name) as any).handler(ctxFor(name), args);
  /**
   * Runs due jobs (in run_at order) until none is due. An action job that fails on an injected failure is retried
   * (like the queue), up to 5 times; any other error fails the test at once.
   */
  const mark = (id: string, more: Partial<ScheduledFunction>) => known.has(id) && known.set(id, { ...known.get(id)!, ...more });
  const tick = async (limit?: number) => {
    for (let i = 0; i < (limit ?? 200); i++) {
      const due = jobs.filter((j) => j.runAt <= now).sort((a, b) => a.runAt - b.runAt)[0];
      if (!due) return;
      jobs = jobs.filter((j) => j !== due);
      if (due.kind === "mutation") mutate(due.fn, due.args);
      else {
        for (let attempt = 1; ; attempt++) {
          try {
            mark(due.id, { state: { kind: "inProgress" } });
            await runAction(due.fn, due.args);
            mark(due.id, { state: { kind: "success" } });
            break;
          } catch (e) {
            mark(due.id, { attempts: attempt, lastError: String(e) });
            if (!injected(e) || attempt >= 5) throw e;
          }
        }
      }
    }
    if (limit === undefined) throw new Error("tick: too many jobs");
  };
  const sql = (s: string) => driver.exec(s).rows;
  return {
    engine,
    counters,
    resetCounters: () => Object.assign(counters, { rowsRead: 0, rowsWritten: 0, scheduled: {}, calls: {} }),
    jobs: () => jobs,
    pushJob: (j: Job) => jobs.push(j),
    /** Takes the first job of `fn` out of the queue. */
    takeJob: (fn: string): Job => {
      const job = jobs.find((j) => j.fn === fn);
      if (!job) throw new Error(`no job of ${fn}: ${jobs.map((j) => j.fn).join(", ")}`);
      jobs = jobs.filter((j) => j !== job);
      return job;
    },
    /** Runs an action job's handler now, outside `tick` (to overlap two deliveries of one job). */
    runJob: (j: Job) => runAction(j.fn, j.args),
    mutate,
    tick,
    advance: (ms: number) => (now += ms),
    status: (id: string) => mutate("api:status", { id }) as any,
    finished: () => engine.runQuery("api:finished").value as Array<{ outcome: unknown; context: unknown }>,
    sql,
  };
}

describe("workflows component", () => {
  test("runs query, mutation, sleep, event and action steps; onComplete in the finishing transaction", async () => {
    probe.flaky = 0;
    const h = harness();
    const id = h.mutate("api:start", { flow: "main", args: { n: 5 } }) as string;
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 0 });
    await h.tick();
    expect(h.sql(`SELECT v FROM saved`)).toEqual([{ v: 10 }]);
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 3, current: { kind: "sleep", runAt: T0 + 60_000 } });
    h.advance(60_000);
    await h.tick();
    expect(h.status(id).current).toMatchObject({ kind: "event", name: "event:go" });
    expect(h.mutate("api:event", { id, event: "go", payload: { add: 1 } })).toBe(true);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 111, stepCount: 5 });
    expect(h.finished()).toEqual([{ outcome: { kind: "success", result: 111 }, context: { flow: "main" } }]);
    expect(h.jobs()).toEqual([]);
  });

  test("starting is atomic with the caller: a failing caller leaves no workflow and no job", () => {
    const h = harness();
    expect(() => h.mutate("api:start", { flow: "main", args: { n: 1 }, fail: true })).toThrow("caller failed");
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$workflows"`)[0]!.n).toBe(0);
    expect(h.jobs()).toEqual([]);
  });

  test("a mutation step commits exactly once even when drive jobs are duplicated", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "main", args: { n: 2 } }) as string;
    // Duplicate every drive job (the queue delivers actions at least once).
    for (let i = 0; i < 4; i++) {
      for (const j of h.jobs().filter((j) => j.fn.endsWith("lib:drive"))) h.pushJob({ ...j, id: `${j.id}-dup${i}` });
      await h.tick(1);
    }
    await h.tick();
    expect(h.sql(`SELECT v FROM saved`)).toEqual([{ v: 4 }]);
    expect(h.status(id)).toMatchObject({ stepCount: 3, current: { kind: "sleep" } });
  });

  test("a failing mutation step is undone and rejects in the handler", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "catchy" }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: "caught: boom" });
    expect(h.sql(`SELECT COUNT(*) AS n FROM saved`)[0]!.n).toBe(0);
  });

  test("action steps retry with backoff; exhausted retries fail the workflow", async () => {
    const h = harness();
    probe.flaky = 1;
    const ok = h.mutate("api:start", { flow: "remoteOnly" }) as string;
    await h.tick();
    expect(h.status(ok).current).toMatchObject({ kind: "action", attempts: 1 });
    h.advance(10);
    await h.tick();
    expect(h.status(ok)).toMatchObject({ status: "completed", result: 101 });

    probe.flaky = 5;
    const bad = h.mutate("api:start", { flow: "remoteOnly" }) as string;
    await h.tick();
    h.advance(10);
    await h.tick();
    expect(h.status(bad)).toMatchObject({ status: "failed", error: "upstream 503" });
    expect(h.finished().at(-1)!.outcome).toEqual({ kind: "failed", error: "upstream 503" });
    probe.flaky = 0;
  });

  test("events sent before the wait are buffered; a wait times out", async () => {
    const h = harness();
    const early = h.mutate("api:start", { flow: "waitOnly" }) as string;
    expect(h.mutate("api:event", { id: early, event: "ping", payload: 42 })).toBe(true);
    await h.tick();
    expect(h.status(early)).toMatchObject({ status: "completed", result: 42 });

    const late = h.mutate("api:start", { flow: "waitOnly" }) as string;
    await h.tick();
    h.advance(1000);
    await h.tick();
    expect(h.status(late)).toMatchObject({ status: "failed", error: "timed out waiting for event ping" });
    expect(h.mutate("api:event", { id: late, event: "ping" })).toBe(false);
  });

  test("cancel stops a sleeping workflow, removes its pending job and calls onComplete", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "main", args: { n: 1 } }) as string;
    await h.tick();
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:wake"]);
    expect(h.mutate("api:cancel", { id })).toBe(true);
    expect(h.jobs()).toEqual([]);
    expect(h.status(id)).toMatchObject({ status: "canceled" });
    expect(h.mutate("api:cancel", { id })).toBe(false);
    expect(h.finished()[0]!.outcome).toEqual({ kind: "canceled" });
    expect(h.mutate("api:cleanup", { id })).toBe(true);
    expect(h.status(id)).toBeNull();
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(0);
  });

  test("maxSteps (install config) stops runaway loops", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "forever" }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "failed", error: "workflow exceeded 20 steps", stepCount: 20 });
  });

  test("a driver outcome that is not a step for the current index fails the workflow instead of stalling it", async () => {
    const step = { kind: "query", name: "q", fn: "&steps:double", args: { n: 1 } };
    for (const [outcome, why] of [
      [{ type: "step", index: 5, step }, /InvalidOutcome: .*"index":5.*step 0/],
      [{ type: "bogus" }, /InvalidOutcome: .*bogus/],
      [{ type: "step", index: 0, step: { kind: "teleport", name: "t" } }, /InvalidOutcome: .*teleport/],
      [null, /invalid outcome: null/],
      [{ type: "waiting" }, /InvalidOutcome: .*"waiting" for step 0 but no step is pending/],
    ] as const) {
      const h = harness();
      const id = h.mutate("api:start", { flow: "rogue:driver", args: { outcome } }) as string;
      await h.tick();
      const st = h.status(id);
      expect(st.status).toBe("failed");
      expect(st.error).toMatch(why);
      expect(st.stepCount).toBe(0);
      expect(h.finished()).toEqual([{ outcome: { kind: "failed", error: st.error }, context: { flow: "rogue:driver" } }]);
      expect(h.jobs()).toEqual([]);
    }
  });

  test("synchronous steps run inline in one drive job (LOCAL_STEPS per job), one journal read per job", async () => {
    const h = harness({ app: appWith(100) });
    const id = h.mutate("api:start", { flow: "chain", args: { n: 40 } }) as string;
    h.resetCounters();
    await h.tick();
    expect(h.counters.rowsRead).toBeLessThanOrEqual(BUDGET.chain40Read);
    expect(h.counters.rowsWritten).toBeLessThanOrEqual(BUDGET.chain40Written);
    // sum of double(i) for even i < 40
    expect(h.status(id)).toMatchObject({ status: "completed", result: 760, stepCount: 40 });
    expect(h.sql(`SELECT COUNT(*) AS n FROM saved`)[0]!.n).toBe(20);
    // 40 steps + done = 41 advances: 16 + 16 + 9 → 3 drive runs (the start's job + 2; was 1 + 40) and 3 journal loads (was 41)
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(2);
    expect(h.counters.calls["@workflows/lib:load"]).toBe(3);
    expect(h.counters.calls["@workflows/lib:advance"]).toBe(41);
    expect(h.jobs()).toEqual([]);
  });

  test("one insert per synchronous step and one patch of the workflow (no write-then-patch)", async () => {
    const h = harness({ app: appWith(100) });
    h.mutate("api:start", { flow: "chain", args: { n: 2 } });
    h.resetCounters();
    await h.tick();
    // advance ×3 (query step, mutation step, done) + the app's own insert in steps:save
    const rows = h.sql(`SELECT kind, status, attempts FROM "workflows$steps" ORDER BY "index"`);
    expect(rows).toEqual([
      { kind: "query", status: "done", attempts: 1 },
      { kind: "mutation", status: "done", attempts: 1 },
    ]);
    expect(h.counters.rowsWritten).toBeLessThanOrEqual(BUDGET.chain2Written);
    expect(h.counters.rowsRead).toBeLessThanOrEqual(BUDGET.chain2Read);
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBeUndefined();
  });

  test("a sleep in the middle hands over to a job; the steps after it run inline again", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "mixed" }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 3, current: { kind: "sleep" } });
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);
    h.advance(1000);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 8, stepCount: 5 });
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(2);
    expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([{ v: 1 }, { v: 4 }]);
  });

  test("a drive run that dies after an inline advance committed is resumed by the job's retry (exactly once)", async () => {
    for (const when of ["after", "before"] as const) {
      // The 3rd advance (step 2 of the inline run) fails once, after or before its commit.
      const h = harness({ app: appWith(100), failMutation: (name, n) => (name === "@workflows/lib:advance" && n === 3 ? when : undefined) });
      const id = h.mutate("api:start", { flow: "chain", args: { n: 6 } }) as string;
      await h.tick();
      expect(h.status(id)).toMatchObject({ status: "completed", result: 12, stepCount: 6 });
      // steps:save ran for i = 1, 3, 5: once each
      expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([{ v: 1 }, { v: 3 }, { v: 5 }]);
      expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);
      expect(h.jobs()).toEqual([]);
    }
  });

  test("duplicate and stale drive jobs stay no-ops around inline runs", async () => {
    const h = harness({ app: appWith(100) });
    const id = h.mutate("api:start", { flow: "chain", args: { n: 20 } }) as string;
    const first = h.jobs()[0]!;
    // Two deliveries of the first drive job: both replay, the fence on the step index lets one advance each step.
    h.pushJob({ ...first, id: `${first.id}-dup` });
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", stepCount: 20 });
    expect(h.sql(`SELECT COUNT(*) AS n FROM saved`)[0]!.n).toBe(10);
    // A late duplicate of a drive job of a finished run does nothing.
    const before = { ...h.counters.calls };
    h.pushJob({ ...first, id: `${first.id}-late` });
    h.pushJob({ ...first, id: `${first.id}-late16`, args: { id, index: 16 } });
    await h.tick();
    expect(h.counters.calls["@workflows/lib:advance"]).toBe(before["@workflows/lib:advance"]);
    expect(h.sql(`SELECT COUNT(*) AS n FROM saved`)[0]!.n).toBe(10);
  });

  test("a duplicate delivery that arrives while the first run is still inline races on the fence: each step once", async () => {
    for (const at of [2, 5, 15]) {
      let dup: Promise<unknown> | undefined;
      let first: Job | undefined;
      // Right before the first run's advance number `at` + 1, a second delivery of the same drive job starts: it
      // sees `driving` = its index and resumes from the step count, overlapping the first run.
      const h = harness({
        app: appWith(100),
        failMutation: (name, n) => {
          if (name === "@workflows/lib:advance" && n === at + 1 && first) dup = h.runJob({ ...first, id: `${first.id}-dup` });
          return undefined;
        },
      });
      const id = h.mutate("api:start", { flow: "chain", args: { n: 20 } }) as string;
      first = h.jobs()[0]!;
      await h.tick();
      await dup;
      await h.tick();
      expect(dup).toBeDefined();
      expect(h.status(id)).toMatchObject({ status: "completed", result: 180, stepCount: 20 });
      // steps:save ran for each odd i < 20 exactly once; one journal row per step
      expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19].map((v) => ({ v })));
      expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(20);
      // the duplicate did resume (it loaded the journal and reached the fence) and lost at least one advance
      expect(h.counters.calls["@workflows/lib:load"]).toBe(3); // 16 + 5 advances: 2 runs, + the duplicate
      expect(h.counters.calls["@workflows/lib:advance"]).toBeGreaterThan(21);
      expect(h.jobs()).toEqual([]);
    }
  });

  test("a stale drive job of a run that handed over to a job (driving cleared) does not run the driver", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "mixed" }) as string;
    const first = h.jobs()[0]!;
    await h.tick();
    expect(h.status(id).current).toMatchObject({ kind: "sleep" });
    const advances = h.counters.calls["@workflows/lib:advance"];
    h.pushJob({ ...first, id: `${first.id}-retry` }); // e.g. a retry of the first run after it had finished
    await h.tick();
    expect(h.counters.calls["@workflows/lib:advance"]).toBe(advances);
    h.advance(1000);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 8 });
  });

  test("events: a buffered event settles inline; a waiting one settles in one write and drives on", async () => {
    const h = harness();
    const early = h.mutate("api:start", { flow: "waitOnly" }) as string;
    h.mutate("api:event", { id: early, event: "ping", payload: 1 });
    await h.tick();
    expect(h.status(early)).toMatchObject({ status: "completed", result: 1 });
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);

    const late = h.mutate("api:start", { flow: "waitOnly" }) as string;
    await h.tick();
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:wake"]);
    expect(h.mutate("api:event", { id: late, event: "ping", payload: 2 })).toBe(true);
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:drive"]); // the timeout is cancelled
    await h.tick();
    expect(h.status(late)).toMatchObject({ status: "completed", result: 2 });
    // cancel after the end, with the stale job id left on the row: false, no throw
    expect(h.mutate("api:cancel", { id: late })).toBe(false);
  });

  test("sendEvent finds the waiting step as the last one: another event is buffered, a settled wait is not matched", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "twoEvents" }) as string;
    await h.tick(); // waiting on "a"
    // The wait's row and `stepCount` are written by the same mutation (execute): the pending wait is `stepCount - 1`,
    // and no later step starts before it settles.
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 1, current: { kind: "event", name: "event:a" } });
    expect(h.mutate("api:event", { id, event: "b", payload: 2 })).toBe(true); // not the one waited on: buffered
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$events"`)[0]!.n).toBe(1);
    expect(h.jobs()).toEqual([]);
    expect(h.mutate("api:event", { id, event: "a", payload: 1 })).toBe(true); // settles "a"
    // The settled "a" (no longer pending) is not matched by a second "a": it is buffered.
    expect(h.mutate("api:event", { id, event: "a", payload: 9 })).toBe(true);
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$events"`)[0]!.n).toBe(2);
    await h.tick(); // "a" → the query → "b" from the buffer
    expect(h.status(id)).toMatchObject({ status: "completed", result: [1, 2, 2] });
  });

  test("no index without a reader: steps.by_event is gone; workflows.by_status serves list", () => {
    const h = harness();
    const names = h.sql(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'workflows$%'`).map((r: any) => String(r.name));
    expect(names.some((n) => n.includes("by_workflow"))).toBe(true);
    expect(names.filter((n) => n.includes("by_event"))).toEqual([]);
    expect(names.filter((n) => n.includes("by_status"))).toEqual(["workflows$workflows__by_status"]);
  });

  test("cancel with a stale pendingJob (the action that already ran) cancels the next job only", async () => {
    probe.flaky = 0;
    const h = harness();
    const id = h.mutate("api:start", { flow: "main", args: { n: 1 } }) as string;
    await h.tick();
    h.advance(60_000);
    await h.tick(); // wake → drive → waiting on the event (timeout job)
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:wake"]);
    expect(h.mutate("api:cancel", { id })).toBe(true);
    expect(h.jobs()).toEqual([]);
    expect(h.status(id)).toMatchObject({ status: "canceled" });
  });

  test("cleanup deletes the workflow at once and a long journal in batches of CLEANUP_BATCH", async () => {
    const h = harness({ app: appWith(1000) });
    const id = h.mutate("api:start", { flow: "chain", args: { n: 450 } }) as string;
    await h.tick(400);
    expect(h.status(id)).toMatchObject({ status: "completed", stepCount: 450 });
    h.resetCounters();
    expect(h.mutate("api:cleanup", { id })).toBe(true);
    expect(h.status(id)).toBeNull();
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(250);
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:cleanupRest"]);
    await h.tick();
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(0);
    expect(h.counters.scheduled["@workflows/lib:cleanupRest"]).toBe(2); // 200 + 200 + 50
    expect(h.counters.calls["@workflows/lib:cleanupRest"]).toBe(2);
    expect(h.jobs()).toEqual([]);
    expect(h.mutate("api:cleanup", { id })).toBe(false);
  });

  test("cleanup of a journal of exactly CLEANUP_BATCH rows schedules no follow-up job", async () => {
    const h = harness({ app: appWith(1000) });
    const id = h.mutate("api:start", { flow: "chain", args: { n: 200 } }) as string;
    await h.tick(400);
    expect(h.status(id)).toMatchObject({ status: "completed", stepCount: 200 });
    expect(h.mutate("api:cleanup", { id })).toBe(true);
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(0);
    expect(h.jobs()).toEqual([]);
  });

  test("cleanup with a short journal deletes everything in one transaction, events included", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "main", args: { n: 1 } }) as string;
    await h.tick();
    h.mutate("api:event", { id, event: "other", payload: 1 }); // buffered, never consumed
    h.mutate("api:cancel", { id });
    expect(h.mutate("api:cleanup", { id })).toBe(true);
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$events"`)[0]!.n).toBe(0);
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(0);
    expect(h.jobs()).toEqual([]);
  });

  test("an action step costs one job: the runAction job replays the driver and advances (no lib:drive job)", async () => {
    probe.flaky = 0;
    probe.remoteCalls = 0;
    const h = harness({ app: appWith(100) });
    const id = h.mutate("api:start", { flow: "actions", args: { n: 4 } }) as string;
    await h.tick();
    // sum of (i + 100) for i < 4
    expect(h.status(id)).toMatchObject({ status: "completed", result: 406, stepCount: 8 });
    expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([100, 201, 303, 406].map((v) => ({ v })));
    // 4 action steps: 4 runAction jobs and only the start's drive job (was 1 + 4: one more drive job per action step)
    expect(h.counters.scheduled["@workflows/lib:runAction"]).toBe(4);
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);
    // each actionDone settles the action and records + runs the next step (the mutation) in one transaction
    expect(h.counters.calls["@workflows/lib:actionDone"]).toBe(4);
    expect(h.counters.calls["@workflows/lib:advance"]).toBe(5); // step 0 (from the drive job) + the 4 after each mutation step
    expect(probe.remoteCalls).toBe(4);
    expect(h.finished()).toEqual([{ outcome: { kind: "success", result: 406 }, context: { flow: "actions" } }]);
    expect(h.jobs()).toEqual([]);
  });

  test("a runAction job that dies around actionDone: retried, the steps after it run exactly once", async () => {
    for (const when of ["after", "before"] as const) {
      probe.flaky = 0;
      probe.remoteCalls = 0;
      // The first actionDone fails once, after (it committed: settled step 0 and ran step 1 inline) or before its commit.
      const h = harness({ app: appWith(100), failMutation: (name, n) => (name === "@workflows/lib:actionDone" && n === 1 ? when : undefined) });
      const id = h.mutate("api:start", { flow: "actions", args: { n: 2 } }) as string;
      await h.tick();
      expect(h.status(id)).toMatchObject({ status: "completed", result: 201, stepCount: 4 });
      expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([{ v: 100 }, { v: 201 }]);
      // after: the run resumes from the step count (`driving`); before: the result is recorded alone. No second call.
      expect(probe.remoteCalls).toBe(2);
      expect(h.sql(`SELECT "index", attempts FROM "workflows$steps" WHERE kind = 'action' ORDER BY "index"`)).toEqual([
        { index: 0, attempts: 1 },
        { index: 2, attempts: 1 },
      ]);
      expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(when === "after" ? 1 : 2);
      expect(h.jobs()).toEqual([]);
    }
  });

  test("a runAction job whose result cannot be recorded at all runs again, and then records it alone", async () => {
    probe.flaky = 0;
    probe.remoteCalls = 0;
    const h = harness({ failMutation: (name, n) => (name === "@workflows/lib:actionDone" && n <= 2 ? "before" : undefined) });
    const id = h.mutate("api:start", { flow: "actions", args: { n: 1 } }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 100 });
    expect(probe.remoteCalls).toBe(2);
    expect(h.counters.calls["@workflows/lib:actionDone"]).toBe(3);
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(2);
  });

  // `lib:actionStep` of the version before `attempts`: a Worker of a new deploy may still read a shard of the old one.
  for (const old of ["at first", "always", "only after the action"]) {
    test(`a result that failed to commit is recorded alone when the shard does not say its attempts, ${old}`, async () => {
      probe.flaky = 0;
      probe.remoteCalls = 0;
      let n = 0;
      const h = harness({
        failMutation: (name, k) => (name === "@workflows/lib:actionDone" && k === 1 ? "before" : undefined),
        answer: (name, value) => {
          if (name !== "@workflows/lib:actionStep" || !value?.step) return value;
          n++;
          if (old === "at first" ? n > 1 : old === "only after the action" ? n === 1 : false) return value;
          const { attempts: _attempts, ...step } = value.step;
          return { ...value, step };
        },
      });
      const id = h.mutate("api:start", { flow: "remoteOnly" }) as string;
      await h.tick();
      expect(h.status(id)).toMatchObject({ status: "completed", result: 101 });
      expect(probe.remoteCalls).toBe(1);
      expect(n).toBe(2);
    });
  }

  test("a failed attempt whose answer is lost counts once, also when its job runs again before the next attempt", async () => {
    probe.flaky = 1;
    probe.remoteCalls = 0;
    const h = harness({ failMutation: (name, n) => (name === "@workflows/lib:actionDone" && n === 1 ? "after" : undefined) });
    const id = h.mutate("api:start", { flow: "remoteOnly" }) as string;
    await h.tick(1);
    const job = h.jobs()[0]!;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "running", current: { attempts: 1 } });
    await h.runJob(job);
    expect(probe.remoteCalls).toBe(1);
    h.advance(10);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 101 });
    expect(probe.remoteCalls).toBe(2);
    expect(h.counters.scheduled["@workflows/lib:runAction"]).toBe(2);
  });

  test("a runAction job that dies in its inline run after actionDone is resumed by its retry", async () => {
    probe.flaky = 0;
    // `chain`-like tail after the action: action, mutation, action, mutation. The advance that records step 2 (from
    // the runAction job of step 0, continuing inline after the mutation step 1) fails once after its commit.
    const h = harness({ app: appWith(100), failMutation: (name, n) => (name === "@workflows/lib:advance" && n === 2 ? "after" : undefined) });
    const id = h.mutate("api:start", { flow: "actions", args: { n: 2 } }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 201, stepCount: 4 });
    expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([{ v: 100 }, { v: 201 }]);
    expect(h.counters.scheduled["@workflows/lib:runAction"]).toBe(2);
    expect(h.jobs()).toEqual([]);
  });

  test("duplicate runAction deliveries: each step once, the duplicate is fenced out", async () => {
    probe.flaky = 0;
    probe.remoteCalls = 0;
    const h = harness({ app: appWith(100) });
    const id = h.mutate("api:start", { flow: "actions", args: { n: 3 } }) as string;
    // Every runAction job is delivered twice (the queue is at least once).
    const seen = new Set<string>();
    for (let i = 0; i < 30 && h.jobs().length; i++) {
      for (const j of h.jobs().filter((j) => j.fn.endsWith("lib:runAction") && !seen.has(j.id))) {
        seen.add(j.id);
        h.pushJob({ ...j, id: `${j.id}-dup` });
        seen.add(`${j.id}-dup`);
      }
      await h.tick(1);
    }
    expect(seen.size).toBe(6);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 303, stepCount: 6 });
    expect(h.sql(`SELECT v FROM saved ORDER BY v`)).toEqual([100, 201, 303].map((v) => ({ v })));
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps"`)[0]!.n).toBe(6);
    expect(h.jobs()).toEqual([]);
  });

  test("a workflow canceled while its action runs: actionDone is fenced out, nothing after it runs", async () => {
    probe.flaky = 0;
    let id = "";
    const h = harness({
      app: appWith(100),
      failMutation: (name, n) => {
        if (name === "@workflows/lib:actionDone" && n === 1) expect(h.mutate("api:cancel", { id })).toBe(true);
        return undefined;
      },
    });
    id = h.mutate("api:start", { flow: "actions", args: { n: 2 } }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "canceled", stepCount: 1 });
    expect(h.sql(`SELECT COUNT(*) AS n FROM saved`)[0]!.n).toBe(0);
    expect(h.finished()).toEqual([{ outcome: { kind: "canceled" }, context: { flow: "actions" } }]);
    expect(h.jobs()).toEqual([]);
  });

  test("an action whose last retry fails settles failed and the driver sees the rejection in the same job", async () => {
    probe.flaky = 2;
    const h = harness();
    const id = h.mutate("api:start", { flow: "remoteOnly" }) as string;
    await h.tick();
    h.advance(10);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "failed", error: "upstream 503" });
    expect(h.counters.scheduled["@workflows/lib:runAction"]).toBe(2); // the first attempt + its retry
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);
    expect(h.jobs()).toEqual([]);
    probe.flaky = 0;
  });

  test("parallel action steps: one batch, each step once, the last one to settle drives on", async () => {
    probe.flaky = 0;
    probe.remoteCalls = 0;
    const h = harness();
    const id = h.mutate("api:start", { flow: "parallel" }) as string;
    await h.tick(1); // the drive job records the batch: two runAction jobs
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:runAction", "@workflows/lib:runAction"]);
    const st = h.status(id);
    expect(st).toMatchObject({ status: "running", stepCount: 2, current: { index: 0, kind: "action" } });
    expect(st.parallel.map((s: any) => s.index)).toEqual([0, 1]);
    await h.tick(1); // the first action settles: the other one is still running, so nothing replays further
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 2, parallel: [{ index: 1 }] });
    expect(h.counters.calls["@workflows/lib:actionDone"]).toBe(1);
    await h.tick(); // the second one settles last: it replays and advances (the mutation), no lib:drive job
    expect(h.status(id)).toMatchObject({ status: "completed", result: 203, stepCount: 3 });
    expect(h.sql(`SELECT v FROM saved`)).toEqual([{ v: 203 }]);
    expect(probe.remoteCalls).toBe(2);
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);
    expect(h.sql(`SELECT "index", status, batchEnd, job IS NOT NULL AS hasJob FROM "workflows$steps" ORDER BY "index"`)).toEqual([
      { index: 0, status: "done", batchEnd: 2, hasJob: 1 },
      { index: 1, status: "done", batchEnd: 2, hasJob: 1 },
      { index: 2, status: "done", batchEnd: null, hasJob: 0 },
    ]);
    expect(h.jobs()).toEqual([]);
  });

  test("parallel actions finishing at the same time (overlapping jobs): exactly one drives on", async () => {
    probe.flaky = 0;
    probe.remoteCalls = 0;
    const h = harness();
    const id = h.mutate("api:start", { flow: "parallel" }) as string;
    await h.tick(1);
    const [a, b] = h.jobs();
    h.jobs().splice(0);
    // Both runAction jobs read the run before either settles: each replay sees the other still running.
    await Promise.all([h.runJob(a!), h.runJob(b!)]);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 203, stepCount: 3 });
    expect(h.sql(`SELECT v FROM saved`)).toEqual([{ v: 203 }]);
    expect(probe.remoteCalls).toBe(2);
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(2); // the start's, and the one the last settle schedules
    expect(h.jobs()).toEqual([]);
  });

  test("a parallel action that fails retries on its own; duplicates of batch jobs are fenced out", async () => {
    probe.flaky = 1;
    probe.remoteCalls = 0;
    const h = harness();
    const id = h.mutate("api:start", { flow: "parallel" }) as string;
    const seen = new Set<string>();
    for (let i = 0; i < 30 && h.jobs().length; i++) {
      for (const j of h.jobs().filter((j) => j.fn.endsWith("lib:runAction") && !seen.has(j.id))) {
        seen.add(j.id);
        h.pushJob({ ...j, id: `${j.id}-dup` });
        seen.add(`${j.id}-dup`);
      }
      h.advance(10);
      await h.tick(1);
    }
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 203, stepCount: 3 });
    expect(h.sql(`SELECT v FROM saved`)).toEqual([{ v: 203 }]);
    expect(h.sql(`SELECT "index", attempts FROM "workflows$steps" WHERE kind = 'action' ORDER BY "index"`)).toEqual([
      { index: 0, attempts: 2 },
      { index: 1, attempts: 1 },
    ]);
    expect(h.jobs()).toEqual([]);
  });

  test("parallel synchronous steps run inline in one transaction; branches continue as new batches", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "parallelInline" }) as string;
    await h.tick();
    // d = 6; branch(6) = double(double(6) + 1) = 26; branch(10) = double(21) = 42
    expect(h.status(id)).toMatchObject({ status: "completed", result: [6, 26, 42], stepCount: 6 });
    expect(h.sql(`SELECT v FROM saved`)).toEqual([{ v: 7 }]);
    expect(h.sql(`SELECT "index", name, batchEnd FROM "workflows$steps" ORDER BY "index"`)).toEqual([
      { index: 0, name: "steps:double", batchEnd: 2 },
      { index: 1, name: "steps:save", batchEnd: 2 },
      { index: 2, name: "steps:double", batchEnd: 4 },
      { index: 3, name: "steps:double", batchEnd: 4 },
      { index: 4, name: "steps:double", batchEnd: 6 },
      { index: 5, name: "steps:double", batchEnd: 6 },
    ]);
    expect(h.counters.calls["@workflows/lib:advance"]).toBe(4); // 3 batches + done, in the start's drive job
    expect(h.counters.scheduled["@workflows/lib:drive"]).toBe(1);
  });

  test("parallel branches at different microtask depths replay batch by batch (no NonDeterminism)", async () => {
    probe.flaky = 0;
    const h = harness();
    const id = h.mutate("api:start", { flow: "uneven" }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: [402, 103], stepCount: 5 });
    expect(h.sql(`SELECT "index", name, batchEnd FROM "workflows$steps" ORDER BY "index"`)).toEqual([
      { index: 0, name: "A1", batchEnd: 2 },
      { index: 1, name: "B1", batchEnd: 2 },
      { index: 2, name: "A2", batchEnd: 4 },
      { index: 3, name: "B2", batchEnd: 4 },
      { index: 4, name: "A3", batchEnd: null },
    ]);
  });

  test("parallel sleep + event: sendEvent finds the waiting step in the batch; cancel cancels every pending job", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "parallelWait" }) as string;
    await h.tick();
    expect(h.jobs().map((j) => j.fn).sort()).toEqual(["@workflows/lib:wake", "@workflows/lib:wake"]);
    expect(h.mutate("api:event", { id, event: "go", payload: 5 })).toBe(true);
    expect(h.jobs().map((j) => j.fn)).toEqual(["@workflows/lib:wake"]); // the event's timeout is gone; the sleep stays
    expect(h.status(id)).toMatchObject({ status: "running", parallel: [{ index: 0, kind: "sleep" }] });
    h.advance(1000);
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "completed", result: 5 });

    const h2 = harness();
    const id2 = h2.mutate("api:start", { flow: "parallelWait" }) as string;
    await h2.tick();
    expect(h2.mutate("api:cancel", { id: id2 })).toBe(true);
    expect(h2.jobs()).toEqual([]);
    expect(h2.status(id2)).toMatchObject({ status: "canceled" });
  });

  test("a parallel batch counts every step against maxSteps", async () => {
    const h = harness({ app: appWith(3) });
    const id = h.mutate("api:start", { flow: "fanOut", args: { n: 4 } }) as string;
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "failed", error: "workflow exceeded 3 steps" });
    const ok = harness({ app: appWith(4) });
    const id2 = ok.mutate("api:start", { flow: "fanOut", args: { n: 4 } }) as string;
    await ok.tick();
    expect(ok.status(id2)).toMatchObject({ status: "completed", result: 406 });
    expect(ok.counters.scheduled["@workflows/lib:runAction"]).toBe(4);
  });

  test("an action step reads the step and the journal once (actionStep): rows read per action step", async () => {
    probe.flaky = 0;
    const h = harness({ app: appWith(100) });
    h.mutate("api:start", { flow: "actions", args: { n: 10 } });
    h.resetCounters();
    await h.tick();
    // 10 actions + 10 mutations. Before (pendingStep, then load after the action): 165 rows read in 21 reads; now
    // (actionStep, one read before the action): 145 rows in 11 reads, 2 rows and 1 read fewer per action step.
    expect(h.counters.calls["@workflows/lib:actionStep"]).toBe(10);
    expect(h.counters.calls["@workflows/lib:load"]).toBe(1); // the start's drive job only
    expect(h.counters.rowsRead).toBeLessThanOrEqual(BUDGET.actions10Read);
  });

  test("list: workflows by status, newest first, paginated", async () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(h.mutate("api:start", { flow: i % 2 ? "waitOnly" : "chain", args: { n: 1 } }) as string);
      h.advance(1);
    }
    await h.tick();
    const page = (status?: string, cursor: string | null = null) => h.engine.runQuery("@workflows/lib:list", { ...(status ? { status } : {}), paginationOpts: { numItems: 2, cursor } }).value as any;
    const done = page("completed");
    expect(done.page.map((w: any) => w.id)).toEqual([ids[4], ids[2]]);
    expect(done.page[0]).toMatchObject({ status: "completed", stepCount: 1, result: 0 });
    const rest = page("completed", done.continueCursor);
    expect(rest.page.map((w: any) => w.id)).toEqual([ids[0]]);
    expect(rest.isDone).toBe(true);
    expect(page("running").page.map((w: any) => w.id)).toEqual([ids[3], ids[1]]);
    expect(page().page.map((w: any) => w.id)).toEqual([ids[4], ids[3]]);
  });

  test("retentionMs deletes completed workflows (and their journal) after the retention; failed ones per failedRetentionMs", async () => {
    const h = harness({ app: defineApp().use(workflows, { config: { maxSteps: 20, retentionMs: 60_000 } }) });
    const ok = h.mutate("api:start", { flow: "chain", args: { n: 3 } }) as string;
    const bad = h.mutate("api:start", { flow: "catchy" }) as string;
    const failing = h.mutate("api:start", { flow: "forever" }) as string; // fails at maxSteps
    await h.tick();
    expect(h.status(ok)).toMatchObject({ status: "completed" });
    h.advance(59_999);
    await h.tick();
    expect(h.status(ok)).toMatchObject({ status: "completed" });
    h.advance(1);
    await h.tick();
    expect(h.status(ok)).toBeNull();
    expect(h.status(bad)).toBeNull(); // catchy completes (it catches the failed step)
    expect(h.status(failing)).toMatchObject({ status: "failed" }); // no failedRetentionMs: kept
    expect(h.sql(`SELECT COUNT(*) AS n FROM "workflows$steps" WHERE workflow IN ('${ok}', '${bad}')`)[0]!.n).toBe(0);

    const h2 = harness({ app: defineApp().use(workflows, { config: { failedRetentionMs: 1000 } }) });
    probe.flaky = 5;
    let f: string;
    try {
      f = h2.mutate("api:start", { flow: "remoteOnly" }) as string;
      await h2.tick();
      h2.advance(10);
      await h2.tick();
    } finally {
      probe.flaky = 0;
    }
    expect(h2.status(f)).toMatchObject({ status: "failed" });
    h2.advance(1000);
    await h2.tick();
    expect(h2.status(f)).toBeNull();
  });

  /** Runs what is due but `fn`'s job, which fails for good: the component is told as the runtime tells it (`jobFailed`). */
  const giveUp = (h: ReturnType<typeof harness>, fn: string, error = "JobKilled: x") => {
    const job = h.takeJob(`@workflows/${fn}`);
    h.mutate("@workflows/lib:jobFailed", { jobId: job.id, fn, args: job.args, error });
  };

  test("jobFailed: lib:runAction was one attempt of its step; the last one fails the step", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "remoteOnly" }) as string;
    await h.tick(1);
    giveUp(h, "lib:runAction");
    expect(h.status(id)).toMatchObject({ status: "running", current: { attempts: 1 } });
    h.advance(10);
    giveUp(h, "lib:runAction");
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "failed", error: expect.stringContaining("JobKilled: x") });
    expect(h.finished()).toHaveLength(1);
    expect(h.jobs()).toEqual([]);
  });

  test("jobFailed: one step of a parallel batch: its siblings settle, and the last one drives on", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "fanOut", args: { n: 2 } }) as string;
    await h.tick(1);
    giveUp(h, "lib:runAction");
    expect(h.status(id)).toMatchObject({ status: "running" });
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "failed", error: expect.stringContaining("JobKilled: x") });
    expect(h.jobs()).toEqual([]);
  });

  test("jobFailed: lib:wake fails its step", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "waitOnly" }) as string;
    await h.tick(1);
    giveUp(h, "lib:wake");
    await h.tick();
    expect(h.status(id)).toMatchObject({ status: "failed", error: expect.stringContaining("JobKilled: x") });
  });

  test("jobFailed: lib:drive ends the workflow, with onComplete in a job of its own; a stale notice does nothing", async () => {
    const h = harness();
    const id = h.mutate("api:start", { flow: "mixed" }) as string;
    const first = h.jobs()[0]!;
    await h.tick(1); // up to the sleep
    h.mutate("@workflows/lib:jobFailed", { jobId: first.id, fn: "lib:drive", args: first.args, error: "late" });
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 3 });
    h.advance(1000);
    await h.tick(1); // the wake
    giveUp(h, "lib:drive");
    expect(h.status(id)).toMatchObject({ status: "failed", error: "JobKilled: x" });
    expect(h.finished()).toEqual([]);
    await h.tick();
    expect(h.finished()).toEqual([{ outcome: { kind: "failed", error: "JobKilled: x" }, context: { flow: "mixed" } }]);
  });

  for (const [when, status] of [["before", { status: "failed", error: "JobKilled: x" }], ["after", { status: "completed" }]] as const) {
    test(`jobFailed: a lib:runAction that dies in its inline run, ${when} the commit that schedules the next step: the workflow ${status.status}`, async () => {
      const h = harness({ app: appWith(100), failMutation: (name, n) => (name === "@workflows/lib:advance" && n === 2 ? when : undefined) });
      const id = h.mutate("api:start", { flow: "actions", args: { n: 2 } }) as string;
      await h.tick(1);
      const job = h.takeJob("@workflows/lib:runAction");
      await expect(h.runJob(job)).rejects.toThrow(/injected/);
      h.mutate("@workflows/lib:jobFailed", { jobId: job.id, fn: "lib:runAction", args: job.args, error: "JobKilled: x" });
      await h.tick();
      expect(h.status(id)).toMatchObject(status);
      expect(h.finished()).toHaveLength(1);
    });
  }

  test("jobFailed: of a parallel batch, only the job that drives on inline ends the workflow", async () => {
    probe.flaky = 0;
    const h = harness({ failMutation: (name, n) => (name === "@workflows/lib:advance" && n === 2 ? "before" : undefined) });
    const id = h.mutate("api:start", { flow: "parallel" }) as string;
    await h.tick(1);
    const [first, last] = [h.takeJob("@workflows/lib:runAction"), h.takeJob("@workflows/lib:runAction")];
    await h.runJob(first);
    await expect(h.runJob(last)).rejects.toThrow(/injected/); // after the mutation step
    const gone = (job: Job) => h.mutate("@workflows/lib:jobFailed", { jobId: job.id, fn: "lib:runAction", args: job.args, error: "JobKilled: x" });
    gone(first);
    expect(h.status(id)).toMatchObject({ status: "running", stepCount: 3 });
    gone(last);
    expect(h.status(id)).toMatchObject({ status: "failed", error: "JobKilled: x" });
  });

  test("the app cannot reach the component's internal loop functions", () => {
    const h = harness();
    expect(() =>
      h.engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.runMutation("@workflows/lib:advance", { id: "x", index: 0, outcome: {} }) }) as any),
    ).toThrow(/not found/);
  });
});
