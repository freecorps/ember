// Key Transparency, second security review of PR 9 (liveness): the regression tests of its probes (`subreads`,
// `cpu`, `creator`) and of the should-fix and nits. The principle (docs/design/e2ee.md §10.5.11): nothing an ordinary
// user controls, and no normal load, produces an epoch the witness refuses forever; and no entity is stuck without a
// way out. Runs in Node and in workerd (no Node API). The full-size probes are `bench/kt-witness.ts` (not in CI).
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair, type SigningKeyPair } from "../src/crypto/index.ts";
import { KT_LIMITS, ktLinkBytes, ktLinkCost, type KtLimits, type KtSubmission } from "../src/kt/core.ts";
import { verifyUserWithKt } from "../src/kt/verify.ts";
import { ktOnAppend } from "../src/kt/log.ts";
import { httpWitness, isKtWitnessPolicy, witnessHttpHandler } from "../src/kt/witness.ts";
import type { ParsedLink } from "../src/sigchain.ts";
import { linkRef, signingKeyId, type SignedLink } from "../src/sigchain.ts";
import { append, kemPub, makeOrg, makeUser, pub, signer, type TestUser } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";
import { assertionFor, idpKeys, ktUser, newLog, newWitness, relay, T0, userReset, type TestKtLog } from "./kt-world.ts";

const MIN = 60_000;
const user$ = (entity: string) => ({ chain: "user" as const, entity });
const acme$ = { chain: "org" as const, entity: "acme" };

/** `n` links of add/revoke after the user's own (signed by the current Master Identity Key). */
function grow(u: TestUser, n: number, master: SigningKeyPair = u.master): void {
  const d = u.device;
  const end = u.chain.length + n;
  while (u.chain.length < end) {
    append(u.chain, "user", u.id, { type: "add_device", deviceId: `d${u.chain.length}`, signingKey: pub(d) }, [signer(master), signer(d)]);
    if (u.chain.length < end) append(u.chain, "user", u.id, { type: "revoke_device", deviceId: `d${u.chain.length - 1}` }, [signer(master)]);
  }
}

/** Publishes until nothing is pending; returns the batches' results. */
function drain(log: TestKtLog, ents: { chain: "user" | "org"; entity: string }[], at: number, limits?: KtLimits) {
  const out = [];
  for (let pending = ents, i = 0; pending.length > 0; i++) {
    const r = log.publish(pending, at + i, limits ? { limits } : {});
    out.push(r);
    pending = r.pending;
    if (i > 500) throw new Error("no convergence");
  }
  return out;
}

/** What a submission costs the witness (`ktLinkCost`) and how many link rows it read. */
const costOf = (s: KtSubmission) => s.epochs.reduce((t, e) => t + e.updates.reduce((n, u) => n + u.links.reduce((m, l) => m + ktLinkCost(l), 0), 0), 0);
const linksOf = (s: KtSubmission) => s.epochs.reduce((t, e) => t + e.updates.reduce((n, u) => n + u.links.length, 0), 0);

const bytesOf = (s: KtSubmission) => s.epochs.reduce((t, e) => t + e.updates.reduce((n, u) => n + u.links.reduce((m, l) => m + ktLinkBytes(l), 0), 0), 0);

/**
 * Relays a whole backlog submission by submission, counting each epoch's `updates` read (an epoch that does not fit a
 * submission is never read for it: its recorded cost decides first).
 */
async function relayBacklog(log: TestKtLog, witness: { submit(s: KtSubmission): Promise<{ treeSize: number }> }, limits: KtLimits = KT_LIMITS) {
  const reads = new Map<number, number>();
  const updates = log.updates.bind(log);
  log.updates = (i) => (reads.set(i, (reads.get(i) ?? 0) + 1), updates(i));
  const subs: KtSubmission[] = [];
  let size = 0;
  try {
    for (let sub = log.submission(size, limits); sub; sub = log.submission(size, limits)) {
      subs.push(sub);
      size = (await witness.submit(sub)).treeSize;
    }
  } finally {
    // Restored even when a submission is refused: the counting wrapper never outlives this relay.
    log.updates = updates;
  }
  return { subs, reads, size };
}

