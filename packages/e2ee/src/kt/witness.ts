/**
 * The independent witness of Key Transparency (docs/design/e2ee.md §10, item 3): the party that makes a split view
 * detectable. It keeps, per log, the HIGHEST STH it accepted (`highestSth`, never an older prefix) and advances it
 * atomically, only when every check below holds. It trusts neither the log nor whoever relays a submission.
 *
 * ## Which logs (before anything else)
 * A log id has one of three shapes (`users`, `users:<userId>`, `org:<orgId>`) and must be of the install's
 * `directoryMode` (`replicated`: `users`, never `users:*`; `sharded`: `users:*`, never `users`), else
 * `KtUnauthenticatedHeadError { log }`. So every entity can be in exactly ONE log (a user in `users` or in
 * `users:<id>`, an org in `org:<id>`): no log can claim another's entity. With `logKeys`, the shared `users` log is
 * an ALLOWLIST: a log id is taken only when listed (its key pinned in advance) or when it is a per-entity log
 * (`org:*`, `users:*`), whose key is born in its shard and pinned on first use (`firstUse` to change that). Over HTTP
 * only the install's relays submit (`witnessHttpHandler({ secret })` or `authorize`), so first use is the app's own
 * relay, never an anonymous caller: an unauthenticated stranger can neither pin a log key nor submit at all.
 *
 * ## Admission (`submit`)
 * 1. The STH is signed by its log key, the key the witness pinned for that log (`KtSplitViewDetected { log-key }`
 *    otherwise). Another STH at the same `treeSize` as one accepted is equivocation (`equivocation`); an older STH is
 *    `KtSupersededKeyError { sth }`.
 * 2. Consistency: the RFC 6962 consistency proof from the witness's size to the new one (`consistency`). Then the
 *    witness APPENDS every new leaf itself to its compact range (`frontier`) and requires the signed `logRoot`
 *    (`log-root`): stronger than an inclusion proof of the last leaf, it pins every leaf and its order. The STH's
 *    `mapRoot` and `timestamp` must be those of leaf `treeSize - 1` (`map-root`, `timestamp`).
 * 3. The cost of the submission, from its signatures' sizes before verifying anything (`ktLinkCost`, at most
 *    `limits.costPerSubmission`: `limit`). Then every map transition, leaf by leaf (`mapRoot[i-1] → mapRoot[i]`): each
 *    update's proof against the previous root, the new root computed from it (`transition` when the epoch's root
 *    differs, or an epoch has no update), and each entity's step authenticated by the links it ADDS, verified from the
 *    witness's own checkpoint of the entity (the verifier's compact state at the head it admitted, `SigchainCheckpoint`):
 *    `ktCheckStep`, the very check the log's batch ran before publishing (so an honest log never sends what it refuses):
 *    - a first entry is the seq 1 of any generation (an entity never admitted): `init` at generation 1 (its IdP
 *      assertion by the install's rule, `ktAssertionRefusal`), a user's `recovery_reset` above it (its assertion, no
 *      replaced generation to follow), an `org_init` / org `recovery_reset` (`entityId === payload.orgId`, signed by the
 *      root key and by the creator, whose Master Identity Key must be one the witness accepted for the creator's own
 *      chain: `requireKnownCreator`; a first entry counts no quorum, there is no admitted generation to count against);
 *    - same generation: the links extend the admitted head (`fork` → `KtSplitViewDetected`), `latestSeq` is exactly the
 *      verified link's seq (`seq`: an inflated one is refused, and nothing is stored) and its hash (`hash`);
 *    - a new generation (`latestSeq = 1`): a `recovery_reset`. A user's carries an IdP assertion bound to
 *      `(entity, chainGen, 1, new Master Identity Key)`: signature, binding, a `jti` never seen, and `ts ≤ exp` with
 *      `ts` the EPOCH's timestamp (`assertion`, `expired`, `replay`); its `replaces` follows the admitted head by the
 *      client's own rule, or skips generations never admitted (the way out of a blocked reset). An org's goes to the next
 *      generation and carries the strict majority of the admitted generation's admins (the PR 3 rule over the
 *      checkpoint's admins, `replaces` its head or a later link of that generation: the way out of a generation blocked
 *      midway, `replacesAhead`: `quorum`), unless the witness opts into `orgResetWithoutQuorum` (the install's valve:
 *      then only the new root and the creator are checked, and the reset may skip generations never admitted);
 *    - never down: `(chainGen, latestSeq)` only grows (`rollback`), timestamps never go back nor ahead of the witness's
 *      clock by more than `maxSkewMs` (`timestamp`), and a checkpoint stays under `KT_CHECKPOINT_MAX_BYTES` (`limit`).
 * 4. Only then, in ONE atomic commit (a compare-and-set on the size it read AND on every entity record it read),
 *    `highestSth`, the frontier, the entities' records, the `jti`s and the root of every new size. A rejected
 *    submission writes nothing: a later honest one from the same `highestSth` is admitted (no poisoning, no DoS of
 *    the legitimate next links).
 *
 * ## Time of an assertion: the epoch's, not the witness's
 * Admission checks `exp` against the epoch's timestamp `ts`, which is monotonic in the log and at most `maxSkewMs`
 * ahead of the witness's clock: a witness that was down, or a relay that came late, never turns an epoch that was
 * valid when published into a permanent refusal. The residue: the server may date an epoch back, but never before the
 * last timestamp the witness accepted for the log (and, for a log's very first epoch, to any time: what such an
 * epoch can carry is still bounded by the IdP's signature, the binding to the new Master Identity Key, whose holder
 * signs the link, and the `jti`). Clients check the same `exp` against the generation's `genTimestamp`.
 *
 * ## Running one
 * `createReferenceWitness({ storage })` over `memoryWitnessStorage()` (tests) or `sqlWitnessStorage(...)` (a
 * Durable Object's SQLite, in another Worker or account), served by `witnessHttpHandler`; clients reach it with
 * `httpWitness(url)`. Its configuration must match the install's (`GET <base>/policy`, which `kt.submit` compares:
 * `directoryMode`, `idpKeys`, `requireInitAssertion`, `orgResetWithoutQuorum`, `legacyUntil`, and its bounds
 * `costPerSubmission` and `maxBodyBytes`, which the install's batch and relay also harden by). The legacy rule is
 * applied only while the witness's own clock is within `KT_LEGACY_GRACE_MS` of `legacyUntil`. Cost: each link is
 * verified once, from the stored checkpoint (O(new links) signatures per update, whatever the generation's length):
 * ~0.25 ms of CPU per `ktLinkCost` unit (`bench/kt-witness.ts`), so ~1 s per submission at `costPerSubmission`. What a
 * witness gives the install by taking a policy (S6 of the review): the install refuses on append what its witness would
 * refuse, so a witness can make the install STRICTER (an `init` assertion it requires, an issuer key it lacks), never
 * looser: a power over availability (it can stop appends it would refuse), never over what is accepted.
 * Storage grows by one root per epoch (`kt_w_roots`, kept: they answer relays that started at an older size and
 * prove equivocation of old STHs), one row per Master Identity Key admitted for a user (`kt_w_user_keys`, kept: each
 * one costs an assertion or a signed upgrade) and one `jti` per assertion (`kt_w_jtis`, pruned `jtiRetentionMs` after `exp`:
 * a pruned `jti` cannot be replayed, the entity's record already holds that generation).
 *
 * ## A witness with its own key (`witnessKey`, #195)
 * Then it COSIGNS what it vouches for (`WitnessCosig`, sth.ts): the highest STH of a log, on admission (kept with the
 * log's record) and on read (`GET /sth`, refreshed every `cosigRefreshMs`), so a client that pinned the witness's
 * public key (`httpWitness(url, { witnessKey })`) trusts the answer by its signature, not by the channel alone (a proxy,
 * the app's own server, cannot answer for it), and a server can hand clients the witness's word with its proofs
 * (`KtProofBundle.cosigs`). It signs its policy too (`GET /policy` → `{ policy, witnessId, witnessKey, sig }`), whose
 * `revision` only grows (`WitnessStorage.policyRevision`; across restarts with a storage that survives them, the SQLite
 * one's `kt_w_meta`): the install's relay orders two answers by it. A witness without a key answers as before (unsigned, `revision` 0 from an older one).
 *
 * ## Several witnesses (`quorumWitness`)
 * A client asks every witness at once and trusts a head only when `threshold` of them vouch for it (each one's
 * cosignature checked against its pinned key): one that equivocates (another STH at a size, or a size not consistent
 * with another's) is `KtSplitViewDetected` at once; honest witnesses one or two epochs apart are reconciled by
 * consistency proofs from the log (`getConsistency`).
 */
import { guarded, isSavedHalfway } from "@freecorps/ember-server/turn-guard";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { idFits } from "../codec.ts";
import { constantTimeEqual, hex, utf8, type Bytes } from "../crypto/bytes.ts";
import { fail, invalidInput, isOwnErrorCode, ktSplitView, ktSuperseded, ktUnauthenticated, ktWitness, ktWitnessStorage, type KtUnauthenticatedReason } from "../errors.ts";
import { parseSigchainLink, signingKeyId, type SigchainCheckpoint, type SigchainName, type UserEvent } from "../sigchain.ts";
import { isKtLogIdShape, KT_LIMITS, KT_WITNESS_MAX_BODY_BYTES, ktCheckStep, ktLinkCost, ktPolicyMismatch, ktWitnessPolicy, logNamespace, type KtStepPolicy, type KtSubmission, type KtSubmittedUpdate, type KtWitnessPolicy } from "./core.ts";
import { emptyFrontier, frontierAppend, frontierRoot, isFrontier, merkleEmptyRoot, verifyMerkleConsistency, type MerkleFrontier } from "./merkle.ts";
import { decodeSmtProof, isMapEntry, mapEntryHash, mapKey, SMT_EMPTY, smtRootAfter, verifySmtEntry, type MapEntry } from "./smt.ts";
import {
  copyCosig,
  copySth,
  isLogId,
  isSignedSth,
  isSuite,
  isWitnessCosig,
  KT_COSIG_MAX_AGE_MS,
  isWitnessId,
  ktLeafHash,
  ktPolicyHash,
  sameKey,
  sameSth,
  signKtPolicy,
  signWitnessCosig,
  verifyKtPolicy,
  verifySthSignature,
  verifyWitnessCosig,
  type IdpKeys,
  type KtSignedPolicy,
  type SignedSth,
  type WitnessCosig,
} from "./sth.ts";
import { signingPublicKey, type SignatureSuite } from "../crypto/ed25519.ts";
import type { SignatureKey } from "../codec.ts";

