/**
 * Key Transparency against a lying server (docs/design/e2ee.md §10, §11.2 PR 9 criteria (a)–(k)). The honest log is
 * the engine `e2eeComponent` runs (`MemoryKtLog`); the witness is the reference one over its own storage; the client
 * is `verifyUserWithKt` / `verifyOrgWithKt`. The server lies with what it controls: which STH and proofs it serves, a
 * fork of its log that replays the same history and diverges, and epochs it forges with correct proofs.
 * (Real Durable Objects, the component's rows and a witness in its own DO: test/workerd/kt.test.ts.)
 */
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "../src/crypto/index.ts";
import { ktCovers, verifyOrgWithKt, verifyUserWithKt, assertWitnessForMode } from "../src/kt/verify.ts";
import { compareGossip, decodeGossip, encodeGossip, httpWitness, witnessHttpHandler } from "../src/kt/witness.ts";
import { signSth, ktPinFromJSON, ktPinToJSON } from "../src/kt/sth.ts";
import { KT_LIMITS } from "../src/kt/core.ts";
import { linkRef, signingKeyId, type SignedLink } from "../src/sigchain.ts";
import { append, makeOrg, memberKey, orgEvent, pub, signer } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";
import { assertionFor, entryOf, forgeEpoch, forgeStep, ktUser, newWitness, relay, ScriptedLog, T0, userReset } from "./kt-world.ts";

const MIN = 60_000;
const ana$ = { chain: "user" as const, entity: "ana" };
const acme$ = { chain: "org" as const, entity: "acme" };
const opts = (userId: string, extra: Record<string, unknown> = {}) => ({ userId, verificationMode: "tofu-alert" as const, ...extra });

