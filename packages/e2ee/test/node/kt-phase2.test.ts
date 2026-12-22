// Key Transparency phase 2 in `e2eeComponent` over the real engine (#195, #203): the witness's policy revision and
// cosignatures persisted in SQLite, the relay ordering policies by `revision`, several witnesses relayed to on their
// own (one down never holds the others back; their cosignatures served with the proofs), `kt.unblock` and the retry on
// a relaxed policy (an invalid step re-blocked, the witness never poisoned), one epoch over a witness's bounds never
// POSTed, and a backlog past 4,096 links relayed in bounded submissions.
import { DatabaseSync } from "node:sqlite";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { KT_LIMITS, ktLinkCost, ktWitnessPolicy, type KtProofBundle, type KtSubmission } from "../../src/kt/core.ts";
import { hex } from "../../src/crypto/bytes.ts";
import { linkRef, signingKeyId } from "../../src/sigchain.ts";
import { KT_COSIG_MAX_AGE_MS, signWitnessCosig, verifyWitnessCosig } from "../../src/kt/sth.ts";
import { verifyMerkleConsistency } from "../../src/kt/merkle.ts";
import { verifyUserWithKt } from "../../src/kt/verify.ts";
import { guarded } from "@freecorps/ember-server/turn-guard";
import { createReferenceWitness, httpWitness, memoryWitnessStorage, sqlWitnessStorage, witnessHttpHandler, type KeyTransparencyWitness, type WitnessSql } from "../../src/kt/witness.ts";

const KT_WITNESS_MAX_BODY = 32 * 1024 * 1024;
import { append, makeOrg, pub, signer } from "../chains.ts";
import { forgeEpoch, idpKeys, ktUser, newLog, T0 } from "../kt-world.ts";
import { as, GLOBAL, ORG, relay, SECRET, world, type W } from "./kt-app.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

