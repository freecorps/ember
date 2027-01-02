declare namespace Cloudflare {
  interface Env {
    SHARD: DurableObjectNamespace<import("../src/shard.ts").Shard>;
    SYSTEM: DurableObjectNamespace<import("../src/system.ts").System>;
    OUTBOX: DurableObjectNamespace<import("./worker.ts").OutboxBoxInstance>;
    REPLICA_BOX: DurableObjectNamespace<import("./worker.ts").ReplicaBoxInstance>;
    RESTART_BOX: DurableObjectNamespace<import("./worker.ts").RestartRangeBox>;
    RANGE_BOX: DurableObjectNamespace<import("./worker.ts").RangeBox>;
    NO_SYNC_BOX: DurableObjectNamespace<import("./worker.ts").NoSyncBoxInstance>;
    SYNC_AUTH: DurableObjectNamespace<import("./worker.ts").SyncAuthBoxInstance>;
    N1_LEFTOVER: DurableObjectNamespace<import("./worker.ts").N1LeftoverBoxInstance>;
    RUN_LONG: string;
    EMBER_ADMIN_TOKEN: string;
    EMBER_FILES: R2Bucket;
    EMBER_REPLICAS: R2Bucket;
    EMBER_Q_HOOKS_EVENTS: Queue;
    EMBER_REGISTRY: D1Database;
  }
}
