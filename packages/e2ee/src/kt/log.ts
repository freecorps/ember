/**
 * Key Transparency in `e2eeComponent` (docs/design/e2ee.md §10, contracts.md "E2EE" › "Key Transparency"): the log
 * engine of `kt/core.ts` over the component's rows, in every shard that holds chains: the org's shard (`org:<orgId>`)
 * and the directory (`users` in `global:main`, or `users:<userId>` in `e2ee_dir:<userId>`). Opt-in: nothing here
 * runs, and no row is written, unless the install sets `config.kt`.
 *
 * ## Cadence (no pressure on `global:main`)
 * An append (`org.append`, `directory.append`) marks its entity pending (one row, once) and, if no batch is
 * scheduled for the log, schedules one (`kt.publish`, `batchDelayMs` later: a debounce on the shard's own
 * scheduler, its alarm). A batch reads the pending entities in ARRIVAL order (`by_order`), a generation's first link
 * (an `init` / `recovery_reset`, whose assertion expires) before the rest, publishes their steps (`KT_LIMITS`: up to
 * 128 entities per epoch, 8 epochs, the links' verification cost, within `KT_BATCH_BUDGET`) and signs ONE STH; work
 * left over goes to a follow-up batch scheduled right away (~190 steps per batch measured, so the 60 s margin of an
 * assertion covers a backlog of thousands of generation starts ahead of it). A recent link is never left out: it is
 * pending until a batch maps it (or blocked, below). A client that must know the head is current (a `legacy_import`,
 * PR 5) waits for it.
 *
 * ## Liveness: what the witness would refuse is refused here first (core.ts, "Liveness")
 * - On append, with or without `config.kt`, `appendUserLink` (component.ts) already ran the verifier's own user
 *   rules (`checkUserGenesis` / `checkUserLink` over the server's rows: a device added once, only an active device
 *   revoked, versions `+ 1`, the hybrid suite kept). With `config.kt`, here: a user generation's first link by the
 *   witness's assertion rule (`ktAssertionRefusal`) at the LATEST time it can be published (`now + batchDelayMs +
 *   KT_ASSERTION_MARGIN_MS`), with its `jti` reserved in the log (`kt_jtis`); an org's first link of a generation
 *   naming a creator key the directory does not hold (replicated directory: the `users` replica; with a witness, an org
 *   never mapped waits for the witness instead, the replica may only lag an `upgrade_pq`); the reset of an org blocked
 *   midway that the batch would block (`heldResetRefused`: its quorum counted against the checkpoint's admins); a
 *   generation over `linksPerGeneration`, or whose checkpoint could outgrow `KT_CHECKPOINT_MAX_BYTES` (`checkpoint`:
 *   the running bound `ktBytes` the component keeps in `org_state` and the user summary, `ktCheckpointGrowth`; a
 *   generation started before the bound existed is not counted, and if it outgrows the cap the batch blocks it, its way
 *   out a reset); and, once `kt.submit` saw THIS witness's policy, what it would refuse (an issuer key it lacks, an
 *   `init` without an assertion it requires, a reset without quorum, bounds it is smaller in).
 * - In a batch: every step passes the witness's own check (`ktCheckStep`, from the same checkpoint, `kt_state`) before
 *   it is mapped; one it refuses is not mapped (its valid prefix is): the entity goes to `kt_blocked` (`kt.status`)
 *   and the rest of the log moves on. A later generation supersedes a blocked step (core.ts, "Every blocked entity
 *   has a way out"); a hold only moves up. An org's first link of a generation waits (`kt_waiting`, not published)
 *   until the witness confirms it admitted the creator's key (`kt.confirmCreator`, `GET <witness>/entity` naming the
 *   keys the steps wait for, cached in `kt_creators`): ONE retry chain per creator (`kt_confirm`), with backoff; the
 *   witness keeps every key it ever admitted, so a confirmation never expires. A waiting org's way out: an org reset
 *   naming a key the witness holds (never admitted: its first entry), or, admitted, the valve (core.ts).
 * - With a witness, a batch applies the STRICTER of the install's policy and the witness's (`ktStricterPolicy`: a step
 *   only the witness refuses blocks that entity only) and the install's bounds hardened by the witness's
 *   (`ktHardenedLimits`); it publishes nothing before that policy is seen, nor with a witness of the other
 *   `directoryMode` or bounds under one epoch's (`gate` in `kt.status`; `kt.relayed` resumes it). A witness must serve
 *   `GET /policy`.
 * - The batch's own cost: `KT_BATCH_BUDGET` (documents read, writes, metered on these rows) stops it before the
 *   engine's limits; the SMT nodes it touches are read once and written once (a write-back cache). A batch that still
 *   fails is retried by the scheduler and rescheduled by the next append after `STALE_SCHEDULE_MS` with half the budget
 *   each time (`shrink`, never below `KT_BATCH_FLOOR`, carried into the follow-up batches until one publishes).
 *
 * ## Cost per batch (PLAN §19; DO limits: 1 s CPU, 16k documents read, 8k rows written)
 * Per entity moved: the SMT path (`depth + 1` nodes, `depth` ≈ log2(entities): ~17 at 100k, shared nodes of the
 * batch written once) + 1 entry + 1 checkpoint + 1 update record + the pending row, and the step's links read and
 * verified once (≤ `costPerBatch` per batch); per epoch: 1 leaf + ~1 log node; per batch: the log's row and one
 * signature (measured in `test/node/kt-component.test.ts`).
 *
 * ## Serving
 * `kt.proof` (what a client verifies a head with: `verifyWithKt`), `kt.sth`, `kt.consistency` (gossip), and
 * `kt.submission` (what a witness admits; anyone may relay it). `kt.submit` is the action that relays it to the
 * install's witness (`config.kt.witnessUrl`, authenticated with the secret in `ctx.env[witnessSecretEnv]`), scheduled
 * when the log is created (to see the witness's policy before the first batch) and after every batch, and retried
 * with backoff while the witness is behind; one run submits for at most `KT_SUBMIT_BUDGET_MS` (the rest relayed right
 * after). `kt.status` is what the operator watches (the last relay, a policy mismatch, `diverged` when the witness
 * holds a head this log does not, the batch's `gate`, pending, blocked and waiting entities).
 *
 * ## Several witnesses (`config.kt.witnesses`, #195)
 * Each witness `{ id, url, secretEnv?, key? }` is relayed to on its own (`kt.submit { witnessId }`, one `kt_relay` row
 * per `(logId, witnessId)`): a slow or refusing witness never holds the others back. `witnessUrl` alone is the witness
 * `"default"` (its rows from before keep working). A batch applies the STRICTEST intersection of every witness's policy
 * (and publishes nothing before it saw all of them); an org's first link waits until EVERY witness confirmed its
 * creator's key (a confirmation counts for the witness of that id at its current URL only: two sharing a URL never
 * confirm for each other); the org valve is taken only once EVERY witness was seen taking it. With a witness `key` (or
 * `witnessKey` for `witnessUrl`), the relay takes only that witness's signed policy and cosigned heads; the
 * cosignatures it collects go to clients with the proofs (`kt.proof` → `cosigs`), each kept with the tree size it was
 * given for and the URL it came from (a later head's proofs never carry an earlier one's, nor a replaced URL's). Two
 * policies of one witness are ordered by their `revision` (equal: by when the relay read them), never by arrival.
 *
 * ## Recovery of blocked entities (#203)
 * `kt.unblock` (and the dashboard's "Unblock & retry", `E2ee.ktUnblock`) puts blocked entities back in the queue: one
 * (with an optional compare-and-set on the hold's `chainGen`/`seq`) or up to `limit` of one `reason`. It deletes only
 * their `kt_blocked` rows, marks them pending and schedules a batch: never an entry, a checkpoint or the log. The batch
 * runs the witness's own check again under the policy of NOW, so a step still invalid is blocked again, never published:
 * the witness cannot be poisoned through it; a hold the map already moved past (a later generation mapped) is
 * superseded: dropped, never requeued. A witness policy that RELAXES (an issuer key gained, `requireInitAssertion`
 * dropped, `legacyUntil` later and still ahead, the org valve opened) retries up to 100 entities blocked for
 * `assertion`, `expired` or `links` by itself.
 *
 * ## Backlogs past one submission (#203)
 * Each epoch records the cost and bytes of its links (`kt_epochs.cost` / `bytes`, outside the leaf hash): a submission
 * stops before an epoch that does not fit WITHOUT reading its updates or links, so a backlog of any size (thousands of
 * links, hybrid signatures) is relayed in as many bounded submissions as it takes, each under the TARGET witness's own
 * bounds (never another witness's), its serialized map proofs counted, its body measured as sent against that
 * witness's `maxBodyBytes`. One epoch over a witness's bounds (they were lowered after it was published) is `config`
 * (`costPerSubmission`, `maxBodyBytes`, `updatesPerEpoch`, `linksPerUpdate`) in `kt.status` once the prefix before it
 * is relayed, never a POST the witness refuses again and again.
 */
import { componentBuilders, defineTable, v } from "@freecorps/ember-server";
import { encodeJson } from "@freecorps/ember-values";
import { constantTimeEqual, hex, utf8, type Bytes } from "../crypto/bytes.ts";
import { cryptoFailed, invalidInput, isOwnErrorCode } from "../errors.ts";
import { generateSigningKeyPair, type SignatureSuite } from "../crypto/ed25519.ts";
import { parseSigchainLink, signingKeyId, type OrgEvent, type ParsedLink, type SigchainCheckpoint, type SigchainName, type SignatureKey, type SignedLink, type UserEvent } from "../sigchain.ts";
import {
  consistencyBetween,
  KT_BATCH_BUDGET,
  KT_BATCH_FLOOR,
  KT_CHECKPOINT_MAX_BYTES,
  KT_LIMITS,
  KT_WITNESS_MAX_BODY_BYTES,
  ktAssertionRefusal,
  ktCheckedAssertion,
  ktCheckStep,
  ktHardenedLimits,
  ktHigherHold,
  ktLinkBytes,
  ktLinkCost,
  ktByteLimits,
  ktPolicyMismatch,
  ktStricterPolicy,
  ktWitnessPolicy,
  proofBundle,
  publishBatch,
  submissionFrom,
  type KtAdmissionPolicy,
  type KtChainSource,
  type KtHead,
  type KtHeld,
  type KtLimits,
  type KtLogState,
  type KtLogStore,
  type KtStepPolicy,
  type KtStoredEpoch,
  type KtStoredUpdate,
  type KtSubmission,
  type KtWitnessPolicy,
} from "./core.ts";
import { isWitnessCosig, isWitnessId, KT_COSIG_MAX_AGE_MS, KT_COSIG_MAX_SKEW_MS, sameKey, sameSth, type SignedSth, type WitnessCosig } from "./sth.ts";
import type { MapEntry, SmtNode, SmtStore } from "./smt.ts";
import { httpWitness, KT_LEGACY_GRACE_MS, ktWitnessTimeoutMs, type KeyTransparencyWitness } from "./witness.ts";

// ------------------------------------------------------------------------------------------------ config

/** `config.kt` of the install (absent: Key Transparency off, no row written). */
export type KtConfig = {
  /** Debounce of a batch after an append (default 2000 ms). */
  batchDelayMs?: number;
  /** The log keys' suite (default `classic`; `pq-hybrid` for hybrid STH signatures). */
  suite?: SignatureSuite;
  /** The witness `kt.submit` relays batches to (`witnessHttpHandler`'s base URL; `https:`): the witness `"default"`. */
  witnessUrl?: string;
  /** The public key of `witnessUrl`'s witness (its `witnessKey`): its policy must be signed, its heads cosigned, by it. */
  witnessKey?: { suite: SignatureSuite; publicKey: Uint8Array };
  /**
   * Several witnesses (replaces `witnessUrl` when set): each relayed to on its own, the batch under the strictest of
   * their policies. `id`: its id (its cosignatures name it); `secretEnv`: the env var of its relay secret (default
   * `witnessSecretEnv`); `key`: its pinned public key.
   */
  witnesses?: { id: string; url: string; secretEnv?: string; key?: { suite: SignatureSuite; publicKey: Uint8Array } }[];
  /**
   * The env var (`ctx.env`, a Worker secret) holding the secret `kt.submit` sends to the witness
   * (`authorization: Bearer <secret>`, checked by `witnessHttpHandler({ secret })`). Default `EMBER_KT_WITNESS_SECRET`.
   */
  witnessSecretEnv?: string;
  /** The witness's `maxBodyBytes` (default 32 MiB): the byte bounds of epochs and submissions derive from it. */
  witnessMaxBodyBytes?: number;
  /**
   * The relay's timeout per witness call (default `ktWitnessTimeoutMs(costPerSubmission)`, ~17 s: what verifying the
   * largest submission takes on a slow host, with margin).
   */
  witnessTimeoutMs?: number;
  /**
   * Links per generation the component takes (default and ceiling 8192): a longer generation is refused on append
   * (`E2eeBadRequest { what: "links" }`; a `recovery_reset` starts the next). It bounds an org's checkpoint (members,
   * admins, scopes) under `KT_CHECKPOINT_MAX_BYTES`; the witness's work per update no longer depends on it (only the
   * new links are verified). A user is bounded by `limits.userLinks` anyway.
   */
  linksPerGeneration?: number;
  /**
   * The identity providers whose assertions a user's `init` / `recovery_reset` must carry, by issuer (the public key
   * of the app's assertion signer, `issueIdpAssertion`). Set the same keys on the witness (`idpKeys`): `kt.submit`
   * compares. Without them a user `recovery_reset` is refused once `config.kt` is on (the witness requires one). Keep
   * a retired issuer's key while generations it signed remain (clients check their assertion against it).
   */
  idpKeys?: Record<string, { suite: SignatureSuite; publicKey: Uint8Array }>;
  /** A user's `init` must carry an assertion too (default: true when `idpKeys` is set, as on the witness). */
  requireInitAssertion?: boolean;
  /**
   * Turning KT on in an install that already has users (ms): until then, a never-mapped entity's first entry is
   * admitted without its assertion (links appended before KT carry none). Same value on the witness (`legacyUntil`)
   * and the clients (`KtVerifyOptions.legacyUntil`). New appends always need theirs. See docs/design/e2ee.md §10.5.
   */
  legacyUntil?: number;
  /**
   * How often the relay refreshes a pinned witness's cosignature of an unchanged head (ms; default
   * `KT_COSIG_REFRESH_MS`, half of `KT_COSIG_MAX_AGE_MS`; 0: never): `GET /sth` again, nothing published, so
   * `kt.proof` keeps serving a cosignature strict clients take while the log is idle. One refresh chain per log and
   * witness, only while that witness keeps returning cosignatures.
   */
  cosigRefreshMs?: number;
};
const vSuite = v.union(v.literal("classic"), v.literal("pq-hybrid"));
const vKey = v.object({ suite: vSuite, publicKey: v.bytes() });
export const vKtConfig = v.optional(
  v.object({
    batchDelayMs: v.optional(v.number()),
    suite: v.optional(vSuite),
    witnessUrl: v.optional(v.string()),
    witnessKey: v.optional(vKey),
    witnesses: v.optional(v.array(v.object({ id: v.string().min(1), url: v.string().min(1), secretEnv: v.optional(v.string()), key: v.optional(vKey) }))),
    witnessSecretEnv: v.optional(v.string()),
    witnessMaxBodyBytes: v.optional(v.number()),
    witnessTimeoutMs: v.optional(v.number()),
    linksPerGeneration: v.optional(v.number()),
    idpKeys: v.optional(v.record(v.object({ suite: vSuite, publicKey: v.bytes() }))),
    requireInitAssertion: v.optional(v.boolean()),
    legacyUntil: v.optional(v.number()),
    cosigRefreshMs: v.optional(v.number()),
  }),
);

