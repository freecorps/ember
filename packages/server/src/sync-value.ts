// `syncValue(x)`: code that is synchronous because queries and mutations run it, but that an action may reach too. There a
// call on `ctx` returns a Promise, which is always truthy: `if (!ctx.auth.getUserIdentity()) throw` lets everyone in. The
// check refuses the Promise, so that such code fails where it runs instead of passing (`ember migrate convex` writes it in
// the helpers it makes synchronous, #240).
//
// The code around it may catch the error. So the refusal also marks the run, and a marked run ends with that error,
// whatever was done with it: nothing it wrote is kept, and nothing it answered goes out.
//
// - A query or a mutation runs synchronously, with its nested calls and its triggers: one slot says which is running.
// - An action does not, and other code runs between its steps. The Promises of its own `ctx` carry its run instead
//   (`actionRun`). One that its `ctx` did not make (`syncValue(fetch(url))`) only throws there.
//
// The slot lives on `globalThis` under a registered symbol, as the module-level env's does (env.ts): the app and the
// runtime may resolve two copies of this package.

import { EmberError } from "./errors.ts";

/** What a run keeps of a refusal. */
interface Mark {
  refused: EmberError | null;
}
interface SyncState extends Mark {
  /** What runs now (`query`, `authorize`, `mutation`), or null, and its name: two fields, so that a run allocates nothing. */
  running: string | null;
  fn: string;
  /** The action whose `ctx` made a Promise. */
  readonly actions: WeakMap<object, Mark>;
}
const SLOT = Symbol.for("ember.syncRun");
const state: SyncState = ((globalThis as Record<symbol, unknown>)[SLOT] as SyncState | undefined) ?? { running: null, fn: "", refused: null, actions: new WeakMap() };
(globalThis as Record<symbol, unknown>)[SLOT] = state;

const isThenable = (x: unknown): x is PromiseLike<unknown> => (typeof x === "object" || typeof x === "function") && x !== null && typeof (x as { then?: unknown }).then === "function";

const ignore = (): void => {};
/**
 * A Promise that nobody will await: its failure must not become an unhandled rejection. Only a real one, and never through
 * a `then` of its own: calling that one starts what a lazy thenable does (a query builder's, for one).
 */
function silence(x: unknown): void {
  if (!(x instanceof Promise)) return;
  try {
    Promise.prototype.then.call(x, undefined, ignore);
  } catch {
    // A subclass whose constructor is no Promise's: it has not started either.
  }
}

/** A value that is not a Promise (`never` for one). */
export type SyncValue<T> = T extends PromiseLike<unknown> ? never : T;

function refuse(promises: ReadonlyArray<PromiseLike<unknown>>): never {
  const error = new EmberError(
    "AsyncHandler",
    `syncValue() was given a Promise${state.running === null ? "" : ` in ${state.running} ${state.fn}`}: this code is synchronous, for queries and mutations, and a Promise is always truthy, so a check on it would pass for everyone. ` +
      "In an action, calls on ctx return Promises: use an async version of this function that awaits them, or call a query or a mutation with ctx.runQuery / ctx.runMutation. In a query or a mutation, call nothing async.",
  );
  for (const p of promises) silence(p);
  if (state.running !== null) state.refused ??= error;
  else {
    // Nothing says what a refused run was doing but this line, when the app catches the error.
    console.error(`ember: ${error.code}: ${error.message}`);
    // No slot says which action runs: the one whose `ctx` made the Promise is refused.
    for (const p of promises) {
      const mark = state.actions.get(p);
      if (mark) mark.refused ??= error;
    }
  }
  throw error;
}

/**
 * Returns `value`, or throws `AsyncHandler` when it is a Promise (anything with a `then`). For synchronous code that reads
 * `ctx` and may be reached by an action, where the same call returns a Promise: `const who =
 * syncValue(ctx.auth.getUserIdentity())`. Catching the error does not help the run: a query, a mutation or an action in
 * which a Promise of its `ctx` was refused ends with it, and a mutation keeps nothing it wrote.
 */
export function syncValue<T>(value: T): SyncValue<T> {
  if (isThenable(value)) refuse([value]);
  return value as SyncValue<T>;
}

/**
 * `syncValue` of each value of a list (or of what an iterator gives), and a new array of them, as `Promise.all` makes one:
 * `const [who, org] = syncValues([ctx.auth.getUserIdentity(), orgOf(ctx)])`.
 */
export function syncValues<T extends readonly unknown[] | []>(values: T): { -readonly [K in keyof T]: SyncValue<T[K]> } {
  if (isThenable(values)) refuse([values]);
  const list = [...values];
  if (list.some(isThenable)) refuse(list.filter(isThenable));
  return list as { -readonly [K in keyof T]: SyncValue<T[K]> };
}

/**
 * Runs the synchronous body of a query or a mutation (`kind` and `fn` name it in the error), its nested calls and triggers
 * included. When `syncValue` refused a Promise in it, this throws that error, also when `run` returned or threw another.
 * Host code only.
 */
export function syncRun<R>(kind: string, fn: string, run: () => R): R {
  const outer = state.running;
  const outerFn = state.fn;
  state.running = kind;
  state.fn = fn;
  let value: R | undefined;
  let failure: { thrown: unknown } | undefined;
  try {
    value = run();
  } catch (thrown) {
    failure = { thrown };
  }
  state.running = outer;
  state.fn = outerFn;
  const { refused } = state;
  if (refused) {
    // The outermost run is over: the next one is another's. (A nested one leaves it for those around it.)
    if (outer === null) state.refused = null;
    silence(value); // an async handler's: nobody gets it
    throw refused;
  }
  if (failure) throw failure.thrown;
  return value as R;
}

/** The members of an action's `ctx` whose functions return Promises of its run, besides its own functions. */
const PARTS = ["auth", "storage", "scheduler", "shards"] as const;

/**
 * Runs an action's handler. `run` gets a function that takes the action's `ctx` and gives it back with its Promises marked
 * as this action's: when `syncValue` refused one of them, this rejects with that error, whatever the handler did with it.
 * Host code only.
 */
export async function actionRun<R>(run: (own: <C extends object>(ctx: C) => C) => Promise<R> | R): Promise<R> {
  const mark: Mark = { refused: null };
  const owned = <A extends object>(api: A): A => {
    const out = { ...api } as Record<string, unknown>;
    for (const [k, f] of Object.entries(out)) {
      if (typeof f !== "function") continue;
      out[k] = (...args: unknown[]) => {
        const r = (f as (...a: unknown[]) => unknown).apply(api, args);
        if (isThenable(r)) state.actions.set(r, mark);
        return r;
      };
    }
    return out as A;
  };
  const own = <C extends object>(ctx: C): C => {
    const out = owned(ctx) as Record<string, unknown>;
    for (const k of PARTS) if (typeof out[k] === "object" && out[k] !== null) out[k] = owned(out[k]);
    return out as C;
  };
  let value: R;
  try {
    value = await run(own);
  } catch (e) {
    throw mark.refused ?? e;
  }
  if (mark.refused) throw mark.refused;
  return value;
}
