/**
 * The User Master Key (docs/design/e2ee.md §6.1): 256 random bits, the one secret every unlock method (vault slots,
 * pairing, a device's local slot) gives back. The user's long-term keys are DERIVED from it, so any device holding it
 * rebuilds the whole identity, and nothing else needs to travel or be stored:
 * - the Master Identity Key of a generation: `HKDF(umk, info = encode("ember-e2ee:v1:umk:master-identity", userId,
 *   chainGen, suite))` as the signing seed (32 bytes classic, 64 hybrid: Ed25519 + ML-DSA-65 seeds);
 * - each User Key: `HKDF(umk, info = encode("ember-e2ee:v1:umk:user-key", userId, chainGen, kem, keyVersion))` as the
 *   RFC 9180 DeriveKeyPair input of its KEM (X25519 or X-Wing).
 * `upgrade_pq` (another suite) and `rotate_user_key` (another version) therefore name other keys, and a new
 * generation (`recovery_reset`, often with a new Master Key) names new ones.
 *
 * Whatever unlocked the Master Key, the client checks it against the user's VERIFIED sigchain before using it
 * (`umkMatchesChain`, constant time): the derived Master Identity Key and current User Key must be exactly the signed
 * ones. A server that serves a stale slot (an old Master Key from before a reset) or a slot it built for a key of its
 * own is caught there.
 *
 * Device keys are not derived: each device draws its own (`newDevice`) and keeps them in its local slot (`local.ts`,
 * `rn.ts`); `add_device` is co-signed by the Master Identity Key and the device's key (PR 3).
 *
 * Limit: rotating the User Key (`rotate_user_key`) under the SAME Master Key does not protect against a leaked Master
 * Key (every version derives from it). A Master Key that leaked (or a passphrase that did, see `vault.ts`) calls for a
 * new generation with a new Master Key (`recovery_reset`). The component refuses a user's `recovery_reset` unless the
 * install sets `allowUserRecoveryReset`, OFF by default. Turn it on with Key Transparency (PR 9, contracts.md "E2EE:
 * Key Transparency"): `config.kt.idpKeys` (every reset then carries the IdP's assertion over the new Master Identity
 * Key, checked on append and by the witness), a witness with the same `idpKeys`, clients verifying with
 * `verifyUserWithKt`, and the app's `recentAuth` (still required). Without KT, the flag is a knowing choice.
 */
import { codecGuard, encodeLabeled, KEM_NAMES, SUITES, type KemName, type Kind } from "../codec.ts";
import { constantTimeEqual, zeroize, type Bytes } from "../crypto/bytes.ts";
import { generateSigningKeyPair, SIGNATURE_SIZES, type SignatureSuite, type SigningKeyPair } from "../crypto/ed25519.ts";
import { hkdf } from "../crypto/hkdf.ts";
import { generateHpkeKeyPair } from "../crypto/hpke.ts";
import { randomBytes } from "../crypto/provider.ts";
import { assertBytes, invalidInput } from "../errors.ts";
import { base64url } from "../grants.ts";
import { hpkeSuiteOf, kemForSuite, type E2eeKeyring } from "../keys.ts";
import type { UserChainState, UserEvent } from "../sigchain.ts";

export const USER_MASTER_KEY_LENGTH = 32;

/** A fresh User Master Key (32 bytes from the CSPRNG). */
export const newUserMasterKey = (): Bytes => randomBytes(USER_MASTER_KEY_LENGTH);

const MASTER_REF: Kind = { struct: [["userId", "id"], ["chainGen", "u64"], ["suite", { enum: SUITES }]] };
const USER_KEY_REF: Kind = { struct: [["userId", "id"], ["chainGen", "u64"], ["kem", { enum: KEM_NAMES }], ["keyVersion", "u64"]] };
const MASTER_LABEL = "ember-e2ee:v1:umk:master-identity";
const USER_KEY_LABEL = "ember-e2ee:v1:umk:user-key";

const info = (label: string, kind: Kind, value: unknown): Bytes =>
  codecGuard(
    () => encodeLabeled(label, kind, value),
    () => invalidInput("id", "format"),
  );

/** The Master Identity Key of `(userId, chainGen, suite)`. Zeroize its `secretKey` when done. */
export function deriveMasterIdentityKey(umk: Uint8Array, ref: { userId: string; chainGen: number; suite: SignatureSuite }): SigningKeyPair {
  assertBytes(umk, USER_MASTER_KEY_LENGTH, "key");
  const seed = hkdf(umk, undefined, info(MASTER_LABEL, MASTER_REF, ref), SIGNATURE_SIZES[ref.suite].secretKey);
  try {
    return generateSigningKeyPair(ref.suite, seed);
  } finally {
    zeroize(seed);
  }
}

export type DerivedUserKey = { kem: KemName; keyVersion: number; publicKey: Bytes; secretKey: Bytes };

