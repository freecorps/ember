declare namespace Cloudflare {
  interface Env {
    SHARD: DurableObjectNamespace<import("@freecorps/ember-runtime").Shard>;
    AUTH: DurableObjectNamespace;
    WITNESS: DurableObjectNamespace;
    EMBER_FILES: R2Bucket;
  }
}
