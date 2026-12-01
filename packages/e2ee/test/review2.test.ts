/**
 * The second security review of PR 3 (client side): each case is the attack or the failure the reviewer reproduced,
 * refused (or working) now. Node and workerd. The server side (the shared org rules on `org.append`, the reset
 * quorum, pagination, caps) is in test/node/review2.test.ts.
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID } from "../src/crypto/index.ts";
import { envelopeContext, sealEnvelope, unwrapDek } from "../src/envelope-crypto.ts";
import { createGrant, openSharedItem } from "../src/grants.ts";
import { deriveScopeKeys, E2eeKeyring, newScopeSecret, openKeybox, reissueAccess, scopePublicKey, sealForMembers, sealKeybox } from "../src/keys.ts";
import { collectSigchainPages, linkRef, signingKeyId, verifyOrgSigchain, verifyUserSigchain, type SigchainPage, type SignedLink } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, orgEvent, pub, signer, type TestUser } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";

const ref = (epoch: number, scope = "org:acme", orgId = "acme", chainGen = 1) => ({ orgId, chainGen, scope, epoch });
const userBox = (u: TestUser, keyVersion = 1) => ({ kind: "user" as const, userId: u.id, keyVersion, kem: u.userKey.kem });
const pqPolicy = { type: "set_policy" as const, enabled: true, modules: "all" as const, suite: "pq-hybrid" as const, verificationMode: "tofu-alert" as const, adminRecovery: false };

describe("SF1: the recipient's KEM opens the keybox, whatever the epoch's KEM", () => {
  it("a classic org with an X-Wing member: the keybox is sealed to and opened with X-Wing", async () => {
    const ana = makeUser("ana");
    const pqBob = makeUser("bob", "pq-hybrid");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    orgEvent(org, ana, memberKey(pqBob));
    const secret = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref(1)) });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret });
    const mine = boxes.find((b) => b.recipientKey === "user:bob")!;
    expect(mine.recipient).toEqual(userBox(pqBob));
    const signed = v.state.scopes.get("org:acme")!.epochs.get(1)!;
    const ctx = { ...ref(1), kem: signed.kem, recipient: mine.recipient };
    expect(signed.kem).toBe("x25519");
    expect(await openKeybox(ctx, mine.wrapped, { kem: "x-wing", secretKey: pqBob.userKey.secretKey }, signed)).toEqual(secret);
    // The recipient's KEM is in the AAD: the same box claimed for an X25519 recipient fails, as does an X25519 key.
    await rejectsWith(openKeybox({ ...ctx, recipient: { ...userBox(pqBob), kem: "x25519" } }, mine.wrapped, { kem: "x25519", secretKey: pqBob.userKey.secretKey }, signed), "E2eeDecryptFailed", { stage: "keybox" });
    await rejectsWith(openKeybox(ctx, mine.wrapped, { kem: "x25519", secretKey: ana.userKey.secretKey }, signed), "E2eeDecryptFailed", { stage: "keybox" });
    // Sealing to a key of another KEM than the recipient names is the caller's mistake.
    await rejectsWith(sealKeybox(ctx, secret, { publicKey: { kem: "x25519", publicKey: ana.userKey.publicKey } }), "E2eeInvalidInput", { what: "key", reason: "mismatch" });
  });

  it("an org migrated to pq-hybrid: the X25519 epoch 1 reaches a member's new X-Wing key only as history; reissueAccess with an X-Wing recovery key", async () => {
    const ana = makeUser("ana");
    const bob = makeUser("bob");
    const hy = makeUser("hy", "pq-hybrid");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    orgEvent(org, ana, memberKey(bob));
    const secret1 = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret1, "x25519", ref(1)) });
    // The org goes pq-hybrid with an X-Wing recovery key; bob moves to an X-Wing User Key (v2).
    const recovery = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    orgEvent(org, ana, { type: "add_admin", userId: "hy", masterKey: pub(hy.master) });
    orgEvent(org, ana, { ...pqPolicy, adminRecovery: true, recoveryKey: { kem: "x-wing", publicKey: recovery.publicKey } });
    const bobPq = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    orgEvent(org, hy, { type: "add_member_key", userId: "bob", userKey: { kem: "x-wing", publicKey: bobPq.publicKey }, keyVersion: 2, masterKey: pub(hy.master) });
    orgEvent(org, hy, { type: "add_member_key", userId: "hy", userKey: { kem: "x-wing", publicKey: hy.userKey.publicKey }, keyVersion: 1, masterKey: pub(hy.master) });
    orgEvent(org, hy, { type: "remove_member", userId: "ana" });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    expect(v.effectivePolicy.suite).toBe("pq-hybrid");
    const signed1 = v.state.scopes.get("org:acme")!.epochs.get(1)!;
    expect(signed1.kem).toBe("x25519");
    // New keyboxes of the classic epoch are refused in a pq org (rotate it)...
    await rejectsWith(sealForMembers(v, { scope: "org:acme", epoch: 1, secret: secret1 }), "E2eeInvalidInput", { what: "keybox", reason: "suite" });
    // ...also as "history" while it is still the CURRENT epoch (that is where new content goes), and the keyring gives
    // no key to seal new content with until an X-Wing epoch is signed (second security re-check, finding A).
    await rejectsWith(sealForMembers(v, { scope: "org:acme", epoch: 1, secret: secret1, historic: true }), "E2eeInvalidInput", { what: "keybox", reason: "suite" });
    const k = new E2eeKeyring();
    k.addScope(ref(1), secret1, "x25519");
    expect(k.sealKey(v, "org:acme")).toBeUndefined();
    const secret2 = newScopeSecret();
    orgEvent(org, hy, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(secret2, "x-wing", ref(2)) });
    const vr = verifyOrgSigchain(org.chain, { orgId: "acme" });
    k.addScope(ref(2), secret2, "x-wing");
    expect(k.sealKey(vr, "org:acme")?.epoch).toBe(2);
    // Once rotated, epoch 1 is history: sealed with historic, bob opens it with his X-Wing key, checked against the
    // X25519 signed key.
    const boxes = await sealForMembers(vr, { scope: "org:acme", epoch: 1, secret: secret1, historic: true });
    const bobs = boxes.find((b) => b.recipientKey === "user:bob")!;
    expect(bobs.recipient).toEqual({ kind: "user", userId: "bob", keyVersion: 2, kem: "x-wing" });
    expect(await openKeybox({ ...ref(1), kem: "x25519", recipient: bobs.recipient }, bobs.wrapped, { kem: "x-wing", secretKey: bobPq.secretKey }, signed1)).toEqual(secret1);
    // The recovery row (X-Wing recovery key, X25519 epoch) re-issues to bob's X-Wing key.
    const rbox = boxes.find((b) => b.recipient.kind === "recovery")!;
    expect(rbox.recipient).toEqual({ kind: "recovery", kem: "x-wing" });
    const reissued = await reissueAccess(vr, { userId: "bob", recovery: { kem: "x-wing", secretKey: recovery.secretKey }, boxes: [{ scope: "org:acme", epoch: 1, wrapped: rbox.wrapped }] });
    expect(await openKeybox({ ...ref(1), kem: "x25519", recipient: reissued[0]!.recipient }, reissued[0]!.wrapped, { kem: "x-wing", secretKey: bobPq.secretKey }, signed1)).toEqual(secret1);
  });

  it("CodeRabbit: the rows name the scope and epoch the wraps were made for, even if the caller's options change mid-call", async () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    const s1 = newScopeSecret();
    const s2 = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s1, "x25519", ref(1)) });
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(s2, "x25519", ref(2)) });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const o = { scope: "org:acme", epoch: 1, secret: s1 };
    const pending = sealForMembers(v, o);
    o.epoch = 2;
    const [row] = await pending;
    expect(row!.epoch).toBe(1);
    expect(await openKeybox({ ...ref(row!.epoch), kem: "x25519", recipient: row!.recipient }, row!.wrapped, { kem: "x25519", secretKey: ana.userKey.secretKey }, v.state.scopes.get("org:acme")!.epochs.get(1)!)).toEqual(s1);
  });
});

describe("SF4: the chain's generation is in the keys and the keyring", () => {
  /** acme at epoch 5 of generation 1, then a reset: generation 2 restarts org:acme at epoch 1. */
  function resetWorld() {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    const old = newScopeSecret();
    for (let epoch = 1; epoch <= 5; epoch++) orgEvent(org, ana, { type: "rotate_org_epoch", epoch, publicKey: scopePublicKey(old, "x25519", ref(epoch)) });
    const v1 = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const root2 = generateSigningKeyPair("classic");
    const gen2: SignedLink[] = [];
    append(gen2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: linkRef(org.chain[org.chain.length - 1]!, "org"), approvers: [] }, [signer(root2), signer(ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    append(gen2, "org", "acme", memberKey(ana), [signer(ana.master)]);
    const fresh = newScopeSecret();
    append(gen2, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(fresh, "x25519", ref(1, "org:acme", "acme", 2)) }, [signer(ana.master)]);
    const v2 = verifyOrgSigchain(gen2, { orgId: "acme", pin: v1.pin, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" } });
    return { ana, old, fresh, v1, v2 };
  }

  it("after a reset, sealKey never returns generation 1's epoch 5; only the verified generation's current epoch", () => {
    const { old, fresh, v1, v2 } = resetWorld();
    expect(v2.state.chainGen).toBe(2);
    const k = new E2eeKeyring();
    k.addScope(ref(5), old, "x25519");
    expect(k.sealKey(v1, "org:acme")?.epoch).toBe(5);
    // The reviewer's case: generation 2 is verified, the keyring still holds generation 1's epoch 5.
    expect(k.sealKey(v2, "org:acme")).toBeUndefined();
    expect(k.resolver({ orgId: "acme", chainGen: 2 })({ scope: "org:acme", epoch: 5, wkm: "scope-aes-gcm" })).toBeUndefined();
    // The old secret filed under generation 2 derives other keys than the signed ones: still nothing to seal with.
    k.addScope(ref(1, "org:acme", "acme", 2), old, "x25519");
    expect(k.sealKey(v2, "org:acme")).toBeUndefined();
    k.addScope(ref(1, "org:acme", "acme", 2), fresh, "x25519");
    const sk = k.sealKey(v2, "org:acme")!;
    expect(sk.epoch).toBe(1);
    expect(sk.key).toEqual({ wkm: "scope-aes-gcm", scopeKey: deriveScopeKeys(fresh, "x25519", ref(1, "org:acme", "acme", 2)).scopeKey });
    // Generation 1's key is still there for history, under its own generation.
    expect(k.resolver({ orgId: "acme", chainGen: 1 })({ scope: "org:acme", epoch: 5, wkm: "scope-aes-gcm" })).toEqual({ wkm: "scope-aes-gcm", scopeKey: deriveScopeKeys(old, "x25519", ref(5)).scopeKey });
  });

  it("the same secret derives other keys in another generation; a generation 1 keybox does not open as generation 2's", async () => {
    const { ana, old, v1 } = resetWorld();
    expect(scopePublicKey(old, "x25519", ref(1)).publicKey).not.toEqual(scopePublicKey(old, "x25519", ref(1, "org:acme", "acme", 2)).publicKey);
    const [box] = await sealForMembers(v1, { scope: "org:acme", epoch: 5, secret: old });
    const signed = v1.state.scopes.get("org:acme")!.epochs.get(5)!;
    const key = { kem: "x25519" as const, secretKey: ana.userKey.secretKey };
    expect(await openKeybox({ ...ref(5), kem: "x25519", recipient: box!.recipient }, box!.wrapped, key, signed)).toEqual(old);
    await rejectsWith(openKeybox({ ...ref(5, "org:acme", "acme", 2), kem: "x25519", recipient: box!.recipient }, box!.wrapped, key, signed), "E2eeDecryptFailed", { stage: "keybox" });
    await rejectsWith(Promise.resolve().then(() => scopePublicKey(old, "x25519", ref(1, "org:acme", "acme", 0))), "E2eeInvalidInput", { what: "keybox", reason: "range" });
  });

  it("CodeRabbit: two orgs with a scope of the same name never overwrite each other in the keyring", () => {
    const k = new E2eeKeyring();
    const acme = newScopeSecret();
    const globex = newScopeSecret();
    k.addScope(ref(1, "team:fin", "acme"), acme, "x25519");
    k.addScope(ref(1, "team:fin", "globex"), globex, "x25519");
    expect(k.size).toBe(2);
    expect(k.scopeSecret(ref(1, "team:fin", "acme"))).toEqual(acme);
    expect(k.scopeSecret(ref(1, "team:fin", "globex"))).toEqual(globex);
    expect(k.resolver({ orgId: "acme", chainGen: 1 })({ scope: "team:fin", epoch: 1, wkm: "scope-aes-gcm" })).toEqual({ wkm: "scope-aes-gcm", scopeKey: deriveScopeKeys(acme, "x25519", ref(1, "team:fin", "acme")).scopeKey });
  });
});

describe("SF5: openSharedItem opens the item asked for, never another one the server answers with", () => {
  it("bob asks for msg_01; the server answers msg_99 with a legitimate grant of msg_99: refused, not retried", async () => {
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
    const share = async (docId: string, body: string) => {
      const doc = msg(docId);
      const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { body } });
      const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
      const g = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: "x25519", publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
      return { doc, envelope: envelope as unknown, grant: g.grant };
    };
    const asked = await share("msg_01", "what bob may read");
    const other = await share("msg_99", "what bob asked nothing about");
    const anaChain = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const base = { grantor: anaChain, key: { kind: "user" as const, userId: "bob", keyVersion: 1, kem: "x25519" as const, secretKey: bob.userKey.secretKey }, now: 2, verifiedOrg, backoffMs: () => 1 };
    let calls = 0;
    await rejectsWith(openSharedItem({ ...base, item: msg("msg_01"), fetch: async () => (calls++, other) }), "E2eeGrantInvalid", { reason: "item" });
    expect(calls).toBe(1);
    // The requested doc, a MALFORMED envelope and another item's valid grant: still refused at once by the grant's item
    // (the envelope's parse error does not hide it into the retries).
    calls = 0;
    const broken = { doc: asked.doc, envelope: { __e2ee: 1, broken: true }, grant: other.grant };
    await rejectsWith(openSharedItem({ ...base, item: msg("msg_01"), fetch: async () => (calls++, broken) }), "E2eeGrantInvalid", { reason: "item" });
    expect(calls).toBe(1);
    const opened = await openSharedItem({ ...base, item: msg("msg_01"), fetch: async () => asked });
    expect(opened.fields.body).toBe("what bob may read");
    expect(opened.item).toEqual(msg("msg_01"));
    await rejectsWith(Promise.resolve().then(() => openSharedItem({ ...base, fetch: async () => asked } as never)), "E2eeInvalidInput", { what: "grant", reason: "type" });
    // `verifiedOrg` is required: a call without it (or a malformed one) is the caller's input error, before any fetch.
    calls = 0;
    for (const bad of [undefined, null, {}]) {
      await rejectsWith(Promise.resolve().then(() => openSharedItem({ ...base, verifiedOrg: bad, item: msg("msg_01"), fetch: async () => (calls++, asked) } as never)), "E2eeInvalidInput", { what: "grant", reason: "type" });
    }
    expect(calls).toBe(0);
  });
});

