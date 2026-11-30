/**
 * The Key Transparency log engine (docs/design/e2ee.md §10), storage-agnostic and synchronous (it runs inside a
 * mutation, PLAN D6): batches of map updates into epochs, one RFC 6962 leaf per epoch, a signed STH per batch, and
 * the proofs a client or a witness asks for. `e2eeComponent` runs it over its rows (`kt/log.ts`); the tests over
 * memory (`MemoryKtLog`).
 *
 * ## One log per shard that holds chains
 * `org:<orgId>` in the org's shard (its `org_sigchain`), `users` in `global:main` (the `replicated` directory) or
 * `users:<userId>` in `e2ee_dir:<userId>` (the `sharded` one). A log holds only its own entities (`logNamespace`):
 * the witness refuses an entity outside its log, and an entity claimed by two logs.
 *
 * ## Steps: one map transition per entity per epoch, never a skipped one
 * The map moves an entity's entry one step at a time, so a witness can check each transition against signed links:
 * the first entry of an entity is the seq 1 of its latest generation (`init` / `org_init`, or a `recovery_reset`: a
 * client verifies only the latest generation), the first entry of every later generation is its seq 1 too,
 * then a later link of that generation (at most `linksPerStep` links further, within the epoch's cost and bytes), and
 * so on (`nextStep`). An entity still behind its chain's head stays pending, and the batch publishes another epoch (up
 * to `epochsPerBatch`; the rest go to the next batch, which the caller schedules). Every update of an epoch carries
 * the epoch's timestamp as `entryTimestamp`; `genTimestamp` is the timestamp of the generation's first entry.
 *
 * ## Incremental verification (the witness's and the batch's)
 * An update carries only the links its step ADDS (`stepLinks`: from the old entry, or seq 1 of a new generation),
 * and the witness keeps, per entity, the verifier's compact state at the head it admitted (`SigchainCheckpoint`,
 * `sigchain.ts`): it verifies each link once (`ktVerifyStep`: `extendSigchain` with the KT rules of a generation's
 * first link), never the whole generation again. So what a submission reads and what the witness spends are bounded by
 * the links it carries (`costPerSubmission`, weighted by signature: `ktLinkCost`), whatever the length of the chains.
 *
 * ## What is stored
 * Per update: the SMT path (`depth + 1` node rows, `kt/smt.ts`), the entry, the update record with its update proof
 * (the witness's transition check needs the proof against the root BEFORE it, which later updates overwrite), and the
 * entity's checkpoint. Per epoch: the leaf and the RFC 6962 perfect subtrees it completes (two rows per leaf
 * amortized). Per batch: the log's state with the latest STH.
 *
 * ## Liveness: nothing a witness would refuse forever is ever published
 * An epoch the witness refuses is refused for good (every later submission starts at it), so the whole log would stop.
 * The batch runs the witness's OWN step check (`ktCheckStep`, same code, same checkpoint) on every step before mapping
 * it: a step it refuses is not mapped but `blocked` (that entity only: its valid prefix is mapped, the caller records
 * the rest for the operator), and the rest of the log moves on. That covers the links' signatures and event rules, the
 * IdP assertion of a user generation's first link (`ktAssertionRefusal`, at the epoch's timestamp) and its `jti`
 * (`jtiTaken`), and the checkpoint's REAL stored size (`ktCheckpointBytes`: the engine's UTF-8 and the witness's JSON;
 * the append keeps a running bound, `ktCheckpointGrowth`, so a counted generation never reaches it). What the batch
 * cannot see, the witness's record of an org's creator, it waits for (`creatorKnown`: the step stays out of the map
 * until the caller confirmed it with the witness). The batch's own cost is bounded too (`KtBudget`: documents read,
 * writes; `KtLimits`: links verified), so a large backlog takes several batches and never fails one forever.
 *
 * ## Every blocked entity has a way out (§10.5.11)
 * A newer generation supersedes the blocked steps (`nextStep` with `held`; a hold only moves up, so batches never cycle
 * back to a generation they left):
 * - a user: a `recovery_reset` with a fresh assertion (from an admitted head `replaces` follows it by the client's own
 *   rule, or skips the generations never admitted: `allowSkip`), whatever blocked them (links, assertion, `jti`, size);
 * - an entity never admitted: the seq 1 of any later generation (an org's `recovery_reset` then counts no quorum: there
 *   is no admitted generation to count it against, as on a client's first contact);
 * - an admitted org blocked midway (links, or the size of a generation started before the append counted it): a
 *   `recovery_reset` naming the generation's REAL head, which the client's verifier requires; the KT rules take a
 *   `replaces` after the admitted head of that generation (`replacesAhead`) and count the quorum against the admins of
 *   the checkpoint (the server's append checks it against them too, kt/log.ts), so the reset the client accepts is the
 *   one the witness admits. Without that quorum, the install's valve (`orgResetWithoutQuorum`);
 * - an admitted org whose reset itself is blocked or waits for a creator the witness never confirms: only the valve,
 *   which lets a newer reset skip it (an org skips a generation only without quorum: the skipped generation's admins
 *   are unknown here). Without the valve such a reset waits (`kt_waiting`) until the creator's key is admitted; the
 *   append refuses (with a witness) an admitted org's reset whose creator key the directory does not hold.
 */
import { constantTimeEqual, hex, type Bytes } from "../crypto/bytes.ts";
import type { SignatureSuite } from "../crypto/ed25519.ts";
import { idFits } from "../codec.ts";
import { invalidInput, isOwnErrorCode, ktSplitView, ktUnauthenticated, type KtUnauthenticatedReason } from "../errors.ts";
import { extendSigchainPrefix, MAX_SIGNERS, parseSigchainLink, signingKeyId, type IdpAssertion, type OrgEvent, type ParsedLink, type SigchainCheckpoint, type SigchainMark, type SigchainName, type SignedLink, type UserEvent } from "../sigchain.ts";
import { merkleAppend, merkleConsistencyProof, merkleEmptyRoot, merkleInclusionProof, merkleRoot, type MerkleNodeAccessor } from "./merkle.ts";
import { encodeSmtProof, mapEntryHash, mapKey, MemorySmt, smtProve, smtPut, smtStoredRoot, type MapEntry, type SmtStore } from "./smt.ts";
import { ktLeafHash, signSth, verifyIdpAssertion, type IdpKeys, type KtLogLeaf, type SignedSth, type WitnessCosig } from "./sth.ts";

/** A chain position the log reads from the shard's chain tables. */
export type KtHead = { chainGen: number; seq: number; hash: Bytes };

/** The bounds of one batch, one step, one epoch and one submission. */
export type KtLimits = {
  /** Entities moved per epoch. */
  readonly updatesPerEpoch: number;
  /** Epochs per batch (an entity with several pending steps needs one epoch per step). */
  readonly epochsPerBatch: number;
  /** Epochs per submission to the witness (a witness that fell behind catches up in several). */
  readonly epochsPerSubmission: number;
  /** New links one step (one update) carries at most. */
  readonly linksPerStep: number;
  /** Verification cost (`ktLinkCost`) of the links one epoch carries: an epoch always fits in one submission. */
  readonly costPerEpoch: number;
  /** Verification cost of the links one batch verifies (the batch runs the witness's check before mapping). */
  readonly costPerBatch: number;
  /** Verification cost of the links one submission carries: what bounds the witness's CPU and the reads of `kt.submission`. */
  readonly costPerSubmission: number;
  /** Links of one generation the component takes on append with `config.kt` (bounds a checkpoint). */
  readonly linksPerGeneration: number;
  /** Bytes of links one epoch carries (so an epoch always fits in one submission). */
  readonly epochBytes: number;
  /** Bytes of links one submission carries. */
  readonly submissionBytes: number;
};

/** The default body limit of the reference witness (`witnessHttpHandler({ maxBodyBytes })`). */
export const KT_WITNESS_MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * The byte bounds that fit a witness body of `maxBodyBytes`: links travel in Ember's tagged JSON (base64, 4/3), so 3/8
 * of the body is half of it once encoded, the other half for everything else (proofs, entries, JSON).
 */
export function ktByteLimits(maxBodyBytes: number = KT_WITNESS_MAX_BODY_BYTES): Pick<KtLimits, "epochBytes" | "submissionBytes"> {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1024 * 1024) throw invalidInput("witness", "range");
  const b = Math.floor((maxBodyBytes * 3) / 8);
  return { epochBytes: b, submissionBytes: b };
}

/**
 * Bounds of one batch and of one submission. Calibrated on the witness's own check (`bench/kt-witness.ts`, Bun, M3):
 * one cost unit is one classic signature (~0.25 ms with its parsing), a hybrid one is 10 (~2.3 ms), so
 * `costPerSubmission` is ~1–1.5 s of the witness's CPU and `costPerBatch` ~0.3 s of the shard's (a DO request has far
 * more), and a submission reads at most `costPerSubmission` link rows (16 384 is the engine's limit).
 */
export const KT_LIMITS: KtLimits = Object.freeze({
  updatesPerEpoch: 128,
  epochsPerBatch: 8,
  epochsPerSubmission: 16,
  linksPerStep: 256,
  costPerEpoch: 1024,
  costPerBatch: 1024,
  costPerSubmission: 4096,
  linksPerGeneration: 8192,
  ...ktByteLimits(),
});

/**
 * What one batch may spend, counted by the store (`KtLogStore.meter`): documents read and writes, well under the
 * engine's per-transaction limits (`DEFAULT_LIMITS`: 16 384 documents read, 8 192 rows written, a write being ~2–3
 * rows with its index entries). Without a meter (memory), only `KtLimits` bound a batch.
 */
export type KtBudget = { readonly reads: number; readonly writes: number };
export const KT_BATCH_BUDGET: KtBudget = Object.freeze({ reads: 6000, writes: 2000 });

