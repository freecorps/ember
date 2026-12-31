# Transaction state, converted builders and merged streams (#240)

Status: **accepted**, with the answers in §5. All of it is implemented. Sources: convex-helpers' source and docs, the public corpus, #240's text. "Checked" means run on `main`
(`c556b7ab`) or read in convex-helpers' source.

Many Convex apps build their own `mutation` with convex-helpers: `customMutation` for the permission check, `Triggers.wrapDB` for
the triggers, objects that triggers fill during the mutation and `onSuccess` writes out at the end. This document says what the
codemod does with each piece, and adds the two things Ember lacks: state for one transaction, and a merge of ordered queries.

## 1. Slices

| Slice | What | Needs | Independent review |
| --- | --- | --- | --- |
| **A1** | Codemod: a builder that is not converted refuses every call. Nothing it does is dropped silently. | nothing | **Yes**: it decides whether a permission check survives |
| **A2** | Codemod: the conversions of §2, and the three type names | A1 | No, unless A1's rule changes |
| **B** | `defineTxnState` in the engine, and its codemod mapping | A2 for the mapping | **Yes**: the write path |
| **C** | `mergeStreams` | nothing | **Yes**: cursor and read ranges |

I split the expected A in two, and put D (the types) in A2. A1 is small and closes a hole that exists today, so it should not wait
for the conversions. D is three names, which `@freecorps/ember-server` exports as Convex does and the codemod keeps
(`SAME_NAME`): `IndexRange`, `ExpressionOrValue` (Ember's `ExprOrValue`) and `NamedTableInfo<DM, "t">` (`DM["t"]`). A1 and A2
ship without B or C.

## 2. A: the builders

### What happened before A1 (checked by running the codemod)

| Source | Output | Effect |
| --- | --- | --- |
| Inline `{ args, input }` whose `input` returns `onSuccess` | `.use()` without `onSuccess`; the review item does not say so | The hook never runs |
| `input: (ctx, args, extra = {})` that checks `extra.role` | `extra` is never passed; the call's `role: "admin"` is ignored | **The check is skipped: fails open** |
| `customCtx(async (ctx, extra) => ...)` that checks `extra.role` | The same: `customCtx` hands its function `extra` too | **Fails open** |
| `customCtx` returning `db: wrapDatabaseReader(...)` | Converted, with a review item | Its `db` is async, so `ctx.db.get()` is a Promise, always truthy: `if (!doc) throw` passes. **Fails open** |
| Inline, returning non-empty `args` | Those args are dropped | The handler reads `undefined` |
| Named constant, `input() {}` method, `customCtxAndArgs`, `zCustom*` | Left as it is, `custom-builder` manual | Does not compile |

### The rule (A1)

**A builder converts completely or not at all.** It converts when every part of it is in the forms listed under "What A1 converts". For anything else the
codemod emits a builder that refuses:

```ts
// TODO(ember-migrate): orgMutation refuses every call until it is ported: `input` returns `onSuccess`: return it from the middleware. It was:
//   customMutation(mutation, { args: { org: v.id("orgs") }, input: async (ctx, { org }) => ... })
export const orgMutation = mutation.use({ args: { org: v.id("orgs") }, handler: notMigrated<{ member: Doc<"members"> }>("orgMutation") });
```

- `notMigrated` is part of `@freecorps/ember-server`. The engine sees it in the chain when a function is defined: the function is registered, and every
  call throws `InvalidFunction` after argument validation. No other middleware, `authorize` or handler of it runs, whatever its place in the chain.
- Its functions still register, so codegen goes on. The builder's inline `args` stay, and so do the function's. An argument whose validator is not
  one of Ember's (zod) is left out.
- The original source stays in the comment. The item is `manual`, names each part that stopped the conversion, what replaces it, and
  the functions built with it. Nothing else is reported about code that is only in the comment.
- The builder's ctx additions keep their types where the codemod can print them, else `unknown`. A stub adds type errors only where a
  handler used those fields.
- **It is not silent.** `ember codegen`, `ember dev` and `ember deploy` print one warning with the number of refusing builders and of the functions
  behind them, those of the app's components too. The report has a row for them, and `--check` prints it. The deploy goes on: a missing auth option (`todo()`, #238) can let
  someone in, a stub cannot. A `--prebuilt` deploy runs no codegen, so it does not print it.

### What A1 converts

The rule lists what converts, never what does not: a part that is in no form below refuses by itself. A static type never shows that a
key is absent: a cast, an annotation or an overload can hide a `db`.

| Part | Forms |
| --- | --- |
| Names | `customQuery`/`customMutation`/`customAction`, `customCtx`, `Triggers`: convex-helpers' own, by symbol and module, through the app's barrels. The app's own function of one of these names refuses |
| Base | A builder of Convex, a `const` that is one, or one made from it by another builder |
| Customization | `customCtx(fn)`, or `{ args, input: fn }` written inline |
| The function, and those it calls with `ctx` | One visible declaration: a function expression, a `const` or a `function` with one signature, never reassigned. No rest parameter, no default for `ctx` or `args`, no `arguments` |
| `ctx` | The function's own parameter, used only for `ctx.db.get`/`query`/`normalizeId`, `ctx.auth.getUserIdentity`, `ctx.storage.getUrl`/`getMetadata`, `ctx.runQuery` (and an action's `runMutation`/`runAction`), to read a field that an earlier builder added (`ctx.user.role`), or as an argument of a function of the app held to the same rule |
| What it returns | An object literal (for `input`, `{ ctx: {...}, args: {} }`), or a `const` that is one and is used nowhere else. Every key is written out, or comes from a spread of another such literal or of `ctx` itself. None is a member of Convex's `ctx` (`db`, `auth`, `storage`, ...) |
| Promises | In a query or a mutation, awaited where they are made, or returned by the function that makes them. In an action, no function it reaches became synchronous: `getUserIdentity()` without its `await` is always truthy. For the same reason a function becomes synchronous only when everything that may call it runs as a query or a mutation (below); otherwise the builder refuses |
| The identity | Whether there is one, `subject` and `issuer`, followed through constants, parameters, object and array literals and the functions that return it. Where it is lost (`JSON.stringify(who)`, a function that may be another, `arguments`): refused. `email`, `name` and `emailVerified` are read under `claims`, where every Ember token has them: `who.email` becomes `who.claims?.email` when the ctx is one that Convex made (the first parameter of a registered function, through helpers whose every call passes one; never an object of the app, `{ ...ctx, auth }`), every use of the identity and of its aliases is a read by name, a presence check or an argument of the global `console`, the code does not tell `null` from `undefined`, nothing in the app writes to a member `auth` or `getUserIdentity` of any object (nor may, by a computed name or `Object.assign`), and the app's `ember.claims` is written out in place and returns none of the three. Otherwise all its claims stay, with the item. The other claims are the app's, so `if (who.banned) throw` (or `"banned" in who`) would let everyone in: refused |
| `args` | `{ name: validator }`, a `const` that is one, or `SessionIdArg` (written out as `{ sessionId: v.string() }`, also in a spread: `{ ...SessionIdArg, name: validator }` becomes `{ sessionId: v.string(), name: validator }`) |
| The handlers, when `args` is not empty | convex-helpers takes a builder's arguments away before the handler; in Ember they stay. So every function built with it is in sight, declares none of them, and reads its arguments by name, those not among them |
| `customCtx(triggers.wrapDB)` | Convex's own `mutation`, when each use of that `Triggers` is `wrapDB` or a top-level `register("table", (ctx, change) => ...)` whose function converts, only reads through `innerDb` and reads no other claim. The report has one item for the app, whatever form `wrapDB` has: it names the functions that write, or may write, to a table with a trigger without `wrapDB` (`trigger-writes.ts`), since there the trigger runs only in Ember. In Convex a write runs the triggers of the `Triggers` that wraps its `db`, and in Ember those of all: with more than one, it also names the functions and the triggers whose writes reach a table of another (a builder that does so itself, or in a flush, refuses). Manual when there is one, or when two `Triggers` have the same table; else a review item. It also says that Ember fires no trigger for a write that changes nothing |
| A builder made from itself | `const d = e; const e = d;`, or two builders each built on the other: refused, with an item. The chain is walked without recursion, so its length has no limit |
| What is seen | A `Triggers`, a `const` or a builder in a module that is taken whole (`import()`, `export * as`, a namespace used as a value) refuses. A file outside the functions folder is read when the app imports it |

