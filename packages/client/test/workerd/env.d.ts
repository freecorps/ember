declare namespace Cloudflare {
  interface Env {
    SHARD: DurableObjectNamespace<import("@freecorps/ember-runtime").Shard>;
    /** Seeds of walk.workerd.test.ts (`EMBER_WALK=1001-1100`), from the environment. */
    EMBER_WALK: string;
  }
}
