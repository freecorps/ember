# The codemod: a map of its code

`ember migrate convex` and `ember migrate convex-client`, for whoever changes them. What a user sees is in
[docs/migrate-from-convex.md](../migrate-from-convex.md); this file says which source file decides what, by which rule, and where its rows are.

Paths: `migrate/` is `packages/cli/src/migrate/`, `migrate-client/` is `packages/cli/src/migrate-client/`, `test/` is `packages/cli/test/`. Each source file starts
with a comment that says its rule in full: read that before you change it.

## The rules

1. **The converted app does what the original did, or a person is told.** What cannot be shown to be the same stays `async` or as it was written, with an
   item in the report, or is written as something that refuses to run (`notMigrated`, a file that throws as it loads). Never weaken or drop a `manual` item
   to lower a count.
2. **A form is accepted from a closed list.** Each file lists what it knows to be right, and everything else is refused. Never list what is wrong: JavaScript
   has more forms than any list. A new form goes in the accepted list with its proof, never as a general "follow".
3. **A type is no proof.** `void`, `unknown`, `any`, a declared type and a cast may all say what is not so. A type is only ever a reason to refuse. Where the
   language gives no proof, the value is checked when it runs (`syncValue`, `syncValues` of `packages/server/src/sync-value.ts`).
4. **Each accepted form has a row that runs both sides**, beside a row for the nearest form that is refused. Both sides means the original under the real
   `convex` and `convex-helpers`, or under a loop that takes turns as Convex does, and the converted code on Ember's own engine. A test of the text alone
   does not count.
5. **The work grows with the app, not with its square.** A rule asks `Analysis`'s index for the references of a name (`named`, `refsOf`), and never walks the
   project for each function. `test/migrate-scale.test.ts` counts walks and symbol lookups on two sizes of an app.
   A question that goes from a function to those it calls keeps its answers, or its work doubles with each step. In a circle an answer may hold only for the
   way that led there: `Analysis.hashStays` and `Analysis.handsOn` say which they keep, and why. What is kept has to say what asking again would:
   `test/migrate-circles.test.ts` puts each question also to the rule that keeps nothing, on circles made at random and by hand. One that is asked with a
   number of steps left (`StartedCalls.handsOne`, the walks of `module-state.ts`) keeps how many: fewer steps find no more.
   After 1,000 repeats for one question `hashStays` gives up on a circle, and what is not known by then stays `async` with an item.
6. **It fails on one file, not on the app.** `Analysis.at` says which file a throw is about, and `left-out.ts` starts again without it.

## Where to start

