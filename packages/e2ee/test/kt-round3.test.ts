// Key Transparency, third review of PR 9 (liveness, §10.5.11): every finding as a lean regression test derived from
// its probe. B1: a checkpoint's size is its REAL stored size (UTF-8 in the engine, `encodeJson` in the witness) and
// the append's running bound covers it; SF1: the witness keeps every key a user ever had; SF2: the legacy window closes
// by the witness's clock; SF4: an org blocked midway has a way out (a reset naming its real head); and the hold never
// moves down (CodeRabbit). Runs in Node and in workerd.
import { decodeJson, encodeJson, valueSize } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, type SigningKeyPair } from "../src/crypto/index.ts";
import { utf8 } from "../src/crypto/bytes.ts";
import { KT_CHECKPOINT_MAX_BYTES, KT_LIMITS, ktCheckpointBytes, ktCheckpointGrowth, ktHardenedLimits, ktPolicyMismatch, ktStricterPolicy, ktWitnessPolicy } from "../src/kt/core.ts";
import { KT_LEGACY_GRACE_MS } from "../src/kt/witness.ts";
import { extendSigchain, linkRef, parseSigchainLink, signingKeyId, verifyOrgSigchain, type OrgEvent, type SigchainCheckpoint, type SignedLink, type UserEvent } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, pub, signer, type TestUser } from "./chains.ts";
import { assertionFor, forgeStep, idpKeys, ISSUER, ktUser, newLog, newWitness, relay, T0, userReset } from "./kt-world.ts";
import { rejectsWith } from "./helpers.ts";

const kem = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
const scope = (org: { chain: SignedLink[]; id: string }, admin: SigningKeyPair, name: string) =>
  append(org.chain, "org", org.id, { type: "create_scope", scope: name, epoch: 1, publicKey: kem, corporate: false }, [signer(admin)]);
const stored = (cp: SigchainCheckpoint) => Math.max(valueSize(cp), utf8(encodeJson(cp)).length);
/** An org of `creator` with 70 scopes of 4090 control characters (the codec's 4 KiB per string): ~24.5 KB of the
 * witness's JSON each (the old estimate counted 4 KB), so the cap falls around the 64th. */
function bigOrg(creator: TestUser) {
  const org = makeOrg("acme", creator);
  for (let i = 0; i < 70; i++) scope(org, creator.master, `${i}${"\u0001".repeat(4090)}`);
  return newLog("org:acme").setLinks("org", "acme", 1, org.chain);
}

