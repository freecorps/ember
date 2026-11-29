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
 * the first entry of an entity (and of every new generation) is its seq 1 (`init` / `org_init` / `recovery_reset`),
 * then the head of that generation, then seq 1 of the next generation, and so on (`nextStep`). An entity with more
 * than one step pending stays pending, and the batch publishes another epoch (up to `maxEpochs`; the rest go to the
 * next batch, which the caller schedules). Every update of an epoch carries the epoch's timestamp as
 * `entryTimestamp`; `genTimestamp` is the timestamp of the generation's first entry.
 *
 * ## What is stored
 * Per update: the SMT path (`depth + 1` node rows, `kt/smt.ts`), the entry, and the update record with its update
 * proof (the witness's transition check needs the proof against the root BEFORE it, which later updates overwrite).
 * Per epoch: the leaf and the RFC 6962 perfect subtrees it completes (two rows per leaf amortized). Per batch: the
 * log's state with the latest STH.
 *
 * ## Liveness: nothing a witness would refuse forever is ever published
 * An epoch the witness refuses is refused for good (every later submission starts at it), so the whole log would stop.
 * Everything the witness checks that an honest server can get wrong is checked here first, by the SAME code:
 * - the IdP assertion of a user generation's first link (`ktAssertionRefusal`, the one rule the component's append,
 *   this batch and the witness run): a step whose assertion is missing, invalid or expired at the epoch's timestamp
 *   is not mapped, it is `blocked` (that entity only; the caller records it for the operator);
 * - the size of what a witness must receive for one update (`KtLimits.linksPerGeneration`, `updateBytes`): a step
 *   over them is `blocked` too (the component refuses such a link on append, so only old chains can get there), and
 *   epochs and submissions are packed under `epochBytes` / `submissionBytes`;
 * - the cost of the batch itself (`KtBudget`: documents read, writes): it stops before the engine's limits and leaves
 *   the rest pending for the next batch, so a large backlog takes several batches and never fails one forever.
 */
import { constantTimeEqual, hex, type Bytes } from "../crypto/bytes.ts";
import type { SignatureSuite } from "../crypto/ed25519.ts";
import { idFits } from "../codec.ts";
import { invalidInput } from "../errors.ts";
import { parseSigchainLink, signingKeyId, type SigchainName, type SignedLink, type UserEvent } from "../sigchain.ts";
import { merkleAppend, merkleConsistencyProof, merkleEmptyRoot, merkleInclusionProof, merkleRoot, type MerkleNodeAccessor } from "./merkle.ts";
import { encodeSmtProof, mapEntryHash, mapKey, MemorySmt, smtProve, smtPut, smtStoredRoot, type MapEntry, type SmtStore } from "./smt.ts";
import { ktLeafHash, signSth, verifyIdpAssertion, type IdpKeys, type KtLogLeaf, type SignedSth } from "./sth.ts";

/** A chain position the log reads from the shard's chain tables; `bytes`: the generation's links up to it (wire size). */
export type KtHead = { chainGen: number; seq: number; hash: Bytes; bytes?: number };

/** The bounds of one batch, one update, one epoch and one submission. */
export type KtLimits = {
  /** Entities moved per epoch. */
  readonly updatesPerEpoch: number;
  /** Epochs per batch (an entity with several pending steps needs one epoch per step). */
  readonly epochsPerBatch: number;
  /** Epochs per submission to the witness (a witness that fell behind catches up in several). */
  readonly epochsPerSubmission: number;
  /** Links of one generation the log maps (the witness verifies them all for every update of the entity). */
  readonly linksPerGeneration: number;
  /** Bytes of links one update carries to the witness (its generation, plus the replaced one for a reset). */
  readonly updateBytes: number;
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
export function ktByteLimits(maxBodyBytes: number = KT_WITNESS_MAX_BODY_BYTES): Pick<KtLimits, "updateBytes" | "epochBytes" | "submissionBytes"> {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1024 * 1024) throw invalidInput("witness", "range");
  const b = Math.floor((maxBodyBytes * 3) / 8);
  return { updateBytes: b, epochBytes: b, submissionBytes: b };
}

