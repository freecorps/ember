# Projections: `defineProjection`

Issue #249, second half. The first is [operator routing](operator-routing.md). **Built: slice B1**, the core (`packages/server/src/projection{,-rules,-state}.ts`), **B2**, the runtime and `emberTest`, **B3**, `ember deploy`, `ember dev` and `ember index` (contracts.md "Projections"), **and B4**, the named target of §2.1 (`packages/server/src/projection-{hop,feed,target}.ts`, `packages/runtime/src/projection-puller.ts`; its types in `packages/cli/src/codegen/index.ts`, its status in `ember index status`). Of **B5**, the counters cron as a fixture (`packages/testing/test/counters-cron.test.ts`) the migration guide and the run on Cloudflare ([R28](../spikes/remote/proj-shipped-r28.md)). §6 has the issue's criteria one by one. Costs are *expected* until measured.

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
| P2 | **A named target is the second form, and part of #249** (B4, §2.1): `to: "global:main"` first. Its rows are an ordinary read-only table, read reactively. This is what the issue's first criterion and its DX contract ask for, for a **bounded** number of rows: `maxRows` is enforced at the target. **A row that is refused shows in the status of the table (`projectionTargets` in `global:main`'s `inspect`, `ember index status`) and in a log line of `global:main`**, not in the source's `inspect`, nor in the `complete` of `ctx.directory.projection`: the source sends to its bucket, which has the row. |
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
| named target restored, or one of the calls to it lost | see §2.1 | it asks the buckets again |

**Checked by** an exhaustive model of the protocol (`packages/runtime/test/projection-model`, `test:model:projections`: each job explored to the end, and each seeded bug found), which calls the functions
of `projection-rules.ts` themselves; and by random histories of the real code on SQLite (`packages/server/test/projection.test.ts`). Not promised, so not in the model: writes that were lost without
anybody noticing, together with a copy of a call from the lost stretch that arrives after the shard sent again. The shard's next change mends the row.

### 2.1 The named target

```ts
export const orgSummary = defineProjection("orgSummary", { /* as above */ to: "global:main", maxRows: 5_000 });

export const board = query({
  shard: "global",
  handler: (ctx) => ctx.db.query("projection:orgSummary").withIndex("by_overdue").order("desc").take(50),
});
```

The buckets have the rows as without `to`, and `ctx.directory.projection` reads them as before. In addition `global:main` keeps a table `projection:<name>` with a row per source shard: `shard`, the fields of `value`, an index `by_shard`, and one `by_<field>` per field of `orderBy`.
A query there is reactive like any other. A write throws `ReadOnlyTable`, and **a read in any other shard throws `WrongShard`**: it would find an empty table, which looks like "no tenant". The dashboard's data browser lists the table in `global:main` alone, and cannot edit it.

| # | Decision |
|---|---|
| T1 | **`global:main` gets its rows from the buckets**, not from each shard. 10,000 shards with a change in one window are at most 32 calls a second to it, one per bucket. |
| T2 | **It pulls.** A bucket only says "I have news"; `global:main` then asks for the rows. An answer counts for the one request that a live `global:main` waits for. So a batch from before a restore, an erase or another `version` has nowhere to arrive. |
| T3 | **The table does not say `complete`.** While a build runs it lacks rows, and a page over it cannot tell. Two others speak of it, each of its own part: `ctx.directory.projection` says whether the **buckets** have every shard's row, and the status of the table (`ember index status`) whether **it** has what the buckets gave it: `complete` there is false while a bucket is not read to its end or cannot be read, while rows are left out for want of room, and while there is one that the table cannot take. The JSDoc of `to` and the generated type of the table say so. |
| T4 | `maxRows` is required with `to`, and at most 10,000. **A row over it is refused, and no row that is there gives way.** |
| T5 | `to` and `maxRows` need no higher `version`, and no build: the buckets have the rows already. |

