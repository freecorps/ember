import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isTest, lowered, overBudget, scan, waitsIn } from "./check-test-waits.ts";
import budgets from "./test-waits.json";

const FILE = "packages/runtime/test/x.test.ts";
const lengths = (text: string) => waitsIn(FILE, text).map((wait) => wait.ms);

describe("check-test-waits", () => {
  test("the repo passes", () => {
    expect(overBudget(scan(join(import.meta.dir, "..")), budgets)).toEqual([]);
  }, 30_000);

  test("sees a pause, in each of its forms", () => {
    for (const code of [
      "await sleep(500);",
      "await sleep(5 * 100);",
      "await helpers.delay(500);",
      "await scheduler.wait(500);",
      "await new Promise((r) => setTimeout(r, 500));",
      "await new Promise((r) => setTimeout(() => r(), 500));",
      "await new Promise((r) => globalThis.setTimeout(() => void r(1), 5_00));",
    ])
      expect(lengths(code), code).toEqual([500]);
  });

  test("leaves alone what is no pause, short, of an unknown length, or text", () => {
    for (const code of [
      "await sleep(99);",
      "await sleep(ms);",
      "setTimeout(() => reject(new Error('hung')), 5_000);",
      "setTimeout(reject, 5_000);",
      "setTimeout(() => { socket.close(); }, 500);",
      "socket.close(500);",
      "// await sleep(500);",
      "const app = `await sleep(500);`;",
    ])
      expect(lengths(code), code).toEqual([]);
  });

  test("a wait with its reason, on the line or the one above, is not counted; one without a reason is", () => {
    expect(lengths("await sleep(500); // real time: the window itself")).toEqual([]);
    expect(lengths("// real time: a second frame would come within 300 ms\nawait sleep(500);")).toEqual([]);
    expect(lengths("await sleep(500); // real time:")).toEqual([500]);
    expect(lengths("// real time: the window itself\n\nawait sleep(500);")).toEqual([500]);
    expect(lengths("await sleep(400); // real time: this one\nawait sleep(500);")).toEqual([500]);
  });

  test("a file may have less than its budget and not more, and a new file nothing", () => {
    const found = { a: [{ line: 1, ms: 300 }, { line: 9, ms: 200 }] };
    expect(overBudget(found, { a: 500 })).toEqual([]);
    expect(overBudget(found, { a: 900 })).toEqual([]);
    expect(overBudget(found, { a: 499 })).toEqual(["a: 500 ms of fixed waits, 499 are allowed (line 1: 300, line 9: 200)"]);
    expect(overBudget(found, {})).toHaveLength(1);
  });

  test("--update lowers a budget, drops a file that has no wait left, and raises or adds none", () => {
    const found = { less: [{ line: 1, ms: 100 }], more: [{ line: 1, ms: 900 }], fresh: [{ line: 1, ms: 100 }] };
    expect(lowered(found, { less: 500, more: 500, none: 500 })).toEqual({ less: 100, more: 500 });
  });

  test("reads the files under test/, and no source", () => {
    expect([FILE, "examples/chat/test/a.tsx", "packages/auth/test/node/deep/x.ts", "apps/dashboard/test/helpers.ts"].every(isTest)).toBe(true);
    expect(["packages/runtime/src/x.ts", "packages/testing/src/due.ts", "packages/cli/test/x.json"].some(isTest)).toBe(false);
  });
});
