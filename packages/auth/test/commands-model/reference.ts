/**
 * The simplest checker there is, to hold `checker.ts` to: states as plain objects, copied through JSON, their JSON as the
 * key, every end check run in full. `same` explores a model with both, without a bug and with each seeded one, and they
 * must answer the same: the states, how often each mechanism ran, and the first violation with its path.
 */
import { describe, expect, it } from "vitest";
import { explore, type Counts, type Model, type Result, type Violation } from "./checker.ts";

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A model's functions see plain objects here, so nothing of the checker's drafts, numbers or kept completions runs. */
function reference<S>(m: Model<S>): Result {
  const key = (s: S): string => {
    const x = copy(s);
    m.canonical?.(x);
    return JSON.stringify(x);
  };
  const start = m.initial();
  const seen = new Set([key(start)]);
  const queue: Array<{ st: S; path: string[] }> = [{ st: start, path: [] }];
  const counts: Counts = {};
  const answer = (failing: Result["failing"]): Result => ({ states: seen.size, failing, counts });
  for (const { st, path } of queue) {
    const fin = m.finish(copy(st));
    if (fin.length) return answer({ path, violations: fin });
    for (const step of m.enabled(st)) {
      const x = copy(st);
      const out: Violation[] = [];
      const c: Counts = {};
      step.run(x, out, c);
      m.check?.(x, out);
      if (out.length) return answer({ path: [...path, step.name], violations: out });
      const k = key(x);
      if (seen.has(k)) continue;
      seen.add(k);
      for (const [n, v] of Object.entries(c)) counts[n] = (counts[n] ?? 0) + v;
      queue.push({ st: x, path: [...path, step.name] });
    }
  }
  return answer(null);
}

/** The seeds of a model, all of them: a new one that is not listed does not compile. */
export const seeds = <Seed>(all: Record<keyof Seed, true>): Array<[string, Seed]> => [["no bug", {} as Seed], ...Object.keys(all).map((k): [string, Seed] => [k, { [k]: true } as Seed])];

export function same<S, Seed>(name: string, jobs: Record<string, (seed: Seed) => Model<S>>, all: Array<[string, Seed]>): void {
  describe(name, () => {
    let caught = 0;
    for (const [job, model] of Object.entries(jobs)) {
      it(`${job}: the same answer, without a bug and with each`, () => {
        for (const [bug, seed] of all) {
          const want = reference(model(seed));
          if (want.failing) caught++;
          expect(explore(model(seed)), bug).toEqual(want);
        }
      }, 60_000);
    }
    it("violations were among the answers", () => expect(caught).toBeGreaterThan(0));
  });
}
