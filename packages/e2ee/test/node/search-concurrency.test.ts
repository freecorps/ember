// PR 6 done criteria, concurrency (docs/design/e2ee.md §11.2 PR 6, §8.2 item 1), over the real sqlite-wasm FTS5:
//   (i)   lock() during an in-flight Search Indexer batch (and a reentrant lock between the generation check and the
//         FTS5 write) is serialized with the purge: no plaintext stays in the index (nor in its database image);
//   (ii)  a backfill page and an incremental update of the same docId, concurrently: the stale write is skipped, the
//         newest version stays indexed; the same version with another digest re-indexes, the same digest is a no-op;
//   (iii) a delete while the doc's backfill is pending: the shardVersion tombstone holds, the doc never comes back.
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { inlineFts, memoryFtsWorker, serveMemoryFts, type FtsEndpoint } from "../../src/search/memory-fts-worker.ts";
import { searchIndexer } from "../../src/search/indexer.ts";
import { gatedProvider, tick, until } from "../client-world.ts";
import { holds, setup, SHARD, wasmMemory } from "../search-world.ts";

const FN = "docs:page";
const SECRET = "zanzibar"; // a word only the encrypted documents hold

async function rig(o: { gated?: boolean; onWrite?: (op: unknown) => void } = {}) {
  const gate = gatedProvider();
  const s = setup(o.gated ? { provider: gate.provider } : {});
  const mem = await wasmMemory();
  const fts = inlineFts(mem.sql, o.onWrite ? { onWrite: o.onWrite } : {});
  const indexer = searchIndexer({ e2ee: s.e2ee, fts, table: "docs", searchField: "body", filterFields: ["folder"] });
  return { ...s, gate, mem, fts, indexer };
}

describe("(i) lock() vs an in-flight indexer batch", () => {
  it("a batch whose decryption crosses lock() is dropped: nothing indexed, nothing in the database image", async () => {
    const r = await rig({ gated: true });
    const docs = [await r.row(1, { title: "t1", body: `${SECRET} one` }, { sealed: true }), await r.row(2, { title: "t2", body: `${SECRET} two` }, { sealed: true })];
    r.gate.hold();
    const p = r.indexer.ingest({ docs, version: 5, shard: SHARD, fn: FN });
    await until(() => r.gate.waiting > 0);
    r.e2ee.lock();
    r.gate.release();
    expect(await p).toMatchObject({ dropped: true, applied: 0 });
    expect((await r.fts.stats(r.indexer.name)).count).toBe(0);
    expect(holds(r.mem.image(), SECRET)).toBe(false);
    // Unlocked again: an empty index, the next batch goes in.
    r.unlock();
    expect(await r.indexer.ingest({ docs, version: 6, shard: SHARD, fn: FN })).toMatchObject({ dropped: false, applied: 2 });
    expect((await r.indexer.search(SECRET)).map((h) => h.id).sort()).toEqual(docs.map((d) => d._id).sort());
  });

  it("a lock reached between the generation check and the FTS5 write (reentrant) rolls the batch back, then purges", async () => {
    let fire = false;
    let lockedAt = -1;
    const holder: { lock?: () => void } = {};
    const r = await rig({
      onWrite: () => {
        // Inside the batch's synchronous section, right after the first FTS5 write: the interleaving attempt.
        if (fire && lockedAt < 0) {
          lockedAt = Date.now();
          holder.lock!();
        }
      },
    });
    holder.lock = () => r.e2ee.lock();
    const docs = [];
    for (let i = 1; i <= 5; i++) docs.push(await r.row(i, { title: `t${i}`, body: `${SECRET} doc ${i}` }, { sealed: true }));
    // Warm the decryption cache: the whole batch is then one synchronous pass (no await from decode to write).
    await r.e2ee.decode(docs, { kind: "query", fn: FN, shard: SHARD });
    fire = true;
    const out = await r.indexer.ingest({ docs, version: 1, shard: SHARD, fn: FN });
    expect(lockedAt).toBeGreaterThan(0);
    expect(out.dropped).toBe(true);
    expect(r.e2ee.locked).toBe(true);
    expect((await r.fts.stats(r.indexer.name)).count).toBe(0);
    expect(await r.fts.mark(r.indexer.name, docs[0]!._id)).toBeNull();
    // Not one plaintext byte left in the database (secure_delete + DROP: the rolled-back pages and the FTS5 segments).
    const image = r.mem.image();
    expect(holds(image, SECRET)).toBe(false);
    expect(holds(image, "doc 1")).toBe(false);
    expect(r.indexer.status()).toMatchObject({ state: "idle", indexedCount: 0, partial: true });
  });

  it("over the Worker protocol: an apply posted before the lock's purge is written then purged; one built after is dropped", async () => {
    const r = await rig();
    const ch = new MessageChannel();
    const worker = ch.port1 as unknown as FtsEndpoint;
    const page = ch.port2 as unknown as FtsEndpoint;
    serveMemoryFts(worker, () => r.mem.sql);
    const fts = memoryFtsWorker(page);
    const indexer = searchIndexer({ e2ee: r.e2ee, fts, table: "docs", searchField: "body", name: "w_docs" });
    const docs = [await r.row(1, { title: "t", body: `${SECRET} a` }, { sealed: true }), await r.row(2, { title: "t", body: `${SECRET} b` }, { sealed: true })];
    await r.e2ee.decode(docs, { kind: "query", fn: FN, shard: SHARD });
    const first = indexer.ingest({ docs, version: 1, shard: SHARD, fn: FN });
    // The apply is posted (synchronously, in ingest's section); the lock posts the purge right behind it.
    await tick();
    r.e2ee.lock();
    const late = indexer.ingest({ docs, version: 2, shard: SHARD, fn: FN });
    expect((await first).dropped).toBe(false);
    expect((await late).dropped).toBe(true);
    expect((await fts.stats("w_docs")).count).toBe(0);
    expect(holds(r.mem.image(), SECRET)).toBe(false);
    ch.port1.close();
    ch.port2.close();
  });
});

