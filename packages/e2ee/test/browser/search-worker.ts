// The search page's module Worker: the local FTS5 index on the official sqlite-wasm build, in `:memory:`, with the
// opt-in encrypted persistence on this origin's OPFS (directory `ember-search`).
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { opfsBlobStore, persistentEncryptedIndex, serveMemoryFts, sqliteWasmFts, type BlobStore, type OpfsDirectory } from "@freecorps/ember-e2ee/search/worker";

const dir = (navigator as unknown as { storage: { getDirectory(): Promise<{ getDirectoryHandle(n: string, o: { create: boolean }): Promise<OpfsDirectory> }> } }).storage
  .getDirectory()
  .then((root) => root.getDirectoryHandle("ember-search", { create: true }))
  .then(opfsBlobStore);
const blobs: BlobStore = {
  get: async (n) => (await dir).get(n),
  put: async (n, b) => (await dir).put(n, b),
  delete: async (n) => (await dir).delete(n),
  list: async () => (await dir).list(),
};
serveMemoryFts(self as never, () => sqliteWasmFts(sqlite3InitModule as never), { persistence: (key) => persistentEncryptedIndex({ blobs, key, name: "docs", pageSize: 4096 }) });
