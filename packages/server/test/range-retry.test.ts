import { expect, it } from "vitest";
import { rangeOutcomeGeneration, rangeOutcomePlan, rangeRetry, rangeRetryKey } from "../src/range-retry.ts";

const route = { shard: "org:x", generation: 3, token: 22 };
const request = { identity: "a\nb", clientId: "c", mid: "42" };
const key = rangeRetryKey(route, request);
const hit = { ...key, result: '{"value":null,"version":42}' };
const miss = { ...key, result: null };
const unexpected = (): never => { throw new Error("Unexpected placement lookup"); };
const refuse = { kind: "refuse" };

it("scopes even a frozen miss and separates wire mids, tenants, generations and clients", () => {
  for (const other of [
    rangeRetryKey({ ...route, shard: "org:y" }, request),
    rangeRetryKey({ ...route, generation: 4 }, request),
    rangeRetryKey(route, { ...request, identity: "a", clientId: "b\nc" }),
    rangeRetryKey(route, { ...request, clientId: "" }),
    rangeRetryKey(route, { ...request, identity: "" }),
    rangeRetryKey(route, { ...request, mid: '"42"' }),
  ]) {
    expect(other.key).not.toBe(key.key);
    expect(rangeRetry(key, null, { ...other, result: null }, unexpected)).toEqual(refuse);
    expect(rangeRetry(key, { ...hit, ...other }, "fresh", unexpected)).toEqual(refuse);
  }
  const other = rangeRetryKey({ ...route, token: 23 }, request);
  expect(other.key).toBe(key.key);
  expect(rangeRetry(other, null, miss, unexpected)).toEqual(refuse);
  expect(rangeRetry(other, hit, "fresh", unexpected)).toEqual(refuse);
});

it("replays either result before placement and refuses uncertainty, disagreement or incomplete answers", () => {
  const replay = { kind: "replay", result: hit.result };
  expect(rangeRetry(key, null, hit, unexpected)).toEqual(replay);
  expect(rangeRetry(key, hit, miss, unexpected)).toEqual(replay);
  expect(rangeRetry(key, hit, "fresh", unexpected)).toEqual(replay);
  expect(rangeRetry(key, hit, hit, unexpected)).toEqual(refuse);
  expect(rangeRetry(key, null, null, unexpected)).toEqual(refuse);
  expect(rangeRetry(key, null, { ...hit, result: "" }, unexpected)).toEqual(refuse);
  expect(rangeRetry(key, { ...hit, result: "" }, miss, unexpected)).toEqual(refuse);
  expect(rangeRetry(key, null, miss, () => false)).toEqual(refuse);
  expect(rangeRetry(key, null, miss, () => true)).toEqual({ kind: "execute" });
});

it("rejects malformed placement before constructing the key", () => {
  for (const patch of [{ shard: "" }, { generation: 0 }, { token: -1 }, { token: 65536 }, { token: NaN }])
    expect(() => rangeRetryKey({ ...route, ...patch }, request)).toThrow("Invalid range mutation identity");
});

it("selects only live generations and plans at most two replacements after an idle gap", () => {
  expect(rangeOutcomeGeneration(0, 10)).toBe(1);
  expect(rangeOutcomePlan([0, 1], 9, 10)).toEqual({ current: 1, read: [0, 1], drop: [], create: [] });
  expect(rangeOutcomePlan([0, 1], 10, 10)).toEqual({ current: 2, read: [1], drop: [0], create: [2] });
  expect(rangeOutcomePlan([0, 1], 9999, 10)).toEqual({ current: 1000, read: [], drop: [0, 1], create: [999, 1000] });
  expect(() => rangeOutcomePlan([2, 3], 19, 10)).toThrow("Invalid outcome generations");
  for (const period of [0, -1, NaN, 2.5, Infinity])
    expect(() => rangeOutcomeGeneration(0, period)).toThrow("Invalid outcome clock");
  expect(() => rangeOutcomeGeneration(Number.MAX_SAFE_INTEGER, 1)).toThrow("Invalid outcome clock");
});
