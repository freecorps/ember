// The class takes `components.agent` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ComponentsApi } from "@freecorps/ember-server";
import { Agent, type AgentOptions, agent } from "../src/index.ts";

const app = defineApp().use(agent);
declare const components: ComponentsApi<typeof app>;
declare const options: AgentOptions;
export const client = () => new Agent(components.agent, options);
