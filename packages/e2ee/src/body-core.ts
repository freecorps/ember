// What a sealed body (docs/design/blob-fields.md §10) is, without a client: its descriptor, sealing and opening one. The plugin's
// part is in blobs.ts; the migrations and the backup use this alone. Internal.
import { bytesToBase64 } from "@freecorps/ember-values";
import { copy, isAllZero, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import type { CryptoProvider } from "./crypto/provider.ts";
import type { E2eeWkm } from "./envelope.ts";
import { openFileBytes, sealedFileSize, sealFileBytes } from "./files.ts";

/** Under what a body was sealed. It stays when only the envelope is sealed again (`rekey` goes by it). */
export type E2eeBodySealed = { readonly chainGen: number; readonly scope: string; readonly epoch: number; readonly wkm: E2eeWkm };

/**
 * What `s`, which its writer claims, can be believed of a body that came in an envelope of `env`. A body is as old as its envelope or
 * older. So a claim of a later epoch or generation, or of another scope (where the document may move to) becomes epoch 0, which no
 * scope has: `rekey` then seals the body again, also after an edit has brought the envelope to the epoch that was claimed. In an
 * envelope that the server made, the body is the server's too.
 */
export const believed = (s: E2eeBodySealed, { chainGen, scope, epoch, wkm }: E2eeBodySealed): E2eeBodySealed => ({
  ...(s.chainGen < chainGen || (s.chainGen === chainGen && s.scope === scope && s.epoch <= epoch) ? s : { chainGen, scope, epoch: 0 }),
  wkm: s.wkm === "hpke-x25519" || s.wkm === "hpke-x25519-mlkem768" ? s.wkm : wkm,
});

/** What opens one body, as the envelope holds it in the place of the field's value. */
export type E2eeBodyDescriptor = {
  readonly v: 1;
  readonly key: Uint8Array;
  readonly fid: Uint8Array;
  readonly chunk: number;
  /** Bytes of plaintext. */
  readonly size: number;
  /** SHA-256 (lowercase hex) of the sealed bytes. */
  readonly sha256: string;
  /** The content was a string. */
  readonly text: boolean;
  readonly sealed: E2eeBodySealed;
};

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !(x instanceof Uint8Array);
const isBytes = (x: unknown, n: number): x is Uint8Array => x instanceof Uint8Array && x.length === n;

/** A body's id as the envelope names it: base64url. */
export const bodyId = (b: Uint8Array): string => bytesToBase64(b).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22);

/** Exactly `{ id, size }`: the reference beside an envelope. */
export const isBodyRef = (x: unknown): x is { id: string; size: number } => isObj(x) && Object.keys(x).length === 2 && typeof x.id === "string" && typeof x.size === "number";

/** The descriptor in `x` (`v` may be missing: `E2eeBody`), or undefined. A key that a lock has zeroized is none. Its bytes are those of `x`. */
export function bodyDescriptor(x: unknown): E2eeBodyDescriptor | undefined {
  if (!isObj(x)) return undefined;
  const { key, fid, chunk, size, sha256, text, sealed: s } = x as Partial<E2eeBodyDescriptor>;
  if ((x.v !== undefined && x.v !== 1) || !isBytes(key, 32) || !isBytes(fid, 16) || isAllZero(key) || typeof sha256 !== "string" || typeof text !== "boolean" || !isObj(s)) return undefined;
  try {
    sealedFileSize(size!, chunk);
  } catch {
    return undefined;
  }
  const { chainGen, scope, epoch, wkm } = s;
  return { v: 1, key, fid, chunk: chunk!, size: size!, sha256, text, sealed: { chainGen, scope, epoch, wkm } };
}

/** Whether the row's reference `ref` is to a body as long as the one that `d` opens. */
export const fitsRef = (d: E2eeBodyDescriptor, ref: unknown): ref is { id: string; size: number } => isBodyRef(ref) && ref.size === sealedFileSize(d.size, d.chunk);

/** A body's content. */
export const isContent = (x: unknown): x is string | Uint8Array => typeof x === "string" || x instanceof Uint8Array;

/** The bytes of a content, in a copy of its own. */
export const bodyBytes = (x: string | Uint8Array): Bytes => (typeof x === "string" ? utf8(x) : copy(x));

/** Seals a content under a new key. `plain` is zeroized. */
export async function sealBody(plain: Bytes, text: boolean, as: E2eeBodySealed, provider?: CryptoProvider): Promise<{ d: E2eeBodyDescriptor; bytes: Bytes }> {
  try {
    const { sealed, sha256, file } = await sealFileBytes(plain, provider ? { provider } : {});
    return { d: { v: 1, key: file.key, fid: file.fid, chunk: file.chunk, size: file.size, sha256, text, sealed: { ...as } }, bytes: sealed };
  } finally {
    zeroize(plain);
  }
}

/** The content of a sealed body: a string when one was written, else bytes. Anything else than what was sealed is an error. */
export async function openSealedBody(sealed: Uint8Array, d: E2eeBodyDescriptor, provider?: CryptoProvider): Promise<string | Uint8Array> {
  const plain = await openFileBytes(sealed, { v: 1, id: "body", key: d.key, fid: d.fid, chunk: d.chunk, size: d.size, sha256: d.sha256 }, provider ? { provider } : {});
  return d.text ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(plain) : plain;
}
