# @freecorps/ember-cli

The `ember` command for [Ember](https://github.com/freecorps/ember), a Convex-style backend on Cloudflare: scaffold
an app, run it locally in workerd, generate its types, deploy it to your Cloudflare account and operate it (secrets,
logs, metrics, domains, restores, imports, data migrations, the dashboard).

```sh
npx @freecorps/ember-cli init          # ember.json + a sample app in ember/ (--auth adds Better Auth)
npm install @freecorps/ember-server @freecorps/ember-runtime @freecorps/ember-client
npm install -D @freecorps/ember-cli    # then `npx ember ...`
npx ember dev                          # local Worker (Miniflare/workerd), codegen on change
npx ember deploy --env prod            # to your Cloudflare account (wrangler login or CLOUDFLARE_API_TOKEN)
```

Install the CLI before `npx ember`: without it npx downloads `ember`, the CLI of Ember.js, which is another project.

Node >= 24 (or Bun): that is what is tested. The CLI starts on Node 22 too. `wrangler` (>= 4.40) is an optional peer: `ember dev --remote` needs it, and without
`CLOUDFLARE_API_TOKEN` the CLI asks `npx wrangler auth token` for credentials. So that the next command starts faster,
Node (>= 22.8) keeps the CLI's compiled code, about 6 MB for each project that installs the CLI, in
`freecorps-ember/compile-cache` in `$XDG_CACHE_HOME` or `~/.cache` (Windows: `%LOCALAPPDATA%`). You can delete it at any
time. It is not kept in CI (`CI` is set), nor when another user could write to that folder or to one above it: with a
`~/.cache` that its group may write to (umask 002, the default for users on Ubuntu) there is none.
`NODE_COMPILE_CACHE` names another folder, also in CI; `NODE_DISABLE_COMPILE_CACHE=1` turns this off.

## Which environment

`--env <name>` names one of `environments` in `ember.json`. With more than one there, a command that writes, deletes, downloads
data or reveals a secret stops without it: `deploy`, `destroy`, `domains add`, `restore`, `env set`, `env rm`,
`env get --reveal`, `keys rotate` and `export --all`. (`--preview <branch>` names its environment itself.) A command that only
reads takes `prod`, else the first one. A command that also takes `--url` (`run`, `import`, `export --shard`, `shards inspect`,
`migrations`...) acts on the running `ember dev` without either.

## Commands

| Command | What it does |
|---|---|
| `init [dir] [--auth]` | `ember.json` and a sample app in `ember/` that passes `tsc` as generated: `defineErrors`, a per-channel `.aggregate()` count, a cron on `internal.messages.trim`; `--auth` adds Better Auth, typed profile sync and `ctx.auth.require()` |
| `dev [--port 8787] [--no-persist] [--remote] [--dashboard [--dashboard-port 8788]]` | runs locally in Miniflare/workerd and rebuilds on change (incremental bundle; an `ember.json` edit reloads the config and rebuilds, a `.dev.vars` edit reloads the values without a rebuild); `--remote` binds the env's real Workers AI, Vectorize, Browser Rendering and Images; `--dashboard` also serves the Ember Dashboard on `http://127.0.0.1:8788` for this runtime (below) |
| `codegen [--check] [--strict]` | writes `ember/_generated` (types + manifest; `claims.d.ts`: the identity's claims from `ember/auth.config.ts`); `--check` fails in CI when it is out of date. In `ember dev` it is incremental: a save re-infers the edited modules and the ones importing them |
| `types <module:fn>`, `openapi [--out file]` | a function's contract; OpenAPI 3.1 of the public functions and typed HTTP routes (both read `ember/_generated/manifest.json` and `api.d.ts` when they are current, else run codegen in memory) |
| `deploy [--env prod] [--wait] [--gradual N] [--dry-run] [--preflight] [--allow-schema-rollback] [--allow-missing-env] [--allow-stale-lookups] [--rebuild-index name] [--require-indexes]` | deploys `ember-<project>-<env>` through the Cloudflare API; `--wait` polls until `global:main` and each `--shard` run the new code and have migrated; `--preflight` asks the live shards what the migration would do, uploading nothing. Stops before uploading when the app schema is one this environment already left for a newer one (registry deploy history), says what that rollback costs, and needs `--allow-schema-rollback` to go ahead. When the history cannot be read, the deploy warns and goes ahead unchecked. Also stops when a required var of `defineApp({ env })` is neither a secret on the Worker nor a var in `ember.json`, naming them (`--allow-missing-env` deploys anyway; a first deploy only warns, since secrets need the Worker). And when an entry of `defineApp({ origins })` is no exact origin, or its var is not set, first deploy or not (`--allow-missing-env` leaves out one that is not set; one from a secret is a warning). A redeploy reads the Worker's state in parallel and skips the workers.dev, R2 CORS and lifecycle writes that would change nothing, and the `limits`/`placement` write when the Worker already has them. A deploy that adds or rebuilds a `{ global: true }` index goes live twice with the same code and then asks every shard for its rows; one that dies in between leaves the app working and the index `complete: false`, and the next deploy goes on. `--allow-stale-lookups` goes live although an index bucket could not mark a removed index incomplete |
| `deploy --preview <branch> [--destroy]` | an ephemeral `preview-<slug>` environment (Worker `ember-<project>-preview-<slug>`) derived from `environments.preview`: same vars and settings, its own Durable Objects, bucket and queues; the same branch always maps to the same environment, and branches with the same slug (`feat/x`, `feat-x`) share it. `--destroy` deletes it (also `ember destroy --preview <branch>`, no `--yes` needed): prod is untouched, but a branch sharing the slug loses its preview too |
| `destroy [--env name] --yes` | deletes the Worker, its Durable Object data and the env's resources. The files bucket goes only when it is empty; the bucket with the copies of `.replicated()` tables (`ember-<project>-<env>-replicas`) is emptied first, and kept with a warning when it holds anything else or may be another environment's |
| `due arm --env name [--resume] [--rate N]` | wakes every shard so it arms its alarm for the deployed schema's `.due()` rows. `deploy` does it by itself, once live, for bindings no complete walk has covered (`--no-due-arm` opts out, `--due-arm-rate` sets the shards per second, 50 by default); `--resume` continues a walk that stopped, from any machine (the registry has its progress), as the next `deploy` does. **Run it after a rollback made outside this CLI** (`wrangler rollback`, the Cloudflare dashboard): `deploy` notices one only while the other version is still running. `--shard kind:key` arms one shard of the catalog (`--force`: any name, which creates it) |
| `due ls\|parked\|retry --shard kind:key` | one shard's `.due()` rows: each index's next time, rows due now, retrying, leased and parked; the parked rows with their last error (`--index table.index`, `--limit`); `retry --index table.index` with `--id` or `--all` delivers parked rows again with fresh attempts. A deploy that fixes a handler does not give them back by itself: `deploy` prints how many are parked |
| `index status --env name` | global indexes (`{ global: true }`) and projections (`defineProjection`): which are complete, why one is not (a rollback outside the CLI, shards that are still sending, a bucket that lost its data), and the command that goes on. Exits 1 when one is not complete; `--json` |
| `index lookup <table.index> '[key, ...]'` | the shards that have a row with the key, as `ctx.directory.lookup` answers; exits 1 when the answer is not complete. `--stdin` reads the key from there, so that no shell history or process list has it; `--cursor`, `--json` |
| `index ready [name] --env name` | goes on with a build without a deploy. `--accept-missing` lists the shards that are not done, and with `--yes` completes the index without those it listed: a lookup may then say that nobody has a key that one of them has |
| `index forget <kind:key> --yes` | every index bucket deletes the entries, the projections' rows and the name of a shard that has no rows, or that cannot answer |
| `run <fn> ['<json args>']` | calls a query, mutation or action over HTTP |
| `env list\|set\|get\|rm` | secrets (Worker secrets) and vars (`ember.json`) of an environment |
| `logs`, `metrics` | tail the Worker's logs (filter by function or shard); p50/p95, errors and rows per function |
| `shards ls [--kind k]`, `shards inspect <kind:key>` | the environment's shards from the registry catalog (size, schema version, last write); one shard live: size, versions, tables with row counts, open jobs, subscriptions (`--json` for both) |
| `shards accept <kind:key> --by <name>` | brings back a shard stopped by `PartialWrite` (a transaction saved halfway) with its data as it is, and records who accepted; aggregates and search indexes are built again, files are counted again and copies of other shards' tables are fetched again. If the shard cannot start with that data, it stops again and can still be restored. After a timeout, run it again: it says whether the first try was recorded. The other way out is `restore`, which loses what was written since the bookmark. Needs a runtime from admin API level 41 |
| `shards upgrade <kind:key> \| --kind k \| --all [--tables a,b] [--dry-run \| --stop] [--rate N]` | stores the tables of shards that exist in key format 4, which new tables have: about a third of the bytes for a `.shard()` table with many indexes, 60% for another. A classic table of an older import is converted too, up to 100,000 rows. Shards serve meanwhile. `--dry-run` says what it saves and how many rows it writes (Cloudflare bills them). After it, an Ember from before key format 4 cannot open the shard |
| `cold status\|verify <kind:key> \| --kind k \| --all` | the old rows that `.retain()` moved to R2: how many, from when, when more leave and why they do not. `verify` reads every file and compares it with what its shard says of it (R2 bills one read for each). Needs a runtime from admin API level 51 |
| `cold restore <kind:key> --id ID \| --table T --from DATE --to DATE [--for 7d]` | puts old rows back into their shard, whole groups (an order with its lines), as they were. They may be changed until `--for` is over, and then they leave again. No trigger runs |
| `cold erase <kind:key> --id ID \| --table T --from DATE --to DATE \| --all` | deletes old rows from R2 for good, whole groups; `--all` is for a tenant, after its shard's own rows. A restore of the shard still brings them back for 30 days, as any deleted row. No trigger runs. Needs a runtime from admin API level 52 |
| `shards directory status\|migrate\|ack-loss <L>\|prune\|reregister --env name` | the bucketed shard catalog (#218): `migrate` moves an environment from the `global` layout to buckets under the registry's lock and needs a runtime from admin API level 32 (the bucket-support marker `ember.directoryProtocol` in `@freecorps/ember-runtime`'s `package.json`; an older runtime is refused); `status` shows the root (`decided` or `pending`), the losses and the occupancy, and `ack-loss` acknowledges a recorded loss once its rebuild is done (a root reset's loss: rebuilt and older than twice the longest spread window `W`, or refined `new`). `migrate` and `e2ee migrate --purge-audit` on a bucketed environment need this CLI from slice 6b′ on: an older CLI's `migrate` is refused at `start` and `open` (409 `cli_too_old`; it can still `--abort` the run it holds), and its #203 guard keeps its gap; an older scrub still runs, and refuses on any recorded loss but not on an occupancy row the root lost before its buckets re-asserted. Never set `EMBER_DIR_LAYOUT` by hand |
| `mcp [--allow-env name] [--allow-run name]` | an MCP server on stdio for coding agents (see below) |
| `projects ls`, `domains add\|ls` | the account registry; custom domains with conflict checks |
| `restore --shard kind:key --list\|--mark\|--to …`, `restore --all --to …` | point-in-time restore of shards (30-day window); `--discard-newer` also restores shards a newer runtime upgraded (after rolling the Worker back), discarding what was written since the bookmark |
| `keys rotate [--jwt] [--files] [--auth-secret [--prune-old-generations]]` | rotate signing keys (`--auth-secret` keeps every older generation: 2FA secrets and encrypted OAuth tokens need them until they move to the newest one, a week later; pruning is refused before that, and deletes nothing if a count made after the rotation finds more, #299) |
| `keys rotate --tokens [--prune-old-generations --yes \| --emergency --yes]` | rotate the key of `ctx.tokens`. Links already sent keep working, unless you prune the old keys or, for a leaked key, use `--emergency` |
| `files orphans [--grace 24h] [--delete [--yes]] [--json]` | objects of the files bucket that no file or `v.blob()` body of a shard has: lists them (dry run) or deletes them, page by page |
| `import convex <snapshot.zip>`, `import convex --from-deployment …`, `import verify convex`, `export`, `import ember` | move data in from Convex (keeping ids) or between Ember environments |
| `migrations run\|status\|cancel <name> [--all]` | drive `@freecorps/ember-migrations` data migrations across shards |
| `sentry sourcemaps upload --project <id> --release <r> <dir>` | source maps of a build to `@freecorps/ember-sentry` (named after their scripts, debug ids, dedup by SHA-256) |
| `migrate convex [--src convex] [--out ember] [--strict]` | codemod: port a Convex functions folder (queries and mutations become synchronous) and its `convex-test` suite. First checks the libraries the functions import (and the `package.json` next to them) against what runs in an Ember action (workerd + `nodejs_compat`), warning about the ones that do not; `--strict` stops there. The report's "Crons" section says which crons `.due()` replaces, with the code to write. `--json file.json` writes the manual items grouped by root cause (docs/migrate-from-convex.md) |
| `migrate convex-client [--src dir]... [--convex convex] [--ember ember] [--native] [--dry-run] [--check] [--force] [--report file.md]` | codemod for the clients of a Convex app, after `migrate convex` and `codegen`: moves the imports of `convex/react`, `convex/browser`, `convex/server`, `convex/values`, `@convex-dev/react-query`, `@convex-dev/agent/react` and `@convex-dev/better-auth` (`/react`, `/react-start`, `/client/plugins`) to `@freecorps/ember-convex-compat` (and `@freecorps/ember-agent`), those of the `convex/` folder to `ember/`, and adds the packages to `package.json`. The tests of the functions beside `convex/` (`convex-test`) are converted too (docs/migrate-from-convex.md, "Tests"). Only names of modules change, in place, and only in files that git has whole (`--force` skips that). What it does not know is an item of the report, first of all a package left half on Convex's provider and half on Ember's, and a TanStack Start app without `keepTokenPrivate` in `src/start.ts`. An alias or a package that leads to the `convex/` folder under another name (`"@server/*": ["../convex/*"]`) is one item, at its own line: change that line, and its imports need no edit. An alias of `vitest.config.*` or `vite.config.*` is pointed at `ember/` by the command, unless an import by it still needs the old folder. `--native`, in the same run or later, imports from Ember's own packages the names that are the same there (`useQuery`, `useMutation`, `v`, types), splits an import where only some move, and lists by reason what holds the app on the compat package: it makes the use of that package smaller, and does not remove it ([the last steps](../convex-compat/README.md#leaving-this-package)). `--check` writes nothing, and exits 1 while something is left to do |
| `dashboard deploy\|token\|destroy` | the Ember Dashboard in your account |

### `ember dev --dashboard`

The same Ember Dashboard you deploy, on this machine, in front of the `ember dev` runtime: health, shards, data,
functions (the runner too), reactivity, files, schedules, the declarative screens of the app and its components, the
command palette (`⌘K`). It runs in the CLI's Node process on `127.0.0.1` only, in an explicit dev mode: **no login**
(you are the local admin), and only for requests to a loopback host — any other peer, or a page reaching it through
DNS rebinding with its own `Host`, is refused, and the mode is never accepted on Cloudflare. Nothing of your account
is touched: the registry is a local D1 of the session (the runtime reports its shards there, the dashboard keeps its
audit log there), and the runtime's admin endpoints open with a token made for the session, in memory only. No
Analytics Engine and no live logs locally (those screens say how to turn them on in a deployed dashboard). Writes keep
every rule of a deployed dashboard (Origin, CSRF token, audit).

`ember --help` lists every option. Environment: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `EMBER_ADMIN_TOKEN`
(admin endpoints, `--wait`, imports, migrations).

**A token for each environment.** `EMBER_ADMIN_TOKEN__<ENV>` wins over `EMBER_ADMIN_TOKEN` in every command that acts on that environment, the deploy
that uploads it too, so the token of one never goes to another. `<ENV>` is the name in capitals with `-` as `_`: `EMBER_ADMIN_TOKEN__PROD`,
`EMBER_ADMIN_TOKEN__EU_WEST` for `eu-west`. `--admin-token` wins over both, and a variable that is set and empty stops the command. `ember dev`, and
`--url` without `--env`, use `EMBER_ADMIN_TOKEN` (`ember deploy --url` is still about its environment).

## `ember.json`: Worker limits and placement

```jsonc
{
  "limits": { "cpuMs": 60000 },   // CPU per Worker invocation, 10–300000 ms (paid plan; default 30000)
  "placement": "smart",           // Smart Placement
  "environments": { "prod": {}, "dev": { "limits": { "cpuMs": 30000 } }, "preview": { "vars": { "STAGE": "preview" } } }
}
```

Both belong to a version of the Worker, which inherits neither from the one before it, so every deploy sends them. A
redeploy that changes them deploys at 100% in one request (`--gradual` is ignored); one whose Worker already has them is a
plain code upload. Absent, Ember sends back whatever the Worker has (removing a key from `ember.json` does not reset it).
A rollback takes the settings of the version it goes back to: one that `ember deploy` 0.10 or 0.11 made as a plain code
upload has no CPU limit and no placement.

## `ember.json`: a backend that is not reached at workers.dev

Every deploy leaves the Worker's `workers.dev` address on, since `ember` itself and the dashboard reach the environment there. With

```json
{ "workersDev": "admin", "auth": { "url": "https://app.example.com" } }
```

(or under one environment, which wins; `"public"` is the default) that address answers only `/api/_ember/*`, which needs the admin
token. All else there is a 404 before a token is read or a Durable Object is woken: `/ws`, functions, files, `/api/auth/*` and your HTTP routes. Clients come
through a custom domain (`ember domains add`) or a server of yours with a service binding to the Worker.

- **The host is compared exactly**, so a server of yours on another `workers.dev` name can call the backend. A service binding carries
  the host of the URL you give it: give it any but the backend's own `workers.dev` one (`https://backend.internal` will do).
- With Better Auth in the project, `auth.url` must be set to the address clients use, or the deploy stops before it uploads.
- The deploy asks the running Worker at `workers.dev` rather than at `auth.url`, so your server need not pass `/api/_ember/*` on. `--url` still wins.
- `ember sentry sourcemaps upload --env <env>` goes to `workers.dev`, which serves its two routes. `ember run` calls what clients call: give it
  `--url` with the clients' address. `ember expo publish` calls both, so its `--url` has to be one that passes `/api/_ember/*` on too, such as a custom domain of the Worker.
- Another project that signs in with this one (SSO) must have `auth.from` as a URL: by name it is resolved to the `workers.dev` address. The deploy
  stops, and says which, when one in service was.
- Files served by the Worker (no R2 credentials) get relative URLs, which the client joins to its own. If you need them absolute, set the var `EMBER_PUBLIC_URL`.
  The var `EMBER_FILES_MODE: "proxy"` serves them so though the deploy could make R2 credentials: it makes none then, sends none from the shell, and leaves those that are there.
- A preview environment has only its `workers.dev` address: give `environments.preview` its own `"workersDev": "public"`.
- It needs a runtime of the same release. A version from before the setting answers everything: during a `--gradual` deploy, or put back in
  service outside `ember deploy`. So does the Worker after you rename the account's `workers.dev` subdomain, until the next deploy.

## `ember.json`: job queues

```jsonc
{
  "resources": { "actions": true },  // action jobs through Queues: ember deploy creates ember-<project>-<env>-actions + its consumer
  "queues": { "partitions": 4 },     // 1–32, default 1; per environment too: "environments": { "prod": { "queues": { "partitions": 8 } } }
  "environments": { "prod": {} }
}
```

Each Cloudflare queue takes 5,000 messages/s and 250 concurrent consumers; `partitions` spreads action jobs (and
external index deliveries) over that many queues, a shard always using the same one. A top-level `queues` applies to every environment without
its own, previews included. Partition 0 is the `-actions` / `-indexing` queue it always was; the others are
`-act-<i>` / `-idx-<i>`. `ember deploy` creates them and their consumers (a second deploy changes nothing) and refuses
when the account's default queue limit (10,000) would be exceeded. Lowering it keeps the removed queues consumed until
they drain; a later deploy deletes the empty ones no live version binds, an hour after the deployment that stopped binding them.
`ember destroy` deletes them all (a queue another Worker consumes is kept, with a warning).

## Global indexes

An index with `{ global: true }` answers `ctx.directory.lookup` with the shards that have a key. `ember deploy` builds a new
one at its end: it goes live twice and then asks every shard for its rows. Until that ends, a lookup that finds nobody
says `complete: false`. If the build stops before its end the deploy is live all the same: it warns, exits 0, and
`ember index ready --env prod` goes on, as the next deploy does. With `--require-indexes` it then exits 1, so CI sees it; code that answers
"nobody" only to `complete: true` (a webhook, for example) needs that. `ember index status --env prod` shows each index, why it is not complete and the command that goes on:

| `status` says | What to do |
|---|---|
| the build is under way, or some shards are not done | repair the shards it names, then `ember index ready <index>`, or deploy |
| a rollback or a deploy outside the CLI, another layout secret | `ember deploy` builds it again. A lookup may already miss rows and still say `complete: true`: when the deploy has to wait, `ember index ready <index>` ends that at once |
| an index bucket lost its data | `ember deploy --rebuild-index <index>`. No deploy finds this by itself |
| shards are still sending | wait; if it stays, `ember shards inspect <shard>` shows how much waits there and why its calls fail |
| `EMBER_DIR_LAYOUT` is missing | `ember deploy` puts it back: until then the Worker reaches no index bucket, `global:main` sends nothing, and no lookup is answered |

`ember deploy --rebuild-index <table.index>` builds an index again whatever is known of it, for a bucket that lost its data or
in any doubt. Use it also after a rollback made outside the CLI whose deployment was then deleted from Cloudflare's list: neither
`status` nor a deploy can see that one, and a lookup may say `complete: true` without what was written during it. It is an ordinary deploy of this checkout, twice (every Durable Object restarts both times), so check out the
code that should be in service. It exits 1 unless the index is complete at the end; `ember index ready` goes on from there.

`ember index ready <index> --accept-missing` is for shards that cannot be repaired soon. It lists those that are not done
(at most 500; `status --json` has all their names) and accepts none. Run again with `--yes`, it completes the index without the
rows of those it listed, so a lookup may say that nobody has a key that is there; if another shard is not done by then, it
names it and accepts nothing. If it ends half way, `status` says in how many index buckets the acceptance holds already, and
running it again finishes it; if the build cannot end any more, it takes the acceptance back everywhere and the next deploy builds the index again. `status` keeps naming the shards. Each sends its rows by itself once it works again.

`ember index forget <kind:key> --yes` is for a tenant that is gone and whose keys and name must not stay in the index. Delete its
rows first: a shard that answers and still has rows is refused, because a lookup would say that nobody has a key that is there.
Of a shard that does not answer nobody can say that, and the command warns: if it does have rows, they are missing until it writes
to the index again or the index is built again (`--rebuild-index`). A shard that still has deletions to send is refused: run it again
once they are sent. If rows were written while it ran, it says so and exits 1, since lookups may miss them until `--rebuild-index`. A tenant of a kind that the schema no longer has can be forgotten too. It returns when every bucket has deleted the entries, and nothing
keeps a list of the shards forgotten: `status` does not show them. Cloudflare keeps 30 days of a Durable Object's history, which nobody can shorten.

**Projections** (`defineApp({ projections })`) are built, listed, rebuilt and forgotten by the same commands, under their own
names. Raise `version` when you change what `map` returns: every shard then sends its row again. The deploy refuses a changed
`value`, `from`, `shard` or `orderBy` under a `version` that this environment has had, and cannot see a change of `map` alone. `status` names shards whose `map`
fails, and `ember shards inspect <shard>` says why.

Between the deploy and the end of a projection's build:

- The deploy says that it goes live twice, and at its end asks every shard of that kind for its row. An idle one is woken for it.
- `list` shows the rows that have arrived so far, and every answer says `complete: false`. After a raised `version` a list
  starts empty: the rows of the old one are not shown to the new code.
- `ember index status` says `building`, and exits 1. If the walk stopped or a shard is not done, the deploy names it as a
  warning, and `ember index ready <name>` goes on. The deploy does not fail for it, except with `--rebuild-index` or `--require-indexes`, which then exits 1.
- The deploy ends with `projections: <name>: complete`. From then on `complete` is true, except while a shard has no row of
  this `version`: its `map` never worked, or worked only for the `version` before. If that is so at the end of the build, the
  deploy says "`<name>` is built, but `map` fails in ..." instead, and `--rebuild-index` exits 1; `status` names such shards at any time.
- A deploy that builds a global index too completes the projection when the index is done, which takes every shard. To have the
  projection earlier, run `ember index ready <name>` meanwhile: it asks the shards of that kind alone.

A projection with `to: "global:main"` has a table there, and `status` has a line for it: its rows, `maxRows`, how many index
buckets it has not read to the end, and `not complete` while anything is missing: a bucket that cannot be read, shards left out
because it is full, or a shard whose row it cannot take, by name. A bucket that it could not read is tried again by itself, except that a `TooMany*` error lasts until you
raise that limit in `defineApp({ limits })`. That line changes neither the state nor the exit code, which are about `ctx.directory.projection`. `ember export` leaves the table out, since it fills itself again.

## MCP server

`ember mcp` serves the project to coding agents (Claude Code, Cursor, any MCP client) over stdio:

```sh
claude mcp add ember -- npx ember mcp                    # the running `ember dev` only
claude mcp add ember -e EMBER_ADMIN_TOKEN=... -- npx ember mcp --allow-env prod
```

| Tool | |
|---|---|
| `schema`, `functions`, `types`, `codegen` | tables and indexes, functions, one function's `api.d.ts` contract, `ember codegen`: from the code on disk |
| `run` | runs a query, mutation or action (optionally as a user) through the admin function runner |
| `data`, `shards` | a shard's tables and documents, read-only and paged; the shard catalog or one shard live |
| `logs`, `metrics` | a few seconds of a deployed Worker's tail; p50/p95, errors and rows per function |

Live tools act on the running `ember dev` unless the call names a deployed environment, which the server must be
started with: `--allow-env <env>` for reading, `--allow-run <env>` for running functions there, and every mutation or
action on it also needs `confirm: "<env>"` in the call. Admin calls use `EMBER_ADMIN_TOKEN` (start `ember dev` with the
same value), or `EMBER_ADMIN_TOKEN__<ENV>` for a deployed environment that has its own. Nothing in a call moves it to another environment: requests to a deployed one name it (`x-ember-env`) and
its Worker refuses them if it serves another; an unconfirmed `run` is sent read-only, so the deployed runtime refuses
anything that is not a query in its own code; and `"local"` only reaches an `ember dev` on loopback. Deployed
environments need a runtime with these checks (admin API level 14): redeploy older ones.

## Secrets

```sh
ember env set STRIPE_KEY --env prod                 # value from a hidden prompt or stdin, never argv
ember env set STRIPE_KEY --from-env STRIPE_KEY --env prod   # CI
ember env list --env prod                           # names only
ember env set PUBLIC_URL https://app.example --var --env prod   # plain var in ember.json, sent by the next deploy
```

Changing a secret on a deployed environment (`env set`, `env rm`, `keys rotate`, `wrangler secret put`) makes Cloudflare
deploy a new version of the Worker. If the schema has `.due()` indexes, the next `ember deploy` then finds a version it did
not deploy and wakes every shard again (`due arm`, above): safe, but about 33 minutes for 100,000 shards at the default
50/s (`--due-arm-rate`). Secrets changed together, before one deploy, cost one walk; `--var` costs none.

In `ember dev` the same names come from `.dev.vars` next to `ember.json`. Names starting with `EMBER_` belong to Ember,
except two, for an app that reaches Ember through its own origin (`http://localhost:5173` behind Vite's proxy): with
`EMBER_PUBLIC_URL` file URLs have that origin instead of `ember dev`'s port, and with `EMBER_AUTH_URL` Better Auth has it
for the address that a social login comes back to (and for the issuer of its tokens).

One `ember dev` runs per project: a second one says where the first answers and stops, since both would write the same
local state. `ember dev --no-persist --port <other>` runs beside it with an empty state.

## Programmatic API

The package's main entry exports `main` (the CLI itself), `codegen`, `buildManifest`, `buildWorker` and the
`ember.json` config helpers, for tooling that embeds the build.

Contracts: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md):
"Secrets and vars", "PITR / `ember restore`", "Importing from Convex", "Data migrations", "Worker bundle",
"Dashboard". Release and packaging: [`docs/RELEASING.md`](https://github.com/freecorps/ember/blob/main/docs/RELEASING.md).

License: MIT.
