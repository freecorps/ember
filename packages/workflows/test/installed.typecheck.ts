// The class takes `components.workflows` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ComponentsApi } from "@freecorps/ember-server";
import { WorkflowManager, workflows } from "../src/index.ts";

const app = defineApp().use(workflows);
declare const components: ComponentsApi<typeof app>;
export const client = () => new WorkflowManager(components.workflows);
