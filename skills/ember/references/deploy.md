# Changing a schema that has data, and deploying

## What a schema change does

Each shard migrates by itself, when the new code first wakes it. It checks the rows it has.

| Change | With rows there |
|---|---|
| New table, new optional field, new index | Accepted. A big index fills in the background: `IndexNotReady` until then |
| A wider type: another member in a union, required to optional | Accepted |
| Optional to required | Accepted only if every document has the field |
| New required field | **Refused**: `MigrationRefused` |
| Another type, or a narrower one | **Refused** |
| A field removed that rows still have | **Refused** |
| A table removed from the schema | Its rows stay in the shard, out of reach |

A shard that refuses goes on refusing work until a deploy fits its rows. So a new required field takes three steps:

1. Deploy it as `v.optional(...)`, and write it in every insert from now on.
2. Fill the old rows. A few: an internal mutation that patches a few hundred and schedules itself. Many, or many shards:
   `@freecorps/ember-migrations`, then `npx ember migrations run <name> --all --wait` (skill `ember-components`).
3. When `npx ember migrations status <name> --all` exits 0, deploy it as required.

To rename a field: add the new one, fill it, move the code, then clear the old one and remove it. Four small steps, never one.

In development the same rules hold for `.ember/state`. When a change is refused there, the best answer is to do the steps. Deleting
the state is quick, and it deletes the user's local data: ask.

## Before any deploy

1. The checks of the main page are clean.
2. **The user asked for this deploy, to this environment.** Nothing else is a reason to run one.
3. `npx ember deploy --env prod --dry-run` uploads nothing. `npx ember deploy --env prod --preflight` asks each live shard whether its
   rows fit the new schema. Show the user what it says. `--preflight`, `--wait` and `ember migrations` need `EMBER_ADMIN_TOKEN` in the
   environment: a long random secret that the user makes and keeps, and that a deploy with it set uploads to the Worker. With several
   environments, one each: `EMBER_ADMIN_TOKEN__PROD` wins over `EMBER_ADMIN_TOKEN` for `prod` (the name in capitals, `-` as `_`).
4. `npx ember deploy --env prod --wait` waits until `global:main` runs the new code and has migrated, and fails when it refuses.

A deploy uses the user's own Cloudflare login (`npx wrangler login`, or `CLOUDFLARE_API_TOKEN` in their environment). Never ask them to
paste a token to you. For a try-out that
does not touch production there is `npx ember deploy --preview <branch>`: also real, also billed.

## What costs data or money

Ask first, say what it does in these words, and wait for a yes. A yes for one is not a yes for the next.

| Command | What it does |
|---|---|
| `ember deploy` | Puts this code live in the user's Cloudflare account. Every shard migrates to this schema. Creates the Worker and, when `ember.json` asks for them, buckets and queues, which are billed |
| `ember destroy --yes` | **Deletes** the Worker, every shard with all its data, the login data, the queues and the copies of `.replicated()` tables in R2 of that environment. A bucket that still holds files is kept, with a warning. There is no undo |
| `ember restore` | Takes a shard back in time, up to 30 days. What was written since then is gone from the app |
| `ember import` | Writes rows into a running app. `--fresh` sends everything again, and from a live Convex deployment it also **deletes** rows that the new snapshot does not have |
| `ember env set`, `ember env rm` | Cloudflare puts a new version live at once |
| `ember keys rotate` | Replaces signing keys. Some forms sign every user out, or end links already sent. `--prune-old-generations` deletes old auth secrets, and is refused while 2FA secrets or OAuth tokens still need one (`ember keys status`), or while `account.storeAccountCookie` is on with `encryptOAuthTokens`; if it ends with `NOT pruned`, the rotation is done and must not be run again at once |
| `ember deploy --allow-schema-rollback`, `--allow-missing-env`, any other `--allow-` flag | Switches off a check that stopped the deploy for a reason. Read the reason to the user instead |
| `ember shards accept`, `ember cold erase`, `ember files orphans --delete`, `ember index forget` | An operator's repair or a deletion for good |
| `ember dev --remote` | Development with the account's real AI and search services: billed, and writes stay |
| `ember migrations run --all` | Changes rows in every shard. Try it with `--dry-run` |

Free of all this: `ember codegen`, `ember dev`, `ember run` without `--env` or `--url`, `ember types`, `vitest`.

After a deploy: `npx ember logs --env prod --errors`, and `npx ember run tasks:list '{"done":false}' --env prod --shard org:acme`.