describe("B1: the checkpoint's real stored size", () => {
  it("is the larger of the engine's UTF-8 count and the witness's JSON, for CJK, control characters and emoji", () => {
    const ana = makeUser("ana");
    for (const ch of ["漢", "\u0001", "\n\"\\", "😀", "a"]) {
      const org = makeOrg("acme", ana);
      for (let i = 0; i < 6; i++) scope(org, ana.master, `${i}${ch.repeat(300)}`);
      const cp = extendSigchain(null, "org", "acme", org.chain);
      expect(ktCheckpointBytes(cp)).toBe(stored(cp));
      // The witness keeps what `decodeJson` gives back: the same checkpoint.
      expect(ktCheckpointBytes(decodeJson(encodeJson(cp)) as SigchainCheckpoint)).toBe(ktCheckpointBytes(cp));
    }
    const u = makeUser("u\u0001");
    const dev = generateSigningKeyPair("classic");
    append(u.chain, "user", u.id, { type: "add_device", deviceId: "\u0002".repeat(100), signingKey: pub(dev) }, [signer(u.master), signer(dev)]);
    const ucp = extendSigchain(null, "user", u.id, u.chain);
    expect(ktCheckpointBytes(ucp)).toBe(stored(ucp));
  });

  it("the append's running bound (`ktCheckpointGrowth`) never falls below it, whatever the roster's churn", () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const members = new Set<string>();
    let bound = ktCheckpointGrowth(parseSigchainLink(org.chain[0]!, "org"));
    const step = (ev: OrgEvent) => {
      const l = append(org.chain, "org", "acme", ev, [signer(ana.master)]);
      bound += ktCheckpointGrowth(parseSigchainLink(l, "org"), { isMember: (id) => members.has(id) });
      if (ev.type === "add_member_key") members.add(ev.userId);
      if (ev.type === "remove_member") members.delete(ev.userId);
      expect(bound).toBeGreaterThanOrEqual(ktCheckpointBytes(extendSigchain(null, "org", "acme", org.chain)));
    };
    const m = makeUser("m\u0001\u0001");
    for (let v = 1; v <= 3; v++) {
      step({ type: "add_member_key", userId: `漢\u0003${v}`, userKey: kem, keyVersion: 1, masterKey: pub(m.master) });
      step({ type: "add_member_key", userId: `漢\u0003${v}`, userKey: kem, keyVersion: 2, masterKey: pub(m.master) });
      step({ type: "remove_member", userId: `漢\u0003${v}` });
      step({ type: "add_member_key", userId: `漢\u0003${v}`, userKey: kem, keyVersion: 3, masterKey: pub(m.master) });
    }
    step({ type: "add_admin", userId: "\u0004admin", masterKey: pub(m.master) });
    step({ type: "rotate_org_epoch", epoch: 1, publicKey: kem });
    step({ type: "create_scope", scope: "\u0005".repeat(4000), epoch: 1, publicKey: kem, corporate: false });
    step({ type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "strict", adminRecovery: false });
  });

  it("an org outgrowing the cap: the batch maps the prefix that fits (N3), the witness admits it and refuses the next", async () => {
    const ana = ktUser("ana");
    const org = makeOrg("acme", ana);
    const orgs = bigOrg(ana);
    const r = orgs.publish([{ chain: "org", entity: "acme" }], T0);
    expect(r.blocked).toMatchObject([{ chainGen: 1, reason: "size" }]);
    const at = r.blocked[0]!.seq;
    expect(at).toBeGreaterThan(60);
    expect(orgs.entry("org", "acme")?.latestSeq).toBe(at - 1);
    const cp = orgs.checkpoint("org", "acme")!;
    expect(ktCheckpointBytes(cp)).toBeLessThanOrEqual(KT_CHECKPOINT_MAX_BYTES);
    expect(ktCheckpointBytes(extendSigchain(cp, "org", "acme", orgs.links("org", "acme", 1, at, at)))).toBeGreaterThan(KT_CHECKPOINT_MAX_BYTES);
    expect(utf8(encodeJson(cp)).length).toBeGreaterThan(1_500_000);
    const { witness } = newWitness();
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain);
    users.publish([{ chain: "user", entity: "ana" }], T0);
    await relay(users, witness);
    expect((await relay(orgs, witness))?.treeSize).toBe(orgs.state()!.treeSize);
    // A lying server maps the link that does not fit anyway: the witness refuses it by its own count.
    forgeStep(orgs, "org", "acme", orgs.links("org", "acme", 1, at, at)[0]!, T0 + 1);
    await rejectsWith(relay(orgs, witness), "KtUnauthenticatedHeadError", { reason: "limit" });
  });
});

