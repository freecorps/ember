// Key Transparency phase 2, the review of PR #208: the append gates and `kt.unblock` of `kt/log.ts` over a fake
// component database (the functions read and write through `ctx.db` only): with several witnesses, an issuer key a
// seen witness lacks refuses the append; the org valve needs EVERY configured witness seen taking it; a superseded hold
// is never requeued; an expired `legacyUntil` is no relaxation. Runs in Node and in workerd (no Node API).
import { describe, expect, it } from "vitest";
import { ktWitnessPolicy, type KtWitnessPolicy } from "../src/kt/core.ts";
import { ktAssertionRefused, ktFunctions, ktPolicyRelaxed, ktUnblockRows, ktValveRefused, witnessesOf } from "../src/kt/log.ts";
import { parseSigchainLink, signingKeyId } from "../src/sigchain.ts";
import { generateSigningKeyPair } from "../src/crypto/index.ts";
import { KT_COSIG_MAX_AGE_MS, signWitnessCosig } from "../src/kt/sth.ts";
import { hex } from "../src/crypto/bytes.ts";
import { pub, signer } from "./chains.ts";
import { idpKeys, ktUser, ScriptedLog, T0 } from "./kt-world.ts";

type Doc = Record<string, unknown> & { _id: string; _table: string };

/** The few `ctx.db` calls `kt/log.ts` makes, over an array (index ranges: equality only; insertion order). */
function fakeDb() {
  const docs: Doc[] = [];
  let n = 0;
  // A missing id is a test bug, never a silent write: splice(-1) would drop the last doc, docs[-1] would add a key.
  const at = (id: string) => {
    const i = docs.findIndex((d) => d._id === id);
    if (i < 0) throw new Error(`fakeDb: no document ${id}`);
    return i;
  };
  const query = (table: string) => {
    const eqs: [string, unknown][] = [];
    const run = () => docs.filter((d) => d._table === table && eqs.every(([k, v]) => d[k] === v));
    const q = {
      withIndex(_name: string, f?: (r: { eq(k: string, v: unknown): unknown }) => unknown) {
        const r = {
          eq(k: string, v: unknown) {
            eqs.push([k, v]);
            return r;
          },
        };
        f?.(r);
        return q;
      },
      order: () => q,
      first: () => run()[0] ?? null,
      take: (k: number) => run().slice(0, k),
      collect: () => run(),
    };
    return q;
  };
  return {
    docs,
    of: (table: string) => docs.filter((d) => d._table === table),
    query,
    insert(table: string, doc: Record<string, unknown>) {
      const _id = `${table}:${n++}`;
      docs.push({ ...doc, _id, _table: table });
      return _id;
    },
    patch: (id: string, p: Record<string, unknown>) => void Object.assign(docs[at(id)]!, p),
    replace: (id: string, d: Record<string, unknown>) => void (docs[at(id)] = { ...d, _id: id, _table: docs[at(id)]!._table }),
    delete: (id: string) => void docs.splice(at(id), 1),
  };
}

const W1 = "https://w1.test/v1";
const W2 = "https://w2.test/v1";
const two = { idpKeys, witnesses: [{ id: "w1", url: W1 }, { id: "w2", url: W2 }] };
const one = { idpKeys, witnessUrl: W1 };

function ctxOf(kt: Record<string, unknown>) {
  const db = fakeDb();
  const jobs: { fn: string; args: unknown }[] = [];
  const ctx = { db, now: T0, component: { config: { kt } }, scheduler: { runAfter: (_ms: number, fn: string, args: unknown) => void jobs.push({ fn, args }) } };
  /** What `kt.relayed` keeps for a witness: its policy, from that URL. */
  const seen = (witnessId: string | undefined, url: string, policy: KtWitnessPolicy) => db.insert("kt_relay", { logId: "users", ...(witnessId ? { witnessId } : {}), at: T0, status: "ok", attempt: 0, policy, policyUrl: url });
  return { ctx, db, jobs, seen };
}

