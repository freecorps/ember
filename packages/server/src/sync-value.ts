// `syncValue(x)`: code that is synchronous because queries and mutations run it, but that an action may reach too. There a
// call on `ctx` returns a Promise, which is always truthy: `if (!ctx.auth.getUserIdentity()) throw` lets everyone in. The
// check refuses the Promise, so that such code fails where it runs instead of passing (`ember migrate convex` writes it in
// the helpers it makes synchronous, #240).
//
// The code around it may catch the error. So the refusal also marks the run, and a marked run ends with that error,
// whatever was done with it: nothing it wrote is kept, and nothing it answered goes out. An action has no such undo: from the
// refusal on, every use of its `ctx` fails with that error, so nothing more is written with it.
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
  /** The failures that `keep` holds of the function that runs now, read or not (keep.ts); null: none yet. */
  unread?: Failure[] | null;
}
/** A load that failed under `keep`. */
interface Failure {
  error: unknown;
  read: boolean;
}
const SLOT = Symbol.for("ember.syncRun");
const state: SyncState = ((globalThis as Record<symbol, unknown>)[SLOT] as SyncState | undefined) ?? { running: null, fn: "", refused: null, actions: new WeakMap() };
(globalThis as Record<symbol, unknown>)[SLOT] = state;

export const isThenable = (x: unknown): x is PromiseLike<unknown> => (typeof x === "object" || typeof x === "function") && x !== null && typeof (x as { then?: unknown }).then === "function";

/**
 * Gives the scope that `actionRun` runs handlers in, for the whole isolate: `setActionScope(new AsyncLocalStorage())`. With
 * it, a refusal in an action fails that action, whatever made the Promise. Host code only.
 */
export function setActionScope(scope: ActionScope | undefined): void {
  state.scope = scope;
}

/**
 * Runs what is not the action's own code, though it is called in its scope: a query or a mutation run in the same isolate,
 * whose handler may go on by mistake after it returned. What is refused there is not the action's. Host code only.
 */
