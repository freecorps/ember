// `action({ atMostOnce: true })` (#1042, contracts.md "At most once"): a scheduled run that began never begins again,
// wherever it was lost, and one that has not begun still runs. Stored times are moved, never waited for.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { ActionJobMessage } from "../src/config.ts";
import type { Shard } from "../src/index.ts";
import { BEGAN_ONCE } from "../src/killed-jobs.ts";
import { shardStub, SOON } from "./helpers.ts";
import worker, { probes } from "./worker.ts";

type Row = { state: string; attempts: number; last_error: string | null };
const inside = <R>(s: string, f: (i: Shard, sql: SqlStorage) => R | Promise<R>) => runInDurableObject(shardStub(s) as never, (i, st) => f(i as unknown as Shard, st.storage.sql)) as Promise<R>;
const row = (s: string) => inside(s, (_, sql) => sql.exec("SELECT state, attempts, last_error FROM _jobs").one() as unknown as Row);
/** (The platform may run the alarm by itself at that very moment: its turn ends the job then.) */
const ends = (s: string, r: object) => vi.waitFor(async () => expect(await row(s)).toMatchObject(r), SOON);
const runs = (s: string) => probes.ran.get(s) ?? 0;

/** Schedules one job of `fn` on the shard `s`, whose label is the shard's name, and takes its Queue message. */
async function sent(s: string, args: object = {}, fn = "actions:once"): Promise<ActionJobMessage> {
  await shardStub(s).enqueueJob(s, { fn, args: { label: s, ...args }, kind: "action" });
  return next(s);
}
async function next(s: string): Promise<ActionJobMessage> {
  await vi.waitFor(() => expect(probes.actions.map((m) => m.shard)).toContain(s), SOON);
  const m = probes.actions.find((x) => x.shard === s)!;
  probes.actions = probes.actions.filter((x) => x.shard !== s);
  return m;
}
const deliver = async (body: ActionJobMessage, e: unknown = env) =>
  void (await worker.queue({ queue: "ember-actions", messages: [{ id: "1", body, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }] } as never, e as never, {} as never));
/** The env of a consumer whose calls of these names are answered here (`go` makes the call). */
const consumer = (answers: Record<string, (go: () => Promise<unknown>) => Promise<unknown>>) => ({
  ...env,
  SHARD: {
    idFromName: (n: string) => env.SHARD.idFromName(n),
    get: (id: DurableObjectId) =>
      new Proxy(env.SHARD.get(id) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>, {
        get: (t, k) => (typeof k === "string" && Object.hasOwn(answers, k) ? (...a: unknown[]) => answers[k]!(() => t[k]!(...a)) : Reflect.get(t, k)),
      }),
  },
});
const beginning = (answer: (go: () => Promise<unknown>) => Promise<unknown>) => consumer({ beginActionJob: answer });
/** As a consumer that claims the job, and says that it begins the run on its own. */
const claim = async (s: string, m: ActionJobMessage) => (await shardStub(s).claimActionJobs(s, [m.jobId], true))[0]!;
const begin = (s: string, m: ActionJobMessage, leaseUntil: number) => shardStub(s).beginActionJob(s, m.jobId, leaseUntil);
/** As one of the runtime before that. */
const claimOld = async (s: string, m: ActionJobMessage) => (await shardStub(s).claimActionJobs(s, [m.jobId]))[0]!;
/** The time in the job's row (its lease, or when a lost run is given back) goes by, and the alarm runs. */
const over = (s: string) =>
  inside(s, async (i, sql) => {
    sql.exec("UPDATE _jobs SET run_at = 1 WHERE state IN ('dispatched', 'claimed', 'running', 'pending')");
    await i.alarm();
  });

