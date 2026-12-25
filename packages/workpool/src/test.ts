/**
 * `@freecorps/ember-workpool/test`: the names of `@convex-dev/workpool/test` (0.5.1), for `convexTest` of
 * `@freecorps/ember-testing/convex-test`:
 *
 *   import workpool from "@freecorps/ember-workpool/test";
 *   const t = convexTest(schema, import.meta.glob("../ember/**\/*.ts"));
 *   workpool.register(t);
 *
 * It installs the component of `/convex`. One that ember/ember.config.ts installs is there already, with its config, when
 * that file is among the modules: registering it again changes nothing.
 * Convex's also registers a component inside it, `${name}/batchWorker`: Ember's has none.
 */
import type { ComponentApi } from "@freecorps/ember-server";
import { workpool } from "./component.ts";

const schema = workpool.schema!;
const modules = { "./component.ts": { workpool } };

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
export function register(t: ComponentTest, name = "workpool"): ComponentApi<typeof workpool> {
  return t.registerComponent(name, schema, modules) as ComponentApi<typeof workpool>;
}
export default { register, schema, modules };
