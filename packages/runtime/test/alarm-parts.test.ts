// A part of the alarm's turn that throws is logged and tried again later, and the others go on (#927, src/alarm-parts.ts).
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALARM_PARTS, AlarmParts, MAX_WAIT_MS, type AlarmPart } from "../src/alarm-parts.ts";
import { byHand } from "./alarms.ts";
import { api, shardStub } from "./helpers.ts";

/** What these tests reach of a shard: any of its methods may be made to throw. */
type Inside = { alarm(): Promise<void>; parts: AlarmParts; storedAlarm: number | null; lastArmed: number | undefined } & Record<string, unknown>;
const FAULT = "planted fault";
const fault = (): never => {
  throw new Error(FAULT);
};
const waitsOf = (parts: AlarmParts) => (parts as unknown as { failed: Map<string, { times: number; until: number }> }).failed;

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (logged = vi.spyOn(console, "error").mockImplementation(() => undefined)));
afterEach(() => void vi.restoreAllMocks());

/** What `swap` put in the place of something, taken back when the test's shard is done with: the platform runs its alarms again then. */
let undo: Array<() => void> = [];
function swap(o: object, key: string, value: unknown): void {
  const was = Object.getOwnPropertyDescriptor(o, key);
  // (A value that the turn itself writes over, as a cached time, stays what the test says.)
  Object.defineProperty(o, key, { configurable: true, get: () => value, set: () => undefined });
  undo.push(() => (was ? Object.defineProperty(o, key, was) : delete (o as Record<string, unknown>)[key]));
}

/** `f` inside a new shard whose alarms only the test runs. */
async function inside<T>(f: (i: Inside, sql: SqlStorage, shard: string) => Promise<T>, before?: (shard: string) => Promise<unknown>): Promise<T> {
  const shard = `arm:${crypto.randomUUID()}`;
  expect((await api("mutation", { fn: "runs:add", args: { label: "first" }, shard })).status).toBe(200);
  const stub = shardStub(shard);
  return byHand(stub, async () => {
    await before?.(shard);
    return runInDurableObject(stub, async (i, { storage }) => {
      try {
        return await f(i as unknown as Inside, storage.sql, shard);
      } finally {
        for (const back of undo.reverse()) back();
        undo = [];
      }
    });
  });
}

/** The parts that ran well in one turn, in order; `run` of each goes through `plant`, which may throw. */
async function turn(i: Inside, plant: (part: AlarmPart) => void = () => undefined): Promise<AlarmPart[]> {
  const well: AlarmPart[] = [];
  const real = AlarmParts.prototype.run;
  i.parts.run = async function <T>(this: AlarmParts, part: AlarmPart, f: () => T | Promise<T>) {
    return real.call(this, part, async () => {
      plant(part);
      const r = await f();
      well.push(part);
      return r;
    }) as Promise<T | undefined>;
  };
  try {
    await i.alarm();
  } finally {
    delete (i.parts as Partial<AlarmParts>).run;
  }
  return well;
}

