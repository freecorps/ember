# Projections: `defineProjection`

Issue #249, second half. The first is [operator routing](operator-routing.md). **Nothing of this is built yet.** Costs are *expected* until measured.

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
| P4 | A read of a table that `from` does not name throws: it would go stale silently. |
| P5 | What is sent is the whole value with the commit's version, never an increment. A repeated or late call changes nothing. |
| P6 | The window opens at the **first** change and does not move. One that every write pushes back would never end in a shard that writes all the time. |
| P7 | A changed `map` is announced by raising `version`: a digest of the bundled code would change with the minifier. **A deploy refuses a changed `value` shape or `from` without a higher `version`**, since it can see those. |
| P8 | `value` is at most 2 KB. |
| P9 | Access is that of `ctx.directory`: any action. A projection holds clear data of every tenant, so the action has to check its caller, and the docs say so. |

**When to use which:** buckets for one row per tenant, always; a named target for a list that a page shows live and whose size the app bounds.

## 2. How it works

1. The first commit that touches a table of `from` writes a **dirty mark** in its own transaction and arms the alarm. Later ones in the window write nothing.
2. When the window ends, the shard runs `map` on committed state and sends the value with `(build, epoch, version)`.
3. The target keeps the highest. The answer clears the mark, unless a commit came meanwhile: then another window opens.

A burst of 1,000 writes is one upsert per window (the issue's second criterion).

| Crash or event | What is left | Result |
|---|---|---|
| before the commit | nothing | nothing changed |
| after the commit, before `map` | mark and alarm | the alarm runs `map` |
| after the target wrote, answer lost | mark | the same or a newer value again |
| `map` throws | mark and the error | writes go on; retried with backoff; the old row stays, reported stale |
| `map` kills the isolate | an overdue mark | a boot that finds one counts the attempt before it runs `map`, and backs off |
| source restored | a new epoch, marked dirty | calls of the old epoch are refused |
| bucket lost | rows missing | `complete: false` until the walk asked every shard |
| `version` raised, or a projection added | a new build | the walk marks every shard, idle ones too |
| projection removed | old rows | withdrawn, then swept |
| tenant deleted | its row, **in clear** | `forget` deletes it |
| named target restored | rows of idle sources missing | B4 needs a walk or a rebuild of its own |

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
| a window with a change | 3 rows in the shard (mark, alarm, clear), 1 in the bucket, more for each ordered field that changed; 2 requests |
| an idle shard | 0 |
| `get` | 1 call |
| `getMany`, 200 tenants | up to 32 calls, one per bucket |
| `list`, a page | up to 32 calls |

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

The dashboard's screen goes to #333. A thread list (`to: "org:…"`) comes after B4: when `to` changes, the row in the old target has to go.