describe("SF4: an org blocked midway has a way out", () => {
  it("a reset naming the generation's REAL head (the client's rule), counted against the checkpoint's admins (probe orgexit)", async () => {
    const ana = ktUser("ana");
    const orgs = bigOrg(ana);
    const org = { chain: orgs.links("org", "acme", 1, 1, 1000) };
    orgs.publish([{ chain: "org", entity: "acme" }], T0);
    const at = orgs.held("org", "acme")!.seq;
    const root2 = generateSigningKeyPair("classic");
    const g2: SignedLink[] = [];
    const reset = { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: linkRef(org.chain[org.chain.length - 1]!, "org"), approvers: [] } as OrgEvent;
    append(g2, "org", "acme", reset, [signer(root2), signer(ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    // The client verifier is not loosened: against the generation it verified up to seq 5 the reset does not follow.
    expect(() => verifyOrgSigchain(g2, { orgId: "acme", previous: org.chain.slice(0, at - 1), acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "out-of-band" } })).toThrow();
    expect(verifyOrgSigchain(g2, { orgId: "acme", previous: org.chain, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "out-of-band" } }).chainGen).toBe(2);
    orgs.setLinks("org", "acme", 2, g2);
    const r = orgs.publish([{ chain: "org", entity: "acme" }], T0 + 1);
    expect(r.cleared).toHaveLength(1);
    expect(orgs.entry("org", "acme")).toMatchObject({ chainGen: 2, latestSeq: 1 });
    const { witness } = newWitness();
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain);
    users.publish([{ chain: "user", entity: "ana" }], T0);
    await relay(users, witness);
    expect((await relay(orgs, witness))?.treeSize).toBe(orgs.state()!.treeSize);
  });

  it("with the valve, a newer org reset supersedes one whose creator the witness never confirms (N1)", () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const orgs = newLog("org:acme");
    orgs.setLinks("org", "acme", 1, org.chain);
    orgs.publish([{ chain: "org", entity: "acme" }], T0);
    const resetBy = (gen: number, creator: TestUser, replaces: SignedLink) => {
      const root = generateSigningKeyPair("classic");
      const g: SignedLink[] = [];
      append(g, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root), creatorUserId: creator.id, creatorMasterKey: pub(creator.master), replaces: linkRef(replaces, "org"), approvers: [] } as OrgEvent, [signer(root), signer(creator.master)], { chainGen: gen, seq: 1, prevHash: null });
      return g;
    };
    const ghost = makeUser("ghost");
    // Gen 2: ghost's reset approved by ana (the quorum of gen 1); gen 3: ana's.
    const root2 = generateSigningKeyPair("classic");
    const g2: SignedLink[] = [];
    append(g2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ghost", creatorMasterKey: pub(ghost.master), replaces: linkRef(org.chain[0]!, "org"), approvers: ["ana"] } as OrgEvent, [signer(root2), signer(ghost.master), signer(ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    const g3 = resetBy(3, ana, g2[0]!);
    orgs.setLinks("org", "acme", 2, g2).setLinks("org", "acme", 3, g3);
    const known = (u: string) => u === "ana";
    // Without the valve gen 2 waits (gen 3 cannot skip it); with it, gen 2 is blocked (`creator`) and gen 3 published.
    expect(orgs.publish([{ chain: "org", entity: "acme" }], T0 + 1, { creatorKnown: known }).waiting).toHaveLength(1);
    const r = orgs.publish([{ chain: "org", entity: "acme" }], T0 + 2, { creatorKnown: known, orgResetWithoutQuorum: true });
    expect(r.blocked).toMatchObject([{ chainGen: 2, seq: 1, reason: "creator" }]);
    orgs.publish([{ chain: "org", entity: "acme" }], T0 + 3, { creatorKnown: known, orgResetWithoutQuorum: true });
    expect(orgs.entry("org", "acme")).toMatchObject({ chainGen: 3, latestSeq: 1 });
  });
});

describe("a hold never moves down (CodeRabbit)", () => {
  it("gen 1 blocked, gen 2 expired, gen 3 valid: the batches reach gen 3 instead of cycling", () => {
    const ana = ktUser("ana");
    const users = newLog("users");
    const bad = generateSigningKeyPair("classic");
    append(ana.chain, "user", "ana", { type: "rotate_user_key", userKey: kem, keyVersion: 2 } as UserEvent, [signer(bad)]);
    const r2 = userReset(ana, { assertion: assertionFor("ana", 2, generateSigningKeyPair("classic"), { exp: T0 - 1 }) });
    const r3 = userReset({ ...ana, chain: r2.chain }, { at: T0 });
    users.setLinks("user", "ana", 1, ana.chain).setLinks("user", "ana", 2, r2.chain).setLinks("user", "ana", 3, r3.chain);
    for (let i = 0; i < 6 && users.entry("user", "ana")?.chainGen !== 3; i++) users.publish([{ chain: "user", entity: "ana" }], T0 + i);
    expect(users.entry("user", "ana")).toMatchObject({ chainGen: 3, latestSeq: 1 });
  });
});

