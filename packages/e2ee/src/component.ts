/**
 * `e2eeComponent` (docs/design/e2ee.md §5): the server side of the key tree. It stores and serves sigchain links,
 * keyboxes and grants, checks their FORMAT, NUMBERING and SIGNERS, and enforces Better Auth roles (defense in depth).
 * It never sees a private key, a scope secret nor a DEK in clear, and it authenticates nothing on the client's
 * behalf: clients verify every link and grant themselves (`sigchain.ts`, `keys.ts`, `grants.ts`).
 *
 * Topology (§5.4):
 * - the org's shard (`org:<orgId>`, where Better Auth's organization rows are replicated): `org_sigchain`,
 *   `org_state` (the server's cache of the chain's signers and policy), `scopes`, `scope_keyboxes`, `e2ee_grants`,
 *   `pending_revocations`, the skeleton `migration_jobs` (PR 7), and the org's Key Transparency log (`kt_*`, PR 9:
 *   `kt/log.ts`, opt-in with `config.kt`);
 * - the user directory, by `directoryMode` (install config, read by the `E2ee` helper):
 *   - `"replicated"` (default): `users`, `user_sigchain`, `user_devices` are `.replicated()`: written in
 *     `global:main` (`directory.*`), copied to every shard and read there locally (0 RTT: `email` inbound, inter-org);
 *   - `"sharded"`: `dir_users`, `dir_user_sigchain`, `dir_user_devices` in the user's own shard `e2ee_dir:<userId>`
 *     (`shardedDirectory.*`), reached by the client directly or by an action's `ctx.onShard` (no copy of millions of
 *     users in every shard). The component's functions declare no shard (an app in the default mode must not have to
 *     declare `e2ee_dir`): the APP's wrapper declares `shard: { e2ee_dir: "userId" }` (see `E2ee.appendUserLink`);
 *   - `user_vaults` (vault slots, PR 4: `vault.*`, `vault-server.ts`) lives in the directory's shard in both modes.
 *
 * ## What the server checks on every append (S5 and SF2 of the PR 3 reviews)
 * Format and position (CAS), the Better Auth role, a body of at most `limits.linkBody` bytes, AND the client
 * verifier's OWN org rules (`checkOrgLink` of `sigchain.ts`, the one source of truth) over the server's view of the
 * chain: `org_state` (root, admins, policy), one `org_members` row (key version, removed) and one `scopes` row per
 * lookup, so O(1) rows per link. An org link must be signed by the root key or an admin's Master Identity Key the chain
 * itself added (of the suite its policy demands), member versions only grow, epochs go `+ 1`, a removed user is a
 * member again (`add_member_key`) before being an admin again, a policy's escrow has its key, no module twice, a
 * `legacy_import` names a published epoch, a `pq-hybrid` signer is kept. For those SHARED transition rules, over
 * equivalent states, the server refuses what the client's verifier refuses (a property test over random transitions
 * holds them equal, test/node/review2.test.ts). That parity is about the rules, not about every verdict: an
 * `org.append` that succeeds never replaces the client's verification, and two cases differ by design. (1) A
 * `recovery_reset` taken through the `orgResetWithoutQuorum` valve after its veto window is stored, but a client
 * accepts it only with `acceptReset`, and refuses it outright when it verifies against the replaced generation
 * (`previous`: no quorum there). (2) The server enforces the latest SIGNED policy, so after a signed `pq-hybrid` →
 * `classic` it accepts a classic link that a client still enforcing its pinned `pq-hybrid` floor withholds
 * (`policyChanged`, `withheldFrom`) until `acceptPolicyChange`.
 *
 * A user link likewise passes the client verifier's OWN user rules (`checkUserGenesis` for a generation's first link,
 * `checkUserLink` for every later one, both in `sigchain.ts`: the ONE source of the user rules, with or without
 * `config.kt`; the Key Transparency checkpoints run the same two) over the directory's rows: the summary (current
 * Master Identity Key, User Key version) and one `user_devices` row per lookup. Its signers (the current Master
 * Identity Key; `add_device`: and the device; `upgrade_pq`: and the new key; `init` / `recovery_reset`: self-signed),
 * a generation opened only at seq 1, a device id once per generation, only an active device revoked, versions `+ 1`,
 * the hybrid suite kept. The server never refuses a link the verifier accepts for these (test/node/review2.test.ts,
 * test/node/custody-roundtrip.test.ts), and a user has at most `limits.userLinks` links, every generation counted. An org `recovery_reset` (SF3) needs a strict majority of the replaced generation's admins (`org_state`)
 * among its signers, each signature verified (`resetQuorum`, the client's own count); without it, it is refused
 * unless the install opted into `orgResetWithoutQuorum` (the veto window, see the config).
 *
 * The checks are Ed25519 / ML-DSA-65 verifications in pure JS (noble), synchronous, so they run inside the mutation
 * (PLAN D6), stopping at the first bad signature (which one failed is no secret on the server): about 0.4 ms per
 * classic signature and 2.4 ms per hybrid one on a laptop (Node 24). Measured in workerd (test/workerd/attacks.test.ts,
 * one round trip from the test): an ordinary hybrid append ~8–17 ms (the roster of up to 64 hybrid admins is read and
 * rewritten in `org_state`), the worst case, a reset co-signed by every admin (65 hybrid signatures), ~200 ms.
 *
 * `actor` (who calls, with their Better Auth role) is an argument because components do not read the app's tables:
 * it MUST come from the `E2ee` helper (which reads `auth:member` in the same transaction). Clients never call
 * component functions directly; an app function that forwards a client-supplied `actor` is an authorization bypass
 * (CWE-863). The component still checks `actor.userId` against the signed-in identity.
 *
 * Cost in rows (PLAN §19): an encrypted document carries its DEK in `_e2ee.wk`: 0 rows here. A grant is 1 row (its
 * `grantsVersion` is the max over the item's rows, so no counter row). A link is 1 row + the `org_state` / summary
 * row (+ 1 `scopes` row for an epoch). A keybox is 1 row per recipient and epoch.
 *
 * ## Bounds (never a silent truncation)
 * Chains are served in pages (`fromSeq` → `next`; `collectSigchainPages` assembles them), grants to a target and
 * keyboxes too (a cursor); an item holds at most `grantsPerItem` grant rows (tombstones included; the next share is
 * refused, a `rekey` compacts them).
 */
import { componentBuilders, defineComponent, defineErrors, defineSchema, defineTable, v, type FunctionReference } from "@freecorps/ember-server";
import { encodeJsonStable, type JSONValue } from "@freecorps/ember-values";
import * as dash from "./dashboard.ts";
import { betterAuthOrgId, betterAuthRole, DEFAULT_ADMIN_ROLES, hasRole, rolesOf } from "./auth.ts";
import { constantTimeEqual, type Bytes } from "./crypto/bytes.ts";
import { LEGACY_PROOF_LATER, legacyProofFrom, legacyProofTree, type LegacyProofTree } from "./legacy-import.ts";
import type { SignatureSuite } from "./crypto/ed25519.ts";
import { parseGrant, grantTargetKey, type SignedGrant } from "./grants.ts";
import { invalidInput, isOwnErrorCode } from "./errors.ts";
import { idFits } from "./codec.ts";
import { putVaultSlots, removeVaultSlots, vaultSlots, type VaultSlotInput, type VaultSlotOut } from "./vault-server.ts";
import { checkOrgLink, checkResetShape, checkUserGenesis, checkUserLink, linkSignedBy, parseSigchainLink, resetQuorum, signingKeyId, verifyResetVeto, type OrgEvent, type OrgRulesView, type ParsedLink, type PolicyModules, type SignatureKey, type SignedLink, type SignedResetVeto, type UserEvent, type UserRulesView } from "./sigchain.ts";
import { directoryLogId, ktCheckpointGrowth, orgLogId } from "./kt/core.ts";
import { ktAssertionRefused, ktFunctions, ktOnAppend, ktTables, ktUnblockRows, ktValveRefused, vKtConfig, type KtConfig, type KtUnblockArgs } from "./kt/log.ts";

// ------------------------------------------------------------------------------------------------ schema

const linkFields = { chainGen: v.number(), seq: v.number(), hash: v.bytes(), type: v.string(), body: v.bytes(), sigs: v.array(v.bytes()), at: v.number(), by: v.string() };
const userFields = {
  userId: v.string(),
  chainGen: v.number(),
  seq: v.number(),
  head: v.bytes(),
  masterSuite: v.string(),
  masterKeyId: v.bytes(),
  /** The current Master Identity Key: what the next link must be signed by (the server's check on append). */
  masterKey: v.bytes(),
  userKem: v.string(),
  userKey: v.bytes(),
  userKeyVersion: v.number(),
  updatedAt: v.number(),
  /** Links of this user across generations (the install's `limits.userLinks` caps it). */
  linkCount: v.optional(v.number()),
  /**
   * An upper bound of the generation's Key Transparency checkpoint size (`ktCheckpointGrowth`, from its first link):
   * with `config.kt` an append that would take it over `KT_CHECKPOINT_MAX_BYTES` is refused (`checkpoint`).
   */
  ktBytes: v.optional(v.number()),
};
const deviceFields = {
  userId: v.string(),
  deviceId: v.string(),
  suite: v.string(),
  keyId: v.bytes(),
  encKem: v.optional(v.string()),
  encKey: v.optional(v.bytes()),
  name: v.optional(v.string()),
  revoked: v.boolean(),
  chainGen: v.number(),
  seq: v.number(),
};
const vModules = v.union(v.literal("all"), v.array(v.string()));
const vPolicy = v.object({ enabled: v.boolean(), suite: v.string(), adminRecovery: v.boolean(), verificationMode: v.string(), modules: vModules });
const vSigner = v.object({ userId: v.string(), suite: v.string(), publicKey: v.bytes() });

const schema = defineSchema({
  tables: {
    // ---- the org's shard
    /** One row per link of the org's sigchain. */
    org_sigchain: defineTable({ orgId: v.string(), ...linkFields }).index("by_pos", ["orgId", "chainGen", "seq"]),
    /** The server's view of the current generation: head, root key, admins' keys, policy. One row per org. */
    /** `ktBytes`: the generation's Key Transparency checkpoint bound, as the user summary's (`ktCheckpointGrowth`). */
    org_state: defineTable({ orgId: v.string(), chainGen: v.number(), seq: v.number(), head: v.bytes(), rootSuite: v.string(), rootKey: v.bytes(), admins: v.array(vSigner), policy: vPolicy, ktBytes: v.optional(v.number()) }).index("by_org", ["orgId"]),
    /** The server's view of each member of a generation: their key version, or removed (what `checkOrgLink` reads). */
    org_members: defineTable({ orgId: v.string(), chainGen: v.number(), userId: v.string(), keyVersion: v.number(), removed: v.boolean() }).index("by_user", ["orgId", "chainGen", "userId"]),
    /**
     * An org reset without the quorum of the generation it replaces, waiting out the install's veto window
     * (`orgResetWithoutQuorum`); at most one per org. Any signed link of the chain, or a chain admin's veto, drops it.
     */
    pending_resets: defineTable({ orgId: v.string(), hash: v.bytes(), body: v.bytes(), sigs: v.array(v.bytes()), by: v.string(), at: v.number(), notBefore: v.number() }).index("by_org", ["orgId"]),
    /**
     * The hashes of held resets a chain admin vetoed (`org.vetoReset`): such a reset link is refused for good
     * (`E2eeForbidden { reason: "vetoed" }`), so its author cannot open a fresh veto window with the same link.
     */
    vetoed_resets: defineTable({ orgId: v.string(), hash: v.bytes(), at: v.number() }).index("by_hash", ["orgId", "hash"]),
    /** The server's (untrusted) view of each scope's epochs and public keys, per generation (zero-access sealing). */
    scopes: defineTable({ orgId: v.string(), chainGen: v.number(), scope: v.string(), epoch: v.number(), kem: v.string(), publicKey: v.bytes(), corporate: v.boolean(), seq: v.number() }).index("by_scope", ["orgId", "chainGen", "scope", "epoch"]),
    /** A scope secret wrapped for one recipient (`user:<id>`, `org:<epoch>`, `scope:<scope>:<epoch>`, `recovery`), per generation. */
    scope_keyboxes: defineTable({ orgId: v.string(), chainGen: v.number(), scope: v.string(), epoch: v.number(), recipient: v.string(), wrapped: v.bytes(), by: v.string(), at: v.number() })
      .index("by_recipient", ["orgId", "chainGen", "recipient", "scope", "epoch"])
      .index("by_scope", ["orgId", "chainGen", "scope", "epoch"]),
    /** One row per grant (an item shared outside its scope). */
    e2ee_grants: defineTable({
      orgId: v.string(),
      gid: v.string(),
      itemShard: v.string(),
      itemTable: v.string(),
      itemId: v.string(),
      kc: v.bytes(),
      target: v.string(),
      grantor: v.string(),
      body: v.bytes(),
      sig: v.bytes(),
      /** The item's grants version after this row's last write (the item's version is the max over its rows). */
      grantsVersion: v.number(),
      createdAt: v.number(),
      expiresAt: v.optional(v.number()),
      maxAccesses: v.optional(v.number()),
      accesses: v.number(),
      revokedAt: v.optional(v.number()),
    })
      .index("by_gid", ["gid"])
      .index("by_item", ["orgId", "itemShard", "itemTable", "itemId", "grantsVersion"])
      .index("by_target", ["orgId", "target", "gid"]),
    /** Members Better Auth removed (or demoted) whose `remove_member` / epoch rotation an admin still has to sign. */
    pending_revocations: defineTable({ orgId: v.string(), userId: v.string(), reason: v.string(), at: v.number(), resolvedSeq: v.optional(v.number()) })
      .index("by_user", ["orgId", "userId"])
      // The dashboard's count and list of the ones still pending (`resolvedSeq` absent): resolved rows are never
      // deleted, so a filter over the table would scan all of them (PR 8 re-check S1). Additive (createIndex).
      .index("by_resolved", ["resolvedSeq"]),
    /**
     * One data migration of one table in this shard (PR 7, `migrations.ts`, `ember e2ee migrate`): `kind` is the
     * direction, `state` running / paused / canceled / done / failed, `run` the step token (a step of an older run
     * writes nothing), `cursor` where the next batch starts (`_creationTime` pagination).
     */
    migration_jobs: defineTable({
      orgId: v.string(),
      kind: v.string(),
      table: v.string(),
      state: v.string(),
      createdAt: v.number(),
      updatedAt: v.number(),
      name: v.optional(v.string()),
      side: v.optional(v.string()),
      run: v.optional(v.number()),
      cursor: v.optional(v.union(v.string(), v.null())),
      batchSize: v.optional(v.number()),
      processed: v.optional(v.number()),
      changed: v.optional(v.number()),
      conflicts: v.optional(v.number()),
      batches: v.optional(v.number()),
      lastError: v.optional(v.string()),
      finishedAt: v.optional(v.number()),
      /** The pass over the table (1 the first; a pass that wrote or lost a CAS is followed by another, from the start). */
      pass: v.optional(v.number()),
      /** This pass wrote, or a write of it lost its CAS / was refused: the table is read again before `done`. */
      dirty: v.optional(v.boolean()),
      /**
       * Documents a forced re-seal (`rekey --all`) did not write yet (a lost CAS, a refusal): read again on the next
       * passes until written, even when already under the current epoch. At most `MIGRATION_MAX_PENDING`.
       */
      pending: v.optional(v.array(v.string())),
      /** The job re-seals every document (`rekey --all-documents`): kept across runs and resumes. */
      forced: v.optional(v.boolean()),
      /**
       * A forced job's revocation list (`grants.revoke`), as the runner's digest (`revokeDigest`): bound to the job, so
       * a start with another list (or none) is refused unless it restarts (`begin`).
       */
      revoke: v.optional(v.string()),
      /** `pending` overflowed: the next run scans again from the start, forced pass 1 included. */
      rescan: v.optional(v.boolean()),
      /**
       * A client job's org head the last accepted batch was judged under (`checkpoint`): the documents before the
       * cursor hold under it. A later batch judged under a head that moved by anything but the runner's own
       * `legacy_import`s dirties the pass (a forced job scans again from the start). Kept across resumes and takeovers.
       */
      head: v.optional(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() })),
      /** A forced job's pass that re-seals every document (absent: 1): a forced scan restarted on a moved head. */
      forcedPass: v.optional(v.number()),
    })
      .index("by_state", ["orgId", "state"])
      .index("by_name", ["name"]),
    /**
     * What a job replaced: absent while that is nothing. Not fields of `migration_jobs`: a release from before them refuses a
     * shard in which a job has one, and leaves a table it does not know as it is (`packages/cli/test/component-rollback.test.ts`).
     */
    migration_olds: defineTable({
      job: v.string(),
      /** The old bodies of `v.blob()` fields that no document uses any more, and those that another document still refers to. */
      bodiesReplaced: v.optional(v.number()),
      bodiesHeld: v.optional(v.number()),
      /** The old files, and at the end those whose bytes another file has, with some of their ids. `filesCursor`: how far the end has looked. */
      filesReplaced: v.optional(v.number()),
      filesHeld: v.optional(v.number()),
      heldFiles: v.optional(v.array(v.string())),
      filesCursor: v.optional(v.string()),
    }).index("by_job", ["job"]),
    /** The files that a job replaced, until their bytes are gone (`checkpoint`). No reference to them: `file` is text. */
    migration_files: defineTable({ job: v.string(), file: v.string(), sha256: v.string() }).index("by_job", ["job", "file"]),
    /**
     * The leaf keys of each `legacy_import` link (PR 7, §3.2): what the server builds the inclusion / non-inclusion
     * proofs from (`legacy.proofs`, the client's `legacyProofs`). One row per import (at most `legacyKeys` keys).
     */
    legacy_imports: defineTable({ orgId: v.string(), chainGen: v.number(), seq: v.number(), table: v.string(), scope: v.string(), epoch: v.number(), root: v.bytes(), keys: v.bytes(), at: v.number() })
      .index("by_seq", ["orgId", "chainGen", "seq"])
      .index("by_scope", ["orgId", "chainGen", "table", "scope"]),
    /** Key Transparency (PR 9, `kt/log.ts`): the log of this shard's chains (the org's, or the directory's). */
    ...ktTables,

    // ---- the user directory, `directoryMode: "replicated"` (written in global:main, read everywhere)
    users: defineTable(userFields).index("by_user", ["userId"]).replicated(),
    user_sigchain: defineTable({ userId: v.string(), ...linkFields }).index("by_pos", ["userId", "chainGen", "seq"]).replicated(),
    user_devices: defineTable(deviceFields).index("by_user", ["userId", "deviceId"]).replicated(),
    // ---- `directoryMode: "sharded"` (in `e2ee_dir:<userId>`)
    dir_users: defineTable(userFields).index("by_user", ["userId"]),
    dir_user_sigchain: defineTable({ userId: v.string(), ...linkFields }).index("by_pos", ["userId", "chainGen", "seq"]),
    dir_user_devices: defineTable(deviceFields).index("by_user", ["userId", "deviceId"]),
    /** Vault slots (PR 4, `vault-server.ts`): the Master Key wrapped per unlock method; never replicated. */
    user_vaults: defineTable({ userId: v.string(), slot: v.string(), kind: v.string(), data: v.bytes(), updatedAt: v.number() }).index("by_user", ["userId", "slot"]),
  },
});

