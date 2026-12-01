/**
 * The user's side of Org Admin Recovery (docs/design/e2ee.md §6.1.5; the admin's side is `reissueAccess` in
 * `keys.ts`, PR 3). An employee who lost every device AND their Recovery Key starts a new identity (a new generation
 * of their user sigchain with a new Master Key, `recovery_reset`, or a new User Key version, `rotate_user_key`). Then:
 * 1. an admin who verified that chain signs its keys into the org (`memberKeyEvent`: built from the VERIFIED chain,
 *    never from the server's summary row), with the next `keyVersion`;
 * 2. the admin re-seals the corporate scopes for the new key (`reissueAccess` with the Org Recovery Key) and publishes
 *    the keyboxes;
 * 3. the user opens them (`acceptKeyboxes`): each keybox addressed to their CURRENT signed User Key, each secret checked
 *    against the public key the org chain signed for its `(scope, epoch)` (a box the server forged fails), into the
 *    keyring. The same call opens a user's keyboxes after any unlock, not only after a recovery.
 *
 * Two version numbers, on purpose independent: the membership `keyVersion` is the ORG chain's count of a member's
 * keys (each `add_member_key` must exceed the previous one, `checkOrgLink`), while the user chain's `userKeyVersion`
 * is the User Key's derivation input, which starts again at 1 with a new generation (`recovery_reset`). So after a
 * reset the org signs, say, membership version 2 for a User Key of user version 1. What binds a keybox to its member
 * is the membership version (the keybox AAD) and, above all, the PUBLIC KEY the org signed: `acceptKeyboxes` compares
 * the user's key against that public key (constant time), never the two version numbers.
 */
import { constantTimeEqual, zeroize } from "../crypto/bytes.ts";
import type { CryptoProvider } from "../crypto/provider.ts";
import { invalidInput, sigchainInvalid } from "../errors.ts";
import { hpkeSuiteOf, openKeybox, type E2eeKeyring, type KemName, type VerifiedOrgView } from "../keys.ts";
import { collectSigchainPages, parseSigchainLink, signingKeyId, verifyOrgSigchain, type ChainRef, type OrgEvent, type SigchainPage, type VerifiedOrgChain, type VerifiedUserChain } from "../sigchain.ts";

/**
 * The `add_member_key` an admin signs for a user (their current Master Identity Key and User Key, from the VERIFIED
 * chain). `keyVersion` is the org's membership version: above the member's previous one, whatever the user chain's
 * `userKeyVersion` is (see the module comment).
 */
export function memberKeyEvent(verified: Pick<VerifiedUserChain, "state">, keyVersion: number): Extract<OrgEvent, { type: "add_member_key" }> {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) throw invalidInput("keybox", "range");
  const s = verified.state;
  return {
    type: "add_member_key",
    userId: s.userId,
    userKey: { kem: s.userKey.kem, publicKey: new Uint8Array(s.userKey.publicKey) },
    keyVersion,
    masterKey: { suite: s.masterKey.suite, publicKey: new Uint8Array(s.masterKey.publicKey) },
  };
}

/** A keybox row as `E2ee.myKeyboxes` serves it. */
export type ServedKeybox = { chainGen: number; scope: string; epoch: number; recipient: string; wrapped: Uint8Array };

/**
 * Opens the user's keyboxes into `keyring`. `userKey` is the user's secret User Key; its public key must be the one
 * the org signed for them, else nothing is opened (`E2eeInvalidInput { what: "key", reason: "mismatch" }`). Its
 * `keyVersion` (the user chain's) is not compared with the membership version (see the module comment). A box of
 * another generation, recipient, or unknown `(scope, epoch)` is skipped; a forged one throws `E2eeDecryptFailed {
 * stage: "keybox" }` and the keyring is left as it was (all boxes are opened before any is added). Returns how many
 * scope keys were added.
 */
export async function acceptKeyboxes(verified: VerifiedOrgView, o: { userId: string; userKey: { kem: KemName; keyVersion?: number; secretKey: Uint8Array }; boxes: readonly ServedKeybox[]; keyring: E2eeKeyring; provider?: CryptoProvider }): Promise<number> {
  const s = verified.state;
  const m = s.members.get(o.userId);
  if (!m || s.removed.has(o.userId) || m.userKey.kem !== o.userKey.kem) throw invalidInput("key", "mismatch");
  const own = hpkeSuiteOf(o.userKey.kem).kem.publicKeyOf(o.userKey.secretKey);
  if (own.length !== m.userKey.publicKey.length || !constantTimeEqual(own, m.userKey.publicKey)) throw invalidInput("key", "mismatch");
  const opened: { ref: { orgId: string; chainGen: number; scope: string; epoch: number }; secret: Uint8Array; kem: KemName }[] = [];
  try {
    for (const b of o.boxes) {
      if (b.chainGen !== s.chainGen || b.recipient !== `user:${o.userId}`) continue;
      const expect = s.scopes.get(b.scope)?.epochs.get(b.epoch);
      if (!expect) continue;
      const ref = { orgId: s.orgId, chainGen: s.chainGen, scope: b.scope, epoch: b.epoch };
      const secret = await openKeybox({ ...ref, kem: expect.kem, recipient: { kind: "user", userId: o.userId, keyVersion: m.keyVersion, kem: m.userKey.kem } }, b.wrapped, { kem: o.userKey.kem, secretKey: o.userKey.secretKey }, expect, o.provider ? { provider: o.provider } : {});
      opened.push({ ref, secret, kem: expect.kem });
    }
    for (const x of opened) o.keyring.addScope(x.ref, x.secret, x.kem);
    return opened.length;
  } finally {
    for (const x of opened) zeroize(x.secret);
  }
}

