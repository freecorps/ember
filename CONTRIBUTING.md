# Contributing to Ember

Thank you for contributing to Ember!

## Language

**English is the primary language of this repository.**

- All **issues**, **pull requests** (titles, descriptions, and review discussions), **commit messages**, **documentation** (`docs/`, package and example READMEs), **code comments**, and **error messages** must be written in **English**.
- Localized translations of the top-level README (such as [README.pt-BR.md](README.pt-BR.md)) are welcome as companion files, while `README.md` and all technical documentation remain in English.

## Development setup

Requirements: **Node >= 24** and **Bun**.

Everything runs directly from TypeScript sources via the `@freecorps/ember-source` export condition — no build step is needed for local development, typechecking, or tests.

```sh
bun install
bun run check          # typecheck + lint:any + knip + scripts tests + all package tests
bun run check:changed  # run checks only for changed workspaces
#                        both leave out what already passed here with the same files; --fresh runs it all
```

While you work, run the test files of what you change (`bunx vitest run test/<file>.test.ts` in the package) and `bun run typecheck`. CI runs every suite that a pull request reaches, so a full `bun run check` before each commit is not needed.

Before changing packaging or adding a new package entry point, also run:

```sh
bun run build
bun run verify:pack
```

## Guidelines

- Read [docs/PLAN.md](docs/PLAN.md) and [AGENTS.md](AGENTS.md) for architecture and repo conventions.
- Keep pull requests small and focused, with [Conventional Commits](https://www.conventionalcommits.org/) messages (e.g. `feat(client): ...`, `fix(runtime): ...`, `docs: ...`).
- Keep `packages/values` and `packages/server` free of Cloudflare- or Node-only imports (they run in workerd, browsers, and React Native).
- Do not introduce new explicit `any` types in `packages/*/src` (`bun run lint:any` enforces a strict ratchet).
- Add or update tests alongside code changes. [docs/TESTING.md](docs/TESTING.md) says how: which level, how to wait, and what keeps the suite fast.
