---
name: ember-migrate-convex
description: "Ports an app from Convex to Ember (freecorps/ember, a Convex-like backend on Cloudflare Workers and Durable Objects). Use when the user says migrate, port, move or switch from Convex to Ember, or asks what a Convex API, component or `@convex-dev/*` package becomes there; when a project has a `convex/` folder, `convex.json`, `convex/_generated` or imports of `convex/server`, `convex/values`, `convex/react`, and Ember is to replace it; when `ember migrate convex`, `ember migrate convex-client` or `ember import convex` is run, or their report (`async-handler`, `module-state`, `scheduled-actions`, `due-index`) has to be worked through; for `syncValue`, `AsyncHandler` and `@freecorps/ember-convex-compat` in ported code; and to import a Convex snapshot ZIP. Do not use it for an app that stays on Convex, nor for new features of an app that already runs on Ember (skill `ember`), nor for `ember migrations run`, which changes data inside Ember."
---

# From Convex to Ember

Ember has Convex's API with one difference that touches nearly every line: **queries and mutations are synchronous**.
`ctx.db.get(id)` gives the document, not a Promise. A codemod does that change, and lists what it could not decide.
**Run it before you write anything by hand.** It proves what may lose its `await`; a search and replace of `await` does
not, and an access check that lost its `await` in front of a Promise lets everyone in.

Your work is the report's list, not the conversion.

## The order

Work on a branch. Leave `convex/`, `convex/_generated` and `node_modules` where they are until the end: with their types
the codemod converts more. Do not run `npx convex dev` or `npx convex deploy` from this branch: they push it.

**1. Install.** `npm i @freecorps/ember-server @freecorps/ember-runtime @freecorps/ember-client @freecorps/ember-react
@freecorps/ember-convex-compat` and `npm i -D @freecorps/ember-cli @freecorps/ember-testing vitest`.

**2. Convert, fix the Convex source, convert again.**

```sh
npx ember migrate convex --report migration.md
```
```text
migrate convex: 16 functions made synchronous, 2 stay async; 6 manual and 6 review items (7 root causes) → migration.md (11 files in ember/)
```

Read "Root causes" and "Needs a decision" in `migration.md`. For each `async-handler`, `module-state`, `unread-handler`
and `mixed-ctx`, change the code **in `convex/`** as the item says, and run it again with `--force`. One small fix there
often lets the codemod convert several functions, with their checks; a function that you convert by hand in `ember/` has none.
Repeat until it says `0 stay async`. **`--force` writes over `ember/`**, so edit there only when this step is over, and commit first.

**3. Make it a project.** `npx ember init . --project <name>` writes `ember.json`, `ember/tsconfig.json` and lines in `.gitignore`,
and keeps the files that are there. The name becomes part of the Worker's name, so it is hard to change after a deploy. It adds a sample `ember/messages.ts`: delete it, unless the app had one. For an app
with files, add `"resources": { "files": true }` to `ember.json`.

**4. Settle what is left** in `ember/`: the other items (table below), the packages that they name, `ember/auth.config.ts`.

**5. Check the server.**

```sh
npx ember codegen
npx tsc --noEmit -p ember
```
Good is `codegen: 26 functions, 6 tables → ...` with no `warning:` line, and no output of `tsc`.

**6. Convert the clients**, with everything committed: `npx ember migrate convex-client --native --report client.md`. Then
`npx tsc --noEmit` for the web app. The provider, `usePaginatedQuery` and `ConvexError` stay on the compat package, which works; to
leave it too, the skills `ember` (`references/react.md`) and `ember-auth` have the files to write. Give the client the address of the Ember app in the place of `VITE_CONVEX_URL`.

**7. Run it.** `npx vitest run` (a `convex-test` suite was converted too), `npx ember dev`, and
`npx ember run clubs:mine '{}'` for a function against it.

**8. Data.** [references/data-import.md](references/data-import.md): dry run, import into the local runtime, verify.

**9. Tell the user what is decided and what is theirs**, then remove `convex/` and the `convex` packages only when they say so.

## Ask the user first

Everything above is local. These are not, and some cannot be undone:

