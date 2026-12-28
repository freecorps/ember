/**
 * A pure function's answer, computed once per input. In the Node suite over half of the time of public keys and
 * signature checks went into inputs answered before: `sign` derives its public key again each time, and a chain's links
 * are verified by the log, by the witness and by every client of a test.
 *
 * - **The key** is the function and the bytes of every argument, each with its length (SHA-256 of them): the whole
 *   input, so an answer is never another input's. An argument that is not bytes, a flag or bytes in an options object
 *   goes to the function itself each time.
 * - **Nothing makes an answer stale**: these functions read nothing but their arguments.
 * - An answer is given as a copy (the package wipes secret keys after use), and an error is never kept.
 *
 * Only for functions with no randomness (never ML-DSA's or a KEM's). The workerd suite runs the same unit tests on the
 * library itself.
 */
import { createHash, type Hash } from "node:crypto";

type Answer = boolean | Uint8Array | { [name: string]: Uint8Array };

/** Writes `v` so that no two arguments read alike; false when it is of a kind that is not kept. */
function write(h: Hash, v: unknown): boolean {
  if (v instanceof Uint8Array) h.update(`b${v.length}:`).update(v);
  else if (v === undefined || typeof v === "boolean") h.update(`${String(v)};`);
  else if (typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
    const entries = Object.entries(v);
    h.update(`o${entries.length}:`);
    for (const [name, x] of entries) {
      h.update(`${name.length}:${name}`);
      if ((typeof x === "object" && !(x instanceof Uint8Array)) || !write(h, x)) return false;
    }
  } else return false;
  return true;
}

const copy = <R extends Answer>(r: R): R =>
  (typeof r === "boolean" ? r : r instanceof Uint8Array ? r.slice() : Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.slice()]))) as R;

export function once<A extends unknown[], R extends Answer>(fn: (...args: A) => R): (...args: A) => R {
  const answers = new Map<string, R>();
  return (...args) => {
    const h = createHash("sha256");
    h.update(`${args.length}:`);
    if (!args.every((a) => write(h, a))) return fn(...args);
    const key = h.digest("base64");
    const known = answers.get(key);
    if (known !== undefined) return copy(known);
    const answer = fn(...args);
    answers.set(key, copy(answer));
    return answer;
  };
}
