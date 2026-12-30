# @freecorps/ember-testing

Test an Ember app in Node with the real engine over `node:sqlite`: no workerd, no network. Calls are typed through
the generated `api`, the way a client calls them.

```ts
import { emberTest, expectError } from "@freecorps/ember-testing";
import schema from "../ember/schema";
import * as messages from "../ember/messages";
import { api } from "../ember/_generated/api";

const t = emberTest({ schema, modules: { messages } });
await t.mutation(api.messages.send, { roomId, body: "hi" });
expect(await t.query(api.messages.list, { roomId })).toHaveLength(1);

const e = await expectError(t.mutation(api.messages.send, { roomId, body: "" }), api.messages.send, "EmptyMessage");
await t.withIdentity({ subject: "ana" }).mutation(api.rooms.create, { name: "general" });
await t.advance(60_000);      // runs the jobs due in the next minute
await t.finishScheduled();     // or every job left
```

**Use Node 24**: it is what is supported and tested. The package installs and opens on Node 22.16 and later too, with these
known gaps before Node 24:

- Global indexes (`ctx.directory`), external indexes and staged index backfills fail with "column index out of range":
  `node:sqlite` cannot bind their numbered parameters there.
- After a schema change on a database that is open, the first read by a statement from before it can give the old columns.
- A new shard is migrated, not copied from one that is migrated already, since `node:sqlite` has no `serialize` there.
- The official build of Node 23.11.1 has no FTS5, so search indexes fail.

How it works:

- One shard per name (`<kind>:<key>`). Calls route like the client does: the function's routing argument, then the
  `shard` option, then `defaultShard` (`global:main`). `WrongShard` is enforced.
- Actions run in-process with `ctx.runQuery` / `runMutation` / `runAction`, the scheduler, `ctx.env` and
  `ctx.storage`. Vectorize, AI Search, images and the browser are not emulated: use the workerd tests for those.
- `t.run((ctx) => ctx.db...)` sets up or inspects data directly, and `t.engine(shard)` gives the engine for anything else.
- `t.fetch("/webhook", { method: "POST", body })` calls the app's HTTP routes (`emberTest({ http })`, the default
  export of `ember/http.ts`).
- `ctx.scheduler.get(id)` / `list()` see the harness's jobs (pending, in progress, success, failed, canceled).
- A scheduled job runs once: one that throws is `failed` at once, and `finishScheduled` / `advance` throw its error. The
  runtime runs it again first (`scheduler.maxAttempts`). So a component's `jobFailed` is told after that one run here.
- `.replicated()` tables: what `global:main` writes reaches the harness's other shards on `t.syncReplicas()` (and at
  the start of `finishScheduled` / `advance`, and between their jobs), a full copy on a shard's first sync; before it,
  that shard reads an empty table and `ctx.db.replicaStatus(table).state` is `pending`. `ctx.shards.list/fanOut` in
  actions go over the shards the test has used.

## Sessions: `sensitive` functions

An identity is what the caller's token says. A `sensitive: true` mutation or action asks the session store at every call, and
the second argument of `withIdentity` is what that answers now:

```ts
const token = { subject: "ana", claims: { role: "owner" } };
const signedOut = t.withIdentity(token, { session: null });
await expect(signedOut.mutation(api.team.remove, { id })).rejects.toMatchObject({ code: "unauthenticated" });
const demoted = t.withIdentity(token, { session: { claims: { role: "member" } } });   // `remove` runs with this role
```

`session` says what differs from the token: a claim that it leaves out is the token's, and one that is `undefined` is gone.
Only the function that the test calls is checked, as in production: not those it runs with `ctx.runMutation`. One that is not
`sensitive` goes on with the token's identity, so a test of this kind shows which functions lack the flag. `convexTest`'s
`withIdentity` takes it too, in Convex's form (`{ session: { role: "member" } }`).

## Due indexes: `.due()`

`t.advance(ms)` runs due turns and jobs in time order, in every shard the test has used:

```ts
const id = await t.mutation(api.sessions.create, { ttl: 60_000 });   // expiresAt = now + 60 s
await t.advance(60_000);                                             // internal.sessions.expire received it
expect(await t.query(api.sessions.get, { id })).toBeNull();
```

- `t.finishScheduled()` delivers, in time order, the rows due before each job it runs (at a tie the job runs first). A row
  due after the last job stays: use `advance`.
