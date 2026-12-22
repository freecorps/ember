// The due-index model's seeded bugs (#247, docs/design/due-indexes.md §9): each must produce a counterexample, with the
// property it breaks, in the job named next to it (the first job of `dueJobs()` that finds it, so the test explores
// one job per seed). Some run again with the per-state and per-transition invariants left out, so the liveness checks
// alone (no busy loop, nothing due left at quiescence) are shown to find them.

import { describe, expect, test } from "vitest";
import { checkDue, dueJobs, jobName, ModelViolation, type DueBug } from "./model.ts";

const I1 = /^I1: /;
const I2 = /^I2: /;
const I3 = /^I3: /;
const I4 = /^I4: /;
const I5 = /^I5: /;
const I6 = /^I6: /;
const I7 = /^I7: /;
const I8 = /^I8: /;
const I9 = /^I9: /;
const LOOP = /^liveness: a cycle with every budget fixed \(busy loop\)$/;
const QUIESCENT = /^liveness: a quiescent shard leaves a due row undelivered$/;

const JOBS = new Map(dueJobs().map((j) => [jobName(j), j]));

function violation(bugs: DueBug[], job: string, safety: boolean): ModelViolation | null {
  const j = JOBS.get(job);
  if (!j) throw new Error(`no job ${job}`);
  try {
    checkDue(j, new Set(bugs), { safety });
  } catch (e) {
    if (!(e instanceof ModelViolation)) throw e;
    return e;
  }
  return null;
}

