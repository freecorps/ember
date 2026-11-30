/**
 * Sigchains (docs/design/e2ee.md §5.3): the user's (`user_sigchain`, signed by the Master Identity Key) and the org's
 * (`org_sigchain`, signed by an admin valid in the chain itself). Client-side: the server stores and serves links
 * and checks their format and numbering (`parseSigchainLink`), but only this verifier decides what is authentic.
 *
 * ## Link format (v1)
 * A link is `{ body, sigs }`. `body` is the canonical encoding (`codec.ts`) of
 * `"ember-e2ee:v1:sigchain-link" ‖ chain ‖ entity ‖ chainGen ‖ seq ‖ prevHash? ‖ time ‖ type ‖ signers ‖ payload`,
 * where `payload` is the canonical encoding of the event's fields under the schema of its `type`, and `signers` is
 * the ordered list of `(suite, keyId)` that sign it; `sigs[i]` is the signature of `signers[i]` over `body` with the
 * context `"ember-e2ee:v1:sigchain:<chain>"` (`sign` in `crypto/ed25519.ts`: Ed25519, or Ed25519 + ML-DSA-65 with
 * both required, under its own domain label and the signer's public key). `keyId = SHA-256(encode("ember-e2ee:v1:
 * key-id", suite ‖ publicKey))`. The link hash is `SHA-256("ember-e2ee:v1:sigchain:link-hash" ‖ 0x00 ‖ body)`: the
 * signed content, not the signatures (a hybrid signature is randomized; the same link must have one hash, which is
 * what a pin, a fork check and the Key Transparency map of PR 9 compare).
 *
 * Numbering: a chain has generations (`chainGen ≥ 1`); in each, `seq` starts at 1 with `prevHash` absent and every
 * next link has `seq + 1` and `prevHash` = the previous link's hash. Generation 1 starts with `init` (user) or
 * `org_init` (org); a later generation starts with `recovery_reset`, which names the head it replaces (`replaces`).
 *
 * ## Verification
 * `verifyUserSigchain` / `verifyOrgSigchain` take every link of the latest generation (seq 1..head) and the local pin:
 * - numbering and hash-chain; every signature; every signer authorized for its event (the user's chain: the current
 *   Master Identity Key, plus the new device's key for `add_device`; the org's: the root key or an admin's Master
 *   Identity Key, both keys for `org_init`); event rules (no duplicate device, versions that only grow, epochs + 1,
 *   no removing the last admin...); the suite the signed policy demands (`pq-hybrid`: hybrid signatures and X-Wing
 *   keys only);
 * - against the pin `(entity, chainGen, lastSeq, lastHash, rootKeyId, pinnedPolicy)`: an older generation, a head
 *   before `lastSeq` (`rollback`), another hash at `(chainGen, lastSeq)` (`fork`), a link after `lastSeq` whose
 *   `prevHash` is not `lastHash` (`not-extending`) are refused. A newer generation (`recovery_reset`) is never taken
 *   silently: `E2eeSigchainReset` unless the caller passes `acceptReset` naming that generation and its root key,
 *   with `verifiedBy: "out-of-band"` when the mode is `strict`;
 * - the org's policy: `enabled: false` only from a signed `set_policy`; a weakening change (E2EE off, `pq-hybrid` →
 *   `classic`, `strict` → `tofu-alert`, `adminRecovery` turned on, fewer modules encrypted, a new recovery key) is
 *   `status: "policyChanged"` and the pinned (stricter) policy stays in force (`effectivePolicy`) until the user
 *   confirms that exact change (`acceptPolicyChange: { chainGen, seq, hash }` of its link: the hash covers every
 *   signed field, so a confirmation never carries over to another link at the same position). While a `pq-hybrid` →
 *   `classic` change waits, the links after the pin must still meet `pq-hybrid`: the first one that does not is
 *   withheld with everything after it (`withheldFrom`), so no classic key enters the state before the user agrees.
 *   Only the confirmation of the LAST `set_policy` served (the one the final check compares) lifts that floor: a
 *   confirmed earlier change, or one that weakens nothing, keeps it for every link after it.
 *   The pin returned with `policyChanged` must be persisted like any other (it keeps the pinned policy and records
 *   the head seen, so another link served later at that position is a `fork`).
 *
 * ## One set of org rules, client and server
 * `checkOrgLink` is the rule book of an ordinary org link over an `OrgRulesView`: the verifier runs it on its replay,
 * `e2eeComponent` on every `org.append` over its rows, so over equivalent states the server refuses what this verifier
 * refuses by those rules. `checkResetShape` and `resetQuorum` do the same for an org reset. That is parity of the
 * shared rules, not of every verdict (an accepted append never replaces this verification): a reset the install's
 * `orgResetWithoutQuorum` valve stores after its window still needs `acceptReset` here (and is refused against
 * `previous`), and a link signed after a `pq-hybrid` → `classic` policy is withheld here until `acceptPolicyChange`. A user removed by `remove_member` is re-added as
 * a member (`add_member_key`) before `add_admin` (refused while removed); an admin removed by `remove_admin` only is
 * re-added directly.
 *
 * ## Generations
 * A new generation is never taken silently, not even on first contact: a chain whose latest generation is above 1
 * needs `acceptReset` naming it (the result shows `chainGen` and `replaces`, the head it replaced, for the alert).
 * With a pin, only `pin.chainGen + 1` is accepted, and `replaces` must extend the pin: an org reset either names the
 * pinned head exactly or comes with the previous generation (`previous`, verified against the same pin), whose
 * admins then vote (strict majority). `replaces` is mandatory in every `recovery_reset`.
 */
import { codecGuard, decode, decodeLabeled, encode, encodeLabeled, HASH_LENGTH, idFits, KEM_NAMES, MAX_ID_BYTES, signatureLength, SUITES, type Fields, type KemKey, type KemName, type Kind, type SignatureKey } from "./codec.ts";
import { concat, constantTimeEqual, fromHex, hex, utf8, type Bytes } from "./crypto/bytes.ts";
import { sign, signingPublicKey, verify, type SignatureSuite } from "./crypto/ed25519.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { fail, invalidInput, isOwnErrorCode, sigchainInvalid, type E2eeSigchainName, type E2eeSigchainReason } from "./errors.ts";

export type { KemKey, KemName, SignatureKey };
export type SigchainName = E2eeSigchainName;
export type VerificationMode = "tofu-alert" | "strict";

// ----------------------------------------------------------------------------------------------- events

/** An identity provider's assertion bound to a root key (verified by the Key Transparency witness, PR 9). */
export type IdpAssertion = { issuer: string; jti: string; exp: number; token: Uint8Array };
/** A head of a chain: what a `recovery_reset` replaces, what a pin records. */
export type ChainRef = { chainGen: number; seq: number; hash: Uint8Array };

export type UserEvent =
  | { type: "init"; masterKey: SignatureKey; userKey: KemKey; assertion?: IdpAssertion }
  | { type: "add_device"; deviceId: string; signingKey: SignatureKey; encKey?: KemKey; name?: string }
  | { type: "revoke_device"; deviceId: string }
  /**
   * Binds an active device's push public key (65-byte uncompressed P-256, `0x04 ‖ X ‖ Y`: the HPKE key
   * `@freecorps/ember-push` seals notifications to) to the chain (#203). Signed by the Master Identity Key; the latest
   * one per device holds; a revoked device's key goes with it. `verifiedPushKeys` / `pushKeyVerifier` read it.
   */
  | { type: "set_push_key"; deviceId: string; pushKey: Uint8Array }
  | { type: "rotate_user_key"; userKey: KemKey; keyVersion: number }
  | { type: "upgrade_pq"; masterKey: SignatureKey; userKey: KemKey; keyVersion: number }
  | { type: "recovery_reset"; masterKey: SignatureKey; userKey: KemKey; replaces: ChainRef; assertion?: IdpAssertion };

/**
 * Which modules the org encrypts: `"all"`, or a non-empty list of module names (every other module may be written in
 * clear). On the wire, `"all"` is the absent list.
 */
export type PolicyModules = "all" | string[];

/** The org's E2EE policy, as signed in `set_policy`. */
export type OrgPolicy = {
  enabled: boolean;
  modules: PolicyModules;
  suite: SignatureSuite;
  verificationMode: VerificationMode;
  /** Opt-in escrow (docs/design/e2ee.md §1.1, §6.1.5): corporate scopes get a keybox for `recoveryKey`. */
  adminRecovery: boolean;
  /** The Org Recovery Key (HPKE public key), required when `adminRecovery` is on. */
  recoveryKey?: KemKey;
};

export type OrgEvent =
  | { type: "org_init"; orgId: string; orgRootKey: SignatureKey; creatorUserId: string; creatorMasterKey: SignatureKey }
  | ({ type: "set_policy" } & OrgPolicy)
  | { type: "add_admin"; userId: string; masterKey: SignatureKey }
  | { type: "remove_admin"; userId: string }
  | { type: "add_member_key"; userId: string; userKey: KemKey; keyVersion: number; masterKey: SignatureKey }
  | { type: "remove_member"; userId: string }
  | { type: "rotate_org_epoch"; epoch: number; publicKey: KemKey }
  | { type: "create_scope"; scope: string; epoch: number; publicKey: KemKey; corporate: boolean }
  | { type: "rotate_scope_epoch"; scope: string; epoch: number; publicKey: KemKey }
  | {
      type: "recovery_reset";
      orgId: string;
      orgRootKey: SignatureKey;
      creatorUserId: string;
      creatorMasterKey: SignatureKey;
      replaces: ChainRef;
      /** Admins of the replaced generation who co-sign (their Master Identity Keys are signers 2..n). */
      approvers: string[];
    }
  /** Reserved for PR 7 (`ember e2ee migrate`): the Merkle root of `(docId, SHA-256(iv ‖ ct ‖ kc))` sealed from legacy content. */
  | { type: "legacy_import"; table: string; scope: string; epoch: number; root: Uint8Array };

export type UserEventType = UserEvent["type"];
export type OrgEventType = OrgEvent["type"];

const ASSERTION: Kind = { struct: [["issuer", "str"], ["jti", "str"], ["exp", "u64"], ["token", "bytes"]] };
const REPLACES: Kind = { struct: [["chainGen", "u64"], ["seq", "u64"], ["hash", "hash"]] };

const USER_EVENTS: Readonly<Record<UserEventType, Fields>> = {
  init: [["masterKey", "sigKey"], ["userKey", "kemKey"], ["assertion", { opt: ASSERTION }]],
  add_device: [["deviceId", "id"], ["signingKey", "sigKey"], ["encKey", { opt: "kemKey" }], ["name", { opt: "str" }]],
  revoke_device: [["deviceId", "id"]],
  set_push_key: [["deviceId", "id"], ["pushKey", "bytes"]],
  rotate_user_key: [["userKey", "kemKey"], ["keyVersion", "u64"]],
  upgrade_pq: [["masterKey", "sigKey"], ["userKey", "kemKey"], ["keyVersion", "u64"]],
  recovery_reset: [["masterKey", "sigKey"], ["userKey", "kemKey"], ["replaces", REPLACES], ["assertion", { opt: ASSERTION }]],
};

const ORG_EVENTS: Readonly<Record<OrgEventType, Fields>> = {
  org_init: [["orgId", "id"], ["orgRootKey", "sigKey"], ["creatorUserId", "id"], ["creatorMasterKey", "sigKey"]],
  set_policy: [
    ["enabled", "bool"],
    ["modules", { opt: { list: "str" } }],
    ["suite", { enum: SUITES }],
    ["verificationMode", { enum: ["tofu-alert", "strict"] }],
    ["adminRecovery", "bool"],
    ["recoveryKey", { opt: "kemKey" }],
  ],
  add_admin: [["userId", "id"], ["masterKey", "sigKey"]],
  remove_admin: [["userId", "id"]],
  add_member_key: [["userId", "id"], ["userKey", "kemKey"], ["keyVersion", "u64"], ["masterKey", "sigKey"]],
  remove_member: [["userId", "id"]],
  rotate_org_epoch: [["epoch", "u64"], ["publicKey", "kemKey"]],
  create_scope: [["scope", "str"], ["epoch", "u64"], ["publicKey", "kemKey"], ["corporate", "bool"]],
  rotate_scope_epoch: [["scope", "str"], ["epoch", "u64"], ["publicKey", "kemKey"]],
  recovery_reset: [
    ["orgId", "id"],
    ["orgRootKey", "sigKey"],
    ["creatorUserId", "id"],
    ["creatorMasterKey", "sigKey"],
    ["replaces", REPLACES],
    ["approvers", { list: "id" }],
  ],
  legacy_import: [["table", "str"], ["scope", "str"], ["epoch", "u64"], ["root", "hash"]],
};

export const USER_EVENT_TYPES = Object.freeze(Object.keys(USER_EVENTS) as UserEventType[]);
export const ORG_EVENT_TYPES = Object.freeze(Object.keys(ORG_EVENTS) as OrgEventType[]);
const GENESIS: Readonly<Record<SigchainName, string>> = { user: "init", org: "org_init" };
const RESET = "recovery_reset";