describe("the append's issuer-key gate with several witnesses (#208 review)", () => {
  const init = parseSigchainLink(ktUser("ana").chain[0]!, "user");

  it("a seen witness that holds no key for the issuer refuses the append, as one with another key does", () => {
    const { ctx, seen } = ctxOf(two);
    seen("w1", W1, ktWitnessPolicy({ idpKeys, revision: 1 }));
    // w2 not seen yet: judged once seen (the batch waits for its policy), as with one witness.
    expect(ktAssertionRefused(ctx, init, "users")).toBe(false);
    seen("w2", W2, ktWitnessPolicy({ revision: 1 }));
    expect(ktAssertionRefused(ctx, init, "users")).toBe(true);
  });

  it("both seen with the issuer's key: admitted; a policy kept from a witness's former URL says nothing", () => {
    const { ctx, seen } = ctxOf(two);
    seen("w1", W1, ktWitnessPolicy({ idpKeys, revision: 1 }));
    seen("w2", "https://old.test/v1", ktWitnessPolicy({ revision: 1 }));
    expect(ktAssertionRefused(ctx, init, "users")).toBe(false);
    const b = ctxOf(two);
    b.seen("w1", W1, ktWitnessPolicy({ idpKeys, revision: 1 }));
    b.seen("w2", W2, ktWitnessPolicy({ idpKeys, revision: 1 }));
    expect(ktAssertionRefused(b.ctx, init, "users")).toBe(false);
  });

  it("one witness: its policy without the issuer's key refuses; not seen yet admits (the README's pairing)", () => {
    const { ctx, seen } = ctxOf(one);
    expect(ktAssertionRefused(ctx, init, "users")).toBe(false);
    seen(undefined, W1, ktWitnessPolicy({ revision: 1 }));
    expect(ktAssertionRefused(ctx, init, "users")).toBe(true);
  });
});

describe("the org valve with several witnesses (#208 review)", () => {
  const valve = ktWitnessPolicy({ idpKeys, orgResetWithoutQuorum: true, revision: 1 });
  const closed = ktWitnessPolicy({ idpKeys, revision: 1 });

  it("fails closed until EVERY configured witness was seen taking it", () => {
    const { ctx, seen } = ctxOf(two);
    expect(ktValveRefused(ctx, "users")).toBe(true);
    seen("w1", W1, valve);
    expect(ktValveRefused(ctx, "users")).toBe(true);
    seen("w2", W2, closed);
    expect(ktValveRefused(ctx, "users")).toBe(true);
    const b = ctxOf(two);
    b.seen("w1", W1, valve);
    b.seen("w2", "https://old.test/v1", valve);
    // (w2's policy came from its former URL: not seen)
    expect(ktValveRefused(b.ctx, "users")).toBe(true);
    const c = ctxOf(two);
    c.seen("w1", W1, valve);
    c.seen("w2", W2, valve);
    expect(ktValveRefused(c.ctx, "users")).toBe(false);
  });

  it("one witness: unknown is allowed, a policy without the valve refuses", () => {
    const { ctx, seen } = ctxOf(one);
    expect(ktValveRefused(ctx, "users")).toBe(false);
    seen(undefined, W1, closed);
    expect(ktValveRefused(ctx, "users")).toBe(true);
    const b = ctxOf(one);
    b.seen(undefined, W1, valve);
    expect(ktValveRefused(b.ctx, "users")).toBe(false);
  });
});

