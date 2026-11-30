/**
 * Keyboxes (forged ones fail against the signed public key), Org Admin Recovery, the keyring's zeroization, grants
 * (signed, bound to item / target / kc / gid, both ends bound to the verified org), the kc-divergence retry and
 * `#k=` links (key only in the fragment). Node and workerd.
 *
 * scrypt at the production floor is slow inside workerd (seconds per derivation), so this file runs ONE real
 * password round trip; the full "wrong password vs tampered payload" matrix runs in Node
 * (`test/node/links-oracle.test.ts`, with a stand-in KDF that keeps the floor checks).
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, randomBytes } from "../src/crypto/index.ts";
import { openEnvelope, sealEnvelope, unwrapDek, envelopeContext } from "../src/envelope-crypto.ts";
import {
  buildLinkUrl,
  createGrant,
  createLinkGrant,
  grantTargetKey,
  openGrant,
  openLink,
  openSharedItem,
  parseGrant,
  parseLinkFragment,
  verifyGrant,
  type SignedGrant,
} from "../src/grants.ts";
import { clearKeysOnIdentityChange, deriveScopeKeys, E2eeKeyring, newScopeSecret, openKeybox, reissueAccess, scopePublicKey, sealForMembers, sealKeybox, sealRecoveryKeybox } from "../src/keys.ts";
import { verifyOrgSigchain, verifyUserSigchain } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, orgEvent, pub, signer } from "./chains.ts";

const SCRYPT = { N: 2 ** 16, r: 8, p: 1 }; // the floor (64 MiB)
const doc = { shard: "org:acme", table: "messages", docId: "msg_01" };
const ref = (epoch: number, scope = "org:acme", orgId = "acme", chainGen = 1) => ({ orgId, chainGen, scope, epoch });

function code(e: unknown) {
  return (e as { code?: string }).code;
}
function reason(e: unknown) {
  return (e as { data?: { reason?: string } }).data?.reason;
}
async function rejects(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** An org with ana (admin) and bob (member), the org scope at epoch 1 and its secret. */
function world(suite: "classic" | "pq-hybrid" = "classic") {
  const ana = makeUser("ana", suite);
  const bob = makeUser("bob", suite);
  const org = makeOrg("acme", ana, suite);
  const kem = suite === "pq-hybrid" ? "x-wing" : "x25519";
  if (suite === "pq-hybrid") orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite, verificationMode: "tofu-alert", adminRecovery: false });
  orgEvent(org, ana, memberKey(ana));
  orgEvent(org, ana, memberKey(bob));
  const secret = newScopeSecret();
  orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, kem, ref(1)) });
  return { ana, bob, org, secret, kem: kem as "x25519" | "x-wing" };
}

const bobKey = (bob: ReturnType<typeof makeUser>) => ({ kind: "user" as const, userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } });
const bobOpenKey = (bob: ReturnType<typeof makeUser>) => ({ kind: "user" as const, userId: "bob", keyVersion: 1, kem: bob.userKey.kem, secretKey: bob.userKey.secretKey });

