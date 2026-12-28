// Jobs whose turn is killed (#505, docs/design/partial-writes.md §11). A kill is a real one: `ctx.abort()` in the job's
// transaction, after its handler ran. Everything runs on the platform's own alarms: local workerd retries a killed one as
// Cloudflare does (R20), after 2 s first. The tests wait for that side by side, each on a shard of its own.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { action, defineApp, defineSchema, defineTable, dueArgs, internalMutation, mutation, unsafeRef, v } from "@freecorps/ember-server";
import { alarmTime } from "../src/alarm-time.ts";
import { setEmberConfig } from "../src/config.ts";
import { dueTest } from "../src/due.ts";
import { createEmberWorker, Shard } from "../src/index.ts";
import { JOB_TEST_FLAG, jobKillTest, type JobKills, type JobTurn } from "../src/killed-jobs.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

type Args = { s: string; n: number };
type Db = { insert(t: string, d: Record<string, unknown>): string; patch(id: string, d: Record<string, unknown>): void };
const db = (ctx: unknown) => (ctx as { db: Db }).db;
const args = { s: v.string(), n: v.number() };
const ran = (ctx: unknown, a: Args) => void db(ctx).insert("ran", { n: a.n });

const functions = {
  t: {
    fine: internalMutation({ args, handler: (ctx, a) => ran(ctx, a) }),
    /** Always killed. */
    die: internalMutation({ args, handler: (ctx, a) => ran(ctx, a) }),
    /** Killed as often as its shard says (`killsLeft`). */
    unlucky: internalMutation({ args, handler: (ctx, a) => ran(ctx, a) }),
    /** Takes 1 of the 30 a turn has (`spent`). */
    costly: internalMutation({ args, handler: (ctx, a) => ran(ctx, a) }),
    throws: internalMutation({
      args,
      handler: () => {
        throw new Error("an ordinary failure");
      },
    }),
    putDue: mutation({ args: { bad: v.boolean(), in: v.optional(v.number()) }, handler: (ctx, a) => db(ctx).insert("due", { at: Date.now() + (a.in ?? 1_000), bad: a.bad }) }),
    act: action({ args: {}, handler: async () => null }),
    actQuick: action({ args, handler: async () => null }),
    /** Killed before its first I/O, always. */
    actDie: action({ args, handler: async () => null }),
    /** Waits, so its `running` row is durable by itself. */
    actWaits: action({ args, handler: async () => void (await sleep(50)) }),
    /** Its row goes when it ends. */
    gone: internalMutation({ args, retainMs: 0, handler: (ctx, a) => ran(ctx, a) }),
    due: internalMutation({ args: dueArgs("due"), handler: (ctx, a) => ([...a.ids] as string[]).forEach((id) => db(ctx).patch(id, { at: null })) as never }),
  },
};
// No `dispatchAction`: the action jobs run in the shard.
const { crons: _c, triggers: _t, dispatchAction: _d, ...base } = config;
const app = {
  ...base,
  app: defineApp({}),
  schema: defineSchema({
    tables: {
      ran: defineTable({ n: v.number() }),
      due: defineTable({ at: v.union(v.number(), v.null()), bad: v.boolean() }).index("by_at", ["at"]).due("at", unsafeRef<"mutation">("t:due"), { maxAttempts: 3 }),
    } as never,
  }),
  functions,
  scheduler: { ...config.scheduler, backoffBaseMs: 20, maxAttempts: 5 },
};

type Turn = { kind: JobTurn; retry: boolean; ended: boolean };
/** Every alarm turn of a shard, in order. A turn that was killed never ended. */
const turns = new Map<string, Turn[]>();
const turnsOf = (shard: string) => turns.get(shard) ?? [];
const kinds = (shard: string) => turnsOf(shard).map((t) => t.kind);
/** Waits for the turn that is running, or it would count as killed. One that was killed never ends, and the platform starts the next. */
const settled = async (shard: string): Promise<Turn[]> => {
  for (const end = Date.now() + 10_000; turnsOf(shard).at(-1)?.ended === false && Date.now() < end; ) await sleep(20);
  return turnsOf(shard);
};
const kills = async (shard: string) => (await settled(shard)).filter((t) => !t.ended).length;
/** The most turns in a row that did not end. The platform drops an alarm after 7. */
const worst = async (shard: string) => (await settled(shard)).reduce(([now, most], t) => (t.ended ? [0, most] : [now + 1, Math.max(most, now + 1)]) as [number, number], [0, 0] as [number, number])[1];
const calls = new Map<string, number[]>();
const markers = new Map<string, number>();
const killsLeft = new Map<string, number>();
const spent = new Map<string, number>();
const taskDies = new Map<string, (kind: JobTurn) => boolean>();
const duringSync = new Map<string, () => Promise<void> | void>();
/** Shards that die in the last task of an alarm turn, after the suspects, when this says so. */
const lastTaskDies = new Map<string, () => boolean>();
const badDue = new Set<string>();
/** How often a due row was delivered, by a turn that may have been killed later. */
const delivered = new Map<string, number>();
const maintDies = new Set<string>();
/** Shards whose alarm is never told that it is a retry: something set it again after each kill. */
const noRetries = new Set<string>();