export const vDirectoryMode = v.union(v.literal("replicated"), v.literal("sharded"));
const configValidator = v.optional(
  v.object({
    /** Where the user directory lives (default `replicated`). */
    directoryMode: v.optional(vDirectoryMode),
    /** Better Auth roles allowed to append administrative org links and publish keyboxes (default owner, admin). */
    adminRoles: v.optional(v.array(v.string())),
    /**
     * Whether a user may start a new generation of their own chain (`recovery_reset`). Off by default until the Key
     * Transparency witness checks the identity provider's assertion (PR 9); on, every reset also needs the app's
     * recent re-authentication check (`E2eeOptions.recentAuth`) to pass in the same call. While it is off, the remedy
     * the custody docs give for a leaked passphrase or Master Key (a new generation) is NOT available to users.
     */
    allowUserRecoveryReset: v.optional(v.boolean()),
    /**
     * The way out when every admin key of an org is lost (no quorum can sign a reset): a `recovery_reset` from an owner
     * WITHOUT the strict majority of the replaced generation's admins is held for `delayMs`, during which any chain
     * admin vetoes it (`org.vetoReset`) and any signed link of the chain cancels it; after it, the owner appends the
     * same link again and it is taken. Off by default: such a reset is refused (`E2eeForbidden { reason: "quorum" }`).
     * Clients still need `acceptReset` for it (out of band in `strict`).
     *
     * `delayMs` is at least `E2EE_MIN_RESET_DELAY_MS` (1 hour): a shorter window, `0` included, makes the reset
     * refused as if the valve were off. The veto and the cancelling link do NOT depend on Better Auth, whose roles the
     * reset's author (an owner) controls: the veto is a signature of the root key or a chain admin's Master Identity
     * Key over the held reset's hash (`signResetVeto`, `E2ee.vetoOrgReset(ctx, veto)`), and a link signed by a chain
     * admin's own key cancels the reset even after Better Auth demoted or removed that admin. A vetoed hash is kept
     * (`vetoed_resets`): the same link is refused for good.
     */
    orgResetWithoutQuorum: v.optional(v.object({ delayMs: v.number() })),
    /** Caps (DoS, above all with `directoryMode: "replicated"`, where every link is copied to every shard). */
    limits: v.optional(v.object({ userLinks: v.optional(v.number()), linkBody: v.optional(v.number()), orgLinks: v.optional(v.number()) })),
    /** Key Transparency (PR 9, `kt/log.ts`): absent, off (no row written). */
    kt: vKtConfig,
  }),
);
export type E2eeConfig =
  | {
      directoryMode?: "replicated" | "sharded";
      adminRoles?: string[];
      allowUserRecoveryReset?: boolean;
      orgResetWithoutQuorum?: { delayMs: number };
      /** `orgLinks`: links per generation of an org chain (default `E2EE_COMPONENT_LIMITS.orgLinks`). */
      limits?: { userLinks?: number; linkBody?: number; orgLinks?: number };
      kt?: KtConfig;
    }
  | undefined;

/** The shard kind of `directoryMode: "sharded"`: `e2ee_dir:<userId>`. */
export const DIRECTORY_SHARD_KIND = "e2ee_dir";
export const directoryShard = (userId: string): string => `${DIRECTORY_SHARD_KIND}:${userId}`;

/** Bounds (DoS), each refused or paged, never truncated: links per page, keyboxes per publish and per page, sizes, grants. */
/** The shortest veto window `orgResetWithoutQuorum.delayMs` may set (1 hour); a shorter one leaves the valve off. */
export const E2EE_MIN_RESET_DELAY_MS = 60 * 60 * 1000;

export const E2EE_COMPONENT_LIMITS = Object.freeze({
  linksPerPage: 256,
  keyboxesPerPublish: 500,
  keyboxesPerPage: 512,
  recipientsPerQuery: 64,
  wrapped: 2048,
  grantsPerItem: 1000,
  grantsPerPage: 256,
  grantBody: 8192,
  devicesPerPage: 256,
  /** Default of `limits.userLinks`: links per user, every generation counted. */
  userLinks: 4096,
  /** Default of `limits.linkBody`: bytes of a link's body (signatures are bounded by `MAX_SIGNERS` and their suite). */
  linkBody: 16384,
  /** Default of `limits.orgLinks`: links of one generation of an org chain (with or without Key Transparency). */
  orgLinks: 8192,
  /** Leaf keys of one `legacy_import` (PR 7): one migration batch. */
  legacyKeys: 4096,
  /**
   * Leaves of the import trees one `legacy.proofs` call may build (those not kept built from an earlier call; the
   * first one always): the call's CPU bound. The imports past it are answered `LEGACY_PROOF_LATER` (ask again).
   */
  legacyProofLeaves: 16384,
  /** Grants re-encapsulated in one `grants.rekey` (an item holds at most `grantsPerItem`). */
  rekeyGrants: 1000,
});

// ------------------------------------------------------------------------------------------------ errors

/** The component's errors (server-side, fixed messages; data carries labels and ids the server already holds). */
export const e2eeComponentErrors = defineErrors({
  /** A compare-and-set lost: another link took that position, the item's `kc` changed, the `gid` exists. Re-read and retry. */
  E2eeConflict: { data: v.object({ what: v.string() }), status: 409, message: "e2ee: conflict, re-read and retry" },
  /** The caller may not do this (not signed in as the actor, Better Auth role, pending revocation, not a chain admin). */
  E2eeForbidden: { data: v.object({ reason: v.string() }), status: 403, message: "e2ee: forbidden" },
  /** A request the format or signer rules refuse (a link or grant of another org / user, a bad signature, a size, a limit). */
  E2eeBadRequest: { data: v.object({ what: v.string() }), status: 400, message: "e2ee: bad request" },
  /** The grant is not served: missing, revoked, expired, or out of accesses. */
  E2eeGrantUnavailable: { data: v.object({ reason: v.string() }), status: 410, message: "e2ee: grant unavailable" },
  /**
   * A write sealed under an epoch older than the scope's current one (`E2ee.epochTriggers`): a mutation queued offline
   * (or restored after a restart) while the scope rotated, or a removed member writing with a key they kept. Nothing
   * is written. The client seals the same fields again under `current` (`E2eeClient.reseal`) or drops the call.
   */
  E2eeStaleEpoch: { data: v.object({ scope: v.string(), epoch: v.number(), current: v.number() }), status: 409, message: "e2ee: sealed under a superseded epoch" },
});
const conflict = (what: string) => e2eeComponentErrors.E2eeConflict({ what });
const forbidden = (reason: string) => e2eeComponentErrors.E2eeForbidden({ reason });
const badRequest = (what: string) => e2eeComponentErrors.E2eeBadRequest({ what });
const unavailable = (reason: string) => e2eeComponentErrors.E2eeGrantUnavailable({ reason });
const staleEpoch = (scope: string, epoch: number, current: number) => e2eeComponentErrors.E2eeStaleEpoch({ scope, epoch, current });

// ------------------------------------------------------------------------------------------- loose db

/**
 * The component's tables through one structural interface: the same code serves the replicated and the sharded
 * directory tables (different names, same shapes).
 */
type Row = Record<string, unknown> & { _id: string };
interface Range {
  eq(field: string, value: unknown): Range;
  gt(field: string, value: unknown): Range;
  gte(field: string, value: unknown): Range;
  lt(field: string, value: unknown): Range;
  lte(field: string, value: unknown): Range;
}
interface LooseQuery {
  withIndex(name: string, f?: (q: Range) => Range): LooseQuery;
  order(o: "asc" | "desc"): LooseQuery;
  first(): Row | null;
  collect(): Row[];
  take(n: number): Row[];
  paginate(o: { cursor: string | null; numItems: number }): { page: Row[]; continueCursor: string; isDone: boolean };
}
interface LooseDb {
  query(table: string): LooseQuery;
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, doc: Record<string, unknown>): void;
  replace(id: string, doc: Record<string, unknown>): void;
  delete(id: string): void;
}
type AnyCtx = { db: unknown; auth: { getUserIdentity(): { subject: string } | null }; now: number; component?: { config?: unknown } };
const dbOf = (ctx: AnyCtx): LooseDb => ctx.db as LooseDb;
const configOf = (ctx: AnyCtx): NonNullable<E2eeConfig> => (ctx.component?.config as E2eeConfig) ?? {};
const adminRolesOf = (ctx: AnyCtx): readonly string[] => configOf(ctx).adminRoles ?? DEFAULT_ADMIN_ROLES;
const limitsOf = (ctx: AnyCtx): { userLinks: number; linkBody: number; orgLinks: number } => {
  const l = configOf(ctx).limits ?? {};
  return { userLinks: l.userLinks ?? E2EE_COMPONENT_LIMITS.userLinks, linkBody: l.linkBody ?? E2EE_COMPONENT_LIMITS.linkBody, orgLinks: l.orgLinks ?? E2EE_COMPONENT_LIMITS.orgLinks };
};

// ---------------------------------------------------------------------------------------------- actors

/**
 * Who calls, as the app's helper resolved it from Better Auth (`E2ee` reads the shard's `auth:member` replica): the
 * user and their role in the org. Clients never call component functions directly (contracts.md "Components"), so
 * this comes from app code; the component still checks it is the signed-in identity.
 */
const vActor = v.object({ userId: v.string(), role: v.string() });
type Actor = { userId: string; role: string };

function requireActor(ctx: AnyCtx, actor: Actor, orgId: string, need: "member" | "admin" | "owner"): void {
  const me = ctx.auth.getUserIdentity();
  if (!me || me.subject !== actor.userId) throw forbidden("identity");
  const roles = rolesOf(actor.role);
  if (roles.length === 0) throw forbidden("member");
  if (need === "admin" && !roles.some((r) => adminRolesOf(ctx).includes(r))) throw forbidden("role");
  if (need === "owner" && !roles.includes("owner")) throw forbidden("role");
  if (pendingRevocation(ctx, orgId, actor.userId)) throw forbidden("revoked");
}

/**
 * Whether the signed-in `actor` relays a link that cancels a held reset without any Better Auth role (the reset's
 * author, an owner, controls those): signed by their OWN Master Identity Key as an admin of the chain's current
 * generation (`org_state`), and only their own `add_member_key` (a member key of their own, never a re-admission
 * after `remove_member`). Nothing that changes anyone's authority (policy, admins, other members, epochs) passes
 * without the role and pending-revocation gate. Only consulted while a reset is held; the signature and the event
 * are still verified by `checkOrgLink`.
 */
function chainAdminRelay(ctx: AnyCtx, actor: Actor, cur: OrgStateRow, p: ParsedLink): boolean {
  const me = ctx.auth.getUserIdentity();
  if (!me || me.subject !== actor.userId || p.signers.length !== 1) return false;
  const e = p.event as OrgEvent;
  if (e.type !== "add_member_key" || e.userId !== actor.userId || memberRowOf(dbOf(ctx), cur, actor.userId)?.removed === true) return false;
  const mine = cur.admins.find((a) => a.userId === actor.userId);
  if (!mine) return false;
  const k = sigKey(mine.suite, mine.publicKey);
  return p.signers[0]!.suite === k.suite && constantTimeEqual(p.signers[0]!.keyId, keyIdOf(k));
}

const vetoedHash = (db: LooseDb, orgId: string, hash: Uint8Array): boolean =>
  db
    .query("vetoed_resets")
    .withIndex("by_hash", (q) => q.eq("orgId", orgId).eq("hash", hash))
    .first() !== null;

function pendingRevocation(ctx: AnyCtx, orgId: string, userId: string): boolean {
  const r = dbOf(ctx)
    .query("pending_revocations")
    .withIndex("by_user", (q) => q.eq("orgId", orgId).eq("userId", userId))
    .first();
  return r !== null && r.reason === "removed";
}

// ------------------------------------------------------------------------------------------- sigchains

const vLink = v.object({ body: v.bytes(), sigs: v.array(v.bytes()) });
const vHead = v.nullable(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() }));

const headOf = (db: LooseDb, table: string, key: string, id: string): Row | null =>
  db
    .query(table)
    .withIndex("by_pos", (q) => q.eq(key, id))
    .order("desc")
    .first();

/**
 * The position rule every append obeys (the server's part of anti-fork): the first link of a chain is (1, 1);
 * after `head` comes `(head.chainGen, head.seq + 1)` with `prevHash = head.hash`, or a `recovery_reset` at
 * `(head.chainGen + 1, 1)` that replaces exactly `head`. Anything else, a concurrent append included, is
 * `E2eeConflict { what: "head" }`.
 */
function checkPosition(p: ParsedLink, head: Row | null): void {
  if (!head) {
    if (p.chainGen !== 1 || p.seq !== 1) throw conflict("head");
    return;
  }
  const hg = head.chainGen as number;
  const hs = head.seq as number;
  if (p.chainGen === hg && p.seq === hs + 1 && p.prevHash !== null && constantTimeEqual(p.prevHash, head.hash as Uint8Array)) return;
  if (p.chainGen === hg + 1 && p.seq === 1 && p.event.type === "recovery_reset") {
    const r = (p.event as { replaces: { chainGen: number; seq: number; hash: Uint8Array } }).replaces;
    if (r.chainGen === hg && r.seq === hs && r.hash.length === (head.hash as Uint8Array).length && constantTimeEqual(r.hash, head.hash as Uint8Array)) return;
  }
  throw conflict("head");
}

/**
 * One page of a generation (`fromSeq` on, at most `linksPerPage`): `next` is the seq of the following page, or null
 * at the head. Pages of the same generation concatenate into the whole chain (`collectSigchainPages`).
 */
function linksOf(db: LooseDb, table: string, key: string, id: string, chainGen?: number, fromSeq = 1): { chainGen: number; links: SignedLink[]; next: number | null } | null {
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 1) throw badRequest("fromSeq");
  const head = headOf(db, table, key, id);
  if (!head) return null;
  const gen = chainGen ?? (head.chainGen as number);
  const rows = db
    .query(table)
    .withIndex("by_pos", (q) => q.eq(key, id).eq("chainGen", gen).gte("seq", fromSeq))
    .take(E2EE_COMPONENT_LIMITS.linksPerPage + 1);
  const page = rows.slice(0, E2EE_COMPONENT_LIMITS.linksPerPage);
  const next = rows.length > E2EE_COMPONENT_LIMITS.linksPerPage ? (rows[E2EE_COMPONENT_LIMITS.linksPerPage]!.seq as number) : null;
  return { chainGen: gen, links: page.map((r) => ({ body: r.body as Bytes, sigs: r.sigs as Bytes[] })), next };
}

const vLinks = v.nullable(v.object({ chainGen: v.number(), links: v.array(vLink), next: v.nullable(v.number()) }));

// ---------------------------------------------------------------------------------- server chain state

type ServerSigner = { userId: string; suite: string; publicKey: Bytes };
type ServerPolicy = { enabled: boolean; suite: string; adminRecovery: boolean; verificationMode: string; modules: PolicyModules };
type OrgStateRow = { _id: string; orgId: string; chainGen: number; seq: number; head: Bytes; rootSuite: string; rootKey: Bytes; admins: ServerSigner[]; policy: ServerPolicy; ktBytes?: number };

const orgStateOf = (db: LooseDb, orgId: string): OrgStateRow | null =>
  db
    .query("org_state")
    .withIndex("by_org", (q) => q.eq("orgId", orgId))
    .first() as OrgStateRow | null;
const sigKey = (suite: string, publicKey: Uint8Array): SignatureKey => ({ suite: suite as SignatureSuite, publicKey });
const keyIdOf = (k: SignatureKey) => signingKeyId(k);

/** The admins of `org_state` as the rules' view holds them. */
function adminsOf(cur: OrgStateRow): Map<string, { masterKey: SignatureKey; keyId: Bytes }> {
  return new Map(cur.admins.map((a) => [a.userId, { masterKey: sigKey(a.suite, a.publicKey), keyId: keyIdOf(sigKey(a.suite, a.publicKey)) }]));
}

const memberRowOf = (db: LooseDb, cur: { orgId: string; chainGen: number }, userId: string): Row | null =>
  db
    .query("org_members")
    .withIndex("by_user", (q) => q.eq("orgId", cur.orgId).eq("chainGen", cur.chainGen).eq("userId", userId))
    .first();

/**
 * The server's state as `checkOrgLink`'s view: `org_state` (root, admins, policy), and per lookup one indexed row
 * (`org_members` for a member, `scopes` for a scope's epochs). The same rules as the client's verifier run on it.
 */
function serverRulesView(db: LooseDb, cur: OrgStateRow): OrgRulesView {
  const root = sigKey(cur.rootSuite, cur.rootKey);
  const scopeRows = (scope: string) => (q: Range) => q.eq("orgId", cur.orgId).eq("chainGen", cur.chainGen).eq("scope", scope);
  return {
    orgScope: `org:${cur.orgId}`,
    rootKey: root,
    rootKeyId: keyIdOf(root),
    admins: adminsOf(cur),
    suite: cur.policy.suite as SignatureSuite,
    member: (userId) => {
      const r = memberRowOf(db, cur, userId);
      return r && r.removed !== true ? { keyVersion: r.keyVersion as number } : undefined;
    },
    removed: (userId) => memberRowOf(db, cur, userId)?.removed === true,
    scope: (scope) => {
      const top = db.query("scopes").withIndex("by_scope", scopeRows(scope)).order("desc").first();
      if (!top) return undefined;
      return {
        epoch: top.epoch as number,
        hasEpoch: (n: number) => n === top.epoch || db.query("scopes").withIndex("by_scope", (q) => scopeRows(scope)(q).eq("epoch", n)).first() !== null,
      };
    },
  };
}

/** A refusal of the shared rules as the component's error: `E2eeBadRequest { what: <reason> }` (`signature` for a signer). */
function rulesRefusal(x: unknown): never {
  if (!isOwnErrorCode(x, "E2eeSigchainInvalid")) throw x;
  const reason = (x as { data?: { reason?: string } }).data?.reason ?? "event";
  throw badRequest(reason === "unauthorized" ? "signature" : reason === "linkage" ? "event" : reason);
}

/**
 * The server's check of an ordinary org link (seq > 1) and the new `org_state`: `checkOrgLink`, the client verifier's
 * own rules, over the server's rows (see the module comment). Throws `E2eeBadRequest`.
 */
function nextOrgState(db: LooseDb, cur: OrgStateRow, p: ParsedLink): Omit<OrgStateRow, "_id"> {
  try {
    checkOrgLink(serverRulesView(db, cur), p, { earlyExit: true });
  } catch (x) {
    rulesRefusal(x);
  }
  const e = p.event as OrgEvent;
  let admins = cur.admins;
  let policy = cur.policy;
  switch (e.type) {
    case "set_policy":
      policy = { enabled: e.enabled, suite: e.suite, adminRecovery: e.adminRecovery, verificationMode: e.verificationMode, modules: e.modules === "all" ? "all" : [...e.modules] };
      break;
    case "add_admin":
      admins = [...admins.filter((a) => a.userId !== e.userId), { userId: e.userId, suite: e.masterKey.suite, publicKey: new Uint8Array(e.masterKey.publicKey) }];
      break;
    case "remove_admin":
    case "remove_member":
      admins = admins.filter((a) => a.userId !== e.userId);
      break;
    default:
      break;
  }
  return { orgId: cur.orgId, chainGen: cur.chainGen, seq: p.seq, head: p.hash, rootSuite: cur.rootSuite, rootKey: cur.rootKey, admins, policy };
}

/** The `org_state` a generation starts with (`org_init` / `recovery_reset`). */
const genesisState = (orgId: string, p: ParsedLink, e: Extract<OrgEvent, { type: "org_init" | "recovery_reset" }>): Omit<OrgStateRow, "_id"> => ({
  orgId,
  chainGen: p.chainGen,
  seq: 1,
  head: p.hash,
  rootSuite: e.orgRootKey.suite,
  rootKey: new Uint8Array(e.orgRootKey.publicKey),
  admins: [{ userId: e.creatorUserId, suite: e.creatorMasterKey.suite, publicKey: new Uint8Array(e.creatorMasterKey.publicKey) }],
  policy: { enabled: true, suite: e.orgRootKey.suite, adminRecovery: false, verificationMode: "tofu-alert", modules: "all" },
});

/**
 * An org reset against the generation it replaces (S3 of the second review): the shape of its approvals, each approver
 * an admin of `org_state`, every signature (the new root, the creator, each approver), and a STRICT MAJORITY of those
 * admins (`resetQuorum`, the client's own count). Returns whether the quorum is met; a reset without it is refused
 * unless the install opted into `orgResetWithoutQuorum` (the caller then holds it for the veto window).
 */
function checkOrgReset(cur: OrgStateRow | null, p: ParsedLink, e: Extract<OrgEvent, { type: "recovery_reset" }>): boolean {
  if (!cur) throw badRequest("signature");
  let q: ReturnType<typeof resetQuorum>;
  try {
    checkResetShape(p, e);
    q = resetQuorum(adminsOf(cur), e, p.seq);
  } catch (x) {
    if (!isOwnErrorCode(x, "E2eeSigchainInvalid")) throw x;
    throw badRequest("approvers");
  }
  if (!linkSignedBy(p, [e.orgRootKey, e.creatorMasterKey, ...q.keys])) throw badRequest("signature");
  return q.met;
}

/** The server's summary of the org policy: the latest `set_policy` of the current generation (untrusted). */
function serverPolicy(db: LooseDb, orgId: string): ServerPolicy | null {
  const st = orgStateOf(db, orgId);
  return st ? { ...st.policy, modules: st.policy.modules === "all" ? "all" : [...st.policy.modules] } : null;
}

const currentGen = (db: LooseDb, orgId: string): number | null => orgStateOf(db, orgId)?.chainGen ?? null;