describe("kt.unblock never requeues a superseded hold (#208 review)", () => {
  const entry = { latestSigchainHash: new Uint8Array(32), entryTimestamp: T0, genTimestamp: T0 };

  it("a hold below the entity's mapped generation is dropped, not requeued; a live one is", () => {
    const { ctx, db, jobs } = ctxOf(one);
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
    db.insert("kt_entries", { logId: "users", chain: "user", entity: "ana", chainGen: 2, latestSeq: 1, ...entry });
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "bob", chainGen: 2, seq: 1, reason: "assertion", at: T0 });
    db.insert("kt_entries", { logId: "users", chain: "user", entity: "bob", chainGen: 1, latestSeq: 3, ...entry });
    // At the mapped generation, at or below the mapped seq: superseded too.
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "cid", chainGen: 1, seq: 2, reason: "assertion", at: T0 });
    db.insert("kt_entries", { logId: "users", chain: "user", entity: "cid", chainGen: 1, latestSeq: 2, ...entry });
    expect(ktUnblockRows(ctx, { logId: "users", chain: "user", entity: "ana" })).toEqual({ unblocked: 0, entities: [] });
    expect(db.of("kt_pending")).toEqual([]);
    expect(db.of("kt_blocked").map((b) => b.entity)).toEqual(["bob", "cid"]);
    expect(jobs).toEqual([]);
    // In bulk: the live hold only.
    expect(ktUnblockRows(ctx, { logId: "users", reason: "assertion" })).toEqual({ unblocked: 1, entities: [{ chain: "user", entity: "bob" }] });
    expect(db.of("kt_pending").map((p) => [p.entity, p.prio])).toEqual([["bob", 0]]);
    expect(db.of("kt_blocked")).toEqual([]);
    expect(jobs).toHaveLength(1);
  });

  it("only the hold of the entity (and chain) asked for, with its compare-and-set", () => {
    const { ctx, db } = ctxOf(one);
    db.insert("kt_blocked", { logId: "users", chain: "org", entity: "ana", chainGen: 1, seq: 1, reason: "links", at: T0 });
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
    expect(ktUnblockRows(ctx, { logId: "users", chain: "user", entity: "ana", expectedChainGen: 2 }).unblocked).toBe(0);
    expect(ktUnblockRows(ctx, { logId: "users", chain: "user", entity: "ana", expectedChainGen: 1, expectedSeq: 1 })).toEqual({ unblocked: 1, entities: [{ chain: "user", entity: "ana" }] });
    expect(db.of("kt_blocked").map((b) => [b.chain, b.entity])).toEqual([["org", "ana"]]);
  });
});

describe("ktPolicyRelaxed: legacyUntil only relaxes into the future (#208 review)", () => {
  const p = (o: Parameters<typeof ktWitnessPolicy>[0]) => ktWitnessPolicy({ idpKeys, revision: 1, ...o });
  it("a new or later window still ahead of now relaxes; an expired one does not", () => {
    expect(ktPolicyRelaxed(p({}), p({ legacyUntil: T0 + 1 }), T0)).toBe(true);
    expect(ktPolicyRelaxed(p({}), p({ legacyUntil: T0 - 1 }), T0)).toBe(false);
    expect(ktPolicyRelaxed(p({}), p({ legacyUntil: T0 }), T0)).toBe(false);
    expect(ktPolicyRelaxed(p({ legacyUntil: T0 - 10 }), p({ legacyUntil: T0 - 1 }), T0)).toBe(false);
    expect(ktPolicyRelaxed(p({ legacyUntil: T0 - 10 }), p({ legacyUntil: T0 + 10 }), T0)).toBe(true);
    expect(ktPolicyRelaxed(p({ legacyUntil: T0 + 10 }), p({ legacyUntil: T0 + 10 }), T0)).toBe(false);
    // The other relaxations do not depend on the time.
    expect(ktPolicyRelaxed(p({ idpKeys: {} }), p({}), T0)).toBe(true);
    expect(ktPolicyRelaxed(p({}), p({ orgResetWithoutQuorum: true }), T0)).toBe(true);
  });
});

