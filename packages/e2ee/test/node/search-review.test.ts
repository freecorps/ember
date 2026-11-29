// PR 6 fix round (security review of #200, Mira and CodeRabbit): each finding of the local search as a regression
// test, over the official sqlite-wasm FTS5 build.
// - S3: the indexer's buffers (`latest`, `shown`) never carry one identity's updates to another, nor plaintext;
// - S4: a purge wipes the Wasm heap the index lived in (rows, page cache, freed blocks), not only its tables;
// - S5: provenance (mode, wkm, provenance, verified) travels with a hit, from both sides;
// - the SQL of every statement (quoted names, bm25 order, filters, get / mark / stats), case-variant names, the
//   write guard when BEGIN throws, an image holding another index's tables, a lock while a Worker port applies,
//   the deletion baseline of complete feeds, a backfill after a lock, nested filter paths, the server side failing.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { describe, expect, it } from "vitest";
import { MemoryFts, oo1Sql, type FtsOp, type FtsSql } from "../../src/search/fts.ts";
import { hybridSearch } from "../../src/search/hybrid-search.ts";
import { MessageChannel } from "node:worker_threads";
import { inlineFts, memoryFtsWorker, serveMemoryFts, sqliteWasmFts, type FtsEndpoint, type FtsPort } from "../../src/search/memory-fts-worker.ts";
import { searchIndexer } from "../../src/search/indexer.ts";
import { memoryBlobStore, persistentEncryptedIndex } from "../../src/search/opfs-encrypted-vfs.ts";
import { tick, until } from "../client-world.ts";
import { docId, setup, SHARD, wasmMemory } from "../search-world.ts";

const FN = "docs:list";
const count = (heap: Uint8Array, text: string) => {
  const b = Buffer.from(heap.buffer, heap.byteOffset, heap.byteLength);
  let n = 0;
  for (let at = b.indexOf(text); at >= 0; at = b.indexOf(text, at + 1)) n++;
  return n;
};

describe("S3: the indexer's buffers", () => {
  it("another user signing in on the device never gets the previous user's updates indexed (P5)", async () => {
    const s = setup();
    const fts = inlineFts((await wasmMemory()).sql);
    const ix = searchIndexer({ e2ee: s.e2ee, fts, table: "docs", searchField: "body" });
    const d = await s.row(1, { title: "t", body: "ana private zanzibar" }, { sealed: true });
    await ix.trackUpdate({ shard: SHARD, fn: "docs:mine", argsJson: "{}", value: [d], version: 3 });
    expect(await ix.search("zanzibar")).toHaveLength(1);
    s.e2ee.lock("signOut");
    // Bob, same org, same device.
    s.w.fill(s.e2ee.keyring);
    s.e2ee.unlock({ userId: "bob", org: s.w.verify() });
    for (let i = 0; i < 20; i++) await tick();
    expect(await ix.search("zanzibar")).toEqual([]);
  });

  it("an unlock of another identity right after a plain lock does not replay either; the same user's does", async () => {
    const s = setup();
    const fts = inlineFts((await wasmMemory()).sql);
    const ix = searchIndexer({ e2ee: s.e2ee, fts, table: "docs", searchField: "body" });
    await ix.trackUpdate({ shard: SHARD, fn: FN, value: [await s.row(1, { title: "t", body: "zanzibar" }, { sealed: true })], version: 1 });
    s.e2ee.lock();
    s.w.fill(s.e2ee.keyring);
    s.e2ee.unlock({ userId: "bob", org: s.w.verify() });
    for (let i = 0; i < 20; i++) await tick();
    expect(await ix.search("zanzibar")).toEqual([]);
    // Bob's own update, a plain lock, Bob again: replayed.
    await ix.trackUpdate({ shard: SHARD, fn: FN, value: [await s.row(2, { title: "t", body: "zanzibar two" }, { sealed: true })], version: 2 });
    s.e2ee.lock();
    s.w.fill(s.e2ee.keyring);
    s.e2ee.unlock({ userId: "bob", org: s.w.verify() });
    await until(async () => (await ix.search("zanzibar")).length === 1);
  });

  it("a decoded (plaintext) value is refused by trackUpdate and ingest, and never kept across lock() (P10)", async () => {
    const s = setup();
    const fts = inlineFts((await wasmMemory()).sql);
    const ix = searchIndexer({ e2ee: s.e2ee, fts, table: "docs", searchField: "body" });
    const d = await s.row(1, { title: "t", body: "decrypted zanzibar" }, { sealed: true });
    const [opened] = (await s.e2ee.decode([d], { kind: "query", fn: FN, shard: SHARD })) as unknown[];
    await expect(ix.trackUpdate({ shard: SHARD, fn: FN, value: [opened], version: 1 })).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "search", reason: "mismatch" } });
    await expect(ix.ingest({ docs: [opened], version: 1, shard: SHARD, fn: FN })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    s.e2ee.lock();
    const latest = (ix as unknown as { latest: Map<string, unknown> }).latest;
    expect(JSON.stringify([...latest.values()])).not.toContain("zanzibar");
    expect(await ix.search("zanzibar")).toEqual([]);
  });
});

