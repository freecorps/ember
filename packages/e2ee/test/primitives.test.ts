/** AES-GCM, HPKE suites, providers, scrypt parameters, blind indexes and byte helpers. */
import { describe, expect, it } from "vitest";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  aesGcmOpen,
  aesGcmSeal,
  blindIndex,
  blindIndexBytes,
  blindIndexEquals,
  constantTimeEqual,
  decodeScryptParams,
  deriveScryptKey,
  encodeScryptParams,
  generateHpkeKeyPair,
  getCryptoProvider,
  hex,
  hpkeOpen,
  hpkePublicKey,
  hpkeSeal,
  HPKE_CLASSIC,
  HPKE_PQ_HYBRID,
  isWellFormed,
  newScryptParams,
  scryptMemory,
  validateScryptParams,
  nobleProvider,
  randomBytes,
  SCRYPT_DEFAULTS,
  setCryptoProvider,
  webCryptoProvider,
  xwingDecapsulate,
} from "../src/crypto/index.ts";
import { flip, rejectsWith } from "./helpers.ts";

const enc = new TextEncoder();

describe("AES-256-GCM", () => {
  it("WebCrypto and noble agree byte for byte and open each other's output", async () => {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const pt = randomBytes(1000);
    const aad = enc.encode("aad");
    const a = await aesGcmEncrypt(key, iv, pt, aad, { provider: webCryptoProvider });
    const b = await aesGcmEncrypt(key, iv, pt, aad, { provider: nobleProvider });
    expect(hex(a)).toBe(hex(b));
    expect(await aesGcmDecrypt(key, iv, a, aad, { provider: nobleProvider })).toEqual(pt);
    expect(await aesGcmDecrypt(key, iv, b, aad, { provider: webCryptoProvider })).toEqual(pt);
  });

  it.each([webCryptoProvider, nobleProvider])("$name: tag, IV and AAD are all authenticated", async (provider) => {
    const key = randomBytes(32);
    const { iv, ct } = await aesGcmSeal(key, enc.encode("hello"), enc.encode("ctx"), { provider });
    expect(new TextDecoder().decode(await aesGcmOpen(key, iv, ct, enc.encode("ctx"), { provider }))).toBe("hello");
    await rejectsWith(aesGcmOpen(key, iv, flip(ct, ct.length - 1), enc.encode("ctx"), { provider }), "E2eeDecryptFailed", { stage: "aead" });
    await rejectsWith(aesGcmOpen(key, flip(iv, 0), ct, enc.encode("ctx"), { provider }), "E2eeDecryptFailed");
    await rejectsWith(aesGcmOpen(key, iv, ct, enc.encode("ctY"), { provider }), "E2eeDecryptFailed");
    await rejectsWith(aesGcmOpen(randomBytes(32), iv, ct, enc.encode("ctx"), { provider }), "E2eeDecryptFailed");
  });

  it("checks sizes before doing anything", async () => {
    await rejectsWith(aesGcmEncrypt(randomBytes(16), randomBytes(12), new Uint8Array(1)), "E2eeInvalidInput", { what: "aesKey", reason: "length" });
    await rejectsWith(aesGcmEncrypt(randomBytes(32), randomBytes(16), new Uint8Array(1)), "E2eeInvalidInput", { what: "iv" });
    await rejectsWith(aesGcmDecrypt(randomBytes(32), randomBytes(12), randomBytes(15)), "E2eeInvalidInput", { what: "ciphertext" });
    await rejectsWith(aesGcmEncrypt("k" as never, randomBytes(12), new Uint8Array(1)), "E2eeInvalidInput", { what: "aesKey", reason: "type" });
  });

  it("random IVs differ (CSPRNG)", async () => {
    const key = randomBytes(32);
    const ivs = new Set<string>();
    for (let i = 0; i < 64; i++) ivs.add(hex((await aesGcmSeal(key, new Uint8Array(0))).iv));
    expect(ivs.size).toBe(64);
  });
});

