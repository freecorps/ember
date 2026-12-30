import { createExecutionContext, createScheduledController, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { defineApp, defineComponent, defineSchema, internalMutationGeneric } from "@freecorps/ember-server";
import { getEmberConfig, resolvedCrons, setEmberConfig, type CronDef, type EmberConfig } from "../src/config.ts";
import { createEmberWorker } from "../src/worker.ts";
import { runAlarm } from "./alarms.ts";
import { api, shardStub, SOON } from "./helpers.ts";
import worker, { config } from "./worker.ts";

const DAY = 86_400_000;

describe("System crons", () => {
  it("one name is one cron's: the Worker refuses two, a component's counted", () => {
    const cron = (name: string): CronDef => ({ name, schedule: "* * * * *", shard: "org:x", fn: "jobs:record" });
    const c = defineComponent({ name: "c", schema: defineSchema({}), functions: { lib: { tick: internalMutationGeneric({ args: {}, handler: () => null }) } }, crons: () => [{ ...cron("tick"), fn: "lib:tick" }] });
    const make = (...crons: CronDef[]) => () => createEmberWorker({ schema: defineSchema({}), functions: { jobs: { record: internalMutationGeneric({ args: {}, handler: () => null }) } }, app: defineApp().use(c), crons });
    const before = getEmberConfig();
    try {
      expect(make(cron("a"), cron("b"))).not.toThrow();
      expect(resolvedCrons(getEmberConfig()).map((x) => x.name)).toEqual(["a", "b", "@c/tick"]);
      expect(make(cron("a"), cron("b"), cron("a"))).toThrow('cron "a" is defined twice');
      expect(make(cron("@c/tick"))).toThrow('cron "@c/tick" is defined twice');
    } finally {
      setEmberConfig(before);
    }
  });

  it("evaluates crons in America/Sao_Paulo, dispatches once per minute, and the shard runs them", async () => {
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system"));
    // A day in the past so dispatched jobs are due immediately.
    const day = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;
    const t0900Z = day + 9 * 3_600_000;
    const t1200Z = day + 12 * 3_600_000; // 09:00 in São Paulo

    const first = await system.tick(t0900Z);
    expect(first.dispatched.map((d) => d.name)).toEqual(["every-5"]); // 06:00 in SP: morning not due

    const second = await system.tick(t1200Z);
    expect(second.dispatched.map((d) => d.name).sort()).toEqual(["every-5", "morning"]);
    expect(second.dispatched.every((d) => d.minute === t1200Z / 60_000)).toBe(true);

    expect((await system.tick(t1200Z)).dispatched).toEqual([]); // same minute again: no-op
    expect((await system.tick(t1200Z + 60_000)).dispatched).toEqual([]); // 12:01: nothing matches

    const shard = shardStub("org:crons");
    await runAlarm(shard);
    const runs = await api("query", { fn: "runs:list", args: {}, shard: "org:crons" });
    expect(runs.body.value.map((r: { label: string }) => r.label).sort()).toEqual(["every-5", "every-5", "morning"]);

    // The Worker's scheduled handler drives the same tick.
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: new Date(t1200Z + 5 * 60_000), cron: "* * * * *" }), env as never, ctx);
    await waitOnExecutionContext(ctx);
    const state = await system.state();
    expect(state.find((s) => s.name === "every-5")).toMatchObject({ last_dispatch: t1200Z / 60_000 + 5, last_error: null });

    // Idle minutes (nothing due) write the tick mark only, not a row per cron; the state still shows them evaluated.
    const rows = () => runInDurableObject(system, (_i, st) => st.storage.sql.exec("SELECT name, last_minute, last_dispatch FROM _ember_crons ORDER BY name").toArray());
    const before = await rows();
    const idle = t1200Z + 6 * 60_000;
    expect((await system.tick(idle)).dispatched).toEqual([]);
    expect(await rows()).toEqual(before);
    expect((await system.state()).every((c) => c.last_minute === idle / 60_000)).toBe(true);
    // And the next due minute dispatches as before (once).
    expect((await system.tick(t1200Z + 10 * 60_000)).dispatched.map((d) => d.name)).toEqual(["every-5"]);
    expect((await system.tick(t1200Z + 10 * 60_000)).dispatched).toEqual([]);
  });

  it("the Worker wakes System only on minutes a cron matches (60 idle-ish minutes: 12 wakes, not 60)", async () => {
    let gets = 0;
    const counted = { ...env, SYSTEM: { idFromName: (n: string) => env.SYSTEM.idFromName(n), get: (id: DurableObjectId) => (gets++, env.SYSTEM.get(id)) } };
    // Two hours into a day well in the past (nothing of this test's minutes was ticked before).
    const base = Math.floor(Date.now() / DAY) * DAY - 5 * DAY + 2 * 3_600_000;
    for (let m = 0; m < 60; m++) {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ scheduledTime: new Date(base + m * 60_000), cron: "* * * * *" }), counted as never, ctx);
      await waitOnExecutionContext(ctx);
    }
    // every-5 matches 12 minutes of the hour; morning (09:00 in São Paulo) none of them; heartbeats fall on :x0.
    expect(gets).toBe(12);
  });

  it("a cron that fails to dispatch is retried by System's own alarm, without a Worker tick", async () => {
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system"));
    const flaky = (args: Record<string, unknown>): EmberConfig => ({ ...config, crons: [{ name: "flaky", schedule: "* * * * *", shard: "org:retry", fn: "jobs:record", args } as CronDef] });
    const minute = Math.floor(Date.now() / 60_000);
    try {
      setEmberConfig(flaky({ label: Symbol("not serializable") })); // the RPC to the shard throws
      const r = await system.tick(minute * 60_000);
      expect(r.errors.map((e) => e.name)).toEqual(["flaky"]);
      const alarm = await runInDurableObject(system, (_i, st) => st.storage.getAlarm());
      expect(alarm).not.toBeNull();
      // Fixed (e.g. the shard came back): the alarm alone dispatches the failed minute.
      setEmberConfig(flaky({ label: "flaky" }));
      expect(await runAlarm(system)).toBe(true);
      const state = await system.state();
      expect(state.find((s) => s.name === "flaky")).toMatchObject({ last_error: null });
      expect(state.find((s) => s.name === "flaky")!.last_dispatch).toBeGreaterThanOrEqual(minute);
      // Nothing left to retry: no alarm stays armed.
      expect(await runInDurableObject(system, (_i, st) => st.storage.getAlarm())).toBeNull();
    } finally {
      setEmberConfig(config);
    }
  });
});

