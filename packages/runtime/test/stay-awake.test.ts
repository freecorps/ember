/**
 * #1011: the alarm that keeps an object in use from being without activity, by a clock that only the test moves and an
 * alarm that only the test runs, over a real object's storage. On the real Auth object, with restores: `packages/auth/test/plugins/auth-restore.test.ts`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stayAwake } from "../src/stay-awake.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const MINUTE = 60_000;
type World = {
  start(): void;
  call(): Promise<void>;
  /** An alarm turn, with what happens in it; it fails when that does. */
  turn(during: () => Promise<void>): Promise<void>;
  /** Time goes on, and the alarm runs each time it is due, on a new instance as it mostly is in production. Answers when each ran. */
  pass(ms: number): Promise<number[]>;
  storage: DurableObjectStorage;
  alarm: { at: number | null };
  worth: { is: boolean };
  /** The rows written since the last look, with those of `setAlarm`, and the statements run. */
  cost(): { rows: number; alarms: number; statements: number };
};
const world = (run: (w: World) => Promise<void>) =>
  runInDurableObject(env.OUTBOX.get(env.OUTBOX.idFromName(`awake-${crypto.randomUUID()}`)), async (_i, { storage }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const alarm = { at: null as number | null };
    const worth = { is: true };
    let [rows, alarms, statements] = [0, 0, 0];
    vi.spyOn(storage, "getAlarm").mockImplementation(async () => alarm.at);
    vi.spyOn(storage, "setAlarm").mockImplementation(async (at) => (alarms++, void (alarm.at = Number(at))));
    const counted = { exec: (q: string, ...p: unknown[]) => { const c = storage.sql.exec(q, ...p); statements++; const all = c.toArray(); rows += c.rowsWritten; return { toArray: () => all }; } };
    let sql = counted as unknown as SqlStorage;
    const make = () =>
      stayAwake({
        meta: (s) => (s.exec("CREATE TABLE IF NOT EXISTS _ember_replication_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"), "_ember_replication_meta"),
        worth: () => worth.is,
        armAt: async (s, at) => { const cur = await s.getAlarm(); if (cur === null || cur > at) await s.setAlarm(at); },
      });
    let awake = make();
    const w: World = {
      storage, alarm, worth,
      start: () => void ((sql = { ...counted } as unknown as SqlStorage), (awake = make())),
      call: () => awake.called(storage, sql),
      async turn(during) {
        awake.turn(sql);
        await during();
        await awake.alarmed(storage, sql);
      },
      async pass(ms) {
        const [ran, end] = [[] as number[], Date.now() + ms];
        while (alarm.at !== null && alarm.at <= end) {
          vi.setSystemTime(alarm.at);
          ran.push(alarm.at);
          alarm.at = null;
          w.start();
          await awake.alarmed(storage, sql);
        }
        vi.setSystemTime(end);
        return ran;
      },
      cost: () => { const c = { rows: rows + alarms, alarms, statements }; [rows, alarms, statements] = [0, 0, 0]; return c; },
    };
    await run(w);
  });

