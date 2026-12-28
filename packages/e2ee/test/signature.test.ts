/** Domain-separated signatures: classic (Ed25519) and pq-hybrid (Ed25519 + ML-DSA-65, both required). */
import { describe, expect, it } from "vitest";
import {
  assertSignature,
  concat,
  ed25519Sign,
  ed25519Verify,
  generateSigningKeyPair,
  ML_DSA_65,
  mlDsa65Keygen,
  mlDsa65Sign,
  mlDsa65Verify,
  sign,
  signedMessage,
  SIGNATURE_SIZES,
  signingPublicKey,
  verify,
} from "../src/crypto/index.ts";
import { encodeLabeled, type Kind } from "../src/codec.ts";
import { signingKeyId } from "../src/sigchain.ts";
import { signSth, verifyIdpAssertion, verifyKtPolicy, verifySthSignature, verifyWitnessCosig } from "../src/kt/sth.ts";
import { flip, rejectsWith } from "./helpers.ts";

const msg = new TextEncoder().encode("add_device: dev_01, key 0x…");
const ctx = "sigchain:user";

describe.each(["classic", "pq-hybrid"] as const)("%s", (suite) => {
  it("signs and verifies; sizes are fixed", () => {
    const kp = generateSigningKeyPair(suite);
    expect(kp.publicKey.length).toBe(SIGNATURE_SIZES[suite].publicKey);
    expect(kp.secretKey.length).toBe(SIGNATURE_SIZES[suite].secretKey);
    expect(signingPublicKey(suite, kp.secretKey)).toEqual(kp.publicKey);
    const sig = sign(suite, kp.secretKey, ctx, msg);
    expect(sig.length).toBe(SIGNATURE_SIZES[suite].signature);
    expect(verify(suite, kp.publicKey, ctx, msg, sig)).toBe(true);
    expect(() => assertSignature(suite, kp.publicKey, ctx, msg, sig)).not.toThrow();
  });

  it("refuses another message, context, key or a flipped bit", async () => {
    const kp = generateSigningKeyPair(suite);
    const other = generateSigningKeyPair(suite);
    const sig = sign(suite, kp.secretKey, ctx, msg);
    expect(verify(suite, kp.publicKey, ctx, flip(msg, 0), sig)).toBe(false);
    expect(verify(suite, kp.publicKey, "sigchain:org", msg, sig)).toBe(false);
    expect(verify(suite, other.publicKey, ctx, msg, sig)).toBe(false);
    for (const i of [0, 31, 63, sig.length - 1]) expect(verify(suite, kp.publicKey, ctx, msg, flip(sig, i))).toBe(false);
    await rejectsWith(() => assertSignature(suite, kp.publicKey, ctx, flip(msg, 0), sig), "E2eeSignatureInvalid", { suite });
  });

  it("refuses a signature with a high bit of S or R set", () => {
    const kp = generateSigningKeyPair(suite, new Uint8Array(SIGNATURE_SIZES[suite].secretKey).fill(7));
    const sig = sign(suite, kp.secretKey, ctx, msg);
    for (const [i, bit] of [[63, 0x20], [63, 0x40], [63, 0x80], [31, 0x80]] as const) expect(verify(suite, kp.publicKey, ctx, msg, flip(sig, i, bit)), `byte ${i}, bit ${bit}`).toBe(false);
  });

  it("wrong sizes and contexts are typed errors", async () => {
    const kp = generateSigningKeyPair(suite);
    const sig = sign(suite, kp.secretKey, ctx, msg);
    await rejectsWith(() => verify(suite, kp.publicKey.slice(1), ctx, msg, sig), "E2eeInvalidInput", { what: "publicKey", reason: "length" });
    await rejectsWith(() => verify(suite, kp.publicKey, ctx, msg, sig.slice(0, -1)), "E2eeInvalidInput", { what: "signature", reason: "length" });
    await rejectsWith(() => verify(suite, kp.publicKey, ctx, msg, concat(sig, new Uint8Array(1))), "E2eeInvalidInput", { what: "signature" });
    await rejectsWith(() => sign(suite, kp.secretKey.slice(1), ctx, msg), "E2eeInvalidInput", { what: "secretKey" });
    await rejectsWith(() => sign(suite, kp.secretKey, "", msg), "E2eeInvalidInput", { what: "context" });
    await rejectsWith(() => sign(suite, kp.secretKey, "x".repeat(256), msg), "E2eeInvalidInput", { what: "context" });
    await rejectsWith(() => sign(suite, kp.secretKey, "\ud800", msg), "E2eeInvalidInput", { what: "context" });
  });

  it("is deterministic from a seed (key derivation)", () => {
    const seed = new Uint8Array(SIGNATURE_SIZES[suite].secretKey).fill(7);
    expect(generateSigningKeyPair(suite, seed).publicKey).toEqual(generateSigningKeyPair(suite, seed).publicKey);
  });
});

