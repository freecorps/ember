import { expect, test } from "bun:test";
import { settledCount } from "./settled-count.ts";

const over = (values: Array<number | null>, o?: { same?: number; atMost?: number }) => {
  let i = 0;
  return settledCount(async () => values[Math.min(i++, values.length - 1)]!, (n) => n, async () => {}, o);
};

test("a count that went down has not settled: it goes on until it stops moving (R29's own reads)", async () => {
  expect(await over([191_803, 276_632, 265_102, 305_900, 305_900, 305_900])).toEqual({ settled: true, last: 305_900, highest: 305_900, reads: [191_803, 276_632, 265_102, 305_900, 305_900, 305_900] });
});

test("what a budget is held against is the highest read", async () => {
  expect(await over([10, 30, 20, 20, 20])).toMatchObject({ settled: true, last: 20, highest: 30 });
});

test("no answer and zero are not a settled count, and it gives up after `atMost` reads", async () => {
  expect(await over([null])).toEqual({ settled: false, last: null, highest: 0, reads: [] });
  expect(await over([0], { atMost: 5 })).toMatchObject({ settled: false, reads: [0, 0, 0, 0, 0] });
  expect(await over([1, 2, 3, 4], { atMost: 4 })).toMatchObject({ settled: false, last: 4, highest: 4 });
});
