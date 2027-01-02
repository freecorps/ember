# The simulation and its checker (#234)

**Current coverage.** Each seed runs a single-range application history and a separate four-range routing check
in `bench/simulation`. Each protocol of epic #252 adds its part when it lands (§6). #234 stays open through
the cross-range work and preview gate.

## 1. The decision

**Run Ember on a simulated platform.** What runs is the shipped code: `Shard`, the Worker of `createEmberWorker`, `EmberClient`. What is
simulated is Cloudflare below them and the network between them. A model of a protocol (`packages/*/test/*-model`) proves the protocol
and says nothing of the code. The simulation is the other half: it proves nothing for all orders, and it runs the code itself.

**Judge from outside.** The checker (§4) reads only what clients called and what they were answered or shown. It knows no version, no change
log and no range. So the same checker holds one object, four ranges and a split under load to the same rule.

**A seed is a run.** Time, randomness, timers, ids, the network and the storage's flushes come from the seed. The same seed gives the same
events on the same commit, so a failure in CI is run again on a laptop with its trace.

## 2. How it runs

| File of `src/` | What it is |
|---|---|
| `world.ts` | One queue of events in virtual time. After each event all microtasks run. The replay digest covers events, virtual times, frame payloads, inspection results, history and verdict |
| `isolate.ts` | One evaluation of a built file, as a function whose parameters are named `Date`, `Math`, `setTimeout`, `crypto`, ... Nothing of the process is replaced. An object that restarts, or a client's app, gets a new one: no memory survives |
| `storage.ts` | DO SQLite over `node:sqlite`: what was not flushed is one open transaction, which a crash rolls back |
| `platform.ts` | Objects (input order, output gate, alarms with retries, hibernating sockets, eviction, crash), sockets, RPC, Workers |
| `device.ts` | A client's device: its app starts and is killed, its storage stays, its network comes and goes |
| `app.ts` | The app under test: transactions of small steps over lists and registers |
| `scenario.ts` | One seed: who does what, what breaks, then calm, then the last read and the check |
| `checker.ts` | §4 |
| `ranges.ts` | Linear token lookup and per-object receipts for a cold call, five warm calls and a stale route (§6) |
| `range-creation.ts` | First directory, bucket enrollment and owner turns, old-name probe and claim decision with synthetic records, loss before flush and verification from SQLite (§6) |
| `range-history.ts` | Guarded seal, restart receipts, resident results, ring and generation tables, lost marker and changed source (§6) |
| `range-client.ts` | Bundled HTTP client, rollback, application errors and lost answers on the four-range Worker (§6) |
| `range-reconnect.ts` | Lost socket answer, restored client queue, unavailable history and delivery through a test proxy (§6) |
| `range-storage.ts` | Root and group writes on separate disks, including loss, reattachment and reopen (§6) |
| `range-arguments.ts` | The declared id arguments used by the four-range routing probe (§6) |
| `range-sql.ts` | SQL refusal in a mutation, a result getter or a batch with a conditional branch (§6) |
| `build.ts`, `faults.ts` | The bundles from the sources, with a planted bug when one is asked for (§5) |
| `run.ts`, `fault-search.ts` | Seed batches and parallel searches for the earliest witness per fault |

```
cd bench/simulation
bun run sim --seeds 10000 [--from N]   # a range of seeds
bun run sim --seed 42                  # one, with its trace
bun run sim --faults                   # each planted bug has to be found
```

Each seeded routing control compiles a separate runtime variant. To bound
the memory used by compiled code, Vitest runs the fixed, RPC and storage
control files one at a time in separate processes. Each file shares a
clean build. [The helper](../../bench/simulation/test/routing-controls.ts)
requires the expected symptom, an identical replay and a clean run on
the same seed. This restriction on test files does not change the seed
runner or its worker count.

**A run** draws its own kind first: few clients or several, a quick network or a slow one, a change log of 1, 2, 5 or 256 versions, which
faults happen at all. With every fault in every run, nothing would get far enough to meet the rare ones. Then the clients act and the
faults happen, for 0.2 to 60 virtual seconds. Once they stop, mutations have 15 virtual minutes to answer. Every call
that reached device storage still needs an answer after a restart, even if its row is gone. The only exception is an app
killed before storing its call. Only an intentionally failing transaction may receive a definite rejection.

Within 30 virtual minutes of the last fault the jobs must have run and subscriptions must agree with a fresh read.
After first convergence the simulation checks again, keeping that first read in the history. It allows ten virtual
seconds for buffered requests, or six minutes when a schedule committed, to catch late duplicate jobs. Effects
after that observation window are outside this check.

**The faults:** an object crashes (idle, or with writes that are not durable), a flush fails, an object is evicted, starts slowly or has a clock
of its own; an alarm is late, or comes again after its turn was lost; a socket breaks and each side learns of it at a time of its own, and
frames sent before may still arrive later; a request or its answer is lost; an app is killed with mutations pending and starts
again; a device is offline; a Worker starts anew. Eviction preserves socket attachments. A crash removes every
attachment, even if the network already broke and the object has yet to hear of it. A queued frame or close
for the old socket cannot enter the next instance. A crash before delivery leaves the original alarm due. If a turn
is lost and no replacement alarm is durable, the platform retries it up to six times. Restarts during
backoff keep the pending retry's deadline and attempt number (seeds 8182656 and 10163354).

## 3. What is modelled, and what is not

It is only as good as its idea of Cloudflare. These are the places where it is wrong on purpose:

- **Kinder to nobody.** While an object awaits `storage.sync()`, other events may run in it. On the platform fewer may. A bug found only
  there needs a look at whether the platform allows it.
- **One object per isolate.** On Cloudflare several may share one, and with it module state.
- **A turn does not stop half-way.** Kills by the CPU or memory limit inside a turn are `test/cut-turns.ts`'s
  ([partial-writes.md](partial-writes.md)).
- **Refused by name** when the code asks for it: point-in-time recovery, the KV storage API, `deleteAll`, compressed frames, and WebCrypto
  but digests and HMAC. Bookmarks come with #226's coordinated restore.
- **Not bound:** R2, D1, Queues, `Auth`, `System`. The client is signed out, and has no offline engine and no second tab.
- In one tenth of scenarios the harness replays mutation requests on arrival, before the group drains. This stresses
  same-batch dedup independently of real client reconnects. It does not model duplicated WebSocket transport frames.
- SQLite is Node's, not workerd's.

## 4. The checker

