/**
 * HPKE (RFC 9180), base mode, for key wrapping and zero-access sealing (docs/design/e2ee.md §3.1).
 *
 * Suites:
 * - `classic` (`wkm: "hpke-x25519"`): DHKEM(X25519, HKDF-SHA256) 0x0020, HKDF-SHA256 0x0001, AES-256-GCM 0x0002;
 * - `pq-hybrid` (`wkm: "hpke-x25519-mlkem768"`): X-Wing 0x647a (X25519 + ML-KEM-768, draft-connolly-cfrg-xwing-kem
 *   §"Use in HPKE": the KEM's shared secret goes straight into the key schedule), HKDF-SHA256, AES-256-GCM.
 *
 * The KEM and AEAD are parameters so the RFC 9180 test vectors (AES-128-GCM and AES-256-GCM) run against the same
 * code. The P-256 suite of iOS pushes is not here: it stays in `@freecorps/ember-push` (`packages/push/src/hpke.ts`,
 * what the Notification Service Extension opens), and PR 8 uses it from there.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { assertAnyBytes, assertBytes, cryptoFailed, decryptFailed, guard, invalidInput, unsupported } from "../errors.ts";
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH } from "./aes.ts";
import { concat, copy, i2osp, isAllZero, utf8, zeroize, type Bytes } from "./bytes.ts";
import { hkdfExpand, hkdfExtract, SHA256_LENGTH, shake256 } from "./hkdf.ts";
import { randomBytes, type CryptoProvider } from "./provider.ts";
import { XWING, xwingDecapsulate, xwingEncapsulate, xwingKeygen, xwingPublicKey } from "./pq.ts";

export interface HpkeKem {
  readonly id: number;
  readonly name: string;
  readonly nSecret: number;
  readonly nEnc: number;
  readonly nPk: number;
  readonly nSk: number;
  /** Bytes of randomness `encap` consumes (an `ikmE` for DHKEM, an `eseed` for X-Wing). */
  readonly nEncapRandom: number;
  /** RFC 9180 DeriveKeyPair. */
  deriveKeyPair(ikm: Uint8Array): { publicKey: Bytes; secretKey: Bytes };
  publicKeyOf(secretKey: Uint8Array): Bytes;
  encap(publicKey: Uint8Array, randomness: Uint8Array): { sharedSecret: Bytes; enc: Bytes };
  decap(enc: Uint8Array, secretKey: Uint8Array): Bytes;
}

export interface HpkeAead {
  readonly id: number;
  readonly name: string;
  readonly nK: 16 | 32;
  readonly nN: 12;
  readonly nT: 16;
}

export interface HpkeSuite {
  readonly kem: HpkeKem;
  readonly kdfId: 0x0001;
  readonly aead: HpkeAead;
}

export const AEAD_AES_128_GCM: HpkeAead = Object.freeze({ id: 0x0001, name: "AES-128-GCM", nK: 16, nN: GCM_IV_LENGTH, nT: 16 });
export const AEAD_AES_256_GCM: HpkeAead = Object.freeze({ id: 0x0002, name: "AES-256-GCM", nK: 32, nN: GCM_IV_LENGTH, nT: 16 });
export const KDF_HKDF_SHA256 = 0x0001;

const HPKE_V1 = utf8("HPKE-v1");
const EMPTY = new Uint8Array(0);