describe("keyboxes", () => {
  it("members get the scope secret; a keybox the server forged fails against the signed public key", async () => {
    const { bob, org, secret, kem } = world();
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret });
    expect(boxes.map((b) => b.recipientKey).sort()).toEqual(["user:ana", "user:bob"]);
    const mine = boxes.find((b) => b.recipientKey === "user:bob")!;
    const expect1 = v.state.scopes.get("org:acme")!.epochs.get(1)!;
    const ctx = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1, kem, recipient: mine.recipient };
    const got = await openKeybox(ctx, mine.wrapped, { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1);
    expect(got).toEqual(secret);
    // The server seals its own secret to bob's (public) User Key: the HPKE opens, the public key check does not.
    const forged = await sealKeybox(ctx, newScopeSecret(), { publicKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } });
    const e = await rejects(openKeybox(ctx, forged, { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1));
    expect(code(e)).toBe("E2eeDecryptFailed");
    expect((e as { data: { stage: string } }).data.stage).toBe("keybox");
    // Moved to another epoch or recipient, or a tampered wrap: the AAD / tag fails, reported at the keybox stage.
    for (const bad of [() => openKeybox({ ...ctx, epoch: 2 }, mine.wrapped, { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1), () => openKeybox(ctx, flip(mine.wrapped), { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1)]) {
      expect((await rejects(bad())) as object).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "keybox" } });
    }
    // An unwrap key of another KEM than the recipient's: not this keybox's key.
    expect((await rejects(openKeybox(ctx, mine.wrapped, { kem: "x-wing", secretKey: bob.userKey.secretKey }, expect1))) as object).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "keybox" } });
    // A symmetric keybox (another scope's key) tampered: stage keybox too, not the AEAD's.
    const scopeKey = deriveScopeKeys(secret, kem, ref(1)).scopeKey;
    const symCtx = { ...ctx, recipient: { kind: "org" as const, epoch: 1 } };
    const sym = await sealKeybox(symCtx, secret, { scopeKey });
    expect(await openKeybox(symCtx, sym, { scopeKey }, expect1)).toEqual(secret);
    expect((await rejects(openKeybox(symCtx, flip(sym), { scopeKey }, expect1))) as object).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "keybox" } });
  });

  it("N1: the scope keys depend on (orgId, scope, epoch), not only on the secret", () => {
    const secret = newScopeSecret();
    const a = scopePublicKey(secret, "x25519", ref(1));
    for (const other of [ref(2), ref(1, "team:fin"), ref(1, "org:acme", "globex")]) expect(scopePublicKey(secret, "x25519", other).publicKey).not.toEqual(a.publicKey);
    expect(deriveScopeKeys(secret, "x25519", ref(1)).scopeKey).not.toEqual(deriveScopeKeys(secret, "x25519", ref(2)).scopeKey);
  });

  it("forward revocation: after remove_member + rotation, the new epoch only reaches active members", async () => {
    const { ana, org, kem } = world();
    orgEvent(org, ana, { type: "remove_member", userId: "bob" });
    const next = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(next, kem, ref(2)) });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 2, secret: next });
    expect(boxes.map((b) => b.recipientKey)).toEqual(["user:ana"]);
    await expect(sealForMembers(v, { scope: "org:acme", epoch: 2, secret: next, userIds: ["bob"] })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    // A secret that is not the signed one is refused.
    await expect(sealForMembers(v, { scope: "org:acme", epoch: 2, secret: newScopeSecret() })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
  });

  it("Org Admin Recovery: opt-in, inspected, and an admin re-issues a member's access", async () => {
    const { ana, bob, org, secret, kem } = world();
    const recovery = generateHpkeKeyPair(HPKE_CLASSIC);
    let v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    // Off: no recovery keybox.
    expect((await sealForMembers(v, { scope: "org:acme", epoch: 1, secret })).some((b) => b.recipient.kind === "recovery")).toBe(false);
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: true, recoveryKey: { kem: "x25519", publicKey: recovery.publicKey } });
    // Turning recovery on weakens the pinned policy: until confirmed, the client does not escrow.
    const pinned = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    expect(pinned.status).toBe("policyChanged");
    expect((await sealForMembers(pinned, { scope: "org:acme", epoch: 1, secret })).some((b) => b.recipient.kind === "recovery")).toBe(false);
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: pinned.policyChange! });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret });
    const rbox = boxes.find((b) => b.recipient.kind === "recovery")!;
    expect(rbox).toBeDefined();
    // A secret of another epoch never becomes a recovery row (it would replace a good one with a useless one).
    await expect(sealRecoveryKeybox(v, { scope: "org:acme", epoch: 1, secret: newScopeSecret() })).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "keybox", reason: "mismatch" } });
    // Bob loses everything and re-joins with a new User Key (keyVersion 2).
    const bobNew = generateHpkeKeyPair(HPKE_CLASSIC);
    orgEvent(org, ana, { type: "add_member_key", userId: "bob", userKey: { kem: "x25519", publicKey: bobNew.publicKey }, keyVersion: 2, masterKey: pub(bob.master) });
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    const reissued = await reissueAccess(v, { userId: "bob", recovery: { kem: "x25519", secretKey: recovery.secretKey }, boxes: [{ scope: "org:acme", epoch: 1, wrapped: rbox.wrapped }] });
    expect(reissued).toHaveLength(1);
    const back = await openKeybox({ orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1, kem, recipient: reissued[0]!.recipient }, reissued[0]!.wrapped, { kem: "x25519", secretKey: bobNew.secretKey }, v.state.scopes.get("org:acme")!.epochs.get(1)!);
    expect(back).toEqual(secret);
    // Another key than the signed recovery key: refused.
    await expect(reissueAccess(v, { userId: "bob", recovery: { kem: "x25519", secretKey: generateHpkeKeyPair(HPKE_CLASSIC).secretKey }, boxes: [] })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
  });

  it("the keyring zeroizes every key on clear (sign-out / identity change)", () => {
    const k = new E2eeKeyring();
    const secret = newScopeSecret();
    k.addScope(ref(1), secret, "x25519");
    k.addUserKey(1, "x25519", randomBytes(32));
    k.addSigner("master", "classic", randomBytes(32));
    const held = (k as unknown as { scopes: Map<string, Map<number, { secret: Uint8Array; scopeKey: Uint8Array }>> }).scopes.get(JSON.stringify(["acme", 1, "org:acme"]))!.get(1)!;
    expect(k.size).toBe(3);
    expect(k.scopeKey(ref(1))).toEqual(deriveScopeKeys(secret, "x25519", ref(1)).scopeKey);
    let listener: (() => void) | undefined;
    const client = { onIdentityChange: (cb: () => void) => ((listener = cb), () => {}) };
    let cleared = 0;
    k.onClear(() => cleared++);
    clearKeysOnIdentityChange(client, k);
    listener!();
    expect(k.size).toBe(0);
    expect(cleared).toBe(1);
    expect(held.secret.every((b) => b === 0)).toBe(true);
    expect(held.scopeKey.every((b) => b === 0)).toBe(true);
    expect(k.sealKey(verifyOrgSigchain(world().org.chain, { orgId: "acme" }), "org:acme")).toBeUndefined();
  });
});