**Who may call a function** (`callers.ts`, #529). This holds for every function of the app, not only for a builder's. It becomes synchronous only
when each place it is called is in the function of a query, a mutation, their builder, a trigger or a callback that an official component runs in one
(`COMPONENT_CALLBACKS` in `apis.ts`), or in another function for which the same holds. `records.ts` follows it there through constants, records and lists
of functions, and the functions of the app that are given it or return it. An action, a library, a value that is changed or kept, or a module taken whole are
callers nobody sees, and no type is asked: `requireUser(ctx as any)` hides nothing. The references are found by symbol in every file of the program that is
neither a declaration nor a package, through any number of renames and barrels (`references.ts`; the tests hold it to TypeScript's own `findReferences`), and
the default answer is "unknown": a call in a file outside the functions folder is not in known code, and a module whose namespace leaves (`import()`,
`export * as`, a namespace used as a value) exposes all it exports, what it exports from other modules included. An import that does not resolve may be of whatever has that name, and a file that is
not converted (a local component) is read for its calls. A function in an object (`const checks: Checks = { user }`) is followed through the uses of the
object itself, never through those of its type: `checks.user` is this one whatever `Checks` is. Unknown is all that is in a `namespace`, in a class that is only a value (`{ Guard: class { … } }`), or in one that gives itself out while it
is defined (a decorator, `this` or its own name in a `static` block or initializer). Such a helper stays async, and gets a synchronous copy for queries
and mutations when it is a named top-level function with a `QueryCtx` or `MutationCtx`; else it is a manual item that names the caller. Tests are not
callers: they are not deployed. The function of an action's builder is not one either, since that builder refuses when something it reaches became
synchronous. Not covered: an action that calls a registered function's own handler (`list._handler(ctx, args)`), and one that gets an instance of a class that a query
made and kept in module state. Missed by the walk, and stopped by the check below: a function that reads `this` and is put in an object after it is written
(`R.run = function (this: …) { … }`) or is typed `any` or `Function`, and a function that gets the ctx inside an object, from a rest parameter or from module
state. A helper is read once for each parameter, and each member of it, that something is handed to it by, however many call it. The reading of one function ends after 50,000 steps and that of the app after 500,000 (`records.ts`; a generated app of 600 modules takes a tenth): what is
left is unknown, so the time has a ceiling.

**And the converted code checks itself.** The walk is not a proof: JavaScript has more ways to reach a function than it follows, and one missed way would
let an anonymous caller in (`if (!who) throw` only asks whether a Promise is truthy). So a form without a rule is "unknown", and each helper made
synchronous, in place or as a copy, wraps its calls that are a Promise in an action (`ctx.auth`, `ctx.storage`, `ctx.scheduler`, `ctx.run*`) in `syncValue`
(contracts.md), in the default of a parameter too: there it throws, and the action fails even when its code catches the error. `ctx.db` and `ctx.meta` need none: an action has neither. A
handler written where it is registered has none either, since nothing else gives it a ctx. Until #534, a helper that is **handed** a Promise (as an
argument, by a callback or in a member) is not checked: its `await` goes with nothing in its place.

An option, not built: with that check, a helper with a caller that is not seen could convert in place, without a copy. An action that does call it would
then fail when it runs, where a copy keeps it working. Such helpers are few, so a copy is the better trade today.

**A builder that the app wraps** (`wrapped.ts`): `const query = timed(baseQuery)`. A call that is given one builder gives a builder of its kind when the
function called only calls that parameter, each time with one definition; returns one function of one parameter, whose every `return` is such a call; and
the definition's handler ends nowhere but there, or in a function that does (`records.ts` follows it). The kind is that call's: one function may wrap a
query's, a mutation's and an action's. A query's or a mutation's then refuses every call like any builder that did not convert, with `notMigrated` in place
of the call, so nothing of the wrapper runs. Two wrappers that share a function which wraps handlers are not told apart, and stay unknown.

`input` gets only the arguments its customization declares in convex-helpers, and every argument of the call in Ember. When it uses them as a whole, or
reads one it does not declare, the converted middleware picks the declared ones for it. The names the middleware introduces (`ctx`, `args`) are ones the
function does not use from outside, and a base that is not a name, a member or a call is put in parentheses.

**Tests** (`packages/cli/test/migrate-builders.test.ts`). Each app runs twice, for nobody and for someone signed in: as written, under the real
`convex-helpers` over a small asynchronous `ctx`, and converted, in Ember's engine. A refusal is always right; any other difference in an answer or in what
was written fails. The shapes include every input of the review of #521. 400 random builders are made from parts of which most are in no form above
(aliases, reassignment, casts, overloads, wrappers, member writes, indirect calls), and what replaces `ctx.db` is convex-helpers' own `wrapDatabaseReader`,
in a package the codemod does not convert. For A2, 220 random customizations write, fire triggers, read `extra`, return hooks or share their function with
an action (`migrate-customizations.test.ts`), and the random builders check the three claims in nine ways. This is evidence, not a proof: a hole in a form that neither the shapes nor the generator has would not show.

### What A2 converts

These came with A2, besides what A1's table has. The last row is B's: until then it refuses.

Inline object or named `const`, in the same file or imported from another converted one; arrow, function or method `input`.

| Shape | Becomes |
| --- | --- |
| `args`, `input` returning `{ ctx, args: {} }`, inline, named, a method, or in an object that a constant holds | `.use({ args, handler })` returning `{ ctx }` |
| Second parameter of a `customCtx` function (`extra`) | As the third parameter of `input`, below |
| `onSuccess` in the return | `onSuccess: (_ctx, result) => original({ ctx, args, result })`, over the ctx `input` received. When it reads `args`, these are a shallow copy made before the handler runs: convex-helpers gives the handler the copy, and `onSuccess` the call's own. An object inside the arguments is the same one for both, in both |
| Third parameter (`extra`) | A factory: `withRole({ role: "admin" })({ args, handler })`. Each call site moves its extra keys there, and a builder made from it gives it `{}`, as in convex-helpers. A call whose keys cannot be read, a builder taken as a value, or a function that writes to `extra` or hands it on whole (in convex-helpers the definitions on top of it share one `{}`), refuses |
| A function that an action uses too | The builder takes its synchronous copy (`requireUserSync`), the action keeps the original. One with no name of its own, or in an object, refuses |
| `customCtx(fn)`, `NoOp` | `.use(fn)`; the base builder |
| `customCtxAndArgs({ args, input })` | As the object form |
| `customMutation(customA, B)`: a wrapper on a wrapper | `a.use(B)`. Order is the same: A's `input`, then B's |
| `triggers.wrapDB(ctx)`, as `db` or spread | `ctx`: Ember fires triggers on every write. Where something may keep it (a name, an argument, a list), `{ ...ctx }`: convex-helpers gives an object of its own too, so a member that is set on one of the two is not on the other. Its `db` is another object there as well, with an `insert`, a `patch`, a `replace` and a `delete` of its own; Ember has the one `ctx.db`, and a copy of it would share those four. So an app that wraps gets one manual item (`trigger-builder`) that names each use of a `db` that is not plain. Plain are: a method called on it, also through a constant; a name, or a parameter of a function of the app, whose every use is plain; and what convex-helpers only reads through (`relationships`, `rowLevelSecurity`, `pagination`, `stream`, `validators`; of `rowLevelSecurity` the second argument alone, since its rules get the first). A write to it, a comparison, and any other place it is put (a member, a setter, a list, what a function answers, a class, a package) is named there and not followed further, so this names more than it must. Not seen: a package that is given the whole `ctx`, and a `db` found by enumerating a `ctx` (`Object.values(ctx)`) or by a key that is not known, where nothing says that it is a `ctx`. Other fields added in the same place stay. Every `return` must wrap: a mix refuses, and so does `{ ...triggers.wrapDB(ctx), ...ctx }`, whose `db` is the plain one |
| `ctx.innerDb` reads, in a trigger | `ctx.db`, synchronous: the two read the same. A trigger that hands it on where it is not followed refuses every write to its table |
| `ctx.innerDb` writes, in a trigger | `ctx.db`, and the flag of "`innerDb` writes" below |
| `{ ...ctx, touched }` in `wrapDB`, for the triggers to fill | A `defineTxnState` (§3 "Codemod mapping"). When nothing else is left of the builder, it is its base |
| `returns` | Unchanged |

The arguments keep A1's rule: a builder is a stub when a handler (or `onSuccess`) uses its whole `args`, or when it and a function built with it declare
the same argument.

### What stays manual (a stub)

| Shape | Why | What the item names |
| --- | --- | --- |
| Non-empty returned `args` | Ember has no way to change the handler's args | Return them in `ctx` |
| Two or more `onSuccess` in one chain | convex-helpers runs the last wrapper's first, Ember the first's | One `onSuccess`, or a slot with `order` (B) |
| Any other `db` override (`wrapDatabaseReader`, `wrapDatabaseWriter`, own code) | Async wrapper over a synchronous `db`; dropping it drops row-level rules | `authorize`, or checks in `.use()` |
| `zCustom*`, `skipConvexValidation` | Zod parses, and may be the only validation | `v` validators with refinements |
| A customization built at run time (a call, a condition, a spread of an unknown value) | It cannot be read | `.use()` by hand |
| `input` that awaits something other than `ctx.db`, `ctx.auth` or a converted helper | A mutation's middleware is synchronous | An action that calls the mutation |

`input` may write: Ember's middleware has the same `ctx.db` in the same transaction. It stays a stub when the app has `Triggers` on a table it may write
to: in convex-helpers a write through the plain `ctx.db` fires none, in Ember every write does.

### Timing, compared (checked in both sources)

| Step | convex-helpers | Ember |
| --- | --- | --- |
| Args validated | All, before `input` | The same |
| Triggers | At each write through the wrapped `db`, a `patch` that changes nothing included. A throw does not undo the write | At each write through `ctx.db` that changed a row. A throw undoes that write and is thrown from it |
| `onSuccess` | After the handler, same transaction, original ctx | After the handler, same transaction; the conversion passes the original ctx |
| `returns` checked | After `onSuccess` | The same |
| Commit | After all of it | The same |

One trap: a trigger that reads a field the builder added (`triggers.wrapDB({ ...ctx, viewer })`, then `ctx.viewer` in the trigger).
Ember's triggers also run in jobs and dashboard edits, and get a plain `TriggerCtx`. Such a trigger is converted to **throw**, not to
read `undefined`, until it is rewritten (`if (true as boolean) throw …`: a plain `throw` would leave the rest unreachable, where
TypeScript does not narrow `change` by its `operation`). A value that needs nothing of the call becomes a slot
(§3). One read from it, such as `viewer`, does not: the trigger reads it itself (`ctx.auth`), or the builder puts it in a slot by hand.

The same for who is calling: a trigger gets the `auth` of the `ctx` that was wrapped, and in Ember always the one of who calls. When the app may have put another there (`ctx.auth = system`, `wrapDB({ ...ctx, auth })`, a helper whose callers are not all seen) and the trigger uses `ctx.auth`, the trigger refuses, with a manual item.

### `innerDb` writes

In convex-helpers a trigger's ctx has two databases: `ctx.db` fires triggers, `ctx.innerDb` does not. In Ember the choice belongs to **the
trigger, not the write**, so no write can hide from the audit log:

```ts
export default defineTriggers({
  items: [trigger(refreshTotals, { nested: false }), auditTriggers.items],   // refreshTotals does not run for writes made by triggers
});
```

A trigger with `nested: false` is not queued for a write that a trigger makes through its own ctx. Every other trigger of the table is,
`auditTriggers` included. This is an engine change and ships with B.

| Checked | Result |
| --- | --- |
| Several triggers on one table | Holds. The queue has one entry per trigger and change, so each is skipped alone |
| Order | Holds. Both queues are FIFO. A skipped trigger never enters, and in convex-helpers an `innerDb` write never enters either |
| Nested `ctx.runMutation` from a trigger | **Does not hold if the engine asks "is the queue draining?"** The nested mutation runs while it drains, and in convex-helpers its writes do fire triggers. So the mark is on the trigger ctx's own writer: the nested mutation has another one, and fires them |
| A helper that takes the database, `refresh({ db: ctx.innerDb, scheduler: ctx.scheduler }, id)` | Holds. It writes through the trigger's writer; called from a handler, it writes through the handler's |
| A flush (§3), a job a trigger scheduled | Not writes by a trigger: they fire everything |

The codemod decides per table, over the writes the app's triggers make, those in helpers they call included:

| The triggers' writes to table `t` | Becomes |
| --- | --- |
| All through `innerDb` | `ctx.db`, and `nested: false` on each of the app's triggers of `t` |
| All through the wrapped `ctx.db`, or `t` has no trigger | `ctx.db`, no flag |
| Some of each | Manual: the trigger that writes through `innerDb` refuses every write to its table, and its item names `t` |
| Table not known (no name, and an id whose type is not `Id<"t">`), or what a builder added to `ctx` that is more than data (`ctx.put(...)`) | Counts as a write to every table with triggers |
| In a function that is given `ctx.innerDb` | `ctx.db`, and its writes count as the trigger's own through `innerDb`: the rows above decide. In the forms below only |
| `ctx.innerDb` in any other use, there or in such a function | Manual: the trigger refuses every write to its table, and its item names the use |
| `innerDb` in a flush | The builder is a stub |
| `innerDb` in a handler | The function stays async and has a manual item naming the call |

**Where it is given to** (`migrate/inner-db.ts`). Each use of it is one of these, in the trigger and in each function that has it, at any depth:

- a read or a write called on it (`get`, `query`, `normalizeId`, `insert`, `patch`, `replace`, `delete`), or a `const` that names it. `db.system` only in the trigger: it becomes a
  call of `storage` or `scheduler`, which a function that is given the database may not have;
- an argument by itself, `restock(ctx.innerDb, id)`, of one function of the app that is read whole: a function or a `const`, also as `Lines.put` of
  `import * as Lines`, no method, and a parameter with no default;
- a member of an object, `label({ db: ctx.innerDb, scheduler: ctx.scheduler, tray })`, written in the call or in a `const` that is only given on, and whose other members are read.
  What is beside it is a member of the trigger's `ctx`, the change, or a value whose type is no function (nor `Function`, `{}`, or not known) and has no `innerDb`. No spread, and
  nothing is called on the object, `c.tell()`: it would have the object, and the database in it, as its `this`;
- in the `ctx` itself, `queue(ctx, row)`, of a helper that reads `ctx.innerDb`. Every call of the helper is seen and gives the `ctx` of a trigger: that of a handler has no
  `innerDb`. The parameter is typed `TriggerCtx`, whatever it was (`emberTriggerCtx`, where the app has a type of that name). What says the old type there goes with it, also in
  the trigger: `(ctx as Own).innerDb` and `const { innerDb }: Own = ctx` lose the type, and `typeof ctx.innerDb` is `typeof ctx.db`. `typeof ctx` in another type refuses. Where a test calls the helper, with an object of its own, or its type is said elsewhere, it stays as it is and
  the triggers refuse.

So it may not be compared, assigned, kept (in the module, as a key, in a class), given to a package, given back, or be one of two (`a ? ctx.innerDb : ctx.db`). A helper that a
mutation calls with its own `ctx.db` too is as it was: the flag is on the trigger, and the mutation's writes run it.

## 3. B: `defineTxnState`

```ts
export const searchRun = defineTxnState("searchRun", {
  create: () => new Set<Id<"items">>(),
  flush: (ctx, ids) => { for (const id of ids) reindex(ctx, id); },   // ctx: TriggerCtx
  order: 3,
});
ctx.txn.get(searchRun).add(id);   // in handlers, .use(), triggers, flushes
```

`create` runs on the first `get` in a transaction. `flush` is optional: without it the slot only carries values. Slots are known by
object identity; two with one name throw `InvalidTxnState` at the second one's first use, not at definition: a module evaluated twice (codegen, a hot
reload) defines each slot twice, and only one of them ever runs. A query has no `ctx.txn`.

