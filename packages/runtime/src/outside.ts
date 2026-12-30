// The app's functions, called from outside of them: `onShard` of `@freecorps/ember-auth`, in a callback of Better Auth (#1046). That package
// does not depend on this one, so the Worker publishes here how a call is made, as the counting hook of singletons.ts. `env` and the shard come
// with each call; what may be called, and how it runs, is `ActionRunner.callFromOutside`.

import type { ActionRunner } from "./actions.ts";
import type { EmberEnv } from "./config.ts";

/** One call. `ref`: the function's reference. The answer is the function's; it rejects with what the function threw. */
export interface OutsideCall {
  env: EmberEnv;
  shard: string;
  kind: "query" | "mutation";
  ref: unknown;
  args: unknown;
  key?: string;
}

const OUTSIDE = Symbol.for("ember.outsideCall");
/** The runner of this isolate's Worker: the last one created, as its config (`setEmberConfig`). */
let runner: ((env: EmberEnv) => ActionRunner) | undefined;
const call = (c: OutsideCall): Promise<unknown> => runner!(c.env).callFromOutside(c.shard, c.kind, c.ref, c.args, c.key);

export function installOutsideCalls(of: (env: EmberEnv) => ActionRunner): void {
  runner = of;
  if (Object.getOwnPropertyDescriptor(globalThis, OUTSIDE)) return;
  Object.defineProperty(globalThis, OUTSIDE, { value: call, writable: false, configurable: false, enumerable: false });
}
