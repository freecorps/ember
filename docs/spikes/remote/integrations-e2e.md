# Cloudflare Integrations E2E in Production (PLAN §13, §6, §11)

Run on 2026-11-05, between ~04:25 and ~05:05 UTC, on the FreeCorps account (`<ACCOUNT_ID>`). Only `ember-spike-*` resources
were created; all were deleted at the end and removal was verified via GET (see Cleanup).

- **Project.** `ember init --auth` (`project: "spike-integ"`, env `e2e`, `metrics.enabled: false`,
  `resources.browser: true`, `auth.turnstile: true`) in `packages/cli/.tmp/ember-spike-integ` (deleted at the end).
  Worker `ember-spike-integ-e2e`. Account registry disabled (`registry: false`): no D1 created.
- **Schema.**
  ```ts
  notes: defineTable({ title: v.string(), body: v.string(), topic: v.string() })
    .vectorIndex("semantic", { embed: "body", filterFields: ["topic"], shardIsolation: "filter" })
    .aiSearchIndex("kb_porter", { fields: ["title", "body"], defaultMode: "vector" })
    .aiSearchIndex("kb_trigram", { fields: ["title", "body"], keywordTokenizer: "trigram" })
  ```
  Actions `notes:semantic`, `notes:kb` (index and `mode`), `tools:pdf` / `tools:shot` (`ctx.browser`),
  `tools:secretHash` (truncated sha256 of an env var, never the value).