/** Ana (the org's creator) and Bob in the directory log; the org log for acme; both witnessed. */
async function world() {
  const ana = ktUser("ana");
  const bob = ktUser("bob");
  const users = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain).publish([ana$, { chain: "user", entity: "bob" }], T0);
  const w = newWitness();
  await relay(users.log, w.witness);
  const org = makeOrg("acme", ana);
  orgEvent(org, ana, memberKey(bob));
  orgEvent(org, ana, { type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
  const orgs = new ScriptedLog("org:acme").setLinks("org", "acme", 1, org.chain).publish([acme$], T0);
  await relay(orgs.log, w.witness);
  return { ana, bob, users, org, orgs, ...w };
}

describe("KT: the honest path", () => {
  it("first contact with a user, verified under the witness's highest STH", async () => {
    const { users, witness, ana } = await world();
    const r = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict", idpKeys: { "https://auth.example.test": pub(generateSigningKeyPair("classic")) } }).catch((e) => e);
    // A wrong IdP key: the assertion does not verify.
    expect((r as { code?: string }).code).toBe("KtUnauthenticatedHeadError");
    const ok = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" });
    expect(ok.ktStatus).toBe("verified");
    expect(ok.entry.latestSeq).toBe(2);
    expect(ok.state.seq).toBe(2);
    expect(ok.pendingLinks).toBe(0);
    // The log pin round-trips as JSON.
    expect(ktPinFromJSON(JSON.parse(JSON.stringify(ktPinToJSON(ok.ktPin)))).sth.treeSize).toBe(ok.sth.treeSize);
  });

  it("an org, and the provenance primitive (ktCovers)", async () => {
    const { orgs, witness, org } = await world();
    const r = await verifyOrgWithKt(org.chain, { orgId: "acme" }, { bundle: orgs.log.bundle("org", "acme")!, logId: "org:acme", witness, verificationMode: "tofu-alert" });
    expect(r.ktStatus).toBe("verified");
    expect(ktCovers(r, { chainGen: 1, seq: 3 })).toBe(true);
    // A link the map does not hold yet (appended after the batch) is not covered: it waits for the next one.
    expect(ktCovers(r, { chainGen: 1, seq: 4 })).toBe(false);
    expect(ktCovers({ ...r, ktStatus: "unverified-offline" }, { chainGen: 1, seq: 1 })).toBe(false);
  });

  it("links newer than the map are not trusted until the next batch", async () => {
    const { users, witness, ana } = await world();
    const extra = [...ana.chain];
    append(extra, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    users.setLinks("user", "ana", 1, extra);
    const r = await verifyUserWithKt(extra, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" });
    expect(r.state.seq).toBe(2);
    expect(r.pendingLinks).toBe(1);
    users.publish([ana$], T0 + MIN);
    await relay(users.log, witness);
    const r2 = await verifyUserWithKt(extra, opts("ana", { pin: r.pin }), { bundle: users.log.bundle("user", "ana", r.ktPin.sth.treeSize)!, logId: "users", ktPin: r.ktPin, witness, verificationMode: "strict" });
    expect(r2.state.seq).toBe(3);
  });
});

describe("(a) superseded keys and heads, first contact included", () => {
  it("an STH older than witness.highestSth is refused, even internally consistent", async () => {
    const { users, witness, ana } = await world();
    const oldBundle = users.log.bundle("user", "ana")!;
    const rotated = [...ana.chain];
    append(rotated, "user", "ana", { type: "rotate_user_key", userKey: { kem: "x25519", publicKey: new Uint8Array(32).fill(7) }, keyVersion: 2 }, [signer(ana.master)]);
    users.setLinks("user", "ana", 1, rotated).publish([ana$], T0 + MIN);
    await relay(users.log, witness);
    // First contact (no pin), both modes: the server serves the old STH with the old head.
    for (const mode of ["strict", "tofu-alert"] as const) await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), { bundle: oldBundle, logId: "users", witness, verificationMode: mode }), "KtSupersededKeyError", { reason: "sth" });
  });

  it("a head behind the map's entry, or another generation, is refused", async () => {
    const { users, witness, ana } = await world();
    const b = users.log.bundle("user", "ana")!;
    await rejectsWith(verifyUserWithKt(ana.chain.slice(0, 1), opts("ana"), { bundle: b, logId: "users", witness, verificationMode: "strict" }), "KtSupersededKeyError", { reason: "head" });
    // After a reset is mapped, the previous generation is superseded.
    const r = userReset(ana);
    users.setLinks("user", "ana", 2, r.chain).publish([ana$], T0 + MIN);
    await relay(users.log, witness);
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" }), "KtSupersededKeyError", { reason: "generation" });
  });

  it("an entity the map does not hold yet is pending, never trusted", async () => {
    const { users, witness } = await world();
    const eve = ktUser("eve");
    await rejectsWith(verifyUserWithKt(eve.chain, opts("eve"), { bundle: users.log.bundle("user", "eve")!, logId: "users", witness, verificationMode: "strict" }), "KtSupersededKeyError", { reason: "pending" });
  });

  it("a head the map holds at another hash is a split view", async () => {
    const { users, witness, ana } = await world();
    const other = [ana.chain[0]!];
    append(other, "user", "ana", { type: "add_device", deviceId: "ana-laptop", signingKey: pub(ana.device) }, [signer(ana.master), signer(ana.device)]);
    await rejectsWith(verifyUserWithKt(other, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" }), "KtSplitViewDetected", { reason: "fork" });
  });
});

describe("(b) an authentic link paired with an inflated latestSeq", () => {
  it("is refused by the witness, without poisoning highestSth or blocking the next legitimate links", async () => {
    const { users, witness, ana } = await world();
    const before = (await witness.highest("users"))!;
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    // The lying fork maps seq 3's hash as latestSeq 9 (an attempt to lock ana out).
    const liar = users.fork().setLinks("user", "ana", 1, ext);
    forgeEpoch(liar.log, [{ ...ana$, next: { ...entryOf(ext[2]!, "user", T0 + MIN, T0), latestSeq: 9 } }], T0 + MIN);
    await rejectsWith(relay(liar.log, witness), "KtUnauthenticatedHeadError", { reason: "seq" });
    expect((await witness.highest("users"))!.treeSize).toBe(before.treeSize);
    // An unauthenticated head (a hash no signed link has) is refused too.
    const liar2 = users.fork().setLinks("user", "ana", 1, ext);
    forgeEpoch(liar2.log, [{ ...ana$, next: { ...entryOf(ext[2]!, "user", T0 + MIN, T0), latestSigchainHash: new Uint8Array(32).fill(1) } }], T0 + MIN);
    await rejectsWith(relay(liar2.log, witness), "KtUnauthenticatedHeadError", { reason: "hash" });
    // A link not signed by ana's Master Identity Key.
    const forged = [...ana.chain];
    append(forged, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(generateSigningKeyPair("classic"))]);
    // The honest batch runs the witness's own check: it never maps it (only ana is blocked).
    const honest3 = users.fork().setLinks("user", "ana", 1, forged);
    expect(honest3.log.publish([ana$], T0 + MIN).blocked).toEqual([{ chain: "user", entity: "ana", chainGen: 1, seq: 3, reason: "links" }]);
    // A lying server that maps it anyway: the witness refuses.
    const liar3 = users.fork().setLinks("user", "ana", 1, forged);
    forgeStep(liar3.log, "user", "ana", forged[2]!, T0 + MIN);
    await rejectsWith(relay(liar3.log, witness), "KtUnauthenticatedHeadError", { reason: "links" });
    // The honest server's next batch goes through.
    users.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    expect((await relay(users.log, witness))!.treeSize).toBe(before.treeSize + 1);
  });
});

describe("(c) org_init, a conflicting init, and recovery_reset with the IdP assertion", () => {
  it("an org_init whose orgId or root key is not the one co-signed is refused", async () => {
    const { ana, witness } = await world();
    // Another org's payload under acme's entity.
    const bad: SignedLink[] = [];
    const root = generateSigningKeyPair("classic");
    append(bad, "org", "acme2", { type: "org_init", orgId: "evil", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
    const l1 = new ScriptedLog("org:acme2").setLinks("org", "acme2", 1, bad);
    expect(l1.log.publish([{ chain: "org", entity: "acme2" }], T0).blocked.map((b) => b.reason)).toEqual(["links"]);
    forgeStep(l1.log, "org", "acme2", bad[0]!, T0);
    await rejectsWith(relay(l1.log, witness), "KtUnauthenticatedHeadError", { reason: "entity" });
    // A root key in the payload that did not sign.
    const bad2: SignedLink[] = [];
    append(bad2, "org", "acme3", { type: "org_init", orgId: "acme3", orgRootKey: pub(generateSigningKeyPair("classic")), creatorUserId: "ana", creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
    const l2 = new ScriptedLog("org:acme3").setLinks("org", "acme3", 1, bad2);
    expect(l2.log.publish([{ chain: "org", entity: "acme3" }], T0).blocked.map((b) => b.reason)).toEqual(["links"]);
    forgeStep(l2.log, "org", "acme3", bad2[0]!, T0);
    await rejectsWith(relay(l2.log, witness), "KtUnauthenticatedHeadError");
    // A creator whose Master Identity Key is not the one the witness accepted for the creator's own chain.
    const mallory = generateSigningKeyPair("classic");
    const bad3: SignedLink[] = [];
    append(bad3, "org", "acme4", { type: "org_init", orgId: "acme4", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(mallory) }, [signer(root), signer(mallory)]);
    const l3 = new ScriptedLog("org:acme4").setLinks("org", "acme4", 1, bad3).publish([{ chain: "org", entity: "acme4" }], T0);
    await rejectsWith(relay(l3.log, witness), "KtUnauthenticatedHeadError", { reason: "creator" });
  });

  it("a second init competing in the same generation is a split view", async () => {
    const { users, witness } = await world();
    const ana2 = ktUser("ana");
    const liar = users.fork().setLinks("user", "ana", 1, ana2.chain.slice(0, 1));
    forgeEpoch(liar.log, [{ ...ana$, next: entryOf(ana2.chain[0]!, "user", T0 + MIN, T0 + MIN) }], T0 + MIN);
    // old (1, 2) → new (1, 1): down, refused.
    await rejectsWith(relay(liar.log, witness), "KtUnauthenticatedHeadError", { reason: "rollback" });
    // A competing init at the SAME position as the witnessed one (a fresh log mapping only seq 1).
    const carol = ktUser("carol");
    const honest = new ScriptedLog("users").setLinks("user", "carol", 1, carol.chain.slice(0, 1)).publish([{ chain: "user", entity: "carol" }], T0);
    const { witness: w2 } = newWitness();
    await relay(honest.log, w2);
    const carol2 = ktUser("carol");
    const fork = honest.fork().setLinks("user", "carol", 1, carol2.chain.slice(0, 1));
    forgeEpoch(fork.log, [{ chain: "user", entity: "carol", next: entryOf(carol2.chain[0]!, "user", T0 + MIN, T0) }], T0 + MIN);
    await rejectsWith(relay(fork.log, w2), "KtSplitViewDetected", { reason: "fork" });
    void witness;
  });

  it("one log per entity: a log id of the other directory mode is refused before anything is pinned", async () => {
    const { ana, witness } = await world();
    const other = new ScriptedLog("users:ana").setLinks("user", "ana", 1, ana.chain).publish([ana$], T0);
    await rejectsWith(relay(other.log, witness), "KtUnauthenticatedHeadError", { reason: "log" });
    expect(await witness.highest("users:ana")).toBe(null);
    // And the other way round in a sharded install.
    const { witness: sharded } = newWitness({ directoryMode: "sharded" });
    const shared = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).publish([ana$], T0);
    await rejectsWith(relay(shared.log, sharded), "KtUnauthenticatedHeadError", { reason: "log" });
    expect((await relay(other.log, sharded))!.treeSize).toBe(2);
  });

  it("a user recovery_reset: the assertion must bind exactly, be fresh and be used once", async () => {
    const { users, witness, ana, clock } = await world();
    const at = (await witness.highest("users"))!.treeSize;
    const stillHighest = async () => expect((await witness.highest("users"))!.treeSize).toBe(at);
    // The honest batch blocks the step (ana only); a lying server mapping it anyway is refused by the witness.
    const refused = async (gen: SignedLink[], ts: number, reason: "assertion" | "expired" | "replay") => {
      expect(users.fork().setLinks("user", "ana", 2, gen).log.publish([ana$], ts).blocked.map((x) => x.reason)).toEqual([reason]);
      const liar = users.fork().setLinks("user", "ana", 2, gen);
      forgeStep(liar.log, "user", "ana", gen[0]!, ts);
      await rejectsWith(relay(liar.log, witness), "KtUnauthenticatedHeadError", { reason });
      await stillHighest();
    };
    // Bound to another key (the attacker's root) than the reset's.
    await refused(userReset(ana, { assertion: assertionFor("ana", 2, generateSigningKeyPair("classic")) }).chain, T0 + MIN, "assertion");
    // Bound to another generation (same key as the reset's: only the generation differs).
    const m = generateSigningKeyPair("classic");
    await refused(userReset(ana, { master: m, assertion: assertionFor("ana", 3, m) }).chain, T0 + MIN, "assertion");
    // No assertion at all.
    await refused(userReset(ana, { assertion: null }).chain, T0 + MIN, "assertion");
    // Expired at the EPOCH's time (exp = T0 + 5 min, the epoch at T0 + 10 min).
    clock.now = T0 + 10 * MIN;
    await refused(userReset(ana).chain, T0 + 10 * MIN, "expired");
    clock.now = T0 + MIN;
    // A valid one is taken, once: its jti cannot serve again (a second reset reusing it).
    const m2 = generateSigningKeyPair("classic");
    const g: SignedLink[] = [];
    append(g, "user", "ana", { type: "recovery_reset", masterKey: pub(m2), userKey: { kem: "x25519", publicKey: ana.userKey.publicKey }, replaces: linkRef(ana.chain[1]!, "user"), assertion: assertionFor("ana", 2, m2, { jti: "once", at: T0 + MIN }) }, [signer(m2)], { chainGen: 2, seq: 1, prevHash: null });
    users.setLinks("user", "ana", 2, g).publish([ana$], T0 + MIN);
    await relay(users.log, witness);
    const m3 = generateSigningKeyPair("classic");
    const g3: SignedLink[] = [];
    append(g3, "user", "ana", { type: "recovery_reset", masterKey: pub(m3), userKey: { kem: "x25519", publicKey: ana.userKey.publicKey }, replaces: linkRef(g[0]!, "user"), assertion: { ...assertionFor("ana", 3, m3, { jti: "once", at: T0 + MIN }) } }, [signer(m3)], { chainGen: 3, seq: 1, prevHash: null });
    clock.now = T0 + 2 * MIN;
    expect(users.fork().setLinks("user", "ana", 3, g3).log.publish([ana$], T0 + 2 * MIN).blocked.map((x) => x.reason)).toEqual(["replay"]);
    const replay = users.fork().setLinks("user", "ana", 3, g3);
    forgeStep(replay.log, "user", "ana", g3[0]!, T0 + 2 * MIN);
    await rejectsWith(relay(replay.log, witness), "KtUnauthenticatedHeadError", { reason: "replay" });
  });

  it("a legitimate user reset: taken by the witness, and by clients only with explicit acceptance", async () => {
    const { users, witness, ana } = await world();
    const v1 = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" });
    const r = userReset(ana, { at: T0 + MIN });
    users.setLinks("user", "ana", 2, r.chain).publish([ana$], T0 + MIN);
    await relay(users.log, witness);
    const bundle = users.log.bundle("user", "ana", v1.ktPin.sth.treeSize)!;
    const base = { bundle, logId: "users", ktPin: v1.ktPin, witness };
    const kt = { ...base, idpKeys: { "https://auth.example.test": pub(generateSigningKeyPair("classic")) } };
    // strict: out of band only; tofu-alert: the user's confirmation. Never silent.
    await rejectsWith(verifyUserWithKt(r.chain, { userId: "ana", pin: v1.pin, verificationMode: "strict" }, { ...base, verificationMode: "strict" }), "E2eeSigchainReset", { mode: "strict" });
    await rejectsWith(verifyUserWithKt(r.chain, { userId: "ana", pin: v1.pin, verificationMode: "tofu-alert", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(r.master)), verifiedBy: "user-confirmation" } }, { ...base, verificationMode: "strict" }), "E2eeSigchainReset");
    const ok = await verifyUserWithKt(r.chain, { userId: "ana", pin: v1.pin, verificationMode: "tofu-alert", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(r.master)), verifiedBy: "user-confirmation" } }, { ...base, verificationMode: "tofu-alert" });
    expect(ok.reset).toBe(true);
    expect(ok.entry.chainGen).toBe(2);
    // The client's historical check of the assertion (genTimestamp ≤ exp), with the IdP's real key.
    const { idpKeys } = await import("./kt-world.ts");
    const hist = await verifyUserWithKt(r.chain, { userId: "ana", pin: v1.pin, verificationMode: "tofu-alert", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(r.master)), verifiedBy: "user-confirmation" } }, { ...kt, idpKeys, verificationMode: "tofu-alert" });
    expect(hist.entry.genTimestamp).toBe(T0 + MIN);
    await rejectsWith(verifyUserWithKt(r.chain, { userId: "ana", pin: v1.pin, verificationMode: "tofu-alert", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(r.master)), verifiedBy: "user-confirmation" } }, { ...kt, verificationMode: "tofu-alert" }), "KtUnauthenticatedHeadError", { reason: "assertion" });
  });

  it("an org reset: the replaced generation's quorum, or the witness's opt-in valve", async () => {
    const { ana, bob, org, orgs, witness } = await world();
    const reset = (approvers: typeof bob[]) => {
      const root = generateSigningKeyPair("classic");
      const chain: SignedLink[] = [];
      append(chain, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: linkRef(org.chain[org.chain.length - 1]!, "org"), approvers: approvers.map((a) => a.id) }, [signer(root), signer(ana.master), ...approvers.map((a) => signer(a.master))], { chainGen: 2, seq: 1, prevHash: null });
      return { root, chain };
    };
    // Admins: ana and bob. Ana alone is no strict majority.
    const alone = reset([]);
    // The honest batch of an install without the valve never maps it; a lying server's epoch is refused.
    expect(orgs.fork().setLinks("org", "acme", 2, alone.chain).log.publish([acme$], T0 + MIN).blocked.map((x) => x.reason)).toEqual(["links"]);
    const liar = orgs.fork().setLinks("org", "acme", 2, alone.chain);
    forgeStep(liar.log, "org", "acme", alone.chain[0]!, T0 + MIN);
    await rejectsWith(relay(liar.log, witness), "KtUnauthenticatedHeadError", { reason: "quorum" });
    // An install with the valve maps it (its batch runs the same check with the valve).
    const l1 = orgs.fork().setLinks("org", "acme", 2, alone.chain).publish([acme$], T0 + MIN, { orgResetWithoutQuorum: true });
    // The witness that opted into the install's valve takes it (clients still need acceptReset).
    const { witness: valve } = newWitness({ orgResetWithoutQuorum: true });
    const users2 = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain).publish([ana$, { chain: "user", entity: "bob" }], T0);
    await relay(users2.log, valve);
    await relay(l1.log, valve);
    expect((await valve.highest("org:acme"))!.treeSize).toBe(l1.log.state()!.treeSize);
    // With bob's approval: the quorum, taken.
    const both = reset([bob]);
    orgs.setLinks("org", "acme", 2, both.chain).publish([acme$], T0 + MIN);
    await relay(orgs.log, witness);
    const r = await verifyOrgWithKt(both.chain, { orgId: "acme", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(both.root)), verifiedBy: "out-of-band" } }, { bundle: orgs.log.bundle("org", "acme")!, logId: "org:acme", witness, verificationMode: "strict" });
    expect(r.reset).toBe(true);
  });
});