describe("S4: the purge wipes the Wasm heap", () => {
  it("no copy of a decrypted marker is left in the sqlite-wasm memory after lock() (P4: 400 before)", async () => {
    const SECRET = "qwxzyvplaintextmarker";
    const heaps: Uint8Array[] = [];
    const open = async (): Promise<FtsSql> => {
      const mod = await sqlite3InitModule();
      heaps.push(mod.wasm.heap8u());
      return oo1Sql(new mod.oo1.DB(":memory:", "c") as never, mod as never, { ownsModule: true });
    };
    const fts = inlineFts(await open(), { reopen: open });
    fts.define({ name: "ix" });
    const ops: FtsOp[] = [];
    for (let i = 0; i < 200; i++) ops.push({ op: "put", id: `d${i}`, version: 1, digest: `x${i}`, text: `${SECRET} number ${i} ${"lorem ipsum ".repeat(20)}`, doc: { _id: `d${i}`, body: SECRET + i }, encrypted: true });
    await fts.apply("ix", fts.generation, ops);
    await fts.apply("ix", fts.generation, ops.map((o) => ({ ...o, version: 2, digest: `y${o.id}` })));
    const first = heaps[0]!;
    expect(count(first, SECRET)).toBeGreaterThan(0);
    fts.purge();
    // The old module's whole heap, zero-filled (rows, page cache, freed blocks).
    expect(count(first, SECRET)).toBe(0);
    // The index works again on a fresh module (the calls wait for it).
    await until(() => heaps.length === 2);
    expect(await fts.apply("ix", fts.generation, ops.slice(0, 1))).toMatchObject({ applied: 1, dropped: false });
    expect(await fts.search("ix", `"${SECRET}"`)).toHaveLength(1);
    expect(count(heaps[0]!, SECRET)).toBe(0);
  });

  it("a purge reached inside a batch (reentrant) wipes too, once the batch rolled back; the Worker's sqliteWasmFts owns its module", async () => {
    const SECRET = "reentrantwipemarker";
    const heaps: Uint8Array[] = [];
    const init = async () => {
      const mod = await sqlite3InitModule();
      heaps.push(mod.wasm.heap8u());
      return mod;
    };
    const holder: { fts?: FtsPort } = {};
    let fired = false;
    const open = () => sqliteWasmFts(init as never);
    const fts = inlineFts(await open(), {
      reopen: open,
      onWrite: () => {
        if (!fired) {
          fired = true;
          holder.fts!.purge();
        }
      },
    });
    holder.fts = fts;
    fts.define({ name: "ix" });
    const r = await fts.apply("ix", fts.generation, [{ op: "put", id: "a", version: 1, digest: "a", text: SECRET, doc: { s: SECRET }, encrypted: true }]);
    expect(r.dropped).toBe(true);
    expect(count(heaps[0]!, SECRET)).toBe(0);
    await until(() => heaps.length === 2);
  });
});

