Fixture for packages/cli/test/migrate-roots.test.ts (#238): a small synthetic Convex app for the root-cause report of
`ember migrate convex`. Two independent roots (`geocode`, an async function that is not a candidate, and `new
Promise`), a two-level helper chain shared by several handlers, a `Promise.all` over a mapped helper and over an array
literal, a nested callback holding a root, a handler blocked by both roots, a handler that drops before its callback
is scanned (the callback awaits a method declared to return a Promise), and a Convex component import.
