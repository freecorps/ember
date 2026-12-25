/**
 * The errors `@freecorps/ember-e2ee` throws (`defineErrors`, docs/design/dx.md §3.2).
 *
 * Invariant (docs/design/e2ee.md §2.2.2): no `message`, `data` or `cause` of these errors may hold plaintext, a
 * passphrase, a recovery key, a DEK, a private key or a `#k=` link token. So:
 * - every message is a fixed string (never built from an input);
 * - `data` carries only fixed labels from closed lists (which input, which stage), checked at runtime by `fail`, and
 *   the routing metadata the server already sees in clear (`scope`, `epoch`, `table`, `wkm`);
 * - lower-level failures (WebCrypto `OperationError`, noble's `Error`s, a key resolver's errors) are never attached as
 *   `cause` nor copied: `guard` / `guardAsync` replace them with one of these errors.
 *
 * `fail`, `guard` and the helpers below are internal: the package entry points export only `e2eeErrors`,
 * `E2EE_ERROR_CODES`, `isE2eeError` and the label types, so no caller can mint an error that `guard` would trust.
 */
import { defineErrors, type AppError } from "@freecorps/ember-server";
import { v } from "@freecorps/ember-values";
import { E2EE_WKMS, type E2eeWkm } from "./envelope.ts";

/** Which input was refused. A fixed label, never the value. */
export const E2EE_INPUT_LABELS = [
  "aesKey",
  "iv",
  "ciphertext",
  "aad",
  "dek",
  "scopeKey",
  "wk",
  "publicKey",
  "secretKey",
  "seed",
  "randomness",
  "enc",
  "signature",
  "context",
  "message",
  "fields",
  "envelope",
  "info",
  "length",
  "passphrase",
  "salt",
  "scryptParams",
  "blindIndex",
  "key",
  "hex",
  "expect",
  "link",
  "grant",
  "keybox",
  "event",
  "url",
  "pin",
  "signer",
  "mode",
  "attempts",
  "id",
  // Key Transparency (PR 9, `kt/*`).
  "sth",
  "proof",
  "assertion",
  "submission",
  "witness",
  "bundle",
  // PR 4 (custody, pairing, backup)
  "vault",
  "slot",
  "recoveryKey",
  "pairing",
  "backup",
  "passkey",
  "entry",
  "worker",
  "qr",
  "device",
  // PR 5 (client plugin, multiTab)
  "manifest",
  "scope",
  "session",
  "tab",
  // PR 6 (offline, search)
  "search",
  "offline",
  // PR 8 (encrypted files, component integrations)
  "file",
  "thumbnail",
  "upload",
  "range",
] as const;
export type E2eeInputLabel = (typeof E2EE_INPUT_LABELS)[number];
export const E2EE_INPUT_REASONS = ["length", "type", "format", "range", "mismatch", "reserved", "suite"] as const;
export type E2eeInputReason = (typeof E2EE_INPUT_REASONS)[number];
export const E2EE_AAD_COMPONENTS = ["label", "shard", "table", "docId", "scope", "epoch", "wkm", "files", "field", "payload"] as const;
export type E2eeAadComponent = (typeof E2EE_AAD_COMPONENTS)[number];
export const E2EE_AAD_REASONS = ["type", "empty", "nul", "comma", "colon", "duplicate", "order", "malformed", "range"] as const;
export type E2eeAadReason = (typeof E2EE_AAD_REASONS)[number];
/** Why an envelope was refused before (or instead of) decryption. */
export const E2EE_ENVELOPE_REASONS = ["shape", "limit", "payload", "scope", "epoch", "wkm"] as const;
export type E2eeEnvelopeReason = (typeof E2EE_ENVELOPE_REASONS)[number];
/** Where authentication failed. */
export const E2EE_STAGES = ["payload", "wk", "aead", "kem", "hpke", "keybox", "grant", "vault", "pairing", "backup", "search", "file"] as const;
export type E2eeStage = (typeof E2EE_STAGES)[number];
export const E2EE_UNSUPPORTED_WHAT = ["version", "alg", "wkm", "suite", "kem", "kdf", "aead", "normalization", "prf", "thumbnail"] as const;
export type E2eeUnsupportedWhat = (typeof E2EE_UNSUPPORTED_WHAT)[number];
/** Which internal operation failed (`E2eeCryptoFailed`). */
export const E2EE_CRYPTO_STAGES = ["aead", "kem", "hpke", "sign", "kdf", "hkdf", "hmac", "hash", "internal", "webauthn"] as const;
export type E2eeCryptoStage = (typeof E2EE_CRYPTO_STAGES)[number];
export const E2EE_UNAVAILABLE_WHAT = ["random", "subtle"] as const;
export type E2eeUnavailableWhat = (typeof E2EE_UNAVAILABLE_WHAT)[number];
export const E2EE_SIGNATURE_SUITES = ["classic", "pq-hybrid"] as const;
/** Which sigchain (docs/design/e2ee.md §5.3). */
export const E2EE_SIGCHAINS = ["user", "org"] as const;
export type E2eeSigchainName = (typeof E2EE_SIGCHAINS)[number];
/**
 * Why a sigchain was refused by the client's verifier (`sigchain.ts`). `rollback`: a head older than the pin;
 * `fork`: another link at the pinned `(chainGen, seq)`; `not-extending`: a link after the pin whose `prevHash` is not
 * the pinned hash; `linkage`: a broken hash-chain or numbering elsewhere; `signature`: a missing or invalid signature;
 * `unauthorized`: signed by a key the chain does not authorize (not an admin, a revoked device...); `entity`: a link
 * of another user / org; `root`: an `org_init` whose root key is not the expected one; `creator`: an `org_init`
 * whose creator key is not the creator's Master Identity Key; `event`: an event its state does not allow;
 * `suite`: a key or signature weaker than the signed policy's suite; `quorum`: a reset without its approvals;
 * `empty`: no link where the pin says there were; `policy`: a reset whose replaced generation (`previous`) withholds
 * links behind a weakening policy change not yet confirmed, so its real head is unknown (verify that generation as
 * the current one with `acceptPolicyChange`, keep the returned pin, and retry the reset with it).
 */
