# Routing: routable tokens and global indexes (#248)

> **Status:** proposed, revision 1 (2026-12-23). Nothing here is implemented. §1 lists the decisions with a
> recommendation each; §2 (tokens) gets an independent security review before slice 1 is written. Numbers marked
> *expected* are derived from the storage layout and are measured by the slice that §6 names.

**Goal.** An HTTP request with no session has to find the tenant's shard. In a single-database app one table answers,
since it is indexed by token. In Ember that row lives in `org:<id>`, and the request does not name the org. Two cases:

- **The app made the value** (OAuth state, download ticket, setup link, invitation, share link, push-action token): the
  value itself can carry the route. **Routable tokens**, §2: no directory, no write, no Durable Object before the shard.
- **Somebody else made the value** (the mailbox address in a Gmail push, a Microsoft Graph subscription id, a device push
  token): only an index over every shard can answer. **Global indexes**, §3: entries in the shard catalog's buckets
  (#218), written by each shard's outbox after its commit.

The issue predates Hyperscale. It put the index in `global:main`; [`catalog.md`](catalog.md) §3.1 since reserved the
`gidx` namespace in the buckets for it, and D16 keeps singletons off the write and the lookup path.

Neither half changes the wire protocol or what an acknowledged mutation means: a token is a string the app carries, and
an index entry is derived data delivered after the commit, as external indexes are.

## 1. Decisions

| # | Question | Recommendation | Main alternative, and why not |
|---|---|---|---|
| T1 | What a valid token proves | Only that this deployment minted it, for this purpose, and when it expires. **The row in the shard decides access** | A self-contained grant (a JWT with claims): it cannot be revoked or used once without a row, and a leaked key would grant access. With T1 a leaked key only routes |
| T2 | Is the shard name visible? | **Never.** One format, with the name encrypted (§2.2) | A readable `<shard>.<random>` with an opaque option: the default then leaks tenant ids in every shared link, to save one HMAC |
| T3 | Which key | Its own: `EMBER_TOKEN_SECRET[_R<n>]` | The file-URL secret: `--files` drops all but one older generation and is documented as harmless (its URLs live an hour). Two such rotations would kill every open invitation |
| T4 | What a rotation does to live tokens | `ember keys rotate --tokens`: the new generation signs, **every older one keeps verifying**. Deleting them is a separate, explicit act | Keep two generations, as `--files`: silent loss of links that live for months |
| T5 | Expiry | Inside the token, authenticated, **required** at mint: `ttlMs`, or the word `"never"` | A default: whoever forgets it gets either a link that dies too soon or one that never does |
| T6 | Purpose | Required, authenticated, **not carried**. A token of another purpose is simply `invalid` | Carried in clear: tells a stranger what the link is, and invites code that branches on it |
| T7 | Binding to a browser or a user | Optional `bind`, authenticated, not carried | None: OAuth `state` needs it (§2.5), and without it each app invents its own |
| T8 | One-time use | The row's job, in one mutation of the token's shard (§2.6) | A runtime table of spent tokens: a second truth next to the row, and a write for tokens that do not need it |
| G1 | Where entries live | `gidx` in the catalog's buckets, one bucket per key | `global:main` (D16); D1 (one writer for the environment); KV (up to 60 s stale, no conditional write) |
| G2 | What is delivered | **State, not operations:** "at version v, this row has / does not have this key" | A log of operations with sequence numbers: one more row per write in the source, and a gap means a full resync |
| G3 | Privacy of keys | The bucket stores a **keyed digest**, never the key. Equality lookups only | Clear keys: a dump of 32 objects would list every customer's mailboxes. #228 adds clear, ordered keys for the indexes that ask for ranges |
| G4 | Two claimants of a key | Both are returned; the caller proves each one in its shard | First claim wins: needs a synchronous claim in another object before the commit. Out of scope (§8) |
| G5 | Who may look up | HTTP actions and **internal** actions. A public `action()` is refused | Any action: one forgotten check makes a public "which tenant has this mailbox?" oracle |
| G6 | Staleness | Every answer says `complete` and `lagMs`; a bucket that cannot answer is an error, never an empty list | Silence: a webhook handler would drop events while an index is being built |
| G7 | Existing tables, removal, lost buckets | One mechanism: a **build number** per index, and `ember deploy`'s walk over the shards, as `.due()` has | Lazy, at each shard's next wake: an idle tenant would be missing with nobody told |

**Needs the bucketed catalog.** As catalog.md §3.1 says, deploy and codegen refuse a `{ global: true }` index on an
environment in the `global` layout. Tokens need nothing and work everywhere.

## 2. Routable tokens (slice 1)

### 2.1 API

```ts
// In a mutation of org:<id> (or an action that runs in it): the token routes to the shard that mints it.
const t = ctx.tokens.mint({ purpose: "invite", ttlMs: 7 * DAY });      // { token, hash, expiresAt }
ctx.db.insert("invites", { tokenHash: t.hash, email, expiresAt: t.expiresAt, usedAt: null });

// In an HTTP action or an action, with no shard known yet:
const r = await ctx.tokens.verify(raw, { purpose: "invite", kind: "org" });
if (!r.ok) return new Response(null, { status: r.reason === "expired" ? 410 : 404 });
await ctx.onShard(r.shard).runMutation(internal.invites.accept, { tokenHash: r.hash });
```

- **`mint({ purpose, ttlMs, bind? })`** exists in mutations and in actions that have a shard (an HTTP action has none and
  runs a mutation). It is synchronous. It always names the caller's own shard: no argument can choose another. The
  randomness is `crypto.getRandomValues`, never `ctx.random()`, which a client can replay. A local run (offline,
  optimistic) cannot mint, as it cannot use `ctx.storage`: the secret is not on the client.
- **`verify(token, { purpose, kind?, bind? })`** exists in actions and HTTP actions. It is async, reads only the Worker's
  env and makes no request of any kind. It answers `{ ok: true, shard, hash, expiresAt }` or `{ ok: false, reason }`.
- **`tokenHash(token)`** is a pure export for code that already knows the shard. `null` when the string is not in the
  token format.
- Inside a component both use the component's own path as part of the purpose, so `invite` in the app and in a component
  never accept each other's tokens.

The issue's `bytes` option is dropped: 128 random bits are enough for every use, and one size means one format.

### 2.2 Format

`et1_` followed by base64url, without padding, of:

| Bytes | Field | |
|---|---|---|
| 2 | `gen` | key generation that signed (the `n` of `_R<n>`), so exactly one key is tried |
| 4 | `exp` | expiry in Unix seconds; `0xFFFFFFFF` = never |
| 16 | `nonce` | random |
| 32·k | `body` | encrypted: 2-byte length, the shard's name in UTF-8, zeros up to a multiple of 32 |
| 16 | `tag` | HMAC-SHA256, truncated to 128 bits |

A shard `org:<ULID>` is 30 bytes, so its token is 70 bytes, **98 characters**. The longest legal shard name (635 bytes)
gives about 910. `verify` refuses anything longer before decoding. The prefix lets secret scanners and Ember's own log
scrubbing (`@freecorps/ember-sentry`) recognize a token; it also carries the format's version.

**Keys.** From the secret of the generation, two subkeys: `Kenc = HMAC(secret, "ember/token/1/enc")` and
`Kmac = HMAC(secret, "ember/token/1/mac")`.

**Encryption.** `body = plain XOR HMAC(Kenc, nonce ‖ counter)`, one block per 32 bytes: a pseudorandom function in
counter mode. **Then the MAC**, over `Kmac`, of these fields, each preceded by its length: `"et1"`, the component path,
the purpose, `bind` (absent and empty differ), `gen ‖ exp ‖ nonce`, `body`. Encrypt-then-MAC, so nothing is decrypted
before the tag is checked.

*Why not AES-GCM:* `mint` runs inside a mutation, which is synchronous (D6), and WebCrypto is not. The server package
already has a synchronous HMAC-SHA256 (`sigv4.ts`), used for file URLs. The alternative is a synchronous AES from
`@noble/ciphers`, a new dependency of `packages/server`. This is the first thing the security review should judge.

**What the token shows a stranger:** that it is an Ember token, how many times the key was rotated, when it expires, and
the length of the shard's name rounded up to 32. Not the tenant, the purpose or the app's row.

### 2.3 Verification, in order

1. A string, at most the maximum length, with the prefix.
2. Strict base64url: decoding and encoding again gives the same characters, so one token has one spelling.
3. A length the format allows.
4. The key of `gen`. An unknown generation is refused without trying others.
5. The tag, compared in constant time (XOR of all 16 bytes, one comparison at the end).
6. The expiry, by the Worker's clock. Checked after the tag, so `expired` is only ever said to someone holding a token
   that was real.
7. Decryption; length and zero padding checked; `isValidShardName` (which refuses the directory's `_dir:` names).
8. `kind`, if given, against the shard's kind.

Steps 1 to 5 and 7 to 8 all answer `reason: "invalid"`. There is one other reason, `expired`. The caller of the API cannot
tell a forged token from one of another purpose, and neither can whoever sent it. A counter per reason goes into the
Worker's metrics; the token itself is never logged.

**Refused before any Durable Object request:** `verify` has no stub to call. The acceptance test counts requests (§7).

### 2.4 Key and rotation

- **Name.** `EMBER_TOKEN_SECRET`, generations `EMBER_TOKEN_SECRET_R<n>` (contracts.md "Key rotation"). `ember deploy`
  generates it once when no generation is bound, as it does for `EMBER_STORAGE_SECRET`.
- **`ember keys rotate --tokens`** adds the next generation. New tokens use it, live ones keep working.
- **`--prune-old-generations --yes`** (with `--tokens`) deletes every generation below the previous one, and says that
  links signed by them stop working, `"never"` ones included. Same flag and meaning as with `--auth-secret`.
- **`--tokens --emergency --yes`**, for a leaked key: a new generation, and every other deleted. Every link already
  sent stops working. Rarely needed, because of T1: with the key alone an attacker can make a request reach a shard,
  where no row has that hash.
- **During a rotation** a Worker isolate still on the older version can see a token of the newer one for some seconds and
  answers `invalid`. File URLs have the same window today. It is counted apart (`generation ahead`), so it can be seen.
- **No secret bound:** `mint` and `verify` throw `TokenSecretMissing`. Only with `EMBER_ENV = "local"` is there a fixed
  development secret. File URLs warn and use the development secret instead; for tokens that would mean anyone could mint.
- **Previews** have their own secret, so a production link does not open in a preview with copied data.

### 2.5 `bind`

OAuth's `state` must belong to the browser that started the flow. Otherwise an attacker starts it, stops before the
callback, and sends the callback's URL to a victim, whose session gets linked to the attacker's account. A signature does
not help: that token is real. So the app sets a random cookie, passes its value as `bind`, and passes the cookie again
when verifying. The same serves "only this user may open the link" (`bind: userId`). At most 256 bytes.

### 2.6 One-time use, revocation and races

The row holds `tokenHash`, indexed, and whatever makes it spent. One mutation reads and spends it:

```ts
const row = ctx.db.query("invites").withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash)).unique();
if (!row || row.usedAt !== null || row.expiresAt <= ctx.now) throw new InviteGone();
ctx.db.patch(row._id, { usedAt: ctx.now, usedBy: args.userId });
```

- **Two requests at once.** A shard runs its mutations one at a time, so exactly one sees `usedAt === null`. Nothing more
  is needed, and nothing weaker works: a check in the action followed by a mutation is a race.
- **The answer is lost and the client retries.** The second call finds the row spent. An app that wants to answer "yes,
  that was you" compares `usedBy`.
- **The row checks the expiry too.** The token's own expiry is judged by the Worker's clock some time before the mutation.
- **Revoking** is deleting or marking the row. Nothing has to be told to anyone.
- **A restore brings spent tokens back.** After `ember restore` to a point before the use, the row is unspent again. The
  expiry bounds it, which is one more reason to keep it short; the restore's documentation gets this line.
- **Store the hash, not the token,** so that a dump of the table opens nothing. It is SHA-256 of the token's bytes; a salt
  would add nothing to a value with 128 random bits. The token does pass through the result of the mutation that minted
  it, which the shard keeps for deduplication until it is acknowledged or expires, as upload tickets do.
- **Mail scanners open links.** A `GET` must not spend a token: show a page whose button sends a `POST`. The docs also say
  to answer with `Referrer-Policy: no-referrer`.

### 2.7 Development and tests

- **`ember dev`:** works with no configuration (the development secret).
- **`emberTest`:** `ctx.tokens` works in every function; `t.tokens.verify(...)` and `t.tokens.expire(ms)` through the
  harness's clock, and `t.tokens.rotate()`.
- **Vectors:** the format is pinned by fixed test vectors, checked in Node, Bun and workerd, so no refactor changes it.

### 2.8 Cost

One mint is two HMACs for a name of up to 30 bytes, plus one SHA-256. On the development laptop, under load, the pure
JavaScript HMAC took 43 to 107 µs per call and the hash 23 to 29 µs, so a mint should stay near 0.2 ms. `verify` uses
WebCrypto. No row is written by Ember, and no request is made. Slice 1 measures both in workerd.

## 3. Global indexes (slice 2)

### 3.1 API

```ts
defineTable({ provider: v.string(), address: v.string(), /* … */ })
  .index("by_provider_and_address", ["provider", "address"], { global: true });

// in an HTTP action or an internal action
const r = await ctx.directory.lookup("mailboxes.by_provider_and_address", ["google", address]);
// { claimants: [{ shard, id }], cursor: string | null, complete: boolean, lagMs: number | null }
```

The option keeps the ordinary index in each shard and adds one entry in the directory per row. The name and the key are
typed from the schema. A lookup takes **every** field of the index, by equality. A row in which any indexed field is
missing has no entry (as with `sparse`): "which tenant has no address?" is not a routing question.

**Refused at codegen, each with its reason:** encrypted fields and `_bi_*` columns of an `.e2ee()` table (a blind index is
keyed per organization, so it cannot match across them); `.replicated()` and replica tables (every shard already has the
row); more than 64 global indexes in an app.

### 3.2 Tables

**In the bucket** `_dir:<b>`, namespace `gidx`:

| Table | Row | Written |
|---|---|---|
| `_ember_dir_gidx` | `(ix, dk, src, id)` primary key, `WITHOUT ROWID`; `ep`, `bld` | once per change |
| `_ember_dir_gidx_sources` | `src`, `shard` (unique), `ep`, `ver` (the source's mark), `floor`, `nonce` | once per delivered batch |
| `_ember_dir_gidx_indexes` | `ix`, `index_id` (unique), `ready` (build) | once per build |

**In the source shard:**

| Table | Row | Written |
|---|---|---|
| `_ember_gidx_out` | `(b, index_id, key, id)` primary key, `WITHOUT ROWID`; `ver`, `at` | inserted with the change, deleted once delivered |
| `_ember_gidx_targets` | `b`, `ep`, `nonce`, `attempts`, `next_at`, `last_error` | at first contact and on failures |
| `_ember_gidx_job` | the one resend in progress: indexes, buckets, cursor | during a backfill or a resync |

- **`index_id`**: 8 bytes of the SHA-256 of (table, index name, fields, key mode, format of the key encoding). Any isolate
  computes it. A rename or a change of fields is a new index.
- **`b`**: `stableHash` over the route key catalog.md §3 fixes (`fmt ‖ indexId ‖ 0x00 ‖ encodedKey`), mod N. It is
  synchronous, so the mutation computes it.
- **`dk`**: `HMAC-SHA256(EMBER_DIRECTORY_SECRET, index_id ‖ encodedKey)`, truncated to 16 bytes. Computed **at
  delivery**, with WebCrypto. In the mutation it would cost about 0.1 ms of JavaScript per row, too much for a mutation
  that writes a thousand.
- The outbox holds the key in clear. That is the tenant's own shard, which has the row itself.

**Differences from catalog.md §3**, to be written there with slice 2: the order key holds the digest in the place of
`encodedKey` for this key mode, the source is a number rather than its name, and rows are resent by build (§3.7) rather
than on `EMBER_DIR_GEN`'s signal, which wakes no idle shard.

### 3.3 From the commit to the bucket

1. **In the mutation's transaction**, for every changed row whose key differs before and after, one outbox row for the
   old key and one for the new: "this pair has to be looked at". A pair already waiting only gets its `ver` raised, so ten
   edits are one delivery. An unrelated edit of the row writes nothing.
2. **After the commit** the shard drains in the background, with the alarm as fallback, armed at most once per 30 s. Up to
   500 pairs per batch, **one batch in flight per bucket**, up to 8 buckets at once. A bucket that fails backs off alone,
   from 1 to 60 s. Nothing is ever parked: a batch cannot fail because of its data.
3. **When a batch is sent**, in one synchronous step the shard reads its current version `v` and, for each pair, whether
   the row has that key **now**. The batch says `(ep, v)` and for each pair `present` or `absent`.
4. **The bucket applies it in one transaction** if `(ep, v)` is not below the source's mark: upserts the present pairs,
   deletes the absent ones, raises the mark. Below the mark it changes nothing and answers `behind`.
5. **On the ack** the shard deletes each outbox row whose `ver` is still at most `v`. A row changed meanwhile stays.

**Why this is exact.** What a batch says is a function of the shard's state at `v`, and versions only grow.

- *Delivered twice, or a crash before the ack is recorded:* the same or a newer state is applied again.
- *An abandoned call lands late:* it carries a lower `v` and is refused. With an equal `v` it says the same thing the
  bucket already holds.
- *Two pages at the same version:* both apply, since equal is not below.
- *A change during the delivery:* its `ver` is above `v`, so its row survives the ack.
- *Many shards writing one key:* each owns its own entries (`src` is in the primary key) and its own mark. They never
  conflict, so no order between them is needed.

`ep` covers the cases in which versions do not only grow (§3.6).

### 3.4 A key that moves, or that two shards claim

- **Within a shard**, the old key and the new one may be in different buckets. For a moment a lookup can find the row
  under both or under neither.
- **From one tenant to another** it is a delete in one shard and an insert in the other. The same moment exists.
- **Two claims:** the lookup returns both, always. A tenant can type somebody else's address into its own row, so **a
  claimant is a candidate, never proof.** The caller asks each shard, and the shard checks something the impostor does not
  have: the `clientState` stored with the Graph subscription, an OAuth grant that works for the mailbox.
- **A flood of false claims** must not hide the true one. A page has up to 1,000 claimants and a `cursor`; a handler that
  must not miss one reads to the end. The docs' example does.

### 3.5 Lookup: authority, staleness, limits

- **One request to one bucket.** No singleton, no root. The Worker computes the bucket and the digest; the bucket reads the
  key's entries and one row per distinct source (its name and its floor).
- **`complete`** is false until every shard has sent its rows for the current build (§3.7), and when the bucket has lost
  its data. A webhook handler that finds nothing and reads `complete: false` answers 503, and the provider tries again.
- **`lagMs`** is the longest time from commit to delivery that this bucket saw for this index in the last minute, `null`
  without traffic. It cannot know of a delivery that has not arrived: a shard whose drain is failing shows in that
  shard's `inspect` and in `ember index status`.
- **No bucket, no answer:** two tries, then `Unavailable`. Never an empty list.
- **Authority.** The answer crosses tenants, so `ctx.directory` works in HTTP actions and internal actions. A public
  `action()` gets `DirectoryForbidden`, and has to call an internal action on purpose. A component sees only its own
  tables' indexes. The docs say what a rule cannot check: verify the webhook's signature first, and never return the list.
- **Load.** Lookups and deliveries share the buckets with shard registrations, which must win. Two new admission classes
  (catalog.md §2): deliveries are shed above 400/s per bucket, lookups above 600/s, both below re-registrations (800/s). A
  shed lookup is retried once, then `Unavailable`. These are starting values; slice 2b measures them.

### 3.6 When a shard's history breaks

After a restore, versions go back, and rows that were delivered no longer exist. The mark alone cannot sort that out, so
each source has an epoch `ep` per bucket, **issued by the bucket**, because a number kept in the shard is rolled back with
it.

A shard that has no epoch for a bucket asks for one, with a random nonce that it stores first: the bucket answers the
next epoch, or the same one for a repeated nonce. Then the shard resends all of its rows for that bucket, and ends with
`floor = ep`: every entry of this source with a lower epoch is void from then on. Lookups skip void entries at once; a
sweep deletes them.

| Event | How it is noticed | What happens |
|---|---|---|
| `ember restore` of the shard | `restoreFinish` drops the epochs in its transaction; no drain runs while a restore is pending | New epoch and resend, per bucket |
| The platform lost the shard's last writes | A live delivery is answered `behind` | The same |
| `ember import` (rows bypass the commit) | `importBegin` records the debt | The same at `importFinish`, or 15 min after the last call, as `.due()` does |
| An operator accepted a half-saved transaction | `accept` records the debt | The same |
| The index left and came back in this shard (a rollback, then a new deploy) | The migration that adds it finds a build already done | The same |
| The bucket lost its data | It has no row for the source, or no `ready` for the index | `complete: false` at once; active shards resend by themselves; the operator starts a rebuild (§3.7) for the idle ones |

Buckets are never restored (catalog C6), so there is no bucket rollback, only loss.

### 3.7 Builds: a new index, a removed one, a lost bucket

`ember deploy` gives each global index a build number when the index was not in the version that was live, or when it
cannot be sure (the cases `.due()` lists for its own walk, due-indexes.md §6.1). The numbers go up with the version, as a
var `EMBER_GIDX`, so shard and bucket learn them from their env, at no cost, and a gradual deploy or a rollback stays
consistent. The var has one number per index, and higher ones for single buckets where a rebuild was limited to them (the
shape `EMBER_DIR_GEN` has): "the build" of an index below always means **for that bucket**. Without the CLI (embedded) it
is 1.

1. **The shard** compares the last build it finished with the env's at boot. For the buckets whose number is higher, it goes
   over the table in pages of 500 rows from its alarm and sends their rows in the same lane as §3.3, so changes and pages
   never overtake each other. The cursor is saved.
2. **The walk** calls every shard of the catalog (`POST directory/arm`, 50/s), which wakes the idle ones and says when each
   is done. Same code, record and resume as the `.due()` walk. A lossy catalog is walked and reported, never marked ready.
3. **`ready`**: once every shard is done, the CLI sends each bucket the build. From then on answers say `complete: true`,
   and entries of older builds are void.
4. A shard that cannot finish (a refused migration) keeps the index incomplete. The deploy names it. After reading the
   list an operator can run `ember index ready <index> --accept-missing --yes`.

**Removal:** when the version without the index is alone in service, the deploy tells each bucket to drop it. That is a
range delete in pages. A bucket never decides this from its env, where a rollback would look the same.

**A lost bucket:** `ember index rebuild <index> [--bucket b] --yes` starts a build for that bucket: only its rows are sent,
and the other buckets keep their number and stay complete. Like `reregister` (catalog.md §4.3), which will print this
command, it deploys the running version again with the new var, which restarts every Durable Object.

### 3.8 Deletion and tenant erasure

Deleting the rows deletes the entries, by the normal path, and that is how an app erases a tenant. For a shard that is
simply abandoned, `ember index forget <shard> --yes` sets its floor above any epoch in all buckets: its entries are void
at once, and the sweep deletes them. The command waits for the sweep and says when it ended.

The sweep reads the bucket's entries in key order, 1,000 rows per alarm turn, and runs only when a floor or a build
changed. An index by source would make it cheaper and double the cost of every write; this event is rare. Cloudflare keeps
30 days of history of a Durable Object, which Ember cannot shorten, for buckets as for shards.

### 3.9 Privacy and inspection

- **A bucket holds** digests, shard names (as the catalog does) and document ids. Without the secret, nobody can test
  whether an address is in it.
- **An operator asks, and cannot browse:** `ember index lookup <index> '["google","a@b.example"]'` through the admin API,
  written to the audit log without the key. `ember index status` and the dashboard show per index: entries, build,
  completeness, lag, void entries left to sweep, and shards that are failing to deliver.
- **`EMBER_DIRECTORY_SECRET`** is generated by the deploy and is not rotated by `ember keys rotate`: a new secret means
  new digests, so it is a new build. If it leaks **together with** a bucket's content, addresses can be guessed and
  tested; nothing can be forged. Rotation is a follow-up.
- **Without the secret** (an embedded runtime that did not set it), a mutation does not fail: the shard records that it
  owes a resend, logs it once, and lookups throw `DirectorySecretMissing`.

### 3.10 Cost

*Expected* rows written, for one row with one global index:

| Change | In the shard | In the buckets |
|---|---|---|
| Insert or delete | 2 (outbox row in and out) | 1 |
| Update that changes the key | 4 | 2 |
| Update that does not | 0 | 0 |
| Per batch of up to 500 pairs | 0, plus at most one alarm per 30 s | 1 (the mark) |

A lone insert is therefore 3 rows and one mark, and one request to a bucket. "One directory write per indexed write"
(the issue's criterion) holds for entries; the mark is paid once per batch and cannot be avoided without losing exactness.

*Expected* size: about 85 to 100 bytes per entry and 70 per (source, bucket). 100M indexed rows are about 10 GB, or
300 MB in each of 32 buckets. The buckets' 7 GB alert is shared with the catalog.

### 3.11 Development and tests

`ember dev` creates bucketed state by default, so global indexes work there; a local state still in the `global` layout
refuses them like any other environment. Its reload walks the local shards when a build changes.

`emberTest` runs the same bucket and source code over its own SQLite (`packages/server/src/gidx.ts`, no Cloudflare
API). By default a delivery follows each mutation. `t.directory.hold()` and `t.directory.deliver()` let a test see the
lag, and `t.directory.failNext(n)` (which exists) also covers lookups.

## 4. Invariants and the model

1. A valid entry of source `s` was true of `s`'s committed state at some version not below any older delivered one.
2. When `s` has delivered everything and nothing else is written, the valid entries of `s` are exactly its rows' keys.
3. An acknowledged outbox row whose pair changed after the batch was read is never deleted.
4. `complete: true` implies that every shard the catalog listed, less those an operator accepted, has sent its rows.
5. No lookup and no delivery calls a singleton, except the catalog's first contact of an index with a bucket.
6. No failure of a bucket delays or fails a mutation.

A small exhaustive model (`packages/runtime/test/gidx-model/`, a CI row, under a minute) covers 1 to 4: two sources, two
buckets, one key that moves, with lost, duplicated and late calls, a crash at every step, one restore, one bucket loss,
one rebuild of a single bucket. It must catch these seeded bugs: `ack-ignores-ver`, `mark-strict` (equal refused), `no-mark`,
`epoch-from-source`, `floor-before-last-page`, `page-outside-the-lane`,
`ready-without-the-walk`, `build-not-per-bucket`.

## 5. Crash tests

In workerd, with an object killed at the step, each ending in invariant 2:

- the shard after the commit and before the drain; after the bucket's apply and before the ack; after the ack;
- the bucket in the middle of an apply (all or nothing), and between the root's first contact and the first row;
- the shard in the middle of a backfill page, and between the last page and the floor;
- a restore of the shard: to before the insert, to before the delete, and of the undo;
- a late duplicate of a batch after a newer one, and after a new epoch;
- one bucket down for a minute: the others keep up, mutations do not notice, and it catches up;
- an import interrupted and left; a bucket emptied by hand.

## 6. Slices and measurements

| Slice | Contents | Size (source + tests) |
|---|---|---|
| **1a** | `packages/server/src/tokens.ts`, `ctx.tokens`, runtime secret, `emberTest`, vectors | ≈ 500 + 600 |
| **1b** | CLI: secret at deploy, `keys rotate --tokens`; docs; invitations in `examples/files-auth-jobs` | ≈ 250 + 350 |
| **2a** | `gidx.ts` (source and bucket, pure), the model, schema option, types, codegen. Deploys refuse the option until 2c | ≈ 900 + 900 |
| **2b** | Runtime: drain, bucket calls, admission, `ctx.directory`, restore, import, accept; crash tests; singleton guard rows | ≈ 900 + 1,200 |
| **2c** | CLI: builds, walk, `ember index status, lookup, rebuild, ready, forget`; admin endpoints; dashboard | ≈ 900 + 700 |
| **2d** | Docs, a webhook example, the Cloudflare run, the criteria one by one | ≈ 200 + 300 |

1a and 1b do not depend on 2. The codemod's part (recognizing the nine patterns) belongs to #238 and comes after.

**Measured:**

| Number | Where | Bar |
|---|---|---|
| CPU of `mint` and `verify`; characters of a token | 1a, workerd | reported; `verify` of junk under 0.1 ms |
| Durable Object requests for a refused token | 1a, workerd | 0 |
| Rows written in the shard and the bucket, per case of §3.10 | 2b, workerd | the table |
| Singleton calls of a lookup and of a delivery | 2b, singleton guard | 0 in steady state |
| Cost added to a mutation, with and without a global index | 2b, local benchmark | reported |
| Bytes per entry; rows per second of backfill | 2b, local | reported |
| Commit to lookup, p50 and p99, at 100 and 5,000 indexed writes/s over many shards; lookup p50 and p99; what the admission limits should be | 2d, Cloudflare | p99 under 1 s at 5,000/s (#228's target) |

The Cloudflare run gets its plan, cost and pass criteria approved first, as every remote run.

## 7. Acceptance criteria of the issue

| Criterion | Shown by |
|---|---|
| A forged, expired or rotated-out token is refused in the Worker without a Durable Object request | 1a, counting stubs; also wrong purpose, wrong `bind`, each byte flipped, and every shorter length |
| The 6 app-minted patterns route by the token alone; the 3 provider patterns through the directory | 1b and 2d, one test per pattern |
| An entry appears after an insert, moves on an update, disappears on a delete; crash and resync tests match `.replicated()` | §4, §5 |
| One directory write per indexed write, measured | 2b (§3.10) |

## 8. What others may build on, and what stays out

**#228 (global secondary indexes)** may rely on: state-based batches with `(ep, ver)` marks, the outbox, builds and the
walk, `complete` and `lagMs`, and the names `ctx.directory` and `{ global: … }`. `global: true` is its `"async"` with
hashed keys. It has to add: clear and ordered keys, projected fields, range reads over all buckets, and `"sync"`, which
means a claim before the commit.

**#229 (mergeable aggregates)** may rely on the same transport. A shard's partial result for a group is state, so sending
"my sum at version v is 41" under the same mark is exact without counting deliveries. It must not send increments.

**#225 (range-partitioned shards)** may rely on tokens: they carry the **logical** shard's name, so splitting a shard does
not break a link. It may use a global index as a *hint* for foreign ids. It must **not** route correctness through one: an
entry may arrive after the row. Its fallback needs either a registration before the commit, as the catalog's gate, or its
`WrongRange` retry.

**Out of scope:** unique keys across tenants (an app that needs one gives the key its own shard, `mailbox:<address>`,
whose mutations are serialized); reactive lookups, and lookups in queries or mutations; ranges and prefixes; reading one's
own write through the directory; tokens that carry data; routing a public function by its token argument, which would need
the client to know the shard before it opens a socket.

**Found on the way:** the file-URL signature is compared with `===` (`packages/runtime/src/files.ts`), which is not
constant time. Not known to be exploitable over a network; slice 1a adds the comparison helper and uses it there too.

## 9. Open points for the security review

1. HMAC in counter mode with a separate MAC key, against a new synchronous AES dependency (§2.2).
2. A 128-bit tag, and one key generation named in clear.
3. `expired` said only after a valid tag: is even that too much for some purpose?
4. `"never"`: allowed because share links need it, and only the row can end them.
5. The rule for public actions (G5): enough, or should the index name the functions that may look it up?
6. The unkeyed bucket number (§3.2): someone who chooses keys can aim at one bucket. The catalog accepts this for shard
   names; the admission classes bound the harm to deliveries and lookups.
