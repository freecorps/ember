/**
 * Official test vectors: HPKE (RFC 9180 / CFRG), X-Wing (draft-connolly-cfrg-xwing-kem), ML-KEM-768 and ML-DSA-65
 * (NIST ACVP), Ed25519 (RFC 8032), scrypt (RFC 7914), HKDF-SHA256 (RFC 5869). Sources in test/vectors/*.json.
 * Runs in Node and in workerd.
 */
import { describe, expect, it } from "vitest";
import {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  concat,
  DHKEM_X25519_HKDF_SHA256,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  fromHex,
  hex,
  hkdf,
  hkdfExpand,
  hkdfExtract,
  keySchedule,
  KDF_HKDF_SHA256,
  mlDsa65Keygen,
  mlDsa65Sign,
  mlDsa65Verify,
  mlKem768Decapsulate,
  mlKem768Encapsulate,
  mlKem768Keygen,
  nobleProvider,
  scryptRaw,
  setupBaseR,
  setupBaseS,
  signedMessage,
  verify,
  webCryptoProvider,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeygen,
  type HpkeSuite,
} from "../src/crypto/index.ts";
import hpkeVectors from "./vectors/hpke-rfc9180.json";
import mlDsa from "./vectors/ml-dsa-65.json";
import mlKem from "./vectors/ml-kem-768.json";
import xwing from "./vectors/xwing.json";
import { flip } from "./helpers.ts";