const DEFAULT_BATCH_DELAY_MS = 2000;
/** A scheduled batch that has not run this long after it was DUE (`scheduledAt + batchDelayMs`) failed: rescheduled. */
const STALE_SCHEDULE_MS = 60_000;
/** On append, an assertion must still be valid this long after the batch is due (see the module comment). */
export const KT_ASSERTION_MARGIN_MS = 60_000;
/** The default env var of the relay's secret. */
export const KT_WITNESS_SECRET_ENV = "EMBER_KT_WITNESS_SECRET";
/** Backoff of the relay while the witness is behind (unreachable or refusing): 1 s doubling, at most 1 hour. */
const RELAY_BACKOFF_MS = (attempt: number) => Math.min(1000 * 2 ** Math.min(attempt, 12), 60 * 60_000);
/** A creator confirmation chain this long past its due run failed (an action that threw): a new one replaces it. */
const CONFIRM_STALE_MS = 10 * 60_000;
/**
 * How long one `kt.submit` keeps submitting (N6): well under the wall time of the alarm that runs it; the rest is a
 * `backlog`, relayed again right away.
 */
export const KT_SUBMIT_BUDGET_MS = 30_000;
/** The default interval of a pinned witness's cosignature refresh (`KtConfig.cosigRefreshMs`): 5 minutes. */
export const KT_COSIG_REFRESH_MS = KT_COSIG_MAX_AGE_MS / 2;
/** How long before a kept cosignature expires its refresh runs (time to get the next one): 1 minute. */
const COSIG_REFRESH_MARGIN_MS = KT_COSIG_MAX_AGE_MS / 10;
/** The install's cosignature refresh interval (0: off; clamped to [1 s, `KT_COSIG_MAX_AGE_MS`]). */
const cosigRefreshOf = (cfg: KtConfig | undefined): number => {
  const ms = cfg?.cosigRefreshMs;
  if (ms === undefined) return KT_COSIG_REFRESH_MS;
  // At least 1 s (never a refresh loop) and never above a client's default cosignature max age.
  return Number.isSafeInteger(ms) && ms > 0 ? Math.min(Math.max(1000, ms), KT_COSIG_MAX_AGE_MS) : 0;
};

// ------------------------------------------------------------------------------------------------ tables

const vEntry = v.object({ chainGen: v.number(), latestSeq: v.number(), latestSigchainHash: v.bytes(), entryTimestamp: v.number(), genTimestamp: v.number() });

/** The component's Key Transparency tables (merged into its schema; one set per shard, a `logId` column). */
export const ktTables = {
  /** One row per log: size, roots, latest STH, whether a batch is scheduled. */
  kt_log: defineTable({
    logId: v.string(),
    treeSize: v.number(),
    logRoot: v.optional(v.bytes()),
    mapRoot: v.optional(v.bytes()),
    timestamp: v.number(),
    sthSuite: v.optional(v.string()),
    sthKey: v.optional(v.bytes()),
    sthSig: v.optional(v.bytes()),
    scheduled: v.boolean(),
    /** When the pending batch was scheduled: one stale past its due time (a batch that failed) is rescheduled. */
    scheduledAt: v.optional(v.number()),
    /** Batches rescheduled after failing in a row (each halves the next one's budget); 0 once a batch publishes. */
    failures: v.optional(v.number()),
    /**
     * Why the last batch published nothing although entities are pending (`kt.status`): `policy` (the witness's not
     * seen yet), `directoryMode` (a witness of the other mode), `limits` (its bounds below one epoch's).
     */
    gate: v.optional(v.string()),
  }).index("by_log", ["logId"]),
  /** The log's signing key (the server's: an STH signature makes equivocation provable, it is no trust anchor). */
  kt_log_keys: defineTable({ logId: v.string(), suite: v.string(), secretKey: v.bytes() }).index("by_log", ["logId"]),
  /** RFC 6962 perfect subtrees (level 0: the leaves). */
  kt_log_nodes: defineTable({ logId: v.string(), level: v.number(), index: v.number(), hash: v.bytes() }).index("by_pos", ["logId", "level", "index"]),
  /** One row per epoch (log leaf): its map root and timestamp. */
  kt_epochs: defineTable({
    logId: v.string(),
    index: v.number(),
    mapRoot: v.bytes(),
    timestamp: v.number(),
    /** The epoch's links' `ktLinkCost` and `ktLinkBytes` (absent before #203): a submission budgets before reading them. */
    cost: v.optional(v.number()),
    bytes: v.optional(v.number()),
  }).index("by_index", ["logId", "index"]),
  /** The SMT's non-empty nodes, by path. */
  kt_smt: defineTable({ logId: v.string(), path: v.string(), kind: v.string(), hash: v.bytes(), key: v.optional(v.bytes()), valueHash: v.optional(v.bytes()) }).index("by_path", ["logId", "path"]),
  /** Each entity's current entry. */
  kt_entries: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), ...vEntry.fields }).index("by_entity", ["logId", "chain", "entity"]),
  /** Each entity's verifier checkpoint at its mapped head (`SigchainCheckpoint`: what the witness holds too). */
  kt_state: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), checkpoint: v.any() }).index("by_entity", ["logId", "chain", "entity"]),
  /** Each epoch's updates with their update proofs (what a witness checks). */
  kt_updates: defineTable({ logId: v.string(), index: v.number(), ord: v.number(), chain: v.string(), entity: v.string(), old: v.optional(vEntry), next: vEntry, proof: v.bytes() }).index("by_epoch", ["logId", "index", "ord"]),
  /**
   * Entities whose head the map does not hold yet, read in arrival order (`by_order`: then `_creationTime`), `prio` 0
   * (a generation's first link: its assertion expires) before 1.
   */
  kt_pending: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), prio: v.number() })
    .index("by_entity", ["logId", "chain", "entity"])
    .index("by_order", ["logId", "prio"]),
  /** Entities whose next step the witness would refuse (not mapped; a later generation supersedes it). */
  kt_blocked: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), chainGen: v.number(), seq: v.number(), reason: v.string(), at: v.number() })
    .index("by_entity", ["logId", "chain", "entity"])
    .index("by_reason", ["logId", "reason"]),
  /** Org steps waiting for the witness to confirm their creator's key (`kt.confirmCreator`). */
  kt_waiting: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), creatorUserId: v.string(), creatorKeyId: v.bytes(), at: v.number() })
    .index("by_entity", ["logId", "chain", "entity"])
    .index("by_creator", ["logId", "creatorUserId"]),
  /**
   * Creator keys the witnesses confirmed (`GET /entity`): an org's first link naming one is published. `witnessId` +
   * `witnessUrl` + `policyKeyId`: the witness that confirmed it (`witnessId` absent: `"default"`, `policyKeyId` absent:
   * `""`, unpinned); only a configured witness's own confirmations count, at its current URL and signing-key pin (two
   * witnesses sharing a URL never confirm for each other, and replacing a witness under a new pin invalidates old rows).
   */
  kt_creators: defineTable({ logId: v.string(), userId: v.string(), keyId: v.bytes(), at: v.number(), witnessUrl: v.optional(v.string()), witnessId: v.optional(v.string()), policyKeyId: v.optional(v.string()) }).index("by_user", ["logId", "userId"]),
  /**
   * The one `kt.confirmCreator` retry chain per creator (N1 of the third review): its `token` (a run with another one
   * stops) and when its next run is due (one overdue by `CONFIRM_STALE_MS` failed: a new chain replaces it).
   */
  kt_confirm: defineTable({ logId: v.string(), userId: v.string(), token: v.string(), due: v.number() }).index("by_user", ["logId", "userId"]),
  /** The IdP assertions' `jti`s of this log's generation starts (the witness's set is global: never two the same). */
  kt_jtis: defineTable({ logId: v.string(), issuer: v.string(), jti: v.string(), entity: v.string(), chainGen: v.number() }).index("by_jti", ["logId", "issuer", "jti"]),
  /**
   * The relay's last outcome per log AND witness (`kt.status`; `witnessId` absent: the witness `"default"`, rows from
   * before several witnesses), the witness's policy it saw (and from which URL), the pending retry.
   */
  kt_relay: defineTable({
    logId: v.string(),
    witnessId: v.optional(v.string()),
    at: v.number(),
    status: v.string(),
    code: v.optional(v.string()),
    reason: v.optional(v.string()),
    witnessSize: v.optional(v.number()),
    attempt: v.number(),
    retryAt: v.optional(v.number()),
    /**
     * The witness as configured when this outcome was recorded (its URL, its pin's hex `keyId`, `""`: none): a retry
     * scheduled for a former URL or pin is not this witness's (`retryOf`).
     */
    relayUrl: v.optional(v.string()),
    relayKeyId: v.optional(v.string()),
    policy: v.optional(v.any()),
    /** The witness URL the policy came from: after a witness change, the old one's policy no longer applies. */
    policyUrl: v.optional(v.string()),
    /** When the relay read that policy (its own clock): an older read never replaces a newer one (overlapping relays). */
    policyReadAt: v.optional(v.number()),
    /** The kept policy's `revision` (the witness's own counter): an answer of a lower revision never replaces it. */
    policyRevision: v.optional(v.number()),
    /**
     * The signing-key pin the kept policy was checked against (hex `keyId`; `""`: none): another pin at the same id
     * and URL has seen no policy yet (its revisions start over).
     */
    policyKeyId: v.optional(v.string()),
    mismatch: v.optional(v.string()),
    /**
     * The witness's latest cosignature of this log's head (`WitnessCosig`), the tree size it vouches for, and the
     * witness URL it came from (a replaced witness's cosignature is never served).
     */
    cosig: v.optional(v.any()),
    cosigSize: v.optional(v.number()),
    cosigUrl: v.optional(v.string()),
    /** When the pending cosignature refresh runs (`cosigRefreshMs`): one chain per log and witness. */
    cosigRefreshAt: v.optional(v.number()),
    /**
     * The witness's URL or pin changed while a former one's policy was kept, and no policy of the current one is kept
     * yet: its first usable policy retries the holds as a relaxation would (`kt.relayed`). Never used for publication.
     */
    replacing: v.optional(v.boolean()),
  })
    .index("by_log", ["logId"])
    // A witness's row directly (rows of retired witnesses never hide it); a row from before several witnesses has no
    // `witnessId` (`"default"`) and is found through `by_log` (`relayRow`).
    .index("by_log_witness", ["logId", "witnessId"]),
};

// ------------------------------------------------------------------------------------------- the rows

type Row = Record<string, unknown> & { _id: string };
interface Range {
  eq(field: string, value: unknown): Range;
  gte(field: string, value: unknown): Range;
  lte(field: string, value: unknown): Range;
}
interface LooseQuery {
  withIndex(name: string, f?: (q: Range) => Range): LooseQuery;
  order(o: "asc" | "desc"): LooseQuery;
  first(): Row | null;
  collect(): Row[];
  take(n: number): Row[];
}
interface LooseReader {
  query(table: string): LooseQuery;
}
interface LooseDb extends LooseReader {
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, doc: Record<string, unknown>): void;
  replace(id: string, doc: Record<string, unknown>): void;
  delete(id: string): void;
}
type RootConfig = { directoryMode?: "replicated" | "sharded"; orgResetWithoutQuorum?: { delayMs: number }; kt?: KtConfig };
type KtCtx = { db: unknown; now: number; component?: { config?: unknown }; scheduler?: { runAfter(ms: number, fn: string, args: unknown): unknown } };

const rootOf = (ctx: KtCtx): RootConfig => (ctx.component?.config as RootConfig | undefined) ?? {};
const configOf = (ctx: KtCtx): KtConfig | undefined => rootOf(ctx).kt;
const toEntry = (r: Record<string, unknown>): MapEntry => ({ chainGen: r.chainGen as number, latestSeq: r.latestSeq as number, latestSigchainHash: r.latestSigchainHash as Bytes, entryTimestamp: r.entryTimestamp as number, genTimestamp: r.genTimestamp as number });
const entryRow = (e: MapEntry) => ({ chainGen: e.chainGen, latestSeq: e.latestSeq, latestSigchainHash: e.latestSigchainHash, entryTimestamp: e.entryTimestamp, genTimestamp: e.genTimestamp });

/**
 * The install's bounds (the byte bounds from the witness's body limit). An epoch always fits one submission: its cost
 * and bytes are clamped to the submission's (`costPerEpoch ≤ costPerSubmission`, `epochBytes ≤ submissionBytes`).
 */
export function ktLimitsOf(cfg: KtConfig | undefined): KtLimits {
  if (cfg?.witnessMaxBodyBytes === undefined && cfg?.linksPerGeneration === undefined) return KT_LIMITS;
  const links = cfg.linksPerGeneration;
  const l: KtLimits = {
    ...KT_LIMITS,
    ...(cfg.witnessMaxBodyBytes !== undefined ? ktByteLimits(cfg.witnessMaxBodyBytes) : {}),
    ...(links !== undefined && Number.isSafeInteger(links) && links >= 1 ? { linksPerGeneration: Math.min(links, KT_LIMITS.linksPerGeneration) } : {}),
  };
  return { ...l, costPerEpoch: Math.min(l.costPerEpoch, l.costPerSubmission), epochBytes: Math.min(l.epochBytes, l.submissionBytes) };
}

/** One witness of the install, as the relay reaches it. */
export type KtWitnessRef = { id: string; url: string; secretEnv: string; key?: SignatureKey };
/**
 * The install's witnesses: `witnesses` when set (validated: non-empty unique ids, non-empty urls; an empty list is no
 * witness, whatever `witnessUrl` says), else `witnessUrl` as `"default"`.
 */