/** Derived rows of an org link (the server's cache; clients never trust them). */
function applyOrgLink(ctx: AnyCtx, orgId: string, p: ParsedLink): void {
  const db = dbOf(ctx);
  const e = p.event as OrgEvent;
  const chainGen = p.chainGen;
  const upsertScope = (scope: string, epoch: number, kem: string, publicKey: Uint8Array, corporate: boolean) => {
    db.insert("scopes", { orgId, chainGen, scope, epoch, kem, publicKey: new Uint8Array(publicKey), corporate, seq: p.seq });
  };
  const resolvePending = (reasons: readonly string[]) => {
    const r = db
      .query("pending_revocations")
      .withIndex("by_user", (q) => q.eq("orgId", orgId).eq("userId", (e as { userId: string }).userId))
      .first();
    if (r && r.resolvedSeq === undefined && reasons.includes(r.reason as string)) db.patch(r._id, { resolvedSeq: p.seq });
  };
  const setMember = (userId: string, patch: { keyVersion?: number; removed: boolean }) => {
    const cur = memberRowOf(db, { orgId, chainGen }, userId);
    if (cur) db.patch(cur._id, patch);
    else db.insert("org_members", { orgId, chainGen, userId, keyVersion: patch.keyVersion ?? 0, removed: patch.removed });
  };
  switch (e.type) {
    case "add_member_key":
      setMember(e.userId, { keyVersion: e.keyVersion, removed: false });
      break;
    case "rotate_org_epoch":
      upsertScope(`org:${orgId}`, e.epoch, e.publicKey.kem, e.publicKey.publicKey, true);
      break;
    case "create_scope":
      upsertScope(e.scope, e.epoch, e.publicKey.kem, e.publicKey.publicKey, e.corporate);
      break;
    case "rotate_scope_epoch": {
      const prev = db
        .query("scopes")
        .withIndex("by_scope", (q) => q.eq("orgId", orgId).eq("chainGen", chainGen).eq("scope", e.scope))
        .order("desc")
        .first();
      upsertScope(e.scope, e.epoch, e.publicKey.kem, e.publicKey.publicKey, (prev?.corporate as boolean | undefined) ?? false);
      break;
    }
    // `remove_member` resolves a pending removal (or demotion); `remove_admin` only a demotion. A resolved `removed`
    // row keeps blocking (`pendingRevocation` reads the reason, not the resolution).
    case "remove_member":
      setMember(e.userId, { removed: true });
      resolvePending(["removed", "demoted"]);
      break;
    case "remove_admin":
      resolvePending(["demoted"]);
      break;
    default:
      break;
  }
}

type DirTables = { users: string; chain: string; devices: string };
const REPLICATED_DIR: DirTables = { users: "users", chain: "user_sigchain", devices: "user_devices" };
const SHARDED_DIR: DirTables = { users: "dir_users", chain: "dir_user_sigchain", devices: "dir_user_devices" };

/**
 * The server's directory rows as `checkUserLink`'s view: the summary row (current Master Identity Key, User Key
 * version) and, per lookup, one indexed `user_devices` row (its suite, revoked or not). O(1) rows per link.
 */
function serverUserRulesView(db: LooseDb, t: DirTables, userId: string, summary: Row): UserRulesView {
  return {
    masterKey: sigKey(summary.masterSuite as string, summary.masterKey as Bytes),
    userKeyVersion: summary.userKeyVersion as number,
    device: (deviceId) => {
      const d = db
        .query(t.devices)
        .withIndex("by_user", (q) => q.eq("userId", userId).eq("deviceId", deviceId))
        .first();
      return d ? { suite: d.suite as SignatureSuite, revoked: d.revoked === true } : undefined;
    },
  };
}

/**
 * Appends a user link (only the user themself), after checking its signers against the directory's summary row
 * (the current Master Identity Key), then updates the (untrusted) summary rows. A `recovery_reset` needs the install's
 * `allowUserRecoveryReset` AND the app's recent re-authentication (`reauthenticated`, set by `E2ee.appendUserLink`
 * after `E2eeOptions.recentAuth` passed).
 */
function appendUserLink(ctx: AnyCtx, t: DirTables, userId: string, link: SignedLink, reauthenticated: boolean): { chainGen: number; seq: number; hash: Bytes } {
  const me = ctx.auth.getUserIdentity();
  if (!me || me.subject !== userId) throw forbidden("identity");
  const p = parseSigchainLink(link, "user");
  if (p.entity !== userId) throw badRequest("entity");
  const db = dbOf(ctx);
  const e = p.event as UserEvent;
  if (e.type === "recovery_reset" && (configOf(ctx).allowUserRecoveryReset !== true || !reauthenticated)) throw forbidden("recovery-reset");
  // With `config.kt`, the IdP assertion of an `init` / `recovery_reset` by the witness's own rule (`kt/log.ts`).
  const ktLog = directoryLogId(t === SHARDED_DIR ? "sharded" : "replicated", userId);
  if (ktAssertionRefused(ctx, p, ktLog)) throw badRequest("assertion");
  const limits = limitsOf(ctx);
  if (p.body.length > limits.linkBody) throw badRequest("size");
  checkPosition(p, headOf(db, t.chain, "userId", userId));
  const summary = db
    .query(t.users)
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .first();
  // Every generation counts: a reset does not start the count again.
  const linkCount = (summary?.linkCount as number | undefined) ?? (summary ? (summary.seq as number) : 0);
  if (linkCount >= limits.userLinks) throw badRequest("links");
  // The client verifier's OWN user rules (`checkUserGenesis` / `checkUserLink` of `sigchain.ts`, the one source: change a
  // rule there, never here) over the server's rows: the summary (current Master Identity Key, User Key version) and
  // one `user_devices` row per lookup, both as before this link. Signers and signatures (`add_device`: the device's
  // key too; `upgrade_pq`: the new key), a generation opened only by `init` / `recovery_reset` at seq 1, the hybrid
  // suite kept, versions `+ 1`, a device id added once per generation (a revoked one stays taken), only an active
  // device revoked. The server refuses exactly what the verifier refuses for these, never more (test/node/review2).
  try {
    if (p.seq === 1) checkUserGenesis(p);
    else if (!summary) throw badRequest("signature");
    else checkUserLink(serverUserRulesView(db, t, userId, summary), p, { earlyExit: true });
  } catch (x) {
    rulesRefusal(x);
  }
  db.insert(t.chain, { userId, chainGen: p.chainGen, seq: p.seq, hash: p.hash, type: p.event.type, body: p.body, sigs: p.sigs, at: ctx.now, by: userId });
  // The generation's checkpoint bound (a generation started before it was counted stays uncounted: see kt/log.ts).
  const prevBytes = summary?.ktBytes as number | undefined;
  const ktBytes = p.seq === 1 ? ktCheckpointGrowth(p) : prevBytes !== undefined ? prevBytes + ktCheckpointGrowth(p) : undefined;
  const ktRefused = ktOnAppend(ctx, ktLog, "user", userId, p, ktBytes);
  if (ktRefused) throw badRequest(ktRefused);
  const base = { userId, chainGen: p.chainGen, seq: p.seq, head: p.hash, updatedAt: ctx.now, linkCount: linkCount + 1, ...(ktBytes !== undefined ? { ktBytes } : {}) };
  if (e.type === "init" || e.type === "recovery_reset") {
    const doc = { ...base, masterSuite: e.masterKey.suite, masterKeyId: signingKeyId(e.masterKey), masterKey: new Uint8Array(e.masterKey.publicKey), userKem: e.userKey.kem, userKey: new Uint8Array(e.userKey.publicKey), userKeyVersion: 1 };
    if (summary) db.replace(summary._id, doc);
    else db.insert(t.users, doc);
    // A new generation starts with no device.
    if (e.type === "recovery_reset") for (const d of db.query(t.devices).withIndex("by_user", (q) => q.eq("userId", userId)).collect()) db.delete(d._id);
  } else if (summary) {
    const patch: Record<string, unknown> = { ...base };
    if (e.type === "rotate_user_key") Object.assign(patch, { userKem: e.userKey.kem, userKey: new Uint8Array(e.userKey.publicKey), userKeyVersion: e.keyVersion });
    if (e.type === "upgrade_pq") {
      Object.assign(patch, { masterSuite: e.masterKey.suite, masterKeyId: signingKeyId(e.masterKey), masterKey: new Uint8Array(e.masterKey.publicKey), userKem: e.userKey.kem, userKey: new Uint8Array(e.userKey.publicKey), userKeyVersion: e.keyVersion });
      // The classic devices stop signing for the identity (the verifier revokes them with the upgrade).
      for (const d of db.query(t.devices).withIndex("by_user", (q) => q.eq("userId", userId)).collect()) if (!d.revoked && d.suite !== "pq-hybrid") db.patch(d._id, { revoked: true, seq: p.seq });
    }
    db.patch(summary._id, patch);
    if (e.type === "add_device") {
      db.insert(t.devices, {
        userId,
        deviceId: e.deviceId,
        suite: e.signingKey.suite,
        keyId: signingKeyId(e.signingKey),
        ...(e.encKey ? { encKem: e.encKey.kem, encKey: new Uint8Array(e.encKey.publicKey) } : {}),
        ...(e.name !== undefined ? { name: e.name } : {}),
        revoked: false,
        chainGen: p.chainGen,
        seq: p.seq,
      });
    }
    if (e.type === "revoke_device") {
      const d = db
        .query(t.devices)
        .withIndex("by_user", (q) => q.eq("userId", userId).eq("deviceId", e.deviceId))
        .first();
      if (d) db.patch(d._id, { revoked: true, seq: p.seq });
    }
  }
  return { chainGen: p.chainGen, seq: p.seq, hash: p.hash };
}

const vUser = v.nullable(
  v.object({
    userId: v.string(),
    chainGen: v.number(),
    seq: v.number(),
    head: v.bytes(),
    masterSuite: v.string(),
    masterKeyId: v.bytes(),
    masterKey: v.bytes(),
    userKem: v.string(),
    userKey: v.bytes(),
    userKeyVersion: v.number(),
    updatedAt: v.number(),
    linkCount: v.optional(v.number()),
    ktBytes: v.optional(v.number()),
  }),
);
const vDevice = v.object({
  deviceId: v.string(),
  suite: v.string(),
  keyId: v.bytes(),
  encKem: v.optional(v.string()),
  encKey: v.optional(v.bytes()),
  name: v.optional(v.string()),
  revoked: v.boolean(),
});

const stripSystem = (r: Row | null): Record<string, unknown> | null => {
  if (!r) return null;
  const { _id, _creationTime, ...rest } = r as Row & { _creationTime?: unknown };
  void _id;
  void _creationTime;
  return rest;
};

const { query, mutation, internalQuery, internalMutation } = componentBuilders<typeof schema, E2eeConfig>();
const vVaultSlot = v.object({ slot: v.string(), kind: v.string(), data: v.bytes(), updatedAt: v.number() });
const VAULT_ERRORS = { forbidden, badRequest, conflict };

/**
 * The directory functions over one set of tables. They declare no shard: `replicated` runs where the app's wrapper
 * runs (`global:main` for writes: elsewhere the replica is read-only), `sharded` in the app wrapper's
 * `e2ee_dir:<userId>` (see the module comment).
 */
function directoryModule(t: DirTables) {
  return {
    /**
     * Appends a link to the caller's own user sigchain (format, position and signers checked; the client verifies
     * the whole chain). `reauthenticated`: set only by the `E2ee` helper after the app's `recentAuth` check.
     */
    append: mutation({
      args: { userId: v.string(), link: vLink, reauthenticated: v.optional(v.boolean()) },
      returns: v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() }),
      handler: (ctx, a) => appendUserLink(ctx as unknown as AnyCtx, t, a.userId, a.link, a.reauthenticated === true),
    }),
    /** One page of the user's latest (or given) generation, from `fromSeq` (default 1). */
    links: query({
      args: { userId: v.string(), chainGen: v.optional(v.number()), fromSeq: v.optional(v.number()) },
      returns: vLinks,
      handler: (ctx, a) => linksOf(dbOf(ctx as unknown as AnyCtx), t.chain, "userId", a.userId, a.chainGen, a.fromSeq),
    }),
    /** The directory's summary of a user (head, current public keys): a cache to route by, never trusted by clients. */
    user: query({
      args: { userId: v.string() },
      returns: vUser,
      handler: (ctx, a) =>
        stripSystem(
          dbOf(ctx as unknown as AnyCtx)
            .query(t.users)
            .withIndex("by_user", (q) => q.eq("userId", a.userId))
            .first(),
        ) as never,
    }),
    /**
     * The user's devices as the server derived them from the chain (for routing, e.g. push; verify the chain), one page
     * at a time in `deviceId` order (`after`: the previous page's `next`, null at the end). Active devices only unless
     * `includeRevoked`; skipped rows never end a page early, so no active device hides behind revoked ones.
     */
    devices: query({
      args: { userId: v.string(), after: v.optional(v.string()), includeRevoked: v.optional(v.boolean()) },
      returns: v.object({ devices: v.array(vDevice), next: v.nullable(v.string()) }),
      handler: (ctx, a) => {
        const limit = E2EE_COMPONENT_LIMITS.devicesPerPage;
        const rows = dbOf(ctx as unknown as AnyCtx)
          .query(t.devices)
          .withIndex("by_user", (q) => (a.after === undefined ? q.eq("userId", a.userId) : q.eq("userId", a.userId).gt("deviceId", a.after)))
          .take(limit + 1);
        const page = rows.slice(0, limit);
        const next = rows.length > limit ? (page[page.length - 1]!.deviceId as string) : null;
        const devices = page
          .filter((d) => a.includeRevoked === true || d.revoked !== true)
          .map((d) => {
            const { userId, chainGen, seq, ...rest } = stripSystem(d)!;
            void userId;
            void chainGen;
            void seq;
            return rest;
          });
        return { devices: devices as never, next };
      },
    }),
  };
}

// ---------------------------------------------------------------------------------------------- grants

const vItem = v.object({ shard: v.string(), table: v.string(), docId: v.string() });
const vGrantRow = v.object({
  gid: v.string(),
  target: v.string(),
  grantor: v.string(),
  body: v.bytes(),
  sig: v.bytes(),
  grantsVersion: v.number(),
  createdAt: v.number(),
  expiresAt: v.optional(v.number()),
  maxAccesses: v.optional(v.number()),
  accesses: v.number(),
});

const itemRange = (orgId: string, item: { shard: string; table: string; docId: string }) => (q: Range) => q.eq("orgId", orgId).eq("itemShard", item.shard).eq("itemTable", item.table).eq("itemId", item.docId);

/** The item's grants version: the max over its rows (0 without grants). One indexed read. */
function grantsVersionOf(db: LooseDb, orgId: string, item: { shard: string; table: string; docId: string }): number {
  const top = db.query("e2ee_grants").withIndex("by_item", itemRange(orgId, item)).order("desc").first();
  return (top?.grantsVersion as number | undefined) ?? 0;
}

/** Every grant row of an item: at most `grantsPerItem` exist (`grants.create` refuses more), so this is all of them. */
const itemRows = (db: LooseDb, orgId: string, item: { shard: string; table: string; docId: string }): Row[] => db.query("e2ee_grants").withIndex("by_item", itemRange(orgId, item)).take(E2EE_COMPONENT_LIMITS.grantsPerItem);

/** Whether the server still serves a grant row: not revoked, not expired, not out of accesses. */
function servable(r: Row, now: number): string | null {
  if (r.revokedAt !== undefined) return "revoked";
  if (r.expiresAt !== undefined && now >= (r.expiresAt as number)) return "expired";
  if (r.maxAccesses !== undefined && (r.accesses as number) >= (r.maxAccesses as number)) return "exhausted";
  return null;
}

const publicGrant = (r: Row): Record<string, unknown> => {
  const out: Record<string, unknown> = { gid: r.gid, target: r.target, grantor: r.grantor, body: r.body, sig: r.sig, grantsVersion: r.grantsVersion, createdAt: r.createdAt, accesses: r.accesses };
  if (r.expiresAt !== undefined) out.expiresAt = r.expiresAt;
  if (r.maxAccesses !== undefined) out.maxAccesses = r.maxAccesses;
  return out;
};

const isLinkTarget = (target: unknown): boolean => typeof target === "string" && target.startsWith("link:");

/** Keyboxes of one recipient, `(scope, epoch)` after `after` (a cursor), in index order. */
function keyboxPage(db: LooseDb, orgId: string, chainGen: number, recipient: string, scope: string | undefined, after: { scope: string; epoch: number } | undefined, limit: number): Row[] {
  const base = (q: Range) => q.eq("orgId", orgId).eq("chainGen", chainGen).eq("recipient", recipient);
  if (scope !== undefined) {
    if (after && after.scope !== scope) return [];
    return db
      .query("scope_keyboxes")
      .withIndex("by_recipient", (q) => (after ? base(q).eq("scope", scope).gt("epoch", after.epoch) : base(q).eq("scope", scope)))
      .take(limit);
  }
  if (!after) return db.query("scope_keyboxes").withIndex("by_recipient", base).take(limit);
  // (scope, epoch) > after: the rest of `after.scope`, then every later scope.
  const same = db
    .query("scope_keyboxes")
    .withIndex("by_recipient", (q) => base(q).eq("scope", after.scope).gt("epoch", after.epoch))
    .take(limit);
  if (same.length >= limit) return same;
  const later = db
    .query("scope_keyboxes")
    .withIndex("by_recipient", (q) => base(q).gt("scope", after.scope))
    .take(limit - same.length);
  return [...same, ...later];
}

const vKeyboxRow = v.object({ chainGen: v.number(), scope: v.string(), epoch: v.number(), recipient: v.string(), wrapped: v.bytes() });
/** A page cursor names the generation it was issued in: a cursor of another generation is refused, never resumed. */
const vKeyboxCursor = v.object({ chainGen: v.number(), recipient: v.string(), scope: v.string(), epoch: v.number() });

// ------------------------------------------------------------------------------------ data migrations (PR 7)

const MIGRATION_STATES = ["running", "paused", "canceled", "done", "failed"] as const;
const vMigrationStatus = v.object({
  name: v.string(),
  direction: v.string(),
  table: v.string(),
  side: v.string(),
  state: v.string(),
  run: v.number(),
  cursor: v.union(v.string(), v.null()),
  batchSize: v.number(),
  processed: v.number(),
  changed: v.number(),
  conflicts: v.number(),
  batches: v.number(),
  pass: v.number(),
  pending: v.optional(v.array(v.string())),
  forced: v.optional(v.boolean()),
  forcedPass: v.optional(v.number()),
  bodiesReplaced: v.optional(v.number()),
  bodiesHeld: v.optional(v.number()),
  filesReplaced: v.optional(v.number()),
  filesHeld: v.optional(v.number()),
  heldFiles: v.optional(v.array(v.string())),
  lastError: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
  finishedAt: v.optional(v.number()),
});

/**
 * Whether a scope grant's new target (`grants.rekey`) may replace the row's `scope:<scope>:<epoch>`: the same
 * `<scope>`, at an epoch of the CURRENT generation (`scopes`) that is either later than the row's or the scope's
 * current one. The second case is a reset: the epochs restart (a row of the previous generation at epoch 7, the scope
 * now at epoch 1), and the row's key does not name its generation. Moving to the current epoch never widens access
 * (its key goes to whom the current chain says, after every removal and rotation); a backward move to any other
 * epoch, or to another scope, is refused.
 */
function scopeEpochMove(db: LooseDb, orgId: string, chainGen: number, rowTarget: string, t: { scope: string; epoch: number }): boolean {
  const prefix = `scope:${t.scope}:`;
  if (!rowTarget.startsWith(prefix)) return false;
  const rest = rowTarget.slice(prefix.length);
  if (!/^(0|[1-9][0-9]{0,15})$/.test(rest)) return false;
  const top = db.query("scopes").withIndex("by_scope", (q) => q.eq("orgId", orgId).eq("chainGen", chainGen).eq("scope", t.scope)).order("desc").first();
  if (!top) return false;
  if (t.epoch === (top.epoch as number)) return true;
  return Number(rest) < t.epoch && db.query("scopes").withIndex("by_scope", (q) => q.eq("orgId", orgId).eq("chainGen", chainGen).eq("scope", t.scope).eq("epoch", t.epoch)).first() !== null;
}

