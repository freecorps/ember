// The search test page (real Chromium): an EmberClient with the E2EE plugin and OFFLINE storage on the browser's
// IndexedDB (`@freecorps/ember-offline`) wrapped by `e2eeOfflineStorage`, against an in-page FakeEmberServer seeded
// with a MIXED table (envelopes sealed in Node, documents in clear); the local index in a module Worker
// (sqlite-wasm `:memory:`); the hybrid search over both. `window.t` is driven by page.evaluate.
import { EmberClient, decodeJson, encodeJson, unsafeRef } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";
import { e2eeClient, type E2eeClient } from "@freecorps/ember-e2ee/client";
import { e2eeOfflineStorage } from "@freecorps/ember-e2ee/offline";
import { compileQuery, hybridSearch, matchesQuery, memoryFtsWorker, queryPages, searchIndexer, type FtsPort, type HybridSearch, type SearchIndexer } from "@freecorps/ember-e2ee/search";
import { verifyOrgSigchain, type SignedLink, type SignatureKey } from "@freecorps/ember-e2ee/sigchain";
import { defineSchema, defineTable, v, type E2eeClientManifest } from "@freecorps/ember-server";

type Start = { manifest: E2eeClientManifest; links: SignedLink[]; creator: SignatureKey; rows: Record<string, unknown>[]; window: number };
type Row = { _id: string; _e2ee?: unknown; body?: string; folder: string };

const schema = defineSchema({
  tables: { docs: defineTable({ folder: v.string(), title: v.string(), body: v.string() }).e2ee({ mode: "optional", scope: "org", fields: ["title", "body"] }) },
});

