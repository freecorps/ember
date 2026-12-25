/**
 * The public surface of every entry point, pinned (the entry points use named exports only, no `export *`). A new
 * export must be added here on purpose; an internal helper (errors' `fail` / `guard`, the byte helpers, the AAD's
 * `assertCanonicalFiles`…) can never show up by accident.
 */
import { describe, expect, it } from "vitest";
import * as root from "../src/index.ts";
import * as envelope from "../src/envelope.ts";
import * as seal from "../src/seal.ts";
import * as crypto from "../src/crypto/index.ts";
import * as sigchain from "../src/sigchain.ts";
import * as keys from "../src/keys.ts";
import * as grants from "../src/grants.ts";
import * as component from "../src/component.ts";
import * as auth from "../src/auth.ts";
import * as kt from "../src/kt/index.ts";
import * as ktWitness from "../src/kt/witness-entry.ts";
import * as ktCore from "../src/kt/core-entry.ts";
import * as custody from "../src/custody/index.ts";
import * as custodyWorker from "../src/custody/worker.ts";
import * as pairing from "../src/pairing.ts";
import * as backup from "../src/backup.ts";
import * as rn from "../src/rn.ts";
import * as clientPlugin from "../src/client-plugin.ts";
import * as multitab from "../src/multitab.ts";
import * as migrations from "../src/migrations.ts";
import * as blindIndex from "../src/blind-index.ts";
import * as blobs from "../src/blobs.ts";
import * as offline from "../src/offline.ts";
import * as search from "../src/search/index.ts";
import * as searchWorker from "../src/search/worker.ts";
import * as files from "../src/files.ts";

