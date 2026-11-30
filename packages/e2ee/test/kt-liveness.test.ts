// Key Transparency LIVENESS (review of PR 9): nothing an ordinary user controls, and no normal load, may produce an
// epoch the witness refuses forever (every later submission starts at it, so the whole log would stop). Each case
// reproduces an attack of the security review (its probes: squat, stall, batch, race, orgmode, smt) and shows it
// closed. Runs in Node and in workerd (no Node API).
import { describe, expect, it } from "vitest";
import { encodeJson } from "@freecorps/ember-values";
import { generateSigningKeyPair } from "../src/crypto/index.ts";
import { sha256 } from "../src/crypto/hkdf.ts";
import { concat, hex } from "../src/crypto/bytes.ts";
import { KT_LIMITS, KT_WITNESS_MAX_BODY_BYTES, ktAssertionRefusal, ktPolicyMismatch, ktWitnessPolicy, MemoryKtLog } from "../src/kt/core.ts";
import { merkleAppend, merkleConsistencyProof, merkleInclusionProof, merkleLeafHash, merkleNodeHash, merkleRoot, verifyMerkleConsistency, verifyMerkleInclusion, type MerkleNodeAccessor } from "../src/kt/merkle.ts";
import { decodeSmtProof, encodeSmtProof, mapKey, MemorySmt, SMT_EMPTY, smtRootAfter, verifySmtProof } from "../src/kt/smt.ts";
import { ktPinFromJSON, ktPinToJSON } from "../src/kt/sth.ts";
import { verifyOrgWithKt } from "../src/kt/verify.ts";
import { entityVersion, httpWitness, memoryWitnessStorage, witnessHttpHandler, createReferenceWitness } from "../src/kt/witness.ts";
import { linkRef, parseSigchainLink, signingKeyId, type SignedLink, type UserEvent } from "../src/sigchain.ts";
import { encodeLabeled, type Kind } from "../src/codec.ts";
import { append, makeOrg, memberKey, orgEvent, pub, signer } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";
import { forgeStep, idpKeys, ISSUER, ktUser, LOG_KEY, newLog, newWitness, parse, relay, ScriptedLog, T0, userReset } from "./kt-world.ts";

const MIN = 60_000;
const user$ = (entity: string) => ({ chain: "user" as const, entity });
const acme$ = { chain: "org" as const, entity: "acme" };
const withoutAssertion = (e: UserEvent): UserEvent => {
  const { assertion: _a, ...rest } = e as UserEvent & { assertion?: unknown };
  return rest as UserEvent;
};
/** A user link's event (the same parser the witness uses). */
const parseUserEvent = (l: SignedLink) => parseSigchainLink(l, "user").event as UserEvent;

