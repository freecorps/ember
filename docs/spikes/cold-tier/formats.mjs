// NDJSON, Parquet and Iceberg for the same 2,000 documents (docs/design/cold-tier.md §5.1, #222). The libraries are no dependency of this
// repository, so it runs in a folder of its own (README.md has the commands): `rows.ndjson` there is what `formats-data.ts` writes.
//
// Bytes are deterministic. Times are this machine's, medians of 60 after 10 that do not count: compare them with each other.
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { ByteWriter, parquetWrite } from "hyparquet-writer";
import { parquetReadObjects } from "hyparquet";
import { fileCatalog, icebergAppend, icebergCreateTable, icebergMetadata, icebergRead } from "icebird";

const all = readFileSync("rows.ndjson", "utf8").trimEnd().split("\n");
const N = 2000;
const lines = all.slice(0, N);
const docs = lines.map((l) => JSON.parse(l)[1]);
const RUNS = 60;
const median = (x) => x.sort((a, b) => a - b)[x.length >> 1];
const time = async (f) => { const took = []; let r; for (let i = 0; i < RUNS + 10; i++) { const t = performance.now(); r = await f(); if (i >= 10) took.push(performance.now() - t); } return [r, Math.round(median(took) * 10) / 10]; };
const row = (name, bytes, write, read) => console.log(`${name.padEnd(44)} ${String(bytes).padStart(8)} B  ${(bytes / N).toFixed(0).padStart(4)} a row   write ${write} ms   read ${read} ms`);

const [gz, w] = await time(() => gzipSync(lines.join("\n")));
const [, r] = await time(() => gunzipSync(gz).toString().split("\n").map((l) => JSON.parse(l)[1]));
row("NDJSON, gzip (one file for any tables)", gz.length, w, r);

// `number` is an int64, `priority` may be absent, null or a number, `shipTo` is an object: the last two are JSON, as in the shard.
const J = Symbol(), X = Symbol(), B = Symbol(), D = Symbol(), I = Symbol();
const COLS = { _id: X, _creationTime: D, orgId: X, customerId: X, sellerId: X, number: I, status: X, payment: X, total: D, issuedAt: D, dueAt: D, archived: B, externalId: X, priority: J, shipTo: J, note: X };
for (const d of docs) for (const k of Object.keys(d)) assert(k in COLS, k);
const TYPE = new Map([[J, "STRING"], [X, "STRING"], [B, "BOOLEAN"], [D, "DOUBLE"], [I, "STRING"]]);
const toCol = (d, k) => (d[k] === undefined ? null : COLS[k] === J || COLS[k] === I ? JSON.stringify(d[k]) : d[k]);
const toDoc = (r) => { const d = {}; for (const k in COLS) if (r[k] !== null && r[k] !== undefined) d[k] = COLS[k] === J || COLS[k] === I ? JSON.parse(r[k]) : r[k]; return d; };
const compressors = { GZIP: (x) => new Uint8Array(gzipSync(x)) };
const inflate = { GZIP: (x) => new Uint8Array(gunzipSync(x)) };
for (const codec of ["SNAPPY", "GZIP"]) {
  const write = () => { const writer = new ByteWriter(); parquetWrite({ writer, codec, ...(codec === "GZIP" ? { compressors } : {}), columnData: Object.keys(COLS).map((name) => ({ name, type: TYPE.get(COLS[name]), data: docs.map((d) => toCol(d, name)) })) }); return writer.getBuffer(); };
  const [file, pw] = await time(write);
  const [back, pr] = await time(async () => (await parquetReadObjects({ file, ...(codec === "GZIP" ? { compressors: inflate } : {}) })).map(toDoc));
  assert.deepEqual(back, docs);
  row(`Parquet, ${codec.toLowerCase()} (a file for each table)`, file.byteLength, pw, pr);
}

// Iceberg, one commit for each file of 2,000 rows, on a store that counts.
const store = new Map();
let [puts, gets, put, got] = [0, 0, 0, 0];
const resolver = {
  reader: (p) => { const b = store.get(p); if (!b) throw Object.assign(new Error(`404 ${p}`), { status: 404 }); return { byteLength: b.byteLength, slice: (a, z) => { const s = b.slice(a, z); gets++; got += s.byteLength; return s; } }; },
  writer: (p) => { const w = new ByteWriter(); const f = w.finish?.bind(w); w.finish = () => { f?.(); const b = w.getBuffer(); store.set(p, b); puts++; put += b.byteLength; }; return w; },
  deleter: async (p) => void store.delete(p),
};
const catalog = fileCatalog({ resolver });
const tableUrl = "s3://b/t";
await icebergCreateTable({ catalog, tableUrl, schema: { type: "struct", "schema-id": 0, fields: Object.entries(COLS).map(([name, c], i) => ({ id: i + 1, name, required: false, type: c === B ? "boolean" : c === D ? "double" : "string" })) } });
const FILES = all.length / N;
for (let f = 0; f < FILES; f++) {
  const recs = all.slice(f * N, (f + 1) * N).map((l) => JSON.parse(l)[1]).map((d) => Object.fromEntries(Object.keys(COLS).map((k) => [k, toCol(d, k)])));
  const before = [puts, gets, put, store.size];
  const t = performance.now();
  await icebergAppend({ catalog, tableUrl, records: recs });
  if (f === 0 || f === 9 || f === FILES - 1) {
    const data = [...store].filter(([k]) => k.endsWith(".parquet")).reduce((a, [, b]) => a + b.byteLength, 0);
    const [p0, g0, b0] = [puts, gets, got];
    const m = await icebergMetadata({ tableUrl, resolver });
    const page = await icebergRead({ tableUrl, metadata: m, resolver, rowStart: 0, rowEnd: 50 });
    console.log(`Iceberg, commit ${f + 1}: ${puts - before[0]} objects written, ${gets - before[1] - (gets - g0)} reads, ${(performance.now() - t).toFixed(0)} ms with this read; all: ${store.size} objects, data ${data} B, metadata ${[...store].filter(([k]) => !k.endsWith(".parquet")).reduce((a, [, b]) => a + b.byteLength, 0)} B; to read ${page.length} rows: ${gets - g0} reads, ${got - b0} B`);
  }
}

// What a Worker would carry for it.
for (const [name, contents] of [
  ["hyparquet and hyparquet-writer", `export { parquetReadObjects } from "hyparquet"; export { ByteWriter, parquetWrite } from "hyparquet-writer";`],
  ["icebird: create, append and read", `export { fileCatalog, icebergAppend, icebergCreateTable, icebergMetadata, icebergRead } from "icebird";`],
]) {
  const { outputFiles } = await build({ stdin: { contents, resolveDir: "." }, bundle: true, minify: true, format: "esm", write: false, platform: "browser" });
  console.log(`${name}: ${outputFiles[0].contents.length} B minified, ${gzipSync(outputFiles[0].contents).length} B gzip`);
}