describe("SF1: the witness keeps every key a user ever had", () => {
  it("an org_init confirmed before 9 resets of its creator is admitted, by the witness and by a new one replaying (probe window)", async () => {
    const { witness } = newWitness();
    const users = newLog("users");
    const orgs = newLog("org:acme");
    const ana = ktUser("ana", T0);
    users.setLinks("user", "ana", 1, ana.chain);
    users.publish([{ chain: "user", entity: "ana" }], T0);
    await relay(users, witness);
    const org = makeOrg("acme", ana);
    orgs.setLinks("org", "acme", 1, org.chain);
    orgs.publish([{ chain: "org", entity: "acme" }], T0 + 10);
    let cur: TestUser = ana;
    for (let i = 0; i < 9; i++) {
      const r = userReset(cur, { at: T0 + 20 + i });
      users.setLinks("user", "ana", i + 2, r.chain);
      users.publish([{ chain: "user", entity: "ana" }], T0 + 20 + i);
      await relay(users, witness);
      cur = { ...cur, master: r.master, chain: r.chain };
    }
    const k1 = signingKeyId(pub(ana.master));
    expect((await witness.entity!("user", "ana", [k1]))!.creatorKeyIds.some((k) => k.length === 32 && k.every((b, j) => b === k1[j]))).toBe(true);
    expect((await relay(orgs, witness))?.treeSize).toBe(1);
    // A new witness replays the whole history (a witness change): the same.
    const fresh = newWitness().witness;
    for (let n = 0; n < 10 && ((await fresh.highest("users"))?.treeSize ?? 0) < users.state()!.treeSize; n++) await relay(users, fresh);
    expect((await relay(orgs, fresh))?.treeSize).toBe(1);
  });
});

describe("SF2: the legacy window closes by the witness's clock", () => {
  it("sharded: a new log's backdated first epoch is refused past legacyUntil + grace, admitted within it (probe legacy)", async () => {
    const legacyUntil = T0;
    const zoe = () => {
      const m = generateSigningKeyPair("classic");
      const chain: SignedLink[] = [];
      append(chain, "user", "zoe", { type: "init", masterKey: pub(m), userKey: kem } as UserEvent, [signer(m)]);
      const l = newLog("users:zoe");
      l.setLinks("user", "zoe", 1, chain);
      expect(l.publish([{ chain: "user", entity: "zoe" }], T0 - 1, { admission: { idpKeys, legacyUntil } }).epochs).toBe(1);
      return l;
    };
    const late = newWitness({ directoryMode: "sharded", legacyUntil });
    late.clock.now = legacyUntil + 90 * 24 * 3600_000;
    await rejectsWith(relay(zoe(), late.witness), "KtUnauthenticatedHeadError", { reason: "assertion" });
    const inGrace = newWitness({ directoryMode: "sharded", legacyUntil });
    inGrace.clock.now = legacyUntil + KT_LEGACY_GRACE_MS - 1;
    expect((await relay(zoe(), inGrace.witness))?.treeSize).toBe(1);
  });
});

describe("SF3 / N5: the stricter of the two policies, the harder of the two bounds", () => {
  it("a policy the batch can apply per entity, or null when nothing it would take can be told apart", () => {
    const local = { admission: { idpKeys, legacyUntil: T0 + 10 } };
    const same = ktWitnessPolicy({ idpKeys, legacyUntil: T0 + 10 });
    expect(ktStricterPolicy(local, same, "replicated")).toEqual({ admission: { idpKeys, requireInitAssertion: true, legacyUntil: T0 + 10 } });
    const other = ktWitnessPolicy({ idpKeys: { [ISSUER]: pub(generateSigningKeyPair("classic")) }, legacyUntil: T0 });
    expect(ktStricterPolicy(local, other, "replicated")).toEqual({ admission: { idpKeys: {}, requireInitAssertion: true, legacyUntil: T0 } });
    expect(ktStricterPolicy(local, ktWitnessPolicy({ directoryMode: "sharded" }), "replicated")).toBeNull();
    expect(ktHardenedLimits(KT_LIMITS, { costPerSubmission: 2048, maxBodyBytes: 4 * 1024 * 1024 })).toMatchObject({ costPerSubmission: 2048, costPerEpoch: 1024, epochBytes: 1.5 * 1024 * 1024 });
    expect(ktHardenedLimits(KT_LIMITS, { costPerSubmission: 10 })).toBeNull();
    expect(ktPolicyMismatch(ktWitnessPolicy({ costPerSubmission: 4096 }), ktWitnessPolicy({ costPerSubmission: 2048 }))).toBe("costPerSubmission");
    expect(ktPolicyMismatch(ktWitnessPolicy({ costPerSubmission: 4096 }), ktWitnessPolicy({}))).toBeNull();
  });
});
