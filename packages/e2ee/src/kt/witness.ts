/**
 * The independent witness of Key Transparency (docs/design/e2ee.md §10, item 3): the party that makes a split view
 * detectable. It keeps, per log, the HIGHEST STH it accepted (`highestSth`, never an older prefix) and advances it
 * atomically, only when every check below holds. It trusts neither the log nor whoever relays a submission.
 *
 * ## Admission (`submit`)
 * 1. The STH is signed by its log key, the key the witness pinned for that log (`KtSplitViewDetected { log-key }`
 *    otherwise). Another STH at the same `treeSize` as one accepted is equivocation (`equivocation`); an older STH is
 *    `KtSupersededKeyError { sth }`.
 * 2. Consistency: the RFC 6962 consistency proof from the witness's size to the new one (`consistency`). Then the
 *    witness APPENDS every new leaf itself to its compact range (`frontier`) and requires the signed `logRoot`
 *    (`log-root`): stronger than an inclusion proof of the last leaf, it pins every leaf and its order. The STH's
 *    `mapRoot` and `timestamp` must be those of leaf `treeSize - 1` (`map-root`, `timestamp`).
 * 3. Every map transition, leaf by leaf (`mapRoot[i-1] → mapRoot[i]`): each update's proof against the previous root,
 *    the new root computed from it (`transition` when the epoch's root differs, or an epoch has no update), and each
 *    entity's step authenticated by its signed links with the client's own verifier (`sigchain.ts`), the old entry as
 *    the pin:
 *    - a new entity starts at `(chainGen 1, latestSeq 1)`: `init` (user, with an IdP assertion when the witness has
 *      `idpKeys`; `requireInitAssertion`), or `org_init` (`entityId === payload.orgId`, signed by `payload.orgRootKey`
 *      and by the creator, whose Master Identity Key must be the one the witness accepted for the creator's own chain:
 *      `requireKnownCreator`);
 *    - same generation: the links extend the old head (`fork` → `KtSplitViewDetected`), `latestSeq` is exactly the
 *      verified link's seq (`seq`: an inflated one is refused, and nothing is stored) and its hash (`hash`);
 *    - a new generation (`chainGen + 1`, `latestSeq = 1`): a `recovery_reset` replacing exactly the old head. A user's
 *      carries an IdP assertion bound to `(entity, chainGen, 1, new Master Identity Key)`, checked at admission:
 *      signature, `witnessNow ≤ exp` (+ `assertionGraceMs`, default 0), `entryTimestamp ≤ exp`, and a `jti` never
 *      seen (`assertion`, `expired`, `replay`). An org's must carry the strict majority of the replaced generation's
 *      admins (the PR 3 rule, with that generation's links: `quorum`), unless the witness opts into
 *      `orgResetWithoutQuorum` (the install's valve: then only the new root and the creator are checked);
 *    - never down: `(chainGen, latestSeq)` only grows (`rollback`), a generation is never skipped (`generation`),
 *      timestamps never go back nor ahead of the witness's clock by more than `maxSkewMs` (`timestamp`).
 * 4. Only then, in ONE atomic commit (a compare-and-set on the size it read), `highestSth`, the frontier, the
 *    entities' records, the `jti`s and the root of every new size. A rejected submission writes nothing: a later
 *    honest one from the same `highestSth` is admitted (no poisoning, no DoS of the legitimate next links).
 *
 * The witness also binds each entity to ONE log (`entity-log`) and each log to its namespace (`namespace`).
 *
 * ## Running one
 * `createReferenceWitness({ storage })` over `memoryWitnessStorage()` (tests) or `sqlWitnessStorage(...)` (a
 * Durable Object's SQLite, in another Worker or account), served by `witnessHttpHandler`; clients reach it with
 * `httpWitness(url)`. Cost: it re-verifies each changed entity's generation (O(links) signatures per update); an
 * incremental verifier from a stored state is a follow-up.
 */
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { idFits } from "../codec.ts";
import { constantTimeEqual, hex, type Bytes } from "../crypto/bytes.ts";
import { fail, isOwnErrorCode, ktSplitView, ktSuperseded, ktUnauthenticated, ktWitness, type KtUnauthenticatedReason } from "../errors.ts";
import { parseSigchainLink, signingKeyId, verifyOrgSigchain, verifyUserSigchain, type OrgEvent, type SigchainName, type SigchainPin, type SignedLink, type UserEvent } from "../sigchain.ts";
import { logNamespace, type KtSubmission, type KtSubmittedUpdate } from "./core.ts";
import { emptyFrontier, frontierAppend, frontierRoot, isFrontier, verifyMerkleConsistency, type MerkleFrontier } from "./merkle.ts";
import { decodeSmtProof, isMapEntry, mapEntryHash, mapKey, SMT_EMPTY, smtRootAfter, verifySmtEntry, type MapEntry } from "./smt.ts";
import { isLogId, isSignedSth, ktLeafHash, sameKey, sameSth, verifyIdpAssertion, verifySthSignature, type IdpKeys, type SignedSth } from "./sth.ts";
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
}