describe("(ii) backfill vs incremental update of the same docId", () => {
  it("the stale write is skipped whichever arrives last; the newest version stays indexed", async () => {
    const r = await rig({ gated: true });
    const old = await r.row(7, { title: "t", body: "versao velha" }, { sealed: true });
    const fresh = await r.row(7, { title: "t", body: "versao nova" }, { sealed: true });
    // The update's envelope is already decrypted (a cache hit: no await before its write).
    await r.e2ee.decode([fresh], { kind: "query", fn: FN, shard: SHARD });
    // The backfill page (read at shard version 3) decrypts slowly; the update (version 5) overtakes it.
    r.gate.hold();
    const backfill = r.indexer.ingest({ docs: [old], version: 3, shard: SHARD, fn: FN });
    await until(() => r.gate.waiting > 0);
    expect(await r.indexer.ingest({ docs: [fresh], version: 5, shard: SHARD, fn: FN })).toMatchObject({ applied: 1 });
    r.gate.release();
    expect(await backfill).toMatchObject({ applied: 0, skipped: 1, dropped: false });
    // And the other order: the old page lands after the new version.
    expect(await r.indexer.ingest({ docs: [old], version: 3, shard: SHARD, fn: FN })).toMatchObject({ applied: 0, skipped: 1, dropped: false });
    expect((await r.indexer.search("nova")).map((h) => h.id)).toEqual([fresh._id]);
    expect(await r.indexer.search("velha")).toEqual([]);
    expect(await r.indexer.mark(fresh._id)).toMatchObject({ version: 5, deleted: false });
  });

  it("the same version re-indexes when the digest differs, and is a no-op when it does not", async () => {
    const r = await rig();
    const a = await r.row(8, { title: "t", body: "primeira leitura" }, { sealed: true });
    const b = await r.row(8, { title: "t", body: "segunda leitura" }, { sealed: true });
    expect(await r.indexer.ingest({ docs: [a], version: 9, shard: SHARD, fn: FN })).toMatchObject({ applied: 1 });
    expect(await r.indexer.ingest({ docs: [a], version: 9, shard: SHARD, fn: FN })).toMatchObject({ applied: 0, skipped: 1 });
    expect(await r.indexer.ingest({ docs: [b], version: 9, shard: SHARD, fn: FN })).toMatchObject({ applied: 1 });
    expect((await r.indexer.search("segunda")).map((h) => h.id)).toEqual([b._id]);
    expect(await r.indexer.search("primeira")).toEqual([]);
  });
});

describe("(iii) delete while the backfill of the doc is pending", () => {
  it("keeps the shardVersion tombstone: the deleted doc is never re-inserted nor returned", async () => {
    const r = await rig({ gated: true });
    const doc = await r.row(9, { title: "t", body: `${SECRET} apagado` }, { sealed: true });
    const keep = await r.row(10, { title: "t", body: `${SECRET} mantido` }, { sealed: true });
    r.gate.hold();
    const page = r.indexer.ingest({ docs: [doc, keep], version: 3, shard: SHARD, fn: FN });
    await until(() => r.gate.waiting > 0);
    // The delete (version 4) is applied while the page (version 3) is still decrypting.
    expect(await r.indexer.ingest({ docs: [], removed: [doc._id], version: 4, shard: SHARD, fn: FN })).toMatchObject({ applied: 1 });
    r.gate.release();
    expect(await page).toMatchObject({ applied: 1, skipped: 1 });
    expect((await r.indexer.search(SECRET)).map((h) => h.id)).toEqual([keep._id]);
    expect(await r.indexer.mark(doc._id)).toEqual({ version: 4, digest: null, deleted: true });
    // A page read at the delete's own version does not bring it back either; only a newer version would.
    expect(await r.indexer.ingest({ docs: [doc], version: 4, shard: SHARD, fn: FN })).toMatchObject({ applied: 0, skipped: 1 });
    expect((await r.indexer.search("apagado")).map((h) => h.id)).toEqual([]);
    // A complete query that stops showing a document records its tombstone the same way.
    await r.indexer.trackUpdate({ shard: SHARD, fn: FN, argsJson: "{}", value: [keep], version: 5 }, { complete: true });
    await r.indexer.trackUpdate({ shard: SHARD, fn: FN, argsJson: "{}", value: [], version: 6 }, { complete: true });
    expect(await r.indexer.mark(keep._id)).toMatchObject({ version: 6, deleted: true });
    expect(await r.indexer.search(SECRET)).toEqual([]);
  });
});
