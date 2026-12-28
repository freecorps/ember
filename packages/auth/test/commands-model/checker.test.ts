/**
 * The checker itself (`checker.ts`), on small models whose states are known by hand: what makes two states one, and that
 * the kept completions answer what a completion run in full does.
 */
import { describe, expect, it } from "vitest";
import { clone, completion, explore, peek, replay, type Found, type Model, type Step, type Violation } from "./checker.ts";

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

  it("a state's fields are fixed, and those of its records at any depth: none is added or deleted, all are listed", () => {
    type Deep = { of: { in: { n: number }; m: number }; k?: number };
    const start = (): Deep => ({ of: { in: { n: 1 }, m: 2 }, k: 3 });
    const run = (f: (x: Deep) => void) => () => explore<Deep>({ initial: start, enabled: () => [{ name: "s", run: f }], finish: () => [], records: { of: { in: {} } } });
    for (const [what, at] of Object.entries<(x: Deep) => object>({ state: (x) => x, record: (x) => x.of, "record in it": (x) => x.of.in }))
      for (const [how, read] of [["draft", (x: Deep) => x], ["peek", peek]] as const) {
        expect(run((x) => void ((at(read(x)) as { more: number }).more = 1)), `${what}, ${how}`).toThrow(TypeError);
        for (const k of Object.keys(at(start()))) expect(run((x) => void delete (at(read(x)) as Record<string, unknown>)[k]), `${what}, ${how}, ${k}`).toThrow(TypeError);
        run((x) => expect(JSON.stringify(at(read(x)))).toBe(JSON.stringify(at(start()))))();
      }
  });

  it("the invariants hold the initial state too", () => {
    const m = counters(1, { check: (s, out) => void (s.at.a + s.at.b === 0 && out.push("zero")) });
    expect(explore(m)).toEqual({ states: 1, failing: { path: [], violations: ["zero"] }, counts: {} });
    expect(replay(m, ["up a"])).toEqual(["zero"]);
  });

  it("told each violation, it goes on: every state, and each one's own", () => {
    const found: Found[] = [];
    const m = counters(2, { check: (s, out) => void (s.at.a === 1 && out.push("one")), finish: (s) => (s.at.b === 2 ? ["two"] : []) });
    const r = explore(m, undefined, (f) => found.push(f));
    expect(r).toEqual({ states: 9, failing: { path: ["up a"], violations: ["one"] }, counts: { ups: 8 } });
    // The states in the order they are found: 00 10 01 20 11 02 21 12 22.
    expect(found).toEqual([
      { state: 0, step: "up a", violations: ["one"] },
      { state: 1, step: "up b", violations: ["one"] },
      { state: 4, step: "up b", violations: ["one"] },
      ...[5, 7, 8].map((state) => ({ state, step: null, violations: ["two"] })),
    ].sort((x, y) => x.state - y.state));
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

  it("answers what the simplest completion does: the order, the budget, and the violations of steps, invariants and ends", () => {
    const simple = (m: Pick<Model<State>, "enabled" | "check">, order: string[], end: (s: State) => Violation[], budget: number, skip: (name: string) => boolean) => (of: State): Violation[] => {
      const s = JSON.parse(JSON.stringify(of)) as State;
      s.log = [];
      for (let ran = 0; ; ran++) {
        const out: Violation[] = [];
        if (ran > 0) m.check!(s, out);
        if (out.length) return [`${out[0]} (c)`];
        const steps = m.enabled(s).filter((x) => !x.fault && !skip(x.name));
        if (!steps.length) return end(s);
        if (ran === budget) return ["late"];
        const rank = (x: Step<State>) => (order.findIndex((k) => x.name.startsWith(k)) + order.length + 1) % (order.length + 1);
        const next = steps.reduce((a, b) => (rank(b) < rank(a) ? b : a));
        next.run(s, out, {});
        if (out.length) return [`${out[0]} (c)`];
      }
    };
    const kinds = { good: 0, step: 0, check: 0, end: 0, late: 0 };
    for (let n = 1; n <= 150; n++) {
      let seed = n;
      const rand = (to: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) % to;
      // Rules on a pair of numbers: from one place to another, some of them faults, some raising a violation.
      const rules = Array.from({ length: 14 + rand(20) }, (_, i) => ({ from: [rand(5), rand(5)], to: [rand(5), rand(5)], name: `${"xyz"[rand(3)]}${i}`, fault: i % 3 === 0, bad: rand(12) === 0 }));
      const [invariant, ends] = [rand(25), rand(5)];
      const m: Pick<Model<State>, "enabled" | "check"> = {
        enabled: (s) => rules.filter((r) => r.from[0] === s.at.a && r.from[1] === s.at.b).map((r) => ({
          name: r.name,
          fault: r.fault,
          run: (x, out) => (([x.at.a, x.at.b] = r.to as [number, number]), void (r.bad && out.push("step"))),
        })),
        check: (s, out) => void (s.at.a * 5 + s.at.b === invariant && out.push("check")),
      };
      const end = (s: State): Violation[] => (s.at.b === ends ? [`end ${s.at.a} ${s.log.length}`] : []);
      const order = ["z", "x"].slice(rand(3));
      const [budget, skip] = [2 + rand(12), (name: string) => name.endsWith("7")];
      const kept = completion(m, order, end, { budget, skip, by: "c", late: () => ["late"], begin: (s) => void (s.log = []) });
      const want = simple(m, order, end, budget, skip);
      let a = 0;
      // Every place, whatever leads there, in an order of its own.
      explore<State>({
        initial: () => ({ ...initial(), log: ["begun"] }),
        enabled: () => (a < 25 ? [0, 1, 2].map((k) => ({ name: `go ${k}`, run: (x: State) => void (x.at = { a: rand(5), b: rand(5) }) })) : []),
        finish: (s) => {
          a++;
          const v = want(s);
          expect(kept(s), `model ${n}`).toEqual(v);
          expect(s.log).toEqual(["begun"]);
          kinds[(v[0]?.split(" ")[0] ?? "good") as keyof typeof kinds]++;
          return [];
        },
        records: { at: {} },
      });
    }
    for (const [kind, times] of Object.entries(kinds)) expect(times, kind).toBeGreaterThan(50);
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
    expect(completion({ enabled: enabled(3), check }, ["down"], () => [], { memo: false })(s)).toEqual(["one (completion)"]);
    const kept = completion({ enabled: enabled(3), check }, ["down"], () => []);
    expect(explore(counters(3, { finish: (x) => kept(clone(x)) })).failing).toEqual({ path: ["up a", "up a"], violations: ["one (completion)"] });
  });
});
