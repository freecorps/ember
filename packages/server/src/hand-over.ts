// What crosses from one function to another (#614): a copy, as in Convex. Neither side sees what the other changes in it
// afterwards, nor may it change an object of the module that came with it, which the calls of every shard of the isolate share.

/** What a function answers (#616): one that returns nothing answers `null`, to every caller, as in Convex. */
export const answerOf = (value: unknown): unknown => (value === undefined ? null : value);

/**
 * @internal `ctx.runQuery(fn, args)` of a component's action, whose `null` is one that the app wrote: `undefined` when the
 * query, or one that it calls, returned nothing and the answer came out as `null`. For a security check in which `null` is
 * an answer the app chose (no key: store in clear) and a forgotten `return` is not: that one must refuse. The app's code
 * sees no difference: the queries nested in the run answer `null` for nothing, as to everyone, so what it decides by that
 * is what it decides anywhere else. Only for a component's action: the app's own `ctx.runQuery` ignores it.
 */
export const runQueryAsGiven = (ctx: { runQuery: unknown }, fn: unknown, args: unknown): Promise<unknown> =>
  (ctx.runQuery as (fn: unknown, args: unknown, o: { asGiven: true }) => Promise<unknown>)(fn, args, { asGiven: true });

/** The parts of an identity whose token fields are accessors that note the read (`watched`, functions.ts). */
export const WATCHED = new WeakSet<object>();

/** How deep a value goes before what is around it is kept, to find one that has itself in it. */
const DEEP = 64;

/**
 * A copy of `x`: plain objects, lists and bytes. A member that is `undefined` goes, as over the wire. What is no value (an
 * instance of a class, a function) stays as it is; so does all of an `x` that has itself in it, which only a function that
 * declares no `returns` can give. `isAsked`: the run has read its caller's identity, so parts of it may be in `x`: to copy
 * them is not to read the token. (Of arguments it is not asked: their check reads all of them.)
 */
export function handOver(x: unknown, isAsked = false): unknown {
  try {
    return copy(x, isAsked, 0, undefined);
  } catch {
    return x;
  }
}

/**
 * `x` without the members that are `undefined`, as over the wire. In place: only for a value that nobody else holds, such as the
 * structured clone that an RPC gives, which keeps them.
 */
export function dropUndefined<T>(x: T): T {
  try {
    drop(x);
  } catch {
    // It has itself in it: as `handOver` leaves it.
  }
  return x;
}

function drop(x: unknown): void {
  if (typeof x !== "object" || x === null) return;
  if (Array.isArray(x)) {
    for (const v of x) drop(v);
    return;
  }
  // (A clone made in another realm, as in a test runner's, has that one's `Object.prototype`.)
  const proto = Object.getPrototypeOf(x) as object | null;
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return;
  for (const k of Object.keys(x)) {
    const v = (x as Record<string, unknown>)[k];
    if (v === undefined) delete (x as Record<string, unknown>)[k];
    else drop(v);
  }
}

function copy(x: unknown, isAsked: boolean, depth: number, above: Set<object> | undefined): unknown {
  if (typeof x !== "object" || x === null) return x;
  // `new Uint8Array(x)` copies: a Node `Buffer`'s `slice()` is a view over the same memory.
  if (x instanceof Uint8Array) return new Uint8Array(x);
  const isList = Array.isArray(x);
  if (!isList) {
    const proto = Object.getPrototypeOf(x) as object | null;
    if (proto !== Object.prototype && proto !== null) return x;
  }
  if (depth >= DEEP) {
    above ??= new Set();
    if (above.has(x)) throw new TypeError("it has itself in it");
    above.add(x);
  }
  let out: unknown[] | Record<string, unknown>;
  if (isList) {
    out = new Array<unknown>(x.length);
    for (let i = 0; i < x.length; i++) out[i] = copy(x[i], isAsked, depth + 1, above);
  } else {
    const from = x as Record<string, unknown>;
    const isWatched = isAsked && WATCHED.has(x);
    out = {};
    if (isWatched) WATCHED.add(out);
    for (const k in from) {
      if (!Object.prototype.hasOwnProperty.call(from, k)) continue;
      const own = isWatched ? Object.getOwnPropertyDescriptor(from, k) : undefined;
      if (own?.get) {
        Object.defineProperty(out, k, own);
        continue;
      }
      const v = copy(from[k], isAsked, depth + 1, above);
      if (v === undefined) continue;
      if (k === "__proto__") Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
      else out[k] = v;
    }
  }
  above?.delete(x);
  return out;
}
