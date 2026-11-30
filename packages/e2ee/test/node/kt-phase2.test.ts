// Key Transparency phase 2 in `e2eeComponent` over the real engine (#195, #203): the witness's policy revision and
// cosignatures persisted in SQLite, the relay ordering policies by `revision`, several witnesses relayed to on their
// own (one down never holds the others back; their cosignatures served with the proofs), `kt.unblock` and the retry on
// a relaxed policy (an invalid step re-blocked, the witness never poisoned), one epoch over a witness's bounds never
// POSTed, and a backlog past 4,096 links relayed in bounded submissions.
import { DatabaseSync } from "node:sqlite";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { KT_LIMITS, ktWitnessPolicy, type KtProofBundle } from "../../src/kt/core.ts";
import { signWitnessCosig, verifyWitnessCosig } from "../../src/kt/sth.ts";
import { verifyUserWithKt } from "../../src/kt/verify.ts";
import { createReferenceWitness, memoryWitnessStorage, sqlWitnessStorage, witnessHttpHandler, type KeyTransparencyWitness, type WitnessSql } from "../../src/kt/witness.ts";
import { append, makeOrg, pub, signer } from "../chains.ts";
import { idpKeys, ktUser, newLog, T0 } from "../kt-world.ts";
import { as, GLOBAL, ORG, relay, SECRET, world, type W } from "./kt-app.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Relay = { status: string; reason?: string; witnessSize?: number; retryAt?: number; policyRevision?: number; policyReadAt?: number } | null;
type Status = { treeSize: number; pending: number; gate: string | null; blocked: { entity: string; reason: string; chainGen: number; seq: number }[]; relay: Relay; relays: { witnessId: string; relay: Relay }[] };
const status = (w: W, logId = "users") => w.t.query(w.api.kt.status, { logId }, GLOBAL) as Promise<Status>;
const unblock = (w: W, o: Record<string, unknown>) => w.t.mutation(w.api.kt.unblock, { o: { logId: "users", ...o } }, GLOBAL) as Promise<{ unblocked: number }>;