export function witnessesOf(cfg: KtConfig | undefined): KtWitnessRef[] {
  if (!cfg) return [];
  const env = cfg.witnessSecretEnv ?? KT_WITNESS_SECRET_ENV;
  if (cfg.witnesses !== undefined) {
    if (!Array.isArray(cfg.witnesses)) throw invalidInput("witness", "format");
    const out: KtWitnessRef[] = [];
    const ids = new Set<string>();
    for (const w of cfg.witnesses) {
      if (typeof w !== "object" || w === null || !isWitnessId(w.id) || typeof w.url !== "string" || w.url.trim().length === 0 || ids.has(w.id)) throw invalidInput("witness", "format");
      ids.add(w.id);
      out.push({ id: w.id, url: w.url, secretEnv: w.secretEnv ?? env, ...(w.key ? { key: w.key } : {}) });
    }
    return out;
  }
  return cfg.witnessUrl ? [{ id: "default", url: cfg.witnessUrl, secretEnv: env, ...(cfg.witnessKey ? { key: cfg.witnessKey } : {}) }] : [];
}
const hasWitness = (cfg: KtConfig | undefined): boolean => witnessesOf(cfg).length > 0;
/** The install's admission policy (`ktAssertionRefusal`): the witness's, and the clients'. */
const admissionOf = (cfg: KtConfig): KtAdmissionPolicy => ({
  ...(cfg.idpKeys ? { idpKeys: cfg.idpKeys } : {}),
  ...(cfg.requireInitAssertion !== undefined ? { requireInitAssertion: cfg.requireInitAssertion } : {}),
  ...(cfg.legacyUntil !== undefined ? { legacyUntil: cfg.legacyUntil } : {}),
});
/** The `orgResetWithoutQuorum` valve is on (a `delayMs` of at least `E2EE_MIN_RESET_DELAY_MS`, 1 hour, as `component.ts` requires). */
const valveOn = (root: RootConfig): boolean => root.orgResetWithoutQuorum !== undefined && Number.isSafeInteger(root.orgResetWithoutQuorum.delayMs) && root.orgResetWithoutQuorum.delayMs >= 60 * 60 * 1000;
/** The policy the install's witness must have (`ktPolicyMismatch` against its `GET /policy`). */
export function ktInstallPolicy(root: RootConfig): KtWitnessPolicy {
  return ktWitnessPolicy({
    directoryMode: root.directoryMode ?? "replicated",
    ...(root.kt?.idpKeys ? { idpKeys: root.kt.idpKeys } : {}),
    ...(root.kt?.requireInitAssertion !== undefined ? { requireInitAssertion: root.kt.requireInitAssertion } : {}),
    orgResetWithoutQuorum: valveOn(root),
    ...(root.kt?.legacyUntil !== undefined ? { legacyUntil: root.kt.legacyUntil } : {}),
    costPerSubmission: ktLimitsOf(root.kt).costPerSubmission,
    maxBodyBytes: root.kt?.witnessMaxBodyBytes ?? KT_WITNESS_MAX_BODY_BYTES,
    epochsPerSubmission: ktLimitsOf(root.kt).epochsPerSubmission,
    updatesPerEpoch: ktLimitsOf(root.kt).updatesPerEpoch,
    linksPerUpdate: ktLimitsOf(root.kt).linksPerStep,
  });
}

/**
 * What a batch applies (SF3 of the third review) and why it may publish nothing (`gate`). Without a witness: the
 * install's policy and bounds. With one: nothing before its policy is seen (`policy`), nor with a witness of the other
 * `directoryMode` or bounds under one epoch's (`directoryMode`, `limits`); else the STRICTER of the two policies
 * (`ktStricterPolicy`: a step only the witness refuses blocks that entity only) and the install's bounds hardened by
 * the witness's (`ktHardenedLimits`, N5). A difference stays a `mismatch` in `kt.status` for the operator.
 */
function batchPolicy(ctx: KtCtx, logId: string): { policy: KtStepPolicy; limits: KtLimits; gate: "policy" | "directoryMode" | "limits" | null } {
  const root = rootOf(ctx);
  const cfg = root.kt;
  const policy: KtStepPolicy = { admission: cfg ? admissionOf(cfg) : {}, ...(valveOn(root) ? { orgResetWithoutQuorum: true } : {}) };
  const limits = ktLimitsOf(cfg);
  const seen = seenPolicies(ctx, logId);
  if (seen.length === 0) return { policy, limits, gate: null };
  // Every witness must take what is published: the strictest intersection of all their policies and bounds.
  if (seen.some((p) => p === null)) return { policy, limits, gate: "policy" };
  let strict: KtStepPolicy = policy;
  let hard: KtLimits = limits;
  for (const p of seen as KtWitnessPolicy[]) {
    const s = ktStricterPolicy(strict, p, root.directoryMode ?? "replicated");
    if (!s) return { policy, limits, gate: "directoryMode" };
    const h = ktHardenedLimits(hard, p);
    if (!h) return { policy, limits, gate: "limits" };
    strict = s;
    hard = h;
  }
  return { policy: strict, limits: hard, gate: null };
}

/** The chain table of a log (`org:` → `org_sigchain`; `users` → `user_sigchain`; `users:` → `dir_user_sigchain`). */
function chainTable(logId: string): { table: string; key: string } {
  if (logId.startsWith("org:")) return { table: "org_sigchain", key: "orgId" };
  if (logId.startsWith("users:")) return { table: "dir_user_sigchain", key: "userId" };
  return { table: "user_sigchain", key: "userId" };
}

const logRow = (db: LooseReader, logId: string) =>
  db
    .query("kt_log")
    .withIndex("by_log", (q) => q.eq("logId", logId))
    .first();
/** A row's witness (`witnessId` absent: `"default"`, a row from before several witnesses). */
const rowWitness = (r: Row): string => (r.witnessId as string | undefined) ?? "default";
/**
 * A witness's relay row, looked up by `(logId, witnessId)` (`by_log_witness`: however many retired witnesses' rows the
 * log keeps). Falls back to `by_log` if `by_log_witness` is still backfilling (`IndexNotReady`). `"default"` also finds
 * a row from before several witnesses (no `witnessId`; the next `kt.relayed` rewrites it with one).
 */
function relayRow(db: LooseReader, logId: string, witnessId: string): Row | null {
  try {
    const r = db
      .query("kt_relay")
      .withIndex("by_log_witness", (q) => q.eq("logId", logId).eq("witnessId", witnessId))
      .first();
    if (r || witnessId !== "default") return r;
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code !== "IndexNotReady") throw e;
    const rows = db
      .query("kt_relay")
      .withIndex("by_log", (q) => q.eq("logId", logId))
      .collect();
    return rows.find((x) => x.witnessId === witnessId) ?? (witnessId === "default" ? (rows.find((x) => x.witnessId === undefined) ?? null) : null);
  }
  return (
    db
      .query("kt_relay")
      .withIndex("by_log", (q) => q.eq("logId", logId))
      .collect()
      .find((x) => x.witnessId === undefined) ?? null
  );
}
/** The signing-key pin of a witness as a relay row records it (hex `keyId`; `""`: none). */
const pinIdOf = (w: { key?: SignatureKey }): string => (w.key ? hex(signingKeyId(w.key)) : "");
/** Whether a client would take a cosignature at `now`: younger than `KT_COSIG_MAX_AGE_MS`, not dated past `KT_COSIG_MAX_SKEW_MS`. */
const cosigUsable = (c: WitnessCosig, now: number): boolean => now - c.timestamp < KT_COSIG_MAX_AGE_MS && c.timestamp <= now + KT_COSIG_MAX_SKEW_MS;
/**
 * Whether a relay row was written for the witness as configured now (its URL and pin). A row from before rows named
 * theirs (no `relayUrl`): by the URL and pin its policy was checked under, else by the URL its cosignature came from
 * and that cosignature's key (the current pin's, when pinned); none: unknown, so not this one.
 */
function rowIsFor(r: Row, w: KtWitnessRef): boolean {
  const pin = pinIdOf(w);
  if (typeof r.relayUrl === "string") return r.relayUrl === w.url && ((r.relayKeyId as string | undefined) ?? "") === pin;
  if (typeof r.policyUrl === "string") return r.policyUrl === w.url && ((r.policyKeyId as string | undefined) ?? "") === pin;
  // By its cosignature: from this URL, and by the CURRENT pinned key (a pin changed at the same URL is another
  // witness: unknown); an unpinned witness has no key to tell.
  return typeof r.cosigUrl === "string" && r.cosigUrl === w.url && isWitnessCosig(r.cosig) && byPin(r.cosig, w);
}
/** The pending retry of a witness's relay row, only if it was scheduled for the witness as configured now (URL, pin). */
const retryOf = (r: Row | null, w: KtWitnessRef): number | undefined => (r && rowIsFor(r, w) && typeof r.retryAt === "number" ? r.retryAt : undefined);
/** Whether a cosignature is by the witness's pinned key (any, without a pin). */
const byPin = (c: WitnessCosig, w: KtWitnessRef): boolean => !w.key || sameKey(c.key, w.key);

/** Counts what goes through a db (documents read, writes): `KtLogStore.meter`. */
function metered<D extends LooseReader>(db: D, m: { reads: number; writes: number }): D {
  const wrapQuery = (q: LooseQuery): LooseQuery => ({
    withIndex: (n, f) => wrapQuery(q.withIndex(n, f)),
    order: (o) => wrapQuery(q.order(o)),
    first: () => {
      m.reads += 1;
      return q.first();
    },
    collect: () => {
      const r = q.collect();
      m.reads += Math.max(1, r.length);
      return r;
    },
    take: (n) => {
      const r = q.take(n);
      m.reads += Math.max(1, r.length);
      return r;
    },
  });
  const w = db as unknown as Partial<LooseDb>;
  const out: LooseDb = {
    query: (t) => wrapQuery(db.query(t)),
    insert: (t, d) => (m.writes++, w.insert!(t, d)),
    patch: (id, d) => (m.writes++, w.patch!(id, d)),
    replace: (id, d) => (m.writes++, w.replace!(id, d)),
    delete: (id) => (m.writes++, w.delete!(id)),
  };
  return out as unknown as D;
}

/**
 * The log engine's store and chain source over the component's rows (`writable` null for queries). The SMT is
 * cached by path for the whole call: a node is read at most once and, when changed, written once (`flush`).
 */
function rowsOf(db0: LooseReader, logId: string, writable: boolean, ctx: KtCtx): KtLogStore & KtChainSource {
  const m = { reads: 0, writes: 0 };
  const db = metered(db0, m);
  const w = () => {
    if (!writable) throw cryptoFailed("internal");
    return db as unknown as LooseDb;
  };
  // Path → the row's id (null: no row; undefined: never read) and the node; dirty ones are written by `flush`.
  const cache = new Map<string, { id: string | null | undefined; node: SmtNode | null; dirty: boolean }>();
  const readPath = (path: string) =>
    db
      .query("kt_smt")
      .withIndex("by_path", (q) => q.eq("logId", logId).eq("path", path))
      .first();
  const smt: SmtStore & { flush(): void } = {
    get(path) {
      const c = cache.get(path);
      if (c) return c.node;
      const r = readPath(path);
      const node: SmtNode | null = !r ? null : r.kind === "leaf" ? { kind: "leaf", hash: r.hash as Bytes, key: r.key as Bytes, valueHash: r.valueHash as Bytes } : { kind: "node", hash: r.hash as Bytes };
      cache.set(path, { id: r ? r._id : null, node, dirty: false });
      return node;
    },
    put(path, node: SmtNode) {
      w();
      const c = cache.get(path);
      if (c) {
        if (!c.dirty) m.writes++;
        c.node = node;
        c.dirty = true;
        return;
      }
      // A path never read (below the old terminal): its row is looked up once, when flushed.
      m.writes++;
      m.reads++;
      cache.set(path, { id: undefined, node, dirty: true });
    },
    flush() {
      for (const [path, c] of cache) {
        if (!c.dirty || !c.node) continue;
        const n = c.node;
        const doc = n.kind === "leaf" ? { logId, path, kind: "leaf", hash: n.hash, key: n.key, valueHash: n.valueHash } : { logId, path, kind: "node", hash: n.hash };
        const id = c.id === undefined ? (db0.query("kt_smt").withIndex("by_path", (q) => q.eq("logId", logId).eq("path", path)).first()?._id ?? null) : c.id;
        const raw = db0 as unknown as LooseDb;
        if (id) raw.replace(id, doc);
        else c.id = raw.insert("kt_smt", doc);
        c.dirty = false;
      }
    },
  };
  const { table, key } = chainTable(logId);
  const chainRow = (entity: string, chainGen?: number, seq?: number) =>
    db
      .query(table)
      .withIndex("by_pos", (q) => {
        let r = q.eq(key, entity);
        if (chainGen !== undefined) r = r.eq("chainGen", chainGen);
        if (seq !== undefined) r = r.eq("seq", seq);
        return r;
      })
      .order("desc")
      .first();
  const head = (r: Row | null): KtHead | null => (r ? { chainGen: r.chainGen as number, seq: r.seq as number, hash: r.hash as Bytes } : null);
  const byEntity = (t: string, chain: SigchainName, entity: string) =>
    db
      .query(t)
      .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
      .first();
  const entryIds = new Map<string, string | null>();
  const entryKey = (chain: string, entity: string) => `${chain}\u0000${entity}`;
  return {
    smt,
    meter: () => ({ ...m }),
    flush: () => smt.flush(),
    state(): KtLogState | null {
      const r = logRow(db, logId);
      if (!r || (r.treeSize as number) === 0) return null;
      const sth: SignedSth | null = r.sthSig
        ? { logId, treeSize: r.treeSize as number, logRoot: r.logRoot as Bytes, mapRoot: r.mapRoot as Bytes, timestamp: r.timestamp as number, logKey: { suite: r.sthSuite as SignatureSuite, publicKey: r.sthKey as Bytes }, sig: r.sthSig as Bytes }
        : null;
      return { logId, treeSize: r.treeSize as number, logRoot: r.logRoot as Bytes, mapRoot: r.mapRoot as Bytes, timestamp: r.timestamp as number, sth };
    },
    setState(s) {
      const r = logRow(db, logId);
      const doc = { logId, treeSize: s.treeSize, logRoot: s.logRoot, mapRoot: s.mapRoot, timestamp: s.timestamp, ...(s.sth ? { sthSuite: s.sth.logKey.suite, sthKey: s.sth.logKey.publicKey, sthSig: s.sth.sig } : {}) };
      if (r) w().patch(r._id, doc);
      else w().insert("kt_log", { ...doc, scheduled: false });
    },
    logNode: (level, index) => {
      const r = db
        .query("kt_log_nodes")
        .withIndex("by_pos", (q) => q.eq("logId", logId).eq("level", level).eq("index", index))
        .first();
      if (!r) throw cryptoFailed("internal");
      return r.hash as Bytes;
    },
    putLogNode(level, index, hash) {
      w().insert("kt_log_nodes", { logId, level, index, hash });
    },
    epoch(index): KtStoredEpoch | null {
      const r = db
        .query("kt_epochs")
        .withIndex("by_index", (q) => q.eq("logId", logId).eq("index", index))
        .first();
      if (!r) return null;
      const meta = typeof r.cost === "number" && typeof r.bytes === "number" ? { cost: r.cost, bytes: r.bytes } : {};
      return { index, mapRoot: r.mapRoot as Bytes, timestamp: r.timestamp as number, ...meta };
    },
    putEpoch(leaf, meta) {
      w().insert("kt_epochs", { logId, index: leaf.index, mapRoot: leaf.mapRoot, timestamp: leaf.timestamp, ...(meta ? { cost: meta.cost, bytes: meta.bytes } : {}) });
    },
    entry(chain, entity) {
      const r = db
        .query("kt_entries")
        .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
        .first();
      entryIds.set(entryKey(chain, entity), r ? r._id : null);
      return r ? toEntry(r) : null;
    },
    putEntry(chain, entity, e) {
      const k = entryKey(chain, entity);
      const known = entryIds.get(k);
      const id =
        known !== undefined
          ? known
          : (db
              .query("kt_entries")
              .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
              .first()?._id ?? null);
      if (id) w().patch(id, entryRow(e));
      else entryIds.set(k, w().insert("kt_entries", { logId, chain, entity, ...entryRow(e) }));
    },
    updates(index): KtStoredUpdate[] {
      return db
        .query("kt_updates")
        .withIndex("by_epoch", (q) => q.eq("logId", logId).eq("index", index))
        .collect()
        .map((r) => ({ chain: r.chain as SigchainName, entity: r.entity as string, old: r.old ? toEntry(r.old as Record<string, unknown>) : null, next: toEntry(r.next as Record<string, unknown>), proof: r.proof as Bytes }));
    },
    putUpdate(index, ord, u) {
      w().insert("kt_updates", { logId, index, ord, chain: u.chain, entity: u.entity, ...(u.old ? { old: entryRow(u.old) } : {}), next: entryRow(u.next), proof: u.proof });
    },
    signingKey() {
      const r = db
        .query("kt_log_keys")
        .withIndex("by_log", (q) => q.eq("logId", logId))
        .first();
      if (r) return { suite: r.suite as SignatureSuite, secretKey: r.secretKey as Bytes };
      const suite = configOf(ctx)?.suite ?? "classic";
      const k = generateSigningKeyPair(suite);
      w().insert("kt_log_keys", { logId, suite, secretKey: k.secretKey });
      return { suite, secretKey: k.secretKey };
    },
    checkpoint(chain, entity) {
      const r = byEntity("kt_state", chain, entity);
      return r ? (r.checkpoint as SigchainCheckpoint) : null;
    },
    putCheckpoint(chain, entity, cp) {
      const r = byEntity("kt_state", chain, entity);
      if (r) w().patch(r._id, { checkpoint: cp });
      else w().insert("kt_state", { logId, chain, entity, checkpoint: cp });
    },
    held(chain, entity): KtHeld | null {
      const r = byEntity("kt_blocked", chain, entity);
      return r ? { chainGen: r.chainGen as number, seq: r.seq as number } : null;
    },
    // KtChainSource
    head: (_chain, entity) => head(chainRow(entity)),
    genHead: (_chain, entity, chainGen) => head(chainRow(entity, chainGen)),
    linkHead: (_chain, entity, chainGen, seq) => head(chainRow(entity, chainGen, seq)),
    links: (_chain, entity, chainGen, fromSeq, toSeq): SignedLink[] =>
      toSeq < fromSeq
        ? []
        : db
            .query(table)
            .withIndex("by_pos", (q) => q.eq(key, entity).eq("chainGen", chainGen).gte("seq", fromSeq).lte("seq", toSeq))
            .order("asc")
            .take(toSeq - fromSeq + 1)
            .map((r) => ({ body: r.body as Bytes, sigs: r.sigs as Bytes[] })),
  };
}