describe("N-a / Mira / CodeRabbit: only the confirmed FINAL policy lifts the pinned pq-hybrid floor", () => {
  /** A pq-hybrid org pinned by its client; `hy` signs, `bob` waits with a classic key. */
  function pinnedPq() {
    const hy = makeUser("hy", "pq-hybrid");
    const bob = makeUser("bob");
    const org = makeOrg("acme", hy);
    orgEvent(org, hy, pqPolicy);
    orgEvent(org, hy, memberKey(hy));
    const pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    expect(pin.pinnedPolicy!.suite).toBe("pq-hybrid");
    return { hy, bob, org, pin };
  }

  it("Mira: a confirmed set_policy that weakens nothing does not lift the floor for a later downgrade", () => {
    const { hy, bob, org, pin } = pinnedPq();
    // C strengthens (strict), B downgrades to classic, L brings a classic key.
    const c = orgEvent(org, hy, { ...pqPolicy, verificationMode: "strict" });
    const first = verifyOrgSigchain(org.chain, { orgId: "acme", pin });
    expect(first.status).toBe("ok");
    const acceptC = first.policyChange!;
    orgEvent(org, hy, { ...pqPolicy, suite: "classic", verificationMode: "strict" });
    const l = orgEvent(org, hy, memberKey(bob));
    const r = verifyOrgSigchain(org.chain, { orgId: "acme", pin, acceptPolicyChange: acceptC });
    expect(acceptC.seq).toBe(linkRef(c, "org").seq);
    expect(r.withheldFrom).toBe(linkRef(l, "org").seq);
    expect(r.state.members.has("bob")).toBe(false);
    expect(r.status).toBe("policyChanged");
    expect(r.effectivePolicy.suite).toBe("pq-hybrid");
  });

  it("CodeRabbit: confirming downgrade A does not admit links after it when a later policy B still needs confirmation; it converges", () => {
    const { hy, bob, org, pin } = pinnedPq();
    orgEvent(org, hy, { ...pqPolicy, suite: "classic" });
    // A fetch ending at A, then the user confirms A.
    const atA = verifyOrgSigchain(org.chain, { orgId: "acme", pin });
    expect(atA.status).toBe("policyChanged");
    const acceptA = atA.policyChange!;
    const l = orgEvent(org, hy, memberKey(bob));
    // A fetch ending at confirmed A + L: L is allowed by A.
    expect(verifyOrgSigchain(org.chain, { orgId: "acme", pin, acceptPolicyChange: acceptA }).state.members.has("bob")).toBe(true);
    // B (escrow on) after L: A is no longer the final policy, the floor holds, L is withheld.
    const recovery = generateHpkeKeyPair(HPKE_CLASSIC);
    orgEvent(org, hy, { ...pqPolicy, suite: "classic", adminRecovery: true, recoveryKey: { kem: "x25519", publicKey: recovery.publicKey } });
    const r = verifyOrgSigchain(org.chain, { orgId: "acme", pin, acceptPolicyChange: acceptA });
    expect(r.withheldFrom).toBe(linkRef(l, "org").seq);
    expect(r.state.members.has("bob")).toBe(false);
    // The state stops at A, which IS confirmed: the client enforces A, and its pin records A.
    expect(r.status).toBe("ok");
    expect(r.effectivePolicy).toMatchObject({ suite: "classic", adminRecovery: false });
    // The next verification from that pin admits L (allowed by A) and asks for B.
    const next = verifyOrgSigchain(org.chain, { orgId: "acme", pin: r.pin });
    expect(next.state.members.has("bob")).toBe(true);
    expect(next.status).toBe("policyChanged");
    expect(next.policyChange!.fields).toContain("adminRecovery");
    expect(next.effectivePolicy.adminRecovery).toBe(false);
  });
});

