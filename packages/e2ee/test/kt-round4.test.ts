// Key Transparency, fourth round of PR 9 (CodeRabbit): a step is verified ONCE. A link refused at the end of a step
// leaves the checkpoint of the links before it (mapped as is, never verified again) and the batch charges every link
// the check verified; a step over the checkpoint cap is cut in the same pass (no binary search of replays). The
// witness's submission bounds travel in its policy and harden the install's. Runs in Node and in workerd.
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair, type SigningKeyPair } from "../src/crypto/index.ts";
import { KT_CHECKPOINT_MAX_BYTES, KT_LIMITS, ktCheckpointBytes, ktCheckStep, ktHardenedLimits, ktLinkCost, ktPolicyMismatch, ktWitnessPolicy } from "../src/kt/core.ts";
import { isKtWitnessPolicy } from "../src/kt/witness.ts";
import { extendSigchain, extendSigchainPrefix, linkRef, parseSigchainLink, type SignedLink } from "../src/sigchain.ts";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "../src/crypto/index.ts";
import { append, makeOrg, pub, signer } from "./chains.ts";
import { idpKeys, ktUser, newLog, newWitness, T0 } from "./kt-world.ts";

const kem = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
const head = (chain: "user" | "org", ls: readonly SignedLink[]) => {
  const l = parseSigchainLink(ls[ls.length - 1]!, chain);
  return { chainGen: l.chainGen, latestSeq: l.seq, latestSigchainHash: l.hash };
};
const costOf = (ls: readonly SignedLink[]) => ls.reduce((t, l) => t + ktLinkCost(l), 0);
const policy = { admission: { idpKeys } };

/** ana's chain: init, add_device, 8 key rotations, then one rotation signed by her device (not her master key). */
function anaRefusedAtEnd() {
  const ana = ktUser("ana");
  for (let v = 2; v <= 9; v++) append(ana.chain, "user", "ana", { type: "rotate_user_key", userKey: kem, keyVersion: v }, [signer(ana.master)]);
  append(ana.chain, "user", "ana", { type: "rotate_user_key", userKey: kem, keyVersion: 10 }, [signer(ana.device)]);
  return ana;
}

describe("a step is verified once (CodeRabbit)", () => {
  it("extendSigchainPrefix: the refused link's seq and the checkpoint of the links before it, in one pass", () => {
    const ana = anaRefusedAtEnd();
    const r = extendSigchainPrefix(null, "user", "ana", ana.chain, { earlyExit: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failedSeq).toBe(ana.chain.length);
    expect(r.prefix).toEqual(extendSigchain(null, "user", "ana", ana.chain.slice(0, -1)));
    // From a checkpoint: the same prefix, and none when the first link is the refused one.
    const cp = extendSigchain(null, "user", "ana", ana.chain.slice(0, 4));
    const mid = extendSigchainPrefix(cp, "user", "ana", ana.chain.slice(4), { earlyExit: true });
    expect(!mid.ok && mid.prefix).toEqual(extendSigchain(null, "user", "ana", ana.chain.slice(0, -1)));
    const last = extendSigchainPrefix(extendSigchain(null, "user", "ana", ana.chain.slice(0, -1)), "user", "ana", ana.chain.slice(-1));
    expect(!last.ok && last.prefix).toBeNull();
  });

  it("ktCheckStep: the prefix verdict comes with the refusal, and the cost is each link once", () => {
    const ana = anaRefusedAtEnd();
    const v = ktCheckStep(null, "user", "ana", null, head("user", ana.chain), ana.chain, policy, T0);
    // Each link once, and her init's IdP assertion (a classic issuer key: 1).
    expect(v).toMatchObject({ ok: false, failedSeq: ana.chain.length, cost: costOf(ana.chain) + 1 });
    if (v.ok) return;
    expect(v.prefix?.checkpoint).toEqual(extendSigchain(null, "user", "ana", ana.chain.slice(0, -1)));
    expect(v.prefix?.assertion).not.toBeNull();
    // The witness keeps no prefix.
    const w = ktCheckStep(null, "user", "ana", null, head("user", ana.chain), ana.chain, policy, T0, { prefix: false });
    expect(w).toMatchObject({ ok: false, failedSeq: ana.chain.length });
    expect(w.ok === false && w.prefix).toBeFalsy();
  });

  it("the batch charges the refused step's whole verification: the next entity waits for the next batch", () => {
    const ana = anaRefusedAtEnd();
    const bob = ktUser("bob");
    const log = newLog("users");
    log.setLinks("user", "ana", 1, ana.chain.slice(0, 2));
    log.publish([{ chain: "user", entity: "ana" }], T0);
    expect(log.entry("user", "ana")?.latestSeq).toBe(2);
    // ana's next step verifies 9 cost units (8 rotations mapped, the 9th refused): the whole batch. Charging only the
    // mapped ones left room for bob's init.
    const step = ana.chain.slice(2);
    expect([costOf(step), costOf(step.slice(0, -1)), ktLinkCost(bob.chain[0]!)]).toEqual([9, 8, 1]);
    log.setLinks("user", "ana", 1, ana.chain);
    log.setLinks("user", "bob", 1, bob.chain);
    const r = log.publish([{ chain: "user", entity: "ana" }, { chain: "user", entity: "bob" }], T0 + 1, { limits: { ...KT_LIMITS, costPerBatch: 9 } });
    expect(r.blocked).toMatchObject([{ entity: "ana", chainGen: 1, seq: ana.chain.length, reason: "links" }]);
    expect(log.entry("user", "ana")?.latestSeq).toBe(ana.chain.length - 1);
    expect(r.budgetStop).toBe(true);
    expect(r.pending).toEqual([{ chain: "user", entity: "bob" }]);
    expect(log.entry("user", "bob") ?? null).toBeNull();
  });

  it("a step over the checkpoint cap: cut in one pass (each link verified once), the prefix fits", () => {
    const ana = ktUser("ana");
    const org = makeOrg("acme", ana);
    for (let i = 0; i < 70; i++) append(org.chain, "org", "acme", { type: "create_scope", scope: `${i}${"\u0001".repeat(4090)}`, epoch: 1, publicKey: kem, corporate: false }, [signer(ana.master)]);
    const v = ktCheckStep(null, "org", "acme", null, head("org", org.chain), org.chain, policy, T0);
    expect(v).toMatchObject({ ok: false, cost: costOf(org.chain) });
    if (v.ok) return;
    expect((v.error as { data?: { reason?: string } }).data?.reason).toBe("limit");
    const cut = v.failedSeq!;
    expect(cut).toBeGreaterThan(60);
    expect(v.prefix?.checkpoint.seq).toBe(cut - 1);
    expect(ktCheckpointBytes(v.prefix!.checkpoint)).toBeLessThanOrEqual(KT_CHECKPOINT_MAX_BYTES);
    expect(ktCheckpointBytes(extendSigchain(v.prefix!.checkpoint, "org", "acme", org.chain.slice(cut - 1, cut)))).toBeGreaterThan(KT_CHECKPOINT_MAX_BYTES);
  });

  it("an org reset the valve takes after its quorum fails: only the reset link is verified twice", () => {
    const [a, b, root, newRoot] = [0, 1, 2, 3].map(() => generateSigningKeyPair("classic")) as [SigningKeyPair, SigningKeyPair, SigningKeyPair, SigningKeyPair];
    const g1: SignedLink[] = [];
    append(g1, "org", "acme", { type: "org_init", orgId: "acme", orgRootKey: pub(root), creatorUserId: "u0", creatorMasterKey: pub(a) }, [signer(root), signer(a)]);
    append(g1, "org", "acme", { type: "add_admin", userId: "u1", masterKey: pub(b) }, [signer(root)]);
    const cp = extendSigchain(null, "org", "acme", g1);
    const g2: SignedLink[] = [];
    append(g2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "u0", creatorMasterKey: pub(a), replaces: linkRef(g1[1]!, "org"), approvers: [] }, [signer(newRoot), signer(a)], { chainGen: 2, seq: 1, prevHash: null });
    append(g2, "org", "acme", { type: "create_scope", scope: "s", epoch: 1, publicKey: kem, corporate: false }, [signer(a)]);
    const old = { chainGen: 1, latestSeq: g1.length };
    expect(ktCheckStep(cp, "org", "acme", old, head("org", g2), g2, policy, T0)).toMatchObject({ ok: false, cost: ktLinkCost(g2[0]!) });
    const v = ktCheckStep(cp, "org", "acme", old, head("org", g2), g2, { ...policy, orgResetWithoutQuorum: true }, T0);
    expect(v.ok).toBe(true);
    expect(v.cost).toBe(costOf(g2) + ktLinkCost(g2[0]!));
  });
});

