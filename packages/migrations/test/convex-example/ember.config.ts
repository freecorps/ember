import { defineApp } from "@freecorps/ember-server";
import { migrations } from "../../src/convex.ts";
// The example's convex.config.ts, without its second component (the same install, one level down).
export default defineApp().use(migrations);
