// @vitest-environment node
import { expect, test, vi } from "vitest";
import { loggerOf } from "../src/logger.ts";

const NAMES = ["debug", "log", "warn", "error"] as const;

test("Convex's `logger` and `verbose`: what reaches the console", () => {
  const spies = NAMES.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
  /** The console's methods that each of a logger's four, called once, ends in. */
  const said = (...args: Parameters<typeof loggerOf>) => {
    const logger = loggerOf(...args);
    logger.logVerbose("v");
    logger.log("l");
    logger.warn("w");
    logger.error("e", 1);
    return spies.flatMap((spy, i) => spy.mock.calls.splice(0).map((c) => [NAMES[i], ...c]));
  };
  const all = [["log", "l"], ["warn", "w"], ["error", "e", 1]];
  try {
    expect(said(undefined)).toEqual(all);
    expect(said(true, false)).toEqual(all);
    expect(said(undefined, true)).toEqual([["debug", "v"], ...all]);
    expect(said(false)).toEqual([]);
    expect(said(false, true)).toEqual([]);
    const own = { logVerbose() {}, log() {}, warn() {}, error() {} };
    expect(loggerOf(own, true)).toBe(own);
  } finally {
    vi.restoreAllMocks();
  }
});