/** The wire size of a link (body and signatures, before encoding). */
export const ktLinkBytes = (l: { body: Uint8Array; sigs: readonly Uint8Array[] }): number => l.body.length + l.sigs.reduce((n, s) => n + s.length, 0);

/** What a submitted update weighs besides its links: an allowance for its entries and the JSON around them. */
const KT_UPDATE_OVERHEAD = 256;
/**
 * The bytes a submission carries for one update besides its links: its serialized map proof (`proof`), its entity id
 * (UTF-8, at most 3 bytes a code unit) and `KT_UPDATE_OVERHEAD`. Counted with the links against `submissionBytes`.
 */
export const ktUpdateBytes = (u: { entity: string; proof: Uint8Array }): number => u.proof.length + u.entity.length * 3 + KT_UPDATE_OVERHEAD;

/**
 * The verification cost of a link, in units of one classic signature: 1 per Ed25519 signature (64 bytes), 10 per
 * hybrid one (Ed25519 + ML-DSA-65, ~10× the CPU). Read from the signatures' sizes, so it is known before verifying.
 */
export const ktLinkCost = (l: { sigs: readonly Uint8Array[] }): number => Math.max(1, l.sigs.reduce((n, s) => n + (s.length > 64 ? 10 : 1), 0));
/** The most one link can cost (`ktLinkCost`): every signer hybrid, at most `MAX_SIGNERS` of them. */
export const KT_MAX_LINK_COST = MAX_SIGNERS * 10;

/** Both stored sizes of a value: `utf8` as the engine counts a document (`valueSize`), `json` as the witness stores it. */
type Sizes = { utf8: number; json: number };

/** UTF-8 bytes of a string (a lone surrogate as U+FFFD, 3 bytes) and of its JSON text (`JSON.stringify`, quotes included). */
function stringSizes(s: string): Sizes {
  let utf8 = 0;
  let json = 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      utf8 += 1;
      // `"` `\\` and \b \f \n \r \t: two characters; any other control character: `\u00XX`.
      json += c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09 ? 2 : c < 0x20 ? 6 : 1;
    } else if (c < 0x800) {
      utf8 += 2;
      json += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
      utf8 += 4;
      json += 4;
      i++;
    } else if (c >= 0xd800 && c <= 0xdfff) {
      // A lone surrogate: U+FFFD in UTF-8, `\udXXX` in well-formed JSON.stringify.
      utf8 += 3;
      json += 6;
    } else {
      utf8 += 3;
      json += 3;
    }
  }
  return { utf8: utf8 + 2, json };
}

/** `sizes` of any plain value a checkpoint holds (objects, arrays, strings, numbers, booleans, bytes). */
function valueSizes(x: unknown): Sizes {
  switch (typeof x) {
    case "string":
      return stringSizes(x);
    case "number":
      return { utf8: 9, json: Number.isFinite(x) ? String(x).length : 24 };
    case "boolean":
      return { utf8: 1, json: x ? 4 : 5 };
    case "object": {
      if (x === null) return { utf8: 1, json: 4 };
      // `{"$bytes":"<base64>"}` (padded base64).
      if (x instanceof Uint8Array) return { utf8: x.length + 2, json: 13 + 4 * Math.ceil(x.length / 3) };
      let utf8 = 2;
      let json = 2;
      let n = 0;
      if (Array.isArray(x)) {
        for (const item of x) {
          const z = valueSizes(item);
          utf8 += z.utf8;
          json += z.json + (n++ > 0 ? 1 : 0);
        }
        return { utf8, json };
      }
      for (const [k, item] of Object.entries(x)) {
        if (item === undefined) continue;
        const kz = stringSizes(k);
        const z = valueSizes(item);
        utf8 += kz.utf8 - 2 + 1 + z.utf8;
        json += kz.json + 1 + z.json + (n++ > 0 ? 1 : 0);
      }
      return { utf8, json };
    }
    default:
      return { utf8: 1, json: 4 };
  }
}

/**
 * The stored size of a checkpoint (bytes), exactly: the larger of the engine's count of the `kt_state` value
 * (`valueSize`: UTF-8) and the witness's (`encodeJson`, UTF-8: a control character is 6 bytes there, a CJK one 3 in
 * both). Held under `KT_CHECKPOINT_MAX_BYTES` by the append (`ktCheckpointGrowth`), the batch and the witness.
 */
export function ktCheckpointBytes(cp: SigchainCheckpoint): number {
  const z = valueSizes(cp);
  return Math.max(z.utf8, z.json);
}
/**
 * The ceiling of a checkpoint's stored size: under the engine's 2 MiB per document and the 2 MB of a Durable Object
 * SQLite row (the witness's record of an entity), with a margin for the row around it.
 */
export const KT_CHECKPOINT_MAX_BYTES = 1536 * 1024;

/** The size bound of one fragment of a checkpoint (an array item), for the growth counter. */
const fragment = (x: unknown): number => {
  const z = valueSizes(x);
  return Math.max(z.utf8, z.json) + 1;
};
/** The least an array item's removal takes off `ktCheckpointBytes` (the max of two counts falls by at least the smaller). */
const leastSize = (x: unknown): number => {
  const z = valueSizes(x);
  return Math.min(z.utf8, z.json);
};
const WIDEST = Number.MAX_SAFE_INTEGER;

/** The roster `ktCheckpointGrowth` discounts against (absent lookups: nothing discounted). */
export type KtGrowthView = {
  isMember?: (userId: string) => boolean;
  /** The suite of `userId`'s admin key, or undefined when not an admin. */
  adminSuite?: (userId: string) => string | undefined;
  /** Whether `userId` is in the checkpoint's `removed`. */
  isRemoved?: (userId: string) => boolean;
};

