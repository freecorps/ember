# Security, Auth, and E2EE Review Rules

Apply this checklist whenever a PR touches `packages/auth/`, `packages/e2ee/`, `packages/cli/src/{deploy/,secure-url.ts,restore*,migrations.ts,e2ee*}`, `packages/runtime/src/admin*`, or any component E2EE entry point (`packages/*/src/e2ee*`, `packages/push/src/sender*`).

## Auth and Credentials (`packages/auth/`, `packages/runtime/`, `packages/cli/`)

- **Fail-closed verification:** every authentication, session, role, revocation, `claimsVersion`, and shard-authorization check (`fromAuth(...)`, `WrongShard`) must fail closed on missing, expired, malformed, unknown-`kid`, or unverifiable state. Flag any fallback that silently skips a check (for example, skipping a preflight check under `--prebuilt` or missing optional fields).
- **Credential transport (`packages/cli/`):** before sending admin tokens, deploy secrets, or bearer credentials to any user-configured or derived URL, verify the URL passes `checkCredentialUrl` (no silent plaintext HTTP leakage).
- **JWKS and key rotation:** never assume a fixed small key count or silently truncate key sets (e.g., past 100 keys). Verify unknown `kid` triggers a bounded refresh and revoked keys/sessions cannot keep passing cached Worker verification past the documented invalidation bound.
- **Worker-side refresh / admission control:** in `packages/auth/src/refresh/`, verify admission slots, queues, and timers cannot leak slots on abort/timeout, grant a slot to a request that already left the queue, or bypass rate limits.
- **Admin API surface:** every new runtime admin endpoint in `packages/runtime/src/admin-api.ts` must enforce auth/role checks, update `ADMIN_FEATURES` / `ADMIN_API_LEVEL` consistently, and match `apps/dashboard/src/worker.ts` (`ROUTES`) and `docs/design/contracts.md`.

## End-to-End Encryption (`packages/e2ee/` and Component Integrations)

- **Zero-plaintext server boundary:** plaintext fields, DEKs, `#k=` link keys, and unredacted `_bi_*` blind-index inputs must never be written to DO SQLite, R2 plaintext objects, logs, Sentry events (`packages/sentry/src/scrub.ts`), outbound webhooks (`packages/webhooks/src/e2ee.ts`), or audit logs (`packages/audit/src/e2ee.ts`).
- **Envelope and AAD binding:** `openEnvelope` must reject `hpke-*` envelopes unless `expect.wkm` explicitly opts in (HPKE does not authenticate the writer). Verify AAD binds table, document/item identity, scope, epoch, and key commitment (`kc`), and that downgrade from encrypted to plaintext is blocked unless explicitly allowed by the migration/deploy guard.
- **Single source of truth for sigchain and KT rules:** sigchain checks (`checkOrgLink`, `checkUserGenesis`, `checkUserLink` in `packages/e2ee/src/sigchain.ts`) and KT admission (`ktAssertionRefusal` in `packages/e2ee/src/kt/core.ts`) must not be forked or weakened in `component.ts` or `kt/log.ts`.
- **Error hygiene:** `packages/e2ee/` errors must go through internal `fail()` / `guard` helpers in `errors.ts` with fixed messages so cryptographic or oracle details never leak. Never export `errors.ts` helpers from a public entry point.
- **Bundle ceiling:** `@freecorps/ember-e2ee/envelope` and `@freecorps/ember-server/e2ee-envelope` must stay free of crypto libraries (`@noble/*`).
