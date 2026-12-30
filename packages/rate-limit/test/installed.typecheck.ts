// The class takes `components.rateLimit` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ComponentsApi } from "@freecorps/ember-server";
import { RateLimiter, rateLimit } from "../src/index.ts";

const app = defineApp().use(rateLimit);
declare const components: ComponentsApi<typeof app>;
export const client = () => new RateLimiter(components.rateLimit, {});