/** The submission a relay POSTs (`init.body`), or null. */
const bodyOf = (init?: RequestInit): KtSubmission | null => (typeof init?.body === "string" ? (decodeJson(init.body) as KtSubmission) : null);
/** The verification cost of the links a POSTed submission carries. */
const costOf = (init?: RequestInit): number => {
  let n = 0;
  for (const e of bodyOf(init)?.epochs ?? []) for (const u of e.updates) for (const l of u.links) n += ktLinkCost(l);
  return n;
};
const pinOf = (k: ReturnType<typeof generateSigningKeyPair>) => hex(signingKeyId(pub(k)));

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

  it("a commit stopped at any of its writes keeps nothing (#493)", async () => {
    const wk = generateSigningKeyPair("classic");
    const ana = ktUser("ana");
    const log = newLog("users").setLinks("user", "ana", 1, ana.chain);
    log.publish([{ chain: "user", entity: "ana" }], T0);
    let cuts = 0;
    for (let at = 1; ; at++) {
      const { sql, tx } = sqlite();
      let left = Infinity;
      const cutting: WitnessSql = {
        exec(q, ...p) {
          if (!/^\s*SELECT\b/.test(q) && --left === 0) {
            // The platform commits what a killed transaction had written.
            expect(() => sql.exec("COMMIT")).toThrow("FOREIGN KEY constraint failed");
            throw new Error("killed");
          }
          return sql.exec(q, ...p);
        },
      };
      const storage = sqlWitnessStorage(cutting, tx);
      const w = createReferenceWitness({ storage, now: () => T0, idpKeys, witnessId: "w1", witnessKey: signer(wk) });
      await w.policy!();
      // The first one opens the guard.
      left = at + 1;
      const done = await w.submitCosigned!(log.submission(0)!).then(
        () => true,
        (e: Error) => (expect(e.message).toBe("killed"), false),
      );
      left = Infinity;
      expect((await storage.log("users")) !== null).toBe(done);
      if (done) break;
      cuts++;
    }
    expect(cuts).toBeGreaterThan(3);
  });

  it("a commit saved halfway: the witness refuses its storage at every start, its answers stop, and a new one admits the log from the start (#493)", async () => {
    const ana = ktUser("ana");
    const bea = ktUser("bea");
    const log = newLog("users").setLinks("user", "ana", 1, ana.chain).setLinks("user", "bea", 1, bea.chain);
    log.publish([{ chain: "user", entity: "ana" }], T0);
    const old = sqlite();
    const mk = ({ sql, tx }: ReturnType<typeof sqlite>) => createReferenceWitness({ storage: sqlWitnessStorage(sql, tx), now: () => T0 + 1000, idpKeys });
    await mk(old).submit(log.submission(0)!);
    // Half a commit: the log's new head without its entities, and the guard's mark.
    old.sql.exec("PRAGMA foreign_keys = OFF");
    old.sql.exec("UPDATE kt_w_logs SET tree_size = 2");
    old.sql.exec("UPDATE _ember_guard SET open = 1 WHERE one = 1");
    old.sql.exec("PRAGMA foreign_keys = ON");
    const refused = expect.objectContaining({ code: "KtWitnessStorageRefused", data: { reason: "half-saved" }, message: expect.stringContaining("start another witness") });
    for (let i = 0; i < 2; i++) expect(() => mk(old)).toThrow(refused);
    // Also when the rest of its Durable Object uses the guard, which turns the mark into its record.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    guarded({ sql: old.sql, transactionSync: old.tx }, "the test");
    expect(() => mk(old)).toThrow(refused);
    // Its clients see a witness that does not answer.
    const down = httpWitness("https://w.test", { fetch: async (u, init) => witnessHttpHandler(mk(old), { allowAnySubmitter: true })(new Request(u, init)) });
    await expect(down.highest("users")).rejects.toMatchObject({ code: "KtWitnessRequired", data: { reason: "unavailable" } });

    log.publish([{ chain: "user", entity: "bea" }], T0 + 500);
    const fresh = mk(sqlite());
    expect(await fresh.highest("users")).toBe(null);
    const whole = log.submission(0)!;
    expect(await fresh.submit(whole)).toEqual(whole.sth);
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
    // Submit ONLY cid's genesis (`init`, not `add_device`) and assert the stricter policy refuses genesis itself.
    const cid = ktUser("cid", w.t.now());
    await expect(as(w, "cid").mutation(w.api.chain.appendUser, { link: cid.chain[0] }, GLOBAL)).rejects.toThrow();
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
    // POSTs carrying more than the redeployed witness's bound (700): none, in any window.
    let overLimit = 0;
    let strict = false;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/submit")) {
        if (submitsDown) return Promise.reject(new Error("down"));
        posts++;
        if (strict && costOf(init) > 700) overLimit++;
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
    strict = true;
    submitsDown = false;
    await w.t.advance(120_000);
    const st = await status(w);
    expect(st.relay).toMatchObject({ status: "config", reason: "costPerSubmission" });
    // The first window (from the redeploy to `config`) POSTed nothing over the bound either.
    expect(overLimit).toBe(0);
    const before = posts;
    await w.t.advance(600_000);
    expect((await status(w)).relay).toMatchObject({ status: "config", reason: "costPerSubmission" });
    expect(posts).toBe(before);
    expect(overLimit).toBe(0);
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
    const report = (url: string, outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", policyKeyId: pinOf(k1), witnessUrl: url, outcome }, GLOBAL);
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

describe("the review of PR #208, second round (the component)", () => {
  const proofOf = (w: W, userId: string) => w.t.query(w.api.kt.userProof, { userId }, GLOBAL) as Promise<KtProofBundle>;
  const rawSubmission = (w: W, a: Record<string, unknown>) => w.t.query(w.api.kt.rawSubmission, { a: { logId: "users", ...a } }, GLOBAL) as Promise<KtSubmission | null>;
  const bytesOf = (sub: KtSubmission) => new TextEncoder().encode(encodeJson(sub)).length;

  it("relay rows are looked up by (logId, witnessId): 70 retired witnesses' rows never hide the active one", async () => {
    const witnesses: { id: string; url: string }[] = [];
    for (let i = 0; i < 70; i++) witnesses.push({ id: `r${i}`, url: `https://r${i}.test/v1` });
    const w = await world({ ktExtra: { witnesses }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const report = (id: string, url: string, outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: id, witnessUrl: url, outcome }, GLOBAL);
    for (const x of witnesses) await report(x.id, x.url, { status: "config", reason: "secret" });
    witnesses.length = 0;
    witnesses.push({ id: "live", url: "https://live.test/v1" });
    await report("live", "https://live.test/v1", { status: "ok", witnessSize: 0, policyReadAt: 1, policy: ktWitnessPolicy({ idpKeys, revision: 7 }) });
    const st = await status(w);
    expect(st.relays).toEqual([{ witnessId: "live", url: "https://live.test/v1", relay: expect.objectContaining({ status: "ok", policyRevision: 7 }) }]);
    // The batch sees that witness's policy: it publishes (no `policy` gate).
    await users(w, ["ana"]);
    await w.t.advance(5000);
    expect(await status(w)).toMatchObject({ treeSize: 2 });
  }, 60_000);

  it("another signing-key pin at the same witness id and URL has seen no policy: revisions start over", async () => {
    const k1 = generateSigningKeyPair("classic");
    const k2 = generateSigningKeyPair("classic");
    const U = "https://w1.test/v1";
    const witnesses = [{ id: "w1", url: U, key: pub(k1) }];
    const w = await world({ ktExtra: { witnesses, cosigRefreshMs: 0 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const report = (revision: number, policyKeyId: string) =>
      w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", witnessUrl: U, policyKeyId, outcome: { status: "ok", witnessSize: 0, policyReadAt: revision * 10, policy: ktWitnessPolicy({ idpKeys, revision }) } }, GLOBAL);
    await report(5, pinOf(k1));
    expect((await status(w)).relays[0]!.relay).toMatchObject({ policyRevision: 5 });
    witnesses[0]!.key = pub(k2);
    // The former pin's policy is no policy of the new one: the batch waits for it.
    await users(w, ["ana"]);
    await w.t.advance(5000);
    expect(await status(w)).toMatchObject({ treeSize: 0, gate: "policy" });
    // (The relay the gated batch asked for ran under the new pin: the former pin's policy is not kept for it.)
    expect((await status(w)).relays[0]!.relay?.policyRevision).toBeUndefined();
    // A late outcome of a relay under the former pin changes nothing.
    await report(9, pinOf(k1));
    expect((await status(w)).relays[0]!.relay?.policyRevision).toBeUndefined();
    // The new pin's first policy is taken, at a lower revision; the gated batch runs.
    await report(1, pinOf(k2));
    expect((await status(w)).relays[0]!.relay).toMatchObject({ policyRevision: 1 });
    await w.t.advance(5000);
    expect(await status(w)).toMatchObject({ treeSize: 2 });
  }, 60_000);

  it("a slow, earlier relay never replaces a later cosignature: the higher size, then the newer timestamp, by the pinned key", async () => {
    const k1 = generateSigningKeyPair("classic");
    const A = "https://a.test/v1";
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: A, key: pub(k1) }], cosigRefreshMs: 0 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const report = (outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", policyKeyId: pinOf(k1), witnessUrl: A, outcome }, GLOBAL);
    await report({ status: "ok", witnessSize: 0, policyReadAt: 1, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const sth = (await proofOf(w, "ana")).sth;
    expect(sth.treeSize).toBe(2);
    const at = w.t.now();
    const cosig = (timestamp: number, key = k1) => signWitnessCosig(sth, { witnessId: "w1", key: signer(key), timestamp });
    const later = cosig(at);
    await report({ status: "ok", witnessSize: 2, cosig: later, cosigSize: 2 });
    await report({ status: "ok", witnessSize: 2, cosig: cosig(at - 1000), cosigSize: 2 });
    expect((await proofOf(w, "ana")).cosigs).toEqual([later]);
    // A smaller size reported late (valid cosignature over the actual size-1 STH with a newer timestamp): the size-2 one stays.
    const sth1 = (await rawSubmission(w, { fromSize: 0, maxEpochs: 1 }))!.sth;
    expect(sth1.treeSize).toBe(1);
    const cosig1 = signWitnessCosig(sth1, { witnessId: "w1", key: signer(k1), timestamp: at + 1000 });
    expect(verifyWitnessCosig(sth1, cosig1, pub(k1), { witnessId: "w1" })).toBe(true);
    await report({ status: "ok", witnessSize: 1, cosig: cosig1, cosigSize: 1 });
    expect((await proofOf(w, "ana")).cosigs).toEqual([later]);
    // By another key than the pinned one: never kept.
    await report({ status: "ok", witnessSize: 2, cosig: cosig(at + 2000, generateSigningKeyPair("classic")), cosigSize: 2 });
    expect((await proofOf(w, "ana")).cosigs).toEqual([later]);
    // A newer one at the same size replaces it.
    const newer = cosig(at + 3000);
    await report({ status: "ok", witnessSize: 2, cosig: newer, cosigSize: 2 });
    expect((await proofOf(w, "ana")).cosigs).toEqual([newer]);
  }, 60_000);

  it("an idle log's bundled cosignature is refreshed, one chain per witness, never served expired", async () => {
    const k1 = generateSigningKeyPair("classic");
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys, witnessId: "w1", witnessKey: signer(k1) });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    let sthReads = 0;
    let up = true;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (!up) return Promise.reject(new Error("down"));
      if (new URL(u).pathname.endsWith("/sth")) sthReads++;
      return h(new Request(u, init));
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const fresh = async () => {
      const b = await proofOf(w, "ana");
      return (b.cosigs ?? []).filter((c) => verifyWitnessCosig(b.sth, c, pub(k1), { witnessId: "w1", now: w.t.now(), maxAgeMs: KT_COSIG_MAX_AGE_MS })).length;
    };
    expect(await fresh()).toBe(1);
    const reads = sthReads;
    for (let i = 0; i < 6; i++) {
      await w.t.advance(10 * 60_000);
      expect(await fresh()).toBe(1);
      // One refresh pending at most (never a chain per relay).
      expect(w.t.scheduled().filter((j) => j.fn.endsWith("kt:submit")).length).toBeLessThanOrEqual(1);
    }
    // Every 5 minutes for an hour: ~12 reads, nothing published meanwhile.
    expect(sthReads - reads).toBeGreaterThanOrEqual(10);
    expect(sthReads - reads).toBeLessThanOrEqual(14);
    expect((await status(w)).treeSize).toBe(2);
    // The witness goes quiet: once its last cosignature is past the clients' max age, the proof carries none (the
    // plain proof), never the expired one.
    up = false;
    await w.t.advance(KT_COSIG_MAX_AGE_MS + 60_000);
    const quiet = await proofOf(w, "ana");
    expect(quiet.sth.treeSize).toBe(2);
    expect(quiet.cosigs).toBeUndefined();
  }, 60_000);

  it("the refresh runs before the KEPT cosignature expires, even when the witness serves an old cached one", async () => {
    const k1 = generateSigningKeyPair("classic");
    // The install refreshes every 9 minutes; the witness would serve a cached cosignature for a day (capped at
    // `KT_COSIG_SERVE_MAX_MS`, 5 minutes).
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }], cosigRefreshMs: 9 * 60_000 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys, witnessId: "w1", witnessKey: signer(k1), cosigRefreshMs: 24 * 60 * 60_000 });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => h(new Request(u, init)));
    await users(w, ["ana"]);
    await w.t.advance(5000);
    // Every 30 s for 40 minutes: a cosignature a client takes is always served (a refresh scheduled 9 minutes after
    // reading a 9-minute-old cached one would leave the head without one for 8 minutes).
    for (let i = 0; i < 80; i++) {
      await w.t.advance(30_000);
      const b = await proofOf(w, "ana");
      expect(b.cosigs?.length, `at ${(i + 1) * 30} s`).toBe(1);
      expect(verifyWitnessCosig(b.sth, b.cosigs![0], pub(k1), { witnessId: "w1", now: w.t.now(), maxAgeMs: KT_COSIG_MAX_AGE_MS })).toBe(true);
    }
    // Just after each served cosignature expires (1 ms past it): a fresh one is already served.
    for (let i = 0; i < 6; i++) {
      const served = (await proofOf(w, "ana")).cosigs![0]!;
      await w.t.advance(served.timestamp + KT_COSIG_MAX_AGE_MS + 1 - w.t.now());
      const b = await proofOf(w, "ana");
      expect(b.cosigs?.length, `after expiry ${i}`).toBe(1);
      expect(b.cosigs![0]!.timestamp).toBeGreaterThan(served.timestamp);
      expect(verifyWitnessCosig(b.sth, b.cosigs![0], pub(k1), { witnessId: "w1", now: w.t.now(), maxAgeMs: KT_COSIG_MAX_AGE_MS })).toBe(true);
    }
  }, 120_000);

  it("a cosignature read already inside the margin (an old cached one) is read again at its expiry, not after", async () => {
    const k1 = generateSigningKeyPair("classic");
    const A = "https://w1.test/v1";
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: A, key: pub(k1) }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const report = (outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", policyKeyId: pinOf(k1), witnessUrl: A, outcome }, GLOBAL);
    await report({ status: "ok", witnessSize: 0, policyReadAt: 1, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const sth = (await proofOf(w, "ana")).sth;
    // A (custom) witness serves a cosignature 1 s from expiry.
    const old = signWitnessCosig(sth, { witnessId: "w1", key: signer(k1), timestamp: w.t.now() - KT_COSIG_MAX_AGE_MS + 1000 });
    const before = new Set(w.t.scheduled().map((j) => j.id));
    await report({ status: "ok", witnessSize: sth.treeSize, cosig: old, cosigSize: sth.treeSize });
    const refresh = w.t.scheduled().filter((j) => !before.has(j.id) && j.fn.endsWith("kt:submit") && (j.args as { witnessId?: string }).witnessId === "w1");
    expect(refresh.map((j) => j.runAt)).toEqual([old.timestamp + KT_COSIG_MAX_AGE_MS]);
  }, 60_000);

  it("each witness gets submissions under its OWN bounds: a strict one never shrinks another's", async () => {
    const SECRET2 = "kt-relay-secret-2-0123456789";
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1" }, { id: "w2", url: "https://w2.test/v1", secretEnv: "W2_SECRET" }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET, W2_SECRET: SECRET2 } });
    const now = () => w.t.now();
    const W1 = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, limits: { epochs: 1 } });
    const W2 = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    const h1 = witnessHttpHandler(W1, { base: "/v1", secret: SECRET });
    const h2 = witnessHttpHandler(W2, { base: "/v1", secret: SECRET2 });
    let w2up = false;
    const epochs: Record<string, number[]> = { "w1.test": [], "w2.test": [] };
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      const url = new URL(u);
      if (url.host === "w2.test" && !w2up && url.pathname.endsWith("/submit")) return Promise.reject(new Error("down"));
      if (url.pathname.endsWith("/submit")) epochs[url.host]!.push(bodyOf(init)?.epochs.length ?? 0);
      return (url.host === "w1.test" ? h1 : h2)(new Request(u, init));
    });
    for (const id of ["ana", "bob", "carol"]) {
      await users(w, [id]);
      await w.t.advance(5000);
    }
    const tree = (await status(w)).treeSize;
    expect(tree).toBeGreaterThanOrEqual(3);
    w2up = true;
    await w.t.advance(60_000);
    expect([(await W1.highest("users"))?.treeSize, (await W2.highest("users"))?.treeSize]).toEqual([tree, tree]);
    expect(Math.max(...epochs["w1.test"]!)).toBe(1);
    // w2's backlog went in submissions of several epochs (w1's bound of 1 never applied to it).
    expect(Math.max(...epochs["w2.test"]!)).toBeGreaterThan(1);
  }, 60_000);

  it("an epoch over the witness's updatesPerEpoch: the prefix before it is relayed, then `config` (never POSTed)", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    let current: KeyTransparencyWitness = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    let submitsDown = true;
    let limit = Infinity;
    let overLimit = 0;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/submit")) {
        if (submitsDown) return Promise.reject(new Error("down"));
        if ((bodyOf(init)?.epochs ?? []).some((e) => e.updates.length > limit)) overLimit++;
      }
      return witnessHttpHandler(current, { base: "/v1", secret: SECRET })(new Request(u, init));
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    await users(w, ["bob", "carol", "dan"]);
    await w.t.advance(5000);
    const all = (await rawSubmission(w, { fromSize: 0 }))!;
    const counts = all.epochs.map((e) => e.updates.length);
    const most = Math.max(...counts);
    expect(most).toBeGreaterThan(1);
    limit = most - 1;
    const first = counts.findIndex((n) => n > limit);
    expect(first).toBeGreaterThan(0);
    current = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, limits: { updatesPerEpoch: limit } });
    submitsDown = false;
    await w.t.advance(120_000);
    expect((await status(w)).relay).toMatchObject({ status: "config", reason: "updatesPerEpoch", witnessSize: first });
    expect((await current.highest("users"))!.treeSize).toBe(first);
    expect(overLimit).toBe(0);
  }, 60_000);

  it("the body as sent stays within the witness's maxBodyBytes: fewer epochs per POST, never a 413; one epoch over it is `config`", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    const storage = memoryWitnessStorage();
    const witness = createReferenceWitness({ storage, now, idpKeys });
    let submitsDown = true;
    let maxBodyBytes = KT_WITNESS_MAX_BODY;
    let tooLarge = 0;
    let posts = 0;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/submit")) {
        if (submitsDown) throw new Error("down");
        posts++;
      }
      const res = await witnessHttpHandler(witness, { base: "/v1", secret: SECRET, maxBodyBytes })(new Request(u, init));
      if (res.status === 413) tooLarge++;
      return res;
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    await users(w, ["bob"]);
    await w.t.advance(5000);
    const tree = (await status(w)).treeSize;
    expect(tree).toBeGreaterThanOrEqual(3);
    const singles: number[] = [];
    for (let i = 0; i < tree; i++) singles.push(bytesOf((await rawSubmission(w, { fromSize: i, maxEpochs: 1 }))!));
    const whole = bytesOf((await rawSubmission(w, { fromSize: 0 }))!);
    // One epoch alone over the limit: `config`, nothing POSTed.
    maxBodyBytes = Math.min(...singles) - 1;
    submitsDown = false;
    await w.t.advance(120_000);
    expect((await status(w)).relay).toMatchObject({ status: "config", reason: "maxBodyBytes" });
    expect([posts, tooLarge]).toEqual([0, 0]);
    // Each epoch fits, all of them together do not: relayed in smaller POSTs, never a 413.
    maxBodyBytes = Math.max(...singles);
    expect(whole).toBeGreaterThan(maxBodyBytes);
    await w.t.advance(60 * 60_000);
    expect((await witness.highest("users"))!.treeSize).toBe(tree);
    expect(posts).toBeGreaterThan(1);
    expect(tooLarge).toBe(0);
  }, 60_000);

  it("a witness whose /policy fails is checked under the policy KEPT for it: an epoch over its kept maxBodyBytes is `config`, never a 413", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    const witness = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    let submitsDown = true;
    let policyDown = false;
    let maxBodyBytes = KT_WITNESS_MAX_BODY;
    let tooLarge = 0;
    let posts = 0;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      const path = new URL(u).pathname;
      if (path.endsWith("/policy") && policyDown) throw new Error("down");
      if (path.endsWith("/submit")) {
        if (submitsDown) throw new Error("down");
        posts++;
      }
      const res = await witnessHttpHandler(witness, { base: "/v1", secret: SECRET, maxBodyBytes })(new Request(u, init));
      if (res.status === 413) tooLarge++;
      return res;
    });
    await users(w, ["ana", "bob"]);
    await w.t.advance(5000);
    const tree = (await status(w)).treeSize;
    expect(tree).toBeGreaterThanOrEqual(2);
    const singles: number[] = [];
    for (let i = 0; i < tree; i++) singles.push(bytesOf((await rawSubmission(w, { fromSize: i, maxEpochs: 1 }))!));
    // The witness's limit drops below any epoch; the relay reads (and keeps) that policy while submissions still fail.
    maxBodyBytes = Math.min(...singles) - 1;
    await w.t.advance(120_000);
    expect((await status(w)).relay).toMatchObject({ policyRevision: 2 });
    // Then its `/policy` fails and submissions get through: the kept policy decides, nothing is POSTed.
    policyDown = true;
    submitsDown = false;
    await w.t.advance(120_000);
    expect((await status(w)).relay).toMatchObject({ status: "config", reason: "maxBodyBytes" });
    expect([posts, tooLarge]).toEqual([0, 0]);
    // The log stays idle; the witness's `/policy` comes back with a larger limit: the relay re-reads it on its own
    // (backoff) and the backlog goes through.
    maxBodyBytes = KT_WITNESS_MAX_BODY;
    policyDown = false;
    for (let i = 0; i < 4; i++) await w.t.advance(15 * 60_000);
    expect((await witness.highest("users"))!.treeSize).toBe(tree);
    expect(tooLarge).toBe(0);
  }, 60_000);
});

