/**
 * Keyboxes (forged ones fail against the signed public key), Org Admin Recovery, the keyring's zeroization, grants
 * (signed, bound to item / target / kc / gid), the kc-divergence retry and `#k=` links (key only in the fragment,
 * wrong password indistinguishable from a tampered payload).
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, randomBytes } from "../src/crypto/index.ts";
import { openEnvelope, sealEnvelope, unwrapDek, envelopeContext } from "../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../src/envelope.ts";
import { isE2eeError } from "../src/errors.ts";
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
  type SignedGrant,
} from "../src/grants.ts";
import { clearKeysOnIdentityChange, deriveScopeKeys, E2eeKeyring, newScopeSecret, openKeybox, reissueAccess, scopePublicKey, sealForMembers, sealKeybox } from "../src/keys.ts";
import { verifyOrgSigchain, verifyUserSigchain } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, orgEvent, pub, signer } from "./chains.ts";

const SCRYPT = { N: 2 ** 16, r: 8, p: 1 }; // the floor (64 MiB): fast enough for tests
const doc = { shard: "org:acme", table: "messages", docId: "msg_01" };

function code(e: unknown) {
  return (e as { code?: string }).code;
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
  if (suite === "pq-hybrid") orgEvent(org, ana, { type: "set_policy", enabled: true, modules: [], suite, verificationMode: "tofu-alert", adminRecovery: false });
  orgEvent(org, ana, memberKey(ana));
  orgEvent(org, ana, memberKey(bob));
  const secret = newScopeSecret();
  orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, kem) });
  return { ana, bob, org, secret, kem: kem as "x25519" | "x-wing" };
}

describe("keyboxes", () => {
  it("members get the scope secret; a keybox the server forged fails against the signed public key", async () => {
    const { bob, org, secret, kem } = world();
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret });
    expect(boxes.map((b) => b.recipientKey).sort()).toEqual(["user:ana", "user:bob"]);
    const mine = boxes.find((b) => b.recipientKey === "user:bob")!;
    const expect1 = v.state.scopes.get("org:acme")!.epochs.get(1)!;
    const ctx = { orgId: "acme", scope: "org:acme", epoch: 1, kem, recipient: mine.recipient };
    const got = await openKeybox(ctx, mine.wrapped, { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1);
    expect(got).toEqual(secret);
    // The server seals its own secret to bob's (public) User Key: the HPKE opens, the public key check does not.
    const forged = await sealKeybox(ctx, newScopeSecret(), { publicKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } });
    const e = await rejects(openKeybox(ctx, forged, { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1));
    expect(code(e)).toBe("E2eeDecryptFailed");
    expect((e as { data: { stage: string } }).data.stage).toBe("keybox");
    // Moved to another epoch or recipient: the AAD fails.
    expect(code(await rejects(openKeybox({ ...ctx, epoch: 2 }, mine.wrapped, { kem: bob.userKey.kem, secretKey: bob.userKey.secretKey }, expect1)))).toBe("E2eeDecryptFailed");
  });

  it("forward revocation: after remove_member + rotation, the new epoch only reaches active members", async () => {
    const { ana, org, kem } = world();
    orgEvent(org, ana, { type: "remove_member", userId: "bob" });
    const next = newScopeSecret();
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(next, kem) });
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
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: [], suite: "classic", verificationMode: "tofu-alert", adminRecovery: true, recoveryKey: { kem: "x25519", publicKey: recovery.publicKey } });
    // Turning recovery on weakens the pinned policy: until confirmed, the client does not escrow.
    const pinned = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    expect(pinned.status).toBe("policyChanged");
    expect((await sealForMembers(pinned, { scope: "org:acme", epoch: 1, secret })).some((b) => b.recipient.kind === "recovery")).toBe(false);
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: { chainGen: 1, seq: pinned.policyChange!.seq } });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret });
    const rbox = boxes.find((b) => b.recipient.kind === "recovery")!;
    expect(rbox).toBeDefined();
    // Bob loses everything and re-joins with a new User Key (keyVersion 2).
    const bobNew = generateHpkeKeyPair(HPKE_CLASSIC);
    orgEvent(org, ana, { type: "add_member_key", userId: "bob", userKey: { kem: "x25519", publicKey: bobNew.publicKey }, keyVersion: 2, masterKey: pub(bob.master) });
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    const reissued = await reissueAccess(v, { userId: "bob", recovery: { kem: "x25519", secretKey: recovery.secretKey }, boxes: [{ scope: "org:acme", epoch: 1, wrapped: rbox.wrapped }] });
    expect(reissued).toHaveLength(1);
    const back = await openKeybox({ orgId: "acme", scope: "org:acme", epoch: 1, kem, recipient: reissued[0]!.recipient }, reissued[0]!.wrapped, { kem: "x25519", secretKey: bobNew.secretKey }, v.state.scopes.get("org:acme")!.epochs.get(1)!);
    expect(back).toEqual(secret);
    // Another key than the signed recovery key: refused.
    await expect(reissueAccess(v, { userId: "bob", recovery: { kem: "x25519", secretKey: generateHpkeKeyPair(HPKE_CLASSIC).secretKey }, boxes: [] })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
  });

  it("the keyring zeroizes every key on clear (sign-out / identity change)", () => {
    const k = new E2eeKeyring();
    const secret = newScopeSecret();
    k.addScope("org:acme", 1, secret, "x25519");
    k.addUserKey(1, "x25519", randomBytes(32));
    k.addSigner("master", "classic", randomBytes(32));
    const held = (k as unknown as { scopes: Map<string, Map<number, { secret: Uint8Array; scopeKey: Uint8Array }>> }).scopes.get("org:acme")!.get(1)!;
    expect(k.size).toBe(3);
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
    expect(k.sealKey("org:acme")).toBeUndefined();
  });
});

/** A sealed item in the org scope, its DEK (unwrapped as the sharer would) and a grant for bob. */
async function sharedItem(suite: "classic" | "pq-hybrid" = "classic") {
  const w = world(suite);
  const keys = deriveScopeKeys(w.secret, w.kem);
  const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "secret plan" } });
  const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
  return { ...w, envelope, dek, keys };
}