// ------------------------------------------------------------------------------------------------ storage

export type WitnessLogRecord = { logId: string; sth: SignedSth; frontier: MerkleFrontier };
export type WitnessEntityRecord = { logId: string; chain: SigchainName; entity: string; chainGen: number; seq: number; hash: Bytes; masterKeyId?: Bytes; rootKeyId?: Bytes };
export type WitnessRoot = { treeSize: number; logRoot: Bytes; mapRoot: Bytes; timestamp: number };
export type WitnessCommit = {
  logId: string;
  /** The tree size read before checking (0: no log yet): the commit fails if it moved. */
  expectedSize: number;
  log: WitnessLogRecord;
  entities: WitnessEntityRecord[];
  jtis: { issuer: string; jti: string; exp: number }[];
  roots: WitnessRoot[];
};

/** The witness's own storage. `commit` is atomic: all or nothing, and only if the log is still at `expectedSize`. */
export interface WitnessStorage {
  log(logId: string): Promise<WitnessLogRecord | null>;
  entity(chain: SigchainName, entity: string): Promise<WitnessEntityRecord | null>;
  jtiUsed(issuer: string, jti: string): Promise<boolean>;
  root(logId: string, treeSize: number): Promise<WitnessRoot | null>;
  commit(c: WitnessCommit): Promise<boolean>;
}

const ek = (chain: string, entity: string) => `${chain}\u0000${entity}`;

