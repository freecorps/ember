// The due-index model's seeded bugs (#247, docs/design/due-indexes.md §9): each must produce a counterexample over the
// jobs of due.test.ts, with the property it breaks. Four of them run again with the per-state invariants left out, so
// the liveness checks alone (no busy loop, nothing due left at quiescence) are shown to find them.

import { describe, expect, test } from "vitest";
import { checkDue, dueJobs, ModelViolation, type DueBug } from "./model.ts";

const I1 = /^I1: /;
const I2 = /^I2: /;
const I3 = /^I3: /;
const I4 = /^I4: /;
const I5 = /^I5: /;
const LOOP = /^liveness: a cycle with every budget fixed \(busy loop\)$/;
const QUIESCENT = /^liveness: a quiescent shard leaves a due row undelivered$/;

function firstViolation(bug: DueBug, safety: boolean): ModelViolation | null {
  for (const job of dueJobs()) {
    try {
      checkDue(job, new Set([bug]), { safety });
    } catch (e) {
      if (!(e instanceof ModelViolation)) throw e;
      return e;
    }
  }
  return null;
}

describe("due indexes: seeded bugs", () => {
  const BUGS: Array<[DueBug, RegExp]> = [
    // A commit that wrote the table does not lower the cached minimum: a row due earlier than the alarm is lost.
    ["stale-cache", I1],
    // A write of the head row keeps the cached minimum: an idle shard keeps an alarm for a row that is gone.
    ["head-kept", I2],
    // The minimum counts parked rows: the alarm fires for rows that are never delivered.
    ["parked-in-min", I2],
    // A row the handler leaves due is not charged: delivered again at once.
    ["no-park", I3],
    // The handler's own write of the row resets its attempts: it never parks.
    ["handler-unparks", I3],
    // A thrown batch charges every row in it: an innocent row parks with a failing one.
    ["batch-charges-all", I4],
    // A thrown batch is retried as the same batch: it throws again, charging nothing.
    ["no-solo", I3],
    // An app write keeps the row's entry: a new episode starts parked.
    ["no-unpark", I5],
    // No durable in-flight marker: a batch that crashes the isolate is delivered again uncharged.
    ["no-inflight", I3],
    // An app write leaves the row in the in-flight marker: the new episode is charged for the old one's crash.
    ["inflight-survives-write", I5],
  ];
  test.each(BUGS)("%s", (bug, property) => {
    const found = firstViolation(bug, true);
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });

  const LIVENESS_ONLY: Array<[DueBug, RegExp]> = [
    ["stale-cache", QUIESCENT],
    ["parked-in-min", LOOP],
    ["no-park", LOOP],
    ["no-solo", LOOP],
  ];
  test.each(LIVENESS_ONLY)("%s, found by liveness alone", (bug, property) => {
    const found = firstViolation(bug, false);
    expect(found, `liveness alone found no counterexample for ${bug}`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });
});