/** Passes over a table before a migration that keeps finding work fails (`checkpoint`): bounds a hot document. */
export const MIGRATION_MAX_PASSES = 5;
/** Documents a forced re-seal may leave for a later pass (`pending`); more fails the job. */
export const MIGRATION_MAX_PENDING = 1000;
/** Links `checkpoint` reads between a job's recorded head and a batch's (more: the head moved, the pass is dirty). */
export const MIGRATION_MAX_HEAD_GAP = 64;

type ChainHead = { chainGen: number; seq: number; hash: Uint8Array };
/**
 * Whether the org's chain moved from `from` (the head a job's earlier batches were judged under) to `to` by anything
 * but `legacy_import`s appended by `by` (the runner's own imports change no member, key or policy). Another
 * generation, a head that is not a descendant, or a gap over `MIGRATION_MAX_HEAD_GAP` links count as moved.
 */
function chainMoved(db: LooseDb, orgId: string, from: ChainHead, to: ChainHead, by: string | undefined): boolean {
  if (from.chainGen !== to.chainGen || to.seq < from.seq) return true;
  if (to.seq === from.seq) return !sameBytes(from.hash, to.hash);
  const gap = to.seq - from.seq;
  if (gap > MIGRATION_MAX_HEAD_GAP || by === undefined) return true;
  const rows = db
    .query("org_sigchain")
    .withIndex("by_pos", (q) => q.eq("orgId", orgId).eq("chainGen", from.chainGen).gte("seq", from.seq))
    .take(gap + 1);
  if (rows.length !== gap + 1 || rows.some((r, i) => r.seq !== from.seq + i)) return true;
  if (!sameBytes(rows[0]!.hash as Uint8Array, from.hash) || !sameBytes(rows[gap]!.hash as Uint8Array, to.hash)) return true;
  return rows.slice(1).some((r) => r.type !== "legacy_import" || r.by !== by);
}

/**
 * Whether `at` (the head a client batch was judged at, before its own `legacy_import`s) is `head` (the shard's head
 * after them) or one of its ancestors in the same generation: one indexed read. The links between the two are the
 * batch's own imports (each extended the runner's head under the chain's prev-hash check, and `apply` checked `head`
 * against the shard's in the same transaction), so they are not read.
 */
function headAncestor(db: LooseDb, orgId: string, at: ChainHead, head: ChainHead): boolean {
  if (at.chainGen !== head.chainGen || at.seq > head.seq) return false;
  if (at.seq === head.seq) return sameBytes(at.hash, head.hash);
  const row = db.query("org_sigchain").withIndex("by_pos", (q) => q.eq("orgId", orgId).eq("chainGen", at.chainGen).eq("seq", at.seq)).first();
  return !!row && sameBytes(row.hash as Uint8Array, at.hash);
}

/**
 * A job that failed at the pass limit starts its next run with a fresh scan (cursor, pass and dirty flag reset;
 * counters and `pending` kept): the cause fixed, a clean pass can then finish it. Any other failure resumes from its
 * cursor.
 */
const passReset = (r: Row): Record<string, unknown> => {
  // `pending` overflowed: what it could not hold is only found by a forced first pass again (pending cleared).
  // A scan from the start: no document behind the cursor, so no head they were judged under.
  if (r.state === "failed" && r.rescan === true) return { cursor: null, pass: 1, dirty: false, pending: [], rescan: false, head: undefined, forcedPass: undefined };
  return r.state === "failed" && ((r.pass as number | undefined) ?? 1) >= MIGRATION_MAX_PASSES && r.dirty === true ? { cursor: null, pass: 1, dirty: false, head: undefined, forcedPass: undefined } : {};
};

/** What a running job's `lastError` starts with: what it waits for (until its next batch), or a document whose write was refused. */
const WAITS = "waiting: ";
const REFUSED = "refused: ";

/** Old files that one `checkpoint` looks at, and the ids of held ones that a job says. */
const FILES_PAGE = 500;
const HELD_NAMED = 20;
/** The row of `migration_olds`, without its `job`. */
type Olds = { [K in "bodiesReplaced" | "bodiesHeld" | "filesReplaced" | "filesHeld"]?: number | undefined } & { heldFiles?: string[] | undefined; filesCursor?: string | undefined };
const oldsRow = (db: LooseDb, name: unknown): Row | null => db.query("migration_olds").withIndex("by_job", (q) => q.eq("job", name)).first();
const oldsIn = (r: Row | null | undefined): Olds => {
  if (!r) return {};
  const { _id, _creationTime, job, ...olds } = r;
  return olds as Olds;
};
/** Writes them, when there is something to write. `row`: what is there. */
function setOlds(db: LooseDb, name: string, row: Row | null, olds: Olds): void {
  const doc = Object.fromEntries(Object.entries(olds).filter(([, x]) => x !== undefined));
  if (row) db.replace(row._id, { job: name, ...doc });
  else if (Object.keys(doc).length) db.insert("migration_olds", { job: name, ...doc });
}
/**
 * At the end of a clean pass: which of the files that the job replaced are gone with their bytes. `waits`: some are not yet, or not
 * all have been looked at (`more`: there is no need to wait for that). `job`: how far it got. What a file that was not deleted has as well (the same one in another
 * document, or another with the same content) stays: counted, not waited for.
 */
function oldFiles(db: LooseDb, storage: { stored(sha256: string): "kept" | "deleted" | null }, name: string, olds: Olds): { waits?: string; more?: boolean; job: Olds } {
  const p = db.query("migration_files").withIndex("by_job", (q) => q.eq("job", name)).paginate({ cursor: olds.filesCursor ?? null, numItems: FILES_PAGE });
  const held: string[] = [];
  /** By content: hundreds of documents may have had a copy of one file. */
  const stored = new Map<string, "kept" | "deleted" | null>();
  let waiting = 0;
  for (const f of p.page) {
    const sha = f.sha256 as string;
    if (!stored.has(sha)) stored.set(sha, storage.stored(sha));
    const has = stored.get(sha);
    if (has === "kept") held.push(f.file as string);
    else if (has === "deleted") waiting++;
    else db.delete(f._id);
  }
  if (waiting) return { waits: `${waiting} old files are being deleted from the storage. If this stays, look for errors of the R2 bucket in the logs`, job: {} };
  const job: Olds = { filesCursor: p.isDone ? undefined : p.continueCursor, ...(held.length ? { filesHeld: (olds.filesHeld ?? 0) + held.length, heldFiles: [...(olds.heldFiles ?? []), ...held].slice(0, HELD_NAMED) } : {}) };
  return p.isDone ? { job } : { waits: "the old files are being looked at", more: true, job };
}

const jobOf = (db: LooseDb, name: string): Row | null => db.query("migration_jobs").withIndex("by_name", (q) => q.eq("name", name)).first();
function jobStatus(r: Row, olds: Olds): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: r.name,
    direction: r.kind,
    table: r.table,
    side: r.side ?? "server",
    state: r.state,
    run: r.run ?? 0,
    cursor: r.cursor ?? null,
    batchSize: r.batchSize ?? 50,
    processed: r.processed ?? 0,
    changed: r.changed ?? 0,
    conflicts: r.conflicts ?? 0,
    batches: r.batches ?? 0,
    pass: r.pass ?? 1,
    createdAt: r.createdAt,
    ...(Array.isArray(r.pending) && r.pending.length ? { pending: r.pending } : {}),
    ...(r.forced === true ? { forced: true } : {}),
    ...(r.forced === true && typeof r.forcedPass === "number" ? { forcedPass: r.forcedPass } : {}),
    updatedAt: r.updatedAt,
  };
  for (const k of ["bodiesReplaced", "bodiesHeld", "filesReplaced", "filesHeld", "heldFiles"] as const) if (olds[k] !== undefined) out[k] = olds[k];
  if (r.lastError !== undefined) out.lastError = r.lastError;
  if (r.finishedAt !== undefined) out.finishedAt = r.finishedAt;
  return out;
}

/** A sorted, distinct list of 32-byte leaf keys packed in one `bytes` value: its tree. */
function keysTree(packed: Uint8Array): LegacyProofTree {
  if (packed.length === 0 || packed.length % 32 !== 0 || packed.length / 32 > E2EE_COMPONENT_LIMITS.legacyKeys) throw badRequest("keys");
  try {
    return legacyProofTree(packed);
  } catch {
    throw badRequest("keys");
  }
}

/**
 * The import trees `legacy.proofs` keeps built across calls (per isolate), least recently used first, at most
 * `PROOF_CACHE_LEAVES` leaves in all (about 96 bytes each). Keyed by the import's position, checked against the
 * row's root on every use (another shard of the isolate, or a test's other world, may hold the same position).
 */
const PROOF_CACHE_LEAVES = 65_536;
const proofTrees = new Map<string, LegacyProofTree>();
let proofTreeLeaves = 0;
function keepProofTree(key: string, t: LegacyProofTree): void {
  const old = proofTrees.get(key);
  if (old) {
    proofTrees.delete(key);
    proofTreeLeaves -= old.size;
  }
  proofTrees.set(key, t);
  proofTreeLeaves += t.size;
  for (const [k, x] of proofTrees) {
    if (proofTreeLeaves <= PROOF_CACHE_LEAVES) break;
    proofTrees.delete(k);
    proofTreeLeaves -= x.size;
  }
}

/**
 * The job state of `ember e2ee migrate` (PR 7, `migrations.ts`: the app's `E2eeMigrations` helper calls these; the
 * CLI reaches them through the app's internal functions) and the `legacy_import` key sets the proofs come from.
 */
function rekeyAndMigrationFunctions() {
  return {
    migrations: {
      /**
       * Starts (or resumes) the job `name` in this shard. Running: nothing changes. Done (or `restart`): a fresh pass
       * from the start of the table (cursor, counters and `pending` cleared): what was done may not be any more (a later
       * epoch rotation, a member removed, `forced` asked now), and a clean pass is cheap (it ends `done` again). Paused,
       * failed or canceled: running again from its cursor, unless `forced` comes for a job not forced yet (then a
       * fresh pass too: its cursor skipped what a forced pass re-seals). `forced` is recorded on every start. Every
       * start bumps `run`: a step of an older run writes nothing.
       */
      begin: mutation({
        args: {
          orgId: v.string(),
          name: v.string(),
          direction: v.string(),
          table: v.string(),
          side: v.string(),
          batchSize: v.optional(v.number()),
          restart: v.optional(v.boolean()),
          leaseMs: v.optional(v.number()),
          forced: v.optional(v.boolean()),
          revoke: v.optional(v.string()),
        },
        returns: vMigrationStatus,
        handler: (ctx, a) => {
          const c = ctx as unknown as AnyCtx;
          const db = dbOf(c);
          const r = jobOf(db, a.name);
          if (a.batchSize !== undefined && (!Number.isSafeInteger(a.batchSize) || a.batchSize < 1 || a.batchSize > 1000)) throw badRequest("batchSize");
          if (a.side !== "server" && a.side !== "client") throw badRequest("side");
          if (a.revoke !== undefined && (a.forced !== true || !/^[A-Za-z0-9_-]{43}$/.test(a.revoke))) throw badRequest("revoke");
          if (r && (r.kind !== a.direction || r.table !== a.table)) throw conflict("job");
          // A job is driven by one side: a client runner never joins (nor advances) a server-side job, nor the reverse.
          // Only a restart moves it to the other side.
          if (r && (r.side ?? "server") !== a.side && !a.restart && r.state !== "done") throw conflict("side");
          // A forced request on a job not forced yet starts over: its cursor skipped documents already at the
          // current epoch, which a forced pass must re-seal too.
          // A forced job is bound to its revocation list: documents before its cursor were judged under that list; the
          // same list resumes with its progress. A start that omits the job's list, or brings ANOTHER one, is refused
          // (`E2eeConflict { revoke }`): the documents left would renew the grants it revoked (another admin's list
          // replacing it would drop it for every document the job had not reached). Only `restart` (a fresh scan, the
          // operator's explicit choice) replaces or drops it. A first list on a forced job without one scans again
          // from the start, still forced.
          const bound = !!r && r.forced === true && r.state !== "done" && typeof r.revoke === "string";
          if (bound && a.revoke !== r!.revoke && a.restart !== true) throw conflict("revoke");
          const revokeChanged = !!r && r.forced === true && r.state !== "done" && r.revoke === undefined && a.revoke !== undefined;
          const restart = a.restart === true || (a.forced === true && !!r && r.forced !== true) || revokeChanged;
          if (r && r.state === "running" && !restart) {
            // A server-side job keeps its step chain, unless its lease ran out (a step lost to an eviction: no chain
            // left, a new `run` starts one). A client-side job is taken over by the new runner (a new `run`): the
            // previous runner's writes are refused from then on.
            const stale = a.leaseMs !== undefined && c.now - (r.updatedAt as number) > a.leaseMs;
            if (r.side !== "client" && !stale) return jobStatus(r, oldsIn(oldsRow(db, a.name))) as never;
          }
          const fresh = !r || restart || r.state === "done";
          const forced = a.forced === true || (!!r && r.forced === true && r.state !== "done" && a.restart !== true);
          const doc = {
            orgId: a.orgId,
            name: a.name,
            kind: a.direction,
            table: a.table,
            side: a.side,
            state: "running",
            run: ((r?.run as number | undefined) ?? 0) + 1,
            cursor: fresh ? null : ((r!.cursor as string | null | undefined) ?? null),
            batchSize: a.batchSize ?? (r?.batchSize as number | undefined) ?? 50,
            processed: fresh ? 0 : ((r!.processed as number | undefined) ?? 0),
            changed: fresh ? 0 : ((r!.changed as number | undefined) ?? 0),
            conflicts: fresh ? 0 : ((r!.conflicts as number | undefined) ?? 0),
            batches: fresh ? 0 : ((r!.batches as number | undefined) ?? 0),
            pass: fresh ? 1 : ((r!.pass as number | undefined) ?? 1),
            dirty: fresh ? false : ((r!.dirty as boolean | undefined) ?? false),
            ...(fresh || !Array.isArray(r!.pending) ? {} : { pending: r!.pending }),
            // A resume or a takeover keeps the head the documents behind the cursor were judged under: its first batch
            // is compared with it (a rotation while paused dirties the pass).
            ...(fresh || !r!.head ? {} : { head: r!.head }),
            ...(fresh || typeof r!.forcedPass !== "number" ? {} : { forcedPass: r!.forcedPass }),
            // Forced once, forced for the job's life (a resume that forgets the flag never skips what it must re-seal),
            // until a `restart` or `done`.
            ...(forced ? { forced: true } : {}),
            ...(forced && a.revoke !== undefined ? { revoke: a.revoke } : {}),
            ...(fresh ? {} : passReset(r!)),
            createdAt: (r?.createdAt as number | undefined) ?? c.now,
            updatedAt: c.now,
          };
          if (r) db.replace(r._id, doc);
          else db.insert("migration_jobs", doc);
          const row = r && oldsRow(db, a.name);
          const { bodiesReplaced, bodiesHeld, filesReplaced } = oldsIn(row);
          // (`bodiesReplaced` also from the job before: until its old bodies are gone, `ember e2ee status` says when they go.)
          const olds: Olds = { bodiesReplaced, ...(fresh ? {} : { bodiesHeld, filesReplaced }) };
          if (row) setOlds(db, a.name, row, olds);
          return jobStatus({ ...doc, _id: "" }, olds) as never;
        },
      }),
      status: query({
        args: { name: v.string() },
        returns: v.nullable(vMigrationStatus),
        handler: (ctx, a) => {
          const db = dbOf(ctx as unknown as AnyCtx);
          const r = jobOf(db, a.name);
          return (r ? jobStatus(r, oldsIn(oldsRow(db, a.name))) : null) as never;
        },
      }),
      list: query({
        args: {},
        returns: v.array(vMigrationStatus),
        handler: (ctx) => {
          const db = dbOf(ctx as unknown as AnyCtx);
          const olds = new Map(db.query("migration_olds").withIndex("by_job").take(256).map((r) => [r.job, r]));
          return db.query("migration_jobs").withIndex("by_name").take(256).filter((r) => typeof r.name === "string").map((r) => jobStatus(r, oldsIn(olds.get(r.name)))) as never;
        },
      }),
      /** Running → paused (the step in flight writes nothing: its `run` is stale). False when it was not running. */
      /** `run`: only that run is paused (a runner pausing on its way out never pauses the run that took over). */
      pause: mutation({
        args: { name: v.string(), run: v.optional(v.number()) },
        returns: v.boolean(),
        handler: (ctx, a) => {
          const c = ctx as unknown as AnyCtx;
          if (a.run !== undefined && jobOf(dbOf(c), a.name)?.run !== a.run) return false;
          return transition(c, a.name, ["running"], "paused");
        },
      }),
      /** Paused, failed or canceled → running (a new `run`); returns the status, null when there is no such job. */
      resume: mutation({
        args: { name: v.string(), leaseMs: v.optional(v.number()) },
        returns: v.nullable(vMigrationStatus),
        handler: (ctx, a) => {
          const c = ctx as unknown as AnyCtx;
          const r = jobOf(dbOf(c), a.name);
          // A running job whose lease ran out (no checkpoint for `leaseMs`: its step chain was lost) is resumable too.
          const stale = !!r && r.state === "running" && a.leaseMs !== undefined && c.now - (r.updatedAt as number) > a.leaseMs;
          const reset = r ? passReset(r) : {};
          if (!transition(c, a.name, stale ? ["running"] : ["paused", "failed", "canceled"], "running")) return null;
          if (Object.keys(reset).length) dbOf(c).patch(r!._id, reset);
          return jobStatus(jobOf(dbOf(c), a.name)!, oldsIn(oldsRow(dbOf(c), a.name))) as never;
        },
      }),
      /** Running or paused → canceled. */
      cancel: mutation({
        args: { name: v.string() },
        returns: v.boolean(),
        handler: (ctx, a) => transition(ctx as unknown as AnyCtx, a.name, ["running", "paused"], "canceled"),
      }),
      /**
       * A batch's progress, CAS on `run` while running: `{ ok: false }` (nothing written) for a step of another run or a
       * job no longer running. `cursor`: where the next batch starts. `dirty`: the batch wrote, or one of its writes lost
       * its CAS or was refused. `end`: the batch reached the end of the table; the job is `done` only when the whole
       * pass was clean (a full read found nothing to do), else the next pass starts from the beginning (a document
       * written behind the cursor, or one that kept changing, is read again), up to `MIGRATION_MAX_PASSES`, then
       * `failed`. `error`: failed (resumable). `head` (a client job): the org head in the batch's transaction, `by` the
       * runner; `judgedHead`: the head the batch was judged at, before its own `legacy_import`s (default `head`), an
       * ancestor of `head` (else the chain moved). Against the head recorded by the previous accepted batch (kept across
       * resumes and takeovers), a move to `judgedHead` by anything but `by`'s own `legacy_import`s (`chainMoved`, at
       * most `MIGRATION_MAX_HEAD_GAP` links read) dirties the pass, so a batch's own imports, however many, never
       * count; `head` is what is recorded for the next batch. `staleHead`: a batch whose `apply` was refused because the
       * shard's head is not the one it named (that head, or `null` when it named none): a move from it to `head` by
       * anything but `by`'s own `legacy_import`s (or no head named) is a move too, so a link landing between a batch's
       * judgment and its `apply` restarts a forced job's full re-seal (CodeRabbit r4734185127). What earlier batches judged current
       * is judged again on the next pass; a forced job starts its full re-seal over from the start at once (the next
       * pass, `forcedPass`). Both count towards `MIGRATION_MAX_PASSES`. `refused`: a document whose write was refused, and why.
       * `waits`: the batch wrote nothing and comes again (what for): no batch is counted. While the job runs, `lastError` has both.
       */
      checkpoint: mutation({
        args: {
          name: v.string(),
          run: v.number(),
          cursor: v.optional(v.union(v.string(), v.null())),
          processed: v.number(),
          changed: v.number(),
          conflicts: v.number(),
          bodiesReplaced: v.optional(v.number()),
          bodiesHeld: v.optional(v.number()),
          dirty: v.optional(v.boolean()),
          end: v.optional(v.boolean()),
          error: v.optional(v.string()),
          refused: v.optional(v.string()),
          waits: v.optional(v.string()),
          files: v.optional(v.array(v.object({ id: v.string(), sha256: v.string() }))),
          pendingAdd: v.optional(v.array(v.string())),
          pendingRemove: v.optional(v.array(v.string())),
          head: v.optional(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() })),
          judgedHead: v.optional(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() })),
          staleHead: v.optional(v.union(v.null(), v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() }))),
          by: v.optional(v.string()),
        },
        returns: v.object({ ok: v.boolean(), state: v.string(), waits: v.optional(v.string()), more: v.optional(v.boolean()) }),
        handler: (ctx, a) => {
          const c = ctx as unknown as AnyCtx;
          const db = dbOf(c);
          const r = jobOf(db, a.name);
          if (!r) return { ok: false, state: "missing" };
          if (r.state !== "running" || r.run !== a.run) return { ok: false, state: r.state as string };
          const was = (r.lastError as string | undefined) ?? "";
          if (a.waits !== undefined) {
            db.patch(r._id, { lastError: `${WAITS}${a.waits}`, updatedAt: c.now });
            return { ok: true, state: "running" };
          }
          const refused = a.refused !== undefined ? `${REFUSED}${a.refused}` : was.startsWith(REFUSED) ? was : undefined;
          const row = oldsRow(db, a.name);
          const had = oldsIn(row);
          let olds = had;
          const pass = (r.pass as number | undefined) ?? 1;
          const recorded = r.head as ChainHead | undefined;
          // The batch is judged at `judgedHead`: its own imports (between that and `head`) are not a move.
          const judged = a.judgedHead ?? a.head;
          // A stale batch (`staleHead`: the head its `apply` named, after its own imports; `null`: none named): the
          // shard's head is not the runner's, so the gap from the runner's head to the shard's is read like any other
          // (only `by`'s own `legacy_import`s are not a move). Its `judgedHead` is then no proof that nothing moved.
          const staleMoved = a.staleHead !== undefined && (a.staleHead === null || !a.head || chainMoved(db, r.orgId as string, a.staleHead, a.head, a.by));
          const moved =
            a.error === undefined &&
            (staleMoved ||
              (!!a.head && ((a.judgedHead !== undefined && !headAncestor(db, r.orgId as string, a.judgedHead, a.head)) || (!!recorded && chainMoved(db, r.orgId as string, recorded, judged!, a.by)))));
          const dirty = ((r.dirty as boolean | undefined) ?? false) || a.dirty === true || moved;
          let state: "running" | "done" | "failed" = a.error !== undefined ? "failed" : "running";
          let error = a.error;
          let next: Record<string, unknown> = { ...(a.cursor !== undefined ? { cursor: a.cursor } : {}), dirty, ...(a.head && a.error === undefined ? { head: a.head } : {}) };
          let pendingPatch: Record<string, unknown> = {};
          if (a.pendingAdd?.length || a.pendingRemove?.length) {
            const set = new Set(Array.isArray(r.pending) ? (r.pending as string[]) : []);
            for (const x of a.pendingRemove ?? []) set.delete(x);
            for (const x of a.pendingAdd ?? []) set.add(x);
            if (set.size > MIGRATION_MAX_PENDING) {
              // Never truncated: the job fails and its next run scans again from the start (`rescan`).
              state = "failed";
              error = `E2eeMigrationFailed: more than ${MIGRATION_MAX_PENDING} documents left for a later pass; resume scans the table again`;
              pendingPatch = { rescan: true };
            } else pendingPatch = { pending: [...set].sort() };
          }
          if (state === "running" && moved && r.forced === true) {
            // A forced re-seal under a moved head (a member removed, a rotation, a policy): what it re-sealed before
            // the cursor may still serve who lost access, and later passes skip documents at the current epoch. The
            // full re-seal starts over at once, as the next pass (bounded like any other).
            if (pass >= MIGRATION_MAX_PASSES) {
              state = "failed";
              error = `E2eeMigrationFailed: the org's chain kept changing during the forced re-seal (${pass} passes over the table); resume to scan again`;
            } else next = { cursor: null, pass: pass + 1, dirty: false, forcedPass: pass + 1, head: undefined };
          } else if (state === "running" && a.end) {
            if (!dirty) {
              const left = oldFiles(db, ctx.storage, a.name, olds);
              if (left.waits !== undefined) {
                db.patch(r._id, { lastError: `${WAITS}${left.waits}`, updatedAt: c.now });
                if (left.more) setOlds(db, a.name, row, { ...olds, ...left.job });
                return { ok: true, state: "running", waits: left.waits, ...(left.more ? { more: true } : {}) };
              }
              state = "done";
              olds = { ...olds, ...left.job };
            }
            else if (pass >= MIGRATION_MAX_PASSES) {
              state = "failed";
              error = moved
                ? `E2eeMigrationFailed: the org's chain kept changing during the migration (${pass} passes over the table); resume to try again`
                : `E2eeMigrationFailed: documents still changed (or were refused) after ${pass} passes over the table${refused ? ` (${refused})` : ""}; resume to try again`;
            }
            // A new pass starts with no document behind its cursor: no head yet. A forced job keeps it: the passes
            // after its full re-seal skip what that pass re-sealed (current epoch, current key), so a link appended at
            // the boundary (a removal without a rotation) must still be seen by the next pass's first batch.
            else next = { cursor: null, pass: pass + 1, dirty: false, head: r.forced === true ? (a.error === undefined && a.head ? a.head : recorded) : undefined };
          }
          let files = 0;
          for (const f of a.files ?? []) {
            // (Two documents may have named one file.)
            if (db.query("migration_files").withIndex("by_job", (q) => q.eq("job", a.name).eq("file", f.id)).first()) continue;
            db.insert("migration_files", { job: a.name, file: f.id, sha256: f.sha256 });
            files++;
          }
          // (Another pass, or a failure: the end looks at all of them again.)
          if (state !== "done" && olds.filesCursor !== undefined) olds = { ...olds, filesCursor: undefined, filesHeld: undefined, heldFiles: undefined };
          if (files) olds = { ...olds, filesReplaced: (olds.filesReplaced ?? 0) + files };
          if (a.bodiesReplaced) olds = { ...olds, bodiesReplaced: (olds.bodiesReplaced ?? 0) + a.bodiesReplaced };
          if (a.bodiesHeld) olds = { ...olds, bodiesHeld: (olds.bodiesHeld ?? 0) + a.bodiesHeld };
          if (olds !== had) setOlds(db, a.name, row, olds);
          db.patch(r._id, {
            ...next,
            ...pendingPatch,
            processed: ((r.processed as number | undefined) ?? 0) + a.processed,
            changed: ((r.changed as number | undefined) ?? 0) + a.changed,
            conflicts: ((r.conflicts as number | undefined) ?? 0) + a.conflicts,
            batches: ((r.batches as number | undefined) ?? 0) + 1,
            state,
            updatedAt: c.now,
            ...(error !== undefined ? { lastError: error.slice(0, 500) } : a.refused !== undefined ? { lastError: refused } : was.startsWith(WAITS) || (state === "done" && refused) ? { lastError: undefined } : {}),
            ...(state === "done" ? { finishedAt: c.now } : {}),
          });
          return { ok: true, state };
        },
      }),
    },
    legacy: {
      /**
       * Stores the leaf keys of a `legacy_import` link already in the org's chain (the runner appends the signed link
       * first): the link at `(chainGen, seq)` must be a `legacy_import` with this `table`, `scope`, `epoch` and a
       * `root` that the keys rebuild. Idempotent for the same keys. Admins only.
       */
      record: mutation({
        args: { orgId: v.string(), actor: vActor, chainGen: v.number(), seq: v.number(), keys: v.bytes() },
        returns: v.null(),
        handler: (ctx, a) => {
          const c = ctx as unknown as AnyCtx;
          requireActor(c, a.actor, a.orgId, "admin");
          const db = dbOf(c);
          const link = db
            .query("org_sigchain")
            .withIndex("by_pos", (q) => q.eq("orgId", a.orgId).eq("chainGen", a.chainGen).eq("seq", a.seq))
            .first();
          if (!link || link.type !== "legacy_import") throw badRequest("link");
          const event = parseSigchainLink({ body: link.body as Bytes, sigs: link.sigs as Bytes[] }, "org").event as OrgEvent;
          if (event.type !== "legacy_import") throw badRequest("link");
          const root = keysTree(a.keys).root;
          if (!constantTimeEqual(root, event.root)) throw badRequest("root");
          const cur = db
            .query("legacy_imports")
            .withIndex("by_seq", (q) => q.eq("orgId", a.orgId).eq("chainGen", a.chainGen).eq("seq", a.seq))
            .first();
          if (cur) return null;
          db.insert("legacy_imports", { orgId: a.orgId, chainGen: a.chainGen, seq: a.seq, table: event.table, scope: event.scope, epoch: event.epoch, root: new Uint8Array(event.root), keys: new Uint8Array(a.keys), at: c.now });
          return null;
        },
      }),
      /** The `legacy_import`s recorded for `(table, scope)` in the current generation (seq, epoch, root). */
      imports: query({
        args: { orgId: v.string(), table: v.string(), scope: v.string() },
        returns: v.array(v.object({ seq: v.number(), epoch: v.number(), root: v.bytes() })),
        handler: (ctx, a) => {
          const db = dbOf(ctx as unknown as AnyCtx);
          const gen = currentGen(db, a.orgId);
          if (gen === null) return [];
          return db
            .query("legacy_imports")
            .withIndex("by_scope", (q) => q.eq("orgId", a.orgId).eq("chainGen", gen).eq("table", a.table).eq("scope", a.scope))
            .take(E2EE_COMPONENT_LIMITS.linksPerPage)
            .map((r) => ({ seq: r.seq as number, epoch: r.epoch as number, root: r.root as Bytes }));
        },
      }),
      /**
       * The proofs about one pair `(docId, digest)` against the `legacy_import`s at `seqs` of the current generation
       * (`legacyImportProof`: inclusion, or the adjacent leaves around it), in order; null for an import this server
       * holds no keys for (the client then stays at `"legacy-import"`, fail-closed). What the client's `legacyProofs` asks.
       * Trees are kept built across calls; one call builds at most `legacyProofLeaves` leaves (the first tree always),
       * and answers the imports past that `LEGACY_PROOF_LATER` (`collectLegacyProofs` asks for them again).
       */
      proofs: query({
        args: { orgId: v.string(), docId: v.string(), digest: v.bytes(), seqs: v.array(v.number()) },
        returns: v.array(v.union(v.any(), v.null())),
        handler: (ctx, a) => {
          const db = dbOf(ctx as unknown as AnyCtx);
          const gen = currentGen(db, a.orgId);
          if (a.seqs.length > E2EE_COMPONENT_LIMITS.linksPerPage) throw badRequest("seqs");
          if (a.digest.length !== 32) throw badRequest("digest");
          let budget = E2EE_COMPONENT_LIMITS.legacyProofLeaves;
          let built = false;
          return a.seqs.map((seq) => {
            if (gen === null) return null;
            const r = db
              .query("legacy_imports")
              .withIndex("by_seq", (q) => q.eq("orgId", a.orgId).eq("chainGen", gen).eq("seq", seq))
              .first();
            if (!r) return null;
            const key = `${a.orgId}\u0000${gen}\u0000${seq}`;
            const root = r.root as Bytes;
            let t = proofTrees.get(key);
            if (!t || t.root.length !== root.length || !constantTimeEqual(t.root, root)) {
              const n = (r.keys as Bytes).length / 32;
              if (built && n > budget) return LEGACY_PROOF_LATER as never;
              t = keysTree(r.keys as Bytes);
              budget -= n;
              built = true;
            }
            keepProofTree(key, t);
            return legacyProofFrom(t, { docId: a.docId, digest: a.digest }) as never;
          });
        },
      }),
    },
  };
}