/** In-memory storage (tests, a single-process witness). */
export function memoryWitnessStorage(): WitnessStorage & { readonly logs: Map<string, WitnessLogRecord> } {
  const logs = new Map<string, WitnessLogRecord>();
  const entities = new Map<string, WitnessEntityRecord>();
  const jtis = new Set<string>();
  const roots = new Map<string, WitnessRoot>();
  return {
    logs,
    log: async (id) => logs.get(id) ?? null,
    entity: async (c, e) => entities.get(ek(c, e)) ?? null,
    jtiUsed: async (i, j) => jtis.has(ek(i, j)),
    root: async (id, n) => roots.get(`${id}\u0000${n}`) ?? null,
    commit: async (c) => {
      if ((logs.get(c.logId)?.sth.treeSize ?? 0) !== c.expectedSize) return false;
      if (c.jtis.some((j) => jtis.has(ek(j.issuer, j.jti)))) return false;
      logs.set(c.logId, c.log);
      for (const e of c.entities) entities.set(ek(e.chain, e.entity), e);
      for (const j of c.jtis) jtis.add(ek(j.issuer, j.jti));
      for (const r of c.roots) roots.set(`${c.logId}\u0000${r.treeSize}`, r);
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
 * Four tables (`kt_w_*`), created on first use; the commit runs in one synchronous transaction.
 */
export function sqlWitnessStorage(sql: WitnessSql, transactionSync: <T>(fn: () => T) => T): WitnessStorage {
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_logs (log_id TEXT PRIMARY KEY, tree_size INTEGER NOT NULL, json TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_entities (k TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_jtis (k TEXT PRIMARY KEY, exp INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS kt_w_roots (log_id TEXT NOT NULL, tree_size INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (log_id, tree_size))`);
  const one = (q: string, ...p: unknown[]) => sql.exec(q, ...p).toArray()[0];
  const json = <T>(row: Record<string, unknown> | undefined): T | null => (row ? (decodeJson(row.json as string) as T) : null);
  return {
    log: async (id) => json<WitnessLogRecord>(one(`SELECT json FROM kt_w_logs WHERE log_id = ?`, id)),
    entity: async (c, e) => json<WitnessEntityRecord>(one(`SELECT json FROM kt_w_entities WHERE k = ?`, ek(c, e))),
    jtiUsed: async (i, j) => one(`SELECT 1 AS x FROM kt_w_jtis WHERE k = ?`, ek(i, j)) !== undefined,
    root: async (id, n) => json<WitnessRoot>(one(`SELECT json FROM kt_w_roots WHERE log_id = ? AND tree_size = ?`, id, n)),
    commit: async (c) =>
      transactionSync(() => {
        const cur = one(`SELECT tree_size FROM kt_w_logs WHERE log_id = ?`, c.logId);
        if (((cur?.tree_size as number | undefined) ?? 0) !== c.expectedSize) return false;
        for (const j of c.jtis) if (one(`SELECT 1 AS x FROM kt_w_jtis WHERE k = ?`, ek(j.issuer, j.jti)) !== undefined) return false;
        sql.exec(`INSERT INTO kt_w_logs (log_id, tree_size, json) VALUES (?, ?, ?) ON CONFLICT(log_id) DO UPDATE SET tree_size = excluded.tree_size, json = excluded.json`, c.logId, c.log.sth.treeSize, encodeJson(c.log));
        for (const e of c.entities) sql.exec(`INSERT INTO kt_w_entities (k, json) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET json = excluded.json`, ek(e.chain, e.entity), encodeJson(e));
        for (const j of c.jtis) sql.exec(`INSERT INTO kt_w_jtis (k, exp) VALUES (?, ?)`, ek(j.issuer, j.jti), j.exp);
        for (const r of c.roots) sql.exec(`INSERT OR REPLACE INTO kt_w_roots (log_id, tree_size, json) VALUES (?, ?, ?)`, c.logId, r.treeSize, encodeJson(r));
        return true;
      }),
  };
}

// ------------------------------------------------------------------------------------------------ the witness

export type ReferenceWitnessOptions = {
  storage: WitnessStorage;
  /** The witness's clock (ms). Default `Date.now`. */
  now?: () => number;
  /** Identity providers whose assertions the witness checks, by issuer (the app's Better Auth signing key). */
  idpKeys?: IdpKeys;
  /** A user's `init` must carry an IdP assertion (default: true when `idpKeys` is set). A `recovery_reset` always must. */
  requireInitAssertion?: boolean;
  /**
   * An `org_init` / org `recovery_reset` is taken only when the creator's Master Identity Key is the one the witness
   * accepted for the creator's own chain (default true: witness the directory log too, and before the org's).
   */
  requireKnownCreator?: boolean;
  /** Admit an org reset without the replaced generation's quorum (the install's `orgResetWithoutQuorum`). Default false. */
  orgResetWithoutQuorum?: boolean;
  /** Log keys known in advance, by log id (otherwise the first accepted STH pins its key). */
  logKeys?: Readonly<Record<string, SignatureKey>>;
  /** How far ahead of the witness's clock a timestamp may be (default 5 minutes). */
  maxSkewMs?: number;
  /** Extra time after an assertion's `exp` for its admission (default 0: `witnessNow ≤ exp`). See the docs. */
  assertionGraceMs?: number;
  /** Bounds of a submission. */
  limits?: { epochs?: number; updatesPerEpoch?: number; linksPerUpdate?: number };
};

const WITNESS_LIMITS = { epochs: 64, updatesPerEpoch: 1024, linksPerUpdate: 4096 };

const sameEntry = (a: { chainGen: number; latestSeq: number; latestSigchainHash: Uint8Array }, b: { chainGen: number; seq: number; hash: Uint8Array }) => a.chainGen === b.chainGen && a.latestSeq === b.seq && constantTimeEqual(a.latestSigchainHash, b.hash);

/** A sigchain refusal as the witness's error (a fork against the map's head is a split view). */
function linksRefusal(x: unknown): Error {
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

const pinOf = (chain: SigchainName, entity: string, old: MapEntry): SigchainPin => ({ chain, entity, chainGen: old.chainGen, lastSeq: old.latestSeq, lastHash: old.latestSigchainHash, rootKeyId: new Uint8Array(32) });

/** The reference witness (see the module comment). */
export function createReferenceWitness(o: ReferenceWitnessOptions): KeyTransparencyWitness {
  const now = o.now ?? (() => Date.now());
  const idpKeys = o.idpKeys ?? {};
  const hasIdp = Object.keys(idpKeys).length > 0;
  const requireInit = o.requireInitAssertion ?? hasIdp;
  const requireCreator = o.requireKnownCreator ?? true;
  const skew = o.maxSkewMs ?? 5 * 60 * 1000;
  const grace = o.assertionGraceMs ?? 0;
  const limits = { ...WITNESS_LIMITS, ...o.limits };

  async function admit(sub: KtSubmission): Promise<SignedSth> {
    const fmt = () => ktUnauthenticated("format");
    if (typeof sub !== "object" || sub === null || !isLogId(sub.logId) || !isSignedSth(sub.sth) || sub.sth.logId !== sub.logId) throw fmt();
    if (!Number.isSafeInteger(sub.fromSize) || sub.fromSize < 0 || !Array.isArray(sub.epochs) || !Array.isArray(sub.consistency)) throw fmt();
    if (!verifySthSignature(sub.sth)) throw ktUnauthenticated("signature");
    const logId = sub.logId;
    const sth = sub.sth;
    const rec = await o.storage.log(logId);
    const pinnedKey = rec?.sth.logKey ?? o.logKeys?.[logId];
    if (pinnedKey && !sameKey(pinnedKey, sth.logKey)) throw ktSplitView("log-key");
    const have = rec?.sth.treeSize ?? 0;
    // Not larger than what was accepted: the same statement, an older one, or equivocation.
    if (rec && sth.treeSize <= have) {
      if (sth.treeSize === have) {
        if (sameSth(sth, rec.sth)) return rec.sth;
        throw ktSplitView("equivocation");
      }
      const r = await o.storage.root(logId, sth.treeSize);
      if (r && !(constantTimeEqual(r.logRoot, sth.logRoot) && constantTimeEqual(r.mapRoot, sth.mapRoot) && r.timestamp === sth.timestamp)) throw ktSplitView("equivocation");
      throw ktSuperseded("sth");
    }
    // The submission starts at a size the witness holds (its highest, or an older recorded one: a relay race).
    if (sub.fromSize > have) throw fmt();
    const fromRoot = sub.fromSize === 0 ? null : sub.fromSize === have ? rec!.sth.logRoot : (await o.storage.root(logId, sub.fromSize))?.logRoot;
    if (fromRoot === undefined) throw fmt();
    const n = sth.treeSize;
    if (sub.epochs.length !== n - sub.fromSize) throw fmt();
    if (sub.epochs.length > limits.epochs) throw ktUnauthenticated("limit");
    if (!verifyMerkleConsistency(sub.fromSize, n, fromRoot ?? SMT_EMPTY, sth.logRoot, sub.consistency)) throw ktSplitView("consistency");
    const last = sub.epochs[sub.epochs.length - 1]!;
    if (typeof last !== "object" || last === null || !(last.mapRoot instanceof Uint8Array) || !constantTimeEqual(last.mapRoot, sth.mapRoot)) throw ktUnauthenticated("map-root");
    if (last.timestamp !== sth.timestamp) throw ktUnauthenticated("timestamp");

    let frontier = rec ? rec.frontier : emptyFrontier();
    if (!isFrontier(frontier)) throw fmt();
    let mapRoot: Uint8Array = rec ? rec.sth.mapRoot : SMT_EMPTY;
    let lastTs = rec ? rec.sth.timestamp : 0;
    const witnessNow = now();
    const overlay = new Map<string, WitnessEntityRecord>();
    const jtis: WitnessCommit["jtis"] = [];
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
      for (const u of ep.updates) {
        const k = await checkUpdate(logId, u, mapRoot, ep.timestamp, witnessNow, overlay, jtis, seen);
        mapRoot = k;
      }
      if (!constantTimeEqual(mapRoot, ep.mapRoot)) throw ktUnauthenticated("transition");
      frontier = frontierAppend(frontier, ktLeafHash({ index, mapRoot: ep.mapRoot, timestamp: ep.timestamp }));
      roots.push({ treeSize: index + 1, logRoot: frontierRoot(frontier), mapRoot: new Uint8Array(ep.mapRoot) as Bytes, timestamp: ep.timestamp });
      lastTs = ep.timestamp;
    }
    if (!constantTimeEqual(frontierRoot(frontier), sth.logRoot)) throw ktUnauthenticated("log-root");
    const ok = await o.storage.commit({ logId, expectedSize: have, log: { logId, sth, frontier }, entities: [...overlay.values()], jtis, roots });
    if (!ok) throw COMMIT_LOST;
    return sth;
  }

  /** One map transition (see the module comment); returns the new map root. */
  async function checkUpdate(logId: string, u: KtSubmittedUpdate, root: Uint8Array, ts: number, witnessNow: number, overlay: Map<string, WitnessEntityRecord>, jtis: WitnessCommit["jtis"], seen: Set<string>): Promise<Bytes> {
    const fmt = () => ktUnauthenticated("format");
    if (typeof u !== "object" || u === null || (u.chain !== "user" && u.chain !== "org") || !idFits(u.entity) || !Array.isArray(u.links) || !(u.proof instanceof Uint8Array)) throw fmt();
    if (u.links.length === 0 || u.links.length > limits.linksPerUpdate) throw ktUnauthenticated(u.links.length === 0 ? "links" : "limit");
    const { chain, entity } = u;
    if (!logNamespace(logId, chain, entity)) throw ktUnauthenticated("namespace");
    const id = ek(chain, entity);
    if (seen.has(id)) throw ktUnauthenticated("transition");
    seen.add(id);
    const next = u.next;
    const old = u.old;
    if (!isMapEntry(next) || (old !== null && !isMapEntry(old))) throw fmt();
    if (next.entryTimestamp !== ts) throw ktUnauthenticated("timestamp");
    // The witness's own record of the entity: from this submission, else from storage.
    const known = overlay.get(id) ?? (await o.storage.entity(chain, entity));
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

    // Monotonicity and the shape of the step.
    let kind: "genesis" | "same" | "reset";
    if (old === null) {
      if (next.chainGen !== 1) throw ktUnauthenticated("generation");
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
    else if (next.chainGen > old.chainGen + 1) throw ktUnauthenticated("generation");
    else {
      if (next.latestSeq !== 1) throw ktUnauthenticated("reset");
      kind = "reset";
    }
    if (kind !== "same" && next.genTimestamp !== ts) throw ktUnauthenticated("timestamp");

    // Authentication by the signed links (the client's verifier, the old entry as the pin).
    let first: ReturnType<typeof parseSigchainLink>;
    try {
      first = parseSigchainLink(u.links[0]!, chain);
    } catch (x) {
      throw linksRefusal(x);
    }
    let state: { chainGen: number; seq: number; head: Bytes; masterKeyId?: Bytes; rootKeyId: Bytes };
    if (chain === "user") {
      const e = first.event as UserEvent;
      if (kind === "reset") {
        if (e.type !== "recovery_reset" || !sameEntry(old!, e.replaces)) throw ktUnauthenticated("reset");
      }
      if (kind !== "same") {
        if (e.type !== "init" && e.type !== "recovery_reset") throw ktUnauthenticated("links");
        if (kind === "reset" || requireInit) {
          verifyIdpAssertion(e.assertion, { chain: "user", entity, chainGen: next.chainGen, rootKey: e.masterKey }, idpKeys);
          const a = e.assertion!;
          if (witnessNow > a.exp + grace || ts > a.exp) throw ktUnauthenticated("expired");
          if (jtis.some((j) => j.issuer === a.issuer && j.jti === a.jti) || (await o.storage.jtiUsed(a.issuer, a.jti))) throw ktUnauthenticated("replay");
          jtis.push({ issuer: a.issuer, jti: a.jti, exp: a.exp });
        }
      }
      try {
        const v = verifyUserSigchain(u.links, {
          userId: entity,
          verificationMode: "strict",
          ...(old ? { pin: pinOf(chain, entity, old) } : {}),
          ...(kind === "reset" && e.type === "recovery_reset" ? { acceptReset: { chainGen: next.chainGen, rootKeyId: signingKeyId(e.masterKey), verifiedBy: "out-of-band" as const } } : {}),
        });
        state = { chainGen: v.state.chainGen, seq: v.state.seq, head: v.state.head, masterKeyId: v.state.masterKeyId, rootKeyId: v.state.rootKeyId };
      } catch (x) {
        throw linksRefusal(x);
      }
    } else {
      const e = first.event as OrgEvent;
      if (kind !== "same") {
        if (e.type !== "org_init" && e.type !== "recovery_reset") throw ktUnauthenticated("links");
        if (e.orgId !== entity || first.entity !== entity) throw ktUnauthenticated("entity");
        if (kind === "reset" && (e.type !== "recovery_reset" || !sameEntry(old!, e.replaces))) throw ktUnauthenticated("reset");
        if (requireCreator) {
          const c = overlay.get(ek("user", e.creatorUserId)) ?? (await o.storage.entity("user", e.creatorUserId));
          const kid = signingKeyId(e.creatorMasterKey);
          if (!c || !((c.masterKeyId && constantTimeEqual(c.masterKeyId, kid)) || (c.rootKeyId && constantTimeEqual(c.rootKeyId, kid)))) throw ktUnauthenticated("creator");
        }
      }
      const verifyOrg = (previous: SignedLink[] | undefined) =>
        verifyOrgSigchain(u.links, {
          orgId: entity,
          ...(old ? { pin: pinOf(chain, entity, old) } : {}),
          ...(kind === "reset" ? { acceptReset: { chainGen: next.chainGen, rootKeyId: signingKeyId((e as Extract<OrgEvent, { type: "recovery_reset" }>).orgRootKey), verifiedBy: "out-of-band" as const } } : {}),
          ...(previous ? { previous } : {}),
        });
      try {
        let v;
        if (kind === "reset") {
          try {
            if (!Array.isArray(u.previous)) throw ktUnauthenticated("quorum");
            v = verifyOrg(u.previous);
          } catch (x) {
            const quorum = isOwnErrorCode(x, "KtUnauthenticatedHeadError") || (isOwnErrorCode(x, "E2eeSigchainInvalid") && (x as { data?: { reason?: string } }).data?.reason === "quorum");
            if (!(quorum && o.orgResetWithoutQuorum === true)) throw x;
            v = verifyOrg(undefined);
          }
        } else v = verifyOrg(undefined);
        state = { chainGen: v.state.chainGen, seq: v.state.seq, head: v.state.head, rootKeyId: v.state.rootKeyId };
      } catch (x) {
        throw linksRefusal(x);
      }
    }
    // The head the links verify to is exactly the entry: generation, seq (never inflated) and hash.
    if (state.chainGen !== next.chainGen) throw ktUnauthenticated("generation");
    if (state.seq !== next.latestSeq) throw ktUnauthenticated("seq");
    if (!constantTimeEqual(state.head, next.latestSigchainHash)) throw ktUnauthenticated("hash");
    overlay.set(id, {
      logId,
      chain,
      entity,
      chainGen: next.chainGen,
      seq: next.latestSeq,
      hash: new Uint8Array(next.latestSigchainHash) as Bytes,
      ...(state.masterKeyId ? { masterKeyId: state.masterKeyId } : {}),
      rootKeyId: state.rootKeyId,
    });
    return newRoot;
  }

  return {
    async highest(logId) {
      if (!isLogId(logId)) throw fail("E2eeInvalidInput", { what: "id", reason: "format" });
      return (await o.storage.log(logId))?.sth ?? null;
    },
    async submit(sub) {
      // A lost compare-and-set (another submission advanced the log meanwhile): read again and re-check, twice at most.
      for (let attempt = 0; ; attempt++) {
        try {
          return await admit(sub);
        } catch (x) {
          if (x !== COMMIT_LOST || attempt >= 2) throw x === COMMIT_LOST ? ktWitness("stale") : x;
        }
      }
    },
  };
}

const COMMIT_LOST = new Error("commit lost");

// ------------------------------------------------------------------------------------------------ HTTP

const KT_CODES = ["KtSplitViewDetected", "KtSupersededKeyError", "KtUnauthenticatedHeadError", "KtWitnessRequired"] as const;

/**
 * Serves a witness over HTTP (in its own Worker / account): `GET <base>/sth?logId=…` → `{ sth }`, `POST <base>/submit`
 * (an `encodeJson` submission) → `{ ok: true, sth }` or `{ ok: false, code, reason }` (a `Kt*` code; 409 for a split
 * view, 400 otherwise). Bodies are Ember's tagged JSON (`encodeJson`: bytes survive).
 *
 * A submission authenticates itself, so who sends it does not matter for SAFETY. It matters for availability: the
 * first STH the witness admits for a log id pins that log's key, so in production either pin the keys in advance
 * (`createReferenceWitness({ logKeys })`, the public keys `kt.sth` shows) or let only your relays submit
 * (`authorize`, e.g. a shared secret header checked in constant time): otherwise anyone can claim a log id first.
 */
export function witnessHttpHandler(witness: KeyTransparencyWitness, o: { base?: string; maxBodyBytes?: number; authorize?: (req: Request) => boolean | Promise<boolean> } = {}): (req: Request) => Promise<Response> {
  const base = o.base ?? "";
  const maxBody = o.maxBodyBytes ?? 32 * 1024 * 1024;
  const reply = (status: number, body: unknown) => new Response(encodeJson(body), { status, headers: { "content-type": "application/json" } });
  return async (req) => {
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === `${base}/sth`) {
        const logId = url.searchParams.get("logId") ?? "";
        return reply(200, { sth: await witness.highest(logId) });
      }
      if (req.method === "POST" && url.pathname === `${base}/submit`) {
        if (o.authorize && !(await o.authorize(req))) return reply(403, { ok: false });
        const text = await req.text();
        if (text.length > maxBody) return reply(413, { ok: false, code: "KtUnauthenticatedHeadError", reason: "limit" });
        const sth = await witness.submit(decodeJson(text) as KtSubmission);
        return reply(200, { ok: true, sth });
      }
      return reply(404, { ok: false });
    } catch (x) {
      for (const code of KT_CODES) if (isOwnErrorCode(x, code)) return reply(code === "KtSplitViewDetected" ? 409 : 400, { ok: false, code, reason: (x as { data: { reason: string } }).data.reason });
      return reply(400, { ok: false, code: "KtUnauthenticatedHeadError", reason: "format" });
    }
  };
}

/**
 * A client of a witness served by `witnessHttpHandler`. Any network failure, timeout or unexpected status is
 * `KtWitnessRequired { unavailable }` (what `verifyWithKt` degrades on in `tofu-alert`, and fails closed on in
 * `strict`); a witness's refusal is re-raised with its own code and reason (closed lists, checked by `fail`).
 */
export function httpWitness(baseUrl: string, o: { fetch?: (input: string, init?: RequestInit) => Promise<Response>; timeoutMs?: number; headers?: Readonly<Record<string, string>> } = {}): KeyTransparencyWitness {
  const f = o.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeout = o.timeoutMs ?? 5000;
  async function call(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    let text: string;
    const ctl = typeof AbortController === "function" ? new AbortController() : undefined;
    const timer = setTimeout(() => ctl?.abort(), timeout);
    try {
      res = await f(`${baseUrl}${path}`, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...o.headers }, ...(ctl ? { signal: ctl.signal } : {}) });
      text = await res.text();
    } catch {
      throw ktWitness("unavailable");
    } finally {
      clearTimeout(timer);
    }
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
  return {
    async highest(logId) {
      const b = await call(`/sth?logId=${encodeURIComponent(logId)}`);
      if (b.sth === null) return null;
      if (!isSignedSth(b.sth)) throw ktWitness("unavailable");
      return b.sth;
    },
    async submit(sub) {
      const b = await call(`/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: encodeJson(sub) });
      if (!isSignedSth(b.sth)) throw ktWitness("unavailable");
      return b.sth;
    },
  };
}

// ------------------------------------------------------------------------------------------------ gossip

/** The `ephemeral` channel clients gossip STHs on (`defineApp({ channels })`, payload `encodeGossip`). */
export const KT_GOSSIP_CHANNEL = "e2ee-kt";

/** An STH as a gossip payload (plain JSON: hex bytes), and back (`null` when malformed). */
export function encodeGossip(sth: SignedSth): string {
  return JSON.stringify({ logId: sth.logId, treeSize: sth.treeSize, logRoot: hex(sth.logRoot), mapRoot: hex(sth.mapRoot), timestamp: sth.timestamp, suite: sth.logKey.suite, logKey: hex(sth.logKey.publicKey), sig: hex(sth.sig) });
}
export function decodeGossip(s: string): SignedSth | null {
  try {
    const x = JSON.parse(s) as Record<string, unknown>;
    const unhex = (v: unknown) => {
      if (typeof v !== "string" || v.length % 2 !== 0 || !/^[0-9a-f]*$/.test(v)) throw new Error("hex");
      return Uint8Array.from(v.match(/../g) ?? [], (b) => parseInt(b, 16)) as Bytes;
    };
    const sth = { logId: x.logId, treeSize: x.treeSize, logRoot: unhex(x.logRoot), mapRoot: unhex(x.mapRoot), timestamp: x.timestamp, logKey: { suite: x.suite, publicKey: unhex(x.logKey) }, sig: unhex(x.sig) };
    return isSignedSth(sth) && verifySthSignature(sth) ? sth : null;
  } catch {
    return null;
  }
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
