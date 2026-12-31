<div align="center">

# Ember

**A Convex-style reactive backend built natively on Cloudflare Workers & SQLite Durable Objects.**

Declare `schema.ts`, write typed `query`, `mutation`, and `action` functions, and let the `ember` CLI generate end-to-end types and deploy sharded SQLite Durable Objects with real-time WebSocket sync — right into your own Cloudflare account.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)
[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6.svg)](tsconfig.base.json)
[![Status: 0.x](https://img.shields.io/badge/Status-0.x%20Early-orange.svg)](docs/PLAN.md)

**English** · [Português (Brasil)](README.pt-BR.md)

[Quick Start](#quick-start) · [Architecture](#architecture) · [Packages](#packages) · [Examples](#examples) · [Docs](#documentation) · [Contributing](#contributing)

</div>

---

## Why Ember?

- **Reactive by default** — Live WebSocket subscriptions over SQLite Durable Objects with automatic read-set tracking, incremental patches, optimistic updates, and live pagination.
- **Sharded per tenant** — Route each organization, workspace, or user to its own isolated SQLite Durable Object shard with zero connection pooling overhead, plus `.replicated()` tables for zero-RTT cross-shard reads.
- **End-to-end TypeScript DX** — `defineSchema`, `v.*` validators, typed function references, structured `defineErrors`, automatic codegen (`ember codegen`), OpenAPI 3.1 export, and `ember mcp` for coding agents.
- **Optional offline-first** — Run the exact same `query()` definitions locally on IndexedDB, OPFS SQLite-Wasm (with FTS5), `expo-sqlite`, or TinyBase, with queued mutations, server deduplication, and multi-tab coordination.
- **End-to-End Encryption (E2EE)** — Opt-in `.e2ee()` tables with PQ-hybrid HPKE (X25519 + ML-KEM-768 / X-Wing), signed keychains, Key Transparency, O(1) sharing, encrypted R2 files, and client-side encrypted full-text search.
- **Cloudflare-native** — Deploys straight to your Cloudflare account using Workers, Durable Objects (with PITR restore), R2, Queues, Better Auth, Email Service, Vectorize, AI Search, Analytics Engine, Browser Rendering, and Turnstile.
- **Batteries-included components & dashboard** — Drop-in official components (Email, AI Agents, Presence, Sentry-compatible error tracking, Feature Flags, Webhooks, Analytics, Audit Logs, Push, Expo Updates, Workpool, Workflows, Rate Limit, Migrations) and an optional self-hosted Dashboard.

---

## Quick Start

Requires **Node >= 24** (or **Bun**). Packages live under the `@freecorps` npm scope and the CLI binary is `ember`.

```sh
npx @freecorps/ember-cli init          # creates ember.json + sample app in ember/ (--auth adds Better Auth)
npm install @freecorps/ember-server @freecorps/ember-runtime @freecorps/ember-client
npm install -D @freecorps/ember-cli
npx ember dev                          # local workerd (Miniflare) + live codegen on file change
npx ember deploy --env prod            # deploy to your Cloudflare account (wrangler login or CLOUDFLARE_API_TOKEN)
```

> Install `@freecorps/ember-cli` before `npx ember`: without it npx downloads `ember`, the CLI of Ember.js, which is another project.

Add a frontend adapter as needed: `@freecorps/ember-react`, `@freecorps/ember-react-query` (TanStack Query), or `@freecorps/ember-react-native` (Expo / React Native).

### Define your schema, write functions, subscribe in React

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    rooms: defineTable({ name: v.string() }),
    messages: defineTable({
      roomId: v.id("rooms"),
      author: v.string(),
      body: v.string(),
    })
      .index("by_room", ["roomId"])
      .searchIndex("search_body", { searchField: "body", filterFields: ["roomId"] }),
  },
});
```

```ts
// ember/messages.ts
import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

