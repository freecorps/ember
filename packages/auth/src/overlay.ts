/**
 * The one way this package changes an app's options or plugin objects (#497): `overlay(o, over)` is `o` with `over`'s
 * properties in place of its own, and `o` is never written.
 *
 * It is a view, not a copy, because Better Auth reads options per request through the object it was given, and an app may
 * rely on it: a getter stays one, run on `o` at each read; a method, of `o` or of its class, runs on `o`, so state on
 * `this` and `#private` fields work; a later change of `o` shows. `o` may be frozen: a write (another plugin's `init`
 * assigning a property) lands on the view, over `o`'s property. `over` may hold getters too: it is the caller's fresh
 * object, and what is written to the view is kept there. A spread of the view reads what a spread of `o` would.
 */
export function overlay<T extends object>(o: T, over: Partial<T>): T {
  const methods = new WeakMap<object, unknown>();
  /** `o`'s own value; a function is given `o` where it would see the view as `this`. */
  const original = (k: PropertyKey): unknown => {
    const v: unknown = Reflect.get(o, k);
    if (typeof v !== "function" || v === Reflect.get(Object.prototype, k)) return v;
    let m = methods.get(v);
    if (!m) methods.set(v, (m = new Proxy(v, { apply: (f, self, args) => Reflect.apply(f, self === view ? o : self, args) as unknown })));
    return m;
  };
  const write = (k: PropertyKey, value: unknown) => Reflect.defineProperty(over, k, { value, writable: true, enumerable: true, configurable: true });
  const view: T = new Proxy(over, {
    get: (t, k) => (Object.hasOwn(t, k) ? (Reflect.get(t, k) as unknown) : original(k)),
    set: (_t, k, value) => write(k, value),
    has: (t, k) => Object.hasOwn(t, k) || Reflect.has(o, k),
    // `o`'s keys first, in its order: the order can matter (`rateLimit.customRules`: the first match wins).
    ownKeys: (t) => [...new Set([...Reflect.ownKeys(o), ...Reflect.ownKeys(t)])],
    getPrototypeOf: () => Reflect.getPrototypeOf(o),
    // `o`'s properties are described as writable and configurable, as they are here, and a getter as one (not run).
    getOwnPropertyDescriptor: (t, k) => {
      const own = Reflect.getOwnPropertyDescriptor(t, k);
      const d = own ?? Reflect.getOwnPropertyDescriptor(o, k);
      if (own || !d) return d;
      const enumerable = d.enumerable ?? false;
      return "value" in d ? { value: original(k), writable: true, enumerable, configurable: true } : { get: () => original(k), set: (v) => void write(k, v), enumerable, configurable: true };
    },
    // What was put over `o` can be taken off again; `o`'s own property cannot be removed.
    deleteProperty: (t, k) => !Object.hasOwn(o, k) && Reflect.deleteProperty(t, k),
  }) as T;
  return view;
}
