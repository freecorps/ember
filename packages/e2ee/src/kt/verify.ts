/**
 * Verifying a sigchain WITH Key Transparency (docs/design/e2ee.md §10, item 2), first contact included. On top of
 * `verifyUserSigchain` / `verifyOrgSigchain` (every signature, the pin's anti-rollback / anti-fork), a head is
 * trusted only when, in this order:
 *
 * 1. the STH is signed by the log's key (the one pinned for the log, else the witness's, else, first contact without
 *    a witness, trust on first use);
 * 2. the WITNESS vouches for it (`KeyTransparencyWitness.highest`): an STH smaller than `witness.highestSth` is
 *    `KtSupersededKeyError { sth }` (first contact too, even if internally consistent); the same size must be the
 *    same statement (`KtSplitViewDetected { equivocation }`); a larger one means the witness has not admitted it:
 *    stale, a FAILED comparison, fail-closed in every mode (`KtWitnessRequired { stale }`). A witness that does not
 *    answer: `strict` fails closed (`KtWitnessRequired { unavailable }`); `tofu-alert` degrades to
 *    `ktStatus: "unverified-offline"`, only for a chain already pinned whose root did not change (no first contact,
 *    no reset, no `upgrade_pq` since the pin), never in a conflict, and never for an org whose policy (pinned or
 *    verified) is `strict`: the STRICTEST of the caller's mode, the pinned policy and the verified one decides. A
 *    witness that answers but never admitted the log is not "offline": it is a failed comparison (`stale`), in every
 *    mode (the log was hidden from it, or never relayed: exactly the split view a witness exists to catch);
 * 3. it is consistent with the log pin (the last STH this client accepted for the log): never smaller
 *    (`KtSupersededKeyError { sth }`), the same statement at the same size, a valid consistency proof otherwise
 *    (`KtSplitViewDetected { consistency }`);
 * 4. its `mapRoot` is leaf `treeSize - 1` of its `logRoot` (inclusion proof; `KtUnauthenticatedHeadError
 *    { map-root }` otherwise: no older map root can be passed off as the current one);
 * 5. the entity's map proof under that `mapRoot` gives the entry `(chainGen, latestSeq, latestSigchainHash)`, and the
 *    served chain, verified, ends EXACTLY there: an older head or generation is `KtSupersededKeyError` (`head`,
 *    `generation`); links beyond the entry are not trusted yet (they are left out of the verification and counted in
 *    `pendingLinks`, until the next batch maps them); a generation or entity the map does not hold yet is
 *    `KtSupersededKeyError { pending }`;
 * 6. with `idpKeys`, a user generation's first link carries an IdP assertion bound to it, and its `exp` is at least
 *    the generation's `genTimestamp` (the time the log took it, never this client's clock): `ktAssertionRefusal`,
 *    the rule the component and the witness apply too.
 *
 * ## Cosigned heads (#195)
 * With `cosigners` (witnesses' public keys the client pinned, by id), the bundle's `cosigs` (what the relay collected,
 * `kt.proof`) count as those witnesses' word on THIS STH: `cosigThreshold` distinct pinned witnesses, each cosignature
 * over exactly the STH served and at most `cosigMaxAgeMs` old, make step 2 `verified` without reaching any witness. Fewer
 * (none bundled, too old, not by a pinned key; a threshold above the pinned cosigners) fall back to `witness`, as
 * without them; with no `witness` either, the
 * head is not vouched for: `strict` fails closed (`KtWitnessRequired { unavailable }`), `tofu-alert` degrades as for
 * an unreachable witness. So `strict` takes either a witness or pinned cosigners.
 *
 * ## Freshness
 * There is no heartbeat: a log publishes an STH only when something changed, so a "verified" head is the latest the
 * witness admitted, which may be old. `KtResult.timestamp` is that STH's time; a caller that needs a bound applies its
 * own (for example, to re-verify before trusting a head older than a day). For PR 5's provenance: fetch the content
 * (an envelope) FIRST, then verify the chain and use that `KtResult` (a head verified before the content was read
 * says nothing about links appended since).
 *
 * ## Without a witness (`tofu-alert` only; `strict` is `KtWitnessRequired { none }`)
 * What it PROTECTS: rollback and equivocation against what this client saw before (the log pin: consistency, never a
 * smaller tree; the sigchain pin: never a lower `(chainGen, seq)`, no other hash at the pinned position), a superseded
 * head under the STH served (the map proof), an old map root passed as the current one (the last leaf). What it does
 * NOT: a split view on first contact (the server can show this client a whole log of its own), nor a split view
 * between two clients that never compare. So a root key this client has never confirmed is never taken silently:
 * first contact needs `acceptRootKeyId` (the fingerprint the user compared, QR/SAS), and a reset still needs the
 * sigchain's `acceptReset`. Gossip (`compareGossip`) narrows the second gap; only a witness closes them.
 *
 * ## Provenance (for PR 5's `legacy_import`)
 * `ktCovers(result, link)` says whether a verified, WITNESSED head covers a given link of the chain: what a client
 * checks before classifying content as written by a member on the strength of a `legacy_import` event (the event
 * must be under a head the witness confirmed, so a recent one waits for the next batch, never skipped).
 */
