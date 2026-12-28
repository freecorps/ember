// Key Transparency phase 2 (#195): the witness's signed policy and its monotonic `revision`, cosigned STHs, a quorum
// of witnesses (`quorumWitness`), heads vouched for by cosignatures bundled with the proofs, and the ready-made gossip
// channel between clients. Runs in Node and in workerd (no Node API); the component's side (several witnesses relayed
// to, `kt.unblock`) is test/node/kt-phase2.test.ts, real Durable Objects test/workerd/kt.test.ts.
import { authorizeChannel, checkChannels } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, type SigningKeyPair } from "../src/crypto/index.ts";
import { ktSplitView } from "../src/errors.ts";
import { consistencyBetween, KT_LIMITS, KT_WITNESS_MAX_BODY_BYTES, ktUpdateBytes, ktWitnessPolicy, sthAt, submissionFrom } from "../src/kt/core.ts";
import { createKtGossip, ktGossipChannel, ktGossipChannelName, type KtGossipTransport } from "../src/kt/gossip.ts";
import { KT_COSIG_MAX_AGE_MS, ktPolicyHash, signKtPolicy, signSth, signWitnessCosig, verifyKtPolicy, verifyWitnessCosig, type SignedSth, type WitnessCosig } from "../src/kt/sth.ts";
import { verifyUserWithKt } from "../src/kt/verify.ts";
import { createReferenceWitness, encodeGossip, httpWitness, KT_COSIG_SERVE_MAX_MS, memoryWitnessStorage, quorumWitness, witnessHttpHandler, type KeyTransparencyWitness, type KtQuorumMember } from "../src/kt/witness.ts";
import { pub, signer } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";
import { idpKeys, ktUser, newLog, ScriptedLog, T0 } from "./kt-world.ts";

const ana$ = { chain: "user" as const, entity: "ana" };
const opts = (userId: string) => ({ userId, verificationMode: "tofu-alert" as const });

/** Ana in the shared directory log (one epoch), and the script to fork it. */
function directory() {
  const ana = ktUser("ana");
  const log = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).publish([ana$], T0);
  return { ana, log };
}

/** A witness with its own key (`witnessKey`) over its own storage, on a controllable clock. */
function keyedWitness(id: string, key: SigningKeyPair, clock: { now: number }, o: { cosigRefreshMs?: number } = {}) {
  const storage = memoryWitnessStorage();
  const witness = createReferenceWitness({ storage, now: () => clock.now, idpKeys, witnessId: id, witnessKey: signer(key), ...o });
  return { witness, storage };
}

/** A client of `handler` over a fake network; `tamper` rewrites the body the client receives (a proxy in the middle). */
function via(handler: (r: Request) => Promise<Response>, o: { key?: SigningKeyPair; id?: string; now?: () => number; tamper?: (b: Record<string, any>) => void } = {}) {
  return httpWitness("https://witness.test", {
    ...(o.key ? { witnessKey: pub(o.key) } : {}),
    ...(o.id ? { witnessId: o.id } : {}),
    ...(o.now ? { now: o.now } : {}),
    fetch: async (u, init) => {
      const res = await handler(new Request(u, init));
      if (!o.tamper) return res;
      const body = decodeJson(await res.text()) as Record<string, any>;
      o.tamper(body);
      return new Response(encodeJson(body), { status: res.status });
    },
  });
}

describe("the witness's policy: signed, and its revision only grows (#195)", () => {
  it("bumped when what it states changes, kept otherwise, never back: across restarts over its storage", async () => {
    const storage = memoryWitnessStorage();
    const clock = { now: T0 };
    const first = await createReferenceWitness({ storage, now: () => clock.now, idpKeys }).policy!();
    expect(first).toMatchObject({ revision: 1, issuedAt: T0 });
    clock.now += 1000;
    expect(await createReferenceWitness({ storage, now: () => clock.now, idpKeys }).policy!()).toMatchObject({ revision: 1, issuedAt: T0 });
    // Restarted with another policy (an issuer dropped), then back to the first: 2, then 3, never 1 again.
    expect(await createReferenceWitness({ storage, now: () => clock.now, idpKeys: {} }).policy!()).toMatchObject({ revision: 2, issuedAt: T0 + 1000 });
    clock.now += 1000;
    expect(await createReferenceWitness({ storage, now: () => clock.now, idpKeys }).policy!()).toMatchObject({ revision: 3, issuedAt: T0 + 2000 });
    // Who publishes it is part of it: a new key is a new revision.
    expect((await createReferenceWitness({ storage, now: () => clock.now, idpKeys, witnessKey: signer(generateSigningKeyPair("classic")) }).policy!()).revision).toBe(4);
    // The hash ignores the revision and its time (what the policy STATES).
    expect(ktPolicyHash({ ...first, revision: 9, issuedAt: 1 })).toBe(ktPolicyHash(first));
  });

  it("served signed; a client that pinned the key refuses an unsigned, altered (revision included) or foreign one", async () => {
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const h = witnessHttpHandler(keyedWitness("w1", wk, clock).witness, { allowAnySubmitter: true });
    const sp = await via(h, { key: wk, id: "w1" }).signedPolicy!();
    expect(sp.policy).toMatchObject({ revision: 1, maxBodyBytes: KT_WITNESS_MAX_BODY_BYTES });
    expect(verifyKtPolicy(sp, pub(wk), { witnessId: "w1" })).toBe(true);
    expect(verifyKtPolicy(sp, pub(wk), { witnessId: "w2" })).toBe(false);
    const refused = (tamper: (b: Record<string, any>) => void) => rejectsWith(via(h, { key: wk, tamper }).policy!(), "KtUnauthenticatedHeadError", { reason: "policy" });
    await refused((b) => (b.policy.requireInitAssertion = false));
    await refused((b) => (b.policy.idpKeyIds = {}));
    await refused((b) => (b.policy.maxBodyBytes = 64 * 1024 * 1024));
    await refused((b) => (b.policy.revision = 0));
    await refused((b) => delete b.sig);
    await refused((b) => (b.witnessId = "w2"));
    // The policy of another witness (another key), and an unsigned witness's, are no policy of the pinned one.
    await rejectsWith(via(witnessHttpHandler(keyedWitness("w1", generateSigningKeyPair("classic"), clock).witness, { allowAnySubmitter: true }), { key: wk }).policy!(), "KtUnauthenticatedHeadError", { reason: "policy" });
    await rejectsWith(via(witnessHttpHandler(createReferenceWitness({ storage: memoryWitnessStorage(), idpKeys }), { allowAnySubmitter: true }), { key: wk }).policy!(), "KtUnauthenticatedHeadError", { reason: "policy" });
    // Unpinned, an older witness (no revision) reads as revision 0.
    const old = httpWitness("https://old.test", { fetch: async () => new Response(encodeJson({ policy: { directoryMode: "replicated", requireInitAssertion: false, orgResetWithoutQuorum: false, idpKeyIds: {}, legacyUntil: null } })) });
    expect((await old.policy!()).revision).toBe(0);
  });
});

