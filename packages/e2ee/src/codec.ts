/**
 * The canonical binary encoding of everything this package signs or binds into an AAD beyond the envelope's own AAD
 * (`crypto/aad.ts`): sigchain links (`sigchain.ts`), grants (`grants.ts`) and keybox / grant wrap AADs (`keys.ts`).
 * Internal: never exported from an entry point.
 *
 * One encoding per value, by construction (so a signature over the bytes is a signature over the value):
 * - `u8`, `u32` (big-endian, 4 bytes) and `u64` (big-endian, 8 bytes, a safe integer `0 ≤ n < 2^53`);
 * - `bool`: one byte, 0 or 1 (anything else is refused);
 * - `str`: `u32` byte length then UTF-8, well-formed (a lone surrogate is refused: TextEncoder would map two strings
 *   to the same bytes), decoded strictly (invalid UTF-8 refused);
 * - `bytes`: `u32` length then the bytes; fixed-size kinds (`hash`, keys, signatures) check their size;
 * - `opt`: one byte 0 (absent) or 1 then the value; `list`: `u32` count then the items; `enum`: one byte, the index
 *   in its closed list; `struct`: its fields in their declared order, no names, no padding.
 * Every struct is encoded under a schema (`Fields`): no field can be added, dropped, reordered or typed differently
 * without changing the bytes, and the decoder refuses trailing bytes. So `decode(encode(x))` is `x` and
 * `encode(decode(b))` is `b` for every `b` the decoder accepts: the encoding is canonical and unambiguous.
 *
 * Bounds (against DoS from server-supplied bytes): strings ≤ 4096 bytes, byte fields ≤ 64 KiB, lists ≤ 4096 items,
 * nesting ≤ 8. Errors carry no value: the caller's `onError` decides which fixed error a malformed input becomes.
 */
import { concat, fromUtf8, isWellFormed, utf8, type Bytes } from "./crypto/bytes.ts";
import { SIGNATURE_SIZES, type SignatureSuite } from "./crypto/ed25519.ts";
import { XWING } from "./crypto/pq.ts";

export const MAX_STR_BYTES = 4096;
/**
 * Bound of an identifier (`"id"`): user, device and org ids, in UTF-8 bytes. Small enough that any supported roster
 * fits a link body (an org reset names up to `MAX_ORG_ADMINS` approvers within the component's `limits.linkBody`).
 * Better Auth's default ids (32 characters) fit; a custom `advanced.database.generateId` must stay within it, or the
 * user / org cannot get a sigchain (`signLink` refuses the entity with `E2eeInvalidInput { what: "id" }`, the
 * `E2ee` helper with `E2eeBadRequest { what: "id" }`). The bound is part of the format and does not move.
 */
export const MAX_ID_BYTES = 128;

/** Whether `id` is an identifier the codec encodes: a well-formed string of at most `MAX_ID_BYTES` UTF-8 bytes. */
export const idFits = (id: unknown): id is string => typeof id === "string" && isWellFormed(id) && utf8(id).length <= MAX_ID_BYTES;
export const MAX_BYTES = 64 * 1024;
export const MAX_LIST = 4096;
const MAX_DEPTH = 8;
export const HASH_LENGTH = 32;

/** The HPKE KEMs a published public key may use: X25519 (`classic`) or X-Wing (`pq-hybrid`). */
export type KemName = "x25519" | "x-wing";
export const KEM_NAMES = ["x25519", "x-wing"] as const;
export const KEM_PUBLIC_KEY_LENGTH: Readonly<Record<KemName, number>> = Object.freeze({ x25519: 32, "x-wing": XWING.publicKey });
export const SUITES = ["classic", "pq-hybrid"] as const;

/** A signing public key and its suite. */
export type SignatureKey = { suite: SignatureSuite; publicKey: Uint8Array };
/** An HPKE public key and its KEM. */
export type KemKey = { kem: KemName; publicKey: Uint8Array };

export type Kind =
  | "str"
  /** An identifier (user, device, org): a string of at most `MAX_ID_BYTES`, encoded like `str`. */
  | "id"
  | "u64"
  | "bool"
  | "bytes"
  | "hash"
  | "sigKey"
  | "kemKey"
  | { readonly opt: Kind }
  | { readonly list: Kind }
  | { readonly enum: readonly string[] }
  | { readonly struct: Fields };
export type Fields = readonly (readonly [string, Kind])[];