describe("(d) the map root must be the last leaf", () => {
  it("a newer root B in leaf treeSize - 1 under an STH naming the old root A is refused, by the witness and the client", async () => {
    const { users, witness, ana } = await world();
    const a = users.log.state()!.mapRoot;
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    const liar = users.fork().setLinks("user", "ana", 1, ext);
    forgeEpoch(liar.log, [{ ...ana$, next: entryOf(ext[2]!, "user", T0 + MIN, T0) }], T0 + MIN, { sthMapRoot: a });
    await rejectsWith(relay(liar.log, witness), "KtUnauthenticatedHeadError", { reason: "map-root" });
    // The client is served the same STH (a proof of ana's old entry under A): refused before any map proof.
    const sth = liar.log.state()!.sth!;
    const honestBundle = users.log.bundle("user", "ana")!;
    const bundle = { ...honestBundle, sth, leaf: liar.log.epoch(sth.treeSize - 1)!, inclusion: liar.log.bundle("user", "ana")!.inclusion };
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), { bundle, logId: "users", verificationMode: "tofu-alert", acceptRootKeyId: signingKeyId(pub(ana.master)) }), "KtUnauthenticatedHeadError", { reason: "map-root" });
  });
});

describe("(e) re-appending an old map root, hiding a rollback in an intermediate root", () => {
  it("an epoch without updates (an old root re-appended as the newest leaf) is refused", async () => {
    const { users, witness } = await world();
    const old = users.log.epoch(0)!.mapRoot;
    const liar = users.fork();
    forgeEpoch(liar.log, [], T0 + MIN, { mapRoot: old });
    await rejectsWith(relay(liar.log, witness), "KtUnauthenticatedHeadError", { reason: "transition" });
    // Re-appending the current root as a "new" epoch is refused the same way.
    const liar2 = users.fork();
    forgeEpoch(liar2.log, [], T0 + MIN);
    await rejectsWith(relay(liar2.log, witness), "KtUnauthenticatedHeadError", { reason: "transition" });
  });

  it("A(seq=1) → B(seq=3) → C(seq=2) before the witness advances: refused at the hidden step", async () => {
    const { witness } = await world();
    const dan = ktUser("dan");
    append(dan.chain, "user", "dan", { type: "revoke_device", deviceId: "dan-phone" }, [signer(dan.master)]);
    const log = new ScriptedLog("users:dan").setLinks("user", "dan", 1, dan.chain.slice(0, 1)).publish([{ chain: "user", entity: "dan" }], T0);
    void witness;
    const { witness: sharded } = newWitness({ directoryMode: "sharded" });
    await relay(log.log, sharded);
    log.setLinks("user", "dan", 1, dan.chain);
    forgeEpoch(log.log, [{ chain: "user", entity: "dan", next: entryOf(dan.chain[2]!, "user", T0 + MIN, T0) }], T0 + MIN);
    forgeEpoch(log.log, [{ chain: "user", entity: "dan", next: entryOf(dan.chain[1]!, "user", T0 + 2 * MIN, T0) }], T0 + 2 * MIN);
    await rejectsWith(relay(log.log, sharded), "KtUnauthenticatedHeadError", { reason: "rollback" });
    expect((await sharded.highest("users:dan"))!.treeSize).toBe(1);
    // A first-contact client served the final STH (C): the witness never admitted it → stale, fail-closed.
    for (const mode of ["strict", "tofu-alert"] as const)
      await rejectsWith(verifyUserWithKt(dan.chain.slice(0, 2), opts("dan"), { bundle: log.log.bundle("user", "dan")!, logId: "users:dan", witness: sharded, verificationMode: mode }), "KtWitnessRequired", { reason: "stale" });
  });
});