export const E2EE_SIGCHAIN_REASONS = ["format", "linkage", "rollback", "fork", "not-extending", "signature", "unauthorized", "entity", "root", "creator", "event", "suite", "quorum", "empty", "policy"] as const;
export type E2eeSigchainReason = (typeof E2EE_SIGCHAIN_REASONS)[number];
export const E2EE_VERIFICATION_MODES = ["tofu-alert", "strict"] as const;
/**
 * Why a grant was refused (`grants.ts`). `signature`: not signed, or not by the key it names; `signer`: the key is
 * not the grantor's Master Identity Key nor an active device, or the grantor is not a member or admin of the org
 * with that Master Identity Key; `revoked`: the grantor's device, the grantor or the target was revoked in a
 * sigchain; `target`: not a grant for this key or recipient (a target that is no member, a key that is not the one
 * signed for it); `item`: a grant of another document or org (or a snapshot of another item than the one asked for);
 * `expired`: past `expiresAt`; `suite`: a classic signature or key in a `pq-hybrid` org; `first-contact`: a target
 * outside the org (another org's user or org) whose chain was verified on first contact, without the caller's opt-in.
 */
export const E2EE_GRANT_REASONS = ["format", "signature", "signer", "revoked", "target", "item", "expired", "suite", "first-contact"] as const;
export type E2eeGrantReason = (typeof E2EE_GRANT_REASONS)[number];
/**
 * Why a device pairing stopped (`pairing.ts`). `expired`: past the QR's or the session's deadline; `used`: the QR's
 * session already ran (single use); `attempts`: too many messages that did not authenticate; `sas`: a user said the
 * codes differ; `identity`: the other side is another user, or the Master Key it sent is not the one the user's
 * verified sigchain names; `protocol`: a malformed or out-of-order message; `aborted`: the other side, or `cancel()`,
 * stopped it; `append`: the `add_device` link could not be stored.
 */
export const E2EE_PAIRING_REASONS = ["expired", "used", "attempts", "sas", "identity", "protocol", "aborted", "append"] as const;
export type E2eePairingReason = (typeof E2EE_PAIRING_REASONS)[number];
/**
 * Why a `.ember-backup` was refused (`backup.ts`), always before the entry it concerns is COMMITTED (its bytes may
 * already sit, staged, in the sink's writer: a sink keeps them staged until `commit`). `format`: not a backup of this
 * version, or bytes past its end; `truncated`: it ends before its last chunk; `signature`: no manifest
 * signature, or one that does not verify; `signer`: signed by a key the caller does not trust; `hash`: an entry whose
 * SHA-256 is not the manifest's; `manifest`: entries, counts or order that differ from the manifest (or a manifest
 * that changed between the verification pass and the restore pass); `files`: a row naming a `FileId` that is not in
 * the backup; `plaintext`: a plaintext backup without the caller's explicit opt-in. A chunk that does not
 * authenticate (tampered, reordered, from another backup) or a wrong key is `E2eeDecryptFailed { stage: "backup" }`.
 */
export const E2EE_BACKUP_REASONS = ["format", "truncated", "signature", "signer", "hash", "manifest", "files", "plaintext"] as const;
export type E2eeBackupReason = (typeof E2EE_BACKUP_REASONS)[number];

