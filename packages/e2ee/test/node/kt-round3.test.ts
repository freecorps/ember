// Key Transparency in `e2eeComponent` over the real engine, third review of PR 9 (liveness, §10.5.11). B1 (probes
// cpsize, cpjson): an org's checkpoint outgrowing what the engine (2 MiB per document, UTF-8) or the witness (2 MB per
// SQLite row, its JSON) can store is refused on APPEND, so every batch still publishes and the witness stores what it
// admits, in memory and in SQLite with a Durable Object's row limit. SF3: nothing is published before the witness's
// policy is seen. A witness ahead of the log is a divergence, never "caught up" (CodeRabbit). A replica behind the
// creator's `upgrade_pq` lets the org wait for the witness (CodeRabbit). N1: one confirmation chain per creator.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID } from "../../src/crypto/index.ts";
import { utf8 } from "../../src/crypto/bytes.ts";
import { createReferenceWitness, sqlWitnessStorage, witnessHttpHandler, type WitnessSql } from "../../src/kt/witness.ts";
import type { KtSubmission } from "../../src/kt/core.ts";
import { append, makeOrg, pub, signer } from "../chains.ts";
import { idpKeys, ktUser, newWitness } from "../kt-world.ts";
import { as, GLOBAL, ORG, SECRET, world, type W } from "./kt-app.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const kem = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
/** A Durable Object's SQLite as the witness sees it: node:sqlite, with the 2 MB limit of a row's value. */
function doSql(): { sql: WitnessSql; tx: <T>(fn: () => T) => T; largest: () => number } {
  const db = new DatabaseSync(":memory:");
  let largest = 0;
  const sql: WitnessSql = {
    exec(query, ...params) {
      for (const p of params) {
        const n = typeof p === "string" ? utf8(p).length : p instanceof Uint8Array ? p.length : 0;
        if (n > 2_000_000) throw new Error("SQLITE_TOOBIG: string or blob too big");
        largest = Math.max(largest, n);
      }
      const rows = db.prepare(query).all(...(params as never[])) as Record<string, unknown>[];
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
  return { sql, tx, largest: () => largest };
}

/** Submits every pending epoch of `logId` to `witness`. */
async function relayTo(w: W, witness: { highest(id: string): Promise<{ treeSize: number } | null>; submit(s: KtSubmission): Promise<unknown> }, logId: string, shard: { shard: string }) {
  for (;;) {
    const size = (await witness.highest(logId))?.treeSize ?? 0;
    const sub = (await w.t.query(w.api.kt.submission, { logId, fromSize: size }, shard)) as KtSubmission | null;
    if (!sub) return size;
    await witness.submit(sub);
  }
}
const status = (w: W, logId: string, shard: { shard: string }) => w.t.query(w.api.kt.status, { logId }, shard) as Promise<{ treeSize: number; pending: number; gate: string | null; blocked: unknown[]; waiting: unknown[]; relay: { status: string; reason?: string; retryAt?: number } | null; legacy: { until: number; deadline: number } | null }>;

describe("B1: the append keeps an org's checkpoint storable", () => {
  it.each([
    ["CJK (the engine's UTF-8: 3 bytes each)", "漢", 1360, 300],
    ["control characters (the witness's JSON: 6 bytes each)", "\u0001", 4090, 50],
  ])("%s: refused on append past the cap; every batch publishes; both witnesses store it", async (_name, ch, per, min) => {
    const w = await world();
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await w.t.syncReplicas();
    const org = makeOrg("acme", ana);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org.chain[0] }, ORG);
    let refused: unknown = null;
    for (let i = 0; i < 600 && refused === null; i++) {
      append(org.chain, "org", "acme", { type: "create_scope", scope: `${i}${ch.repeat(per)}`, epoch: 1, publicKey: kem, corporate: false }, [signer(ana.master)]);
      refused = await as(w, "ana")
        .mutation(w.api.chain.appendOrg, { link: org.chain[org.chain.length - 1] }, ORG)
        .then(() => null)
        .catch((x: unknown) => x);
    }
    expect(refused).toMatchObject({ code: "E2eeBadRequest", data: { what: "checkpoint" } });
    expect(org.chain.length).toBeGreaterThan(min);
    await w.t.finishScheduled();
    const st = await status(w, "org:acme", ORG);
    expect(st).toMatchObject({ pending: 0, blocked: [] });
    expect(st.treeSize).toBeGreaterThan(0);
    // The witnesses: in memory, and over SQLite with a Durable Object's row limit (the old estimate overflowed it).
    await relayTo(w, w.witness, "users", GLOBAL);
    expect(await relayTo(w, w.witness, "org:acme", ORG)).toBe(st.treeSize);
    const db = doSql();
    const sqlWitness = createReferenceWitness({ storage: sqlWitnessStorage(db.sql, db.tx), idpKeys, now: () => w.t.now() });
    await relayTo(w, sqlWitness, "users", GLOBAL);
    expect(await relayTo(w, sqlWitness, "org:acme", ORG)).toBe(st.treeSize);
    expect(db.largest()).toBeGreaterThan(ch === "\u0001" ? 1_400_000 : 500_000);
  }, 60_000);
});

