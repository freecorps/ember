/**
 * The Recovery Key (docs/design/e2ee.md §6.1.2): 256 random bits generated on the device when the encrypted account is
 * created (mandatory: `setupEncryptedAccount` always makes one), shown once and kept by the user. It opens the
 * `recovery-key` slot of the vault (`vault.ts`) and can key a backup (`backup.ts`). Two human forms, both carrying a
 * checksum so a typo is caught before any work:
 * - BIP-39, 24 words (English list): the 256 bits plus the first byte of their SHA-256, as in BIP-39 (the words are a
 *   key, never a wallet seed: no PBKDF2 "mnemonic to seed" step);
 * - a code of 56 Crockford base32 characters in 14 groups of 4 (`XXXX-XXXX-…`): the 256 bits and a 24-bit checksum,
 *   `SHA-256("ember-e2ee:v1:recovery-key:checksum" ‖ 0x00 ‖ key)[0..3]`. Reading is lenient where Crockford is
 *   (case, `O`→0, `I`/`L`→1, spaces and dashes).
 *
 * `createRecoveryKit` returns what an app prints (a PDF, a card): both forms, the QR payload (`ember-rk:1:<code>`) and
 * a short fingerprint to tell kits apart. The kit IS the key: never log it, never send it to the server (§2.2.2).
 * Errors never echo the input (`E2eeInvalidInput { what: "recoveryKey", reason: "format" | "mismatch" }`: a word or
 * character that is not in the alphabet, or a checksum that does not match).
 */
import { constantTimeEqual, concat, utf8, zeroize, type Bytes } from "../crypto/bytes.ts";
import { hkdf, sha256 } from "../crypto/hkdf.ts";
import { randomBytes } from "../crypto/provider.ts";
import { assertBytes, invalidInput } from "../errors.ts";
import { BIP39_ENGLISH } from "./bip39-english.ts";

export const RECOVERY_KEY_LENGTH = 32;
export type RecoveryKeyFormat = "bip39" | "base32";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHECKSUM_LABEL = utf8("ember-e2ee:v1:recovery-key:checksum");
const ID_INFO = utf8("ember-e2ee:v1:recovery-key:id");
const QR_PREFIX = "ember-rk:1:";
const CODE_CHARS = 56;

/** A fresh Recovery Key (32 bytes from the CSPRNG). Zeroize it once the kit is shown and the slot sealed. */
export const generateRecoveryKey = (): Bytes => randomBytes(RECOVERY_KEY_LENGTH);

let wordIndex: Map<string, number> | undefined;
const indexOf = (): Map<string, number> => (wordIndex ??= new Map(BIP39_ENGLISH.map((w, i) => [w, i])));

/** The 24 BIP-39 words of a Recovery Key. */
export function recoveryKeyToWords(key: Uint8Array): string[] {
  assertBytes(key, RECOVERY_KEY_LENGTH, "recoveryKey");
  const bits = concat(key, sha256(key).subarray(0, 1));
  const out: string[] = [];
  for (let i = 0; i < 24; i++) {
    let n = 0;
    for (let b = 0; b < 11; b++) {
      const bit = i * 11 + b;
      n = (n << 1) | ((bits[bit >> 3]! >> (7 - (bit & 7))) & 1);
    }
    out.push(BIP39_ENGLISH[n]!);
  }
  zeroize(bits);
  return out;
}

/** The word a token names: the word itself, or a prefix of at least 4 letters (unique in the BIP-39 list). */
function wordNumber(token: string): number | undefined {
  const idx = indexOf();
  const exact = idx.get(token);
  if (exact !== undefined) return exact;
  if (token.length < 4) return undefined;
  let found: number | undefined;
  for (const [w, i] of idx) {
    if (!w.startsWith(token)) continue;
    if (found !== undefined) return undefined;
    found = i;
  }
  return found;
}

/** The Recovery Key of 24 BIP-39 words (checksum checked). */
export function recoveryKeyFromWords(words: string | readonly string[]): Bytes {
  if (typeof words !== "string" && !Array.isArray(words)) throw invalidInput("recoveryKey", "type");
  // `Array.from` reads holes of a sparse array as `undefined` (`map` would keep them): a missing word is a format error.
  const list = typeof words === "string" ? words.normalize("NFKD").toLowerCase().trim().split(/\s+/) : Array.from(words, (w: unknown) => (typeof w === "string" ? w.normalize("NFKD").toLowerCase().trim() : ""));
  if (list.length !== 24) throw invalidInput("recoveryKey", "format");
  const bits = new Uint8Array(33);
  for (let i = 0; i < 24; i++) {
    const n = wordNumber(list[i]!);
    if (n === undefined) {
      zeroize(bits);
      throw invalidInput("recoveryKey", "format");
    }
    for (let b = 0; b < 11; b++) if ((n >> (10 - b)) & 1) bits[(i * 11 + b) >> 3]! |= 1 << (7 - ((i * 11 + b) & 7));
  }
  const key = bits.slice(0, RECOVERY_KEY_LENGTH);
  const ok = constantTimeEqual(sha256(key).subarray(0, 1), bits.subarray(32, 33));
  zeroize(bits);
  if (!ok) {
    zeroize(key);
    throw invalidInput("recoveryKey", "mismatch");
  }
  return key;
}