describe("the review of PR #208, third round (the component)", () => {
  const proofOf = (w: W, userId: string) => w.t.query(w.api.kt.userProof, { userId }, GLOBAL) as Promise<KtProofBundle>;

  it("creator confirmations are scoped to the current witness pin: replacing a witness at the same (id, url) with a new key re-confirms", async () => {
    const k1 = generateSigningKeyPair("classic");
    const k2 = generateSigningKeyPair("classic");
    const URL_ = "https://w1.test/v1";
    const witnesses = [{ id: "w1", url: URL_, key: pub(k1) }];
    const w = await world({ ktExtra: { witnesses, cosigRefreshMs: 0 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    const W1 = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, witnessId: "w1", witnessKey: signer(k1) });
    const W2 = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, witnessId: "w1", witnessKey: signer(k2) });
    let active: KeyTransparencyWitness = W1;
    let entityUp = true;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (!entityUp && new URL(u).pathname.endsWith("/entity")) return Promise.reject(new Error("down"));
      return witnessHttpHandler(active, { base: "/v1", secret: SECRET })(new Request(u, init));
    });
    const [ana] = await users(w, ["ana"]);
    await w.t.advance(5000);
    expect((await W1.highest("users"))?.treeSize).toBe(2);
    await w.t.syncReplicas();
    // Publish org1 under pin k1: creator confirmation for ana is stored under pin k1.
    const org1 = makeOrg("acme", ana!);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org1.chain[0] }, ORG);
    for (let i = 0; i < 6; i++) await w.t.advance(10_000);
    expect((await W1.highest("org:acme"))?.treeSize).toBe(1);
    // Operator replaces the witness at the SAME (id, url) with a new pinned key k2 and EMPTY storage.
    witnesses[0]!.key = pub(k2);
    active = W2;
    entityUp = false;
    // A reset of org:acme (gen 2, seq 1) naming ana as creator hits the SAME log's kt_creators table where k1's confirmation lives!
    const root2 = generateSigningKeyPair("classic");
    const reset = append([], "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(ana!.master), replaces: linkRef(org1.chain[0]!, "org"), approvers: [] }, [signer(root2), signer(ana!.master)], { chainGen: 2, seq: 1, prevHash: null });
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: reset }, ORG);
    const orgStatus = () => w.t.query(w.api.kt.status, { logId: "org:acme" }, ORG) as Promise<{ treeSize: number; waiting: { creatorUserId: string }[]; relay: Relay }>;
    // Fetch k2's policy first, then advance: the old confirmation under k1 must NOT count for k2, so org:acme waits instead of publishing an epoch W2 would refuse with `creator`.
    for (let i = 0; i < 6; i++) await w.t.advance(30_000);
    expect(await orgStatus()).toMatchObject({ treeSize: 1, waiting: [{ creatorUserId: "ana" }] });
    // Now W2 learns ana's chain and `/entity` comes back: W2 confirms ana under k2, org:acme publishes and W2 admits it cleanly.
    const usersSub = (await w.t.query(w.api.kt.rawSubmission, { a: { logId: "users", fromSize: 0 } }, GLOBAL)) as KtSubmission;
    await W2.submit(usersSub);
    entityUp = true;
    for (let i = 0; i < 8; i++) await w.t.advance(5 * 60_000);
    expect(await orgStatus()).toMatchObject({ treeSize: 2, waiting: [] });
    expect((await W2.highest("org:acme"))?.treeSize).toBe(2);
  }, 60_000);

  it("historical epochs are packed under the witness's aggregate costPerSubmission even when below publication minimum (e.g. costPerSubmission: 1)", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    let current: KeyTransparencyWitness = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys });
    let submitsDown = true;
    let strict = false;
    const postedCosts: number[] = [];
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/submit")) {
        if (submitsDown) return Promise.reject(new Error("down"));
        if (strict) postedCosts.push(costOf(init));
      }
      return witnessHttpHandler(current, { base: "/v1", secret: SECRET })(new Request(u, init));
    });
    // Publish two single-link cost-1 epochs (ana init, bob init), then a cost-2 epoch (ana add_device has 2 sigs).
    const ana = ktUser("ana", w.t.now());
    const bob = ktUser("bob", w.t.now());
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[0] }, GLOBAL);
    await w.t.advance(5000);
    await as(w, "bob").mutation(w.api.chain.appendUser, { link: bob.chain[0] }, GLOBAL);
    await w.t.advance(5000);
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[1] }, GLOBAL);
    await w.t.advance(5000);
    expect((await status(w)).treeSize).toBe(3);
    // Witness is redeployed with costPerSubmission: 1 (< KT_MAX_LINK_COST, so publication gate stays `limits`).
    current = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys, limits: { costPerSubmission: 1 } });
    strict = true;
    submitsDown = false;
    await w.t.advance(120_000);
    // The two cost-1 historical epochs are packed ONE AT A TIME (never combined to cost 2!) and admitted;
    // the cost-2 third epoch is NOT POSTed and reported as `config` (`costPerSubmission`).
    expect((await current.highest("users"))?.treeSize).toBe(2);
    expect(postedCosts).toEqual([1, 1]);
    expect((await status(w)).relay).toMatchObject({ status: "config", reason: "costPerSubmission", witnessSize: 2 });
    // New publications remain gated by `limits`.
    const cid = ktUser("cid", w.t.now());
    await as(w, "cid").mutation(w.api.chain.appendUser, { link: cid.chain[0] }, GLOBAL);
    await w.t.advance(5000);
    expect((await status(w)).gate).toBe("limits");
  }, 60_000);

  it("cosignature refresh continues on schedule when a caught-up witness has a policy mismatch (extra IdP issuer), and never refreshes a diverged head", async () => {
    const k1 = generateSigningKeyPair("classic");
    const extraIdp = generateSigningKeyPair("classic");
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const now = () => w.t.now();
    // Witness advertises an extra IdP issuer: policy mismatch (`config`), but accepts all epochs and returns valid cosigs.
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now, idpKeys: { ...idpKeys, "https://extra.idp.test": pub(extraIdp) }, witnessId: "w1", witnessKey: signer(k1) });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => h(new Request(u, init)));
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const fresh = async () => {
      const b = await proofOf(w, "ana");
      return (b.cosigs ?? []).filter((c) => verifyWitnessCosig(b.sth, c, pub(k1), { witnessId: "w1", now: w.t.now(), maxAgeMs: KT_COSIG_MAX_AGE_MS })).length;
    };
    expect(await status(w)).toMatchObject({ treeSize: 2, relay: { status: "config", mismatch: "idpKeys", witnessSize: 2 } });
    expect(await fresh()).toBe(1);
    // Over an hour of idle time: mismatch stays visible, cosig keeps refreshing on schedule (never expires past maxAgeMs!).
    for (let i = 0; i < 6; i++) {
      await w.t.advance(10 * 60_000);
      expect(await fresh()).toBe(1);
      expect((await status(w)).relay).toMatchObject({ status: "config", mismatch: "idpKeys", witnessSize: 2 });
      expect(w.t.scheduled().filter((j) => j.fn.endsWith("kt:submit")).length).toBeLessThanOrEqual(1);
    }
    // Diverged head: never refreshes cosignatures.
    const sth = (await proofOf(w, "ana")).sth;
    const c = signWitnessCosig(sth, { witnessId: "w1", key: signer(k1), timestamp: w.t.now() });
    // A refresh every minute, a backoff at attempt 10 of 1,024 s: a refresh would bring the retry forward.
    const divW = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }], cosigRefreshMs: 60_000 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const at = divW.t.now();
    await divW.t.mutation(divW.api.kt.relayed, { logId: "users", attempt: 10, witnessId: "w1", witnessUrl: "https://w1.test/v1", policyKeyId: pinOf(k1), outcome: { status: "diverged", reason: "ahead", witnessSize: 5, cosig: c, cosigSize: 5 } }, GLOBAL);
    expect((await status(divW)).relay).toMatchObject({ status: "diverged", reason: "ahead" });
    // Backoff only (its full delay), no cosignature refresh.
    expect(divW.t.scheduled().filter((j) => j.fn.endsWith("kt:submit")).map((j) => j.runAt - at)).toEqual([1_024_000]);
  }, 60_000);

  it("config.kt.cosigRefreshMs above KT_COSIG_MAX_AGE_MS is clamped so idle cosigs still refresh within max age", async () => {
    const k1 = generateSigningKeyPair("classic");
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }], cosigRefreshMs: 24 * 60 * 60_000 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys, witnessId: "w1", witnessKey: signer(k1) });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    let sthReads = 0;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (new URL(u).pathname.endsWith("/sth")) sthReads++;
      return h(new Request(u, init));
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const before = sthReads;
    // Advancing by KT_COSIG_MAX_AGE_MS + 1 s triggers the clamped refresh (rather than waiting 24 hours).
    await w.t.advance(KT_COSIG_MAX_AGE_MS + 1000);
    expect(sthReads).toBeGreaterThan(before);
    const b = await proofOf(w, "ana");
    expect((b.cosigs ?? []).some((c) => verifyWitnessCosig(b.sth, c, pub(k1), { witnessId: "w1", now: w.t.now(), maxAgeMs: KT_COSIG_MAX_AGE_MS }))).toBe(true);
  }, 60_000);

  it("invalid witness lists (empty id/url or duplicate ids) are rejected rather than silently skipping the policy gate", async () => {
    await expect(world({ ktExtra: { witnesses: [{ id: "", url: "https://w1.test/v1" }] } })).rejects.toThrow();
    await expect(world({ ktExtra: { witnesses: [{ id: "w1", url: "" }] } })).rejects.toThrow();
    const dup = await world({
      ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1" }, { id: "w1", url: "https://w2.test/v1" }] },
      env: { EMBER_KT_WITNESS_SECRET: SECRET },
    });
    await expect(status(dup)).rejects.toThrow();
  });
});

