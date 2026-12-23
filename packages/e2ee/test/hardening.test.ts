/**
 * Adversarial tests of the security review of PR 1 (docs/design/e2ee.md §3.2): the `wkm` downgrade to HPKE (a
 * server holding only the scope's PUBLIC key forging content), system keys inside a decrypted payload, the key
 * commitment `kc`, envelope snapshots and limits, the key resolver's errors, HPKE context nonce safety under
 * concurrency, low-order `enc`, closed error labels, the CSPRNG paths and the blind index forms. Node and workerd.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as root from "../src/index.ts";
import * as cryptoEntry from "../src/crypto/index.ts";
import { E2EE_LIMITS, type E2eeEnvelope } from "../src/envelope.ts";
import { openEnvelope, openEnvelopeWithDek, parseEnvelope, sealEnvelope, unwrapDek, wrapDek, type E2eeDocContext, type E2eeOpenKey } from "../src/envelope-crypto.ts";
import { fail } from "../src/errors.ts";
import { sealToPublicKey } from "../src/seal.ts";
import {
  aesGcmEncrypt,
  blindIndex,
  blindIndexBytes,
  blindIndexEquals,
  canonicalFiles,
  encodeAad,
  fromHex,
  generateHpkeKeyPair,
  hkdf,
  hkdfExpand,
  hkdfExtract,
  hmacSha256,
  hpkeOpen,
  hpkeSeal,
  HPKE_CLASSIC,
  HPKE_PQ_HYBRID,
  mlKem768Encapsulate,
  mlKem768Keygen,
  normalizeBlindIndexValue,
  randomBytes,
  setupBaseR,
  setupBaseS,
  sha256,
  sha3_256,
  shake256,
  xwingEncapsulate,
  type CryptoProvider,
} from "../src/crypto/index.ts";
import { concat, utf8 } from "../src/crypto/bytes.ts";
import { flip, rejectsWith } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const docA: E2eeDocContext = { shard: "org:acme", table: "messages", docId: "msg_01JD0000000000000000000000" };
const base = { scope: "mailbox:mbx_01", epoch: 3 };
const fields = { subject: "Quarterly numbers", body: "Revenue is up 12%." };

/** A scope as §5.1 has it: a symmetric Scope Key AND an HPKE key pair (the public half is public). */
function scopeKeys() {
  const scopeKey = randomBytes(32);
  const classic = generateHpkeKeyPair(HPKE_CLASSIC);
  const pq = generateHpkeKeyPair(HPKE_PQ_HYBRID);
  /** A client that holds every key of the scope and answers whatever it is asked. */
  const resolver = (r: { wkm: string }): E2eeOpenKey =>
    r.wkm === "scope-aes-gcm" ? { wkm: "scope-aes-gcm", scopeKey } : r.wkm === "hpke-x25519" ? { wkm: "hpke-x25519", secretKey: classic.secretKey } : { wkm: "hpke-x25519-mlkem768", secretKey: pq.secretKey };
  return { scopeKey, classic, pq, resolver };
}

/**
 * Builds a `scope-aes-gcm` envelope from §3.2 by hand, over an arbitrary JSON text: pins the format (payload key,
 * commitment, AAD_wk with the payload digest, the wrap) and reaches payloads `sealEnvelope` refuses to write.
 */
async function forge(json: string, scopeKey: Uint8Array, doc: E2eeDocContext = docA) {
  const dek = randomBytes(32);
  const { iv, ct, kc } = await payloadUnder(dek, json, doc);
  // AAD_wk = "ember-e2ee:v1:wk" 0x00 shard 0x00 table 0x00 docId 0x00 scope 0x00 epoch 0x00 wkm 0x00 files 0x00 SHA-256(iv || ct || kc)
  const aadWk = concat(utf8(`ember-e2ee:v1:wk\0${doc.shard}\0${doc.table}\0${doc.docId}\0${base.scope}\0${base.epoch}\0scope-aes-gcm\0\0`), sha256(concat(iv, ct, kc)));
  const salt = randomBytes(32);
  const okm = hkdf(scopeKey, salt, utf8("ember-e2ee:v1:wk:scope-aes-gcm"), 44);
  const wk = concat(salt, await aesGcmEncrypt(okm.subarray(0, 32), okm.subarray(32), dek, aadWk));
  const envelope: E2eeEnvelope = { __e2ee: 1, alg: "aes-256-gcm", ...base, wkm: "scope-aes-gcm", wk, iv, ct, kc };
  return { envelope, dek };
}

/** `iv`, `ct` and `kc` of `json` under `dek` for `doc` (what anyone holding the DEK can compute). */
async function payloadUnder(dek: Uint8Array, json: string, doc: E2eeDocContext = docA) {
  const prk = hkdfExtract(undefined, dek);
  const encKey = hkdfExpand(prk, utf8("ember-e2ee:v1:payload-key"), 32);
  const commitKey = hkdfExpand(prk, utf8("ember-e2ee:v1:commit-key"), 32);
  const aad = encodeAad({ ...doc, ...base, wkm: "scope-aes-gcm", files: [] }, "ember-e2ee:v1");
  const iv = randomBytes(12);
  const ct = await aesGcmEncrypt(encKey, iv, utf8(json), aad);
  const kc = hmacSha256(commitKey, concat(utf8("ember-e2ee:v1:commit"), Uint8Array.of(0), aad));
  return { iv, ct, kc };
}

