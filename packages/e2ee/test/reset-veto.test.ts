/**
 * Follow-ups of the PR 3 security review (#195), unit level (Node and workerd): the reset quorum counts one vote per
 * distinct Master Identity Key, and the signed reset veto (`signResetVeto` / `verifyResetVeto`) authenticates by the
 * chain alone, under its own domain label and signing context.
 */
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair, randomBytes, sign } from "../src/crypto/index.ts";
import { linkHash, linkRef, parseResetVeto, parseSigchainLink, resetQuorum, signingKeyId, signLink, signResetVeto, verifyOrgSigchain, verifyResetVeto, type OrgEvent } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, pub, signer } from "./chains.ts";

type Reset = Extract<OrgEvent, { type: "recovery_reset" }>;

describe("resetQuorum: one vote per distinct key", () => {
  it("two admin user ids sharing one Master Identity Key are one vote; the denominator stays the roster", () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const shared = generateSigningKeyPair("classic");
    const carl = makeUser("carl");
    // ana, bob and bob2 (one key for both), carl: 4 admins, a strict majority is 3 votes.
    append(org.chain, "org", "acme", { type: "add_admin", userId: "bob", masterKey: pub(shared) }, [signer(ana.master)]);
    append(org.chain, "org", "acme", { type: "add_admin", userId: "bob2", masterKey: pub(shared) }, [signer(ana.master)]);
    append(org.chain, "org", "acme", { type: "add_admin", userId: "carl", masterKey: pub(carl.master) }, [signer(ana.master)]);
    const prev = verifyOrgSigchain(org.chain, { orgId: "acme" });
    expect(prev.state.admins.size).toBe(4);
    const olga = makeUser("olga");
    const root2 = generateSigningKeyPair("classic");
    const reset = (creator: typeof olga, approvers: string[], keys: (typeof shared)[]) =>
      signLink({
        chain: "org",
        entity: "acme",
        chainGen: 2,
        seq: 1,
        prevHash: null,
        time: 1,
        event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: creator.id, creatorMasterKey: pub(creator.master), replaces: linkRef(org.chain[org.chain.length - 1]!, "org"), approvers },
        signers: [signer(root2), signer(creator.master), ...keys.map(signer)],
      });
    const quorum = (l: ReturnType<typeof reset>) => resetQuorum(prev.state.admins, parseSigchainLink(l, "org").event as Reset);
    // bob + bob2: 1 vote (was 2), keys still one per approver.
    const dup = quorum(reset(olga, ["bob", "bob2"], [shared, shared]));
    expect(dup).toMatchObject({ votes: 1, met: false });
    expect(dup.keys).toHaveLength(2);
    // bob + bob2 + carl: 2 of 4, not a strict majority (3 would have been counted before).
    expect(quorum(reset(olga, ["bob", "bob2", "carl"], [shared, shared, carl.master]))).toMatchObject({ votes: 2, met: false });
    // The creator counts when they were an admin with that key, deduplicated against the approvers too.
    expect(quorum(reset(ana, ["bob", "bob2", "carl"], [shared, shared, carl.master]))).toMatchObject({ votes: 3, met: true });
    // The client's verifier refuses the duplicate-key "majority" as no quorum.
    const pin = prev.pin;
    const link = reset(olga, ["bob", "bob2", "carl"], [shared, shared, carl.master]);
    const accept = { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" as const };
    expect(() => verifyOrgSigchain([link], { orgId: "acme", pin, acceptReset: accept, previous: org.chain })).toThrow(expect.objectContaining({ data: expect.objectContaining({ reason: "quorum" }) }));
  });
});

