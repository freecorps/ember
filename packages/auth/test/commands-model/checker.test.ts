/**
 * The checker itself (`checker.ts`), on small models whose states are known by hand: what makes two states one, and that
 * the kept completions answer what a completion run in full does.
 */
import { describe, expect, it } from "vitest";
import { clone, complete, completion, explore, peek, replay, type Model, type Step, type Violation } from "./checker.ts";

/** Two counters up to `max`, in a record, and a list of what was done; `down` is the completion's own step. */
interface State {
  at: { a: number; b: number };
  log: string[];
  note: { of: string } | null;
}
const initial = (): State => ({ at: { a: 0, b: 0 }, log: [], note: null });
const up = (k: "a" | "b"): Step<State> => ({ name: `up ${k}`, fault: true, run: (x, _out, c) => (x.at[k]++, void (c["ups"] = 1)) });
const down = (k: "a" | "b"): Step<State> => ({ name: `down ${k}`, run: (x) => void x.at[k]-- });
const enabled = (max: number) => (s: State): Step<State>[] => (["a", "b"] as const).flatMap((k) => [...(s.at[k] < max ? [up(k)] : []), ...(s.at[k] > 0 ? [down(k)] : [])]);
const counters = (max: number, more: Partial<Model<State>> = {}): Model<State> => ({ initial, enabled: enabled(max), finish: () => [], ...more });

describe("the shared checker: states", () => {
  it("each state once, the same with a record's fields kept apart or not; the counts are of the steps into new states", () => {
    const want = { states: 16, failing: null, counts: { ups: 15 } };
    expect(explore(counters(3))).toEqual(want);
    expect(explore(counters(3, { records: { at: {} } }))).toEqual(want);
  });

  it("states that share a canonical form count once, and the first met is explored as it is", () => {
    const seen: string[] = [];
    const r = explore(counters(3, {
      canonical: (s) => void (s.at = { a: Math.min(s.at.a, s.at.b), b: Math.max(s.at.a, s.at.b) }),
      finish: (s) => (seen.push(`${s.at.a}${s.at.b}`), []),
    }));
    expect(r.states).toBe(10);
    expect(seen.slice(0, 3)).toEqual(["00", "10", "20"]);
  });

  it("the first violation comes with a shortest path, from a step, an invariant or the end check", () => {
    const path = ["up a", "up a", "up b"];
    const bad = (s: State) => s.at.a === 2 && s.at.b === 1;
    expect(explore(counters(3, { check: (s, out) => void (bad(s) && out.push("I")) })).failing).toEqual({ path, violations: ["I"] });
    expect(explore(counters(3, { finish: (s) => (bad(s) ? ["E"] : []) })).failing).toEqual({ path, violations: ["E"] });
    const raising = (s: State) => enabled(3)(s).map((step) => ({ ...step, run: (x: State, out: Violation[]) => (step.run(x, out, {}), void (bad(x) && out.push("S"))) }));
    expect(explore(counters(3, { enabled: raising })).failing).toEqual({ path, violations: ["S"] });
    expect(replay(counters(3, { check: (s, out) => void (bad(s) && out.push("I")) }), path)).toEqual(["I"]);
  });

  it("a step's writes stay in its own copy: not in the state it starts from, nor in one a value came from", () => {
    const write: Step<State> = {
      name: "write",
      run: (x) => {
        x.note ??= { of: "x" };
        x.note.of += "!";
        x.log.push(x.note.of);
      },
    };
    const logs: string[][] = [];
    explore({ initial, enabled: (s) => (s.log.length < 3 ? [write] : []), finish: (s) => (logs.push(s.log), []) });
    expect(logs).toEqual([[], ["x!"], ["x!", "x!!"], ["x!", "x!!", "x!!!"]]);
  });

  it("what only reads cannot write, and a state gets no new field", () => {
    const run = (f: (s: State) => void, records = {}) => () => explore({ initial, enabled: () => [{ name: "s", run: f }], finish: () => [], records });
    expect(run((x) => void (peek(x).note = null))).toThrow(TypeError);
    expect(run((x) => void peek(x).log.push("w"))).toThrow(TypeError);
    expect(run((x) => void ((peek(x).at as { a: number }).a = 1), { at: {} })).toThrow(TypeError);
    expect(run((x) => void ((x as State & { more?: number }).more = 1))).toThrow(TypeError);
    expect(run((x) => void (x.at = { a: 0, b: 0, c: 0 } as State["at"]), { at: {} })).toThrow("at has no field c");
  });
});

describe("the shared checker: completions", () => {
  const model = (max: number) => ({ enabled: enabled(max) });
  /** Every state's answer, from one completion kept over all of them and from one run in full for each. */
  const both = (max: number, end: (s: State) => Violation[], budget?: number) => {
    const o = budget === undefined ? {} : { budget };
    const kept = completion(model(max), ["down"], end, o);
    const answers: Array<[string, Violation[], Violation[]]> = [];
    explore(counters(max, { finish: (s) => (answers.push([`${s.at.a}${s.at.b}`, kept(clone(s)), completion(model(max), ["down"], end, { ...o, memo: false })(clone(s))]), []) }));
    return answers;
  };

  it("answers what a completion in full does, also where only some states end well or the budget is short", () => {
    const answers = [...both(3, () => []), ...both(3, (s) => (s.log.length ? ["log"] : [])), ...both(3, () => [], 4)];
    expect(answers).toHaveLength(48);
    for (const [at, kept, full] of answers) expect(kept, at).toEqual(full);
    // 4 steps complete every state but those of 5 and 6 (32, 23 and 33), met after the ones they lead to.
    expect(answers.slice(32).filter(([, kept]) => kept.length).map(([at]) => at).sort()).toEqual(["23", "32", "33"]);
  });

  it("a completion that ends badly is not kept: every state that leads to it fails", () => {
    const stop = (s: State) => enabled(3)(s).filter((x) => x.name !== "down b");
    const kept = completion({ enabled: stop }, ["down"], (s) => (s.at.b === 2 ? ["b"] : []));
    const bad: string[] = [];
    explore(counters(3, { finish: (s) => (kept(clone(s)).length && bad.push(`${s.at.a}${s.at.b}`), []) }));
    expect(bad.sort()).toEqual(["02", "12", "22", "32"]);
  });

  it("each completed state is run once; another exploration of the model starts with none kept", () => {
    let ends = 0;
    const kept = completion(model(3), ["down"], () => (ends++, []));
    const m = counters(3, { finish: (s) => kept(clone(s)) });
    explore(m);
    expect(ends).toBe(1);
    // The same numbers stand for other values here: a state kept from before would answer for one that ends badly.
    explore({ ...m, initial: () => ({ ...initial(), log: ["x"] }) });
    expect(ends).toBe(2);
  });

  it("the invariants are checked after every step of a completion", () => {
    const check = (s: State, out: Violation[]) => void (s.at.a === 1 && out.push("one"));
    const s: State = { ...initial(), at: { a: 2, b: 0 } };
    expect(complete({ enabled: enabled(3), check }, clone(s), ["down"])).toEqual(["one (completion)"]);
    const kept = completion({ enabled: enabled(3), check }, ["down"], () => []);
    expect(explore(counters(3, { finish: (x) => kept(clone(x)) })).failing).toEqual({ path: ["up a", "up a"], violations: ["one (completion)"] });
  });
});