/**
 * Key Transparency (docs/design/e2ee.md §10, `kt/*`). Why a split view (two views of one log) was detected:
 * `equivocation`: two different STHs for the same `treeSize`; `consistency`: an STH whose log is not an extension of
 * the one accepted before (consistency proof); `fork`: two different heads at the same `(chainGen, latestSeq)` of an
 * entity (a second `init` in the same generation included); `log-key`: an STH signed by another key than the log's
 * pinned one; `entity-log`: an entity claimed by two logs.
 */
export const KT_SPLIT_VIEW_REASONS = ["equivocation", "consistency", "fork", "log-key", "entity-log"] as const;
export type KtSplitViewReason = (typeof KT_SPLIT_VIEW_REASONS)[number];
/**
 * Why a key or head is not the current one: `sth`: an STH older than the witness's `highestSth` (or than the client's
 * pinned one); `head`: a chain head behind the map's entry; `generation`: a generation other than the map's;
 * `pending`: a head (or an entity) the map does not hold yet (the next batch will; retry after it).
 */
export const KT_SUPERSEDED_REASONS = ["sth", "head", "generation", "pending"] as const;
export type KtSupersededReason = (typeof KT_SUPERSEDED_REASONS)[number];
/**
 * Why a head or an STH is not authenticated. `signature`: the STH's or the IdP's signature; `links`: the signed links
 * do not lead to the head (any sigchain rule); `seq`: a `latestSeq` other than the verified link's seq; `hash`: a
 * `latestSigchainHash` other than the verified link's; `assertion`: an IdP assertion missing, of an unknown issuer, or
 * not bound to `(entity, chainGen, latestSeq = 1, root key)`; `expired`: past `exp`; `replay`: a `jti` already used;
 * `entity` / `root` / `creator` / `quorum`: an `org_init` / `recovery_reset` naming another org, root key or creator,
 * or without its quorum; `rollback`: a `(chainGen, latestSeq)` that goes down; `generation`: a generation that skips;
 * `reset`: a new generation whose first map entry is not its `recovery_reset` (seq 1) replacing the previous head;
 * `map-root`: an STH whose `mapRoot` is not the last leaf of its log; `log-root`: leaves that do not build the signed
 * `logRoot`; `transition`: a map root that the updates do not produce (or an epoch without updates); `timestamp`: a
 * time that goes back or lies in the future; `proof`: a map or log proof that does not verify; `format`: a malformed
 * submission; `namespace`: an entity outside its log; `limit`: a submission over the witness's bounds; `log`: a log id
 * the witness does not take (not of the install's `directoryMode`, or not in its `logKeys` allowlist); `cosig`: a
 * witness cosignature missing, signed by another key than the one pinned, over another STH, or too old; `policy`: a
 * witness policy whose signature (by its pinned key) does not verify, or that is unsigned while a key is pinned.
 */
export const KT_UNAUTHENTICATED_REASONS = [
  "signature",
  "links",
  "seq",
  "hash",
  "assertion",
  "expired",
  "replay",
  "entity",
  "root",
  "creator",
  "quorum",
  "rollback",
  "generation",
  "reset",
  "map-root",
  "log-root",
  "transition",
  "timestamp",
  "proof",
  "format",
  "namespace",
  "limit",
  "log",
  "cosig",
  "policy",
] as const;
export type KtUnauthenticatedReason = (typeof KT_UNAUTHENTICATED_REASONS)[number];
/**
 * Why the witness comparison could not vouch for a head: `none`: no witness configured where one is required
 * (`strict`); `stale`: the witness's `highestSth` is behind the STH being checked (a failed comparison: fail-closed);
 * `unavailable`: the witness did not answer (network, timeout); `confirm`: without a witness (`tofu-alert`), a new root
 * key the user has not confirmed explicitly.
 */
export const KT_WITNESS_REASONS = ["none", "stale", "unavailable", "confirm"] as const;
export type KtWitnessReason = (typeof KT_WITNESS_REASONS)[number];
/** Why a witness refuses its own storage: `half-saved`, a commit of it was saved halfway (the object was stopped while it ran). */
export const KT_WITNESS_STORAGE_REASONS = ["half-saved"] as const;
export type KtWitnessStorageReason = (typeof KT_WITNESS_STORAGE_REASONS)[number];
/**
 * Why the client plugin (PR 5) refused: `locked`, no keys (the client is locked, signed out, or never unlocked);
 * `cancelled`, a `lock()` (or sign-out) came while the operation was in flight, and its result was discarded;
 * `result`, the RESULT of a mutation or action that ran (the write happened) could not be decoded after a lock.
 */