describe("(f) atomic advance of highestSth", () => {
  it("only with consistency, the last leaf and every authenticated transition; a second STH at the same size is equivocation", async () => {
    const { users, witness, ana } = await world();
    const at = (await witness.highest("users"))!;
    // The same STH again: idempotent.
    expect((await relay(users.log, witness))!.treeSize).toBe(at.treeSize);
    // Another statement for the same treeSize (a fork that published something else in its last epoch).
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    const prefix = new ScriptedLog("users");
    // Rebuild the same history except the last epoch's timestamp: same size, another STH.
    prefix.setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, (users.log.links("user", "bob", 1, 1, 2))).publish([ana$, { chain: "user", entity: "bob" }], T0 + 1);
    const sub = prefix.log.submission(0)!;
    expect(sub.sth.treeSize).toBe(at.treeSize);
    await rejectsWith(witness.submit(sub), "KtSplitViewDetected", { reason: "equivocation" });
    // An older STH than the highest: superseded when it is the one recorded at that size, equivocation otherwise.
    const sub1 = users.log.submission(0, { ...KT_LIMITS, epochsPerSubmission: 1 })!;
    expect(sub1.sth.treeSize).toBe(1);
    await rejectsWith(witness.submit(sub1), "KtSupersededKeyError", { reason: "sth" });
    await rejectsWith(witness.submit({ ...sub1, sth: signSth({ logId: "users", treeSize: 1, logRoot: users.log.state()!.logRoot, mapRoot: users.log.epoch(0)!.mapRoot, timestamp: T0 }, users.log.signingKey()) }), "KtSplitViewDetected", { reason: "equivocation" });
    // Two relays racing with the same submission: both see the same highest, no double advance.
    users.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    const s = users.log.submission(at.treeSize)!;
    const [x, y] = await Promise.all([witness.submit(s), witness.submit(s)]);
    expect(x.treeSize).toBe(at.treeSize + 1);
    expect(y.treeSize).toBe(at.treeSize + 1);
    // A broken consistency proof.
    const ext2 = [...ext];
    append(ext2, "user", "ana", { type: "add_device", deviceId: "ana-tab", signingKey: pub(ana.device) }, [signer(ana.master), signer(ana.device)]);
    users.setLinks("user", "ana", 1, ext2).publish([ana$], T0 + 2 * MIN);
    const s2 = users.log.submission(at.treeSize + 1)!;
    await rejectsWith(witness.submit({ ...s2, consistency: s2.consistency.map((h) => h.map((b) => b ^ 1)) }), "KtSplitViewDetected", { reason: "consistency" });
    // A signed STH by another key than the log's pinned one.
    await rejectsWith(witness.submit({ ...s2, sth: signSth({ ...s2.sth }, signer(generateSigningKeyPair("classic"))) }), "KtSplitViewDetected", { reason: "log-key" });
    expect((await witness.highest("users"))!.treeSize).toBe(at.treeSize + 1);
    expect((await witness.submit(s2)).treeSize).toBe(at.treeSize + 2);
  });
});

