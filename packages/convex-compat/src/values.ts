// `convex/values` (1.52.0) on a client, over Ember's validators and errors. README, "Differences".
import { isAppError } from "@freecorps/ember-client";

export { v, compareValues } from "@freecorps/ember-values";
export type {
  GenericId,
  GenericValidator,
  Infer,
  ObjectType,
  Optionality as OptionalProperty,
  PropertyValidators,
  VAny,
  VArray,
  VBoolean,
  VBytes,
  VFloat64,
  VId,
  VInt64,
  VLiteral,
  VNull,
  VObject,
  VOptional,
  VRecord,
  VString,
  VUnion,
  Validator,
} from "@freecorps/ember-values";

export type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };
export type NumericValue = bigint | number;

/** What a function takes and returns. Bytes are `Uint8Array` on Ember, not `ArrayBuffer`. */
export type Value = null | bigint | number | boolean | string | Uint8Array | Value[] | { [key: string]: undefined | Value };

/**
 * An application error: `e instanceof ConvexError` is true for every error a function threw with `defineErrors` (what
 * `ember migrate convex` makes of `throw new ConvexError(data)`), `e.data` is what it carries and `e.code` Ember's code
 * of it. An error of the server or of the network is none, as on Convex.
 */
export class ConvexError<TData> extends Error {
  override name = "ConvexError";
  constructor(readonly data: TData) {
    super(typeof data === "string" ? data : JSON.stringify(data, (_, x: unknown) => (typeof x === "bigint" ? String(x) : x)));
  }
  // (A subclass of the app's own keeps the usual meaning.)
  static override [Symbol.hasInstance](e: unknown): boolean {
    return (this === ConvexError && isAppError(e)) || Function.prototype[Symbol.hasInstance].call(this, e);
  }
}