describe("the SQL (Mira: quoted names, bm25 order), names, the write guard, images", () => {
  async function core(): Promise<{ fts: MemoryFts; sql: FtsSql }> {
    const { sql } = await wasmMemory();
    return { fts: new MemoryFts(sql), sql };
  }
  const put = (id: string, text: string, version = 1, filters: Record<string, unknown> = {}): FtsOp => ({ op: "put", id, version, digest: `${id}:${version}:${text}`, text, filters, doc: { _id: id, text }, encrypted: false });

  it("every statement runs: put, delete, bm25 order (best first), filters, get, mark, stats", async () => {
    const { fts } = await core();
    fts.define({ name: "mail_body" });
    expect(fts.apply("mail_body", 0, [put("a", "fatura", 1, { folder: "inbox" }), put("b", "fatura fatura fatura de outubro", 1, { folder: "inbox" }), put("c", "fatura", 1, { folder: "spam" }), put("d", "outra coisa")])).toEqual({ applied: 4, skipped: 0, dropped: false });
    const hits = fts.search("mail_body", '"fatura"*');
    expect(hits.map((h) => h.id).sort()).toEqual(["a", "b", "c"]);
    expect(hits.map((h) => h.rank)).toEqual([1, 2, 3]);
    // bm25 order (lower is better), ties by insertion: what FTS5's own `ORDER BY rank` gives.
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1]!.score).toBeLessThanOrEqual(hits[i]!.score);
    expect(hits[hits.length - 1]!.id).toBe("b");
    expect(fts.search("mail_body", '"fatura"*', { filters: { folder: "inbox" } }).map((h) => h.id)).toEqual(["a", "b"]);
    expect(fts.get("mail_body", "a")).toEqual({ doc: { _id: "a", text: "fatura" }, text: "fatura" });
    expect(fts.apply("mail_body", 0, [{ op: "delete", id: "a", version: 2 }])).toMatchObject({ applied: 1 });
    expect(fts.mark("mail_body", "a")).toEqual({ version: 2, digest: null, deleted: true });
    expect(fts.stats("mail_body")).toEqual({ count: 3, encrypted: 0, oldestIndexedAt: null });
  });

  it("case-variant index names are refused (SQLite would share their tables); the same name is idempotent", async () => {
    const { fts } = await core();
    fts.define({ name: "Mail" });
    fts.define({ name: "Mail" });
    expect(() => fts.define({ name: "mail" })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "search", reason: "mismatch" } }));
  });

  it("BEGIN (or COMMIT) throwing releases the write guard: the next batch is not refused as reserved", async () => {
    const { sql } = await wasmMemory();
    let failBegin = true;
    let failCommit = false;
    const flaky: FtsSql = {
      run: (q, p) => {
        if (q === "BEGIN" && failBegin) throw new Error("busy");
        if (q === "COMMIT" && failCommit) throw new Error("io");
        sql.run(q, p);
      },
      all: (q, p) => sql.all(q, p),
    };
    const fts = new MemoryFts(flaky);
    fts.define({ name: "ix" });
    expect(() => fts.apply("ix", 0, [put("a", "x")])).toThrow("busy");
    failBegin = false;
    expect(fts.apply("ix", 0, [put("a", "x")])).toMatchObject({ applied: 1, dropped: false });
    // A COMMIT that fails: nothing of this connection is trusted, the index purged (new generation), not wedged.
    failCommit = true;
    expect(fts.apply("ix", 0, [put("b", "y")])).toMatchObject({ dropped: true });
    expect(fts.generation).toBe(1);
    failCommit = false;
    expect(fts.apply("ix", 1, [put("c", "z")])).toMatchObject({ applied: 1, dropped: false });
    expect(fts.search("ix", '"x"')).toEqual([]);
  });

  it("an image holding another index's tables is refused and dropped (CWE-459); one with the defined indexes restores", async () => {
    const SECRET = "archivedplaintext";
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(7);
    const persistence = (k: Uint8Array) => persistentEncryptedIndex({ blobs, key: k, name: "idx" });
    const a = inlineFts((await wasmMemory()).sql, { persistence });
    a.define({ name: "mail" });
    a.define({ name: "archive" });
    await a.openPersistence!(key);
    await a.apply("mail", a.generation, [put("m", "mail text")]);
    await a.apply("archive", a.generation, [put("x", SECRET)]);
    await a.checkpoint!();
    // Only "mail" is defined when it loads: refused (nothing installed), so a later define("archive") finds nothing.
    const b = inlineFts((await wasmMemory()).sql, { persistence });
    b.define({ name: "mail" });
    await expect(b.openPersistence!(key)).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "search", reason: "mismatch" } });
    b.define({ name: "archive" });
    await b.apply("archive", b.generation, []);
    expect(await b.search("archive", `"${SECRET}"`)).toEqual([]);
    // Both defined: restored.
    const c = inlineFts((await wasmMemory()).sql, { persistence });
    c.define({ name: "mail" });
    c.define({ name: "archive" });
    expect(await c.openPersistence!(key)).toEqual({ restored: true });
    expect(await c.search("archive", `"${SECRET}"`)).toHaveLength(1);
  });

  it("an apply while a restore loads waits for it (not replaced by the image); a purge in the same turn cancels the restore", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(9);
    const persistence = (k: Uint8Array) => persistentEncryptedIndex({ blobs, key: k, name: "idx2" });
    const a = inlineFts((await wasmMemory()).sql, { persistence });
    a.define({ name: "mail" });
    await a.openPersistence!(key);
    await a.apply("mail", a.generation, [put("old", "checkpointed")]);
    await a.checkpoint!();
    const b = inlineFts((await wasmMemory()).sql, { persistence });
    b.define({ name: "mail" });
    const restore = b.openPersistence!(key);
    const applied = b.apply("mail", b.generation, [put("new", "written while restoring")]);
    await restore;
    expect(await applied).toMatchObject({ applied: 1 });
    expect((await b.search("mail", '"written"')).map((h) => h.id)).toEqual(["new"]);
    expect((await b.search("mail", '"checkpointed"')).map((h) => h.id)).toEqual(["old"]);
    const c = inlineFts((await wasmMemory()).sql, { persistence });
    c.define({ name: "mail" });
    const p = c.openPersistence!(key);
    c.purge();
    await expect(p).rejects.toMatchObject({ code: "E2eeLocked" });
    expect(await c.search("mail", '"checkpointed"')).toEqual([]);
  });
});

