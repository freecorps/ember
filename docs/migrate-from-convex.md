# Migrating from Convex: `ember migrate convex`

> PLAN §22 L9. Code in `packages/cli/src/migrate/`; tests in `packages/cli/test/migrate-convex.test.ts`, running against a fixture Convex app (`packages/cli/test/fixtures/convex-app/convex`) and the expected output tree (`expected/`).

Ember follows the Convex API (D2), with one difference that touches almost every line of server code: **queries and mutations are synchronous inside** (D6). `ctx.db.get`, query chains, `ctx.runQuery`, `ctx.runMutation`, `ctx.storage.getUrl`, `ctx.scheduler.*`, `ctx.auth.getUserIdentity()`, and `ctx.meta.getTransactionMetrics()` return the value directly, not a Promise. In an app with thousands of `await ctx.db...` calls, the codemod performs that conversion mechanically and lists everything that requires a human decision.

```sh
ember migrate convex [--src convex] [--out ember | --in-place] [--dry-run] [--force] [--report report.md] [--check] [--verify]
```

- `--src` (default `convex`) and `--out` (default `ember`): copies the tree while preserving paths (the module path is the function name: `convex/lib/teams.ts` → `ember/lib/teams.ts`). A non-empty `--out` is rejected without `--force`. `--in-place` rewrites the source directory itself (delete Convex's `_generated/` first).
- `--dry-run`: analyzes and prints the report without writing anything.
- `--report file.md`: writes the report to the file and prints only the summary (without the flag, the entire report goes to stdout).
- `--check`: exits with code 1 while there are still **manual** items (for CI to track migration progress).
- `--verify`: after writing, runs `ember codegen` and `tsc --noEmit` on the converted directory and lists any remaining errors (only for the converted files; uses the directory's `tsconfig.json`, if present).

Next: add an `ember.json` at the root with `"functionsDir"` pointing to the converted directory (`ember init` creates one), then run `ember codegen` and `tsc --noEmit`. Any leftover `await` on a value that is no longer a Promise will not break anything; the `@typescript-eslint/await-thenable` rule flags each one. A query or mutation handler that the codemod left `async` (it still awaits I/O; listed under "Needs a decision") is different: the engine refuses async handlers (`AsyncHandler`), so split it before running the migrated function.

## How it decides what becomes synchronous

It uses the TypeScript compiler API (the same dependency as codegen, without ts-morph), building a `Program` over the entire directory: symbols resolve across modules, so `ctx` can have any name, `const { db } = ctx` and `const db = ctx.db` are tracked, and a `helper(ctx)` call reaches the helper's declaration even through imports. The `convex` package does not need to be installed, nor does Convex's `_generated/` need to be present: context types are recognized by name when their declaration lies outside the project, and the type checker is only consulted for an `await` that no rule covers.

**Candidates** to become synchronous:

- handlers of `query`, `internalQuery`, `mutation`, `internalMutation` (from `_generated/server`, the generics from `convex/server`, and `convex-helpers` builders: `customQuery(query, ...)`, including those imported from another module);
- any function with a parameter typed as `QueryCtx`, `MutationCtx`, `DatabaseReader`, `DatabaseWriter` (or their `Generic*` counterparts) or a type built from them (alias, `interface extends`, intersection, `Pick`/`Omit`, `{ db: DatabaseReader }`);
- functions nested inside them (`.map` callbacks, closures), as well as `convex-helpers` triggers and middlewares;
- async functions that await a candidate, transitively (a helper with an opaque parameter type that only awaits converted helpers also becomes synchronous).

**Fixed point:** every candidate starts out synchronous; any candidate that awaits (or returns) something that remains a Promise drops out: real I/O (`fetch`, `ctx.runAction`, timers, `new Promise`), a function that stays async, `Promise.allSettled`/`race`, or a value whose type is Promise (or unknown). This repeats until nothing changes, so chains of arbitrary depth and recursion resolve cleanly. A function nested inside one that dropped out drops out along with it: anything that stays async is left **exactly as it was**, for a human to split.

**In functions that become synchronous:** `await` is removed from each expression, `async` is removed, `Promise<T>`/`PromiseLike<T>` return types become `T`, `Promise.all([...])`/`Promise.all(xs.map(fn))` over synchronous values becomes the array (`await Promise.all(ids.map((id) => ctx.db.get(id)))` → `ids.map((id) => ctx.db.get(id))`), and `for await (const x of ctx.db.query(...))` becomes `for (const x of ctx.db.query(...).collect())` (flagged in the report: the loop reads everything up front, so a `break` does not save reads).

**Never touches** `action`, `internalAction`, or `httpAction` (nor anything inside them): I/O is allowed there and `ctx.runQuery`/`runMutation` remain async.

## What else is rewritten

| Convex | Ember |
|---|---|
| `import { ... } from "convex/server" \| "convex/values"` | `@freecorps/ember-server`; renamed identifiers are imported as `Ember as Convex` (`QueryCtx as GenericQueryCtx`, `Identity as UserIdentity`, `DataModelFromSchema as DataModelFromSchemaDefinition`...), so the rest of the file stays unchanged; validator types (`Validator`, `PropertyValidators`, `ObjectType`) come from `@freecorps/ember-values`; names with no equivalent stay in the original import and are added to the report |
| `DataModel` from `_generated/dataModel`, `components` from `_generated/api` | from `_generated/server` (all other `_generated` names are the same: `Id`, `Doc`, `QueryCtx`, `MutationCtx`, `ActionCtx`, `DatabaseReader/Writer`, `api`, `internal`) |
| `ctx.db.get("table", id)`, `patch/replace/delete` with table first | `ctx.db.get(id)` etc. |
| `ctx.db.system.get(id)` / `("_storage", id)` for files | `ctx.storage.getMetadata(id)` (same fields as `_storage`; `sha256` in hex) |
| `ctx.db.system.get("_scheduled_functions", id)`, `.query("_scheduled_functions").collect()` | `ctx.scheduler.get(id)`, `ctx.scheduler.list({ limit: 1000 })` (L7; max per call, no cursor: Convex returned all of them, so it goes into the report for review; other chains over `_scheduled_functions` and `_storage` go into the report) |
| `await ctx.meta.getTransactionMetrics()` (queries, mutations) | `ctx.meta.getTransactionMetrics()`, synchronous, the same shape (`bytesRead`, `bytesWritten`, `databaseQueries`, `documentsRead`, `documentsWritten`, `functionsScheduled`, `scheduledFunctionArgsBytes`, each `{ used, remaining }`), so a helper that sizes a batch on `bytesRead.remaining` ports unchanged minus the `await`. Differences: `remaining` is `Infinity` for what Ember does not limit (`databaseQueries`, `documentsWritten`, `functionsScheduled`, `scheduledFunctionArgsBytes`); Convex's file counters are absent; Ember adds `rowsRead` and `rowsWritten` (its SQLite row limits); bytes are counted as stored (contracts.md "Per-transaction limits") |
| `.paginate({ ...paginationOpts, maximumBytesRead, maximumRowsRead })` | unchanged: the engine honours both (#465) and also ends a page within the transaction's remaining `bytesRead`, with `isDone: false` and a cursor at the last document returned. Differences: `maximumBytesRead` counts the documents the page keeps (after `.filter()`), not what enters the pipeline before filters; no `pageStatus`/`splitCursor` (an early-ended page is just shorter, and `usePaginatedQuery` goes on from its cursor); a single document larger than what is left throws `TooManyBytesRead`. |
| `v.id("_storage")`, `Id<"_storage">`, `Doc<"_storage">` | `v.file()` (file refcounting tracks `v.file()` fields), `FileId`, `FileMetadata` |
| `v.id("_scheduled_functions")`, `Id<"_scheduled_functions">` | `v.string()`, `string` |
| `v.record(keys, values)`, `v.bigint()` | `v.record(values)` (keys that were not `v.string()` go into the report), `v.int64()` |
| `throw new ConvexError("NOT_FOUND")`, `new ConvexError({ code: "not-found", ... })` | `throw errors.NotFound(payload)`, with a generated `ember/errors.ts`: a `defineErrors` containing each distinct code in PascalCase, `data: v.any() /* refine */`, and a message extracted from the payload. The payload is the same one Convex threw, so clients reading `error.data` keep working unchanged. Without a literal code (template, variable) → `errors.AppError(payload)`, listed for review |
| `e instanceof ConvexError` | `isAppError(e)`; `ConvexError` still used as a type becomes `AppError` |
| `cronJobs()`, `{ hourUTC, minuteUTC }`, `dayOfWeek: "monday"`, `interval({ seconds: 300 })` | `cronJobs({ shard: "global:main" })`, `{ hour, minute }` (default timezone UTC, as in Convex), `dayOfWeek: 1`, `{ minutes: 5 }` (seconds that do not divide into whole minutes → report) |
| `convex-helpers` `Triggers`: `triggers.register("t", fn)` + `customMutation(mutation, customCtx(triggers.wrapDB))` | `export const tTrigger = (ctx: TriggerCtx, change: Change<"t">) => ...` in the same module, generated `ember/triggers.ts` with `defineTriggers({ t: [tTrigger] })`, and the builder reverts to `mutation` (triggers are native, L2) |
| `customQuery(query, customCtx(fn))`, `customQuery(query, { args, input })` | `query.use((ctx) => ({ ctx: fn(ctx) }))`, `query.use({ args, handler })` (the returned `ctx` is merged into the incoming ctx, `{ ...ctx, ...returned }` just like `customCtx`, so `ctx.db` and `ctx.auth` remain; from `{ args, input }` only the returned `ctx` is used and the handler receives all arguments) |
| `import ... from "convex-test"` | `@freecorps/ember-testing/convex-test` (L8) |

`schema.ts`, `crons.ts`, and `http.ts` go through the same rules (imports, validators). `auth.config.ts` (Convex providers) and `convex.config.ts` (components) are **not** copied: in Ember, the former is Better Auth (`defineAuth`) and the latter is `ember.config.ts` (`defineApp().use(...)`). Non-code files are copied as-is.

## The report

Markdown, in English like the rest of the CLI: summary with counts (converted functions, removed `await`s, each rewrite), followed by:

- **Needs a decision** (manual, which causes `--check` to fail): helpers mixing DB access and I/O (split them: synchronous DB part, I/O in an action, e.g. `ctx.scheduler.runAfter(0, ...)` from the mutation), handlers that remain async and why (with the line of each blocking `await`), `await` on an unknown Promise, helpers taking `QueryCtx | ActionCtx`, `fetch` inside a mutation, `.then()` on a call that became synchronous, APIs with no equivalent (`ctx.db.system.query("_storage")`, `convex/server` names Ember does not have, `convex-helpers` without an automatic rewrite along with a suggestion, `@convex-dev/*` packages with Ember equivalents where available), `auth.config.ts`, `convex.config.ts`;
- **To review**: `ConvexError` without a literal code, converted middlewares, `ctx.storage.generateUploadUrl()` (in Ember it returns a ticket `{ url, headers, ... }`), identity fields that live under `claims` in Ember (`identity.email` → `identity.claims?.email`; `tokenIdentifier` → `` `${issuer}|${subject}` ``), `ctx.vectorSearch`;
- **"use node" files** with each file's imports (input for the L13 spike);
- generated error codes, extracted triggers, and what changed in each file.

## Known limits

- Anything decided by type name (`QueryCtx`...) assumes Convex's naming. An untyped parameter (`ctx`) is only tracked inside handlers and functions that are already candidates.
- `Promise.all` is only removed when trivially safe (array literal, `xs.map(fn)` with synchronous `fn`, or a `const` holding one); anything else keeps the function async and appears in the report.
- `v.any()` in Ember is `unknown` (D13): code reading a `v.any()` field without narrowing will be flagged by `tsc`.
- The codemod is idempotent: running it again on its output changes nothing.
