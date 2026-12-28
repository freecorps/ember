/**
 * `@noble/curves/ed25519.js` for the Node suite: public keys and checks answered once per input (`once.ts`), and
 * signatures made by Node. Ed25519 signs without randomness, so both libraries give the same bytes (`noble-once.test.ts`
 * compares them). Checks stay with the library: which signatures and keys it refuses is part of what the suite tests.
 */
import { createPrivateKey, sign } from "node:crypto";
import { ed25519 as curve } from "@noble/curves/ed25519.js";
import { once } from "./once.ts";

export * from "@noble/curves/ed25519.js";

/** A PKCS #8 Ed25519 private key up to its 32 bytes (RFC 8410). */
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
/** Any other argument, a key of another length or an option among them, goes to the library. */
const native: typeof curve.sign = (message, secretKey, options) => {
  if (options !== undefined || !(message instanceof Uint8Array) || !(secretKey instanceof Uint8Array) || secretKey.length !== 32) return curve.sign(message, secretKey, options);
  return new Uint8Array(sign(null, message, createPrivateKey({ key: Buffer.concat([PKCS8, secretKey]), format: "der", type: "pkcs8" })));
};

export const ed25519: typeof curve = { ...curve, getPublicKey: once(curve.getPublicKey), verify: once(curve.verify), sign: native };