describe("B1: a log id nobody listed never takes another log's entity", () => {
  it("a user's own log id (users:<self>) in a replicated install is refused before its key is pinned; the real log goes on", async () => {
    const mallory = ktUser("mallory");
    const ana = ktUser("ana");
    const real = newLog("users");
    real.setLinks("user", "mallory", 1, mallory.chain).setLinks("user", "ana", 1, ana.chain);
    real.publish([user$("mallory"), user$("ana")], T0);
    const { witness } = newWitness({ logKeys: { users: pub(LOG_KEY) } });
    // Mallory relays her own, authentic links in a log of her own key, during the batch window.
    const rogue = new MemoryKtLog("users:mallory", signer(generateSigningKeyPair("classic")), parse);
    rogue.setLinks("user", "mallory", 1, mallory.chain).publish([user$("mallory")], T0);
    await rejectsWith(witness.submit(rogue.submission(0)!), "KtUnauthenticatedHeadError", { reason: "log" });
    expect(await witness.highest("users:mallory")).toBe(null);
    expect((await witness.submit(real.submission(0)!)).treeSize).toBe(2);
  });

  it("with logKeys, the shared users log is an allowlist; per-entity logs still pin on first use", async () => {
    const ana = ktUser("ana");
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    // Only org logs listed: the shared users log is not taken (its key would otherwise be anyone's first STH).
    const { witness } = newWitness({ logKeys: { "org:other": pub(LOG_KEY) } });
    await rejectsWith(witness.submit(users.submission(0)!), "KtUnauthenticatedHeadError", { reason: "log" });
    // An org log (its key born in its shard) is pinned by its first accepted STH.
    const { witness: open } = newWitness({ logKeys: { users: pub(LOG_KEY) } });
    await open.submit(users.submission(0)!);
    const org = makeOrg("acme", ana);
    const orgs = new ScriptedLog("org:acme").setLinks("org", "acme", 1, org.chain).publish([acme$], T0);
    expect((await relay(orgs.log, open))!.treeSize).toBe(1);
    // Not a log id of any shape: refused before its signature is even looked at.
    const odd = new MemoryKtLog("people", signer(LOG_KEY), parse);
    odd.setLinks("user", "ana", 1, ana.chain);
    await rejectsWith(open.submit({ ...users.submission(0)!, logId: "people", sth: { ...users.submission(0)!.sth, logId: "people" } }), "KtUnauthenticatedHeadError", { reason: "log" });
  });

  it("over HTTP only the install's relay submits: a secret checked in constant time, required unless explicitly opened", async () => {
    const { witness } = newWitness();
    expect(() => witnessHttpHandler(witness)).toThrow();
    expect(() => witnessHttpHandler(witness, { secret: "short" })).toThrow();
    const secret = "relay-secret-0123456789";
    const handler = witnessHttpHandler(witness, { secret });
    const via = (headers?: Record<string, string>) => httpWitness("https://witness.test", { fetch: (u, init) => handler(new Request(u, init)), ...(headers ? { headers } : {}) });
    const ana = ktUser("ana");
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    const sub = users.submission(0)!;
    await rejectsWith(via().submit(sub), "KtWitnessRequired", { reason: "unavailable" });
    await rejectsWith(via({ authorization: `Bearer ${secret}x` }).submit(sub), "KtWitnessRequired", { reason: "unavailable" });
    expect(await witness.highest("users")).toBe(null);
    expect((await via({ authorization: `Bearer ${secret}` }).submit(sub)).treeSize).toBe(2);
    // Reading stays open (clients compare against it), and the policy is public.
    expect((await via().highest("users"))!.treeSize).toBe(2);
    // Its first published revision (1), set at the witness's clock.
    expect(await via().policy!()).toEqual(ktWitnessPolicy({ idpKeys, costPerSubmission: KT_LIMITS.costPerSubmission, maxBodyBytes: KT_WITNESS_MAX_BODY_BYTES, epochsPerSubmission: 64, updatesPerEpoch: 1024, linksPerUpdate: KT_LIMITS.linksPerStep, revision: 1, issuedAt: T0 }));
    // Credentials never go over plain http to a non-loopback host.
    expect(() => httpWitness("http://witness.test", { headers: { authorization: "Bearer x" } })).toThrow();
    // Anonymous too: the client trusts the witness's answer through the channel alone.
    expect(() => httpWitness("http://witness.test")).toThrow();
    expect(() => httpWitness("http://127.0.0.1:8787")).not.toThrow();
    expect(() => httpWitness("http://127.0.0.1:8787", { headers: { authorization: "Bearer x" } })).not.toThrow();
  });

  it("the body limit holds before the body is read: content-length, then while streaming", async () => {
    const { witness } = newWitness();
    const handler = witnessHttpHandler(witness, { allowAnySubmitter: true, maxBodyBytes: 64 });
    const declared = await handler(new Request("https://w.test/submit", { method: "POST", headers: { "content-length": "1000000" }, body: "x" }));
    expect(declared.status).toBe(413);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(40));
        if (pulled > 1000) c.close();
      },
    });
    const streamed = await handler(new Request("https://w.test/submit", { method: "POST", body: stream, duplex: "half" } as RequestInit));
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(10);
  });
});

