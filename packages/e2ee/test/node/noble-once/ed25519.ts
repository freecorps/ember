/** `@noble/curves/ed25519.js` for the Node suite: public keys and checks answered once per input (`once.ts`). */
import { ed25519 as curve } from "@noble/curves/ed25519.js";
import { once } from "./once.ts";

export * from "@noble/curves/ed25519.js";
export const ed25519: typeof curve = { ...curve, getPublicKey: once(curve.getPublicKey), verify: once(curve.verify) };