describe("PR #208 review round 3: witness validation and by_log_witness backfill fallback", () => {
  it("witnessesOf rejects empty ids, empty urls, and duplicate ids instead of silently dropping them", () => {
    expect(witnessesOf(undefined)).toEqual([]);
    expect(witnessesOf({})).toEqual([]);
    expect(witnessesOf({ witnessUrl: W1 })).toEqual([{ id: "default", url: W1, secretEnv: "EMBER_KT_WITNESS_SECRET" }]);
    expect(witnessesOf({ witnesses: [] })).toEqual([]);
    expect(() => witnessesOf({ witnesses: [{ id: "", url: W1 }] })).toThrow();
    expect(() => witnessesOf({ witnesses: [{ id: "w1", url: "" }] })).toThrow();
    expect(() => witnessesOf({ witnesses: [{ id: "w1", url: "   " }] })).toThrow();
    expect(() => witnessesOf({ witnesses: [{ id: "w1", url: W1 }, { id: "w1", url: W2 }] })).toThrow();
    expect(() => witnessesOf({ witnesses: [{ id: "a".repeat(65), url: W1 }] })).toThrow();
    expect(witnessesOf(two).map((w) => w.id)).toEqual(["w1", "w2"]);
  });

  it("relayRow falls back to by_log when by_log_witness throws IndexNotReady", () => {
    const init = parseSigchainLink(ktUser("ana").chain[0]!, "user");
    const { ctx, db, seen } = ctxOf(two);
    seen("w1", W1, ktWitnessPolicy({ idpKeys, revision: 1 }));
    seen("w2", W2, ktWitnessPolicy({ revision: 1 }));
    // Simulate a staged `by_log_witness` index still backfilling on an existing shard.
    const rawQuery = db.query;
    db.query = (table: string) => {
      const q = rawQuery(table);
      const rawWithIndex = q.withIndex;
      q.withIndex = (name: string, f?: (r: { eq(k: string, v: unknown): unknown }) => unknown) => {
        if (table === "kt_relay" && name === "by_log_witness") throw Object.assign(new Error("Index kt_relay.by_log_witness is still backfilling"), { code: "IndexNotReady" });
        return rawWithIndex(name, f);
      };
      return q;
    };
    expect(ktAssertionRefused(ctx, init, "users")).toBe(true);
    // Legacy `"default"` row without `witnessId` also found via `by_log` during backfill.
    const single = ctxOf(one);
    single.seen(undefined, W1, ktWitnessPolicy({ revision: 1 }));
    const rawSingleQuery = single.db.query;
    single.db.query = (table: string) => {
      const q = rawSingleQuery(table);
      const rawWithIndex = q.withIndex;
      q.withIndex = (name: string, f?: (r: { eq(k: string, v: unknown): unknown }) => unknown) => {
        if (table === "kt_relay" && name === "by_log_witness") throw Object.assign(new Error("backfilling"), { code: "IndexNotReady" });
        return rawWithIndex(name, f);
      };
      return q;
    };
    expect(ktAssertionRefused(single.ctx, init, "users")).toBe(true);
    // Unexpected errors are NOT swallowed.
    single.db.query = (table: string) => {
      const q = rawSingleQuery(table);
      const rawWithIndex = q.withIndex;
      q.withIndex = (name: string, f?: (r: { eq(k: string, v: unknown): unknown }) => unknown) => {
        if (table === "kt_relay" && name === "by_log_witness") throw new Error("boom");
        return rawWithIndex(name, f);
      };
      return q;
    };
    expect(() => ktAssertionRefused(single.ctx, init, "users")).toThrow("boom");
  });
});

describe("PR #208 review round 4: kt_blocked.by_reason still backfilling", () => {
  /** `db` whose `kt_blocked.by_reason` throws the engine's `IndexNotReady` (a staged index on an upgraded shard). */
  function staged(db: ReturnType<typeof fakeDb>) {
    const raw = db.query;
    db.query = (table: string) => {
      const q = raw(table);
      const withIndex = q.withIndex;
      q.withIndex = (name: string, f?: (r: { eq(k: string, v: unknown): unknown }) => unknown) => {
        if (table === "kt_blocked" && name === "by_reason") throw Object.assign(new Error("Index kt_blocked.by_reason is still backfilling"), { code: "IndexNotReady" });
        return withIndex(name, f);
      };
      return q;
    };
  }
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("bulk kt.unblock surfaces IndexNotReady (retry later), nothing written; one entity still works", () => {
    const { ctx, db, jobs } = ctxOf(one);
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "bob", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
    staged(db);
    expect(() => ktUnblockRows(ctx, { logId: "users", reason: "assertion" })).toThrow(expect.objectContaining({ code: "IndexNotReady" }));
    expect(db.of("kt_blocked")).toHaveLength(2);
    expect(db.of("kt_pending")).toEqual([]);
    expect(jobs).toEqual([]);
    expect(ktUnblockRows(ctx, { logId: "users", chain: "user", entity: "ana" }).unblocked).toBe(1);
  });

  it("a relaxed witness policy retries the blocked entities by entity, and kt.relayed records its outcome", () => {
    const { ctx, db, seen } = ctxOf(one);
    seen(undefined, W1, ktWitnessPolicy({ revision: 1 }));
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "bob", chainGen: 1, seq: 1, reason: "creator", at: T0 });
    staged(db);
    // The witness gains the issuer's key (revision 2): a relaxation.
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, policyReadAt: T0, policy: ktWitnessPolicy({ idpKeys, revision: 2 }) } });
    expect(db.of("kt_relay")).toEqual([expect.objectContaining({ status: "ok", policyRevision: 2 })]);
    // The relaxable hold is requeued; the other one stays.
    expect(db.of("kt_pending").map((p) => p.entity)).toEqual(["ana"]);
    expect(db.of("kt_blocked").map((b) => b.entity)).toEqual(["bob"]);
  });
});

