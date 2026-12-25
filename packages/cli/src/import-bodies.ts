// The bodies of `v.blob()` fields in `ember import` (docs/design/blob-fields.md §7): a document names them by id, so they go to its
// shard before it. The shard says which it needs. A small one travels in the row; a larger one is uploaded first, to a new object for
// each upload, and the row names that object.

import { createHash } from "node:crypto";
import type { ObjectShape } from "@freecorps/ember-values";
import { BLOB_KEEP_BYTES, BLOB_MAX_BYTES, blobPlan, mapBlobs, STORAGE_ID_PREFIX, ulid, wellFormed, type BlobPlan, type ImportBlobRow, type ImportBodiesResult, type ImportBody, type ImportDoc, type SchemaManifest } from "@freecorps/ember-server";
import type { AdminClient } from "./import-convex.ts";

/** A body to send. `content` is asked for only when the shard needs it. */
export type OutBody = ImportBlobRow & { content: () => Uint8Array | Promise<Uint8Array> };

const ROWS_PER_CALL = 200;
const BYTES_PER_CALL = 4_000_000;
const UPLOADS = 8;
/** An upload that the shard then does not take was deleted, or is hours old: more than once in a row is another fault. */
const ROUNDS = 4;

async function limited<T, R>(items: readonly T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (let i; (i = next++) < items.length; ) out[i] = await f(items[i]!);
  }));
  return out;
}

/** `bodies` are in `shard` when it returns. Those that are there already are not sent. How many were written. */
export async function sendBodies(admin: AdminClient, shard: string, bodies: Iterable<OutBody>): Promise<number> {
  let written = 0;
  let some: OutBody[] = [];
  let bytes = 0;
  const send = async () => {
    const byId = new Map(some.map((b) => [b.id, b]));
    some = [];
    bytes = 0;
    let rows = await limited([...byId.values()], UPLOADS, async ({ content, ...row }): Promise<ImportBody> => (row.size <= BLOB_KEEP_BYTES ? { ...row, bytes: await content() } : row));
    for (let round = 0; rows.length; round++) {
      const r = await admin.call<ImportBodiesResult>("POST", "/api/_ember/import/bodies", { shard, rows });
      written += r.written;
      if (!r.need.length) return;
      if (round === ROUNDS) throw new Error(`${shard}: the shard does not take ${r.need.length} uploaded v.blob() bodies (${r.need.slice(0, 3).join(", ")}): does something delete objects of the files bucket?`);
      rows = await limited(r.need, UPLOADS, async (id): Promise<ImportBody> => {
        const { content, ...row } = byId.get(id)!;
        const data = await content();
        const q = new URLSearchParams({ shard, id, sha256: createHash("sha256").update(data).digest("hex") });
        const { key } = await admin.call<{ key: string }>("PUT", `/api/_ember/import/body?${q}`, data);
        return { ...row, key };
      });
    }
  };
  for (const b of bodies) {
    some.push(b);
    if (b.size <= BLOB_KEEP_BYTES) bytes += b.size;
    if (some.length >= ROWS_PER_CALL || bytes >= BYTES_PER_CALL) await send();
  }
  if (some.length) await send();
  return written;
}

// ------------------------------------------------------------------------------------------------ from Convex

const plans = new WeakMap<ObjectShape, { plan: BlobPlan | undefined }>();
const planOf = (shape: ObjectShape): BlobPlan | undefined => {
  let p = plans.get(shape);
  if (!p) plans.set(shape, (p = { plan: blobPlan([shape]) }));
  return p.plan;
};

/**
 * `doc` of another database, whose `v.blob()` fields hold their content, as the shard takes it: with a reference in place of each, and
 * the bodies apart. The same content at the same place of the same document has the same id each time: what an import that is repeated,
 * or `ember import verify`, makes of the document is the same document. A string: why it cannot be imported.
 */
export function takeBodies(m: SchemaManifest, table: string, doc: ImportDoc): { doc: ImportDoc; bodies: OutBody[] } | string {
  const plan = planOf(m.tables[table]!.document);
  if (!plan) return { doc, bodies: [] };
  const bodies: OutBody[] = [];
  let bad: string | undefined;
  const at = Number.isFinite(doc._creationTime) ? Math.floor(Math.max(0, doc._creationTime)) : 0;
  const out = mapBlobs(plan, doc, (x, path) => {
    const text = typeof x === "string";
    if (!text && !(x instanceof Uint8Array) && !(x instanceof ArrayBuffer)) bad ??= `${path}: a v.blob() field takes a string or bytes`;
    else if (text && wellFormed(x) !== x) bad ??= `${path}: the text has half of a surrogate pair, which UTF-8 cannot hold (return it as bytes from the transform)`;
    if (bad !== undefined) return x;
    const data = text ? new TextEncoder().encode(x) : new Uint8Array(x as Uint8Array | ArrayBuffer);
    if (data.byteLength > BLOB_MAX_BYTES) {
      bad = `${path}: a v.blob() holds at most ${BLOB_MAX_BYTES} bytes and this body has ${data.byteLength} (store it as a file, and have the transform return a v.file() field)`;
      return x;
    }
    const hash = createHash("sha256").update(JSON.stringify([table, doc._id, path, text])).update("\n").update(data).digest();
    let i = 0;
    const id = `${STORAGE_ID_PREFIX}_${ulid(at, () => hash[i++]! / 256)}`;
    const size = data.byteLength;
    bodies.push({ id, size, text, table, createdAt: at, content: () => data });
    return { id, size };
  }) as ImportDoc;
  return bad ?? { doc: out, bodies };
}