type Inner = { shardName?: string; ctx: DurableObjectState; maintenance(): Promise<void>; runningHere: Set<number>; gcJobs(now: number): void };
const P = Shard.prototype as unknown as Inner;
const realMaintenance = P.maintenance;
const realAlarm = Shard.prototype.alarm;
beforeAll(() => {
  Shard.prototype.alarm = async function (this: Shard, info?: AlarmInvocationInfo) {
    const name = (this as unknown as { shardName?: string }).shardName;
    const before = turnsOf(name ?? "").length;
    const dies = lastTaskDies.get(name ?? "");
    if (dies) {
      const { pulls, ctx } = this as unknown as { pulls: { turn(): void }; ctx: DurableObjectState };
      pulls.turn = () => void (dies() && ctx.abort("test: the isolate died in the turn's last task"));
    }
    await realAlarm.call(this, noRetries.has(name ?? "") ? undefined : info);
    const mine = turnsOf((this as unknown as { shardName?: string }).shardName ?? "")[before];
    if (mine) mine.ended = true;
  };
  createEmberWorker(app as never);
  jobKillTest.onTurn = (shard, kind, retry) => {
    turns.set(shard, [...turnsOf(shard), { kind, retry, ended: false }]);
    spent.set(shard, 0);
  };
  jobKillTest.kill = (fn, json) => {
    const { s, n } = JSON.parse(json) as Args;
    calls.set(s, [...(calls.get(s) ?? []), n]);
    if (fn === "t:die" || fn === "t:actDie") return true;
    if (fn === "t:costly") return spent.set(s, (spent.get(s) ?? 0) + 1).get(s)! > 30;
    if (fn !== "t:unlucky" || !killsLeft.get(s)) return false;
    killsLeft.set(s, killsLeft.get(s)! - 1);
    return true;
  };
  jobKillTest.afterJobs = (shard, kind) => taskDies.get(shard)?.(kind) ?? false;
  jobKillTest.duringSync = (shard) => {
    markers.set(shard, (markers.get(shard) ?? 0) + 1);
    return duringSync.get(shard)?.();
  };
  dueTest.kill = (_b, ids) => {
    for (const row of ids) delivered.set(row, (delivered.get(row) ?? 0) + 1);
    return ids.some((row) => badDue.has(row));
  };
  P.maintenance = async function (this: Inner) {
    if (maintDies.delete(this.shardName ?? "")) this.ctx.abort("test: the isolate died in the maintenance");
    return realMaintenance.call(this);
  };
});
afterAll(() => {
  Shard.prototype.alarm = realAlarm;
  P.maintenance = realMaintenance;
  for (const k of Object.keys(jobKillTest)) delete jobKillTest[k as keyof typeof jobKillTest];
  delete dueTest.kill;
  setEmberConfig(config);
});

const inside = <T>(shard: string, f: (i: Shard, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Shard, s));
type Job = { job_id: string; state: string; attempts: number; last_error: string | null; run_at: number };
type Row = Record<string, unknown>;
interface Seen {
  jobs: Record<string, Job>;
  /** The jobs that saved something, in order. */
  ran: number[];
  marker: string | null;
  alarm: number | null;
  due: Row[];
}
const look = (shard: string): Promise<Seen> =>
  inside(shard, async (_i, s) => {
    const all = (q: string) => s.storage.sql.exec(q).toArray() as Row[];
    return {
      jobs: Object.fromEntries((all("SELECT job_id, state, attempts, last_error, run_at FROM _jobs ORDER BY id") as Job[]).map((j) => [j.job_id, j])),
      ran: ranRows(s),
      marker: (all("SELECT v FROM _ember_rt_meta WHERE k = 'jobs_inflight'")[0]?.v ?? null) as string | null,
      alarm: await s.storage.getAlarm(),
      due: all("SELECT 1 AS x FROM sqlite_master WHERE name = '_ember_due'").length ? all("SELECT state, attempts FROM _ember_due") : [],
    };
  });
const ranRows = (s: DurableObjectState): number[] => s.storage.sql.exec("SELECT * FROM ran ORDER BY rowid").toArray().map((r) => Number((r.n ?? (JSON.parse(String(r.doc ?? r._doc ?? "{}")) as { n: number }).n) as number));