- `t.due.run()` runs what is due at the current clock (with `options.clock`, move your clock first).
- `t.due.rows()` lists the rows a delivery left behind: `retry` (with the time of the next attempt), `parked` or
  `leased`, with `lastError`. A handler that throws does not fail `advance`; assert `t.due.rows()` is empty.

Batches, retries, bisection, parking and leases are the runtime's own code. Crashes are not emulated. One thing differs
from a shard:

- **`Date.now()` in a due handler.** In a shard it equals the handler's `now`, so moving a row to `Date.now()` leaves it
  due: it is retried and then parked. Here `Date.now()` is the host's clock and `now` the test's, so the same row can look
  rescheduled and the test passes. The harness prints a warning when it sees one; compute new times from `now`.

## Files: `ctx.storage`

`ctx.storage` of actions and HTTP actions (`store`, `get`, `open`, `getUrl`, `getMetadata`, `delete`, `generateUploadUrl`)
works in memory: the shard's real `_files` table, a Map in place of the R2 bucket. Ids, metadata (`sha256` lowercase
hex, `size`, `contentType`, `state`), dedup by content per shard (`storage.fileIds` of `app`), reference counts (`FileInUse`) and the GC (an
explicit `delete` at once, a file nothing references once 24 h have passed on the clock, unless `app` has `storage.unreferenced: "keep"`) are the runtime's.
`t.finishScheduled()` moves the clock to its last job and no further: to see such a file go, `await t.advance(24 * 3_600_000)`.

```ts
const id = await t.action(api.files.save, { text: "hello" });   // ctx.storage.store("hello", { contentType: "text/plain" })
const url = await t.action(api.files.url, { id });              // http://ember.test/api/storage/get?...
expect(await (await t.fetch(url!)).text()).toBe("hello");       // t.fetch serves the storage URLs (signed, expiring)
```

`t.fetch` also takes a `generateUploadUrl` ticket's URL (`PUT`) and `POST /api/storage/confirm`, as the client's
upload helper does in proxy mode (multipart uploads are not emulated).

## What a call costs: `t.measure` / `t.lastStats`

The engine's own counters (the ones `limits` check): SQLite rows read and written, documents read.

```ts
await t.query(api.messages.list, { roomId });
expect(t.lastStats()).toEqual({ rowsRead: 3, rowsWritten: 0, documentsRead: 3 });

const { value, stats } = await t.measure(() => t.action(api.messages.digest, {}));
expect(stats.documentsRead).toBeLessThan(100);   // every query and mutation the action ran, summed
```

`lastStats()` is the last call that finished (`query`, `mutation`, `action`, `run`, `fetch`, or the last scheduled
job `finishScheduled` / `advance` ran). `measure(fn)` sums every call inside `fn`; concurrent calls outside it do
not count.

## Closing

`t.close()` closes the harness's SQLite databases and drops its pending jobs and files; later calls throw. Or:

```ts
using t = emberTest({ schema, modules });         // closed at the end of the block
await using t2 = emberTest({ schema, modules });  // waits for calls still running, then closes
```

## Porting a convex-test suite: `@freecorps/ember-testing/convex-test`

