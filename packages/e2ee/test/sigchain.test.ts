/**
 * Sigchains (docs/design/e2ee.md §5.3): format, signatures, authorization, the pin and anti-downgrade. Every attack a
 * malicious server can mount with the links it stores is refused by the client's verifier.
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID, randomBytes } from "../src/crypto/index.ts";
import { isE2eeError } from "../src/errors.ts";
import {
  activeSigningKey,
  collectSigchainPages,
  comparePolicies,
  inspectOrg,
  linkRef,
  MAX_ORG_ADMINS,
  MAX_SIGNERS,
  parseSigchainLink,
  pinFromJSON,
  pinToJSON,
  plaintextAllowed,
  signingKeyId,
  signLink,
  verifyOrgSigchain,
  verifyUserSigchain,
  type OrgPolicy,
  type SignedLink,
} from "../src/sigchain.ts";
import { append, kemPub, makeOrg, makeUser, memberKey, orgEvent, pub, signer } from "./chains.ts";

/** Expects `fn` to throw E2eeSigchainInvalid with `reason` (and nothing but fixed labels). */
function refused(fn: () => unknown, reason: string, chain: "user" | "org" = "org") {
  try {
    fn();
  } catch (e) {
    expect(isE2eeError(JSON.parse(JSON.stringify({ name: (e as Error).name, kind: "app", code: (e as { code: string }).code, message: (e as Error).message, data: (e as { data: unknown }).data })))).toBe(true);
    expect((e as { code: string }).code).toBe("E2eeSigchainInvalid");
    expect((e as { data: { reason: string; chain: string } }).data).toMatchObject({ reason, chain });
    return;
  }
  throw new Error(`expected E2eeSigchainInvalid ${reason}`);
}
function resetRefused(fn: () => unknown, mode: string) {
  try {
    fn();
  } catch (e) {
    expect((e as { code: string }).code).toBe("E2eeSigchainReset");
    expect((e as { data: { mode: string } }).data.mode).toBe(mode);
    return;
  }
  throw new Error("expected E2eeSigchainReset");
}
const flip = (b: Uint8Array, i = b.length - 1) => {
  const c = new Uint8Array(b);
  c[i]! ^= 1;
  return c;
};