describe("due indexes: seeded bugs", () => {
  const BUGS: Array<[DueBug, string, RegExp]> = [
    // A commit that wrote the table does not lower the cached minimum: a row due earlier than the alarm is lost.
    ["stale-cache", "good+good, deploy none", I1],
    // A write of the head row keeps the cached minimum: an idle shard keeps an alarm for a row that is gone.
    ["head-kept", "good+good, deploy none", I2],
    // The minimum counts parked rows: the alarm fires for rows that are never delivered.
    ["parked-in-min", "good+good, deploy none", I2],
    // A row the handler leaves due is not charged: delivered again at once.
    ["no-park", "good+leave, deploy none", I3],
    // The handler's own write of the row resets its attempts: it never parks.
    ["handler-unparks", "good+leave, deploy none", I3],
    // A thrown batch charges every row in it: an innocent row parks with a failing one.
    ["batch-charges-all", "good+throw, deploy none", I4],
    // A thrown batch is retried as the same batch: it throws again, charging nothing.
    ["no-solo", "good+throw, deploy none", I3],
    // A write that changes the due field keeps the row's entry: the new episode starts with the old one's charges.
    ["no-unpark", "good+good, deploy none", I4],
    // No durable in-flight marker: the transaction cannot tell a row written during the await (nor a crashed batch).
    ["no-inflight", "good+good, deploy none", I6],
    // A write leaves the row in the marker: the transaction runs it although it is no longer due.
    ["inflight-survives-write", "good+good, deploy none", I6],
    // B1: the handler's write of a row outside `ids` keeps that row's entry: its next episode is charged for nothing.
    ["outside-ids-kept", "mover+good, deploy none", I4],
    // B2: a write that does not change the due field (the handler's scheduled patch) resets the budget.
    ["write-resets-budget", "good+leave, deploy none", I3],
    // M1: such a write drops the lease: the row is delivered again while its job runs.
    ["write-drops-lease", "patch+lease, deploy none", I7],
    // M2: no fallback alarm: a turn that fails past the platform's retries loses the alarm.
    ["no-fallback", "good+good, deploy none", I1],
    // Minor 3: the transaction runs the ids selected before the await without the re-check.
    ["no-recheck", "good+good, deploy none", I6],
    // M5: a deploy that adds a binding leaves idle shards unarmed.
    ["no-arm-walk", "good+good, deploy add", I1],
    // Gitar on revision 2: the batch's `now` is the selection's clock, earlier than the transaction's after the await. A
    // row the handler reschedules to the present (`Date.now()`, or `now + 1` from the stale `now`) passes the
    // post-check, so its episode ends uncharged and it is delivered again at once, every turn. Each such escape needs
    // the clock to move, so in the bounded clock it is a broken budget (I3), not a cycle: liveness alone cannot see it.
    ["postcheck-at-selection", "good+good, deploy none", I3],
    // Revision 5 (M1 of the review of #474): a kill in one binding's batch rolls back the batches the turn committed
    // before it, so the marker holds them all. Charging every batch of such a marker charges rows that never failed.
    ["ambiguous-charges-all", "kill+good, deploy none, multi", I8],
    // The ambiguity is the batch count the marker was written with: a write that removes the killer's row from the
    // marker leaves one batch, which the marker's length alone would charge for the other binding's crash.
    ["ambiguity-by-length", "kill+good, deploy none, multi", I8],
    // Review of #478, m1: a death during step 2's `sync()` is charged like a crash of the handler; with maxAttempts 1, one
    // deploy at the wrong moment would park a row whose handler never ran.
    ["crash-parks-first", "good+leave, deploy none, maxAttempts 1", I4],
    // m2: the same rule at the level of rows: a batch of two crashes, a write takes the killer out of the marker, and the
    // row left is charged for it.
    ["rows-by-length", "good+good, deploy none", I8],
    // M2: a rollback and forward again. Kept entries describe rows that moved and jobs that ended meanwhile: a parked row
    // whose time changed stays parked, and a lease whose job ended is never released.
    ["rollback-kept", "good+leave, deploy rollback", I5],
    ["rollback-kept", "lease+good, deploy rollback", I9],
    // Dropping them all delivers a row again while its lease's job still runs.
    ["rollback-drops-lease", "lease+good, deploy rollback", I7],
    // Slice 3: a retry that leaves the cached minimum as it was: the rows are deliverable and nothing wakes the shard.
    ["retry-no-arm", "leave+good, deploy none, operator", I1],
    // A retried row that keeps the attempts it parked with parks again at its first failure.
    ["retry-keeps-attempts", "leave+good, deploy none, operator", I5],
    // A retry that drops every entry delivers a leased row while its job still runs.
    ["retry-drops-lease", "lease+leave, deploy none, operator", I7],
  ];
  test.each(BUGS)("%s, in %s", (bug, job, property) => {
    const found = violation([bug], job, true);
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });

  const LIVENESS_ONLY: Array<[DueBug[], string, RegExp]> = [
    [["stale-cache"], "good+good, deploy none", QUIESCENT],
    [["parked-in-min"], "good+good, deploy none", LOOP],
    [["no-park"], "good+leave, deploy none", LOOP],
    [["no-solo"], "good+throw, deploy none", LOOP],
    [["no-fallback"], "good+good, deploy none", QUIESCENT],
    [["no-arm-walk"], "good+good, deploy add", QUIESCENT],
    [["write-resets-budget"], "patch+good, deploy none", LOOP],
    // Gitar: a gated binding re-armed at `now` fires again at once, deferring each time.
    [["gated-rearm-now"], "good+throw, deploy none, gate", LOOP],
    // B1: both halves missing (the write keeps the entry of the row it deleted, the minimum takes it, the empty turn
    // keeps it): the alarm fires for an entry whose row is gone, forever. With only the write half missing, the join
    // keeps the loop away (I4 still catches the stray charge, above); with only the join missing, no path in the model
    // leaves such an entry: the join and the cleanup are the defence in depth.
    [["outside-ids-kept", "min-no-join"], "mover+good, deploy none", LOOP],
    // Revision 5: an ambiguous crash that charges nothing and never runs its batches alone kills the turn forever.
    [["no-solo-after-ambiguous"], "kill+good, deploy none, multi", LOOP],
    [["retry-no-arm"], "leave+good, deploy none, operator", QUIESCENT],
  ];
  test.each(LIVENESS_ONLY)("%s, found by liveness alone", (bugs, job, property) => {
    const found = violation(bugs, job, false);
    expect(found, `liveness alone found no counterexample for ${bugs.join(" + ")}`).not.toBeNull();
    expect(found!.property).toMatch(property);
  });
});
