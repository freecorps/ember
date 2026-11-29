// PR 6 fix round 2 (security re-check N-c, N-d; CodeRabbit on #200): each finding of the local search as a regression
// test, over the official sqlite-wasm FTS5 build.
import { MessageChannel } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryFts, type FtsOp, type FtsSql } from "../../src/search/fts.ts";
import { hybridSearch } from "../../src/search/hybrid-search.ts";
import { searchIndexer } from "../../src/search/indexer.ts";
import { inlineFts, memoryFtsWorker, serveMemoryFts, type FtsEndpoint, type FtsPort } from "../../src/search/memory-fts-worker.ts";
import { memoryBlobStore, persistentEncryptedIndex, type EncryptedIndexStore } from "../../src/search/opfs-encrypted-vfs.ts";
import { compileQuery, highlight, matchesQuery } from "../../src/search/text.ts";
import { tick, until } from "../client-world.ts";
import { setup, SHARD, wasmMemory } from "../search-world.ts";

const FN = "docs:list";
const put = (id: string, text: string, version = 1): FtsOp => ({ op: "put", id, version, digest: `${id}:${version}:${text}`, text, filters: {}, doc: { _id: id, text }, encrypted: false });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fts.ts: the purge, the tokenizer of a checkpoint", () => {
  it("CWE-459 (fts.ts:332): an index named `sqliteMail` is purged on a fixed connection (LIKE's `_` is a wildcard); `sqlite_*` names are refused", async () => {
    const fts = new MemoryFts((await wasmMemory()).sql);
    fts.define({ name: "sqliteMail" });
    fts.apply("sqliteMail", 0, [put("a", "previoussession")]);
    expect(fts.search("sqliteMail", '"previoussession"')).toHaveLength(1);
    const g = fts.purge();
    // The next session's first batch makes the tables again (CREATE ... IF NOT EXISTS): nothing of the last one there.
    fts.apply("sqliteMail", g, [put("b", "next")]);
    expect(fts.search("sqliteMail", '"previoussession"')).toEqual([]);
    expect(fts.stats("sqliteMail").count).toBe(1);
    expect(() => fts.define({ name: "sqlite_x" })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "search", reason: "format" } }));
    expect(() => fts.define({ name: "SQLITE_x" })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
  });

  it("fts.ts:359: a checkpoint made with another tokenizer is refused (rebuild), one with the same definitions restores", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(6);
    const persistence = (k: Uint8Array) => persistentEncryptedIndex({ blobs, key: k, name: "tok" });
    const a = inlineFts((await wasmMemory()).sql, { persistence });
    a.define({ name: "mail" });
    await a.openPersistence!(key);
    await a.apply("mail", a.generation, [put("m", "fatura")]);
    await a.checkpoint!();
    // `mail` is trigram now: the unicode61 table would miss `tur` in `fatura`.
    const b = inlineFts((await wasmMemory()).sql, { persistence });
    b.define({ name: "mail", tokenizer: "trigram" });
    await expect(b.openPersistence!(key)).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "search", reason: "mismatch" } });
    await b.apply("mail", b.generation, [put("m", "fatura")]);
    expect((await b.search("mail", '"tur"')).map((h) => h.id)).toEqual(["m"]);
    // The same definition: restored.
    const c = inlineFts((await wasmMemory()).sql, { persistence });
    c.define({ name: "mail" });
    expect(await c.openPersistence!(key)).toEqual({ restored: true });
    expect(await c.search("mail", '"fatura"')).toHaveLength(1);
  });
});

