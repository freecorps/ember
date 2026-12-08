// The archive cron's resumable fan-out (#218 slice 3b, docs/design/catalog.md §9.6, W8, CR7, DD3, EE16): the page
// size steps (pure), then the component over the real engine: own shard first, one page per continuation with the
// cursor in a row, the attempt recorded before the page, halving only on a budget failure, growth within a run,
// resumption from the stored cursor, every shard archived by each daily run, the weekly probe.
import { anyComponents, defineApp, defineSchema, defineTable, defineTriggers, mutationGeneric, SYSTEM_AUTH, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, test } from "vitest";
import { audit, auditTriggers, type AuditInstallConfig } from "../src/index.ts";
import { afterBudgetFailure, afterSuccess, FANOUT_MAX_PAGE, FANOUT_NO_BAD, FANOUT_WATCHDOG_MS, isBudgetError, probed, type PageSize } from "../src/fanout.ts";
import { memoryBucket } from "./fakes.ts";

const DAY = 86_400_000;

describe("the page size (pure)", () => {
  const start: PageSize = { page: FANOUT_MAX_PAGE, good: 0, bad: FANOUT_NO_BAD };
  /** Full pages against a budget that fits `fits` shards, until `pages` succeeded in a row; the failures and the end state. */
  const converge = (s: PageSize, fits: number, pages = 40) => {
    let failures = 0;
    const tried: number[] = [];
    for (let ok = 0; ok < pages; ) {
      tried.push(s.page);
      if (s.page <= fits) {
        s = afterSuccess(s);
        ok++;
      } else {
        s = afterBudgetFailure(s);
        failures++;
        ok = 0;
      }
    }
    return { s, failures, tried };
  };

  test("R18's measured run (a page fits while page + 38 ≤ 1,000): 1000, 968, 964 and 963 fail, it settles at 962", () => {
    // docs/spikes/remote/catalog-r18.md: the platform's 1,000 Durable Object RPCs per invocation, less the queue
    // consumer's claim and settle, the write-ahead, the 34 listing calls at N = 32 and the end mutation.
    const { s, failures, tried } = converge(start, 962);
    expect(failures).toBe(4);
    expect(tried.slice(0, 11)).toEqual([1000, 500, 750, 875, 937, 968, 952, 960, 964, 962, 963]);
    expect(s).toEqual({ page: 962, good: 962, bad: 963 });
  });

  test("a budget that fits 14 (§9.6's original Free example, before R18): 1000, 500, 250, 125, 62, 31 and 15 fail, 7, 11, 13 and 14 fit", () => {
    const { s, failures, tried } = converge(start, 14);
    expect(failures).toBe(7);
    expect(tried.slice(0, 11)).toEqual([1000, 500, 250, 125, 62, 31, 15, 7, 11, 13, 14]);
    expect(s).toEqual({ page: 14, good: 14, bad: 15 });
  });

  test("any budget from 1 to 1000: at most ⌈log₂ 1000⌉ = 10 failed pages, then the page is the budget", () => {
    for (let fits = 1; fits <= 1000; fits++) {
      const { s, failures } = converge(start, fits);
      expect(failures).toBeLessThanOrEqual(10);
      expect(s.page).toBe(fits);
    }
  });

  test("the weekly probe costs at most ⌈log₂(30 − 14)⌉ = 4 failed pages at L = 14; a plan upgrade regrows within 7 probes", () => {
    const settled = converge(start, 14).s;
    const probe = converge(probed(settled), 14);
    expect(probe.failures).toBeLessThanOrEqual(4);
    expect(probe.s.page).toBe(14);
    let s = settled;
    let weeks = 0;
    while (s.page < FANOUT_MAX_PAGE) {
      s = converge(probed(s), 100_000).s;
      weeks++;
    }
    expect(weeks).toBe(7);
    expect(s).toEqual({ page: 1000, good: 1000, bad: FANOUT_NO_BAD });
  });

  test("a stale `good` (a plan downgrade) is dropped, and a page of 1 that runs out stays at 1", () => {
    expect(afterBudgetFailure({ page: 14, good: 14, bad: 15 })).toEqual({ page: 7, good: 0, bad: 14 });
    expect(afterBudgetFailure({ page: 1, good: 0, bad: 2 })).toEqual({ page: 1, good: 0, bad: 1 });
  });

  test("budget errors: the reader's `reason: \"subrequests\"` and the platform's message, not an outage", () => {
    expect(isBudgetError(Object.assign(new Error("x"), { code: "Unavailable", data: { reason: "subrequests" } }))).toBe(true);
    // The platform's two per-invocation caps, as Cloudflare words them (R18, docs/spikes/remote/catalog-r18.md).
    expect(isBudgetError(new Error("Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits"))).toBe(true);
    expect(isBudgetError(new Error("Too many API requests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits"))).toBe(true);
    expect(isBudgetError(Object.assign(new Error("x"), { code: "Unavailable", data: { reason: "directory" } }))).toBe(false);
    expect(isBudgetError(new Error("boom"))).toBe(false);
  });
});