import { constantTimeEqual, type Bytes } from "../crypto/bytes.ts";
import { invalidInput, isOwnErrorCode, ktSplitView, ktSuperseded, ktUnauthenticated, ktWitness } from "../errors.ts";
import {
  parseSigchainLink,
  verifyOrgSigchain,
  verifyUserSigchain,
  type ChainRef,
  type SigchainName,
  type SignedLink,
  type UserEvent,
  type VerificationMode,
  type VerifiedOrgChain,
  type VerifiedUserChain,
  type VerifyOrgOptions,
  type VerifyUserOptions,
} from "../sigchain.ts";
import { ktAssertionRefusal, type KtProofBundle } from "./core.ts";
import { verifyMerkleConsistency, verifyMerkleInclusion } from "./merkle.ts";
import { decodeSmtProof, isMapEntry, mapKey, verifySmtEntry, type MapEntry } from "./smt.ts";
import { copySth, isSignedSth, KT_COSIG_MAX_AGE_MS, ktLeafHash, sameKey, sameSth, verifySthSignature, verifyWitnessCosig, type IdpKeys, type KtLogPin, type SignedSth } from "./sth.ts";
import type { SignatureKey } from "../codec.ts";
import type { KeyTransparencyWitness } from "./witness.ts";

/** How far the witness vouched for the head: `verified`; `unverified-offline` (tofu-alert, witness unreachable); `no-witness`. */
export type KtStatus = "verified" | "unverified-offline" | "no-witness";

