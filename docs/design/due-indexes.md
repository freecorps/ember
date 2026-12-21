# Due indexes (#247)

> **Status:** approved (§15, all points as recommended); revision 4 adds slice 0's measurements (R20, §16). Being
> implemented in the slices of §13. The approval points for the owner are in §15; every decision below names its alternative. The
> protocol's model is executable: [`packages/runtime/test/due-model/`](../../packages/runtime/test/due-model/) (§9).

**Goal.** A table's own rows wake their shard when they fall due. A sweep that Convex apps run as a global cron over a
due, TTL or lease index (one `System` wake fanned out to every tenant, ~4.1M wakes/day at 1,000 orgs in the reference
app) becomes a per-shard delivery that costs an idle shard nothing.

**How, in one paragraph.** `.index("by_expiresAt", ["expiresAt"]).due("expiresAt", internal.sessions.expire)` declares
that a row is due when its `expiresAt` is at or before now. Each shard caches the smallest due time of each due index,
the way it caches the next job (`jobChanged`), and the alarm takes the minimum with the other subsystems. When the
alarm fires, the shard selects up to `batch` due rows in index order and runs the handler, an internal mutation, with
`{ ids, now }`, in one transaction that also checks every row is no longer due. A row the handler leaves due is retried
with the scheduler's backoff and then parked; a change to its due field, its deletion or the operator gives it back. A
shard with no due row arms nothing.

## 0. Decisions