function transition(c: AnyCtx, name: string, from: readonly string[], to: (typeof MIGRATION_STATES)[number]): boolean {
  const db = dbOf(c);
  const r = jobOf(db, name);
  if (!r || !from.includes(r.state as string)) return false;
  db.patch(r._id, { state: to, run: ((r.run as number | undefined) ?? 0) + 1, updatedAt: c.now });
  return true;
}

// ------------------------------------------------------------------------------------------- functions

export const functions = {
  org: {
    /** The head of the org's chain (null before `org_init`). */
    head: query({
      args: { orgId: v.string() },
      returns: vHead,
      handler: (ctx, a) => {
        const h = headOf(dbOf(ctx as unknown as AnyCtx), "org_sigchain", "orgId", a.orgId);
        return h ? { chainGen: h.chainGen as number, seq: h.seq as number, hash: h.hash as Bytes } : null;
      },
    }),
    /** One page of the org's latest (or given) generation, from `fromSeq`: what a client assembles and verifies. */
    links: query({
      args: { orgId: v.string(), chainGen: v.optional(v.number()), fromSeq: v.optional(v.number()) },
      returns: vLinks,
      handler: (ctx, a) => linksOf(dbOf(ctx as unknown as AnyCtx), "org_sigchain", "orgId", a.orgId, a.chainGen, a.fromSeq),
    }),
    /**
     * Appends a link to the org's chain. Defense in depth: the actor must have an admin role in Better Auth
     * (`org_init` and `recovery_reset`: `owner`), the link must be well-formed, of this org, at the next position
     * (CAS: `E2eeConflict { what: "head" }` when another append got there first), at most `limits.linkBody` bytes,
     * and pass the client verifier's own rules (`checkOrgLink`) over the server's state: signers the chain itself
     * authorizes, versions, epochs, roster and policy rules (`E2eeBadRequest { what: <reason> }`; see the module
     * comment). A `recovery_reset` needs a strict majority of the replaced generation's admins among its signers
     * (`E2eeForbidden { reason: "quorum" }`), or the install's `orgResetWithoutQuorum`: then the first append holds
     * it (`pendingUntil`, nothing stored in the chain) and the same link appended again after the window is taken.
     * A vetoed reset (`vetoed_resets`) is `E2eeForbidden { reason: "vetoed" }` for good. While a reset is held, a
     * chain admin of the current generation appending their OWN `add_member_key` signed by their own Master Identity
     * Key (not a re-admission) needs no Better Auth role (demoted or removed there, or pending revocation): that link
     * cancels the reset. Every other link keeps the role gate.
     * At most `limits.orgLinks` links per generation (`E2eeBadRequest { what: "links" }`), a link cancelling a held
     * reset included (a reset then a cancel, again and again, would otherwise grow the chain past it): at the cap, a
     * held reset is cancelled by `vetoReset` (the signed veto stores no link).
     */
    append: mutation({
      args: { orgId: v.string(), link: vLink, actor: vActor },
      returns: v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes(), pendingUntil: v.optional(v.number()) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const p = parseSigchainLink(a.link, "org");
        const genesis = p.seq === 1;
        const db = dbOf(c);
        const cur = orgStateOf(db, a.orgId);
        const pending = db
          .query("pending_resets")
          .withIndex("by_org", (q) => q.eq("orgId", a.orgId))
          .first();
        // A held reset is cancelled by the chain, not by Better Auth: a chain admin relaying a link signed by their own
        // key passes without a role (`checkOrgLink` below still verifies the signature and every rule).
        const relay = !genesis && pending !== null && cur !== null && p.entity === a.orgId && chainAdminRelay(c, a.actor, cur, p);
        if (!relay) requireActor(c, a.actor, a.orgId, genesis ? "owner" : "admin");
        if (p.entity !== a.orgId) throw badRequest("entity");
        const limits = limitsOf(c);
        if (p.body.length > limits.linkBody) throw badRequest("size");
        const e = p.event as OrgEvent;
        if ((e.type === "org_init" || e.type === "recovery_reset") && (e.orgId !== a.orgId || e.creatorUserId !== a.actor.userId)) throw badRequest("creator");
        if (e.type === "recovery_reset" && vetoedHash(db, a.orgId, p.hash)) throw forbidden("vetoed");
        checkPosition(p, headOf(db, "org_sigchain", "orgId", a.orgId));
        // The per-generation cap (DoS; with or without Key Transparency): a reset opens a new generation at seq 1.
        if (!genesis && cur && cur.seq >= limits.orgLinks) throw badRequest("links");
        const ref = { chainGen: p.chainGen, seq: p.seq, hash: p.hash };
        let next: Omit<OrgStateRow, "_id">;
        if (e.type === "org_init") {
          if (!linkSignedBy(p, [e.orgRootKey, e.creatorMasterKey])) throw badRequest("signature");
          next = genesisState(a.orgId, p, e);
        } else if (e.type === "recovery_reset") {
          if (!checkOrgReset(cur, p, e)) {
            const valve = configOf(c).orgResetWithoutQuorum;
            // With `config.kt`, also refused when the witness does not take such a reset (`kt/log.ts`).
            if (!valve || !Number.isSafeInteger(valve.delayMs) || valve.delayMs < E2EE_MIN_RESET_DELAY_MS || ktValveRefused(c, orgLogId(a.orgId))) throw forbidden("quorum");
            const same = pending !== null && constantTimeEqual(pending.hash as Bytes, p.hash);
            if (pending && !same) throw conflict("reset");
            if (!pending) {
              const notBefore = c.now + valve.delayMs;
              db.insert("pending_resets", { orgId: a.orgId, hash: p.hash, body: p.body, sigs: p.sigs, by: a.actor.userId, at: c.now, notBefore });
              return { ...ref, pendingUntil: notBefore };
            }
            if (c.now < (pending.notBefore as number)) return { ...ref, pendingUntil: pending.notBefore as number };
          }
          next = genesisState(a.orgId, p, e);
        } else {
          if (!cur) throw badRequest("signature");
          next = nextOrgState(db, cur, p);
        }
        // Any link taken (signed by a key the chain authorizes, or a reset) ends a pending reset.
        if (pending) db.delete(pending._id);
        db.insert("org_sigchain", { orgId: a.orgId, chainGen: p.chainGen, seq: p.seq, hash: p.hash, type: e.type, body: p.body, sigs: p.sigs, at: c.now, by: a.actor.userId });
        // The generation's checkpoint bound (B1 of the third review), against the roster the link applies to: a member
        // already in it adds nothing, a removed one coming back less its `removed` entry, an admin's key replaced by
        // one of the same suite nothing (the same size).
        const isMember = (userId: string) => {
          const r = cur ? memberRowOf(db, cur, userId) : null;
          return r !== null && r.removed !== true;
        };
        const isRemoved = (userId: string) => (cur ? memberRowOf(db, cur, userId)?.removed === true : false);
        const adminSuite = (userId: string) => cur?.admins.find((x) => x.userId === userId)?.suite;
        const ktBytes = genesis ? ktCheckpointGrowth(p) : cur?.ktBytes !== undefined ? cur.ktBytes + ktCheckpointGrowth(p, { isMember, isRemoved, adminSuite }) : undefined;
        if (ktBytes !== undefined) next = { ...next, ktBytes };
        const ktRefused = ktOnAppend(c, orgLogId(a.orgId), "org", a.orgId, p, ktBytes);
        if (ktRefused) throw badRequest(ktRefused);
        if (cur) db.replace(cur._id, next);
        else db.insert("org_state", next);
        applyOrgLink(c, a.orgId, p);
        return ref;
      },
    }),
    /**
     * Vetoes the org's pending reset (`orgResetWithoutQuorum`). With `veto` (`signResetVeto`): a signature of the root
     * key or of an admin's Master Identity Key of the chain's current generation over the held reset's hash, checked
     * against `org_state` (`verifyResetVeto`); no Better Auth role, no `actor` needed (the reset's author controls
     * those). Without it (`actor`): an admin in Better Auth who is also an admin of the chain. Either way the vetoed
     * hash is kept (`vetoed_resets`) and that reset link is refused for good. Returns whether there was one.
     * A veto that names another org, generation or reset, or that the chain does not authorize, is refused
     * (`E2eeBadRequest { what: <reason> }`).
     */
    vetoReset: mutation({
      args: { orgId: v.string(), actor: v.optional(vActor), veto: v.optional(v.object({ body: v.bytes(), sig: v.bytes() })) },
      returns: v.boolean(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        if (a.veto) {
          if (a.veto.body.length > limitsOf(c).linkBody) throw badRequest("size");
        } else {
          if (!a.actor) throw forbidden("identity");
          requireActor(c, a.actor, a.orgId, "admin");
        }
        const st = orgStateOf(db, a.orgId);
        if (!a.veto && (!st || !st.admins.some((x) => x.userId === a.actor!.userId))) throw forbidden("chain-admin");
        const pending = db
          .query("pending_resets")
          .withIndex("by_org", (q) => q.eq("orgId", a.orgId))
          .first();
        if (!pending) return false;
        if (a.veto) {
          if (!st) throw badRequest("signature");
          const root = sigKey(st.rootSuite, st.rootKey);
          try {
            verifyResetVeto({ rootKey: root, rootKeyId: keyIdOf(root), admins: adminsOf(st), suite: st.policy.suite as SignatureSuite }, a.veto, { orgId: a.orgId, chainGen: st.chainGen, resetHash: pending.hash as Bytes });
          } catch (x) {
            // `E2eeBadRequest { what: <reason> }`: `entity` (another org), `linkage` (another generation or reset),
            // `signature` (a key the chain does not authorize, or a bad signature), `suite`, `format`.
            if (!isOwnErrorCode(x, "E2eeSigchainInvalid")) throw x;
            const reason = (x as { data?: { reason?: string } }).data?.reason ?? "format";
            throw badRequest(reason === "unauthorized" ? "signature" : reason);
          }
        }
        if (!vetoedHash(db, a.orgId, pending.hash as Bytes)) db.insert("vetoed_resets", { orgId: a.orgId, hash: new Uint8Array(pending.hash as Bytes), at: c.now });
        db.delete(pending._id);
        return true;
      },
    }),
    /**
     * The server's own (UNTRUSTED) reading of the org: the head, the latest signed policy and every scope's current
     * epoch and public key in the current generation. For server-side flows that trust the server anyway
     * (zero-access sealing of inbound mail, §9.1); a client never takes the policy or a key from here.
     */
    state: query({
      args: { orgId: v.string() },
      returns: v.object({
        head: vHead,
        policy: v.nullable(vPolicy),
        scopes: v.array(v.object({ scope: v.string(), epoch: v.number(), kem: v.string(), publicKey: v.bytes(), corporate: v.boolean() })),
        pendingRevocations: v.number(),
        /** A reset held for the veto window (`orgResetWithoutQuorum`), or null. */
        pendingReset: v.nullable(v.object({ hash: v.bytes(), by: v.string(), at: v.number(), notBefore: v.number() })),
      }),
      handler: (ctx, a) => {
        const db = dbOf(ctx as unknown as AnyCtx);
        const h = headOf(db, "org_sigchain", "orgId", a.orgId);
        const gen = currentGen(db, a.orgId);
        const latest = new Map<string, Row>();
        if (gen !== null) for (const r of db.query("scopes").withIndex("by_scope", (q) => q.eq("orgId", a.orgId).eq("chainGen", gen)).collect()) latest.set(r.scope as string, r);
        const pending = db
          .query("pending_revocations")
          .withIndex("by_user", (q) => q.eq("orgId", a.orgId))
          .collect()
          .filter((r) => r.resolvedSeq === undefined).length;
        const reset = db
          .query("pending_resets")
          .withIndex("by_org", (q) => q.eq("orgId", a.orgId))
          .first();
        return {
          head: h ? { chainGen: h.chainGen as number, seq: h.seq as number, hash: h.hash as Bytes } : null,
          policy: serverPolicy(db, a.orgId) as never,
          scopes: [...latest.values()].map((r) => ({ scope: r.scope as string, epoch: r.epoch as number, kem: r.kem as string, publicKey: r.publicKey as Bytes, corporate: r.corporate as boolean })),
          pendingRevocations: pending,
          pendingReset: reset ? { hash: reset.hash as Bytes, by: reset.by as string, at: reset.at as number, notBefore: reset.notBefore as number } : null,
        };
      },
    }),
    /**
     * The reset held for the org's veto window (`orgResetWithoutQuorum`) with the generation it would replace, or
     * null: two rows read (the head and `pending_resets`), never the scopes nor the revocations `state` collects.
     */
    pendingReset: query({
      args: { orgId: v.string() },
      returns: v.nullable(v.object({ chainGen: v.number(), hash: v.bytes(), by: v.string(), at: v.number(), notBefore: v.number() })),
      handler: (ctx, a) => {
        const db = dbOf(ctx as unknown as AnyCtx);
        const h = headOf(db, "org_sigchain", "orgId", a.orgId);
        if (!h) return null;
        const reset = db
          .query("pending_resets")
          .withIndex("by_org", (q) => q.eq("orgId", a.orgId))
          .first();
        return reset ? { chainGen: h.chainGen as number, hash: reset.hash as Bytes, by: reset.by as string, at: reset.at as number, notBefore: reset.notBefore as number } : null;
      },
    }),
    /**
     * A scope's public key (current or given epoch) in the CURRENT generation, as the server read it from the chain:
     * zero-access sealing (§9.1). A scope a reset restarted resolves to its new epochs only.
     */
    scopePublicKey: query({
      args: { orgId: v.string(), scope: v.string(), epoch: v.optional(v.number()) },
      returns: v.nullable(v.object({ scope: v.string(), chainGen: v.number(), epoch: v.number(), kem: v.string(), publicKey: v.bytes() })),
      handler: (ctx, a) => {
        const db = dbOf(ctx as unknown as AnyCtx);
        const gen = currentGen(db, a.orgId);
        if (gen === null) return null;
        const row = db
          .query("scopes")
          .withIndex("by_scope", (q) => (a.epoch === undefined ? q.eq("orgId", a.orgId).eq("chainGen", gen).eq("scope", a.scope) : q.eq("orgId", a.orgId).eq("chainGen", gen).eq("scope", a.scope).eq("epoch", a.epoch)))
          .order("desc")
          .first();
        return row ? { scope: row.scope as string, chainGen: gen, epoch: row.epoch as number, kem: row.kem as string, publicKey: row.publicKey as Bytes } : null;
      },
    }),
  },

  keyboxes: {
    /**
     * Publishes keyboxes (admins of the CHAIN, not only of Better Auth: an admin the chain does not know cannot write
     * or replace a keybox). Each `(scope, epoch)` must have been announced in the current generation (a `scopes`
     * row); a keybox for the same `(recipient, scope, epoch)` is replaced. Each row names the generation it was
     * sealed in (`chainGen`): one of another generation than the current one (a batch sealed before an org reset) is
     * `E2eeConflict { what: "generation" }`, before any lookup, and replaces nothing (re-verify the chain, seal again).
     * The server cannot authenticate the wrap (its AAD names the generation); this only compares the declared one.
     * The wrapped bytes are opaque here.
     */
    publish: mutation({
      args: { orgId: v.string(), actor: vActor, boxes: v.array(v.object({ chainGen: v.number(), scope: v.string(), epoch: v.number(), recipient: v.string(), wrapped: v.bytes() })) },
      returns: v.number(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "admin");
        if (a.boxes.length > E2EE_COMPONENT_LIMITS.keyboxesPerPublish) throw badRequest("boxes");
        const db = dbOf(c);
        const st = orgStateOf(db, a.orgId);
        if (!st || !st.admins.some((x) => x.userId === a.actor.userId)) throw forbidden("chain-admin");
        const chainGen = st.chainGen;
        // Every row's generation first: a stale batch writes nothing, not a prefix.
        if (a.boxes.some((b) => b.chainGen !== chainGen)) throw conflict("generation");
        for (const b of a.boxes) {
          if (b.wrapped.length === 0 || b.wrapped.length > E2EE_COMPONENT_LIMITS.wrapped) throw badRequest("wrapped");
          if (!/^(user:.+|org:\d+|scope:.+:\d+|recovery)$/.test(b.recipient)) throw badRequest("recipient");
          const known = db
            .query("scopes")
            .withIndex("by_scope", (q) => q.eq("orgId", a.orgId).eq("chainGen", chainGen).eq("scope", b.scope).eq("epoch", b.epoch))
            .first();
          if (!known) throw badRequest("epoch");
          const cur = db
            .query("scope_keyboxes")
            .withIndex("by_recipient", (q) => q.eq("orgId", a.orgId).eq("chainGen", chainGen).eq("recipient", b.recipient).eq("scope", b.scope).eq("epoch", b.epoch))
            .first();
          const doc = { orgId: a.orgId, chainGen, scope: b.scope, epoch: b.epoch, recipient: b.recipient, wrapped: b.wrapped, by: a.actor.userId, at: c.now };
          if (cur) db.replace(cur._id, doc);
          else db.insert("scope_keyboxes", doc);
        }
        return a.boxes.length;
      },
    }),
    /**
     * Keyboxes for `recipients` in the current generation (or, with `chainGen`, an older one: the history a migration
     * runner opens after an org reset, PR 7), one page at a time (`after`: the `next` of the previous
     * page; null at the end). Each box and the cursor carry that generation: a cursor issued in another generation
     * (an org reset between two pages) is `E2eeConflict { what: "generation" }`, so a continuation never reads the new
     * generation from the old position and reports a partial result as complete; start again without `after`. `user:<id>`: only that user; `recovery`: only admins; `org:` / `scope:` boxes
     * (wrapped under another Scope Key): any member. A member Better Auth removed is no longer served (pending
     * revocation), before any admin signs `remove_member`.
     */
    forRecipients: query({
      args: { orgId: v.string(), actor: vActor, recipients: v.array(v.string()), scope: v.optional(v.string()), after: v.optional(vKeyboxCursor), chainGen: v.optional(v.number()) },
      returns: v.object({ boxes: v.array(vKeyboxRow), next: v.nullable(vKeyboxCursor) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "member");
        const admin = rolesOf(a.actor.role).some((r) => adminRolesOf(c).includes(r));
        // Each recipient once: the cursor names a recipient, so a repeated one would send the pages in a loop.
        if (a.recipients.length > E2EE_COMPONENT_LIMITS.recipientsPerQuery || new Set(a.recipients).size !== a.recipients.length) throw badRequest("recipients");
        for (const recipient of a.recipients) {
          if (recipient.startsWith("user:") && recipient !== `user:${a.actor.userId}`) throw forbidden("recipient");
          if (recipient === "recovery" && !admin) throw forbidden("role");
        }
        const db = dbOf(c);
        const current = currentGen(db, a.orgId);
        // An older generation's boxes on request (PR 7, issue #195): what a migration runner opens history with after
        // an org reset. Same recipient rules; a generation after the current one does not exist.
        if (a.chainGen !== undefined && (!Number.isSafeInteger(a.chainGen) || a.chainGen < 1 || current === null || a.chainGen > current)) throw badRequest("generation");
        const gen = a.chainGen ?? current;
        if (gen === null) {
          if (a.after) throw conflict("generation");
          return { boxes: [], next: null };
        }
        if (a.after && a.after.chainGen !== gen) throw conflict("generation");
        const start = a.after ? a.recipients.indexOf(a.after.recipient) : 0;
        if (start < 0) throw badRequest("after");
        const limit = E2EE_COMPONENT_LIMITS.keyboxesPerPage;
        const out: { chainGen: number; scope: string; epoch: number; recipient: string; wrapped: Bytes }[] = [];
        for (let i = start; i < a.recipients.length; i++) {
          const recipient = a.recipients[i]!;
          // One extra row tells whether the page ends here.
          const rows = keyboxPage(db, a.orgId, gen, recipient, a.scope, i === start ? a.after : undefined, limit + 1 - out.length);
          for (const r of rows) {
            if (out.length === limit) {
              // `r` is the overflow row, read only to know the page is full. The cursor is the last row SENT, and
              // the next page reads strictly after it (`gt`), so it starts exactly at `r` (nothing skipped or repeated).
              const last = out[out.length - 1]!;
              return { boxes: out, next: { chainGen: gen, recipient: last.recipient, scope: last.scope, epoch: last.epoch } };
            }
            out.push({ chainGen: gen, scope: r.scope as string, epoch: r.epoch as number, recipient, wrapped: r.wrapped as Bytes });
          }
        }
        return { boxes: out, next: null };
      },
    }),
  },

  grants: {
    /**
     * Stores a grant (1 row). CAS on the item's `kc`: the app's helper reads the item's current `_e2ee.kc` in the
     * same transaction and passes it as `currentKc`; a grant made for another envelope version is
     * `E2eeConflict { what: "kc" }` (the client re-reads, unwraps the current DEK and wraps again). The grantor must
     * be the actor; the format is checked (the signature is the recipient's to verify). An item holds at most
     * `grantsPerItem` rows (`E2eeBadRequest { what: "grants" }` beyond). Bumps the item's `grantsVersion`, which a
     * `rekey` (PR 7) compares.
     */
    create: mutation({
      args: { orgId: v.string(), actor: vActor, grant: v.object({ body: v.bytes(), sig: v.bytes() }), currentKc: v.bytes() },
      returns: v.object({ gid: v.string(), grantsVersion: v.number() }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "member");
        if (a.grant.body.length > E2EE_COMPONENT_LIMITS.grantBody) throw badRequest("grant");
        const g = parseGrant(a.grant as SignedGrant);
        if (g.org !== a.orgId) throw badRequest("org");
        if (g.grantor.userId !== a.actor.userId) throw forbidden("grantor");
        if (a.currentKc.length !== g.kc.length || !constantTimeEqual(a.currentKc, g.kc)) throw conflict("kc");
        const db = dbOf(c);
        if (db.query("e2ee_grants").withIndex("by_gid", (q) => q.eq("gid", g.gid)).first()) throw conflict("gid");
        if (itemRows(db, a.orgId, g.item).length >= E2EE_COMPONENT_LIMITS.grantsPerItem) throw badRequest("grants");
        const grantsVersion = grantsVersionOf(db, a.orgId, g.item) + 1;
        db.insert("e2ee_grants", {
          orgId: a.orgId,
          gid: g.gid,
          itemShard: g.item.shard,
          itemTable: g.item.table,
          itemId: g.item.docId,
          kc: g.kc,
          target: grantTargetKey(g.target),
          grantor: g.grantor.userId,
          body: new Uint8Array(a.grant.body),
          sig: new Uint8Array(a.grant.sig),
          grantsVersion,
          createdAt: c.now,
          ...(g.expiresAt !== undefined ? { expiresAt: g.expiresAt } : {}),
          ...(g.maxAccesses !== undefined ? { maxAccesses: g.maxAccesses } : {}),
          accesses: 0,
        });
        return { gid: g.gid, grantsVersion };
      },
    }),
    /**
     * The item's served grants (not revoked, not expired, with accesses left; never a link: a link is fetched only
     * through `openLink`, which counts the access) and its `grantsVersion`, read on its own.
     */
    forItem: query({
      args: { orgId: v.string(), item: vItem, target: v.optional(v.string()) },
      returns: v.object({ grantsVersion: v.number(), grants: v.array(vGrantRow) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        const grants = itemRows(db, a.orgId, a.item)
          .filter((r) => !isLinkTarget(r.target) && servable(r, c.now) === null && (a.target === undefined || r.target === a.target))
          .map(publicGrant);
        return { grantsVersion: grantsVersionOf(db, a.orgId, a.item), grants: grants as never };
      },
    }),
    /**
     * The item's served grants to ONE signed-in user, whatever their membership: the read path of an inter-org
     * recipient (who is no member of this org). Only rows targeting `user:<userId>`; nothing else of the org.
     */
    forUserOnItem: query({
      args: { orgId: v.string(), userId: v.string(), item: vItem },
      returns: v.array(vGrantRow),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const me = c.auth.getUserIdentity();
        if (!me || me.subject !== a.userId) throw forbidden("identity");
        if (pendingRevocation(c, a.orgId, a.userId)) throw forbidden("revoked");
        return itemRows(dbOf(c), a.orgId, a.item)
          .filter((r) => r.target === `user:${a.userId}` && servable(r, c.now) === null)
          .map(publicGrant) as never;
      },
    }),
    /**
     * Served grants to a target (`user:<me>`: only that user; `scope:` / `org:` targets: members), one page at a time:
     * `after` is the previous page's `next` (a `gid`), null at the end. Rows the server no longer serves are skipped
     * without ending the page early, so none hides a later grant.
     */
    forTarget: query({
      args: { orgId: v.string(), actor: vActor, target: v.string(), after: v.optional(v.string()) },
      returns: v.object({ grants: v.array(vGrantRow), next: v.nullable(v.string()) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "member");
        if (a.target.startsWith("user:") && a.target !== `user:${a.actor.userId}`) throw forbidden("target");
        if (isLinkTarget(a.target)) throw forbidden("target");
        const limit = E2EE_COMPONENT_LIMITS.grantsPerPage;
        const rows = dbOf(c)
          .query("e2ee_grants")
          .withIndex("by_target", (q) => (a.after === undefined ? q.eq("orgId", a.orgId).eq("target", a.target) : q.eq("orgId", a.orgId).eq("target", a.target).gt("gid", a.after)))
          .take(limit + 1);
        const page = rows.slice(0, limit);
        const next = rows.length > limit ? (page[page.length - 1]!.gid as string) : null;
        return { grants: page.filter((r) => servable(r, c.now) === null).map(publicGrant) as never, next };
      },
    }),
    /** The item's current `grantsVersion` (0 without grants). */
    version: query({
      args: { orgId: v.string(), item: vItem },
      returns: v.number(),
      handler: (ctx, a) => grantsVersionOf(dbOf(ctx as unknown as AnyCtx), a.orgId, a.item),
    }),
    /**
     * Revokes a grant (its grantor or an admin): `revokedAt` set, the server stops serving it at once, and the item's
     * `grantsVersion` goes up. The row stays (a tombstone keeps the version monotonic). Revoking an already revoked
     * grant writes nothing and returns the item's current version. This is server policy: whoever fetched the grant
     * before keeps the DEK; retroactive revocation is a `rekey` of the item (PR 7).
     */
    revoke: mutation({
      args: { orgId: v.string(), actor: vActor, gid: v.string() },
      returns: v.number(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        const r = db.query("e2ee_grants").withIndex("by_gid", (q) => q.eq("gid", a.gid)).first();
        if (!r || r.orgId !== a.orgId) throw unavailable("missing");
        requireActor(c, a.actor, a.orgId, r.grantor === a.actor.userId ? "member" : "admin");
        const item = { shard: r.itemShard as string, table: r.itemTable as string, docId: r.itemId as string };
        const current = grantsVersionOf(db, a.orgId, item);
        if (r.revokedAt !== undefined) return current;
        db.patch(r._id, { revokedAt: c.now, grantsVersion: current + 1 });
        return current + 1;
      },
    }),
    /**
     * The grants half of a `rekey` (PR 7, docs/design/e2ee.md §5.2), in the SAME mutation as the item's new envelope
     * (the app's helper writes the envelope next). CAS on what the runner read: the item's `kc` (`readKc` against the
     * `currentKc` the helper reads from the document in this transaction) AND its `grantsVersion`
     * (`E2eeConflict { what: "kc" | "grants" }`: re-read, re-decrypt, re-encapsulate). Then, at `grantsVersion + 1`:
     * - every row in `replace` (same `gid`, same target, the new `kc`, signed by the actor) takes the new DEK;
     * - every `#k=` link row is revoked (its key never reaches the server nor the runner: the owner issues a new link);
     * - every other row (a target that lost access, a revoked or expired grant, an older tombstone) is deleted,
     *   except one kept as a tombstone at the new version when nothing else carries it, so the item's version (the
     *   max over its rows) never goes back to a value already read.
     * Only an admin (Better Auth and the chain) rekeys. Returns the new `grantsVersion`.
     */
    rekey: mutation({
      args: {
        orgId: v.string(),
        actor: vActor,
        item: vItem,
        readKc: v.bytes(),
        currentKc: v.bytes(),
        readGrantsVersion: v.number(),
        newKc: v.bytes(),
        replace: v.array(v.object({ body: v.bytes(), sig: v.bytes() })),
      },
      returns: v.number(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "admin");
        const db = dbOf(c);
        const st = orgStateOf(db, a.orgId);
        if (!st || !st.admins.some((x) => x.userId === a.actor.userId)) throw forbidden("chain-admin");
        if (a.readKc.length !== a.currentKc.length || !constantTimeEqual(a.readKc, a.currentKc)) throw conflict("kc");
        const version = grantsVersionOf(db, a.orgId, a.item);
        if (version !== a.readGrantsVersion) throw conflict("grants");
        if (a.replace.length > E2EE_COMPONENT_LIMITS.rekeyGrants) throw badRequest("grants");
        const next = version + 1;
        const rows = itemRows(db, a.orgId, a.item);
        const byGid = new Map(rows.map((r) => [r.gid as string, r]));
        const replaced = new Set<string>();
        for (const x of a.replace) {
          if (x.body.length > E2EE_COMPONENT_LIMITS.grantBody) throw badRequest("grant");
          const g = parseGrant(x as SignedGrant);
          const row = byGid.get(g.gid);
          // Only a grant the item still has and serves: a revoked, expired or link row is never brought back.
          if (!row || replaced.has(g.gid) || isLinkTarget(row.target) || servable(row, c.now) !== null) throw badRequest("grant");
          if (g.org !== a.orgId || g.item.shard !== a.item.shard || g.item.table !== a.item.table || g.item.docId !== a.item.docId) throw badRequest("item");
          // The same target, or the same scope at a later or the current epoch of the chain (a scope grant follows its
          // scope's rotation, and its reset).
          const target = grantTargetKey(g.target);
          if (target !== row.target && !(g.target.kind === "scope" && scopeEpochMove(db, a.orgId, st.chainGen, row.target as string, g.target))) throw badRequest("target");
          if (g.grantor.userId !== a.actor.userId) throw forbidden("grantor");
          if (g.kc.length !== a.newKc.length || !constantTimeEqual(g.kc, a.newKc)) throw badRequest("kc");
          replaced.add(g.gid);
          db.patch(row._id, { kc: new Uint8Array(a.newKc), body: new Uint8Array(x.body), sig: new Uint8Array(x.sig), grantor: a.actor.userId, target, grantsVersion: next });
        }
        // A `#k=` link is gone like any row that is not kept (its key never reached the runner: the owner issues a new
        // one), so it frees its slot of `grantsPerItem`; a deleted link is unavailable to `openLink` (`missing`).
        let carried = replaced.size > 0;
        for (const r of rows) {
          if (replaced.has(r.gid as string)) continue;
          if (!carried) {
            // The tombstone: revoked, at the new version (the item's version is the max over its rows).
            db.patch(r._id, { revokedAt: (r.revokedAt as number | undefined) ?? c.now, grantsVersion: next });
            carried = true;
          } else db.delete(r._id);
        }
        return carried ? next : version;
      },
    }),
    /**
     * A link's grant, for whoever holds the URL (anonymous). Refused when revoked, expired or out of accesses; with
     * `maxAccesses`, each call counts one access (one row write). The key is in the URL fragment: never here.
     * `maxAccesses` and `expiresAt` are server policy (and the client's clock): they bound who fetches the grant
     * from now on, not who already has it.
     */
    openLink: mutation({
      args: { orgId: v.string(), gid: v.string(), shard: v.string() },
      returns: v.object({ body: v.bytes(), sig: v.bytes(), item: vItem, accesses: v.number(), maxAccesses: v.optional(v.number()), expiresAt: v.optional(v.number()) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        const r = db.query("e2ee_grants").withIndex("by_gid", (q) => q.eq("gid", a.gid)).first();
        if (!r || r.orgId !== a.orgId || r.target !== `link:${a.gid}`) throw unavailable("missing");
        // Before counting: a link to an item of another shard is not served here (and spends no access).
        if (r.itemShard !== a.shard) throw unavailable("shard");
        const why = servable(r, c.now);
        if (why) throw unavailable(why);
        const accesses = (r.accesses as number) + (r.maxAccesses !== undefined ? 1 : 0);
        if (r.maxAccesses !== undefined) db.patch(r._id, { accesses });
        return {
          body: r.body as Bytes,
          sig: r.sig as Bytes,
          item: { shard: r.itemShard as string, table: r.itemTable as string, docId: r.itemId as string },
          accesses,
          ...(r.maxAccesses !== undefined ? { maxAccesses: r.maxAccesses as number } : {}),
          ...(r.expiresAt !== undefined ? { expiresAt: r.expiresAt as number } : {}),
        };
      },
    }),
  },

  ...rekeyAndMigrationFunctions(),

  revocations: {
    /**
     * Better Auth changed a membership (`e2eeAuthTriggers` on the `auth:member` replica). `removed`: from now on the
     * server serves them no keybox and no grant of the org, and admins see a pending revocation to sign
     * (`remove_member`, then `rotate_*_epoch` with keyboxes only for active members: forward revocation). `role`: the
     * component decides with ITS admin roles (the install's `adminRoles`) whether that was a demotion (an admin lost
     * the role: a pending `remove_admin`). `added` clears a pending removal.
     */
    memberChanged: mutation({
      args: { orgId: v.string(), userId: v.string(), change: v.union(v.literal("removed"), v.literal("demoted"), v.literal("added"), v.literal("role")), fromRole: v.optional(v.string()), toRole: v.optional(v.string()) },
      returns: v.null(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        let change: "removed" | "demoted" | "added" = a.change === "role" ? "added" : a.change;
        if (a.change === "role") {
          const admins = adminRolesOf(c);
          if (!(hasRole(a.fromRole, admins) && !hasRole(a.toRole, admins))) return null;
          change = "demoted";
        }
        const cur = db
          .query("pending_revocations")
          .withIndex("by_user", (q) => q.eq("orgId", a.orgId).eq("userId", a.userId))
          .first();
        if (change === "added") {
          if (cur && cur.reason === "removed") db.delete(cur._id);
          return null;
        }
        if (cur && cur.reason === "removed" && change === "demoted") return null;
        // A demotion is work only for an admin of the chain (a signed `remove_admin` resolves it); anyone else holds
        // no chain authority to revoke.
        if (change === "demoted" && !orgStateOf(db, a.orgId)?.admins.some((x) => x.userId === a.userId)) return null;
        const doc = { orgId: a.orgId, userId: a.userId, reason: change, at: c.now };
        if (cur) db.replace(cur._id, doc);
        else db.insert("pending_revocations", doc);
        return null;
      },
    }),
    /** Revocations admins still have to sign (not yet resolved by a `remove_member` / `remove_admin` link). */
    pending: query({
      args: { orgId: v.string() },
      returns: v.array(v.object({ userId: v.string(), reason: v.string(), at: v.number() })),
      handler: (ctx, a) =>
        dbOf(ctx as unknown as AnyCtx)
          .query("pending_revocations")
          .withIndex("by_user", (q) => q.eq("orgId", a.orgId))
          .collect()
          .filter((r) => r.resolvedSeq === undefined)
          .map((r) => ({ userId: r.userId as string, reason: r.reason as string, at: r.at as number })),
    }),
  },

  /** Key Transparency (`kt/log.ts`): batches, proofs, submissions to the witness. */
  kt: ktFunctions,

  /** `directoryMode: "replicated"`: call from `global:main` (writes elsewhere fail with `ReadOnlyTable`). */
  directory: directoryModule(REPLICATED_DIR),
  /** `directoryMode: "sharded"`: call from the app's function in `e2ee_dir:<userId>`. */
  shardedDirectory: directoryModule(SHARDED_DIR),

  /** The caller's own vault slots (PR 4), in the directory's shard (see `vault-server.ts`). */
  vault: {
    slots: query({
      args: { userId: v.string() },
      returns: v.array(vVaultSlot),
      handler: (ctx, a) => vaultSlots(ctx as unknown as AnyCtx, a.userId, VAULT_ERRORS),
    }),
    put: mutation({
      args: { userId: v.string(), slots: v.array(v.object({ slot: v.string(), kind: v.string(), data: v.bytes() })), replace: v.optional(v.boolean()) },
      returns: v.number(),
      handler: (ctx, a) => putVaultSlots(ctx as unknown as AnyCtx, a.userId, a.slots, a.replace === true, VAULT_ERRORS),
    }),
    remove: mutation({
      args: { userId: v.string(), slots: v.array(v.string()) },
      returns: v.number(),
      handler: (ctx, a) => removeVaultSlots(ctx as unknown as AnyCtx, a.userId, a.slots, VAULT_ERRORS),
    }),
  },
};