export type KtVerifyOptions = {
  /** What the server served for this entity (`kt.proof`). */
  bundle: KtProofBundle;
  /** The log the entity must be in (`org:<orgId>`, `users`, `users:<userId>`): from the caller's context, never the server's. */
  logId: string;
  /** The last STH this client accepted for the log (persist the returned `ktPin`). */
  ktPin?: KtLogPin;
  /** The independent witness (required in `strict`). */
  witness?: KeyTransparencyWitness;
  /** Fail-closed (`strict`) or controlled degradation (`tofu-alert`). */
  verificationMode: VerificationMode;
  /** Check user generations' IdP assertions (historical rule: `genTimestamp ≤ exp`). */
  idpKeys?: IdpKeys;
  /**
   * Whether a user's `init` must carry an assertion (default: the install's policy default, true with `idpKeys`): the
   * install's `kt.requireInitAssertion`, the same rule as the witness's (`ktAssertionRefusal`).
   */
  requireInitAssertion?: boolean;
  /**
   * The install's `kt.legacyUntil`: a generation the log took at `genTimestamp ≤ legacyUntil` is checked without its
   * assertion (links appended before Key Transparency carry none). LOOSER than the witness (N2 of the third review),
   * which takes the legacy rule only for an entity's FIRST map entry and only while its own clock is within
   * `KT_LEGACY_GRACE_MS` of `legacyUntil`: the client sees only the latest entry, so it cannot tell a first entry from a
   * later generation, and `genTimestamp` is the server's. With a witness (always in `strict`) the witness's check
   * already held for the head it confirms; without one (`tofu-alert`), only this one does.
   */
  legacyUntil?: number;
  /**
   * Without a witness, first contact needs the root key the user confirmed out of band (its fingerprint, the
   * generation's `rootKeyId`), else `KtWitnessRequired { confirm }`.
   */
  acceptRootKeyId?: Uint8Array;
  /** Witnesses whose cosignatures of the bundle's STH (`bundle.cosigs`) vouch for it (see "Cosigned heads"). */
  cosigners?: ReadonlyArray<{ id: string; key: SignatureKey }>;
  /** How many distinct `cosigners` must have cosigned (default 1): distinct ids and distinct keys (one key pinned under two ids counts once). */
  cosigThreshold?: number;
  /** The oldest cosignature taken (default `KT_COSIG_MAX_AGE_MS`), by `now` (default `Date.now()`). */
  cosigMaxAgeMs?: number;
  now?: number;
};

export type KtResult = {
  ktStatus: KtStatus;
  /** The STH the head was verified under, and the log pin to persist. */
  sth: SignedSth;
  ktPin: KtLogPin;
  /** The map's entry for the entity (the head trusted). */
  entry: MapEntry;
  /** Links served beyond the entry: not verified nor trusted until the next batch maps them. */
  pendingLinks: number;
  /** When the log published the STH the head was verified under (`sth.timestamp`): apply your own age bound. */
  timestamp: number;
};

/**
 * Whether `policy` may be `strict` with this witness configuration (`KtWitnessRequired { none }` otherwise): a witness,
 * or pinned cosigners (`cosigners`, see "Cosigned heads").
 */
export function assertWitnessForMode(mode: VerificationMode, witness: KeyTransparencyWitness | undefined, cosigners?: KtVerifyOptions["cosigners"]): void {
  if (mode !== "strict" && mode !== "tofu-alert") throw invalidInput("mode", "type");
  if (mode === "strict" && witness === undefined && !(Array.isArray(cosigners) && cosigners.length > 0)) throw ktWitness("none");
}

/** Whether `cosigThreshold` distinct pinned `cosigners` (distinct ids AND keys) cosigned exactly `sth`, recently enough. */
function cosigned(sth: SignedSth, o: KtVerifyOptions): boolean {
  const signers = o.cosigners;
  if (!Array.isArray(signers) || signers.length === 0) return false;
  const threshold = o.cosigThreshold ?? 1;
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw invalidInput("witness", "range");
  // More than the pinned cosigners can give: not vouched for (the witness, else the fail-closed path), never an error.
  if (threshold > signers.length) return false;
  const cosigs = o.bundle.cosigs;
  if (!Array.isArray(cosigs)) return false;
  const now = o.now ?? Date.now();
  const maxAgeMs = o.cosigMaxAgeMs ?? KT_COSIG_MAX_AGE_MS;
  // Each witness id, and each pinned KEY, counts once: one key holder pinned under two ids never vouches twice. The
  // votes are the largest set of verified (id, key) pairs with distinct ids and distinct keys (a maximum bipartite
  // matching, so the order of `cosigners` never matters).
  const ids: string[] = [];
  const keys: SignatureKey[] = [];
  const edges: number[][] = [];
  for (const s of signers) {
    if (!cosigs.some((c) => verifyWitnessCosig(sth, c, s.key, { witnessId: s.id, now, maxAgeMs }))) continue;
    let i = ids.indexOf(s.id);
    if (i < 0) i = ids.push(s.id) - 1;
    let k = keys.findIndex((x) => sameKey(x, s.key));
    if (k < 0) k = keys.push(s.key) - 1;
    (edges[i] ??= []).push(k);
  }
  const keyOwner: number[] = [];
  const augment = (i: number, tried: Set<number>): boolean => {
    for (const k of edges[i] ?? []) {
      if (tried.has(k)) continue;
      tried.add(k);
      if (keyOwner[k] === undefined || augment(keyOwner[k]!, tried)) {
        keyOwner[k] = i;
        return true;
      }
    }
    return false;
  };
  let votes = 0;
  for (let i = 0; i < ids.length && votes < threshold; i++) if (augment(i, new Set())) votes++;
  return votes >= threshold;
}

