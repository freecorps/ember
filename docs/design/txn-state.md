# Transaction state, converted builders and merged streams (#240)

Status: **accepted**, with the answers in §5. A1 is implemented; A2, B and C are not. Sources: convex-helpers' source and docs, the public corpus, #240's text. "Checked" means run on `main`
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
for the conversions. D is three names: `IndexRange` joins `SAME_NAME`; `ExpressionOrValue` becomes Ember's `ExprOrValue`;
`NamedTableInfo<DM, "t">` becomes `DM["t"]`. A1 and A2 ship without B or C.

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

**A builder converts completely or not at all.** If any part of it is not in the "converts" rows below, the codemod emits a builder
that refuses:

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
  behind them. The report has a row for them, and `--check` prints it. The deploy goes on: a missing auth option (`todo()`, #238) can let
  someone in, a stub cannot. A `--prebuilt` deploy runs no codegen, so it does not print it.

A builder is also a stub when what it adds to `ctx` cannot be read: a type that may hide a `db` (`any`, `object`, a `Record`), or an `input` that
changes the `ctx` object it was given, directly or through a function it calls.

The tests run every shape of this section and call the output, signed in and not: each function either behaves as the original or
refuses. A property test does the same over 160 random builders (form, place of the check, `args`, `onSuccess`, way of returning, stacking).

### What converts (A2)

Inline object or named `const`, in the same file or imported from another converted one; arrow, function or method `input`.

| Shape | Becomes |
| --- | --- |
| `args`, `input` returning `{ ctx, args: {} }` | `.use({ args, handler })` returning `{ ctx }` |
| Second parameter of a `customCtx` function (`extra`) | As the third parameter of `input`, below |
| `onSuccess` in the return | `onSuccess: (_ctx, result) => original({ ctx, args, result })`, over the ctx `input` received |
| Third parameter (`extra`) | A factory: `withRole({ role: "admin" })({ args, handler })`. Each call site moves its extra keys there |
| `customCtx(fn)`, `NoOp` | `.use(fn)`; the base builder |
| `customCtxAndArgs({ args, input })` | As the object form |
| `customMutation(customA, B)`: a wrapper on a wrapper | `a.use(B)`. Order is the same: A's `input`, then B's |
| `triggers.wrapDB(ctx)`, as `db` or spread | `ctx`: Ember fires triggers on every write. Other fields added in the same place stay |
| `ctx.innerDb` reads | `ctx.db`, synchronous. `innerDb` joins the names the codemod knows as the database |
| `ctx.innerDb` writes, in a trigger | `ctx.db`, and the flag of "`innerDb` writes" below. With B, which has the engine side |
| `returns` | Unchanged |

Differences that remain, each a `review` item on the builder that has it:

- **Consumed args.** convex-helpers takes the customization's args away from the handler; Ember leaves them. Listed only when the
  handler or `onSuccess` uses the whole `args` object (spreads it, or passes it on).
- **An arg declared by both.** convex-helpers intersects the validators, Ember throws at definition. If the two are textually equal,
  the function's is removed; else the builder is a stub.

### What stays manual (a stub)

| Shape | Why | What the item names |
| --- | --- | --- |
| Non-empty returned `args` | Ember has no way to change the handler's args | Return them in `ctx` |
| Two or more `onSuccess` in one chain | convex-helpers runs the last wrapper's first, Ember the first's | One `onSuccess`, or a slot with `order` (B) |
| Any other `db` override (`wrapDatabaseReader`, `wrapDatabaseWriter`, own code) | Async wrapper over a synchronous `db`; dropping it drops row-level rules | `authorize`, or checks in `.use()` |
| `zCustom*`, `skipConvexValidation` | Zod parses, and may be the only validation | `v` validators with refinements |
| A customization built at run time (a call, a condition, a spread of an unknown value) | It cannot be read | `.use()` by hand |
| `input` that awaits something other than `ctx.db`, `ctx.auth` or a converted helper | A mutation's middleware is synchronous | An action that calls the mutation |

`input` may write. Ember's middleware has the same `ctx.db` in the same transaction, so writes convert as they are.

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
read `undefined`, until it is rewritten. With B, the builder puts the value in a slot and the trigger reads it from there.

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
| Some of each | Manual item naming the calls |
| Table not known | Counts as a write to every table with triggers |
| `innerDb` in a flush or a handler, on a table with triggers | Manual item naming the call |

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
object identity; two with one name throw at definition. A query has no `ctx.txn`.

### Where the flush runs

Inside `mutate()`, after the handler, its `onSuccess` hooks and the `returns` check, before the mutation's result is built. Used slots
flush by `order`, then by name.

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

An object made in the builder's `input`, put on `ctx`, filled by triggers and written out in `onSuccess` becomes a slot when its
creation needs nothing from `ctx` and `onSuccess` calls one function on it. Several become slots with `order` 1, 2, 3 in the order
`onSuccess` flushes them. Reads of `ctx.<name>` become `ctx.txn.get(<name>)`. A condition between flushes, or a flush that uses the
mutation's `args` or `result`, is manual. The builder is then a stub, by A1's rule.

The accumulators may also be one literal record, with a loop over it:

```ts
const RUNS = { search: accumulator({ create, flush, pending }), totals: accumulator({ create, flush, pending }) };   // accumulator: identity
const start = () => Object.fromEntries(Object.keys(RUNS).map((k) => [k, RUNS[k].create()]));
// input: ctx = triggers.wrapDB({ ...ctx, ...start() }); onSuccess: a helper that flushes RUNS[k] for each key, in the record's order
```

Each key becomes a slot, with `order` its place in the record. The codemod recognizes the record of `{ create, flush }` (through an identity helper or
not), the function that creates one of each, spread into the ctx given to `wrapDB`, and the loop in `onSuccess`. The app's own "gained work after its
flush" check goes away: `TxnStateFlushed` is that check. Triggers that read `ctx.search` and hand it to a helper read `ctx.txn.get(search)`.
If the loop cannot be proven to flush each key once and in order, the builder is a stub and its item says to write the slots by hand.

## 4. C: `mergeStreams`

```ts
const page = mergeStreams([
  ctx.db.query("invoices").withIndex("by_org", (q) => q.eq("org", org)).order("desc"),   // ["org", "createdAt"]
  ctx.db.query("payments").withIndex("by_org", (q) => q.eq("org", org)).order("desc"),
], ["createdAt"]).paginate(paginationOpts);
```

- **Streams.** Each is an index range with an equality prefix and all in one direction. After the prefix, the index fields must be exactly
  `orderBy`, else `QueryError` names the stream. `_creationTime` and `_id` break ties, so the order is total. `.filter()` is kept.
- **Cursor.** One position for all streams: the encoded index key of the page's last row, from `orderBy` on (`orderBy` values,
  `_creationTime`, `_id`), with its own tag so that no other query accepts it. The key encoding already preserves order, so each stream
  resumes at its own prefix plus those bytes. Nothing per stream is stored, and a row inserted between two pages is on the right side
  of the cursor whichever stream it is in.
- **Read ranges.** One per stream, all cut at the same position: the page's end, or the row read past it. An insert into any stream
  inside the page re-runs the query; one after the end does not. `endCursor` works as in `paginate`, so the clients' paginated hooks
  need no change.
- **Rows read.** At most `N + 1 + k·b` for a page of `N` from `k` streams read in batches of `b`, plus what `.filter()` drops. The first batch
  is about `max(8, 2(N+1)/k)`, at most `N + 1`. For 3 streams and a page of 50: 153 rows at most.
- **A document in two streams** is returned once. convex-helpers returns it twice; the item says so.
- **Codemod.** `stream(ctx.db, schema)` becomes `ctx.db`, and `mergedStream(streams, order)` becomes `mergeStreams`. `filterWith`, `map`,
  `flatMap` and `distinct` stay manual.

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
