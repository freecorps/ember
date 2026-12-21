# Due indexes (#247)

> **Status:** proposed (design PR, revision 1). Nothing here is implemented. The approval points for the owner are in
> §15; every decision below names its alternative. The protocol's model is already executable:
> [`packages/runtime/test/due-model/`](../../packages/runtime/test/due-model/) (§9).

**Goal.** A table's own rows wake their shard when they fall due. A sweep that Convex apps run as a global cron over a
due, TTL or lease index (one `System` wake fanned out to every tenant, ~4.1M wakes/day at 1,000 orgs in the reference
app) becomes a per-shard delivery that costs an idle shard nothing.

**How, in one paragraph.** `.index("by_expiresAt", ["expiresAt"]).due("expiresAt", internal.sessions.expire)` declares
that a row is due when its `expiresAt` is at or before now. Each shard caches the smallest due time of each due index,
the way it caches the next job (`jobChanged`), and the alarm takes the minimum with the other subsystems. When the
alarm fires, the shard selects up to `batch` due rows in index order and runs the handler, an internal mutation, with
`{ ids, now }`, in one transaction that also checks every row is no longer due. A row the handler leaves due is retried
with the scheduler's backoff and then parked; a later write to the row, or the operator, gives it back. A shard with no
due row arms nothing.

## 0. Decisions