export const list = query({
  args: { roomId: v.id("rooms") },
  handler: (ctx, { roomId }) =>
    ctx.db.query("messages").withIndex("by_room", (q) => q.eq("roomId", roomId)).order("desc").take(50),
});

export const send = mutation({
  args: { roomId: v.id("rooms"), author: v.string(), body: v.string() },
  handler: (ctx, args) => ctx.db.insert("messages", args),
});
```

```tsx
// web/src/Room.tsx
import { useMutation, useQuery } from "@freecorps/ember-react";
import { api } from "../../ember/_generated/api";
import type { Id } from "../../ember/_generated/dataModel";

export function Room({ roomId }: { roomId: Id<"rooms"> }) {
  const messages = useQuery(api.messages.list, { roomId });
  const send = useMutation(api.messages.send);
  // Automatically re-renders when any client inserts a message in this room
  if (messages === undefined) return <p>Loading…</p>;
  return (
    <>
      <ul>
        {messages.map((m) => (
          <li key={m._id}>
            <b>{m.author}</b>: {m.body}
          </li>
        ))}
      </ul>
      <button onClick={() => send({ roomId, author: "me", body: "hi" })}>Send</button>
    </>
  );
}
```

### Teach your coding agent

Claude Code, Codex, Cursor and other agents learn Ember from the skills in [`skills/`](skills): how it differs from Convex, which shard to choose, what each error means, and samples that Ember's CI compiles and runs.

```sh
npx skills add freecorps/ember         # choose the skills and the agents; writes only to this project
npx skills update                      # later: the text of the newest Ember
```

`ember codegen` adds what they cannot know: `ember/_generated/ai/guidelines.md` lists your app's own tables, functions and errors.

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Clients"]
    Web["Web / React / TanStack Query"]
    Mobile["Expo / React Native"]
    Local["Optional: Offline Storage & E2EE Plugin"]
  end

  subgraph Edge["Cloudflare Worker"]
    Router["HTTP / WebSocket Router<br/>JWT Verification · Actions"]
  end

  subgraph DOs["Durable Objects (SQLite)"]
    Shard1["Shard DO (org:a)<br/>SQLite · FTS5 · Read-sets<br/>Scheduler · Ephemeral Channels"]
    Shard2["Shard DO (org:b)<br/>Isolated SQLite + Replicas"]
    AuthDO["Auth DO<br/>Better Auth"]
    SysDO["System DO<br/>Crons · Shard Catalog"]
  end

  subgraph CF["Cloudflare Platform"]
    R2["R2 Files"]
    Queues["Queues"]
    AI["Vectorize / AI Search"]
    Email["Email Service"]
    AE["Analytics Engine"]
  end

  Clients <-->|"WebSocket (live patches) / HTTP"| Router
  Router <--> Shard1
  Router <--> Shard2
  Router <--> AuthDO
  Router <--> SysDO
  Router --> R2
  Router --> Queues
  Router --> AI
  Router --> Email
  Router --> AE
```

---

## Packages

### Core

| Package | Description |
|---|---|
| [`@freecorps/ember-cli`](packages/cli) | `ember` CLI: `init`, `dev` (`--remote`, `--dashboard`), `codegen`, `types`, `openapi`, `mcp`, `deploy`, `env`, `logs`, `domains`, `metrics`, `restore`, `export`, `import`, `migrate`, `e2ee`, `dashboard` |
| [`@freecorps/ember-server`](packages/server) | `defineSchema`, `defineTable`, `defineShard`, `defineComponent`, `defineTriggers`, `defineTxnState`, `mergeStreams`, `query`/`mutation`/`action` builders, SQL compiler, schema planner |
| [`@freecorps/ember-runtime`](packages/runtime) | Worker + Durable Objects (`Shard`, `Auth`, `System`): transactions, group commit, WebSocket protocol, scheduler, files, cross-shard replication |
| [`@freecorps/ember-values`](packages/values) | `v.*` validators, `Shape`, JSON Schema, order-preserving index key encoding |
| [`@freecorps/ember-auth`](packages/auth) | First-party Better Auth running in a dedicated `Auth` Durable Object, with org/member replication to shards, transactional writes from mutations (`ctx.authCommands`) and session events |