describe("memory-fts-worker.ts: reopen, the temporary store, the generations", () => {
  it("N-c (memory-fts-worker.ts:89): a reopen that fails is retried by the next call, its error that call's; nothing runs detached", async () => {
    let fails = 2;
    const wiped = async (): Promise<FtsSql> => ({ ...(await wasmMemory()).sql, wipe: () => {} });
    const port = inlineFts(await wiped(), {
      reopen: async () => {
        if (fails-- > 0) throw new Error("no module");
        return wiped();
      },
    });
    port.define({ name: "ix" });
    await port.apply("ix", port.generation, [put("a", "before")]);
    const g = port.purge();
    // The purge's own reopen failed; this call's reopen fails too: its error, not a silent drop.
    await expect(port.apply("ix", g, [put("b", "after")])).rejects.toThrow("no module");
    // The next call opens again: applied and searchable.
    expect(await port.apply("ix", g, [put("b", "after")])).toMatchObject({ applied: 1, dropped: false });
    expect((await port.search("ix", '"after"')).map((h) => h.id)).toEqual(["b"]);
    expect(await port.search("ix", '"before"')).toEqual([]);
  });

  it("memory-fts-worker.ts:140: a store whose load fails is forgotten (its derived keys zeroized)", async () => {
    let forgot = 0;
    const store: EncryptedIndexStore = {
      load: async () => Promise.reject(new Error("io")),
      save: async () => ({ pages: 0, written: 0, cleanup: "done" }),
      forget: () => void forgot++,
      destroy: async () => {},
    };
    const port = inlineFts((await wasmMemory()).sql, { persistence: () => store });
    port.define({ name: "ix" });
    await expect(port.openPersistence!(new Uint8Array(32))).rejects.toThrow("io");
    expect(forgot).toBe(1);
  });

  it("memory-fts-worker.ts:268: the Worker's own purge (a refused image) moves the page's generation: later batches apply", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(8);
    const persistence = (k: Uint8Array) => persistentEncryptedIndex({ blobs, key: k, name: "gen" });
    // A checkpoint holding another index's tables.
    const a = inlineFts((await wasmMemory()).sql, { persistence });
    a.define({ name: "mail" });
    a.define({ name: "archive" });
    await a.openPersistence!(key);
    await a.apply("archive", a.generation, [put("x", "old")]);
    await a.checkpoint!();
    const ch = new MessageChannel();
    serveMemoryFts(ch.port1 as unknown as FtsEndpoint, async () => (await wasmMemory()).sql, { persistence });
    const fts = memoryFtsWorker(ch.port2 as unknown as FtsEndpoint);
    fts.define({ name: "mail" });
    await expect(fts.openPersistence!(key)).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { reason: "mismatch" } });
    expect(await fts.apply("mail", fts.generation, [put("m", "new mail")])).toMatchObject({ applied: 1, dropped: false });
    expect((await fts.search("mail", '"new"')).map((h) => h.id)).toEqual(["m"]);
    // A purge of the page's own still lines up (and an older reply never moves it back).
    const g = fts.purge();
    expect(await fts.apply("mail", g, [put("n", "after purge")])).toMatchObject({ applied: 1 });
    expect(fts.generation).toBe(g);
    ch.port1.close();
    ch.port2.close();
  });
});

