---
name: ember-setup
description: "Adds Ember (@freecorps/ember-*, a realtime TypeScript backend on Cloudflare Workers and Durable Objects) to a project that does not have it yet. Use when the user asks to start an app with Ember, add a realtime backend, live queries or a database on Cloudflare to a React/Vite app, or to install the ember CLI, and there is no ember.json. Covers install, ember init, the Vite proxy, EmberProvider, a first live query, a test, ESLint, and what a first deploy does. Not for writing functions in a project that already has ember.json (skill ember), for login (ember-auth), for a Convex app (ember-migrate-convex), or for Ember.js, the web framework, which is unrelated."
---

# Set up Ember

What you build: `ember dev` serves the backend on port 8787 (no Cloudflare account, no Docker), Vite serves the page on 5173 and
forwards `/api` and `/ws` to it. Functions and schema live in `ember/`; the page imports typed references from `ember/_generated/api`.

Before you start:

- **Node 24 or later** (or Bun). `node -v`.
- **Install `@freecorps/ember-cli` before you run `npx ember`.** Without it npx downloads `ember`, the web framework's package, and runs that.
- `package.json` needs `"type": "module"`.
- A folder `convex/` in the project: stop, and use the skill `ember-migrate-convex`.

## 1. Install

No `package.json` yet: `npm init -y && npm pkg set type=module` first. An existing Vite and React app: leave out what it has.

```sh
npm install @freecorps/ember-server @freecorps/ember-runtime @freecorps/ember-client @freecorps/ember-react react react-dom
npm install -D @freecorps/ember-cli @freecorps/ember-testing typescript vite @vitejs/plugin-react vitest @types/node @types/react @types/react-dom
npx ember init . --project task-board
```

Keep all `@freecorps/ember-*` packages at the same version. `init` writes `ember.json`, `ember/schema.ts`, `ember/messages.ts`,
`ember/errors.ts`, `ember/crons.ts`, `ember/tsconfig.json`, and adds `.ember/` (local data) and `.dev.vars*` (local secrets) to
`.gitignore`. It overwrites no file in `ember/` and refuses when `ember.json` exists. Add `node_modules/` and `dist/` to
`.gitignore` yourself.

- **The user wants login:** `npx ember init . --auth` and `npm install @freecorps/ember-auth`; then the skill `ember-auth`. It also writes
  `ember/users.ts`, whose `sync` copies each user to a `profiles` table: delete both when the app has organizations, which bring `auth:user`.
- `messages.ts`, `errors.ts` and `crons.ts` are a sample. Delete them when you write the app's own: `rm ember/messages.ts ember/errors.ts ember/crons.ts`.

## 2. Backend

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    tasks: defineTable({ title: v.string(), done: v.boolean() }).index("by_done", ["done"]),
  },
});
```

```ts
// ember/tasks.ts
import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

export const listOpen = query({
  args: {},
  handler: (ctx) =>
    ctx.db
      .query("tasks")
      .withIndex("by_done", (q) => q.eq("done", false))
      .order("desc")
      .take(100),
});

export const add = mutation({
  args: { title: v.string() },
  handler: (ctx, { title }) => ctx.db.insert("tasks", { title, done: false }),
});

export const finish = mutation({
  args: { id: v.id("tasks") },
  handler: (ctx, { id }) => ctx.db.patch(id, { done: true }),
});
```

Handlers of queries and mutations are synchronous: no `async`, no `await`. This app keeps everything in one shard, `global:main`.
**An app with organizations, workspaces or rooms gives each its own shard. Choose that now**: the skill `ember` says how.

## 3. Page

```ts
// vite.config.ts
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const backend = process.env.EMBER_URL ?? "http://localhost:8787";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": backend,
      "/ws": { target: backend, ws: true },
    },
  },
});
```

In an existing app, add only `server.proxy`. Both entries are needed: `/ws` carries the live queries. The Worker sends no CORS
headers, so a page that calls `localhost:8787` directly fails.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <title>Tasks</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

```tsx
// src/main.tsx
import { EmberClient } from "@freecorps/ember-client";
import { EmberProvider } from "@freecorps/ember-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

const client = new EmberClient({ url: window.location.origin, defaultShard: "global:main" });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <EmberProvider client={client}>
      <App />
    </EmberProvider>
  </StrictMode>,
);
```

```tsx
// src/App.tsx
import { useMutation, useQuery } from "@freecorps/ember-react";
import { useState } from "react";
import { api } from "../ember/_generated/api";

