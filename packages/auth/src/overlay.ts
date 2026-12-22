/**
 * How this package changes an app's options or plugin objects (#497), which it never writes. Two cases:
 *
 * - `sectionOf(o, over)`: an ordinary object, `o`'s values read once and `over`'s in place of its own. For the sections
 *   Ember replaces at every N (`session`, `rateLimit`, `emailAndPassword`, ...), under every login: their values are
 *   fixed when the Auth DO starts.
 * - `overlay(o, over)`: a view. For what Better Auth gets as the app's own object at N = 1 and reads per request
 *   (plugins and their options, hooks, `user`): at N > 1 it must see what it would see there.
 *
 * An object read more than once through a getter needs one view for good (`viewOf`), or a write to it is lost: a
 * plugin's `init` may set a hook that denies something.
 */

/**
 * `o`'s values, each read once, with `over`'s in place of its own. The methods and accessors of `o`'s class count as
 * its own, and run on `o` (they may use `#private` fields).
 */
export function sectionOf<T extends object>(o: T | undefined, over: Partial<T>): T {
  const out = { ...o } as Record<PropertyKey, unknown>;
  for (let p: unknown = o && Reflect.getPrototypeOf(o); p && p !== Object.prototype; p = Reflect.getPrototypeOf(p)) {
    for (const k of Reflect.ownKeys(p)) {
      if (k in out) continue; // `constructor` too: every object has one
      const v: unknown = Reflect.get(o!, k);
      out[k] = typeof v === "function" ? (v.bind(o) as unknown) : v;
    }
  }
  return Object.assign(out, over) as T;
}

/** An accessor that answers `get()`; what is written to it becomes a property of the object written to. */
const settable = (k: PropertyKey, get: () => unknown, enumerable: boolean): PropertyDescriptor => ({
  get,
  set(this: object, value: unknown) {
    Object.defineProperty(this, k, { value, writable: true, enumerable, configurable: true });
  },
  enumerable,
  configurable: true,
});

/**
 * Defines `k` on `over`, for `overlay`, as `wrap` of the app's value, read each time. A value written later takes the
 * app's place inside `wrap`: Ember's part of a hook or a sender is not lost when a plugin sets its own.
 */
export function wrapped<T extends object, K extends keyof T>(over: T, k: K, read: () => T[K], wrap: (app: T[K]) => T[K]): T {
  return Object.defineProperty(over, k, {
    get: () => wrap(read()),
    set(this: T, value: T[K]) {
      wrapped(this, k, () => value, wrap);
    },
    enumerable: true,
    configurable: true,
  });
}

/**
 * `o` with `over`'s properties in place of its own. What `o` answers is read from `o` each time: a getter stays one, a
 * method (of `o` or of its class) runs on `o`, a later change of `o` shows. A write, a delete or a definition lands on
 * the view alone, also when `o` is frozen; everything else is as for an ordinary object with these properties, which
 * `test/node/overlay.test.ts` checks with random operations. Two things to know: `structuredClone` refuses any Proxy
 * (spread the view first), and a view made non-extensible or frozen no longer follows `o`'s plain values.
 *
 * `over` may hold accessors. One without a setter is replaced by what is written to it, as a plain property would be.
 */
export function overlay<T extends object>(o: T, over: Partial<T>): T {
  // What the view has of its own: `over`'s, then what was written. `o` answers for a key that is not here nor `gone`.
  const own = Object.create(Reflect.getPrototypeOf(o)) as T;
  const gone = new Set<PropertyKey>();
  const methods = new WeakMap<object, unknown>();
  for (const k of Reflect.ownKeys(over)) {
    const d = Reflect.getOwnPropertyDescriptor(over, k)!;
    Object.defineProperty(own, k, d.get && !d.set ? settable(k, d.get, d.enumerable!) : d);
  }

  /** `o`'s value; a function is given `o` where it would see the view as `this`. */
  const read = (k: PropertyKey): unknown => {
    const v: unknown = Reflect.get(o, k);
    if (typeof v !== "function" || k === "constructor" || v === Reflect.get(Object.prototype, k)) return v;
    let m = methods.get(v);
    if (!m) methods.set(v, (m = new Proxy(v, { apply: (f, self, args) => Reflect.apply(f, self === view ? o : self, args) as unknown })));
    return m;
  };
  /** Whether `o` answers for `k`. A view that is not extensible has taken all of `o`'s own properties. */
  const fromApp = (k: PropertyKey) => !Object.hasOwn(own, k) && !gone.has(k) && (Reflect.isExtensible(own) || !Object.hasOwn(o, k));
  /** `o`'s own property as the view has it: configurable, and written over the view's. A getter is not run. */
  const described = (k: PropertyKey): PropertyDescriptor | undefined => {
    const d = fromApp(k) ? Reflect.getOwnPropertyDescriptor(o, k) : undefined;
    if (!d) return undefined;
    const enumerable = d.enumerable!;
    return "value" in d ? { value: read(k), writable: true, enumerable, configurable: true } : settable(k, () => read(k), enumerable);
  };
  /** Makes `o`'s property the view's own, before an operation that changes it. */
  const take = (k: PropertyKey) => {
    const d = described(k);
    if (d) Object.defineProperty(own, k, d);
  };
  // `o`'s keys first, in its order: the order can matter.
  const keys = () => [...new Set([...Reflect.ownKeys(o).filter((k) => Object.hasOwn(own, k) || fromApp(k)), ...Reflect.ownKeys(own)])];

  const view: T = new Proxy(own, {
    get: (t, k, receiver) => (fromApp(k) ? read(k) : (Reflect.get(t, k, receiver) as unknown)),
    has: (t, k) => Reflect.has(t, k) || (fromApp(k) && Reflect.has(o, k)),
    ownKeys: keys,
    getOwnPropertyDescriptor: (t, k) => described(k) ?? Reflect.getOwnPropertyDescriptor(t, k),
    set(t, k, value, receiver) {
      if (receiver !== view) {
        // An object that inherits from the view gets a property of its own; the view keeps reading `o`.
        const d = described(k);
        return Reflect.set(d ? Object.defineProperty({}, k, d) : t, k, value, receiver);
      }
      // An accessor of `o`'s class: its setter would write where its getter, which runs on `o`, does not look.
      if (fromApp(k) && !Object.hasOwn(o, k) && k in o && !(k in Object.prototype)) {
        return Reflect.defineProperty(t, k, { value, writable: true, enumerable: true, configurable: true });
      }
      take(k);
      return Reflect.set(t, k, value, receiver);
    },
    defineProperty(t, k, d) {
      take(k);
      return Reflect.defineProperty(t, k, d);
    },
    deleteProperty(t, k) {
      const deleted = Reflect.deleteProperty(t, k);
      if (deleted && Object.hasOwn(o, k)) gone.add(k);
      return deleted;
    },
    preventExtensions(t) {
      keys().forEach(take);
      return Reflect.preventExtensions(t);
    },
  });
  return view;
}

/**
 * The view of the object `read` answers now, for a getter: the same view while the app's object is the same, so what is
 * written to it stays. `make` gets one empty object for all the reads that find none.
 */
export function viewOf<T extends object>(read: () => T | undefined, make: (o: T) => T): () => T {
  const none = {} as T;
  const views = new WeakMap<T, T>();
  return () => {
    const o = read() ?? none;
    let v = views.get(o);
    if (!v) views.set(o, (v = make(o)));
    return v;
  };
}
