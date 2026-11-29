/**
 * `@freecorps/ember-e2ee/search` (docs/design/e2ee.md §8, PR 6): complete search over tables in clear, encrypted or
 * mixed. The local FTS5 index of decrypted documents (`MemoryFts`, in a Worker by default: `memoryFtsWorker` +
 * `@freecorps/ember-e2ee/search/worker`), the Search Indexer (backfill + incremental, `searchStatus`), the hybrid
 * search (local + server, dedup, RRF, the same snippet / highlight on both sides) and the opt-in encrypted persistence
 * of the index (`persistentEncryptedIndex`). Client-side only (no Node nor Cloudflare API).
 */
export { compileQuery, escapeHtml, highlight, matchesQuery, renderParts, snippet, type CompiledQuery, type HighlightPart, type SearchTokenizer, type Snippet } from "./text.ts";
export { expoSqliteSql, MemoryFts, oo1Sql, type ExpoSqliteDatabase, type FtsApplied, type FtsDelete, type FtsHit, type FtsIndexSpec, type FtsOp, type FtsParam, type FtsPut, type FtsSql, type FtsStats, type MemoryFtsOptions, type Oo1Database, type Oo1Module } from "./fts.ts";
export { inlineFts, memoryFtsWorker, type FtsEndpoint, type FtsPort } from "./memory-fts-worker.ts";
export { queryPages, searchIndexer, SearchIndexer, type BackfillPage, type HydratingClient, type IndexBatch, type SearchIndexerOptions, type SearchStatus } from "./indexer.ts";
export { hybridSearch, HybridSearch, type HybridSearchOptions, type HybridSearchResult, type SearchHit, type SearchSource } from "./hybrid-search.ts";
export { deriveSearchIndexKey, memoryBlobStore, opfsBlobStore, persistentEncryptedIndex, SEARCH_INDEX_PAGE_SIZE, type BlobStore, type EncryptedIndexStore, type OpfsDirectory } from "./opfs-encrypted-vfs.ts";