const LINK_LABEL = "ember-e2ee:v1:sigchain-link";
const HASH_LABEL = utf8("ember-e2ee:v1:sigchain:link-hash");
const KEY_ID_LABEL = "ember-e2ee:v1:key-id";
const sigContext = (chain: SigchainName): string => `ember-e2ee:v1:sigchain:${chain}`;

const SIGNER: Kind = { struct: [["suite", { enum: SUITES }], ["keyId", "hash"]] };
const LINK: Kind = {
  struct: [
    ["chain", { enum: ["user", "org"] }],
    ["entity", "id"],
    ["chainGen", "u64"],
    ["seq", "u64"],
    ["prevHash", { opt: "hash" }],
    ["time", "u64"],
    ["type", "str"],
    ["signers", { list: SIGNER }],
    ["payload", "bytes"],
  ],
};

/**
 * The longest user / org / device id a chain can name, in UTF-8 bytes (Better Auth's default 32-character ids fit;
 * a custom id generator must stay within it).
 */
export { MAX_ID_BYTES };

/** At most this many admins in an org chain (`add_admin` beyond it is refused): every roster can vote a reset. */
export const MAX_ORG_ADMINS = 64;
/** At most this many signers on one link: an org reset signed by its new root, its creator and every admin. */
export const MAX_SIGNERS = 2 + MAX_ORG_ADMINS;

/** `set_policy` on the wire: `modules: "all"` is the absent list (one encoding per policy). */
const toWire = (type: string, fields: Record<string, unknown>): Record<string, unknown> =>
  type === "set_policy" ? { ...fields, modules: fields.modules === "all" ? undefined : fields.modules } : fields;
const fromWire = (type: string, payload: Record<string, unknown>): Record<string, unknown> =>
  type === "set_policy" ? { ...payload, modules: payload.modules === undefined ? "all" : payload.modules } : payload;

// ------------------------------------------------------------------------------------------------ wire

/** A link as stored and served: the canonical body and one signature per signer. */
export type SignedLink = { body: Uint8Array; sigs: Uint8Array[] };

export type LinkSignerRef = { suite: SignatureSuite; keyId: Bytes };

/** A link whose format and position rules hold (not yet authenticated). */
export type ParsedLink<E = UserEvent | OrgEvent> = {
  chain: SigchainName;
  entity: string;
  chainGen: number;
  seq: number;
  prevHash: Bytes | null;
  time: number;
  event: E;
  signers: LinkSignerRef[];
  hash: Bytes;
  body: Bytes;
  sigs: Bytes[];
};

/** `keyId` of a signing public key (32 bytes). */
export function signingKeyId(key: SignatureKey): Bytes {
  return codecGuard(
    () => sha256(encodeLabeled(KEY_ID_LABEL, "sigKey", key)),
    () => invalidInput("publicKey", "format"),
  );
}

/** The hash of a link (its body). */
export const linkHash = (body: Uint8Array): Bytes => sha256(concat(HASH_LABEL, Uint8Array.of(0), body));

/**
 * Parses a link: canonical body, known event type for its chain, position rules (`seq = 1` ⇔ no `prevHash`;
 * `seq = 1` is `init`/`org_init` in generation 1 and `recovery_reset` after; never elsewhere), one signature of the
 * right size per signer. Shared by the server (format check before storing) and the verifier. Authenticates nothing.
 * Throws `E2eeSigchainInvalid` (`format`).
 */
export function parseSigchainLink(link: SignedLink, chain?: SigchainName): ParsedLink {
  const where = chain ?? "user";
  const badFormat = (seq?: number) => sigchainInvalid(where, "format", seq);
  if (typeof link !== "object" || link === null) throw badFormat();
  let body: unknown;
  let sigsIn: unknown;
  try {
    body = link.body;
    sigsIn = link.sigs;
  } catch {
    throw badFormat();
  }
  if (!(body instanceof Uint8Array) || !Array.isArray(sigsIn)) throw badFormat();
  const b = new Uint8Array(body);
  const h = codecGuard(() => decodeLabeled(LINK_LABEL, LINK, b) as Record<string, unknown>, () => badFormat());
  const c = h.chain as SigchainName;
  if (chain !== undefined && c !== chain) throw sigchainInvalid(where, "entity");
  const seq = h.seq as number;
  const chainGen = h.chainGen as number;
  const fmt = () => sigchainInvalid(c, "format", Number.isSafeInteger(seq) ? seq : undefined);
  if (seq < 1 || chainGen < 1) throw fmt();
  const prevHash = (h.prevHash as Bytes | undefined) ?? null;
  if ((seq === 1) !== (prevHash === null)) throw fmt();
  const type = h.type as string;
  const schemas: Readonly<Record<string, Fields>> = c === "user" ? USER_EVENTS : ORG_EVENTS;
  if (!Object.prototype.hasOwnProperty.call(schemas, type)) throw fmt();
  const genesis = chainGen === 1 ? GENESIS[c] : RESET;
  if (seq === 1 ? type !== genesis : type === GENESIS[c] || type === RESET) throw fmt();
  const payload = codecGuard(() => decode({ struct: schemas[type]! }, h.payload as Uint8Array) as Record<string, unknown>, fmt);
  const signers = h.signers as LinkSignerRef[];
  const sigs = sigsIn as unknown[];
  if (signers.length < 1 || signers.length > MAX_SIGNERS || sigs.length !== signers.length) throw fmt();
  const sigCopies: Bytes[] = [];
  for (let i = 0; i < sigs.length; i++) {
    const s = sigs[i];
    if (!(s instanceof Uint8Array) || s.length !== signatureLength(signers[i]!.suite)) throw fmt();
    sigCopies.push(new Uint8Array(s));
  }
  if (typeof h.entity !== "string" || h.entity.length === 0) throw fmt();
  return {
    chain: c,
    entity: h.entity,
    chainGen,
    seq,
    prevHash,
    time: h.time as number,
    event: { type, ...fromWire(type, payload) } as UserEvent | OrgEvent,
    signers,
    hash: linkHash(b),
    body: b,
    sigs: sigCopies,
  };
}

// --------------------------------------------------------------------------------------------- signing

/** A signing secret key (Master Identity Key, device key, org root key). */
export type LinkSigner = { suite: SignatureSuite; secretKey: Uint8Array };

export type SignLinkInput = {
  chain: SigchainName;
  entity: string;
  chainGen: number;
  seq: number;
  prevHash?: Uint8Array | null;
  /** The signer's clock (ms). Informational: no rule depends on it. */
  time: number;
  event: UserEvent | OrgEvent;
  signers: readonly LinkSigner[];
};

/** Builds and signs a link. Each signer signs the same body (see the module comment). */
export function signLink(input: SignLinkInput): SignedLink {
  const keys = input.signers.map((s) => ({ suite: s.suite, publicKey: signingPublicKey(s.suite, s.secretKey) }));
  const body = linkBody({ ...input, signers: keys });
  const sigs = input.signers.map((s) => signLinkBody(input.chain, body, s));
  return { body, sigs };
}

/**
 * The body `signLink` signs, for signers named by their PUBLIC keys: a link co-signed by two parties that do not
 * share secret keys (device pairing: the unlocked device signs an `add_device` with the Master Identity Key, the new
 * device co-signs with its own key). Each signer then signs it with `signLinkBody`, in the order of `signers`.
 */
export function linkBody(input: Omit<SignLinkInput, "signers"> & { signers: readonly SignatureKey[] }): Bytes {
  const { chain, event } = input;
  // The chain's own id, with a clear error before any encoding (a custom id generator beyond `MAX_ID_BYTES`).
  if (!idFits(input.entity)) throw invalidInput("id", "length");
  const schemas: Readonly<Record<string, Fields>> = chain === "user" ? USER_EVENTS : ORG_EVENTS;
  const { type, ...fields } = event as { type: string } & Record<string, unknown>;
  const schema = schemas[type];
  if (!schema) throw invalidInput("event", "format");
  const signerRefs = input.signers.map((k) => ({ suite: k.suite, keyId: signingKeyId(k) }));
  return codecGuard(
    () => {
      const payload = encode({ struct: schema }, toWire(type, fields));
      return encodeLabeled(LINK_LABEL, LINK, {
        chain,
        entity: input.entity,
        chainGen: input.chainGen,
        seq: input.seq,
        prevHash: input.prevHash ?? undefined,
        time: input.time,
        type,
        signers: signerRefs,
        payload,
      });
    },
    () => invalidInput("event", "format"),
  );
}

/** One signer's signature over a link body of `chain` (what `signLink` does for each of its signers). */
export const signLinkBody = (chain: SigchainName, body: Uint8Array, signer: LinkSigner): Bytes => sign(signer.suite, signer.secretKey, sigContext(chain), body);

/** The `(chainGen, seq, prevHash)` of the link after `head` (or the first link of a chain). */
export function nextPosition(head: ChainRef | null): { chainGen: number; seq: number; prevHash: Bytes | null } {
  if (!head) return { chainGen: 1, seq: 1, prevHash: null };
  return { chainGen: head.chainGen, seq: head.seq + 1, prevHash: new Uint8Array(head.hash) };
}

/** The `(chainGen, seq, hash)` of a link (parsed, not authenticated). */
export function linkRef(link: SignedLink, chain?: SigchainName): ChainRef {
  const p = parseSigchainLink(link, chain);
  return { chainGen: p.chainGen, seq: p.seq, hash: p.hash };
}

/** One page of a generation as the server serves it (`org.links` / `directory.links`): `next` is the seq to ask next. */
export type SigchainPage = { chainGen: number; links: SignedLink[]; next: number | null };

/** At most this many links are assembled from pages (a server that never ends its pages is refused). */
export const MAX_CHAIN_LINKS = 1 << 20;

/**
 * Assembles a whole generation from its pages (`fetchPage(fromSeq)`; null when the chain does not exist). Every page
 * must be of the same generation and continue exactly where the previous one ended (`next = fromSeq + links`), so a
 * page boundary can neither drop nor repeat a link. The links are not authenticated here: verify them.
 */
export async function collectSigchainPages(chain: SigchainName, fetchPage: (fromSeq: number) => Promise<SigchainPage | null> | SigchainPage | null): Promise<{ chainGen: number; links: SignedLink[] } | null> {
  const first = await fetchPage(1);
  if (first === null) return null;
  if (typeof first !== "object") throw sigchainInvalid(chain, "format");
  // Read once, then checked: a fetcher that reuses its page object cannot move the generation under the comparison,
  // and a generation is a positive integer (the link parser refuses `chainGen` 0, so must this).
  const chainGen = first.chainGen;
  if (!Number.isSafeInteger(chainGen) || chainGen < 1) throw sigchainInvalid(chain, "format");
  const links: SignedLink[] = [];
  let page: SigchainPage = first;
  let from = 1;
  for (;;) {
    if (typeof page !== "object" || page === null || !Array.isArray(page.links) || page.chainGen !== chainGen) throw sigchainInvalid(chain, "format");
    const next = page.next;
    const got = [...page.links];
    links.push(...got);
    if (links.length > MAX_CHAIN_LINKS) throw sigchainInvalid(chain, "format");
    if (next === null) return { chainGen, links };
    if (got.length === 0 || next !== from + got.length) throw sigchainInvalid(chain, "format");
    from = next;
    const nextPage = await fetchPage(from);
    if (nextPage === null) throw sigchainInvalid(chain, "empty");
    page = nextPage;
  }
}

// -------------------------------------------------------------------------------------------- the pin

/** What a client persists after verifying a chain (docs/design/e2ee.md §5.3). */
export type SigchainPin = {
  chain: SigchainName;
  entity: string;
  chainGen: number;
  lastSeq: number;
  lastHash: Uint8Array;
  /** `keyId` of the generation's root (the first link's Master Identity Key / org root key). */
  rootKeyId: Uint8Array;
  /** Org chains: the policy the client enforces (only a confirmed signed change replaces a stricter one). */
  pinnedPolicy?: OrgPolicy;
};

/** Accepting a new generation: the one the user (or an out-of-band check) confirmed, by number and root key. */
export type ResetAcceptance = { chainGen: number; rootKeyId: Uint8Array; verifiedBy: "out-of-band" | "user-confirmation" };

/** A pin as plain JSON (hex bytes) for local storage, and back. */
export function pinToJSON(pin: SigchainPin): Record<string, unknown> {
  const p = pin.pinnedPolicy;
  return {
    chain: pin.chain,
    entity: pin.entity,
    chainGen: pin.chainGen,
    lastSeq: pin.lastSeq,
    lastHash: hex(pin.lastHash),
    rootKeyId: hex(pin.rootKeyId),
    ...(p ? { pinnedPolicy: { ...p, modules: p.modules === "all" ? "all" : [...p.modules], ...(p.recoveryKey ? { recoveryKey: { kem: p.recoveryKey.kem, publicKey: hex(p.recoveryKey.publicKey) } } : {}) } } : {}),
  };
}