describe("cosigned STHs (#195)", () => {
  it("the witness cosigns what it admits (kept with the log's record) and what it serves, refreshed on read", async () => {
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const { witness, storage } = keyedWitness("w1", wk, clock);
    const { log } = directory();
    const r = await witness.submitCosigned!(log.log.submission(0)!);
    expect(verifyWitnessCosig(r.sth, r.cosig, pub(wk), { witnessId: "w1", now: clock.now, maxAgeMs: 1000 })).toBe(true);
    expect(storage.logs.get("users")!.cosig).toEqual(r.cosig);
    clock.now += 120_000;
    const client = via(witnessHttpHandler(witness, { allowAnySubmitter: true }), { key: wk, id: "w1", now: () => clock.now });
    const h = await client.highestCosigned!("users");
    expect(h!.cosig!.timestamp).toBe(clock.now);
    expect((await client.highest("users"))!.treeSize).toBe(2);
  });

  it("a forged, foreign, misplaced or stale cosignature is never the witness's word", async () => {
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const { witness } = keyedWitness("w1", wk, clock, { cosigRefreshMs: 24 * 60 * 60_000 });
    const { log } = directory();
    const { sth, cosig } = await witness.submitCosigned!(log.log.submission(0)!);
    const c = cosig!;
    const ok = (s: SignedSth, x: unknown, o: Parameters<typeof verifyWitnessCosig>[3] = {}) => verifyWitnessCosig(s, x, pub(wk), o);
    expect(ok(sth, c, { witnessId: "w1", now: clock.now })).toBe(true);
    expect(verifyWitnessCosig(sth, c, pub(generateSigningKeyPair("classic")))).toBe(false);
    expect(ok(sth, { ...c, sig: Uint8Array.from(c.sig, (b, i) => (i === 0 ? b ^ 1 : b)) })).toBe(false);
    expect(ok(sth, { ...c, timestamp: c.timestamp + 1 })).toBe(false);
    expect(ok(sth, { ...c, witnessId: "w2" })).toBe(false);
    expect(ok(sth, c, { witnessId: "w2" })).toBe(false);
    expect(ok({ ...sth, treeSize: sth.treeSize + 1 }, c)).toBe(false);
    expect(ok(sth, c, { now: clock.now + 11 * 60_000, maxAgeMs: 10 * 60_000 })).toBe(false);
    expect(ok(sth, c, { now: clock.now - 6 * 60_000 })).toBe(false);
    // Domain separation: the log's own STH signature is no cosignature, even under the log's key.
    expect(verifyWitnessCosig(sth, { witnessId: "w1", key: sth.logKey, timestamp: sth.timestamp, sig: sth.sig }, sth.logKey)).toBe(false);
    // Over HTTP, a pinned client: altered, stripped or stale cosignatures are refused.
    const h = witnessHttpHandler(witness, { allowAnySubmitter: true });
    const cosigRefused = (p: Promise<unknown>) => rejectsWith(p, "KtUnauthenticatedHeadError", { reason: "cosig" });
    await cosigRefused(via(h, { key: wk, now: () => clock.now, tamper: (b) => (b.cosig.sig[3] ^= 1) }).highest("users"));
    await cosigRefused(via(h, { key: wk, now: () => clock.now, tamper: (b) => delete b.cosig }).highest("users"));
    await cosigRefused(via(h, { key: wk, now: () => clock.now + 11 * 60_000 }).highest("users"));
    await cosigRefused(via(h, { key: generateSigningKeyPair("classic"), now: () => clock.now }).highest("users"));
    // A witness without a key cannot answer for a pinned one.
    const plain = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => clock.now, idpKeys });
    await plain.submit(log.log.submission(0)!);
    await cosigRefused(via(witnessHttpHandler(plain, { allowAnySubmitter: true }), { key: wk, now: () => clock.now }).highest("users"));
    // Unpinned, it reads as before.
    expect((await via(witnessHttpHandler(plain, { allowAnySubmitter: true })).highestCosigned!("users"))!.cosig).toBe(null);
  });
});

/** Three witnesses with their own keys; `down` makes one unreachable. */
function trio() {
  const clock = { now: T0 };
  const keys = [generateSigningKeyPair("classic"), generateSigningKeyPair("classic"), generateSigningKeyPair("classic")];
  const down = new Set<string>();
  const raw = keys.map((k, i) => keyedWitness(`w${i + 1}`, k, clock).witness);
  const gate = <T>(id: string, f: () => Promise<T>) => (down.has(id) ? Promise.reject(new Error("down")) : f());
  const members: KtQuorumMember[] = raw.map((w, i) => {
    const id = `w${i + 1}`;
    const client: KeyTransparencyWitness = {
      highest: (l) => gate(id, () => w.highest(l)),
      highestCosigned: (l) => gate(id, () => w.highestCosigned!(l)),
      submit: (s) => gate(id, () => w.submit(s)),
      // A pinned member counts toward a quorum's `submit` only with its cosignature of the head.
      submitCosigned: (s) => gate(id, () => w.submitCosigned!(s)),
    };
    return { id, witness: client, key: pub(keys[i]!) };
  });
  return { clock, keys, raw, members, down };
}

