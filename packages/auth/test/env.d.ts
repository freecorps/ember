declare namespace Cloudflare {
  interface Env {
    AUTH: DurableObjectNamespace;
    SQLBOX: DurableObjectNamespace;
    AUTH_LAZY: DurableObjectNamespace;
    AUTH_PW: DurableObjectNamespace;
    AUTH_NOSYNC: DurableObjectNamespace;
    AUTH_RL: DurableObjectNamespace;
    AUTH_RL_LOCAL: DurableObjectNamespace;
    AUTH_RL_NAMED: DurableObjectNamespace;
    AUTH_RL_LAZY: DurableObjectNamespace;
    AUTH_RL_CUSTOM: DurableObjectNamespace;
    AUTH_RL_MEMORY: DurableObjectNamespace;
    AUTH_REFRESH: DurableObjectNamespace;
    AUTH_REFRESH_LAZY: DurableObjectNamespace;
    AUTH_REFRESH_R1: DurableObjectNamespace;
    AUTH_PUBLIC_FLAG: DurableObjectNamespace;
    AUTH_FEED: DurableObjectNamespace;
    AUTH_SHARDS: DurableObjectNamespace;
    AUTH_SHARDS_N1: DurableObjectNamespace;
    AUTH_RERUN: DurableObjectNamespace;
    AUTH_SHARDS_RL: DurableObjectNamespace;
    AUTH_SHARDS_OFF: DurableObjectNamespace;
    AUTH_OPTION: DurableObjectNamespace;
    AUTH_SKEW: DurableObjectNamespace;
    AUTH_PLAIN: DurableObjectNamespace;
    AUTH_CLAIMS: DurableObjectNamespace;
    AUTH_CLAIMS_SHARDS: DurableObjectNamespace;
    EMBER_AUTH_PLACE_KEY: string;
    EMBER_AUTH_SHARDS: string;
    EMBER_AUTH_SECRET: string;
    EMBER_AUTH_URL: string;
    AUTH_TEST_BLOCKED: string;
    EMBER_FEED_COUNT_ROWS: string;
    /** `EMBER_LIVE_TURNSTILE=1`: test/turnstile.test.ts against Cloudflare's live siteverify (#265). */
    EMBER_LIVE_TURNSTILE: string;
    /** `bun run bench:refresh-prune`: fresh objects measured (bench/refresh-prune.ts). */
    PRUNE_BENCH_RUNS?: string;
  }
}