// ------------------------------------------------------------------------------------------ the append hooks

/**
 * A witness's policy as kept in its relay row, if it came from the witness's CURRENT url and was checked against its
 * CURRENT signing-key pin (another pin at the same id and URL has seen none yet).
 */
function keptPolicy(r: Row | null, w: KtWitnessRef): KtWitnessPolicy | null {
  const p = r?.policy;
  if (typeof p !== "object" || p === null) return null;
  return r?.policyUrl === w.url && ((r.policyKeyId as string | undefined) ?? "") === pinIdOf(w) ? (p as KtWitnessPolicy) : null;
}

/**
 * Each configured witness's policy as `kt.submit` last saw it for this log, from that witness's URL NOW (null: not
 * seen yet, or seen from another URL: a replaced witness's policy never applies to the new one). Empty: no witness.
 */
function seenPolicies(ctx: KtCtx, logId: string): (KtWitnessPolicy | null)[] {
  const ws = witnessesOf(configOf(ctx));
  if (ws.length === 0) return [];
  return ws.map((w) => keptPolicy(relayRow(ctx.db as LooseReader, logId, w.id), w));
}
/** The policies seen so far (the append gates harden by every one of them). */
const seenSoFar = (ctx: KtCtx, logId: string): KtWitnessPolicy[] => seenPolicies(ctx, logId).filter((p): p is KtWitnessPolicy => p !== null);
/** The install's bounds hardened by every witness policy seen. */
function hardenedBySeen(limits: KtLimits, seen: readonly KtWitnessPolicy[]): KtLimits | null {
  let out: KtLimits | null = limits;
  for (const p of seen) out = out ? ktHardenedLimits(out, p) : null;
  return out;
}

/**
 * The admission policy and time the `append` checks a user generation's first link with: the install's (never the
 * legacy window), stricter where a witness's seen policy is, at the latest time the link can be published.
 */
function appendAdmission(ctx: KtCtx, cfg: KtConfig, seen: readonly KtWitnessPolicy[]): { policy: KtAdmissionPolicy; at: number } {
  const { legacyUntil: _legacy, ...policy } = admissionOf(cfg);
  if (seen.some((p) => p.requireInitAssertion === true)) policy.requireInitAssertion = true;
  return { policy, at: ctx.now + (cfg.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS) + KT_ASSERTION_MARGIN_MS };
}

/**
 * The server's check of a user generation's first link (`init` / `recovery_reset`) with `config.kt`: the witness's
 * own rule (`ktAssertionRefusal`) at the latest time the link can be published (`now + batchDelayMs +
 * KT_ASSERTION_MARGIN_MS`; never the legacy window: a new link always carries its assertion), and, once `kt.submit`
 * saw the witness's policy, its stricter parts (an `init` assertion it requires; an issuer key it must hold too). True
 * when refused. A no-op without `config.kt`.
 */
export function ktAssertionRefused(ctx: KtCtx, link: ParsedLink, logId?: string): boolean {
  const cfg = configOf(ctx);
  if (!cfg || link.chain !== "user" || link.seq !== 1) return false;
  const e = link.event as UserEvent;
  if (e.type !== "recovery_reset" && e.type !== "init") return false;
  const seen = logId ? seenSoFar(ctx, logId) : [];
  const { policy, at } = appendAdmission(ctx, cfg, seen);
  if (ktAssertionRefusal(e, { entity: link.entity, chainGen: link.chainGen }, policy, at) !== null) return true;
  // Every witness whose policy was seen must hold the issuer's key too (same keyId), or it would refuse the epoch: one
  // that holds none for the issuer refuses the append as one with another key does (a witness not seen yet is judged
  // once seen, by the batch, as with one witness).
  const a = e.assertion;
  const own = (o: object | undefined, k: string) => (o !== undefined && Object.prototype.hasOwnProperty.call(o, k) ? (o as Record<string, unknown>)[k] : undefined);
  const key = a ? (own(cfg.idpKeys, a.issuer) as SignatureKey | undefined) : undefined;
  if (a && key) {
    const kid = hex(signingKeyId(key));
    return seen.some((p) => own(p.idpKeyIds, a.issuer) !== kid);
  }
  return false;
}

/**
 * With `config.kt`, an org `recovery_reset` WITHOUT its quorum (the `orgResetWithoutQuorum` valve) is refused when
 * a witness `kt.submit` reached does not take one (`orgResetWithoutQuorum: false` in its policy): it would refuse
 * that epoch forever. One witness not relayed yet: allowed, the README's pairing applies. Several witnesses: every one
 * of them must have been seen taking it (one not seen yet fails closed: the others' word says nothing of it).
 */
export function ktValveRefused(ctx: KtCtx, logId: string): boolean {
  if (!configOf(ctx)) return false;
  const seen = seenPolicies(ctx, logId);
  if (seen.length > 1) return seen.some((p) => p === null || p.orgResetWithoutQuorum !== true);
  return seen.some((p) => p !== null && p.orgResetWithoutQuorum !== true);
}

const PUBLISH = "kt:publish";
const SUBMIT = "kt:submit";
const RELAYED = "kt:relayed";
const CONFIRM = "kt:confirmCreator";

/**
 * An org's first link of a generation with `config.kt` and the replicated directory (the `users` replica is in every
 * shard): its `creatorMasterKey` must be the creator's current Master Identity Key or their generation's root, as the
 * directory holds them. True when refused. (Sharded directory, or a replica that has no copy yet: nothing to compare
 * here; the batch waits for the witness to confirm the key instead.)
 */
function creatorRefused(ctx: KtCtx, logId: string, e: Extract<OrgEvent, { type: "org_init" | "recovery_reset" }>): boolean {
  if (rootOf(ctx).directoryMode === "sharded") return false;
  const db = ctx.db as LooseReader;
  const sum = db
    .query("users")
    .withIndex("by_user", (q) => q.eq("userId", e.creatorUserId))
    .first();
  // No copy yet (the replica lags a brand-new user): nothing to compare; the batch waits for the witness anyway.
  if (!sum) return false;
  const kid = signingKeyId(e.creatorMasterKey);
  if (constantTimeEqual(sum.masterKeyId as Bytes, kid)) return false;
  const first = db
    .query("user_sigchain")
    .withIndex("by_pos", (q) => q.eq("userId", e.creatorUserId).eq("chainGen", sum.chainGen as number).eq("seq", 1))
    .first();
  let rootMatches = false;
  try {
    const root = first ? (parseSigchainLink({ body: first.body as Bytes, sigs: first.sigs as Bytes[] }, "user").event as { masterKey?: SignatureKey }).masterKey : undefined;
    rootMatches = root !== undefined && constantTimeEqual(signingKeyId(root), kid);
  } catch {
    rootMatches = false;
  }
  if (rootMatches) return false;
  // Neither: the replica may only lag the creator's own chain (an `upgrade_pq` or a reset just appended). With a
  // witness, an org the log never mapped waits for the witness to confirm the key (`kt_waiting`, nothing published
  // before; a wrong key's way out is an org reset naming the right one, its first entry). An ADMITTED org's reset is
  // still refused: waiting would hold the org's log until the key is admitted (retry once the replica has it).
  if (hasWitness(configOf(ctx))) {
    const mapped = db
      .query("kt_entries")
      .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", "org").eq("entity", e.orgId))
      .first();
    if (!mapped) return false;
  }
  return true;
}

/**
 * Called by every chain append of the component (same transaction, after the insert and after the append's own rule
 * checks, `checkUserLink` / `checkOrgLink`: a refusal aborts it): an org creator's key (`creator`), a `jti` another generation
 * start of the log took (`replay`), the generation's length (`links`); then records the `jti`, marks the entity pending
 * and schedules a batch if none is (and, for a new log with a witness, a relay that fetches the witness's policy
 * before the first batch). Returns the refusal, or null. A no-op unless the install sets `config.kt`. 2–3 rows the
 * first time an entity is pending in a batch window.
 */
export function ktOnAppend(ctx: KtCtx, logId: string, chain: SigchainName, entity: string, link?: ParsedLink, checkpointBytes?: number): string | null {
  const cfg = configOf(ctx);
  if (!cfg) return null;
  const db = ctx.db as LooseDb;
  let prio = 1;
  if (link) {
    const limits = hardenedBySeen(ktLimitsOf(cfg), seenSoFar(ctx, logId)) ?? ktLimitsOf(cfg);
    if (link.seq > limits.linksPerGeneration) return "links";
    // The generation's checkpoint bound (`ktCheckpointGrowth`, counted by the caller in `org_state` / the user
    // summary): a link that could take it over the cap is refused here, so a batch never meets a checkpoint it cannot
    // store (B1 of the third review: the engine's 2 MiB per document, the witness's 2 MB SQLite row). A reset starts
    // the count again.
    if (checkpointBytes !== undefined && checkpointBytes > KT_CHECKPOINT_MAX_BYTES) return "checkpoint";
    // One link alone must fit an epoch (`epochBytes`, from the witness's body cap): a bigger one would be an epoch the
    // witness refuses (413) at the same size forever. Only a non-default `limits.linkBody` reaches this.
    if (ktLinkBytes(link) > limits.epochBytes) return "size";
    if (link.seq === 1) {
      prio = 0;
      const e = link.event as UserEvent | OrgEvent;
      if (chain === "org" && (e.type === "org_init" || e.type === "recovery_reset") && creatorRefused(ctx, logId, e as Extract<OrgEvent, { type: "org_init" | "recovery_reset" }>)) return "creator";
      // The reset of an org blocked midway in the generation it replaces (SF4): the batch counts its quorum against the
      // admins of the checkpoint it holds (the admitted head), the server above against the real head's. Refused here
      // when the batch's own check would block it (`reset`), so the admins can name approvers both count, or use the
      // valve, before the generation is taken.
      if (chain === "org" && e.type === "recovery_reset" && link.chainGen > 1 && heldResetRefused(ctx, logId, entity, link)) return "reset";
      // Only an assertion the append's own admission check verified reserves its `jti` (`ktCheckedAssertion`, as the
      // batch does): an unchecked optional one on an `init` never takes a `jti` another generation will need.
      const a = chain === "user" ? ktCheckedAssertion(e as UserEvent, appendAdmission(ctx, cfg, seenSoFar(ctx, logId)).policy, ctx.now) : null;
      if (a) {
        const taken = db
          .query("kt_jtis")
          .withIndex("by_jti", (q) => q.eq("logId", logId).eq("issuer", a.issuer).eq("jti", a.jti))
          .first();
        if (taken && !(taken.entity === entity && taken.chainGen === link.chainGen)) return "replay";
        if (!taken) db.insert("kt_jtis", { logId, issuer: a.issuer, jti: a.jti, entity, chainGen: link.chainGen });
      }
    }
  }
  const p = db
    .query("kt_pending")
    .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
    .first();
  if (!p) db.insert("kt_pending", { logId, chain, entity, prio });
  else if ((p.prio as number) > prio) db.patch(p._id, { prio });
  // A new link of an entity waiting for its creator: back to pending (the batch decides again).
  const waiting = db
    .query("kt_waiting")
    .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
    .first();
  if (waiting) db.delete(waiting._id);
  const r = logRow(db, logId);
  const delay = cfg.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  // Due at `scheduledAt + delay`; still not run `STALE_SCHEDULE_MS` after that: it failed, schedule it again, smaller.
  if (r?.scheduled === true && ctx.now - ((r.scheduledAt as number | undefined) ?? 0) < delay + STALE_SCHEDULE_MS) return null;
  const failures = r?.scheduled === true ? ((r.failures as number | undefined) ?? 0) + 1 : ((r?.failures as number | undefined) ?? 0);
  if (r) db.patch(r._id, { scheduled: true, scheduledAt: ctx.now, failures });
  else {
    db.insert("kt_log", { logId, treeSize: 0, timestamp: 0, scheduled: true, scheduledAt: ctx.now, failures: 0 });
    // The witnesses' policies before the first batch (the append gates above read them): one relay per witness.
    if (hasWitness(cfg)) ctx.scheduler?.runAfter(0, SUBMIT, { logId });
  }
  ctx.scheduler?.runAfter(delay, PUBLISH, { logId, ...(failures > 0 ? { shrink: failures } : {}) });
  return null;
}

// ------------------------------------------------------------------------------------------------ functions

const { query, mutation, action } = componentBuilders();
const anyValue = v.any();

/** Pending rows a batch reads (it maps what its budget allows; the rest stays pending, in order). */
const PENDING_PER_BATCH = 512;

/**
 * What `kt.submit` reports to `kt.relayed`. `diverged`: the witness holds a head this log does not (`ahead`: a larger
 * size, a log restored from an older backup; `equivocation`: another STH at the same size): an error for the
 * operator, never retried nor reported as caught up.
 */
/** The policy differences the batch and relay adapt to (`ktHardenedLimits`: the smaller bound wins), never a gate. */
const HARDENING: ReadonlySet<string> = new Set(["costPerSubmission", "maxBodyBytes", "epochsPerSubmission", "updatesPerEpoch", "linksPerUpdate"]);

type RelayOutcome = {
  status: "ok" | "backlog" | "unavailable" | "refused" | "config" | "diverged";
  code?: string;
  reason?: string;
  witnessSize?: number;
  policy?: KtWitnessPolicy;
  mismatch?: string;
  /** The witness answered, but not its policy (`GET /policy` failed or was malformed). */
  policyFailed?: boolean;
  /** When `policy` was read (the action's clock). */
  policyReadAt?: number;
  /** The witness's cosignature of its head, when it has a key, and the tree size it was given for (`witnessSize`). */
  cosig?: WitnessCosig;
  cosigSize?: number;
  /** Whether the witness holds this log's current head (even when a policy mismatch reports `config`). */
  caughtUp?: boolean;
};