type Checked = { sth: SignedSth; status: KtStatus; entry: MapEntry };

/** Steps 1–5 of the module comment that do not need the chain: the STH, the witness, the pin, the leaf, the map. */
async function checkBundle(chain: SigchainName, entity: string, o: KtVerifyOptions, offlineAllowed: () => boolean): Promise<Checked & { offline: boolean }> {
  assertWitnessForMode(o.verificationMode, o.witness, o.cosigners);
  const b = o.bundle;
  if (typeof b !== "object" || b === null || !isSignedSth(b.sth) || b.sth.logId !== o.logId) throw invalidInput("bundle", "format");
  const sth = copySth(b.sth);
  if (!verifySthSignature(sth)) throw ktUnauthenticated("signature");
  const pin = o.ktPin;
  if (pin !== undefined && (pin.logId !== o.logId || !isSignedSth(pin.sth))) throw invalidInput("pin", "mismatch");
  if (pin && !sameKey(pin.sth.logKey, sth.logKey)) throw ktSplitView("log-key");

  // 2. The witness, before anything is trusted: its cosignatures (pinned keys), else its answer.
  let status: KtStatus = "no-witness";
  let offline = false;
  const vouchers = Array.isArray(o.cosigners) && o.cosigners.length > 0;
  if (vouchers && cosigned(sth, o)) status = "verified";
  else if (vouchers && !o.witness) {
    // Pinned cosigners but none vouched (absent, too old) and no witness to ask: not "no-witness", unvouched.
    if (o.verificationMode === "strict") throw ktWitness("unavailable");
    offline = true;
    status = "unverified-offline";
  } else if (o.witness) {
    let highest: SignedSth | null | undefined;
    try {
      highest = await o.witness.highest(o.logId);
    } catch (x) {
      // Unreachable (any failure of the transport). A conflict the witness reports is never "offline", nor are
      // witnesses that answered without vouching for any head (`quorumWitness`: `KtWitnessRequired { stale }`), nor an
      // answer that fails authentication (a pinned witness's head without its valid cosignature, `{ cosig }`).
      if (
        isOwnErrorCode(x, "KtSplitViewDetected") ||
        isOwnErrorCode(x, "KtUnauthenticatedHeadError") ||
        (isOwnErrorCode(x, "KtWitnessRequired") && (x as { data?: { reason?: string } }).data?.reason === "stale")
      )
        throw x;
      highest = undefined;
    }
    if (highest === undefined) {
      if (o.verificationMode === "strict") throw ktWitness("unavailable");
      offline = true;
      status = "unverified-offline";
    } else if (highest === null || !isSignedSth(highest) || highest.logId !== o.logId) {
      // The witness never admitted this log: a failed comparison.
      throw ktWitness("stale");
    } else {
      if (!verifySthSignature(highest)) throw ktWitness("stale");
      if (!sameKey(highest.logKey, sth.logKey)) throw ktSplitView("log-key");
      if (sth.treeSize < highest.treeSize) throw ktSuperseded("sth");
      if (sth.treeSize > highest.treeSize) throw ktWitness("stale");
      if (!sameSth(sth, highest)) throw ktSplitView("equivocation");
      status = "verified";
    }
  }

  // 3. The log pin: never smaller, the same statement at the same size, consistent otherwise.
  if (pin) {
    if (sth.treeSize < pin.sth.treeSize) throw ktSuperseded("sth");
    if (sth.treeSize === pin.sth.treeSize) {
      if (!sameSth(sth, pin.sth)) throw ktSplitView("equivocation");
    } else if (!Array.isArray(b.consistency) || !verifyMerkleConsistency(pin.sth.treeSize, sth.treeSize, pin.sth.logRoot, sth.logRoot, b.consistency)) throw ktSplitView("consistency");
  }

  // 4. The map root is the LAST leaf of the log.
  const leaf = b.leaf;
  if (typeof leaf !== "object" || leaf === null || leaf.index !== sth.treeSize - 1 || !(leaf.mapRoot instanceof Uint8Array) || !constantTimeEqual(leaf.mapRoot, sth.mapRoot) || leaf.timestamp !== sth.timestamp) throw ktUnauthenticated("map-root");
  if (!Array.isArray(b.inclusion) || !verifyMerkleInclusion(ktLeafHash(leaf), leaf.index, sth.treeSize, b.inclusion, sth.logRoot)) throw ktUnauthenticated("map-root");

  // 5. The entity's entry under that map root.
  const key = mapKey(chain, entity);
  let proof;
  try {
    proof = decodeSmtProof(b.mapProof);
  } catch {
    throw ktUnauthenticated("proof");
  }
  const entry = b.entry;
  if (entry !== null && !isMapEntry(entry)) throw ktUnauthenticated("proof");
  if (!verifySmtEntry(sth.mapRoot, key, proof, entry)) throw ktUnauthenticated("proof");
  if (entry === null) throw ktSuperseded("pending");
  if (offline && !offlineAllowed()) throw ktWitness("unavailable");
  return { sth, status, entry, offline };
}

