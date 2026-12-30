// `action({ atMostOnce: true })` (#1042, contracts.md "At most once"): a scheduled run that began never begins again,
// wherever it was lost, and one that has not begun still runs. Stored times are moved, never waited for.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { ActionJobMessage } from "../src/config.ts";
import type { Shard } from "../src/index.ts";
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
  await vi.waitFor(() => expect(probes.actions.map((m) => m.shard)).toContain(s), SOON);
  const m = probes.actions.find((x) => x.shard === s)!;
  probes.actions = probes.actions.filter((x) => x.shard !== s);
  return m;
}
const deliver = async (body: ActionJobMessage) =>
  void (await worker.queue({ queue: "ember-actions", messages: [{ id: "1", body, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }] } as never, env as never, {} as never));
const claim = (s: string, m: ActionJobMessage) => shardStub(s).claimActionJobs(s, [m.jobId]);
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

  it("one whose consumer claimed it and never reported is failed when its lease runs out, and not run", async () => {
    const s = "once:lost";
    expect(await claim(s, await sent(s))).toMatchObject([{ run: true }]);
    await over(s);
    await ends(s, { state: "failed", attempts: 1, last_error: expect.stringMatching(/^JobLost: /) });
    expect(runs(s)).toBe(0);
  });

  it("without the option, the same loss runs it again in the shard", async () => {
    const s = "once:not";
    expect(await claim(s, await sent(s, {}, "actions:count"))).toMatchObject([{ run: true }]);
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
    const [c] = await claim(s, m);
    await shardStub(s).settleActionJobs(s, [{ jobId: m.jobId, released: true, leaseUntil: c!.leaseUntil! }]);
    await ends(s, { state: "success" });
    expect(runs(s)).toBe(1);
  });

  it("one that ran in the shard and was lost with it is failed at the first loss", async () => {
    const s = "once:killed";
    await sent(s);
    await inside(s, (_, sql) => void sql.exec("UPDATE _jobs SET state = 'running'"));
    await over(s);
    await ends(s, { state: "failed", last_error: expect.stringMatching(/^JobKilled: /) });
    expect(runs(s)).toBe(0);
  });

  it("one that this instance still runs after 5 minutes is waited for", async () => {
    const s = "once:slow";
    await sent(s);
    const at = await inside(s, async (i, sql) => {
      sql.exec("UPDATE _jobs SET state = 'running', run_at = 1");
      const x = i as unknown as { runningHere: Set<number>; giveBackLostActions(): void };
      x.runningHere.add(sql.exec("SELECT id FROM _jobs").one().id as number);
      x.giveBackLostActions();
      return sql.exec("SELECT run_at FROM _jobs").one().run_at as number;
    });
    expect(await row(s)).toMatchObject({ state: "running", attempts: 0 });
    expect(at).toBeGreaterThan(Date.now() + 60_000);
  });
});