describe("the review of PR #208, fourth round (the component)", () => {
  it("the app serves consistency proofs: the directory's log to anyone, an org's log to its members only", async () => {
    const w = await world();
    const [ana] = await users(w, ["ana"]);
    await w.t.finishScheduled();
    await users(w, ["bob"]);
    await w.t.finishScheduled();
    const small = ((await w.t.query(w.api.kt.rawSubmission, { a: { logId: "users", fromSize: 0, maxEpochs: 1 } }, GLOBAL)) as KtSubmission).sth;
    const big = ((await w.t.query(w.api.kt.userProof, { userId: "bob" }, GLOBAL)) as KtProofBundle).sth;
    expect(big.treeSize).toBeGreaterThan(small.treeSize);
    const proof = (await w.t.query(w.api.kt.userConsistency, { userId: "bob", from: small.treeSize, to: big.treeSize }, GLOBAL)) as Uint8Array[];
    expect(verifyMerkleConsistency(small.treeSize, big.treeSize, small.logRoot, big.logRoot, proof)).toBe(true);
    // The org's log: its members.
    await w.t.syncReplicas();
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: makeOrg("acme", ana!).chain[0] }, ORG);
    await w.t.finishScheduled();
    const size = ((await w.t.query(w.api.kt.status, { logId: "org:acme" }, ORG)) as { treeSize: number }).treeSize;
    expect(size).toBeGreaterThan(0);
    expect(Array.isArray(await as(w, "ana").query(w.api.kt.orgConsistency, { from: size, to: size }, ORG))).toBe(true);
    await expect(as(w, "eve").query(w.api.kt.orgConsistency, { from: size, to: size }, ORG)).rejects.toThrow();
  }, 60_000);
});