describe("action({ atMostOnce: true })", () => {
  it("one that throws in the Queue's consumer is failed, not tried again", async () => {
    const s = "once:throws";
    await deliver(await sent(s, { fails: true }));
    await ends(s, { state: "failed", attempts: 1, last_error: expect.stringContaining("failed after its effect") });
    await over(s);
    expect(runs(s)).toBe(1);
  });

  it("one whose consumer began it and never reported is failed when its lease runs out, and not run", async () => {
    const s = "once:lost";
    const m = await sent(s);
    const c = await claim(s, m);
    expect(c).toMatchObject({ run: true, begin: true });
    // By another claim's lease it does not begin.
    expect(await begin(s, m, c.leaseUntil! + 1)).toEqual({ run: false });
    expect(await row(s)).toMatchObject({ state: "claimed" });
    const run = await begin(s, m, c.leaseUntil!);
    expect(run.leaseUntil).toBeGreaterThan(c.leaseUntil!);
    // The mark in its row is no error of the job.
    expect(await inside(s, (i) => (i as unknown as { scheduledJob(id: string): object }).scheduledJob(m.jobId))).not.toHaveProperty("lastError");
    expect((await shardStub(s).inspect()).jobs).toMatchObject([{ state: "running", last_error: null }]);
    // Also where the version of the app that ends it has the option no more.
    await inside(s, (_, sql) => void sql.exec("UPDATE _jobs SET fn = 'actions:count'"));
    await over(s);
    await ends(s, { state: "failed", attempts: 1, last_error: expect.stringMatching(/^JobLost: /) });
    expect(runs(s)).toBe(0);
  });

  it("one whose consumer claimed it and died before it began still runs, in the shard and only there", async () => {
    const s = "once:claimed";
    const m = await sent(s);
    const c = await claim(s, m);
    await over(s);
    await ends(s, { state: "success", last_error: null });
    // The consumer was only slow.
    expect(await begin(s, m, c.leaseUntil!)).toEqual({ run: false });
    expect(runs(s)).toBe(1);
  });

  it("a consumer whose claim is over as it begins does not run it", async () => {
    const s = "once:late";
    const m = await sent(s);
    await deliver(m, beginning(async (go) => (await over(s), go())));
    await ends(s, { state: "success" });
    expect(runs(s)).toBe(1);
  });

  it("one whose begin has no answer is not run: failed if it had reached the shard, run there if not", async () => {
    const none = "once:no-answer";
    await deliver(await sent(none), beginning(async (go) => (await go(), Promise.reject(new Error("Network connection lost.")))));
    expect(await row(none)).toMatchObject({ state: "running" });
    await over(none);
    await ends(none, { state: "failed", last_error: expect.stringMatching(/^JobLost: /) });
    expect(runs(none)).toBe(0);
    const never = "once:no-begin";
    await deliver(await sent(never), beginning(() => Promise.reject(new Error("Network connection lost."))));
    await ends(never, { state: "success" });
    expect(runs(never)).toBe(1);
  });

  it("one that fails before its handler has not begun: it is tried again", async () => {
    const s = "once:gone";
    // The consumer's version of the app does not have it yet.
    await deliver({ ...(await sent(s)), fn: "actions:gone" });
    expect(await row(s)).toMatchObject({ attempts: 1, last_error: expect.stringMatching(/^FunctionNotFound: /) });
    await deliver(await next(s));
    await ends(s, { state: "success", attempts: 2 });
    expect(runs(s)).toBe(1);
  });

  it("for a consumer of the runtime before, it begins with the claim: lost, reported or given back", async () => {
    const lost = "once:old-lost";
    expect(await claimOld(lost, await sent(lost))).toMatchObject({ run: true });
    await over(lost);
    await ends(lost, { state: "failed", last_error: expect.stringMatching(/^JobLost: /) });
    const done = "once:old-done";
    const m = await sent(done);
    await claimOld(done, m);
    await shardStub(done).settleActionJob(done, m.jobId, null);
    await ends(done, { state: "success", last_error: null });
    const back = "once:old-back";
    const b = await sent(back);
    const { leaseUntil } = await claimOld(back, b);
    const given = await inside(back, async (i, sql) => {
      await i.settleActionJobs(back, [{ jobId: b.jobId, released: true, leaseUntil: leaseUntil! }]);
      return sql.exec("SELECT state, last_error FROM _jobs").one();
    });
    expect(given).toEqual({ state: "claimed", last_error: null });
    await ends(back, { state: "success" });
    expect([runs(lost), runs(done), runs(back)]).toEqual([0, 0, 1]);
  });

  it("without the option, a claim that is lost runs it again in the shard", async () => {
    const s = "once:not";
    expect(await claim(s, await sent(s, {}, "actions:count"))).toMatchObject({ run: true, begin: false });
    await over(s);
    await ends(s, { state: "success" });
    expect(runs(s)).toBe(1);
  });

  it("one that no consumer took has not begun: the shard runs it, once, also when it throws", async () => {
    const s = "once:untaken";
    const m = await sent(s, { fails: true });
    await over(s);
    await ends(s, { state: "failed", attempts: 1, last_error: expect.stringContaining("failed after its effect") });
    // Its message comes late, and the alarm again.
    await deliver(m);
    await over(s);
    expect(runs(s)).toBe(1);
  });

  it("one that its consumer gives back unstarted has not begun: the shard runs it", async () => {
    const s = "once:released";
    const m = await sent(s);
    const c = await claim(s, m);
    await shardStub(s).settleActionJobs(s, [{ jobId: m.jobId, released: true, leaseUntil: c.leaseUntil! }]);
    await ends(s, { state: "success" });
    expect(runs(s)).toBe(1);
  });

  it("one that the shard was about to run when it died has not begun: it runs", async () => {
    const s = "once:loading";
    await sent(s);
    // As a module so big that the shard is out of memory while it loads, with the row saved.
    await inside(s, (i) => {
      const x = i as unknown as { ctx: DurableObjectState; actionRunner(): unknown };
      x.actionRunner = () => ({ run: async () => (await x.ctx.storage.sync(), x.ctx.abort("killed by the test")) });
    });
    await over(s).catch(() => undefined);
    await vi.waitFor(async () => {
      await over(s);
      expect(await row(s)).toMatchObject({ state: "success", attempts: 2 });
    }, SOON);
    expect(runs(s)).toBe(1);
  });

  it("the alarm still comes for a job that is due before the run's lease", async () => {
    const s = "once:alarm";
    const m = await sent(s);
    const c = await claim(s, m);
    await shardStub(s).enqueueJob(s, { fn: "actions:count", args: { label: s }, kind: "action", runAt: Date.now() + 60_000 });
    const { next, at } = await inside(s, async (i, sql) => {
      const x = i as unknown as { nextJobAt: number | null | undefined; armAlarm(): void };
      x.armAlarm();
      await i.beginActionJob(s, m.jobId, c.leaseUntil!);
      return { next: x.nextJobAt, at: sql.exec("SELECT MIN(run_at) AS t FROM _jobs WHERE state IN ('pending', 'claimed', 'running', 'dispatched')").one().t };
    });
    expect(next ?? at).toBe(at);
  });

  it("one whose lease may not fit in what is left of the consumer's 15 minutes is left to the shard", async () => {
    // The claim takes `waited` to reach the shard, by a clock that nothing else moves.
    const after = async (s: string, waited: number, leaseMs: number) => {
      const m = await sent(s);
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      let began = false;
      const e = consumer({
        claimActionJobs: async (go) => {
          now += waited;
          return ((await go()) as Array<{ leaseUntil: number }>).map((c) => ({ ...c, leaseMs, leaseUntil: now + leaseMs }));
        },
        beginActionJob: async () => ((began = true), { run: false }),
      });
      await deliver(m, e).finally(() => clock.mockRestore());
      return began;
    };
    const min = 60_000;
    expect(await after("once:fits", 2 * min, 12 * min)).toBe(true);
    expect(await after("once:cut", 4 * min, 12 * min)).toBe(false);
    // One that never fits is started where it did not wait.
    expect(await after("once:long", 0, 20 * min)).toBe(true);
    expect(await after("once:long-cut", min, 20 * min)).toBe(false);
  });

  it("the shard starts none that may not end before its alarm does: the next alarm runs it", async () => {
    const s = "once:turn";
    for (let k = 0; k < 4; k++) await shardStub(s).enqueueJob(s, { fn: "actions:once", args: { label: s }, kind: "action" });
    await vi.waitFor(async () => expect(await inside(s, (_, sql) => sql.exec("SELECT state FROM _jobs").toArray().map((r) => r.state))).toEqual(Array(4).fill("dispatched")), SOON);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    // Each takes 4 minutes, of a lease of 5: they begin at 0, 4 and 8, and the fourth would at 12.
    probes.during.set(s, () => void (now += 4 * 60_000));
    try {
      expect(await inside(s, async (i, sql) => (sql.exec("UPDATE _jobs SET run_at = 1"), await i.alarm(), runs(s)))).toBe(3);
    } finally {
      clock.mockRestore();
      probes.during.delete(s);
    }
    await vi.waitFor(async () => {
      await over(s);
      expect(await inside(s, (_, sql) => sql.exec("SELECT state FROM _jobs").toArray().map((r) => r.state))).toEqual(Array(4).fill("success"));
    }, SOON);
    expect(runs(s)).toBe(4);
  });

  it("one that is no longer this run's as its handler is next does not run, and is not charged", async () => {
    const s = "once:refused";
    await sent(s);
    await inside(s, (i, sql) => {
      const x = i as unknown as { actionRunner(): { run(...a: unknown[]): Promise<unknown> } };
      const runner = x.actionRunner.bind(i);
      x.actionRunner = () => {
        x.actionRunner = runner;
        return { run: (...a) => (sql.exec("UPDATE _jobs SET state = 'claimed', run_at = 1"), runner().run(...a)) };
      };
    });
    await vi.waitFor(async () => {
      await over(s);
      expect(await row(s)).toMatchObject({ state: "success", attempts: 1 });
    }, SOON);
    expect(runs(s)).toBe(1);
  });

  it("one that kills the shard it runs in, at once, is failed at the first loss", async () => {
    const s = "once:killed";
    await sent(s);
    const state = await inside(s, (i) => (i as unknown as { ctx: DurableObjectState }).ctx);
    probes.during.set(s, () => state.abort("killed by the test"));
    await over(s).catch(() => undefined);
    await vi.waitFor(() => expect(runs(s)).toBeGreaterThan(0), SOON);
    probes.during.delete(s);
    await over(s);
    await ends(s, { state: "failed", last_error: expect.stringMatching(/^JobLost: /) });
    expect(runs(s)).toBe(1);
  });

  it("one that this instance still loads or runs after 5 minutes is waited for", async () => {
    for (const mark of [null, BEGAN_ONCE]) {
      const s = `once:slow${mark ? "" : "-load"}`;
      await sent(s);
      const at = await inside(s, async (i, sql) => {
        sql.exec("UPDATE _jobs SET state = 'running', run_at = 1, last_error = ?", mark);
        const x = i as unknown as { runningHere: Set<number>; giveBackLostActions(): void };
        x.runningHere.add(sql.exec("SELECT id FROM _jobs").one().id as number);
        x.giveBackLostActions();
        return sql.exec("SELECT run_at FROM _jobs").one().run_at as number;
      });
      expect(await row(s)).toMatchObject({ state: "running", attempts: 0 });
      expect(at).toBeGreaterThan(Date.now() + 60_000);
    }
  });
});
