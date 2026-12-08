# Ember Risk Levels

Use the highest risk level that applies to the pull request as a whole.

## High risk

Mark the PR High risk if any runtime, storage, security, or compatibility boundary changes in:

- **Storage, schema, and key encoding:** `packages/values/`, `packages/server/src/` (engine, query compiler, schema/DDL, migrations, replica applier, key encoding, E2EE hooks).
- **Distributed state, transactions, and wire protocol:** `packages/runtime/src/` (Shard/Auth/System DOs, transactions, group commit, subscriptions, WS protocol, directory/catalog, cross-shard replication, snapshots, PITR restore, singleton stubs/allowlist).
- **Auth security:** `packages/auth/src/` (JWT mint/verify/refresh, JWKS, sessions, revocation, Better Auth plugins, auth sharding, auth replicas).
- **End-to-end encryption:** `packages/e2ee/src/` and E2EE integration entry points in official components (`packages/*/src/e2ee*`, `packages/push/src/sender*`).
- **Deploy guards and data migrations:** `packages/cli/src/deploy/` (preflight, E2EE guards, partition/queue changes), `packages/cli/src/secure-url.ts` (`checkCredentialUrl`), `packages/cli/src/restore*`, `packages/cli/src/migrations.ts` (cross-shard data migrations), `packages/cli/src/e2ee*`.
- **Weakening enforcement:** any change that relaxes or skips a test assertion, adds an unexplained allowlist entry (`packages/runtime/test/singleton-allowlist.ts`, `scripts/any-allowlist.json`), disables a CI job, or loosens a security/deploy check.

## Medium risk

Mark the PR at least Medium risk for bounded behavior changes outside High-risk areas:

- Client SDKs (`packages/client/`, `packages/react/`, `packages/react-query/`, `packages/react-native/`, `packages/offline/`) that do not alter the wire protocol or E2EE/offline plaintext boundaries.
- Official components (`packages/rate-limit/`, `packages/workflows/`, `packages/migrations/`, `packages/workpool/`, `packages/flags/`, `packages/webhooks/`, `packages/email/`, `packages/agent/`, `packages/sentry/`, `packages/presence/`, `packages/analytics/`, `packages/audit/`, `packages/push/`, `packages/expo-push/`, `packages/expo-updates/`).
- Dashboard Worker/SPA (`apps/dashboard/`), CLI commands outside deploy/restore/migrations (`packages/cli/`), or build/packaging scripts (`scripts/`).
- Any change whose blast radius or backward-compatibility impact is unclear.

## Low risk

Mark the PR Low risk only when runtime and security behavior are unchanged:

- Documentation, design notes, prose corrections, or `.gitar/` configuration edits.
- Comment-only edits inside any file (even a High-risk file), provided no executable code, SQL, schema, or rule logic changed.
- Pure test additions or benchmark scripts that preserve all existing assertions and allowlists.