**The feed.** The bucket writes an entry (projection, shard) in the transaction of whatever changes what a reader would see of that shard: a value taken, "no row", `map` failing without a value, `forget`, and the sweep of a build. A repeat writes none.
**SQLite triggers on the bucket's rows write it, and nothing else does.** A bucket can run the version before this one for a while (a gradual deploy that is taken back, a rollback): that code takes values and forgets tenants, and knows no feed. A feed that the code writes would then lack them, with a token that still matches. The triggers are in the bucket's file, so that version leaves its entries too; it gives no notice, and the
first start of this version finds that one is owed. That start can come late: the earlier version left no alarm for it, so the entries wait until something calls that bucket (a shard, a lookup, an operator), or until `global:main` asks that bucket: at its first late start with a version that was not the last to check them all it asks them all, else those whose turn it is (below). A removed projection, or a finished build that is taken back, gives the feed another token in the same way: everything is compared. An entry has no value: the answer reads the row as
it is then. So what `global:main` gets is always the bucket's state at the time of the answer, and one that is asked twice does no harm.

**The token.** Each answer that shows anything has a random one: a row, or that a shard has none. `global:main` stores it in the transaction that applies the answer, and names it in its next request. That request is the receipt:

| The token named is | The bucket |
|---|---|
| that of its last answer | deletes the entries of that answer, and goes on after them |
| that of the answer before | the last answer did not arrive, or was not applied: it answers again from there |
| any other, or none | **starts over**: a new token, an empty feed, and `global:main` compares everything (below) |

A counter would not do. A bucket that was set back, or lost its data, can reach the same number again with other changes; a token that it does not know shows it at once.
The model found that the pages of steps 1 and 2, and the question about one shard (below), need a token of their own too: under the token of before, a bucket that was set back between two of them would go on as if nothing had happened, and what the page showed would stay in the table.

**Starting over.** Under the new token, `global:main`

1. **checks**: it names the shards that its own table has from this bucket, 100 at a time, and gets their rows as they are. What the bucket does not have is deleted;
2. **fills**: it reads the bucket's rows by name, 100 at a time, and adds those it lacks, as long as there is room;
3. follows the feed, which has every change since the token.

It is at step 1 with a table of its own to check only after a bucket lost its data or its feed grew too long (10,000 entries). In every other case the table is empty, and the first step is nothing.

**Each answer is one page**: at most 100 rows, so about 200 KB, and it is applied in one commit of its own. Between two of them `global:main` does its other work.

**Who asks, and when.**