describe("SF3: with a witness, nothing is published before its policy is seen", () => {
  it("a batch before the policy publishes nothing (`gate`), the relay fetches it and the next batch publishes", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    let reachable = false;
    const handler = witnessHttpHandler(w.witness, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => (reachable ? handler(new Request(u, init)) : Promise.reject(new Error("down"))));
    const ana = ktUser("ana", w.t.now());
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[0] }, GLOBAL);
    await w.t.advance(1500);
    expect(await status(w, "users", GLOBAL)).toMatchObject({ treeSize: 0, gate: "policy", pending: 1 });
    reachable = true;
    w.clock.now = w.t.now() + 5000;
    await w.t.advance(5000);
    const st = await status(w, "users", GLOBAL);
    expect(st).toMatchObject({ treeSize: 1, gate: null, pending: 0, relay: { status: "ok" } });
    expect((await w.witness.highest("users"))?.treeSize).toBe(1);
  });
});

describe("re-check 3: a seen policy that gates never loops publish ⇄ submit ⇄ relayed", () => {
  it.each([["directoryMode"], ["limits"]] as const)("gate %s on an empty log: the relay backs off, the clock moves, few fetches", async (kind) => {
    const until = 1_800_000_000_000 + 60_000;
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET }, ktExtra: { legacyUntil: until } });
    const other = kind === "directoryMode" ? newWitness({ directoryMode: "sharded" }) : newWitness({ limits: { costPerSubmission: 10 } as never });
    const handler = witnessHttpHandler(other.witness, { base: "/v1", secret: SECRET });
    let fetches = 0;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => (fetches++, handler(new Request(u, init))));
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ktUser("ana", w.t.now()).chain[0] }, GLOBAL);
    // Before the fix `advance` never returned (jobs at runAfter(0) forever, the clock frozen); now the relay backs off
    // (1 s, 2 s, 4 s, …): a handful of submits in 10 s, not hundreds.
    await w.t.advance(10_000);
    const st = await status(w, "users", GLOBAL);
    expect(st).toMatchObject({ treeSize: 0, gate: kind, pending: 1 });
    expect(st.relay).toMatchObject({ status: "config" });
    expect(typeof st.relay?.retryAt).toBe("number");
    expect(fetches).toBeLessThan(30);
    // Nothing published yet, so nothing for the witness to be behind on: no legacy deadline to show.
    expect(st.legacy).toBeNull();
  });
  it("kt.status shows the legacy deadline while the witness is behind on epochs (re-check 3, N-a)", async () => {
    const until = 1_800_000_000_000 + 60_000;
    const w = await world({ ktExtra: { legacyUntil: until } });
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ktUser("ana", w.t.now()).chain[0] }, GLOBAL);
    await w.t.advance(1500);
    const st = await status(w, "users", GLOBAL);
    expect(st.treeSize).toBe(1);
    expect(st.legacy).toEqual({ until, deadline: until + 24 * 60 * 60 * 1000 });
  });
});