/** Thrown by the codec; callers turn it into their own fixed error. Carries nothing. */
export class CodecError extends Error {
  constructor() {
    super("codec");
  }
}
const bad = (): never => {
  throw new CodecError();
};

// ------------------------------------------------------------------------------------------------ writer

class Writer {
  private readonly parts: Uint8Array[] = [];
  u8(n: number) {
    this.parts.push(Uint8Array.of(n));
  }
  u32(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) bad();
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n);
    this.parts.push(b);
  }
  u64(n: unknown) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || Object.is(n, -0)) bad();
    const v = n as number;
    const b = new Uint8Array(8);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, Math.floor(v / 2 ** 32));
    dv.setUint32(4, v >>> 0);
    this.parts.push(b);
  }
  raw(b: Uint8Array) {
    this.parts.push(b);
  }
  finish(): Bytes {
    return concat(...this.parts);
  }
}

function encodeInto(w: Writer, kind: Kind, value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) bad();
  if (typeof kind === "string") {
    switch (kind) {
      case "str":
      case "id": {
        if (typeof value !== "string" || !isWellFormed(value)) bad();
        const b = utf8(value as string);
        if (b.length > (kind === "id" ? MAX_ID_BYTES : MAX_STR_BYTES)) bad();
        w.u32(b.length);
        w.raw(b);
        return;
      }
      case "u64":
        w.u64(value);
        return;
      case "bool":
        if (typeof value !== "boolean") bad();
        w.u8(value ? 1 : 0);
        return;
      case "bytes":
      case "hash": {
        if (!(value instanceof Uint8Array) || value.length > MAX_BYTES) bad();
        const b = value as Uint8Array;
        if (kind === "hash" && b.length !== HASH_LENGTH) bad();
        w.u32(b.length);
        w.raw(new Uint8Array(b));
        return;
      }
      case "sigKey": {
        const k = asRecord(value);
        const suite = k.suite;
        const pk = k.publicKey;
        const i = SUITES.indexOf(suite as SignatureSuite);
        if (i < 0 || !(pk instanceof Uint8Array) || pk.length !== SIGNATURE_SIZES[suite as SignatureSuite].publicKey) bad();
        w.u8(i);
        w.u32((pk as Uint8Array).length);
        w.raw(new Uint8Array(pk as Uint8Array));
        return;
      }
      case "kemKey": {
        const k = asRecord(value);
        const kem = k.kem;
        const pk = k.publicKey;
        const i = KEM_NAMES.indexOf(kem as KemName);
        if (i < 0 || !(pk instanceof Uint8Array) || pk.length !== KEM_PUBLIC_KEY_LENGTH[kem as KemName]) bad();
        w.u8(i);
        w.u32((pk as Uint8Array).length);
        w.raw(new Uint8Array(pk as Uint8Array));
        return;
      }
    }
  }
  if ("opt" in kind) {
    if (value === undefined) return w.u8(0);
    w.u8(1);
    return encodeInto(w, kind.opt, value, depth + 1);
  }
  if ("list" in kind) {
    if (!Array.isArray(value) || value.length > MAX_LIST) bad();
    const items = value as unknown[];
    w.u32(items.length);
    for (const item of items) encodeInto(w, kind.list, item, depth + 1);
    return;
  }
  if ("enum" in kind) {
    const i = typeof value === "string" ? kind.enum.indexOf(value) : -1;
    if (i < 0 || i > 255) bad();
    return w.u8(i);
  }
  const r = asRecord(value);
  // Only the schema's fields: an extra property is refused rather than silently left out of what is signed.
  const names = new Set(kind.struct.map(([n]) => n));
  for (const k of Object.keys(r)) if (r[k] !== undefined && !names.has(k)) bad();
  for (const [name, k] of kind.struct) encodeInto(w, k, r[name], depth + 1);
}

function asRecord(x: unknown): Record<string, unknown> {
  if (typeof x !== "object" || x === null || Array.isArray(x) || x instanceof Uint8Array) bad();
  return x as Record<string, unknown>;
}

// ------------------------------------------------------------------------------------------------ reader