/** `ktCheckpointGrowth`'s lookups in an org checkpoint (sorted by id: a miss only over-estimates). */
function growthView(c: SigchainCheckpoint | null): KtGrowthView {
  if (!c || c.chain !== "org") return {};
  const find = <T>(xs: readonly T[], id: string, key: (x: T) => string): T | undefined => {
    let lo = 0;
    let hi = xs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const k = key(xs[mid]!);
      if (k === id) return xs[mid];
      if (k < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  };
  return {
    isMember: (id) => find(c.members, id, (m) => m[0]) !== undefined,
    adminSuite: (id) => find(c.admins, id, (a) => a[0])?.[1].suite,
    isRemoved: (id) => find(c.removed, id, (r) => r) !== undefined,
  };
}

/**
 * What one link may widen in a checkpoint beyond `ktCheckpointGrowth` (which counts the new numbers at their widest,
 * not the ones it bumps): its seq, at most one other number (a key version, an epoch: 16 digits), the org's suite.
 */
const LINK_WIDENING = 48;
const HEAD = new Uint8Array(32);

/**
 * An upper bound of how much one link can grow its entity's checkpoint (`ktCheckpointBytes`), so the append can keep a
 * running count per generation (`org_state.ktBytes`, the user summary's) and refuse the link that would take the
 * checkpoint over `KT_CHECKPOINT_MAX_BYTES`: the batch then never meets a checkpoint it cannot store (B1 of the third
 * review). A generation's first link counts the whole starting checkpoint (numbers at their widest, the org's own scope
 * and the hybrid suite included); later links what they ADD: an admin (nothing when it replaces the key of an admin
 * with one of the same suite, `adminSuite`: the same size), a member not yet in the roster (`isMember`; a removed one
 * coming back, `isRemoved`, less the least its `removed` entry takes away), a removed member, a scope, a device, a new
 * Master Identity Key. Nothing else is subtracted (a removal keeps its bytes until the next generation), so the count
 * only over-estimates. The lookups describe the roster the link applies to (the append's current state).
 */
export function ktCheckpointGrowth(link: ParsedLink, o: KtGrowthView = {}): number {
  const e = link.event;
  if (link.chain === "user") {
    const u = e as UserEvent;
    switch (u.type) {
      case "init":
      case "recovery_reset":
        return ktCheckpointBytes({ chain: "user", entity: link.entity, chainGen: WIDEST, seq: WIDEST, head: HEAD as Bytes, masterKey: u.masterKey, rootKeyId: HEAD as Bytes, userKeyVersion: WIDEST, devices: [] });
      case "add_device":
        return fragment([u.deviceId, "pq-hybrid", false]);
      case "upgrade_pq":
        return fragment(u.masterKey);
      default:
        return 0;
    }
  }
  const g = e as OrgEvent;
  switch (g.type) {
    case "org_init":
    case "recovery_reset":
      return ktCheckpointBytes({
        chain: "org",
        entity: link.entity,
        chainGen: WIDEST,
        seq: WIDEST,
        head: HEAD as Bytes,
        rootKey: g.orgRootKey,
        creatorUserId: g.creatorUserId,
        suite: "pq-hybrid",
        admins: [[g.creatorUserId, g.creatorMasterKey]],
        members: [],
        removed: [],
        scopes: [[`org:${link.entity}`, WIDEST]],
      });
    case "add_admin":
      return o.adminSuite?.(g.userId) === g.masterKey.suite ? 0 : fragment([g.userId, g.masterKey]);
    case "add_member_key":
      if (o.isMember?.(g.userId) === true) return 0;
      return fragment([g.userId, WIDEST]) - (o.isRemoved?.(g.userId) === true ? leastSize(g.userId) : 0);
    case "remove_member":
      return fragment(g.userId);
    case "create_scope":
      return fragment([g.scope, WIDEST]);
    default:
      return 0;
  }
}

// ------------------------------------------------------------------------------------- the admission policy

/**
 * The admission policy the component (on append and in every batch), the witness (on admission) and the client (the
 * historical check) apply alike: the IdP keys, whether a user's `init` needs an assertion too (default: yes when there
 * are IdP keys), and `legacyUntil` (turning Key Transparency on in an install that already has users: until then, the
 * FIRST entry of an entity the log never mapped is admitted without its assertion, since links appended before KT
 * carry none; see docs/design/e2ee.md §10.5). A user `recovery_reset` always needs one: without `idpKeys` it is
 * refused.
 */
export type KtAdmissionPolicy = { idpKeys?: IdpKeys; requireInitAssertion?: boolean; legacyUntil?: number };

/** Whether the legacy window admits this step without its assertion (a never-mapped entity's first entry, `at ≤ legacyUntil`). */
const legacyAdmits = (policy: KtAdmissionPolicy, at: number, firstEntry: boolean): boolean => firstEntry && policy.legacyUntil !== undefined && Number.isSafeInteger(policy.legacyUntil) && at <= policy.legacyUntil;

/**
 * THE rule for the IdP assertion of a user generation's first link (`init` / `recovery_reset`), shared by the
 * component's append (`at` = the latest time the link can be published), the batch (`at` = the epoch's timestamp)
 * and the witness (`at` = the epoch's timestamp): `null` when admitted, else the refusal (`assertion`: required and
 * missing, of an unknown issuer, or not bound to `(entity, chainGen, latestSeq = 1, Master Identity Key)`; `expired`:
 * `exp < at`). Any other event: `null`.
 */
export function ktAssertionRefusal(event: UserEvent, binding: { entity: string; chainGen: number }, policy: KtAdmissionPolicy, at: number, firstEntry = false): "assertion" | "expired" | null {
  if (event.type !== "init" && event.type !== "recovery_reset") return null;
  if (legacyAdmits(policy, at, firstEntry)) return null;
  const keys = policy.idpKeys ?? {};
  const hasIdp = Object.keys(keys).length > 0;
  if (event.type === "init" && !(policy.requireInitAssertion ?? hasIdp)) return null;
  if (!hasIdp) return "assertion";
  const a = event.assertion;
  try {
    verifyIdpAssertion(a, { chain: "user", entity: binding.entity, chainGen: binding.chainGen, rootKey: event.masterKey }, keys);
  } catch {
    return "assertion";
  }
  return !a || at > a.exp ? "expired" : null;
}

/**
 * The verification cost (as `ktLinkCost` counts a signature) of the assertion `ktAssertionRefusal` verifies for this
 * event: 0 when it verifies none, 1 for a classic issuer key (or an unknown issuer: refused unverified), 10 for a hybrid
 * one. The batch charges it whether the assertion is admitted or refused (a refused one costs its check too).
 */
export function ktAssertionCost(event: UserEvent, policy: KtAdmissionPolicy, at: number, firstEntry = false): number {
  if (event.type !== "init" && event.type !== "recovery_reset") return 0;
  if (legacyAdmits(policy, at, firstEntry)) return 0;
  const keys = policy.idpKeys ?? {};
  const hasIdp = Object.keys(keys).length > 0;
  if (!hasIdp || (event.type === "init" && !(policy.requireInitAssertion ?? hasIdp))) return 0;
  const issuer = (event.assertion as { issuer?: unknown } | undefined)?.issuer;
  const key = typeof issuer === "string" && Object.prototype.hasOwnProperty.call(keys, issuer) ? keys[issuer] : undefined;
  return key?.suite === "pq-hybrid" ? 10 : 1;
}

/**
 * The assertion `ktAssertionRefusal` CHECKED for this event (and admitted), or null: only a checked assertion has its
 * `jti` consumed (an `init` whose assertion the policy does not require is not checked, so a copied one never blocks).
 */
export function ktCheckedAssertion(event: UserEvent, policy: KtAdmissionPolicy, at: number, firstEntry = false): IdpAssertion | null {
  if (event.type !== "init" && event.type !== "recovery_reset") return null;
  if (legacyAdmits(policy, at, firstEntry)) return null;
  const hasIdp = Object.keys(policy.idpKeys ?? {}).length > 0;
  if (!hasIdp || (event.type === "init" && !(policy.requireInitAssertion ?? hasIdp))) return null;
  return event.assertion ?? null;
}

/**
 * What a witness publishes about its configuration (`GET <base>/policy`) and the install derives from its own
 * (`kt.submit` compares them, `ktPolicyMismatch`): a mismatch means the witness will refuse what the install takes.
 */
export type KtWitnessPolicy = {
  directoryMode: "replicated" | "sharded";
  requireInitAssertion: boolean;
  orgResetWithoutQuorum: boolean;
  /** Issuer → hex `keyId` of its key. */
  idpKeyIds: Record<string, string>;
  /** `KtAdmissionPolicy.legacyUntil`, or null. */
  legacyUntil: number | null;
  /** The witness's `limits.costPerSubmission` (absent: an older witness; then the install's). */
  costPerSubmission?: number;
  /** The witness's body limit (`witnessHttpHandler({ maxBodyBytes })`; absent: not served over HTTP, or older). */
  maxBodyBytes?: number;
  /**
   * The witness's submission bounds (`limits.epochs`, `updatesPerEpoch`, `linksPerUpdate`; absent: an older witness).
   * The install composes under them (`ktHardenedLimits`): epochs per submission, updates per epoch, links per step.
   */
  epochsPerSubmission?: number;
  updatesPerEpoch?: number;
  linksPerUpdate?: number;
  /**
   * Monotonic: the witness bumps it (persisted, `WitnessStorage.policyRevision`) whenever what it states changes, so a
   * relay orders two answers by it rather than by its own clock (an older witness, or the install's own: 0).
   */
  revision: number;
  /** When the witness set this `revision` (its clock, ms). */
  issuedAt?: number;
};

/** The witness's bounds the install must stay at or under (`ktPolicyMismatch`: a witness's below the install's). */
const KT_POLICY_BOUNDS = ["epochsPerSubmission", "updatesPerEpoch", "linksPerUpdate"] as const;

/** A policy from its parts (the defaults of both sides: `requireInitAssertion` is true when there are IdP keys). */
export function ktWitnessPolicy(o: {
  directoryMode?: "replicated" | "sharded";
  idpKeys?: IdpKeys;
  requireInitAssertion?: boolean;
  orgResetWithoutQuorum?: boolean;
  legacyUntil?: number;
  costPerSubmission?: number;
  maxBodyBytes?: number;
  epochsPerSubmission?: number;
  updatesPerEpoch?: number;
  linksPerUpdate?: number;
  revision?: number;
  issuedAt?: number;
}): KtWitnessPolicy {
  const idpKeyIds: Record<string, string> = {};
  for (const [issuer, k] of Object.entries(o.idpKeys ?? {})) idpKeyIds[issuer] = hex(signingKeyId(k));
  return {
    directoryMode: o.directoryMode ?? "replicated",
    requireInitAssertion: o.requireInitAssertion ?? Object.keys(idpKeyIds).length > 0,
    orgResetWithoutQuorum: o.orgResetWithoutQuorum === true,
    idpKeyIds,
    legacyUntil: o.legacyUntil !== undefined && Number.isSafeInteger(o.legacyUntil) && o.legacyUntil >= 0 ? o.legacyUntil : null,
    ...(o.costPerSubmission !== undefined ? { costPerSubmission: o.costPerSubmission } : {}),
    ...(o.maxBodyBytes !== undefined ? { maxBodyBytes: o.maxBodyBytes } : {}),
    ...(o.epochsPerSubmission !== undefined ? { epochsPerSubmission: o.epochsPerSubmission } : {}),
    ...(o.updatesPerEpoch !== undefined ? { updatesPerEpoch: o.updatesPerEpoch } : {}),
    ...(o.linksPerUpdate !== undefined ? { linksPerUpdate: o.linksPerUpdate } : {}),
    revision: o.revision ?? 0,
    ...(o.issuedAt !== undefined ? { issuedAt: o.issuedAt } : {}),
  };
}

/**
 * The first field where two policies differ (`format`: not a policy), or null when they match. A bound is compared
 * only when both sides state it: `costPerSubmission` and `maxBodyBytes` exactly; the submission bounds
 * (`epochsPerSubmission`, `updatesPerEpoch`, `linksPerUpdate`) when the witness's (`theirs`) is BELOW the install's
 * (`mine`): the install then composes under it (`ktHardenedLimits`), smaller than it was configured for.
 */
export function ktPolicyMismatch(
  mine: KtWitnessPolicy,
  theirs: unknown,
): "directoryMode" | "requireInitAssertion" | "orgResetWithoutQuorum" | "idpKeys" | "legacyUntil" | "costPerSubmission" | "maxBodyBytes" | (typeof KT_POLICY_BOUNDS)[number] | "format" | null {
  if (typeof theirs !== "object" || theirs === null) return "format";
  const t = theirs as Partial<KtWitnessPolicy>;
  if (t.directoryMode !== mine.directoryMode) return "directoryMode";
  if (t.requireInitAssertion !== mine.requireInitAssertion) return "requireInitAssertion";
  if (t.orgResetWithoutQuorum !== mine.orgResetWithoutQuorum) return "orgResetWithoutQuorum";
  const a = mine.idpKeyIds;
  const b = t.idpKeyIds;
  if (typeof b !== "object" || b === null) return "format";
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i] || a[k] !== (b as Record<string, unknown>)[k])) return "idpKeys";
  if ((t.legacyUntil ?? null) !== mine.legacyUntil) return "legacyUntil";
  for (const f of ["costPerSubmission", "maxBodyBytes"] as const) if (t[f] !== undefined && mine[f] !== undefined && t[f] !== mine[f]) return f;
  for (const f of KT_POLICY_BOUNDS) {
    const b = t[f];
    const a = mine[f];
    if (b !== undefined && a !== undefined && !(typeof b === "number" && b >= a)) return f;
  }
  return null;
}