describe("the indexer and a slow port, the deletion baseline, backfills, filter paths", () => {
  /** A port whose `apply` answers when released (a Worker's reply). */
  function slow(inner: FtsPort) {
    const waits: (() => void)[] = [];
    return {
      port: { ...inner, get generation() { return inner.generation; }, apply: (n: string, g: number, ops: readonly FtsOp[]) => inner.apply(n, g, ops).then((r) => new Promise<typeof r>((res) => waits.push(() => res(r)))) } as FtsPort,
      release: () => waits.splice(0).forEach((f) => f()),
      get pending() {
        return waits.length;
      },
    };
  }

  it("a lock while the port applies: the batch is reported dropped (it was purged), not applied (Mira)", async () => {
    const s = setup();
    const sl = slow(inlineFts((await wasmMemory()).sql));
    const ix = searchIndexer({ e2ee: s.e2ee, fts: sl.port, table: "docs", searchField: "body" });
    const p = ix.ingest({ docs: [await s.row(1, { title: "t", body: "zanzibar" }, { sealed: true })], version: 1, shard: SHARD, fn: FN });
    await until(() => sl.pending === 1);
    s.e2ee.lock();
    sl.release();
    expect(await p).toMatchObject({ dropped: true, applied: 0 });
  });

  it("documents of another table count as skipped (Mira)", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    const r = await ix.ingest({ docs: [await s.row(1, { title: "t", body: "a" }, { sealed: false }), { _id: "other_01HZZZZZZZZZZZZZZZZZZZZZZA", body: "x" }], version: 1, shard: SHARD, fn: FN });
    expect(r).toEqual({ applied: 1, skipped: 1, dropped: false });
  });

  it("complete feeds: an older snapshot never replaces the baseline; a dropped one keeps it, so the deletion is retried (CodeRabbit, Mira)", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    const a = await s.row(1, { title: "t", body: "zanzibar" }, { sealed: false });
    await ix.trackUpdate({ shard: SHARD, fn: FN, value: [a], version: 5 }, { complete: true });
    // A late empty snapshot at version 4: deletes nothing (watermark), and must not clear the baseline.
    await ix.trackUpdate({ shard: SHARD, fn: FN, value: [], version: 4 }, { complete: true });
    expect(await ix.search("zanzibar")).toHaveLength(1);
    // Version 6 is empty: A is deleted.
    await ix.trackUpdate({ shard: SHARD, fn: FN, value: [], version: 6 }, { complete: true });
    expect(await ix.search("zanzibar")).toEqual([]);
    expect(await ix.mark(a._id)).toMatchObject({ deleted: true, version: 6 });

    // A snapshot that fails at the port keeps the baseline: the same snapshot again still deletes.
    const s2 = setup();
    const inner = inlineFts((await wasmMemory()).sql);
    let fail = false;
    const port: FtsPort = { ...inner, get generation() { return inner.generation; }, apply: (n, g, ops) => (fail ? Promise.reject(new Error("transient")) : inner.apply(n, g, ops)) };
    const ix2 = searchIndexer({ e2ee: s2.e2ee, fts: port, table: "docs", searchField: "body" });
    const b = await s2.row(2, { title: "t", body: "zanzibar" }, { sealed: false });
    await ix2.trackUpdate({ shard: SHARD, fn: FN, value: [b], version: 1 }, { complete: true });
    fail = true;
    await expect(ix2.trackUpdate({ shard: SHARD, fn: FN, value: [], version: 2 }, { complete: true })).rejects.toThrow("transient");
    fail = false;
    await ix2.trackUpdate({ shard: SHARD, fn: FN, value: [], version: 2 }, { complete: true });
    expect(await ix2.search("zanzibar")).toEqual([]);
  });

  it("a backfill called right after a lock starts after the stopped one, never two at once (Mira)", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    let active = 0;
    let most = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const docs = [await s.row(1, { title: "t", body: "one" }, { sealed: false })];
    const page = async (cursor: string | null) => {
      active++;
      most = Math.max(most, active);
      if (cursor === null) await gate;
      active--;
      return { docs, version: 1, shard: SHARD, fn: FN, cursor: cursor === null ? "1" : null };
    };
    const first = ix.backfill(page);
    await tick();
    s.e2ee.lock();
    s.unlock();
    const second = ix.backfill(page);
    release();
    await first;
    expect(await second).toMatchObject({ state: "ready", partial: false });
    expect(most).toBe(1);
  });

  it("filter fields are paths (`meta.folder`), locally and in the server-hit check (CodeRabbit)", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body", filterFields: ["meta.folder"] });
    const local = { _id: docId(1), _creationTime: 1, body: "fatura local", meta: { folder: "inbox" } };
    await ix.ingest({ docs: [local], version: 1, shard: SHARD, fn: FN });
    expect((await ix.search("fatura", { filters: { "meta.folder": "inbox" } })).map((h) => h.id)).toEqual([local._id]);
    const remote = { _id: docId(2), _creationTime: 2, body: "fatura remota", meta: { folder: "inbox" } };
    const r = await hybridSearch({ indexer: ix, server: async () => [remote] }).search("fatura", { filters: { "meta.folder": "inbox" } });
    expect(r.hits.map((h) => h.id).sort()).toEqual([local._id, remote._id].sort());
    expect(r.refused).toBe(0);
  });
});

