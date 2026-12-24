// Sets that are made of each other (src/migrate/knots.ts): what each holds, whichever is asked first, and what that costs.
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { Knots } from "../src/migrate/knots.ts";

/** A node has `own` and, of each node that it asks for, what `as` makes of that one's (a call gives other names; it may drop some). */
interface Node {
  own: number[];
  asks: Array<{ to: number; as: (x: number) => number | undefined }>;
}
/** What each has, found the plain way: all of them again and again until none has more. */
const plain = (nodes: readonly Node[]): number[][] => {
  const all = nodes.map((n) => new Set(n.own));
  for (let before = -1, size = 0; size !== before; ) {
    before = size;
    nodes.forEach((n, i) => n.asks.forEach(({ to, as }) => [...all[to]!].forEach((x) => as(x) !== undefined && all[i]!.add(as(x)!))));
    size = all.reduce((m, s) => m + s.size, 0);
  }
  return all.map((s) => [...s].sort((x, y) => x - y));
};
/** Asks for one node; `asked` counts how many times one was looked into. */
const asker = (nodes: readonly Node[]) => {
  const knots = new Knots<number>();
  const known = new Map<Node, ReadonlySet<number>>();
  const count = { asked: 0 };
  const ask = (i: number): ReadonlySet<number> =>
    knots.ask(known, nodes[i]!, (all) => {
      count.asked++;
      for (const x of nodes[i]!.own) all.add(x);
      for (const { to, as } of nodes[i]!.asks) for (const x of ask(to)) as(x) !== undefined && all.add(as(x)!);
    });
  return { count, knots, ask: (i: number) => [...ask(i)].sort((x, y) => x - y) };
};
const same = (x: number) => x;

describe("sets that are made of each other", () => {
  it("random graphs: each has the same whichever is asked first, and it is all that there is", () => {
    const random = seededRandom(7);
    const int = (n: number) => Math.floor(random() * n);
    let tied = 0;
    for (let g = 0; g < 400; g++) {
      const n = 2 + int(8);
      const nodes: Node[] = Array.from({ length: n }, () => ({
        own: Array.from({ length: int(3) }, () => int(12)),
        asks: Array.from({ length: int(4) }, () => {
          const [from, to, lost] = [int(12), int(12), int(12)];
          return { to: int(n), as: random() < 0.5 ? same : (x: number) => (x === from ? to : x === lost ? undefined : x) };
        }),
      }));
      const want = plain(nodes);
      for (let first = 0; first < n; first++) {
        const { ask, count } = asker(nodes);
        // (All of them, from `first` on: what is kept of the one is right for the next.)
        for (let i = 0; i < n; i++) expect(ask((first + i) % n), `graph ${g}, ${(first + i) % n} after ${first}`).toEqual(want[(first + i) % n]);
        if (count.asked > n) tied++;
      }
    }
    expect(tied).toBeGreaterThan(400);
  });
  it("asks for each once where there is no circle, however many ways lead to it", () => {
    const { ask, count } = asker(Array.from({ length: 60 }, (_, i) => ({ own: [i], asks: [1, 2, 3].filter((k) => i + k < 60).map((k) => ({ to: i + k, as: same })) })));
    expect(ask(0)).toHaveLength(60);
    expect(count.asked).toBe(60);
  });
  it("asks for each of a circle a few times, however many ways lead round it", () => {
    const { ask, count } = asker(Array.from({ length: 60 }, (_, i) => ({ own: [i], asks: [1, 2, 3, 7].map((k) => ({ to: (i + k) % 60, as: same })) })));
    for (let i = 0; i < 60; i++) expect(ask(i)).toHaveLength(60);
    expect(count.asked).toBeLessThan(60 * 5);
  });
  it("says when what was asked is not all there yet", () => {
    const knots = new Knots<number>();
    const known = new Map<object, ReadonlySet<number>>();
    const [a, b] = [{}, {}];
    const cuts: boolean[] = [];
    knots.ask(known, a, (all) => {
      all.add(1);
      cuts.push(knots.isCut(() => void knots.ask(known, a, () => undefined)), knots.isCut(() => void knots.ask(known, b, (of) => void of.add(2))));
    });
    // (Asked twice, for it came to itself.)
    expect(cuts).toEqual([true, false, true, false]);
    expect(knots.isCut(() => void knots.ask(known, a, () => undefined))).toBe(false);
  });
});