/** Whether the batch would block this org reset now (its log holds the replaced generation blocked midway). */
function heldResetRefused(ctx: KtCtx, logId: string, entity: string, link: ParsedLink): boolean {
  const db = ctx.db as LooseReader;
  const byEntity = (t: string) =>
    db
      .query(t)
      .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", "org").eq("entity", entity))
      .first();
  const held = byEntity("kt_blocked");
  if (!held || (held.chainGen as number) !== link.chainGen - 1) return false;
  const entry = byEntity("kt_entries");
  const st = byEntity("kt_state");
  if (!entry || !st || (entry.chainGen as number) !== link.chainGen - 1) return false;
  const v = ktCheckStep(st.checkpoint as SigchainCheckpoint, "org", entity, toEntry(entry), { chainGen: link.chainGen, latestSeq: 1, latestSigchainHash: link.hash }, [{ body: link.body, sigs: link.sigs }], batchPolicy(ctx, logId).policy, ctx.now);
  return !v.ok;
}

/** The waiting org steps' creator keys of `userId` (what `kt.confirmCreator` asks the witness about), distinct. */
function waitingKeys(db: LooseReader, logId: string, userId: string): { rows: Row[]; keyIds: Bytes[] } {
  const rows = db
    .query("kt_waiting")
    .withIndex("by_creator", (q) => q.eq("logId", logId).eq("creatorUserId", userId))
    .collect();
  const keyIds: Bytes[] = [];
  for (const r of rows) if (!keyIds.some((k) => constantTimeEqual(k, r.creatorKeyId as Bytes))) keyIds.push(r.creatorKeyId as Bytes);
  return { rows, keyIds };
}

/**
 * Starts the creator's confirmation chain unless one is alive (`kt_confirm`: one per creator, N1 of the third
 * review). A chain whose due run is `CONFIRM_STALE_MS` late failed and is replaced (a new token: the old one stops).
 */
function startConfirm(ctx: KtCtx, logId: string, userId: string): void {
  const db = ctx.db as LooseDb;
  const row = db
    .query("kt_confirm")
    .withIndex("by_user", (q) => q.eq("logId", logId).eq("userId", userId))
    .first();
  if (row && ctx.now <= (row.due as number) + CONFIRM_STALE_MS) return;
  const token = `${ctx.now}`;
  if (row) db.replace(row._id, { logId, userId, token, due: ctx.now });
  else db.insert("kt_confirm", { logId, userId, token, due: ctx.now });
  ctx.scheduler?.runAfter(0, CONFIRM, { logId, userId, token, keyIds: waitingKeys(db, logId, userId).keyIds.slice(0, 16) });
}

/**
 * The relay's client of one witness (its URL, the env's secret, the timeout, its pinned key), or why there is none.
 * With a pinned key, only that witness's signed policy and cosigned heads are taken (`httpWitness({ witnessKey })`).
 */
function relayWitness(cfg: KtConfig, w: KtWitnessRef, env: Record<string, unknown> | undefined): KeyTransparencyWitness | "url" | "secret" {
  const secret = env?.[w.secretEnv];
  // The reference witness refuses an anonymous submitter: without the secret, nothing to retry until it is set.
  if (typeof secret !== "string" || secret.length === 0) return "secret";
  const timeoutMs = cfg.witnessTimeoutMs !== undefined && Number.isSafeInteger(cfg.witnessTimeoutMs) && cfg.witnessTimeoutMs > 0 ? cfg.witnessTimeoutMs : ktWitnessTimeoutMs(KT_LIMITS.costPerSubmission);
  try {
    // The relay keeps cosignatures for clients (who age them by their own clock): signature and STH checked here.
    return httpWitness(w.url, { headers: { authorization: `Bearer ${secret}` }, timeoutMs, ...(w.key ? { witnessKey: w.key, witnessId: w.id, checkCosigTime: false } : {}) });
  } catch {
    return "url";
  }
}

/**
 * Whether a witness's new policy is LOOSER than the one kept (#203): an issuer key gained (or changed),
 * `requireInitAssertion` dropped, `legacyUntil` later (or new) AND still ahead of `now` (an expired window admits
 * nothing: no retry), the org valve opened. Then entities it blocked may pass.
 */
export function ktPolicyRelaxed(prev: KtWitnessPolicy, next: KtWitnessPolicy, now: number): boolean {
  const pk = prev.idpKeyIds ?? {};
  const nk = next.idpKeyIds ?? {};
  if (Object.keys(nk).some((k) => pk[k] !== nk[k])) return true;
  if (prev.requireInitAssertion === true && next.requireInitAssertion === false) return true;
  const pl = typeof prev.legacyUntil === "number" ? prev.legacyUntil : null;
  const nl = typeof next.legacyUntil === "number" ? next.legacyUntil : null;
  if (nl !== null && nl > now && (pl === null || nl > pl)) return true;
  return prev.orgResetWithoutQuorum !== true && next.orgResetWithoutQuorum === true;
}

/** The most blocked entities one `kt.unblock` (or one policy relaxation) puts back in the queue. */
export const KT_UNBLOCK_MAX = 500;
const KT_UNBLOCK_DEFAULT = 100;
/** The block reasons a relaxed policy may resolve (retried by `kt.relayed` on its own). */
const RELAXABLE = ["assertion", "expired", "links"] as const;

/** What `kt.unblock` takes (see `ktUnblockRows`). */
export type KtUnblockArgs = { logId: string; chain?: "user" | "org"; entity?: string; expectedChainGen?: number; expectedSeq?: number; reason?: string; limit?: number };

/**
 * Puts blocked entities back in the queue (#203): ONE entity (`chain` + `entity`, with an optional compare-and-set on
 * the hold, `expectedChainGen` / `expectedSeq`: another hold is left alone), or up to `limit` (default 100, at most
 * `KT_UNBLOCK_MAX`) blocked for `reason`. Deletes only their `kt_blocked` rows, marks them pending first in line
 * (`prio` 0) and schedules a batch: never an entry, a checkpoint or the log itself. The batch checks each step again
 * under the policy of now (`ktCheckStep`): one still invalid is blocked again, never published. Returns what it put
 * back. In bulk (`reason`) on a shard where `kt_blocked.by_reason` is still backfilling, the engine's `IndexNotReady`
 * goes to the caller unchanged, nothing written: retry once the index is built (a partial scan could skip holds).
 */
export function ktUnblockRows(ctx: KtCtx, a: KtUnblockArgs): { unblocked: number; entities: { chain: string; entity: string }[] } {
  const none = { unblocked: 0, entities: [] };
  if (!configOf(ctx)) return none;
  const db = ctx.db as LooseDb;
  const single = a.entity !== undefined;
  if (single ? a.chain !== "user" && a.chain !== "org" : typeof a.reason !== "string" || a.reason.length === 0) throw invalidInput("id", "format");
  if (a.limit !== undefined && !Number.isSafeInteger(a.limit)) throw invalidInput("id", "range");
  const limit = Math.min(Math.max(1, a.limit ?? KT_UNBLOCK_DEFAULT), KT_UNBLOCK_MAX);
  let rows: Row[];
  if (single) {
    const r = db
      .query("kt_blocked")
      .withIndex("by_entity", (q) => q.eq("logId", a.logId).eq("chain", a.chain!).eq("entity", a.entity!))
      .first();
    if (!r || r.chain !== a.chain || r.entity !== a.entity) return none;
    if ((a.expectedChainGen !== undefined && r.chainGen !== a.expectedChainGen) || (a.expectedSeq !== undefined && r.seq !== a.expectedSeq)) return none;
    rows = [r];
  } else
    rows = db
      .query("kt_blocked")
      .withIndex("by_reason", (q) => q.eq("logId", a.logId).eq("reason", a.reason!))
      .take(limit);
  return requeue(ctx, a.logId, live(db, a.logId, rows));
}

/**
 * The holds the map has not moved past: one of a generation below the entity's mapped one (or at or below its mapped
 * seq) was superseded (the batch clears it; a hold only moves up). Such a stale hold is deleted, never requeued.
 */
function live(db: LooseDb, logId: string, rows: Row[]): Row[] {
  return rows.filter((r) => {
    const e = db
      .query("kt_entries")
      .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", r.chain as string).eq("entity", r.entity as string))
      .first();
    const gen = r.chainGen as number;
    if (!e || (e.chainGen as number) < gen || ((e.chainGen as number) === gen && (e.latestSeq as number) < (r.seq as number))) return true;
    db.delete(r._id);
    return false;
  });
}

/** Deletes these holds, marks their entities pending (first in line) and schedules a batch. */
function requeue(ctx: KtCtx, logId: string, rows: Row[]): { unblocked: number; entities: { chain: string; entity: string }[] } {
  const db = ctx.db as LooseDb;
  const entities: { chain: string; entity: string }[] = [];
  for (const r of rows) {
    const chain = r.chain as string;
    const entity = r.entity as string;
    db.delete(r._id);
    const p = db
      .query("kt_pending")
      .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
      .first();
    if (!p) db.insert("kt_pending", { logId, chain, entity, prio: 0 });
    else if ((p.prio as number) > 0) db.patch(p._id, { prio: 0 });
    entities.push({ chain, entity });
  }
  // A batch now (the log's own row is left as it is: a batch scheduled meanwhile simply finds less to do).
  if (entities.length > 0) ctx.scheduler?.runAfter(0, PUBLISH, { logId });
  return { unblocked: entities.length, entities };
}

/** The engine's `IndexNotReady`: an index added to an existing table is still backfilling. */
const indexNotReady = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === "IndexNotReady";
/** How many holds the automatic retry reads while `kt_blocked.by_reason` is still backfilling (by entity instead). */
const KT_UNBLOCK_SCAN = 1000;

/**
 * After a witness's policy relaxed: up to `KT_UNBLOCK_DEFAULT` entities blocked for a reason it may resolve, retried.
 * While `by_reason` is still backfilling (a shard upgraded with holds), the log's first `KT_UNBLOCK_SCAN` holds are read
 * by entity instead: best effort, never an error out of `kt.relayed` (`kt.unblock` does the rest).
 */
function retryRelaxable(ctx: KtCtx, logId: string): number {
  const db = ctx.db as LooseReader;
  const rows: Row[] = [];
  try {
    for (const reason of RELAXABLE) {
      if (rows.length >= KT_UNBLOCK_DEFAULT) break;
      rows.push(
        ...db
          .query("kt_blocked")
          .withIndex("by_reason", (q) => q.eq("logId", logId).eq("reason", reason))
          .take(KT_UNBLOCK_DEFAULT - rows.length),
      );
    }
  } catch (e) {
    if (!indexNotReady(e)) throw e;
    rows.length = 0;
    const relaxable: readonly string[] = RELAXABLE;
    for (const r of db
      .query("kt_blocked")
      .withIndex("by_entity", (q) => q.eq("logId", logId))
      .take(KT_UNBLOCK_SCAN))
      if (rows.length < KT_UNBLOCK_DEFAULT && relaxable.includes(r.reason as string)) rows.push(r);
  }
  return requeue(ctx, logId, live(ctx.db as LooseDb, logId, rows)).unblocked;
}

/**
 * Why a witness would refuse this epoch however it is sent (its bounds: `updatesPerEpoch`, `linksPerUpdate`, the cost of
 * its links over `costPerSubmission`), or null. `p`: the witness's policy as read; `own`: the install's bounds hardened
 * by it (null: below what one epoch needs, its own `costPerSubmission` then).
 */
function misfitOf(e: KtSubmission["epochs"][number], p: KtWitnessPolicy | undefined, own: KtLimits | null): "updatesPerEpoch" | "linksPerUpdate" | "costPerSubmission" | null {
  if (!p) return null;
  if (typeof p.updatesPerEpoch === "number" && e.updates.length > p.updatesPerEpoch) return "updatesPerEpoch";
  if (typeof p.linksPerUpdate === "number" && e.updates.some((u) => u.links.length > p.linksPerUpdate!)) return "linksPerUpdate";
  const max = own?.costPerSubmission ?? p.costPerSubmission;
  if (typeof max === "number") {
    let cost = 0;
    for (const u of e.updates) for (const l of u.links) cost += ktLinkCost(l);
    if (cost > max) return "costPerSubmission";
  }
  return null;
}

/** The bytes of a submission's body as the relay sends it (`httpWitness`: Ember's tagged JSON, UTF-8). */
const bodyBytes = (sub: KtSubmission): number => utf8(encodeJson(sub)).length;

/** A witness's submission bounds, as the relay passes them to `kt.submission` (from its policy). */
const vBounds = v.object({
  costPerSubmission: v.optional(v.number()),
  maxBodyBytes: v.optional(v.number()),
  epochsPerSubmission: v.optional(v.number()),
  updatesPerEpoch: v.optional(v.number()),
  linksPerUpdate: v.optional(v.number()),
});
type KtBounds = { costPerSubmission?: number; maxBodyBytes?: number; epochsPerSubmission?: number; updatesPerEpoch?: number; linksPerUpdate?: number };
const boundsOf = (p: KtWitnessPolicy): KtBounds => {
  const out: KtBounds = {};
  for (const f of ["costPerSubmission", "maxBodyBytes", "epochsPerSubmission", "updatesPerEpoch", "linksPerUpdate"] as const) if (typeof p[f] === "number") out[f] = p[f];
  return out;
};

/**
 * Packing bounds for existing historical epochs (`kt.submission`), separate from `ktHardenedLimits`'s publication
 * gate: even when a witness advertises bounds below what publishing new epochs requires (e.g. `costPerSubmission: 1`
 * or `maxBodyBytes < 1 MiB`), historical submissions still stay under that witness's aggregate cost/body/link limits
 * rather than falling back to the install's defaults.
 */
function packingLimits(mine: KtLimits, seen: KtBounds | null): KtLimits {
  if (!seen) return mine;
  let out = mine;
  const bounds = [
    ["epochsPerSubmission", seen.epochsPerSubmission],
    ["updatesPerEpoch", seen.updatesPerEpoch],
    ["linksPerStep", seen.linksPerUpdate],
  ] as const;
  for (const [f, w] of bounds) {
    if (w !== undefined && Number.isSafeInteger(w) && w >= 1 && w < out[f]) out = { ...out, [f]: w };
  }
  const c = seen.costPerSubmission;
  if (c !== undefined && Number.isSafeInteger(c) && c >= 1 && c < out.costPerSubmission) {
    out = { ...out, costPerSubmission: c, costPerEpoch: Math.min(out.costPerEpoch, c) };
  }
  const b = seen.maxBodyBytes;
  if (b !== undefined && Number.isSafeInteger(b) && b >= 1) {
    const sb = Math.floor((b * 3) / 8);
    if (sb < out.submissionBytes) out = { ...out, submissionBytes: sb, epochBytes: Math.min(out.epochBytes, sb) };
  }
  return out;
}

