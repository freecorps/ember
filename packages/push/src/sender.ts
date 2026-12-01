/**
 * `@freecorps/ember-push/sender`: E2EE pushes (docs/design/e2ee.md §9.2 `push`, PR 8), run on the SENDER's client.
 *
 * 1. **Sender → device** (`sealForDevices`): the sender's app seals the notification for each of the recipient's
 *    device keys (HPKE P-256, the same envelope `@freecorps/ember-expo-push`'s Notification Service Extension and
 *    Android task open), and sends only the envelopes (`sealedFor`, keyed by the device key id) through the app's
 *    mutation. The server never sees the content: `sendToDevices` puts each device's envelope in its payload and the
 *    install's fallback text in clear; a device without an envelope (no key, an Expo token, a key the sender did not
 *    have) gets the fallback only.
 * 2. **Blind wake-up** (`wakeUpMessage`): no content at all, only `{ ember: { wake: 1, scope } }` as a background push;
 *    the app wakes, fetches the new data from its shard and decrypts it with its own keys. Nothing to seal, nothing
 *    readable by APNs, FCM or the server; iOS limits background pushes (2–3 per hour), so it suits a "sync now".
 *
 * Key swap: the device keys the push registry serves are the server's word; a server that swaps a device key for its
 * own reads what is sealed to it. With `@freecorps/ember-e2ee`, each device binds its key to the user's sigchain
 * (`set_push_key`, signed by the Master Identity Key) and the sender passes `verify: pushKeyVerifier(chains)` (from
 * VERIFIED user chains): a key no verified chain binds to an active device is never sealed to (that device gets the
 * fallback). This package does not depend on `@freecorps/ember-e2ee`: `verify` is any predicate. Pure WebCrypto:
 * browsers, React Native with a WebCrypto polyfill, Workers.
 */
import { pushKeyId, sealPushContent, type EncryptedPushContent, type PushEnvelope } from "./envelope.ts";
import type { PushMessage } from "./types.ts";

export { pushKeyId, type EncryptedPushContent, type PushEnvelope } from "./envelope.ts";

/**
 * Seals `content` for every device public key (base64url P-256, as devices registered them): envelopes keyed by key id,
 * what `PushMessage.sealedFor` takes. Duplicate keys are sealed once. Throws over `PUSH_PLAINTEXT_MAX_BYTES`.
 * `verify`: only the keys it accepts are sealed to (`pushKeyVerifier(chains)` of `@freecorps/ember-e2ee/sigchain`: the
 * keys verified user chains bind to active devices); the others get no envelope, so their devices show the fallback.
 */
export async function sealForDevices(publicKeys: Iterable<string>, content: EncryptedPushContent, o: { now?: number; verify?: (publicKey: string) => boolean } = {}): Promise<Record<string, PushEnvelope>> {
  const out: Record<string, PushEnvelope> = {};
  for (const key of new Set(publicKeys)) {
    if (o.verify && !o.verify(key)) continue;
    const env = await sealPushContent(key, content, o.now !== undefined ? { now: o.now } : {});
    out[env.k] = env;
  }
  return out;
}

/** A push with no content: the app wakes and syncs `scope` itself (blind wake-up). */
/**
 * A wake-up scope: 1 to 256 characters of `[A-Za-z0-9_:.@/-]` (an app's sync scope name, never content: it goes in
 * clear to APNs/FCM).
 */
export const isWakeUpScope = (s: unknown): s is string => typeof s === "string" && s.length >= 1 && s.length <= 256 && /^[A-Za-z0-9_:.@/-]+$/.test(s);

export function wakeUpMessage(o: { scope: string; collapseId?: string; ttl?: number }): PushMessage {
  if (!isWakeUpScope(o.scope)) throw new Error("wakeUpMessage: scope must be 1 to 256 characters of [A-Za-z0-9_:.@/-]");
  return {
    contentAvailable: true,
    priority: "normal",
    data: { ember: { wake: 1, scope: o.scope } },
    ...(o.collapseId ? { collapseId: o.collapseId } : {}),
    ...(o.ttl !== undefined ? { ttl: o.ttl } : {}),
  };
}

/** The scope a blind wake-up asks the app to sync, from the notification's data (null for any other push). */
export function wakeUpScope(data: unknown): string | null {
  const e = (data as { ember?: unknown } | null | undefined)?.ember;
  if (typeof e !== "object" || e === null) return null;
  const x = e as { wake?: unknown; scope?: unknown };
  return x.wake === 1 && isWakeUpScope(x.scope) ? x.scope : null;
}
