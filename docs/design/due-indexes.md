# Due indexes (#247)

> **Status:** approved (§15, all points as recommended; point 3 re-confirmed on 2026-12-21 after R20, knowing that 10,000
> rows at `batch: 100` drain in ≥ 19 s (the alarm floor) + handler time); revision 4 adds slice 0's measurements (R20),
> revision 5 its review (the ambiguous-crash rule and the backed-off fallback, §16), revision 6 the reviews of slice 2
> (rollbacks, imports, the boot's arm, the arm walk's record, §16), revision 7 what slice 3 settled, revision 8 what slice 4 settled, revision 9 what slice 5 settled, revision 10 what slice 6 found on Cloudflare, revision 11 what explains its memory kill, revision 12 what #493 changed for it (§16). All the slices
> of §13 are implemented: schema and codegen, delivery, operations, the codemod's suggestions, and the docs and example.
> §14 names the test of each criterion, and what it does not show. The approval points for the owner are in §15; every decision below names its alternative. The protocol's model is executable: [`packages/runtime/test/due-model/`](../../packages/runtime/test/due-model/) (§9).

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
| D-d5 | **Delivery is the shard's alarm turn**: at most one batch per due index per turn, at most `DUE_BATCHES_PER_TURN` (8) batches per turn, after the due jobs; selection re-check, handler and post-check are one transaction per batch; one in-flight marker and one `storage.sync()` per turn cover its batches; the alarm is re-armed between turns (§4). A crash whose marker was written with several batches is ambiguous: nothing is charged, and those batches run one per turn until one crashes alone (§4.4). |
| D-d6 | **A durable in-flight marker and a fallback alarm**, both written and synced before any handler runs, so a batch that kills the isolate (CPU, memory) is charged like a throw: the fallback is an alarm present in storage after the failed invocation, so the platform does not retry it (R20), and it wakes the shard after a delay backed off per consecutive crash (§4.4). |
| D-d7 | **Not due after the handler, or charged.** A row still due after a successful handler costs one attempt (the scheduler's backoff) and parks after `maxAttempts` (§5). A thrown multi-row batch charges nothing and is bisected; a row that throws alone is charged. A replication pause defers the batch uncharged; the replicated cap halves it (as for mutation jobs). |
| D-d8 | **Retry, lease and parked state live in `_ember_due`**, a runtime table keyed by `(binding, row id)`, created lazily, never in the app's row (§5.1). An entry ends only when its row's due or `where` fields change, the row is deleted, the operator retries it, or (a lease) its job ends: other writes, the handler's scheduled ones included, keep the budget (§5.4). |
| D-d9 | **At-least-once per due episode, exactly-once effects for what the handler writes** (§8): a row is never delivered early, never to two batches at once, never while leased, and the handler's writes commit atomically with the check that made the row not due. A kill by the memory limit on Cloudflare kept the writes made before it (R22, §16 revision 11); since #493 the transaction guard refuses such a commit (§14, 3e). |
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
  wall time, not CPU. R20 ([`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md), slice 0) measured it from a
  request (X2's method): a small meta write syncs in 8–16 ms, and a `setAlarm` in the same flush makes it 75–112 ms
  (per-object p50s). Inside an alarm turn, marker + `setAlarm` + `sync()` is p50 78 ms, and an alarm re-armed at
  `Date.now()` fires again 76–106 ms later (per-object p50s).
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
  with `type DueResult = void | null | { leaseJob: string }` (the return type is pinned: a handler that returns
  anything else fails `tsc`; `null` because `_generated/api.d.ts` types a handler returning nothing as `null`, and
  `string` because that is what `ctx.scheduler.runAfter` returns), and `defineSchema`'s parameter type maps each
  table's due bindings to `{ ids: Id<thatTable>[]; now: number }`, so a handler of another table fails `tsc` with a
  message naming the table and the index (`".due() handler of table T does not take exactly dueArgs("T")"`). It lands on
  the table's entry or, depending on how TypeScript reports `defineSchema`'s two overloads together, on the
  `defineSchema(` call ("No overload matches").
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
start of the batch's transaction, after the turn's await (§4.2), equal to the handler's `ctx.now` and, on Cloudflare, to
`Date.now()` anywhere in the handler (the clock does not move inside a synchronous section; local workerd's does:
slice 2 saw it past `now` by the handler's end in 13 of 60 one-row deliveries). The selection used an
earlier clock; a row due then is due at `now`.

It must make each row not due: delete it, clear the field, move it past `now` (a reschedule), or move it out of the
`where` prefix. It may instead return `{ leaseJob }`, the id of a job it scheduled in the same transaction, to lease
the rows it leaves due until that job ends (§8.2).

**The rule: a row whose due time after the handler is at or before the post-check clock is left due**, whatever moved
it there, and is charged (§5.2), so it parks after `maxAttempts`. The post-check clock is `max(now, Date.now())` read
in the transaction after the handler: `now` on Cloudflare, the later of the two where the clock moves during the handler
(local workerd, so `ember dev`, and the Node harness without fake timers). So a reschedule to the present, `Date.now()` or `now`, is charged and bounded,
never an uncharged redelivery every turn (seeded bug `postcheck-at-selection`: with the selection's clock as `now`, the
await put `Date.now()` past it and such a row ended its episode uncharged). A reschedule ahead of the present,
`now + d` for any `d > 0`, is never charged on Cloudflare: the next selection serves it when it is due. Where the clock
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

In a table of storage format 4 ([key-format-4.md](key-format-4.md)) the stored key is `_t_<index>` = the index's own
fields. When the due field is the `_creationTime` that every index ends in, and not one that the index names, the key
does not have the due time: due rows are then the group `_t_<index> = P` up to a `_rowid` and a `_creationTime`
(`DueStore.due`), and a row's key is completed from its `_creationTime` before `dueKeys` judges it (`keyOf`).
In a `.shard()` table the key may also leave out the shard key that leads it (`_s_<index>`, or no column for an index on
nothing else): `where` then names this shard's key, or the binding has no row here.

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
batch. Imported rows that are already due are delivered after the import (§6.4: every binding waits for its end), like
any other write (an operator who does not want that imports before deploying the `.due`). A transaction that rolls back
drops only the values it set: a mutation that throws costs the bindings it did not touch no read.

### 3.3 Time

The selection reads `Date.now()` once per turn, after the alarm fired; each batch reads its own `now` at the start of
its transaction (§2.3), at or after the selection's clock. A row is never delivered before
`value + after` (alarm accuracy is p50 2 ms, p95 15 ms, PLAN §8). Far-future due times use the existing 30-day chaining:
a binding whose earliest row is due beyond 30 days keeps the chained alarm, which fires, delivers nothing and chains
again. A shard's clock is frozen inside a synchronous section (on Cloudflare, §2.3), so the whole batch, handler included, sees one
`now`.

### 3.4 The binding's alarm candidate

`armAlarm` takes, per binding: nothing if the binding is halted (§5.4) or its index is not ready (§4.1); otherwise
`max(at + coalesceMs, deferredUntil)` where `deferredUntil` is the binding's durable deferral (§4.1, §4.2) if any. The
candidate is `now` only through `at`: a binding never asks for `now` merely because a turn ran.

**At boot** the arm only moves the stored alarm earlier: the boot reads `getAlarm()` once, and it writes only for a
candidate that comes sooner. Other subsystems' next times are not all known yet (a target's puller is made by the shard's first request, and
the publisher of `global:main` boots in its first turn), so a boot that wrote its own minimum would erase the alarm one of
them set: a shard with a live subscription to a `.replicated()` table, woken by an admin read, stopped pulling until the
hourly tick. An alarm nobody needs any more fires once, and its turn arms from the tables. A stored time in the past is left alone:
it is firing, or the platform holds its retry, and its turn arms for the due rows too (partial-writes.md §2). A boot that finds no
stored alarm writes none, for due rows neither: it may be the alarm turn's own boot, whose retry it would replace (#505). The shard's first
request arms them, or the end of the alarm turn. The exception is a boot that migrated: it arms at once, from every table. **The arms after the boot**
follow the same rule for as long as a live subscription's pull time is unknown (`replicated-snapshots.md` §6.1, #482).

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

**Auth commands** (`ctx.authCommands`, #235, `auth-commands.md` §4.3). A due handler may use them, as a mutation job may:
their rows commit or roll back with its batch, and this same alarm turn sends them, since the send starts after the due
batches. The turn ends once the call answers or times out (10 s), so an Auth DO that does not answer delays the next turn,
due batches and jobs alike, by up to that. A component's due handler cannot use them (v1 of #235).

### 4.2 Batches and transactions

1. **Select**, for each binding that runs, at the turn's selection clock `t`: up to `batch` ids in the §3.1 range at
   `t`, `ORDER BY key`, skipping rows with a parked or leased entry or a retry entry whose `next_at > t`, and respecting bisection caps (§5.3): a row
   joins the batch only while the batch stays within every member's cap. A selection that finds no row deletes the
   binding's retry entries whose row is gone or no longer in the binding (bounded by the entry count): a leftover can
   neither drive the alarm (the join) nor survive an empty turn.
2. **Make the turn durable**, one write for the whole turn: the marker `due_inflight = { batches, crashes, items: [{
   binding, ids, size }] }` for every batch selected (`batches`: how many it is written with; `size`: how many rows the
   batch is written with; `crashes`: the consecutive crashed turns before this one, §4.4) and the fallback alarm `setAlarm(t + fallback(crashes))` (§4.4: 2 s doubling
   per consecutive crash, at most `DUE_FALLBACK_MS`, 60 s), then **one** `await ctx.storage.sync()`. Nothing else runs
   before it.
3. **Per batch, one `transactionSync`**: read the batch's `now` (`Date.now()`, at or after `t`); re-check the ids: an id
   no longer in the marker (written since the selection, §4.4) or no longer selectable at `now` is dropped (all of them,
   if an import began during the `sync()`, §6.4), and an empty batch runs no handler. Run `fn({ ids, now })` through the engine (validation, triggers, change log, reactivity
   as for a mutation job). Then the **post-check**: re-read each id by `_id` and decide *still due* with `dueKeys` at
   the post-check clock `max(now, Date.now())` (§2.3); delete the entries of rows no longer due; lease
   (§8.2) or charge (§5.2) the others; remove the batch from the marker. The handler's writes, the entries and the
   marker commit or roll back together.
4. **If the handler threw** (or exceeded a limit), the transaction is rolled back and the failure is handled like a
   mutation job's: the replicated cap (`isCapError`) retries the first half of the batch at once in the same turn (down
   to one row, which is then charged), the rest stay for the next turn uncharged; the replication pause
   (`isPauseError`, tested first: it refuses any size, so halving would only run the handler again) defers the binding
   uncharged until the refusal's `retryAfterMs` (`due_deferred_until:<binding>` in meta, its `deferredUntil`); any other error is recorded by a second transaction (§5.3) that also removes the batch
   from the marker.

### 4.3 Cost and drain time

Each turn pays the alarm's re-fire (p50 94 ms from a re-arm at `Date.now()` to the next start) and one `storage.sync()`
whose flush carries the fallback alarm (p50 78 ms; a meta write alone syncs in ~15 ms), plus the handlers: measured in
R20 ([`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md)) at **~190 ms of wall time per turn** (p50, p95 218 ms).
With one binding, that is one batch per turn, so 10,000 due rows at `batch: 100` take **≥ 19 s (the alarm floor) +
handler time** to drain (100 turns; the floor measured 16–21 s across the three objects, with empty handlers), billed
as wall time, not CPU. Up to 8 bindings share a turn's sync
and re-fire. `batch` bounds one transaction's key reads (selection and post-check: `2 × batch`) on top of what the
handler does; the handler stays under the mutation limits it always has. A larger `batch` (up to 1,000) or `coalesceMs`
is the app's lever for big backlogs. Approval point 3's measured alternative, for after slice 2: loop several batches
inside one alarm invocation, which saves the re-fire and the fallback's write for every batch after the first (about
170 of the 190 ms each, the review's estimate from R20's numbers), at the price of longer holds and a wider rollback on
a crash (every batch of the invocation: §4.4's ambiguous rule). The cheaper variant of §4.4 (an estimated ~110 ms per
healthy turn) is deferred, not rejected (§4.4).

### 4.4 The in-flight marker and the fallback alarm

A handler can kill the isolate (CPU or memory limit) instead of throwing. Its transaction is lost (for the memory
limit on Cloudflare only since the transaction guard of #493: before it the writes made before the kill stayed, R22, §16 revision 11) and nothing is
charged; without more, the same batch would run again on every retry of the alarm and on every later arm, forever. The
marker (meta `due_inflight`, made durable before any handler runs, §4.2 step 2) prevents it: a turn that finds it (a
retried alarm, a later arm: a marker counts as a candidate at `now`, or a boot) records its batches as thrown (§5.3)
before selecting anything, so each crash charges, or bisects, like a throw. The same turn then selects and runs its batches, with `crashes + 1` in its
own marker (the model takes the two as consecutive steps).

Writes keep the marker honest: a write that changes a row's due or `where` fields, or deletes it (by a request, a job,
or the handler of another batch: anything but the transaction running that row), removes the row from the marker, so
a new episode is never charged for an old one's crash, and a row written during the `await` is dropped by step 3's
re-check (seeded bugs `inflight-survives-write`, `no-recheck`). The marker is read at boot and kept in memory; it is
non-empty only between step 2 and the last batch, or after a crash.

**Several batches in one turn** (revision 5). A turn's batches commit one after another in one synchronous block, and
nothing is made durable between them: a kill in one batch rolls back every batch the turn committed before it, across
bindings (R20's `cpu-set`: a kill loses every unsynced write), and the marker comes back holding them all. Charging them
all would let one poisoned binding bisect, and park, rows of up to seven others that never failed. So a crash whose
marker was **written with more than one batch** (`batches > 1`) is **ambiguous**: nothing is charged; each multi-row
batch's caps are halved as for a throw (one free delivery, like a thrown multi-row batch); and its bindings become
suspects (meta `due_solo`, written in the recording transaction). A turn that runs a suspect binding runs that batch
alone, so its marker is written with one batch; a binding leaves the set when its batch completes (committed, or
recorded as thrown). Only a crash whose marker was written with one batch is charged (§5.3). It is the count the
marker was written with, not the items left in it: a write can shrink the marker after the crash, and the remaining
batch would be charged for another binding's kill (the model's seed `ambiguity-by-length`). Healthy turns pay nothing
for the rule; a poisoned binding costs each neighbour one uncharged redelivery per ambiguous crash. Seeds
`ambiguous-charges-all`, `ambiguity-by-length`, `no-solo-after-ambiguous` (§9).

The same holds for the rows of one batch (revision 6): a batch written with several rows is never charged for its crash,
however few of them writes have left in the marker, since the row left alone may not be the one that crashed. Its rows'
caps become half of the size it was written with (seed `rows-by-length`).

**The first crash charge never parks** (revision 6), whatever `maxAttempts` is. The marker is synced before any handler
runs, so a turn that dies in or right after that `sync()` for a reason of its own (a deploy, an eviction, a host restart)
looks like a handler that killed the isolate, and with `maxAttempts: 1` one deploy at the wrong moment would park a row
whose handler never ran. The entry counts its crash charges (`crashes`, §5.1); the first one of an episode always leaves
a retry, so a row is delivered at most once more than `maxAttempts` says, and only after a crash (seed
`crash-parks-first`).

**The fallback alarm.** Written with the marker and synced before any handler runs (§4.2 step 2), it is an alarm present
in storage after the failed invocation, so the platform does not retry the invocation, and the fallback is the shard's
one wake after a crash. A turn that ends normally overwrites it with its re-arm (seeded bug `no-fallback`). Without the
`sync()`, a kill loses the marker and the fallback with every other unsynced write, and the platform's retry redelivers
the batch uncharged: step 2's `sync()` before any handler is required.

Its delay backs off (revision 5): `fallback(c) = min(DUE_FALLBACK_MS, DUE_FALLBACK_BASE_MS · 2^c)`, where `c` is the
consecutive crashed turns before this one (the marker's `crashes`: a turn that finds a marker writes its own with
`crashes + 1`, and a turn that ends normally drops the marker and the count with it), and `DUE_FALLBACK_BASE_MS` is
2 s: 2, 4, 8, 16, 32, then 60 s. Why 2 s: the base must sit safely above a healthy turn's wall time, which the turn's
re-arm overwrites; a fallback that comes due while its turn still runs fires right after it if that turn then dies.
R20's healthy turn is p50 190 ms and p95 218 ms with empty handlers, so 2 s leaves the handlers of up to 8 batches
about 1.8 s before a crash late in the turn re-fires at once. No turn deadline bounds them (the invocation's limit is
30 s of CPU), but the backoff doubles per consecutive crash and outgrows such a turn after a few. 2 s is also below
the platform's own first retry after a kill (~6 s, R20), so the first crash is woken no later than without a fallback.
A flat 60 s cost a row that always kills the isolate up to ⌈log₂ batch⌉ + `maxAttempts` minutes (about 12 min at the
defaults); backed off, crashes separated by clean turns are woken 2 s after their turn's start, and only a shard whose
every turn dies slows to one turn per 60 s. (The model's fallback is one tick: the delay is outside its abstraction.)

**Keeping the fallback in place.** While the marker is non-empty (between step 2 and the turn's end, or after a
crash), `armAlarm` treats it as a candidate at `now`, so neither its `deleteAlarm()` (nothing else due) nor a later
candidate (`next_maint`) can replace the fallback, and a commit interleaved during step 2's `await sync()` neither
postpones nor deletes it. The price: a crash after such an arm re-fires at once rather than after the backoff (one
turn, which records the crash and backs its own fallback off). §14 tests the three.

**Measured, and not (R20, slice 0, [`due-alarm-r20.md`](../spikes/remote/due-alarm-r20.md)).** Measured: an alarm
present in storage after a failed invocation (set and synced, then a thrown error, a kill by the CPU limit or a kill
by the memory limit; or set unsynced, then a throw) fires at its own time as a fresh invocation (`isRetry` false,
`retryCount` 0), and no platform retry happens; with none present, the platform retries 6 times (the delay doubling
from ~2 s after a throw and ~6 s after a kill), then drops the alarm. Not measured, inferred: that a platform retry
(`retryCount` ≥ 1) that sets and syncs an alarm and then dies behaves the same; that a fallback-fired invocation that
dies with no alarm set would get a fresh budget of 6 retries (its `retryCount` 0 suggests it); and that the memory kill
was the memory limit (inferred from the allocation loop and a new instance; the platform gives no reason). In this
design every turn that runs a handler has synced its fallback, so a platform retry only follows a turn that died
before step 2. A later spike can probe the two open cases: a retry (`retryCount` ≥ 1) that sets and syncs an alarm and
dies, and a memory kill with no alarm set.

**Residual risk.** A turn that dies before step 2 (in the selection, or in the `sync()` itself) has no fallback yet:
the platform retries it, and seven such turns in a row (the first and its 6 retries) drop the alarm. A marker an
earlier turn left survives; the shard's next request (a boot reads the marker, a candidate at `now`) or the deploy's
arm walk (§6.1) wakes it again. A second death that is not the handler's fault, in the same episode and again between
the `sync()` and the end of the batch, is charged as a crash and can park a row at a low `maxAttempts`: the marker cannot
tell the two apart. `last_error` says only what is known, that the isolate died while the batch was in flight, and
`due/retry` gives the row back.

**A cheaper variant, deferred (not rejected).** Keep the marker in every turn, with a meta-only `sync()`, and write the
fallback alarm only in a turn that starts by finding a marker (the turn after a crash): the first crash is woken by the
platform's retry, whose turn charges it and sets the fallback before running anything, and later crashes by the
fallback. An estimated ~110 ms per healthy turn (R20's re-fire, 94 ms, plus a meta-only `sync()` measured from a
request, 15 ms) instead of ~190 ms. It changes no format, so it can follow; before it: measure the meta-only `sync()`
inside an alarm turn; measure a memory kill with no alarm set (retried like a CPU kill?); measure `setAlarm` at
`retryCount` ≥ 1 (kept, and does it replace the remaining retries?); and add its two-path protocol to the model with a
seed. This is approval point 4's alternative (§15).

## 5. Not due, retries, parking

### 5.1 `_ember_due`

```sql
CREATE TABLE IF NOT EXISTS _ember_due (
  binding TEXT NOT NULL,     -- "<table>.<index>#<hash>" (DueSpec.binding)
  id TEXT NOT NULL,          -- the row's _id
  state TEXT NOT NULL,       -- 'retry' | 'parked' | 'leased'
  attempts INTEGER NOT NULL,
  crashes INTEGER NOT NULL DEFAULT 0, -- of `attempts`, those charged for a crash (§4.4)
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
the meta rows. Alternative: bump the schema and create it at migration (a rollback refuses every shard that ran the new
runtime).

**What a rollback loses** (revision 6). While the older version serves the shard, rows are written and jobs end with
nobody updating the entries: a parked row whose due time changed would stay parked, and a lease whose job ended would
never be released, both forever. So the shard's meta records the schema version its due state was last maintained under
(`due_schema`), and a boot that migrates from any other version drops the state of every binding: retry and parked
entries, the marker, the suspects and the pauses. **Attempts and parked state are lost**: every row that is due is
delivered again and starts a new episode, the ones the operator had left parked included (they park again after
`maxAttempts` if their handler still fails). A lease is the exception while its job is still in `_jobs` and not over: the
row stays leased, because delivering it would start a second job next to the first, and its end starts a new episode as if
the row had been rewritten (seeds `rollback-kept`, `rollback-drops-lease`). Any boot that migrates also releases the
leases whose job is missing or over (§8.2). A deploy that goes straight from one version to the next loses nothing.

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
- **A crash** (the marker found by a later turn) is recorded the same way when the marker was written with one batch: a
  batch written with several rows bisects, one written with one row is charged. A marker written with several batches is
  ambiguous and charges nothing (§4.4).
  A row whose handler always succeeds can therefore park only after `maxAttempts` crashes in one episode, and never after
  one (the model's I4, explored with as many crashes as that takes).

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
  does too, for the row it names: one that a trigger writes in the same transaction stays parked. Both give back parked rows only: a row between two attempts keeps its attempts, and a leased one its lease
  (seeded bugs `retry-keeps-attempts` and `retry-drops-lease`), so asking twice changes nothing.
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
the new version is live, it walks the whole shard catalog (registry rows and the runtime's list; every shard holds every
table) and sends each shard one admin `POST due/arm { shard }`, which boots the shard; booting reads the caches and arms
(a shard with nothing due arms nothing). The walk is paced (50 shards/s by default, `--due-arm-rate`; a pool of calls, so
a shard that hangs holds one of them and not the rest), prints how far it is every 10 s, runs from the CLI through the
admin API (Worker → shard, no singleton on the hot path, D16) and never fails the deploy. The deploy's other steps, the
Ember Dashboard's link included, end before it. `--no-due-arm` opts out: the binding then takes effect at each shard's
next wake, and the deploy prints that. `ember dev` does the same over the shards of its local state, at its start and
after each reload that adds a binding.

**Which bindings, and when a walk is done.** The registry's table `due_armed(project, env, version_id, state, at)` has one
row per environment. `state` holds the bindings every shard is armed for and, while a walk is not finished, how far it
went: its bindings, the last shard before which every one was asked, and those of them still to ask (at most 500 names:
the groups, below, of the others count as changed, so all of theirs are asked again). A deploy walks only for the schema's bindings that are not armed,
and only over what the recorded walk left, so one shard that never arms costs each later deploy one call, and `ember due
arm --resume` or the next deploy goes on from any machine. A shard created before that last shard since was never asked, so the
row keeps a digest of the names up to it for each group of about 32, and the groups in which a name is new or gone are asked
again; if all of them changed, every shard is (routing.md §3.7, which shares the walk). Nothing is kept when the walk could not read the list again at its end. A deploy with nothing new walks no shard. A binding the schema
loses is dropped from the row, so it is armed again if it comes back. A first deploy has no shard, so it records its
bindings without a walk.

**The row holds for one version.** It is stamped with the version it was true for, and every deploy that keeps the
bindings stamps it again for its own. A deploy trusts it only if that version is both the environment's last deploy in the
registry and the only one Cloudflare serves right before the new one goes live, **in the same deployment as when it was
stamped** (#635). The stamp of the new version keeps what was armed only if Cloudflare's list shows nothing between that deployment and its own,
nor after it but what a secret that the deploy wrote made: a deploy or a rollback may run while this one does. The second version of a deploy that builds a global index is chained to
the first in the same way. Cloudflare gives each deployment an id, also one that goes back to a version. Otherwise shards may have run a version
without the binding, and re-armed without it: a rollback made outside this CLI (`wrangler rollback`, the Cloudflare
dashboard), a gradual deployment, a deploy whose version was never recorded, or an active version that could not be read
(a warning), also a rollback made outside the CLI and undone there. A row from before the CLI kept the deployment does not
have it either, so the first deploy with a newer CLI arms every shard once more. Every shard is then armed again, and the deploy says why. Writes to the row are refused once another version
is the environment's, so a walk that another deploy overtook records nothing. Nobody looks before the
next deploy, though: **run `ember due arm --env <e>` after any rollback made outside the CLI**, which walks every shard
whatever the row says. The same goes for a shard created by the version before
the deploy in the seconds its route takes to change, if the walk that would have found it is interrupted.

**A secret written outside a deploy costs one full walk.** Cloudflare makes a new version of a Worker for every change of
its secrets, not only of its code, and deploys it at once ([Versions and
deployments](https://developers.cloudflare.com/workers/versions-and-deployments/),
[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)). So after `ember env set` or `ember env rm`
of a secret, `ember keys rotate`, `ember auth shards restore-place-key`, `wrangler secret put`, or a deploy that itself wrote `EMBER_AUTH_JWKS` after its upload
(the first with embedded auth), the running version is not the one the row names, and the next deploy of a schema with
`.due()` arms every shard again. The version alone does not say whether only a secret changed, so the walk is the safe
answer; it is slow on a large environment (100,000 shards: about 33 minutes at 50/s). Several secrets changed between two
deploys cost one walk. Plain vars (`ember env set --var`) go up with the deploy and cost none.

**A catalog that may miss shards.** Before the walk and at its end, the CLI checks the shard catalog's completeness by
the conditions of the `.e2ee()` deploy guard (catalog.md §6.3: a loss not acknowledged, a root not decided, the
occupancy cross-check, quarantined names). With any of them, the walk arms the shards it knows (a lossy catalog is read
with `lossy=ok`), records nothing, and prints the reason and `ember shards directory ack-loss`; the next deploy walks
again. At its end the walk also reads the catalog again, and asks the shards created meanwhile.

**What counts as armed.** `due/arm` answers the bindings its version has. A shard that lacks one of the walk's still ran
the version before the deploy: it is asked again (after 2, 5 and 15 s, as one that cannot be reached), and the walk itself
starts only once `global:main` answers from the new version (up to 60 s). It also releases the leases whose job is gone
(a job that ended while an older runtime served the shard, §5.1), so a shard with one never answers as if nothing were
due. A shard that refuses to serve (a refused migration) arms nothing, is not asked again in the same walk, and stays in
the row for the next one: the deploy lists it with the command to resume.

**When it does not walk, or stops.** A gradual deployment, a deploy without an admin token or registry, and a migration's
own deploys do not walk; nor does a deploy whose `--wait` found a refused migration, which it reports at once. Each prints
why, and the next plain deploy walks. A walk whose `global:main` refuses asks no other shard, and one in which
100 shards fail before any is armed stops there: what fails them is not theirs alone (a shard still on the older version
does not count: it is asked again). `ember due arm --shard <s>` refuses a shard the catalog
does not have, since asking would create it (`--force`).

Seeded bug `no-arm-walk` (a lost row). Alternatives: refuse a deploy that adds
a binding unless the operator picks `--due-arm` or `--no-due-arm`; or lazy by default with the walk on request
(revision 1).

**The runtime marker.** A runtime that delivers due rows says so in its package.json, `"ember": { "dueIndexes": 1 }`
(as `ember.directoryProtocol` does for the catalog); slice 2 adds it. Until then, and with any runtime without it,
`ember deploy` and `ember dev` refuse a schema with `.due()` (its rows would never be delivered) and codegen warns
(slice 1, `dueRuntimeProblem` in `packages/cli/src/build.ts`). A runtime that gains due support arms every existing
binding: its first boot on each shard reads the caches and arms, and the deploy that ships it runs the arm walk for
every binding, not only the added or changed ones, so a binding no walk has seen is never left asleep (`due_armed` has
no row yet).

### 6.2 Deploy that changes or removes `.due`

- **Removed:** at the first wake of the new version, the migration deletes `_ember_due` rows, the marker's batches and
  the deferrals of bindings that no longer exist. An alarm armed for it by the old version fires once, finds nothing,
  and re-arms without it.
- **`field`, `where` or `after` changed:** a new `binding` hash, so the old entries are dropped as above (their meaning
  changed), and the arm walk runs as for an added binding. An index fields change is an index rebuild; the binding has
  no candidate until the index is ready (§4.1).
- **`fn`, `batch`, `maxAttempts` or `coalesceMs` changed:** same binding, entries kept. A fixed handler does not
  un-park by itself (the platform cannot tell a fix from a rename): `ember deploy` reports the parked count per binding
  it can read and points at `ember due retry`. It reads what it talks to anyway: each shard its walk arms (`due/arm`
  answers the counts), which is every shard unless the walk goes on from an earlier one, and `global:main` and the
  shards `--wait` polls when the walk did not, with one `due` call each, 5 s at most. A parked row in any other shard is
  not reported; a fleet-wide count is a follow-up (§10). *Alternative:* ask every shard at
  every deploy, a request per shard and a wake of every idle one for a message.
- **The index's `sparse` changed:** the same binding (its hash leaves `sparse` out), entries kept, and the index is
  rebuilt. Until it is ready its keys say nothing about a row, so a lease that ends meanwhile leaves a retry entry with
  its attempts, due at once, instead of being decided (§8.2).
- **A refused migration:** the shard keeps its old schema and runs nothing, due rows included. Its alarm is not lost: a
  refused shard whose schema has due bindings re-arms every 5 minutes (`REFUSED_ALARM_MS`) without reading them, as for a
  newer runtime's tables, so the deploy that fixes the schema is noticed by an idle shard too (no arm walk runs for a
  binding that did not change).

### 6.3 Schema migration that adds a `.due` to a table that already has due rows

Same as §6.1. A new index is filled first: by the migration itself on a small shard (#503), else by its staged backfill.
Rows due long ago are delivered in index order, oldest first, in batches.

### 6.4 Restore and import

A restore resets the alarm caches (as today) and restores `_ember_due` and the meta rows with the data, so the state is
consistent with the rows. An import batch drops the caches of its tables (§3.2).

**Nothing is delivered while an import runs** (revision 6). A handler reads other tables, and one that takes a missing
reference for "delete me" would lose data if it ran before the batch that brings it. `importBegin` defers every binding,
not only the imported tables' (meta `due_import_until`, durable, one of §3.4's deferrals); each batch renews it, and
`importFinish` ends it. A turn whose `sync()` an import interrupts runs none of its batches. The deferral ends by itself
15 minutes after the import's last call (`DUE_IMPORT_HOLD_MS`), so an abandoned import still wakes its rows; an import
that pauses for longer than that between two calls loses the guarantee. Cost: one meta row per call, only with due
bindings. A crash's marker is still recorded meanwhile.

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
table to its physical name `<install>$<table>`, as it does for component crons (nested installs:
`@<outer>/@<inner>/<module>:<fn>` over `<outer>$<inner>$<table>`). Codegen refuses a handler of another install (an app
table bound to a component's function, or the reverse), even over a table of the same logical name. An install cannot
omit a due index (`omitIndexes`): `composeApp` refuses it, since the binding would vanish with the index and the
component's rows would never be delivered. The audit, sentry and webhooks
components' retention crons are candidates (§13 follow-ups).

### 7.4 Offline and the testing harness

`runLocalQuery` and the offline adapters ignore `due` (no alarm in a client). `@freecorps/ember-testing` runs due
turns with the helpers that run scheduled functions, over the same `DueStore` as the runtime
(`packages/testing/src/due.ts`): `advance(ms)` runs jobs and due turns in time order; `finishScheduled` does too up to its
last job (at a tie the job first, as in the alarm turn), and never goes past it to a row's time (a row due in 30 days is
not a job to finish);
`t.due.run()` runs what is due now, and `t.due.rows()` lists the retrying, parked and leased rows with their errors: a
handler that throws is recorded, as in a shard, and does not fail the test by itself. It has no marker, fallback alarm
or crash. Its clock is the test's, so a handler that moves a row to `Date.now()` (§2.3's trap: left due in a shard) can
look like a reschedule there; the harness warns when it sees one, and its README says so.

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
  multi-row batches (caps only shrink, §5.3) and once more if it was charged for a crash (§4.4), then parks.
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
  still due and not rewritten is charged one attempt (§5.2, backoff from the release, parked at `maxAttempts`). While the
  binding's index is being rebuilt, whether the row is due cannot be read: the entry becomes a retry, uncharged. The job
  itself keeps the scheduler's lease and retries (PLAN §8). A `leaseJob` that is not a job scheduled by this
  transaction fails the batch (`DueLeaseInvalid`, a throw). The result is read as `DueResult` (`void | null | {
  leaseJob }`): slice 2 treats `null` as `void` (what `_generated/api.d.ts` types a handler returning nothing as) and
  ignores any field besides `leaseJob`.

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
one binding on one shard (and, in the `multi` jobs, two bindings of one row each sharing a turn); `due.test.ts` and
`due-bugs.test.ts` run it in the `runtime` Vitest project (pure TypeScript, no workerd API): 107 tests, about 40 s on
the dev laptop, so no CI row of its own yet (approval point 15).

- **State:** 2 rows (due value null or 0..3, their `_ember_due` entry with attempts, `next_at`, cap and the lease's
  `rewritten` flag, their pending scheduled job), the durable marker, the persisted alarm, the platform retries used by
  the current turn, whether the last turn crashed, the catalog gate and the binding's durable deferral, the instance
  (booted, the cached minimum `{ at, head }` or unknown, the turn's phase), the clock 0..2 (it can move during the
  turn's await, between the selection and the batch's transaction), whether the binding exists, whether an older runtime
  serves the shard, a pending arm walk after a deploy that added it. Bounds: `maxAttempts` 2 (1 in one job), `batch` 2 (bisection reduces to "one row
  at a time"), backoff `n` ticks after attempt `n`, fallback alarm and gate deferral of one tick; 2 app writes, **2
  crashes** (as many as `maxAttempts`, so a good row parked by crashes is explored), 1 platform retry per turn, the
  job's deploy, one closing of the gate. The `multi` jobs add the suspects (bindings to run alone), whether the marker
  was written with several batches, and the turn's durable state at its sync: a crash in a multi turn rolls back every
  batch committed since.
- **Handler behaviors:** `good` (clears or reschedules one tick after the batch's `now`), `datenow` (reschedules to
  `Date.now()`, the present at the transaction), `leave`, `throw`, `flaky` (any of the three), `patch` (leaves
  the row due and schedules a job that patches another field: the handler-caused write of B2), `lease` (returns
  `{ leaseJob }`; the job patches the row, then makes it not due or fails), `mover` (clears its row and moves the
  other row, outside `ids`, to later or deletes it), `kill` (kills the isolate in its batch; `multi` jobs only).
- **Jobs (68, 6,299,306 states, 22,072,524 transitions):** every pair of `good`/`leave`/`throw`/`flaky` × deploy (none,
  remove, add): 30; `datenow`, `mover`, `patch` and `lease` against the others: 13; the catalog gate on 3 pairs; `coalesceMs` of
  one tick on the 10 pairs; `multi` (two bindings in one turn): `kill` against `good`, `leave`, `flaky` and `kill`, and
  `good+throw`, `flaky+flaky`: 6; `maxAttempts` 1 on `good+leave`; a rollback to a runtime without due rows and forward
  again, on `good+leave` and `lease+good`: 2; the operator's one `due/retry` of the binding, at any point outside a
  transaction, on `leave+good`, `flaky+flaky` and `lease+leave`: 3. `due.test.ts` asserts each job's exact state and transition counts (the exploration is
  deterministic).
- **Steps:** app write, in the idle and selected phases (un-park only on a due change, marker update, incremental
  cache, arm), tick, alarm fires (fallback alarm and marker first; marker → recorded as thrown; gated → deferred; else
  select with caps, clean leftovers on an empty selection), the transaction (re-check against the marker, handler, the
  mover's write outside `ids`, lease, post-check), failure recorded (bisect or charge), re-arm, the scheduled job's
  steps (patch, lease progress, lease end), gate closes and opens, crash (memory lost; alarm, marker and deferral kept;
  the platform's retry while one is left), deploy, the arm walk.
- **Invariants.** Per state: I1 no lost row (outside a turn, every deliverable row has the alarm at or before its due
  time, allowing `coalesceMs`, the gate's deferral and, after a crash, the fallback); I2 an idle shard arms nothing; I3
  at most `maxAttempts` deliveries per episode plus one per thrown multi-row batch or ambiguous crash, and one more once
  charged for a crash; I4 a row whose handler always succeeds parks only through `maxAttempts` crash charges, and at least
  two; I5 a parked row had `maxAttempts` deliveries in its episode; I9 a leased row's job has not ended.
  Per transition: I6 the handler receives only rows due at the batch's `now`, not parked, not leased; I7 a row is never leased
  twice; I8 a row is never charged for a crash in another binding's batch (`multi`), nor for one of a batch of several
  rows. **Liveness:** no cycle in the reachable graph (all budgets are finite, so a cycle is a busy loop), and once
  the clock is spent no quiescent state with a row due and undelivered.
- **Seeded bugs (29, all caught; `due-bugs.test.ts` names the job that finds each):** revision 1's `stale-cache` (I1),
  `head-kept` (I2), `parked-in-min` (I2), `no-park` (I3), `handler-unparks` (I3), `batch-charges-all` (I4), `no-solo`
  (I3), `no-unpark` (I4), `no-inflight` (I6), `inflight-survives-write` (I6); revision 2's `outside-ids-kept` (I4),
  `write-resets-budget` (I3), `write-drops-lease` (I7), `no-fallback` (I1), `no-recheck` (I6), `no-arm-walk` (I1),
  `gated-rearm-now` (a busy loop only), and `min-no-join` (the join and the empty-turn cleanup removed); revision 3's
  `postcheck-at-selection` (I3: the selection's clock as the batch's `now`); revision 5's `ambiguous-charges-all` (I8:
  a marker with several batches charges them all), `ambiguity-by-length` (I8: the marker's current length decides) and
  `no-solo-after-ambiguous` (a busy loop, liveness alone); revision 6's `crash-parks-first` (I4, at `maxAttempts` 1),
  `rows-by-length` (I8: the rows left in the marker decide), `rollback-kept` (I5 for a parked row that moved, I9 for a
  lease whose job ended) and `rollback-drops-lease` (I7); slice 3's `retry-no-arm` (I1: nothing armed for the rows given
  back), `retry-keeps-attempts` (I5) and `retry-drops-lease` (I7). Liveness alone
  (invariants off) finds `stale-cache`, `no-fallback` and `no-arm-walk` (a quiescent due row), `parked-in-min`,
  `no-park`, `no-solo`, `write-resets-budget` and `gated-rearm-now` (busy loops), and B1's pair `outside-ids-kept` +
  `min-no-join` (a busy loop on an entry whose row is gone). `min-no-join` alone has no counterexample: with the write
  side fixed, no path leaves such an entry; the join and the cleanup are the defence in depth B1 asked for.
  `postcheck-at-selection` is not a cycle in the model: each uncharged escape needs the clock to move during the await,
  and the model's clock is bounded, so the unbounded redelivery shows as a broken budget (I3; the model's own episode
  bookkeeping ends only when the row is past the present, not when the engine thinks so).

Not modeled: several bindings beyond the `multi` jobs' two one-row bindings (each its own cache, entries and deferral;
the alarm is their minimum), a multi-row batch in an ambiguous crash (its caps halve, as for a throw), app writes during
a multi turn's await (the single-binding jobs cover them), the fallback's backed-off delay (one tick in the model), the
parked cap (above the bounds), the replicated pause and cap (a deferral like the gate's, and a bisection like a throw).

What the model found: in revision 1, a batch that crashes the isolate redelivered uncharged forever without a durable
marker, and a marker that app writes did not clear charged a new episode for an old one's crash. In revision 2, with
crashes up to `maxAttempts`: a gate deferral kept only in memory, lost by a restart, let the alarm (at the deferral)
look later than the row allows; the deferral is a meta row. And a lease dropped by a due-field change let the row be
leased twice; the lease now lasts until its job ends and the change only marks it `rewritten`. In revision 3 (from
review), with the clock moving during the await: a post-check at the selection's clock let a row rescheduled to the
present (`Date.now()`, or `now + 1` from the stale `now`) end its episode uncharged; `now` is now the transaction's
clock (§2.3). In revision 5 (from the review of slice 0), with two bindings in a turn: a crash rolls back the batches
committed before it, so charging every batch in the marker charged rows that never failed; and deciding ambiguity by the
marker's length let a write shrink it after the crash, charging the remaining batch for another binding's kill.
Ambiguity is now the batch count the marker was written with (§4.4). Slice 2 keeps the model
next to the code and adds a seeded bug for any guard it adds.

## 10. Observability (approval point 13)

- **`inspect`** (per shard): `due: [{ table, index, fn, binding, next, retrying, leased, parked, halted, deferredUntil,
  delivered, leftDue, threw, bisected }]`, the counters since boot; `alarmStats` counts the reads §3.2 makes
  (`alarmDueReads`).
- **Admin endpoints** (feature `due/arm` at `ADMIN_API_LEVEL` 39, slice 2; `due`, `due/parked` and `due/retry` at 40,
  slice 3):
  - `GET due?shard=` → the `inspect` entries plus `dueNow` (a bounded count, at most 10,000, of the rows a turn could
    deliver now: not those in backoff, leased or parked) and `ready` (false while the index is being built, when
    nothing is delivered and `next` is null).
  - `GET due/parked?shard=&table=&index=&cursor=&limit=` (limit 1..500, default 100) → `{ rows: [{ id, due, attempts,
    lastError, parkedAt }], cursor }`, in id order; `cursor` null on the last page. `due` is null while the index is being
    built.
  - `POST due/retry { shard, table, index, ids? }` → `{ retried }`: 1 to 500 ids, or every parked row without `ids` (a
    malformed `ids` is refused, never read as absent). It deletes the entries of **parked** rows in one transaction and
    arms. A Shard RPC and not an engine mutation in `admin-data.ts`: it writes no document, so it has no version, change
    or trigger.
  - `POST due/arm { shard }` → `{ bindings, armed, refused }` (boots the shard; the arm walk's call): the due bindings of
    the version that answered, the shard's next due time (now when a row is already due, null when none will be), and
    the error of a shard that serves nothing.
- **Dashboard:** the Schedules page has a "Due indexes" section for its shard (next time, due now, retrying, leased,
  parked, halted, held), the parked rows by page with their errors, and Retry, of a row or of all (admin role, audited as
  `due.retry`, like `jobs/run`). A runtime without the feature `due` shows the section as unavailable
  (`runtime_outdated`).
- **`ember dev`:** the dev dashboard shows the same; the terminal prints one line when a row parks, a binding halts, or
  a binding delivers the same row more than 10 times in a minute (a handler that re-queues it on purpose, §5.4). It also
  prints a binding's next time, with the table, the index and the shard, when one appears or moves earlier, and once when
  a shard starts with one. At most one line per binding every 5 s: a drain, or a client that writes an earlier time on
  each keystroke, does not fill the terminal. The time is the one the alarm was just computed from, so it costs no read,
  and outside `ember dev` nothing is kept or printed.
- **CLI:** `ember due ls|parked|retry|arm --shard <s>` over the same endpoints; `ember due arm --env <e>` without `--shard` is
  the walk (slice 2: `arm`). They refuse a shard the catalog does not have, which the call would create (`--force`).
- **Telemetry:** each batch emits the execution data point of a mutation run of `fn` (rows read/written, CPU), of kind
  `job`; the binding is not in it (`fn` names it unless two bindings share a handler); parked and halted counts join `inspect`. A fleet-wide parked count (through the catalog's
  bucket reports) is a follow-up.

## 11. Codemod (`ember migrate convex`) (approval point 12)

Applied to `convex/crons.ts` entries whose handler (an internal mutation or action, followed through local helpers with
the codemod's existing call graph) is classified as:

- **Sweep → `.due`** (`due-index`, severity `manual`). The handler reads `ctx.db.query(T).withIndex(I, q => …)` where the
  range is `lt`/`lte` on the field right after the equality chain, the bound is `Date.now()` (or a local initialized from
  it, optionally minus a constant), and the equality values are literals or absent. With equalities on a tenant field
  (its value is a row being iterated from another table), it is still a sweep: the
  report suggests an index without that field, since the shard is the tenant. The suggestion: the `.due(...)` line for
  `schema.ts` (literal equalities become `where`, a subtracted constant becomes `after`; a `.filter(q =>
  q.lt(q.field(F), Date.now()))` over a full scan is reported `review`, with "add an index on F"), the handler's new
  signature (`dueArgs`, rescheduling from `now`), a `coalesceMs` equal to the old cron's interval (the latency the app
  already accepted; at most 1 h, `.due()`'s limit), and, when the handler does I/O per row (an action, or `runAction`/`fetch` reachable), the lease
  shape of §8.2.
  A range inside a loop over constants is one sweep per value: one index (a copy) and `.due()` each, one handler.
- **Per-tenant schedule → due row** (`due-schedule`, `manual`). The handler iterates every row of a table (`collect`,
  pages it continues itself with `continueCursor`, a `for` over a query) and, per row, schedules or runs a function
  with that row's id or the field that names the tenant (the fan-out). Tested before the read model. The suggestion: a
  per-tenant settings row with `next<Name>At`, `.due(...)` on it, and a handler that runs the work and sets the next
  time from the old cron's schedule and time zone (`nextCronMatch(parseCron(schedule), now, tz)` from
  `packages/server/src/cron-expr.ts`, which the package exports).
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
| 0. Spike | A `setAlarm` made during an alarm invocation that then fails (thrown, and killed by the CPU limit): kept or not, and its interplay with the platform's retries (R5's extension, §4.4); `storage.sync()` per turn with a small meta write, against X2. **Done (R20):** an alarm present in storage after the failure fires at its time and the platform does not retry; ~190 ms per turn plus handlers (§4.3, §4.4); its review added the ambiguous-crash rule and the backed-off fallback (revision 5) | `docs/spikes/remote/` (a test next to R5's), results in `docs/spikes/remote/RESULTS.md` |
| 1. Schema and codegen | `.due` on `.index()`'s return type, the pinned `DueResult` return type, `dueArgs` in `_generated/server` typed by `DataModel`, `DueSpec` in the manifest (outside `IndexSpec`), `defineSchema` checks and the per-table handler type, `composeApp` rewrite for components, codegen's exact args check and handler-exists check, planner ignores `due` | `packages/server/src/due.ts` (new: the types, `resolveDue`, `rewriteComponentDue`), `schema.ts` (`.index()`'s return type, `TableManifest.due`), `canonical-json.ts` (shared with the schema hash), `functions.ts` (the `dueArgs` builder), `components.ts`, `migrate.ts` (test only: no DDL), `packages/cli/src/codegen/index.ts` (`server.d.ts`/`server.js`, the handler checks), `build.ts` (the runtime marker, §6.1), `dev.ts` and `deploy/index.ts` (its refusal); tests `packages/server/test/due-schema.test.ts`, `packages/server/test/due.typecheck.ts`, `packages/cli/test/codegen-due.test.ts`, `packages/cli/test/due-runtime.test.ts` |
| 2. Runtime | the runtime marker `ember.dueIndexes` in `packages/runtime/package.json` and the arm walk over every binding on the deploy that ships it (§6.1), lazy `_ember_due`, `dueKeys`, the cache and the §3.4 candidate, invalidation on commit / import / restore, the turn (§4) with the marker (`batches`, `crashes`), the backed-off fallback alarm and one `storage.sync()`, the ambiguous-crash rule and its suspects (`due_solo`), `armAlarm`'s candidate at `now` for a non-empty marker, the re-check, post-check, failure record, bisection, pause and cap, leases released by the job's terminal transaction, the gate deferral, halting, deploy cleanup, `inspect` counters; the model kept in step | new `packages/server/src/due-state.ts` (the key range helper and every statement on `_ember_due`, pure SQL over `SqlDriver`, so the testing harness runs the same code), `packages/server/src/engine.ts` (`indexReady`), new `packages/runtime/src/due.ts` (cache, candidates, marker, suspects, deferrals), `shard.ts` hooks (the alarm turn, `gateSettled`, the job terminal paths, commit, import, restore), `sql-driver.ts` (`onRollback`: a rolled-back transaction drops what `due.ts` holds in memory), `admin-api.ts` (`due/arm`), `packages/testing/src/due.ts` (the harness's due turns), `packages/cli/src/due.ts` (the arm walk, `ember due arm`), `deploy/index.ts` and `registry.ts` (`due_armed`); tests `packages/testing/test/due.test.ts`, `packages/cli/test/due-arm.test.ts`, `packages/server/test/due-state.test.ts`, `packages/runtime/test/due-indexes.test.ts` (workerd, the `due` Vitest project, whose build flag `__EMBER_DUE_TEST__` turns the crash seams on), `test/due-model/*`. Two PRs: delivery first, then the marker, `due/arm`, the arm walk and the harness |
| 3. Operations | admin level 40 (`due`, `due/parked`, `due/retry`: Shard RPCs, §10; an edit of a parked row in `admin-data.ts`), dashboard section and routes, `ember due ls|parked|retry`, `ember dev` lines, `ember deploy` notices, singleton guard scenario | `packages/runtime/src/admin-api.ts`, `admin-data.ts`, `apps/dashboard/src/worker.ts` (`ROUTES`), its Schedules page, `packages/cli/src/due.ts`, `packages/cli/src/deploy/*`, `packages/runtime/test/singleton-guard.test.ts`, `examples/files-auth-jobs/test/dashboard.test.ts`; tests `due-indexes.test.ts` ("operations"), `packages/cli/test/due-ops.test.ts`, `dev-due.test.ts` (the CLI against a real shard), the model's `operator` jobs |
| 4. Codemod | the §11 classifier and report section | `packages/cli/src/migrate/crons.ts` (new: it reads the handlers on `analyze.ts`'s program), `index.ts`, `report.ts`; test `packages/cli/test/migrate-due.test.ts`; fixture `packages/cli/test/fixtures/migrate-due/` (sweep with literal `where`, tenant equality, through a helper, filter scan, I/O per row, fan-out, global, read model, the negative cases); `docs/migrate-from-convex.md` |
| 5. Docs and example | PLAN §8 and D10, contracts.md "Due indexes" (manifest, engine, arm walk, operations, operators, codemod in one place), dx.md §3.14 (with the `now` vs `Date.now()` note), AGENTS.md. `examples/files-auth-jobs`: its `retry-stuck-uploads` cron became `uploads.by_status` with `.due("_creationTime", internal.files.retry, { where: { status: "processing" }, after: STUCK_AFTER_MS, batch: 1 })` and a job-tied lease (§8.2), 5 minutes after creation as before. The codemod's suggested handlers run, not only compile | `docs/`, `examples/files-auth-jobs`, its `test/uploads.test.ts` ("the due index"), `packages/cli/test/migrate-due.test.ts` ("run by the due turns of emberTest") |

Follow-ups (not in #247): retention crons of the audit, sentry and analytics components moved to due indexes; the
fleet-wide parked count; `.retain` (#222) and `v.blob` retention (#244) on top of §8.

## 14. Acceptance tests

"due" is `packages/runtime/test/due-indexes.test.ts` (workerd), quoted by test name; "model" is
`packages/runtime/test/due-model/` (§9).

| # | Issue criterion | Status | Test or measurement |
|---|---|---|---|
| 1 | A shard with no due rows sets no alarm for due indexes (workerd) | **Met** | due, "idle": "a shard with no deliverable row arms nothing: not at boot, not after commits, not after a drain" (null, undefined, outside `where`), "parked and leased rows arm nothing at boot", "a commit to another table reads no minimum…" (`alarmDueReads` stays the same). The one exception is a row due beyond 30 days: "…arms the alarm's 30-day chain, which delivers nothing and chains again". Model: I2 |
| 2 | 10,000 due rows drain in batches of `batch`, one transaction each, re-armed between | **Met** | due, "draining": "10,000 due rows: 100 batches of 100 in index order, one version and one sync each, a client's mutation between two"; "a row written while the turn waits for its sync is not delivered at its old time". On Cloudflare (R21): the same 10,000 rows, 100 turns, 19.8 s |
| 3 | A handler that leaves a row due parks it after the retry budget and does not loop | **Met** | the nine rows below. The criterion is about a handler that leaves a row due (3a to 3c); 3e, a handler that kills the isolate, goes beyond it |
| 3a | left due | Met | due, "left due": "parks after maxAttempts at the backoff's times; only a write of its due field gives it back"; "operations": `due/retry` and an admin edit give it back |
| 3b | the handler patches the row itself, later | Met | "a handler that schedules a patch of the row it leaves due still parks it after maxAttempts" |
| 3c | the due field set to the present | Met | "the due field set to the present is still due (charged, parked); set to now + 1 it is not"; in the harness, `packages/testing/test/due.test.ts` "present: …" |
| 3d | a throwing batch | Met | "a batch of 8 with one throwing row: the other 7 succeed within log2(8) more deliveries, the bad one parks" |
| 3e | the handler kills the isolate | **Met for the CPU limit. For the memory limit since the transaction guard (#493), by a reading of R24 and not by its rule** | "a handler that kills the isolate" (8 tests: charged through the marker, 2 s then 4 s, no platform retry, parks). In workerd the kill is `ctx.abort()`. On Cloudflare (R21) a real kill by the CPU limit does the same. A real kill by the memory limit parked the killer there too and charged no other binding, but two healthy rows of its batch were never delivered ([`due-shipped-r21.md`](../spikes/remote/due-shipped-r21.md)): the platform keeps the writes a mutation made before such a kill (R22). Since #493 a transaction refuses its own half-written commit. **R24** ([`turn-guard-r24.md`](../spikes/remote/turn-guard-r24.md)) killed a due batch by memory inside its transaction. Without the guard 9 of 9 were half-written. With it, 24 kills: the driver counted 21 with nothing left and flagged 3; the database of those 3, read after the run, has nothing of the batch either, and their rows are undelivered. **So by the plan's rule, as the driver applied it, the case fails** (on those 3, and on one CPU kill whose state is not known; R25 had 60 of 60 due batches with nothing left after a CPU kill). By the reading no batch of the 24 was half-written. R21's own case, a killer among healthy rows until it parks, was not run again with the guard |
| 3f | the `sync()` before the handler is needed | Met | "unsynced crash: …the platform retries the turn and the batch is redelivered uncharged" |
| 3g | two bindings in the crashed turn | Met | "ambiguous: two bindings in the crashed turn, nothing charged; each then runs alone, and only the killer is charged and parks" |
| 3h | the fallback alarm stays | Met | "fallback kept: a commit during step 2's sync neither postpones nor deletes the wake; a crash after it re-fires at once" |
| 3i | a row outside `ids` is deleted | Met | "a handler that deletes a row outside its ids ends that row's retry entry, and the alarm is not armed for it". Model: I1 to I9, no cycle |
| 4 | The codemod suggests `.due` for the reference app's 38 sweeps and per-tenant schedules for its 3 fan-outs | **Met in kind, other numbers** | `packages/cli/test/migrate-due.test.ts`: each class of the fixture with its suggestion, the negatives kept with a reason; "the suggested schema and handlers pass codegen and tsc"; "a sweep, a sweep with I/O and a per-tenant schedule" runs them. Measured on the reference app on 2026-12-21, which then had 50 crons and not 46: 27 sweeps and 6 per-tenant schedules |
| 5 | …leaving at most the 4 global crons (plus the read model) on `System` | **Not met**, replaced by 5b | 17 stay on `global:main`: 5 read models (#249), 3 with no time range, 2 whose retention is not a constant, 2 with an equality on `undefined`, and 1 each: due rows grouped in code before being handed on, a window of time, a bound ahead of now, a page of rows by status, state of the whole app. Each was read and is right to stay as written, so the estimate was wrong, not the classifier |
| 5b | Every cron left on `System` has its reason in the report (the owner's revision of 5, 2026-12-22) | **Met** | each of the 17 has its reason in the report; `packages/cli/test/migrate-due.test.ts` keeps the negative cases with theirs; `docs/migrate-from-convex.md`, "Crons that should not stay crons" |
| 6 | DX: the developer deletes the sweep cron, adds `.due(...)` to the index, and gets ids | **Met** | `examples/files-auth-jobs/test/uploads.test.ts`, "the due index" (6 tests, on workerd with the platform's own alarm) |
| 7 | DX: idle tenants are never woken | **Met**, but for deploys | criterion 1. A deploy that adds or changes a binding wakes every shard once (§6.1), and `--no-due-arm` opts out |
| 8 | DX: `ember dev` and the dashboard show each due index's next timestamp and parked rows | **Met** | The dashboard shows both (`apps/dashboard/test/browser/dashboard.browser.test.ts` "schedules: …"). `ember dev`'s terminal prints a line when a row parks, a binding halts or a row repeats, and each binding's next time ("`ember dev`'s terminal", "a binding's next time"; over a real `ember dev`, with a drain of 3,000 rows printing a bounded number of lines: `packages/cli/test/dev-due.test.ts`) |

**On Cloudflare:** R21 ran the delivery as shipped (criterion 2, parking, 3e, the job-tied lease, the arm walk on an idle
shard), one run each; only the memory kill failed, and R24 killed a due batch by memory again with the guard (3e). Not run there: a `null` alarm on a shard with nothing due after two idle
hours, and everything else in the table, whose tests run in workerd or Node.

From the review of #478: a boot keeps the alarm of a live pull subscription (`replicated-pull-shard.test.ts`); a rollback
and forward again (parked row, ended lease, live lease); an import delivers nothing before its end, across a restart, and
an abandoned one delivers at the deferral's end; a refused migration keeps an alarm; a crash charge at `maxAttempts` 1; a
crashed batch that a write cut to one row.

Operations (slice 3, `due-indexes.test.ts` "operations"): the list, `dueNow` bounded and without held rows; parked rows
by page; a retry by ids and of all, with fresh attempts, that leaves a retrying or leased row alone; a halted binding
delivers again after one; an admin edit gives a parked row back and leaves the others; the refusals; `ember dev`'s three
lines, none for a rolled-back transaction; an index being built, listed as not ready. The 10,000 bound is tested in
`packages/server/test/due-state.test.ts`. The command line in `due-ops.test.ts` and, against a real shard,
`dev-due.test.ts`; the deploy's notice in `due-arm.test.ts`; the dashboard in its `security.test.ts` and in Chromium.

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
   `storage.sync()` per turn (10,000 rows at `batch: 100` take ≥ 19 s (the alarm floor, R20) + handler time; revision 3
   estimated 5–7 s; re-confirmed on 2026-12-21 knowing it). *Alternative (measured, for after slice 2):* loop several
   batches inside one alarm invocation under the invocation budget: about 170 of the 190 ms saved per extra batch
   (§4.3), at the price of longer holds and a wider rollback on a crash.
4. **Durable marker and fallback alarm** before any handler runs, with the spike of §13 slice 0 (R20: a fallback present
   in storage after a throw, a CPU kill or a memory kill fires at its time, and the platform does not retry), backed
   off per consecutive crash, with the ambiguous-crash rule for several batches (revision 5). *Alternative (deferred,
   not rejected, §4.4):* the marker in every turn and the fallback alarm only in the turn after a crash (an estimated
   ~110 ms per healthy turn instead of ~190 ms; the first crash is woken by the platform's retry).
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
13. **Admin level 39** (`due`, `due/parked`, `due/retry`, `due/arm`), dashboard section, `ember due`. (Slice 2 took level
    39 for `due/arm`, slice 3 level 40 for the others.) *Alternative:* fold into `inspect` only (no retry from the dashboard).
14. **`_ember_due` created lazily, no `RUNTIME_SCHEMA` bump** (new): a rollback keeps serving shards. *Alternative:*
    bump it (a rollback refuses them).
15. **The model runs in the `runtime` project** (about 40 s since revision 5). *Alternative:* the Node model config and a CI row, like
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
retry), so its maintenance fallback path is removed; §4.3's cost is the measured ~190 ms per turn (≥ 19 s for 10,000 rows
at `batch: 100`, not 5–7 s; a floor, before handler time), with §14 and approval point 3 updated to match. That
removal is the one mechanism it changed.

Revision 5 (the review of slice 0, #474), by finding:
- **Several batches in one turn (M1):** a kill rolls back the batches the turn committed before it, so the marker
  holds them all; a crash whose marker was written with several batches charges nothing, halves multi-row batches'
  caps, and runs those bindings alone until one crashes alone; only that crash is charged (§4.4, §5.3, D-d5). The model
  gains two-binding turns, I8 and the seeds `ambiguous-charges-all`, `ambiguity-by-length` (found by the model while
  adding the rule) and `no-solo-after-ambiguous` (§9).
- **Request-path numbers (m1):** the 8–16 ms and 75–112 ms syncs are labelled as measured from a request (§1); the
  cheaper variant's ~110 ms is an estimate.
- **What R20 did not test (m2, m3):** the claims are worded as an alarm present in storage after the failed invocation;
  a retry that sets an alarm and dies, and a fresh retry budget after a fallback, are inferred (§4.4). The fallback is
  kept in place by `armAlarm`'s candidate at `now` for a non-empty marker; §14 tests an interleaved commit during the
  `sync()`, that candidate, and the immediate re-fire it allows.
- **Backed-off fallback (m4):** `min(60 s, 2 s · 2^crashes)` (§4.2, §4.4), the base reasoned from R20's turn.
- **The measured model (m5):** D-d6, §4.4 and §14 say the platform does not retry when the synced fallback is present.
- **One cheaper variant (m6):** §4.4's deferred variant is approval point 4's alternative, with what must come first.
- **A floor (m7):** "≥ 19 s (the alarm floor) + handler time" wherever the drain appears; point 3 re-confirmed (m8),
  with its measured alternative (several batches per invocation).
- **Residual risk:** seven turns in a row dying before step 2 (§4.4).

Slice 2, what its second PR settled:
- **What the arm walk covered is recorded in the registry** (`due_armed`, §6.1), and nothing in the CLI's state file: a
  deploy from CI starts with no state, and would either walk every shard each time or miss a walk that was cut short.
- **`due/arm` answers the version's bindings** (§6.1, §10), so the walk can tell a shard that still ran the version
  before the deploy from one that is armed.
- **The admin level is split** (§10): 39 is `due/arm`; the operations endpoints come with slice 3 at the next one.

Revision 6 (the independent review of slice 2's delivery, #478, and one finding of #480's), by finding:
- **The boot's arm erased another subsystem's alarm (M1):** it only moves the stored alarm earlier (§3.4).
- **State nobody maintained during a rollback (M2):** dropped on the way forward, except a lease whose job still runs
  (§5.1). The model gains the `rollback` deploy, I9 and the seeds `rollback-kept` and `rollback-drops-lease`.
- **Delivery during an import (M3):** every binding is deferred from `importBegin` to `importFinish`, or 15 minutes after
  the last call (§6.4).
- **A refused migration lost the due alarm (#480, M1):** the refused shard re-arms every 5 minutes (§6.2).
- **A death before the handler (m1):** an episode's first crash charge never parks (§4.4, §5.3; `_ember_due.crashes`; I3
  allows that one delivery more; seed `crash-parks-first`).
- **A crashed batch cut by writes (m2):** the size it was written with decides, as for the batches of a turn (§4.4; seed
  `rows-by-length`).
- **A lease that ends during an index rebuild (m4):** kept as a retry (§6.2, §8.2).
- **Nits:** the pause is tested before the cap (§4.2); a mutation's registration ends the gate's deferral in the `global`
  layout too; a rollback keeps the cached minimums of the bindings it did not touch (§3.2).

Revision 6, the arm walk (the independent review of #480), by finding (§6.1):
- **A rollback this CLI did not make (M2):** the row holds for one version, checked against the registry and Cloudflare.
- **One shard that never arms (M3):** the walk's progress is in the registry; a later deploy asks what is left.
- **`--wait` hid a refused migration (M4):** no walk after one; a refusal is not asked again; an all-failing walk stops.
- **A lease ended unseen by a rollback (M5):** `due/arm` releases it before it answers.
- **Minors:** a lossy or incomplete catalog arms the known shards and records nothing; the pool; the progress lines; the
  dashboard's link before the walk; `ember dev`; `finishScheduled` in time order (§7.4).

Revision 7 (slice 3, operations), what it settled:
- **`due/retry` is a Shard RPC** (§10), not a mutation in `admin-data.ts`: it writes `_ember_due` alone. The Data
  Browser's edit of a parked row stays an engine mutation, and its commit gives the row back.
- **A retry gives back parked rows only** (§5.4): the model gains the operator (3 jobs) and three seeds.
- **`dueNow` leaves held rows out, and `ready` is new** (§10): a count of rows that no turn would take, or a null next
  time during an index build, would read as a stuck or an empty binding.
- **The deploy's parked notice covers the shards the deploy asks anyway** (§6.2).
- **From the review of #484:** a walk that goes on from an earlier one also counts `global:main` and `--wait`'s shards
  (§6.2); an admin edit gives back the row it names, not what a trigger wrote with it (§5.4); the CLI prints a due time
  past what a Date holds (an app's "never") as its number, and quotes a component's index in the commands it suggests.
- **The data point does not carry the binding** (§10): it has no free column for it.

Revision 8 (slice 4, the codemod), what it settled (§11):
- **A sweep must do something to its rows:** the handler writes a row the range returned (by its own `_id`) or hands it to
  a function it runs or schedules. A handler that only reads the due rows (a report, a mail of what is overdue) stays on
  `global:main`: as a due handler it would leave them due, and they would park.
- **The function a fan-out schedules per tenant is followed.** When it is a sweep keyed on the tenant, the cron is a sweep
  (its index without the tenant), not a per-tenant schedule.
- **The tenant is recognized by its value** (a row iterated from another table): `ember.json` has no shard mapping.
- **A write "of the whole app"** is one to another table made once per run and not keyed on a swept row.
- **A fan-out counts for every row of a table only:** rows an index range, a `.filter()` or a `.take()` selects are as
  likely a queue, so that cron stays global and its reason names the per-tenant row as the other reading.
- **A comparison made in code after a scan** is not matched (its direction is not read); the reason names the scan.
- **The suggestions are code that compiles:** the test puts all of the fixture's together and runs codegen and `tsc`.
- **A handler is read with the cron's own arguments:** one the cron does not pass is absent, so a bound that defaults to
  the clock is the clock and a branch that needs the argument is not read. An undecided condition keeps both branches;
  a custom builder that can add arguments leaves the missing ones undecided. `customCtx`, and `{ args, input }` with a
  literal `args: {}` there and in every return of `input`, add none (a triggers wrapper).
- **A tenant needs evidence.** In a fan-out: another table holds the row's id, the function run reads another table by
  the value, or the app reads the table one row at a time by the field. A read of several rows by that field counts
  against it, unless the app also reads it by exactly that field with `.unique()`: that throws on a second row, so it
  is the app's own statement (`getOneFrom` ends in it), and the other read is a cautious one. `.first()` says less. In
  a sweep's equality: the iterated row's own id, a field with the same name on both sides, or such a one-row read. Any
  field of an iterated row was enough before, and a table of stored states was taken for the tenants.
- **Every row includes the pages a function continues itself;** skips in code do not make it a queue. A skip by local hour
  becomes the next time in the row's own time zone.
- **A retention that is a policy stays global,** per row or per tenant, also through a fan-out: `after` is a constant.
- **No guessed default:** what was not read is a hole that does not compile, or that throws when the module loads. A cron
  part that is not a literal (shorthand, spread, left out) reads as unknown; it read as 0, a midnight nobody wrote.

Revision 9 (slice 5, docs and example), what it settled:
- **The example keeps 5 minutes,** the delay its cron had; §13 said 10.
- **`batch: 1` when each row gets a job of its own.** A batch has one `leaseJob`, so with a larger one the rows that job
  does not handle are held until it ends and then charged.
- **The job must not hide an outage.** The example's `process` answered `failed` for any error, so an R2 outage would
  have ended the row's wait. It now answers `failed` for a bad file only, and throws for R2.
- **A shard that dies in the middle of a job keeps the lease.** The job is given back after the runtime's
  `RUNNING_RECOVERY_MS` (5 minutes), and the row is not delivered before that.
- **The suggested code runs** (§11): a sweep, a sweep with I/O and a per-tenant schedule from the fixture, with only what
  they leave to write filled in, delivered by `emberTest`'s due turns.
- **§14 lists what is not met** (criteria 5 and 8, as of that slice) and what was never run on Cloudflare.

Revision 10 (slice 6, on Cloudflare), what it found:
- **The delivery as shipped does what §4 says** on a real deployment, for a drain, parking, a CPU kill, a job-tied lease and
  the arm walk (R21). 100 turns take 19.8 s: §4.3's floor holds.
- **Open: a memory kill can lose healthy rows of the killed batch.** §4.4 assumes that a killed transaction leaves nothing.
  After a real `exceededMemory`, two healthy rows were never delivered, and the shard's state fits a mutation whose
  first writes stayed without its last. That cause is inferred, not shown. Nothing in the engine was changed for it: R22
  looks for it with a minimal Worker, without Ember.
- **`ember dev` prints each binding's next time** (§10), so criterion 8 is met.
- **"No alarm" means none of the due indexes'.** A shard keeps an hourly tick until an idle hour has passed, and in a
  bucketed environment owes the catalog one report within an hour of a new schema.

Revision 11 (R22), what explains revision 10's open point:
- **On Cloudflare a kill by the memory limit does not roll back.** The writes made before it stay, also inside
  `transactionSync`, without the rest: 300 of 300 on a Worker without Ember, against 0 of 150 for the CPU limit
  ([`memory-kill-r22.md`](../spikes/remote/memory-kill-r22.md)). It concerns every mutation and is tracked in #493.
- **What it does to a due batch.** The rows the handler had already moved out of the index look delivered, so nothing
  delivers them again, while the rest of the mutation is missing. The marker still charges the killer, and it parks. The
  batches that the turn had committed before it stay as well, where §4.4 takes them back: they are out of the marker, so they
  are not delivered twice.
- **Nothing changed in the engine.** `ctx.abort()`, the tests' kill, rolls back, so no local test can show it.

Revision 12 (after #493), revision 10's open point:
- **A due batch that the memory limit kills leaves nothing half-written, by R24's 24 kills with the transaction guard.** The count and its limits are in
  §14, 3e. `packages/runtime/src/turn-guard.ts` and [`partial-writes.md`](partial-writes.md) are the guard.
- Criterion 3 is met: it asks for a row that is left due.
