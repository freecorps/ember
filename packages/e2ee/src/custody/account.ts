/**
 * Onboarding (docs/design/e2ee.md §6.1): everything a client creates when a user turns on their encrypted account, in
 * one call, all on the device. The Recovery Key is mandatory: the vault always starts with its slot.
 */
import { zeroize, type Bytes } from "../crypto/bytes.ts";
import type { SignatureSuite } from "../crypto/ed25519.ts";
import type { CryptoProvider } from "../crypto/provider.ts";
import type { ScryptLimitOverrides } from "../crypto/scrypt.ts";
import { kemForSuite } from "../keys.ts";
import { linkRef, signLink, type SignedLink } from "../sigchain.ts";
import { addDeviceEvent, deriveMasterIdentityKey, deriveUserKey, newDevice, newUserMasterKey, zeroizeDevice, type DeviceSecrets, type UnlockedIdentity } from "./identity.ts";
import type { ScryptRunner } from "./passphrase.ts";
import { createRecoveryKit, generateRecoveryKey, type RecoveryKeyFormat, type RecoveryKit } from "./recovery-key.ts";
import { sealPassphraseSlot, sealRecoveryKeySlot, type VaultSlotRow } from "./vault.ts";

export type AccountSetupInput = {
  userId: string;
  /** `pq-hybrid`: hybrid Master Identity Key and device keys, X-Wing User Key. Default `classic`. */
  suite?: SignatureSuite;
  now: number;
  /** Optional: a passphrase slot too (scrypt, never below the floor). */
  passphrase?: string;
  scrypt?: { N?: number; r?: number; p?: number };
  scryptLimits?: ScryptLimitOverrides;
  runner?: ScryptRunner;
  /** This device (default: a random id). */
  device?: { deviceId?: string; name?: string };
  /** Which Recovery Key form the kit shows first. */
  primary?: RecoveryKeyFormat;
  provider?: CryptoProvider;
};

export type AccountSetup = {
  /** The User Master Key: keep it in memory (and a local slot), zeroize it on sign-out. */
  umk: Bytes;
  /** Shown to the user once (the kit), then zeroized. */
  recoveryKey: Bytes;
  recoveryKit: RecoveryKit;
  /** To store with `vault.put` (the Recovery Key slot first). */
  slots: VaultSlotRow[];
  /** `init` (Master Identity Key) and this device's `add_device`, to append in order to the user sigchain. */
  links: SignedLink[];
  identity: UnlockedIdentity;
  device: DeviceSecrets;
};

/** Creates the Master Key, the Recovery Key and its kit, the vault slots, the first two links and this device. */
export async function setupEncryptedAccount(o: AccountSetupInput): Promise<AccountSetup> {
  const suite = o.suite ?? "classic";
  const umk = newUserMasterKey();
  const recoveryKey = generateRecoveryKey();
  let device: DeviceSecrets | undefined;
  let identity: UnlockedIdentity | undefined;
  try {
    const opts = o.provider ? { provider: o.provider } : {};
    const slots = [await sealRecoveryKeySlot({ userId: o.userId, umk, recoveryKey, now: o.now, ...opts })];
    if (o.passphrase !== undefined)
      slots.push(
        await sealPassphraseSlot({ userId: o.userId, umk, passphrase: o.passphrase, now: o.now, ...(o.scrypt ? { scrypt: o.scrypt } : {}), ...(o.scryptLimits ? { scryptLimits: o.scryptLimits } : {}), ...(o.runner ? { runner: o.runner } : {}), ...opts }),
      );
    const master = deriveMasterIdentityKey(umk, { userId: o.userId, chainGen: 1, suite });
    const userKey = deriveUserKey(umk, { userId: o.userId, chainGen: 1, kem: kemForSuite(suite), keyVersion: 1 });
    identity = { userId: o.userId, chainGen: 1, master, userKey };
    device = newDevice(suite, o.device ?? {});
    const ms = { suite, secretKey: master.secretKey };
    const init = signLink({ chain: "user", entity: o.userId, chainGen: 1, seq: 1, prevHash: null, time: o.now, event: { type: "init", masterKey: { suite, publicKey: master.publicKey }, userKey: { kem: userKey.kem, publicKey: userKey.publicKey } }, signers: [ms] });
    const head = linkRef(init, "user");
    const add = signLink({ chain: "user", entity: o.userId, chainGen: 1, seq: 2, prevHash: head.hash, time: o.now, event: addDeviceEvent(device), signers: [ms, { suite, secretKey: device.signing.secretKey }] });
    const recoveryKit = createRecoveryKit({ userId: o.userId, recoveryKey, createdAt: o.now, ...(o.primary ? { primary: o.primary } : {}) });
    return { umk, recoveryKey, recoveryKit, slots, links: [init, add], identity, device };
  } catch (e) {
    zeroize(umk, recoveryKey, identity?.master.secretKey, identity?.userKey.secretKey);
    zeroizeDevice(device);
    throw e;
  }
}
