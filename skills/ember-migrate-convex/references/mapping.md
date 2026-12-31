# Convex to Ember, name by name

"Codemod" says who changes it: **yes** (`ember migrate convex` does), **item** (it leaves an item in the report), **no**
(look for it yourself).

## Functions and `ctx`

| Convex | Ember | Codemod |
|---|---|---|
| `import ... from "convex/server"`, `"convex/values"` | `@freecorps/ember-server` | yes |
| `components`, type `DataModel` from `_generated/api`, `_generated/dataModel` | from `./_generated/server` | yes |
| `async` handler of a query or a mutation, `await ctx.db.get(id)` | a plain function; `ctx.db.*`, `ctx.runQuery`, `ctx.runMutation`, `ctx.scheduler.*`, `ctx.auth.*`, `ctx.storage.getUrl` give the value | yes, or item `async-handler` |
| `await Promise.all(ids.map((id) => ctx.db.get(id)))` | `ids.map((id) => ctx.db.get(id))` | yes |
| `for await (const row of query)` | `for (const row of query.collect())`: reads all rows first, a `break` saves nothing. Use `.take(n)` | yes |
| `ctx.db.system.get(id)` of a file | `ctx.storage.getMetadata(id)` | yes |
| `ctx.db.system.query("_scheduled_functions")` | `ctx.scheduler.get(id)`, `ctx.scheduler.list({ limit })` | yes |
| `Date.now()`, `Math.random()` in a query or a mutation | `ctx.now`; `ctx.random()` in a mutation | no |
| `crypto.subtle.digest("SHA-256", bytes)` in a mutation | `sha256(bytes)` and `hmacSha256(key, message)` of `@freecorps/ember-server`. Other algorithms: in an action | yes |
| a helper typed `QueryCtx \| ActionCtx` | two versions: the action's stays async, and `<name>Sync` for queries and mutations | yes |
| `new Error("...")` for an expected refusal | `throw errors.X(data)` of `defineErrors`; a client cannot tell a plain error apart | no |
| `new ConvexError({ code: "NOT_FOUND" })` | `errors.NotFound({ code: "NOT_FOUND" })` in `ember/errors.ts`. Without a code: `errors.AppError(data)`, so name it | yes, item |
| `v.any()` | the same, typed `unknown`: `tsc` names each read | no |
| `v.bytes()` gives an `ArrayBuffer` | a `Uint8Array`: `tsc` names each place | no |
| `v.bigint()`, `v.record(keys, values)` | `v.int64()`, `v.record(values)` | yes |
| `customQuery`, `customMutation` of convex-helpers | `query.use(...)`, `mutation.use(...)` | yes, or item `custom-builder` |
| `Triggers` of convex-helpers | `ember/triggers.ts` with `defineTriggers`; runs for **every** write of the table | yes, item |
| other names of convex-helpers | the item says what to write | item `convex-helpers` |
| a pattern such as `/^[a-z0-9]{32}$/` for ids | Ember's ids are `<table>_` and 26 capitals and digits. Leave the check to `v.id("t")` | item `id-pattern` |

`syncValue(x)` and `syncValues(list)` in the output pass a value through, and throw `AsyncHandler` for a Promise. They
may stay, or go once you see that `x` is a value.

## Actions, scheduler, crons, HTTP, env

| Convex | Ember | Codemod |
|---|---|---|
| `"use node"` | one runtime for all actions: workerd with `nodejs_compat`, 128 MB, 30 s of CPU. `node:crypto`, `node:stream`, `node:zlib` work; `child_process`, native addons and `eval` do not. The command warns of packages that do not run there | item |
| a scheduled action runs at most once | at least once: up to 5 attempts. `action({ atMostOnce: true })`, or an idempotency key at the service | item `scheduled-actions` |
| `cronJobs()`, `{ hourUTC, minuteUTC }` | `cronJobs({ shard: "global:main" })`, `{ hour, minute }`, `dayOfWeek: 1` | yes |
| a cron that sweeps rows whose time came | `.due()` on the index, in each shard. The report has the code to write | item `due-index` |
| a cron that runs something for every tenant | a due row for each tenant. A cron sees one shard only | item `due-schedule` |
| `http.route({ path, method, handler })` | the same. The paths `/api/query`, `/api/mutation`, `/api/action`, `/api/auth/*`, `/api/storage/*`, `/ws` and `/health` are Ember's | yes |
| HTTP routes on `*.convex.site` | the same address as the app: tell the senders of webhooks | no |
| `process.env.X` in an action | works; `ctx.env.X`, declared in `defineApp({ env })`, is typed and checked. For `process.env`, `ember/tsconfig.json` needs `"types": ["node"]` | no |
| `process.env.X` in a query | only names listed in `defineApp({ publicEnv })`; read secrets in an action | item |
| `npx convex env set X y` | `ember env set X --env prod` (the value on stdin or asked); `.dev.vars` for `ember dev` | no |

## Data, files, search

| Convex | Ember | Codemod |
|---|---|---|
| `defineTable`, `.index`, `.searchIndex`, `.withIndex`, `.withSearchIndex`, `.paginate` | the same names and shapes | yes |
| `v.id("_storage")`, `Id<"_storage">` | `v.file()`, `FileId` | yes |
| `ctx.storage.generateUploadUrl()` gives a URL, and the client sends the file with `fetch` | a mutation gives a ticket; the client calls `client.files.upload(file, { mutation: api.files.generateUploadUrl })` and gets `{ storageId }` | item |
| `ctx.storage.getUrl(id)`: one URL for good | a signed URL that ends after an hour, or `{ expiresIn }` seconds (7 days at most). Who is subscribed to the query gets a new one in time (a playing `<video>` or `<audio>` restarts: keep its first URL, or a longer `expiresIn`). Do not store it | no |
| `ctx.storage.get(id)` in an action gives a `Blob` | a `StoredFile` (`size`, `contentType`, `body`, `text()`, `arrayBuffer()`, `blob()`), whose bytes are read once | yes |
| `.vectorIndex(...)`, `ctx.vectorSearch("t", "ix", { vector, filter: (q) => q.eq("lang", "pt") })` | the same names, `filter: { lang: "pt" }`. It is Cloudflare Vectorize: a new row is found after a minute or so, and it is billed | item |
| Convex's limits (32,000 documents read) | lower defaults; the command writes `limits` in `ember.config.ts` to have Convex's | yes |

## Clients

`ember migrate convex-client` moves the imports. `--native` takes from `@freecorps/ember-react` what is the same there.

| Convex | Ember's own | Through the compat package |
|---|---|---|
| `ConvexReactClient`, `ConvexProvider` | `EmberClient({ url, defaultShard: "global:main" })`, `EmberProvider` | the same names, from `/react` |
| `useQuery`, `useMutation`, `useAction`, `usePaginatedQuery` | the same names, from `@freecorps/ember-react` | the same names, from `/react` |
| `e instanceof ConvexError`, `e.data` | `isError(e, api.x.y, "Code")`, `isAppError(e)` | the same, from `/values` |
| `convexQuery(...)` of `@convex-dev/react-query` | `emberQuery(...)` of `@freecorps/ember-react-query` | `/react-query` |
| `ConvexClient` of `convex/browser` | `EmberClient` of `@freecorps/ember-client` | not there |
| `VITE_CONVEX_URL` | the address of the Ember app; under Vite, the page's own origin with a proxy for `/api` and `/ws` | the same |

A result of Ember's own hooks is shared and read-only: `[...rows].sort()`, not `rows.sort()`.
