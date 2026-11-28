/**
 * The canonical AAD of an envelope (docs/design/e2ee.md §3.2):
 *
 *   AAD    = "ember-e2ee:v1"    || 0x00 || shard || 0x00 || table || 0x00 || docId || 0x00 || scope || 0x00 || epoch || 0x00 || wkm || 0x00 || files
 *   AAD_wk = "ember-e2ee:v1:wk" || 0x00 || shard || 0x00 || … || 0x00 || files || 0x00 || payloadDigest
 *
 * - the label is `"ember-e2ee:v1"` for the payload and `"ember-e2ee:v1:wk"` for the wrapped DEK (domain separation:
 *   the two never authenticate the same bytes);
 * - `payloadDigest` (AAD_wk only, and required there) is `SHA-256(iv || ct || kc)` of the envelope (32 bytes): it
 *   binds the wrapped DEK to its payload, so holding the DEK alone does not let anyone swap the payload;
 * - every string is UTF-8 and must be well formed (no lone surrogate: TextEncoder would turn two different strings
 *   into the same bytes) and free of U+0000 (the separator); `shard`, `table`, `docId` and `scope` are non-empty;
 * - `epoch` is a safe integer ≥ 0 in canonical decimal (no sign, no leading zeros, no exponent);
 * - `wkm` is one of `E2EE_WKMS`;
 * - `files` is the FileIds joined by `,`, in strictly ascending order of their UTF-8 bytes (so no duplicates), each
 *   non-empty and free of `,` and U+0000. No files (absent or `[]`) is the empty string, so the AAD then ends with
 *   the last 0x00.
 *
 * With those rules the encoding is injective: the 0x00s split the fixed number of components, `,` splits files, and
 * the digest is the fixed-size tail of AAD_wk.
 */
import { E2EE_WKMS, type E2eeWkm } from "../envelope.ts";
import { invalidAad, type E2eeAadComponent } from "../errors.ts";
import { compareBytes, isWellFormed } from "../canonical.ts";
import { concat, utf8, type Bytes } from "./bytes.ts";

export const AAD_LABEL_PAYLOAD = "ember-e2ee:v1";
export const AAD_LABEL_WK = "ember-e2ee:v1:wk";
/** Length of the payload digest that ends AAD_wk (SHA-256). */
export const PAYLOAD_DIGEST_LENGTH = 32;

export type AadContext = {
  shard: string;
  table: string;
  docId: string;
  scope: string;
  epoch: number;
  wkm: E2eeWkm;
  files?: readonly string[] | undefined;
};

function component(name: E2eeAadComponent, value: unknown): Bytes {
  if (typeof value !== "string") throw invalidAad(name, "type");
  if (value.length === 0) throw invalidAad(name, "empty");
  if (value.includes("\u0000")) throw invalidAad(name, "nul");
  if (!isWellFormed(value)) throw invalidAad(name, "malformed");
  return utf8(value);
}

/** Canonical decimal of an epoch. */
export function encodeEpoch(epoch: unknown): string {
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0 || Object.is(epoch, -0)) throw invalidAad("epoch", "range");
  return String(epoch);
}

/** Checks one FileId and returns its UTF-8. */
function fileBytes(id: unknown): Bytes {
  const b = component("files", id);
  if ((id as string).includes(",")) throw invalidAad("files", "comma");
  return b;
}

/**
 * `files` in canonical order (ascending UTF-8 bytes) without duplicates: what `sealEnvelope` stores. Invalid ids
 * are refused.
 */
export function canonicalFiles(files: readonly string[] | undefined): string[] {
  if (files === undefined) return [];
  if (!Array.isArray(files)) throw invalidAad("files", "type");
  // An indexed loop (not `map`): a hole in a sparse array reaches `fileBytes` and is refused like any non-string.
  const entries: Array<{ id: string; b: Bytes }> = [];
  for (let i = 0; i < files.length; i++) entries.push({ id: files[i] as string, b: fileBytes(files[i]) });
  entries.sort((a, b) => compareBytes(a.b, b.b));
  const out: string[] = [];
  for (let i = 0; i < entries.length; i++) if (i === 0 || compareBytes(entries[i - 1]!.b, entries[i]!.b) !== 0) out.push(entries[i]!.id);
  return out;
}

/**
 * Throws `E2eeInvalidAad` (`files`: `type`, `empty`, `nul`, `comma`, `malformed`, `order`, `duplicate`) unless
 * `files` is already canonical. Internal: `parseEnvelope` uses it so an envelope with a non-canonical list is refused
 * with the precise reason before the structural guard (which only says no).
 */
export function assertCanonicalFiles(files: readonly string[]): void {
  filesComponent(files);
}

/** The `files` component: refuses anything not already canonical (unsorted or duplicated lists included). */
function filesComponent(files: readonly string[] | undefined): Bytes {
  if (files === undefined) return new Uint8Array(0);
  if (!Array.isArray(files)) throw invalidAad("files", "type");
  const parts: Bytes[] = [];
  for (let i = 0; i < files.length; i++) {
    const b = fileBytes(files[i]);
    if (i > 0) {
      const c = compareBytes(parts[parts.length - 1]!, b);
      if (c === 0) throw invalidAad("files", "duplicate");
      if (c > 0) throw invalidAad("files", "order");
    }
    parts.push(b);
  }
  const out: Bytes[] = [];
  parts.forEach((p, i) => {
    if (i > 0) out.push(Uint8Array.of(0x2c));
    out.push(p);
  });
  return concat(...out);
}

/**
 * The canonical AAD bytes for `ctx` under `label` (see the module comment). `payloadDigest` is required with
 * `AAD_LABEL_WK` and refused with `AAD_LABEL_PAYLOAD` (`E2eeInvalidAad`, component `payload`).
 */
export function encodeAad(ctx: AadContext, label: typeof AAD_LABEL_PAYLOAD | typeof AAD_LABEL_WK = AAD_LABEL_PAYLOAD, payloadDigest?: Uint8Array): Bytes {
  if (label !== AAD_LABEL_PAYLOAD && label !== AAD_LABEL_WK) throw invalidAad("label", "malformed");
  if (label === AAD_LABEL_WK) {
    if (!(payloadDigest instanceof Uint8Array)) throw invalidAad("payload", "type");
    if (payloadDigest.length !== PAYLOAD_DIGEST_LENGTH) throw invalidAad("payload", "malformed");
  } else if (payloadDigest !== undefined) throw invalidAad("payload", "malformed");
  if (typeof ctx !== "object" || ctx === null) throw invalidAad("shard", "type");
  if (!(E2EE_WKMS as readonly unknown[]).includes(ctx.wkm)) throw invalidAad("wkm", "malformed");
  const SEP = Uint8Array.of(0);
  const parts: Uint8Array[] = [
    utf8(label),
    SEP,
    component("shard", ctx.shard),
    SEP,
    component("table", ctx.table),
    SEP,
    component("docId", ctx.docId),
    SEP,
    component("scope", ctx.scope),
    SEP,
    utf8(encodeEpoch(ctx.epoch)),
    SEP,
    utf8(ctx.wkm),
    SEP,
    filesComponent(ctx.files),
  ];
  if (payloadDigest) parts.push(SEP, payloadDigest);
  return concat(...parts);
}
