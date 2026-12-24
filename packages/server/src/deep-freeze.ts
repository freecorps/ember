// `deepFreeze`: a constant of a module that nothing changes. One isolate serves several shards, so an object at module level
// is shared by the calls of all of them: what one tenant's call left in it, the next would read. Once it is frozen, a write
// throws, wherever it comes from.
import { isValidator } from "@freecorps/ember-values";

/**
 * Freezes each of the values, and every plain object and list in it. For the constants of a module, once it has made them:
 *
 *     export const PLANS = { free: { seats: 1, tags: ["a"] }, team: { seats: 20, tags: [] } };
 *     deepFreeze({ PLANS });
 *
 * A function, a regular expression without `g` or `y`, and a validator (`v.string()`) are left as they are. Anything else
 * would still change when it is frozen, or would stop working, and throws here, as the module loads, with the way to it: an
 * instance of a class, a `Map`, a `Set`, a `Date`, a typed array, a `Promise`.
 */
export function deepFreeze(constants: Readonly<Record<string, unknown>>): void {
  const seen = new Set<object>();
  const todo = Object.entries(constants).map(([name, value]) => ({ name, value }));
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { name, value } = next;
    if (typeof value !== "object" || value === null || seen.has(value) || isValidator(value)) continue;
    seen.add(value);
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === RegExp.prototype && !/[gy]/.test((value as RegExp).flags)) continue;
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
      const what = value instanceof RegExp ? "a regular expression with `g` or `y`" : `an instance of ${(proto as { constructor?: { name?: string } }).constructor?.name || "a class"}`;
      throw new TypeError(`deepFreeze: \`${name}\` is ${what}, which cannot be frozen. Make it in the function that uses it`);
    }
    for (const key of Reflect.ownKeys(value)) {
      const at = typeof key === "symbol" ? `[${String(key)}]` : /^\d+$/.test(key) ? `[${key}]` : `.${key}`;
      todo.push({ name: name + at, value: Object.getOwnPropertyDescriptor(value, key)!.value as unknown });
    }
    Object.freeze(value);
  }
}
