/**
 * `@freecorps/ember-agent/test`: the names of `@convex-dev/agent/test` (0.7.14), for `convexTest` of
 * `@freecorps/ember-testing/convex-test`:
 *
 *   import agent from "@freecorps/ember-agent/test";
 *   const t = convexTest(schema, import.meta.glob("../ember/**\/*.ts"));
 *   agent.register(t);
 *
 * It installs the component of `/convex`. One that ember/ember.config.ts installs is there already, with its config, when
 * that file is among the modules: registering it again changes nothing.
 */
import type { ComponentApi } from "@freecorps/ember-server";
import { agent } from "./convex/component.ts";

const schema = agent.schema!;
const modules = { "./component.ts": { agent } };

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
export function register(t: ComponentTest, name = "agent"): ComponentApi<typeof agent> {
  return t.registerComponent(name, schema, modules) as ComponentApi<typeof agent>;
}
export default { register, schema, modules };
