# @freecorps/ember-e2ee

End-to-end encryption and zero-access sealing for [Ember](https://github.com/freecorps/ember): AES-256-GCM envelopes
bound to their document by a canonical AAD, HPKE key wrapping (classic X25519 and post-quantum hybrid **X-Wing** =
X25519 + ML-KEM-768), hybrid **Ed25519 + ML-DSA-65** signatures, scrypt and blind indexes; signed **sigchains** for
users and orgs with pinning and anti-downgrade, the key tree `User → Org → Scope → DEK` with keyboxes, O(1) **grants**
(users, teams, other orgs, `#k=` links with an optional password), Org Admin Recovery, and the server component that
stores all of it without ever seeing a key in clear. Pure JS (`@noble/*`) + WebCrypto: the same code runs in
Cloudflare Workers, browsers, Node and React Native / Expo Go. The server side of the schema integration (`.e2ee()`)
is in `@freecorps/ember-server`. Key custody, device pairing and backups (PR 4) are in `/custody`, `/pairing`,
`/backup` and `/rn`; the `EmberClient` plugin, multi-tab unlock and React (PR 5) in `/client`, `/multitab` and `/react`;
offline storage, complete search over mixed tables and blind indexes (PR 6) in `/offline`, `/search`, `/search/worker`
and `/blind-index` (design: [`docs/design/e2ee.md`](../../docs/design/e2ee.md)).

```sh
npm install @freecorps/ember-e2ee
```

## Entry points

| Import | What | Cost |
|---|---|---|
| `@freecorps/ember-e2ee/envelope` | `E2eeEnvelope` type, `e2eeEnvelopeValidator` (`v.*`), `isE2eeEnvelope`, `PlainOrEncrypted<T>`. **No cryptography.** The same objects as `@freecorps/ember-server/e2ee-envelope` (what the engine checks every stored `_e2ee` with). | ~6 KiB gzip (the `v.*` validator) |
| `@freecorps/ember-e2ee/seal` | `sealToPublicKey`: zero-access sealing to a scope's public key. Never handles a private key. | ~34 KiB gzip |
| `@freecorps/ember-e2ee/crypto` | The primitives (below). | ~44 KiB gzip (all of it) |
| `@freecorps/ember-e2ee/sigchain` | User and org sigchains: `signLink`, `verifyUserSigchain`, `verifyOrgSigchain`, pins, `plaintextAllowed`, `inspectOrg`. | ~40 KiB gzip |
| `@freecorps/ember-e2ee/keys` | Scope secrets, keyboxes (`sealForMembers`, `openKeybox`), Org Admin Recovery, `E2eeKeyring` (zeroization). | ~36 KiB gzip |
| `@freecorps/ember-e2ee/grants` | Grants (`createGrant`, `openSharedItem`) and `#k=` links (`createLinkGrant`, `openLink`, `buildLinkUrl`). | ~50 KiB gzip |
| `@freecorps/ember-e2ee/custody` | The User Master Key and the identity derived from it, vault slots (passphrase, Recovery Key, passkey PRF), the Recovery Key and its kit, scrypt runners (Web Worker), onboarding, local slots, the user's side of Org Admin Recovery. | ~60 KiB gzip |
| `@freecorps/ember-e2ee/custody/worker` | `serveScryptWorker(self)`: the Web Worker side of `workerScryptRunner`. | ~14 KiB gzip |
| `@freecorps/ember-e2ee/pairing` | Device pairing by QR + SAS over an ephemeral channel (`startPairing`, `joinPairing`, `pairingChannel()`). | ~49 KiB gzip |
| `@freecorps/ember-e2ee/backup` | `.ember-backup`: streaming encrypted export with a signed manifest, verified restore. | ~56 KiB gzip |
| `@freecorps/ember-e2ee/rn` | React Native / Expo: `secureStoreLocalSlot` (SecureStore), `forceNobleCrypto`, `cryptoSupport`. | ~43 KiB gzip |
| `@freecorps/ember-e2ee/client` | The `EmberClient` plugin (`e2eeClient`): the app reads and writes plaintext, the wire and storage hold envelopes; `e2eeMeta`, `share`, provenance, `lock()`, blind indexes computed and checked, `reseal`; the `legacy_import` set's proofs, `waitForKtCoverage`, `monitorOwnLink`. | ~60 KiB gzip |
| `@freecorps/ember-e2ee/offline` | `e2eeOfflineStorage` (zero plaintext at rest over `@freecorps/ember-offline`, the search feed, epoch revalidation of restored mutations), `e2eeRestoredMutations` (durable, same-identity resend after `E2eeStaleEpoch`), `sqlcipherOpen` (React Native). | ~11 KiB gzip |
| `@freecorps/ember-e2ee/search` | The local FTS5 index (`memoryFtsWorker`, `inlineFts`), the Search Indexer (`searchIndexer`, `queryPages`, `searchStatus`), the hybrid search (`hybridSearch`: dedup, RRF, `snippet` / `highlight`), the opt-in encrypted persistence. | ~26 KiB gzip |
| `@freecorps/ember-e2ee/search/worker` | `serveMemoryFts(self, () => sqliteWasmFts(sqlite3InitModule))`: the Worker half (sqlite-wasm `:memory:`; `@sqlite.org/sqlite-wasm` is the app's). | ~20 KiB gzip |
| `@freecorps/ember-e2ee/blind-index` | `blindIndexQuery` (an equality query whose results are checked against the value asked), `blindIndexMatches`, `blindIndexValues` (one value per epoch held), `blindIndexHooks`. | ~13 KiB gzip |
| `@freecorps/ember-e2ee/files` | Encrypted files in R2 (PR 8): 1 MiB AEAD chunks, the File DEK inside the document (`E2eeFileRef`, `e2eeFileRefValidator`), streaming seal/open, range reads, multipart upload, client thumbnails. | ~20 KiB gzip |
| `@freecorps/ember-e2ee/blobs` | Encrypted `v.blob()` fields: `e2eeBlobs()` for `e2eeClient({ blobs })`, `openBody`, `discardRefused`. | ~20 KiB gzip |
| `@freecorps/ember-e2ee/multitab` | `e2eeMultiTab`: one unlock for every tab of an origin, in RAM (`BroadcastChannel`), and `lock()` in all of them. | ~37 KiB gzip |
| `@freecorps/ember-e2ee/migrations` | Data migrations (`ember e2ee migrate`): `E2eeMigrations` (the app's functions: zero-access server-side `encrypt`, the client runner's batches, `legacy_import` proofs), `runClientMigration` (`decrypt`, `rekey`, `upgrade-pq`, `reshape-fields`, `reseal-scope`), sealed R2 files. | ~60 KiB gzip |
| `@freecorps/ember-e2ee/react` | `E2eeProvider`, `useE2ee`, `useE2eePolicy`, `useE2eeShare`, `useE2eeMeta`; TanStack cache purge for `@freecorps/ember-react-query`. | |
| `@freecorps/ember-e2ee/kt` | Key Transparency for clients: `verifyUserWithKt` / `verifyOrgWithKt` (map proof under a witnessed STH), `httpWitness` (cosigned heads), `quorumWitness`, gossip (`ktGossipChannel`, `createKtGossip`), the formats. | ~50 KiB gzip |
| `@freecorps/ember-e2ee/kt/witness` | The reference witness (`createReferenceWitness`, `sqlWitnessStorage` for a Durable Object, `witnessHttpHandler`). | |
| `@freecorps/ember-e2ee/kt/core` | The log engine over any synchronous store (`MemoryKtLog`, Merkle and SMT blocks). | |
| `@freecorps/ember-e2ee/component` | Server: `e2eeComponent` (including `vault.*` and, with `config.kt`, `kt.*`) and the app-side `E2ee` helper. | |
| `@freecorps/ember-e2ee/auth` | Server: Better Auth roles from the org shard's replicas, `e2eeAuthTriggers`. | |
| `@freecorps/ember-e2ee` | Everything client-side, plus `sealEnvelope` / `openEnvelope` and the errors. | |

## Seal and open an envelope

```ts
import { openEnvelope, randomBytes, sealEnvelope } from "@freecorps/ember-e2ee";

const scopeKey = randomBytes(32); // the Scope Key of (scope, epoch), held by members' devices only
const doc = { shard: "org:acme", table: "messages", docId: "msg_01JD…" }; // the REAL destination _id

const _e2ee = await sealEnvelope({
  doc,
  scope: "mailbox:mbx_01",
  epoch: 3,
  key: { wkm: "scope-aes-gcm", scopeKey },
  fields: { subject: "Hi", body: "…" },
  files: ["file_01…"], // FileIds referenced inside `fields`: kept in clear for R2 refcounts, bound in the AAD
});

const { fields, wkm } = await openEnvelope({ doc, envelope: _e2ee, key: { wkm: "scope-aes-gcm", scopeKey } });
// or a resolver: key: ({ scope, epoch, wkm }) => keyring.get(scope, epoch)
// result: { fields, source: "wk", wkm, scope, epoch, files }
```

`openEnvelope` accepts only `scope-aes-gcm` unless told otherwise, and returns the mode that opened the envelope. The
payload of a `scope-aes-gcm` envelope it opens, and everything the AAD binds, was written by a Scope Key holder: `wk`
authenticates `SHA-256(iv ‖ ct ‖ kc)`, so someone holding only the DEK (a grantee, a `#k=` link) cannot swap the
payload. `gid` and `fv` are not authenticated (routing hints). An
`hpke-*` envelope (zero-access) does not authenticate its writer: anyone holding the scope's **public** key, the
server included, can seal one. A table or flow that is zero-access opts in at open time:

```ts
const { fields } = await openEnvelope({ doc, envelope, key: resolver, expect: { wkm: "hpke-x25519-mlkem768" } });
```

`openEnvelopeWithDek(doc, envelope, dek)` decrypts with a DEK obtained elsewhere (grants, PR 3) and checks no `wk`:
its result is `{ fields, source: "dek", scope, epoch, files }`, with no `wkm` and no `expect.wkm` (refused). Anyone
holding that DEK could have written the payload. A signed grant authenticates how the DEK was obtained, not who wrote
the payload.

Zero-access (the server encrypts what it received in clear, then can no longer read it):

```ts
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";

const _e2ee = await sealToPublicKey({ doc, scope, epoch, wkm: "hpke-x25519-mlkem768", publicKey, fields });
```

## Format (v1)

- Payload: a fresh 256-bit DEK per seal, a random 96-bit IV, AES-256-GCM over the canonical JSON (Ember tagged JSON,
  sorted keys) of the covered fields, under `encKey = HKDF(DEK, "ember-e2ee:v1:payload-key")`. No `_`-prefixed key,
  `constructor` nor `prototype` at the top, when sealing and when opening, and no `$`-prefixed key at any depth when
  sealing (Ember's JSON tags are `$bytes` / `$int64` / `$float`).
- Key commitment: `kc = HMAC-SHA256(HKDF(DEK, "ember-e2ee:v1:commit-key"), "ember-e2ee:v1:commit" 0x00 AAD)`, 32
  bytes, checked in constant time before decrypting (AES-GCM alone is not key-committing).
- AAD: `"ember-e2ee:v1" 0x00 shard 0x00 table 0x00 docId 0x00 scope 0x00 epoch 0x00 wkm 0x00 files`. Components are
  well-formed UTF-8 without U+0000, `epoch` is canonical decimal, `files` is strictly ascending by UTF-8 bytes and
  joined by `,` (which FileIds may not contain). Absent `files` and `[]` are the same AAD.
- `wk` (the wrapped DEK) is computed last and authenticated under its own label and the payload:
  `AAD_wk = "ember-e2ee:v1:wk" 0x00 shard 0x00 … 0x00 files 0x00 SHA-256(iv ‖ ct ‖ kc)`. All of `iv`, `ct`, `kc` are
  public, so `wrapDek(ctx, envelope, dek, key)` can rewrap the DEK without decrypting, but only for the same
  `(scope, epoch, wkm)` (e.g. the wrapping key of one epoch replaced): the payload's AAD and `kc` bind all three, so
  a `wk` for another epoch or mode fails the payload on open. An epoch rotation, `upgrade-pq` or any change of `wkm`
  seals again under a new DEK.
  - `scope-aes-gcm`: `salt(32) || AES-256-GCM(HKDF(scopeKey, salt, "ember-e2ee:v1:wk:scope-aes-gcm") → key‖iv, DEK)`, 80 bytes;
  - `hpke-x25519`: HPKE base mode, DHKEM(X25519) + HKDF-SHA256 + AES-256-GCM, `enc(32) || ct(48)`, 80 bytes;
  - `hpke-x25519-mlkem768`: HPKE base mode with the X-Wing KEM (0x647a), `enc(1120) || ct(48)`, 1168 bytes.

Moving `_e2ee` (or just `wk`) to another document, or changing shard, table, docId, scope, epoch, wkm, files, `iv`,
`ct` or `kc`, fails authentication. `gid` and `fv` are routing hints and are not authenticated. Limits (`E2EE_LIMITS`): `scope`
256, `gid` 128, `fv` 64, `ct` 2 MiB, 256 `files` of at most 128 each.

## Schema: `.e2ee()` (server side)

A table declares which fields the client encrypts; the server stores the envelope in a dedicated `"_e2ee"` column,
refuses a document that has `_e2ee` and a covered field in clear, and counts `_e2ee.files` in the R2 refcounts. An
insert binds the envelope to the real id by generating it first:

```ts
// ember/schema.ts
messages: defineTable({ mailboxId: v.id("mailboxes"), subject: v.string(), body: v.string() })
  .e2ee({ mode: "required", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["subject", "body"] }),

// client: the id first, then the envelope bound to it
const id = makeIdMicros("messages", Date.now() * 1000, Math.random); // @freecorps/ember-server
const _e2ee = await sealEnvelope({ doc: { shard, table: "messages", docId: id }, scope: `mailbox:${mailboxId}`, epoch, key, fields: { subject, body } });

// ember/messages.ts
export const send = mutation({
  e2ee: { table: "messages", id: "id" },
  args: { id: v.id("messages"), mailboxId: v.id("mailboxes"), subject: v.string(), body: v.string() },
  handler: (ctx, { id, ...doc }) => ctx.db.insert("messages", doc, { id }), // doc: { mailboxId, _e2ee }
});
```

Open with the table's modes: `expect: { wkm: manifest.tables.messages.e2ee.wkms }` (from the schema, never from the
envelope). Rules, layout and costs: `docs/design/contracts.md` ("`.e2ee()` e `_e2ee`").

## Sigchains, keys and grants (PR 3)

```ts
// ember/ember.config.ts — the component (tables in each org shard, the user directory replicated from global:main)
export default defineApp().use(e2eeComponent, { config: { directoryMode: "replicated" } });
// ember/triggers.ts — Better Auth member removed → pending revocation, no more keyboxes for them
export default defineTriggers({ ...e2eeAuthTriggers(components.e2ee) });
// ember/e2ee.ts — app functions over the helper (it reads the org, the caller and the role from Better Auth's replicas)
const e2ee = new E2ee(components.e2ee, { directoryMode: "replicated" }); // the same mode as the install
export const appendOrgLink = mutation({ shard: { org: fromAuth("org") }, args: { link: v.any() }, handler: (ctx, a) => e2ee.appendOrgLink(ctx, a.link) });
```

The server checks format, position (CAS), the Better Auth role, and runs the client verifier's own org rules
(`checkOrgLink`: signers, member versions, epochs, roster and policy rules) over its own view of the chain, so for those
shared rules it refuses what clients refuse (an insider with only a role cannot freeze it). An accepted append never
replaces the client's verification: a reset taken through the veto window below still needs `acceptReset`, and after
a signed `pq-hybrid` → `classic` the server takes classic links a pinned client withholds until `acceptPolicyChange`. An org `recovery_reset` needs a strict
majority of the replaced generation's admins among its signers; for an org that lost every admin key, the install can
opt into a veto window (`config: { orgResetWithoutQuorum: { delayMs } }`, at least 1 hour: the reset waits, a chain
admin vetoes it, any signed link cancels it, the same link appended after the window is taken; clients still need
`acceptReset`). The veto and the cancelling link do not depend on Better Auth, whose roles the reset's owner controls:

```ts
import { signResetVeto } from "@freecorps/ember-e2ee/sigchain";
// A chain admin (or whoever holds the org root key), demoted or even removed in Better Auth: reads the held reset...
const p = await client.query(api.e2ee.pendingReset, {});          // E2ee.orgPendingReset(ctx): signed-in only
// null: no reset held (none, or already vetoed or cancelled): nothing to sign.
if (p) {
  // ...and signs a veto over its hash with their Master Identity Key (its own signing context, never a link's).
  const veto = signResetVeto({ orgId: p.orgId, chainGen: p.chainGen, resetHash: p.hash, time: Date.now(), signer });
  await client.mutation(api.e2ee.vetoReset, { veto });             // E2ee.vetoOrgReset(ctx, veto): no role needed
}
```

A vetoed reset is remembered (`vetoed_resets`) and the same link is refused for good (`E2eeForbidden { reason:
"vetoed" }`). While a reset is held, a chain admin's OWN `add_member_key` (their own member key, never a re-admission
after `remove_member`) signed by their OWN Master Identity Key is taken without any Better Auth role (and cancels the
reset); every other link (policy, admins, other members, epochs) keeps the role and pending-revocation gate. `E2ee.vetoOrgReset(ctx)`
without a veto is the role-gated path (an admin of Better Auth and of the chain). The quorum counts one vote per
distinct key (`keyId`): two admin ids sharing one Master Identity Key are one vote. A user's own `recovery_reset` is off by default (`config: { allowUserRecoveryReset: true }` plus
`new E2ee(..., { recentAuth: (ctx) => … })`). Chains are capped (`config: { limits: { userLinks, linkBody, orgLinks } }`:
4096 links per user across generations, 16 KiB per link body, 8192 links per generation of an org chain, with or
without Key Transparency). Chains, grants, keyboxes and devices are served in pages
(`collectSigchainPages`), never truncated. A keybox row and a keybox page cursor name the chain generation
(`chainGen`): a row sealed in another generation than the current one (a batch from before an org reset) or a cursor
issued in one is `E2eeConflict { what: "generation" }` (re-verify the chain, seal again / page again from the start).