describe("quorumWitness: k of n witnesses (#195)", () => {
  it("2 of 3: one down still verifies; two down fail closed in strict", async () => {
    const { ana, log } = directory();
    const t = trio();
    const q = quorumWitness(t.members, { threshold: 2, now: () => t.clock.now });
    expect((await q.submit(log.log.submission(0)!)).treeSize).toBe(2);
    const verify = (mode: "strict" | "tofu-alert") => verifyUserWithKt(ana.chain, opts("ana"), { bundle: log.log.bundle("user", "ana")!, logId: "users", witness: q, verificationMode: mode });
    expect((await verify("strict")).ktStatus).toBe("verified");
    t.down.add("w3");
    expect((await verify("strict")).ktStatus).toBe("verified");
    t.down.add("w2");
    await rejectsWith(q.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
    await rejectsWith(verify("strict"), "KtWitnessRequired", { reason: "unavailable" });
    // A member whose cosignature does not verify (another key pinned) is not counted either.
    t.down.clear();
    const wrong = quorumWitness([{ ...t.members[0]!, key: pub(generateSigningKeyPair("classic")) }, t.members[1]!], { threshold: 2, now: () => t.clock.now });
    // Too few left: the refusal to authenticate is reported as such (never an outage).
    await rejectsWith(wrong.highest("users"), "KtUnauthenticatedHeadError", { reason: "cosig" });
    // Enough without it: the quorum still answers.
    expect((await quorumWitness([{ ...t.members[0]!, key: pub(generateSigningKeyPair("classic")) }, t.members[1]!, t.members[2]!], { threshold: 2, now: () => t.clock.now }).highest("users"))!.treeSize).toBe(2);
  });

  it("one equivocating witness is a split view at once, whatever the threshold", async () => {
    const { log } = directory();
    const fork = log.fork();
    const bob = ktUser("bob");
    const mallory = ktUser("mallory");
    log.setLinks("user", "bob", 1, bob.chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    fork.setLinks("user", "mallory", 1, mallory.chain).publish([{ chain: "user", entity: "mallory" }], T0 + 1000);
    const t = trio();
    t.clock.now = T0 + 1000;
    for (const w of t.raw.slice(0, 2)) await w.submit(log.log.submission(0)!);
    await t.raw[2]!.submit(fork.log.submission(0)!);
    // Two honest witnesses would meet the threshold: the third's other STH at the same size still stops it.
    await rejectsWith(quorumWitness(t.members, { threshold: 2, now: () => t.clock.now }).highest("users"), "KtSplitViewDetected", { reason: "equivocation" });
    // A size the others' heads are not a prefix of (the proof the lying log serves does not join them).
    fork.setLinks("user", "eve", 1, ktUser("eve").chain).publish([{ chain: "user", entity: "eve" }], T0 + 2000);
    const t2 = trio();
    t2.clock.now = T0 + 2000;
    for (const w of t2.raw.slice(0, 2)) await w.submit(log.log.submission(0)!);
    await t2.raw[2]!.submit(fork.log.submission(0)!);
    const getConsistency = async (_l: string, from: number, to: number) => consistencyBetween(fork.log, from, to);
    await rejectsWith(quorumWitness(t2.members, { threshold: 2, getConsistency, now: () => t2.clock.now }).highest("users"), "KtSplitViewDetected", { reason: "consistency" });
    // A witness that reports a split view itself stops the quorum too.
    const loud: KtQuorumMember = { id: "w9", witness: { highest: () => rejectsWithSplit(), submit: () => rejectsWithSplit() } };
    await rejectsWith(quorumWitness([...t.members.slice(0, 2), loud], { threshold: 2, now: () => t.clock.now }).highest("users"), "KtSplitViewDetected");
  });

  it("honest witnesses one epoch apart: reconciled by the log's consistency proof, never by trust", async () => {
    const { log } = directory();
    const t = trio();
    await t.raw[2]!.submit(log.log.submission(0)!);
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    t.clock.now = T0 + 1000;
    for (const w of t.raw.slice(0, 2)) await w.submit(log.log.submission(0)!);
    const getConsistency = async (_l: string, from: number, to: number) => consistencyBetween(log.log, from, to);
    // 2 of 3 at size 4: that head.
    expect((await quorumWitness(t.members, { threshold: 2, now: () => t.clock.now }).highest("users"))!.treeSize).toBe(4);
    // 3 of 3: the lagging witness's head (size 2), which the two ahead vouch for through the proof.
    expect((await quorumWitness(t.members, { threshold: 3, getConsistency, now: () => t.clock.now }).highest("users"))!.treeSize).toBe(2);
    // Without a proof, heads of different sizes never count together.
    await rejectsWith(quorumWitness(t.members, { threshold: 3, now: () => t.clock.now }).highest("users"), "KtWitnessRequired", { reason: "stale" });
  });
});

async function rejectsWithSplit(): Promise<never> {
  throw ktSplitView("equivocation");
}

describe("heads vouched for by cosignatures bundled with the proofs (#195)", () => {
  it("pinned cosigners: verified without reaching a witness; too few, too old or forged: not vouched for", async () => {
    const { ana, log } = directory();
    const t = trio();
    const cosigs: WitnessCosig[] = [];
    for (const w of t.raw) cosigs.push((await w.submitCosigned!(log.log.submission(0)!)).cosig!);
    const cosigners = t.keys.map((k, i) => ({ id: `w${i + 1}`, key: pub(k) }));
    const bundle = { ...log.log.bundle("user", "ana")!, cosigs: cosigs.slice(0, 2) };
    const verify = (b: typeof bundle, extra: Record<string, unknown> = {}) => verifyUserWithKt(ana.chain, opts("ana"), { bundle: b, logId: "users", verificationMode: "strict", cosigners, cosigThreshold: 2, now: t.clock.now, ...extra });
    expect((await verify(bundle)).ktStatus).toBe("verified");
    await rejectsWith(verify({ ...bundle, cosigs: cosigs.slice(0, 1) }), "KtWitnessRequired", { reason: "unavailable" });
    await rejectsWith(verify(bundle, { now: t.clock.now + 11 * 60_000 }), "KtWitnessRequired", { reason: "unavailable" });
    const forged = signWitnessCosig(bundle.sth, { witnessId: "w2", key: signer(generateSigningKeyPair("classic")), timestamp: t.clock.now });
    await rejectsWith(verify({ ...bundle, cosigs: [cosigs[0]!, forged] }), "KtWitnessRequired", { reason: "unavailable" });
    // The same witness twice counts once.
    await rejectsWith(verify({ ...bundle, cosigs: [cosigs[0]!, cosigs[0]!] }), "KtWitnessRequired", { reason: "unavailable" });
    // `strict` takes pinned cosigners in place of a witness; without either it needs one.
    await rejectsWith(verifyUserWithKt(ana.chain, opts("ana"), { bundle, logId: "users", verificationMode: "strict" }), "KtWitnessRequired", { reason: "none" });
    // A threshold above the pinned cosigners is not vouched for (the fail-closed path), never a bad input; one below 1
    // (or not an integer) is.
    await rejectsWith(verify(bundle, { cosigThreshold: 4 }), "KtWitnessRequired", { reason: "unavailable" });
    await rejectsWith(verify({ ...bundle, cosigs }, { cosigThreshold: 4 }), "KtWitnessRequired", { reason: "unavailable" });
    expect((await verify({ ...bundle, cosigs }, { cosigThreshold: 3 })).ktStatus).toBe("verified");
    const witness = t.raw[0]!;
    expect((await verify(bundle, { cosigThreshold: 4, witness })).ktStatus).toBe("verified");
    await rejectsWith(verify(bundle, { cosigThreshold: 0 }), "E2eeInvalidInput");
    await rejectsWith(verify(bundle, { cosigThreshold: 1.5 }), "E2eeInvalidInput");
  });
});

/** A fake `ephemeral` hub: every channel member receives the others' messages. */
function hub(): KtGossipTransport {
  const rooms = new Map<string, Set<{ id: string; fn: ((m: { data: unknown; from: string; user: string | null }) => void) | null }>>();
  let n = 0;
  return {
    channel(name) {
      const room = rooms.get(name) ?? new Set();
      rooms.set(name, room);
      const me = { id: `c${n++}`, fn: null as ((m: { data: unknown; from: string; user: string | null }) => void) | null };
      room.add(me);
      return {
        publish(data) {
          for (const m of room) if (m !== me) m.fn?.({ data, from: me.id, user: null });
          return true;
        },
        subscribe(fn) {
          me.fn = fn;
          return () => void (me.fn = null);
        },
        self: () => me.id,
        leave: () => void room.delete(me),
      };
    },
  };
}

describe("the gossip channel (#195)", () => {
  it("ktGossipChannel: signed-in members, a log id as the parameter, strings only", () => {
    const def = ktGossipChannel();
    expect(() => checkChannels({ "e2ee-kt:*": def })).not.toThrow();
    const req = (param: string) => ({ name: ktGossipChannelName(param), param, shard: "org:acme" });
    expect(authorizeChannel(def, null, req("org:acme"))).toBe(false);
    expect(authorizeChannel(def, { subject: "ana" } as never, req("org:acme"))).toBe(true);
    expect(authorizeChannel(def, { subject: "ana" } as never, req("users"))).toBe(true);
    expect(authorizeChannel(def, { subject: "ana" } as never, req("nope"))).toBe(false);
    const own = ktGossipChannel({ authorize: (id) => id?.subject === "bob" });
    expect(authorizeChannel(own, { subject: "ana" } as never, req("users"))).toBe(false);
    expect(authorizeChannel(own, { subject: "bob" } as never, req("nope"))).toBe(false);
    expect(() => ktGossipChannel({ maxPayloadBytes: 10 })).toThrow();
  });

  it("two peers shown two views of one log find out (split view); consistent peers learn of a newer head", async () => {
    const { log } = directory();
    const fork = log.fork();
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    fork.setLinks("user", "mallory", 1, ktUser("mallory").chain).publish([{ chain: "user", entity: "mallory" }], T0 + 1000);
    const net = hub();
    const seen: { who: string; reason: unknown }[] = [];
    const peer = (who: string, sth: () => SignedSth | null, l: ScriptedLog, newer: SignedSth[] = []) =>
      createKtGossip(net, {
        logId: "users",
        minBroadcastIntervalMs: 0,
        getSth: sth,
        getConsistency: async (from, to) => consistencyBetween(l.log, from, to),
        onSplitView: (e) => seen.push({ who, reason: (e as { data?: { reason?: string } }).data?.reason }),
        onNewerSth: (s) => newer.push(s),
      });
    const ana = peer("ana", () => log.log.state()!.sth, log);
    const mal = peer("mallory", () => fork.log.state()!.sth, fork);
    await mal.announce();
    await ana.announce();
    await Promise.all([ana.settled(), mal.settled()]);
    expect(seen).toEqual(expect.arrayContaining([{ who: "ana", reason: "equivocation" }, { who: "mallory", reason: "equivocation" }]));
    expect(seen.every((x) => x.reason === "equivocation")).toBe(true);
    const splits = seen.length;
    ana.stop();
    mal.stop();
    // Behind by one epoch on the same log: no alarm, the one behind learns there is a newer head.
    const net2 = hub();
    const newer: SignedSth[] = [];
    const sthAt1 = sthAt(log.log, "users", 2);
    const old = createKtGossip(net2, {
      logId: "users",
      minBroadcastIntervalMs: 0,
      getSth: () => sthAt1,
      getConsistency: async (from, to) => consistencyBetween(log.log, from, to),
      onSplitView: (e) => seen.push({ who: "old", reason: e }),
      onNewerSth: (s) => newer.push(s),
    });
    const cur = createKtGossip(net2, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => log.log.state()!.sth, getConsistency: async (f, to) => consistencyBetween(log.log, f, to), onSplitView: (e) => seen.push({ who: "cur", reason: e }) });
    await cur.announce();
    await old.settled();
    // (once for the announcement on joining, once for the explicit one)
    expect(newer.length).toBeGreaterThan(0);
    expect(new Set(newer.map((s) => s.treeSize))).toEqual(new Set([4]));
    expect(seen).toHaveLength(splits);
    // Garbage and another log's STH are dropped.
    net2.channel(ktGossipChannelName("users"), {}).publish("{not json");
    await old.settled();
    expect(seen).toHaveLength(splits);
    old.stop();
    cur.stop();
  });

  it("concurrent announce() calls send once while the head is being read: the throttle holds (#208 review)", async () => {
    const { log } = directory();
    const net = hub();
    let sent = 0;
    const counting: KtGossipTransport = {
      channel(name, o) {
        const ch = net.channel(name, o);
        return { ...ch, publish: (d) => (sent++, ch.publish(d)) };
      },
    };
    const reads: (() => void)[] = [];
    const g = createKtGossip(counting, {
      logId: "users",
      minBroadcastIntervalMs: 60_000,
      // The client's head is read asynchronously (its storage): each read waits until released.
      getSth: () => new Promise<SignedSth>((ok) => reads.push(() => ok(log.log.state()!.sth!))),
      getConsistency: async (from, to) => consistencyBetween(log.log, from, to),
      onSplitView: () => undefined,
    });
    // The announcement on joining is still reading the head: two more meanwhile.
    const more = [g.announce(), g.announce()];
    while (reads.length > 0) reads.shift()!();
    await Promise.all(more);
    await new Promise((r) => setTimeout(r, 0));
    while (reads.length > 0) reads.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toBe(1);
    // The interval passed: the next one goes out (at its end: a trailing one is already scheduled, never two).
    await g.announce();
    expect(sent).toBe(1);
    g.stop();
  });
});

describe("the review of PR #208, second round", () => {
  it("verifyKtPolicy / verifyWitnessCosig: a malformed key is false, never a TypeError", async () => {
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const { witness } = keyedWitness("w1", wk, clock);
    const sp = await witness.signedPolicy!();
    expect(verifyKtPolicy(sp, pub(wk), { witnessId: "w1" })).toBe(true);
    const bad = { suite: "classic" } as never;
    expect(verifyKtPolicy(sp, bad)).toBe(false);
    expect(verifyKtPolicy({ ...sp, witnessKey: bad }, pub(wk))).toBe(false);
    expect(verifyKtPolicy({ ...sp, witnessKey: { suite: "nope", publicKey: new Uint8Array(32) } as never }, pub(wk))).toBe(false);
    const own = signKtPolicy(sp.policy, { witnessId: "w1", key: signer(wk) });
    expect(verifyKtPolicy(own, { suite: "classic", publicKey: "x" } as never)).toBe(false);
    const { log } = directory();
    const { sth, cosig } = await witness.submitCosigned!(log.log.submission(0)!);
    expect(verifyWitnessCosig(sth, cosig, bad)).toBe(false);
    expect(verifyWitnessCosig(sth, cosig, null as never)).toBe(false);
  });

  it("a stored cosignature is reused only under the witness's current id: a new witnessId signs a new one", async () => {
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const storage = memoryWitnessStorage();
    const mk = (witnessId: string) => createReferenceWitness({ storage, now: () => clock.now, idpKeys, witnessId, witnessKey: signer(wk), cosigRefreshMs: 24 * 60 * 60_000 });
    const { log } = directory();
    expect((await mk("w1").submitCosigned!(log.log.submission(0)!)).cosig!.witnessId).toBe("w1");
    const h = await mk("w2").highestCosigned!("users");
    expect(h!.cosig!.witnessId).toBe("w2");
    expect(verifyWitnessCosig(h!.sth, h!.cosig, pub(wk), { witnessId: "w2" })).toBe(true);
  });

  it("quorumWitness refuses two members pinned to one key, whatever their ids", () => {
    const t = trio();
    const twin: KtQuorumMember = { ...t.members[1]!, key: t.members[0]!.key! };
    expect(() => quorumWitness([t.members[0]!, twin], { threshold: 2 })).toThrow();
    expect(() => quorumWitness([t.members[0]!, { ...t.members[1]!, id: "w1" }], { threshold: 2 })).toThrow();
    expect(() => quorumWitness([t.members[0]!, { ...t.members[1]!, key: { suite: "classic" } as never }], { threshold: 2 })).toThrow();
    expect(() => quorumWitness(t.members, { threshold: 3 })).not.toThrow();
  });

  it("quorumWitness.highest: heads that conflict are a split view even when too few answered", async () => {
    const { log } = directory();
    const fork = log.fork();
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    fork.setLinks("user", "mallory", 1, ktUser("mallory").chain).publish([{ chain: "user", entity: "mallory" }], T0 + 1000);
    const t = trio();
    t.clock.now = T0 + 1000;
    await t.raw[0]!.submit(log.log.submission(0)!);
    await t.raw[1]!.submit(fork.log.submission(0)!);
    t.down.add("w3");
    // 2 answers of 3 needed: they disagree at one size, which is what is reported (not "unavailable").
    await rejectsWith(quorumWitness(t.members, { threshold: 3, now: () => t.clock.now }).highest("users"), "KtSplitViewDetected", { reason: "equivocation" });
    // Across sizes too: a proof that does not join the two heads, with too few answers.
    fork.setLinks("user", "eve", 1, ktUser("eve").chain).publish([{ chain: "user", entity: "eve" }], T0 + 2000);
    const t2 = trio();
    t2.clock.now = T0 + 2000;
    await t2.raw[0]!.submit(log.log.submission(0)!);
    await t2.raw[2]!.submit(fork.log.submission(0)!);
    t2.down.add("w2");
    const getConsistency = async (_l: string, from: number, to: number) => consistencyBetween(fork.log, from, to);
    await rejectsWith(quorumWitness(t2.members, { threshold: 3, getConsistency, now: () => t2.clock.now }).highest("users"), "KtSplitViewDetected", { reason: "consistency" });
    // Heads that agree, too few: unavailable.
    const t3 = trio();
    t3.clock.now = T0 + 2000;
    await t3.raw[0]!.submit(log.log.submission(0)!);
    t3.down.add("w2");
    t3.down.add("w3");
    await rejectsWith(quorumWitness(t3.members, { threshold: 2, now: () => t3.clock.now }).highest("users"), "KtWitnessRequired", { reason: "unavailable" });
  });

  it("quorumWitness.highest joins any pair of sizes, transitively: 2→4 and 2→6 proven, 4→6 unavailable → the size-2 head", async () => {
    const { log } = directory();
    const t = trio();
    await t.raw[0]!.submit(log.log.submission(0)!);
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    t.clock.now = T0 + 1000;
    await t.raw[1]!.submit(log.log.submission(0)!);
    log.setLinks("user", "carol", 1, ktUser("carol").chain).publish([{ chain: "user", entity: "carol" }], T0 + 2000);
    t.clock.now = T0 + 2000;
    await t.raw[2]!.submit(log.log.submission(0)!);
    expect((await Promise.all(t.raw.map((w) => w.highest("users")))).map((s) => s!.treeSize)).toEqual([2, 4, 6]);
    const asked: string[] = [];
    const getConsistency = async (_l: string, from: number, to: number) => {
      asked.push(`${from}->${to}`);
      if (from === 4 && to === 6) throw new Error("unavailable");
      return consistencyBetween(log.log, from, to);
    };
    expect((await quorumWitness(t.members, { threshold: 3, getConsistency, now: () => t.clock.now }).highest("users"))!.treeSize).toBe(2);
    expect(asked).toEqual(expect.arrayContaining(["4->6", "2->4", "2->6"]));
    // 2 of 3: still size 2 (size 4 has its own witness only: 4→6 is not proven), the highest two vouch for.
    expect((await quorumWitness(t.members, { threshold: 2, getConsistency, now: () => t.clock.now }).highest("users"))!.treeSize).toBe(2);
    // A proof of one pair that does not verify is a split view at once.
    const lying = async (l: string, from: number, to: number) => (from === 2 && to === 4 ? consistencyBetween(log.log, 2, 6) : getConsistency(l, from, to));
    await rejectsWith(quorumWitness(t.members, { threshold: 3, getConsistency: lying, now: () => t.clock.now }).highest("users"), "KtSplitViewDetected", { reason: "consistency" });
  });

  it("quorumWitness.submit counts a pinned member only through its verified cosignature of that head", async () => {
    const { log } = directory();
    const t = trio();
    const sub = log.log.submission(0)!;
    // w3 answers without `submitCosigned` (its plain `submit` admits): not counted.
    const noCosig: KtQuorumMember = { ...t.members[2]!, witness: { highest: t.members[2]!.witness.highest, submit: t.members[2]!.witness.submit } };
    await rejectsWith(quorumWitness([t.members[0]!, t.members[1]!, noCosig], { threshold: 3, now: () => t.clock.now }).submit(sub), "KtWitnessRequired", { reason: "unavailable" });
    // A cosignature by another key, or under another id: not counted.
    const other = generateSigningKeyPair("classic");
    const forged = (id: string, key: SigningKeyPair): KtQuorumMember => ({
      id: "w9",
      key: t.members[2]!.key!,
      witness: {
        highest: t.members[2]!.witness.highest,
        submit: t.members[2]!.witness.submit,
        submitCosigned: async (s) => {
          const sth = await t.raw[2]!.submit(s);
          return { sth, cosig: signWitnessCosig(sth, { witnessId: id, key: signer(key), timestamp: t.clock.now }) };
        },
      },
    });
    await rejectsWith(quorumWitness([t.members[0]!, t.members[1]!, forged("w9", other)], { threshold: 3, now: () => t.clock.now }).submit(sub), "KtWitnessRequired", { reason: "unavailable" });
    await rejectsWith(quorumWitness([t.members[0]!, t.members[1]!, forged("w3", t.keys[2]!)], { threshold: 3, now: () => t.clock.now }).submit(sub), "KtWitnessRequired", { reason: "unavailable" });
    // Genuine cosignatures from all three: admitted.
    expect((await quorumWitness(t.members, { threshold: 3, now: () => t.clock.now }).submit(sub)).treeSize).toBe(2);
    // An unpinned member still counts through its plain `submit`.
    const plain = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => t.clock.now, idpKeys });
    expect((await quorumWitness([t.members[0]!, { id: "p1", witness: plain }], { threshold: 2, now: () => t.clock.now }).submit(sub)).treeSize).toBe(2);
  });

  it("gossip: another log key is a split view even when the server refuses the consistency proof", async () => {
    const { log } = directory();
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    const other = newLog("users", generateSigningKeyPair("classic"));
    other.setLinks("user", "ana", 1, ktUser("ana").chain).publish([ana$], T0);
    const net = hub();
    const seen: unknown[] = [];
    const newer: SignedSth[] = [];
    const refuse = async () => {
      throw new Error("no proof");
    };
    const mine = createKtGossip(net, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => log.log.state()!.sth, getConsistency: refuse, onSplitView: (e) => seen.push((e as { data?: { reason?: string } }).data?.reason), onNewerSth: (s) => newer.push(s) });
    const theirs = createKtGossip(net, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => other.state()!.sth, getConsistency: refuse, onSplitView: () => undefined });
    await theirs.announce();
    await mine.settled();
    expect(seen).toContain("log-key");
    expect(newer).toEqual([]);
    // The same key, a proof refused: inconclusive (no alarm).
    const seen2: unknown[] = [];
    const net2 = hub();
    const a = createKtGossip(net2, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => log.log.state()!.sth, getConsistency: refuse, onSplitView: (e) => seen2.push(e) });
    const b = createKtGossip(net2, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => sthAt(log.log, "users", 2), getConsistency: refuse, onSplitView: (e) => seen2.push(e) });
    await b.announce();
    await a.announce();
    await Promise.all([a.settled(), b.settled()]);
    expect(seen2).toEqual([]);
    for (const g of [mine, theirs, a, b]) g.stop();
  });

  it("gossip: nothing is published, and no callback runs, once stop() ran during an await", async () => {
    const { log } = directory();
    const fork = log.fork();
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    fork.setLinks("user", "mallory", 1, ktUser("mallory").chain).publish([{ chain: "user", entity: "mallory" }], T0 + 1000);
    const net = hub();
    let sent = 0;
    const counting: KtGossipTransport = {
      channel(name, o) {
        const ch = net.channel(name, o);
        return { ...ch, publish: (d) => (sent++, ch.publish(d)) };
      },
    };
    // The head is read asynchronously: released by hand.
    const reads: (() => void)[] = [];
    const calls: string[] = [];
    const g = createKtGossip(counting, {
      logId: "users",
      minBroadcastIntervalMs: 0,
      getSth: () => new Promise<SignedSth>((ok) => reads.push(() => ok(log.log.state()!.sth!))),
      getConsistency: async (from, to) => consistencyBetween(log.log, from, to),
      onSplitView: () => calls.push("split"),
      onNewerSth: () => calls.push("newer"),
    });
    // A peer's conflicting head arrives while the joining announcement is reading the head.
    const peer = createKtGossip(net, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => fork.log.state()!.sth, getConsistency: async (f, to) => consistencyBetween(fork.log, f, to), onSplitView: () => undefined });
    await peer.announce();
    await new Promise((r) => setTimeout(r, 0));
    g.stop();
    while (reads.length > 0) reads.shift()!();
    await g.settled();
    await new Promise((r) => setTimeout(r, 0));
    while (reads.length > 0) reads.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toBe(0);
    expect(calls).toEqual([]);
    peer.stop();
    // A consistency proof that resolves after stop(): no callback either.
    const net2 = hub();
    let release = null as (() => void) | null;
    const calls2: string[] = [];
    const h = createKtGossip(net2, {
      logId: "users",
      minBroadcastIntervalMs: 0,
      getSth: () => sthAt(log.log, "users", 2),
      getConsistency: (from, to) => new Promise((ok) => (release = () => ok(consistencyBetween(log.log, from, to)))),
      onSplitView: () => calls2.push("split"),
      onNewerSth: () => calls2.push("newer"),
    });
    const ahead = createKtGossip(net2, { logId: "users", minBroadcastIntervalMs: 0, getSth: () => log.log.state()!.sth, getConsistency: async (f, to) => consistencyBetween(log.log, f, to), onSplitView: () => undefined });
    await ahead.announce();
    for (let i = 0; i < 5 && release === null; i++) await new Promise((r) => setTimeout(r, 0));
    expect(release).not.toBeNull();
    h.stop();
    release!();
    await h.settled();
    expect(calls2).toEqual([]);
    ahead.stop();
  });
});

