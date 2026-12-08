/**
 * @internal Not an entry point: `package.json` `exports` does not list this module, and `index.ts` does not re-export
 * it, so only this repository's tests can set it. It is the shard catalog layout that every `emberTest` created while
 * it is set runs (docs/design/catalog.md §5, §9.6): `"global"` (the default; today's runtime: only the named shards of
 * a schema with `.e2ee()` tables wait for their registration, and a failed one is final) or `"buckets"` (every named
 * shard but `global:main` waits, and a failed registration holds the mutation). The public surface is
 * `t.directory.failRegistration` alone (catalog §15 row 42).
 */
export const harnessCatalog: { layout: "global" | "buckets" } = { layout: "global" };
