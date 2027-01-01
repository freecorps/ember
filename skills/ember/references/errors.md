# Errors: what it says, why, what to do

Search this page for the code or a part of the message. `X` stands for a function (`tasks:list`), `T` for a table.

## While you write

| Message | Cause | Fix |
|---|---|---|
| `Handlers of queries and mutations must be synchronous (no async/await)` (type error) | `async` handler | Take `async` and `await` away. I/O goes in an action |
| `Property 'foo' does not exist on type` ... `api` | Codegen has not run since the function was added, or it is not exported | `npx ember codegen` |
| `X: return type contains any` (codegen warning) | A value typed `any`, often parsed JSON | Type it, or add `returns:` with a validator |
| `schema.ts must export default defineSchema(...)` | A named export, or none | `export default defineSchema({})` |
| `shard "org" is not in defineSchema({ shards })` | The kind is not declared, or misspelt | Declare it: `shards: { org: defineShard({ key: v.string() }) }` |
| `shard key argument "x" must be a required argument` | `shard: { org: "orgId" }` with no `orgId` in `args`, or an optional one | Make it a required argument |
| `error code X is defined twice with different data` | Two `defineErrors` have the same code | One `ember/errors.ts` |
| `Field kind is not a validator` | `v.object({})` where a plain object of validators is expected: `args`, and a route's `params` | `params: { id: v.id("orders") }` |
| `Object literal may only specify known properties, and 'id' does not exist in type 'GenericValidator'` | `data: { id: v.string() }` in `defineErrors` | `data: v.object({ id: v.string() })` |
| `aggregate ...: sum must be an array of fields` | `sum: "hours"` | `sum: ["hours"]`, read as `.sum.hours` |

## Shards

| Code: message | Cause | Fix |
|---|---|---|
| No error, and a list is empty | A query with no `shard:` read `global:main` | Declare `shard:` |
| `SplitSql` | A split shard cannot run raw SQL, even in a nested call | Use document reads and indexes. Keep private SQL ledgers on an unsplit shard. Catching the error cannot save the mutation. |
| `WrongShard: T is in "org" shards (.shard("org", "orgId")), and this is global:main` | A mutation with no `shard:` writes a tenant's table | Declare `shard:` on the mutation |
| `WrongShard: X runs in "org" shards, not in global:main` | An action or `ember run` called it without a shard | ``ctx.onShard(`org:${id}`).runMutation(ref, args)``, or `--shard org:acme` |
| `bad_shard: no shard "messages:send": the app declares no shard kind "messages", and the shard catalog does not list it` | A command named a shard with a typo, or with a function's name | Write `<kind>:<key>` with a kind of `defineShard`; `npx ember shards ls` lists them. `--unlisted` opens it all the same, and creates it if there is none: only for a shard that the user knows to exist (its kind was removed from the schema) |
| `WrongShard: T.orgId is "b", which belongs in org:b, not in org:a` | The document's field names another tenant | Take it from `requireMember(ctx).organizationId`, not from the arguments |
| `WrongShard: X runs in the shard of the caller's org claim (org:a), not in org:b` | `fromAuth`, and the call names another shard | Do not pass `{ shard }`; to change organization, set the active one |
| `no_shard: X runs in "org" shards: pass { shard: "org:<key>" }` | A client called a `shard: "org"` function without one | `{ shard: shards.org(id) }` |
| `no_shard: ... the token has no org claim` | Signed in with no active organization | `authClient.organization.setActive(...)` first (skill `ember-auth`) |
| `no_shard: no shard given and no defaultShard configured` | `new EmberClient` without `defaultShard` | `defaultShard: "global:main"` |
| `ReadOnlyTable: T is a replicated table: it is written only in global:main` | A write to a copy | Write it with a mutation that has no `shard` |
| `DirectoryForbidden` | `ctx.directory` in a public action | An internal action or an HTTP action |

## While it runs

| Code: message | Cause | Fix |
|---|---|---|
| `AsyncHandler: Query X returned a Promise` | An `async` handler got past the types | Make it synchronous |
| `AsyncHandler: ctx was used after its function, X, ended` | `ctx` used in a timer, a `.then()` or after an `await` | Use it only while the handler runs |
| `Unauthenticated: Not signed in` | `ctx.auth.require()`, nobody signed in | Show the sign-in page. In a job or a cron there is never a user: do not require one |
| `ValidationError: Invalid arguments for X: path: ...` | The arguments do not match `args`. Unknown fields are refused | Send what `npx ember types X` prints |
| `ValidationError: Document for T is invalid: ...` | The document does not match the schema | Fix the document, not the validator |
| `NotFound: Document ... not found` | `patch` or `delete` of an id that is not in **this shard** | `ctx.db.get(id)` first, and check the shard |
| `QueryError: Index T.name not found` | The index is not in the schema, or has another name | Add it, run codegen |
| `QueryError: withIndex(n): eq(f) must be on g` | The fields are not in the index's order, or one is skipped | Follow the index's order, or make another index |
| `QueryError: unique() found more than one document in T` | Two rows match | `.first()`, or stop the second insert |
| `QueryError: A query can only be run once` | One query object, two reads | Build it again |
| `IndexNotReady: Index T.x is still backfilling` | A new index over many rows is being filled | It ends by itself. Deploy the index first, the code that reads it after |
| `InvalidCursor` | A cursor from another query, order or index | Start again with `cursor: null` |
| `TooManyDocumentsRead`, `TooManyReads` | A scan without an index, or `collect()` of a big table | An index and `.take(n)`, or pages |
| `TooManyWrites` | Too much in one mutation; each index counts | A few hundred rows at a time; schedule the rest |
| `DocumentTooLarge` | Over 2 MiB | `v.blob()` or `v.file()` |
| `TriggerLoop` | A trigger writes what fires it again | Return when nothing changed, or `trigger(fn, { nested: false })` |
| `EnvMissing` | A declared variable has no value | `.dev.vars` in development, `ember env set` when deployed |
| `EnvNotPublic` | A query or mutation read a variable that is not in `publicEnv` | Read it in an action |
| `FunctionNotFound` | Not exported, not deployed, or an internal function called by a client | Export it; make a public function that checks the caller |
| `Unavailable: Function X is not in the version of the app that this shard runs` (`data.reason: "deploying"`, HTTP 503) | A deploy has not reached the shard yet, or two versions are in service (`--gradual`). Ember tried for 10 s; nothing ran | Call again. In a gradual deployment: finish it, or call the new function only once it is at 100% |
| `ParentNotFound`, `ChildrenExist` | `.within()`: a child without its parent in this shard, or a parent with children and `onDelete: "restrict"` | Insert the parent first; delete the children first |
| `FileInUse` | A document still names the file | Remove it from the document. The file then goes by itself |
| `MigrationRefused: Schema migration refused: ...` | The new schema does not fit the rows that are there | [deploy.md](deploy.md). In development only: ask the user before you delete `.ember/state`, their local data |

An error of the app (`defineErrors`) has `kind: "app"`; all of the above have `kind: "system"`. A client matches the first, with `@freecorps/ember-client`, by
`isError(e, api.tasks.create, "EmptyTitle")`; `isAppError(e)` is true for every error of the app. When an unexpected `Error` is thrown on the server, look at the terminal of
`ember dev`, or at `npx ember logs --errors` for a deployed one.