describe("providers", () => {
  it("default is WebCrypto where crypto.subtle exists; setCryptoProvider overrides", () => {
    expect(getCryptoProvider()).toBe(webCryptoProvider);
    setCryptoProvider(nobleProvider);
    try {
      expect(getCryptoProvider()).toBe(nobleProvider);
    } finally {
      setCryptoProvider(undefined);
    }
    expect(getCryptoProvider()).toBe(webCryptoProvider);
  });

  it("randomBytes fills more than getRandomValues' 65536-byte limit", () => {
    const b = randomBytes(200_000);
    expect(b.length).toBe(200_000);
    expect(b.subarray(150_000).some((x) => x !== 0)).toBe(true);
  });
});

describe.each([
  ["classic", HPKE_CLASSIC, 32, 32],
  ["pq-hybrid (X-Wing)", HPKE_PQ_HYBRID, 1216, 1120],
] as const)("HPKE %s", (_, suite, pkLen, encLen) => {
  it("seals and opens; binds info and aad; sizes are exact", async () => {
    const kp = generateHpkeKeyPair(suite);
    expect(kp.publicKey.length).toBe(pkLen);
    expect(kp.secretKey.length).toBe(32);
    expect(hpkePublicKey(suite, kp.secretKey)).toEqual(kp.publicKey);
    const info = enc.encode("info");
    const aad = enc.encode("aad");
    const { enc: e, ct } = await hpkeSeal(suite, kp.publicKey, enc.encode("dek"), { info, aad });
    expect(e.length).toBe(encLen);
    expect(new TextDecoder().decode(await hpkeOpen(suite, kp.secretKey, e, ct, { info, aad }))).toBe("dek");
    await rejectsWith(hpkeOpen(suite, kp.secretKey, e, ct, { info: enc.encode("other"), aad }), "E2eeDecryptFailed");
    await rejectsWith(hpkeOpen(suite, kp.secretKey, e, ct, { info, aad: enc.encode("other") }), "E2eeDecryptFailed");
    await rejectsWith(hpkeOpen(suite, kp.secretKey, flip(e, 0), ct, { info, aad }), "E2eeDecryptFailed");
    await rejectsWith(hpkeOpen(suite, kp.secretKey, flip(e, e.length - 1), ct, { info, aad }), "E2eeDecryptFailed");
    await rejectsWith(hpkeOpen(suite, generateHpkeKeyPair(suite).secretKey, e, ct, { info, aad }), "E2eeDecryptFailed");
    await rejectsWith(hpkeOpen(suite, kp.secretKey, e.slice(1), ct, { info, aad }), "E2eeInvalidInput", { what: "enc" });
    await rejectsWith(hpkeSeal(suite, kp.publicKey.slice(1), new Uint8Array(1)), "E2eeInvalidInput", { what: "publicKey" });
  });
});

describe("X25519 / X-Wing edge cases", () => {
  it("refuses small-order X25519 public keys (all-zero shared secret)", async () => {
    // 0 and 1 are small-order points on Curve25519.
    for (const pk of [new Uint8Array(32), Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0))]) {
      await rejectsWith(hpkeSeal(HPKE_CLASSIC, pk, new Uint8Array(1)), "E2eeInvalidInput", { what: "publicKey" });
    }
  });

  it("X-Wing decapsulation of a tampered ML-KEM part gives an unrelated secret (implicit rejection), so HPKE fails", async () => {
    const kp = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    const { enc: e } = await hpkeSeal(HPKE_PQ_HYBRID, kp.publicKey, new Uint8Array(1));
    expect(xwingDecapsulate(flip(e, 10), kp.secretKey)).not.toEqual(xwingDecapsulate(e, kp.secretKey));
  });
});