export function pinFromJSON(x: unknown): SigchainPin {
  const bad = () => invalidInput("pin", "format");
  if (typeof x !== "object" || x === null) throw bad();
  const o = x as Record<string, unknown>;
  const hexOf = (v: unknown, len: number): Bytes => {
    if (typeof v !== "string") throw bad();
    const b = fromHex(v);
    if (b.length !== len) throw bad();
    return b;
  };
  if ((o.chain !== "user" && o.chain !== "org") || typeof o.entity !== "string" || !Number.isSafeInteger(o.chainGen) || !Number.isSafeInteger(o.lastSeq)) throw bad();
  const pin: SigchainPin = { chain: o.chain, entity: o.entity, chainGen: o.chainGen as number, lastSeq: o.lastSeq as number, lastHash: hexOf(o.lastHash, HASH_LENGTH), rootKeyId: hexOf(o.rootKeyId, HASH_LENGTH) };
  if (o.pinnedPolicy !== undefined) {
    const p = o.pinnedPolicy as Record<string, unknown>;
    if (typeof p !== "object" || p === null || typeof p.enabled !== "boolean") throw bad();
    const modulesOk = p.modules === "all" || (Array.isArray(p.modules) && p.modules.length > 0 && p.modules.every((m) => typeof m === "string") && new Set(p.modules).size === p.modules.length);
    if (!modulesOk) throw bad();
    if ((p.suite !== "classic" && p.suite !== "pq-hybrid") || (p.verificationMode !== "tofu-alert" && p.verificationMode !== "strict") || typeof p.adminRecovery !== "boolean") throw bad();
    const policy: OrgPolicy = { enabled: p.enabled, modules: p.modules === "all" ? "all" : [...(p.modules as string[])], suite: p.suite, verificationMode: p.verificationMode, adminRecovery: p.adminRecovery };
    if (p.recoveryKey !== undefined) {
      const rk = p.recoveryKey as unknown;
      if (typeof rk !== "object" || rk === null) throw bad();
      const k = rk as Record<string, unknown>;
      if (!(KEM_NAMES as readonly unknown[]).includes(k.kem)) throw bad();
      const kem = k.kem as KemName;
      policy.recoveryKey = { kem, publicKey: hexOf(k.publicKey, kem === "x25519" ? 32 : 1216) };
    }
    pin.pinnedPolicy = policy;
  }
  return pin;
}

// ----------------------------------------------------------------------------------------- verification

type GenerationCheck = { reset: boolean; firstContact: boolean };

/** Parses every link of one generation, numbering and hash-chain included, and applies the pin's rules. */
function parseGeneration(chain: SigchainName, entity: string, links: readonly SignedLink[], pin: SigchainPin | undefined): { parsed: ParsedLink[]; check: GenerationCheck } {
  if (!Array.isArray(links)) throw sigchainInvalid(chain, "format");
  if (pin !== undefined && (pin.chain !== chain || pin.entity !== entity)) throw invalidInput("pin", "mismatch");
  if (links.length === 0) throw sigchainInvalid(chain, "empty");
  const parsed = links.map((l) => parseSigchainLink(l, chain));
  const chainGen = parsed[0]!.chainGen;
  for (const p of parsed) if (p.entity !== entity) throw sigchainInvalid(chain, "entity", p.seq);
  // First contact with a generation after the first is a reset the caller never saw: it needs `acceptReset` too.
  let check: GenerationCheck = { reset: pin === undefined && chainGen > 1, firstContact: pin === undefined };
  if (pin) {
    if (chainGen < pin.chainGen) throw sigchainInvalid(chain, "rollback", parsed[0]!.seq);
    if (chainGen === pin.chainGen) {
      if (parsed.length < pin.lastSeq) throw sigchainInvalid(chain, "rollback", parsed.length);
      const atPin = parsed[pin.lastSeq - 1];
      if (!atPin || atPin.seq !== pin.lastSeq || !constantTimeEqual(atPin.hash, pin.lastHash)) throw sigchainInvalid(chain, "fork", pin.lastSeq);
    } else {
      // Only the generation right after the pinned one: a skipped generation hides a reset the caller never judged.
      if (chainGen !== pin.chainGen + 1) throw sigchainInvalid(chain, "not-extending", 1);
      check = { reset: true, firstContact: false };
    }
  }
  return { parsed, check };
}

/**
 * Whether a reset's `replaces` may follow the pin: the same generation as the pin, at or after `lastSeq`, and the
 * pinned hash itself when it names `lastSeq`. (What lies between `lastSeq` and `replaces.seq` is unknown without the
 * previous generation's links: an org reset then needs `replaces` to be the pinned head exactly, see `resetApprovers`.)
 */
function replacesFollowsPin(r: ChainRef, pin: SigchainPin, exact: boolean): boolean {
  if (r.chainGen !== pin.chainGen) return false;
  if (r.seq === pin.lastSeq) return r.hash.length === HASH_LENGTH && constantTimeEqual(r.hash, pin.lastHash);
  return !exact && r.seq > pin.lastSeq;
}

/**
 * Numbering and hash-chain of link `i` (checked link by link, in chain order, so the first problem found is the one
 * reported): same generation, `seq = i + 1`, `prevHash` = the previous link's hash (none for the first).
 */
function assertLinked(chain: SigchainName, parsed: readonly ParsedLink[], i: number, pin: SigchainPin | undefined, check: GenerationCheck): void {
  const p = parsed[i]!;
  const prev = parsed[i - 1];
  const ok = p.chainGen === parsed[0]!.chainGen && p.seq === i + 1 && (prev ? p.prevHash !== null && constantTimeEqual(p.prevHash, prev.hash) : p.prevHash === null);
  if (!ok) {
    const afterPin = pin !== undefined && !check.reset && p.seq > pin.lastSeq;
    throw sigchainInvalid(chain, afterPin ? "not-extending" : "linkage", Number.isSafeInteger(p.seq) ? p.seq : undefined);
  }
}

/**
 * Verifies every signature of `link` against `keys` (signer i ↔ key i, same keyId and suite). The client checks every
 * signature even after one fails; `earlyExit` (the server: which signature failed is no secret there, and a reset
 * carries up to `MAX_SIGNERS` hybrid signatures) stops at the first bad one.
 */
function verifySigners(link: ParsedLink, keys: readonly SignatureKey[], reason: E2eeSigchainReason = "unauthorized", prefixOnly = false, earlyExit = false): void {
  if (prefixOnly ? link.signers.length < keys.length : link.signers.length !== keys.length) throw sigchainInvalid(link.chain, reason, link.seq);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const s = link.signers[i]!;
    if (s.suite !== k.suite || !constantTimeEqual(s.keyId, signingKeyId(k))) throw sigchainInvalid(link.chain, reason, link.seq);
  }
  let ok = true;
  for (let i = 0; i < keys.length && (ok || !earlyExit); i++) ok = verify(keys[i]!.suite, keys[i]!.publicKey, sigContext(link.chain), link.body, link.sigs[i]!) && ok;
  if (!ok) throw sigchainInvalid(link.chain, "signature", link.seq);
}

/**
 * Whether `link` is signed by exactly `keys` (signer i ↔ key i: same suite and keyId, every signature valid; with
 * `prefixOnly`, `keys` are the first signers). The server's check before storing a user link (`e2eeComponent` keeps
 * each chain's signing keys): it authenticates the signers against the server's view, never replaces the client's
 * verification. Synchronous (noble), so it runs inside a mutation; stops at the first bad signature.
 */
export function linkSignedBy(link: ParsedLink, keys: readonly SignatureKey[], prefixOnly = false): boolean {
  try {
    verifySigners(link, keys, "unauthorized", prefixOnly, true);
    return true;
  } catch {
    return false;
  }
}

function acceptGeneration(chain: SigchainName, check: GenerationCheck, chainGen: number, rootKeyId: Bytes, mode: VerificationMode, accept: ResetAcceptance | undefined): void {
  if (!check.reset) return;
  const confirmed =
    accept !== undefined &&
    accept.chainGen === chainGen &&
    accept.rootKeyId instanceof Uint8Array &&
    accept.rootKeyId.length === HASH_LENGTH &&
    constantTimeEqual(accept.rootKeyId, rootKeyId) &&
    (mode !== "strict" || accept.verifiedBy === "out-of-band") &&
    (accept.verifiedBy === "out-of-band" || accept.verifiedBy === "user-confirmation");
  if (!confirmed) throw fail("E2eeSigchainReset", { chain, chainGen, mode });
}

const sameKey = (a: SignatureKey, b: SignatureKey): boolean => a.suite === b.suite && a.publicKey.length === b.publicKey.length && constantTimeEqual(a.publicKey, b.publicKey);
const copyKey = <K extends SignatureKey | KemKey>(k: K): K => ({ ...k, publicKey: new Uint8Array(k.publicKey) });

// ------------------------------------------------------------------------------------------- user chain

export type UserDevice = {
  deviceId: string;
  signingKey: SignatureKey;
  keyId: Bytes;
  encKey?: KemKey;
  name?: string;
  revoked: boolean;
  addedSeq: number;
  revokedSeq?: number;
  /** The push public key the chain binds to this device (`set_push_key`: the latest one), and its link. */
  pushKey?: Bytes;
  pushKeySeq?: number;
};

/** Bytes of a push public key: an uncompressed P-256 point (`0x04 ‖ X ‖ Y`). */
export const PUSH_KEY_LENGTH = 65;

// NIST P-256 (SEC 2 / FIPS 186-4): y² = x³ − 3x + b over GF(p). Cofactor 1, so a point on the curve is in the group.
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const bigBE = (b: Uint8Array): bigint => {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
};
/** True for an uncompressed P-256 point ON the curve (`0x04 ‖ X ‖ Y`, both coordinates below p): no `@noble` weight. */
function isP256PublicKey(b: Uint8Array): boolean {
  if (!(b instanceof Uint8Array) || b.length !== PUSH_KEY_LENGTH || b[0] !== 0x04) return false;
  const x = bigBE(b.subarray(1, 33));
  const y = bigBE(b.subarray(33));
  if (x >= P256_P || y >= P256_P) return false;
  const rhs = (((x * x) % P256_P) * x - 3n * x + P256_B) % P256_P;
  return (y * y) % P256_P === (rhs + P256_P) % P256_P;
}

export type UserChainState = {
  userId: string;
  chainGen: number;
  seq: number;
  head: Bytes;
  /** The current Master Identity Key (after `upgrade_pq`, the hybrid one). */
  masterKey: SignatureKey;
  masterKeyId: Bytes;
  /** `keyId` of the generation's root (its first link's Master Identity Key). */
  rootKeyId: Bytes;
  userKey: KemKey;
  userKeyVersion: number;
  devices: ReadonlyMap<string, UserDevice>;
  assertion?: IdpAssertion;
  replaces?: ChainRef;
};

export type VerifyUserOptions = {
  userId: string;
  pin?: SigchainPin;
  acceptReset?: ResetAcceptance;
  /**
   * What accepting a new generation takes: `strict`, out-of-band only; `tofu-alert`, the user's confirmation. Required
   * (no silent default): pass the `effectivePolicy.verificationMode` of the org the user is seen through, or the
   * app's own choice for a user outside any org.
   */
  verificationMode: VerificationMode;
};

export type VerifiedUserChain = {
  state: UserChainState;
  /** The pin to persist. */
  pin: SigchainPin;
  /** No pin was given: trust on first use (the caller shows the fingerprint, `rootKeyId`). */
  firstContact: boolean;
  /** A new generation was accepted (`acceptReset`), on first contact too (`chainGen > 1`). */
  reset: boolean;
  /** The generation verified, and (after a reset) the head it replaced: what a reset alert shows. */
  chainGen: number;
  replaces?: ChainRef;
};

/**
 * What the user chain's rules read of a chain's state (the client's verifier holds it in memory; a Key Transparency
 * checkpoint holds the compact form, `SigchainCheckpoint`): the current Master Identity Key, the User Key's version and,
 * per device id of the generation, its suite and whether it is revoked.
 */
export interface UserRulesView {
  readonly masterKey: SignatureKey;
  readonly userKeyVersion: number;
  device(deviceId: string): { readonly suite: SignatureSuite; readonly revoked: boolean } | undefined;
}

/**
 * The rules of one ordinary user link (`seq > 1`) on `view`: its signers (the current Master Identity Key, plus the
 * device's own key for `add_device` and the new key for `upgrade_pq`) and their signatures, and the event's rules (a
 * device id once per generation, only an active device revoked, versions `+ 1`, the hybrid suite kept, `upgrade_pq`
 * classic → hybrid with an X-Wing User Key). Throws `E2eeSigchainInvalid`; applies nothing. THE source of these rules
 * (with `checkUserGenesis` for a generation's first link), like `checkOrgLink` for orgs: `verifyUserSigchain`, the
 * server's append (`e2eeComponent`, over its own rows) and the Key Transparency checkpoints (`extendSigchain`) all run it.
 */
