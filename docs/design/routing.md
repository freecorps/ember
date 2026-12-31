# Routing: routable tokens and global indexes (#248)

> **Status:** revision 4 (2026-12-23), after the independent security review and its recheck (PR #576 lists each finding
> with its answer). §2 (tokens) is slices 1a and 1b. Of §3 (global indexes), slice 2a has the protocol's two sides, the
> model and the schema; what they changed is marked **(2a)**. Numbers marked *expected* are derived from the storage
> layout and are measured by the slice that §6 names.

**Goal.** An HTTP request with no session has to find the tenant's shard. In a single-database app one table answers,
since it is indexed by token. In Ember that row lives in `org:<id>`, and the request does not name the org. Two cases:

- **The app made the value** (OAuth state, download ticket, setup link, invitation, share link, push-action token): the
  value itself can carry the route. **Routable tokens**, §2: no directory, no write, no Durable Object before the shard.
- **Somebody else made the value** (the mailbox address in a Gmail push, a Microsoft Graph subscription id, a device push
  token): only an index over every shard can answer. **Global indexes**, §3: entries in bucketed directory objects,
  written by each shard's outbox after its commit.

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
| G1 | Where entries live | **Index buckets**: N Durable Objects of their own, `_dir:gidx:<b>`, one per key (§3.2) | The catalog's buckets: strangers can drive lookups, and those objects gate new tenants. `global:main` (D16); D1 (one writer for the environment); KV (up to 60 s stale, no conditional write) |
| G2 | What is delivered | **State, not operations:** "at version v, this row has / does not have this key" | A log of operations with sequence numbers: one more row per write in the source, and a gap means a full resync |
| G3 | Privacy of keys | The bucket stores a **keyed digest**, never the key. Equality lookups only | Clear keys: a dump of 32 objects would list every customer's mailboxes. #228 adds clear, ordered keys for the indexes that ask for ranges |
| G4 | Two claimants of a key | Both are returned, **one claimant per shard**; the caller proves each one in its shard | First claim wins: needs a synchronous claim in another object before the commit. Out of scope (§8) |
| G5 | Who may look up | HTTP actions and **internal** actions. A public `action()` is refused | Any action: one forgotten check makes a public "which tenant has this mailbox?" oracle |
| G6 | Staleness | `complete` is false while any shard owes the bucket a resend or a backlog; a bucket that cannot answer is an error, never an empty list | Silence: a webhook handler would drop events while an index is being built |
| G7 | Existing tables, removal, lost buckets, restores | One mechanism: the shard **resends** an index, asked by a **build number** (with `ember deploy`'s walk, as `.due()` has) or by a broken history (§3.6) | Lazy, at each shard's next wake: an idle tenant would be missing with nobody told |

**Needs the bucketed catalog.** As catalog.md §3.1 says, deploy and codegen refuse a `{ global: true }` index on an
environment in the `global` layout. Tokens need nothing and work everywhere.

## 2. Routable tokens (slice 1)

### 2.1 API

```ts
// In a mutation of org:<id> (or an action that runs in it): the token routes to the shard that mints it.
const t = ctx.tokens.mint({ purpose: "invite", ttlMs: 7 * DAY });      // { token, hash, expiresAt }
ctx.db.insert("invites", { tokenHash: t.hash, email, expiresAt: t.expiresAt, usedAt: null });   // null = never expires

// In an HTTP action or an action, with no shard known yet:
const r = await ctx.tokens.verify(raw, { purpose: "invite", kind: "org" });
if (!r.ok) return new Response(null, { status: r.reason === "expired" ? 410 : 404 });
await ctx.onShard(r.shard).runMutation(internal.invites.accept, { tokenHash: r.hash });
```

- **`mint({ purpose, ttlMs, bind? })`** exists in mutations and in actions that have a shard (an HTTP action has none and
  runs a mutation). It is synchronous. It always names the caller's own shard: no argument can choose another. The
  randomness is `crypto.getRandomValues`, never `ctx.random()`, which a client can replay. A local run (offline,
  optimistic) cannot mint, as it cannot use `ctx.storage`: the secret is not on the client.
- **`verify(token, { purpose, kind, bind? })`** exists in actions and HTTP actions. It is async, reads only the Worker's
  env and makes no request of any kind. It answers `{ ok: true, shard, hash, expiresAt }` or `{ ok: false, reason }`.
- **`kind` is required**, one shard kind or a list. Otherwise a handler written for `org` could take a token minted in a
  `user` shard, and trust a row that its user controls.
- **`ttlMs`** is finite and at least 1, and the expiry fits the format; anything else throws. The token holds whole seconds,
  rounded up. **`expiresAt`** is that number times 1,000, the same from `mint` and `verify`, or `null` for `"never"`. A
  token is expired when `expiresAt <= now`.
- **`bind`**: when the option is present but `undefined`, `mint` throws, so a missing cookie never makes an unbound token.
  In `verify` a bad `bind` (missing, not a string, too long) is `invalid`, never a throw.
- **`tokenHash(token)`** is a pure export for code that already knows the shard. `null` when the string is not in the
  token format.
- Inside a component both sign the component's install path too (`"email/links"` for a nested one), so `invite` in the app
  and in a component never accept each other's tokens.

The issue's `bytes` option is dropped: 128 random bits are enough for every use, and one size means one format.

### 2.2 Format

`et1_` followed by base64url, without padding, of:

| Bytes | Field | |
|---|---|---|
| 2 | `gen` | key generation that signed (the `n` of `_R<n>`; 0 for the name without it), so exactly one key is tried |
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
counter mode. **Then the MAC**, over `Kmac`, of these fields in this order: `"et1"`, the component path, the purpose,
`bind`, `gen ‖ exp ‖ nonce`, `body`. Encrypt-then-MAC, so nothing is decrypted before the tag is checked.

**The encoding, pinned** (fixed vectors check every line, §2.7):

- Integers are unsigned and big-endian: `gen` 2 bytes, `exp` 4, the name's length 2, `counter` 4, starting at 0.
- In the MAC each field is a 4-byte length and its bytes. An absent `bind` is the length `0xFFFFFFFF` and no bytes, so
  absent and empty differ. The app's own component path is the empty string.
- Text is UTF-8 and strict: `mint` refuses a shard name, a purpose or a `bind` that is not well-formed (a lone
  surrogate would come back as another name) and an empty purpose, and decoding refuses invalid bytes. The secret is
  the UTF-8 bytes of the variable.
- `hash` is the SHA-256 of the whole token's characters, prefix included, in base64url (43 characters).

*Why not AES-GCM:* `mint` runs inside a mutation, which is synchronous (D6), and WebCrypto is not. The server package
already has a synchronous HMAC-SHA256 (`sigv4.ts`). GCM would bring a new dependency and a 96-bit nonce for no gain. The
security review accepted this construction.

**What the token shows a stranger:** that it is an Ember token, how many times the key was rotated, when it expires, and
the length of the shard's name rounded up to 32, which can tell its kind (`org:<ULID>` gives 98 characters,
`user:<ULID>` 140). Not the tenant, the purpose or the app's row.

### 2.3 Verification, in order

1. A string, at most the maximum length, with the prefix.
2. Strict base64url: decoding and encoding again gives the same characters, so one token has one spelling.
3. A length the format allows.
4. The key of `gen`. An unknown generation is refused without trying others.
5. The tag, compared in constant time (XOR of all 16 bytes, one comparison at the end).
6. The expiry, by the Worker's clock. Checked after the tag, so `expired` is only ever said to someone holding a token
   that was real.