describe("an object in use", () => {
  it("has an alarm every 30 s from its call on, and none from 10 to 15 minutes after the last one", () =>
    world(async (w) => {
      const first = Date.now();
      await w.call();
      const ran = await w.pass(60 * MINUTE);
      expect(ran.map((at) => at - first)).toEqual(Array.from({ length: 30 }, (_, i) => (i + 1) * 30_000));
      expect(w.alarm.at).toBeNull();
      // Whenever the last call comes, by the instance that made the first or by another.
      for (const after of [1, 4, 5, 6, 9, 14]) {
        for (const again of [false, true]) {
          await w.call();
          await w.pass(after * MINUTE);
          if (again) w.start();
          const last = Date.now();
          await w.call();
          const until = (await w.pass(60 * MINUTE)).at(-1)! - last;
          expect(until, `${after} minutes after the first`).toBeGreaterThanOrEqual(10 * MINUTE - 30_000);
          expect(until, `${after} minutes after the first`).toBeLessThanOrEqual(15 * MINUTE);
        }
      }
    }));

  it("a call costs no storage call at all, but for one row in 5 minutes; a day costs an alarm each 30 s", () =>
    world(async (w) => {
      await w.call();
      w.cost();
      for (let i = 0; i < 100; i++) await w.call();
      expect(w.cost()).toEqual({ rows: 0, alarms: 0, statements: 0 });
      for (let s = 0; s < 86_400; s += 20) {
        await w.pass(20_000);
        await w.call();
      }
      // 2,880 alarms, and "in use until" once in 5 minutes.
      const day = w.cost();
      expect(day.alarms).toBe(2_880);
      expect(day.rows - day.alarms).toBeLessThanOrEqual(288);
    }));

  it("leaves an alarm that is due sooner, and does not wait for one that is due later", () =>
    world(async (w) => {
      w.alarm.at = Date.now() + 5_000;
      await w.call();
      expect(w.alarm.at).toBe(Date.now() + 5_000);
      w.alarm.at = Date.now() + 60 * MINUTE;
      w.start();
      await w.call();
      expect(w.alarm.at).toBe(Date.now() + 30_000);
    }));

  it("has its alarm again at the first call of a new instance, when the platform gave up on the last one", () =>
    world(async (w) => {
      await w.call();
      w.alarm.at = null;
      w.cost();
      w.start();
      await w.call();
      expect(w.alarm.at).toBe(Date.now() + 30_000);
      expect(w.cost()).toMatchObject({ rows: 1, alarms: 1 });
    }));

  it("a call during an alarm turn leaves the alarm to the turn: one that then fails is tried again as soon as the platform would", () =>
    world(async (w) => {
      // (The platform's own next try is not an alarm that the object sees.)
      await expect(w.turn(async () => (await w.call(), Promise.reject(new Error("a part failed"))))).rejects.toThrow("a part failed");
      expect(w.alarm.at).toBeNull();
      await w.call();
      expect(w.alarm.at).toBeNull();
      // The next try ends well: the call before it is remembered.
      await w.turn(async () => {});
      expect(w.alarm.at).toBe(Date.now() + 30_000);
      // Between the turn's end and the alarm's, which may stay open for slow sends, a call sets it itself.
      w.alarm.at = null;
      w.start();
      await w.turn(async () => {});
      w.alarm.at = null;
      await w.call();
      expect(w.alarm.at).toBe(Date.now() + 30_000);
    }));

  it.each([["far ahead", () => String(Date.now() + 24 * 60 * MINUTE)], ["no number", () => "soon"]])("a stored time that is %s keeps nothing awake, and the next call corrects it", (_what, value) =>
    world(async (w) => {
      await w.call();
      const put = () => w.storage.sql.exec("UPDATE _ember_replication_meta SET value = ? WHERE key = 'awake_until'", value());
      put();
      expect(await w.pass(MINUTE)).toHaveLength(1);
      expect(w.alarm.at).toBeNull();
      put();
      w.start();
      await w.call();
      expect((await w.pass(60 * MINUTE)).length).toBe(30);
      // By the instance that made the call before a clock went back.
      await w.call();
      vi.setSystemTime(Date.now() - 24 * 60 * MINUTE);
      w.alarm.at = null;
      await w.call();
      expect((await w.pass(60 * MINUTE)).length).toBe(30);
    }));

  it("that has nobody to tell has no alarm, and stops when it has nobody left", () =>
    world(async (w) => {
      w.worth.is = false;
      for (let i = 0; i < 20; i++) (await w.call(), await w.pass(MINUTE));
      expect(w.cost()).toEqual({ rows: 0, alarms: 0, statements: 0 });
      w.worth.is = true;
      await w.pass(5 * MINUTE);
      await w.call();
      expect(w.alarm.at).not.toBeNull();
      w.worth.is = false;
      expect(await w.pass(60 * MINUTE)).toHaveLength(1);
    }));
});

it("the generation of workerd's own bookmark is 0 (so `ember dev` and the tests have no such alarm)", async () => {
  const bookmark = await runInDurableObject(env.OUTBOX.get(env.OUTBOX.idFromName(`awake-${crypto.randomUUID()}`)), (_i, { storage }) => storage.getCurrentBookmark());
  expect(bookmark).toMatch(/^0+-/);
});
