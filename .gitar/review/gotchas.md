# Ember Codebase Gotchas (Learned from Past PRs)

Check for these recurring defect patterns that have caused real bugs in previous Ember PRs:

1. **JWKS key-set truncation (#298):** never fetch or cache JWKS/signing keys with a fixed page limit (e.g., 100 rows) without full pagination or ordering guarantees—truncating active keys causes an immediate auth outage.
2. **Poisoned isolate-level promise caches (#324):** when caching a lazy `import()` or async singleton init in module scope (e.g., `packages/auth/src/lazy.ts`), always clear the cached promise in `.catch(...)` so one transient failure does not permanently brick the Worker isolate.
3. **Unchecked credential URLs in CLI (#324):** every CLI fetch sending an admin token or deploy credential (including new preflight checks) must validate the URL with `checkCredentialUrl` first, matching the existing guard paths.
4. **Silent bypass on `--prebuilt` or optional CLI flags (#324):** when adding a deploy preflight check or warning, verify it runs on `--prebuilt`, `--resume`, and default deploy paths alike, and does not silently drop warnings when an optional field is absent.
5. **Admission queue slot leaks / stale grants (#324):** in bounded concurrency queues (`packages/auth/src/refresh/`), never record a turn before acquiring a slot or grant a slot to a waiter that already timed out or aborted.
6. **PATH assumptions in script/model runners (#322):** when a Node/Bun script spawns `vitest` or another workspace binary (e.g., `packages/runtime/test/directory-model/job.ts`), resolve it via the workspace/local binary rather than assuming it is on the caller's global `PATH`.
7. **Stale protocol/API level constants in `docs/design/contracts.md` (#322):** whenever `ADMIN_API_LEVEL` or `ADMIN_FEATURES` increments, check every newly added and adjacent bullet in `contracts.md` for stale level numbers.
8. **Test/model CLI filters exiting 0 when nothing matched (#329):** in standalone model-check or test runner scripts that accept a filter argument (facet, bug name, scenario), fail with non-zero exit code if the filter matches zero cases, and keep the header usage comment aligned with the parser.
9. **Rate-limiter disabled in production (#285):** check that Better Auth or runtime security protections are enabled by default in production configs and not inadvertently turned off by test/dev defaults.
