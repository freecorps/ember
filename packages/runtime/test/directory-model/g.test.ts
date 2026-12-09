// Sub-model G's S jobs (#218 slice 7a′1, docs/design/catalog.md §12.1): report order across an app-shard restore, the
// bookmark before and after the shard's first applied report, and the migration job (FF1); safety and liveness.

import { describe, expect, test } from "vitest";
import { check } from "./checker.ts";
import { gModel, gSJobs } from "./g.ts";

const S_BUDGET = 2_500_000;

describe("G at S bounds (report order across an app-shard restore)", () => {
  test.each(gSJobs())("%o: safety and liveness", (job) => {
    const stats = check(gModel(job), { budget: S_BUDGET, timeLimitMs: 60_000 });
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});
