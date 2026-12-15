declare namespace Cloudflare {
  interface Env {
    SHARD: DurableObjectNamespace<import("@freecorps/ember-runtime").Shard>;
    SYSTEM: DurableObjectNamespace<import("@freecorps/ember-runtime").System>;
    /** budget.wrangler.jsonc only: the exhausted-budget test's `org` shards (budget-worker.ts `OrgShards`). */
    ORG_SHARDS: DurableObjectNamespace<import("./budget-worker.ts").OrgShards>;
    EMBER_FILES: R2Bucket;
  }
}
