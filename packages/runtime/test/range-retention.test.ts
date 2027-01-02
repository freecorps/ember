// #225. Direct outcomes only. One clock, two mids and every order of
// deliveries at nine instants. No client clock or socket ring.
import { seededRandom, rangeOutcomePlan } from "@freecorps/ember-server";
import { env, runInDurableObject } from "cloudflare:test";
import { stageRangeOutcomes as stageResults } from "../src/range-outcomes.ts";
import { direct, effect, fixture, route } from "./range-retention.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { rangeOwnerName } from "../src/ranges.ts";
import { expect, it } from "vitest";
import { DEDUP_RETENTION_MS as week } from "../src/shard.ts";

const plan = (pair: number[], now: number) => rangeOutcomePlan(pair, now, week);
const keys = ["a", "b"] as const;
type Key = typeof keys[number];
type Fault = "early" | "stale" | "lose-previous" | "renew" | "torn" | "lost-result";
type Rows = Partial<Record<Key, number>>;
type State = {
  tick: number;
  tables: Record<number, Rows>;
  // Independent oracle: the timestamp of the last effect for each mid.
  applied: Rows;
};

// Pairs of ticks, first and last millisecond of each window. There is
// also a gap longer than two windows with no intermediate maintenance.
const times = [0, week - 1, week, 2 * week - 1, 2 * week, 3 * week - 1, 3 * week, 4 * week, 9 * week];
function expected(at: number | undefined, now: number) {
  if (at === undefined) return;
  const age = now - at;
  // After one full week, expire at the next boundary strictly after it.
  const boundary = at + 2 * week - at % week;
  if (age < week) return at;
  if (age >= 2 * week) return;
  return now < boundary ? at : undefined;
}

function explore(fault?: Fault) {
  const start: State = { tick: 0, tables: { 0: {}, 1: {} }, applied: {} };
  const queue = [start];
  const seen = new Set<string>();
  const hits = new Set<string>();
  let writes = 0, replays = 0, idle = 0;
  for (const state of queue) {
    const { tick, tables, applied } = state;
    const values = (rows: Rows) => keys.map(k => rows[k]);
    const id = JSON.stringify([tick, Object.entries(tables).map(([n, rows]) => [n, values(rows)]), values(applied)]);
    if (seen.has(id)) continue;
    seen.add(id);
    if (tick + 1 < times.length) queue.push({ ...state, tick: tick + 1 });
    const now = times[tick]!;
    const pair = Object.keys(tables).map(Number);
    const { current, read, drop, create } = plan(pair, now);
    for (const key of keys) {
      const query = fault === "early" ? read.filter(n => n === current) : fault === "stale" ? pair : read;
      const found = query.flatMap(n => tables[n]![key] === undefined ? [] : [tables[n]![key]!]);
      const want = expected(applied[key], now);
      if (found.length > 1) { hits.add("duplicate record"); continue; }
      if (found[0] !== want) { hits.add(want === undefined ? "stale replay" : "lost outcome"); continue; }
      if (want !== undefined) {
        replays++;
        if (fault !== "renew" || !create.length) continue;
      }
      // A turn before flush can vanish. Re-delivering from the same state
      // takes this same edge. A lost reply after flush starts at next.
      const next = { ...tables };
      for (const n of drop) delete next[n];
      for (const n of create) next[n] = {};
      if (fault === "torn" && drop.length) delete next[current - 1];
      if (fault === "lose-previous" && create.length === 1) next[current - 1] = {};
      if (Object.keys(next).length !== 2 || !next[current - 1] || !next[current]) {
        hits.add("incomplete pair");
        continue;
      }
      if (fault !== "lost-result") next[current] = { ...next[current], [key]: want ?? now };
      if (want !== undefined) {
        // Move the record to today's generation without executing it.
        next[current - 1] = { ...next[current - 1] };
        delete next[current - 1]![key];
        queue.push({ tick, tables: next, applied });
        continue;
      }
      writes++;
      if (drop.length === 2) idle++;
      queue.push({ tick, tables: next, applied: { ...applied, [key]: now } });
    }
  }
  return { states: seen.size, writes, replays, idle, hits: [...hits].sort() };
}