/**
 * What the install applies once it saw its witness's policy (SF3 of the third review): the STRICTER of each part, so
 * nothing the batch publishes is an epoch the witness refuses, and what only one entity carries blocks that entity
 * only (`ktCheckStep`). The IdP keys both hold with the same `keyId`; an `init` assertion when either requires one; the
 * legacy window when both have one (the earlier end); the org valve when both take it. Null when the witness is of
 * another `directoryMode` or its policy is not one (nothing it would take can be told apart: the batch waits).
 */
export function ktStricterPolicy(local: KtStepPolicy, seen: unknown, directoryMode: "replicated" | "sharded"): KtStepPolicy | null {
  if (ktPolicyMismatch(ktWitnessPolicy({ directoryMode }), seen) === "directoryMode") return null;
  if (typeof seen !== "object" || seen === null) return null;
  const w = seen as KtWitnessPolicy;
  if (typeof w.idpKeyIds !== "object" || w.idpKeyIds === null || typeof w.requireInitAssertion !== "boolean") return null;
  const a = local.admission;
  const idpKeys: Record<string, IdpKeys[string]> = {};
  for (const [issuer, k] of Object.entries(a.idpKeys ?? {})) if (w.idpKeyIds[issuer] === hex(signingKeyId(k))) idpKeys[issuer] = k;
  const hadIdp = Object.keys(a.idpKeys ?? {}).length > 0;
  const requireInitAssertion = (a.requireInitAssertion ?? hadIdp) || w.requireInitAssertion;
  const legacyUntil = a.legacyUntil !== undefined && w.legacyUntil !== null && Number.isSafeInteger(w.legacyUntil) ? Math.min(a.legacyUntil, w.legacyUntil) : undefined;
  return {
    admission: { idpKeys, requireInitAssertion, ...(legacyUntil !== undefined ? { legacyUntil } : {}) },
    ...(local.orgResetWithoutQuorum === true && w.orgResetWithoutQuorum === true ? { orgResetWithoutQuorum: true } : {}),
  };
}

/**
 * The install's bounds hardened by the witness's (N5): its `costPerSubmission` (an epoch's cost never above it), the
 * byte bounds of its `maxBodyBytes`, and its submission bounds (epochs per submission, updates per epoch, links per
 * step: what the batch composes and the relay sends stay at or under the witness's `limits`), when smaller. Null when
 * the witness's are below what one epoch or one link needs (`costPerSubmission` under a link's worst cost, a body under
 * 1 MiB, a submission bound under 1): the batch waits for the operator (`gate: "limits"`).
 */
export function ktHardenedLimits(
  mine: KtLimits,
  seen: { costPerSubmission?: number; maxBodyBytes?: number; epochsPerSubmission?: number; updatesPerEpoch?: number; linksPerUpdate?: number } | null,
): KtLimits | null {
  if (!seen) return mine;
  let out = mine;
  const bounds = [
    ["epochsPerSubmission", seen.epochsPerSubmission],
    ["updatesPerEpoch", seen.updatesPerEpoch],
    ["linksPerStep", seen.linksPerUpdate],
  ] as const;
  for (const [f, w] of bounds) {
    if (w === undefined) continue;
    if (!Number.isSafeInteger(w) || w < 1) return null;
    if (w < out[f]) out = { ...out, [f]: w };
  }
  const c = seen.costPerSubmission;
  if (c !== undefined) {
    if (!Number.isSafeInteger(c) || c < KT_MAX_LINK_COST) return null;
    if (c < out.costPerSubmission) out = { ...out, costPerSubmission: c, costPerEpoch: Math.min(out.costPerEpoch, c) };
  }
  const b = seen.maxBodyBytes;
  if (b !== undefined) {
    if (!Number.isSafeInteger(b) || b < 1024 * 1024) return null;
    const bl = ktByteLimits(b);
    if (bl.epochBytes < out.epochBytes) out = { ...out, ...bl };
  }
  return out;
}

/** The log's own entities (`org:<id>` → the org `id`; `users` → any user; `users:<id>` → the user `id`). */
export function logNamespace(logId: string, chain: SigchainName, entity: string): boolean {
  if (logId === "users") return chain === "user";
  if (logId.startsWith("users:")) return chain === "user" && logId.slice(6) === entity;
  if (logId.startsWith("org:")) return chain === "org" && logId.slice(4) === entity;
  return false;
}

/** Whether `logId` has one of the three shapes (`users`, `users:<userId>`, `org:<orgId>`). */
export function isKtLogIdShape(logId: unknown): logId is string {
  if (typeof logId !== "string") return false;
  if (logId === "users") return true;
  const id = logId.startsWith("users:") ? logId.slice(6) : logId.startsWith("org:") ? logId.slice(4) : null;
  return id !== null && id.length > 0 && idFits(id);
}

/** The log id of an org's shard, of the replicated directory, of a user's sharded directory. */
export const orgLogId = (orgId: string): string => `org:${orgId}`;
export const directoryLogId = (mode: "replicated" | "sharded", userId: string): string => (mode === "sharded" ? `users:${userId}` : "users");

/** Where a log reads its chains (the shard's sigchain tables). */
export interface KtChainSource {
  /** The chain's current head (latest generation), or null. */
  head(chain: SigchainName, entity: string): KtHead | null;
  /** The head of one generation, or null. */
  genHead(chain: SigchainName, entity: string, chainGen: number): KtHead | null;
  /** One link's position and hash, or null. */
  linkHead(chain: SigchainName, entity: string, chainGen: number, seq: number): KtHead | null;
  /** Links `fromSeq..toSeq` of a generation, in order (a step's links: the batch and the witness verify them). */
  links(chain: SigchainName, entity: string, chainGen: number, fromSeq: number, toSeq: number): SignedLink[];
}

/** The log's state row. */
export type KtLogState = { logId: string; treeSize: number; logRoot: Bytes; mapRoot: Bytes; timestamp: number; sth: SignedSth | null };

/** One map transition as stored (and submitted): the entity, its previous and new entries, the update proof. */
export type KtStoredUpdate = { chain: SigchainName; entity: string; old: MapEntry | null; next: MapEntry; proof: Bytes };

/** A step the batch did not map (see `KtBlockReason`), as the store keeps it until a newer generation supersedes it. */
export type KtHeld = { chainGen: number; seq: number };

/**
 * The hold to keep when a batch blocks `next` while `prev` is stored: the higher of the two (a hold never moves down
 * to a generation or a link below it, else batches would cycle between generations: core.ts `nextStep`).
 */
export function ktHigherHold(prev: KtHeld | null, next: KtHeld): KtHeld {
  if (!prev) return next;
  return next.chainGen > prev.chainGen || (next.chainGen === prev.chainGen && next.seq > prev.seq) ? next : prev;
}

/**
 * An epoch as stored: its leaf, and what its links cost (`ktLinkCost`) and weigh (`ktLinkBytes`), recorded by the batch
 * that published it (absent on epochs published before they were recorded). Never part of the leaf hash.
 */
export type KtStoredEpoch = KtLogLeaf & { cost?: number; bytes?: number };

/** Where a log keeps everything (rows in `e2eeComponent`, memory in tests). Synchronous. */
export interface KtLogStore {
  readonly smt: SmtStore;
  state(): KtLogState | null;
  setState(s: KtLogState): void;
  readonly logNode: MerkleNodeAccessor;
  putLogNode(level: number, index: number, hash: Bytes): void;
  epoch(index: number): KtStoredEpoch | null;
  /** `meta`: the epoch's links' cost and bytes (what `submissionFrom` budgets with before reading them). */
  putEpoch(leaf: KtLogLeaf, meta?: { cost: number; bytes: number }): void;
  entry(chain: SigchainName, entity: string): MapEntry | null;
  putEntry(chain: SigchainName, entity: string, e: MapEntry): void;
  /** The verifier's checkpoint at the entity's mapped head (the same the witness keeps), or null. */
  checkpoint(chain: SigchainName, entity: string): SigchainCheckpoint | null;
  putCheckpoint(chain: SigchainName, entity: string, cp: SigchainCheckpoint): void;
  /** The entity's blocked step, if any (`KtBatchResult.blocked`, recorded by the caller). */
  held?(chain: SigchainName, entity: string): KtHeld | null;
  updates(index: number): KtStoredUpdate[];
  putUpdate(index: number, ord: number, u: KtStoredUpdate): void;
  /** The log's signing key (created on first use by the caller). */
  signingKey(): { suite: SignatureSuite; secretKey: Uint8Array };
  /** What the batch spent so far (documents read, writes), for `KtBudget`; absent: unmetered (memory). */
  meter?(): { reads: number; writes: number };
  /** Writes what the batch buffered (a write-back SMT cache), once at its end. */
  flush?(): void;
}

/** The links an update carries: the step's NEW links (after the old entry, or from seq 1 of a new generation). */
export function stepLinks(old: { chainGen: number; latestSeq: number } | null, next: { chainGen: number; latestSeq: number }): { chainGen: number; from: number; to: number } {
  return { chainGen: next.chainGen, from: old !== null && old.chainGen === next.chainGen ? old.latestSeq + 1 : 1, to: next.latestSeq };
}

/**
 * The next map entry of an entity, one step at a time (see the module comment), or null when caught up (or held with
 * nothing newer): a step goes at most `maxLinks` past the old entry; a `held` (blocked) step is never retried, a
 * later generation supersedes it (its seq 1), and before it only the valid prefix is mapped.
 */
