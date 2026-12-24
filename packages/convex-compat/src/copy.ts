// What an app gives and gets, as on Convex. Internal.

/** Convex's `isSimpleObject`: an object literal, or one like it. */
function simple(x: object): boolean {
  const p = Object.getPrototypeOf(x) as { constructor?: { name?: string } } | null;
  return p === null || p === Object.prototype || p.constructor?.name === "Object";
}

/**
 * `args` as Ember encodes them: an `ArrayBuffer` is its bytes. What Convex refuses is refused here too, with its path
 * (Ember's encoder would make `{}` of a `Date`). The same object when there is nothing to change.
 */
export function wire<T>(args: T): T {
  return checked(args, "", args === undefined) as T;
}

function checked(x: unknown, path: string, absent?: boolean): unknown {
  const at = path && ` (present at path ${path})`;
  switch (typeof x) {
    case "string":
    case "number":
    case "boolean":
      return x;
    case "bigint":
      if (BigInt.asIntN(64, x) !== x) throw new Error(`BigInt ${x} does not fit into a 64-bit signed integer${at}.`);
      return x;
    case "undefined":
      if (absent) return x;
      throw new Error(`undefined is not a valid Convex value${at}.`);
    case "object": {
      if (x === null || x instanceof Uint8Array) return x;
      if (x instanceof ArrayBuffer) return new Uint8Array(x.slice(0));
      if (Array.isArray(x)) {
        // (`Array.from`: a hole is `undefined`.)
        const y = Array.from(x, (v: unknown, i) => checked(v, `${path}[${i}]`));
        return y.every((v, i) => Object.is(v, x[i])) ? x : y;
      }
      if (simple(x)) {
        const y = Object.entries(x).map(([k, v]: [string, unknown]) => {
          if (k.startsWith("$") && v !== undefined) throw new Error(`Field name ${k} starts with a '$', which is reserved${at}.`);
          return [k, checked(v, `${path}.${k}`, true)] as const;
        });
        return y.every(([k, v]) => Object.is(v, (x as Record<string, unknown>)[k])) ? x : Object.fromEntries(y);
      }
    }
  }
  throw new Error(`${(x as object).constructor?.name ?? typeof x} is not a supported Convex type${at}.`);
}

export const copy = (x: unknown): unknown =>
  typeof x !== "object" || x === null ? x : Array.isArray(x) ? x.map(copy) : x instanceof Uint8Array ? x.slice() : Object.fromEntries(Object.entries(x).map(([k, v]) => [k, copy(v)]));

const copies = new WeakMap<object, unknown>();

/**
 * The app's own copy of a result: one for each result, the same for every component. An app may change it in place
 * (`rows.reverse()`), as on Convex, where the next result shares nothing with this one; Ember's client goes on from the
 * original.
 */
export function own<T>(x: T): T {
  if (typeof x !== "object" || x === null) return x;
  let mine = copies.get(x) as object | undefined;
  if (!mine) keep(x, (mine = copy(x) as object));
  return mine as T;
}

function keep(x: object, mine: object): void {
  copies.set(x, mine).set(mine, mine);
}

/** The other way round: `x` stays the app's, and this copy of it is the client's. */
export function base<T>(x: T): T {
  if (typeof x !== "object" || x === null) return x;
  const y = copy(x) as object;
  keep(y, x);
  return y as T;
}