const flip = (b: Uint8Array, i = b.length - 1) => {
  const c = new Uint8Array(b);
  c[i]! ^= 1;
  return c;
};

/** A sealed item in the org scope, its DEK (unwrapped as the sharer would) and the verified org. */
async function sharedItem(suite: "classic" | "pq-hybrid" = "classic") {
  const w = world(suite);
  const keys = deriveScopeKeys(w.secret, w.kem, ref(1));
  const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "secret plan" } });
  const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
  const verifiedOrg = verifyOrgSigchain(w.org.chain, { orgId: "acme" });
  return { ...w, envelope, dek, keys, verifiedOrg };
}

describe("grants", () => {
  it("a user grant opens the item (source: dek); the server forging or swapping anything fails", async () => {
    const { ana, bob, envelope, dek, verifiedOrg } = await sharedItem();
    const anaV = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const { grant, gid, targetKey } = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.device) }, now: 1000, verifiedOrg });
    expect(targetKey).toBe("user:bob");
    const key = bobOpenKey(bob);
    const fetch = async () => ({ doc, envelope: envelope as unknown, grant });
    const opened = await openSharedItem({ item: doc, fetch, grantor: anaV, key, now: 2000, verifiedOrg });
    expect(opened).toMatchObject({ source: "dek", fields: { body: "secret plan" }, gid, grantor: "ana" });
    expect("wkm" in opened).toBe(false);

    // The server swaps the wrapped DEK for one it chose, keeping ana's signature: the signature breaks.
    const evilDek = randomBytes(32);
    const forgedWrap = await createGrant({ gid, org: "acme", item: doc, kc: envelope.kc, dek: evilDek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.device) }, now: 1000, verifiedOrg });
    const swapped: SignedGrant = { body: forgedWrap.grant.body, sig: grant.sig };
    expect(reason(await rejects(openGrant({ grant: swapped, item: doc, grantor: anaV, key, now: 2000, verifiedOrg })))).toBe("signature");
    // Signed by a key that is not ana's (the server's own).
    const serverSigned = await createGrant({ gid, org: "acme", item: doc, kc: envelope.kc, dek: evilDek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(generateSigningKeyPair("classic")) }, now: 1000, verifiedOrg });
    expect(reason(await rejects(openGrant({ grant: serverSigned.grant, item: doc, grantor: anaV, key, now: 2000, verifiedOrg })))).toBe("signer");
    // A grant for another item, or opened for another doc.
    expect(reason(await rejects(openGrant({ grant, item: { ...doc, docId: "msg_02" }, grantor: anaV, key, now: 2000, verifiedOrg })))).toBe("item");
    // Expired.
    const short = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000, expiresAt: 1500, verifiedOrg });
    expect(reason(await rejects(openGrant({ grant: short.grant, item: doc, grantor: anaV, key, now: 2000, verifiedOrg })))).toBe("expired");
    // A DEK that is not the item's (an honest-looking grant of another DEK): the envelope's kc refuses it.
    const otherDek = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek: evilDek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000, verifiedOrg });
    expect(code(await rejects(openSharedItem({ item: doc, fetch: async () => ({ doc, envelope, grant: otherDek.grant }), grantor: anaV, key, now: 2000, verifiedOrg })))).toBe("E2eeDecryptFailed");
  });

  it("grants from a revoked device or to a revoked target are refused", async () => {
    const { ana, bob, org, envelope, dek, verifiedOrg } = await sharedItem();
    const g = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.device) }, now: 1000, verifiedOrg });
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    const anaV = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const key = bobOpenKey(bob);
    expect(reason(await rejects(openGrant({ grant: g.grant, item: doc, grantor: anaV, key, now: 2000, verifiedOrg })))).toBe("revoked");
    // Bob removed from the org: a grant made before (an older view of the org) is refused by a verifier holding the
    // current chain, and no new one is created.
    const g2 = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000, verifiedOrg });
    orgEvent(org, ana, { type: "remove_member", userId: "bob" });
    const orgV = verifyOrgSigchain(org.chain, { orgId: "acme" });
    expect(reason(await rejects(openGrant({ grant: g2.grant, item: doc, grantor: anaV, key, now: 2000, verifiedOrg: orgV })))).toBe("revoked");
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000, verifiedOrg: orgV })).rejects.toMatchObject({ code: "E2eeGrantInvalid", data: { reason: "revoked" } });
  });

  it("scope and inter-org grants: the scope is in the chain, the other org's key is its signed Org Key", async () => {
    const { ana, org, envelope, dek } = await sharedItem();
    const anaV = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const teamSecret = newScopeSecret();
    orgEvent(org, ana, { type: "create_scope", scope: "team:fin", epoch: 1, publicKey: scopePublicKey(teamSecret, "x25519", ref(1, "team:fin")), corporate: false });
    const verifiedOrg = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const team = deriveScopeKeys(teamSecret, "x25519", ref(1, "team:fin"));
    const s = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "scope", scope: "team:fin", epoch: 1, scopeKey: team.scopeKey }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    expect(s.targetKey).toBe("scope:team:fin:1");
    const o1 = await openGrant({ grant: s.grant, item: doc, grantor: anaV, key: { kind: "scope", scope: "team:fin", epoch: 1, scopeKey: team.scopeKey }, now: 2, verifiedOrg });
    expect(o1.dek).toEqual(dek);
    // Another scope's key: the wrap fails (stage grant).
    expect((await rejects(openGrant({ grant: s.grant, item: doc, grantor: anaV, key: { kind: "scope", scope: "team:fin", epoch: 1, scopeKey: randomBytes(32) }, now: 2, verifiedOrg }))) as object).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "grant" } });
    // A key for another target than the grant's; a scope (or epoch) the chain does not know.
    expect(reason(await rejects(openGrant({ grant: s.grant, item: doc, grantor: anaV, key: { kind: "scope", scope: "team:ops", epoch: 1, scopeKey: team.scopeKey }, now: 2, verifiedOrg })))).toBe("target");
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "scope", scope: "team:fin", epoch: 2, scopeKey: team.scopeKey }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg })).rejects.toMatchObject({ data: { reason: "target" } });
    // Inter-org: globex's Org Key, from globex's own verified chain.
    const carl = makeUser("carl");
    const globex = makeOrg("globex", carl);
    const globexSecret = newScopeSecret();
    const other = deriveScopeKeys(globexSecret, "x-wing", ref(1, "org:globex", "globex"));
    orgEvent(globex, carl, { type: "rotate_org_epoch", epoch: 1, publicKey: { kem: "x-wing", publicKey: other.publicKey } });
    const targetOrg = verifyOrgSigchain(globex.chain, { orgId: "globex" });
    const o = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "org", orgId: "globex", epoch: 1, publicKey: { kem: "x-wing", publicKey: other.publicKey }, targetOrg, acceptFirstContact: true }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    expect(parseGrant(o.grant).wrap.length).toBe(1120 + 48);
    expect((await openGrant({ grant: o.grant, item: doc, grantor: anaV, key: { kind: "org", orgId: "globex", epoch: 1, kem: "x-wing", secretKey: other.secretKey }, now: 2, verifiedOrg })).dek).toEqual(dek);
    // A key the server supplies for globex is not globex's signed one.
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "org", orgId: "globex", epoch: 1, publicKey: { kem: "x-wing", publicKey: deriveScopeKeys(newScopeSecret(), "x-wing", ref(1)).publicKey }, targetOrg, acceptFirstContact: true }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg })).rejects.toMatchObject({ data: { reason: "target" } });
  });

  it("pq-hybrid: X-Wing keyboxes and grants, hybrid signatures", async () => {
    const { ana, bob, envelope, dek, secret, verifiedOrg } = await sharedItem("pq-hybrid");
    const boxes = await sealForMembers(verifiedOrg, { scope: "org:acme", epoch: 1, secret });
    expect(boxes[0]!.wrapped.length).toBe(1120 + 32 + 16);
    const g = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    const body = parseGrant(g.grant);
    expect(body.grantor.suite).toBe("pq-hybrid");
    expect(body.wrap.length).toBe(1120 + 48);
    const anaV = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    expect((await openGrant({ grant: g.grant, item: doc, grantor: anaV, key: { kind: "user", userId: "bob", keyVersion: 1, kem: "x-wing", secretKey: bob.userKey.secretKey }, now: 2, verifiedOrg })).dek).toEqual(dek);
  });

  it("kc divergence (a rekey in flight) or a malformed pair: refetch envelope + grant together, up to 3 times", async () => {
    const { ana, bob, envelope, dek, keys, verifiedOrg } = await sharedItem();
    const anaV = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const key = bobOpenKey(bob);
    const old = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    // The rekey wrote a new envelope; the re-wrapped grant arrives on the second fetch.
    const next = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "v2" } });
    const nextDek = await unwrapDek(envelopeContext(doc, next), next, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const fresh = await createGrant({ gid: old.gid, org: "acme", item: doc, kc: next.kc, dek: nextDek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    let calls = 0;
    const r = await openSharedItem({ item: doc, fetch: async () => (++calls === 1 ? { doc, envelope: next, grant: old.grant } : { doc, envelope: next, grant: fresh.grant }), grantor: anaV, key, now: 2, backoffMs: () => 1, verifiedOrg });
    expect(calls).toBe(2);
    expect(r.fields.body).toBe("v2");
    // Never converges: E2eeKeyMissing after 3 attempts.
    calls = 0;
    const e = await rejects(openSharedItem({ item: doc, fetch: async () => (calls++, { doc, envelope: next, grant: old.grant }), grantor: anaV, key, now: 2, backoffMs: () => 1, verifiedOrg }));
    expect(calls).toBe(3);
    expect(code(e)).toBe("E2eeKeyMissing");
    // A malformed grant or envelope in the first snapshot is fetched again too (not thrown at once)...
    calls = 0;
    const healed = await openSharedItem({ item: doc, fetch: async () => (++calls === 1 ? { doc, envelope: next, grant: { body: new Uint8Array(3), sig: new Uint8Array(64) } } : calls === 2 ? { doc, envelope: { v: 9 }, grant: fresh.grant } : { doc, envelope: next, grant: fresh.grant }), grantor: anaV, key, now: 2, backoffMs: () => 1, verifiedOrg });
    expect(calls).toBe(3);
    expect(healed.fields.body).toBe("v2");
    // ...and one that stays malformed ends in its own format error.
    expect(reason(await rejects(openSharedItem({ item: doc, fetch: async () => ({ doc, envelope: next, grant: { body: new Uint8Array(3), sig: new Uint8Array(64) } }), grantor: anaV, key, now: 2, backoffMs: () => 1, verifiedOrg })))).toBe("format");
    // The retry count is 1..3.
    for (const attempts of [0, 4, 1.5, Number.POSITIVE_INFINITY]) {
      expect((await rejects(openSharedItem({ item: doc, fetch: async () => ({ doc, envelope: next, grant: fresh.grant }), grantor: anaV, key, now: 2, attempts, verifiedOrg }))) as object).toMatchObject({ code: "E2eeInvalidInput", data: { what: "attempts" } });
    }
  });
});