export const E2EE_LOCKED_REASONS = ["locked", "cancelled", "result"] as const;
export type E2eeLockedReason = (typeof E2EE_LOCKED_REASONS)[number];
/**
 * Why the client plugin refused a change of the org it enforces (anti-downgrade, docs/design/e2ee.md §5.3):
 * `downgrade`, the new verified org lets a module be written in clear that the enforced policy encrypts, without the
 * caller confirming the policy change; `org`, another org or chain generation than the unlocked one (lock first);
 * `epoch` (PR 6, `/offline`), a mutation sealed under an epoch the scope has rotated past, which this client cannot seal
 * again (the old or the new epoch's key is not held): dropped, never sent under the superseded epoch; `identity`
 * (PR 6, `e2eeRestoredMutations`), a restored mutation queued by another user than the one unlocked now: dropped,
 * never sent as someone else; `replay` (PR 6, `e2eeRestoredMutations`), a parked copy a restart found marked in flight
 * without the replacement that marked it: that replacement may have run, so the copy is dropped (at most once). Its
 * outcome is UNKNOWN, not refused: the app reconciles (reads the document) before calling it again; `superseded`
 * (`e2eeRestoredMutations`), a restored mutation that opened only after a later one of its document had been let past it: not
 * sent, since an envelope has all the encrypted fields and would undo the later one. The app gets what it was made of. It does
 * not say that the later one was written: the server may have refused that one for good.
 */
export const E2EE_POLICY_REASONS = ["downgrade", "org", "epoch", "identity", "replay", "superseded"] as const;
export type E2eePolicyReason = (typeof E2EE_POLICY_REASONS)[number];
/**
 * Why a data migration (`migrations.ts`, PR 7) stopped. `direction`: not possible for this table (`decrypt` of a
 * "required" table, a server-side `encrypt` without an `hpke-*` mode); `table` / `module` / `batch`: an unknown
 * table, a bad module name or batch size; `scope`: the document's scope cannot be derived; `key`: no key for the
 * scope's current epoch (or not of the suite the direction needs: rotate first); `files`: a sealed file blob that is
 * malformed or missing; `bodies`: the same for the body of a `v.blob()` field, or one too large to seal; `grants`: a rekey of shared items without a grantor; `legacy`: content from the server to
 * publish without a `legacy_import` signer; `kt`: the witness did not cover the `legacy_import` in time (nothing of
 * the batch was written); `state`: no scheduler or pool to run the server side; `retries`: the same writes refused
 * again after verifying the chain again (not a lost CAS: the engine refuses them); `head`: the verified org view is
 * stale (short of the operator's `minHead`, older than one verified before, or a pin-only view for a direction that
 * acts on revocations without a `minHead`); `revoke`: a forced job started with a revocation list (`grants.revoke`)
 * resumed without it (pass the same list again, or restart).
 */
export const E2EE_MIGRATION_REASONS = ["direction", "table", "module", "batch", "scope", "key", "files", "bodies", "grants", "legacy", "kt", "state", "retries", "pin", "policy", "binding", "recipient", "head", "revoke", "audit"] as const;
export type E2eeMigrationReason = (typeof E2EE_MIGRATION_REASONS)[number];

/** Routing metadata longer than this is not echoed (the envelope limits keep real values far below it). */
const MAX_META_LENGTH = 512;

const label = v.string();
/** `scope` / `table` as echoed in `data`: the same bound, in code points, that `fail` enforces at runtime. */
const meta = v.string().max(MAX_META_LENGTH);
/** `wkm` as echoed in `data`: one of the three modes, as `fail` enforces at runtime. */
const wkmValue = v.union(v.literal("scope-aes-gcm"), v.literal("hpke-x25519"), v.literal("hpke-x25519-mlkem768"));
const sizes = v.optional(v.object({ expected: v.optional(v.number()), got: v.optional(v.number()) }));