/** The most generations `loadHistoricalKeyboxes` walks back by default, and the most keybox pages per generation. */
const HISTORY_DEFAULT_GENERATIONS = 8;
const HISTORY_MAX_PAGES = 4096;

export type HistoricalKeyboxesInput = {
  /** The org's CURRENT generation, verified (`verifyOrgSigchain` with the pin and `acceptReset`): its `replaces` anchors the walk. */
  current: Pick<VerifiedOrgChain, "state">;
  /** One page of generation `chainGen` from `fromSeq` (`E2ee.orgLinksOf(ctx, orgId, { chainGen, fromSeq })`). */
  fetchLinks: (chainGen: number, fromSeq: number) => Promise<SigchainPage | null> | SigchainPage | null;
  /** One page of the caller's keyboxes of generation `chainGen` (`E2ee.myKeyboxes(ctx, { chainGen, after })`). */
  fetchKeyboxes: (chainGen: number, after: unknown) => Promise<{ boxes: readonly ServedKeybox[]; next: unknown }>;
  userId: string;
  /** The user's secret User Keys (current and older versions): each generation uses the one its chain signed for them. */
  userKeys: readonly { kem: KemName; secretKey: Uint8Array }[];
  keyring: E2eeKeyring;
  /** How many generations to walk back (default 8). */
  maxGenerations?: number;
  provider?: CryptoProvider;
};

/**
 * Loads the user's keyboxes of the org's OLDER generations (after one or more `recovery_reset`s) into `keyring`, to
 * READ history (`E2eeKeyring.resolver({ fallbackOlder })`, `E2eeClient`'s `historicalGenerations`); nothing is ever
 * sealed under them. Walks `current.state.replaces` backwards: each replaced generation is fetched whole, verified as a
 * chain (its own rules and signatures) AND anchored: its head must be exactly the `(seq, hash)` the newer generation's
 * verified reset names (`E2eeSigchainInvalid { reason: "linkage" }` otherwise), so the server cannot substitute
 * another history. Its keyboxes are then opened like `acceptKeyboxes` does (each secret checked against the public key
 * that generation signed for its `(scope, epoch)`; a forged box throws and that generation adds nothing). A generation
 * where the user was no member, or none of `userKeys` is the key it signed for them, adds nothing and the walk goes on.
 * Returns, newest first, how many scope secrets each generation added.
 */
export async function loadHistoricalKeyboxes(o: HistoricalKeyboxesInput): Promise<{ chainGen: number; added: number }[]> {
  const max = o.maxGenerations ?? HISTORY_DEFAULT_GENERATIONS;
  if (!Number.isSafeInteger(max) || max < 1) throw invalidInput("keybox", "range");
  const orgId = o.current.state.orgId;
  const out: { chainGen: number; added: number }[] = [];
  let anchor: ChainRef | undefined = o.current.state.replaces;
  while (anchor && out.length < max) {
    const gen = anchor.chainGen;
    const page = await collectSigchainPages("org", (fromSeq) => o.fetchLinks(gen, fromSeq));
    if (!page || page.chainGen !== gen || page.links.length < anchor.seq) throw sigchainInvalid("org", "linkage");
    const links = page.links.slice(0, anchor.seq);
    // A generation after the first opens with its own reset: what anchors it is the newer generation's `replaces`
    // (already verified), so its own root is taken as named by its first link.
    const first = parseSigchainLink(links[0]!, "org");
    const e = first.event as OrgEvent;
    const accept = gen > 1 && e.type === "recovery_reset" ? { acceptReset: { chainGen: gen, rootKeyId: signingKeyId(e.orgRootKey), verifiedBy: "out-of-band" as const } } : {};
    const v = verifyOrgSigchain(links, { orgId, ...accept });
    if (v.chainGen !== gen || v.state.seq !== anchor.seq || !constantTimeEqual(v.state.head, anchor.hash)) throw sigchainInvalid("org", "linkage");
    out.push({ chainGen: gen, added: await openGeneration(v, gen, o) });
    anchor = v.state.replaces;
  }
  return out;
}

async function openGeneration(v: VerifiedOrgChain, gen: number, o: HistoricalKeyboxesInput): Promise<number> {
  const m = v.state.members.get(o.userId);
  if (!m || v.state.removed.has(o.userId)) return 0;
  const userKey = o.userKeys.find((k) => {
    if (k.kem !== m.userKey.kem) return false;
    const pub = hpkeSuiteOf(k.kem).kem.publicKeyOf(k.secretKey);
    return pub.length === m.userKey.publicKey.length && constantTimeEqual(pub, m.userKey.publicKey);
  });
  if (!userKey) return 0;
  const boxes: ServedKeybox[] = [];
  let after: unknown;
  for (let pages = 0; ; pages++) {
    if (pages >= HISTORY_MAX_PAGES) throw invalidInput("keybox", "range");
    const r = await o.fetchKeyboxes(gen, after);
    boxes.push(...r.boxes);
    if (r.next === null || r.next === undefined) break;
    after = r.next;
  }
  return acceptKeyboxes(v, { userId: o.userId, userKey, boxes, keyring: o.keyring, ...(o.provider ? { provider: o.provider } : {}) });
}
