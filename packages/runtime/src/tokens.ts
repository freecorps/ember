// `ctx.tokens` in the runtime (docs/design/routing.md §2, #248): the secrets, from the env. The format and the checks are
// in the server package's tokens.ts.

import { EmberError, MAX_TOKEN_GENERATION, tokenKeys, type TokenKeys } from "@freecorps/ember-server";
import { secretGenerations } from "./files.ts";
import { isLocalDev } from "./local-dev.ts";

/** Only under `ember dev`. Anywhere else no secret means no tokens: with a known one, anybody could mint. */
const DEV_TOKEN_SECRET = "ember-local-development-only-token-secret";

/** By env: the same for a Worker's or an object's whole life. */
const known = new WeakMap<object, TokenKeys>();

/**
 * The keys of this env: `EMBER_TOKEN_SECRET`, and its rotations `EMBER_TOKEN_SECRET_R<n>` (`ember keys rotate --tokens`).
 * Throws `TokenSecretMissing` for a name that is no generation's (`_R0`, `_R01`, one that does not fit in a token):
 * leaving it out, or letting it take another's place, would sign with a key that nobody chose.
 */
export function tokenKeysOf(env: Record<string, unknown>): TokenKeys {
  let keys = known.get(env);
  if (!keys) {
    for (const [name, value] of Object.entries(env)) {
      const n = /^EMBER_TOKEN_SECRET_R(\d+)$/.exec(name)?.[1];
      if (n === undefined || typeof value !== "string" || !value || (/^[1-9]/.test(n) && Number(n) <= MAX_TOKEN_GENERATION)) continue;
      throw new EmberError("TokenSecretMissing", `ctx.tokens: ${name} is no generation of EMBER_TOKEN_SECRET: the first is EMBER_TOKEN_SECRET, and the next ones are _R1 to _R${MAX_TOKEN_GENERATION}, with no zero in front. Rename or delete it`);
    }
    const set = secretGenerations(env, "EMBER_TOKEN_SECRET");
    known.set(env, (keys = tokenKeys(set.length || !isLocalDev(env) ? set : [[0, DEV_TOKEN_SECRET]])));
  }
  return keys;
}