export const e2eeErrors = defineErrors({
  /** An argument has the wrong type, size or format (a key of 31 bytes, an IV of 8, an unknown option). */
  E2eeInvalidInput: {
    data: v.object({ what: label, reason: label, sizes }),
    message: "e2ee: invalid input",
  },
  /** A component of the canonical AAD (docs/design/e2ee.md §3.2) would make the encoding ambiguous or is malformed. */
  E2eeInvalidAad: {
    data: v.object({ component: label, reason: label }),
    message: "e2ee: invalid AAD component",
  },
  /** The value is not a well-formed `E2eeEnvelope` v1, or not the one the caller expects (scope, epoch, wkm). */
  E2eeInvalidEnvelope: {
    data: v.object({ reason: label }),
    message: "e2ee: invalid envelope",
  },
  /**
   * Authentication failed: wrong key, or the ciphertext, IV, wrapped key, key commitment or any AAD component (shard,
   * table, docId, scope, epoch, wkm, files) was changed. Deliberately says nothing about which.
   */
  E2eeDecryptFailed: {
    data: v.object({
      stage: label,
      scope: v.optional(meta),
      epoch: v.optional(v.number()),
      table: v.optional(meta),
      wkm: v.optional(wkmValue),
    }),
    message: "e2ee: decryption failed",
  },
  /** A version, algorithm, key-wrapping mode or suite this build does not implement. */
  E2eeUnsupported: {
    data: v.object({ what: label }),
    message: "e2ee: unsupported algorithm or version",
  },
  /** No key was given (or resolved) for the envelope's `(scope, epoch, wkm)`, or the key resolver failed. */
  E2eeKeyMissing: {
    data: v.object({ scope: meta, epoch: v.number(), wkm: wkmValue }),
    message: "e2ee: no key for this scope and epoch",
  },
  /** A signature did not verify (`assertSignature`). For the hybrid suite: at least one of the two did not. */
  E2eeSignatureInvalid: {
    data: v.object({ suite: label }),
    message: "e2ee: signature verification failed",
  },
  /**
   * A sigchain the client cannot trust (docs/design/e2ee.md §5.3): see `E2EE_SIGCHAIN_REASONS`. `seq` is the link
   * where it was found, when there is one.
   */
  E2eeSigchainInvalid: {
    data: v.object({ chain: label, reason: label, seq: v.optional(v.number()) }),
    message: "e2ee: sigchain verification failed",
  },
  /**
   * The chain moved to a new generation (`recovery_reset`, `chainGen + 1`): never accepted silently. `mode` says what
   * accepting it takes: `strict`, an out-of-band verification; `tofu-alert`, the user's explicit confirmation.
   */
  E2eeSigchainReset: {
    data: v.object({ chain: label, chainGen: v.number(), mode: label }),
    message: "e2ee: sigchain root was reset; confirmation required",
  },
  /** A grant the client refuses (`E2EE_GRANT_REASONS`). */
  E2eeGrantInvalid: {
    data: v.object({ reason: label }),
    message: "e2ee: invalid grant",
  },
  /** A device pairing stopped (`E2EE_PAIRING_REASONS`). Nothing secret was sent unless both users confirmed the SAS. */
  E2eePairingFailed: {
    data: v.object({ reason: label }),
    message: "e2ee: device pairing failed",
  },
  /** A `.ember-backup` the import refuses (`E2EE_BACKUP_REASONS`). */
  E2eeBackupInvalid: {
    data: v.object({ reason: label }),
    message: "e2ee: invalid backup",
  },
  /** The platform has no CSPRNG (`crypto.getRandomValues`): refuse rather than fall back to anything weaker. */
  E2eeCryptoUnavailable: {
    data: v.object({ what: label }),
    message: "e2ee: no secure random source on this platform",
  },
  /** An encryption or key operation failed for a reason other than authentication (an internal error). */
  E2eeCryptoFailed: {
    data: v.object({ stage: label }),
    message: "e2ee: cryptographic operation failed",
  },
  /** The client plugin has no keys (locked), or a `lock()` cancelled the operation (`E2EE_LOCKED_REASONS`). */
  E2eeLocked: {
    data: v.object({ reason: label }),
    message: "e2ee: locked",
  },
  /** The client plugin refused to weaken (or switch) the org policy it enforces (`E2EE_POLICY_REASONS`). */
  E2eePolicyRefused: {
    data: v.object({ reason: label }),
    message: "e2ee: org policy change refused",
  },
  /** A data migration stopped (`E2EE_MIGRATION_REASONS`): nothing of the batch in progress was written. */
  E2eeMigrationFailed: {
    data: v.object({ reason: label }),
    message: "e2ee: migration failed",
  },
  /** Key Transparency: two views of one log (`KT_SPLIT_VIEW_REASONS`). Fail-closed in every mode: alert the user. */
  KtSplitViewDetected: {
    data: v.object({ reason: label }),
    message: "e2ee: key transparency split view detected",
  },
  /** Key Transparency: a superseded key, head or STH (`KT_SUPERSEDED_REASONS`): never trusted. */
  KtSupersededKeyError: {
    data: v.object({ reason: label }),
    message: "e2ee: superseded key or head",
  },
  /** Key Transparency: a head or STH that is not authenticated (`KT_UNAUTHENTICATED_REASONS`). */
  KtUnauthenticatedHeadError: {
    data: v.object({ reason: label }),
    message: "e2ee: unauthenticated key transparency head",
  },
  /** Key Transparency: the witness comparison could not vouch for the head (`KT_WITNESS_REASONS`). */
  KtWitnessRequired: {
    data: v.object({ reason: label }),
    message: "e2ee: key transparency witness required",
  },
  /** Key Transparency: the witness's own storage cannot be trusted (`KT_WITNESS_STORAGE_REASONS`), so it vouches for nothing. */
  KtWitnessStorageRefused: {
    data: v.object({ reason: label }),
    message: "e2ee: witness storage saved halfway: restore it, or start another witness",
  },
});

/** Codes of every error of this package. */
export type E2eeErrorCode = keyof typeof e2eeErrors;
export const E2EE_ERROR_CODES = Object.keys(e2eeErrors) as readonly E2eeErrorCode[];

