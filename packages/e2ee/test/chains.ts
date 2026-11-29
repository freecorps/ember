/**
 * Test helpers: users and orgs with real keys, and their sigchains built link by link (what honest clients do).
 * Shared by the unit tests (Node and workerd) and the component tests.
 */
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID, type SignatureSuite, type SigningKeyPair } from "../src/crypto/index.ts";
import { nextPosition, signLink, linkRef, type ChainRef, type KemKey, type LinkSigner, type OrgEvent, type SignedLink, type UserEvent } from "../src/sigchain.ts";

export type TestUser = {
  id: string;
  suite: SignatureSuite;
  master: SigningKeyPair;
  userKey: { kem: KemKey["kem"]; publicKey: Uint8Array; secretKey: Uint8Array };
  device: SigningKeyPair;
  chain: SignedLink[];
};

export const kemOf = (suite: SignatureSuite) => (suite === "pq-hybrid" ? "x-wing" : "x25519") as KemKey["kem"];
export const hpkeOf = (suite: SignatureSuite) => (suite === "pq-hybrid" ? HPKE_PQ_HYBRID : HPKE_CLASSIC);

export const signer = (k: SigningKeyPair): LinkSigner => ({ suite: k.suite, secretKey: k.secretKey });
export const pub = (k: SigningKeyPair) => ({ suite: k.suite, publicKey: k.publicKey });
export const kemPub = (k: { kem: KemKey["kem"]; publicKey: Uint8Array }): KemKey => ({ kem: k.kem, publicKey: k.publicKey });

const head = (chain: SignedLink[], name: "user" | "org"): ChainRef | null => (chain.length ? linkRef(chain[chain.length - 1]!, name) : null);

/** Appends a link signed by `signers` at the next position. */
export function append(chain: SignedLink[], name: "user" | "org", entity: string, event: UserEvent | OrgEvent, signers: LinkSigner[], at?: Partial<{ chainGen: number; seq: number; prevHash: Uint8Array | null }>): SignedLink {
  const pos = { ...nextPosition(head(chain, name)), ...at };
  const link = signLink({ chain: name, entity, chainGen: pos.chainGen, seq: pos.seq, prevHash: pos.prevHash, time: 1_700_000_000_000 + chain.length, event, signers });
  chain.push(link);
  return link;
}

/** A user with an `init` and one device. */
export function makeUser(id: string, suite: SignatureSuite = "classic"): TestUser {
  const master = generateSigningKeyPair(suite);
  const kp = generateHpkeKeyPair(hpkeOf(suite));
  const device = generateSigningKeyPair(suite);
  const u: TestUser = { id, suite, master, userKey: { kem: kemOf(suite), ...kp }, device, chain: [] };
  append(u.chain, "user", id, { type: "init", masterKey: pub(master), userKey: kemPub(u.userKey) }, [signer(master)]);
  append(u.chain, "user", id, { type: "add_device", deviceId: `${id}-phone`, signingKey: pub(device) }, [signer(master), signer(device)]);
  return u;
}

export type TestOrg = {
  id: string;
  root: SigningKeyPair;
  chain: SignedLink[];
};

/** An org created by `creator` (org_init co-signed by the root key and the creator's Master Identity Key). */
export function makeOrg(id: string, creator: TestUser, suite: SignatureSuite = creator.suite): TestOrg {
  const root = generateSigningKeyPair(suite);
  const o: TestOrg = { id, root, chain: [] };
  append(o.chain, "org", id, { type: "org_init", orgId: id, orgRootKey: pub(root), creatorUserId: creator.id, creatorMasterKey: pub(creator.master) }, [signer(root), signer(creator.master)]);
  return o;
}

/** An admin-signed org event. */
export const orgEvent = (o: TestOrg, admin: TestUser, event: OrgEvent) => append(o.chain, "org", o.id, event, [signer(admin.master)]);

export const memberKey = (u: TestUser, keyVersion = 1): OrgEvent => ({ type: "add_member_key", userId: u.id, userKey: kemPub(u.userKey), keyVersion, masterKey: pub(u.master) });