The `convex-test` API (0.0.76) over `emberTest`, so a Convex suite ports almost line by line.
[`ember migrate convex`](https://github.com/freecorps/ember/blob/main/docs/migrate-from-convex.md#tests) does what there is to do
in it, imports and installs of components:

```ts
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { vi } from "vitest";
import schema from "../ember/schema";
import { api } from "../ember/_generated/api";

const t = convexTest(schema, import.meta.glob("../ember/**/*.ts"));
await t.mutation(api.messages.send, { body: "Hi!", author: "Sarah" });
const asSarah = t.withIdentity({ name: "Sarah" });
await t.run(async (ctx) => ctx.db.insert("messages", { body: "seeded", author: "x" }));
await t.fetch("/postMessage", { method: "POST", body: JSON.stringify({ body: "hi" }) });

vi.useFakeTimers();
await t.mutation(api.jobs.later, { delayMs: 10_000 });
vi.advanceTimersByTime(10_000);
await t.finishInProgressScheduledFunctions();
await t.finishAllScheduledFunctions(vi.runAllTimers);
```

- The clock is `Date.now()` and each scheduled job gets a `setTimeout` at its time, as in convex-test: fake timers
  (`vi.useFakeTimers()`, `vi.advanceTimersByTime`, `vi.runAllTimers`) drive the scheduler. A scheduled function that
  fails is printed with what it threw, marked `failed` (`ctx.scheduler.get`), and does not throw into the test.
  `finishAllScheduledFunctions(advanceTimers)` goes on calling `advanceTimers` while a function runs, so one that waits for
  a timer itself ends too. It does so only once the running functions have made no `ctx` call for a few turns of the event
  loop, so that a deadline which a function sets for its own work does not pass while it works. An action that waits for
  something else than `ctx` and timers (a `fetch` that is not mocked) may still see the clock move. A function whose timer it cannot fire (scheduled for later, before `vi.useFakeTimers()`) is left
  out without an error, as in convex-test.
- `finishAllScheduledFunctions(advanceTimers, maxIterations = 100)`: a round is a set of scheduled functions that ran, and there have
  to be fewer than `maxIterations`. The error names what still waits and how often each function ran. A turn that only waits for a
  timer is no round (convex-test counts those too, so that a few short delays under real timers may use them up). After 20 such
  turns in a row a job is left out as above, and after 2,000 a command of `ctx.authCommands` that is tried again is an error.
- `convexTest({ schema, modules })` is the same as `convexTest(schema, modules)`, and takes the options below in the same
  object. `TestConvex<typeof schema>` is the type of its `t`, for a helper that takes one. Over a data model, as Convex has
  them: `TestConvexForDataModelAndIdentity<DataModel>` (or `TestConvexRoot`) is the same `t`, `TestConvexForDataModel<DataModel>`
  what `t.withIdentity(...)` gives there, and `ComponentRegistration` a component's `register`. In all of them the `auth:*` and
  `projection:*` tables have rows of type `any`.
- A function written in the call: `t.query(async (ctx) => ...)`, `t.mutation(async (ctx) => ...)`,
  `t.action(async (ctx) => ...)`. The first two may await, as in Convex, and run alone, as `t.run` does. The arguments and
  the options (`{ shard }`) may follow it.
- `ctx.db.system`, for the test's own code: in `t.run` and in a function given to `t.query` or `t.mutation`, with `get`,
  `normalizeId`, and `query` with `order`, `filter`, `collect`, `take`, `first` and `unique`. It gives Convex's documents of
  `_scheduled_functions` and `_storage`, but for `sha256`, which is hex. The app's functions have none, as in production
  (`ctx.scheduler.get/list`, `ctx.storage.getMetadata`).
- `modules`: `import.meta.glob(...)` loaders or loaded modules by path. Paths lose their extension and the folder
  holding `_generated/`; `schema`, `crons`, `*.test` and `_generated/*` are skipped, `http`'s default export
  serves `t.fetch`, and `ember.config`'s is the app. They load at the first call of `t`.
- `t.run(async (ctx) => ...)` is one transaction, as in convex-test: every write, scheduled job and file of the callback
  is kept when its Promise resolves and undone when it rejects, whatever it awaits. The harness's other calls (`t.query`,
  `t.mutation`, `t.action`, `t.fetch`, another `t.run`, a job whose timer fires) wait for it; inside the callback use its
  `ctx` (`ctx.runQuery`, `ctx.runMutation`), as `t.*` there is an error. `ctx.storage` has `store` and `get` as well as
  what a mutation has, and `get` gives a `Blob`, as Convex's (an action of the app gets Ember's file, as in production). A file
  that the callback deletes is gone at once, as on Convex. (`emberTest`'s own `t.run` commits at the callback's first `await`.)
- Differences: the db API is synchronous (`await ctx.db.get(id)` still works, handlers must be synchronous);
  `withIdentity({ name, email, ...claims })` becomes `{ subject, issuer, claims: { tokenIdentifier,
  name, email, ...claims } }` (issuer `https://convex.test`, a subject derived from the fields, as convex-test).
- `t.query`, `t.mutation` and `t.action` run internal functions too. An answer has no member that is `undefined`, there, in
  `t.run` and from `ctx.runQuery`/`ctx.runMutation`, as in Convex.
- A var that the app declares (`REGION_URL: v.string()`) and the test does not set is `undefined`, as `process.env`'s. In
  production, and in `emberTest`, reading it throws `EnvMissing`.