export function nextStep(old: MapEntry | null, src: KtChainSource, chain: SigchainName, entity: string, o: { maxLinks?: number; held?: KtHeld | null } = {}): KtHead | null {
  const cur = src.head(chain, entity);
  if (!cur) return null;
  const max = o.maxLinks ?? Number.MAX_SAFE_INTEGER;
  const within = (gen: number, target: KtHead): KtHead | null => {
    const from = old && old.chainGen === gen ? old.latestSeq : 0;
    return target.seq - from > max ? src.linkHead(chain, entity, gen, from + max) : target;
  };
  let step: KtHead | null;
  // A first entry is the seq 1 of the LATEST generation: clients verify only that one (a first contact above
  // generation 1 is a reset for them, `acceptReset`), so a chain's earlier history is never replayed into the map.
  if (!old) step = src.linkHead(chain, entity, cur.chainGen, 1);
  else if (old.chainGen === cur.chainGen) step = cur.seq > old.latestSeq ? within(cur.chainGen, cur) : null;
  else if (old.chainGen > cur.chainGen) step = null;
  else {
    const gh = src.genHead(chain, entity, old.chainGen);
    step = gh && gh.seq > old.latestSeq ? within(old.chainGen, gh) : src.linkHead(chain, entity, old.chainGen + 1, 1);
  }
  const h = o.held;
  if (!step || !h) return step;
  if (step.chainGen > h.chainGen || (step.chainGen === h.chainGen && step.seq < h.seq)) return step;
  // The valid prefix before the held link first, then nothing of that generation: the next one supersedes it. A step
  // of an EARLIER generation than the hold is superseded too (a hold only moves up: the generations below it were
  // given up before it was recorded), so a batch never cycles back to a generation it left.
  if (old && old.chainGen === h.chainGen && old.latestSeq < h.seq - 1) return src.linkHead(chain, entity, h.chainGen, h.seq - 1);
  return cur.chainGen > h.chainGen ? src.linkHead(chain, entity, h.chainGen + 1, 1) : null;
}

/** What the batch and the witness check a step's links against: the install's admission policy and the org valve. */
export type KtStepPolicy = { admission: KtAdmissionPolicy; orgResetWithoutQuorum?: boolean };

/**
 * A step's verdict (`ktCheckStep`): the checkpoint after it, the assertion whose `jti` it consumes, the org creator
 * whose key the witness must know; or the refusal (a `Kt*` error) and, for a link the verifier refused, its seq, with
 * the verdict of the links before it (`prefix`: the batch maps it as is, never verifying it again). `cost`: the
 * verification cost (`ktLinkCost`) of every link the check verified, a retry's included (what the batch charges).
 */
export type KtStepOk = { ok: true; checkpoint: SigchainCheckpoint; assertion: IdpAssertion | null; creator: { userId: string; keyId: Bytes } | null };
export type KtStepVerdict = (KtStepOk | { ok: false; error: Error; failedSeq?: number; prefix?: KtStepOk }) & { cost: number };

/** A sigchain refusal as the witness's error (a fork against the map's head is a split view). */
export function ktLinksRefusal(x: unknown): Error {
  if (isOwnErrorCode(x, "E2eeSigchainInvalid")) {
    const reason = (x as { data?: { reason?: string } }).data?.reason;
    if (reason === "fork") return ktSplitView("fork");
    if (reason === "rollback") return ktUnauthenticated("rollback");
    const direct: Readonly<Record<string, KtUnauthenticatedReason>> = { entity: "entity", root: "root", creator: "creator", quorum: "quorum" };
    return ktUnauthenticated(reason !== undefined && reason in direct ? direct[reason]! : "links");
  }
  if (isOwnErrorCode(x, "KtUnauthenticatedHeadError") || isOwnErrorCode(x, "KtSplitViewDetected")) return x as Error;
  return ktUnauthenticated("links");
}

/**
 * THE check of one step's links, run by the witness on admission AND by the batch before mapping (so the batch never
 * publishes what the witness refuses): the links are exactly the step's new ones (`stepLinks`); a generation's first
 * link is the right event (`init` / `org_init` at generation 1, `recovery_reset` after), a user's carries its IdP
 * assertion by the install's rule at the epoch's `ts` (`ktAssertionRefusal`), an org's names the entity; then
 * `extendSigchain` from the checkpoint (a new generation is accepted here: the assertion or the quorum authorizes it;
 * a user reset may skip generations never admitted; an org reset counts the checkpoint's admins, or none for a first
 * entry, or, without the quorum, passes only with the valve); the result is exactly the entry (generation, seq, hash)
 * and the checkpoint stays under `KT_CHECKPOINT_MAX_BYTES`.
 */
export function ktCheckStep(
  cp: SigchainCheckpoint | null,
  chain: SigchainName,
  entity: string,
  old: { chainGen: number; latestSeq: number } | null,
  next: { chainGen: number; latestSeq: number; latestSigchainHash: Uint8Array },
  links: readonly SignedLink[],
  policy: KtStepPolicy,
  ts: number,
  /**
   * `prefix: false`: a refused step keeps no prefix (the witness, which never maps one, skips the size bound). Else a
   * step over the checkpoint cap is cut, in the same pass, before the first link whose checkpoint's REAL size passes
   * the cap (an over-estimate, `ktCheckpointGrowth`, only picks the links to measure).
   */
  o: { readonly prefix?: boolean } = {},
): KtStepVerdict {
  let cost = 0;
  const no = (error: Error, failedSeq?: number, prefix?: KtStepOk | null): KtStepVerdict => ({ ok: false, error, ...(failedSeq !== undefined ? { failedSeq } : {}), ...(prefix ? { prefix } : {}), cost });
  // The links must be the step's new ones: `extendSigchain` takes them only right after the checkpoint (or from seq 1
  // of a new generation), and the head they verify to must be the entry's (an inflated `latestSeq` is `seq`).
  if (!Array.isArray(links) || links.length < 1) return no(ktUnauthenticated("links"));
  if (old !== null && cp === null) return no(ktUnauthenticated("links"));
  const same = old !== null && old.chainGen === next.chainGen;
  let first: ParsedLink;
  try {
    first = parseSigchainLink(links[0]!, chain);
  } catch (x) {
    return no(ktLinksRefusal(x));
  }
  let assertion: IdpAssertion | null = null;
  let creator: { userId: string; keyId: Bytes } | null = null;
  if (!same) {
    const genesis = next.chainGen === 1;
    if (chain === "user") {
      const e = first.event as UserEvent;
      if (genesis ? e.type !== "init" : e.type !== "recovery_reset") return no(ktUnauthenticated(old ? "reset" : "links"));
      // The assertion's signature is verified before any link: charged whether it is refused or not.
      cost += ktAssertionCost(e, policy.admission, ts, old === null);
      const refusal = ktAssertionRefusal(e, { entity, chainGen: next.chainGen }, policy.admission, ts, old === null);
      if (refusal) return no(ktUnauthenticated(refusal));
      assertion = ktCheckedAssertion(e, policy.admission, ts, old === null);
    } else {
      const ev = first.event as OrgEvent;
      if (genesis ? ev.type !== "org_init" : ev.type !== "recovery_reset") return no(ktUnauthenticated(old ? "reset" : "links"));
      const e = ev as Extract<OrgEvent, { type: "org_init" | "recovery_reset" }>;
      if (e.orgId !== entity || first.entity !== entity) return no(ktUnauthenticated("entity"));
      creator = { userId: e.creatorUserId, keyId: signingKeyId(e.creatorMasterKey) };
    }
  }
  const okOf = (checkpoint: SigchainCheckpoint): KtStepOk => ({ ok: true, checkpoint, assertion, creator });
  // An org reset may skip generations never admitted only through the install's valve (no quorum to count: the
  // skipped generation's admins are unknown here); its `replaces` may name a link after the admitted head of the
  // checkpoint's generation (links never admitted, a generation blocked midway), the quorum still counted against the
  // checkpoint's admins. Both are the KT rules of `extendSigchain` (`replacesAhead`, `allowSkip`), never the client's.
  const skip = !same && old !== null && next.chainGen > old.chainGen + 1;
  if (chain === "org" && skip && policy.orgResetWithoutQuorum !== true) return no(ktUnauthenticated("generation"));
  // The size cut. A cheap bound first: from the real size of the last checkpoint measured (`measured`: the step's
  // starting one; a new generation starts from nothing), each link adds `ktCheckpointGrowth` against it plus what it
  // may widen. Where the bound passes the cap (`suspect`), the checkpoint AFTER that link is measured (at the next link,
  // or at the end): over the cap, the step is cut before it (`cut`, the checkpoint before it kept); else the bound
  // restarts from that real size. Only a real overflow places a hold (a replacement the bound counted never does).
  let measured: SigchainCheckpoint | null = same ? cp : null;
  let bound = measured ? ktCheckpointBytes(measured) : 0;
  let suspect: SigchainMark | null = null;
  let cut: SigchainMark | null = null;
  const mark = (l: ParsedLink, before: () => SigchainCheckpoint | null): boolean => {
    if (suspect) {
      const c = before()!;
      const size = ktCheckpointBytes(c);
      if (size > KT_CHECKPOINT_MAX_BYTES) {
        cut = suspect;
        return true;
      }
      measured = c;
      bound = size;
      suspect = null;
    }
    bound += ktCheckpointGrowth(l, growthView(measured)) + LINK_WIDENING;
    if (bound > KT_CHECKPOINT_MAX_BYTES) suspect = { seq: l.seq, checkpoint: l.seq === 1 ? null : measured && measured.seq === l.seq - 1 ? measured : before() };
    return false;
  };
  // The cut of a checkpoint `c` the pass ended on over the cap: the one found, else the link still suspected (its own
  // checkpoint is `c`; the bound being an over-estimate, the overflow is never before the first suspect).
  const cutOf = (): SigchainMark | null => cut ?? suspect;
  // What a pass verified: up to the refused link (`earlyExit`; its position in `links`, never its declared seq), or all.
  const charge = (r: { ok: true } | { ok: false; failedIndex: number }) => {
    const upTo = r.ok ? links.length : Math.min(links.length, r.failedIndex + 1);
    for (let i = 0; i < upTo; i++) cost += ktLinkCost(links[i]!);
  };
  const run = (withoutQuorum: boolean) => {
    const r = extendSigchainPrefix(cp, chain, entity, links, {
      acceptReset: !same,
      allowSkip: chain === "user" || withoutQuorum,
      replacesAhead: true,
      earlyExit: true,
      ...(withoutQuorum ? { withoutQuorum: true } : {}),
      ...(o.prefix === false ? {} : { mark }),
    });
    charge(r);
    return r;
  };
  let r = run(chain === "org" && skip);
  if (!r.ok && chain === "org" && !same && old !== null && policy.orgResetWithoutQuorum === true && !skip) {
    const reason = isOwnErrorCode(r.error, "E2eeSigchainInvalid") ? (r.error as { data?: { reason?: string } }).data?.reason : undefined;
    if (reason === "quorum") {
      // The reset link alone failed (a generation's first link is verified by itself): only it is verified twice.
      [measured, bound, suspect, cut] = [null, 0, null, null];
      r = run(true);
    }
  }
  const fitting = (c: SigchainCheckpoint | null): c is SigchainCheckpoint => c !== null && ktCheckpointBytes(c) <= KT_CHECKPOINT_MAX_BYTES;
  const limited = (): KtStepVerdict => {
    const m = cutOf();
    return no(ktUnauthenticated("limit"), m?.seq ?? first.seq, fitting(m?.checkpoint ?? null) ? okOf(m!.checkpoint!) : null);
  };
  if (!r.ok) {
    if (o.prefix === false) return no(ktLinksRefusal(r.error), r.failedSeq);
    // The links before the refused one stay mapped, cut where the real size passes the cap when the prefix does.
    if (r.prefix !== null && !fitting(r.prefix)) return limited();
    return no(ktLinksRefusal(r.error), r.failedSeq, r.prefix ? okOf(r.prefix) : null);
  }
  const checkpoint = r.checkpoint;
  if (checkpoint.chainGen !== next.chainGen) return no(ktUnauthenticated("generation"));
  if (checkpoint.seq !== next.latestSeq) return no(ktUnauthenticated("seq"));
  if (!constantTimeEqual(checkpoint.head, next.latestSigchainHash)) return no(ktUnauthenticated("hash"));
  if (ktCheckpointBytes(checkpoint) > KT_CHECKPOINT_MAX_BYTES) {
    if (o.prefix === false) return no(ktUnauthenticated("limit"));
    // Blocked from the first link that does not fit (N3): a generation outgrowing the cap keeps what it can.
    return limited();
  }
  return { ...okOf(checkpoint), cost };
}

