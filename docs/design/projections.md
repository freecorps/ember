# Projections: `defineProjection`

Issue #249, second half. The first is [operator routing](operator-routing.md). **Built: slice B1**, the core (`packages/server/src/projection{,-rules,-state}.ts`), **B2**, the runtime and `emberTest`, **and B3**, `ember deploy`, `ember dev` and `ember index` (contracts.md "Projections"). Costs are *expected* until measured.

A projection keeps one small computed row per tenant where a console can list and sort them, without reading every tenant.

```ts
export const orgSummary = defineProjection("orgSummary", {
  from: ["orders", "accounts"],
  shard: "org",                 // the kind of the source shards
  version: 1,                   // raise it when `map` changes meaning
  debounceMs: 5_000,            // the default; at least 1,000
  value: v.object({ open: v.number(), overdue: v.number() }),
  orderBy: ["overdue"],
  map: (ctx) => ({ open: ctx.db.aggregate(/* … */), overdue: /* … */ }),
});
```

## 1. Decisions

| # | Decision |
|---|---|
| P1 | **One row per source shard goes to buckets**, not to `global:main`. Upserts of every active tenant into one object is the load that #218 removed from the catalog. Read from actions with `ctx.directory.projection(orgSummary).get / getMany / list`; every answer says `complete`, as `ctx.directory.lookup`. |
| P2 | **A named target is the second form, and part of #249** (B4): `to: "global:main"` first. Its rows are an ordinary read-only table, read reactively. This is what the issue's first criterion and its DX contract ask for, for a **bounded** number of rows: `maxRows` is enforced at the target, and a source that is refused shows the error in `inspect`. |
| P3 | `map` reads the shard's state, not a change: one run covers many changes. It is synchronous and read-only, with a query's limits and **no clock**. "Overdue" has to come from a row that changes (`.due()`, #247), or it goes stale with no write to show it. |
| P4 | A read of a table that `from` does not name throws: it would go stale silently. So does a read of `env`, a public var too, and the ESLint rule for clocks and randomness covers `map`, and `fetch()` too, whose request would go out at every run. A `.replicated()` table is refused in `from`: one change to it would make every shard send its row. |
| P5 | What is sent is the whole value with the commit's version, never an increment. A repeated or late call changes nothing. |
| P6 | The window opens at the **first** change and does not move. One that every write pushes back would never end in a shard that writes all the time. |
| P7 | A changed `map` is announced by raising `version`: a digest of the bundled code would change with the minifier. **A deploy refuses a changed `value` shape, `from`, `shard` or `orderBy` without a higher `version`**, since it can see those (`manifest.digest`). |
| P8 | `value` is at most 2 KB. A field in `orderBy` is a string, a number, a boolean or null, and is not optional: a row without it would be missing from the list. |
| P9 | Access is that of `ctx.directory`: any action. A projection holds clear data of every tenant, so the action has to check its caller, and the docs say so. |
| P10 | **A shard whose tables of `from` are all empty has no row, always.** So a tenant whose rows were deleted is in no list, whatever comes after: a late call, `forget` before or after, another build. And a list never shows a tenant with nothing in `from`. |
| P11 | **A shard whose `map` fails is not left out in silence.** The bucket is told, without the error's text, which can hold data. The answers count such shards (`failing`). One with a value of before keeps it, and `complete` stays; while one has none, `complete` is false. Which shards, and their last error, are for `inspect` and the operator. |

**When to use which:** buckets for one row per tenant, always; a named target for a list that a page shows live and whose size the app bounds.

## 2. How it works

1. The first commit that touches a table of `from` writes a **dirty mark** in its own transaction and arms the alarm. Later ones in the window write nothing.
2. When the window ends, the shard runs `map` on committed state and sends the value with `(nonce, was, v, build, version)`. If every table of `from` is empty it does not run `map`, and says "no row".
3. The bucket takes it or says why not. The answer clears the mark, unless a commit came meanwhile: then another window opens.
4. If `map` throws, the mark stays, with the error and a backoff. The shard says "failing" at the first failure when the bucket has no answer of it for this build, or no row: a reader would take that for an empty tenant. When there is a value, it says so from the 7th failure in a row on, at about two minutes, since most failures are over by then. From there on it says it again at each try, once a minute. A bucket that knows writes that only if the shard had a commit since: the higher version is what refuses a value from before it.

A burst of 1,000 writes is one upsert per window (the issue's second criterion).

**Which value is newer.** `v` is the shard's version. A `nonce` names one stretch of the shard's history under one build, and `v` only counts within it. A new build, a rollback, a
restore, a migration that rewrites a table of `from`, and an answer `held` each start another nonce. `was` is the nonce that the shard thinks the bucket holds.

| The bucket holds | It does |
|---|---|
| the call's nonce, a lower `v` | takes the value |
| the call's nonce and `v`, the same value | nothing: a repeat |
| the call's nonce and `v`, "failing", and the call has a value or "no row" | takes it: `map` works again |
| the call's nonce, a higher `v`, or another value at the same `v` | `behind`: the shard lost writes and nobody noticed. It goes on under a new nonce |
| `was` | takes the value |
| anything else | `held`, and which: the shard calls again under a new nonce and names it. A value from before a commit is not sent again: `map` runs once more. A second `held` in a row waits like a failure, also when it is the one of that new run |

"No row" deletes the value and its places in the order, and leaves a mark under the shard's nonce, so that a late call of it is `behind`.

For a shard without a row the bucket holds a nonce of its own, the `inc` of its list of projections. It is another one once the bucket lost its data. So a shard's first call is answered `held`, and
its second one, sent at once, is taken: one request more in a shard's life, for which no late call can bring back a row that was deleted.

**When an answer is complete.** Builds go by the rules of the global indexes, in the same table of the bucket (routing.md §3.7): `ready` is the last build that a walk found every shard done
with. A shard is done with a build once the bucket took its row under it, or "no row", or "failing", so that one tenant cannot keep a build from its end; or when its tables are empty and the bucket has nothing of it: that shard writes one line of state. A row has the highest build that the
bucket had heard of when it took it, so that a shard that was rolled back still counts. An answer is complete when the reader's build is ready, and no row that counts is of another
`version` or of a shard that fails and never had a value. Rows of a build below `ready` belong to shards that are gone, and are swept.

**What complete does not say:** a shard with a mark may have changed since, for a window and a call, or longer while `map` or the bucket fails. `inspect` shows how long.

**`forget`** deletes the value and its places in the order at once, in every projection that the bucket itself knows (the caller's version may not have them all), and leaves a mark with a nonce of its own for an hour, so that a call that was on its way is `held`. A bucket that loses its data in that hour
loses the mark, and holds another nonce of its own by then: the call is `held` all the same.

**A bucket that lost only its last writes** (a storage incident: `ember restore` refuses a bucket) has the rows of then, also of a tenant that was forgotten since, and nothing shows it, as for the global indexes
(routing.md §3.6). After an incident, start a build, which sweeps the rows that no shard sends again, and run `forget` again for the tenants of that time.

| Crash or event | What is left | Result |
|---|---|---|
| before the commit | nothing | nothing changed |
| after the commit, before `map` | mark and alarm | the alarm runs `map` |
| after the target wrote, answer lost | mark | the same or a newer value again |
| `map` throws | mark and the error | writes go on; retried with backoff; the old row stays, counted as `failing`; without one, `complete: false` |
| `map` kills the isolate | an overdue mark | a boot that finds one over 1 s late, or one that failed before, counts the attempt, on disk, before it runs `map`, and backs off; if the bucket has no row, it is told first |
| an import | marks from its batches | **no `map` runs until `importFinish`**, or 15 minutes after the import's last call (meta `projections_import_until`, as the due indexes' hold): a batch writes rows and not the aggregates, so `map` would get a wrong number and no error. The end marks, in its own transaction, every projection that reads an imported table |
| a migration | tables that may be written again | marked in the migration's transaction |
| the clock was ahead at a commit | a mark far in the future | a boot caps it at a minute, or the window if that is longer |
| source restored, also to before it had the projection | a new nonce, marked dirty | calls of the old nonce are `held` |
| writes lost, and nobody noticed | the row is ahead | the next change finds out (`behind`), or the next build |
| bucket lost | rows missing | `complete: false` until the walk asked every shard |
| `version` raised, or a projection added | a new build | the walk marks every shard, idle ones too |
| a version without the projection, then one with it | the state has no build | sent again. A version that `ember deploy` did not put in service is the gap of routing.md §3.7, found by the same rule |
| projection removed | old rows | withdrawn, then swept |
| tenant deleted: its rows | its row, **in clear**, for a window and a call | the shard says "no row"; `forget` deletes it at once |
| tenant deleted: its shard's storage | its row, **in clear** | `forget` deletes it; else the next build finds no shard for it |
| named target restored | rows of idle sources missing | B4 needs a walk or a rebuild of its own |

**Checked by** an exhaustive model of the protocol (`packages/runtime/test/projection-model`, `test:model:projections`: 52 jobs, each explored to the end, and 28 seeded bugs, each found), which calls the functions
of `projection-rules.ts` themselves; and by random histories of the real code on SQLite (`packages/server/test/projection.test.ts`). Not promised, so not in the model: writes that were lost without
anybody noticing, together with a copy of a call from the lost stretch that arrives after the shard sent again. The shard's next change mends the row.

## 3. Why #248's delivery, and not #220's R2 publisher

A comment on the issue asks to reuse the publisher of replicated tables. It solves the opposite shape. It is **one source, many targets**: the source writes an object
once and any number of targets pull it. A projection is **many sources, one target**: `docs/design/replicated-snapshots.md` §10.4 says so already, and names push as its case.

| For 10,000 active tenants, one change each per window | R2 publisher | #248's lanes |
|---|---|---|
| Per change | 2 PUTs, the delta and the head: $9.00 per million at $4.50 per million class A operations | 3 rows in the shard, 1 in the bucket, 2 requests: about $4.30 per million |
| Who puts the rows together | a target that reads **one head per source**: 10,000 GETs per round, $0.0036; at a round every 15 s, about $620 a month, also when nothing changed | nobody: the row arrives |
| 100M tenants, 1 % active | a round over 100M heads costs $36, and one object cannot make it | the 1 % that changed |
| Freshness | up to 33 s by that protocol's own bound | the window and one call |
| Sorted list | after the target built its own table and index | in the bucket |

What a target would save, an answer to each source, costs less than finding out which sources changed. What #248 has already is the hard part: the epochs, the lane, the backoff, build
numbers, the walk over every shard, `complete`, `forget`. The lane of a projection is a simpler one, with one row and one bucket per shard.

The publisher stays the right tool for a projection **to every shard**; that is follow-up F8 of its document.

## 4. Cost

| Operation | Expected |
|---|---|
| commit in a window that is open | 0 rows |
| a window with a change | 3 rows in the shard (mark, alarm, clear), 1 in the bucket, 2 more for each ordered field that changed; 2 requests. The bucket's rows, the mark and the clear are measured in workerd (`packages/runtime/test/projection-rows.test.ts`) |
| the first value of a shard, or one of another build | 3 rows in the bucket, 1 more for each ordered field |
| a shard whose `map` fails | a run a minute with its row of state, and from the 7th on 2 requests with it. In a bucket that knows: 3 rows if the shard had a commit since the last one, else none |
| an idle shard | 0; one row of state in all, at its first start with the projection, and one per build |
| a commit in an open window reads | nothing |
| a start that finds a mark over 1 s late, or one that failed | 1 row more |
| `get` | 1 call |
| `getMany`, 200 tenants | up to 32 calls, one per bucket |
| `list`, a page | up to 32 calls. In each bucket the rows shown, and as many places in the order: 28 rows read for a page of 10 by a field and 17 by name, whatever the projection has (measured with 30,000 rows in the bucket, `projection-rows.test.ts`) |
| `list` for a `version` that is still being built | it passes the rows of the old one to find its own: at worst, while none was sent, 60,008 rows read by a field in a bucket with 30,000, and half of that by name. The bucket admits 200 units of reads a second, and a read takes 1 and one more per 1,000 rows read: 4 such calls a second, 7 by name, and then `DirectoryBusy` |

A shard that changes in every window all month: about $2.20 with 5 s, $0.19 with 60 s. 10,000 of them make 2,000 upserts a second: 63 per bucket with 32 buckets, and
in one object about twice the ≈ 1,000 a second that `catalog.md` takes as its ceiling, which is why P1 is what it is.

## 5. Slices

| Slice | Content | Lines with tests |
|---|---|---|
| **B1** | the core in pure TypeScript: definition, the source's state, the bucket's table, a small exhaustive model | 1,200 |
| **B2** | runtime: alarm, sender, bucket and its admission, reads, singleton guard, `emberTest` | 1,300 |
| **B3** | deploy: build numbers, walk, `forget`, the refusals of P7, lag per source in `inspect` and `ember dev` | 1,000 |
| **B4** | the named target, `to: "global:main"` first, with `maxRows` | 800 |
| **B5** | the counters cron of the issue as a public fixture, docs, a run on Cloudflare whose plan and cost are approved first | 500 |

**For B2 and B3, found in B1's review:**

- `GidxBucket.ready` does not say that work is owed for the rows of a projection that a build left behind: the index bucket arms its alarm after every operation of the CLI (B2, done).
- What `receive` wrote has to be committed also when it refuses the call: it may have made the bucket's own nonce, which the shard names next. So a refusal is an answer, never an exception (B2, done).
- `ProjectionSource.rolledBack` goes on the driver's rollback, of a savepoint too (B2, done).
- **Any change of `version` needs a build of its own, a lower one too** (B3, done). Without one no answer is wrong, but it is not complete until each shard has started with the new version by itself.
- `ember index forget` looks at `known` and `busy`, which have to see projections: an app with projections and without a global index has tenants to forget too (B3, done).
- `inspect` and the operator's side show the names of the failing shards (`failingShards`) and each one's last error (`lag`), and the app's answers show neither (B3, done).

**The refusal of P7**, as built (B3): a `version` number that got a build in an environment stands there for one shape (`manifest.digest`: `value`, `from`, `shard`, `orderBy`), for good. So going back to a lower `version` with its old shape is a new build, and with another one it is refused. The number counts from when the build got its
number, not from when a version went live: after a deploy that failed in between, a changed shape needs a higher `version` although no row was sent.

The dashboard's screen goes to #333. A thread list (`to: "org:…"`) comes after B4: when `to` changes, the row in the old target has to go.