7. Decryption; length and zero padding checked; `isValidShardName` (which refuses the directory's `_dir:` names).
8. The shard's kind against `kind`.

Steps 1 to 5 and 7 to 8 all answer `reason: "invalid"`. There is one other reason, `expired`. The caller of the API cannot
tell a forged token from one of another purpose, and neither can whoever sent it. A counter per reason goes into the
Worker's metrics. Ember's own logs and errors never hold a token, **but Cloudflare's do**: a deploy turns Workers Logs on,
and it records each request's URL. So the docs say to keep a link's expiry short, and for a sensitive one to put the token
in the URL's fragment, from which the page sends it in a `POST`.

**Refused before any Durable Object request:** `verify` has no stub to call. The acceptance test counts requests (§7).

### 2.4 Key and rotation

- **Name.** `EMBER_TOKEN_SECRET`, generations `EMBER_TOKEN_SECRET_R<n>` (contracts.md "Key rotation"). `ember deploy`
  generates it once when no generation is bound, as it does for `EMBER_STORAGE_SECRET`.
- **`ember keys rotate --tokens`** adds the next generation. New tokens use it, live ones keep working.
- **`--prune-old-generations --yes`** (with `--tokens`) deletes every generation below the previous one, and says that
  links signed by them stop working, `"never"` ones included. Same flag and meaning as with `--auth-secret`.
- **`--tokens --emergency --yes`**, for a leaked key: a new generation, and every other deleted. Every link already
  sent stops working. It needs neither the admin token nor an answer from the deployment. Rarely needed, because of T1: with the key alone an attacker can make a request reach a shard,
  where no row has that hash.
- **During a rotation** a Worker isolate still on the older version can see a token of the newer one for some seconds and
  answers `invalid`. File URLs have the same window today. It is counted apart (`generation ahead`), so it can be seen.
- **A Worker rollback after `--emergency` brings the leaked key back**, since secrets belong to versions. The command and
  the docs say so: after such a rollback run `ember deploy`, then the rotation again.
- **Nothing else may run meanwhile.** Two rotations at once can delete each other's work. A version that a deploy uploads
  before an `--emergency` deletes the leaked key, and starts after it, brings that key back. Two *first* deploys of an
  environment at once can each generate the first key: the last one wins, and the links minted in between end.
- **A write that failed** is looked up in the Worker's secrets, and the rotation goes on if it landed after all. If that is
  not known, nothing is deleted and the error says what to check: a second run could take the new generation for the one that
  signed until now, and prune the one that did.
- **At least 32 bytes.** A token lets its holder guess the secret offline, so a shorter one, set by hand, is refused
  like a missing one. The deploy generates 32 random bytes.
- **No secret bound:** `mint` and `verify` throw `TokenSecretMissing`. Only under `ember dev` (`EMBER_LOCAL_DEV=1`)
  is there a fixed development secret: `EMBER_ENV` is `local` in a deployed environment of that name too. File URLs warn
  and use the development secret instead; for tokens that would mean anyone could mint.
- **Previews** have their own secret, so a production link does not open in a preview with copied data.

### 2.5 `bind`

OAuth's `state` must belong to the browser that started the flow. Otherwise an attacker starts it, stops before the
callback, and sends the callback's URL to a victim, whose session gets linked to the attacker's account. A signature
does not help: that token is real. So the app sets a random cookie, passes its value as `bind`, and passes the cookie
again when verifying. The cookie is one per flow, `__Host-`, `Secure`, `HttpOnly` and `SameSite=Lax`. **`state` needs a
row too**, as every token (T1): without one, a leaked key could forge it. The same option serves "only this user may
open the link" (`bind: userId`). At most 256 bytes.

### 2.6 One-time use, revocation and races

The row holds `tokenHash`, indexed, and whatever makes it spent. One mutation reads and spends it:

```ts
const row = ctx.db.query("invites").withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash)).unique();
const expired = row && row.expiresAt !== null && row.expiresAt <= ctx.now;   // null: minted with "never"
if (!row || expired || row.usedAt !== null) throw new InviteGone();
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
- **Store the hash, not the token,** so that a dump of the table opens nothing. It is SHA-256 of the token's
  characters; a salt would add nothing to a value with 128 random bits. The token does pass through the result of the
  mutation that minted it, which the shard keeps for deduplication until it is acknowledged or expires, as upload
  tickets do.
- **Mail scanners open links.** A `GET` must not spend a token: show a page whose button sends a `POST`. The docs also say
  to answer with `Referrer-Policy: no-referrer`.

### 2.7 Development and tests

- **`ember dev`:** works with no configuration (the development secret).
- **`emberTest`:** `ctx.tokens` works in every function, by the harness's clock (`t.advance`); `t.tokens.verify(...)` and
  `t.tokens.rotate()`.
- **Vectors:** the format is pinned by fixed test vectors, checked in Node, Bun and workerd, so no refactor changes it.

### 2.8 Cost

One mint is two HMACs for a name of up to 30 bytes, plus one SHA-256, and `verify` runs the same code: one
implementation is one format. In local workerd, on a laptop under load, `mint` took 55 µs, `verify` 59 µs, a forged
token 28 µs and junk 2 µs (slice 1a). No row is written by Ember, and no request is made.

## 3. Global indexes (slice 2)

### 3.1 API

```ts
defineTable({ provider: v.string(), address: v.string(), /* … */ })
  .index("by_provider_and_address", ["provider", "address"], { global: true });

// in an HTTP action or an internal action
const r = await ctx.directory.lookup("mailboxes.by_provider_and_address", ["google", address]);
// { claimants: [{ shard, ids, more }], cursor: string | null, complete: boolean }
```

The option keeps the ordinary index in each shard and adds one entry in the directory per row. The name and the key are
typed from the schema. A lookup takes **every** field of the index, by equality. A row in which any indexed field is
missing has no entry (as with `sparse`): "which tenant has no address?" is not a routing question.

**Refused at codegen, each with its reason:** encrypted fields and `_bi_*` columns of an `.e2ee()` table (a blind index is
keyed per organization, so it cannot match across them); `.replicated()` and replica tables (every shard already has the
row); `_creationTime` (nobody knows a row's exact one); an install of a component that omits one (`omitIndexes`); more
than 64 global indexes in an app.

### 3.2 Where entries live

**Index buckets** are N Durable Objects named `_dir:gidx:<b>`: the same class as the catalog's buckets, with the same
N, as one more role. They are apart from the catalog's because lookups are the one load that strangers can drive, and
those buckets gate new tenants. First contact needs no call to the root, since a lookup computes its bucket (#228's
range reads will need the list), and neither kind of bucket can lose the other's data. The price is one role in
`directory.ts` and N more names in sizes, metrics and refusals; an idle object costs only its storage.

- **Every call carries the layout** (N and the incarnation) and is refused on a mismatch, as in the catalog. Stubs come
  from a helper beside `dirStub`.
- **The first call that writes gives the bucket its layout, and it keeps it for good.** It never empties itself on a
  mismatch, because a late call of an older version could then erase it. So nothing may write under a layout that can
  still be taken back: **a shard delivers nothing, and the CLI announces nothing, until the layout is `open`** (2b2, 2c).
  Without that rule, `migrate` (incarnation i1), a delivery, `migrate --abort` and a second `migrate` (i2) would leave a
  bucket that refuses every call for ever: the abort wipes the catalog's buckets, not these.
- **The name decides the role.** An older runtime does not know it, and would boot the empty object as an app shard and
  create the app's tables. Such an object takes its role back and drops them, **only if no table holds a row, a file or a
  job**. Otherwise it refuses every call, and `ember index status` names it. No app shard can have the name (shard names
  begin with a letter), but nothing is deleted on that assumption alone. What such a runtime writes by itself is no data:
  its own tables (`_ember_*`) and those of a full-text index. One that holds data stays an app shard, as a catalog bucket
  would, so every directory call is refused with `DirectoryRole` (2b). The name decides also when the object has a
  directory's marker and its stored role is gone: it starts empty, where a catalog bucket refuses to start.
- **`ember deploy --gradual`** is refused when the two versions differ in index-bucket support, as for the catalog's.

**Nothing changes the incarnation of an open layout while its buckets keep their data**, so no command that wipes index
buckets is needed. Every path that writes it was read (2b1):

| Path | What happens |
|---|---|
| `migrate --abort` (`directory-migrate.ts`) | the CLI refuses once the migration is open, and the root itself refuses then (`DirRoot.abort`). Before that nothing was delivered, by the rule above |
| a second `migrate` | does nothing on a bucketed environment. If the registry forgot the layout, the root refuses `start` with another record (`DirRoot.adopt`: a layout never changes) |
| the root loses its storage (`DirRoot.readopt`) | it adopts again the record that its caller, the secret or the registry holds, and nothing if two of them differ. The incarnation stays |
| a recorded loss, `reregister`, `ack-loss` | the generation changes, not the incarnation |
| a restore of a shard or of `global:main` | touches neither the root nor the secret |
| `ember destroy`, or a Worker created again (`directory-instance.ts`) | a new incarnation, and new, empty Durable Objects: the reset needs a Worker that is gone or a `Shard` namespace that is another one. `prune --previous-instance` is the operator's word for the same |
| the registry restored from a backup | an older row names the same incarnation, or none (above). The one exception: a backup taken **during** a migration that was then aborted and followed by another. If someone breaks the lock in that row and deploys, the Worker gets the secret of the aborted run |

In that exception, as with a secret changed by hand, the environment's incarnation does not change: the Worker carries a
wrong one. The root and the catalog's buckets hold the right one and refuse every call until the secret is repaired. An
index bucket that nobody has written to yet would take the wrong one and keep it. So the rule above must not be satisfied
by the Worker's own secret: a shard counts the layout as open when **a catalog bucket has accepted its registration under
that same incarnation** (it asks the root at first contact), and the CLI when the root's answer names it and says `open`.

**How a shard knows** (2b2). A bucket acknowledges no registration while the root says `closed`, nor one under a record
that is not the root's, and the shard stores the acknowledgment with its layout (catalog.md §4.2). `global:main` does not
register: its proof is the record (N and the incarnation) that it stores beside its marker (catalog.md §9.1), which
`open` writes when it can no longer be taken back, and an environment that was born bucketed at its first boot, since that
one was never closed. The marker alone says that some layout was opened, not which: with a secret that names another record
`global:main` has no proof, and writes to no bucket under it. Without the record it asks the root, and stores the marker
and the record when the root says `open` for the secret's own: after a restore to before `open`
(`--allow-catalog-rollback`, catalog.md §4.6), and where a runtime from before this one wrote the marker alone. Until then:

- **It keeps and sends nothing**: no outbox row, no lane, no alarm, and the walk of a build gets 0 from it. Nothing is
  lost, because the shard starts with `build = 0` once it knows, which owes all its rows.
- **Who asks.** A new shard registers before its first commit. One from before the migration registers by itself within
  24 h; the walk of a build and the end of a restore make it do so at once.
- **A shard that had sent before, and does not know now**, may be wrong in some bucket: a restore took it back to
  before its registration, or `global:main` runs a version without the secret, or with a wrong one. It notes
  that (meta `gidx_broken`), and follows the rule of §3.6 as soon as it knows again. It asks at every start, and from
  the alarm once a minute, also while idle. **Until it gets an answer the buckets still answer for what it had sent**, and may
  say `complete: true` over rows that the restore changed: exception (b) of §4. An ordinary shard has the layout
  stored, so a version without the secret changes nothing for it. `global:main` corrects itself at its first boot with
  the secret; until then a lookup can miss what it wrote meanwhile. Only a rollback made outside the CLI, or a secret
  deleted by hand, leads there: exception (c) of §4, and a rebuild wakes it.

**In an index bucket:**

| Table | Row | Written |
|---|---|---|
| `_ember_gidx` | `(ix, dk, src, id)` primary key, `WITHOUT ROWID`; `ep` | once per change |
| `_ember_gidx_sources` | `src` (`AUTOINCREMENT`, so a number never names a second tenant), `(ix, shard)` unique; `ep`, `nonce`, `ver`, `more`, `floor`, `build`; partial indexes on those with `more` and those forgotten (whose `ver` is the first pass that sees all their entries) | once per delivered batch |
| `_ember_gidx_indexes` | `ix`, `index_id` unique (null: removed, its rows are being deleted); `inc` (random), `build`, `ready`, `secret` (the check value of the one that `build` is made with), `since` (§3.7), `shed` (not complete before then, §3.5) | per build; `shed` at most once in 30 s |
| `_ember_gidx_sweep` | the one pass that is owed: its number, when it begins, its cursor, and whether another one follows, after the wait or at once | per pass, and per turn of it |

**In the source shard:**

| Table | Row | Written |
|---|---|---|
| `_ember_gidx_out` | `(b, index_id, key, id)` primary key, `WITHOUT ROWID`; `ver`, `at` | inserted with the change, deleted once delivered |
| `_ember_gidx_lanes` | `(index_id, b)`; `ep` (0: to be opened), `nonce`, `more` (what the bucket was last told), `owed`, `attempts`, `next_at`, `last_error`; partial indexes on what has to be opened, closed or resent, and on those that failed | at first contact, on failures, and when `more` changes |
| `_ember_gidx_state` | `index_id`; `epoch` (the engine's), `build`: the one the last finished resend covered, 0 = a resend is owed; `since`: the env's build when the lanes were last forgotten | per resend |
| `_ember_gidx_job` | the one resend in progress: index, bucket (null: all), `build`, cursor; after a broken history, the buckets in which the indexes are still to be opened (a bitmap) | during a resend |

- A **lane** is one index of one shard in one bucket. Everything below is per lane.
- **`index_id`**: 8 bytes of the SHA-256 of (component path, table, index name, fields, key mode, format of the key
  encoding), each preceded by its length. Any isolate computes it. A rename or a change of fields is a new index.
- **`b`**: `murmur3x86_32` over the route key's bytes (catalog.md §3: `fmt ‖ indexId ‖ 0x00 ‖ encodedKey`), mod N. It is
  synchronous, so the mutation computes it, and it is not keyed: a key would not stop someone who repeats one address.
- **`dk`**: `HMAC-SHA256(EMBER_DIRECTORY_SECRET, index_id ‖ encodedKey)`, truncated to 16 bytes. Computed **at
  delivery**, with WebCrypto. In the mutation it would cost about 0.1 ms of JavaScript per row.
- **A string in a key** has U+FFFD where it had a lone surrogate, in the pair, in the resend and in the lookup, because
  that is what SQLite gives back.
- The outbox holds the key in clear. That is the tenant's own shard, which has the row itself.
- **Every write of either side goes through the turn guard** (#493), since a memory kill can keep part of a transaction. A
  shard found half saved waits for the operator, as today. An index bucket found half saved empties itself, which is the
  loss of §3.6: its data can always be sent again.

**Differences from catalog.md §3 and §3.1**, to be written there with slice 2: objects of their own, no occupancy group,
the digest in the place of `encodedKey` for this key mode, the source as a number, and resends asked by build rather than
by `EMBER_DIR_GEN`, which wakes no idle shard.

### 3.3 From the commit to the bucket

1. **In the mutation's transaction**, for every changed row whose key differs before and after, one outbox row for the
   old key and one for the new: "this pair has to be looked at". A pair already waiting only gets its `ver` raised, so ten
   edits are one delivery. An unrelated edit of the row writes nothing.
2. **After the commit** the shard drains in the background, with the alarm as fallback. The alarm is set in the turn
   that writes the pairs, when none is due within 30 s, and a boot that finds pairs waiting sets it. Up to 500 pairs and
   1 MiB of keys per batch, **one batch in flight per lane**, at least 200 ms between two batches of a lane, up to 8
   lanes at once. A lane that fails backs off alone, from 1 to 60 s. If its call got no answer, then until one does it is
   one of the *hung* lanes, which share 2 slots of their own: a bucket that hangs holds a slot for the time of its time-out,
   and must not keep it from a bucket that answers. A bucket that refused a call has answered, so its lane is not one of
   them, and goes before all others once its wait is over (§3.5 says why); but such lanes hold at most 6 of the 8 slots, so that many
   of them, each answered slowly, do not keep out a lane that is well. So hung buckets delay the others once, by up to 10 s for every 8 of them, until each
   has failed for the first time (80 at once: 100 s, simulated). A run takes nothing new at its end and waits for the calls under way, so it starts no
   hung lane in its last 10 s: the next run begins with them. Only a run that ends by its number of requests can still
   wait for one, up to 10 s: that takes 400 requests in less than 20 s, which is a long resend, not commits. Nothing is
   ever parked: a batch cannot fail because of its data. A batch also ends once the rows it reads are 1 MiB: a short key may be of a row that has a long one now.

   **The time for an answer** is 2 s at a lane's first attempt and 10 s from the second one on (#706). Before, a call that did not come back
   held its lane for 10 s, where one takes 0.1 s when all is well (R29: p99 under 0.4 s in the quiet seconds). Now its rows are sent again 2 s and
   one backoff later, so after 3 s in a shard with a commit a second, while no other bucket hangs, or one. With more of them, or with commits so close that a call is always open, it can take longer: 12 s in the simulation with commits every 50 ms (the table "One lost call" below). The price is an outage of 3 to 10 s: the second attempt is lost in it, too, and holds the lane for its 10 s. Such a
   lane goes on after some 15 s, where it took 11 s before. Sending again is safe, as always: the call that was given up may still arrive, and is a late copy (§4). A bucket
   may also be slow and well, and an object has only 6 connections, so five rules are for that:
   - **A lane that was cut off after 2 s is not hung yet.** Its second attempt, with 10 s, takes one of the 8 slots, after the refused lanes and in the same 6 as they,
     or one of the 2 for hung lanes when there is none, so it does not queue behind buckets that hang or that refuse slowly. Only if that one fails is it a hung lane. In the last 10 s of a run it starts as little as a hung one. A run that goes on for
     others tries it, and a refused one, when its wait ends, and not only when one of the calls under way is over.
   - **A bucket whose last answer took over 2 s gets 10 s at once,** until it answers within 1 s. So a slow bucket gets one call twice, not every one, which matters most when it is slow because it has too much to do.
   - **The shard listens to a call that it gave up, for 30 s at most.** If the bucket refused it, the lane is a refused one after all, and goes first (§3.5).
   - **A call that was given up counts as an open one until it settles.** Calls between objects share the 6 connections, and one more waits for its turn while its time
     runs (R18); in R29 calls that were given up ended after 12 to 21 s; and nobody has shown that Cloudflare frees a connection sooner. So the 2 s are for a call that
     finds a connection free. When calls to buckets that hang hold 5 of them, a lane that was cut off is tried again no sooner than if it had had its 10 s, and only 2
     lanes without an answer are tried at once; when all 6 are taken, a call that was given up after 2 s still counts among the 8 for the rest of its 10 s. All this is the pace from before #706.
     In a simulation of the sender in which such a call holds its connection for 12 to 20 s (`test:model:gidx-sender`), the median, the p90, the slowest and the mean of commits
     to buckets that are well were no worse than before it, with 3 to 12 buckets that hang, except in the cases of this table (seconds, one commit a second; all of them are in the simulation, with these numbers as limits):

     | Buckets that hang, and for how long each call to them | p50 before → now | p90 before → now |
     |---|---|---|
     | 8 for 5 s | 0.1 → 0.1 | 0.1 → 0.7 |
     | 10 for 5 s | 0.1 → 0.1 | 0.1 → 0.8 |
     | 12 for 5 s | 0.1 → 0.1 | 0.7 → 5.6 |
     | 24 for 5 s | 0.1 → 0.1 | 16 → 21 |
     | 16 for 16 s | 39 → 42 | 80 → 88 |
     | 24 for 16 s | 67 → 83 | 109 → 125 |
     | 10 for 20 s | 11 → 24 | 34 → 49 |
     | 12 for 20 s | 31 → 31 | 55 → 65 |
     | 16 for 20 s | 43 → 64 | 76 → 100 |
     | 24 for 20 s | 81 → 95 | 119 → 132 |

     At 12 s, 16 and 24 are mostly faster than before (p50 17 → 8 and 42 → 21, p90 61 → 54 and 105 → 97). With 5 s, a bucket's second attempt is one call more that takes a connection: 24 calls reached the 12 buckets
     in the first 30 s, where 20 did. **This is accepted:** most of these cases were slow before, too, in the two that were not the p90 stays under 1 s, and what the shorter time is for, a few buckets that hang, is as it should be.
   - **One lost call while other buckets hang, or commits never pause (#864).** Two of the rules above can hold back the second attempt to a bucket that is well: a run
     starts none in its last 10 s, and it only gets there while some call is always open (one that hangs, or the next commit's), and none goes before its 10 s are over while calls without an answer hold 5 connections. In the simulation, one commit a second to 20 buckets that are well, each call 60 ms, and a call lost at
     each second of 90, with 6 connections (all of it is in `test:model:gidx-sender`, with limits a little above these numbers), its key took to arrive:

     | Buckets that hang, and for how long each call to them | over 3 s, of 90 | mean | longest |
     |---|---|---|---|
     | none, or 1 for 10 or 16 s | 0 | 3.0 s | 3.0 s |
     | 2 for 10 s | 7 | 3.2 s | 9.1 s |
     | 3 for 10 s | 44 | 5.0 s | 12.1 s |
     | 4 for 10 s | 49 | 5.4 s | 18.1 s |
     | 2 for 16 s | 23 | 4.0 s | 15.1 s |
     | 3 for 16 s | 50 | 5.5 s | 15.4 s |
     | 4 for 16 s | 69 | 8.4 s | 20.1 s |
     | none, but a commit every 50 ms without a pause | 20 of 40 | 5.3 s | 12.1 s |

     In the last row the run goes on for its whole 20 s, so a call lost from its second 8 on waits for the next run: 12 s there, less with each second after it. The wait ends sooner when the
     commits pause: 7.1 s for a call lost at second 8 of commits that stop at second 15. With a commit every 100 ms or more it is 3.0 s, as in the first row. 50 ms is one rhythm and not a threshold: with a commit every 10 ms
     each of the 40 took longer than 3 s (mean 10.9 s), and none longer than the 12.1 s.

     **This is accepted.** The other way was tried: such a lane may start in the last 10 s, with a time limit that ends with the run, 2 s at least. The shard cannot tell a
     lost call from a bucket that hangs, so each bucket that hangs gets one more call, too, which holds a connection. With 3 for 10 s, 13 of 90 took over 3 s and not 44; but the longest with 4 for 16 s went
     from 20 to 27 s, and commits to buckets that are well got slower with 6 to 12 that hang (6 for 16 s: the slowest from 16 to 44 s). Starting them only while few calls are without an answer
     (under 3) kept those commits as they were, and made the longest with 4 for 16 s 30 s.
   - Which lanes were cut off, and which buckets are slow, is **in memory**. After a restart a lane that was cut off is a hung one, as for an older runtime.

   The alarm starts such a run and does not wait for it, since the platform runs no other alarm meanwhile and jobs would
   wait for a long resend. The other way round, an alarm turn can be long, because actions may run in it, and no alarm fires
   before it ends. So a turn starts the run **as it begins**, and while it goes on a timer in memory starts another whenever a lane
   is due (none when nothing waits). The runs that one turn starts have 400 requests together, since they count for its
   invocation; what is left when it ends is the next alarm's, at once. A run ends after 400 requests or 20 s, and the alarm starts the next. The alarm that a commit
   set stays until it fires, also when nothing waits any more: so a shard that writes all the time sets one in 30 s
   (2b). When it fires and nothing waits, no run starts and no other alarm is set: an idle shard sleeps. What throws in the
   shard itself waits, too, from 1 to 60 s and in memory: a page of a resend that cannot be read stops only the resend, and
   anything else the run. While the shard may not send (a restore is being prepared, or waits for the restart) it has no
   alarm for this, and the end of a restore that was refused sets it.
3. **When a batch is sent**, in one synchronous step the shard reads its current version `v` and, for each pair, whether
   the row has that key **now**. The batch says the lane's `(ep, nonce)`, `v`, `present` or `absent` per pair, and `more`:
   the lane has other pairs waiting, or a resend of it is **owed or running**.
4. **The bucket applies it in one transaction** if `ep` and `nonce` are exactly the source's and `v` is not below its
   mark `ver`: it upserts the present pairs, deletes the absent ones and raises the mark. It stores `more`; at an equal
   `v` only from true to false. Otherwise it changes nothing and answers `behind`, or `unknown` when it has no such
   source.
5. **On the ack** the shard deletes each outbox row whose `ver` is still at most `v`. A row changed meanwhile stays.

**First contact: an opening.** Only an opening creates or renews a source, never a batch. The shard stores a random
nonce and sends it with `was`, the source's nonce that it replaces (none at first). If `was` is right, the bucket sets
the new nonce, `ep + 1` and a fresh mark. A new source starts at `ep = src`, its own number, not at 1: if the bucket has
forgotten the shard since, a late first opening would otherwise bring back exactly the `(nonce, ep)` that the lane still
has, and its next batch would be accepted with every row between the two missing. For a nonce it already has, it answers
the same `ep`, and applies the batch below by the usual check. Otherwise it answers the nonce it holds, or that it holds
none, and the shard **stores** that answer and tries again with it (stored, so that a shard that restarts after every
call gets on; 2a). So a repeated opening is harmless and a late one is refused, also one that names a nonce where the
bucket holds none. §3.8 has the case in which it is not. An opening carries the first batch, which makes first contact
one call.

**`floor`.** When a batch or an opening of epoch `ep` says `more: false`, the bucket sets `floor = ep`: the entries this
source left from earlier epochs are void. A new tenant's first contact says so at once, since its outbox holds everything.

**Why this is exact.** What a batch says is a function of the shard's state at `v`, and versions only grow in a lane.

- *Delivered twice, or a crash before the ack is recorded:* the same or a newer state is applied again.
- *An abandoned call lands late:* it carries a lower `v`, or an old nonce, and is refused. With an equal `v` it says the
  same thing, and it cannot turn `more` back on.
- *Two pages at the same version:* both apply, since equal is not below.
- *A change during the delivery:* its `ver` is above `v`, so its row survives the ack.
- *Many shards writing one key:* each owns its own entries and its own mark, so no order between them is needed.

### 3.4 A key that moves, or that two shards claim

- **Within a shard**, the old key and the new one may be in different buckets. For a moment a lookup can find the row
  under both or under neither. **From one tenant to another** it is a delete in one shard and an insert in the other, with
  the same moment.
- **Two claims:** the lookup returns both, always. A tenant can type somebody else's address into its own row, so **a
  claimant is a candidate, never proof.** The caller asks each shard, and the shard checks something the impostor does not
  have: the `clientState` stored with the Graph subscription, an OAuth grant that works for the mailbox.
- **A flood of false claims** must not hide the true one. The answer has **one claimant per shard**, with up to 5 ids and
  `more`, so 5,000 rows of one tenant are one claimant; the shard's own index has the rest. A page looks at up to 100
  shards. It can be empty and still have a `cursor` (the shards it looked at had only void entries). A handler that must
  not miss one reads to the end, and passes the cursor to a scheduled action before Cloudflare's limit of 1,000 Durable
  Object calls per invocation. The example does (`examples/webhooks`).

### 3.5 Lookup: authority, staleness, limits

- **One request to one bucket.** No singleton, no root. The Worker computes the bucket and the digest, and sends the
  build its version expects and a check value of its secret.
- **A valid entry** has `ep` at or above its source's `floor`, and a source whose `build` is not below the index's
  `ready`.
- **`complete`** is true only if the index is `ready` for the build asked, that build is not from before a removal
  (`since`, §3.7), the secret's check matches, no source of this index in this bucket **that still counts** (its `build`
  is not below `ready`) has `more` set, and the bucket did not shed a delivery of this index, or refuse one as `old` or
  `secret`, in the last two minutes (below). It has to be true on **every** page read. A webhook handler that finds nothing and reads `complete: false`
  answers 503, and the provider tries again. A void source is left out because its shard may have forgotten the lane,
  and then nobody would ever take its `more` back (an index removed and added again; 2a).
- **`[]` with `complete: true` means "not now", not "no such tenant":** a commit of the last seconds may still be on its
  way. `ember index status` names shards that say more is coming, and `ember shards inspect <shard>` how much waits there, since when, and
  whether its calls fail. A handler
  for which a lost event matters lets the provider retry, or runs the provider's own resync when the mailbox is added.
- **What `complete: true` does not cover** (exceptions (a) to (c) of §4; contracts.md "`ctx.directory`" says it to the app).
  A claimant is a candidate: its shard may have lost the key since, until a delivery says so. And these rows can be missing:
  - a commit whose delivery has not reached the bucket, for as long as the bucket does not answer the shard (a);
  - what a restore changed, until each bucket has the shard's new opening (b). `global:main`, restored to before the migration,
    first needs the root's answer that the layout is open, and sends nothing until then;
  - what was written by a version that does not know of the index, deployed outside the CLI, or in `global:main` by one
    without its layout secret, until a version with it runs again (c); and until a rebuild, if the deployment of such a version
    was deleted from Cloudflare's list and a newer version names the same build (§3.7);
  - what an operator told the buckets to forget, and confirmed writes that the platform lost, until a rebuild (c).
- **A bucket that shed a delivery, or answered `old` or `secret` to one, says `complete: false`** for that index until 120 s
  after the last one, since the refused batch may be the first news of a backlog. By then the shard has tried again: its wait
  is at most 60 s; if it is killed just as that ends, with a run going, the alarm behind the run is at most 30 s away; then its
  lane takes the next free slot (§3.3), at most 10 s later, as no call holds one longer; and that call is over after another
  10 s. The last 10 s are for a late alarm. An alarm turn that takes long adds nothing, since lanes are sent during it (§3.3).
  Another refusal starts the 120 s again. **The time is stored** with the index: Cloudflare takes an idle object out of the memory
  within seconds, so a bucket that forgot it would say `complete: true` while the refused pair still waits in its shard. That is the
  ordinary case, not a rare restart. It is written up to 30 s later than needed, and again only once that margin is used up, so a
  bucket that sheds all the time writes it once in 30 s; an index is therefore not complete for 120 to 150 s. What is left is
  exception (a) of §4: the second call gets no answer, though the bucket answers lookups; the bucket refused a first call only after the shard had given it up (2 s),
  and the shard restarted in between, so that nobody heard of it and the lane is a hung one (22 buckets that hang before it: 90 s until the next call, 30: 130 s, both checked in `test:model:gidx-sender`); other lanes that were refused go before
  it and then hang, 10 s for every 6 of them; or the shard cannot run.
- **The cursor** names the bucket's `inc`, the last source of the page, and 6 bytes of the key's digest. With another key, or made up,
  it is `InvalidCursor`: the page would pass over the claimants below that source and still say `complete: true`. A bucket that lost its data numbers its sources
  anew, so once the index is rebuilt a page after an old number could pass over a claimant and still say `complete: true`.
  With another `inc` the lookup starts again at the first page, with `complete: false` (2b3).
- **Authority.** The answer crosses tenants, so `ctx.directory` works in HTTP actions and internal actions. A public
  `action()` gets `DirectoryForbidden`, also when a cron or the scheduler runs it, and has to call an internal action on
  purpose. In a component the same rule holds, and it sees only its own tables' indexes.
- **What a rule cannot check,** the docs say: verify the webhook's signature first where the provider signs; never
  return the list; and give the same answer for no claimant, a false claimant and a failed proof.
- **Load.** An index bucket counts lookups and deliveries apart, so neither takes the other's share, and **in units of work**,
  since it has one thread and one request can cost 100 times another: up to 400 units of lookups and 500 of deliveries per
  second, openings included. A lookup is 1 unit, and 1 more per 10 sources that its page goes through, void ones too, and
  per 1,000 rows it reads; that is known, and counted, once it ran. A request of deliveries is 1 unit per 50 pairs and per 8
  calls, at least 1. **A shed lookup is not retried**: it is `Unavailable`, and the isolate
  answers the same for that bucket without a call until the bucket's `retry-after` has passed. A call that fails for
  another reason is tried **twice, for up to 5 s each**: a provider waits some 10 s for its webhook's answer, and a bucket
  that moves or restarts is back within one attempt. After a time-out the first call is not cancelled, so the two may run in the
  bucket side by side, and it counts both. When the platform says that the bucket is **overloaded, there is no
  second try**, which would add to it: the isolate leaves that bucket alone for 1 s, as after a shed lookup. Never an empty list. Someone who repeats one address can still exhaust the lookups of
  1/N of the keys, not deliveries and not sign-ups. *Measured* in workerd on a laptop, CPU per request: a lookup that finds
  nothing or one shard 0.05 ms, 10 shards 0.16 ms, a page of 100 0.8 ms, one shard behind 100,000 void entries 12 ms; a
  delivery of one pair 0.15 ms, of 50 pairs 0.4 ms, of 500 pairs 5 ms, 16 calls of one pair 1 ms, 64 calls 4 ms. So at its limit
  a bucket spends up to about 50 ms of each second on lookups, whatever is asked, and 250 ms on deliveries. The numbers are
  starting values. The entries of a source that does not count (an old build, a forgotten shard) are passed over without being
  read. Those below the floor of a source that does count are read until the sweep has deleted them (§3.8), minutes later:
  a tenant that writes a million rows with one key and has its lanes opened anew makes each lookup of that key cost some tens of
  ms until then. That is one key, it is counted in the units, and its shard's own writes paid for it.
- **What a tenant can do to `complete`.** It can keep it false for the keys of one bucket, 1/N of them, at little cost: with a
  backlog that never ends (its `more` stays on), or with enough deliveries to one bucket that it sheds one every two minutes. It
  cannot make it true, nor hide a claimant. contracts.md "`ctx.directory`" says what a handler does then.

### 3.6 One rule for a broken history

The engine already has a random `epoch` that changes whenever a shard's past stops describing its data: at the end of a
restore, when an operator accepts a half-saved transaction, at every step of an import. §3.3 is exact only within one
such history. So `_ember_gidx_state` names the epoch its lanes belong to, and there is one rule:

> **A shard whose `epoch` is not the one in its state does this in one transaction: it forgets every lane and any
> resend in progress, and its state takes the new epoch with `build = 0`, a resend owed, for every index.** Nothing
> sent before counts.

It is checked in the transaction that changes the epoch and at every boot, so a restore done by an older runtime is seen
as well. A restore also runs the rule itself: it may take the shard back to before it had the index, and then no state is
left whose epoch could differ (2a). Since the state takes the epoch at once, the rule runs once per broken history, and a
restart goes on with the resend where it was.

**The resend**, after a broken history, first opens **every index in all N buckets**, with `more: true`: by the ordinary
opening of §3.3, which **creates the source where the bucket has none** (2a). All N for two reasons. The shard may have
forgotten a bucket that knows it, since a lane opened after the restore's bookmark is rolled back with everything else.
And a bucket that holds no nonce of the shard would accept a first opening sent before the restore, whenever it lands:
the undone row would stay as a claimant for good. From the openings on, `complete` is false in those buckets, and what
was sent before is refused. The shard takes the buckets one by one (there may be 4,096) and sends all of a bucket's
openings in one request. A bucket that knew the shard answers with the nonces it holds, which takes a second one.
For a new build, the shard opens again the lanes it holds. After a broken history it does not do so a second time: every
lane has been opened since, for the same build (`since`).

It then goes over the table in pages of 500 rows, or 1 MiB of what it reads, from the alarm, in the same lanes and with
the same versions as §3.3, and opens other lanes when a row needs them. After the last page the state takes the build
**the job started with**, and then each lane says `more: false`. Until it does the bucket still says incomplete, so the
order is safe. A job is never widened: what is owed since it began still differs from the state when it ends, and starts
the next job from the first row. A migration or an import that rewrites the table can give its rows other numbers, so a
job in progress starts over from the first row (2b).

| Event | What happens |
|---|---|
| `ember restore` of the shard | The rule. `restoreFinish` sends the openings before it answers, for up to 10 s; what is left is the alarm's. A shard that the restore took back to before its registration registers first, within the same 10 s (`global:main` asks the root). If the catalog does not answer in that time, `restoreFinish` ends all the same, and the shard is in the state that §3.2 describes: it asks again within a minute |
| `global:main` ran a version without the layout secret | The rule, at the first boot with the secret (§3.2) |
| An operator accepted a half-saved transaction | The rule |
| `ember import` | **No resend.** Each step writes its pairs to the outbox in its transaction, as a commit does, and takes a version, stored in the meta row the boot reads. The state and a running job that named the old epoch take the new one there too. A backlog above one batch says `more`, so the buckets are not complete while it drains |
| An import by an older runtime | The rule, at the next boot of this one, since nothing carried the state over |
| A bucket answers `behind`: the shard went back without a new epoch, or an operator told the bucket to forget it | The rule, as if the epoch had changed. It cannot cause itself: afterwards every lane has a new nonce and a fresh mark |
| A bucket answers `unknown`: it lost its data, or was told to forget the shard | The lane is marked `owed` and is resent after any running job. After a loss `complete` is false, since the index is not `ready` there; the operator starts a rebuild (§3.7) for the idle shards |

**A shard that lost writes the platform had confirmed**, with no new epoch, is noticed only if it delivers below its
mark. If it has moved past the mark by then, an entry can be missing or stale. It takes a storage incident, since a batch
leaves only after the state it describes is durable (Cloudflare's output gate). After one, deploy with `--rebuild-index`.

**A bucket that lost all it had** has no `ready`, so none of its lookups is complete until a rebuild, also once some shards
have sent it their rows again. **One that lost only its last confirmed writes** keeps its `ready`, and an entry can be missing
while `complete` is true (exception (c) of §4). That too takes a storage incident, since `ember restore` refuses a bucket, and
nothing shows it, `ember index status` included: after an incident, rebuild.

### 3.7 Builds: a new index, a removed one, a lost bucket

`ember deploy` gives each global index a build number when the index is new, or when it cannot be sure that every version
in service since its last build had it (below). It is one number per index, it only goes
up, and it travels with the version in the var `EMBER_GIDX`, so a shard learns it from its env, at no cost.

**The registry gives the numbers** (2a), in one statement: the last one plus 1, or D1's clock in seconds if that is more.
So two deploys never get the same number, and a registry restored from a backup does not give one twice, although it has
forgotten the last ones. A number given twice would be the worst case here: the shards that were done with it the first
time would say so again, and a bucket that lost its data would be called complete. The clock is what closes this, also
when a bucket and the registry are lost together and only the shards still know the number. Behind it there are two checks:
`announce` answers the lowest number that the bucket would take (`least`), and a shard says the build it is done with. If
either is above the walk's number, the CLI starts again with a higher one.

**A removal takes a number too, and so does any version without the index that the CLI puts in service** (a rollback). In
one registry transaction it reads the last number, takes the next and records it as the index's `removed`, so whatever adds
the index later has a higher one. The record stays, also if the deploy then fails.

**When an index keeps its build** (2c2). Only if all of this holds; otherwise the deploy builds it again and says why:

- The registry has a build of it that was announced to every bucket, with no removal after it.
- **Every version that took traffic since that build went live names exactly that build.** The CLI reads this from
  Cloudflare's list of deployments and from each version's `EMBER_GIDX`, beginning at `live_since` (step 4), not from the
  registry's version. That one alone would not do in either direction: every `ember env set` makes another version with the
  same vars, which is no reason to rebuild, and a rollback made and undone outside the CLI ends at the registry's version,
  with rows missing. A deploy that keeps the build moves `live_since` on to the deployment it found in service, so the list
  only has to go back to the last deploy or walk. If it does not, the deploy is not sure and builds again. The list comes in
  pages, 10 deployments unless the call asks for more, at most 100 (Cloudflare's API reference; not measured), and the CLI
  reads up to 1,000.
- **The list shows no sign that a deployment was deleted from it.** Anybody with the account's rights can delete any but the newest, and the
  list does not say so. What the CLI sees is what came next: the same version went live a second time, or an older one than was in service.
  Then nobody can say what was between, and the index is built again. A rollback between two versions with the same build costs a build for the
  same reason; the steps of a gradual deploy and a changed secret do not. **What the CLI does not see:** a deleted deployment after which a
  *newer* version went live. The list then looks like one where nothing was deleted. If the deleted deployment was a rollback to a version
  without the index, and the newer version names the same build, the index keeps that build, and `complete: true` misses what was written
  during the rollback. It takes two acts by hand outside the CLI, and nothing that can be read tells of it: exception (c) of §4. Whoever did
  that deploys with `--rebuild-index`.
- The Worker has the directory secret, and its check value is the one that `ready` was given with. If the Worker does not
  say its check value, that alone is no reason: a lookup compares it as well.

1. **The shard** owes a resend while its state's build is below its env's. The migration that adds the index to a shard
   writes its state row: done if the table is empty, else owed. If the shard still has one, from a runtime that did not
   know of global indexes and left it, the index is back with a higher build, and that owes the resend.
2. **The bucket stamps by itself.** `build` in `_ember_gidx_indexes` is the highest it has heard of, from a call or from
   the walk, and every call it accepts gives the source that number, which only rises. A shard's env decides nothing: what
   an accepted call says is true now, so an older version still in service, or a rollback, can never make an entry void.
3. **The announcement comes before the deploy** (2a): the CLI tells each index bucket the build and `removed + 1`
   (`since`), takes back its `inc`, and only then deploys the version that names the build. In the other order a shard
   could be done with the build before a bucket had heard of it, and a bucket that lost its data between the two would be
   marked ready without those rows.

   **So a deploy that adds or rebuilds a global index goes live twice** (2c), with the same code. The first version names
   no build for that index: it is held back, its pairs wait in the outbox, nothing is sent and no lookup is complete. Then
   the CLI announces the build, and the second version names it. The first deploy with index buckets has to do this, since
   before it there is nobody to announce to, and one path for every build is worth one more restart of the Durable Objects.
   Four rules go with it. Only a deploy that adds or rebuilds an index pays it. The CLI says beforehand that it goes live
   twice, and why. The checks of the deploy run for both, and a second one that fails does not take the first back. If the
   deploy dies between the two, the app works, the index is not complete, and the next `ember deploy` goes on from there
   without a flag. The lock (below) is not held between the two versions: shards may migrate meanwhile, and that can take
   longer than the lock lasts. So the second step takes it again, and stops
   unless the deployment in service is still the one of the first version, whatever builds the other one names: its code would be replaced.
   What a secret that this deploy wrote itself put in service (the JWKS) is no other deployment. The second version sends no secret, so
   one that was changed since stays (`keep_bindings`). Those bindings are the ones of the version **uploaded** last, deployed or
   not, and another deploy uploads before it waits for the lock: so right before its second upload a deploy asks whether that is
   still its first version, and stops if not. An upload between that answer and its own is not seen: the second version would then
   serve that deploy's secrets. Nor is what goes live between its last look at the deployments and its own: that code is replaced, and the
   deploy, which reads the list again afterwards, names that deployment in a warning. A `--wait` that ends before it leaves the index without a build, and says so. `--gradual` is refused when a deploy adds, removes or rebuilds a global index, with an error that says to
   run it without; a split between two versions that name the same builds stays allowed.

   **A deploy that fails after its announcement** leaves the buckets with a higher `build` and the old `ready`. The
   running version asks for its own build, which is still `ready`, and every source keeps counting, so its lookups stay
   complete. The number is used up, and the next deploy that needs a build takes a new one and announces that. No number
   is announced for two deploys, because a deploy that seems to have failed may have landed, and shards may be done with
   that build. A deploy that needs no build announces nothing.

   **The walk** then calls every shard of the catalog (`POST directory/arm`, 50/s), which wakes the idle ones and says
   when each is done, and at the end reads the catalog again for new ones. A shard is done with a build when its state
   has it **and no lane of the index is still to be opened** (2a): a source that was not heard since the build began
   becomes void. Same code, record and resume as the `.due()` walk, except that a shard which is still sending its rows is
   asked again, for up to 10 minutes after the others. A lossy catalog is walked and reported, never marked ready.

   **Another machine can go on with a walk** (2c), so what the buckets answered to the announcement has to outlive the
   process. The registry keeps one digest of all N `inc`s per index. Every walk begins by announcing the same build again,
   which changes nothing in a bucket that still knows it, and compares the digest. If it differs, a bucket was emptied, its
   `ready` was taken back or the directory secret changed since, and the shards that are already done with this build would not send it their rows again: the
   CLI starts a new build. So it does when a bucket or a shard names a higher number than the registry.

   **It goes on where the last run stopped, also across deployments** (2c2), as long as every version since the build began
   names it (step 4). A shard that was done stays done under such a version: what it writes from then on goes to its outbox
   in the same transaction, whatever else differs between the versions. If one of them lacks the layout secret or has another
   directory secret, those pairs wait or are refused, no lookup is complete without them, and a bucket that lost its data
   shows in the digest. The model (§4) has these steps between a shard's "done" and `ready`. A version that does not name
   the build spends it, so the walk does not go on at all.

   **What was created below the cursor was never asked.** The catalog cannot say which names are new: one that the
   registry's D1 alone knows has no registration time, and the clocks of the shards that report one differ. So the progress
   has a digest of the names up to the cursor for each group of about 32 (by a hash of the name, at most 2,048 groups), and
   only the groups in which a name is new or gone are asked again. One new shard among 100,000 costs about 50 calls instead of
   100,000. Those are asked first, and while some have not answered the progress marks their groups as changed instead of naming them, so a walk that is stopped again
   and again does not go back. The same holds for the shards that failed past the 500 that the progress names. (While more than 500 go on failing, a walk that is stopped again and again may
   not advance: their groups are asked first each time. It goes on once some are repaired.) If every group changed, or the progress has no digests, the walk begins at the first shard. No cursor is kept
   when the list of shards could not be read again at the end. The walk of `.due()` shares this rule.
4. **`ready`**: once every shard is done, **and every version that had any traffic since the build began, not only the
   newest, names this very build**, the CLI sends each bucket the build with its `inc`. It asks Cloudflare which versions those
   were before anything else, and again right before `ready` with the deploy lock in its hands (below), since the
   registry knows only what was deployed from it and to its end. It looks from the deployment with which the build went live
   (`live_since`, recorded under the lock), and then from the one where the last look ended. If Cloudflare's list does not
   have that deployment any more, or the registry has none, nobody can say what served, and that counts as a version
   without the index. (By the deployment, not by its version: one that was in service twice would hide what came
   between, if the list ended there. A list that is too short, or that shows the sign of a deleted deployment (above), costs a build.) A version that does not name the build spends it, also one
   that is gone again: the shards it served dropped what they knew of the index. Back under the build, one of them is done as
   soon as it sent the rows it has, at once if it has none, and the buckets never hear of the keys that went meanwhile. So the registry
   records the removal that this was, and the index needs a new build. Buckets that took `ready` before this came to light
   (some of them, if the run before did not reach all, or all) have it taken back at once, with the removal's number, or
   lookups would go on saying `complete` without what was written meanwhile. The outcome says that lookups are incomplete until the next
   deploy, or names the buckets that could not be told; running it again tells them. The next `ember deploy` finds the same
   version in the list, says so and builds the index again. A deployment that names the same build changes nothing. A bucket takes no `ready` for a build it has not heard of. A bucket that was emptied
   since has another `inc` or none and refuses, and the CLI starts over with the next number, since the shards already
   said they are done with this one. From `ready` on, the sources that did not call since the build began are void:
   their shards have no rows for this bucket.
5. A shard that cannot finish (a refused migration) keeps the index incomplete. The deploy names it, and `ember index ready
   <index>` goes on without a deploy once it is repaired. If that cannot be soon, an operator can complete the index without
   those shards, in two steps. `ember index ready <index> --accept-missing` asks every shard that is left, shows and records those
   that are not done, and accepts none; above 500 it records nothing, since nobody reads such a list. The same with `--yes` accepts
   the ones recorded, and nothing if another one is not done by then. It takes only shards that were asked, never a
   catalog that may miss some, nor a version without the index. **The names are in the registry (`gidx_accepted`) before the first bucket gets its `ready`**:
   from that call on a lookup may be `complete` without their rows, also if the command dies or a bucket does not answer. So
   until every bucket has it, `status` and every later run say that they were accepted and in how many of the N buckets that holds,
   and any later run, or deploy, finishes it without asking those shards. If the build can no longer end, because a bucket lost its data
   for example, the registry records a removal, as for a version without the index, and `ready` is taken back in every bucket: those that
   have it would go on answering `complete` without the accepted rows. The names belong to one build: a new one accepts nobody. Their
   sources are void from then on, also for keys they had sent before, until each works again and sends its rows by itself.

**A version without the index** writes rows and tells nobody, so `ready` must not survive it. Before such a version
takes any traffic, a gradual split included, the CLI records the removal and withdraws `ready` in every bucket, with a
new `inc`, so that a late `ready` is refused. The withdrawal has the removal's number: a bucket that knows a later build
does nothing, so a deploy that slept past its lock takes no `ready` back from the build of another one. A deploy that ends between this and
going live says that the index is incomplete in the running version too. A version that holds the index back counts as one without it, and so does
one whose build is below `since`: it has the index, but the buckets refuse its shards. If the deploy then fails, the
index stays incomplete; the record tells the next deploy that it needs a build.

**If `ready` cannot be taken back in every bucket, the deploy stops** (2c), after a few tries with a wait, before anything
goes live. The message names the index, the buckets that did not answer, the flag that goes on all the same
(`--allow-stale-lookups`) and what that risks: for a while a lookup may say that nobody has the key when somebody has. The flag leaves a record, because the
removal took its number before the first try. So the index's build is spent: when the index comes back it gets a new number
and is built again, whatever those buckets say.

**Rollback.** The CLI has no command for it today (`ember expo rollback` is about app updates): going back is `ember deploy`
of the older code, or `wrangler rollback` or the Cloudflare dashboard, which the CLI does not see.

| Back to | With `ember deploy` | Outside the CLI |
|---|---|---|
| a version **without the index** | It removes the index: number, `ready` taken back, then live. When the index returns, it is built again | `ready` stays, and what the app writes meanwhile reaches no bucket. That version asks no lookup of the index. The next `ember deploy` finds that a version without the index was in service, and builds again |
| a version with **the index and an older build** | It cannot happen: the deploy gives the older code the build that is in service, or a new one | Its lookups are never complete. The later build began with a version that held the index back, which took a removal's number, so the buckets answer the older one `old`. Its shards keep their pairs and send them once a version with a later build runs. The next `ember deploy` builds again |

If a rollback made outside the CLI is also undone outside it, Cloudflare's list of deployments is all that shows it. While
a build is under way, the CLI reads that list before `ready` (step 4). **Once the index is `ready`, nobody looks until the next
`ember deploy`**, which builds the index again: until then, what shards wrote during the rollback without the index, and have not
sent since, is missing while `complete` is true. So **deploy after any rollback made outside the CLI**, as with `ember due arm`.
`ember index status` finds it too and says so, but changes nothing; `ember index ready` takes `ready` back at once, for when the
deploy has to wait.

**Nothing from before a removal counts once the index is back** (`since`, 2a). A bucket answers `old` to a call that
names a build below it, and changes nothing: not a batch that comes late, nor a first opening, nor a shard that still
runs the version before. Such a shard treats `old` as a failed call, so the lane waits, and the next version opens it
anew. A lookup of such a version is never complete, since what its shards write is in no bucket. The number comes from
the registry with every announcement, so a bucket that lost its data knows it as well.

**Removal.** When the version without the index is alone in service, the CLI tells each bucket to remove the index **up to
the removal's number** (not the live build's: after a failed deploy the bucket has heard of a higher one, and would do
nothing). If the bucket has heard of no later build, the index is gone at once: its row gets no `index_id` any more, and a
new, empty one takes its place, with `since` after the removal and another `inc`. What the old row had is deleted in
pages, sources too. A bucket that does not answer the removal does not stop the deploy, since no version in service has the
index: the registry keeps the number up to which every bucket has deleted (`erased`), and the next deploy goes on with it. A bucket never decides a removal from its env, where a rollback would look the same.

So the pages never have to ask whether the index is wanted again: they delete rows that no lookup, no call and no
`ready` can reach. Finishing the deletion before the announcement would do as well, but a deploy would wait for all of it.

**Can a removal hurt an index that is wanted?** (2a) Three cases, and in none is an answer wrongly complete.

- *A later deploy adds the index again.* Its number is higher, so a removal that comes after its announcement does
  nothing. One that came before costs a resend, which a new build is anyway.
- *Two deploys at once.* In an environment with index buckets, every deploy holds the deploy lock (below) for its last
  step: it reads the indexes' records again, stops if one changed since it began, and puts its version in service. A deploy
  that adds, removes or rebuilds a global index holds it from the number on. So no version can land over another's change
  that it has not seen. A walk also reads `removed` while it goes on and after it; if that number is later than its own
  build, it stops: the index is another deploy's now. It has to look *during* the walk, since shards that are answered `old`
  are never done.
- *The registry went back* (a backup). The next number is still higher than every earlier one, by the clock. If it has
  forgotten a removal, the buckets have not: `least` says so. A removal that no bucket had heard of leaves its
  entries. Nobody can ask for them, since no version has the index, and if it comes back, its new build makes them void or
  confirms them.

**The deploy lock** (2c) is not the directory lock (`dir_op`, catalog.md §7.4). That one never ends by itself, because a
migration that crashed must stay locked until it is resumed. A CI job killed in a deploy's last step may not leave every
later deploy waiting for a person. So this lock has columns of its own beside it, `deploy_op`, `deploy_op_at` and
`deploy_op_until`:

- It holds for 5 minutes by D1's clock, and its holder renews it between the parts of the step. A renewal after that time
  fails, also when nobody took the lock: another deploy may have come and gone.
- The two locks keep each other out: this one is not taken while `dir_op` is held, nor `dir_op` while this one is valid.
- Taking a number needs it, in the same statement.
- The error of a deploy that finds it says who holds it, since when and until when.
- Whoever takes one that has ended looks first at what is live, reads the registry again and starts the step anew.
- `ember destroy` refuses while it is valid, before it deletes anything.
- **An older CLI on the same registry knows nothing of it**: it neither takes it nor waits for it. Its deploy may land in
  the last step of another one, and its `migrate` may begin there. So every machine that deploys to an account needs a CLI
  with this lock before the app gets its first global index. What an older one deploys names no build, so to the next walk
  or deploy it is a version without the index that the CLI did not put in service.

Cloudflare's deploy call takes no condition, so nothing can refuse it once it is sent. Right before it, the holder renews
the lock and gives up unless what is left, counted from before the renewal, is twice the call's time-out. **What is left of
the problem:** a deploy is killed after it sent that call, and the call lands once the lock is over. The registry knows
nothing of it. That is why `ready` asks Cloudflare and not the registry (step 4): a version that landed late, or a share of
the traffic on one, keeps the index incomplete and the CLI says to deploy again. A call that lands even later, after a whole
walk, is a rollback made outside the CLI, with the same remedy.

**A lost bucket, or any doubt:** `ember deploy --rebuild-index <index>` starts a new build of the whole index. No deploy finds a
bucket that lost its data by itself; `ember index status` does. It is a flag of the deploy and no command of its own, because that is
what it does: it puts the checkout in service, twice, as any build does. A command that promised the code in service could not
keep that: the CLI has no copy of the bundle, and the same sources give another one after any change of the settings or of the CLI. A name that
the schema does not have is an error before anything is uploaded. With the flag, a deploy exits 1 unless every index it names is complete at its end.

**While a build runs, `complete` is false in all N buckets**, and handlers answer 503 for keys they do not find: about
33 minutes per 100,000 shards at 50/s. A changed secret starts one at the next deploy. The docs say so.

### 3.8 Deletion and tenant erasure

Deleting the rows deletes the entries, by the normal path, and that is how an app erases a tenant. The shard's name
stays in the buckets it used, as it does in the catalog, until `forget`. For a shard that is simply abandoned, or to
remove the name, `ember index forget <shard> --yes` makes each index bucket end the source's epoch by itself: `ep + 1`,
a nonce nobody has, `floor = ep`, `more` off. Its entries are void at once. If the shard does write again, it is
answered `behind` or `unknown`, and resends what it has. The sweep deletes the entries and then the source's row, which
holds the tenant's name. The command waits for it and says when it ended.

**Only for a shard without rows** (2c3). `forget` takes a shard's entries out of buckets that are `ready`, and nothing makes the
shard send them again until it writes to the index, so for one that has rows a lookup would say `complete: true` and miss them. The command
asks the shard first (`rows` in `inspect`: a table with a global index is not empty) and refuses one that has some; no flag forces
it, since an operator who wants a tenant gone deletes its rows. A shard that does not answer, refuses its data, or is not in the
catalog (asking it would create it) cannot say, and that is the case the command exists for as well. The prompt then says that a lookup may
miss keys that are there, and how to repair it: a write of the shard to the index, or a rebuild. Before it says that the name is gone the
command asks every bucket again (`known`): a shard that wrote meanwhile is in use. A shard without rows whose deletions are still queued
(`waiting`) is refused as well, since it would make the buckets know it again.

A row can also be written after the first question and reach a bucket before that bucket forgets. The shard has its answer and sends the row
no more, so lookups miss it. So the command asks for rows once more at its end, however it ended, and if there are some it names
`ember deploy --rebuild-index` and exits 1. Only a write between the first question and the bucket's `forget` can cause this; no message exists that makes a shard send again.

A tenant of a kind that the schema dropped can be forgotten too: the buckets still know it, although no shard of it can be asked. Nothing records who was forgotten, so `ember index
status` does not show it.

**A limit** (2a). Once `forget`'s sweep has ended, the bucket has no source for the shard. A *first* opening that was
under way during the whole of it is accepted then, and what it says stays until the shard writes there again: a false
claimant, or a `more` that keeps the index incomplete in that bucket. It hides nothing: the shard's next call is refused, and
it resends what it has. A rebuild clears it, since the source is void once the shard does not repeat it. Nothing is
built for this. (A removed index that comes back had the same limit until `since`.)

After a restore the shard's name stands in all N buckets, also where it has no row.

The sweep reads the bucket's entries in key order, 1,000 rows per alarm turn, and runs only when it is owed: a source
ended an epoch that may have left entries, a build left a source behind, or a shard was forgotten.

**When a pass begins.** One that `forget` or `ready` asks for begins at once. One that a delivery makes necessary waits 5
minutes (`GIDX_SWEEP_MS`), and so does one that follows another because deliveries left void entries behind it; `forget`
and `ready` do not wait for it, they bring it forward. A removal is no pass: it is work of its own, done at once beside
whatever pass is owed. Deliveries never postpone it. This is for a new build:
the shards open their lanes one by one, each when it wakes, and each leaves entries of its old epoch. Without the wait each
would start a pass (a review measured 192 to 573 passes for 4,000 shards and 20,000 entries). So **a build costs, in each
bucket, at most one pass per 5 minutes in which shards are still arriving, and one more after `ready`**, in reads: 13 to 14 passes
when those 4,000 shards arrive one a second, for 67 minutes, and 2 when they arrive within the wait. Nothing else waits
for a pass: void entries count in no answer, `complete` does not look at them, and `ready` does not need them gone. The
one cost is that they stay some minutes longer. `forget` and `remove` tell the CLI that they are over when what they were
asked to delete is gone, whatever other pass is owed.

A forgotten source's row goes at the end of the first pass that began after `forget`, since that one has seen every entry
it had, and at most 1,000 rows go per turn. An index by source would make the sweep cheaper and double the cost of every
write; this event is rare. Cloudflare keeps 30 days of history of a Durable Object, which Ember cannot shorten, for
buckets as for shards.

### 3.9 Privacy and inspection

- **A bucket holds** digests, shard names (as the catalog does) and document ids. Without the secret, nobody can test
  whether an address is in it.
- **An operator asks, and cannot browse:** `ember index lookup <index> '["google","a@b.example"]'` through the admin API.
  The key goes in a `POST` body, never in a URL, an error, a `last_error` or the audit log, which records that a lookup
  was made. In the dashboard it takes the admin role.
- **`ember index status`** shows per index: its build, whether it is complete, why not and the command that goes on, some of the
  shards that hold it back, and those accepted as missing. It does not count entries, since that would read every one of them,
  and it does not know the lag of all shards, since each knows its own. It also says when `global:main` runs without the layout secret and
  when a deploy holds the lock. A shard's `inspect` has
  `globalIndexes`: per index the build it is done with and the env's, the pairs that wait and since when, and how many
  lanes fail, with an error of one. That is gone once a lane goes on, so two more fields say what was (#706): `retried`, the deliveries that needed
  more than one attempt, and `lastFailure`, the last call that failed: when, the bucket, the reason (`time-out`, `refused` or `threw`) and the
  error. Both are in memory, so they write no row, and begin anew when the shard starts again. Each call that fails is also a point in the metrics (contracts.md, "Failed deliveries").
- **`EMBER_DIRECTORY_SECRET`** is generated by the deploy and is not rotated by `ember keys rotate`: a new secret means
  new digests. Each build has one secret: the bucket keeps its check value from `announce`, and every delivery brings its own. If
  the secret changes, lookups say `complete: false` until a rebuild, and **deliveries under the other one are answered
  `secret`**, so the pairs stay in their shards. Were they acknowledged, they would be lost once the old secret is put back:
  their digests are not the ones a lookup asks for. Announcing the same build with another secret gives it another `inc`, so
  its walk starts again (2b3). If it leaks **together with** a bucket's content, addresses can be guessed and tested; nothing can be
  forged. Rotation is a follow-up.
- **Without the secret**, a mutation does not fail: its pairs wait in the outbox, the shard logs it once, and lookups
  throw `DirectorySecretMissing`.

### 3.10 Cost

*Expected* rows written, for one row with one global index:

| Change | In the shard | In the buckets |
|---|---|---|
| Insert or delete, imports included | 2 (outbox row in and out) | 1 |
| Update that changes the key | 4 | 2 |
| Update that does not | 0 | 0 |
| Per batch of up to 500 pairs | 0, plus at most one alarm per 30 s | 1 (the mark) |
| First contact of a lane | 1 | 2 |
| A restored shard | 3 per index and bucket, 1 more where the bucket knew the shard, about 3 per index | its entries again, and 2 per index and bucket: opened, closed |

A lone insert is therefore 3 rows and one mark, and one request to a bucket. "One directory write per indexed write"
(the issue's criterion) holds for entries; the mark is paid once per batch and cannot be avoided without losing exactness.
A restored shard makes one request per bucket, with all its indexes in it, a second one to each bucket that knew it, and
one per bucket to close. *Measured* with 16 buckets, 2 indexes and 1, 12 and 600 rows: 34, 48 and 64 openings, and 33, 40
and 80 batches, for 32 lanes. The writes count sources, not the rows of SQLite's own indexes.

*Measured* in workerd with SQLite's own counters (2b, `test/index-sender.test.ts`), beyond what the same change costs without
`global: true`, each change a batch of its own: insert or delete 2 rows in the shard and 2 in the bucket (the entry and the
mark), a key that moves 4 and 3, an edit that leaves the key 0 and 0. The usual ack is one statement, so it needs no
transaction, whose guard would cost two rows more.

*Expected* size: about 85 to 100 bytes per entry and 110 per lane. 100M indexed rows are about 10 GB, or 300 MB in each of
32 buckets, against the same 7 GB alert the catalog's buckets have.

### 3.11 Development and tests

`ember dev` creates bucketed state by default, so global indexes work there; a local state still in the `global` layout
refuses them like any other environment, and the error names the state to delete. A reload does what a deploy does, in the
same order and with the same calls (`DevIndexes`, CLI `src/dev-indexes.ts`, 2c2): it runs the version without the new build, announces it,
restarts with it, asks the local shards and gives `ready`. A file in the local state, `ember-indexes.json`, takes the
registry's place, so deleting the state deletes the numbers and the secret with it. There is no lock, since one session runs one
version at a time. A build that a session did not end is gone on with by the next reload. A reload that lands just as a build
ends may kill a shard before its last call: its lookups are then complete once its alarm has run, 30 s later at most (§3.3).

`emberTest` runs the same bucket and source code over its own SQLite (`packages/server/src/gidx.ts`, no Cloudflare
API). By default a delivery follows each mutation. `t.directory.hold()` and `t.directory.deliver()` let a test see the
lag, and `t.directory.failNext(n)` (which exists) also covers lookups.

## 4. Invariants and the model

1. A valid entry of source `s` was true of `s`'s committed state at some version not below any older delivered one.
2. When `s` has delivered everything and nothing else is written, the valid entries of `s` are exactly its rows' keys.
3. An acknowledged outbox row whose pair changed after the batch was read is never deleted.
4. **If a lookup says `complete: true`, every row that has the key has a valid entry**, except: (a) a pair that waits
   in an outbox whose backlog the bucket has not been told of; (b) a broken history whose openings are not yet
   acknowledged; (c) what an operator accepted as missing or told the buckets to forget, a rollback made outside
   the CLI, and confirmed writes the platform lost (§3.6).
   Every deploy, walk and `ember index status` finds such a rollback in Cloudflare's list of deployments, but for one: `complete` can be wrong,
   until a rebuild, when somebody rolled back outside the CLI to a version without the index, deleted that deployment
   from the list, and a newer version that names the same build went live.
5. No lookup and no delivery calls a singleton.
6. No failure of a bucket delays or fails a mutation.
7. With no further event but restarts, every resend that is owed ends, and `complete` becomes true.
8. A new build alone hides nothing: an entry that is still true stays valid until the bucket has it in the new epoch.
9. Once a bucket has removed an index, it keeps nothing of it that a lookup, a call or a build can reach.

A small exhaustive model (`packages/runtime/test/gidx-model/`, CI row `test (gidx-model)`) covers 2 to 4 and 7 to 9, and 1
as far as it shows at rest: whatever stays is true. A lane's faults combine, but two sources, two buckets, two indexes
and two pages of rows matter in different ways, so it is 55 jobs, each with one or two of these and a budget of events:

- a key that moves, calls that are lost, answers that are lost, copies that arrive at any later point, restarts;
- a restore, twice, and to before the first contact; writes lost without a new epoch, followed by new commits;
- a second reason to resend while one is running: another build, a lane, a restore;
- a shard that loses the proof of an open layout, by a restore or by a version without the secret, writes meanwhile, and gets
  the proof back (§3.2);
- a rollback to an older build, and shards at two builds at the same version; a version without
  the index, through the CLI, and the index again before, while and after its buckets remove it. A shard may sleep through
  all of it, or go on with the version before. A call from before may arrive at any later point, of any kind;
- a restore, or writes lost, to before the index was removed or came back;
- a rollback to the version from before the removal, or to one that holds the index back: a lookup of that version is never
  complete, and one of a later version falls under exception (c);
- two deploys at once, the one that has the index landing after the removal, with the lower number;
- a deploy that fails after its announcement;
- a bucket emptied at any point, between "done" and `ready` too; `forget` and then a write, or a late opening;
- a version without the index that the CLI did not put in service, before, during and after a walk, once and twice, also when
  only some buckets have taken `ready`, and a
  shard that such a version creates while the walk goes on. The model showed that a new build is not enough after one: a
  first opening from before it could come late and count, so the CLI records the removal that nobody had (`since`).

What an exception of invariant 4 covers ends where it should: `forget` at the shard's next accepted call, and lost
writes at the next build's `ready`, so a rebuild has to repair them. At rest, the one late call that the model does not
hold against the protocol is the first opening of §3.8.

**Not in the model**, only in the tests of the code: the bytes of a page, the secret's check, the pages of a lookup, a sweep
of several turns and when it begins (in the model it may run at any time), the deletion in pages of what was removed, and
everything about time: slots, pauses, backoffs and the alarm. Nor how the CLI finds out (Cloudflare's list, the digests of
the names): the model's walk sees before its first `ready` what these show it, a later command sees it after, or, in a seeded bug, does not see it. One history joins the
CLI's walk with real shards, buckets and a D1 (`packages/runtime/test/index-build-walk.test.ts`). Nor how a shard gets the proof of an open layout: in the model
it comes at some point, which is what the tests of `Shard` have to show, and no bucket is ever written under a wrong one.

An import step is a commit to this protocol, so it has no event of its own; that a running job survives the step's new
epoch is a test (`test/gidx.test.ts`). *Measured:* about 1,530,000 states and 3.9 million transitions, 51 to 85 s on a
busy laptop with 8 processes; the runner fails above 2 minutes.

It catches these seeded bugs, each in a named job and by a named invariant: `ack-ignores-ver`, `mark-strict` (equal
refused), `no-mark`, `nonce-not-checked`, `late-opening-accepted`, `opening-on-none`, `floor-before-last-page`,
`late-more-reopens`, `page-outside-the-lane`, `ready-without-the-walk`, `boot-drops-job`, `owed-says-done`,
`done-with-a-closed-lane`, `stamp-from-env`, `complete-ignores-open-resend`, `complete-counts-void`,
`announce-after-the-deploy`, `number-given-twice`, `ready-after-wipe`, `removal-up-to-the-live-build`,
`remove-without-build`, `removal-keeps-inc`, `removal-unseen`, `old-calls-count`, `lookup-ignores-since`,
`held-back-drops-owed`, `held-back-resent`, `epochs-start-at-one`, `resend-keeps-epochs`, `job-widened-keeps-cursor`,
`closed-for-good`, `closed-is-no-break`, `gap-unseen`, `gap-walked-again`, `gap-without-a-number`, `gap-keeps-ready`, `new-shard-unseen` and
`restore-known-buckets-only`.

The model is written by hand beside the code, so random histories of the real code (`packages/server/test/gidx.test.ts`)
check the same invariants over SQLite.

## 5. Crash tests

In workerd, with an object killed at the step, each ending in invariant 2:

- the shard after the commit and before the drain; after the bucket's apply and before the ack; after the ack;
- the bucket in the middle of an apply (all or nothing), and between an opening and the first row;
- the shard in the middle of a resend's page, and between the last page and the state's update;
- a restore of the shard: to before the insert, to before the delete, of the undo, and **to a bookmark older than its
  first contact with a bucket**, whose entries must become void, and a first opening from before it that lands after;
- a late duplicate of a batch after a newer one, after a new epoch, and after the bucket was emptied;
- one bucket down for a minute: the others keep up, mutations do not notice, and it catches up;
- a resend of many pages, restarted again and again: it ends;
- an empty index bucket that an older runtime booted, and one that holds a row;
- an import interrupted and left: what it wrote is found, and nothing waits for its end;
- a half-saved transaction in a shard (accepted by the operator) and in an index bucket (it empties itself).

## 6. Slices and measurements

| Slice | Contents | Size (source + tests) |
|---|---|---|
| **1a** | `packages/server/src/tokens.ts`, `ctx.tokens`, runtime secret, `emberTest`, vectors | ≈ 500 + 600 |
| **1b** | CLI: secret at deploy, `keys rotate --tokens`; docs; invitations in `examples/files-auth-jobs` | ≈ 250 + 350 |
| **2a** | `gidx.ts` (source and bucket, pure), the model, schema option, types, codegen. Deploys refuse the option until 2c | ≈ 900 + 1,000 |
| **2b** | Runtime, in three parts. **2b1**: the index buckets' role, admission, the alarm. **2b2**: the shard's side: drain, restore, import, accept; nothing is sent until the layout is open (§3.2). **2b3**: first the limits by work, below; then `ctx.directory`. Crash tests, singleton guard rows | ≈ 1,000 + 1,300 |
| **2c** | CLI, in three parts. **2c1**: the admin endpoints; the registry's numbers, the deploy lock, the calls to the buckets and the walk (§3.7), which no command uses yet. **2c2**: `ember deploy`: the directory secret, builds and removals, its last step under the lock, `ember dev`; the runtime's marker, which ends the refusal of 2a. **2c3**: `ember index status, lookup, ready, forget`, `ember deploy --rebuild-index` and the operator's docs (`packages/cli/README.md`, "Global indexes"); the dashboard after it, if at all | ≈ 1,300 + 1,100 |
| **2d** | Docs, a webhook example (`examples/webhooks`), the three provider patterns (`packages/testing/test/provider-patterns.test.ts`), the Cloudflare run, the criteria one by one | ≈ 200 + 300 |

**The limits had to count work before anything outside could cause a lookup** (the first part of 2b3, from the review of
2b1): counted by requests, a page of 100 claimants took 8 to 10 ms and 300 statements, so whoever got one key claimed in 100
tenants and repeated its lookup took the deliveries' time too. Now it is one statement and 11 units (§3.5).

**For 2c, from the review of 2b2:** when `global:main` has the marker of `open` and the layout secret is missing,
`ember deploy` and `ember index status` say so, and what to do. Until the secret is back `global:main` records and sends
nothing, while lookups may still say `complete: true`: exception (c) of §4.

1a and 1b do not depend on 2. The codemod's part (recognizing the nine patterns) belongs to #238 and comes after.

**Measured:**

| Number | Where | Bar |
|---|---|---|
| CPU of `mint` and `verify`; characters of a token | 1a, workerd | reported; `verify` of junk under 0.1 ms |
| Durable Object requests for a refused token | 1a, workerd | 0 |
| Rows written in the shard and the bucket, per case of §3.10 | 2b, workerd | the table |
| Singleton calls of a lookup and of a delivery | 2b, singleton guard | 0 |
| Deliveries admitted while lookups arrive at 2 to 10 times their limit | 2b, workerd | all, up to their own limit |
| Cost added to a mutation, with and without a global index | 2b, local benchmark | reported |
| Bytes per entry; rows per second of a resend | 2b, local | reported |
| Commit to lookup, p50 and p99, at 100 and 5,000 indexed writes/s over many shards; lookup p50 and p99 | 2d, Cloudflare: [R29](../spikes/remote/gidx-shipped-r29.md) | p99 under 1 s at 5,000/s (#228's target). **Failed at 100/s for 120 s: 1,009 ms** (max 6.3 s; most slow ones in one minute in which calls between objects were slow everywhere). 493 ms in a burst of 10 s at 5,000/s. Open: #705 |
| Lookup p50 and p99 under a flood of one key; what the admission limits should be | not measured | #705 |

The Cloudflare run gets its plan, cost and pass criteria approved first, as every remote run.

## 7. Acceptance criteria of the issue

| Criterion | Shown by |
|---|---|
| A forged, expired or rotated-out token is refused in the Worker without a Durable Object request | 1a, counting stubs; also wrong purpose, wrong `bind`, wrong kind, each byte flipped, and every shorter length |
| The 6 app-minted patterns route by the token alone; the 3 provider patterns through the directory | 1b (`packages/testing/test/token-patterns.test.ts`; the invitation over the real Auth object in `examples/files-auth-jobs`) and 2d (`packages/testing/test/provider-patterns.test.ts`, one test per pattern) |
| An entry appears after an insert, moves on an update, disappears on a delete; crash and resync tests match `.replicated()` | §4, §5 |
| One directory write per indexed write, measured | 2b (§3.10, `packages/runtime/test/index-sender.test.ts` "the cost"): one delivery per indexed write. In the bucket one entry for an insert or a delete, plus the batch's mark; for a key that moves two entries, plus the mark |

None of them is about latency. #228's target of p99 under 1 s from commit to lookup is not met yet (§6, #705).

## 8. What others may build on, and what stays out

**#228 (global secondary indexes)** may rely on: the index buckets, state-based batches in lanes, the outbox, builds and
the walk, `complete`, and the names `ctx.directory` and `{ global: … }`. `global: true` is its `"async"` with
hashed keys. It has to add: clear and ordered keys, projected fields, range reads over all buckets, and `"sync"`, which
means a claim before the commit.

**#229 (mergeable aggregates)** may rely on the same transport. A shard's partial result for a group is state, so sending
"my sum at version v is 41" in a lane is exact without counting deliveries. It must not send increments.

**#225 (range-partitioned shards)** may rely on tokens: they carry the **logical** shard's name, so splitting a shard does
not break a link. It may use a global index as a *hint* for foreign ids. It must **not** route correctness through one: an
entry may arrive after the row. Its fallback needs either a registration before the commit, as the catalog's gate, or its
`WrongRange` retry.

**Out of scope:** unique keys across tenants (an app that needs one gives the key its own shard, `mailbox:<address>`,
whose mutations are serialized); reactive lookups, and lookups in queries or mutations; ranges and prefixes; reading one's
own write through the directory; tokens that carry data; routing a public function by its token argument, which would need
the client to know the shard before it opens a socket. Embedded runtimes have no global indexes, since they have no
bucketed catalog (catalog.md §3.1).

**Found on the way:** the file-URL signature is compared with `===` (`packages/runtime/src/files.ts`), which is not
constant time. Not known to be exploitable over a network; slice 1a adds the comparison helper and uses it there too.