export function checkUserLink(view: UserRulesView, link: ParsedLink, o: { earlyExit?: boolean } = {}): void {
  const reject = (reason: E2eeSigchainReason) => sigchainInvalid("user", reason, link.seq);
  if (link.chain !== "user" || link.seq === 1) throw reject("event");
  const e = link.event as UserEvent;
  const m = view.masterKey;
  const signed = (keys: SignatureKey[]) => verifySigners(link, keys, "unauthorized", false, o.earlyExit === true);
  switch (e.type) {
    case "add_device": {
      // Signed by the Master Identity Key AND by the device's own key (proof of possession).
      signed([m, e.signingKey]);
      if (view.device(e.deviceId)) throw reject("event");
      if (m.suite === "pq-hybrid" && (e.signingKey.suite !== "pq-hybrid" || (e.encKey && e.encKey.kem !== "x-wing"))) throw reject("suite");
      return;
    }
    case "revoke_device": {
      signed([m]);
      const d = view.device(e.deviceId);
      if (!d || d.revoked) throw reject("event");
      return;
    }
    case "set_push_key": {
      // The Master Identity Key binds it, to an active device of this generation, in the one wire form a sender seals to.
      signed([m]);
      const d = view.device(e.deviceId);
      if (!d || d.revoked) throw reject("event");
      if (!isP256PublicKey(e.pushKey)) throw reject("event");
      return;
    }
    case "rotate_user_key": {
      signed([m]);
      if (e.keyVersion !== view.userKeyVersion + 1) throw reject("event");
      if (m.suite === "pq-hybrid" && e.userKey.kem !== "x-wing") throw reject("suite");
      return;
    }
    case "upgrade_pq": {
      // The old key vouches for the new one, and the new one proves possession.
      signed([m, e.masterKey]);
      if (m.suite !== "classic" || e.masterKey.suite !== "pq-hybrid" || e.userKey.kem !== "x-wing") throw reject("suite");
      if (e.keyVersion !== view.userKeyVersion + 1) throw reject("event");
      return;
    }
    default:
      throw reject("event");
  }
}

/**
 * The rules of a user generation's first link (`seq === 1`) that need no pin: an `init` or a `recovery_reset`,
 * self-signed by its Master Identity Key, a hybrid key with an X-Wing User Key (the suite never mixes within one
 * identity), a reset's `replaces` naming the generation right before (with or without a pin, as for an org reset).
 * Throws `E2eeSigchainInvalid`. With `checkUserLink` (every later link), the one source of the user chain's rules:
 * `verifyUserSigchain` runs both, and so does the server's append (`e2eeComponent`), over its own rows.
 */
export function checkUserGenesis(link: ParsedLink): void {
  const e = link.event as UserEvent;
  if (link.chain !== "user" || link.seq !== 1 || (e.type !== "init" && e.type !== "recovery_reset")) throw sigchainInvalid("user", "event", link.seq);
  verifySigners(link, [e.masterKey], "signature");
  if (e.masterKey.suite === "pq-hybrid" && e.userKey.kem !== "x-wing") throw sigchainInvalid("user", "suite", 1);
  if (e.type === "recovery_reset" && (e.replaces.chainGen !== link.chainGen - 1 || !Number.isSafeInteger(e.replaces.seq) || e.replaces.seq < 1)) throw sigchainInvalid("user", "linkage", 1);
}

type MutableUserState = Omit<UserChainState, "devices"> & { devices: Map<string, UserDevice> };

function userRulesViewOf(s: MutableUserState): UserRulesView {
  return {
    get masterKey() {
      return s.masterKey;
    },
    get userKeyVersion() {
      return s.userKeyVersion;
    },
    device: (id) => {
      const d = s.devices.get(id);
      return d && { suite: d.signingKey.suite, revoked: d.revoked };
    },
  };
}

/** Applies an ordinary link `checkUserLink` accepted to the client's state. */
function applyUserEvent(s: MutableUserState, link: ParsedLink): void {
  const e = link.event as UserEvent;
  switch (e.type) {
    case "add_device":
      s.devices.set(e.deviceId, {
        deviceId: e.deviceId,
        signingKey: copyKey(e.signingKey),
        keyId: signingKeyId(e.signingKey),
        ...(e.encKey ? { encKey: copyKey(e.encKey) } : {}),
        ...(e.name !== undefined ? { name: e.name } : {}),
        revoked: false,
        addedSeq: link.seq,
      });
      break;
    case "revoke_device": {
      const d = s.devices.get(e.deviceId)!;
      d.revoked = true;
      d.revokedSeq = link.seq;
      break;
    }
    case "set_push_key": {
      const d = s.devices.get(e.deviceId)!;
      d.pushKey = new Uint8Array(e.pushKey) as Bytes;
      d.pushKeySeq = link.seq;
      break;
    }
    case "rotate_user_key":
      s.userKey = copyKey(e.userKey);
      s.userKeyVersion = e.keyVersion;
      break;
    case "upgrade_pq":
      s.masterKey = copyKey(e.masterKey);
      s.masterKeyId = signingKeyId(e.masterKey);
      s.userKey = copyKey(e.userKey);
      s.userKeyVersion = e.keyVersion;
      // The classic devices stop signing for this identity: revoked by the upgrade itself.
      for (const d of s.devices.values()) {
        if (!d.revoked && d.signingKey.suite !== "pq-hybrid") {
          d.revoked = true;
          d.revokedSeq = link.seq;
        }
      }
      break;
    default:
      break;
  }
}

/** A verified push key: the user, the device, and the key (65-byte uncompressed P-256). */
export type VerifiedPushKey = { userId: string; deviceId: string; publicKey: Bytes };

/**
 * The push public keys VERIFIED user chains bind to their active devices (`set_push_key`; a revoked device's key is
 * left out, and so is a device that never bound one). Pass only `UserChainState`s from `verifyUserSigchain` (or
 * `verifyUserWithKt`): the push registry's own list (`pushDevices`) is the server's word, which a server can fill with
 * its own key. `@freecorps/ember-push/sender`'s `sealForDevices({ verify: pushKeyVerifier(chains) })` seals only to these.
 */
export function verifiedPushKeys(chains: Iterable<UserChainState>): VerifiedPushKey[] {
  const out: VerifiedPushKey[] = [];
  for (const c of chains) {
    for (const d of c.devices.values()) {
      if (d.revoked || !d.pushKey || d.pushKey.length !== PUSH_KEY_LENGTH) continue;
      out.push({ userId: c.userId, deviceId: d.deviceId, publicKey: new Uint8Array(d.pushKey) as Bytes });
    }
  }
  return out;
}

/** base64url without padding (how devices register their push keys, and how a sender names them). */
const b64url = (b: Uint8Array): string => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/**
 * A predicate over served push keys (base64url, or bytes): true only for a key a verified chain binds to an active
 * device (`verifiedPushKeys`). What `sealForDevices(keys, content, { verify })` of `@freecorps/ember-push/sender`
 * takes, so a key the server swapped in (or a revoked device's) is never sealed to: that device gets the fallback.
 */