const schema = defineSchema({ tables: { users: defineTable({ name: v.string() }) } });
const triggers = defineTriggers({ ...auditTriggers(anyComponents.audit, { tables: { users: {} } }) });
const modules = { users: { create: mutationGeneric({ args: { name: v.string() }, handler: (ctx: any, a: { name: string }) => ctx.db.insert("users", a) }) } };
const SHARDS = Array.from({ length: 20 }, (_, i) => `org:s${String(i).padStart(2, "0")}`);

type FanState = { kind: string; cursor: string | null; page: number; good: number; bad: number; attempt: number; trying: boolean; running: boolean; lap: number; probedAt: number; watchdog: boolean };

function setup(config: AuditInstallConfig = { retainDays: 1, shardKinds: ["org"] }) {
  const bucket = memoryBucket();
  /** Archive runs scheduled per shard (the fan-out's scheduling calls). */
  const runs = new Map<string, number>();
  let onShardScheduled: ((shard: string) => void) | null = null;
  const t = emberTest({
    schema,
    modules,
    app: defineApp().use(audit, { config }),
    triggers,
    env: { EMBER_FILES: bucket },
    onSchedule: (j) => {
      if (j.fn !== "@audit/lib:archive" || Object.keys((j.args ?? {}) as object).length) return;
      runs.set(j.shard, (runs.get(j.shard) ?? 0) + 1);
      onShardScheduled?.(j.shard);
    },
  });
  const internal = (name: string, args: unknown = {}) => (t as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, "global:main");
  const state = () => t.engine("global:main").runQuery("@audit/lib:fanState", {}, SYSTEM_AUTH).value as FanState | null;
  /** Direct engine calls: the harness does not queue their jobs (a page that dies right after its write-ahead). */
  const direct = (name: string, args: unknown = {}) => t.engine("global:main").runMutation(`@audit/lib:${name}`, args, SYSTEM_AUTH).value;
  const seed = async () => {
    for (const s of [...SHARDS, "global:main"]) await t.mutation(unsafeRef<"mutation">("users:create"), { name: s }, { shard: s });
  };
  const leftIn = (shard: string) => t.engine(shard).runQuery("@audit/dashboard:stats", {}, SYSTEM_AUTH).value as unknown;
  const cron = () => internal("archive", { fanOut: true });
  const day = async () => {
    runs.clear();
    await seed();
    await t.advance(2 * DAY);
    const own = await cron();
    await t.finishScheduled();
    return own;
  };
  return { t, bucket, runs, internal, state, direct, cron, day, seed, leftIn, onScheduled: (f: ((shard: string) => void) | null) => (onShardScheduled = f) };
}

const allOnce = (runs: Map<string, number>) => SHARDS.every((s) => runs.get(s) === 1);