### Where the flush runs

Inside `mutate()`, after the handler, its `onSuccess` hooks and the `returns` check, before the mutation's result is built. Used slots
flush by `order`, then by name. Slots of one order may fill each other while they flush: they are one step.

| Subject | Behaviour |
| --- | --- |
| Group commit | Per mutation of the batch, never per batch. If an item fails and the batch runs again one by one, each gets new state |
| Change log, version | Flush writes are the mutation's own: same version, same change record, same push to subscribers |
| #493's guard | Every flush ends before `commit(results)`, so all writes still precede the change record and the guard closes last |
| Triggers | Flush writes fire them. Each flush counts as one trigger run, so `limits.triggerRuns` (10,000) stops a loop |
| Read and write limits | The mutation's, shared. A flush gets no budget of its own |
| Replay of a deduplicated mutation | Returns the stored result. No flush |
| `ctx.scheduler`, Auth commands | Work in a flush, in the same transaction |
| Jobs, crons, dashboard edits | All go through `mutate()`, so they flush. An import fires no triggers and has nothing to flush |
| Replica applier | Flushes what its triggers filled. A throw fails the delivery, which retries, as a throwing trigger does today |
| Components | v1: app scope only. `ctx.txn` in a component function throws, as `authCommands` does |
| Local and optimistic runs | `get` works, the flush never runs: triggers do not run there either |
| Async `flush` | Refused with `AsyncHandler` |