function sqlite(): { sql: WitnessSql; tx: <T>(fn: () => T) => T } {
  const db = new DatabaseSync(":memory:");
  const sql: WitnessSql = {
    exec: (q, ...p) => {
      const rows = db.prepare(q).all(...(p as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (x) {
      db.exec("ROLLBACK");
      throw x;
    }
  };
  return { sql, tx };
}

/** `count` users appended (their whole chains) to the replicated directory. */
async function users(w: W, ids: string[]) {
  const out = ids.map((id) => ktUser(id, w.t.now()));
  for (const u of out) for (const l of u.chain) await as(w, u.id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
  return out;
}

describe("the witness's own storage (SQLite): policy revision and cosignatures survive a restart", () => {
  it("revision 1, 2, 3 across restarts with policy changes; the cosignature kept with the log's record", async () => {
    const { sql, tx } = sqlite();
    const wk = generateSigningKeyPair("classic");
    let now = T0;
    const mk = (keys: typeof idpKeys | Record<string, never>) => createReferenceWitness({ storage: sqlWitnessStorage(sql, tx), now: () => now, idpKeys: keys, witnessId: "w1", witnessKey: signer(wk) });
    expect(await mk(idpKeys).policy!()).toMatchObject({ revision: 1, issuedAt: T0 });
    now += 10;
    expect((await mk(idpKeys).policy!()).revision).toBe(1);
    expect(await mk({}).policy!()).toMatchObject({ revision: 2, issuedAt: T0 + 10 });
    expect((await mk(idpKeys).policy!()).revision).toBe(3);
    const ana = ktUser("ana");
    const log = newLog("users").setLinks("user", "ana", 1, ana.chain);
    log.publish([{ chain: "user", entity: "ana" }], T0);
    const r = await mk(idpKeys).submitCosigned!(log.submission(0)!);
    const rec = await sqlWitnessStorage(sql, tx).log("users");
    expect(rec!.cosig).toEqual(r.cosig);
    expect(verifyWitnessCosig(rec!.sth, rec!.cosig, pub(wk), { witnessId: "w1" })).toBe(true);
  });
});

describe("kt.relayed orders a witness's policies by revision, never by arrival (#195)", () => {
  it("a lower revision read later never replaces a higher one; the same revision: the later read wins", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const url = "https://witness.test/v1";
    const report = (revision: number, policyReadAt: number, extra: Record<string, unknown> = {}) =>
      w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessUrl: url, outcome: { status: "ok", witnessSize: 0, policyReadAt, policy: { ...ktWitnessPolicy({ idpKeys, revision }), ...extra } } }, GLOBAL);
    await report(2, 100);
    await report(1, 200);
    expect((await status(w)).relay).toMatchObject({ policyRevision: 2, policyReadAt: 100 });
    await report(2, 300, { legacyUntil: 5 });
    expect((await status(w)).relay).toMatchObject({ policyRevision: 2, policyReadAt: 300 });
    await report(2, 250);
    expect((await status(w)).relay).toMatchObject({ policyRevision: 2, policyReadAt: 300 });
    await report(3, 10);
    expect((await status(w)).relay).toMatchObject({ policyRevision: 3, policyReadAt: 10 });
  });
});

describe("several witnesses (#195)", () => {
  it("each relayed to on its own: one down never holds the other back; cosignatures served with the proofs", async () => {
    const k1 = generateSigningKeyPair("classic");
    const k2 = generateSigningKeyPair("classic");
    const SECRET2 = "kt-relay-secret-2-0123456789";
    const w = await world({
      ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }, { id: "w2", url: "https://w2.test/v1", key: pub(k2), secretEnv: "W2_SECRET" }] },
      env: { EMBER_KT_WITNESS_SECRET: SECRET, W2_SECRET: SECRET2 },
    });
    const now = () => w.t.now();
    const W1 = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, witnessId: "w1", witnessKey: signer(k1) });
    const W2 = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, witnessId: "w2", witnessKey: signer(k2) });
    const h1 = witnessHttpHandler(W1, { base: "/v1", secret: SECRET });
    const h2 = witnessHttpHandler(W2, { base: "/v1", secret: SECRET2 });
    let w2up = true;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      const host = new URL(u).host;
      if (host === "w1.test") return h1(new Request(u, init));
      if (host === "w2.test" && w2up) return h2(new Request(u, init));
      return Promise.reject(new Error("down"));
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    let st = await status(w);
    expect(st.treeSize).toBe(2);
    expect(st.relays.map((r) => [r.witnessId, r.relay?.status, r.relay?.witnessSize])).toEqual([
      ["w1", "ok", 2],
      ["w2", "ok", 2],
    ]);
    const keyOf = (id: string) => pub(id === "w1" ? k1 : k2);
    const cosigsOf = async (userId: string) => {
      const b = (await w.t.query(w.api.kt.userProof, { userId }, GLOBAL)) as KtProofBundle;
      return { b, ids: (b.cosigs ?? []).filter((c) => verifyWitnessCosig(b.sth, c, keyOf(c.witnessId), { witnessId: c.witnessId })).map((c) => c.witnessId).sort() };
    };
    expect((await cosigsOf("ana")).ids).toEqual(["w1", "w2"]);
    // w2 goes down: w1 keeps up, w2 backs off.
    w2up = false;
    const [bob] = await users(w, ["bob"]);
    await w.t.advance(5000);
    st = await status(w);
    expect(st.treeSize).toBe(4);
    expect(st.relays[0]!.relay).toMatchObject({ status: "ok", witnessSize: 4 });
    expect(st.relays[1]!.relay).toMatchObject({ status: "unavailable", witnessSize: 2 });
    expect((await W1.highest("users"))!.treeSize).toBe(4);
    expect((await W2.highest("users"))!.treeSize).toBe(2);
    expect((await cosigsOf("bob")).ids).toEqual(["w1"]);
    // Back up: it catches up by its own retry.
    w2up = true;
    await w.t.advance(60_000);
    st = await status(w);
    expect(st.relays.map((r) => r.relay?.status)).toEqual(["ok", "ok"]);
    expect((await W2.highest("users"))!.treeSize).toBe(4);
    const { b, ids } = await cosigsOf("bob");
    expect(ids).toEqual(["w1", "w2"]);
    // A client that pinned both keys verifies bob's head from the bundle alone, in `strict`.
    const cosigners = [
      { id: "w1", key: pub(k1) },
      { id: "w2", key: pub(k2) },
    ];
    const v = await verifyUserWithKt(bob!.chain, { userId: "bob", verificationMode: "tofu-alert" }, { bundle: b, logId: "users", verificationMode: "strict", cosigners, cosigThreshold: 2, now: w.t.now(), cosigMaxAgeMs: 24 * 60 * 60_000 });
    expect(v.ktStatus).toBe("verified");
  }, 60_000);

  it("the batch waits for every witness's policy, and applies the strictest: a key one witness lacks refuses the append", async () => {
    const w = await world({
      ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1" }, { id: "w2", url: "https://w2.test/v1" }] },
      env: { EMBER_KT_WITNESS_SECRET: SECRET },
    });
    const now = () => w.t.now();
    const h1 = witnessHttpHandler(createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys }), { base: "/v1", secret: SECRET });
    const h2 = witnessHttpHandler(createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys: {} }), { base: "/v1", secret: SECRET });
    let w2up = false;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => (new URL(u).host === "w1.test" ? h1(new Request(u, init)) : w2up ? h2(new Request(u, init)) : Promise.reject(new Error("down"))));
    await users(w, ["ana"]);
    await w.t.advance(3000);
    expect(await status(w)).toMatchObject({ treeSize: 0, gate: "policy" });
    w2up = true;
    await w.t.advance(30_000);
    // Both seen: the intersection holds no IdP key, so ana's init (appended before) is blocked, never published.
    const st = await status(w);
    expect(st).toMatchObject({ treeSize: 0, gate: null, pending: 0 });
    expect(st.blocked.map((b) => [b.entity, b.reason])).toEqual([["ana", "assertion"]]);
    await expect(users(w, ["cid"])).rejects.toThrow();
  }, 60_000);
});

