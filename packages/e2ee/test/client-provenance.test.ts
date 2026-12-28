/**
 * Provenance (§3.2, §10.5 item 9) with real Key Transparency, the `legacy_import` set's proofs, and the freshness
 * helpers (PR 5). Node and workerd.
 *   - `"member"` only with a witnessed `verifyOrgWithKt` result started after the envelope was seen; a
 *     `legacy_import` of the document's `(table, scope)` then needs the server's absence proof;
 *   - the sorted Merkle set: inclusion, absence by adjacent neighbours (or an end), and forged proofs refused;
 *   - `waitForKtCoverage` (the PR 7 runner waits for its `legacy_import`) and `monitorOwnLink` (self-monitoring).
 */
import { describe, expect, it } from "vitest";
import { rejectsWith } from "./helpers.ts";
import type { QuerySnapshot } from "@freecorps/ember-client";
import { checkLegacyImport, e2eeClient, e2eeMeta, legacyImportDigest, legacyImportKey, legacyImportProof, legacyImportTree, monitorOwnLink, waitForKtCoverage, type LegacyImportProof } from "../src/client-plugin.ts";
import { randomBytes } from "../src/crypto/index.ts";
import { linkRef } from "../src/sigchain.ts";
import { verifyOrgWithKt } from "../src/kt/verify.ts";
import { ktUser, newWitness, relay, ScriptedLog, T0 } from "./kt-world.ts";
import { api, client, manifest, server, SHARD, tick, until, world, type Msg } from "./client-world.ts";

function collect<T>() {
  const seen: QuerySnapshot<T>[] = [];
  return { seen, cb: (s: QuerySnapshot<T>) => seen.push(s), last: () => seen[seen.length - 1] };
}

describe("provenance with Key Transparency (verifyOrgWithKt + witness)", () => {
  it("member only after a witnessed verification started after the envelope; a legacy_import needs absence proofs", async () => {
    const ana = ktUser("ana");
    const wt = newWitness();
    const users = new ScriptedLog("users").setLinks("user", "ana", 1, ana.chain).publish([{ chain: "user", entity: "ana" }], T0);
    await relay(users.log, wt.witness);
    const w = world({ user: ana });
    const orgs = new ScriptedLog("org:acme").setLinks("org", "acme", 1, w.org.chain).publish([{ chain: "org", entity: "acme" }], T0);
    await relay(orgs.log, wt.witness);
    const verify = () => verifyOrgWithKt(w.org.chain, { orgId: "acme" }, { bundle: orgs.log.bundle("org", "acme")!, logId: "org:acme", witness: wt.witness, verificationMode: "tofu-alert" });

    let proofs: "real" | "none" = "none";
    let batch: ReturnType<typeof legacyImportTree> | null = null;
    const e2ee = e2eeClient({ manifest, legacyProofs: async (q) => (proofs === "real" && batch ? [legacyImportProof(batch, { docId: q.docId, digest: q.digest })] : null) });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: await verify() });
    expect(e2ee.getState().ktStatus).toBe("verified");
    const s = server();
    const c = client(s, [e2ee.plugin]);
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "kt", body: "b" });
    await until(() => a.last()?.value?.length === 1);
    // The unlock's verification was before the envelope: not a point of completeness for it.
    expect(e2eeMeta(a.last()!.value![0])?.provenance).toBe("legacy-import");
    await e2ee.verifyOrg(verify);
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");

    // A migration batch (of other documents) is signed, published and admitted by the witness.
    batch = legacyImportTree([{ docId: "msg_OLD", digest: randomBytes(32) }]);
    const link = w.event({ type: "legacy_import", table: "messages", scope: "mailbox:mbx_1", epoch: 1, root: batch.root });
    orgs.setLinks("org", "acme", 1, w.org.chain).publish([{ chain: "org", entity: "acme" }], T0 + 1000);
    // The runner's wait (PR 7): covered once the witness admitted it.
    expect((await waitForKtCoverage(linkRef(link, "org"), verify, { timeoutMs: 10, intervalMs: 1 })).covered).toBe(false);
    await relay(orgs.log, wt.witness);
    const covered = await waitForKtCoverage(linkRef(link, "org"), verify, { timeoutMs: 1000, intervalMs: 1 });
    expect(covered.covered).toBe(true);
    // Now the document needs a proof that its pair is not in the batch: none → legacy-import, a real one → member.
    await e2ee.verifyOrg(verify);
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "legacy-import");
    proofs = "real";
    await e2ee.verifyOrg(verify);
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");
    void SHARD;
    c.close();
  });
});