| Command | What it does |
|---|---|
| `npx convex export --prod` | downloads their production data to this machine |
| `ember deploy` | puts a Worker and its resources in their Cloudflare account, which is billed |
| `ember import convex ... --env prod` | writes to the deployed app and closes its open connections |
| the same with `--fresh` | sends every document again, over what the app changed since |
| `ember env set` | changes the deployed app at once |
| stopping, emptying or deleting the Convex deployment | never yours to do. It is the way back |

## The items of the report

| Item | What to do |
|---|---|
| `async-handler`: awaits I/O (`fetch`, a timer, a package) | split it: the mutation writes, then `ctx.scheduler.runAfter(0, internal.x.y, args)` starts an action, which writes its result with `ctx.runMutation` |
| `async-handler`: `await import("./x")`, an async helper with no I/O | make it a static import and a plain function |
| `module-state` | a `Map`, `Set`, `let` or cache at the top of a module is shared by several shards, so by tenants. Make it in the function, or drop it |
| `scheduled-actions` | such an action now runs **again** when it fails. For an email or a charge: `atMostOnce: true`, or an idempotency key at the service |
| `due-index`, `due-schedule` | the cron works while all data is in `global:main`. The report has the `.due()` code that replaces it, needed once there is a shard for each tenant |
| `auth-config`, `auth-*` | [references/components-and-auth.md](references/components-and-auth.md). Never remove a check or a `todo("...")` to make it compile |
| `component-entry`, `convex-component`, `local-component` | the same page |
| `error-without-code` | give the error a name in `ember/errors.ts` |
| `sync-value` | nothing, while no `AsyncHandler` is thrown |
| `parallel-writes`, `parallel-errors`, `package-state` | read the lines that it names: does the order, or what a package keeps, matter? If not, go on |

## What stays wrong in silence

No type error and no item says these. Look for them:

| By reflex | On Ember | Write |
|---|---|---|
| `async` handler with `await ctx.db...` in new code | refused: `AsyncHandler`, `query handlers must be synchronous` | a plain function |
| `Date.now()` in a query or a mutation | another value in a run that is repeated | `ctx.now`, `ctx.random()` |
| `.filter((q) => ...)` or `.collect()` on a big table | the same cost as in Convex: it reads all rows | an index; `.take(n)`; `.aggregate()` for a count |
| `identity.email`, `identity.tokenIdentifier` | under `identity.claims`; `tokenIdentifier` is `` `${issuer}\|${subject}` `` | `identity.claims?.email`; `subject` as the user's id |
| rows keyed by the old user id | fit nobody, if sign-in gives new ids | decide before the import |
| a stored `getUrl()` | ends after an hour | store the file's id |
| `throw new Error("Not allowed")` | the client cannot tell it apart | `throw errors.NotAllowed()` |

An `await` that is left on a value does no harm. All names, one by one: [references/mapping.md](references/mapping.md).
A whole small app after the port, with its test: [references/ported-app.md](references/ported-app.md).

## Shards come after

A Convex app is one database. Its port is one shard, `global:main`, and **that is right for the first version**: every
function works, and every transaction sees all rows. One shard takes about a thousand requests a second and 10 GB.

Move to a shard for each tenant (`shard: { org: fromAuth("org") }`, `.shard("org", "orgId")` on tables) when the user
expects more than that, or wants tenants apart. Do it as a change of its own, after the port works, and **before the
production data is imported**: `route` of the import puts each document in its shard, and nothing moves it later without
another import. It costs: a transaction and a live query see one shard, a cron sees one shard, and
lists over all tenants need another way. The skill `ember` has how to choose.

## Not there

No `ctx.db.table()`, no `usePaginatedQuery_experimental`, no `convex/nextjs`, no Clerk or Auth0 provider, no Node runtime
beside workerd, no streaming export into Ember without a paid Convex plan. If a name is not in these pages, look in the
types of `node_modules/@freecorps/ember-*` before you use it. `ember/_generated/ai/guidelines.md` has the
rules and the functions of this app, after `ember codegen`.

Other skills: `ember` (functions, schema, shards, deploy), `ember-auth`, `ember-components`, `ember-testing`.