describe("user sigchain", () => {
  it("init + devices + rotation: verified state and pin", () => {
    const ana = makeUser("ana");
    const tablet = generateSigningKeyPair("classic");
    append(ana.chain, "user", "ana", { type: "add_device", deviceId: "ana-tablet", signingKey: pub(tablet) }, [signer(ana.master), signer(tablet)]);
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    const nextKey = generateHpkeKeyPair(HPKE_CLASSIC);
    append(ana.chain, "user", "ana", { type: "rotate_user_key", userKey: { kem: "x25519", publicKey: nextKey.publicKey }, keyVersion: 2 }, [signer(ana.master)]);
    const v = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" });
    expect(v.firstContact).toBe(true);
    expect(v.state.seq).toBe(5);
    expect(v.state.userKeyVersion).toBe(2);
    expect([...v.state.devices.values()].map((d) => [d.deviceId, d.revoked])).toEqual([["ana-phone", true], ["ana-tablet", false]]);
    // The pin round-trips through JSON (local storage) and accepts the same chain and its extensions.
    const pin = pinFromJSON(JSON.parse(JSON.stringify(pinToJSON(v.pin))));
    expect(verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana", pin }).firstContact).toBe(false);
  });

  it("a device not signed by the Master Identity Key is refused", () => {
    const ana = makeUser("ana");
    const ghost = generateSigningKeyPair("classic");
    // The server signs with its own key, or with the device key only.
    const forged1 = [...ana.chain];
    append(forged1, "user", "ana", { type: "add_device", deviceId: "ghost", signingKey: pub(ghost) }, [signer(ghost)]);
    refused(() => verifyUserSigchain(forged1, { verificationMode: "tofu-alert", userId: "ana" }), "unauthorized", "user");
    const serverKey = generateSigningKeyPair("classic");
    const forged2 = [...ana.chain];
    append(forged2, "user", "ana", { type: "add_device", deviceId: "ghost", signingKey: pub(ghost) }, [signer(serverKey), signer(ghost)]);
    refused(() => verifyUserSigchain(forged2, { verificationMode: "tofu-alert", userId: "ana" }), "unauthorized", "user");
    // The master's keyId with another key's signature: the signature fails.
    const forged3 = [...ana.chain];
    const l = append(forged3, "user", "ana", { type: "add_device", deviceId: "ghost", signingKey: pub(ghost) }, [signer(ana.master), signer(ghost)]);
    forged3[forged3.length - 1] = { body: l.body, sigs: [flip(l.sigs[0]!), l.sigs[1]!] };
    refused(() => verifyUserSigchain(forged3, { verificationMode: "tofu-alert", userId: "ana" }), "signature", "user");
    // No signature at all.
    refused(() => verifyUserSigchain([...ana.chain, { body: l.body, sigs: [] }], { verificationMode: "tofu-alert", userId: "ana" }), "format", "user");
  });

  it("rollback, fork and a head that does not extend the pin are refused", () => {
    const ana = makeUser("ana");
    const pin = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).pin;
    refused(() => verifyUserSigchain(ana.chain.slice(0, 1), { verificationMode: "tofu-alert", userId: "ana", pin }), "rollback", "user");
    refused(() => verifyUserSigchain([], { verificationMode: "tofu-alert", userId: "ana", pin }), "empty", "user");
    // Another link at the pinned seq (fork): a different device at seq 2.
    const forked = ana.chain.slice(0, 1);
    const other = generateSigningKeyPair("classic");
    append(forked, "user", "ana", { type: "add_device", deviceId: "other", signingKey: pub(other) }, [signer(ana.master), signer(other)]);
    refused(() => verifyUserSigchain(forked, { verificationMode: "tofu-alert", userId: "ana", pin }), "fork", "user");
    // A head after the pin whose prevHash is not the pinned hash.
    const bent = [...ana.chain];
    append(bent, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)], { prevHash: randomBytes(32) });
    refused(() => verifyUserSigchain(bent, { verificationMode: "tofu-alert", userId: "ana", pin }), "not-extending", "user");
    // Without a pin, the same break is a broken linkage.
    refused(() => verifyUserSigchain(bent, { verificationMode: "tofu-alert", userId: "ana" }), "linkage", "user");
    // A link of another user.
    const bob = makeUser("bob");
    refused(() => verifyUserSigchain(bob.chain, { verificationMode: "tofu-alert", userId: "ana" }), "entity", "user");
  });

  it("recovery_reset (chainGen + 1) is never accepted silently", () => {
    const ana = makeUser("ana");
    const pin = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).pin;
    const newMaster = generateSigningKeyPair("classic");
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const gen2: SignedLink[] = [];
    append(gen2, "user", "ana", { type: "recovery_reset", masterKey: pub(newMaster), userKey: { kem: "x25519", publicKey: kp.publicKey }, replaces: linkRef(ana.chain[1]!, "user") }, [signer(newMaster)], { chainGen: 2, seq: 1, prevHash: null });
    resetRefused(() => verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: "ana", pin }), "tofu-alert");
    const rootKeyId = signingKeyId(pub(newMaster));
    // A confirmation for another root key or generation does not count.
    resetRefused(() => verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: "ana", pin, acceptReset: { chainGen: 2, rootKeyId: randomBytes(32), verifiedBy: "user-confirmation" } }), "tofu-alert");
    resetRefused(() => verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: "ana", pin, acceptReset: { chainGen: 3, rootKeyId, verifiedBy: "user-confirmation" } }), "tofu-alert");
    // strict: only out of band.
    resetRefused(() => verifyUserSigchain(gen2, { userId: "ana", pin, verificationMode: "strict", acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "user-confirmation" } }), "strict");
    const ok = verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: "ana", pin, acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "user-confirmation" } });
    expect(ok.reset).toBe(true);
    expect(ok.pin.chainGen).toBe(2);
    // Back to generation 1 once generation 2 is pinned: rollback.
    refused(() => verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana", pin: ok.pin }), "rollback", "user");
  });

  it("upgrade_pq: the old key vouches for the hybrid one; later links need the hybrid key", () => {
    const ana = makeUser("ana");
    const pq = generateSigningKeyPair("pq-hybrid");
    const { publicKey } = generateHpkeKeyPair(HPKE_CLASSIC);
    // An upgrade to a classic KEM is refused; so is one the new key does not co-sign.
    const bad = [...ana.chain];
    append(bad, "user", "ana", { type: "upgrade_pq", masterKey: pub(pq), userKey: { kem: "x25519", publicKey }, keyVersion: 2 }, [signer(ana.master), signer(pq)]);
    refused(() => verifyUserSigchain(bad, { verificationMode: "tofu-alert", userId: "ana" }), "suite", "user");
    const xw = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    const unsigned = [...ana.chain];
    append(unsigned, "user", "ana", { type: "upgrade_pq", masterKey: pub(pq), userKey: { kem: "x-wing", publicKey: xw.publicKey }, keyVersion: 2 }, [signer(ana.master)]);
    refused(() => verifyUserSigchain(unsigned, { verificationMode: "tofu-alert", userId: "ana" }), "unauthorized", "user");
    append(ana.chain, "user", "ana", { type: "upgrade_pq", masterKey: pub(pq), userKey: { kem: "x-wing", publicKey: xw.publicKey }, keyVersion: 2 }, [signer(ana.master), signer(pq)]);
    // After the upgrade the old classic key signs nothing.
    const stale = [...ana.chain];
    append(stale, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    refused(() => verifyUserSigchain(stale, { verificationMode: "tofu-alert", userId: "ana" }), "unauthorized", "user");
    // The classic phone was revoked by the upgrade itself; a hybrid device joins.
    const pqDevice = generateSigningKeyPair("pq-hybrid");
    append(ana.chain, "user", "ana", { type: "add_device", deviceId: "ana-pq", signingKey: pub(pqDevice) }, [signer(pq), signer(pqDevice)]);
    const v = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" });
    expect(v.state.masterKey.suite).toBe("pq-hybrid");
    expect(v.state.userKey.kem).toBe("x-wing");
  });

  it("server-side format check: canonical body, positions, signature sizes", () => {
    const ana = makeUser("ana");
    const l = ana.chain[1]!;
    expect(parseSigchainLink(l, "user").seq).toBe(2);
    refused(() => parseSigchainLink({ body: new Uint8Array([...l.body, 0]), sigs: l.sigs }, "user"), "format", "user");
    refused(() => parseSigchainLink({ body: l.body, sigs: [l.sigs[0]!] }, "user"), "format", "user");
    refused(() => parseSigchainLink({ body: l.body, sigs: [l.sigs[0]!, l.sigs[1]!.subarray(1)] }, "user"), "format", "user");
    // An org link is not a user link.
    const org = makeOrg("acme", ana);
    refused(() => parseSigchainLink(org.chain[0]!, "user"), "entity", "user");
    // init can only be seq 1 of generation 1.
    const x = signLink({ chain: "user", entity: "ana", chainGen: 1, seq: 2, prevHash: randomBytes(32), time: 0, event: { type: "init", masterKey: pub(ana.master), userKey: kemPub(ana.userKey) }, signers: [signer(ana.master)] });
    refused(() => parseSigchainLink(x, "user"), "format", "user");
  });
});

