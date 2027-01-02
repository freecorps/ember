import { expect, it } from "vitest";
import { checkStats, verify } from "../outcomes/check.ts";
import { measureOutcomes, outcomeBundle } from "../outcomes.ts";

it("rejects lost results, duplicate effects, missing samples and a replay that writes", () => {
  const audit = { bytes: 4096, effects: 2, tables: [[2, 1], [3, 1]] as [number, number][] };
  expect(() => verify(audit, 2, [[3, 1]])).toThrow(/generations/);
  expect(() => verify({ ...audit, effects: 3 }, 2, audit.tables)).toThrow(/effects/);
  const sample = { calls: 2, statements: 4, read: 2, written: 0, guardWrites: 0 };
  expect(() => checkStats("replay", sample, 3)).toThrow(/counters/);
  expect(() => checkStats("replay", { ...sample, written: 1 }, 2)).toThrow(/writes/);
  expect(() => checkStats("write", { ...sample, written: 4 }, 2)).toThrow(/guarded/);
});

it("checks both retained weeks and retries an expired mid in real DO SQLite", async () => {
  const script = await outcomeBundle();
  for (const path of ["ordinary", "range"] as const) {
    const result = await measureOutcomes(script, { path, perWeek: 301, seed: 225000 });
    expect(result.bytesPerResult).toBeGreaterThan(0);
    expect(result.write).toMatchObject({ calls: 602, guardWrites: 1204 });
    expect(result.replay).toMatchObject({ calls: 602, written: 0, guardWrites: 0 });
    expect(result.rotate.calls).toBe(1);
    if (path === "range") {
      expect(result.replay.statements).toBe(3 * 602);
      expect(result.inspect).toMatchObject({ calls: 602, statements: 602, written: 0 });
      expect(result.idle?.calls).toBe(1);
    } else expect(result.idle).toBeNull();
  }
});