const ENVELOPE = ["E2EE_ALG", "E2EE_IV_LENGTH", "E2EE_KC_LENGTH", "E2EE_LIMITS", "E2EE_TAG_LENGTH", "E2EE_VERSION", "E2EE_WKMS", "E2EE_WK_LENGTH", "e2eeEnvelopeValidator", "isE2eeEnvelope"];
const SEAL = ["PUBLIC_KEY_LENGTH", "sealToPublicKey"];
const CRYPTO = [
  "AAD_LABEL_PAYLOAD", "AAD_LABEL_WK", "AEAD_AES_128_GCM", "AEAD_AES_256_GCM", "AES_128_KEY_LENGTH", "AES_256_KEY_LENGTH", "BLIND_INDEX_LENGTH",
  "DHKEM_X25519_HKDF_SHA256", "ED25519", "GCM_IV_LENGTH", "GCM_TAG_LENGTH", "HPKE_CLASSIC", "HPKE_PQ_HYBRID", "HpkeContext", "KDF_HKDF_SHA256",
  "ML_DSA_65", "ML_DSA_MAX_CONTEXT", "ML_KEM_768", "PAYLOAD_DIGEST_LENGTH", "SCRYPT_DEFAULTS", "SCRYPT_HARD_LIMITS", "SCRYPT_LIMITS",
  "SIGNATURE_SIZES", "XWING", "XWING_KEM", "aesGcmDecrypt", "aesGcmEncrypt", "aesGcmOpen", "aesGcmSeal", "assertSignature", "blindIndex",
  "blindIndexBytes", "blindIndexEquals", "blindIndexKey", "canonicalFiles", "compareBytes", "concat", "constantTimeEqual", "decodeScryptParams",
  "deriveScryptKey", "ed25519Keygen", "ed25519PublicKey", "ed25519Sign", "ed25519Verify", "encodeAad", "encodeEpoch", "encodeScryptParams",
  "fromHex", "generateAesKey", "generateHpkeKeyPair", "generateSigningKeyPair", "getCryptoProvider", "hex", "hkdf", "hkdfExpand", "hkdfExtract",
  "hmacSha256", "hpkeOpen", "hpkePublicKey", "hpkeSeal", "isAllZero", "isWellFormed", "keySchedule", "mlDsa65Keygen", "mlDsa65Sign",
  "mlDsa65Verify", "mlKem768Decapsulate", "mlKem768Encapsulate", "mlKem768Keygen", "newScryptParams", "nobleProvider",
  "normalizeBlindIndexValue", "randomBytes", "scryptMemory", "scryptRaw", "setCryptoProvider", "setupBaseR", "setupBaseS", "sha256", "sha3_256",
  "shake256", "sign", "signedMessage", "signingPublicKey", "validateScryptParams", "verify", "webCryptoProvider", "xwingDecapsulate",
  "xwingEncapsulate", "xwingKeygen", "xwingPublicKey", "zeroize",
];
const SIGCHAIN = [
  "MAX_CHAIN_LINKS", "MAX_ID_BYTES", "MAX_ORG_ADMINS", "MAX_SIGNERS", "ORG_EVENT_TYPES", "USER_EVENT_TYPES", "activeSigningKey", "checkOrgLink", "checkResetShape", "checkUserGenesis", "checkUserLink", "extendSigchain", "extendSigchainPrefix", "sigchainCheckpoint", "collectSigchainPages", "comparePolicies", "fingerprint", "inspectOrg", "linkBody", "linkHash", "linkRef", "linkSignedBy",
  "nextPosition", "parseResetVeto", "parseSigchainLink", "pinFromJSON", "pinToJSON", "plaintextAllowed", "resetQuorum", "signLink", "signLinkBody", "signResetVeto", "signingKeyId", "verifyOrgSigchain", "verifyResetVeto", "verifyUserSigchain",
  "PUSH_KEY_LENGTH", "pushKeyVerifier", "verifiedPushKeys",
];
const KEYS = [
  "E2eeKeyring", "SCOPE_SECRET_LENGTH", "clearKeysOnIdentityChange", "deriveScopeKeys", "hpkeSuiteOf", "kemForSuite", "newScopeSecret", "openKeybox",
  "recipientKey", "reissueAccess", "scopePublicKey", "sealForMembers", "sealKeybox", "sealRecoveryKeybox", "zeroizeScopeKeys",
];
const GRANTS = [
  "LINK_KEY_LENGTH", "base64url", "buildLinkUrl", "createGrant", "createLinkGrant", "fromBase64url", "grantProof", "grantSignedBy", "grantSignedByChain", "grantTargetKey", "linkFragment", "newGrantId",
  "openGrant", "openLink", "openSharedItem", "parseGrant", "parseLinkFragment", "unwrapScopeGrant", "verifyGrant",
];
const COMPONENT = ["DIRECTORY_SHARD_KIND", "E2EE_COMPONENT_LIMITS", "E2EE_MIN_RESET_DELAY_MS", "E2ee", "MIGRATION_MAX_HEAD_GAP", "MIGRATION_MAX_PASSES", "MIGRATION_MAX_PENDING", "directoryShard", "e2eeComponent", "e2eeComponentErrors", "e2eeDashboardSpec", "e2eeMigrationsDashboard", "e2eeMigrationsTab", "functions", "vDirectoryMode"];
const AUTH = ["DEFAULT_ADMIN_ROLES", "E2eeKeyring", "betterAuthOrgId", "betterAuthRole", "clearKeysOnIdentityChange", "e2eeAuthTriggers", "hasRole", "rolesOf"];
const KT = [
  "KT_GOSSIP_CHANNEL", "KT_SPLIT_VIEW_REASONS", "KT_SUPERSEDED_REASONS", "KT_UNAUTHENTICATED_REASONS", "KT_WITNESS_REASONS", "KT_WITNESS_STORAGE_REASONS", "MAX_LOG_ID_BYTES", "SMT_DEPTH", "SMT_EMPTY",
  "assertWitnessForMode", "compareGossip", "decodeGossip", "decodeSmtProof", "directoryLogId", "encodeGossip", "encodeMapEntry", "encodeSmtProof", "httpWitness", "isLogId",
  "isMapEntry", "isSignedSth", "issueIdpAssertion", "ktCovers", "ktLeafData", "ktLeafHash", "ktPinFromJSON", "ktPinToJSON", "logNamespace", "mapEntryHash", "mapKey",
  "merkleEmptyRoot", "merkleLeafHash", "merkleNodeHash", "orgLogId", "sameSth", "smtRootAfter", "verifyIdpAssertion", "verifyMerkleConsistency", "verifyMerkleInclusion",
  "verifyOrgWithKt", "verifySmtEntry", "verifySmtProof", "verifySthSignature", "verifyUserWithKt", "verifyWithKt",
  // #195 (KT phase 2): cosignatures, signed policy, quorum, gossip channel
  "KT_COSIG_MAX_AGE_MS", "KT_GOSSIP_INTERVAL_MS", "KT_GOSSIP_MAX_PAYLOAD", "createKtGossip", "decodeGossipCosigned", "isWitnessCosig", "isWitnessId", "ktGossipChannel",
  "ktGossipChannelName", "quorumWitness", "verifyKtPolicy", "verifyWitnessCosig",
];
const KT_WITNESS = [
  "KT_WITNESS_AUTH_HEADER", "KT_WITNESS_TIMEOUT_MS", "createReferenceWitness", "entityVersion", "httpWitness", "isKtWitnessPolicy", "ktWitnessTimeoutMs", "memoryWitnessStorage", "sqlWitnessStorage", "witnessHttpHandler",
  "KT_COSIG_MAX_AGE_MS", "KT_COSIG_SERVE_MAX_MS", "ktPolicyHash", "quorumWitness", "signKtPolicy", "signWitnessCosig", "verifyKtPolicy", "verifyWitnessCosig",
];
const KT_CORE = [
  "KT_LIMITS", "MemoryKtLog", "MemoryMerkleTree", "MemorySmt", "consistencyBetween", "directoryLogId", "emptyFrontier", "frontierAppend", "frontierRoot", "isFrontier",
  "logNamespace", "merkleAppend", "merkleConsistencyProof", "merkleInclusionProof", "merkleRoot", "nextStep", "orgLogId", "proofBundle", "publishBatch", "signSth", "smtProve",
  "smtPut", "smtStoredRoot", "sthAt", "submissionFrom",
  "KT_BATCH_BUDGET", "KT_WITNESS_MAX_BODY_BYTES", "isKtLogIdShape", "ktAssertionRefusal", "ktByteLimits", "ktLinkBytes", "ktPolicyMismatch", "ktWitnessPolicy",
  "KT_BATCH_FLOOR", "KT_CHECKPOINT_MAX_BYTES", "ktCheckStep", "ktCheckedAssertion", "ktCheckpointBytes", "ktLinkCost", "stepLinks",
];
// PR 4
const CUSTODY = [
  "RECOVERY_KEY_LENGTH", "USER_MASTER_KEY_LENGTH", "VAULT_LIMITS", "VAULT_SLOT_KINDS", "acceptKeyboxes", "addDeviceEvent", "betterAuthPasskeyIds", "changePassphrase",
  "createRecoveryKit", "deriveMasterIdentityKey", "derivePassphraseKey", "deriveUserKey", "generateRecoveryKey", "identityFor", "indexedDbStore", "inlineScryptRunner",
  "loadHistoricalKeyboxes", "loadIdentity", "memberKeyEvent", "newDevice", "newSlotId", "newUserMasterKey", "openVaultSlot", "parseRecoveryKey", "parseVaultSlot", "recoveryKeyFingerprint",
  "recoveryKeyFromCode", "recoveryKeyFromWords", "recoveryKeyToCode", "recoveryKeyToWords", "sealPasskeySlot", "sealPassphraseSlot", "sealRecoveryKeySlot",
  "setupEncryptedAccount", "umkMatchesChain", "unlockVault", "unlockWithPasskey", "webLocalSlot", "workerScryptRunner", "zeroizeDevice", "zeroizeIdentity", "zeroizeLocalSecrets",
];
const CUSTODY_WORKER = ["serveScryptWorker"];
const PAIRING = ["PAIRING_CHANNEL_PREFIX", "PAIRING_DEFAULTS", "PAIRING_EMOJI", "joinPairing", "pairedLinkInChain", "pairingChannel", "pairingChannelName", "startPairing"];
const BACKUP = ["BACKUP_CHUNK_SIZE", "BACKUP_LIMITS", "BACKUP_MAGIC", "createBackup", "memoryBackupSink", "parseRows", "resealRow", "restoreBackup", "verifyBackup"];
const RN = ["cryptoSupport", "forceNobleCrypto", "inlineScryptRunner", "secureStoreLocalSlot"];
// PR 5 (`/react` is pinned in test/node/react.test.tsx: it imports React)
const CLIENT = ["DEFAULT_MAX_KT_AGE_MS", "E2eeClient", "checkLegacyImport", "e2eeClient", "e2eeMeta", "legacyImportDigest", "legacyImportKey", "legacyImportProof", "legacyImportTree", "monitorOwnLink", "waitForKtCoverage"];
const MULTITAB = ["e2eeMultiTab"];
const MIGRATIONS = [
  "CLEANUP_TIMEOUT_MS", "DEFAULT_MIGRATION_BATCH", "E2EE_MIGRATION_DIRECTIONS", "E2EE_MIGRATION_LEASE_MS", "E2eeMigrations", "FILE_CHUNK_BYTES", "FRESH_HEAD_DIRECTIONS", "HISTORY_TIMEOUT_MS", "MAX_MIGRATION_BATCH", "MAX_MIGRATION_CONCURRENCY", "SEALED_FILE_CONTENT_TYPE",
  "docHash", "fieldsVersion", "isSealedFileBlob", "mapFiles", "migrationJobName", "openFileBlob", "revokeDigest", "runClientMigration", "scopeOfDoc", "sealFileBlob",
];
// PR 6
const BLIND_INDEX = ["blindIndexEquals", "blindIndexHooks", "blindIndexMatches", "blindIndexQuery", "blindIndexValues", "normalizeBlindIndexValue"];
const OFFLINE = ["assertNoPlaintext", "e2eeOfflineStorage", "e2eeRestoredMutations", "sqlcipherOpen"];
const SEARCH = [
  "HybridSearch", "MemoryFts", "SEARCH_INDEX_PAGE_SIZE", "SearchIndexer", "compileQuery", "deriveSearchIndexKey", "escapeHtml", "expoSqliteSql", "highlight", "hybridSearch",
  "inlineFts", "matchesQuery", "memoryBlobStore", "memoryFtsWorker", "oo1Sql", "opfsBlobStore", "persistentEncryptedIndex", "queryPages", "renderParts", "searchIndexer", "snippet",
];
const SEARCH_WORKER = ["memoryBlobStore", "oo1Sql", "opfsBlobStore", "persistentEncryptedIndex", "serveMemoryFts", "sqliteWasmFts"];
// PR 8
const FILES = [
  "E2EE_FILE_CONTENT_TYPE", "FILE_CHUNK_SIZE", "FILE_HEADER_LENGTH", "FILE_LIMITS", "FILE_MAGIC", "decryptFileStream", "e2eeFileRefValidator", "fetchFileRange",
  "fileRange", "fileRef", "makeThumbnail", "openFileBytes", "readFileRange", "sealFileBytes", "sealFileStream", "sealedFileFormat", "sealedFileSize", "uploadEncryptedFile",
];
const ROOT_ONLY = ["DEK_LENGTH", "E2EE_ERROR_CODES", "e2eeErrors", "envelopeContext", "isE2eeError", "openEnvelope", "openEnvelopeWithDek", "parseEnvelope", "sealEnvelope", "unwrapDek", "wrapDek"];