/**
 * Whether `e` is one of this package's errors: one it built, or one received over the wire that holds nothing but
 * what this package would have put there: own keys within `name` / `kind` / `code` / `message` / `data` (no `cause`,
 * no `stack`, nothing else), its code, its fixed message, and `data` with every required field and only the closed
 * labels. An `AppError` minted elsewhere with one of these codes but anything else in `message` or `data` (a
 * provider, a resolver or a library quoting a secret) is not.
 *
 * A foreign `Error` instance is never recognised: its `stack` was built outside this package, and no check can prove
 * it holds no secret. That includes one built by the public factories (`e2eeErrors.E2eeKeyMissing(data)`, with data
 * the caller chose) and a client's rehydrated error (an `EmberError` with its own `stack`). To branch on the code
 * alone, use `e2eeErrors.E2eeKeyMissing.is(e)`, which says nothing about what `e` carries.
 */
export function isE2eeError(e: unknown): e is AppError<E2eeErrorCode, unknown> {
  if (typeof e !== "object" || e === null) return false;
  if (isOwnError(e)) return true;
  try {
    if ("cause" in e) return false;
    for (const k of Reflect.ownKeys(e)) if (typeof k !== "string" || !WIRE_KEYS.has(k)) return false;
    const x = e as { name?: unknown; code?: unknown; kind?: unknown; message?: unknown; data?: unknown };
    if (x.name !== undefined && !(WIRE_NAMES as readonly unknown[]).includes(x.name)) return false;
    const code = x.code;
    if (typeof code !== "string" || !(E2EE_ERROR_CODES as readonly string[]).includes(code) || x.kind !== "app") return false;
    const c = code as E2eeErrorCode;
    return x.message === (e2eeErrors[c] as unknown as { message?: string }).message && dataIsAllowed(c, x.data);
  } catch {
    // A getter or proxy trap that throws: not ours.
    return false;
  }
}

/** The only own keys a foreign (wire) error may have, and the names it may carry. */
const WIRE_KEYS: ReadonlySet<string> = new Set(["name", "kind", "code", "message", "data"]);
const WIRE_NAMES = ["Error", "AppError", "EmberError"] as const;

// ------------------------------------------------------------------------------------------------ internal

/**
 * The closed set each `data` field may take. `meta` fields are the routing metadata the server sees in clear
 * (bounded strings / safe integers); everything else is a fixed label.
 */
type FieldRule = readonly string[] | "meta-string" | "meta-number" | "sizes";
const RULES: { readonly [K in E2eeErrorCode]: Readonly<Record<string, FieldRule>> } = {
  E2eeInvalidInput: { what: E2EE_INPUT_LABELS, reason: E2EE_INPUT_REASONS, sizes: "sizes" },
  E2eeInvalidAad: { component: E2EE_AAD_COMPONENTS, reason: E2EE_AAD_REASONS },
  E2eeInvalidEnvelope: { reason: E2EE_ENVELOPE_REASONS },
  E2eeDecryptFailed: { stage: E2EE_STAGES, scope: "meta-string", epoch: "meta-number", table: "meta-string", wkm: E2EE_WKMS },
  E2eeUnsupported: { what: E2EE_UNSUPPORTED_WHAT },
  E2eeKeyMissing: { scope: "meta-string", epoch: "meta-number", wkm: E2EE_WKMS },
  E2eeSignatureInvalid: { suite: E2EE_SIGNATURE_SUITES },
  E2eeSigchainInvalid: { chain: E2EE_SIGCHAINS, reason: E2EE_SIGCHAIN_REASONS, seq: "meta-number" },
  E2eeSigchainReset: { chain: E2EE_SIGCHAINS, chainGen: "meta-number", mode: E2EE_VERIFICATION_MODES },
  E2eeGrantInvalid: { reason: E2EE_GRANT_REASONS },
  E2eePairingFailed: { reason: E2EE_PAIRING_REASONS },
  E2eeBackupInvalid: { reason: E2EE_BACKUP_REASONS },
  E2eeCryptoUnavailable: { what: E2EE_UNAVAILABLE_WHAT },
  E2eeCryptoFailed: { stage: E2EE_CRYPTO_STAGES },
  E2eeLocked: { reason: E2EE_LOCKED_REASONS },
  E2eePolicyRefused: { reason: E2EE_POLICY_REASONS },
  E2eeMigrationFailed: { reason: E2EE_MIGRATION_REASONS },
  KtSplitViewDetected: { reason: KT_SPLIT_VIEW_REASONS },
  KtSupersededKeyError: { reason: KT_SUPERSEDED_REASONS },
  KtUnauthenticatedHeadError: { reason: KT_UNAUTHENTICATED_REASONS },
  KtWitnessRequired: { reason: KT_WITNESS_REASONS },
  KtWitnessStorageRefused: { reason: KT_WITNESS_STORAGE_REASONS },
};
/** The fields `data` must have (the non-optional fields of each error's validator). */
const REQUIRED: { readonly [K in E2eeErrorCode]: readonly string[] } = {
  E2eeInvalidInput: ["what", "reason"],
  E2eeInvalidAad: ["component", "reason"],
  E2eeInvalidEnvelope: ["reason"],
  E2eeDecryptFailed: ["stage"],
  E2eeUnsupported: ["what"],
  E2eeKeyMissing: ["scope", "epoch", "wkm"],
  E2eeSignatureInvalid: ["suite"],
  E2eeSigchainInvalid: ["chain", "reason"],
  E2eeSigchainReset: ["chain", "chainGen", "mode"],
  E2eeGrantInvalid: ["reason"],
  E2eePairingFailed: ["reason"],
  E2eeBackupInvalid: ["reason"],
  E2eeCryptoUnavailable: ["what"],
  E2eeCryptoFailed: ["stage"],
  E2eeLocked: ["reason"],
  E2eePolicyRefused: ["reason"],
  E2eeMigrationFailed: ["reason"],
  KtSplitViewDetected: ["reason"],
  KtSupersededKeyError: ["reason"],
  KtUnauthenticatedHeadError: ["reason"],
  KtWitnessRequired: ["reason"],
  KtWitnessStorageRefused: ["reason"],
};
const isSize = (n: unknown): boolean => n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0);

