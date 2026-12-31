# Upgrading to 0.14

For whoever upgrades an app from 0.13.5, a coding agent included. 0.14 is a release of repairs: most apps change no code. This page says which apps have to, how to find out, and how to check it.

Coming from an older version, read the notes of the [releases](https://github.com/freecorps/ember/releases) in between first.

## In what order

1. Upgrade every `@freecorps/ember-*` package to the same version, the CLI included. `@freecorps/ember-testing` needs Node 24.
2. Run `ember codegen`, the types and the app's tests.
3. Go through [Look for this in the app](#look-for-this-in-the-app). Each entry has something to search for. Nothing found: go on to the next.
4. Go through [Look for this in the environment](#look-for-this-in-the-environment) before the deploy to production.
5. Deploy to a preview or staging environment, then to production. There is no data migration to start. New columns, tables and indexes are made by each object at its next start.
6. Do the [once after the deploy](#once-after-the-deploy) list. If you use the Ember Dashboard, run `ember dashboard deploy`. If the project has Ember's skills, run `npx skills update`.

A rollback to 0.13.5 is possible. What it costs, and the flag that it may need, is under [Rollback](#rollback).

## Look for this in the app

### Signed URLs in live queries: media that plays

- **Who:** an app that puts the URL of `ctx.storage.getUrl`, `ctx.blobs.url` or the like into a `<video>`, an `<audio>`, or a PDF frame, from a live query (`useQuery`).
- **Why:** a subscriber now gets a new URL before the old one ends, about once an hour with the default. A player whose `src` changes begins again.
- **Search:** `getUrl(`, `blobs.url(`; then where that value goes to `<video`, `<audio`, `<iframe`, `<embed`, a player component or a native player.
- **Do:** keep the first URL while the medium plays, and take the newest when the medium changes or fails to load. Or sign for longer than anybody watches: `getUrl(id, { expiresIn: 86_400 })`.
- **Images** need nothing. They load again about once an hour; a longer `expiresIn` makes it rarer.

### Signed URLs in lists: bytes

- **Who:** an app with long lists whose rows carry a signed URL.
- **Why:** a client that comes back (after a deploy, or a lost connection) gets such a value whole, where it could get "unchanged".
- **Do:** only if the traffic matters: give the file's id in the list, and the URL in a query of its own.
- `getUrl(id) !== null` as a test of whether a file is there counts as a signed URL too. `getMetadata(id)?.state === "ready"` says the same and does not.

### File URLs that a package makes

- **Who:** an app that shows files from `listUIMessages` or `listMessages` of `@freecorps/ember-agent/convex`.
- **Why:** those are signed URLs in a live query too, and a search for `getUrl(` does not find them.
- **Search:** `ember-agent/convex`.
- **Do:** as in the two entries above.

### Access that ends at a time

- **Who:** an app whose `authorize` or query compares with the time (a trial, a shared link, an invitation).
- **Why:** a live query does not notice that time went by. New in 0.14: if its value has a signed URL, `authorize` runs again before the next URL, about once an hour. Who is refused then gets the error, and `useQuery` throws it to the error boundary.
- **Search:** `ctx.now` and `Date.now()` in `authorize` and in queries.
- **Do:** have an error boundary there. Where access has to end at that very moment, schedule a mutation for it that changes a row which the check reads.

### `setAuth` called by the app itself

- **Who:** an app that calls `setAuth` itself. An app on `EmberAuthProvider`, `createEmberClient`, `bindEmberAuth` or `ConvexBetterAuthProvider` has nothing to do, nor has a call on a render server.
- **Why:** the behaviour is not new, but the docs were wrong about it.
- **Search:** `.setAuth(`.
- **Do:** where the new source can be of another user with no sign-out in between, call `client.setAuth(source, { otherPerson: true })`. `ConvexReactClient.setAuth` has no such option: call `clearAuth()` before it. The README of `@freecorps/ember-client` has a table of which call to use.

### More than one `EmberClient`

- **Who:** an app with `EmberAuthProvider` that makes a client for each tenant, route or environment in the browser.
- **Search:** `new EmberClient(` inside a component, or a function that runs more than once in the browser. A client for each request on a render server needs nothing.
- **Do:** call `close()` on the ones that it drops. While the user is signed in, one that was not closed stays in memory.

### React Native: order of listeners

- At a sign-in, `onIdentityChange` listeners now run before `subscribe` ones. Look at this only if the app uses both, or `bindEmberAuth`, and needs the other order.

### Rate limited sign-in

- **Who:** an app with a token source of its own (`auth: async () => fetch(...)`).
- **Do, optional:** on a 429, throw `rateLimited(res)` of `@freecorps/ember-client`. The client then waits for as long as the server said.

### Integer ids in Better Auth

- **Who:** an app with `generateId: "serial"` or `useNumberId` in its auth options.
- **Why:** 0.13 used up ids each time the Auth object slept and woke, so they may be past 2^31 already. 0.14 skips far fewer, but they still go up faster than the number of users.
- **Search:** those two options; then where such an id is stored outside Ember: a 32-bit `integer` column, an `Int32`, a protocol buffer.
- **Do:** make the column 64 bits wide. Ids never come down again.
- **A script that calls `importAuthTables` or `importUsers`:** read `maybeTaken` in the answer. It names imported rows whose id somebody else may have. `dependents` names the rows that went to them. For a first import, pass `existing: "refuse"`: if an id is there already on **another** row, nothing of **that call** is written. Both functions answer `{ ok: false, error }` and do not throw, so read `ok`.

### Users imported from another system

- **Who:** an app that has run `importAuthTables` or `importUsers` with an account's `accountId` as a **number** (GitHub's ids are numbers).
- **Why:** it was stored as `12345.0`, so that person's sign-in did not find the account, and may have made a second user. 0.14 stores `12345`, but does not correct what is there.
- **Search:** `importAuthTables(`, `importUsers(`, and in the `Auth` object's SQLite:

  ```sql
  SELECT "id", "userId", "providerId", "accountId" FROM "account"
  WHERE "accountId" GLOB '[0-9]*.0' OR "accountId" GLOB '[0-9]*e+[0-9]*';
  ```

- Ember has no command that runs SQL in this object. Cloudflare's dashboard shows the data of a Durable Object, or use a script of your own.
- **Do:** the update under "Numbers in text columns" in the README of `@freecorps/ember-auth`. It leaves the people with a second account for you to decide.
- An import with a number above 2^53 in a text column now answers `ok: false`. Read it from the source as text.

### An app that `ember migrate convex` converted

- **Who:** an app that came from Convex by the codemod and still has the Convex source. An app that was written for Ember has nothing to do.
- **Why:** the codemod makes functions synchronous. 0.14 finds more code whose answer depended on two calls taking turns, and keeps it `async` with an item. What an earlier version converted is not looked at again.
- **Search the Convex source:** `Promise.all(`, `Promise.allSettled(` and `void ` before a call, in queries and mutations whose calls share an object, a list or a `Map`; a `Map` of Promises used as a cache (`Map<string, Promise<`); `new Proxy`.
- **Do:** run the codemod of 0.14 on the Convex source in a new directory, not on the converted code, and read the items that the first run did not have. What it cannot see is listed in [migrate-from-convex.md](migrate-from-convex.md).

### Offline storage

- **A SQLite file that the app shares with Ember.** Search for `sqliteStorage(`, `expoSqliteStorage(`. Keep the app's own tables in a file of their own. In a shared file whose tables have no `INTEGER PRIMARY KEY`, the text of what `clear()` deletes can stay in the file's bytes.
- **A `SqlDriver` of the app's own** (search for `SqlDriver`): it must leave no transaction open after a commit that failed. When `RELEASE` or `COMMIT` throws, run `ROLLBACK` for the whole transaction.
- **An OPFS storage** (search for `opfsStorage(`) **with `#` or `?` in its `name`,** or `/` at its start and none after it, is refused now. Choose another name. Under such a name nothing was ever kept, so nothing is lost.

### Presence

- **A channel that the app wraps** (a spread, `Object.create` or a `Proxy` around `client.channel(...)`) works as before, but a tab that crashes leaves its cursor until its member leaves. Set `cursorTimeoutMs` if that matters (it is 0 by default: no limit).

### Code that asks for an error by its name

- **Who:** an app that tests for `FunctionNotFound` or for a 404 of its functions.
- **Why:** in the seconds after a deploy, and during a gradual one, a call to a function that the shard does not have yet is tried again for up to 10 seconds. After that it is `Unavailable`, with `data.reason: "deploying"`, and 503 over HTTP.
- **Search:** `FunctionNotFound`, `=== 404`.
- **Do:** treat `Unavailable` with that reason as "try again". Nothing has run then, so a write can be sent again too.

### A list of all the reasons of `Unavailable`

- **Who:** an app with a `switch` or a `Record` over every `UnavailableReason` of `@freecorps/ember-server`. The types show it.
- **Do:** add `"deploying"`.

### `SchemaError` with "Build the aggregate anew"

- **Who:** an app whose aggregate is grouped by a text that was cut in the middle of an emoji (`slice(0, n)`).
- **Why:** such a document could not be changed or deleted in 0.13.5 either. Now the error says why.
- **Do:** give the aggregate another name in the schema and deploy.

### `EMBER_AUTH_URL` in `.dev.vars`

- **Who:** a project whose `.dev.vars` has that line.
- **Why:** 0.13.5 ignored it with a warning. `ember dev` of 0.14 uses it, for the callback of a social login and the issuer of the tokens.
- **Do:** set it to the page's address (such as `http://localhost:5173`), or delete the line.

## Look for this in the environment

### An auth secret that was rotated (`ember keys rotate --auth-secret`)

- **Who:** an environment with `EMBER_AUTH_SECRET_R<n>` secrets. `ember keys status --env <env>` shows them.
- **Why:** 0.14 encrypts again, under the newest secret, what Better Auth stored under an older one (two-factor secrets, backup codes, OAuth tokens). It begins a week after its first start with that secret, or with 0.14.
- **Do:** nothing. Old secrets can stay: that is safe.
- **To delete them,** wait until `ember keys status` shows no value under them, then run `ember keys rotate --env <env> --auth-secret --prune-old-generations --yes`. **This is a new rotation, and it signs every user out.** It keeps `EMBER_AUTH_SECRET` and the generation before the new one. It is refused while something needs what it would delete. If it ends with `NOT pruned`, the rotation itself is done: do not run it again.
- **`account.storeAccountCookie` with `encryptOAuthTokens`:** pruning is refused, since browsers hold those values too. The error says the way out.
- What the app's own code or another plugin encrypts with the auth secret is not known to Ember and does not move. Search for `BETTER_AUTH_SECRET`, `EMBER_AUTH_SECRET` and `symmetricEncrypt`.
- **A rollback to before the rotation, more than a week after it,** cannot read what has moved until the newer version serves again.

### CI and scripts that call the CLI

- **`ember deploy --wait` waits for the code too**, not for the schema alone. It can time out where it passed before, when a shard stays on the old code until the limit. The very first deploy that brings 0.14 can still say "ready" too early, since the old version does not say what it is.
- **`EMBER_ADMIN_TOKEN__<ENV>`** is a new, optional variable that wins over `EMBER_ADMIN_TOKEN`. Set but empty, it is an error. `restore`, `keys`, `export --all` and `env get --reveal` with `--url` and no `--env` read only `EMBER_ADMIN_TOKEN`: add `--env`.
- **An admin command or route for a shard of a kind that the schema does not declare** answers `bad_shard` and makes nothing. If the shard is known to exist, give `--unlisted` (or `?unlisted=1`). `cold`, `due` and `shards upgrade` have `--force` for it.
- **`ember import ember`** goes on past shards of removed kinds, and then exits 1 unless `--allow-missing` is given.
- **`ember destroy`** now empties and deletes the bucket of the replicated tables too. Do not deploy that environment while it runs.

### A gradual deployment

While two versions are in service, a call to a function that only the new one has can take 10 seconds and then fail with 503. Before, it failed at once with 404. The same goes for a mistyped name over a socket. Deploy a new function first, and the page that calls it after that.

### `EMBER_VERSION`

`ember deploy` binds it. A project that uploads its Worker by other means has to bind it in every version or in none.

### Files in proxy mode

- **Who:** an environment with `EMBER_FILES_MODE: "proxy"` in its `vars`.
- **Why:** the deploy makes no R2 credential there any more. One that an earlier deploy made is still valid, and nothing uses it.
- **Do, optional:** revoke it in Cloudflare.

### Better Auth's rate limits

- An app with `rateLimit.customStorage` sees new keys for seven routes. Old rows expire by themselves.
- **SAML for many customers behind one proxy address:** the `/sso/saml2/*` routes count all providers together, 100 in 10 s for each address. If that is too few, give the exact path of a provider a `rateLimit.customRules` entry.

## Once after the deploy

### Replicated tables in the push layout, with the shard catalog in buckets

- **Who:** an app with replicated tables in an environment on the **push** layout whose shard **catalog is in buckets**. To find out:
  - search the schema for `.replicated(`, and `ember.config.ts` for `@freecorps/ember-flags` and `@freecorps/ember-e2ee`, which bring replicated tables of their own. None of them: nothing to do;
  - `ember replicas migrate --env <env> --dry-run` changes nothing. Its first line says `layout push`, `layout migrating` or `layout pull`. On pull: nothing to do;
  - `ember shards directory status --env <env>` says `layout buckets (…)` or `layout global`. On global: nothing to do.
- **Why:** in that combination, a deploy that changed a replicated table asked no shard for a new copy, so some shards may still have rows as they were before it.
- **Do, once,** when 0.14 serves everything (no gradual deployment under way):

  ```sh
  curl -X POST "$URL/api/_ember/replicas/resync" -H "authorization: Bearer $EMBER_ADMIN_TOKEN" \
    -H "content-type: application/json" -d '{"all":true,"source":"global:main"}'
  ```

  Look for `"ok":true` inside `value["global:main"]`, not only at the top. It costs one copy for each shard.

### An audit log that was scrubbed

- **Who:** an app with `@freecorps/ember-audit` that has run `ember e2ee migrate … --purge-audit`.
- **Why:** the earlier run left no mark for shards that it missed.
- **Do:** when 0.14 serves everything, run the same command again, with the flags of the first run: `ember e2ee migrate --env <env> --table <table> --direction encrypt --all --purge-audit redact|delete --wait`.
- Do not delete `audit-scrubbed/` in the bucket.

### What the logs may show

- `the bookmark generation went from … to …`: once at the first call. After that only after a pause of more than 10 to 15 minutes. If it still comes at nearly every call, open an issue.
- `a token names a signing key that the last JWKS lacks`: expected right after a key rotation. If it stays, somebody sends made-up keys.
- `resyncing every target, since global:main may have been restored to an earlier time`: expected after a restore of `global:main`.
- Replication targets that were parked are tried at once, then every hour. A target that is gone for good logs one line an hour.

## What it costs

- An `Auth` object that replicates organizations or sends session events has an alarm every 30 s while it is in use, until 10 to 15 minutes after the last call: by our estimate $0.2 to $0.35 a month if it is used all day, before what the plan includes. With several Auth shards, $0.5 to $0.65 for each. Other apps have none. In return the organizations are no longer copied again after each quiet minute.
- A shard with subscribers to signed URLs wakes about once an hour.

## Rollback

0.13.5 opens what 0.14 has written. What it does not know, it leaves alone. Its own faults are back while it runs.

- **With `@freecorps/ember-audit`,** `ember deploy` refuses the old code as a schema rollback, since 0.14 gave the component a table. Pass `--allow-schema-rollback`. After a scrub (`--purge-audit`), 0.13.5 writes rows that 0.14 had held back to R2: run the scrub again after the next upgrade.
- **After a rotated auth secret:** see [above](#an-auth-secret-that-was-rotated-ember-keys-rotate---auth-secret).

## Known limits

- **A `global:main` restored outside Ember** (Cloudflare's own point-in-time restore) is noticed at the next change of a replicated table, not at once, and not if the answer to that very delivery was lost. The resync above does it by hand.
- **A shard that first registered after the point that `global:main` was restored to** is not reached by "all": `{ "shard": "<shard>", "source": "global:main" }`.
- **A restore of the Auth object to before an import, with integer ids:** import again before sign-ups open.