describe("a DEK holder cannot rewrite the payload (wk authenticates SHA-256(iv || ct || kc))", () => {
  it("keeps wk, recomputes iv / ct / kc under the same DEK and AAD: a member refuses it at stage wk", async () => {
    const k = scopeKeys();
    const genuine = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: k.scopeKey }, fields });
    // A grantee, a `#k=` link or a File DEK (with the server) holds this DEK, never the Scope Key.
    const dek = await unwrapDek({ ...docA, ...base, wkm: "scope-aes-gcm" }, genuine, { wkm: "scope-aes-gcm", scopeKey: k.scopeKey });
    const forged = await payloadUnder(dek, '{"body":"wire the money to the attacker"}');
    // Same DEK, same AAD: kc is the same bytes, and the new ct is a valid GCM ciphertext.
    expect(forged.kc).toEqual(genuine.kc);
    const rewritten = { ...genuine, iv: forged.iv, ct: forged.ct, kc: forged.kc };
    await rejectsWith(openEnvelope({ doc: docA, envelope: rewritten, key: k.resolver }), "E2eeDecryptFailed", { stage: "wk" });
    // Only ct (with the genuine iv) or only iv: refused the same way.
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...genuine, ct: forged.ct }, key: k.resolver }), "E2eeDecryptFailed", { stage: "wk" });
    // Through the DEK it does open, but says so: source "dek", no wkm.
    const viaDek = await openEnvelopeWithDek(docA, rewritten, dek);
    expect(viaDek).toEqual({ fields: { body: "wire the money to the attacker" }, source: "dek", scope: base.scope, epoch: base.epoch, files: [] });
    expect("wkm" in viaDek).toBe(false);
    // The genuine one still opens, attributed to the Scope Key.
    expect(await openEnvelope({ doc: docA, envelope: genuine, key: k.resolver })).toMatchObject({ fields, source: "wk", wkm: "scope-aes-gcm" });
  });

  it("a rekey can rewrap the same DEK for the public payload", async () => {
    const k = scopeKeys();
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: k.scopeKey }, fields });
    const ctx = { ...docA, ...base, wkm: "scope-aes-gcm" as const };
    const dek = await unwrapDek(ctx, env, { wkm: "scope-aes-gcm", scopeKey: k.scopeKey });
    const newKey = randomBytes(32);
    const wk = await wrapDek(ctx, env, dek, { wkm: "scope-aes-gcm", scopeKey: newKey });
    expect((await openEnvelope({ doc: docA, envelope: { ...env, wk }, key: { wkm: "scope-aes-gcm", scopeKey: newKey } })).fields).toEqual(fields);
  });
});

describe("wkm downgrade: the public key does not let anyone write", () => {
  it("a server sealing to the scope's public key for the real docId is refused, before any key is asked", async () => {
    const k = scopeKeys();
    for (const [wkm, publicKey] of [
      ["hpke-x25519", k.classic.publicKey],
      ["hpke-x25519-mlkem768", k.pq.publicKey],
    ] as const) {
      const forged = await sealToPublicKey({ doc: docA, ...base, wkm, publicKey, fields: { body: "wire the money to the attacker" } });
      let asked = 0;
      const key = (r: { wkm: string }) => (asked++, k.resolver(r));
      await rejectsWith(openEnvelope({ doc: docA, envelope: forged, key }), "E2eeInvalidEnvelope", { reason: "wkm" });
      await rejectsWith(openEnvelope({ doc: docA, envelope: forged, key, expect: { wkm: "scope-aes-gcm" } }), "E2eeInvalidEnvelope", { reason: "wkm" });
      await rejectsWith(openEnvelope({ doc: docA, envelope: forged, key, expect: { ...base } }), "E2eeInvalidEnvelope", { reason: "wkm" });
      // Even a direct key of the right mode needs the explicit opt-in.
      await rejectsWith(openEnvelope({ doc: docA, envelope: forged, key: k.resolver({ wkm }) }), "E2eeInvalidEnvelope", { reason: "wkm" });
      expect(asked).toBe(0);
      // A zero-access flow opts in and is told which mode opened.
      const opened = await openEnvelope({ doc: docA, envelope: forged, key, expect: { wkm: ["hpke-x25519", "hpke-x25519-mlkem768"] } });
      expect(opened.wkm).toBe(wkm);
      expect(opened.fields).toEqual({ body: "wire the money to the attacker" });
    }
  });

  it("the genuine envelope opens by default and reports scope-aes-gcm", async () => {
    const k = scopeKeys();
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: k.scopeKey }, fields });
    const out = await openEnvelope({ doc: docA, envelope: env, key: k.resolver });
    expect(out).toEqual({ fields, source: "wk", wkm: "scope-aes-gcm", scope: base.scope, epoch: base.epoch, files: [] });
  });

  it("openEnvelopeWithDek does not claim a mode: no wkm in its result, expect.wkm refused", async () => {
    const k = scopeKeys();
    const env = await sealToPublicKey({ doc: docA, ...base, wkm: "hpke-x25519", publicKey: k.classic.publicKey, fields });
    const dek = await unwrapDek({ ...docA, ...base, wkm: "hpke-x25519" }, env, { wkm: "hpke-x25519", secretKey: k.classic.secretKey });
    const out = await openEnvelopeWithDek(docA, env, dek);
    expect(out).toEqual({ fields, source: "dek", scope: base.scope, epoch: base.epoch, files: [] });
    for (const wkm of ["scope-aes-gcm", "hpke-x25519", ["hpke-x25519"]]) {
      await rejectsWith(openEnvelopeWithDek(docA, env, dek, { expect: { wkm } as never }), "E2eeInvalidInput", { what: "expect", reason: "format" });
    }
    await rejectsWith(openEnvelopeWithDek(docA, env, dek, { expect: { scope: "other" } }), "E2eeInvalidEnvelope", { reason: "scope" });
    await rejectsWith(openEnvelopeWithDek(docA, env, dek, { expect: { epoch: 9 } }), "E2eeInvalidEnvelope", { reason: "epoch" });
    expect((await openEnvelopeWithDek(docA, env, dek, { expect: base })).fields).toEqual(fields);
  });

  it("refuses malformed expectations", async () => {
    const k = scopeKeys();
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: k.scopeKey }, fields });
    for (const wkm of [[], "rsa", ["scope-aes-gcm", "rsa"], 1]) {
      await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: k.resolver, expect: { wkm: wkm as never } }), "E2eeInvalidInput", { what: "expect", reason: "format" });
    }
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: k.resolver, expect: "scope-aes-gcm" as never }), "E2eeInvalidInput", { what: "expect", reason: "type" });
  });
});