/** The links of the map's generation up to the entry (the rest are pending), or the superseded/pending refusal. */
function linksUpToEntry(chain: SigchainName, links: readonly SignedLink[], entry: MapEntry): { links: SignedLink[]; pending: number } {
  if (!Array.isArray(links) || links.length === 0) throw ktSuperseded("head");
  const gen = parseSigchainLink(links[0]!, chain).chainGen;
  if (gen < entry.chainGen) throw ktSuperseded("generation");
  if (gen > entry.chainGen) throw ktSuperseded("pending");
  if (links.length < entry.latestSeq) throw ktSuperseded("head");
  return { links: links.slice(0, entry.latestSeq), pending: links.length - entry.latestSeq };
}

/** The verified chain ends exactly at the entry. */
function assertAtEntry(state: { chainGen: number; seq: number; head: Bytes }, entry: MapEntry): void {
  if (state.chainGen !== entry.chainGen || state.seq !== entry.latestSeq) throw ktSuperseded("head");
  if (!constantTimeEqual(state.head, entry.latestSigchainHash)) throw ktSplitView("fork");
}

/** The links' hash chain (format and linkage only) ends at the entry. */
function assertHashChain(chain: SigchainName, links: readonly SignedLink[], entry: MapEntry): void {
  const parsed = links.map((l) => parseSigchainLink(l, chain));
  parsed.forEach((p, i) => {
    const prev = parsed[i - 1];
    if (p.chainGen !== entry.chainGen || p.seq !== i + 1 || (prev ? p.prevHash === null || !constantTimeEqual(p.prevHash, prev.hash) : p.prevHash !== null)) throw ktUnauthenticated("links");
  });
  const last = parsed[parsed.length - 1]!;
  if (last.seq !== entry.latestSeq || !constantTimeEqual(last.hash, entry.latestSigchainHash)) throw ktSplitView("fork");
}

const hadPin = (o: { pin?: unknown }) => o.pin !== undefined;