/**
 * Why a step is not mapped (the entity's later generations still can be; the caller records it): its links (a
 * signature, an event rule), its assertion, a `jti` already used, the checkpoint's size, or (an org reset the valve lets a
 * newer generation skip) a creator key the witness has not confirmed.
 */
export type KtBlockReason = "links" | "assertion" | "expired" | "replay" | "size" | "creator";
export type KtBlockedStep = { chain: SigchainName; entity: string; chainGen: number; seq: number; reason: KtBlockReason };
/** A step that waits for the witness to know its org creator's key (`creatorKnown`). */
export type KtWaitingStep = { chain: SigchainName; entity: string; chainGen: number; seq: number; creatorUserId: string; creatorKeyId: Bytes };

export type KtBatchResult = {
  /** Epochs published by this batch (0: nothing pending, or nothing that fits). */
  epochs: number;
  /** Entities still behind their chain's head (the caller schedules another batch). */
  pending: { chain: SigchainName; entity: string }[];
  /** Entities whose next step the witness would refuse: their valid prefix mapped, no longer pending. */
  blocked: KtBlockedStep[];
  /** Entities whose step waits for its creator (no longer pending: the caller resumes them). */
  waiting: KtWaitingStep[];
  /** Entities whose held step a newer generation superseded (the caller drops the record). */
  cleared: { chain: SigchainName; entity: string }[];
  /** Whether the batch stopped on its budget (more may be pending than `pending` shows: the caller's unread rows). */
  budgetStop: boolean;
  state: KtLogState | null;
};

export type KtBatchOptions = {
  limits?: KtLimits;
  /** What the batch may spend (with a metered store). Default `KT_BATCH_BUDGET`. */
  budget?: KtBudget;
  /** The install's admission policy (`ktAssertionRefusal`): the witness's. Default: none (no IdP keys). */
  admission?: KtAdmissionPolicy;
  /** The install's `orgResetWithoutQuorum` (the witness's too). */
  orgResetWithoutQuorum?: boolean;
  /** Whether the witness admitted `keyId` for the creator's user chain; absent: not gated (no witness to refuse). */
  creatorKnown?: (userId: string, keyId: Bytes) => boolean;
  /** Whether `(issuer, jti)` is taken by ANOTHER generation start than this one; the batch reserves the ones it maps (`onJti`). */
  jtiTaken?: (issuer: string, jti: string, chain: SigchainName, entity: string, chainGen: number) => boolean;
  onJti?: (a: IdpAssertion, chain: SigchainName, entity: string, chainGen: number) => void;
};

/** The lowest budget that still lets a batch map one step and close its epoch (a rescheduled batch never goes below). */
export const KT_BATCH_FLOOR: KtBudget = Object.freeze({ reads: 256 + 2 * 64 + 128, writes: 128 + 2 * 32 + 64 });

const blockReason = (e: Error): KtBlockReason => {
  const r = (e as { data?: { reason?: string } }).data?.reason;
  return r === "assertion" || r === "expired" ? r : r === "limit" ? "size" : "links";
};

/**
 * Publishes the pending entities: as many epochs as their steps need (at most `epochsPerBatch`, each of at most
 * `updatesPerEpoch` entities, `costPerEpoch` and `epochBytes`), then one STH, within the budget (`costPerBatch` of
 * links verified, documents read and writes). Every step passes `ktCheckStep` first (see the module comment). `now`
 * is the epoch's timestamp (never before the previous one).
 */
