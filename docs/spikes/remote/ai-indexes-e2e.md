# External Indexes E2E in Cloudflare Production (PLAN §6, §13, §14 — Phase 5b)

Run on 2026-11-04, between ~22:30 and ~23:50 UTC, on the FreeCorps account (`<ACCOUNT_ID>`). Only `ember-spike-*`
resources were created; all were deleted at the end (see Cleanup).

- **Project.** `ember init` (`project: "spike-ai"`, env `test`, var `EMBER_TRACE=1`, metrics in dataset
  `ember_spike_metrics`) in `packages/cli/.tmp/ember-spike-ai` (deleted at the end). Worker `ember-spike-ai-test`.
  Account registry disabled (`registry: false`): no D1 created.
- **Schema.**
  ```ts
  notes: defineTable({ title: v.string(), body: v.string(), lang: v.string(), topic: v.string(), vec: v.optional(v.array(v.number())) })
    .vectorIndex("semantic", { embed: "body", filterFields: ["topic"] })                          // Workers AI bge-m3, 1024 dims
    .vectorIndex("by_vec", { vectorField: "vec", dimensions: 32, metric: "cosine", filterFields: ["lang"] })
    .aiSearchIndex("hybrid", { fields: ["title", "body"], filterFields: ["topic"] })
  ```
  Actions `semantic` (`ctx.vectorSearch(..., { text })`), `similar` (`{ vector }`), `hybrid` (`ctx.aiSearch`, with
  `mode`/`fusion`); mutations `addMany`, `patch`, `remove`.
- **Driver.** `docs/spikes/remote/scripts/ai-indexes-e2e.ts` (phases `deploy`, `load`, `search`, `update`,
  `durations`, `metric`, `destroy`), calling the CLI programmatic API (`deploy`, `destroy`) and `fetch` against the URLs.
- **Secrets.** Cloudflare token via the CLI (wrangler OAuth), in memory. Random admin token per process, in
  memory. Outputs redacted (`<ACCOUNT_ID>`, `<subdomain>`, local paths).
- **Data.** The 30 pt-BR documents and 30 queries from `docs/spikes/ai-embeddings/dataset.ts` (one correct answer per
  query), in shard `global:main`, plus 1 document in `global:other` (isolation).

## 1. Deploy (`ember deploy --env test --wait`)

```
deploy ember-spike-ai-test: create (new DO classes: Shard, System)
  bundle 310.6 KiB sha256 933be9fd58aa
  ai indexes: ember-spike-ai-test-notes-semantic-2d7cc194, ember-spike-ai-test-notes-by-vec-f93e3e4d,
    ember-spike-ai-test__notes_hybrid_e091d3, ember-spike-ai-test-indexing
    (vectorize …-by-vec-f93e3e4d; vectorize …-by-vec-f93e3e4d metadata lang:string;
     ai-search ember-spike-ai-test__notes_hybrid_e091d3; queue ember-spike-ai-test-indexing)
  uploaded ember-spike-ai-test (created Shard, System)
  ai indexes: indexing queue consumer added
ember-spike-ai-test → https://ember-spike-ai-test.<subdomain>.workers.dev
  shards ready: global:main
deploy (cosine) took 32433 ms
```

- Worker upload with the new bindings accepted in a single Script PUT alongside the DO `exports`:
  `{"type":"vectorize","name":"EMBER_VEC__notes__semantic","index_name":"…"}`, `{"type":"ai_search","name":"EMBER_AIS__notes__hybrid","instance_name":"…"}`,
  `{"type":"ai","name":"EMBER_AI"}`, `{"type":"queue","name":"EMBER_INDEXING",…}`.
- AI Search instance created with `embedding_model: @cf/baai/bge-m3`, `cache: false`, `custom_metadata: [{topic,text}]`,
  `retrieval_options.keyword_match_mode: "or"` (namespace `default`).
- **Three real-API findings, fixed in code before this deploy passed:**
  1. Vectorize rejects a 3-dimensional index: `3003 vectorize.index.invalid_config - Dimensions must be in range: [32, 1536]`.
     `defineSchema` now rejects values outside 32..1536.
  2. `GET …/metadata_index/list` returns `indexType: "String"`; create accepts `"string"`. The comparison was
     case-sensitive and a redeploy tried to recreate it (`40004 metadata index already exists`). Fixed
     (case-insensitive comparison; 40004 = already exists).
  3. (In destroy, section 7.)

## 2. Write → searchable (`load`)

One mutation with 30 documents (855 ms HTTP), polling the actions from the end of the write:

| Index | Searchable after |
|---|---|
| Vectorize `by_vec` (30 vectors, values from document) | 74.3 s |
| Vectorize `semantic` (bge-m3 embed in consumer) | 89.3 s |
| AI Search `hybrid` | 95.6 s |

Where the time goes (`ember:index` lines with `EMBER_TRACE=1`, standalone patches afterward):

