/** Byte helpers shared by the primitives. No platform API beyond TextEncoder / TextDecoder. */
import { invalidInput } from "../errors.ts";

/** A Uint8Array backed by a plain ArrayBuffer (what WebCrypto's types ask for). */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** UTF-8 of a string. Callers that need an unambiguous encoding check `isWellFormed` first. */
export const utf8 = (s: string): Bytes => encoder.encode(s) as Bytes;

/** Strict UTF-8 decoding (throws on invalid sequences). */
export const fromUtf8 = (b: Uint8Array): string => decoder.decode(b);

export { compareBytes, isWellFormed } from "../canonical.ts";

export function concat(...parts: Uint8Array[]): Bytes {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** A copy backed by a fresh ArrayBuffer (also guards against the caller mutating a shared buffer mid-operation). */
export const copy = (b: Uint8Array): Bytes => new Uint8Array(b);

/**
 * Big-endian unsigned integer of `length` bytes (RFC 8017 I2OSP). Defined only for a safe integer
 * `0 ≤ value < 256^length`: anything else is `E2eeInvalidInput` (`length`, `range`), never a silent truncation.
 */
export function i2osp(value: number, length: number): Bytes {
  if (!Number.isSafeInteger(length) || length < 0 || length > 64) throw invalidInput("length", "range");
  // 256^7 > 2^53: from 7 bytes on, every safe integer fits.
  if (!Number.isSafeInteger(value) || value < 0 || (length < 7 && value >= 256 ** length)) throw invalidInput("length", "range");
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
}

/**
 * Constant-time equality for secrets, tags and MACs: the time depends only on the lengths (which are public),
 * never on where the first difference is.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Whether every byte is zero, in constant time (X25519's all-zero shared secret check, RFC 7748 §6.1). */
export function isAllZero(b: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < b.length; i++) acc |= b[i]!;
  return acc === 0;
}

/** Overwrites key material in place. Best effort: JS engines may have copied it, but our own buffers are cleared. */
export function zeroize(...buffers: Array<Uint8Array | undefined>): void {
  // A detached buffer (transferred to a Worker) has byteLength 0 and nothing left to wipe; `fill` would throw.
  for (const b of buffers) if (b && b.byteLength > 0) b.fill(0);
}

export function hex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, "0");
  return s;
}

/** Strict hex decoding; anything else is `E2eeInvalidInput` (`hex`). */
export function fromHex(s: string): Bytes {
  if (typeof s !== "string") throw invalidInput("hex", "type");
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw invalidInput("hex", "format");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}