const id = (n: number) => `j${n}`;
/** Schedules, all due together at one moment: `[function, job number]`, in order. */
async function schedule(shard: string, jobs: Array<[fn: string, n: number, more?: Record<string, unknown>]>, before?: (s: DurableObjectState) => void, inMs = 0): Promise<void> {
  await inside(shard, async (i, s) => {
    (i as unknown as { setMeta(k: string, v: string): void }).setMeta("catalog_registered", String(Date.now()));
    for (const [fn, n, more] of jobs) await i.enqueueJob(shard, { fn: `t:${fn}`, args: { s: shard, n }, runAt: Date.now() + 3_600_000, jobId: id(n), ...more } as never);
    s.storage.sql.exec("UPDATE _jobs SET run_at = ?", Date.now() + inMs);
    before?.(s);
    await s.storage.setAlarm(Date.now() + inMs);
  });
}
/** Polls the shard until `f` holds; a poll may meet the object as it dies. */
async function until(shard: string, what: string, f: (x: Seen) => boolean, ms = 60_000): Promise<Seen> {
  const end = Date.now() + ms;
  let last: Seen | undefined;
  for (;;) {
    last = await look(shard).catch(() => last);
    if (last && f(last)) return last;
    if (Date.now() > end) throw new Error(`${shard}: not seen within ${ms} ms: ${what}; turns ${JSON.stringify(turnsOf(shard).slice(-12))}; ${JSON.stringify(last).slice(0, 1500)}`);
    await sleep(100);
  }
}
const over = (x: Seen) => Object.values(x.jobs).every((j) => j.state === "success" || j.state === "failed") && x.marker === null;
const KILLED = expect.stringMatching(/^JobKilled: /) as unknown as string;
/** It ran once, and no attempt was charged (`success` counts the run). */
const once = (x: Seen, ns: number[]) => {
  for (const n of ns) expect(x.jobs[id(n)], `job ${n}`).toMatchObject({ state: "success", attempts: 1, last_error: null });
  for (const n of ns) expect(x.ran.filter((r) => r === n), `job ${n}`).toHaveLength(1);
};
/** Two turns of one suspect always have a normal one between them. */
const alternate = (shard: string) => {
  const seen = kinds(shard).filter((k) => k !== "record");
  seen.forEach((k, i) => expect([k, seen[i + 1]], `${seen.join(" ")} at ${i}`).not.toEqual(["suspect", "suspect"]));
};
const timesCalled = (shard: string, n: number) => (calls.get(shard) ?? []).filter((x) => x === n).length;
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

it("the test flag is on in this project only", () => expect(JOB_TEST_FLAG).toBe(true));

describe.concurrent("a job that is always killed", { timeout: 90_000 }, () => {
  it("alone: fails with JobKilled after maxAttempts, and the shard goes on", async () => {
    const s = "kill:alone";
    await schedule(s, [["die", 1]]);
    const x = await until(s, "failed", over);
    expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 5, last_error: KILLED });
    expect(x.ran).toEqual([]);
    // One kill with no marker, then each one counted.
    expect(timesCalled(s, 1)).toBe(6);
    expect(await worst(s)).toBeLessThanOrEqual(2);
    await schedule(s, [["fine", 2]]);
    once(await until(s, "the next job", (y) => y.jobs[id(2)]?.state === "success"), [2]);
  });

  for (const [where, at] of [["first", 0], ["last", 59]] as const) {
    it(`${where} of 60: the others run once and keep their attempts, and the due rows and the maintenance run`, async () => {
      const s = `kill:${where}`;
      await inside(s, (_i, st) => {
        st.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES ('next_maint', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v");
      });
      await schedule(s, range(0, 60).map((n) => [n === at ? "die" : "fine", n]));
      const x = await until(s, "all over", over);
      expect(x.jobs[id(at)]).toMatchObject({ state: "failed", attempts: 5, last_error: KILLED });
      once(x, range(0, 60).filter((n) => n !== at));
      expect(x.ran).toHaveLength(59);
      // 1 with no marker, 1 for its group, 5 counted.
      expect(timesCalled(s, at)).toBe(7);
      expect(await kills(s)).toBe(7);
      expect(await worst(s)).toBeLessThanOrEqual(2);
      alternate(s);
      expect(await inside(s, (_i, st) => Number(st.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'next_maint'").one().v))).toBeGreaterThan(Date.now());
    });
  }

  it("two in one group: both fail, the others run once", async () => {
    const s = "kill:two";
    await schedule(s, [["fine", 0], ["die", 1], ["fine", 2], ["die", 3], ["fine", 4]].map(([f, n]) => [f as string, n as number, { maxAttempts: 3 }]));
    const x = await until(s, "all over", over);
    for (const n of [1, 3]) expect(x.jobs[id(n)]).toMatchObject({ state: "failed", attempts: 3, last_error: KILLED });
    once(x, [0, 2, 4]);
    expect(await worst(s)).toBeLessThanOrEqual(2);
    alternate(s);
  });

  it("8 in a row, more than the platform has tries: every one fails, after the shard's other jobs are done", async () => {
    const s = "kill:eight";
    await schedule(s, [...range(0, 8).map((n): [string, number, Record<string, unknown>] => ["die", n, { maxAttempts: 1 }]), ["fine", 100]]);
    let open = 0;
    const x = await until(s, "all over", (y) => {
      if (!open && y.jobs[id(100)]?.state === "success") open = Object.values(y.jobs).filter((j) => j.state === "pending").length;
      return over(y);
    });
    for (const n of range(0, 8)) expect(x.jobs[id(n)]).toMatchObject({ state: "failed", attempts: 1, last_error: KILLED });
    once(x, [100]);
    expect(open).toBeGreaterThan(5);
    expect(await kills(s)).toBeLessThanOrEqual(2 + 8 * 2);
    expect(await worst(s)).toBeLessThanOrEqual(2);
    alternate(s);
  });

  it("an alarm set again after each kill, so that no turn is a retry: the job is late soon enough", async () => {
    const s = "kill:rearmed";
    noRetries.add(s);
    await schedule(s, [["die", 1, { maxAttempts: 2 }], ["fine", 2]]);
    const x = await until(s, "all over", over);
    expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 2, last_error: KILLED });
    once(x, [2]);
    expect(turnsOf(s).some((t) => t.retry)).toBe(false);
  });

  it("next to a due row whose handler always kills: each is counted by its own rule, and both end", async () => {
    const s = "kill:due";
    await inside(s, async (i) => {
      for (const n of [1, 2]) {
        const r = (await i.mutation(s, "t:putDue", { bad: n === 1 }, null, true)) as unknown as { ok: boolean; value: string };
        expect(r).toMatchObject({ ok: true });
        if (n === 1) badDue.add(r.value);
      }
    });
    await schedule(s, [["die", 1, { maxAttempts: 3 }], ["fine", 2]]);
    const x = await until(s, "both over", (y) => over(y) && y.due.some((d) => d.state === "parked"));
    expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 3, last_error: KILLED });
    expect(x.due).toMatchObject([{ state: "parked", attempts: 3 }]);
    once(x, [2]);
    expect(await worst(s)).toBeLessThan(7);
  });

  it("a cron's run does not stop the next one", async () => {
    const s = "kill:cron";
    await schedule(s, [["die", 1, { maxAttempts: 2, dedupKey: "cron:x:1" }], ["fine", 2, { dedupKey: "cron:x:2" }]]);
    const x = await until(s, "all over", over);
    expect(x.jobs[id(1)]).toMatchObject({ state: "failed" });
    once(x, [2]);
  });
});