/** What a client (and a log) asks of an independent witness. */
export interface KeyTransparencyWitness {
  /**
   * The highest STH the witness accepted for `logId`, or null when it knows no such log. Throws
   * `KtWitnessRequired { unavailable }` when it cannot be reached.
   */
  highest(logId: string): Promise<SignedSth | null>;
  /** Admits a submission (see the module comment): the new `highestSth`, or a `Kt*` error. */
  submit(submission: KtSubmission): Promise<SignedSth>;
  /** The witness's configuration, to compare with the install's (`ktPolicyMismatch`). Optional. */
  policy?(): Promise<KtWitnessPolicy>;
  /**
   * The policy as published, signed with the witness's key when it has one (`maxBodyBytes`: the HTTP handler's body
   * limit, published and signed with it). Optional.
   */
  signedPolicy?(o?: { maxBodyBytes?: number }): Promise<KtSignedPolicy>;
  /** `highest` with the witness's cosignature of it (null without a witness key). Optional. */
  highestCosigned?(logId: string): Promise<{ sth: SignedSth; cosig: WitnessCosig | null } | null>;
  /** `submit` with the witness's cosignature of the new highest (null without a witness key). Optional. */
  submitCosigned?(submission: KtSubmission): Promise<{ sth: SignedSth; cosig: WitnessCosig | null }>;
  /**
   * What the witness admitted for an entity: its log, head, and (a user) the `keyId`s of the Master Identity Keys an
   * `org_init` / org reset may name as its creator's (`requireKnownCreator`): the current one, the generation's root,
   * and those of `keyIds` the witness ever admitted for that user (it keeps every one, `WitnessStorage.userKeyHeld`).
   * Null when it admitted nothing. The install's relay asks it before publishing an org's first link of a generation
   * (docs/design/e2ee.md §10.5). Optional.
   */
  entity?(chain: SigchainName, entity: string, keyIds?: readonly Uint8Array[]): Promise<KtWitnessEntity | null>;
}

/** The public part of a witness's record of an entity (no checkpoint: only what `entity()` answers). */
export type KtWitnessEntity = { logId: string; chainGen: number; seq: number; hash: Bytes; creatorKeyIds: Bytes[] };

/** The keys of a user's record: current and the generation's root (every earlier one is in `userKeyHeld`). */
const currentKeys = (c: WitnessEntityRecord | null): Bytes[] => (c ? [c.masterKeyId, c.rootKeyId].filter((k): k is Bytes => k instanceof Uint8Array) : []);
/** At most this many `keyIds` per `entity()` question (the relay asks for the keys its waiting org steps name). */
const MAX_ASKED_KEYS = 16;
/**
 * How long after `legacyUntil`, by the WITNESS's clock, the legacy rule still admits (SF2 of the third review): an
 * epoch's timestamp is the server's, and a brand-new log (every `users:<id>` of the sharded directory, every org) has
 * no earlier one to bound it, so without this a server could date a first epoch inside the window for ever. One day
 * covers the relay's backoff (at most an hour) and a short outage; past it, an epoch published inside the window is
 * admitted only if the operator extends `legacyUntil` on both sides.
 */
export const KT_LEGACY_GRACE_MS = 24 * 60 * 60 * 1000;

/** Whether a stored checkpoint is the entity's (storage the witness wrote itself; a sanity check, not a trust one). */
const isCheckpoint = (cp: unknown, chain: SigchainName, entity: string): cp is SigchainCheckpoint =>
  typeof cp === "object" && cp !== null && (cp as SigchainCheckpoint).chain === chain && (cp as SigchainCheckpoint).entity === entity && (cp as SigchainCheckpoint).head instanceof Uint8Array;

// ------------------------------------------------------------------------------------------------ storage

/** A log's record: its highest STH, the frontier, and (a witness with a key) its cosignature at admission. */
export type WitnessLogRecord = { logId: string; sth: SignedSth; frontier: MerkleFrontier; cosig?: WitnessCosig };
/**
 * The witness's record of an entity: its head, and for a user the current Master Identity Key and the generation's
 * root. Every key it ever admitted for a user is kept apart, without a ceiling (`WitnessStorage.userKeyHeld`, one row
 * per generation or upgrade, each one costing an IdP assertion or a signed `upgrade_pq`): an `org_init` signed before
 * its creator's resets stays admissible however many came since (`requireKnownCreator`).
 */
export type WitnessEntityRecord = {
  logId: string;
  chain: SigchainName;
  entity: string;
  chainGen: number;
  seq: number;
  hash: Bytes;
  /** The verifier's state at this head: the next links are verified from it (incremental, see the module comment). */
  checkpoint: SigchainCheckpoint;
  masterKeyId?: Bytes;
  rootKeyId?: Bytes;
};
export type WitnessRoot = { treeSize: number; logRoot: Bytes; mapRoot: Bytes; timestamp: number };
export type WitnessCommit = {
  logId: string;
  /** The tree size read before checking (0: no log yet): the commit fails if it moved. */
  expectedSize: number;
  /** Every entity record the checks read, as read (`entityVersion`; null: absent): the commit fails if one changed. */
  entitiesRead: { chain: SigchainName; entity: string; version: string | null }[];
  log: WitnessLogRecord;
  entities: WitnessEntityRecord[];
  jtis: { issuer: string; jti: string; exp: number }[];
  /** Master Identity Keys admitted for users (kept for good; a key already held is no error). */
  userKeys: { userId: string; keyId: Bytes }[];
  roots: WitnessRoot[];
  /** `jti`s whose `exp` is before this may be dropped (housekeeping, same transaction). */
  pruneJtisBefore?: number;
};

/** The storage's own compare-and-set token of an entity record. */
export const entityVersion = (r: WitnessEntityRecord | null): string | null => (r ? `${r.logId}/${r.chainGen}/${r.seq}/${hex(r.hash)}` : null);

/** The witness's own storage. `commit` is atomic: all or nothing, and only if nothing it expects moved. */
export interface WitnessStorage {
  log(logId: string): Promise<WitnessLogRecord | null>;
  entity(chain: SigchainName, entity: string): Promise<WitnessEntityRecord | null>;
  jtiUsed(issuer: string, jti: string): Promise<boolean>;
  /** Whether the witness ever admitted `keyId` as a Master Identity Key of `userId`'s chain (a point lookup). */
  userKeyHeld(userId: string, keyId: Uint8Array): Promise<boolean>;
  root(logId: string, treeSize: number): Promise<WitnessRoot | null>;
  commit(c: WitnessCommit): Promise<boolean>;
  /**
   * The policy's revision, atomically: the stored one when `hash` (`ktPolicyHash`) is the stored hash, else the stored
   * revision + 1 (1 the first time) recorded with `hash` and `now`. Never goes back while that state survives:
   * `memoryWitnessStorage` only while the same storage object lives (a witness recreated over it, not a process
   * restart), `sqlWitnessStorage` (`kt_w_meta`) while its database does. Restart-safe ordering needs a persistent
   * storage that implements it. Optional: without it the revision lives in the witness's memory, its clock (ms) as the
   * floor on each change, and NOTHING holds across a restart: two changes within one tick leave the revision above the
   * clock (1000, then 1001), and a restart in that tick, or with a clock that went back, re-issues a lower one (1000),
   * which the relay ignores (it keeps the higher revision it saw) until the witness publishes a higher one.
   */
  policyRevision?(hash: string, now: number): Promise<{ revision: number; issuedAt: number }>;
}

type PolicyMeta = { hash: string; revision: number; issuedAt: number };
const nextMeta = (cur: PolicyMeta | null, hash: string, now: number): PolicyMeta => (cur && cur.hash === hash ? cur : { hash, revision: (cur?.revision ?? 0) + 1, issuedAt: now });

const ek = (chain: string, entity: string) => `${chain}\u0000${entity}`;

/** In-memory storage (tests, a single-process witness). */
export function memoryWitnessStorage(): WitnessStorage & { readonly logs: Map<string, WitnessLogRecord> } {
  const logs = new Map<string, WitnessLogRecord>();
  const entities = new Map<string, WitnessEntityRecord>();
  const jtis = new Map<string, number>();
  const roots = new Map<string, WitnessRoot>();
  const userKeys = new Set<string>();
  let meta: PolicyMeta | null = null;
  return {
    logs,
    policyRevision: async (hash, now) => {
      meta = nextMeta(meta, hash, now);
      return { revision: meta.revision, issuedAt: meta.issuedAt };
    },
    log: async (id) => logs.get(id) ?? null,
    entity: async (c, e) => entities.get(ek(c, e)) ?? null,
    jtiUsed: async (i, j) => jtis.has(ek(i, j)),
    userKeyHeld: async (u, k) => userKeys.has(ek(u, hex(k))),
    root: async (id, n) => roots.get(`${id}\u0000${n}`) ?? null,
    commit: async (c) => {
      if ((logs.get(c.logId)?.sth.treeSize ?? 0) !== c.expectedSize) return false;
      if (c.entitiesRead.some((r) => entityVersion(entities.get(ek(r.chain, r.entity)) ?? null) !== r.version)) return false;
      if (c.jtis.some((j) => jtis.has(ek(j.issuer, j.jti)))) return false;
      logs.set(c.logId, c.log);
      for (const e of c.entities) entities.set(ek(e.chain, e.entity), e);
      for (const j of c.jtis) jtis.set(ek(j.issuer, j.jti), j.exp);
      for (const k of c.userKeys) userKeys.add(ek(k.userId, hex(k.keyId)));
      for (const r of c.roots) roots.set(`${c.logId}\u0000${r.treeSize}`, r);
      if (c.pruneJtisBefore !== undefined) for (const [k, exp] of jtis) if (exp < c.pruneJtisBefore) jtis.delete(k);
      return true;
    },
  };
}

/** The SQL a Durable Object's `ctx.storage.sql` runs (structural: no Cloudflare type here). */
export interface WitnessSql {
  exec(query: string, ...params: unknown[]): { toArray(): Record<string, unknown>[] };
}

/**
 * Storage over a Durable Object's SQLite: `sqlWitnessStorage(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn))`.
 * Six tables (`kt_w_*`, `kt_w_meta` holding the policy's revision), created on first use; the commit runs in one synchronous transaction (a Durable Object runs
 * one at a time, so the reads it compares against are the current rows). Throws `KtWitnessStorageRefused { half-saved }`,
 * and at every later call, when a commit of this database was saved halfway (the object was stopped while it ran): half
 * a commit could make it cosign what it should refuse. What to do then: the README, "A witness saved halfway".
 */
