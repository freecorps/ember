// The marker of `NonRetryableError` (`/convex`): in the error itself or in its payload, so it survives the wire (a
// mutation that an action calls throws it from the shard). `@convex-dev/workpool`'s own marker and check.
export const NON_RETRYABLE = "__convexWorkpoolNonRetryable";

/** The marked object of a non-retryable error (with its message, when it has one), else null. */
export function nonRetryable(e: unknown): { message?: string } | null {
  for (const x of [e, (e as { data?: unknown } | null | undefined)?.data]) {
    if (typeof x !== "object" || x === null || (x as Record<string, unknown>)[NON_RETRYABLE] !== true) continue;
    const { message } = x as { message?: unknown };
    return typeof message === "string" ? { message } : {};
  }
  return null;
}