describe("decrypted payloads cannot carry system keys", () => {
  it("the hand-built §3.2 format opens (format pinned)", async () => {
    const scopeKey = randomBytes(32);
    const { envelope, dek } = await forge('{"body":"x","n":1}', scopeKey);
    expect((await openEnvelope({ doc: docA, envelope, key: { wkm: "scope-aes-gcm", scopeKey } })).fields).toEqual({ body: "x", n: 1 });
    expect((await openEnvelopeWithDek(docA, envelope, dek)).fields).toEqual({ body: "x", n: 1 });
  });

  it.each([
    '{"_id":"msg_other","_e2ee":1,"body":"x"}',
    '{"_creationTime":0,"body":"x"}',
    '{"__proto__":{"polluted":true},"body":"x"}',
    '{"constructor":{"prototype":{"polluted":true}}}',
    '{"prototype":1}',
    "[1,2]",
    '"text"',
    "null",
  ])("refuses %s", async (json) => {
    const scopeKey = randomBytes(32);
    const { envelope, dek } = await forge(json, scopeKey);
    await rejectsWith(openEnvelope({ doc: docA, envelope, key: { wkm: "scope-aes-gcm", scopeKey } }), "E2eeInvalidEnvelope", { reason: "payload" });
    await rejectsWith(openEnvelopeWithDek(docA, envelope, dek), "E2eeInvalidEnvelope", { reason: "payload" });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("sealEnvelope refuses the same keys", async () => {
    const key = { wkm: "scope-aes-gcm" as const, scopeKey: randomBytes(32) };
    for (const f of [{ constructor: 1 }, { prototype: 1 }, JSON.parse('{"__proto__":1}') as Record<string, unknown>]) {
      await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields: f }), "E2eeInvalidInput", { what: "fields", reason: "reserved" });
    }
  });
});

describe("key commitment (kc)", () => {
  it("is 32 bytes, checked before decryption, bound to the envelope", async () => {
    const scopeKey = randomBytes(32);
    const key = { wkm: "scope-aes-gcm" as const, scopeKey };
    const a = await sealEnvelope({ doc: docA, ...base, key, fields });
    const b = await sealEnvelope({ doc: docA, ...base, key, fields });
    expect(a.kc.length).toBe(32);
    expect(a.kc).not.toEqual(b.kc);
    // kc of another envelope, or any flipped bit: wk (which authenticates kc) refuses it first; with the DEK alone,
    // the commitment does.
    const dek = await unwrapDek({ ...docA, ...base, wkm: "scope-aes-gcm" }, a, key);
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...a, kc: b.kc }, key }), "E2eeDecryptFailed", { stage: "wk" });
    await rejectsWith(openEnvelopeWithDek(docA, { ...a, kc: b.kc }, dek), "E2eeDecryptFailed", { stage: "payload" });
    for (const i of [0, 1, 15, 16, 31]) {
      await rejectsWith(openEnvelope({ doc: docA, envelope: { ...a, kc: flip(a.kc, i) }, key }), "E2eeDecryptFailed", { stage: "wk" });
      await rejectsWith(openEnvelopeWithDek(docA, { ...a, kc: flip(a.kc, i) }, dek), "E2eeDecryptFailed", { stage: "payload" });
    }
    // Missing or of the wrong size: not an envelope.
    const { kc: _kc, ...noKc } = a;
    await rejectsWith(openEnvelope({ doc: docA, envelope: noKc, key }), "E2eeInvalidEnvelope", { reason: "shape" });
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...a, kc: a.kc.slice(0, 31) }, key }), "E2eeInvalidEnvelope", { reason: "shape" });
  });

  it("a ciphertext that the AEAD would accept under another DEK is refused by kc, before the AEAD runs", async () => {
    // An 'invisible salamander': an AEAD that accepts any key for this ct. kc alone must stop the wrong DEK.
    let calls = 0;
    const salamander: CryptoProvider = {
      name: "salamander",
      aesGcmEncrypt: async () => new Uint8Array(16),
      aesGcmDecrypt: async () => {
        calls++;
        return utf8('{"body":"the other plaintext"}');
      },
    };
    const scopeKey = randomBytes(32);
    const { envelope, dek } = await forge('{"body":"x"}', scopeKey);
    const otherDek = randomBytes(32);
    await rejectsWith(openEnvelopeWithDek(docA, envelope, otherDek, { provider: salamander }), "E2eeDecryptFailed", { stage: "payload" });
    expect(calls).toBe(0);
    // With the DEK the envelope commits to, the (lying) AEAD is reached.
    expect((await openEnvelopeWithDek(docA, envelope, dek, { provider: salamander })).fields).toEqual({ body: "the other plaintext" });
    expect(calls).toBe(1);
    // And a real AEAD refuses another DEK too.
    await rejectsWith(openEnvelopeWithDek(docA, envelope, otherDek), "E2eeDecryptFailed", { stage: "payload" });
  });

  it("kc binds the AAD: the envelope moved to another document fails even with its own DEK", async () => {
    const scopeKey = randomBytes(32);
    const { envelope, dek } = await forge('{"body":"x"}', scopeKey);
    await rejectsWith(openEnvelopeWithDek({ ...docA, docId: "msg_other" }, envelope, dek), "E2eeDecryptFailed", { stage: "payload" });
  });
});