describe.concurrent("a job that is not to blame", { timeout: 90_000 }, () => {
  it("50 jobs that together use more than a turn has: all succeed, even with maxAttempts 1", async () => {
    const s = "kill:together";
    await schedule(s, range(0, 50).map((n) => ["costly", n, { maxAttempts: 1 }]));
    const x = await until(s, "all over", over);
    expect(Object.values(x.jobs).map((j) => j.state)).toEqual(range(0, 50).map(() => "success"));
    expect([...x.ran].sort((a, b) => a - b)).toEqual(range(0, 50));
  });

  it("maxAttempts 1: a first kill never fails it", async () => {
    const s = "kill:unlucky";
    killsLeft.set(s, 2);
    await schedule(s, [["unlucky", 1, { maxAttempts: 1 }]]);
    const x = await until(s, "over", over);
    expect(x.jobs[id(1)]).toMatchObject({ state: "success", last_error: null });
    expect(x.ran).toEqual([1]);
    expect(timesCalled(s, 1)).toBe(3);
  });

  it("a kill that is counted, then an ordinary error: the next kill is a first one again", async () => {
    const s = "kill:mixed";
    await schedule(s, [["throws", 1, { maxAttempts: 2 }]]);
    const x = await until(s, "over", over);
    expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 2, last_error: expect.stringMatching(/an ordinary failure/) });
    expect(await kills(s)).toBe(0);
  });

  it("a late backlog with no kill: markers, no charge, and nothing left of them", async () => {
    const s = "kill:late";
    await schedule(s, []);
    await inside(s, async (i, st) => {
      for (const n of range(0, 120)) await i.enqueueJob(s, { fn: "t:fine", args: { s, n }, runAt: Date.now() + 3_600_000, jobId: id(n) } as never);
      st.storage.sql.exec("UPDATE _jobs SET run_at = ?, updated_at = ?", Date.now() - 60_000, Date.now() - 60_000);
      await st.storage.setAlarm(Date.now());
    });
    const x = await until(s, "all over", over);
    once(x, range(0, 120));
    expect(x.ran).toEqual(range(0, 120));
    expect(markers.get(s)).toBe(3);
    expect(await kills(s)).toBe(0);
  });

  it("jobs on time: no marker, no wait", async () => {
    const s = "kill:healthy";
    await schedule(s, range(0, 60).map((n) => ["fine", n]));
    once(await until(s, "all over", over), range(0, 60));
    expect(markers.get(s)).toBeUndefined();
  });

  it("cancelled while its marker is stored: it never runs", async () => {
    const s = "kill:cancel";
    duringSync.set(s, () => {
      duringSync.delete(s);
      return inside(s, (i) => void i.cancelJob(s, id(1)));
    });
    await schedule(s, []);
    await inside(s, async (i, st) => {
      await i.enqueueJob(s, { fn: "t:fine", args: { s, n: 1 }, runAt: Date.now() + 3_600_000, jobId: id(1) } as never);
      st.storage.sql.exec("UPDATE _jobs SET run_at = 1, updated_at = 1");
      await st.storage.setAlarm(Date.now());
    });
    const x = await until(s, "cancelled", (y) => y.jobs[id(1)]?.state === "canceled" && y.marker === null);
    expect(x.ran).toEqual([]);
  });
});