User, org and device ids are at most `MAX_ID_BYTES` (128) UTF-8 bytes: the codec bounds them so a reset naming every
admin fits a link. Better Auth's default ids (32 characters) fit; a custom `advanced.database.generateId` must stay
within it, or onboarding fails with `E2eeInvalidInput { what: "id" }` (`signLink`) or `E2eeBadRequest { what: "id" }`
(the `E2ee` helper). The same bound holds outside the chains: a grant's `org`, grantor and `user`/`org` target, a
keybox's org and `user` recipient, a `ScopeRef`'s `orgId` (same wire encoding as before: nothing stored changes). Do
not use an email address as `userId`: one can pass 128 bytes (an RFC 5321 address may be 254).

**History after an org reset.** Keyboxes of an older generation are served on request (`E2ee.myKeyboxes(ctx, {
chainGen })`, `E2ee.orgLinksOf(ctx, orgId, { chainGen })`). `loadHistoricalKeyboxes` (`/custody`) walks back from the
verified generation's `replaces`, verifies each older generation and anchors it on that exact head (another history
is `E2eeSigchainInvalid { linkage }`), and opens its keyboxes into the keyring. They are for READING only:
`e2eeClient({ historicalGenerations: true })`, or `keyring.resolver({ orgId, chainGen, fallbackOlder: true })` by hand.
The resolver falls back to an older generation only for a `(scope, epoch)` the current one does not hold, and epochs
restart at 1 in every generation: a document sealed under epoch 1 of the old generation resolves to the NEW epoch 1
key and fails to authenticate (no retry). `historicalGenerations` retries each older generation in turn after such a
failure (or pass that generation's `chainGen` to `keyring.resolver` yourself), and never marks such a document
`"member"`: one opened with an older generation's Scope Key (`scope-aes-gcm`) is `provenance: "legacy-import"`, and a zero-access one (`hpke-*`) stays `"zero-access"`, like every HPKE document. Its
blind indexes are checked under the generation that opened it. Sealing always uses the verified generation.

On the client, everything the server serves is verified before use:

```ts
import { verifyOrgSigchain, plaintextAllowed } from "@freecorps/ember-e2ee/sigchain";
import { openKeybox, E2eeKeyring, clearKeysOnIdentityChange } from "@freecorps/ember-e2ee/keys";
import { createGrant, openSharedItem, createLinkGrant, buildLinkUrl } from "@freecorps/ember-e2ee/grants";

const links = (await collectSigchainPages("org", (fromSeq) => fetchOrgLinks({ fromSeq })))!.links;
let org = verifyOrgSigchain(links, { orgId, pin }); // rollback, fork, forged admins/members, downgrades: refused
savePin(org.pin); // also when policyChanged: it records the head seen (another link there later is a fork)
if (org.status === "policyChanged" && (await askTheUser(org.policyChange))) {
  // a signed weakening waits for confirmation; confirm THAT link (its hash), never "whatever is at seq n".
  // Keep the accepted result (its state, effective policy and pin); on "no", keep the restricted view above.
  org = verifyOrgSigchain(links, { orgId, pin: org.pin, acceptPolicyChange: org.policyChange });
  savePin(org.pin);
}
// A keybox names the chain's generation; an HPKE recipient opens with its own KEM (recipient.kem), the secret is
// checked against the key the chain signed for (scope, epoch), of the epoch's KEM.
const signed = org.state.scopes.get(scope)!.epochs.get(epoch)!;
const ref = { orgId, chainGen: org.state.chainGen, scope, epoch };
const recipient = { kind: "user", userId: me, keyVersion, kem: myUserKey.kem } as const;
const secret = await openKeybox({ ...ref, kem: signed.kem, recipient }, box.wrapped, myUserKey, signed);
keyring.addScope(ref, secret, signed.kem); // the SIGNED epoch's KEM (X-Wing epochs open hpke-x25519-mlkem768)
const sealWith = keyring.sealKey(org, scope); // the verified state's CURRENT epoch of this generation, or undefined
const resolver = keyring.resolver({ orgId, chainGen: org.state.chainGen }); // for openEnvelope
clearKeysOnIdentityChange(client, keyring); // sign-out / account switch zeroizes every key

// Grants take the VERIFIED org: the target's key must be the one it signed, the grantor one of its members.
const toBob = { kind: "user", userId: "bob", keyVersion: m.keyVersion, userKey: m.userKey }; // m = org.state.members.get("bob")
const { grant } = await createGrant({ org: orgId, item, kc: envelope.kc, dek, to: toBob, grantor: { userId: me, signer }, now: Date.now(), verifiedOrg: org });
// Opening names the item asked for (from the app's own context): another item the server answers with is refused.
const opened = await openSharedItem({ item, fetch, grantor: grantorChain.state, key, now: Date.now(), verifiedOrg: org });
const { gid, fragmentKey } = await createLinkGrant({ org: orgId, item, kc: envelope.kc, dek, password: "optional", grantor, now: Date.now(), verifiedOrg: org });
const url = buildLinkUrl(`https://app.example/s/${gid}`, fragmentKey); // the key only in the #fragment
```

- **Sigchains:** canonical binary links (no JSON), a hash chain per generation, signatures `classic` (Ed25519) or
  `pq-hybrid` (Ed25519 + ML-DSA-65, both required) under per-chain contexts. Devices must be signed by the Master
  Identity Key (and their own key); org events by an admin valid in the chain; `org_init` by the org root key and the
  creator. The pin `(chainGen, lastSeq, lastHash, rootKeyId, pinnedPolicy)` refuses rollback, forks and heads that do
  not extend it; a new generation (`recovery_reset`, only `pin.chainGen + 1`, and on first contact too) needs explicit
  acceptance (`strict`: out of band). `verifyUserSigchain` takes the verification mode explicitly.
- **Keys:** one 32-byte secret per `(scope, epoch)` yields, with `(orgId, chainGen, scope, epoch)` in the HKDF info,
  the Scope Key and an HPKE pair whose public key the chain signs; a keybox the server forged fails that check. After
  an org reset, generation 2's keys are unrelated to generation 1's, and the keyring (indexed by `(orgId, chainGen,
  scope, epoch)`) never hands out the old generation's epoch for sealing. In a `pq-hybrid` org no secret is sealed for
  an X25519 key, nor (without `historic: true`) an X25519 epoch from before the switch: rotate it. New content waits
  for that rotation too: `sealKey` returns `undefined` for an X25519 current epoch, and a `scope` grant to an X25519
  epoch is `E2eeGrantInvalid { reason: "suite" }`. (`sealEnvelope` / `sealToPublicKey` are primitives that take a key,
  not an org: seal org content only with `sealKey`, or with the key of an epoch the verified state allows.) Forward
  revocation: `remove_member` + a new epoch sealed only for active members. Org Admin Recovery is opt-in in the signed
  policy and visible in `inspectOrg`.
- **Grants:** 0 extra rows for an item in its own scope (the DEK is in `_e2ee.wk`), 1 row per grant. Signed by the
  grantor and bound to `(item, target, kc, gid)`; `share` is a compare-and-set on the item's current `kc`. Opening
  through a grant gives `source: "dek"`: it proves how the DEK was obtained, not who wrote the payload. Both ends are
  bound to the verified org (`verifiedOrg`, required): a non-member target needs the explicit `external` opt-in with
  their verification result (`verifyUserSigchain`), another org its `verifyOrgSigchain` result (`targetOrg`), both
  with `acceptFirstContact: true` when verified on first contact; a grantor whose Master Identity Key the org did not
  sign is refused. After the grantor's `upgrade_pq` their earlier grants no longer verify (the classic key no longer
  signs for them): re-create each with `createGrant` (the DEK from the item's `wk`, the new signer) and revoke the
  old `gid`. A wrong link password
  and a tampered payload fail identically; anyone with the full URL can still search a weak password offline.
  Revocation, `expiresAt` and `maxAccesses` are server policy (and the client's clock); only a `rekey` revokes a DEK
  someone already fetched.

Contract (tables, functions, costs): `docs/design/contracts.md` ("E2EE").

## Key custody, pairing and backups (PR 4)

Every unlock method gives back the same **User Master Key** (256 bits), from which the user's Master Identity Key and
User Keys are derived; whatever unlocked it, it is checked against the user's **verified** sigchain before use.

```ts
import { setupEncryptedAccount, unlockVault, unlockWithPasskey, sealPasskeySlot, betterAuthPasskeyIds, workerScryptRunner, webLocalSlot } from "@freecorps/ember-e2ee/custody";

// Onboarding: Master Key, a mandatory Recovery Key (+ its kit), vault slots, `init` + this device's `add_device`.
const runner = workerScryptRunner(() => new Worker(new URL("./scrypt.worker.ts", import.meta.url), { type: "module" }));
const a = await setupEncryptedAccount({ userId, now: Date.now(), passphrase, runner, device: { name: "Laptop" } });
for (const link of a.links) await client.mutation(api.e2ee.appendUserLink, { link }); // E2ee.appendUserLink
await client.mutation(api.e2ee.putVaultSlots, { slots: a.slots });                     // E2ee.putVaultSlots
print(a.recoveryKit); // { words (24, BIP-39), code (base32 + checksum), qr, fingerprint }: the app makes the PDF

// Later, on any device: passphrase, Recovery Key or passkey — always against the verified chain.
const rows = await client.query(api.e2ee.vaultSlots, {});
const { umk } = await unlockVault({ userId, rows, unlock: { passphrase }, expect: verified.state, runner });
// A passkey registered through Better Auth's `passkey` plugin (PRF extension):
const ids = betterAuthPasskeyIds((await authClient.passkey.listUserPasskeys()).data ?? []);
// `rows`: credentials that already have a passkey slot are left out (one slot per credential).
await client.mutation(api.e2ee.putVaultSlots, { slots: [await sealPasskeySlot({ userId, umk, credentials: navigator.credentials, credentialIds: ids, now: Date.now(), rows })] });
// Fetch the slots again: the passkey slot was just stored.
const fresh = await client.query(api.e2ee.vaultSlots, {});
await unlockWithPasskey({ userId, rows: fresh, credentials: navigator.credentials, expect: verified.state });
// Unlock again without typing anything on this device: ciphertext in IndexedDB (non-extractable CryptoKey).
await webLocalSlot().save({ userId, umk, device: a.device });
const local = await webLocalSlot().load(userId, { expect: verified.state }); // checked against the chain
```

The Web local slot keeps the item AES-GCM under a non-extractable `CryptoKey` (a `SubtleCrypto` failure while saving
is `E2eeCryptoFailed { stage: "aead" }`, never the platform's error; checked in a real Chromium, reload included,
`test/browser/local-slot.browser.test.ts`): that stops casual inspection of the
storage and exporting the key from JavaScript, **not** a copy of the browser profile (the key's material is stored
with the IndexedDB data) nor script in the origin (XSS). For protection at rest, unlock from the vault each session or
wrap the local item under a passkey PRF or a passphrase. A passkey's PRF belongs to its `rpId`, not to an origin:
every subdomain that can use that `rpId` can evaluate it (and, reading the vault rows, unwrap the Master Key), so use
an `rpId` no less trusted origin shares. With `E2eeOptions.recentAuth` set, every vault write needs it.

A leaked passphrase (or Master Key) calls for a new generation with a new Master Key (`recovery_reset`): the component
refuses a user's `recovery_reset` unless the install sets `allowUserRecoveryReset`, **off by default**. Turn it on
with Key Transparency (see "Key Transparency" below: `kt.idpKeys`, a witness with the same keys, clients on
`verifyUserWithKt`, and `recentAuth`). With `kt.idpKeys`, onboarding's `init` needs the IdP's assertion too: pass
`setupEncryptedAccount({ …, assertion: ({ userId, chainGen, rootKey }) => … })`, an app action that runs
`issueIdpAssertion` with the environment's IdP key after a strong sign-in.

The scrypt Worker script is two lines: `import { serveScryptWorker } from "@freecorps/ember-e2ee/custody/worker";
serveScryptWorker(self);`. Wrong passphrase, tampered slot, a slot moved to another user or slot id, downgraded scrypt
parameters (refused before deriving) and a Master Key that is not the chain's all fail with the same
`E2eeDecryptFailed { stage: "vault" }` after the same work.

**Pairing a new device** (QR + SAS over the shard's `ephemeral` channel; nothing written to SQLite):

```ts
// ember/ember.config.ts
export default defineApp({ channels: { "e2ee-pair:*": pairingChannel() } }).use(e2eeComponent);

// the new device
const n = startPairing({ transport: client, userId, suite, device: { name: "Phone" }, verifiedUser: () => fetchAndVerifyMyChain() });
showQr(n.qr);
showSas(await n.sas); n.confirm(userSaysTheyMatch);
const r = await n.result; // keep r.umk + r.device in a local slot
if (r.status === "unknown") {
  // The co-signed link may or may not be in the chain (no `done`, the chain re-read for `reconcileMs` without an
  // answer): keep the keys and decide later against a fresh verified chain. Never pair again in its place.
  const inChain = pairedLinkInChain(r, (await fetchAndVerifyMyChain()));
}

// the unlocked device
const e = joinPairing({ transport: client, userId, qr: scanned, umk, state: verified.state, append: (link) => client.mutation(api.e2ee.appendUserLink, { link }) });
showSas(await e.sas); e.confirm(userSaysTheyMatch);
await e.result;
```

The QR commits to the new device's keys and to a random `r_N`, and carries a secret the server never sees; the whole
transcript (`qr ‖ hello ‖ kem ‖ r_N`) goes into the session keys and the SAS (6 digits / 6 emoji). The new device
reveals `r_N` only after it fixed the other side's KEM message (commit-then-reveal), so someone who also saw the QR
and sits in the middle has ONE try per read of the QR on the unlocked device at matching the codes (10⁻⁶), never a
search. Each `joinPairing` with the same QR is a new try (until `expiresAt` + skew), so do NOT retry `joinPairing` in
silence with the same QR after an error: have the user start over on the new device. A server swapping keys
fails the commitment or the key confirmation. The QR expires (2 min; the scanning device tolerates 30 s of clock
skew), works once, and stops after 3 messages from the peer that do not authenticate. A brand-new device trusts the
chain the server serves on first use: against a server that also saw the QR and forges the whole chain, comparing
the SAS is the only authentication. With Key Transparency on, make `verifiedUser` a `verifyUserWithKt` against the
witness: the laptop's append of the co-signed `add_device` passes the same rules and the KT hook, and the next batch
maps it (`ktCovers` says when a witnessed head covers it).

Once the new device's co-signature leaves, the link may be committed whatever happens to the channel, so no side
reports a failure it has not reconciled (no phantom device): the unlocked device's `cancel()` or deadline during a
pending `append` waits for its outcome (and never tells the new device the link was refused before it is); the new
device reconciles at its deadline or on the peer's abort by re-reading the verified chain (each read bounded by
`reconcileMs`, default 15 s) and, once its co-signature left, never fails: a miss proves nothing (the app's `append`
may time out and still commit, a replica may lag, the peer's `abort` is not authenticated), so `result` is
`{ status: "complete" }` or `{ status: "unknown" }` (keys handed over, decide with `pairedLinkInChain` on a later
verified state; its `null` means absent only against an honest server whose read follows the commit). On the unlocked
device, an `append` that rejects means "not confirmed": the app's `append` must time out on its own, should reject only
on a definitive refusal when it can, and the UI checks the device list after such a failure. Durations and counts
(`ttlMs`, `sessionTtlMs`, `reconcileMs`, `reconcileIntervalMs`, `maxAttempts`, `askIntervalMs`) are positive integers.
The session deadline is checked by the clock after every wait that may outlive it (a slow `verifiedUser`, an
encryption): past it, nothing more goes out (no co-signature, no Master Key, no `append`), even before the timer
fires. `verifiedUser` gets `{ signal }`, aborted when the session ends, and reconciliation never outlives the session.

**Backups** (`@freecorps/ember-e2ee/backup`): `createBackup({ sink, key: { recoveryKey } | { passphrase }, signer,
userId, schemaVersion, now })`, then `addRows(table, rows)` / `addFile(fileId, bytes)` / `finish()`. AES-256-GCM in
1 MiB chunks (nonce from the chunk index, AAD binding the header, the index and "last chunk"), a signed manifest
(SHA-256 of every entry, counts, schema version, timestamp). `restoreBackup({ source, key, trust: { user: verified.state
}, sink })` verifies the whole file first, then commits each entry only once its hash matched (a sink keeps what
`write` gets staged until `commit()`); `resealRow` re-seals a
row for its destination scope and epoch. The content of `v.blob()` fields goes with the rows through `addRows(table, rows, { openBody })`; without it
such a row is refused by name. `finish()` refuses while a file that a row's `files` name was not added, unless you say `{ externalFiles: true }`.
A plaintext export needs `allowPlaintext: true` and an `onPlaintextExport`
hook (write it to `audit.log`), awaited before the first byte.

React Native / Expo (`@freecorps/ember-e2ee/rn`): `secureStoreLocalSlot(SecureStore, { options: { requireAuthentication:
true } })` for the local slot, stored `WHEN_UNLOCKED_THIS_DEVICE_ONLY` by default (never in an iOS backup; override
`keychainAccessible` in `options`); AES-GCM falls back to `@noble/ciphers` by itself; a CSPRNG polyfill is still
required.
Contract and wire formats: [`docs/design/contracts.md`](../../docs/design/contracts.md) "E2EE: custody, pairing, and
backup".

## Key Transparency (PR 9)

Pinning and QR/SAS catch a server that changes a chain under a client that already knows it. A server that shows
Alice one chain and Bob another (a split view) is caught by Key Transparency (docs/design/e2ee.md §10): each shard
that holds chains keeps a Verifiable Map (a sparse Merkle tree: one entry per user / org, the head of its chain)
and an append-only RFC 6962 log of the map's roots, and signs tree heads (STHs). An independent witness (another
Worker or account, its own storage) admits an STH only after checking every map transition against the signed
links, and keeps the highest one. A client trusts a head only when it is proven in the map under an STH the witness
confirmed.

```ts
// Install (opt-in: without `kt` nothing runs and no row is written)
defineApp().use(e2eeComponent, { config: { directoryMode: "replicated", kt: { batchDelayMs: 2000, witnessUrl: "https://witness.example.com/v1", idpKeys } } });
// + the relay's secret: `wrangler secret put EMBER_KT_WITNESS_SECRET` (the env var name: `kt.witnessSecretEnv`)

// App functions serve the proofs (in the org's shard; the directory's log where the directory is written)
export const orgProof = query({ shard: { org: fromAuth("org") }, args: { fromSize: v.optional(v.number()) }, handler: (ctx, a) => e2ee.ktOrgProof(ctx, a) });
// ...and the consistency proofs a quorum of witnesses (or gossip) joins two heads with: the org's log, members only
export const orgConsistency = query({ shard: { org: fromAuth("org") }, args: { from: v.number(), to: v.number() }, handler: (ctx, a) => e2ee.ktOrgConsistency(ctx, a.from, a.to) });

// Client
import { httpWitness, orgLogId, verifyOrgWithKt } from "@freecorps/ember-e2ee/kt";
const witness = httpWitness("https://witness.example.com/v1");
const r = await verifyOrgWithKt(links, { orgId, pin }, { bundle, logId: orgLogId(orgId), ktPin, witness, verificationMode: "strict" });
save(r.pin, r.ktPin); // r.ktStatus: "verified" | "unverified-offline" | "no-witness"

// The witness, in its own Worker (a Durable Object with its own SQLite)
import { createReferenceWitness, sqlWitnessStorage, witnessHttpHandler } from "@freecorps/ember-e2ee/kt/witness";
const w = createReferenceWitness({ storage: sqlWitnessStorage(ctx.storage.sql, (f) => ctx.storage.transactionSync(f)), directoryMode: "replicated", idpKeys, logKeys });
return witnessHttpHandler(w, { base: "/v1", secret: env.EMBER_KT_WITNESS_SECRET })(request);
```

- An STH older than the witness's highest is refused, first contact included (`KtSupersededKeyError`); one the
  witness has not admitted yet is a failed comparison (`KtWitnessRequired { stale }`), fail-closed; two views of
  one log are `KtSplitViewDetected`; a head not authenticated by signed links is refused by the witness
  (`KtUnauthenticatedHeadError`) and never stored there.
- `strict` needs a witness (`KtWitnessRequired { none }`). With the witness down, `strict` fails closed and
  `tofu-alert` returns `ktStatus: "unverified-offline"` only for a chain already pinned whose root did not change.
  Without any witness (`tofu-alert` only) a client is protected against rollback and equivocation relative to what
  it saw, NOT against a split view on first contact: first contact then needs the user-confirmed `acceptRootKeyId`.
- A new link is trusted after the next batch maps it (`pendingLinks` until then); `ktCovers(result, link)` says
  whether a witnessed head covers a given link (the provenance check before trusting a recent chain event).
- User `recovery_reset`: with `kt.idpKeys`, every reset must carry an assertion from the app's IdP
  (`issueIdpAssertion` after a fresh re-authentication), checked on append and by the witness (`jti` used once,
  `exp`). That, a witness with the same `idpKeys` and clients verifying with `verifyUserWithKt`, is when
  `allowUserRecoveryReset` can be turned on (the app's `recentAuth` stays required).
- Only your relay submits: `witnessHttpHandler` requires `secret` (or `authorize`), and `kt.submit` sends the secret
  from `ctx.env`. A submission authenticates itself, but the first one for a log id pins its key. Pin the shared
  `users` log's key in advance with `logKeys` (then it is an allowlist); org and per-user logs pin on first use.
- Clients reach the witness DIRECTLY over TLS (`httpWitness(itsOwnUrl)`), never through a proxy of the app: a
  witness without its own key does not sign its `GET /sth` answer. Give it one (`witnessKey`, below) and pin it.

### Phase 2: cosigned heads, several witnesses, gossip, recovery (#195, #203)

```ts
// The witness with its own key: it cosigns the heads it vouches for and signs its policy (whose `revision` only grows;
// across restarts with a persistent storage: `sqlWitnessStorage` over the DO's SQLite)
const w = createReferenceWitness({ storage, idpKeys, witnessId: "w1", witnessKey: { suite: "classic", secretKey } });

// The install: several witnesses, each relayed to on its own (`witnessUrl` alone is the witness "default")
kt: { idpKeys, witnesses: [
  { id: "w1", url: "https://w1.example.com/v1", key: w1PublicKey },
  { id: "w2", url: "https://w2.example.org/v1", key: w2PublicKey, secretEnv: "EMBER_KT_WITNESS_SECRET_W2" },
] }

// Clients: k of n witnesses, each answer cosigned by its pinned key
const witness = quorumWitness(
  [
    { id: "w1", witness: httpWitness(url1, { witnessKey: w1PublicKey, witnessId: "w1" }), key: w1PublicKey },
    { id: "w2", witness: httpWitness(url2, { witnessKey: w2PublicKey, witnessId: "w2" }), key: w2PublicKey },
  ],
  // This org's log (the app's `orgConsistency` above; `e2ee.ktUserConsistency` serves the directory's)
  { threshold: 2, getConsistency: (_logId, from, to) => client.query(api.kt.orgConsistency, { from, to }) },
);
// ...or the witnesses' cosignatures the server bundles with the proofs (no witness reached): the same pins, saved again
const c = await verifyOrgWithKt(links, { orgId, pin }, { bundle, logId, ktPin, verificationMode: "strict", cosigners: [{ id: "w1", key: w1PublicKey }, { id: "w2", key: w2PublicKey }], cosigThreshold: 2 });
save(c.pin, c.ktPin);

// Gossip between members: server channel + client
// (Default `authorize` permits any signed-in user at the channel layer; pass `authorize` to restrict org logs to org members.)
// The payload cap (default 8 KiB) fits a classic head with its cosignature (~0.7 KB); a `pq-hybrid` head is ~11 KB,
// ~22 KB with its cosignature: set the SAME `maxPayloadBytes` on both sides (24 KiB here; at most 64 KiB).
const maxPayloadBytes = 24 * 1024;
defineApp({
  channels: {
    "e2ee-kt:*": ktGossipChannel({
      maxPayloadBytes,
      authorize: (id, ch) => id !== null && (!ch.param.startsWith("org:") || id.claims?.org === ch.param.slice(4)),
    }),
  },
});
// The org log's channel lives in the org's shard: name it (a client's default shard may be another, or none).
const g = createKtGossip(client, { logId, shard: `org:${orgId}`, maxPayloadBytes, getSth: () => pinnedSth, getConsistency: (from, to) => client.query(api.kt.orgConsistency, { from, to }), onSplitView: (e) => alertUser(e) });
// It announces once when created: after each head this client accepts (a new `pinnedSth`), announce again (throttled
// by `minBroadcastIntervalMs`, 30 s).
pinnedSth = r.ktPin.sth;
void g.announce();

// Operator: put blocked entities back in the queue once the configuration is fixed (also the dashboard's "Unblock & retry")
await e2ee.ktUnblock(ctx, { logId: "users", reason: "assertion" });
```

- A pinned witness's head must carry its cosignature over exactly that STH, at most 10 minutes old
  (`maxCosigAgeMs`), and its policy must be signed (`KtUnauthenticatedHeadError { cosig }` / `{ policy }`). The relay
  orders two readings of a witness's policy by `revision`, never by which one landed last.
- `quorumWitness` trusts the highest head `threshold` witnesses vouch for; ANY witness that equivocates (another STH
  at a size, another log key, heads whose returned consistency proof fails verification) is `KtSplitViewDetected` at
  once. Heads with no proof (none served, or not within `timeoutMs`) stay unjoined and can give `KtWitnessRequired
  { stale }`. Witnesses an epoch or two apart are reconciled by the log's consistency proof (between any two sizes,
  transitively). The heads that
  answered are compared first: a conflict is a split view even when fewer than `threshold` answered; fewer answers
  that agree: fail closed in `strict`. Two members pinned to one key are refused, and `submit` counts a pinned member
  only through its verified cosignature of that head.
- With several witnesses the batch publishes only what EVERY one of them would admit under the policies seen at
  publication (the strictest intersection, after seeing all of them), and one slow witness never holds the relay to
  the others back. A witness that TIGHTENS its policy after an epoch was published refuses that epoch, and every
  later one behind it, on each retry: a published epoch is never withdrawn (the log is append-only). `kt.status` shows
  the refusal and the mismatch. To recover, restore a witness policy that accepts that epoch (it is resent as is) or
  remove the witness; changing only the install's `kt` config does not release the queue. To avoid it, tighten the
  install's `kt` config first (the batch stops publishing what the witness would refuse), then the witness once it
  has admitted the backlog.
- `kt.unblock` deletes only holds (`kt_blocked`), queues the entities and schedules a batch: the batch checks every
  step again under the policy of now, so a step still invalid is blocked again, never published. A witness policy that
  relaxes (an issuer key added, `legacyUntil` extended, ...) retries up to 100 blocked entities by itself.
- A backlog of any size (thousands of links, hybrid signatures) is relayed in bounded submissions: each epoch records
  its cost and bytes, so a submission stops before a LATER epoch that does not fit without reading it (the first
  epoch is always loaded: one that cannot fit even alone is read to say why, then reported as `config`, never sent). Each witness gets
  submissions under its OWN bounds; the body is measured as sent against its `maxBodyBytes`. An epoch over a
  witness's (lowered) bounds is reported as `config` (`costPerSubmission`, `maxBodyBytes`, `updatesPerEpoch`,
  `linksPerUpdate`) in `kt.status`, after the prefix that fits, never POSTed.
- A pinned witness's cosignature of an idle log's head is refreshed every `kt.cosigRefreshMs` (default 5 minutes, 0:
  off), normally a minute before the kept one expires, so the bundled cosignatures do not expire while nothing is
  published (the reference witness never serves one older than `KT_COSIG_SERVE_MAX_MS`, half the clients' max age).
  A witness that serves one already inside that minute is read again AT its expiry: `kt.proof` may carry none until
  that read completes. That holds only while refresh is on and the witness answers: with `cosigRefreshMs: 0`, or a
  witness down past the 10-minute max age, `kt.proof` carries no cosignature and a client verifying with bundled
  cosignatures alone (no `witness`, as above) fails (`strict`: `KtWitnessRequired`): fetch a new bundle once the
  relay has fresh cosignatures again, or pass a live `witness` as the fallback. A policy is kept per witness id, URL and pinned key:
  pinning another key starts over.

### A witness saved halfway

A Durable Object stopped in the middle of a commit (by its memory limit, for one) must not keep half of it, and
`sqlWitnessStorage` has a guard so that it does not. If it ever finds half a commit, it throws `KtWitnessStorageRefused
{ half-saved }`, at every start: half a commit could make the witness vouch for what it should refuse. The witness then
answers nothing. The app keeps running; what stops is what needs that witness's word:

- Clients with a `quorumWitness` go on while `threshold` other witnesses answer. With no other witness, or with a
  `threshold` that counts them all, `strict` fails closed (`KtWitnessRequired { unavailable }`).
- The install keeps publishing and retries that witness with backoff. But the first link of a new org waits until EVERY
  configured witness confirms its creator's key: take this one out of `kt.witnesses` if it will be away for long.

There is no command for this, because the witness runs in your own Worker. There are two ways out:

1. **Restore its storage to before the stop** (a Durable Object's SQLite keeps 30 days). This is the better one: the witness
   keeps the log keys it pinned and everything it saw until then, and the relay sends it the rest again. Run it once, in
   the witness's Durable Object, *before* `sqlWitnessStorage`, which throws. Choose a time safely before the first
   `KtWitnessStorageRefused` in the logs: the time is approximate.
   ```ts
   await ctx.storage.onNextSessionRestoreBookmark(await ctx.storage.getBookmarkForTime(time));
   ctx.abort(); // it starts again on the restored storage
   ```
2. **Start another witness**: a Durable Object with another name, so with empty storage. The relay sends it the log from its
   first epoch.
   - Serve it under a new `url` or `id` in `kt.witnesses` and in the clients. The relay remembers a witness's policy by id,
     URL and key, and a new storage counts its policy's `revision` from 1 again.
   - List the `users` log's key in `logKeys`. An empty witness pins whatever key it sees first.
   - If the install ever used `legacyUntil` and it has passed, extend it on the install and the witness until the new
     witness has caught up (`kt.status`), then set it back. Without it, the witness refuses the users of that time.
   - It cannot tell whether the server shows it another history than the one the old witness saw. Clients still can, by
     their own pins, and so can the other witnesses. Keep the old storage as evidence.

### The install and its witness: one configuration, both sides

The witness refuses for good any epoch it disagrees with (every later submission starts there), so the two sides must
agree. `kt.submit` fetches the witness's `GET <base>/policy` and compares; a mismatch shows in `kt.status`
(`relay.mismatch`), and from then on the install refuses on append what that witness would refuse.

| Install (`e2eeComponent` config) | Witness (`createReferenceWitness` / `witnessHttpHandler`) |
|---|---|
| `directoryMode` (`replicated` / `sharded`) | `directoryMode` (default `replicated`): the other mode's log ids are refused |
| `kt.idpKeys` | `idpKeys`: the same keys by issuer (rotate under a NEW issuer on both sides together, and keep the old issuer's key while generations it signed remain: clients check them with it) |
| `kt.requireInitAssertion` (default true with `idpKeys`) | `requireInitAssertion` (same default) |
| `orgResetWithoutQuorum: { delayMs }` (the valve) | `orgResetWithoutQuorum: true` |
| `ctx.env[kt.witnessSecretEnv ?? "EMBER_KT_WITNESS_SECRET"]` | `secret` (the same value, at least 16 characters) |
| `kt.witnessMaxBodyBytes` (default 32 MiB) | `maxBodyBytes` (same) |
| `kt.legacyUntil` (turning KT on with existing users) | `legacyUntil` (same; and the clients' `KtVerifyOptions.legacyUntil`) |

- On append, with `config.kt`: a user link must pass the verifier's event rules (`event`, `suite`); a user
  generation's first link must carry an assertion valid until `now + batchDelayMs + 60 s` (issue them with `exp`
  minutes ahead) whose `jti` no other generation start of the log used (`replay`; `issueIdpAssertion` generates it);
  an org's first link must name its creator's own key (`creator`); a generation is at most `kt.linksPerGeneration`
  (8192) links (`links`) and its checkpoint at most 1.5 MiB (`checkpoint`: with many members, scopes or long names
  this comes well before 8192 links; plan for it). Refused: `E2eeBadRequest { what }`.
- The witness verifies only the links each update ADDS, from its checkpoint of the entity (the verifier's compact
  state at the head it admitted): a submission costs at most `costPerSubmission` (~1 s of the witness's CPU) and
  reads at most that many links, however long the chains. The batch runs the witness's own check before mapping a
  step: what it would refuse is never published, only that entity is blocked (`kt.status` lists it; its valid prefix
  is mapped), and the rest of the log goes on. A newer generation takes a blocked entity out (a user's reset with a
  fresh assertion; for an entity never admitted, any later generation). An org's first link of a generation waits
  until the witness confirms it admitted the creator's key (`GET <base>/entity`); with no witness configured (from
  the start, or once the operator removes them all) there is no one to confirm it, and it is published as in any
  install without a witness (clients keep their own witness configuration). A backlog drains in several
  batches, first come first served (generation starts first), each within the engine's limits. The relay retries a
  witness that was down, with backoff, without waiting for another append (also one that answers but not its
  `GET /policy`); a missing secret is a configuration error (`kt.status`: `config` / `secret`), not retried. The
  witness's policy carries its submission bounds (`limits.epochs`, `updatesPerEpoch`, `linksPerUpdate`): the batch
  and the relay stay under them (`kt.status` shows a `mismatch` when they are below the install's, with `status: "ok"`:
  informative, the batch adapts; `config` is kept for a difference that gates it).
- Turning KT on in an install that already has users: set `kt.legacyUntil` (and the same on the witness and the
  clients): until then a never-mapped entity's first entry needs no assertion (links appended before KT carry none).
- `KtResult.timestamp` is the STH's time: there is no heartbeat, so a "verified" head may be old; bound its age where
  freshness matters.

## The client: plaintext in the app, envelopes on the wire (PR 5)

```ts
import { EmberClient } from "@freecorps/ember-client";
import { e2eeClient, e2eeMeta } from "@freecorps/ember-e2ee/client";
import { e2eeMultiTab } from "@freecorps/ember-e2ee/multitab";
import { e2eeManifest } from "../ember/_generated/e2ee"; // codegen: the .e2ee() tables and mutation({ e2ee })

const e2ee = e2eeClient({ manifest: e2eeManifest });
const client = new EmberClient({ url, auth, plugins: [e2ee.plugin] });

// After sign-in: the keys (custody → acceptKeyboxes into e2ee.keyring) and the org verified by this client.
e2ee.unlock({ userId, org: verifiedOrg });
e2eeMultiTab(e2ee, { identity: () => (session ? { userId, org: verifiedOrg } : null) }); // other tabs: no re-unlock (scope keys only)

// Then the usual API, in plaintext:
await client.mutation(api.mail.send, { mailboxId, folder: "inbox", subject, body }); // sealed into _e2ee (id generated)
client.subscribe(api.mail.inbox, { mailboxId }, {}, (s) => render(s.value));       // decrypted documents
e2eeMeta(doc); // { encrypted, mode: "e2ee" | "zero-access" | "plaintext", scope, epoch, provenance, verified }

e2ee.lock(); // keys zeroized, decrypted cache purged, every shown value becomes E2eeLocked, in every tab
```

- **What the open expects comes from the schema and the session, never from the envelope**: the scope of the table's
  `.e2ee({ scope })` (`org` → the unlocked org, `user` → the unlocked user, `{ kind, field }` → `<kind>:<doc[field]>`)
  and `wkms` (default `["scope-aes-gcm"]`). A re-scoped, re-wrapped or moved envelope is refused.
- **The decryption cache** is keyed by SHA-256 of the whole envelope and every AAD component (`shard`, `table`,
  `docId`, `scope`, `epoch`, `wkm`, `files`, `wk`, `iv`, `ct`, `kc`, `gid`, `fv`): a changed `ct` or `_e2ee.files` is a
  miss and goes through GCM. A patch re-opens only the rows that changed.
- **`lock()`** (also sign-out, `authExpired`, an account switch, any `keyring.clear()`, another tab's lock) advances
  `unlockGeneration`: a decryption or a seal in flight across it is dropped (`E2eeLocked { reason: "cancelled" }`),
  never returned nor cached.
- **Documents in clear**: in a "required" table one with an encrypted field in clear is refused, and so is a sealed
  document that also carries one in clear. In an "optional" table a document in clear is legitimate
  (`e2eeMeta(doc).mode === "plaintext"`). A sealed document's clear fields are walked too (a sealed document nested
  in one is opened). The table comes from the `_id`'s prefix; for a query codegen ties to its tables
  (`e2eeManifest.queries`: a `returns:` with `_id: v.id("t")` or an inferred `Doc<"t">`, named aliases included) ANY
  object of the result, at any depth, carrying their "required" tables' encrypted fields in clear is refused too,
  whatever its `_id` (only a document of an "optional" table THAT QUERY lists may carry its own, and it comes out as
  `"plaintext"`), but a query of free-form results is not covered that way. **Show the lock badge only from `e2eeMeta(doc)?.encrypted === true`; treat `undefined` and `"plaintext"`
  as not encrypted.**
- **Writes**: an "optional" table goes in clear only when the policy the client enforces allows that module
  (`plaintextAllowed`); `setOrg(v)` refuses a weakening unless `{ confirmed: true }`. Optimistic updates see the
  plaintext args (and the generated id), in memory only. Only storage ids go in `_e2ee.files` (in clear): text at a
  `v.file()` position is refused. A seal that crosses a scope rotation is sealed again under the new epoch. A call
  refused with `DocumentExists` on an id the plugin generated is sealed again under a fresh id (at most 3 times), and
  a call that was sealed stays sealed whatever the policy allows by then, under the E2EE identity it was sealed as
  (another org or user unlocked meanwhile rejects it with `E2eeLocked { reason: "cancelled" }`; the same org unlocked
  again after a `lock()` goes on), on the shard the refused call went to; until it is sealed again it is in memory only
  (no plaintext at rest, the same as a fresh mutation), so a process exit in that window loses it. A write
  whose RESULT is decoded after a lock rejects with
  `E2eeLocked { reason: "result" }`: the write happened.
- **Provenance**: `"member"` only after `e2ee.verifyOrg(() => verifyOrgWithKt(...))` STARTED after the document was
  seen, with a witness-confirmed head, every `legacy_import` of its `(table, scope)` covered and the server's absence
  proof for it (`legacyProofs`); `"zero-access"` for `hpke-*`, `"grant"` for `openShared`, else `"legacy-import"`.
  `maxKtAgeMs` bounds the age of `KtResult.timestamp`: 24 h by default (`DEFAULT_MAX_KT_AGE_MS`); a shorter one
  for apps that re-verify often, never `Infinity` unless a head verified once may vouch forever. `waitForKtCoverage` (a migration runner waits for its
  `legacy_import`) and `monitorOwnLink` (alert when an own link does not reach the confirmed head) are the freshness
  helpers.
- **Several tabs (`e2eeMultiTab`)**: a locked tab of the same identity gets the keys from an unlocked one, sealed to
  its ephemeral key, in RAM; a lock (or sign-out) in any tab wins over keys in flight, whatever order the messages
  arrive in (every message carries the ids of the locks its sender saw, up to 1024; a tab that learns of one it missed locks; a
  tab opened after an older lock still unlocks). That guarantee has limits: a lock reaches a tab that missed it only
  through a tab that saw it AND still keeps its id. Once such a tab has learned 1024 newer lock ids it drops that one,
  and its messages stop naming it. A tab unlocked from before the lock, the lock message itself still in flight to it,
  is then no longer told of it by them. By default only the scope
  secrets of the org travel (`share: "scopes"`; `"all"` adds the User Keys and signing keys; `false` never answers).
  **XSS in any tab of the origin escalates to silent key exfiltration**: script there can ask an unlocked tab for the
  keys exactly as a locked tab does, without the user doing anything. An app that does not need the shared unlock
  should pass `share: false` (or not use `/multitab`).
- **React**: `<E2eeProvider e2ee={e2ee} queryClient={queryClient} locked={<Unlock />}>`; with
  `@freecorps/ember-react-query`, each lock removes Ember queries from TanStack's cache (it holds decrypted values:
  do not persist them).

## Offline, search and blind indexes (PR 6)

```ts
import { e2eeOfflineStorage, e2eeRestoredMutations } from "@freecorps/ember-e2ee/offline";
import { hybridSearch, memoryFtsWorker, queryPages, searchIndexer } from "@freecorps/ember-e2ee/search";
import { coordinateTabs } from "@freecorps/ember-offline";
import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";

const fts = memoryFtsWorker(new Worker(new URL("./search.worker.ts", import.meta.url), { type: "module" }));
const indexer = searchIndexer({ e2ee, fts, table: "messages", searchField: "body", filterFields: ["mailboxId"] });
// (`coordinateTabs`: one tab at a time opens the database. An app that can be open in several tabs needs it.)
const device = coordinateTabs({ name: "mail", open: () => indexedDbStorage({ name: "mail", schema, queries }) });
const storage = e2eeOfflineStorage(device, { e2ee, search: [{ indexer, fn: "messages:list" }], onRefused });
const client = new EmberClient({ url, storage, plugins: [e2ee.plugin], onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => client, storage, verifyOrg, onRefused }) });