const h = fromHex;
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("HKDF-SHA256 (RFC 5869 A.1–A.3)", () => {
  const cases = [
    {
      ikm: "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b",
      salt: "000102030405060708090a0b0c",
      info: "f0f1f2f3f4f5f6f7f8f9",
      L: 42,
      prk: "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5",
      okm: "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    },
    {
      ikm: Array.from({ length: 80 }, (_, i) => i.toString(16).padStart(2, "0")).join(""),
      salt: Array.from({ length: 80 }, (_, i) => (0x60 + i).toString(16).padStart(2, "0")).join(""),
      info: Array.from({ length: 80 }, (_, i) => (0xb0 + i).toString(16).padStart(2, "0")).join(""),
      L: 82,
      prk: "06a6b88c5853361a06104c9ceb35b45cef760014904671014a193f40c15fc244",
      okm: "b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71cc30c58179ec3e87c14c01d5c1f3434f1d87",
    },
    {
      ikm: "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b",
      salt: "",
      info: "",
      L: 42,
      prk: "19ef24a32c717b167f33a91d6f648bdf96596776afdb6377ac434c1c293ccb04",
      okm: "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
    },
  ];
  it.each(cases.map((c, i) => [i + 1, c] as const))("test case %i", (_, c) => {
    const prk = hkdfExtract(h(c.salt), h(c.ikm));
    expect(hex(prk)).toBe(c.prk);
    expect(hex(hkdfExpand(prk, h(c.info), c.L))).toBe(c.okm);
    expect(hex(hkdf(h(c.ikm), h(c.salt), h(c.info), c.L))).toBe(c.okm);
  });
});

describe("HPKE base mode (RFC 9180 A.1 and the CFRG X25519/HKDF-SHA256/AES-256-GCM case)", () => {
  for (const vector of hpkeVectors.vectors) {
    const aead = vector.aead_id === 1 ? AEAD_AES_128_GCM : AEAD_AES_256_GCM;
    const suite: HpkeSuite = { kem: DHKEM_X25519_HKDF_SHA256, kdfId: KDF_HKDF_SHA256, aead };
    for (const provider of [webCryptoProvider, nobleProvider]) {
      it(`${aead.name} (${provider.name})`, async () => {
        expect([vector.mode, vector.kem_id, vector.kdf_id]).toEqual([0, 0x20, 1]);
        // DeriveKeyPair
        const r = DHKEM_X25519_HKDF_SHA256.deriveKeyPair(h(vector.ikmR));
        expect(hex(r.secretKey)).toBe(vector.skRm);
        expect(hex(r.publicKey)).toBe(vector.pkRm);
        const e = DHKEM_X25519_HKDF_SHA256.deriveKeyPair(h(vector.ikmE));
        expect(hex(e.secretKey)).toBe(vector.skEm);
        expect(hex(e.publicKey)).toBe(vector.pkEm);
        // Encap / Decap and the key schedule
        const enc = DHKEM_X25519_HKDF_SHA256.encap(h(vector.pkRm), h(vector.ikmE));
        expect(hex(enc.enc)).toBe(vector.enc);
        expect(hex(enc.sharedSecret)).toBe(vector.shared_secret);
        expect(hex(DHKEM_X25519_HKDF_SHA256.decap(h(vector.enc), h(vector.skRm)))).toBe(vector.shared_secret);
        const ks = keySchedule(suite, h(vector.shared_secret), h(vector.info));
        expect(hex(ks.keyScheduleContext)).toBe(vector.key_schedule_context);
        expect(hex(ks.secret)).toBe(vector.secret);
        expect(hex(ks.key)).toBe(vector.key);
        expect(hex(ks.baseNonce)).toBe(vector.base_nonce);
        expect(hex(ks.exporterSecret)).toBe(vector.exporter_secret);
        // Contexts: sequence-numbered encryptions and exports
        const sender = setupBaseS(suite, h(vector.pkRm), { info: h(vector.info), randomness: h(vector.ikmE), provider });
        expect(hex(sender.enc)).toBe(vector.enc);
        const recipient = setupBaseR(suite, h(vector.enc), h(vector.skRm), { info: h(vector.info), provider });
        for (const x of vector.encryptions) {
          expect(hex(await sender.context.seal(h(x.pt), h(x.aad)))).toBe(x.ct);
          expect(hex(await recipient.open(h(x.ct), h(x.aad)))).toBe(x.pt);
        }
        for (const x of vector.exports) {
          expect(hex(sender.context.export(h(x.exporter_context), x.L))).toBe(x.exported_value);
          expect(hex(recipient.export(h(x.exporter_context), x.L))).toBe(x.exported_value);
        }
        sender.context.destroy();
        recipient.destroy();
      });
    }
  }
});

describe("X-Wing (draft-connolly-cfrg-xwing-kem test vectors)", () => {
  it.each(xwing.map((v, i) => [i, v] as const))("vector %i", (_, v) => {
    const kp = xwingKeygen(h(v.seed));
    expect(hex(kp.secretKey)).toBe(v.sk);
    expect(hex(kp.publicKey)).toBe(v.pk);
    const enc = xwingEncapsulate(h(v.pk), h(v.eseed));
    expect(hex(enc.cipherText)).toBe(v.ct);
    expect(hex(enc.sharedSecret)).toBe(v.ss);
    expect(hex(xwingDecapsulate(h(v.ct), h(v.sk)))).toBe(v.ss);
  });
});

describe("ML-KEM-768 (NIST ACVP, FIPS 203)", () => {
  it.each(mlKem.keyGen.map((t) => [t.tcId, t] as const))("keyGen tcId %i", (_, t) => {
    const kp = mlKem768Keygen(h(t.d + t.z));
    expect(hex(kp.publicKey)).toBe(t.ek.toLowerCase());
    expect(hex(kp.secretKey)).toBe(t.dk.toLowerCase());
  });
  it.each(mlKem.encapsulation.map((t) => [t.tcId, t] as const))("encapsulation tcId %i", (_, t) => {
    const r = mlKem768Encapsulate(h(t.ek), h(t.m));
    expect(hex(r.cipherText)).toBe(t.c.toLowerCase());
    expect(hex(r.sharedSecret)).toBe(t.k.toLowerCase());
  });
  it.each(mlKem.decapsulation.map((t) => [t.tcId, t] as const))("decapsulation tcId %i (implicit rejection included)", (_, t) => {
    expect(hex(mlKem768Decapsulate(h(t.c), h(t.dk)))).toBe(t.k.toLowerCase());
  });
});

describe("ML-DSA-65 (NIST ACVP, FIPS 204, external / pure)", () => {
  it.each(mlDsa.keyGen.map((t) => [t.tcId, t] as const))("keyGen tcId %i", (_, t) => {
    const kp = mlDsa65Keygen(h(t.seed));
    expect(hex(kp.publicKey)).toBe(t.pk.toLowerCase());
    expect(hex(kp.secretKey)).toBe(t.sk.toLowerCase());
  });
  it.each(mlDsa.sigVer.map((t) => [t.tcId, t] as const))("sigVer tcId %i", (_, t) => {
    expect(mlDsa65Verify(h(t.pk), h(t.message), h(t.signature), { context: h(t.context) })).toBe(t.testPassed);
  });
  it.each(mlDsa.sigGen.map((t) => [t.tcId, t] as const))("sigGen (deterministic) tcId %i", (_, t) => {
    expect(hex(mlDsa65Sign(h(t.sk), h(t.message), { context: h(t.context), deterministic: true }))).toBe(t.signature.toLowerCase());
  });
});

describe("Ed25519 (RFC 8032 §7.1 tests 1–3)", () => {
  const tests = [
    {
      sk: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      pk: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      msg: "",
      sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    },
    {
      sk: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
      pk: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
      msg: "72",
      sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    },
    {
      sk: "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
      pk: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
      msg: "af82",
      sig: "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
    },
  ];
  it.each(tests.map((t, i) => [i + 1, t] as const))("test %i", (_, t) => {
    expect(hex(ed25519PublicKey(h(t.sk)))).toBe(t.pk);
    expect(hex(ed25519Sign(h(t.sk), h(t.msg)))).toBe(t.sig);
    expect(ed25519Verify(h(t.pk), h(t.msg), h(t.sig))).toBe(true);
    const bad = h(t.sig);
    bad[0]! ^= 1;
    expect(ed25519Verify(h(t.pk), h(t.msg), bad)).toBe(false);
  });
  it("refuses a non-canonical S (s + L): strict, not ZIP-215", () => {
    const t = tests[0]!;
    const sig = h(t.sig);
    // S is little-endian in the last 32 bytes; adding the group order L gives the same point equation.
    const L = [0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10];
    let carry = 0;
    for (let i = 0; i < 32; i++) {
      const s = sig[32 + i]! + L[i]! + carry;
      sig[32 + i] = s & 0xff;
      carry = s >> 8;
    }
    expect(ed25519Verify(h(t.pk), h(t.msg), sig)).toBe(false);
  });
  it.each(tests.map((t, i) => [i + 1, t] as const))("test %i with a high bit set, in S, R or the key, is refused", (_, t) => {
    // S < L < 2^253, so the three high bits of the last byte are always clear; the high bit of byte 31 is the sign of R's x.
    for (const [i, bit] of [[63, 0x20], [63, 0x40], [63, 0x80], [31, 0x80]] as const) expect(ed25519Verify(h(t.pk), h(t.msg), flip(h(t.sig), i, bit)), `byte ${i}, bit ${bit}`).toBe(false);
    expect(ed25519Verify(flip(h(t.pk), 31, 0x80), h(t.msg), h(t.sig))).toBe(false);
  });
  it.each([
    ["the identity", "0100000000000000000000000000000000000000000000000000000000000000"],
    ["the identity with y = p + 1, not canonical", "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"],
    ["the identity with the sign bit set, not canonical", "0100000000000000000000000000000000000000000000000000000000000080"],
  ])("refuses a key of small order, whose signatures anybody can make: %s", (_, pk) => {
    // R = B and S = 1: with A the identity, [S]B = R + [k]A holds for every message (ZIP-215 accepts these).
    const sig = h("5866666666666666666666666666666666666666666666666666666666666666" + "0100000000000000000000000000000000000000000000000000000000000000");
    for (const msg of ["", "72", "af82"]) expect(ed25519Verify(h(pk), h(msg), sig)).toBe(false);
    expect(verify("classic", h(pk), "sigchain:user", h("72"), sig)).toBe(false);
    // The ML-DSA-65 half is valid, so that only the check of the Ed25519 half can refuse the hybrid.
    const dsa = mlDsa65Keygen(new Uint8Array(32).fill(7));
    const hybrid = concat(h(pk), dsa.publicKey);
    const context = utf8("ember-e2ee:sig:v1");
    const signed = signedMessage("pq-hybrid", "sigchain:user", hybrid, h("72"));
    const half = mlDsa65Sign(dsa.secretKey, signed, { context, deterministic: true });
    expect(mlDsa65Verify(dsa.publicKey, signed, half, { context })).toBe(true);
    expect(verify("pq-hybrid", hybrid, "sigchain:user", h("72"), concat(sig, half))).toBe(false);
  });
});

describe("scrypt (RFC 7914 §12)", () => {
  it("P='', S='', N=16, r=1, p=1", () => {
    expect(hex(scryptRaw(new Uint8Array(0), new Uint8Array(0), { N: 16, r: 1, p: 1, dkLen: 64 }))).toBe(
      "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906",
    );
  });
  it("P='password', S='NaCl', N=1024, r=8, p=16", () => {
    expect(hex(scryptRaw(utf8("password"), utf8("NaCl"), { N: 1024, r: 8, p: 16, dkLen: 64 }))).toBe(
      "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640",
    );
  });
  it("P='pleaseletmein', S='SodiumChloride', N=16384, r=8, p=1", () => {
    expect(hex(scryptRaw(utf8("pleaseletmein"), utf8("SodiumChloride"), { N: 16384, r: 8, p: 1, dkLen: 64 }))).toBe(
      "7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887",
    );
  });
});
