// `keep`: what a cache of Promises holds in a Convex function, in synchronous code. There `cache.set(id, load(ctx, id))` keeps
// a load that failed too: whoever asks for it next gets that error, and nothing is loaded again. A cache of plain values
// has no entry for a load that threw, so the next one that asks loads it again, which may answer something else.
import { heldFailure, isThenable, refuse, type SyncValue } from "./sync-value.ts";

/** What a load answered, or the error it threw: see `keep`. */
export interface Kept<T> {
  /** The answer, or throws the error: the same one each time. */
  read(): T;
}

/**
 * Runs `load` at once and holds what it returns, or the error it throws, which comes out where it is read:
 *
 * ```ts
 * const hit = cache.get(id);
 * if (hit) return hit.read();
 * const shelf = keep(() => loadShelf(ctx, id));
 * cache.set(id, shelf);
 * return shelf.read();
 * ```
 *
 * For a cache in code that catches the failure of a load and goes on. What the load wrote before it failed stays, as after
 * any error that is caught. A failure that nothing has read when the query or the mutation ends fails it with that error, as
 * a rejected Promise that nobody awaits does in Convex; one that was read once is done with.
 *
 * A load that returns a Promise is refused as `syncValue` refuses one: it throws `AsyncHandler` at once, and the query, the
 * mutation or the action it is in fails with that error, also when something catches it.
 */
export function keep<T>(load: () => T): Kept<SyncValue<T>> {
  let value: T;
  try {
    value = load();
  } catch (error) {
    const failure = heldFailure(error);
    return {
      read() {
        failure.read = true;
        throw failure.error;
      },
    };
  }
  if (isThenable(value)) refuse([value], "keep: the load returned a Promise");
  return { read: () => value as SyncValue<T> };
}