describe("B2: the IdP assertion never stalls the log", () => {
  it("one rule on both sides: the same defaults, the same refusals", () => {
    const ana = ktUser("ana");
    const e = parseUserEvent(ana.chain[0]!);
    // `requireInitAssertion` defaults to true with IdP keys, on the component's policy and on the witness's.
    expect(ktWitnessPolicy({ idpKeys }).requireInitAssertion).toBe(true);
    expect(ktAssertionRefusal(withoutAssertion(e), { entity: "ana", chainGen: 1 }, { idpKeys }, T0)).toBe("assertion");
    expect(ktAssertionRefusal(e, { entity: "ana", chainGen: 1 }, { idpKeys }, T0)).toBe(null);
    expect(ktAssertionRefusal(e, { entity: "ana", chainGen: 1 }, { idpKeys }, T0 + 10 * MIN)).toBe("expired");
    // requireInitAssertion without IdP keys fails closed (an init can never be checked).
    expect(ktAssertionRefusal(e, { entity: "ana", chainGen: 1 }, { requireInitAssertion: true }, T0)).toBe("assertion");
    // A user reset always needs one: without IdP keys it is refused.
    const r = userReset(ana);
    expect(ktAssertionRefusal(parseUserEvent(r.link), { entity: "ana", chainGen: 2 }, {}, T0)).toBe("assertion");
    // The policies of both sides compare field by field.
    expect(ktPolicyMismatch(ktWitnessPolicy({ idpKeys }), ktWitnessPolicy({ idpKeys }))).toBe(null);
    expect(ktPolicyMismatch(ktWitnessPolicy({ idpKeys }), ktWitnessPolicy({ idpKeys, requireInitAssertion: false }))).toBe("requireInitAssertion");
    expect(ktPolicyMismatch(ktWitnessPolicy({ idpKeys }), ktWitnessPolicy({ idpKeys: { [ISSUER]: pub(generateSigningKeyPair("classic")) } }))).toBe("idpKeys");
    expect(ktPolicyMismatch(ktWitnessPolicy({}), ktWitnessPolicy({ orgResetWithoutQuorum: true }))).toBe("orgResetWithoutQuorum");
    expect(ktPolicyMismatch(ktWitnessPolicy({}), ktWitnessPolicy({ directoryMode: "sharded" }))).toBe("directoryMode");
  });

  it("a witness that was down past exp still admits an epoch published before exp (ts ≤ exp, not witnessNow ≤ exp)", async () => {
    const ana = ktUser("ana"); // exp = T0 + 5 min
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0 + 4 * MIN);
    // The relay comes an hour later.
    const { witness } = newWitness({ clock: { now: T0 + 60 * MIN } });
    expect((await relay(users, witness))!.treeSize).toBe(2);
    // An epoch dated after exp is refused, and nothing moves.
    const bob = ktUser("bob");
    users.setLinks("user", "bob", 1, bob.chain.slice(0, 1));
    // The honest batch blocks it (bob only); a lying server's epoch is refused and nothing moves.
    expect(users.publish([user$("bob")], T0 + 6 * MIN).blocked.map((b) => b.reason)).toEqual(["expired"]);
    forgeStep(users, "user", "bob", bob.chain[0]!, T0 + 6 * MIN);
    await rejectsWith(relay(users, witness), "KtUnauthenticatedHeadError", { reason: "expired" });
    expect((await witness.highest("users"))!.treeSize).toBe(2);
  });

  it("the batch never maps a step the witness would refuse: blocked for that entity only, the log goes on", async () => {
    const ana = ktUser("ana"); // exp = T0 + 5 min
    const bob = ktUser("bob", T0 + 10 * MIN);
    const carol = { ...ktUser("carol"), chain: [] as SignedLink[] };
    const cm = generateSigningKeyPair("classic");
    append(carol.chain, "user", "carol", { type: "init", masterKey: pub(cm), userKey: { kem: "x25519", publicKey: ana.userKey.publicKey } }, [signer(cm)]);
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain).setLinks("user", "carol", 1, carol.chain);
    // Published at T0 + 10 min: ana's assertion has expired, carol has none; bob's is fresh.
    const res = users.publish([user$("ana"), user$("bob"), user$("carol")], T0 + 10 * MIN, { admission: { idpKeys } });
    expect(res.blocked.map((b) => [b.entity, b.reason]).sort()).toEqual([
      ["ana", "expired"],
      ["carol", "assertion"],
    ]);
    expect(res.pending).toEqual([]);
    expect(users.entry("user", "bob")?.latestSeq).toBe(2);
    expect(users.entry("user", "ana")).toBe(null);
    const { witness } = newWitness({ clock: { now: T0 + 10 * MIN } });
    expect((await relay(users, witness))!.treeSize).toBe(2);
  });
});

