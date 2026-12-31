# `packages/e2ee`: a map of its code

`@freecorps/ember-e2ee`, end-to-end encryption. The design is [design/e2ee.md](../design/e2ee.md), the contracts are the "E2EE" sections of
[contracts.md](../design/contracts.md). Paths are relative to `packages/e2ee`; another package's are written with its name.

## Rules that hold everywhere

- Errors only through `fail()` and the helpers of `src/errors.ts`, which no entry point exports: fixed messages, labels checked against closed lists when they run, and `guard` replaces any foreign error.
- `src/codec.ts` is the one encoding of all that is signed or bound in an AAD.
- **The rules of the chains have one source**, `src/sigchain.ts` (`checkOrgLink`, `checkUserGenesis`, `checkUserLink`). The server runs them too, with the format, the numbering, the roles and the reset quorum. Change a rule there, never in `src/component.ts` or `src/kt/log.ts`. Only the client's verifier authenticates.
- Keys and the keyring carry `(orgId, chainGen, scope, epoch)`.
- `openEnvelope` accepts only `scope-aes-gcm` unless `expect.wkm` opts in: `hpke-*` does not authenticate who wrote.
- `test/node/bundle.test.ts` keeps `/envelope` free of `@noble` and holds a gzip ceiling per entry.

## The tests

The unit tests run in Node and in workerd (`vitest.workerd.config.ts`, no Worker). In Node the signature library answers each public key and signature check once per input, and Node makes the Ed25519 signatures (`test/node/noble-once/`, a Vitest plugin of that config alone; none with `EMBER_TESTS_FULL=1`); in workerd it is the library itself. `vitest.app.config.ts` runs an app on real Shard and Auth objects, with a server that edits its own SQLite (`test/workerd/attacks.test.ts`; the shared org is `test/workerd/world.ts`). `vitest.migrations.config.ts` runs the data migrations (`test/workerd-migrations/`). `vitest.browser.config.ts` runs real Chromium, skipped without one unless `EMBER_REQUIRE_BROWSER=1`, as in CI. Official vectors are in `test/vectors/`, adversarial cases in `test/hardening.test.ts`.

## The core

- `/envelope`: the `E2eeEnvelope` v1 type, its validator and `isE2eeEnvelope`, from server `e2ee-envelope.ts`; no crypto.
- `/seal`: zero-access `sealToPublicKey`; no private key.
- `/crypto` (`src/crypto/`): AES-256-GCM over a `CryptoProvider` (WebCrypto, `@noble/ciphers` for React Native), RFC 9180 HPKE with DHKEM(X25519) and X-Wing, ML-KEM-768 and ML-DSA-65, Ed25519 and the hybrid signature, scrypt, the canonical AAD (`aad.ts`), blind indexes.
- The root: `sealEnvelope` and `openEnvelope` (`src/envelope-crypto.ts`, with the key commitment `kc`).

## Chains, keys and the server's component

- `/sigchain` (`src/sigchain.ts`): links, signing, `verifyUserSigchain` and `verifyOrgSigchain` with the pin, `E2eeSigchainReset` for `chainGen + 1`, `policyChanged`.
- `/keys` (`src/keys.ts`): scope secrets, keyboxes checked against the signed public key, `sealForMembers`, Org Admin Recovery, zeroization of `E2eeKeyring`.
- `/grants` (`src/grants.ts`): signed grants bound to `(item, target, kc, gid)`, `openSharedItem` with its retry on `kc`, `#k=` links with a key-committing password wrap.
- `/component` (`src/component.ts`): `e2eeComponent`, with tables per org shard and the directory (`replicated` in `global:main`, or `sharded` in `e2ee_dir:<userId>`), and the app's helper `E2ee`. `/auth` (`src/auth.ts`): Better Auth's roles from the `auth:member` replica, `e2eeAuthTriggers`. `src/dashboard.ts` is its read-only screen.
- Tests: `test/node/component.test.ts` (`emberTest`), `test/node/review2.test.ts` (server and verifier agree, as a property).

## Custody

- `/custody` (`src/custody/`): the User Master Key and the identity derived from it, checked against the verified chain; vault slots over the key-committing `commit.ts`; the Recovery Key and its kit; the scrypt runner with `/custody/worker`; passkey PRF; the local slot of a browser under a non-extractable `CryptoKey`. The server's side is `src/vault-server.ts`.
- `/pairing` (QR and SAS over `ephemeral`, `pairingChannel()`), `/rn`, and `/backup` (`.ember-backup`; bodies by `addRows(…, { openBody })`).

## The client

