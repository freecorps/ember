# @freecorps/ember-e2ee

End-to-end encryption and zero-access sealing for [Ember](https://github.com/freecorps/ember). This release is the
cryptographic core: AES-256-GCM envelopes bound to their document by a canonical AAD, HPKE key wrapping (classic
X25519 and post-quantum hybrid **X-Wing** = X25519 + ML-KEM-768), hybrid **Ed25519 + ML-DSA-65** signatures, scrypt
and blind indexes. Pure JS (`@noble/*`) + WebCrypto: the same code runs in Cloudflare Workers, browsers, Node and
React Native / Expo Go. The server side of the schema integration (`.e2ee()`, below) is in `@freecorps/ember-server`;
the `e2eeComponent`, key custody and the client plugin come in later releases (design:
[`docs/design/e2ee.md`](../../docs/design/e2ee.md)).

```sh
npm install @freecorps/ember-e2ee
```

## Entry points

| Import | What | Cost |
|---|---|---|
| `@freecorps/ember-e2ee/envelope` | `E2eeEnvelope` type, `e2eeEnvelopeValidator` (`v.*`), `isE2eeEnvelope`, `PlainOrEncrypted<T>`. **No cryptography.** The same objects as `@freecorps/ember-server/e2ee-envelope` (what the engine checks every stored `_e2ee` with). | ~6 KiB gzip (the `v.*` validator) |
| `@freecorps/ember-e2ee/seal` | `sealToPublicKey`: zero-access sealing to a scope's public key. Never handles a private key. | ~34 KiB gzip |
| `@freecorps/ember-e2ee/crypto` | The primitives (below). | ~44 KiB gzip (all of it) |
| `@freecorps/ember-e2ee` | Everything, plus `sealEnvelope` / `openEnvelope` and the errors. | |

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
`E2eeDecryptFailed`, `E2eeUnsupported`, `E2eeKeyMissing`, `E2eeSignatureInvalid`, `E2eeCryptoUnavailable`,
`E2eeCryptoFailed`) with fixed messages and label-only data: they never carry plaintext, keys, passphrases or link
tokens, and lower-level errors (WebCrypto, noble, a key resolver's) are replaced, never attached as `cause`. The
error builders are internal (only `e2eeErrors`, `E2EE_ERROR_CODES` and `isE2eeError` are exported).

## License

MIT