describe("indexer.ts: complete snapshots, backfills", () => {
  /** A port whose `apply` answers when released (a Worker's reply). */
  function slow(inner: FtsPort) {
    const waits: (() => void)[] = [];
    return {
      port: { ...inner, get generation() { return inner.generation; }, apply: (n: string, g: number, ops: readonly FtsOp[]) => inner.apply(n, g, ops).then((r) => new Promise<typeof r>((res) => waits.push(() => res(r)))) } as FtsPort,
      release: () => waits.splice(0).forEach((f) => f()),
    };
  }

  it("indexer.ts:282: two complete snapshots of one subscription that overlap: the newer one still deletes what the older added", async () => {
    const s = setup();
    const sl = slow(inlineFts((await wasmMemory()).sql));
    const ix = searchIndexer({ e2ee: s.e2ee, fts: sl.port, table: "docs", searchField: "body" });
    const a = await s.row(1, { title: "t", body: "zanzibar" }, { sealed: false });
    let done = 0;
    const v5 = ix.trackUpdate({ shard: SHARD, fn: FN, value: [a], version: 5 }, { complete: true }).then(() => done++);
    // Version 6 arrives empty before version 5's reply.
    const v6 = ix.trackUpdate({ shard: SHARD, fn: FN, value: [], version: 6 }, { complete: true }).then(() => done++);
    while (done < 2) {
      sl.release();
      await tick(2);
    }
    await Promise.all([v5, v6]);
    expect(await ix.search("zanzibar")).toEqual([]);
    expect(await ix.mark(a._id)).toMatchObject({ deleted: true, version: 6 });
  });

  it("indexer.ts:310: a backfill whose last page the index dropped (COMMIT failed, the index purged) is not `ready`", async () => {
    const s = setup();
    const { sql } = await wasmMemory();
    let commits = 0;
    const flaky: FtsSql = { run: (q, p) => (q === "COMMIT" && ++commits === 2 ? (() => { throw new Error("io"); })() : sql.run(q, p)), all: (q, p) => sql.all(q, p) };
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts(flaky), table: "docs", searchField: "body" });
    const pages = [await s.row(1, { title: "t", body: "one" }, { sealed: false }), await s.row(2, { title: "t", body: "two" }, { sealed: false })];
    const st = await ix.backfill(async (cursor) => ({ docs: [pages[cursor === null ? 0 : 1]], version: 1, shard: SHARD, fn: FN, cursor: cursor === null ? "1" : null }));
    expect(st).toMatchObject({ partial: true });
    expect(st.state).not.toBe("ready");
    // Purged: the first page is gone too, and a new backfill indexes both.
    expect(await ix.search("one")).toEqual([]);
    expect(await ix.backfill(async (cursor) => ({ docs: [pages[cursor === null ? 0 : 1]], version: 1, shard: SHARD, fn: FN, cursor: cursor === null ? "1" : null }))).toMatchObject({ state: "ready", partial: false, indexedCount: 2 });
  });
});