const label = (sql: SqlStorage, name: string) => sql.exec("SELECT state FROM _jobs WHERE args LIKE ?", `%${name}%`).toArray().map((r) => r.state);
/** A job of `jobs:record`, due since a moment ago. */
const dueJob = (name: string) => async (shard: string) => {
  await api("mutation", { fn: "jobs:schedule", args: { items: [{ delayMs: 3_600_000, label: name }] }, shard });
  await runInDurableObject(shardStub(shard), (_i, { storage }) => void storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE args LIKE ?", Date.now() - 1, `%${name}%`));
};
/** Whether the job ran: a job that succeeded leaves its row or not, by the app's retention, so its own document says it. */
const ran = async (shard: string) => ((await api("query", { fn: "runs:list", args: {}, shard })).body.value as Array<{ label: string }>).map((r) => r.label);

/** Which parts do not run without another, said again here: what `alarm-parts.ts` says is under test. */
const NOT_WITHOUT: Partial<Record<AlarmPart, AlarmPart[]>> = {
  kills: ["jobs", "authEvents", "urls", "suspects"],
  pull: ["jobs", "due", "authEvents", "urls", "suspects"],
  jobs: ["suspects"],
};

const meta = (sql: SqlStorage, k: string, v: string) => void sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES (?, ?)", k, v);
const long = () => 1;
/** Work of each part that is long overdue, as the arm reads it. (`kills`, `lost`, `jobs` and `suspects`: the jobs' own tests.) */
const OVERDUE: Array<[AlarmPart, (i: Inside, sql: SqlStorage) => void]> = [
  ["pull", (i) => (swap(i, "pullerMemo", { alarmAt: long }), swap(i, "pullLive", () => false))],
  ["backfill", (_i, sql) => meta(sql, "backfill", "1")],
  ["upgrade", (_i, sql) => meta(sql, "upgrade", "1")],
  ["due", (i) => swap(i.due as object, "candidates", () => [1])],
  ["authEvents", (i) => (swap(i, "cfg", { ...(i.cfg as object), auth: { appSync: {} } }), swap(i, "inboxAlarmAt", long))],
  ["urls", (i) => swap(i.urls as object, "due", long)],
  ["authCommands", (i) => (swap(i, "hasAuthCommands", () => true), swap(i, "nextCmdAt", 1))],
  ["maintenance", (_i, sql) => meta(sql, "next_maint", "1")],
  ["files", (i) => swap(i.files as object, "nextGcAt", long)],
  ["bodies", (i) => swap(i.blobs as object, "nextAt", () => [1])],
  ["cold", (i) => swap(i.cold as object, "nextAt", () => [1])],
  ["broadcast", (i) => (swap(i, "replicated", new Map([["t", 1]])), swap(i, "isReplicatedSource", true), swap(i, "publisher", { nextAt: long, committed: false, isBooted: false }))],
  ["gate", (i) => swap(i, "gateAlarmAt", long)],
  ["reports", (i) => swap(i, "reportAlarmAt", long)],
  ["registration", (i) => swap(i, "reregAt", long)],
  ["legacy", (i) => (swap(i, "isReplicatedSource", true), swap(i, "catalogMoved", true), swap(i, "legacyDeleteDue", true))],
  ["projections", (i) => swap(i.proj as object, "nextAt", long)],
  ["projectionPulls", (i) => swap(i.pulls as object, "nextAt", long)],
  ["indexes", (i) => swap(i.gidx as object, "nextAt", long)],
];

describe("a part that fails", () => {
  it.each(OVERDUE)("%s: overdue, it does not set the alarm again before its wait ends", async (part, plan) => {
    await inside(async (i, sql) => {
      plan(i, sql);
      const before = Date.now();
      await turn(i, (p) => (p === part ? fault() : undefined));
      const { until } = waitsOf(i.parts).get(part)!;
      expect(until - before).toBeGreaterThanOrEqual(1_000);
      expect(i.storedAlarm).toBe(until);
      waitsOf(i.parts).clear();
      (i.armAlarm as () => void)();
      expect(i.storedAlarm! - Date.now(), "and it is overdue: with no wait the alarm is due").toBeLessThan(500);
    });
  });

  it("one that catches its own error waits too", async () => {
    const own: Array<[AlarmPart, (i: Inside, sql: SqlStorage) => void, ((i: Inside) => Promise<void>)?]> = [
      ["backfill", (i, sql) => (meta(sql, "backfill", "1"), swap(i.engine as object, "backfillStep", fault))],
      ["authEvents", (i) => (swap(i, "cfg", { ...(i.cfg as object), auth: { appSync: {} } }), swap(i, "authAuditTurn", fault), swap(i, "inboxAlarmAt", long))],
      ["authEvents", (i) => (swap(i, "cfg", { ...(i.cfg as object), auth: { sessionEvents: {} } }), swap(i, "authAuditTurn", fault), swap(i, "sessionAlarmAt", long))],
      ["authCommands", (i) => (swap(i, "hasAuthCommands", () => true), swap(i, "nextCmdAt", 1), swap(i, "resolveAuthCommands", fault), swap(i, "sendAuthCommands", fault))],
      ["outbox", (i) => (swap(i, "hasExternal", true), swap(i, "outboxResendMs", fault)), (i) => (i.flushOutbox as () => Promise<void>)()],
      ["broadcast", (i) => swap(i, "driver", { exec: fault, transaction: fault }), (i) => (i.drainReplicated as () => Promise<void>)()],
    ];
    for (const [part, plan, run] of own) {
      await inside(async (i, sql) => {
        plan(i, sql);
        const before = Date.now();
        if (run) await run(i).catch(() => undefined);
        else await i.alarm();
        expect(waitsOf(i.parts).get(part)?.times, part).toBe(1);
        if (!run) expect(i.storedAlarm! - before, part).toBeGreaterThanOrEqual(1_000);
      });
    }
  });

  it("a backfill that waits does not hold an upgrade, nor the other way round", async () => {
    await inside(async (i, sql) => {
      meta(sql, "backfill", "1");
      meta(sql, "upgrade", "1");
      for (const part of ["backfill", "upgrade"]) {
        waitsOf(i.parts).clear();
        waitsOf(i.parts).set(part, { times: 7, until: Date.now() + 3_600_000 });
        (i.resetAlarmCache as () => void)();
        (i.armAlarm as () => void)();
        expect(i.storedAlarm! - Date.now(), part).toBeLessThan(500);
      }
      sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('backfill', 'upgrade')");
    });
  });

  it("a next time that cannot be read is asked for again, and the others keep theirs", async () => {
    await inside(async (i, sql) => {
      const at = Date.now() + 30_000;
      sql.exec("UPDATE _jobs SET run_at = ?", at);
      swap(i.files as object, "nextGcAt", fault);
      waitsOf(i.parts).set("the time of files", { times: 6, until: 0 });
      await i.alarm();
      expect(waitsOf(i.parts).get("the time of files")!.until).toBeGreaterThan(at);
      expect(i.storedAlarm).toBe(at);
    }, dueJob("later"));
  });

  it("leaves every other part running, but for the ones that need it", async () => {
    await inside(async (i) => {
      expect(await turn(i), "with no fault").toEqual(ALARM_PARTS);
      for (const bad of ALARM_PARTS) {
        waitsOf(i.parts).clear();
        const lost = ALARM_PARTS.filter((p) => p === bad || NOT_WITHOUT[bad]?.includes(p));
        expect(await turn(i, (p) => (p === bad ? fault() : undefined)), `${bad} fails`).toEqual(ALARM_PARTS.filter((p) => !lost.includes(p)));
        expect(logged.mock.calls.some(([text, e]: unknown[]) => String(text).includes(`failed: ${bad} (1 in a row; again in 1 s`) && (e as Error).message === FAULT), `${bad}: logged`).toBe(true);
      }
    });
  });

  it("waits, and the alarm is not set again for it before that", async () => {
    const shard = await inside(async (i, sql, name) => {
      const { dueJobs } = i;
      i.dueJobs = fault;
      sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES ('next_maint', ?)", String(Date.now() - 1));
      const before = Date.now();
      await turn(i);
      // The job is overdue: without the wait the next alarm is 1 ms away, and so on without end.
      expect(i.storedAlarm! - before).toBeGreaterThanOrEqual(1_000);
      expect(Number(sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'next_maint'").toArray()[0]?.v ?? Infinity), "maintenance is after the jobs").toBeGreaterThan(before);
      // While it waits it is left out, and its wait stays as it was.
      const until = (waitsOf(i.parts).get("jobs")!.until = Date.now() + 3_600_000);
      expect(await turn(i)).not.toContain("jobs");
      expect(waitsOf(i.parts).get("jobs")).toEqual({ times: 1, until });
      expect(i.storedAlarm! - before, "the job is overdue all this while").toBeGreaterThanOrEqual(1_000);
      // Its time has come, and the fault is gone.
      waitsOf(i.parts).get("jobs")!.until = Date.now() - 1;
      i.dueJobs = dueJobs;
      expect(await turn(i)).toEqual(ALARM_PARTS);
      expect(waitsOf(i.parts).size).toBe(0);
      return name;
    }, dueJob("held"));
    expect(await ran(shard)).toContain("held");
  });

  it("the jobs a turn lost: the others run, now and when the next is due", async () => {
    const shard = await inside(async (i, sql, name) => {
      const soon = Date.now() + 1_800_000;
      sql.exec("UPDATE _jobs SET state = 'running', run_at = ? WHERE args LIKE '%lost%'", Date.now() - 5);
      sql.exec("UPDATE _jobs SET run_at = ? WHERE args LIKE '%soon%'", soon);
      i.giveBackLostActions = fault;
      waitsOf(i.parts).set("lost", { times: 6, until: Date.now() + 36_000_000 });
      await turn(i);
      expect(label(sql, "lost")).toEqual(["running"]);
      // Not after the wait of the part (nor after the hourly maintenance, which is later).
      expect(i.storedAlarm).toBe(soon);
      return name;
    }, async (shard) => {
      for (const name of ["lost", "now", "soon"]) await dueJob(name)(shard);
    });
    expect(await ran(shard)).toContain("now");
  });

  it("a suspect of a kill: the next turn is for the other jobs, and none is spent on it before its wait ends", async () => {
    const shard = await inside(async (i, sql, name) => {
      const row = (l: string) => sql.exec("SELECT id, job_id FROM _jobs WHERE args LIKE ?", `%${l}%`).one();
      const s = row("suspect");
      (i.jobKills as { save(st: unknown): void }).save({ suspects: [[s.id, s.job_id]] });
      i.suspectNext = true;
      const plant = (p: AlarmPart) => (p === "suspects" ? fault() : undefined);
      expect(await turn(i, plant), "the suspect's own turn").toEqual(["kills", "pull", "projections", "projectionPulls", "indexes"]);
      expect(label(sql, "other")).toEqual(["pending"]);
      expect(i.storedAlarm! - Date.now(), "the other job is due").toBeLessThan(500);
      const well = await turn(i, plant);
      expect(well).toEqual(ALARM_PARTS.filter((p) => p !== "suspects"));
      expect(label(sql, "suspect")).toEqual(["pending"]);
      expect(i.storedAlarm).toBeGreaterThanOrEqual(waitsOf(i.parts).get("suspects")!.until);
      expect(i.suspectNext).toBe(true);
      expect(await turn(i, plant), "its turn comes again while it waits").toEqual(well);
      return name;
    }, async (shard) => {
      for (const name of ["suspect", "other"]) await dueJob(name)(shard);
    });
    expect(await ran(shard)).toEqual(expect.arrayContaining(["other"]));
  });

  it("no job runs while the record of a kill cannot be written", async () => {
    const shard = await inside(async (i, _sql, name) => {
      i.jobTurn = fault;
      const before = Date.now();
      await turn(i);
      expect(i.storedAlarm! - before).toBeGreaterThanOrEqual(1_000);
      return name;
    }, dueJob("unsafe"));
    expect(await ran(shard)).not.toContain("unsafe");
  });

  it("the arm itself: the shard keeps an alarm", async () => {
    await inside(async (i) => {
      swap(i, "alarmCandidates", fault);
      const before = Date.now();
      await i.alarm();
      expect(i.storedAlarm! - before).toBeGreaterThanOrEqual(1_000);
    });
  });

  it("a shard that must not write ends the turn", async () => {
    await inside(async (i) => {
      const well = await turn(i, (p) => {
        if (p !== "due") return;
        swap(i, "readOnlyStop", { code: "PartialWrite" });
        fault();
      });
      expect(well).toEqual(["kills", "pull", "lost", "backfill", "upgrade", "jobs", "projections", "projectionPulls", "indexes"]);
    });
  });
});

describe("the wait", () => {
  it("doubles from a second to a minute, and begins anew after a run that ended well", async () => {
    const parts = new AlarmParts(() => "s", () => false);
    const waits: number[] = [];
    for (let n = 0; n < 9; n++) {
      if (n) waitsOf(parts).get("files")!.until = 0;
      parts.beginTurn();
      const at = Date.now();
      await parts.run("files", fault);
      waits.push(Math.round((parts.until("files") - at) / 1_000) * 1_000);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, MAX_WAIT_MS, MAX_WAIT_MS, MAX_WAIT_MS]);
    waitsOf(parts).get("files")!.until = 0;
    parts.beginTurn();
    expect(await parts.run("files", () => 1)).toBe(1);
    expect(parts.until("files")).toBe(0);
  });

  it("holds the parts that need it, also when it ends within the turn", async () => {
    const parts = new AlarmParts(() => "s", () => false);
    await parts.run("pull", fault);
    expect(parts.after("jobs", 5)).toBe(parts.until("pull"));
    expect(parts.after("files", 5)).toBe(5);
    waitsOf(parts).get("pull")!.until = 0;
    expect(await parts.run("jobs", () => 1)).toBeUndefined();
    // Nor what needs the jobs, which did not run.
    expect(await parts.run("suspects", () => 1)).toBeUndefined();
    parts.beginTurn();
    expect(await parts.run("jobs", () => 1)).toBe(1);
  });
});
