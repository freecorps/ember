// `EmberAuth.rotateKeys`' answer and the emergency confirmation (docs/design/auth-refresh.md §4.3, #217 b4). No runtime
// imports: `lazy.ts` loads it without Better Auth.
import type { RotatedShard } from "../shards/keys.ts";
import type { RotatedJwks } from "./keys.ts";

/** `EmberAuth.rotateKeys`' answer (`EmberAuthHook.rotateKeys`): `rotateJwks`' answer, plus `embeddedJwksStale` on an emergency. */
export type RotatedKeys = {
  keys: Array<Record<string, unknown>>;
  wrappedUnder?: number;
  replayed?: true;
  order?: "newest-first";
  emergency?: true;
  deletedKids?: string[];
  grantKid?: string;
  /**
   * An emergency rotation never rewrites the Worker's `EMBER_AUTH_JWKS` (a secret): new isolates trust its keys,
   * deleted ones included, for 15 min each until it is rewritten (`ember keys rotate --jwt --emergency`, or a redeploy).
   */
  embeddedJwksStale?: true;
  /**
   * N Auth shards (#217 c6c, auth-sharding.md §7.3, §15 row 12): each shard's line. `keys` is then every shard's, shard
   * by shard, without a single order (`order` absent: `ember keys rotate` merges by `shards[].kids`); `wrappedUnder` the
   * oldest generation. A shard missing fails the call (`AuthRemoteUnavailable`), never answered.
   */
  shards?: RotatedShard[];
};

/**
 * `EmberAuth.rotateKeys`' options, checked before anything is sent: an emergency takes no rotation id (it is never
 * replayed), so one given with it is refused, never dropped (repeating the call would delete the keys again).
 */
export function checkRotateOptions(o: { rotationId?: string; emergency?: boolean; shards?: boolean }): void {
  if (o.emergency === true && o.rotationId !== undefined) throw new TypeError("rotateKeys: an emergency rotation takes no rotation id");
}

/**
 * `EmberAuth.rotateKeys(env, { emergency: true })` (§4.3): the Auth DO's answer must confirm the emergency. One without
 * `emergency: true` (an older Auth DO, an entry point that dropped the argument) ran a plain rotation at most: a failure,
 * never a success that reads as an emergency.
 */
export function confirmEmergency(r: RotatedJwks): RotatedKeys {
  if (r?.emergency !== true || !Array.isArray(r.deletedKids)) {
    throw new EmergencyUnconfirmed(
      "auth: the emergency rotation was not confirmed: the Auth DO answered without emergency: true (an older @freecorps/ember-auth, or an entry point that dropped the argument), " +
        "so at most a plain rotation ran and the old keys are still published; update @freecorps/ember-auth, redeploy and run `ember keys rotate --jwt --emergency` again",
    );
  }
  return { ...(r as unknown as RotatedKeys), embeddedJwksStale: true };
}

/**
 * The error `confirmEmergency` throws: `code` is what the runtime's `keys/rotate-emergency` endpoint matches (a 502
 * `emergency_unconfirmed`), never its message.
 */
class EmergencyUnconfirmed extends Error {
  readonly code = "emergency_unconfirmed";
  constructor(message: string) {
    super(message);
    this.name = "EmergencyUnconfirmed";
  }
}