export function sqlWitnessStorage(storage: WitnessSql, tx: <T>(fn: () => T) => T): WitnessStorage {
  if (isSavedHalfway(storage)) throw ktWitnessStorage("half-saved");
  const { sql, transaction } = guarded({ sql: storage, transactionSync: tx }, "the Key Transparency witness");
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_logs (log_id TEXT PRIMARY KEY, tree_size INTEGER NOT NULL, json TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_entities (k TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_jtis (k TEXT PRIMARY KEY, exp INTEGER NOT NULL)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS kt_w_jtis_exp ON kt_w_jtis (exp)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_user_keys (user_id TEXT NOT NULL, key_id TEXT NOT NULL, PRIMARY KEY (user_id, key_id))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_roots (log_id TEXT NOT NULL, tree_size INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (log_id, tree_size))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_meta (k TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const one = (q: string, ...p: unknown[]) => sql.exec(q, ...p).toArray()[0];
  const json = <T>(row: Record<string, unknown> | undefined): T | null => (row ? (decodeJson(row.json as string) as T) : null);
  const entity = (c: string, e: string) => json<WitnessEntityRecord>(one(`SELECT json FROM kt_w_entities WHERE k = ?`, ek(c, e)));
  return {
    log: async (id) => json<WitnessLogRecord>(one(`SELECT json FROM kt_w_logs WHERE log_id = ?`, id)),
    entity: async (c, e) => entity(c, e),
    jtiUsed: async (i, j) => one(`SELECT 1 AS x FROM kt_w_jtis WHERE k = ?`, ek(i, j)) !== undefined,
    userKeyHeld: async (u, k) => one(`SELECT 1 AS x FROM kt_w_user_keys WHERE user_id = ? AND key_id = ?`, u, hex(k)) !== undefined,
    root: async (id, n) => json<WitnessRoot>(one(`SELECT json FROM kt_w_roots WHERE log_id = ? AND tree_size = ?`, id, n)),
    policyRevision: async (hash, now) =>
      transaction(() => {
        const m = nextMeta(json<PolicyMeta>(one(`SELECT json FROM kt_w_meta WHERE k = 'policy'`)), hash, now);
        sql.exec(`INSERT INTO kt_w_meta (k, json) VALUES ('policy', ?) ON CONFLICT(k) DO UPDATE SET json = excluded.json`, encodeJson(m));
        return { revision: m.revision, issuedAt: m.issuedAt };
      }),
    commit: async (c) =>
      transaction(() => {
        const cur = one(`SELECT tree_size FROM kt_w_logs WHERE log_id = ?`, c.logId);
        if (((cur?.tree_size as number | undefined) ?? 0) !== c.expectedSize) return false;
        for (const r of c.entitiesRead) if (entityVersion(entity(r.chain, r.entity)) !== r.version) return false;
        for (const j of c.jtis) if (one(`SELECT 1 AS x FROM kt_w_jtis WHERE k = ?`, ek(j.issuer, j.jti)) !== undefined) return false;
        sql.exec(`INSERT INTO kt_w_logs (log_id, tree_size, json) VALUES (?, ?, ?) ON CONFLICT(log_id) DO UPDATE SET tree_size = excluded.tree_size, json = excluded.json`, c.logId, c.log.sth.treeSize, encodeJson(c.log));
        for (const e of c.entities) sql.exec(`INSERT INTO kt_w_entities (k, json) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET json = excluded.json`, ek(e.chain, e.entity), encodeJson(e));
        for (const j of c.jtis) sql.exec(`INSERT INTO kt_w_jtis (k, exp) VALUES (?, ?)`, ek(j.issuer, j.jti), j.exp);
        for (const k of c.userKeys) sql.exec(`INSERT OR IGNORE INTO kt_w_user_keys (user_id, key_id) VALUES (?, ?)`, k.userId, hex(k.keyId));
        for (const r of c.roots) sql.exec(`INSERT OR REPLACE INTO kt_w_roots (log_id, tree_size, json) VALUES (?, ?, ?)`, c.logId, r.treeSize, encodeJson(r));
        if (c.pruneJtisBefore !== undefined) sql.exec(`DELETE FROM kt_w_jtis WHERE k IN (SELECT k FROM kt_w_jtis WHERE exp < ? LIMIT 256)`, c.pruneJtisBefore);
        return true;
      }),
  };
}

// ------------------------------------------------------------------------------------------------ the witness

export type ReferenceWitnessOptions = {
  storage: WitnessStorage;
  /** The witness's clock (ms). Default `Date.now`. */
  now?: () => number;
  /** The install's `directoryMode` (default `replicated`): which user log ids exist (see the module comment). */
  directoryMode?: "replicated" | "sharded";
  /** Identity providers whose assertions the witness checks, by issuer (the app's Better Auth signing key). */
  idpKeys?: IdpKeys;
  /** A user's `init` must carry an IdP assertion (default: true when `idpKeys` is set, as in the component). */
  requireInitAssertion?: boolean;
  /**
   * The install's `kt.legacyUntil` (turning KT on in an install with users): until then a never-admitted entity's
   * first entry needs no assertion (`KtAdmissionPolicy.legacyUntil`). Same value on both sides (`GET /policy`).
   */
  legacyUntil?: number;
  /**
   * An `org_init` / org `recovery_reset` is taken only when the creator's Master Identity Key is one the witness
   * accepted for the creator's own chain (default true). The install's batch publishes such a link only once this witness
   * confirmed the key (`GET /entity`, `kt.confirmCreator`), so an honest log never stalls on it.
   */
  requireKnownCreator?: boolean;
  /** Admit an org reset without the replaced generation's quorum (the install's `orgResetWithoutQuorum`). Default false. */
  orgResetWithoutQuorum?: boolean;
  /**
   * Log keys known in advance, by log id. With them, the shared `users` log is taken only if listed (an allowlist);
   * per-entity logs (`org:*`, `users:*`) still pin their key on first use (`firstUse`).
   */
  logKeys?: Readonly<Record<string, SignatureKey>>;
  /** Which unlisted log ids may pin their key on their first accepted STH (default: see `logKeys`). */
  firstUse?: (logId: string) => boolean;
  /** How far ahead of the witness's clock a timestamp may be (default 5 minutes). */
  maxSkewMs?: number;
  /** How long after `exp` a `jti` is kept (default 30 days; see the module comment). */
  jtiRetentionMs?: number;
  /**
   * Bounds of a submission: epochs, updates per epoch, new links per update, and the verification cost of all its
   * links (`ktLinkCost`: what bounds the witness's CPU per submission; the install's `costPerSubmission`).
   */
  limits?: { epochs?: number; updatesPerEpoch?: number; linksPerUpdate?: number; costPerSubmission?: number };
  /** This witness's id in its cosignatures and signed policy (default `"default"`; the install's `kt.witnesses[].id`). */
  witnessId?: string;
  /**
   * The witness's own signing key: with it, it cosigns the STHs it vouches for and signs its policy (see the module
   * comment). Its public key is what clients (`httpWitness({ witnessKey })`) and the install (`kt.witnessKey`) pin.
   */
  witnessKey?: { suite: SignatureSuite; secretKey: Uint8Array };
  /**
   * How long a cosignature of an unchanged head is served before a fresh one is signed (default 60 s; capped at
   * `KT_COSIG_SERVE_MAX_MS`, half of `KT_COSIG_MAX_AGE_MS`: what a client takes keeps that much life left for relays).
   */
  cosigRefreshMs?: number;
};

const WITNESS_LIMITS = { epochs: 64, updatesPerEpoch: 1024, linksPerUpdate: KT_LIMITS.linksPerStep, costPerSubmission: KT_LIMITS.costPerSubmission };

const sameEntry = (a: { chainGen: number; latestSeq: number; latestSigchainHash: Uint8Array }, b: { chainGen: number; seq: number; hash: Uint8Array }) => a.chainGen === b.chainGen && a.latestSeq === b.seq && constantTimeEqual(a.latestSigchainHash, b.hash);

/** The reference witness (see the module comment). */
export function createReferenceWitness(o: ReferenceWitnessOptions): KeyTransparencyWitness {
  const now = o.now ?? (() => Date.now());
  const idpKeys = o.idpKeys ?? {};
  const mode = o.directoryMode ?? "replicated";
  if (mode !== "replicated" && mode !== "sharded") throw invalidInput("witness", "type");
  // The same defaults as the component's (`ktWitnessPolicy`, `ktAssertionRefusal`).
  const policy = ktWitnessPolicy({
    directoryMode: mode,
    idpKeys,
    ...(o.requireInitAssertion !== undefined ? { requireInitAssertion: o.requireInitAssertion } : {}),
    orgResetWithoutQuorum: o.orgResetWithoutQuorum === true,
    ...(o.legacyUntil !== undefined ? { legacyUntil: o.legacyUntil } : {}),
  });
  const limits = { ...WITNESS_LIMITS, ...o.limits };
  for (const f of ["epochs", "updatesPerEpoch", "linksPerUpdate", "costPerSubmission"] as const) if (!Number.isSafeInteger(limits[f]) || limits[f] < 1) throw invalidInput("witness", "range");
  // Every bound it enforces is published (`GET /policy`): the install composes under them (`ktHardenedLimits`).
  policy.costPerSubmission = limits.costPerSubmission;
  policy.epochsPerSubmission = limits.epochs;
  policy.updatesPerEpoch = limits.updatesPerEpoch;
  policy.linksPerUpdate = limits.linksPerUpdate;
  // The legacy rule only while the witness's own clock is within `KT_LEGACY_GRACE_MS` of `legacyUntil` (SF2).
  const stepPolicy = (witnessNow: number): KtStepPolicy => ({
    admission: { idpKeys, requireInitAssertion: policy.requireInitAssertion, ...(policy.legacyUntil !== null && witnessNow <= policy.legacyUntil + KT_LEGACY_GRACE_MS ? { legacyUntil: policy.legacyUntil } : {}) },
    orgResetWithoutQuorum: policy.orgResetWithoutQuorum,
  });
  const requireCreator = o.requireKnownCreator ?? true;
  const skew = o.maxSkewMs ?? 5 * 60 * 1000;
  const jtiRetention = o.jtiRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const witnessId = o.witnessId ?? "default";
  if (!isWitnessId(witnessId)) throw invalidInput("witness", "format");
  const wkey = o.witnessKey;
  const wpub: SignatureKey | undefined = wkey ? { suite: wkey.suite, publicKey: signingPublicKey(wkey.suite, wkey.secretKey) } : undefined;
  const rawRefresh = o.cosigRefreshMs ?? 60_000;
  if (!Number.isSafeInteger(rawRefresh) || rawRefresh < 0) throw invalidInput("witness", "range");
  // Never serve a cached cosignature past half the client max age: a relay that reads it still has at least half of
  // its life to bundle it and to read the next one before it expires.
  const refresh = Math.min(rawRefresh, KT_COSIG_SERVE_MAX_MS);
  // The latest cosignature served per log (a fresh one past `refresh`): one signature per head and interval, not per read.
  const served = new Map<string, WitnessCosig>();
  const cosign = (sth: SignedSth, at: number): WitnessCosig => signWitnessCosig(sth, { witnessId, key: wkey!, timestamp: at });
  function cosigOf(rec: WitnessLogRecord): WitnessCosig | null {
    if (!wkey) return null;
    const at = now();
    const fresh = (c: WitnessCosig | undefined) => c !== undefined && isWitnessCosig(c) && sameKey(c.key, wpub!) && at - c.timestamp < refresh && at >= c.timestamp && verifyWitnessCosig(rec.sth, c, wpub!, { witnessId });
    const kept = served.get(rec.logId);
    if (fresh(kept)) return copyCosig(kept!);
    if (fresh(rec.cosig)) return copyCosig(rec.cosig!);
    const c = cosign(rec.sth, at);
    served.set(rec.logId, c);
    return copyCosig(c);
  }
  // The policy's revision: bumped (in storage) when what it states changes; cached by hash between calls.
  let meta: PolicyMeta | null = null;
  // The body limit the HTTP handler last published (`signedPolicy({ maxBodyBytes })`): a call without one (`policy()`
  // in process) states the same, so reads of either kind never flip the hash (and the revision) back and forth.
  let servedMax: number | undefined;
  async function published(given?: number): Promise<KtWitnessPolicy> {
    if (given !== undefined) servedMax = given;
    const maxBodyBytes = given ?? servedMax;
    const { revision: _r, issuedAt: _i, ...base } = policy;
    const p: KtWitnessPolicy = { ...base, idpKeyIds: { ...policy.idpKeyIds }, ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}), revision: 0 };
    const hash = ktPolicyHash(p, witnessId, wpub);
    if (!meta || meta.hash !== hash) {
      const at = now();
      // A storage without `policyRevision` keeps it in memory, with the clock as a floor: no guarantee across a restart
      // (see `WitnessStorage.policyRevision`).
      const r = o.storage.policyRevision ? await o.storage.policyRevision(hash, at) : { revision: Math.max((meta?.revision ?? 0) + 1, at), issuedAt: at };
      meta = { hash, revision: r.revision, issuedAt: r.issuedAt };
    }
    return { ...p, revision: meta.revision, issuedAt: meta.issuedAt };
  }
  const listed = (logId: string) => o.logKeys !== undefined && Object.prototype.hasOwnProperty.call(o.logKeys, logId);
  const perEntity = (logId: string) => logId !== "users";
  const firstUse = o.firstUse ?? ((logId: string) => (o.logKeys ? perEntity(logId) : true));

  /** Whether the witness takes this log id at all (shape, `directoryMode`, allowlist). */
  function logAllowed(logId: string, known: boolean): boolean {
    if (!isKtLogIdShape(logId)) return false;
    if (logId === "users" && mode !== "replicated") return false;
    if (logId.startsWith("users:") && mode !== "sharded") return false;
    return known || listed(logId) || firstUse(logId);
  }

  /** One admission attempt: the entity records it read (for the commit's compare-and-set), the jtis it uses. */
  type Attempt = {
    overlay: Map<string, WitnessEntityRecord>;
    read: Map<string, { chain: SigchainName; entity: string; version: string | null; rec: WitnessEntityRecord | null }>;
    jtis: WitnessCommit["jtis"];
    userKeys: Map<string, { userId: string; keyId: Bytes }>;
    policy: KtStepPolicy;
  };
  async function recordOf(t: Attempt, chain: SigchainName, entity: string): Promise<WitnessEntityRecord | null> {
    const id = ek(chain, entity);
    const mine = t.overlay.get(id);
    if (mine) return mine;
    const r = t.read.get(id);
    if (r) return r.rec;
    const rec = await o.storage.entity(chain, entity);
    t.read.set(id, { chain, entity, version: entityVersion(rec), rec });
    return rec;
  }

  async function admit(sub: KtSubmission): Promise<{ sth: SignedSth; cosig: WitnessCosig | null }> {
    const fmt = () => ktUnauthenticated("format");
    if (typeof sub !== "object" || sub === null || !isLogId(sub.logId) || !isSignedSth(sub.sth) || sub.sth.logId !== sub.logId) throw fmt();
    if (!Number.isSafeInteger(sub.fromSize) || sub.fromSize < 0 || !Array.isArray(sub.epochs) || !Array.isArray(sub.consistency)) throw fmt();
    const logId = sub.logId;
    const rec = await o.storage.log(logId);
    if (!logAllowed(logId, rec !== null)) throw ktUnauthenticated("log");
    if (!verifySthSignature(sub.sth)) throw ktUnauthenticated("signature");
    const sth = sub.sth;
    const pinnedKey = rec?.sth.logKey ?? (listed(logId) ? o.logKeys![logId] : undefined);
    if (pinnedKey && !sameKey(pinnedKey, sth.logKey)) throw ktSplitView("log-key");
    const have = rec?.sth.treeSize ?? 0;
    // Not larger than what was accepted: the same statement, an older one, or equivocation.
    if (rec && sth.treeSize <= have) {
      if (sth.treeSize === have) {
        if (sameSth(sth, rec.sth)) return { sth: rec.sth, cosig: cosigOf(rec) };
        throw ktSplitView("equivocation");
      }
      const r = await o.storage.root(logId, sth.treeSize);
      if (r && !(constantTimeEqual(r.logRoot, sth.logRoot) && constantTimeEqual(r.mapRoot, sth.mapRoot) && r.timestamp === sth.timestamp)) throw ktSplitView("equivocation");
      throw ktSuperseded("sth");
    }
    // The submission starts at a size the witness holds (its highest, or an older recorded one: a relay race).
    if (sub.fromSize > have) throw fmt();
    let fromRoot: Uint8Array;
    if (sub.fromSize === 0) fromRoot = merkleEmptyRoot();
    else if (sub.fromSize === have) fromRoot = rec!.sth.logRoot;
    else {
      const stored = await o.storage.root(logId, sub.fromSize);
      // A size the witness never recorded (or lost): nothing to check the proof against.
      if (!stored) throw fmt();
      fromRoot = stored.logRoot;
    }
    const n = sth.treeSize;
    if (sub.epochs.length !== n - sub.fromSize) throw fmt();
    if (sub.epochs.length > limits.epochs) throw ktUnauthenticated("limit");
    if (!verifyMerkleConsistency(sub.fromSize, n, fromRoot, sth.logRoot, sub.consistency)) throw ktSplitView("consistency");
    const last = sub.epochs[sub.epochs.length - 1]!;
    if (typeof last !== "object" || last === null || !(last.mapRoot instanceof Uint8Array) || !constantTimeEqual(last.mapRoot, sth.mapRoot)) throw ktUnauthenticated("map-root");
    if (last.timestamp !== sth.timestamp) throw ktUnauthenticated("timestamp");

    // What verifying it costs, known before verifying anything (the signatures' sizes): bounded per submission.
    let cost = 0;
    for (const ep of sub.epochs) {
      if (typeof ep !== "object" || ep === null || !Array.isArray(ep.updates)) throw fmt();
      for (const u of ep.updates) {
        if (typeof u !== "object" || u === null || !Array.isArray(u.links)) throw fmt();
        for (const l of u.links) {
          if (typeof l !== "object" || l === null || !Array.isArray(l.sigs) || !l.sigs.every((x) => x instanceof Uint8Array)) throw fmt();
          cost += ktLinkCost(l);
        }
      }
    }
    if (cost > limits.costPerSubmission) throw ktUnauthenticated("limit");

    let frontier = rec ? rec.frontier : emptyFrontier();
    if (!isFrontier(frontier)) throw fmt();
    let mapRoot: Uint8Array = rec ? rec.sth.mapRoot : SMT_EMPTY;
    let lastTs = rec ? rec.sth.timestamp : 0;
    const witnessNow = now();
    const t: Attempt = { overlay: new Map(), read: new Map(), jtis: [], userKeys: new Map(), policy: stepPolicy(witnessNow) };
    const roots: WitnessRoot[] = [];

    for (const [i, ep] of sub.epochs.entries()) {
      const index = sub.fromSize + i;
      if (typeof ep !== "object" || ep === null || ep.index !== index || !(ep.mapRoot instanceof Uint8Array) || ep.mapRoot.length !== 32 || !Number.isSafeInteger(ep.timestamp) || ep.timestamp < 0 || !Array.isArray(ep.updates)) throw fmt();
      if (index < have) {
        // Already accepted (a relay that started earlier): must be exactly what was recorded.
        const r = await o.storage.root(logId, index + 1);
        if (!r || !constantTimeEqual(r.mapRoot, ep.mapRoot) || r.timestamp !== ep.timestamp) throw ktSplitView("equivocation");
        continue;
      }
      if (ep.timestamp < lastTs || ep.timestamp > witnessNow + skew) throw ktUnauthenticated("timestamp");
      if (ep.updates.length === 0) throw ktUnauthenticated("transition");
      if (ep.updates.length > limits.updatesPerEpoch) throw ktUnauthenticated("limit");
      const seen = new Set<string>();
      for (const u of ep.updates) mapRoot = await checkUpdate(logId, u, mapRoot, ep.timestamp, t, seen);
      if (!constantTimeEqual(mapRoot, ep.mapRoot)) throw ktUnauthenticated("transition");
      frontier = frontierAppend(frontier, ktLeafHash({ index, mapRoot: ep.mapRoot, timestamp: ep.timestamp }));
      roots.push({ treeSize: index + 1, logRoot: frontierRoot(frontier), mapRoot: new Uint8Array(ep.mapRoot) as Bytes, timestamp: ep.timestamp });
      lastTs = ep.timestamp;
    }
    if (!constantTimeEqual(frontierRoot(frontier), sth.logRoot)) throw ktUnauthenticated("log-root");
    // Its word on the new head, kept with it (a witness with a key).
    const cosig = wkey ? cosign(sth, witnessNow) : null;
    const ok = await o.storage.commit({
      logId,
      expectedSize: have,
      entitiesRead: [...t.read.values()].map((r) => ({ chain: r.chain, entity: r.entity, version: r.version })),
      log: { logId, sth, frontier, ...(cosig ? { cosig } : {}) },
      entities: [...t.overlay.values()],
      jtis: t.jtis,
      userKeys: [...t.userKeys.values()],
      roots,
      pruneJtisBefore: witnessNow - jtiRetention,
    });
    if (!ok) throw COMMIT_LOST;
    if (cosig) served.set(logId, cosig);
    return { sth, cosig: cosig ? copyCosig(cosig) : null };
  }

  /** One map transition (see the module comment); returns the new map root. */
  async function checkUpdate(logId: string, u: KtSubmittedUpdate, root: Uint8Array, ts: number, t: Attempt, seen: Set<string>): Promise<Bytes> {
    const fmt = () => ktUnauthenticated("format");
    if (typeof u !== "object" || u === null || (u.chain !== "user" && u.chain !== "org") || !idFits(u.entity) || !Array.isArray(u.links) || !(u.proof instanceof Uint8Array)) throw fmt();
    if (u.links.length > limits.linksPerUpdate) throw ktUnauthenticated("limit");
    const { chain, entity } = u;
    if (!logNamespace(logId, chain, entity)) throw ktUnauthenticated("namespace");
    const id = ek(chain, entity);
    if (seen.has(id)) throw ktUnauthenticated("transition");
    seen.add(id);
    const next = u.next;
    const old = u.old;
    if (!isMapEntry(next) || (old !== null && !isMapEntry(old))) throw fmt();
    if (next.entryTimestamp !== ts) throw ktUnauthenticated("timestamp");
    // The witness's own record of the entity: from this submission, else from storage. With the namespaces and the
    // directory mode, an entity has one possible log: another log id here is a broken invariant, never a race.
    const known = await recordOf(t, chain, entity);
    if (known && known.logId !== logId) throw ktSplitView("entity-log");
    if (known ? old === null || !sameEntry(old, known) : old !== null) throw ktUnauthenticated("transition");
    const key = mapKey(chain, entity);
    let proof;
    try {
      proof = decodeSmtProof(u.proof);
    } catch {
      throw ktUnauthenticated("proof");
    }
    if (!verifySmtEntry(root, key, proof, old)) throw ktUnauthenticated("proof");
    const newRoot = smtRootAfter(root, key, proof, mapEntryHash(next));
    if (!newRoot) throw ktUnauthenticated("proof");

    // Monotonicity and the shape of the step. A first entry is the seq 1 of ANY generation (an entity never admitted:
    // a later generation supersedes blocked ones); a user's reset may skip generations never admitted (the same
    // recovery); an org's goes to the next one.
    let kind: "genesis" | "same" | "reset";
    if (old === null) {
      if (next.latestSeq !== 1) throw ktUnauthenticated("seq");
      kind = "genesis";
    } else if (next.chainGen === old.chainGen) {
      if (next.latestSeq < old.latestSeq) throw ktUnauthenticated("rollback");
      if (next.latestSeq === old.latestSeq) {
        if (constantTimeEqual(next.latestSigchainHash, old.latestSigchainHash)) throw ktUnauthenticated("transition");
        throw ktSplitView("fork");
      }
      if (next.genTimestamp !== old.genTimestamp) throw ktUnauthenticated("timestamp");
      kind = "same";
    } else if (next.chainGen < old.chainGen) throw ktUnauthenticated("rollback");
    // An org skips a generation only through the valve (`ktCheckStep` refuses it otherwise, the same rule).
    else if (next.chainGen > old.chainGen + 1 && chain !== "user" && t.policy.orgResetWithoutQuorum !== true) throw ktUnauthenticated("generation");
    else {
      if (next.latestSeq !== 1) throw ktUnauthenticated("reset");
      kind = "reset";
    }
    if (kind !== "same" && next.genTimestamp !== ts) throw ktUnauthenticated("timestamp");

    // Authentication by the signed links: the step's NEW links, from the checkpoint of the admitted head, by the
    // verifier's own rules and the install's (`ktCheckStep`, the same check the log's batch ran before publishing).
    if (known && !isCheckpoint(known.checkpoint, chain, entity)) throw fmt();
    const v = ktCheckStep(known?.checkpoint ?? null, chain, entity, old, next, u.links, t.policy, ts, { prefix: false });
    if (!v.ok) throw v.error;
    const a = v.assertion;
    if (a) {
      if (t.jtis.some((j) => j.issuer === a.issuer && j.jti === a.jti) || (await o.storage.jtiUsed(a.issuer, a.jti))) throw ktUnauthenticated("replay");
      t.jtis.push({ issuer: a.issuer, jti: a.jti, exp: a.exp });
    }
    if (v.creator && requireCreator) {
      // A key the creator's chain held (current, its generation's root, or an earlier generation's): an org_init
      // signed before its creator's own reset or upgrade stays admissible whatever order the logs arrive in.
      // Every key the witness ever admitted for the creator is kept (`userKeyHeld`, no ceiling: SF1 of the third
      // review), so a confirmation the install's batch waited for never expires before this org epoch arrives.
      const uid = v.creator.userId;
      const kid = v.creator.keyId;
      const inThis = t.userKeys.has(ek(uid, hex(kid)));
      if (!inThis && !(await o.storage.userKeyHeld(uid, kid))) throw ktUnauthenticated("creator");
    }
    const cp = v.checkpoint;
    const masterKeyId = cp.chain === "user" ? signingKeyId(cp.masterKey) : undefined;
    const rootKeyId = cp.chain === "user" ? cp.rootKeyId : signingKeyId(cp.rootKey);
    if (chain === "user") {
      // Every Master Identity Key the step's links introduce (a generation's root, each `upgrade_pq`'s), once each.
      for (const l of u.links) {
        const ev = parseSigchainLink(l, "user").event as UserEvent;
        if (ev.type === "init" || ev.type === "recovery_reset" || ev.type === "upgrade_pq") {
          const k = signingKeyId(ev.masterKey);
          t.userKeys.set(ek(entity, hex(k)), { userId: entity, keyId: k });
        }
      }
    }
    t.overlay.set(id, {
      logId,
      chain,
      entity,
      chainGen: next.chainGen,
      seq: next.latestSeq,
      hash: new Uint8Array(next.latestSigchainHash) as Bytes,
      checkpoint: cp,
      ...(masterKeyId ? { masterKeyId } : {}),
      rootKeyId,
    });
    return newRoot;
  }

  async function submitCosigned(sub: KtSubmission): Promise<{ sth: SignedSth; cosig: WitnessCosig | null }> {
    // A lost compare-and-set (another submission advanced the log, or changed an entity it read): read again and
    // re-check, twice at most.
    for (let attempt = 0; ; attempt++) {
      try {
        return await admit(sub);
      } catch (x) {
        if (x !== COMMIT_LOST || attempt >= 2) throw x === COMMIT_LOST ? ktWitness("stale") : x;
      }
    }
  }
  async function highestCosigned(logId: string): Promise<{ sth: SignedSth; cosig: WitnessCosig | null } | null> {
    if (!isLogId(logId)) throw fail("E2eeInvalidInput", { what: "id", reason: "format" });
    const rec = await o.storage.log(logId);
    return rec ? { sth: rec.sth, cosig: cosigOf(rec) } : null;
  }

  return {
    highest: async (logId) => (await highestCosigned(logId))?.sth ?? null,
    highestCosigned,
    submit: async (sub) => (await submitCosigned(sub)).sth,
    submitCosigned,
    policy: () => published(),
    async signedPolicy(x = {}) {
      const p = await published(x.maxBodyBytes);
      return wkey ? signKtPolicy(p, { witnessId, key: wkey }) : { policy: p };
    },
    async entity(chain, entity, keyIds = []) {
      if ((chain !== "user" && chain !== "org") || !idFits(entity) || !Array.isArray(keyIds) || keyIds.length > MAX_ASKED_KEYS || !keyIds.every((k) => k instanceof Uint8Array && k.length === 32)) throw fail("E2eeInvalidInput", { what: "id", reason: "format" });
      const r = await o.storage.entity(chain, entity);
      if (!r) return null;
      const keys = chain === "user" ? currentKeys(r) : [];
      if (chain === "user") for (const k of keyIds) if (!keys.some((x) => constantTimeEqual(x, k)) && (await o.storage.userKeyHeld(entity, k))) keys.push(new Uint8Array(k) as Bytes);
      return { logId: r.logId, chainGen: r.chainGen, seq: r.seq, hash: r.hash, creatorKeyIds: keys };
    },
  };
}

const COMMIT_LOST = new Error("commit lost");

// ------------------------------------------------------------------------------------------------ HTTP

const KT_CODES = ["KtSplitViewDetected", "KtSupersededKeyError", "KtUnauthenticatedHeadError", "KtWitnessRequired"] as const;

/** The header the install's relay authenticates with (`Bearer <secret>`), checked by `witnessHttpHandler({ secret })`. */
export const KT_WITNESS_AUTH_HEADER = "authorization";

/** Reads a body (a request's or a response's) up to `max` bytes, streaming (never more than `max + 1` bytes in memory); null when over. */
async function readCapped(req: { readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null }, max: number): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > max)) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.length;
  }
  return new TextDecoder().decode(all);
}