describe("grants", () => {
  it("a user grant opens the item (source: dek); the server forging or swapping anything fails", async () => {
    const { ana, bob, org, envelope, dek } = await sharedItem();
    const orgV = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const anaV = verifyUserSigchain(ana.chain, { userId: "ana" }).state;
    const { grant, gid, targetKey } = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.device) }, now: 1000, orgState: orgV.state });
    expect(targetKey).toBe("user:bob");
    const key = { kind: "user" as const, userId: "bob", keyVersion: 1, kem: bob.userKey.kem, secretKey: bob.userKey.secretKey };
    const fetch = async () => ({ doc, envelope: envelope as unknown, grant });
    const opened = await openSharedItem({ fetch, grantor: anaV, key, now: 2000, orgState: orgV.state });
    expect(opened).toMatchObject({ source: "dek", fields: { body: "secret plan" }, gid, grantor: "ana" });
    expect("wkm" in opened).toBe(false);

    // The server swaps the wrapped DEK for one it chose: the signature breaks.
    const evilDek = randomBytes(32);
    const forgedWrap = await createGrant({ gid, org: "acme", item: doc, kc: envelope.kc, dek: evilDek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(generateSigningKeyPair("classic")) }, now: 1000 });
    const swapped: SignedGrant = { body: forgedWrap.grant.body, sig: grant.sig };
    expect(code(await rejects(openGrant({ grant: swapped, item: doc, grantor: anaV, key, now: 2000 })))).toBe("E2eeGrantInvalid");
    // Signed by a key that is not ana's (the server's own).
    expect((await rejects(openGrant({ grant: forgedWrap.grant, item: doc, grantor: anaV, key, now: 2000 })) as { data: { reason: string } }).data.reason).toBe("signer");
    // A grant for another item, or opened for another doc.
    expect((await rejects(openGrant({ grant, item: { ...doc, docId: "msg_02" }, grantor: anaV, key, now: 2000 })) as { data: { reason: string } }).data.reason).toBe("item");
    // Expired.
    const short = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000, expiresAt: 1500 });
    expect((await rejects(openGrant({ grant: short.grant, item: doc, grantor: anaV, key, now: 2000 })) as { data: { reason: string } }).data.reason).toBe("expired");
    // A DEK that is not the item's (an honest-looking grant of another DEK): the envelope's kc refuses it.
    const otherDek = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek: evilDek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000 });
    expect(code(await rejects(openSharedItem({ fetch: async () => ({ doc, envelope, grant: otherDek.grant }), grantor: anaV, key, now: 2000 })))).toBe("E2eeDecryptFailed");
  });

  it("grants from a revoked device or to a revoked target are refused", async () => {
    const { ana, bob, org, envelope, dek } = await sharedItem();
    const g = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.device) }, now: 1000 });
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    const anaV = verifyUserSigchain(ana.chain, { userId: "ana" }).state;
    const key = { kind: "user" as const, userId: "bob", keyVersion: 1, kem: bob.userKey.kem, secretKey: bob.userKey.secretKey };
    expect((await rejects(openGrant({ grant: g.grant, item: doc, grantor: anaV, key, now: 2000 })) as { data: { reason: string } }).data.reason).toBe("revoked");
    // Bob removed from the org: grants to him are refused by a verifier holding the org chain, and not created.
    orgEvent(org, ana, { type: "remove_member", userId: "bob" });
    const orgV = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const g2 = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000 });
    expect((await rejects(openGrant({ grant: g2.grant, item: doc, grantor: anaV, key, now: 2000, orgState: orgV.state })) as { data: { reason: string } }).data.reason).toBe("revoked");
    await expect(createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1000, orgState: orgV.state })).rejects.toMatchObject({ code: "E2eeGrantInvalid" });
  });

  it("scope and inter-org grants", async () => {
    const { ana, envelope, dek } = await sharedItem();
    const anaV = verifyUserSigchain(ana.chain, { userId: "ana" }).state;
    const team = deriveScopeKeys(newScopeSecret(), "x25519");
    const s = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "scope", scope: "team:fin", epoch: 3, scopeKey: team.scopeKey }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    expect(s.targetKey).toBe("scope:team:fin:3");
    const o1 = await openGrant({ grant: s.grant, item: doc, grantor: anaV, key: { kind: "scope", scope: "team:fin", epoch: 3, scopeKey: team.scopeKey }, now: 2 });
    expect(o1.dek).toEqual(dek);
    // Another scope's key: the wrap fails.
    expect(code(await rejects(openGrant({ grant: s.grant, item: doc, grantor: anaV, key: { kind: "scope", scope: "team:fin", epoch: 3, scopeKey: randomBytes(32) }, now: 2 })))).toBe("E2eeDecryptFailed");
    // A key for another target than the grant's.
    expect((await rejects(openGrant({ grant: s.grant, item: doc, grantor: anaV, key: { kind: "scope", scope: "team:ops", epoch: 3, scopeKey: team.scopeKey }, now: 2 })) as { data: { reason: string } }).data.reason).toBe("target");
    const other = deriveScopeKeys(newScopeSecret(), "x-wing");
    const o = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "org", orgId: "globex", epoch: 1, publicKey: { kem: "x-wing", publicKey: other.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    expect(parseGrant(o.grant).wrap.length).toBe(1120 + 48);
    expect((await openGrant({ grant: o.grant, item: doc, grantor: anaV, key: { kind: "org", orgId: "globex", epoch: 1, kem: "x-wing", secretKey: other.secretKey }, now: 2 })).dek).toEqual(dek);
  });

  it("pq-hybrid: X-Wing keyboxes and grants, hybrid signatures", async () => {
    const { ana, bob, org, envelope, dek, secret } = await sharedItem("pq-hybrid");
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 1, secret });
    expect(boxes[0]!.wrapped.length).toBe(1120 + 32 + 16);
    const g = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: "x-wing", publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    const body = parseGrant(g.grant);
    expect(body.grantor.suite).toBe("pq-hybrid");
    expect(body.wrap.length).toBe(1120 + 48);
    const anaV = verifyUserSigchain(ana.chain, { userId: "ana" }).state;
    expect((await openGrant({ grant: g.grant, item: doc, grantor: anaV, key: { kind: "user", userId: "bob", keyVersion: 1, kem: "x-wing", secretKey: bob.userKey.secretKey }, now: 2 })).dek).toEqual(dek);
  });

  it("kc divergence (a rekey in flight): refetch envelope + grant together, up to 3 times, then E2eeKeyMissing", async () => {
    const { ana, bob, envelope, dek, keys } = await sharedItem();
    const anaV = verifyUserSigchain(ana.chain, { userId: "ana" }).state;
    const key = { kind: "user" as const, userId: "bob", keyVersion: 1, kem: bob.userKey.kem, secretKey: bob.userKey.secretKey };
    const old = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    // The rekey wrote a new envelope; the re-wrapped grant arrives on the second fetch.
    const next = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "v2" } });
    const nextDek = await unwrapDek(envelopeContext(doc, next), next, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const fresh = await createGrant({ gid: old.gid, org: "acme", item: doc, kc: next.kc, dek: nextDek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: bob.userKey.kem, publicKey: bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    let calls = 0;
    const r = await openSharedItem({ fetch: async () => (++calls === 1 ? { doc, envelope: next, grant: old.grant } : { doc, envelope: next, grant: fresh.grant }), grantor: anaV, key, now: 2, backoffMs: () => 1 });
    expect(calls).toBe(2);
    expect(r.fields.body).toBe("v2");
    // Never converges: E2eeKeyMissing after 3 attempts.
    calls = 0;
    const e = await rejects(openSharedItem({ fetch: async () => (calls++, { doc, envelope: next, grant: old.grant }), grantor: anaV, key, now: 2, backoffMs: () => 1 }));
    expect(calls).toBe(3);
    expect(code(e)).toBe("E2eeKeyMissing");
  });
});