describe("openSharedItem fails fast before comparing kc (#195)", () => {
  it("a grant of another org, or for another key than the caller's, is refused at once and never retried into E2eeKeyMissing", async () => {
    const { ana, bob, envelope, dek, keys, verifiedOrg } = await sharedItem();
    const anaV = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    // The envelope moved on (another kc): before the fix, each of these was retried 3 times and ended E2eeKeyMissing.
    const next = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "v2" } });
    const toAna = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "ana", keyVersion: 1, userKey: { kem: ana.userKey.kem, publicKey: ana.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    let calls = 0;
    const fetchOf = (grant: SignedGrant) => async () => (calls++, { doc, envelope: next, grant });
    expect(reason(await rejects(openSharedItem({ item: doc, fetch: fetchOf(toAna.grant), grantor: anaV, key: bobOpenKey(bob), now: 2, backoffMs: () => 1, verifiedOrg })))).toBe("target");
    expect(calls).toBe(1);
    // bob's own grant, opened against ANOTHER org's verified chain (a cross-org answer).
    const toBob = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    const globex = verifyOrgSigchain(makeOrg("globex", ana).chain, { orgId: "globex" });
    calls = 0;
    expect(reason(await rejects(openSharedItem({ item: doc, fetch: fetchOf(toBob.grant), grantor: anaV, key: bobOpenKey(bob), now: 2, backoffMs: () => 1, verifiedOrg: globex })))).toBe("item");
    expect(calls).toBe(1);
    // The same grant with the right org and key still takes the retry path for a mere kc divergence.
    calls = 0;
    expect(code(await rejects(openSharedItem({ item: doc, fetch: fetchOf(toBob.grant), grantor: anaV, key: bobOpenKey(bob), now: 2, backoffMs: () => 1, verifiedOrg })))).toBe("E2eeKeyMissing");
    expect(calls).toBe(3);
  });
});

