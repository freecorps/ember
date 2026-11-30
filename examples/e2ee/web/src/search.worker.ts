// The local search index (module Worker): FTS5 on the official sqlite-wasm build in `:memory:`. Decrypted text lives
// only in this Worker's RAM; every lock() drops the tables and zero-fills the Wasm heap.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { serveMemoryFts, sqliteWasmFts } from "@freecorps/ember-e2ee/search/worker";

serveMemoryFts(self as never, () => sqliteWasmFts(sqlite3InitModule as never));