export function pushKeyVerifier(chains: Iterable<UserChainState>): (publicKey: string | Uint8Array) => boolean {
  const known = new Set(verifiedPushKeys(chains).map((k) => b64url(k.publicKey)));
  // Served keys may be base64url or standard (padded) base64: both name the same bytes.
  return (publicKey) => (typeof publicKey === "string" ? known.has(publicKey.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")) : publicKey instanceof Uint8Array && known.has(b64url(publicKey)));
}

/** Verifies a user's sigchain (every link of its latest generation) against the pin. See the module comment. */
export function verifyUserSigchain(links: readonly SignedLink[], options: VerifyUserOptions): VerifiedUserChain {
  const { userId, pin } = options;
  const mode = options.verificationMode;
  if (mode !== "tofu-alert" && mode !== "strict") throw invalidInput("mode", "type");
  const { parsed, check } = parseGeneration("user", userId, links, pin);
  let state: MutableUserState | undefined;
  for (const [i, link] of parsed.entries()) {
    assertLinked("user", parsed, i, pin, check);
    const e = link.event as UserEvent;
    if (link.seq === 1) {
      checkUserGenesis(link);
      // Narrowing only: `checkUserGenesis` refused every other event.
      if (e.type !== "init" && e.type !== "recovery_reset") throw sigchainInvalid("user", "event", 1);
      if (e.type === "recovery_reset" && pin !== undefined && check.reset && !replacesFollowsPin(e.replaces, pin, false)) throw sigchainInvalid("user", "not-extending", 1);
      const masterKeyId = signingKeyId(e.masterKey);
      state = {
        userId,
        chainGen: link.chainGen,
        seq: 1,
        head: link.hash,
        masterKey: copyKey(e.masterKey),
        masterKeyId,
        rootKeyId: masterKeyId,
        userKey: copyKey(e.userKey),
        userKeyVersion: 1,
        devices: new Map(),
        ...(e.assertion ? { assertion: e.assertion } : {}),
        ...(e.type === "recovery_reset" ? { replaces: e.replaces } : {}),
      };
    } else {
      const s = state!;
      checkUserLink(userRulesViewOf(s), link);
      applyUserEvent(s, link);
      s.seq = link.seq;
      s.head = link.hash;
    }
  }
  const s = state!;
  acceptGeneration("user", check, s.chainGen, s.rootKeyId, mode, options.acceptReset);
  return {
    state: s,
    pin: { chain: "user", entity: userId, chainGen: s.chainGen, lastSeq: s.seq, lastHash: s.head, rootKeyId: s.rootKeyId },
    firstContact: check.firstContact,
    reset: check.reset,
    chainGen: s.chainGen,
    ...(s.replaces ? { replaces: s.replaces } : {}),
  };
}

/**
 * Whether `keyId` is the user's current Master Identity Key or one of its active (not revoked) devices of the same
 * suite as the Master Identity Key (after `upgrade_pq`, no classic device signs for the identity).
 */
export function activeSigningKey(state: UserChainState, keyId: Uint8Array): SignatureKey | null {
  if (keyId.length !== HASH_LENGTH) return null;
  if (constantTimeEqual(state.masterKeyId, keyId)) return state.masterKey;
  for (const d of state.devices.values()) if (!d.revoked && d.signingKey.suite === state.masterKey.suite && constantTimeEqual(d.keyId, keyId)) return d.signingKey;
  return null;
}

// -------------------------------------------------------------------------------------------- org chain

export type OrgAdmin = { userId: string; masterKey: SignatureKey; keyId: Bytes; sinceSeq: number };
export type OrgMember = { userId: string; userKey: KemKey; keyVersion: number; masterKey: SignatureKey; masterKeyId: Bytes; sinceSeq: number };
export type OrgScope = { scope: string; corporate: boolean; epoch: number; publicKey: KemKey; epochs: ReadonlyMap<number, KemKey>; createdSeq: number };
export type LegacyImport = { table: string; scope: string; epoch: number; root: Bytes; seq: number };

export type OrgChainState = {
  orgId: string;
  chainGen: number;
  seq: number;
  head: Bytes;
  rootKey: SignatureKey;
  rootKeyId: Bytes;
  creatorUserId: string;
  admins: ReadonlyMap<string, OrgAdmin>;
  members: ReadonlyMap<string, OrgMember>;
  /** Members removed by a signed `remove_member` (until added again). */
  removed: ReadonlySet<string>;
  policy: OrgPolicy;
  /** Link of the policy in force (`set_policy`; the generation's first link when none), and its hash. */
  policySeq: number;
  policyHash: Bytes;
  /** The org's own scope (`org:<orgId>`), whose epochs `rotate_org_epoch` publishes. */
  orgScope: string;
  scopes: ReadonlyMap<string, OrgScope>;
  legacyImports: readonly LegacyImport[];
  replaces?: ChainRef;
};

export type PolicyChange = {
  /** The fields that differ from the pinned policy. */
  fields: (keyof OrgPolicy)[];
  /** Whether the change relaxes a guarantee (needs the user's explicit confirmation). */
  weakening: boolean;
  /** The link that set the new policy: what `acceptPolicyChange` must name, its hash included. */
  chainGen: number;
  seq: number;
  hash: Bytes;
};

/** The confirmation of one policy change: its link's position and hash (`policyChange` of the result). */
export type PolicyAcceptance = { chainGen: number; seq: number; hash: Uint8Array };

export type VerifyOrgOptions = {
  /** The org the caller expects (from its own context: the session's org), never from the server's answer. */
  orgId: string;
  pin?: SigchainPin;
  acceptReset?: ResetAcceptance;
  /**
   * The user confirmed this weakening policy change: the `policyChange` the previous verification returned (its
   * `chainGen`, `seq` AND `hash`). Another link at the same position is another change and needs its own confirmation.
   */
  acceptPolicyChange?: PolicyAcceptance;
  /** First contact: the org root key the caller learned out of band (an invite, a QR code). */
  expectRootKeyId?: Uint8Array;
  /** The creator's current Master Identity Key from their verified user chain, cross-checked with `org_init`. */
  creatorMasterKey?: SignatureKey;
  /**
   * The previous generation's links (verified against `pin` when the pin is of that generation): with them, a
   * `recovery_reset` must be co-signed by a strict majority of that generation's admins (`approvers`) and replace its
   * verified head. Without them the reset is only taken with `acceptReset` (always required) and, with a pin, only
   * when it replaces the pinned head exactly.
   */
  previous?: readonly SignedLink[];
};

export type VerifiedOrgChain = {
  state: OrgChainState;
  /** `ok`, or `policyChanged`: a signed weakening change waits for the user's confirmation. */
  status: "ok" | "policyChanged";
  /** The policy the client must enforce: the pinned one until a weakening change is confirmed. */
  effectivePolicy: OrgPolicy;
  policyChange?: PolicyChange;
  /**
   * While a `pq-hybrid` → `classic` change waits: the first link that does not meet the pinned `pq-hybrid` suite.
   * It and every link after it were NOT applied (`state` and `pin` stop before it) until the change is confirmed.
   */
  withheldFrom?: number;
  pin: SigchainPin;
  firstContact: boolean;
  reset: boolean;
  /** The generation verified, and (after a reset) the head it replaced: what a reset alert shows. */
  chainGen: number;
  replaces?: ChainRef;
};

const defaultPolicy = (suite: SignatureSuite): OrgPolicy => ({ enabled: true, modules: "all", suite, verificationMode: "tofu-alert", adminRecovery: false });

type MutableOrgState = Omit<OrgChainState, "admins" | "members" | "removed" | "scopes" | "legacyImports"> & {
  admins: Map<string, OrgAdmin>;
  members: Map<string, OrgMember>;
  removed: Set<string>;
  scopes: Map<string, OrgScope & { epochs: Map<number, KemKey> }>;
  legacyImports: LegacyImport[];
};

/** Thrown inside the replay when a link misses the pinned suite floor: the link and the rest are withheld. */
class Withheld {}

// ------------------------------------------------------------------- org rules (client AND server)

/**
 * What the org's rules read of a chain's state. The client's verifier holds it in memory; the server's append reads it
 * from its rows (`org_state`, one member row, one scope row: O(1) per link). `checkOrgLink` over this view is the ONE
 * definition of what an ordinary org link may do (the server and the client differ only where the client enforces
 * more: a pinned policy not yet re-confirmed, a reset that needs `acceptReset`; see the module comment).
 */
export interface OrgRulesView {
  readonly orgScope: string;
  readonly rootKey: SignatureKey;
  readonly rootKeyId: Uint8Array;
  readonly admins: ReadonlyMap<string, { readonly masterKey: SignatureKey; readonly keyId: Uint8Array }>;
  /** The suite of the chain's policy in force. */
  readonly suite: SignatureSuite;
  /** The member's current key version (`undefined`: not a member). */
  member(userId: string): { readonly keyVersion: number } | undefined;
  /** Removed by a signed `remove_member` (until a new `add_member_key`). */
  removed(userId: string): boolean;
  /** The scope's current epoch, and whether `epoch` was published for it (`undefined`: no such scope). */
  scope(scope: string): { readonly epoch: number; hasEpoch(epoch: number): boolean } | undefined;
}

export type OrgRuleOptions = {
  /** Keys and signers must be `pq-hybrid` (default: the chain's own suite; the client adds its pinned floor). */
  pqOnly?: boolean;
  /** Called (and must throw) instead of refusing with `suite` a key or signer below `pqOnly`: the client's floor withholds. */
  onSuite?: () => never;
  /** Stop at the first bad signature (the server: which one failed is no secret there). */
  earlyExit?: boolean;
};

/** Whether the root key or an admin (other than `without`) can sign under `pq-hybrid`. */
function hasPqSigner(v: Pick<OrgRulesView, "rootKey" | "admins">, without?: string): boolean {
  if (v.rootKey.suite === "pq-hybrid") return true;
  for (const [id, a] of v.admins) if (id !== without && a.masterKey.suite === "pq-hybrid") return true;
  return false;
}

/** The signing key `keyId` names if it may sign the org's links: the root key or an admin's Master Identity Key. */
function orgSigner(v: Pick<OrgRulesView, "rootKey" | "rootKeyId" | "admins">, keyId: Uint8Array): SignatureKey | null {
  if (keyId.length !== HASH_LENGTH) return null;
  if (constantTimeEqual(v.rootKeyId, keyId)) return v.rootKey;
  for (const a of v.admins.values()) if (constantTimeEqual(a.keyId, keyId)) return a.masterKey;
  return null;
}

/**
 * The rules of one ordinary org link (`seq > 1`) on `view`: exactly one signer, the root key or an admin's Master
 * Identity Key, of the suite demanded; its signature; and the event's rules (versions per member that only grow, no
 * removing a non-member or the last admin, no re-adding a removed user as admin before a new `add_member_key`, epochs
 * `+ 1`, `MAX_ORG_ADMINS`, a policy whose `adminRecovery` has its key, no duplicate module, a `legacy_import` of a
 * published epoch, a `pq-hybrid` signer kept). Throws `E2eeSigchainInvalid`; applies nothing (each side applies the
 * event to its own state). Shared by `verifyOrgSigchain` and `e2eeComponent`'s `org.append`.
 */
export function checkOrgLink(view: OrgRulesView, link: ParsedLink, o: OrgRuleOptions = {}): void {
  const reject = (reason: E2eeSigchainReason) => sigchainInvalid("org", reason, link.seq);
  if (link.chain !== "org" || link.seq === 1) throw reject("event");
  const e = link.event as OrgEvent;
  const pqOnly = o.pqOnly ?? view.suite === "pq-hybrid";
  const suiteFail = (): never => {
    if (o.onSuite) o.onSuite();
    throw reject("suite");
  };
  if (link.signers.length !== 1) throw reject("unauthorized");
  const signer = orgSigner(view, link.signers[0]!.keyId);
  if (!signer) throw reject("unauthorized");
  if (pqOnly && signer.suite !== "pq-hybrid") suiteFail();
  verifySigners(link, [signer], "unauthorized", false, o.earlyExit === true);
  const kemOk = (k: KemKey) => !pqOnly || k.kem === "x-wing";
  // Under `pq-hybrid`, some key must still be able to sign the next link (a policy switch or a removal that leaves
  // only classic signers would freeze the chain).
  const keepsPqSigner = (suite: SignatureSuite, without?: string) => {
    if (suite === "pq-hybrid" && !hasPqSigner(view, without)) throw reject("suite");
  };
  switch (e.type) {
    case "set_policy": {
      if (e.adminRecovery && !e.recoveryKey) throw reject("event");
      // The policy that turns pq-hybrid on already demands an X-Wing recovery key.
      if (e.recoveryKey && (e.suite === "pq-hybrid" || pqOnly) && e.recoveryKey.kem !== "x-wing") suiteFail();
      if (e.modules !== "all" && (e.modules.length === 0 || new Set(e.modules).size !== e.modules.length)) throw reject("event");
      keepsPqSigner(e.suite);
      return;
    }
    case "add_admin": {
      if (pqOnly && e.masterKey.suite !== "pq-hybrid") suiteFail();
      // A user removed by `remove_member` is re-added as a member first (`add_member_key`), then as an admin.
      if (view.removed(e.userId)) throw reject("event");
      if (!view.admins.has(e.userId) && view.admins.size >= MAX_ORG_ADMINS) throw reject("event");
      return;
    }
    case "remove_admin": {
      if (!view.admins.has(e.userId) || view.admins.size <= 1) throw reject("event");
      keepsPqSigner(view.suite, e.userId);
      return;
    }
    case "add_member_key": {
      if (!kemOk(e.userKey) || (pqOnly && e.masterKey.suite !== "pq-hybrid")) suiteFail();
      const cur = view.member(e.userId);
      if (cur && e.keyVersion <= cur.keyVersion) throw reject("event");
      return;
    }
    case "remove_member": {
      const admin = view.admins.has(e.userId);
      if (!view.member(e.userId) && !admin) throw reject("event");
      // A removed member is no admin either; the last admin cannot be removed.
      if (admin && view.admins.size <= 1) throw reject("event");
      keepsPqSigner(view.suite, e.userId);
      return;
    }
    case "rotate_org_epoch": {
      if (!kemOk(e.publicKey)) suiteFail();
      if (e.epoch !== (view.scope(view.orgScope)?.epoch ?? 0) + 1) throw reject("event");
      return;
    }
    case "create_scope": {
      if (!kemOk(e.publicKey)) suiteFail();
      if (e.epoch !== 1 || e.scope.length === 0 || e.scope === view.orgScope || view.scope(e.scope) !== undefined) throw reject("event");
      return;
    }
    case "rotate_scope_epoch": {
      if (!kemOk(e.publicKey)) suiteFail();
      const cur = e.scope === view.orgScope ? undefined : view.scope(e.scope);
      if (!cur || e.epoch !== cur.epoch + 1) throw reject("event");
      return;
    }
    case "legacy_import": {
      if (!view.scope(e.scope)?.hasEpoch(e.epoch)) throw reject("event");
      return;
    }
    default:
      throw reject("event");
  }
}

type OrgReset = Extract<OrgEvent, { type: "recovery_reset" }>;

/**
 * The shape of an org reset's approvals: approvers named once, never the creator, one signer each after the new root
 * and the creator. Shared by the client and the server.
 */
export function checkResetShape(link: ParsedLink, e: OrgReset): void {
  const reject = (reason: E2eeSigchainReason) => sigchainInvalid("org", reason, link.seq);
  // `replaces` names the head of the generation right before this one, whatever history the caller holds (first
  // contact included: the reset alert must not show an inconsistent reference).
  const r = e.replaces;
  if (r.chainGen !== link.chainGen - 1 || !Number.isSafeInteger(r.seq) || r.seq < 1) throw reject("linkage");
  if (new Set(e.approvers).size !== e.approvers.length || e.approvers.includes(e.creatorUserId)) throw reject("event");
  if (link.signers.length !== 2 + e.approvers.length) throw reject("signature");
}

/**
 * The votes of an org reset against the admins of the generation it replaces: each approver (an admin there, else
 * `E2eeSigchainInvalid { reason: "quorum" }`) and the creator when they were an admin there with the same Master
 * Identity Key. `keys`: the approvers' keys (signers 3..n of the link); `met`: a strict majority of those admins.
 * Shared by the client (`previous`) and the server (`org_state`).
 */
export function resetQuorum(admins: ReadonlyMap<string, { readonly masterKey: SignatureKey }>, e: OrgReset, seq = 1): { keys: SignatureKey[]; votes: number; met: boolean } {
  const keys: SignatureKey[] = [];
  // One vote per distinct Master Identity Key (its `keyId`), not per user id: two admin ids that share one key are
  // one holder, so one vote. `keys` stays one per approver (signer i + 2 ↔ approver i, checked by the caller).
  const voters = new Set<string>();
  for (const id of e.approvers) {
    const a = admins.get(id);
    if (!a) throw sigchainInvalid("org", "quorum", seq);
    keys.push(a.masterKey);
    voters.add(hex(signingKeyId(a.masterKey)));
  }
  const creator = admins.get(e.creatorUserId);
  if (creator && sameKey(creator.masterKey, e.creatorMasterKey)) voters.add(hex(signingKeyId(creator.masterKey)));
  const votes = voters.size;
  return { keys, votes, met: votes * 2 > admins.size };
}

// ------------------------------------------------------------------------------------- signed reset veto

const VETO_LABEL = "ember-e2ee:v1:org-reset-veto";
/** The veto's own signing context: a veto signature is never a link signature, nor the reverse. */
const VETO_CONTEXT = "ember-e2ee:v1:org-reset-veto";
const VETO: Kind = { struct: [["orgId", "id"], ["chainGen", "u64"], ["resetHash", "hash"], ["time", "u64"], ["signer", SIGNER]] };

/**
 * A chain admin's veto of an org reset held for the install's veto window (`orgResetWithoutQuorum`): the canonical
 * encoding (`codec.ts`) of `"ember-e2ee:v1:org-reset-veto" ‖ orgId ‖ chainGen ‖ resetHash ‖ time ‖ signer`, and the
 * signer's signature over it under the context `"ember-e2ee:v1:org-reset-veto"`. `chainGen` is the generation the
 * reset would replace (the current one), `resetHash` the held reset's link hash, `signer` the root key or an admin's
 * Master Identity Key of that generation. It authenticates by the chain alone: no Better Auth role is involved.
 */
export type SignedResetVeto = { body: Uint8Array; sig: Uint8Array };
export type ParsedResetVeto = { orgId: string; chainGen: number; resetHash: Bytes; time: number; signer: LinkSignerRef; body: Bytes; sig: Bytes };

export type SignResetVetoInput = { orgId: string; chainGen: number; resetHash: Uint8Array; time: number; signer: LinkSigner };

/** Signs a veto of the held reset `resetHash` of the org's generation `chainGen` (see `SignedResetVeto`). */
export function signResetVeto(input: SignResetVetoInput): SignedResetVeto {
  if (!idFits(input.orgId) || input.orgId.length === 0) throw invalidInput("id", "length");
  if (!Number.isSafeInteger(input.chainGen) || input.chainGen < 1) throw invalidInput("event", "format");
  const pub = { suite: input.signer.suite, publicKey: signingPublicKey(input.signer.suite, input.signer.secretKey) };
  const body = codecGuard(
    () =>
      encodeLabeled(VETO_LABEL, VETO, {
        orgId: input.orgId,
        chainGen: input.chainGen,
        resetHash: input.resetHash,
        time: input.time,
        signer: { suite: pub.suite, keyId: signingKeyId(pub) },
      }),
    () => invalidInput("event", "format"),
  );
  return { body, sig: sign(input.signer.suite, input.signer.secretKey, VETO_CONTEXT, body) };
}

/** Parses a veto (canonical body, a signature of its signer's size). Authenticates nothing. `E2eeSigchainInvalid { format }`. */
export function parseResetVeto(veto: SignedResetVeto): ParsedResetVeto {
  const bad = () => sigchainInvalid("org", "format");
  if (typeof veto !== "object" || veto === null) throw bad();
  let body: unknown;
  let sig: unknown;
  try {
    body = veto.body;
    sig = veto.sig;
  } catch {
    throw bad();
  }
  if (!(body instanceof Uint8Array) || !(sig instanceof Uint8Array)) throw bad();
  const b = new Uint8Array(body);
  const h = codecGuard(() => decodeLabeled(VETO_LABEL, VETO, b) as Record<string, unknown>, bad);
  const signer = h.signer as LinkSignerRef;
  const orgId = h.orgId as string;
  const chainGen = h.chainGen as number;
  if (typeof orgId !== "string" || orgId.length === 0 || !Number.isSafeInteger(chainGen) || chainGen < 1) throw bad();
  if (sig.length !== signatureLength(signer.suite)) throw bad();
  return { orgId, chainGen, resetHash: h.resetHash as Bytes, time: h.time as number, signer, body: b, sig: new Uint8Array(sig) };
}

/**
 * Verifies a veto against the org's CURRENT generation (`view`: its root key and admins) and the held reset it must
 * name: the same org (`entity`), generation and reset hash (`linkage`), a signer the chain authorizes (`orgSigner`:
 * the root key or an admin's Master Identity Key, `unauthorized`), of the suite the policy demands (`suite`), and its
 * signature (`signature`). Shared by the server (`org.vetoReset`) and any client that checks one. Throws
 * `E2eeSigchainInvalid`.
 */
export function verifyResetVeto(
  view: Pick<OrgRulesView, "rootKey" | "rootKeyId" | "admins"> & { readonly suite?: SignatureSuite },
  veto: SignedResetVeto,
  expected: { orgId: string; chainGen: number; resetHash: Uint8Array },
): ParsedResetVeto {
  const v = parseResetVeto(veto);
  if (v.orgId !== expected.orgId) throw sigchainInvalid("org", "entity");
  if (v.chainGen !== expected.chainGen || !(expected.resetHash instanceof Uint8Array) || expected.resetHash.length !== HASH_LENGTH || !constantTimeEqual(v.resetHash, expected.resetHash)) throw sigchainInvalid("org", "linkage");
  const key = orgSigner(view, v.signer.keyId);
  if (!key || key.suite !== v.signer.suite) throw sigchainInvalid("org", "unauthorized");
  if (view.suite === "pq-hybrid" && key.suite !== "pq-hybrid") throw sigchainInvalid("org", "suite");
  if (!verify(key.suite, key.publicKey, VETO_CONTEXT, v.body, v.sig)) throw sigchainInvalid("org", "signature");
  return v;
}

/** The client's in-memory state as the rules' view (one view per replay: it reads `s` as it changes). */
function rulesViewOf(s: MutableOrgState): OrgRulesView {
  return {
    orgScope: s.orgScope,
    rootKey: s.rootKey,
    rootKeyId: s.rootKeyId,
    admins: s.admins,
    get suite() {
      return s.policy.suite;
    },
    member: (id) => s.members.get(id),
    removed: (id) => s.removed.has(id),
    scope: (name) => {
      const sc = s.scopes.get(name);
      return sc && { epoch: sc.epoch, hasEpoch: (n: number) => sc.epochs.has(n) };
    },
  };
}

/** Applies an ordinary link `checkOrgLink` accepted to the client's state. */
function applyOrgEvent(s: MutableOrgState, link: ParsedLink): void {
  const e = link.event as OrgEvent;
  const epochOf = (scope: string, corporate: boolean, epoch: number, publicKey: KemKey) => {
    const cur = s.scopes.get(scope);
    if (cur) {
      cur.epoch = epoch;
      cur.publicKey = copyKey(publicKey);
      cur.epochs.set(epoch, copyKey(publicKey));
    } else s.scopes.set(scope, { scope, corporate, epoch, publicKey: copyKey(publicKey), epochs: new Map([[epoch, copyKey(publicKey)]]), createdSeq: link.seq });
  };
  switch (e.type) {
    case "set_policy": {
      const p: OrgPolicy = { enabled: e.enabled, modules: e.modules === "all" ? "all" : [...e.modules], suite: e.suite, verificationMode: e.verificationMode, adminRecovery: e.adminRecovery };
      if (e.recoveryKey) p.recoveryKey = copyKey(e.recoveryKey);
      s.policy = p;
      s.policySeq = link.seq;
      s.policyHash = link.hash;
      break;
    }
    case "add_admin":
      s.admins.set(e.userId, { userId: e.userId, masterKey: copyKey(e.masterKey), keyId: signingKeyId(e.masterKey), sinceSeq: link.seq });
      break;
    case "remove_admin":
      s.admins.delete(e.userId);
      break;
    case "add_member_key":
      s.removed.delete(e.userId);
      s.members.set(e.userId, { userId: e.userId, userKey: copyKey(e.userKey), keyVersion: e.keyVersion, masterKey: copyKey(e.masterKey), masterKeyId: signingKeyId(e.masterKey), sinceSeq: link.seq });
      break;
    case "remove_member":
      s.members.delete(e.userId);
      s.admins.delete(e.userId);
      s.removed.add(e.userId);
      break;
    case "rotate_org_epoch":
      epochOf(s.orgScope, true, e.epoch, e.publicKey);
      break;
    case "create_scope":
      epochOf(e.scope, e.corporate, e.epoch, e.publicKey);
      break;
    case "rotate_scope_epoch":
      epochOf(e.scope, false, e.epoch, e.publicKey);
      break;
    case "legacy_import":
      s.legacyImports.push({ table: e.table, scope: e.scope, epoch: e.epoch, root: new Uint8Array(e.root), seq: link.seq });
      break;
    default:
      break;
  }
}

/** Verifies an org's sigchain (every link of its latest generation) against the pin. See the module comment. */
export function verifyOrgSigchain(links: readonly SignedLink[], options: VerifyOrgOptions): VerifiedOrgChain {
  return verifyOrg(links, options, false);
}

function verifyOrg(links: readonly SignedLink[], options: VerifyOrgOptions, asPrevious: boolean, prevState?: ReplacedGeneration, replacesAhead = false): VerifiedOrgChain {
  const { orgId, pin } = options;
  const { parsed, check } = parseGeneration("org", orgId, links, pin);
  const pinned = pin?.pinnedPolicy;
  const accept = options.acceptPolicyChange;
  // The pinned suite stays the floor of every link after the pin until the user confirms the change that lowers it:
  // the LAST `set_policy` served, the one the final policy check compares (a confirmed earlier change, or one that
  // weakens nothing, never lifts it for the links after it).
  let floor = pinned?.suite === "pq-hybrid";
  let lastPolicyAt = -1;
  for (const [i, l] of parsed.entries()) if (l.event.type === "set_policy") lastPolicyAt = i;
  let withheldFrom: number | undefined;
  let state: MutableOrgState | undefined;
  let view: OrgRulesView | undefined;
  for (const [i, link] of parsed.entries()) {
    assertLinked("org", parsed, i, pin, check);
    const e = link.event as OrgEvent;
    const reject = (reason: E2eeSigchainReason) => sigchainInvalid("org", reason, link.seq);
    if (link.seq === 1) {
      if (e.type !== "org_init" && e.type !== "recovery_reset") throw reject("event");
      // The payload names the org: it must be the org the link is for and the org the caller expects.
      if (e.orgId !== orgId || link.entity !== orgId) throw reject("entity");
      if (e.type === "recovery_reset") {
        const approvers = resetApprovers(link, e, options, check, prevState, replacesAhead);
        // Without the previous generation the approvers' keys are unknown: only the new root and the creator are
        // verified here, and the reset is taken only with `acceptReset` (out of band in `strict`).
        if (approvers) verifySigners(link, [e.orgRootKey, e.creatorMasterKey, ...approvers], "signature");
        else verifySigners(link, [e.orgRootKey, e.creatorMasterKey], "signature", true);
      } else verifySigners(link, [e.orgRootKey, e.creatorMasterKey], "signature");
      const rootKeyId = signingKeyId(e.orgRootKey);
      if (options.expectRootKeyId !== undefined && !(options.expectRootKeyId.length === HASH_LENGTH && constantTimeEqual(options.expectRootKeyId, rootKeyId))) throw reject("root");
      if (options.creatorMasterKey !== undefined && !sameKey(options.creatorMasterKey, e.creatorMasterKey)) throw reject("creator");
      state = {
        orgId,
        chainGen: link.chainGen,
        seq: 1,
        head: link.hash,
        rootKey: copyKey(e.orgRootKey),
        rootKeyId,
        creatorUserId: e.creatorUserId,
        admins: new Map([[e.creatorUserId, { userId: e.creatorUserId, masterKey: copyKey(e.creatorMasterKey), keyId: signingKeyId(e.creatorMasterKey), sinceSeq: 1 }]]),
        members: new Map(),
        removed: new Set(),
        policy: defaultPolicy(e.orgRootKey.suite),
        policySeq: 1,
        policyHash: link.hash,
        orgScope: `org:${orgId}`,
        scopes: new Map(),
        legacyImports: [],
        ...(e.type === "recovery_reset" ? { replaces: e.replaces } : {}),
      };
      view = rulesViewOf(state);
      continue;
    }
    const s = state!;
    const afterPin = pin !== undefined && (check.reset || link.seq > pin.lastSeq);
    // `pqOnly`: the chain's own policy, or the pinned floor. A link that misses only the floor (the chain itself went
    // classic) is withheld, not refused: the user still sees the `policyChanged` to confirm.
    const floorOnly = floor && afterPin && s.policy.suite !== "pq-hybrid";
    try {
      checkOrgLink(view!, link, {
        pqOnly: s.policy.suite === "pq-hybrid" || floorOnly,
        ...(floorOnly
          ? {
              onSuite: (): never => {
                throw new Withheld();
              },
            }
          : {}),
      });
    } catch (x) {
      if (!(x instanceof Withheld)) throw x;
      withheldFrom = link.seq;
      break;
    }
    applyOrgEvent(s, link);
    // Only the confirmed change that is the final policy lifts the floor (from here on).
    if (e.type === "set_policy" && i === lastPolicyAt && accept !== undefined && acceptanceNames(accept, link)) floor = false;
    s.seq = link.seq;
    s.head = link.hash;
  }
  const s = state!;
  const mode = pinned?.verificationMode ?? s.policy.verificationMode;
  // The previous generation of a reset is judged by the reset's own acceptance (and quorum), not on its own.
  if (!asPrevious) acceptGeneration("org", check, s.chainGen, s.rootKeyId, mode, options.acceptReset);

  // Anti-downgrade of the policy.
  let status: VerifiedOrgChain["status"] = "ok";
  let effectivePolicy = s.policy;
  let pinnedPolicy = s.policy;
  let policyChange: PolicyChange | undefined;
  if (pinned) {
    const change = comparePolicies(pinned, s.policy);
    if (change.fields.length > 0) {
      policyChange = { ...change, chainGen: s.chainGen, seq: s.policySeq, hash: new Uint8Array(s.policyHash) };
      const accepted = accept !== undefined && acceptanceNames(accept, { chainGen: s.chainGen, seq: s.policySeq, hash: s.policyHash });
      if (change.weakening && !accepted) {
        status = "policyChanged";
        effectivePolicy = pinned;
        pinnedPolicy = pinned;
      }
    }
  }
  return {
    state: s,
    status,
    effectivePolicy: clonePolicy(effectivePolicy),
    ...(policyChange ? { policyChange } : {}),
    ...(withheldFrom !== undefined ? { withheldFrom } : {}),
    pin: { chain: "org", entity: orgId, chainGen: s.chainGen, lastSeq: s.seq, lastHash: s.head, rootKeyId: s.rootKeyId, pinnedPolicy: clonePolicy(pinnedPolicy) },
    firstContact: check.firstContact,
    reset: check.reset,
    chainGen: s.chainGen,
    ...(s.replaces ? { replaces: s.replaces } : {}),
  };
}

/** Whether `a` confirms the link at `l`: same generation, position and hash (constant time). */
function acceptanceNames(a: PolicyAcceptance, l: { chainGen: number; seq: number; hash: Uint8Array }): boolean {
  return a.chainGen === l.chainGen && a.seq === l.seq && a.hash instanceof Uint8Array && a.hash.length === HASH_LENGTH && constantTimeEqual(a.hash, l.hash);
}

const clonePolicy = (p: OrgPolicy): OrgPolicy => ({ ...p, modules: p.modules === "all" ? "all" : [...p.modules], ...(p.recoveryKey ? { recoveryKey: copyKey(p.recoveryKey) } : {}) });

/** The replaced generation as a reset's approvals are counted against: its head and its admins. */
type ReplacedGeneration = { chainGen: number; seq: number; head: Uint8Array; admins: ReadonlyMap<string, { readonly masterKey: SignatureKey }> };

/**
 * For a reset: `replaces` must extend the pin, and with `previous` (verified against the pin when it is of that
 * generation) the approvers' keys, each an admin of that generation, a strict majority of them, and `replaces` its
 * verified head. Returns null without `previous`.
 */
function resetApprovers(link: ParsedLink, e: OrgReset, options: VerifyOrgOptions, check: GenerationCheck, prevState?: ReplacedGeneration, replacesAhead = false): SignatureKey[] | null {
  const reject = (reason: E2eeSigchainReason) => sigchainInvalid("org", reason, link.seq);
  checkResetShape(link, e);
  const pin = check.reset ? options.pin : undefined;
  if (!options.previous && !prevState) {
    // Without the replaced generation, the only head the caller can vouch for is the pinned one.
    if (pin && !replacesFollowsPin(e.replaces, pin, !replacesAhead)) throw reject("not-extending");
    return null;
  }
  const prevGen = link.chainGen - 1;
  let prev: ReplacedGeneration & { withheld: boolean };
  if (prevState) prev = { ...prevState, withheld: false };
  else {
    const v = verifyOrg(options.previous!, { orgId: options.orgId, ...(pin && pin.chainGen === prevGen ? { pin } : {}) }, true);
    prev = { chainGen: v.state.chainGen, seq: v.state.seq, head: v.state.head, admins: v.state.admins, withheld: v.withheldFrom !== undefined };
  }
  if (prev.chainGen !== prevGen) throw reject("quorum");
  // Key Transparency's checkpoint (`extendSigchain` with `replacesAhead`, never a client's `previous`): a link of the
  // checkpoint's generation after its head (never admitted) is taken, the quorum still counted against its admins.
  const ahead = replacesAhead && prevState !== undefined && e.replaces.chainGen === prev.chainGen && e.replaces.seq > prev.seq;
  if (!ahead && !(e.replaces.chainGen === prev.chainGen && e.replaces.seq === prev.seq && e.replaces.hash.length === HASH_LENGTH && constantTimeEqual(e.replaces.hash, prev.head))) {
    // The replaced generation stops at a withheld link (a weakening policy change its pin has not confirmed): its
    // real head is unknown here, and the cause is that decision, not the approvals. `previous` takes no
    // `acceptPolicyChange`: verify that generation as the current chain with its pin and the confirmation, keep the
    // returned pin and retry the reset with it.
    throw reject(prev.withheld ? "policy" : "quorum");
  }
  // The new generation's creator co-signs too: they count when they were an admin of the replaced generation with the
  // same Master Identity Key.
  const q = resetQuorum(prev.admins, e, link.seq);
  if (!q.met) throw reject("quorum");
  return q.keys;
}

/** The modules a policy encrypts: none (E2EE off), every one, or a list. */
const coverage = (p: OrgPolicy): "none" | "all" | readonly string[] => (!p.enabled ? "none" : p.modules);

/** What differs between a pinned policy and a new one, and whether the change relaxes a guarantee. */
export function comparePolicies(pinned: OrgPolicy, next: OrgPolicy): { fields: (keyof OrgPolicy)[]; weakening: boolean } {
  const fields: (keyof OrgPolicy)[] = [];
  let weakening = false;
  if (pinned.enabled !== next.enabled) fields.push("enabled");
  const sameModules = pinned.modules === "all" || next.modules === "all" ? pinned.modules === next.modules : pinned.modules.length === next.modules.length && pinned.modules.every((m) => (next.modules as string[]).includes(m));
  if (!sameModules) fields.push("modules");
  // Any module encrypted before and not after (E2EE off, "all" → a list, a name dropped) relaxes the policy.
  const before = coverage(pinned);
  const after = coverage(next);
  if (before !== "none" && (after === "none" || (after !== "all" && (before === "all" || before.some((m) => !after.includes(m)))))) weakening = true;
  if (pinned.suite !== next.suite) {
    fields.push("suite");
    if (pinned.suite === "pq-hybrid") weakening = true;
  }
  if (pinned.verificationMode !== next.verificationMode) {
    fields.push("verificationMode");
    if (pinned.verificationMode === "strict") weakening = true;
  }
  if (pinned.adminRecovery !== next.adminRecovery) {
    fields.push("adminRecovery");
    if (next.adminRecovery) weakening = true;
  }
  const rk = (p: OrgPolicy) => (p.recoveryKey ? `${p.recoveryKey.kem}:${hex(p.recoveryKey.publicKey)}` : "");
  if (rk(pinned) !== rk(next)) {
    fields.push("recoveryKey");
    // A new escrow key is a new party able to read corporate scopes.
    if (next.recoveryKey) weakening = true;
  }
  return { fields, weakening };
}

/**
 * Whether the client may write `module` in clear for this org: only when the policy it enforces (`effectivePolicy`,
 * never the server's word) has E2EE off, or names its modules and `module` is not one of them (`"all"`: none is in
 * clear). A pinned org whose chain the server stops serving fails verification (`rollback`/`empty`) before this is
 * asked.
 */
export function plaintextAllowed(verified: Pick<VerifiedOrgChain, "effectivePolicy">, module?: string): boolean {
  const p = verified.effectivePolicy;
  if (!p.enabled) return true;
  if (p.modules === "all") return false;
  return module !== undefined && !p.modules.includes(module);
}

/**
 * The inspection view of a verified org (docs/design/e2ee.md §1.1: every relaxation of strict zero-trust is shown):
 * the policy in force, whether admin recovery (escrow) is on and with which key, the admins, the scopes and epochs.
 */
export function inspectOrg(verified: VerifiedOrgChain): {
  orgId: string;
  chainGen: number;
  seq: number;
  rootKeyId: string;
  status: VerifiedOrgChain["status"];
  policy: OrgPolicy;
  adminRecovery: { enabled: boolean; recoveryKeyId?: string; corporateScopes: string[] };
  admins: string[];
  members: string[];
  scopes: { scope: string; epoch: number; corporate: boolean }[];
} {
  const s = verified.state;
  const p = verified.effectivePolicy;
  return {
    orgId: s.orgId,
    chainGen: s.chainGen,
    seq: s.seq,
    rootKeyId: hex(s.rootKeyId),
    status: verified.status,
    policy: clonePolicy(p),
    adminRecovery: {
      enabled: p.adminRecovery,
      ...(p.recoveryKey ? { recoveryKeyId: hex(sha256(concat(utf8("ember-e2ee:v1:kem-key-id"), Uint8Array.of(0), utf8(p.recoveryKey.kem), Uint8Array.of(0), p.recoveryKey.publicKey))) } : {}),
      corporateScopes: [...s.scopes.values()].filter((x) => x.corporate).map((x) => x.scope),
    },
    admins: [...s.admins.keys()].sort(),
    members: [...s.members.keys()].sort(),
    scopes: [...s.scopes.values()].map((x) => ({ scope: x.scope, epoch: x.epoch, corporate: x.corporate })),
  };
}

// ------------------------------------------------------------------------- checkpoints (Key Transparency)

/**
 * The compact state of a verified chain at its head: exactly what the rules read to verify the links AFTER it, so a
 * Key Transparency witness (and the log, before publishing) verifies each link once, from the state at the last
 * admitted head, instead of the whole generation at every update (PR 9, docs/design/e2ee.md §10.5). Plain,
 * deterministic data (sorted arrays, no `Map`): the keys that can still sign (the Master Identity Key; the root key
 * and the admins) and, for everything else, only what a rule checks (a device's suite and whether it is revoked; a
 * member's key version; a scope's epoch, its epochs being `1..epoch`).
 */
export type UserCheckpoint = {
  chain: "user";
  entity: string;
  chainGen: number;
  seq: number;
  head: Bytes;
  masterKey: SignatureKey;
  /** `keyId` of the generation's root (its first link's Master Identity Key). */
  rootKeyId: Bytes;
  userKeyVersion: number;
  /** `[deviceId, suite, revoked]`, by id. */
  devices: [string, SignatureSuite, boolean][];
};
export type OrgCheckpoint = {
  chain: "org";
  entity: string;
  chainGen: number;
  seq: number;
  head: Bytes;
  rootKey: SignatureKey;
  creatorUserId: string;
  /** The suite of the policy in force. */
  suite: SignatureSuite;
  /** `[userId, masterKey]`, by id. */
  admins: [string, SignatureKey][];
  /** `[userId, keyVersion]`, by id. */
  members: [string, number][];
  removed: string[];
  /** `[scope, epoch]`, by name (the org's own scope included). */
  scopes: [string, number][];
};
export type SigchainCheckpoint = UserCheckpoint | OrgCheckpoint;

const byId = <T extends [string, ...unknown[]]>(xs: T[]): T[] => xs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/** The checkpoint of a verified chain at the head it verified to. */
export function sigchainCheckpoint(v: VerifiedUserChain | VerifiedOrgChain): SigchainCheckpoint {
  const st = v.state;
  if ("userId" in st) {
    return {
      chain: "user",
      entity: st.userId,
      chainGen: st.chainGen,
      seq: st.seq,
      head: new Uint8Array(st.head) as Bytes,
      masterKey: copyKey(st.masterKey),
      rootKeyId: new Uint8Array(st.rootKeyId) as Bytes,
      userKeyVersion: st.userKeyVersion,
      devices: byId([...st.devices.values()].map((d): [string, SignatureSuite, boolean] => [d.deviceId, d.signingKey.suite, d.revoked])),
    };
  }
  return {
    chain: "org",
    entity: st.orgId,
    chainGen: st.chainGen,
    seq: st.seq,
    head: new Uint8Array(st.head) as Bytes,
    rootKey: copyKey(st.rootKey),
    creatorUserId: st.creatorUserId,
    suite: st.policy.suite,
    admins: byId([...st.admins.values()].map((a): [string, SignatureKey] => [a.userId, copyKey(a.masterKey)])),
    members: byId([...st.members.values()].map((m): [string, number] => [m.userId, m.keyVersion])),
    removed: [...st.removed].sort(),
    scopes: byId([...st.scopes.values()].map((x): [string, number] => [x.scope, x.epoch])),
  };
}

export type ExtendSigchainOptions = {
  /**
   * A new generation (`recovery_reset`, or a first entry above generation 1) is taken: the caller authorized it its
   * own way (the witness: the IdP assertion of a user, the replaced generation's quorum of an org).
   */
  acceptReset?: boolean;
  /** An org reset is taken without the quorum of the checkpoint's admins (the install's `orgResetWithoutQuorum`). */
  withoutQuorum?: boolean;
  /**
   * A user reset may skip generations the checkpoint never held (theirs were never admitted: Key Transparency's
   * recovery of a blocked reset). Its `replaces` is then not checked against the checkpoint. An org reset skips only
   * with `withoutQuorum` too (the install's valve: no admins to count the skipped generation's quorum against).
   */
  allowSkip?: boolean;
  /**
   * An org reset's `replaces` may name a link of the checkpoint's generation AFTER its head (links never admitted: Key
   * Transparency's way out of a generation blocked midway); the quorum is still counted against the checkpoint's
   * admins. A client verifier never sets it (it checks `replaces` against the replaced generation it verified).
   */
  replacesAhead?: boolean;
  /** Stop at the first bad signature (no secret on a server or witness). */
  earlyExit?: boolean;
};

/**
 * Extends `cp` with the links right after it, by the verifiers' own rules (`checkUserLink` / `checkOrgLink` for an
 * ordinary link; `verifyUserSigchain` / `verifyOrgSigchain` for a generation's first links, with `cp` as the pin and,
 * for an org reset, its admins as the replaced generation's): the next links of its generation, or the first links of
 * the next one (a reset), or, from `null`, a chain's first links. Returns the checkpoint at the last link; throws
 * `E2eeSigchainInvalid` (or `E2eeSigchainReset` for a new generation without `acceptReset`). The same verdict as
 * verifying the whole generation (property test: test/kt-checkpoint.test.ts), at the cost of the new links only.
 */
export function extendSigchain(cp: SigchainCheckpoint | null, chain: SigchainName, entity: string, links: readonly SignedLink[], o: ExtendSigchainOptions = {}): SigchainCheckpoint {
  const r = extendSigchainPrefix(cp, chain, entity, links, o);
  if (!r.ok) throw r.error;
  return r.checkpoint;
}

/** A link `mark` named first, and the checkpoint just before it (null: it is the first of the links). */
export type SigchainMark = { seq: number; checkpoint: SigchainCheckpoint | null };

/**
 * `extendSigchainPrefix`'s verdict: the checkpoint after every link, or the refusal with the checkpoint after the last
 * link before the refused one (`prefix`, null when the first is refused), that link's position in `links`
 * (`failedIndex`: what was verified is `links[0..failedIndex]`, whatever seq the link declares) and its seq when known
 * (an unparseable link: the seq it should have). Both carry the first link `mark` named (null: none).
 */
export type SigchainExtension =
  | { ok: true; checkpoint: SigchainCheckpoint; marked: SigchainMark | null }
  | { ok: false; error: unknown; failedIndex: number; failedSeq?: number; prefix: SigchainCheckpoint | null; marked: SigchainMark | null };

/**
 * `extendSigchain` in ONE pass that keeps what it verified: on a refused link, the checkpoint of the links before it
 * (Key Transparency maps that prefix without verifying it again); and, with `mark` (called on every link in order,
 * before it is applied, with the checkpoint before it built on demand, until it returns true), the checkpoint just
 * before the first link it names (the batch measures there the real size of the checkpoint it cuts at). A generation's first link is verified by itself (the verifier, `openGeneration`),
 * the rest as its extension: the same verdict as all at once (test/kt-checkpoint.test.ts, any chunking).
 */
export function extendSigchainPrefix(
  cp: SigchainCheckpoint | null,
  chain: SigchainName,
  entity: string,
  links: readonly SignedLink[],
  o: ExtendSigchainOptions & { mark?: (link: ParsedLink, before: () => SigchainCheckpoint | null) => boolean } = {},
): SigchainExtension {
  const track: Track = { prefix: null, marked: null, failedAt: 0, ...(o.mark ? { mark: o.mark } : {}) };
  // The position in `links` of the link being checked (the refused one when it throws), and the seq an unparseable
  // link should have had (its own is unknown).
  let pos = 0;
  let expectedSeq: number | undefined;
  try {
    if (!Array.isArray(links) || links.length === 0) throw sigchainInvalid(chain, "empty");
    if (cp !== null && (cp.chain !== chain || cp.entity !== entity)) throw invalidInput("pin", "mismatch");
    const first = parseSigchainLink(links[0]!, chain);
    let base: SigchainCheckpoint;
    let rest: readonly SignedLink[];
    let firstOfRest: ParsedLink | null;
    if (first.seq === 1) {
      if (track.mark?.(first, () => null) === true) {
        track.marked = { seq: first.seq, checkpoint: null };
        delete track.mark;
      }
      base = openGeneration(cp, chain, entity, links.slice(0, 1), first, o);
      track.prefix = base;
      pos = 1;
      rest = links.slice(1);
      firstOfRest = null;
    } else {
      if (!cp) throw sigchainInvalid(chain, "rollback", first.seq);
      base = cp;
      rest = links;
      firstOfRest = first;
    }
    if (rest.length === 0) return { ok: true, checkpoint: base, marked: track.marked };
    // Parsing, numbering and hash chain from the checkpoint's head, link by link (its pin's rules: a link not extending
    // it is refused). The links before the first that does not parse or extend are still verified (their prefix is
    // kept), then it is refused.
    const offset = pos;
    const parsed: ParsedLink[] = [];
    let refusal: unknown = null;
    let good = rest.length;
    for (const [i, l] of rest.entries()) {
      let p: ParsedLink;
      try {
        p = i === 0 && firstOfRest ? firstOfRest : parseSigchainLink(l, chain);
      } catch (x) {
        refusal = x;
        expectedSeq = base.seq + 1 + i;
        good = i;
        break;
      }
      parsed.push(p);
      const prevHash = i === 0 ? base.head : parsed[i - 1]!.hash;
      if (p.entity !== entity) refusal = sigchainInvalid(chain, "entity", p.seq);
      else if (p.chainGen !== base.chainGen || p.seq !== base.seq + 1 + i || p.prevHash === null || !constantTimeEqual(p.prevHash, prevHash)) {
        refusal =
          i === 0 && firstOfRest && p.chainGen === base.chainGen && p.seq <= base.seq
            ? sigchainInvalid(chain, p.seq < base.seq ? "rollback" : "fork", p.seq)
            : sigchainInvalid(chain, "not-extending", Number.isSafeInteger(p.seq) ? p.seq : undefined);
      }
      if (refusal !== null) {
        good = i;
        break;
      }
    }
    let checkpoint: SigchainCheckpoint | null = null;
    try {
      checkpoint = good === 0 ? null : base.chain === "user" ? extendUser(base, parsed.slice(0, good), o, track) : extendOrg(base, parsed.slice(0, good), o, track);
    } catch (x) {
      // An earlier link than the unparseable one was refused: its own seq, not the one the parse pass expected.
      pos = offset + track.failedAt;
      expectedSeq = undefined;
      throw x;
    }
    if (refusal !== null) {
      if (checkpoint) track.prefix = checkpoint;
      pos = offset + good;
      throw refusal;
    }
    return { ok: true, checkpoint: checkpoint!, marked: track.marked };
  } catch (error) {
    const own = isOwnErrorCode(error, "E2eeSigchainInvalid") ? (error as { data?: { seq?: unknown } }).data?.seq : undefined;
    const seq = expectedSeq ?? own;
    return { ok: false, error, failedIndex: pos, ...(typeof seq === "number" ? { failedSeq: seq } : {}), prefix: track.prefix, marked: track.marked };
  }
}

/** What one extension pass keeps: the checkpoint of the links verified so far, the mark, the refused link's index. */
type Track = { prefix: SigchainCheckpoint | null; marked: SigchainMark | null; failedAt: number; mark?: (link: ParsedLink, before: () => SigchainCheckpoint | null) => boolean };

/**
 * Calls `mark` on `link` (until it returns true) with the checkpoint before it (`before`: built only when asked, once),
 * recording that checkpoint when it does.
 */
function markLink(track: Track, link: ParsedLink, build: () => SigchainCheckpoint | null): void {
  if (!track.mark) return;
  let built: { cp: SigchainCheckpoint | null } | null = null;
  const before = () => (built ??= { cp: build() }).cp;
  if (!track.mark(link, before)) return;
  track.marked = { seq: link.seq, checkpoint: before() };
  delete track.mark;
}

const pinOfCheckpoint = (cp: SigchainCheckpoint): SigchainPin => ({ chain: cp.chain, entity: cp.entity, chainGen: cp.chainGen, lastSeq: cp.seq, lastHash: cp.head, rootKeyId: cp.chain === "user" ? cp.rootKeyId : signingKeyId(cp.rootKey) });

/** A generation's first links (genesis, a reset, or a first entry above generation 1): the verifier itself. */
function openGeneration(cp: SigchainCheckpoint | null, chain: SigchainName, entity: string, links: readonly SignedLink[], first: ParsedLink, o: ExtendSigchainOptions): SigchainCheckpoint {
  const gen = first.chainGen;
  const e = first.event;
  // The new generation's root: the Master Identity Key of a user's first link, the root key of an org's.
  const root = (e as { masterKey?: SignatureKey; orgRootKey?: SignatureKey })[chain === "user" ? "masterKey" : "orgRootKey"];
  const rootKeyId = root ? signingKeyId(root) : new Uint8Array(HASH_LENGTH);
  const acceptReset = o.acceptReset ? { acceptReset: { chainGen: gen, rootKeyId, verifiedBy: "out-of-band" as const } } : {};
  if (chain === "user") {
    const skip = cp !== null && o.allowSkip === true && gen > cp.chainGen + 1;
    const pin = cp && !skip ? { pin: pinOfCheckpoint(cp) } : {};
    return sigchainCheckpoint(verifyUserSigchain(links, { userId: entity, verificationMode: "strict", ...pin, ...acceptReset }));
  }
  const org = cp as OrgCheckpoint | null;
  const skip = org !== null && o.allowSkip === true && o.withoutQuorum === true && gen > org.chainGen + 1;
  const replaced: ReplacedGeneration | undefined =
    org && gen === org.chainGen + 1 && !o.withoutQuorum ? { chainGen: org.chainGen, seq: org.seq, head: org.head, admins: new Map(org.admins.map(([id, k]) => [id, { masterKey: k }])) } : undefined;
  return sigchainCheckpoint(verifyOrg(links, { orgId: entity, ...(org && !skip ? { pin: pinOfCheckpoint(org) } : {}), ...acceptReset }, false, replaced, o.replacesAhead === true));
}

function extendUser(cp: UserCheckpoint, parsed: readonly ParsedLink[], o: ExtendSigchainOptions, track: Track): UserCheckpoint {
  let masterKey = cp.masterKey;
  let userKeyVersion = cp.userKeyVersion;
  const devices = new Map(cp.devices.map(([id, suite, revoked]) => [id, { suite, revoked }]));
  const view: UserRulesView = {
    get masterKey() {
      return masterKey;
    },
    get userKeyVersion() {
      return userKeyVersion;
    },
    device: (id) => devices.get(id),
  };
  // The checkpoint after `parsed[i - 1]` (the base's own head for i = 0: then the prefix kept so far).
  const at = (i: number): UserCheckpoint | null => {
    if (i === 0) return null;
    const last = parsed[i - 1]!;
    return { ...cp, seq: last.seq, head: new Uint8Array(last.hash) as Bytes, masterKey: copyKey(masterKey), userKeyVersion, devices: byId([...devices].map(([id, d]): [string, SignatureSuite, boolean] => [id, d.suite, d.revoked])) };
  };
  for (const [i, link] of parsed.entries()) {
    markLink(track, link, () => at(i) ?? track.prefix);
    try {
      checkUserLink(view, link, o.earlyExit ? { earlyExit: true } : {});
    } catch (x) {
      track.prefix = at(i) ?? track.prefix;
      track.failedAt = i;
      throw x;
    }
    const e = link.event as UserEvent;
    if (e.type === "add_device") devices.set(e.deviceId, { suite: e.signingKey.suite, revoked: false });
    else if (e.type === "revoke_device") devices.get(e.deviceId)!.revoked = true;
    else if (e.type === "rotate_user_key") userKeyVersion = e.keyVersion;
    else if (e.type === "upgrade_pq") {
      masterKey = copyKey(e.masterKey);
      userKeyVersion = e.keyVersion;
      for (const d of devices.values()) if (!d.revoked && d.suite !== "pq-hybrid") d.revoked = true;
    }
  }
  return at(parsed.length)!;
}

function extendOrg(cp: OrgCheckpoint, parsed: readonly ParsedLink[], o: ExtendSigchainOptions, track: Track): OrgCheckpoint {
  let suite = cp.suite;
  const admins = new Map(cp.admins.map(([id, k]) => [id, { masterKey: k, keyId: signingKeyId(k) }]));
  const members = new Map(cp.members.map(([id, v]) => [id, { keyVersion: v }]));
  const removed = new Set(cp.removed);
  const scopes = new Map(cp.scopes);
  const orgScope = `org:${cp.entity}`;
  const view: OrgRulesView = {
    orgScope,
    rootKey: cp.rootKey,
    rootKeyId: signingKeyId(cp.rootKey),
    admins,
    get suite() {
      return suite;
    },
    member: (id) => members.get(id),
    removed: (id) => removed.has(id),
    scope: (name) => {
      const epoch = scopes.get(name);
      // Epochs are published one by one from 1 (`create_scope` 1, every rotation `+ 1`).
      return epoch === undefined ? undefined : { epoch, hasEpoch: (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= epoch };
    },
  };
  // The checkpoint after `parsed[i - 1]` (the base's own head for i = 0: then the prefix kept so far).
  const at = (i: number): OrgCheckpoint | null => {
    if (i === 0) return null;
    const last = parsed[i - 1]!;
    return {
      ...cp,
      seq: last.seq,
      head: new Uint8Array(last.hash) as Bytes,
      suite,
      admins: byId([...admins].map(([id, a]): [string, SignatureKey] => [id, a.masterKey])),
      members: byId([...members].map(([id, m]): [string, number] => [id, m.keyVersion])),
      removed: [...removed].sort(),
      scopes: byId([...scopes]),
    };
  };
  for (const [i, link] of parsed.entries()) {
    markLink(track, link, () => at(i) ?? track.prefix);
    try {
      checkOrgLink(view, link, o.earlyExit ? { earlyExit: true } : {});
    } catch (x) {
      track.prefix = at(i) ?? track.prefix;
      track.failedAt = i;
      throw x;
    }
    const e = link.event as OrgEvent;
    switch (e.type) {
      case "set_policy":
        suite = e.suite;
        break;
      case "add_admin":
        admins.set(e.userId, { masterKey: copyKey(e.masterKey), keyId: signingKeyId(e.masterKey) });
        break;
      case "remove_admin":
        admins.delete(e.userId);
        break;
      case "add_member_key":
        removed.delete(e.userId);
        members.set(e.userId, { keyVersion: e.keyVersion });
        break;
      case "remove_member":
        members.delete(e.userId);
        admins.delete(e.userId);
        removed.add(e.userId);
        break;
      case "rotate_org_epoch":
        scopes.set(orgScope, e.epoch);
        break;
      case "create_scope":
      case "rotate_scope_epoch":
        scopes.set(e.scope, e.epoch);
        break;
      default:
        break;
    }
  }
  return at(parsed.length)!;
}

/** Hex of a key id, for fingerprints shown to users (the QR/SAS comparison of PR 4 uses the same bytes). */
export const fingerprint = (keyId: Uint8Array): string => hex(keyId);