describe("the review of PR #208, fifth round (the component)", () => {
  const proofOf = (w: W, userId: string) => w.t.query(w.api.kt.userProof, { userId }, GLOBAL) as Promise<KtProofBundle>;

  it("a kt.relayed report naming no pin changes nothing for a pinned witness (a relay from before the pin)", async () => {
    const k1 = generateSigningKeyPair("classic");
    const A = "https://w1.test/v1";
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: A, key: pub(k1) }], cosigRefreshMs: 0 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const outcome = { status: "ok", witnessSize: 0, policyReadAt: 1, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) };
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", witnessUrl: A, outcome }, GLOBAL);
    expect((await status(w)).relays[0]!.relay?.policyRevision).toBeUndefined();
    // The batch still waits for the pinned witness's own policy.
    await users(w, ["ana"]);
    await w.t.advance(5000);
    expect(await status(w)).toMatchObject({ treeSize: 0, gate: "policy" });
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", witnessUrl: A, policyKeyId: pinOf(k1), outcome }, GLOBAL);
    expect((await status(w)).relays[0]!.relay).toMatchObject({ policyRevision: 1 });
  }, 60_000);

  it("a future-dated cosignature (a witness clock ahead) is never served, and never keeps out or displaces a usable one", async () => {
    const k1 = generateSigningKeyPair("classic");
    const A = "https://w1.test/v1";
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: A, key: pub(k1) }], cosigRefreshMs: 0 }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const report = (outcome: Record<string, unknown>) => w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, witnessId: "w1", policyKeyId: pinOf(k1), witnessUrl: A, outcome }, GLOBAL);
    await report({ status: "ok", witnessSize: 0, policyReadAt: 1, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const sth = (await proofOf(w, "ana")).sth;
    const cosig = (timestamp: number) => signWitnessCosig(sth, { witnessId: "w1", key: signer(k1), timestamp });
    const ahead = cosig(w.t.now() + 60 * 60_000);
    await report({ status: "ok", witnessSize: sth.treeSize, cosig: ahead, cosigSize: sth.treeSize });
    // Kept (nothing better), never served: a client would refuse it.
    expect((await proofOf(w, "ana")).cosigs).toBeUndefined();
    // The witness's clock is fixed: its usable cosignature replaces the future-dated one, though older.
    const good = cosig(w.t.now());
    await report({ status: "ok", witnessSize: sth.treeSize, cosig: good, cosigSize: sth.treeSize });
    expect((await proofOf(w, "ana")).cosigs).toEqual([good]);
    // A future-dated one later never displaces it.
    await report({ status: "ok", witnessSize: sth.treeSize, cosig: cosig(w.t.now() + 60 * 60_000), cosigSize: sth.treeSize });
    expect((await proofOf(w, "ana")).cosigs).toEqual([good]);
    // Within the clients' skew, a newer one still replaces it.
    const newer = cosig(w.t.now() + 60_000);
    await report({ status: "ok", witnessSize: sth.treeSize, cosig: newer, cosigSize: sth.treeSize });
    expect((await proofOf(w, "ana")).cosigs).toEqual([newer]);
  }, 60_000);
});