describe("N-c: outside targets are whole verification results, and first contact needs the caller's opt-in", () => {
  it("external user and target org: refused on first contact without acceptFirstContact; a pinned verification passes", async () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    const secret = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref(1)) });
    const verifiedOrg = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const doc = { shard: "org:acme", table: "messages", docId: "msg_01" };
    const keys = deriveScopeKeys(secret, "x25519", ref(1));
    const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { body: "b" } });
    const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const base = { org: "acme", item: doc, kc: envelope.kc, dek, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg };
    const eve = makeUser("eve");
    const firstEve = verifyUserSigchain(eve.chain, { verificationMode: "tofu-alert", userId: "eve" });
    const toEve = { kind: "user" as const, userId: "eve", keyVersion: 1, userKey: { kem: "x25519" as const, publicKey: eve.userKey.publicKey } };
    await rejectsWith(createGrant({ ...base, to: { ...toEve, external: firstEve } }), "E2eeGrantInvalid", { reason: "first-contact" });
    expect((await createGrant({ ...base, to: { ...toEve, external: firstEve, acceptFirstContact: true } })).targetKey).toBe("user:eve");
    const pinnedEve = verifyUserSigchain(eve.chain, { verificationMode: "tofu-alert", userId: "eve", pin: firstEve.pin });
    expect((await createGrant({ ...base, to: { ...toEve, external: pinnedEve } })).targetKey).toBe("user:eve");
    // A bare state (the old API) is not a verification result.
    await rejectsWith(createGrant({ ...base, to: { ...toEve, external: firstEve.state as never } }), "E2eeGrantInvalid", { reason: "target" });

    const carl = makeUser("carl", "pq-hybrid");
    const globex = makeOrg("globex", carl);
    const gs = newScopeSecret();
    const gk = deriveScopeKeys(gs, "x-wing", ref(1, "org:globex", "globex"));
    orgEvent(globex, carl, { type: "rotate_org_epoch", epoch: 1, publicKey: { kem: "x-wing", publicKey: gk.publicKey } });
    const firstGlobex = verifyOrgSigchain(globex.chain, { orgId: "globex" });
    const toGlobex = { kind: "org" as const, orgId: "globex", epoch: 1, publicKey: { kem: "x-wing" as const, publicKey: gk.publicKey } };
    await rejectsWith(createGrant({ ...base, to: { ...toGlobex, targetOrg: firstGlobex } }), "E2eeGrantInvalid", { reason: "first-contact" });
    const pinnedGlobex = verifyOrgSigchain(globex.chain, { orgId: "globex", pin: firstGlobex.pin });
    expect((await createGrant({ ...base, to: { ...toGlobex, targetOrg: pinnedGlobex } })).targetKey).toBe("org:globex:1");
  });
});

describe("CodeRabbit: collectSigchainPages reads the generation once", () => {
  it("a fetcher reusing one page object cannot switch generations between pages", async () => {
    const u = makeUser("ana");
    const page: SigchainPage = { chainGen: 1, links: [u.chain[0]!], next: 2 };
    await rejectsWith(
      collectSigchainPages("user", (from) => {
        if (from === 1) return page;
        // The same object, now claiming generation 2 for both the "first" page and this one.
        page.chainGen = 2;
        page.links = [u.chain[1]!];
        page.next = null;
        return page;
      }),
      "E2eeSigchainInvalid",
      { reason: "format" },
    );
    // An honest fetcher still assembles the generation.
    const pages: SigchainPage[] = [
      { chainGen: 1, links: [u.chain[0]!], next: 2 },
      { chainGen: 1, links: [u.chain[1]!], next: null },
    ];
    expect((await collectSigchainPages("user", (from) => pages[from - 1]!))!.links).toHaveLength(2);
  });
});