describe("pq-hybrid needs BOTH signatures", () => {
  const kp = generateSigningKeyPair("pq-hybrid");
  const edPk = kp.publicKey.subarray(0, 32);
  const m = signedMessage("pq-hybrid", ctx, kp.publicKey, msg);
  const good = sign("pq-hybrid", kp.secretKey, ctx, msg);
  const edPart = good.subarray(0, 64);
  const pqPart = good.subarray(64);

  it("valid Ed25519 + invalid ML-DSA is refused", () => {
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(edPart, flip(pqPart, 100)))).toBe(false);
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(edPart, new Uint8Array(pqPart.length)))).toBe(false);
  });

  it("invalid Ed25519 + valid ML-DSA is refused", () => {
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(flip(edPart, 5), pqPart))).toBe(false);
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(new Uint8Array(64), pqPart))).toBe(false);
  });

  it("an ML-DSA signature valid for the same bytes but without the domain context is refused", () => {
    const dsa = mlDsa65Keygen(kp.secretKey.subarray(32));
    const noCtx = mlDsa65Sign(dsa.secretKey, m);
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(edPart, noCtx))).toBe(false);
  });

  it("components of two valid hybrid signatures cannot be mixed", () => {
    const other = sign("pq-hybrid", kp.secretKey, ctx, flip(msg, 3));
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(edPart, other.subarray(64)))).toBe(false);
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(other.subarray(0, 64), pqPart))).toBe(false);
  });

  it("the Ed25519 component cannot be stripped and replayed as a classic signature", () => {
    // Valid raw Ed25519 over the hybrid's signed bytes…
    expect(ed25519Verify(edPk, m, edPart)).toBe(true);
    // …but not a classic signature of the same message under the same Ed25519 key (other suite label and pk bound).
    expect(verify("classic", edPk, ctx, msg, edPart)).toBe(false);
    // And a classic signature never verifies as half of a hybrid one.
    const classic = sign("classic", kp.secretKey.subarray(0, 32), ctx, msg);
    expect(verify("pq-hybrid", kp.publicKey, ctx, msg, concat(classic, pqPart))).toBe(false);
  });

  it("a signature is bound to the full composite key (one shared component is not enough)", () => {
    const other = generateSigningKeyPair("pq-hybrid");
    const mixedPk = concat(edPk, other.publicKey.subarray(32));
    const m2 = signedMessage("pq-hybrid", ctx, mixedPk, msg);
    const otherDsa = mlDsa65Keygen(other.secretKey.subarray(32));
    // An attacker holding only the ML-DSA half of `other` builds a hybrid for (kp's Ed25519, other's ML-DSA):
    // kp's original Ed25519 signature was over kp's full key, so it does not carry over.
    const forged = concat(edPart, mlDsa65Sign(otherDsa.secretKey, m2, { context: new TextEncoder().encode("ember-e2ee:sig:v1") }));
    expect(verify("pq-hybrid", mixedPk, ctx, msg, forged)).toBe(false);
    // With a fresh Ed25519 signature over m2 it would verify: binding means the Ed25519 holder must sign for that key.
    const honest = concat(ed25519Sign(kp.secretKey.subarray(0, 32), m2), forged.subarray(64));
    expect(verify("pq-hybrid", mixedPk, ctx, msg, honest)).toBe(true);
  });
});