await indexer.backfill(queryPages(client, api.messages.page, { mailboxId }));   // the whole history, newest first
indexer.subscribe((s) => render(s));                                             // { state, indexedCount, totalCount, oldestIndexedAt, partial }
const search = hybridSearch({ indexer, server: (q) => client.query(api.messages.search, { text: q.text, ...q.filters, limit: q.limit }) });
const { hits } = await search.search("fatura outubro", { filters: { mailboxId } }); // hits[i].snippet / .highlight: { text, match }[]
```

```ts
// search.worker.ts (module Worker): the local index on sqlite-wasm :memory: (FTS5)
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { serveMemoryFts, sqliteWasmFts } from "@freecorps/ember-e2ee/search/worker";
serveMemoryFts(self, () => sqliteWasmFts(sqlite3InitModule));
```

- **Zero plaintext at rest on the Web, by default.** The offline store (IndexedDB, OPFS) receives only wire values and
  sealed mutation args; `e2eeOfflineStorage` refuses anything else (a document the plugin decrypted, an encrypted
  field in clear of a "required" table: `E2eeInvalidInput { offline }`), and on the way back drops a queued mutation
  or a local value with plaintext (written before the wrapper). It cannot recognise plaintext the app copied under
  another field name or into an object without `_id`, except an encrypted file's reference (`E2eeFileRef`, with its
  File DEK), refused anywhere. The local index lives in the Worker's RAM; every `lock()`
  (sign-out, `authExpired`, another tab's lock) drops every table with `secure_delete` and, in the Worker (or
  `inlineFts(sql, { reopen })`), zero-fills the whole sqlite-wasm heap and starts a fresh module, so no freed block
  keeps a decrypted byte. In this thread with a fixed connection, or on React Native's native SQLite, only the
  database's pages are guaranteed clean, not the engine's freed heap. For >100k documents,
  `persistentEncryptedIndex({ blobs: opfsBlobStore(dir), key: deriveSearchIndexKey(secret, { userId, orgId, chainGen }) })`
  in the Worker checkpoints the index to OPFS as AES-256-GCM pages, each write to a new blob, one writer at a time
  under `navigator.locks` (`fts.openPersistence(key)` after unlock, `fts.checkpoint()` now and then; a reload restores
  it; a checkpoint built with another tokenizer than the index's is refused: backfill). Without `navigator.locks` saves
  are last-writer-wins and never remove a blob another writer may name, but they do reclaim orphans: page ids carry the
  writer's clock, every save writes all its pages anew (none reused, so each is as fresh as the save), removes right
  away only its own superseded pages, and sweeps every other page blob no manifest names once it is `orphanGraceMs`
  old (default 10 minutes; another tab's superseded pages, a crashed writer's, a failed cleanup's): a page another tab
  is writing right now is fresh and stays. That holds only if every save publishes its manifest within
  `orphanGraceMs` of starting; where that cannot be guaranteed (a very slow disk, a tab frozen mid-save), use Web Locks
  (`navigator.locks`, or the `lock` option) instead. A manifest read back that does not open (or is gone) removes
  nothing. A cleanup that fails after the manifest is published resolves `{ cleanup: "failed" }` (the next save retries). Not detected: the whole disk rolled back to an
  older checkpoint. The index then comes back older, and documents deleted since come back in local search until a
  delete reaches it (a complete feed removes only ids of a snapshot it applied in this session; `destroy()` and
  backfill where that matters).
- **Complete search over mixed tables.** The server's `.searchIndex()` covers the documents in clear (its FTS5 skips
  `_e2ee` rows), the local index every encrypted document (the backfill) and the documents in clear the client holds;
  the merge dedups by `_id`, fuses with RRF, re-checks every server hit against the query (a server cannot inject
  results) and computes `snippet` / `highlight` with one function for both sides. Same tokenizer and terms as the
  server (`searchTerms` / `searchMatch` of `@freecorps/ember-server`); the JS re-check tokenizes as FTS5 does
  (checked against sqlite-wasm; characters newer than SQLite's Unicode tables may differ). Every hit carries
  `encrypted` and `meta` (`mode`, `wkm`, `provenance`, `verified`): show zero-access and legacy-import documents as
  such. The server failing leaves the local hits (`serverError`); a lock while waiting returns none.
- **Atomic with `lock()`, ordered by shard version.** A batch's `unlockGeneration` check and its FTS5 write are one
  synchronous section; a purge reached from inside a batch rolls it back. Per document, a watermark `(shardVersion,
  digest, deleted)`: a stale write is skipped, the same version re-indexes only with another digest, and a delete
  keeps a tombstone (a late backfill page never brings it back).
- **Mutations sealed before an epoch rotation.** The server refuses them with the epoch guard:
  `export default defineTriggers(e2ee.epochTriggers(schema, { messages: onMessage, ...e2eeAuthTriggers(c.e2ee) }))`
  (every `.e2ee()` table, the guard first, your triggers kept) → `E2eeStaleEpoch { scope, epoch, current }`. Any
  write whose `_e2ee` is not byte-identical to the stored one is checked; one naming a scope the org's chain does not
  publish (not `user:<id>`) is refused (`E2eeBadRequest { what: "scope" }`). **Without the guard, writes sealed under a
  superseded epoch are accepted**: never spread `epochTriggers` next to other triggers (one key replaces the other);
  `ember codegen` warns about an `.e2ee()` table without it. A mutation restored after a restart is revalidated when
  the client is unlocked by then (sealed again under the current epoch with the same `mid`), or, refused by the
  server, parked durably and sealed again once the SAME user unlocks (`e2eeRestoredMutations({ storage, verifyOrg })`:
  another user's unlock drops it, `E2eePolicyRefused { identity }`; a server epoch newer than the client's verifies
  the org first; refused as stale again, it is resent, up to 3 times per logical mutation). At most once across a
  crash: the parked copy is marked in flight before each send and kept until the server answers, the resend's record
  links it, and a restart that finds both drops the copy (one marked without its resend may have run:
  `E2eePolicyRefused { replay }`: an UNKNOWN outcome, the resend may have run; reconcile before calling again, never
  resend blindly). Another user's records are left alone at load. Pass the client's own `storage`. The same machinery
  takes a restored mutation whose document id the plugin GENERATED (kept with the record: `e2eeGenId`) and that the
  server refused for its µs slot (`DocumentExists { slot: true }`: another document holds that microsecond, this id was
  never written): sealed again under a fresh id (`E2eeClient.resealFreshId`, only as the E2EE identity that sealed it,
  always sealed whatever the policy allows now). An exact id that exists (`slot` absent: the mutation may have run) and
  an id the app gave are never retried.
  A restored call waits on disk until its own org is unlocked, in this session or a later one (never unlocked again: it stays
  there, and the app is not told). With several tabs on one storage it runs once (Web Locks). Two edits of a document
  arrive in the order they were made; one that opens only after a later one was let past it is not sent, and
  `onRefused(record, E2eePolicyRefused { superseded }, { args })` gives the app what it was made of
  (the later one may itself have been refused: read the document before writing it again).
  One that cannot be sealed again (a removed member) is dropped and handed to `onRefused`
  (`E2eePolicyRefused { epoch }`). After a server refusal it did not happen; dropped at LOAD it is an unknown outcome
  (it may have been sent and run, same `mid`, before a crash): reconcile before calling again. A mutation called in this session and refused that way
  rejects its own call: call it again.
- **Blind indexes** (`.e2ee({ blindIndexes })`): computed by the plugin on every seal under the epoch it seals with
  (a key per declared index and normalization, derived once per session and zeroized on lock), and checked on every
  unlocked decode: a document whose present `_bi_*` does not match its own present field is dropped (while locked, a
  clear document of an `optional` table is kept unchecked: do not treat its index as verified). That only proves a
  document's index agrees with its own content, not that it answers your query: query with
  `blindIndexQuery(e2ee, { table, name, value, scope }, (values) => client.query(api.contacts.byEmail, { values }))`,
  which keeps only the documents of that table and scope whose field IS the value asked (`blindIndexMatches` checks
  the value of one document only: check `e2eeMeta(doc).table` and `.scope` yourself). A patch that
  removes the field leaves its old `_bi_*` on the server (replace the document to clear it); such a document is kept
  and matches nothing. Leaks equality and frequency to the server, by design.
- **React Native**: `expoSqliteStorage({ openDatabaseSync: sqlcipherOpen(openDatabaseSync, key) })` (SQLCipher; a build
  without it is refused) and the local index on one of those databases (`inlineFts(expoSqliteSql(db))`); keep the key
  in the SecureStore.

## Data migrations: `ember e2ee migrate` and the deploy guards (PR 7)

Turning encryption on for a table with data, rotating a scope retroactively, moving to post-quantum keys or changing
the encrypted fields are data migrations, run in batches and resumable. The server never holds a private key, so
there are two paths.

```ts
// ember/ember.config.ts
export default defineApp().use(e2eeComponent).use(workpool, { name: "e2eeMigrations" });