describe("the review of PR #208, third round (unit)", () => {
  it("quorumWitness bounds per-member waits with timeoutMs without missing a slower conflicting head", async () => {
    const { log } = directory();
    const fork = log.fork();
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    fork.setLinks("user", "mallory", 1, ktUser("mallory").chain).publish([{ chain: "user", entity: "mallory" }], T0 + 1000);
    const t = trio();
    t.clock.now = T0 + 1000;
    const sub = log.log.submission(0)!;
    // Hanging third member never settles: highest and submit finish after timeoutMs instead of hanging.
    const hanging: KtQuorumMember = {
      id: "w3",
      key: t.members[2]!.key!,
      witness: {
        highest: () => new Promise(() => undefined),
        highestCosigned: () => new Promise(() => undefined),
        submit: () => new Promise(() => undefined),
        submitCosigned: () => new Promise(() => undefined),
      },
    };
    const qHang = quorumWitness([t.members[0]!, t.members[1]!, hanging], { threshold: 2, now: () => t.clock.now, timeoutMs: 40 });
    expect((await qHang.submit(sub)).treeSize).toBe(4);
    expect((await qHang.highest("users"))!.treeSize).toBe(4);
    // Do NOT short-circuit when threshold answers arrive: a slower conflicting member settling before timeoutMs still triggers KtSplitViewDetected.
    await t.raw[2]!.submit(fork.log.submission(0)!);
    const slowConflict: KtQuorumMember = {
      id: "w3",
      key: t.members[2]!.key!,
      witness: {
        highest: (id) => new Promise((ok) => setTimeout(() => ok(t.raw[2]!.highest(id)), 20)),
        highestCosigned: (id) => new Promise((ok) => setTimeout(() => ok(t.raw[2]!.highestCosigned!(id)), 20)),
        submit: (s) => t.raw[2]!.submit(s),
        submitCosigned: (s) => t.raw[2]!.submitCosigned!(s),
      },
    };
    const qConflict = quorumWitness([t.members[0]!, t.members[1]!, slowConflict], { threshold: 2, now: () => t.clock.now, timeoutMs: 250 });
    await rejectsWith(qConflict.highest("users"), "KtSplitViewDetected", { reason: "equivocation" });
    // Invalid timeoutMs rejected.
    expect(() => quorumWitness(t.members, { threshold: 2, timeoutMs: 0 })).toThrow();
    expect(() => quorumWitness(t.members, { threshold: 2, timeoutMs: -5 })).toThrow();
    expect(() => quorumWitness(t.members, { threshold: 2, timeoutMs: 1.5 })).toThrow();
  });

  it("createReferenceWitness caps cosigRefreshMs at KT_COSIG_SERVE_MAX_MS (half the client max age): what it serves keeps half its life", async () => {
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const { witness } = keyedWitness("w1", wk, clock, { cosigRefreshMs: 24 * 60 * 60_000 });
    const { log } = directory();
    const first = await witness.submitCosigned!(log.log.submission(0)!);
    expect(first.cosig!.timestamp).toBe(T0);
    // Just before KT_COSIG_SERVE_MAX_MS: the cached cosignature is reused.
    expect(KT_COSIG_SERVE_MAX_MS).toBe(KT_COSIG_MAX_AGE_MS / 2);
    clock.now = T0 + KT_COSIG_SERVE_MAX_MS - 1;
    expect((await witness.highestCosigned!("users"))!.cosig!.timestamp).toBe(T0);
    // At KT_COSIG_SERVE_MAX_MS: a fresh one, never one with less than half its life left.
    clock.now = T0 + KT_COSIG_SERVE_MAX_MS;
    const refreshed = await witness.highestCosigned!("users");
    expect(refreshed!.cosig!.timestamp).toBe(clock.now);
    expect(verifyWitnessCosig(refreshed!.sth, refreshed!.cosig, pub(wk), { witnessId: "w1", now: clock.now, maxAgeMs: KT_COSIG_MAX_AGE_MS })).toBe(true);
  });

  it("negative legacyUntil is normalized to null in ktWitnessPolicy and unsigned witness policy hashing", async () => {
    expect(ktWitnessPolicy({ legacyUntil: -1 }).legacyUntil).toBe(null);
    expect(ktWitnessPolicy({ legacyUntil: -999 }).legacyUntil).toBe(null);
    expect(ktWitnessPolicy({ legacyUntil: 0 }).legacyUntil).toBe(0);
    expect(ktWitnessPolicy({ legacyUntil: T0 }).legacyUntil).toBe(T0);
    // An unsigned witness with legacyUntil: -1 publishes and hashes its policy without failing u64 encoding.
    const w = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => T0, idpKeys, legacyUntil: -1 });
    const p = await w.policy!();
    expect(p).toMatchObject({ legacyUntil: null, revision: 1 });
    const h = witnessHttpHandler(w, { allowAnySubmitter: true });
    // `witnessHttpHandler` adds `maxBodyBytes`, bumping the revision cleanly without failing u64 encoding.
    expect(await via(h).policy!()).toMatchObject({ legacyUntil: null, revision: 2 });
  });

  it("submissionFrom charges update overhead before loading links for epochs with metadata", () => {
    const ana = ktUser("ana");
    const bob = ktUser("bob");
    const log = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).publish([ana$], T0);
    log.setLinks("user", "bob", 1, bob.chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    const e0 = log.log.epoch(0)!;
    const e1 = log.log.epoch(1)!;
    const e2 = log.log.epoch(2)!;
    const ov = (idx: number) => log.log.updates(idx).reduce((t, u) => t + ktUpdateBytes(u), 0);
    const total0 = e0.bytes! + ov(0);
    const total1 = e1.bytes! + ov(1);
    const linkOnly = total0 + total1 + e2.bytes!;
    const withOverhead = linkOnly + ov(2);
    expect(withOverhead).toBeGreaterThan(linkOnly);
    const loaded: string[] = [];
    const spyingSrc = {
      head: log.log.head.bind(log.log),
      genHead: log.log.genHead.bind(log.log),
      linkHead: log.log.linkHead.bind(log.log),
      links: (chain: "user" | "org", entity: string, chainGen: number, fromSeq: number, toSeq: number) => {
        loaded.push(`${entity}:${fromSeq}-${toSeq}`);
        return log.log.links(chain, entity, chainGen, fromSeq, toSeq);
      },
    };
    // Budget fits epoch 0 + epoch 1 + epoch 2's link bytes, but NOT epoch 2's update overhead: epoch 2's links are never loaded.
    const sub = submissionFrom(log.log, spyingSrc, "users", 0, { ...KT_LIMITS, submissionBytes: withOverhead - 1 });
    expect(sub!.epochs.map((e) => e.index)).toEqual([0, 1]);
    expect(loaded.every((x) => !x.startsWith("bob:"))).toBe(true);
    // First-epoch exception still loads epoch 0 even when its bytes + overhead exceed submissionBytes.
    loaded.length = 0;
    const firstOnly = submissionFrom(log.log, spyingSrc, "users", 0, { ...KT_LIMITS, submissionBytes: 1 });
    expect(firstOnly!.epochs.map((e) => e.index)).toEqual([0]);
    expect(loaded.length).toBeGreaterThan(0);
  });
});

