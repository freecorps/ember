/** Vite `?raw` imports (test fixtures). */
declare module "*?raw" {
  const text: string;
  export default text;
}

declare namespace Cloudflare {
  interface Env {
    AUTH: DurableObjectNamespace;
    AUTH_SHARDS_OUTBOX: DurableObjectNamespace;
  AUTH_SHARDS_OUTBOX_LAZY: DurableObjectNamespace;
  AUTH_SHARDS_HOOK: DurableObjectNamespace;
  AUTH_SHAPES: DurableObjectNamespace;
    AUTH_SHARDS_COMMANDS: DurableObjectNamespace;
    AUTH_TENANT_ONE: DurableObjectNamespace;
    AUTH_TENANT_FOUR: DurableObjectNamespace;
    AUTH_TENANT_SERIAL: DurableObjectNamespace;
    AUTH_RENAMED_ONE: DurableObjectNamespace;
    AUTH_RENAMED_FOUR: DurableObjectNamespace;
    AUTH_BEFORE_TENANTS: DurableObjectNamespace;
    AUTH_ORG_STRIPE_ONE: DurableObjectNamespace;
    AUTH_ORG_STRIPE_FOUR: DurableObjectNamespace;
    AUTH_ORG_FROZEN_ONE: DurableObjectNamespace;
    AUTH_ORG_FROZEN_FOUR: DurableObjectNamespace;
    AUTH_ORG_GETTER_ONE: DurableObjectNamespace;
    AUTH_ORG_GETTER_FOUR: DurableObjectNamespace;
    AUTH_ORG_INSTANCE_ONE: DurableObjectNamespace;
    AUTH_ORG_INSTANCE_FOUR: DurableObjectNamespace;
    AUTH_INIT_WRITES_ONE: DurableObjectNamespace;
    AUTH_INIT_WRITES_FOUR: DurableObjectNamespace;
    AUTH_SESSIONS_ONE: DurableObjectNamespace;
    AUTH_SESSIONS_TWO: DurableObjectNamespace;
    AUTH_SUBS_ONE: DurableObjectNamespace;
    AUTH_SUBS_FOUR: DurableObjectNamespace;
    AUTH_SUBS_SERIAL: DurableObjectNamespace;
    AUTH_HIDES_SYNC: DurableObjectNamespace;
    AUTH_HIDES_REPLICAS: DurableObjectNamespace;
    AUTH_HIDES_FOUR: DurableObjectNamespace;
    AUTH_HIDES_NEITHER: DurableObjectNamespace;
    AUTH_HIDES_CONFIG: DurableObjectNamespace;
    AUTH_HOUR: DurableObjectNamespace;
    SHARD: DurableObjectNamespace;
    SYSTEM: DurableObjectNamespace;
    EMBER_AUTH_SECRET: string;
    EMBER_AUTH_URL: string;
    STRIPE_WEBHOOK_SECRET: string;
    SCIM_TOKEN: string;
  }
}
