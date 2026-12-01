# E2EE

An end-to-end encrypted organization in a real app: the PR 10 example for [`@freecorps/ember-e2ee`](../../packages/e2ee) ([design doc](../../docs/design/e2ee.md)). The server stores signed keychains, keyboxes sealed to public keys, and encrypted envelopes; no key or plaintext of encrypted fields ever reaches the server. Every part of the client that touches a key lives in [`web/src/secure.ts`](web/src/secure.ts), free of DOM or React: the web app, workerd tests, and Chromium browser test all run that exact module.

## What it shows

| Flow | Where | Test |
|---|---|---|
| Org creation & sigchain: `org_init` co-signed by the org root key and creator, member key, scope epoch 1, signed policy, keyboxes; all 4 links and the creator's keybox in one transaction (`e2ee.bootstrapOrg`: all-or-nothing) | `SecureSession.createOrg` / `addMember` / `openOrg`, [`ember/e2ee.ts`](ember/e2ee.ts) | `test/e2ee.test.ts` (1st; "createOrg is atomic") |
| Unlock & custody: Master Key, Recovery Key (24-word kit), passphrase vault (scrypt), verified against the signed chain; `lock()` zeros everything, and a `lock()` mid-`onboard`/`unlock` adopts nothing and zeros any secrets created in flight | `onboard` / `unlock` / `lock` | `test/e2ee.test.ts` (1st; "lock() during an in-flight onboard() or unlock()"), Chromium |
| Encrypted documents (`.e2ee({ mode: "required" })`): the app reads and writes plaintext objects while the plugin seals and opens envelopes | [`ember/docs.ts`](ember/docs.ts), [`ember/schema.ts`](ember/schema.ts) | `test/e2ee.test.ts` (1st, 2nd), Chromium |
| Encrypted R2 files (`EMBERF2`, 1 MiB chunks, File DEK inside the document): full read and range reads | `uploadFile` / `readFile` / `readRange` | `test/e2ee.test.ts` (6th) |
| O(1) sharing: 1 grant row, nothing re-encrypted or re-uploaded; a guest without the org key opens both the document and the file | `share` / `openShared` | `test/e2ee.test.ts` (7th) |
| Zero-access inbound email (`@freecorps/ember-email/e2ee`): the Worker seals the incoming message to the scope's PUBLIC key before storing anything; a mailbox only binds to a domain the org proved it owns (`_ember-mail.<domain>` TXT record), with the scope's CURRENT key from the org chain, and a globally unique mailbox name | [`ember/mail.ts`](ember/mail.ts), [`ember/ember.config.ts`](ember/ember.config.ts), `claimDomain` / `verifyDomain` / `connectMailbox` | `test/e2ee.test.ts` (8th, 9th: mailbox pagination; "a zero-access mailbox needs a domain…") |
| Mixed table (`optional`) and hybrid search: server FTS5 covers plaintext notes, the local index (sqlite-wasm `:memory:` in a Worker) covers all notes, `hybridSearch` merges them | [`ember/notes.ts`](ember/notes.ts), `notesSearch` | `test/e2ee.test.ts` (10th), Chromium |
| Toggling `.e2ee()` on: the signed policy starts encrypting `notes`, and older plaintext notes migrate via `runClientMigration` (`ember e2ee migrate --direction encrypt --key-file`) | [`ember/e2eeMigrate.ts`](ember/e2eeMigrate.ts) | `test/e2ee.test.ts` (10th) |
| Device pairing (QR + SAS over the shard's ephemeral channel): the new device receives the Master Key with nothing written to storage | `startPairing` / `joinPairing` | `test/e2ee.test.ts` (11th) |
| First contact: without a pin, the org chain is only accepted with the root key id (the invite link `createOrg` produces — an anchor the server cannot choose) or the creator (on the page, the Better Auth owner: TOFU); `lock()` also zeros device keys, a `lock()` during `openOrg` installs nothing, and `refreshOrg` only confirms a weaker policy if the user accepted it | `openOrg` / `lock` / `refreshOrg` | `test/e2ee.test.ts` (4th, 5th) |
| Plugin-generated IDs on the real engine: another member deliberately occupies the next slots of a burst and every write still commits (retried under a fresh ID) | the plugin (`@freecorps/ember-e2ee/client`) | `test/e2ee.test.ts` (3rd) |
| Epoch guard and Better Auth triggers | [`ember/triggers.ts`](ember/triggers.ts) | (all) |

The invariants from §2.2 of the design doc are checked directly in the tests: after each flow, tests inspect the Durable Object's raw SQLite and R2 (`runInDurableObject`, `env.EMBER_FILES`), just as someone with direct database access could — zero plaintext of encrypted fields, zero extra rows on the hot path (in the mixed `notes` table, a plaintext note writes 4 rows and an encrypted note writes 3, skipping the FTS text row; neither write touches the E2EE component's tables), and pairing writes zero rows to the shard. In Chromium, after `lock()`, the test inspects all Web Storage and confirms there is no IndexedDB database or OPFS file (and would scan any present): zero plaintext.

## Run

