// `syncValue(x)`: code that is synchronous because queries and mutations run it, but that an action may reach too. There a
// call on `ctx` returns a Promise, which is always truthy: `if (!ctx.auth.getUserIdentity()) throw` lets everyone in. The
// check refuses the Promise, so that such code fails where it runs instead of passing (`ember migrate convex` writes it in
// the helpers it makes synchronous, #240).
//
// The code around it may catch the error. So the refusal also marks the run, and a marked run ends with that error,
// whatever was done with it: nothing it wrote is kept, and nothing it answered goes out. An action has no such undo: from the
// refusal on, its `ctx` throws that error, so nothing more is written with it.
//
// - A query or a mutation runs synchronously, with its nested calls and its triggers: one slot says which is running.
// - An action does not, and other code runs between its steps. The host says which one a step belongs to
//   (`setActionScope`: an AsyncLocalStorage, which this package does not import). Where it cannot (no scope, or code that
//   lost it), the action whose `ctx` made the Promise is marked: one that no `ctx` made then only throws.
//
// The slot lives on `globalThis` under a registered symbol, as the module-level env's does (env.ts): the app and the
// runtime may resolve two copies of this package.

import { EmberError } from "./errors.ts";

/** What a run keeps of a refusal. */
interface Mark {
  refused: EmberError | null;
}
/** Says which action code runs in, across its `await`s: what an `AsyncLocalStorage` does. */
export interface ActionScope {
  run<R>(mark: object | undefined, fn: () => R): R;
  getStore(): object | undefined;
}
interface SyncState extends Mark {
  /** What runs now (`query`, `authorize`, `mutation`), or null, and its name: two fields, so that a run allocates nothing. */
  running: string | null;
  fn: string;
  /** The action whose `ctx` made a Promise: asked where `scope` does not say which one runs. */
  readonly actions: WeakMap<object, Mark>;
  scope?: ActionScope | undefined;
}
const SLOT = Symbol.for("ember.syncRun");
const state: SyncState = ((globalThis as Record<symbol, unknown>)[SLOT] as SyncState | undefined) ?? { running: null, fn: "", refused: null, actions: new WeakMap() };
(globalThis as Record<symbol, unknown>)[SLOT] = state;

const isThenable = (x: unknown): x is PromiseLike<unknown> => (typeof x === "object" || typeof x === "function") && x !== null && typeof (x as { then?: unknown }).then === "function";

/**
 * Gives the scope that `actionRun` runs handlers in, for the whole isolate: `setActionScope(new AsyncLocalStorage())`. With
 * it, a refusal in an action fails that action, whatever made the Promise. Host code only.
 */
export function setActionScope(scope: ActionScope | undefined): void {
  state.scope = scope;
}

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
    const running = state.scope?.getStore() as Mark | undefined;
    for (const mark of running ? [running] : promises.map((p) => state.actions.get(p))) if (mark) mark.refused ??= error;
  }
  throw error;
}

/**
 * Returns `value`, or throws `AsyncHandler` when it is a Promise (anything with a `then`). For synchronous code that reads
 * `ctx` and may be reached by an action, where the same call returns a Promise: `const who =
 * syncValue(ctx.auth.getUserIdentity())`. Catching the error does not help the run: a query, a mutation or an action in
 * which a Promise was refused ends with it, and a mutation keeps nothing it wrote.
 */
export function syncValue<T>(value: T): SyncValue<T> {
  if (isThenable(value)) refuse([value]);
  return value as SyncValue<T>;
}

/** `syncValue` of each value of a list, and the list: `const [who, org] = syncValues([ctx.auth.getUserIdentity(), orgOf(ctx)])`. */
export function syncValues<T extends readonly unknown[] | []>(values: T): { -readonly [K in keyof T]: SyncValue<T[K]> } {
  if (isThenable(values)) refuse([values]);
  for (const v of values) if (isThenable(v)) refuse((values as readonly unknown[]).filter(isThenable));
  return values as { -readonly [K in keyof T]: SyncValue<T[K]> };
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

/** The members of an action's `ctx` whose functions it calls, besides its own functions. */
const PARTS = ["auth", "storage", "scheduler", "shards"] as const;
/** Those read when they are used: the app's bindings, Better Auth's models, what the host may only have as a Proxy. */
const OPEN = ["env", "authAdmin", "browser", "images"] as const;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/**
 * Runs an action's handler. When `syncValue` refused a Promise while it ran, this rejects with that error, whatever the
 * handler did with it, and from then on every call on its `ctx` throws it. `run` gets a function that takes the action's
 * `ctx` and gives it back as that one, with its Promises marked as this action's too, for where no scope says so
 * (`setActionScope`). Host code only.
 */
export async function actionRun<R>(run: (own: <C extends object>(ctx: C) => C) => Promise<R> | R): Promise<R> {
  const mark: Mark = { refused: null };
  const check = (): void => {
    if (mark.refused) throw mark.refused;
  };
  /** `is`: what it answers is a `ctx` too (`onShard`). */
  const call =
    (api: object, f: (...a: unknown[]) => unknown, is = false) =>
    (...args: unknown[]) => {
      check();
      const r = f.apply(api, args);
      if (isThenable(r)) state.actions.set(r, mark);
      return is && isObject(r) ? own(r) : r;
    };
  const owned = (api: object): Record<string, unknown> => {
    const out = { ...api } as Record<string, unknown>;
    for (const [k, f] of Object.entries(out)) if (typeof f === "function") out[k] = call(api, f as (...a: unknown[]) => unknown, k === "onShard");
    return out;
  };
  const open = (api: object, k: (typeof OPEN)[number]): object =>
    new Proxy(api, {
      get(target, name) {
        check();
        const x: unknown = Reflect.get(target, name);
        // (A binding is given as it is: it knows itself by its own object.)
        if (k === "env" || name === "binding") return x;
        return typeof x === "function" ? call(target, x as (...a: unknown[]) => unknown) : isObject(x) ? open(x, k) : x;
      },
    });
  const own = <C extends object>(ctx: C): C => {
    const out = owned(ctx);
    for (const k of PARTS) if (isObject(out[k])) out[k] = owned(out[k]);
    for (const k of OPEN) if (isObject(out[k])) out[k] = open(out[k], k);
    return out as C;
  };
  let value: R;
  try {
    value = await (state.scope ? state.scope.run(mark, () => run(own)) : run(own));
  } catch (e) {
    throw mark.refused ?? e;
  }
  check();
  return value;
}