/** The `kt.*` functions of `e2eeComponent`. */
export const ktFunctions = {
  /**
   * Runs one batch for `logId` in this shard (scheduled by the append hook; also callable to publish now). Returns the
   * epochs published, the entities it left pending, those it blocked or set waiting, and whether more are pending
   * (then another batch is already scheduled). `shrink`: the budget is halved that many times (a rescheduled failed
   * batch), never below `KT_BATCH_FLOOR`, and kept for the follow-up batches until one publishes.
   */
  publish: mutation({
    args: { logId: v.string(), shrink: v.optional(v.number()) },
    returns: v.object({ epochs: v.number(), pending: v.number(), blocked: v.number(), waiting: v.number(), more: v.boolean(), treeSize: v.number() }),
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseDb;
      const cfg = rootOf(c).kt;
      const bp = batchPolicy(c, a.logId);
      if (bp.gate) {
        // Nothing the witness's policy has not been seen to take is published (SF3): the pending rows stay, the relay
        // fetches the policy (unless it is already retrying) and `kt.relayed` schedules a batch once it sees one.
        const row = logRow(db, a.logId);
        if (row) db.patch(row._id, { scheduled: false, scheduledAt: c.now, gate: bp.gate });
        // Only a policy not seen yet asks the relay now (that witness's, unless it is already retrying); a seen one that
        // gates (another `directoryMode`, lower limits) is re-read by the relay's own backoff, never by a batch (that
        // would loop: publish ⇄ submit ⇄ relayed).
        if (bp.gate === "policy") {
          for (const w of witnessesOf(cfg)) {
            const relay = relayRow(db, a.logId, w.id);
            // (A retry still pending for a FORMER URL or pin of that witness holds nothing back: ask the current one.)
            const retry = retryOf(relay, w);
            if (keptPolicy(relay, w) || (retry !== undefined && retry > c.now)) continue;
            c.scheduler?.runAfter(0, SUBMIT, { logId: a.logId, witnessId: w.id });
          }
        }
        const n = db.query("kt_pending").withIndex("by_order", (q) => q.eq("logId", a.logId)).take(PENDING_PER_BATCH).length;
        return { epochs: 0, pending: n, blocked: 0, waiting: 0, more: false, treeSize: (row?.treeSize as number | undefined) ?? 0 };
      }
      const store = rowsOf(db, a.logId, true, c);
      const shrink = Math.min(Math.max(0, Math.floor(a.shrink ?? 0)), 10);
      // In arrival order, a generation's first link first (`prio` 0); a smaller batch reads fewer.
      const pendingRows = db
        .query("kt_pending")
        .withIndex("by_order", (q) => q.eq("logId", a.logId))
        .take(Math.max(8, PENDING_PER_BATCH >> shrink));
      const scaled = (n: number, floor: number) => Math.max(floor, Math.floor(n / 2 ** shrink) - pendingRows.length);
      const budget = { reads: scaled(KT_BATCH_BUDGET.reads, KT_BATCH_FLOOR.reads), writes: scaled(KT_BATCH_BUDGET.writes, KT_BATCH_FLOOR.writes) };
      // Confirmed by EVERY witness configured now (at its current URL and signing-key pin).
      const ws = witnessesOf(cfg);
      const confirmed = (userId: string, keyId: Bytes) => {
        const rows = db
          .query("kt_creators")
          .withIndex("by_user", (q) => q.eq("logId", a.logId).eq("userId", userId))
          .collect();
        return ws.every((w) => {
          const pin = pinIdOf(w);
          return rows.some((r) => rowWitness(r) === w.id && r.witnessUrl === w.url && ((r.policyKeyId as string | undefined) ?? "") === pin && constantTimeEqual(r.keyId as Bytes, keyId));
        });
      };
      const res = publishBatch(
        store,
        store,
        a.logId,
        pendingRows.map((r) => ({ chain: r.chain as SigchainName, entity: r.entity as string })),
        c.now,
        {
          limits: bp.limits,
          budget,
          admission: bp.policy.admission,
          ...(bp.policy.orgResetWithoutQuorum ? { orgResetWithoutQuorum: true } : {}),
          // With witnesses, an org's first link of a generation waits for all of them to know the creator's key.
          ...(ws.length > 0 ? { creatorKnown: confirmed } : {}),
          jtiTaken: (issuer, jti, _chain, entity, chainGen) => {
            const t = db
              .query("kt_jtis")
              .withIndex("by_jti", (q) => q.eq("logId", a.logId).eq("issuer", issuer).eq("jti", jti))
              .first();
            return t !== null && !(t.entity === entity && t.chainGen === chainGen);
          },
          onJti: (x, _chain, entity, chainGen) => {
            const t = db
              .query("kt_jtis")
              .withIndex("by_jti", (q) => q.eq("logId", a.logId).eq("issuer", x.issuer).eq("jti", x.jti))
              .first();
            if (!t) db.insert("kt_jtis", { logId: a.logId, issuer: x.issuer, jti: x.jti, entity, chainGen });
          },
        },
      );
      const key = (chain: unknown, entity: unknown) => `${chain as string}\u0000${entity as string}`;
      const still = new Set(res.pending.map((p) => key(p.chain, p.entity)));
      // Rows this batch read and finished (mapped up to the head, nothing to map, blocked or waiting) are done; the
      // others, and every row it did not read, stay pending.
      for (const r of pendingRows) if (!still.has(key(r.chain, r.entity))) db.delete(r._id);
      const byEntity = (t: string, chain: string, entity: string) =>
        db
          .query(t)
          .withIndex("by_entity", (q) => q.eq("logId", a.logId).eq("chain", chain).eq("entity", entity))
          .first();
      // A hold a newer generation superseded goes first; then the new holds, never below the one kept (a hold that
      // moved down would let `nextStep` cycle between generations).
      for (const x of res.cleared) {
        const prev = byEntity("kt_blocked", x.chain, x.entity);
        if (prev) db.delete(prev._id);
      }
      for (const b of res.blocked) {
        const prev = byEntity("kt_blocked", b.chain, b.entity);
        const kept = prev ? { chainGen: prev.chainGen as number, seq: prev.seq as number } : null;
        if (kept && ktHigherHold(kept, b) === kept) continue;
        const doc = { logId: a.logId, chain: b.chain, entity: b.entity, chainGen: b.chainGen, seq: b.seq, reason: b.reason, at: c.now };
        if (prev) db.replace(prev._id, doc);
        else db.insert("kt_blocked", doc);
      }
      for (const wt of res.waiting) {
        const prev = byEntity("kt_waiting", wt.chain, wt.entity);
        if (prev && !(prev.creatorUserId === wt.creatorUserId && constantTimeEqual(prev.creatorKeyId as Bytes, wt.creatorKeyId))) db.delete(prev._id);
        if (!prev || prev.creatorUserId !== wt.creatorUserId || !constantTimeEqual(prev.creatorKeyId as Bytes, wt.creatorKeyId)) db.insert("kt_waiting", { logId: a.logId, chain: wt.chain, entity: wt.entity, creatorUserId: wt.creatorUserId, creatorKeyId: wt.creatorKeyId, at: c.now });
      }
      // One confirmation chain per creator, however many appends and batches meet it (N1).
      for (const userId of new Set(res.waiting.map((w) => w.creatorUserId))) startConfirm(c, a.logId, userId);
      const more =
        db
          .query("kt_pending")
          .withIndex("by_order", (q) => q.eq("logId", a.logId))
          .first() !== null;
      const row = logRow(db, a.logId);
      // A batch that publishes clears the failures; one that does not keeps them (and its smaller budget) while more is pending.
      const failures = res.epochs > 0 || !more ? 0 : Math.max(shrink, (row?.failures as number | undefined) ?? 0);
      if (row) db.patch(row._id, { scheduled: more, scheduledAt: c.now, failures, gate: undefined });
      if (more) c.scheduler?.runAfter(0, PUBLISH, { logId: a.logId, ...(failures > 0 ? { shrink: failures } : {}) });
      if (res.epochs > 0 && ws.length > 0) c.scheduler?.runAfter(0, SUBMIT, { logId: a.logId });
      return { epochs: res.epochs, pending: res.pending.length, blocked: res.blocked.length, waiting: res.waiting.length, more, treeSize: res.state?.treeSize ?? 0 };
    },
  }),
  /** The log's latest STH (null before the first batch). */
  sth: query({
    args: { logId: v.string() },
    returns: anyValue,
    handler: (ctx, a) => rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, false, ctx as unknown as KtCtx).state()?.sth ?? null,
  }),
  /**
   * What a client verifies an entity's head with (`verifyWithKt`): the latest STH, its last leaf and inclusion proof,
   * the entity's map proof and entry, and the consistency proof from `fromSize` (the client's pinned size).
   */
  proof: query({
    args: { logId: v.string(), chain: v.union(v.literal("user"), v.literal("org")), entity: v.string(), fromSize: v.optional(v.number()) },
    returns: anyValue,
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const b = proofBundle(rowsOf(c.db as LooseReader, a.logId, false, c), a.chain, a.entity, a.fromSize);
      if (!b) return b;
      // The configured witnesses' cosignatures of exactly this head (a client checks them against its own pins).
      // Each from its configured witness at that witness's CURRENT url (a replaced witness's is never served), and
      // only while a client would still take it (`KT_COSIG_MAX_AGE_MS`): a witness gone quiet leaves none, not a stale one.
      const cosigs: WitnessCosig[] = [];
      for (const w of witnessesOf(configOf(c))) {
        const r = relayRow(c.db as LooseReader, a.logId, w.id);
        if (r && r.cosigUrl === w.url && r.cosigSize === b.sth.treeSize && isWitnessCosig(r.cosig) && byPin(r.cosig, w) && cosigUsable(r.cosig, c.now)) cosigs.push(r.cosig);
      }
      return cosigs.length > 0 ? { ...b, cosigs } : b;
    },
  }),
  /** A consistency proof between two sizes (gossip between clients holding different STHs). */
  consistency: query({
    args: { logId: v.string(), from: v.number(), to: v.number() },
    returns: v.array(v.bytes()),
    handler: (ctx, a) => consistencyBetween(rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, false, ctx as unknown as KtCtx), a.from, a.to),
  }),
  /**
   * What a witness admits from `fromSize` (its `highestSth.treeSize`), bounded (`KtLimits.costPerSubmission`: the
   * links it carries, counted before reading them): relay it as is. Bounded by THAT witness's own bounds: `bounds`
   * (the policy the relay just read), else the policy kept for `witnessId`; neither: by every witness's (the
   * intersection the batch publishes under). `maxEpochs`: at most that many epochs (the relay's prefix of what fits).
   */
  submission: query({
    args: {
      logId: v.string(),
      fromSize: v.number(),
      witnessId: v.optional(v.string()),
      bounds: v.optional(vBounds),
      maxEpochs: v.optional(v.number()),
    },
    returns: anyValue,
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const store = rowsOf(c.db as LooseReader, a.logId, false, c);
      const cfg = configOf(c);
      const limits = ktLimitsOf(cfg);
      let own: KtLimits;
      if (a.bounds !== undefined) own = packingLimits(limits, a.bounds);
      else if (a.witnessId !== undefined) {
        const w = witnessesOf(cfg).find((x) => x.id === a.witnessId);
        own = w ? packingLimits(limits, keptPolicy(relayRow(c.db as LooseReader, a.logId, w.id), w)) : limits;
      } else own = seenSoFar(c, a.logId).reduce(packingLimits, limits);
      if (a.maxEpochs !== undefined && Number.isSafeInteger(a.maxEpochs) && a.maxEpochs >= 1) own = { ...own, epochsPerSubmission: Math.min(own.epochsPerSubmission, a.maxEpochs) };
      return submissionFrom(store, store, a.logId, a.fromSize, own);
    },
  }),
  /**
   * The policy kept for one configured witness (`witnessId`: read from its current URL, checked against its current
   * signing-key pin), or null: what `kt.submit` packs and checks a submission under when its own `GET /policy` failed,
   * the same bounds `kt.submission` applies for that witness.
   */
  relayPolicy: query({
    args: { logId: v.string(), witnessId: v.string() },
    returns: anyValue,
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const w = witnessesOf(configOf(c)).find((x) => x.id === a.witnessId);
      return w ? keptPolicy(relayRow(c.db as LooseReader, a.logId, w.id), w) : null;
    },
  }),
  /**
   * What the operator watches per log: the last relay of each witness (`relays`: status, the witness's refusal code
   * and reason, its size, a policy mismatch with the install, `diverged` when it holds a head this log does not;
   * `relay`: the first witness's, as before several), why batches publish nothing (`gate`), pending entities
   * (counted up to 1000), blocked ones and the ones waiting for their creator (first 100 each). With `kt.legacyUntil`
   * and epochs a witness has not admitted yet, `legacy` says until when the witnesses still apply the legacy rule
   * (`deadline`): an epoch that reaches one later is refused.
   */
  status: query({
    args: { logId: v.string() },
    returns: anyValue,
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseReader;
      const view = (r: Row | null) => (r ? { at: r.at, status: r.status, code: r.code, reason: r.reason, witnessSize: r.witnessSize, attempt: r.attempt, retryAt: r.retryAt, mismatch: r.mismatch, policyRevision: r.policyRevision, policyReadAt: r.policyReadAt } : null);
      const ws = witnessesOf(configOf(c));
      // Each witness's row as configured NOW (its URL and pin, `rowIsFor`): a former URL's or pin's progress, or a row
      // that cannot be matched, is unknown (null), so the legacy deadline counts that witness as not caught up.
      const current = (r: Row | null, w: KtWitnessRef) => (r && rowIsFor(r, w) ? r : null);
      const relays = ws.map((w) => ({ witnessId: w.id, url: w.url, relay: view(current(relayRow(db, a.logId, w.id), w)) }));
      const relay =
        ws.length > 0
          ? relays[0]!.relay
          : view(
              relayRow(db, a.logId, "default") ??
                db
                  .query("kt_relay")
                  .withIndex("by_log", (q) => q.eq("logId", a.logId))
                  .first(),
            );
      const pending = db.query("kt_pending").withIndex("by_order", (q) => q.eq("logId", a.logId)).take(1000).length;
      const blocked = db
        .query("kt_blocked")
        .withIndex("by_entity", (q) => q.eq("logId", a.logId))
        .take(100)
        .map((b) => ({ chain: b.chain, entity: b.entity, chainGen: b.chainGen, seq: b.seq, reason: b.reason, at: b.at }));
      const waiting = db
        .query("kt_waiting")
        .withIndex("by_entity", (q) => q.eq("logId", a.logId))
        .take(100)
        .map((b) => ({ chain: b.chain, entity: b.entity, creatorUserId: b.creatorUserId, at: b.at }));
      const lr = logRow(db, a.logId);
      const treeSize = (lr?.treeSize as number | undefined) ?? 0;
      const until = configOf(c)?.legacyUntil;
      const sizes = (ws.length > 0 ? relays.map((x) => x.relay) : [relay]).map((r) => (r?.witnessSize as number | undefined) ?? 0);
      const behind = treeSize > Math.min(...sizes);
      const legacy = until !== undefined && behind ? { until, deadline: until + KT_LEGACY_GRACE_MS } : null;
      // `gate`: why the last batch published nothing (`policy`, `directoryMode`, `limits`: see `batchPolicy`).
      return { treeSize, gate: (lr?.gate as string | undefined) ?? null, relay, relays, pending, blocked, waiting, legacy };
    },
  }),
  /**
   * Puts blocked entities back in the queue (`ktUnblockRows`, #203): one (`chain` + `entity`, optional CAS on the
   * hold's `expectedChainGen` / `expectedSeq`) or up to `limit` blocked for `reason`. Only `kt_blocked` rows are
   * deleted, the entities marked pending and a batch scheduled: the batch decides again under the policy of now.
   */
  unblock: mutation({
    args: {
      logId: v.string(),
      chain: v.optional(v.union(v.literal("user"), v.literal("org"))),
      entity: v.optional(v.string()),
      expectedChainGen: v.optional(v.number()),
      expectedSeq: v.optional(v.number()),
      reason: v.optional(v.string()),
      limit: v.optional(v.number()),
    },
    returns: v.object({ unblocked: v.number(), entities: v.array(v.object({ chain: v.string(), entity: v.string() })) }),
    handler: (ctx, a) => ktUnblockRows(ctx as unknown as KtCtx, a),
  }),
  /**
   * Records a relay's outcome for one witness (`kt.submit` calls it) and keeps that witness's relay going: a backlog
   * continues right away; a witness that is unreachable or refusing is retried with backoff (`RELAY_BACKOFF_MS`, one
   * retry chain per log and witness), whether or not anything is appended meanwhile, and so are a witness seen with a
   * policy that gates this install (`config` with a policy) and a divergence (`diverged`): both wait for the operator,
   * re-read slowly, never in a loop (a batch asks the relay only for a policy not seen yet), and a witness that answered
   * but not its policy (`policyFailed`, with or without one kept: the gated batch resumes once one comes, a relaxed one
   * retries what it blocked). No secret or a
   * bad URL (`config` without a policy) is not retried: it waits for the operator (the next batch relays again).
   * `witnessId` / `witnessUrl`: the witness the relay used (a policy is kept under its URL, and counts only while it is
   * that witness's configured one, under its current signing-key pin: `policyKeyId`, a relay under a former pin changes
   * nothing). A policy of a LOWER `revision` than the kept one never replaces it (equal: the later read wins); one that
   * relaxes the kept one retries the entities it may have blocked. Of two cosignatures of one witness, the higher
   * `cosigSize`, then the newer `timestamp`, is kept; a pinned witness caught up with one is refreshed every
   * `cosigRefreshMs` (one chain per log and witness), and always before the kept cosignature expires.
   */
  relayed: mutation({
    args: { logId: v.string(), attempt: v.number(), outcome: v.any(), witnessUrl: v.optional(v.string()), witnessId: v.optional(v.string()), policyKeyId: v.optional(v.string()) },
    returns: v.null(),
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseDb;
      const o = a.outcome as RelayOutcome;
      const ws = witnessesOf(configOf(c));
      // The witness this outcome is about: by id, else (a relay scheduled before several witnesses) by URL, only when ONE
      // configured witness has it (two sharing a URL are never told apart by it: neither takes the report), and with
      // neither, only when there is one witness.
      const byUrl = ws.filter((x) => x.url === a.witnessUrl);
      const w = a.witnessId !== undefined ? ws.find((x) => x.id === a.witnessId) : a.witnessUrl !== undefined ? (byUrl.length === 1 ? byUrl[0] : undefined) : ws.length === 1 ? ws[0] : undefined;
      // A late completion of a former witness (the configuration changed meanwhile) says nothing of the configured one:
      // its status, size, retry and policy stay as they are, and nothing is scheduled.
      // Likewise a relay that ran under the witness's former signing-key pin (its policy was checked against that key),
      // and one that names no pin (a relay from before pinning: unpinned, `""`) while the witness has one.
      const pin = w ? pinIdOf(w) : "";
      if (!w || (a.witnessUrl !== undefined && a.witnessUrl !== w.url) || (a.policyKeyId ?? "") !== pin) {
        // Nothing of it is recorded; but the witness changed after this relay started, so a batch the gate held decides
        // again under the configuration of now (as `kt.submit` does for a removed witness).
        const lr = logRow(db, a.logId);
        if (lr && lr.gate !== undefined && lr.scheduled !== true && db.query("kt_pending").withIndex("by_order", (q) => q.eq("logId", a.logId)).first()) {
          db.patch(lr._id, { scheduled: true, scheduledAt: c.now });
          c.scheduler?.runAfter(0, PUBLISH, { logId: a.logId });
        }
        return null;
      }
      const r = relayRow(db, a.logId, w.id);
      // The policy kept for the configured witness (one the relay read from another, earlier URL, or checked against
      // another pin, never replaces it, and its revision is not compared: that pin has seen none yet).
      const kept = keptPolicy(r, w);
      const cached =
        r && kept
          ? { policy: kept, policyUrl: r.policyUrl as string, policyKeyId: pin, ...(typeof r.policyReadAt === "number" ? { policyReadAt: r.policyReadAt } : {}), ...(typeof r.policyRevision === "number" ? { policyRevision: r.policyRevision } : {}) }
          : null;
      // Overlapping relays of one log: a policy of a lower revision than the kept one never replaces it; at the same
      // revision (or without one: an older witness) the later READ wins, whichever completion lands last.
      const rev = o.policy && Number.isSafeInteger(o.policy.revision) && o.policy.revision >= 0 ? o.policy.revision : undefined;
      const older =
        cached !== null &&
        (rev !== undefined && cached.policyRevision !== undefined && rev !== cached.policyRevision ? rev < cached.policyRevision : typeof cached.policyReadAt === "number" && (o.policyReadAt === undefined || o.policyReadAt < cached.policyReadAt));
      const fresh =
        o.policy && a.witnessUrl !== undefined && !older
          ? { policy: o.policy, policyUrl: a.witnessUrl, policyKeyId: pin, ...(o.policyReadAt !== undefined ? { policyReadAt: o.policyReadAt } : {}), ...(rev !== undefined ? { policyRevision: rev } : {}) }
          : null;
      const keep = fresh ?? cached ?? {};
      const noPolicy = o.policyFailed === true && !fresh && !cached;
      // The witness's latest cosignature of the head it holds (served with the proofs when it is this log's head): a
      // new one at the size it was given for, by the witness's pinned key; the one kept, if it came from this witness's
      // current URL and pin. Of the two, the higher size, at one size the later: a slow, earlier relay never undoes a
      // later one (nor a refresh).
      const got =
        isWitnessCosig(o.cosig) && o.cosigSize !== undefined && Number.isSafeInteger(o.cosigSize) && o.cosigSize === o.witnessSize && a.witnessUrl !== undefined && byPin(o.cosig, w)
          ? { cosig: o.cosig, cosigSize: o.cosigSize, cosigUrl: a.witnessUrl }
          : null;
      const had = r && isWitnessCosig(r.cosig) && r.cosigUrl === w.url && typeof r.cosigSize === "number" && byPin(r.cosig, w) ? { cosig: r.cosig, cosigSize: r.cosigSize, cosigUrl: r.cosigUrl as string } : null;
      // Only a cosignature a client would take now (not expired, not dated past the clients' skew: a witness whose
      // clock ran ahead) holds its place at its size: a future-dated one never keeps out a usable one, nor displaces it,
      // and one no longer usable is dropped, not written back.
      const usable = (x: WitnessCosig) => cosigUsable(x, c.now);
      const hadOk = had && usable(had.cosig) ? had : null;
      const cosig = got && (!hadOk || got.cosigSize > hadOk.cosigSize || (got.cosigSize === hadOk.cosigSize && usable(got.cosig) && got.cosig.timestamp > hadOk.cosig.timestamp)) ? got : (hadOk ?? {});
      // A pinned witness that returned a cosignature, caught up (even when a policy mismatch reports `config`): keep
      // idle cosignatures fresh on schedule (one chain per log and witness), never refreshing a diverged head.
      const caughtUp = o.status === "ok" || (o.caughtUp === true && o.status === "config");
      const refreshMs = cosigRefreshOf(configOf(c));
      const willRefresh = Boolean(w.key && refreshMs > 0 && got && caughtUp);
      // The kept cosignature expires at its SIGNING time + `KT_COSIG_MAX_AGE_MS` (a witness may serve a cached one, already
      // old): the next refresh runs `COSIG_REFRESH_MARGIN_MS` before that, never later than `refreshMs`. One already
      // inside the margin (a witness that served an old cached one) is read again AT its expiry, when a witness must
      // sign a fresh one (the reference witness never serves one past half its life, `KT_COSIG_SERVE_MAX_MS`), never
      // sooner than 1 s (no loop).
      const keptCosig = (cosig as { cosig?: WitnessCosig }).cosig;
      const untilExpiry = keptCosig ? keptCosig.timestamp + KT_COSIG_MAX_AGE_MS - c.now : Infinity;
      const refreshIn = Math.min(refreshMs, Math.max(1000, untilExpiry - COSIG_REFRESH_MARGIN_MS >= 1000 ? untilExpiry - COSIG_REFRESH_MARGIN_MS : untilExpiry));
      // `config` judged under a policy (read now, or kept because `/policy` failed: the witness may fix it) is re-read
      // with backoff, and so is a caught-up witness whose `/policy` failed (a policy that relaxes must still be read,
      // to retry what it blocked); `config` without one (no secret, a bad URL) waits for the operator.
      const needsBackoff =
        o.status === "unavailable" || o.status === "refused" || o.status === "diverged" || (o.status === "config" && (o.policy !== undefined || o.policyFailed === true)) || (o.status === "ok" && o.policyFailed === true) || noPolicy;
      let retryAt = retryOf(r, w);
      let cosigRefreshAt = typeof r?.cosigRefreshAt === "number" && r.cosigUrl === w.url ? r.cosigRefreshAt : undefined;
      let attempt = 0;
      if (o.status === "backlog") c.scheduler?.runAfter(0, SUBMIT, { logId: a.logId, witnessId: w.id });
      // Backoff also for a witness seen with a policy that gates this install (`config` with a policy), for a
      // divergence, and for a policy still missing: they wait for an operator or the witness, re-read slowly, never
      // in a loop. When the witness is caught up with a valid cosignature, cap the interval at `refreshMs` so the
      // cosignature keeps refreshing while the policy mismatch stays visible.
      else if (needsBackoff) {
        attempt = a.attempt + 1;
        const delay = willRefresh ? Math.min(RELAY_BACKOFF_MS(a.attempt), refreshIn) : RELAY_BACKOFF_MS(a.attempt);
        const needRetry = retryAt === undefined || retryAt <= c.now || (willRefresh && retryAt > c.now + refreshIn);
        const coveredByRefresh = willRefresh && cosigRefreshAt !== undefined && cosigRefreshAt > c.now && cosigRefreshAt <= c.now + delay;
        if (needRetry && !coveredByRefresh) {
          retryAt = c.now + delay;
          if (willRefresh) cosigRefreshAt = retryAt;
          c.scheduler?.runAfter(delay, SUBMIT, { logId: a.logId, attempt, witnessId: w.id });
        }
      } else {
        retryAt = undefined;
        // A refresh already due later than the kept cosignature allows is brought forward (the later run then finds
        // this one's `cosigRefreshAt` ahead and schedules nothing).
        if (willRefresh && (cosigRefreshAt === undefined || cosigRefreshAt <= c.now || cosigRefreshAt > c.now + refreshIn)) {
          cosigRefreshAt = c.now + refreshIn;
          c.scheduler?.runAfter(refreshIn, SUBMIT, { logId: a.logId, witnessId: w.id });
        }
      }
      // A former URL's or pin's policy was kept (or a failed first read already noted it): the replacement's first
      // usable policy retries the holds; until it comes, the row keeps that evidence (`replacing`), never that policy.
      const replaced = !cached && r !== null && ((typeof r.policy === "object" && r.policy !== null) || r.replacing === true);
      // The witness's policy, kept once seen, with the URL it came from (the append gates read it for that witness only).
      const doc = {
        logId: a.logId,
        witnessId: w.id,
        relayUrl: w.url,
        relayKeyId: pin,
        at: c.now,
        status: o.status,
        attempt,
        ...(o.code ? { code: o.code } : {}),
        ...(o.reason ? { reason: o.reason } : noPolicy && o.status === "ok" ? { reason: "policy" } : {}),
        // The last known size only from this witness as configured now: a former URL's or pin's is not the replacement's.
        ...(o.witnessSize !== undefined ? { witnessSize: o.witnessSize } : r && rowIsFor(r, w) && typeof r.witnessSize === "number" ? { witnessSize: r.witnessSize } : {}),
        ...(retryAt !== undefined ? { retryAt } : {}),
        ...keep,
        // The mismatch goes with the policy it was computed from: a stale read keeps the kept policy's.
        ...(fresh || !o.policy ? (o.mismatch ? { mismatch: o.mismatch } : {}) : typeof r?.mismatch === "string" ? { mismatch: r.mismatch } : {}),
        ...cosig,
        ...(cosigRefreshAt !== undefined ? { cosigRefreshAt } : {}),
        ...(replaced && !fresh ? { replacing: true } : {}),
      };
      if (r) db.replace(r._id, doc);
      else db.insert("kt_relay", doc);
      // A witness policy that relaxes the one kept: what it blocked may pass now (the batch decides, under every policy).
      // So may the first policy of a witness whose URL or pin changed (the former one's policy, kept no more, cannot be
      // compared with it): its holds are retried as for a relaxation.
      if (fresh && (cached ? ktPolicyRelaxed(cached.policy, fresh.policy, c.now) : replaced)) retryRelaxable(c, a.logId);
      // A log whose batches waited for the witnesses' policies: a batch now (it decides again with them).
      const lr = logRow(db, a.logId);
      if (fresh && lr && lr.gate !== undefined && lr.scheduled !== true && batchPolicy(c, a.logId).gate === null && db.query("kt_pending").withIndex("by_order", (q) => q.eq("logId", a.logId)).first()) {
        db.patch(lr._id, { scheduled: true, scheduledAt: c.now });
        c.scheduler?.runAfter(0, PUBLISH, { logId: a.logId });
      }
      return null;
    },
  }),
  /**
   * Relays the log's pending epochs to the install's witnesses (`config.kt.witnesses`, or `witnessUrl`), each with its
   * secret from `ctx.env`: `witnessId` names one, else all of them, concurrently and independently (each reports its own
   * outcome to `kt.relayed` as soon as it is done). Per witness: compares its policy with the install's, reads its
   * `highestSth`, then submits from there until caught up or no progress, each submission under that witness's own
   * bounds and its body measured against its `maxBodyBytes`; an epoch over them (`costPerSubmission`, `maxBodyBytes`,
   * `updatesPerEpoch`, `linksPerUpdate`) is `config` once the prefix before it is relayed, never sent. Scheduled when the log is created and after every batch,
   * and retried by `kt.relayed`. Returns the first witness's tree size, or null when it is unreachable or refused
   * (`kt.status` says why: the code and reason, never a secret).
   */
  submit: action({
    args: { logId: v.string(), attempt: v.optional(v.number()), witnessId: v.optional(v.string()) },
    returns: v.nullable(v.number()),
    handler: async (ctx, a) => {
      const c = ctx as unknown as RelayCtx;
      const root = (c.component?.config as RootConfig | undefined) ?? {};
      const cfg = root.kt;
      const ws = witnessesOf(cfg);
      const targets = a.witnessId !== undefined ? ws.filter((w) => w.id === a.witnessId) : ws;
      if (!cfg) return null;
      // The witness this relay was for is gone (removed, or every witness): nothing to relay, but pending links its
      // policy or bounds gated may pass now. A batch decides under the configuration of now (a scheduled retry of a
      // removed witness is often the only thing still running on an idle log).
      if (targets.length === 0) {
        await c.runMutation(PUBLISH, { logId: a.logId });
        return null;
      }
      const outcomes = await Promise.all(targets.map((w) => relayTo(c, root, cfg, w, a.logId, a.attempt ?? 0)));
      const first = outcomes[0]!;
      return first.status === "ok" || first.status === "backlog" || first.status === "config" ? (first.witnessSize ?? null) : null;
    },
  }),
  /**
   * Asks every witness what it admitted for an org creator (`GET <witness>/entity`) and records the keys each one
   * confirms (`kt.creatorConfirmed`): the org steps waiting for a key ALL of them confirmed go back to pending.
   * Unreachable, or not admitted yet: retried with backoff (`RELAY_BACKOFF_MS`) while some step waits for that creator.
   */
  confirmCreator: action({
    args: { logId: v.string(), userId: v.string(), token: v.optional(v.string()), keyIds: v.optional(v.array(v.bytes())), attempt: v.optional(v.number()) },
    returns: v.boolean(),
    handler: async (ctx, a) => {
      const c = ctx as unknown as { component?: { config?: unknown }; env?: Record<string, unknown>; runMutation(fn: string, args: unknown): Promise<unknown> };
      const cfg = ((c.component?.config as RootConfig | undefined) ?? {}).kt;
      const confirmations = await Promise.all(
        witnessesOf(cfg).map(async (w) => {
          const wc = relayWitness(cfg!, w, c.env);
          let keyIds: Bytes[] = [];
          if (typeof wc === "object" && wc.entity) {
            try {
              // The keys the waiting steps name: the witness answers whether it EVER admitted each (not only the current).
              const e = await wc.entity("user", a.userId, a.keyIds ?? []);
              if (e) keyIds = e.creatorKeyIds;
            } catch {
              keyIds = [];
            }
          }
          return { witnessId: w.id, witnessUrl: w.url, policyKeyId: pinIdOf(w), keyIds };
        }),
      );
      return (await c.runMutation("kt:creatorConfirmed", { logId: a.logId, userId: a.userId, keyIds: [], confirmations, attempt: a.attempt ?? 0, ...(a.token !== undefined ? { token: a.token } : {}) })) as boolean;
    },
  }),
  /**
   * Records the creator keys the witnesses confirmed and resumes the steps waiting for a key every configured witness
   * confirmed (else retries later). `confirmations`: per witness (id, URL and signing-key pin; no id: `"default"`, no
   * pin: `""`); `keyIds` + `witnessUrl`: one witness (a run scheduled before several witnesses). A key counts for a
   * configured witness only when that witness (its id, at its current URL and pin) confirmed it.
   */
  creatorConfirmed: mutation({
    args: {
      logId: v.string(),
      userId: v.string(),
      keyIds: v.array(v.bytes()),
      attempt: v.number(),
      token: v.optional(v.string()),
      witnessUrl: v.optional(v.string()),
      policyKeyId: v.optional(v.string()),
      confirmations: v.optional(v.array(v.object({ witnessUrl: v.string(), witnessId: v.optional(v.string()), policyKeyId: v.optional(v.string()), keyIds: v.array(v.bytes()) }))),
    },
    returns: v.boolean(),
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseDb;
      // Only the creator's live chain goes on (one per creator: a stale or replaced one stops here).
      const ticket = db
        .query("kt_confirm")
        .withIndex("by_user", (q) => q.eq("logId", a.logId).eq("userId", a.userId))
        .first();
      if (!ticket || ticket.token !== a.token) return false;
      // A late answer from a witness the install no longer uses (another id, URL, or signing-key pin) confirms nothing
      // (its keys are not the new one's), and one witness never confirms for another sharing its URL.
      const ws = witnessesOf(configOf(c));
      const rowPin = (r: Row): string => (r.policyKeyId as string | undefined) ?? "";
      const configured = (id: string, url: unknown, pin: string) => ws.some((w) => w.id === id && w.url === url && pinIdOf(w) === pin);
      const given = a.confirmations ?? (a.witnessUrl !== undefined ? [{ witnessUrl: a.witnessUrl, policyKeyId: a.policyKeyId, keyIds: a.keyIds }] : []);
      const held: { witnessId: string; witnessUrl: string; policyKeyId: string; keyId: Bytes }[] = db
        .query("kt_creators")
        .withIndex("by_user", (q) => q.eq("logId", a.logId).eq("userId", a.userId))
        .collect()
        .filter((r) => configured(rowWitness(r), r.witnessUrl, rowPin(r)))
        .map((r) => ({ witnessId: rowWitness(r), witnessUrl: r.witnessUrl as string, policyKeyId: rowPin(r), keyId: r.keyId as Bytes }));
      const has = (id: string, url: string, pin: string, k: Uint8Array) => held.some((h) => h.witnessId === id && h.witnessUrl === url && h.policyKeyId === pin && constantTimeEqual(h.keyId, k));
      for (const g of given) {
        const id = ("witnessId" in g && g.witnessId !== undefined ? g.witnessId : undefined) ?? "default";
        const pin = g.policyKeyId ?? "";
        if (!configured(id, g.witnessUrl, pin)) continue;
        for (const k of g.keyIds)
          if (!has(id, g.witnessUrl, pin, k)) {
            db.insert("kt_creators", { logId: a.logId, userId: a.userId, keyId: k, at: c.now, witnessUrl: g.witnessUrl, witnessId: id, policyKeyId: pin });
            held.push({ witnessId: id, witnessUrl: g.witnessUrl, policyKeyId: pin, keyId: k as Bytes });
          }
      }
      // No witness left (the operator removed every one from the deploy config): the log is then one without witnesses,
      // whose org first links never wait for a confirmation (the confirmation keeps the batch from publishing what a
      // witness would refuse; with no witness there is none to refuse it). The steps go back to `kt_pending` only: the
      // BATCH decides, under the configuration it runs with (`creatorKnown` again if a witness is configured by then),
      // and the clients' own witness configuration (strict, pinned cosigners) is not the server's to drop.
      const byAll = (k: Bytes) => ws.length === 0 || ws.every((w) => has(w.id, w.url, pinIdOf(w), k));
      const waiting = db
        .query("kt_waiting")
        .withIndex("by_creator", (q) => q.eq("logId", a.logId).eq("creatorUserId", a.userId))
        .collect();
      let resumed = false;
      let still = false;
      for (const w of waiting) {
        if (byAll(w.creatorKeyId as Bytes)) {
          db.delete(w._id);
          if (
            !db
              .query("kt_pending")
              .withIndex("by_entity", (q) => q.eq("logId", a.logId).eq("chain", w.chain).eq("entity", w.entity))
              .first()
          )
            db.insert("kt_pending", { logId: a.logId, chain: w.chain, entity: w.entity, prio: 0 });
          resumed = true;
        } else still = true;
      }
      if (resumed) {
        const row = logRow(db, a.logId);
        if (row && row.scheduled !== true) {
          db.patch(row._id, { scheduled: true, scheduledAt: c.now });
          c.scheduler?.runAfter(0, PUBLISH, { logId: a.logId });
        }
      }
      if (still) {
        const delay = RELAY_BACKOFF_MS(a.attempt);
        db.patch(ticket._id, { due: c.now + delay });
        c.scheduler?.runAfter(delay, CONFIRM, { logId: a.logId, userId: a.userId, token: a.token, keyIds: waitingKeys(db, a.logId, a.userId).keyIds.slice(0, 16), attempt: a.attempt + 1 });
      } else db.delete(ticket._id);
      return resumed;
    },
  }),
};

