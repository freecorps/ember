# TanStack Start

Notes of signed-in users, rendered on the server as whoever opens the page and live from then on. Better Auth runs in Ember's `Auth` Durable Object, and the browser only talks to the web app for it.

## What it shows

| Feature | Where |
|---|---|
| The visitor's token on the server, and the web app's own `/api/auth/*` | [`src/lib/auth-server.ts`](src/lib/auth-server.ts), [`src/routes/api/auth/$.ts`](src/routes/api/auth/$.ts) |
| A page with a token is never stored by a cache | [`src/start.ts`](src/start.ts) |
| The root route: the token for the loaders on the server, and for the browser's client | [`src/routes/__root.tsx`](src/routes/__root.tsx) |
| A loader's query, live in the component without a second download | [`src/routes/notes.tsx`](src/routes/notes.tsx) |
| Each user's data in a shard of their own, by a claim of the token | [`ember/auth.config.ts`](ember/auth.config.ts), [`ember/notes.ts`](ember/notes.ts) |

[`test/start.test.ts`](test/start.test.ts) runs the built app against Ember's Worker on Miniflare: many visitors at once, routes that ask for a shared cache, and the page in Chromium with everything it requests.

[`test/convex.test.ts`](test/convex.test.ts) does it with an app written for Convex: the client of the public example of `@convex-dev/better-auth` ([`test/convex`](test/convex)), after `ember migrate convex-client`.

## Run

```sh
bun install                       # from the repository root
cd examples/tanstack-start

bun run dev                       # terminal 1: Ember on http://localhost:8787
bun run web                       # terminal 2: the web app on http://localhost:3000
```

## Deploy

1. In `ember.json`, set the web app's address: `"auth": { "url": "https://notes.example.com" }`. Set it as `WEB_URL` for `ember/auth.config.ts` too (`ember env set WEB_URL https://notes.example.com --var --env prod`).
2. `bun run deploy`, and build the web app with `VITE_EMBER_URL` set to the address of Ember's Worker.
3. If the web app is a Worker too, bind Ember's to it as a service and pass it as `fetch` in `src/lib/auth-server.ts`. What that changes is in the [README of `@freecorps/ember-auth`](../../packages/auth/README.md#tanstack-start).