### A throw, a rollback, a slot that grows

- **A throw in a flush fails the whole mutation.** Nothing is committed, and the caller gets the error.
- **Nested `ctx.runMutation`** has its own frame of slots, flushed inside its savepoint. If it throws, its writes and its slots go
  together. This is also what convex-helpers does, where the nested mutation runs its own wrapper.
- **Any other savepoint that rolls back** (`ctx.sql.transaction`, or a write whose trigger threw) and whose error is caught: a slot
  touched inside it may now describe writes that did not happen, and the engine cannot undo changes to an arbitrary object. The next
  `get` or flush of that slot throws `TxnStateRolledBack`. A slot not touched inside it is unaffected.
- **A flush that touches its own slot, or one of a later order**, is allowed. Its own slot starts a new round with a new `create()`.
- **A flush that touches a slot already flushed** (an earlier order) throws `TxnStateFlushed`, naming both, in production too: the alternative there is a
  silently lost index update.

### Codemod mapping

`states.ts`. A value of the literal given to `wrapDB` that a trigger reads becomes a slot when the whole builder is in these forms. Each is a
list of what is accepted, and anything else refuses.

- **What makes it is a value of the language and nothing else**: literals (strings, numbers, booleans, `null`, arrays and objects of them, with
  no spread and no computed key), `new Set/Map/Array(...)` of such, or a call without arguments of a function whose whole body is one `return` of
  those, and so on down. A name of the module, an operator, a class of the app, or one statement more in the function refuses: a slot is made on
  the first `get`, not when `input` runs, so what else that code does would run at another time or not at all.
