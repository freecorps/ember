/**
 * Second review round of PR 1 (docs/design/e2ee.md §3.2): range checks of the byte helpers, scrypt's progress
 * callback, `isE2eeError` on foreign errors, the canonical `files` guard and `sealToPublicKey`'s key sizes. Node and
 * workerd.
 */
import { describe, expect, it } from "vitest";
import { AppError, defineErrors } from "@freecorps/ember-server";
import { v } from "@freecorps/ember-values";
import { e2eeErrors, isE2eeError } from "../src/index.ts";
import { isE2eeEnvelope } from "../src/envelope.ts";
import { sealEnvelope, type E2eeDocContext } from "../src/envelope-crypto.ts";
import { fail } from "../src/errors.ts";
import { sealToPublicKey } from "../src/seal.ts";
import { deriveScryptKey, generateHpkeKeyPair, hkdfExpand, HPKE_CLASSIC, HPKE_PQ_HYBRID, randomBytes, validateScryptParams, type ScryptParams } from "../src/crypto/index.ts";
import { i2osp } from "../src/crypto/bytes.ts";
import { rejectsWith } from "./helpers.ts";

const doc: E2eeDocContext = { shard: "org:acme", table: "messages", docId: "msg_01" };

describe("i2osp", () => {
  it("encodes values that fit and refuses the rest (no silent truncation)", async () => {
    expect(Array.from(i2osp(0x0102, 2))).toEqual([1, 2]);
    expect(Array.from(i2osp(255, 1))).toEqual([255]);
    expect(Array.from(i2osp(Number.MAX_SAFE_INTEGER, 12)).slice(4)).toEqual([0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    for (const [value, length] of [[256, 1], [65536, 2], [-1, 2], [1.5, 2], [Number.NaN, 2], [2 ** 53, 12], [1, -1], [1, 1.5]] as const) {
      await rejectsWith(() => i2osp(value, length), "E2eeInvalidInput", { what: "length", reason: "range" });
    }
  });
});

describe("scrypt", () => {
  const params = (N: number): ScryptParams => ({ kdf: "scrypt", N, r: 8, p: 1, dkLen: 32, salt: new Uint8Array(16) });

  it("N must be a power of two below 2^30 (the 32-bit bitwise test is bounded first)", async () => {
    for (const N of [2 ** 32 + 2 ** 16, 2 ** 33, 2 ** 53 - 1, 2 ** 52, 3 * 2 ** 16]) {
      await rejectsWith(() => validateScryptParams(params(N), { maxMemory: 2 ** 30 }), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    }
    expect(() => validateScryptParams(params(2 ** 16))).not.toThrow();
  });

  it("a progress callback that throws or rejects fails the derivation, typed, with no unhandled rejection", async () => {
    // Each aborts on the first ticks: no full derivation runs here.
    await rejectsWith(deriveScryptKey("pw", params(2 ** 16), { onProgress: () => { throw new Error("SECRET"); } }), "E2eeCryptoFailed", { stage: "kdf" });
    await rejectsWith(deriveScryptKey("pw", params(2 ** 16), { onProgress: async () => { throw new Error("SECRET"); } }), "E2eeCryptoFailed", { stage: "kdf" });
    await rejectsWith(deriveScryptKey("pw", params(2 ** 16), { onProgress: () => Promise.reject(new Error("SECRET")) }), "E2eeCryptoFailed", { stage: "kdf" });
    await rejectsWith(deriveScryptKey("pw", params(2 ** 16), { onProgress: 1 as never }), "E2eeInvalidInput", { what: "scryptParams", reason: "type" });
  });
});

describe("hkdfExpand", () => {
  it("refuses unsafe integer lengths", async () => {
    for (const n of [1e300, 2 ** 53, Number.POSITIVE_INFINITY]) await rejectsWith(() => hkdfExpand(new Uint8Array(32), new Uint8Array(0), n), "E2eeInvalidInput", { what: "length", reason: "range" });
  });
});

describe("isE2eeError", () => {
  it("ours (thrown or as received over the wire) are; a foreign AppError with one of our codes and other data or message is not", () => {
    const own = fail("E2eeDecryptFailed", { stage: "payload", scope: "s", epoch: 1 });
    expect(isE2eeError(own)).toBe(true);
    const wire = JSON.parse(JSON.stringify({ kind: "app", code: "E2eeDecryptFailed", message: "e2ee: decryption failed", data: { stage: "payload", scope: "s", epoch: 1 } })) as unknown;
    expect(isE2eeError(wire)).toBe(true);
    const foreign = defineErrors({ E2eeDecryptFailed: { data: v.object({ stage: v.string(), dek: v.string() }), message: "e2ee: decryption failed" } });
    expect(isE2eeError(foreign.E2eeDecryptFailed({ stage: "payload", dek: "00ff00ff" }))).toBe(false);
    expect(isE2eeError(new AppError("E2eeDecryptFailed", "e2ee: decryption failed, passphrase hunter2", { stage: "payload" }))).toBe(false);
    expect(isE2eeError(new AppError("E2eeDecryptFailed", "e2ee: decryption failed", { stage: "not-a-stage" }))).toBe(false);
    expect(isE2eeError(new AppError("E2eeKeyMissing", "e2ee: no key for this scope and epoch", { scope: "s".repeat(600), epoch: 1, wkm: "scope-aes-gcm" }))).toBe(false);
    const throwing = { kind: "app", get code(): string { throw new Error("SECRET"); } };
    expect(isE2eeError(throwing)).toBe(false);
  });

  it("the data validators carry the same bound as fail (512)", () => {
    expect(() => e2eeErrors.E2eeKeyMissing({ scope: "s".repeat(513), epoch: 1, wkm: "scope-aes-gcm" })).toThrow();
    expect(() => e2eeErrors.E2eeDecryptFailed({ stage: "payload", table: "t".repeat(513) })).toThrow();
    expect(() => e2eeErrors.E2eeKeyMissing({ scope: "s".repeat(512), epoch: 1, wkm: "scope-aes-gcm" })).not.toThrow();
  });
});

describe("isE2eeEnvelope: files must be canonical", () => {
  it("unsorted, duplicated, empty or comma-carrying lists are not envelopes", async () => {
    const env = await sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields: { a: 1 }, files: ["f_b", "f_a"] });
    expect(env.files).toEqual(["f_a", "f_b"]);
    expect(isE2eeEnvelope(env)).toBe(true);
    for (const files of [["f_b", "f_a"], ["f_a", "f_a"], [""], ["a,b"], ["a\u0000"], ["\ud800"]]) {
      expect(isE2eeEnvelope({ ...env, files }), JSON.stringify(files)).toBe(false);
    }
    // UTF-8 byte order, not UTF-16 code units: U+FFFF (ef bf bf) sorts before U+10000 (f0 90 80 80).
    expect(isE2eeEnvelope({ ...env, files: ["\u{10000}", "\uffff"] })).toBe(false);
    expect(isE2eeEnvelope({ ...env, files: ["\uffff", "\u{10000}"] })).toBe(true);
    // JavaScript's default sort (code units) puts U+10000 first: not canonical.
    expect(isE2eeEnvelope({ ...env, files: ["\uffff", "\u{10000}"].sort() })).toBe(false);
  });
});

describe("sealToPublicKey", () => {
  it("checks the public key's size for its mode at the entry point", async () => {
    const classic = generateHpkeKeyPair(HPKE_CLASSIC);
    const pq = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    const base = { doc, scope: "s", epoch: 1, fields: { a: 1 } };
    await rejectsWith(sealToPublicKey({ ...base, wkm: "hpke-x25519-mlkem768", publicKey: classic.publicKey }), "E2eeInvalidInput", { what: "publicKey", reason: "length", sizes: { expected: 1216, got: 32 } });
    await rejectsWith(sealToPublicKey({ ...base, wkm: "hpke-x25519", publicKey: pq.publicKey }), "E2eeInvalidInput", { what: "publicKey", reason: "length", sizes: { expected: 32, got: 1216 } });
    await rejectsWith(sealToPublicKey({ ...base, wkm: "hpke-x25519", publicKey: "k" as never }), "E2eeInvalidInput", { what: "publicKey", reason: "type" });
  });
});