| File | What it decides |
|---|---|
| `migrate/command.ts` | The arguments of the command |
| `migrate/index.ts` | `migrateConvex`: the order of everything below; also `ember/triggers.ts` and the loop that starts again without a file (`test/migrate-convex.test.ts`, the golden tree of `test/fixtures/convex-app`) |
| `migrate/analyze.ts` | The fixed point: which functions become synchronous (`Analysis`, `settle`), how a trigger's loop is read (`readLoop`, `loopAt`, `tablesOf`), what a stream is (`isStreamDb`, `isMerged`). A function's parameters always go through `paramsOf` (no leading `this`), a callee through `skipOuter` (`test/migrate-call-forms.test.ts`: a new kind of call goes there) |
| `migrate/rewrite.ts` | The text that is written: imports, validators, system tables, `ConvexError`, triggers, middlewares |
| `migrate/edits.ts` | Small edits over a source file that compose, so comments and formatting stay |
| `migrate/apis.ts` | What each name of Convex becomes; a test holds it to what `@freecorps/ember-server` exports |
| `migrate/references.ts` | The index of uses by symbol, through aliases and re-exports (`test/references-check.ts` holds it to TypeScript's `findReferences`) |
| `migrate/type-order.ts` | Asks for the types of a long chain in order, so that TypeScript does not overflow its stack (`test/migrate-type-order.test.ts`) |
| `migrate/knots.ts` | Sets that are made of each other, found once per circle (`test/migrate-knots.test.ts`) |
| `migrate/parse.ts` | A module of which only the text is known, as `.ts` or as `.tsx` |
| `migrate/report.ts`, `migrate/roots.ts` | The report, and its items by root cause. `roots.ts` only reports: it changes no conversion and no count (`test/migrate-roots.test.ts`, fixture `convex-roots`) |
| `migrate/left-out.ts` | A file that the codemod throws on: what is written in its place (`test/migrate-left-out.test.ts`) |
| `migrate/chains.ts` | A chain of functions that is too long for the stack. Only once the stack ran out are the chains measured, with lists: the file where one gets too long is left out, the item names the function, and `Analysis.cut` ends the chain there for every rule (`test/migrate-chains.test.ts`, in a Node with the CLI's stack: that of a Vitest worker is larger) |
| `migrate/verify.ts` | `--verify`: `ember codegen` and `tsc` on the output, file by file: TypeScript itself crashing on one is a line for that file, and exit code 1 (`test/migrate-verify-crash.test.ts`) |

## What becomes synchronous

**An `await`.** `migrate/awaits.ts` has the two answers: nothing can wait there, and it is dropped, or it becomes `syncValue(...)`, which refuses a Promise when it
runs (`test/migrate-awaits.test.ts`, over `test/migrate-oracle.ts`: what the original refuses, the converted app refuses; `test/migrate-callee.test.ts`).

**Which function a call runs, and who calls it.**

| File | What it decides |
|---|---|
| `migrate/callers.ts` | Who may call a function. It becomes synchronous only when every caller is seen and runs as a query or a mutation (`test/migrate-callers.test.ts`, `migrate-handed.test.ts`) |
| `migrate/records.ts` | Where a function goes, and what a call may run, through constants, records, lists and arguments. It knows all or nothing (`test/migrate-several.test.ts`, `migrate-may-run.test.ts`, `migrate-callback-names.test.ts`) |
| `migrate/classes.ts` | Which method of a class runs: only one that is seen to |
| `migrate/member-writes.ts` | Whether a function of an object may be another by the time it is called (`test/migrate-member-writes.test.ts`) |
| `migrate/uses.ts` | Whether every use of a function is known |
| `migrate/run-by.ts` | Which functions may run another, kept per function |
| `migrate/handed-out.ts` | At which call a function goes to a package, and where the app goes to that package |
| `migrate/packaged.ts`, `migrate/blind.ts` | What a package may be given (a primitive, or a literal seen whole), and which callbacks cannot come to a `ctx` |
| `migrate/tested.ts` | What the app's tests give a function, read by syntax: tests are not in the program |

**Which `ctx` it is.**

| File | What it decides |
|---|---|
| `migrate/own-ctx.ts` | Whether a `ctx` is the one that Ember made |
| `migrate/real-ctx.ts` | Whether a `ctx`, or its `auth`, is the one that Convex gave |
| `migrate/own-members.ts` | What the app puts in the place of a member of a `ctx`: only a function that passes the call on (`test/migrate-own-members.test.ts`) |
| `migrate/given-ctx.ts` | A `ctx` that a function gives back with members of its own (`test/migrate-run-shapes.test.ts`) |
| `migrate/ctx-parts.ts` | A helper that takes one member of the `ctx` by its type (`test/migrate-ctx-parts.test.ts`, `migrate-ctx-callbacks.test.ts`) |
| `migrate/carriers.ts` | Classes of the app that only hold a member of Convex's |
| `migrate/given-queries.ts` | Helpers that are given a query by a type of the app's own, written in the call or made by another function (`isMadeQuery`), which is read once at most (`test/migrate-given-queries.test.ts`) |
| `migrate/db-call.ts` | What a call of `ctx.db` is given: with the id alone, or with the table first (`test/migrate-table-first.test.ts`) |
| `migrate/generators.ts` | Where the value of an `async function*` is read (`test/migrate-generators.test.ts`) |

**A helper without a `ctx`, such as one that hashes.** Actions call it too, so what an action sees must not change.

| File | What it decides |
|---|---|
| `migrate/total.ts` | The closed list of what cannot fail (a new form needs a row in `test/migrate-hash.test.ts`) |
| `migrate/races.ts` | What is read sooner than it was, once the hash waits no more (`test/migrate-races.test.ts`, `-found`, `-left`, `-packages`). `before` asks it of a hash in a helper that becomes synchronous itself: what the helper reads after it is looked for among what runs beside each call of the helper, on the way up to what stays async, and another run of the helper counts unless the first is over (`isAtOnce`). What a call only names is not read there (`isNaming`: `out`, of `hashInto(chunk, i, out)`), or each helper that fills what it is given would have an item; what the helper's parameters read as it is called is (`takesOut`: `{ n }`, `was = st.n`), however many helpers are between (`isBelow`). `this`, of a method, is what the call has before its dot. An object that another call beside it gets by a list, a map, a field or its own `this` counts as given to that call (`alsoNamed`). What runs with no call that names it is in `touches.ts`: an iterator of the app (`stepped`), a class of the app under the type of the language's (`ofDerived`), a handler where its event is raised on the object that it is set on (`handlersOf`; `placesOf` follows that by name, through parameters, options, lists and what a function gives back, and a handler of any other object is nothing to it: nearly every `abort()` of an app is of a timeout around a `fetch`; `byCall` takes a signal and its handler from the same call of a helper, and `madeField` tells two fields of a class apart), what a class is given for a parameter that is a member (`injectedAs`: where one is not found the rest counts only beside other members of that name, for a `now = Date.now` somewhere is no reason to doubt every clock), and what the app writes under the name of a package's method, as a cast may put it there (`castAs`). What a package gives, or is given in a member (`job.onDone = f`), says nothing: a client with a `quit()` and a parser with an `ontext` look the same as a job that goes on, so these are lines of the guide and no items |
| `migrate/frames.ts` | Which calls of a helper gave it the function that a hash is in: `timed(async () => await hash("a"))` beside another `timed(...)`. A call is left out on the way up only where it surely gives another function and nothing can wait for this one by it: the helper waits for nothing but what it is given and calls nothing else of the app's, and no Promise on the way up is kept (`inFlight ??= timed(f)`) (`test/migrate-races-given.test.ts`) |
| `migrate/action-calls.ts` | `ctx.runQuery` and the like in an action give a new value, which nothing left running reaches (`test/migrate-action-calls.test.ts`) |
| `migrate/left.ts` | Calls left under way with the `ctx` (`test/migrate-left-under-way.test.ts`; that a `ctx` ends with its function: `packages/server/test/ended-ctx.test.ts`) |

## Promises that are kept

In Convex a load starts where it is called and answers where it is awaited; synchronous, both happen at the call.

| File | What it decides |
|---|---|
| `migrate/started.ts` | A Promise that is not awaited where it is made keeps its function async, unless the way it is written is on the list (`judge`) and `touches.ts` shows that the calls beside it do not mind (`test/migrate-started.test.ts`, `-again` what a second run does, `-table` every way by everything done with it) |
| `migrate/held.ts` | A kept Promise, and a caught `Promise.all` of writes, which becomes server `runAll`: `tells` for what a cache or a slot holds, `early` for an element; `throwsAtOnce`: the list of what may throw as a later element of a caught list is made (`runsAtOnce`: what code of the app it runs; `isRisky`: what fails by itself). That one is a list of what is wrong: of what cannot fail it would refuse `row.title.trim()` (`test/migrate-held-forms.test.ts` also makes random ones; `migrate-held.test.ts`, `migrate-promise-all.test.ts`, `migrate-early-throw.test.ts`, `migrate-insert-order.test.ts`) |
| `migrate/caches.ts` | A cache of Promises, in a variable, in a field of a per-call object, or in a module's `WeakMap` keyed by `ctx`, or by a value that a builder keeps for its triggers. The last rests on a new `ctx` per call: `packages/server/test/ctx-identity.test.ts` (`test/migrate-caches.test.ts`, `migrate-cache-shapes.test.ts`, `migrate-rule-records.test.ts`, `migrate-once.test.ts`). `asPromise`: what a function that never waits does with an entry; a test of one by a name is refused there. `presence`, and `planHas` of held.ts: elsewhere a test is written as `has`, but for one that only decides whether to load that key (`isReload`), and is refused where something that is put there is not known to be a Promise (`unsure`). No type of a result says that an entry is there (`migrate-cache-entries.test.ts`) |
| `migrate/kept.ts` | Where a failed load may be asked for again: the cache holds `keep(...)` of `packages/server/src/keep.ts` (`test/migrate-kept-*.test.ts`) |
| `migrate/one-load.ts`, `migrate/set-again.ts` | Whether calls that take turns ask for the same load, and whether a member may be set in between (`test/migrate-one-load.test.ts`) |
| `migrate/given-away.ts` | An object that a package has too, before it is full (`test/migrate-given-away.test.ts`) |
| `migrate/value-maps.ts` | Whether a generic helper's `Map` holds values and never Promises (`test/migrate-value-maps.test.ts`) |

A cache that is gone when the failure of its load is caught has its own tests: `test/migrate-owner-gone*.test.ts`, over the app of `test/owner-gone-app.ts`,
and `migrate-own-cache.test.ts`.

## What a call reads and changes

Calls that took turns in Convex run one after the other in Ember. `migrate/touches.ts` says what two of them may not share.

- It lists the kinds of code that have no effect (`STILL`) and takes the rest for one that may do anything (`ALL`). A new form goes there only with a row in both
  tables of `test/migrate-touches.test.ts`. It is read once `Analysis.settle` has settled.
- It also says when an item of a `Promise.all` writes its own row by what it read of it, over a list that may have one id twice: `started.ts` makes that an item to
  review (`test/migrate-shared-rows.test.ts`).
- What the database gave is data, all the way down: `test/migrate-rows.test.ts`, `migrate-accessor-rows.test.ts`.
- An object behind a `Proxy` goes by the types that the app says it is, too: by a type guard, a cast, or an `any` that is followed to it (`rename`, and `typesHeldBy` for what was put in an `any` and is read out of it by any member; `test/migrate-said-types.test.ts`, which also has each function of the language that asks a `Proxy` for something). A getter that is put on an object goes by them in both directions.
- What two calls share is asked by the value, not by its type or its name: an object behind the type of a text (`texts`), one that is twice in a list (`hasTwice`), a
  regular expression with a `y` (`isRestarted`, asked only in an app that has one, or that makes one in a way that does not show it: `isRegExpGiven`, `compiled`): `test/migrate-shared-values.test.ts`. `hasTwice` lists what is wrong and not what is right:
  a list of which nothing is known is most often a list of rows, so the forms that it misses convert, with the item to review `parallel-writes`, which asks a person whether two are the same.
- A rule that refuses is tried on handlers with Convex's generated types too, `test/migrate-ordinary.test.ts`: none of them may get an item.

| File | What it decides for `touches.ts` |
|---|---|
| `migrate/points.ts` | By which type and which member something is read or changed |
| `migrate/parts.ts` | Which parts of an object a function changes, of what it is given |
| `migrate/mixed-in.ts` | What a member may have come to by a spread, by `Object.assign` or from the class above |

More shapes of it: `test/migrate-list-members.test.ts`, `migrate-memo-locals.test.ts`, `migrate-two-kits.test.ts`, `migrate-quiet-proxies.test.ts`,
`migrate-changed-late.test.ts`, `migrate-after-catch.test.ts`, `migrate-catch-names.test.ts`, `migrate-imported-names.test.ts`.

## What outlives a call

One isolate serves several shards, so what one tenant's call leaves in a module may answer another's.

| File | What it decides |
|---|---|
| `migrate/module-state.ts` | A value of a module is refused unless every use of it is on its lists of what changes nothing. A constant of plain data whose uses cannot all be followed (`isData`) is frozen by server `deepFreeze`, unless a write to it is seen or would be caught (`test/migrate-module-state.test.ts`, `migrate-kept-alike.test.ts`, `migrate-caches-of-actions.test.ts`, `migrate-specs.test.ts`; the ground for it on Workers: `test/kept-promise.test.ts`) |
| `migrate/keeps-nothing.ts` | Which objects and functions of a package keep nothing of a call: a list, each with its reason (`test/migrate-kept-between.test.ts`) |
| `migrate/named-in-package.ts` | By what name of which package an expression goes, however it is imported |
| `migrate/module-effects.ts` | What a module does as it loads, in Convex's set of modules and in Ember's (`isDiscovered`, `lazyActionModules`; `test/migrate-auth-load.test.ts`) |
| `migrate/loads.ts` | What Convex loads to run a function, so which triggers it had (`test/migrate-loads.test.ts`); `from(sf)` is all that a file may load |

## Builders, triggers and transaction state

The design is [txn-state.md](txn-state.md) (#240).

| File | What it decides |
|---|---|
| `migrate/builders.ts` | Whether a builder of convex-helpers converts whole. If not, it refuses every call. `nesting`: `ctx.innerDb` becomes `trigger(fn, { nested: false })` (`test/migrate-builders.test.ts`; constants, `onSuccess` and `extra`: `migrate-customizations.test.ts`; its awaits: `migrate-builder-awaits.test.ts`) |
| `migrate/wrapped.ts` | The app's own functions that take a builder and give one back (`test/migrate-wrapped.test.ts`) |
| `migrate/db-uses.ts` | What the app does with a `db` besides calling it: Ember has one where `triggers.wrapDB(ctx)` gave another (`test/migrate-wrapped-ctx.test.ts`) |
| `migrate/table-lists.ts` | The tables that a loop, or a `forEach`, registers triggers on (its form: `loopAt`, `analyze.ts`): which values the names may come from, and that nothing changes them in any file. A new form is a row of `test/migrate-trigger-lists-forms.ts` (`REFUSED`, `READS`) or an app of `test/migrate-trigger-lists.test.ts` |
| `migrate/runs.ts` | Which file runs for an import, by esbuild with the settings of Convex's CLI, once per app and only when a list has a part in another file. Never work that out by hand |
| `migrate/inner-db.ts` | What a trigger gives `ctx.innerDb` to (`test/migrate-inner-db.test.ts`, refused forms in `test/migrate-inner-db-forms.ts`) |
| `migrate/trigger-writes.ts` | Writes that fired no trigger in Convex and do in Ember, and where a `ctx` with a builder's value goes (`strayUse`; `test/migrate-trigger-registry.test.ts`) |
| `migrate/caught.ts` | Where an error is caught while the mutation goes on (`test/migrate-caught-triggers.test.ts`) |
| `migrate/claims.ts` | What is done once in a transaction by a mark on the `ctx` (`test/migrate-trigger-queue.test.ts`) |
| `migrate/states.ts` | What a builder keeps for its triggers becomes `defineTxnState`: one per value, or one with `keep` for an object that has several, whose `onSuccess` moves as it is written. What makes a value and what reads its record are closed lists (`isFresh`, `Uses.isOnlyRead`); `readsOf` finds the reads and the types of a `ctx` that lose the key (`placeOf`: the closed list of places, any other refuses), `nameStates` names them |
| `migrate/streams.ts` | `stream(ctx.db, schema)` and `mergedStream`: one that is used again, or a merge of a merge, is an item (`test/migrate-streams.test.ts`) |

The tests of `states.ts`, by what a new row is about: an accepted form and its variations, `test/migrate-states-forms.test.ts`; how a `ctx` gets to a read, how it
is read and in which file, `-ways`; case by case, `-held`; what a package is given, `-packages`; shapes that no type tells, `-unseen`; what is built without the
builder, `-beside`; several values in one object, what may change its record, and where the type of a `ctx` is written, `-registry`; a flush of what nothing
used, `-unused`; the worked example of docs/migrate-from-convex.md, read from that file, `-by-hand`. `test/migrate-states-app.ts` type-checks what was written for
all the apps of a test file, in one program.

## Identity and Better Auth

| File | What it decides |
|---|---|
| `migrate/identity.ts` | What the app reads of the identity, and which claims are rewritten (`test/migrate-claims.test.ts`; every way an identity goes and every way to write to an `auth`: `migrate-claims-routes.test.ts`; beside the folder: `migrate-outside-identity.test.ts`) |
| `migrate/better-auth.ts` | What of `@convex-dev/better-auth` converts, and what is reported (`test/migrate-better-auth.test.ts`, golden fixture `convex-better-auth`; writes: `migrate-better-auth-writes.test.ts`; options and the environment: `migrate-better-auth-options.test.ts`, `migrate-auth-env.test.ts`) |
| `migrate/auth-config.ts` | Writes `ember/auth.config.ts` |
| `migrate/auth-path.ts` | The path of an option from its literal to `betterAuth()`, by how it is written. Anything else closes that option (`test/migrate-auth-path.test.ts`) |
| `migrate/auth-compat.ts` | Writes `authCompat.ts` and `notConverted.ts` |
| `migrate/auth-fields.ts` | The fields that a converted write may set, held equal to Better Auth's own tables |
| `migrate/component-version.ts` | What the installed release of the component did |
| `migrate/reserved-tables.ts` | App tables with one of Better Auth's names |
| `migrate/routes.ts` | HTTP routes on a path that Ember serves itself |

What cannot be carried over makes the output fail closed: `test/migrate-better-auth-closed.test.ts`, `migrate-outside-closed.test.ts`. `test/auth-apps.ts` generates
apps (how an option is built, what touches it, where that loads, the way to Better Auth, the route) for `migrate-auth-property.test.ts` and
`migrate-auth-touches.test.ts`: equal options, or closed. A new shape goes in its lists.

## The rest of an app

| File | What it decides |
|---|---|
| `migrate/outside.ts` | Server modules outside the functions folder: copies under `ember/_server/`, in the program as files of the folder, so no rule knows of them (`Analysis.rel` is the path in the output, `Analysis.name` the original's; `test/migrate-outside.test.ts`) |
| `migrate/env.ts` | The app's env vars, and `storage` and `limits` in `ember.config.ts` (`test/migrate-env.test.ts`) |
| `migrate/error-classes.ts` | Classes that extend `ConvexError` (`test/migrate-error-classes.test.ts`) |
| `migrate/package-functions.ts` | A Convex function that a package made and the app exports (`test/migrate-package-functions.test.ts`) |
| `migrate/written-types.ts` | The types that the app wrote for functions and queries. It decides nothing about what converts (`test/migrate-written-types.test.ts` type-checks each app before and after) |
| `migrate/stored-blobs.ts`, `migrate/buffers.ts`, `migrate/id-patterns.ts` | Values that are others on Ember: a stored file used as a `Blob`, an `ArrayBuffer` in an answer, a check that only takes Convex's ids (`test/migrate-values.test.ts`) |
| `migrate/run-once.ts` | The actions given to the scheduler or a cron, which Convex runs at most once: one item for the app (`scheduled-actions`; `test/migrate-values.test.ts`) |
| `migrate/crons.ts` | Crons, classed for due indexes: suggestions only (`test/migrate-due.test.ts`) |
| `migrate/within.ts` | Tables whose rows are written together with a parent's, for `.within()` ([within.md](within.md)): suggestions only (`test/migrate-within.test.ts`) |
| `migrate/components.ts` | Local components: skipped, and reported once |
| `migrate/component-calls.ts`, `migrate/component-options.ts` | The official components with a `/convex` entry: imports, calls, and the options each takes (`test/migrate-components.test.ts`; what is refused: `migrate-component-forms.test.ts`) |
| `migrate/component-entries.ts` | Generated from the entries' types by `bun packages/cli/scripts/component-entries.ts`: run it after a change to what a `/convex` entry exports (`test/component-entries.test.ts` fails when it is stale) |
| `migrate/deps.ts`, `migrate/libraries.ts` | Which libraries run in an action; `libraries.ts` is a copy of the spike's verdicts (`test/migrate-libraries.test.ts`) |
| `migrate/test-files.ts`, `migrate/test-sync.ts` | A `convex-test` suite, for both commands: what it imports, and what it does with a function that became synchronous (`test/migrate-tests.test.ts` converts and runs the suite of `test/fixtures/convex-gym`; `migrate-test-sync.test.ts`) |

Also: `test/migrate-definitions.test.ts` (handlers that are not written in the call), `migrate-helper-modules.test.ts` (each way to import convex-helpers) and
`migrate-patterns.test.ts` (small snippets of what the analysis follows).

## `ember migrate convex-client`

It shares only the conversion of tests and `migrate/id-patterns.ts` with the above, changes only names of modules, and lists what it does not know.

| File | What it decides |
|---|---|
| `migrate-client/names.ts` | The closed list of modules and names that move, and why each other name stays (`test/migrate-client-names.test.ts` holds it to the real exports of both sides) |
| `migrate-client/find.ts` | Where the client code is, and what its imports resolve to |
| `migrate-client/rewrite.ts` | One file: one test per form and per item in `test/migrate-client.test.ts` |
| `migrate-client/native.ts` | `--native`: which names may come from Ember's own packages (`test/migrate-client-native.test.ts`) |
| `migrate-client/config.ts`, `migrate-client/vite-alias.ts` | What a config of a bundler or a test runner says of the Convex folder |
| `migrate-client/index.ts`, `migrate-client/report.ts`, `migrate-client/command.ts` | The run, the "half moved" notice and the report |

`test/migrate-client-app.test.ts` type-checks the fixture `convex-client` with Convex, converts it with no edit by hand, and type-checks and runs it on Ember.

## The oracles of the tests

| File | What it runs |
|---|---|
| `test/convex-oracle.ts` | An app as it was written, under the real `convex` and `convex-helpers`, over an asynchronous `ctx` in memory (itself tested in `convex-oracle.test.ts`) |
| `test/convex-sim.ts` | A function in a loop that takes turns as Convex's does, against its conversion over the same rows |
| `test/migrate-oracle.ts` | An access check before and after: who was refused is refused |
| `test/migrate-app.ts` | A whole app, both ways, for someone signed in and for nobody |
| `test/transpiled.ts`, `test/references-check.ts` | What these keep: a text transpiled once, the innermost node at each place of a file (`test/kept-by-tests.test.ts`) |
| `test/migrate-registry-app.ts`, `test/migrate-states-app.ts`, `test/component-app.ts` | Shared apps: triggers, states, components |

Each test file has a process of its own. One process for many files (`isolate: false`) was measured in #962 and left out. On the same machine, in turn, it saved
11% of the codemod's jobs, and it hides bugs: a file sees what an earlier one left, which a guard finds only in part, and a fault that only the first conversion of
a process has turns fewer files red. Not to be tried again without a new reason.

Several suites also make programs at random. `EMBER_BUILDERS_SEED` and `EMBER_TEST_SEED` choose the seed, `EMBER_PROPERTY=1000-1160` a range for the Better Auth
apps. A failure prints its seed: keep that program as a row.

## Adding a shape

1. Write the smallest invented app that has it, and run it on the original side first: what does it answer, in which order, and what does a failure leave?
2. Find the file whose list refuses it. The item in the report says which rule spoke; the header of that file says what the list has to prove.
3. Add the form with its proof as a comment, a row that converts and answers the same, and rows for the nearest forms that must stay refused: one more statement, a
   cast, another name for the same object, a write in another file.
4. Run the file's own tests, then the ones of the files that ask it, then `test/migrate-convex.test.ts` and `test/migrate-scale.test.ts`. The CLI's suite is large: run
   one or two files at a time.
5. Measure on the corpus. If a number went down, lock it in with `--update` in the same commit.
6. Update the lists in [docs/migrate-from-convex.md](../migrate-from-convex.md) when a user can now write something, or has to do something else.

## Measuring

`scripts/convex-corpus-ci.ts` runs the public apps of `test/corpus/manifest.json` (pinned commits and hashes) against `test/corpus/baselines.json`, and fails when
`manual`, `roots` or `tsc` goes up. `scripts/convex-corpus.ts` measures one app, prints four numbers and nothing else, and is safe on a private one. The CI row is
`test (convex-corpus)`; the scripts' own tests are `scripts/convex-corpus.test.ts`. How to use both, and what may be recorded:
[Measuring the codemod on a corpus](../migrate-from-convex.md#measuring-the-codemod-on-a-corpus).

A count that goes down is no proof that the output is right. That is what the rows are for.
