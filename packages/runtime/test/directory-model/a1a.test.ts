// The model check of slice 1 (#218, docs/design/catalog.md §12.1): the checker on toy models (it must find a
// violation, a deadlock and a livelock, and stop at its budget), the sleep-set reduction preserving every reachable
// state, sub-model A1a's S jobs (every scenario, crash fault, safety and liveness, each printing its statistics), and
// the seeded bugs, each of which must produce a counterexample within 30 s at S bounds or the run fails.

import { describe, expect, test, vi } from "vitest";
import { BudgetExceeded, check, formatStats, Violation, type Model, type Step } from "./checker.ts";
import { a1aModel, a1aSJobs, A1A_S, type A1aBug } from "./a1a.ts";

const S_BUDGET = 2_500_000;

/** A counter 0..max; `fault` steps, a `loop` back edge and a `stuck` state are switchable. */
function toy(o: { max: number; badAt?: number; loop?: boolean; stuck?: number; faultLoop?: boolean; stutterAt?: number; onGoal?: () => void; bytes?: number }): Model<number> {
  return {
    name: "toy",
    initial: () => [0],
    steps(n) {
      const out: Step<number>[] = [];
      if (n < o.max && n !== o.stuck) out.push({ label: "inc", actor: "a", chans: [], kind: "progress", next: n + 1 });
      if (o.loop && n === 2) out.push({ label: "back", actor: "a", chans: [], kind: "progress", next: 1 });
      if (o.faultLoop && n === 2) out.push({ label: "fail", actor: "a", chans: [], kind: "fault", next: 1 });
      if (n === o.max || n === o.stutterAt) out.push({ label: "stutter", actor: "a", chans: [], kind: "progress", next: n });
      return out;
    },
    canonical: (n) => {
      const bytes = new Uint8Array(o.bytes ?? 1);
      bytes[0] = n;
      return { bytes, rename: (l) => l };
    },
    decode: (b) => b[0]!,
    show: String,
    invariant: (n) => (n === o.badAt ? `reached ${n}` : null),
    goal: (n) => {
      o.onGoal?.(); // (only the liveness pass asks for goals)
      return n === o.max;
    },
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

  test("liveness: a non-goal state's self-loop beside a step toward the goal is stuttering, not a livelock", () => {
    // State 2 has a progress self-loop and the step to 3 (toward the goal 5): without the stutter filter, the DFS from
    // 2 would find 2 on its own stack and report a livelock.
    expect(check(toy({ max: 5, stutterAt: 2 }), { budget: 100 }).states).toBe(6);
    // A non-goal state whose only progress step is its self-loop is still a deadlock.
    expect(() => check(toy({ max: 5, stuck: 2, stutterAt: 2 }), { budget: 100 })).toThrow(/deadlock/);
  });

  test("liveness: a progress cycle outside the goals is a livelock; a cycle through a fault is not", () => {
    expect(() => check(toy({ max: 5, loop: true }), { budget: 100 })).toThrow(/livelock/);
    expect(check(toy({ max: 5, faultLoop: true }), { budget: 100 }).states).toBe(6);
  });

  test("stops at its budget instead of cutting silently", () => {
    expect(() => check(toy({ max: 50 }), { budget: 10 })).toThrow(BudgetExceeded);
  });

  test("the time limit covers the liveness pass too", () => {
    // The clock moves only here, 5 ms for each goal that is asked: never in the safety pass, and at least once per state
    // (≥ 255 ms) in the liveness pass. By the real clock, a runner that stood still for 200 ms failed the safety pass.
    let ms = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => ms);
    try {
      const slow = toy({ max: 50, onGoal: () => void (ms += 5) });
      expect(check(slow, { budget: 100, liveness: false, timeLimitMs: 200 }).states).toBe(51);
      expect(ms).toBe(0);
      expect(() => check(slow, { budget: 100, timeLimitMs: 200 })).toThrow(/over 200 ms/);
      expect(ms).toBeGreaterThan(200);
    } finally {
      clock.mockRestore();
    }
  });

  test("the time limit covers the liveness pass itself, which asks the model for nothing", () => {
    // The clock stands still for as many readings as a run without the liveness pass takes, then jumps past the limit.
    let calls = 0;
    let still = Infinity;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (calls++ < still ? 0 : 1_000));
    try {
      check(toy({ max: 50 }), { budget: 100, liveness: false, timeLimitMs: 200 });
      still = calls;
      calls = 0;
      let goals = 0;
      const model = toy({ max: 50, onGoal: () => void goals++ });
      expect(() => check(model, { budget: 100, timeLimitMs: 200 })).toThrow(/over 200 ms/);
      // Every state's goal was asked before, in the safety pass.
      expect(goals).toBe(51);
    } finally {
      clock.mockRestore();
    }
  });

  test("the liveness pass sees the steps the reduction skips: the same verdict and count with it and without", () => {
    // Two independent actors, x and y, each counting to 2: the reduction takes one order of their steps. With `stuck`,
    // y never gets to 2, and x alone does not reach the goal.
    const grid = (stuck: boolean): Model<[number, number]> => ({
      name: "grid",
      initial: () => [[0, 0]],
      steps: ([x, y]) => [
        ...(x < 2 ? [{ label: "x", actor: "x", chans: [], kind: "progress" as const, next: [x + 1, y] as [number, number] }] : []),
        ...(y < (stuck ? 1 : 2) ? [{ label: "y", actor: "y", chans: [], kind: "progress" as const, next: [x, y + 1] as [number, number] }] : []),
      ],
      canonical: ([x, y]) => ({ bytes: Uint8Array.of(x, y), rename: (l) => l }),
      decode: (b) => [b[0]!, b[1]!],
      show: (s) => s.join(","),
      invariant: () => null,
      goal: ([x, y]) => x === 2 && y === 2,
      vector: [["x", 3], ["y", 3]],
    });
    const on = check(grid(false), { budget: 100 });
    const off = check(grid(false), { budget: 100, por: false });
    expect(on.transitions).toBeLessThan(off.transitions);
    expect([on.states, on.livenessTransitions]).toEqual([9, off.livenessTransitions]);
    for (const por of [true, false]) expect(() => check(grid(true), { budget: 100, por })).toThrow(/deadlock/);
  });

  test("liveness by its definition, on random graphs: the same verdict, and a trace that ends where it says", () => {
    let seed = 1;
    const random = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
    const found = { none: 0, deadlock: 0, livelock: 0 };
    for (let round = 0; round < 2_000; round++) {
      const n = 2 + random(6);
      const goals = new Set(Array.from({ length: 1 + random(2) }, () => random(n)));
      const edges = Array.from({ length: n }, () => Array.from({ length: random(4) }, () => ({ to: random(n), kind: random(4) ? ("progress" as const) : ("fault" as const) })));
      const model: Model<number> = {
        name: "graph",
        initial: () => [0],
        steps: (s) => edges[s]!.map(({ to, kind }, i) => ({ label: `${s}.${i}`, actor: "a", chans: [], kind, next: to })),
        canonical: (s) => ({ bytes: Uint8Array.of(s), rename: (l) => l }),
        decode: (b) => b[0]!,
        show: String,
        invariant: () => null,
        goal: (s) => goals.has(s),
        vector: [["s", n]],
      };
      // Reached: from 0 by any step. Then, by progress steps that leave the state: one with none is stuck, and one that
      // comes back to itself through states that are no goals is in a cycle.
      const reached = new Set([0]);
      for (const s of reached) for (const e of edges[s]!) reached.add(e.to);
      const progress = (s: number) => edges[s]!.filter((e) => e.kind === "progress" && e.to !== s).map((e) => e.to);
      const waiting = [...reached].filter((s) => !goals.has(s));
      const stuck = new Set(waiting.filter((s) => !progress(s).length));
      const cyclic = new Set(waiting.filter((s) => {
        const on = new Set(progress(s).filter((x) => !goals.has(x)));
        for (const x of on) for (const y of progress(x)) if (!goals.has(y)) on.add(y);
        return on.has(s);
      }));
      let error: unknown;
      try {
        expect(check(model, { budget: 100, por: false }).states).toBe(reached.size);
      } catch (e) {
        error = e;
      }
      if (!stuck.size && !cyclic.size) {
        expect(error, `round ${round}`).toBeUndefined();
        found.none++;
        continue;
      }
      expect(error, `round ${round}`).toBeInstanceOf(Violation);
      const { property, trace } = error as Violation;
      const kind = /deadlock/.test(property) ? "deadlock" : "livelock";
      const states = trace.join("\n").split("\n").flatMap((l) => /^(?:  init  | {8})(\d+)$/.exec(l)?.[1] ?? []).map(Number);
      // A deadlock's trace ends in the state that is stuck; a livelock's with the cycle.
      expect((kind === "deadlock" ? stuck : cyclic).has(states.at(-1)!), `round ${round}: ${kind} at ${states.at(-1)}`).toBe(true);
      found[kind]++;
    }
    for (const [kind, times] of Object.entries(found)) expect(times, kind).toBeGreaterThan(100);
  });

  test("a state too large for the frontier's encoding fails the run instead of corrupting it", () => {
    expect(check(toy({ max: 3, bytes: 0xffff }), { budget: 100 }).states).toBe(4);
    expect(() => check(toy({ max: 3, bytes: 0x10000 }), { budget: 100 })).toThrow(/does not fit the frontier's encoding/);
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

describe("A1a at S bounds (registration, gate, backoff; crash or eviction fault)", () => {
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
    // D-28: the answer to a crashed global:main instance's forward settles the new instance's forward of a retry.
    ["gm-fwd", /settled a forward with the answer to an earlier instance's call/],
    // 4a1 (Z7, AA2, BB3): held mutations in memory only, so an evicted shard's socket is never closed; a boot that
    // closes the sockets carrying `hold` at once instead of at the period's end.
    [30, /deadlock|livelock/],
    [35, /closed before its period's end/],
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

  test("D-23: replaying the 16-crash counterexample without the seed, the boot leaves no second call enabled in the period", () => {
    const sc = { secret: "ours", globalMain: "new", version: "none", fault: "crash" } as const;
    let trace: string[] = [];
    try {
      check(a1aModel(sc, A1A_S, new Set<A1aBug>(["16-crash"])), { budget: S_BUDGET });
    } catch (e) {
      if (!(e instanceof Violation)) throw e;
      trace = e.trace;
    }
    const labels = trace.slice(1).map((l) => /^\s+(?:step |FAULT) (.+)$/m.exec(l)![1]!);
    expect(labels.at(-2)).toBe("S#0:crash");
    expect(labels.at(-1)).toBe("S#0:attempt");
    // The same steps up to the crash in the model as it is: each is enabled, and after the crash the attempt is not.
    const model = a1aModel(sc, A1A_S);
    const replays = model.initial().map((init) => {
      let s = init;
      for (const label of labels.slice(0, -1)) {
        const st = model.steps(s).find((x) => x.label === label);
        if (!st) return null;
        s = st.next;
      }
      return s;
    });
    const ends = replays.filter((s) => s !== null);
    expect(ends.length).toBeGreaterThan(0);
    for (const s of ends) expect(model.steps(s).map((x) => x.label)).not.toContain("S#0:attempt");
  });
});