describe("PR #208 review round 5: kt.relayed never writes back a cosignature no longer usable", () => {
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("an expired or future-dated kept cosignature is dropped when the new read brings none; a usable one is kept", () => {
    const sth = new ScriptedLog("users").setLinks("user", "ana", 1, ktUser("ana").chain).publish([{ chain: "user", entity: "ana" }], T0).log.state()!.sth!;
    const k = generateSigningKeyPair("classic");
    const cases: [number, boolean][] = [
      [T0 - KT_COSIG_MAX_AGE_MS - 1, false],
      [T0 + 60 * 60_000, false],
      [T0 - 1000, true],
    ];
    for (const [timestamp, kept] of cases) {
      const { ctx, db } = ctxOf(one);
      const cosig = signWitnessCosig(sth, { witnessId: "default", key: signer(k), timestamp });
      db.insert("kt_relay", { logId: "users", at: T0, status: "ok", attempt: 0, witnessSize: sth.treeSize, cosig, cosigSize: sth.treeSize, cosigUrl: W1 });
      relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "unavailable" } });
      const row = db.of("kt_relay")[0]!;
      expect(row.status).toBe("unavailable");
      expect(row.cosig === undefined, `timestamp ${timestamp - T0}`).toBe(!kept);
    }
  });
});

describe("PR #208 review round 7: kt.relayed re-reads a failed policy; creators resume when no witness remains", () => {
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;
  const creatorConfirmed = (ktFunctions.creatorConfirmed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("a caught-up witness whose /policy failed is retried (a policy kept or not); one fully read is not", () => {
    for (const [policyFailed, retried] of [[true, true], [false, false]] as const) {
      const { ctx, jobs, seen } = ctxOf(one);
      seen(undefined, W1, ktWitnessPolicy({ revision: 1 }));
      relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, ...(policyFailed ? { policyFailed } : {}) } });
      expect(jobs.some((j) => j.fn === "kt:submit"), `policyFailed ${policyFailed}`).toBe(retried);
    }
  });

  it("with no witness configured any more, the steps waiting for a creator go back to the batch", () => {
    const { ctx, db, jobs } = ctxOf({ idpKeys });
    db.insert("kt_log", { logId: "org:acme", treeSize: 0, scheduled: false });
    db.insert("kt_confirm", { logId: "org:acme", userId: "ana", token: "t", due: T0 });
    db.insert("kt_waiting", { logId: "org:acme", chain: "org", entity: "acme", creatorUserId: "ana", creatorKeyId: new Uint8Array(32), at: T0 });
    expect(creatorConfirmed(ctx, { logId: "org:acme", userId: "ana", keyIds: [], confirmations: [], attempt: 0, token: "t" })).toBe(true);
    expect(db.of("kt_waiting")).toEqual([]);
    expect(db.of("kt_pending").map((p) => p.entity)).toEqual(["acme"]);
    expect(db.of("kt_confirm")).toEqual([]);
    expect(jobs.map((j) => j.fn)).toEqual(["kt:publish"]);
  });
});

describe("PR #208 review round 11: a replaced witness's first policy retries the holds", () => {
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("the witness moved to another URL: its first policy there requeues what was blocked; a first policy ever does not", () => {
    for (const [former, requeued] of [["https://old.test/v1", true], [null, false]] as const) {
      const { ctx, db, seen } = ctxOf(one);
      if (former) seen(undefined, former, ktWitnessPolicy({ revision: 9 }));
      db.insert("kt_blocked", { logId: "users", chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
      relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, policyReadAt: T0, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) } });
      expect(db.of("kt_pending").map((p) => p.entity), `former ${former}`).toEqual(requeued ? ["ana"] : []);
    }
  });
});

