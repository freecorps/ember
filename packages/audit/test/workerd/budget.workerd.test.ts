/**
 * The audit fan-out against an exhausted budget, the way the platform exhausts it (catalog §12 row 3b, DD3, EE16;
 * measured on Cloudflare in docs/spikes/remote/catalog-r18.md): every Durable Object RPC of an invocation counts
 * against one cap, the queue consumer's claim and settle included, and the call past it and every later one fail with
 * the platform's error. Miniflare enforces no cap, so the runtime's test stand-in does (`readerLimits.standIn`), at 60
 * calls instead of 1,000 to keep the run short; the arithmetic is R18's.
 *
 * In the `global` layout a page lists with 1 call (R18's 34 at N = 32), so a page of P makes claim + write-ahead +
 * listing + P scheduling calls + end + settle = P + 5 calls. It is recorded while its end fits (P + 4 ≤ 60), so the run
 * settles at 56 = 60 − 4 (R18: 962 = 1,000 − 38); a page that runs out records nothing, its end and its settle being
 * refused like every later call, and its watchdog finds it open.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readerLimits } from "../../../runtime/src/directory-reader.ts";
import worker, { probes, withOrgShards } from "./budget-worker.ts";

const DAY = 86_400_000;
const CAP = 60;
const GM = "global:main";
const ARCHIVE = "@audit/lib:archive";
const ORGS = Array.from({ length: 400 }, (_, i) => `org:s${String(i).padStart(3, "0")}`);
const gm = () => env.SHARD.get(env.SHARD.idFromName(GM));

type Row = { attempt: number; page: number; good: number; bad: number; trying: boolean; running: boolean; cursor: string | null };
/** The fan-out's row, read from `global:main`'s storage. */
const row = () =>
  runInDurableObject(gm(), (_i, state) => {
    const r = state.storage.sql.exec(`SELECT attempt, page, good, bad, trying, running, cursor FROM "audit$fanout"`).toArray()[0] as Record<string, unknown> | undefined;
    return r ? ({ attempt: Number(r.attempt), page: Number(r.page), good: Number(r.good), bad: Number(r.bad), trying: !!r.trying, running: !!r.running, cursor: (r.cursor as string | null) ?? null } satisfies Row) : null;
  });
/** Sets `global:main`'s fan-out jobs in `states` due at `at` (a watchdog's 5 minutes, or a lease's end, gone by). */
const due = (states: string[], at = Date.now()) =>
  runInDurableObject(gm(), (_i, state) => {
    state.storage.sql.exec(`UPDATE _jobs SET run_at = ? WHERE fn = ? AND state IN (${states.map(() => "?").join(", ")})`, at, ARCHIVE, ...states);
  });

/**
 * Runs `global:main`'s alarm, then delivers each action job it handed over to the queue consumer as its own batch (one
 * invocation each, as R18's consumer ran them). The test counts the run, not the `org` shards' archives: the fan-out's
 * `enqueueJob` on each reaches one storage-less object (`withOrgShards`), an RPC counted like any other, rather than
 * 400 Shards each booting a SQLite database and committing every scheduling (most of the run, past the timeout on a
 * loaded CI runner).
 */
async function deliver(): Promise<number> {
  // The shard dispatches from its alarm, which may also fire by itself: wait (bounded) for what is due to be handed over.
  for (let i = 0; i < 50 && !probes.actions.some((m) => m.shard === GM); i++) {
    await runDurableObjectAlarm(gm());
    if (!probes.actions.some((m) => m.shard === GM)) await new Promise((r) => setTimeout(r, 20));
  }
  const mine = probes.actions.filter((m) => m.shard === GM);
  probes.actions = [];
  for (const msg of mine) {
    const message = { id: msg.jobId, body: msg, attempts: 1, timestamp: new Date(), ack() {}, retry() {} };
    await worker.queue!({ queue: "ember-actions", messages: [message] } as never, withOrgShards(env) as never, {} as never);
  }
  return mine.length;
}

