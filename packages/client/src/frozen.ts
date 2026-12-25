// A subscription's value is shared: every component that reads the query gets the same object, optimistic updates build
// on it, and the server's diffs are applied to it. Changed in place it goes wrong later and somewhere else, so in
// development the client freezes it and the change throws where it is made (README, "Results are read-only").

/** Not a production build. (Bundlers replace the exact text `process.env.NODE_ENV`; a page without one has no `process`.) */
const DEV = /* @__PURE__ */ (() => {
  try {
    return process.env.NODE_ENV !== "production";
  } catch {
    return false;
  }
})();

/** Only what JSON made: bytes cannot be frozen, and an instance of a class is its owner's. */
const plain = (x: object): boolean => Array.isArray(x) || Object.getPrototypeOf(x) === Object.prototype;

function freeze(x: unknown): void {
  // What is frozen was frozen here, all of it: after a diff only the changed rows are walked.
  if (typeof x !== "object" || x === null || !plain(x) || Object.isFrozen(x)) return;
  for (const v of Object.values(x)) freeze(v);
  Object.freeze(x);
}

/** Makes a value read-only, in place and all the way down, outside production builds. */
export const readOnly: (value: unknown) => void = DEV ? freeze : () => {};
/** The same for a list only: what is in it may be a plugin's. */
export const readOnlyList: (list: unknown[]) => void = DEV ? Object.freeze : () => {};
