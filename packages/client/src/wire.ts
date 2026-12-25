/**
 * Wire / storage JSON: the canonical tagged JSON of `@freecorps/ember-values`, same as `packages/runtime/src/wire.ts`
 * (`{"$int64":"…"}`, `{"$bytes":"<base64>"}`, `{"$float":"NaN"|"Infinity"|"-Infinity"|"-0"}`).
 */
import { base64ToBytes, decodeJson, encodeJson, encodeJsonStable, encodeOrSay, isPlainObject } from "@freecorps/ember-values";

export const stringify: (value: unknown) => string = encodeJson;
export const parse: (text: string) => unknown = decodeJson;
/** Deterministic JSON (sorted keys): the client's identity for `(fn, args)` (dedup, cache keys). Throws, with its path, for what has none. */
export const stableStringify = (value: unknown): string => encodeOrSay(encodeJsonStable, value);
/**
 * A copy of arguments (plain objects, lists and bytes; anything else as it is). By hand: Hermes has no
 * `structuredClone`, and this keeps what the wire would refuse for the frame to report.
 */
export function copyArgs<T>(x: T): T;
export function copyArgs(x: unknown): unknown {
  if (typeof x !== "object" || x === null) return x;
  if (Array.isArray(x)) return x.map(copyArgs);
  if (x instanceof Uint8Array) return new Uint8Array(x);
  return isPlainObject(x) ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, copyArgs(v)])) : x;
}
export const fromBase64: (s: string) => Uint8Array = base64ToBytes;