describe("the fan-out over the real engine", () => {
  test("the cron's shard is archived first; a listing that fails keeps the cursor and the size; the next run fans out to every shard once", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    f.t.directory.failNext(1);
    expect(await f.cron()).toMatchObject({ deleted: 1, shards: 0 });
    await f.t.finishScheduled();
    expect(f.state()).toMatchObject({ kind: "org", cursor: null, page: 1000, running: false, trying: false, attempt: 1, watchdog: false });
    expect(f.runs.size).toBe(0);
    await f.cron();
    await f.t.finishScheduled();
    expect(allOnce(f.runs)).toBe(true);
    expect(f.runs.has("global:main")).toBe(false);
    for (const s of SHARDS) expect(f.leftIn(s)).toMatchObject({ rows: 0 });
    expect(f.state()).toMatchObject({ cursor: null, running: false, trying: false });
  });

  test("the reader's budget error halves the page and runs the next one at once; full pages grow it back; every shard scheduled once", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    f.t.directory.failNext(7, "subrequests");
    const before = f.t.now();
    await f.cron();
    await f.t.finishScheduled();
    // No watchdog waited for: each failure was recorded by the end mutation.
    expect(f.t.now() - before).toBeLessThan(FANOUT_WATCHDOG_MS);
    // 1000 … 15 failed, 7 (full) → 11 (full) → the last 2 shards (short: the size is kept), 10 attempts.
    expect(f.state()).toMatchObject({ page: 13, good: 11, bad: 15, attempt: 10, running: false, cursor: null, watchdog: false });
    expect(allOnce(f.runs)).toBe(true);
    for (const s of SHARDS) expect(f.leftIn(s)).toMatchObject({ rows: 0 });
  });

  test("an outage mid-kind keeps cursor and size; the next daily run resumes from the cursor and goes round, archiving every shard", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    f.t.directory.failNext(7, "subrequests");
    await f.cron();
    await f.t.finishScheduled();
    // Day 2: pages of 13; the second page's listing fails with `reason: "directory"`.
    f.onScheduled((s) => {
      if (s === "org:s12") f.t.directory.failNext(1);
    });
    await f.day();
    f.onScheduled(null);
    expect(f.state()).toMatchObject({ cursor: "s12", page: 14, good: 13, bad: 15, running: false, trying: false });
    expect(SHARDS.slice(0, 13).every((s) => f.runs.get(s) === 1) && SHARDS.slice(13).every((s) => !f.runs.has(s))).toBe(true);
    // Day 3: from s12's successor to the end, then round once more from the start.
    await f.day();
    expect(SHARDS.every((s) => (f.runs.get(s) ?? 0) >= 1)).toBe(true);
    for (const s of SHARDS) expect(f.leftIn(s)).toMatchObject({ rows: 0 });
    expect(f.state()).toMatchObject({ cursor: null, running: false, lap: 1 });
    // Day 4: a run that starts at the beginning goes round once.
    await f.day();
    expect(allOnce(f.runs)).toBe(true);
  });

  test("an attempt found open (the page died after its write-ahead) is a budget failure; a late end of it changes nothing", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    expect(f.direct("fanBegin")).toBe("started");
    expect(f.direct("fanStart")).toMatchObject({ attempt: 1, page: 1000 });
    expect(f.state()).toMatchObject({ trying: true, attempt: 1, watchdog: true });
    // The watchdog continuation fires.
    expect(await f.internal("archive", { page: true })).toEqual({ shards: 20 });
    const after = f.state();
    // 1000 ran out (bad 1000), so 500; its page listed 20 shards (short): the size is kept.
    expect(after).toMatchObject({ page: 500, good: 0, bad: 1000, attempt: 2, trying: false, running: false });
    expect(f.direct("fanEnd", { attempt: 1, outcome: "ok", next: "s05", full: true })).toBe(false);
    expect(f.direct("fanEnd", { attempt: 2, outcome: "budget" })).toBe(false);
    expect(f.state()).toEqual(after);
  });

  test("a continuation that runs again after its page ended (an unsettled job's lease, R18) starts no page and no second chain", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    expect(f.direct("fanBegin")).toBe("started");
    const db = (f.t.engine("global:main") as unknown as { driver: { exec(q: string, ...p: unknown[]): unknown } }).driver;
    db.exec(`UPDATE "audit$fanout" SET page = 5, good = 5, bad = 6`);
    // fanBegin's continuation runs attempt 1 (a full page of 5), whose end schedules the continuation after 1.
    expect(await f.internal("archive", { page: true, after: 0 })).toEqual({ shards: 5 });
    expect(f.state()).toMatchObject({ attempt: 1, trying: false, cursor: "s04", page: 5 });
    // The same job again (its settle was refused): it follows attempt 0, and attempt 1 has started since.
    expect(await f.internal("archive", { page: true, after: 0 })).toEqual({ shards: 0 });
    expect(f.state()).toMatchObject({ attempt: 1, trying: false, cursor: "s04" });
    // Attempt 2 is in flight; attempt 1's continuation runs again: the page in flight is not taken for a failure.
    expect(f.direct("fanStart", { after: 1 })).toMatchObject({ attempt: 2, page: 5 });
    expect(await f.internal("archive", { page: true, after: 1 })).toEqual({ shards: 0 });
    expect(f.state()).toMatchObject({ attempt: 2, trying: true, page: 5, good: 5, bad: 6, watchdog: true });
    // Its watchdog (after 2) still finds it open: a budget failure, so attempt 3 lists 2; and a continuation scheduled
    // before `after` existed still runs.
    expect(await f.internal("archive", { page: true, after: 2 })).toEqual({ shards: 2 });
    expect(f.state()).toMatchObject({ attempt: 3, trying: false, page: 3, good: 2, bad: 5 });
    expect(await f.internal("archive", { page: true })).toEqual({ shards: 3 });
    expect(f.state()).toMatchObject({ attempt: 4 });
  });

  test("a page of 1 that runs out (recorded, or found open) waits for the next daily run instead of retrying", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    // 1000, 500, 250, 125, 62, 31, 15, 7, 3 and 1 run out.
    f.t.directory.failNext(10, "subrequests");
    await f.cron();
    expect(await f.t.finishScheduled()).toBeLessThan(20);
    expect(f.state()).toMatchObject({ page: 1, good: 0, bad: 1, attempt: 10, running: false, trying: false, watchdog: false });
    expect(f.runs.size).toBe(0);
    // An attempt of size 1 found open (it died) stops the run the same way.
    expect(f.direct("fanBegin")).toBe("started");
    expect(f.direct("fanStart")).toMatchObject({ attempt: 11, page: 1 });
    expect(await f.internal("archive", { page: true })).toEqual({ shards: 0 });
    expect(f.state()).toMatchObject({ page: 1, running: false, trying: false, watchdog: false });
    // The next daily run fans out again, in pages of 1, and archives every shard.
    await f.day();
    expect(allOnce(f.runs)).toBe(true);
  });

  test("a page whose kind the config no longer lists (a deploy mid-run) restarts the run from the first kind, once round", async () => {
    const f = setup();
    await f.seed();
    expect(f.direct("fanBegin")).toBe("started");
    expect(f.direct("fanStart")).toMatchObject({ attempt: 1, kind: "org" });
    // Stage the row a deploy that dropped its kind leaves behind (emberTest cannot change the config mid-run).
    const db = (f.t.engine("global:main") as unknown as { driver: { exec(q: string, ...p: unknown[]): unknown } }).driver;
    db.exec(`UPDATE "audit$fanout" SET kind = ?`, "team");
    expect(f.state()).toMatchObject({ kind: "team", lap: 1 });
    expect(f.direct("fanEnd", { attempt: 1, outcome: "ok", next: "s05", full: true })).toBe(true);
    // Not the dropped kind's cursor: the first listed kind from its start, going round once.
    expect(f.state()).toMatchObject({ kind: "org", cursor: null, lap: 1, running: true, trying: false });
  });

  test("a kind listed twice is walked once: the run ends, and the kind after it is archived too (CodeRabbit r4834972388)", async () => {
    const f = setup({ retainDays: 1, shardKinds: ["org", "org", "team"] });
    await f.seed();
    for (const s of ["team:a", "team:b"]) await f.t.mutation(unsafeRef<"mutation">("users:create"), { name: s }, { shard: s });
    await f.t.advance(2 * DAY);
    await f.cron();
    // A chain that never ends would hit the harness's bound instead of draining.
    await f.t.finishScheduled();
    expect(allOnce(f.runs)).toBe(true);
    expect(f.runs.get("team:a")).toBe(1);
    expect(f.runs.get("team:b")).toBe(1);
    expect(f.state()).toMatchObject({ kind: "org", cursor: null, running: false, trying: false });
  });

  test("a second daily run while one is live starts no second chain", async () => {
    const f = setup();
    expect(f.direct("fanBegin")).toBe("started");
    expect(f.direct("fanBegin")).toBe("running");
    await f.t.advance(2 * 60 * 60_000);
    // Silent for an hour: no live continuation, so the run starts again.
    expect(f.direct("fanBegin")).toBe("started");
  });

  test("across runs the page is kept, `bad` doubles only once a week, and a probe regrows the page", async () => {
    const f = setup();
    await f.seed();
    await f.t.advance(2 * DAY);
    f.t.directory.failNext(7, "subrequests");
    await f.cron();
    await f.t.finishScheduled();
    const created = f.state()!.probedAt;
    expect(f.state()).toMatchObject({ page: 13, good: 11, bad: 15 });
    // Day 2 (2 days later): pages of 13 and 7: one full page, good 13, page 14; no probe.
    await f.day();
    expect(f.state()).toMatchObject({ page: 14, good: 13, bad: 15, probedAt: created });
    await f.day();
    expect(f.state()).toMatchObject({ page: 14, good: 14, bad: 15, probedAt: created });
    // A week after the row was made: `bad` doubles once, and the run's full page grows the next one.
    await f.t.advance(DAY);
    await f.day();
    expect(f.state()!.probedAt).toBeGreaterThan(created);
    expect(f.state()).toMatchObject({ page: 22, good: 14, bad: 30 });
    expect(allOnce(f.runs)).toBe(true);
    const probedAt = f.state()!.probedAt;
    await f.day();
    expect(f.state()).toMatchObject({ bad: 30, probedAt });
  });
});
