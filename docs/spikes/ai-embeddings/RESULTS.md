# Test 11 / R10 — Default Embedding Model in pt-BR

Run on 2026-11-04 on the FreeCorps account (`<ACCOUNT_ID>`), Workers AI via the REST API (`POST /ai/run/<model>`), using the CLI token (wrangler OAuth), without creating any resources. Script: `bench.ts`; data: `dataset.ts`; raw output: `evidence/run-2026-11-04.json`.

## Dataset

- 30 short documents from real support-inbox domains (billing, logistics, HR, product, email, LGPD), in pt-BR.
- 30 queries, **one relevant document per query**, phrased in different words: synonyms ("devolução" × "reembolso", return vs. refund), informal speech ("quando cai o VR?", "when does the meal voucher drop?"), missing accents ("nao consigo entrar", "I can't log in"), acronyms ("NF" for invoice, "e-CNPJ" for digital corporate certificate), mixed English ("too many requests"). Several documents are intentional near-misses (d05 × d06 × d27, d03 × d24).
- Metrics: Recall@1, Recall@3, MRR@10 (cosine similarity), dimensions, client-side latency (Campinas → Cloudflare, including RTT).
- Baseline: BM25 with the same tokenizer as `.searchIndex()` (no stemming) — shows that the dataset requires semantic matching.

## Results

| Model | Variant | Dims | R@1 | R@3 | MRR@10 | 1 query (median) | 30-doc batch |
|---|---|---|---|---|---|---|---|
| BM25 (`searchIndex` tokenizer) | — | — | 0.233 | 0.400 | 0.340 | — | — |
| `@cf/baai/bge-m3` | plain text | 1024 | **0.933** | **1.000** | **0.967** | 317 ms | 1.5 s |
| `@cf/google/embeddinggemma-300m` | search prompts (`task: search result \| query:` / `title: none \| text:`) | 768 | **0.933** | **1.000** | **0.967** | 382 ms | 0.7 s |
| `@cf/google/embeddinggemma-300m` | plain text | 768 | 0.900 | 0.933 | 0.931 | 363 ms | 1.1 s |
| `@cf/qwen/qwen3-embedding-0.6b` | `queries` (with instruction) / `documents` | 1024 | 0.867 | 0.967 | 0.921 | 2.6 s | 1.9 s |
| `@cf/qwen/qwen3-embedding-0.6b` | plain text | 1024 | 0.733 | 0.967 | 0.853 | 462 ms | 1.5 s |

Misses for the top two (rank of the relevant document):
- bge-m3: "preciso da NF da minha compra" ("I need the invoice for my purchase") → 2nd; "fiquei doente, como justifico a falta" ("I got sick, how do I justify my absence") → 2nd.
- embeddinggemma (prompts): "preciso da NF da minha compra" ("I need the invoice for my purchase") → 2nd; "quando cai o VR?" ("when does the meal voucher drop?") → 2nd.

## Decision

**Default: `@cf/baai/bge-m3`** (for `.vectorIndex({ embed })` and for `.aiSearchIndex()` instances).

- Ties embeddinggemma on quality in our dataset and sits well ahead of qwen3 (MRR 0.967 × 0.921) and BM25 (0.340).
- It is GA (embeddinggemma is marked `beta` in the catalog) and has published pricing ($0.0118 per million tokens).
- Does not depend on prompts: embeddinggemma loses 3.6 MRR points without search prompts, and a template bug in user code would go unnoticed.
- 60k-token context window on Workers AI (in AI Search, 512 tokens per chunk); 1024 dimensions fit within Vectorize's limit (32–1536).
- qwen3 is the AI Search default, but it performed worst here and was the slowest per query with instructions (2.6 s).

Configurable per index: `embed: { field, model }` and `aiSearchIndex(..., { embeddingModel })`. The runtime uses each model's documented input format (`queries`/`documents` for qwen3, prompts for embeddinggemma, `text` for the rest).

Limitations: 30 pairs is too small to separate bge-m3 from embeddinggemma; the tie should be revisited with real email-service traffic (follow-up). Latencies were measured from Brazil, RTT included.

## AI Search in pt-BR: porter × trigram Tokenizer (2026-11-05)

AI Search has no language or stemmer option. What it exposes is `indexing_options.keyword_tokenizer`, with `porter` (default, English stemming) or `trigram`. Measured with this pt-BR dataset across two real instances, same 30 documents, bge-m3, `keyword_match_mode: "or"`. Two runs produced identical results (`docs/spikes/remote/integrations-e2e.md` §5):

| Mode | porter MRR@10 (R@1 / R@3) | trigram MRR@10 (R@1 / R@3) |
|---|---|---|
| `hybrid` (RRF) | 0.681 (0.567 / 0.700) | 0.717 (0.567 / 0.800) |
| `keyword` | 0.385 (0.267 / 0.433) | 0.332 (0.267 / 0.367) |
| `vector` | **0.950** (0.900 / 1.000) | **0.950** (0.900 / 1.000) |

Trigram helps hybrid search slightly, but the keyword side still drags down the fused ranking. Recommendation for pt-BR: `aiSearchIndex(..., { defaultMode: "vector" })`. When hybrid search is needed (codes, names, exact terms), use `keywordTokenizer: "trigram"`.