describe("System crons: retry and first sighting without per-minute ticks", () => {
  /** A daily cron at a UTC minute `ago` minutes back from now (the real clock: the alarm reads Date.now()). */
  const dailyAt = (ago: number) => {
    const m = Math.floor(Date.now() / 60_000) - ago;
    const d = new Date(m * 60_000);
    return { minute: m, schedule: `${d.getUTCMinutes()} ${d.getUTCHours()} * * *` };
  };
  const only = (c: Partial<CronDef> & { name: string; schedule: string }): EmberConfig =>
    ({ ...config, crons: [{ shard: "org:retry", fn: "jobs:record", args: { label: c.name }, ...c } as CronDef] });

  it("an established daily cron that fails after more than an hour idle is still retried by the alarm", async () => {
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system-daily-retry"));
    const { minute, schedule } = dailyAt(0);
    try {
      // Yesterday's run: the row's cursor (and the tick mark) stay at yesterday while nothing matches.
      setEmberConfig(only({ name: "daily", schedule }));
      expect((await system.tick((minute - 1440) * 60_000)).dispatched.map((d) => d.name)).toEqual(["daily"]);
      // Today's occurrence fails to dispatch.
      setEmberConfig(only({ name: "daily", schedule, args: { label: Symbol("not serializable") } }));
      expect((await system.tick(minute * 60_000)).errors.map((e) => e.name)).toEqual(["daily"]);
      expect(await runInDurableObject(system, (_i, st) => st.storage.getAlarm())).not.toBeNull();
      // Fixed: the alarm alone dispatches today's minute.
      setEmberConfig(only({ name: "daily", schedule }));
      expect(await runAlarm(system)).toBe(true);
      expect((await system.state()).find((s) => s.name === "daily")).toMatchObject({ last_error: null, last_dispatch: minute });
      expect(await runInDurableObject(system, (_i, st) => st.storage.getAlarm())).toBeNull();
    } finally {
      setEmberConfig(config);
    }
  });

  it("a new cron first seen by a heartbeat catches up an occurrence after the deploy (EMBER_VERSION), none before it", async () => {
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system-new-cron"));
    const late = dailyAt(7); // its trigger never came; the heartbeat is the first tick System gets for it
    const early = dailyAt(25); // before the deploy below
    const now = Math.floor(Date.now() / 60_000);
    const setVersion = (v: unknown) => runInDurableObject(system, (i) => void ((i as unknown as { env: Record<string, unknown> }).env.EMBER_VERSION = v));
    try {
      await setVersion({ id: "v1", tag: "", timestamp: new Date((now - 20) * 60_000).toISOString() });
      setEmberConfig({ ...config, crons: [late, early].map((c, i) => ({ name: `new-${i}`, schedule: c.schedule, shard: "org:retry", fn: "jobs:record", args: { label: `n${i}` } }) as CronDef) });
      const r = await system.tick(now * 60_000);
      expect(r.dispatched).toEqual([{ name: "new-0", shard: "org:retry", minute: late.minute }]);
    } finally {
      await setVersion(undefined);
      setEmberConfig(config);
    }
  });
});

