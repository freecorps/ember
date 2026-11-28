# @freecorps/ember-e2ee

End-to-end encryption and zero-access sealing for [Ember](https://github.com/freecorps/ember). This release is the
cryptographic core: AES-256-GCM envelopes bound to their document by a canonical AAD, HPKE key wrapping (classic
X25519 and post-quantum hybrid **X-Wing** = X25519 + ML-KEM-768), hybrid **Ed25519 + ML-DSA-65** signatures, scrypt
and blind indexes. Pure JS (`@noble/*`) + WebCrypto: the same code runs in Cloudflare Workers, browsers, Node and
React Native / Expo Go. The schema integration (`.e2ee()`), the `e2eeComponent`, key custody and the client plugin
come in later releases (design: [`docs/design/e2ee.md`](../../docs/design/e2ee.md)).

```sh
npm install @freecorps/ember-e2ee
```

## Entry points

| Import | What | Cost |
|---|---|---|
| `@freecorps/ember-e2ee/envelope` | `E2eeEnvelope` type, `e2eeEnvelopeValidator` (`v.*`), `isE2eeEnvelope`, `PlainOrEncrypted<T>`. **No cryptography.** | ~6 KiB gzip (the `v.*` validator) |
| `@freecorps/ember-e2ee/seal` | `sealToPublicKey`: zero-access sealing to a scope's public key. Never handles a private key. | ~33 KiB gzip |
| `@freecorps/ember-e2ee/crypto` | The primitives (below). | ~43 KiB gzip (all of it) |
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

const fields = await openEnvelope({ doc, envelope: _e2ee, key: { wkm: "scope-aes-gcm", scopeKey } });
// or a resolver: key: ({ scope, epoch, wkm }) => keyring.get(scope, epoch)
```

Zero-access (the server encrypts what it received in clear, then can no longer read it):

```ts
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";

const _e2ee = await sealToPublicKey({ doc, scope, epoch, wkm: "hpke-x25519-mlkem768", publicKey, fields });
```

## Format (v1)

- Payload: a fresh 256-bit DEK per seal, a random 96-bit IV, AES-256-GCM over the canonical JSON (Ember tagged JSON,
  sorted keys) of the covered fields.
- AAD: `"ember-e2ee:v1" 0x00 shard 0x00 table 0x00 docId 0x00 scope 0x00 epoch 0x00 wkm 0x00 files`. Components are
  well-formed UTF-8 without U+0000, `epoch` is canonical decimal, `files` is strictly ascending by UTF-8 bytes and
  joined by `,` (which FileIds may not contain). Absent `files` and `[]` are the same AAD.
- `wk` (the wrapped DEK) is authenticated under its own label, `"ember-e2ee:v1:wk"`, with the same components:
  - `scope-aes-gcm`: `salt(32) || AES-256-GCM(HKDF(scopeKey, salt, "ember-e2ee:v1:wk:scope-aes-gcm") → key‖iv, DEK)`, 80 bytes;
  - `hpke-x25519`: HPKE base mode, DHKEM(X25519) + HKDF-SHA256 + AES-256-GCM, `enc(32) || ct(48)`, 80 bytes;
  - `hpke-x25519-mlkem768`: HPKE base mode with the X-Wing KEM (0x647a), `enc(1120) || ct(48)`, 1168 bytes.

Moving `_e2ee` (or just `wk`) to another document, or changing shard, table, docId, scope, epoch, wkm or files,
fails authentication. `gid` and `fv` are routing hints and are not authenticated.

## Primitives (`/crypto`)

- `aesGcmSeal` / `aesGcmOpen` (random IV), `aesGcmEncrypt` / `aesGcmDecrypt` (explicit IV, for counters);
- `hpkeSeal` / `hpkeOpen`, `setupBaseS` / `setupBaseR` (RFC 9180 base mode), `HPKE_CLASSIC`, `HPKE_PQ_HYBRID`;
- `mlKem768*`, `mlDsa65*`, `xwing*` (`@noble/post-quantum`);
- `sign` / `verify` / `assertSignature` with `"classic"` (Ed25519) or `"pq-hybrid"` (Ed25519 + ML-DSA-65: **both**
  must verify), domain-separated by a context string; raw `ed25519Sign` / `ed25519Verify` (strict RFC 8032);
- `newScryptParams` / `deriveScryptKey` (default N=2^17, r=8, p=1), `encodeScryptParams` / `decodeScryptParams`;
- `blindIndex(scopeKey, table, field, value, "exact" | "lowercase" | "email")`;
- `hkdf`, `hmacSha256`, `constantTimeEqual`, `zeroize`, `encodeAad`.

Randomness is always `crypto.getRandomValues`; without it every operation fails with `E2eeCryptoUnavailable`. On
React Native install a polyfill (`react-native-get-random-values` or Expo's); AES-GCM then falls back to
`@noble/ciphers` (or set your own with `setCryptoProvider`).

## Errors

All errors are `defineErrors` application errors (`E2eeInvalidInput`, `E2eeInvalidAad`, `E2eeInvalidEnvelope`,
`E2eeDecryptFailed`, `E2eeUnsupported`, `E2eeKeyMissing`, `E2eeSignatureInvalid`, `E2eeCryptoUnavailable`,
`E2eeCryptoFailed`) with fixed messages and label-only data: they never carry plaintext, keys, passphrases or link
tokens, and lower-level errors (WebCrypto, noble) are replaced, never attached as `cause`.

## License

MIT
