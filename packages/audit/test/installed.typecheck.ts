// The class takes `components.audit` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ComponentsApi } from "@freecorps/ember-server";
import { Audit, audit } from "../src/index.ts";

const app = defineApp().use(audit);
declare const components: ComponentsApi<typeof app>;
export const client = () => new Audit(components.audit);
