# Ember — "Convex on Cloudflare": plan

> Working name: **Ember**, with CLI `ember`. Easy to rename anytime.
> MIT license. First customer: FreeCorps' self-hosted email service. Next, possibly Brigade.
> Evidence: `do-sqlite/RESULTS.md` (25 tests), `typegen/RESULTS.md` (46 tests), `better-auth/RESULTS.md` (472 tests), `node-actions/RESULTS.md` (Node libraries in actions), `research/CLOUDFLARE.md`.
> Legend: ✅ tested locally in workerd · 📄 confirmed in documentation · 🌐 depends on a remote test (section 18).

---

## 0. Finalized decisions

| # | Decision |
|---|---|
| D1 | The server is the source of truth. The protocol is ours. Offline-first is an optional client adapter: without it, the client runs with an in-memory cache only. |
| D2 | The API follows Convex's model: `defineSchema`, `defineTable`, `v`, `query`, `mutation`, `action`, `internal*`, `httpAction`, `ctx.db.query().withIndex()`. It is not a byte-for-byte clone. |
| D3 | Each shard is a Durable Object with SQLite and real typed tables (not a JSON blob in a single table). |
| D4 | Code runs on a fixed set of DO classes: `Shard`, `Auth`, `System` (cron scheduler, global subscriptions). The shard catalog is not System's: it lives in `Shard` objects named `_dir:<b>` and `_dir:root` (the bucketed directory, #218, docs/design/catalog.md), or in `global:main` for an environment still on the `global` layout. Normal deploys never touch class lifecycle 📄. |
| D5 | Deploys run inside the user's own Cloudflare account via direct API calls (no dependency on wrangler in production). Multi-tenant via Workers for Platforms is out of scope. |
| D6 | Mutations are synchronous inside, with no I/O. They run entirely inside a `transactionSync` ✅ and are atomic, also when the CPU or memory limit stops them. The platform alone does not give the last part: a kill by the memory limit keeps the writes made before it (R22, #493). Ember's guard makes it refuse such a commit; in Ember on Cloudflare no half-written state was found in 200 such kills (R24 and R25, `docs/design/partial-writes.md`). All I/O belongs in `action`. |
| D7 | Index kinds are plugins. Core includes `.index()`. `searchIndex` (FTS5), `vectorIndex` (Vectorize), and `aiSearchIndex` (AI Search) are official plugins. Users can build their own ✅. |
| D8 | Auth: first-party Better Auth running in the `Auth` DO ✅, optionally N ≤ 64 Auth shards keyed by the user's home (`ember.shards`, [`auth-sharding.md`](design/auth-sharding.md)) ✅. `ctx.auth` uses a short-lived JWT verified in the Worker ✅. |
| D9 | Files: metadata only in the DO, bytes in R2, addressed by sha256. Amended for blob fields (`v.blob()`, #244: [docs/design/blob-fields.md](design/blob-fields.md)): a mutation's bytes go through the shard's SQLite first and then to R2, under a key of their own; small ones stay in the shard. |
| D10 | Scheduling: a jobs table in each shard triggered by the alarm ✅. A table's own rows wake their shard through the same alarm when they fall due (`.index(...).due(...)`, #247) ✅. `crons.ts` goes through the `System` DO: it is for work on the clock that belongs to no row. |
| D11 | First-party clients: TS core, React, **React Query**, React Native/Expo (EAS and TestFlight compatible, no required native module). |
| D12 | The repo starts from scratch. Brigade is reference only. |
| D13 | **Static per-function contract** (docs/design/dx.md): `api.d.ts` carries args, return type, errors, and shard for each function without importing server code; codegen reaches a fixed point, prints `Doc<"t">` and app-exported types by name, carries JSDoc and a declaration map (F12 opens the handler). Application errors use `defineErrors` (PascalCase code + validated payload), inferred from handlers and declarable (`errors: [...]`); on the wire `{code, message, data?, kind: "app"}`. No `any` on the public surface: string refs only via `unsafeRef`, `v.any()` is `unknown`. |
| D14 | **Typed context** (docs/design/dx.md §3.6–3.8): a function declares `shard: "org"` (caller specifies `org:<key>`), `shard: { room: "roomId" }` (client routes automatically from the argument), or `shard: { org: fromAuth("org") }` (key comes from a verified identity claim; §22 L1); the engine and actions reject any other shard (`WrongShard`). `defineApp({ env })` types `ctx.env` and the module-level `env` of `_generated/server` and checks on read (`EnvMissing`); queries and mutations read only `publicEnv` vars (`EnvNotPublic`, #245). `builder.use(...)` middlewares add ctx, args, errors, and `onSuccess` to the contract. Components type their helpers with `ComponentCtx<schema, Config>`. |
| D15 | **Boundaries** (docs/design/dx.md §3.10–3.12): serializable refinements on Shape (`v.string().min().email()`, `v.number().int()`, `v.array().max()`, `.describe()`), `.default()` on arguments only, `ValidationError.data.issues`, Standard Schema, optional client pre-validation (`_generated/validators`). Typed HTTP routes (`:params`, query, body, `returns`, `errors` with `status`) + generated fetch client + `ember openapi` (functions at `POST /api/<kind>/<fn>`). App-specific `_generated/ai/guidelines.md`, `@freecorps/ember-testing`, and `@freecorps/eslint-plugin-ember`. |
| D16 | **No singleton on the hot path** (#221): a request routed to a non-global shard makes no call to a singleton DO (`global:main`, `System`, `Auth`) in steady state. Singletons serve session checks (tokens that are not JWTs, and every token of a `sensitive` function) and JWKS fetches (per Auth shard seen: a Worker isolate's first, the background refresh after its 15-minute TTL, and a token with an unknown `kid`, embedded keys included) (#217), by design: the one Auth DO at `ember.shards` 1, the token's Auth shard above (#217 c), admin, crons, `ctx.shards`, Auth commands from a mutation's alarm (`ctx.authCommands`: one call per batch, off the mutation's ack path, #235), `ctx.authAdmin` from actions (one call per read or write, #235), and functions explicitly routed to them; in an environment created before #218 slice 8 (the `global` catalog layout, until `ember shards directory migrate`), also a shard's first contact and the daily catalog re-registration in `global:main`. In a bucketed environment the directory root (`_dir:root`) is a counted singleton too: it serves `ctx.shards` (one read per page) and at most one re-assertion per bucket wake, in the bucket's own scope (#218 slice 8, D-87). Enforced by [`packages/runtime/test/singleton-guard.test.ts`](../packages/runtime/test/singleton-guard.test.ts) and `examples/files-auth-jobs/test/singletons.test.ts` (the real Auth DO; exact counts per scenario, warm and cold, against one allowlist naming the issue that removes each entry), and by `scripts/check-singletons.ts` (`bun run lint:singletons`: every singleton stub goes through the counting helpers); measured in production by the execution data point (doubles 10–13, contracts.md "Telemetry"). |

---

## 1. Packages

```
ember/                     (monorepo, MIT)
  packages/
    values        v.* validators, Shape, JSON Schema, index key encoding
    server        defineSchema/defineTable, query/mutation/action builders, index plugin API
    runtime       Worker + DO Shard/Auth/System: SQL, transactions, read-sets, protocol, scheduler, files
    client        SyncClient (WS, optimistic rebase, queue), StorageAdapter interface
    react         EmberProvider, useQuery, useMutation, usePaginatedQuery, useAction
    react-query   emberQuery(), EmberQueryClient, mutation helpers
    convex-compat Convex's client names (convex/react, /browser, /server, /values, @convex-dev/react-query, @convex-dev/better-auth) over the three above and auth
    react-native  reconnection adapter (AppState/NetInfo), Expo helpers, push registration (Expo or native token)
    expo-push     device side of E2E push: Expo plugin (iOS NSE), device key, Android task (✅)
    expo-updates  self-hosted EAS Update (component): signed Expo Updates Protocol v1, channels/branches, rollout, rollback, kill switch, edge cache, `ember expo publish` (✅ 0.10)
    offline       StorageAdapter: memory, indexeddb, sqlite, expo-sqlite (✅ Phase 5a); opfs (SQLite-Wasm), tinybase, tabs (✅ Phase 5c)
    presence      presence (online per room), typing, and cursors over the Shard's ephemeral channel; /react: usePresence, useTyping, useCursors (✅ 0.10)
    flags         feature flags and remote config in a .replicated() table (local evaluation, 0 RTT); pure /eval, /react: useFlag (✅ 0.10)
    webhooks      outbound webhooks: Standard Webhooks (HMAC, rotation), retries, breaker, DLQ, replay over workpool; /verify (✅ 0.10)
    xlsx          reads an XLSX in an action, in batches of rows, with its own zip and XML readers (✅ #237, docs/design/xlsx.md)
    plugins/
      search-fts5   vector-vectorize   ai-search
    components/            (✅ mechanism in server/runtime/cli; official: rate-limit, workflows, migrations, workpool, push, email, agent, flags, webhooks, expo-updates, sentry — files and auth built in)
      auth (better-auth)   files   push   rate-limit   workflows   migrations   workpool   email   agent   flags   webhooks   expo-updates   sentry
    cli           ember init/dev/codegen/deploy/logs/data/export/import/env/restore/shards
  apps/
    dashboard     dashboard (data, logs, per-shard size, crons, deploys)
    examples/     chat, todo, files-auth-jobs, email-lite, e2ee, convex-parity, tanstack-start, webhooks   (✅ all exist; tests covered by `bun run check`)
```

**Distribution (npm):** `@freecorps` scope, names `@freecorps/ember-<package>` (`ember-values`, `ember-server`, `ember-runtime`, `ember-client`, `ember-react`, `ember-react-query`, `ember-convex-compat`, `ember-react-native`, `ember-offline`, `ember-push`, `ember-expo-push`, `ember-auth`, `ember-rate-limit`, `ember-workflows`, `ember-migrations`, `ember-workpool`, `ember-email`, `ember-agent`, `ember-presence`, `ember-flags`, `ember-webhooks`, `ember-expo-updates`, `ember-sentry`, `ember-xlsx`, `ember-cli`), all on the same version. Each package publishes `dist/` (ESM + `.d.ts`; `tsc`, and the CLI as an esbuild bundle). In the repo, the `@freecorps/ember-source` export condition points to `src/*.ts`, so tests, typecheck, and `ember dev` run without a build. The release process (`docs/RELEASING.md`) stages copies in `.release/`: pins `workspace:*` to the release version, strips the condition, and publishes with `npm publish --provenance` from a `v*` tag. `apps/*` are private.

---

## 2. Schema and validators

```ts
// ember/schema.ts
export default defineSchema({
  shards: {
    mailbox: defineShard({ key: v.id("mailboxes"), locationHint: "sam" }),
  },
  tables: {
    messages: defineTable({
      mailboxId: v.id("mailboxes"),
      subject: v.string(),
      text: v.string(),
      receivedAt: v.number(),
      flags: v.object({ read: v.boolean(), starred: v.boolean() }),
      raw: v.file(),
    })
      .shard("mailbox", "mailboxId")
      .index("by_received", ["receivedAt"])
      .searchIndex("search_text", { searchField: "text", filterFields: ["flags.read"] })
      .aiSearchIndex("semantic", { fields: ["subject", "text"] }),
  },
})
```

**Validators** ✅: `string`, `number`, `int64` (BigInt), `boolean`, `null`, `id(table)`, `literal`, `union`, `object`, `array`, `record`, `optional`, `bytes`, `file`, `any`. Each carries a JSON `Shape`, and that same Shape feeds validation, DDL, migrations, codegen, JSON Schema, and OpenAPI.

**System fields:** `_id` and `_creationTime` (ms, float). Every index implicitly ends with `_creationTime, _id` as tie-breakers ✅.

**ID format:** table prefix + ULID (`msg_01J...`). Sortable, client-generatable (optimistic mutations), and readable. On the server, the ULID also carries the document's `_rowid` (`_creationTime` in µs: compact storage, `contracts.md`), so reading by id and by creation order needs no index and an insert writes a single row. Since format 3 (PR 3A), new compact tables in that format (the default) do not even store the `by_creation_time` key: it is derived from `_creationTime` and `_id` on read (~43 B less per document). Classic tables and format 2 tables (existing ones, converted ones, and `compactFormat: 2`) keep the `_k_by_creation_time` column. A table can use a non-ULID ID (e.g., auth), as long as its type is string.

**Convex-compatible index ordering.** Solves the ordering issue found in the spike:
- Each index gets a `BLOB` column containing a key **encoded so that byte comparison yields the exact right order**: a type tag followed by the value, in the style of FoundationDB tuple encoding.
- Type order is `undefined < null < int64 < number < boolean < string < bytes < array < object`.
- Ordering comes straight from `memcmp` on the BLOB, and `CREATE INDEX` targets that column.
- The engine computes the key on every write.
- As a result: `null` and `undefined` remain distinct, booleans do not collide with 0/1, nested fields (`flags.read`) can be indexed, and a range becomes `key >= ? AND key < ?`.
- ✅ **Sparse indexes** (0.10): `.index(name, fields, { sparse: true })` stores a `NULL` key when any indexed field is missing (`undefined`), and the SQLite index is partial (`WHERE "_k_<index>" IS NOT NULL`): a document missing the optional field pays no index entry. Queries only see documents with **all** indexed fields present: results match a regular index only when all target documents have all fields. Otherwise they diverge: an upper bound without a lower bound (`lt`/`lte`) on a regular index includes documents missing the field (`undefined` sorts first), whereas a sparse index does not; a prefix of a compound index (`eq` on the first field only) or an unbounded scan excludes documents missing any indexed field. Toggling it on/off is an index change (staged backfill). Contract in `contracts.md` ("Sparse indexes").

✅ **`.e2ee()`** (e2ee PR 2, docs/design/e2ee.md §4): fields encrypted end-to-end by the client (`@freecorps/ember-e2ee`); the server stores the envelope in a dedicated `"_e2ee" TEXT` column, rejects documents mixing `_e2ee` with covered plaintext fields, accepts `ctx.db.insert(t, doc, { id })` with a pre-generated id (the envelope binds `docId` in the AAD), and counts `_e2ee.files` in the R2 refcount. `required` neither keeps columns for encrypted fields nor accepts indexes on them (equality via `_bi_*` blind indexes); `optional` allows plaintext and encrypted documents side by side (indexes on encrypted fields are sparse; FTS5, Vectorize/AI Search, and aggregates reading encrypted fields cover plaintext documents only). Without `.e2ee()`, same hash and same DDL. Contract in `contracts.md` ("`.e2ee()` and `_e2ee`").

✅ **Complete E2EE** (`@freecorps/ember-e2ee`, all 10 PRs from docs/design/e2ee.md §11): cryptographic core with PQ-hybrid (X-Wing, ML-DSA-65), `.e2ee()` in schema, user and org sigchains with anti-downgrade, O(1) grants, custody (vault, Recovery Key, passkey PRF), QR/SAS pairing and backup, the `EmberClient` plugin (React, multi-tab), offline and full-text search over mixed tables, migrations (`ember e2ee migrate` and `ember deploy` guards), encrypted files in R2 and integrations with official components, and Key Transparency (SMT + Merkle log + witness). PR 10 proves the whole system in a real app ([`examples/e2ee`](../examples/e2ee): encrypted org, documents and files, zero-access email, mixed search, the toggle, sharing, and pairing; tests in workerd and Chromium) and measures cost against the v0.10 baseline ([`docs/spikes/local-bench/E2EE_RESULTS.md`](spikes/local-bench/E2EE_RESULTS.md)): with E2EE off, engine and end-to-end are within noise and `EmberClient` adds +983 B gzip (the `plugins` hook); with E2EE on, 0 extra DO rows per write.

**SQLite columns** ✅:
- Top-level scalars become typed columns in a `STRICT` table.
- Nested objects go into a `_json` column.
- Optional fields that also allow null go into JSON (resolves the ambiguity between NULL and "absent").
- **Coercions performed by the engine** ✅:
  - boolean → 0/1 (binding `true` turns into the string "true")
  - int64 → text or BLOB (BigInt cannot be bound directly)
  - integers above 2^53 → `int64`

---

## 3. Functions and runtime

| Kind | Where it runs | Database | I/O | Real-time (reactive) | Offline (queue) |
|---|---|---|---|---|---|
| `query` | Shard DO | read | no | yes | runs locally (if registered on client) |
| `mutation` | Shard DO, inside `transactionSync` | read & write | no | — | yes (optimistic) |
| `action` | Worker | via `ctx.runQuery/Mutation` | yes (`fetch`, AI, email, R2) | no | no |
| `httpAction` | Worker | via `ctx.run*` | yes | no | no |
| `internal*` | same as base kind | — | — | — | not exposed to client |

**Runtime rules:**
- `BEGIN`/`COMMIT` are blocked and an `async` callback passed to `transactionSync` is silently accepted ✅. The mutation builder requires a synchronous handler, enforced both at type level and at runtime.
- Determinism: `Date.now()` and `Math.random()` come from `ctx`, seeded by the mutation. This allows re-execution on the client.
- Batching: bulk inserts use `json_each(?)` ✅, because the bind parameter limit is 100 ✅.
- Per-transaction limits to keep latency predictable:
  - 16k documents read (Convex: 32k, which `ember migrate convex` writes as `limits`), 64k SQLite rows read, 8k writes, and 16 MiB read and written (like Convex), counted via `rowsRead`/`rowsWritten` ✅ and the bytes of documents (#236) ✅; configurable per project (`defineApp({ limits })`) and per function (`query({ limits })`), up to a hard ceiling (`MAX_LIMITS`, 8× default, 4× for bytes; document size can only be lowered) (L6 ✅);
  - 1 s CPU;
  - 2 MB per document, an engine-enforced limit. In production SQLite accepts up to ~8 MiB per value (R5); the engine stays at 2 MB for safety and everything larger goes to R2.
- Schema version and metadata live in `_ember_meta`, because `user_version` is blocked ✅.

**Placement:** a row of a `.shard(kind, field)` table is only ever written in the shard its field names (#214, [design/shard-key.md](design/shard-key.md)).

**Routing:** the client sends `{function, args, shardKey}`. Codegen knows each function's shard from `.shard()` or from `shard: "mailbox"` on the definition. The Worker resolves it via `idFromName(shardKey)` and the location hint.

---

## 4. Reactivity and protocol

**Server (DO)** ✅:
1. Each query execution records a **read-set**: `(table, index, [lo, hi))`, truncated at the point where reading stopped, so writing beyond `take(n)` does not invalidate the query.
2. Each commit produces the changed rows, with both old and new versions.
3. Matching: a subscription is affected if either the old or new key falls inside the range. This covers both entering and leaving rows.
4. Re-runs only affected subscriptions, diffs the result, and sends a `patch` with the version.
- Scale: an **interval tree per `(table, index)`** replaces the spike's linear loop.
- Result cache per `(function, args)`, shared across the shard's sockets **and across identities** when execution did not read `ctx.auth` (the engine tracks that read); otherwise per `(function, args, identity)`, where the identity is the whole of it, claims included (#570; contracts.md "Shared query cache across identities"). `query({ authorize, handler })` separates per-identity access checks (own read set) from a `ctx.auth`-free handler shared by all authorized callers (docs/design/dx.md §3.13). Measured: 300 logged-in users on the same list, 52 → 8.5 ms CPU per commit (`docs/spikes/local-bench/RESULTS.md`, "Reactivity").
- In the spike's fuzz test, 83–87% of re-runs were necessary and zero updates were missed ✅.
- ✅ Nested `ctx.runQuery` for a query that does not read `ctx.auth` runs once per shard version across all identities (copied per caller, read set merged into the outer query, nested `authorize` run per caller): 300 users viewing a per-user projection over the shared list, 58.5 → 28.9 ms CPU per commit.
- ✅ Hibernation wake without re-running subscriptions on boot (dormant until a `sub`/socket identity change or the next write that changes results); bulk `resume` memoized by `(entry, version)`; first value over HTTP while the socket opens (`httpFirst`, then `resume`); `ember dev` displays per-commit re-runs and warns about expensive or unshareable queries. Numbers in `docs/spikes/local-bench/RESULTS.md`, "Reactivity, wake, and DX".

**Search (relevance).** The result set is exact, but bm25 depends on the entire corpus. Decision: a search subscription is re-run with a 2 s debounce whenever any write touches the shard's FTS table, in addition to exact matching. That way ranking is never stale by more than 2 s.

**Protocol v1** (JSON over WebSocket with hibernation ✅; binary msgpack comes later):
- Client → server: `hello{clientId, auth}`, `subscribe{qid, fn, args, shard, resume?{version,epoch}}`, `unsubscribe`, `mutate{mid, fn, args, shard}`, `action`, `ping`.
- Server → client: `snapshot`, `patch{shard, version, changes}` (one per version), `mutationResult{mid, ok|error, version}`, `authExpired`, `error`, `pong`.
- ✅ **Ephemeral channel** (`ephemeral` feature, 0.10): `join`/`leave`/`pub` on channels declared in `defineApp({ channels })` (synchronous, pure `authorize` with verified identity), in-memory broadcast in the Shard: zero rows written, no version bump, nothing in the change log; subscriptions stored in the socket attachment (survive hibernation), heartbeat TTL. Foundation for `@freecorps/ember-presence`. Contract in contracts.md ("Feature `ephemeral`").
- Mutation dedup by `(identity, clientId, mid)`, kept for 7–14 days (generation tables, `docs/spikes/rows-written.md`).
- Ping/pong via auto-response without waking the DO ✅.
- Sockets and attachments survive hibernation ✅. Socket attachment limit is 16 KB ✅: stores `identity`, `clientId`, and the socket's subscriptions (overflow goes to `_ember_subs`), so subscribing writes zero rows.
- Resume: the change log retains N versions. If the client is further behind, it receives a full snapshot.

**Client:**
- Pending optimistic mutations are reapplied on top of confirmed state. Server responses replace optimistic state, and rejections undo the change with a typed error.

---

## 5. Shards

- Declared in the schema (`defineShard`). Each table belongs to a shard kind. Unsharded tables go to the `global` shard, a single DO capped at ~1k req/s 📄 and therefore discouraged for hot data.
- **No singleton on the hot path (D16)** ✅: `global:main`, `System` and `Auth` (one DO, or the token's Auth shard when `ember.shards` > 1) are single DOs (~1k req/s each is the platform's soft limit; the Auth DO's JWT refresh measured about 390/s, see §9). A query, mutation, action, subscription, job, file confirmation or index delivery on a non-global shard calls none of them, its first contact included (a shard registers once, in its bucket of the catalog, #218); what remains is session checks (tokens that are not JWTs, and every token of a `sensitive` function) and JWKS fetches (per Auth shard seen: a Worker isolate's first, the background refresh after its 15-minute TTL, and a token with an unknown `kid`) (#217), admin, crons, `ctx.shards` (one read of the directory root per page), Auth commands from a mutation's alarm and `ctx.authAdmin` from actions (#235), and functions routed to `global:main`. An environment created before #218's slice 8 keeps the `global` catalog layout, where a shard registers in `global:main` at its first contact and daily, until `ember shards directory migrate`. Every RPC to a singleton is counted per operation (runtime `singletons.ts`), reported in the metrics, and held at zero by the guard test.
- **Location hint per shard kind or per key** ✅ (Brigade G3), configurable: `defineShard({ locationHint: "weur" })`, or `{ fromKey: true }` (last segment of the key when it is a Cloudflare hint: `probe:ws_1:weur` → `weur`), or in code, `createEmberWorker({ locationHint: (shard) => … })`. Measured (R8): `sam` does **not** place DOs in South America; they landed in MIA/ATL/ORD/EWR. From Campinas, an HTTP query takes p50 148 ms and a mutation patch takes p50 163 ms. Therefore the default is no hint (MIA), and optimistic updates are mandatory for good UX.
- **Size:** each shard exposes `databaseSize` ✅. Alert at 70% of 10 GB 📄. Blobs never live in the DO.
- **Cross-shard reads:**
  - An `action` reads multiple shards in parallel, with no cross-shard consistency guarantee.
  - ✅ **Declared projections** (#249, [docs/design/projections.md](design/projections.md)): `defineProjection(name, { from, shard, version, value, map })` keeps one computed row per tenant in the index buckets, and with `to: "global:main"` also as a read-only, reactive table there. Not yet: rows into a tenant's shard, such as a per-organization thread list.
  - **Replicated tables** are the "global → all" case of projections: `defineTable(...).replicated({ to? })` is written only in `global:main` and copied, with the same `_id`s and indexes, to every shard (or the kinds in `to`), where it is read-only and read synchronously (§22 L5, contracts.md "Replicated tables"). How copies travel depends on the environment's layout (#220, docs/design/replicated-snapshots.md): in the **pull layout** (new environments, and existing ones after `ember replicas migrate`) `global:main` publishes each group as immutable R2 objects and every shard pulls its copy (≤ 33 s fresh, no target list, O(1) per write at the source); on **push** (an existing environment not migrated) targets come from `global:main`'s own list (each target announces itself there once). `ctx.shards.list/fanOut` traverse the shard catalog below.
- **Time partitions (phase 4):** `.partitionBy("receivedAt", "year")` creates one child DO per partition, and time ranges select the matching partitions.
- **Catalog** ✅ (#218, docs/design/catalog.md): the list of existing shards is a **bucketed directory** of `Shard` objects: `_dir:<b>` for b < N (N = 32 by default, a power of two up to 4096) holds the shards whose name hashes to b, and `_dir:root` holds the environment's layout and which buckets each kind occupies. A shard registers **once**, in its bucket (one RPC at its first contact, none on later boots; again only after an operator's generation bump), and reports its size, schema version and last write to its bucket, which writes one aggregate row per hour to D1 (≤ N + kinds D1 writes per hour, no per-shard row). `ctx.shards.list`, the admin listing and `ember shards ls` merge the occupied buckets in key order. New environments (`ember deploy` with a registry, previews, a new `ember dev` state) are born in this layout; an existing environment keeps the older `global` layout (the catalog in `global:main`, per-shard D1 rows) until `ember shards directory migrate --env <e> --yes` (a short registration pause), which `ember deploy` recommends at 1M rows. Measured: 10,000 shards booted make 0 RPCs to `global:main`, spread over every bucket; 100M shards fit (catalog.md "Slice 8 as built").
- **Automatic shard splitting:** out of scope. With explicit keys and partitions, it should not be needed.

---

## 6. Pluggable indexes

Plugin API ✅ (spike): `defineIndexKind({ builder, ddl, backfill, buildWeight, query, matchesChange, types })`, typed via interface augmentation.

| Plugin | Where | Usage | Reactive | Status |
|---|---|---|---|---|
| `.index()` | SQLite (encoded BLOB) | `withIndex` range | exact | ✅ |
| `.searchIndex()` | FTS5 with external content and triggers ✅ | `withSearchIndex(q => q.search("text", "ação"))` | exact + rank debounce | ✅ `unicode61 remove_diacritics 2`, `trigram`, bm25, snippet, and highlight |
| `.vectorIndex()` | Vectorize (20M vectors, 32–1536 dims ✅🌐, 10 filter fields, namespace = shard) | `action` only (`ctx.vectorSearch`) | no | ✅🌐 Phase 5b. Dev: explicit local fallback |
| `.aiSearchIndex()` | AI Search, via Items API ✅🌐 | `action`, hybrid BM25 + vector | no | ✅🌐 Phase 5b. One instance per index in the `default` namespace (uses none of the 100 namespaces), shard = item folder. Billing starts 2026-12-01. |
| user-defined | anything | — | whatever the plugin declares | ✅ mechanism proven |

- **External index writes:** the shard outbox publishes to a Queue, a consumer indexes into Vectorize or AI Search, and reindexing supports backfill.
- **Embeddings:** default model decided by remote test 🌐 11 (`bge-m3` vs. `qwen3-embedding` vs. `embeddinggemma` on pt-BR), configurable per index.
- ✅ **How it landed (Phase 5b)** — contract in `docs/design/contracts.md` ("External indexes: Vectorize and AI Search"), E2E in `docs/spikes/remote/ai-indexes-e2e.md`:
  ```ts
  defineTable({ title: v.string(), body: v.string(), topic: v.string() })
    .vectorIndex("semantic", { embed: "body", filterFields: ["topic"] })            // Workers AI, bge-m3, 1024 dims
    .aiSearchIndex("hybrid", { fields: ["title", "body"], filterFields: ["topic"] })
  // in an action:
  await ctx.vectorSearch("notes", "semantic", { text: "forgot password", limit: 5, filter: { topic: "support" } }) // [{ _id, _score }]
  await ctx.aiSearch("notes", "hybrid", { query: "refund", mode: "vector" })                                       // [{ _id, _score, text }]
  ```
  - Outbox `_ember_ext_outbox` written **inside the mutation transaction** (only when an indexed field changes; coalesced per document), `EMBER_INDEXING` Queue (≤50 documents per message), consumer that reads the shard's **current** state and acknowledges with `seq` under a claim token (retries may overlap deliveries; ack fences and re-enqueues superseded deliveries so stale state never lands last — contracts.md), retries with backoff, redelivery, and parking. New or altered index = staged backfill through the same outbox.
  - **Default model: `@cf/baai/bge-m3`** (`docs/spikes/ai-embeddings/RESULTS.md`: MRR@10 0.967 on 30 pt-BR query pairs, tied with embeddinggemma — beta and prompt-sensitive — qwen3 0.921, BM25 0.340). Same model in AI Search instances.
  - Measured in production: write → searchable in ~74 s (Vectorize), ~89 s (with embedding), and ~96 s (AI Search) for the first batch of 30 (queue delivers in 0.6–5 s; the rest is upstream indexing; update/delete ~210 s); through Ember, Vectorize + bge-m3 reproduces the spike's MRR (0.967). **Hybrid AI Search (RRF) dropped to MRR 0.63–0.65 on pt-BR; vector-only hits 0.95** — the BM25 side uses the English `porter` stemmer. Hence per-query `mode`/`fusion`; for pt-BR, use `mode: "vector"`. ✅🌐 AI Search has no language/stemmer setting, only `keyword_tokenizer` `porter` | `trigram`: measured (`integrations-e2e.md` §5), trigram lifts hybrid from 0.681 to 0.717 while vector stays at 0.950 for both. Now configurable per index: `defaultMode: "vector"` (recommended for pt-BR) and `keywordTokenizer: "trigram"` (if hybrid is needed); neither triggers an Ember reindex.
  - `ember deploy` creates Vectorize indexes (+ metadata indexes), AI Search instances (similarity cache off, `keyword_match_mode: "or"`), the queue, and bindings; dimension/metric/model are hashed into the name (changing them = new index + backfill; old one is deleted after 100% deploy); `ember destroy` removes everything in the env.
  - **Dev:** no local emulation. `ember dev` enables the explicit local fallback (`EMBER_AI_INDEXES=local`): index in shard SQLite, exact brute-force nearest neighbors, BM25 in place of AI Search, hash-based embeddings without Workers AI (non-semantic). Without the flag, a missing binding is an error.
  - Limits: Vectorize supports up to 50k namespaces per index; ✅ beyond that, `shardIsolation: "filter"` (shard stored in indexed metadata `_shard`, leaving 9 free filters; switching mode = new index + staged backfill; `ember deploy` warns once the catalog hits 40k shards of that kind); AI Search has 5 filter fields and 1M files per instance (500k with hybrid); results are eventually consistent and may cite already-deleted documents.

---

## 7. Files (R2)

Implemented ✅ (details in `docs/design/contracts.md`, section "Files"; real E2E in `docs/spikes/remote/files-e2e.md`).

- `v.file()` stores a `storageId` (`_storage_<ULID>`). Each shard's `_files` system table holds `{sha256, size, contentType, refcount, state (pending|ready|deleting|failed), key, createdAt}`.
- `v.blob()` ([#244](design/blob-fields.md)) is for text and bytes that a mutation has in hand: written in its transaction, copied to `b/…` after the commit, and named by a reference in the document. What follows is about `v.file()`.
- **Per-shard keys and dedup:** `f/<base64url(shard)>/<sha256>`. Content is content-addressed and deduplicated **within the shard**, not across shards. Each shard owns its prefix, so the local refcount is the entire truth and GC needs no global registry or cross-shard coordination. The trade-off is storing identical content twice if uploaded to different shards.
- **Upload:**
  - `ctx.storage.generateUploadUrl({contentType?, size?, sha256?, multipart?})` runs inside the mutation, which is synchronous. Therefore SigV4 signing is pure synchronous JS, verified against AWS test vectors and WebCrypto.
  - When `sha256` is known and no file of the shard has that content, the ticket is a direct presigned PUT to `f/…/<sha>`, with signed checksum and size. If one has, the bytes are sent through `t/`, and the one object stays. With `defineApp({ storage: { knownUploads: "skip" } })` the ticket returns `exists: true` and nothing is uploaded; whoever knows the hash has the file then.
  - Without `sha256`, or for multipart, uploads go to `t/<shard>/<id>`. Confirmation computes the hash, copies to `f/<sha>`, and deletes the temp object. A lifecycle rule expires `t/` after 7 days.
  - **Multipart:** create, part URLs, and complete go through `POST /api/storage/multipart`. In S3 mode they are signed in the Worker; in proxy mode they use the binding. Equal 10 MiB parts (R2 requirement).
  - Presigned URLs only work on `*.r2.cloudflarestorage.com` 📄. Without S3 credentials, deploy falls back to **proxy mode**: upload and download pass through the Worker, which works on custom domains and in `ember dev`.
- **Confirmation:**
  - `object-create` events for `f/` and `t/` prefixes go to the `ember-<project>-<env>-files` Queue, and the consumer marks the file `ready` ✅🌐 (1–4 s after PUT, measured).
  - There is also `POST /api/storage/confirm`, which the client helper always calls. Both paths are idempotent.
- **Download:** `ctx.storage.getUrl()` in a query or mutation, after the app's permission check. Signing rounds timestamps to 5-minute windows so query results remain stable. Actions have `ctx.storage.get/open/store/getUrl/generateUploadUrl/delete` (`open`: a file read in parts).
- **Thumbnails:** `ctx.images.transform/info/thumbnail` over the Images binding. PNG to WebP tested live 🌐; **HEIC too** ✅🌐 (R14: `info` recognizes `image/heic`, and HEIC → WebP/JPEG/AVIF works; iPhone photos work directly with no fallback).
- **Garbage collection:**
  - Refcount updates **in the same transaction** as insert, patch, replace, and delete on documents with `v.file()` fields.
  - A file with refcount 0 for more than 24 h (configurable) is deleted by the shard alarm in two phases: the row transitions to `deleting`, the R2 object is deleted if no other live row uses the same key, and then the row is removed. With `defineApp({ storage: { unreferenced: "keep" } })` a stored file goes only once it is deleted explicitly, as in Convex, but for those that a component stored for itself (`collect`, contracts.md "Files"). An explicit delete of a file that a document names throws `FileInUse`, or, with `storage: { deleteInUse: "allow" }`, deletes it as in Convex.
  - Unreferenced pending uploads are collected as well.
  - A row in `deleting` cannot be re-referenced. A new upload of the same content goes through `t/` so it does not race with the delete.
  - **Objects without rows** ✅: a `ctx.storage.store` whose DB registration fails deletes the object it just wrote if no row uses it, and re-writes an object that vanished between `HEAD` and row insertion. Everything else (unconfirmed uploads, restored shards) is cleaned up by `ember files orphans`, which walks the bucket page by page via `POST /api/_ember/files/orphans`, lists only by default, and only considers objects older than the grace period (24 h). The shard owning the key decides and writes a `deleting` tombstone in the same transaction — the same lock as GC. Details in contracts.md, "Files".
- **R2 limit:** 1 write per second per key 📄. Because keys are sha256 hashes, content is immutable and the limit does not hit.
- **`ember deploy`** (`resources.files`) idempotently creates and configures:
  - the `ember-<project>-<env>` bucket with CORS and lifecycle;
  - the queue, consumer, and event notifications;
  - `EMBER_STORAGE_SECRET` and S3 credentials, taken from environment (`EMBER_R2_ACCESS_KEY_ID` / `EMBER_R2_SECRET_ACCESS_KEY`), preserved if already present, or minted from a bucket-scoped API token when the Cloudflare token allows it (wrangler's OAuth token does not).
- **Client:** `client.files.upload(blob | bytes, {shard, mutation})` uses only `fetch` (browser and RN), switches to multipart above 32 MiB, and calls `confirm`.
- **Offline:** files download on demand and are cached (Expo FileSystem or OPFS). Preloading is optional and explicit.

---

## 8. Scheduler and crons

- `ctx.scheduler.runAfter(ms, fn, args)` and `runAt(date, ...)` write into `_jobs(run_at, fn, args, state, attempts)` **in the same transaction as the mutation**, making them atomic with it ✅.
- `ctx.scheduler.get(id)` / `list()` read `_jobs` (synchronous and reactive in queries/mutations; RPC in actions). Finished jobs (`success`, `failed`, `canceled`) are retained for 7 days (`scheduler.retainMs`) and cleaned up during alarm maintenance ✅ (L7).
- The shard alarm points to `min(run_at)`. The handler runs due jobs and reschedules the alarm ✅. Every `setAlarm` overwrites the previous one ✅, so the engine always recomputes the minimum. Each subsystem's next timestamp (jobs, maintenance, files, outbox, broadcast) lives in an in-memory cache invalidated only by writes to that subsystem (`_jobs` via `jobChanged`, `_files` via `FileStore.onWrite`, outbox/broadcast on commit and flush); fresh instances, alarm turns, and flushes re-read everything. `claimActionJob` does not re-arm (only pushes the lease forward) and a successful `settleActionJob` does not re-arm when another job is due earlier.
- **Retries:** the engine tracks attempt counts in the jobs table with its own backoff. We do not rely on the alarm's 6 retries ✅. Writes made during a failing alarm **are not rolled back, even in production** (R5), so each job runs inside its own `transactionSync` and updates job state in the same transaction. A job whose turn is killed (CPU or memory limit) leaves no attempt behind, so after a sign of a kill the turn stores which jobs it is about to run, durably; the next one counts the kill, runs the suspects alone, and fails the guilty job with `JobKilled` after `maxAttempts` (#505, `docs/design/partial-writes.md` §11). Measured alarm accuracy: p50 2 ms, p95 15 ms. A 5-year alarm is accepted and persists (R3), though 30-day chaining stays for robustness.
- **Mutation jobs** run in the DO. **Action jobs** are sent to a Queue and executed in the Worker **under a lease** ✅ (Brigade G2): the row stays in `_jobs` (`dispatched`, then `claimed` by the consumer) until the consumer reports the result; if the Queue accepts and stalls (Brigade saw 7 min in production) or the consumer dies, the lease expires (`scheduler.actionLeaseMs`, default 5 min; per action `action({ leaseMs })`) and the shard itself runs the job in the alarm. Retries are owned by the shard. `action({ dispatch: "shard" })` always runs in the alarm, bypassing the Queue.
- **Queues per environment** (#219): `resources.actions` makes `ember deploy` create the actions Queue `ember-<project>-<env>-actions` and attach the Worker as its consumer (before, it had to exist). `ember.json` `queues.partitions` (1–32, default 1) splits action and indexing work across P queues, each with its own 5,000 msgs/s and 250 concurrent consumers: partition 0 keeps today's names and bindings, partition i ≥ 1 is `-act-<i>` / `-idx-<i>` (`EMBER_ACTIONS_<i>` / `EMBER_INDEXING_<i>`), and the Worker gets `EMBER_QUEUE_PARTITIONS`. A shard's action jobs and index deliveries go to partition `partitionOf(shard, P)` = `stableHash(shard) mod P` (MurmurHash3 x86_32 of UTF-8, seed 0, in `@freecorps/ember-server`, the hash #218's catalog buckets use), so one shard's jobs stay in one queue and the per-shard claim/settle batching is unchanged; the consumer handles every partition like partition 0. Without the var (P = 1) producers and messages are exactly as before, and a failed send is counted (`send_failed`, partition 0). A missing partition binding (a configuration that sets the var without every partition binding: hand-written or embedded) falls back to partition 0, counted; without partition 0's binding there is no queue, as before. A send to partition i > 0 that throws is retried once on partition 0 in the same dispatch. A dispatch that still fails charges no attempt (always on, P = 1 included): the job never ran, so it goes back to `pending` with `attempts` unchanged and the scheduler's backoff over the shard's consecutive failed dispatches (1 s → 1 h by default); only a message over the per-message limit is charged, since no queue takes it. An index batch whose send fails is deferred 30 s; a send the Queue accepts and never delivers is covered by the lease. A shrink keeps the removed partitions consumed until a later deploy finds them unbound by every live version, an hour (on Cloudflare's clock) after the deployment that stopped binding them, and empty, then deletes them. Contracts: contracts.md "Job queues" (names, bindings, the var, deploy, shrink) and "Queue partitions" (runtime: routing, fallback, failures, consumer, telemetry) ✅.
- **Due indexes** (#247, [docs/design/due-indexes.md](design/due-indexes.md)) ✅: `.index(...).due(field, internal.x.fn, { where?, after?, batch?, maxAttempts?, coalesceMs? })` lets a table's rows wake their own shard when `field + after` passes, in place of a global sweep cron that wakes every tenant. The alarm's minimum includes each due index's next time, and a shard with nothing due sets no alarm. Each turn hands up to `batch` rows per binding (at most 8 bindings) to an internal mutation, `{ ids, now }`, in one transaction that checks each row is no longer due. A row left due is retried with the scheduler's backoff and parked after `maxAttempts`; a batch that throws is split until the bad row is alone; a handler that kills the isolate is charged through a marker synced before it runs. A handler that needs I/O returns `{ leaseJob }`, so its rows are not delivered again until that job ends. 10,000 rows at `batch: 100` take at least 19 s (R20). `ember deploy` wakes every shard for a new binding; `ember due ls|parked|retry|arm` and the dashboard operate them; `ember migrate convex` says which crons they replace. A per-tenant schedule is a settings row with its next time. Contracts: contracts.md "Due indexes".
- **Far-future dates (years):** the job is stored in the table and the alarm is set at most 30 days ahead, chaining forward. This avoids depending on the real alarm horizon limit 🌐 3.
- **`crons.ts`:**
  - A single system Cron Trigger (account limit is 250 on Paid, 5 on Free, UTC only 📄). `ember deploy` derives it from the manifest's crons (`cronTriggers` in `@freecorps/ember-server`): only the UTC minutes and hours where any cron can match (all timezone offsets over the next 400 days, DST included), plus all heartbeat minutes (every 10 min) in the 60-minute recovery window after each one, so an outage wiping out both the trigger and several heartbeats still recovers (crossing hour and day boundaries as needed); day, month, and day-of-week remain `*`; distinct per-hour lists merge into a single expression; invalid schedules fall back to `* * * * *`. A daily cron at 04:00 UTC becomes `*/10 4 * * *` (04:00–04:50, ~180 invocations/month instead of 43,200). R15 ✅🌐: one Worker accepted 50 expressions (no small per-Worker limit), seconds and `CRON_TZ=` are rejected, `L`/`#` accepted; on a new Worker the first trigger arrived **~11 min** (666 s) after configuration; thereafter 0.3–0.8 s after `scheduledTime` (`ember deploy` warns on first deploy). N Ember crons cost 1 account trigger.
  - The Worker evaluates the expressions (already in the bundle, with each cron's timezone) and only wakes the `System` DO in a minute where a cron matches, plus a *heartbeat* every 10 min while any cron matched in the last 60 min (`System`'s recovery window: a missed Cron Trigger firing, or an outage that took out heartbeats too, is recovered there). A cron with an invalid expression or timezone wakes only on heartbeats (`System` records the error) without breaking evaluation of the others. `System` re-evaluates with **timezone** (`America/Sao_Paulo`), acquires a lock, and runs each cron as a job (dedup `cron:<name>:<minute>`). A failed dispatch is retried by `System`'s own alarm every minute while an occurrence since the cursor still fits in the window. A newly added cron starts at version upload time (`EMBER_VERSION.timestamp`, clamped to the window; without the binding, at the current minute): missed occurrences after deploy are recovered by the heartbeat, nothing from before deploy. Idle minutes wake zero DOs.
- **Workflows:** used only for multi-step, long-running processes such as domain onboarding. Cloudflare Workflows can sleep up to 365 days 📄. Exposed as `ctx.workflows.start()` in a component.
  - ✅ **Decided (§12):** the `workflows` component runs on **this scheduler**, not on Cloudflare Workflows: starts atomically with the mutation (D6), query/mutation steps run exactly once via the journal, `status` is a reactive query on the shard, works identically in `ember dev`/tests, and uses no account resource. `workflow.start(ctx, internal.x.flow, args)`; `step.runQuery/runMutation/runAction/sleep/sleepUntil/waitForEvent`. Full comparison in contracts.md.
- **"Send email later":** `scheduler.runAt(t, internal.email.send, {...})` enqueues the job, which at runtime dispatches to a sending Queue with retries.

---

## 9. Auth (first-party Better Auth)

- ✅ **Server-side revocation** (Brigade G8): an app's session-end hook calls `revokeSockets(shard, { claim: "sid", value } | { subject })`; sockets for that session receive `authExpired` immediately (or close), and for as long as a token lives (`ember.jwtTtl`; 10 min at least, 24 h at most) the shard rejects any token issued before that point, over both WebSocket and HTTP (contracts.md "Auth").

Proven in the spike ✅:
- DO SQLite adapter passes **460/460** tests from the official suite.
- End-to-end flows 10/10: email & password, bearer, jwt/jwks, organization (invite & accept), 2FA TOTP.
- Sign-up takes 36–49 ms, get-session 3–6 ms.
- Native scrypt costs ~36 ms of CPU, so it requires the Workers Paid plan.

**Design:**
- `ember/auth.config.ts` exports Better Auth options and plugins.
- Codegen calls `getAuthTables(options)` ✅ (tested with 12 plugins → 13 tables). This generates:
  - read-only `Doc<"auth:user">` types;
  - the `Auth` DO migration.
- Users cannot create tables with reserved names. Extra fields go through `additionalFields`.
- Better Auth runs **inside the `Auth` DO**, because each flow executes 5–15 database queries, all local. This also provides strong uniqueness on email and slug: by SQL `UNIQUE` at `ember.shards` 1, and by the uniqueness directory (auth-sharding.md §5) at N > 1. Better Auth's rate limiter keeps one counter per key across Auth shards.
- **Password hashing in the Worker**, not the DO, before the request reaches the DO (`PasswordPlan`). ✅🌐 Load-tested on 2026-12-06 (`docs/spikes/remote/auth-r7.md`): 200 sign-ups and 200 sign-ins at concurrency 20 ran at 74/s and 67/s, with 0 errors. The Auth DO spends 2.8 ms of CPU (p50) on a sign-up (one DO call) and 1.3–1.5 ms per call on a sign-in (two DO calls, `credentialHash` and `handle`); the Worker spends about 72 ms (scrypt).
- **`ctx.auth`:** verification order in the Worker:
  1. short-lived JWT, verified in ~0.04 ms with cached JWKS;
  2. signed session cookie, among a request's cookies (not in an app with `ember.claims`, which the cookie cache lacks, nor its value shown as a token: these go to 3);
  3. lookup against the `Auth` DO, which answers the claims a JWT minted now would have, for as long as that JWT would hold; a socket on a session token has its shard ask again before that (#651).
- **5-minute JWT TTL.** Mutations marked `sensitive: true` always check the session in the DO, guaranteeing immediate revocation. A check that cannot be made (the Auth DO out of reach) fails closed as a retryable 503 `auth_unavailable`, never as a 401 a client could take for a sign-out (#424; contracts.md "Platform failures"). In `worker` mode (`ember.refresh`, #217 b5) a revoked session can be refreshed for at most the feed bound B (`feedMaxAge` + 1 s, default 11 s), and every token the Worker mints sets `iat` no later than the safe point it checked minus 1 s (the snapshot's or the grant's own), so `revokeSockets`' "issued before" rule still refuses it (docs/design/auth-refresh.md §3.5, §5). The cookie cache's own window (`session_data`, re-issued by the Worker from b7) grows from `cookieCacheMaxAge` to `cookieCacheMaxAge + B`.
- **Measured ceilings of the single `Auth` DO** (2026-12-06, `docs/spikes/remote/auth-r7.md`, measured with Better Auth's rate limiter off, as every deploy ran before #285's fix; with it on, each request the limiter lets through also writes a row in the DO):
  - **JWT refresh (`GET /api/auth/token`): about 390/s**, bound by the single Auth DO. Its measured CPU is about 57–75 % of its time at that rate: 1.4–1.6 ms (p50) per refresh, and 1.9 ms (mean) in a single-minute sample. Throughput stays at 390/s from 50 to 100 concurrent clients while p50 doubles. 10M connected clients at a 5-minute TTL need about 33,000/s, about 85× more: slice (b) of #217 (mint and refresh in the Worker) would remove the DO from this path. [`docs/design/auth-refresh.md`](design/auth-refresh.md): a signed refresh grant plus an invalidation feed, opt-in through `ember.refresh.mode: "worker"` (bearer requests in the Worker since b5; cookie requests, the colo cache and the colo grant since b6–b8). Remote proof on `*.workers.dev`, 2026-12-08 ([`docs/spikes/remote/auth-refresh.md`](spikes/remote/auth-refresh.md)): the Worker served the refreshes at up to 12,652/s in one second, with 0.12–0.15 % of them reaching the Auth DO; the colo tier's proof needs a custom domain and stays with #283; `sensitive` stays exact; the revocation bound is under "5-minute JWT TTL" above.
  - **`sensitive` session checks over HTTP (`Auth.lookupSession` by `sid`): about 1,200/s, unsaturated** at 100 concurrent clients over 200 shards. p50 stays at 75–81 ms end to end, with 0.15–0.21 ms of DO CPU per check.
  - Runs beyond the bench envelope (higher concurrency, and the limiter on) are specified in #283.
  - **Sharded Auth (#217 slice c)** ✅: N Auth shards keyed by the user's home, with a uniqueness directory, opt-in (`ember.shards`, a power of two up to 64, default 1; fixed for an environment's life, set before its first deploy). The ceilings above are one Auth DO's. Measured remotely by #250's R8 (`docs/spikes/remote/auth-shards-r8-results.md`): **R8 ended "does not scale"** (D-112). D-104's bar is that N = 8 serves ≥ 95 % of a step offering 6× N = 1's rate ÷ 0.95, rounded up to the harness's step. N = 1's rate is 358.7 ok/s, the median of three draws (D-110), so the step offered 2,302 ok/s. The two N = 8 draws served 89.4 % and 94.4 % of it (5.74× and 6.06× N = 1's rate; D-111, draw 3 skipped). N > 1's own CPU per operation is N = 1's since #434. The shortfall comes from hosts that cost 1.28–1.63× per operation and cap their shard at N = 1's ceiling; #442 tracks it. D-113's timing run detected no account-existence timing difference (95 % intervals within +3.8 ms). Design: [`docs/design/auth-sharding.md`](design/auth-sharding.md). Moving existing users (the rebalance) is deferred: [`docs/design/auth-rebalance.md`](design/auth-rebalance.md).
- After sign-out, the socket receives `authExpired` and the client refreshes the token.
- **User profile in the app:** Better Auth hooks (`databaseHooks`) call `internal.users.sync` on the target shard via outbox. ✅ Crash gap closed: triggers on the user table write a journal row in the same transaction; the hook consumes it alongside the outbox, and the alarm recovers (current state) any orphaned rows after 60 s (contracts.md). At N > 1 Auth shards (#217 c5c, docs/design/auth-sharding.md §5.2), each profile row is recorded in the app shard's per-user inbox and applied by its runtime, newest `uver` first, never parked, rows not newer dropped (contracts.md "Auth shards: profile sync to app shards").
- **Key rotation** ✅🌐: `ember keys rotate [--jwt | --files | --auth-secret --yes | --tokens]`. JWT: new key in the `Auth` DO, old keys remain published in JWKS (no logout). Secrets rotate by generation (`<NAME>_R<n>`: newest signs, all verify), because Worker secrets cannot be read back. `--auth-secret` terminates cookie sessions and keeps every older generation, which 2FA secrets and encrypted OAuth tokens still need (#299); `--prune-old-generations --yes` deletes them, opt-in. `--tokens` (the key of `ctx.tokens`, #248) keeps every older generation too, so links already sent go on working; `--tokens --emergency --yes` deletes them all, for a leaked key.
- `secondaryStorage` is unused. Rate limiting lives in the `Auth` DO's own SQLite. It is on by default in a deployed app and off under `ember dev` (`EMBER_LOCAL_DEV=1`, set only by `ember dev`), keyed on `cf-connecting-ip`; `rateLimit.enabled` in `auth.config.ts` overrides it either way (#285: Better Auth's own default, `NODE_ENV === "production"`, is never true in an Ember Worker). Better Auth's rules (3 on sign-in, sign-up, password and email change; a bucket starts over only once a whole window, 10 s, has passed since the last request it let through), with `/get-session`, `/token` and `/ok` exempt and paths no endpoint serves never counted (except a parameterised route's values, one bucket each: #291). Cost: a SELECT per limited request, plus one row write when it is let through (a refused one writes nothing); the prune of expired buckets is indexed. A refused password request costs no hash: the Worker asks the Auth DO's limiter first (folded into the credential lookup on sign-in, its own RPC on a hash-only path such as sign-up) and the DO then skips the limiter for that request, so it is counted once (#288; at N > 1 on `place("rl:" + key) mod N`, across the home redirect too); clients do not back off on 429 yet (#289). Contract in contracts.md "Auth".
- Better Auth's minor version is pinned, because the index helper is internal.
- ✅ **Plugin flows** tested end-to-end in workerd (real `Auth` DO all the way to `ctx.auth` in the shard): magic-link, email-otp, organization, 2FA, and api-key (`packages/auth/test/flows.test.ts`); sso (OIDC and SAML), scim, oauthProvider, passkey, apiKey, stripe, and expo (`packages/auth/test/plugins/`, with fake IdP, Stripe, and WebAuthn authenticator). Full table and app requirements in contracts.md "Auth". Schema-only validated: admin, anonymous, and social. Magic-link and OTP emails go through the email component.

---

## 10. Clients

- **`@freecorps/ember-client`:**
  - `SyncClient` with reconnect/backoff, heartbeat, and one connection per shard; ✅ `multiTab` (opt-in): one connection per shard shared across all tabs of the origin, held by the leader tab (Web Lock) and shared via `BroadcastChannel`, only among tabs of the same identity (contracts.md "Multi-tab").
  - Mutation queue with pluggable `PendingStorage`.
  - Optimistic rebase.
- **`@freecorps/ember-react`:** `useQuery`, `usePaginatedQuery`, `useMutation(...).withOptimisticUpdate`, `useAction`, `useConvexAuth`-like, all built on `useSyncExternalStore`.
  - ✅ `usePaginatedQuery` over `watchPaginatedQuery` (in `@freecorps/ember-client`, for React, React Native, and any other consumer): fixed-boundary pages (`endCursor`, pinned via `resume` without re-downloading), split and merge, list that never shrinks on subscription churn (contracts.md "Pagination").
- **`@freecorps/ember-react-query`:**
  - `emberQuery(api.x.y, args)` returns `queryOptions`.
  - `EmberQueryClient` opens and closes subscriptions as queries gain or lose observers (closes `unsubscribeGraceMs`, default 5 s, after the last observer leaves, or at `gcTime` if earlier) and turns each patch into `setQueryData` (skipped when the value is the same object reference; `structuralSharing: false`, since the client already preserves unchanged rows).
  - `staleTime: Infinity`.
  - SSR: `prefetchQuery` via one-shot HTTP, hydration, then live subscription (✅ with `resume` from the hydrated value: `version`/`epoch`/`ik` ride along in a sibling entry; the socket replies `unchanged` with no re-download).
  - ✅ Without React Query: `client.fetchForHydration` → `client.hydrate`; plus a lightweight per-identity snapshot cache in the client itself (`snapshotCache`): zero-round-trip first paint on repeat visits, followed by `resume`.
  - Lightweight offline: `persistQueryClient` with `resumePausedMutations`.
- **Full offline (optional):** `StorageAdapter { load, applyPatch, runQueryLocally, persistPending }`.
  - `indexeddb`: each index becomes an `IDBKeyRange` over the same encoded key.
  - `expo-sqlite`: the same DDL and SQL compiler as the server, with FTS5 included 📄.
  - `opfs`: SQLite-Wasm (the official build, not wa-sqlite: FTS5) in a Worker, `opfs-sahpool` VFS ✅ 5c.
  - `tinybase`: for apps already using TinyBase as a local reactive store ✅ 5c.
  - Queries run locally through the same compiler, because the client has the schema manifest.
  - Per-function offline window: `offline: { window: "90d" }`.
- ✅ **How it landed (Phase 5a)** — `@freecorps/ember-offline` package, contract in `docs/design/contracts.md` ("Offline"):
  ```ts
  import { coordinateTabs } from "@freecorps/ember-offline";               // several tabs, one storage: a web app needs it
  import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";   // or expoSqliteStorage (expo-sqlite; no tabs there)
  import schema from "../ember/schema";
  import { list, search } from "../ember/messages";                       // the same query() definitions

  const client = new EmberClient({
    url,
    storage: coordinateTabs({
      name: "chat",
      open: () =>
        indexedDbStorage({
          name: "chat",
          schema,
          queries: { "messages:list": list, "messages:search": search },   // run on the client
          sync: [{ query: api.messages.recent, args: { days: 90 } }],       // always subscribed: keep the replica fresh
        }),
    }),
    optimisticUpdates: { "messages:send": addMessage },                  // survive restarts
  });
  ```
  - `StorageAdapter { load, persistPending, applyPatch, runQueryLocally, setIdentity?, sync? }` on the client. Cold start without network: `useQuery` shows the local value (`snapshot.source: "local"`) or last server snapshot (`"cache"`) until the first `snap`.
  - **Explicit local execution:** only public `query()` functions registered on the client run there, using the engine's own `QueryImpl` (storage access became `QueryEnv.scan`/`pluginQuery`). `ctx.db.aggregate`, `ctx.db.sql`, and `ctx.storage` → `OfflineUnsupported` (falls back to cache).
  - **Ownership-based replica:** full documents from offline query results are replicated; a row is evicted when no stored result references it anymore. It is always the union of the latest server results.
  - **Windowing (`window`):** expressed as the `sync` query's range (e.g. a date index with `gt(now - 90d)`), plus `retentionMs` (default 30 days without updates → evicted) and `maxQueries` (500).
  - **Queue:** offline mutations stay in storage, return on restart with their named optimistic update, and replay with the same `mid` (server dedup) and normal rebasing.
  - `indexeddb`: one object store per table, one IndexedDB index per DB index over `[shard, encoded key]`; each compiler range maps to an `IDBKeyRange`. Async reads: miss → fetch → re-run. Search via `jsSearch` (JS BM25).
  - `expo-sqlite` (optional peer) and `sqlite` (any `SqlDriver`): same DDL and SQL as the server, FTS5 `unicode61 remove_diacritics 2`; one DB per shard; tested on `node:sqlite` through the same interface.
  - Proven: `packages/offline/test/workerd/offline.workerd.test.ts` (real Shard DO in workerd + IndexedDB: subscribe, go offline, reload, local list and search, offline mutation with optimistic update, reload, reconnect, converge, queue drained) plus the same script across all 4 backends in Node.
- ✅ **How it landed (Phase 5c)** — the rest of offline, same contract ("Offline" in `contracts.md`):
  ```ts
  // OPFS: SQLite-Wasm (@sqlite.org/sqlite-wasm, FTS5) in a dedicated Worker; tabs elect who opens the files
  // ember-offline.worker.ts
  serveOpfsStorage({ name: "chat", schema, queries: { "messages:list": list, "messages:search": search }, sync });
  // page
  storage: opfsStorage({ worker: new Worker(new URL("./ember-offline.worker.ts", import.meta.url), { type: "module" }) })

  // TinyBase: replica inside the app's Store (one table per Ember table), persisted by its persister
  storage: tinybaseStorage({ store, persister, schema, queries })

  // IndexedDB (or any adapter) across multiple tabs: one leader writes, the others go through it
  storage: coordinateTabs({ name: "chat", open: () => indexedDbStorage({ name: "chat", schema, queries, sync }) })
  ```
  - `opfs`: the entire store runs in the Worker (`SqlDriver` is synchronous and sync access handles only exist in Workers) over the `opfs-sahpool` VFS (no COOP/COEP needed); the page communicates with it over messages. `@sqlite.org/sqlite-wasm` instead of wa-sqlite: FTS5 in the official build, maintained by SQLite, and runs in Node (all backend scenarios also run on it).
  - `tinybase`: `OfflineBackend` on top of `Store` (not a persister): the app reads rows with TinyBase hooks; app writes re-run local queries.
  - Reactive local results: `watchQueryLocally` saves the local execution's read set and re-runs when replicated rows change inside it (from this client, another tab, or external TinyBase writes), until the server responds.
  - Tabs: Web Lock elects the leader, `BroadcastChannel` carries calls (the same page ⇄ Worker protocol as OPFS); leader death → the next tab opens storage and followers resend in-flight requests. Shared `clientId` and queue (server dedup).
  - Rowdiffs: replicated docs are stored as row references, changes as `RowDiff` in a per-record log (compacted before exceeding the base). 100 single-row edits in a 500-row result: 170× fewer bytes written (replicated), 75× (cache-only).
  - Proven in real Chromium (playwright-core, `test/browser/`): OPFS in a Worker and coordinated IndexedDB, two tabs, leader failover, persistence.
  - ✅ **Client-side mutations** (Brigade G5): `localOptimisticUpdates({ schema, mutations, queries })` (`@freecorps/ember-offline`) gives every mutation an optimistic update without writing one per query: the server mutation runs (`runLocalMutation`, `@freecorps/ember-server`) over the documents in loaded results, and registered queries re-run on the output. Only queries whose confirmed value the replica reproduces (when run before the mutation) receive optimistic updates, so projections and counts not covered by the screen keep the server value. Seeded `ctx.random`; local IDs swapped for server IDs on confirmation.
  - ✅ `_generated/offline.js` emitted by codegen (`schema`, public queries and mutations by name): `optimisticUpdates: localOptimisticUpdates(offline)` gives every mutation an optimistic update with zero boilerplate.
  - Deferred: offline writes mutating the persisted replica (today the optimistic layer lives in client RAM on top of loaded results); `offline: {...}` declared on the function; file caching (§7); encryption at rest. (✅ done: diffs for paginated `{page}` values, via the `vdiff` feature's `ValueDiff`.)
- **Expo:**
  - Works in Expo Go and EAS builds without requiring a native module.
  - Reconnection via `AppState` and NetInfo.
  - Background sync on iOS is rare 📄, so updates arrive **via push**.
  - EAS Submit to TestFlight using `ascAppId` and an App Store Connect API key in CI.
- ✅ **Push: how it landed** — contract in `docs/design/contracts.md` ("Direct and E2E push"), guide in `packages/push/README.md`:
  - **Two transports, chosen per device** at registration: Expo Push (default, zero config) and **direct** — APNs HTTP/2 with `.p8` token (ES256 JWT) and FCM HTTP v1 with a service account (RS256 JWT → OAuth), sent directly from the Worker (action or `push` component). No relay: Ember is self-hosted per company. Worker secrets: `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`, `FCM_SERVICE_ACCOUNT`.
  - **Modeled on Brigade:** its relay's behavior (40-min provider token reuse, 15 min/1 h/4 h TTL by urgency, priority 5 only for `low`, `time-sensitive` for `high`, per-device sandbox/production environment, pruning on `Unregistered`/`BadDeviceToken`/`UNREGISTERED`, never on `SENDER_ID_MISMATCH`). Brigade's relay and mobile app are AGPL: the APNs/FCM/NSE/plugin code was written from scratch from Apple, Google, and Expo documentation; only `packages/push` (MIT) — HPKE and envelope format — was ported, with attribution.
  - **Device registry:** `platform`, `token`, `provider`, `environment` (sandbox|production, from build), `voipToken` (PushKit), `publicKey`. Dead tokens pruned from transport responses; discovered environment (device without environment: retries the other host after `BadDeviceToken`) is persisted.
  - **Optional E2E** (`encryption: "off" | "auto" | "required"`): HPKE (RFC 9180, P-256 + AES-128-GCM) to the public key published by the device at registration; Apple/Google see only the envelope and fallback text. iOS: Notification Service Extension (CryptoKit, iOS 17+) generated by `@freecorps/ember-expo-push`, key shared via App Group; Android: data-only message decrypted by a background task (noble, pure JS). The email app uses `required` (subject and sender never in plaintext).
  - Proven locally: fake APNs/FCM servers (signatures verified with WebCrypto), component in workerd (delivery via action and shard alarm), RFC 9180 A.3.1 vector, WebCrypto ⇄ noble ⇄ CryptoKit interop (Swift compiled on macOS), NSE generated via `expo prebuild` and compiled with `xcodebuild`. Proven on real devices (R12, §18): Brigade on 2026-11-06 and the email app on 2026-11-09.
  - Standalone token layer (Brigade G6/G7) ✅: `force` with rejected token also on `fcmAccessToken`; per-send `timeoutMs`/`signal` (covering retries and token fetch; one caller's deadline does not cancel the shared token exchange); error tickets include raw provider `reason` and `httpStatus`.
  - App-owned payload (Brigade G1) ✅: `AddressedPushMessage.payload = { apns?, fcmData? }` passes through as-is, while Ember handles headers, tokens, retries, and errors; `seal(device, message, provider)` hook on `PushTransports` and `setPushSeal(seal)` in the entry module for the component; `sound: { critical: true, name?, volume? }` for Critical Alerts.
  - Not built: Brigade-style relay transport (the relay payload is Brigade-specific); PushKit client registration (expo-notifications lacks PushKit: separate native module; server and registry already accept `voipToken`). Secrets: `ember env set` (§11).

- ✅ **Embedding the runtime in an existing Worker** (Brigade G4): `createEmberWorker({ basePath: "/ember" })` mounts all routes under the prefix (`handles(request)` for host routing, file URLs prefixed); the bindings and env-var contract is in contracts.md "Embedding the runtime in an existing Worker".

---

## 11. CLI

Distributed as `@freecorps/ember-cli` (`ember` binary, Node >= 22, no experimental flags): `npx @freecorps/ember-cli init`, then `npm i -D @freecorps/ember-cli`. The package ships the prebuilt dashboard (`dist/dashboard`: SPA + Worker) and does not depend on `apps/dashboard`. The runtime bundled into the user's Worker comes from `@freecorps/ember-runtime` installed in the project (or from the CLI's own dependency).

| Command | What it does |
|---|---|
| `ember init` | Creates `ember/` (schema, auth.config, crons) and `ember.json` (account, name, location hint) |
| `ember dev` | Local `getPlatformProxy`/Miniflare 📄 with watch: codegen, bundle (esbuild), reload, logs. Vectorize/AI Search: explicit local fallback (`EMBER_AI_INDEXES=local`, §6). Local secrets in `.dev.vars` (gitignored). ✅🌐 `--remote [--env dev]`: real Workers AI, Vectorize, Browser Rendering, and Images from the env via wrangler remote bindings (AI Search stays on local fallback: the proxy does not transport it) (opt-in; cost, latency, and shared-data caveats in contracts.md) |
| `ember codegen` | Generates `_generated/{api,server,dataModel}` and the manifest. **Client types are emitted statically:** the CLI uses the TS compiler API to generate `.d.ts` files for args and return types, so the client never imports server code (resolves the open question from the spike) |
| `ember deploy` | Detailed below |
| `ember logs` | `wrangler tail` via API |
| `ember data` | Browse and edit a shard's data (✅ in the dashboard: filter by index and edit through the engine) |
| `ember env` | ✅🌐 `list/set/get/rm [--env] [--var] [--reveal]`: Worker secrets (live immediately, preserved across deploys), vars in `ember.json`; values never printed without `--reveal` (read via the Worker itself, admin token) nor written to disk. Secrets Store evaluated and deferred (1 store and 100 secrets per account in beta) |
| `ember shards ls/inspect` | ✅ `ls [--env] [--kind] [--json]`: shards in the env from the registry catalog (size, schema version, last write, whatever each shard reported). `inspect <kind:key> [--env \| --url] [--json]`: a live shard via existing admin endpoints (`status`, `data` without table, `inspect`): size, schema and commit versions, tables with row counts, open jobs, subscriptions, files, outbox (contracts.md "Deploy: limits, placement, job queues, previews, and `ember shards`") |
| `ember mcp` | ✅ Stdio MCP server for agents (JSON-RPC 2.0, custom implementation, no SDK): `schema`, `functions`, `types`, `codegen` (code on disk), `run`, `data`, `shards` (running `ember dev` by default), `logs`, `metrics`. Deployed envs require `--allow-env <env>` (read) / `--allow-run <env>` (execute), and every mutation/action outside local dev requires `confirm: "<env>"` (contracts.md "MCP") |
| `ember export/import` | NDJSON in R2 |
| `ember destroy --yes` | Deletes the env: Worker (DO data), Vectorize indexes, AI Search instances, queues (every queue partition included), empty bucket ✅; first removes the env from the dashboard (service binding and token) |
| `ember dashboard deploy/token/destroy` | ✅ Optional dashboard: the first interactive `ember deploy` asks if you want the dashboard and saves `"dashboard"` in `ember.json` (`--dashboard`/`--no-dashboard`; CI never prompts or creates it); login wizard (Access if Zero Trust is available, otherwise a one-time token); each project gets a dashboard-only admin token (contracts.md "Dashboard") |
| `ember restore --shard X --to <bookmark>` | Point-in-time recovery. Uses bookmarks recorded by the engine on every deploy, migration, and hour; `getBookmarkForTime` is imprecise (R6). Bookmark restore rolls back cleanly and is undoable. ✅🌐 `--list`, `--mark <label>`, `--to <bookmark \| deploy:<version> \| ISO time \| -2h>` with confirmation/`--yes`, printed undo command, `--all --to deploy:<v>` (catalog); ~1.1 s per shard; E2E in `docs/spikes/remote/ops-e2e.md`. `--discard-newer`: restores, from an older runtime, a shard rejected with `RuntimeSchemaTooNew` (rolling back a broken newer runtime), discarding writes after the bookmark; nothing is written to the newer runtime's tables (contracts.md, "Runtime table lock") |
| `ember keys rotate` | ✅🌐 JWT (no logout), file URL secret, auth secret, and `ctx.tokens` key, via secret generations |
| `ember run fn '{args}'` | Executes a function |
| `ember migrate convex` | ✅ Codemod from a `convex/` directory to `ember/` (synchronous queries, mutations, and helpers, imports, `ConvexError`, crons, `convex-helpers` triggers) with a report of items needing decisions; `--check`, `--verify` (§22 L9, docs/migrate-from-convex.md). Before converting, checks function imports and sibling `package.json` dependencies against verdicts from the `docs/spikes/node-actions/libraries.json` spike (works / partial / does not work in workerd with `nodejs_compat`) and warns; `--strict` fails (without writing) when a function imports an unsupported library |

**`ember deploy`:**
1. Bundles and computes the schema diff against the catalog.
2. Classifies the migration plan ✅:
   - new optional field → no-op;
   - new optional scalar → `ADD COLUMN`;
   - required field or type change → rejected if data exists (requires an explicit migration);
   - new index → built by the migration itself on a small shard (✅ #503: at most 2,000 rows and 2 MiB written over all the new indexes, some 1 MiB of documents, `indexBuildBudget`), so it is ready for the first request after the deploy; else *staged*, backfilled in 500-row batches via alarm, activated upon completion.
3. Multipart upload via the Workers API with the **full** `exports` map (R1). No wrangler required: either wrangler's OAuth token or an API token works. Code-only changes use versioned gradual deploys (R2: each DO stays pinned to a version). Changes to `exports` always go 100% in a script PUT (gradual returns error `100405`; a version whose binding points to the new class is rejected with `100406`).
4. Records the new schema version in D1.
5. Each shard applies the migration under a lock on first wake and reports back to the catalog.
6. `ember deploy --wait` tracks progress across all shards.
7. ✅ Declared env: required vars from `defineApp({ env })` (`manifest.env`) must exist as a Worker secret or `ember.json` var (or one supplied by the deploy itself); otherwise redeploys abort before uploading, listing missing vars (`MissingEnvError`), unless `--allow-missing-env` is passed. First deploy warns only (secrets live on the Worker, which does not exist yet). Current state (deployments, DO namespaces, secrets, workers.dev route) is fetched in parallel, and code-only redeploys skip rewriting the workers.dev route or bucket CORS/lifecycle when unchanged.
8. ✅ Schema rollback: before uploading, deploy compares the schema against the env's history in the registry (`deployments`); if it matches a schema the env already moved past to a newer one, it stops and explains the cost (shard rejected if a newer field has data, indexes dropped and re-backfilled on roll-forward) unless `--allow-schema-rollback` is passed. If history cannot be read, deploy warns and proceeds without the check. `--dry-run` and `--preflight` display the same warning (contracts.md "Admin / status", "App schema rollback").
9. ✅ `ember.json` `limits: { cpuMs }` (CPU per Worker invocation, 10–300000 ms) and `placement: "smart"` (Smart Placement), at project or env level. They belong to a version, which inherits neither, so every upload carries them (0.10 and 0.11 left them out of version uploads). Redeploys read `GET .../settings` and, if already matching, stay code-only with no extra write; if changed (or unreadable), deploy upgrades to a 100% script PUT (`settings-change`; `--gradual` ignored with a warning). Omitted: unmanaged (what the Worker has is sent back; removing the key from `ember.json` does not reset the Worker).
10. ✅ `ember deploy --preview <branch>`: ephemeral `preview-<slug>` env (`ember-<project>-preview-<slug>` Worker), derived from `environments.preview` (vars, account, auth overrides minus `url`, limits, placement) and never declared in `ember.json`. Every resource derives from the env name (DOs, bucket, queues, indexes), so nothing is shared with prod. Same branch → same name (idempotent; slug truncated with 6 sha256 hex chars if too long). Branches normalizing to the same slug (`feat/x`, `feat-x`) share the same preview. `--preview <branch> --destroy` (or `ember destroy --preview <branch>`) deletes only that env (prod unaffected), though because the slug is shared it also deletes the other branch's preview. No dashboard unless `--dashboard` is passed (and preview defaults are not written to `ember.json`).

**Client-side migration:** when the schema version changes, the offline adapter reapplies DDL. If the change is incompatible, it resets and resyncs while preserving the pending mutation queue, which is revalidated.
✅ How it landed (Phase 5a): SQLite/expo-sqlite use the server planner (`prepareLocalDatabase`: compatible migration keeps the replica; rejected → reset); IndexedDB, memory, and TinyBase reset the replica on any new version; OPFS uses the planner (it is the SQLite backend). The queue always persists and revalidation happens on the server on resend.

---

## 12. Components (Convex-style)

`ember/ember.config.ts` → `app.use(component)`. Each component brings isolated namespaced tables, its own functions, and configuration.
- Official: `auth`, `files`, `push`, `rateLimit`, `workflows`, `migrations`, `workpool`, `agent`, `flags`, `webhooks`, `expoUpdates`, `sentry`.
- `email` (`send`, `scheduled`, events, inbound) is also official; the email product (freecorps/mail) is an app that installs it.
- This gives the email service the exact same mechanism any user would use to package features.
- ✅ **How it landed** — contract in `docs/design/contracts.md` ("Components"), real E2E in `docs/spikes/remote/components-e2e.md`:
  ```ts
  // ember/ember.config.ts
  export default defineApp()
    .use(rateLimit)                                                     // @freecorps/ember-rate-limit
    .use(workflows)                                                     // @freecorps/ember-workflows
    .use(pushComponent, { config: { receiptsDelayMs: 15 * MINUTE } }); // @freecorps/ember-push
  // ember/messages.ts
  import { components, mutation } from "./_generated/server";
  const limiter = new RateLimiter(components.rateLimit, { send: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 3 } });
  export const send = mutation({ args: {...}, handler: (ctx, a) => {
    const { ok, retryAfter } = limiter.limit(ctx, "send", { key: me });   // synchronous, same transaction
    ...
  }});
  ```
  - **Composition:** app + components compile into a single schema (`<install>$<table>` tables, `@<install>/<module>:<fn>` functions, `manifest.components`). Migrations, staged indexes, aggregates, external indexes, catalog, and reactivity work with zero new code. Component tables live **in the caller's shard**; apps without components keep the exact same schema hash.
  - **Scopes:** `ctx.db` sees only its own scope's tables (logical names; `ctx.db.sql` via CTEs). The app can only call public functions of direct children (`components.x.mod.fn`), via `ctx.runQuery/runMutation` — **synchronous inside queries and mutations, in the same `transactionSync`** (savepoint per call) — and `ctx.runAction` in actions. Components call back into the app via *function handles* (`createFunctionHandle`). Clients never call component functions directly.
  - Components schedule jobs (scope-relative names), expose HTTP routes (`httpRouter()`, mounted at `/<install>`; Ember gained `ember/http.ts`), and request bindings at deploy time (Rate Limiting). Components can nest (`defineComponent(...).use(other)`).
  - Codegen: typed `components` in `_generated/server` (name, args, visibility, and return type checked; client `api.d.ts` remains import-free).
  - Official: `rateLimit` (per-key token bucket and fixed window, transactional; optional Cloudflare binding for actions/HTTP), `workflows` (journal + replay on the scheduler, see §8), `migrations` (batched per-shard data migrations, §22 L10), `workpool` (bounded parallelism per pool and per shard, retries, and `onComplete` in the result transaction; §22 L11), `push` (component over existing helpers). `files` and `auth` remain built in (decision and rationale in contracts.md).
  - ✅ Hooks (Phase 6): components declare **crons** (`crons: (config) => cronJobs(...)`), **own Queues** (`queues: { events: { handler } }`: deploy creates `ember-<project>-<env>-<install>-<name>`, wires producer and consumer; `queue()` delivers batches to the component), and the Worker's **`email()`** handler (`email: { match, handler }`); `send_email` binding. Contract in contracts.md ("Components", hooks).
  - ✅ `agent` (`@freecorps/ember-agent`, §22 L12): threads, messages, and streaming deltas in the caller's shard; generation in an app action (`assistant.action()`) scheduled atomically by `sendMessage`; tool calls up to `maxSteps`; `onUsage` in the step transaction; Workers AI and AI SDK models (structural). Contract in contracts.md ("Agent").
  - ✅ `flags` (`@freecorps/ember-flags`, 0.10): flags and remote config in a component **`.replicated()` table** (written in `global:main`, copied to every shard). Evaluation inside any query or mutation is a synchronous read of the local copy (0 RTT), with ordered rules, deterministic rollout (`hash(salt.key.unitId)`), and the same pure evaluator on the client (`/eval`, `useFlag`). Contract in contracts.md ("Flags").
  - ✅ `webhooks` (`@freecorps/ember-webhooks`, 0.10): `send` records deliveries inside the caller's transaction; HTTP runs in actions on a nested `workpool`. Standard Webhooks signatures with key rotation, retries with backoff/jitter and `Retry-After`, per-endpoint circuit breaker, DLQ, and replay; `/verify` for receivers. Contract in contracts.md ("Webhooks").
  - ✅ `expoUpdates` (`@freecorps/ember-expo-updates`, 0.10): self-hosted EAS Update. Expo Updates Protocol v1 (`GET /<install>/manifest`, RSA-SHA256 signed multipart via WebCrypto, `noUpdateAvailable`/`rollBackToEmbedded` directives), channels → branches with deterministic rollout (hash of install id + update id), rollback that republishes the previous update, per-channel/branch kill switch, content-addressed assets in R2 (`GET /<install>/assets`, `immutable`). **Mandatory edge cache:** the channel plan (with a `version` bumped on every relevant write) and signed response live in `caches.default`, keyed by rollout side rather than device: opening the app does not wake `global:main` (measured: 0 RPCs across 50 opens; 1 read per colo every `planTtlSeconds`, 30 s). `ember expo publish|rollback|rollout|kill|resume|channel|list` via the admin executor, uploading only missing assets (SHA-256). Contract in contracts.md ("Expo Updates").
  - ✅ `sentry` (`@freecorps/ember-sentry`, 0.10): Sentry Envelope API-compatible ingest (`POST /sentry/api/<project>/envelope/`, official SDKs unchanged) that writes **zero DO rows at ingest**: events go to the component Queue; the consumer (batches of 100) symbolicates with pure-JS source maps (VLQ + binary search, per-isolate LRU), groups by fingerprint, and writes ~1 row per issue per batch; gzipped payloads, attachments, and replays stored in R2 by day (30 days, retention cron); time series and crash-free sessions in Analytics Engine; throttled alerts (new, regression, spike); `ember sentry sourcemaps upload`; `defineApp({ onError })` for Ember's own errors. Contract in contracts.md ("Sentry").
  - ✅ Parallel steps in workflows (`Promise.all` over steps becomes a single journal batch, 0.10), `list`, and retention.
  - ✅ `analytics` (`@freecorps/ember-analytics`, v0.10 PR 10b): product events in Workers Analytics Engine, one data point per event written by the receiving action (**zero DO writes per event**); `POST /<install>/track` route (caps, user from verified identity only, optional edge rate limit), optional raw gzip NDJSON archive in R2, counts, funnels, and retention via the SQL API (checked names, never raw interpolation; Cache API), `/client` with batching and `sendBeacon`, dashboard screen. Contract in contracts.md ("Analytics").
  - ✅ `audit` (`@freecorps/ember-audit`, v0.10 PR 10b): transactional audit log via triggers (`auditTriggers`: one row per audited write in the same transaction; changed fields only, redaction, size cap), `audit.log`, filtered paginated listing, and retention cron archiving old rows to R2 in idempotent batches (claim → write → delete). Contract in contracts.md ("Audit").

---

## 13. Native Cloudflare integrations

| Service | In Ember |
|---|---|
| Email Service + Email Routing | `email` component: `ctx.email.send`, `inbound` handler, events via Queue |
| Workers AI / AI Gateway | `EMBER_AI` binding in actions (`ctx.env`), embeddings for indexes; `workersAi(model, { gateway })` in the `agent` component (which requests the binding on deploy) |
| Vectorize / AI Search | index plugins |
| R2 + Images | `files` and thumbnails |
| Queues | outbox, action jobs, external indexing; `ember deploy` provisions the actions, indexing and files queues and their consumers, partitioned by `queues.partitions` and routed by shard (§8) |
| Workflows | `workflows` component over the shard scheduler (§8, §12); Cloudflare Workflows remains a future backend option |
| Analytics Engine | per-function metrics (latency, `rowsRead`/`rowsWritten`, errors) and dashboard |
| D1 | global catalog |
| Turnstile | ✅🌐 `auth.turnstile` in `ember.json`: siteverify matching Better Auth's `captcha` plugin, running in the Worker before hashing (without loading Better Auth); `TURNSTILE_SECRET_KEY` secret via `ember env` |
| Rate Limiting binding | `rateLimit`: exact limit in the shard; optional binding (`edgeLimit`, approximate per colo) provisioned by `ember deploy` |
| Secrets Store | `ember env` uses Worker secrets for now (Secrets Store: 1 store/100 secrets per account in beta, async `get()`, no local access) |
| Browser Rendering | ✅🌐 `ctx.browser.pdf/screenshot/content` in actions (quick actions on the `EMBER_BROWSER` binding, `resources.browser`); `ctx.browser.binding` for `@cloudflare/puppeteer` |

---

## 14. Observability

- Every execution logs to Analytics Engine: function, shard, duration, `rowsRead`/`rowsWritten` ✅, and status.
- ✅ How it landed (Phase 4b): `EMBER_METRICS` (Analytics Engine, configurable sampling, optional) and queries via the SQL API; see contracts.md and `docs/spikes/remote/platform-e2e.md`.
- ✅ Durations (Phase 5b): in production the clock only advances on I/O, so synchronous SQLite inside the DO measured 0. Every duration is now **wall-clock time** measured where the clock advances, with `blob9 = timing`: `rpc` (Worker wrapping the RPC to the shard, for HTTP and action calls: hop + queue + execution + durable commit), `commit` (in the DO, from receiving a WebSocket/job `mut` until `storage.sync()`), `wall` (actions), `none` (subscription re-run: unmeasurable in production). Per-call CPU is not exposed by the platform (only per invocation, in Workers Logs). Dashboard and `ember metrics` display p50/p95 broken down by `timing`. Measured in production: `docs/spikes/remote/ai-indexes-e2e.md`.
- The dashboard shows:
  - p50/p95 per function;
  - expensive queries (those reading far more rows than they return, signaling a missing index);
  - per-shard size;
  - crons and jobs;
  - deploys and migrations.
- ✅ Dashboard, stage 6 (settings and users): variables by name, secret values only via explicit audited reveal (never stored or logged); JWT key rotation with typed confirmation; domains; bookmarks and restore with confirmation (shard screen); `Auth` DO users and sessions (search, sessions without tokens, revoke one or all while disconnecting live sockets across shards in the catalog). This completes all of §14 and everything §21 promises: data (with engine-backed editing), functions (runner and reactivity), logs, schedules, files, deploys, migrations, health, settings, and users — all behind login, with roles, CSRF, typed confirmation, and an audit log (contracts.md "Dashboard").
- ✅ Dashboard, stage 5 (logs, schedules, and files): live logs filtered by function, shard, and error via the same tail API as `ember logs`, streamed by the dashboard Worker as NDJSON (session token and URL never leave the Worker; session deleted on exit); schedules with cancel and rerun for jobs, run-now for crons (via the engine scheduler), and history (Analytics Engine); per-shard R2 files with listing, safe preview (raster images and plain text only, from allowlisted `blob:` URLs; HTML/SVG never rendered; raw bytes always served as attachment with `sandbox` CSP), upload (up to 25 MiB), and delete (rejected if referenced; typed confirmation in protected environments). Logs token: `EMBER_TAIL_TOKEN` on `ember dashboard deploy`.
- ✅ Dashboard, stage 4 (functions): per-function page with time-series charts (calls, errors, p50/p95, rows read and written) and recent errors (Analytics Engine); runner for queries, mutations, and actions with validator-driven forms and raw JSON, including internal functions, plus **"act as user X"** (admin only, audited as `function.run_as`; identity constructed in the project Worker with no token leaving; `sensitive` functions rejected); **reactivity** screen that Convex lacks: live subscriptions per shard, shared vs. per-user results, re-runs per commit, on-demand rows read vs. returned, and the same warnings as `ember dev` (`queryAdvice`, single source for both).
- ✅ Dashboard, stage 3 (data): filter and sort by index (equality on a field prefix, ascending or descending), inspect table fields and indexes, pick a shard via search; create, edit, and delete documents **through the engine** (internal `_ember:data*` mutations: schema validated, indexes maintained, change log and subscribers notified; contracts.md "Dashboard"). Internal and component tables remain read-only. Deleting in a protected environment requires typing the table name; the audit log records field names only.
- ✅ Dashboard, stage 1 (contract and security; contracts.md "Dashboard"): `read`/`admin` roles (dashboard token = admin, `DASHBOARD_READ_TOKEN` = read, Access = read unless email is in `DASHBOARD_ADMINS`); every write requires admin, dashboard `Origin`, JSON, and the CSRF token from `/api/me`, and writes to the audit log (`audit_log` in the registry D1) **before** hitting the project; destructive actions in protected environments (`prod`/`production` by default) require typing the target name; older runtimes are detected via `GET /api/_ember/capabilities` and the dashboard shows "upgrade runtime" only on the affected screen. SPA with project, environment, and shard navigation (search), **health** screen (error rate, p95, expensive queries, hot shards, pending migrations), audit log, light/dark theme, and keyboard shortcuts. First writes: shard bookmark and restore. Tests: Worker, real Chromium, and workerd E2E with `examples/files-auth-jobs`. Not tested live: real Access flow and real Analytics Engine.

---

## 15. Limits and mitigations

| Limit | Mitigation |
|---|---|
| 10 GB per DO 📄 | explicit sharding, blobs in R2, FTS with external content, log compaction, time partitions, alert at 70% |
| ~1k req/s per DO 📄 | shard modeling, query cache, projections. Global shard discouraged |
| 100 bind params ✅ | `json_each(?)` |
| 100 KB per statement ✅ | batching in the compiler |
| 100 columns per table ✅ | overflow goes into `_json` |
| `STORED` generated column cannot be added via `ALTER` ✅ | engine uses `VIRTUAL` or rebuilds the table |
| Alarm: 1 per DO, 6 retries ✅ | multiplexed scheduler with own retries |
| 16 KB WebSocket attachment ✅ | minimal state in attachment, rest in SQL |
| Fan-out: 10k sockets in a DO works, but broadcasting to 10k takes ~1 s in the DO and ~2.5 s to the last client (R4) | target ≤5k subscribers per shard for sub-1 s patches; beyond that, fan-out across broadcast DOs |
| Durable write `storage.sync()` p50 22–34 ms (X2) | group commit amortizes this cost |
| scrypt ~72 ms CPU (p50) in production (re-measured 2026-12-06, `auth-r7.md`; 96.5 ms in R7 on 2026-11-04) | ✅ hashed in the Worker **before** the Better Auth transaction (`PasswordPlan`); configurable cost parameters |
| No local PITR ✅ | ✅🌐 `ember restore` with own bookmarks (deploy, migration, hourly, manual); local → 501 `pitr_unavailable` |
| Hot shard: ~0.3 ms runtime per mutation (bench B2) | group commit (97 per commit at 600 in flight → 1.5k/s); throughput scales by spreading across shards (23k/s across 32). Optimizing per-mutation overhead is the next step |
| Client Worker: 6 open outbound connections per invocation, including WebSockets (bench) | actions/agents opening WebSockets to shards hold 6 at a time |
| CPU per request: 30 s default per invocation, up to 5 min with `limits.cpu_ms` 📄 (Ember deploy does not override by default) | batched backfill, per-transaction limits; heavy actions as scheduled batches (L13) |
| Memory: 128 MB per isolate, shared across concurrent requests in the same isolate 📄; in-memory XLSX holds ~25–45k rows × 20 cols on read (exceljs aborts at 30k, SheetJS 0.20 `dense` at 50k) and only ~10–25k on write (exceljs aborts at 15k, SheetJS at 30k), PDF ~2k pages ✅ (L13) | streaming `ctx.storage.get(id).body` with an incremental parser and batched `runMutation` calls (CSV: 1M rows in +45 MB; XLSX with `@freecorps/ember-xlsx`: 200k rows ✅, design/xlsx.md); beyond that, containers (L13, future) |

---

## 16. Email (first customer)

Ember delivers the email **building blocks**; the **product** (Resend-style HTTP API with API keys, web inbox, mobile app, typed HTTP SDK) lives in [freecorps/mail](https://github.com/freecorps/mail), which depends on Ember via npm.

- **In Ember** — contract in contracts.md ("Email"):
  - **`@freecorps/ember-email`** (component): `send` atomic with the mutation (idempotency, suppressions, per-project `rateLimit`, `sendAt`), delivery via action with claim (no duplicate sends), retries, and header fallback; stored templates (custom `{{}}` engine + responsive layout; React Email stays optional, rendered in an action); Email Service events via component Queue (dedup by `eventId`, monotonic status progression, bounce/complaint → suppression); inbound via the `email()` hook (postal-mime, `.eml` and attachments in `files`, DKIM/DMARC/SPF from Cloudflare MX's `Authentication-Results`, threading by token/References/subject, per-sender spam, loop-free auto-reply, `onInbound` hook in the same transaction); mailboxes and reactive inbox (`threads`, `unread` via aggregate, `search` via `searchIndex`, `reply`, `compose`, `assign`, `markRead`/`markUnread`, `recent` for offline replicas).
  - **`@freecorps/ember-email/cloudflare`**: domain onboarding via the Cloudflare API, without product wrappers: sending (Email Sending), receiving (verified Email Routing; routing subdomain only when requested), one literal rule per mailbox → Worker, event subscription → component queue, and teardown of created resources. Runs in a Worker or on the operator's machine.
  - **`@freecorps/ember-email/schema`**: tables only, for offline clients building a local replica.
  - **`examples/email-lite`**: minimal app on top of the component (mailboxes, send, inbound); this is what the E2E (`docs/spikes/remote/scripts/email-e2e.ts`) deploys.
- Changed from the original summary: DKIM/DMARC come from the Cloudflare MX header (no DNS-over-HTTPS); everything runs in one shard (`global:main`) instead of a `mailbox` shard per mailbox; webhooks, pixel/link tracking, web inbox, and mobile app belong to the product (freecorps/mail).
- ✅ **Proven in production (2026-11-05):** a deployment of the component in FreeCorps' account receives at `support@` and `privacy@atendimento.freecorps.com.br` (routing subdomain, without touching the apex MX). Measured: inbound in 1.7–3.7 s; `delivered` events in 3.1–7.6 s to the shard; inbox reply threaded onto the original conversation; 0 duplicates. R11 (bounces/deferred) in `docs/spikes/remote/email-e2e.md`.

---

## 17. Phases

| Phase | Deliverable | Done criteria |
|---|---|---|
| **0. Repo + remotes** | monorepo, CI, run the 🌐 tests in section 18 | all 🌐 answered and plan revised |
| **1. Core** | `values` (key encoding), `server`, `runtime` Shard, SQL compiler, interval-tree read-sets, protocol, `client`, `react`, CLI `dev`/`codegen`/`deploy` | example app (chat) running, reactivity fuzzing, and basic migrations. ✅ `examples/chat`: rooms and messages, `useQuery`, optimistic sends, paginated history, and search (`ember dev` + Vite; workerd tests with `EmberClient`) |
| **2. Auth + scheduler + files** | Better Auth with flow-tested plugins, `ctx.auth`, `_jobs`, timezone-aware crons, R2 with presign and GC | example with login, upload, and scheduled job. ✅ `examples/files-auth-jobs`: Better Auth + `ctx.auth`, presigned R2 upload, scheduled job, and cron processing the file and updating the document in real time (workerd tests with the real `Auth` DO) |
| **3. Search + React Query + Expo** | `searchIndex`, `react-query`, `react-native`, push | mobile example on TestFlight. ⏳ TestFlight pending: `apps/example-expo` runs (Expo Go and dev build) and has `eas.json`, but the EAS project, App Store Connect app, and Apple credentials belong to the owner |
| **4. Scale** | projections, partitions, D1 catalog, staged indexes, dashboard, Analytics Engine | multi-shard load benchmark. ✅ `docs/spikes/remote/bench.md`: 23.2k mutations/s across 32 shards (linear; ~0.8k/s per shard, ack p50 59 ms), 11.7k query cycles/s, fan-out to 430 subscribers at p99 91 ms, 0 errors |
| **5. Offline + AI** ✅ | IndexedDB/expo-sqlite/OPFS/TinyBase adapters, `vectorIndex`, `aiSearchIndex` | offline example with local search. ✅ `examples/todo` (IndexedDB offline queue, local queries, optimistic edits surviving reload). ✅ 5a: `@freecorps/ember-offline` (memory, IndexedDB, SQLite/expo-sqlite with FTS5), local execution via the same compiler, E2E offline scenario in workerd. ✅ 5b: `vectorIndex` (Vectorize) and `aiSearchIndex` (AI Search) via outbox → Queue → consumer, typed `ctx.vectorSearch`/`ctx.aiSearch`, provisioning and `ember destroy`, local fallback, bge-m3 default model (test 11), real wall-clock durations in metrics; real E2E in `docs/spikes/remote/ai-indexes-e2e.md`. ✅ 5c: OPFS (SQLite-Wasm in Worker) and TinyBase, reactive local results, multi-tab coordination (Web Locks + BroadcastChannel), persisted rowdiffs; proven in real Chromium. **Phase 5 complete.** |
| **6. Email** ✅ | email building blocks in Ember: `email` component, domain onboarding (`@freecorps/ember-email/cloudflare`), `examples/email-lite` | component sends and receives in production. ✅ Component hooks (crons, Queues, `email()`), `@freecorps/ember-email` (+ `/cloudflare`, `/schema`); R11 measured on the account; on 2026-11-05 receiving at `support@`/`privacy@atendimento.freecorps.com.br` (inbound 1.7–3.7 s, `delivered` 3.1–7.6 s, threaded reply, 0 duplicates). The product (Resend-style API, web inbox, mobile app, SDK) continues in [freecorps/mail](https://github.com/freecorps/mail) |
| **7. Brigade** | migration ([Brigade RFC 0016](https://github.com/freecorps/brigade/blob/main/docs/rfcs/0016-ember.md)): Ember push transport first, then `workspace` shard, clients, monitoring, and per-workspace cutover | ✅ steps 1–3, 6, and 7: relay and direct API sends on Ember's push transport (proven on devices in `dev`), `workspace` shard with mutations, queries, events, and pages, monitoring, status, and Slack, and cutover of every workspace in `dev` and production on 2026-11-08 (verified copy, zero divergence). Legacy clients talk through the Brigade Sync adapter on the shard. Clean-room Ember gaps G1–G8 shipped in 0.3.0 and G9 (private SQL tables) in 0.4.0. ⏳ remaining: dashboard and mobile app on Ember clients (steps 4–5), Brigade adopting G1–G8 in place of temporary shims, and deleting `WorkspaceDO` after a few days on Ember (step 8) |
| **8. Multi-tenant from Convex** | §22: claim-based sharding, triggers, cross-shard replication (Better Auth in shard, replicated tables), Convex importer and codemod, per-function limits, `migrations`, `workpool`, and `agent` components | a production multi-tenant app runs in staging on Ember with data imported from Convex and its ported test suite; cutover per organization |

---

## 18. Remote tests (require authorization to run on the FreeCorps account)

All run on a disposable `ember-spike-*` Worker that is deleted afterward.

| # | Test | Decides |
|---|---|---|
| R1 | API upload with `exports` vs. `migrations` and DO binding in the same upload | CLI deploy pipeline |
| R2 | Code-only version with unchanged DO and gradual rollout | zero-downtime `ember deploy` |
| R3 | 5-year alarm and 60 s alarm accuracy | real scheduler horizon |
| R4 | N WebSockets per DO (1k → 32k) and broadcast | per-shard subscription limit |
| R5 | 2 MB per-row limit, whether production blocks the same PRAGMAs and functions, and rollback of writes in a failed alarm | runtime limits |
| R6 | PITR: bookmark and restore | `ember restore`. ✅🌐 implemented and tested end-to-end (`ops-e2e.md` §1) |
| R7 | Sign-in load with password hashing in Worker vs. DO | auth design. ✅🌐 re-measured 2026-12-06 on today's path (`auth-r7.md`): sign-up 74/s, sign-in 67/s at c=20, 0 errors; single Auth DO ≈ 390 JWT refreshes/s, about 1,200 `sensitive` checks/s, unsaturated |
| R8 | Real latency São Paulo → `sam` DO: query, mutation, and fan-out | performance baselines |
| R9 | Vectorize and AI Search with `remote: true`, upload and pt-BR queries | AI plugins. ✅ `ai-indexes-e2e.md`; ✅ `ember dev --remote` (`integrations-e2e.md`) |
| R10 | pt-BR embeddings (dimensions and MRR@10) | default model. ✅ bge-m3 (`docs/spikes/ai-embeddings/RESULTS.md`) |
| R11 | Email Service event queue (latency, duplicates, ordering) | email component. ✅ `email-e2e.md`: `email.sending` subscription → component queue; 12 real events (hard `bounced` in ~2 s, `deferred` at +1/+18/+78 s), queue 1.0–4.6 s (p50 2.9 s) from event to shard, 0 duplicates, per-email order preserved; `eventId` dedup and monotonic status kept (no documented guarantee). Newly onboarded sending domain accepts mail ~1–2 min after onboarding |
| R12 | APNs HTTP/2 from a Worker | direct push vs. Expo Push. ✅🌐 (`ops-e2e.md` §4): Worker `fetch` speaks HTTP/2 with `api.push.apple.com` and sandbox (403 `InvalidProviderToken` with `apns-id` for a fake JWT), and ES256 JWT is signed with pure WebCrypto. ✅🌐 **token layer with real credentials** (Brigade RFC 0016, 2026-11-06): `apnsProviderToken` with real `.p8` and `fcmAccessToken` with real service account, from two Workers (relay and API queue consumer), delivering to a locked real iPhone, iOS Simulator, and Android emulator; 26 consecutive sends reusing the token, 0 `TooManyProviderTokenUpdates`. ✅🌐 **Ember's own full path** (`freecorps/mail` email app, 2026-11-09): `ember` envelope, `ember-expo-push` NSE, `push` component, and sending from the Shard DO, on a locked real iPhone (details in "R12 — direct push (status)", below). Expo Push also reachable from the Worker. |
| R13 | 300 MB presigned multipart upload from RN | `files`: 60 MiB presigned multipart validated in production, along with signed checksum and size, CORS, and events (`files-e2e.md`). RN on a physical device still pending. |
| R14 | HEIC in the Images binding | thumbnails. ✅🌐 supported: 1200² HEIC → WebP 399 ms (1st), JPEG 75 ms, AVIF 130 ms; `info` = `image/heic` (`ops-e2e.md` §5). No fallback needed. |
| R15 | Cron limits per Worker/account | `crons.ts`. ✅🌐 50 expressions accepted on one Worker (limit is account-wide, 250); 5-field UTC only (`CRON_TZ`/seconds rejected), `L`/`#` accepted, duplicates rejected; first firing ~11 min after configuring a new Worker, then 0.3–0.8 s delay. Ember uses 1 trigger per env and evaluates timezones in the System DO (`ops-e2e.md` §6). |
| R16 | Cost per row written ($1 per million on DO SQLite) | marginal write cost vs. Convex ($2/M calls). ✅ measured in the runtime (`cursor.rowsWritten`, the billed counter; `rows-written.md`): WebSocket insert into a table with no user indexes **8 → 5 rows** (HTTP 6 → 4), +1 per index; subscription 2 → 0 rows (socket attachment + `ident` feature); scheduled job 6 → 4. Dedup in generation tables (`DROP TABLE` is free), ring-buffer change log (1 upsert per commit), `_jobs.dedup_key` with partial index. Remaining per insert in that round: row + `_id` unique index + `_creationTime` index (engine). Not confirmed in Cloudflare analytics (API budget cap in PR #14). **Those numbers are from the PR #15 round (historical).** After compact storage (0.5.0) and storing results in the change-log ring, the engine indexes are gone and a WebSocket insert with no user indexes writes 2 rows (§19, `rows-written.md`). |
| R17 | Isolate memory: does `ArrayBuffer` count toward 128 MB? Workloads `alloc` (N MiB off-heap) and `allocHeap` from `docs/spikes/node-actions/src/node-apis.js` on a deployed Worker, ramping N until error 1102; plus a 25k-row XLSX read | L13 thresholds (the local spike only bounded the V8 heap) |
| R18 | Bucketed shard catalog (#218, `docs/design/catalog.md` §14), on a disposable Worker. An action making 60 and 10,100 DO RPCs on Free and Paid; 64 concurrent DO RPCs timed against 6; the CPU time of one 33-RPC page on Free; the Free daily DO request and GB-s consumption of a 1M-row flip copy and of 10k registrations at N = 32 and N = 64; reading the account's plan; a secret set, then a rollback and a gradual split to a version without it, reading the secret from both; `wrangler secret put` during a gradual split; a Script PUT and a version upload with `keep_bindings`, reading the secrets after each; fetching a version's modules; the deployments history after five deployments and a rollback; `ctx.id.name` in a DO under the oldest and newest supported compatibility dates, the CLI's Miniflare and `vitest-pool-workers`; whether `idFromName` and DO SQLite merge two names differing only in lone surrogates, and what the legacy table stores for them; `created_on` and the `Shard` namespace id before and after a Script PUT, a version upload with deployment, a secret change, a rollback, a PITR restore of `global:main` and a delete-and-recreate (m4); the latency distribution of a D1 read from a Durable Object; `unixepoch('subsec')` on D1; a D1 read through a plain binding on a database with read replication enabled, checked against the primary (DD2); the exact error an action gets when it exceeds its subrequest limit, whether a call after it can still succeed, and whether the CLI's Miniflare enforces a configured subrequest limit (DD3); the requests, billed GB-s and rows written of one bucket over 90 min and over 17.4 h of a 60 s alarm with no other traffic, and whether it hibernates between firings (DD10, EE5). | the catalog's default N and the `fanOut` limit (§6.1), N > 32 on Paid and the Free fallback (§2), the secret paths (§4.1–§4.4, §9.5), the directory roles' deferred boot (§2.1), the `malformed` flag (§2), the recreation check (§7.3), the availability watch's cost (§4.3). Local part ✅ (slice 1): `ctx.id.name` is set through `idFromName` and undefined through `idFromString` under `vitest-pool-workers` (`packages/runtime/test/directory.test.ts`, deferred boot), at the test pool's compatibility date (`2026-10-01`) only. Still open: the same check under the CLI's Miniflare and under the oldest and newest supported compatibility dates (§14's row; slice 1's deferred boot relies on them) |
| R19 | Partitioned job queues (#219): real `ember deploy` at P = 1 → 4 → 2, and action jobs through real Queues | queue partitions; sustained queue throughput. ✅🌐 envelope scale (`docs/spikes/remote/queues-burst.md`, 2026-12-06, `ember-bench-*`, torn down and verified): 30,000 jobs over 1,000 shards per run, all settled exactly once with 0 failed and 0 `send_failed`; burst end to end **411 jobs/s at P = 1, 587 at P = 4** (peak second 1,050 / 1,820), bounded by the consumers' autoscaling ramp, not by the 5,000 msgs/s per-queue limit; each partition 24.1–25.4 % of the jobs; the identical redeploy makes 0 queue writes; a shrink 4 → 2 under load stops writes to the removed partitions at the switch, drains them, and the prune step keeps them within the hour; 10.78 DO rows written and 3.02 Queues operations per job. Sustained ≥ 0.8 × P × 5k msgs/s at P = 4 is beyond the envelope: specified in #283 ("Remote scale proofs") |
| R20 | A `setAlarm` made by an alarm invocation that then fails (thrown, CPU kill, memory kill), synced or not, against the platform's alarm retries; one `storage.sync()` per alarm turn with a small meta write and a fallback alarm, against X2 (#247 slice 0) | due indexes' fallback alarm (`docs/design/due-indexes.md` §4.4) and drain time (§4.3). ✅🌐 (`docs/spikes/remote/due-alarm-r20.md`, 2026-12-21, `ember-bench-due-r20-*`, deleted and verified): the synced alarm is kept after all three failures and replaces the platform's retry (6 retries, doubling from ~2 s, only when no alarm the invocation set survived it); unsynced, a kill loses it; a turn with marker + fallback alarm + `sync()` costs ~190 ms of wall time plus its handlers (in the alarm, marker + alarm + `sync()` p50 78 ms; from a request, a meta-only `sync()` 15 ms; the re-fire p50 94 ms) |
| R21 | Due indexes as shipped, on a real deployment: a 10,000-row drain, parking, CPU and memory kills, a job-tied lease, the arm walk (#247 slice 6) | due indexes (`docs/design/due-indexes.md` §14). 🌐 (`docs/spikes/remote/due-shipped-r21.md`, 2026-12-22, `ember-bench-due-*`, deleted and verified): ✅ all but the memory kill. ❌ **After a handler was killed by the memory limit, two healthy rows of its batch were never delivered.** Explained by R22, not reproduced inside Ember; since #493 the transaction guard refuses such a commit (R24) |
| R22 | What is left of a turn's writes when the isolate is killed inside `transactionSync`, on a minimal Worker without Ember: CPU against memory (heap, `ArrayBuffer`), one level, nested and none, alarm and request, with and without `sync()` (#247) | the atomicity of every mutation (D6). ❌🌐 (`docs/spikes/remote/memory-kill-r22.md`, 2026-12-22, `ember-bench-mem-*`, deleted and verified): **after a kill by the memory limit the writes made before it stay, without the rest of the transaction, in 300 of 300; after a kill by the CPU limit nothing stays, in 0 of 150.** The table and its index agree. A caught `RangeError` rolls back. Not reproducible on Miniflare. What Ember does about it: #493 |
| R23 | After a memory kill: which of a transaction's writes are found; whether `storage.transaction()` and a deferred foreign key leave any; whether a bookmark read before the turn gives its state back (#493) | the repair or prevention of half-written turns (`docs/design/partial-writes.md`, slice 1 implemented). ✅🌐 (`docs/spikes/remote/partial-writes-r23.md`, 2026-12-22, `ember-bench-pw-*`, deleted and verified): **the first writes are there and the last is not in 75 of 75; the foreign key leaves nothing in 120 of 120 (they end as `exception`, so by the plan's rule they are too few), `storage.transaction()` nothing in 90 of 90;** the bookmark restores exactly in 45 of 45 (0.7 s). The guard's cost depends on the operation (that document, §1) |
| R24 | Ember's guard against half-written turns on a real deployment, under memory and CPU kills, with the guard off as the control; the alarm of a killed transaction; what the caller gets; rows written as Cloudflare counts them (#493 slice 3) | `docs/design/partial-writes.md` §9 slice 3. 🌐 (`docs/spikes/remote/turn-guard-r24.md`, 2026-12-22, `ember-bench-tg-*`, deleted and verified): **no half-written state in 176 memory kills inside a guarded transaction, 52 of 60 without it;** the driver flagged 9 repeats, so four of eight cases are not passed by the plan's rule (8 are whole states when read, one CPU kill is unexplained). The alarm goes back with the transaction (24 of 24). Not measured: an always killed job, an import with documents |
| R25 | What R24 did not measure: an import with documents, a due batch under CPU kills, and a job that is killed on every try (#493 slice 3) | `docs/design/partial-writes.md` §9 slice 3. 🌐 (`docs/spikes/remote/turn-guard-r25.md`, 2026-12-22, `ember-bench-tg-*`, deleted and verified): **5 of 5 rules passed.** Import: nothing left by 24 of 24 memory kills with the guard, 9 of 9 half-written without it. Due batch: nothing left by 60 of 60 CPU kills. The job runs once after the next request, 6 of 6. An isolate outlived 8 of the 60 CPU kills, and at a boot there the shard did not look for work without an alarm (closed after the run by #522: it now looks at its first request, in any isolate); R24's unexplained state did not show again |
| R26 | A job that is always killed, on a real deployment with the fix: CPU, memory and action killers, 8 in one group, the marker's `sync()` in an alarm, what a boot reads from `getAlarm()` (#505) | `docs/design/partial-writes.md` §11. 🌐 (`docs/spikes/remote/killed-jobs-r26.md`, 2026-12-23, `ember-bench-505-*`, deleted and verified): **6 rules passed, none failed, 3 not shown** (the memory limit was not named as what ended those turns; 50 jobs over the limit only together were not killed). Found: an alarm set again to the moment that just fired comes 26 to 60 s late (fixed since, #561, §2) |
| R28 | Projections with a table in `global:main`, on a real deployment: freshness, load, erase and restore, a new `version` under load, idle (#249 slice B5) | `docs/design/projections.md`. 🌐 (`docs/spikes/remote/proj-shipped-r28.md`, 2026-12-24, `ember-bench-proj-*`, deleted and verified): **9 of 11 rules passed.** ❌ Idle: 5 calls in the window, made by a start of `global:main` that the driver's own request caused. Not shown: the table whole within 30 s of the load's end (it was by 34 s) |
| R29 | Global indexes as shipped, on a real deployment: commit to lookup at 100 indexed writes/s and in a burst at 5,000/s, and whether every row is found (#248 slice 2d) | #228's target of p99 under 1 s; `docs/design/routing.md` §6. ❌🌐 (`docs/spikes/remote/gidx-shipped-r29.md`, 2026-12-24, `ember-bench-gidx-*`, deleted and verified): **p99 1,009 ms at 100/s for 120 s, which fails the rule;** 493 ms in the 10 s burst. All 65,219 rows found after 30 s, none missing from a `complete` answer then. Open in #705 |
| R30 | The pre-warm at a JWT handed out, as shipped, on a real deployment: a new client's first value from a sleeping organization's shard, with it and without it (#243) | ✅❌🌐 (`docs/spikes/remote/prewarm-shipped-r30.md`, 2026-12-24, `ember-bench-prewarm-*`, deleted and verified): ✅ a client that learns its shard from the token gains 14 ms (95 % interval 4 to 25), and the token request takes no longer; ❌ the cold penalty is not halved (65 → 51 ms); a client that knows its shard gains nothing (7 → 6 ms) |

R1–R8 block Phase 1. R9–R15 can run ahead of the phases that depend on them.

**R12 — direct push (status):** the direct transport exists (§10, `packages/push/README.md`). **Proven on device via Brigade (2026-11-06, [RFC 0016 "Result"](https://github.com/freecorps/brigade/blob/main/docs/rfcs/0016-ember.md#real-device-check)):** Brigade's relay and API in `dev` use `apnsProviderToken`/`fcmAccessToken` from `@freecorps/ember-push` 0.2.0 with the real `.p8` key and service account, wrapping Brigade's own payload and envelope. Result: locked iPhone 15 Pro Max (iOS 27.2) rang (CallKit, VoIP) and showed the alert decrypted by Brigade's NSE; Simulator and Android emulator (FCM, app foreground, background, and killed) received notifications; every `APNs response` 200 with `signer: ember`, every `FCM response` 200; 12 pages in one minute (26 sends) reused the token with no `TooManyProviderTokenUpdates` or `ExpiredProviderToken`; with a deliberately wrong Key ID, Brigade's fallback delivered. That closes real `.p8`, delivery, and token reuse. **Ember's own path** (`ember` envelope, `ember-expo-push` NSE, `push` component) was proven next with the email app ("Proven via Ember's own path", below). Prior evidence: `fetch` from a deployed Worker speaks HTTP/2 with APNs (`ops-e2e.md` §4), and Brigade (also FreeCorps) delivers in production from a Worker with the same design (its spike S1: Simulator and real locked iPhone with NSE decrypting); local workerd does not speak HTTP/2, so `ember dev` cannot reach APNs (FCM works). What an app needs to reproduce the proof (credentials and device):
- **Apple:** Team ID; APNs `.p8` key + Key ID (Keys → APNs; works for sandbox and production); bundle id with Push Notifications, App Groups (`group.<bundle>.ember`), and Time Sensitive Notifications; extension App ID `<bundle>.EmberNotificationService` with the same App Group (EAS creates and syncs it from the `appExtensions` declared by the plugin).
- **Google:** Firebase project with the Android app (package name) and `google-services.json` (outside the repo); service account with `roles/firebasecloudmessaging.admin`, FCM v1 API enabled, JSON key → `FCM_SERVICE_ACCOUNT`.
**Proven via Ember's own path (2026-11-09, `freecorps/mail` email app, TestFlight build 5):** mail's production API (Ember 0.5.1) runs `pushComponent` with `encryption: "required"`, and the app registers the native token with the device key (`ensurePushKey`, `registerForPush({ kind: "device" })`). An external email to `support@` triggered `support:onInbound`. That hook belongs to the `email` component, runs in the transaction archiving the message, and calls `push.send`, so delivery originated from the Shard DO. The locked iPhone displayed the real sender and subject, decrypted by `ember-expo-push`'s NSE; Apple saw only the envelope and fallback text. That closes the `ember` envelope, the NSE, the `push` component, and shard-originated delivery with the real `.p8`. Findings along the way, fixed and published:
- the plugin failed to load in `eas-cli` (0.5.1, #37);
- deploying a new DO class onto a live Worker returned `100406` (0.5.2, #39);
- with an API key alone, EAS does not create the App Group or enable Time Sensitive (documented in `packages/push/README.md`).
- ✅ **In production (confirmed by the project owner on 2026-11-17):** notifications work as expected in both apps built on Ember, [freecorps/mail](https://github.com/freecorps/mail) and [freecorps/brigade](https://github.com/freecorps/brigade) (Brigade's device check is in [RFC 0016, "Result"](https://github.com/freecorps/brigade/blob/main/docs/rfcs/0016-ember.md#real-device-check)). This supersedes the checklist of unverified items (Android foreground, background, and killed; pruning; Time Sensitive; `collapseId`; `sendNow`; token reuse across many sends; latency). No item-by-item evidence is recorded here beyond that confirmation and what is logged above.

---

## 19. How to beat Convex (excluding regional latency)

The one thing we will not match is a **global serializable transaction across shards**. For that we provide outboxes and sagas, and anyone who truly needs it uses a single shard.

| Area | Where Convex wins today | How Ember turns the tables | Phase |
|---|---|---|---|
| Write throughput on a hot shard | parallel OCC | **Group commit:** multiple mutations in one `transactionSync` with a single durability flush (X1 measures the gain; bench B2 on the full runtime: 11 → 97 mutations per commit and 660 → 1,479/s going from 60 to 600 in flight; across shards, 23k/s across 32). `ctx.db.increment` ✅ (sugar: engine reads and writes) and sharded counter as a component (future). Append-only tables go to Analytics Engine, Queue, or R2. | 1 / 4 |
| Global queries | single database | **Native materialized views**: `.aggregate(name, {by, count, sum, min, max})` ✅ maintained in the write transaction, O(1) read per group, reactive per group, staged backfill; `defineView` not yet. Projections ✅ (#249). Secondary global index, in bucketed directory objects, and routable tokens ✅ (#248, [docs/design/routing.md](design/routing.md)). Parallel RPC fan-out. | 4 |
| Index features | — | Partial indexes (✅ sparse indexes, 0.10), expression indexes, and indexes on generated columns. Multi-column weighted FTS, trigram, diacritic-insensitive, snippet and highlight, uncapped pagination. Hybrid search via plugin. | 1 / 3 |
| Analytical queries | do not exist | Typed `ctx.db.sql` ✅ (row validator) and read-only (tokenizer + allowlist, template-only parameters), with JOIN, GROUP BY, and aggregations inside the shard. Reactivity is table-level: any write to a read table re-runs the query. | 4 |
| Bandwidth and patch latency | full result | **Row-level patches** ✅ (protocol v1.1 `rowdiff` feature; ~400× fewer bytes on a 500-doc list with 1 change; `vdiff` feature for lists inside objects such as `paginate()`), **compressed large frames** ✅ (protocol v1.5 `zframe` feature, opt-in on client: native deflate-raw, server → client only; 120-row `snap` 21.6 → 2.5 KB), binary protocol (msgpack), shared result cache in the DO, prepared statements. | 1 / 4 |
| First request | always-warm backend | **Shard pre-warming** in parallel with the auth handshake. Schema checked once per isolate. Fixed query plan, no planner. ✅🌐 Client opens the socket during token fetch and sends subscriptions alongside `hello`: first snapshot for a new client on a cold shard p50 **1,384 → 944 ms** (−32%), warm 1,171 → 839 ms; cold-shard penalty drops from 213 to 105 ms (`ops-e2e.md` §2). | 1 |
| Predictability | transaction limits | Same limits (rows read/written, CPU), plus **per-shard isolation**, so a noisy neighbor does not affect others. | 1 |
| Offline-first | — | First-party adapters: IndexedDB ✅ and expo-sqlite with FTS5 ✅ (same query compiler on the client), SQLite-Wasm on OPFS ✅ and TinyBase ✅ (5c), coordinated tabs ✅. | 5 |
| Operations | paid backups | 30-day per-shard PITR (`ember restore`), per-branch previews, per-shard data jurisdiction, local dev on the exact same runtime (`workerd`). ✅🌐 `ember restore` (deploy/migration/hourly/manual bookmarks, undo, `--all --to deploy:<v>`; ~1.1 s per shard), `ember keys rotate`. | 4 |
| Actions | single region | Actions at the edge and Smart Placement close to external APIs. Native Cloudflare services on `ctx`. | 2 |
| Cost | per function call | Runs in the user's account at DO, R2 (zero egress), and Workers pricing. Rows written measured per operation (`rows-written.md`, R16), zero writes for subscriptions and fan-out. ✅ Engine `_id`/`_creationTime` indexes were eliminated by compact storage (0.5.0, #32), and mutation results moved into the change-log ring (#33): a WebSocket insert with no user indexes writes 2 rows (the document and the change-log upsert), **$2 per million at one mutation per commit, close to $1 under load**, +$1/M per user index (`docs/spikes/rows-written.md`, "Compact storage" and "Result in the change-log ring"). | — |

Measured numbers (R1–R8, X1, X2) live in `docs/spikes/remote/RESULTS.md`, added once the remote tests complete.

**Measured against Convex (2026-11-05, [`docs/spikes/remote/convex-vs-ember.md`](spikes/remote/convex-vs-ember.md)).** Same app and same harness, official clients, laptop in Campinas; Convex Pro in aws-us-east-1, Ember with DOs in MIA/EWR/IAD. The table below is from that round, **before compact storage** (#32) and PRs #31, #33, and #34; it has not been re-tabulated here. The same file contains later rounds (2026-11-09, after #31–#34, and round 7 on 2026-11-12) with newer numbers, noted below where they change the conclusion.

| Workload | Convex | Ember |
|---|---|---|
| Hot counter, 600 in flight | 38/s from laptop (p99 42 s, OCC reconnects); 18/s in-region (97% OCC failures) | **1,454/s** (p99 592 ms), zero conflicts |
| Spread inserts | ~5.2k/s in-region (256 concurrent mutation cap); 410–790/s from laptop | **23k/s** across 32 shards (`bench.md`); 1.1–4.5k/s from laptop |
| Fan-out to 430 subscribers | p50 587 ms; 66% of intermediate states delivered | **p50 208 ms; 100%** |
| Bytes per update | 476 | **255** |
| Indexed or paginated query from Brazil | **p50 155–168 ms, tighter tail** | p50 162–230 ms |
| Marginal write cost | **$2 per million** | $5–6 per million in that bench round with 1 index (6 rows per WS insert, 5 via HTTP; without user indexes, 5 and 4), measured after PR #15; previously ~$10. After compact storage (0.5.0): **$1–2 per million** with no user index (`rows-written.md`, "Compact storage"); with 1 index, $3/M one mutation at a time and ~$2/M under load (`convex-vs-ember.md`, 2026-11-09 round cost) |

- **Ember wins where §19 bet it would:** hot shards, horizontal scale, fan-out, and bandwidth.
- **Ember loses or ties on three points:**
  - **Query latency.** In that round, it ties at p50 and Convex has a tighter tail. In the 2026-11-09 round (`convex-vs-ember.md`, after #31–#34), Ember wins p50 across all 4 cases and p95 over WebSocket, loses p99 on `page` over WebSocket (327 vs. 273 ms, 200 samples), and over HTTP ties p95 while trailing p99 by 7–17 ms; the tail is network jitter (neither hosts data in Brazil).
  - **Per-write cost.** ✅ Engine indexes were removed with compact storage (0.5.0: `_rowid` is `_creationTime` in µs and the ID encodes it), and the dedup row went away with results stored in the change-log ring (only a result the client never `ack`s still spills to a dedup row when the ring slot wraps): an acknowledged WebSocket insert with no user indexes costs $1–2 per million (`rows-written.md`, "Compact storage" and "Result in the change-log ring"). What remains behind: inserting into an indexed table one mutation at a time ($3 vs. $2.05 per million; `convex-vs-ember.md`, 2026-11-09 round), because each user index is one billed row.
  - **Region.** The `sam` hint did not stick, and Cloudflare has no DOs in South America today.

---

## 20. Remote results (R1–R8, X1, X2): what changed

Details in `docs/spikes/remote/RESULTS.md`. All `ember-spike-*` resources have been deleted.

- **Group commit becomes the Phase 1 default.** A DO sustains ~1.1–2.2k mutations/s when each message is one mutation (~166 µs CPU each). Batching 10 per `transactionSync` raises it to 6.7–10.5k/s; batching 100 reaches **32.5k/s** (17–20 µs per mutation). The runtime drains the message queue on each turn and commits together, while keeping per-mutation isolation: a failure uses a savepoint and rolls back only that mutation.
- **The latency thesis fell apart for Brazil.** Today DOs are not placed in South America, so latency matches Convex in us-east. Ember's advantage lies in throughput, index and query capabilities, bandwidth, cost, and operations (section 19). This should be re-measured once Cloudflare opens DOs in the region, and also from a custom domain instead of workers.dev (workers.dev traffic terminated in Miami).
- **Waking a DO after ~75 s idle costs 56–60 ms** (vs. 3–8 ms warm). ✅ Pre-warming implemented: socket opens during token fetch and subscriptions ride on `hello` (cold first snapshot p50 1,384 → 944 ms).
- **Multi-shard benchmark (Phase 4, `bench.md`)**, driven from inside Cloudflare (DO agents in IAD/EWR): 23.2k mutations/s across 32 shards (5.7k across 8: linear scaling, ~0.8k/s per shard, ack p50 59 ms / p99 152 ms); a single hot shard hits 1.5k/s with 97 mutations per commit (runtime CPU ~0.3 ms per mutation vs. 20 µs raw SQL in X1: next optimization target); 11.7k `sub→snap` cycles/s (p50 46 ms); fan-out to 430 subscribers with zero drops, p50 61 / p99 91 ms.
- **Latency and protocol (2026-11-14, `docs/spikes/remote/latency-protocol.md`):**
  - **WebSocket compression:** performed at the edge at zero cost to DO CPU. Stays enabled.
  - **Concurrent reads and writes:** a read waits for the flush (output gate) of any in-flight write, adding +~30 ms starting around ~30 writes/s. This is a platform limit, because `allowUnconfirmed` does not exist for SQL.
  - **On-demand Better Auth:** moved out of `Shard` isolates, dropping `startup_time_ms` from 53 → 32 and cold-start overhead from +98 → +48 ms.
  - **Query from Brazil today:** p50 139 ms over HTTP and 127 ms over WebSocket, of which ~114 ms is the VCP → MIA hop.
- **Partitioned job queues (#219, R19, `docs/spikes/remote/queues-burst.md`).** At envelope scale (30,000 trivial action jobs over 1,000 shards per run), P = 4 drains a burst 1.43× faster than P = 1 (587 vs. 411 jobs/s end to end), with every job settled exactly once and every partition at 24–25 %. The burst measures how fast a fixed backlog drains while Cloudflare scales the consumers up (about 33 jobs/s per queue for the first ~20 s), so it says nothing about sustained per-queue throughput or the 5,000 msgs/s limit. Marginal cost of an action job: 10.78 DO rows written (6.0 for dispatch, claim and settle) and 3.02 Queues operations, about $12 per million jobs at list prices. The sustained run (16,000 jobs/s at P = 4, about $138) is specified in #283.
- **Auth (re-measured 2026-12-06, `docs/spikes/remote/auth-r7.md`).**
  - **Sign-up is no longer serialized.** Hashing in the Worker before the `PasswordPlan` reaches the DO removed the transaction hold. At R7's size (200 at concurrency 20), sign-up runs at 74/s (p50 187 ms) and sign-in at 67/s (p50 216 ms), with 0 errors and 0 CPU-limit errors; on 2026-11-04 they were 6.5/s and 39/s. That size is bounded by its clients, not by the DO: about 3 ms of DO CPU per sign-up or sign-in (1.3–2.8 ms p50 per DO call).
  - **The single `Auth` DO caps JWT refresh at about 390/s**, bound by that one object (measured CPU about 57–75 % of its time at that rate), about 85× short of the 33,000/s that 10M clients need. `sensitive` checks over HTTP cost the DO about 10× less and reached about 1,200/s, unsaturated.
  - The refresh cap is the next auth limit (#217 slices b and c). These numbers were measured with Better Auth's rate limiter off, as every deploy ran before #285's fix turned it on by default; with it on, each refresh also writes a row in the DO, and the ceilings with the limiter on are specified in #283.

---

## 21. Project model and multi-project coexistence in the same account

**Where things live**
- The "control plane" is the **user's Cloudflare account**. There is no central Ember server. The CLI talks directly to the Cloudflare API.
- The **Ember Dashboard** (`apps/dashboard`) is an **optional** Worker deployed by `ember deploy` **into the user's own account** (prompted on the first interactive deploy), at a URL owned by the user. It works like Convex's dashboard, but self-hosted: lists the account's projects, shows data, logs, functions, crons, per-shard sizes, deploys, and migrations.
- The Cloudflare dashboard still displays raw underlying resources (Workers, DOs, R2...).

**Projects and environments**
- `ember.json`: `{ account, project, environments }`.
- Each project and environment creates resources prefixed `ember-<project>-<env>`:
  - one Worker with the `Shard`, `Auth`, and `System` classes;
  - its own R2, D1 (catalog), and Queues.
- `prod`, `dev`, and `preview-<branch>` environments stay isolated. One account can host N projects. ✅ `preview-<slug>` is derived from `environments.preview` via `ember deploy --preview <branch>` (§11) and deleted with `--destroy`; all other commands accept `--env preview-<slug>`.
- Custom domains are optional. Default is workers.dev; `ember domains add` attaches a custom domain or route.

**Account registry** (D1 `ember-registry`, created on first `ember init`)
- Stores projects, environments, domains, routes, and email addresses.
- Rejects duplicate project names, routes, domains, and inbound email addresses.
- Serves as the data source for the Ember Dashboard.

✅ How it landed (Phase 4b): the registry is created on the first `ember deploy` (or `ember dashboard deploy`); name ownership = `fingerprint` in `ember.json`; shards report to the catalog over the `EMBER_REGISTRY` D1 binding; `ember projects ls`, `ember domains add`, `ember logs`, `ember metrics`, `ember dashboard deploy` (`ember-dashboard` Worker, Access or token). Evidence: `docs/spikes/remote/platform-e2e.md`. `ember dashboard deploy --access --access-email <e>` creates (or reuses) the self-hosted Access application for the dashboard host with an allow policy and wires `ACCESS_AUD`/`ACCESS_TEAM_DOMAIN` (requires a Zero Trust organization; team comes from `/access/organizations` or `--access-team`). Not tested live: the account has no Zero Trust organization readable by the OAuth token.

✅ Dashboard, stage 2 (CLI): the dashboard is optional and **prompted** on the first interactive `ember deploy` (answer stored in `"dashboard"` in `ember.json`; `--dashboard`/`--no-dashboard`; non-interactive/CI never prompts or creates it). On creation, a wizard puts Cloudflare Access in front when the account has Zero Trust (provided emails become admins, no token needed); otherwise it generates a token and displays it once (or writes it to a mode-600 file when non-interactive). Each linked project gets a dashboard-specific admin token (`EMBER_ADMIN_TOKEN_DASHBOARD` on the project, `EMBER_ADMIN_TOKEN__<WORKER>` on the dashboard), generated by the CLI and never printed; users no longer need to pass `EMBER_ADMIN_TOKEN` to the dashboard. `ember destroy` detaches the env from the dashboard; `ember dashboard token` and `ember dashboard destroy` round it out.

✅ Dashboard, stage 1: the dashboard is never exposed without login (Access or token) and enforces roles (`read`/`admin`); production writes require admin, CSRF protection, typed confirmation on destructive actions, and an audit log in the registry. `ember dashboard deploy --admin <email|@domain>` specifies which Access users are admins (default: `--access-email`), and redeploys preserve Access, admins, and protected environments from the previous upload. Details in contracts.md "Dashboard".

**Coexistence rules**
- Domains: one subdomain per project. `ember domains add` checks routes and custom domains already in use in the zone.
- Auth:
  - Each project has its own `Auth` DO.
  - `cookiePrefix` = project name, with cookies scoped to the subdomain.
  - Optional SSO: `auth: { from: "<project>" }` validates JWTs against the identity project's JWKS. ✅ `from` accepts either a URL or a name (`"<project>"`/`"<project>/<env>"`): `ember deploy` resolves it through the registry and records `auth_links`. ✅ `auth.sessionLookup: { url }` (L14) allows `sensitive` functions to run with JWTs from another origin: Ember asks the origin via a signed POST whether the session (`sid`) is still live (contracts.md "Auth").
- Email Routing: rules are per address. Catch-all is reserved for the email service, and other projects receive via its SDK or webhooks.
- Sending reputation is per account, so all outbound mail flows through the email service with per-project suppression and rate limits. For full isolation, use a separate account: `ember.json` supports a per-project account.
- Account-wide limits (250 crons, 500 DO classes, Workers, 100 AI Search namespaces): `ember deploy` reports usage and warns before hitting limits.
- Cloudflare API: retry with backoff in the CLI.

**Optional future: Ember Cloud**
- Same runtime hosted via Workers for Platforms, using a dispatch namespace in FreeCorps' account.
- `ember login` points to our API instead of a Cloudflare token.
- Nothing in the current design blocks this path.

---

## 22. Multi-tenant apps migrating from Convex (Phase 8)

A large multi-tenant SaaS currently running on Convex with Better Auth (organizations, members, and invitations from the `organization` plugin) needed capabilities Ember did not have. Gaps L1–L14 below, all closed since (✅), follow the Brigade model (G1–G9): the app requests them, Ember delivers them generically, and cutover proceeds one organization at a time. Nothing here is app-specific; everything serves any organization-tenanted SaaS.

**Two premises that shape the design:**
- **The organization comes from the session, not function arguments.** Public functions do not take `organizationId`: the tenant is the session's `activeOrganizationId`, which Ember's JWT already carries in the `org` claim. Argument-based routing (`shard: { room: "roomId" }`) does not cover this case.
- **Derived logic runs in the same transaction.** Accumulators flushed at the end of a mutation already fit in `mutation.use()` with `onSuccess` (D14). What was missing is per-table triggers fired on every write (L2 ✅).

**One primitive for two gaps.** L3 (Better Auth tables in the shard) and L5 (replicated tables) are the same mechanism: an outbox at the source, idempotent delivery to N shards, and a read-only replica table at the destination with initial load on shard boot. The profile outbox (§9) already does this for a fixed destination; we generalize it once. ✅ The primitive exists (contracts.md "Cross-shard replication"): outbox in the source transaction, in-order per-destination delivery with backoff and parking, per-source watermark at the destination (exactly-once effect), gap → resync, snapshot cut at `seq`, replica tables in every shard's manifest (`ReadOnlyTable` for app code, triggers allowed). L3 is the first source; L5 is the second (`global:main`, using a single log with per-destination cursors instead of one row per destination) and reuses the destination side. The projections from §5 were planned on it too, and landed on the global indexes' buckets instead (#249, [design/projections.md](design/projections.md)).

### Gaps

| # | Ember deliverable | Notes |
|---|---|---|
| L1 ✅ | **Identity-routed shard:** `shard: { org: fromAuth("org") }`. Worker and client route via the claim; the engine verifies the claim matches the shard key (`WrongShard`) and rejects unauthenticated calls. | Client reads the claim from the token payload (unverified; the server verifies). Switching active org rotates the token and moves subscriptions. The claim is routing, no proof of membership: it holds until the JWT expires (5 min), so access depends on L3 (members in shard), and its immediate end on that or on `revokeSockets` by `sid`. **How it landed:** `fromAuth` in server and `_generated/server`; queries check per caller like `authorize` (results stay shared within the org); jobs run as system without checking the claim; client moves subscriptions when the claim changes (contracts.md "Function contract"). |
| L2 ✅ | **In-transaction per-table triggers:** `defineTriggers({ table: (ctx, change) => … })` with `RowChange` (`before`/`after`). Writes inside a trigger fire triggers (queue drained at the end of the outermost write, bounded depth) and count toward `rowsWritten`. | Run on mutations, jobs, and dashboard edits; do not run on imports or client offline replicas. **How it landed:** `ember/triggers.ts` → `createEmberWorker({ triggers })` → `createEngine({ triggers })` (and `emberTest`); `change` matches `convex-helpers` shape (`{ id, operation, oldDoc, newDoc }`), FIFO queue, each outermost write wrapped in a savepoint with its triggers, cap of 10k executions (`TriggerLoop`); app tables only (contracts.md "Triggers"). State a transaction's triggers and handler share, flushed once at its end: `defineTxnState` (#240, contracts.md "Transaction state"). |
| L3 ✅ | **Better Auth in the shard:** the replication primitive delivers `organization`, `member`, `invitation`, `team`, `teamMember` (plus members' `user` rows) to shard `org:<id>` as indexed read-only `auth:*` tables (one source per Auth shard: `auth` for shard 0, `auth:<k>` for the others; a replica table accepts its declared source's family; an org's rows all come from its home); trigger-based journal on those tables too (same crash closure as §9). `importUsers` expanded to cover all plugin tables. Tested flows: sso, scim, oauthProvider, passkey, apiKey, stripe, expo. | Membership checks become local synchronous reads inside mutations. **How it landed:** `ember.replicate.organization` in `auth.config.ts` → `auth:organization/member/invitation/team/teamMember/user` in `org:<id>`, trigger journal drained by the `Auth` DO alarm (current state), resync on initial load and via `POST /api/_ember/replicas/resync`, `Auth.importAuthTables` (imported data flows via delta); `examples/files-auth-jobs/test/orgs.test.ts`. **Plugin flows ✅:** sso (OIDC and SAML), scim, oauthProvider, passkey, apiKey, stripe, and expo end-to-end in workerd (`packages/auth/test/plugins/`, contracts.md "Auth" "Better Auth plugins"); fixes: `emberAuth({ apiKeys })`, oauthProvider issuer metadata at origin root, secret fields of sso/oauthProvider hidden from the manifest. |
| L4 ✅ | **Convex importer:** `ember import convex <snapshot.zip>` with `ember/import.config.ts` (`route(table, doc) → shard`, `via` for child tables). Convex IDs accepted as-is (the ID encodes the table number; number → table map stored in `_ember_meta`), `_creationTime` preserved, imported tables pinned to `classic` storage (foreign IDs do not encode `_rowid`), `_storage` copied to R2 under the original storage ID, bulk writes without triggers followed by index backfill; `ember import verify` (counts and hashes per table and shard); delta mode via Convex's streaming export API; `ember export`. | Rewriting IDs is unviable when external systems hold them (payments, URLs, ERPs). **How it landed:** `ember import convex` (streaming ZIP, `via`, resume, `--dry-run`/`--strict`/`--only`), `ember import verify`, and delta mode `--from-deployment` (list_snapshot + document_deltas, routes and cursor in local SQLite, `--watch` until cutover) via `/api/_ember/import/*` (level 8); Convex IDs decoded structurally (checksum not verified) with mapping in `_ember_meta.foreign_ids`; imported tables pinned to `classic`; `_storage` in R2 with original ID; `ember export` / `ember import ember` for staging (contracts.md "Importing from Convex"). |
| L5 ✅ | **Replicated tables:** `defineTable(...).replicated()`: written only in `global:main`, copied to every shard in the catalog (eventually consistent), read synchronously in any shard; initial load on boot. In actions, `ctx.shards.list(kind)` and `ctx.shards.fanOut(kind, fn, args, { concurrency })`. | For reference data (exchange rates, catalogs, announcements). Cost = writes × shards: `ember dev` warns on frequently written replicated tables. **How it landed:** `.replicated({ to? })`; `ReadOnlyTable` outside `global:main`; copies keep the same `_id`/`_creationTime` (classic storage) and indexes; single log in `global:main` (one row per write) with per-destination cursors, delivered via `_ember:replicaApply`; destinations = catalog in `global:main` (each shard registers on first request; non-blocking initial load: `ctx.db.replicaStatus` reports `pending` until it arrives); resync on new shard, gap, deploys altering replicated tables, and restore; `ember dev`/`ember deploy` show cost; `t.syncReplicas()` in `emberTest`; `examples/files-auth-jobs/test/replicated.test.ts` (contracts.md "Replicated tables", "`ctx.shards`"). **The pull layout (#220, docs/design/replicated-snapshots.md):** `global:main` publishes snapshots and deltas per group to the environment's R2 bucket and shards pull them (freshness ≤ 33 s instead of push's seconds; a write costs O(1) at the source, 0 RPCs to targets); new environments start there (`ember deploy` provisions the bucket), existing ones move with `ember replicas migrate` (a short pause of replicated writes, verified by `DocSetHash`, resumable, abortable before its commit); push stays for environments not migrated. |
| L6 ✅ | **Per-project and per-function limits:** `defineApp({ limits })` and `limits` on function definitions, counting documents read separately from SQLite rows with a hard ceiling; `ember dev` and the dashboard warn starting at 70%. | Budgets calibrated on Convex count documents. **How it landed:** `documentsRead` (16k, `TooManyDocumentsRead`) alongside `rowsRead` (raised to 64k), function overrides project, nested calls draw from the caller's budget, ceiling `MAX_LIMITS` (8×); 70% warning with the same wording in `ember dev`, the dashboard, and `ember metrics` (contracts.md "Engine"). #236 added `bytesRead`/`bytesWritten` (16 MiB, `TooManyBytesRead`/`TooManyBytesWritten`, ceiling 64 MiB) to the same layers and warning, and `ctx.meta.getTransactionMetrics()` (synchronous, Convex's shape) over the transaction's counters. #465 made `paginate` end a page early (valid cursor, `isDone: false`) within Convex's `maximumBytesRead`/`maximumRowsRead` and the transaction's remaining `bytesRead`, so a page of large documents is shorter instead of failing; a single document past the budget still throws. |
| L7 ✅ | **System metadata:** `ctx.scheduler.get(id)` / `list()` (finished jobs retained for 7 days). `ctx.storage.getMetadata` already exists. | Replaces `ctx.db.system.get("_scheduled_functions")` and `("_storage")`. **How it landed:** Convex `_scheduled_functions` shape (`id`, `args` as object, extra `attempts`), reactive by id without bumping version, finished rows retained and GC'd on maintenance; `getMetadata` gained `_id`/`_creationTime` (`sha256` stays hex) (contracts.md "Engine", "Files"). |
| L8 ✅ | **`convex-test` compatibility layer** in `@freecorps/ember-testing/convex-test` (`convexTest`, `t.run`, `withIdentity`, `finishAllScheduledFunctions`, `finishInProgressScheduledFunctions`). | Ports test suites almost mechanically. **How it landed:** `convexTest(schema, import.meta.glob(...))` over `emberTest` (which gained external clock, `runScheduled`, and `t.fetch`), `Date.now()` + one `setTimeout` per job for vitest fake timers, failed jobs marked `failed` without throwing; `t.run` one transaction across its awaits, with `ctx.storage.store`/`get` (#242); components by `t.registerComponent` and by the `/test` entry of each official one and of `@freecorps/ember-auth` (#242); differences documented in the package README and dx.md §3.12. |
| L9 ✅ | **`ember migrate convex` codemod:** removes `await` on `ctx.db`/`runQuery`/`runMutation` in queries and mutations, makes helpers taking `QueryCtx`/`MutationCtx` synchronous, rewrites `for await` → `for of`, `_generated` imports, `ctx.db.system.get("_storage")` → `ctx.storage.getMetadata`, `ConvexError` → coded errors; reports everything needing a manual decision. | D6 stands: no async mode. typescript-eslint's `await-thenable` rule flags anything left over. **How it landed:** TS compiler API (no ts-morph) with a fixed point over handlers, ctx-typed helpers, nested and transitive functions; anything doing I/O is left intact and reported; generates `ember/errors.ts` (`defineErrors` preserving the original payload) and `ember/triggers.ts` (from `convex-helpers`), `customQuery` → `.use()`; `--check` for CI and `--verify` (codegen + `tsc`) (docs/migrate-from-convex.md). |
| L10 ✅ | **`migrations` component:** per-shard cursor batching, dry run (rolled-back savepoint), reactive status, `ember migrations run <name> [--all]`. In the planner, optional → required checks existing documents (`IS NULL`) instead of rejecting outright. | Two-step flow for adding required fields. **How it landed:** `@freecorps/ember-migrations` (`new Migrations<DataModel>(components.migrations)`, `m.define({ table, batchSize, migrateOne })` becomes an app internalMutation; each `lib:step` job runs batches while within budget (500 docs, up to 16 batches) with writes and cursor in one transaction; a job hitting shard limits rolls back and retries at 1 batch per job, then halves batch size); `ember migrations run\|status\|cancel` via `/api/_ember/run` (no new endpoint); planner allows optional → required (same storage layout) when zero documents are missing the field and rejects with the count otherwise (contracts.md "Data migrations"). |
| L11 ✅ | **`workpool` component:** bounded parallelism per pool, retries, and `onComplete` in the same transaction, built on the scheduler and leases (§8). | Spend control for external APIs. **How it landed:** `@freecorps/ember-workpool` (one install = one pool; `new Workpool(components.x, { maxParallelism, retry })`), **per-shard** cap (tables in caller's shard) and global cap with `shard: "global:main"` called from actions (`ctx.onShard`) + `key` for deduplication; each item is a job (`lib:run` under 15-min lease, at-least-once; mutations exactly-once), `onComplete` in the result transaction, backoff with jitter, reactive `status` with queue position, `cancel`/`cancelAll`, and a `lib:tick` reclaiming slots from vanished jobs (contracts.md "Components" → `workpool`). |
| L12 ✅ | **`agent` component:** threads, messages, streaming deltas (rowdiff), tool calls, built on actions. | Also serves freecorps/mail. **How it landed:** `@freecorps/ember-agent` (+ `/react`). `sendMessage` writes the prompt and schedules the app action (`assistant.action()`) in the same transaction. In-progress text lives in `deltas` rows (~234 B per patch in workerd, constant) and the message updates once per step. Validated tools, `maxSteps`, abort and retry fenced by `runId`, `onUsage` in the step transaction. Workers AI (`EMBER_AI`, AI Gateway) and AI SDK v1–v3 without taking a dependency (contracts.md "Agent"). |
| L14 ✅ | **External auth during transition:** `remoteAuth({ sessionLookup })` checking session liveness by `sid` against the origin (an origin app endpoint authenticated by shared secret reporting whether the session is live). Without it, the verifier rejects all `sensitive` checks (`lookupBySessionId: false` in `remoteAuth`, fail-closed in `verify.ts`), so `sensitive` functions cannot run on shards. Dashboard during this phase: users, sessions, revocation, and key rotation stay on the origin (`no_local_auth`); `ember dev` and the dashboard display this. | Required before cutting over any organization that uses `sensitive` functions. **How it landed:** `remoteAuth({ sessionLookup: { url, secretEnv } \| (claims) => … })`, HMAC-signed POST `{ sid, sub }` (`x-ember-signature: t=…,v1=…`, 5-min tolerance), fail-closed on timeout (2 s) and error, no positive caching by default; origin-side helper in `@freecorps/ember-auth/session-lookup` (WebCrypto only); `ember.json` `auth.sessionLookup` + `ember env set SESSION_LOOKUP_SECRET`; `POST /api/_ember/auth/revoke-sockets` (level 7) for the origin's session-end hook; a session token is exchanged for a JWT at the origin's `/token`, so it has the same claims (#651); `no_local_auth` and the dashboard show where auth lives (contracts.md "Auth"). |
| L13 ✅ | **Heavy Node actions:** spike of typical `"use node"` libraries (spreadsheets, PDF, zip, crypto, HTTP SDKs) in workerd with `nodejs_compat`, bundled the same way `ember deploy` bundles. | **How it landed** (`docs/spikes/node-actions/RESULTS.md`, `libraries.json`): the Worker bundler now resolves like wrangler (`browser` platform, unprefixed builtins and `require()` calls rewrite to `node:`), and npm's `readable-stream` maps to `node:stream` (exceljs's streaming writer depends on it); previously jszip and exceljs streaming failed to build and `@aws-sdk/client-s3` threw on construction ✅. Working: `node:crypto`/`stream`/`zlib`/`buffer`/`fs` (`/tmp`), stripe, openai, anthropic, and S3 ✅; unavailable: `child_process`, `worker_threads`, `eval`/`new Function` ✅. The real limit is memory (128 MB per isolate, shared across requests 📄): in-memory XLSX holds ~25–45k rows × 20 cols on read and only ~10–25k on write (exceljs aborts at 15k, SheetJS at 30k), PDF ~2k generated pages ✅; streaming CSV (papaparse over the R2 body, batched into `runMutation`) processes 1M rows in 4 s at +45 MB ✅. Streaming XLSX fits if worksheets are moved to the end of the zip first (exceljs's reader only streams without spooling once shared strings have been read; spooling hits `/tmp`, whose append is quadratic in workerd): 200k rows in 3.9 s, recipe in RESULTS ✅. Since #237, `@freecorps/ember-xlsx` reads them without that (design/xlsx.md). Remaining: a remote test to check whether `ArrayBuffer` counts toward the limit (🌐) and the check in `ember migrate convex` (L9) reading `libraries.json`. |

### L13: container actions (future, not implemented)

The spike (above) showed what does not fit in an isolate: very large XLSX files (above the limits of `@freecorps/ember-xlsx`, design/xlsx.md: 250k rows a sheet and 64 MiB of shared strings by default), native binaries or subprocesses (LibreOffice for document conversion, ImageMagick, ffmpeg, Python), and multi-minute CPU workloads. For that class, the future API is `action({ runtime: "container", instance: "standard-1", handler })` on Cloudflare Containers 📄. Design:

- **Code and image.** Actions with `runtime: "container"` leave the Worker bundle and go into a dedicated Node bundle (same esbuild used for codegen evaluation, `platform: "node"`), served by a minimal HTTP runner from `@freecorps/ember-runtime` in a published base image (`node:24-slim` + runner). Apps can customize the `Dockerfile` (`ember/container/Dockerfile`, `FROM` the base) to install binaries. `ember deploy` builds and pushes the image and declares the container class: an `EmberContainer` DO (D4: fixed class, added once in the script migration) with `max_instances` and `instance_type` from `ember.json` (`containers: { instance, maxInstances, sleepAfter }`). Needs Cloudflare's image/registry API without wrangler (D5); if unavailable, deploy invokes wrangler only for that step.
- **Invocation.** In the Worker, the action becomes a stub: validates args (validators stay in the Worker), selects an instance (`getByName` by pool name or shard to reuse warm instances), and `fetch`es the runner port with `{ fn, args, identity, shard, callId }`. Inside the container, `ctx.runQuery/runMutation/scheduler/storage` are an HTTP client calling back to the Worker (`/api/_ember/container/*`), not direct DO access: D6 holds (the container does I/O and CPU only).
- **Auth.** Per call, the Worker signs a short-lived token (same EdDSA JWT as `ctx.auth`, with `aud: "ember-container"`, `callId`, identity, and shard; TTL = timeout) that the runner sends on callbacks; the Worker only accepts `ctx.run*` under that token for the original call's shard and identity. The container does not inherit Worker secrets by default: `env` explicitly lists which ones are passed (`containers.env`).
- **Return and timeout.** JSON response validated against `returns` in the Worker; `defineErrors` errors pass through as today. Short calls (up to a few minutes) hold the `fetch`; long ones should be scheduled (`ctx.scheduler.runAfter(0, internal.x.y)`), run as an action-queue job, and write results via mutation (the client tracks progress via a reactive query). Per-function timeout (`timeoutMs`, default 10 min) aborts the call and sends SIGTERM to the runner; the platform grants 15 min between SIGTERM and SIGKILL 📄.
- **Cost (public pricing, Workers Paid) 📄.** Billed per 10 ms while the container runs: memory $0.0000025 per GiB·s (25 GiB·h/month included), CPU $0.000020 per active vCPU·s (375 vCPU·min/month included), disk $0.00000007 per GB·s (200 GB·h included), plus the front-end DO and egress ($0.025/GB in North America and Europe, 1 TB included). Example: a 60 s import on `standard-1` (½ vCPU, 4 GiB) ≈ 4 × 60 × $0.0000025 + 0.5 × 60 × $0.00002 ≈ $0.0012 outside free allowance. 1–3 s cold start 📄: set `sleepAfter` to a few minutes for batch workloads.
- **Local.** `ember dev` runs the runner as a local Node process (no Docker) with the same callbacks; Docker is only needed if the app customized the `Dockerfile`.

### Order

1. **L1, L2** (shape the design, independent of each other).
2. **Replication primitive + L3**, then **L5**.
3. **L6, L7, L8** (small) and **L4** (unblocks staging with nightly imports).
4. **L9, L10, L11**.
5. **L14** before cutting over the first organization using `sensitive` functions.
6. **L13** (spike ✅; containers remain future work) and **L12**.

### The cutover (app side)

1. Auth stays on Convex until the end: Ember's auth hook is pluggable (`EmberAuthHook.verify`), so shards accept Convex's Better Auth JWT via JWKS (`remoteAuth`), and members and organizations arrive in the shard via L3 replication. `sensitive` functions work during this phase via L14: `auth.sessionLookup` points to an HTTP endpoint on the origin app checking `sid` in its session table (`verifySessionLookupRequest` from `@freecorps/ember-auth/session-lookup`), and the origin's session-end hook calls `POST /api/_ember/auth/revoke-sockets` to disconnect sockets immediately. Session revocation and key rotation stay on the origin until step 4.
2. Parallel staging: nightly import (L4) and the ported test suite (L8) running against Ember.
3. Per-organization cutover, just as Brigade did per workspace: per-org flag, copy, verification, writes paused for a few minutes, final delta, and switch; the web client selects the backend based on the active org.
4. Auth last: expanded `importUsers`, issuer cutover, and Convex shutdown.