/** Verifies a user's sigchain with Key Transparency (see the module comment). */
export async function verifyUserWithKt(links: readonly SignedLink[], options: VerifyUserOptions, kt: KtVerifyOptions): Promise<VerifiedUserChain & KtResult> {
  const entity = options.userId;
  const offlineAllowed = () => hadPin(options) && !rootChanged("user", links, options.pin?.chainGen, options.pin?.lastSeq);
  const c = await checkBundle("user", entity, kt, offlineAllowed);
  const { links: upTo, pending } = linksUpToEntry("user", links, c.entry);
  // The stricter of the two modes decides what accepting a new generation takes. A witness-confirmed map that skipped
  // generations after the pin (a reset whose predecessor was blocked, never admitted) is a reset seen as on first
  // contact: no pin to extend, `acceptReset` naming the new generation still required.
  const skipped = c.status === "verified" && options.pin !== undefined && c.entry.chainGen > options.pin.chainGen + 1;
  const base = skipped ? withoutPin(options) : options;
  const v = verifyUserSigchain(upTo, kt.verificationMode === "strict" ? { ...base, verificationMode: "strict" } : base);
  assertAtEntry(v.state, c.entry);
  if (kt.idpKeys) {
    const first = parseSigchainLink(upTo[0]!, "user").event as UserEvent;
    if (first.type !== "init" && first.type !== "recovery_reset") throw ktUnauthenticated("links");
    // The historical rule: the assertion was valid when the log took the generation (`genTimestamp`).
    const policy = { idpKeys: kt.idpKeys, ...(kt.requireInitAssertion !== undefined ? { requireInitAssertion: kt.requireInitAssertion } : {}), ...(kt.legacyUntil !== undefined ? { legacyUntil: kt.legacyUntil } : {}) };
    const refusal = ktAssertionRefusal(first, { entity, chainGen: c.entry.chainGen }, policy, c.entry.genTimestamp, true);
    if (refusal) throw ktUnauthenticated(refusal);
  }
  confirmWithoutWitness(c, v.firstContact, v.state.rootKeyId, kt);
  return { ...v, ...result(c, kt, pending) };
}

/**
 * Verifies an org's sigchain with Key Transparency (see the module comment). A verified policy in `strict` with no
 * witness is `KtWitnessRequired { none }` (a `strict` org needs one).
 */
export async function verifyOrgWithKt(links: readonly SignedLink[], options: VerifyOrgOptions, kt: KtVerifyOptions): Promise<VerifiedOrgChain & KtResult> {
  const entity = options.orgId;
  const offlineAllowed = () => hadPin(options) && !rootChanged("org", links, options.pin?.chainGen, options.pin?.lastSeq);
  const c = await checkBundle("org", entity, kt, offlineAllowed);
  const { links: upTo, pending } = linksUpToEntry("org", links, c.entry);
  // Under a `strict` caller, a reset is taken only out of band (whatever the org's own policy says).
  const strictCaller = kt.verificationMode === "strict";
  const opts: VerifyOrgOptions = strictCaller && options.acceptReset && options.acceptReset.verifiedBy !== "out-of-band" ? withoutAcceptReset(options) : options;
  const v = verifyOrgSigchain(upTo, opts);
  // A chain withheld behind a policy change stops before the entry: its verified prefix is still bound to the map's
  // head by the hash chain of the links up to it (each `prevHash` the previous link's hash, the last one the entry's).
  if (v.withheldFrom === undefined) assertAtEntry(v.state, c.entry);
  else assertHashChain("org", upTo, c.entry);
  // The strictest of the caller's mode, the pinned policy and the verified one: a `strict` org needs a witness, and
  // never degrades to `unverified-offline` (the witness is unreachable: fail closed).
  const strict = strictCaller || options.pin?.pinnedPolicy?.verificationMode === "strict" || v.effectivePolicy.verificationMode === "strict" || v.state.policy.verificationMode === "strict";
  assertWitnessForMode(strict ? "strict" : "tofu-alert", kt.witness, kt.cosigners);
  if (c.offline && strict) throw ktWitness("unavailable");
  confirmWithoutWitness(c, v.firstContact, v.state.rootKeyId, kt);
  return { ...v, ...result(c, kt, pending) };
}

