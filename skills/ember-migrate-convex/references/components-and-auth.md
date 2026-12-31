# Components, auth and the compat package

## Components

| Convex | Ember | How |
|---|---|---|
| `@convex-dev/agent` | `@freecorps/ember-agent/convex` (and `/convex/react`; needs `ai`) | the codemod changes the imports and the install |
| `@convex-dev/workpool` | `@freecorps/ember-workpool/convex` | the same |
| `@convex-dev/rate-limiter` | `@freecorps/ember-rate-limit/convex` | the same |
| `@convex-dev/migrations` | `@freecorps/ember-migrations/convex` | the same |
| `@convex-dev/better-auth` | `@freecorps/ember-auth` | converted in large part, see below |
| `@convex-dev/workflow` | `@freecorps/ember-workflows` | by hand: another API |
| `@convex-dev/aggregate` | `defineTable(...).aggregate(name, { by })` and `ctx.db.aggregate(table, name)` | by hand, and simpler: no component |
| `@convex-dev/auth` | `@freecorps/ember-auth` | by hand: Better Auth |
| any other, and components of the app's own | none | by hand: a helper over tables of the app, or `defineComponent` |

- `convex.config.ts` becomes `ember/ember.config.ts`: `export default defineApp().use(rateLimiter)`.
- **Install the package**: the codemod changes imports, and does not touch `package.json` for them.
- In a query or a mutation the `/convex` classes give values, in an action Promises.
- **What differs** stands in "Coming from Convex" of each package's README, in
  `node_modules/@freecorps/ember-<name>/README.md`. Read it for each one that the app uses. Often it is that a limit, a
  pool or a migration is for **each shard**, not for the whole app.
- The rows of components are not in a data import: limits and pools start empty.

## Auth

`ember/auth.config.ts` is Better Auth (`defineAuth`), not a list of token issuers. What the app has decides:

| The Convex app signs in with | The way |
|---|---|
| `@convex-dev/better-auth` | the codemod writes `ember/auth.config.ts` from the app's options, and `authCompat.ts`. Each option that it could not carry is a `todo("...")`: `ember codegen` warns of it, `ember deploy` refuses. Port it, then remove the `todo` |
| Convex Auth, Clerk, Auth0, WorkOS, another issuer | nothing converts it. **Ask the user**: sign-in moves to Better Auth, and people may have to sign in again |

What else changes, whatever the way:

- `ctx.auth.getUserIdentity()` gives the value in queries and mutations. `subject` is the Better Auth user id. Everything
  else is under `claims`: `identity.claims?.email`, `.name`, `.emailVerified`, `.org`.
- `identity.tokenIdentifier` is not there: it was `` `${issuer}|${subject}` ``. **Rows that hold the old `subject` or
  `tokenIdentifier` as the owner fit nobody after the import** if user ids change. Decide with the user before the import:
  bring the users with their ids, or map the ids in `transform` of `import.config.ts`.
- Users, accounts and sessions are not in a data import. The `Auth` object has the RPC methods `importUsers` and
  `importAuthTables` (types in `node_modules/@freecorps/ember-auth/dist/worker.d.ts`), and there is no command for them.
  They skip a row whose id is there already. For a first import, or one made again after a restore, give
  `existing: "refuse"` (`importAuthTables({ tables, existing: "refuse" })`): then nothing of the call is written if an id
  is there on another row, and the error names the ids. A call made again with the same rows still passes. Without it,
  with integer ids, look at `maybeTaken` in the answer (ids that another person may have by now) and at `dependents` (the
  imported rows that went to them).
- Queries trust the token, which lives for 5 minutes, so a ban or a sign-out shows after that. A mutation or an action
  with `sensitive: true` checks the session at each call.
- A cron, a job and a due handler have no identity, as in Convex.

Setup of sign-in, organizations and the React provider: the skill `ember-auth`.

## The compat package

`@freecorps/ember-convex-compat` has the names of Convex's client packages (`/react`, `/browser`, `/values`, `/server`,
`/react-query`, `/better-auth/*`), so components stay as they are. It is a step on the way, not the end: `npx ember
migrate convex-client --native` moves what is the same to Ember's own packages, and its report says what still holds the
app. "Leaving this package" in its README has the rest, in order. New components take `@freecorps/ember-react` from the
start: both work below one `ConvexProvider`.

Not there, so an import fails to build: `ConvexClient`, `convex/react-clerk`, `convex/react-auth0`, `convex/nextjs`.
A function whose caller has to name a shard (`shard: "org"`) cannot be called through it: use Ember's own hook.