export type WitnessHttpOptions = {
  base?: string;
  /** Largest submission body (default 32 MiB, `KT_WITNESS_MAX_BODY_BYTES`; the install's `kt.witnessMaxBodyBytes`). */
  maxBodyBytes?: number;
  /**
   * The secret the install's relay sends (`authorization: Bearer <secret>`, `config.kt.witnessSecretEnv` names its
   * env var on the install's side), checked in constant time. This, or `authorize`, is required: see below.
   */
  secret?: string;
  /** Your own check of a submitting request (instead of, or on top of, `secret`). */
  authorize?: (req: Request) => boolean | Promise<boolean>;
  /** Accept submissions from anyone (tests, a public monitor's witness). Off by default. */
  allowAnySubmitter?: boolean;
};

/**
 * Serves a witness over HTTP (in its own Worker / account): `GET <base>/sth?logId=…` → `{ sth, cosig? }`, `GET
 * <base>/policy` → `{ policy, witnessId?, witnessKey?, sig? }` (`KtWitnessPolicy` with its `revision`, signed by a
 * witness with a key; what `kt.submit` compares with the install's), `GET <base>/entity?chain=…&entity=…` → `{ entity }`
 * (`KtWitnessEntity`: what it admitted, public data), `POST <base>/submit` (an `encodeJson` submission) → `{ ok: true,
 * sth, cosig? }` or `{ ok: false, code, reason }` (a `Kt*` code; 409 for a split view, 400 otherwise; 401
 * unauthorized, 413 over `maxBodyBytes`, checked on `content-length` and while streaming). Bodies are Ember's tagged
 * JSON (`encodeJson`: bytes survive).
 *
 * A submission authenticates itself, so who sends it does not matter for SAFETY. It matters for availability: the
 * first STH the witness admits for an unlisted log id pins that log's key. So submitting needs `secret` (the
 * install's relay, `kt.submit`, sends it) or `authorize`; without either (and without `allowAnySubmitter`) this throws.
 *
 * Without a `witnessKey`, `GET <base>/sth` is NOT signed by the witness: a client must reach the witness directly over
 * TLS (its own URL, never a proxy of the app's server, which could answer for it). With one, every head it serves
 * carries its cosignature (`cosig`), which a client that pinned the key checks (`httpWitness({ witnessKey })`).
 */