```sh
bun install                       # from the repository root
cd examples/e2ee

bun run dev                       # terminal 1: backend (ember dev) on http://localhost:8787
bun run web                       # terminal 2: web app on http://localhost:5173
```

Create an account, set a passphrase (the Recovery Key is shown once), create an org, and write docs and notes. Notes start in plaintext (the initial signed policy encrypts only `docs`); "Encrypt notes" signs the updated policy so subsequent notes are encrypted, while search still finds all of them. "Lock" wipes keys from memory; unlock again with your passphrase.

## Tests

```sh
bun run test     # codegen, tsc, workerd suite (test/*.test.ts), and Chromium suite (test/browser)
```

- `test/*.test.ts` (workerd, `vitest.config.ts`): the app Worker with real Durable Objects, R2, the Better Auth DO, the email component, and ephemeral channels; each client is an `EmberClient` with the E2EE plugin.
- `test/browser` (`vitest.browser.config.ts`): the same app running on the real local runtime (the exact bundle `ember deploy` uploads, on Miniflare/workerd) driven by headless Chromium (`playwright-core`). Reuses an already installed Playwright browser and skips if none is present; with `EMBER_REQUIRE_BROWSER=1` (as in CI), a missing browser fails the test.

## Limitations of this example

- **No Key Transparency:** the org uses `tofu-alert` with local pins (`--no-kt` in migrations). With KT enabled, `verifyOrgWithKt` and a witness replace `verifyOrg` (see the package README, "Key Transparency").
- **Full hybrid search runs only in Chromium:** workerd does not compile Wasm at runtime, and DO SQLite does not accept the local index's `BEGIN`/`PRAGMA` statements. The workerd test covers the server half (FTS5 only sees plaintext notes).
- **Sharing** uses a grant to a "guest" member (on the chain, without a keybox). Password-protected `#k=` links and cross-org grants are documented in the package README.
- **Zero-access email is not end-to-end encrypted on arrival.** SMTP delivers the message in plaintext to the Worker (the email component's `email()` hook), which seals it to the scope's public key before storing anything. Everything stored on the server (DO, R2) is ciphertext, but the Worker saw the content during that execution: whoever controls the Worker code can read (or divert) future incoming mail. Routing metadata (sender, recipient, timestamp) stays in plaintext.
- **Mailbox domain ownership.** An admin claims a domain (`claimDomain`: the server returns a TXT record `_ember-mail.<domain>` = `ember-mail-verify=<token>`), publishes it in DNS, and calls `verifyDomain`: the server reads the TXT record over DNS-over-HTTPS (`MAIL_DNS_URL`, defaulting to Cloudflare's resolver; mocked in tests by `test/dns.ts`). Only an address on a domain verified for the org can connect a mailbox (`DomainUnverified`), a domain verified by one org cannot be claimed by another (`DomainTaken`), and a mailbox name belonging to another org is rejected BEFORE touching the email component (`MailboxTaken`). The supplied public key must match the CURRENT epoch of scope `org:<id>` as read from the org chain on the server (`org.scopePublicKey`; otherwise `KeyMismatch`): the client takes it from the chain it verified, and the server accepts neither an invented key nor one from another epoch. Limitation: proof reflects whoever controls DNS at verification time; a domain that later changes hands remains verified for the org (revocation is outside this example).
- **Org first contact.** Without a pin (new device, cleared storage, invited member), `openOrg` requires either the root key id (the invite link shown on org creation: `#org=<id>&root=<hex>`) or the creator; when no link is present, the page uses the Better Auth org owner as creator, whose Master Key comes from their user chain, which is also TOFU on first contact (with KT, `verifyOrgWithKt` closes that gap).
- **`createOrg` is atomic.** The 4 initial links (`org_init`, creator member key, epoch 1, policy) are built and VERIFIED on the client, the creator's epoch 1 keybox is sealed against that verified chain, and a single mutation (`e2ee.bootstrapOrg`) writes everything in one transaction on the org shard: all-or-nothing (if the network drops before committing or the tab closes, call `createOrg` again). If it committed and only the response was lost, retrying `createOrg` fails with `E2eeConflict` (the chain already has a head): unlock and open the org with `openOrg(orgId, { creatorUserId })`. The chain is then read back, verified against the creator, and compared with what was built before installing the key in the keyring (a mid-flight `lock()` installs nothing; the org exists and opens after unlocking).
- **ID retries.** The plugin retries under a fresh ID any write from the current session rejected with `DocumentExists` on a plugin-generated ID (up to 3 times, including in the session's offline queue). A mutation restored from storage after a restart does the same when using `e2eeOfflineStorage` + `e2eeRestoredMutations` (`@freecorps/ember-e2ee/offline`): the record marks that the ID was plugin-generated and under which E2EE identity (`e2eeGenId`), and a `DocumentExists { slot: true }` rejection (ANOTHER document occupies that table microsecond; this ID was never written) is re-sealed under a fresh ID, only for that identity and always encrypted. An exact-ID `DocumentExists` (without `slot`: the mutation may have already run) is never retried, nor is an app-provided ID: both pass through to `onRestoredMutationResult` as-is.