export function App() {
  const tasks = useQuery(api.tasks.listOpen);
  const add = useMutation(api.tasks.add);
  const finish = useMutation(api.tasks.finish);
  const [title, setTitle] = useState("");

  return (
    <main>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add({ title }).then(() => setTitle(""), (err: Error) => alert(err.message));
        }}
      >
        <input value={title} onChange={(e) => setTitle(e.target.value)} required />
        <button>Add</button>
      </form>
      {tasks === undefined ? <p>Loading</p> : null}
      <ul>
        {tasks?.map((task) => (
          <li key={task._id}>
            {task.title} <button onClick={() => void finish({ id: task._id })}>Done</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

`useQuery` is `undefined` while it loads, then follows the data. There is nothing to refetch or invalidate after a mutation.

One `tsconfig.json` for the page, the functions and the tests:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "noUncheckedIndexedAccess": true,
    "lib": ["ES2023", "ESNext.Disposable", "DOM", "DOM.Iterable"],
    "types": ["vite/client", "node"]
  },
  "include": ["ember", "src", "test", "vite.config.ts"]
}
```

## 4. Scripts and a test

```sh
npm pkg set scripts.dev:ember="ember dev" scripts.dev="vite" scripts.typecheck="ember codegen && tsc" scripts.test="ember codegen && vitest run"
```

`ember codegen` writes `ember/_generated/`; `ember dev` does it on each save. Commit it or not: the scripts
above write it again either way. If you leave it out, add `ember/_generated/` to `.gitignore`, and a fresh clone runs codegen before `tsc`.

```ts
// test/tasks.test.ts
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import schema from "../ember/schema";
import * as tasks from "../ember/tasks";

test("a finished task leaves the list", async () => {
  using t = emberTest({ schema, modules: { tasks } });
  const id = await t.mutation(api.tasks.add, { title: "Water the plants" });
  expect(await t.query(api.tasks.listOpen)).toHaveLength(1);
  await t.mutation(api.tasks.finish, { id });
  expect(await t.query(api.tasks.listOpen)).toEqual([]);
});
```

It runs the real engine in Node: no server has to be up.

## 5. Check that it works

1. `npm run typecheck`: prints `codegen: 3 functions, 1 tables → <path> (<n> ms)`, and nothing after it.
2. `npm test`: 1 passed.
3. `npm run dev:ember` in the background. Ready at `ember dev: http://127.0.0.1:8787/`. It keeps running; one per project.
4. `npx ember run tasks:add '{"title":"Water the plants"}'` answers `"ok": true`, and `npx ember run tasks:listOpen` shows the task.
5. `npm run dev`, open `http://localhost:5173` twice: a task added in one page appears in the other.

| What you see | Cause and fix |
|---|---|
| ``The `ember` node module is a placeholder`` or `Run ember init --help for a list of supported options` | npx ran the framework's CLI: install `@freecorps/ember-cli` in this folder |
| `ember.json already exists in <folder> (use --force)` | Ember is set up here. Do not use `--force`: it overwrites the files in `ember/` |
| `Cannot find module '../ember/_generated/api'` | run `npx ember codegen` |
| The page stays at "Loading" | `ember dev` is not running, or `/ws` is missing in the Vite proxy |
| `tsc` complains about `Symbol.dispose` or `using` | `ESNext.Disposable` is missing in `lib` |

Read `ember/_generated/ai/guidelines.md` next: the rules, and this app's own tables and functions. For its rules to reach an
agent in each session, name that file in the project's `AGENTS.md` or `CLAUDE.md`.

## Other clients

| Client | What to do |
|---|---|
| TanStack Query | `@freecorps/ember-react-query`, over the same `EmberClient`; its README has the setup |
| TanStack Start (server rendering) | `@freecorps/ember-react-query`, and with login `@freecorps/ember-auth/react-start`: "TanStack Start" in the README of `@freecorps/ember-auth` |
| Expo, React Native | `@freecorps/ember-react-native` instead of `ember-react`; no Vite and no proxy, so `url` is Ember's own address. `ember dev` listens on 127.0.0.1: a real phone needs a tunnel or a deployed backend |
| Next.js | no package and no guide. `@freecorps/ember-react` in client components works as in any React app; `preloadQuery` and `usePreloadedQuery` pass a value from the server |
| Vue, Svelte, plain JS | no hooks; `client.subscribe(api.tasks.listOpen, {}, undefined, (snapshot) => { })` of `@freecorps/ember-client` |

## ESLint (optional)

`npm install -D eslint@9 @freecorps/eslint-plugin-ember @typescript-eslint/parser`. The parser needs TypeScript below 6.1: with a
later one npm refuses to install it. Then leave ESLint out; `tsc` already refuses async handlers and wrong references.

```js
// eslint.config.js
import ember from "@freecorps/eslint-plugin-ember";
import parser from "@typescript-eslint/parser";

export default [
  { files: ["ember/**/*.ts", "src/**/*.{ts,tsx}"], ignores: ["ember/_generated/**"], languageOptions: { parser }, ...ember.configs.recommended },
];
```

## First deploy: ask the user first

Nothing above needs an account. `npx ember deploy --env prod` writes to the user's Cloudflare account, and what it runs there is
billed by Cloudflare. Show `npx ember deploy --env prod --dry-run`, which uploads nothing, and ask before the real one.

- **It needs** the account's id (`"account"` in `ember.json` or `CLOUDFLARE_ACCOUNT_ID`), and `CLOUDFLARE_API_TOKEN` or `npx wrangler login` (install `wrangler`).
- **It creates** the Worker `ember-<project>-prod` with its Durable Objects, on a public `workers.dev` address, a cron trigger if
  there are crons, and a small D1 database `ember-registry` for the account. `"resources": { "files": true }` in `ember.json` adds an R2 bucket and a queue.
- **Email and password login needs the Workers Paid plan**: hashing a password takes more CPU time than the free plan gives.
- **The project's name is part of the Worker's name.** Renaming `project` in `ember.json` later deploys a new, empty backend.
- **It does not host the page.** Deploy that where you like, and let that host pass `/api` and `/ws` on to the Worker, as Vite does here.
  Without login the page may instead use the Worker's address as `url`, with its own origin in `defineApp({ origins: ["https://app.example.com"] })` in `ember/ember.config.ts`.
- `npx ember destroy --env prod --yes` deletes the Worker with all of its data. Never run it unasked.
