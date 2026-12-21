// An action module reading env at module scope and in its actions, as a Convex app does with
// `import { env } from "./_generated/server"`.
import { action, env } from "./_generated/server";

// Module scope: evaluated once per isolate, with the isolate's env.
const keyMode = env.STRIPE_KEY.startsWith("sk_test_") ? "test" : "live";

export const status = action({
  handler: async () => ({ keyMode, keyLength: env.STRIPE_KEY.length, app: env.APP_NAME }),
});

/** Reads a declared var that is not set: EnvMissing. */
export const missing = action({
  handler: async (): Promise<string> => env.MISSING_KEY,
});