describe("(g) split view, and local equivocation without a witness", () => {
  it("another log shown to one client is detected against the witness", async () => {
    const { users, witness, ana } = await world();
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    // Alice's view: the honest next batch, witnessed. Bob's view: a fork with another batch at the same size.
    users.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    await relay(users.log, witness);
    // The fork re-publishes with another timestamp: same size, another STH.
    const bobView = new ScriptedLog("users");
    bobView.setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, users.log.links("user", "bob", 1, 1, 2)).publish([ana$, { chain: "user", entity: "bob" }], T0).setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN + 1);
    await rejectsWith(verifyUserWithKt(ext, opts("ana"), { bundle: bobView.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "tofu-alert" }), "KtSplitViewDetected", { reason: "equivocation" });
    // Gossip between the two clients catches it too.
    const mine = users.log.state()!.sth!;
    const theirs = decodeGossip(encodeGossip(bobView.log.state()!.sth!))!;
    expect(() => compareGossip(mine, theirs)).toThrow();
    expect(compareGossip(mine, decodeGossip(encodeGossip(mine))!)).toBe("same");
  });

  it("tofu-alert without a witness: the log pin and the sigchain pin refuse rollback and equivocation", async () => {
    const { users, ana } = await world();
    const v1 = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", verificationMode: "tofu-alert", acceptRootKeyId: signingKeyId(pub(ana.master)) });
    expect(v1.ktStatus).toBe("no-witness");
    // Another STH at the pinned size.
    const other = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, users.log.links("user", "bob", 1, 1, 2)).publish([ana$, { chain: "user", entity: "bob" }], T0 + 5);
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana", { pin: v1.pin }), { bundle: other.log.bundle("user", "ana", v1.ktPin.sth.treeSize)!, logId: "users", ktPin: v1.ktPin, verificationMode: "tofu-alert" }), "KtSplitViewDetected", { reason: "equivocation" });
    // A head with another hash at the pinned (chainGen, seq): the sigchain pin's fork check.
    const alt = [ana.chain[0]!];
    append(alt, "user", "ana", { type: "add_device", deviceId: "ana-evil", signingKey: pub(ana.device) }, [signer(ana.master), signer(ana.device)]);
    const forkLog = users.fork().setLinks("user", "ana", 1, alt);
    forgeEpoch(forkLog.log, [{ ...ana$, next: entryOf(alt[1]!, "user", T0 + MIN, T0) }], T0 + MIN);
    await rejectsWith(verifyUserWithKt(alt, opts("ana", { pin: v1.pin }), { bundle: forkLog.log.bundle("user", "ana", v1.ktPin.sth.treeSize)!, logId: "users", ktPin: v1.ktPin, verificationMode: "tofu-alert" }), "E2eeSigchainInvalid", { reason: "fork" });
  });
});

