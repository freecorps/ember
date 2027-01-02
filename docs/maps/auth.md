# `packages/auth`: a map of its code

Better Auth in the `Auth` Durable Object, and the Auth commands that cross three packages. Which file decides what, and where its tests are. Paths are relative
to `packages/auth`; another package's are written with its name. Each file starts with a comment that says more.

The tests: `test/*.test.ts` and `test/plugins/` in workerd, `test/node/` in plain Node (`vitest.node.config.ts`; password hashes at scrypt's N = 16 by `test/node/cheap-scrypt.ts`, at production's cost with `EMBER_TESTS_FULL=1`; `test/node/statements.ts` compiles each statement of a test database once, each time with that variable), and models with CI rows of their own
(`test/refresh-model`, `test/move-model`, `test/lineage-model`: `test:model`; `test/commands-model`: `test:model:commands`; `test/directory-model`: `test:model:directory`).
The walks over every order of a protocol's steps (`test/node/shard-refs-*orders.test.ts`, `shard-mirror-orders.test.ts`, `test/app-sync/orders.test.ts`) share `test/order-walk.ts`: a run that comes to a state met before ends there, and the orders after it are counted, not run. So a walk's `state()` has to hold all that a later step or check reads (what a waiting process was given too); `sameFutures` checks it on some walks (`test/node/order-walk.test.ts`), and each merged run goes on along one order. Neither sees memory of the product's outside its databases (a module's variable, a field that requests share, a map keyed by `sql`) that only other orders show: `EMBER_WALK_FULL=1` merges nothing and runs every order, with the same tests and counts.

## Loading