describe.concurrent("the count of a kill", { timeout: 90_000 }, () => {
  it("survives a task that dies later in the same turn", async () => {
    const s = "kill:record-dies";
    let left = 1;
    taskDies.set(s, (kind) => kind === "record" && left-- > 0);
    await schedule(s, [["die", 1, { maxAttempts: 3 }]]);
    const x = await until(s, "failed", over);
    expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 3, last_error: KILLED });
    expect(timesCalled(s, 1)).toBe(4); // as with no such death: 1 not counted, 3 counted
    // Durable before the task ran: the turn after it does not find the marker again.
    expect(kinds(s).slice(0, 4)).toEqual(["normal", "normal", "record", "suspect"]);
  });

  it("a task that dies after a job that was marked and ran: the job is not charged, nor run again", async () => {
    const s = "kill:task-after";
    let left = 1;
    taskDies.set(s, () => left-- > 0);
    await schedule(s, [["fine", 1]]);
    await until(s, "the job", over);
    calls.delete(s);
    turns.delete(s);
    left = 1;
    await inside(s, async (i, st) => {
      await i.enqueueJob(s, { fn: "t:fine", args: { s, n: 2 }, runAt: Date.now() + 3_600_000, jobId: id(2) } as never);
      st.storage.sql.exec("UPDATE _jobs SET run_at = ?, updated_at = ? WHERE state = 'pending'", Date.now() - 60_000, Date.now() - 60_000);
      await st.storage.setAlarm(Date.now());
    });
    const x = await until(s, "the late job", over);
    await until(s, "the turn after the dead one", () => turnsOf(s).at(-1)?.ended === true);
    once(x, [2]);
    expect(timesCalled(s, 2)).toBe(1);
    expect(kinds(s)).not.toContain("record");
  });

  it("a task that dies after the suspects of a turn: none of them is charged, nor run again", async () => {
    const s = "kill:after-suspects";
    let left = 1;
    lastTaskDies.set(s, () => timesCalled(s, 3) > 0 && left-- > 0);
    await schedule(s, [["die", 1, { maxAttempts: 2 }], ["fine", 2], ["fine", 3]]);
    const x = await until(s, "all over", over);
    expect(left).toBeLessThanOrEqual(0);
    once(x, [2, 3]);
    expect([timesCalled(s, 2), timesCalled(s, 3)]).toEqual([1, 1]);
  });

  it("a suspect on a shard that is not registered yet waits for that, and runs then", async () => {
    const s = "kill:gated";
    const [waits, tries] = await inside(s, async (i, st) => {
      await i.enqueueJob(s, { fn: "t:fine", args: { s, n: 1 }, runAt: Date.now() + 3_600_000, jobId: id(1) } as never);
      const row = Number(st.storage.sql.exec("UPDATE _jobs SET run_at = 1, last_error = 'JobKilled: x' RETURNING id").one().id);
      const x = i as unknown as { gatedOnCatalog(): boolean; catalogReadyForJobs(): Promise<boolean>; setMeta(k: string, v: string): void; suspectNext: boolean };
      x.setMeta("jobs_inflight", JSON.stringify({ suspects: [[row, id(1)]] }));
      let gated = true;
      let asked = 0;
      x.gatedOnCatalog = () => gated;
      x.catalogReadyForJobs = async () => (asked++, false);
      x.suspectNext = true;
      await i.alarm();
      const at = Number(st.storage.sql.exec("SELECT run_at FROM _jobs").one().run_at) - Date.now();
      gated = false;
      st.storage.sql.exec("UPDATE _jobs SET run_at = 1");
      await st.storage.setAlarm(Date.now());
      return [at, asked];
    });
    expect(waits).toBeGreaterThan(500);
    expect(tries).toBe(1);
    once(await until(s, "run", over).then((x) => ({ ...x, jobs: { [id(1)]: x.jobs[id(1)]! } })), [1]);
  });

  it("only a kill in a turn of its own may be a job's last", async () => {
    for (const alone of [false, true]) {
      const s = `kill:alone-${alone}`;
      const job = await inside(s, async (i, st) => {
        await i.enqueueJob(s, { fn: "t:fine", args: { s, n: 1 }, runAt: Date.now() + 3_600_000, jobId: id(1), maxAttempts: 1 } as never);
        st.storage.sql.exec("UPDATE _jobs SET last_error = 'JobKilled: x'");
        const x = i as unknown as { recordKill(jobs: unknown, alone: boolean): void };
        x.recordKill([[Number(st.storage.sql.exec("SELECT id FROM _jobs").one().id), id(1)]], alone);
        return st.storage.sql.exec("SELECT state, attempts FROM _jobs").one();
      });
      expect(job).toEqual(alone ? { state: "failed", attempts: 1 } : { state: "pending", attempts: 0 });
    }
  });

  it("what a transaction read after it saved is forgotten when it is undone", async () => {
    const s = "kill:undone";
    const seen = await inside(s, (i) => {
      const x = i as unknown as { jobKills: JobKills; driver: { transaction(f: () => void): void } };
      const st = { suspects: [[1, id(1)] as [number, string]] };
      x.jobKills.save(st);
      let within: unknown = "not read";
      expect(() =>
        x.driver.transaction(() => {
          x.jobKills.save({ suspects: [] });
          within = x.jobKills.read();
          throw new Error("undone");
        }),
      ).toThrow("undone");
      const after = x.jobKills.read();
      x.jobKills.save({ suspects: [] });
      return { within, after };
    });
    expect(seen).toEqual({ within: null, after: { suspects: [[1, id(1)]] } });
  });

  it("a kill that is not counted waits as long as a first failure", async () => {
    const s = "kill:wait";
    const waits = await inside(s, async (i, st) => {
      const x = i as unknown as { recordKill(jobs: unknown, alone: boolean): void };
      const out: number[] = [];
      for (const [n, maxAttempts] of [[1, 1], [2, 5]] as const) {
        await i.enqueueJob(s, { fn: "t:fine", args: { s, n }, runAt: Date.now() + 3_600_000, jobId: id(n), maxAttempts } as never);
        const row = Number(st.storage.sql.exec("SELECT id FROM _jobs WHERE job_id = ?", id(n)).one().id);
        x.recordKill([[row, id(n)]], true);
        const j = st.storage.sql.exec("SELECT attempts, run_at - updated_at AS wait FROM _jobs WHERE id = ?", row).one();
        expect(j.attempts).toBe(n - 1);
        out.push(Number(j.wait));
      }
      return out;
    });
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBe(waits[1]);
  });

  it("a task that always dies does not hold the suspects back", async () => {
    const s = "kill:task-dies";
    await schedule(s, [["die", 0, { maxAttempts: 2 }], ["fine", 1], ["fine", 2]]);
    await until(s, "suspects", (x) => (JSON.parse(x.marker ?? '{"suspects":[]}') as { suspects: unknown[] }).suspects.length > 0);
    taskDies.set(s, (kind) => kind === "normal");
    const x = await until(s, "all over", over);
    taskDies.delete(s);
    once(x, [1, 2]);
    expect(x.jobs[id(0)]).toMatchObject({ state: "failed" });
  });
});