describe("(h) a stale witness is a failed comparison", () => {
  it("fail-closed in strict and in tofu-alert", async () => {
    const { users, witness, ana } = await world();
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    users.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    // Not relayed: the witness is behind the STH served.
    for (const mode of ["strict", "tofu-alert"] as const) await rejectsWith(verifyUserWithKt(ext, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: mode }), "KtWitnessRequired", { reason: "stale" });
    // A witness that never saw the log.
    const { witness: blank } = newWitness();
    await rejectsWith(verifyUserWithKt(ext, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness: blank, verificationMode: "tofu-alert" }), "KtWitnessRequired", { reason: "stale" });
  });
});

describe("(i) strict needs a witness", () => {
  it("KtWitnessRequired without one, for the caller's mode and for an org whose signed policy is strict", async () => {
    const { users, ana, orgs, org } = await world();
    expect(() => assertWitnessForMode("strict", undefined)).toThrow();
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", verificationMode: "strict" }), "KtWitnessRequired", { reason: "none" });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "strict", adminRecovery: false });
    orgs.setLinks("org", "acme", 1, org.chain).publish([acme$], T0 + MIN);
    await rejectsWith(
      verifyOrgWithKt(org.chain, { orgId: "acme" }, { bundle: orgs.log.bundle("org", "acme")!, logId: "org:acme", verificationMode: "tofu-alert", acceptRootKeyId: signingKeyId(pub(org.root)) }),
      "KtWitnessRequired",
      { reason: "none" },
    );
  });
});