### Client, UI & Mobile

| Package | Description |
|---|---|
| [`@freecorps/ember-client`](packages/client) | Sync client: WebSocket protocol, optimistic updates, offline queue, multi-tab sync, ephemeral channels, and client plugins |
| [`@freecorps/ember-react`](packages/react) | React hooks: `EmberProvider`, `useQuery`, `useQueries`, `useMutation`, `useAction`, `usePaginatedQuery` |
| [`@freecorps/ember-react-query`](packages/react-query) | `emberQuery()` adapter for TanStack Query |
| [`@freecorps/ember-convex-compat`](packages/convex-compat) | Convex's client names (`convex/react`, `convex/browser`, `@convex-dev/react-query`, `@convex-dev/better-auth`) over Ember, for apps on their way from Convex |
| [`@freecorps/ember-offline`](packages/offline) | Offline-first storage adapters (IndexedDB, OPFS SQLite-Wasm with FTS5, `expo-sqlite`, TinyBase), local query engine, and multi-tab coordination |
| [`@freecorps/ember-react-native`](packages/react-native) | Expo / React Native integration: AppState + NetInfo connectivity, AsyncStorage queue, SecureStore auth, push registration |
| [`@freecorps/ember-expo-push`](packages/expo-push) | Device side of encrypted push notifications: Expo config plugin (iOS Notification Service Extension), device keys, Android decrypt task |
| [`@freecorps/ember-expo-updates`](packages/expo-updates) | Self-hosted EAS Update component (Expo Updates Protocol v1, edge-cached manifests, rollouts) + `ember expo` CLI |

### End-to-End Encryption

| Package | Description |
|---|---|
| [`@freecorps/ember-e2ee`](packages/e2ee) | Full E2EE stack: AES-256-GCM & PQ-hybrid HPKE (X25519 + ML-KEM-768 / X-Wing), user & org sigchains, Key Transparency, custody/vault/recovery/pairing, client plugin, encrypted offline/search/blind-indexes, data migrations, and `EMBERF2` encrypted R2 files |

### Official Components

| Package | Description |
|---|---|
| [`@freecorps/ember-email`](packages/email) | Transactional & inbound email via Cloudflare Email Service + Email Routing: templates, suppressions, threads, attachments, DNS setup (`/cloudflare`), and zero-access inbound (`/e2ee`) |
| [`@freecorps/ember-agent`](packages/agent) | AI agent component: threads, streamed deltas over WebSocket, tool calls, usage tracking, React hooks (`/react`), zero-access history (`/e2ee`), and the names and types of `@convex-dev/agent` (`/convex`) |
| [`@freecorps/ember-presence`](packages/presence) | Real-time presence, typing indicators, and cursors over ephemeral shard channels (0 DB writes) + encrypted rooms (`/e2ee`) |
| [`@freecorps/ember-push`](packages/push) | Push delivery from actions: Expo Push, direct APNs (HTTP/2) & FCM v1, device registry, and end-to-end encrypted envelopes (`/sender`) |
| [`@freecorps/ember-sentry`](packages/sentry) | Sentry Envelope API-compatible error tracking (official SDKs work as-is): 0 DO rows at ingest, Queue batching, pure-JS sourcemap symbolication, R2 archives, alerts, E2EE scrubbing |
| [`@freecorps/ember-analytics`](packages/analytics) | Product analytics on Workers Analytics Engine (0 DO writes): `/track` ingest, funnels & retention SQL queries, R2 archive, mini client SDK |
| [`@freecorps/ember-audit`](packages/audit) | Transactional audit log via `defineTriggers` with field-level diffs, redaction, E2EE redactors, and daily R2 archival |
| [`@freecorps/ember-flags`](packages/flags) | Feature flags & remote config in a `.replicated()` table evaluated locally in every shard (0 RTT), plus `/eval` and `/react` |
| [`@freecorps/ember-webhooks`](packages/webhooks) | Outbound webhooks (Standard Webhooks HMAC, key rotation, backoff retries, circuit breaker, DLQ, replay) + receiver verification (`/verify`) |
| [`@freecorps/ember-xlsx`](packages/xlsx) | Reads an XLSX in an action, in batches of rows: limits checked before the first one, dates as text, memory that does not grow with the rows |
| [`@freecorps/ember-workpool`](packages/workpool) | Bounded-concurrency job pools for actions & mutations with backoff retries, transactional `onComplete`, reactive status, and the names and types of `@convex-dev/workpool` (`/convex`) |
| [`@freecorps/ember-workflows`](packages/workflows) | Durable multi-step workflows running on the shard scheduler |
| [`@freecorps/ember-rate-limit`](packages/rate-limit) | Transactional token-bucket and fixed-window rate limiting inside mutations, and the names and types of `@convex-dev/rate-limiter` (`/convex`) |
| [`@freecorps/ember-migrations`](packages/migrations) | Batched, resumable data migrations across shards with dry-run, cursor tracking, reactive status, `ember migrations` CLI, and the names and types of `@convex-dev/migrations` (`/convex`) |