Every value is written once. A list then tells who appended to it and in what order, and a write to a register answers with what it
overwrote. That gives the dependencies between transactions without a search (as Elle does; Adya's ww, wr and rw edges). An operation that
ended before another began is before it. A cycle in that graph is a history that no serial order explains: **not strictly
serializable**.

Beside the cycle, it refuses: a value twice (a mutation ran twice), a value of a mutation that failed or that nobody wrote, a part of
what one mutation wrote, two orders of one list, an answered write that is gone, a job that never ran though its mutation was answered.

**An unknown outcome** may mean the mutation ran or did not. The test app writes a receipt with each transaction, including a
scheduled one, in the same commit. Scheduling a job writes its own receipt. Even with an unknown response the
schedule then requires exactly one execution. A fresh client reads the keys and both kinds of receipts in one query. A duplicate receipt is a double
execution even for a register overwritten afterwards. A missing receipt rules out a committed transaction. A receipt recovers
the steps' results when the answer was lost and must agree with any answer. Its order in the table is ignored. Failed
inspections are retried within the virtual settling period. A read that races a pending job is an ordinary read in the
history (seed 44). A later subscription value cannot turn that earlier snapshot into a lost write.

**A subscription's value** is a read transaction. It may be old, so nothing that ended before it was shown has to be in it. It never goes back,
and it shows nothing of an operation that began after it was shown.

**Limits.** A later publish may cover a missed update before any observer notices. Successful transactions write a receipt,
so this mix does not exercise successful write-free mutations. It does not yet test cancellations, early execution
relative to the requested delay or rollback of a failed scheduling mutation.

## 5. Planted bugs

A simulation that finds nothing says nothing until it has been seen to find something. Each fault in `faults.ts` changes
one behavior in the shipped code, simulated platform or test proxy. A source replacement must match exactly once.
CI requires each fault to be found within 10,000 seeds. Each witness must reproduce with its expected symptom and pass without the fault.

The parent assigns one batch of up to 50 seeds per fault before assigning second batches.
This avoids starting every worker on one fault that the first seed already exposes.
Each search advances from the requested starting seed in contiguous batches. A hit stops
new assignments for that search. Wait for all outstanding batches because an earlier
seed may still be running. Report the lowest failing seed for each request in input order.

Once all searches finish, a separate pool rebuilds both the clean control and
the faulty replay for each witness. The control must pass. The replay must
reproduce the exact violation and match the fault's expected symptom. The
parent reports results in request order only after confirmation.

Compiled variants can outlive their last use. Keeping all replays in one process
[exhausted the parent heap](https://github.com/freecorps/ember/actions/runs/53312960070/job/165105315362).
The parent now holds the search results without compiling any variants.
A fault worker handles at most eight search batches or eight confirmations.
It must exit successfully before its replacement starts. Ordinary seed runs
reuse one bundle per worker throughout. A missing witness, worker failure
or unconfirmed result fails the run.
[Local comparison](../PERFORMANCE.md#simulation-fault-search-234-local).

| Fault | What is broken |
|---|---|
| `ignore-legacy` | Ignore existing SQLite state on the old physical shard (seed 0) |
| `early-permit` | Admit a pending kind before activation (seed 0) |
| `repin` | Let a delayed activation adopt the replacement storage UUID (seed 0) |
| `reopen-root` | Reopen a closed bucket on an answer from a different root (seed 0) |
| `ordinary-report` | Let a newer ordinary report update a split name (seed 0) |
| `ordinary-batch` | Inspect only the first name in an import (seed 0) |
| `ordinary-marker` | Omit the ordinary identity markers (seed 0) |
| `range-drop-resident` | Omit a resident answer from the seal (seed 0) |
| `range-skip-previous` | Seal a duplicate from the older generation (seed 0) |
| `range-replace-sealer` | Seal with an inventory from another boot (seed 0) |
| `range-self-confirm` | Allow the sealing UUID to serve a stopped read (seed 0) |
| `range-trust-restart` | Accept another activation's receipt (seed 0) |
| `range-warm-source` | Serve before the boot refusal (seed 0) |
| `range-no-freeze` | Accept a lookup after losing the marker (seed 0) |
| `range-foreign-source` | Accept a reply from another physical object (seed 0) |
| `range-skip-ring` | Miss an unspilled socket result (seed 0) |
| `range-skip-flagged` | Skip a flagged socket failure still in the ring (seed 0) |
| `range-rewrite-sealed` | Flush a metadata rewrite on the sealed source before reconnect (seed 0) |
| `range-premature-answer` | The test proxy sends a terminal error when history is unavailable (seed 0) |
| `range-wrong-answer` | The test proxy substitutes a different value for the original mid (seed 0) |
| `range-route-invalid` | Forward invalid arguments on a frozen miss (seed 0) |
| `range-run-invalid` | Permit placement of invalid arguments on a frozen miss at the owner (seed 0) |
| `range-rejection-home` | Omit the encoded mid when locating a rejection (seed 0) |
| `range-forward-foreign` | Forward a miss from another activation (seed 0) |
| `range-accept-foreign` | Trust that miss at the owner (seed 0) |
| `range-fixed-disk` | Skip the stored installation check before replay (seed 0) |
| `range-fixed-owner` | Dispatch despite a different installed owner (seed 0) |
| `range-fixed-header` | Read through an unrelated directory stamp (seed 0) |
| `range-fixed-directory` | Accept a different owner on an unrelated interval (seed 0) |
| `range-fixed-read` | Skip the durable installation check on a warm query (seed 0) |
| `range-fixed-omission` | Omit the second tenant from the private deployment inventory (seed 0) |
| `range-fixed-duplicate-read` | Repeat an owner query without charging the Worker counter (seed 0) |
| `range-fixed-generation` | Force generation one on fresh HTTP calls to every fixed tenant (seed 0) |
| `range-fixed-cuts` | Omit owner numbers from the fixed map stamp (seed 0) |
| `range-inspection-owner` | Accept a check from another owner of the same fixed map (seed 0) |
| `range-inspection-epoch` | Accept an installation whose fixed stamp matches but an epoch differs (seed 0) |
| `range-fixed-preflight-directory` | Check the candidate version but ignore the directory's interval epochs (seed 0) |
| `range-fixed-preflight-owner` | Pass a candidate whose route the fixed owner refused (seed 0) |
| `range-boot-name` | Boot an owner with the directory's name (seed 0) |
| `range-boot-guard` | Ignore a saved open transaction on restart (seed 0) |
| `range-refresh-join` | Let a later refusal join an already dispatched refresh (seed 0) |
| `range-refresh-late` | Retry on the delayed map after a newer one arrived (seed 0) |
| `range-refresh-revive` | Resurrect an invalidated map when the newer read fails (seed 0) |
| `range-metrics-join` | Count a pending caller as a resident hit (seed 0) |
| `range-metrics-refresh` | Credit a stale route as a hit (seed 0) |
| `range-metrics-owner` | Omit attempted mutation RPCs from the Worker snapshot (seed 0) |
| `range-client-rollback` | Restore the older client's unknown outcome for a rolled back nonlocal patch (seed 0) |
| `range-client-loss` | Classify a lost response after commit as rejected (seed 0) |
| `range-client-origin` | Drop the listed origin on the unsupported batch response (seed 0) |
| `range-client-batch` | Forget a batch refusal and probe again on the second pair of SDK reads (seed 0) |
| `range-http-rekey` | Change the invocation id during a stale HTTP mutation retry (seed 0) |
| `range-http-reuse` | Reuse an invocation id across independent POSTs (seed 0) |
| `range-http-lost` | Treat loss after commit as permission to refresh and resend (seed 0) |
| `range-http-refusal` | Hide the guard's typed refusal on HTTP (seed 0) |
| `range-rpc-refusal` | Keep only the message of a nonlocal mutation refusal (seed 0) |
| `range-http-retry` | Refresh on an application error named WrongRange (seed 0) |
| `range-http-payload` | Lose the tagged int64 payload of the query error (seed 0) |
| `range-http-owner` | Change an owner policy refusal into a credential refusal (seed 0) |
| `range-http-scalar` | Coerce a non-scalar argument on a named HTTP query (seed 0) |
| `range-http-tenant` | Drop the explicit logical name on a POST that conflicts with the verified claim (seed 0) |
| `range-http-envelope` | Accept a caller-supplied generation in the query envelope (seed 0) |
| `range-query-claim` | Derive a query tenant from the credential text instead of its verified claim (seed 0) |
| `range-query-override` | Silently replace a conflicting explicit tenant with the derived one (seed 0) |
| `range-worker-fill` | Start another directory read during a cold fill (seed 0) |
| `range-worker-duplicate` | Accept a duplicate name in the Worker installation (seed 0) |
| `range-worker-tenant` | Use the first tenant's publication for every directory (seed 0) |
| `range-preflight-directory` | Skip the candidate directory publication check (seed 0) |
| `range-preflight-placement` | Ignore a change in the candidate mutation shapes (seed 0) |
| `range-preflight-history` | Accept a missing outcome generation before rollout (seed 0) |
| `range-placement-stage` | Acknowledge a staged owner under changed placement rules (seed 0) |
| `range-placement-peer` | Replay across different Worker and owner definitions (seed 0) |
| `range-placement-disk` | Replay with matching peers that disagree with storage (seed 0) |
| `range-child-home` | Hash a child as a root on the first owner (seed 0) |
| `range-child-query` | Read a child with its forward missing (seed 0) |
| `range-child-write` | Edit a child with its forward missing (seed 0) |
| `range-rpc-sensitive` | Replay a sensitive mutation after revocation (seed 0) |
| `range-app-refusal` | Replay a retained mutation after the app refused its logical tenant (seed 0) |
| `range-app-expiry` | Replay when the credential expired during the app check (seed 0) |
| `range-rpc-admission` | Ignore the logical policy refusal on replay (seed 0) |
| `range-rpc-late-expiry` | Replay after the credential expires during owner admission (seed 0) |
| `range-rpc-version` | Replay on an owner running different code (seed 0) |
| `range-rpc-expiry` | Accept a retry at the instant its credential expires on the owner (seed 0) |
| `range-rpc-map` | Load the directory for a different publication (seed 0) |
| `range-empty-issuer` | Give an empty issuer the result for an absent issuer (seed 0) |
| `range-issuer-boundary` | Treat a pipe in a bare subject as the issuer boundary (seed 16) |
| `range-mutation-copy` | Replay the first result on a replacement owner (seed 0) |
| `range-mutation-claims` | Accept different claims for one delivery under the same subject (seed 0) |
| `range-mutation-publication` | Replay the first result for a different creation (seed 0) |
| `range-directory-copy` | Load the first map for a different copy (seed 0) |
| `range-query-publication` | Receive a query for a different publication (seed 0) |
| `range-owner-copy` | Read a replacement at the same name and epoch (seed 0) |
| `range-query-late` | Read a changed query time after waiting for the map (seed 0) |
| `range-query-token` | Accept the wrong query token on the same owner (seed 0) |
| `range-query-identity` | Execute under a different verified identity (seed 0) |
| `range-late-copy` | Read a caller's changed mid after waiting for a map (seed 0) |
| `range-trust-token` | Accept the wrong token inside the right owner (seed 0) |
| `range-other-generation` | Accept a patch from a different logical generation (seed 0) |
| `range-early-expiry` | Ignore the live previous week's result (seed 0) |
| `range-stale-outcome` | Replay an expired result before removing its table (seed 0) |
| `range-incomplete-pair` | Leave only one table after an idle gap (seed 0) |
| `range-change-answer` | Change the first answer after recording it (seed 0) |
| `range-drop-outcome` | Commit an effect without its retry result (seed 0) |
| `range-ignore-outcome` | Execute again after losing the first reply (seed 0) |
| `range-forward-first` | Check placement before replaying a stored answer (seed 0) |
| `range-ignore-frozen` | Skip a restored mutation's frozen answer (seed 0) |
| `issuer-skip-pin` | Enable from a preparation without a committed pin (seed 0) |
| `issuer-repeat-preparation` | Read preparation again after losing the committed pin reply (seed 16) |
| `issuer-first-send` | Send an enable request from an open issuer record (seed 0) |
| `issuer-old-writers` | Pin a target while earlier writers remain (seed 0) |
| `issuer-other-kind` | Confirm activation from another kind on the same bucket (seed 0) |
| `wrong-first-owner` | Address the first stage to a different physical owner (seed 0) |
| `late-stage-reply` | Accept a repeated stage reply when waiting for activation (seed 0) |
| `other-claim-root` | Use another root's occupancy answer on the same layout (seed 0) |
| `early-claim-check` | Reuse a decision after losing the permit during occupancy (seed 0) |
| `skip-claim-group` | Commit the split registration without the group (seed 0) |
| `inventory-occupancy` | Accept a local hold missing from root occupancy (seed 0) |
| `inventory-root` | Accept occupancy from a replacement root (seed 0) |
| `inventory-bucket-root` | Ignore an empty bucket remembering a different root (seed 0) |
| `inventory-missing` | Accept a catalog missing an installed publication (seed 0) |
| `inventory-rival` | Accept a different creator of the same name (seed 0) |
| `inventory-copy` | Accept disagreement between the claim and reservation (seed 0) |
| `unheld-claim` | Admit a claim after losing the held group (seed 0) |
| `skip-reservation-write` | Commit the claim without its reservation (seed 0) |
| `skip-catalog-debt` | Omit the aggregate update after registration (seed 0) |
| `infer-registration` | Accept both identity copies without the registration (seed 0) |
| `malformed-registration` | Ignore the registration's malformed flag (seed 0) |
| `ordinary-half` | Let an ordinary writer replay without its reservation (seed 0) |
| `skip-bucket-history` | Trust a boot report that missed a past interrupted write (seed 0) |
| `partial-permit` | Accept a preparation replay after losing the activation record (seed 0) |
| `stale-bucket` | Keep allowing grants after the bucket storage UUID changes (seed 0) |
| `missing-reservation` | Treat a missing registration with a surviving reservation as free (seed 0) |
| `skip-claim` | Accept an owner stage before catalog admission (seed 0) |
| `wrong-copy` | Publish on activation of a different owner copy (seed 0) |
| `serve-stage` | Admit operations on a staged owner before activation (seed 0) |
| `reuse-owner` | Accept an old activation on replacement storage (seed 0) |
| `early-split` | Four hot minutes trigger a proposal (seed 0) |
| `early-merge` | A cold pair can merge after 1,439 minutes (seed 0) |
| `range-sparse-sliver` | Cut at the first right token and leave a preventable one-token range (seed 0) |
| `range-sparse-side` | Cut at the midpoint across a weighted token when there is a gap (seed 0) |
| `range-sparse-tie` | Choose the smaller of two equally wide legal cuts on an odd-width interval (seed 2) |
| `caught-sql` | A caught SQL refusal lets a range commit both writes (seed 0) |
| `deferred-sql` | A getter catches a refusal during answer encoding after the last check (seed 48) |
| `replay-sql` | A batch retries a refused item with a fresh random stream and skips SQL (seed 96) |
| `nonlocal-point` | Let a mutation insert a root outside its interval and commit its earlier patch (seed 0) |
| `range-group-replay` | Recheck the current child placement before consulting retained results (seed 0) |
| `range-group-bounds` | Let a fresh mutation accept a consistent forward outside the interval (seed 0) |
| `range-group-query` | Admit a fixed query despite a missing child forward (seed 0) |
| `range-group-write` | Admit a new fixed mutation despite a missing child forward (seed 0) |
| `range-group-forward` | Accept a child and forward that agree on an assignment outside the interval (seed 0) |
| `range-child-miss` | Answer a remote child lookup with a local miss (seed 0) |
| `range-child-caught` | Commit a local reattachment after catching a remote child refusal (seed 0) |
| `range-child-proof` | Serve a child whose assignment lacks its required forward (seed 0) |
| `range-child-remote` | Follow a local locator to an assignment outside the interval (seed 0) |
| `leave-descendant` | Skip descendant reassignment when an orphan changes parent (seed 0) |
| `lost-delete` | Leave a forward live after deleting its assigned row (seed 0) |
| `stored-token` | Flip the low bit of a root token on insert. The independent index scan detects it (seed 0) |
| `hint-miss` | An outdated placement hint returns false absence without visiting the locator (seed 0) |
| `argument-order` | A caller reorders two ids and changes the selected point (seed 0) |
| `child-token` | A child encodes the wrong low bit of its assigned token (seed 0) |
| `root-outside` | A new root accepts a candidate outside the request's owner (seed 0 on the narrow probe, seed 1 on four owners) |
| `root-narrow-token` | After the first miss on a 64-token interval, shift the byte hash's token by one (seed 112) |
| `skip-owner` | The handler runs without checking the receiving object's binding (seed 0) |
| `skip-epoch` | With unchanged owner and bounds, a stale epoch returns a frozen hit (seed 0) or enters the handler (seed 1) |
| `detached-retry` | A background task rejects during refresh. The same seed must report the failure (seed 0) |
| `change-retry` | The retry sends a different operation (seed 0) |
| `drop-pending` | A restart discards the pending queue |
| `drop-answer` | A restored mutation settles silently |
| `reject-valid` | A group rejects a valid transaction after its first |
| `late-job` | A completed job runs again five minutes later |
| `batch-dedup` | Two requests with one id in one group both run (seed 7) |
| `no-dedup` | A mutation that comes again runs again |
| `missed-publish` | Subscriptions hear of a commit's first change only |
| `stale-resume` | A client that comes back is told that nothing changed |
| `log-gap` | A resume from before the change log's start is answered from what is left of it |
| `lost-outcome` | An outcome that was not acknowledged goes with its slot of the change log |
| `lost-alarm` | A commit that schedules a job sets no alarm |
| `no-output-gate` | An answer leaves before its writes are durable |

## 6. What each protocol adds

**Routing (#225).** After a successful history, a separate seeded stream supplies two static directory snapshots
to the runtime's `RangeRouter`, `readRangeMap` and `runOnRange`. One simulated SQLite database holds the directory
and four others hold the owners. A test transport calls the code from the runtime bundle. Each of the four
intervals receives a point call. The second snapshot changes a boundary or only the epoch at one object.
An unaffected interval still accepts the cached route. The stale call must reach the old owner, refresh
the directory once and succeed at the current owner with identical input. A final warm call uses that owner
directly. The oracle finds the owner by scanning intervals. It records the request before dispatch
and counts handler entries outside the transaction. It checks the sequence of destinations, every observed stamp
and interval, the refusal, the answer and the complete ordered receipts on every disk.
The routing counters must show seven calls, five usable hits, a single cold load and a single refresh
load over four ranges. The replay digest includes both snapshots, the routes, requests and replies.

Each call starts from a child id carrying a known parent token. The oracle compares the decoded locator
with that independent token and reuses the id when the same token is probed again. Before dispatch it gives
the selector two ids in both property orders. The first declared argument must win both times, including
when its token is zero. Only one request is dispatched. A separate root probe with no id argument
checks the mutation home and the first acceptable id against a seeded reference stream. One seed in eight has
one candidate left, the others have 64. The budgets are specific to the probe. A production turn budget
is still open. [Local measurements](../PERFORMANCE.md#generating-a-root-id-in-its-assigned-range-225-local)
include the single-token exhaustion case.

Every sixteenth seed also draws from a separate stream for the 64-token interval containing
the mutation home in a layout of 1,024 equal ranges. A clock based on the seed keeps this
probe independent of the application's duration. The host builds each complete id and hashes
its string. It checks the first accepted id, token and draw count, or exact exhaustion at 128
candidates. Both root probes check 16 random values per candidate and the next value in the
stream. Seed 0 exhausts the narrow budget. Seed 112 succeeds on draw 92 with token 9679.
Count one `range narrow root` after either result passes.

Each seed then probes five point reads. Four owners play the locator, a stale candidate and two successive
assignments. The host checks the owner and token sequence and the answer after an outdated candidate,
a warm hit, reassignment, deletion and reinsertion. The locator retains its forwarding entry on deletion.
The assigned owner proves the deletion. Placement changes only between completed reads.
These synthetic observations test fallback and positive hint caching independently of durable forwarding
writes and the asynchronous index.

On each seed the checker also feeds eight synthetic minutes into the advisory range planner.
It compares each recommendation with the last five raw observations. Two adjacent assigned tokens
pin the expected cut. Every 128th seed checks a pair of neighbours at minutes 1,439 and 1,440,
alternating between a complete day and one missing observation.

A separate stream on every seed supplies [sparse subscriber weights](ranges.md#split-signals)
on the widest interval. One edge token has two contributions that together weigh exactly as much
as the other edge and an interior token combined. Require an integer cut strictly inside the
owner with equal weight on both sides before comparing widths. The heavy edge must be separated
from the interior token, so that edge's side can span at most the distance between them. The
other edge has no such constraint. Giving the heavy edge that distance or half the owner rounded
down, whichever is smaller, attains the maximum narrower width `w`. Only `lo + w` and `hi - w`
attain it, so require `hi - w` whenever balanced. On seed 0 the interior token must stay on the
left even though it lies in the right third. On seed 2 the interval `[14075, 37154)` admits both
middle cuts, so require 25615 over 25614. Count one `range sparse cut` only after both checks
pass. These probes cover decisions only.
They neither sample a live owner nor publish a map change.

Every sixteenth seed, starting with zero, writes a root with a host-supplied id through the internal
engine on its own disk. The host flushes the insert, loses an unflushed patch and flushes a different
patch. Each call opens the database anew. After each disk decision the host reads through the named
token index and checks the id, value and high 16 bits of the id hash. This covers one full-space owner.

Every sixteenth seed also exercises the first directory journal on its own simulated disk.
Seeds 64, 32, 16 and 0 lose the unflushed begin, catalog acknowledgement, owner choice and
publication respectively. Reopen with a fresh driver, verify the preceding durable phase and
replay. The host checks the stored identity, phase and copy, read-only retries, rejection of
out-of-order staging and wrong-copy activation, and the complete first map. A second disk
runs the owner turns. Alternate between losing an unflushed stage and an unflushed activation.
Drop both replies after flush and use only their read-only replays. Check admission before and
after activation. After publication, lose the owner entirely, restage from a delayed request
and check that the original activation cannot open this new copy.

Every sixteenth seed also drives the internal creation loop on separate disks. Rotate the
lost reply between claim, stage and activation after flushing the corresponding peer.
Discard volatile writes on all three stores before retrying. The journal must still
name the interrupted step. The catalog must have registered the shard, and a lost stage
or activation reply must leave the owner staging or serving respectively.

After publication, compare the Worker's inventory with the real populated
bucket and 31 synthetic empty peers. Require all buckets to be visited,
one split name, no ordinary names and no write. Simulate the root's reply,
remove the populated bucket from occupancy, change the root identity and
substitute an old root on empty pages in separate trials. Remove the name, each
physical record and the group hold in turn. Substitute a different creator
in one copy, then both. Require each damaged image to fail for its own
reason. Count one `range catalog inventory` per sixteenth seed. A nightly
part requires 2,500 such checks.

On a repeated claim, check the catalog disk's dirty flag before flushing it (seed 0).
For the owner, check its dirty flag before flushing only when repeating the step whose
reply was lost (stage at seed 16, activation at seed 32). Either flag being set fails
the check. The directory can still write the next journal step when it receives a valid
reply. Check each outgoing request against the journal and the expected destination.
Substitute a delayed stage acknowledgement for an activation response. Only an explicit
retry may continue. Compare the calls with the expected sequence, then retry after
publication and check for the same map, no peer calls and no directory writes.

Compare both returned publications with the creation and copy selected by the host.
Reject a different copy on directory lookup. Use one cold and one warm query on
the published owner to read a missing native root. Check time, caller and application
answer. Substitute a different publication at the sender, then change only the copy
on disk and retry the original request. Both must stop with one send each, no further
directory reads and no writes.

Before replacing the owner, use that same warm map for a registered mutation.
Lose the committed reply, abort a patch after its write and commit another edit.
Compare the row on disk with a subsequent query. Require the first answer on retry
after refreshing the claims. Mismatched claims within one delivery, a different
creation and replay on the replacement must all stop before serving a result.

Call the same mutation under a second identity with the same old spelling.
Alternate an empty versus absent issuer with a pipe inside the subject versus
a separate issuer. Keep the client, mid, id, time and seed identical. Verify
the first key is unchanged and the second call increments the row. Flush and
restart, refresh both identities and require their separate original answers
without a write. The query must see all three committed increments.

Reverse the two id declarations on the child edit. A repeated owner step
with those definitions must refuse without a write. After restart replay
the root increment with the changed Worker, then with both peers changed.
Its own token is unchanged, so token comparison alone cannot catch either
case. Require distinct refusals for peer and storage disagreement and check
that the count remains three and the disk is clean.

Before counting the published mutation, run the [local preflight](ranges.md#checking-a-candidate-installation)
on both simulated objects by physical id. Require a clean disk on success
and on refusal. Check a different directory publication, reversed child
placement, a replaced owner copy and the correct copy with one generation
of retained results missing. Each case must stop for its own reason.

Open a new Worker against those two disks through the private RPC adapter.
Load the map once and check that a query returns the current count of three
while the first retry returns one. Refuse replay with a different caller
code version. Revoke the sensitive session and deny logical access
separately at each peer. A Worker refusal must send nothing and an owner
refusal must take one delivery. Advance only the owner's clock to exact
expiry, first before verification and then during admission. Both replays
must fail. Check the directory separately with a different creation id.
The host checks that neither disk was dirtied.

The same Worker asks the app about the verified subject, logical name
and HTTP address. After the successful replay, refuse another attempt in
the app, then admit one while advancing only the Worker clock past expiry.
Neither attempt may read the directory or reach the owner. Count one
`range app admission` after checking the five calls to the app and the
three deliveries so far, including the mismatched code version.

Install both this tenant and a new empty tenant on one Worker. Give the
second tenant separate SQLite disks and a synthetic catalog acknowledgement.
Alternate the installation order. Query the same id concurrently in both
tenants, twice in the first under different subjects, then repeat the second
query. Check the caller in each reply. Require exactly
two directory reads with the corresponding publication, four owner calls,
three as the count on the populated tenant and absence on the empty one.
Reject a duplicate name even when both publications are identical.
Compare [Worker counters](ranges.md#counting-private-worker-calls) with
the transport. The shared trace has one pending join and one usable
hit. The earlier expiry trace sends six mutations to the owner, with
only one usable replay. The Worker denials add no routed calls.

On the same two warm maps, use credentials whose strings name the opposite
tenant to the verified claim. Refuse explicit conflicts with both a claim
and a supplied argument without sending. Omit the name on three concurrent
queries of the same id. For the same credential require the populated answer
by claim and the empty answer by argument. Change the credential and require
absence by claim. Check three additional hits and owner calls with no new
directory load before counting one `range derived query`.

Send both POST forms through the private HTTP adapter. Refuse a conflicting
explicit name, an injected generation and a non-scalar routing argument.
Require 403 when only the owner refuses. Read the populated tenant by
claim and the empty tenant by argument. Read the populated row again
with a handler that throws an application error named `WrongRange`.
Require HTTP 400 with the app code, message, status and tagged int64 data.
Catch SQL and scan failures in the handler and try to return a partial
answer. Require the corresponding system code and operation with HTTP 400.
Count one `range HTTP query` only after checking both successful answers,
two more cache hits, six owner deliveries including the policy refusal,
app error and both guard refusals, no refresh or extra directory load and clean disks.

Send three identical mutation POSTs to the empty tenant. Refuse the first
delivery before execution and compare the original invocation with the
retry. Expect one, then two under a new id. Drop the third answer after
flushing the owner's writes. Require HTTP 503 with `unavailable`, one
refresh, four total owner calls and exactly three flushes. Read back
three using the verified tenant claim. Count one `range HTTP mutation`
after the read. A qualifying nightly part requires one such trace per
sixteen seeds.

Use another cold router for a child whose locator differs from the
parent token by one bit. Start with a miss, commit two edits across
restarts and check the assigned token and forward directly in SQLite.
The first retry must return one while a query returns two. Temporarily
remove the forward. The stored answer remains available, but both a
query and a new edit must refuse the contradiction. Roll back the
removal and read two again. Require one directory read, nine deliveries
at the original locator and clean disks at the end.

Enrollment also uses a separate simulated issuer disk. The host supplies an open record
and independent inventory. Check that missing records and old writers block the pin.
Roll back an unflushed decision, then commit one, lose its reply and require a read-only
retry. Send the committed target to the bucket. Drop its activation reply, reload the
target and retry. Reject another kind's receipt on the same storage UUID. Lose a receipt
before flush and replay it after commit. A confirmed record must need no further send.

The provision trace drives the shared enrollment loop with the same two kinds of disk.
Rotate the lost reply between preparation, pin, activation and confirmation every
16 seeds. On retry check the stored phase at each delivery, require read-only
preparation and activation replay, and compare the confirmed storage UUID with the
local permit. A second resume must not contact the bucket. The host supplies registry
reads and updates. The CLI test covers the SQL predicates and workerd transport.

Before granting the claim, the host probes a third disk at the old logical name. Check that
an empty database allows the first insertion and that even one table blocks it. A separate
disk runs a real catalog bucket with synthetic adoption and root replies. Prepare and
enable the kind, lose one unflushed activation and discard the durable replies. Check
read-only retries. Start with no held group. Refuse a replacement root and separately
remove the permit during occupancy. Lose a root reply and retry. Lose the resulting
claim before flush, check all seven tables for surviving rows, reopen the bucket, retry
and flush. Read both stored BLOBs against bytes computed by the host, then check the
held group, registration, counters and aggregate debt. Discard the reply and reopen
again. Only a read-only replay with no further root call supplies the acknowledgement
sent to the directory. A missing group must block this replay.

Remove or damage one stored record at a time and retry the claim. The turn must refuse.
Separately probe the rules for a competing id, either missing record, a changed bucket
storage UUID, a malformed registration and ordinary replay without its reservation.
Attempt the old activation against fresh storage. Inject guard history missed at boot,
then separately remove the activation record. Each case must stop.

On the configured bucket, try ordinary registration, fence, report and an import with
the split name last. Each must refuse with no writes. Simulate a closed bucket and an open
reply from a replacement root on the same layout. A fence must still report a closed bucket.
Discard that change. A second free name in that bucket
can be won by an ordinary registration (seed 112), fence (0) or duplicate import (32).
Lose the first write before flush, retry, check both zero markers, apply one report and
replay it without writes. Remove the reservation and try a newer report and registration.
Both must refuse. Production issuer storage, deployment distribution, root persistence and delivery over
RPC are outside this probe.

Another probe every sixteenth seed uses one interval of the seeded four-owner map. The host
selects one native root id inside that interval and one outside. A mutation patches the local row,
then tries a nonlocal get or supplied insert, alternating between probes. The handler catches
the refusal. The host requires a failed turn and exactly the original row on disk after a flush.

Every 32nd seed, starting with zero, uses another disk with two roots, one child whose locator
differs from both assignments, and a grandchild. Delete the first root. Lose an unflushed
reattachment, then repeat it and flush. Delete the child while retaining the grandchild.
The host checks the child and grandchild tokens and the stored forward and deletion bit after
each step. The single-owner probes do not move records between different owners.

On those same seeds, repeat the group setup on a private disk bound to the widest
of the four static intervals. Pick two local roots with different tokens and a supplied
child whose locator is local even though its id hashes outside the interval. A generated
grandchild must carry the first root's token. Read the child, then require refusal
for a missing child with a remote locator whose id hashes locally.

After a local reattachment, catch a get, supplied insert or patch at that remote
locator. Separately delete a root and catch an attempt to reattach the orphan to a
remote parent. Each turn must fail and leave the original rows and forward intact
after flush. Remove the forward, then separately change both the child and its
forward to agree on a remote assignment. Neither lookup may answer. Roll back
the damage, reattach locally and verify both forwards and the unchanged grandchild
locator before counting one `range static group`. This probe uses the internal
engine without publication or transport.

On the same seeds, start with the orphan again behind [fixed RPC](ranges.md#private-rpc-on-fixed-intervals).
Give each owner its own disk and reopen it for each delivery. Query a child on each
of the four intervals, checking the exact locator and owner, the local forward and the
three misses. Require the coordinator code and nonlocal operation for a remote parent, reattach locally and check the new parent,
both tokens and both forwards.

In a fresh client isolate, send six `mutateOverHttp` calls on the reattached
child through the same Worker. Patch a counter before catching a nonlocal
read, a scan or SQL. Throw a same-code application error on the fourth
call. Check all four rejections against the original SQLite value and
retained result count. Keep the application's tagged int64 data. Complete
one write and lose the next response after flushing its effect and result.
Require an unknown outcome, two increments, two new retained answers,
six mutation POSTs, six deliveries and no refresh. Only the two commits earn mutation hits.

Through the same private fetch entry, ask for the count and parent together
twice after the lost answer. The SDK first tries a batch. Check the listed
origin on every answer, including the batch 404. The SDK falls back to
individual reads and remembers the refusal on the second pair. Require
four read hits and four owner calls with the same map, unchanged retained
results and no new write. Compare both answers with SQLite. The host checks
headers, without simulating browser enforcement. Count one `range HTTP client`
on completion.

With the result still on disk, run the candidate's local preflight on the directory
and all four owners. Then advance one interval's epoch in the candidate alone,
keeping the version and installation stamp unchanged. Require separate refusals
from the directory and that owner. No check may write. Count one
`range fixed preflight` on these same seeds.

Also [inspect the deployment](ranges.md#inspecting-a-private-deployment) through the bound peers.
Lose the last reply and require a fresh check of all five roles. Count the physical addresses
against the host disks. Substitute another owner for one call and separately try the candidate
with a changed epoch against the original peers. Both must fail without writing. Count one
`range deployment inspection` after these checks.

Remove the child's forward and flush the damage.
Verify that the child still has its new token and the forward is absent. Then
repeat with a child and forward that agree on a remote token. In both states,
the original request must replay the old parent without a write. A fresh mutation
and a query must refuse even when their handlers skip the child. Only then count one
`range static group RPC`.

Every sixteenth seed also checks a [frozen lookup](ranges.md#reading-the-pinned-source)
on a separate simulated disk. The host computes the expected marker and answers
independently. Reject a guard missing its deferred constraint and one with
a matching parent row. Force a conflict with the previous generation after two inserts.
Lose a valid seal before flush and check that neither case leaves any additions.
Seal with a new activation and instance, flush and compare the markers and both
answers. The host simulates the boot refusal on a new driver. Lose a confirmation,
then retry with the same observer UUID and a later one. Check the stored writer,
observer and exact activation against independent values. Refuse the writer as
observer, an absent UUID and the earlier marker format. A warm driver,
a missing marker or suffix and a different object name must all fail. Check two generation hits, two ring successes, a flagged
ring failure, one miss, the exact key and token, and zero writes. Damage the guard, ring, epoch and
previous table separately. Check generation one with and without its legacy
predecessor. The fixture supplies writer exclusion. There is no live upgrade.

Every sixteenth seed exercises [mutation retries](ranges.md#static-owner-retry-decision)
on a static owner's simulated disk. Check an unavailable lookup and a frozen answer
for a restored call. For a different mid, refuse a new nonlocal effect, discard an
unflushed turn, commit and lose its reply. Repeat with local and nonlocal placement.
Check the exact key, token, answer and single durable effect from outside the bundle.
No replay may ask for current placement or dirty the disk. The host supplies prior
history and the clock. The runtime stages and rotates its own result tables.
Write in the last millisecond of a week and require a hit through the next week's
last millisecond, then a new effect at expiry. Lose an unflushed rotation, retry,
flush and lose the reply, both at the next boundary and after a seeded idle gap.
Check the exact pair of tables, ordered effects and replay after each recovery.
These calls do not move data between owners.

On the same cadence, a separate disk holds one native root inside one of four
seeded intervals. The host computes the token independently. It submits a stale
generation and, where the interval has room, a wrong token in the same interval.
Neither may write. For a valid patch, change the caller's mid immediately after
dispatch, discard the first turn before flush and lose the reply after the next
flush. Reopen the driver on each call. A retry with placement unavailable must
return the committed bytes without a new effect. Check the row outside the
runtime bundle and require one directory load and three owner sends for this patch.

Then supply an independently constructed frozen hit for another mid on that root.
A lost lookup or a miss from a different activation must stop before sending.
Deliver the foreign miss directly to the owner and also try fresh, missing and
wrong-token evidence. None may reach placement. Advance the owner epoch and
replay the valid hit through a stale route. Check both route stamps and require
the first owner reply to be a read-only `WrongRange` before the router sees it.
Serving the correct bytes at the old epoch still violates admission. Require
one lookup, two map loads, two sends, the original bytes and an unchanged disk. Repeat with a verified
miss for a new mid and a different activation at the second receiver. Require
a final refusal without placement, writes or another send.

On the same seeds, add an undeclared field alongside a valid id. Compute the
mutation home independently from the retry identity. A missing reply, verified
miss or wrong marker, token or key must stop at either end. Replay an old
validation error through one stale epoch with a single history lookup and two
owner sends. Neither placement nor execution may run, and the disk stays clean.

Query the patched root through the stale map and then the warm cache.
Change the caller's time after dispatch. Check the committed value, time and
subject in both replies, a read-only first refusal, two map loads and three
router sends in total. Separately substitute an identity and, where the interval
has room, another token at the receiver. Neither may reach the handler.

Use the same root for a [registered mutation](ranges.md#registered-mutations-on-fixed-intervals)
on that interval. Check the stale refusal, lose the first unflushed edit,
commit the retry and replay after flush. Read the count directly from SQLite.
Swap two unrelated owners at both peers. Even with an unchanged destination
the stored stamp must stop replay. Change the selected owner separately and
require refusal before transport.

Then exercise [fixed RPC](ranges.md#private-rpc-on-fixed-intervals)
with a separate directory disk. Reject a changed header stamp and a
different assignment outside the target interval before any owner call.
Expose a renewed epoch after the first refusal. Check the registered
query, patch and replay against the stored value and count the loads,
deliveries and direct hits.

On every 16th seed, install that map and a second tenant at generation
seven in a shared Worker. Derive the expected directory and owner names
from both input maps, including the owners that receive no traffic.
Compare the full ordered list with the transport's installation targets.
Boot the selected peers from that transport. Read the same document id through HTTP on
both cold maps concurrently. Use the first tenant's committed mutation
key on the second, then replay both keys. Compare responses with both
SQLite rows and require clean disks after replay. Count peer deliveries
independently of the Worker metrics. Each directory must see one load
and each selected owner must see two reads. The first owner receives
one replay between its reads, the second receives a patch and a replay.
Check the order within each target without ordering concurrent reads
across tenants. Count one `range fixed tenants` check.

On the warm map, renew the epoch and send a query and a patch as different
users. Hold the patch refusal until the query has read the directory.
Hold that map reply too. Renew the epoch again and release the refusal.
The patch must start another read and commit exactly once. Release the
earlier map last. Both retries must use the newest map and neither earns
a direct hit. Repeat with a lost second map reply. Neither call may reach
the owner again or use the invalidated map. The next query must load a
fresh map. Count one `range refresh race` after both cases and recovery
on every 16th seed. Only epochs and versions change on this fixed layout.
Reopen the directory and owner by nameless physical id on each delivery
through the same deployment index. Finally change only the owner stamp and
require a warm query to fail. Reject a conflicting name, an unconfigured id
and a saved open transaction. Check the guard is still open on disk before
counting the fixed RPC probe. The namespace is simulated. The runtime suite
separately evicts and reopens the four real local owners and their directory.

Every 32nd seed runs a separate socket history after the ordinary checks. Its
events contribute to the replay digest and trace. The main event and operation
counts exclude them. The unmodified client submits an append and read over a
socket. Suppress the reply at the output gate after flush, kill the app and
retain its storage. Seal the real simulated shard, wait for the next flush,
crash it and verify the new instance's refusal and restart receipt.

Start the same client build in a new isolate. A test proxy forwards restored
requests through the internal dispatcher. On the first reconnect, withhold
history and close without a terminal answer. Require the pending mid after
each turn until settlement. On the second, read the sealed shard and deliver
the answer through one static owner. Compare the client id and mid with the
old ring, check the frame against the suppressed reply and require the original
value in the restored callback, an empty queue, a single receipt and one
appended row. The owner must stay clean. Compare SQLite's total changes and
schema version since the seal so an automatic flush cannot hide a source
write. Rearming an alarm does not affect these counters. The proxy assumes anonymous
admission and supplies the ready frame. It exercises one outstanding call
without publication, subscriptions or a production upgrade.

Every sixteenth seed also runs a mutation on a separate range engine and simulated disk
(`range-sql.ts`). Seeds 0, 16 and 32 try `ctx.db.sql`, `ctx.sql.exec` and `ctx.sql.transaction`
respectively. Each group of three probes repeats those operations in one of three settings. First the
handler catches the exception between writes, then a result getter catches it, then a conditional batch
item catches it on a random branch that a second attempt would skip. The last case also checks that the
sibling item succeeds. The host checks the operation, `SplitSql` and zero committed rows directly on disk.
This probe covers engine refusal independently of the public routing path.

The dispatch probes and five point reads are counted separately from the application's history. They exercise the internal dispatch
and admission path with synthetic metadata. They do not cover a production RPC, publication during a call,
moving data, cross-range serializability or latency. The unchanged application suite with four forced ranges
still depends on the public opt-in and its coordinators.

| Issue | To the scenario | To the planted bugs |
|---|---|---|
| #225 routing | Static four-range dispatch now, then application histories with four forced ranges | Skipped ownership or epoch checks and altered retries |
| #226 split and move | Splits, moves and a coordinated restore under load | A missing fence, a skipped validation, dedup that does not move |
| #227 fan-out reads | Pages and subscriptions over ranges, a split between two pages | A range that is left out of a merge |
| #228 async indexes | Index reads, which may be late and never wrong or lost | A lost and a repeated entry |

#229 adds exact aggregate parity and rollup convergence. #230 adds interleaved participants and coordinator crashes
at each decision, with missing validation and lost intents as negative controls. #231 adds the inventory invariant and
#232 exercises relay delivery. The oracle still sees one logical history. Each protocol adds platform features as needed,
including partitioned queue stalls, and checks those assumptions in workerd before claiming coverage.

## 7. In CI

On every pull request, even with a cached pass or only docs changed, `test (simulation)` runs the simulator
tests and 10,000 seeds. In parallel, `test (simulation faults)` must find each planted bug within 10,000
seeds and confirm its witness against a clean run and a replay. Both rows must pass for `Check`.
`nightly.yml` runs a million seeds that no night has run before (`run_number` × 1,000,000) and opens an issue when one finds something.
The 25 parts cover 40,000 seeds each, with at most ten jobs running at once. The previous
100,000-seed jobs reached the one-hour limit (#1285). The per-job limit stays at one hour.
The runner logs the active seed before its 60-second watchdog stops a worker. A killed
worker still fails the part. A manual dispatch with `simulation_only` runs just those
25 parts. It does not count as a green night.
Each run prints how often each kind of frame and fault was met. The first scheduled attempt records its date, commit,
coverage, run link and failing seeds in one monthly comment on #254 (`scripts/simulation-night.mjs`). A manual run
or a rerun cannot replace a failed night. Every part must report one cold call, five warm calls, one stale
call and one sparse cut check per seed in aggregate and exercise both changes. Per 40,000 seeds, each part must also
report exactly 2,500 of each of the following checks — narrow root draws, frozen history, registered patches,
fixed RPC, multi-tenant fixed checks, concurrent refreshes, app admission, derived query traces, HTTP query and mutation traces and local deployment checks. Each part must also report
exactly 1,250 each of static group checks, static group RPC checks, HTTP client traces, fixed deployment checks
and deployment inspections. Application operations and events must each
total at least the number of seeds in each part. Incomplete or repeated parts cannot qualify. Thirty
consecutive green nights are required for range splitting to leave preview.

Pin a failing seed with its commit, trace, and a test in the affected package. A change in the scenario may otherwise
turn the same number into a different history. Keep the failing night in #254 and link the fix. Only Heitor can end preview.
