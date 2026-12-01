# Chat

Real-time rooms and messages. This is the Phase 1 example app from [PLAN](../../docs/PLAN.md): the smallest chat app exercising Ember's core features, written in the same style as Convex.

## What it shows

| Feature | Where |
|---|---|
| Schema with an index, implicit `_creationTime` at the end of every index, and a full-text search index (FTS5) | [`ember/schema.ts`](ember/schema.ts) |
| Reactive queries: React re-renders whenever someone in any tab sends a message | `useQuery` in [`web/src/App.tsx`](web/src/App.tsx) |
| Paginated history: each page is a live query (`.paginate()` on the server, `usePaginatedQuery` on the client) | [`ember/messages.ts`](ember/messages.ts) |
| Optimistic send: the message appears immediately, the server version replaces it, and failures roll back | [`web/src/optimistic.ts`](web/src/optimistic.ts) |
| Full-text search within a room (`withSearchIndex`, best match first) | `messages.search` |
| Validating mutation that rejects invalid input (empty message, too long, missing room) | `messages.send` |
| Per-table trigger: each new message updates the room's `messageCount` and `lastMessageAt` in the same transaction | [`ember/triggers.ts`](ember/triggers.ts) |

There is no login: each person picks a nickname. See the [files, auth, and jobs example](../files-auth-jobs) for authentication.

## Run

```sh
bun install                       # from the repository root
cd examples/chat

bun run dev                       # terminal 1: backend (ember dev) on http://localhost:8787
bun run web                       # terminal 2: web app on http://localhost:5173
```

Open two tabs, create a room, and chat. `ember dev` runs in workerd (Miniflare) and regenerates `ember/_generated` (`api` and `server` types) on every change in `ember/`. Vite proxies `/api` and `/ws` to the backend: the Worker does not emit CORS headers, so the page talks to it on the same origin. If the backend runs on another port: `EMBER_URL=http://localhost:8798 bun run web`.

To deploy: `ember deploy --env dev --wait` (requires `CLOUDFLARE_API_TOKEN`; see the root README). The frontend (`bun run build:web` outputs `web/dist`) must be served from the same origin as the Worker or behind a proxy.

## Tests

```sh
bun run test      # ember codegen + tsc (backend and web) + vitest in workerd
```

[`test/chat.test.ts`](test/chat.test.ts) runs the real backend in workerd and connects with `EmberClient` (the same client the React hooks use): idempotent room creation, validation, page-by-page history traversal without duplicates or gaps, per-room search (case- and diacritic-insensitive), and over WebSocket: optimistic send, replacement with the server result, rollback on mutation failure, and real-time updates in another client.

## Layout

```
ember/            backend: schema.ts, rooms.ts, messages.ts, triggers.ts (+ _generated, codegen output)
web/              frontend (Vite + React): src/App.tsx, src/optimistic.ts, src/ember.ts
test/             test worker (same as what ember generates) and tests
ember.json        project name and environments
```
