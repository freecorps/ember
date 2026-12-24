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

/**
 * What a call waits for before it serves anybody (#507, `init-fields.ts`): null once nothing is left to wait for, a
 * promise while Better Auth's context starts, one that rejects when a plugin's `init` hid a field that Ember sends to the
 * app (`AuthFieldHidden`) or failed, which leaves unknown what it hid. The runtime's `authOutbox` wrap waits for it too.
 * The same registered symbol on both sides; not an RPC method.
 */
export const AUTH_FIELDS: unique symbol = Symbol.for("ember.auth.fields");

/**
 * The `user` fields the config of now hides (#507): the runtime's `authOutbox` wrap takes them out of every profile row
 * as it is sent, since the row may have been written under a config that showed them. The same registered symbol on both
 * sides; not an RPC method.
 */
export const AUTH_HIDDEN_USER: unique symbol = Symbol.for("ember.auth.hiddenUser");