describe("hybrid-search.ts, text.ts", () => {
  it("hybrid-search.ts:109: a server callback that throws synchronously keeps the local hits", async () => {
    const s = setup();
    const ix = searchIndexer({ e2ee: s.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body" });
    await ix.ingest({ docs: [await s.row(1, { title: "t", body: "fatura cifrada" }, { sealed: true })], version: 1, shard: SHARD, fn: FN });
    const r = await hybridSearch({
      indexer: ix,
      server: () => {
        throw new Error("offline");
      },
    }).search("fatura");
    expect(r.hits).toHaveLength(1);
    expect(r.serverError).toBeInstanceOf(Error);
  });

  it("text.ts:131: the trigram scan is linear (a long pasted query against a long candidate) and finds the same matches", () => {
    const q = compileQuery("aab", "trigram");
    // Overlap-prone text: what the naive scan gave (leftmost, non-overlapping; adjacent matches merged in parts).
    expect(highlight("aaabaab xaab", q)).toEqual([{ text: "a", match: false }, { text: "aabaab", match: true }, { text: " x", match: false }, { text: "aab", match: true }]);
    expect(highlight("xabcabcabd abcabd", compileQuery("abcabd", "trigram"))).toEqual([{ text: "xabc", match: false }, { text: "abcabd", match: true }, { text: " ", match: false }, { text: "abcabd", match: true }]);
    expect(highlight("aaaa", compileQuery("aaa", "trigram"))).toEqual([{ text: "aaa", match: true }, { text: "a", match: false }]);
    // Case folded code point by code point (UTF-16 offsets kept around an astral one), no diacritics removed (FTS5).
    expect(highlight("ÀÁb aàb 😀AAB", q)).toEqual([{ text: "ÀÁb aàb 😀", match: false }, { text: "AAB", match: true }]);
    // 10 000 code points of query against 200 000 of text: ~2·10⁹ comparisons for the naive scan.
    const long = compileQuery(`${"a".repeat(10_000)}b`, "trigram");
    const hay = "a".repeat(200_000);
    const t0 = performance.now();
    expect(matchesQuery(hay, long)).toBe(false);
    expect(matchesQuery(`${hay}b`, long)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("opfs-encrypted-vfs.ts: cleanup, writers without a lock", () => {
  const image = (fill: number, pages = 3) => new Uint8Array(4096 * pages).fill(fill);

  it("opfs-encrypted-vfs.ts:221: a cleanup that fails after the manifest is published resolves (reported), and the next save cleans", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(2);
    let failList = true;
    const store = { ...blobs, list: async () => (failList ? Promise.reject(new Error("io")) : blobs.list()) };
    // An exclusive lock of its own: the listing cleanup whatever the runtime (`navigator.locks` is Node >= 24.5).
    const a = persistentEncryptedIndex({ blobs: store, key, name: "ix", pageSize: 4096, lock: (_n, f) => f() });
    await a.save(image(1));
    expect(await a.save(image(2))).toEqual({ pages: 3, written: 3, cleanup: "failed" });
    // Published: a fresh process loads the new image.
    expect([...(await persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096 }).load())!].every((x) => x === 2)).toBe(true);
    failList = false;
    const page = image(2);
    page[0] = 3;
    expect(await a.save(page)).toMatchObject({ written: 1, cleanup: "done" });
    expect([...blobs.files.keys()].filter((f) => f.startsWith("ix.p"))).toHaveLength(3);
  });

  it("N-d (opfs-encrypted-vfs.ts:175): without navigator.locks, a save never removes blobs another writer's checkpoint names", async () => {
    vi.stubGlobal("navigator", {});
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(4);
    const seedStore = persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096 });
    await seedStore.save(image(1));
    // A's save pauses once its pages are written, before its manifest.
    let resume!: () => void;
    let paused!: () => void;
    const atManifest = new Promise<void>((r) => (paused = r));
    const slowBlobs = {
      ...blobs,
      put: async (n: string, b: Uint8Array) => {
        if (n === "ix.m") {
          paused();
          await new Promise<void>((r) => (resume = r));
        }
        return blobs.put(n, b);
      },
    };
    const a = persistentEncryptedIndex({ blobs: slowBlobs, key, name: "ix", pageSize: 4096 });
    const b = persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096 });
    await a.load();
    await b.load();
    const pa = image(1);
    pa[0] = 9;
    const sa = a.save(pa);
    await atManifest;
    // B checkpoints in full meanwhile (publish, cleanup).
    const pb = image(1);
    pb[4096] = 7;
    await b.save(pb);
    resume();
    await sa;
    // A's manifest (the last one) is whole: none of its blobs was removed under it.
    const back = (await persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096, lock: null }).load())!;
    expect(back[0]).toBe(9);
    // B's next save keeps every blob A's manifest names (A wrote them: B never removes them).
    pb[8192] = 5;
    await b.save(pb);
    const again = (await persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096, lock: null }).load())!;
    expect(again[8192]).toBe(5);
    expect(again[4096]).toBe(7);
  });
});