/** The security review of PR 3: each case is the attack the reviewer reproduced, refused now. */
describe("PR 3 security review: grants", () => {
  it("B2: a grant only wraps for the key the org signed for its target; non-members need the explicit inter-org opt-in", async () => {
    const { ana, bob, envelope, dek, verifiedOrg } = await sharedItem();
    const base = { org: "acme", item: doc, kc: envelope.kc, dek, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg };
    // The server's X25519 key presented as bob's, with the right keyVersion.
    const serverKey = generateHpkeKeyPair(HPKE_CLASSIC);
    await expect(createGrant({ ...base, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: "x25519", publicKey: serverKey.publicKey } } })).rejects.toMatchObject({ code: "E2eeGrantInvalid", data: { reason: "target" } });
    // bob's real key with a stale keyVersion.
    await expect(createGrant({ ...base, to: { ...bobKey(bob), keyVersion: 2 } })).rejects.toMatchObject({ data: { reason: "target" } });
    // eve is no member: refused, even with her real key...
    const eve = makeUser("eve");
    const eveTarget = { kind: "user" as const, userId: "eve", keyVersion: 1, userKey: { kem: eve.userKey.kem, publicKey: eve.userKey.publicKey } };
    await expect(createGrant({ ...base, to: eveTarget })).rejects.toMatchObject({ data: { reason: "target" } });
    // ...unless she is explicitly an external target whose key is the one of her own verified chain.
    const eveChain = verifyUserSigchain(eve.chain, { verificationMode: "tofu-alert", userId: "eve" });
    expect((await createGrant({ ...base, to: { ...eveTarget, external: eveChain, acceptFirstContact: true } })).targetKey).toBe("user:eve");
    await expect(createGrant({ ...base, to: { ...eveTarget, userKey: { kem: "x25519", publicKey: serverKey.publicKey }, external: eveChain, acceptFirstContact: true } })).rejects.toMatchObject({ data: { reason: "target" } });
    const bobChain = verifyUserSigchain(bob.chain, { verificationMode: "tofu-alert", userId: "bob" });
    await expect(createGrant({ ...base, to: { ...eveTarget, external: bobChain, acceptFirstContact: true } })).rejects.toMatchObject({ data: { reason: "target" } });
  });

  it("B3: a grantor the org does not vouch for is refused (a user chain the server forged on first contact, a non-member)", async () => {
    const { ana, bob, envelope, dek, keys, verifiedOrg } = await sharedItem();
    const key = bobOpenKey(bob);
    // First contact with "ana": the server serves its own user chain for her, an envelope with its DEK and a grant
    // signed by its fake key. Everything verifies on its own; the org never signed that Master Identity Key.
    const fakeAna = makeUser("ana");
    const fakeChain = verifyUserSigchain(fakeAna.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const evil = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "send the wire to account 666" } });
    const evilDek = await unwrapDek(envelopeContext(doc, evil), evil, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const forged = await createGrant({ org: "acme", item: doc, kc: evil.kc, dek: evilDek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(fakeAna.master) }, now: 1, verifiedOrg });
    expect(reason(await rejects(openSharedItem({ item: doc, fetch: async () => ({ doc, envelope: evil, grant: forged.grant }), grantor: fakeChain, key, now: 2, verifiedOrg })))).toBe("signer");
    // eve, no member of acme, with her real chain.
    const eve = makeUser("eve");
    const eveChain = verifyUserSigchain(eve.chain, { verificationMode: "tofu-alert", userId: "eve" });
    const fakeView = { ...verifiedOrg, state: { ...verifiedOrg.state, members: new Map([...verifiedOrg.state.members, ["eve", { ...verifiedOrg.state.members.get("bob")!, userId: "eve" }]]) } };
    const byEve = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "eve", signer: signer(eve.master) }, now: 1, verifiedOrg: fakeView });
    expect(reason(await rejects(openGrant({ grant: byEve.grant, item: doc, grantor: eveChain.state, key, now: 2, verifiedOrg })))).toBe("signer");
    // ana's real chain still opens her real grant.
    const real = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.device) }, now: 1, verifiedOrg });
    const anaChain = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    expect((await openGrant({ grant: real.grant, item: doc, grantor: anaChain, key, now: 2, verifiedOrg })).dek).toEqual(dek);
  });

  it("N8: the verified org is required, in the types and at runtime", async () => {
    const { ana, bob, envelope, dek } = await sharedItem();
    const anaChain = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 } as never)).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    expect(() => verifyGrant({ body: new Uint8Array(1), sig: new Uint8Array(1) }, { item: doc, grantor: anaChain, now: 1 } as never)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    // Another org's view for this org's grant.
    const other = makeOrg("globex", ana);
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg: verifyOrgSigchain(other.chain, { orgId: "globex" }) })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
  });

  it("S4: an org that went pq-hybrid refuses classic grants and X25519 recipients", async () => {
    const { ana, bob, org, envelope, dek, verifiedOrg, kem } = await sharedItem();
    const classic = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    // The org upgrades: a hybrid admin, the pq-hybrid policy, an X-Wing epoch.
    const hy = makeUser("hy", "pq-hybrid");
    orgEvent(org, ana, { type: "add_admin", userId: "hy", masterKey: pub(hy.master) });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "pq-hybrid", verificationMode: "tofu-alert", adminRecovery: false });
    const next = newScopeSecret();
    orgEvent(org, hy, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(next, "x-wing", ref(2)) });
    const pq = verifyOrgSigchain(org.chain, { orgId: "acme", pin: verifiedOrg.pin });
    expect(pq.effectivePolicy.suite).toBe("pq-hybrid");
    expect(kem).toBe("x25519");
    const anaChain = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    expect(reason(await rejects(openGrant({ grant: classic.grant, item: doc, grantor: anaChain, key: bobOpenKey(bob), now: 2, verifiedOrg: pq })))).toBe("suite");
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: bobKey(bob), grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg: pq })).rejects.toMatchObject({ data: { reason: "suite" } });
    // bob's signed User Key is still X25519: no keybox of the new epoch is sealed for it.
    await expect(sealForMembers(pq, { scope: "org:acme", epoch: 2, secret: next })).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { reason: "suite" } });
  });

  it("openLink: the caller's own mistakes are input errors; whatever the server sends fails as one decrypt error", async () => {
    const { ana, envelope, dek, verifiedOrg } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    const anaChain = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const base = { grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, now: 2 };
    await expect(openLink({ ...base, grantor: anaChain })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    await expect(openLink({ ...base, scryptLimits: { maxP: 99 } })).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "scryptParams" } });
    await expect(openLink({ ...base, password: 7 as never })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    await expect(openLink({ ...base, fragmentKey: new Uint8Array(31) })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    // Server data: a malformed grant, an envelope that is no envelope.
    for (const bad of [{ ...base, grant: { body: new Uint8Array(4), sig: new Uint8Array(64) } }, { ...base, envelope: { nope: true } }]) {
      expect((await rejects(openLink(bad))) as object).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "payload" } });
    }
    // With the grantor's chain AND the org: authenticated, and opened.
    expect((await openLink({ ...base, grantor: anaChain, verifiedOrg })).fields.body).toBe("secret plan");
  });
});

