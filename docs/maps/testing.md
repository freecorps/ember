# `packages/testing`: a map of its code

`@freecorps/ember-testing`: a typed Node harness over the real engine. Paths are relative to `packages/testing`; another package's are written with its name.

- **`emberTest`** and `expectError` are in `src/index.ts`. `ctx.directory` in `src/directory.ts` (`test/directory.test.ts`), projections (`test/projections.test.ts`), due indexes' turns in `src/due.ts` (`advance`, `finishScheduled`, `t.due`; `test/due.test.ts`), stored files in `src/storage.ts`, the replicas' pull delivery in `src/replicas-layout.ts`.
- **Speed**: a new shard starts from a copy of the first migrated database of its schema, in `src/template.ts` (`templateKey`, 64 MiB per process; Node 22 cannot copy, so it migrates) (`test/template.test.ts`; auth `bench/test-harness.ts` measures it).
- **`/convex-test`** (#242, the names of `convex-test`; what differs is in the package's README): `convexTest` in `src/convex-test.ts`, over `emberTest`.
  - What only it needs of the harness goes through symbols in `src/held-run.ts`, so that `emberTest` keeps production's rules: `t.run` as one transaction across awaits (the engine's `runMutationHeld`), its rules for files, unset vars and messages (`FILE_RULES`, `ENV_OPEN`), and the Better Auth it asks (`AUTH_HOST`, `APPLY_ROWS`).
  - `ctx.db.system` is `src/system-tables.ts`; `t.registerComponent` is `src/register-component.ts`; the exports of a module that `vi.mock` replaced `src/exported.ts`; Better Auth's component, its delivery to the shards and a seeded session's claims `src/test-auth.ts`. Better Auth itself is `/test` of `packages/auth`: [auth.md](auth.md).
  - Each component's `/test` (`register(t, name?)`) is its own `src/test.ts`, with a structural type and no dependency on this package.
  - Tests: `test/convex-test.test.ts`, `convex-run.test.ts`, `convex-forms.test.ts`, `convex-components.test.ts`, `convex-suite.test.ts`, `convex-clock.test.ts`.
- **`/synthetic`** (#233, `src/synthetic*.ts`; pure TypeScript, no Node: it runs in a Worker too): data for any schema and a shape config, deterministic per `(table, tenant, row, field)` stream, ids from `makeIdMicros` (loaded with `insert(t, doc, { id })`), sinks `loaderBatches` and `emberExportZip` (`ember import ember`). `test/synthetic.test.ts`; the golden digest `test/golden.ts` is checked in Node, Bun and workerd (`test/workerd`).
- **Worked examples as tests**: `test/token-patterns.test.ts` and `test/provider-patterns.test.ts` (entry points that name no tenant, #248), `test/counters-cron.test.ts` (a counters cron as a projection, #249).
- `test/file-end` holds the workerd setup of the whole repository (`vitest.workerd-setup.mjs`) to its word.
