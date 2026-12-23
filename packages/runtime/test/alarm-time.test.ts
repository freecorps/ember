// No alarm is set to the present millisecond, which may be the time of the alarm that is firing (#561, src/alarm-time.ts): on
// Cloudflare one set again to its very time came 26 to 60 s late (R26). workerd shows no such delay, so these tests hold
// the rule itself: the time given to `setAlarm` against the time of the turn. The clock stands still at `T`, some
// seconds ahead: storage would move a time in the past to its own now.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alarmTime } from "../src/alarm-time.ts";
import type { Shard } from "../src/index.ts";
import { shardStub } from "./helpers.ts";

declare global {
  interface ImportMeta {
    /** Vite's. */
    glob(pattern: string, o: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

/** What the tests reach of a shard, its private arms included. */
type Inner = Pick<Shard, "alarm" | "enqueueJob"> & { setMeta(k: string, v: string): void; armAlarm(): void; writeAlarm(at: number | null): void; suspectNext: boolean; nextJobAt: number | undefined };
const inside = <R>(shard: string, f: (i: Inner, s: DurableObjectState) => Promise<R>): Promise<R> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inner, s));
const clock = () => {
  const T = Date.now() + 20_000;
  vi.spyOn(Date, "now").mockReturnValue(T);
  return T;
};
/** What `setAlarm` is given from here on. */
const recorded = (storage: DurableObjectStorage) => {
  const times: number[] = [];
  const real = storage.setAlarm.bind(storage);
  storage.setAlarm = (at: number | Date, o?: DurableObjectSetAlarmOptions) => (times.push(Number(at)), real(at, o));
  return times;
};
afterEach(() => void vi.restoreAllMocks());

const HOUR = 3_600_000;
/** A shard past its catalog registration, with nothing due. */
const ready = async (i: Inner, shard: string) => {
  i.setMeta("catalog_registered", String(Date.now()));
  await i.enqueueJob(shard, { fn: "messages:noop", args: {}, runAt: Date.now() + HOUR, jobId: "later" } as never);
};

it("the present and the past become the next millisecond; a time ahead stays", () => {
  const T = clock();
  expect([alarmTime(T - 5), alarmTime(T), alarmTime(T + 1), alarmTime(T + 5)]).toEqual([T + 1, T + 1, T + 1, T + 5]);
});

describe("an app shard", () => {
  it("a turn that leaves a job due at its own time (a suspect, in R26) arms after it", async () => {
    const s = "alarm-time:turn";
    await inside(s, async (i, st) => {
      await ready(i, s);
      const T = clock();
      st.storage.sql.exec("UPDATE _jobs SET run_at = ?, attempts = 1, last_error = 'JobKilled: x'", T);
      i.setMeta("jobs_inflight", JSON.stringify({ suspects: [[Number(st.storage.sql.exec("SELECT id FROM _jobs").one().id), "later"]] }));
      i.suspectNext = false;
      const times = recorded(st.storage);
      await i.alarm();
      expect(st.storage.sql.exec("SELECT state FROM _jobs").one().state).toBe("pending");
      expect(times.length).toBeGreaterThan(0);
      expect(Math.min(...times)).toBe(T + 1);
      expect(await st.storage.getAlarm()).toBe(T + 1);
      await st.storage.deleteAlarm();
    });
  });

  it("a request in the same millisecond, before the turn has ended", async () => {
    const s = "alarm-time:request";
    await inside(s, async (i, st) => {
      await ready(i, s);
      const T = clock();
      i.writeAlarm(T + 60_000);
      const times = recorded(st.storage);
      await i.enqueueJob(s, { fn: "messages:noop", args: {}, runAt: T, jobId: "now" } as never);
      expect(times).toEqual([T + 1]);
      await st.storage.deleteAlarm();
    });
  });

  it("an overdue job is armed for once, not again with every commit", async () => {
    const s = "alarm-time:memo";
    await inside(s, async (i, st) => {
      await ready(i, s);
      const T = clock();
      st.storage.sql.exec("UPDATE _jobs SET run_at = ?", T);
      const times = recorded(st.storage);
      for (let n = 0; n < 3; n++) {
        vi.spyOn(Date, "now").mockReturnValue(T + n);
        i.nextJobAt = undefined;
        i.armAlarm();
      }
      expect(times).toEqual([T + 1]);
      await st.storage.deleteAlarm();
    });
  });
});

it("System, for a restore that is due at the turn's own time", async () => {
  const stub = (env as unknown as { SYSTEM: DurableObjectNamespace }).SYSTEM.get((env as unknown as { SYSTEM: DurableObjectNamespace }).SYSTEM.idFromName("alarm-time"));
  await runInDurableObject(stub, async (i, st) => {
    const T = clock();
    st.storage.sql.exec("INSERT INTO _ember_restores(nonce, shard, label, bookmark, undo, rows, instance, at, attempts, next_at) VALUES ('n', 's', 'l', 'b', NULL, '[]', 'i', 0, 0, ?)", T);
    await (i as unknown as { arm(): Promise<void> }).arm();
    expect(await st.storage.getAlarm()).toBe(T + 1);
    await st.storage.deleteAlarm();
  });
});

describe("every `setAlarm` of the runtime and of Auth", () => {
  const sources = { ...import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }), ...import.meta.glob("../../auth/src/**/*.ts", { query: "?raw", import: "default", eager: true }) };
  const calls = Object.entries(sources).flatMap(([file, text]) => text.split("\n").flatMap((l, n) => (/\.setAlarm\((?!\.\.\.)/.test(l) && !/^\s*(\/\/|\*)/.test(l) ? [`${file}:${n + 1}: ${l.trim()}`] : [])));
  it("goes through the rule", () => {
    expect(calls.length).toBeGreaterThan(12);
    expect(calls.filter((l) => !/\.setAlarm\((alarmTime\(|time\)|this\.armedAt\)|Math\.max\(at, Date\.now\(\) \+ 1\))/.test(l))).toEqual([]);
  });
});