describe("PR #208 review round 16: a replaced witness", () => {
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;
  const status = (ktFunctions.status as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("a failed first policy read at the new URL keeps the replacement pending: the next usable policy still requeues the holds", () => {
    const { ctx, db, seen } = ctxOf(one);
    seen(undefined, "https://old.test/v1", ktWitnessPolicy({ revision: 9 }));
    db.insert("kt_blocked", { logId: "users", chain: "user", entity: "ana", chainGen: 1, seq: 1, reason: "assertion", at: T0 });
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, policyFailed: true } });
    expect(db.of("kt_relay")[0]).toMatchObject({ replacing: true });
    expect(db.of("kt_relay")[0]!.policy).toBeUndefined();
    expect(db.of("kt_pending")).toEqual([]);
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, policyReadAt: T0, policy: ktWitnessPolicy({ idpKeys, revision: 1 }) } });
    expect(db.of("kt_pending").map((p) => p.entity)).toEqual(["ana"]);
    expect(db.of("kt_relay")[0]!.replacing).toBeUndefined();
  });

  it("kt.status never shows a former URL's progress under the replacement's", () => {
    const { ctx, db } = ctxOf(one);
    db.insert("kt_log", { logId: "users", treeSize: 5, scheduled: false });
    db.insert("kt_relay", { logId: "users", witnessId: "default", relayUrl: "https://old.test/v1", relayKeyId: "", at: T0, status: "ok", attempt: 0, witnessSize: 5 });
    expect((status(ctx, { logId: "users" }) as { relays: { relay: unknown }[] }).relays[0]!.relay).toBe(null);
    db.of("kt_relay")[0]!.relayUrl = W1;
    expect((status(ctx, { logId: "users" }) as { relays: { relay: unknown }[] }).relays[0]!.relay).toMatchObject({ status: "ok", witnessSize: 5 });
  });

  type St = { relays: { relay: { witnessSize?: number } | null }[]; legacy: unknown };
  const legacyCtx = () => {
    const x = ctxOf({ ...one, legacyUntil: T0 });
    x.db.insert("kt_log", { logId: "users", treeSize: 5, scheduled: false });
    return x;
  };

  it("the replacement unreachable: its row never inherits the former URL's size, and the legacy deadline stays", () => {
    const { ctx, db } = legacyCtx();
    db.insert("kt_relay", { logId: "users", witnessId: "default", relayUrl: "https://old.test/v1", relayKeyId: "", at: T0, status: "ok", attempt: 0, witnessSize: 5 });
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "unavailable" } });
    expect(db.of("kt_relay")[0]).toMatchObject({ relayUrl: W1, status: "unavailable" });
    expect(db.of("kt_relay")[0]!.witnessSize).toBeUndefined();
    const st = status(ctx, { logId: "users" }) as St;
    expect(st.relays[0]!.relay?.witnessSize).toBeUndefined();
    expect(st.legacy).not.toBe(null);
    // The same witness unreachable again keeps its own last known size.
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 5 } });
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "unavailable" } });
    expect(db.of("kt_relay")[0]!.witnessSize).toBe(5);
    expect((status(ctx, { logId: "users" }) as St).legacy).toBe(null);
  });

  it("a row from before rows named their witness: its policy's URL (and pin) tells whose it is; none, unknown", () => {
    const sth = new ScriptedLog("users").setLinks("user", "ana", 1, ktUser("ana").chain).publish([{ chain: "user", entity: "ana" }], T0).log.state()!.sth!;
    const cosig = signWitnessCosig(sth, { witnessId: "default", key: signer(generateSigningKeyPair("classic")), timestamp: T0 });
    for (const [extra, known] of [
      [{ policyUrl: W1 }, true],
      [{ policyUrl: "https://old.test/v1" }, false],
      [{ cosigUrl: W1, cosig }, true],
      [{ cosigUrl: W1 }, false],
      [{}, false],
    ] as const) {
      const { ctx, db } = legacyCtx();
      db.insert("kt_relay", { logId: "users", witnessId: "default", at: T0, status: "ok", attempt: 0, witnessSize: 5, ...extra });
      const st = status(ctx, { logId: "users" }) as St;
      expect(st.relays[0]!.relay === null, JSON.stringify(extra)).toBe(!known);
      expect(st.legacy === null, JSON.stringify(extra)).toBe(known);
    }
  });
});