describe("the review of PR #208, seventh round (the component)", () => {
  const proofOf = (w: W, userId: string) => w.t.query(w.api.kt.userProof, { userId }, GLOBAL) as Promise<KtProofBundle>;

  it("a witness that acknowledges ANOTHER statement at the submitted size is a divergence, its cosignature never kept", async () => {
    const k1 = generateSigningKeyPair("classic");
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys, witnessId: "w1", witnessKey: signer(k1) });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    let forged = 0;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (!new URL(u).pathname.endsWith("/submit")) return h(new Request(u, init));
      // The witness (its key) answers with another log's STH at the very size submitted, cosigned.
      const target = bodyOf(init)!.sth.treeSize;
      const other = newLog("users");
      while ((other.state()?.treeSize ?? 0) < target) forgeEpoch(other, [], T0);
      const sth = other.state()!.sth!;
      forged++;
      return new Response(encodeJson({ ok: true, sth, cosig: signWitnessCosig(sth, { witnessId: "w1", key: signer(k1), timestamp: w.t.now() }) }), { status: 200, headers: { "content-type": "application/json" } });
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    expect(forged).toBeGreaterThan(0);
    expect((await status(w)).relay).toMatchObject({ status: "diverged", reason: "equivocation" });
    expect((await proofOf(w, "ana")).cosigs).toBeUndefined();
  }, 60_000);
});

