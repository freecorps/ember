// The class takes `components.migrations` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ComponentsApi } from "@freecorps/ember-server";
import { Migrations, migrations } from "../src/index.ts";

const app = defineApp().use(migrations);
declare const components: ComponentsApi<typeof app>;
export const client = () => new Migrations(components.migrations);
