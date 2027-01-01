// The checker on histories written by hand: each kind of thing that must not happen, beside the nearest one that may.
import { describe, expect, test } from "vitest";
import type { Seen, Step } from "../src/app.ts";
import { check, type Op } from "../src/checker.ts";

const read = (k: string): Step => ({ f: "read", k });
const append = (k: string, v: number): Step => ({ f: "append", k, v });
const write = (k: string, v: number): Step => ({ f: "write", k, v });
let ids = 0;
/** A call that ran from event `begin` to `end`: its steps, each with what it gave. */
const op = (begin: number, end: number, steps: Array<[Step, Seen]>, more: Partial<Op> = {}): Op => ({ id: ids++, kind: "txn", steps: steps.map(([s]) => s), seen: steps.map(([, x]) => x), outcome: "ok", begin, end, ...more });
const lost = (begin: number, steps: Step[], outcome: "failed" | "unknown", end = Infinity): Op => ({ id: ids++, kind: "txn", steps, outcome, begin, end });
const last = (...steps: Array<[Step, Seen]>): Op => op(1000, 1001, steps, { kind: "query" });

describe("lists", () => {
  test("appends in the order that every read shows", () => {
    expect(check([op(1, 5, [[append("a0", 1), null]]), op(2, 6, [[append("a0", 2), null], [read("a0"), [1, 2]]]), op(7, 8, [[read("a0"), [1, 2]]])], last([read("a0"), [1, 2]]))).toBeNull();
  });
  test("a value twice", () => {
    expect(check([op(1, 5, [[append("a0", 1), null]])], last([read("a0"), [1, 1]]))).toMatch(/ran twice/);
  });
  test("an answered append that is gone, and one without an answer that may be", () => {
    expect(check([op(1, 5, [[append("a0", 1), null]])], last([read("a0"), []]))).toMatch(/is lost/);
    expect(check([lost(1, [append("a0", 1)], "unknown")], last([read("a0"), []]))).toBeNull();
    expect(check([lost(1, [append("a0", 1)], "unknown")], last([read("a0"), [1]]))).toBeNull();
  });
  test("what a failed mutation wrote", () => {
    expect(check([lost(1, [append("a0", 1)], "failed", 3)], last([read("a0"), [1]]))).toMatch(/that failed/);
  });
  test("a value from nowhere", () => {
    expect(check([], last([read("a0"), [9]]))).toMatch(/nobody wrote/);
  });
  test("two orders", () => {
    const writes = [op(1, 9, [[append("a0", 1), null]]), op(1, 9, [[append("a0", 2), null]])];
    expect(check([...writes, op(2, 8, [[read("a0"), [2]]])], last([read("a0"), [1, 2]]))).toMatch(/two orders/);
  });
  test("half of a mutation", () => {
    const both = op(1, 9, [[append("a0", 1), null], [append("a0", 2), null]]);
    expect(check([both, op(2, 8, [[read("a0"), [1]]])], last([read("a0"), [1, 2]]))).toMatch(/a part of/);
  });
  test("a mutation that does not see its own append", () => {
    expect(check([op(1, 5, [[append("a0", 1), null], [read("a0"), []]])], last([read("a0"), [1]]))).toMatch(/its own/);
  });
});

describe("registers", () => {
  test("each write tells what it overwrote", () => {
    expect(check([op(1, 2, [[write("w0", 1), null]]), op(3, 4, [[write("w0", 2), 1]])], last([read("w0"), 2]))).toBeNull();
  });
  test("a lost update", () => {
    expect(check([op(1, 9, [[write("w0", 1), null]]), op(1, 9, [[write("w0", 2), null]])], last([read("w0"), 2]))).toMatch(/overwrote the same/);
  });
  test("an answered write that is gone", () => {
    expect(check([op(1, 9, [[write("w0", 1), null]])], last([read("w0"), null]))).toMatch(/is lost/);
  });
  test("a value from the middle of a mutation", () => {
    const twice = op(1, 9, [[write("w0", 1), null], [write("w0", 2), 1]]);
    expect(check([twice, op(2, 8, [[read("w0"), 1]])], last([read("w0"), 2]))).toMatch(/from the middle/);
  });
});

