# A TanStack Start app of Convex + Better Auth

`src/` is the client of `examples/tanstack` in [`convex/better-auth`](https://github.com/convex/better-auth)
at `e6bbde4ee1498c298799976919d9efbf1a09e723` (version 0.13.1; Convex, Inc., Apache License 2.0, [LICENSE](LICENSE)), before any codemod: it imports from `convex` and
`@convex-dev/*`.

- As they are there: `src/router.tsx`, `src/lib/`, `src/routes/_authed.tsx`, `src/routes/sign-in.tsx`,
  `src/routes/api/`, `src/components/{DefaultCatchBoundary,NotFound,UserProfile}.tsx`.
- Changed: `src/routes/__root.tsx`, `src/routes/_authed/index.tsx` and `src/components/TodoList.tsx`, without the
  styles, icons, toasts, devtools and the form library; their queries, optimistic updates and session code are the
  example's. `src/components/SignIn.tsx` and `src/components/ui/` are new and small: a form with an email and a password.
- `ember/` is ours: the backend that the client's `api` names, for Ember.

`../convex.test.ts` runs `ember migrate convex-client` on a copy of it, builds it, and uses it in Chromium.
