// Spike for compact imports (#216): bytes, billed rows and time in workerd's Durable Object SQLite of ways to find a row by an
// id that does not say its `_rowid` (a Convex id). 20,000 rows of 300 bytes, no index of the app.
//
//   bun --conditions=@freecorps/ember-source docs/spikes/compact-import/rows.ts   (under the heavy lock)
//
// Then an import as it would run: batches of 500 in the order of the ids, so at random places in the order of time.
import { createRequire } from "node:module";
import { join } from "node:path";
import { makeConvexId, seededRandom } from "../../../packages/server/src/index.ts";
const { Miniflare, convertV4MiniflareOptions } = createRequire(join(import.meta.dirname, "../../../packages/cli/package.json"))("miniflare") as typeof import("miniflare");

const N = 20_000;
const random = seededRandom(216);
const ids = Array.from({ length: N + 1000 }, () => makeConvexId(10_042, random));
const script = `
import { DurableObject } from "cloudflare:workers";
const ids = ${JSON.stringify(ids)}, body = "x".repeat(300), at = 1.7e15;
// 53 bits of the id: two multiplications over its characters (cyrb53).
const hash = (s) => { let a = 0xdeadbeef, b = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0); };
const utf8 = new TextEncoder();
// The creation key of classic storage: a number and the id, encoded.
const key = (id, ct) => { const k = new Uint8Array(11 + id.length); k[0] = 4; new DataView(k.buffer).setFloat64(1, ct); k[9] = 5; utf8.encodeInto(id, k.subarray(10)); return k; };
const hex = (b) => b.toHex(), byId = ids.slice(0, ${N}).sort();
// Documents of one mutation (100) differ by a float64 step. An export is in the order of the ids, so its times are at random; "sorted":
// by time, and then it is the ids that are at random (ids is not in order; byId below sorts it).
let sorted = false, check = false;
const time = (n) => { const i = sorted ? n : (n * 7919) % ${N}; return 1.767e12 + Math.floor(i / 100) * 50 + (i % 100) / 4096; };
export class D extends DurableObject {
  run(sql, ...p) { const c = this.ctx.storage.sql.exec(sql, ...p); const rows = c.toArray(); this.r += c.rowsRead; this.w += c.rowsWritten; return rows; }
  setup(l) {
    const extra = l === "classic" ? ", k BLOB" : l === "index" || l === "hash" ? ", f INTEGER" : "";
    this.run("CREATE TABLE e (r INTEGER PRIMARY KEY, id TEXT NOT NULL" + (l === "classic" ? " UNIQUE" : "") + ", ct REAL NOT NULL, body TEXT NOT NULL" + extra + (check ? ", CHECK (r = ct * 4096)" : "") + ") STRICT");
    if (l === "classic") this.run("CREATE INDEX ek ON e (k)");
    if (l === "index") this.run("CREATE UNIQUE INDEX ef ON e (id) WHERE f IS NOT NULL");
    if (l === "hash") this.run("CREATE INDEX ef ON e (f) WHERE f IS NOT NULL");
    if (l === "map") this.run("CREATE TABLE m (id TEXT PRIMARY KEY, r INTEGER NOT NULL) STRICT, WITHOUT ROWID");
  }
  insert(l, n) {
    const id = ids[n], r = at + n * 1000, ct = r / 1000;
    if (l === "classic") return void this.run("INSERT INTO e (id, ct, body, k) VALUES (?, ?, ?, ?)", id, ct, body, key(id, ct));
    if (l === "native") return void this.run("INSERT INTO e VALUES (?, ?, ?, ?)", r, id, ct, body);
    if (l === "map") { this.run("INSERT INTO e VALUES (?, ?, ?, ?)", r, id, ct, body); return void this.run("INSERT INTO m VALUES (?, ?)", id, r); }
    this.run("INSERT INTO e VALUES (?, ?, ?, ?, ?)", r, id, ct, body, l === "hash" ? hash(id) : 1);
  }
  get(l, n) {
    const id = ids[n];
    const [x] = l === "classic" ? this.run("SELECT id, ct, body FROM e WHERE id = ?", id)
      : l === "native" ? this.run("SELECT id, ct, body FROM e WHERE r = ? AND id = ?", at + n * 1000, id)
      : l === "index" ? this.run("SELECT id, ct, body FROM e INDEXED BY ef WHERE id = ? AND f IS NOT NULL", id)
      : l === "hash" ? this.run("SELECT id, ct, body FROM e INDEXED BY ef WHERE f = ? AND id = ?", hash(id), id)
      : this.run("SELECT e.id, ct, body FROM m JOIN e ON e.r = m.r WHERE m.id = ?", id);
    if ((x?.id === id) !== n < ${N}) throw new Error(l + " " + n + ": wrong row");
  }
  del(l, n) {
    const id = ids[n];
    const r = l === "classic" ? this.run("SELECT r FROM e WHERE id = ?", id)[0].r : at + n * 1000;
    this.run("DELETE FROM e WHERE r = ?", r);
    if (l === "map") this.run("DELETE FROM m WHERE id = ?", id);
  }
  // A batch as the importer writes it: today's upsert into classic storage, or into a compact table whose _rowid is _creationTime * 4096.
  batch(l, from, to) {
    const docs = [];
    for (let n = from; n < to; n++) docs.push([sorted ? ids[n] : byId[n], time(n), body]);
    this.ctx.storage.transactionSync(() => {
      if (l === "classic") {
        const rows = docs.map(([id, ct, b]) => [id, ct, b, hex(key(id, ct))]);
        this.run("INSERT INTO e (id, ct, body, k) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), unhex(json_extract(value, '$[3]')) FROM json_each(?) WHERE true ON CONFLICT (id) DO UPDATE SET ct = excluded.ct, body = excluded.body, k = excluded.k", JSON.stringify(rows));
        return;
      }
      const old = new Map(this.run("SELECT id, r FROM e INDEXED BY ef WHERE id IN (SELECT value FROM json_each(?)) AND f IS NOT NULL", JSON.stringify(docs.map((d) => d[0]))).map((x) => [x.id, x.r]));
      const taken = new Set(this.run("SELECT r FROM e WHERE r IN (SELECT value FROM json_each(?))", JSON.stringify(docs.map((d) => d[1] * 4096))).map((x) => x.r));
      const rows = docs.sort((a, b) => a[1] - b[1]).map(([id, ct, b]) => {
        let r = old.get(id);
        if (r === undefined) { r = ct * 4096; if (taken.has(r)) throw new Error("no ties here"); taken.add(r); }
        return [r, id, r / 4096, b];
      });
      this.run("INSERT INTO e SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), 1 FROM json_each(?) WHERE true ON CONFLICT (r) DO UPDATE SET body = excluded.body", JSON.stringify(rows));
    });
  }
  // 2^41 ms is 2039-09-07: from there on _creationTime * 4096 is above 2^53, and only its even numbers are float64.
  big() {
    this.run("CREATE TABLE big (r INTEGER PRIMARY KEY, ct REAL NOT NULL) STRICT");
    const cts = [2 ** 41 + 0.5, 2 ** 41 + 0.5 + 2 ** -11, 2 ** 42 - 2 ** -11];
    for (const ct of cts) this.run("INSERT INTO big VALUES (?, ?)", ct * 4096, ct);
    this.run("INSERT INTO big SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)", JSON.stringify([[(2 ** 41 + 7) * 4096, 2 ** 41 + 7]]));
    const all = this.run("SELECT r, ct, r = CAST(ct * 4096 AS INTEGER) AS same FROM big ORDER BY r");
    if (all.length !== 4 || all.some((x) => x.r !== x.ct * 4096 || x.same !== 1) || this.run("SELECT ct FROM big WHERE r = ?", cts[1] * 4096)[0]?.ct !== cts[1]) throw new Error("big: " + JSON.stringify(all));
  }
  async fetch(req) {
    const { l, op, from, to } = await req.json();
    sorted = (req.headers.get("x-object") ?? "").startsWith("time");
    check = (req.headers.get("x-object") ?? "").includes("check");
    this.r = this.w = 0;
    if (op === "setup") this.setup(l);
    else if (op === "big") this.big();
    else if (op === "batch") for (let n = from; n < to; n += 500) this.batch(l, n, n + 500);
    else for (let n = from; n < to; n++) this[op](l, n);
    return Response.json({ r: this.r, w: this.w, size: this.ctx.storage.sql.databaseSize });
  }
}
export default { fetch: (req, env) => { const l = new URL(req.url).pathname + (req.headers.get("x-object") ?? ""); return env.D.get(env.D.idFromName(l)).fetch(req); } };`;
const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: "ESModule", path: "worker.mjs", contents: script }], compatibilityDate: "2026-10-01", durableObjects: { D: { className: "D", useSQLite: true } } }));
const call = async (l: string, op: string, from = 0, to = 0, object = "") => {
  const res = await fetch(new URL(`/${l}`, await mf.ready), { method: "POST", headers: { "x-object": object }, body: JSON.stringify({ l, op, from, to }) });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()) as { r: number; w: number; size: number };
};
try {
  for (const l of ["native", "classic", "index", "hash", "map"]) {
    await call(l, "setup");
    const out: string[] = [];
    const timed = async (name: string, op: string, from: number, to: number) => {
      let [r, w, ms, size] = [0, 0, 0, 0];
      for (let n = from; n < to; n += 1000) {
        const t = performance.now();
        const x = await call(l, op, n, n + 1000);
        ms += performance.now() - t;
        (r += x.r), (w += x.w), (size = x.size);
      }
      const k = to - from;
      out.push(`${name}: read ${(r / k).toFixed(1)}, written ${(w / k).toFixed(1)}, ${((ms * 1000) / k).toFixed(1)} µs`);
      return size;
    };
    const size = await timed("insert", "insert", 0, N);
    await call(l, "get", 0, N);
    await timed("get", "get", 0, N);
    await timed("get, no such document", "get", N, N + 1000);
    await timed("delete", "del", 10_000, 14_000);
    console.log(`${l} (${(size / N).toFixed(0)} B/doc)\n  ${out.join("\n  ")}`);
  }
  await call("native", "big", 0, 0, "big");
  console.log("rowids above 2^53: written, found and read back exactly");
  // Two objects of each, one after the other: the machine's noise falls on all.
  const runs = new Map<string, string[]>();
  for (const run of [1, 2]) {
    for (const order of ["id", "time", "time, check"]) {
      for (const l of order === "time, check" ? ["index"] : ["classic", "index"]) {
        const object = `${order}${run}`;
        const out = runs.get(`${l}, file by ${order}`) ?? runs.set(`${l}, file by ${order}`, []).get(`${l}, file by ${order}`)!;
        await call(l, "setup", 0, 0, object);
        for (const what of ["import", "same again"]) {
          let [r, w, ms, size] = [0, 0, 0, 0];
          for (let n = 0; n < N; n += 1000) {
            const t = performance.now();
            const x = await call(l, "batch", n, n + 1000, object);
            ms += performance.now() - t;
            (r += x.r), (w += x.w), (size = x.size);
          }
          out.push(`${what}: ${(size / N).toFixed(0)} B/doc, read ${(r / N).toFixed(1)}, written ${(w / N).toFixed(1)}, ${((ms * 1000) / N).toFixed(1)} µs`);
        }
      }
    }
  }
  for (const [name, out] of runs) console.log(`batches, ${name}\n  ${out.join("\n  ")}`);
} finally {
  await mf.dispose();
}