- `lazy.ts` is what the generated Worker imports: Better Auth loads on first use, and nothing light may import it (`settings.ts`, `routing.ts`, `verify-core.ts`, `minted.ts`, `stub.ts` do not). `worker.ts` is the whole of it with the Durable Object.
- `options.ts` makes the options Better Auth runs with. The app's option and plugin objects are never written: `overlay.ts` is the only way to change one (#497).
- `codegen.ts` is what the CLI reads (descriptors, reserved names, `operatorClaimProblem`, and `authTokenNotes`: a `jwtTtl` that a revocation cannot outlast); `reserved-tables.ts` is an entry that imports nothing. `todo.ts` is an option still missing (#238; the CLI's `auth-todo.ts`).

## Verifying and refreshing a token

- `verify-core.ts` and `verify.ts` (an unknown `kid`, whose fetches anyone can use up: `unknownKid`, #428, `test/node/verify-refresh.test.ts`, `test/node/remote-rotation.test.ts`); `remote.ts` for an app whose users are elsewhere (`remoteAuth`), with a brake per client address on tokens that the origin refuses in `refused-checks.ts` (#674, `test/refused-checks.test.ts`). `client-address.ts` has the rules of addresses. What a request asks and others of the isolate wait for (keys, a session's lookup in `remote-session.ts`, the fetches and the line of `worker-path.ts`) is joined by the value it publishes, on the waiter's own timers (`until`), and counts as lost after a bound: a request that ended runs nothing any more. One of those that waited asks again, and links its question to the lost one (`next`), so one that wakes after the answer takes it too.
- **Refresh on the Worker** in `refresh/` ([auth-refresh.md](../design/auth-refresh.md), and [get-session-worker.md](../design/get-session-worker.md) for `/get-session`): the grant `grant.ts`, the invalidation feed `feed.ts`, the spill filter `spill.ts`, the colo tier `colo.ts`, the Worker's path `worker-path.ts`. `test/refresh-*.test.ts` and `test/node/refresh-*.test.ts`.
- **Secret generations**: the keys follow a new auth secret at boot (`refresh/keys.ts`, D-b12). What else Better Auth encrypted (2FA secrets, OAuth tokens) moves a week later on the object's alarm: `reencrypt.ts` (#299; a boot takes the last whole look at its word for a day, so what a whole look depends on goes into `madeWith`; `test/node/secret-generations.test.ts`, `test/reencrypt.test.ts`, a sweep of its writes in `test/cut/`). A new Better Auth: look for callers of `symmetricEncrypt` that store what they write, and add them to `encryptedFields`.
- **Pre-warm** (#243): `minted.ts` (`ember.prewarm`, `tellMinted`) tells the runtime which tenant a new token is for (`test/prewarm.test.ts`).

## Auth shards

[auth-sharding.md](../design/auth-sharding.md) (#217): `ember.shards` > 1, in `shards/`. The router of the adapter is `router.ts`, the Worker's `route.ts`; uniqueness `directory.ts`, `reservations.ts` and `queues.ts`; membership `mirror.ts` and `refs.ts`; an Auth shard's boot record `boot.ts`; profile sync `app-sync.ts`. `test/shards-*.test.ts`, `test/node/shard-*.test.ts`.

An incoming directory check can record a fence at the holder outside a request or an alarm. `queryKey` in `shards/reservations.ts` arms retention from the transaction time (#1270). `test/node/directory-protocol.test.ts` walks the deadlines on two fixed clocks. `test/alarm-invariant.test.ts` checks all components sharing the alarm in workerd.

## What Ember adds to Better Auth's rows

- **How long a revocation holds**: the hook's `tokenTtl` (`worker.ts`, `lazy.ts`; in the build's settings), read by `revokeMsOf` of the runtime's `shard.ts`; `remote.ts` has none. A token whose check a revocation overtakes, and a cookie-cache value shown as one (`verify-core.ts` asks its session), with the real object: `test/plugins/revoke.test.ts`.
- **A session that ended is over for every endpoint of the object**: `sessionFromRow` and `withoutCachedSession` in `options.ts` (the cookie cache is written for the Worker, and never read in the object). `test/plugins/ended-session.test.ts` walks every endpoint the test apps have, by HTTP and by `auth.api`, so a new plugin or a new Better Auth is in it by itself (an endpoint that the sampled call does not take as far as the session fails it until it has a call of its own in `own`, or a reason in `NOT_PROVEN`); then each way a session ends, at N = 1 and 4, and what an answer may write into the cache (`#withoutRepeatedCache` in `worker.ts`), and a sign-in in a browser whose session ended elsewhere (`#withoutEndedSession`; its read is one the request can do without, the router's `aside`).
- **What never leaves the object**: `hidden.ts`. A field that a plugin's `init` hides, while rows go to the app's shards, refuses every call (`init-fields.ts`, `AuthFieldHidden`; `AUTH_HIDDEN_USER` in `own-alarm.ts`; #507, `test/plugins/init-hides.test.ts`).
- **One `member` row per person and organization** (#611): `one-member.ts`, and `import-members.ts` for an import, which also names the skipped ids that another row may have by now (`maybeAnother`, #1145) and holds `existing: "refuse"` (`refusedIds`, #1184; both: `test/plugins/import-again.test.ts`).
- **The end of a membership** clears the active organization on the person's sessions, and keeps for the organization's shard which they were (`_ember_active_org_ended`, read by `command-authority.ts`): `active-org.ts` (`test/plugins/active-org.test.ts`).
- **An integer id is never given twice**: `id-floor.ts` (`test/node/id-floor.test.ts`, `test/plugins/id-floor.test.ts`; `test/node/id-floor-walk.test.ts`, a random walk over starts, restores, clocks, rollbacks, upgrades and imports, with `id-floor-before-1145.ts` a copy of the version before; `bench/id-rate.ts`, what one object can create, which the rates are above). `canonicalInteger` of server `ids.ts` is the one rule for how one is written.
- **Session events** ([auth-commands.md](../design/auth-commands.md) §9): the option and the hook in `session-events.ts`, the triggers in `session-journal.ts` (`test/app-sync/session-events.test.ts`, a random walk over both sides; `test/plugins/session-events.test.ts`).
- **The rate limiter**: its options and the app's rules in `options.ts`, the check before a password hash in `rate-limit-check.ts` (a port of Better Auth's) and `rate-limit-precheck.ts` (the Worker's side), the storage in `shards/rate-limit.ts`, and one bucket for all values on the routes of `ONE_BUCKET` (`patternKey`, over the table of `routes.ts`; #291, `test/node/rate-limit-pattern.test.ts`: a new route with a path parameter is put on one side there). Whether the limiter is on, only the object says, never the build (#454). `test/rate-limit.test.ts`, `test/node/rate-limit-*.test.ts`, `test/node/lazy-rate-limit.test.ts`.
- **Origins**: `defineApp({ origins })` joins `trustedOrigins` in `options.ts` (`test/node/origins.test.ts`).

## Auth commands (#235)

[auth-commands.md](../design/auth-commands.md) is the design. A mutation writes to Better Auth's tables by `ctx.authCommands`; an action reads and writes them by `ctx.authAdmin`.

| Where | What |
|---|---|
| server `auth-commands.ts` | Types, routes, ids, and the tables `_ember_auth_commands` and `_ember_auth_cmd_pairs`; the engine writes the row in the mutation's transaction |
| runtime `auth-commands.ts` | The sender in the shard's alarm, per pair (`cmdSendPair`, also what a test uses) |
| `commands.ts` | `applyCommands`: exactly once by `(source, id)`, through Better Auth's database hooks (`plugin-hooks.ts` reads them without copying the app's plugins), with a deadline per command (`HookFailed`) |
| `command-classes.ts` | Whose rows a source may write, by its shard name (`ember.commands`) |
| `command-authority.ts` | The checks against stored rows, and the field lists. `ctx.authAdmin`'s reads decide by the same: change a rule there, never in a copy |
| `command-teams.ts`, `command-members.ts` | A team's memberships and count; one `member` per user and one open `invitation` per address (#585) |
| server `auth-admin.ts`, runtime `auth-admin.ts` | `ctx.authAdmin`: the checks and ids, and the calls (2 s). `runActionAs` is for a component whose attempts are jobs of their own |

The other way, from a callback of `auth.config.ts` to the app's functions: `on-shard.ts` (`onShard`, #1046), over the runtime's `outside.ts`; tests in `examples/files-auth-jobs/test/auth-callbacks.test.ts` (the real login) and `test/node/convex-test-ctx.test.ts` ("a hook that calls the app").

Tests: `auth-commands.test.ts` and `auth-admin.test.ts` in server and runtime (over a stand-in Auth); `test/plugins/commands.test.ts` (crash boundaries, hooks, a restore), `commands-shards.test.ts` (4 real Auth shards), `commands-tenant.test.ts` (every model and operation, applied and refused, at N = 1 and 4), `auth-admin.test.ts` and `auth-aliases.test.ts` there, over `tenant-world.ts`; `test/node/command-authority.test.ts` holds the lists of contracts.md.

## In a browser and on a render server

`react-start.ts` (`emberAuthReactStart`: `getToken`, once per request; `handler`, the proxy of `/api/auth/*`; `keepTokenPrivate`, which writes `no-store` last) and `react.ts` (`useBetterAuthToken`, `EmberAuthProvider`), with no Better Auth and no Worker code in either (`test/node/react-start-graph.test.ts`). In `react.ts` only an answer (a session, none, a 401) says who is signed in; a question that failed is asked again, and until then nobody is signed out. The next source of the same session is given with `samePerson` (#1056), but for one in `doubted`; another user's is given with `otherPerson` (#1122). After the last provider has left, `watch` owns what the client has (#931): it touches it only for a certain answer (`hasSaid`, or `/token` when Better Auth could not say), and never for one older than what was confirmed since (`last`, `past`), until a sign-out, a provider for which Better Auth has answered (or, of another auth client, one with its page's token), a source that is not from here, or `close()`; what the client has is `given`'s `held`. Its tests run over the real client and Better Auth's own, in `packages/convex-compat/test/auth-left.test.tsx`. `test/react-start*.test.ts`, `test/node/react*.test.ts`; the whole of it in `examples/tanstack-start`.

## `/test`: Better Auth in a `convexTest` (#242)

`test.ts` (`register(t)`, the names of `@convex-dev/better-auth/test`), over `test-auth.ts` (the database of a test on `node:sqlite`, with the Auth DO's own tables, journal and guards), `test-store.ts` (Convex's `adapter.*`), `test-commands.ts` (the Auth DO's own applier), `test-shards.ts` (`ember.shards` > 1 over one database), `test-limits.ts` (production's limits of time) and `test-todos.ts` (options that are still a `todo()`). `test/node/convex-test*.test.ts`, `test/node/test-limits.test.ts`. The harness's side is [testing.md](testing.md).