it("keeps the original outcome across boundaries without extending its window on a retry", () => {
  expect(week).toBe(7 * 24 * 60 * 60 * 1000);
  const result = explore();
  expect(result).toEqual({ states: 384, writes: 492, replays: 276, idle: 346, hits: [] });
});

it.each([
  ["early", "lost outcome"], ["stale", "stale replay"], ["lose-previous", "lost outcome"],
  ["renew", "stale replay"], ["torn", "incomplete pair"], ["lost-result", "lost outcome"],
] as const)("detects %s", (fault, reason) => {
  expect(explore(fault).hits).toContain(reason);
});

const name = rangeOwnerName(route);
function turn<T>(run: (db: DoSqlDriver) => T, target = name) {
  const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(target));
  return runInDurableObject(stub, (_i, s) => run(new DoSqlDriver(s.storage)));
}

it("keeps the last millisecond of a generation for a full week, then replaces only expired results", async () => {
  await turn(fixture);
  const names = () => turn(db =>
    db.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' ORDER BY name").rows);
  const call = (mid: string, now: number, version: number, replay = false) => turn(db => {
    const before = db.rowsWritten;
    const answer = direct(db, name, route, mid, now, () => {
      if (replay) throw new Error("Re-executed a retained outcome");
      return effect(db);
    });
    expect(answer).toEqual({ ok: true, value: JSON.stringify({ version }) });
    if (replay) expect(db.rowsWritten).toBe(before);
  });
  await call("1", week - 1, 1);
  const original = await names();
  expect(original).toEqual([{ name: "_ember_range_results_0" }, { name: "_ember_range_results_1" }]);
  await call("1", week, 1, true);
  expect(await names()).toEqual(original);
  await call("2", week, 2);
  expect(await names()).toEqual([{ name: "_ember_range_results_1" }, { name: "_ember_range_results_2" }]);
  await call("1", 2 * week - 1, 1, true);
  await call("1", 2 * week, 3);
  await call("2", 2 * week, 2, true);
  await call("2", 3 * week, 4);
  await turn(db => {
    // Abort the enclosing turn after the effect, replacement DDL and insert.
    expect(() => db.transaction(() => {
      expect(direct(db, name, route, "1", 9 * week, () => effect(db))).toEqual({ ok: true, value: '{"version":5}' });
      throw new Error("Abort before flush");
    })).toThrow("Abort before flush");
    expect(db.exec("SELECT n FROM effects").rows).toEqual([{ n: 4 }]);
    expect(db.exec("SELECT result FROM _ember_range_results_3").rows).toEqual([{ result: '{"version":3}' }]);
    expect(db.exec("SELECT result FROM _ember_range_results_4").rows).toEqual([{ result: '{"version":4}' }]);
  });
  await call("1", 9 * week, 5);
  await call("1", 9 * week, 5, true);
  await turn(db => {
    expect(db.exec("SELECT n FROM effects").rows).toEqual([{ n: 5 }]);
    expect(db.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' ORDER BY name").rows)
      .toEqual([{ name: "_ember_range_results_10" }, { name: "_ember_range_results_9" }]);
    expect(() => direct(db, name, route, "1", 8 * week, () => effect(db))).toThrow("Invalid outcome generations");
  });
});

it("compares SQLite with per-mid timestamps across adjacent generations, retries and idle gaps", async () => {
  const at = { ...route, shard: route.shard + ":walk" };
  const target = rangeOwnerName(at);
  const random = seededRandom(225);
  const history = new Map<string, { at: number; version: number }>();
  let version = 0, replays = 0;
  const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(target));
  await runInDurableObject(stub, (_i, state) => {
    const db = new DoSqlDriver(state.storage);
    fixture(db, at);
    for (const n of [0, 1, 2, 5, 6, 8, 9, 10, 15]) {
      for (const now of [n * week, (n + 1) * week - 1]) {
        for (let i = 0; i < 5; i++) {
          const mid = String(Math.floor(random() * 6));
          const before = history.get(mid);
          const replay = before && expected(before.at, now) !== undefined;
          const driver = new DoSqlDriver(state.storage);
          const reply = direct(driver, target, at, mid, now, () => effect(driver));
          if (replay) {
            replays++;
            expect(driver.rowsWritten).toBe(0);
          } else history.set(mid, { at: now, version: ++version });
          expect(reply).toEqual({ ok: true, value: JSON.stringify({ version: history.get(mid)!.version }) });
        }
      }
    }
    expect(db.exec("SELECT n FROM effects").rows).toEqual([{ n: version }]);
  });
  expect({ replays, version }).toEqual({ replays: 62, version: 28 });
});

it.each(["missing", "extra", "schema", "duplicate"] as const)("refuses %s storage before execution", async fault => {
  const at = { ...route, shard: route.shard + ":" + fault };
  const target = rangeOwnerName(at);
  await turn(db => {
    fixture(db, at);
    expect(direct(db, target, at, "1", 0, () => effect(db))).toEqual({ ok: true, value: '{"version":1}' });
    db.transaction(() => {
      if (fault === "duplicate") db.exec("INSERT INTO _ember_range_results_0 SELECT * FROM _ember_range_results_1");
      if (fault === "extra") db.exec("CREATE TABLE _ember_range_results_3 (k TEXT PRIMARY KEY)");
      if (fault === "schema") db.exec("ALTER TABLE _ember_range_results_1 ADD COLUMN more TEXT");
      if (fault === "missing") db.exec("DROP TABLE _ember_range_results_1");
    });
    const writes = db.rowsWritten;
    expect(() => direct(db, target, at, "1", 0, () => effect(db))).toThrow(/Invalid (direct )?outcome/);
    expect(() => stageResults(db, 0)).toThrow("Existing outcome storage");
    expect(db.rowsWritten).toBe(writes);
  }, target);
});

it("rejects a lookalike generation even with the exact columns", async () => {
  const at = { ...route, shard: route.shard + ":lookalike" };
  const target = rangeOwnerName(at);
  await turn(db => {
    fixture(db, at);
    const ddl = db.exec("SELECT sql FROM sqlite_master WHERE name = '_ember_range_results_1'").rows[0]!.sql;
    if (typeof ddl !== "string") throw new Error("Missing test table");
    db.transaction(() => {
      db.exec("DROP TABLE _ember_range_results_1");
      db.exec(ddl.replace("_results_1", "_results_01"));
    });
    expect(() => direct(db, target, at, "1", 0, () => effect(db))).toThrow("Invalid outcome table");
    expect(db.exec("SELECT n FROM effects").rows).toEqual([{ n: 0 }]);
  }, target);
});

it("reads both live generations in one statement even when the hit is in the older table", async () => {
  const at = { ...route, shard: route.shard + ":lookup" };
  const target = rangeOwnerName(at);
  await turn(db => {
    fixture(db, at);
    const call = (mid: string, now: number) => direct(db, target, at, mid, now, () => effect(db));
    const first = call("1", 0);
    const second = call("2", week);
    const writes = db.rowsWritten;
    const reads = db.counters.select[0];
    expect(call("1", week)).toEqual(first);
    expect(call("2", week)).toEqual(second);
    // Per delivery, read the binding, the exact schema and both results.
    expect(db.counters.select[0] - reads).toBe(6);
    expect(db.rowsWritten).toBe(writes);
  }, target);
});

it("refuses an unexpected trigger that could suppress the result after an effect", async () => {
  const at = { ...route, shard: route.shard + ":trigger" };
  const target = rangeOwnerName(at);
  await turn(db => {
    fixture(db, at);
    db.transaction(() => db.exec("CREATE TRIGGER suppress BEFORE INSERT ON _ember_range_results_1 BEGIN SELECT RAISE(IGNORE); END"));
    expect(() => direct(db, target, at, "1", 0, () => effect(db))).toThrow(/Invalid outcome/);
    expect(db.exec("SELECT n FROM effects").rows).toEqual([{ n: 0 }]);
  }, target);
});

it("rejects malformed pairs and invalid clocks", () => {
  for (const pair of [[], [1], [0, 2], [2, 1], [-1, 0], [0.1, 1.1], [0, 1, 2]])
    expect(() => plan(pair, 3 * week)).toThrow("Invalid outcome generations");
  for (const now of [-1, NaN, Infinity, 0.5]) expect(() => plan([0, 1], now)).toThrow("Invalid outcome clock");
});