describe("(j) history rewrite and rollback", () => {
  it("a log that rewrote an old leaf is inconsistent, for the witness and for a pinned client", async () => {
    const { users, witness, ana } = await world();
    const v1 = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" });
    // A rewritten history: the same chains published with another first timestamp, then one more epoch.
    const rewritten = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, users.log.links("user", "bob", 1, 1, 2)).publish([ana$, { chain: "user", entity: "bob" }], T0 - 1);
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    rewritten.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    const sub = rewritten.log.submission(v1.ktPin.sth.treeSize)!;
    await rejectsWith(witness.submit(sub), "KtSplitViewDetected", { reason: "consistency" });
    await rejectsWith(
      verifyUserWithKt(ext, opts("ana", { pin: v1.pin }), { bundle: rewritten.log.bundle("user", "ana", v1.ktPin.sth.treeSize)!, logId: "users", ktPin: v1.ktPin, verificationMode: "tofu-alert" }),
      "KtSplitViewDetected",
      { reason: "consistency" },
    );
    // A smaller tree than the pinned one.
    const small = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain.slice(0, 1)).publish([ana$], T0);
    await rejectsWith(verifyUserWithKt(ana.chain.slice(0, 1), opts("ana", { pin: v1.pin }), { bundle: small.log.bundle("user", "ana")!, logId: "users", ktPin: v1.ktPin, verificationMode: "tofu-alert" }), "KtSupersededKeyError", { reason: "sth" });
  });
});