describe("hybrid search: provenance (S5), the server failing, a lock during the server wait, refused", () => {
  it("S5: a hit says how its document was written: local member-sealed, local zero-access-like default, server in clear, server decrypted", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    const sealed = await s.row(1, { title: "t", body: "fatura cifrada" }, { sealed: true });
    const clear = await s.row(2, { title: "t", body: "fatura clara" }, { sealed: false });
    await ix.ingest({ docs: [sealed, clear], version: 1, shard: SHARD, fn: FN });
    // The server returning an encrypted row (it never should): decrypted by the plugin, and marked encrypted.
    const lying = await s.row(3, { title: "t", body: "fatura do servidor" }, { sealed: true });
    const [decoded] = (await s.e2ee.decode([lying], { kind: "query", fn: FN, shard: SHARD })) as Record<string, unknown>[];
    const r = await hybridSearch({ indexer: ix, server: async () => [decoded, { _id: docId(4), _creationTime: 4, body: "fatura remota" }] }).search("fatura");
    const by = new Map(r.hits.map((h) => [h.id, h]));
    expect(by.get(sealed._id)).toMatchObject({ encrypted: true, meta: { mode: "e2ee", wkm: "scope-aes-gcm" } });
    // Without KT the client never calls a document "member": not verified, and the hit says so.
    expect(by.get(sealed._id)!.meta.verified).toBe(false);
    expect(by.get(sealed._id)!.meta.provenance).toBe("legacy-import");
    expect(by.get(clear._id)).toMatchObject({ encrypted: false, meta: { mode: "plaintext", verified: false } });
    expect(by.get(lying._id)).toMatchObject({ encrypted: true, meta: { mode: "e2ee" } });
    expect(by.get(docId(4))).toMatchObject({ encrypted: false, meta: { mode: "plaintext" } });
  });

  it("the server failing keeps the local hits (serverError set); a lock during the server's wait hands out nothing", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    await ix.ingest({ docs: [await s.row(1, { title: "t", body: "fatura cifrada" }, { sealed: true })], version: 1, shard: SHARD, fn: FN });
    const offline = await hybridSearch({ indexer: ix, server: async () => Promise.reject(new Error("offline")) }).search("fatura");
    expect(offline.hits).toHaveLength(1);
    expect(offline.serverError).toBeInstanceOf(Error);
    let release!: (x: unknown[]) => void;
    const p = hybridSearch({ indexer: ix, server: () => new Promise((r) => (release = r)) }).search("fatura");
    await tick();
    s.e2ee.lock();
    release([]);
    expect((await p).hits).toEqual([]);
  });

  it("refused counts only server hits actually dropped, not a stale copy of a document the local index holds (Mira)", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    const d = await s.row(1, { title: "t", body: "fatura nova" }, { sealed: false });
    await ix.ingest({ docs: [d], version: 2, shard: SHARD, fn: FN });
    const stale = { ...d, body: "texto antigo" };
    const injected = { _id: docId(9), _creationTime: 9, body: "nada a ver" };
    const r = await hybridSearch({ indexer: ix, server: async () => [stale, injected] }).search("fatura");
    expect(r.hits.map((h) => h.id)).toEqual([d._id]);
    expect(r.refused).toBe(1);
  });
});

