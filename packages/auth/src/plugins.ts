/**
 * Better Auth plugins at the version Ember pins (`~1.7.28`), so `ember/auth.config.ts` can import them without
 * depending on `better-auth` directly:
 *
 *   import { organization, twoFactor } from "@freecorps/ember-auth/plugins";
 *
 * Do not add `jwt()` or `bearer()`: Ember injects them.
 *
 * `apiKey` is `@better-auth/api-key`'s, with its arguments recorded: on Auth shards (#217) its keys carry their
 * owner's shard, which a plugin imported from `@better-auth/api-key` directly cannot (D-71).
 */
export * from "better-auth/plugins";
export { apiKey } from "./shards/api-key.ts";