export function publishBatch(store: KtLogStore, src: KtChainSource, logId: string, pending: readonly { chain: SigchainName; entity: string }[], now: number, o: KtBatchOptions = {}): KtBatchResult {
  const limits = o.limits ?? KT_LIMITS;
  const budget = o.budget ?? KT_BATCH_BUDGET;
  const policy: KtStepPolicy = { admission: o.admission ?? {}, ...(o.orgResetWithoutQuorum ? { orgResetWithoutQuorum: true } : {}) };
  let state = store.state();
  const ts = Math.max(now, state?.timestamp ?? 0);
  let queue = dedupe(pending.filter((p) => logNamespace(logId, p.chain, p.entity)));
  const blocked: KtBlockedStep[] = [];
  const waiting: KtWaitingStep[] = [];
  const cleared: { chain: SigchainName; entity: string }[] = [];
  // Blocked this call while a newer generation is already stored: pending again (the next batch, with the hold
  // persisted, reaches `nextStep` with it, so the newer generation supersedes it), never retried in this call.
  const carry: { chain: SigchainName; entity: string }[] = [];
  const newerStored = (p: { chain: SigchainName; entity: string }, chainGen: number) => (src.head(p.chain, p.entity)?.chainGen ?? 0) > chainGen;
  const jtis = new Set<string>();
  let epochs = 0;
  let budgetStop = false;
  let batchCost = 0;
  // The most one update cost so far (documents read, writes), to stop before the budget; the reserve closes an epoch.
  let worst = { reads: 64, writes: 32 };
  const reserve = { reads: 256, writes: 128 };
  const fits = () => {
    const m = store.meter?.();
    if (!m) return true;
    return m.reads + 2 * worst.reads + reserve.reads <= budget.reads && m.writes + 2 * worst.writes + reserve.writes <= budget.writes;
  };
  while (queue.length > 0 && epochs < limits.epochsPerBatch && !budgetStop) {
    const index = state?.treeSize ?? 0;
    const updates: KtStoredUpdate[] = [];
    const still: typeof queue = [];
    let epochCost = 0;
    let epochBytes = 0;
    for (const p of queue) {
      if (updates.length >= limits.updatesPerEpoch || budgetStop) {
        still.push(p);
        continue;
      }
      if (!fits() || batchCost >= limits.costPerBatch) {
        budgetStop = true;
        still.push(p);
        continue;
      }
      const before = store.meter?.();
      const old = store.entry(p.chain, p.entity);
      const held = store.held?.(p.chain, p.entity) ?? null;
      const target = nextStep(old, src, p.chain, p.entity, { maxLinks: limits.linksPerStep, held });
      if (!target) continue;
      const range = stepLinks(old, { chainGen: target.chainGen, latestSeq: target.seq });
      const all = src.links(p.chain, p.entity, target.chainGen, range.from, target.seq);
      // A step is any prefix of its links: as many as the epoch's and the batch's cost and bytes leave (one at least).
      let n = 0;
      let cost = 0;
      let bytes = 0;
      for (const l of all) {
        const c = ktLinkCost(l);
        const b = ktLinkBytes(l);
        if (n > 0 && (epochCost + cost + c > limits.costPerEpoch || batchCost + cost + c > limits.costPerBatch || epochBytes + bytes + b > limits.epochBytes)) break;
        n++;
        cost += c;
        bytes += b;
      }
      if (n === 0 || (updates.length > 0 && (epochCost + cost > limits.costPerEpoch || epochBytes + bytes > limits.epochBytes))) {
        still.push(p);
        continue;
      }
      if (batchCost > 0 && batchCost + cost > limits.costPerBatch) {
        budgetStop = true;
        still.push(p);
        continue;
      }
      let links = all.slice(0, n);
      const cp = store.checkpoint(p.chain, p.entity);
      const entryOf = (ls: readonly SignedLink[]) => {
        const last = parseSigchainLink(ls[ls.length - 1]!, p.chain);
        return { chainGen: last.chainGen, latestSeq: last.seq, latestSigchainHash: last.hash };
      };
      let head = entryOf(links);
      const verdict = ktCheckStep(cp, p.chain, p.entity, old, head, links, policy, ts);
      // Everything the check verified is charged (a refused step's links, a retry), never verified a second time.
      batchCost += verdict.cost;
      let block: KtBlockedStep | null = null;
      let v: KtStepOk;
      if (!verdict.ok) {
        block = { chain: p.chain, entity: p.entity, chainGen: head.chainGen, seq: verdict.failedSeq ?? range.from, reason: blockReason(verdict.error) };
        // The valid prefix of the step is still mapped (a new generation's too, from its seq 1), as the check left it;
        // the link that fails and the rest are blocked.
        if (!verdict.prefix) {
          blocked.push(block);
          if (newerStored(p, block.chainGen)) carry.push(p);
          continue;
        }
        v = verdict.prefix;
        links = links.slice(0, v.checkpoint.seq - range.from + 1);
        head = entryOf(links);
      } else v = verdict;
      if (v.creator && o.creatorKnown && !o.creatorKnown(v.creator.userId, v.creator.keyId)) {
        // A newer generation is stored and the valve lets an org reset skip this one: blocked (`creator`), so the newer
        // one supersedes it (N1: an org reset is the way out of a creator the witness never admits). Else it waits.
        if (p.chain === "org" && policy.orgResetWithoutQuorum === true && newerStored(p, head.chainGen)) {
          blocked.push({ chain: p.chain, entity: p.entity, chainGen: head.chainGen, seq: range.from, reason: "creator" });
          carry.push(p);
          continue;
        }
        waiting.push({ chain: p.chain, entity: p.entity, chainGen: head.chainGen, seq: head.latestSeq, creatorUserId: v.creator.userId, creatorKeyId: v.creator.keyId });
        continue;
      }
      if (v.assertion) {
        const k = `${v.assertion.issuer}\u0000${v.assertion.jti}`;
        if (jtis.has(k) || o.jtiTaken?.(v.assertion.issuer, v.assertion.jti, p.chain, p.entity, head.chainGen) === true) {
          blocked.push({ chain: p.chain, entity: p.entity, chainGen: head.chainGen, seq: 1, reason: "replay" });
          if (newerStored(p, head.chainGen)) carry.push(p);
          continue;
        }
        jtis.add(k);
        o.onJti?.(v.assertion, p.chain, p.entity, head.chainGen);
      }
      epochCost += links.reduce((t, l) => t + ktLinkCost(l), 0);
      epochBytes += links.reduce((t, l) => t + ktLinkBytes(l), 0);
      const next: MapEntry = { chainGen: head.chainGen, latestSeq: head.latestSeq, latestSigchainHash: new Uint8Array(head.latestSigchainHash) as Bytes, entryTimestamp: ts, genTimestamp: old && old.chainGen === head.chainGen ? old.genTimestamp : ts };
      const { proof } = smtPut(store.smt, mapKey(p.chain, p.entity), mapEntryHash(next));
      store.putEntry(p.chain, p.entity, next);
      store.putCheckpoint(p.chain, p.entity, v.checkpoint);
      updates.push({ chain: p.chain, entity: p.entity, old, next, proof: encodeSmtProof(proof) });
      if (held && head.chainGen > held.chainGen) cleared.push({ chain: p.chain, entity: p.entity });
      if (block) {
        blocked.push(block);
        if (newerStored(p, block.chainGen)) carry.push(p);
      } else {
        const cur = src.head(p.chain, p.entity);
        if (cur && !sameHead(next, cur)) still.push(p);
      }
      const after = store.meter?.();
      if (before && after) worst = { reads: Math.max(worst.reads, after.reads - before.reads + 2), writes: Math.max(worst.writes, after.writes - before.writes + 2) };
    }
    queue = still;
    if (updates.length === 0) break;
    const mapRoot = smtStoredRoot(store.smt);
    const leaf: KtLogLeaf = { index, mapRoot, timestamp: ts };
    for (const n of merkleAppend(index, ktLeafHash(leaf), store.logNode)) store.putLogNode(n.level, n.index, n.hash);
    store.putEpoch(leaf, { cost: epochCost, bytes: epochBytes });
    updates.forEach((u, ord) => store.putUpdate(index, ord, u));
    const treeSize = index + 1;
    state = { logId, treeSize, logRoot: merkleRoot(treeSize, store.logNode), mapRoot, timestamp: ts, sth: null };
    epochs++;
  }
  store.flush?.();
  if (epochs > 0 && state) {
    state = { ...state, sth: signSth({ logId, treeSize: state.treeSize, logRoot: state.logRoot, mapRoot: state.mapRoot, timestamp: state.timestamp }, store.signingKey()) };
    store.setState(state);
  }
  return { epochs, pending: [...queue, ...carry], blocked, waiting, cleared, budgetStop, state };
}

const sameHead = (e: MapEntry, h: KtHead) => e.chainGen === h.chainGen && e.latestSeq === h.seq && constantTimeEqual(e.latestSigchainHash, h.hash);

