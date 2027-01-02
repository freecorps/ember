import { expect, it } from "vitest";
import { checkPath, counts, reconcile } from "../points/check.ts";
import { measurePoints, pointBundle } from "../points.ts";

it("rejects an extra call, a missing retry and an unexpected owner", () => {
  for (const [path, stale] of [[["a", "a"], false], [["a", "d"], true], [["b"], false]] as const)
    expect(() => checkPath(3, [...path], "a", "d", stale)).toThrow(/Unexpected RPCs/);
});

it("checks recipient counters and every final value independently", () => {
  const expected = new Map([["a", 1]]);
  for (const key of ["gets", "patches", "refused"])
    expect(() => reconcile(counts(), { ...counts(), [key]: 1 }, ["a"], [1], expected)).toThrow(/counters/);
  for (const values of [[], [0], [2], [1, 1]])
    expect(() => reconcile(counts(), counts(), ["a"], values, expected)).toThrow(/values/);
});

it("executes the same serial get/patch trace on ordinary and four-owner DO SQLite", async () => {
  const script = await pointBundle();
  for (const ranges of [0, 4] as const) {
    const result = await measurePoints(script, { ranges, operations: 512, seed: 225000 });
    expect(result).toMatchObject({ verified: 1024, gets: 256, patches: 256, refused: ranges ? 1 : 0,
      direct: ranges ? 510 : 512, ownerRPCs: ranges ? 513 : 512, directoryRPCs: ranges ? 2 : 0 });
  }
});