- **The literal given to `wrapDB`** is `...ctx`, keys written out, and spreads of an object whose keys are known and are none of these. `input`
  uses the value there and in `onSuccess` only.
- **`input` is a function that only builders use.** One with a name that other code calls (`(await withRuns(ctx)).ctx`) refuses:
  what is written through that `ctx` is flushed there only if the caller runs `onSuccess`, and in Ember always. Its type may be used. One form is
  read: `return withRuns(ctx).ctx;` in a function that no code of the app calls, so a helper of its tests, when `input` does nothing but keep the values.
  It gives back the `ctx` it is given and says no other type of it, its other statements stay, and a review item says what a test may see: the triggers run for every write, also those of `t.run`, and
  what they fill is flushed at the end.
- **`onSuccess` does nothing but flush**, each value once, one after the other, always: `await reindex(ctx, touched)`, there or in a function that
  only does that. `return` counts as the last statement of a function, never in a loop or a block. A condition, a call that is not awaited, a flush that
  uses `args` or `result`, `Promise.all` or any other work refuses. Several become slots with `order` 1, 2, 3 in the order they are flushed.
- **A check of one value after its flush stays**: `if (touched.size > 100) throw new Error("...")` goes, word for word, to the end of that slot's
  `flush`. It asks about that value alone (its `size`, `length` or fields against literals, or a function whose whole body is that), and nothing else. Any other check refuses. None is deleted.
- **The builder asks for each slot that has a flush**: `mutation.use((ctx) => { ctx.txn.get(touchedState); })`. In Convex `onSuccess` flushes in every mutation of the builder, in Ember only a
  slot that something asked for is flushed: whatever the flush does with a value that nothing used (a heartbeat, a check of who calls, nothing), it does in both.
- **A flush reads nothing of `ctx` that a builder added**, but for the slots: it gets the `ctx` of every mutation.
- **No flush uses what was flushed**, itself or through the triggers its writes run: in Convex what is added then is never written out, and in Ember
  every such call fails with `TxnStateFlushed`. It refuses with a check after both or without one, and the item names the value and the flush. One that adds to a value flushed later is right as it is.
- **The builder under it has no `onSuccess`**: convex-helpers runs that one after this one's, and in Ember every flush is last. One in a builder over it
  is right as it is.
- **Every `ctx.touched` in the app is a read**, and becomes `ctx.txn.get(touchedState)`. What has the member is a `ctx` by its type, or a parameter of any type (`ctx: object`, `marks: { touched?: Set<string> }`)
  that every call of its function gives one; when a call gives it something else too, it refuses. An assignment, `const { touched } = ctx`, `const { ...rest } = ctx` and then
  `rest.touched`, `ctx["touched"]`, or one whose object may be that `ctx` and is not known to be, refuses. By its type it may be when that asks for nothing
  the `ctx` does not have (`{ touched?: Set<string> }`), in any file that the app's functions import: a type is only ever a reason to refuse. An object of the app that a helper
  may take for the `ctx` (`note({ touched: new Set() } as LoanCtx)`) refuses too. The type of such a `ctx` loses it wherever the app
  writes one (a parameter, also in the type of a function, a constraint, a variable, a member, what a function returns): `Omit<LoanCtx, "touched">`. A function type whose calls give it that `ctx` and something else refuses. So does a place
  that is not on that list (`x is LoanCtx`), and a type made from that one, or with its `db`, that is not a parameter's or a variable's (`Pick<LoanCtx, "db" | "touched">`): the item names it. A type whose `db` is not Convex's stays.
- **A `ctx` that has it is in sight wherever it goes**, whatever any type says of it. The `ctx` of each function built with it, of the builders over it, of the triggers and of the
  flushes is followed, through other names, spreads, objects, lists and what functions return; a name that may be one of several is all of them. A use is one of those reads,
  another member's name, or an argument of functions that are all known and followed. `k in ctx`, `for (k in ctx)`, `Object.keys(ctx)`, `Reflect.get`, `ctx[k]`,
  `list.push(ctx)`, `TOOLS.get("note")(ctx)`, `Promise.resolve(ctx).then(...)`, `note.call(ctx)`, a copy that may have another value in its place (`{ ...ctx, ...more() }`), a handler that is
  not found or may be another, a definition in a file that is not converted and a builder that is handed on refuse: there the value may be asked for without a read that is rewritten.
- **A file that is not converted has no reads.** A module outside the functions folder that the codemod does not copy (it imports nothing of Convex) keeps its `ctx.touched`, so
  a builder whose `ctx` comes to one refuses: type its parameter with Convex's `MutationCtx`, or move it into the folder.