function dedupe<T extends { chain: string; entity: string }>(xs: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of xs) {
    const k = `${x.chain}\u0000${x.entity}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(x);
    }
  }
  return out;
}

/** The STH of the log at `treeSize` (≤ the current size), signed now with the log's key (deterministic fields). */
export function sthAt(store: KtLogStore, logId: string, treeSize: number): SignedSth {
  const state = store.state();
  if (!state || !Number.isSafeInteger(treeSize) || treeSize < 1 || treeSize > state.treeSize) throw invalidInput("sth", "range");
  if (treeSize === state.treeSize && state.sth) return state.sth;
  const leaf = store.epoch(treeSize - 1)!;
  return signSth({ logId, treeSize, logRoot: merkleRoot(treeSize, store.logNode), mapRoot: leaf.mapRoot, timestamp: leaf.timestamp }, store.signingKey());
}

/**
 * What a client verifies an entity's head with (`verifyWithKt`): the latest STH, the last leaf and its inclusion
 * proof, the entity's map proof and entry (or its absence), and (with `fromSize`, the client's pinned tree size) the
 * consistency proof from there. Null before the first batch.
 */
export type KtProofBundle = {
  sth: SignedSth;
  leaf: KtLogLeaf;
  inclusion: Bytes[];
  /** The entity's SMT proof under `sth.mapRoot` (`encodeSmtProof`). */
  mapProof: Bytes;
  entry: MapEntry | null;
  /** From `fromSize` to `sth.treeSize` (absent without `fromSize`). */
  consistency?: Bytes[];
  /**
   * Witnesses' cosignatures of `sth` the relay collected (`kt.submit`): a client that pinned their keys
   * (`KtVerifyOptions.cosigners`) counts them as the witnesses' word without reaching them.
   */
  cosigs?: WitnessCosig[];
};

/** Just the leaf of a stored epoch (its cost and bytes stay on the server). */
const leafOf = (e: KtStoredEpoch): KtLogLeaf => ({ index: e.index, mapRoot: e.mapRoot, timestamp: e.timestamp });

export function proofBundle(store: KtLogStore, chain: SigchainName, entity: string, fromSize?: number): KtProofBundle | null {
  const state = store.state();
  if (!state || !state.sth) return null;
  const n = state.treeSize;
  const leaf = leafOf(store.epoch(n - 1)!);
  const bundle: KtProofBundle = {
    sth: state.sth,
    leaf,
    inclusion: merkleInclusionProof(n - 1, n, store.logNode),
    mapProof: encodeSmtProof(smtProve(store.smt, mapKey(chain, entity))),
    entry: store.entry(chain, entity),
  };
  if (fromSize !== undefined) {
    if (!Number.isSafeInteger(fromSize) || fromSize < 0 || fromSize > n) throw invalidInput("sth", "range");
    bundle.consistency = merkleConsistencyProof(fromSize, n, store.logNode);
  }
  return bundle;
}

/** A consistency proof between two sizes of the log (gossip: two clients holding different STHs). */
export function consistencyBetween(store: KtLogStore, from: number, to: number): Bytes[] {
  const state = store.state();
  if (!state || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to || to > state.treeSize) throw invalidInput("sth", "range");
  return merkleConsistencyProof(from, to, store.logNode);
}

// ------------------------------------------------------------------------------------------- submissions

/** One map transition as the witness checks it, with the signed links that authenticate it. */
export type KtSubmittedUpdate = KtStoredUpdate & {
  /** The step's NEW links (`stepLinks`): after `old.latestSeq` in its generation, or from seq 1 of a new one. */
  links: SignedLink[];
};
export type KtSubmittedEpoch = KtLogLeaf & { updates: KtSubmittedUpdate[] };

/**
 * What a witness admits (`KeyTransparencyWitness.submit`): an STH, the consistency proof from the witness's
 * `highestSth.treeSize` (`fromSize`), and every epoch from `fromSize` to the STH's size with its updates and links.
 * Self-authenticating: anyone can relay it (the log's action, a client, a monitor); the witness trusts none of them.
 */
export type KtSubmission = { logId: string; fromSize: number; sth: SignedSth; consistency: Bytes[]; epochs: KtSubmittedEpoch[] };

/**
 * The submission from `fromSize` (the witness's highest size): at most `epochsPerSubmission` epochs and, past the
 * first, `costPerSubmission` of links and `submissionBytes`, checked BEFORE an epoch's updates and links are read: from
 * the epoch's recorded `cost` and `bytes` (`KtStoredEpoch`: its links' bytes, a lower bound), else (an epoch
 * published before they were recorded) from its link count (a link costs at least 1); then from what it carries once
 * read: its links and, per update, its serialized map proof and entries (`ktUpdateBytes`). An epoch alone always fits (`costPerEpoch`,
 * `epochBytes`), so what one submission reads and what the witness verifies are bounded whatever the chains' lengths:
 * a backlog of any size (thousands of links, hybrid signatures) goes in as many submissions as it needs.
 */
export function submissionFrom(store: KtLogStore, src: KtChainSource, logId: string, fromSize: number, limits: KtLimits = KT_LIMITS): KtSubmission | null {
  const state = store.state();
  if (!Number.isSafeInteger(fromSize) || fromSize < 0) throw invalidInput("submission", "range");
  // A log with no STH yet (the relay fetches the witness's policy before the first batch): nothing to submit from 0.
  if (!state) {
    if (fromSize === 0) return null;
    throw invalidInput("submission", "range");
  }
  if (fromSize >= state.treeSize) return null;
  const last = Math.min(state.treeSize, fromSize + limits.epochsPerSubmission);
  const epochs: KtSubmittedEpoch[] = [];
  let count = 0;
  let cost = 0;
  let bytes = 0;
  for (let i = fromSize; i < last; i++) {
    const e = store.epoch(i)!;
    const leaf = leafOf(e);
    // Recorded: whether it fits is known before reading anything else of the epoch.
    if (epochs.length > 0 && typeof e.cost === "number" && typeof e.bytes === "number" && (cost + e.cost > limits.costPerSubmission || bytes + e.bytes > limits.submissionBytes)) break;
    const stored = store.updates(i);
    const ranges = stored.map((u) => stepLinks(u.old, u.next));
    const n = ranges.reduce((t, r) => t + Math.max(0, r.to - r.from + 1), 0);
    if (epochs.length > 0 && count + n > limits.costPerSubmission) break;
    // Serialized map proofs and entries travel too (an epoch's recorded `bytes` counts its links only): charge them
    // before reading links so an epoch that cannot fit never loads its links unnecessarily.
    const overhead = stored.reduce((t, u) => t + ktUpdateBytes(u), 0);
    if (epochs.length > 0 && bytes + overhead + (typeof e.bytes === "number" ? e.bytes : 0) > limits.submissionBytes) break;
    let c = 0;
    let b = overhead;
    const updates = stored.map((u, k): KtSubmittedUpdate => {
      const r = ranges[k]!;
      const links = src.links(u.chain, u.entity, r.chainGen, r.from, r.to);
      for (const l of links) {
        c += ktLinkCost(l);
        b += ktLinkBytes(l);
      }
      return { ...u, links };
    });
    if (epochs.length > 0 && (cost + c > limits.costPerSubmission || bytes + b > limits.submissionBytes)) break;
    count += n;
    cost += c;
    bytes += b;
    epochs.push({ ...leaf, updates });
  }
  const to = fromSize + epochs.length;
  return { logId, fromSize, sth: sthAt(store, logId, to), consistency: merkleConsistencyProof(fromSize, to, store.logNode), epochs };
}

// ------------------------------------------------------------------------------------------------ memory

/**
 * A whole log in memory, with its own chains (the unit tests' honest server, and the base of their lying ones).
 * `chains` holds every generation's links per entity.
 */
export class MemoryKtLog implements KtLogStore, KtChainSource {
  readonly smt = new MemorySmt();
  private st: KtLogState | null = null;
  private readonly nodes = new Map<string, Bytes>();
  private readonly epochs: KtStoredEpoch[] = [];
  private readonly entries = new Map<string, MapEntry>();
  private readonly checkpoints = new Map<string, SigchainCheckpoint>();
  /** Blocked steps (what `e2eeComponent` keeps in `kt_blocked`), recorded and cleared by `publish`. */
  readonly heldSteps = new Map<string, KtHeld>();
  private readonly jtis = new Map<string, string>();
  private readonly updateRows = new Map<number, KtStoredUpdate[]>();
  /** `chain\0entity` → generation → links. */
  readonly chains = new Map<string, Map<number, SignedLink[]>>();
  private readonly hashes = new Map<string, KtHead[]>();
  constructor(
    readonly logId: string,
    private readonly key: { suite: SignatureSuite; secretKey: Uint8Array },
    private readonly parse: (chain: SigchainName, link: SignedLink) => KtHead,
  ) {}

  /** Sets an entity's links of one generation (what the shard's chain table holds). */
  setLinks(chain: SigchainName, entity: string, chainGen: number, links: SignedLink[]): this {
    const k = `${chain}\u0000${entity}`;
    const gens = this.chains.get(k) ?? new Map<number, SignedLink[]>();
    gens.set(chainGen, [...links]);
    this.chains.set(k, gens);
    this.hashes.set(
      `${k}\u0000${chainGen}`,
      links.map((l) => this.parse(chain, l)),
    );
    return this;
  }

  /** Runs a batch over the given entities at `now` (recording blocked steps and `jti`s like the component). */
  publish(entities: { chain: SigchainName; entity: string }[], now: number, o: KtBatchOptions = {}): KtBatchResult {
    const r = publishBatch(this, this, this.logId, entities, now, {
      jtiTaken: (i, j, c, e, g) => {
        const owner = this.jtis.get(`${i}\u0000${j}`);
        return owner !== undefined && owner !== `${c}\u0000${e}\u0000${g}`;
      },
      onJti: (a, c, e, g) => this.jtis.set(`${a.issuer}\u0000${a.jti}`, `${c}\u0000${e}\u0000${g}`),
      ...o,
    });
    // Cleared first (a hold a newer generation superseded), then the new holds, never below the one kept.
    for (const c of r.cleared) this.heldSteps.delete(`${c.chain}\u0000${c.entity}`);
    for (const b of r.blocked) {
      const k = `${b.chain}\u0000${b.entity}`;
      this.heldSteps.set(k, ktHigherHold(this.heldSteps.get(k) ?? null, { chainGen: b.chainGen, seq: b.seq }));
    }
    return r;
  }
  submission(fromSize: number, limits: KtLimits = KT_LIMITS): KtSubmission | null {
    return submissionFrom(this, this, this.logId, fromSize, limits);
  }
  bundle(chain: SigchainName, entity: string, fromSize?: number): KtProofBundle | null {
    return proofBundle(this, chain, entity, fromSize);
  }

  // KtChainSource
  head(chain: SigchainName, entity: string): KtHead | null {
    const gens = this.chains.get(`${chain}\u0000${entity}`);
    if (!gens || gens.size === 0) return null;
    return this.genHead(chain, entity, Math.max(...gens.keys()));
  }
  genHead(chain: SigchainName, entity: string, chainGen: number): KtHead | null {
    const hs = this.hashes.get(`${chain}\u0000${entity}\u0000${chainGen}`);
    return hs && hs.length > 0 ? hs[hs.length - 1]! : null;
  }
  linkHead(chain: SigchainName, entity: string, chainGen: number, seq: number): KtHead | null {
    return this.hashes.get(`${chain}\u0000${entity}\u0000${chainGen}`)?.[seq - 1] ?? null;
  }
  links(chain: SigchainName, entity: string, chainGen: number, fromSeq: number, toSeq: number): SignedLink[] {
    return (this.chains.get(`${chain}\u0000${entity}`)?.get(chainGen) ?? []).slice(fromSeq - 1, toSeq);
  }

  // KtLogStore
  state(): KtLogState | null {
    return this.st;
  }
  setState(s: KtLogState): void {
    this.st = s;
  }
  readonly logNode: MerkleNodeAccessor = (level, index) => {
    const h = this.nodes.get(`${level}/${index}`);
    if (!h) throw invalidInput("proof", "range");
    return h;
  };
  putLogNode(level: number, index: number, hash: Bytes): void {
    this.nodes.set(`${level}/${index}`, hash);
  }
  epoch(index: number): KtStoredEpoch | null {
    return this.epochs[index] ?? null;
  }
  putEpoch(leaf: KtLogLeaf, meta?: { cost: number; bytes: number }): void {
    this.epochs[leaf.index] = { ...leaf, ...meta };
  }
  entry(chain: SigchainName, entity: string): MapEntry | null {
    return this.entries.get(`${chain}\u0000${entity}`) ?? null;
  }
  putEntry(chain: SigchainName, entity: string, e: MapEntry): void {
    this.entries.set(`${chain}\u0000${entity}`, e);
  }
  checkpoint(chain: SigchainName, entity: string): SigchainCheckpoint | null {
    return this.checkpoints.get(`${chain}\u0000${entity}`) ?? null;
  }
  putCheckpoint(chain: SigchainName, entity: string, cp: SigchainCheckpoint): void {
    this.checkpoints.set(`${chain}\u0000${entity}`, cp);
  }
  held(chain: SigchainName, entity: string): KtHeld | null {
    return this.heldSteps.get(`${chain}\u0000${entity}`) ?? null;
  }
  updates(index: number): KtStoredUpdate[] {
    return this.updateRows.get(index) ?? [];
  }
  putUpdate(index: number, ord: number, u: KtStoredUpdate): void {
    const rows = this.updateRows.get(index) ?? [];
    rows[ord] = u;
    this.updateRows.set(index, rows);
  }
  signingKey(): { suite: SignatureSuite; secretKey: Uint8Array } {
    return this.key;
  }
}

/** The root of an empty log (`H()`), for callers that compare before the first batch. */
export const emptyLogRoot = merkleEmptyRoot;