describe("order", () => {
  test("write skew: each of two mutations misses the other's write", () => {
    const history = [op(1, 9, [[read("a0"), []], [append("a1", 1), null]]), op(1, 9, [[read("a1"), []], [append("a0", 2), null]])];
    expect(check(history, last([read("a0"), [2]], [read("a1"), [1]]))).toMatch(/no serial order/);
  });
  test("a read after an answer that does not show it, though each key alone is fine", () => {
    const wrote = op(1, 5, [[append("a0", 1), null]]);
    expect(check([wrote, op(6, 7, [[read("a0"), []]])], last([read("a0"), [1]]))).toMatch(/no serial order/);
    // At the same time it may.
    expect(check([wrote, op(5, 7, [[read("a0"), []]])], last([read("a0"), [1]]))).toBeNull();
  });
  test("two readers that see two writes in opposite orders", () => {
    const history = [
      op(1, 99, [[append("a0", 1), null]]),
      op(1, 99, [[append("a1", 2), null]]),
      op(1, 99, [[read("a0"), [1]], [read("a1"), []]]),
      op(1, 99, [[read("a0"), []], [read("a1"), [2]]]),
    ];
    expect(check(history, last([read("a0"), [1]], [read("a1"), [2]]))).toMatch(/no serial order/);
  });
});

describe("subscriptions", () => {
  const wrote = op(1, 5, [[append("a0", 1), null]]);
  const shows = (at: number, value: number[], of = 0) => op(at, at, [[read("a0"), value]], { kind: "live", of });
  test("may be old", () => {
    expect(check([wrote, shows(8, []), shows(9, [1])], last([read("a0"), [1]]))).toBeNull();
  });
  test("never go back", () => {
    expect(check([wrote, shows(4, [1]), shows(9, [])], last([read("a0"), [1]]))).toMatch(/was shown before/);
    // Another one may still be behind.
    expect(check([wrote, shows(4, [1]), shows(9, [], 1)], last([read("a0"), [1]]))).toBeNull();
  });
  test("show nothing that begins later", () => {
    expect(check([shows(1, [1]), op(3, 5, [[append("a0", 1), null]])], last([read("a0"), [1]]))).toMatch(/no serial order/);
  });
});

test("a job that is owed has to have run", () => {
  const job = (owed: boolean): Op => ({ id: ids++, kind: "job", steps: [append("a0", 1)], outcome: "unknown", begin: 1, end: Infinity, owed });
  expect(check([job(true)], last([read("a0"), []]))).toMatch(/is a job/);
  expect(check([job(false)], last([read("a0"), []]))).toBeNull();
  expect(check([job(true)], last([read("a0"), [1]]))).toBeNull();
});

test("a lost answer permits the entire transaction or none of it", () => {
  const unknown = lost(1, [append("a0", 1), append("a1", 2)], "unknown");
  expect(check([unknown], last([read("a0"), [1]], [read("a1"), []]))).toMatch(/is lost/);
  expect(check([unknown], last([read("a0"), [1]], [read("a1"), [2]]))).toBeNull();
});

test("a transaction cannot see its future writes or commit its appends backwards", () => {
  expect(check([op(1, 5, [[read("a0"), [1]], [append("a0", 1), null]])], last([read("a0"), [1]]))).toMatch(/future/);
  expect(check([op(1, 5, [[write("w0", 1), 1]])], last([read("w0"), 1]))).toMatch(/future/);
  expect(check([op(1, 5, [[append("a0", 1), null], [append("a0", 2), null]])], last([read("a0"), [2, 1]]))).toMatch(/append order/);
});