/** Module-internal helpers that must never be reachable from an entry point. */
const INTERNAL = [
  "fail", "guard", "guardAsync", "mint", "invalidInput", "invalidAad", "invalidEnvelope", "unsupported", "cryptoFailed", "cryptoUnavailable",
  "decryptFailed", "assertBytes", "assertAnyBytes", "copy", "i2osp", "utf8", "fromUtf8", "assertCanonicalFiles", "isCanonicalFileList",
  "keyOf", "payloadDigest", "wrapWith", "unwrapWith", "decryptPayload", "encodeFields", "snapshotValue", "boundedFiles",
  "symWrap", "symUnwrap", "sigchainInvalid", "grantInvalid", "encode", "decode", "encodeLabeled", "decodeLabeled", "codecGuard", "CodecError",
  "authFailureAs", "requireActor", "checkPosition", "appendUserLink", "linkKeys", "wrapAad", "signGrant", "verifySigners", "parseGeneration",
  "ktSplitView", "ktSuperseded", "ktUnauthenticated", "ktWitness", "ktOnAppend", "ktAssertionRefused", "checkBundle", "checkUpdate", "rowsOf", "ktLinksRefusal", "issueIdpAssertionWithJti",
  // PR 4
  "pairingFailed", "backupInvalid", "commitSeal", "commitOpen", "committingKeys", "commitment", "sealSlot", "openSlot", "sealPrfSlot", "prfKek", "prfInput",
  "decodePrfParams", "newPrfSalt", "encodeLocalSecrets", "decodeLocalSecrets", "vaultSlots", "putVaultSlots", "removeVaultSlots", "passphraseBytes", "BIP39_ENGLISH",
  // PR 5
  // PR 8
  "FileCipher", "checkRef", "readerOf", "sealedPieces", "plainChunks", "newCipher", "multipart",
  "locked", "policyRefused", "cacheKey", "framed", "freeze", "zeroBytes", "filesIn", "newDocId", "weakens", "INTERNAL", "whoOf", "encodeExport", "decodeExport",
  // PR 6
  "OMIT", "requiredByPrefix", "indexUnder", "indexesOf", "revalidate", "assertSealedRecord", "waitForUnlock", "rebuild", "filterKey", "collect", "spans", "partsOf", "fold",
];