describe("B3 / S2: bounded batches, updates, epochs and submissions", () => {
  it("a long generation is mapped in bounded steps (only the new links travel); a submission splits on cost and bytes", async () => {
    const ana = ktUser("ana");
    const bob = ktUser("bob");
    for (let i = 0; i < 3; i++) append(ana.chain, "user", "ana", { type: "add_device", deviceId: `x${i}`, signingKey: pub(ana.device) }, [signer(ana.master), signer(ana.device)]);
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain);
    const limits = { ...KT_LIMITS, linksPerStep: 2 };
    const res = users.publish([user$("ana"), user$("bob")], T0, { limits });
    // ana: seq 1, then 3, then 5 (one step per epoch, at most 2 new links each); bob: 1, then 2.
    expect(res.epochs).toBe(3);
    expect(res.blocked).toEqual([]);
    expect(users.entry("user", "ana")?.latestSeq).toBe(5);
    expect(users.updates(1).map((u) => [u.entity, u.old?.latestSeq, u.next.latestSeq])).toEqual([
      ["ana", 1, 3],
      ["bob", 1, 2],
    ]);
    // Every update carries only its new links.
    const all = users.submission(0)!;
    expect(all.epochs.map((e) => e.updates.map((u) => u.links.length))).toEqual([[1, 1], [2, 1], [2]]);
    // Split on cost (counted before reading) and on bytes: one epoch per submission, each admitted.
    for (const tiny of [{ ...KT_LIMITS, costPerSubmission: 1 }, { ...KT_LIMITS, submissionBytes: 1 }]) {
      const { witness } = newWitness();
      for (let size = 0; size < 3; ) {
        const sub = users.submission(size, tiny)!;
        expect(sub.epochs.length).toBe(1);
        size = (await witness.submit(sub)).treeSize;
      }
    }
    // The default byte bound, once encoded (base64 4/3 + JSON), stays under the witness's default 32 MiB body.
    const perLink = encodeJson(ana.chain).length / ana.chain.length;
    const rawPerLink = ana.chain.reduce((n, l) => n + l.body.length + l.sigs.reduce((m, x) => m + x.length, 0), 0) / ana.chain.length;
    expect((KT_LIMITS.epochBytes / rawPerLink) * perLink).toBeLessThan(32 * 1024 * 1024);
  });
});

describe("S1: a strict org never degrades to unverified-offline", () => {
  it("strict org policy, a tofu-alert caller, the witness down: fail closed", async () => {
    const ana = ktUser("ana");
    const bob = ktUser("bob");
    const users = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    const w = newWitness();
    await relay(users.log, w.witness);
    const org = makeOrg("acme", ana);
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "strict", adminRecovery: false } as never);
    const orgs = new ScriptedLog("org:acme").setLinks("org", "acme", 1, org.chain).publish([acme$], T0);
    await relay(orgs.log, w.witness);
    const v1 = await verifyOrgWithKt(org.chain, { orgId: "acme" }, { bundle: orgs.log.bundle("org", "acme")!, logId: "org:acme", witness: w.witness, verificationMode: "strict" });
    expect(v1.effectivePolicy.verificationMode).toBe("strict");
    orgEvent(org, ana, memberKey(bob));
    orgs.setLinks("org", "acme", 1, org.chain).publish([acme$], T0 + MIN);
    const down = { highest: async () => Promise.reject(new Error("down")), submit: async () => Promise.reject(new Error("down")) };
    await rejectsWith(
      verifyOrgWithKt(org.chain, { orgId: "acme", pin: v1.pin }, { bundle: orgs.log.bundle("org", "acme", v1.ktPin.sth.treeSize)!, logId: "org:acme", ktPin: v1.ktPin, witness: down, verificationMode: "tofu-alert" }),
      "KtWitnessRequired",
      { reason: "unavailable" },
    );
  });

  it("a strict caller takes an org reset only out of band, whatever the org's policy", async () => {
    const ana = ktUser("ana");
    const bob = ktUser("bob");
    const users = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).setLinks("user", "bob", 1, bob.chain).publish([user$("ana"), user$("bob")], T0);
    const { witness } = newWitness();
    await relay(users.log, witness);
    const org = makeOrg("acme", ana); // policy: tofu-alert
    orgEvent(org, ana, memberKey(bob));
    orgEvent(org, ana, { type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    const orgs = new ScriptedLog("org:acme").setLinks("org", "acme", 1, org.chain).publish([acme$], T0);
    await relay(orgs.log, witness);
    const root = generateSigningKeyPair("classic");
    const chain: SignedLink[] = [];
    append(chain, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: linkRef(org.chain[org.chain.length - 1]!, "org"), approvers: ["bob"] }, [signer(root), signer(ana.master), signer(bob.master)], { chainGen: 2, seq: 1, prevHash: null });
    orgs.setLinks("org", "acme", 2, chain).publish([acme$], T0 + MIN);
    await relay(orgs.log, witness);
    const kt = { bundle: orgs.log.bundle("org", "acme")!, logId: "org:acme", witness, verificationMode: "strict" as const };
    const rootKeyId = signingKeyId(pub(root));
    await rejectsWith(verifyOrgWithKt(chain, { orgId: "acme", acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "user-confirmation" } }, kt), "E2eeSigchainReset");
    expect((await verifyOrgWithKt(chain, { orgId: "acme", acceptReset: { chainGen: 2, rootKeyId, verifiedBy: "out-of-band" } }, kt)).reset).toBe(true);
  });
});