describe("an error while a signature is checked refuses it", () => {
  const seed = new Uint8Array(32).fill(7);
  /** Bytes that throw when their length is read, as a stand-in for an error inside the signature library. */
  const unreadable = () => Object.defineProperty(new Uint8Array(1), "length", { get: () => { throw new Error("unreadable"); } });

  it("the raw checks: Ed25519 and ML-DSA-65", () => {
    const ed = generateSigningKeyPair("classic", seed);
    expect(() => unreadable().length).toThrow("unreadable");
    expect(ed25519Verify(ed.publicKey, unreadable(), ed25519Sign(seed, msg))).toBe(false);
    const dsa = mlDsa65Keygen(seed);
    expect(mlDsa65Verify(dsa.publicKey, unreadable(), mlDsa65Sign(dsa.secretKey, msg, { deterministic: true }))).toBe(false);
  });

  it("Key Transparency: a head, a cosignature, a policy and an assertion that cannot be encoded", async () => {
    const key = generateSigningKeyPair("classic", seed);
    const pinned = { suite: key.suite, publicKey: key.publicKey };
    const hash = new Uint8Array(32).fill(1);
    const sth = signSth({ logId: "users", treeSize: 2, logRoot: hash, mapRoot: hash, timestamp: 1 }, key);
    const sig = new Uint8Array(64);
    // A lone surrogate has no UTF-8: a text of the right shape that the codec refuses.
    const lone = "\ud800";
    expect(verifySthSignature(sth)).toBe(true);
    expect(verifySthSignature({ ...sth, logId: lone })).toBe(false);
    expect(verifyWitnessCosig(sth, { witnessId: lone, key: pinned, timestamp: 1, sig }, pinned)).toBe(false);
    const policy = { directoryMode: "replicated" as const, requireInitAssertion: true, orgResetWithoutQuorum: false, idpKeyIds: {}, legacyUntil: null, revision: 1 };
    expect(verifyKtPolicy({ policy, witnessId: lone, witnessKey: pinned, sig }, pinned)).toBe(false);
    const binding = { chain: "user" as const, entity: "ana", chainGen: 1, rootKey: pinned };
    await rejectsWith(() => verifyIdpAssertion({ issuer: lone, jti: "1", exp: 1, token: sig }, binding, { [lone]: pinned }), "KtUnauthenticatedHeadError", { reason: "assertion" });
  });
});

describe("a signed tree head is signed under its own context only", () => {
  const STH: Kind = { struct: [["logId", "str"], ["treeSize", "u64"], ["logRoot", "hash"], ["mapRoot", "hash"], ["timestamp", "u64"], ["keyId", "hash"]] };

  it.each(["classic", "pq-hybrid"] as const)("%s", (suite) => {
    const key = generateSigningKeyPair(suite, new Uint8Array(SIGNATURE_SIZES[suite].secretKey).fill(7));
    const logKey = { suite, publicKey: key.publicKey };
    const fields = { logId: "users", treeSize: 2, logRoot: new Uint8Array(32).fill(1), mapRoot: new Uint8Array(32).fill(2), timestamp: 1_700_000_000_000 };
    const body = encodeLabeled("ember-e2ee:v1:kt:sth", STH, { ...fields, keyId: signingKeyId(logKey) });
    const head = (context: string) => ({ ...fields, logKey, sig: sign(suite, key.secretKey, context, body) });
    expect(verifySthSignature(head("ember-e2ee:v1:kt:sth"))).toBe(true);
    for (const other of ["ember-e2ee:v1:kt:cosig", "ember-e2ee:v1:kt:policy", "ember-e2ee:v1:kt:idp-assertion", "sigchain:user", "sigchain:org"]) expect(verifySthSignature(head(other)), other).toBe(false);
    expect(verifySthSignature({ ...head("ember-e2ee:v1:kt:sth"), sig: ed25519Sign(key.secretKey.subarray(0, 32), body) })).toBe(false);
  });
});

describe("the ML-DSA-65 key expanded from a seed is wiped", () => {
  const seed = new Uint8Array(64).fill(7);
  /** The 4032-byte secret keys that `run` fills with zeros, as they were before. */
  function wiped(run: () => unknown): Uint8Array[] {
    const seen: Uint8Array[] = [];
    const fill = Uint8Array.prototype.fill;
    Object.defineProperty(Uint8Array.prototype, "fill", {
      configurable: true,
      writable: true,
      value(this: Uint8Array, value: number, start?: number, end?: number) {
        if (this.length === ML_DSA_65.secretKey && value === 0 && start === undefined && end === undefined) seen.push(this.slice());
        return fill.call(this, value, start, end);
      },
    });
    try {
      run();
    } finally {
      delete (Uint8Array.prototype as { fill?: unknown }).fill;
    }
    return seen;
  }

  it("after a signature, after one that fails, and after the public key is taken", () => {
    const expanded = mlDsa65Keygen(seed.subarray(32)).secretKey;
    expect(wiped(() => sign("pq-hybrid", seed, ctx, msg))).toContainEqual(expanded);
    expect(wiped(() => expect(() => sign("pq-hybrid", seed, "", msg)).toThrow())).toContainEqual(expanded);
    expect(wiped(() => signingPublicKey("pq-hybrid", seed))).toContainEqual(expanded);
    expect(Object.hasOwn(Uint8Array.prototype, "fill")).toBe(false);
  });
});