| # | Decision |
|---|---|
| D-d1 | **The handler is named in the schema by a typed reference** (§2.2): `.due(field, internal.mod.fn, options?)`, chained directly on `.index()`. It is safe in Ember: `_generated/api.js` is a dependency-free Proxy written before the code is evaluated, and `api.d.ts` is printed text that never imports `../schema` (§1). |
| D-d2 | **The binding is part of the table's manifest, not of the index spec** (`TableManifest.due`, §2.4): adding, changing or removing a `.due` changes the schema version and emits no DDL, never an index rebuild. |
| D-d3 | **A row is due** when it is in the index's `where` prefix, its due field holds a finite number, and `value + after <= now` (§3.1). `null`, `undefined`, `NaN` and `+Infinity` are never due. |
| D-d4 | **One cached minimum per due index**, kept incrementally from each commit's changes and dropped when the commit writes the row that holds it (§3.2). A commit that writes no table with a due index reads nothing. |
| D-d5 | **Delivery is the shard's alarm turn**: at most one batch per due index per turn, at most `DUE_BATCHES_PER_TURN` (8) batches per turn, after the due jobs; selection, handler and post-check are one transaction; the alarm is re-armed between turns (§4). |
| D-d6 | **A durable in-flight marker** is committed before each batch runs and cleared by the batch's transaction, so a batch that kills the isolate (CPU, memory) is charged like a throw (§4.4). The model found the need for it (§9). |
| D-d7 | **Not due after the handler, or charged.** A row still due after a successful handler costs one attempt (the scheduler's backoff), and parks after `maxAttempts` (§5). A thrown multi-row batch charges nothing and runs its rows one by one; a row that throws alone is charged. |
| D-d8 | **Retry and parked state live in `_ember_due`**, a runtime table keyed by `(binding, row id)`, never in the app's row (§5.1). Any app write to the row deletes its entry (un-parks); the handler's own transaction never does. |
| D-d9 | **At-least-once per due episode, exactly-once effects for what the handler writes** (§8): a row is never delivered early, never to two batches at once, and the handler's writes commit atomically with the check that made the row not due. |
| D-d10 | **No singleton RPC** (D16): the whole path runs in the shard's own alarm (§7.5). |
| D-d11 | **v1 scope:** app and component tables, `.e2ee()` tables on a clear field; `.replicated()` and replica tables refused (§7). |

## 1. Today (what the design builds on)

- **Schema.** `TableDefinition.index(name, fields, { sparse? })` pushes an `IndexSpec` (`packages/server/src/schema.ts`);
  the key is an order-preserving BLOB column `_k_<index>` (`packages/values/src/key.ts`: `undefined < null < int64 <
  float64 < …`, a prefix `P` covers exactly `[P, P ++ 0xFF)`). The migration planner rebuilds an index (staged backfill)
  whenever its `IndexSpec` changes (`packages/server/src/migrate.ts`, `specSame`): a due binding stored inside the spec
  would rebuild the index on every handler rename, hence D-d2.
- **Codegen and the reference cycle.** `ember codegen` writes the stub `_generated/api.js` first, then evaluates the
  project with esbuild (`packages/cli/src/build.ts` `loadProjectCode`). `api.js` is a `Proxy` with no import; `api.d.ts`
  and `types.d.ts` are printed text that import only `./dataModel` and each other; only `server.d.ts` imports
  `typeof schema`. So `schema.ts → _generated/api` closes no cycle, at run time or in types, and changes no codegen
  order. `crons.ts` already imports `internal` the same way.
- **Alarm.** `Shard.armAlarm` (`packages/runtime/src/shard.ts`) takes the minimum of per-subsystem caches (`nextJobAt`,
  `nextFilesAt`, `nextOutboxAt`, …), each dropped only by writes to that subsystem (`jobChanged`), all re-read on a fresh
  instance, at the start and end of each alarm turn (`resetAlarmCache`). A commit that touched none of them skips the
  arm (`alarmInputs`). The alarm turn runs due jobs (`MAX_JOBS_PER_ALARM` 500, mutation groups of 50), then the inbox,
  maintenance, files GC, outbox, replication and the catalog duties, then re-arms. `setAlarm` overwrites; the alarm is
  chained 30 days ahead at most.
- **Retries.** `failJob`: `attempts + 1`, `run_at = now + backoff(attempts)` (`backoffBaseMs` 1 s doubling to
  `backoffMaxMs` 1 h), `failed` at `max_attempts` (`scheduler.maxAttempts`, default 5). A failing mutation job is
  rolled back and its failure recorded in a second transaction.
- **Crons** (`packages/server/src/crons.ts`) are evaluated by `System` and dispatched to a named shard.
- **Admin.** `ADMIN_FEATURES` in `packages/runtime/src/admin-api.ts` is at level 38; `jobs/run`, `jobs/cancel` go
  through `admin-data.ts` mutations.
- **Codemod.** `ember migrate convex` rewrites `cronJobs()` to `cronJobs({ shard: "global:main" })`
  (`packages/cli/src/migrate/rewrite.ts`) and reports what needs a decision (`report.ts`).

## 2. API

### 2.1 Schema

```ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

const DAY = 86_400_000;

export default defineSchema({
  tables: {
    sessions: defineTable({ userId: v.id("users"), expiresAt: v.optional(v.number()) })
      .index("by_expiresAt", ["expiresAt"])
      .due("expiresAt", internal.sessions.expire),
    // A lease: only rows in state "leased" are considered (equality prefix), the due field right after it.
    tasks: defineTable({ state: v.union(v.literal("queued"), v.literal("leased"), v.literal("done")), leaseExpiresAt: v.optional(v.number()) })
      .index("by_state_lease", ["state", "leaseExpiresAt"])
      .due("leaseExpiresAt", internal.tasks.reclaim, { where: { state: "leased" }, batch: 50 }),
    // Retention: due 90 days after creation.
    messages: defineTable({ body: v.string() })
      .index("by_created", ["_creationTime"])
      .due("_creationTime", internal.messages.purge, { after: 90 * DAY }),
    // A per-tenant schedule (the shard is the tenant): one settings row with its next run.
    settings: defineTable({ digestTz: v.string(), nextDigestAt: v.optional(v.number()) })
      .index("by_nextDigestAt", ["nextDigestAt"])
      .due("nextDigestAt", internal.digest.run, { batch: 1 }),
  },
});
```

`.due(field, fn, options?)`:

| Option | Default | Meaning |
|---|---|---|
| `where` | `{}` | Equality on **every** index field before `field`, as literal values of those fields' types. |
| `after` | `0` | Milliseconds added to the field: due when `value + after <= now`. |
| `batch` | `100` | Rows per handler call, 1..1000. |
| `maxAttempts` | `scheduler.maxAttempts` (5) | Charged attempts before a row parks, 1..100. |

Checks (in `defineSchema`, errors name the table and index):
- `.due` is only callable on the value `.index()` returns, once per index; a table may have several due indexes.
- `field` is the index field at position `|where|`, which may be the implicit `_creationTime` every index ends with
  (fields after it are allowed: they only order rows with the same due value). Its validator is `v.number()`, optional,
  or a union with `v.null()`.
- `where` values validate against their fields; no `_bi_*` or encrypted field (§7.1).
- `fn` is a reference to an **internal mutation** (D6: the handler runs inside the transaction; I/O goes through the
  scheduler, §8.2). A public mutation, a query or an action is refused. `unsafeRef<"mutation">("mod:fn")` is the
  explicit way out (dx.md), checked to exist by codegen like any reference.

### 2.2 Why the reference is in the schema (approval point 1)

The issue's form keeps the DX contract ("delete the sweep cron, add `.due(...)` to the index it used") in one line,
next to the index it drives, and the dashboard and codegen can show the binding from the schema alone. §1 shows it is
safe in Ember. What the schema cannot do alone is type the handler's argument against the table: `TableDefinition`
does not know its table's name until `defineSchema` assigns it. So the check is in two layers:
- `.due` accepts `FunctionReference<"mutation", "internal", { ids: GenericId<string>[]; now: number }>` (any table's
  ids), and `defineSchema`'s parameter type maps each table's due bindings to `{ ids: Id<thatTable>[]; now: number }`,
  so a handler of another table fails `tsc` at the table's entry.
- `ember codegen` checks the exact shape from the manifest (`args` = `{ ids: array(id(table)), now: number }`, nothing
  else required) and fails with a message naming both sides.

The handler declares its arguments with a helper, so nothing is written twice:

```ts
// ember/sessions.ts
import { dueArgs } from "@freecorps/ember-server";
import { internalMutation } from "./_generated/server";

export const expire = internalMutation({
  args: dueArgs("sessions"), // { ids: v.array(v.id("sessions")), now: v.number() }
  handler: (ctx, { ids, now }) => {
    for (const id of ids) ctx.db.delete(id);
  },
});
```

Alternatives considered:
- **Binding on the handler** (`internalMutation({ due: { table: "sessions", index: "by_expiresAt" }, handler })`, with
  `.due(field, options)` in the schema). Best typing (args inferred from `DataModel`, no `dueArgs`), no import in the
  schema. But what runs is not visible where the index is declared, and two files must agree (codegen catches a missing
  or duplicate handler). Recommended fallback if the owner prefers schemas without function imports.
- **A `due.ts` like `crons.ts`** (`export default dueHandlers({ sessions: { by_expiresAt: internal.sessions.expire } })`):
  a third place to look, same typing as the schema form. Rejected.
- **A string module path** (`.due("expiresAt", "sessions:expire")`): stringly typed public API, against dx.md (DX3).
  Only `unsafeRef` stays.
- **`.index(name, fields, { due: { … } })`** instead of the chain: typing is simpler (the index name is in scope), but it
  reads worse and buries the handler in an options bag. The chain is typed by having `.index()` return the table plus a
  `due` method bound to that index's name and fields (a type, not a runtime subclass).

### 2.3 The handler's contract

`fn({ ids, now })` runs as an internal mutation in the shard (`ctx` is a normal `MutationCtx`: triggers, aggregates,
reactivity and the scheduler work as in any mutation). `ids` are the batch, in index order, each **existing and due at
`now`** when the handler starts (same transaction, §4.2). `now` is the instant the batch was selected, equal to the
handler's `ctx.now`; the post-check uses the same value.

It must make each row not due: delete it, clear the field, move it past `now` (a reschedule), or move it out of the
`where` prefix. It may return `{ leaseMs: number }` to lease the rows it leaves due (§8.2).

### 2.4 Manifest

```ts
type DueSpec = {
  index: string;          // the db index
  field: string;
  where?: Record<string, JSONValue>;
  after?: number;
  batch: number;
  maxAttempts?: number;
  fn: string;             // "mod:fn", or "@install/mod:fn" for a component
  binding: string;        // sha256-8 of (index fields, field, where, after): keys `_ember_due` (§6.2)
};
type TableManifest = { /* … */ due?: DueSpec[] };
```

The planner ignores `due` (no DDL); `version` changes, so each shard runs its (empty) migration at its next wake, which
is where §6 hooks the deploy cleanup and the re-arm.

## 3. The minimum (engine contract)

### 3.1 Due rows as a key range

For a binding with prefix `P` = the encoded `where` values in index order, the rows due at `now` are the keys in
`[P ++ float64(-∞), P ++ float64(now - after) ++ 0xFF)`: numbers sort after `undefined` and `null`, so optional and
nullable fields need no special case, and `NaN`/`+∞` sort above every finite `now`. Ties on the due value are ordered by
the remaining index fields, then `_creationTime` and `_id` (the key's tail), so the order is total and stable.

The next due time is the first key at or after `P ++ float64(-∞)` in `[P, P ++ 0xFF)` whose row has no `_ember_due`
entry, decoded, plus `after` — and the smallest `next_at` among the binding's retry entries (§5.1):

```sql
SELECT _id, "_k_<index>" FROM "<table>"
 WHERE "_k_<index>" >= ?lo AND "_k_<index>" < ?hi
   AND NOT EXISTS (SELECT 1 FROM _ember_due d WHERE d.binding = ?b AND d.id = "<table>"._id)
 ORDER BY "_k_<index>" LIMIT 1;
SELECT MIN(next_at) FROM _ember_due WHERE binding = ?b AND state IN ('retry', 'solo');
```

The first query walks past at most the binding's entries (bounded by §5.4's cap); with none, it is one index seek.

### 3.2 The cache

Per binding, in memory: `{ at, head }` (the time and the row that gives it) or unknown. Like `nextJobAt`:
- **unknown** on a fresh instance, at the start and the end of every alarm turn, after a restore or an import batch,
  and after an operator retry (`due/retry`); the next arm reads §3.1.
- **On a commit** (a socket mutation, a scheduled job, an action's mutation, an admin edit) whose changes include the
  table: for each changed row, if it is `head`, the cache becomes unknown; otherwise its new due time (from the `after`
  document, without the entry the write just deleted, §5.4; ineligible = none) lowers `at` if smaller. **No SQL read**
  unless the head row was written. A commit that
  writes no table with a due index costs nothing (the table check is a `Set` lookup on the change list it already has).
- The commit marks the alarm input dirty (`alarmInputs`), and the arm happens in the same output gate as the commit,
  as for `_jobs` (the platform commits the writes and `setAlarm` together).

A cache that is too late loses rows; one that is too early only wastes a turn, which then re-reads. The model checks
both directions (seeded bugs `stale-cache` and `head-kept`, §9).

Cost with many due indexes: one candidate per binding in `armAlarm` (in memory) and one read per binding whose head was
written. A bulk import drops the caches of the imported tables once per import batch: one read per due binding per
batch. Imported rows that are already due are delivered after the import, like any other write (an operator who does
not want that imports before deploying the `.due`).

### 3.3 Time

`now` is `Date.now()` read once per batch at selection, after the alarm fired. A row is never delivered before
`value + after` (alarm accuracy is p50 2 ms, p95 15 ms, PLAN §8). Far-future due times use the existing 30-day chaining.
A shard whose clock is frozen inside a synchronous section (workerd) sees one `now` for the whole batch, which is the
contract anyway.

## 4. The turn

### 4.1 Where it runs

After the due jobs of the alarm turn and before maintenance: the bindings whose next time is `<= now`, in order of that
time, one batch each, at most `DUE_BATCHES_PER_TURN` (8) batches per turn. The turn's end re-arms (at `now` if any
binding is still due), so the next batch runs in the next turn: client requests and other subsystems run between
batches, and the issue's "re-armed between batches" holds literally. A binding whose index is still backfilling
(`IndexNotReady`) is skipped; the backfill's completion re-arms. Due mutations commit through the catalog barrier like
scheduled mutation jobs (#207 `gatedOnCatalog`): gated, the turn defers them without charging anything.

### 4.2 One batch = one transaction

1. Select up to `batch` ids: the §3.1 range, `ORDER BY key`, skipping parked entries and retry entries whose `next_at >
   now`. If the first selectable row is marked `solo`, the batch is that row alone; otherwise solo rows are left out.
2. Commit the in-flight marker (§4.4), then `await ctx.storage.sync()`.
3. In one `transactionSync`: re-check the selected ids against the same rule (a request may have committed during the
   `await`: an id no longer selectable is dropped, and an empty batch runs no handler); run `fn({ ids, now })` through
   the engine (validation, triggers, change log, reactivity as for a mutation job); then the **post-check**: re-read each id by `_id` and decide *still due* with the §3.1 rule at
   the same `now`; delete the entries of rows no longer due; charge the others (§5.2); clear the marker. The handler's
   writes, the entries and the marker commit or roll back together.
4. If the handler threw (or exceeded a limit), the transaction is rolled back and a second transaction records the
   failure (§5.3) and clears the marker, like `failJob`.

### 4.3 Batch size

`batch` bounds one transaction's rows read by selection and post-check (`2 × batch` key reads) on top of what the
handler does; the handler stays under the mutation limits it always has. 10,000 due rows at `batch: 100` drain in 100
turns; with the alarm re-firing in milliseconds, the drain takes about a second plus the handlers' own time.

### 4.4 The in-flight marker

A handler can kill the isolate (CPU or memory limit) instead of throwing. Its transaction is lost, nothing is charged,
and the platform retries the alarm: without more, the same batch would run again on every retry and on every later
arm, forever. The marker is one meta row `due_inflight = { binding, ids }`, made durable before the handler runs. A turn
that finds it (a retried alarm, or any later arm: the arm treats a marker as due now) records it as a thrown batch
(§5.3) before selecting anything. An app write of a row removes that row from the marker (the marker is read at boot
and kept in memory; it is non-empty only after a crash), so a new episode is never charged for an old one's crash.

Cost: one small write and one `storage.sync()` per batch (a durability wait, not CPU), measured in slice 2. If it
matters, the alternative is to write the marker only in turns after a crash (the alarm's retry), at the price of one
uncharged delivery per crash and a more complex rule; the model covers the current form.

## 5. Not due, retries, parking

### 5.1 `_ember_due`

```sql
CREATE TABLE _ember_due (
  binding TEXT NOT NULL,     -- "<table>.<index>#<hash>" (DueSpec.binding)
  id TEXT NOT NULL,          -- the row's _id
  state TEXT NOT NULL,       -- 'retry' | 'solo' | 'parked'
  attempts INTEGER NOT NULL,
  next_at REAL,              -- retry/solo: when it is selectable again; parked: null
  last_error TEXT,           -- the throw, or "left due" / "leased"
  parked_at REAL,
  updated_at REAL NOT NULL,
  PRIMARY KEY (binding, id)
) WITHOUT ROWID;
CREATE INDEX _ember_due_next ON _ember_due(binding, state, next_at);
```

A runtime table (`_` prefix: ignored by the planner, not in the change log, not reactive, not exported by
`ember export`; kept by PITR with the data). Rows exist only for deliveries that failed, so a healthy index has none.
An in-memory count per binding makes the un-park check free when it is zero.

### 5.2 Left due

A row still due after a successful handler is charged: `attempts + 1`, `state = retry` (or stays `solo`), `next_at =
now + backoff(attempts)` (the scheduler's backoff), `last_error = "left due"`; at `maxAttempts` it becomes `parked`. It
never loops: the minimum takes `next_at`, and a parked row is skipped by both selection and minimum.

### 5.3 Thrown

- **A batch of several rows** charges nothing: each row gets an entry `state = solo`, `attempts` unchanged, `next_at =
  now`. Solo rows run one per batch until their episode ends, so one bad row cannot park 99 good ones (seeded bug
  `batch-charges-all`), and a batch is never retried as it was (seeded bug `no-solo`).
- **A batch of one** charges the row: `attempts + 1`, backoff, the error message in `last_error`, parked at
  `maxAttempts`.

### 5.4 Parked, un-parked, retried

- **Listed** by `GET due/parked` (§10), with the due value, attempts, last error and when it parked.
- **Un-parked by any app write to the row** (any commit other than the turn's own transaction: a client mutation, a job,
  an admin edit, an import): the entry is deleted, so the row starts a new episode with a fresh budget, and the cached
  minimum takes its new due time (§3.2). Deleting the row also deletes its entry. The handler's own writes never un-park (seeded bug
  `handler-unparks`). Each un-park buys at most `maxAttempts` deliveries, so a row written often by unrelated code is
  bounded by that write rate, never by a loop. Alternative: un-park only when the due field or a `where` field changes;
  rejected because the usual operator fix is to another field (the bad address, the missing reference).
- **Retried by the operator**: `POST due/retry` (all parked rows of a binding, or listed ids) deletes their entries.
- **The cap**: at `DUE_PARKED_MAX` (1,000) parked rows in one binding, the binding **halts**: no selection, no alarm for
  it, `halted: true` in `inspect` and the dashboard, an error logged once per wake, until the parked count drops under
  the cap (retry, rows written or deleted). Retry and solo entries are not counted: each resolves within `maxAttempts`
  deliveries. Below the cap the §3.1 walk is bounded; at 1,000 parked rows the handler is broken for most rows, and
  delivering the rest at a cost per selection that grows with the parked set would hide it. Alternative: no cap. The
  cap is not in the model (it is above the model's bounds); slice 2 tests it in workerd.

### 5.5 Idle

A shard with no due row and no retry entry has no candidate from any binding: `armAlarm` deletes the alarm if nothing
else needs one. Parked rows arm nothing.

## 6. Lifecycle

### 6.1 Deploy that adds `.due`

The schema version changes; each shard notices at its next wake (any request, or an alarm it already had), runs its
empty migration, re-reads the caches and arms. An idle shard with rows already due is not woken by the deploy.
Recommended: `ember deploy` prints, for each added binding, that it takes effect at each shard's next wake, and
`ember due arm --table <t> --index <i>` walks the catalog (paced, outside the hot path, one admin RPC per shard of the
kinds that hold the table) for operators who need the backlog drained now. Alternative: the deploy runs that walk
itself (a fan-out of up to every shard per deploy that adds a binding).

### 6.2 Deploy that changes or removes `.due`

- **Removed:** at the first wake of the new version, the migration deletes `_ember_due` rows and the marker of bindings
  that no longer exist. An alarm armed for it by the old version fires once, finds nothing, and re-arms without it.
- **`field`, `where` or `after` changed:** a new `binding` hash, so the old entries are dropped as above: their meaning
  changed. An index fields change is an index rebuild; the binding is skipped until the index is ready (§4.1).
- **`fn`, `batch` or `maxAttempts` changed:** same binding, entries kept. A fixed handler does not un-park by itself
  (the platform cannot tell a fix from a rename): `ember deploy` reports the parked count per binding it can read and
  points at `ember due retry`.

### 6.3 Schema migration that adds a `.due` to a table that already has due rows

Same as §6.1. With a new index, its staged backfill completes first. Rows due long ago are delivered in index order,
oldest first, in batches.

### 6.4 Restore and import

A restore resets the alarm caches (as today) and restores `_ember_due` with the data, so the state is consistent with
the rows. An import batch drops the caches of its tables (§3.2).

## 7. Scope

### 7.1 `.e2ee()` tables

Allowed when `field` and every `where` field are clear (not encrypted, not `_bi_*`, never `_e2ee`): the server must read
the due value. The handler receives ids and can delete rows or patch clear fields, which is what retention and lease
recovery need, and stays zero-access. Refused otherwise, at `defineSchema`.

### 7.2 `.replicated()` and replica tables

Refused in v1. A replica table is read-only (its applier writes it), so no handler could make a row not due; a
`.replicated()` table is written only in `global:main`, where a sweep is a cron's job anyway, and its index definition
is copied to every target, which would have to ignore the binding. Alternative: allow on `.replicated()` with delivery
at the source only.

### 7.3 Component tables

Allowed. `fn` is the component's own internal mutation; `composeApp` rewrites it to `@<install>/<module>:<fn>` and the
table to its physical name `<install>$<table>`, as it does for component crons. The audit, sentry and webhooks
components' retention crons are candidates (§13 follow-ups).

### 7.4 Offline and the testing harness

`runLocalQuery` and the offline adapters ignore `due` (no alarm in a client). `@freecorps/ember-testing` runs due
turns through the same fake-timer helpers as scheduled functions (slice 2 extends them).

### 7.5 Singletons (D16) and the catalog

The turn runs entirely in the shard's alarm and calls no singleton. What follows any commit still follows a due batch:
the hourly maintenance becomes active (bookmark, catalog report to the shard's bucket in a bucketed environment), and a
shard's first contact registers it (already in D16's allowance for the `global` layout). The singleton guard gains a
scenario: a cold and a warm shard draining a due binding, 0 singleton RPCs in steady state, in both projects.

## 8. Contract for consumers (#222 cold tier, #244 retention)

### 8.1 What they can rely on

- **Wake:** a shard is woken within alarm accuracy of the earliest deliverable row of each binding, and never woken by
  a binding with no deliverable row.
- **Delivery:** at-least-once per due episode (an episode ends when the row is not due, or is written by the app). A
  row is never delivered before it is due, never in two batches at once, and each id in `ids` exists and is due at
  `now` when the handler starts.
- **Order:** within a binding, a batch is a prefix of the due rows in index order, minus rows backing off, parked or running solo.
  Retried rows can come after later ones: order is not guaranteed across retries.
- **Atomicity:** the handler's writes (including the jobs it schedules) commit with the post-check, so each effect of
  a handler that makes its rows not due happens exactly once per episode. A handler that throws commits nothing.
- **Bounded:** a row is delivered at most `maxAttempts` times per episode, plus once per thrown multi-row batch it was
  part of (at most once per other failing row), then parks.
- **The handler must be idempotent per row** (a redelivery after a throw or a crash sees the same row) and must not
  rely on batch composition.

### 8.2 Handlers that need I/O (D6)

The handler is a mutation, so I/O goes through `ctx.scheduler`: the handler claims the rows and schedules an action;
the action does the I/O and finishes with a mutation that makes the rows not due. Two ways to claim:
- **App lease field** (mutable rows): the due field is the lease expiry (`leaseExpiresAt`); the handler moves it to
  `now + lease` and schedules the action. If the action dies, the row is due again at expiry and re-claimed. The row is
  never "left due", so it never parks on I/O failure; the app bounds its own retries (a counter in the row).
- **Engine lease** (rows the handler should not or cannot write, like #222's immutable rows): the handler returns
  `{ leaseMs }`. The rows it leaves due are charged as "left due" with `next_at = now + leaseMs` instead of the backoff
  and `last_error = "leased"`: delivered again only if the lease runs out. The action's finishing mutation deletes or
  patches the rows, which deletes their entries (§5.4). An action that keeps failing parks its rows after
  `maxAttempts` leases. The action job itself keeps the scheduler's own lease and retries (PLAN §8).

### 8.3 #244 retention

`.index("by_created", ["_creationTime"]).due("_creationTime", internal.mail.purge, { after: 90 * DAY })`: the handler
deletes the rows (blob and file refcounts drop with them, GC'd as today). No lease needed. Parked rows are kept, listed,
never silently dropped.

### 8.4 #222 cold tier

`.retain({ hot, by })` installs an engine-owned binding on `by` with `after: hot` and the engine's mover as `fn`. The
mover's handler takes the batch (a contiguous prefix of eligible rows in `by` order, which is what a segment needs),
records the claim in `_ember_cold_segments`, returns `{ leaseMs }`, and schedules the action that writes the segment to
R2; the action's last mutation checks the hash and deletes the rows (deleting their entries). A crash at any step
re-delivers the rows that are still hot; the segment record makes the action's write idempotent. `.retain`'s `when`
predicate is not an index condition: rows failing it are skipped by the mover with an engine lease of `hot`, which
charges them; #222 must either express `when` as a `where` equality (preferred: a `closed` state) or accept that
open rows park. Settled in #222's design.

## 9. Model

[`packages/runtime/test/due-model/model.ts`](../../packages/runtime/test/due-model/model.ts) is an explicit-state model of
one binding on one shard; `due.test.ts` and `due-bugs.test.ts` run it in the `runtime` Vitest project (pure TypeScript,
all 30 jobs and the seeded bugs in about 2 s, so no CI row of its own).

- **State:** 2 rows (due value null or 0..3, their `_ember_due` entry), the durable in-flight marker, the instance
  (booted, the cached minimum `{ at, head }` or unknown, the turn's phase), the persisted alarm, the clock 0..2, whether
  the binding exists, a pending first wake after a deploy that added it. Bounds: `maxAttempts` 2, `batch` 2, backoff
  `n` ticks after attempt `n`; 2 app writes, 1 crash, and the job's deploy.
- **Jobs:** every pair of handler behaviors (`good`: clears or reschedules; `leave`; `throw`; `flaky`: any of the three
  per delivery) × deploy (none, remove, add): 30 jobs, ≈480k states.
- **Steps:** app write (un-park, marker update, incremental cache, arm), tick, alarm fires (marker → recorded as thrown;
  else select and make the marker durable), handler commits (post-check), failure recorded, re-arm, crash (memory lost,
  alarm and marker kept), deploy (add or remove; restart), first wake after a deploy.
- **Invariants:** I1 no lost row (outside a turn, every deliverable row has the alarm at or before it); I2 an idle shard
  arms nothing; I3 at most `maxAttempts` deliveries per episode plus one per thrown multi-row batch; I4 a row whose
  handler always succeeds never parks; I5 a parked row had `maxAttempts` deliveries in its episode. **Liveness:** no
  cycle in the reachable graph (all budgets are finite, so a cycle is a busy loop) and no quiescent state with a row due
  and undelivered.
- **Seeded bugs (10, all caught):** `stale-cache` (I1, and liveness alone), `head-kept` (I2), `parked-in-min` (I2, and
  a busy loop alone), `no-park` (I3, busy loop alone), `handler-unparks` (I3), `batch-charges-all` (I4), `no-solo`
  (I3, busy loop alone), `no-unpark` (I5), `no-inflight` (I3), `inflight-survives-write` (I5).

Not modeled: the engine lease (§8.2: a "left due" with its own delay, the same transitions), several bindings
(independent: each its own cache and entries, one marker since one batch runs at a time; the alarm is their minimum), the parked cap (above the bounds).

The model found the last two in this design's first draft: without a durable marker, a batch that crashes the isolate
is redelivered uncharged forever; with a marker that app writes do not clear, a new episode is charged for an old one's
crash. Both are fixed in §4.4. Slice 2 keeps the model next to the code and adds a seeded bug for any guard it adds.

## 10. Observability

- **`inspect`** (per shard): `due: [{ table, index, fn, binding, next, retrying, parked, halted, delivered, leftDue,
  threw, leased }]`, the counters since boot; `alarmStats` counts the reads §3.2 makes (`alarmDueReads`).
- **Admin endpoints** (`ADMIN_API_LEVEL` 39, features `due`, `due/parked`, `due/retry`):
  - `GET due?shard=` → the `inspect` entries plus `dueNow` (a bounded count, at most 10,000).
  - `GET due/parked?shard=&table=&index=&cursor=&limit=` (limit ≤ 500) → `{ rows: [{ id, due, attempts, lastError,
    parkedAt }], cursor }`.
  - `POST due/retry { shard, table, index, ids? }` → `{ retried }` (an admin mutation in `admin-data.ts`, like
    `jobs/cancel`; re-arms).
- **Dashboard:** the Schedules page gets a "Due indexes" section per shard (next time, retrying, parked, halted), the
  parked rows with their errors, and Retry (admin role, audited like `jobs/run`). A runtime below level 39 shows the
  section as unavailable (`runtime_outdated`).
- **`ember dev`:** the dev dashboard shows the same; the terminal prints one line when a row parks or a binding halts.
- **CLI:** `ember due ls|parked|retry|arm --shard <s>` over the same endpoints.
- **Telemetry:** each batch emits the execution data point of a mutation run of `fn` (rows read/written, CPU), with the
  binding as its origin; parked and halted counts join `inspect`. A fleet-wide parked count (through the catalog's
  bucket reports) is a follow-up.

## 11. Codemod (`ember migrate convex`)

Applied to `convex/crons.ts` entries whose handler (an internal mutation or action, followed through local helpers with
the codemod's existing call graph) is classified as:

- **Sweep → `.due`** (`due-index`, severity `manual`). The handler reads `ctx.db.query(T).withIndex(I, q => …)` where the
  range is `lt`/`lte` on the field right after the equality chain, the bound is `Date.now()` (or a local initialized from
  it, optionally minus a constant), and the equality values are literals or absent. With equalities on a tenant field
  (the field iterated from another table, or the field `ember.json`'s shard mapping keys on), it is still a sweep: the
  report suggests an index without that field, since the shard is the tenant. The suggestion: the `.due(...)` line for
  `schema.ts` (literal equalities become `where`; a `.filter(q => q.lt(q.field(F), Date.now()))` over a full scan is
  reported `review`, with "add an index on F"), the handler's new signature (`dueArgs`), and, when the handler does I/O
  per row (an action, or `runAction`/`fetch` reachable), the lease shape of §8.2.
- **Per-tenant schedule → due row** (`due-schedule`, `manual`). The handler iterates every row of a table (`collect`,
  `paginate`, a `for` over a query) and, per row, schedules or runs a function with that row's id (the fan-out). The
  suggestion: a per-tenant settings row with `next<Name>At`, `.due(...)` on it, and a handler that runs the work and
  sets the next time from the old cron's schedule and time zone (`nextCronMatch(parseCron(schedule), now, tz)` from
  `packages/server/src/cron-expr.ts`, exported from the package in slice 4).
- **Global** (everything else): kept on `System` as today (`cronJobs({ shard: "global:main" })`), listed under
  "Crons kept on global:main" with a one-line reason (no index range on `Date.now()`, a `gt` bound, a read across tables
  that is a read model: #249).

Not matched (negative fixtures): a `Date.now()` comparison on a field that is not right after the equalities, a `gt`
bound (a future window), a sweep that also writes another table's global state, a handler that is not found
statically. The codemod never rewrites the schema or the handler (the handler's shape changes); the report has a
"Crons" section with counts per class and the snippet per cron.

## 12. Alternatives considered

- **Keep sweep crons, fan out from `System`** (today): 4.1M wakes/day for the reference app at 1,000 orgs; rejected by
  the issue.
- **Due rows as `_jobs`** (one scheduled job per due row, written by the app or a trigger): reuses retries and the
  dashboard, but costs a `_jobs` row per due row and its maintenance on every write of the due field, and duplicates
  the row's own state. Rejected: the index already is the queue.
- **One `_jobs` job per batch**: double selection while it is pending, retries per batch rather than per row. Rejected.
- **A hidden column on the app's table for the park state**: changes every due table's layout and key, rebuilds the
  index on park. Rejected for `_ember_due`.
- **Exactly-once delivery**: impossible across a crash without the handler's cooperation; what the handler writes is
  already exactly-once (§8.1).

## 13. Implementation plan

| Slice | Content | Files |
|---|---|---|
| 1. Schema and codegen | `.due` on `.index()`'s return type, `dueArgs`, `DueSpec` in the manifest (outside `IndexSpec`), `defineSchema` checks and the per-table handler type, `composeApp` rewrite for components, codegen's exact args check and handler-exists check, planner ignores `due` | `packages/server/src/schema.ts`, `types.ts`, `functions.ts` (`dueArgs`), `components.ts`, `migrate.ts` (test only: no DDL), `packages/cli/src/codegen/index.ts`; tests `packages/server/test/due-schema.test.ts`, `packages/cli/test/codegen-due.test.ts`, a type test (`tsd`-style) |
| 2. Runtime | `_ember_due`, the cache and `armAlarm` candidate, invalidation on commit / import / restore, the turn (§4) with the marker and `storage.sync()`, post-check, failure record, solo, un-park, halting, deploy cleanup, `inspect` counters; the model kept in step | new `packages/runtime/src/due.ts`, `shard.ts` hooks, `packages/server/src/engine.ts` (key range helper shared with the testing harness), `packages/testing` (fake-timer due turns); tests `packages/runtime/test/due-indexes.test.ts` (workerd), `test/due-model/*` |
| 3. Operations | admin level 39 (`due`, `due/parked`, `due/retry`), `admin-data.ts` mutations, dashboard section and routes, `ember due ls|parked|retry|arm`, `ember dev` lines, `ember deploy` notices, singleton guard scenario | `packages/runtime/src/admin-api.ts`, `admin-data.ts`, `apps/dashboard/src/worker.ts` (`ROUTES`), its Schedules page, `packages/cli/src/due.ts`, `packages/cli/src/deploy/*`, `packages/runtime/test/singleton-guard.test.ts`, `examples/files-auth-jobs/test/dashboard.test.ts` |
| 4. Codemod | the §11 classifier and report section | `packages/cli/src/migrate/analyze.ts`, `report.ts`; fixture `packages/cli/test/fixtures/migrate-due/` (sweep with literal `where`, tenant equality, through a helper, filter scan, I/O per row, fan-out, global, read model, the negative cases); `docs/migrate-from-convex.md` |
| 5. Docs and example | PLAN §8 (a "Due indexes" bullet, D10 extended), contracts.md "Due indexes" (manifest, engine, admin rows in "Dashboard"), dx.md example, AGENTS.md layout line, `examples/files-auth-jobs`: its `retry-stuck-uploads` cron (`files.ts` `sweep`: uploads still `processing` 10 minutes after creation, each re-processed by an action) becomes `.index("by_status", ["status"]).due("_creationTime", internal.files.retry, { where: { status: "processing" }, after: STUCK_AFTER_MS })` with an engine lease (§8.2): the example covers the lease path end to end | as named |

Follow-ups (not in #247): retention crons of the audit, sentry and analytics components moved to due indexes; the
fleet-wide parked count; `.retain` (#222) and `v.blob` retention (#244) on top of §8.

## 14. Acceptance tests

| Issue criterion | Test |
|---|---|
| A shard with no due rows sets no alarm for due indexes (workerd) | `due-indexes.test.ts` "idle": a shard with due bindings, no row due (null, undefined, future past the 30-day horizon, parked) → `getAlarm()` is null after boot, after commits, after a drain; `alarmDueReads` is 0 for a commit to another table. Model: I2. |
| 10,000 due rows drain in batches of `batch`, one transaction each, re-armed between | "draining": 10,000 rows due, `batch: 100` → 100 handler calls of exactly 100 ids in index order, each its own transaction (one change-log version each), an alarm set between them, all rows not due at the end; a client mutation issued mid-drain commits between two batches. |
| A handler that leaves a row due parks it after the retry budget and does not loop | "parking": a handler leaving one row due → `maxAttempts` deliveries at backoff times, then parked, no further alarm for it, listed by `due/parked`; a write to the row un-parks it; `due/retry` too. "throw": a batch with one throwing row → the other rows succeed solo, the bad one parks. "crash": a handler that exceeds the CPU limit → charged through the marker, parks. Model: I3–I5, no cycle. |
| The codemod suggests `.due` for 38 sweeps, per-tenant schedules for the 3 fan-outs, leaves ≤ 4 global (+ read model) on `System` | `packages/cli/test/migrate-due.test.ts` over the fixture: each class reported with its snippet, negatives kept global. The reference app itself is private: the owner runs the codemod there and records the counts on #247. |

Also: deploy that removes a binding (entries and marker dropped, one empty turn at most), deploy that adds one to rows
already due (drained at the next wake; `ember due arm`), `.e2ee()` refusal and acceptance, component binding, singleton
guard 0.

## 15. Approval points (for the owner)

1. **Handler named in the schema** by typed reference, `.due(field, internal.x.fn, options)` chained on `.index()`,
   args via `dueArgs(table)` checked by `tsc` and codegen. *Alternative:* the binding on the handler
   (`internalMutation({ due: { table, index } })`).
2. **Binding outside `IndexSpec`** (`TableManifest.due`): no rebuild, no DDL. *Alternative:* inside the spec with the
   planner taught to ignore it.
3. **Delivery in the alarm turn**, one batch per binding per turn, at most 8 per turn, one transaction per batch.
   *Alternative:* loop batches within one turn under the invocation budget (faster drains, longer holds).
4. **Durable in-flight marker with `storage.sync()` per batch.** *Alternative:* only in turns after a crash (cheaper,
   one uncharged delivery per crash).
5. **Parking:** scheduler backoff and `maxAttempts`, thrown multi-row batches retried solo, state in `_ember_due`, any
   app write un-parks. *Alternative:* un-park only on writes to the due or `where` fields.
6. **1,000 parked rows halt a binding** (loudly). *Alternative:* no cap.
7. **Engine lease** (`return { leaseMs }`) and the **`after`** option, for I/O handlers, #222 and #244.
   *Alternative:* app-level lease fields and stored due times only, the engine lease kept internal to #222.
8. **`.replicated()` and replica tables refused** in v1. *Alternative:* allowed on `.replicated()` at the source only.
9. **Adding a `.due` is lazy** (next wake) with a deploy notice and `ember due arm`. *Alternative:* the deploy walks the
   catalog itself.
10. **Codemod suggests, never rewrites.** *Alternative:* rewrite the schema line and the handler signature.
11. **Admin level 39** (`due`, `due/parked`, `due/retry`), dashboard section, `ember due`. *Alternative:* fold into
    `inspect` only (no retry from the dashboard).
12. **The model runs in the `runtime` project** (no CI row). *Alternative:* the Node model config and a CI row, like the
    catalog's.