describe("a witness ahead of the log is a divergence (CodeRabbit)", () => {
  it("a log restored behind what the witness holds: `diverged` / `ahead` in kt.status, not caught up", async () => {
    const shared = newWitness();
    const handler = witnessHttpHandler(shared.witness, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => handler(new Request(u, init)));
    // The log before the "restore": two epochs, relayed.
    const before = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    for (const id of ["ana", "bob"]) {
      await as(before, id).mutation(before.api.chain.appendUser, { link: ktUser(id, before.t.now()).chain[0] }, GLOBAL);
      shared.clock.now = before.t.now() + 5000;
      await before.t.advance(5000);
    }
    expect((await shared.witness.highest("users"))?.treeSize).toBe(2);
    // The restored log has one epoch.
    const after = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    await as(after, "ana").mutation(after.api.chain.appendUser, { link: ktUser("ana", after.t.now()).chain[0] }, GLOBAL);
    shared.clock.now = after.t.now() + 5000;
    await after.t.advance(5000);
    const st = await status(after, "users", GLOBAL);
    expect(st.relay).toMatchObject({ status: "diverged", reason: "ahead" });
  });
});

describe("org creators: a lagging replica, one confirmation chain", () => {
  async function upgraded(w: W) {
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await w.t.syncReplicas();
    // ana upgrades to a hybrid Master Identity Key; the org shard's replica does not have it yet.
    const h = generateSigningKeyPair("pq-hybrid");
    append(ana.chain, "user", "ana", { type: "upgrade_pq", masterKey: pub(h), userKey: { kem: "x-wing", publicKey: generateHpkeKeyPair(HPKE_PQ_HYBRID).publicKey }, keyVersion: 2 }, [signer(ana.master), signer(h)]);
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[2] }, GLOBAL);
    return makeOrg("acme", { ...ana, master: h, suite: "pq-hybrid" }, "pq-hybrid");
  }

  it("an org_init with the creator's new key, the replica behind: waits for the witness instead of failing (with a witness)", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const handler = witnessHttpHandler(w.witness, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => handler(new Request(u, init)));
    const org = await upgraded(w);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org.chain[0] }, ORG);
    for (let i = 0; i < 6; i++) {
      w.clock.now = w.t.now() + 60_000;
      await w.t.advance(30_000);
    }
    expect((await w.witness.highest("org:acme"))?.treeSize).toBe(1);
    // Without a witness to wait for, the replica is the only check: refused (retried once it has the key).
    const v = await world();
    const org2 = await upgraded(v);
    await expect(as(v, "ana").mutation(v.api.chain.appendOrg, { link: org2.chain[0] }, ORG)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "creator" } });
  });

  it("an org waiting for its creator: one confirmation chain however many appends and batches meet it (N1)", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const handler = witnessHttpHandler(w.witness, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => handler(new Request(u, init)));
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await w.t.syncReplicas();
    const org = makeOrg("acme", ana);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org.chain[0] }, ORG);
    const run = async (fn: string) => {
      for (const j of w.t.scheduled().filter((j) => j.shard === "org:acme" && String((j as { fn?: string }).fn).endsWith(fn))) await w.t.runScheduled(j.id);
    };
    const confirms = () => w.t.scheduled().filter((j) => j.shard === "org:acme" && String((j as { fn?: string }).fn).endsWith("confirmCreator")).length;
    await run("submit");
    for (let i = 0; i < 4; i++) {
      await run("publish");
      append(org.chain, "org", "acme", { type: "create_scope", scope: `s${i}`, epoch: 1, publicKey: kem, corporate: false }, [signer(ana.master)]);
      await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org.chain[org.chain.length - 1] }, ORG);
    }
    await run("publish");
    expect((await status(w, "org:acme", ORG)).waiting).toHaveLength(1);
    expect(confirms()).toBe(1);
  });
});