describe("the witness's submission bounds (CodeRabbit)", () => {
  it("published by the witness, validated, compared when below the install's, and hardening its bounds", async () => {
    const { witness } = newWitness({ limits: { epochs: 2, updatesPerEpoch: 3, linksPerUpdate: 4 } });
    const p = await witness.policy!();
    expect(p).toMatchObject({ epochsPerSubmission: 2, updatesPerEpoch: 3, linksPerUpdate: 4 });
    expect(isKtWitnessPolicy(p)).toBe(true);
    for (const bad of [{ updatesPerEpoch: 0 }, { epochsPerSubmission: -1 }, { linksPerUpdate: "1" }]) expect(isKtWitnessPolicy({ ...p, ...bad })).toBe(false);
    expect(ktHardenedLimits(KT_LIMITS, p)).toMatchObject({ epochsPerSubmission: 2, updatesPerEpoch: 3, linksPerStep: 4 });
    // Above the install's: unchanged; below what one step needs: the batch waits (`gate: "limits"`).
    expect(ktHardenedLimits(KT_LIMITS, { epochsPerSubmission: 64, updatesPerEpoch: 1024, linksPerUpdate: 1000 })).toEqual(KT_LIMITS);
    for (const f of ["epochsPerSubmission", "updatesPerEpoch", "linksPerUpdate"] as const) expect(ktHardenedLimits(KT_LIMITS, { [f]: 0 })).toBeNull();
    const mine = ktWitnessPolicy({ epochsPerSubmission: 16, updatesPerEpoch: 128, linksPerUpdate: 256 });
    expect(ktPolicyMismatch(mine, ktWitnessPolicy({ epochsPerSubmission: 64, updatesPerEpoch: 1024, linksPerUpdate: 256 }))).toBeNull();
    expect(ktPolicyMismatch(mine, ktWitnessPolicy({ epochsPerSubmission: 16, updatesPerEpoch: 1, linksPerUpdate: 256 }))).toBe("updatesPerEpoch");
    expect(ktPolicyMismatch(mine, ktWitnessPolicy({ epochsPerSubmission: 16, updatesPerEpoch: 128, linksPerUpdate: 8 }))).toBe("linksPerUpdate");
    // An older witness states none: nothing compared.
    expect(ktPolicyMismatch(mine, ktWitnessPolicy({}))).toBeNull();
  });
});
