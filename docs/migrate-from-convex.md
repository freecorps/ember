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

It uses the TypeScript compiler API (the same dependency as codegen, without ts-morph), building a `Program` over the entire directory: symbols resolve across modules, so `ctx` can have any name, `const { db } = ctx` and `const db = ctx.db` are tracked, and a `helper(ctx)` call reaches the helper's declaration even through imports. The `convex` package does not need to be installed, nor does Convex's `_generated/` need to be present: context types are recognized by name when their declaration lies outside the project, and the type checker is only consulted for an `await` that no rule covers.

**Candidates** to become synchronous:

- handlers of `query`, `internalQuery`, `mutation`, `internalMutation` (from `_generated/server`, the generics from `convex/server`, and `convex-helpers` builders: `customQuery(query, ...)`, including those imported from another module);
- any function with a parameter typed as `QueryCtx`, `MutationCtx`, `DatabaseReader`, `DatabaseWriter` (or their `Generic*` counterparts) or a type built from them (alias, `interface extends`, intersection, `Pick`/`Omit`, `{ db: DatabaseReader }`, indexed access such as `QueryCtx["db"]`, and `Parameters<typeof fn>[i]`: the type of `fn`'s parameter, or the ctx of a query/mutation handler for `[0]`);
- functions nested inside them (`.map` callbacks, closures), as well as `convex-helpers` triggers and middlewares;
- async functions that await a candidate, transitively (a helper with an opaque parameter type that only awaits converted helpers also becomes synchronous); the call can sit in a branch of a conditional, in a `Promise.all` (an element, or the callback of `.map`/`.flatMap`, inline or by name) or under `.then`. A function with an `ActionCtx` parameter never becomes one this way, and neither does a caller of a helper shared with actions (below): an untyped caller may be handed an action's ctx;
- helpers whose ctx parameter covers queries/mutations **and** actions (`QueryCtx | ActionCtx`, or an alias of such a union): see [Helpers shared with actions](#helpers-shared-with-actions);
- async functions without a ctx that await WebCrypto calls with a synchronous form, or only such functions, when every caller in the project only waits on their result (an `await`, an element of an awaited `Promise.all([...])`, or the return of an async function): see [WebCrypto](#webcrypto). When one stays async it is not reported on its own: its callers name it, as before.

**Fixed point:** every candidate starts out synchronous; any candidate that awaits (or returns) something that remains a Promise drops out: real I/O (`fetch`, `ctx.runAction`, timers, `new Promise`), a function that stays async, `Promise.allSettled`/`race`, a value whose type is Promise, or a call of no known type. This repeats until nothing changes, so chains of arbitrary depth and recursion resolve cleanly. A conditional is what its branches are (`await (id ? ctx.db.get(id) : null)` is synchronous); `a ?? b` (`||`, `&&`) only when `a` is a plain value, since a Promise on the left is always truthy in Convex and a document or null once synchronous. A query value is followed through an `await` (a query is no Promise), a `const`, a `let` every assignment of which is a query (`let q = ...; if (x) q = q.filter(...)`), a conditional between two queries, and a synchronous helper that returns one, so `await q.collect()` and `await byTeam(ctx, id).first()` are synchronous too. A function nested inside one that dropped out drops out along with it: anything that stays async is left **exactly as it was**, for a human to split.

**An `await` is removed only where nothing can wait, or the value is checked when it runs.** An `await` left out before a Promise makes `if (!(await allowed(id)))` pass for everyone, and no rule over TypeScript sees every Promise. So for each `await` of a function that becomes synchronous there are three answers (code: `migrate/awaits.ts`; tests: `test/migrate-awaits.test.ts`, `test/migrate-several.test.ts` and `test/migrate-handed.test.ts`, which run each app before and after):

- **Nothing can wait**, and the `await` goes: a call of the function's own `ctx`; a direct call, by its name or its import, of a function that was converted; what the language makes (a literal, `!x`, `String(x)`, a `new Map()`, `rows.map(f)` of a list that a query read); and constants, conditionals and lists of those.
- **It is checked when it runs**: `await rule.visible(ctx, id)` becomes `syncValue(rule.visible(ctx, id))`, and `await Promise.all(list)` becomes `syncValues(list)`, a new array as `Promise.all` gives one ([`syncValue`](design/contracts.md)). A value passes through. A Promise throws `AsyncHandler`, and the query or the mutation fails, with nothing written, even when the code around it catches the error. This is the answer for every value that no rule proves: a method of an object, a record or an instance (`RULES[kind].visible(...)`), a parameter, a field (`row.owner`), a type parameter, a `let` given another function, a list that other code may add to, and a call on a `ctx` that the app made with a member of its own (`{ ...ctx, db: guarded }`). Its type changes nothing: `void`, `unknown`, `any`, `boolean` and a type declared by a package are what somebody wrote, not what the value is.
- **It is known to wait**, and the function stays async, with a manual item: I/O, a function that stays async, a type that is a Promise, or a call of a package without types.

The `return` of a function that was async waited too, so it gets the same answers (`return syncValue(user.name)`). That is why a direct call of a converted function needs no check of its own.

Each function that got checks has one review item (`sync-value`) with its lines. There is nothing to do while the app runs without `AsyncHandler`. When one is thrown, what makes that value has to become synchronous, or move to an action. A `syncValue` around what you know to be a value can go.

**In functions that become synchronous:** `await` is removed from each expression, `async` is removed, `Promise<T>`/`PromiseLike<T>` return types become `T`, `Promise.all([...])`/`Promise.all(xs.map(fn))` over synchronous values becomes the array (`await Promise.all(ids.map((id) => ctx.db.get(id)))` → `ids.map((id) => ctx.db.get(id))`), `Promise.all(xs.flatMap(fn))` too when each return of `fn` is an array literal or `.map` of synchronous values (a synchronous array returned alone would be flattened where its Promise was not, so that stays async), and `for await (const x of <query>)` becomes `for (const x of <query>.collect())` (flagged in the report: the loop reads everything up front, so a `break` does not save reads). Promise plumbing around values that became synchronous goes as well:

- `Promise.resolve(x)` → `x` where it is awaited, returned (an arrow's body included), a branch of such a conditional or an element of a `Promise.all` literal, and only when `x` is known not to be a Promise; anywhere else it stays a Promise and keeps the function async;
- `Promise.reject(e)` → `throw e` as `return Promise.reject(e)`, `await Promise.reject(e);` or an arrow's body (`=> { throw e; }`); in an expression it stays, and so does a bare `return Promise.reject(e)` in the `try` of a `try`/`catch` (the rejection skipped that catch, a `throw` would not; `return await` converts);
- `x.then(f)` → `f(x)`, `x.catch(f)` → `try { x } catch (error: any) { f(error) }`, `x.finally(f)` → `try { x } finally { f() }` (statements when the call is one, else an arrow called in place), when `x` becomes synchronous and `f` is a synchronous function, inline or by name. A callback without parameters is called without the value (`(x, f())`). Two arguments, a callback the analysis cannot see (`.catch(handlers.onError)`) or one that stays async keep the call, and its function async. So does a bare `return x.then(f)` in the `try` of a `try`/`catch`, for the same reason as `Promise.reject`.

A `.then()`, `.catch()` or `.finally()` that stays keeps its function async. On a call that gives its value now it would throw (a value has no `.then`), maybe where the code around it swallows that, so the call is written in a function that gives a Promise, as it did, and rejects when it throws: `(async () => load(ctx, id))().then(check)`. Only with a `yield` in the call, which cannot go in there, it stays as it is, with a manual item (`then-on-value`): use `await`.

**A Promise that is not awaited where it is made keeps its function async**, with a manual item that names the call, the line and what to write (code: `migrate/started.ts`; tests: `test/migrate-started.test.ts`). It is always truthy, and its error comes only when it is awaited, so the synchronous call would do something else. These, and no others, are known to do the same:

- **a.** the call is an element of a list that is itself what `await Promise.all(...)` or `return Promise.all(...)` is given: `await Promise.all([check(ctx), ctx.db.get(id)])`, `await Promise.all(ids.map((id) => load(ctx, id)))`, a branch of a conditional there, another `Promise.all` there, or `flatMap` when each `return` of its callback is an array written there;
- **b.** it has a name, `const p = check(ctx)` (or a `const` of such a list), and each use of `p` is `await p`, `return p` or an element as in (a), in the same statements as the `const` or in an `if` or a block among them: not in a loop, a function or a `try` of its own. Between the call and what first waits for it there are only other `const`s: of literals, of names and their members, of calls that only read, and of what those give when awaited;
- **c.** it is a statement of its own (`check(ctx);`, `void ctx.db.insert(...)`): a call on `ctx`, or a function that changes nothing.

Every call may fail, except `ctx.auth`. In (b) and (c), and in (a) when another call of the list writes, the error comes sooner than it did, so nothing may be there to see it: no `try` around the call, and each function on the way up to the query or the mutation is only awaited or returned, outside a `try`.

`ids.map(...)` has to be the array's own. It is when the list is made in sight (a literal, `Object.keys(x)`, `Array.from(x)`, what a query collected, a `filter` or a `slice` of one), or when its type is an array or a tuple, or the function's own `args` say so (`ids: v.array(...)`), and no object or class of the app has a `map` that may be given a function (one that takes a `string` does not count). The item names that `map` when there is one.

**In Convex, calls that are started together take turns**, one step at each `await`. Once synchronous, the first ends before the second begins, so two calls of one `Promise.all`, or two that overlap by name, stay as they are when one reads what the other writes, or both patch, replace or delete rows of one table: `Promise.all([grant(ctx), isAdmin(ctx)])`. What a call reads and writes is followed through the functions it calls and the triggers of the tables it writes. The same for a variable, or an object that both have, when one changes it and the other reads it: `Promise.all([load(ctx, box), count(ctx, box)])`. What a call made itself is its own, and so is a row that it read; a function of a package may change any object it is given. A package of the same repository whose TypeScript source is resolved (a workspace link, a path of the tsconfig) is read for what it does, though nothing of it is converted; one with only a `.d.ts` is not. A call that is not followed counts as one that reads and writes every table if it may come to a `ctx` (it is given one, a function, or something of no known type, or it is a method of an object that the app made).

Two things may be shared:

- calls that only add to one `Set` (`seen.add(id);`) or set a variable to one literal (`truncated = true;`). They convert, with an item **to review** (`parallel-writes`) for the `Set`: it has the same elements, maybe in another order;
- writes on `ctx.db`, or a `map` whose callback only gives one, to tables that have triggers of convex-helpers: `Promise.all([...links.map((l) => ctx.db.delete(l._id)), ctx.db.insert("tags", tag)])`. convex-helpers does such writes one after the other, each with its triggers, so nothing changes. A write to a table without triggers does not wait for them, so beside a trigger that reads that table it stays.

The same callback for each of a list (`Promise.all(ids.map((id) => upsert(ctx, id)))`) converts, with an item **to review** (`parallel-writes`) when it queries a table that it also writes, or gets a row by an id that is not the item's. In Convex the items read before any of them wrote; now each sees what the ones before it wrote. It says nothing of an item that reads and writes its own row, so two equal ids in one list are not seen: in Convex both read the row as it was, and here the second reads what the first wrote.

Everything else stays:

| In the Convex app | Why it stays | Write |
| --- | --- | --- |
| `const p = id ? check(ctx) : undefined; if (p && !(await p)) return null;`, `if (p) list.push(p)`, `p instanceof Promise`, `[check(ctx), other].filter(Boolean)` | `p` is its answer now, so a "no" skips the check | `const ok = id ? await check(ctx) : true; if (!ok) return null;` |
| `await allow(ctx, check(ctx))`, `function f(ctx, ok = check(ctx))`, `let p; p = check(ctx)`, `list.push(check(ctx))`, `{ p: check(ctx) }`, `new Gate(check(ctx))`, `map.set(id, check(ctx))`, `const { p } = { p: check(ctx) }`, a rest parameter, a list that is filtered or looped over, a function the app does not declare | what is done with it is not followed | `const ok = await check(ctx);` first, and keep `ok` |
| an async function that is given to such code: `rules({ read: async (ctx, row) => ... })` of a package | it gives a value there, where the code may do more than wait | call it here, and give what it returns |
| `async function gate(ctx, extra) { if (extra && !(await extra)) ... }`, where `extra` is awaited and tested, and its type is not a primitive or a document | a caller may hand it a Promise | `const is = await extra;` first, or have the caller await |
| `try { list.push(save(ctx, x)); } catch {}` with `await Promise.all(list)` outside, `try { return helper(ctx); } catch {}`, a call outside the `try` that waits for it, or that a function called in the `try` waits for | the error would reach a `catch` that did not see it, or miss the one that did | `return await helper(ctx)`, or the call and its `await` in the same block |
| `const p = save(ctx); await other(ctx); await p;` | what each writes, and which error comes first, would change places | `await` each where it is called |
| `Promise.all([grant(ctx), isAdmin(ctx)])`, where one reads what the other writes | they no longer take turns | `await` each in turn, in the order that is meant |
| `ids.forEach(async (id) => { await ctx.db.patch(id, ...) })` | nothing waits for them, and each now ends before the next line | `for (const id of ids) await ctx.db.patch(id, ...)` |
| `list.map((x) => check(ctx, x))`, where nothing shows that `list` is an array | another `map` may keep the Promises | `[...list].map(...)` |
| `try { await Promise.all([check(ctx), log(ctx)]); } catch {}`, `Promise.all(ids.map((id) => save(ctx, id)))` in a `try`, or in a function that is called in one | in Convex the others had started when one throws, and what they write stays; one after the other, they have not | `await` each in turn, or leave the `catch` out |
| `for await (const x of given)` and `yield* given` | an iterator is read once, so it cannot be checked first | a query, an array written there, or a direct call of a generator that converts |

A function that calls one of these without waiting for it stays async too. A `Promise.all` over a list that has a name gives a new array (`[...batch]`), so `batch.length = 0` after it empties only `batch`.

Run the codemod again on the Convex source, not on what it wrote: a call that is synchronous already no longer shows that it was a Promise. On its own output it keeps what stayed async, except a function that was never async and tests a Promise that it returns (`const p = check(ctx); if (p) return p;`).

**What is not seen.** These convert with no item. Look for them if the app has any:

- a ctx that is changed through another name: a package that is given `ctx` and puts its own `db` on it, `box.ctx["db"] = guarded`, `Object.assign` on another name of it, a class that keeps the ctx and changes it later. The calls on that `ctx` are taken for Ember's own, and lose their `await` without a check;
- an object that becomes a Promise later: `const a = new Ask(); a.then = ...`;
- an action that swallows the refusal of a query or a mutation it calls, or of a helper: `try { if (!(await check(ctx, remote(id)))) return "denied"; } catch {}` goes on when `check`, synchronous now, refuses the Promise it is given. Let the error out of the `catch`, or `await` what you give it.

A callback passed by name (`ids.map(load)`) counts as synchronous only when its returns are: a function that is not async but returns `fetch(...)` keeps the `Promise.all`, and its function, async.

**Never touches** `action`, `internalAction`, or `httpAction` (nor anything inside them): I/O is allowed there and `ctx.runQuery`/`runMutation` remain async.

### Helpers shared with actions

A helper such as `requireUser(ctx: QueryCtx | MutationCtx | ActionCtx)` cannot be rewritten in place: in Ember `ctx.auth.getUserIdentity()` returns the value in queries and mutations and a Promise in actions. When it could be synchronous (the fixed point treats it like any other candidate) and synchronous code calls it, the codemod adds a **synchronous copy** right after it, `requireUserSync`, whose ctx type drops the action members (`QueryCtx | MutationCtx`; an alias becomes `Exclude<AnyCtx, { runAction: unknown }>`), and renames the references in queries and mutations to the copy, adding the import where a module imported the original (`import { requireUser }` gains `requireUserSync`; `import { requireUser as need }` gains `requireUserSync as needSync`; `auth.requireUser(ctx)` becomes `auth.requireUserSync(ctx)`; a name none of whose uses is left in the module leaves the import). Actions and other async code keep the original, which changes only where every Ember function needs it (`ConvexError` → `errors.X`, imports): the synchronous edits (`async`, `await`, `Promise<T>`) and synchronous-code findings (`upload-url`) apply to the copy alone. A copy that calls another such helper calls that one's copy. The report lists each copy under "To review" (`sync-twin`) with the lines duplicated and the call sites that use it: the two must be kept in step, or merged by hand.

The type does not decide it: a helper typed `QueryCtx` that something else than queries and mutations may call is treated the same (#529). An action may call it as `requireUser(ctx as any)`, a wrapper may (`withLog(async (ctx) => ...)`), or it is kept where nobody sees who calls it (a `Map`, a library). The report names the caller, and the one at the top of the chain when it is another. A helper that only queries and mutations call becomes synchronous in place.

A use that is no call is followed to where the function is called: through a `const`, a record or a list of functions (`RULES[kind].visible({ ctx })`, `const op = OPS[table]; await op.remove(ctx)`), a function of the app that is given it (`withBatch(ctx, async (inner) => ...)`) or returns it. Callbacks that an official component runs in a query or a mutation of its own are known callers: migrations `define({ migrateOne })` (convex-helpers' too), workpool `defineOnComplete`, rate-limiter `hookAPI`, r2 `clientApi`, prosemirror-sync `syncApi`, resend `defineOnEmailEvent`, workos-authkit `events` and `actions`, better-auth `createClient` triggers and `@convex-dev/auth` callbacks. A trigger registered in a loop or by a function runs in a mutation too. Every other use is an unknown caller: a library, a write under a computed name, `Map`, `Reflect`, a module taken whole, a method of a class, and any form the codemod has no rule for. A function kept where an action may find it (`hooks.check = check`) stays the asynchronous one, with an item.

**This is not a proof.** JavaScript has more ways to reach a function than a static reading follows, so an action may still call a helper that became synchronous. There `ctx.auth.getUserIdentity()` is a Promise, and a check on it would pass for everyone. For that reason every helper made synchronous, in place or as a copy, wraps its calls that are a Promise in an action (`ctx.auth.*`, `ctx.storage.*`, `ctx.scheduler.*`, `ctx.runQuery`, `ctx.runMutation`) in [`syncValue`](design/contracts.md): `const who = syncValue(ctx.auth.getUserIdentity())`. The default of a parameter is wrapped too (`who = ctx.auth.getUserIdentity()`). In a query or a mutation it is the value. In an action it throws `AsyncHandler`, and the action fails even when the code around it catches the error. When you see that error, give the action an asynchronous version of the helper that awaits the call, or have it call a query. `ctx.db` and `ctx.meta` need no wrap: an action has neither, so a helper that reads them fails there as it did in Convex. A handler written where it is registered (`query({ handler: async (ctx) => ... })`) has none either: nothing else gives it a ctx.

No copy is made, and the helper is reported as before (`mixed-ctx`, with the reason), when: it is not a named top-level function or `const`; it inspects its ctx beyond reading members and passing it on (`"db" in ctx`, a comparison: narrowing the type would change the code); it is a default export, re-exported (`export { f } from`, `export { f as g }`) or named in a form the copy's name cannot replace (`RULES[kind].requireUser`, of one of several modules); it has overloads, or is used as an object (`requireUser.strict = true`, `Object.assign(requireUser, …)`: a copy would not have what is kept on it); or the copy would still be async (it awaits I/O: the reasons are listed). A helper that only actions or async code call needs no change and is not reported.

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
| `customQuery(query, customCtx(fn))`, `customQuery(query, { args, input })` | `query.use((ctx) => ({ ctx: fn(ctx) }))`, `query.use({ args, handler })` (the returned `ctx` is merged into the incoming ctx, `{ ...ctx, ...returned }` just like `customCtx`, so `ctx.db` and `ctx.auth` remain; the handler receives all arguments, also the middleware's) |
| A `customQuery`/`customMutation`/`customAction`/`zCustom*` that does not convert whole | `base.use(notMigrated("name"))`: its functions refuse every call until you port it (see "Function builders" below) |
| `import ... from "convex-test"` | `@freecorps/ember-testing/convex-test` (L8) |

`schema.ts`, `crons.ts`, and `http.ts` go through the same rules (imports, validators). `auth.config.ts` (Convex providers) and `convex.config.ts` (components) are **not** copied: in Ember, the former is Better Auth (`defineAuth`) and the latter is `ember.config.ts` (`defineApp().use(...)`). Non-code files are copied as-is.

**Env vars (#245).** `convex.config.ts`'s `defineApp({ env: { ... } })` moves into a generated `ember.config.ts` (`defineApp({ env })`, validators as written; a helper the block uses is flagged `app-env-helper`), and `import { env } from "./_generated/server"` keeps working: Ember's `_generated/server` exports a module-level `env` typed like an action's `ctx.env`, checked on read (`EnvMissing`). Ember lets queries and mutations read only the vars listed in `defineApp({ publicEnv })` (any other read there throws `EnvNotPublic`: a query's result reaches clients); Convex allowed every read, so the codemod lists in `publicEnv` the declared vars a query or mutation definition reads, and each read is under "To review" (`env-in-query`): remove a secret from the list and read it in an action. A read of an undeclared var there is flagged too. Convex's platform vars (`CONVEX_SITE_URL`, `CONVEX_CLOUD_URL`: its generated `Env` always has them) have no Ember equivalent: each read is a manual item (`convex-platform-env`), to replace with a var of the app's own. `convex.config.ts` stays a manual item only when it also installs components (`app.use(...)`).

**Conditional crons.** `crons.ts` is evaluated twice: by the codegen `ember deploy` runs, in Node with the shell's environment (`process.env`, and the module-level `env`, where a var the shell lacks reads as `""`), which decides the Worker's Cron Trigger schedule; and in the Worker at isolate start, with the Worker's vars (`process.env` holds them under `nodejs_compat`), which decides which crons run. A cron registered on a condition (`if (process.env.X === "1") crons.daily(...)`, as Convex apps do at push time) needs the condition to hold in both places: set the var in the shell that runs `ember deploy` as well as with `ember env set`, or register the cron unconditionally and test the var in its handler. A cron the Worker has but the deploy did not see runs only when a trigger scheduled for other crons wakes the Worker at its minute, and never when it is the only one.

**Function builders.** A builder usually checks who is calling, so one made with convex-helpers converts whole or not at all (#240). It converts when all of it is in a small set of forms the codemod reads completely ([the list](design/txn-state.md)): `customCtx(fn)` or an inline `{ args, input }`, with one plain function that only reads through `ctx` and returns an object literal with its keys written out. Anything else refuses, such as an `input` that returns `onSuccess` or arguments or takes a third parameter (`extra`; the second one of a `customCtx` function); one that replaces `ctx.db` (`wrapDatabaseReader`) or whose result is made elsewhere; a customization that is not inline (`customCtxAndArgs`, `NoOp`, a named constant); and the zod builders. Two common ones: an action builder whose check is a helper that queries and mutations use too (that helper became synchronous: give the action a copy), and a builder with `args` when a handler uses its own `args` as a whole (convex-helpers takes the builder's away, Ember does not). The codemod then writes `mutation.use(notMigrated("orgMutation"))`, with the original in a comment above it. Its functions are registered and typed, so codegen goes on and the rest of the app can be tested, and every call to them throws `InvalidFunction` before any of your code runs. Each one is a manual item (`custom-builder`) that says what stopped it, what to write instead, and which functions are behind it. `ember codegen`, `ember dev` and `ember deploy` print one warning while any is left; they do not fail.

An app's own function that takes a builder and gives one back (`const query = timed(baseQuery)`, where `timed` calls the builder it is given with the same definition and a handler of its own around the definition's) is a builder of the same kind, not converted: what is built with it refuses every call too, and there is one manual item, at the function. That holds when the codemod can prove that the builder only gets definitions and nothing else gets their handlers. One it cannot prove stays as it is, and its handlers count as functions anything may call. One made from an action's builder is left as it is in both cases: it goes on working, since its handlers stay async.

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

## The report

Markdown, in English like the rest of the CLI: summary with counts (converted functions, removed `await`s, each rewrite, root items and root causes), followed by:

- **Root causes**: the top 50, described in the next section;

- **Needs a decision** (manual, which causes `--check` to fail): helpers mixing DB access and I/O (split them: synchronous DB part, I/O in an action, e.g. `ctx.scheduler.runAfter(0, ...)` from the mutation), handlers that remain async and why (with the line of each blocking `await`), `await` on an unknown Promise, helpers that actions may call too and that get no synchronous copy (with the reason and the caller), a function of the app that is given a builder and does with it what cannot be followed (`role("admin")(query)`), a claim of the identity that decides something (`if (identity.banned) throw`: in Ember it is `undefined` there, so the check would let everyone in: add it to what `ember.claims` returns in `ember/auth.config.ts` and read `identity.claims?.banned`, refusing when it is missing, since only a JWT has it; `email`, `name` and `emailVerified` are in every token already, and `org` with Better Auth's `organization()` plugin), local components, `fetch` inside a mutation, `.then()` on a call that became synchronous that the codemod cannot rewrite, APIs with no equivalent (`ctx.db.system.query("_storage")`, `convex/server` names Ember does not have, `convex-helpers` without an automatic rewrite along with a suggestion, `@convex-dev/*` packages with Ember equivalents where available), `auth.config.ts`, `convex.config.ts`;
- **Crons** (only with a `crons.ts`): how many crons are in each class of the table above, the code that replaces each one, and the ones kept on `global:main` with the reason;
- **To review**: the same write for each of a list that also reads the table (`parallel-writes`), `ConvexError` without a literal code, converted middlewares, `ctx.storage.generateUploadUrl()` (in Ember it returns a ticket `{ url, headers, ... }`), identity fields that live under `claims` in Ember (`identity.email` → `identity.claims?.email`; `tokenIdentifier` → `` `${issuer}|${subject}` ``), `ctx.vectorSearch`, synchronous copies of helpers shared with actions (`sync-twin`), functions with values that are checked when they run (`sync-value`), references to a local component (`component-call`);
- **"use node" files** with each file's imports (input for the L13 spike);
- generated error codes, extracted triggers, and what changed in each file.

### The root-cause report

In a large app most manual items are cascades: a handler stays async because a helper does, which stays async because another helper awaits `fetch`. The report groups them by root so the first fixes are the ones that unblock the most. It is reporting only: the converted files, the findings, and the `manual` count are the same with or without it.

After the fixed point, every function that stays async is explained again against the final set of synchronous functions (a finding's message keeps the reasons found when the function dropped out, which can miss a callee that dropped out later). A nested function that dropped out only because the function around it did was never scanned by the fixed point; asking the type checker about its awaits would type-check its body for the report alone (about a gigabyte on a large app), so there an await only a type could settle is read from its declaration instead: a declared `Promise`/`PromiseLike` return or type is a Promise, a name that does not resolve is unknown, anything else (no annotation included) counts as a value. Each reason is one of two kinds:

- a **cascade**: a call to a function that stays async, a nested function inside one that stays async, or a `Promise.all` whose element (or `.map`/`.flatMap` callback) is such a call; the element and its callee are named, with why the callee stays async down to the first reason that is not a cascade (``awaits `loadUser` (lib/users.ts:3), which stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx)``; past two steps the chain is cut to its first step and the function holding the reason, joined by `…`);
- a **root**, with a stable key: the declaration (file, line, and name) of an async function that is not a candidate, or a reason class plus the callee: `fetch`, `ctx.runAction(<action>)`, timers, `new Promise`, `Promise.race`/`any`/`allSettled`, and values of unknown or Promise type (keyed on the callee, or on the declaration when it is in the project);
- an **unknown caller** (`unknown-caller`): the one call or use, at the top, that may be of something else than a query or a mutation (`keep(rules)`, a call in an action). Everything below it stays async, or gets a synchronous copy, for that one reason: it is one root item, and the others are its consequences;
- a **started Promise** (`started-promise`): a call that is synchronous now and was not awaited where it is made (keyed on the call and its line).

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
- `Promise.all` is only removed when trivially safe (array literal, `xs.map(fn)` or `xs.flatMap(fn)` with synchronous `fn`, or a `const` holding one); anything else keeps the function async and appears in the report.
- `v.any()` in Ember is `unknown` (D13): code reading a `v.any()` field without narrowing will be flagged by `tsc`.
- The codemod is idempotent: running it again on its output changes nothing.