describe("the review of PR #208, fourth round (unit)", () => {
  /** w3 at size 2, w1 and w2 at size 4 (honest, one epoch apart). */
  function apart() {
    const { ana, log } = directory();
    const t = trio();
    return (async () => {
      await t.raw[2]!.submit(log.log.submission(0)!);
      log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
      t.clock.now = T0 + 1000;
      for (const w of t.raw.slice(0, 2)) await w.submit(log.log.submission(0)!);
      return { ana, log, t };
    })();
  }

  it("quorumWitness.highest: a consistency proof that never comes is missing evidence by the deadline, never a stall", async () => {
    const { log, t } = await apart();
    const asked: string[] = [];
    const hanging = (_l: string, from: number, to: number) => (asked.push(`${from}->${to}`), new Promise<readonly Uint8Array[]>(() => undefined));
    // Two agree at 4, the third lags at 2 and its proof never settles: the agreed head, once the deadline passes.
    expect((await quorumWitness(t.members, { threshold: 2, getConsistency: hanging, now: () => t.clock.now, timeoutMs: 50 }).highest("users"))!.treeSize).toBe(4);
    expect(asked).toEqual(["2->4"]);
    // 3 of 3 needs that proof: without it, stale (never hangs).
    await rejectsWith(quorumWitness(t.members, { threshold: 3, getConsistency: hanging, now: () => t.clock.now, timeoutMs: 50 }).highest("users"), "KtWitnessRequired", { reason: "stale" });
    // A proof that comes in time and does not verify is still a split view.
    const wrong = async () => consistencyBetween(log.log, 1, 4);
    await rejectsWith(quorumWitness(t.members, { threshold: 2, getConsistency: wrong, now: () => t.clock.now, timeoutMs: 50 }).highest("users"), "KtSplitViewDetected", { reason: "consistency" });
  });

  it("quorumWitness.highest asks every pair's proof at once: one that hangs never holds back the others", async () => {
    const { log } = directory();
    const t = trio();
    await t.raw[0]!.submit(log.log.submission(0)!);
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    t.clock.now = T0 + 1000;
    await t.raw[1]!.submit(log.log.submission(0)!);
    log.setLinks("user", "carol", 1, ktUser("carol").chain).publish([{ chain: "user", entity: "carol" }], T0 + 2000);
    t.clock.now = T0 + 2000;
    await t.raw[2]!.submit(log.log.submission(0)!);
    // 4→6 (asked first) never settles; 2→4 and 2→6 are answered once all three were asked: 3 of 3 vouch for size 2
    // (asked one after the other, they would only start once 4→6 used up the deadline).
    let asked = 0;
    let all!: () => void;
    const together = new Promise<void>((r) => (all = r));
    const getConsistency = (_l: string, from: number, to: number) => {
      if (++asked === 3) all();
      return from === 4 ? new Promise<readonly Uint8Array[]>(() => undefined) : together.then(() => consistencyBetween(log.log, from, to));
    };
    expect((await quorumWitness(t.members, { threshold: 3, getConsistency, now: () => t.clock.now, timeoutMs: 100 }).highest("users"))!.treeSize).toBe(2);
  });

  it("verifyWithKt: witnesses that answered without vouching for the head (stale) are never `unverified-offline`", async () => {
    const { ana, log, t } = await apart();
    const verify = (witness: KeyTransparencyWitness, extra: Record<string, unknown> = {}, pin?: Awaited<ReturnType<typeof verifyUserWithKt>>["pin"]) =>
      verifyUserWithKt(ana.chain, { ...opts("ana"), ...(pin ? { pin } : {}) }, { bundle: log.log.bundle("user", "ana")!, logId: "users", witness, verificationMode: "tofu-alert", ...extra });
    const first = await verify(quorumWitness(t.members, { threshold: 2, now: () => t.clock.now }));
    expect(first.ktStatus).toBe("verified");
    // 3 of 3 without a proof joining 2 and 4: every witness answered, none vouched for by 3. With the pin and the same
    // root, an unreachable quorum would pass as `unverified-offline`; this one is refused.
    const stale = quorumWitness(t.members, { threshold: 3, now: () => t.clock.now });
    await rejectsWith(verify(stale, { ktPin: first.ktPin }, first.pin), "KtWitnessRequired", { reason: "stale" });
    // An unreachable one still falls back to offline in `tofu-alert`.
    t.down.add("w1");
    t.down.add("w2");
    t.down.add("w3");
    expect((await verify(quorumWitness(t.members, { threshold: 2, now: () => t.clock.now }), { ktPin: first.ktPin }, first.pin)).ktStatus).toBe("unverified-offline");
  });

  it("quorumWitness: a 1-of-1 member that fails authentication is that refusal, not unavailable (never offline)", async () => {
    const { ana, log } = directory();
    const t = trio();
    await t.raw[0]!.submit(log.log.submission(0)!);
    const good = quorumWitness([t.members[0]!], { threshold: 1, now: () => t.clock.now });
    const first = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: log.log.bundle("user", "ana")!, logId: "users", witness: good, verificationMode: "tofu-alert" });
    // The member's pinned key is another: its head does not authenticate.
    const bad = quorumWitness([{ ...t.members[0]!, key: pub(generateSigningKeyPair("classic")) }], { threshold: 1, now: () => t.clock.now });
    await rejectsWith(bad.highest("users"), "KtUnauthenticatedHeadError", { reason: "cosig" });
    await rejectsWith(verifyUserWithKt(ana.chain, { ...opts("ana"), pin: first.pin }, { bundle: log.log.bundle("user", "ana")!, logId: "users", ktPin: first.ktPin, witness: bad, verificationMode: "tofu-alert" }), "KtUnauthenticatedHeadError", { reason: "cosig" });
    // Down: still unavailable (offline for the pinned chain).
    t.down.add("w1");
    await rejectsWith(good.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
  });

  it("bundled cosignatures: the votes are the LARGEST set of distinct ids and keys, whatever the order of cosigners", async () => {
    const { ana, log } = directory();
    const t = trio();
    const [k1, k2] = [t.keys[0]!, t.keys[1]!];
    const bundle = log.log.bundle("user", "ana")!;
    const sign = (id: string, k: SigningKeyPair) => signWitnessCosig(bundle.sth, { witnessId: id, key: signer(k), timestamp: t.clock.now });
    // (a, K1), (a, K2), (b, K1) all cosigned: first-fit would take (a, K1) and count 1; (a, K2) + (b, K1) are 2.
    const cosigs = [sign("a", k1), sign("a", k2), sign("b", k1)];
    const verify = (cosigners: { id: string; key: ReturnType<typeof pub> }[], cosigThreshold: number) =>
      verifyUserWithKt(ana.chain, opts("ana"), { bundle: { ...bundle, cosigs }, logId: "users", verificationMode: "strict", cosigners, cosigThreshold, now: t.clock.now });
    const pins = [{ id: "a", key: pub(k1) }, { id: "a", key: pub(k2) }, { id: "b", key: pub(k1) }];
    expect((await verify(pins, 2)).ktStatus).toBe("verified");
    expect((await verify([...pins].reverse(), 2)).ktStatus).toBe("verified");
    // Two keys only: never 3 votes.
    await rejectsWith(verify(pins, 3), "KtWitnessRequired", { reason: "unavailable" });
  });

  it("quorumWitness: a nested quorum's `stale` stays `stale` through an outer one short of answers (never offline)", async () => {
    const { ana, log } = directory();
    const t = trio();
    await t.raw[2]!.submit(log.log.submission(0)!);
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    t.clock.now = T0 + 1000;
    for (const w of t.raw.slice(0, 2)) await w.submit(log.log.submission(0)!);
    const first = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: log.log.bundle("user", "ana")!, logId: "users", witness: quorumWitness(t.members, { threshold: 2, now: () => t.clock.now }), verificationMode: "tofu-alert" });
    // 3 of 3 at sizes 2, 4, 4 without a proof: stale; as the sole member of a 1-of-1 quorum, still stale.
    const inner = quorumWitness(t.members, { threshold: 3, now: () => t.clock.now });
    const outer = quorumWitness([{ id: "q", witness: inner }], { threshold: 1, now: () => t.clock.now });
    await rejectsWith(outer.highest("users"), "KtWitnessRequired", { reason: "stale" });
    await rejectsWith(verifyUserWithKt(ana.chain, { ...opts("ana"), pin: first.pin }, { bundle: log.log.bundle("user", "ana")!, logId: "users", ktPin: first.ktPin, witness: outer, verificationMode: "tofu-alert" }), "KtWitnessRequired", { reason: "stale" });
    // With a valid member beside it, the quorum still answers.
    expect((await quorumWitness([{ id: "q", witness: inner }, t.members[0]!], { threshold: 1, now: () => t.clock.now }).highest("users"))!.treeSize).toBe(4);
  });

  it("verifyWithKt: a pinned witness's answer that fails authentication is never `unverified-offline`", async () => {
    const { ana, log } = directory();
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const { witness } = keyedWitness("w1", wk, clock);
    await witness.submit(log.log.submission(0)!);
    const h = witnessHttpHandler(witness, { allowAnySubmitter: true });
    const verify = (w: KeyTransparencyWitness, extra: Record<string, unknown> = {}, pin?: Awaited<ReturnType<typeof verifyUserWithKt>>["pin"]) =>
      verifyUserWithKt(ana.chain, { ...opts("ana"), ...(pin ? { pin } : {}) }, { bundle: log.log.bundle("user", "ana")!, logId: "users", witness: w, verificationMode: "tofu-alert", ...extra });
    const first = await verify(via(h, { key: wk, id: "w1", now: () => clock.now }));
    expect(first.ktStatus).toBe("verified");
    // A proxy strips the cosignature: an authentication failure, not an outage.
    const stripped = via(h, { key: wk, id: "w1", now: () => clock.now, tamper: (b) => delete b.cosig });
    await rejectsWith(verify(stripped, { ktPin: first.ktPin }, first.pin), "KtUnauthenticatedHeadError", { reason: "cosig" });
    // Unreachable: still offline for the pinned chain.
    const down: KeyTransparencyWitness = { highest: () => Promise.reject(new Error("ECONNRESET")), submit: () => Promise.reject(new Error("ECONNRESET")) };
    expect((await verify(down, { ktPin: first.ktPin }, first.pin)).ktStatus).toBe("unverified-offline");
  });

  it("bundled cosignatures: one key pinned under two ids counts once toward cosigThreshold", async () => {
    const { ana, log } = directory();
    const t = trio();
    const k = t.keys[0]!;
    const c1 = (await t.raw[0]!.submitCosigned!(log.log.submission(0)!)).cosig!;
    const bundle = log.log.bundle("user", "ana")!;
    // The holder of w1's key signs under another id too.
    const c2 = signWitnessCosig(bundle.sth, { witnessId: "w2", key: signer(k), timestamp: t.clock.now });
    const verify = (cosigners: { id: string; key: ReturnType<typeof pub> }[]) =>
      verifyUserWithKt(ana.chain, opts("ana"), { bundle: { ...bundle, cosigs: [c1, c2] }, logId: "users", verificationMode: "strict", cosigners, cosigThreshold: 2, now: t.clock.now });
    await rejectsWith(verify([{ id: "w1", key: pub(k) }, { id: "w2", key: pub(k) }]), "KtWitnessRequired", { reason: "unavailable" });
    // Two distinct keys, each under its id: vouched for.
    const c3 = (await t.raw[1]!.submitCosigned!(log.log.submission(0)!)).cosig!;
    expect(
      (await verifyUserWithKt(ana.chain, opts("ana"), { bundle: { ...bundle, cosigs: [c1, c3] }, logId: "users", verificationMode: "strict", cosigners: [{ id: "w1", key: pub(k) }, { id: "w2", key: pub(t.keys[1]!) }], cosigThreshold: 2, now: t.clock.now })).ktStatus,
    ).toBe("verified");
  });
});