describe("legacy_import set (sorted Merkle tree)", () => {
  const pairs = Array.from({ length: 7 }, (_, i) => ({ docId: `msg_${i}`, digest: randomBytes(32) }));
  const t = legacyImportTree(pairs);

  it("proves inclusion of every pair and absence of others (between neighbours or at an end)", () => {
    for (const p of pairs) {
      const proof = legacyImportProof(t, p);
      expect(proof.kind).toBe("inclusion");
      expect(checkLegacyImport(t.root, p, proof)).toBe("included");
    }
    for (let i = 0; i < 40; i++) {
      const p = { docId: `msg_${i % 7}`, digest: randomBytes(32) };
      const proof = legacyImportProof(t, p);
      expect(proof.kind).toBe("absence");
      expect(checkLegacyImport(t.root, p, proof)).toBe("absent");
    }
    // A single-leaf tree: absence at either end.
    const one = legacyImportTree([pairs[0]!]);
    const other = { docId: "msg_x", digest: randomBytes(32) };
    expect(checkLegacyImport(one.root, other, legacyImportProof(one, other))).toBe("absent");
  });

  it("refuses forged proofs: non-adjacent neighbours, a lone neighbour inside the tree, an inclusion of another key, another root", () => {
    const absent = { docId: "msg_new", digest: randomBytes(32) };
    const key = legacyImportKey(absent);
    const proof = legacyImportProof(t, absent) as Extract<LegacyImportProof, { kind: "absence" }>;
    expect(checkLegacyImport(t.root, absent, proof)).toBe("absent");
    // Hiding an included pair behind two leaves that are not adjacent.
    const victim = pairs[3]!;
    const vk = legacyImportKey(victim);
    const sorted = t.keys.map((k, i) => ({ k, i }));
    const vi = sorted.findIndex((x) => x.k.every((b, j) => b === vk[j]));
    if (vi > 0 && vi < sorted.length - 1) {
      const left = { index: vi - 1, key: t.keys[vi - 1]!, path: t.tree.inclusion(vi - 1) };
      const right = { index: vi + 1, key: t.keys[vi + 1]!, path: t.tree.inclusion(vi + 1) };
      expect(checkLegacyImport(t.root, victim, { kind: "absence", size: t.keys.length, left, right })).toBe(null);
    }
    // Only a left neighbour that is not the last leaf.
    if (proof.left && proof.left.index < t.keys.length - 1) expect(checkLegacyImport(t.root, absent, { kind: "absence", size: t.keys.length, left: proof.left })).toBe(null);
    // Another pair's inclusion.
    expect(checkLegacyImport(t.root, absent, legacyImportProof(t, pairs[0]!))).toBe(null);
    // Another root, another size, garbage.
    expect(checkLegacyImport(randomBytes(32), absent, proof)).toBe(null);
    // A middle leaf passed off as the last one (a size that ends at it): its audit path does not rebuild the root.
    for (let i = 0; i < t.keys.length - 1; i++) {
      const leaf = { index: i, key: t.keys[i]!, path: t.tree.inclusion(i) };
      const after = { docId: "zz", digest: randomBytes(32) };
      expect(checkLegacyImport(t.root, after, { kind: "absence", size: i + 1, left: leaf })).toBe(null);
    }
    expect(checkLegacyImport(t.root, absent, { kind: "absence", size: 7 })).toBe(null);
    expect(checkLegacyImport(t.root, absent, null)).toBe(null);
    expect(key.length).toBe(32);
  });

  it("the pair's digest is the envelope's SHA-256(iv ‖ ct ‖ kc)", () => {
    const e = { iv: randomBytes(12), ct: randomBytes(40), kc: randomBytes(32) };
    expect(legacyImportDigest(e)).toEqual(legacyImportDigest({ ...e }));
    expect(legacyImportDigest({ ...e, ct: randomBytes(40) })).not.toEqual(legacyImportDigest(e));
  });
});

