// The due-index protocol's model (#247, docs/design/due-indexes.md §9): every job (each pair of handler behaviors ×
// no deploy, a deploy that removes the `.due`, one that adds it) explored to the end, safety and liveness.

import { describe, expect, test } from "vitest";
import { checkDue, dueJobs } from "./model.ts";

describe("due indexes: the model at its bounds", () => {
  test.each(dueJobs().map((j) => [`${j.behaviors.join("+")}, deploy ${j.deploy}`, j] as const))("%s", (_, job) => {
    const { states, transitions } = checkDue(job);
    expect(states).toBeGreaterThan(1000);
    expect(transitions).toBeGreaterThan(states);
  });
});