describe("a tick whose answer is lost (#1096)", () => {
  /** The shard namespace, whose `enqueueJob` does its work and then loses the answer. */
  const deaf = (ns: DurableObjectNamespace): DurableObjectNamespace => {
    const stubOf = (stub: object) =>
      new Proxy(stub, {
        get: (t, k) =>
          k === "enqueueJob"
            ? async (...a: unknown[]) => {
                await (t as { enqueueJob(...a: unknown[]): Promise<unknown> }).enqueueJob(...a);
                throw new Error("Network connection lost.");
              }
            : Reflect.get(t, k, t),
      });
    return new Proxy(ns, {
      get: (t, k) => {
        const f = Reflect.get(t, k, t) as unknown;
        if (k === "get" || k === "getByName") return (...a: unknown[]) => stubOf((f as (...a: unknown[]) => object).apply(t, a));
        return typeof f === "function" ? f.bind(t) : f;
      },
    });
  };
  const waiting = async (shard: string) => (await shardStub(shard).inspect()).jobs.map((j) => j.fn);
  const ran = async (shard: string) => (await api("query", { fn: "runs:list", args: {}, shard })).body.value.length as number;

  for (const [what, fn, end] of [
    ["ran, and its row is kept", "jobs:record", "run"],
    ["ran, and its row is gone (`retainMs: 0`)", "jobs:recordEphemeral", "run"],
    ["was canceled", "jobs:record", "cancel"],
  ] as const) {
    it(`the same minute sent again is no second job, when the first ${what}`, async () => {
      const shard = `org:lost-${fn.split(":")[1]}-${end}`;
      const system = env.SYSTEM.get(env.SYSTEM.idFromName(`system-${shard}`));
      // A minute whose job waits for the test to cancel it, or one that is due.
      const minute = Math.floor(Date.now() / 60_000) + (end === "cancel" ? 60 : 0);
      try {
        setEmberConfig({ ...config, crons: [{ name: "lost", schedule: "* * * * *", shard, fn, args: { label: "once" } } as CronDef] });
        const real = await runInDurableObject(system, (i) => {
          const e = (i as unknown as { env: { SHARD: DurableObjectNamespace } }).env;
          const ns = e.SHARD;
          e.SHARD = deaf(ns);
          return () => void (e.SHARD = ns);
        });
        try {
          expect((await system.tick(minute * 60_000)).errors.map((e) => e.name)).toEqual(["lost"]);
        } finally {
          await runInDurableObject(system, real);
        }
        const runs = end === "run" ? 1 : 0;
        if (end === "cancel") {
          const [job] = (await shardStub(shard).inspect()).jobs;
          expect(await shardStub(shard).cancelJob(shard, job!.job_id!)).toBe(true);
        } else await vi.waitFor(async () => expect(await ran(shard)).toBe(1), SOON);
        // System does not know that it arrived, and sends it again.
        expect(await system.tick(minute * 60_000)).toMatchObject({ dispatched: [{ name: "lost", minute }], errors: [] });
        expect(await waiting(shard)).toEqual([]);
        expect(await ran(shard)).toBe(runs);
        // Nor is a minute before it, whose call was slower than the next one's.
        expect(await shardStub(shard).enqueueJob(shard, { fn, args: { label: "late" }, cron: { name: "lost", minute: minute - 1 } })).toEqual({ id: null });
        // Another minute is another job.
        await system.tick((minute + 61) * 60_000);
        expect(await waiting(shard)).toEqual([fn]);
      } finally {
        setEmberConfig(config);
      }
    });
  }
});
