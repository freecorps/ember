// Archive objects: gzip NDJSON in R2, one audit row per line in Ember's tagged JSON (`encodeJson`: int64 and bytes
// survive). Web APIs only (CompressionStream, DecompressionStream, Blob): workerd, browsers and Node 22.

import { decodeJson, encodeJson } from "@freecorps/ember-values";

/** The R2 bucket binding, structurally (the part this package uses). */
export interface R2BucketLike {
  /**
   * Writes an object. With `onlyIf.etagMatches` (R2's conditional put), only over the object of that etag: a write
   * whose condition fails resolves to `null` and changes nothing (`scrubArchives` re-reads and tries again).
   */
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: {
      httpMetadata?: { contentType?: string; contentEncoding?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    },
  ): Promise<unknown>;
  head(key: string): Promise<{ key: string; size: number; etag?: string; customMetadata?: Record<string, string> } | null>;
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; etag?: string; customMetadata?: Record<string, string>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  list(options?: {
    prefix?: string;
    cursor?: string;
    /** The keys after this one (R2's `startAfter`): `scrubArchives` pages by key, so a removed archive never shifts one. */
    startAfter?: string;
    limit?: number;
    include?: Array<"httpMetadata" | "customMetadata">;
  }): Promise<{ objects: Array<{ key: string; size: number; uploaded: Date; customMetadata?: Record<string, string> }>; truncated: boolean; cursor?: string }>;
  /** Removes an object (`scrubArchives` with mode "delete", an archive left without rows). Optional: without it, such an archive is rewritten empty. */
  delete?(key: string): Promise<void>;
}

/**
 * Gzip of one tagged-JSON line per value. The gzip header's MTIME (bytes 4–7, which no decompressor reads) holds a
 * random nonce: R2's etag is the MD5 of the bytes, so two writes of the same rows would otherwise share an etag, and
 * the conditional writes that fence the archive (`onlyIf.etagMatches` on what one writer wrote or read) could not
 * tell one writer's object from another's (#207).
 */
export async function gzipNdjson(values: readonly unknown[]): Promise<Uint8Array> {
  const text = values.map((x) => encodeJson(x)).join("\n") + "\n";
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  if (out.length >= 10 && out[0] === 0x1f && out[1] === 0x8b) crypto.getRandomValues(out.subarray(4, 8));
  return out;
}

/** The decompressed NDJSON of an object, as a stream (for an app route that serves an archive). */
export function ndjsonStream(gzipped: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return gzipped.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
}

/** The values of a gzip NDJSON object. */
export async function gunzipNdjson(bytes: ArrayBuffer | Uint8Array): Promise<unknown[]> {
  const text = await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  return text
    .split("\n")
    .filter((l) => l.length)
    .map((l) => decodeJson(l));
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `<prefix>/YYYY/MM/DD/<batch>.ndjson.gz` for the UTC day of `at` (the batch's oldest row). */
export function archiveKey(prefix: string, at: number, batch: string): string {
  const d = new Date(at);
  return `${prefix.replace(/\/+$/, "")}/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${batch}.ndjson.gz`;
}