/** The dashboard screen's read-only queries (PR 8, `dashboard.ts`): never a key, the server's own reading only. */
const dashboardFunctions = {
  overview: internalQuery({ args: {}, handler: (ctx) => dash.overview(ctx) }),
  chains: internalQuery({ args: {}, handler: (ctx) => dash.chains(ctx) }),
  scopes: internalQuery({ args: {}, handler: (ctx) => dash.scopes(ctx) }),
  directory: internalQuery({ args: {}, handler: (ctx) => dash.directory(ctx) }),
  revocations: internalQuery({ args: {}, handler: (ctx) => dash.revocations(ctx) }),
  kt: internalQuery({ args: {}, handler: (ctx) => dash.kt(ctx) }),
  ktBlocked: internalQuery({ args: {}, handler: (ctx) => dash.ktBlocked(ctx) }),
  /** Row action of the blocked entities table (`kt.unblock` for that entity, CAS on the hold shown). */
  ktUnblock: internalMutation({
    args: { logId: v.string(), chain: v.union(v.literal("user"), v.literal("org")), entity: v.string(), expectedChainGen: v.optional(v.number()), expectedSeq: v.optional(v.number()) },
    returns: v.number(),
    handler: (ctx, a) => ktUnblockRows(ctx as unknown as Parameters<typeof ktUnblockRows>[0], a).unblocked,
  }),
  migrations: internalQuery({ args: {}, handler: (ctx) => dash.migrations(ctx) }),
  /** Row action of the jobs table (destructive): `migrations.pause` by job name (running → paused). */
  pauseMigration: internalMutation({
    args: { name: v.string() },
    returns: v.boolean(),
    handler: (ctx, a) => transition(ctx as unknown as AnyCtx, a.name, ["running"], "paused"),
  }),
  /** Row action of the jobs table (destructive): `migrations.cancel` by job name (running or paused → canceled). */
  cancelMigration: internalMutation({
    args: { name: v.string() },
    returns: v.boolean(),
    handler: (ctx, a) => transition(ctx as unknown as AnyCtx, a.name, ["running", "paused"], "canceled"),
  }),
};