describe("(k) witness unavailable", () => {
  const down = { highest: async () => Promise.reject(new Error("ECONNRESET")), submit: async () => Promise.reject(new Error("ECONNRESET")) };
  it("strict fails closed; tofu-alert degrades only for a pinned chain whose root did not change", async () => {
    const { users, witness, ana } = await world();
    const v1 = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" });
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    users.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    const kt = { bundle: users.log.bundle("user", "ana", v1.ktPin.sth.treeSize)!, logId: "users", ktPin: v1.ktPin, witness: down };
    await rejectsWith(verifyUserWithKt(ext, opts("ana", { pin: v1.pin }), { ...kt, verificationMode: "strict" }), "KtWitnessRequired", { reason: "unavailable" });
    const off = await verifyUserWithKt(ext, opts("ana", { pin: v1.pin }), { ...kt, verificationMode: "tofu-alert" });
    expect(off.ktStatus).toBe("unverified-offline");
    // The log pin does not move on an unverified STH.
    expect(off.ktPin.sth.treeSize).toBe(v1.ktPin.sth.treeSize);
    // First contact while the witness is down: never taken.
    await rejectsWith(verifyUserWithKt(ext, opts("ana"), { logId: "users", witness: down, bundle: users.log.bundle("user", "ana")!, verificationMode: "tofu-alert" }), "KtWitnessRequired", { reason: "unavailable" });
    // A new root (a reset) while the witness is down: never taken, even confirmed.
    const r = userReset({ ...ana, chain: ext }, { at: T0 + 2 * MIN });
    users.setLinks("user", "ana", 2, r.chain).publish([ana$], T0 + 2 * MIN);
    await rejectsWith(
      verifyUserWithKt(r.chain, { userId: "ana", pin: v1.pin, verificationMode: "tofu-alert", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(r.master)), verifiedBy: "user-confirmation" } }, { ...kt, bundle: users.log.bundle("user", "ana", v1.ktPin.sth.treeSize)!, verificationMode: "tofu-alert" }),
      "KtWitnessRequired",
      { reason: "unavailable" },
    );
  });

  it("without any witness, first contact needs the user's confirmation of the root key", async () => {
    const { users, ana } = await world();
    const kt = { bundle: users.log.bundle("user", "ana")!, logId: "users", verificationMode: "tofu-alert" as const };
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), kt), "KtWitnessRequired", { reason: "confirm" });
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), { ...kt, acceptRootKeyId: signingKeyId(pub(generateSigningKeyPair("classic"))) }), "KtWitnessRequired", { reason: "confirm" });
    expect((await verifyUserWithKt(ana.chain, opts("ana"), { ...kt, acceptRootKeyId: signingKeyId(pub(ana.master)) })).ktStatus).toBe("no-witness");
  });
});

describe("the witness over HTTP", () => {
  it("serves highest and submit; a refusal keeps its code; a network failure is unavailable", async () => {
    const { users, witness, ana } = await world();
    const handler = witnessHttpHandler(witness, { allowAnySubmitter: true });
    const client = httpWitness("https://witness.test", { fetch: (u, init) => handler(new Request(u, init)) });
    expect((await client.highest("users"))!.treeSize).toBe((await witness.highest("users"))!.treeSize);
    expect(await client.highest("org:nobody")).toBe(null);
    const ext = [...ana.chain];
    append(ext, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    const liar = users.fork().setLinks("user", "ana", 1, ext);
    forgeEpoch(liar.log, [{ ...ana$, next: { ...entryOf(ext[2]!, "user", T0 + MIN, T0), latestSeq: 9 } }], T0 + MIN);
    await rejectsWith(relay(liar.log, client), "KtUnauthenticatedHeadError", { reason: "seq" });
    users.setLinks("user", "ana", 1, ext).publish([ana$], T0 + MIN);
    expect((await relay(users.log, client))!.treeSize).toBe(users.log.state()!.treeSize);
    const broken = httpWitness("https://witness.test", { fetch: async () => Promise.reject(new TypeError("fetch failed")) });
    await rejectsWith(broken.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
    const r = await verifyUserWithKt(ext, opts("ana"), { bundle: users.log.bundle("user", "ana")!, logId: "users", witness: client, verificationMode: "strict" });
    expect(r.ktStatus).toBe("verified");
 
    // Only authorized relays may submit (log-id squatting): the token travels in a header.
    const guarded = witnessHttpHandler(witness, { authorize: (req) => req.headers.get("x-relay") === "s3cret" });
    const anon = httpWitness("https://witness.test", { fetch: (u, init) => guarded(new Request(u, init)) });
    const relayer = httpWitness("https://witness.test", { fetch: (u, init) => guarded(new Request(u, init)), headers: { "x-relay": "s3cret" } });
    await rejectsWith(anon.submit(users.log.submission(0)!), "KtWitnessRequired", { reason: "unavailable" });
    expect((await relayer.submit(users.log.submission(0)!)).treeSize).toBe(users.log.state()!.treeSize);
  });
});
