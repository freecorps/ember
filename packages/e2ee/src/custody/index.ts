/**
 * `@freecorps/ember-e2ee/custody` (docs/design/e2ee.md §6.1): the User Master Key and the identity derived from it,
 * the vault (slots unlocked by a passphrase, the Recovery Key or a passkey PRF), the Recovery Key and its kit,
 * pluggable scrypt runners (Web Worker), onboarding, local slots, and the user's side of Org Admin Recovery.
 * Client-side: no Node or Cloudflare API.
 */
export {
  addDeviceEvent,
  deriveMasterIdentityKey,
  deriveUserKey,
  identityFor,
  loadIdentity,
  newDevice,
  newUserMasterKey,
  umkMatchesChain,
  USER_MASTER_KEY_LENGTH,
  zeroizeDevice,
  zeroizeIdentity,
  type DerivedUserKey,
  type DeviceSecrets,
  type UnlockedIdentity,
} from "./identity.ts";
export {
  changePassphrase,
  newSlotId,
  openVaultSlot,
  parseVaultSlot,
  sealPassphraseSlot,
  sealRecoveryKeySlot,
  unlockVault,
  VAULT_LIMITS,
  VAULT_SLOT_KINDS,
  type OpenVaultSlotInput,
  type ParsedVaultSlot,
  type SealPassphraseSlotInput,
  type VaultSlotKind,
  type VaultSlotRow,
  type VaultUnlock,
} from "./vault.ts";
export {
  createRecoveryKit,
  generateRecoveryKey,
  parseRecoveryKey,
  RECOVERY_KEY_LENGTH,
  recoveryKeyFingerprint,
  recoveryKeyFromCode,
  recoveryKeyFromWords,
  recoveryKeyToCode,
  recoveryKeyToWords,
  type RecoveryKeyFormat,
  type RecoveryKit,
} from "./recovery-key.ts";
export { derivePassphraseKey, inlineScryptRunner, workerScryptRunner, type ScryptJob, type ScryptRunner, type ScryptWorkerLike } from "./passphrase.ts";
export { betterAuthPasskeyIds, sealPasskeySlot, unlockWithPasskey, type PasskeyOptions, type PrfRequestOptions, type WebAuthnCredentials } from "./passkey-prf.ts";
export { acceptKeyboxes, loadHistoricalKeyboxes, memberKeyEvent, type HistoricalKeyboxesInput, type ServedKeybox } from "./org-recovery.ts";
export { indexedDbStore, webLocalSlot, zeroizeLocalSecrets, type KeyValueStore, type LocalLoadOptions, type LocalSecrets, type LocalSlot } from "./local.ts";
export { setupEncryptedAccount, type AccountSetup, type AccountSetupInput } from "./account.ts";
