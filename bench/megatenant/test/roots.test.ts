import { expect, test } from "vitest";
import { intervals, measure } from "../roots.ts";

test("owners tile the token space with equal widths or a 1:3 pair", () => {
  for (let ranges = 1; ranges <= 1024; ranges *= 2) {
    for (const skew of ranges === 1 ? [false] : [false, true]) {
      const owners = intervals({ ranges, skew });
      const w = 65536 / ranges;
      expect(owners).toHaveLength(ranges);
      expect(owners[0]!.lo).toBe(0);
      expect(owners.at(-1)!.hi).toBe(65536);
      expect(owners.every(({ lo, hi }, i) => (i === 0 || owners[i - 1]!.hi === lo) &&
        hi - lo === (skew ? w * (i % 2 ? 1.5 : 0.5) : w))).toBe(true);
    }
  }
});

test("same requests reproduce draw counts and a full range always succeeds on the first draw", () => {
  const owners = intervals({ ranges: 4, skew: true });
  const run = () => measure(owners, 225, 64, 512);
  const first = run();
  expect(first.exhausted).toBe(0);
  expect(first.draws.max).toBeGreaterThan(1);
  expect(run().draws).toEqual(first.draws);
  expect(measure([{ lo: 0, hi: 65536 }], 225, 64, 1).draws).toEqual({ p50: 1, p99: 1, max: 1 });
  expect(() => measure(owners, 225, 63, 512)).toThrow("every owner");
});

test("an exhausted draw stops a normal run and charges the stress case for every attempt", () => {
  const owners = [{ lo: 0, hi: 1 }];
  expect(() => measure(owners, 225, 4, 3)).toThrow("exhausted at seed 225");
  expect(measure(owners, 225, 4, 3, true)).toMatchObject({ n: 4, exhausted: 4, draws: { p50: 3, p99: 3, max: 3 } });
});
