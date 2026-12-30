// A part of the alarm's turn that throws is logged and tried again later, and the others go on (#927, src/alarm-parts.ts).
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALARM_PARTS, AlarmParts, MAX_WAIT_MS, needsOf, type AlarmPart } from "../src/alarm-parts.ts";
import { byHand } from "./alarms.ts";
import { api, shardStub } from "./helpers.ts";

/** What these tests reach of a shard: any of its methods may be made to throw. */
type Inside = { alarm(): Promise<void>; parts: AlarmParts; storedAlarm: number | null; lastArmed: number | undefined } & Record<string, unknown>;
const FAULT = "planted fault";
const fault = (): never => {
  throw new Error(FAULT);
};
const waitsOf = (parts: AlarmParts) => (parts as unknown as { failed: Map<AlarmPart, { times: number; until: number }> }).failed;

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (logged = vi.spyOn(console, "error").mockImplementation(() => undefined)));
afterEach(() => void vi.restoreAllMocks());

/** `f` inside a new shard whose alarms only the test runs. */
async function inside<T>(f: (i: Inside, sql: SqlStorage, shard: string) => Promise<T>, before?: (shard: string) => Promise<unknown>): Promise<T> {
  const shard = `arm:${crypto.randomUUID()}`;
  expect((await api("mutation", { fn: "runs:add", args: { label: "first" }, shard })).status).toBe(200);
  const stub = shardStub(shard);
  return byHand(stub, async () => {
    await before?.(shard);
    return runInDurableObject(stub, (i, { storage }) => f(i as unknown as Inside, storage.sql, shard));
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

describe("a part that fails", () => {
  it("leaves every other part running, but for the ones that need it", async () => {
    await inside(async (i) => {
      expect(await turn(i), "with no fault").toEqual(ALARM_PARTS);
      for (const bad of ALARM_PARTS) {
        waitsOf(i.parts).clear();
        const lost = ALARM_PARTS.filter((p) => p === bad || needsOf(p).includes(bad));
        expect(await turn(i, (p) => (p === bad ? fault() : undefined)), `${bad} fails`).toEqual(ALARM_PARTS.filter((p) => !lost.includes(p)));
        expect(i.storedAlarm === null || i.storedAlarm > 0, `${bad} fails: the turn came to its end`).toBe(true);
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
      const { until } = waitsOf(i.parts).get("jobs")!;
      expect(await turn(i)).not.toContain("jobs");
      expect(waitsOf(i.parts).get("jobs")).toEqual({ times: 1, until });
      expect(i.storedAlarm).toBeGreaterThanOrEqual(until);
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
      sql.exec("UPDATE _jobs SET state = 'running', run_at = ? WHERE args LIKE '%lost%'", Date.now() - 5);
      sql.exec("UPDATE _jobs SET run_at = ? WHERE args LIKE '%soon%'", Date.now() + 400);
      i.giveBackLostActions = fault;
      waitsOf(i.parts).set("lost", { times: 6, until: Date.now() + 30_000 });
      await turn(i);
      expect(label(sql, "lost")).toEqual(["running"]);
      // Not after the 30 s of the part that waits.
      expect(i.storedAlarm! - Date.now()).toBeLessThan(5_000);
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
      expect(await turn(i, plant), "the suspect's own turn").toEqual(["kills", "pull", "projections", "projectionPulls", "indexes", "arm"]);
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
      i.alarmCandidates = fault;
      const before = Date.now();
      await i.alarm();
      expect(i.storedAlarm! - before).toBeGreaterThanOrEqual(1_000);
      delete (i as Partial<Inside>).alarmCandidates;
    });
  });

  it("a shard that must not write ends the turn", async () => {
    await inside(async (i) => {
      const well = await turn(i, (p) => {
        if (p === "due") throw Object.assign(new Error("half saved"), { code: "PartialWrite" });
      });
      expect(well).toEqual(["kills", "pull", "lost", "backfill", "upgrade", "jobs", "projections", "projectionPulls", "indexes", "arm"]);
    });
  });
});

describe("the wait", () => {
  it("doubles from a second to a minute, and begins anew after a run that ended well", async () => {
    const parts = new AlarmParts(() => "s");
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
    const parts = new AlarmParts(() => "s");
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
