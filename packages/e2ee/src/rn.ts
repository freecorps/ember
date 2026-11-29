/**
 * `@freecorps/ember-e2ee/rn`: React Native / Expo (docs/design/e2ee.md §6.1). No Node or Cloudflare API and no native
 * module import of its own: pass the modules in (`import * as SecureStore from "expo-secure-store"`).
 * - `secureStoreLocalSlot(SecureStore)`: the device's local slot (Master Key + device keys) in the platform keychain /
 *   keystore. Pass `{ requireAuthentication: true }` in `options` to have the OS ask for biometrics on every read.
 *   Keys are named `ember-e2ee.<SHA-256(userId) prefix>` (SecureStore's alphabet), values the canonical bytes in base64.
 * - Crypto: AES-GCM falls back to `@noble/ciphers` by itself where `crypto.subtle` is missing (Hermes, Expo Go);
 *   `forceNobleCrypto()` forces it where `subtle` exists but is partial. A CSPRNG is still required
 *   (`crypto.getRandomValues`: `react-native-get-random-values` or `expo-crypto`); without one every key operation
 *   refuses (`E2eeCryptoUnavailable`), never a weaker source. scrypt runs with `inlineScryptRunner` (noble's async
 *   scrypt yields to the event loop) unless the app plugs a native one.
 */
import { bytesToBase64, base64ToBytes } from "@freecorps/ember-values";
import { hex, utf8, zeroize } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { getCryptoProvider, nobleProvider, setCryptoProvider } from "./crypto/provider.ts";
import { decryptFailed, invalidInput } from "./errors.ts";
import { decodeLocalSecrets, encodeLocalSecrets, zeroizeLocalSecrets, type LocalSecrets, type LocalSlot } from "./custody/local.ts";

export type { LocalSecrets, LocalSlot } from "./custody/local.ts";
export { inlineScryptRunner } from "./custody/passphrase.ts";

/** The part of `expo-secure-store` this needs. */
export interface SecureStoreLike {
  getItemAsync(key: string, options?: Record<string, unknown>): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: Record<string, unknown>): Promise<void>;
  deleteItemAsync(key: string, options?: Record<string, unknown>): Promise<void>;
}

const keyFor = (prefix: string, userId: string): string => {
  if (typeof userId !== "string" || userId.length === 0) throw invalidInput("id", "type");
  return `${prefix}${hex(sha256(utf8(userId))).slice(0, 40)}`;
};

/** A local slot in SecureStore (see the module comment). */
export function secureStoreLocalSlot(secureStore: SecureStoreLike, o: { options?: Record<string, unknown>; prefix?: string } = {}): LocalSlot {
  if (typeof secureStore?.getItemAsync !== "function" || typeof secureStore.setItemAsync !== "function" || typeof secureStore.deleteItemAsync !== "function") throw invalidInput("vault", "type");
  const prefix = o.prefix ?? "ember-e2ee.";
  if (!/^[A-Za-z0-9._-]*$/.test(prefix)) throw invalidInput("vault", "format");
  return {
    async save(secrets: LocalSecrets) {
      const bytes = encodeLocalSecrets(secrets);
      try {
        await secureStore.setItemAsync(keyFor(prefix, secrets.userId), bytesToBase64(bytes), o.options);
      } finally {
        zeroize(bytes);
      }
    },
    async load(userId: string) {
      const v = await secureStore.getItemAsync(keyFor(prefix, userId), o.options);
      if (v === null || v === undefined) return null;
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(v);
      } catch {
        throw decryptFailed({ stage: "vault" });
      }
      try {
        const s = decodeLocalSecrets(bytes);
        if (s.userId !== userId) {
          zeroizeLocalSecrets(s);
          throw decryptFailed({ stage: "vault" });
        }
        return s;
      } finally {
        zeroize(bytes);
      }
    },
    async remove(userId: string) {
      await secureStore.deleteItemAsync(keyFor(prefix, userId), o.options);
    },
  };
}

/** Forces the pure-JS AES-GCM (`@noble/ciphers`) for this JS realm. */
export function forceNobleCrypto(): void {
  setCryptoProvider(nobleProvider);
}

/** What this runtime offers: a CSPRNG (required), `crypto.subtle`, and which AES-GCM provider is in use. */
export function cryptoSupport(): { random: boolean; subtle: boolean; provider: string } {
  const c = (globalThis as { crypto?: { getRandomValues?: unknown; subtle?: unknown } }).crypto;
  return { random: typeof c?.getRandomValues === "function", subtle: typeof c?.subtle === "object" && c.subtle !== null, provider: getCryptoProvider().name };
}