describe.concurrent("an action job that ran in the shard and was lost with it", { timeout: 60_000 }, () => {
  const lost = (s: string, set: string) =>
    inside(s, async (i, st) => {
      (i as unknown as { setMeta(k: string, v: string): void }).setMeta("catalog_registered", String(Date.now()));
      await i.enqueueJob(s, { fn: "t:act", args: {}, kind: "action", runAt: Date.now() + 3_600_000, jobId: id(1), maxAttempts: 1 } as never);
      st.storage.sql.exec(`UPDATE _jobs SET state = 'running', run_at = 1${set}`);
      await i.alarm();
      return st.storage.sql.exec("SELECT state, attempts, last_error FROM _jobs").one();
    });
  it("the first loss is counted and never the last, even with maxAttempts 1", async () => {
    expect(await lost("kill:act-1", "")).toMatchObject({ state: "pending", attempts: 0, last_error: KILLED });
  });
  it("the second in a row may be", async () => {
    expect(await lost("kill:act-2", ", last_error = 'JobKilled: x'")).toMatchObject({ state: "failed", attempts: 1, last_error: KILLED });
  });
  it("one this instance still runs is given back uncounted, as before", async () => {
    const s = "kill:act-3";
    const r = await inside(s, async (i, st) => {
      await i.enqueueJob(s, { fn: "t:act", args: {}, kind: "action", runAt: Date.now() + 3_600_000, jobId: id(1) } as never);
      st.storage.sql.exec("UPDATE _jobs SET state = 'running', run_at = 1");
      const x = i as unknown as { runningHere: Set<number>; giveBackLostActions(): void };
      x.runningHere.add(Number(st.storage.sql.exec("SELECT id FROM _jobs").one().id));
      x.giveBackLostActions();
      return st.storage.sql.exec("SELECT state, attempts, last_error FROM _jobs").one();
    });
    expect(r).toMatchObject({ state: "pending", attempts: 0, last_error: null });
  });
});

