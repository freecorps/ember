/** `@noble/post-quantum/ml-dsa.js` for the Node suite: keys of a seed and checks answered once per input (`once.ts`). */
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { once } from "./once.ts";

export * from "@noble/post-quantum/ml-dsa.js";
/** A key pair with no seed is random: made each time. */
const keygen = once((seed: Uint8Array) => dsa.keygen(seed));
export const ml_dsa65: typeof dsa = { ...dsa, keygen: (seed) => (seed === undefined ? dsa.keygen() : keygen(seed)), verify: once(dsa.verify) };