describe("waitForKtCoverage / monitorOwnLink", () => {
  const entry = (latestSeq: number) => ({ chainGen: 1, latestSeq, latestSigchainHash: new Uint8Array(32), entryTimestamp: 1, genTimestamp: 1 });

  it("waits until a witnessed head covers the link, retrying failures; times out otherwise", async () => {
    let head = 3;
    let n = 0;
    const verify = async () => {
      n++;
      if (n === 2) throw new Error("stale");
      return { ktStatus: "verified" as const, entry: entry(head++) };
    };
    // (The clock stands still: however slow the machine, only the fourth answer ends the wait.)
    const r = await waitForKtCoverage({ chainGen: 1, seq: 5 }, verify, { timeoutMs: 1000, intervalMs: 1, now: () => 0 });
    expect(r.covered).toBe(true);
    const offline = await waitForKtCoverage({ chainGen: 1, seq: 1 }, async () => ({ ktStatus: "unverified-offline" as const, entry: entry(9) }), { timeoutMs: 5, intervalMs: 1 });
    expect(offline).toMatchObject({ covered: false, reason: "timeout" });
  });

  it("alerts once when an own link does not reach the confirmed head in time", async () => {
    const alerts: unknown[] = [];
    const m = monitorOwnLink({ chainGen: 1, seq: 4 }, async () => ({ ktStatus: "verified" as const, entry: entry(3) }), { timeoutMs: 10, intervalMs: 1, onAlert: (a) => alerts.push(a) });
    expect(await m.done).toBe("timeout");
    expect(alerts).toEqual([{ chainGen: 1, seq: 4 }]);
    const ok = monitorOwnLink({ chainGen: 1, seq: 2 }, async () => ({ ktStatus: "verified" as const, entry: entry(3) }), { timeoutMs: 10, intervalMs: 1, onAlert: (a) => alerts.push(a) });
    expect(await ok.done).toBe("covered");
    const stopped = monitorOwnLink({ chainGen: 1, seq: 9 }, async () => ({ ktStatus: "verified" as const, entry: entry(3) }), { timeoutMs: 10_000, intervalMs: 5, onAlert: (a) => alerts.push(a) });
    stopped.stop();
    expect(await stopped.done).toBe("stopped");
    expect(alerts).toHaveLength(1);
  });

  it("N2: a verification that never settles still alerts on time; stop() during one is stopped at once; timeoutMs is checked", async () => {
    const alerts: unknown[] = [];
    const hang = () => new Promise<never>(() => {});
    const t0 = Date.now();
    const m = monitorOwnLink({ chainGen: 1, seq: 4 }, hang, { timeoutMs: 30, intervalMs: 1, onAlert: (a) => alerts.push(a) });
    expect(await m.done).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(alerts).toEqual([{ chainGen: 1, seq: 4 }]);
    // A covering answer that comes after the deadline is ignored.
    const late = await waitForKtCoverage({ chainGen: 1, seq: 2 }, () => new Promise<{ ktStatus: "verified"; entry: ReturnType<typeof entry> }>((r) => setTimeout(() => r({ ktStatus: "verified", entry: entry(3) }), 80)), { timeoutMs: 20, intervalMs: 1 });
    expect(late).toMatchObject({ covered: false, reason: "timeout" });
    // stop() while verify() is pending: stopped now, no alert, the late answer ignored.
    let answer!: (v: { ktStatus: "verified"; entry: ReturnType<typeof entry> }) => void;
    const s = monitorOwnLink({ chainGen: 1, seq: 2 }, () => new Promise((r) => (answer = r)), { timeoutMs: 10_000, intervalMs: 1, onAlert: (a) => alerts.push(a) });
    await new Promise((r) => setTimeout(r, 5));
    s.stop();
    expect(await s.done).toBe("stopped");
    answer({ ktStatus: "verified", entry: entry(3) });
    expect(alerts).toHaveLength(1);
    for (const bad of [0, -1, Number.NaN, Infinity]) await rejectsWith(waitForKtCoverage({ chainGen: 1, seq: 1 }, hang, { timeoutMs: bad }), "E2eeInvalidInput");
  });

  it("a covering result that comes after the deadline is a timeout (CodeRabbit)", async () => {
    let t = 0;
    // verify() runs (synchronously) past the deadline, then hands a covering result.
    const verify = () => ((t = 50), Promise.resolve({ ktStatus: "verified" as const, entry: entry(9) }));
    const r = await waitForKtCoverage({ chainGen: 1, seq: 1 }, verify, { timeoutMs: 10, intervalMs: 1, now: () => t });
    expect(r).toMatchObject({ covered: false, reason: "timeout" });
    // In time: covered.
    t = 0;
    expect((await waitForKtCoverage({ chainGen: 1, seq: 1 }, async () => ({ ktStatus: "verified" as const, entry: entry(9) }), { timeoutMs: 10, now: () => t })).covered).toBe(true);
  });

  it("stop() during the wait between two verifications ends at once (the wait is abortable) (CodeRabbit)", async () => {
    const m = monitorOwnLink({ chainGen: 1, seq: 9 }, async () => ({ ktStatus: "verified" as const, entry: entry(3) }), { timeoutMs: 600_000, intervalMs: 60_000, onAlert: () => {} });
    await tick(10);
    const at = Date.now();
    m.stop();
    expect(await m.done).toBe("stopped");
    expect(Date.now() - at).toBeLessThan(1000);
  });
});