| # | Decision |
|---|---|
| D-d1 | **The handler is named in the schema by a typed reference** (§2.2): `.due(field, internal.mod.fn, options?)`, chained directly on `.index()`. It is safe in Ember: `_generated/api.js` is a dependency-free Proxy written before the code is evaluated, and `api.d.ts` is printed text that never imports `../schema` (§1). |
| D-d2 | **The binding is part of the table's manifest, not of the index spec** (`TableManifest.due`, §2.4): adding, changing or removing a `.due` changes the schema version and emits no DDL, never an index rebuild. |
| D-d3 | **A row is due** when it is in the index's `where` prefix, its due field holds a finite number, and `value + after <= now` (§3.1). `null`, `undefined`, `NaN` and `+Infinity` are never due. One key-range helper decides it for selection, the minimum and the post-check. |
| D-d4 | **One cached minimum per due index**, kept incrementally from each commit's changes and dropped when the commit writes the row that holds it (§3.2). A commit that writes no table with a due index reads nothing. Retry entries count only while their row is still in the binding's range (a join, §3.1). |
| D-d5 | **Delivery is the shard's alarm turn**: at most one batch per due index per turn, at most `DUE_BATCHES_PER_TURN` (8) batches per turn, after the due jobs; selection re-check, handler and post-check are one transaction per batch; one in-flight marker and one `storage.sync()` per turn cover its batches; the alarm is re-armed between turns (§4). |
| D-d6 | **A durable in-flight marker and a fallback alarm**, both written before any handler runs, so a batch that kills the isolate (CPU, memory) is charged like a throw even past the platform's alarm retries (§4.4). |
| D-d7 | **Not due after the handler, or charged.** A row still due after a successful handler costs one attempt (the scheduler's backoff) and parks after `maxAttempts` (§5). A thrown multi-row batch charges nothing and is bisected; a row that throws alone is charged. A replication pause defers the batch uncharged; the replicated cap halves it (as for mutation jobs). |
| D-d8 | **Retry, lease and parked state live in `_ember_due`**, a runtime table keyed by `(binding, row id)`, created lazily, never in the app's row (§5.1). An entry ends only when its row's due or `where` fields change, the row is deleted, the operator retries it, or (a lease) its job ends: other writes, the handler's scheduled ones included, keep the budget (§5.4). |
| D-d9 | **At-least-once per due episode, exactly-once effects for what the handler writes** (§8): a row is never delivered early, never to two batches at once, never while leased, and the handler's writes commit atomically with the check that made the row not due. |
| D-d10 | **No singleton RPC** (D16): the whole path runs in the shard's own alarm (§7.5). |
| D-d11 | **v1 scope:** app and component tables, `.e2ee()` tables on a clear field; `.replicated()` and replica tables refused (§7). |

## 1. Today (what the design builds on)

- **Schema.** `TableDefinition.index(name, fields, { sparse? })` pushes an `IndexSpec` (`packages/server/src/schema.ts`);
  the key is an order-preserving BLOB column `_k_<index>` (`packages/values/src/key.ts`: `undefined < null < int64 <
  float64 < …`, a prefix `P` covers exactly `[P, P ++ 0xFF)`). The migration planner rebuilds an index (staged backfill)
  whenever its `IndexSpec` changes (`packages/server/src/migrate.ts`, `specSame`): a due binding stored inside the spec
  would rebuild the index on every handler rename, hence D-d2. `by_id` and `by_creation_time` are system index names;
  an app index on `["_creationTime"]` under another name is allowed.
- **Codegen and the reference cycle.** `ember codegen` writes the stub `_generated/api.js` first, then evaluates the
  project with esbuild (`packages/cli/src/build.ts` `loadProjectCode`). `api.js` is a `Proxy` with no import; `api.d.ts`
  and `types.d.ts` are printed text that import only `./dataModel` and each other; only `server.d.ts` imports
  `typeof schema`. So `schema.ts → _generated/api` closes no cycle, at run time or in types, and changes no codegen
  order. `crons.ts` already imports `internal` the same way.
- **Alarm.** `Shard.armAlarm` (`packages/runtime/src/shard.ts`) takes the minimum of per-subsystem caches (`nextJobAt`,
  `nextFilesAt`, `nextOutboxAt`, …), each dropped only by writes to that subsystem (`jobChanged`), all re-read on a fresh
  instance, at the start and end of each alarm turn (`resetAlarmCache`). A commit that touched none of them skips the
  arm (`alarmInputs`). The alarm turn runs due jobs (`MAX_JOBS_PER_ALARM` 500, mutation groups of 50), then the inbox,
  maintenance, files GC, outbox, replication and the catalog duties, then re-arms; the turn catches its own errors, so
  the platform's retries (6, PLAN §8) only follow an isolate that died. `setAlarm` overwrites; the alarm is chained
  `MAX_ALARM_AHEAD_MS` (30 days) ahead at most.
- **Retries.** `failJob`: `attempts + 1`, `run_at = now + backoff(attempts)` (`backoffBaseMs` 1 s doubling to
  `backoffMaxMs` 1 h), `failed` at `max_attempts` (`scheduler.maxAttempts`, default 5). A failing mutation job is
  rolled back and its failure recorded in a second transaction. `runMutationJobs` halves a group on the replicated cap
  (`isCapError`) and defers a job uncharged on the replication pause (`isPauseError` → `deferPausedJob`).
- **Catalog gate** (#207, `buckets` layout). A gated shard defers its due mutation jobs by `CATALOG_JOB_RETRY_MS` (30 s,
  `deferMutationJobs`, a durable `run_at`), the gate's own retry is an `armAlarm` candidate (`gateAlarmAt`), and a
  registration that succeeds settles what waited and calls `armAlarm` (`gateSettled({ ok: true })`).
- **Backfill.** While an index is staged, `backfill` in the shard's meta makes `now` an alarm candidate; the turn whose
  step completes it deletes the meta, and the turn's closing `resetAlarmCache` + `armAlarm` reads every candidate again.
- **Durability cost.** `storage.sync()` measured p50 22–34 ms in production (PLAN §15, X2): a durability wait, billed as
  wall time, not CPU. R20 ([`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md), slice 0) measured it inside an
  alarm turn: a small meta write syncs in 8–16 ms, but a `setAlarm` in the same flush makes it 75–112 ms, and an alarm
  re-armed at `Date.now()` fires again 76–106 ms later.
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
    // Retention: due 90 days after creation, delivered in groups (rows created within a minute go together).
    messages: defineTable({ body: v.string() })
      .index("by_created", ["_creationTime"])
      .due("_creationTime", internal.messages.purge, { after: 90 * DAY, coalesceMs: 60_000 }),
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
| `coalesceMs` | `0` | Slack on the wake (§3.4): the alarm for this binding is set at the earliest due time plus `coalesceMs`, so rows falling due within that window go in one turn. A row is delivered at most `coalesceMs` late (plus alarm accuracy); a turn that runs earlier for another reason still delivers what is due. 0..1 h. |

Checks (in `defineSchema`, errors name the table and index):
- `.due` is only callable on the value `.index()` returns, once per index; a table may have several due indexes. The
  system `by_creation_time` index is not declared with `.index()`, so retention on creation time declares its
  duplicate, `.index("by_created", ["_creationTime"])` (one more key column), as above.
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
- `.due` accepts `FunctionReference<"mutation", "internal", { ids: GenericId<string>[]; now: number }, DueResult>`
  with `type DueResult = void | { leaseJob: Id<"_scheduled_functions"> }` (the return type is pinned: a handler that
  returns anything else fails `tsc`), and `defineSchema`'s parameter type maps each table's due bindings to
  `{ ids: Id<thatTable>[]; now: number }`, so a handler of another table fails `tsc` at the table's entry.
- `ember codegen` checks the exact shape from the manifest (`args` = `{ ids: array(id(table)), now: number }`, nothing
  else required) and fails with a message naming both sides.

The handler declares its arguments with `dueArgs`, exported from `_generated/server` and typed by the app's
`DataModel` (the table name is checked, the validator's type is `Id<"sessions">[]`), so nothing is written twice:

```ts
// ember/sessions.ts
import { dueArgs, internalMutation } from "./_generated/server";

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
- **`.due` on the table for `_creationTime`** (binding the system `by_creation_time` index, no duplicate): saves a key
  column for retention; one more form to document. Not in v1.

### 2.3 The handler's contract

`fn({ ids, now })` runs as an internal mutation in the shard (`ctx` is a normal `MutationCtx`: triggers, aggregates,
reactivity and the scheduler work as in any mutation). `ids` are the batch, in index order, each **existing and due at
`now`** when the handler starts (same transaction, §4.2). `now` is **the batch's transaction clock**: read at the
start of the batch's transaction, after the turn's await (§4.2), equal to the handler's `ctx.now` and, in workerd, to
`Date.now()` anywhere in the handler (the clock does not move inside a synchronous section). The selection used an
earlier clock; a row due then is due at `now`.

It must make each row not due: delete it, clear the field, move it past `now` (a reschedule), or move it out of the
`where` prefix. It may instead return `{ leaseJob }`, the id of a job it scheduled in the same transaction, to lease
the rows it leaves due until that job ends (§8.2).

**The rule: a row whose due time after the handler is at or before the post-check clock is left due**, whatever moved
it there, and is charged (§5.2), so it parks after `maxAttempts`. The post-check clock is `max(now, Date.now())` read
in the transaction after the handler: `now` in workerd, the later of the two where the clock moves during the handler
(the Node harness without fake timers). So a reschedule to the present, `Date.now()` or `now`, is charged and bounded,
never an uncharged redelivery every turn (seeded bug `postcheck-at-selection`: with the selection's clock as `now`, the
await put `Date.now()` past it and such a row ended its episode uncharged). A reschedule ahead of the present,
`now + d` for any `d > 0`, is never charged in workerd: the next selection serves it when it is due. Where the clock
moves during the handler, a `d` shorter than the handler's own run time is charged, which is right: the row is already
due again. A catch-up schedule that steps from the old due value (`due + period` still in the past) is charged too;
compute the next time from `now`.

### 2.4 Manifest

```ts
type DueSpec = {
  index: string;          // the db index
  field: string;
  where?: Record<string, JSONValue>;
  after?: number;
  batch: number;
  maxAttempts?: number;
  coalesceMs?: number;
  fn: string;             // "mod:fn", or "@install/mod:fn" for a component
  binding: string;        // sha256-8 of (index fields, field, where, after): keys `_ember_due` (§6.2)
};
type TableManifest = { /* … */ due?: DueSpec[] };
```

The planner ignores `due` (no DDL); `version` changes, so each shard runs its (empty) migration at its next wake, which
is where §6 hooks the deploy cleanup and the re-arm.

## 3. The minimum (engine contract)

### 3.1 Due rows as a key range

For a binding with prefix `P` = the encoded `where` values in index order, one helper, `dueKeys(binding, now)`, gives
`lo = P ++ float64(-∞)`, `hiNow = P ++ float64(now - after) ++ 0xFF` and `hiAll = P ++ float64(+∞)`. A row is **due at
`now`** iff its key is in `[lo, hiNow)`, and **in the binding** iff it is in `[lo, hiAll)`: numbers sort after
`undefined` and `null`, so optional and nullable fields need no special case, and `NaN`/`+∞` sort above every finite
value. Selection, the minimum and the post-check all use this helper and nothing else (the post-check encodes the
row's key from its document with the index's own encoder). Ties on the due value are ordered by the remaining index
fields, then `_creationTime` and `_id` (the key's tail), so the order is total and stable.

The next due time is the smaller of two reads: the first key in `[lo, hiAll)` whose row has no `_ember_due` entry,
decoded, plus `after`; and the smallest `next_at` of the binding's retry entries **whose row is still in the binding**
(the join; a leftover entry of a deleted or moved row never drives the alarm):

```sql
SELECT _id, "_k_<index>" FROM "<table>"
 WHERE "_k_<index>" >= ?lo AND "_k_<index>" < ?hiAll
   AND NOT EXISTS (SELECT 1 FROM _ember_due d WHERE d.binding = ?b AND d.id = "<table>"._id)
 ORDER BY "_k_<index>" LIMIT 1;
SELECT MIN(d.next_at) FROM _ember_due d JOIN "<table>" t ON t._id = d.id
 WHERE d.binding = ?b AND d.state = 'retry' AND t."_k_<index>" >= ?lo AND t."_k_<index>" < ?hiAll;
```

A retry entry exists only while its row's due value is the one it was charged at (§5.4), so its `next_at` is at or
after the row's due time. Parked and leased entries never count. The first query walks past at most the binding's
entries (bounded by §5.4's cap); with none, it is one index seek.

### 3.2 The cache

Per binding, in memory: `{ at, head }` (the time and the row that gives it) or unknown. Like `nextJobAt`:
- **unknown** on a fresh instance, at the start and the end of every alarm turn, after a restore or an import batch,
  and after an operator retry (`due/retry`) or a lease's release; the next arm reads §3.1.
- **On a commit** (a socket mutation, a scheduled job, an action's mutation, an admin edit) whose changes include the
  table: for each changed row, if it is `head`, the cache becomes unknown; otherwise its new due time (from the `after`
  document and the row's entry after §5.4's rules; ineligible = none) lowers `at` if smaller. **No SQL read** unless the
  head row was written. A commit that writes no table with a due index costs nothing (the table check is a `Set` lookup
  on the change list it already has).
- The commit marks the alarm input dirty (`alarmInputs`), and the arm happens in the same output gate as the commit,
  as for `_jobs` (the platform commits the writes and `setAlarm` together).

A cache that is too late loses rows; one that is too early only wastes a turn, which then re-reads. The model checks
both directions (seeded bugs `stale-cache` and `head-kept`, §9).

Cost with many due indexes: one candidate per binding in `armAlarm` (in memory) and one read per binding whose head was
written. A bulk import drops the caches of the imported tables once per import batch: one read per due binding per
batch. Imported rows that are already due are delivered after the import, like any other write (an operator who does
not want that imports before deploying the `.due`).

### 3.3 Time

The selection reads `Date.now()` once per turn, after the alarm fired; each batch reads its own `now` at the start of
its transaction (§2.3), at or after the selection's clock. A row is never delivered before
`value + after` (alarm accuracy is p50 2 ms, p95 15 ms, PLAN §8). Far-future due times use the existing 30-day chaining:
a binding whose earliest row is due beyond 30 days keeps the chained alarm, which fires, delivers nothing and chains
again. A shard's clock is frozen inside a synchronous section (workerd), so the whole batch, handler included, sees one
`now`.

### 3.4 The binding's alarm candidate

`armAlarm` takes, per binding: nothing if the binding is halted (§5.4) or its index is not ready (§4.1); otherwise
`max(at + coalesceMs, deferredUntil)` where `deferredUntil` is the binding's durable deferral (§4.1, §4.2) if any. The
candidate is `now` only through `at`: a binding never asks for `now` merely because a turn ran.

## 4. The turn

### 4.1 Where it runs

After the due jobs of the alarm turn and before maintenance: the bindings whose candidate (§3.4) is `<= now`, in order of
that time, one batch each, at most `DUE_BATCHES_PER_TURN` (8) batches per turn. The turn's end re-arms through the
candidates, so a binding that ran a batch and still has due rows is re-armed at `now`, and the next batch runs in the
next turn: client requests and other subsystems run between batches, and the issue's "re-armed between batches" holds
literally. Two kinds of binding are **not** re-armed at `now`, since their next turn would find the same obstacle
(seeded bug `gated-rearm-now`, a busy loop):
- **Gated** (the shard is not registered in the catalog, #207): due mutations commit through the barrier like scheduled
  mutation jobs. Gated, the turn runs no batch, charges nothing, and stores `due_deferred_until = now +
  CATALOG_JOB_RETRY_MS` in the shard's meta, in the same transaction as `deferMutationJobs`. It is every binding's
  `deferredUntil` (§3.4) and survives a restart. Its wake is the gate's: `gateSettled({ ok: true })` deletes the meta
  and calls `armAlarm` (it already does), and otherwise the deferral's own time.
- **Index not ready** (`IndexNotReady`: the index is being backfilled after a schema change): no candidate at all; the
  backfill's own candidate keeps the alarm at `now` while it runs, and the turn that completes it deletes `backfill`
  and re-arms through every candidate, this binding's included (§1).

### 4.2 Batches and transactions

1. **Select**, for each binding that runs, at the turn's selection clock `t`: up to `batch` ids in the §3.1 range at
   `t`, `ORDER BY key`, skipping rows with a parked or leased entry or a retry entry whose `next_at > t`, and respecting bisection caps (§5.3): a row
   joins the batch only while the batch stays within every member's cap. A selection that finds no row deletes the
   binding's retry entries whose row is gone or no longer in the binding (bounded by the entry count): a leftover can
   neither drive the alarm (the join) nor survive an empty turn.
2. **Make the turn durable**, one write for the whole turn: the marker `due_inflight = [{ binding, ids }]` for every
   batch selected and the fallback alarm `setAlarm(t + DUE_FALLBACK_MS)` (60 s), then **one** `await
   ctx.storage.sync()`. Nothing else runs before it.
3. **Per batch, one `transactionSync`**: read the batch's `now` (`Date.now()`, at or after `t`); re-check the ids: an id
   no longer in the marker (written since the selection, §4.4) or no longer selectable at `now` is dropped, and an
   empty batch runs no handler. Run `fn({ ids, now })` through the engine (validation, triggers, change log, reactivity
   as for a mutation job). Then the **post-check**: re-read each id by `_id` and decide *still due* with `dueKeys` at
   the post-check clock `max(now, Date.now())` (§2.3); delete the entries of rows no longer due; lease
   (§8.2) or charge (§5.2) the others; remove the batch from the marker. The handler's writes, the entries and the
   marker commit or roll back together.
4. **If the handler threw** (or exceeded a limit), the transaction is rolled back and the failure is handled like a
   mutation job's: the replicated cap (`isCapError`) retries the first half of the batch at once in the same turn (down
   to one row, which is then charged), the rest stay for the next turn uncharged; the replication pause
   (`isPauseError`) defers the binding uncharged until the refusal's `retryAfterMs` (`due_deferred_until:<binding>` in
   meta, its `deferredUntil`); any other error is recorded by a second transaction (§5.3) that also removes the batch
   from the marker.

### 4.3 Cost and drain time

Each turn pays the alarm's re-fire (p50 94 ms from a re-arm at `Date.now()` to the next start) and one `storage.sync()`
whose flush carries the fallback alarm (p50 78 ms; a meta write alone syncs in ~15 ms), plus the handlers: measured in
R20 ([`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md)) at **~190 ms of wall time per turn** (p50, p95 218 ms).
With one binding, that is one batch per turn, so 10,000 due rows at `batch: 100` take about **19 s** to drain (100
turns; 16–21 s across the three objects measured), billed as wall time, not CPU. Up to 8 bindings share a turn's sync
and re-fire. `batch` bounds one transaction's key reads (selection and post-check: `2 × batch`) on top of what the
handler does; the handler stays under the mutation limits it always has. A larger `batch` (up to 1,000) or `coalesceMs`
is the app's lever for big backlogs; draining several batches of one binding per turn is approval point 3's
alternative, and writing the fallback alarm only in the turn after a crash is a cheaper variant of §4.4 that R20 makes
measurable (~110 ms per healthy turn; see R20's consequences), not adopted.

### 4.4 The in-flight marker and the fallback alarm

A handler can kill the isolate (CPU or memory limit) instead of throwing. Its transaction is lost and nothing is
charged; without more, the same batch would run again on every retry of the alarm and on every later arm, forever. The
marker (meta `due_inflight`, made durable before any handler runs, §4.2 step 2) prevents it: a turn that finds it (a
retried alarm, a later arm: a marker counts as a candidate at `now`, or a boot) records its batches as thrown (§5.3)
before selecting anything, so each crash charges, or bisects, like a throw.

Writes keep the marker honest: a write that changes a row's due or `where` fields, or deletes it (by a request, a job,
or the handler of another batch: anything but the transaction running that row), removes the row from the marker, so
a new episode is never charged for an old one's crash, and a row written during the `await` is dropped by step 3's
re-check (seeded bugs `inflight-survives-write`, `no-recheck`). The marker is read at boot and kept in memory; it is
non-empty only between step 2 and the last batch, or after a crash.

The platform retries a failed alarm at most 6 times, then drops it; an idle shard with a marker would then wait for an
unrelated request. The **fallback alarm** closes that: written in the same output gate as the marker, before any
handler runs, it survives the crash (R5: writes made during a failing alarm are not rolled back) and wakes the shard
`DUE_FALLBACK_MS` later; a turn that ends normally overwrites it with its re-arm (seeded bug `no-fallback`).

**Measured (R20, slice 0, [`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md)).** An alarm the failing invocation
set and made durable with `sync()` is kept after a thrown error, a kill by the CPU limit and a kill by the memory limit,
and fires at its own time as a fresh invocation (`retryCount` 0). It replaces the platform's retry: the platform retries
a failed invocation (6 times, the delay doubling from ~2 s after a throw and ~6 s after a kill, then it drops the
alarm) only when no alarm the invocation set survived it; a synced one always does. So, with step 2's `sync()`, after a crash the fallback is the shard's one wake, `DUE_FALLBACK_MS`
later, each time with a fresh retry budget. Without the `sync()`, a kill loses the marker and the fallback alarm with
every other unsynced write, and the platform's retry redelivers the batch uncharged: step 2's `sync()` before any
handler is required, as §4.2 has it.

## 5. Not due, retries, parking

### 5.1 `_ember_due`

```sql
CREATE TABLE IF NOT EXISTS _ember_due (
  binding TEXT NOT NULL,     -- "<table>.<index>#<hash>" (DueSpec.binding)
  id TEXT NOT NULL,          -- the row's _id
  state TEXT NOT NULL,       -- 'retry' | 'parked' | 'leased'
  attempts INTEGER NOT NULL,
  next_at REAL,              -- retry: when it is selectable again; parked, leased: null
  cap INTEGER,               -- bisection cap (§5.3), null: the binding's batch
  job_id TEXT,               -- leased: the job whose end releases it (§8.2)
  rewritten INTEGER NOT NULL DEFAULT 0, -- leased: the due or where fields changed during the lease
  last_error TEXT,           -- the throw, or "left due"
  parked_at REAL,
  updated_at REAL NOT NULL,
  PRIMARY KEY (binding, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS _ember_due_next ON _ember_due(binding, state, next_at);
CREATE INDEX IF NOT EXISTS _ember_due_job ON _ember_due(job_id) WHERE job_id IS NOT NULL;
```

A runtime table (`_` prefix: ignored by the planner, not in the change log, not reactive, not exported by
`ember export`; kept by PITR with the data). Rows exist only for deliveries that failed or leased, so a healthy index
has none. An in-memory count per binding makes the write-side check free when it is zero.

**Created lazily, no `RUNTIME_SCHEMA` bump.** The table is created by the first charge, lease or bisection (and read
only when it exists); the marker and the deferrals are meta rows. `RUNTIME_SCHEMA` stays 5, so rolling the runtime back
to a version without due indexes does not refuse the shard (`runtimeAhead`); the older runtime ignores the table and
the meta rows, and a roll forward finds them as it left them (a marker left by a crash is charged then, as after any
crash). Alternative: bump the schema and create it at migration (a rollback refuses every shard that ran the new
runtime).

### 5.2 Left due

A row still due after a successful handler (not leased) is charged: `attempts + 1`, `state = retry`, `next_at = now +
backoff(attempts)` (the scheduler's backoff), `last_error = "left due"`; at `maxAttempts` it becomes `parked`. It never
loops: the minimum takes `next_at`, and a parked row is skipped by both selection and minimum.

### 5.3 Thrown: bisection

- **A batch of several rows** charges nothing: each row's `cap` becomes `ceil(size / 2)` (an entry with `state =
  retry`, `attempts` unchanged, `next_at = now`). Caps only shrink during an episode, so a row is in at most
  `⌈log₂ batch⌉` thrown batches per episode before it runs alone; one bad row cannot park 99 good ones (seeded bug
  `batch-charges-all`), and a batch is never retried as it was (seeded bug `no-solo`). Rows without an entry join a
  capped batch only within its cap.
- **A batch of one** charges the row: `attempts + 1`, backoff, the error message in `last_error`, parked at
  `maxAttempts`.
- **A crash** (the marker found by a later turn) is recorded the same way: a multi-row batch bisects, one row is charged.
  A row whose handler always succeeds can therefore park only after `maxAttempts` crashes in one episode (the model's
  I4, explored with more crashes than `maxAttempts`).

### 5.4 What ends an entry (the budget)

The budget belongs to the **episode**, which ends only when the row stops being due for a reason the handler's
retries cannot produce by themselves:
- **A change to the row's due field or a `where` field, or its deletion**, by anything other than the transaction that
  is running that row: a client mutation, a scheduled job, an admin edit, an import, and the handler's writes of rows
  **outside** its `ids` (seeded bug `outside-ids-kept`). The entry is deleted (a lease is marked `rewritten`, §8.2), the
  row leaves the marker, and the cached minimum takes its new due time (§3.2). Every delete deletes the entry, the
  handler's own included.
- **The operator**: `POST due/retry` (all parked rows of a binding, or listed ids) deletes their entries; an admin edit
  of a **parked** row in the Data Browser (`admin-data.ts`, the operator's fix to another field, like a bad address)
  does too.
- **A lease's job ending** (§8.2).

**Every other write keeps the entry**, its attempts and its parked state: a client mutation or a scheduled job that
patches another field. Otherwise a handler could reset its own budget by scheduling a patch of the row it leaves due
(seeded bug `write-resets-budget`: a busy loop). The handler's own writes of its `ids` never reset anything (seeded bug
`handler-unparks`). A handler or a job that deliberately moves the due field to a value already due starts a new
episode each time: that is the app re-queuing the row on purpose, bounded by its own writes, like a job that
reschedules itself.

- **Listed** by `GET due/parked` (§10), with the due value, attempts, last error and when it parked.
- **The cap**: at `DUE_PARKED_MAX` (1,000) parked rows in one binding, the binding **halts**: no selection, no alarm for
  it, `halted: true` in `inspect` and the dashboard, an error logged once per wake, until the parked count drops under
  the cap (retry, rows written or deleted). Retry and leased entries are not counted: each resolves within `maxAttempts`
  deliveries or with its job. Below the cap the §3.1 walk is bounded; at 1,000 parked rows the handler is broken for
  most rows, and delivering the rest at a cost per selection that grows with the parked set would hide it.
  Alternative: no cap. The cap is not in the model (it is above the model's bounds); slice 2 tests it in workerd.

### 5.5 Idle

A shard with no due row, no retry entry and no marker has no candidate from any binding: `armAlarm` deletes the alarm
if nothing else needs one. Parked and leased rows arm nothing (a lease's job arms the alarm through `_jobs`).

## 6. Lifecycle

### 6.1 Deploy that adds `.due` (approval point 10)

The schema version changes; each shard notices at its next wake (any request, or an alarm it already had), runs its
empty migration, re-reads the caches and arms. An idle shard with rows already due would not be woken by the deploy
alone, so **`ember deploy` runs the arm walk by default** for every binding it adds or whose hash changes (§6.2): once
the new version is live, it walks the shard catalog (`ember shards ls`'s source) and sends each shard of the kinds that
hold the table one admin `POST due/arm { shard }`, which boots the shard; booting reads the caches and arms (a shard
with nothing due arms nothing). The walk is paced (50 shards/s by default, `--due-arm-rate`), resumable (`ember due arm
--resume`, progress in the CLI's state file), runs from the CLI through the admin API (Worker → shard, no singleton,
D16) and never blocks the deploy's success. `--no-due-arm` opts out: the binding then takes effect at each shard's
next wake, and the deploy prints that. Seeded bug `no-arm-walk` (a lost row). Alternatives: refuse a deploy that adds
a binding unless the operator picks `--due-arm` or `--no-due-arm`; or lazy by default with the walk on request
(revision 1).

### 6.2 Deploy that changes or removes `.due`

- **Removed:** at the first wake of the new version, the migration deletes `_ember_due` rows, the marker's batches and
  the deferrals of bindings that no longer exist. An alarm armed for it by the old version fires once, finds nothing,
  and re-arms without it.
- **`field`, `where` or `after` changed:** a new `binding` hash, so the old entries are dropped as above (their meaning
  changed), and the arm walk runs as for an added binding. An index fields change is an index rebuild; the binding has
  no candidate until the index is ready (§4.1).
- **`fn`, `batch`, `maxAttempts` or `coalesceMs` changed:** same binding, entries kept. A fixed handler does not
  un-park by itself (the platform cannot tell a fix from a rename): `ember deploy` reports the parked count per binding
  it can read and points at `ember due retry`.

### 6.3 Schema migration that adds a `.due` to a table that already has due rows

Same as §6.1. With a new index, its staged backfill completes first. Rows due long ago are delivered in index order,
oldest first, in batches.

### 6.4 Restore and import

A restore resets the alarm caches (as today) and restores `_ember_due` and the meta rows with the data, so the state is
consistent with the rows. An import batch drops the caches of its tables (§3.2).

## 7. Scope

### 7.1 `.e2ee()` tables

Allowed when `field` and every `where` field are clear (not encrypted, not `_bi_*`, never `_e2ee`): the server must read
the due value. The handler receives ids and can delete rows or patch clear fields, which is what retention and lease
recovery need, and stays zero-access. Refused otherwise, at `defineSchema`.

### 7.2 `.replicated()` and replica tables (approval point 11)

Refused in v1. A replica table is read-only (its applier writes it), so no handler could make a row not due; a
`.replicated()` table is written only in `global:main`, where a sweep is a cron's job anyway, and its index definition
is copied to every target, which would have to ignore the binding. Alternative: allow on `.replicated()` with delivery
at the source only. A handler on another table may write a `.replicated()` table in `global:main`; the pause and the cap
apply to it as to a mutation job (§4.2 step 4).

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
shard's first contact registers it (already in D16's allowance for the `global` layout). The arm walk is an admin
path from the CLI, outside the hot path. The singleton guard gains a scenario: a cold and a warm shard draining a due
binding, 0 singleton RPCs in steady state, in both projects.

## 8. Contract for consumers (#222 cold tier, #244 retention)

### 8.1 What they can rely on

- **Wake:** a shard is woken within `coalesceMs` plus alarm accuracy of the earliest deliverable row of each binding
  (later while the catalog gate defers it, §4.1), and never woken by a binding with no deliverable row.
- **Delivery:** at-least-once per due episode (an episode ends when the row is not due, or by §5.4). A row is never
  delivered before it is due, never in two batches at once, never while leased, and each id in `ids` exists and is due
  at `now` when the handler starts.
- **Order:** within a binding, a batch is the first selectable rows in index order. Rows retrying, leased, parked or
  held back by a bisection cap are skipped, so **a batch is not a contiguous range of the index**, and retried rows can
  come after later ones.
- **Atomicity:** the handler's writes (including the jobs it schedules) commit with the post-check, so each effect of
  a handler that makes its rows not due happens exactly once per episode. A handler that throws commits nothing.
- **Bounded:** a row is delivered at most `maxAttempts` times per episode, plus at most `⌈log₂ batch⌉` times in thrown
  multi-row batches (caps only shrink, §5.3), then parks.
- **The handler must be idempotent per row** (a redelivery after a throw or a crash sees the same row) and must not
  rely on batch composition.

### 8.2 Handlers that need I/O (D6) (approval point 7)

The handler is a mutation, so I/O goes through `ctx.scheduler`: the handler claims the rows and schedules an action;
the action does the I/O and finishes with a mutation that makes the rows not due. Two ways to claim:
- **App lease field** (mutable rows): the due field is the lease expiry (`leaseExpiresAt`); the handler moves it to
  `now + lease` and schedules the action. If the action dies, the row is due again at expiry and re-claimed. The row is
  never "left due", so it never parks on I/O failure; the app bounds its own retries (a counter in the row).
- **Engine lease, tied to the job** (rows the handler should not or cannot write, like #222's immutable rows): the
  handler schedules the job and returns `{ leaseJob: jobId }`. The rows it leaves due get `state = leased` with that
  `job_id`: not selectable, not in the minimum, whatever writes happen meanwhile (a progress patch by the job keeps the
  lease; seeded bug `write-drops-lease`, a second lease while the first job runs). The lease ends in the job's terminal
  transaction (success, failure past its attempts, cancel), which releases its entries: a row no longer due, or deleted,
  loses its entry; a row whose due or `where` fields changed during the lease (`rewritten`) starts a new episode; a row
  still due and not rewritten is charged one attempt (§5.2, backoff from the release, parked at `maxAttempts`). The job
  itself keeps the scheduler's lease and retries (PLAN §8). A `leaseJob` that is not a job scheduled by this
  transaction fails the batch (`DueLeaseInvalid`, a throw).

  Alternative: `{ leaseMs }` (revision 1), a time-based lease charged at expiry. It needs `leaseMs` at least the job's
  whole retry window (the action's duration times `maxAttempts` plus the backoffs, about an hour with the defaults), or
  the row is delivered again while its job still runs; the job-tied lease has no number to get wrong.

### 8.3 #244 retention

`.index("by_created", ["_creationTime"]).due("_creationTime", internal.mail.purge, { after: 90 * DAY, coalesceMs })`:
the handler deletes the rows (blob and file refcounts drop with them, GC'd as today). No lease needed. Parked rows are
kept, listed, never silently dropped.

### 8.4 #222 cold tier (approval point 9)

`.retain({ hot, by, when? })` installs an engine-owned binding on `by` with `after: hot` and the engine's mover as `fn`.
The mover takes the batch, records the claim in `_ember_cold_segments` (its ids: a batch is not contiguous, §8.1),
schedules the action that writes the segment to R2 and returns `{ leaseJob }`; the action's last mutation checks the
hash and deletes the rows (deleting their entries). A crash at any step re-delivers the rows that are still hot; the
segment record makes the action's write idempotent.

`.retain`'s `when` predicate **must be a `where` equality** on the `by` index (for example `{ closed: true }` with
the index `["closed", "updatedAt"]`): rows that are not yet eligible are then outside the binding, never delivered,
never charged. `.retain` refuses any other `when`. Alternative: an uncharged `defer(ids, until)` outcome reserved to
engine-owned handlers, so the mover can skip open rows without a lease (a second outcome to model and a way to hold
rows forever, so it would need its own bound).

## 9. Model

[`packages/runtime/test/due-model/model.ts`](../../packages/runtime/test/due-model/model.ts) is an explicit-state model of
one binding on one shard; `due.test.ts` and `due-bugs.test.ts` run it in the `runtime` Vitest project (pure
TypeScript, no workerd API): 83 tests, about 20 s in workerd on the dev laptop, so no CI row of its own yet (approval
point 15).

- **State:** 2 rows (due value null or 0..3, their `_ember_due` entry with attempts, `next_at`, cap and the lease's
  `rewritten` flag, their pending scheduled job), the durable marker, the persisted alarm, the platform retries used by
  the current turn, whether the last turn crashed, the catalog gate and the binding's durable deferral, the instance
  (booted, the cached minimum `{ at, head }` or unknown, the turn's phase), the clock 0..2 (it can move during the
  turn's await, between the selection and the batch's transaction), whether the binding exists,
  a pending arm walk after a deploy that added it. Bounds: `maxAttempts` 2, `batch` 2 (bisection reduces to "one row
  at a time"), backoff `n` ticks after attempt `n`, fallback alarm and gate deferral of one tick; 2 app writes, **2
  crashes** (as many as `maxAttempts`, so a good row parked by crashes is explored), 1 platform retry per turn, the
  job's deploy, one closing of the gate.
- **Handler behaviors:** `good` (clears or reschedules one tick after the batch's `now`), `datenow` (reschedules to
  `Date.now()`, the present at the transaction), `leave`, `throw`, `flaky` (any of the three), `patch` (leaves
  the row due and schedules a job that patches another field: the handler-caused write of B2), `lease` (returns
  `{ leaseJob }`; the job patches the row, then makes it not due or fails), `mover` (clears its row and moves the
  other row, outside `ids`, to later or deletes it).
- **Jobs (56, 4,413,923 states, 15,627,240 transitions):** every pair of `good`/`leave`/`throw`/`flaky` × deploy (none,
  remove, add): 30; `datenow`, `mover`, `patch` and `lease` against the others: 13; the catalog gate on 3 pairs; `coalesceMs` of
  one tick on the 10 pairs. `due.test.ts` asserts each job's exact state and transition counts (the exploration is
  deterministic).
- **Steps:** app write, in the idle and selected phases (un-park only on a due change, marker update, incremental
  cache, arm), tick, alarm fires (fallback alarm and marker first; marker → recorded as thrown; gated → deferred; else
  select with caps, clean leftovers on an empty selection), the transaction (re-check against the marker, handler, the
  mover's write outside `ids`, lease, post-check), failure recorded (bisect or charge), re-arm, the scheduled job's
  steps (patch, lease progress, lease end), gate closes and opens, crash (memory lost; alarm, marker and deferral kept;
  the platform's retry while one is left), deploy, the arm walk.
- **Invariants.** Per state: I1 no lost row (outside a turn, every deliverable row has the alarm at or before its due
  time, allowing `coalesceMs`, the gate's deferral and, after a crash, the fallback); I2 an idle shard arms nothing; I3
  at most `maxAttempts` deliveries per episode plus one per thrown multi-row batch; I4 a row whose handler always
  succeeds parks only through `maxAttempts` crash charges; I5 a parked row had `maxAttempts` deliveries in its episode.
  Per transition: I6 the handler receives only rows due at the batch's `now`, not parked, not leased; I7 a row is never leased
  twice. **Liveness:** no cycle in the reachable graph (all budgets are finite, so a cycle is a busy loop), and once
  the clock is spent no quiescent state with a row due and undelivered.
- **Seeded bugs (19, all caught; `due-bugs.test.ts` names the job that finds each):** revision 1's `stale-cache` (I1),
  `head-kept` (I2), `parked-in-min` (I2), `no-park` (I3), `handler-unparks` (I3), `batch-charges-all` (I4), `no-solo`
  (I3), `no-unpark` (I4), `no-inflight` (I6), `inflight-survives-write` (I6); revision 2's `outside-ids-kept` (I4),
  `write-resets-budget` (I3), `write-drops-lease` (I7), `no-fallback` (I1), `no-recheck` (I6), `no-arm-walk` (I1),
  `gated-rearm-now` (a busy loop only), and `min-no-join` (the join and the empty-turn cleanup removed); revision 3's
  `postcheck-at-selection` (I3: the selection's clock as the batch's `now`). Liveness alone
  (invariants off) finds `stale-cache`, `no-fallback` and `no-arm-walk` (a quiescent due row), `parked-in-min`,
  `no-park`, `no-solo`, `write-resets-budget` and `gated-rearm-now` (busy loops), and B1's pair `outside-ids-kept` +
  `min-no-join` (a busy loop on an entry whose row is gone). `min-no-join` alone has no counterexample: with the write
  side fixed, no path leaves such an entry; the join and the cleanup are the defence in depth B1 asked for.
  `postcheck-at-selection` is not a cycle in the model: each uncharged escape needs the clock to move during the await,
  and the model's clock is bounded, so the unbounded redelivery shows as a broken budget (I3; the model's own episode
  bookkeeping ends only when the row is past the present, not when the engine thinks so).

Not modeled: several bindings (independent: each its own cache, entries and deferral; one marker per turn; the alarm is
their minimum), several batches per turn (each its own transaction over its slice of the marker), the parked cap (above
the bounds), the replicated pause and cap (a deferral like the gate's, and a bisection like a throw).

What the model found: in revision 1, a batch that crashes the isolate redelivered uncharged forever without a durable
marker, and a marker that app writes did not clear charged a new episode for an old one's crash. In revision 2, with
crashes up to `maxAttempts`: a gate deferral kept only in memory, lost by a restart, let the alarm (at the deferral)
look later than the row allows; the deferral is a meta row. And a lease dropped by a due-field change let the row be
leased twice; the lease now lasts until its job ends and the change only marks it `rewritten`. In revision 3 (from
review), with the clock moving during the await: a post-check at the selection's clock let a row rescheduled to the
present (`Date.now()`, or `now + 1` from the stale `now`) end its episode uncharged; `now` is now the transaction's
clock (§2.3). Slice 2 keeps the model
next to the code and adds a seeded bug for any guard it adds.

## 10. Observability (approval point 13)

- **`inspect`** (per shard): `due: [{ table, index, fn, binding, next, retrying, leased, parked, halted, deferredUntil,
  delivered, leftDue, threw, bisected }]`, the counters since boot; `alarmStats` counts the reads §3.2 makes
  (`alarmDueReads`).
- **Admin endpoints** (`ADMIN_API_LEVEL` 39, features `due`, `due/parked`, `due/retry`, `due/arm`):
  - `GET due?shard=` → the `inspect` entries plus `dueNow` (a bounded count, at most 10,000).
  - `GET due/parked?shard=&table=&index=&cursor=&limit=` (limit ≤ 500) → `{ rows: [{ id, due, attempts, lastError,
    parkedAt }], cursor }`.
  - `POST due/retry { shard, table, index, ids? }` → `{ retried }` (an admin mutation in `admin-data.ts`, like
    `jobs/cancel`; re-arms).
  - `POST due/arm { shard }` → `{ armed }` (boots the shard; the arm walk's call).
- **Dashboard:** the Schedules page gets a "Due indexes" section per shard (next time, retrying, leased, parked,
  halted, deferred), the parked rows with their errors, and Retry (admin role, audited like `jobs/run`). A runtime
  below level 39 shows the section as unavailable (`runtime_outdated`).
- **`ember dev`:** the dev dashboard shows the same; the terminal prints one line when a row parks, a binding halts, or
  a binding delivers the same row more than 10 times in a minute (a handler that re-queues it on purpose, §5.4).
- **CLI:** `ember due ls|parked|retry|arm --shard <s>` over the same endpoints; `ember due arm` without `--shard` is the
  walk.
- **Telemetry:** each batch emits the execution data point of a mutation run of `fn` (rows read/written, CPU), with the
  binding as its origin; parked and halted counts join `inspect`. A fleet-wide parked count (through the catalog's
  bucket reports) is a follow-up.

## 11. Codemod (`ember migrate convex`) (approval point 12)

Applied to `convex/crons.ts` entries whose handler (an internal mutation or action, followed through local helpers with
the codemod's existing call graph) is classified as:

- **Sweep → `.due`** (`due-index`, severity `manual`). The handler reads `ctx.db.query(T).withIndex(I, q => …)` where the
  range is `lt`/`lte` on the field right after the equality chain, the bound is `Date.now()` (or a local initialized from
  it, optionally minus a constant), and the equality values are literals or absent. With equalities on a tenant field
  (the field iterated from another table, or the field `ember.json`'s shard mapping keys on), it is still a sweep: the
  report suggests an index without that field, since the shard is the tenant. The suggestion: the `.due(...)` line for
  `schema.ts` (literal equalities become `where`, a subtracted constant becomes `after`; a `.filter(q =>
  q.lt(q.field(F), Date.now()))` over a full scan is reported `review`, with "add an index on F"), the handler's new
  signature (`dueArgs`, rescheduling from `now`), a `coalesceMs` equal to the old cron's interval (the latency the app
  already accepted), and, when the handler does I/O per row (an action, or `runAction`/`fetch` reachable), the lease
  shape of §8.2.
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
"Crons" section with counts per class and the snippet per cron. Alternative: rewrite the schema line and the handler
signature.

## 12. Alternatives considered

- **Keep sweep crons, fan out from `System`** (today): 4.1M wakes/day for the reference app at 1,000 orgs; rejected by
  the issue.
- **Due rows as `_jobs`** (one scheduled job per due row, written by the app or a trigger): reuses retries and the
  dashboard, but costs a `_jobs` row per due row and its maintenance on every write of the due field, and duplicates
  the row's own state. Rejected: the index already is the queue.
- **One `_jobs` job per batch**: double selection while it is pending, retries per batch rather than per row. Rejected.
- **A hidden column on the app's table for the park state**: changes every due table's layout and key, rebuilds the
  index on park. Rejected for `_ember_due`.
- **`minBatch` + `maxWaitMs` instead of `coalesceMs`**: wait until `minBatch` rows are due or the head has waited
  `maxWaitMs`. Needs a count over the due range on every arm (or a second cached number per binding kept exact across
  writes); `coalesceMs` gets most of the grouping with the minimum alone. Alternative of approval point 8.
- **Exactly-once delivery**: impossible across a crash without the handler's cooperation; what the handler writes is
  already exactly-once (§8.1).

## 13. Implementation plan

| Slice | Content | Files |
|---|---|---|
| 0. Spike | A `setAlarm` made during an alarm invocation that then fails (thrown, and killed by the CPU limit): kept or not, and its interplay with the platform's retries (R5's extension, §4.4); `storage.sync()` per turn with a small meta write, against X2. **Done (R20):** kept, replaces the platform's retry; ~190 ms per turn (§4.3, §4.4) | `docs/spikes/remote/` (a test next to R5's), results in `docs/spikes/remote/RESULTS.md` |
| 1. Schema and codegen | `.due` on `.index()`'s return type, the pinned `DueResult` return type, `dueArgs` in `_generated/server` typed by `DataModel`, `DueSpec` in the manifest (outside `IndexSpec`), `defineSchema` checks and the per-table handler type, `composeApp` rewrite for components, codegen's exact args check and handler-exists check, planner ignores `due` | `packages/server/src/schema.ts`, `types.ts`, `functions.ts` (the `dueArgs` builder), `components.ts`, `migrate.ts` (test only: no DDL), `packages/cli/src/codegen/index.ts` (`server.d.ts`/`server.js`); tests `packages/server/test/due-schema.test.ts`, `packages/cli/test/codegen-due.test.ts`, a type test (`tsd`-style) |
| 2. Runtime | lazy `_ember_due`, `dueKeys`, the cache and the §3.4 candidate, invalidation on commit / import / restore, the turn (§4) with the marker, the fallback alarm and one `storage.sync()`, the re-check, post-check, failure record, bisection, pause and cap, leases released by the job's terminal transaction, the gate deferral, halting, deploy cleanup, `inspect` counters; the model kept in step | new `packages/runtime/src/due.ts`, `shard.ts` hooks (the alarm turn, `deferMutationJobs`, `gateSettled`, the job terminal paths), `packages/server/src/engine.ts` (the key range helper shared with the testing harness), `packages/testing` (fake-timer due turns); tests `packages/runtime/test/due-indexes.test.ts` (workerd), `test/due-model/*` |
| 3. Operations | admin level 39 (`due`, `due/parked`, `due/retry`, `due/arm`), `admin-data.ts` mutations, dashboard section and routes, `ember due ls|parked|retry|arm` and the deploy's arm walk, `ember dev` lines, `ember deploy` notices, singleton guard scenario | `packages/runtime/src/admin-api.ts`, `admin-data.ts`, `apps/dashboard/src/worker.ts` (`ROUTES`), its Schedules page, `packages/cli/src/due.ts`, `packages/cli/src/deploy/*`, `packages/runtime/test/singleton-guard.test.ts`, `examples/files-auth-jobs/test/dashboard.test.ts` |
| 4. Codemod | the §11 classifier and report section | `packages/cli/src/migrate/analyze.ts`, `report.ts`; fixture `packages/cli/test/fixtures/migrate-due/` (sweep with literal `where`, tenant equality, through a helper, filter scan, I/O per row, fan-out, global, read model, the negative cases); `docs/migrate-from-convex.md` |
| 5. Docs and example | PLAN §8 (a "Due indexes" bullet, D10 extended), contracts.md "Due indexes" (manifest, engine, admin rows in "Dashboard"), dx.md example (with the `now` vs `Date.now()` note), AGENTS.md layout line, `examples/files-auth-jobs`: its `retry-stuck-uploads` cron (`files.ts` `sweep`: uploads still `processing` 10 minutes after creation, each re-processed by an action) becomes `.index("by_status", ["status"]).due("_creationTime", internal.files.retry, { where: { status: "processing" }, after: STUCK_AFTER_MS })` with a job-tied lease (§8.2): the example covers the lease path end to end | as named |

Follow-ups (not in #247): retention crons of the audit, sentry and analytics components moved to due indexes; the
fleet-wide parked count; `.retain` (#222) and `v.blob` retention (#244) on top of §8.

## 14. Acceptance tests

| Issue criterion | Test |
|---|---|
| A shard with no due rows sets no alarm for due indexes (workerd) | `due-indexes.test.ts` "idle": a shard with due bindings and no deliverable row (null, undefined, outside `where`, parked, leased) → `getAlarm()` is null after boot, after commits, after a drain; `alarmDueReads` is 0 for a commit to another table. A row due beyond 30 days is the one exception: the alarm is the 30-day chain (`MAX_ALARM_AHEAD_MS`), which fires, delivers nothing and chains again. Model: I2. |
| 10,000 due rows drain in batches of `batch`, one transaction each, re-armed between | "draining": 10,000 rows due, `batch: 100` → 100 handler calls of exactly 100 ids in index order, each its own transaction (one change-log version each), an alarm set between them, all rows not due at the end, one `storage.sync()` per turn; the wall time is recorded (expected about 19 s, §4.3, R20); a client mutation issued mid-drain commits between two batches; a row written during the `await` is not delivered. |
| A handler that leaves a row due parks it after the retry budget and does not loop | "parking": a handler leaving one row due → `maxAttempts` deliveries at backoff times, then parked, no further alarm for it, listed by `due/parked`; a client write to another field keeps it parked; a write of its due field, `due/retry` or an admin edit un-parks it. "self-patch": a handler that schedules a patch of the row it leaves due still parks after `maxAttempts`. "present": a handler that sets the due field to `Date.now()` (in workerd, and in the Node harness with the clock moving during the handler) is charged and parks after `maxAttempts`; one that sets `now + 1` is not charged and is delivered again at that time. "throw": a batch of 8 with one throwing row → the others succeed within ⌈log₂ 8⌉ extra deliveries, the bad one parks. "crash": a handler that exceeds the CPU limit → charged through the marker, parks; with the platform's retries exhausted the fallback alarm still wakes the shard. "outside": a handler that deletes a row outside its `ids` that had a retry entry → the entry is gone and the alarm is not armed for it. Model: I1–I7, no cycle. |
| The codemod suggests `.due` for 38 sweeps, per-tenant schedules for the 3 fan-outs, leaves ≤ 4 global (+ read model) on `System` | `packages/cli/test/migrate-due.test.ts` over the fixture: each class reported with its snippet, negatives kept global. The reference app itself is private: the owner runs the codemod there and records the counts on #247. |

Also: leases ("lease": rows leased by `{ leaseJob }` are not delivered while the job runs or after its progress patch;
released and charged when it fails, dropped when it succeeds; a `leaseJob` from another transaction fails the batch);
gate ("gated": a gated shard defers its bindings by `CATALOG_JOB_RETRY_MS` with no turn at `now` in between, and runs
them once `gateSettled` registers it); `IndexNotReady` (no candidate while the backfill runs, delivered once it ends);
pause and cap (deferred uncharged; halved); coalescing (rows due within `coalesceMs` delivered in one turn, none later
than `coalesceMs`); deploy that removes a binding (entries, marker and deferral dropped, one empty turn at most); deploy
that adds one to rows already due (the arm walk drains idle shards; `--no-due-arm` leaves them to their next wake);
rollback to a runtime without due indexes (the shard is served, `_ember_due` ignored); `.e2ee()` refusal and
acceptance, component binding, singleton guard 0.

## 15. Approval points (for the owner)

1. **Handler named in the schema** by typed reference, `.due(field, internal.x.fn, options)` chained on `.index()`,
   args via `dueArgs(table)` from `_generated/server`, return type pinned to `void | { leaseJob }`. *Alternative:* the
   binding on the handler (`internalMutation({ due: { table, index } })`).
2. **Binding outside `IndexSpec`** (`TableManifest.due`): no rebuild, no DDL. *Alternative:* inside the spec with the
   planner taught to ignore it.
3. **Delivery in the alarm turn**, one batch per binding per turn, at most 8 per turn, one transaction per batch, one
   `storage.sync()` per turn (10,000 rows at `batch: 100` ≈ 19 s, measured in R20; revision 3 estimated 5–7 s). *Alternative:* loop batches of one binding within
   a turn under the invocation budget (faster drains, longer holds).
4. **Durable marker and fallback alarm** before any handler runs, with the spike of §13 slice 0 (R20: the synced
   fallback survives a throw, a CPU kill and a memory kill, and replaces the platform's retry). *Alternative:* the
   marker only in turns after a crash (cheaper, one uncharged delivery per crash).
5. **The budget** (changed): an entry ends only on a due or `where` field change, a delete, `due/retry`, an admin edit
   of a parked row, or its lease's end; other writes, the handler's scheduled ones included, keep it. Thrown batches
   bisect. *Alternative:* any client mutation (not a job) also un-parks a parked row.
6. **1,000 parked rows halt a binding** (loudly). *Alternative:* no cap.
7. **Engine lease tied to the job** (new): `return { leaseJob }`, released by the job's terminal transaction.
   *Alternative:* `{ leaseMs }` with `leaseMs` at least the job's whole retry window.
8. **`coalesceMs`** (new, default 0) for grouping. *Alternative:* `minBatch` + `maxWaitMs`.
9. **#222's `when` must be a `where` equality** (new); no contiguity promise. *Alternative:* an uncharged `defer`
   outcome for engine-owned handlers.
10. **Adding a `.due` runs the paced arm walk by default** (changed), `--no-due-arm` to opt out. *Alternative:* refuse
    the deploy until the operator picks `--due-arm` or `--no-due-arm`.
11. **`.replicated()` and replica tables refused** in v1. *Alternative:* allowed on `.replicated()` at the source only.
12. **Codemod suggests, never rewrites.** *Alternative:* rewrite the schema line and the handler signature.
13. **Admin level 39** (`due`, `due/parked`, `due/retry`, `due/arm`), dashboard section, `ember due`. *Alternative:*
    fold into `inspect` only (no retry from the dashboard).
14. **`_ember_due` created lazily, no `RUNTIME_SCHEMA` bump** (new): a rollback keeps serving shards. *Alternative:*
    bump it (a rollback refuses them).
15. **The model runs in the `runtime` project** (about 20 s). *Alternative:* the Node model config and a CI row, like
    the catalog's.

## 16. Revisions

Revision 2 (the first review round), by finding:
- **Leftover entries (B1):** the minimum joins entries to rows still in the binding (§3.1); the handler's writes of
  rows outside `ids` follow the write rules; every delete deletes the entry; an empty selection cleans leftovers
  (§4.2). Seeds `outside-ids-kept`, `min-no-join`.
- **Budget reset by a scheduled patch (B2):** only due/`where` changes, deletes, the operator and lease ends end an
  entry (§5.4). Handler-caused writes (`patch`) in the model. Seed `write-resets-budget`.
- **Gated and not-ready bindings re-armed at `now` (Gitar):** a durable deferral woken by `gateSettled`, no candidate
  while backfilling (§3.4, §4.1). Gate steps in the model. Seed `gated-rearm-now`.
- **Lease dropped by writes (M1):** job-tied lease (§8.2). Seed `write-drops-lease`.
- **Platform alarm retries (M2):** fallback alarm (§4.4), spike (§13). Seed `no-fallback`.
- **Coalescing (M3):** `coalesceMs` (§2.1, §3.4).
- **#222 (M4):** `when` as a `where` equality, contiguity dropped (§8.1, §8.4).
- **Idle shards after a deploy (M5):** the arm walk by default (§6.1). Seed `no-arm-walk`.
- **Minors:** pause and cap mirrored (§4.2); X2 cited, 5–7 s, one sync per turn (§4.3); the re-check against the marker
  (§4.2, seed `no-recheck`); crashes up to `maxAttempts` in the model (§9); the idle test's 30-day row (§14);
  `RUNTIME_SCHEMA` (§5.1); bisection (§5.3); `dueArgs`, `by_creation_time`, the return type (§2); the bound wording,
  one `dueKeys`, `Date.now()`, the PLAN pointer's options; exact model counts in `due.test.ts`.

Revision 3 (Gitar on revision 2): a handler that rescheduled its row to `Date.now()` passed a post-check made at the
selection's clock and was redelivered every turn, uncharged. The batch's `now` is now its transaction's clock and the
post-check runs at `max(now, Date.now())`: a row moved to the present is left due and charged (§2.3, §3.3, §4.2). The
model's clock can move during the await, the `datenow` behavior and the seed `postcheck-at-selection` are added (§9).

Revision 4 (slice 0's spike, R20, [`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md)): §4.4's open question is
answered (the synced fallback alarm is kept after a throw, a CPU kill and a memory kill, and replaces the platform's
retry), so its maintenance fallback path is removed; §4.3's cost is the measured ~190 ms per turn (19 s for 10,000 rows
at `batch: 100`, not 5–7 s), with §14 and approval point 3 updated to match. No mechanism changed.