### Tooling, Testing & Dashboard

| Package / App | Description |
|---|---|
| [`@freecorps/ember-testing`](packages/testing) | Typed Node test harness over the real engine (`node:sqlite`): `emberTest`, identities, scheduled jobs, `expectError` |
| [`@freecorps/eslint-plugin-ember`](packages/eslint-plugin) | ESLint rules enforcing typed refs, synchronous queries/mutations, args validators, and handled mutation promises |
| [`@freecorps/ember-dashboard-sdk`](packages/dashboard-sdk) | Zero-dependency SDK for sandboxed `embed` panels inside the Ember Dashboard |
| [`apps/dashboard`](apps/dashboard) | Self-hosted Ember Dashboard (Worker API + React SPA): data browser (with E2EE badges), functions, logs, shards, component screens |

> Looking for a full production app built on Ember? Check out [freecorps/mail](https://github.com/freecorps/mail) — a full email service (Resend-style HTTP API, inbox, and mobile app) powered by Ember and `@freecorps/ember-email`.

---

## Examples

Each example contains a complete `ember/` backend, a Vite + React frontend in `web/` (`src/` in `tanstack-start`; none in `email-lite`, `convex-parity` and `webhooks`), and integration tests run by `bun run check`.

| Example | Highlights |
|---|---|
| [`examples/chat`](examples/chat) | Real-time rooms & messages, `useQuery`, optimistic updates, live pagination, FTS5 search, transactional triggers |
| [`examples/todo`](examples/todo) | Composite indexes, reactive filtering, offline-first IndexedDB storage, local queries, and offline mutation queue |
| [`examples/files-auth-jobs`](examples/files-auth-jobs) | Better Auth sign-in & orgs, presigned R2 uploads (`v.file()`), scheduled background jobs, due indexes (`.due()`), and crons |
| [`examples/e2ee`](examples/e2ee) | End-to-end encrypted org: sigchains, vault unlock/lock, `.e2ee()` docs, `EMBERF2` R2 files, O(1) sharing, zero-access email, hybrid encrypted search, device pairing |
| [`examples/tanstack-start`](examples/tanstack-start) | TanStack Start with Better Auth: a page rendered on the server as its visitor, live in the browser without a second download |
| [`examples/email-lite`](examples/email-lite) | Minimal app demonstrating `@freecorps/ember-email` |
| [`examples/convex-parity`](examples/convex-parity) | What a Convex app ports to as is: the typed module-level `env`, a conditional cron, and code that walks the schema to erase a tenant |
| [`examples/webhooks`](examples/webhooks) | A provider's webhook that names no tenant: a global index and `ctx.directory.lookup` lead it to the organization's shard, which checks it |
| [`apps/example-expo`](apps/example-expo) | Expo / React Native chat app with sign-in, offline queue, and push notifications |

---

## Feature Highlights

### Offline-first (optional)

`@freecorps/ember-offline` persists server query results and underlying rows on the device and executes your exact `query()` definitions locally (same index ranges, filters, pagination, and FTS5 search) while offline. Mutations made offline are queued, rendered via optimistic updates, and replayed with server-side deduplication once reconnected.

```ts
import { opfsStorage } from "@freecorps/ember-offline/opfs";              // browsers: SQLite-Wasm on OPFS in a Worker
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";     // browsers: IndexedDB
import { expoSqliteStorage } from "@freecorps/ember-offline/expo-sqlite";  // React Native / Expo
import { tinybaseStorage } from "@freecorps/ember-offline/tinybase";       // apps already using TinyBase
import { coordinateTabs } from "@freecorps/ember-offline";                 // one storage shared across tabs

// ember-offline.worker.ts
import { serveOpfsStorage } from "@freecorps/ember-offline/opfs-worker";
import schema from "../../ember/schema";
import { list } from "../../ember/messages";
serveOpfsStorage({ name: "chat", schema, queries: { "messages:list": list } });

// app
import { EmberClient } from "@freecorps/ember-client";
import { addMessage } from "./optimistic"; // your optimistic update for messages:send

const client = new EmberClient({
  url,
  storage: opfsStorage({ worker: new Worker(new URL("./ember-offline.worker.ts", import.meta.url), { type: "module" }) }),
  optimisticUpdates: { "messages:send": addMessage },
});
```

Queued mutations are bound to the issuing identity (JWT subject): signing out pauses the queue, signing back in as the same user replays it, and signing in as a different user drops it (`identity_changed`). Call `client.discardPending()` to clear the queue manually (e.g. on sign-out from a shared device). See [docs/design/contracts.md](docs/design/contracts.md) ("Offline").

### End-to-End Encryption (optional)

Mark tables with `.e2ee({ mode: "required" | "optional", fields, scope })` and plug `@freecorps/ember-e2ee/client` into `EmberClient({ plugins })`. Your app reads and writes normal typed objects while the client plugin handles key verification, AEAD sealing, and blind indexes — the server never sees plaintext keys or the plaintext of sealed fields. An `optional` table can also hold plaintext documents, which the server stores unencrypted; use `mode: "required"` to reject plaintext writes. File bytes are sealed separately with `uploadEncryptedFile` (`@freecorps/ember-e2ee/files`) before they reach R2, and full-text search over decrypted documents comes from `@freecorps/ember-e2ee/search` (`searchIndexer` + `memoryFtsWorker`), alongside the plugin.

See [`packages/e2ee/README.md`](packages/e2ee/README.md), [`examples/e2ee`](examples/e2ee), and [docs/design/e2ee.md](docs/design/e2ee.md).

### Coming from Convex

Ember provides **codemods** and a **data importer** to migrate existing Convex apps:

- **Code migration**: `ember migrate convex` rewrites a `convex/` directory to Ember (`schema.ts`, functions, triggers, middleware) — see [docs/migrate-from-convex.md](docs/migrate-from-convex.md).
- **Client migration**: `ember migrate convex-client` moves the clients' imports to Convex's names over Ember ([`@freecorps/ember-convex-compat`](packages/convex-compat)), and lists what it does not know. With `--native`, the names that are the same in Ember's own packages come from there.
- **Data migration**: `ember import convex` imports Convex snapshot ZIPs (including file storage) directly into Ember shards while preserving `_id`, `_creationTime`, and storage IDs.

```ts
// ember/import.config.ts
import { defineImport } from "@freecorps/ember-server";
export default defineImport({
  route: (table, doc) => (table === "organizations" ? `org:${doc._id}` : `org:${doc.organizationId}`),
  // Tables that are `.within(parent, field)` in the schema follow their parent's shard.
  skip: ["sessions"],
});
```

```sh
ember import convex snapshot.zip --dry-run
EMBER_ADMIN_TOKEN=... ember import convex snapshot.zip --env staging
ember import verify convex snapshot.zip --env staging
CONVEX_DEPLOY_KEY=... EMBER_ADMIN_TOKEN=... ember import convex --from-deployment https://x.convex.cloud --env staging --watch --allow-missing
```

An import whose documents name files that the shard does not have does the rest, says so and exits 1; `--allow-missing` accepts it (a snapshot without its files, or `--from-deployment`, which brings documents only). A later import with the files sends them.

Details on formats, delta streaming, and `ember export` / `ember import ember`: [docs/design/contracts.md](docs/design/contracts.md) ("Importing from Convex").

### Secrets & Environment Variables

Manage Worker secrets and plain vars with `ember env` (names starting with `EMBER_` are reserved by Ember):

```sh
ember env set STRIPE_KEY --env prod                     # hidden prompt (or pipe via stdin)
ember env set STRIPE_KEY --from-env STRIPE_KEY --env prod   # CI: read from environment variable
ember env list --env prod                               # list names only
ember env get STRIPE_KEY --env prod                     # check status (--reveal prints value with EMBER_ADMIN_TOKEN)
ember env rm STRIPE_KEY --env prod
ember env set PUBLIC_URL https://app.example --var --env prod   # plain var stored in ember.json
```

Secrets live on the `ember-<project>-<env>` Worker, take effect immediately, and persist across `ember deploy`. Locally, `ember dev` loads them from `.dev.vars` next to `ember.json`.

---

## Documentation

| Document | Contents |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | Architecture blueprint, design decisions (D1–D12), roadmap, and Cloudflare limits |
| [docs/design/contracts.md](docs/design/contracts.md) | Internal contracts across engine, runtime, WS protocol, auth, files, offline, components, and E2EE |
| [docs/design/dx.md](docs/design/dx.md) | TypeScript DX, validators, middleware, error handling, codegen, and OpenAPI |
| [docs/design/e2ee.md](docs/design/e2ee.md) | End-to-End Encryption threat model, cryptography, sigchains, Key Transparency, and migrations |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | Measured performance benchmarks and improvements |
| [docs/migrate-from-convex.md](docs/migrate-from-convex.md) | Guide for `ember migrate convex` |
| [docs/upgrade-0.14.md](docs/upgrade-0.14.md) | What to look for in an app, and in its environment, on the way from 0.13.5 to 0.14 |
| [docs/RELEASING.md](docs/RELEASING.md) | Packaging, export conditions, and npm release process |
| [docs/spikes/](docs/spikes) | Prototype evidence, Cloudflare production benchmarks, and E2EE overhead measurements |

---

## Development

Ember is a Bun workspace monorepo. Everything runs directly from TypeScript sources via the `@freecorps/ember-source` export condition — no build step is required for tests, typechecking, or `ember dev` inside the repo (see [AGENTS.md](AGENTS.md)).

```sh
bun install
bun run check          # typecheck + lint:any + knip + scripts tests + all package & example tests
bun run check:changed  # run checks only for changed workspaces
bun run build          # compile dist/ for every package (what npm receives)
bun run verify:pack    # pack tarballs, install in a temp project, run CLI & typecheck a sample app
```

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request.

> **Language policy:** All GitHub issues, pull requests, commit messages, technical documentation, and code comments must be written in **English**. Localized versions of the top-level README (like [README.pt-BR.md](README.pt-BR.md)) are welcome as companion files.

---

## License

[MIT](LICENSE)