describe("PR #208 review round 19: an older relay row known by its cosignature, the pin changed at the same URL", () => {
  const status = (ktFunctions.status as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("counts only under the current pin: another key's cosignature at the same URL is unknown progress", () => {
    const sth = new ScriptedLog("users").setLinks("user", "ana", 1, ktUser("ana").chain).publish([{ chain: "user", entity: "ana" }], T0).log.state()!.sth!;
    const [k1, k2] = [generateSigningKeyPair("classic"), generateSigningKeyPair("classic")];
    for (const [signedBy, known] of [[k1, false], [k2, true]] as const) {
      const x = ctxOf({ idpKeys, witnessUrl: W1, witnessKey: pub(k2), legacyUntil: T0 });
      x.db.insert("kt_log", { logId: "users", treeSize: sth.treeSize, scheduled: false });
      const cosig = signWitnessCosig(sth, { witnessId: "default", key: signer(signedBy), timestamp: T0 });
      x.db.insert("kt_relay", { logId: "users", witnessId: "default", at: T0, status: "ok", attempt: 0, witnessSize: sth.treeSize, cosig, cosigSize: sth.treeSize, cosigUrl: W1 });
      const st = status(x.ctx, { logId: "users" }) as { relays: { relay: unknown }[]; legacy: unknown };
      expect(st.relays[0]!.relay === null, `known ${known}`).toBe(!known);
      expect(st.legacy === null, `known ${known}`).toBe(known);
      // The replacement unreachable: it inherits the former size only when the row is its own.
      relayed(x.ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, policyKeyId: hex(signingKeyId(pub(k2))), outcome: { status: "unavailable" } });
      expect(x.db.of("kt_relay")[0]!.witnessSize, `known ${known}`).toBe(known ? sth.treeSize : undefined);
    }
  });
});

describe("PR #208 review round 20", () => {
  const relayed = (ktFunctions.relayed as unknown as { handler(ctx: unknown, a: unknown): unknown }).handler;

  it("an explicitly empty `witnesses` list is no witness, even with the legacy witnessUrl left in place", () => {
    expect(witnessesOf({ witnessUrl: W1, witnesses: [] })).toEqual([]);
    expect(witnessesOf({ witnessUrl: W1 }).map((w) => w.id)).toEqual(["default"]);
  });

  it("a report naming only a URL that two configured witnesses share is taken by neither", () => {
    const shared = { idpKeys, witnesses: [{ id: "w1", url: W1 }, { id: "w2", url: W1 }] };
    const report = { logId: "users", attempt: 0, witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, policyReadAt: T0, policy: ktWitnessPolicy({ revision: 1 }) } };
    const a = ctxOf(shared);
    relayed(a.ctx, report);
    expect(a.db.of("kt_relay")).toEqual([]);
    // One witness at that URL: it is that one's.
    const b = ctxOf({ idpKeys, witnesses: [{ id: "w1", url: W1 }, { id: "w2", url: W2 }] });
    relayed(b.ctx, report);
    expect(b.db.of("kt_relay").map((r) => r.witnessId)).toEqual(["w1"]);
    // Neither an id nor a URL, with several witnesses: nobody's.
    const c = ctxOf(two);
    relayed(c.ctx, { logId: "users", attempt: 0, outcome: { status: "ok", witnessSize: 0 } });
    expect(c.db.of("kt_relay")).toEqual([]);
  });

  it("a relay completing after its witness was removed runs the batch its gate held (pending links)", () => {
    for (const [pending, scheduled] of [[true, true], [false, false]] as const) {
      const { ctx, db, jobs } = ctxOf(one);
      db.insert("kt_log", { logId: "users", treeSize: 0, scheduled: false, gate: "policy" });
      if (pending) db.insert("kt_pending", { logId: "users", chain: "user", entity: "ana", prio: 0 });
      relayed(ctx, { logId: "users", attempt: 0, witnessId: "gone", witnessUrl: "https://gone.test/v1", outcome: { status: "ok", witnessSize: 0 } });
      expect(db.of("kt_relay")).toEqual([]);
      expect(jobs.map((j) => j.fn), `pending ${pending}`).toEqual(scheduled ? ["kt:publish"] : []);
      expect(db.of("kt_log")[0]!.scheduled).toBe(scheduled);
    }
  });

  it("a failed policy read with NO policy kept yet is retried too (the batch waits for it)", () => {
    const { ctx, jobs } = ctxOf(one);
    relayed(ctx, { logId: "users", attempt: 0, witnessId: "default", witnessUrl: W1, outcome: { status: "ok", witnessSize: 0, policyFailed: true } });
    expect(jobs.some((j) => j.fn === "kt:submit")).toBe(true);
  });
});