/** The User Key of `(userId, chainGen, kem, keyVersion)`. Zeroize its `secretKey` when done. */
export function deriveUserKey(umk: Uint8Array, ref: { userId: string; chainGen: number; kem: KemName; keyVersion: number }): DerivedUserKey {
  assertBytes(umk, USER_MASTER_KEY_LENGTH, "key");
  const suite = hpkeSuiteOf(ref.kem);
  const ikm = hkdf(umk, undefined, info(USER_KEY_LABEL, USER_KEY_REF, ref), suite.kem.nSk);
  try {
    const kp = suite.kem.deriveKeyPair(ikm);
    return { kem: ref.kem, keyVersion: ref.keyVersion, publicKey: kp.publicKey, secretKey: kp.secretKey };
  } finally {
    zeroize(ikm);
  }
}

/** The identity of a verified chain, unlocked: its current Master Identity Key and User Key. */
export type UnlockedIdentity = { userId: string; chainGen: number; master: SigningKeyPair; userKey: DerivedUserKey };

const samePublic = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && constantTimeEqual(a, b);

/**
 * The identity `umk` derives for the chain's CURRENT keys, or `null` when it is not this chain's Master Key (the
 * derived Master Identity Key or User Key is not the signed one; compared in constant time).
 */
export function identityFor(umk: Uint8Array, state: UserChainState): UnlockedIdentity | null {
  const master = deriveMasterIdentityKey(umk, { userId: state.userId, chainGen: state.chainGen, suite: state.masterKey.suite });
  const userKey = deriveUserKey(umk, { userId: state.userId, chainGen: state.chainGen, kem: state.userKey.kem, keyVersion: state.userKeyVersion });
  // Both compared (no early exit on the first).
  const sameMaster = samePublic(master.publicKey, state.masterKey.publicKey);
  const sameUserKey = samePublic(userKey.publicKey, state.userKey.publicKey);
  if (sameMaster && sameUserKey) return { userId: state.userId, chainGen: state.chainGen, master, userKey };
  zeroize(master.secretKey, userKey.secretKey);
  return null;
}

/** Whether `umk` is the Master Key of this verified chain (see `identityFor`). */
export function umkMatchesChain(umk: Uint8Array, state: UserChainState): boolean {
  const id = identityFor(umk, state);
  if (!id) return false;
  zeroizeIdentity(id);
  return true;
}

export const zeroizeIdentity = (id: UnlockedIdentity | undefined | null): void => {
  if (id) zeroize(id.master.secretKey, id.userKey.secretKey);
};

/**
 * Puts an unlocked identity in the keyring: the Master Identity Key as signer `signerName` (default `"master"`) and
 * the User Key under its version (both copied). Zeroize `id` afterwards.
 */
export function loadIdentity(keyring: E2eeKeyring, id: UnlockedIdentity, o: { signerName?: string } = {}): void {
  keyring.addSigner(o.signerName ?? "master", id.master.suite, id.master.secretKey);
  keyring.addUserKey(id.userKey.keyVersion, id.userKey.kem, id.userKey.secretKey);
}

/** A device's own keys (never derived from the Master Key): its signing key and an HPKE key (push, direct messages). */
export type DeviceSecrets = { deviceId: string; name?: string; signing: SigningKeyPair; enc: { kem: KemName; publicKey: Bytes; secretKey: Bytes } };

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Fresh device keys of `suite` (X-Wing encryption key for `pq-hybrid`). `deviceId` defaults to `dev_<random>`. */
export function newDevice(suite: SignatureSuite, o: { deviceId?: string; name?: string } = {}): DeviceSecrets {
  const deviceId = o.deviceId ?? `dev_${base64url(randomBytes(12))}`;
  if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId)) throw invalidInput("device", "format");
  if (o.name !== undefined && (typeof o.name !== "string" || o.name.length > 128)) throw invalidInput("device", "format");
  const kem = kemForSuite(suite);
  const enc = generateHpkeKeyPair(hpkeSuiteOf(kem));
  return { deviceId, ...(o.name !== undefined ? { name: o.name } : {}), signing: generateSigningKeyPair(suite), enc: { kem, publicKey: enc.publicKey, secretKey: enc.secretKey } };
}

export const zeroizeDevice = (d: DeviceSecrets | undefined | null): void => {
  if (d) zeroize(d.signing.secretKey, d.enc.secretKey);
};

/** The `add_device` event of a device (signed by the Master Identity Key AND `d.signing`). */
export const addDeviceEvent = (d: DeviceSecrets): Extract<UserEvent, { type: "add_device" }> => ({
  type: "add_device",
  deviceId: d.deviceId,
  signingKey: { suite: d.signing.suite, publicKey: new Uint8Array(d.signing.publicKey) },
  encKey: { kem: d.enc.kem, publicKey: new Uint8Array(d.enc.publicKey) },
  ...(d.name !== undefined ? { name: d.name } : {}),
});