class Reader {
  private offset = 0;
  constructor(private readonly b: Uint8Array) {}
  take(n: number): Uint8Array {
    if (n < 0 || this.offset + n > this.b.length) bad();
    const out = this.b.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  u8(): number {
    return this.take(1)[0]!;
  }
  u32(): number {
    return new DataView(this.take(4).buffer).getUint32(0);
  }
  u64(): number {
    const dv = new DataView(this.take(8).buffer);
    const hi = dv.getUint32(0);
    const lo = dv.getUint32(4);
    // 2^53 and above is not a safe integer: refused, not rounded.
    if (hi >= 2 ** 21) bad();
    return hi * 2 ** 32 + lo;
  }
  done() {
    if (this.offset !== this.b.length) bad();
  }
}

function decodeFrom(r: Reader, kind: Kind, depth: number): unknown {
  if (depth > MAX_DEPTH) bad();
  if (typeof kind === "string") {
    switch (kind) {
      case "str":
      case "id": {
        const n = r.u32();
        if (n > (kind === "id" ? MAX_ID_BYTES : MAX_STR_BYTES)) bad();
        const b = r.take(n);
        let s: string;
        try {
          s = fromUtf8(b);
        } catch {
          return bad();
        }
        // Strict UTF-8 never yields a lone surrogate; checked anyway (the writer refuses them).
        if (!isWellFormed(s)) bad();
        return s;
      }
      case "u64":
        return r.u64();
      case "bool": {
        const v = r.u8();
        if (v > 1) bad();
        return v === 1;
      }
      case "bytes":
      case "hash": {
        const n = r.u32();
        if (n > MAX_BYTES || (kind === "hash" && n !== HASH_LENGTH)) bad();
        return r.take(n);
      }
      case "sigKey": {
        const suite = SUITES[r.u8()];
        if (suite === undefined) bad();
        const n = r.u32();
        if (n !== SIGNATURE_SIZES[suite!].publicKey) bad();
        return { suite, publicKey: r.take(n) };
      }
      case "kemKey": {
        const kem = KEM_NAMES[r.u8()];
        if (kem === undefined) bad();
        const n = r.u32();
        if (n !== KEM_PUBLIC_KEY_LENGTH[kem!]) bad();
        return { kem, publicKey: r.take(n) };
      }
    }
  }
  if ("opt" in kind) {
    const flag = r.u8();
    if (flag === 0) return undefined;
    if (flag !== 1) bad();
    return decodeFrom(r, kind.opt, depth + 1);
  }
  if ("list" in kind) {
    const n = r.u32();
    if (n > MAX_LIST) bad();
    const out: unknown[] = [];
    for (let i = 0; i < n; i++) out.push(decodeFrom(r, kind.list, depth + 1));
    return out;
  }
  if ("enum" in kind) {
    const v = kind.enum[r.u8()];
    if (v === undefined) bad();
    return v;
  }
  const out: Record<string, unknown> = {};
  for (const [name, k] of kind.struct) {
    const v = decodeFrom(r, k, depth + 1);
    if (v !== undefined) out[name] = v;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ API

/** Encodes `value` under `kind` (throws `CodecError` if it does not fit). */
export function encode(kind: Kind, value: unknown): Bytes {
  const w = new Writer();
  encodeInto(w, kind, value, 0);
  return w.finish();
}

/** Decodes all of `bytes` under `kind` (throws `CodecError` if malformed or followed by anything). */
export function decode(kind: Kind, bytes: Uint8Array): unknown {
  if (!(bytes instanceof Uint8Array)) bad();
  const r = new Reader(new Uint8Array(bytes));
  const v = decodeFrom(r, kind, 0);
  r.done();
  return v;
}

/**
 * `encode` with a domain label first: `str(label)` then the value. Every signed or AAD-bound structure has its own
 * label, so bytes made for one purpose never verify as another.
 */
export function encodeLabeled(label: string, kind: Kind, value: unknown): Bytes {
  return encode({ struct: [["label", "str"], ["value", kind]] }, { label, value });
}

/** Decodes what `encodeLabeled(label, kind, ·)` wrote; another label is refused. */
export function decodeLabeled(label: string, kind: Kind, bytes: Uint8Array): unknown {
  const r = decode({ struct: [["label", "str"], ["value", kind]] }, bytes) as { label: string; value: unknown };
  if (r.label !== label) bad();
  return r.value;
}

/** Runs `fn`; a `CodecError` (or any error of the codec's inputs) becomes `onError()`. */
export function codecGuard<T>(fn: () => T, onError: () => Error): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CodecError) throw onError();
    throw e;
  }
}

/** Signature size of a suite (for the modules that check `sigs`). */
export const signatureLength = (suite: SignatureSuite): number => SIGNATURE_SIZES[suite].signature;