export function witnessHttpHandler(witness: KeyTransparencyWitness, o: WitnessHttpOptions = {}): (req: Request) => Promise<Response> {
  const base = o.base ?? "";
  const maxBody = o.maxBodyBytes ?? KT_WITNESS_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBody) || maxBody < 1) throw invalidInput("witness", "range");
  if (o.secret !== undefined && (typeof o.secret !== "string" || o.secret.length < 16)) throw invalidInput("witness", "length");
  if (o.secret === undefined && o.authorize === undefined && o.allowAnySubmitter !== true) throw invalidInput("witness", "type");
  const expected = o.secret !== undefined ? utf8(`Bearer ${o.secret}`) : null;
  const authorized = async (req: Request): Promise<boolean> => {
    if (expected) {
      const got = utf8(req.headers.get(KT_WITNESS_AUTH_HEADER) ?? "");
      if (!(got.length === expected.length && constantTimeEqual(got, expected))) return false;
    }
    return o.authorize ? (await o.authorize(req)) === true : true;
  };
  const reply = (status: number, body: unknown) => new Response(encodeJson(body), { status, headers: { "content-type": "application/json" } });
  return async (req) => {
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === `${base}/sth`) {
        const logId = url.searchParams.get("logId") ?? "";
        if (witness.highestCosigned) {
          const r = await witness.highestCosigned(logId);
          return reply(200, { sth: r?.sth ?? null, ...(r?.cosig ? { cosig: r.cosig } : {}) });
        }
        return reply(200, { sth: await witness.highest(logId) });
      }
      if (req.method === "GET" && url.pathname === `${base}/policy`) {
        // The body limit is this handler's: published (and signed) with the policy, so the install's relay hardens by
        // it (N5).
        if (witness.signedPolicy) return reply(200, await witness.signedPolicy({ maxBodyBytes: maxBody }));
        return reply(200, { policy: witness.policy ? { ...(await witness.policy()), maxBodyBytes: maxBody } : null });
      }
      if (req.method === "GET" && url.pathname === `${base}/entity`) {
        const chain = url.searchParams.get("chain");
        const id = url.searchParams.get("entity") ?? "";
        if (chain !== "user" && chain !== "org") return reply(400, { ok: false });
        const asked = url.searchParams.getAll("keyId");
        if (asked.length > MAX_ASKED_KEYS || !asked.every((k) => /^[0-9a-f]{64}$/.test(k))) return reply(400, { ok: false });
        const keyIds = asked.map((k) => Uint8Array.from(k.match(/../g)!, (b) => parseInt(b, 16)));
        return reply(200, { entity: witness.entity ? await witness.entity(chain, id, keyIds) : null });
      }
      if (req.method === "POST" && url.pathname === `${base}/submit`) {
        if (!(await authorized(req))) return reply(401, { ok: false });
        const text = await readCapped(req, maxBody);
        if (text === null) return reply(413, { ok: false, code: "KtUnauthenticatedHeadError", reason: "limit" });
        const sub = decodeJson(text) as KtSubmission;
        if (witness.submitCosigned) {
          const r = await witness.submitCosigned(sub);
          return reply(200, { ok: true, sth: r.sth, ...(r.cosig ? { cosig: r.cosig } : {}) });
        }
        return reply(200, { ok: true, sth: await witness.submit(sub) });
      }
      return reply(404, { ok: false });
    } catch (x) {
      for (const code of KT_CODES) if (isOwnErrorCode(x, code)) return reply(code === "KtSplitViewDetected" ? 409 : 400, { ok: false, code, reason: (x as { data: { reason: string } }).data.reason });
      return reply(400, { ok: false, code: "KtUnauthenticatedHeadError", reason: "format" });
    }
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type HttpWitnessOptions = {
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  maxResponseBytes?: number;
  /**
   * The witness's public key, pinned (its `createReferenceWitness({ witnessKey })`): every head it serves (`/sth`,
   * `/submit`) must carry its cosignature over exactly that STH, at most `maxCosigAgeMs` old, and its policy must be
   * signed by it; else `KtUnauthenticatedHeadError { cosig }` / `{ policy }` (an unsigned answer included).
   */
  witnessKey?: SignatureKey;
  /** The witness's id its cosignatures and policy must name (default: whatever it names). */
  witnessId?: string;
  /** Default `KT_COSIG_MAX_AGE_MS`. */
  maxCosigAgeMs?: number;
  /** The clock cosignatures are aged by (ms; default `Date.now`). */
  now?: () => number;
  /**
   * Whether a cosignature's time is checked (default true). The install's relay turns it off: it only keeps the
   * cosignatures (signature and STH checked) for clients, who age them by their own clock.
   */
  checkCosigTime?: boolean;
};

