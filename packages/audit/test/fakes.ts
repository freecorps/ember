// Test double: an R2 bucket in memory (the part the archive uses), counting its puts.

type Obj = { key: string; body: Uint8Array; size: number; uploaded: Date; customMetadata: Record<string, string>; httpMetadata: Record<string, string> };

export function memoryBucket() {
  const objects = new Map<string, Obj>();
  const toBytes = (v: ArrayBuffer | Uint8Array | string) => (typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : new Uint8Array(v));
  return {
    objects,
    puts: 0,
    async put(key: string, value: ArrayBuffer | Uint8Array | string, o?: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> }) {
      this.puts++;
      const body = toBytes(value).slice();
      const obj = { key, body, size: body.byteLength, uploaded: new Date(), customMetadata: o?.customMetadata ?? {}, httpMetadata: o?.httpMetadata ?? {} };
      objects.set(key, obj);
      return obj;
    },
    async head(key: string) {
      return objects.get(key) ?? null;
    },
    async get(key: string) {
      const o = objects.get(key);
      if (!o) return null;
      return { ...o, body: new Blob([o.body as BlobPart]).stream(), arrayBuffer: async () => o.body.slice().buffer };
    },
    // Like R2: `cursor` is a position in the listing (here an offset, which a delete shifts), `startAfter` a key.
    async list(o: { prefix?: string; cursor?: string; startAfter?: string; limit?: number } = {}) {
      const all = [...objects.values()].filter((x) => x.key.startsWith(o.prefix ?? "") && (o.startAfter === undefined || x.key > o.startAfter)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const start = o.cursor ? Number(o.cursor) : 0;
      const limit = o.limit ?? 1000;
      const page = all.slice(start, start + limit);
      const truncated = start + limit < all.length;
      return { objects: page, truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
}