const limits = { ...readerLimits };
beforeAll(async () => {
  // The 400 shards of the catalog, registered by `registerShard` itself, in one invocation of `global:main`: one
  // RPC and one commit. As 400 RPCs, each was its own event and its own SQLite commit, which workerd syncs to disk
  // (WAL, `synchronous` FULL): 400 fsyncs, nothing on a laptop, past the 20 s hook timeout on a loaded CI runner (#427).
  const at = await runInDurableObject(gm(), async (instance: { registerShard(shard: string): Promise<unknown> }, state) => {
    for (const s of ORGS) await instance.registerShard(s);
    return state.storage.sql.exec(`SELECT COUNT(*) AS n FROM _ember_shard_directory WHERE kind = 'org'`).one().n;
  });
  expect(at).toBe(ORGS.length);
});
afterAll(() => {
  Object.assign(readerLimits, limits);
});

describe("the audit fan-out against an exhausted budget (R18's behavior, under the stand-in)", () => {
  it("a page that runs out records nothing and its watchdog halves it; the run settles at the cap less the page's fixed calls; a continuation that runs again starts nothing", async () => {
    readerLimits.rpcs = CAP;
    readerLimits.standIn = true;
    // The daily cron, on a day in the past so its job is due now: this shard's own archive, then the fan-out's start.
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system"));
    const tick = await system.tick(Math.floor(Date.now() / DAY) * DAY - 2 * DAY + 3 * 3_600_000);
    expect(tick.dispatched.map((d) => d.name)).toEqual(["@audit/archive"]);
    expect(await deliver()).toBe(1);
    expect(await row()).toMatchObject({ attempt: 0, page: 1000, running: true, trying: false });

    const seen: Array<[number, number, number, number, boolean, string | null]> = [];
    /** One page: its continuation (or, after a page that ran out, its watchdog) made due and delivered. */
    const page = async () => {
      const before = (await row())!;
      if (before.trying) await due(["pending"]);
      expect(await deliver()).toBe(1);
      const r = (await row())!;
      seen.push([r.attempt, r.page, r.good, r.bad, r.trying, r.cursor]);
      return r;
    };
    for (let i = 0; i < 12; i++) await page();
    // [attempt, page, good, bad, trying, cursor] after each page.
    expect(seen).toEqual([
      // 1000 … 62 run out: each schedules 57 shards (claim, write-ahead and listing first), then its end is refused.
      [1, 1000, 0, 1001, true, null],
      [2, 500, 0, 1000, true, null],
      [3, 250, 0, 500, true, null],
      [4, 125, 0, 250, true, null],
      [5, 62, 0, 125, true, null],
      // 31 fits (36 calls): full, so the next grows to the midpoint; 46 and 54 fit; 58 runs out (its end is the 63rd).
      [6, 46, 31, 62, false, "s030"],
      [7, 54, 46, 62, false, "s076"],
      [8, 58, 54, 62, false, "s130"],
      [9, 58, 54, 62, true, "s130"],
      // 56: its end is the 60th call (recorded); its settle, the 61st, is refused. 57 runs out.
      [10, 57, 56, 58, false, "s186"],
      [11, 57, 56, 58, true, "s186"],
      [12, 56, 56, 57, false, "s242"],
    ]);
    // 7 failed pages (1000, 500, 250, 125, 62, 58, 57), within §9.6's bound of 10; settled at 56 = 60 − 4.

    // Every unsettled job (each page that ran out, and the pages of 56 whose settle was refused) comes back when its
    // lease ends, and the shard runs it itself: it follows an attempt that is no longer the latest, so it starts
    // nothing (the next page's continuation is the only one that runs).
    await due(["dispatched", "claimed"], 1);
    expect(await deliver()).toBe(1);
    expect((await row())!).toMatchObject({ attempt: 13, page: 56, good: 56, bad: 57, trying: false, cursor: "s298" });
    // The rest of the kind in pages of 56, then its short last page (45): the run ends.
    await page();
    await page();
    expect(seen.slice(-2)).toEqual([
      [14, 56, 56, 57, false, "s354"],
      [15, 56, 56, 57, false, null],
    ]);
    expect((await row())!).toMatchObject({ running: false, trying: false });
    // Every `org` shard had its archive scheduled at least once, and nothing else was. Pages that ran out had already
    // scheduled some shards, and the retry schedules them again: the set, not the count, is what the run guarantees.
    expect([...new Set(probes.orgJobs)].sort()).toEqual(ORGS);
  });
});