describe("the review of PR #208, sixth round (unit)", () => {
  it("the policy's revision is stable whether it is read over HTTP (with the handler's maxBodyBytes) or in process", async () => {
    const storage = memoryWitnessStorage();
    const wk = generateSigningKeyPair("classic");
    const w = createReferenceWitness({ storage, now: () => T0, idpKeys, witnessId: "w1", witnessKey: signer(wk) });
    const http = via(witnessHttpHandler(w, { allowAnySubmitter: true }), { key: wk, id: "w1" });
    const first = await http.policy!();
    for (let i = 0; i < 3; i++) {
      expect(await w.policy!()).toMatchObject({ revision: first.revision, maxBodyBytes: KT_WITNESS_MAX_BODY_BYTES });
      expect((await http.policy!()).revision).toBe(first.revision);
    }
    // What it states changes (another body limit): one new revision, then stable again.
    const smaller = via(witnessHttpHandler(w, { allowAnySubmitter: true, maxBodyBytes: 1024 * 1024 }), { key: wk, id: "w1" });
    const next = await smaller.policy!();
    expect(next.revision).toBe(first.revision + 1);
    expect((await w.policy!()).revision).toBe(next.revision);
  });
});

describe("the review of PR #208, seventh round (unit)", () => {
  /** w3 at size 2, w1 and w2 at size 4. */
  async function apart() {
    const { ana, log } = directory();
    const t = trio();
    await t.raw[2]!.submit(log.log.submission(0)!);
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    t.clock.now = T0 + 1000;
    for (const w of t.raw.slice(0, 2)) await w.submit(log.log.submission(0)!);
    return { ana, log, t };
  }

  it("gossip payloads: a classic head with its cosignature fits the 8 KiB default, a pq-hybrid one the README's 24 KiB", () => {
    const size = (suite: "classic" | "pq-hybrid") => {
      const k = generateSigningKeyPair(suite);
      const sth = signSth({ logId: "org:acme", treeSize: 2 ** 40, logRoot: new Uint8Array(32), mapRoot: new Uint8Array(32), timestamp: T0 }, { suite, secretKey: k.secretKey });
      return encodeGossip(sth, signWitnessCosig(sth, { witnessId: "w".repeat(64), key: { suite, secretKey: k.secretKey }, timestamp: T0 })).length;
    };
    expect(size("classic")).toBeLessThanOrEqual(8 * 1024);
    const pq = size("pq-hybrid");
    expect(pq).toBeGreaterThan(16 * 1024);
    expect(pq).toBeLessThanOrEqual(24 * 1024);
  });

  it("quorumWitness snapshots its configuration: a threshold, member list or pinned key changed afterwards changes nothing", async () => {
    const { t } = await apart();
    const members = t.members.slice(0, 2).map((m) => ({ ...m, key: { suite: m.key!.suite, publicKey: new Uint8Array(m.key!.publicKey) } }));
    const o = { threshold: 2, now: () => t.clock.now };
    const q = quorumWitness(members, o);
    expect((await q.highest("users"))!.treeSize).toBe(4);
    t.down.add("w2");
    o.threshold = 1;
    members.pop();
    members[0]!.key.publicKey.fill(0);
    // Still 2 of 2 under the keys pinned at construction: w2 down is too few.
    await rejectsWith(q.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
    t.down.clear();
    expect((await q.highest("users"))!.treeSize).toBe(4);
  });

  it("a nested quorum's stale arrives before the outer member deadline (equal timeoutMs, a proof that never settles)", async () => {
    const { t } = await apart();
    const never = () => new Promise<readonly Uint8Array[]>(() => undefined);
    const inner = quorumWitness(t.members, { threshold: 3, getConsistency: never, now: () => t.clock.now, timeoutMs: 50 });
    await rejectsWith(inner.highest("users"), "KtWitnessRequired", { reason: "stale" });
    const outer = quorumWitness([{ id: "q", witness: inner }], { threshold: 1, now: () => t.clock.now, timeoutMs: 50 });
    await rejectsWith(outer.highest("users"), "KtWitnessRequired", { reason: "stale" });
    // An ordinary member that hangs is still given up on at timeoutMs.
    const hang: KeyTransparencyWitness = { highest: () => new Promise(() => undefined), submit: () => new Promise(() => undefined) };
    const started = Date.now();
    await rejectsWith(quorumWitness([{ id: "h", witness: hang }], { threshold: 1, timeoutMs: 50 }).highest("users"), "KtWitnessRequired", { reason: "unavailable" });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("the review of PR #208, eighth round (unit)", () => {
  it("an ordinary member's deadline is exactly timeoutMs (the nested-quorum margin applies to nested quorums only)", async () => {
    const hang: KeyTransparencyWitness = { highest: () => new Promise(() => undefined), submit: () => new Promise(() => undefined) };
    vi.useFakeTimers();
    try {
      let error: unknown;
      const p = quorumWitness([{ id: "h", witness: hang }], { threshold: 1, timeoutMs: 50 })
        .highest("users")
        .then(
          () => undefined,
          (x: unknown) => void (error = x),
        );
      await vi.advanceTimersByTimeAsync(49);
      expect(error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(error).toMatchObject({ code: "KtWitnessRequired", data: { reason: "unavailable" } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the review of PR #208, eleventh round (unit)", () => {
  it("a malformed head from a PINNED witness is an authentication failure (never offline); unpinned, unavailable", async () => {
    const { ana, log } = directory();
    const wk = generateSigningKeyPair("classic");
    const clock = { now: T0 };
    const { witness } = keyedWitness("w1", wk, clock);
    await witness.submit(log.log.submission(0)!);
    const h = witnessHttpHandler(witness, { allowAnySubmitter: true });
    const first = await verifyUserWithKt(ana.chain, opts("ana"), { bundle: log.log.bundle("user", "ana")!, logId: "users", witness: via(h, { key: wk, id: "w1", now: () => clock.now }), verificationMode: "tofu-alert" });
    const garbled = (b: Record<string, any>) => void (b.sth = { logId: "users", treeSize: "two" });
    const pinned = via(h, { key: wk, id: "w1", now: () => clock.now, tamper: garbled });
    await rejectsWith(pinned.highest("users"), "KtUnauthenticatedHeadError", { reason: "cosig" });
    await rejectsWith(
      verifyUserWithKt(ana.chain, { ...opts("ana"), pin: first.pin }, { bundle: log.log.bundle("user", "ana")!, logId: "users", ktPin: first.ktPin, witness: pinned, verificationMode: "tofu-alert" }),
      "KtUnauthenticatedHeadError",
      { reason: "cosig" },
    );
    await rejectsWith(via(h, { tamper: garbled }).highest("users"), "KtWitnessRequired", { reason: "unavailable" });
  });

  it("gossip: announcements deferred by the interval go out once at its end, and the trailing timer checks the interval again", async () => {
    const { log } = directory();
    const head = log.log.state()!.sth!;
    const net = hub();
    let sent = 0;
    const counting: KtGossipTransport = {
      channel(name, o) {
        const ch = net.channel(name, o);
        return { ...ch, publish: (d) => (sent++, ch.publish(d)) };
      },
    };
    vi.useFakeTimers();
    try {
      const g = createKtGossip(counting, { logId: "users", minBroadcastIntervalMs: 1000, getSth: () => head, getConsistency: async () => [], onSplitView: () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toBe(1);
      // Within the interval: deferred, nothing sent before its end, then exactly one.
      await vi.advanceTimersByTimeAsync(500);
      await g.announce();
      await g.announce();
      await vi.advanceTimersByTimeAsync(499);
      expect(sent).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toBe(2);
      // A trailing announcement is scheduled; another send goes out before it runs (the clock moved, no timer ran).
      await vi.advanceTimersByTimeAsync(500);
      await g.announce();
      vi.setSystemTime(Date.now() + 500);
      await g.announce();
      expect(sent).toBe(3);
      // The trailing timer finds the interval not over: it reschedules, it does not send.
      await vi.advanceTimersByTimeAsync(500);
      expect(sent).toBe(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent).toBe(4);
      g.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the review of PR #208, sixteenth round (unit)", () => {
  it("gossip: an announcement the channel refuses (not joined yet) is not counted as sent and goes out once it joins", async () => {
    const { log } = directory();
    const head = log.log.state()!.sth!;
    const net = hub();
    let joined = false;
    let delivered = 0;
    const joining: KtGossipTransport = {
      channel(name, o) {
        const ch = net.channel(name, o);
        return { ...ch, publish: (d) => (joined ? (delivered++, ch.publish(d)) : false) };
      },
    };
    vi.useFakeTimers();
    try {
      const g = createKtGossip(joining, { logId: "users", minBroadcastIntervalMs: 60_000, getSth: () => head, getConsistency: async () => [], onSplitView: () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toBe(0);
      joined = true;
      // Retried shortly, not at the end of the 60 s interval (nothing was sent).
      await vi.advanceTimersByTimeAsync(500);
      expect(delivered).toBe(1);
      g.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gossip: a consistency proof that never comes is given up after proofTimeoutMs, and the next peer's conflict is reported", async () => {
    const { log } = directory();
    const small = log.log.state()!.sth!;
    const fork = log.fork();
    log.setLinks("user", "bob", 1, ktUser("bob").chain).publish([{ chain: "user", entity: "bob" }], T0 + 1000);
    fork.setLinks("user", "mallory", 1, ktUser("mallory").chain).publish([{ chain: "user", entity: "mallory" }], T0 + 1000);
    const mine = log.log.state()!.sth!;
    const other = fork.log.state()!.sth!;
    expect(other.treeSize).toBe(mine.treeSize);
    const net = hub();
    const splits: unknown[] = [];
    const g = createKtGossip(net, {
      logId: "users",
      minBroadcastIntervalMs: 60_000,
      proofTimeoutMs: 50,
      getSth: () => mine,
      getConsistency: () => new Promise(() => undefined),
      onSplitView: (e) => splits.push((e as { data?: { reason?: string } }).data?.reason),
    });
    const peer = net.channel(ktGossipChannelName("users"), {});
    peer.publish(encodeGossip(small)); // another size: its proof never comes
    peer.publish(encodeGossip(other)); // the same size, another statement: a split view
    await g.settled();
    expect(splits).toEqual(["equivocation"]);
    g.stop();
  });
});