- **A package may be given it when it only takes it**: `await limiter.limit(ctx, "lend")`. All of this must be seen in the package's own types and in the app (`packages/cli/src/migrate/packaged.ts`):
  - Its declared return type is plain data, promises of that or `void`: no `any`, `unknown`, `object`, type parameter, function or class at any depth.
  - The parameter that gets the `ctx` names one of Convex's members (`{ runMutation: ... }`), and neither the value's own name (`{ db, touched? }`) nor any name (an index signature).
  - All else that it is given is safe. That is told by the value, never by its type: a type is a lower bound, and a `{ name: string }` may have a callback too, through a parameter, a return type, a type parameter,
    a subclass or a cast. Safe is:
    - a primitive, by its type. One with more on it is only that when the rest names no function: an id is, `string & { onHit: ... }` is not;
    - a literal, with safe values in it: an object without accessors, a list, one of two (`a ? {...} : {...}`), or a function that cannot tell a `ctx` from data;
    - a `const` of such a literal, or a function of the app of that kind, that nothing else touches. Each use of it reads a primitive of it (`LIMITS.rate`), calls it when it is a function, or gives it to the same
      package. An assignment to a member, `Object.assign`, `Object.defineProperty`, another name for it, a function of the app or another package that gets it, a list or a `return` refuse;
    - what Convex generates (`components.limiter`, `internal.books.lend`), and the `ctx`;
    - what the same package made (`new Limiter(...)`, what its calls answer), when nothing of the app is put on it.
    What a call answers may go anywhere when it is plain data, the call gets the `ctx` and all else it gets is written in place (`limiter.limit(ctx, "lend")`), and nothing that the
    app gave the package has its type. Of any other call it may be an object that the package holds (`wrap(options)`, `last()`), and the app may put a function on it later: read its members.
    Everything else refuses: a call, a `let` or a parameter that is no primitive, an instance of a class, an object of another package.
  - What the call is on is the package's own: its import, or what it made, in a `const`.
  - And that is so of every call of that package in the app, in any file. A function of the package that is used as a value (`hooks.forEach(onHit)`), an instance in an object, a field or a parameter, a class
    of it that is extended, and its module taken whole refuse too: there a call may not be seen. The modules of `convex-helpers` count one by one.
  - A function that cannot tell a `ctx` from data: `new Aggregate(components.books, { sortKey: (book) => book._creationTime })`. Whatever its parameters are declared as, it is read as if each were, or held, the
    `ctx`: it may read members by any other name, choose, calculate, and call the language's own methods and functions of the app that do no more. The value's name, a computed key, a list of members, `this`,
    `arguments`, putting anything outside itself, or a call that is not known, and it is not safe (`packages/cli/src/migrate/blind.ts`).
  - This refuses more than it must. The item says what converts it: each thing in place, or in a constant that nothing else uses.
- **What is not seen**: a package that breaks its own types; one that keeps the `ctx` of one call and hands it out in another; a call that gets the `ctx` and answers an object that the package holds, with more on it than it was given (`last(ctx): Stamped`); a function of the app that one package was given and passes to another package; a value that comes from `any` or `unknown` and is typed as a text, a number or
  an enum, but is an object when it runs; and a `ctx` that the app makes up from entries and casts
  (`Object.fromEntries([["touched", ...]]) as LoanCtx`), beside a real one.

Two things change, and the items say them. Every mutation has the slot, also one built without this builder. And when the trigger that fills it throws and the handler catches that, Convex goes on, and Ember undoes the write and fails with
`TxnStateRolledBack`: a write that may fill one inside a `try` with a `catch` is a `manual` item with the functions that do it.

The first matters where code asks for the value: a helper with an optional field (`ctx.touched?.add(id)`, `if (ctx.touched) ... else ...`,
`ctx.touched ?? new Set()`) or an optional argument. In Convex a mutation built without the builder had none, in Ember it has one, and it is
flushed. The codemod follows each mutation's `ctx` into the app's functions. One that comes to such a read and is built without the builder is
named in a `manual` item, and so is a read whose callers it does not see. When the read is in a function that others call, the item also names those that may come
to it: a mutation, a query or an action whose `ctx` goes where it is not followed, or whose handler is not written in place or may be another (`handler: logged(...)`,
`mutation(def)`, `{ handler, ...base }`); what is defined through a builder that is used for more than a definition or another builder (`{ m: mutation }`, `[mutation]`,
`test ? internalQuery : mutation`, `wrap(mutation)`); and a function given to a package, which may run it in a mutation of its own (`new Pool(..., { onComplete })`). What a package is given and is not safe, as above, may
have such a function, and so may what a function of the package is called with where it is used as a value: both are named. The item about
triggers that now also run for functions built without `wrapDB` names the same ones. A query or an action has no `ctx.txn`, so it fails there; one that is seen to come to the read makes the builder a stub.

**Several values in one object** become one slot, that holds the object:

```ts
const RUNS = { search: accumulator({ create, flush, pending }), totals: accumulator({ create, flush, pending }) };
const createRuns = () => Object.fromEntries(Object.keys(RUNS).map((k) => [k, RUNS[k].create()]));
// input: const runs = createRuns(); const wrapped = triggers.wrapDB({ ...ctx, ...runs }); onSuccess: async () => { await writeAll(RUNS, wrapped, runs); }

export const runsState = defineTxnState("runs", {
  create: () => createRuns(),
  flush: (wrapped, runs) => { writeAll(RUNS, wrapped, runs); },
  keep: true,
});
// ctx.search → ctx.txn.get(runsState).search; the builder: mutation.use((ctx) => { ctx.txn.get(runsState); })
```

The slot has the app's own name for the object. Where two builders use the same one, each with values of its own, the second (by the paths of the files, then as they are written) is `runs2`.

`create` is what made the object, and `flush` is the body of `onSuccess`, moved as it is written: the loop, the order, the counts and the check after them are the app's own code on the app's own
object, so nothing of them is read, and a form that nobody thought of is no difference. `keep: true` is what makes it the same as in Convex. One slot for each value is not: an accumulator is also a
cache, which its own flush and a later one read through the `ctx`. Per value, the first of these reads would start a new round (an empty cache beside the real one), and the second would throw
`TxnStateFlushed`. What a flush adds to a value whose turn is over stays in the object and is not written out, in both, and the app's own check says so, with its own error.

What must hold:

- **The keys are known, and so is what makes the values.** The object is a literal, or `Object.fromEntries(Object.keys(RECORD).map((key) => [key, RECORD[key].create()]))` (`Object.entries` too), there or in a
  function whose whole body is a `return` of that, over a literal of the module that nothing changes (`Object.freeze({ ... })` is read too). A spread, a computed or a repeated key refuses, since a trigger could then read a key that
  is not seen. Each value is made as above. The object is spread in the literal given to `wrapDB`, and has every value that the triggers read.
- **The types written with them in `input` mean the same at the top level of the module.** A type declared in `input`, or a type parameter of it, refuses: the state is made outside it.
- **`onSuccess` is written in `input`, takes no parameters**, and uses the `ctx` that `wrapDB` made, the object, and names of the module. `args`, `result` and any other value of `input` refuse. So does the `ctx` that `input` was given: it
  has none of the values, and what is written through it fires no trigger in Convex and does in Ember.
