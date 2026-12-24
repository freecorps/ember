import { defineApp } from "@freecorps/ember-server";
import { rateLimiter } from "../../src/convex.ts";
// The example's convex.config.ts.
export default defineApp().use(rateLimiter);
