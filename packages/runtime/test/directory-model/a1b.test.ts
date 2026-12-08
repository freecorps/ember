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
    // Slice 4c: a slowed client's `ready` lowers its attempt from 2 to 1 (CodeRabbit r4838031066, r4839136984).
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
    // "4c-dec" seeds only the 2 → 1 decrement (1 → 0 is a reset, "4c-reset"'s): its counterexample ends at a slowed
    // client's `ready` from attempt 2 (CodeRabbit r4839136984).
    if (bug === "4c-dec") expect(found!.trace.slice(-2).join("\n")).toMatch(/wait-ready att2 slowed[^\n]*\n {2}step {2}client:ready\n\s*client\{[^}]*\bopen att1 slowed/);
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
  test("hub: the left member's answer still in `down` keeps this tab's attempt queued; a send after it is valid (CodeRabbit r4839057786)", () => {
    type St = ReturnType<ReturnType<typeof a1bModel>["initial"]>[number];
    type M = ReturnType<typeof a1bModel>;
    // The reloaded tab: the left member's m1 out on the shared socket (held while the in-shard attempts run), m2 not
    // out. The hub path's app outcomes are fixed to success.
    const pick = (model: M) => model.initial().find((s) => s.slot[0] === 1 && s.slot[1] === 0 && s.g === 1)!;
    const step = (model: M, st: St, l: string) => model.steps(st).find((x) => x.label === l)?.next ?? (() => { throw new Error(`${l} not enabled in ${model.show(st)}`); })();
    const m1Up = (st: St) => st.up.filter((u) => (u & 3) === 1).length;
    const hubEarly = (model: M, st: St) => model.invariant(st)?.startsWith("AA1: the hub sent") === true;
    for (const client of ["v0.10.0", "4c"] as const) {
      const model = a1bModel({ client, path: "hub" });
      expect(pick(model), client).toBeDefined();
      // The shard registers and runs the left member's m1: its answer is in `down`, not yet at the hub.
      const answered = step(model, pick(model), "gate:registered");
      expect([answered.down.length, answered.ho[0], m1Up(answered)]).toEqual([1, 1, 0]);

      // (a) This tab sends m1 while that answer is in `down`: the hub queues it (slot LQ), nothing goes out.
      let st = step(model, answered, "client:send m1");
      expect([st.slot[0], st.ho[0], m1Up(st), hubEarly(model, st)]).toEqual([3, 1, 0, false]);
      // No step sends it before the hub has the answer.
      for (const x of model.steps(st)) if (!x.label.startsWith("client:recv mres m1")) expect([x.label, m1Up(x.next), hubEarly(model, x.next)]).toEqual([x.label, 0, false]);
      // The answer (a success) settles this tab's m1 from it, with no attempt of its own.
      st = step(model, st, "client:recv mres m1 ok@cur");
      expect([st.c[0], st.slot[0], st.ho[0], m1Up(st), st.v, model.invariant(st)]).toEqual([3, 0, 0, 0, 0, null]);

      // (b) The answer reaches the hub first: this tab's send goes out, a valid send, and settles m1 from the dedup row.
      st = step(model, answered, "client:recv mres m1 ok@cur");
      expect([st.c[0], st.slot[0], st.ho[0]]).toEqual([1, 0, 0]);
      st = step(model, st, "client:send m1");
      expect([st.slot[0], st.ho[0], m1Up(st), st.v, model.invariant(st)]).toEqual([2, 1, 1, 0, null]);
      st = step(model, st, "shard:recv m1@cur");
      st = step(model, st, "client:recv mres m1 ok@cur");
      expect([st.c[0], st.slot[0], st.ho[0], st.v, model.invariant(st)]).toEqual([3, 0, 0, 0, null]);

      // (a) with the seeded "hub-early": the send while the answer is in `down` is the violation.
      const bugged = a1bModel({ client, path: "hub" }, new Set(["hub-early"]));
      const early = step(bugged, step(bugged, pick(bugged), "gate:registered"), "client:send m1");
      expect([m1Up(early), hubEarly(bugged, early)]).toEqual([1, true]);
    }
  });
});