// ember/e2eeMigrate.ts (`module` is this file's name: the CLI calls its functions by it)
import { E2eeMigrations } from "@freecorps/ember-e2ee/migrations";
import { Workpool } from "@freecorps/ember-workpool";
import { e2eeManifest } from "./_generated/e2ee";
const e2ee = new E2ee(components.e2ee);
export const m = new E2eeMigrations(components.e2ee, { e2ee, manifest: e2eeManifest, module: "e2eeMigrate", pool: new Workpool(components.e2eeMigrations, { maxParallelism: 1 }) });
export const { start, status, list, pause, resume, cancel, step, commit, batch, apply, applyOne, appendLegacy, legacyProofs, orgLinks, userLinks, userKtProof, ktProof, keyboxes, scopeKey, readFile, writeFile, deleteFile, readBody } = m.functions();
```

```sh
# Zero-access, on the server (the table's wkms list an hpke-* mode): only the scope's PUBLIC key is used.
ember e2ee migrate --table messages --direction encrypt --all --env prod --wait
ember e2ee pause  --table messages --direction encrypt --all --env prod   # between batches
ember e2ee resume --table messages --direction encrypt --all --env prod   # from the checkpoint
# Everything else runs on YOUR machine, with your keys (never sent anywhere):
ember e2ee migrate --table messages --direction reseal-scope --key-file ana.keys.json --witness https://witness.example --shard org:acme --env prod
#   (--all: every shard; --all-documents: also the documents already under the current epoch)
# rekey / upgrade-pq / decrypt also need the org head you know (with or without a witness):
ember e2ee migrate --table messages --direction rekey --key-file ana.keys.json --witness https://witness.example --min-head 1:42 --all --env prod --yes
ember e2ee migrate --table messages --direction rekey --key-file ana.keys.json --no-kt --min-head 1:42 --shard org:acme --env prod
ember e2ee status --table messages --direction rekey --all --env prod     # exits 1 unless done everywhere
```

- **`encrypt` on the server** seals each document in clear to the scope's public key (`hpke-*`), and its `v.file()`
  blobs too (read from R2, sealed in 1 MiB chunks bound to the document, stored as new objects; the plaintext blobs
  lose their refcount and the GC takes them). Each batch is written with a compare-and-set on the document's digest:
  an edit made while the batch was being sealed is never overwritten. The mode follows each scope's key (X25519 or
  X-Wing). `hpke-*` content never counts as written by a member: a `scope-aes-gcm` table then needs
  `--direction reseal-scope`, or encrypt it client-side from the start (`--key-file`). A step lost to an eviction is
  picked up again by `resume` (or `migrate`) once its 15-minute lease ran out.
- **Done** means a full pass over the table found nothing to do: a batch that wrote or lost a compare-and-set makes
  the table read again from the start (a document an offline client wrote behind the cursor is caught), up to 5
  passes, then the job fails (resumable). It is what the shard reports: the runner cannot see a document the server
  withholds. Running `migrate` again on a `done` job starts a fresh pass (after a later rotation, a removed member,
  or with `--all-documents` now): a clean pass is cheap and ends `done` again. A client-side job also remembers the
  org head its last batch was judged under, across pauses, resumes and another admin taking it over: when the chain
  moved by anything but the runner's own `legacy_import`s (a rotation, a removal, a policy), what earlier batches
  judged current is judged again (the pass is dirty; an `--all-documents` job starts its full re-seal over at once).
  A chain that keeps changing fails the job after the 5 passes, saying so. A batch's own imports never count as a
  move, however many scopes its page holds (the shard compares the head the batch was judged at, before its imports,
  and records the head after them). A link that lands between a batch's judgment and its write (the batch is refused
  as stale and writes nothing) is a move too, unless it is one of the runner's own imports: an `--all-documents` job
  starts its full re-seal over, so a page re-sealed earlier never keeps a member removed in that window. Each client
  batch names its position in the job, so a duplicate or delayed submission writes nothing (it cannot end a newer
  pass that was never read).
- **What `rekey` does, and what it does not.** It seals every document again under a new key, with its files' references and its `v.blob()`
  bodies. From then on, what is written and what is read needs the new key. **It does not take back what somebody could read before.** A member who was
  removed, and a person whose grant was revoked, may have kept the keys of the documents they could open. With an old key they can still read
  the **old** content, if they have or get its old bytes:
  - from a copy of their own;
  - through a URL that was signed before, until it ends: 7 days at most;
  - from a server that helps them and kept the old bytes;
  - after a restore of the shard to before the `rekey`, which takes the `rekey` back as well: run it again;
  - **through a copy of the body in another document**, which keeps the old body and its key until that document is rekeyed too. So run `rekey` on each
    table that such copies are in. The job counts them (`bodiesHeld`).
- **Bodies (`v.blob()`).** Every direction takes them with their document. Export `readBody` beside the others: the CLI does not start without it on a
  table that has such a field. A batch has 8 MiB of bodies at most. With the CLI a body may have the full 2 MiB. An app that calls
  `runClientMigration` over `/api/mutation` has 1 MiB for each call, and a document that does not fit stops the job, whose error names it and the CLI.
  When R2 is behind with its copies the job waits, at half of the 1 GiB past which a shard refuses new bodies, and `ember e2ee status` says so. It goes on by itself.
- **"Done" is not "gone".** The old bodies stay for the shard's grace (31 days, or `EMBER_BLOB_GRACE_MS`) and in point-in-time recovery after that. When a job is done,
  the CLI says until when for each shard, and `ember e2ee status` asks again (`--json`: `oldBodies`). A shard that does not answer gives "not known".
- **A current org view.** With `--witness` the run acts only once the witness covers every link the server served
  (it waits, then fails): links past the witnessed head may hold the removal and rotation it must honor. Neither a
  pin nor a witness says the view is current: a server can serve exactly the pinned prefix, and stop mapping links
  into its Key Transparency log at that same point (the witness then covers everything it was served). So `rekey`,
  `upgrade-pq` and `decrypt` always need `--min-head <chainGen>:<seq>`, the org head you know it reached (from the
  admin device that signed the removal). A view below it, older than one seen earlier in the run, or behind a key your
  key file holds (a later epoch of one of its scopes, or the next generation) stops it. This also covers `decrypt`'s
  policy check (a rollback to a policy that allowed the table in clear). The user chains have the same gap: a server
  can withhold a `revoke_device` from the user log and from the chain it serves, so drop a revoked device's grants
  with `--revoke user:<id>` (or their gids), never trusting the check to find it.
- **The client side** (`runClientMigration`, what the CLI runs with `--key-file`): `decrypt` ("optional" tables),
  `rekey` (a new epoch and a NEW DEK per document), `upgrade-pq` (X25519 epochs → the X-Wing one), `reshape-fields`
  (the payload follows the schema's encrypted fields), `reseal-scope` (`hpke-*` → `scope-aes-gcm`), `encrypt` into
  `scope-aes-gcm`. Each write compares the `kc` it read. `decrypt` runs only where the org's signed policy leaves the
  table's module in clear (`set_policy` first). Blind indexes are recomputed for the new envelope (the schema's, each
  under its own index key, as the client plugin checks them: `blindIndexQuery` finds migrated documents).
  Shared items keep working: every re-seal re-encapsulates the new DEK for the grants that prove they were made with
  the item's old DEK (every grant made by this version carries that proof; an older one only for a scope target)
  and whose target is still authorized (same `gid`; a scope grant moves to the scope's current epoch), deletes the
  others (a tombstone keeps `grantsVersion` monotonic: re-share what was dropped) and revokes the `#k=` links (their
  key never reached the runner: issue a new link), in the same mutation as the new envelope. A grant to another org's
  user stops the run unless the library caller passes `grants.recipient` (the CLI cannot reach them: revoke or
  re-share it first): the job fails with that grant's `gid` and document in its error, and
  `--drop-unreachable-grants <table>` drops such grants instead (their recipients lose access). A grant one of a
  user's devices signed is kept only when that user's chain verifies with Key Transparency (`--witness`, the app's
  `userKtProof`; a `sharded` directory is read in `e2ee_dir:<userId>`): otherwise the run stops on it (or drops it,
  opted in: without `--witness` that is every device grant, and the CLI warns). A device-signed scope grant made
  before this version (no DEK proof) is checked by unwrapping it with the scope key of its epoch: when the keyring
  lacks that key (an older epoch than the item's), the run stops naming the grant and the key (load that epoch's
  keybox, or `--drop-unreachable-grants`), never dropping it silently. A device's grant is judged by the device's
  authority (active in the verified user chain, a valid signature) and by the generation it was made in (its DEK
  proof, or that generation's scope key): after an org reset a generation-1 grant is kept and moves to the scope's
  current epoch. After a reset, a proofless scope grant whose wrap has a length no key unwraps is dropped, and one
  naming an epoch no older generation published (the runner reads those generations' links, authenticated by their
  hash chain to the reset) is dropped too; one naming an epoch an older generation DID publish, whose key your key
  file lacks, still stops the run (it may be real): load that key, drop just that grant with `--drop-grant <gid>`
  (any client re-seal, no `--all-documents`), or every such grant with `--drop-unreachable-grants`. The list of grants is the server's: `--revoke <gid|user:<id>|scope:<scope>:<epoch>>` always drops the
  grants you revoked (matched against the signed grant); without it, revoking one grant retroactively trusts the
  server to stop serving it. The list is bound to the `--all-documents` job (a digest in the job): the same list
  resumes from the checkpoint; a run that omits it, or brings another list (another admin's, say), is refused,
  since the documents the job had not reached would lose its revocations. Pass the same list, or `--restart` to
  start over with yours (pass both lists together to keep both). The shard compares the digests: a malicious server
  can ignore a list change, which is no weaker than what it already can do (it serves the pages and says when the
  table is done). `decrypt` drops the item's grants. The files a batch wrote for a document it did not commit (a
  `decrypt`'s plaintext copies included) are deleted again, best effort, through `deleteFile` (export it: without
  it the copies wait for the store's ordinary GC, which takes them also in an app with `storage: { unreferenced: "keep" }`). A delete that succeeds marks an unreferenced file for the GC's
  next sweep, it does not remove it from R2 there and then; the store refuses one any document references, and the
  run waits at most `cleanupTimeoutMs` (15 s) for the cleanup, never letting a hung request hold up the batch's
  outcome (a failed batch still fails with its own error). The server-side `encrypt` does the same with the sealed
  objects its step stored, bounded and best effort: for a document whose write was not committed (a conflict, a
  refusal, a step that failed) it asks the store to delete them (`CLEANUP_TIMEOUT_MS`); a delete that fails or times
  out leaves the object to the store's ordinary GC, and one that succeeds marks it for the GC's next sweep.
- **The files that a migration replaces** are deleted by the write that replaces them, also in an app with
  `storage: { unreferenced: "keep" }`, and the job is `done` only once their bytes are gone from the storage. Until then
  it is `running` and says that it waits. A file that another document names, or whose bytes another file has, stays:
  the job counts those (`filesHeld`) and names some (`heldFiles`). The bytes go at once, so a point-in-time restore to
  before the migration has the documents without them.
- **Files: `EMBERF2` where the schema holds an `E2eeFileRef`.** Both runners read each blob's format from its header
  (`sealedFileFormat`). A reference (`e2eeFileRefValidator`, alone or in a union with `v.file()`; an object adding fields of its own is one
  too, its other fields kept and walked) is written as
  `EMBERF2` (`sealFileBytes`, the new File DEK in the payload): `encrypt` rotates a reference that was in clear (the
  server had its key) and turns a bare id into one where a reference fits; `rekey` / `upgrade-pq` / `reseal-scope`
  rotate every reference's File DEK (a new object) and upgrade an `EMBERF1` id where a reference fits;
  `reshape-fields` keeps references (once their object opens) and upgrades an `EMBERF1` id whose field became a
  reference, also when the field names stay the same (same `fv`); `decrypt` turns a
  reference into a plaintext file only where the field also takes a bare `v.file()` (never a live File DEK in clear
  next to the sealed object). A bare `v.file()` keeps `EMBERF1`. An `EMBERF2` object behind a bare `v.file()`, a
  sealed object in a document in clear, or a reference whose object does not open stops the run
  (`E2eeMigrationFailed { files }`, naming the file and the document).
- **Audit history:** `--purge-audit redact|delete` (encrypt; with `--wait` on the server side) removes the table's
  plaintext history from the app's audit log once the job is done, in each shard and then in the R2 archives (those
  hold every shard's history: only a run over every shard, `--all` without `--kind`, scrubs them). Install the audit
  component (`.use(audit)` from `@freecorps/ember-audit`, a release with `settlePending`: an audit log without it is
  refused, `E2eeMigrationFailed { audit }`), give `E2eeMigrations` the log (`{ audit: components.audit.lib }`) and
  export `purgeAudit` from `functions()`, then run `ember codegen` (the CLI refuses `--purge-audit` when the manifest
  has no `purgeAudit`).
- **An app upload that is an `EMBERF1` blob** of another document (attached as is) is authenticated as this
  document's, does not open, and stops the run with nothing written: `E2eeMigrationFailed { files }`, the job's
  error naming the file and the document. So does a sealed file whose chunk is damaged (an envelope that does not
  parse, a wrapped key of the wrong length); a chunk under an epoch the key file lacks stays `E2eeKeyMissing` (add
  that epoch's key and resume).
- **The epoch guard** (`E2ee.epochTriggers`, PR 6) accepts the runners' writes: both paths seal under the scope's
  current epoch. A runner acting on a stale view would seal under a superseded one, and the guard refuses it.
- **Provenance:** content the server held (plaintext, `hpke-*`, or already from a `legacy_import`) is published in a
  signed `legacy_import` BEFORE it is written, and the run waits for the Key Transparency witness to cover it
  (`--witness`; `--no-kt` only for an org without a KT log: refused when it has one, or when its signed policy is
  `strict`). The same goes for an `hpke-*`
  file chunk inside a member document and for whatever a custom `reshape` returns. Readers then classify it
  `"legacy-import"`, never `"member"`: wire `legacyProofs` of `e2eeClient` to the `legacyProofs` function. The
  server keeps the import trees built across calls and builds at most `legacyProofLeaves` new leaves per call
  (the imports past that come back `"later"`; the plugin and the runner ask again for those only).
- **The key file** holds the scope secrets of every epoch to read and the current ones to seal, the chain admin's
  signing key (it signs the imports and the grants) and the org chain's pin: `{ version: 1, orgId, chainGen, userId,
  scopes: [{ scope, epoch, kem, secret }], signer: { suite, secretKey }, pin }`, base64url, mode 0600 (refused when
  others can read it). Keep it offline; the run zeroes every key when it ends. The org chain is checked against that
  pin (or `--pin-file`), or with the witness (`--witness`): never taken from the server alone. A `scope: "user"`
  table needs `--user-field <field>` (the document field naming its user). `decrypt` checks the table's policy module
  (`--policy-module` when the app maps it, as `e2eeClient({ moduleOf })`); a signed policy change that relaxes the
  pinned one applies only after you check it and pass `--accept-policy-change` (the run prints the value). With
  `--witness` the chain is verified in strict mode (an unreachable witness fails the run).

**`ember deploy` guards.** With `.e2ee()` tables, every shard plans the new schema against its documents before
anything is uploaded, and the deploy stops on an `.e2ee()` refusal with the count per shard:

| Change, with documents | Without a flag | Relaxed by |
|---|---|---|
| `mode: "required"` → `"optional"`, or a field leaving `.e2ee()` for clear | `E2eeDowngradeError` | `--allow-e2ee-downgrade` |
| a mode dropped from `wkms` | refused | `--allow-e2ee-downgrade` (those documents stop opening: keep the mode, re-seal, then drop it) |
| an encrypted field removed or retyped, a blind index | refused | `--allow-e2ee-migration`, then `migrate --direction reshape-fields` (a blind index: `rekey --all-documents` recomputes them) |
| the scope | refused | never: the runners seal under the schema's scope; `decrypt` first (mode `"optional"`), or a new table |
| a `v.blob()` field removed, retyped or taken out of `.e2ee()` while documents have a body there | refused | never: its only key is in their envelopes; `migrate --direction decrypt` first |
| the last file field | refused | never: remove the documents' file references first |
| `"required"` over documents in clear | refused | never: `migrate --direction encrypt` first |
| `.e2ee()` removed over encrypted documents (also in two deploys, and checked once any deployed schema had it: the `EMBER_E2EE_SEEN` marker) | refused | never: `migrate --direction decrypt` first |

The flag reaches the shards as `EMBER_E2EE_ALLOW`, bound to that schema version: the next deploy never inherits it.
That allowance holds for every shard on the version, so a deploy with `--allow-e2ee-migration` or
`--allow-e2ee-downgrade` needs the guard to check every shard: one that does not answer (or no admin token, or a
runtime without the preflight endpoint) stops it before anything is uploaded (`E2eeCoverageError`, naming the
shards); retry once they answer. So does anything that leaves the shard list or the plans unknown: no shard catalog
(the registry off, `registry: false`: only `global:main` could be asked), a prebuilt input without its schema
manifest, or a first deploy (no Worker to ask, and nothing for an allowance to relax). The plans must also come from
the Worker being deployed: the guard URL (`--url`, else the auth URL, else workers.dev; with `"workersDev": "admin"` workers.dev before the auth URL) receives the admin token, as
`--wait` does, so point it only at your own deployment; with a flag its capabilities answer must name one of the
script's active versions (read from the Cloudflare API), and every shard is then asked pinned to that version
(`cloudflare-workers-version-overrides`). A URL that serves another Worker (staging behind a custom domain, say), or
a runtime without `EMBER_VERSION`, stops the deploy. This binds the answers to the Worker against a wrong URL; it is
not a proof against a host you gave the token to. Without a flag, a shard that does not answer does not stop the deploy (no allowance
is sent, so it refuses a refused change itself when it wakes: `MigrationRefused`, out of service until a deploy that
fixes it); the deploy says loudly how many shards it checked (`WARNING: e2ee deploy guard checked K of N shard(s)`),
and `ember deploy --preflight` asks them again.

**What "every shard" means.** The guard knows the shards from the shard catalog (the registry), which each shard
fills in itself after it starts: a shard that holds data but has never reported itself (or whose row was lost) is
neither asked nor listed as unchecked. The allowance is the operator's consent for that schema version, and it holds
on every shard on the version, listed or not: the preflight shows what would be refused where it can look, it does not
authorize shard by shard. Before an `--allow-e2ee-*` deploy, make sure the catalog lists every shard that holds data
(`ember deploy --preflight` prints the shards it asked). A shard running an older runtime whose planner predates these
E2EE rules answers the preflight without them; the shard's own engine still applies the hard refusals when it wakes.

**Upgrading and rolling back.** Every grant this version makes (a share, or one a re-seal renews) carries a DEK
proof, and a release before PR 7 refuses a grant body with one (`E2eeGrantInvalid { format }`). Upgrade every client
and the app's `e2eeComponent` together (the package is pre-1.0: one coordinated release, no mixed fleet). Rolling
the software back after shares or a `rekey` / `upgrade-pq` / `reshape-fields` / `reseal-scope` ran leaves those items'
grants unreadable to the older readers (the documents themselves open: the envelope format is unchanged; only shared
access through grants is lost). Roll forward again, or re-share from the older release.

## Encrypted files (PR 8, `/files`)

A file is sealed on the client with a fresh **File DEK** and uploaded as opaque bytes (`application/vnd.ember.e2ee-file`).
The key, the name, the MIME type and a thumbnail live in the **document**, inside its encrypted fields, as an
`E2eeFileRef`; its `id` is a `v.file()`, so the client plugin binds it in `_e2ee.files` and the server keeps counting it
(refcount, GC) without ever seeing the key.

```ts
// schema: the reference is an encrypted field like any other
attachments: defineTable({ owner: v.string(), title: v.string(), file: e2eeFileRefValidator })
  .e2ee({ mode: "required", scope: "org", fields: ["title", "file"] }),

// client: seal + upload (one request up to 32 MiB sealed, multipart above, never the whole file in memory)
const thumb = await makeThumbnail(file).catch(() => undefined);           // on the client, never the server
const ref = await uploadEncryptedFile(client, file, { mutation: api.files.generateUploadUrl, name: file.name, type: file.type, ...(thumb ? { thumb } : {}) });
await client.mutation(api.attachments.add, { owner, title, file: ref });   // the plugin seals { title, file }

// read: whole (checks every chunk and the object's SHA-256) or just a range (only the chunks it covers)
const bytes = await openFileBytes(new Uint8Array(await (await fetch(url)).arrayBuffer()), ref);
const head = await fetchFileRange(url, ref, 0, 64 * 1024);
```

- **Format `EMBERF2`:** a 68-byte header (`fid`, chunk size, size, key commitment) then chunks of 1 MiB + 16 bytes.
  Chunk `i` is AES-256-GCM under a per-file key derived from the File DEK and `fid`, nonce `(i, last)`, AAD = file id,
  index, chunk count, the last flag and the header's hash: reordering, truncation, a dropped last chunk, a chunk of
  another file or a flipped bit all fail as `E2eeDecryptFailed { stage: "file" }`.
- **Sharing is O(1):** share the document (`share`, one grant row) and the grantee gets the reference, so the file.
  Nothing is re-uploaded or re-encrypted.
- **Who can forge:** a holder of the File DEK (a member, a grantee) can make chunks that authenticate. A full read also
  checks `sha256` (in the document, which only a Scope Key holder can change); a range read cannot (it never sees the
  whole object).
- **GC:** deleting the document (or re-sealing it without the file) releases the refcount; the shard's GC removes the
  object after its grace.
- PR 7's runners seal bare `v.file()` fields in their own format (`EMBERF1`, a scope-key envelope per chunk) and, since
  #203, write `EMBERF2` wherever the schema holds an `E2eeFileRef`; `sealedFileFormat` tells them apart.

### Encrypted `v.blob()` fields (`/blobs`)

A [`v.blob()`](../server/README.md#large-text-and-bytes-vblob) can be one of the encrypted fields of an `.e2ee()` table: a mail's HTML, a page's
source. The client seals it with a key of its own, which is inside the document's envelope. The row has `{ id, size }` of the sealed bytes, and a query
that lists documents loads none of them.

```ts
// ember/schema.ts
pages: defineTable({ title: v.string(), body: v.optional(v.blob()) }).e2ee({ mode: "required", scope: "org", fields: ["title", "body"] }),

// ember/pages.ts
export const edit = mutation({ e2ee: { table: "pages" }, args: { id: v.id("pages"), title: v.string(), body: v.optional(v.nullable(v.blob())) }, handler: (ctx, { id, ...doc }) => ctx.db.patch(id, doc) });
export const bodyUrl = query({ args: { id: v.id("pages") }, handler: (ctx, { id }) => { const p = ctx.db.get(id); return p?.body ? ctx.blobs.url(p.body) : null; } });

// the client
import { e2eeBlobs, openBody } from "@freecorps/ember-e2ee/blobs";
const e2ee = e2eeClient({ manifest: e2eeManifest, blobs: e2eeBlobs() }); // without `blobs` it says so when it is made
await client.mutation(api.pages.edit, { id, title, body: html });     // a string or bytes: a new body
await client.mutation(api.pages.edit, { id, title, body: doc.body }); // as it was read: keeps it, and sends nothing of it
await client.mutation(api.pages.edit, { id, title, body: null });     // removes it
const html = await openBody(await client.query(api.pages.bodyUrl, { id }), doc.body);
```

- **Name the body in every edit.** An edit that leaves it out, or that was made from an older version of the document, is refused with
  `E2eeBodyConflict`: read the document again and repeat the call with its `doc.body`. The library never repeats it, because an envelope has
  all the encrypted fields and would put an old title over a new one.
- **Size.** 2 MiB sealed. From a client about 750 KB, since a message has 1 MiB.
- **Offline.** The store has sealed bytes only. A restored call that was refused with `E2eeBodyConflict` stays on disk and is not sent again:
  `onRefused(record, error, { args, keptBodies })` gets it in each session in which its user unlocks its org, until
  `blobs.discardRefused(record.mid)`. Do not discard automatically on `E2eeKeyMissing`: the next session may open the same record, if the scope's
  key came late.
- **Upgrade every client before the first sealed body.** An older one refuses an envelope with a body in it, and with it the whole result
  of that query.
- **A `v.string()` that becomes a `v.blob()`.** Until `reshape-fields` has run, a document from before has its text in `doc.body` instead of an `E2eeBody`, and no URL.
  `openBody(url, doc.body)` takes both, with `null` for the URL. An edit that passes such a `doc.body` back makes it a body; one
  that leaves `body` out drops the text: always pass `doc.body` back. (The table's other documents open as always.)
- **Backups.** `addRows("pages", rows, { openBody: async (body, { id }) => openBody(await urlOf(id), body) })` puts the content in the backup, and
  `resealRow(row, { …, chainGen })` gives the new sealed bytes: write `{ ...clear, _e2ee, ...bodies }`.
  A clear `v.blob()` inside an array, an object or a record is refused, with its path.
- **Not found by search:** neither the server nor the local index reads a body's text. Keep what should be found in an encrypted text field.

### Components (PR 8)

Each official component integration is an opt-in entry point of that component, so an app that does not use E2EE
loads none of it: `@freecorps/ember-email/e2ee` (zero-access inbound, `#k=` link emails), `@freecorps/ember-agent/e2ee`
(`zeroAccessHistory`), `@freecorps/ember-presence/e2ee` (encrypted rooms), `@freecorps/ember-push/sender` (sender →
device sealing, blind wake-up). What the other components keep, and its limits:
- `@freecorps/ember-audit` records an envelope only as its summary (`scope`, `epoch`, `wkm`, size, `kc`) and a blind
  index as `"[redacted]"` (by default on every `.e2ee()` table); rows written before a table was sealed keep what they
  held, in the shard and in the R2 archive.
- `@freecorps/ember-webhooks` sends, by default (`e2ee: "metadata"`), `{ encrypted: true, scope, epoch, wkm }` in place
  of each envelope and drops blind indexes. The opt-in `e2ee: "envelope"` mode also sends the ciphertext (base64url),
  so the receiver gets the envelope (still encrypted, never a key).
- `@freecorps/ember-sentry` scrubs every event before it is queued, but only **best effort over the notations it
  recognises** (envelopes, `_bi_*`, `#k=` link keys, also percent-, entity- or `\u00XX`-encoded up to 3 rounds). Text
  it does not recognise (a key the app reformats, splits or encodes otherwise) passes: do not rely on it to remove
  secrets from arbitrary logs, and never log them on purpose.

The dashboard badges sealed documents, refuses to edit their
encrypted fields, and shows this component's state (read-only) on its own screen, where the migration jobs table can
pause or cancel a job (destructive: typed confirmation on protected environments). To start or resume jobs from the
dashboard, give the app its own screen over its `E2eeMigrations` functions:

```ts
import { e2eeMigrationsDashboard } from "@freecorps/ember-e2ee/component";
export default defineApp({
  dashboard: e2eeMigrationsDashboard({ list: internal.e2eeMigrate.list, start: internal.e2eeMigrate.start, resume: internal.e2eeMigrate.resume, pause: internal.e2eeMigrate.pause, cancel: internal.e2eeMigrate.cancel }),
});
```

(`e2eeMigrationsTab` is the same as one tab of a screen the app already has.) Details:
[contracts.md "E2EE: files and components"](../../docs/design/contracts.md).

## Primitives (`/crypto`)

- `aesGcmSeal` / `aesGcmOpen` (random IV), `aesGcmEncrypt` / `aesGcmDecrypt` (explicit IV, for counters);
- `hpkeSeal` / `hpkeOpen`, `setupBaseS` / `setupBaseR` (RFC 9180 base mode; a sender context only seals, a
  recipient context only opens), `HPKE_CLASSIC`, `HPKE_PQ_HYBRID`;
- `mlKem768*`, `mlDsa65*`, `xwing*` (`@noble/post-quantum`);
- `sign` / `verify` / `assertSignature` with `"classic"` (Ed25519) or `"pq-hybrid"` (Ed25519 + ML-DSA-65: **both**
  must verify), domain-separated by a context string; raw `ed25519Sign` / `ed25519Verify` (strict RFC 8032);
- `newScryptParams` / `deriveScryptKey` (default N=2^17, r=8, p=1), `encodeScryptParams` / `decodeScryptParams`:
  a floor of 64 MiB and 32-byte keys nobody can lower, a default ceiling of 256 MiB and `p ≤ 2` that only an explicit
  `limits: { maxMemory, maxP }` raises (up to 1 GiB, `p ≤ 4`);
- `blindIndex(scopeKey, table, field, value, "exact" | "lowercase" | "email")` (`lowercase` / `email` follow the
  engine's Unicode tables), `blindIndexEquals` (string or byte form);
- `hkdf`, `hmacSha256`, `constantTimeEqual`, `zeroize`, `encodeAad`.

Randomness is always `crypto.getRandomValues`; without it every operation fails with `E2eeCryptoUnavailable`. On
React Native install a polyfill (`react-native-get-random-values` or Expo's); AES-GCM then falls back to
`@noble/ciphers` (or set your own with `setCryptoProvider`).

## Errors

All errors are `defineErrors` application errors (`E2eeInvalidInput`, `E2eeInvalidAad`, `E2eeInvalidEnvelope`,
`E2eeDecryptFailed`, `E2eeUnsupported`, `E2eeKeyMissing`, `E2eeSignatureInvalid`, `E2eeSigchainInvalid`,
`E2eeSigchainReset`, `E2eeGrantInvalid`, `E2eeCryptoUnavailable`, `E2eeCryptoFailed`, the client plugin's `E2eeLocked`
and `E2eePolicyRefused`, and for Key Transparency
`KtSplitViewDetected`, `KtSupersededKeyError`, `KtUnauthenticatedHeadError`, `KtWitnessRequired`,
`KtWitnessStorageRefused`) with fixed messages and label-only data: they never carry plaintext, keys, passphrases or link
tokens, and lower-level errors (WebCrypto, noble, a key resolver's) are replaced, never attached as `cause`. The
error builders are internal (only `e2eeErrors`, `E2EE_ERROR_CODES` and `isE2eeError` are exported). The server
component has its own (`e2eeComponentErrors`: `E2eeConflict`, `E2eeForbidden`, `E2eeBadRequest`,
`E2eeGrantUnavailable`, `E2eeStaleEpoch`), also with fixed messages.

## License

MIT