const t = {
  client: null as EmberClient | null,
  e2ee: null as E2eeClient | null,
  fts: null as FtsPort | null,
  indexer: null as SearchIndexer | null,
  search: null as HybridSearch | null,
  org: null as null | (() => ReturnType<typeof verifyOrgSigchain>),
  recent: 0,
  start(encoded: string) {
    const o = decodeJson(encoded) as Start;
    t.org = () => verifyOrgSigchain(o.links, { orgId: "acme", creatorMasterKey: o.creator });
    const server = new FakeEmberServer({
      queries: {
        "docs:recent": (db) => db.all<Row>("docs").slice(-o.window).reverse(),
        "docs:sealedPage": (db, { paginationOpts }) => {
          const rows = db.all<Row>("docs").filter((d) => d._e2ee).reverse();
          const from = paginationOpts.cursor === null ? 0 : Number(paginationOpts.cursor);
          const page = rows.slice(from, from + paginationOpts.numItems);
          return { page, isDone: from + page.length >= rows.length, continueCursor: String(from + page.length) };
        },
        // The server's `.searchIndex()`: documents in clear only (its FTS5 triggers skip `_e2ee`), the same terms.
        "docs:search": (db, { text, folder, limit }) => {
          const q = compileQuery(text);
          return db
            .all<Row>("docs")
            .filter((d) => !d._e2ee && matchesQuery(d.body, q) && (folder === undefined || d.folder === folder))
            .slice(0, limit);
        },
      },
      mutations: {
        seed: (db, { rows }) => {
          for (const r of rows) db.insert("docs", r);
        },
      },
    });
    server.mutateDirect("org:acme", "seed", { rows: o.rows });
    const e2ee = e2eeClient({ manifest: o.manifest });
    t.e2ee = e2ee;
    t.fts = memoryFtsWorker(new Worker("./search-worker.js", { type: "module" }));
    t.indexer = searchIndexer({ e2ee, fts: t.fts, table: "docs", searchField: "body", filterFields: ["folder"] });
    const storage = e2eeOfflineStorage(indexedDbStorage({ schema, name: "e2ee-search", queries: {} }), { e2ee, search: [{ indexer: t.indexer, fn: "docs:recent" }] });
    t.client = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, defaultShard: "org:acme", heartbeat: false, httpFirst: false, storage, plugins: [e2ee.plugin] });
    const c = t.client;
    t.search = hybridSearch({ indexer: t.indexer, server: ({ text, filters, limit }) => c.query(unsafeRef<"query">("docs:search"), { text, limit, ...filters }) as Promise<unknown[]> });
    c.subscribe(unsafeRef<"query">("docs:recent"), {}, {}, (s) => {
      if (s.status === "success") t.recent = (s.value as unknown[]).length;
    });
  },
  unlock(encodedSecrets: string) {
    for (const [scope, s] of decodeJson(encodedSecrets) as Array<[string, Uint8Array]>) t.e2ee!.keyring.addScope({ orgId: "acme", chainGen: 1, scope, epoch: 1 }, s, "x25519");
    t.e2ee!.unlock({ userId: "ana", org: t.org!() });
  },
  async backfill() {
    return t.indexer!.backfill(queryPages(t.client! as never, unsafeRef<"query">("docs:sealedPage"), {}, { numItems: 7 }));
  },
  async stats() {
    return { ...(await t.fts!.stats(t.indexer!.name)), status: t.indexer!.status(), recent: t.recent };
  },
  /** The hybrid search, as plain data (encodeJson) for the test to check. */
  async find(text: string, filters?: Record<string, unknown>) {
    const r = await t.search!.search(text, { limit: 500, ...(filters ? { filters } : {}) });
    return encodeJson({ refused: r.refused, hits: r.hits.map((h) => ({ id: h.id, sources: h.sources, encrypted: h.encrypted, title: (h.doc as { title?: string }).title, snippet: h.snippet, highlight: h.highlight })) });
  },
  async localOnly(text: string) {
    return (await t.indexer!.search(text, { limit: 500 })).map((h) => h.id);
  },
  async persist(key: number[]) {
    const k = new Uint8Array(key);
    const opened = await t.fts!.openPersistence!(k);
    const saved = await t.fts!.checkpoint!();
    return { opened, saved };
  },
  async restore(key: number[]) {
    return t.fts!.openPersistence!(new Uint8Array(key));
  },
  lock: () => t.e2ee!.lock(),
  /** How many times each needle occurs in everything the origin stores: IndexedDB (every record) and OPFS (every file). */
  async disk(needles: string[]) {
    const enc = new TextEncoder();
    const chunks: { where: string; bytes: Uint8Array }[] = [];
    for (const info of (await indexedDB.databases()) ?? []) {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name!);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      for (const store of Array.from({ length: db.objectStoreNames.length }, (_, i) => db.objectStoreNames.item(i)!)) {
        const all = await new Promise<unknown[]>((res, rej) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        chunks.push({ where: `idb:${info.name}/${store}`, bytes: enc.encode(encodeJson(all)) });
      }
      db.close();
    }
    const walk = async (d: FileSystemDirectoryHandle, path: string): Promise<void> => {
      for await (const [name, h] of (d as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        if (h.kind === "directory") await walk(h as FileSystemDirectoryHandle, `${path}/${name}`);
        else chunks.push({ where: `opfs:${path}/${name}`, bytes: new Uint8Array(await (await (h as FileSystemFileHandle).getFile()).arrayBuffer()) });
      }
    };
    await walk(await navigator.storage.getDirectory(), "");
    const count = (hay: Uint8Array, needle: Uint8Array) => {
      let n = 0;
      outer: for (let i = 0; i + needle.length <= hay.length; i++) {
        for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
        n++;
      }
      return n;
    };
    const hits: Record<string, number> = {};
    const opfsHits: Record<string, number> = {};
    for (const s of needles) {
      hits[s] = chunks.reduce((n, c) => n + count(c.bytes, enc.encode(s)), 0);
      opfsHits[s] = chunks.filter((c) => c.where.startsWith("opfs:")).reduce((n, c) => n + count(c.bytes, enc.encode(s)), 0);
    }
    return { hits, opfsHits, idbBytes: chunks.filter((c) => c.where.startsWith("idb:")).reduce((n, c) => n + c.bytes.length, 0), opfsFiles: chunks.filter((c) => c.where.startsWith("opfs:")).length, where: chunks.map((c) => c.where) };
  },
};
(globalThis as { t?: typeof t }).t = t;
