/**
 * The Auth class's "my alarm has work" method (#217 c2, review A-2): the uniqueness directory on an Auth shard. The
 * runtime's `authOutbox` wrap reads it through the same registered symbol and, when true, tells the alarm the running
 * alarm's time. Symbol-keyed, so it is not an RPC method. Its own module: `lazy.ts` must not load `worker.ts`.
 */
export const OWN_ALARM: unique symbol = Symbol.for("ember.auth.ownAlarm");