/** Bounds of one batch and of one submission (DO: 1 s of CPU, ~8k rows written per request). */
export const KT_LIMITS: KtLimits = Object.freeze({
  updatesPerEpoch: 128,
  epochsPerBatch: 8,
  epochsPerSubmission: 16,
  /** The witness's `linksPerUpdate` (and the component's `userLinks` default). */
  linksPerGeneration: 4096,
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

// ------------------------------------------------------------------------------------- the admission policy

/**
 * The admission policy the component (on append and in every batch) and the witness (on admission) apply alike: the
 * IdP keys, and whether a user's `init` needs an assertion too (default: yes when there are IdP keys). A user
 * `recovery_reset` always needs one: without `idpKeys` it is refused.
 */
export type KtAdmissionPolicy = { idpKeys?: IdpKeys; requireInitAssertion?: boolean };

/**
 * THE rule for the IdP assertion of a user generation's first link (`init` / `recovery_reset`), shared by the
 * component's append (`at` = the latest time the link can be published), the batch (`at` = the epoch's timestamp)
 * and the witness (`at` = the epoch's timestamp): `null` when admitted, else the refusal (`assertion`: required and
 * missing, of an unknown issuer, or not bound to `(entity, chainGen, latestSeq = 1, Master Identity Key)`; `expired`:
 * `exp < at`). Any other event: `null`.
 */
export function ktAssertionRefusal(event: UserEvent, binding: { entity: string; chainGen: number }, policy: KtAdmissionPolicy, at: number): "assertion" | "expired" | null {
  if (event.type !== "init" && event.type !== "recovery_reset") return null;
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
 * What a witness publishes about its configuration (`GET <base>/policy`) and the install derives from its own
 * (`kt.submit` compares them, `ktPolicyMismatch`): a mismatch means the witness will refuse what the install takes.
 */
export type KtWitnessPolicy = {
  directoryMode: "replicated" | "sharded";
  requireInitAssertion: boolean;
  orgResetWithoutQuorum: boolean;
  /** Issuer → hex `keyId` of its key. */
  idpKeyIds: Record<string, string>;
};

/** A policy from its parts (the defaults of both sides: `requireInitAssertion` is true when there are IdP keys). */
export function ktWitnessPolicy(o: { directoryMode?: "replicated" | "sharded"; idpKeys?: IdpKeys; requireInitAssertion?: boolean; orgResetWithoutQuorum?: boolean }): KtWitnessPolicy {
  const idpKeyIds: Record<string, string> = {};
  for (const [issuer, k] of Object.entries(o.idpKeys ?? {})) idpKeyIds[issuer] = hex(signingKeyId(k));
  return { directoryMode: o.directoryMode ?? "replicated", requireInitAssertion: o.requireInitAssertion ?? Object.keys(idpKeyIds).length > 0, orgResetWithoutQuorum: o.orgResetWithoutQuorum === true, idpKeyIds };
}

/** The first field where two policies differ (`format`: not a policy), or null when they match. */
export function ktPolicyMismatch(mine: KtWitnessPolicy, theirs: unknown): "directoryMode" | "requireInitAssertion" | "orgResetWithoutQuorum" | "idpKeys" | "format" | null {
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
  return null;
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
  /** One link's position and hash (`bytes`: that generation's links up to it), or null. */
  linkHead(chain: SigchainName, entity: string, chainGen: number, seq: number): KtHead | null;
  /** Links `1..toSeq` of a generation, in order (for submissions; the witness verifies them). */
  links(chain: SigchainName, entity: string, chainGen: number, toSeq: number): SignedLink[];
}

/** The log's state row. */
export type KtLogState = { logId: string; treeSize: number; logRoot: Bytes; mapRoot: Bytes; timestamp: number; sth: SignedSth | null };

/** One map transition as stored (and submitted): the entity, its previous and new entries, the update proof. */
export type KtStoredUpdate = { chain: SigchainName; entity: string; old: MapEntry | null; next: MapEntry; proof: Bytes };

/** Where a log keeps everything (rows in `e2eeComponent`, memory in tests). Synchronous. */
export interface KtLogStore {
  readonly smt: SmtStore;
  state(): KtLogState | null;
  setState(s: KtLogState): void;
  readonly logNode: MerkleNodeAccessor;
  putLogNode(level: number, index: number, hash: Bytes): void;
  epoch(index: number): KtLogLeaf | null;
  putEpoch(leaf: KtLogLeaf): void;
  entry(chain: SigchainName, entity: string): MapEntry | null;
  putEntry(chain: SigchainName, entity: string, e: MapEntry): void;
  updates(index: number): KtStoredUpdate[];
  putUpdate(index: number, ord: number, u: KtStoredUpdate): void;
  /** The log's signing key (created on first use by the caller). */
  signingKey(): { suite: SignatureSuite; secretKey: Uint8Array };
  /** What the batch spent so far (documents read, writes), for `KtBudget`; absent: unmetered (memory). */
  meter?(): { reads: number; writes: number };
  /** Writes what the batch buffered (a write-back SMT cache), once at its end. */
  flush?(): void;
}

/** The next map entry of an entity, one step at a time (see the module comment), or null when caught up. */
export function nextStep(old: MapEntry | null, src: KtChainSource, chain: SigchainName, entity: string): KtHead | null {
  const cur = src.head(chain, entity);
  if (!cur) return null;
  if (!old) return src.linkHead(chain, entity, 1, 1);
  if (old.chainGen === cur.chainGen) return cur.seq > old.latestSeq ? cur : null;
  if (old.chainGen > cur.chainGen) return null;
  const gh = src.genHead(chain, entity, old.chainGen);
  if (gh && gh.seq > old.latestSeq) return gh;
  return src.linkHead(chain, entity, old.chainGen + 1, 1);
}

const sameHead = (e: MapEntry, h: KtHead) => e.chainGen === h.chainGen && e.latestSeq === h.seq && constantTimeEqual(e.latestSigchainHash, h.hash);

/** Why a step is not mapped (the entity waits; the caller records it): its assertion, or its size. */
export type KtBlockReason = "assertion" | "expired" | "size";
export type KtBlockedStep = { chain: SigchainName; entity: string; chainGen: number; seq: number; reason: KtBlockReason };

export type KtBatchResult = {
  /** Epochs published by this batch (0: nothing pending, or nothing that fits). */
  epochs: number;
  /** Entities still behind their chain's head (the caller schedules another batch). */
  pending: { chain: SigchainName; entity: string }[];
  /** Entities whose next step the witness would refuse: not mapped, no longer pending (see the module comment). */
  blocked: KtBlockedStep[];
  /** Whether the batch stopped on its budget (more may be pending than `pending` shows: the caller's unread rows). */
  budgetStop: boolean;
  state: KtLogState | null;
};

export type KtBatchOptions = {
  limits?: KtLimits;
  /** What the batch may spend (with a metered store). Default `KT_BATCH_BUDGET`. */
  budget?: KtBudget;
  /** The install's admission policy: a user generation's first step is checked with `ktAssertionRefusal`. */
  admission?: KtAdmissionPolicy;
  /** Reads a link (for the admission check); without it no step is checked. */
  link?: (chain: SigchainName, entity: string, chainGen: number, seq: number) => SignedLink | null;
};

/** The bytes one update carries to the witness: its generation up to the step, plus the replaced one for a reset. */
function stepBytes(src: KtChainSource, chain: SigchainName, entity: string, old: MapEntry | null, step: KtHead): number {
  const newGen = old !== null && old.chainGen !== step.chainGen;
  const prev = newGen ? (src.genHead(chain, entity, old.chainGen)?.bytes ?? 0) : 0;
  return (step.bytes ?? 0) + prev;
}

/**
 * Publishes the pending entities: as many epochs as their steps need (at most `epochsPerBatch`, each of at most
 * `updatesPerEpoch` entities and `epochBytes`), then one STH, within the budget. `now` is the epoch's timestamp (never
 * before the previous one).
 */
export function publishBatch(store: KtLogStore, src: KtChainSource, logId: string, pending: readonly { chain: SigchainName; entity: string }[], now: number, o: KtBatchOptions = {}): KtBatchResult {
  const limits = o.limits ?? KT_LIMITS;
  const budget = o.budget ?? KT_BATCH_BUDGET;
  let state = store.state();
  const ts = Math.max(now, state?.timestamp ?? 0);
  let queue = dedupe(pending.filter((p) => logNamespace(logId, p.chain, p.entity)));
  const blocked: KtBlockedStep[] = [];
  let epochs = 0;
  let budgetStop = false;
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
    let bytes = 0;
    for (const p of queue) {
      if (updates.length >= limits.updatesPerEpoch || budgetStop) {
        still.push(p);
        continue;
      }
      if (!fits()) {
        budgetStop = true;
        still.push(p);
        continue;
      }
      const before = store.meter?.();
      const old = store.entry(p.chain, p.entity);
      const step = nextStep(old, src, p.chain, p.entity);
      if (!step) continue;
      const size = stepBytes(src, p.chain, p.entity, old, step);
      const block = (reason: KtBlockReason) => blocked.push({ chain: p.chain, entity: p.entity, chainGen: step.chainGen, seq: step.seq, reason });
      if (step.seq > limits.linksPerGeneration || size > limits.updateBytes) {
        block("size");
        continue;
      }
      if (step.seq === 1 && p.chain === "user" && o.admission && o.link) {
        const l = o.link(p.chain, p.entity, step.chainGen, 1);
        let refusal: KtBlockReason | null = "assertion";
        try {
          if (l) refusal = ktAssertionRefusal(parseSigchainLink(l, "user").event as UserEvent, { entity: p.entity, chainGen: step.chainGen }, o.admission, ts);
        } catch {
          refusal = "assertion";
        }
        if (refusal) {
          block(refusal);
          continue;
        }
      }
      // A full epoch (by bytes) leaves the entity for the next one; an update alone always fits (`updateBytes`).
      if (updates.length > 0 && bytes + size > limits.epochBytes) {
        still.push(p);
        continue;
      }
      bytes += size;
      const next: MapEntry = { chainGen: step.chainGen, latestSeq: step.seq, latestSigchainHash: new Uint8Array(step.hash) as Bytes, entryTimestamp: ts, genTimestamp: old && old.chainGen === step.chainGen ? old.genTimestamp : ts };
      const { proof } = smtPut(store.smt, mapKey(p.chain, p.entity), mapEntryHash(next));
      store.putEntry(p.chain, p.entity, next);
      updates.push({ chain: p.chain, entity: p.entity, old, next, proof: encodeSmtProof(proof) });
      const cur = src.head(p.chain, p.entity);
      if (cur && !sameHead(next, cur)) still.push(p);
      const after = store.meter?.();
      if (before && after) worst = { reads: Math.max(worst.reads, after.reads - before.reads + 2), writes: Math.max(worst.writes, after.writes - before.writes + 2) };
    }
    queue = still;
    if (updates.length === 0) break;
    const mapRoot = smtStoredRoot(store.smt);
    const leaf: KtLogLeaf = { index, mapRoot, timestamp: ts };
    for (const n of merkleAppend(index, ktLeafHash(leaf), store.logNode)) store.putLogNode(n.level, n.index, n.hash);
    store.putEpoch(leaf);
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
  return { epochs, pending: queue, blocked, budgetStop, state };
}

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
};

export function proofBundle(store: KtLogStore, chain: SigchainName, entity: string, fromSize?: number): KtProofBundle | null {
  const state = store.state();
  if (!state || !state.sth) return null;
  const n = state.treeSize;
  const leaf = store.epoch(n - 1)!;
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
  /** Links `1..next.latestSeq` of generation `next.chainGen`. */
  links: SignedLink[];
  /** For a new generation (`recovery_reset`): links `1..old.latestSeq` of the replaced one (an org reset's quorum). */
  previous?: SignedLink[];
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
 * first, `submissionBytes` of links (an epoch alone always fits: `epochBytes`).
 */
export function submissionFrom(store: KtLogStore, src: KtChainSource, logId: string, fromSize: number, limits: KtLimits = KT_LIMITS): KtSubmission | null {
  const state = store.state();
  if (!state || !Number.isSafeInteger(fromSize) || fromSize < 0) throw invalidInput("submission", "range");
  if (fromSize >= state.treeSize) return null;
  const last = Math.min(state.treeSize, fromSize + limits.epochsPerSubmission);
  const epochs: KtSubmittedEpoch[] = [];
  let bytes = 0;
  for (let i = fromSize; i < last; i++) {
    const leaf = store.epoch(i)!;
    let epochBytes = 0;
    const updates = store.updates(i).map((u): KtSubmittedUpdate => {
      const links = src.links(u.chain, u.entity, u.next.chainGen, u.next.latestSeq);
      const newGen = u.old !== null && u.old.chainGen !== u.next.chainGen;
      const previous = newGen ? src.links(u.chain, u.entity, u.old!.chainGen, u.old!.latestSeq) : undefined;
      for (const l of [...links, ...(previous ?? [])]) epochBytes += ktLinkBytes(l);
      return { ...u, links, ...(previous ? { previous } : {}) };
    });
    if (epochs.length > 0 && bytes + epochBytes > limits.submissionBytes) break;
    bytes += epochBytes;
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
  private readonly epochs: KtLogLeaf[] = [];
  private readonly entries = new Map<string, MapEntry>();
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
    let bytes = 0;
    this.hashes.set(
      `${k}\u0000${chainGen}`,
      links.map((l) => ({ ...this.parse(chain, l), bytes: (bytes += ktLinkBytes(l)) })),
    );
    return this;
  }

  /** Runs a batch over the given entities at `now`. */
  publish(entities: { chain: SigchainName; entity: string }[], now: number, o: KtBatchOptions = {}): KtBatchResult {
    return publishBatch(this, this, this.logId, entities, now, { link: (c, e, g, s) => this.chains.get(`${c}\u0000${e}`)?.get(g)?.[s - 1] ?? null, ...o });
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
  links(chain: SigchainName, entity: string, chainGen: number, toSeq: number): SignedLink[] {
    return (this.chains.get(`${chain}\u0000${entity}`)?.get(chainGen) ?? []).slice(0, toSeq);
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
  epoch(index: number): KtLogLeaf | null {
    return this.epochs[index] ?? null;
  }
  putEpoch(leaf: KtLogLeaf): void {
    this.epochs[leaf.index] = leaf;
  }
  entry(chain: SigchainName, entity: string): MapEntry | null {
    return this.entries.get(`${chain}\u0000${entity}`) ?? null;
  }
  putEntry(chain: SigchainName, entity: string, e: MapEntry): void {
    this.entries.set(`${chain}\u0000${entity}`, e);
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
