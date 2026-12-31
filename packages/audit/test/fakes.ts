// Test double: an R2 bucket in memory (the part the archive uses), counting its puts. Like R2, an object's etag is the
// MD5 of its bytes (the same bytes written again, with other metadata, keep the same etag), and a put with
// `onlyIf.etagMatches` that does not match resolves to null and writes nothing (`conditional: false` ignores the
// condition, as a bucket without conditional writes would).
import { createHash } from "node:crypto";

type Obj = { key: string; body: Uint8Array; size: number; etag: string; uploaded: Date; customMetadata: Record<string, string>; httpMetadata: Record<string, string> };

export function memoryBucket(o: { conditional?: boolean } = {}) {
  const objects = new Map<string, Obj>();
  const marks = new Map<string, Obj>();
  const at = (key: string) => (key.startsWith("audit-scrubbed/") ? marks : objects);
  const toBytes = (v: ArrayBuffer | Uint8Array | string) => (typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : new Uint8Array(v));
  return {
    /** The archives (and what stands under their prefix). */
    objects,
    /** The scrub marks (#261): not under that prefix, so no list of it has them. */
    marks,
    /** Reads (class B) of the archives and of the marks, and archives written. */
    reads: [] as string[],
    puts: 0,
    /** Conditional puts that lost (their etag no longer the object's). */
    conflicts: 0,
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      p?: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
    ) {
      const want = p?.onlyIf?.etagMatches;
      const forbid = p?.onlyIf?.etagDoesNotMatch;
      if (o.conditional !== false) {
        if (want !== undefined && at(key).get(key)?.etag !== want) {
          this.conflicts++;
          return null;
        }
        if (forbid !== undefined && (forbid === "*" ? at(key).has(key) : at(key).get(key)?.etag === forbid)) {
          this.conflicts++;
          return null;
        }
      }
      if (at(key) === objects) this.puts++;
      const body = toBytes(value).slice();
      const obj = { key, body, size: body.byteLength, etag: createHash("md5").update(body).digest("hex"), uploaded: new Date(), customMetadata: p?.customMetadata ?? {}, httpMetadata: p?.httpMetadata ?? {} };
      at(key).set(key, obj);
      return obj;
    },
    async head(key: string) {
      this.reads.push(`head ${key}`);
      return at(key).get(key) ?? null;
    },
    async get(key: string) {
      this.reads.push(`get ${key}`);
      const o = at(key).get(key);
      if (!o) return null;
      return { ...o, body: new Blob([o.body as BlobPart]).stream(), arrayBuffer: async () => o.body.slice().buffer };
    },
    // Like R2: `cursor` is a position in the listing (here an offset, which a delete shifts), `startAfter` a key.
    async list(l: { prefix?: string; cursor?: string; startAfter?: string; limit?: number } = {}) {
      const all = [...objects.values()].filter((x) => x.key.startsWith(l.prefix ?? "") && (l.startAfter === undefined || x.key > l.startAfter)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const start = l.cursor ? Number(l.cursor) : 0;
      const limit = l.limit ?? 1000;
      const page = all.slice(start, start + limit);
      const truncated = start + limit < all.length;
      return { objects: page, truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
}