- `/client` (`src/client-plugin.ts`): `e2eeClient` gives the `plugin` of `EmberClient({ plugins })`: the codec with `expect` from `_generated/e2ee.js`, the session, a decryption cache keyed by the SHA-256 of the whole envelope and its AAD, `unlockGeneration` (check and cache write in one synchronous section), writes that refuse a downgrade, `e2eeMeta`, provenance with `verifyOrg` as the point of completeness, `share` and `openShared`. `src/legacy-import.ts` is the sorted Merkle set and its proofs of absence.
- `/multitab` (`src/multitab.ts`): unlock and lock in RAM over `BroadcastChannel`, the keyring sealed to the asking tab. `/react`.
- `/blobs` (`src/blobs.ts`, #244): `e2eeBlobs()` for `e2eeClient({ blobs })`, `openBody`. A sealed body without a client is `src/body-core.ts`, which the migrations and the backup use alone. `test/node/blobs.test.ts`, `test/node/blobs-offline.test.ts` (over `test/node/blobs-world.ts`), `test/workerd/blobs.test.ts`.
- `/files` (`src/files.ts`): the `EMBERF2` format (1 MiB chunks bound to `(fid, index, count, last)`), the file's key inside the document as an `E2eeFileRef` whose `id` is a `v.file()`, streaming, range reads, `uploadEncryptedFile`, `makeThumbnail`. `EMBERF1` of the migrations is another format (`sealedFileFormat`). `test/files.test.ts`, `test/workerd/files.test.ts`.
- Tests: `test/client-plugin.test.ts`, `test/client-provenance.test.ts`, `test/multitab.test.ts`, `test/node/react.test.tsx`, `test/browser/e2ee.browser.test.ts`.

## Offline and search

- `/offline` (`src/offline.ts`): no plaintext over `@freecorps/ember-offline`, the search feed, `e2eeRestoredMutations`, `sqlcipherOpen`. **The order of one document's restored calls** (#788, #793): a stored record has its org (`e2eeOrg`) and its place (`e2eeBefore`); `Coordination.calls` is what a parked call waits for; a call that was passed is marked on disk before a later one goes (`passEarlier`); one tab sends all the restored calls of a document; `has` (which of them are still stored) only reads, where `load` seals stale ones again, and ends the ones another tab settled (`ended`). `test/node/offline.test.ts`, `test/node/offline-orgs.test.ts`, `test/node/offline-order.test.ts`.
- `/search` (`src/search/`): `text.ts` (the server's own terms and MATCH, FTS5's tokenizers in JS, one `snippet` and `highlight` for both sides), `fts.ts` (the synchronous `MemoryFts`; a purge leaves nothing behind), `memory-fts-worker.ts`, `indexer.ts`, `hybrid-search.ts`, `opfs-encrypted-vfs.ts` (an encrypted checkpoint, opt-in). `/search/worker`: the app's Worker imports `@sqlite.org/sqlite-wasm` itself. `test/node/search-*.test.ts`, `test/browser/search.browser.test.ts`.
- `/blind-index`: hooked into the plugin's `sealExtras` and `verifyDecoded`; `blindIndexQuery` ties results to the value asked, their table and their scope (`test/blind-index.test.ts`).
- The server's epoch guard: `E2ee.epochGuard` and `epochTriggers(schema, existing)` (`E2eeStaleEpoch`; whole envelopes are compared; a scope that the chain does not publish is refused) (`test/node/epoch-guard.test.ts`). Codegen warns about an `.e2ee()` table without it.

## Data migrations

- `/migrations` (`src/migrations.ts`): `E2eeMigrations`, the app's side of `ember e2ee migrate`. Path A is `encrypt` on the server, zero-access, as workpool steps with a CAS per document (`docHash`) and a `(run, seq)` token. Path B is `runClientMigration` on the operator's machine (`decrypt`, `rekey`, `upgrade-pq`, `reshape-fields`, `reseal-scope`, `encrypt` into `scope-aes-gcm`), with a CAS on the `kc` it read. Bodies go in every direction (`BodyWork`).
- A `legacy_import` is appended and covered by Key Transparency before any write. The client runner acts only on a chain that is pinned or verified, keeps a grant only when it proves the item's old key (`grantProof`), and `done` is a clean full pass.
- What a job replaced is in the component's tables `migration_olds` and `migration_files`, never in new fields of `migration_jobs` (contracts.md "Components", going back a release).
- The component's side is `migrations.*`, `legacy.*`, `grants.rekey` and `keyboxes.forRecipients({ chainGen })` in `src/component.ts`; the deploy's guard is in server `migrate.ts` (`E2EE_RELAXED_BY`, `EMBER_E2EE_ALLOW`).
- Tests: `test/node/migrations*.test.ts` (`-review`, `-recheck` and `-round3` are regressions of reviews, `-pr6` the blind-index keys and the epoch guard, `-bodies` the bodies) and `test/workerd-migrations/`.

## Key Transparency

`src/kt/`: `merkle.ts` (RFC 6962 and 9162), `smt.ts` (the 256-bit map), `sth.ts` (signed heads, IdP assertions, cosignatures, the policy's `revision`), `core.ts` (the log engine, and the one admission rule both sides share, `ktAssertionRefusal`: what the witness would refuse, the server refuses first), `log.ts` (its tables and `kt.*` in `e2eeComponent`, opt-in by `config.kt`), `witness.ts` (the reference witness, `quorumWitness`), `gossip.ts`, `verify.ts` (`verifyUserWithKt`, `verifyOrgWithKt`), `monitor.ts` (`waitForKtCoverage`, `monitorOwnLink`). Entries `/kt`, `/kt/witness`, `/kt/core`. `test/kt-*.test.ts`, `test/node/kt-*.test.ts`, `test/workerd/kt.test.ts` (a witness with its own SQLite).

## Beside this package

- The integrations are entry points of each component: `/e2ee` of email, agent and presence, push's `/sender`, and `src/e2ee.ts` of audit and webhooks (audit's scrub of its archives: `src/marks.ts`, contracts.md "Scrub marks"), `src/scrub.ts` of sentry.
- `examples/e2ee` is the whole system in one app.
- `bench/crypto.ts` (Node and Bun) and `bench/kt.ts` (under the heavy lock); end to end on Miniflare `docs/spikes/local-bench/e2ee.ts`, results in `docs/spikes/local-bench/E2EE_RESULTS.md`.