describe("recovery of blocked entities (#203)", () => {
  it("a misconfigured witness blocks; unblocking early re-blocks (nothing reaches the witness); a relaxed policy retries 100, kt.unblock the rest", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const storage = memoryWitnessStorage();
    const now = () => w.t.now();
    // The witness was deployed without the IdP's key (a transient misconfiguration).
    let current: KeyTransparencyWitness = createReferenceWitness({ storage, now, idpKeys: {} });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => witnessHttpHandler(current, { base: "/v1", secret: SECRET })(new Request(u, init)));
    const ids = Array.from({ length: 120 }, (_, i) => `u${i}`);
    for (const id of ids) await as(w, id).mutation(w.api.chain.appendUser, { link: ktUser(id, w.t.now()).chain[0] }, GLOBAL);
    await w.t.advance(5000);
    let st = await status(w);
    expect(st).toMatchObject({ treeSize: 0, pending: 0 });
    expect(st.blocked).toHaveLength(100); // (the status lists the first 100)
    expect(st.blocked.every((b) => b.reason === "assertion")).toBe(true);
    // A compare-and-set on another hold: nothing.
    expect((await unblock(w, { chain: "user", entity: "u0", expectedChainGen: 1, expectedSeq: 2 })).unblocked).toBe(0);
    // Unblocked while the witness still lacks the key: the batch checks it again and blocks it again.
    expect((await unblock(w, { chain: "user", entity: "u0", expectedChainGen: 1, expectedSeq: 1 })).unblocked).toBe(1);
    await w.t.advance(3000);
    st = await status(w);
    expect(st).toMatchObject({ treeSize: 0, pending: 0 });
    expect(st.blocked.some((b) => b.entity === "u0" && b.reason === "assertion")).toBe(true);
    expect(await storage.log("users")).toBe(null);
    // The witness is fixed (its policy's revision grows): the relay sees it relax and retries 100 by itself.
    current = createReferenceWitness({ storage, now, idpKeys });
    await w.t.advance(60_000);
    st = await status(w);
    expect(st.relay).toMatchObject({ status: "ok", policyRevision: 2 });
    expect(st.treeSize).toBeGreaterThan(0);
    expect(st.blocked).toHaveLength(20);
    // The rest, in bulk by reason.
    expect((await unblock(w, { reason: "assertion" })).unblocked).toBe(20);
    await w.t.advance(10_000);
    st = await status(w);
    expect(st).toMatchObject({ pending: 0, blocked: [] });
    expect((await storage.log("users"))!.sth.treeSize).toBe(st.treeSize);
    for (const id of ["u0", "u57", "u119"]) expect(((await w.t.query(w.api.kt.userProof, { userId: id }, GLOBAL)) as KtProofBundle).entry?.latestSeq).toBe(1);
    // Neither an entity nor a reason: refused.
    await expect(unblock(w, {})).rejects.toThrow();
  }, 120_000);
});