function withoutPin(o: VerifyUserOptions): VerifyUserOptions {
  const { pin: _drop, ...rest } = o;
  return rest;
}

function withoutAcceptReset(o: VerifyOrgOptions): VerifyOrgOptions {
  const { acceptReset: _drop, ...rest } = o;
  return rest;
}

/** Generic entry point: `chain` picks the verifier. */
export function verifyWithKt(input: { chain: "user"; links: readonly SignedLink[]; options: VerifyUserOptions; kt: KtVerifyOptions }): Promise<VerifiedUserChain & KtResult>;
export function verifyWithKt(input: { chain: "org"; links: readonly SignedLink[]; options: VerifyOrgOptions; kt: KtVerifyOptions }): Promise<VerifiedOrgChain & KtResult>;
export function verifyWithKt(input: { chain: SigchainName; links: readonly SignedLink[]; options: VerifyUserOptions | VerifyOrgOptions; kt: KtVerifyOptions }): Promise<(VerifiedUserChain | VerifiedOrgChain) & KtResult> {
  return input.chain === "user" ? verifyUserWithKt(input.links, input.options as VerifyUserOptions, input.kt) : verifyOrgWithKt(input.links, input.options as VerifyOrgOptions, input.kt);
}

/** Without a witness, a root key never confirmed is not taken silently (first contact). */
function confirmWithoutWitness(c: Checked, firstContact: boolean, rootKeyId: Bytes, kt: KtVerifyOptions): void {
  if (c.status !== "no-witness" || !firstContact) return;
  const a = kt.acceptRootKeyId;
  if (!(a instanceof Uint8Array && a.length === rootKeyId.length && constantTimeEqual(a, rootKeyId))) throw ktWitness("confirm");
}

/** Whether the served links change the root since the pin (another generation, or an `upgrade_pq` after it). */
function rootChanged(chain: SigchainName, links: readonly SignedLink[], pinGen: number | undefined, pinSeq: number | undefined): boolean {
  try {
    if (!Array.isArray(links) || links.length === 0) return true;
    const parsed = links.map((l) => parseSigchainLink(l, chain));
    if (parsed[0]!.chainGen !== pinGen) return true;
    // Called only with a pin (`offlineAllowed` checks `hadPin`), so `pinSeq` is defined here.
    return parsed.some((p) => p.seq > (pinSeq ?? 0) && p.event.type === "upgrade_pq");
  } catch {
    return true;
  }
}

function result(c: Checked, kt: KtVerifyOptions, pending: number): KtResult {
  // Offline, the pin does not move: the STH was not compared, so it is not one to compare later ones against.
  const ktPin: KtLogPin = c.status === "unverified-offline" && kt.ktPin ? kt.ktPin : { logId: kt.logId, sth: c.sth };
  return { ktStatus: c.status, sth: c.sth, ktPin, entry: c.entry, pendingLinks: pending, timestamp: c.sth.timestamp };
}

/**
 * Whether a head verified with Key Transparency AND confirmed by the witness covers `link` (the same generation, at or
 * before the head): the provenance check before trusting a chain event (a `legacy_import`) as current. `false` for
 * `unverified-offline` / `no-witness`, and for a link the map does not hold yet (it waits for the next batch).
 */
export function ktCovers(verified: Pick<KtResult, "ktStatus" | "entry">, link: Pick<ChainRef, "chainGen" | "seq">): boolean {
  return verified.ktStatus === "verified" && verified.entry.chainGen === link.chainGen && Number.isSafeInteger(link.seq) && link.seq >= 1 && link.seq <= verified.entry.latestSeq;
}