function labeledExtract(suiteId: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Bytes {
  return hkdfExtract(salt, concat(HPKE_V1, suiteId, utf8(label), ikm));
}

function labeledExpand(suiteId: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, length: number): Bytes {
  return hkdfExpand(prk, concat(i2osp(length, 2), HPKE_V1, suiteId, utf8(label), info), length);
}

// ------------------------------------------------------------------------------------------- KEMs

const X25519_LENGTH = 32;

/** DHKEM(X25519, HKDF-SHA256), RFC 9180 §4.1 and §7.1. */
export const DHKEM_X25519_HKDF_SHA256: HpkeKem = (() => {
  const id = 0x0020;
  const suiteId = concat(utf8("KEM"), i2osp(id, 2));
  const publicKeyOf = (sk: Uint8Array): Bytes => {
    assertBytes(sk, X25519_LENGTH, "secretKey");
    return guard(() => x25519.getPublicKey(sk) as Bytes, () => cryptoFailed("kem"));
  };
  /**
   * X25519 with the all-zero check. `refuse` is the error for a bad peer key: `E2eeInvalidInput` when encapsulating
   * to a recipient's public key (the caller's input), `E2eeDecryptFailed` (stage `kem`) when decapsulating an `enc`
   * read from an envelope, so a low-order `enc` fails exactly like any other tampered one (no distinguishable error).
   */
  const dh = (sk: Uint8Array, pk: Uint8Array, refuse: () => Error): Bytes => {
    const out = guard(() => x25519.getSharedSecret(sk, pk) as Bytes, refuse);
    // RFC 9180 §7.1.4 / RFC 7748 §6.1: a small-order public key yields all zeros; refuse it.
    if (isAllZero(out)) {
      zeroize(out);
      throw refuse();
    }
    return out;
  };
  const extractAndExpand = (dhOut: Uint8Array, kemContext: Uint8Array): Bytes => {
    const prk = labeledExtract(suiteId, EMPTY, "eae_prk", dhOut);
    try {
      return labeledExpand(suiteId, prk, "shared_secret", kemContext, 32);
    } finally {
      zeroize(prk);
    }
  };
  const deriveKeyPair = (ikm: Uint8Array): { publicKey: Bytes; secretKey: Bytes } => {
    assertAnyBytes(ikm, "seed");
    if (ikm.length < X25519_LENGTH) throw invalidInput("seed", "length", { expected: X25519_LENGTH, got: ikm.length });
    const prk = labeledExtract(suiteId, EMPTY, "dkp_prk", ikm);
    try {
      const secretKey = labeledExpand(suiteId, prk, "sk", EMPTY, X25519_LENGTH);
      return { secretKey, publicKey: publicKeyOf(secretKey) };
    } finally {
      zeroize(prk);
    }
  };
  return Object.freeze({
    id,
    name: "DHKEM(X25519, HKDF-SHA256)",
    nSecret: 32,
    nEnc: X25519_LENGTH,
    nPk: X25519_LENGTH,
    nSk: X25519_LENGTH,
    nEncapRandom: X25519_LENGTH,
    deriveKeyPair,
    publicKeyOf,
    encap(pkR: Uint8Array, randomness: Uint8Array) {
      assertBytes(pkR, X25519_LENGTH, "publicKey");
      const eph = deriveKeyPair(randomness);
      let dhOut: Bytes | undefined;
      try {
        dhOut = dh(eph.secretKey, pkR, () => invalidInput("publicKey", "format"));
        return { sharedSecret: extractAndExpand(dhOut, concat(eph.publicKey, pkR)), enc: eph.publicKey };
      } finally {
        zeroize(eph.secretKey, dhOut);
      }
    },
    decap(enc: Uint8Array, skR: Uint8Array) {
      assertBytes(enc, X25519_LENGTH, "enc");
      assertBytes(skR, X25519_LENGTH, "secretKey");
      const dhOut = dh(skR, enc, () => decryptFailed({ stage: "kem" }));
      try {
        return extractAndExpand(dhOut, concat(enc, publicKeyOf(skR)));
      } finally {
        zeroize(dhOut);
      }
    },
  });
})();

/** X-Wing as an HPKE KEM (draft-connolly-cfrg-xwing-kem §"Use in HPKE"), id 0x647a. */
export const XWING_KEM: HpkeKem = Object.freeze({
  id: 0x647a,
  name: "X-Wing",
  nSecret: XWING.sharedSecret,
  nEnc: XWING.cipherText,
  nPk: XWING.publicKey,
  nSk: XWING.secretKey,
  nEncapRandom: XWING.encapRandom,
  deriveKeyPair(ikm: Uint8Array) {
    assertAnyBytes(ikm, "seed");
    if (ikm.length < XWING.secretKey) throw invalidInput("seed", "length", { expected: XWING.secretKey, got: ikm.length });
    const seed = shake256(ikm, XWING.secretKey);
    try {
      // The secret key is the seed's bytes, but noble detaches it (its own copy, not `seed`): it is returned as is,
      // and clearing `seed` below does not touch it.
      return xwingKeygen(seed);
    } finally {
      zeroize(seed);
    }
  },
  publicKeyOf(secretKey: Uint8Array) {
    // noble's getPublicKey wipes the copy of the secret key its key expansion makes.
    return xwingPublicKey(secretKey);
  },
  encap(pkR: Uint8Array, randomness: Uint8Array) {
    const r = xwingEncapsulate(pkR, randomness);
    return { sharedSecret: r.sharedSecret, enc: r.cipherText };
  },
  decap(enc: Uint8Array, skR: Uint8Array) {
    assertBytes(enc, XWING.cipherText, "enc");
    return xwingDecapsulate(enc, skR);
  },
});

export const HPKE_CLASSIC: HpkeSuite = Object.freeze({ kem: DHKEM_X25519_HKDF_SHA256, kdfId: KDF_HKDF_SHA256, aead: AEAD_AES_256_GCM });
export const HPKE_PQ_HYBRID: HpkeSuite = Object.freeze({ kem: XWING_KEM, kdfId: KDF_HKDF_SHA256, aead: AEAD_AES_256_GCM });

// ------------------------------------------------------------------------------------------- key schedule

/**
 * An HPKE encryption context (RFC 9180 §5.2). Call `destroy()` when done to clear its keys.
 *
 * Roles (RFC 9180 §5.2): a context from `setupBaseS` is the sender's (`role: "S"`) and only seals; one from
 * `setupBaseR` is the recipient's (`role: "R"`) and only opens. The two share key and base nonce, so a recipient that
 * sealed would reuse the sender's (key, nonce) pairs: `open` on "S" and `seal` on "R" throw `E2eeInvalidInput`
 * (`context`, `mismatch`) before using any nonce. `export()` and `destroy()` work for both.
 *
 * Nonce safety: `seal` and `open` on one context run one at a time (a per-context queue), so no interleaving of
 * `await`s can read the same sequence number twice. The sequence number advances only after an operation succeeds.
 * A `seal` that fails inside the AEAD (after its nonce reached the provider) destroys the context: its nonce is
 * never handed out again, and the sender starts over with `setupBaseS`. An `open` that fails leaves the context as
 * it was (RFC 9180 §5.2), so the next authentic ciphertext still opens. `destroy()` makes every queued and later
 * call fail with `E2eeCryptoFailed` (stage `hpke`).
 */
export type HpkeRole = "S" | "R";

/**
 * Only `setupBaseS` / `setupBaseR` build contexts: the constructor wants this module-private token. Otherwise a
 * recipient could run `decap` + `keySchedule` and `new HpkeContext("S", …)` to get a context that seals with the
 * sender's (key, nonce) pairs, which the fixed roles exist to prevent. (`keySchedule` stays exported for the RFC 9180
 * vectors: whoever uses its raw `key` / `baseNonce` directly owns nonce safety.)
 */
const CONTEXT_TOKEN: unique symbol = Symbol("HpkeContext");

export class HpkeContext {
  #seq = 0;
  readonly #role: HpkeRole;
  readonly #key: Bytes;
  readonly #baseNonce: Bytes;
  readonly #exporterSecret: Bytes;
  readonly #suite: HpkeSuite;
  readonly #suiteId: Bytes;
  readonly #provider: CryptoProvider | undefined;
  #destroyed = false;
  /** The tail of this context's queue of seal / open operations. */
  #tail: Promise<unknown> = Promise.resolve();

  /** @internal Not callable from outside this module: use `setupBaseS` / `setupBaseR`. */
  constructor(token: typeof CONTEXT_TOKEN, role: HpkeRole, suite: HpkeSuite, suiteId: Bytes, key: Bytes, baseNonce: Bytes, exporterSecret: Bytes, provider: CryptoProvider | undefined) {
    if (token !== CONTEXT_TOKEN) throw invalidInput("context", "mismatch");
    if (role !== "S" && role !== "R") throw invalidInput("context", "format");
    this.#role = role;
    this.#suite = suite;
    this.#suiteId = suiteId;
    this.#key = key;
    this.#baseNonce = baseNonce;
    this.#exporterSecret = exporterSecret;
    this.#provider = provider;
  }

  /** `"S"` (sender: seals) or `"R"` (recipient: opens). */
  get role(): HpkeRole {
    return this.#role;
  }

  /** The current nonce: base_nonce XOR I2OSP(seq, Nn); fails before the sequence number could wrap. */
  #nonce(): Bytes {
    if (this.#seq >= Number.MAX_SAFE_INTEGER) throw cryptoFailed("hpke");
    const seq = i2osp(this.#seq, this.#suite.aead.nN);
    const nonce = new Uint8Array(this.#suite.aead.nN);
    for (let i = 0; i < nonce.length; i++) nonce[i] = this.#baseNonce[i]! ^ seq[i]!;
    return nonce;
  }

  /** Runs `fn` after every earlier operation of this context has settled. */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(() => {
      if (this.#destroyed) throw cryptoFailed("hpke");
      return fn();
    });
    this.#tail = run.catch(() => undefined);
    return run;
  }

  #aeadOptions(): { allowAes128: boolean; provider?: CryptoProvider } {
    return { allowAes128: this.#suite.aead.nK === 16, ...(this.#provider ? { provider: this.#provider } : {}) };
  }

  async seal(plaintext: Uint8Array, aad: Uint8Array = EMPTY): Promise<Bytes> {
    // Role and input errors are refused before the queue: they use no nonce and leave the context usable.
    if (this.#role !== "S") throw invalidInput("context", "mismatch");
    assertAnyBytes(plaintext, "message");
    assertAnyBytes(aad, "aad");
    const pt = copy(plaintext);
    const ad = copy(aad);
    try {
      return await this.#enqueue(async () => {
        const nonce = this.#nonce();
        const key = copy(this.#key);
        try {
          const ct = await aesGcmEncrypt(key, nonce, pt, ad, this.#aeadOptions());
          this.#seq++;
          return ct;
        } catch (e) {
          // The nonce may have been used: never again. The context is done. (`aesGcmEncrypt` already replaced any
          // foreign error with one of ours.)
          this.destroy();
          throw e;
        } finally {
          zeroize(key);
        }
      });
    } finally {
      // Here, not in the callback: a seal skipped because the context was destroyed meanwhile never runs it.
      zeroize(pt);
    }
  }

  async open(ciphertext: Uint8Array, aad: Uint8Array = EMPTY): Promise<Bytes> {
    if (this.#role !== "R") throw invalidInput("context", "mismatch");
    assertAnyBytes(ciphertext, "ciphertext");
    assertAnyBytes(aad, "aad");
    const ct = copy(ciphertext);
    const ad = copy(aad);
    return this.#enqueue(async () => {
      const nonce = this.#nonce();
      const key = copy(this.#key);
      try {
        const pt = await aesGcmDecrypt(key, nonce, ct, ad, this.#aeadOptions()).catch(() => {
          throw decryptFailed({ stage: "hpke" });
        });
        // The sequence number only advances on success (RFC 9180 §5.2).
        this.#seq++;
        return pt;
      } finally {
        zeroize(key);
      }
    });
  }

  /** RFC 9180 §5.3 secret export. */
  export(exporterContext: Uint8Array, length: number): Bytes {
    if (this.#destroyed) throw cryptoFailed("hpke");
    return labeledExpand(this.#suiteId, this.#exporterSecret, "sec", exporterContext, length);
  }

  destroy(): void {
    this.#destroyed = true;
    zeroize(this.#key, this.#baseNonce, this.#exporterSecret);
  }
}

/** The values RFC 9180's key schedule derives (exposed for the test vectors). */
export type KeySchedule = { key: Bytes; baseNonce: Bytes; exporterSecret: Bytes; keyScheduleContext: Bytes; secret: Bytes };

const suiteIdOf = (suite: HpkeSuite): Bytes => concat(utf8("HPKE"), i2osp(suite.kem.id, 2), i2osp(suite.kdfId, 2), i2osp(suite.aead.id, 2));

/** RFC 9180 §5.1 KeySchedule, base mode (no PSK). */
export function keySchedule(suite: HpkeSuite, sharedSecret: Uint8Array, info: Uint8Array): KeySchedule {
  if (suite.kdfId !== KDF_HKDF_SHA256) throw unsupported("kdf");
  assertAnyBytes(info, "info");
  const suiteId = suiteIdOf(suite);
  const pskIdHash = labeledExtract(suiteId, EMPTY, "psk_id_hash", EMPTY);
  const infoHash = labeledExtract(suiteId, EMPTY, "info_hash", info);
  const keyScheduleContext = concat(Uint8Array.of(0x00), pskIdHash, infoHash);
  const secret = labeledExtract(suiteId, sharedSecret, "secret", EMPTY);
  return {
    keyScheduleContext,
    secret,
    key: labeledExpand(suiteId, secret, "key", keyScheduleContext, suite.aead.nK),
    baseNonce: labeledExpand(suiteId, secret, "base_nonce", keyScheduleContext, suite.aead.nN),
    exporterSecret: labeledExpand(suiteId, secret, "exp", keyScheduleContext, SHA256_LENGTH),
  };
}

function contextOf(role: HpkeRole, suite: HpkeSuite, sharedSecret: Bytes, info: Uint8Array, provider: CryptoProvider | undefined): HpkeContext {
  try {
    const ks = keySchedule(suite, sharedSecret, info);
    zeroize(ks.secret);
    return new HpkeContext(CONTEXT_TOKEN, role, suite, suiteIdOf(suite), ks.key, ks.baseNonce, ks.exporterSecret, provider);
  } finally {
    zeroize(sharedSecret);
  }
}

/**
 * What `setupBaseS` returns: a sender context, typed without `open` (RFC 9180 contexts are one-way; the runtime
 * refuses the wrong direction too, before any nonce is used).
 */
export type HpkeSenderContext = Omit<HpkeContext, "open" | "role"> & { readonly role: "S" };
/** What `setupBaseR` returns: a recipient context, typed without `seal`. */
export type HpkeRecipientContext = Omit<HpkeContext, "seal" | "role"> & { readonly role: "R" };

export type HpkeOptions = { info?: Uint8Array; aad?: Uint8Array; provider?: CryptoProvider };
export type HpkeSealOptions = HpkeOptions & {
  /** Test vectors only: the KEM's encapsulation randomness (`ikmE` / `eseed`). Never reuse one in real use. */
  randomness?: Uint8Array;
};

/** RFC 9180 SetupBaseS: encapsulates to `publicKey` and returns `enc` and the sender's context. */
export function setupBaseS(suite: HpkeSuite, publicKey: Uint8Array, options: HpkeSealOptions = {}): { enc: Bytes; context: HpkeSenderContext } {
  assertBytes(publicKey, suite.kem.nPk, "publicKey");
  const randomness = options.randomness ?? randomBytes(suite.kem.nEncapRandom);
  assertBytes(randomness, suite.kem.nEncapRandom, "randomness");
  try {
    const { sharedSecret, enc } = suite.kem.encap(publicKey, randomness);
    return { enc, context: contextOf("S", suite, sharedSecret, options.info ?? EMPTY, options.provider) as HpkeSenderContext };
  } finally {
    if (!options.randomness) zeroize(randomness);
  }
}

/** RFC 9180 SetupBaseR: decapsulates `enc` with `secretKey` and returns the recipient's context. */
export function setupBaseR(suite: HpkeSuite, enc: Uint8Array, secretKey: Uint8Array, options: HpkeOptions = {}): HpkeRecipientContext {
  assertBytes(enc, suite.kem.nEnc, "enc");
  assertBytes(secretKey, suite.kem.nSk, "secretKey");
  const sharedSecret = guard(() => suite.kem.decap(enc, secretKey), () => decryptFailed({ stage: "kem" }));
  return contextOf("R", suite, sharedSecret, options.info ?? EMPTY, options.provider) as HpkeRecipientContext;
}

/** Single-shot HPKE seal: `{ enc, ct }` with `ct = ciphertext || tag`. */
export async function hpkeSeal(suite: HpkeSuite, publicKey: Uint8Array, plaintext: Uint8Array, options: HpkeSealOptions = {}): Promise<{ enc: Bytes; ct: Bytes }> {
  const { enc, context } = setupBaseS(suite, publicKey, options);
  try {
    return { enc, ct: await context.seal(plaintext, options.aad ?? EMPTY) };
  } finally {
    context.destroy();
  }
}

/** Single-shot HPKE open. Throws `E2eeDecryptFailed` (stage `hpke`) on any mismatch of key, info, aad or bytes. */
export async function hpkeOpen(suite: HpkeSuite, secretKey: Uint8Array, enc: Uint8Array, ct: Uint8Array, options: HpkeOptions = {}): Promise<Bytes> {
  const context = setupBaseR(suite, enc, secretKey, options);
  try {
    return await context.open(ct, options.aad ?? EMPTY);
  } finally {
    context.destroy();
  }
}

/** A fresh key pair for `suite`'s KEM (X25519: 32-byte keys; X-Wing: 32-byte secret seed, 1216-byte public key). */
export function generateHpkeKeyPair(suite: HpkeSuite): { publicKey: Bytes; secretKey: Bytes } {
  const ikm = randomBytes(suite.kem.nSk);
  try {
    return suite.kem.deriveKeyPair(ikm);
  } finally {
    zeroize(ikm);
  }
}

/** The public key of an HPKE secret key. */
export function hpkePublicKey(suite: HpkeSuite, secretKey: Uint8Array): Bytes {
  assertBytes(secretKey, suite.kem.nSk, "secretKey");
  return suite.kem.publicKeyOf(secretKey);
}
