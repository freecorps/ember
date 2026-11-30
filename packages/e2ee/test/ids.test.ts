/**
 * Identifiers in sigchain links (user, device, org, entity, reset approvers) are bounded (`MAX_ID_BYTES`), so any
 * roster the rules accept fits a link body: an org reset naming every admin (`MAX_ORG_ADMINS`) under the component's
 * default `limits.linkBody` (16 KiB), with pq-hybrid keys.
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC } from "../src/crypto/index.ts";
import { encodeLabeled, MAX_ID_BYTES, type Kind } from "../src/codec.ts";
import { parseGrant } from "../src/grants.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey, sealKeybox } from "../src/keys.ts";
import { E2EE_COMPONENT_LIMITS } from "../src/component.ts";
import { checkResetShape, linkRef, MAX_ORG_ADMINS, MAX_SIGNERS, parseSigchainLink, resetQuorum, signingKeyId, signLink, verifyOrgSigchain, type OrgEvent, type SignedLink } from "../src/sigchain.ts";
import { append, pub, signer } from "./chains.ts";

const id = (i: number, len = MAX_ID_BYTES) => `${i}_`.padEnd(len, "x");

describe("sigchain identifiers are bounded", () => {
  it("a VALID reset co-signed by MAX_ORG_ADMINS approvers of the longest id (66 signers) fits the default link body (pq-hybrid), with its quorum verified", () => {
    const orgId = id(0);
    // Generation 1: org_init by the first admin, then MAX_ORG_ADMINS - 1 more admins, every id at MAX_ID_BYTES.
    const root1 = generateSigningKeyPair("pq-hybrid");
    const admins = Array.from({ length: MAX_ORG_ADMINS }, (_, i) => ({ id: id(i + 2), master: generateSigningKeyPair("pq-hybrid") }));
    const gen1: SignedLink[] = [];
    append(gen1, "org", orgId, { type: "org_init", orgId, orgRootKey: pub(root1), creatorUserId: admins[0]!.id, creatorMasterKey: pub(admins[0]!.master) }, [signer(root1), signer(admins[0]!.master)]);
    for (const a of admins.slice(1)) append(gen1, "org", orgId, { type: "add_admin", userId: a.id, masterKey: pub(a.master) }, [signer(admins[0]!.master)]);
    const before = verifyOrgSigchain(gen1, { orgId });
    expect(before.state.admins.size).toBe(MAX_ORG_ADMINS);
    // Generation 2: a new creator (no admin before), every admin approving: 2 + MAX_ORG_ADMINS = MAX_SIGNERS signers.
    const root2 = generateSigningKeyPair("pq-hybrid");
    const creator = { id: id(1), master: generateSigningKeyPair("pq-hybrid") };
    const link = signLink({
      chain: "org",
      entity: orgId,
      chainGen: 2,
      seq: 1,
      prevHash: null,
      time: 0,
      event: {
        type: "recovery_reset",
        orgId,
        orgRootKey: pub(root2),
        creatorUserId: creator.id,
        creatorMasterKey: pub(creator.master),
        replaces: linkRef(gen1[gen1.length - 1]!, "org"),
        approvers: admins.map((a) => a.id),
      },
      signers: [signer(root2), signer(creator.master), ...admins.map((a) => signer(a.master))],
    });
    expect(link.sigs).toHaveLength(MAX_SIGNERS);
    expect(link.body.length).toBeLessThanOrEqual(E2EE_COMPONENT_LIMITS.linkBody);
    const parsed = parseSigchainLink(link, "org");
    expect(parsed.signers).toHaveLength(MAX_SIGNERS);
    const e = parsed.event as Extract<OrgEvent, { type: "recovery_reset" }>;
    checkResetShape(parsed, e);
    expect(resetQuorum(before.state.admins, e)).toMatchObject({ votes: MAX_ORG_ADMINS, met: true });
    const accept = { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" as const };
    const v = verifyOrgSigchain([link], { orgId, pin: before.pin, acceptReset: accept, previous: gen1 });
    expect(v.chainGen).toBe(2);
    expect(v.state.creatorUserId).toBe(creator.id);
  }, 60_000);

  it("an id over MAX_ID_BYTES is refused when signing (and so never reaches a chain)", () => {
    const k = generateSigningKeyPair("classic");
    const event = { type: "add_admin" as const, userId: id(1, MAX_ID_BYTES + 1), masterKey: pub(k) };
    expect(() => signLink({ chain: "org", entity: "acme", chainGen: 1, seq: 2, prevHash: new Uint8Array(32), time: 0, event, signers: [signer(k)] })).toThrow(
      expect.objectContaining({ code: "E2eeInvalidInput" }),
    );
    expect(() => signLink({ chain: "org", entity: id(0, MAX_ID_BYTES + 1), chainGen: 1, seq: 2, prevHash: new Uint8Array(32), time: 0, event: { ...event, userId: "bob" }, signers: [signer(k)] })).toThrow(
      expect.objectContaining({ code: "E2eeInvalidInput" }),
    );
  });
});

describe("ids outside the sigchain are bounded the same way (MAX_ID_BYTES)", () => {
  const long = id(9, MAX_ID_BYTES + 1);
  const fits = id(9);

  it("a keybox for a user id over MAX_ID_BYTES is refused before sealing; one at the bound seals", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const ctx = (orgId: string, userId: string) => ({ orgId, chainGen: 1, scope: `org:${orgId}`, epoch: 1, kem: "x25519" as const, recipient: { kind: "user" as const, userId, keyVersion: 1, kem: "x25519" as const } });
    const key = { publicKey: { kem: "x25519" as const, publicKey: kp.publicKey } };
    await expect(sealKeybox(ctx("acme", fits), newScopeSecret(), key)).resolves.toBeInstanceOf(Uint8Array);
    await expect(sealKeybox(ctx("acme", long), newScopeSecret(), key)).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "id", reason: "length" } });
    // The org id of a keybox AAD (and of every scope key derived) is an `id` too.
    await expect(sealKeybox(ctx(long, "bob"), newScopeSecret(), key)).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    expect(() => scopePublicKey(newScopeSecret(), "x25519", { orgId: long, chainGen: 1, scope: "org:x", epoch: 1 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
  });

  it("a keyring export naming an org id over MAX_ID_BYTES (or an empty one) is refused whole", () => {
    const x = (orgId: string) => ({ scopes: [{ orgId, chainGen: 1, scope: "org:x", epoch: 1, kem: "x25519" as const, secret: newScopeSecret() }], userKeys: [], signers: [] });
    expect(() => E2eeKeyring.importSecrets(new E2eeKeyring(), x(long) as never)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "tab", reason: "format" } }));
    expect(() => E2eeKeyring.importSecrets(new E2eeKeyring(), x("") as never)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    const k = new E2eeKeyring();
    E2eeKeyring.importSecrets(k, x(fits) as never);
    k.clear();
  });

  it("a grant whose org or grantor id is over MAX_ID_BYTES does not parse (same wire format, an `id` bound)", () => {
    // The grant's v0 body with the pre-bound `str` fields: what an old or hostile writer could produce.
    const ITEM = { struct: [["shard", "str"], ["table", "str"], ["docId", "str"]] } as const;
    const TARGET = { struct: [["kind", { enum: ["user", "scope", "org", "link"] }], ["id", "str"], ["n", "u64"], ["kem", { opt: { enum: ["x25519", "x-wing"] } }], ["scrypt", { opt: "str" }]] } as const;
    const V0 = {
      struct: [
        ["gid", "str"], ["org", "str"], ["item", ITEM], ["kc", "hash"], ["target", TARGET], ["wrap", "bytes"],
        ["grantor", { struct: [["userId", "str"], ["suite", { enum: ["classic", "pq-hybrid"] }], ["keyId", "hash"]] }],
        ["createdAt", "u64"], ["expiresAt", { opt: "u64" }], ["maxAccesses", { opt: "u64" }],
      ],
    } as unknown as Kind;
    const body = (o: { org?: string; grantor?: string; target?: string }) =>
      encodeLabeled("ember-e2ee:v1:grant", V0, {
        gid: "g1",
        org: o.org ?? "acme",
        item: { shard: "org:acme", table: "docs", docId: "d1" },
        kc: new Uint8Array(32),
        target: { kind: "user", id: o.target ?? "bob", n: 1, kem: "x25519" },
        wrap: new Uint8Array(80),
        grantor: { userId: o.grantor ?? "ana", suite: "classic", keyId: new Uint8Array(32) },
        createdAt: 1,
      });
    const sig = new Uint8Array(64);
    expect(parseGrant({ body: body({}), sig }).org).toBe("acme");
    expect(parseGrant({ body: body({ org: fits, grantor: fits, target: fits }), sig }).grantor.userId).toBe(fits);
    for (const o of [{ org: long }, { grantor: long }, { target: long }]) expect(() => parseGrant({ body: body(o), sig }), JSON.stringify(Object.keys(o))).toThrow(expect.objectContaining({ code: "E2eeGrantInvalid", data: { reason: "format" } }));
  });
});
