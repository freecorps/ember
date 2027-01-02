import { expect, it } from "vitest";
import { checkMetrics, checkOutcome, checkPath, checkReadOnly, counts, reconcile } from "../points/check.ts";
import { measurePoints, pointBundle } from "../points.ts";

it("rejects an extra call, a missing retry and an unexpected owner", () => {
  for (const [path, stale] of [[["a", "a"], false], [["a", "d"], true], [["b"], false]] as const)
    expect(() => checkPath(3, [...path], "a", "d", stale)).toThrow(/Unexpected RPCs/);
});

it("checks recipient counters and every final value independently", () => {
  const expected = new Map([["a", 1]]);
  for (const key of ["gets", "patches", "refused", "replays"])
    expect(() => reconcile(counts(), { ...counts(), [key]: 1 }, ["a"], [1], expected)).toThrow(/counters/);
  for (const values of [[], [0], [2], [1, 1]])
    expect(() => reconcile(counts(), counts(), ["a"], values, expected)).toThrow(/values/);
});

it("rejects a later result and writes during replay, including guard writes", () => {
  expect(() => checkOutcome('{"_id":"a","n":2}', "a", 1)).toThrow(/retained response/);
  expect(() => checkReadOnly(1, 0)).toThrow(/wrote/);
  expect(() => checkReadOnly(0, 1)).toThrow(/wrote/);
});

it("refuses missing calls, false hits and replay charged to the wrong operation", () => {
  const query = { calls: 500, ownerCalls: 501, hits: 498, loads: 1, joins: 0, refreshes: 1, refreshLoads: 1, lastRanges: 4 };
  const mutation = { ...query, calls: 1000, ownerCalls: 1001, hits: 999, loads: 0 };
  checkMetrics({ query, mutation }, 4, 1000, 500);
  for (const kind of ["query", "mutation"] as const) {
    const snapshot = { query, mutation };
    for (const field of Object.keys(query) as (keyof typeof query)[]) {
      const changed = { ...snapshot[kind], [field]: snapshot[kind][field] + 1 };
      expect(() => checkMetrics({ ...snapshot, [kind]: changed }, 4, 1000, 500)).toThrow(kind + " Worker counters");
    }
  }
});

const script = pointBundle();

it("executes the same serial get/patch trace on ordinary and four-owner DO SQLite", async () => {
  for (const ranges of [0, 4] as const) {
    const result = await measurePoints(await script, { ranges, operations: 512, seed: 225000 });
    expect(result).toMatchObject({ verified: 1024, gets: 256, patches: 256, refused: ranges ? 1 : 0,
      direct: ranges ? 510 : 512, ownerRPCs: ranges ? 513 : 512, directoryRPCs: ranges ? 2 : 0 });
  }
});

it("replays original patches after later increments and a stale epoch on DO SQLite", async () => {
  for (const ranges of [0, 4] as const) {
    const result = await measurePoints(await script, { ranges, operations: 4096, seed: 225000, retained: true });
    expect(result).toMatchObject({ verified: 1024, gets: 2048, patches: 2048, replays: 2048, refused: ranges ? 1 : 0,
      direct: ranges ? 4094 : 4096, ownerRPCs: ranges ? 6145 : 6144, directoryRPCs: ranges ? 2 : 0 });
  }
});

it("routes registered queries and retained patches through one cache across successive stale epochs", async () => {
  const result = await measurePoints(await script, {
    ranges: 4, operations: 4096, seed: 225000, retained: true, dispatchQueries: true,
  });
  // One cold get. The same root then changes epoch before a get and again before its patch.
  expect(result).toMatchObject({ verified: 1024, gets: 2048, patches: 2048, replays: 2048,
    dispatchedGets: 2048, refused: 2, direct: 4093, ownerRPCs: 6146, directoryRPCs: 3, controlRPCs: 4 });
});

it.each([1, 4, 64] as const)("reconciles fixed RPC counters and replay on %i owners", async ranges => {
  const result = await measurePoints(await script, {
    ranges, operations: 4096, seed: 225000, retained: true, dispatchQueries: true, fixedRpc: true,
  });
  const common = { calls: 2048, joins: 0, refreshes: 1, refreshLoads: 1, lastRanges: ranges, ownerCalls: 2049 };
  const query = { ...common, loads: 1, hits: 2046 };
  const mutation = { ...common, loads: 0, hits: 2047 };
  expect(result).toMatchObject({
    verified: 1024, gets: 2048, patches: 2048, replays: 2048, dispatchedGets: 2048, refused: 2,
    direct: 4093, ownerRPCs: 6146, directoryRPCs: 3, controlRPCs: 4,
    setupRPCs: ranges + 1, verificationRPCs: ranges + 1,
    initialMetrics: { query, mutation },
    metrics: { query, mutation: { ...mutation, calls: 4096, ownerCalls: 4097, hits: 4095 } },
  });
});