describe("one epoch over a witness's bounds is never POSTed (#203)", () => {
  it("a witness whose costPerSubmission went below an epoch's cost: `config` (costPerSubmission), no futile submissions", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    let current: KeyTransparencyWitness = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    let submitsDown = true;
    let posts = 0;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/submit")) {
        if (submitsDown) return Promise.reject(new Error("down"));
        posts++;
      }
      return witnessHttpHandler(current, { base: "/v1", secret: SECRET })(new Request(u, init));
    });
    // Two long chains: epochs of ~2 × 256 links (cost well above 700).
    for (const id of ["l1", "l2"]) {
      const u = ktUser(id, w.t.now());
      const d = generateSigningKeyPair("classic");
      while (u.chain.length < 300) {
        append(u.chain, "user", id, { type: "add_device", deviceId: `d${u.chain.length}`, signingKey: pub(d) }, [signer(u.master), signer(d)]);
        append(u.chain, "user", id, { type: "revoke_device", deviceId: `d${u.chain.length - 1}` }, [signer(u.master)]);
      }
      for (const [i, l] of u.chain.entries()) {
        if (i % 50 === 49) await w.t.advance(1);
        await as(w, id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
      }
    }
    await w.t.advance(5000);
    expect((await status(w)).treeSize).toBeGreaterThan(1);
    // The witness is redeployed with a lower bound (at least one link's worst cost), and submissions get through.
    current = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, limits: { costPerSubmission: 700 } });
    submitsDown = false;
    await w.t.advance(120_000);
    const st = await status(w);
    expect(st.relay).toMatchObject({ status: "config", reason: "costPerSubmission" });
    const before = posts;
    await w.t.advance(600_000);
    expect((await status(w)).relay).toMatchObject({ status: "config", reason: "costPerSubmission" });
    expect(posts).toBe(before);
  }, 120_000);
});