- An error that a function throws with `data` (`AppError`, Convex's `ConvexError`) has the JSON of its `data` as its `.message`
  for the test, as in Convex: `rejects.toThrow(/FORBIDDEN/)`. `.data` is as it was. A `catch` in the app's own code sees Ember's
  message, as in production.
- `ctx.storage.getUrl` gives `https://some-deployment.convex.cloud/api/storage/<sha256>`, and an upload URL starts with
  `https://some-deployment.convex.cloud/api/storage/upload?token=`, as in convex-test, so a `fetch` that is stubbed by that
  prefix goes on working. The hash is hex, as in `ctx.db.system` and the metadata here (convex-test: base64 in both).
  `t.fetch` serves these URLs.
- The same bytes stored twice are two files, as in Convex, unless the app has `storage: { fileIds: "shared" }`. In production
  it is so only with `defineApp({ storage: { fileIds: "unique" } })`, which `ember migrate convex` writes: without it, the
  console says so when a test stores the same bytes twice.
- A stored file that no `v.file()` field names stays, as in Convex, unless the app has `storage: { unreferenced: "collect" }`.
  In production it is so only with `unreferenced: "keep"`, which the command writes as well: without it, such a file is deleted
  after 24 hours, and the console says so when a test's clock goes past them.
- `ctx.storage.delete` takes a file that a `v.file()` field names, as in Convex, unless the app has `storage: { deleteInUse: "refuse" }`
  (or `fileIds: "shared"`). In production it is so only with `deleteInUse: "allow"`, which the command writes as well: without it, the
  delete throws `FileInUse`, and the console says so when a test deletes such a file.
- Components: the `ember.config.ts` among the modules is the app, so what it installs is there, with its config, as in the
  Worker (its `limits` and declared `env` too). The option `app` wins over it. A suite may go on registering them, before
  the first call of `t` (later is an error): `register(t, name?)` of
  `@freecorps/ember-{workpool,rate-limit,migrations,agent}/test`, with the default names of the `@convex-dev` packages'.
  It is the component of the package's `/convex` entry: one that `ember.config.ts` installs under that name from the main
  entry of rate-limit, migrations or agent is another, and an error.
  `t.registerComponent(name, schema, glob)` takes an Ember component: a module of the glob has to export the
  `defineComponent({ schema })` of that schema. A Convex component does not run, and says so. A nested name
  (`"parent/child"`) is refused: a child comes with its parent. A call into a component that is not installed says how to
  install it.
- Better Auth: `register(t, name?)` of `@freecorps/ember-auth/test` gives the test an auth database, with the tables of the
  suite's `ember/auth.config.ts` ([its README](https://github.com/freecorps/ember/tree/main/packages/auth#testing-a-suite-that-comes-from-convex)
  has the calls and what differs from Convex's). The app's functions then have `ctx.authCommands` and `ctx.authAdmin`: a
  command is applied by `finishAllScheduledFunctions`, or, once a timer has fired, by
  `finishInProgressScheduledFunctions`, as a function scheduled for now is. Without `register(t)`, `ctx.authAdmin` is an
  error, and so are those two calls while a command waits; what a command may be named by is still what the `ember.shards`
  of the suite's `ember/auth.config.ts` allows, and with no such file among the modules `ctx.authCommands` is an error too.
- `finishAllScheduledFunctions` ends with the rows of `.replicated()` tables in every shard of the test.
- The rows of a `.due()` index are delivered by `finishAllScheduledFunctions` and `finishInProgressScheduledFunctions`, once the
  test's clock is at their time, and before a job that was due after them. They are no timer: `vi.runAllTimers` does not jump to
  a session that expires in 30 days, so move the clock first (`vi.advanceTimersByTime(ms)`). A due handler that throws fails
  neither call: `(await t.ember()).due.rows()` has its error.
- `transactionLimits`: `true`, `false` and `{}` change nothing, as Ember's limits always hold: the app's
  (`defineApp({ limits })`), or the option `limits`. With values, `documentsRead`, `bytesRead` and `bytesWritten` are the app's
  limits in that test, for the error (`TooManyDocumentsRead`, …) and for `ctx.meta.getTransactionMetrics()`; a function's own
  `limits` go before them, as they do before the app's. `rowsRead` is then at least four times `documentsRead`, so that it does not
  stop the test first, and a value above `MAX_LIMITS` is that ceiling. Convex's other names (`databaseQueries`, `documentsWritten`,
  `functionsScheduled`, `scheduledFunctionArgsBytes`, and those of files) check nothing, since Ember has no such limit in
  production either: one warning names them. Another name is an error. Ember's own (`rowsWritten`) may be given too.