export { e2eeDashboardSpec, e2eeMigrationsDashboard, e2eeMigrationsTab, type E2eeDashboardFns, type E2eeMigrationAction, type E2eeMigrationsDashboardFns } from "./dashboard.ts";

export const e2eeComponent = defineComponent({
  name: "e2ee",
  schema,
  config: configValidator,
  functions: { ...functions, dashboard: dashboardFunctions },
  dashboard: dash.e2eeDashboardSpec(dashboardFunctions, {
    migrationActions: [
      { id: "pause", label: "Pause", fn: dashboardFunctions.pauseMigration, destructive: true, description: "Running → paused: the step in flight writes nothing. Resume with `ember e2ee migrate` (or the app's screen)." },
      { id: "cancel", label: "Cancel", fn: dashboardFunctions.cancelMigration, destructive: true, description: "Running or paused → canceled: the job stops where it is (resumable)." },
    ],
    ktUnblock: dashboardFunctions.ktUnblock,
  }),
});

// ------------------------------------------------------------------------------------------------ helper

type Ref<T extends "query" | "mutation" | "action"> = FunctionReference<T, "public">;
type DirectoryApi = { append: Ref<"mutation">; links: Ref<"query">; user: Ref<"query">; devices: Ref<"query"> };

/** What `components.<name>` of the e2ee component looks like (structural: any install name works). */
export interface E2eeComponentApi {
  org: { head: Ref<"query">; links: Ref<"query">; append: Ref<"mutation">; vetoReset: Ref<"mutation">; state: Ref<"query">; pendingReset: Ref<"query">; scopePublicKey: Ref<"query"> };
  keyboxes: { publish: Ref<"mutation">; forRecipients: Ref<"query"> };
  grants: { create: Ref<"mutation">; forItem: Ref<"query">; forUserOnItem: Ref<"query">; forTarget: Ref<"query">; version: Ref<"query">; revoke: Ref<"mutation">; rekey: Ref<"mutation">; openLink: Ref<"mutation"> };
  migrations: { begin: Ref<"mutation">; status: Ref<"query">; list: Ref<"query">; pause: Ref<"mutation">; resume: Ref<"mutation">; cancel: Ref<"mutation">; checkpoint: Ref<"mutation"> };
  legacy: { record: Ref<"mutation">; imports: Ref<"query">; proofs: Ref<"query"> };
  revocations: { memberChanged: Ref<"mutation">; pending: Ref<"query"> };
  kt: { publish: Ref<"mutation">; sth: Ref<"query">; proof: Ref<"query">; consistency: Ref<"query">; submission: Ref<"query">; status: Ref<"query">; unblock: Ref<"mutation">; relayed: Ref<"mutation">; submit: Ref<"action">; confirmCreator: Ref<"action">; creatorConfirmed: Ref<"mutation"> };
  directory: DirectoryApi;
  shardedDirectory: DirectoryApi;
  vault: { slots: Ref<"query">; put: Ref<"mutation">; remove: Ref<"mutation"> };
}

export type E2eeOptions = {
  /** Must match the install's `directoryMode` (default `replicated`). */
  directoryMode?: "replicated" | "sharded";
  /** Better Auth roles allowed to administer (default owner, admin). Keep in sync with the install config. */
  adminRoles?: readonly string[];
  /** The org of the current shard (default: its `auth:organization` replica row, which must be the only one). */
  orgId?: (ctx: { db: unknown }) => string | null;
  /** A user's role in that org (default: the shard's `auth:member` replica). */
  role?: (ctx: { db: unknown }, userId: string) => string | null;
  /**
   * The shard an org's items live in (default `org:<orgId>`, where Better Auth replicates the org). A grant whose
   * item names another shard is refused before it is stored or served.
   */
  shard?: (orgId: string) => string;
  /**
   * The app's check that the signed-in user re-authenticated recently (a fresh sign-in, a second factor). Required
   * for a user's own `recovery_reset` (with the install's `allowUserRecoveryReset`): without it, or when it returns
   * false, the reset is refused. Until PR 9 checks the identity provider's assertion, this is the only gate.
   */
  recentAuth?: (ctx: HelperCtx) => boolean;
};

type HelperCtx = { db: unknown; auth: { getUserIdentity(): { subject: string } | null }; runQuery(fn: unknown, args?: unknown): unknown };
type HelperWriteCtx = HelperCtx & { runMutation(fn: unknown, args?: unknown): unknown };
type AppDb = { get(id: string): Record<string, unknown> | null; normalizeId(table: string, id: string): string | null };

/** A link, keybox or grant as a client sends it (bytes). */
export type E2eeKeyboxInput = { chainGen: number; scope: string; epoch: number; recipient: string; wrapped: Uint8Array };
/** A `myKeyboxes` cursor: the generation it was issued in and the last box sent. */
export type E2eeKeyboxCursor = { chainGen: number; recipient: string; scope: string; epoch: number };
export type E2eeGrantRow = { gid: string; target: string; grantor: string; body: Bytes; sig: Bytes; grantsVersion: number; createdAt: number; expiresAt?: number; maxAccesses?: number; accesses: number };
export type E2eeHead = { chainGen: number; seq: number; hash: Bytes };
/** One page of a chain (`next`: the seq to ask for next, null at the head). */
export type E2eeLinksPage = { chainGen: number; links: SignedLink[]; next: number | null };

/**
 * Typed helper over an installed `e2eeComponent`, for the app's own functions (clients never call component
 * functions directly). It resolves the org from the shard (Better Auth's replica), the caller and their role, reads
 * the item a grant is for in the same transaction (the `kc` CAS), and routes the directory by `directoryMode`.
 * Always pass the component the `actor` this helper builds: never one a client sent (see the component's comment).
 *
 *   const e2ee = new E2ee(components.e2ee);
 *   export const appendOrgLink = mutation({ shard: { org: fromAuth("org") }, args: { link: vLink },
 *     handler: (ctx, a) => e2ee.appendOrgLink(ctx, a.link) });
 */
export class E2ee {
  readonly admins: readonly string[];
  constructor(
    readonly component: E2eeComponentApi,
    readonly options: E2eeOptions = {},
  ) {
    this.admins = options.adminRoles ?? DEFAULT_ADMIN_ROLES;
  }

  /** The org of the shard the function runs in (`E2eeForbidden { reason: "org" }` when there is none). */
  orgId(ctx: { db: unknown }): string {
    const id = (this.options.orgId ?? betterAuthOrgId)(ctx);
    if (!id) throw forbidden("org");
    return id;
  }

  /** The shard the org's items live in (`options.shard`, default `org:<orgId>`). */
  shardOf(orgId: string): string {
    return this.options.shard ? this.options.shard(orgId) : `org:${orgId}`;
  }

  /** The signed-in caller and their Better Auth role in this org (`E2eeForbidden` when signed out or not a member). */
  actor(ctx: HelperCtx): { orgId: string; actor: Actor } {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    const orgId = this.orgId(ctx);
    // A chain names its user / org by id, within `MAX_ID_BYTES` (a custom Better Auth id generator beyond it).
    if (!idFits(me.subject) || !idFits(orgId)) throw badRequest("id");
    const role = (this.options.role ?? betterAuthRole)(ctx, me.subject);
    if (!role) throw forbidden("member");
    return { orgId, actor: { userId: me.subject, role } };
  }

  /** Whether the caller is an admin of this org in Better Auth. */
  isAdmin(ctx: HelperCtx): boolean {
    return rolesOf(this.actor(ctx).actor.role).some((r) => this.admins.includes(r));
  }

  // ---- epochs (PR 6)

  /**
   * The epoch guard (`epochTriggers` installs it): refuses, in the write's own transaction, an envelope sealed under an
   * epoch older than its scope's current one in the org's chain (`E2eeStaleEpoch { scope, epoch, current }`, 409): a
   * mutation sealed offline (or restored after a restart) before a rotation, or a member removed since who kept the
   * old key. Checked on insert and on every update whose `_e2ee` is not BYTE-IDENTICAL to the stored one (any field:
   * `ct`, `wk`, `iv`, `kc`, `files`...): only an update that leaves the envelope exactly as it is (a patch of clear
   * metadata, `folder`, `readAt`, of a document sealed before the rotation) passes unchecked. A holder of the old
   * epoch's key who rewrites the payload under the same DEK and IV, and wraps it again, writes another envelope: checked,
   * refused. A `user:<id>` scope (no epochs in the org chain) is NOT checked: such a table has no guard against a
   * superseded key (its only holder is the user). Any other scope the org's chain does not publish (another org's
   * `org:<id>`, a scope never created, an org with no chain yet) is refused (`E2eeBadRequest { what: "scope" }`): every
   * scope a member can seal under has its epoch 1 in the chain before its first write (`org_init`, `create_scope`),
   * so only an envelope that names no scope of this org lands there. A shard with no org (`orgId(ctx)` finds none)
   * refuses (`E2eeForbidden { org }`).
   */
  epochGuard(): E2eeEpochTrigger {
    const check = ((ctx, change) => {
      const env = change.newDoc?._e2ee as { scope?: unknown; epoch?: unknown } | undefined | null;
      if (!env) return;
      const old = change.oldDoc?._e2ee;
      // The SAME envelope, byte for byte (a metadata patch): sealed when its epoch was current, or refused then.
      if (old && sameEnvelope(old, env)) return;
      // Not an envelope the guard can check (no scope, no numeric epoch): refused, never let through unchecked (an
      // `.e2ee()` table's validator refuses it first; a table guarded by name may not have one).
      if (typeof env.scope !== "string" || typeof env.epoch !== "number") throw badRequest("envelope");
      // A user's own scope: no epochs in any org chain (and a `user:<id>` shard has no org to ask).
      if (env.scope.startsWith("user:")) return;
      const cur = ctx.runQuery(this.component.org.scopePublicKey, { orgId: this.orgId(ctx), scope: env.scope }) as { epoch: number } | null;
      if (!cur) throw badRequest("scope");
      if (env.epoch < cur.epoch) throw staleEpoch(env.scope, env.epoch, cur.epoch);
    }) as E2eeEpochTrigger;
    Object.defineProperty(check, EPOCH_GUARD, { value: true });
    return check;
  }

  /**
   * Triggers for `defineTriggers` with the epoch guard (`epochGuard`) FIRST on each table, merged with the app's own
   * (`existing`: one trigger or a list per table, run after the guard):
   *
   *   export default defineTriggers(e2ee.epochTriggers(schema, { messages: onMessage, ...e2eeAuthTriggers(c.e2ee) }));
   *
   * `tables`: the schema (every `.e2ee()` table, the default to use) or a list of table names. Never spread it next to
   * other triggers (`{ ...a, ...e2ee.epochTriggers(...) }`): a key of one replaces the other's, and a table whose guard
   * is replaced ACCEPTS stale-epoch writes. `ember codegen` warns about an `.e2ee()` table (not `user`-scoped) without
   * the guard.
   */
  epochTriggers<const T extends string, const X extends Record<string, unknown> = Record<never, never>>(
    tables: readonly T[] | E2eeSchemaLike,
    existing?: X,
  ): { [K in T | keyof X]: readonly E2eeEpochTrigger[] } {
    const names = Array.isArray(tables) ? [...(tables as readonly T[])] : e2eeTablesOf(tables as E2eeSchemaLike);
    const guard = this.epochGuard();
    // Own keys only (a table named `constructor` or `toString` is not Object.prototype's).
    const out = Object.create(null) as Record<string, E2eeEpochTrigger[]>;
    for (const [t, x] of Object.entries(existing ?? {})) {
      if (x === undefined) continue;
      out[t] = (Array.isArray(x) ? [...x] : [x]) as E2eeEpochTrigger[];
    }
    for (const t of names) out[t] = [guard, ...(out[t] ?? []).filter((f) => f !== guard)];
    return out as { [K in T | keyof X]: readonly E2eeEpochTrigger[] };
  }