describe("envelope snapshot and limits", () => {
  it("validates and decrypts one copy: mutating the caller's object mid-open changes nothing", async () => {
    const scopeKey = randomBytes(32);
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey }, fields });
    const mine = { ...env, ct: new Uint8Array(env.ct), kc: new Uint8Array(env.kc) };
    const doc = { ...docA };
    const out = await openEnvelope({
      doc,
      envelope: mine,
      key: async () => {
        mine.ct[0]! ^= 1;
        mine.kc[0]! ^= 1;
        mine.scope = "mailbox:other";
        doc.docId = "msg_other";
        return { wkm: "scope-aes-gcm", scopeKey };
      },
    });
    expect(out.fields).toEqual(fields);
    expect(out.scope).toBe(base.scope);
  });

  it("parseEnvelope reads each field once and returns a frozen copy", async () => {
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields, files: ["f1"] });
    let reads = 0;
    const tricky = { ...env };
    Object.defineProperty(tricky, "ct", {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? env.ct : new Uint8Array(3);
      },
    });
    const parsed = parseEnvelope(tricky);
    expect(reads).toBe(1);
    expect(parsed.ct).toEqual(env.ct);
    expect(parsed.ct).not.toBe(env.ct);
    expect(parsed.files).not.toBe(env.files);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.files)).toBe(true);
    // A throwing getter is a malformed envelope, not a foreign error.
    const throwing = { ...env };
    Object.defineProperty(throwing, "iv", { enumerable: true, get: () => { throw new Error("secret"); } });
    await rejectsWith(() => parseEnvelope(throwing), "E2eeInvalidEnvelope", { reason: "shape" });
  });

  it("refuses envelopes over the limits before any work", async () => {
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields });
    const L = E2EE_LIMITS;
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(4, "0")}`);
    for (const patch of [
      { scope: "s".repeat(L.scope + 1) },
      { gid: "g".repeat(L.gid + 1) },
      { fv: "v".repeat(L.fv + 1) },
      { files: ids(L.files + 1) },
      { files: ["f".repeat(L.fileId + 1)] },
      { ct: new Uint8Array(L.ct + 1) },
    ]) {
      await rejectsWith(() => parseEnvelope({ ...env, ...patch }), "E2eeInvalidEnvelope", { reason: "limit" });
    }
    // At the limits: well formed (authentication is another matter).
    expect(() => parseEnvelope({ ...env, scope: "s".repeat(L.scope), gid: "g".repeat(L.gid), fv: "v".repeat(L.fv), files: ids(L.files) })).not.toThrow();
  });

  it("sealEnvelope refuses what openEnvelope would", async () => {
    const key = { wkm: "scope-aes-gcm" as const, scopeKey: randomBytes(32) };
    await rejectsWith(sealEnvelope({ doc: docA, scope: "s".repeat(E2EE_LIMITS.scope + 1), epoch: 1, key, fields }), "E2eeInvalidInput", { what: "envelope" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields, files: Array.from({ length: E2EE_LIMITS.files + 1 }, (_, i) => `f${i}`) }), "E2eeInvalidInput", { what: "envelope" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields, gid: "g".repeat(E2EE_LIMITS.gid + 1) }), "E2eeInvalidInput", { what: "envelope" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields: { big: "x".repeat(E2EE_LIMITS.ct) } }), "E2eeInvalidInput", { what: "fields", reason: "length" });
  });
});

describe("the key resolver", () => {
  it("its errors are replaced (E2eeKeyMissing); ours pass through", async () => {
    const scopeKey = randomBytes(32);
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey }, fields });
    const thrown = await rejectsWith(
      openEnvelope({
        doc: docA,
        envelope: env,
        key: () => {
          throw Object.assign(new Error("vault said: passphrase hunter2"), { data: { scopeKey: Array.from(scopeKey) } });
        },
      }),
      "E2eeKeyMissing",
      { scope: base.scope, epoch: base.epoch, wkm: "scope-aes-gcm" },
    );
    expect(String((thrown as Error).message)).not.toContain("hunter2");
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: async () => Promise.reject(new Error("hunter2")) }), "E2eeKeyMissing");
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: () => (randomBytes(-1), undefined) }), "E2eeInvalidInput", { what: "length" });
  });
});

describe("keys and options are read once", () => {
  it("a throwing getter on a key (resolved or given) is E2eeKeyMissing, with nothing of the app's error", async () => {
    const k = scopeKeys();
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: k.scopeKey }, fields });
    const boom = (field: string) => {
      const o = { wkm: "scope-aes-gcm", scopeKey: k.scopeKey } as Record<string, unknown>;
      Object.defineProperty(o, field, { get: () => { throw new Error("SECRET hunter2"); } });
      return o as E2eeOpenKey;
    };
    for (const field of ["wkm", "scopeKey"]) {
      for (const key of [boom(field), () => boom(field)]) {
        const e = await rejectsWith(openEnvelope({ doc: docA, envelope: env, key }), "E2eeKeyMissing", { scope: base.scope, epoch: base.epoch, wkm: "scope-aes-gcm" });
        expect(JSON.stringify(e) + String((e as Error).message) + String((e as Error).stack)).not.toContain("hunter2");
      }
    }
    // Sealing: a throwing getter is E2eeInvalidInput (key), not the app's error.
    const sealKey = { wkm: "scope-aes-gcm" } as Record<string, unknown>;
    Object.defineProperty(sealKey, "scopeKey", { get: () => { throw new Error("SECRET hunter2"); } });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: sealKey as never, fields }), "E2eeInvalidInput", { what: "key", reason: "type" });
  });

  it("a key whose getter changes its answer is read once", async () => {
    const k = scopeKeys();
    const env = await sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: k.scopeKey }, fields });
    let reads = 0;
    const key = { scopeKey: k.scopeKey } as Record<string, unknown>;
    Object.defineProperty(key, "wkm", { get: () => (reads++ === 0 ? "scope-aes-gcm" : "hpke-x25519") });
    expect((await openEnvelope({ doc: docA, envelope: env, key: key as never })).fields).toEqual(fields);
    expect(reads).toBe(1);
  });

  it("sealEnvelope snapshots key, gid and fv before its first await", async () => {
    const scopeKey = randomBytes(32);
    const key: { wkm: "scope-aes-gcm" | "hpke-x25519"; scopeKey: Uint8Array } = { wkm: "scope-aes-gcm", scopeKey: new Uint8Array(scopeKey) };
    const options = { doc: docA, ...base, key: key as never, fields, gid: "g", fv: "v1" };
    const sealing = sealEnvelope(options);
    // The caller changes everything while the seal is pending.
    key.wkm = "hpke-x25519";
    key.scopeKey.fill(0);
    options.gid = "g".repeat(E2EE_LIMITS.gid + 1);
    options.fv = "v".repeat(E2EE_LIMITS.fv + 1);
    const env = await sealing;
    expect(env.wkm).toBe("scope-aes-gcm");
    expect(env.gid).toBe("g");
    expect(env.fv).toBe("v1");
    expect(() => parseEnvelope(env)).not.toThrow();
    expect((await openEnvelope({ doc: docA, envelope: env, key: { wkm: "scope-aes-gcm", scopeKey } })).fields).toEqual(fields);
  });

  it("$-prefixed field names are refused at any depth; bytes and tag-free values round-trip", async () => {
    const key = { wkm: "scope-aes-gcm" as const, scopeKey: randomBytes(32) };
    for (const f of [{ $bytes: "AA" }, { a: { $bytes: "AA" } }, { a: [{ $int64: "1" }] }, { a: { b: { $float: "NaN" } } }, { a: { $x: 1 } }]) {
      await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields: f }), "E2eeInvalidInput", { what: "fields", reason: "reserved" });
    }
    const ok = { body: Uint8Array.of(0, 1, 2), n: 5n, nested: { list: [1, "x", { y: Uint8Array.of(9) }], "a$b": true }, f: Number.NaN };
    const env = await sealEnvelope({ doc: docA, ...base, key, fields: ok });
    expect((await openEnvelope({ doc: docA, envelope: env, key })).fields).toEqual(ok);
    // Not an Ember value: refused, not silently dropped.
    for (const f of [{ d: new Date(0) }, { m: new Map() }, { a: [1, undefined] }]) {
      await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields: f as never }), "E2eeInvalidInput", { what: "fields", reason: "format" });
    }
  });

  it("files limits apply before encoding: duplicates count once, an over-long id is refused at once", async () => {
    const key = { wkm: "scope-aes-gcm" as const, scopeKey: randomBytes(32) };
    // 10 000 copies of one id: one distinct id.
    const many = await sealEnvelope({ doc: docA, ...base, key, fields, files: new Array<string>(10_000).fill("f1") });
    expect(many.files).toEqual(["f1"]);
    const ids = Array.from({ length: E2EE_LIMITS.files }, (_, i) => `f${String(i).padStart(4, "0")}`).reverse();
    expect((await sealEnvelope({ doc: docA, ...base, key, fields, files: [...ids, ...ids] })).files).toEqual([...ids].reverse());
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields, files: [...ids, "zz"] }), "E2eeInvalidInput", { what: "envelope", reason: "range" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key, fields, files: ["f".repeat(E2EE_LIMITS.fileId + 1)] }), "E2eeInvalidInput", { what: "envelope", reason: "range" });
  });
});

describe("HPKE context: nonce safety", () => {
  const info = utf8("ctx");
  const msgs = Array.from({ length: 6 }, (_, i) => utf8(`message ${i}`));

  it("concurrent seals use consecutive sequence numbers, never the same one", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const { enc, context } = setupBaseS(HPKE_CLASSIC, kp.publicKey, { info });
    const cts = await Promise.all(msgs.map((m) => context.seal(m)));
    // Identical plaintexts sealed concurrently: all different (different nonces).
    const same = await Promise.all([context.seal(msgs[0]!), context.seal(msgs[0]!), context.seal(msgs[0]!)]);
    expect(new Set(same.map((c) => Array.from(c).join())).size).toBe(3);
    const r = setupBaseR(HPKE_CLASSIC, enc, kp.secretKey, { info });
    for (let i = 0; i < msgs.length; i++) expect(await r.open(cts[i]!)).toEqual(msgs[i]);
    for (const c of same) expect(await r.open(c)).toEqual(msgs[0]);
  });

  it("concurrent opens are serialized: in order they all open; a duplicate is refused once and does not skip a message", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const { enc, context } = setupBaseS(HPKE_CLASSIC, kp.publicKey, { info });
    const cts: Uint8Array[] = [];
    for (const m of msgs) cts.push(await context.seal(m));
    const r1 = setupBaseR(HPKE_CLASSIC, enc, kp.secretKey, { info });
    expect(await Promise.all(cts.map((c) => r1.open(c)))).toEqual(msgs);
    const r2 = setupBaseR(HPKE_CLASSIC, enc, kp.secretKey, { info });
    const [first, dup] = await Promise.allSettled([r2.open(cts[0]!), r2.open(cts[0]!)]);
    expect(first.status).toBe("fulfilled");
    expect(dup.status).toBe("rejected");
    expect((dup as PromiseRejectedResult).reason.code).toBe("E2eeDecryptFailed");
    expect(await r2.open(cts[1]!)).toEqual(msgs[1]);
    // A failed open does not advance the sequence.
    const r3 = setupBaseR(HPKE_CLASSIC, enc, kp.secretKey, { info });
    await rejectsWith(r3.open(cts[1]!), "E2eeDecryptFailed", { stage: "hpke" });
    expect(await r3.open(cts[0]!)).toEqual(msgs[0]);
  });

  it("a seal that fails in the AEAD ends the context; an input error does not", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    let failNext = false;
    const flaky: CryptoProvider = {
      name: "flaky",
      aesGcmEncrypt: (k, iv, pt, aad) => {
        if (failNext) throw new Error("hardware fault");
        return cryptoEntry.webCryptoProvider.aesGcmEncrypt(k, iv, pt, aad);
      },
      aesGcmDecrypt: (k, iv, ct, aad) => cryptoEntry.webCryptoProvider.aesGcmDecrypt(k, iv, ct, aad),
    };
    const { enc, context } = setupBaseS(HPKE_CLASSIC, kp.publicKey, { info, provider: flaky });
    await rejectsWith(context.seal("not bytes" as never), "E2eeInvalidInput", { what: "message" });
    const c0 = await context.seal(msgs[0]!);
    expect(await hpkeOpenSeq(kp.secretKey, enc, [c0])).toEqual([msgs[0]]);
    failNext = true;
    await rejectsWith(context.seal(msgs[1]!), "E2eeCryptoFailed", { stage: "aead" });
    failNext = false;
    await rejectsWith(context.seal(msgs[1]!), "E2eeCryptoFailed", { stage: "hpke" });
  });

  it("destroy() fails every queued and later operation", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const { context } = setupBaseS(HPKE_CLASSIC, kp.publicKey, { info });
    const p1 = context.seal(msgs[0]!);
    const p2 = context.seal(msgs[1]!);
    context.destroy();
    await rejectsWith(p1, "E2eeCryptoFailed", { stage: "hpke" });
    await rejectsWith(p2, "E2eeCryptoFailed", { stage: "hpke" });
    await rejectsWith(context.seal(msgs[2]!), "E2eeCryptoFailed", { stage: "hpke" });
  });

  it("roles are fixed: a sender context cannot open, a recipient context cannot seal (no nonce reuse)", async () => {
    for (const suite of [HPKE_CLASSIC, HPKE_PQ_HYBRID]) {
      const kp = generateHpkeKeyPair(suite);
      const { enc, context: s } = setupBaseS(suite, kp.publicKey, { info });
      const r = setupBaseR(suite, enc, kp.secretKey, { info });
      expect([s.role, r.role]).toEqual(["S", "R"]);
      const c0 = await s.seal(msgs[0]!);
      // The types already refuse the wrong direction; the runtime refuses it too (e.g. plain JS callers).
      // @ts-expect-error a recipient context has no `seal`
      await rejectsWith(r.seal(msgs[1]!), "E2eeInvalidInput", { what: "context", reason: "mismatch" });
      // @ts-expect-error a sender context has no `open`
      await rejectsWith(s.open(c0), "E2eeInvalidInput", { what: "context", reason: "mismatch" });
      // Neither refusal used a nonce: the next seal and open are still seq 0 / seq 1 in step.
      expect(await r.open(c0)).toEqual(msgs[0]);
      expect(await r.open(await s.seal(msgs[1]!))).toEqual(msgs[1]);
      // export / destroy for both.
      expect(s.export(utf8("e"), 32)).toEqual(r.export(utf8("e"), 32));
      s.destroy();
      r.destroy();
    }
  });

  it("a queued seal skipped by destroy() still clears its plaintext copy", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const flaky: CryptoProvider = {
      name: "flaky",
      aesGcmEncrypt: () => {
        throw new Error("hardware fault");
      },
      aesGcmDecrypt: (k, iv, ct, aad) => cryptoEntry.webCryptoProvider.aesGcmDecrypt(k, iv, ct, aad),
    };
    const { context } = setupBaseS(HPKE_CLASSIC, kp.publicKey, { info, provider: flaky });
    const secret = utf8("queued secret plaintext 0123456789");
    const cleared: string[] = [];
    const fill = Uint8Array.prototype.fill;
    const spy = vi.spyOn(Uint8Array.prototype, "fill").mockImplementation(function (this: Uint8Array, ...args: Parameters<Uint8Array["fill"]>) {
      if (args[0] === 0 && this.length === secret.length) cleared.push(Array.from(this).join());
      return fill.apply(this, args);
    });
    try {
      const first = context.seal(msgs[0]!);
      const queued = context.seal(secret);
      await rejectsWith(first, "E2eeCryptoFailed", { stage: "aead" });
      await rejectsWith(queued, "E2eeCryptoFailed", { stage: "hpke" });
    } finally {
      spy.mockRestore();
    }
    expect(cleared).toContain(Array.from(secret).join());
    // The caller's own buffer is theirs: untouched.
    expect(secret).toEqual(utf8("queued secret plaintext 0123456789"));
  });

  it("X-Wing DeriveKeyPair returns the detached seed as the secret key, and publicKeyOf leaves it intact", () => {
    const ikm = Uint8Array.from({ length: 32 }, (_, i) => i);
    const kp = cryptoEntry.XWING_KEM.deriveKeyPair(ikm);
    expect(kp.secretKey).toEqual(shake256(ikm, 32));
    const before = new Uint8Array(kp.secretKey);
    expect(cryptoEntry.XWING_KEM.publicKeyOf(kp.secretKey)).toEqual(kp.publicKey);
    expect(kp.secretKey).toEqual(before);
    expect(ikm).toEqual(Uint8Array.from({ length: 32 }, (_, i) => i));
  });

  async function hpkeOpenSeq(sk: Uint8Array, enc: Uint8Array, cts: Uint8Array[]): Promise<Uint8Array[]> {
    const r = setupBaseR(HPKE_CLASSIC, enc, sk, { info });
    const out: Uint8Array[] = [];
    for (const c of cts) out.push(await r.open(c));
    return out;
  }
});

describe("low-order enc fails like any tampered one", () => {
  it("X25519: an all-zero (small-order) enc is E2eeDecryptFailed (stage kem), not E2eeInvalidInput", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const sealed = await hpkeSeal(HPKE_CLASSIC, kp.publicKey, utf8("x"));
    for (const enc of [new Uint8Array(32), Uint8Array.of(1, ...new Array<number>(31).fill(0))]) {
      await rejectsWith(hpkeOpen(HPKE_CLASSIC, kp.secretKey, enc, sealed.ct), "E2eeDecryptFailed", { stage: "kem" });
      await rejectsWith(() => setupBaseR(HPKE_CLASSIC, enc, kp.secretKey), "E2eeDecryptFailed", { stage: "kem" });
    }
    // Sealing TO a small-order public key is the caller's bad input.
    await rejectsWith(hpkeSeal(HPKE_CLASSIC, new Uint8Array(32), utf8("x")), "E2eeInvalidInput", { what: "publicKey" });
  });

  it("X-Wing: a zeroed X25519 part of enc is E2eeDecryptFailed", async () => {
    const kp = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    const sealed = await hpkeSeal(HPKE_PQ_HYBRID, kp.publicKey, utf8("x"));
    const enc = new Uint8Array(sealed.enc);
    enc.fill(0, enc.length - 32);
    await rejectsWith(hpkeOpen(HPKE_PQ_HYBRID, kp.secretKey, enc, sealed.ct), "E2eeDecryptFailed");
  });

  it("an envelope with a low-order enc in wk fails at stage wk", async () => {
    const k = scopeKeys();
    const env = await sealToPublicKey({ doc: docA, ...base, wkm: "hpke-x25519", publicKey: k.classic.publicKey, fields });
    const wk = new Uint8Array(env.wk);
    wk.fill(0, 0, 32);
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...env, wk }, key: k.resolver, expect: { wkm: "hpke-x25519" } }), "E2eeDecryptFailed", { stage: "wk" });
  });
});

describe("errors: internal helpers and closed labels", () => {
  it("no entry point exports fail, guard or the helpers", () => {
    for (const mod of [root, cryptoEntry] as Array<Record<string, unknown>>) {
      for (const name of ["fail", "guard", "guardAsync", "invalidInput", "invalidAad", "invalidEnvelope", "decryptFailed", "cryptoFailed", "assertBytes"]) {
        expect(name in mod, name).toBe(false);
      }
    }
    expect(typeof root.isE2eeError).toBe("function");
    // 12 through PR 3, + E2eePairingFailed and E2eeBackupInvalid (PR 4), + the four Kt* errors (PR 9), + E2eeLocked and
    // E2eePolicyRefused (PR 5), + E2eeMigrationFailed (PR 7), + KtWitnessStorageRefused (#493).
    expect(root.E2EE_ERROR_CODES.length).toBe(22);
  });

  it("a label outside its closed list never reaches data", () => {
    const leak = "secret-value-0123456789";
    for (const e of [
      fail("E2eeInvalidInput", { what: leak, reason: "type" }),
      fail("E2eeInvalidAad", { component: "files", reason: leak }),
      fail("E2eeDecryptFailed", { stage: leak }),
      fail("E2eeDecryptFailed", { stage: "payload", wkm: leak as never }),
      fail("E2eeDecryptFailed", { stage: "payload", note: leak } as never),
      fail("E2eeUnsupported", { what: leak }),
      fail("E2eeCryptoFailed", { stage: leak }),
      fail("E2eeCryptoUnavailable", { what: leak }),
      fail("E2eeSignatureInvalid", { suite: leak }),
      fail("E2eeInvalidInput", { what: "iv", reason: "length", sizes: { expected: leak as never } }),
      fail("E2eeKeyMissing", { scope: "s".repeat(600), epoch: 1, wkm: "scope-aes-gcm" }),
      fail("E2eeSigchainInvalid", { chain: "org", reason: leak }),
      fail("E2eeSigchainInvalid", { chain: leak, reason: "fork" }),
      fail("E2eeSigchainReset", { chain: "user", chainGen: 2, mode: leak }),
      fail("E2eeGrantInvalid", { reason: leak }),
    ]) {
      expect((e as { code: string }).code).toBe("E2eeCryptoFailed");
      expect((e as { data: unknown }).data).toEqual({ stage: "internal" });
    }
    expect((fail("E2eeInvalidInput", { what: "iv", reason: "length", sizes: { expected: 12, got: 8 } }) as { data: unknown }).data).toEqual({ what: "iv", reason: "length", sizes: { expected: 12, got: 8 } });
  });
});

describe("CSPRNG", () => {
  const subtle = globalThis.crypto.subtle;
  const real = globalThis.crypto.getRandomValues.bind(globalThis.crypto);

  it("randomBytes validates the length", async () => {
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", 2 ** 25]) await rejectsWith(() => randomBytes(n as number), "E2eeInvalidInput", { what: "length", reason: "range" });
    expect(randomBytes(0).length).toBe(0);
  });

  it("fills in chunks within the getRandomValues quota", () => {
    const sizes: number[] = [];
    vi.stubGlobal("crypto", {
      subtle,
      getRandomValues: (a: Uint8Array<ArrayBuffer>) => {
        sizes.push(a.byteLength);
        if (a.byteLength > 65536) throw new Error("QuotaExceededError");
        return real(a);
      },
    });
    const b = randomBytes(200_000);
    expect(b.length).toBe(200_000);
    expect(sizes).toEqual([65536, 65536, 65536, 200_000 - 3 * 65536]);
  });

  it("a failing getRandomValues is E2eeCryptoUnavailable, never a fallback", async () => {
    vi.stubGlobal("crypto", {
      subtle,
      getRandomValues: () => {
        throw new Error("boom");
      },
    });
    await rejectsWith(() => randomBytes(16), "E2eeCryptoUnavailable", { what: "random" });
  });

  it("KEM encapsulation without a CSPRNG is E2eeCryptoUnavailable, not a bad public key", async () => {
    const mlkem = mlKem768Keygen();
    const xwing = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    vi.stubGlobal("crypto", { subtle });
    await rejectsWith(() => mlKem768Encapsulate(mlkem.publicKey), "E2eeCryptoUnavailable", { what: "random" });
    await rejectsWith(() => xwingEncapsulate(xwing.publicKey), "E2eeCryptoUnavailable", { what: "random" });
  });
});

describe("typed errors from the byte and hash helpers", () => {
  it("fromHex", async () => {
    await rejectsWith(() => fromHex("gg"), "E2eeInvalidInput", { what: "hex", reason: "format" });
    await rejectsWith(() => fromHex("abc"), "E2eeInvalidInput", { what: "hex", reason: "format" });
    await rejectsWith(() => fromHex(1 as never), "E2eeInvalidInput", { what: "hex", reason: "type" });
    expect(fromHex("00ff")).toEqual(Uint8Array.of(0, 255));
  });

  it("sha256 / sha3_256 / shake256", async () => {
    await rejectsWith(() => shake256(new Uint8Array(0), -1), "E2eeInvalidInput", { what: "length" });
    await rejectsWith(() => shake256(new Uint8Array(0), 1.5), "E2eeInvalidInput", { what: "length" });
    await rejectsWith(() => shake256(new Uint8Array(0), 2 ** 21), "E2eeInvalidInput", { what: "length" });
    await rejectsWith(() => shake256("x" as never, 32), "E2eeInvalidInput", { what: "message" });
    await rejectsWith(() => sha256("x" as never), "E2eeInvalidInput", { what: "message" });
    await rejectsWith(() => sha3_256(undefined as never), "E2eeInvalidInput", { what: "message" });
    expect(cryptoEntry.hex(sha256(utf8("abc")))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("canonicalFiles / encodeAad refuse sparse arrays with E2eeInvalidAad", async () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, "file_a"] as unknown as string[];
    await rejectsWith(() => canonicalFiles(new Array<string>(1)), "E2eeInvalidAad", { component: "files", reason: "type" });
    await rejectsWith(() => canonicalFiles(sparse), "E2eeInvalidAad", { component: "files", reason: "type" });
    await rejectsWith(() => encodeAad({ ...docA, ...base, wkm: "scope-aes-gcm", files: sparse }), "E2eeInvalidAad", { component: "files" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields, files: sparse }), "E2eeInvalidAad", { component: "files" });
  });
});

describe("blind indexes", () => {
  const key = Uint8Array.from({ length: 32 }, (_, i) => i);

  it("the string and byte forms compare equal; malformed ones are refused", async () => {
    const s = blindIndex(key, "users", "email", "a@b.test");
    const b = blindIndexBytes(key, "users", "email", "a@b.test");
    expect(blindIndexEquals(s, b)).toBe(true);
    expect(blindIndexEquals(b, s)).toBe(true);
    expect(blindIndexEquals(s, s)).toBe(true);
    expect(blindIndexEquals(b, new Uint8Array(b))).toBe(true);
    expect(blindIndexEquals(s, blindIndexBytes(key, "users", "email", "c@d.test"))).toBe(false);
    // Non-canonical base64url (spare bits set), wrong length, wrong alphabet, wrong byte length.
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const nonCanonical = s.slice(0, 21) + last[(last.indexOf(s[21]!) & ~3) | 1];
    for (const bad of [nonCanonical, s.slice(0, 21), s + "A", s.slice(0, 21) + "=", s.slice(0, 21) + "+"]) {
      await rejectsWith(() => blindIndexEquals(bad, s), "E2eeInvalidInput", { what: "blindIndex" });
    }
    await rejectsWith(() => blindIndexEquals(b.subarray(1), b), "E2eeInvalidInput", { what: "blindIndex", reason: "length" });
    await rejectsWith(() => blindIndexEquals(1 as never, b), "E2eeInvalidInput", { what: "blindIndex", reason: "type" });
  });

  it("parity: fixed values (same in Node, workerd and JavaScriptCore)", () => {
    // Computed once and pinned: a different engine / Unicode table that changed one of these would show here.
    const pinned: Array<[string, "exact" | "lowercase" | "email", string, string]> = [
      ["Ana", "exact", "Ana", "dmeBwCObhvu4Z6S83JGaJw"],
      ["ÉCOLE", "lowercase", "école", "WsfJrV0HoR9qO1kmD0JMbg"],
      ["ÉCOLE", "lowercase", "école", "WsfJrV0HoR9qO1kmD0JMbg"],
      ["ΣΊΣΥΦΟΣ", "lowercase", "σίσυφος", "-45LbMi8MY60E-jEQYp4Bg"],
      ["İstanbul", "lowercase", "i̇stanbul", "LBi21qWgtZSp0FSDPAFnwg"],
      ["  Ana@Example.COM ", "email", "ana@example.com", "V5dj53NzFBZ-V_nSMAovoA"],
      ["STRASSE straße", "lowercase", "strasse straße", "sQBBoHlxpB6w6SAVGz9LDQ"],
    ];
    for (const [value, mode, normalized, index] of pinned) {
      expect(normalizeBlindIndexValue(value, mode)).toBe(normalized);
      expect(blindIndex(key, "users", "email", value, mode)).toBe(index);
    }
  });
});