const checksum = (key: Uint8Array): Bytes => sha256(concat(CHECKSUM_LABEL, Uint8Array.of(0), key)).subarray(0, 3);

/** The 56-character Crockford base32 code, in groups of 4. */
export function recoveryKeyToCode(key: Uint8Array): string {
  assertBytes(key, RECOVERY_KEY_LENGTH, "recoveryKey");
  const bytes = concat(key, checksum(key));
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(acc >> bits) & 31]!;
    }
    acc &= (1 << bits) - 1;
  }
  zeroize(bytes);
  return out.match(/.{4}/g)!.join("-");
}

/** The Recovery Key of a base32 code (Crockford's lenient reading; checksum checked). */
export function recoveryKeyFromCode(code: string): Bytes {
  if (typeof code !== "string") throw invalidInput("recoveryKey", "type");
  const s = code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== CODE_CHARS) throw invalidInput("recoveryKey", "format");
  const out = new Uint8Array(35);
  let acc = 0;
  let bits = 0;
  let j = 0;
  for (const ch of s) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) {
      zeroize(out);
      throw invalidInput("recoveryKey", "format");
    }
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[j++] = (acc >> bits) & 0xff;
    }
  }
  const key = out.slice(0, RECOVERY_KEY_LENGTH);
  const ok = constantTimeEqual(checksum(key), out.subarray(RECOVERY_KEY_LENGTH));
  zeroize(out);
  if (!ok) {
    zeroize(key);
    throw invalidInput("recoveryKey", "mismatch");
  }
  return key;
}

/**
 * Reads a Recovery Key in any of its forms: 24 words, the base32 code (with dashes, spaces or nothing between its
 * groups), or the QR payload (`ember-rk:1:…`). Exactly 24 whitespace-separated tokens are words; anything else is a
 * code (whose 14 groups of 4 never make 24 tokens).
 */
export function parseRecoveryKey(input: string): Bytes {
  if (typeof input !== "string") throw invalidInput("recoveryKey", "type");
  const t = input.normalize("NFKC").trim();
  if (t.startsWith(QR_PREFIX)) return recoveryKeyFromCode(t.slice(QR_PREFIX.length));
  return t.split(/\s+/).length === 24 ? recoveryKeyFromWords(t) : recoveryKeyFromCode(t);
}

/** A short fingerprint of a Recovery Key (8 base32 characters of an HKDF of it): tells two kits apart, reveals nothing. */
export function recoveryKeyFingerprint(key: Uint8Array): string {
  assertBytes(key, RECOVERY_KEY_LENGTH, "recoveryKey");
  const id = hkdf(key, undefined, ID_INFO, 5);
  let n = 0n;
  for (const b of id) n = (n << 8n) | BigInt(b);
  let out = "";
  for (let i = 7; i >= 0; i--) out += CROCKFORD[Number((n >> BigInt(i * 5)) & 31n)]!;
  return out;
}

/**
 * What an app prints for the user (it builds the PDF / card itself): both forms, the QR payload and the fingerprint.
 * Everything here is the key: show it once, never log it, never send it anywhere.
 */
export type RecoveryKit = {
  version: 1;
  userId: string;
  createdAt: number;
  /** The 24 BIP-39 words. */
  words: string[];
  /** The 56-character base32 code (`XXXX-XXXX-…`). */
  code: string;
  /** What the QR encodes (`ember-rk:1:<code without dashes>`); `parseRecoveryKey` reads it back. */
  qr: string;
  /** 8 characters to tell kits apart (the vault and backups never store it: it is for the user). */
  fingerprint: string;
  /** Which form the app shows first. */
  primary: RecoveryKeyFormat;
};

export function createRecoveryKit(o: { userId: string; recoveryKey: Uint8Array; createdAt: number; primary?: RecoveryKeyFormat }): RecoveryKit {
  if (typeof o.userId !== "string" || o.userId.length === 0) throw invalidInput("id", "type");
  if (!Number.isSafeInteger(o.createdAt) || o.createdAt < 0) throw invalidInput("recoveryKey", "range");
  const primary = o.primary ?? "bip39";
  if (primary !== "bip39" && primary !== "base32") throw invalidInput("recoveryKey", "format");
  const code = recoveryKeyToCode(o.recoveryKey);
  return {
    version: 1,
    userId: o.userId,
    createdAt: o.createdAt,
    words: recoveryKeyToWords(o.recoveryKey),
    code,
    qr: QR_PREFIX + code.replace(/-/g, ""),
    fingerprint: recoveryKeyFingerprint(o.recoveryKey),
    primary,
  };
}