/**
 * A client of a witness served by `witnessHttpHandler`. Any network failure, timeout or unexpected status is
 * `KtWitnessRequired { unavailable }` (what `verifyWithKt` degrades on in `tofu-alert`, and fails closed on in
 * `strict`); a witness's refusal is re-raised with its own code and reason (closed lists, checked by `fail`).
 * `baseUrl` must be `https:` (plain `http:` only to a loopback host). Without `witnessKey` the client trusts the
 * witness's `/sth` answer through the channel alone; with it, by the witness's cosignature (see `HttpWitnessOptions`).
 * An older witness's policy without a `revision` reads as revision 0.
 */
export function httpWitness(baseUrl: string, o: HttpWitnessOptions = {}): KeyTransparencyWitness {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw invalidInput("witness", "format");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw invalidInput("witness", "format");
  if (u.protocol === "http:" && !LOOPBACK.has(u.hostname)) throw invalidInput("witness", "format");
  if (o.witnessId !== undefined && !isWitnessId(o.witnessId)) throw invalidInput("witness", "format");
  const f = o.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeout = o.timeoutMs ?? KT_WITNESS_TIMEOUT_MS;
  // Answers are small (an STH, a policy, an entity's head and key ids, an error code): a witness never fills memory.
  const maxResponse = o.maxResponseBytes ?? 256 * 1024;
  const pinned = o.witnessKey;
  const clock = o.now ?? (() => Date.now());
  const maxAge = o.maxCosigAgeMs ?? KT_COSIG_MAX_AGE_MS;
  async function call(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    let text: string | null;
    const ctl = typeof AbortController === "function" ? new AbortController() : undefined;
    // The timer covers the headers AND the body (a witness that stalls mid-body is unavailable too).
    const timer = setTimeout(() => ctl?.abort(), timeout);
    try {
      // `redirect: "manual"`: a request carrying the relay's secret never follows a redirect to another origin (a 3xx
      // is an unavailable witness).
      res = await f(`${baseUrl}${path}`, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...o.headers }, redirect: "manual", ...(ctl ? { signal: ctl.signal } : {}) });
      text = await readCapped(res, maxResponse);
    } catch {
      throw ktWitness("unavailable");
    } finally {
      clearTimeout(timer);
    }
    if (text === null) throw ktWitness("unavailable");
    let body: unknown;
    try {
      body = decodeJson(text);
    } catch {
      throw ktWitness("unavailable");
    }
    if (typeof body !== "object" || body === null) throw ktWitness("unavailable");
    const b = body as Record<string, unknown>;
    if (res.status !== 200) {
      const code = b.code;
      if (typeof code === "string" && (KT_CODES as readonly string[]).includes(code)) throw fail(code as (typeof KT_CODES)[number], { reason: b.reason as never });
      throw ktWitness("unavailable");
    }
    return b;
  }
  /** The head and its cosignature as served: checked against the pinned key (a stranger's word is no witness's). */
  function cosigned(b: Record<string, unknown>): { sth: SignedSth; cosig: WitnessCosig | null } {
    // A head that is not one: from a pinned witness, an answer that does not authenticate (as a bad cosignature, in
    // every verification mode); unpinned, an unusable answer (unavailable). A body that does not parse is `call`'s.
    if (!isSignedSth(b.sth)) throw pinned ? ktUnauthenticated("cosig") : ktWitness("unavailable");
    const sth = b.sth;
    if (pinned) {
      const time = o.checkCosigTime === false ? {} : { now: clock(), maxAgeMs: maxAge };
      if (!verifyWitnessCosig(sth, b.cosig, pinned, { ...(o.witnessId !== undefined ? { witnessId: o.witnessId } : {}), ...time })) throw ktUnauthenticated("cosig");
      return { sth, cosig: copyCosig(b.cosig as WitnessCosig) };
    }
    return { sth, cosig: isWitnessCosig(b.cosig) ? copyCosig(b.cosig) : null };
  }
  async function signedPolicy(): Promise<KtSignedPolicy> {
    const b = await call(`/policy`);
    const raw = b.policy;
    if (pinned) {
      // A pinned witness's policy is its signed statement, or nothing: never an unsigned or altered one.
      const sp = { policy: raw, witnessId: b.witnessId, witnessKey: b.witnessKey, sig: b.sig } as KtSignedPolicy;
      if (!verifyKtPolicy(sp, pinned, o.witnessId !== undefined ? { witnessId: o.witnessId } : {})) throw ktUnauthenticated("policy");
      if (!isKtWitnessPolicy(raw)) throw ktWitness("unavailable");
      return { policy: raw, ...(typeof b.witnessId === "string" ? { witnessId: b.witnessId } : {}), witnessKey: pinned, sig: b.sig as Uint8Array };
    }
    // An older witness publishes no revision: revision 0 (ordered by the relay's clock, as before).
    const policy = typeof raw === "object" && raw !== null && (raw as Record<string, unknown>).revision === undefined ? { ...(raw as Record<string, unknown>), revision: 0 } : raw;
    // A malformed policy is no policy: never kept, never compared as one.
    if (!isKtWitnessPolicy(policy)) throw ktWitness("unavailable");
    return { policy };
  }
  return {
    async highestCosigned(logId) {
      const b = await call(`/sth?logId=${encodeURIComponent(logId)}`);
      return b.sth === null ? null : cosigned(b);
    },
    async highest(logId) {
      const b = await call(`/sth?logId=${encodeURIComponent(logId)}`);
      return b.sth === null ? null : cosigned(b).sth;
    },
    async submitCosigned(sub) {
      return cosigned(await call(`/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: encodeJson(sub) }));
    },
    async submit(sub) {
      return cosigned(await call(`/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: encodeJson(sub) })).sth;
    },
    signedPolicy,
    policy: async () => (await signedPolicy()).policy,
    async entity(chain, entity, keyIds = []) {
      const asked = keyIds.slice(0, MAX_ASKED_KEYS).map((k) => `&keyId=${hex(k)}`).join("");
      const b = await call(`/entity?chain=${encodeURIComponent(chain)}&entity=${encodeURIComponent(entity)}${asked}`);
      if (b.entity === null) return null;
      const e = b.entity as Partial<KtWitnessEntity> | undefined;
      if (typeof e !== "object" || e === null || typeof e.logId !== "string" || !Number.isSafeInteger(e.chainGen) || !Number.isSafeInteger(e.seq) || !(e.hash instanceof Uint8Array) || !Array.isArray(e.creatorKeyIds) || !e.creatorKeyIds.every((k) => k instanceof Uint8Array && k.length === 32)) throw ktWitness("unavailable");
      return e as KtWitnessEntity;
    },
  };
}