type RelayCtx = { component?: { config?: unknown }; env?: Record<string, unknown>; runQuery(fn: string, args: unknown): Promise<unknown>; runMutation(fn: string, args: unknown): Promise<unknown> };

/** One witness's relay (`kt.submit`): its policy, its head, the submissions; reported to `kt.relayed`. */
async function relayTo(c: RelayCtx, root: RootConfig, cfg: KtConfig, wr: KtWitnessRef, logId: string, attempt: number): Promise<RelayOutcome> {
  let outcome: RelayOutcome = { status: "unavailable" };
  const w = relayWitness(cfg, wr, c.env);
  if (w === "url" || w === "secret") outcome = { status: "config", reason: w };
  else {
    let size = 0;
    // Whether the witness's head was read: an unreachable witness reports no size (its last known one is kept).
    let known = false;
    let seen: { policy?: KtWitnessPolicy; mismatch?: string; policyFailed?: boolean; policyReadAt?: number } = {};
    let adapts = false;
    let cosig: WitnessCosig | undefined;
    // The tree size `cosig` was given for (a submission answered without one leaves an older head's).
    let cosigSize: number | undefined;
    try {
      if (w.policy) {
        // A witness whose `/policy` fails (or is malformed, or unsigned while its key is pinned) is compared by its
        // refusals; `kt.relayed` retries the read with backoff while it keeps no policy for it (the batch waits).
        const policyReadAt = Date.now();
        const read = await w.policy().catch(() => undefined);
        // The witness's revision floor BEFORE anything is planned: an answer older than the policy kept for this
        // witness (its id, current URL and pin) is never acted on (nor reported): the kept one is, for this attempt's
        // comparison, packing and checks, and the read counts as failed (re-read with backoff). A newer or equal one is
        // taken.
        const kept = read ? ((await c.runQuery("kt:relayPolicy", { logId, witnessId: wr.id })) as KtWitnessPolicy | null) : null;
        const older = read !== undefined && kept !== null && Number.isSafeInteger(kept.revision) && Number.isSafeInteger(read.revision) && read.revision < kept.revision;
        const policy = older ? kept! : read;
        const mismatch = policy ? ktPolicyMismatch(ktInstallPolicy(root), policy) : null;
        // Bounds the batch and relay harden by (`ktHardenedLimits`) only inform: `ok`, never a `config` retried.
        adapts = policy !== undefined && mismatch !== null && HARDENING.has(mismatch) && ktHardenedLimits(ktLimitsOf(cfg), policy) !== null;
        seen = { ...(policy && !older ? { policy, policyReadAt } : { policyFailed: true }), ...(mismatch ? { mismatch } : {}) };
      }
      const mismatch = adapts ? undefined : seen.mismatch;
      const head = w.highestCosigned ? await w.highestCosigned(logId) : await w.highest(logId).then((sth) => (sth ? { sth, cosig: null } : null));
      const theirs = head?.sth ?? null;
      size = theirs?.treeSize ?? 0;
      if (head?.cosig) {
        cosig = head.cosig;
        cosigSize = size;
      }
      known = true;
      // A witness ahead of this log, or holding another head at its size, is a divergence (a restored database, a
      // fork): an error in `kt.status`, never "caught up".
      const mine = (await c.runQuery("kt:sth", { logId })) as SignedSth | null;
      const diverged = theirs ? (!mine || theirs.treeSize > mine.treeSize ? "ahead" : theirs.treeSize === mine.treeSize && !sameSth(theirs, mine) ? "equivocation" : null) : null;
      outcome = diverged ? { status: "diverged", reason: diverged, witnessSize: size, ...seen } : { status: "backlog", witnessSize: size, ...seen };
      // This witness's own bounds: each submission is composed under them (never under another witness's), and one
      // epoch alone over them is never sent (it would be refused again and again). ONE policy for the packing and the
      // final checks (`misfit`, `maxBodyBytes`): the one just read, else (its `/policy` failed) the one kept for this
      // witness, which `kt.submission` packs under too.
      const p = seen.policy ?? (((await c.runQuery("kt:relayPolicy", { logId, witnessId: wr.id })) as KtWitnessPolicy | null) ?? undefined);
      const own = p ? ktHardenedLimits(ktLimitsOf(cfg), p) : null;
      const bodyMax = Math.min(p?.maxBodyBytes ?? Infinity, cfg.witnessMaxBodyBytes ?? KT_WITNESS_MAX_BODY_BYTES);
      const ask = (maxEpochs?: number) =>
        c.runQuery("kt:submission", { logId, fromSize: size, witnessId: wr.id, ...(p ? { bounds: boundsOf(p) } : {}), ...(maxEpochs !== undefined ? { maxEpochs } : {}) }) as Promise<KtSubmission | null>;
      const started = Date.now();
      for (let i = 0; i < 64 && !diverged; i++) {
        // Bounded by time too (N6): the rest is a backlog, relayed again right away by `kt.relayed`.
        if (i > 0 && Date.now() - started > KT_SUBMIT_BUDGET_MS) break;
        let sub = await ask();
        if (!sub) {
          outcome = { status: mismatch ? "config" : "ok", caughtUp: true, witnessSize: size, ...seen };
          break;
        }
        // The first epoch this witness would refuse whatever it is sent with (its updates, an update's links, its
        // links' cost): the prefix before it goes, it is `config` (never POSTed).
        const misfit = sub.epochs.findIndex((e) => misfitOf(e, p, own) !== null);
        if (misfit === 0) {
          outcome = { status: "config", reason: misfitOf(sub.epochs[0]!, p, own)!, witnessSize: size, ...seen };
          break;
        }
        if (misfit > 0) sub = (await ask(misfit))!;
        // The body as it is sent, measured: over the witness's `maxBodyBytes`, fewer epochs; one alone: `config`.
        let body = bodyBytes(sub);
        while (body > bodyMax && sub.epochs.length > 1) {
          sub = (await ask(Math.max(1, sub.epochs.length >> 1)))!;
          body = bodyBytes(sub);
        }
        if (body > bodyMax) {
          outcome = { status: "config", reason: "maxBodyBytes", witnessSize: size, ...seen };
          break;
        }
        const r = w.submitCosigned ? await w.submitCosigned(sub) : { sth: await w.submit(sub), cosig: null };
        const next = r.sth.treeSize;
        // No progress (the witness already had it, or answered an older head): stop, the retry decides.
        if (next <= size) {
          outcome = { status: "refused", code: "KtWitnessRequired", reason: "stale", witnessSize: next, ...seen };
          break;
        }
        // It acknowledged ANOTHER statement than the one submitted (at its size, or beyond it): a divergence, never
        // progress, and its cosignature (of that other head) is never kept for this log's.
        // (`sameSth`: the same log id, size, roots, time and log key; the signature aside, a hybrid one is randomized.)
        if (!sameSth(r.sth, sub.sth)) {
          outcome = next >= sub.sth.treeSize ? { status: "diverged", reason: next > sub.sth.treeSize ? "ahead" : "equivocation", witnessSize: next, ...seen } : { status: "refused", code: "KtWitnessRequired", reason: "stale", witnessSize: next, ...seen };
          cosig = undefined;
          break;
        }
        size = next;
        if (r.cosig) {
          cosig = r.cosig;
          cosigSize = next;
        }
        outcome = { status: "backlog", witnessSize: size, ...seen };
      }
    } catch (x) {
      const code = (["KtSplitViewDetected", "KtSupersededKeyError", "KtUnauthenticatedHeadError", "KtWitnessRequired"] as const).find((k) => isOwnErrorCode(x, k));
      const reason = code ? (x as { data?: { reason?: string } }).data?.reason : undefined;
      const at = known ? { witnessSize: size } : {};
      outcome = code && !(code === "KtWitnessRequired" && reason === "unavailable") ? { status: "refused", code, ...(reason ? { reason } : {}), ...at, ...seen } : { status: "unavailable", ...at, ...seen };
    }
    // The cosignature of the head the witness holds now (`witnessSize`), never of another (nor a diverged one's).
    if (cosig && cosigSize !== undefined && outcome.witnessSize === cosigSize && outcome.status !== "diverged") outcome = { ...outcome, cosig, cosigSize };
  }
  await c.runMutation(RELAYED, { logId, attempt, outcome, witnessUrl: wr.url, witnessId: wr.id, policyKeyId: pinIdOf(wr) });
  return outcome;
}
