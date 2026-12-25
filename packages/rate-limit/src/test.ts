/**
 * `@freecorps/ember-rate-limit/test`: the names of `@convex-dev/rate-limiter/test` (0.5.0), for `convexTest` of
 * `@freecorps/ember-testing/convex-test`:
 *
 *   import rateLimiter from "@freecorps/ember-rate-limit/test";
 *   const t = convexTest(schema, import.meta.glob("../ember/**\/*.ts"));
 *   rateLimiter.register(t);
 *
 * It installs the component of `/convex`. One that ember/ember.config.ts installs is there already, with its config, when
 * that file is among the modules: registering it again changes nothing.
 * Convex's also registers a component inside it, `${name}/batchWorker`: Ember's has none.
 */
import type { ComponentApi } from "@freecorps/ember-server";
import { rateLimiter } from "./convex.ts";

const schema = rateLimiter.schema!;
const modules = { "./component.ts": { rateLimiter } };

/** `convexTest`'s `t`: what `register` needs of it. */
export interface ComponentTest {
  registerComponent(name: string, component: typeof schema, glob: typeof modules): unknown;
}

/**
 * Registers the component with `t`, before its first call.
 *
 * @param name - The name that the app installs it by.
 * @returns References to the component's functions, as `components.<name>`.
 */
export function register(t: ComponentTest, name = "rateLimiter"): ComponentApi<typeof rateLimiter> {
  return t.registerComponent(name, schema, modules) as ComponentApi<typeof rateLimiter>;
}
export default { register, schema, modules };
