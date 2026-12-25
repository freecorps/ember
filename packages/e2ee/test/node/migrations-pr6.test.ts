// PR 7 × PR 6 (the merge of #200 into #201): what the migration runners write must pass what PR 6 checks.
// - blind indexes: the client runner recomputes `_bi_*` with PR 6's per-index key (`namedBlindIndexKey`, by
//   `(table, name, field, normalize)`), so the plugin's `verifyDecoded` keeps the migrated document and
//   `blindIndexQuery` finds it (with the key of the old `blindIndex()` the plugin would DROP it).
// - the epoch guard (`E2ee.epochTriggers`): the runners seal under the scope's current epoch, so the guard never
//   refuses them; a runner given only an older epoch's key is refused by the guard (the shard's own check).
// Real engine (`emberTest`).
import { makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { blindIndexQuery } from "../../src/blind-index.ts";
import { e2eeBlobs } from "../../src/blobs.ts";
import { e2eeClient } from "../../src/client-plugin.ts";
import { blindIndex } from "../../src/crypto/blind-index.ts";
import { sealEnvelope } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { E2eeKeyring } from "../../src/keys.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus } from "../../src/migrations.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

type Note = { _id: string; title?: string; body?: string; _bi_title?: string | null; _e2ee?: E2eeEnvelope };
const all = (w: MigrationWorld) => w.as("ana").query(w.api.notes.all!, {} as never, ORG as never) as Promise<Note[]>;
const insert = (w: MigrationWorld, doc: Record<string, unknown>) => w.as("ana").mutation(w.api.notes.insert!, { doc } as never, ORG as never) as Promise<string>;
const kt = async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;

async function runner(w: MigrationWorld, direction: ClientMigrationOptions["direction"], extra: Partial<ClientMigrationOptions> = {}) {
  const s = (await w.serverOrg()).state;
  return runClientMigration({
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "notes",
    direction,
    keyring: w.keyring(),
    org: await w.serverOrg(),
    refreshOrg: () => w.serverOrg(),
    minHead: { chainGen: s.chainGen, seq: s.seq },
    shard: "org:acme",
    legacy: { signer: signer(w.ana.master), verifyKt: kt, timeoutMs: 2000, intervalMs: 5 },
    ...extra,
  });
}

/** ana's plugin, unlocked on the server's (current) org with every epoch's key. */
async function plugin(w: MigrationWorld) {
  const e2ee = e2eeClient({ manifest: w.manifest, blobs: e2eeBlobs() });
  for (const [epoch, s] of w.secrets) e2ee.keyring.addScope(w.ref(epoch), s, "x25519");
  e2ee.unlock({ userId: "ana", org: await w.serverOrg() });
  return e2ee;
}
const call = { kind: "query", fn: "notes:all", shard: "org:acme" } as const;

describe("PR 7 × PR 6: blind indexes and the epoch guard", () => {
  it("a migrated document's `_bi_*` passes the plugin's verifyDecoded and blindIndexQuery finds it (encrypt, then rekey)", async () => {
    const w = await migrationWorld({ epochGuard: true });
    for (const title of ["Fatura Outubro", "Recibo", "Contrato"]) await insert(w, { title, body: `body of ${title}` });
    expect(await runner(w, "encrypt")).toMatchObject({ state: "done", changed: 3 });
    // A new epoch: the rekey re-seals under it, and the index's key follows the epoch.
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 3 });
    const rows = await all(w);
    expect(rows.every((n) => n._e2ee?.epoch === 2 && typeof n._bi_title === "string" && n.title === undefined)).toBe(true);

    const e2ee = await plugin(w);
    // verifyDecoded (inside decode) keeps every migrated document: their `_bi_title` is the plugin's own.
    const decoded = (await e2ee.decode(rows, call)) as Note[];
    expect(decoded.map((n) => n.title).sort()).toEqual(["Contrato", "Fatura Outubro", "Recibo"]);
    // The equality query, as an app runs it (one value per held epoch, the server filtering by `_bi_title`).
    const hits = await blindIndexQuery<Note>(e2ee, { table: "notes", name: "title", value: "FATURA OUTUBRO" }, async (values) =>
      e2ee.decode(rows.filter((r) => values.includes(r._bi_title as string)), call) as Promise<Note[]>,
    );
    expect(hits.map((n) => n.title)).toEqual(["Fatura Outubro"]);

    // The old derivation (`blindIndex()`, one key per table+field) is NOT what the plugin checks: a document carrying
    // it is dropped. This is what the runner wrote before the merge.
    const sk = w.keyring().scopeKey(w.ref(2))!;
    const recibo = rows.find((r) => r._id === decoded.find((n) => n.title === "Recibo")!._id)!;
    const out = (await e2ee.decode([{ ...recibo, _bi_title: blindIndex(sk, "notes", "title", "Recibo", "lowercase") }], call)) as Note[];
    expect(out).toEqual([]);
  });

  it("the epoch guard accepts the runners' writes: path A and B seal under the current epoch", async () => {
    const w = await migrationWorld({ epochGuard: true });
    for (let i = 0; i < 4; i++) await insert(w, { title: `t${i}`, body: `b${i}` });
    // Path A, zero-access on the server: sealed to the current epoch's public key.
    const st0 = (await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt", batchSize: 2 } as never, ORG as never)) as E2eeMigrationStatus;
    expect(st0).toMatchObject({ side: "server", state: "running" });
    for (let i = 0; i < 100; i++) {
      const next = w.t.scheduled()[0];
      if (!next) break;
      await w.t.runScheduled(next.id);
    }
    const st1 = (await w.as("ana").query(w.api.mig("status"), { table: "notes", direction: "encrypt" } as never, ORG as never)) as E2eeMigrationStatus;
    expect(st1).toMatchObject({ state: "done" });
    expect((await all(w)).every((n) => n._e2ee?.wkm === "hpke-x25519" && n._e2ee.epoch === 1)).toBe(true);
    // Path B: reseal-scope (hpke → scope-aes-gcm) under the current epoch, then a rotation and a rekey under epoch 2.
    expect(await runner(w, "reseal-scope")).toMatchObject({ state: "done", changed: 4 });
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 4 });
    expect((await all(w)).every((n) => n._e2ee?.wkm === "scope-aes-gcm" && n._e2ee.epoch === 2)).toBe(true);
  });

  /**
   * A runner on a stale view of a world with (or without) the guard: two member documents under epoch 2, the chain at 3.
   * `head`: what the batches name. `"stale"` is the runner's own (epoch 2's head: the write's head check refuses it
   * whatever the guard). `"current"` rewrites it (every batch's), in the transport, to the shard's current head, so the head check
   * passes and only the epoch guard stands between the epoch-2 envelopes and the table.
   */
  async function staleRun(epochGuard: boolean, head: "stale" | "current") {
    const w = await migrationWorld({ epochGuard });
    await w.rotate();
    // Two documents a member wrote under epoch 2 (no legacy_import to publish when they are re-sealed).
    const cur = await w.serverOrg();
    const k = w.keyring().sealKey(cur, "org:acme")!;
    for (let i = 0; i < 2; i++) {
      const id = makeIdMicros("notes", Date.now() * 1000 + i, Math.random);
      const env = await sealEnvelope({ doc: { shard: "org:acme", table: "notes", docId: id }, scope: "org:acme", epoch: k.epoch, key: k.key, fields: { title: `m${i}`, body: "b" } });
      await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
    }
    // The chain moves to epoch 3 after the runner read it; its key file stops at epoch 2, its view never refreshes:
    // it re-seals under epoch 2.
    await w.rotate();
    const now = (await w.serverOrg()).state;
    const base = w.transport();
    const results: string[] = [];
    const transport: typeof base = {
      ...base,
      mutation: async (fn, args) => {
        const a = args as { items?: unknown[]; head?: unknown };
        const batch = fn === "mig:apply" && (a.items?.length ?? 0) > 0;
        // Every batch names a head (an empty one too: the shard compares it on each). "current": the runner claims it
        // judged the batch there too (`judgedHead`), so only the epoch guard stands in its way.
        const at = { chainGen: now.chainGen, seq: now.seq, hash: now.head };
        const r = await base.mutation(fn, fn === "mig:apply" && a.head && head === "current" ? { ...a, head: at, ...("judgedHead" in a ? { judgedHead: at } : {}) } : args);
        if (batch) results.push(...(r as { results: string[] }).results);
        return r;
      },
    };
    const old = new E2eeKeyring();
    for (const e of [1, 2]) old.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
    const before = (await all(w)).map((n) => n._e2ee);
    const st = await runner(w, "rekey", { transport, keyring: old, org: cur, refreshOrg: async () => cur, minHead: { chainGen: cur.state.chainGen, seq: cur.state.seq }, all: true });
    return { w, st, results, before, after: (await all(w)).map((n) => n._e2ee) };
  }

  it("the guard is the shard's backstop: a runner sealing under a superseded epoch writes nothing, even past the head check", async () => {
    // The batches name the shard's current head (the head check passes): only `E2ee.epochTriggers` refuses them.
    const { w, st, results, before, after } = await staleRun(true, "current");
    expect(st).toMatchObject({ state: "failed", changed: 0 });
    expect(st.conflicts).toBeGreaterThan(0);
    // Every write reached `applyOne` and was refused there ("refused"), none turned away by the head check ("conflict").
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r === "refused")).toBe(true);
    expect(after).toEqual(before);
    // The refusal is the guard's: an epoch-2 envelope written now is `E2eeStaleEpoch { epoch: 2, current: 3 }`.
    expect(w.keyring().sealKey(await w.serverOrg(), "org:acme")!.epoch).toBe(3);
    const id = makeIdMicros("notes", Date.now() * 1000 + 7, Math.random);
    const env = await sealEnvelope({ doc: { shard: "org:acme", table: "notes", docId: id }, scope: "org:acme", epoch: 2, key: { wkm: "scope-aes-gcm", scopeKey: w.keyring().scopeKey(w.ref(2))! }, fields: { title: "late", body: "b" } });
    await expect(w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never)).rejects.toMatchObject({ code: "E2eeStaleEpoch", data: { scope: "org:acme", epoch: 2, current: 3 } });

    // Control, same setup without the guard: the head check passes and the epoch-2 re-seal lands.
    const control = await staleRun(false, "current");
    expect(control.st).toMatchObject({ state: "done", changed: 2 });
    expect(control.results.every((r) => r === "ok")).toBe(true);
    expect(control.after).not.toEqual(control.before);
    expect(control.after.every((e) => e?.epoch === 2)).toBe(true);
  });

  it("the write's own head check refuses a batch judged at a head the shard moved past, with or without the guard", async () => {
    for (const guard of [true, false]) {
      const { st, results, before, after } = await staleRun(guard, "stale");
      expect(st).toMatchObject({ state: "failed", changed: 0 });
      expect(results.length).toBeGreaterThan(0);
      expect(results.every((r) => r === "conflict")).toBe(true);
      expect(after).toEqual(before);
    }
  });
});