describe("#203: backlogs past one submission (> 4,096 links), relayed incrementally", () => {
  it("5,000 classic links in one window: many batches, many submissions, each within its cost and bytes; epochs read once", async () => {
    const u = ktUser("big");
    grow(u, 5000);
    const log = newLog("users");
    log.setLinks("user", "big", 1, u.chain);
    const batches = drain(log, [user$("big")], T0);
    expect(batches.every((b) => b.blocked.length === 0)).toBe(true);
    expect(batches.length).toBeGreaterThan(4);
    const epochs = log.state()!.treeSize;
    // Every epoch carries its links' cost and bytes (outside the leaf hash).
    for (let i = 0; i < epochs; i++) expect(log.epoch(i)).toMatchObject({ cost: expect.any(Number), bytes: expect.any(Number) });
    const { witness } = newWitness();
    const { subs, reads, size } = await relayBacklog(log, witness);
    expect(subs.length).toBeGreaterThan(1);
    expect(subs.reduce((t, x) => t + linksOf(x), 0)).toBe(u.chain.length);
    expect(subs.reduce((t, x) => t + costOf(x), 0)).toBeGreaterThan(KT_LIMITS.costPerSubmission);
    for (const x of subs) {
      expect(costOf(x)).toBeLessThanOrEqual(KT_LIMITS.costPerSubmission);
      expect(bytesOf(x)).toBeLessThanOrEqual(KT_LIMITS.submissionBytes);
    }
    // No epoch's updates (nor links) read for a submission it did not go into.
    expect([...reads.values()].every((n) => n === 1)).toBe(true);
    expect(reads.size).toBe(epochs);
    expect(size).toBe(epochs);
    expect(log.entry("user", "big")?.latestSeq).toBe(u.chain.length);
  }, 120_000);

  it("pq-hybrid links past costPerSubmission (10 per signature): the same, under a witness's lower cost bound", async () => {
    const u = makeUser("pq", "pq-hybrid");
    grow(u, 300, u.master);
    const log = newLog("users");
    log.setLinks("user", "pq", 1, u.chain);
    // No IdP here (`makeUser`'s init carries no assertion): the batch and the witness take it as is.
    for (let pending = [user$("pq")], i = 0; pending.length > 0 && i < 500; i++) pending = log.publish(pending, T0 + i, { admission: {} }).pending as typeof pending;
    const total = u.chain.reduce((t, l) => t + ktLinkCost(l), 0);
    expect(total).toBeGreaterThan(KT_LIMITS.costPerSubmission);
    // A witness bounded lower than the install: the relay composes under its bound (`ktHardenedLimits`).
    const limits: KtLimits = { ...KT_LIMITS, costPerSubmission: 2048, costPerEpoch: 1024 };
    const { witness } = newWitness({ idpKeys: {}, limits: { costPerSubmission: 2048 } });
    const { subs, reads } = await relayBacklog(log, witness, limits);
    expect(subs.length).toBeGreaterThan(2);
    for (const x of subs) expect(costOf(x)).toBeLessThanOrEqual(2048);
    expect([...reads.values()].every((n) => n === 1)).toBe(true);
    expect((await witness.highest("users"))!.treeSize).toBe(log.state()!.treeSize);
  }, 120_000);
});