- **Nothing puts another value under a key of the object** (`runs.search = new Set()`): `ctx` has the one from before in Convex, and in Ember both are the same object.
- **It becomes synchronous.** All that it calls does, `accumulators[key].flush(ctx, runs[key])` over a record included, and what each does with its `ctx` is followed as in any builder: the tables it
  writes to, the `ctx` it hands on (also `ctx.db` or `ctx.scheduler` by itself). A `Promise.all` in it refuses. A function that is given that `ctx` may read these values of it (`ctx.search`), and no other
  field that a builder added, nor any by a key that is worked out (`ctx[key]`). `onSuccess` itself has them in the object: `wrapped.search` written there refuses, where `runs.search` does not.

A slot that nothing used before the flush of a later `order` asks for it throws `TxnStateFlushed`, with `keep` too. The builder asks for this one at the start, so that is only so for a mutation built without the builder.

### What is done with a value

It may be handed to a helper, by itself or in an object that is written in the call (`note({ db: ctx.innerDb, touched: ctx.touched }, id)`, where every call of `note` gives it such an object: `c.touched`
stays as it is there). It may be the key of a `WeakMap` of the module: each mutation has its own value in Convex and in Ember, so nothing kept by it outlives the mutation. If the value did not become a
slot after all, the `WeakMap` has its `module-state` item as before.

### Triggers registered in a loop

A trigger is registered at the top level, with its table and its function written there, or by a loop in this form:

```ts
const TABLES = ["loans", "holds"] as const;
const watch = (table: (typeof TABLES)[number]) => triggers.register(table, async (ctx, change) => { ... });
for (const table of TABLES) watch(table);
```

becomes

```ts
const watch = (table: (typeof TABLES)[number]) => (ctx: TriggerCtx, change: Change<"loans" | "holds">) => { ... };
export const loansTrigger = watch("loans");
export const holdsTrigger = trigger(watch("holds"), { nested: false });   // when the table asks for it
```

A `change` that is `any` there, or has documents that are, stays `any`: a field of one table is an error in `Change<"loans" | "holds">`. An export is
named `loansTrigger2`, `loansTrigger3`, … when the file has that word already.

The function may have the table as a type of its own (`<T extends (typeof TABLES)[number]>(table: T)`). It only registers, and only the loop calls it.

The loop may have a condition on the name, and may register by itself, which becomes a function of the table:

```ts
for (const table of STOCK) { if (table !== "bills") index(table); }          // no trigger for "bills"
for (const table of STOCK) { if (table === "bills") continue; index(table); } // the same
for (const table of ["stamps", "parts"] as const) triggers.register(table, async (_ctx, change) => { if (change.oldDoc) throw new Error(`${table} never changes`); });

const triggerOn = (table: "stamps" | "parts") => (_ctx: TriggerCtx, change: Change<"stamps" | "parts">) => { ... };
export const stampsTrigger = triggerOn("stamps");
export const partsTrigger = triggerOn("parts");
```

`forEach` is a loop too, with a function that has only the name, or with the function that registers by its own name. There a `return` does what `continue` does:

```ts
STOCK.forEach((table) => index(table));
STOCK.forEach(index);
STOCK.forEach((table) => { if (SKIP.includes(table)) return; index(table); });
```

A table may be in several loops and have a `register` of its own: its triggers run in the order of the loops and calls in the file, as in Convex.

**The list** may be a constant of any file of the app, or of a package of the same repository, and may be worked out there (`packages/cli/src/migrate/table-lists.ts`):

```ts
export const DEFS = { member: { table: "members" }, loan: { table: "loans" }, late: { table: "loans" } } as const;
export const KINDS = Object.keys(DEFS) as Kind[];
export const STOCK = Array.from(new Set(KINDS.map((kind) => DEFS[kind].table))) as StockTable[];
```

- **What is read** is a closed list: texts, numbers, objects and lists under `as const`, spreads of these, `Object.keys`, `values` and `entries`, `map` and `filter` with an arrow that reads members and compares (`===`, `!==`, `==` and `!=` of one type, `!`, `&&`, `||`), `includes` and `has` (`if (!SKIP.includes(table))`), `Set` and `Array.from`. A call of anything else, `process.env`, a name that
  stands for a text, a key that is worked out: the item names it. A type is no proof, for a cast may say anything.
- **Nothing may change it, or what it is made of**, in any file. Each use of these constants is one that is known to change nothing: a read, `includes`, a callback, a helper of the app that does no more, the default of a parameter (`asked = KINDS`), an object that has it and is only read. A list that `filter`, `slice`, a spread or
  `Object.values` makes is a new one: with only texts and numbers in it, anything may be done to it. Any other use, such as `sort`, a package that is given it, or its module taken whole (`import()`), keeps the triggers manual. The item names up to three. `[...LIST]` gives such code a copy.
- **How it is followed** is coarse on purpose. What is taken out of a list by its place may be any of it. An object or a list that is put together of a constant and other things has members that are not known, and nothing may be called on it but an arrow that is written there. A function is followed when it is a
  plain one: not a generator, not async, not a function expression with a name of its own, not in a `namespace`, and not written twice. What is called a list only by its type is not taken for one. `export default` is read only of the bare name.
