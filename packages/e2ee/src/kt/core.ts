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
 */
import { constantTimeEqual, type Bytes } from "../crypto/bytes.ts";
import type { SignatureSuite } from "../crypto/ed25519.ts";
import { invalidInput } from "../errors.ts";
import type { SigchainName, SignedLink } from "../sigchain.ts";
import { merkleAppend, merkleConsistencyProof, merkleEmptyRoot, merkleInclusionProof, merkleRoot, type MerkleNodeAccessor } from "./merkle.ts";
import { encodeSmtProof, mapEntryHash, mapKey, MemorySmt, smtProve, smtPut, smtStoredRoot, type MapEntry, type SmtStore } from "./smt.ts";
import { ktLeafHash, signSth, type KtLogLeaf, type SignedSth } from "./sth.ts";

/** A chain position the log reads from the shard's chain tables. */
export type KtHead = { chainGen: number; seq: number; hash: Bytes };

/** Bounds of one batch and of one submission. */
export type KtLimits = { readonly updatesPerEpoch: number; readonly epochsPerBatch: number; readonly epochsPerSubmission: number };

/** Bounds of one batch and of one submission (DO: 1 s of CPU, ~8k rows written per request). */
export const KT_LIMITS: KtLimits = Object.freeze({
  /** Entities moved per epoch (each writes `depth + 3` rows: ~20 for 100k entities). */
  updatesPerEpoch: 128,
  /** Epochs per batch (an entity with several pending steps needs one epoch per step). */
  epochsPerBatch: 8,
  /** Epochs per submission to the witness (a witness that fell behind catches up in several). */
  epochsPerSubmission: 16,
});

/** The log's own entities (`org:<id>` → the org `id`; `users` → any user; `users:<id>` → the user `id`). */
export function logNamespace(logId: string, chain: SigchainName, entity: string): boolean {
  if (logId === "users") return chain === "user";
  if (logId.startsWith("users:")) return chain === "user" && logId.slice(6) === entity;
  if (logId.startsWith("org:")) return chain === "org" && logId.slice(4) === entity;
  return false;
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
  /** The hash of one link, or null. */
  linkHash(chain: SigchainName, entity: string, chainGen: number, seq: number): Bytes | null;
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
}

/** The next map entry of an entity, one step at a time (see the module comment), or null when caught up. */
export function nextStep(old: MapEntry | null, src: KtChainSource, chain: SigchainName, entity: string): KtHead | null {
  const cur = src.head(chain, entity);
  if (!cur) return null;
  const first = (chainGen: number): KtHead | null => {
    const h = src.linkHash(chain, entity, chainGen, 1);
    return h ? { chainGen, seq: 1, hash: h } : null;
  };
  if (!old) return first(1);
  if (old.chainGen === cur.chainGen) return cur.seq > old.latestSeq ? cur : null;
  if (old.chainGen > cur.chainGen) return null;
  const gh = src.genHead(chain, entity, old.chainGen);
  if (gh && gh.seq > old.latestSeq) return gh;
  return first(old.chainGen + 1);
}

const sameHead = (e: MapEntry, h: KtHead) => e.chainGen === h.chainGen && e.latestSeq === h.seq && constantTimeEqual(e.latestSigchainHash, h.hash);

export type KtBatchResult = {
  /** Epochs published by this batch (0: nothing pending). */
  epochs: number;
  /** Entities still behind their chain's head (the caller schedules another batch). */
  pending: { chain: SigchainName; entity: string }[];
  state: KtLogState | null;
};

/**
 * Publishes the pending entities: as many epochs as their steps need (at most `epochsPerBatch`, each of at most
 * `updatesPerEpoch` entities), then one STH. `now` is the epoch's timestamp (never before the previous one).
 */
export function publishBatch(store: KtLogStore, src: KtChainSource, logId: string, pending: readonly { chain: SigchainName; entity: string }[], now: number, limits: KtLimits = KT_LIMITS): KtBatchResult {
  let state = store.state();
  const ts = Math.max(now, state?.timestamp ?? 0);
  let queue = dedupe(pending.filter((p) => logNamespace(logId, p.chain, p.entity)));
  let epochs = 0;
  while (queue.length > 0 && epochs < limits.epochsPerBatch) {
    const index = state?.treeSize ?? 0;
    const updates: KtStoredUpdate[] = [];
    const still: typeof queue = [];
    for (const p of queue) {
      if (updates.length >= limits.updatesPerEpoch) {
        still.push(p);
        continue;
      }
      const old = store.entry(p.chain, p.entity);
      const step = nextStep(old, src, p.chain, p.entity);
      if (!step) continue;
      const next: MapEntry = { chainGen: step.chainGen, latestSeq: step.seq, latestSigchainHash: new Uint8Array(step.hash) as Bytes, entryTimestamp: ts, genTimestamp: old && old.chainGen === step.chainGen ? old.genTimestamp : ts };
      const { proof } = smtPut(store.smt, mapKey(p.chain, p.entity), mapEntryHash(next));
      store.putEntry(p.chain, p.entity, next);
      updates.push({ chain: p.chain, entity: p.entity, old, next, proof: encodeSmtProof(proof) });
      const cur = src.head(p.chain, p.entity);
      if (cur && !sameHead(next, cur)) still.push(p);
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
  if (epochs > 0 && state) {
    state = { ...state, sth: signSth({ logId, treeSize: state.treeSize, logRoot: state.logRoot, mapRoot: state.mapRoot, timestamp: state.timestamp }, store.signingKey()) };
    store.setState(state);
  }
  return { epochs, pending: queue, state };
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

/** The submission from `fromSize` (the witness's highest size), at most `epochsPerSubmission` epochs. */
export function submissionFrom(store: KtLogStore, src: KtChainSource, logId: string, fromSize: number, limits: KtLimits = KT_LIMITS): KtSubmission | null {
  const state = store.state();
  if (!state || !Number.isSafeInteger(fromSize) || fromSize < 0) throw invalidInput("submission", "range");
  if (fromSize >= state.treeSize) return null;
  const to = Math.min(state.treeSize, fromSize + limits.epochsPerSubmission);
  const epochs: KtSubmittedEpoch[] = [];
  for (let i = fromSize; i < to; i++) {
    const leaf = store.epoch(i)!;
    const updates = store.updates(i).map((u): KtSubmittedUpdate => {
      const links = src.links(u.chain, u.entity, u.next.chainGen, u.next.latestSeq);
      const newGen = u.old !== null && u.old.chainGen !== u.next.chainGen;
      return { ...u, links, ...(newGen ? { previous: src.links(u.chain, u.entity, u.old!.chainGen, u.old!.latestSeq) } : {}) };
    });
    epochs.push({ ...leaf, updates });
  }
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
  setLinks(chain: SigchainName, entity: string, chainGen: number, links: SignedLink[]): void {
    const k = `${chain}\u0000${entity}`;
    const gens = this.chains.get(k) ?? new Map<number, SignedLink[]>();
    gens.set(chainGen, [...links]);
    this.chains.set(k, gens);
    this.hashes.set(`${k}\u0000${chainGen}`, links.map((l) => this.parse(chain, l)));
  }

  /** Runs a batch over the given entities at `now`. */
  publish(entities: { chain: SigchainName; entity: string }[], now: number, limits: KtLimits = KT_LIMITS): KtBatchResult {
    return publishBatch(this, this, this.logId, entities, now, limits);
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
  linkHash(chain: SigchainName, entity: string, chainGen: number, seq: number): Bytes | null {
    return this.hashes.get(`${chain}\u0000${entity}\u0000${chainGen}`)?.[seq - 1]?.hash ?? null;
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
