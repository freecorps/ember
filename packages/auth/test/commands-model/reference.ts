/**
 * The simplest checker there is, to hold `checker.ts` to: states as plain objects, copied through JSON, their JSON as the
 * key, every end check run in full. `same` explores a model with both, without a bug and with each seeded one, and they
 * must answer the same: the states, how often each mechanism ran, the first violation with its path, and then, going on
 * past it, what is wrong at each state: so a completion kept for a state that ends badly is seen, whatever its seed's
 * first violation is.
 *
 * What both share, and what holds that: `completion`, which the models' end checks run (here on plain objects, keeping
 * nothing), is held to a simple one in `checker.test.ts`; the lineage model's canonical form, to its
 * states as they are in `../lineage-model/reference.test.ts`. A model whose end checks take a shorter way (the lineage's
 * completions reset the fields that only faults read) gives the reference the long one: `simplest`.
 */
import { describe, expect, it } from "vitest";
import { explore, type Counts, type Found, type Model, type Result, type Violation } from "./checker.ts";

/** A model's functions see plain objects here, so nothing of the checker's drafts, numbers or kept completions runs. */
function reference<S>(m: Model<S>, found: (f: Found) => void): Result {
  /** A state is its JSON; what runs on one gets a copy of its own. */
  const read = (json: string): S => JSON.parse(json) as S;
  const key = (json: string): string => {
    if (!m.canonical) return json;
    const x = read(json);
    m.canonical(x);
    return JSON.stringify(x);
  };
  const start = JSON.stringify(m.initial());
  const seen = new Set([key(start)]);
  const queue: Array<{ json: string; path: string[] }> = [{ json: start, path: [] }];
  const counts: Counts = {};
  /** The answer at the first violation: what a checker that stops there gives. */
  let stopped: Result | undefined;
  const wrong = (state: number, step: string | null, path: string[], violations: Violation[]): void => {
    if (!violations.length) return;
    stopped ??= { states: seen.size, failing: { path, violations }, counts: { ...counts } };
    found({ state, step, violations });
  };
  const first: Violation[] = [];
  m.check?.(read(start), first);
  wrong(0, null, [], first);
  for (let n = 0; n < queue.length; n++) {
    const { json, path } = queue[n]!;
    wrong(n, null, path, m.finish(read(json)));
    for (const step of m.enabled(read(json))) {
      const x = read(json);
      const out: Violation[] = [];
      const c: Counts = {};
      step.run(x, out, c);
      const to = JSON.stringify(x);
      const k = key(to);
      const known = seen.has(k);
      // The invariants of a state met before were told then.
      if (!known) m.check?.(x, out);
      wrong(n, step.name, [...path, step.name], out);
      if (known) continue;
      seen.add(k);
      for (const [name, v] of Object.entries(c)) counts[name] = (counts[name] ?? 0) + v;
      queue.push({ json: to, path: [...path, step.name] });
    }
  }
  return stopped ?? { states: seen.size, failing: null, counts };
}

/** The seeds of a model, all of them: a new one that is not listed does not compile. */
export const seeds = <Seed>(all: Record<keyof Seed, true>): Array<[string, Seed]> => [["no bug", {} as Seed], ...Object.keys(all).map((k): [string, Seed] => [k, { [k]: true } as Seed])];

/** How many states are explored after the first violation (a seed can make a space endless there). */
const PAST = 300;
/** Every violation an exploration tells, and its answer. */
function all<S>(m: Model<S>, run: (m: Model<S>, found: (f: Found) => void) => Result): { answer: Result; found: Found[] } {
  let left = Infinity;
  const found: Found[] = [];
  const answer = run({ ...m, enabled: (s) => (left-- > 0 ? m.enabled(s) : []) }, (f) => {
    if (!found.length) left = PAST;
    found.push(f);
  });
  return { answer, found };
}

export function same<S, Seed>(name: string, jobs: Record<string, (seed: Seed, simplest: boolean) => Model<S>>, bugs: Array<[string, Seed]>): void {
  describe(name, () => {
    let caught = 0;
    for (const [job, model] of Object.entries(jobs)) {
      it(`${job}: the same answer, without a bug and with each`, () => {
        for (const [bug, seed] of bugs) {
          const want = all(model(seed, true), reference);
          if (want.answer.failing) caught++;
          expect(explore(model(seed, false)), bug).toEqual(want.answer);
          expect(all(model(seed, false), (m, found) => explore(m, undefined, found)).found, bug).toEqual(want.found);
        }
      }, 60_000);
    }
    it("violations were among the answers", () => expect(caught).toBeGreaterThan(0));
  });
}
