/**
 * Key Transparency test world: honest clients' sigchains (with IdP assertions), the server's logs (`MemoryKtLog`,
 * the engine `e2eeComponent` runs), an independent witness, and the tools of a LYING server: a fork of a log that
 * replays the same history (same key, same clock, so the same STHs) and then diverges, and `forgeEpoch`, which
 * publishes any map entries it likes with correct proofs (what a server holding its own database can do).
 */
import { generateSigningKeyPair, type SigningKeyPair } from "../src/crypto/index.ts";
import type { Bytes } from "../src/crypto/bytes.ts";
import { ktLeafHash, signSth } from "../src/kt/sth.ts";
import { MemoryKtLog, type KtBatchOptions, type KtBatchResult, type KtStoredUpdate } from "../src/kt/core.ts";
import { merkleAppend, merkleRoot } from "../src/kt/merkle.ts";
import { encodeSmtProof, mapEntryHash, mapKey, smtPut, smtStoredRoot, type MapEntry } from "../src/kt/smt.ts";
import { issueIdpAssertionWithJti } from "../src/kt/sth.ts";
import { createReferenceWitness, memoryWitnessStorage, type KeyTransparencyWitness, type ReferenceWitnessOptions } from "../src/kt/witness.ts";
import { linkRef, signingKeyId, type IdpAssertion, type SigchainName, type SignedLink } from "../src/sigchain.ts";
import { append, kemPub, memberKey, pub, signer, type TestUser } from "./chains.ts";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "../src/crypto/index.ts";

export const T0 = 1_800_000_000_000;
export const ISSUER = "https://auth.example.test";
export const idp = generateSigningKeyPair("classic");
export const idpKeys = { [ISSUER]: pub(idp) };
export const LOG_KEY = generateSigningKeyPair("classic");
export const ORG_LOG_KEY = generateSigningKeyPair("classic");

let jtiN = 0;
/** An IdP assertion for `(user, chainGen, 1, masterKey)`. */
export function assertionFor(entity: string, chainGen: number, master: SigningKeyPair, o: { exp?: number; jti?: string; at?: number } = {}): IdpAssertion {
  return issueIdpAssertionWithJti({ issuer: ISSUER, chain: "user", entity, chainGen, rootKey: pub(master), jti: o.jti ?? `jti-${jtiN++}`, exp: o.exp ?? (o.at ?? T0) + 5 * 60_000, key: signer(idp) });
}

/** A user whose `init` carries an IdP assertion, with one device. */
export function ktUser(id: string, at = T0): TestUser {
  const master = generateSigningKeyPair("classic");
  const device = generateSigningKeyPair("classic");
  const kp = generateHpkeKeyPair(HPKE_CLASSIC);
  const u: TestUser = { id, suite: "classic", master, userKey: { kem: "x25519", ...kp }, device, chain: [] };
  append(u.chain, "user", id, { type: "init", masterKey: pub(master), userKey: kemPub(u.userKey), assertion: assertionFor(id, 1, master, { at }) }, [signer(master)]);
  append(u.chain, "user", id, { type: "add_device", deviceId: `${id}-phone`, signingKey: pub(device) }, [signer(master), signer(device)]);
  return u;
}

const SHARED_USER_KEY = generateHpkeKeyPair(HPKE_CLASSIC);
/** Just a user's `init` (with its IdP assertion): the cheapest valid first link, for tests with many users. */
export function ktInitLink(id: string, at = T0): SignedLink {
  const master = generateSigningKeyPair("classic");
  const chain: SignedLink[] = [];
  return append(chain, "user", id, { type: "init", masterKey: pub(master), userKey: { kem: "x25519", publicKey: SHARED_USER_KEY.publicKey }, assertion: assertionFor(id, 1, master, { at }) }, [signer(master)]);
}

/** A user `recovery_reset` (new Master Identity Key, generation + 1), with the assertion `a` (default: a valid one). */
export function userReset(u: TestUser, o: { assertion?: IdpAssertion | null; at?: number; master?: SigningKeyPair } = {}): { link: SignedLink; master: SigningKeyPair; chain: SignedLink[] } {
  const master = o.master ?? generateSigningKeyPair("classic");
  const prev = linkRef(u.chain[u.chain.length - 1]!, "user");
  const chain: SignedLink[] = [];
  const a = o.assertion === undefined ? assertionFor(u.id, prev.chainGen + 1, master, { at: o.at ?? T0 }) : o.assertion;
  const link = append(chain, "user", u.id, { type: "recovery_reset", masterKey: pub(master), userKey: kemPub(u.userKey), replaces: prev, ...(a ? { assertion: a } : {}) }, [signer(master)], { chainGen: prev.chainGen + 1, seq: 1, prevHash: null });
  return { link, master, chain };
}

export const parse = (chain: SigchainName, l: SignedLink) => {
  const r = linkRef(l, chain);
  return { chainGen: r.chainGen, seq: r.seq, hash: new Uint8Array(r.hash) as Bytes };
};
/** A memory log whose batches apply the same admission policy as `newWitness` (the install's `idpKeys`). */
export class TestKtLog extends MemoryKtLog {
  override publish(entities: { chain: SigchainName; entity: string }[], now: number, o: KtBatchOptions = {}): KtBatchResult {
    return super.publish(entities, now, { admission: { idpKeys }, ...o });
  }
}
export const newLog = (logId: string, key = logId.startsWith("org:") ? ORG_LOG_KEY : LOG_KEY) => new TestKtLog(logId, signer(key), parse);