const sorted = (xs: readonly string[]) => [...xs].sort();

describe("entry point surfaces", () => {
  it.each([
    ["@freecorps/ember-e2ee/envelope", envelope, ENVELOPE],
    ["@freecorps/ember-e2ee/seal", seal, SEAL],
    ["@freecorps/ember-e2ee/crypto", crypto, CRYPTO],
    ["@freecorps/ember-e2ee/sigchain", sigchain, SIGCHAIN],
    ["@freecorps/ember-e2ee/keys", keys, KEYS],
    ["@freecorps/ember-e2ee/grants", grants, GRANTS],
    ["@freecorps/ember-e2ee/component", component, COMPONENT],
    ["@freecorps/ember-e2ee/auth", auth, AUTH],
    ["@freecorps/ember-e2ee/kt", kt, KT],
    ["@freecorps/ember-e2ee/kt/witness", ktWitness, KT_WITNESS],
    ["@freecorps/ember-e2ee/kt/core", ktCore, KT_CORE],
    ["@freecorps/ember-e2ee/custody", custody, CUSTODY],
    ["@freecorps/ember-e2ee/custody/worker", custodyWorker, CUSTODY_WORKER],
    ["@freecorps/ember-e2ee/pairing", pairing, PAIRING],
    ["@freecorps/ember-e2ee/backup", backup, BACKUP],
    ["@freecorps/ember-e2ee/rn", rn, RN],
    ["@freecorps/ember-e2ee/client", clientPlugin, CLIENT],
    ["@freecorps/ember-e2ee/multitab", multitab, MULTITAB],
    ["@freecorps/ember-e2ee/migrations", migrations, MIGRATIONS],
    ["@freecorps/ember-e2ee/blind-index", blindIndex, BLIND_INDEX],
    ["@freecorps/ember-e2ee/blobs", blobs, ["E2eeBlobs", "e2eeBlobs", "openBody"]],
    ["@freecorps/ember-e2ee/offline", offline, OFFLINE],
    ["@freecorps/ember-e2ee/search", search, SEARCH],
    ["@freecorps/ember-e2ee/search/worker", searchWorker, SEARCH_WORKER],
    ["@freecorps/ember-e2ee/files", files, FILES],
    ["@freecorps/ember-e2ee", root, [...ENVELOPE, ...SEAL, ...CRYPTO, ...SIGCHAIN, ...KEYS, ...GRANTS, ...ROOT_ONLY]],
  ] as const)("%s exports exactly its public API", (_name, mod, expected) => {
    expect(sorted(Object.keys(mod))).toEqual(sorted(expected));
  });

  it("no internal helper is reachable from any entry point", () => {
    for (const mod of [root, envelope, seal, crypto, sigchain, keys, grants, component, auth, kt, ktWitness, ktCore, custody, custodyWorker, pairing, backup, rn, clientPlugin, multitab, migrations, blindIndex, blobs, offline, search, searchWorker, files] as Array<Record<string, unknown>>) {
      for (const name of INTERNAL) expect(name in mod, name).toBe(false);
    }
  });
});