describe("NB1 / NB2: what a submission reads and what the witness verifies are bounded, whatever the chains' lengths", () => {
  it("K long chains in one batch window: every submission within its cost (reads and CPU), all admitted", async () => {
    // The probe at full size (5 × 3400 links: 17k link reads in one submission, beyond the engine's 16k) is
    // `bench/kt-witness.ts`; here the bounds are scaled down so the same property is checked in seconds.
    const limits: KtLimits = { ...KT_LIMITS, linksPerStep: 48, costPerEpoch: 160, costPerBatch: 320, costPerSubmission: 320 };
    const users = [0, 1].map((i) => ktUser(`k${i}`));
    for (const u of users) grow(u, 220);
    const log = newLog("users");
    for (const u of users) log.setLinks("user", u.id, 1, u.chain);
    const reads: number[] = [];
    const links = log.links.bind(log);
    log.links = (c, e, g, f, t) => {
      const r = links(c, e, g, f, t);
      reads[reads.length - 1] = (reads[reads.length - 1] ?? 0) + r.length;
      return r;
    };
    const batches = drain(log, users.map((u) => user$(u.id)), T0, limits);
    expect(batches.every((b) => b.blocked.length === 0)).toBe(true);
    expect(batches.length).toBeGreaterThan(1);
    const { witness, clock } = newWitness({ limits: { costPerSubmission: limits.costPerSubmission } });
    let size = 0;
    for (;;) {
      reads.push(0);
      const sub = log.submission(size, limits);
      if (!sub) break;
      // Each update carries only its new links, counted before they are read: never a generation again.
      expect(reads[reads.length - 1]).toBeLessThanOrEqual(limits.costPerSubmission);
      expect(linksOf(sub)).toBeLessThanOrEqual(reads[reads.length - 1]!);
      expect(costOf(sub)).toBeLessThanOrEqual(limits.costPerSubmission);
      size = (await witness.submit(sub)).treeSize;
    }
    for (const u of users) expect(log.entry("user", u.id)?.latestSeq).toBe(u.chain.length);
    expect((await witness.highest("users"))!.treeSize).toBe(size);
    // A witness that falls behind by any number of epochs catches up in bounded submissions too.
    grow(users[0]!, 120);
    log.setLinks("user", users[0]!.id, 1, users[0]!.chain);
    drain(log, [user$(users[0]!.id)], T0 + 600_000, limits);
    clock.now = T0 + 600_000;
    for (let sub = log.submission(size, limits); sub; sub = log.submission(size, limits)) {
      expect(costOf(sub)).toBeLessThanOrEqual(limits.costPerSubmission);
      size = (await witness.submit(sub)).treeSize;
    }
    expect(log.entry("user", users[0]!.id)?.latestSeq).toBe(users[0]!.chain.length);
  });

  it("the witness refuses a submission over its cost before verifying anything (limit), and nothing moves", async () => {
    const u = ktUser("ana");
    grow(u, 40);
    const log = newLog("users");
    log.setLinks("user", "ana", 1, u.chain);
    drain(log, [user$("ana")], T0);
    const { witness } = newWitness({ limits: { costPerSubmission: 10 } });
    await rejectsWith(witness.submit(log.submission(0)!), "KtUnauthenticatedHeadError", { reason: "limit" });
    expect(await witness.highest("users")).toBe(null);
  });
});

describe("NB3: an org's creator never stalls the org's log", () => {
  it("an org_init waits (never published) until the witness knows its creator's key; a user never admitted is superseded by a reset, and the org by its own", async () => {
    // Ana's init is blocked (its assertion expired before the batch); her org is created meanwhile.
    const ana = ktUser("ana"); // exp = T0 + 5 min
    const bob = ktUser("bob", T0 + 5 * MIN);
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain);
    expect(users.publish([user$("ana"), user$("bob")], T0 + 6 * MIN).blocked).toEqual([{ chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "expired" }]);
    const { witness, clock } = newWitness();
    clock.now = T0 + 6 * MIN;
    await relay(users, witness);
    const org = makeOrg("acme", ana);
    append(org.chain, "org", "acme", { type: "add_admin", userId: "bob", masterKey: pub(bob.master) }, [signer(org.root)]);
    const orgs = newLog("org:acme");
    orgs.setLinks("org", "acme", 1, org.chain);
    // The witness's view of the creator (what `kt.confirmCreator` asks it, `GET /entity`).
    const known = new Map<string, Uint8Array[]>();
    const creatorKnown = (id: string, k: Uint8Array) => (known.get(id) ?? []).some((x) => x.length === k.length && x.every((b, i) => b === k[i]));
    const confirm = async (id: string) => known.set(id, (await witness.entity!("user", id))?.creatorKeyIds ?? []);
    await confirm("ana");
    const r1 = orgs.publish([acme$], T0 + 6 * MIN, { creatorKnown });
    expect(r1.epochs).toBe(0);
    expect(r1.waiting.map((x) => [x.entity, x.creatorUserId])).toEqual([["acme", "ana"]]);
    // Nothing was published: the org's log has nothing the witness could refuse.
    expect(orgs.state()).toBe(null);
    // Ana's way out: a reset with a fresh assertion supersedes her blocked init (a first entry above generation 1).
    const r = userReset(ana, { at: T0 + 7 * MIN });
    users.setLinks("user", "ana", 2, r.chain);
    const ur = users.publish([user$("ana")], T0 + 7 * MIN);
    expect(ur.cleared).toEqual([user$("ana")]);
    clock.now = T0 + 7 * MIN;
    await relay(users, witness);
    expect((await witness.entity!("user", "ana"))?.chainGen).toBe(2);
    // The org's way out: a reset co-signed by ana's new key and bob (a first entry: no quorum counted, none admitted).
    const newRoot = generateSigningKeyPair("classic");
    const g2: SignedLink[] = [];
    append(g2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: "ana", creatorMasterKey: pub(r.master), replaces: linkRef(org.chain[1]!, "org"), approvers: ["bob"] }, [signer(newRoot), signer(r.master), signer(bob.master)], { chainGen: 2, seq: 1, prevHash: null });
    orgs.setLinks("org", "acme", 2, g2);
    await confirm("ana");
    const r2 = orgs.publish([acme$], T0 + 8 * MIN, { creatorKnown });
    expect(r2.epochs).toBe(1);
    clock.now = T0 + 8 * MIN;
    expect((await relay(orgs, witness))!.treeSize).toBe(1);
  });

  it("the witness's own refusal of an unknown creator is never permanent for an honest log (it waits, and the relay retries)", async () => {
    const ana = ktUser("ana");
    const org = makeOrg("acme", ana);
    const orgs = newLog("org:acme");
    orgs.setLinks("org", "acme", 1, org.chain);
    orgs.publish([acme$], T0);
    const { witness } = newWitness();
    // The org's epoch reaches the witness before the directory's: refused for now (`creator`), nothing stored.
    await rejectsWith(relay(orgs, witness), "KtUnauthenticatedHeadError", { reason: "creator" });
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    await relay(users, witness);
    expect((await relay(orgs, witness))!.treeSize).toBe(1);
  });
});