describe("the persistent index (N5, N7, Mira, CodeRabbit)", () => {
  const image = (fill: number, pages = 3) => new Uint8Array(4096 * pages).fill(fill);

  it("N5: the index key is bound to the user, the org and the chain generation", async () => {
    const { deriveSearchIndexKey } = await import("../../src/search/opfs-encrypted-vfs.ts");
    const secret = new Uint8Array(32).fill(1);
    const a = deriveSearchIndexKey(secret, { userId: "ana", orgId: "acme", chainGen: 1 });
    const keys = [a, deriveSearchIndexKey(secret, { userId: "bob", orgId: "acme", chainGen: 1 }), deriveSearchIndexKey(secret, { userId: "ana", orgId: "beta", chainGen: 1 }), deriveSearchIndexKey(secret, { userId: "ana", orgId: "acme", chainGen: 2 })];
    expect(new Set(keys.map((k) => Buffer.from(k).toString("hex"))).size).toBe(4);
    expect(deriveSearchIndexKey(secret, { userId: "ana", orgId: "acme", chainGen: 1 })).toEqual(a);
    expect(() => deriveSearchIndexKey(secret, undefined as never)).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    // Another user's key does not open Ana's index.
    const blobs = memoryBlobStore();
    await persistentEncryptedIndex({ blobs, key: a, name: "ix", pageSize: 4096 }).save(image(5));
    await expect(persistentEncryptedIndex({ blobs, key: keys[1]!, name: "ix", pageSize: 4096 }).load()).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
  });

  it("a save that fails (or a lock during it) leaves the committed checkpoint whole and keeps no new page digest (N7, Mira)", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(3);
    const a = persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096 });
    await a.save(image(1));
    const committed = new Map(blobs.files);
    // The manifest write fails: nothing committed changes, the new pages' blobs are other files.
    const failing = { ...blobs, put: async (n: string, b: Uint8Array) => (n.endsWith(".m") ? Promise.reject(new Error("quota")) : blobs.put(n, b)) };
    const b = persistentEncryptedIndex({ blobs: failing, key, name: "ix", pageSize: 4096 });
    await b.load();
    await expect(b.save(image(2))).rejects.toThrow("quota");
    for (const [n, bytes] of committed) expect(blobs.files.get(n)).toEqual(bytes);
    expect([...(await persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096 }).load())!].every((x) => x === 1)).toBe(true);
    // forget() while the manifest is being written: the save fails, its digests are not kept.
    let release!: () => void;
    const slow = { ...blobs, put: async (n: string, x: Uint8Array) => (n.endsWith(".m") ? new Promise<void>((r) => (release = () => r(void blobs.put(n, x)))) : blobs.put(n, x)) };
    const c = persistentEncryptedIndex({ blobs: slow, key, name: "ix", pageSize: 4096 });
    await c.load();
    const p = c.save(image(3));
    await until(() => !!release);
    c.forget();
    release();
    await expect(p).rejects.toMatchObject({ code: "E2eeLocked" });
  });

  it("two writers (two tabs): pages are new blobs, a stale writer rewrites everything; the last manifest is always whole (CodeRabbit)", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(4);
    const open = () => persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096 });
    const seed = open();
    await seed.save(image(1));
    const a = open();
    const b = open();
    await a.load();
    await b.load();
    const pa = image(1);
    pa[0] = 9;
    await a.save(pa);
    // B loaded the checkpoint A replaced: it reuses nothing of it (A may have deleted those blobs).
    const pb = image(1);
    pb[4096] = 7;
    expect(await b.save(pb)).toEqual({ pages: 3, written: 3, cleanup: "done" });
    const back = (await open().load())!;
    expect(back[0]).toBe(1);
    expect(back[4096]).toBe(7);
    // Only the blobs the manifest names are left.
    expect([...blobs.files.keys()].filter((f) => f.startsWith("ix.p"))).toHaveLength(3);
  });
});