/** Brings the action jobs a dead instance left `running` back now, instead of 5 minutes after they started. */
const giveBack = (shard: string) =>
  inside(shard, async (i, st) => {
    if ((i as unknown as Inner).runningHere.size) return;
    if (st.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE state = 'running' AND run_at > 1 RETURNING id").toArray().length) await st.storage.setAlarm(Date.now());
  }).catch(() => undefined);
const untilGivenBack = async (shard: string, what: string, f: (x: Seen) => boolean) => {
  const timer = setInterval(() => void giveBack(shard), 300);
  try {
    return await until(shard, what, f, 30_000);
  } finally {
    clearInterval(timer);
  }
};
const late = (st: DurableObjectState, n: number) => st.storage.sql.exec("UPDATE _jobs SET run_at = ?, updated_at = ? WHERE job_id = ?", Date.now() - 60_000, Date.now() - 60_000, id(n));

describe.concurrent("an action that kills the shard before its first I/O", { timeout: 90_000 }, () => {
  for (const lease of [false, true])
    it(`${lease ? "after its queue lease ran out" : "run in the shard"}: every loss but the first is counted, it fails, and the job behind it runs once`, async () => {
      const s = `kill:act-die-${lease}`;
      await schedule(s, [["actDie", 1, { kind: "action", maxAttempts: 3 }], ["fine", 2]], (st) => void (lease && st.storage.sql.exec("UPDATE _jobs SET state = 'dispatched' WHERE job_id = ?", id(1))));
      const x = await untilGivenBack(s, "all over", over);
      expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 3, last_error: KILLED });
      once(x, [2]);
      // One with no sign, then each one counted.
      expect(timesCalled(s, 1)).toBe(4);
      expect(await kills(s)).toBe(4);
      expect(await worst(s)).toBeLessThanOrEqual(2);
    });

  it("a late job that ran before it in the turn is not charged, nor run again", async () => {
    const s = "kill:act-after-late";
    await schedule(s, [["fine", 1], ["actDie", 2, { kind: "action", maxAttempts: 2 }]], (st) => void late(st, 1));
    const x = await untilGivenBack(s, "all over", over);
    once(x, [1]);
    expect(timesCalled(s, 1)).toBe(1);
    expect(x.jobs[id(2)]).toMatchObject({ state: "failed", attempts: 2, last_error: KILLED });
    expect(kinds(s)).not.toContain("record");
  });

  for (const isLate of [false, true])
    it(`an action that ended before a ${isLate ? "late" : "healthy"} turn's killer is not counted as lost, nor run again`, async () => {
      const s = `kill:act-before-${isLate}`;
      await schedule(s, [["actWaits", 1, { kind: "action", maxAttempts: 2 }], ["die", 2, { maxAttempts: 2 }]], (st) => void (isLate && late(st, 1)));
      const x = await untilGivenBack(s, "all over", over);
      expect(x.jobs[id(1)]).toMatchObject({ state: "success", attempts: 1, last_error: null });
      expect(timesCalled(s, 1)).toBe(1);
      expect(x.jobs[id(2)]).toMatchObject({ state: "failed", attempts: 2, last_error: KILLED });
    });

  for (const actions of [1, 4])
    it(`${actions} that ended before the first kill: one kill more without a sign, however many they are`, async () => {
      const s = `kill:act-extra-${actions}`;
      const before = range(10, 10 + actions);
      await schedule(s, [...before.map((n): [string, number, Record<string, unknown>] => ["actQuick", n, { kind: "action" }]), ["die", 1], ["fine", 2]]);
      const x = await until(s, "all over", over);
      for (const n of before) expect([x.jobs[id(n)], timesCalled(s, n)]).toMatchObject([{ state: "success", attempts: 1 }, 1]);
      once(x, [2]);
      expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 5, last_error: KILLED });
      // The alarm an action sets before it runs is durable once it ended, and stands in for the retry: the next turn is
      // no retry. Then as ever: 1 for the group, 5 counted.
      expect(turnsOf(s).slice(0, 3).map((t) => [t.kind, t.retry, t.ended])).toEqual([["normal", false, false], ["normal", false, false], ["normal", true, false]]);
      expect(timesCalled(s, 1)).toBe(8);
      expect(await worst(s)).toBeLessThanOrEqual(3);
    });
});

