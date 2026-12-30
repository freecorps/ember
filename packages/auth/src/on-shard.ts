/**
 * `onShard(env, shard)`: the app's queries and mutations from a callback of `ember/auth.config.ts` (#1046), like a `sendResetPassword`
 * that queues its email in `global:main`:
 *
 *   export default defineAuth((env) => ({
 *     emailAndPassword: {
 *       enabled: true,
 *       sendResetPassword: async ({ user, url, token }) => {
 *         await onShard(env, "global:main").runMutation(internal.mails.queueReset, { to: user.email, url }, { key: token });
 *       },
 *     },
 *   }));
 *
 * This package does not depend on the runtime, which publishes how a call is made (its outside.ts); a `convexTest` has its own, in the
 * `env` that it gives the config, so that two tests never meet.
 */
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "@freecorps/ember-server";
import type { AuthEnv } from "./define.ts";

type Query = FunctionReference<"query", "public" | "internal">;
type Mutation = FunctionReference<"mutation", "public" | "internal">;

/** The app's functions on one shard. Each call is a transaction of its own, with no identity; it rejects with what the function threw. */
export interface AppShard {
  /** `<kind>:<key>` */
  readonly shard: string;
  runQuery<F extends Query>(fn: F, args: FunctionArgs<F>): Promise<FunctionReturnType<F>>;
  /**
   * `key`: what the call is about, in 1 to 512 characters, like the token of a reset link. Better Auth may run a callback again, and a
   * call whose answer was lost may have run: with the same key the mutation runs once, and the later calls get its first answer. The shard
   * remembers a key for 7 days at least. A call that threw did nothing, and runs again.
   */
  runMutation<F extends Mutation>(fn: F, args: FunctionArgs<F>, options?: { key?: string }): Promise<FunctionReturnType<F>>;
}

const OUTSIDE = Symbol.for("ember.outsideCall");
type Call = (c: { env: AuthEnv; shard: string; kind: "query" | "mutation"; ref: unknown; args: unknown; key?: string }) => Promise<unknown>;

/** `env`: what `defineAuth((env) => …)` is given. `shard`: a full name, `global:main` or `` `org:${id}` ``. */
export function onShard(env: AuthEnv, shard: string): AppShard {
  const call = async (kind: "query" | "mutation", ref: unknown, args: unknown, key?: string): Promise<unknown> => {
    const made = ((env as Record<symbol, unknown>)[OUTSIDE] ?? (globalThis as unknown as Record<symbol, unknown>)[OUTSIDE]) as Call | undefined;
    if (!made) throw new Error("onShard: the app's functions cannot be reached here: call it in a callback of ember/auth.config.ts, which Better Auth runs in the Worker, with a @freecorps/ember-runtime of the same version");
    return made({ env, shard, kind, ref, args, ...(key !== undefined ? { key } : {}) });
  };
  return {
    shard,
    runQuery: ((ref: unknown, args: unknown) => call("query", ref, args)) as AppShard["runQuery"],
    runMutation: ((ref: unknown, args: unknown, o?: { key?: string }) => call("mutation", ref, args, o?.key)) as AppShard["runMutation"],
  };
}
