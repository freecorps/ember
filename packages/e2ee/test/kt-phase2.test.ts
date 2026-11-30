// Key Transparency phase 2 (#195): the witness's signed policy and its monotonic `revision`, cosigned STHs, a quorum
// of witnesses (`quorumWitness`), heads vouched for by cosignatures bundled with the proofs, and the ready-made gossip
// channel between clients. Runs in Node and in workerd (no Node API); the component's side (several witnesses relayed
// to, `kt.unblock`) is test/node/kt-phase2.test.ts, real Durable Objects test/workerd/kt.test.ts.
import { authorizeChannel, checkChannels } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair, type SigningKeyPair } from "../src/crypto/index.ts";
import { ktSplitView } from "../src/errors.ts";
import { consistencyBetween, KT_WITNESS_MAX_BODY_BYTES, sthAt } from "../src/kt/core.ts";
import { createKtGossip, ktGossipChannel, ktGossipChannelName, type KtGossipTransport } from "../src/kt/gossip.ts";
import { ktPolicyHash, signWitnessCosig, verifyKtPolicy, verifyWitnessCosig, type SignedSth, type WitnessCosig } from "../src/kt/sth.ts";
import { verifyUserWithKt } from "../src/kt/verify.ts";
import { createReferenceWitness, httpWitness, memoryWitnessStorage, quorumWitness, witnessHttpHandler, type KeyTransparencyWitness, type KtQuorumMember } from "../src/kt/witness.ts";
import { pub, signer } from "./chains.ts";
import { rejectsWith } from "./helpers.ts";
import { idpKeys, ktUser, ScriptedLog, T0 } from "./kt-world.ts";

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

  it("served signed; a client that pinned the key refuses an unsigned, altered, replayed-lower or foreign one", async () => {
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
    await rejectsWith(wrong.highest("users"), "KtWitnessRequired", { reason: "unavailable" });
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