describe("fix round 2, CodeRabbit's second pass", () => {
  const image = (fill: number, pages = 3) => new Uint8Array(4096 * pages).fill(fill);

  it("indexer.ts:345: a purge of the shared index between two backfill pages: not `ready` (page one is gone)", async () => {
    const s = setup();
    const fts = inlineFts((await wasmMemory()).sql);
    const ix = searchIndexer({ e2ee: s.e2ee, fts, table: "docs", searchField: "body" });
    const other = searchIndexer({ e2ee: s.e2ee, fts, table: "docs", searchField: "title", name: "docs_title" });
    const pages = [await s.row(1, { title: "t", body: "one" }, { sealed: false }), await s.row(2, { title: "t", body: "two" }, { sealed: false })];
    let release!: () => void;
    const waiting = new Promise<void>((r) => (release = r));
    const st = ix.backfill(async (cursor) => {
      if (cursor !== null) await waiting;
      return { docs: [pages[cursor === null ? 0 : 1]], version: 1, shard: SHARD, fn: FN, cursor: cursor === null ? "1" : null };
    });
    await until(async () => (await ix.search("one")).length === 1);
    // Another indexer of the same database purges it (drops every table) while page two is fetched.
    other.purge();
    release();
    const r = await st;
    expect(r.state).not.toBe("ready");
    expect(r.partial).toBe(true);
  });

  it("memory-fts-worker.ts:134: a restore right after a purge waits for the reopen it started (not cancelled)", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(3);
    const persistence = (k: Uint8Array) => persistentEncryptedIndex({ blobs, key: k, name: "re" });
    const a = inlineFts((await wasmMemory()).sql, { persistence });
    a.define({ name: "mail" });
    await a.openPersistence!(key);
    await a.apply("mail", a.generation, [put("m", "checkpointed")]);
    await a.checkpoint!();
    const wiped = async (): Promise<FtsSql> => ({ ...(await wasmMemory()).sql, wipe: () => {} });
    const b = inlineFts(await wiped(), {
      persistence,
      // A slow reopen: it attaches after the restore's load resolved.
      reopen: async () => {
        await tick(30);
        return wiped();
      },
    });
    b.define({ name: "mail" });
    b.purge();
    expect(await b.openPersistence!(key)).toEqual({ restored: true });
    expect((await b.search("mail", '"checkpointed"')).map((h) => h.id)).toEqual(["m"]);
  });

  it("memory-fts-worker.ts:279: a page purge posted before the reply of a Worker-side purge: the batch after it applies", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(1);
    const persistence = (k: Uint8Array) => persistentEncryptedIndex({ blobs, key: k, name: "ov" });
    const a = inlineFts((await wasmMemory()).sql, { persistence });
    a.define({ name: "mail" });
    a.define({ name: "archive" });
    await a.openPersistence!(key);
    await a.apply("archive", a.generation, [put("x", "old")]);
    await a.checkpoint!();
    const ch = new MessageChannel();
    serveMemoryFts(ch.port1 as unknown as FtsEndpoint, async () => (await wasmMemory()).sql, { persistence });
    const fts = memoryFtsWorker(ch.port2 as unknown as FtsEndpoint);
    fts.define({ name: "mail" });
    // Refused by the Worker (its own purge), and, before that reply, a page purge and a batch under its generation.
    const restore = fts.openPersistence!(key);
    restore.catch(() => {});
    const g = fts.purge();
    expect(await fts.apply("mail", g, [put("m", "after both")])).toMatchObject({ applied: 1, dropped: false });
    await expect(restore).rejects.toMatchObject({ code: "E2eeInvalidInput" });
    expect((await fts.search("mail", '"after"')).map((h) => h.id)).toEqual(["m"]);
    // A batch built before the purge is still dropped.
    expect(await fts.apply("mail", g - 1, [put("z", "stale")])).toMatchObject({ dropped: true });
    ch.port1.close();
    ch.port2.close();
  });

  it("opfs-encrypted-vfs.ts:139: without a lock, two saves of one store run one after the other (a page never removed under the other)", async () => {
    const blobs = memoryBlobStore();
    const key = new Uint8Array(32).fill(5);
    // (In an object: TypeScript does not carry the callback's assignment into the outer flow.)
    const gate: { resume?: () => void } = {};
    let armed = false;
    let paused!: () => void;
    const atManifest = new Promise<void>((r) => (paused = r));
    const slow = {
      ...blobs,
      put: async (n: string, b: Uint8Array) => {
        if (n === "ix.m" && armed && !gate.resume) {
          const go = new Promise<void>((r) => (gate.resume = r));
          paused();
          await go;
        }
        return blobs.put(n, b);
      },
    };
    const st = persistentEncryptedIndex({ blobs: slow, key, name: "ix", pageSize: 4096, lock: null });
    await st.save(image(1));
    armed = true;
    const a = image(1);
    a[0] = 2;
    const sa = st.save(a);
    const b = image(1);
    b[4096] = 3;
    const sb = st.save(b);
    await atManifest;
    gate.resume!();
    await Promise.all([sa, sb]);
    const back = (await persistentEncryptedIndex({ blobs, key, name: "ix", pageSize: 4096, lock: null }).load())!;
    expect(back[4096]).toBe(3);
  });
});