describe("a blocked entity is never stuck", () => {
  it("a user whose reset is blocked: a later reset skips the generation never admitted; a pinned client re-verifies it as a reset", async () => {
    const ana = ktUser("ana");
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    const { witness, clock } = newWitness();
    await relay(users, witness);
    const v1 = await verifyUserWithKt(ana.chain, { userId: "ana", verificationMode: "strict" }, { bundle: users.bundle("user", "ana")!, logId: "users", witness, verificationMode: "strict" });
    // Gen 2: its assertion expired before the batch (blocked).
    const late = userReset(ana, { at: T0 });
    users.setLinks("user", "ana", 2, late.chain);
    expect(users.publish([user$("ana")], T0 + 10 * MIN).blocked.map((b) => [b.chainGen, b.reason])).toEqual([[2, "expired"]]);
    // Gen 3, fresh: mapped over the blocked generation.
    const m3 = generateSigningKeyPair("classic");
    const g3: SignedLink[] = [];
    append(g3, "user", "ana", { type: "recovery_reset", masterKey: pub(m3), userKey: kemPub(ana.userKey), replaces: linkRef(late.chain[0]!, "user"), assertion: assertionFor("ana", 3, m3, { at: T0 + 11 * MIN }) }, [signer(m3)], { chainGen: 3, seq: 1, prevHash: null });
    users.setLinks("user", "ana", 3, g3);
    const r = users.publish([user$("ana")], T0 + 11 * MIN);
    expect(r.epochs).toBe(1);
    expect(r.cleared).toEqual([user$("ana")]);
    clock.now = T0 + 11 * MIN;
    await relay(users, witness);
    expect((await witness.entity!("user", "ana"))?.chainGen).toBe(3);
    // A client pinned at gen 1: the skip is a reset (never silent), taken with acceptReset.
    const kt = { bundle: users.bundle("user", "ana", v1.ktPin.sth.treeSize)!, logId: "users", ktPin: v1.ktPin, witness, verificationMode: "strict" as const };
    await rejectsWith(verifyUserWithKt(g3, { userId: "ana", pin: v1.pin, verificationMode: "strict" }, kt), "E2eeSigchainReset");
    const ok = await verifyUserWithKt(g3, { userId: "ana", pin: v1.pin, verificationMode: "strict", acceptReset: { chainGen: 3, rootKeyId: signingKeyId(pub(m3)), verifiedBy: "out-of-band" } }, kt);
    expect(ok.entry.chainGen).toBe(3);
  });

  it("an invalid user link maps the valid prefix and blocks only that user; a reset takes them out", async () => {
    const ana = ktUser("ana");
    const bob = ktUser("bob");
    grow(ana, 3);
    // An event the verifier refuses (a device never added), signed by ana herself.
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "never" }, [signer(ana.master)]);
    grow(ana, 2);
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain);
    const res = drain(users, [user$("ana"), user$("bob")], T0);
    expect(res.flatMap((b) => b.blocked)).toEqual([{ chain: "user", entity: "ana", chainGen: 1, seq: 6, reason: "links" }]);
    expect(users.entry("user", "ana")?.latestSeq).toBe(5);
    expect(users.entry("user", "bob")?.latestSeq).toBe(2);
    const { witness, clock } = newWitness();
    await relay(users, witness);
    // The reset names the chain's real head (past the mapped one): the client's own rule for a user reset.
    const r = userReset(ana, { at: T0 + MIN });
    users.setLinks("user", "ana", 2, r.chain);
    expect(users.publish([user$("ana")], T0 + MIN).epochs).toBe(1);
    clock.now = T0 + MIN;
    expect((await witness.entity!("user", "ana")) ?? null).not.toBe(null);
    await relay(users, witness);
    expect((await witness.entity!("user", "ana"))?.chainGen).toBe(2);
  });
});

