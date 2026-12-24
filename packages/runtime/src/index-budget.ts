/** What a shard's migration may index itself (`EmberConfig.indexBuildBudget`). */
export const INDEX_BUILD_BUDGET = { rows: 2_000, bytes: 2 * 1024 * 1024 } as const;
/**
 * `_ember_rt_meta`: the schema version whose migration began to build indexes itself. Stored for good before it does, gone
 * with its commit. A boot that finds its own version there was killed in the build, and stages every index instead: were the
 * build what kills it (memory, CPU), the shard would never open.
 */
export const INDEX_BUILD_MARK = "index_build";