describe("N4: the persistence key over the Worker protocol", () => {
  it("is transferred (the posted copy detached, the Worker zeroizes its own), the caller's key left intact", async () => {
    const ch = new MessageChannel();
    const seen: Uint8Array[] = [];
    const blobs = memoryBlobStore();
    serveMemoryFts(ch.port1 as unknown as FtsEndpoint, async () => (await wasmMemory()).sql, {
      persistence: (k) => {
        seen.push(k);
        return persistentEncryptedIndex({ blobs, key: k, name: "ix" });
      },
    });
    const page = ch.port2 as unknown as FtsEndpoint & { postMessage(m: unknown, t?: Transferable[]): void };
    const posted: unknown[] = [];
    const post = page.postMessage.bind(page);
    page.postMessage = (m: unknown, t?: Transferable[]) => {
      posted.push(m);
      post(m, t);
    };
    const fts = memoryFtsWorker(page);
    fts.define({ name: "ix" });
    const key = new Uint8Array(32).fill(5);
    expect(await fts.openPersistence!(key)).toEqual({ restored: false });
    // The caller's key untouched; the copy that was posted moved out of this side (detached: no bytes left here).
    expect([...key].every((b) => b === 5)).toBe(true);
    const sent = (posted.find((m) => (m as { op?: string }).op === "persist") as { key: Uint8Array }).key;
    expect(sent.byteLength).toBe(0);
    // The Worker side zeroized the copy it received once the store had derived its keys.
    expect(seen).toHaveLength(1);
    expect([...seen[0]!].every((b) => b === 0)).toBe(true);
    ch.port1.close();
    ch.port2.close();
  });
});
