import { expect, test } from "vitest";
import { stableHash } from "../src/hash.ts";
import { makeIdMicros } from "../src/ids.ts";
import { rangeRefusal } from "../src/range-refusal.ts";
import { RangeSql } from "../src/range-sql.ts";
import { PointAccess, pointInterval } from "../src/range-access.ts";

test("the point boundary rejects the first remote id across every short history, even after catches", () => {
  const ids = Array.from({ length: 8 }, (_, i) => makeIdMicros("note", 1_000, () => i / 8));
  const tokens = ids.map(id => stableHash(id) >>> 16);
  for (const cut of new Set([1, 65535, ...tokens, ...tokens.map(n => n + 1)])) {
    if (cut <= 0 || cut >= 65536) continue;
    for (const start of [true, false]) for (const a of ids) for (const b of ids) {
      const access = new PointAccess(pointInterval({ lo: start ? 0 : cut, hi: start ? cut : 65536, draws: 4 }));
      let refused = false;
      for (const id of [a, b]) {
        const local = ((stableHash(id) >>> 16) < cut) === start;
        try { access.point(id); } catch (e) {
          if (local) throw e;
          (e as Error).message = "ignored";
        }
        refused ||= !local;
        let reason = "";
        try { access.check(); } catch (e) { reason = (e as Error).message; }
        if (reason !== (refused ? "Static range refused nonlocal id" : "")) throw new Error("wrong commit decision");
      }
    }
  }
});

test("one draw budget per operation, including inserted rows later rolled back", () => {
  const config = { lo: 0, hi: 65536, draws: 2 };
  const access = new PointAccess(pointInterval(config));
  config.hi = 1;
  access.allocate("note", 1000, () => 0.5);
  access.allocate("note", 1001, () => 0.5);
  expect(() => access.allocate("note", 1002, () => 0.5)).toThrow(/draw budget/);
  expect(() => access.check()).toThrow(/draw budget/);
  for (const draws of [0, -1, 1.5, 32769, Infinity])
    expect(() => pointInterval({ ...config, draws })).toThrow(/Invalid/);
});

test("a failed search spends the remaining draws even if a handler catches and retries", () => {
  const token = stableHash(makeIdMicros("note", 1000, () => 0.5)) >>> 16;
  const lo = token === 0 ? 1 : 0;
  const access = new PointAccess(pointInterval({ lo, hi: lo + 1, draws: 1 }));
  let calls = 0;
  const attempt = () => access.allocate("note", 1000, () => { calls++; return 0.5; });
  expect(attempt).toThrow(/draw budget/);
  const used = calls;
  expect(used).toBeGreaterThan(0);
  expect(attempt).toThrow(/draw budget/);
  expect(calls).toBe(used);
});

test("only the final guard error identifies an operation refused over RPC", () => {
  const thrown = (run: () => void) => {
    try { run(); } catch (e) { return e; }
    throw new Error("Expected a refusal");
  };
  for (const operation of ["nonlocal id", "scan", "aggregate", "child placement", "service", "late access", "operator", "draw budget"] as const) {
    const access = new PointAccess({ lo: 0, hi: 65536, draws: 1 });
    const guard = new RangeSql(access);
    const caught = thrown(() => access.refuse(operation));
    expect(rangeRefusal(caught)).toBeUndefined();
    const expected = ["nonlocal id", "scan", "aggregate"].includes(operation)
      ? { code: "RangeCoordinatorRequired", operation } : undefined;
    expect(rangeRefusal(thrown(() => guard.check()))).toEqual(expected);
  }
  const guard = new RangeSql();
  const caught = thrown(() => guard.privateSql.transaction(() => {}));
  expect(rangeRefusal(caught)).toBeUndefined();
  expect(rangeRefusal(thrown(() => guard.check()))).toEqual({ code: "SplitSql", operation: "ctx.sql.transaction" });
});