export function outsideAction<R>(run: () => R): R {
  return state.scope ? state.scope.run(undefined, run) : run();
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

/** Notes that `keep` holds a failure: the query or the mutation that runs now ends with it, unless something reads it (`read`). */
export function heldFailure(error: unknown): Failure {
  const failure: Failure = { error, read: false };
  if (state.running !== null) (state.unread ??= []).push(failure);
  return failure;
}
/** Throws the first failure that `keep` held and nothing read. */
function throwUnread(held: Failure[] | null | undefined): void {
  const left = held?.find((f) => !f.read);
  if (left) throw left.error;
}
/**
 * Runs a nested `ctx.runMutation`, whose own failures under `keep` are its own: one that nothing read fails that call, as in
 * Convex, where each call is a function by itself. Host code only.
 */
export function keepScope<R>(run: () => R): R {
  const outer = state.unread;
  state.unread = null;
  try {
    const value = run();
    throwUnread(state.unread);
    return value;
  } finally {
    state.unread = outer ?? null;
  }
}

/** A value that is not a Promise (`never` for one). */
export type SyncValue<T> = T extends PromiseLike<unknown> ? never : T;

/** `what`: who was given it, as the error says. (`runAll` refuses here too, so that a `catch` around it does not help the run.) */
export function refuse(promises: ReadonlyArray<PromiseLike<unknown>>, what = "syncValue() was given a Promise"): never {
  const error = new EmberError(
    "AsyncHandler",
    `${what}${state.running === null ? "" : ` in ${state.running} ${state.fn}`}: this code is synchronous, for queries and mutations, and a Promise is always truthy, so a check on it would pass for everyone. ` +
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
 * So it does with a failure that `keep` holds and nothing read, when `run` returned. Host code only.
 */
export function syncRun<R>(kind: string, fn: string, run: () => R): R {
  const outer = state.running;
  const outerFn = state.fn;
  const outerUnread = state.unread;
  state.running = kind;
  state.fn = fn;
  state.unread = null;
  let value: R | undefined;
  let failure: { thrown: unknown } | undefined;
  try {
    value = run();
  } catch (thrown) {
    failure = { thrown };
  }
  const held = state.unread as Failure[] | null; // (`run` may have set it)
  state.running = outer;
  state.fn = outerFn;
  state.unread = outerUnread ?? null;
  const { refused } = state;
  if (refused) {
    // The outermost run is over: the next one is another's. (A nested one leaves it for those around it.)
    if (outer === null) state.refused = null;
    silence(value); // an async handler's: nobody gets it
    throw refused;
  }
  if (failure) throw failure.thrown;
  // (An async handler's: it has not ended, and the host refuses it.)
  if (held && !isThenable(value)) throwUnread(held);
  return value as R;
}

/** The members of an action's `ctx` whose functions it calls, besides its own functions. */
const PARTS = ["auth", "storage", "scheduler", "shards", "tokens"] as const;
/** Those read when they are used: Better Auth's models, what the host may only have as a Proxy. */
const OPEN = ["authAdmin", "browser", "images"] as const;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/** `env`, whose reads run `check` first. (A binding is given as it is: it knows itself by its own object.) */
const guardEnv = (env: object, check: () => void): object =>
  new Proxy(env, {
    get: (t, k) => (check(), Reflect.get(t, k)),
    has: (t, k) => (check(), Reflect.has(t, k)),
    ownKeys: (t) => (check(), Reflect.ownKeys(t)),
    getOwnPropertyDescriptor: (t, k) => (check(), Reflect.getOwnPropertyDescriptor(t, k)),
  });
/**
 * One guard for each env object, for every action: apps know what they build from an env (an SDK's client) by that object. It
 * asks the scope which action reads.
 */
const envs = new WeakMap<object, object>();
function sharedEnv(env: object): object {
  let out = envs.get(env);
  if (!out)
    envs.set(
      env,
      (out = guardEnv(env, () => {
        const mark = state.scope?.getStore() as Mark | undefined;
        if (mark?.refused) throw mark.refused;
      })),
    );
  return out;
}

/**
 * Runs an action's handler. When `syncValue` refused a Promise while it ran, this rejects with that error, whatever the
 * handler did with it, and from then on nothing of its `ctx` works: a function that answers with a Promise rejects with that
 * error, `onShard` and reads throw it. `run` gets a function that takes the action's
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
      if (mark.refused) {
        if (is) throw mark.refused;
        // As a call that failed. One that nobody awaits is no unhandled rejection: without the refusal there was none.
        const failed = Promise.reject(mark.refused);
        silence(failed);
        return failed;
      }
      const r = f.apply(api, args);
      if (isThenable(r)) state.actions.set(r, mark);
      return is && isObject(r) ? own(r) : r;
    };
  const owned = (api: object): Record<string, unknown> => {
    const out = { ...api } as Record<string, unknown>;
    for (const [k, f] of Object.entries(out)) if (typeof f === "function") out[k] = call(api, f as (...a: unknown[]) => unknown, k === "onShard");
    return out;
  };
  // (Over an object of its own: a Proxy over a frozen `api` may only give its members as they are.)
  const open = (api: object): object => {
    /** What each member was given as: the same one twice is the same twice. */
    const given = new WeakMap<object, unknown>();
    const read = (name: PropertyKey): unknown => {
      check();
      const x: unknown = Reflect.get(api, name);
      if (name === "binding" || !(isObject(x) || typeof x === "function")) return x;
      if (!given.has(x)) given.set(x, typeof x === "function" ? call(api, x as (...a: unknown[]) => unknown) : open(x));
      return given.get(x);
    };
    return new Proxy(
      {},
      {
        get: (_t, name) => read(name),
        set: (_t, name, value) => Reflect.set(api, name, value),
        has: (_t, name) => (check(), Reflect.has(api, name)),
        ownKeys: () => (check(), Reflect.ownKeys(api)),
        getPrototypeOf: () => Reflect.getPrototypeOf(api),
        getOwnPropertyDescriptor: (_t, name) => {
          const d = Reflect.getOwnPropertyDescriptor(api, name);
          return d && { value: read(name), writable: true, enumerable: d.enumerable === true, configurable: true };
        },
      },
    );
  };
  const own = <C extends object>(ctx: C): C => {
    const out = owned(ctx);
    for (const k of PARTS) if (isObject(out[k])) out[k] = owned(out[k]);
    for (const k of OPEN) if (isObject(out[k])) out[k] = open(out[k]);
    if (isObject(out.env)) out.env = state.scope ? sharedEnv(out.env) : guardEnv(out.env, check);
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
