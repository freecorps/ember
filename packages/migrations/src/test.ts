/**
 * `@freecorps/ember-migrations/test`: the names of `@convex-dev/migrations/test` (0.3.9), for `convexTest` of
 * `@freecorps/ember-testing/convex-test`:
 *
 *   import migrations from "@freecorps/ember-migrations/test";
 *   const t = convexTest(schema, import.meta.glob("../ember/**\/*.ts"));
 *   migrations.register(t);
 *
 * It installs the component of `/convex`. One that ember/ember.config.ts installs is there already, with its config, when
 * that file is among the modules: registering it again changes nothing.
 */
import type { ComponentApi } from "@freecorps/ember-server";
import { migrations } from "./convex.ts";

const schema = migrations.schema!;
const modules = { "./component.ts": { migrations } };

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
export function register(t: ComponentTest, name = "migrations"): ComponentApi<typeof migrations> {
  return t.registerComponent(name, schema, modules) as ComponentApi<typeof migrations>;
}
export default { register, schema, modules };
