/**
 * The Auth class's "my alarm has work" method (#217 c2, review A-2): the uniqueness directory on an Auth shard. The
 * runtime's `authOutbox` wrap reads it through the same registered symbol and, when true, tells the alarm the running
 * alarm's time. Symbol-keyed, so it is not an RPC method. Its own module: `lazy.ts` must not load `worker.ts`.
 */
export const OWN_ALARM: unique symbol = Symbol.for("ember.auth.ownAlarm");

/**
 * Why an Auth shard serves nothing (#217 c6d, `AuthShardsChanged`), or null: the runtime's `authOutbox` wrap refuses its
 * own RPCs and skips its alarm then. The same registered symbol on both sides; not an RPC method.
 */
export const AUTH_STOPPED: unique symbol = Symbol.for("ember.auth.stopped");