describe("org sigchain", () => {
  function setup() {
    const ana = makeUser("ana");
    const bob = makeUser("bob");
    const eve = makeUser("eve");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, memberKey(ana));
    orgEvent(org, ana, memberKey(bob));
    orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: ["mail", "docs"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    return { ana, bob, eve, org };
  }

  it("org_init co-signed; admins, members, scopes, epochs and the policy", () => {
    const { ana, bob, org } = setup();
    orgEvent(org, ana, { type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    orgEvent(org, bob, { type: "create_scope", scope: "team:fin", epoch: 1, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey }, corporate: true });
    orgEvent(org, bob, { type: "rotate_scope_epoch", scope: "team:fin", epoch: 2, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme", creatorMasterKey: pub(ana.master) });
    expect(v.status).toBe("ok");
    expect([...v.state.admins.keys()].sort()).toEqual(["ana", "bob"]);
    expect([...v.state.members.keys()].sort()).toEqual(["ana", "bob"]);
    expect(v.state.scopes.get("team:fin")?.epoch).toBe(2);
    expect(v.state.scopes.get("org:acme")?.epoch).toBe(1);
    expect(inspectOrg(v)).toMatchObject({ orgId: "acme", policy: { enabled: true, adminRecovery: false }, adminRecovery: { enabled: false, corporateScopes: ["org:acme", "team:fin"] }, admins: ["ana", "bob"] });
  });

  it("the server forging a member or an admin is refused", () => {
    const { org, eve } = setup();
    const serverKey = generateSigningKeyPair("classic");
    // An admin event signed by a key that is not an admin's.
    const a = [...org.chain];
    append(a, "org", "acme", { type: "add_admin", userId: "eve", masterKey: pub(eve.master) }, [signer(serverKey)]);
    refused(() => verifyOrgSigchain(a, { orgId: "acme" }), "unauthorized");
    // Signed by eve (a member key, not an admin).
    const b = [...org.chain];
    append(b, "org", "acme", memberKey(eve), [signer(eve.master)]);
    refused(() => verifyOrgSigchain(b, { orgId: "acme" }), "unauthorized");
    // A removed admin's key no longer signs.
    const { ana, bob, org: o2 } = setup();
    orgEvent(o2, ana, { type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    orgEvent(o2, ana, { type: "remove_admin", userId: "bob" });
    const c = [...o2.chain];
    append(c, "org", "acme", { type: "add_admin", userId: "eve", masterKey: pub(eve.master) }, [signer(bob.master)]);
    refused(() => verifyOrgSigchain(c, { orgId: "acme" }), "unauthorized");
    // Two signers on a regular event (an admin plus an unknown key): refused.
    const d = [...org.chain];
    append(d, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(ana.master), signer(serverKey)]);
    refused(() => verifyOrgSigchain(d, { orgId: "acme" }), "unauthorized");
  });

  it("org_init with a diverging orgId or orgRootKey is refused", () => {
    const ana = makeUser("ana");
    const root = generateSigningKeyPair("classic");
    const other = generateSigningKeyPair("classic");
    // The payload names another org than the link and the caller.
    const a: SignedLink[] = [];
    append(a, "org", "acme", { type: "org_init", orgId: "evil", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
    refused(() => verifyOrgSigchain(a, { orgId: "acme" }), "entity");
    // The server serves another org's chain.
    const evil = makeOrg("evil", ana);
    refused(() => verifyOrgSigchain(evil.chain, { orgId: "acme" }), "entity");
    // Root key in the payload, signature by another key.
    const b: SignedLink[] = [];
    append(b, "org", "acme", { type: "org_init", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master) }, [signer(other), signer(ana.master)]);
    refused(() => verifyOrgSigchain(b, { orgId: "acme" }), "signature");
    // Only the root key, no creator signature.
    const c: SignedLink[] = [];
    append(c, "org", "acme", { type: "org_init", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master) }, [signer(root)]);
    refused(() => verifyOrgSigchain(c, { orgId: "acme" }), "signature");
    // A valid org_init whose root is not the one learned out of band, or whose creator key is not ana's.
    const good = makeOrg("acme", ana);
    refused(() => verifyOrgSigchain(good.chain, { orgId: "acme", expectRootKeyId: signingKeyId(pub(other)) }), "root");
    refused(() => verifyOrgSigchain(good.chain, { orgId: "acme", creatorMasterKey: pub(other) }), "creator");
    expect(verifyOrgSigchain(good.chain, { orgId: "acme", expectRootKeyId: signingKeyId(pub(good.root)) }).state.orgId).toBe("acme");
  });

  it("rollback, fork, not-extending and an empty chain against the pin", () => {
    const { ana, org } = setup();
    const pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    refused(() => verifyOrgSigchain(org.chain.slice(0, 3), { orgId: "acme", pin }), "rollback");
    // The server says "no org chain" (plaintext) for a pinned org.
    refused(() => verifyOrgSigchain([], { orgId: "acme", pin }), "empty");
    const forked = org.chain.slice(0, 4);
    orgEvent({ ...org, chain: forked }, ana, { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    refused(() => verifyOrgSigchain(forked, { orgId: "acme", pin }), "fork");
    const bent = [...org.chain];
    append(bent, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(ana.master)], { prevHash: randomBytes(32) });
    refused(() => verifyOrgSigchain(bent, { orgId: "acme", pin }), "not-extending");
  });

  it("anti-downgrade: plaintext only from a signed set_policy, and only once the user confirms", () => {
    const { ana, eve, org } = setup();
    const first = verifyOrgSigchain(org.chain, { orgId: "acme" });
    expect(plaintextAllowed(first)).toBe(false);
    // An unsigned / non-admin "E2EE off": refused outright.
    const forged = [...org.chain];
    append(forged, "org", "acme", { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, [signer(eve.master)]);
    refused(() => verifyOrgSigchain(forged, { orgId: "acme", pin: first.pin }), "unauthorized");
    // A signed one: policyChanged, the pinned policy (encrypted) stays in force.
    const off = orgEvent(org, ana, { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: first.pin });
    expect(v.status).toBe("policyChanged");
    expect(v.policyChange).toMatchObject({ weakening: true, seq: linkRef(off, "org").seq });
    expect(v.effectivePolicy.enabled).toBe(true);
    expect(plaintextAllowed(v)).toBe(false);
    expect(v.pin.pinnedPolicy?.enabled).toBe(true);
    // A confirmation of another change does not count; the exact one does.
    expect(verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: { chainGen: 1, seq: 2, hash: v.policyChange!.hash } }).status).toBe("policyChanged");
    expect(verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: { chainGen: 1, seq: v.policyChange!.seq, hash: randomBytes(32) } }).status).toBe("policyChanged");
    const ok = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: { chainGen: 1, seq: linkRef(off, "org").seq, hash: linkRef(off, "org").hash } });
    expect(ok.status).toBe("ok");
    expect(plaintextAllowed(ok)).toBe(true);
    expect(ok.pin.pinnedPolicy?.enabled).toBe(false);
  });

  it("which policy changes weaken", () => {
    const base: OrgPolicy = { enabled: true, modules: ["mail"], suite: "pq-hybrid", verificationMode: "strict", adminRecovery: false };
    expect(comparePolicies(base, { ...base, enabled: false }).weakening).toBe(true);
    expect(comparePolicies(base, { ...base, suite: "classic" }).weakening).toBe(true);
    expect(comparePolicies(base, { ...base, verificationMode: "tofu-alert" }).weakening).toBe(true);
    // Fewer modules encrypted weakens; more (up to "all") does not.
    expect(comparePolicies(base, { ...base, modules: ["docs"] }).weakening).toBe(true);
    expect(comparePolicies(base, { ...base, modules: "all" })).toEqual({ fields: ["modules"], weakening: false });
    expect(comparePolicies({ ...base, modules: "all" }, base).weakening).toBe(true);
    expect(comparePolicies({ ...base, enabled: false }, { ...base, modules: ["docs"] }).weakening).toBe(false);
    expect(comparePolicies(base, { ...base, adminRecovery: true, recoveryKey: { kem: "x-wing", publicKey: new Uint8Array(1216) } }).weakening).toBe(true);
    expect(comparePolicies(base, { ...base, modules: ["mail", "docs"] })).toEqual({ fields: ["modules"], weakening: false });
    expect(comparePolicies({ ...base, suite: "classic" }, base).weakening).toBe(false);
  });

  it("chainGen + 1 needs confirmation (strict: out of band) and, with the previous generation, a quorum", () => {
    const { ana, bob, org } = setup();
    orgEvent(org, ana, { type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "strict", adminRecovery: false });
    const pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    const newRoot = generateSigningKeyPair("classic");
    const replaces = linkRef(org.chain[org.chain.length - 1]!, "org");
    const gen2: SignedLink[] = [];
    append(gen2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces, approvers: ["bob"] }, [signer(newRoot), signer(ana.master), signer(bob.master)], { chainGen: 2, seq: 1, prevHash: null });
    resetRefused(() => verifyOrgSigchain(gen2, { orgId: "acme", pin }), "strict");
    const rootKeyId = signingKeyId(pub(newRoot));
    resetRefused(() => verifyOrgSigchain(gen2, { orgId: "acme", pin, acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "user-confirmation" } }), "strict");
    const ok = verifyOrgSigchain(gen2, { orgId: "acme", pin, previous: org.chain, acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "out-of-band" } });
    expect(ok.reset).toBe(true);
    // Approvers who were not admins of generation 1: no quorum.
    const eve = makeUser("eve");
    const gen2b: SignedLink[] = [];
    append(gen2b, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces, approvers: ["eve"] }, [signer(newRoot), signer(ana.master), signer(eve.master)], { chainGen: 2, seq: 1, prevHash: null });
    refused(() => verifyOrgSigchain(gen2b, { orgId: "acme", pin, previous: org.chain, acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "out-of-band" } }), "quorum");
  });

  it("pq-hybrid policy: hybrid signatures and X-Wing keys only after it is set", () => {
    const ana = makeUser("ana", "pq-hybrid");
    const org = makeOrg("acme", ana, "pq-hybrid");
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "pq-hybrid", verificationMode: "tofu-alert", adminRecovery: false });
    orgEvent(org, ana, memberKey(ana));
    const v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    expect(v.state.policy.suite).toBe("pq-hybrid");
    expect(v.state.members.get("ana")?.userKey.kem).toBe("x-wing");
    // A classic member key, a classic epoch key, a classic signer: refused.
    const bob = makeUser("bob");
    const a = [...org.chain];
    orgEvent({ ...org, chain: a }, ana, memberKey(bob));
    refused(() => verifyOrgSigchain(a, { orgId: "acme" }), "suite");
    const b = [...org.chain];
    orgEvent({ ...org, chain: b }, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } });
    refused(() => verifyOrgSigchain(b, { orgId: "acme" }), "suite");
    const classicAdmin = makeUser("carl");
    const c = [...org.chain];
    orgEvent({ ...org, chain: c }, ana, { type: "add_admin", userId: "carl", masterKey: pub(classicAdmin.master) });
    refused(() => verifyOrgSigchain(c, { orgId: "acme" }), "suite");
  });

  it("legacy_import (reserved for PR 7) is recorded for a known scope and epoch", () => {
    const { ana, org } = setup();
    orgEvent(org, ana, { type: "legacy_import", table: "messages", scope: "org:acme", epoch: 1, root: randomBytes(32) });
    expect(verifyOrgSigchain(org.chain, { orgId: "acme" }).state.legacyImports).toHaveLength(1);
    const bad = [...org.chain];
    orgEvent({ ...org, chain: bad }, ana, { type: "legacy_import", table: "messages", scope: "org:acme", epoch: 9, root: randomBytes(32) });
    refused(() => verifyOrgSigchain(bad, { orgId: "acme" }), "event");
  });
});

