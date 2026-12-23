// `ctx.tokens` in the runtime (docs/design/routing.md §2, #248): the secrets, from the env. The format and the checks are
// in the server package's tokens.ts.

import { tokenKeys, type TokenKeys } from "@freecorps/ember-server";
import { secretGenerations } from "./files.ts";

/** Only with `EMBER_ENV = "local"`. Anywhere else no secret means no tokens: with a known one, anybody could mint. */
const DEV_TOKEN_SECRET = "ember-local-development-only-token-secret";

/** By env: the same for a Worker's or an object's whole life. */
const known = new WeakMap<object, TokenKeys>();

/** The keys of this env: `EMBER_TOKEN_SECRET`, and its rotations `EMBER_TOKEN_SECRET_R<n>` (`ember keys rotate --tokens`). */
export function tokenKeysOf(env: Record<string, unknown>): TokenKeys {
  let keys = known.get(env);
  if (!keys) {
    const set = secretGenerations(env, "EMBER_TOKEN_SECRET");
    known.set(env, (keys = tokenKeys(set.length || env.EMBER_ENV !== "local" ? set : [[0, DEV_TOKEN_SECRET]])));
  }
  return keys;
}