- **It must be there when the loop runs, and be the code that runs.** Refused: a constant of a `namespace`, one that is made further down, one whose file loads the file that reads it (in Convex's bundle it may still be `undefined` then), and one for which another file runs than TypeScript reads, as with `{ "types": "./index.ts", "default": "./dist/index.js" }`.
  The last two are asked of esbuild (`packages/cli/src/migrate/runs.ts`): it bundles the app with the settings of Convex's CLI, once, and only when another file has a part of the list. It writes nothing and runs no code of the app. Where an import takes another file than TypeScript has, neither of the two may come to load a file that has a part of the list, or that is given it, or the one with the `Triggers`: one that has nothing of them
  (a part of a package with a file of its own under `convex`) is no matter. The same goes for a file whose code is not read. An import of the app, on the way from the loop's file, that it does not find, or that is a `require`, refuses, and so does an app with a file that is a link to another. The item names both files.
- **Its type must have all the names**: `Object.keys(BY) as "docs"[]`, of an object with `audit` too, refuses, for `watch("audit")` would not type-check.
- The names are written out, so **a table that is added to the list later has no trigger in Ember**. An item to review names the list and its file, and the constants that the condition asks.
- Comments of the loop, and of what is around the function in `register(...)`, go before what becomes of it. `@ts-expect-error` there becomes `@ts-ignore`, since the error may be gone. In a file of JavaScript the output has no types, a `/** … */` on what is written anew becomes `/* … */`, and `// @ts-check` becomes `// @ts-nocheck`, with an item to review.

Any other loop (`map`, a `forEach` whose function has the place too, one with a `break`), or a loop or a function that does more keeps the whole `Triggers` manual: which tables have a trigger would be a guess.

### What still refuses, and why

A builder with several accumulators needs all of the parts above. 1 and 2 convert. These still stop it, and `docs/migrate-from-convex.md` ("A builder that keeps what its triggers add") has the port by hand:

| # | What stops it | What a safe conversion would be |
| --- | --- | --- |
| 1 | Triggers registered in a loop | Converts, in the forms above |
| 2 | `ctx.innerDb` handed on | Converts, as in "`innerDb` writes" (§2) |
| 3 | Values written one by one in the literal given to `wrapDB`, and flushed by a loop over a record | None: they are slots of their own then, and which is flushed when must be written out. Put them in one object |
| 4 | The flushes take the values from the `ctx` by a key (`accumulators[key].flush(ctx, ctx[key])`) | None: which value that is would be a guess. Give them the object |
| 5 | `onSuccess` uses the `ctx` that `input` was given | None: its writes would fire triggers that they do not in Convex |
| 6 | The app calls the helper that gives back the builder's `ctx` | None: in Convex nothing it adds is flushed unless the caller does it |
| 7 | The record, one of its entries or the list of its keys is used in a way that is not known to only read (`other = RUNS`, `const all = [RUNS]`, `KEYS.sort()`), under any name | None: it may have other keys, or make other values. What reads is a closed list: a member, `Object.keys/values/entries`, a loop or a callback over these, a comparison, an argument of a function of the app that does no more |

A helper whose `db` is of type `any` keeps its trigger asynchronous, and so manual: `MutationCtx["db"]`, or a `Pick` of `MutationCtx`, does not.

## 4. C: `mergeStreams`

```ts
const page = mergeStreams([
  ctx.db.query("invoices").withIndex("by_org", (q) => q.eq("org", org)).order("desc"),   // ["org", "createdAt"]
  ctx.db.query("payments").withIndex("by_org", (q) => q.eq("org", org)).order("desc"),
], ["createdAt"]).paginate(paginationOpts);
```

- **Streams.** Each is an index range, and all go in one direction. The fields of its index must end with `orderBy`, and each one before
  those must have an `eq`, else `QueryError` names the stream. An `eq` on a part of `orderBy` is allowed too, as in convex-helpers.
  `_creationTime` and `_id` break ties, so the order is total. `.filter()` is kept.
- **Cursor.** One position for all streams: the encoded index key of the page's last row, from `orderBy` on (`orderBy` values,
  `_creationTime`, `_id`), with its own tag so that no other query accepts it. The key encoding already preserves order, so each stream
  resumes at its own prefix plus those bytes. Nothing per stream is stored, and a row inserted between two pages is on the right side
  of the cursor whichever stream it is in.
- **Read ranges.** One per stream, all cut at the same position: the page's end, or the row read past it. An insert into any stream
  inside the page re-runs the query; one after the end does not. `endCursor` works as in `paginate`, so the clients' paginated hooks
  need no change.
- **Rows read.** At most `N + 1 + k·b` for a page of `N` from `k` streams read in batches of `b`, plus what `.filter()` drops. The first batch
  is about `max(8, 2(N+1)/k)`, at most `N + 1`. For 3 streams and a page of 50: 153 rows at most. `maximumRowsRead` is shared: the first
  batch is at most `maximumRowsRead / k`, and at least 1.
- **A page that ends early** (`maximumRowsRead`, `maximumBytesRead`) skips nothing. On bytes it ends after its last document, as a page of
  one query does. On rows it ends at the last place that no stream has more of: where one stream's filter dropped a document, another
  stream may have the same one and keep it, so that place is not done until the next is reached.
- **A document in two streams** is returned once. convex-helpers returns it twice; the item says so.
- **Codemod.** `stream(ctx.db, schema)` (and `paginator`, the same function) becomes `ctx.db`, and `mergedStream(streams, order)` becomes
  `mergeStreams`. `for await` over either reads `.collect()`. `filterWith`, `map`, `flatMap`, `distinct` and `narrow` stay manual, each with an item
  where it is called; so does a `stream` over a database that is not `ctx.db`.
- **A stream that is used again** (`src/migrate/streams.ts`). `.withIndex()` and `.order()` of convex-helpers give a new stream, and one may be
  read twice. A query of Ember changes itself and is read once, so `const up = q.order("asc"), down = q.order("desc")` would read both in one
  order without a word. A name that has a stream (or a list, a member or a promise of one) converts when it is used once, where that runs
  once for each value of it (what a `for` begins with is one value for all its turns); else it is a manual item (`stream-reused`) that
  asks for a function that makes the query anew. Known by the type, and by what the name is given where the type is `any`. Uses of which
  one runs count as one: the two branches of a condition, what follows an `if` that returns, and `if (last) q = q.order("desc")` before
  the read. `stream(ctx.db, schema)` itself is an item where it goes anywhere but `.query()` or a `const` (an argument, a member, a
  return, a class): what gets it makes streams that are not known as such.
- **A merge of a merge**, or of what `.distinct()` and the like give, is a manual item: `mergeStreams` takes index ranges only.
- **What a page says.** A last page that is exactly full has `isDone: true` (convex-helpers says `false`, and an empty page follows); there
  is no `pageStatus` nor `splitCursor`; and `take(0)` gives `[]`, not every document. The item says these too.

Acceptance: 3 ranges paginated under random concurrent inserts and deletes against an oracle, with no gap and no duplicate; the same
under pinned `endCursor`; one reactive test over a WebSocket; the rows-read bound asserted from the usage counters.

## 5. Decisions

| # | Question | Answer |
| --- | --- | --- |
| 1 | Non-empty returned `args` | Manual. The reference app always returns a literal `{}` |
| 2 | A1 as its own PR, with an independent review | Yes |
| 3 | Unconverted builders refuse at run time and codegen goes on | Yes, with one warning in codegen and in the deploy |
| 4 | `innerDb` writes | The trigger's choice, `nested: false` (§2). No write skips the triggers of others |
| 5 | `TxnStateFlushed` in production too | Yes, always |
| 6 | Slots for components | Not in v1 |
| 7 | Order of slices after A | B, then C |
| 8 | A mutation handler that returned a Promise kept writing after its transaction | Fixed on its own (#518) |