- A bucket sends its notice 1 s after the first change, so **at most one call a second per bucket, and none when nothing changed**. It is owed on disk, by the feed itself: until `global:main` has named the token of the last entry the bucket repeats it, after 1, 2, 4 … 60 s. Only that receipt makes the next one soon again: questions whose answers `global:main` cannot apply do not. A crash on either side only delays.
- `global:main` asks by itself where it has no token, or has not finished steps 1 and 2: at its first start with the projection, and after a restore. An alarm stands behind it.
- **Buckets that it read to the end (#711).** When it starts and its last check is over 5 minutes old, it also asks two of them whether there is more, in turn; all of them when it runs another version than the one that checked them all last, as after a deploy. An eviction loses nothing without that, since token and notice are both on disk. It is for a bucket that lost its data, or that owes and does not know it, and gets no call.
  - A check counts once each of its buckets has answered, or has failed, which its lane then says. One that was cut short is made again. Whose turn it is, when the last check ended, and the deploy (its version id) whose check of all buckets ended last are on disk, one row written per check. So the turn goes on over restarts and another number of buckets. The buckets of the check are asked before those that failed earlier, and of its own those that failed come last.
  - A bucket whose last question failed is asked at every start, and holds back neither the turn nor the check of all.
  - A deploy within the 5 minutes gets its check at the next late start. A version that comes back gets one only if another made its check of them all meanwhile. Without a version id (`ember dev`) there is one check of all, and then the turns.
  - **Without a deploy such a bucket waits for up to N/2 late starts** (16 with 32 buckets). That counts starts, not time: a `global:main` that seldom starts, or that never sleeps, may take long. By hand: `ember index status` calls every bucket, and one that owes gives its notice then. One that lost its data gets its rows with the next change of each shard, or with `ember deploy --rebuild-index <projection>`.
- A bucket that is empty learns from a shard's next call that the projection has a target (the call says so), and gives notice.
- A `global:main` whose code has no such projection (a rollback, a deploy that is still going on) answers the notice with "not followed", and the bucket drops its feed, unless somebody has asked since the notice went out: the next `global:main` may have started before that answer arrives. The next one with the code has no token, and asks.

**Which `version` a row is of (condition: the table never shows another's).** Three things hold it:

- **The table is emptied by the migration.** The table's manifest has the projection's `version` and its digest. A start with another one, higher or lower, drops the rows in the migration's transaction, before anything reads. So does a table that an earlier code left behind. A code without the projection drops the table. **The same transaction deletes the tokens of that table**, also when it was empty: a table that is new and a token that is not would say that nothing is missing.
- **The token is bound to the code.** The migration above deletes it with the rows of another version, and `global:main` stores it together with the bucket layout and its own epoch: a token under others is none. The transaction that applies an answer checks that token and epoch are still those it was asked under.
- **The bucket gives only rows of the `version` asked for**, of builds that count, as for `ctx.directory`.

An older runtime that knows no named target (before this slice) keeps the table without reading it, and the migration of the next one empties it.

**Erased tenants (condition: no way brings a name back).** `ember index forget` deletes in the bucket first. If a projection has a target, it then has `global:main` ask that bucket, in a request that starts after the deletion, for the row of that one shard; and only then reports the shard as forgotten. This also covers a bucket that
lost its data and does not know that it is followed. After that:

| What could bring the name back | Why it does not |
|---|---|
| an answer from before the deletion | requests to one bucket go one after another, so it was applied before the one that deleted the row, or never |
| a late call of the shard | the bucket's mark refuses it (`forget`, §2) |
| `global:main` restored to before | **the restore's last transaction empties the table and drops every token.** The rows come from the buckets, where there is none. Before that, every start in the isolate that scheduled the restore empties it too, before a query can read it. What this leaves open is below the table |
| a bucket that lost its data, or was set back | another token: step 1 deletes what the bucket does not have. For a bucket that was set back to before the deletion, and so has the name itself, §2 says what to do |
| an export of `global:main` | `ember export` leaves the table out, and says so. An import refuses it, whatever the zip has |

**After a restore of `global:main` the promise begins when `ember restore` returns.** The storage goes back as a whole, so nothing in it can say that it did: only the isolate that scheduled the restore remembers it, until the restore is finished. When the
object starts again in another isolate (a deploy, an eviction, a move to another machine), the table is as it was at the bookmark until the restore's last transaction, and a query can read an erased tenant's row, as in every other table of a restored shard. If the command dies, `System` finishes the
restore, with its first try 10 seconds after it began. So whoever restores `global:main` with an erasure in mind waits for the command to return, and does not show the table before.

**A row that the table cannot take** is no reason to refuse an answer: a bucket has the rows of many tenants. Each row is written in a savepoint of its own, and an error that it makes is about that row: the shard is noted as `invalid`, by name, its old row goes, and the rest is applied. The name goes with the next row that is taken, and with a `forget`, by the same answer that deletes a row. Such a row uses none of `maxRows`.
A value travels as the JSON text that the bucket has, so there is none that an argument could not carry (a bigint, bytes, `-0`). A `v.file()` in `value` is refused with `to`: a file belongs to its shard. What is left is a `value` that changed under the same `version`, in development.
The limits of a transaction (`TooManyBytesWritten` and the others that count the whole call) are about no row: nothing of that answer is applied, and no shard is `invalid` for it.
A bucket that cannot be asked, or whose answer cannot be applied, is noted with the error (`failing`), until one is applied. It is asked again with a backoff. **An answer that is over the app's limits stays `failing`, with the limit's name, until the app changes them**: the applier runs with those of `defineApp({ limits })`, and an answer has up to 100 rows. The defaults have room for that: a value has at most 2 KiB. An app that lowered `bytesWritten`, `rowsWritten` or another raises it again, or makes `value` smaller; the table goes on from where it was at the next deploy.

**The limit.** The count is taken in the transaction that applies an answer, over the whole table, whichever bucket it is from: first deletions, then the rows that are there already, then new ones while there is room. The others are left out, the rest of the page is applied, and `global:main` notes for that bucket and projection that it is short. It keeps no name:
that would be one more place to erase. It logs up to 5 of them. Once there is room it fills again from the buckets that are short, at most once a minute. A lower `maxRows` deletes nothing.

**The number of buckets** never changes in an environment (`catalog.md`, "N is sticky"), so no bucket loses a shard to another. The layout is in the key above all the same: under another one every token is void, step 1 asks each bucket only for its own, and a row of a shard belongs to the bucket that its name gives.

**The singleton guard (PLAN D16).** The notice is the one call to `global:main`, an entry of its own in the guard's list: none in steady state; N tenants of one bucket that change within a second are one. What `global:main` asks goes to the buckets.

| Crash or event | What is left | Result |
|---|---|---|
| the bucket stops after a change, before the notice | the entry and the alarm, from one transaction | the alarm gives it |
| the notice, or its answer, is lost | the entry | the notice again, after 1 s, then more slowly |
| `global:main` stops before it asks, or before it applied the answer | its old token | the notice comes again; the bucket answers from that token |
| `global:main` stops after it applied an answer | the new token, with the rows | the next request is the receipt |
| `global:main` stops during steps 1 and 2 | the step and its place, with the rows | its alarm goes on there |
| `global:main` restored | an empty table, no token | it asks every bucket by itself |
| the bucket lost its data | an unknown token | step 1 leaves what the bucket has. The rest comes with the next build, as for `ctx.directory` |
| the bucket was set back | a token it does not know | as above |
| the bucket runs the version before the feed, and then this one | the entries of the triggers | the next start gives notice. Until then the table is as old as the last answer |
| the tables of what it knows of the buckets cannot be read | what is there | the rest of the alarm's work goes on, and it tries again after 1, 2, 4 … 60 s. A missing one is made again, and every bucket read anew |
| the feed grew too long: `global:main` was away | a new token | starts over |

**The model** has this hop as a part of its own (`packages/runtime/test/projection-model/hop.ts`, over the functions of `packages/server/src/projection-hop.ts`): a bucket with its feed, `global:main` with its rows and its token, a request and its answer on their way, with a crash of either side at each point, a restore and its last transaction, a bucket set back or emptied, one that runs the version before the feed for a while, "not followed" that arrives late, a row that the table cannot take, `forget`, another `version` in both directions, a full table, the turns of the late starts with two buckets, of which one or both are emptied or set back, and a lane whose last question failed, which counts for the turn and is asked at every start. At rest the table has what the bucket gives a reader,
up to `maxRows`; no state has a row of another `version`; and no name comes back after its `forget` was reported.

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

A named target adds (the bucket's rows are measured, `projection-rows.test.ts`; the rest is *expected*):

| Operation | Expected |
|---|---|
| a changed row | 2 rows in the bucket (the entry and its deletion), and in `global:main` the row with its indexes and the change log |
| a second with changes in a bucket | 3 requests, whatever the number of rows up to 100: the notice, the question, the receipt. In the bucket 4 rows (the time of the notice, the notice, the token, the receipt) and its alarm; in `global:main` one for the token. A question that finds nothing writes none |
| nothing changed | none. A start of `global:main` reads a row per bucket. When its last check is over 5 minutes old it makes 2 calls and writes 1 row for each projection with a named target, whatever the number of buckets, also when only a reader woke it; the first such start after a deploy makes a call per bucket and projection (`projection-puller.test.ts`). Before #711 every late start asked them all: 32 calls, seen in R28 |
| the first fill, or one after a restore | a request per 100 rows, at least two per bucket |

A shard that changes in every window all month: about $2.20 with 5 s, $0.19 with 60 s. 10,000 of them make 2,000 upserts a second: 63 per bucket with 32 buckets, and
in one object about twice the ≈ 1,000 a second that `catalog.md` takes as its ceiling, which is why P1 is what it is.

## 5. Slices

| Slice | Content | Lines with tests |
|---|---|---|
| **B1** | the core in pure TypeScript: definition, the source's state, the bucket's table, a small exhaustive model | 1,200 |
| **B2** | runtime: alarm, sender, bucket and its admission, reads, singleton guard, `emberTest` | 1,300 |
| **B3** | deploy: build numbers, walk, `forget`, the refusals of P7, lag per source in `inspect` and `ember dev` | 1,000 |
| **B4** | the named target (§2.1): B4a the hop in the server core, the runtime and `emberTest`, with its model; B4b codegen, the CLI's status and docs | 900, then 400 |
| **B5** | the counters cron of the issue as a public fixture, docs, a run on Cloudflare whose plan and cost are approved first | 500 |

**For B2 and B3, found in B1's review:**

- `GidxBucket.ready` does not say that work is owed for the rows of a projection that a build left behind: the index bucket arms its alarm after every operation of the CLI (B2, done).
- What `receive` wrote has to be committed also when it refuses the call: it may have made the bucket's own nonce, which the shard names next. So a refusal is an answer, never an exception (B2, done).
- `ProjectionSource.rolledBack` goes on the driver's rollback, of a savepoint too (B2, done).
- **Any change of `version` needs a build of its own, a lower one too** (B3, done). Without one no answer is wrong, but it is not complete until each shard has started with the new version by itself.
- `ember index forget` looks at `known` and `busy`, which have to see projections: an app with projections and without a global index has tenants to forget too (B3, done).
- `inspect` and the operator's side show the names of the failing shards (`standing`) and each one's last error (`lag`), and the app's answers show neither (B3, done).

**The refusal of P7**, as built (B3): a `version` number that got a build in an environment stands there for one shape (`manifest.digest`: `value`, `from`, `shard`, `orderBy`), for good. So going back to a lower `version` with its old shape is a new build, and with another one it is refused. The number counts from when the build got its
number, not from when a version went live: after a deploy that failed in between, a changed shape needs a higher `version` although no row was sent.

The dashboard's screen goes to #333. A thread list (`to: "org:…"`) comes after B4: when `to` changes, the row in the old target has to go.

## 6. Acceptance criteria of the issue

| Criterion | Shown by |
|---|---|
| A row in `global:main` reflects a source change within the debounce window plus delivery | R28, question 1: 20 of 20 within 6.9 s of the request, 5 s of it the window. `packages/runtime/test/projection-target.test.ts`; in the index bucket `projections.test.ts`, "a row is there one window later…" |
| …and converges after a source crash or a resync | `packages/runtime/test/projections.test.ts`: "the turn after a killed one runs no `map` and leaves an alarm…", "a restore sends the row again", "a request without an answer, and one that is shed, are tried again", "a build from its announcement to `ready`…". The model in `packages/runtime/test/projection-model/` puts crashes, late and repeated calls and restores in every order it reaches. R28, question 3: `global:main` restored on Cloudflare, whole again 0.6 s after the command |
| A burst of 1,000 writes in one source shard makes at most one upsert per window | `packages/runtime/test/projections.test.ts`, in workerd: "1,000 commits in one shard: at most one run and one request for each window". `packages/server/test/projection.test.ts`, "a burst of writes is one mark, one run and one call…": a commit in an open window reads and writes nothing for the projection |
| A non-operator who passes an explicit `org:<key>` gets `WrongShard`; an operator succeeds, and `ctx.auth.operator` is set | `packages/runtime/test/operator.test.ts`: "anyone else is refused the same way whether or not there is a tenant…", "an operator queries, writes and runs actions; the function sees who they are…" |
| The counters cron can be written as one projection, checked with a public fixture of the same shape | `packages/testing/test/counters-cron.test.ts`: the cron and one `defineProjection` side by side, with the same rows after random histories |

**What R28 did not pass.** Neither is one of the criteria. Its rule for an idle app fails: the driver's own look woke `global:main`, which then asked every bucket (§4, "nothing changed").
And it does not show that a table is whole within 30 s of a load's end; it was by 34 s (#712).