```
ember:index {"index":"notes.hybrid","upserted":1,"attempt":1,"queuedMs":637,"deliverMs":2033}
ember:index {"index":"notes.semantic","upserted":1,"attempt":1,"queuedMs":2670,"deliverMs":995}
ember:index {"index":"notes.hybrid","upserted":1,"attempt":1,"queuedMs":3429,"deliverMs":1901}
ember:index {"index":"notes.semantic","upserted":1,"attempt":1,"queuedMs":5330,"deliverMs":936}
```

The message reaches the consumer 0.6–5.3 s after commit, and delivery takes ~1 s (embed + upsert into Vectorize) or ~2 s
(upload into AI Search). **The rest (minutes) is asynchronous indexing inside the services themselves.** AI Search returned
`AiSearchError: ai_search_instance_overloaded` and `DownstreamConfigApiError: rag_config_api request timed
out after 30000ms` several times; the consumer retried with backoff and delivered afterward. The patch only changed `body`: `by_vec` (fields
`vec`, `lang`) did **not** receive a message (per-field change detection, in production).

## 3. Search quality and latency (`search`, before any update)

30 queries, HTTP action from Campinas (latency includes RTT + Worker + service):

| Path | R@1 | R@3 | MRR@10 | action p50 / p95 |
|---|---|---|---|---|
| `ctx.vectorSearch` semantic (Vectorize + bge-m3, via Ember) | 0.933 | 1.000 | **0.967** | 483 / 830 ms |
| `ctx.aiSearch` `mode: "vector"` | 0.900 | 1.000 | **0.950** | 747 / 1086 ms |
| `ctx.aiSearch` `mode: "hybrid"` (RRF, default) | 0.50–0.53 | 0.667 | 0.63–0.65 | 851–955 / 1287–2343 ms |
| `ctx.aiSearch` `mode: "keyword"` | 0.267 | 0.40–0.43 | 0.37–0.39 | 562–663 / 783–852 ms |
| `ctx.aiSearch` `fusion: "max"` (post-update run) | 0.233 | 0.367 | 0.368 | 792 / 1223 ms |

- Vectorize via Ember matches the offline bge-m3 test MRR exactly (0.967): outbox, consumer embedding, and
  querying with the same model lose nothing.
- **AI Search hybrid hurts pt-BR:** the BM25 side uses the `porter` tokenizer (English stemming) and, during fusion,
  drags down what vector search got right. For pt-BR, use `mode: "vector"`. `fusion: "max"` is even worse. (Ranges: two runs;
  the post-update run had 5 relevant documents modified/deleted and therefore lower numbers across all rows.)
- Filters: `semantic` with `topic: "rh"` → only the 4 HR documents (`d14, d24, d13, d15`); AI Search with
  `topic: "rh"` → `d13, d14`; `by_vec` with `lang: "en"` → only `en` documents.
- **Per-shard isolation:** from shard `global:other`, `ctx.vectorSearch` (namespace) and `ctx.aiSearch` (folder) return
  1 result each—its own document, and none from `global:main`.

## 4. Update and delete (`update`)

`patch` on one document's `body` and `delete` of another, polling until reflected:

| | Vectorize (semantic) | AI Search |
|---|---|---|
| modified document found by new text | 210.0 s | 212.8 s |
| deleted document disappears from results | 210.7 s | 214.3 s |

(A first run was interrupted by a client-side network error—`socket connection was closed
unexpectedly` on the laptop—and repeated with other documents. The driver now retries idempotent calls.)

## 5. Metric change: new index + backfill (`metric`)

`by_vec` changed from `cosine` to `euclidean` (immutable in Vectorize):

```
deploy ember-spike-ai-test: code-only
  ai indexes: … ember-spike-ai-test-notes-by-vec-4907be06 … (vectorize ember-spike-ai-test-notes-by-vec-4907be06;
    vectorize ember-spike-ai-test-notes-by-vec-4907be06 metadata lang:string)
  uploaded version f7674804-… (#2)
  deployed f7674804@100%
  ai indexes: deleted vectorize ember-spike-ai-test-notes-by-vec-f93e3e4d
waiting for shards to migrate (schema 2b0dc98f9c37)...
  global:main: backfilling notes.by_vec (30 rows left)
  shards ready: global:main
```

- New index created before upload; old one deleted only after deploy reached 100%; the shard ran the staged backfill
  through the outbox. Afterward: `similar` returns `d01` with distance **0** (euclidean metric: lower is better), followed by
  `1.009, 1.478…`.
- The exact refill time was not measured: the driver lost the id map across the redeploy (fixed) and the check only ran
  on a second redeploy, when the index was already populated.
- The second redeploy (code-only, same schema) showed `ai indexes: … (ok)`: nothing created, bindings kept.

## 6. Durations (`durations`, Analytics Engine SQL)

