// `runAll`: what `Promise.all` does in a Convex mutation when its failure is caught. There every element has started by
// the time one fails, and Convex runs what was started to its end: the writes of the others stay. One after another in
// synchronous code, a plain `map` stops at the first error and the elements after it never run.
import { EmberError } from "./errors.ts";

/**
 * Runs every function of the list, in order, and returns what they return. When some of them throw, the others still
 * run, and the first error is thrown at the end. For code that catches the failure and goes on
 * (`try { runAll(ids.map((id) => () => ctx.db.delete(id))) } catch { ... }`): when nothing catches it the whole mutation
 * is undone, and a plain `ids.map((id) => ctx.db.delete(id))` does the same with less work.
 */
export function runAll<const T extends readonly (() => unknown)[]>(list: T): { -readonly [K in keyof T]: T[K] extends () => infer R ? R : never } {
  const out: unknown[] = [];
  let failed: { error: unknown } | undefined;
  for (const run of list) {
    try {
      const value = run();
      if (typeof (value as { then?: unknown } | null | undefined)?.then === "function") {
        Promise.resolve(value).catch(() => {});
        throw new EmberError("AsyncHandler", "runAll: a function of the list returned a Promise: queries and mutations are synchronous");
      }
      out.push(value);
    } catch (error) {
      failed ??= { error };
    }
  }
  if (failed) throw failed.error;
  return out as never;
}