/**
 * The security review of PR 3: each case is an attack the reviewer reproduced (or a hole in a rule), refused now.
 */
describe("PR 3 security review: sigchains", () => {
  function pqOrg() {
    const ana = makeUser("ana", "pq-hybrid");
    const org = makeOrg("acme", ana, "pq-hybrid");
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "pq-hybrid", verificationMode: "tofu-alert", adminRecovery: false });
    orgEvent(org, ana, memberKey(ana));
    return { ana, org };
  }

  it("B1: narrowing 'all' to a module list is a weakening (no plaintext for the dropped modules until confirmed)", () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const first = verifyOrgSigchain(org.chain, { orgId: "acme" });
    expect(first.effectivePolicy.modules).toBe("all");
    expect(plaintextAllowed(first, "chat")).toBe(false);
    const narrow = orgEvent(org, ana, { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: first.pin });
    expect(v.status).toBe("policyChanged");
    expect(v.policyChange).toMatchObject({ fields: ["modules"], weakening: true });
    expect(plaintextAllowed(v, "chat")).toBe(false);
    const ok = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: { chainGen: 1, seq: linkRef(narrow, "org").seq, hash: linkRef(narrow, "org").hash } });
    expect(plaintextAllowed(ok, "chat")).toBe(true);
    expect(plaintextAllowed(ok, "mail")).toBe(false);
    // Widening back to "all" is no weakening; an empty module list is no policy at all.
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    expect(verifyOrgSigchain(org.chain, { orgId: "acme", pin: ok.pin }).status).toBe("ok");
    const empty = [...org.chain];
    orgEvent({ ...org, chain: empty }, ana, { type: "set_policy", enabled: true, modules: [], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    refused(() => verifyOrgSigchain(empty, { orgId: "acme" }), "event");
    // The pin keeps "all" through JSON.
    expect(pinFromJSON(JSON.parse(JSON.stringify(pinToJSON(first.pin)))).pinnedPolicy?.modules).toBe("all");
  });

  it("S1: a confirmation names the link's hash: another link at the same seq needs its own", () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const first = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const shown = [...org.chain];
    orgEvent({ ...org, chain: shown }, ana, { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const seen = verifyOrgSigchain(shown, { orgId: "acme", pin: first.pin });
    expect(seen.status).toBe("policyChanged");
    // The user confirms what they saw; the server then serves another signed change at that same position.
    const served = [...org.chain];
    const recovery = generateHpkeKeyPair(HPKE_CLASSIC);
    orgEvent({ ...org, chain: served }, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: true, recoveryKey: { kem: "x25519", publicKey: recovery.publicKey } });
    const replay = verifyOrgSigchain(served, { orgId: "acme", pin: first.pin, acceptPolicyChange: seen.policyChange! });
    expect(replay.policyChange!.seq).toBe(seen.policyChange!.seq);
    expect(replay.status).toBe("policyChanged");
    expect(replay.effectivePolicy.adminRecovery).toBe(false);
    // The returned pin is persisted: the other link at that seq is a fork for this client.
    refused(() => verifyOrgSigchain(served, { orgId: "acme", pin: seen.pin }), "fork");
  });

  it("S2: during an unconfirmed pq-hybrid → classic change, classic links and keys are withheld", async () => {
    const { ana, org } = pqOrg();
    const pinned = verifyOrgSigchain(org.chain, { orgId: "acme" });
    const down = orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const eve = makeUser("eve");
    const eveLink = orgEvent(org, ana, memberKey(eve));
    const v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: pinned.pin });
    expect(v.status).toBe("policyChanged");
    expect(v.effectivePolicy.suite).toBe("pq-hybrid");
    expect(v.withheldFrom).toBe(linkRef(eveLink, "org").seq);
    expect(v.state.members.has("eve")).toBe(false);
    expect(v.pin.lastSeq).toBe(linkRef(down, "org").seq);
    // Confirmed: the classic key enters.
    const ok = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: v.policyChange! });
    expect(ok.status).toBe("ok");
    expect(ok.withheldFrom).toBeUndefined();
    expect(ok.state.members.get("eve")?.userKey.kem).toBe("x25519");
  });

  it("S3: a reset's quorum is counted on history that extends the pin, replaces the pinned head, one generation up", () => {
    const ana = makeUser("ana");
    const bob = makeUser("bob");
    const carl = makeUser("carl");
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, { type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    orgEvent(org, ana, { type: "add_admin", userId: "carl", masterKey: pub(carl.master) });
    const beforeRemoval = [...org.chain];
    orgEvent(org, ana, { type: "remove_admin", userId: "bob" });
    orgEvent(org, ana, { type: "remove_admin", userId: "carl" });
    const pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    const newRoot = generateSigningKeyPair("classic");
    const rootKeyId = signingKeyId(pub(newRoot));
    const accept = { chainGen: 2, rootKeyId, verifiedBy: "user-confirmation" as const };
    // The removed admins vote, against an authentic prefix from before their removal.
    const oldHead = linkRef(beforeRemoval[beforeRemoval.length - 1]!, "org");
    const coup: SignedLink[] = [];
    append(coup, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "bob", creatorMasterKey: pub(bob.master), replaces: oldHead, approvers: ["carl"] }, [signer(newRoot), signer(bob.master), signer(carl.master)], { chainGen: 2, seq: 1, prevHash: null });
    refused(() => verifyOrgSigchain(coup, { orgId: "acme", pin, previous: beforeRemoval, acceptReset: accept }), "rollback");
    // Without `previous`, `replaces` must be the pinned head itself.
    refused(() => verifyOrgSigchain(coup, { orgId: "acme", pin, acceptReset: accept }), "not-extending");
    // An honest reset replacing the pinned head (ana, the last admin, re-roots).
    const honest: SignedLink[] = [];
    append(honest, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: { chainGen: 1, seq: pin.lastSeq, hash: pin.lastHash }, approvers: [] }, [signer(newRoot), signer(ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    const ok = verifyOrgSigchain(honest, { orgId: "acme", pin, previous: org.chain, acceptReset: accept });
    expect(ok).toMatchObject({ reset: true, chainGen: 2, replaces: { chainGen: 1, seq: pin.lastSeq } });
    // A generation that skips one: refused even with a confirmation.
    const skip: SignedLink[] = [];
    append(skip, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: { chainGen: 1, seq: pin.lastSeq, hash: pin.lastHash }, approvers: [] }, [signer(newRoot), signer(ana.master)], { chainGen: 3, seq: 1, prevHash: null });
    refused(() => verifyOrgSigchain(skip, { orgId: "acme", pin, acceptReset: { ...accept, chainGen: 3 } }), "not-extending");
    // The user chain obeys the same generation rule, and its reset must follow the pin.
    const userPin = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).pin;
    const m2 = generateSigningKeyPair("classic");
    const k2 = generateHpkeKeyPair(HPKE_CLASSIC);
    const reset = (chainGen: number, replaces: { chainGen: number; seq: number; hash: Uint8Array }) => {
      const c: SignedLink[] = [];
      append(c, "user", "ana", { type: "recovery_reset", masterKey: pub(m2), userKey: { kem: "x25519", publicKey: k2.publicKey }, replaces }, [signer(m2)], { chainGen, seq: 1, prevHash: null });
      return c;
    };
    const uAccept = (chainGen: number) => ({ chainGen, rootKeyId: signingKeyId(pub(m2)), verifiedBy: "user-confirmation" as const });
    refused(() => verifyUserSigchain(reset(3, { chainGen: 1, seq: 2, hash: userPin.lastHash }), { verificationMode: "tofu-alert", userId: "ana", pin: userPin, acceptReset: uAccept(3) }), "not-extending", "user");
    refused(() => verifyUserSigchain(reset(2, { chainGen: 1, seq: 1, hash: userPin.lastHash }), { verificationMode: "tofu-alert", userId: "ana", pin: userPin, acceptReset: uAccept(2) }), "not-extending", "user");
    refused(() => verifyUserSigchain(reset(2, { chainGen: 1, seq: 2, hash: randomBytes(32) }), { verificationMode: "tofu-alert", userId: "ana", pin: userPin, acceptReset: uAccept(2) }), "not-extending", "user");
    expect(verifyUserSigchain(reset(2, { chainGen: 1, seq: 2, hash: userPin.lastHash }), { verificationMode: "tofu-alert", userId: "ana", pin: userPin, acceptReset: uAccept(2) }).reset).toBe(true);
  });

  it("S6/N6: first contact with a later generation is a reset too, shown with what it replaced", () => {
    const ana = makeUser("ana");
    const m2 = generateSigningKeyPair("classic");
    const k2 = generateHpkeKeyPair(HPKE_CLASSIC);
    const replaces = linkRef(ana.chain[1]!, "user");
    const gen2: SignedLink[] = [];
    append(gen2, "user", "ana", { type: "recovery_reset", masterKey: pub(m2), userKey: { kem: "x25519", publicKey: k2.publicKey }, replaces }, [signer(m2)], { chainGen: 2, seq: 1, prevHash: null });
    resetRefused(() => verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: "ana" }), "tofu-alert");
    const v = verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: "ana", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(m2)), verifiedBy: "user-confirmation" } });
    expect(v).toMatchObject({ firstContact: true, reset: true, chainGen: 2, replaces: { chainGen: 1, seq: 2 } });
    // `replaces` is mandatory in a recovery_reset (the Key Transparency map of PR 9 needs it).
    expect(() => signLink({ chain: "user", entity: "ana", chainGen: 2, seq: 1, time: 0, event: { type: "recovery_reset", masterKey: pub(m2), userKey: { kem: "x25519", publicKey: k2.publicKey } } as never, signers: [signer(m2)] })).toThrow();
  });

  it("S4: after upgrade_pq the classic devices sign nothing (revoked by the upgrade)", () => {
    const ana = makeUser("ana");
    const pq = generateSigningKeyPair("pq-hybrid");
    const xw = generateHpkeKeyPair(HPKE_PQ_HYBRID);
    append(ana.chain, "user", "ana", { type: "upgrade_pq", masterKey: pub(pq), userKey: { kem: "x-wing", publicKey: xw.publicKey }, keyVersion: 2 }, [signer(ana.master), signer(pq)]);
    const v = verifyUserSigchain(ana.chain, { verificationMode: "tofu-alert", userId: "ana" });
    const phone = v.state.devices.get("ana-phone")!;
    expect(phone.revoked).toBe(true);
    expect(activeSigningKey(v.state, phone.keyId)).toBeNull();
    expect(activeSigningKey(v.state, v.state.masterKeyId)?.suite).toBe("pq-hybrid");
  });

  it("CodeRabbit: a pq-hybrid org always keeps a pq-hybrid signer; the admin roster is bounded for the reset quorum", () => {
    // A classic org switching to pq-hybrid while only classic keys sign would freeze the chain.
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const frozen = [...org.chain];
    orgEvent({ ...org, chain: frozen }, ana, { type: "set_policy", enabled: true, modules: "all", suite: "pq-hybrid", verificationMode: "tofu-alert", adminRecovery: false });
    refused(() => verifyOrgSigchain(frozen, { orgId: "acme" }), "suite");
    // With a hybrid admin added first, the switch is fine; removing that last hybrid admin is not.
    const hy = makeUser("hy", "pq-hybrid");
    orgEvent(org, ana, { type: "add_admin", userId: "hy", masterKey: pub(hy.master) });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "pq-hybrid", verificationMode: "tofu-alert", adminRecovery: false });
    expect(verifyOrgSigchain(org.chain, { orgId: "acme" }).state.policy.suite).toBe("pq-hybrid");
    const orphan = [...org.chain];
    orgEvent({ ...org, chain: orphan }, hy, { type: "remove_admin", userId: "hy" });
    refused(() => verifyOrgSigchain(orphan, { orgId: "acme" }), "suite");
    // At most MAX_ORG_ADMINS admins: a reset signed by all of them still fits in one link.
    const big = makeOrg("big", ana);
    for (let i = 1; i < MAX_ORG_ADMINS; i++) orgEvent(big, ana, { type: "add_admin", userId: `a${i}`, masterKey: pub(generateSigningKeyPair("classic")) });
    expect(verifyOrgSigchain(big.chain, { orgId: "big" }).state.admins.size).toBe(MAX_ORG_ADMINS);
    orgEvent(big, ana, { type: "add_admin", userId: "one-too-many", masterKey: pub(generateSigningKeyPair("classic")) });
    refused(() => verifyOrgSigchain(big.chain, { orgId: "big" }), "event");
    expect(MAX_SIGNERS).toBeGreaterThanOrEqual(2 + MAX_ORG_ADMINS);
  });

  it("N5: the verification mode is explicit; a hybrid identity comes with an X-Wing User Key", () => {
    const ana = makeUser("ana");
    expect(() => verifyUserSigchain(ana.chain, { userId: "ana" } as never)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    const m = generateSigningKeyPair("pq-hybrid");
    const c: SignedLink[] = [];
    append(c, "user", "zed", { type: "init", masterKey: pub(m), userKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } }, [signer(m)]);
    refused(() => verifyUserSigchain(c, { verificationMode: "tofu-alert", userId: "zed" }), "suite", "user");
  });

  it("pages assemble a generation only when they continue exactly; a null recovery key in a pin is an input error", async () => {
    const { org } = pqOrg();
    const pages = (cut: number, skew = 0) => async (from: number) => {
      const links = org.chain.slice(from - 1, from - 1 + cut);
      const end = from - 1 + links.length;
      return { chainGen: 1, links, next: end < org.chain.length ? end + 1 + skew : null };
    };
    expect((await collectSigchainPages("org", pages(1)))!.links).toHaveLength(org.chain.length);
    await expect(collectSigchainPages("org", pages(1, 1))).rejects.toMatchObject({ code: "E2eeSigchainInvalid" });
    const pin = pinToJSON(verifyOrgSigchain(org.chain, { orgId: "acme" }).pin) as { pinnedPolicy: Record<string, unknown> };
    pin.pinnedPolicy.recoveryKey = null;
    expect(() => pinFromJSON(pin)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
  });
});
