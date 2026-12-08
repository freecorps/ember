// Sub-model A1b's S jobs (#218 slice 4a1, docs/design/catalog.md §12.1): client version × path and the two-held-entries
// job, each with safety and liveness, and its seeded bugs, each of which must produce a counterexample within 30 s at
// S bounds or the run fails.

import { describe, expect, test } from "vitest";
import { check, formatStats, Violation } from "./checker.ts";
import { a1bModel, a1bSJobs, type A1bBug } from "./a1b.ts";

const S_BUDGET = 2_500_000;

describe("A1b at S bounds (client order across holds and 1013 closes)", () => {
  test.each(a1bSJobs())("%o: safety and liveness", (sc) => {
    const stats = check(a1bModel(sc), { budget: S_BUDGET, timeLimitMs: 60_000 });
    console.log(formatStats(stats));
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("A1b seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[A1bBug, RegExp]> = [
    // M5: an app error named Unavailable kept pending and resent.
    [15, /I13: m1 is pending again after its final mres/],
    // BB6: a failed period drops only the first of a socket's two held entries (the two-held-entries job).
    [25, /I12: a held mutation was not answered within one period/],
    // AA1: a failed period drops the held entries without closing the socket: the client never resends m1.
    ["25-noclose", /I14: m2 ran before m1|deadlock|livelock/],
    // AA1: the hub keeps a slot across the shared socket's close.
    [27, /the hub kept a slot/],
    // AA1: a closed socket's frame enqueued after its session check.
    [28, /I14: m2 ran before m1|BB1/],
    // AA2: an alarm wake that cuts no socket; a later frame on the socket that held is held and runs first.
    [29, /I14: m2 ran before m1/],
    // Z7, AA2: held mutations in memory only; after an eviction the socket that held is never closed.
    [30, /I14: m2 ran before m1|deadlock|livelock/],
    // BB1: the drop keyed on the gate state, not the cut marker.
    [34, /I14: m2 ran before m1|BB1/],
    // Slice 4c (X-M1, AA1): the 4c client resets its reconnection attempt at `ready` after a 1013 close.
    ["4c-reset", /4c: the reconnection attempt was reset across ready after a 1013 close|4c: a slowed client's ready changed its reconnection attempt/],
    // Slice 4c: a slowed client's `ready` lowers its attempt by one (CodeRabbit r4838031066).
    ["4c-dec", /4c: a slowed client's ready changed its reconnection attempt/],
    // Slice 4c: a client that ignores the 1013 close code; only the across-closes check sees it (re-check N2).
    ["4c-noslow", /^4c: the reconnection attempt was reset across ready after a 1013 close$/],
    // AA1: the hub forwards this tab's attempt while the left member's is unanswered (CodeRabbit r4838031050).
    ["hub-early", /AA1: the hub sent an attempt while one of the same mid was unanswered/],
  ];
  test.each(BUGS)("bug %s", (bug, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of a1bSJobs()) {
      try {
        check(a1bModel(sc, new Set([bug])), { budget: S_BUDGET, timeLimitMs: 30_000 - (performance.now() - t0) });
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        found = e;
        break;
      }
    }
    expect(found, `seeded bug ${bug} produced no counterexample: the model is too weak`).not.toBeNull();
    expect(found!.property).toMatch(property);
    console.log(`seeded bug ${bug}: ${found!.property} (${found!.trace.length - 1} steps, ${Math.round(performance.now() - t0)} ms)`);
  });

  test("the 4c client keeps its reconnection attempt across `ready` after a 1013 close", () => {
    const sc = { client: "4c", path: "direct" } as const;
    const model = a1bModel(sc);
    const [init] = model.initial().filter((s) => s.c[1] === 1 && s.g === 2 && s.o[0] === 0 && s.o[1] === 0);
    expect(init).toBeDefined();
    const run = (labels: string[], st = init!) => labels.reduce((s, l) => model.steps(s).find((x) => x.label === l)?.next ?? (() => { throw new Error(`${l} not enabled in ${model.show(s)}`); })(), st);
    const s = run(["client:send m1", "shard:recv m1@cur", "gate:period ends", "gate:period's attempt failed", "client:recv close 1013@cur", "client:connect", "client:ready"]);
    expect(s.att).toBe(1); // kept across ready; the seeded "4c-reset" row shows the search catches a reset
  });
});
