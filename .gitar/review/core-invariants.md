# Ember Core Architectural Invariants

Check these invariants on every PR that touches code, packaging, scripts, or docs.

## Package and Runtime Boundaries

- **`packages/values` and `packages/server` must stay pure TypeScript** (no Cloudflare Workers APIs, no `node:*` imports in `src/`). They run in workerd, browsers, and React Native. Test files may use `node:sqlite` through `SqlDriver`.
- **Synchronous mutations only (PLAN D6):** inside `packages/server` and `packages/runtime`, mutation handlers execute strictly synchronously inside `transactionSync`. Flag any `async` mutation path, awaited Promise, `fetch`, R2 call, or DO RPC introduced inside a mutation transaction. All I/O belongs in `action` or after commit.
- **No singleton DO on the hot path (PLAN D16):** in `packages/runtime/src/` and `packages/auth/src/`, every stub for `global:main`, `System`, or `Auth` must go through `singletonStub` / `shardStub` (`packages/runtime/src/stubs.ts`) or `authStub` (`packages/auth/src/stub.ts`). Flag any direct `env.SHARD.get(...)`, `env.SYSTEM.get(...)`, or `env.AUTH.get(...)` call, any steady-state hot-path call to a singleton DO, or any new entry in `packages/runtime/test/singleton-allowlist.ts` that does not cite an open tracking issue.
- **No `docs/spikes/*` imports:** production packages, apps, and tests must never import code from `docs/spikes/*`.

## Public API, Typing, and Errors (`docs/design/dx.md`)

- **No `any` leaks on the public surface:** prefer `unknown` over `any`. Function references must be typed (string refs only via `unsafeRef`). Flag any increase in `scripts/any-allowlist.json` (the `lint:any` ratchet only goes down).
- **Application errors:** use `defineErrors` (PascalCase codes, wire shape `{ code, message, data?, kind: "app" }`), not ad-hoc string errors on public runtime/server APIs.

## Packaging (`docs/RELEASING.md`)

- When a PR adds a package or a new subpath entry point in any `packages/*/package.json`, verify that `exports` declares both the published `dist/` target and the `"@freecorps/ember-source": "./src/*.ts"` condition, and that `scripts/ci-changes.mjs` / workspace scripts pick it up cleanly.

## Repository Rules

- **English only:** all code, comments, JSDoc, error messages, docs, PR titles/descriptions, and commit messages must be in English. The only exceptions are `README.pt-BR.md` (kept in sync with `README.md`) and explicit non-English test fixtures (with English surrounding prose).
- **Never weaken gates:** flag any skipped test (`it.skip`, `describe.skip`), loosened assertion, bumped timeout masking a real bug, or relaxed allowlist/ratchet introduced solely to make CI pass.
