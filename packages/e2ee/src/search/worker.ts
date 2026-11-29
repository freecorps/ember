/**
 * `@freecorps/ember-e2ee/search/worker`: the Worker half of the local search index (`memory-fts-worker.ts`). The
 * app's module Worker imports `@sqlite.org/sqlite-wasm` (optional peer) itself:
 *
 *   import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
 *   import { serveMemoryFts, sqliteWasmFts } from "@freecorps/ember-e2ee/search/worker";
 *   serveMemoryFts(self, () => sqliteWasmFts(sqlite3InitModule));
 *
 * Opt-in encrypted persistence (>100k documents): `serveMemoryFts(self, open, { persistence: (key) =>
 * persistentEncryptedIndex({ blobs: opfsBlobStore(dir), key, name: "mail" }) })`, then `fts.openPersistence(key)`
 * after unlock and `fts.checkpoint()` now and then from the page.
 */
export { serveMemoryFts, sqliteWasmFts, type FtsEndpoint } from "./memory-fts-worker.ts";
export { memoryBlobStore, opfsBlobStore, persistentEncryptedIndex, type BlobStore, type EncryptedIndexStore, type OpfsDirectory } from "./opfs-encrypted-vfs.ts";
export { oo1Sql, type FtsSql, type Oo1Database, type Oo1Module } from "./fts.ts";
