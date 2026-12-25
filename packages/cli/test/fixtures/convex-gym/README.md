# A gym

An invented Convex app with a `convex-test` suite, for the tests of `ember migrate convex` and `ember migrate convex-client` (#242).
`../../migrate-tests.test.ts` converts it, checks what changed in the suite (imports, globs, and the install of Better Auth's
component), type-checks the result and runs it on `@freecorps/ember-testing/convex-test`. Nothing here is of a real app.

- `convex/`: the app. Better Auth's component is a folder of its own (`betterAuth/`), with organization tables: an organization is a gym.
- `convex/*.test.ts` and `convex/test.setup.ts`: tests in the functions folder.
- `tests/functions/`: tests beside it. `tests/helpers/` makes the `convexTest` of two of them, wraps it and seeds its rows; one has it by an
  alias that only `vitest.config.ts` has.
