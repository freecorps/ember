// What an archived document costs in R2 and what it frees in the shard (docs/design/cold-tier.md, #215). The documents are
// those of `bench/megatenant`'s storage benchmark: one wide row, 14 indexes.
//
//   bun --conditions=@freecorps/ember-source docs/spikes/cold-tier/segments.ts          (ROWS=50000, a multiple of 10,000)
//
// Bytes are deterministic. Times are this machine's, medians: compare them with each other.
import { gunzipSync, gzipSync } from "node:zlib";
import { createEngine, mutationGeneric, seededRandom } from "../../../packages/server/src/index.ts";
import { createNodeSqliteDriver } from "../../../packages/server/src/testing.ts";
import { decodeJson, encodeJson } from "../../../packages/values/src/index.ts";
import { sizeOf } from "../../../bench/megatenant/storage.ts";
import { ORG, storageData, storageSchema, TABLE } from "../../../bench/megatenant/storage-shape.ts";

const ROWS = Number(process.env.ROWS ?? 50_000);
if (!(ROWS > 0) || ROWS % 10_000) throw new Error("ROWS is a multiple of 10,000, so that every file size packs the same documents");
const docs = [...storageData(ROWS, 251).rows({ tables: ["entries"], check: true })].map((r) => r.doc as Record<string, unknown> & { _id: string; _creationTime: number });
docs.sort((a, b) => a._creationTime - b._creationTime);
const median = (x: number[]) => x.sort((a, b) => a - b)[x.length >> 1]!;
const time = (f: () => void) => { const t = performance.now(); f(); return performance.now() - t; };

const driver = createNodeSqliteDriver();
const engine = createEngine({ schema: storageSchema, driver, now: () => docs.at(-1)!._creationTime + 1000, random: seededRandom(1), shardName: () => `org:${ORG}` });
engine.migrate();
const mutate = (fn: (ctx: any) => unknown) => engine.runMutation(mutationGeneric({ handler: fn as never }) as never, {});
for (let i = 0; i < docs.length; i += 100) mutate((ctx) => { for (const { _id, _creationTime, ...f } of docs.slice(i, i + 100)) ctx.db.insert(TABLE, f, { id: _id }); });
console.log(`shard: ${sizeOf(driver, TABLE).bytesPerDoc} bytes per document`);

for (const rows of [500, 2_000, 10_000]) {
  const [gz, write, read, sizes] = [[] as number[], [] as number[], [] as number[], [] as number[]];
  for (let i = 0; i + rows <= docs.length; i += rows) {
    let packed!: Buffer;
    write.push(time(() => { const text = docs.slice(i, i + rows).map((d) => encodeJson(d)).join("\n"); sizes.push(Buffer.byteLength(text)); packed = gzipSync(text); }));
    gz.push(packed.length);
    read.push(time(() => { gunzipSync(packed).toString().split("\n").map((l) => decodeJson(l)); }));
  }
  const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
  const n = gz.length * rows;
  console.log(`${rows} rows: ${(sum(sizes) / n).toFixed(0)} bytes NDJSON, ${(sum(gz) / n).toFixed(0)} gzip per document; object ${(median(gz) / 1e3).toFixed(0)} KB; write ${median(write).toFixed(1)} ms, read ${median(read).toFixed(1)} ms`);
}
// The batch sizes take turns, so that none has the smaller table.
const deletes = new Map<number, number[]>([[100, []], [250, []], [500, []]]);
let next = 0;
for (let round = 0; round < 11; round++) {
  for (const [batch, t] of deletes) {
    const part = docs.slice(next, (next += batch));
    t.push(time(() => mutate((ctx) => { for (const d of part) ctx.db.delete(d._id); })));
  }
}
for (const [batch, t] of deletes) console.log(`delete ${batch} in one mutation: ${median(t).toFixed(1)} ms, max ${Math.max(...t).toFixed(1)} ms`);