describe("a blocked step superseded by a generation already stored (CodeRabbit)", () => {
  it("the entity stays pending and the next batch maps the newer generation, with no new append", async () => {
    const ana = ktUser("ana");
    grow(ana, 2);
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain);
    drain(users, [user$("ana")], T0);
    expect(users.entry("user", "ana")?.latestSeq).toBe(4);
    // Then, before the next batch, an invalid link and the reset that replaces it: one pending mark for both.
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "never" }, [signer(ana.master)]);
    const r = userReset(ana, { at: T0 });
    users.setLinks("user", "ana", 1, ana.chain).setLinks("user", "ana", 2, r.chain);
    const second = users.publish([user$("ana")], T0 + 10);
    expect(second.blocked).toEqual([{ chain: "user", entity: "ana", chainGen: 1, seq: 5, reason: "links" }]);
    expect(second.pending).toEqual([user$("ana")]);
    const res = drain(users, second.pending, T0 + 11);
    expect(users.entry("user", "ana")?.chainGen).toBe(2);
    expect(res.flatMap((b) => b.blocked)).toEqual([]);
    const { witness, clock } = newWitness();
    clock.now = T0 + 20;
    await relay(users, witness);
    expect((await witness.entity!("user", "ana"))?.chainGen).toBe(2);
  });

  it("without a newer generation, a blocked entity leaves the queue", () => {
    const ana = ktUser("ana");
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "never" }, [signer(ana.master)]);
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain);
    const r = users.publish([user$("ana")], T0);
    expect(r.blocked.map((b) => b.seq)).toEqual([3]);
    expect(r.pending).toEqual([]);
  });
});

describe("a link bigger than one epoch's bytes (CodeRabbit)", () => {
  it("is refused on append (size), before anything is written: it would be an epoch the witness refuses (413) forever", () => {
    // Only a raised `limits.linkBody` lets such a link reach the hook (an org link with big lists can, under 64 KiB per field).
    const ctx = { component: { config: { kt: { witnessMaxBodyBytes: 1024 * 1024 } } }, db: {}, now: T0 };
    const link = { chain: "org", entity: "acme", chainGen: 1, seq: 2, body: new Uint8Array(400 * 1024), sigs: [] } as unknown as ParsedLink;
    expect(ktOnAppend(ctx as never, "org:acme", "org", "acme", link)).toBe("size");
  });
});

describe("turning KT on in an install that already has users (legacyUntil)", () => {
  it("a never-mapped user's first entry needs no assertion until legacyUntil (same on the witness and the client); after it, blocked", async () => {
    const old = makeUser("old"); // an init from before KT: no assertion
    const late = makeUser("late");
    const users = newLog("users");
    users.setLinks("user", "old", 1, old.chain).setLinks("user", "late", 1, late.chain);
    const legacyUntil = T0 + 30 * MIN;
    const admission = { idpKeys, legacyUntil };
    expect(users.publish([user$("old")], T0 + MIN, { admission }).epochs).toBe(2);
    expect(users.publish([user$("late")], legacyUntil + 1, { admission }).blocked.map((b) => b.reason)).toEqual(["assertion"]);
    const { witness, clock } = newWitness({ legacyUntil });
    clock.now = T0 + MIN;
    expect((await relay(users, witness))!.treeSize).toBe(2);
    const kt = { bundle: users.bundle("user", "old")!, logId: "users", witness, verificationMode: "tofu-alert" as const, idpKeys };
    // The client with the install's window takes it; without it, the missing assertion is refused.
    expect((await verifyUserWithKt(old.chain, { userId: "old", verificationMode: "tofu-alert" }, { ...kt, legacyUntil })).ktStatus).toBe("verified");
    await rejectsWith(verifyUserWithKt(old.chain, { userId: "old", verificationMode: "tofu-alert" }, kt), "KtUnauthenticatedHeadError", { reason: "assertion" });
    // A witness without the window refuses it (and its policy differs: `legacyUntil`).
    const { witness: strictW } = newWitness();
    await rejectsWith(relay(users, strictW), "KtUnauthenticatedHeadError", { reason: "assertion" });
    expect((await witness.policy!()).legacyUntil).toBe(legacyUntil);
  });
});