/**
 * A log plus the script of what was done to it, so a lying server can fork it: `fork()` replays the same operations
 * on a fresh log (same key, same timestamps: the same roots and STHs), which then diverges.
 */
export class ScriptedLog {
  readonly log: MemoryKtLog;
  private readonly ops: ((l: MemoryKtLog) => void)[] = [];
  constructor(readonly logId: string) {
    this.log = newLog(logId);
  }
  do(op: (l: MemoryKtLog) => void): this {
    this.ops.push(op);
    op(this.log);
    return this;
  }
  setLinks(chain: SigchainName, entity: string, chainGen: number, links: SignedLink[]): this {
    const copy = [...links];
    return this.do((l) => l.setLinks(chain, entity, chainGen, copy));
  }
  publish(entities: { chain: SigchainName; entity: string }[], at: number, o: KtBatchOptions = {}): this {
    return this.do((l) => void l.publish(entities, at, o));
  }
  fork(): ScriptedLog {
    const f = new ScriptedLog(this.logId);
    for (const op of this.ops) f.do(op);
    return f;
  }
}

/**
 * Publishes an epoch with exactly `updates` (any entries, correct proofs) and signs an STH over it: a lying server.
 * `sthMapRoot` signs another map root than the leaf's (attack (d)).
 */
export function forgeEpoch(log: MemoryKtLog, updates: { chain: SigchainName; entity: string; next: MapEntry }[], ts: number, o: { mapRoot?: Uint8Array; sthMapRoot?: Uint8Array } = {}): void {
  const index = log.state()?.treeSize ?? 0;
  updates.forEach((u, ord) => {
    const old = log.entry(u.chain, u.entity);
    const { proof } = smtPut(log.smt, mapKey(u.chain, u.entity), mapEntryHash(u.next));
    log.putEntry(u.chain, u.entity, u.next);
    const stored: KtStoredUpdate = { chain: u.chain, entity: u.entity, old, next: u.next, proof: encodeSmtProof(proof) };
    log.putUpdate(index, ord, stored);
  });
  const mapRoot = o.mapRoot ?? smtStoredRoot(log.smt);
  for (const n of merkleAppend(index, ktLeafHash({ index, mapRoot: new Uint8Array(mapRoot), timestamp: ts }), log.logNode)) log.putLogNode(n.level, n.index, n.hash);
  log.putEpoch({ index, mapRoot: new Uint8Array(mapRoot), timestamp: ts });
  const treeSize = index + 1;
  const logRoot = merkleRoot(treeSize, log.logNode);
  const sth = signSth({ logId: log.logId, treeSize, logRoot, mapRoot: o.sthMapRoot ?? mapRoot, timestamp: ts }, log.signingKey());
  log.setState({ logId: log.logId, treeSize, logRoot, mapRoot: new Uint8Array(mapRoot), timestamp: ts, sth });
}

/**
 * A lying server's epoch moving `entity` to `link` (the batch's own check bypassed: what the witness must refuse by
 * itself). The log's chain source must hold the link (`setLinks`), so the submission carries it.
 */
export function forgeStep(log: MemoryKtLog, chain: SigchainName, entity: string, link: SignedLink, ts: number, genTs?: number): void {
  const old = log.entry(chain, entity);
  const r = linkRef(link, chain);
  const genTimestamp = genTs ?? (old && old.chainGen === r.chainGen ? old.genTimestamp : ts);
  forgeEpoch(log, [{ chain, entity, next: { chainGen: r.chainGen, latestSeq: r.seq, latestSigchainHash: new Uint8Array(r.hash) as Bytes, entryTimestamp: ts, genTimestamp } }], ts);
}

export const entryOf = (l: SignedLink, chain: SigchainName, ts: number, genTs = ts): MapEntry => {
  const r = linkRef(l, chain);
  return { chainGen: r.chainGen, latestSeq: r.seq, latestSigchainHash: new Uint8Array(r.hash) as Bytes, entryTimestamp: ts, genTimestamp: genTs };
};

/** An independent witness over its own (memory) storage, with a controllable clock. */
export function newWitness(o: Partial<ReferenceWitnessOptions> & { clock?: { now: number } } = {}) {
  const clock = o.clock ?? { now: T0 };
  const storage = memoryWitnessStorage();
  const witness = createReferenceWitness({ storage, now: () => clock.now, idpKeys, ...o });
  return { witness, storage, clock };
}

/** Relays a log's pending epochs to a witness (what `kt.submit` does), returning the witness's STH. */
export async function relay(log: MemoryKtLog, witness: KeyTransparencyWitness) {
  const h = await witness.highest(log.logId);
  const sub = log.submission(h?.treeSize ?? 0);
  return sub ? witness.submit(sub) : h;
}

export { memberKey, signingKeyId };