describe("signed reset veto", () => {
  const setup = () => {
    const ana = makeUser("ana");
    const carl = makeUser("carl");
    const org = makeOrg("acme", ana);
    append(org.chain, "org", "acme", { type: "add_admin", userId: "carl", masterKey: pub(carl.master) }, [signer(ana.master)]);
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const view = { rootKey: v.state.rootKey, rootKeyId: v.state.rootKeyId, admins: v.state.admins, suite: v.state.policy.suite };
    const resetHash = linkHash(randomBytes(64));
    return { ana, carl, org, view, resetHash, expected: { orgId: "acme", chainGen: 1, resetHash } };
  };
  const reason = (f: () => unknown) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return `${(e as { code?: string }).code}:${(e as { data?: { reason?: string } }).data?.reason}`;
    }
  };

  it("a chain admin's or the root key's veto verifies; it parses back to what was signed", () => {
    const { carl, org, view, resetHash, expected } = setup();
    for (const k of [carl.master, org.root]) {
      const veto = signResetVeto({ orgId: "acme", chainGen: 1, resetHash, time: 5, signer: signer(k) });
      const p = verifyResetVeto(view, veto, expected);
      expect(p).toMatchObject({ orgId: "acme", chainGen: 1, time: 5 });
      expect(p.signer.keyId).toEqual(signingKeyId(pub(k)));
      expect(parseResetVeto(veto).resetHash).toEqual(resetHash);
    }
  });

  it("refuses a veto of another org, generation or reset, by a non-admin, forged, or re-labelled", () => {
    const { carl, view, resetHash, expected } = setup();
    const ok = signResetVeto({ orgId: "acme", chainGen: 1, resetHash, time: 5, signer: signer(carl.master) });
    expect(reason(() => verifyResetVeto(view, ok, { ...expected, orgId: "other" }))).toBe("E2eeSigchainInvalid:entity");
    expect(reason(() => verifyResetVeto(view, signResetVeto({ orgId: "other", chainGen: 1, resetHash, time: 5, signer: signer(carl.master) }), expected))).toBe("E2eeSigchainInvalid:entity");
    expect(reason(() => verifyResetVeto(view, ok, { ...expected, chainGen: 2 }))).toBe("E2eeSigchainInvalid:linkage");
    expect(reason(() => verifyResetVeto(view, ok, { ...expected, resetHash: linkHash(randomBytes(8)) }))).toBe("E2eeSigchainInvalid:linkage");
    // bob is no admin of the chain (a member at most).
    const bob = makeUser("bob");
    expect(reason(() => verifyResetVeto(view, signResetVeto({ orgId: "acme", chainGen: 1, resetHash, time: 5, signer: signer(bob.master) }), expected))).toBe("E2eeSigchainInvalid:unauthorized");
    // A flipped bit in the signature, or the body re-signed under the LINK context (domain separation).
    const bad = { body: ok.body, sig: new Uint8Array(ok.sig) };
    bad.sig[3]! ^= 1;
    expect(reason(() => verifyResetVeto(view, bad, expected))).toBe("E2eeSigchainInvalid:signature");
    const linkCtx = { body: ok.body, sig: sign("classic", carl.master.secretKey, "ember-e2ee:v1:sigchain:org", ok.body) };
    expect(reason(() => verifyResetVeto(view, linkCtx, expected))).toBe("E2eeSigchainInvalid:signature");
    // A link body is no veto body (another domain label), nor garbage.
    const link = makeOrg("acme", makeUser("x")).chain[0]!;
    expect(reason(() => verifyResetVeto(view, { body: link.body, sig: ok.sig }, expected))).toBe("E2eeSigchainInvalid:format");
    expect(reason(() => verifyResetVeto(view, { body: randomBytes(40), sig: ok.sig }, expected))).toBe("E2eeSigchainInvalid:format");
    expect(reason(() => verifyResetVeto(view, { body: ok.body, sig: ok.sig.subarray(1) }, expected))).toBe("E2eeSigchainInvalid:format");
    expect(reason(() => verifyResetVeto(view, null as never, expected))).toBe("E2eeSigchainInvalid:format");
  });

  it("a pq-hybrid chain admin vetoes with a hybrid signature", () => {
    const ana = makeUser("ana", "pq-hybrid");
    const org = makeOrg("acme", ana);
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const view = { rootKey: v.state.rootKey, rootKeyId: v.state.rootKeyId, admins: v.state.admins, suite: v.state.policy.suite };
    const resetHash = linkHash(randomBytes(8));
    expect(verifyResetVeto(view, signResetVeto({ orgId: "acme", chainGen: 1, resetHash, time: 1, signer: signer(ana.master) }), { orgId: "acme", chainGen: 1, resetHash }).chainGen).toBe(1);
    expect(v.state.policy.suite).toBe("pq-hybrid");
  });

  it("signResetVeto rejects non-positive or non-integer chainGen before signing", () => {
    const { carl, resetHash } = setup();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => signResetVeto({ orgId: "acme", chainGen: bad, resetHash, time: 1, signer: signer(carl.master) })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    }
  });
});
