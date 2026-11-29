/**
 * The third round of PR 3 (CodeRabbit on the second round's head), client side: each case is the finding, refused (or
 * working) now. Node and workerd. The server side (keybox generations, cursors across a reset, the helper's id bound,
 * the property test's refusal reasons) is in test/node/review2.test.ts.
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_PQ_HYBRID, randomBytes } from "../src/crypto/index.ts";
import { envelopeContext, sealEnvelope, unwrapDek } from "../src/envelope-crypto.ts";
import { createGrant, openSharedItem } from "../src/grants.ts";
import { deriveScopeKeys, newScopeSecret, openKeybox, scopePublicKey, sealForMembers, type KeyboxContext } from "../src/keys.ts";
import { collectSigchainPages, linkRef, MAX_ID_BYTES, signingKeyId, signLink, verifyOrgSigchain, verifyUserSigchain, type ChainRef } from "../src/sigchain.ts";
import { makeOrg, makeUser, memberKey, orgEvent, pub, signer } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";

const ref = (epoch: number, scope = "org:acme", orgId = "acme", chainGen = 1) => ({ orgId, chainGen, scope, epoch });
const pqPolicy = { type: "set_policy" as const, enabled: true, modules: "all" as const, suite: "pq-hybrid" as const, verificationMode: "tofu-alert" as const, adminRecovery: false };

describe("keys.ts:209: openKeybox authenticates and checks the same ScopeRef", () => {
  it("the caller moving its context (epoch, recipient) while the open is pending changes nothing", async () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    const s1 = newScopeSecret();
    const s2 = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s1, "x25519", ref(1)) });
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(s2, "x25519", ref(2)) });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const [box] = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret: s1, historic: true });
    const signed1 = v.state.scopes.get("org:acme")!.epochs.get(1)!;
    const expect1: { kem: typeof signed1.kem; publicKey: Uint8Array } = { kem: signed1.kem, publicKey: new Uint8Array(signed1.publicKey) };
    const ctx: KeyboxContext = { ...ref(1), kem: "x25519", recipient: { ...box!.recipient } };
    const opening = openKeybox(ctx, box!.wrapped, { kem: "x25519", secretKey: ana.userKey.secretKey }, expect1);
    // Before the first await resolves: the caller advances its objects to epoch 2.
    ctx.epoch = 2;
    (ctx.recipient as { keyVersion: number }).keyVersion = 9;
    expect1.publicKey = v.state.scopes.get("org:acme")!.epochs.get(2)!.publicKey;
    expect(await opening).toEqual(s1);
  });
});

describe("keys.ts:286: a keybox row names the generation it was sealed in", () => {
  it("sealForMembers rows carry the verified generation", async () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    const s = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s, "x25519", ref(1)) });
    const rows = await sealForMembers(verifyOrgSigchain(org.chain, { orgId: "acme" }), { scope: "org:acme", epoch: 1, secret: s });
    expect(rows.map((r) => r.chainGen)).toEqual([1]);
  });
});

describe("keys.ts:426: no new content under an X25519 epoch once the org enforces pq-hybrid, by any path", () => {
  it("a scope grant to an X25519 epoch of a pq org is refused (the DEK would be as safe as the classic keyboxes)", async () => {
    const ana = makeUser("ana");
    const hy = makeUser("hy", "pq-hybrid");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    const s1 = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s1, "x25519", ref(1)) });
    orgEvent(org, ana, { type: "add_admin", userId: "hy", masterKey: pub(hy.master) });
    orgEvent(org, ana, pqPolicy);
    const doc = { shard: "org:acme", table: "messages", docId: "m1" };
    const base = { org: "acme", item: doc, kc: randomBytes(32), dek: randomBytes(32), grantor: { userId: "hy", signer: signer(hy.master) }, now: 1 };
    await rejectsWith(createGrant({ ...base, to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: deriveScopeKeys(s1, "x25519", ref(1)).scopeKey }, verifiedOrg: verifyOrgSigchain(org.chain, { orgId: "acme" }) }), "E2eeGrantInvalid", { reason: "suite" });
    // Rotated to an X-Wing epoch: the grant goes there.
    const s2 = newScopeSecret();
    orgEvent(org, hy, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(s2, "x-wing", ref(2)) });
    expect((await createGrant({ ...base, to: { kind: "scope", scope: "org:acme", epoch: 2, scopeKey: deriveScopeKeys(s2, "x-wing", ref(2)).scopeKey }, verifiedOrg: verifyOrgSigchain(org.chain, { orgId: "acme" }) })).targetKey).toBe("scope:org:acme:2");
  });
});

describe("grants.ts:582: a grant of another item is refused before any kc retry", () => {
  it("the asked envelope with another document's grant (other kc): E2eeGrantInvalid item at once, one fetch", async () => {
    const ana = makeUser("ana");
    const bob = makeUser("bob");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    orgEvent(org, ana, memberKey(bob));
    const secret = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref(1)) });
    const verifiedOrg = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const keys = deriveScopeKeys(secret, "x25519", ref(1));
    const msg = (docId: string) => ({ shard: "org:acme", table: "messages", docId });
    const share = async (docId: string) => {
      const doc = msg(docId);
      const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { body: docId } });
      const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
      const g = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: "x25519", publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
      return { doc, envelope: envelope as unknown, grant: g.grant };
    };
    const asked = await share("msg_01");
    const other = await share("msg_99");
    const anaChain = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const base = { grantor: anaChain, key: { kind: "user" as const, userId: "bob", keyVersion: 1, kem: "x25519" as const, secretKey: bob.userKey.secretKey }, now: 2, verifiedOrg, backoffMs: () => 1 };
    let calls = 0;
    await rejectsWith(openSharedItem({ ...base, item: msg("msg_01"), fetch: async () => (calls++, { ...asked, grant: other.grant }) }), "E2eeGrantInvalid", { reason: "item" });
    expect(calls).toBe(1);
    expect((await openSharedItem({ ...base, item: msg("msg_01"), fetch: async () => asked })).fields.body).toBe("msg_01");
  });
});

describe("sigchain.ts:374: a generation below 1 is refused", () => {
  it("collectSigchainPages refuses chainGen 0 (single page) and negative generations", async () => {
    const u = makeUser("ana");
    for (const chainGen of [0, -1]) {
      await rejectsWith(
        collectSigchainPages("user", () => ({ chainGen, links: [...u.chain], next: null })),
        "E2eeSigchainInvalid",
        { reason: "format" },
      );
    }
    expect((await collectSigchainPages("user", () => ({ chainGen: 1, links: [...u.chain], next: null })))!.chainGen).toBe(1);
  });
});

describe("sigchain.ts:1200: replaces names the generation right before, even without prior history", () => {
  const resetAt = (chainGen: number, replaces: ChainRef) => {
    const ana = makeUser("ana");
    const root = generateSigningKeyPair("classic");
    const link = signLink({ chain: "org", entity: "acme", chainGen, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces, approvers: [] }, signers: [signer(root), signer(ana.master)] });
    return { link, accept: { chainGen, rootKeyId: signingKeyId(pub(root)), verifiedBy: "user-confirmation" as const } };
  };

  it("org: first contact with generation 3 whose reset names generation 1 is linkage; generation 2 is taken", () => {
    const bad = resetAt(3, { chainGen: 1, seq: 4, hash: randomBytes(32) });
    expect(() => verifyOrgSigchain([bad.link], { orgId: "acme", acceptReset: bad.accept })).toThrowError(expect.objectContaining({ code: "E2eeSigchainInvalid", data: expect.objectContaining({ reason: "linkage" }) }));
    const ok = resetAt(3, { chainGen: 2, seq: 4, hash: randomBytes(32) });
    expect(verifyOrgSigchain([ok.link], { orgId: "acme", acceptReset: ok.accept }).replaces?.chainGen).toBe(2);
  });

  it("user: the same rule for a user reset on first contact", () => {
    const master = generateSigningKeyPair("classic");
    const kp = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    const userReset = (replaces: ChainRef) =>
      signLink({ chain: "user", entity: "ana", chainGen: 3, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", masterKey: pub(master), userKey: { kem: "x-wing", publicKey: kp.publicKey }, replaces }, signers: [signer(master)] });
    const accept = { chainGen: 3, rootKeyId: signingKeyId(pub(master)), verifiedBy: "user-confirmation" as const };
    expect(() => verifyUserSigchain([userReset({ chainGen: 1, seq: 2, hash: randomBytes(32) })], { userId: "ana", verificationMode: "tofu-alert", acceptReset: accept })).toThrowError(expect.objectContaining({ data: expect.objectContaining({ reason: "linkage" }) }));
    expect(verifyUserSigchain([userReset({ chainGen: 2, seq: 2, hash: randomBytes(32) })], { userId: "ana", verificationMode: "tofu-alert", acceptReset: accept }).chainGen).toBe(3);
  });
});

describe("sigchain.ts:1210: a reset blocked by a withheld link reports the unconfirmed policy change, not quorum", () => {
  it("refused with `policy`; confirming the replaced generation's last set_policy and retrying with its pin takes the reset", () => {
    const hy = makeUser("hy", "pq-hybrid");
    const bob = makeUser("bob");
    const org = makeOrg("acme", hy);
    orgEvent(org, hy, pqPolicy);
    orgEvent(org, hy, memberKey(hy));
    const pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    orgEvent(org, hy, { ...pqPolicy, suite: "classic" });
    const l = orgEvent(org, hy, memberKey(bob));
    // The reset names the real head (L), which the pinned client withholds behind the unconfirmed downgrade.
    const root2 = generateSigningKeyPair("pq-hybrid");
    const reset = signLink({ chain: "org", entity: "acme", chainGen: 2, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "hy", creatorMasterKey: pub(hy.master), replaces: linkRef(l, "org"), approvers: [] }, signers: [signer(root2), signer(hy.master)] });
    const acceptReset = { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" as const };
    expect(() => verifyOrgSigchain([reset], { orgId: "acme", pin, previous: org.chain, acceptReset })).toThrowError(expect.objectContaining({ code: "E2eeSigchainInvalid", data: expect.objectContaining({ reason: "policy" }) }));
    // The way out: generation 1 verified as the current chain with the confirmation; its pin reaches L.
    const atL = verifyOrgSigchain(org.chain, { orgId: "acme", pin });
    expect(atL.status).toBe("policyChanged");
    const confirmed = verifyOrgSigchain(org.chain, { orgId: "acme", pin, acceptPolicyChange: atL.policyChange! });
    expect(confirmed.pin.lastSeq).toBe(linkRef(l, "org").seq);
    expect(verifyOrgSigchain([reset], { orgId: "acme", pin: confirmed.pin, previous: org.chain, acceptReset }).state.chainGen).toBe(2);
  });
});

describe("codec.ts:111: ids are at most MAX_ID_BYTES (128) UTF-8 bytes, refused with a clear error", () => {
  it("signLink refuses an entity id beyond the bound (E2eeInvalidInput id), and takes one at it", () => {
    expect(MAX_ID_BYTES).toBe(128);
    const master = generateSigningKeyPair("classic");
    const kp = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    const init = (entity: string) => signLink({ chain: "user", entity, chainGen: 1, seq: 1, prevHash: null, time: 1, event: { type: "init", masterKey: pub(master), userKey: { kem: "x-wing", publicKey: kp.publicKey } }, signers: [signer(master)] });
    expect(init("u".repeat(128)).body.length).toBeGreaterThan(0);
    expect(() => init("u".repeat(129))).toThrowError(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "id", reason: "length" } }));
    // Bytes, not characters: 43 three-byte characters are 129 bytes.
    expect(() => init("€".repeat(43))).toThrowError(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "id", reason: "length" } }));
  });
});