describe("the review of PR #208, eighth round (the component)", () => {
  it("a witness acknowledging the submitted statement under ANOTHER log id is a divergence, never progress", async () => {
    const k1 = generateSigningKeyPair("classic");
    const w = await world({ ktExtra: { witnesses: [{ id: "w1", url: "https://w1.test/v1", key: pub(k1) }] }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys, witnessId: "w1", witnessKey: signer(k1) });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    let forged = 0;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (!new URL(u).pathname.endsWith("/submit")) return h(new Request(u, init));
      // The very statement submitted (size, roots, time, key), only its log id changed, cosigned by the witness.
      const sth = { ...bodyOf(init)!.sth, logId: "org:other" };
      forged++;
      return new Response(encodeJson({ ok: true, sth, cosig: signWitnessCosig(sth, { witnessId: "w1", key: signer(k1), timestamp: w.t.now() }) }), { status: 200, headers: { "content-type": "application/json" } });
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    expect(forged).toBeGreaterThan(0);
    expect((await status(w)).relay).toMatchObject({ status: "diverged", reason: "equivocation" });
    expect(((await w.t.query(w.api.kt.userProof, { userId: "ana" }, GLOBAL)) as KtProofBundle).cosigs).toBeUndefined();
  }, 60_000);
});

describe("the review of PR #208, eleventh round (the component)", () => {
  it("an OLDER policy answer (below the revision kept) never plans a submission: the kept policy's bounds do", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    let replayOld = false;
    let replayed = 0;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      const res = await h(new Request(u, init));
      if (!replayOld || !new URL(u).pathname.endsWith("/policy")) return res;
      replayed++;
      // A replayed, older answer: revision 0 and a bound no epoch fits.
      const body = decodeJson(await res.text()) as { policy: Record<string, unknown> };
      body.policy = { ...body.policy, revision: 0, costPerSubmission: 1 };
      return new Response(encodeJson(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const kept = (await status(w)).relay?.policyRevision;
    expect(kept).toBeGreaterThan(0);
    const before = (await W.highest("users"))!.treeSize;
    expect(before).toBe((await status(w)).treeSize);
    replayOld = true;
    await users(w, ["bob"]);
    await w.t.advance(30_000);
    const st = await status(w);
    // The relay did read the older answer, and still advanced the witness past where it was.
    expect(replayed).toBeGreaterThan(0);
    expect(st.treeSize).toBeGreaterThan(before);
    expect(st.relay).toMatchObject({ status: "ok", policyRevision: kept });
    expect((await W.highest("users"))!.treeSize).toBe(st.treeSize);
  }, 60_000);

  it("removing the last witness: its pending retry runs a batch, the gated links are published without a new append", async () => {
    const witnesses = [{ id: "w1", url: "https://w1.test/v1" }];
    const w = await world({ ktExtra: { witnesses }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    await users(w, ["ana"]);
    await w.t.advance(5000);
    // Its policy was never seen: the batch waits for it.
    expect(await status(w)).toMatchObject({ treeSize: 0, gate: "policy" });
    witnesses.length = 0;
    await w.t.advance(60_000);
    expect((await status(w)).treeSize).toBeGreaterThan(0);
  }, 60_000);

  it("a former URL's pending backoff never delays asking the witness's NEW URL for its policy", async () => {
    const A = "https://a.test/v1";
    const B = "https://b.test/v1";
    const witnesses = [{ id: "w1", url: A }];
    const w = await world({ ktExtra: { witnesses }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    let aDown = false;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => (new URL(u).host === "a.test" && aDown ? Promise.reject(new Error("down")) : h(new Request(u, init))));
    await users(w, ["ana"]);
    await w.t.advance(5000);
    const tree = (await status(w)).treeSize;
    expect(tree).toBeGreaterThan(0);
    // A has been down a long time: its next retry is an hour out.
    aDown = true;
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 12, witnessId: "w1", witnessUrl: A, outcome: { status: "unavailable" } }, GLOBAL);
    expect((await status(w)).relays[0]!.relay?.retryAt).toBe(w.t.now() + 60 * 60_000);
    // The operator moves it to B (healthy, never seen: its policy gates the batch): the batch asks B right away.
    witnesses[0]!.url = B;
    await users(w, ["bob"]);
    await w.t.advance(30_000);
    const st = await status(w);
    expect(st.gate).toBe(null);
    expect(st.treeSize).toBeGreaterThan(tree);
  }, 60_000);
});

describe("the review of PR #208, fifteenth round (the component)", () => {
  it("every witness removed: an org's first link waiting for its creator is published as in an install without witnesses", async () => {
    const witnesses = [{ id: "w1", url: "https://w1.test/v1" }];
    const w = await world({ ktExtra: { witnesses }, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const W = createReferenceWitness({ storage: memoryWitnessStorage(), now: () => w.t.now(), idpKeys });
    const h = witnessHttpHandler(W, { base: "/v1", secret: SECRET });
    // The witness admits the directory but never answers `GET /entity`: the org's creator is never confirmed.
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => (new URL(u).pathname.endsWith("/entity") ? Promise.reject(new Error("down")) : h(new Request(u, init))));
    const [ana] = await users(w, ["ana"]);
    await w.t.advance(5000);
    await w.t.syncReplicas();
    const org = () => w.t.query(w.api.kt.status, { logId: "org:acme" }, ORG) as Promise<{ treeSize: number; waiting: unknown[] }>;
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: makeOrg("acme", ana!).chain[0] }, ORG);
    for (let i = 0; i < 4; i++) await w.t.advance(30_000);
    expect(await org()).toMatchObject({ treeSize: 0, waiting: [{ creatorUserId: "ana" }] });
    // The operator removes every witness (its deploy config): the log is now one without witnesses, whose org first
    // links never waited for a confirmation; the step goes back to the batch, which publishes it.
    witnesses.length = 0;
    for (let i = 0; i < 8; i++) await w.t.advance(5 * 60_000);
    expect(await org()).toMatchObject({ treeSize: 1, waiting: [] });
  }, 60_000);
});
