// The model check of slice 1 (#218, docs/design/catalog.md §12.1): the checker on toy models (it must find a
// violation, a deadlock and a livelock, and stop at its budget), the sleep-set reduction preserving every reachable
// state, sub-model A1a's S jobs (every scenario, crash fault, safety and liveness, each printing its statistics), and
// the seeded bugs, each of which must produce a counterexample within 30 s at S bounds or the run fails.

import { describe, expect, test } from "vitest";
import { BudgetExceeded, check, formatStats, Violation, type Model, type Step } from "./checker.ts";
import { a1aModel, a1aSJobs, A1A_S, type A1aBug } from "./a1a.ts";

const S_BUDGET = 2_500_000;

/** A counter 0..max; `fault` steps, a `loop` back edge and a `stuck` state are switchable. */
function toy(o: { max: number; badAt?: number; loop?: boolean; stuck?: number; faultLoop?: boolean }): Model<number> {
  return {
    name: "toy",
    initial: () => [0],
    steps(n) {
      const out: Step<number>[] = [];
      if (n < o.max && n !== o.stuck) out.push({ label: "inc", actor: "a", chans: [], kind: "progress", next: n + 1 });
      if (o.loop && n === 2) out.push({ label: "back", actor: "a", chans: [], kind: "progress", next: 1 });
      if (o.faultLoop && n === 2) out.push({ label: "fail", actor: "a", chans: [], kind: "fault", next: 1 });
      if (n === o.max) out.push({ label: "stutter", actor: "a", chans: [], kind: "progress", next: n });
      return out;
    },
    canonical: (n) => ({ bytes: Uint8Array.of(n), rename: (l) => l }),
    decode: (b) => b[0]!,
    show: String,
    invariant: (n) => (n === o.badAt ? `reached ${n}` : null),
    goal: (n) => n === o.max,
    vector: [["n", o.max + 1]],
  };
}

describe("the checker", () => {
  test("finds a safety violation with its trace", () => {
    const err = (() => {
      try {
        check(toy({ max: 5, badAt: 3 }), { budget: 100 });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(Violation);
    expect((err as Violation).trace).toHaveLength(4); // init, then three steps
  });

  test("liveness: a non-goal state with no progress step is a deadlock; stuttering steps do not count", () => {
    expect(() => check(toy({ max: 5, stuck: 3 }), { budget: 100 })).toThrow(/deadlock/);
    expect(check(toy({ max: 5 }), { budget: 100 }).states).toBe(6); // the goal stutters: fine
  });

  test("liveness: a progress cycle outside the goals is a livelock; a cycle through a fault is not", () => {
    expect(() => check(toy({ max: 5, loop: true }), { budget: 100 })).toThrow(/livelock/);
    expect(check(toy({ max: 5, faultLoop: true }), { budget: 100 }).states).toBe(6);
  });

  test("stops at its budget instead of cutting silently", () => {
    expect(() => check(toy({ max: 50 }), { budget: 10 })).toThrow(BudgetExceeded);
  });
});

describe("sleep-set reduction (safety pass)", () => {
  test.each(a1aSJobs().filter((sc) => sc.version === "none"))("prunes transitions, never states: A1a %o", (sc) => {
    const off = check(a1aModel(sc, A1A_S), { budget: S_BUDGET, por: false, liveness: false });
    const on = check(a1aModel(sc, A1A_S), { budget: S_BUDGET, por: true, liveness: false });
    expect(on.states).toBe(off.states);
    expect(on.transitions).toBeLessThan(off.transitions);
  });
});

describe("A1a at S bounds (registration, gate, backoff; crash fault)", () => {
  test.each(a1aSJobs())("%o: safety and liveness", (sc) => {
    const stats = check(a1aModel(sc, A1A_S), { budget: S_BUDGET });
    console.log(formatStats(stats));
    expect(stats.states).toBeLessThanOrEqual(S_BUDGET);
  });
});

describe("seeded bugs (each must produce a counterexample within 30 s)", () => {
  const BUGS: Array<[A1aBug, RegExp]> = [
    [16, /called its bucket while its backoff period was running/],
    // D-23: the period's attempt kept in memory only; a crash forgets it and the boot calls again (reviewer A's trace).
    ["16-crash", /more than one bucket call in one period/],
    [1, /committed a gated mutation with no row/],
    [2, /rejected in the buckets layout/],
    ["bb3", /closed before its period's end/],
    ["i12", /not answered within one period/],
  ];
  test.each(BUGS)("bug %s", (bug, property) => {
    const t0 = performance.now();
    let found: Violation | null = null;
    for (const sc of a1aSJobs()) {
      try {
        check(a1aModel(sc, A1A_S, new Set([bug])), { budget: S_BUDGET, timeLimitMs: 30_000 - (performance.now() - t0) });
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

  test("D-23: with the attempt persisted, a crash after the period's call makes no second call in that period", () => {
    // Reviewer A's 13-step counterexample (S job ours/new/none) without the seed: the job passes, ghost kept across crashes.
    expect(check(a1aModel({ secret: "ours", globalMain: "new", version: "none", fault: "crash" }, A1A_S), { budget: S_BUDGET }).states).toBeGreaterThan(0);
  });
});
