// The app's env vars, declared once (#245): typed in `ctx.env` and in the module-level `env` of ./_generated/server.
// `publicEnv` lists the ones that are not secret: the only ones queries and mutations may read.
import { defineApp, v } from "@freecorps/ember-server";

export default defineApp({
  env: {
    STRIPE_KEY: v.string(),
    APP_NAME: v.string(),
    // Declared and never set in the tests: reading it throws EnvMissing.
    MISSING_KEY: v.string(),
    // Read by crons.ts: the digest cron exists only when it is "1".
    ENABLE_DIGEST: v.optional(v.union(v.literal("0"), v.literal("1"))),
  },
  publicEnv: ["APP_NAME"],
});