// ------------------------------------------------------------------------------------------------ quorum

/** One witness of a quorum: its id (as its cosignatures name it), the client, and its pinned public key. */
export type KtQuorumMember = { id: string; witness: KeyTransparencyWitness; key?: SignatureKey };
export type KtQuorumOptions = {
  /** How many distinct witnesses must vouch for a head (1 ≤ threshold ≤ witnesses). */
  threshold: number;
  /**
   * A consistency proof between two sizes of the log (the log's `kt.consistency`): lets witnesses at different sizes
   * (one or two epochs apart, the relay being per witness) vouch for the smaller head. Without it, only witnesses at
   * the very same head count together.
   */
  getConsistency?: (logId: string, from: number, to: number) => Promise<readonly Uint8Array[]>;
  /** The age bound of a pinned witness's cosignature (default `KT_COSIG_MAX_AGE_MS`) and the clock (ms). */
  maxCosigAgeMs?: number;
  now?: () => number;
  /**
   * Per-member deadline for `highest` and `submit` (ms; default `KT_WITNESS_TIMEOUT_MS`): a member that does not
   * settle in time is treated as unavailable so a hanging witness never stalls the quorum; every other member still
   * runs up to its deadline so a conflicting head is never missed (a member that is itself a quorum: its whole budget,
   * so its own refusal arrives first). `highest`'s consistency proofs get the same deadline
   * as one phase: a proof that does not come in time leaves its pair unjoined (a proof that comes and does not verify
   * is still a split view).
   */
  timeoutMs?: number;
};

type Answer = { id: string; sth: SignedSth | null };

/** The worst-case time of each quorum's `highest` (its members' deadlines, then its proof phase): what a quorum it is a member of waits. */
const QUORUM_BUDGET = new WeakMap<KeyTransparencyWitness, number>();
/** How much longer than a nested quorum's budget a quorum waits for it. */
const QUORUM_NESTED_MARGIN_MS = 250;

/**
 * A witness made of several (#195): `highest` asks every one at once and returns the HIGHEST head at least `threshold`
 * of them vouch for (a witness vouches for its own head and, through verified consistency proofs, for every smaller
 * one: any pair of sizes, transitively). Each answer must be signed by its log key and, for a member with a pinned
 * `key`, cosigned by that key (fresh): an answer that is not is not counted. Any member that reports a split view, two
 * members with another STH at one size, another log key, or a consistency proof between two of their heads that does
 * not verify, is `KtSplitViewDetected` AT ONCE, whatever the threshold and however few answered: the heads that did
 * answer are compared before anything else. Fewer than `threshold` answers (that agree): a member's
 * `KtUnauthenticatedHeadError` if one refused to authenticate, else a member's `KtWitnessRequired { stale }` (a nested
 * quorum that could not vouch), else `KtWitnessRequired { unavailable }` (what
 * `verifyWithKt` fails closed on in `strict`); enough answers but no head `threshold` of them
 * vouch for: `KtWitnessRequired { stale }`, or null when `threshold` of them never admitted the log. `submit`
 * submits to every member and succeeds when `threshold` admit the head; a member with a pinned `key` counts only
 * through `submitCosigned` and a cosignature of exactly that head by that key under its id. Members are independent:
 * two with one id, or two pinned to one key (one key holder counting twice toward `threshold`), are refused. An
 * UNPINNED member is trusted to be the independent witness its id names (nothing proves it): pin every member.
 */
export function quorumWitness(given: ReadonlyArray<KtQuorumMember>, o: KtQuorumOptions): KeyTransparencyWitness {
  if (!Array.isArray(given) || given.length === 0 || !given.every((m) => typeof m === "object" && m !== null && isWitnessId(m.id) && typeof m.witness?.highest === "function")) throw invalidInput("witness", "format");
  if (!given.every((m) => m.key === undefined || (typeof m.key === "object" && m.key !== null && isSuite(m.key.suite) && m.key.publicKey instanceof Uint8Array))) throw invalidInput("witness", "format");
  // A snapshot of the configuration (members, pinned key bytes, threshold, proof source): the caller changing its own
  // objects afterwards never weakens the quorum. The witnesses stay by reference (their live state).
  const members: KtQuorumMember[] = given.map((m) => ({ id: m.id, witness: m.witness, ...(m.key ? { key: { suite: m.key.suite, publicKey: new Uint8Array(m.key.publicKey) } } : {}) }));
  const threshold = o.threshold;
  const getConsistency = o.getConsistency;
  if (new Set(members.map((m) => m.id)).size !== members.length) throw invalidInput("witness", "format");
  const pinned = members.flatMap((m) => (m.key === undefined ? [] : [m.key]));
  for (let i = 0; i < pinned.length; i++) for (let j = i + 1; j < pinned.length; j++) if (sameKey(pinned[i]!, pinned[j]!)) throw invalidInput("witness", "format");
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > members.length) throw invalidInput("witness", "range");
  const clock = o.now ?? (() => Date.now());
  const maxAge = o.maxCosigAgeMs ?? KT_COSIG_MAX_AGE_MS;
  const timeoutMs = o.timeoutMs ?? KT_WITNESS_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw invalidInput("witness", "range");
  // A member that is itself a quorum gets its whole budget (its members, then its proofs) plus a margin, so its own
  // refusal (`stale`) arrives before this quorum gives up on it as unavailable.
  // Any other member: `timeoutMs` exactly.
  const deadlineOf = (m: KtQuorumMember) => {
    const nested = QUORUM_BUDGET.get(m.witness);
    return nested === undefined ? timeoutMs : Math.max(timeoutMs, nested + QUORUM_NESTED_MARGIN_MS);
  };
  const budget = Math.max(...members.map(deadlineOf)) + timeoutMs;
  /** Runs `task` on every member up to `timeoutMs`; the first split view rejects at once, timed-out members are unavailable. */
  function each<T>(task: (m: KtQuorumMember) => Promise<T>): Promise<({ ok: true; id: string; value: T } | { ok: false; id: string; error: unknown })[]> {
    return new Promise((resolve, reject) => {
      const out: ({ ok: true; id: string; value: T } | { ok: false; id: string; error: unknown })[] = [];
      let left = members.length;
      let aborted = false;
      const timers = new Set<ReturnType<typeof setTimeout>>();
      const clearAll = () => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
      };
      for (const m of members) {
        let settled = false;
        const finish = (entry: { ok: true; id: string; value: T } | { ok: false; id: string; error: unknown }) => {
          if (settled || aborted) return;
          settled = true;
          clearTimeout(timer);
          timers.delete(timer);
          out.push(entry);
          if (--left === 0) resolve(out);
        };
        const timer = setTimeout(() => finish({ ok: false, id: m.id, error: ktWitness("unavailable") }), deadlineOf(m));
        timers.add(timer);
        Promise.resolve()
          .then(() => task(m))
          .then(
            (value) => finish({ ok: true, id: m.id, value }),
            (error) => {
              if (settled || aborted) return;
              if (isOwnErrorCode(error, "KtSplitViewDetected")) {
                settled = true;
                aborted = true;
                clearAll();
                reject(error);
                return;
              }
              finish({ ok: false, id: m.id, error });
            },
          );
      }
    });
  }
  /** A member's answer; one that fails authentication (its STH's signature, a pinned member's cosignature) is refused. */
  async function answerOf(m: KtQuorumMember, logId: string): Promise<Answer> {
    const r = m.witness.highestCosigned ? await m.witness.highestCosigned(logId) : await m.witness.highest(logId).then((sth) => (sth ? { sth, cosig: null } : null));
    if (r === null) return { id: m.id, sth: null };
    if (!isSignedSth(r.sth) || r.sth.logId !== logId || !verifySthSignature(r.sth)) throw ktUnauthenticated("signature");
    if (m.key && !verifyWitnessCosig(r.sth, r.cosig, m.key, { witnessId: m.id, now: clock(), maxAgeMs: maxAge })) throw ktUnauthenticated("cosig");
    return { id: m.id, sth: copySth(r.sth) };
  }
  /** Whether member `m` admitted exactly `sth` (a pinned member: with its fresh cosignature of it). */
  async function admittedBy(m: KtQuorumMember, sub: KtSubmission): Promise<boolean> {
    if (!m.key) {
      const sth = await m.witness.submit(sub);
      return isSignedSth(sth) && sameSth(sth, sub.sth);
    }
    if (!m.witness.submitCosigned) return false;
    const r = await m.witness.submitCosigned(sub);
    return typeof r === "object" && r !== null && isSignedSth(r.sth) && sameSth(r.sth, sub.sth) && verifyWitnessCosig(sub.sth, r.cosig, m.key, { witnessId: m.id, now: clock(), maxAgeMs: maxAge });
  }
  const q: KeyTransparencyWitness = {
    async highest(logId) {
      if (!isLogId(logId)) throw invalidInput("id", "format");
      const settled = await each((m) => answerOf(m, logId));
      const answers = settled.flatMap((r) => (r.ok ? [r.value] : []));
      const heads = answers.filter((a): a is { id: string; sth: SignedSth } => a.sth !== null);
      // First the heads that did answer, against one another (however few): one log key, one statement per size,
      // consistency proofs that verify. Else two views of the log, whatever the threshold.
      const first = heads[0]?.sth;
      if (first && heads.some((h) => !sameKey(h.sth.logKey, first.logKey))) throw ktSplitView("log-key");
      const bySize = new Map<number, { sth: SignedSth; n: number }>();
      for (const h of heads) {
        const g = bySize.get(h.sth.treeSize);
        if (g && !sameSth(g.sth, h.sth)) throw ktSplitView("equivocation");
        bySize.set(h.sth.treeSize, { sth: g?.sth ?? h.sth, n: (g?.n ?? 0) + 1 });
      }
      const sizes = [...bySize.keys()].sort((a, b) => a - b);
      // `reach[i]`: the larger sizes joined to size i by verified consistency proofs, any pair, transitively (a proof
      // i → j and one j → k join i to k).
      const reach: Set<number>[] = sizes.map(() => new Set<number>());
      // The proof phase has its own deadline (`timeoutMs`, the members' having cleared): every pair's proof is asked AT
      // ONCE, each raced against it; one that does not come in time is missing evidence (the pair stays unjoined),
      // never a stall, and never holds back another pair's. One that comes and does not verify is a split view.
      let phaseTimer: ReturnType<typeof setTimeout> | undefined;
      const phaseOver = new Promise<undefined>((ok) => (phaseTimer = setTimeout(() => ok(undefined), timeoutMs)));
      const pairs: { i: number; j: number }[] = [];
      for (let i = sizes.length - 2; i >= 0; i--) for (let j = i + 1; j < sizes.length; j++) pairs.push({ i, j });
      let proofs: (readonly Uint8Array[] | undefined)[];
      try {
        const ask = getConsistency;
        proofs = ask
          ? await Promise.all(
              pairs.map(({ i, j }) =>
                Promise.race([Promise.resolve().then(() => ask(logId, sizes[i]!, sizes[j]!)), phaseOver]).then(
                  (p) => p,
                  () => undefined,
                ),
              ),
            )
          : pairs.map(() => undefined);
      } finally {
        clearTimeout(phaseTimer);
      }
      // Checked in order (larger sizes first, so `reach[j]` is complete when size i takes it).
      pairs.forEach(({ i, j }, k) => {
        const proof = proofs[k];
        if (proof === undefined) return;
        const a = bySize.get(sizes[i]!)!.sth;
        const b = bySize.get(sizes[j]!)!.sth;
        if (!Array.isArray(proof) || !verifyMerkleConsistency(a.treeSize, b.treeSize, a.logRoot, b.logRoot, proof)) throw ktSplitView("consistency");
        reach[i]!.add(j);
        for (const x of reach[j]!) reach[i]!.add(x);
      });
      // The heads agree: only now may too few answers be "unavailable".
      // Too few: a member's refusal is reported as such, never as an outage (`verifyWithKt` never takes it offline):
      // first one to authenticate (a pinned witness's head without its valid cosignature), then a member that answered
      // without vouching for a head (`KtWitnessRequired { stale }`, e.g. a nested quorum); else unavailable.
      if (answers.length < threshold) {
        const failed = settled.flatMap((r) => (r.ok ? [] : [r.error]));
        const stale = (x: unknown) => isOwnErrorCode(x, "KtWitnessRequired") && (x as { data?: { reason?: string } }).data?.reason === "stale";
        throw failed.find((x) => isOwnErrorCode(x, "KtUnauthenticatedHeadError")) ?? failed.find(stale) ?? ktWitness("unavailable");
      }
      // The highest size `threshold` witnesses vouch for: its own, and every larger one joined to it.
      for (let i = sizes.length - 1; i >= 0; i--) {
        let n = bySize.get(sizes[i]!)!.n;
        for (const j of reach[i]!) n += bySize.get(sizes[j]!)!.n;
        if (n >= threshold) return bySize.get(sizes[i]!)!.sth;
      }
      if (answers.length - heads.length >= threshold) return null;
      throw ktWitness("stale");
    },
    async submit(sub) {
      const settled = await each((m) => admittedBy(m, sub));
      const admitted = settled.filter((r) => r.ok && r.value === true).length;
      if (admitted >= threshold) return sub.sth;
      const refusal = settled.find((r) => !r.ok && KT_CODES.some((c) => isOwnErrorCode(r.error, c)));
      throw refusal && !refusal.ok ? refusal.error : ktWitness("unavailable");
    },
  };
  QUORUM_BUDGET.set(q, budget);
  return q;
}