// The boot of an alarm turn finds no stored alarm, as a shard that has none. It used to set one, from the due rows alone or
// for a backfill, in place of the platform's retry.
describe.concurrent("the boot of a killed turn leaves the platform's retry alone", { timeout: 60_000 }, () => {
  const NEXT_TO: Record<string, number | null> = { "a row due much later": 600_000, "a row that is due": 1_500, "an index backfill": null };
  for (const [kind, fn, more] of [["a mutation", "die", {}], ["an action", "actDie", { kind: "action" }]] as const)
    for (const [at, [what, due]] of Object.entries(NEXT_TO).entries())
      for (const asleep of [false, true])
        it(`${kind} that kills a shard that was ${asleep ? "asleep" : "awake"}, next to ${what}: what is behind it waits for nothing else, and the retries keep the platform's pace`, async () => {
          const s = `kill:boot-${fn}-${at}-${asleep}`;
          if (due !== null) await inside(s, async (i) => expect(await i.mutation(s, "t:putDue", { bad: false, in: due }, null, true)).toMatchObject({ ok: true }));
          await schedule(s, [[fn, 1, { maxAttempts: 2, ...more }], ["fine", 2]], (st) => void (due === null && st.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES ('backfill', '1')")), 1_500);
          if (asleep) await evictDurableObject(shardStub(s));
          // Nothing touches the shard until the job behind the killer ran: a request would boot it before the platform does.
          for (const end = Date.now() + 25_000; !timesCalled(s, 2) && Date.now() < end; ) await sleep(100);
          expect(timesCalled(s, 2)).toBeGreaterThan(0);
          // 1 with no sign, 1 with the job behind it, 2 counted. With an alarm set again at each boot it was over 100.
          expect(await kills(s)).toBeLessThanOrEqual(4);
          const x = await untilGivenBack(s, "all over", over);
          expect(x.jobs[id(1)]).toMatchObject({ state: "failed", attempts: 2, last_error: KILLED });
          once(x, [2]);
          expect(await kills(s)).toBeLessThanOrEqual(4);
        });
});

describe.concurrent("a shard whose boot finds no alarm looks for work at its first request", { timeout: 30_000 }, () => {
  for (const [what, by] of [["a due row", "a query"], ["a due row", "a closed socket"], ["an index backfill", "a query"]] as const)
    it(`${what}, by ${by}`, async () => {
      const s = `kill:unarmed-${what.length}-${by.length}`;
      await inside(s, async (i, st) => {
        if (what === "a due row") await i.mutation(s, "t:putDue", { bad: false, in: 600_000 }, null, true);
        else st.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES ('backfill', '1')");
        st.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
        await st.storage.deleteAlarm();
      });
      await evictDurableObject(shardStub(s));
      const [before, after] = await inside(s, async (i, st) => {
        const none = await st.storage.getAlarm();
        if (by === "a query") await i.status(s);
        else await i.webSocketClose({ deserializeAttachment: () => null, close: () => undefined } as unknown as WebSocket, 1000, "");
        return [none, await st.storage.getAlarm()];
      });
      expect(before).toBeNull();
      expect(after! - Date.now()).toBeGreaterThan(what === "a due row" ? 500_000 : -5_000);
      expect(after!).toBeLessThanOrEqual(what === "a due row" ? Date.now() + 600_000 : alarmTime(Date.now()));
    });
});

it("due rows delivered before a task that dies are not charged, nor delivered again", { timeout: 60_000 }, async () => {
  const s = "kill:due-task";
  await schedule(s, []);
  const row = await inside(s, async (i) => ((await i.mutation(s, "t:putDue", { bad: false }, null, true)) as unknown as { value: string }).value);
  await inside(s, (_i, st) => void st.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES ('next_maint', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v"));
  maintDies.add(s);
  await until(s, "the turn after the dead one", () => delivered.has(row) && !maintDies.has(s) && turnsOf(s).at(-1)?.ended === true);
  expect(delivered.get(row)).toBe(1);
  expect((await look(s)).due).toEqual([]);
});

describe.concurrent("a suspect that is gone", { timeout: 60_000 }, () => {
  /** A suspect in its backoff, as a counted kill leaves it. Returns its row number. */
  const suspect = async (s: string, i: Shard, st: DurableObjectState, fn: string): Promise<number> => {
    await i.enqueueJob(s, { fn: `t:${fn}`, args: { s, n: 1 }, runAt: Date.now() + 3_600_000, jobId: id(1) } as never);
    const row = Number(st.storage.sql.exec("UPDATE _jobs SET last_error = 'JobKilled: x', attempts = 1 RETURNING id").one().id);
    (i as unknown as { jobKills: JobKills }).jobKills.save({ suspects: [[row, id(1)]] }); // not by the row alone: a turn may have found none and remember that
    return row;
  };
  const GONE: Record<string, (s: string, i: Shard, st: DurableObjectState) => unknown> = {
    "cancelled, its row deleted at once": (s, i) => i.cancelJob(s, id(1)),
    "cancelled, its row collected later": async (s, i, st) => {
      await i.cancelJob(s, id(1));
      expect(st.storage.sql.exec("SELECT state FROM _jobs").one().state).toBe("canceled");
      st.storage.sql.exec("UPDATE _jobs SET run_at = 1");
      (i as unknown as Inner).gcJobs(Date.now());
    },
    "run by an older runtime, which leaves the list as it is": (_s, _i, st) => st.storage.sql.exec("DELETE FROM _jobs WHERE job_id = ?", id(1)),
  };
  for (const [at, [how, go]] of Object.entries(GONE).entries()) {
    it(`${how}: a new job with its row number runs at once`, async () => {
      const s = `kill:gone-${at}`;
      await schedule(s, []);
      await inside(s, async (i, st) => {
        const row = await suspect(s, i, st, how.includes("at once") ? "gone" : "fine");
        await go(s, i, st);
        await i.enqueueJob(s, { fn: "t:fine", args: { s, n: 2 }, runAt: Date.now() + 3_600_000, jobId: id(2) } as never);
        expect(Number(st.storage.sql.exec("SELECT id FROM _jobs").one().id)).toBe(row);
        st.storage.sql.exec("UPDATE _jobs SET run_at = ?", Date.now());
        await st.storage.setAlarm(Date.now());
      });
      once(await until(s, "the new job", over, 10_000), [2]);
      expect(turnsOf(s).length).toBeLessThan(5);
    });
  }
  it("jobs on time after it pay no marker", async () => {
    const s = "kill:gone-free";
    await schedule(s, []);
    await inside(s, async (i, st) => {
      await suspect(s, i, st, "fine");
      await i.cancelJob(s, id(1));
    });
    await schedule(s, range(2, 62).map((n) => ["fine", n]));
    const x = await until(s, "all over", (y) => range(2, 62).every((n) => y.jobs[id(n)]?.state === "success"));
    once(x, range(2, 62));
    expect(x.marker).toBeNull();
    expect(markers.get(s)).toBeUndefined();
  });
});