Traffic: 10 × (HTTP `notes:count` + HTTP `notes:addMany`) and 10 `mut` over WebSocket with an open subscription, plus the
actions from earlier phases. `ember_spike_metrics`, project `spike-ai`:

| kind | timing | n | p50 | mean | min | max |
|---|---|---|---|---|---|---|
| query | rpc | 20 | 8 ms | 21.7 ms | 6 ms | 131 ms |
| mutation | rpc | 30 | 42 ms | 93.8 ms | 39 ms | 236 ms |
| mutation | commit | 8 | 49 ms | 49 ms | 49 ms | 49 ms |
| subscription | none | 5 | 0 | 0 | 0 | 0 |
| action | wall | 445 | 553 ms | 578 ms | 181 ms | 6233 ms |

- Previously (Phase 4b, `platform-e2e.md`), every query/mutation reported **0 ms**. Now: `rpc` = wall time in the Worker
  around the DO RPC (hop + queue + execution + durable commit for mutations); `commit` = from receiving `mut` in the DO
  until `storage.sync()` (one group commit batch: all items share the same end timestamp); `none` = subscription
  re-execution, synchronous inside the DO, unmeasurable in production (0, as expected).
- `commit` n=8: the second batch of `mut` reused the same `mid`/`clientId` and was deduplicated (no execution, no
  data point).

## 7. Cleanup (`ember destroy --env test --yes`)

First attempt:
```
FAILED: DELETE worker ember-spike-ai-test: Cannot delete this Worker as it is a consumer for a Queue. Remove it from
the Queue's consumers first, then retry.
```
Fixed (`destroy` detaches the Worker from the env's queue consumers first). Second attempt:
```
  detached ember-spike-ai-test from queue ember-spike-ai-test-indexing
  deleted worker ember-spike-ai-test
  deleted vectorize ember-spike-ai-test-notes-by-vec-4907be06
  deleted vectorize ember-spike-ai-test-notes-semantic-2d7cc194
  deleted ai-search ember-spike-ai-test__notes_hybrid_e091d3
  deleted queue ember-spike-ai-test-indexing
after destroy: {"workers":[],"vectorize":[],"aiSearch":[],"queues":[],"d1":[],"durableObjectNamespaces":[]}   (filter /ember-spike/)
```
Independent verification via GET for each resource name:
```
GET /workers/scripts/ember-spike-ai-test                               -> 404 [10007 This Worker does not exist on your account.]
GET /vectorize/v2/indexes/ember-spike-ai-test-notes-semantic-2d7cc194  -> 410 [3005 vectorize.index.deleted]
GET /vectorize/v2/indexes/ember-spike-ai-test-notes-by-vec-4907be06    -> 410 [3005 vectorize.index.deleted]
GET /vectorize/v2/indexes/ember-spike-ai-test-notes-by-vec-f93e3e4d    -> 410 [3005 vectorize.index.deleted]   (deleted by the section 5 deploy prune)
GET /ai-search/namespaces/default/instances/ember-spike-ai-test__notes_hybrid_e091d3 -> 404 [7002 ai_search_not_found]
GET /ai-search/namespaces/default/instances/ember-spike-probe          -> 404 [7002 ai_search_not_found]   (API probe, below)
queues named ember-spike-ai-test-indexing: 0
```
The pre-run inventory had no `ember-spike-*` resources. Only the data points in the Analytics Engine dataset
`ember_spike_metrics` remain (datasets are not deletable resources; same dataset used by earlier spikes).

## Appendix: AI Search API probe (before implementation)

Instance `ember-spike-probe` (REST, namespace `default`), deleted at the end (404 above):
- `POST …/instances {id, custom_metadata}` → 201 in 3.1 s. Instance defaults: `embedding_model: @cf/qwen/qwen3-embedding-0.6b`,
  `cache: true` (`close_enough`, TTL 172800 s), `keyword_tokenizer: porter`, `keyword_match_mode: and`.
- `POST …/items` multipart (`file` + `metadata` JSON + `wait_for_completion`) → 200 in ~26 s (25 s budget),
  item still `queued`/`running`. Re-uploading the **same key** returned the **same id** with updated metadata (overwrites).
- `GET …/items?key=<key>` finds the item by exact key; `DELETE …/items/<id>` → 200, and again → 200 (idempotent);
  the deleted chunk still appeared in search right afterward and disappeared minutes later.
- Search with the default cache returned the **old** text minutes after replacement (same score 0.5711); with
  `cache: { enabled: false }` it returned the new one (0.8272). That is why Ember creates instances with `cache: false` and disables
  caching per query.
- `filters: { folder: "s-aaa/" }` isolates the folder; combined with custom metadata (`prio: { $lte: 1 }`) it works.
- Keyword `and` failed to match `"estorno no cartão"`; `or` matched, and `"cartao"` matches `"cartão"`.