describe("a backlog past 4,096 links through the component (#203)", () => {
  it("2 × 2,100 classic links in one window: bounded submissions, each reading well under the engine's limits", async () => {
    const w = await world();
    const L = 2100;
    for (const id of ["b1", "b2"]) {
      const u = ktUser(id, w.t.now());
      const d = generateSigningKeyPair("classic");
      while (u.chain.length < L) {
        append(u.chain, "user", id, { type: "add_device", deviceId: `d${u.chain.length}`, signingKey: pub(d) }, [signer(u.master), signer(d)]);
        append(u.chain, "user", id, { type: "revoke_device", deviceId: `d${u.chain.length - 1}` }, [signer(u.master)]);
      }
      for (const [i, l] of u.chain.entries()) {
        if (i % 50 === 49) await w.t.advance(1);
        await as(w, id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
      }
    }
    await w.t.finishScheduled();
    const { reads } = await relay(w, "users", GLOBAL);
    expect(reads.length).toBeGreaterThan(1);
    for (const n of reads) expect(n).toBeLessThan(KT_LIMITS.costPerSubmission + 1500);
    const st = await status(w);
    expect((await w.witness.highest("users"))!.treeSize).toBe(st.treeSize);
    for (const id of ["b1", "b2"]) expect(((await w.t.query(w.api.kt.userProof, { userId: id }, GLOBAL)) as KtProofBundle).entry?.latestSeq).toBeGreaterThanOrEqual(L);
  }, 300_000);
});

describe("the review of PR #208: witnesses told apart by id AND url, cosignatures by the size they vouch for", () => {
  const proofOf = (w: W, userId: string) => w.t.query(w.api.kt.userProof, { userId }, GLOBAL) as Promise<KtProofBundle>;

  it("two witnesses sharing a URL never confirm an org's creator for each other", async () => {
    const SHARED = "https://w.test/v1";
    const S2 = "kt-relay-secret-2-0123456789";
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: SHARED }, { id: "w2", url: SHARED, secretEnv: "W2_SECRET" }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET, W2_SECRET: S2 } });
    const now = () => w.t.now();
    const A = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    const B = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    const hA = witnessHttpHandler(A, { base: "/v1", secret: SECRET });
    const hB = witnessHttpHandler(B, { base: "/v1", secret: S2 });
    // One host, two tenants told apart by their secret; B's `GET /entity` is down until `entityUp`.
    let entityUp = false;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization") !== `Bearer ${S2}`) return hA(new Request(u, init));
      return new URL(u).pathname.endsWith("/entity") && !entityUp ? Promise.reject(new Error("down")) : hB(new Request(u, init));
    });
    const [ana] = await users(w, ["ana"]);
    await w.t.advance(5000);
    expect([(await A.highest("users"))?.treeSize, (await B.highest("users"))?.treeSize]).toEqual([2, 2]);
    await w.t.syncReplicas();
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: makeOrg("acme", ana!).chain[0] }, ORG);
    const org = () => w.t.query(w.api.kt.status, { logId: "org:acme" }, ORG) as Promise<{ treeSize: number; waiting: unknown[] }>;
    for (let i = 0; i < 6; i++) await w.t.advance(30_000);
    // w1 confirmed ana's key; w2 (same URL) did not: the org waits for it.
    expect(await org()).toMatchObject({ treeSize: 0, waiting: [{ creatorUserId: "ana" }] });
    entityUp = true;
    for (let i = 0; i < 8; i++) await w.t.advance(5 * 60_000);
    expect(await org()).toMatchObject({ treeSize: 1, waiting: [] });
    expect([(await A.highest("org:acme"))?.treeSize, (await B.highest("org:acme"))?.treeSize]).toEqual([1, 1]);
  }, 60_000);

  it("a cosignature is kept for the tree size it was given for, never stored under a later head", async () => {
    const k1 = generateSigningKeyPair("classic");
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys, witnessKey: signer(k1) });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    // The witness cosigns the head it serves (`GET /sth`) but answers a submission without its cosignature.
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      const res = await h(new Request(u, init));
      if (!new URL(u).pathname.endsWith("/submit")) return res;
      const body = decodeJson(await res.text()) as Record<string, unknown>;
      delete body.cosig;
      return new Response(encodeJson(body), { status: res.status, headers: { "content-type": "application/json" } });
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    await users(w, ["bob"]);
    await w.t.advance(5000);
    const st = await status(w);
    expect(st).toMatchObject({ treeSize: 4, relay: { status: "ok", witnessSize: 4 } });
    // The relay read the witness's cosignature of size 2, then submitted up to 4: that one is not the word on 4.
    const b = await proofOf(w, "bob");
    expect(b.sth.treeSize).toBe(4);
    expect(b.cosigs).toBeUndefined();
  }, 60_000);

  it("kt.proof serves a cosignature only from its witness's current URL; a replaced one is not carried over", async () => {
    const k1 = generateSigningKeyPair("classic");
    const A = "https://a.test/v1";
    const B = "https://b.test/v1";
    const witnesses = [{ id: "w1", url: A, key: pub(k1) }];
    const w = await world({ ktExtra: { witnesses }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    // The witness is unreachable: its outcomes are reported by hand.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const report = (url: string, outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", witnessUrl: url, outcome }, GLOBAL);
    await report(A, { status: "ok", witnessSize: 0, policyReadAt: 1, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const sth = (await proofOf(w, "ana")).sth;
    expect(sth.treeSize).toBe(2);
    const cosig = signWitnessCosig(sth, { witnessId: "w1", key: signer(k1), timestamp: w.t.now() });
    // A cosignature given for another size than the outcome's is never kept.
    await report(A, { status: "ok", witnessSize: 2, cosig, cosigSize: 1 });
    expect((await proofOf(w, "ana")).cosigs).toBeUndefined();
    await report(A, { status: "ok", witnessSize: 2, cosig, cosigSize: 2 });
    expect((await proofOf(w, "ana")).cosigs).toEqual([cosig]);
    // The witness moves (same id, another URL): its former URL's cosignature is not served...
    witnesses[0]!.url = B;
    expect((await proofOf(w, "ana")).cosigs).toBeUndefined();
    // ... nor carried over by the new URL's outcomes (back at the old URL, nothing is left of it).
    await report(B, { status: "unavailable" });
    witnesses[0]!.url = A;
    expect((await proofOf(w, "ana")).cosigs).toBeUndefined();
  }, 60_000);

  it("kt.status with no witness configured any more: the \"default\" witness's row, whichever was written first", async () => {
    const witnesses = [
      { id: "w2", url: "https://w2.test/v1" },
      { id: "default", url: "https://witness.test/v1" },
    ];
    const w = await world({ ktExtra: { witnesses }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const report = (id: string, url: string, outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: id, witnessUrl: url, outcome }, GLOBAL);
    await report("w2", "https://w2.test/v1", { status: "config", reason: "secret" });
    await report("default", "https://witness.test/v1", { status: "ok", witnessSize: 0 });
    expect((await status(w)).relay).toMatchObject({ status: "config" });
    witnesses.length = 0;
    expect((await status(w)).relay).toMatchObject({ status: "ok" });
  });
});
