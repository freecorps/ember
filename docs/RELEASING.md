# Releasing to npm

All publishable packages (`packages/*`, not `private`) share one version and are published together under the
`@freecorps` scope: values, server, runtime, client, react, react-query, react-native, push, expo-push, auth, cli (and the components:
rate-limit, workflows, migrations, workpool, email, agent, presence, flags, webhooks, expo-updates, sentry) and dashboard-sdk.
The analytics and audit components (`@freecorps/ember-analytics`, `@freecorps/ember-audit`) are published the same way, and so is `@freecorps/ember-xlsx`.
So is `@freecorps/ember-e2ee` (entry points `.`, `/envelope`, `/seal`, `/crypto`, `/sigchain`, `/keys`, `/grants`, `/component`, `/auth`, `/kt`, `/kt/witness`, `/kt/core`, `/custody`, `/custody/worker`, `/pairing`, `/backup`, `/rn`, `/files`, `/client`, `/multitab`, `/react`, `/migrations`, `/blind-index`, `/offline`, `/search`, `/search/worker`; `bench/` and the tests stay out of the tarball: `files` is `dist` only). Its peers `@freecorps/ember-client`, `@freecorps/ember-react` and `react` are optional (only the client entries need them), `@freecorps/ember-email` and `@freecorps/ember-agent` take it as an optional peer (only their `/e2ee` entries import it), and `@freecorps/ember-presence/e2ee` and `@freecorps/ember-push/sender` do not import it at all (they take keys, not the package): an app without E2EE installs none of it.
`@freecorps/ember-convex-compat` (#241; entry points `/react`, `/react-query`, `/browser`, `/server`, `/values`, `/better-auth/react`, `/better-auth/react-start`, `/better-auth/client/plugins`, no root one) takes `@freecorps/ember-react-query` and `@tanstack/react-query` as optional peers, which only its `/react-query` imports, and `@freecorps/ember-auth`, which only `/better-auth/*` do.
`@freecorps/ember-values` has `/token-end` (#819: when a token ends on a device whose clock may be wrong), for the client, `/react` of `@freecorps/ember-auth` and React Native, and `/retry-after` (#289: how long a 429 asks to wait) for the first two; internal: no user imports them.
`@freecorps/ember-workpool`, `@freecorps/ember-rate-limit` and `@freecorps/ember-migrations` have a second entry point, `/convex` (#239).
Those three and `@freecorps/ember-agent` have `/test` (#242), which registers the component with `convexTest`; it imports neither `@freecorps/ember-testing` nor, in the agent's, `ai`.
`@freecorps/ember-auth/test` (#242) is the same for Better Auth. It runs in Node only, and imports its optional peer `@freecorps/ember-runtime`, by the entry `/auth-replicas` that is there for it alone (internal: no user imports it).
`@freecorps/ember-agent` has an entry point `/convex` (#239), which imports its optional peer `ai` (types and code): its users install `ai` themselves, also those that only read threads, and the other entries never import it. Its hooks are in `/convex/react`, which takes from `ai` only types. `verify:pack` installs it at the version this repository tests with.
`apps/*`, `examples/*` and `bench/*` (the megatenant harness, the simulation) are private and never published (the CLI ships a prebuilt copy of the dashboard).

## How the packages are built

- `bun run build` writes `packages/*/dist` (ESM JS + `.d.ts`). Libraries use plain `tsc -p tsconfig.build.json`
  (`rewriteRelativeImportExtensions`). The CLI JS is one esbuild bundle (`packages/cli/scripts/bundle.ts`; it inlines the private `apps/dashboard`
  modules), with `.d.ts` from tsc, plus `dist/dashboard/{app.js,app.css,worker.js}`.
- `exports` point to `dist/` with `types` conditions. Inside the repo, the extra `@freecorps/ember-source`
  condition maps each entry to `src/*.ts`. tsconfig `customConditions`, Vitest (`vitest.shared.mjs`), Metro, and
  the CLI (when it runs from `src/`) all enable it, so tests, typecheck and `ember dev` never need a build.
  We chose a custom condition over `publishConfig.exports` because npm ignores `publishConfig.exports` (only pnpm
  applies it), and because one `exports` map serves every tool.
- `bin/ember.js` imports `dist/index.js` when `src/` is absent (the published package), so the CLI runs on plain
  Node >= 22 with no flags.

## Staging (what actually gets published)

`bun scripts/release.ts stage` copies each package to `.release/<dir>/` and rewrites its `package.json`:

- `workspace:*` is pinned to the exact shared version (`workspace:^`/`~` become `^x.y.z`/`~x.y.z`);
- the `@freecorps/ember-source` condition is removed (it points at `src/`, which is not shipped);
- `scripts` and `devDependencies` are removed. Root `LICENSE` and a short README are added.

npm (not `bun publish`) does the publishing, because the workflow needs `npm publish --provenance` and npm
trusted publishing. npm itself would publish `workspace:*` unchanged, which is why we stage first.

## Checks before a release

```sh
bun run check
bun run build
bun run verify:pack            # bun scripts/verify-pack.ts [--node /path/to/node22] [--keep]
bun scripts/release.ts publish --dry-run --no-build
```

`verify:pack` packs every package and installs the tarballs into a temp project outside the repo. It then runs
`ember --help`, `npx @freecorps/ember-cli --help`, `ember init`, `ember codegen`, `tsc --noEmit` on the sample app,
and consumer type checks (bundler and NodeNext). It also imports the packages on Node, builds the dashboard from
the prebuilt copy, and does an `ember dev` mutation + query round-trip. It deletes the temp dirs afterwards.

## Operator notes

Every pull request that changes what an operator sees or must do (a deploy step, a refusal, a release-noted behavior;
each slice of the bucketed shard catalog, #218, `docs/design/catalog.md` §13, K17) carries an **"Operator notes"**
section in its description, "None" included. The release PR aggregates the notes of every PR it ships under
**"Breaking / operator notes"**, and that section of the merged release PR *is* the release's notes: the GitHub Release
shows it as it stands there, under what the PR says before it (see "The page on GitHub"). So write both for who upgrades,
and give the PR the title `chore(release): vX.Y.Z`, by which it is found.

## Publishing (GitHub Actions, recommended)

1. Collect the "Operator notes" of the PRs since the last release into the release PR's "Breaking / operator notes"
   section (see above).
2. Bump the version in every `packages/*/package.json` (they must all match) and `SDK` in `packages/client/src/rum.ts`,
   the version that clients report (`packages/client/test/rum.test.ts` fails when it is another), commit, and merge.
3. `git tag v0.1.0 && git push origin v0.1.0`.
4. `.github/workflows/release.yml` runs the whole of `ci.yml` (types, every test suite, `verify-pack` on Node 24)
   and `verify-pack` on Node 22, then `build` and
   `bun scripts/release.ts publish --provenance --expect-version v0.1.0`. The job fails if the tag does not match
   the package versions. Versions already on npm are skipped, so a partially failed release can be re-run. A package that fails to publish does not stop the others: everything that does not depend on it still goes out, and the job fails at the end naming what is left. The usual cause is a new package: trusted publishing is set up per package that already exists, so publish an empty `0.0.0` before the release (see below), or have `NPM_TOKEN` set.
5. Once every package is published, the job `github-release` makes the version's page on GitHub.

You can also start the workflow by hand (Actions → release → Run workflow). It is a dry run by default. Pick a
`dist_tag` (for example `next`) for prereleases.

### The page on GitHub

`scripts/github-release.ts` makes it (`.github/workflows/github-release.yml`), after the last package is published and npm
shows them all, which may take some minutes. It has the release PR's introduction and operator notes, then every pull
request since the version before, by the type in its title (`feat`, `fix`, `perf`, and the rest folded), each with its
author, who is thanked at the end. A prerelease (`v1.0.0-next.1`) is marked as one, and only the newest stable version is
"Latest".

- To see the page before the tag is pushed: `git tag vX.Y.Z` on the merge commit, then
  `bun scripts/github-release.ts vX.Y.Z --dry-run`.
- A page that exists is never written over, so it can be edited by hand. To make it again, delete the Release (not the tag)
  and run Actions → github-release with the tag. That also makes the page of a version that has none.
- If the job fails, the packages are on npm all the same: run the failed job again.

### npm authentication: pick one

1. **`NPM_TOKEN` secret** (needed for the first publish): create an npm *granular access token* with read and
   write on the `@freecorps` scope (and "bypass 2FA" if the org enforces 2FA for writes). Store it as the
   `NPM_TOKEN` repository secret. `actions/setup-node` writes an `.npmrc` that reads it from `NODE_AUTH_TOKEN`.
2. **Trusted Publishing (OIDC)**, once the packages exist on npm: on npmjs.com, open each package → Settings →
   Trusted publisher → GitHub Actions. Set organization `freecorps`, repository `ember`, workflow `release.yml`.
   npm >= 11.5.1 (bundled with Node 24) then publishes with the job's OIDC token (`id-token: write`), and you can
   delete `NPM_TOKEN`. Restricting the publish to a GitHub environment is optional hardening (add `environment:`
   to the job and the same name in npm). From a terminal, `npm trust list|github|revoke <package>` does the same
   (npm 11.19 has it; each call asks for 2FA in the browser, which can be skipped for 5 minutes). It needs a terminal:
   without one, npm stops with `EOTP` instead of waiting.

   **A trusted publisher that looks right but is refused.** In v0.11.0 the 9 packages first published for v0.10.0
   with `NPM_TOKEN` failed with `ENEEDAUTH` (`need auth ... npm adduser`). Their trusted publisher matched the
   working packages' exactly, but it had never been used, and re-running the failed job failed the same way. Removing
   and recreating it fixed them:
   `npm trust revoke <package> --id <id>`, then
   `npm trust github <package> --file release.yml --repo freecorps/ember --allow-publish --allow-stage-publish -y`.
   After a package's first token publish, set up its trusted publisher and let the next release confirm it, or
   recreate it before that release.

   **A new package before its first release.** Its first publish needs a token, and trusted publishing needs a package
   that exists. So publish it by hand as an empty `0.0.0` (a `package.json` with its name, version and repository, and a
   short README) with the token, and then set up its trusted publisher as above: the next release publishes it as every
   other package. Done on 2026-12-27 for `@freecorps/ember-xlsx` and `@freecorps/ember-convex-compat`. A token that
   bypasses 2FA cannot set a trusted publisher (`403`): sign in with `npm login` for that step. npm shows a new package
   only after some minutes, so a `404` right after the publish is not a failure.

Both options publish with provenance.

## After a release

Record the tables of the official components as the release has them, and commit the file:

```sh
git worktree add ../ember-released v0.1.0 && (cd ../ember-released && bun install)
bun --conditions=@freecorps/ember-source packages/cli/scripts/component-schemas.ts "$(cd ../ember-released && pwd)"
```

`packages/cli/test/component-rollback.test.ts` opens a shard that `main` wrote with these tables: an app must be able to go
back to the last release. Its list `ADDED` is empty again after this. A field that `main` adds to a table of the release
fails there until it has a line in that list, which only one that no app comes to write by upgrading alone may have; what
every app writes goes into a table of its own, which an older release leaves as it is.

## Publishing by hand (fallback)

Collect the "Operator notes" first, as in step 1 above. Afterwards, make the page on GitHub with
Actions → github-release.

```sh
npm login                                  # an account with publish rights on @freecorps
bun run build
bun scripts/release.ts publish --no-build  # add --tag next for prereleases; --provenance only works in CI
```