describe("scrypt parameters", () => {
  it("defaults are N=2^17, r=8, p=1, 32 bytes, 16-byte random salt", () => {
    const p = newScryptParams();
    expect(SCRYPT_DEFAULTS).toMatchObject({ N: 131072, r: 8, p: 1, dkLen: 32 });
    expect(p).toMatchObject({ kdf: "scrypt", N: 131072, r: 8, p: 1, dkLen: 32 });
    expect(p.salt.length).toBe(16);
    expect(newScryptParams().salt).not.toEqual(p.salt);
  });

  it("serialize for upgrades, strictly", async () => {
    const p = newScryptParams({ N: 2 ** 16 });
    const s = encodeScryptParams(p);
    expect(s).toMatch(/^scrypt\$1\$N=65536,r=8,p=1,l=32\$[A-Za-z0-9_-]{22}$/);
    expect(decodeScryptParams(s)).toEqual(p);
    for (const bad of [
      s.replace("N=65536", "N=065536"),
      s.replace("N=65536", "N=1024"), // below the floor
      s.replace("N=65536", "N=2097152"), // above the ceiling
      s.replace("N=65536", "N=60000"), // not a power of two
      s.replace("p=1", "p=9"),
      s.replace("scrypt$1$", "scrypt$2$"),
      s + "=",
      s.slice(0, s.length - 1),
      "argon2id$...",
    ]) {
      await rejectsWith(() => decodeScryptParams(bad), "E2eeInvalidInput");
    }
  });

  it("a floor no stored parameter (nor caller) can lower: 64 MiB of memory, 32-byte output", async () => {
    const salt = "AAAAAAAAAAAAAAAAAAAAAA";
    // 2 MiB (N=2^14, r=1) and a 16-byte key: 64 times cheaper than the default to guess against.
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=16384,r=1,p=1,l=16$${salt}`), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=16384,r=1,p=1,l=32$${salt}`), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=65536,r=8,p=1,l=16$${salt}`), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=32768,r=8,p=1,l=32$${salt}`), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    // Exactly 64 MiB passes, by N or by r.
    expect(scryptMemory(decodeScryptParams(`scrypt$1$N=65536,r=8,p=1,l=32$${salt}`))).toBe(64 * 1024 * 1024);
    expect(scryptMemory(decodeScryptParams(`scrypt$1$N=32768,r=16,p=1,l=32$${salt}`))).toBe(64 * 1024 * 1024);
    // An override raises the ceiling only; it cannot lower the floor.
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=16384,r=1,p=1,l=32$${salt}`, { maxMemory: 2 ** 30 }), "E2eeInvalidInput", { what: "scryptParams" });
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=131072,r=8,p=1,l=32$${salt}`, { maxMemory: 32 * 1024 * 1024 }), "E2eeInvalidInput", { what: "scryptParams" });
    expect(() => newScryptParams({ N: 2 ** 14 })).toThrow();
  });

  it("a default ceiling of 256 MiB and p <= 2, raised only by an explicit override (up to 1 GiB, p <= 4)", async () => {
    const salt = "AAAAAAAAAAAAAAAAAAAAAA";
    const huge = `scrypt$1$N=1048576,r=8,p=4,l=32$${salt}`; // 1 GiB x 4: what would take down Expo Go
    await rejectsWith(() => decodeScryptParams(huge), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=524288,r=8,p=1,l=32$${salt}`), "E2eeInvalidInput", { what: "scryptParams", reason: "range" }); // 512 MiB
    await rejectsWith(() => decodeScryptParams(`scrypt$1$N=131072,r=8,p=3,l=32$${salt}`), "E2eeInvalidInput", { what: "scryptParams", reason: "range" });
    expect(decodeScryptParams(`scrypt$1$N=262144,r=8,p=2,l=32$${salt}`).N).toBe(2 ** 18); // 256 MiB, p = 2
    // Explicit override (validated only: nothing is derived at 1 GiB in tests).
    expect(decodeScryptParams(huge, { maxMemory: 2 ** 30, maxP: 4 })).toMatchObject({ N: 2 ** 20, r: 8, p: 4 });
    expect(() => validateScryptParams({ kdf: "scrypt", N: 2 ** 20, r: 8, p: 4, dkLen: 32, salt: new Uint8Array(16) }, { maxMemory: 2 ** 30, maxP: 4 })).not.toThrow();
    // The override itself is bounded.
    await rejectsWith(() => decodeScryptParams(huge, { maxMemory: 2 ** 31, maxP: 4 }), "E2eeInvalidInput", { what: "scryptParams" });
    await rejectsWith(() => decodeScryptParams(huge, { maxMemory: 2 ** 30, maxP: 5 }), "E2eeInvalidInput", { what: "scryptParams" });
    // deriveScryptKey applies the default ceiling unless given the same override.
    await rejectsWith(deriveScryptKey("x", decodeScryptParams(huge, { maxMemory: 2 ** 30, maxP: 4 })), "E2eeInvalidInput", { what: "scryptParams" });
  });

  it("derives, NFKC-normalizing passphrases (bounded parameters only)", async () => {
    const p = newScryptParams({ N: 2 ** 16 });
    const a = await deriveScryptKey("ﬁle", p); // "file" with the fi ligature
    const b = await deriveScryptKey("file", p);
    expect(a).toEqual(b);
    expect(a.length).toBe(32);
    expect(await deriveScryptKey("file!", p)).not.toEqual(a);
    await rejectsWith(deriveScryptKey("x", { ...p, N: 2 ** 10 }), "E2eeInvalidInput", { what: "scryptParams" });
    await rejectsWith(deriveScryptKey("x", { ...p, salt: new Uint8Array(8) }), "E2eeInvalidInput", { what: "salt" });
  });
});

describe("blind indexes", () => {
  const key = randomBytes(32);
  it("128 bits, base64url, deterministic per (scope key, table, field, value)", () => {
    const a = blindIndex(key, "users", "email", "a@b.test");
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(blindIndexBytes(key, "users", "email", "a@b.test").length).toBe(16);
    expect(blindIndex(key, "users", "email", "a@b.test")).toBe(a);
    expect(blindIndex(key, "users", "email2", "a@b.test")).not.toBe(a);
    expect(blindIndex(key, "users2", "email", "a@b.test")).not.toBe(a);
    expect(blindIndex(randomBytes(32), "users", "email", "a@b.test")).not.toBe(a);
    expect(blindIndex(key, "users", "email", "a@b.tesT")).not.toBe(a);
  });

  it("normalizations", () => {
    expect(blindIndex(key, "t", "f", "  Ana@Example.COM ", "email")).toBe(blindIndex(key, "t", "f", "ana@example.com", "email"));
    expect(blindIndex(key, "t", "f", "ÉCOLE", "lowercase")).toBe(blindIndex(key, "t", "f", "école", "lowercase"));
    expect(blindIndex(key, "t", "f", "Ana", "exact")).not.toBe(blindIndex(key, "t", "f", "ana", "exact"));
  });

  it("table and field names cannot shift across the ':' separator", async () => {
    await rejectsWith(() => blindIndex(key, "a:b", "c", "v"), "E2eeInvalidAad", { component: "table", reason: "colon" });
    await rejectsWith(() => blindIndex(key, "a", "b:c", "v"), "E2eeInvalidAad", { component: "field", reason: "colon" });
    await rejectsWith(() => blindIndex(key, "", "c", "v"), "E2eeInvalidAad");
    await rejectsWith(() => blindIndex(key.slice(1), "a", "c", "v"), "E2eeInvalidInput", { what: "scopeKey" });
    await rejectsWith(() => blindIndex(key, "a", "c", "v", "soundex" as never), "E2eeUnsupported");
  });

  it("compares in constant time", () => {
    const a = blindIndex(key, "t", "f", "x");
    expect(blindIndexEquals(a, blindIndex(key, "t", "f", "x"))).toBe(true);
    expect(blindIndexEquals(a, blindIndex(key, "t", "f", "y"))).toBe(false);
  });
});

describe("bytes", () => {
  it("constantTimeEqual", () => {
    expect(constantTimeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(constantTimeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(constantTimeEqual(Uint8Array.of(1), Uint8Array.of(1, 2))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
  it("isWellFormed", () => {
    expect(isWellFormed("a😀b")).toBe(true);
    expect(isWellFormed("\ud83d")).toBe(false);
    expect(isWellFormed("\ude00")).toBe(false);
    expect(isWellFormed("\ude00\ud83d")).toBe(false);
  });
});
