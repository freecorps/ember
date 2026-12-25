/**
 * What a function threw, by the error that its caller got (which has another stack, as over the wire): `convexTest` prints
 * it for a scheduled function that fails.
 * @internal
 */
export const thrown = new WeakMap<object, unknown>();