- Not supported, each with an error that says what to do: `t.withRequestMetadata`, `t.jwks`, `defineTestApp`, and a `convexTest` without a schema, or
  without modules when a function of the app is called (Convex's finds the `convex/` folder by itself).
- Options: `defaultShard`, `env`, and as `emberTest`: `app` (the `ember.config.ts` default export, when the modules do
  not have that file or the test wants another; its `defineApp({ limits })` apply, as in the Worker), `triggers`, `replicas`, `limits` (over the app's, key by key).
  `authShards`: how many Auth shards the Better Auth of `register(t)` has, in place of the app's own `ember.shards`.
- `t.close()` clears the timers of jobs not run yet and closes the `emberTest` underneath (`afterEach(() =>
  t.close())`); `using` / `await using` (which first waits for the scheduled functions in progress) work too. Without it,
  the databases go when nothing holds `t` any more; under real timers a job a minute or more ahead does not hold it.

## Synthetic data: `@freecorps/ember-testing/synthetic`

Schema-driven synthetic data for load tests and benchmarks: any Ember schema (the `defineSchema` result or its
manifest) plus a shape config gives a stream of `{ shard, table, tenant, row, doc }`, parents before children, with ids
in Ember's own format. Pure TS (no Node, no Cloudflare), so the same generator runs in a script, a test or a Worker.
Synthetic only: never feed it real data.

```ts
import { emberExportZip, loaderBatches, synthetic } from "@freecorps/ember-testing/synthetic";
import schema from "../ember/schema";

const data = synthetic(schema, {
  seed: 42,
  tenants: { count: 10, shard: "org", key: "acme-{i:3}", sizes: { zipf: 1.1, scatter: true } }, // how `total` splits
  ids: { end: Date.now() },               // creation times: [end - spanMs, end), spanMs default 7 days
  tables: {
    customers: { rows: 10_000, fields: { tier: { weights: { free: 6, pro: 3, enterprise: 1 } }, note: { presence: 0.2 } } },
    orders: {
      rows: { total: 50_000 },             // a number is the same: a total, split by tenants.sizes
      fields: { customerId: { ref: { zipf: 1, scatter: true } }, placedAt: { time: true }, total: { min: 10, max: 5_000 } },
      overrides: { number: (ctx) => `SO-${ctx.row + 1}` },             // typed by the schema
    },
    lines: { children: { of: "orders", field: "orderId", count: { min: 1, max: 30 } }, fields: { productId: { ref: "sequential" } } },
  },
});

data.count("orders", 0);                   // rows of one tenant; data.total() for everything
data.doc("lines", 3, 120);                 // one document on its own (random access), typed by the table
data.id("customers", 0, 7);                // GenericId<"customers">
data.childRange("lines", 3, 17);           // { start, end }: the lines of order 17 in tenant 3
for (const r of data.rows({ tables: ["orders"], tenants: [0], start: 1_000, end: 2_000 })) { /* a subset */ }
for (const r of data.rows({ after: { table: "lines", tenant: 2, row: 99 } })) { /* resume */ }
for (const r of data.rows({ check: true })) { /* every document checked against its validator, overrides included */ }
```

- **Deterministic:** everything derives from `seed`. Each `(table, tenant, row)` and each field of it has its own PRNG
  stream, so a subset, a resumed run, random access and parallel loaders (disjoint `start`/`end` ranges) reproduce the
  same documents byte for byte, and changing one field's config leaves the other fields as they were. The same seed
  gives the same bytes in Node, Bun and workerd (a pinned digest is checked in all three).
- **Shape config:** tenants (`count`, `shard` kind, `key` template or function, checked against the shard's key
  validator; `sizes`: `uniform`, `{ zipf, scatter? }` or `{ weights }`); per table `rows` (a number or `{ total }`,
  split by `sizes`, or `{ perTenant }`, exactly that many in every tenant, which does not combine with `sizes`) or
  `children` (`of` a generated table through a `v.id(of)` field, `count` per parent: a number, `{ min, max }` or
  `{ values, weights }`), and `dependsOn` (tables an override reads with `ctx.ref`, generated first); per field (by
  path: `a.b`, `items[]`, `tags{}`): `presence` (optional fields only), `min`/`max` (number and int64 values, string and
  bytes lengths, array and record entries), `int`, `time`, `ref` (`uniform`, `sequential`, `{ zipf, scatter? }`),
  `weights` (union members by index or literal value), `probability` (booleans), `values` (pick from a list, each
  checked against the field's validator); `overrides` compute top-level fields from a context (`random`, `int`,
  `pick`, `row`, `id`, `parent`, the `doc` so far, `ref(table, row)`, `count(table)`). Validator refinements
  (`.min()`, `.max()`, `.int()`, `.email()`, `.url()`, `.uuid()`) are honored: generated emails and URLs fit the
  length bounds, and a config that cannot (a `.uuid().max(30)`, `int: false` on an `.int()`, a `time` window outside
  `.min()`/`.max()`) is refused. A config that does not fit the schema throws `SyntheticConfigError` naming the table
  and field (unknown fields, spec keys that do not apply to the field's type, a `.regex()` string or a `v.file()`
  without `values`, a required reference to a table that is not generated or has no rows in some tenant, too many rows
  for the ids window, ...). Optional references to tables that are not generated and optional files are left out.
  A reference to the field's own table (`orders.replaces`) can point at a later row of that table: Ember does not
  check that a referenced document exists.
  Tables a tenant shard cannot write (`.replicated()`, replicas, required `.e2ee()`) are refused. The shard field
  (nested paths too) and the `children` field are filled by the generator and take no spec or override.
- **Zipf:** rank 0 is the hottest. Without `scatter`, rank r is row r (the oldest rows are the hot ones); with
  `scatter: true` a seeded bijection (a Feistel network, O(1) memory) spreads the hot rows over the table, the same
  rows for every field that references that table in that tenant. For tenant sizes, `scatter` shuffles which tenant
  is the largest.
- **`Rng`:** the generator's PRNG (sfc32, `new Rng(seed)`, `next()`, `int(min, max)`, `pick(xs)`) is exported for
  workloads that draw from the same kind of stream as the data.
- **Checks:** `values` are checked when the config is built; what overrides return is not, unless you ask:
  `rows({ check: true })`, or a sink's `check: data`.
- **Ids:** `<prefix>_<ULID>` minted with the server's `makeIdMicros`, the ULID carrying the creation time in µs, as
  compact storage keys the row by it (PLAN §2): distinct µs per (shard, table) in `[ids.end - spanMs, ids.end)`,
  ascending in row order (appends to the B-tree), a child right after its parent. `ctx.db.insert(table, doc, { id })`
  takes such an id on any table, so references stay valid without an id map, within the engine's window
  `[now - 30 days, now + 60 s]`: set `ids.end` to the load time when loading through mutations.
- **Memory and cost:** nothing is kept between rows (a million rows stream with a bounded heap). Random access into a
  `children` table (`doc`, `id`, a reference to that table, `rows` starting past row 0 with `start` or `after`) first
  walks the table's parents once per tenant to count children, keeping one number per 1,024 parent rows (for the 64
  most recently used tenants per table), then costs up to 1,024 child-count draws per lookup. References to a `rows`
  table, and streaming from row 0, cost O(1) per row.

Two sinks:

```ts
// 1. Batches for a loader mutation (one (shard, table) each, `maxDocs` 500 / `maxBytes` 512 KiB by default;
//    `check: data` checks every document first):
for (const b of loaderBatches(data.rows(), { check: data })) await client.mutation(api.load.batch, { table: b.table, docs: b.docs }, { shard: b.shard });
//    the app's mutation: for (const { _id, ...fields } of docs) ctx.db.insert(table, fields, { id: _id });

// 2. An `ember export` ZIP, streamed in chunks, for `ember import ember <zip>`:
for (const chunk of emberExportZip(data.rows())) out.write(chunk);
```

A raw import (`ember import ember`) makes the tables it writes ones for imported documents (contracts.md "Importing from
Convex"); load through mutations for the storage a running app has.
