# Todo

Task lists with reactive filters and offline support. Demonstrates `@freecorps/ember-offline` (IndexedDB) and the offline mutation queue.

## What it shows

| Feature | Where |
|---|---|
| Indexes: `by_list` and `by_list_done` (the "pending/completed" filter is part of the index) | [`ember/schema.ts`](ember/schema.ts) |
| Reactive filtering: each filter is its own live query and only re-runs when a row in its range changes | `todos.list` in [`ember/todos.ts`](ember/todos.ts) |
| Offline: a `StorageAdapter` (IndexedDB) persists the mutation queue, the latest result of each query, and their backing rows | [`web/src/ember.ts`](web/src/ember.ts) |
| The exact same queries run on-device over the local replica when offline (including filters that were never opened before) | `queries: { ... }` in `ember.ts` |
| Optimistic updates registered **by name**: edits made offline remain visible after reloading the page | [`web/src/optimistic.ts`](web/src/optimistic.ts) |
| Idempotent mutations by design: deleting a task that is already gone is not an error, so replaying the queue is safe | `todos.remove` |

## Run

```sh
bun install                       # from the repository root
cd examples/todo

bun run dev                       # terminal 1: backend (ember dev) on http://localhost:8787
bun run web                       # terminal 2: web app on http://localhost:5173
```

To try offline mode, check **Work offline** in the sidebar (or use DevTools → Network → Offline). Add and toggle tasks: they appear immediately, dimmed, and the counter shows `"N changes waiting"`. Uncheck it and the queue replays once per mutation (the server deduplicates by `clientId` + `mid`), and the dimmed rows settle into server-confirmed rows. Reloading the page with the backend stopped serves the lists and all filters from IndexedDB (DevTools → Application → IndexedDB → `ember-todo`).

What offline does **not** do: mutations do not run on the client, so an offline write does not modify the local replica directly — only the optimistic layers on top of it. Also, the page itself (the app shell) is not cached: loading the site while offline requires a service worker, which is outside the scope of this example.

## Tests

```sh
bun run test      # ember codegen + tsc (backend and web) + vitest in workerd
```

[`test/todo.test.ts`](test/todo.test.ts): index-backed filters and live views (completing a task moves it from "pending" to "done"; changes in another list do not re-run the query), plus an end-to-end offline scenario with `fake-indexeddb` against the real runtime: online → reload offline (list and filters served from IndexedDB) → edit offline (optimistic, queued) → reload again (queue and edits persist) → reconnect → queue replays and everything converges with the server.

## Layout

```
ember/            backend: schema.ts, lists.ts, todos.ts (+ _generated, codegen output)
web/              frontend (Vite + React): src/App.tsx, src/ember.ts (offline client), src/optimistic.ts
test/             test worker and tests
```
