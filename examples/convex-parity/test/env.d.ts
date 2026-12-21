declare namespace Cloudflare {
  interface Env {
    SHARD: DurableObjectNamespace;
    SYSTEM: DurableObjectNamespace;
    STRIPE_KEY: string;
    APP_NAME: string;
    ENABLE_DIGEST: string;
  }
}
