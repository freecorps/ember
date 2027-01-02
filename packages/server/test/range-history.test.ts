import { expect, it } from "vitest";
import { frozenRangeMarker, frozenRangePrior, verifyRangeHistory, verifyRangeRestart } from "../src/range-history.ts";
import { rangeRetry, rangeRetryKey } from "../src/range-retry.ts";

const pin = { shard: "org:a", generation: 2, activation: "00000000-0000-4000-8000-000000000001",
  sealer: "00000000-0000-4000-8000-000000000003",
  epoch: "00000000-0000-4000-8000-000000000002", schema: "a".repeat(64), version: 9, dedup: 2, previous: true, ringRows: 1 };
const marker = frozenRangeMarker(pin);
const route = { ...pin, token: 123 };
const request = { identity: "a", clientId: "b", mid: '"1"' };
const key = rangeRetryKey(route, request);
const hit = '{"ok":true,"value":{"$int64":"42"},"version":9}';

it("accepts repeated restart evidence only for the paused activation and a different instance", () => {
  const observer = "00000000-0000-4000-8000-000000000004";
  const later = "00000000-0000-4000-8000-000000000005";
  expect(verifyRangeRestart(pin, null)).toBe(false);
  for (const id of [observer, observer, later]) {
    const receipt = { marker, observer: id };
    expect(verifyRangeRestart(pin, receipt)).toBe(true);
    for (const change of [{ activation: pin.epoch }, { sealer: later }, { version: 10 }])
      expect(verifyRangeRestart({ ...pin, ...change }, receipt)).toBe(false);
    for (const other of ["", marker.replace("freeze-v2", "freeze-v1"), marker + " "])
      expect(verifyRangeRestart(pin, { ...receipt, marker: other })).toBe(false);
  }
  let reads = 0;
  const changing = { ...pin, get sealer() { return ++reads === 1 ? pin.sealer : later; } };
  expect(verifyRangeRestart(changing, { marker, observer: pin.sealer })).toBe(false);
  for (const id of [pin.sealer, "", "unknown", observer + " "])
    expect(verifyRangeRestart(pin, { marker, observer: id })).toBe(false);
});

it("requires the expected activation before returning an outcome for the exact request", () => {
  for (const result of [hit, '{"ok":false,"error":{"code":"Error","message":"failed"}}', null])
    expect(frozenRangePrior(pin, marker, route, request, result ? [result] : [])).toEqual({ ...key, result, marker });
  for (const change of [{ activation: pin.epoch }, { epoch: pin.activation }, { schema: "b".repeat(64) },
    { shard: "org:b" }, { generation: 3 }, { dedup: 3 }, { version: 10 }, { ringRows: 0 }])
    expect(() => frozenRangePrior({ ...pin, ...change }, marker, route, request, [])).toThrow("Wrong frozen");
  for (const change of [{ shard: "org:b" }, { generation: 1 }])
    expect(() => frozenRangePrior(pin, marker, { ...route, ...change }, request, [])).toThrow("Wrong frozen");
  expect(() => frozenRangePrior(pin, marker, route, { ...request, identity: "\ud800" }, [])).toThrow("lookup key");
});

it("refuses missing or invalid evidence, malformed answers and even identical duplicate hits", () => {
  for (const change of [{ sealer: "" }, { epoch: "" }, { activation: "invalid" }, { schema: "" }, { dedup: 0 }, { previous: false },
    { version: -1 }, { ringRows: 10 }, { generation: 1.5 }])
    expect(() => frozenRangeMarker({ ...pin, ...change })).toThrow("inventory");
  for (const stored of [null, "", marker + " "])
    expect(() => frozenRangePrior(pin, stored, route, request, [])).toThrow("Wrong frozen");
  for (const matches of [[null], [hit, hit], [""], ["bad"], ["{}"], ['{"ok":false}'],
    ['{"ok":true,"value":0,"version":10}'], ['{"ok":true,"value":{"$int64":"bad"},"version":1}'],
    ['{"ok":true,"value":0,"version":1,"error":{"code":"Error","message":"failed"}}']])
    expect(() => frozenRangePrior(pin, marker, route, request, matches)).toThrow();
});

it("binds even a miss to one activation, lookup tuple and initial token", () => {
  const check = (reply: Parameters<typeof verifyRangeHistory>[3]) => verifyRangeHistory(pin, route, request, reply);
  for (const result of [hit, null]) {
    const reply = { ...key, result, marker };
    expect(check(reply)).toEqual(reply);
    for (const change of [{ marker: frozenRangeMarker({ ...pin, activation: pin.epoch }) },
      { marker: frozenRangeMarker({ ...pin, schema: "b".repeat(64) }) }, { key: key.key + " " }, { token: 124 }])
      expect(check({ ...reply, ...change })).toBeNull();
    expect(verifyRangeHistory("fresh", route, request, reply)).toBeNull();
    expect(verifyRangeHistory(pin, { ...route, generation: 3 }, request, reply)).toBeNull();
    expect(() => check({ ...reply, result: "" })).toThrow("Invalid frozen outcome");
  }
  expect(check(null)).toBeNull();
  expect(check("fresh")).toBeNull();
  expect(verifyRangeHistory("fresh", route, request, null)).toBeNull();
  expect(verifyRangeHistory("fresh", route, request, "fresh")).toBe("fresh");
});

it("allows an invalid invocation only to replay an uncontested frozen hit", () => {
  const error = '{"ok":false,"error":{"code":"ValidationError","message":"missing field"}}';
  const other = { ...pin, activation: pin.epoch };
  const answer = { ...key, marker, result: error };
  const success = { ...answer, result: hit };
  const replies = [null, "fresh", answer, { ...answer, result: null }, success,
    { ...answer, token: 124 }, { ...answer, key: key.key + " " }, { ...answer, marker: frozenRangeMarker(other) }] as const;
  let cases = 0;
  for (const activation of [pin, "fresh"] as const) {
    for (const reply of replies) {
      const prior = verifyRangeHistory(activation, route, request, reply, "replayOnly");
      const expected = activation === pin && (reply === answer || reply === success) ? reply : null;
      expect(prior).toEqual(expected);
      for (const stored of [null, { ...key, result: hit }]) {
        // The receiver stops before the turn on uncertainty. Even a conflicting live
        // row cannot make that refusal a replay or a permission to execute.
        const decision = prior ? rangeRetry(key, stored, prior, () => { throw new Error("placement consulted"); })
          : { kind: "refuse" };
        expect(decision).toEqual(expected && !stored ? { kind: "replay", result: expected.result } : { kind: "refuse" });
        cases++;
      }
    }
  }
  expect(cases).toBe(32);
});
