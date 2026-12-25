# A Convex app with two clients

Invented for the tests of `ember migrate convex-client` (`../../migrate-client-app.test.ts`): a workspace with a backend, a
web client in the shape of a TanStack Start app, and a mobile one in the shape of an Expo app. The clients use each name
that #241 lists. The test type-checks them against the real `convex` 1.52.0, runs `ember migrate convex` and
`ember migrate convex-client`, type-checks them again and runs them against the converted backend, with no edit by hand.
