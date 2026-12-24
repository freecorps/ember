import { defineApp } from "@freecorps/ember-server";
import { workpool } from "../../src/convex.ts";
// The example's convex.config.ts: one install per pool name.
export default defineApp().use(workpool, { name: "smallPool" }).use(workpool, { name: "bigPool" }).use(workpool, { name: "serializedPool" });
