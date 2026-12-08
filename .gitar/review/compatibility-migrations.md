# Backward Compatibility and Migrations

Apply this checklist whenever a PR changes stored schemas, wire protocols, CLI deploy/migrate commands, replication formats, offline storage, or public SDK behavior.

## Existing Production Environments

Ember runs in production today on small internal FreeCorps apps (the email app and Brigade). Short planned downtime during a CLI migration is explicitly acceptable; complex live dual-write/mirror machinery is **not** wanted unless required by the steady-state design.

Check every migration or storage-format change for these non-negotiable guarantees:

1. **No silent data loss or corruption:** existing rows, indexes, bookmarks, and auth records must either stay readable by the new code or be explicitly refused/migrated with clear diagnostics.
2. **PITR safety net first:** CLI migrations of existing environments must take (or require) a PITR bookmark before mutating layout or switching modes.
3. **Resumable and verified:** a migration interrupted mid-way must be safe to re-run or abort cleanly, and completion must verify integrity (counts and `DocSetHash` or equivalent checksum) before opening/switching.
4. **Opt-in / releasable `main`:** incremental PR slices must leave `main` releasable—new storage layouts or protocols remain opt-in or preserve today's default until the explicit cutover slice.

## Wire Protocol, Older Clients, and Offline Cache

- **Older clients (`packages/client/`, `packages/runtime/`):** if a WS message, HTTP route, error code, or auth response changes, verify how an older connected client behaves (graceful rejection, reconnect, or feature-gated negotiation—never silent misparsing or infinite tight reconnect loop).
- **Offline cache (`packages/offline/`):** if query execution, document metadata, or mutation replay changes, check whether persisted local SQLite/IndexedDB/OPFS state from an older version still opens or invalidates cleanly without losing pending offline mutations.
- **Flagged/hidden regressions in deploy preflight:** verify `--prebuilt`, `--dry-run`, `--resume`, and empty/fresh environments all follow the same safety checks rather than silently bypassing them.