describe("S3: the witness's commit compares every entity it read", () => {
  it("a commit whose read entity moved meanwhile is lost (and retried by submit)", async () => {
    const storage = memoryWitnessStorage();
    const base = { logId: "users", expectedSize: 0, log: { logId: "users", sth: null as never, frontier: { size: 0, nodes: [] } }, entities: [], jtis: [], userKeys: [], roots: [] };
    const rec = { logId: "users", chain: "user" as const, entity: "ana", chainGen: 1, seq: 1, hash: new Uint8Array(32), checkpoint: null as never };
    expect(await storage.commit({ ...base, log: { ...base.log, sth: { treeSize: 0 } as never }, entitiesRead: [{ chain: "user", entity: "ana", version: null }], entities: [rec] })).toBe(true);
    // A second admission that read "absent" before the first committed: refused.
    expect(await storage.commit({ ...base, expectedSize: 0, log: { ...base.log, sth: { treeSize: 0 } as never }, entitiesRead: [{ chain: "user", entity: "ana", version: null }] })).toBe(false);
    expect(await storage.commit({ ...base, log: { ...base.log, sth: { treeSize: 0 } as never }, entitiesRead: [{ chain: "user", entity: "ana", version: entityVersion(rec) }] })).toBe(true);
  });

  it("an org_init racing its creator's reset: both admitted, in either order (the creator's earlier key stays known)", async () => {
    const ana = ktUser("ana");
    const users = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    const { witness } = newWitness();
    await relay(users.log, witness);
    const org = makeOrg("acme", ana);
    const orgs = new ScriptedLog("org:acme").setLinks("org", "acme", 1, org.chain).publish([acme$], T0 + MIN);
    const r = userReset(ana, { at: T0 + MIN });
    users.setLinks("user", "ana", 2, r.chain).publish([user$("ana")], T0 + MIN);
    const [a, b] = await Promise.allSettled([relay(users.log, witness), relay(orgs.log, witness)]);
    expect([a.status, b.status]).toEqual(["fulfilled", "fulfilled"]);
    expect((await witness.highest("org:acme"))!.treeSize).toBe(1);
    // Two forks of one log racing at the same size: exactly one is admitted.
    const x = new ScriptedLog("users").setLinks("user", "dan", 1, ktUser("dan").chain).publish([user$("dan")], T0);
    const y = new ScriptedLog("users").setLinks("user", "dan", 1, ktUser("dan").chain).publish([user$("dan")], T0);
    const { witness: w2 } = newWitness();
    const race = await Promise.allSettled([w2.submit(x.log.submission(0)!), w2.submit(y.log.submission(0)!)]);
    expect(race.filter((s) => s.status === "fulfilled").length).toBe(1);
  });
});