- **Driver.** `docs/spikes/remote/scripts/integrations-e2e.ts` (Node, not Bun: wrangler's remote proxy refuses Bun),
  phases `deploy,env,turnstile,browser,load,search,remote-dev` and then `destroy,verify-gone`, using the CLI's
  programmatic API (`deploy`, `envSet/envList/envGet/envRm`, `dev`, `destroy`).
- **Secrets.** Cloudflare token via the CLI (wrangler OAuth), in memory only; random admin token per process,
  in memory only; the test value of `E2E_SECRET` as well (the log only contains booleans and hashes). Outputs redacted
  (`<ACCOUNT_ID>`, `<subdomain>`, local paths). Wrangler's own log was checked: no tokens.
- **Data.** The 30 pt-BR documents and 30 queries from `docs/spikes/ai-embeddings/dataset.ts`, in `global:main`, plus
  1 document in `global:other` (isolation).

## 1. Deploy (provisioning)

```
deploy ember-spike-integ-e2e: create (new DO classes: Shard, System, Auth)
  bundle 2479.2 KiB sha256 76e9c00a6ff7
  auth: https://ember-spike-integ-e2e.<subdomain>.workers.dev (EMBER_AUTH_SECRET generated now)
  warning: auth.turnstile is on but ember-spike-integ-e2e has no TURNSTILE_SECRET_KEY: sign-up/sign-in answer 500 until `ember env set TURNSTILE_SECRET_KEY --env e2e`
  ai indexes: … (vectorize ember-spike-integ-e2e-notes-semantic-93fa1e74; vectorize …-semantic-93fa1e74 metadata _shard:string;
    vectorize …-semantic-93fa1e74 metadata topic:string; ai-search ember-spike-integ-e2e__notes_kb_porter_54cedd;
    ai-search ember-spike-integ-e2e__notes_kb_trigram_4d8ba3; queue ember-spike-integ-e2e-indexing)
  uploaded ember-spike-integ-e2e (created Shard, System, Auth)
  auth: embedded the JWKS (1 key) as EMBER_AUTH_JWKS
first deploy: deploy took 87438 ms (strategy create); bindings: …, browser:EMBER_BROWSER, vectorize:EMBER_VEC__notes__semantic,
  ai_search:EMBER_AIS__notes__kb_porter, ai_search:EMBER_AIS__notes__kb_trigram, ai:EMBER_AI, queue:EMBER_INDEXING
```

- The `{ "type": "browser", "name": "EMBER_BROWSER" }` binding was accepted on script upload.
- `_shard` was created as a metadata index (`string`) **before** `topic` and before upload.
- `POST /ai-search/namespaces/default/instances` accepted `indexing_options.keyword_tokenizer: "trigram"`. GET
  returns `{"keyword_tokenizer":"trigram","use_ocr":false}` (and `porter` on the other instance).

## 2. `ember env` (Worker secrets)

```
ember env set E2E_SECRET: {"kind":"secret","created":true}
ember env set TURNSTILE_SECRET_KEY (test secret, always passes): {"kind":"secret","created":true}
ember env list: E2E_SECRET:secret EMBER_ADMIN_TOKEN:secret(managed) EMBER_AUTH_JWKS:secret(managed) EMBER_AUTH_SECRET:secret(managed) TURNSTILE_SECRET_KEY:secret
list output contains the value: false
ember env get (no --reveal): {"name":"E2E_SECRET","kind":"secret","managed":false} has value: false
ember env get --reveal matches what was set: true
--reveal EMBER_AUTH_SECRET refused: EMBER_AUTH_SECRET is managed by ember and is never revealed
--reveal EMBER_ADMIN_TOKEN refused: EMBER_ADMIN_TOKEN is managed by ember and is never revealed
set EMBER_ADMIN_TOKEN refused: EMBER_ADMIN_TOKEN: EMBER_* names are managed by ember (deploy, keys rotate); pick another name
secret visible to actions 159 ms after ember env set returned
deploy ember-spike-integ-e2e: code-only
  auth: … (EMBER_AUTH_SECRET kept from the previous deploy)
  uploaded version 87878596-… (#5)
  deployed 87878596@100%
after redeploy, ember env list: E2E_SECRET TURNSTILE_SECRET_KEY
after redeploy, actions see the same E2E_SECRET: true
```

- `PUT …/secrets` publishes a new version immediately: the action saw the secret 159 ms later.
- A code-only deploy (adding a new function) preserves secrets: uploads send `keep_bindings: secret_text`.
- `--reveal` goes through `POST /api/_ember/env/reveal`, which requires the admin token; `EMBER_*` names are refused in both
  directions.

## 3. Turnstile in auth (Cloudflare test keys)

```
sign-up without token: 400 MISSING_RESPONSE
sign-up with the dummy token (secret 1x…AA, always passes): 200 user created
sign-in without token: 400 MISSING_RESPONSE
sign-in with the dummy token: 200 session token issued
sign-in with the always-fail secret (2x…AA): 403 VERIFICATION_FAILED (6119 ms after the secret change)
```

- Verification uses Better Auth's `captcha` plugin (`cloudflare-turnstile`) against the real siteverify endpoint. It runs
  in the Worker before password hashing.
- Swapping the secret via `ember env set` took effect in ~6 s.
- The local suite (`packages/auth/test/turnstile.test.ts`, also against real siteverify) covers additional cases:
  `3x…AA` (already-used token) → 403; mismatched `expectedAction` → 403; missing secret → 500 `CAPTCHA_NOT_CONFIGURED`;
  no password hashing spent when the request is rejected.

## 4. `ctx.browser` (Browser Rendering quick actions)

```
deployed ctx.browser.pdf: 26839 bytes, application/pdf, starts with "%PDF-1.4", browserMs 0, action 1445 ms
deployed pdf pages: 1; sha256 36f87679b2f48989
deployed ctx.browser.screenshot: {"size":21798,"contentType":"image/png","png":true,"browserMs":0}
```

- Invoice HTML → A4 PDF with margins and CSS. The file is at `evidence/integrations-deployed-invoice.pdf`: one
  page, rendered and verified.
- The `X-Browser-Ms-Used` header returned `0` for quick actions. `browserMs` reflects the header as returned.

## 5. Vectorize with `shardIsolation: "filter"` and AI Search porter × trigram (`load`, `search`)

Write → searchable (30 docs in one mutation, 1025 ms HTTP):

| Index | Searchable after |
|---|---|
| Vectorize `semantic` (bge-m3, `_shard` as filter) | 83.9 s |
| AI Search `kb_porter` | 166.1 s |
| AI Search `kb_trigram` | 169.6 s |

Quality (30 pt-BR queries, one correct answer each). Two runs were performed, the second ~4 min after the first, and
the quality metrics came out identical. Latency is HTTP action latency from Campinas.

| Path | R@1 | R@3 | MRR@10 | p50 / p95 (ms) |
|---|---|---|---|---|
| `ctx.vectorSearch` semantic, shard as filter | 0.933 | 1.000 | **0.967** | 359–720 / 823–2082 |
| AI Search porter, `hybrid` | 0.567 | 0.700 | 0.681 | 662–673 / 1089–1552 |
| AI Search porter, `keyword` | 0.267 | 0.433 | 0.385 | 543 / 652–739 |
| AI Search porter, `vector` | 0.900 | 1.000 | **0.950** | 575–621 / 769–1398 |
| AI Search **trigram**, `hybrid` | 0.567 | 0.800 | 0.717 | 644–783 / 1147–2022 |
| AI Search **trigram**, `keyword` | 0.267 | 0.367 | 0.332 | 510–513 / 603–769 |
| AI Search trigram, `vector` | 0.900 | 1.000 | **0.950** | 609–648 / 813–983 |
| AI Search porter, no `mode` (`defaultMode: "vector"`) | 0.900 | 1.000 | 0.950 | 640–1188 / 900–2246 |

- **Shard-as-filter costs no quality.** MRR matches namespace mode (0.967, `ai-indexes-e2e.md`).
- **Isolation with filter:** from `global:other`, search returns 1 result—its own document—and nothing from
  `global:main`. `topic: "rh"` combined with `_shard` returns only the 4 HR docs (`d13, d14, d15, d24`).
- **Tokenizer:** AI Search only offers `porter` (English stemming) or `trigram`. There is no language or stemmer
  option (API checked in 2026-11).
  - Trigram slightly improves hybrid: MRR 0.681 → 0.717 and R@3 0.70 → 0.80.
  - Pure keyword gets worse: 0.385 → 0.332.
  - Neither comes close to vector (0.950).
- **Recommendation for pt-BR:** `defaultMode: "vector"` on the index (callers can pass `mode` per query if needed). If
  hybrid is needed (exact terms, codes, names), use `keywordTokenizer: "trigram"`.
- `defaultMode` took effect when `mode` was omitted, yielding the same result as `vector`.

## 6. `ember dev --remote` (local workerd, remote bindings)

```
[dev] ember dev --remote: binding real resources of "e2e" (billed; writes land in them)
[dev] ember dev --remote: AI Search stays local (BM25 fallback) for notes.kb_porter, notes.kb_trigram: wrangler's remote proxy cannot carry AI Search bindings
[dev]   ai indexes: ember-spike-integ-e2e-notes-semantic-93fa1e74 (ok)
⎔ Establishing remote connection...
[dev] remote bindings (e2e): EMBER_AI, EMBER_VEC__notes__semantic, EMBER_BROWSER
[remote dev] inserted 3 notes on global:devremote (local shard; delivered to the remote indexes in the shard's turn)
[remote dev] local action → remote Workers AI + Vectorize found the right note: true (30490 ms after the write)
[remote dev] semantic action p50 581 ms, max 992 ms (local workerd, remote AI + Vectorize)
[remote dev] AI Search on the local BM25 fallback (not proxied) found it: true (36900 ms after the write)
remote-dev ctx.browser.pdf: 26570 bytes, application/pdf, starts with "%PDF-1.4", browserMs 0, action 2546 ms
remote-dev ctx.browser.screenshot: {"size":21798,"contentType":"image/png","png":true,"browserMs":0}
[remote dev] global:devremote semantic results: 6 (only its 3 notes: false)
[remote dev] after close: GET /workers/scripts/ember-spike-integ-e2e-dev-proxy -> 404
```

- Working over the proxy: Workers AI (embeddings in the local consumer and at query time), Vectorize (upsert and query with
  `_shard`), and the `browser` binding, including `quickAction`.
- **AI Search does not work over the proxy.** On a first run it was bound remotely and failed:
  - `items.upload` → `The RPC receiver does not implement the method "upload"`;
  - `search()` → `internal error; reference = …` (wrangler 4.157);
  - it is also not on Cloudflare's list of supported remote bindings.

  The code was changed to keep AI Search on the local fallback in `--remote` mode, with a warning, and this is the run
  after that change.
- **Shared data (documented trade-off):** the 6 notes in `global:devremote` are the 3 from this run plus the 3
  from the aborted run. The shard name was the same and remote vectors persist across dev sessions, even though
  local SQLite does not persist (`persist: false`). Hence the recommendation to use a dedicated `dev` env.
- Semantic action latency in dev: p50 581 ms, versus 359–720 ms on the deployed Worker. Every embed and query
  crosses the network from the laptop.
- No Worker with the proxy name remained on the account after `close`.

## Cleanup

```
ember env rm E2E_SECRET: secret
ember env rm TURNSTILE_SECRET_KEY: secret
  detached ember-spike-integ-e2e from queue ember-spike-integ-e2e-indexing
  deleted worker ember-spike-integ-e2e
  deleted vectorize ember-spike-integ-e2e-notes-semantic-93fa1e74
  deleted ai-search ember-spike-integ-e2e__notes_kb_trigram_4d8ba3
  deleted ai-search ember-spike-integ-e2e__notes_kb_porter_54cedd
  deleted queue ember-spike-integ-e2e-indexing
GET /workers/scripts/ember-spike-integ-e2e -> 404 [10007 This Worker does not exist on your account.]
GET /workers/scripts/ember-spike-integ-e2e-dev-proxy -> 404 [10007 This Worker does not exist on your account.]
GET /vectorize/v2/indexes/ember-spike-integ-e2e-notes-semantic-93fa1e74 -> 410 [3005 vectorize.index.deleted]
GET /ai-search/namespaces/default/instances/ember-spike-integ-e2e__notes_kb_porter_54cedd -> 404 [7002 ai_search_not_found]
GET /ai-search/namespaces/default/instances/ember-spike-integ-e2e__notes_kb_trigram_4d8ba3 -> 404 [7002 ai_search_not_found]
GET /queues?name=ember-spike-integ-e2e-indexing -> 0 queues
vectorize indexes named ember-spike-integ*: 0
ai-search instances named ember-spike-integ*: 0
workers named ember-spike-integ*: []
```

No D1 was created (`registry: false`) and no Analytics Engine dataset (`metrics.enabled: false`). The local
project directory was deleted.