describe("IdP assertions: a jti is consumed only when checked, and never twice", () => {
  it("an init's assertion the policy does not require is not checked: a copied one blocks nobody", async () => {
    const anaMaster = generateSigningKeyPair("classic");
    const shared = assertionFor("ana", 1, anaMaster, { jti: "ana-jti" });
    const ana: SignedLink[] = [];
    const userKey = kemPub(makeUser("x").userKey);
    append(ana, "user", "ana", { type: "init", masterKey: pub(anaMaster), userKey, assertion: shared }, [signer(anaMaster)]);
    // Mallory copies ana's (public) assertion into her own init: bound to ana, never valid for her.
    const mm = generateSigningKeyPair("classic");
    const mallory: SignedLink[] = [];
    append(mallory, "user", "mallory", { type: "init", masterKey: pub(mm), userKey, assertion: shared }, [signer(mm)]);
    const users = newLog("users");
    users.setLinks("user", "mallory", 1, mallory).setLinks("user", "ana", 1, ana);
    const admission = { idpKeys, requireInitAssertion: false };
    expect(users.publish([user$("mallory"), user$("ana")], T0, { admission }).blocked).toEqual([]);
    const { witness } = newWitness({ requireInitAssertion: false });
    expect((await relay(users, witness))!.treeSize).toBe(1);
    expect((await witness.entity!("user", "mallory"))?.chainGen).toBe(1);
    expect((await witness.entity!("user", "ana"))?.chainGen).toBe(1);
  });

  it("two generation starts with the same jti (a misbehaving issuer): the second is blocked, never published", async () => {
    const a = ktUser("a1");
    const masterB = generateSigningKeyPair("classic");
    const b: SignedLink[] = [];
    append(b, "user", "b1", { type: "init", masterKey: pub(masterB), userKey: kemPub(a.userKey), assertion: assertionFor("b1", 1, masterB, { jti: "same" }) }, [signer(masterB)]);
    const masterA = generateSigningKeyPair("classic");
    const a2: SignedLink[] = [];
    append(a2, "user", "a2", { type: "init", masterKey: pub(masterA), userKey: kemPub(a.userKey), assertion: assertionFor("a2", 1, masterA, { jti: "same" }) }, [signer(masterA)]);
    const users = newLog("users");
    users.setLinks("user", "a2", 1, a2).setLinks("user", "b1", 1, b);
    const res = users.publish([user$("a2"), user$("b1")], T0);
    expect(res.blocked).toEqual([{ chain: "user", entity: "b1", chainGen: 1, seq: 1, reason: "replay" }]);
    const { witness } = newWitness();
    expect((await relay(users, witness))!.treeSize).toBe(1);
  });
});

describe("the relay's HTTP client", () => {
  it("never follows a redirect with the secret, bounds the response, validates the policy, and reads an entity", async () => {
    const { witness } = newWitness();
    const handler = witnessHttpHandler(witness, { allowAnySubmitter: true });
    const seen: RequestInit[] = [];
    const ok = httpWitness("https://w.test", { headers: { authorization: "Bearer x".padEnd(30, "y") }, fetch: async (u, init) => (seen.push(init ?? {}), handler(new Request(u, init))) });
    expect(isKtWitnessPolicy(await ok.policy!())).toBe(true);
    expect(await ok.entity!("user", "nobody")).toBe(null);
    expect(seen.every((i) => i.redirect === "manual")).toBe(true);
    // A redirect is an unavailable witness (never followed with the credentials).
    const moved = httpWitness("https://w.test", { fetch: async () => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }) });
    await rejectsWith(moved.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
    // A huge answer is cut, unavailable.
    const huge = httpWitness("https://w.test", { maxResponseBytes: 1024, fetch: async () => new Response(JSON.stringify({ sth: null, pad: "x".repeat(4096) })) });
    await rejectsWith(huge.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
    // A malformed policy is no policy (never stored by the relay).
    const bad = httpWitness("https://w.test", { fetch: async () => new Response(JSON.stringify({ policy: { directoryMode: "replicated", requireInitAssertion: "yes" } })) });
    await rejectsWith(bad.policy!(), "KtWitnessRequired", { reason: "unavailable" });
  });
});