describe("links (#k=)", () => {
  it("the key is only in the fragment; parse round-trips; a base with a fragment is refused", async () => {
    const { ana, envelope, dek } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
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

  it("wrong password and tampered payload fail identically (no oracle)", async () => {
    const { ana, envelope, dek } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, password: "hunter2-correct", scrypt: SCRYPT, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    expect((await openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, password: "hunter2-correct", now: 2 })).fields.subject).toBe("hi");
    const wrongPassword = await rejects(openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, password: "hunter3", now: 2 }));
    const noPassword = await rejects(openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, now: 2 }));
    const ct = new Uint8Array(envelope.ct);
    ct[0]! ^= 1;
    const tampered: E2eeEnvelope = { ...envelope, ct };
    const badPayload = await rejects(openLink({ grant: l.grant, doc, envelope: tampered, fragmentKey: l.fragmentKey, password: "hunter2-correct", now: 2 }));
    const wrongKey = await rejects(openLink({ grant: l.grant, doc, envelope, fragmentKey: randomBytes(32), password: "hunter2-correct", now: 2 }));
    const shape = (e: unknown) => JSON.stringify({ code: code(e), message: (e as Error).message, data: (e as { data: unknown }).data, cause: (e as { cause?: unknown }).cause, keys: Object.keys(e as object).sort() });
    expect(shape(wrongPassword)).toBe(shape(badPayload));
    expect(shape(noPassword)).toBe(shape(badPayload));
    expect(shape(wrongKey)).toBe(shape(badPayload));
    expect(code(badPayload)).toBe("E2eeDecryptFailed");
    expect((badPayload as { data: unknown }).data).toEqual({ stage: "payload" });
    for (const e of [wrongPassword, badPayload]) expect(isE2eeError(JSON.parse(JSON.stringify({ name: "AppError", kind: "app", code: code(e), message: (e as Error).message, data: (e as { data: unknown }).data })))).toBe(true);
    // The wrap commits to its parameters: the server swapping the scrypt salt or moving the wrap to another grant fails the same way.
    const swappedParams = await createLinkGrant({ gid: l.gid, org: "acme", item: doc, kc: envelope.kc, dek, password: "hunter2-correct", scrypt: SCRYPT, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    expect(shape(await rejects(openLink({ grant: swappedParams.grant, doc, envelope, fragmentKey: l.fragmentKey, password: "hunter2-correct", now: 2 })))).toBe(shape(badPayload));
  });

  it("an expired link fails like any other link failure; openEnvelope with the scope key still works for members", async () => {
    const { ana, envelope, dek, keys } = await sharedItem();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, expiresAt: 5, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1 });
    expect(code(await rejects(openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, now: 10 })))).toBe("E2eeDecryptFailed");
    expect((await openEnvelope({ doc, envelope, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey } })).wkm).toBe("scope-aes-gcm");
  });
});
