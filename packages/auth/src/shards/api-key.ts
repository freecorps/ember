/**
 * The api-key plugin on Auth shards (docs/design/auth-sharding.md §2.2, RA17, D-71). `@freecorps/ember-auth/plugins`
 * re-exports `apiKey`: the same plugin, with its arguments recorded. At N = 1 that is all (the keys are Better Auth's,
 * byte for byte). At N > 1 the Auth DO rebuilds it (`options.ts`) with every configuration's key generator, the app's
 * own included, wrapped to append the owner's shard suffix `-e<v>` (`routing.ts` `apiKeySuffix`): the plugin keeps its
 * configurations in a closure and no hook sees the raw key, so recorded arguments are the one way in. An `apiKey`
 * imported from `@better-auth/api-key` carries none and is refused at N > 1.
 */
import { apiKey as betterAuthApiKey } from "@better-auth/api-key";
import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { generateRandomString } from "better-auth/crypto";
import { overlay } from "../overlay.ts";

type ApiKeyArgs = Parameters<typeof betterAuthApiKey>;
type ApiKeyConfig = Exclude<NonNullable<ApiKeyArgs[0]>, readonly unknown[]> & {
  customKeyGenerator?: (o: { length: number; prefix: string | undefined }) => string | Promise<string>;
};

const ARGS = Symbol.for("ember.auth.apiKey.args");

/** `apiKey` of `@better-auth/api-key`, its arguments recorded so Auth shards can tag its keys (D-71). */
export const apiKey: typeof betterAuthApiKey = (...args: ApiKeyArgs) => {
  const plugin = betterAuthApiKey(...args);
  Object.defineProperty(plugin, ARGS, { value: args, enumerable: false });
  return plugin;
};

/** Better Auth's own default key generator (`@better-auth/api-key` `defaultKeyGenerator`), wrapped like an app's. */
const defaultKey = (o: { length: number; prefix: string | undefined }) => `${o.prefix || ""}${generateRandomString(o.length, "a-z", "A-Z")}`;

/**
 * The key's owner (§2.2): `organizationId` in the endpoint's body (an org-owned key), else the body's `userId` (a
 * server-side create), else the session's user. Undefined outside an endpoint.
 */
function keyOwner(): unknown {
  const ctx = tryGetCurrentAuthEndpointContext() as { body?: Record<string, unknown>; context?: { session?: { user?: { id?: unknown } } | null } } | undefined;
  return ctx?.body?.organizationId ?? ctx?.body?.userId ?? ctx?.context?.session?.user?.id;
}

/**
 * At N > 1: `plugin` rebuilt with every configuration's generator appending `suffix(owner)`. Only the endpoints draw
 * keys, so the rest of the app's plugin object is kept. Refused for a plugin not built by Ember's `apiKey`.
 */
export function rebuildApiKey(plugin: BetterAuthPlugin, suffix: (owner: unknown) => string): BetterAuthPlugin {
  const args = (plugin as unknown as Record<symbol, ApiKeyArgs | undefined>)[ARGS];
  if (!args) {
    throw new Error('auth: on Auth shards every API key carries its owner\'s shard (#217): import apiKey from "@freecorps/ember-auth/plugins", not from "@better-auth/api-key"');
  }
  const [configs, options] = args;
  const wrap = (c: ApiKeyConfig | undefined): ApiKeyConfig => {
    const generate = c?.customKeyGenerator ?? defaultKey;
    return overlay<ApiKeyConfig>(c ?? {}, { customKeyGenerator: async (o) => (await generate(o)) + suffix(keyOwner()) });
  };
  const wrapped = (Array.isArray(configs) ? configs.map((c: ApiKeyConfig) => wrap(c)) : wrap(configs as ApiKeyConfig | undefined)) as ApiKeyArgs[0];
  const rebuilt = betterAuthApiKey(wrapped, options);
  return overlay(plugin, { endpoints: rebuilt.endpoints } as Partial<BetterAuthPlugin>);
}
