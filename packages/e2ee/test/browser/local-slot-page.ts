// A test page for the Web local slot (`webLocalSlot` over `indexedDbStore`) in a real browser: the browser's own
// WebCrypto (a non-extractable AES-GCM `CryptoKey`) and IndexedDB. Driven through `window.t` (page.evaluate); values
// cross as Ember's tagged JSON (`encodeJson`), so `Uint8Array`s survive.
import { decodeJson, encodeJson } from "@freecorps/ember-client";
import { webLocalSlot, type LocalSecrets } from "@freecorps/ember-e2ee/custody";

const slot = webLocalSlot();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The raw IndexedDB record of `userId`, read past the slot (what devtools or a storage dump shows). */
function raw(userId: string): Promise<{ v?: number; key?: CryptoKey; iv?: Uint8Array; ct?: Uint8Array } | undefined> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("ember-e2ee", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("local");
    req.onerror = () => reject(new Error("open"));
    req.onsuccess = () => {
      const tx = req.result.transaction("local", "readonly");
      const g = tx.objectStore("local").get(`ember-e2ee:local:${userId}`);
      g.onsuccess = () => {
        req.result.close();
        resolve(g.result as never);
      };
      g.onerror = () => reject(new Error("get"));
    };
  });
}

const t = {
  async save(encoded: string): Promise<void> {
    await slot.save(decodeJson(encoded) as LocalSecrets);
  },
  async load(userId: string): Promise<string> {
    const s = await slot.load(userId);
    return encodeJson(s ? { umk: s.umk, deviceId: s.device?.deviceId ?? null, signing: s.device?.signing.publicKey ?? null } : null);
  },
  async remove(userId: string): Promise<void> {
    await slot.remove(userId);
  },
  /** What the raw record exposes: the key's flags, whether exporting it is refused, and the stored bytes in hex. */
  async inspect(userId: string): Promise<string> {
    const r = await raw(userId);
    if (!r) return encodeJson(null);
    let exportRefused = false;
    try {
      await crypto.subtle.exportKey("raw", r.key!);
    } catch {
      exportRefused = true;
    }
    let jwkRefused = false;
    try {
      await crypto.subtle.exportKey("jwk", r.key!);
    } catch {
      jwkRefused = true;
    }
    return encodeJson({
      v: r.v ?? null,
      isCryptoKey: r.key instanceof CryptoKey,
      extractable: r.key?.extractable ?? null,
      algorithm: r.key?.algorithm.name ?? null,
      usages: r.key ? [...r.key.usages].sort() : [],
      exportRefused,
      jwkRefused,
      stored: hex(r.ct ?? new Uint8Array()) + hex(r.iv ?? new Uint8Array()),
    });
  },
};

(globalThis as unknown as { t: typeof t }).t = t;