  // ---- org sigchain

  /**
   * Appends a link to this org's chain (admins; `org_init` / `recovery_reset`: owners). `pendingUntil`: a reset without
   * quorum held for the install's veto window (`orgResetWithoutQuorum`); append the same link again after it.
   */
  appendOrgLink(ctx: HelperWriteCtx, link: SignedLink): E2eeHead & { pendingUntil?: number } {
    // A caller Better Auth no longer lists still reaches the component: while a reset is held, a chain admin's own
    // signed link cancels it without any role (the component decides; every other case still needs the role).
    const { orgId, actor } = this.signedInActor(ctx);
    return ctx.runMutation(this.component.org.append, { orgId, link, actor }) as E2eeHead & { pendingUntil?: number };
  }

  /**
   * Vetoes this org's pending reset. With `veto` (`signResetVeto` over `orgPendingReset(ctx).hash`, signed by the root
   * key or a chain admin's Master Identity Key): no Better Auth role involved, so an admin the reset's author demoted
   * or removed there still vetoes. Without it: an admin of Better Auth and of the chain. The vetoed reset is refused
   * for good. Returns whether there was one.
   */
  vetoOrgReset(ctx: HelperWriteCtx, veto?: SignedResetVeto): boolean {
    if (veto !== undefined) return ctx.runMutation(this.component.org.vetoReset, { orgId: this.orgId(ctx), veto: { body: veto.body, sig: veto.sig } }) as boolean;
    const { orgId, actor } = this.actor(ctx);
    return ctx.runMutation(this.component.org.vetoReset, { orgId, actor }) as boolean;
  }

  /**
   * The reset held for this org's veto window, or null, with the generation it would replace: what a chain admin
   * signs a veto over (`signResetVeto({ orgId, chainGen, resetHash: hash, ... })`). Signed-in callers only, no Better
   * Auth role (a demoted chain admin must be able to read it); the hash is no secret.
   */
  orgPendingReset(ctx: HelperCtx): { orgId: string; chainGen: number; hash: Bytes; by: string; at: number; notBefore: number } | null {
    if (!ctx.auth.getUserIdentity()) throw forbidden("identity");
    const orgId = this.orgId(ctx);
    // The head and the held reset only (`org.pendingReset`): a large org's scopes and revocations are never read here.
    const p = ctx.runQuery(this.component.org.pendingReset, { orgId }) as { chainGen: number; hash: Bytes; by: string; at: number; notBefore: number } | null;
    return p ? { orgId, ...p } : null;
  }

  /** The signed-in caller with their Better Auth role in this org, `""` when they have none (the component decides). */
  private signedInActor(ctx: HelperCtx): { orgId: string; actor: Actor } {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    const orgId = this.orgId(ctx);
    if (!idFits(me.subject) || !idFits(orgId)) throw badRequest("id");
    return { orgId, actor: { userId: me.subject, role: (this.options.role ?? betterAuthRole)(ctx, me.subject) ?? "" } };
  }

  /** One page of the org chain (members only): the latest (or given) generation, from `fromSeq` (default 1). */
  orgLinks(ctx: HelperCtx, o: { chainGen?: number; fromSeq?: number } = {}): E2eeLinksPage | null {
    const { orgId } = this.actor(ctx);
    return ctx.runQuery(this.component.org.links, { orgId, ...(o.chainGen !== undefined ? { chainGen: o.chainGen } : {}), ...(o.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}) }) as E2eeLinksPage | null;
  }

  /** One page of another org's chain (inter-org grants need its keys; verified by the client like any chain). */
  orgLinksOf(ctx: HelperCtx, orgId: string, o: { chainGen?: number; fromSeq?: number } = {}): E2eeLinksPage | null {
    return ctx.runQuery(this.component.org.links, { orgId, ...(o.chainGen !== undefined ? { chainGen: o.chainGen } : {}), ...(o.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}) }) as E2eeLinksPage | null;
  }

  /** Revocations admins still have to sign (admins only). */
  pendingRevocations(ctx: HelperCtx): { userId: string; reason: string; at: number }[] {
    const { orgId } = this.actor(ctx);
    if (!this.isAdmin(ctx)) throw forbidden("role");
    return ctx.runQuery(this.component.revocations.pending, { orgId }) as { userId: string; reason: string; at: number }[];
  }

  // ---- keyboxes

  /**
   * Publishes keyboxes (admins of Better Auth AND of the chain): `sealForMembers` / `reissueAccess` rows, or
   * `{ chainGen, scope, epoch, recipient, wrapped }`. Every row names the generation it was sealed in; one of another
   * generation than the chain's current one is `E2eeConflict { what: "generation" }` and nothing is written. At most
   * 500 per call: split larger sets (see `sealForMembers`).
   */
  publishKeyboxes(ctx: HelperWriteCtx, boxes: readonly (E2eeKeyboxInput | { chainGen: number; scope: string; epoch: number; recipientKey: string; wrapped: Uint8Array })[]): number {
    const { orgId, actor } = this.actor(ctx);
    const rows = boxes.map((b) => ({ chainGen: b.chainGen, scope: b.scope, epoch: b.epoch, recipient: "recipientKey" in b ? b.recipientKey : b.recipient, wrapped: b.wrapped }));
    return ctx.runMutation(this.component.keyboxes.publish, { orgId, actor, boxes: rows }) as number;
  }

  /**
   * One page of the caller's keyboxes (`user:<me>` by default; add `org:<epoch>` / `scope:<scope>:<epoch>`
   * recipients). Pass the returned `next` as `after` until it is null. Each box and the cursor name the chain
   * generation; a cursor from before an org reset is `E2eeConflict { what: "generation" }`: start again without it.
   * `chainGen`: an older generation's boxes (reading history after an org reset, a migration runner: PR 7).
   */
  myKeyboxes(ctx: HelperCtx, o: { recipients?: string[]; scope?: string; after?: E2eeKeyboxCursor; chainGen?: number } = {}): { boxes: E2eeKeyboxInput[]; next: E2eeKeyboxCursor | null } {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runQuery(this.component.keyboxes.forRecipients, {
      orgId,
      actor,
      recipients: o.recipients ?? [`user:${actor.userId}`],
      ...(o.scope !== undefined ? { scope: o.scope } : {}),
      ...(o.after !== undefined ? { after: o.after } : {}),
      ...(o.chainGen !== undefined ? { chainGen: o.chainGen } : {}),
    }) as { boxes: E2eeKeyboxInput[]; next: E2eeKeyboxCursor | null };
  }

  // ---- grants

  /**
   * Stores a grant for `docId` of `table` (in this shard). Reads the document in the same transaction: its current
   * `_e2ee.kc` must be the grant's (`E2eeConflict { what: "kc" }` otherwise: re-read, re-wrap, retry). The grant's
   * signed item must be this shard's `table`/`docId` (`E2eeBadRequest { what: "item" }`).
   */
  share(ctx: HelperWriteCtx, o: { table: string; docId: string; grant: SignedGrant }): { gid: string; grantsVersion: number } {
    const { orgId, actor } = this.actor(ctx);
    const doc = this.doc(ctx, o.table, o.docId);
    const kc = (doc?._e2ee as { kc?: unknown } | undefined)?.kc;
    if (!(kc instanceof Uint8Array)) throw badRequest("item");
    const g = parseGrant(o.grant);
    if (g.item.shard !== this.shardOf(orgId) || g.item.table !== o.table || g.item.docId !== o.docId) throw badRequest("item");
    return ctx.runMutation(this.component.grants.create, { orgId, actor, grant: { body: o.grant.body, sig: o.grant.sig }, currentKc: kc }) as { gid: string; grantsVersion: number };
  }

  /**
   * The item's envelope and its served grants (optionally only those to `target`), read together in one query: what
   * `openSharedItem` fetches, so a `kc` mismatch is never an artifact of two reads. Members of the org only. Null
   * when the document does not exist or is not encrypted (a normal answer of a read; `openLink`, which follows a
   * grant that exists, throws instead). `shard` must be this org's shard (`E2eeBadRequest { what: "shard" }`).
   */
  itemWithGrants(ctx: HelperCtx, o: { shard: string; table: string; docId: string; target?: string }): { envelope: unknown; grantsVersion: number; grants: E2eeGrantRow[] } | null {
    const { orgId } = this.actor(ctx);
    if (o.shard !== this.shardOf(orgId)) throw badRequest("shard");
    const doc = this.doc(ctx, o.table, o.docId);
    if (!doc || doc._e2ee === undefined) return null;
    const r = ctx.runQuery(this.component.grants.forItem, { orgId, item: { shard: o.shard, table: o.table, docId: o.docId }, ...(o.target !== undefined ? { target: o.target } : {}) }) as { grantsVersion: number; grants: E2eeGrantRow[] };
    return { envelope: doc._e2ee, grantsVersion: r.grantsVersion, grants: r.grants };
  }

  /**
   * The read path of a grant's recipient who is NOT a member of this org (an inter-org user grant): the item's
   * envelope and only the served grants to the signed-in user, nothing else. Needs a sign-in, no Better Auth role.
   */
  sharedWithMe(ctx: HelperCtx, o: { table: string; docId: string }): { envelope: unknown; grants: E2eeGrantRow[] } | null {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    const orgId = this.orgId(ctx);
    const item = { shard: this.shardOf(orgId), table: o.table, docId: o.docId };
    const grants = ctx.runQuery(this.component.grants.forUserOnItem, { orgId, userId: me.subject, item }) as E2eeGrantRow[];
    if (grants.length === 0) return null;
    const doc = this.doc(ctx, o.table, o.docId);
    if (!doc || doc._e2ee === undefined) return null;
    return { envelope: doc._e2ee, grants };
  }

  /** One page of grants to the caller (`user:<me>`) or to a scope / org target the caller names (`after`: the previous `next`). */
  grantsFor(ctx: HelperCtx, target?: string, o: { after?: string } = {}): { grants: E2eeGrantRow[]; next: string | null } {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runQuery(this.component.grants.forTarget, { orgId, actor, target: target ?? `user:${actor.userId}`, ...(o.after !== undefined ? { after: o.after } : {}) }) as { grants: E2eeGrantRow[]; next: string | null };
  }

  /** Revokes a grant (its grantor or an admin). Returns the item's new `grantsVersion`. */
  revokeGrant(ctx: HelperWriteCtx, gid: string): number {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runMutation(this.component.grants.revoke, { orgId, actor, gid }) as number;
  }

  /**
   * A link's grant and the item's envelope, for anyone holding the link (no sign-in). Counts one access when the
   * link has `maxAccesses`. The link key never reaches the server (it is in the URL fragment). A grant whose item is
   * in another shard is not served here (`E2eeGrantUnavailable { reason: "shard" }`), checked before the access counts.
   */
  openLink(ctx: Omit<HelperWriteCtx, "auth">, o: { gid: string }): { grant: SignedGrant; item: { shard: string; table: string; docId: string }; envelope: unknown } {
    const orgId = this.orgId(ctx);
    const shard = this.shardOf(orgId);
    const r = ctx.runMutation(this.component.grants.openLink, { orgId, gid: o.gid, shard }) as { body: Bytes; sig: Bytes; item: { shard: string; table: string; docId: string } };
    if (r.item.shard !== shard) throw unavailable("shard");
    const doc = this.doc(ctx, r.item.table, r.item.docId);
    if (!doc || doc._e2ee === undefined) throw unavailable("missing");
    return { grant: { body: r.body, sig: r.sig }, item: r.item, envelope: doc._e2ee };
  }

  // ---- directory

  private dir(): DirectoryApi {
    return this.options.directoryMode === "sharded" ? this.component.shardedDirectory : this.component.directory;
  }

  /**
   * Appends a link to the caller's own user chain (the signed-in identity: the directory shard has no Better Auth
   * membership to read, so there is no `actor` here). `replicated`: call it from a mutation in `global:main`;
   * `sharded`: from one in `e2ee_dir:<userId>` (`directoryShard(userId)`, declared `shard: { e2ee_dir: "userId" }`).
   * A `recovery_reset` also needs `options.recentAuth` to pass (and the install's `allowUserRecoveryReset`).
   */
  appendUserLink(ctx: HelperWriteCtx, link: SignedLink): E2eeHead {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    if (!idFits(me.subject)) throw badRequest("id");
    const reset = parseSigchainLink(link, "user").event.type === "recovery_reset";
    if (reset && this.options.recentAuth?.(ctx) !== true) throw forbidden("reauth");
    return ctx.runMutation(this.dir().append, { userId: me.subject, link, ...(reset ? { reauthenticated: true } : {}) }) as E2eeHead;
  }

  // ---- Key Transparency (PR 9; the install's `config.kt`)

  /**
   * What a member verifies this org's head with (`verifyOrgWithKt`): the org log's proof bundle (null before the
   * first batch). `fromSize`: the client's pinned tree size (for the consistency proof). Call it in the org's shard.
   */
  ktOrgProof(ctx: HelperCtx, o: { fromSize?: number } = {}): unknown {
    const { orgId } = this.actor(ctx);
    return ctx.runQuery(this.component.kt.proof, { logId: orgLogId(orgId), chain: "org", entity: orgId, ...(o.fromSize !== undefined ? { fromSize: o.fromSize } : {}) });
  }

  /**
   * What anyone verifies a user's head with (`verifyUserWithKt`). The directory's log lives where the directory is
   * written: `global:main` (`replicated`: call it from a function there) or `e2ee_dir:<userId>` (`sharded`).
   */
  ktUserProof(ctx: Pick<HelperCtx, "runQuery">, userId: string, o: { fromSize?: number } = {}): unknown {
    const logId = directoryLogId(this.options.directoryMode ?? "replicated", userId);
    return ctx.runQuery(this.component.kt.proof, { logId, chain: "user", entity: userId, ...(o.fromSize !== undefined ? { fromSize: o.fromSize } : {}) });
  }

  /**
   * A consistency proof between two sizes of this org's log (`kt.consistency`): what `quorumWitness`'s
   * `getConsistency` and gossip's ask to join two heads. Members only (`actor`); call it in the org's shard.
   */
  ktOrgConsistency(ctx: HelperCtx, from: number, to: number): unknown {
    const { orgId } = this.actor(ctx);
    return ctx.runQuery(this.component.kt.consistency, { logId: orgLogId(orgId), from, to });
  }

  /** A consistency proof between two sizes of the directory's log holding `userId` (where `ktUserProof` is served). */
  ktUserConsistency(ctx: Pick<HelperCtx, "runQuery">, userId: string, from: number, to: number): unknown {
    return ctx.runQuery(this.component.kt.consistency, { logId: directoryLogId(this.options.directoryMode ?? "replicated", userId), from, to });
  }

  /**
   * A submission for a witness from `fromSize` (its `highestSth.treeSize`): self-authenticating, relay it as is. FOR
   * THE RELAY ONLY (an internal function or action, the install's `kt.submit`): an org log's submission carries the
   * org's chain (members, keys), which only members and the witness should read. Never expose it to clients.
   */
  ktSubmission(ctx: Pick<HelperCtx, "runQuery">, logId: string, fromSize: number): unknown {
    return ctx.runQuery(this.component.kt.submission, { logId, fromSize });
  }

  /**
   * Puts entities a Key Transparency batch blocked back in the queue (`kt.unblock`, #203), in the shard of `logId`:
   * one (`chain` + `entity`, optional CAS `expectedChainGen` / `expectedSeq` on the hold) or up to `limit` (default
   * 100, at most 500) blocked for `reason`. Only the holds go: the next batch checks each step again under the
   * policy of now (still invalid: blocked again, never published). AN OPERATOR'S FUNCTION: authorize the caller
   * yourself (an internal function, an admin check). Returns what it put back.
   */
  ktUnblock(ctx: Pick<HelperWriteCtx, "runMutation">, o: KtUnblockArgs): { unblocked: number; entities: { chain: string; entity: string }[] } {
    return ctx.runMutation(this.component.kt.unblock, o) as { unblocked: number; entities: { chain: string; entity: string }[] };
  }

  // ---- vault (PR 4)

  /**
   * The caller's vault slots (`directoryMode` decides where: call from a function in `global:main` when
   * `replicated`, in `e2ee_dir:<userId>` when `sharded`). Only the signed-in user's own.
   */
  vaultSlots(ctx: HelperCtx): VaultSlotOut[] {
    return ctx.runQuery(this.component.vault.slots, { userId: this.self(ctx) }) as VaultSlotOut[];
  }

  /**
   * Stores slots (`sealPassphraseSlot`, `sealRecoveryKeySlot`, `sealPasskeySlot` rows). The first write must hold a
   * Recovery Key slot. Every write (adding a slot too, not only `replace`) needs `options.recentAuth` to pass when it
   * is set: a stolen session must not fill the vault with slots of its own (they could never open to the chain's
   * Master Key, but they would crowd out the real ones up to `VAULT_LIMITS.slotsPerUser`).
   */
  putVaultSlots(ctx: HelperWriteCtx, slots: readonly VaultSlotInput[], o: { replace?: boolean } = {}): number {
    const userId = this.self(ctx);
    if (this.options.recentAuth && this.options.recentAuth(ctx) !== true) throw forbidden("reauth");
    return ctx.runMutation(this.component.vault.put, { userId, slots: slots.map((s) => ({ slot: s.slot, kind: s.kind, data: s.data })), ...(o.replace === true ? { replace: true } : {}) }) as number;
  }

  /** Removes slots (never the last Recovery Key slot). Needs `options.recentAuth` to pass when it is set. */
  removeVaultSlots(ctx: HelperWriteCtx, slotIds: readonly string[]): number {
    const userId = this.self(ctx);
    if (this.options.recentAuth && this.options.recentAuth(ctx) !== true) throw forbidden("reauth");
    return ctx.runMutation(this.component.vault.remove, { userId, slots: [...slotIds] }) as number;
  }

  private self(ctx: HelperCtx): string {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    if (!idFits(me.subject)) throw badRequest("id");
    return me.subject;
  }

  /** One page of a user's chain (latest generation) from the directory: in any shard when `replicated` (local copy). */
  userLinks(ctx: Pick<HelperCtx, "runQuery">, userId: string, o: { fromSeq?: number } = {}): E2eeLinksPage | null {
    return ctx.runQuery(this.dir().links, { userId, ...(o.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}) }) as E2eeLinksPage | null;
  }

  private doc(ctx: { db: unknown }, table: string, docId: string): Record<string, unknown> | null {
    const db = ctx.db as AppDb;
    const id = db.normalizeId(table, docId);
    return id ? db.get(id) : null;
  }
}

const sameBytes = (a: unknown, b: unknown): boolean => a instanceof Uint8Array && b instanceof Uint8Array && constantTimeEqual(a, b);

/** Two envelopes with every field equal, byte for byte (the stable encoding of each: any field, present or not). */
function sameEnvelope(a: unknown, b: unknown): boolean {
  try {
    return encodeJsonStable(a as JSONValue) === encodeJsonStable(b as JSONValue);
  } catch {
    return false;
  }
}

/** Marks the function `E2ee.epochGuard` returns (`ember codegen` looks for it on every `.e2ee()` table). */
const EPOCH_GUARD: unique symbol = Symbol.for("ember.e2ee.epochGuard") as never;

/** A trigger the epoch guard is (the shape `defineTriggers` takes). */
export type E2eeEpochTrigger = ((ctx: HelperCtx, change: { operation: string; oldDoc: Record<string, unknown> | null; newDoc: Record<string, unknown> | null }) => void) & { readonly [EPOCH_GUARD]?: true };

/** What `epochTriggers` reads of a schema (`defineSchema(...)`): its tables' `.e2ee()` manifests. */
export type E2eeSchemaLike = { readonly manifest: { readonly tables: Readonly<Record<string, { readonly e2ee?: unknown }>> } };

/** The `.e2ee()` tables of a schema, in schema order. */
function e2eeTablesOf(schema: E2eeSchemaLike): string[] {
  const tables = schema?.manifest?.tables;
  if (typeof tables !== "object" || tables === null) throw invalidInput("manifest", "type");
  return Object.entries(tables)
    // (Not a `user`-scoped one: nothing to guard, see `epochGuard`.)
    .filter(([, t]) => t && typeof t === "object" && t.e2ee !== undefined && t.e2ee !== null && (t.e2ee as { scope?: unknown }).scope !== "user")
    .map(([n]) => n);
}