/** Code points of `s` (what the `v.string().max()` validator counts), stopping past `max`. */
function codePointsWithin(s: string, max: number): boolean {
  if (s.length <= max) return true;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    if (++n > max) return false;
  }
  return true;
}

function dataIsAllowed(code: E2eeErrorCode, data: unknown): boolean {
  const rules = RULES[code];
  if (typeof data !== "object" || data === null) return false;
  const proto: unknown = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return false;
  const present = new Set<string>();
  for (const [k, value] of Object.entries(data)) {
    const rule = rules[k];
    if (rule === undefined) return false;
    if (value !== undefined) present.add(k);
    if (rule === "meta-string") {
      if (typeof value !== "string" || !codePointsWithin(value, MAX_META_LENGTH)) return false;
    } else if (rule === "meta-number") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
    } else if (rule === "sizes") {
      if (typeof value !== "object" || value === null) return false;
      const s = value as { expected?: unknown; got?: unknown };
      if (Object.keys(s).some((x) => x !== "expected" && x !== "got") || !isSize(s.expected) || !isSize(s.got)) return false;
    } else if (!rule.includes(value as string)) return false;
  }
  return REQUIRED[code].every((k) => present.has(k));
}

/**
 * Errors this package built (`fail` and the helpers below). `guard` passes only these through: an object merely shaped
 * like ours (same `code`, `kind: "app"`, even an `AppError` instance) could come from a misbehaving provider or
 * library with a secret in its message or data, so it is replaced like any other foreign error.
 */
const OWN = new WeakSet<object>();
const isOwnError = (e: unknown): boolean => typeof e === "object" && e !== null && OWN.has(e);

function mint(code: E2eeErrorCode, data: unknown): AppError {
  const e = (e2eeErrors[code] as unknown as (d: unknown) => AppError)(data);
  OWN.add(e);
  return e;
}

/**
 * Builds (and marks as ours) one of this package's errors: `throw fail("E2eeUnsupported", { what: "wkm" })`. Every
 * label is checked against its closed list at runtime; anything else (a bug passing a value where a label belongs)
 * becomes `E2eeCryptoFailed { stage: "internal" }`, so a value never reaches `data`. Internal: not exported publicly.
 */
export function fail<K extends E2eeErrorCode>(code: K, ...args: Parameters<(typeof e2eeErrors)[K]>): AppError {
  const data: unknown = args[0];
  if (!(E2EE_ERROR_CODES as readonly string[]).includes(code) || !dataIsAllowed(code, data)) return mint("E2eeCryptoFailed", { stage: "internal" });
  return mint(code, data);
}

type Sizes = { expected?: number; got?: number };

export const invalidInput = (what: E2eeInputLabel, reason: E2eeInputReason, s?: Sizes): AppError => fail("E2eeInvalidInput", s ? { what, reason, sizes: s } : { what, reason });
export const invalidAad = (component: E2eeAadComponent, reason: E2eeAadReason): AppError => fail("E2eeInvalidAad", { component, reason });
export const invalidEnvelope = (reason: E2eeEnvelopeReason): AppError => fail("E2eeInvalidEnvelope", { reason });
export const unsupported = (what: E2eeUnsupportedWhat): AppError => fail("E2eeUnsupported", { what });
export const cryptoFailed = (stage: E2eeCryptoStage): AppError => fail("E2eeCryptoFailed", { stage });
export const cryptoUnavailable = (what: E2eeUnavailableWhat): AppError => fail("E2eeCryptoUnavailable", { what });
export const sigchainInvalid = (chain: E2eeSigchainName, reason: E2eeSigchainReason, seq?: number): AppError =>
  fail("E2eeSigchainInvalid", seq === undefined ? { chain, reason } : { chain, reason, seq });