/** The oldest cosignature the reference witness serves (a fresh one past it): half of `KT_COSIG_MAX_AGE_MS`, 5 minutes. */
export const KT_COSIG_SERVE_MAX_MS = KT_COSIG_MAX_AGE_MS / 2;

/** The relay's default timeout per witness call: a submission's verification (`costPerSubmission`) with a wide margin. */
export const KT_WITNESS_TIMEOUT_MS = ktWitnessTimeoutMs(KT_LIMITS.costPerSubmission);

/**
 * The timeout that fits a submission of `costPerSubmission` (`ktLinkCost` units): ~0.3 ms of the witness's CPU per
 * unit (`bench/kt-witness.ts`, M3), ×10 for slower hosts and the network, plus 5 s.
 */
export function ktWitnessTimeoutMs(costPerSubmission: number): number {
  return 5000 + Math.ceil(costPerSubmission * 3);
}

/** Whether `x` is a well-formed `KtWitnessPolicy` (a witness's answer to `GET /policy`). */
export function isKtWitnessPolicy(x: unknown): x is KtWitnessPolicy {
  if (typeof x !== "object" || x === null) return false;
  const p = x as Record<string, unknown>;
  if ((p.directoryMode !== "replicated" && p.directoryMode !== "sharded") || typeof p.requireInitAssertion !== "boolean" || typeof p.orgResetWithoutQuorum !== "boolean") return false;
  const ids = p.idpKeyIds;
  if (typeof ids !== "object" || ids === null || Array.isArray(ids)) return false;
  if (p.legacyUntil !== null && !Number.isSafeInteger(p.legacyUntil)) return false;
  for (const f of ["costPerSubmission", "maxBodyBytes", "epochsPerSubmission", "updatesPerEpoch", "linksPerUpdate"] as const) if (p[f] !== undefined && !(Number.isSafeInteger(p[f]) && (p[f] as number) > 0)) return false;
  if (!Number.isSafeInteger(p.revision) || (p.revision as number) < 0) return false;
  if (p.issuedAt !== undefined && !(Number.isSafeInteger(p.issuedAt) && (p.issuedAt as number) >= 0)) return false;
  return Object.entries(ids).every(([k, v]) => k.length > 0 && typeof v === "string" && /^[0-9a-f]{64}$/.test(v));
}

// ------------------------------------------------------------------------------------------------ gossip

/** The `ephemeral` channel clients gossip STHs on (`defineApp({ channels })`, payload `encodeGossip`). */
export const KT_GOSSIP_CHANNEL = "e2ee-kt";

/**
 * An STH as a gossip payload (plain JSON: hex bytes), with the witness's cosignature when there is one, and back
 * (`null` when malformed or not signed by its log key; a malformed cosignature is dropped, never trusted).
 */
export function encodeGossip(sth: SignedSth, cosig?: WitnessCosig | null): string {
  const c = cosig ? { cosig: { witnessId: cosig.witnessId, suite: cosig.key.suite, key: hex(cosig.key.publicKey), timestamp: cosig.timestamp, sig: hex(cosig.sig) } } : {};
  return JSON.stringify({ logId: sth.logId, treeSize: sth.treeSize, logRoot: hex(sth.logRoot), mapRoot: hex(sth.mapRoot), timestamp: sth.timestamp, suite: sth.logKey.suite, logKey: hex(sth.logKey.publicKey), sig: hex(sth.sig), ...c });
}
const unhexGossip = (v: unknown): Bytes => {
  if (typeof v !== "string" || v.length % 2 !== 0 || !/^[0-9a-f]*$/.test(v)) throw new Error("hex");
  return Uint8Array.from(v.match(/../g) ?? [], (b) => parseInt(b, 16)) as Bytes;
};
export function decodeGossipCosigned(s: string): { sth: SignedSth; cosig: WitnessCosig | null } | null {
  try {
    const x = JSON.parse(s) as Record<string, unknown>;
    const sth = { logId: x.logId, treeSize: x.treeSize, logRoot: unhexGossip(x.logRoot), mapRoot: unhexGossip(x.mapRoot), timestamp: x.timestamp, logKey: { suite: x.suite, publicKey: unhexGossip(x.logKey) }, sig: unhexGossip(x.sig) };
    if (!isSignedSth(sth) || !verifySthSignature(sth)) return null;
    let cosig: WitnessCosig | null = null;
    try {
      const c = x.cosig as Record<string, unknown> | undefined;
      const cand = c ? { witnessId: c.witnessId, key: { suite: c.suite, publicKey: unhexGossip(c.key) }, timestamp: c.timestamp, sig: unhexGossip(c.sig) } : null;
      cosig = isWitnessCosig(cand) ? cand : null;
    } catch {
      cosig = null;
    }
    return { sth, cosig };
  } catch {
    return null;
  }
}
export function decodeGossip(s: string): SignedSth | null {
  return decodeGossipCosigned(s)?.sth ?? null;
}

/**
 * Compares an STH a peer gossiped with one the client holds (a complement to the witness, never a replacement): the
 * same log key (`log-key`), the same statement at the same size (`equivocation`), and across sizes the consistency
 * proof from the smaller to the larger (from the log: `kt.consistency`), else `KtSplitViewDetected`. Returns which
 * one is newer.
 */
export function compareGossip(mine: SignedSth, theirs: SignedSth, consistency?: readonly Uint8Array[]): "same" | "theirs-newer" | "mine-newer" {
  if (!verifySthSignature(mine) || !verifySthSignature(theirs) || mine.logId !== theirs.logId) throw ktUnauthenticated("signature");
  if (!sameKey(mine.logKey, theirs.logKey)) throw ktSplitView("log-key");
  if (mine.treeSize === theirs.treeSize) {
    if (!sameSth(mine, theirs)) throw ktSplitView("equivocation");
    return "same";
  }
  const [a, b] = mine.treeSize < theirs.treeSize ? [mine, theirs] : [theirs, mine];
  if (!consistency || !verifyMerkleConsistency(a.treeSize, b.treeSize, a.logRoot, b.logRoot, consistency)) throw ktSplitView("consistency");
  return mine.treeSize < theirs.treeSize ? "theirs-newer" : "mine-newer";
}
