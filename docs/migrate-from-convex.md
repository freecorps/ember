# Migrating from Convex: `ember migrate convex`

> PLAN §22 L9. Code in `packages/cli/src/migrate/`; tests in `packages/cli/test/migrate-convex.test.ts`, running against a fixture Convex app (`packages/cli/test/fixtures/convex-app/convex`) and the expected output tree (`expected/`), and in `packages/cli/test/migrate-patterns.test.ts` (each followed pattern with its negative case); local components in `src/migrate/components.ts`.

Ember follows the Convex API (D2), with one difference that touches almost every line of server code: **queries and mutations are synchronous inside** (D6). `ctx.db.get`, query chains, `ctx.runQuery`, `ctx.runMutation`, `ctx.storage.getUrl`, `ctx.scheduler.*`, `ctx.auth.getUserIdentity()`, and `ctx.meta.getTransactionMetrics()` return the value directly, not a Promise. In an app with thousands of `await ctx.db...` calls, the codemod performs that conversion mechanically and lists everything that requires a human decision.

```sh
ember migrate convex [--src convex] [--out ember | --in-place] [--dry-run] [--force] [--report report.md] [--json roots.json] [--check] [--verify]
```

- `--src` (default `convex`) and `--out` (default `ember`): copies the tree while preserving paths (the module path is the function name: `convex/lib/teams.ts` → `ember/lib/teams.ts`). A non-empty `--out` is rejected without `--force`. `--in-place` rewrites the source directory itself (delete Convex's `_generated/` first).
- `--dry-run`: analyzes and prints the report without writing anything.
- `--report file.md`: writes the report to the file and prints only the summary (without the flag, the entire report goes to stdout).
- `--json file.json`: also writes the root-cause grouping (see [The root-cause report](#the-root-cause-report)) as JSON, for scripts that track a migration.
- `--check`: exits with code 1 while there are still **manual** items (for CI to track migration progress).
- `--verify`: after writing, runs `ember codegen` and `tsc --noEmit` on the converted directory and lists any remaining errors (only for the converted files; uses the directory's `tsconfig.json`, if present).

Next: add an `ember.json` at the root with `"functionsDir"` pointing to the converted directory (`ember init` creates one), then run `ember codegen` and `tsc --noEmit`. Any leftover `await` on a value that is no longer a Promise will not break anything; the `@typescript-eslint/await-thenable` rule flags each one. A query or mutation handler that the codemod left `async` (it still awaits I/O; listed under "Needs a decision") is different: the engine refuses async handlers (`AsyncHandler`), so split it before running the migrated function.

## How it decides what becomes synchronous

It uses the TypeScript compiler API (the same dependency as codegen, without ts-morph), building a `Program` over the entire directory (and the server modules outside it, below): symbols resolve across modules, so `ctx` can have any name, `const { db } = ctx` and `const db = ctx.db` are tracked, and a `helper(ctx)` call reaches the helper's declaration even through imports. The `convex` package does not need to be installed, nor does Convex's `_generated/` need to be present: context types are recognized by name when their declaration lies outside the project, and the type checker is only consulted for an `await` that no rule covers.

**Candidates** to become synchronous:

- handlers of `query`, `internalQuery`, `mutation`, `internalMutation` (from `_generated/server`, the generics from `convex/server`, and `convex-helpers` builders: `customQuery(query, ...)`, including those imported from another module);
- any function with a parameter typed as `QueryCtx`, `MutationCtx`, `DatabaseReader`, `DatabaseWriter` (or their `Generic*` counterparts) or a type built from them (alias, `interface extends`, intersection, `Pick`/`Omit`, `{ db: DatabaseReader }`, indexed access such as `QueryCtx["db"]`, and `Parameters<typeof fn>[i]`: the type of `fn`'s parameter, or the ctx of a query/mutation handler for `[0]`);
- functions nested inside them (`.map` callbacks, closures), as well as `convex-helpers` triggers and middlewares;
- async functions that await a candidate, transitively (a helper with an opaque parameter type that only awaits converted helpers also becomes synchronous); the call can sit in a branch of a conditional, in a `Promise.all` (an element, or the callback of `.map`/`.flatMap`, inline or by name) or under `.then`. A function with an `ActionCtx` parameter never becomes one this way, and neither does a caller of a helper shared with actions (below): an untyped caller may be handed an action's ctx;
- helpers whose ctx parameter covers queries/mutations **and** actions (`QueryCtx | ActionCtx`, or an alias of such a union): see [Helpers shared with actions](#helpers-shared-with-actions);
- async functions without a ctx that await WebCrypto calls with a synchronous form, or only such functions, when every caller in the project only waits on their result (an `await`, an element of an awaited `Promise.all([...])`, or the return of an async function): see [WebCrypto](#webcrypto). When one stays async it is not reported on its own: its callers name it, as before.

**Fixed point:** every candidate starts out synchronous; any candidate that awaits (or returns) something that remains a Promise drops out: real I/O (`fetch`, `ctx.runAction`, timers, `new Promise`), a function that stays async, `Promise.allSettled`/`race`, or a value whose type is Promise (or unknown). This repeats until nothing changes, so chains of arbitrary depth and recursion resolve cleanly. A conditional is what its branches are (`await (id ? ctx.db.get(id) : null)` is synchronous); `a ?? b` (`||`, `&&`) only when `a` is a plain value, since a Promise on the left is always truthy in Convex and a document or null once synchronous. A query value is followed through a `const`, a `let` every assignment of which is a query (`let q = ...; if (x) q = q.filter(...)`), a conditional between two queries, and a synchronous helper that returns one, so `await q.collect()` and `await byTeam(ctx, id).first()` are synchronous too. A function nested inside one that dropped out drops out along with it: anything that stays async is left **exactly as it was**, for a human to split.

**In functions that become synchronous:** `await` is removed from each expression, `async` is removed, `Promise<T>`/`PromiseLike<T>` return types become `T`, `Promise.all([...])`/`Promise.all(xs.map(fn))` over synchronous values becomes the array (`await Promise.all(ids.map((id) => ctx.db.get(id)))` → `ids.map((id) => ctx.db.get(id))`), `Promise.all(xs.flatMap(fn))` too when each return of `fn` is an array literal or `.map` of synchronous values (a synchronous array returned alone would be flattened where its Promise was not, so that stays async), and `for await (const x of <query>)` becomes `for (const x of <query>.collect())` (flagged in the report: the loop reads everything up front, so a `break` does not save reads). Promise plumbing around values that became synchronous goes as well:

- `Promise.resolve(x)` → `x` where it is awaited, returned (an arrow's body included), a branch of such a conditional or an element of a `Promise.all` literal, and only when `x` is known not to be a Promise; anywhere else it stays a Promise and keeps the function async;
- `Promise.reject(e)` → `throw e` as `return Promise.reject(e)`, `await Promise.reject(e);` or an arrow's body (`=> { throw e; }`); in an expression it stays, and so does a bare `return Promise.reject(e)` in the `try` of a `try`/`catch` (the rejection skipped that catch, a `throw` would not; `return await` converts);
- `x.then(f)` → `f(x)`, `x.catch(f)` → `try { x } catch (error: any) { f(error) }`, `x.finally(f)` → `try { x } finally { f() }` (statements when the call is one, else an arrow called in place), when `x` becomes synchronous and `f` is a synchronous function, inline or by name. A callback without parameters is called without the value (`(x, f())`). Two arguments, a callback the analysis cannot see (`.catch(handlers.onError)`) or one that stays async keep the call: it is reported (`then-on-value`) or keeps the function async. So does a bare `return x.then(f)` in the `try` of a `try`/`catch`, for the same reason as `Promise.reject`.

A bare `return helper(ctx)` (not awaited) in the `try` of a `try`/`catch` converts, and is listed for review (`return-in-try`): in Convex the returned Promise's rejection skipped the catch, while the synchronous call's error reaches it.

A callback passed by name (`ids.map(load)`) counts as synchronous only when its returns are: a function that is not async but returns `fetch(...)` keeps the `Promise.all`, and its function, async.

An array held in a `const` is judged by everything that gets into it, not by how it starts: its initializer, `push`, `unshift`, `splice`, `fill`, `ps[i] = x`, and the same through another name (`const q = ps`). One value that stays a Promise (`ps.push(sendMail(to))`), or one use the analysis does not follow (the array passed to a function, returned, held in an object, exported), keeps the `Promise.all`, and its function, async, and the manual item names it: add every element in the function that awaits them, or move the I/O to an action.

**A Promise held before it is awaited** (`const p = load(ctx, id); ...; await p`, or an array of them): in Convex the load starts at the call and its result, or its error, arrives at the await; in Ember both happen at the call. The function converts when nothing can tell the two apart. Otherwise it stays async, with a manual item that says what to change:

| In the source | What happens |
| --- | --- |
| The variable is tested for whether it was started (`const p = id ? load(ctx, id) : null; return p ? await p : 0`) | A Promise is always truthy, a document that is `null` is not: the empty value becomes `undefined` and the tests `=== undefined`/`!== undefined`. What the load answers comes from its type, or from its own `return`s. When it can be `undefined`, or cannot be told, the variable holds a box where it was started: `const p = id ? { value: load(ctx, id) } : null; return p ? p.value : 0`. Nothing changes when the result is always an object. Manual when it takes what another variable holds, or a value that may be empty or not. |
| A `try` around the await and not the call, or a `.catch` on the variable | Manual: the error would be thrown at the call. Put the call where its result is awaited, in the same `try`. |
| A write between the call and the await | Manual when it writes a table that a later step of the load reads (or the load's later steps write one used in between), or when the analysis cannot tell. A load of one step, or other tables, converts: Convex had issued the first step at the call. |
| `Promise.all` of writes in a `try`/`catch` (here or in a caller) that lets the mutation go on | In Convex the other elements' writes had started and stay; one after another, those past the failure would not run. It becomes `runAll(ids.map((id) => () => ctx.db.delete(id)))` (`@freecorps/ember-server`), which runs every element and throws the first error at the end. A `catch` that always rethrows needs none of it, since everything is undone either way. Manual when the two would differ (below). |

It is listed for review (`run-all`) where someone could tell the order apart: an element goes on after its first step in a table that what follows the `catch` uses too, or the `catch` looks at the error (more than `console.error(e)`) and an element has more than one step or throws one of its own. In Convex the elements still running went on beside the code after the `catch`, in no order to rely on; `runAll` ends every one of them first, and its error is the first in the order of the list, not in time.

Where no order explains what `runAll` would do, the function stays async, with a manual item that says which of these it is. Catch per element inside the callback, or rethrow:

- an element changes a variable outside it after its first step (`deleted++`, `done.push(id)`), or may throw before it is a Promise;
- the list is not made inside the `Promise.all`, one of its Promises started before it, or its callback is not one the analysis can see;
- the Promise is handed to a function that may catch it.

The same holds for a `let` that is given Promises (`let p; if (a) p = load(ctx, id)`), whose every assignment is followed.

**Helpers that run a function they are given** (`asyncMap(list, fn)`, `eachRow(ctx, fn)`, a loader passed as a parameter): one without a ctx becomes synchronous for the calls that hand it synchronous functions, in place when that is every call, else as a copy (`<name>Sync`, listed as `sync-twin`) next to the original, which the calls with real I/O keep. One with a query or mutation ctx has no copy: a single call that hands it I/O keeps it, and its callers, async. convex-helpers' `asyncMap(list, fn)` becomes `Array.from(list, fn)`, and its import goes with its last use.

**A cache of Promises** (`const cache = new Map<Id<"users">, Promise<Doc<"users"> | null>>()`, filled as it is asked) becomes a cache of results when every use of it is seen and every load put in it is synchronous. It may be a `const` of the function, live in a factory (`const load = loader(ctx)`, also one of the functions of an object it returns), be handed to project functions or returned by one, or be kept per call in a module-level `WeakMap` keyed by `ctx` or `ctx.db` (each call of a function has its own of both, a nested `ctx.runQuery` and a component's function too). It may also be a field of an object made for the call and handed down (`type Caches = { users: Map<Id<"users">, Promise<User>>; org?: Promise<Org> }`, `caches?.users.get(id)`): each field is a cache of its own, one that holds a single Promise too, its type is rewritten with it, and one that has to stay does not keep the others. The object may come from an async helper (`await build(ctx, await boundary(ctx))`), and its type be `Pick<Caches, "users">` or `Caches["users"]`. A helper that is given the map and the load (`memo(caches.users, id, () => load(ctx, id))`) converts when every call hands it a synchronous load. One slot works the same way (`let pending; const get = () => (pending ??= load(ctx))`).

- A cached `null` still counts as cached: `if (!p)` becomes `if (p === undefined)`, `cache.get(key) ?? load(key)` becomes `cache.has(key) ? … : load(key)`, `const hit = cache.get(key); if (hit) return hit` asks `cache.has(key)` too where the result can be `undefined` or has no known type, `cache.get(key)!` becomes `cache.get(key) as Doc<"users"> | null` (the `!` would now say that it is not null). A result that is always an object keeps its tests.
- A cache in a mutation keeps answering what it read first, after a write to the same row too, as in Convex. Read again without the cache where the new row is meant.
- `Promise.all(cache.values())` becomes `[...cache.values()]`.

What stays as it was, each with one manual item (and one root) for the cache, however many places read it:

| In the app | What to do |
| --- | --- |
| **A module-level cache not keyed by `ctx`, of Promises or of plain documents, a field of one or the signed-in identity** (`const cache = new Map<Id<"users">, Doc<"users">>()`, `let settings`) | One isolate serves several shards, so one tenant's rows could answer another's call. Make the cache inside the function, or key a module-level `WeakMap` by `ctx`. A copy of a module-level constant that only the function changes (`let left = LIMIT; left -= n`) is no state. The same for what lives as long: a static field, a field of an object made at module level, `globalThis.x`, the cache of a factory called there (`const getUser = memoize(...)`). The functions that touch it stay async, which Ember refuses, so the app cannot run with it by accident. A value computed from its key alone (`cache.set(source, new RegExp(source))`) is left alone |
| A module-level `WeakMap` keyed by `ctx` or `ctx.db`, used by a trigger | In Convex each change that fires a trigger has a `ctx` of its own; in Ember the triggers of a mutation share one, so a change would be answered with what an earlier one read. Read without the cache in the trigger |
| A result that can be `undefined`, or whose type is not known, in a field that holds one Promise, or asked for after the cache or the key may have changed | Ask `cache.has(key)`, or keep a `loaded` flag next to a field |
| A cache made by a factory that is handed over (`const RUNS = { a: createRun }`) | Not every call can be followed: call the factory by its name in the function that uses what it makes |
| `.finally(() => cache.delete(key))` | Remove it: the load would end before it is put in the cache, and the cache lives as long as the call |
| A factory that is handed the load (`memoize((id) => load(ctx, id))`) | Hand it the `ctx` and call the load there by its name (`const load = loader(ctx)`) |
| An entry used as a mark while its own load runs (`if (cache.has(id)) return …` in a load that asks for itself) | The entry is there only once the load ends: keep the marks in a `Set` of their own |
| A failed load that is caught and then found in the cache (`cache.has(id)`, `cache.size`) | The entry of a load that throws is never written: keep the failure yourself |
| A queue or a lock (`before.then(work)`, `tail = tail.then(work)`) | Run the work directly: a query or a mutation runs alone in its shard |
| A cache or a Promise in a class; in an object that is used in a way the analysis does not follow (`Object.values(caches)`, `caches[key]`, `this.users`, handed to a library), or of a type taken apart by keys that are not written there (`Pick<Caches, Key>`) | A `const` of the function, or a closure; use each field by its name |
| A load started outside the `try` it is awaited in; a write between the two that a later step of the load reads | As for a held Promise (the table above) |
| A failed load that the mutation catches and asks for again, when something it reads is written | Convex answers with the same error, and Ember would load again: let the error end the mutation, or keep the failure yourself |
| `Promise.allSettled` | A `try`/`catch` inside the callback, and `Promise.all` |
| `Promise.race`, `Promise.any` | Await the one you need, or do it in an action |

**Elements that share a row.** In `Promise.all(ids.map(fn))` Convex starts every element at once, so all of them can read a row before any writes it, and all but one write is lost. In Ember they run one after another, each seeing the one before. When `fn` reads a row that does not come from its element, in a table it also writes, the call converts and is listed for review (`parallel-writes`).

The declared type of a variable that held Promises loses its `Promise` (`const ps: Promise<Doc>[] = []` → `Doc[]`).

**Never touches** `action`, `internalAction`, or `httpAction` (nor anything inside them): I/O is allowed there and `ctx.runQuery`/`runMutation` remain async.

### Helpers shared with actions

A helper such as `requireUser(ctx: QueryCtx | MutationCtx | ActionCtx)` cannot be rewritten in place: in Ember `ctx.auth.getUserIdentity()` returns the value in queries and mutations and a Promise in actions. When it could be synchronous (the fixed point treats it like any other candidate) and synchronous code calls it, the codemod adds a **synchronous copy** right after it, `requireUserSync`, whose ctx type drops the action members (`QueryCtx | MutationCtx`; an alias becomes `Exclude<AnyCtx, { runAction: unknown }>`), and renames the references in queries and mutations to the copy, adding the import where a module imported the original (`import { requireUser }` gains `requireUserSync`; `import { requireUser as need }` gains `requireUserSync as needSync`; `auth.requireUser(ctx)` becomes `auth.requireUserSync(ctx)`; a name none of whose uses is left in the module leaves the import). Actions and other async code keep the original, which changes only where every Ember function needs it (`ConvexError` → `errors.X`, imports): the synchronous edits (`async`, `await`, `Promise<T>`) and synchronous-code findings (`upload-url`) apply to the copy alone. A copy that calls another such helper calls that one's copy. The report lists each copy under "To review" (`sync-twin`) with the lines duplicated and the call sites that use it: the two must be kept in step, or merged by hand.

No copy is made, and the helper is reported as before (`mixed-ctx`, with the reason), when: it is not a named top-level function or `const`; it inspects its ctx beyond reading members and passing it on (`"db" in ctx`, a comparison: narrowing the type would change the code); it is a default export, re-exported (`export { f } from`, `export { f as g }`) or named in a form the copy's name cannot replace; or the copy would still be async (it awaits I/O: the reasons are listed). A helper that only actions or async code call needs no change and is not reported.

### WebCrypto

Queries and mutations cannot await WebCrypto. `@freecorps/ember-server` exports the synchronous `sha256(bytes)` and `hmacSha256(key, message)` (both return a `Uint8Array`), and the codemod uses them where the result is the same:

- `await crypto.subtle.digest("SHA-256", bytes)` → `sha256(bytes)`;
- `const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, extractable, ["sign"])` → `const key = bytes`, when the key is used only as the key of `await crypto.subtle.sign("HMAC", key, data)` in the same function, which becomes `hmacSha256(key, data)`.

Only when the inputs are typed as bytes (`Uint8Array`, `Buffer`) and the result, an `ArrayBuffer` in WebCrypto and a `Uint8Array` here, is read only through `new Uint8Array(x)` or `x.byteLength` (directly or through a `const`): returning it, `Array.from(x)`, a `DataView`, another algorithm (`SHA-1`, `SHA-512`), a key with a `length`, a key also used by `verify` or anything else keeps the call, and its function async, with the call named in the report. The import is added as `sha256`, or `emberSha256` when the file already uses the name. A helper made synchronous this way is listed under info (`sync-helper`): every caller in the functions folder waited on it, and a caller elsewhere that uses its result as a Promise must await it.

## What else is rewritten

| Convex | Ember |
|---|---|
| `import { ... } from "convex/server" \| "convex/values"` | `@freecorps/ember-server`; renamed identifiers are imported as `Ember as Convex` (`QueryCtx as GenericQueryCtx`, `Identity as UserIdentity`, `DataModelFromSchema as DataModelFromSchemaDefinition`...), so the rest of the file stays unchanged; validator types (`Validator`, `PropertyValidators`, `ObjectType`, `VString`, `VObject`, `VUnion`...) come from `@freecorps/ember-values`; names with no equivalent stay in the original import and are added to the report |
| `DataModel` from `_generated/dataModel`, `components` from `_generated/api` | from `_generated/server` (all other `_generated` names are the same: `Id`, `Doc`, `QueryCtx`, `MutationCtx`, `ActionCtx`, `DatabaseReader/Writer`, `api`, `internal`) |
| `ctx.db.get("table", id)`, `patch/replace/delete` with table first | `ctx.db.get(id)` etc. |
| `ctx.db.system.get(id)` / `("_storage", id)` for files | `ctx.storage.getMetadata(id)` (same fields as `_storage`; `sha256` in hex) |
| `ctx.db.system.get("_scheduled_functions", id)`, `.query("_scheduled_functions").collect()` | `ctx.scheduler.get(id)`, `ctx.scheduler.list({ limit: 1000 })` (L7; max per call, no cursor: Convex returned all of them, so it goes into the report for review; other chains over `_scheduled_functions` and `_storage` go into the report) |
| `await ctx.meta.getTransactionMetrics()` (queries, mutations) | `ctx.meta.getTransactionMetrics()`, synchronous, the same shape (`bytesRead`, `bytesWritten`, `databaseQueries`, `documentsRead`, `documentsWritten`, `functionsScheduled`, `scheduledFunctionArgsBytes`, each `{ used, remaining }`), so a helper that sizes a batch on `bytesRead.remaining` ports unchanged minus the `await`. Differences: `remaining` is `Infinity` for what Ember does not limit (`databaseQueries`, `documentsWritten`, `functionsScheduled`, `scheduledFunctionArgsBytes`); Convex's file counters are absent; Ember adds `rowsRead` and `rowsWritten` (its SQLite row limits); bytes are counted as stored (contracts.md "Per-transaction limits") |
| `.paginate({ ...paginationOpts, maximumBytesRead, maximumRowsRead })` | unchanged: the engine honours both (#465) and also ends a page within the transaction's remaining `bytesRead`, with `isDone: false` and a cursor at the last document returned. Differences: `maximumBytesRead` counts the documents the page keeps (after `.filter()`), not what enters the pipeline before filters; no `pageStatus`/`splitCursor` (an early-ended page is just shorter, and `usePaginatedQuery` goes on from its cursor); a single document larger than what is left throws `TooManyBytesRead`. |
| `validator.kind`, `.fields`, `.members`, `.element`, `.key`, `.value`, `.tableName`, `.isOptional`; `schema.doc("t")`, `schema.id("t")`, `schema.tables.t.export()` | unchanged (#245): they answer as on Convex, so code that walks the schema keeps visiting every table. `v.file()` (which replaces `v.id("_storage")`) has the kind `"file"`: code that looks for storage ids by `tableName === "_storage"` must look for that kind. Sparse indexes (Ember only) are under `sparseIndexes`, not `indexes` |
| `defineTable(v.union(v.object(A), v.object(B)))` (union tables) | unchanged (#245, docs/design/union-tables.md): `Doc<"t">` is the union of the variants and narrows as on Convex. Each field name needs one type across the variants (literal discriminators merge), or `ember codegen` fails naming the table, the field and the variants. `.e2ee()` is not available on such a table |
| `v.id("_storage")`, `Id<"_storage">`, `Doc<"_storage">` | `v.file()` (file refcounting tracks `v.file()` fields), `FileId`, `FileMetadata` |
| `v.id("_scheduled_functions")`, `Id<"_scheduled_functions">` | `v.string()`, `string` |
| `v.record(keys, values)`, `v.bigint()` | `v.record(values)` (keys that were not `v.string()` go into the report; where they were ids, code that walks validators no longer finds their table through `.key`, so check those records by hand), `v.int64()` |
| `throw new ConvexError("NOT_FOUND")`, `new ConvexError({ code: "not-found", ... })` | `throw errors.NotFound(payload)`, with a generated `ember/errors.ts`: a `defineErrors` containing each distinct code in PascalCase, `data: v.any() /* refine */`, and a message extracted from the payload. The payload is the same one Convex threw, so clients reading `error.data` keep working unchanged. Without a literal code (template, variable) → `errors.AppError(payload)`, listed for review |
| `e instanceof ConvexError` | `isAppError(e)`; `ConvexError` still used as a type becomes `AppError` |
| `cronJobs()`, `{ hourUTC, minuteUTC }`, `dayOfWeek: "monday"`, `interval({ seconds: 300 })` | `cronJobs({ shard: "global:main" })`, `{ hour, minute }` (default timezone UTC, as in Convex), `dayOfWeek: 1`, `{ minutes: 5 }` (seconds that do not divide into whole minutes → report) |
| `convex-helpers` `Triggers`: `triggers.register("t", fn)` + `customMutation(mutation, customCtx(triggers.wrapDB))` | `export const tTrigger = (ctx: TriggerCtx, change: Change<"t">) => ...` in the same module, generated `ember/triggers.ts` with `defineTriggers({ t: [tTrigger] })`, and the builder reverts to `mutation` (triggers are native, L2) |
| `customQuery(query, customCtx(fn))`, `customQuery(query, { args, input })` | `query.use((ctx) => ({ ctx: fn(ctx) }))`, `query.use({ args, handler })` (the returned `ctx` is merged into the incoming ctx, `{ ...ctx, ...returned }` just like `customCtx`, so `ctx.db` and `ctx.auth` remain; from `{ args, input }` only the returned `ctx` is used and the handler receives all arguments) |
| `import ... from "convex-test"` | `@freecorps/ember-testing/convex-test` (L8) |

`schema.ts`, `crons.ts`, and `http.ts` go through the same rules (imports, validators). `auth.config.ts` (Convex providers) and `convex.config.ts` (components) are **not** copied: in Ember, the former is Better Auth (`defineAuth`; generated from the app's options when it uses `@convex-dev/better-auth`, see "Better Auth" below) and the latter is `ember.config.ts` (`defineApp().use(...)`). Non-code files are copied as-is.

**Server modules outside the folder (#238).** An app may keep server code beside `convex/` (`../backend/access.ts`), imported by its functions and importing `convex/` back. The codemod follows the imports out of the folder (relative ones and tsconfig `paths`, with the `tsconfig.json` nearest to the file, as Convex's bundler does; `import type` counts) and converts each module that reaches Convex into a copy, by the same rules as the folder's own (code: `migrate/outside.ts`; tests: `test/migrate-outside.test.ts`):

- *Reaches Convex*: it imports `convex/*`, `convex-helpers`, `@convex-dev/*`, `_generated` or a module of the folder, itself or through other modules outside. `convex/react`, `convex/browser` and other clients do not count by themselves.
- *Where the copy goes*: `ember/_server/<its path in the project>`, so files of one name do not collide. `ember codegen` skips every name that starts with `_`: a function defined there is one of the app only when a module of `ember/` exports it, as in Convex. The project's root is the nearest folder above the functions with a `package.json`.
- *Plain code* stays where it is. The imports of it stay too, or are written again when the output is not next to `convex/`.
- **The original is never changed**, since a front end may import it too: from then on there are two copies of that source, and an `outside-module` item (to review) says so for each. Findings name the original and its line. One that held nothing but Better Auth's setup has no copy: it is in `auth.config.ts`.
- What only a test, a `*.config.ts` or a local component imports is not copied. (`convex.config.ts` and `auth.config.ts` are not converted either.)
- Manual (`outside-import`): an import that names no file; a module of another package, or outside the project, that reaches Convex; and `import()` or `require()` of a module that is not converted, or of an expression. The import is left as it was, so it still loads the old code.

**Routes on Ember's own paths (#238).** `http.route` refuses the paths Ember's Worker serves itself (`/health`, `/ws`, `/api/query`, `/api/mutation`, `/api/action`, and what is under `/api/storage/`, `/api/_ember/` and `/api/auth/`), and one of them would stop codegen for the whole `http.ts`. A route there that only hands the request to Better Auth (`createAuth(ctx).handler(request)`) is removed, as `registerRoutes` is. Any other is an endpoint of the app: a manual item (`reserved-route`), commented out where it was, and nothing answers for it until you give it another path. A path that is not a literal or a constant is left as it is. Code: `migrate/routes.ts`.

**App tables named like Better Auth's (#238).** With `auth.config.ts`, `ember codegen` refuses a schema whose table has the name of a Better Auth model (`member`, `subscription`, `team`: the list is ember-auth's `RESERVED_AUTH_TABLES`, plugins that are off included) or a `modelName` of the app's own options. In Convex the component had tables of its own, so an app could have one. Each is a manual item (`reserved-table`): rename the table and its uses. It is not renamed for you, since its rows have to follow: `ember import convex` takes them by the name in the snapshot, so rename the table's folder in the zip and its line in `_tables/documents.jsonl`. An app without Better Auth keeps the name. Code: `migrate/reserved-tables.ts`.

**Env vars (#245).** `convex.config.ts`'s `defineApp({ env: { ... } })` moves into a generated `ember.config.ts` (`defineApp({ env })`, validators as written; a helper the block uses is flagged `app-env-helper`), and `import { env } from "./_generated/server"` keeps working: Ember's `_generated/server` exports a module-level `env` typed like an action's `ctx.env`, checked on read (`EnvMissing`). Ember lets queries and mutations read only the vars listed in `defineApp({ publicEnv })` (any other read there throws `EnvNotPublic`: a query's result reaches clients); Convex allowed every read, so the codemod lists in `publicEnv` the declared vars a query or mutation definition reads, and each read is under "To review" (`env-in-query`): remove a secret from the list and read it in an action. A read of an undeclared var there is flagged too. Convex's platform vars (`CONVEX_SITE_URL`, `CONVEX_CLOUD_URL`: its generated `Env` always has them) have no Ember equivalent: each read is a manual item (`convex-platform-env`), to replace with a var of the app's own. `convex.config.ts` stays a manual item only when it also installs components (`app.use(...)`).

**Conditional crons.** `crons.ts` is evaluated twice: by the codegen `ember deploy` runs, in Node with the shell's environment (`process.env`, and the module-level `env`, where a var the shell lacks reads as `""`), which decides the Worker's Cron Trigger schedule; and in the Worker at isolate start, with the Worker's vars (`process.env` holds them under `nodejs_compat`), which decides which crons run. A cron registered on a condition (`if (process.env.X === "1") crons.daily(...)`, as Convex apps do at push time) needs the condition to hold in both places: set the var in the shell that runs `ember deploy` as well as with `ember env set`, or register the cron unconditionally and test the var in its handler. A cron the Worker has but the deploy did not see runs only when a trigger scheduled for other crons wakes the Worker at its minute, and never when it is the only one.

**Local components.** A folder of the functions directory with a `convex.config.ts` of its own (`defineComponent("name")`) is a Convex component with its own schema and functions: it is **not** converted nor copied (its files are listed as skipped) and is reported once (`local-component`, manual) under the name the app reaches it by (the root config's `app.use(x, { name })`, else `defineComponent`'s name, else the folder's). Every reference to it in the app (`ctx.runQuery(components.<name>.<module>.<fn>, ...)`, or the component handed to other code) is listed under "To review" (`component-call`) with its target: the function, its kind, file and line. A query can move into an app helper (a synchronous function over `ctx.db`, its tables in `ember/schema.ts`) called instead; anything else means porting the folder as an Ember component (`defineComponent`, contracts.md "Components") or moving its functions and tables into the app.

**Crons that should not stay crons.** A Convex deployment holds every tenant, so a cron sees all rows; in Ember each tenant is a shard, and a cron kept on `global:main` reads that shard alone. The codemod converts `crons.ts` as above and then says, in the report's "Crons" section, what each cron becomes with [due indexes](design/due-indexes.md). It only suggests: the schema and the handlers are not touched.

| Class | Recognized by | Suggested |
|---|---|---|
| Sweep (`due-index`, manual) | an index range that ends at the clock (`q.eq("state", "leased").lt("leaseExpiresAt", Date.now())`), in the handler or in what it calls, runs or schedules, over rows the handler then writes or hands on | the `.index(...).due(...)` lines (literal equalities as `where`, a subtracted constant as `after`, `.take(n)` as `batch`, the cron's period as `coalesceMs`, at most 1 h) and the handler over `dueArgs(table)`; when it does I/O per row, an action's job as the lease (`{ leaseJob }`) |
| Scan (`due-index`, to review) | the same comparison in the `.filter()` of a full scan | the index to add, then the same |
| Per-tenant schedule (`due-schedule`, manual) | runs or schedules a function for every row of a table of tenants (`.collect()`, or pages the function continues itself), with that row's id or the field that names the tenant | a settings row per tenant with its next run, `.due()` on it, and a handler that sets the next time from the cron's schedule (`nextCronMatch(parseCron(...), now, "UTC")`) |
| Kept on `global:main` | everything else | nothing: one line says why (no range on `Date.now()`, a window ahead of now, a retention read from a row or a tenant's policy, a read model over several tables, an equality that is not a literal, a handler that was not found...) |

How a handler is read:

- **With the arguments the cron passes.** One it leaves out is `undefined`, so `args.cutoff ?? Date.now()` is the clock and an `if (input.orgId) { ...; return }` in a shared helper is not taken. A condition that cannot be decided leaves both branches in play, and arguments that a custom function builder may add stay unknown. A builder that only wraps the ctx adds none: `customCtx(...)`, or `{ args: {}, input }` where every return of `input` has a literal `args: {}`.
- **Once per value of a loop over constants.** `for (const state of ["leased", "running"])` (also a module `const`, an imported one, `.map`, `.flatMap`, `.forEach`) is one sweep per value: a copy of the index with its own `.due()` for each, and one handler for all.
- **Tenants need evidence.** An equality on the id of a row of another table being iterated (`q.eq("orgId", org._id)` for each `org`) is the tenant: the suggested index leaves it out, since the shard is the tenant. So is an equality on a field of that row with the same name on both sides (`q.eq("orgKey", settings.orgKey)`), or one the app looks a single row up by. In a fan-out, a table counts as one row per tenant when another table holds its id (`v.id("orgs")`), when the function that is run reads another table by the value it is given, or when the app reads the table one row at a time by that field (`.withIndex(...)` with `.unique()` or `.first()`). A read of several rows by that field counts against it, except when the app also uses `.unique()` by exactly that field, which already says that there is one. A page of jobs, scheduled one by one, is a queue and stays global.

A fan-out that skips rows in code is still a per-tenant schedule; a skip by the tenant's local hour becomes the next time in that row's own time zone, and the suggestion says so. What the codemod could not read (a schedule that is not a literal, an argument that is not one) is left as a hole that does not compile, or that throws when the module loads, never as a default.

An index has one `.due()`, so a second sweep over it gets a copy of the index. Convex's `lt` also matches rows where an optional field is absent, and `.due()` never delivers those: the suggestion says so when it applies. A handler is read statically and nothing is guessed: check the crons listed under "Crons kept on global:main" too, above all in an app that builds its functions or index ranges dynamically.

## Better Auth

An app that uses `@convex-dev/better-auth` (#238), packaged (`app.use(betterAuth)`) or as a "local install" (its own component folder with `convex.config.ts`, `schema.ts`, `adapter.ts`, `auth.ts`), is converted to Ember's own Better Auth. Code: `migrate/better-auth.ts` (the rules), `auth-config.ts` (the options), `auth-compat.ts` (the generated helpers), `auth-fields.ts` and `component-version.ts` (what a converted write may set, and what the installed component did); tests: `packages/cli/test/migrate-better-auth.test.ts` over `test/fixtures/convex-better-auth`, `migrate-better-auth-closed.test.ts`, `migrate-better-auth-options.test.ts` and `migrate-better-auth-writes.test.ts`.

The name the component is installed as (`app.use(betterAuth, { name })`) is read from a literal, a constant of `convex.config.ts` or a shorthand (options held by a constant, only when `use` is the one place that names it). One that is not in that file is a manual item (`convex-config`) and is not guessed: only the `components.<name>` given to `createClient` is converted then.

**The rule for what does not convert.** Something access depends on that the codemod cannot carry over makes the converted app **fail closed**, and is a manual item: never dropped with a note, weakened, or left to a type error, since an app can be deployed past those.

Generated files, yours to edit:

- **`auth.config.ts`**: `defineAuth({ ... })` with the options object that had `database: authComponent.adapter(ctx)`. Left out, because Ember provides them: `database`, `baseURL`, `secret`, `secondaryStorage`, the `convex()` and `crossDomain()` plugins. `process.env.X` is read from the factory's `env`, and the constants and imports the options need come along; Better Auth's plugins are imported from `@freecorps/ember-auth/plugins`, at the version Ember runs. With the `organization()` plugin it also sets `ember: { replicate: { organization: true } }`, plus a compound index (`ember.replicate.<model>.indexes`, contracts.md) where a converted read would go through every member or every invitation of an organization. The options are followed from that object to `betterAuth()`: through constants, spreads, conditions and functions that only return them. What cannot move is a manual item (`auth-config`), and:
  - a callback that uses `ctx`, or a hook (`databaseHooks`, `hooks`) of any form, becomes a function that calls `todo("…")` (below). It throws where Better Auth calls it, which does not always refuse what the callback guarded: an `after` hook runs once the row is written, and the error of a `sendVerificationEmail` is only logged. So `ember deploy` refuses while the built Worker has one, and names the lines. `ember codegen` does not run a callback, so it has no warning for it, and neither have the commands that check before they build (`ember deploy --preflight`, `ember replicas migrate`, `ember shards directory migrate`);
  - any other option or plugin, and anything done to the options on the way (`options.x = …`, `{ ...createAuthOptions(ctx), ...hardening }`, `harden(options)`, a constant that changes after it is made, a second set of options, a trigger that can throw), becomes `todo("…")` of `@freecorps/ember-auth` (contracts.md, "Auth"). `ember codegen` warns about each and writes the rest of the types, without the tables of a plugin that is missing; `ember deploy` refuses before it touches the account; and a Worker built any other way throws as it loads the file. Port the option, then remove its `todo`. `appName`, `logger` and `telemetry` are only left out;
  - `process.env.NODE_ENV` and `CONVEX_*`, which only Convex sets, become a `todo` too, in a module the options import as well;
  - a module the options import is carried when it, and what it imports, is plain code. It may read variables by itself, as `process.env.NAME` or as `env.NAME` of `_generated/server`: the Auth Durable Object has the Worker's variables in both (`packages/cli/test/auth-module-env.test.ts`). With a compatibility date before 2025-04-01 a module reads none of them as it loads, so the generated file then checks that and throws. A computed name, the object handed on, and any other use of `process`, `globalThis` or `import.meta` are not carried;
  - the statements a function runs before it returns the options are one manual item for the function, with each one's line. A function that only **runs** a Better Auth instance (`const auth = betterAuth(createAuthOptions(ctx)); await auth.handler(request)`) makes no options: it is one `auth-api` item, and throws until its callers use the route;
  - Better Auth's own `jwt()` is left out, since Ember adds it (and refuses a second one), however the list makes it: a constant, a function, a block that returns it. A string `expirationTime` becomes `ember.jwtTtl`. Anything else the app set in it or changed on it (payload, issuer, audience, key rotation) is one manual item with a `todo`. A plugin of the list whose maker cannot be told, and the same plugin a second time, are not carried either;
  - when a plugin's code is not in sight, the report asks whether `organization()` is on;
  - `session.cookieCache` is left out (Convex's plugin turned it off), and `convex()`'s `jwtExpirationSeconds` becomes `ember.jwtTtl`. Its `definePayload` becomes an `ember.claims` that throws.
- **`authCompat.ts`**: only the helpers the output uses, with the component's names and shapes. A row's `_id` is still its Better Auth id.
- **`notConverted.ts`**: only when something is left. A name whose module is gone stands for a value that throws when it is called or read into, so every module still loads and `ember codegen` runs. Where a function only tests, compares, passes or returns it (`if (!SKIP_CHECKS)`), `throwNotConverted("SKIP_CHECKS")` takes its place, and a module's constant made from one is one too. Each is a manual item.

| Convex | Ember |
|---|---|
| `await authComponent.getAuthUser(ctx)`, `safeGetAuthUser(ctx)` in a query or a mutation | the same names from `authCompat.ts`, synchronous, over `ctx.auth.user()`: the first throws `errors.Unauthenticated`, the second answers `undefined`. A helper that only forwards to them becomes synchronous, and so does what awaited it. Without organizations the shards have no copy of the users: they answer from the token's claims, and reading a field the claims do not have throws |
| the same in an action | `ctx.authAdmin.user.findOne` with the caller's id |
| `ctx.runQuery(components.betterAuth.adapter.findOne \| findMany, ...)` in a query or a mutation | `authCopyFindOne(ctx, "member", { userId }, { organizationId })` or `authCopyFindPage(...)` of `authCompat.ts`, a read of the shard's copy (`auth:<model>`), when the rules below hold |
| the same in an action | `ctx.authAdmin.<model>.findOne` or `findMany` (at most 999 rows a call) |
| `await ctx.runMutation(components.betterAuth.adapter.create \| updateOne \| deleteOne \| deleteMany, { input })` in a mutation | `authCommands(ctx, "<model>").create \| update \| delete \| deleteMany(...)` of `authCompat.ts` (`ctx.authCommands`, behind a check of the shard), with a `// TODO(ember): onComplete` note, when the rules below hold |
| the same in an action | `ctx.authAdmin.<model>`, through `authCreate`, `authUpdateOne`, `authDeleteOne` and `authDeleteMany` of `authCompat.ts`, which answer what the component did (`_id`; for an update that matched no row, an error up to version 0.12.7 of the component and null from 0.13.0). The two deletes answer nothing: one whose result is used stays, manual |
| `authComponent.getAnyUserById(ctx, id)` | the same name: the shard's copy in a query or a mutation (without organizations it throws there, manual), `ctx.authAdmin` in an action |
| `createClient`, `createAuthOptions`, `createAuth`, `authComponent.registerRoutes(http, createAuth)`, `triggersApi()` | removed (the Worker serves `/api/auth/*`). `clientApi()`'s `getAuthUser` becomes a query |
| `createClient({ triggers })` | `export const authTriggers`, synchronous handlers that **nothing calls yet**: each model is a manual item (`auth-trigger`) with the line that wires it. `user`: `internal.users.sync`. `member`, `organization`, `invitation`, `team`, `teamMember`: `defineTriggers({ "auth:member": authTrigger<"auth:member">(authTriggers.member) })`. `session` and `subscription` have no trigger yet (#235, slices 5 and 6) |
| `GenericCtx<DataModel>`, the local component's `Doc<"member">` and `Id<"member">` | `QueryCtx \| MutationCtx \| ActionCtx`, `AuthDoc<"member">`, `string` |
| an import from the local component's folder | a module with no Convex code (roles, permissions, constants) stays where it is; any other is a manual item (`auth-import`) |

**Which reads convert.** In a query or a mutation: a literal copied model; a literal `where` of equalities joined by AND, no field twice; and a field that names one organization's rows (`organizationId`, `teamId`, `_id`), because a shard has only its own organization's: it cannot say whether a `slug` or an `email` it does not have belongs to another. No `select`, `sortBy`, `offset`, `join`, cursor in an action, or spread. A read goes by an index every copied table has and filters the rest, so a membership check (`organizationId` and `userId`: one user's rows) never waits on an index still being built; only an equality beside `organizationId` alone on `member` or `invitation` (all the owners, the pending invitations) gets a compound index, and its finding says so. The component and its client are followed through constants, destructuring, exports and default exports. Anything else stays as it was, and every reference that nothing converted is reported (`auth-adapter`, manual) with the call that replaces it.

**Which writes convert.** A literal model that Auth commands write (`user`, `organization`, `member`, `invitation`, `team`, `teamMember`, `organizationRole`, `subscription`, and `session` but for creating one) and that the app's plugins have; data whose field names are all in sight (an inline object, conditional spreads included; not a variable, whose type may leave fields out), each one Better Auth has with those plugins and the app's `additionalFields`, without the row's id, without what Better Auth sets itself in an organization's rows (`input: false`: `team.memberCount`, `teamMember.membershipKey`), and for an update without the field that places the row (`organizationId`, `teamId`, `userId`, `referenceId`: a row never moves); a `where` of equalities that names one row's place whatever the number of Auth shards ([auth-commands.md](design/auth-commands.md) §4.2: the row's `_id`, a user's `email`, an organization's `slug`; for `deleteMany`, the one owner). `deleteMany` converts only where Convex's one page held every row that matches, since Ember's deletes them all: a `where` with `organizationId` and `userId` on `member` (`teamId` and `userId` on `teamMember`), and a page that is just `{ cursor: null, numItems: 100 }` or larger, written out. Any other is a manual item, whatever its size (all of a user's sessions, all of an organization's members). If your code goes on until `isDone`, the one `deleteMany` named in the item replaces the whole loop; if it deletes one page, read the rows and delete each by its id. In an action everything is answered in the call, so results convert too, except a delete's.

In a mutation the command is applied **after** the mutation commits, so its row, or its failure, arrives in `onComplete`. What Convex answered or undid in the mutation is therefore left as it was, a manual item:

- the result is used, or something would catch the failure: a `try` (with `catch` or `finally`), a `.catch`, a two-argument `.then`, `Promise.allSettled` or a function that may do it, around the call or around any function that leads to it;
- Better Auth's rows are read afterwards: later in the mutation, in what called it, in a function it runs (`ctx.run*`, by any reference), or in one it **schedules** or hands on, which may run before the command is applied. A target that cannot be told counts as one. Do that in `onComplete`;
- it sets a unique field (`organization.slug`, `user.email`, `username`, `phoneNumber`, an `additionalFields` entry with `unique: true`), which Convex checked in the mutation, or makes an organization active in a session, which Better Auth checks. An action gets the answer in the call;
- it is an `updateOne` that threw on a missing row (the component up to 0.12.7; the version comes from `node_modules` and the lockfile, else from `package.json`, and an unknown one counts as older), unless the shard's copy can tell: a `member`, `invitation`, `team`, `teamMember` or `organization` row named by its `_id`. The generated `authCommands` then compares that row with the whole `where` and throws `NotFound` when it does not match. A `where` you write there takes `eq`, `in` and `not_in` beside the `id`, with SQL's nulls (a null field meets neither list, except an empty `not_in`, which every row meets); it refuses any other operator (`ValidationError`), because it could not tell;
- the app has `databaseHooks` for that write, or `generateId`;
- a trigger of the app reaches it: Convex's component ran no trigger for the app's own writes, Ember runs them for every change, so it could run without end.

A membership deleted by `organizationId` and `userId` is the usual one left (`auth-write`, manual): read the member first, then name it by its id.

**What to review.** The converted reads answer in the **organization's shard**: run those functions there (`shard: { org: fromAuth("org") }`). Everywhere else they **throw** instead of answering that there is no such row, so a check like "is not banned" cannot pass for lack of a copy: `WrongShard` in `global:main` (where a converted function runs by default), in another organization's shard, and for an id that is not in this one (a deleted user or one who left included: the shard cannot tell them from another organization's); `Unavailable` until the shard's first copy arrives. In an action the reads are the other way round: `global:main` answers for every organization, and an organization's shard only for what names it, else `WrongShard`. The copy follows Better Auth's own write by moments.

Convex also read the session row at every call, so revoking a session or banning a user took effect at once. Ember trusts the token until it expires (`ember.jwtTtl`, 5 minutes by default). Only a mutation or an action with `sensitive: true` checks the session at each call; a query cannot.

A converted write (`auth-write`) has the authority of the shard it runs in: any row from `global:main`; from an organization's shard only its own organization's, and never a user, a session, a subscription or the organization's `slug`. What Better Auth would refuse **throws** in the mutation and undoes it, instead of being refused after it committed: a row that shard may not write (`WrongShard`), a field, a value or a missing one that the row does not take (`ValidationError`), an update of a row its copy does not have (`NotFound`; `WrongShard` on `global:main`, which has no copy: run it in the organization's shard, or write in an action). What is left fails after the commit, and is logged or goes to `onComplete`: a user or a row that is gone meanwhile, a hook of a plugin. Several writes of one mutation are applied each on its own, in order for one Auth shard. The new rows are seen moments later, by the client too. So for a write that takes access away (a delete, or an update of `role`, `permission`, `status`, `banned`, `banExpires` or `expiresAt`): until it is applied the old access still holds, and if it fails for good it stays: pass `onComplete` if the app must know. From an action only the shards' copies follow a moment later. Better Auth's `databaseHooks` run on the write, a deleted user, organization or team takes its rows with it (memberships, sessions...), and `deleteMany` deletes every match, where one call of Convex's deleted one page.

**What is always manual.** `updateMany`, and writes to the models that carry credentials (`account`, `passkey`, `apikey`...); Better Auth's server API (`auth.api.*`, `getAuth`, `getHeaders`: `auth-api`); functions the app added to its local component (`local-component`); and two uses with a kind of their own:

- `auth-provider-token`: a provider's token read from `account`. Ember never answers a secret field; the client asks for it with `authClient.getAccessToken({ providerId })`.
- `auth-verification-codes`: the app's own codes kept in Better Auth's `verification`. They belong in a table of the app, with an expiry and a due index to delete them.

## The report

Markdown, in English like the rest of the CLI: summary with counts (converted functions, removed `await`s, each rewrite, root items and root causes), followed by:

- **Root causes**: the top 50, described in the next section;

- **Needs a decision** (manual, which causes `--check` to fail): helpers mixing DB access and I/O (split them: synchronous DB part, I/O in an action, e.g. `ctx.scheduler.runAfter(0, ...)` from the mutation), handlers that remain async and why (with the line of each blocking `await`), `await` on an unknown Promise, helpers taking `QueryCtx | ActionCtx` that get no synchronous copy (with the reason), local components, `fetch` inside a mutation, `.then()` on a call that became synchronous that the codemod cannot rewrite, APIs with no equivalent (`ctx.db.system.query("_storage")`, `convex/server` names Ember does not have, `convex-helpers` without an automatic rewrite along with a suggestion, `@convex-dev/*` packages with Ember equivalents where available), `auth.config.ts`, `convex.config.ts`;
- **Crons** (only with a `crons.ts`): how many crons are in each class of the table above, the code that replaces each one, and the ones kept on `global:main` with the reason;
- **To review**: `ConvexError` without a literal code, a bare `return` of a converted call inside `try`/`catch` (`return-in-try`), converted middlewares, `ctx.storage.generateUploadUrl()` (in Ember it returns a ticket `{ url, headers, ... }`), identity fields that live under `claims` in Ember (`identity.email` → `identity.claims?.email`; `tokenIdentifier` → `` `${issuer}|${subject}` ``), `ctx.vectorSearch`, synchronous copies of helpers shared with actions (`sync-twin`), references to a local component (`component-call`);
- **"use node" files** with each file's imports (input for the L13 spike);
- generated error codes, extracted triggers, and what changed in each file.

### The root-cause report

In a large app most manual items are cascades: a handler stays async because a helper does, which stays async because another helper awaits `fetch`. The report groups them by root so the first fixes are the ones that unblock the most. It is reporting only: the converted files, the findings, and the `manual` count are the same with or without it.

After the fixed point, every function that stays async is explained again against the final set of synchronous functions (a finding's message keeps the reasons found when the function dropped out, which can miss a callee that dropped out later). A nested function that dropped out only because the function around it did was never scanned by the fixed point; asking the type checker about its awaits would type-check its body for the report alone (about a gigabyte on a large app), so there an await only a type could settle is read from its declaration instead: a declared `Promise`/`PromiseLike` return or type is a Promise, a name that does not resolve is unknown, anything else (no annotation included) counts as a value. Each reason is one of two kinds:

- a **cascade**: a call to a function that stays async, a nested function inside one that stays async, or a `Promise.all` whose element (or `.map`/`.flatMap` callback) is such a call; the element and its callee are named, with why the callee stays async down to the first reason that is not a cascade (``awaits `loadUser` (lib/users.ts:3), which stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx)``; past two steps the chain is cut to its first step and the function holding the reason, joined by `…`);
- a **root**, with a stable key: the declaration (file, line, and name) of an async function that is not a candidate, or a reason class plus the callee: `fetch`, `ctx.runAction(<action>)`, timers, `new Promise`, `Promise.race`/`any`/`allSettled`, and values of unknown or Promise type (keyed on the callee, or on the declaration when it is in the project).

The finding's message and the `--json` blocker labels use the same text, and an awaited value is named once (at its `await`, not again where it is returned).

Manual items outside the async analysis (Convex components, `convex-helpers` without a port, unsupported APIs, `auth.config.ts`, `convex.config.ts`, mixed ctx types, `fetch` in a mutation, `.then()` on a synchronous call...) are roots by themselves, keyed by their code and place.

- **Root item**: a manual item with a root of its own (a root inside a nested callback counts for the function that holds it).
- **Root cause**: a distinct key that blocks at least one manual item.
- **Blocks** (blast radius): the manual items it reaches through cascades, handlers counted separately.
- **Unblocks alone**: the manual items whose function becomes synchronous when only that root is resolved, computed on the blocker graph (a function is unblocked when every root it reaches through cascades, its parent's included for a nested one, is that root). It is an estimate: resolving a root for real can change other classifications.

Roots are sorted by what they unblock alone, then by blast radius, then by key; each line reads ``fix `geocode` (lib/geo.ts:2) [async-function]: unblocks 5 manual items (3 handlers); blocks 6 (4 handlers)``. Paths are relative to the source directory, and two runs produce byte-identical output.

`--json` writes the same grouping with every root, and each finding with the blockers of the function it was made for:

```json
{
  "version": 1,
  "manual": 8,
  "review": 2,
  "rootItems": 4,
  "rootCauses": 3,
  "roots": [{ "key": "async-function:geocode@lib/geo.ts:2", "kind": "async-function", "file": "lib/geo.ts", "line": 2, "label": "geocode", "unblocks": 5, "unblocksHandlers": 3, "blastRadius": 6, "blastHandlers": 4, "items": [{ "file": "lib/places.ts", "line": 6, "code": "async-helper" }] }],
  "findings": [{ "file": "lib/places.ts", "line": 13, "severity": "manual", "code": "async-helper", "message": "...", "blockers": [{ "kind": "cascade", "line": 14, "label": "awaits placeWithGeo (lib/places.ts:6), which stays async", "callee": { "name": "placeWithGeo", "file": "lib/places.ts", "line": 6 } }] }]
}
```

From code, `migrateConvex(...).roots` holds the same grouping. The fixture is `packages/cli/test/fixtures/convex-roots/convex`, tested in `packages/cli/test/migrate-roots.test.ts`.

## Measuring the codemod on a corpus

Every change to the codemod, codegen or the server is measured on a corpus of real Convex apps, so a number only moves for a reason (#246). Two scripts do it:

- `scripts/convex-corpus.ts` runs `migrateConvex` and `verifyMigration` on one app and prints exactly four fields, one `key=value` per line in this order (or one JSON object with `--json`, `tsc` then `null` instead of `n/a`):

  ```text
  manual=18          manual items (what --check fails on)
  roots=17           root items (see "The root-cause report")
  tsc=n/a            type errors left in the converted folder; n/a while codegen fails
  codegen=failed     ok | failed: `ember codegen` on the converted folder
  ```

  The exit code is 0 whatever the numbers. When the measurement cannot be made, the only output is `error=<reason>` (`usage`, `app`, `setup`, `migrate`, `verify`, `timeout` or `internal`) with exit code 2.
- `scripts/convex-corpus-ci.ts` runs the first on every app of `packages/cli/test/corpus/manifest.json` and compares the numbers with `packages/cli/test/corpus/baselines.json` (the ratchet).

### The public corpus

| App | Commit | License | Shape |
| --- | --- | --- | --- |
| `fixture` | this repository | MIT | `packages/cli/test/fixtures/convex-app`, the codemod's own fixture |
| `ai-town` | `convex/ai-town@936c3f59` | MIT | single tenant game engine: scheduler- and action-heavy, crons, vector search |
| `chef` | `convex/chef@d8a6cb6a` | Apache-2.0 | pnpm monorepo: components in `convex.config.ts`, crons, http actions |
| `convex-helpers` | `convex/convex-helpers@d7a2b73d` | Apache-2.0 | convex-helpers patterns: triggers, custom functions, RLS, relationships, sessions |
| `agent` | `convex/agent@f0eb948d` (`example/convex`) | Apache-2.0 | nested components (agent, workflow, rag, rate limiter), tools, streaming |
| `better-auth-react` | `convex/better-auth@e6bbde4e` (`examples/react`) | Apache-2.0 | Better Auth as a Convex component |

Each GitHub app is fetched at CI time from codeload by its full commit SHA, the tarball checked against the SHA-256 in the manifest (nothing third-party is vendored), and its dependencies installed with scripts disabled from its lockfile (`npm ci --ignore-scripts`, `pnpm install --frozen-lockfile --ignore-scripts`). The in-repo fixture is copied out first: the script never writes into this repository. Moving a SHA is a deliberate change: update `sha`, `sha256` and the app's baseline in one commit.

The `test (convex-corpus)` job runs on pull requests that touch `packages/cli/src/migrate/**`, `packages/cli/src/codegen/**`, `packages/cli/src/build.ts`, `packages/server/src/**`, `packages/values/src/**`, the corpus manifest, baselines or fixture, or the scripts (`scripts/ci-changes.mjs` `CONVEX_CORPUS_PATHS`). It writes each app's numbers and their delta against the baseline to the step summary, and uploads each app's full report (`report.md`, `roots.json`, `files.json`, `verify.json`: public code only) as the `convex-corpus-reports` artifact.

### The ratchet

- `manual`, `roots` or `tsc` above the baseline fails the job, and so does `codegen` going from `ok` to `failed`.
- `tsc` is compared only while both the baseline and the run have `codegen=ok`.
- An improvement passes, and the summary says so. Lock it in with

  ```sh
  bun scripts/convex-corpus-ci.ts --update            # every app; or --app <name> (repeatable)
  ```

  which rewrites the baseline of every app that did not regress, and commit `baselines.json` with the change. A regression is never written by `--update`: fix it, or edit the baseline by hand in a reviewed commit that says why.

Locally the corpus downloads and installs into the OS temp dir (`--work <dir>` to choose); a full run takes about a minute. Take the heavy lock first (`mkdir /tmp/ember-heavy.lock`), as for any heavy suite.

### Measuring a private app

The same script measures a private app on the maintainer's machine; nothing private goes to CI. Pin a snapshot of the app outside this repository (with its dependencies installed), then:

```sh
bun scripts/convex-corpus.ts --app <app root> --src convex
```

It prints the four fields and nothing else, on success and on failure: the codemod and codegen run in a child process whose stdout and stderr are never shown, and this process prints only the numbers it gets back once their shape is checked, or a fixed `error=<reason>`. No message, path, identifier or stack reaches the terminal (`scripts/convex-corpus.test.ts` runs it on an app seeded with sentinel names, including a module that throws them at evaluation and one that prints them and exits, and finds none of them nor any path in the output). Inside the app it creates the converted folder `.ember-corpus/` next to the source folder (it refuses with `error=setup` when that folder already exists), `.ember/` there when it was missing, and links `node_modules/@freecorps/*` to this workspace's packages; it removes all of them afterwards. The raw report, findings, verify output and the child's log are written only with `--report-dir <dir>`, which is off by default and never used in CI for a private app. Record the four numbers with the snapshot label and the Ember commit; move the snapshot only as a deliberate step.

## Known limits

- Anything decided by type name (`QueryCtx`...) assumes Convex's naming. An untyped parameter (`ctx`) is only tracked inside handlers and functions that are already candidates.
- `Promise.all` is only removed when trivially safe (array literal, `xs.map(fn)`, `xs.flatMap(fn)` or `Array.from(xs, fn)` with synchronous `fn`, a conditional of those, or a `const` holding one to which only synchronous values are added); `.filter(...)` or `.concat(...)` on the array of Promises stays async (a `null` would be dropped, a list flattened, once synchronous: use a loop); anything else keeps the function async and appears in the report.
- `v.any()` in Ember is `unknown` (D13): code reading a `v.any()` field without narrowing will be flagged by `tsc`.
- The codemod is idempotent: running it again on its output changes nothing.