export const grantInvalid = (reason: E2eeGrantReason): AppError => fail("E2eeGrantInvalid", { reason });
export const ktSplitView = (reason: KtSplitViewReason): AppError => fail("KtSplitViewDetected", { reason });
export const ktSuperseded = (reason: KtSupersededReason): AppError => fail("KtSupersededKeyError", { reason });
export const ktUnauthenticated = (reason: KtUnauthenticatedReason): AppError => fail("KtUnauthenticatedHeadError", { reason });
export const ktWitness = (reason: KtWitnessReason): AppError => fail("KtWitnessRequired", { reason });
export const ktWitnessStorage = (reason: KtWitnessStorageReason): AppError => fail("KtWitnessStorageRefused", { reason });
export const pairingFailed = (reason: E2eePairingReason): AppError => fail("E2eePairingFailed", { reason });
export const backupInvalid = (reason: E2eeBackupReason): AppError => fail("E2eeBackupInvalid", { reason });
export const locked = (reason: E2eeLockedReason): AppError => fail("E2eeLocked", { reason });
export const policyRefused = (reason: E2eePolicyReason): AppError => fail("E2eePolicyRefused", { reason });
export const migrationFailed = (reason: E2eeMigrationReason): AppError => fail("E2eeMigrationFailed", { reason });

export type DecryptFailedInfo = { stage: E2eeStage; scope?: string; epoch?: number; table?: string; wkm?: E2eeWkm };
export const decryptFailed = (info: DecryptFailedInfo): AppError => {
  const data: { stage: string; scope?: string; epoch?: number; table?: string; wkm?: E2eeWkm } = { stage: info.stage };
  if (info.scope !== undefined) data.scope = info.scope;
  if (info.epoch !== undefined) data.epoch = info.epoch;
  if (info.table !== undefined) data.table = info.table;
  if (info.wkm !== undefined) data.wkm = info.wkm;
  return fail("E2eeDecryptFailed", data);
};

/** Throws `E2eeInvalidInput` unless `x` is a Uint8Array of exactly `length` bytes. */
export function assertBytes(x: unknown, length: number, what: E2eeInputLabel): asserts x is Uint8Array {
  if (!(x instanceof Uint8Array)) throw invalidInput(what, "type");
  if (x.length !== length) throw invalidInput(what, "length", { expected: length, got: x.length });
}

/** Throws `E2eeInvalidInput` unless `x` is a Uint8Array. */
export function assertAnyBytes(x: unknown, what: E2eeInputLabel): asserts x is Uint8Array {
  if (!(x instanceof Uint8Array)) throw invalidInput(what, "type");
}

/**
 * Runs `fn`; any error that is not already one of ours becomes `fallback()` with nothing of the original kept
 * (no message, no `cause`: a library error could quote an input).
 */
export function guard<T>(fn: () => T, fallback: () => Error): T {
  try {
    return fn();
  } catch (e) {
    if (isOwnError(e)) throw e;
    throw fallback();
  }
}

/**
 * Reads caller-controlled values (getters, proxies): ANY error, even one of ours thrown from inside a getter, becomes
 * `fallback()`. For reads whose failure has one documented meaning (a key that cannot be read is a missing key).
 */
export function guardRead<T>(fn: () => T, fallback: () => Error): T {
  try {
    return fn();
  } catch {
    throw fallback();
  }
}

/** Whether `e` is one of this package's own errors with `code` (never true for a lookalike built elsewhere). */
export const isOwnErrorCode = (e: unknown, code: E2eeErrorCode): boolean => isOwnError(e) && (e as { code?: unknown }).code === code;

/**
 * Runs `fn`, turning an authentication failure inside it (`E2eeDecryptFailed` of a lower stage, `E2eeCryptoFailed`,
 * any foreign error) into `failed()`: the caller's stage. Input errors (`E2eeInvalidInput`: a key of the wrong size,
 * a caller's mistake) pass through unchanged.
 */
export async function authFailureAs<T>(fn: () => Promise<T> | T, failed: () => Error): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isOwnError(e) && (e as { code?: unknown }).code === "E2eeInvalidInput") throw e;
    throw failed();
  }
}

/** `guard` for async work. */
export async function guardAsync<T>(fn: () => Promise<T> | T, fallback: () => Error): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isOwnError(e)) throw e;
    throw fallback();
  }
}