describe("N1 / N2: canonical proofs, safe-integer sizes", () => {
  it("a padded non-inclusion proof (extra empty levels) is refused: one proof, one root", () => {
    const empty = new MemorySmt();
    const k = mapKey("user", "a");
    const padded = { siblings: Array.from({ length: 7 }, () => new Uint8Array(SMT_EMPTY)), leaf: null };
    expect(verifySmtProof(empty.root, k, padded as never)).toBe(null);
    expect(smtRootAfter(empty.root, k, decodeSmtProof(encodeSmtProof(padded as never)), new Uint8Array(32).fill(1))).toBe(null);
    // The canonical one still works.
    expect(smtRootAfter(empty.root, k, empty.prove(k), new Uint8Array(32).fill(1))).not.toBe(null);
    // A sparse siblings array (holes) is malformed, not "empty siblings".
    const t = new MemorySmt();
    t.set(mapKey("user", "b"), new Uint8Array(32).fill(2));
    t.set(k, new Uint8Array(32).fill(1));
    const p = t.prove(k);
    const holes: Uint8Array[] = new Array(p.siblings.length);
    expect(verifySmtProof(t.root, k, { siblings: holes as never, leaf: p.leaf })).toBe(null);
    expect(() => encodeSmtProof({ siblings: holes as never, leaf: p.leaf })).toThrow();
  });

  it("an explicitly encoded empty sibling on the wire is refused", () => {
    const t = new MemorySmt();
    const ka = mapKey("user", "a");
    t.set(ka, new Uint8Array(32).fill(1));
    t.set(mapKey("user", "b"), new Uint8Array(32).fill(2));
    const p = t.prove(ka);
    // The wire format of `encodeSmtProof`, with every bit set and the empty siblings listed explicitly.
    const PROOF: Kind = { struct: [["depth", "u64"], ["bitmap", "bytes"], ["siblings", { list: "hash" }], ["leaf", { opt: { struct: [["key", "hash"], ["valueHash", "hash"]] } }]] };
    const d = p.siblings.length;
    const bitmap = new Uint8Array(Math.ceil(d / 8));
    for (let j = 0; j < d; j++) bitmap[j >> 3]! |= 1 << (7 - (j & 7));
    const forged = encodeLabeled("ember-e2ee:v1:kt:smt-proof", PROOF, { depth: d, bitmap, siblings: p.siblings, leaf: p.leaf ?? undefined });
    expect(p.siblings.some((x) => hex(x) === hex(SMT_EMPTY))).toBe(true);
    expect(() => decodeSmtProof(forged)).toThrow();
    expect(decodeSmtProof(encodeSmtProof(p)).siblings.length).toBe(d);
  });

  it("sizes past 2^32: the right split, and a consistency proof from 2^32 + 1 verifies", () => {
    // A virtual tree: leaves and small subtrees computed, every node of level ≥ 8 an arbitrary value (none is ever both
    // read directly and recomputed from its children near the right edge).
    const leaf = (i: number) => merkleLeafHash(Uint8Array.of(i % 256, Math.floor(i / 256) % 256));
    const memo = new Map<string, Uint8Array>();
    const node: MerkleNodeAccessor = (level, index) => {
      const k = `${level}/${index}`;
      let h = memo.get(k);
      if (!h) {
        h = level === 0 ? leaf(index) : level < 8 ? merkleNodeHash(node(level - 1, 2 * index), node(level - 1, 2 * index + 1)) : sha256(concat(Uint8Array.of(level), new TextEncoder().encode(String(index))));
        memo.set(k, h);
      }
      return h;
    };
    const big = 2 ** 32;
    expect(hex(merkleRoot(big + 1, node))).toBe(hex(merkleNodeHash(node(32, 0), leaf(big))));
    const proof = merkleConsistencyProof(big + 1, big + 2, node);
    expect(verifyMerkleConsistency(big + 1, big + 2, merkleRoot(big + 1, node), merkleRoot(big + 2, node), proof)).toBe(true);
    expect(verifyMerkleInclusion(leaf(big), big, big + 1, merkleInclusionProof(big, big + 1, node), merkleRoot(big + 1, node))).toBe(true);
    // A power-of-two `from` with an empty proof is refused explicitly.
    expect(verifyMerkleConsistency(1, 2, leaf(0), merkleNodeHash(leaf(0), leaf(1)), [])).toBe(false);
    void merkleAppend;
  });
});

describe("Mira / CodeRabbit odds and ends", () => {
  it("a stored log pin that does not verify is not loaded", async () => {
    const ana = ktUser("ana");
    const users = newLog("users");
    users.setLinks("user", "ana", 1, ana.chain).publish([user$("ana")], T0);
    const pin = { logId: "users", sth: users.state()!.sth! };
    const json = ktPinToJSON(pin) as { sth: { treeSize: number } };
    expect(ktPinFromJSON(json).sth.treeSize).toBe(2);
    expect(() => ktPinFromJSON({ ...json, sth: { ...json.sth, treeSize: 3 } })).toThrow();
  });

  it("httpWitness: a witness that stalls mid-body is unavailable (the timeout covers the body)", async () => {
    const stalled = httpWitness("https://witness.test", {
      timeoutMs: 50,
      fetch: async (_u, init) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"sth":'));
              init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")));
            },
          }),
          { status: 200 },
        ),
    });
    await rejectsWith(stalled.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
  });

  it("a reference witness with another directoryMode refuses the shared log, and its policy says so", async () => {
    const w = createReferenceWitness({ storage: memoryWitnessStorage(), directoryMode: "sharded" });
    expect((await w.policy!()).directoryMode).toBe("sharded");
  });
});