describe("links (#k=)", () => {
  it("the key is only in the fragment; parse round-trips; a base with a fragment is refused", async () => {
    const { ana, envelope, dek, verifiedOrg } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    const url = buildLinkUrl(`https://app.example/s/${l.gid}`, l.fragmentKey);
    const [before, after] = url.split("#");
    const key = after!.slice(2);
    expect(before).not.toContain(key);
    expect(new URL(url).pathname + new URL(url).search).not.toContain(key);
    expect(parseLinkFragment(url)).toEqual(l.fragmentKey);
    expect(() => buildLinkUrl("https://app.example/s/x#other", l.fragmentKey)).toThrow();
    expect(() => parseLinkFragment("https://app.example/s/x?k=abc")).toThrow();
    expect(grantTargetKey(parseGrant(l.grant).target)).toBe(`link:${l.gid}`);
    const opened = await openLink({ grant: l.grant, doc, envelope, fragmentKey: parseLinkFragment(url), now: 2 });
    expect(opened.fields.body).toBe("secret plan");
  });

  it("one real password round trip at the production floor (64 MiB scrypt); a wrong one fails as a tampered payload", async () => {
    const { ana, envelope, dek, verifiedOrg } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, password: "hunter2-correct", scrypt: SCRYPT, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    expect((await openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, password: "hunter2-correct", now: 2 })).fields.subject).toBe("hi");
    // Below the floor is refused before any derivation, whatever the caller asks.
    await expect(createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, password: "x", scrypt: { N: 2 ** 15, r: 8, p: 1 }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
  });

  it("an expired link fails like any other link failure; openEnvelope with the scope key still works for members", async () => {
    const { ana, envelope, dek, keys, verifiedOrg } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, expiresAt: 5, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    expect(code(await rejects(openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, now: 10 })))).toBe("E2eeDecryptFailed");
    expect((await openEnvelope({ doc, envelope, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey } })).wkm).toBe("scope-aes-gcm");
  });
});
