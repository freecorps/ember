import { defineApp } from "@freecorps/ember-server";
import { agent } from "../../src/convex.ts";
// The example's convex.config.ts, with only this component.
export default defineApp().use(agent);
