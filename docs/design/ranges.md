# Routing a logical shard to ranges (#225)

**[Heitor approved the preview design](https://github.com/freecorps/ember/pull/1211#issuecomment-8284933244)**
for the scope change in #256. The approval covers routing only.
#226 requires a separate model, review and owner decision. Neither PR enables splitting by default.

## What the app sees

Only `defineShard({ key, split: true })` opts in. An absent flag leaves schema hashes, codegen, ids, SQL,
the native stub, the wire and storage byte-for-byte on their old path. No new singleton. No automatic conversion on
deploy. A split kind starts as one interval. Global, internal, Auth and catalog names cannot opt in.
An application continues to name `org:X` in functions, subscriptions, jobs, links, imports and offline state.

Check admission, identity, operator rights, token purpose and the **logical** shard before resolving placement.
Recheck the binding on the recipient. Never accept an internal object name, token or route from the public network
as authority. Derive location hints, `bornAs`, shard-key checks, file ownership and authorization from the logical
name. Only the directory registers in #218, once per logical shard. It reports totals from current owners.
`ctx.shards.list` and `fanOut` see exactly one tenant. Count all directory and range calls through runtime stubs.

Refuse `ctx.db.sql`, `ctx.sql.exec` and `ctx.sql.transaction` even on a one-range split kind, including
nested calls and caught exceptions. Do not copy private ledgers into each range. Block activation if that
tenant has private SQL state until it has been explicitly migrated and verified. Raw SQL cannot prove locality. Make this a typed failure in generated docs, tooling and skills. Until #227, a nonlocal read
requires a coordinator. Until #230, a nonlocal mutation must abort in full. The preview must say so before
activation. Never present one range's scan, uniqueness check, projection or aggregate as the tenant's answer.

## One map and one admission rule

For each logical shard the directory owns a durable generation, increasing map version, and sorted, contiguous
`[lo, hi) → (object, epoch)` entries covering exactly [0, 65536). The generation changes after a restore. Epochs
and physical names are never recycled. Encode names unambiguously under an internal reserved namespace, distinct
from #218's directory. Reject gaps, overlap, duplicate owners and version regressions. A missing directory for an
existing tenant is a recovery condition, never permission to initialize an empty shard. Only a journaled creation
with catalog admission can initialize a new one. Concurrent creators join the same operation.

1. Resolve the token below. Cache immutable validated maps per Worker isolate, keyed by environment, deployment
   identity and logical shard. Coalesce misses. Use a bounded LRU (initially 256 tenants and 8 MiB), expire after
   five minutes and never let a delayed response replace a newer map. On generation change discard the previous
   map, outstanding fills and id hints. TTL limits memory residency of old routes. It grants no lease.
2. Send the logical name, generation, observed map version, owner epoch, token, operation and stable request id
   directly to the range. Inside the guarded turn check its durable serving interval, generation, epoch and fence
   before reads, dedup lookup, writes or subscription admission. An unchanged owner can accept an older map
   version for the same interval. An unknown, staging, fenced or retired owner cannot answer from its local rows.
3. A stale route returns internal `WrongRange` without side effects, including no cached negative answer. Bypass
   cache and fetch the authoritative route, then replay **once** with the same identity, id, time and seed. No
   redirect chain. To cover a second cut, the refresh records a short retry pin against the owning epoch in the
   directory before replying. Serialize grants and the start of draining in the same journal. Once draining,
   queue new refreshes until the decision, while the old owner still serves outstanding grants. Do not begin
   fencing until every grant is released or expired. Share the map fill but give each request a unique grant.
   Release it idempotently after its reply, off the acknowledgement path. Bound outstanding grants and expire
   them on the directory clock. Include draining in end-to-end latency. #226 must model pin expiry,
   crash, delayed packets and fence timing before this can ship. An expired pin or unavailable authority fails
   explicitly and retryably, never as missing data. Count these as failures in the one-retry experiment.
4. Lost replies differ from refusals. Retry the same mutation id against its original placement token, with
   dedup in the same transaction as the result. A move takes that result and pending acknowledgements with it.
   Never accept a retried id on a new home merely because the map changed.

A map lookup on every hit would put one object in every tenant's critical path. A TTL-only cache could serve
stale data. The range's own durable check lets a warm point call go straight to its owner.

### First tenant creation model

A normal #218 registration upserts an existing row.
Its success cannot authorize a new empty tenant. A missing directory may mean data loss.
The [model](../../packages/runtime/test/range-creation.test.ts) assumes a healthy bucket with
authoritative absence, a fleet that excludes old writers, one initial interval and a fixed schema.
Neither a lookup nor a cache miss starts creation. The caller must already have permission to
create the logical tenant.

1. In one directory turn record a fresh creation id, or join the durable attempt already there.
   Never take the id from a retrying client. A replacement directory cannot reuse the lost id.
2. In the bucket's registration transaction, claim the logical tenant only if provably new.
   Record the creation id with registration. Only the exact same claim can replay success.
   An existing unmarked row, a different claim or uncertain membership blocks creation. Record
   the matching acknowledgement in the directory before sending anything to an owner.
3. Stage on a pristine owner. In that turn the owner generates a fresh value identifying this
   copy of its storage. A repeated stage for the same creation returns the stored value without
   changing the binding. The directory records its choice once. It can never select a replacement
   after a lost reply.
4. Activate only an existing stage matching both values. Repeat activation idempotently. Publish
   the map only on the matching acknowledgement. A late stage after loss may leave an inaccessible
   empty stage. Its fresh value prevents an old activation from making it serve. A late reply can
   expose a route to a lost object, which must refuse access. Recovery is explicit.

Between turns discard all volatile state and retry the outstanding step from the journal. This
recovers from a crash with intact stores. Storage loss can instead require operator recovery.
The model leaves sent messages available for arbitrary delay and duplication. It explores two
callers, one tenant and at most one loss (directory or owner). It checks 127 states for a fresh
tenant, including 28 cuts with stores intact where all in-flight messages can be discarded and
a fair retry must finish. Existing and uncertain membership each cover 11 states without a
publication. Seven faulty variants expose journal replacement, ordinary upsert as admission, missing
admission, changing the recorded choice, ignoring the owner value, publication before activation
and accepting a delayed stage reply in place of the activation acknowledgement.

Before runtime use, prove the catalog claim survives re-registration or stops safely after
catalog loss, define how to detect pre-existing uncatalogued data, and bind each reply to the
logical name, schema, generation and initial plan. The model abstracts those checks and assumes
fresh unique values. It excludes catalog loss during creation, restore and online movement.
Run `bunx vitest run test/range-creation.test.ts test/ranges.test.ts` in `packages/runtime`
under the heavy lock. The first test runs the directory and owner rules with a symbolic catalog.
The lookup tests exercise missing state in workerd.

**Internal directory journal.** The directory now stores `range:creation` in its own
`_ember_rt_meta`. Only an explicit begin on a pristine object draws a creation UUID. A second
begin for the same logical tenant and schema returns the stored attempt. The plan `single-v1`
fixes generation, map version, owner and epoch at 1 and covers all 65,536 tokens. Every reply
must name that plan, creation UUID, tenant and schema digest. The journal advances from `claim`
to `stage` on catalog admission and to `activate` on the owner's first valid storage UUID.
Only the activation acknowledgement for that copy advances to `published`. It writes the journal,
header and sole entry in the same guarded turn. Matching late replies write nothing. A conflict,
missing journal or inconsistent first map stops the turn. Never use this path to repair a map,
change its schema or reset an owner.

A kill can commit the empty guard tables before the first guarded write. The cut sweep omits
those tables from its snapshots. Separate restart tests cover both prefixes of the guard DDL.
Only the exact empty tables, with no other schema objects, count as pristine after this cut.
The caller must still perform the normal guard check at boot.

**Internal first owner.** The owner checks its physical name and schema, then commits the
root storage and a staging `range:binding` together. A stage retry returns the same copy UUID
even after activation. Only the selected copy can change from staging to serving. Reopening
must succeed with reads alone. Check the SQL of every index object, including aggregate tables
and search triggers. A missing binding on nonempty storage, different creation id,
changed epoch or fence stops a retry. Never recreate the owner from the published map.

The [workerd tests](../../packages/runtime/test/range-owner.test.ts) and
[simulation](simulation.md) exercise separate directory and owner stores. The catalog reply
in simulation comes from a bucket with synthetic adoption and occupancy. No public route or
lookup invokes these turns. Writer exclusion, authenticated transport and boot checks must
be in place before exposing them.

### Reading the published first owner

A successful [provisioning turn](../../packages/runtime/src/range-provision.ts) now returns
the published journal alongside the map. The internal caller supplies that record to the
directory reader and independently configures each end of the one-shot query. A cold
lookup checks the stored journal, header and entry against the selected creation, schema
and copy in one read transaction. It cannot start creation or repair missing state.

The initial route alone cannot distinguish two copies with the same name and epoch.
The sender snapshots its publication at configuration time. The receiver compares
the request with its own snapshot, checks the fixed single-v1 route and verifies the
durable serving copy inside the same guarded turn as the query, including on a warm
cache hit. A mismatched copy stops the call. Never adopt the replacement on retry.

This path opens the original full-space root marker with point restrictions and
a SELECT-only driver. A fixed-interval marker remains distinct even at full width.
Neither path tries the other layout after a failure. The [workerd test](../../packages/runtime/test/range-provision.test.ts)
starts with lost creation replies and ends by replacing the copy under a warm route.
The fixture supplies trusted publication delivery. Distribution, cache invalidation on
deployment changes and public transport remain open.

### Mutations on the published first owner

The [internal mutation adapter](../../packages/runtime/src/range-mutation.ts) binds
one registered public mutation to the same fresh publication as the query.
Both ends check the scope and fixed route. The first declared id must be a native
root or a [local child](#group-calls-on-the-first-owner). An id-less call starts
at its stable mutation home. Each generated root and each provisional id
allocated before a callback supplies the parent costs one of the 32,768
candidate draws on this full-width owner. A child with a known parent
encodes its assigned token directly without using that allowance.

The logical caller authorizes each delivery and supplies a verified identity
on each peer. Compare the full identity for that delivery. Use a stable
issuer and subject key for retention across token refreshes.

For fresh single-v1 owners keep every key admitted by #1267 byte for byte.
Anonymous calls use `anon`. A signed-in caller uses the subject or, with a
nonempty issuer, the issuer and subject joined by one pipe. The following
previously refused inputs need a separate spelling. A signed-in key equal
to `anon`, an empty issuer or a pipe in either field uses two leading pipes
followed by the JSON array of issuer (null for absent) and subject. Thus
`a|b` still represents issuer `a` and subject `b`, while subject `a|b`
alone uses `||[null,"a|b"]`. New keys cannot equal any previously admitted
key because those contain at most one pipe. JSON preserves field boundaries
and escapes even a subject that looks like a key.

Both peers derive this key independently. Dedup and the id-less home use
the same spelling. A #1267 peer refuses an extended identity before any
lookup. No table rewrite or second lookup is needed. This rule only works
for fresh tenants. Ordinary shards and frozen legacy outcomes retain their
original encoding, which has no reserved prefix. An ambiguous legacy record
cannot prove who made the call. Never use an extended key to infer a miss
during an upgrade. That case remains open before public activation.

Before even reading a retained outcome, verify the durable serving copy
and apply the registered shard rule with current claims and argument defaults.
A hit returns the stored bytes without opening the engine. On a miss run
the mutation synchronously with the request time and seed, point restrictions,
the configured triggers, id age limit and bounded answer encoding. The owner clock governs retention. The effect and
answer share the existing guarded transaction. A throw or an encoding failure
rolls back both. This only retains successful results of immutable calls.
The [workerd test](../../packages/runtime/test/range-provision.test.ts) shares
a map between queries and mutations. The [cut sweep](../../packages/runtime/test/turn-guard-objects.test.ts)
stops a generated insert at every write and repeats with the guard disabled.

This is a test transport. It does not handle sockets, application-level error
replay, upgrades, operator access, multi-owner placement, encrypted arguments,
public admission or delivery of the publication.

### Group calls on the first owner

A fresh `single-v1` publication owns the full token space. For a native
`.within` child, use the locator embedded in the id on both peers, even
after the child acquires a different parent. It remains the home of
each retained answer. The assigned token travels with the group.

Inside the admitted turn, check the first declared child's row and
forward together. A disagreement stops the query or new mutation. A
consistent forward, including a deletion, needs no extra owner call
because the same disk owns both tokens. A verified missing row still
runs the application handler. A retained mutation answer comes before
this placement check, after current authorization and copy checks.
Remaining document accesses are local by the full-space invariant.
Point restrictions still apply, including refusal of scans and raw SQL.

The [workerd fixture](../../packages/runtime/test/range-provision.test.ts)
creates an orphan, aborts one reattachment, attaches to another parent
and replays after deletion. The [cut sweep](../../packages/runtime/test/turn-guard-objects.test.ts)
covers a parent, child, forward and result in one commit. A [fixed group
installation](#private-rpc-on-fixed-intervals) requires its own stamp and bounds.
Imported foreign ids, remote reservations and cross-owner reattachment
remain outside this transport.

### Private first-owner RPC

The [internal adapter](../../packages/runtime/src/range-rpc.ts) pairs a
Worker with a directory and a single full-space owner per logical tenant.
Install each trusted publication and code version independently on the
Worker and the two corresponding objects. A new
installation creates a new router. A cold lookup sends only the expected
version and publication to the directory. A mismatch fails before the
map is read. Queries and mutations share that map.

Only explicitly selected registered functions can use this transport.
Snapshot the call before awaiting admission. Both the Worker and the
owner use their own `EmberAuthHook.verify` and a separate policy for
the logical call. Reject control characters before verification. A
registered sensitive mutation requires a session check at both ends,
including on replay. Neither arguments nor request context select
sensitivity or session renewal. Each side supplies its own `waitUntil`.
Only the Worker receives the client address, scoped to this call.
A thrown lookup failure stays distinct from a refusal.

Require a signed-in, unexpired, non-operator identity. Check the
registered shard kind and claim or argument binding before loading the
map and again on the owner. Refuse operator elevation. Give the policy
a detached copy and recheck expiry after it returns, before dispatch
or synchronous owner execution.
Send the caller's version on each owner call, even on a warm route.
A different version, rejected credential or changed identity ends this
attempt before a retained result can be served. A transport failure
escapes to the caller. An explicit retry keeps its original client and
mutation id and goes through admission again.

Only the private Worker's one-shot query may omit its logical name.
Use `claimShardOf` on the verified identity for a registered `fromAuth`
query or the [per-function HTTP rule](../../packages/runtime/src/shard-name.ts)
on the supplied wire arguments for an argument binding. For this lookup,
a non-object argument bag fails with `bad_request`, an invalid routing
field with `bad_shard` and an absent field with a missing name. Never use a token
hint, document id, default value or the only installed tenant to fill a
missing name. Check the installation and generation before policy admission.
An explicit name must agree with the binding. Carry the resolved name through
a refresh and require it again at the receiver, which independently verifies
the credential and binding. A mutation still requires its original logical
name, so a later change of organization cannot redirect a duplicate.

When the installed app declares `admitShard`, each private Worker query
and mutation requires a trusted HTTP request, environment and execution
context. Capture the address and origin before awaiting verification. Supply
the same address to verification and to [app admission](../../packages/runtime/src/organizations.ts).
After verifying the logical binding and peer policy, ask the app once
with an isolated identity, the logical name and the ordinary HTTP inputs.
Require exactly `true` and check expiry again. A refusal (`shard_refused`),
organization lookup limit or thrown error stops the attempt before the
map cache. Preserve the limit and thrown error for the HTTP adapter.
The app can itself make an organization lookup. Count that separately.

A route refresh is part of the same attempt. A caller retry, including a
retained mutation, must pass app admission again. Never forward the request
context to an owner or repeat the app hook there. The owner still checks
credentials, binding and its own policy independently. Keep the trusted
Worker installation scoped to one environment, as for ordinary organization
lookup caching. The build version must change with the app hook.

The [local fixture](../../packages/runtime/test/range-provision.test.ts)
installs the peers after provisioning and uses real workerd stubs with
synthetic credentials. One directory lookup serves five owner calls
including a lost reply, a later edit and a replay after claims refresh.
The fixture also revokes a session between peers and refuses a replay
at the owner. Only the test Worker binds the object class. Use only
repeatable verifiers that return the same identity across a delivery.
A checker that consumes an API key use on each verification could charge
twice. Production needs a way to account for such uses, handle identities
with a fresh expiry on each lookup, connect live revocation, distribute
publications and handle deployment retries.
Public routing remains open. This trace gives no fleet cache hit rate or
cost for a verifier that needs another object.

#### Private HTTP point queries

The private Worker's [`fetch`](../../packages/runtime/src/range-http.ts)
accepts a signed-in POST for an installed point query. Use `/api/query`
with `{fn, args?, shard?}` or `/api/query/<fn>` with the argument object
and an optional logical name in `?shard=` or `x-ember-shard`. Reject extra
envelope fields and conflicting selectors. Reuse the [ordinary HTTP helpers](../../packages/runtime/src/http-call.ts)
for bearer extraction, the 1 MiB body limit, tagged JSON and failure reporting.
Construct a fresh call with the installed generation and Worker clock.
Only the registered binding may supply an omitted name. A successful reply
contains the tagged result in `{ok: true, value}`.

Check the routing argument for a scalar even when a shard is named.
Reject invalid inputs before routing. Report a refused credential as 401,
a policy refusal as 403 and the organization lookup limit as 429.
The owner returns an explicit refusal code across RPC because workerd
does not preserve exception subclasses. A refusal never triggers a
map refresh or counts as a cache hit. Preserve
the verifier's own rate limit. A thrown admission hook is a service failure
even if its error code matches a caller mistake. Keep diagnostics on the
Worker and send a fixed message. If a refreshed map still fails admission
with `WrongRange`, return 503 with `Retry-After` and `no-store`.
Never fall back to an ordinary shard.

For a query that throws an `AppError` inside the admitted read, let the
guarded turn unwind. Use the [ordinary error limits](../../packages/server/src/answer.ts)
and send a distinct `QueryError` reply. The Worker reconstructs the app
error for the direct caller. Over HTTP use 400 like the ordinary query
endpoint. Keep `kind: "app"`, the code, message, optional status and tagged
data in the error body. An app code of `WrongRange` never triggers a
refresh. On the first owner, both a direct `.within` child query and a
parent's synchronous `ctx.runQuery` of that child execute inside the same
error boundary. The child can raise an app error after reattachment.
Inconsistent placement stops the read as a storage failure. Neither a
credential check nor a policy hook can return app data through this path. Other exceptions keep the generic failure response.
Check these distinctions across [workerd RPC](../../packages/runtime/test/range-provision.test.ts).

The private owner sends `RangeRefused` only after a guarded read or
mutation unwinds. Each guard keeps its first refused operation outside
savepoints. The final check tests SQL first, then point access. It builds
a fresh error from the stored operation. For a reportable refusal,
[`refuseRange`](../../packages/server/src/range-refusal.ts) records the code
and operation in a WeakMap keyed by that fresh error. The owner looks up
that key after rollback. A handler that catches a refusal, even during id
allocation after a failed scan, gets an unmarked error. Editing or rethrowing
it in another call cannot supply a refusal to the Worker.

A root parent's stored token must agree with its id before the guard tests
the stored token against the interval. A mismatch is a storage failure even
when the stored token points to another range. Raw SQL carries
`SplitSql` with the SQL entry point. A nonlocal id, scan or aggregate carries
the private code `RangeCoordinatorRequired` with the operation. Until #227,
#229 and #230 provide those paths, stop the call. A refused mutation leaves
neither its writes nor a retained result. Both HTTP operations return 400.
These refusals earn no cache hit and trigger no map refresh. Inconsistent
placement, draw exhaustion and other internal failures stay private.

#### Private HTTP point mutations

The same `fetch` entry accepts a signed-in POST for an installed
mutation. Use `/api/mutation` with `{fn, args?, shard}` or
`/api/mutation/<fn>` with the argument object and a logical tenant in
`?shard=` or `x-ember-shard`. Require the name even for a claim-bound
mutation. Apply the same body limits, scalar routing checks, admission
and tagged success format as for reads. A missing or unsupported point
in a required id argument fails before routing. A registered function
without an id can use its mutation home.

For each POST, the Worker allocates a fresh UUID encoded as a string
mutation id, a seed and a timestamp. Use an empty client id, which a
[socket hello](../../packages/runtime/src/protocol.ts) cannot supply.
Only an explicit pre-execution `WrongRange` allows one more delivery.
Keep all fields unchanged through that refresh. Two identical POSTs
are separate writes, even if the first answer went missing. A thrown
owner RPC can follow a commit. Report a platform failure with unknown
outcome, even if the exception resembles a credential refusal. Never
resend it automatically. Only an explicit credential rejection can
authorize the client's token retry.

After rollback an admitted mutation may return `MutationError` with
the same application error limits as a query. An application code named
`WrongRange` is final. A refused or aborted turn retains no answer.
A raw null from the outcome check is an internal refusal. Only the
encoded string `"null"` means a successful null result.

The [HTTP client](../../packages/client/src/http-mutation.ts) reports
`outcome: "rejected"` for a system `RangeCoordinatorRequired` on 400
with `ok: false`, a string `error.message` and the owner's operation
(`nonlocal id`, `scan` or `aggregate`). A gateway can return incomplete
JSON after commit. The client's fallback message cannot establish a
rollback. An incomplete refusal or unknown operation leaves the outcome unknown.
An application error using the same code keeps its app kind and payload.
Earlier clients report the system refusal as unknown and send no extra
POST. After a lost answer, reconcile the effect before resubmitting.
The [client simulation](simulation.md#6-what-each-protocol-adds) checks rollback and
commit against SQLite across the private Worker.

The private Worker chooses the registry by URL path before reading the body.
It shares the [app origins policy](../../packages/runtime/src/origins.ts)
on query and mutation paths only. With origins configured, the Worker handles
OPTIONS before authentication or lookup. The headers apply to errors as well.
A listed page can read the 404 for `/api/query/batch`, so the SDK can send
the individual queries and skip subsequent batch probes. An unlisted origin
gets no read permission. Bearer verification and shard admission still apply.
There is no public mount, batch execution, GET or resumption support. The
[four-owner fixture](../../packages/runtime/test/range-dispatch.test.ts)
checks eight reads and four patches with one directory load and twelve
owner calls across local restarts. Fleet hit rate remains open.

The [Chromium test](../../bench/megatenant/test/points.browser.ts) uses
two loopback page origins and a local Worker with four resident owners.
The unlisted page stops at preflight. The SDK reports an unknown outcome,
so the fixture also checks that the Worker received no POST. The listed
page can read a credential refusal, fall back from one batch probe and
read back each patch. The test compares the SDK results with each owner's
SQLite rows and handler counts. Run `bun run test:browser` in
`bench/megatenant` with Playwright Chromium installed.

#### One Worker for several tenants

Install a fixed list of trusted first-owner publications in the private
Worker. Reject an empty list, duplicate logical names, invalid names and
unpublished or incompatible journals. Each object serves exactly one
publication. Both sides reject a request outside the installed scope.
The directory and the owner still check their own durable records.

One Worker instance shares its compiled placement plan and a single
[map cache](#one-map-and-one-admission-rule) across all registered calls.
Choose the publication by logical name for each directory load and each
owner delivery. Concurrent calls to one cold tenant may share its fill.
Credentials, admission decisions and answers remain local to each call.
On a deployment or publication change replace the instance. Eviction
removes only a cached map. A cold lookup must prove the same publication
again and cannot start creation.

The [workerd test](../../packages/runtime/test/range-provision.test.ts)
uses two directories and two owners with synthetic catalog acknowledgements.
The same document id, caller, client and mutation id produce independent
effects. Two concurrent callers sharing a cold lookup receive their own subjects.
The first nine admitted calls use two directory reads and nine owner calls.
A separate test with 257 simulated tenants verifies eviction at the 256-map
limit. The installed publication list itself takes space proportional to
the configured tenants and is outside the map budget. Distribution of trusted
publications at scale and the fleet cache hit rate remain open.

The [fixed-map transport](../../packages/runtime/src/range-rpc.ts) can
also serve a list of tenants. Use one placement plan and one point mode
(roots or groups) across the list. Each tenant has its own generation,
cuts, owners and stamp. Reject duplicate logical names even across
generations. Each object, inspection digest or stamp lookup requires exactly one
tenant. The full installed maps are trusted configuration outside the
cache budget. This fixture cannot load a fleet inventory on demand.

For a new HTTP call, derive or check the logical name against the caller
before looking up its installed generation. A direct RPC always supplies
its original generation, even with an HTTP admission context. Reject
a mismatch before delivery. The [workerd case](../../packages/runtime/test/range-dispatch.test.ts)
uses two four-owner maps at generations 1 and 7 with reversed owner numbers.
The same document, actor, client and mutation id yield independent results.
A claim mismatch gives the same refusal for an absent tenant as for an
installed one.

#### Counting private Worker calls

Read `worker.metrics()` on the installed private Worker. Each snapshot
copies two sets of counters, one for queries and one for mutations, with
no tenant, function, credential or request labels. A replacement Worker
starts from zero. The counters are local to this instance and do not
include the separate hint reader or verification RPCs.

- `calls` starts at the first map lookup. A refusal before routing adds
  nothing. An initial directory load increments `loads` even on failure.
  A caller waiting on an existing fill increments `joins` instead.
- `hits` counts a resident map that produced a usable first answer.
  A retained mutation result qualifies. A refusal, lost answer or stale
  route does not. A query returning the encoded string `"null"` still
  answered. For a drained trace divide `hits` by all `calls`, including
  cold starts. Do not infer hits from the number of directory reads.
- `refreshes` counts first WrongRange replies. `refreshLoads` counts
  new reads they start. Concurrent refreshes can share one read.
  `loads + refreshLoads` counts directory fills initiated, including a
  failure before reaching the directory. `ownerCalls` counts attempted
  owner RPCs, including retries and lost replies, after obtaining the stub.
- `lastRanges` is the width of the last validated map observed by that
  operation kind, initially null. It cannot describe every tenant on
  a shared Worker.

In the two-tenant trace above the five queries start two loads, join
one and get two hits. The four mutations get four hits. All nine make
one owner call each. In the separate [four-range trace](simulation.md#6-what-each-protocol-adds)
seven calls yield five hits, one initial load and one refresh. These
are accounting checks. Fleet measurements, per-tenant range counts in
`ember dev` and cross-range share remain open.

### When the catalog can admit a first creation

The [catalog model](../../packages/runtime/test/range-catalog.test.ts) refines step 2 above.
It covers the decision inside one bucket for a fixed kind, schema and layout. It does not
authorize a rollout. [Catalog recovery](catalog.md#43-directory-generation-ember-shards-directory-reregister)
can rebuild a missing row. Neither the layout incarnation, a generation bump, a cleared loss
warning nor a successful ordinary registration proves that a logical name is free.

1. Before allowing first creation, exclude every old writer, including rollback versions and
   in-flight work. Keep that exclusion in force. Require a new namespace with known history or
   a verified upgrade and inventory. If earlier data might have disappeared, stop. During this
   rollout pin a unique storage UUID for each eligible bucket outside that bucket. Bind the
   permission to the environment, layout, bucket number, storage UUID and kind. A retry uses
   the original target. Never issue a new permission by reading the current UUID after a timeout.
2. Probe the old physical shard named by the logical tenant before an ordinary boot could
   initialize it. Only a proven pristine object is eligible. Existing uncatalogued storage,
   a stopped guard, an unknown outcome or an unverifiable name requires recovery or upgrade.
   This check remains valid across the next RPC only because old writers stay excluded.
3. The model keeps a separate reservation in the bucket for each name of the enrolled kind.
   A registration row can disappear without a bucket reset. Include pre-existing names in
   the verified inventory. An ordinary registration reserves its name against first creation.
   Keep the default path for unenrolled kinds. [Local storage prototypes](../PERFORMANCE.md#catalog-reservations-for-split-tenants-225-local)
   measured 214 bytes per name for compact pairs and 440 for text, at the median. Dictionary
   integrity and rollout eligibility remain open. [Mixed bucket experiments](../PERFORMANCE.md#mixed-catalog-buckets-225-local)
   also compare two self-contained copies. At 10% split names, separate tables preserve
   the registration format for 1.97 extra bytes per logical name over a nullable column.
   A separate claim row still needs its matching registration and reservation. Stop on
   any missing part. Neither experiment covers enrolling a kind with existing names.
4. After occupancy and any other waits, check the permission and read both records inside
   the guarded registration transaction. When both are absent, insert the registration and
   its reservation for the exact creation key together. Replay only a matching pair. Refuse
   ordinary names, conflicts and a missing half, even for the original caller. A delayed
   ordinary registration can win the race before this transaction. After it, reports, imports
   and re-registration must preserve the winner. Rebuilding an ordinary row cannot recover
   a missing creation key. Send success only after commit. Never treat the preliminary read
   used for admission control as the final check.

A reset bucket has a new storage UUID and no permission. An old rollout message must fail
even if #218 has already reconstructed the same layout and rows. Stop new grants there.
A reply committed before loss can still reach the original journal. A replacement journal
cannot use it. Losing a reply along with the bucket can leave an operation blocked. Require
explicit reconciliation before issuing any new permission. Automatic re-enabling could admit
a second tenant after both the directory and the bucket disappeared.

With the heavy lock, run `bunx vitest run test/range-catalog.test.ts test/range-creation.test.ts`
in `packages/runtime`. The fresh case explores 172 states, including 11 healthy cuts where
discarding all messages and retrying must work, and 18 transitions admitting a delayed reply
after bucket loss. Either of two attempts can win, never both. The model allows one loss of
each store in either order, one selective loss of a registration or reservation before bucket
reset, a delayed ordinary upsert and arbitrary replay. Ten planted faults cover the boundaries.
The model assumes atomic bucket turns, trusted enrollment and an accurate old-name probe.
It cannot detect erasure of **both** records while the permission survives. Uncertain integrity
requires stopping grants before recovery. The model excludes restore, a second rollout and
changes of schema or layout.

**Internal admission check.** The model runs the same `catalogClaim` as the simulator.
The receiving bucket must obtain its own environment, layout, bucket number, storage UUID,
kind and schema locally. Read the permit and both records again after occupancy, inside
the final transaction. An absent row is explicit. Never map a read error to absence.
The decision permits insertion or exact replay. It cannot acknowledge a write.

`probeLegacyShard` checks the old object under its logical name. The caller must supply a
trusted scope and keep old writers excluded. This read-only SQLite check refuses even empty
guard tables on the old object. Only the new directory and owner have a reason to retry
their own interrupted guard setup. A pristine result proves neither historical absence nor
fleet exclusion. Ordinary boot dispatch, recovery and authenticated transport
remain open. No public caller may submit a probe or permit.

### Bucket enrollment

[Internal turns](../../packages/runtime/src/range-enrollment.ts) require an already adopted,
open bucket. They check the local role, layout, stored root identity and guard history.
Preparation writes one storage UUID per bucket lifetime and a pair of records per kind in
the existing guarded metadata. The immutable preparation and the pending or enabled state
both name the UUID, kind and schema. A missing half blocks even a replay of preparation.
A separate turn enables only the exact target pinned by the issuer. An exact retry of
either turn writes zero rows. After occupancy, read the enabled scope again in the guarded
claim turn before the first write. Require a closed guard and read its durable history
even if boot reported no interrupted writes. A deployment change, a different root identity or a closed bucket stops use.
A bucket reconstructed with the same layout needs a new identity and cannot consume the old pin.

There is no rollout command, RPC, automatic preparation or change to ordinary boot.
The caller still owes proof of eligibility, writer exclusion, inventory, an external durable
pin and an authenticated local deployment. Never retry by discovering a new target.
An uncertain history, including the loss of both records for a kind, requires operator
reconciliation. These turns do not handle a schema change, a restore or a second rollout.

### Who may issue the first permission

The [issuer model](../../packages/runtime/test/range-issuer.test.ts) checks the other side
of bucket enrollment. Its scope is a single rollout of one kind in one bucket. No issuer
runs in production. The model assumes a trusted store outside the bucket, independent
inventory evidence, authenticated replies and continuous exclusion of earlier writers.
It does not establish those prerequisites.

1. Start from an explicitly initialized, open rollout record outside the bucket. Keep
   one record for the deployment, kind and bucket. A missing record has unknown history.
   Refuse to issue anything from it. Neither a local retry file nor the bucket's own
   preparation can distinguish first use from loss of a previous decision.
2. Require a preparation matching the verified inventory's exact environment, layout,
   incarnation, bucket, storage UUID, kind and schema. The evidence must still apply at
   the decision. A preparation alone says nothing about old data or writers. Two
   deliveries may race. Atomically change the open record to the verified target once,
   before sending any enable request. Keep that target immutable even after success.
3. If the decision reply is lost, read the durable record. Retry an open record only
   with valid evidence. For a committed decision, send the stored target unchanged.
   Never discover a replacement target on timeout. The recipient checks its local scope
   and preparation in the enable turn. Record completion only for the pinned scope.
   Different kinds can share one storage UUID.
4. A receipt records a past activation. It cannot attest to the current bucket after
   a reset. Likewise, losing the issuer record cannot recall a message already sent to
   the original bucket. On suspected loss, stop new grants at the deployment boundary,
   keep old writers excluded and reconcile against independent history. Never recreate
   an open record or assume that loss revoked the old permission.

The exhaustive search keeps sent messages available for duplication and reordering,
with at most one bucket reset and one independent issuer loss. It reaches 33 states
with verified inventory. Dropping all messages at each of six intact cuts permits
completion on retry. Two transitions deliver a receipt after bucket loss and one
delivers a committed permission to the original bucket after issuer loss. Unknown
inventory and old writers each reach 12 states without a pin. Nine planted faults
check the decision order, evidence, target, recipient, lost record and receipt checks.
The search checks every outgoing transition from each valid state and keeps a shortest
trace per violated rule. Replacing a committed target with a newly prepared bucket
violates both immutability and inventory checks. If the original activation receipt
was already recorded, the replacement also inherits a receipt without activation.

**Shared issuer rules.** The model and the [simulator](simulation.md) now call
`advanceCatalogIssue` inside a symbolic or simulated update of the external record.
Only an explicit `open` with no target can become `pinned`. Check the deployment and
the authenticated preparation against independent inventory, then copy the verified
scope. A matching activation receipt changes `pinned` to `confirmed`. Exact replays
return the same object to avoid a write. Conflicts and missing evidence return null.

After commit, `catalogIssueTarget` rechecks evidence and returns a copy of the pinned
target only while a receipt is outstanding. The caller must read the committed record
at the expected key, enforce the writer exclusion and supply trustworthy evidence for
each call. A successful decision in memory cannot substitute for the committed read.

Run `bunx vitest run test/range-issuer.test.ts test/range-catalog.test.ts` in
`packages/runtime` under the heavy lock. The backing store, deployment interlock,
inventory procedure, transport and recovery after loss remain open. The model does
not cover concurrent deployments, selective corruption or a second rollout.

### Registry storage experiment

The [local CLI prototype](../../packages/cli/test/range-registry.test.ts) asks whether
the existing #218 registry can store the issuer's first decision. It runs the CLI's
registry client against the fake account and SQLite. Only the fixture creates a table
or an open record. There is no migration, remote measurement or operator command.

Use a single row per project, environment, kind and bucket. Keep the version and
environment identity fixed beside the serialized decision. Bind the identity to
the project, environment, Worker instance hash, shard namespace and directory root.
The storage UUID belongs inside the decision. Including it in the primary key would
let two preparations win different rows. A local file would also let two operators
win independently. A dedicated store would need a separate way to guard against
concurrent changes in the registry.

For a fixed deployment with 32 buckets and no loss history, check these conditions
in the same SQL statement as the read or conditional update.

- Require the original environment identity, current directory lock holder, Worker,
  instance, namespace, root, version, schema, layout, bucket count and incarnation.
- Reject a migration, generation bump, generation map, loss counter or acknowledgment.
  Check the current incarnation's loss rows too. The
  [CLI allocator](../../packages/cli/src/directory-losses.ts) can crash after inserting
  a row and before updating the counter (catalog decision 4b2-6).
- Update only when the prior record still matches byte for byte. Compute the successor
  with the shared issuer rule. Never insert on a miss. After a lost reply or failed
  comparison, read under the same conditions and validate the winner against the
  independent proof before sending. A changed target requires reconciliation.

The fixture deliberately races two conflicting inventory observations. In both orders
exactly one target survives. A lock takeover can resume that target. A previous holder
cannot record a receipt. A recreated Worker cannot adopt the old row even if its layout
and deployment are reproduced. Destroy leaves an inert record in this experiment.
Do not automatically delete or reuse a record when the instance changes.

**Internal CLI adapter.** [`rangeDecision`](../../packages/cli/src/range-registry.ts)
uses the same guarded statements. Supply the expected deployment, active lock holder,
independent inventory, writer exclusion and optionally one authenticated reply. Capture
those values before the first await. Require the expected version in the slot and in
the live registry row. Derive the three permitted records in a fixed field order and
compare their serialized bytes. Never repair a missing, mismatched or malformed record.

A load without a reply resumes the current phase. An open record still needs a verified
preparation. Only a pinned record returns a target. A confirmed receipt ends the attempt.
After any conditional update, including one reporting success, read again under the same
conditions. The reply must now be an exact replay. A matching concurrent winner can
therefore finish the step. A different winner, lost lock or unchanged open record
cannot authorize a send. An ambiguous transport failure escapes to the caller. Resume
by reading the original record with the same evidence. No CLI command uses the adapter.
Table creation and slot initialization remain exclusive to the local test.

**Resuming delivery.** `resumeRangeEnrollment` takes a fixed copy of the rollout and
independent proof for one attempt. Its injected transport must address the intended
bucket and authenticate both replies. The [shared driver](../../packages/server/src/range-creation.ts)
first reads the registry. For an open decision, ask only for the bucket's existing
preparation. [Reading it](../../packages/runtime/src/range-enrollment.ts) cannot draw
a UUID, create tables or complete a partial record. Only a committed pin allows an
enable call. Require an enabled reply for that target before recording confirmation.
A late preparation cannot serve as the receipt.

On loss of a reply, resume explicitly with the original independent evidence under
a valid lock. A pinned decision skips the preparation read and repeats activation
idempotently. A confirmed decision skips both calls. It proves a historical outcome
only. The local test couples the fake registry to one SQLite bucket in workerd with
a simulated root. It discards both bucket replies and both committed update replies
in turn. This transport exists only in the test.

**Checking all receipts.** For the first deployment, call
`inspectRangeEnrollment` with the expected rollout, current lock holder,
complete list of kinds and independently recorded storage UUID for each
bucket. Keep all registry, enrollment and catalog writers excluded for the
whole attempt. The adapter builds one immutable scope per kind and bucket.
Pass those scopes and the captured root ID to [catalog inspection](#checking-the-published-tenant-list-against-the-catalog)
through the trusted read-only callback.

Before calling the reader and again before returning its result, count **all**
issuer rows for the project and environment, including stale versions. Require
the exact number of slots. For every kind, read consecutive groups of up to
128 bucket numbers under the same authority checks as enrollment. Require
every bucket and the canonical confirmed receipt for its specific scope.
Together with the primary key this rules out extra slots, including an
enrolled kind omitted from both the Worker and the proposed inventory.
Discard the result on any disagreement or interrupted read.

These passes do not form a transaction with each other or with the buckets.
They cannot detect a change that is reverted between observations, replace
external exclusion, or prove completeness if both trusted history and the
registry lost a kind. The local test uses a fake registry, 32 workerd buckets,
a simulated root and one synthetic publication. No command enables traffic.

**Limits.** The fixture trusts the registry and its writers. The shared database is
already bound to Workers. It cannot serve as independent evidence of fleet exclusion
or protect a decision from another writer with unrestricted registry access. The
directory lock serializes cooperating CLI operations only. Neither it nor a successful
read prevents drift before delivery. Production needs a trusted initialization and
inventory procedure, exclusion of incompatible versions throughout, detection of
registry loss or rollback, authenticated delivery and an explicit recovery policy.
The experiment covers neither a second rollout nor a recovered environment. It leaves
the production storage choice open.

### Physical catalog records

For the preview, keep the #218 registration unchanged. Use two separate bucket tables,
`_ember_range_claims` and `_ember_range_reservations`, each keyed by the same canonical
`(kind, key)` as the registration. Each stores one non-null identity BLOB. No other
kind needs these rows. For a split name, both values contain the same 49 bytes in order.

| Bytes | Meaning |
|---|---|
| 0 | Plan tag 1 for `single-v1` |
| 1–16 | Creation UUID in printed hex order, without hyphens |
| 17–48 | Initial schema digest in printed hex order |

For an ordinary name of an enrolled kind, each value is a single zero byte. A missing
record never means ordinary. Reject unknown tags, wrong lengths, invalid UUIDs and
ambiguous names. Use the key of the row for the logical name. Never derive the initial
schema from a current report or a dictionary entry.

The [capacity comparison](../PERFORMANCE.md#mixed-catalog-buckets-225-local) favors a
nullable column when most names are split. It also grows ordinary rows and requires
altering the shared table. Separate tables avoid that change at the cost of another
lookup and write per new split name. Size the bucket layout before enrollment. At
1B all-split logical names, the projected footprint of separate tables exceeds 10 GB
per bucket with 32 buckets. Neither this projection nor the local experiment measures
the cost of protecting existing ordinary names.

**Admission.** Prepare the tables before enabling a kind. Validate the expected schema
and inventory, including both markers for existing ordinary names, before issuing the
external pin. Never recreate a missing table on lookup. After occupancy, read the permit
and all three records in one guarded transaction before writing. The registration and
claim together represent the logical registration in the admission rule above.

| Registration | Claim and reservation | Permitted identity operation |
|---|---|---|
| Absent | Both absent | First eligible writer inserts all three |
| Present | Both ordinary | Ordinary writer may update #218 metadata only |
| Present | Both match the exact creation key | Replay that creation without writes |
| Any other combination | Including unreadable evidence | Stop and reconcile |

A delayed ordinary registration, import or report fence can win an empty name only
under the same enrollment checks. Once a split creation wins, these ordinary operations
must refuse that name, even when one of its records is lost. Check every affected name
before writing a batch. Check standalone ordinary reports separately, before applying
the report sequence rule. Only a complete ordinary triple permits a metadata update.
A newer report cannot insert a name, update a split registration or repair damage.
A later split-aware report or re-registration must verify ownership before changing
mutable metadata. This model does not authorize either. Preserve the default path for
unenrolled kinds.

The first writer commits the registration, #218 accounting and both identity copies
together. Acknowledge only after commit. On reply loss retry the original creation key.
On damage block writes to the affected name and reconcile against independently trusted
inventory and directory history. Loss of all three records with a surviving permit looks
exactly like an unused name. If that is possible, stop grants for the kind before recovery.
Neither an empty scan nor a report proves that the name can be reused.

**Model evidence.** The [physical refinement](../../packages/runtime/test/range-catalog.test.ts)
checks 324 decisions for a fixed name and valid permit. It crosses three registration
states (absent, present, malformed), six states of each identity copy (absent, ordinary,
either creator, stale schema, invalid) and three writers. Only three inserts and three
replays are legal. The [server](../../packages/server/src/range-creation.ts) now runs
the physical checks for all 324 decisions. The model supplies the observed registration
and two encoded values. `readCatalogRecords` checks the malformed flag, registration
presence against the claim and the format of each value. A null result stops the turn.
Only an absent row can supply a null input. Treat a failed read or SQL NULL in an existing
row as damage. A decoded pair still requires `ordinaryCatalogWrite` or `catalogClaim`.
Of the 324 cases, 50 reach `catalogClaim`. The faults `infer-row` and `ignore-malformed`
supply a false registration observation. A matching logical pair alone makes the
logical rule accept a replay in both cases. The separate ordinary report check accepts one of the 108 images.
Another 135 cases cross the three writers at each of five cuts with a second writer and
a retry. Seven faulty interpretations, checking only registration for reports, torn
writes and early replies must each fail. The cuts assume a working transaction guard.
The [simulator](simulation.md) checks raw identities and accounting after losing a write
before flush and losing a reply after flush.

**Internal storage.** First preparation creates [both tables](../../packages/runtime/src/range-catalog.ts)
together with the bucket UUID. A pre-existing table blocks that creation. Every later
preparation, enable and permit read checks their definitions. A missing or changed table
blocks the bucket. Stop and reconcile before proceeding.

[DirBucket.claimRange](../../packages/runtime/src/directory.ts) takes the layout from
the local deployment snapshot. The caller supplies the catalog generation and the
authenticated legacy probe. That generation is independent of the range map generation.
The bucket uses the [#218 admission window](catalog.md) shared with ordinary traffic.
An existing row counts against the re-registration limit (800 calls/s), a new name
against the first-registration limit (950 calls/s). A busy answer carries the retry
delay. A creation retry cannot advance a recovery generation.

Check eligibility before requesting occupancy. If the bucket does not hold the group,
share #218's root call for the same kind and layout. Only an open answer from the
original root can authorize a new hold. A lost reply can leave the root with a group
the bucket has yet to record. Retry the insert-only occupancy call on the same layout.

After all waits, check the permit and three records again inside the guarded transaction.
An ordinary registration or another creator can win in the meantime. A first insert
saves the held group, registration, both copies, counters and aggregate debt together.
A replay requires the durable hold, returns the same acknowledgement and writes zero
rows. Never turn a prior replay into a new insertion after loss. A missing hold on a
registered name requires reconciliation. The [workerd sweep](../../packages/runtime/test/turn-guard-objects.test.ts)
cuts preparation, both first and previously held group claims and an ordinary import
at every write.

**Ordinary writers in a configured bucket.** Use the same local snapshot for both kinds
of writer. A missing kind cannot claim a split name. Without a range deployment the
bucket runs the existing #218 path with no identity lookups. For a configured kind,
check the enabled permit and every name inside the final write transaction. Refuse a
pending permission, a conflicting identity or an incomplete triple with
`DirectoryMismatch` and reason `range-identity`. A failed read or invalid enrollment
stops the turn. Keep #218 admission and shed accounting, including a watched failure.

An ordinary first registration, fence or import writes both markers once per distinct
new name. An import can contain both configured and ordinary kinds. Check the entire
batch before any marker, including whether an occupancy reply would replace the root
or close the bucket. A closed bucket may reopen on a held group only when the answering
root matches the stored identity, even if the layout is unchanged. A standalone report
needs a complete ordinary triple even when its sequence number is newer. A configured
bucket also refuses the migration abort wipe.

Only tests and simulation supply this snapshot. Production boot still needs a trusted,
complete deployment on every writer before enrollment, including after restart. Omitting
a kind from the snapshot leaves its ordinary path unprotected. No RPC invokes the split
claim. Inventory, the issuer, writer exclusion, authenticated delivery, alarm scheduling
and recovery are still required. Never enable a kind on a live bucket
with these internal calls alone.

### Resuming explicit first creation

The [internal driver](../../packages/runtime/src/range-provision.ts) runs in the tenant's
directory. Its caller must keep the same trusted deployment pin and exclude old writers
throughout the attempt and its retries. A lookup miss never starts this flow. During
`claim`, probe the old name again on each attempt and require the pinned scope.
The bucket validates the proof and registration. Return a refusal to the caller with
its retry delay intact. Never spin on backpressure or transport failure.

Before applying a reply to the latest journal, require that it would advance the exact
request sent. A delayed stage reply cannot answer an activation request. A matching
reply that another caller has already applied is harmless. Restart at the saved step
after a lost reply. Once published, return the map without contacting any peers.
The [local workerd test](../../packages/runtime/test/range-provision.test.ts) drops
replies from the #218 root, the bucket and both owner steps. Test callbacks supply the
transport. This introduces no remote entry point or additional write transaction.

## Ids, groups and storage

The routing unit is the **assigned** 16-bit token of a [group](within.md#3-what-splits-archives-and-imports-may-rely-on).
Store it with the row before any cut. A root starts at `groupToken(id)`, never a timestamp interval. For a new
root without an id argument, the home token is the top 16 bits of `stableHash` over the length-delimited
logical shard, identity, client id and mutation id. Use an equivalent stable invocation id for internal calls.
For each of the four strings write its decimal length in UTF-16 code units, a colon and the string itself.
Concatenate the fields in order. Use the same identity key, client id and mutation id as dedup, including
the empty client id and internal call markers. Use the serialized wire id (`qidKey`) for a socket and
the original dedup key for an internal RPC. For `org:a`, `person`, `web` and numeric wire id `42` the
input is `5:org:a6:person3:web2:42` and the token is 29164. String id `"42"` ends in `4:"42"` and gives 39492.
That token travels with the dedup outcome, even if a later split separates it from a row it created. On a
retry always check the original home first. The owner generates native root ids by drawing deterministic
candidates until `groupToken(id)` lies in its interval. Keep time and seed fixed during speculative reruns.
Bound the work per turn and abort before effects on exhaustion. Measure the cost for skewed and uniform
maps at 1 to 1,024 ranges. A declared id argument takes precedence over the new-root rule.

For a root interval at most 2,048 tokens wide, the [allocator](../../packages/server/src/range-ids.ts)
can reuse one byte buffer after the first miss. Schema prefixes and ULID digits
are ASCII. Keep the prefix, separator, timestamp and microsecond slot. Each
new candidate consumes the two displaced random digits and the next 14 digits
in the same order as `makeIdMicros`. Hash the complete bytes with the same
MurmurHash3 function as `groupToken` and construct the string only on a hit.
For non-ASCII inputs keep the original generator. The first match, draw
budget and subsequent random stream stay identical. This saves CPU on misses
and leaves the probability of exhaustion unchanged.

A child inherits the stored parent token. For split-aware ids keep the prefix, ULID alphabet, 48-bit time and
10-bit microsecond slot. Use 16 of the remaining 70 bits for a child token, leaving 54 random bits. For a child
id allocated before a callback supplies the parent, use the provisional token as a hint and check the actual
parent in the transaction. A supplied id stays unchanged, including ids bound into encrypted data. Exact id,
table, age, skew, archived-id and collision checks still apply. A collision never overwrites another document.

The zero-based ULID digits 0–9 encode the time and 10–11 the microsecond slot. Put the assigned token
in digits 12–14 and the high bit of digit 15, most significant bit first. Leave the low four bits of that
digit and digits 16–25 unchanged. Only new ids use this encoder. For the initial child lookup use the
existing `parseId` syntax check, even when a legacy ULID lacks a valid microsecond slot. The engine's
checks for supplied ids still apply independently.

**No magic bit pattern identifies an old id.** Define a deterministic initial locator for every id. For roots use
`groupToken(id)`. For children use the token bits if parseable, otherwise the hash. Before activation place a
durable forwarding entry at that locator for every exception, including imported, callback and old optimistic ids.
The entry points to the assigned token, never a physical object. Keep it through deletes and moves. A hit or a
validated local miss at the locator is authoritative. A forward refreshes the map and id hint together. A cached
hint must reach an owner that can prove the placement, including on a miss, or return to the locator. Cache only
positive hints. The asynchronous [#248 index](routing.md#8-what-others-may-build-on-and-what-stays-out) can
prefetch a candidate. A delayed, empty or stale index cannot authorize absence, a duplicate insert or a write.

The internal static point reader tries at most one candidate, the original locator and one assigned
token, in that order. Only a verified hit can end the candidate probe. A refusal at any hop consumes
the read's single directory refresh and restarts at the locator. The locator can prove absence or
return one forwarding token. An empty lookup at a forwarded owner needs durable evidence of deletion.
Without that evidence, or on a second forward, fail the read. A timeout does not authorize replay.
Only the receiver can establish these facts inside guarded admission. Static tests supply those
observations. The single-owner path below stores local forwards and deletion evidence. Remote
reservations, cross-owner proof and a live #248 candidate source remain open.

Keep up to 32 positive hints per immutable map, keyed by physical table, exact id and initial token.
Skip caching when table and id together exceed 256 UTF-16 units. Replacing the map discards access
to its hints, even for late responses. No mutation consults the reader.

For a new exception whose locator is remote, reserve the id there durably **before** a commit. The reservation
names the token and operation id. Until decided, readers join the decision at that owner. A lost answer is
resolved by its durable outcome. Never clear on timeout alone. Such a claim needs the #230 coordinator or an
exclusive import. In the interim refuse the cross-range write before commit. No separate reservation for a
native local id. With `onDelete: "none"`, deleting an intermediate parent leaves descendants in place.
Reattaching an orphan or reinserting a missing parent retokens affected descendants and updates forwarding
in the same transaction. A cross-owner change, including rewriting a remote locator, requires #230. Retain
old locator aliases through retries. A cut uses `planCuts` and `rangeOf` and never divides a token.

**Physical rowids are local.** Two ranges may issue the same microsecond. A merge cannot blindly copy those
rowids into one compact table or shift one document's time. For preview use the existing classic table layout
for split tables with full logical index keys, a unique id index and an indexed token. Rebuild rowid references
locally when copying. Preserve exact ids and times, including imported 1/4096 ms times. Enforce #214 against
the logical key. Preserve [format 4's public order](key-format-4.md), including the id tiebreaker, read sets,
wire and cursors. This spends bytes and billed writes to avoid a new compact encoding. Measure the difference
against format 4 with the storage fixture before accepting it. Encoding a range ordinal in the timestamp would
change existing ids, lose precision or bound the lifetime number of moves.

The full-key cost is accepted only for the opt-in preview. See the [engine measurements and SQL control](../PERFORMANCE.md#indexed-roots-in-the-engine-225-local).
The internal storage path currently covers a fresh database with one full-space owner and tables of a single
tenant kind. Creation commits the classic schema, indexed integer tokens and a versioned storage marker
in one transaction. Ordinary engines reject this marker. Reopening checks the logical shard, schema
version, exact table definitions and token indexes before migration. A mismatch stops the open.
Never recreate the database on a lookup failure. The engine binds the root token in the document insert
and keeps it through patch and replace. It refuses imports, upgrades, private SQL, replicas and retention.
This path has no public activation or conversion of existing data.

**Groups on a single owner.** For a [child](within.md#3-what-splits-archives-and-imports-may-rely-on)
the parent check reads the stored token, even if a higher ancestor is gone. A generated child id carries
this token. An insert callback receives an id with provisional random bits before the parent is known.
Keep that id or a supplied one exactly. When the initial locator differs from the assignment, store
the assigned token in `_ember_range_forwards` under the physical table and exact id. The locator
is recoverable from the id. A forwarded delete keeps this assignment and marks it deleted. Returning
to the initial locator clears the exception. Stale hints must fall back to that locator. Contradictory
evidence or a forward that no longer resolves cannot prove absence.

A patch or replacement that gives an orphan a new parent, or an insert that brings a parent back,
updates the affected subtree and its forwards in the write's savepoint. An unchanged token needs no
further descent. Walk the non-sparse parent index in pages of 64 ids and tokens, reading just the last
key of each full page to resume. The token does not participate in that key. Charge the reads and
writes against the transaction limits. Roll back the change if the group cannot fit. Descendant
placement alone produces no document changes or triggers. Reject a write from a getter during an
edit before it can invalidate the row being edited. A builder may still write before it returns its fields.

This representation requires the original locator and the assigned token to be on the same owner.
It must not be used to split those records apart. The #226 transfer and #230 decisions must account
for both before activation. The root-only measurements exclude these extra reads and writes.

### Static point intervals

An internal test path binds a fresh root database to a fixed half-open interval. Its storage marker
includes the logical tenant and both bounds. Opening it under a different interval or as a full-space
group database fails. This prevents a test from treating a changed binding as a completed data move.
It implements no publication, fencing or movement. The recipient must first check the durable binding.

Known native root ids must hash inside that interval before a row or its cached copy can answer.
This also applies to supplied inserts, writes and equality lookups on `by_id`. Scans, plugin searches,
aggregate reads, operator mode and services needing tenant-wide state remain unavailable. Physical
occupancy cannot admit an operator. Require a logical occupancy proof before enabling that path.
A separate, internal engine fixture can create a fresh interval with `groups: true`.
It requires a schema with children and uses a distinct `range-groups-v1` storage
marker, even at full width. The default fixed RPC installation still requires root tables.

For a child, check the embedded locator before a lookup, including a cache hit or
an absent id. Read the row token and forwarding entry through the engine's
[`tx.exec`](../../packages/server/src/engine.ts) in the same transaction.
Both statements count the driver's reported SQLite rows toward `rowsRead`,
including on a document cache hit. Neither lookup delivers an application
document or increments `documentsRead`. Require a consistent [local proof](../../packages/server/src/range-placement.ts)
and check the assignment of every forward, even a tombstone, against the same
interval. Never turn a remote or contradictory answer into a local miss.
Use the same checks for a supplied id, parent lookup, cascade, restrict and
subtree reassignment. Check a root parent's stored assignment against its id
before using it to place a child. A generated child takes its parent's token.
When a builder needs an id first, draw by child locator from the shared candidate
budget. Keep a local forward if its eventual parent has a different token.

These local checks rely on fresh creation and immutable bounds. They cannot
establish completeness after copying a subset of a group. Cross-owner placement,
import, changes to an existing binding and online movement remain unavailable here.

A refusal survives catches and nested savepoints. A late access from a result getter also invalidates
the call. A refused mutation rolls back its writes without discarding unrelated batch items.
Only a refusal before dispatch of the handler can trigger the router's stale-map retry.
Generated roots share an explicit experimental allowance of 1 to 32,768 candidate draws per call.
Exhaustion aborts the call. This cap does not solve the [narrow interval case](../PERFORMANCE.md#generating-a-root-id-in-its-assigned-range-225-local).

The local four-owner test uses workerd storage and callbacks for transport. It alternates 100 direct
reads and 100 patches, changing one epoch before a patch. It checks every callback and the final
values. The full suite, production RPC counts and cache measurements below remain open.

### Registered mutations on fixed intervals

For a fresh, static root-only fixture, install the same complete map and
[placement plan](#first-owner-placement-across-deployments) independently
on both sides. The [installation](../../packages/runtime/src/range-fixed.ts)
hashes the format tag, logical name, generation, placement digest and
ordered triples of lower bound, upper bound and physical owner. Store this
stamp in each fixture binding during setup. A map version or epoch change
does not change the stamp. An owner reassignment anywhere in the map does.
No fixture may replace the stamp on retry or reconstruct it from an incoming
request.

After logical authorization, check the selected owner and bounds against the
installed map at both ends. A different cut or owner stops the call.
The guarded turn validates the durable binding including the epoch, then
checks the stored stamp and the caller's registered shard constraint before
reading a retained result. A stale epoch can cause one directory refresh.
Only a new local effect reopens the exact fixed interval to run the registered
handler. Use the invocation time and seed, the owner clock for retention,
and the existing 32,768-draw ceiling for all generated roots in the turn.
An id-less mutation still retries at its original request home.

The [workerd fixture](../../packages/runtime/test/range-dispatch.test.ts)
loses a committed reply, edits the document again and retries after an
epoch change on each of four owners. It checks generated ids, rollback on
nonlocal access and replay refusal under a changed installation. The guard
sweep cuts a generated insert and its answer at every write. Only test
fixtures install static bindings. This assumes immutable requests, intact
storage and a single fresh installation per generation. No restore, live
move, public dispatch or multi-owner child placement is implied.

### Private RPC on fixed intervals

The local fixture installs one complete map per tenant on the Worker,
directory and owners. `fixedRangeRpc` shares the [private transport](#private-first-owner-rpc)
and its bounded cache between registered queries and mutations. Each
delivery repeats credential verification and logical authorization on the
owner, including retries. The directory compares the deployment and stamp,
reads the stamped header with the complete map and checks every interval
and owner against its installation. An unrelated reassignment must also
stop a fill. These checks permit epoch and version changes within one
generation. The selected owner repeats the stamp check inside the guarded
turn even for a warm query.

Only a stale route refusal permits the one refresh and retry. Treat a
different installation as an error. Stop the fixture and check its
configuration and durable records before serving again. Never restamp a
live owner to make a retry succeed. Only fresh fixtures use this path.
It provides no public enrollment, migration or online movement.

To serve native children, explicitly install `groups` on every peer. Require
a schema with at least one child and bind the same map and placement rules
under `fixed-groups-v1`. The default `fixed-roots-v1` stamp stays byte-for-byte
compatible. Neither the wire call nor a full-width interval selects the mode.

Both peers route on the first declared id. For a child this is its original
locator, even after reattachment. Inside the guarded turn the owner verifies
the stamp before any result lookup. For a query or a new mutation, also
[check the child](../../packages/server/src/range-groups.ts) before calling
the handler, even if it ignores the argument. Require the locator and any
forward, including a deletion, in the same interval. Inconsistent evidence
or a remote assignment stops the call without a directory retry. A retained
mutation result survives a later change of parent. The engine repeats its
[point checks](#static-point-intervals) on every actual access.

### Binding the private objects

The [bound Worker](../../packages/runtime/src/range-rpc.ts) receives a
dedicated namespace from the deployment. It uses the logical tenant for
the application, schema and environment location rules. The [stub](../../packages/runtime/src/stubs.ts)
derives the physical directory or owner name from the admitted target
and verifies that the router chose the same name. The existing Worker
counters include these calls. No singleton or ordinary shard is involved.

Each object starts with one installed publication or fixed map and an
independently configured role. Match the target to that installation,
then compare the local object id to the namespace's id for the expected
name. Also compare the name if available. Never rely on the name alone.
Run the transaction guard check before serving either role. A partial
write must leave the guard evidence intact and stop the object for
recovery. A role mismatch requires correcting the deployment. No lookup
creates or repairs a record. Directory peers expose only map reads
and owner peers only application calls on the data path. Both support the
private [deployment diagnostic](#inspecting-a-private-deployment). Each call still verifies its
durable records inside admission.

The [four-owner workerd test](../../packages/runtime/test/range-dispatch.test.ts)
reuses the runtime app's send, edit and remove handlers with a dedicated
channel-keyed table and a point query. It inspects every store and replays
the original insert after deletion. It also checks `SplitSql` for the
app's grouped SQL query alongside the ordinary suite's success case.
The full forced suite remains open. It needs public routing, merged
subscriptions and atomic multi-owner mutations. Only test deployments
supply this namespace and trusted role configuration.

#### Reopening after eviction

Use a fresh [role index](../../packages/runtime/src/range-object.ts) per
deployment and namespace. Build it locally from the trusted installations.
Each installation supplies one published tenant or one fixed map. Derive
both directory and owner ids with the same namespace as the caller.
Reject an empty list or a repeated physical id before caching any entry.
In particular, two deployments of the same logical tenant cannot share
the directory, even if they assign different generations to the owners.

On each construction, find the role by the local id and run the full
[boot checks](#binding-the-private-objects) again. The object holds its own
peer and storage driver. Only role definitions and their installed
configuration can be shared. A fresh isolate can rebuild the index without
the previous instance, an RPC argument or stored routing metadata. A
missing role stops construction. A missing or mismatched record cannot
authorize a call. Correct the configuration or recover the original store
before trying again. Never initialize a replacement on a cache miss.

Building the index takes time and space proportional to the configured
objects. It is separate from the evictable Worker map cache. This is a
private fixture with a fixed list of installations. Live distribution
and replacement of trusted configurations remain open.

### One-shot native root queries

After logical admission, the internal [query dispatcher](../../packages/runtime/src/range-query.ts)
binds one public application query to its registered argument shape. Both ends validate the
whole input. Require a native point of the admitted shard kind. A fixed interval accepts a child
only under the [group installation](#private-rpc-on-fixed-intervals). Imported ids and #248 hints
need separate proof. Never substitute a later id.

Snapshot the function, tenant, generation, tagged arguments, time and canonical identity
before awaiting the map. The receiving side must supply a separately verified identity for
that logical request. Compare detached inputs with the runtime identity encoding. Preserve
dates and undefined values. Refuse sparse arrays and values such as maps that have only
isolate-local tags. Recompute the exact token even if another token
would reach the same object. Only a pre-execution binding refusal permits one map refresh.
Stop on generation change.

Inside that guarded turn reopen the matching interval with a read-only driver. Run the
application query, including its shard check, even when the document is absent. Its handler
can return an application-specific answer. A nonlocal read still aborts the query. The
four-owner workerd fixture counts callback sends and database writes. A separate
[local RPC test](../PERFORMANCE.md#registered-query-and-retained-patch-on-the-same-cache)
shares one router with retained patches across two successive epoch changes. The per-call
cost of verifying the layout is unmeasured. Public transport, subscriptions and movement remain open.

### Keeping a mutation on its first route

Freeze the placement rules and id-argument selection per function at activation, including table prefixes,
argument order and `.within()` edges. A deploy changing them needs a separate migration which preserves
the prior rules for queued calls and verifies forwarding and dedup. A client never has to remember a physical
owner. The same logical request always starts at the same token, derived from its original wire arguments
or stable mutation identity. For an id this is its **initial locator**, even after a reparent. A positive hint
may bypass the locator for a read only. A write checks for an existing decision at the initial locator before
following a forward. When the two tokens have different owners, coordinating this decision is #230 work.
Until then refuse a new cross-owner effect. Never refuse or rerun a committed duplicate in its place.
Carry decisions by initial token through #226 independently of row location and keep the #1210 ack rule.

At upgrade the old ring and generation tables contain no tokens. Freeze the original shard as a read-only
outcome lookup after draining its writers. Durably flush pending outcomes first. Before allowing a previously
unseen mutation to commit, check that lookup by original identity, client and mid. The Worker can do this
before dispatch, outside D6. The frozen set never gains entries. A lost lookup fails closed and the original
result wins, also for restored offline calls. Keep it until every old retained result has aged through its
full retention window from activation, including ring entries with no earlier retirement date. Fence legacy
traffic from writing the frozen shard. Do not accept stale legacy acks as permission to forget an entry.
Account separately for the extra lookup during this bridge and test a crash at every activation step.

#### First-owner placement across deployments

For a fresh private `single-v1` owner, [compile the mutation registry](../../packages/runtime/src/range-placement.ts)
at each peer. Copy the manifest, verify its version and detach the mutation
argument shapes from the supplied definitions. Hash the format tag, schema version (including prefixes and group
edges) and the effective argument shapes of public app mutations supported by
the adapter. Include even those outside the current RPC allowlist, so changing
permission cannot silently replace an old definition. Sort function names.
Preserve nested field order, union order and refinements. The first complete
match can change which id the Worker sees. Bump the format tag for changes to
the selection, locator or request-home algorithms.

Stage the digest with the copy in the existing guarded binding. Require it
again for a repeated stage or activation. Compare the sender's digest with the
receiver's, then compare the receiver's with storage inside the turn before
looking up a retained result or running a handler. A code version alone cannot
detect both peers changing together. A matching token on one request does not
prove the next request will select the same id. Queries do not choose a retry
home and keep checking the published copy and schema.

This conservative check can stop all private mutations for a change to one
shape, including metadata or a new function. Restore the previous definitions
and retry with the original request. Never rewrite a mismatched binding or
infer a missing digest from the current deployment. Earlier unpinned test
owners cannot reopen. No ordinary data uses this binding. This digest can
detect a change but cannot reconstruct the old definitions. The [workerd case](../../packages/runtime/test/range-provision.test.ts)
reverses child and parent ids, checks the changed token and verifies replay
after rolling back the definitions.

#### Checking a candidate installation

Before directing traffic to a new private `single-v1` build, check each
role locally against one trusted publication. The [candidate](../../packages/runtime/src/range-rpc.ts)
uses the same immutable placement plan as its handlers. Both checks verify
the physical id, optional name and transaction guard just as on boot. A
directory check requires the original published journal, header and sole
entry. In one read transaction the [owner check](../../packages/runtime/src/range-owner.ts)
requires the serving copy and placement digest, reopens the original
layout without repairs and inspects both generations of retained results
on the owner clock. It never rotates a table or invokes an application
handler. The workerd tests inspect SQL writes on success and refusal.

For [fixed roots and groups](#private-rpc-on-fixed-intervals), install the
same trusted candidate map in each check. Verify the metadata table definition
on both roles so a duplicate key cannot hide a conflicting record. Require the directory to match
its version and every epoch in addition to the stamp, owners and bounds.
For each owner use the first token of its candidate interval to run the
ordinary serving check. In that turn verify the installation stamp, open
the exact interval with a read-only driver and inspect the outcome tables.
Group installations also require the forward table. Repeat for every
role returned by `targets()`. A renewal can invalidate the candidate while
normal traffic keeps working. In that case obtain a current trusted map
and check all roles again. Never use a cached route to certify a deployment.

A failed check stops rollout. Correct the candidate definitions or recover
the original store before checking again. Do not restamp storage. A pass
only describes one role at the time of inspection. It cannot certify the
contents of individual rows, cover other objects or replace later admission.
Earlier definitions and a migration plan are still needed for incompatible
upgrades.

#### Inspecting a private deployment

The [deployment check](../../packages/runtime/src/range-object.ts) takes a
trusted list of single-tenant installations and the private namespace.
For a shared Worker, pass the transport's `installations` function to
`rangeBoot` and its `installations()` result to `inspectRangeDeployment`.
Both use the same configured publications or fixed maps as the Worker.
This avoids maintaining another tenant list. Each call returns a new
list in configuration order. The roles share compiled handlers and
placement rules. Each tenant has its own inspection digest.

On boot, require the target to resolve to the role's original binding.
On delivery, resolve the request's logical name and generation again.
Reject a different binding before the owner verifier or admission hook
runs, even if the other tenant exists in the shared registry. This
refusal cannot trigger a map refresh. Physical routing and durable
admission still apply to calls within that binding.

The check builds the same role index as the object constructors. Reject an empty list
or duplicate physical id before contacting any object. Walk the index in
order, with one outstanding call at a time and no route cache. Each
`inspectRange()` takes no arguments. The receiver repeats the local check
above on its installed role, even on a warm object. Only then does it return
its physical id and a digest of its own installation.

Compare both fields with the caller's expectation. The digest covers a
format tag, the trusted build version, mutation placement, sorted query
and mutation allowlists and the publication or fixed stamp. For fixed
ranges include the directory version and every epoch in interval order.
The ordinary serving stamp deliberately omits these so traffic can follow
a renewal. A build version must change when code or hooks change. The
digest checks configuration agreement between trusted peers. It cannot
attest to the code running on an untrusted peer.

Return the number of roles only after every reply matches. On a refusal,
missing method, lost reply or request limit, discard the pass. Recover the
original store or fix the configuration and start again from the beginning.
No result is cached. This checks only the supplied inventory at the times of
the calls. It cannot discover omitted tenants or establish a simultaneous
snapshot. There is no public endpoint, CLI gate or activation permission.

#### Checking the published tenant list against the catalog

For an enrolled `single-v1` deployment, the private Worker can also
[compare its publications](../../packages/runtime/src/range-inventory.ts)
with the #218 catalog. Supply the original, independently trusted storage
pins for every bucket of every enrolled kind, including empty buckets.
Hold creation, registration, imports, enrollment and recovery still
throughout this inspection. An ordinary list of tenant names would miss
orphan reservations and could accept a different creator of the same name.

Call `inspectCatalog(pins, read, root)` on the transport returned by `rangeRpc`.
Supply the expected root ID from the rollout. For each enrolled kind,
`root.read(kind)` calls `DirRoot.rangeOccupancy` once. This private diagnostic
requires an existing root with a completed boot check, a clean guard, an open
layout and no recorded loss or outstanding reset. Older roots without the
completed marker require separate verification before enrollment. The usual
listing call can decide a pending boot or initialize storage, so inspection
reads the existing occupancy rows directly. Check the root ID, kind, layout
and distinct, in-bounds bucket numbers before visiting the buckets.

Every bucket page, even an empty one, must remember the expected root ID.
Every local hold must appear in the root's occupancy for that kind. A missing
entry hides the bucket from logical shard listing. Fail the inspection and
reconcile separately. The reverse is safe because the root can acknowledge
occupancy just before the bucket loses the local commit. Continue reading
every pinned bucket regardless of occupancy.

The trusted reader calls `DirBucket.rangeInventory` on the pinned bucket.
Each page checks the local deployment, guard, open layout, storage identity,
enabled permit and table definitions again. Each nonempty page requires the
bucket's durable group hold. In one read transaction, walk the registration
and both marker tables separately by key, up to 128 names each. Reject a
missing or misplaced row, a malformed name, invalid origin, mismatched
keys, incomplete markers or disagreement between copies. A full page needs
a further read strictly after its last logical name. Preserve embedded
NULs in the key and use SQLite's UTF-8 order throughout.

Require one layout, environment and schema, one storage identity per
bucket across kinds, and every bucket exactly once per kind. Check the
scope, cursor and order on each reply. Count complete ordinary triples
separately. Each split name must match one installed creation key, including
its schema and creation UUID. Require every installed publication to have
appeared before returning the counts. The catalog does not record the
physical copy UUID. Check the directory and owner separately using
[deployment inspection](#inspecting-a-private-deployment).

On interrupted reads, disagreement or loss of writer exclusion, discard
the pass, reconcile against trusted history and start again. No repair or
activation follows from this diagnostic. A kind missing from both inputs,
a name lost from all evidence, concurrent changes between pages or a
dishonest reader can escape this comparison. Transport, writer exclusion
and recovery remain external prerequisites. Fixed test maps have no such
catalog claims.

### Frozen history during an upgrade pause

The [bounded model](../../packages/runtime/test/range-frozen.ts) checks one immutable
request within retention, one ordinary source and one static range owner. Stop new
admissions first. Every admitted write must commit with its outcome or abort before
the source can confirm a durable freeze. After a lost confirmation, ask the same
source again. Publish only on confirmation. A source restart must preserve the
freeze even when a receipt or a lookup reply is still in flight. A late acknowledgement
cannot erase a frozen outcome. A failed lookup yields no permission to execute.

For example, if the source freezes with an admitted write still pending, a caller
can read a miss, the old write can then commit, and the new owner can execute
the same mutation from that miss. Retaining the new owner's answer cannot undo
the duplicate. This is why both admission and drain matter.

The model runs the shared retry decision and tracks effects and the first answer
separately. It explores 34 states with independent restarts of source and caller.
Every state has a path to a correct replay if failures stop. Seven faulty variants
produce duplicate effects by skipping drain, publishing early, forgetting the fence,
retiring on a late ack, treating uncertainty as a miss, dropping old history or
trusting a delayed miss from another activation of the same logical generation.
Two other variants prevent recovery by sending the receipt only once or by
remembering a failed lookup until restart. The forward search includes restarts,
aborts and lost lookups. The reverse search for a path to replay excludes them.
A committed answer can be lost without changing either store.

The [local workerd test](../../packages/runtime/test/dedup-ring.test.ts) obtains three
unacknowledged socket successes and a validation error, reuses ring slots and
rotates the generation tables once. After eviction it checks the old shard's
lookup against a ring entry carrying both the last success and the flagged
error, plus one row in each live generation. The guarded range turn returns each stored answer
unchanged before placement, refuses unavailable or mismatched evidence and executes
a verified miss once. The fixture stops traffic itself. It first supplies a fixed token and then
repeats the old socket calls using the dispatcher's derived tokens. A new
request delivered twice through the dispatcher increments the counter once.

This checks compatibility with persisted outcomes on an intact shard. The test
compares an ordinary boot with a second boot after sealing. Production must exclude old
writers, maintenance and boot-time changes throughout the freeze. It still needs
durable activation records, authenticated reads pinned to the original source,
a retirement rule and a tested restore procedure.
No upgrade runs here. This pause does not apply to online movement under #226.

#### Stopping the old shard

This experiment covers an ordinary tenant during the planned upgrade pause.
The old object must stop even if the Worker rolls back. A new metadata key
alone is invisible to an older runtime. An in-memory stop alone disappears
on eviction. Use both a live admission barrier and a durable boot refusal.

1. Keep the activation UUID and pause outside the source.
   Exclude deployments that can ignore the
   schema guard. Quiesce sockets (including acks), RPCs, queues, alarms,
   maintenance, imports, restores and admin writers. Finish or abort admitted
   work before reading the resident set. Take and verify the pre-upgrade
   bookmark and backup after drain so they include every last committed
   effect and its outcome. Keep the pause in force on restart.
2. Pin the drained shard's per-boot UUID alongside the activation. If the shard
   restarts between inventory and seal, refuse the old attempt. In one
   guarded turn on the pinned instance, insert each remaining entry from
   `Shard.volatile` into the current dedup generation. Preserve the identity,
   client, encoded mid and result bytes. Reject conflicts. Leave the ring and
   older generation intact. Write the exact `range:frozen` inventory and change
   `rt_schema` from `5` to `5+range-frozen` in that turn. Do not rotate tables,
   manufacture a document version or clear RAM before durable completion.
3. Keep ordinary work blocked through storage sync and restart. A warm object
   can still serve a query after both markers have been written. On a new boot
   the existing schema check refuses the suffix before ordinary app startup.
   Require a new instance to confirm the persisted markers, guards and inventory
   against the paused activation before publication. Repeat confirmation after
   response loss. Reject receipts for any other activation.
4. After an interruption, inspect the same source under the pause. A clean
   original image permits a new inventory and activation UUID. An intact matching seal permits
   confirmation again. A partial write, inconsistent inventory or unknown
   outcome keeps the pause in place for recovery. Never clear a marker as a
   rollback procedure. Keep destructive restores and partial-write acceptance
   excluded throughout retention. The ordinary refusal can still rearm an alarm.

Keep old sockets and reconnects away from the sealed object, even on a
Worker rollback. Close or hold the connection without a terminal `mres`
until the compatibility proxy can replay the original mid. The old object
refuses before deduplication. The [client](../../packages/client/src/client.ts)
removes a settled mid from storage even when it reports an unknown outcome.
The [reconnect simulation](../../bench/simulation/src/range-reconnect.ts)
loses a committed reply, restarts the current client with its persisted queue
and closes its first new socket while history is unavailable. The second socket
obtains the original answer from the sealed shard through a static owner.
The test checks one effect and removal of the pending mid after settlement.
Before activation repeat with supported older builds and the production proxy.

The [existing no-effect rule](contracts.md) applies until the seal commits.
Eviction before commit can lose a resident error or no-op answer. It cannot
lose a committed effect's dedup record. After commit even the resident answers
included in the turn must survive a lost confirmation and late acks.

The [model](../../packages/runtime/test/range-seal.ts) starts after drain with
one answer of each kind. All 44 states can reach publication without further
failures. The publisher runs the shared receipt check. Seven controls expose
early or foreign confirmation, a receipt naming the wrong writer, self-confirmation,
a missing copy or a lost durable answer. Two more block recovery by omitting the boot stop
or issuing confirmation just once. This models atomic storage success or
rollback. It does not model a torn SQLite image.

The internal [seal turn](../../packages/runtime/src/range-history.ts) takes
the complete resident set from the paused instance. The caller must supply
that set and keep the pause. The turn cannot detect an omitted RAM entry.
It validates the encoded replies against the pinned version, enforces the
ordinary count and size limits, and refuses a second seal. Check the guard
definition and enforcement before writing. Scan the ring once for conflicts
and check both generations for each pending key, even for identical results.
A conflict after a previous insert rolls back the entire turn.
The [cut sweep](../../packages/runtime/test/turn-guard-objects.test.ts) stops
each write, including the two markers. Its unguarded control must tear.

Under the same pause, `confirmSealedRange` checks the stopped source as for a
lookup and walks the occupied ring slots. It returns the stored marker and the
new local `Shard.instance` without writing. The caller runs `verifyRangeRestart`
against its independently retained inventory. The marker must match exactly
and the observer UUID must differ from the sealing UUID. Retrying on the same
stopped boot or a later one is safe. Take both UUIDs from trusted local state.
The comparison cannot authenticate a sender, establish that traffic drained
or detect a restore of the same sealed image.

In [workerd](../../packages/runtime/test/dedup-ring.test.ts) the turn copies
a no-op and a failed socket call. A late ack and a write on the original socket
after each of two evictions leave both copies and the ring result unchanged.
Both boots confirm independently with zero SQL writes.
Even a retry of the committed mid gets a refusal on that socket. This tests
storage exclusion only. Client recovery through the proxy remains open.
The [entry point tests](../../packages/runtime/test/ops.test.ts) compare all
application and runtime SQL rows before and after refusal. Neither test installs
the external pause. Production still needs durable activation, authenticated
transport, a verified restart and restore procedure, and measurements at
the resident limit. No operator
command or online move uses this experiment.

#### Reading the pinned source

The [internal reader](../../packages/runtime/src/range-history.ts) expects a
trusted inventory from outside the old object. Bind the logical shard and target
generation to one activation UUID, the sealing instance UUID, the old application schema, epoch, version,
current dedup generation, presence of its predecessor and number of change-log
rows carrying outcomes. The [server rule](../../packages/server/src/range-history.ts)
encodes those fields in a fixed order (`freeze-v2`). Reject the earlier
test-only `freeze-v1` inventories because they cannot identify the writer.
The seal turn writes the result under
`range:frozen` alongside the boot refusal. The marker alone cannot stop writers or authorize a lookup.

After logical authorization, use the driver that refused ordinary startup
with `RuntimeSchemaTooNew`. Keep its single-SELECT restriction. Compare the
physical name, stored metadata and exact marker with that inventory.
Require `5+range-frozen`, both guard locations present and clear, and the pinned
set of generation tables. Some valid schema-5 shards have yet to create the
ring guard column on their first guarded commit. This experiment refuses those
sources even if all results are in generation tables. Generation one can have
the original `_ember_dedup` as its predecessor. Use the greater of the metadata version and the newest logged
version, as at ordinary boot. Read everything in one synchronous transaction.
A warm driver, any other stop or a nested call cannot serve this read.

Capture identity, client and encoded mid once for both the reply key and
the lookup. Search both generations when present. Walk the ring one
occupied outcome slot at a time, including flagged entries, ignoring acks.
Only after checking all stores can a miss authorize the ordinary range retry
decision. Decode a match with the ordinary wire decoder for validation and
preserve the original bytes. Reject duplicate matches even
when identical, malformed result envelopes, conflicting evidence and read errors.
Discard any failed lookup and retry against the same pin. Carry the exact marker
with a hit or a miss to [both ends of dispatch](#internal-mutation-dispatch).

The test compares the new reader to the ordinary lookup after eviction. The
[simulator](simulation.md) supplies independent marker bytes and damages one
piece at a time. The reader assumes intact tables under continuous exclusion.
Inventory checks cannot detect selective replacement or loss of individual
outcomes with the same inventory. A count of occupied slots is not a content
digest. The scan is linear in the retained ring and its cost is unmeasured.
Do not use this experiment as a production freeze or a migration procedure.

### Static owner retry decision

The [model](../../packages/runtime/test/range-retry.test.ts) considers two deliveries of
one immutable mutation within retention. Either may arrive first. They would return
different versions if both ran. A crash can discard pending work before flush.
After commit the response may be lost, a late ack may arrive, and the row may be local
or elsewhere at the next lookup. The model varies that placement as an input only.
The first committed result and the number of effects are independent oracle state.

There are 12 reachable states each for a fresh tenant and a verified frozen miss,
four for a frozen hit and two each for unavailable and foreign history. The search
checks every transition. It detects eight faulty variants, including a reply before
flush, discarding a decision on a late ack and refusing a committed duplicate when
the current placement is nonlocal. These deliveries can outlive a client reconnect.
They cannot authorize early retirement of the result. Existing #1210 client rules
and ordinary shard retention stay in force.

The [shared rule](../../packages/server/src/range-retry.ts) uses the exact identity,
client and encoded mid in the logical tenant and generation. Store the initial token
beside the result. Including it in the key would make a mismatched token look like
an unused mid on the same owner. Map version, physical name and current placement
do not enter the key. For a frozen lookup, bind both hits and misses to the same
key and token. A trusted activation can certify a fresh tenant instead. Missing
evidence, conflicting records and mismatched scopes stop the call.

After logical authorization the caller must recompute the token from the same
original arguments and frozen placement schema. [`rangeMutationTurn`](../../packages/runtime/src/ranges.ts)
checks durable admission and the token before lookup. Replay the exact encoded
answer before consulting placement. Only a verified miss and local placement permit
execution. A refusal here is final for this attempt. Only a stale binding before
dispatch can cause the automatic route retry. Insert the outcome and apply the
effect on the same guarded driver. An unsuccessful insert must abort both.

The workerd and simulation fixtures supply synchronous callbacks and synthetic
frozen history. The [owner test](../../packages/runtime/test/range-owner.test.ts)
uses a real engine patch and a fixture version. Activation evidence, legacy reads,
acknowledgements, admission of original arguments across transports and #226
transfer remain open. This assumes an immutable request.
It cannot detect reuse of the same mid with changed arguments sent to a different
owner. No public dispatch uses this path.

### Internal mutation dispatch

Bind [the dispatcher](../../packages/runtime/src/range-dispatch.ts) to one
function and its frozen placement shape. After logical authorization the
caller supplies the tenant and its admitted generation, the dedup tuple,
the original encoded arguments, time and seed. Snapshot these primitive fields
before the first map lookup. Decode with the existing wire codec and validate
the whole argument object. Only an explicit stale binding before execution can
cause a second send. Never carry a request into a different generation.

An old socket can have a retained answer even when its argument object failed
validation. In that case both ends independently select replay only. Ignore any
id in a partial match and use the stable home of the shard, identity, client
and encoded mid. Require a frozen hit at each end and check owner admission
and conflicts with live history before returning its bytes. Even a verified
miss stops before placement or execution. Fresh tenants and malformed argument
frames reject invalid input before lookup.

The old dedup key contains no function or argument hash. As with ordinary
retries, a matching stored answer wins, including a success. This requires
the same immutable, authorized invocation. The workerd fixture replays the
stored error twice without writing and checks that an unseen mid stops before
the owner. Public socket delivery and reconnect remain open. The reconnect
simulation above covers a successful mutation on a test transport.

The receiver checks the logical scope and independently decodes and locates the
original request. Its token must match the route even if both tokens would reach
the same owner. The guarded turn checks retained history before calling the
local placement check. The engine still validates the arguments and enforces
its interval on every access. The request time does not set the retention clock.

Configure each end independently with a trusted immutable inventory or an
explicit fresh tenant. Only the latter skips the lookup. During the bridge,
look up the result before routing. The Worker and the owner each check the
source marker, tenant, generation, dedup key, original token and answer against
their own inputs. A fresh declaration cannot stand in for an upgraded tenant's
miss. Refuse unavailable evidence and discard a malformed reply. The immutable
answer can cross one stale-map retry without another lookup because the frozen
set cannot change. A new invocation looks up history again.

The marker describes an inventory. It cannot authenticate a message or prevent
a sender from editing a result. This relies on a trusted transport, prior
authorization, a stable placement schema and an independently installed activation
at each end. Tests supply those conditions. Draining writers, durable activation,
expiry and the cost of the additional lookup remain open.

The [four-owner test](../../packages/runtime/test/range-dispatch.test.ts) uses
a test transport, a fresh history and real SQLite patches with tagged int64
arguments and replies. It loses the first reply from each owner, commits a later
edit and requires the exact original answer without a write. One owner changes
epoch before the first patch. No physical move, authentication, durable placement
schema, public handler, client acknowledgement or production RPC is supplied here.

### Direct outcome retention experiment

Keep the ordinary [mutation window](contracts.md) of seven to fourteen days for
directly persisted results. The [internal adapter](../../packages/runtime/src/range-outcomes.ts)
stores them on static owners. It does not replace the socket ring,
process acks or change the ordinary shard. Writing every socket answer separately
would give up the savings from the ring. A row-by-row expiry sweep would need
deletes and an index. The [server rule](../../packages/server/src/range-retry.ts)
selects two generation tables.

Use the owner's trusted time at the synchronous turn, never client time or the
original request timestamp. Let `W` be seven days in milliseconds and number
windows from `1 + floor(now / W)` since the Unix epoch. Window zero is an empty
predecessor at time zero. A result written in window N is visible in N and N+1
and expires exactly at the start of N+2. A write in the last millisecond of N
keeps its answer for seven days plus one millisecond. One in the first millisecond
keeps it for fourteen days. Replaying an answer never restarts its clock.

1. Stage exactly two consecutive `_ember_range_results_<n>` tables on a new owner.
   Each is a strict table without a rowid, keyed by the serialized retry key with
   the initial token and encoded answer as values. The names identify the two
   windows. The first owner stages them in the same turn as its initial binding.
   Stage retries and activation verify both tables. Never stage on lookup or
   to restore missing state.
2. After guarded owner admission validate the pair and the exact table definitions,
   even after a long idle period. Check objects attached to the tables too. An
   unexpected trigger can suppress an insert without changing the table definition.
   Stop on damaged storage or a clock window behind the newest stored window.
   Read only the intersection of the stored pair and the two live windows. Use
   `UNION ALL` for two lookups so identical rows remain distinguishable. Reject
   two live records for one mid, even if their answers match. Check the stored
   token as in the static decision above. A hit needs no writes.
3. On a new local effect in the next window, drop only the expired predecessor and
   create the new table. After two or more windows, replace both tables directly.
   Do all drops, creates, the effect and the result insert in the same guarded
   transaction. If execution fails, the prior pair and its rows must remain intact.
   A lost reply after commit reopens the new pair. A retry after expiry is a new
   invocation. Logical expiry does not wait for maintenance. Physical reclamation
   waits for another committed write in this experiment.

The [bounded model](../../packages/runtime/test/range-retention.test.ts) checks
two mids in every order at nine instants against the time of each last effect.
It visits 384 states and checks 492 new effects and 276 replays. Six faulty
variants expire early, replay stale data, discard a live predecessor, renew a
retry, tear the pair or lose the inserted result. A separate 90-call workerd
walk compares 28 new effects and 62 replays to a timestamp oracle. An outer rollback
restores both old tables after replacing them. The guard sweep interrupts
initial staging, a one-window rotation and a two-window replacement at each write.
The same cuts without the guard must expose a partial transaction.

**Limits.** Assume a nondecreasing owner clock and intact storage between turns.
The table names cannot detect a complete rollback, selective row loss or a clock
jump forward. No assumption of synchronized clocks across owners is justified by
this test. Before shipping, specify recovery and reclamation. The [seeded
checker](simulation.md) covers both kinds of rotation with lost turns and replies.
Heitor [accepted the measured overhead](https://github.com/freecorps/ember/issues/225#issuecomment-8301701790)
for the opt-in preview only. [Storage and lookup measurements](../PERFORMANCE.md#validate-outcome-definitions-in-sqlite)
and [local RPC times](../PERFORMANCE.md#point-calls-with-retained-patch-results)
still exceed the ordinary control. Performance parity remains open.
The socket spill policy, restore and transfer across owners need separate proofs.
Existing ordinary shards do not use these tables. No migration or public opt-in
ships with this adapter.

## Split signals

Track physical database bytes, committed mutation rate and live subscriptions per owner. Sample rate in
one-minute windows using counters already held by the owner. Persist enough history to distinguish cold
starts from idle time. Propose a split at 4 GB, above 60% of the measured per-range commit ceiling for
five complete minutes, or above 3,000 subscribers. Disable the rate trigger without a measured ceiling.
Plan a cut by bytes or by traffic for the signal that fired. Report a single indivisible hot token instead
of endlessly splitting it. Consider a neighbour merge only after both stay below 5% of each threshold for
24 continuous hours and their combined footprint has headroom. Reset the observation window on gaps.
Serialize overlapping plans by generation and map version. #225 only produces plans. #226 owns execution.

The internal planner takes a completed minute number, the high-water marks of bytes and subscribers,
a count of committed mutations and a measured capacity in mutations per minute. Replaying an identical
minute adds no evidence. A new generation, owner binding or calibration resets the streaks. With no
calibration the planner can still suggest a size or subscriber split, but it cannot establish a cold day.
It uses the current minute and map version for all proposals. When multiple signals fire, it considers
bytes first, then subscribers, then commits. Weight each assigned token by the chosen signal.
Missing positive weights yield no cut. One weighted token yields an indivisible result.

For a split, keep each positive token on the side chosen by [`planCuts`](within.md#3-what-splits-archives-and-imports-may-rely-on).
If the last weighted token on the left is `a` and the first on the right is `b`,
any integer cut in `[a + 1, b]` preserves those assignments. Choose the cut
nearest the owner's midpoint in that interval, rounding a tie upward toward
`b`. This maximizes the smaller token width and reduces avoidable [root draw
exhaustion](../PERFORMANCE.md#generating-a-root-id-in-its-assigned-range-225-local).
For example, with weights only at 0 and 65,535 on the full map, cut at 32,768.
Adjacent weighted tokens leave no choice and can still force a one-token owner.
This rule sets no minimum width. A zero weight for the selected signal does
not imply empty storage. Any later move must include all data on its side of
the proposed boundary, including rows with no recent traffic.

Cold neighbours pair from left to right without overlap, with the combined rate checked against the
slower owner's threshold. Sampling, persistence and journal admission remain separate steps.

## Execution and handoff

Use the first validated id in schema order as the initial point hint. Validate the entire decoded request
against the effective wire shape in the function's scope. Traverse supplied object fields in the registered
shape's field order, arrays by position, record values by key in UTF-16 order and unions through their
first fully matching member. Only a declared `v.id` contributes a point. Strings, `v.any` and values that
the engine will supply by default cannot change the route. Without a point, a mutation uses its stable
request home and a query has no point hint. Invalid arguments never select the fallback.

An imported id can match more than one declared table without the owner's table-number map. Its token
is the same hash for every candidate. The declared table is only a hint. The receiving owner must still
resolve and validate the id before using it. An implementation that persists the placement shape must
preserve field order explicitly, including when comparing two deployments for compatibility.

A hint is never a proof. All engine
access paths, including triggers, nested calls, jobs and blind writes, check locality. A nonlocal access sets
a sticky abort on the transaction even if app code catches it. Roll back speculative effects before yielding
a private request for ranges. No I/O inside a synchronous handler (D6). A coordinator reruns with fixed time,
identity and seed. Charge combined read, document and retry work against bounded budgets.

| Consumer | Contract across the boundary |
|---|---|
| #226 | Journal a single map transition per affected interval. Carry rows, locator entries, dedup and outcomes, job ids and leases, due state, change lineage, files, migration progress, replica and outbox watermarks. Use #219 partitioned delivery with idempotent page identities. No owner publishes until old admission is fenced. Recovery and coordinated bookmarks need their own approved protocol. |
| #227 and #232 | Direct coordinator requests return ordered logical keys, read intervals, usage and (generation, range, epoch, version). Validate all intervals before returning a consistent cut. Retry or report lack of a cut. Never silently weaken consistency. Resume and merged pages use lineage and a global last key. Reserve relay transport for #232. |
| #228 and #1208 | Logical claimant outside, range and history nonce inside. Replace source state at a version, reject obsolete histories and rebuild on restore. Report incomplete coverage during handoff. Ordered async indexes are explicit. Sync uniqueness waits for #230. |
| #229 | Keep per-range exact partials and validate through #227. Rollups use #249's state outbox with fresh nonces, import hold and explicit missing sources. Refuse arbitrary whole-shard projection maps until whole-shard evaluation is available. Split counters stay with #231. |
| #230 | Supply the original request identity, pinned execution inputs, participants, observations and buffered intents. A participant validates epoch, interval, fence and read set at prepare. The request's durable decision must outlive its retries. |
| #1061 | Plan by assigned group token and bytes before loading. One creator journals the cuts, peers verify the same plan and hash. Number batches per range, verify the aggregate `DocSetHash` and keep imports unpublished until complete. |

Keep logical subscriptions and offline queues keyed by tenant. Negotiate direct range sockets for new clients,
multiplexing locally under that tenant. Recheck auth and revocation for every socket. A one-shot point call
uses the Worker or an already routed socket. An older socket needs a compatibility proxy and may cost a hop.
On an unsupported move feature reconnect and resubscribe. Never interpret a scalar old version as a vector.
Preserve the [logical shard order](contracts.md) across sockets. Keep one ordered send queue per client and
logical shard, including restored calls and requests relayed by a tab leader. Pipeline only a contiguous run
to the same destination on an ordered connection. Before changing destination wait for every earlier mutation
to settle, including any auth renewal or redirect. A reconnect replays unresolved calls in original order.
An ambiguous predecessor cannot be overtaken by a later call. Apply the same rule in the compatibility proxy.
Report physical calls, cache misses, redirects and cross-range share per operation in metrics and `ember dev`.

## Activation and proof

Require a bucketed environment and compatible runtime fleet. For existing data use an explicit, resumable
upgrade with a write pause, PITR bookmark and export, stable manifest, old client inventory and a tested restore.
Scan the logical key and group ancestry, reject misplaced rows, reconcile orphan tokens, archived references
and existing id exceptions, and stage the layout. Compare counts and `DocSetHash` before switching. On a cut
resume the journal under the pause. Restore the verified post-drain bookmark only before attempting
the seal and after cancelling the activation. Once sealing may have begun, a delayed receipt can
still authorize publication. Keep the source fenced and recover the same activation. Do not allow an
old runtime to write the former shard after activation. An online move never uses this maintenance window.

- Run the unchanged runtime suite and a required second CI row with four forced ranges on eligible kinds,
  retaining all assertions. Expose incompatible cases, including raw SQL, with the original test and an
  explicit refusal test. Do not skip a failing test. Keep the feature in preview through #227 and #230 gaps.
- In local workerd compare the same build and seed with splitting off and on, three runs of 100,000 alternating
  id gets and patches at 1, 4 and 64 ranges. Record cold starts separately and include them in the overall
  hit denominator. Report each run, median and worst. Require ≥99% Worker map hits, one DO call per warm
  direct point operation, no singleton RPCs and exactly one retry at most for each injected stale map.
  Report foreign-id exceptions, legacy proxy hops and auth separately and in totals. A miss of the issue's
  unqualified one-call target remains open unless the owner explicitly accepts a narrower guarantee.
- Exercise duplicate requests, a refreshed map racing publication, wrong tenants, old ids, callback inserts,
  same-time collisions, deleted parents, queued offline writes, restores and every guarded cut. Delay the
  first of two calls to different owners across auth renewal, reconnect and leader change. Lose an answer,
  reparent the child, and retry. Replay a pre-upgrade mid after the first cut. Race two grants with drain,
  releasing one while the other is in flight. Require original order and one effect in every case. Extend #234
  with stale maps and four ranges, then remove ownership validation and require detection within 10,000 seeds.
  Reject runs with missing traffic, restarted counters or incomplete coverage. Stop on a real failure.
- The 1B-row proof requires ≥64 ranges, every range below 5 GB, the unchanged app and complete verification.
  Choose enough ranges from measured bytes per row. Simulated weights alone cannot pass it. Track excluded
  deployments in #283. Preview exit requires 30 consecutive green nights of #234 recorded in #254 and Heitor's decision.

**Scope of approval.** Heitor approved the preview scope and classic storage tradeoff, the distinction between
direct warm calls and extra resolution for foreign ids or older sockets, and explicit aborts until the coordinators
exist. All acceptance criteria remain open. The forced suite needs those coordinators for arbitrary existing
handlers. This decision does not approve #226 or a preview exit.
