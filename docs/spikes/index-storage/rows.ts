// Spike for key format 4 (#212, #213): billed rows (`rowsRead`, `rowsWritten`) and time in workerd's Durable Object SQLite of
// a write and a page read, for index keys in the row, in a table per index and in one key table. 10 indexes, 20,000 rows.
//
//   bun docs/spikes/index-storage/rows.ts
import { createRequire } from "node:module";
import { join } from "node:path";
const { Miniflare, convertV4MiniflareOptions } = createRequire(join(import.meta.dirname, "../../../packages/cli/package.json"))("miniflare") as typeof import("miniflare");

const script = `
import { DurableObject } from "cloudflare:workers";
const IX = Array.from({ length: 10 }, (_, i) => i), N = 20000;
// 24 bytes: like a status and a date, without the shard field and the tiebreaker. Even over a scrambled order.
const key = (i, n, v = 0) => { const b = new Uint8Array(24).fill(i + 1); new DataView(b.buffer).setUint32(0, Math.imul(n + 1, 2654435761) >>> 0); b[23] = v; return b; };
const body = "x".repeat(300);
export class D extends DurableObject {
  run(sql, ...p) { const c = this.ctx.storage.sql.exec(sql, ...p); const rows = c.toArray(); this.r += c.rowsRead; this.w += c.rowsWritten; return rows; }
  setup(l) {
    this.r = this.w = 0;
    const cols = l === "column" ? IX.map((i) => ", k" + i + " BLOB").join("") : "";
    this.run("CREATE TABLE e (r INTEGER PRIMARY KEY, body TEXT NOT NULL" + cols + ") STRICT");
    if (l === "column") for (const i of IX) this.run("CREATE INDEX e" + i + " ON e (k" + i + ")");
    if (l === "tables") for (const i of IX) this.run("CREATE TABLE e" + i + " (k BLOB NOT NULL, r INTEGER NOT NULL, PRIMARY KEY (k, r)) STRICT, WITHOUT ROWID");
    if (l === "one") this.run("CREATE TABLE ix (i INTEGER NOT NULL, k BLOB NOT NULL, r INTEGER NOT NULL, PRIMARY KEY (i, k, r)) STRICT, WITHOUT ROWID");
  }
  insert(l, n) {
    if (l === "column") return void this.run("INSERT INTO e VALUES (?, ?" + ", ?".repeat(IX.length) + ")", n, body, ...IX.map((i) => key(i, n)));
    this.run("INSERT INTO e VALUES (?, ?)", n, body);
    if (l === "tables") for (const i of IX) this.run("INSERT INTO e" + i + " VALUES (?, ?)", key(i, n), n);
    else this.run("INSERT INTO ix VALUES " + IX.map(() => "(?, ?, ?)").join(", "), ...IX.flatMap((i) => [i, key(i, n), n]));
  }
  // The body and 4 keys change.
  patch(l, n) {
    if (l === "column") return void this.run("UPDATE e SET body = ?, k0 = ?, k1 = ?, k2 = ?, k3 = ? WHERE r = ?", body, ...[0, 1, 2, 3].map((i) => key(i, n, 1)), n);
    this.run("UPDATE e SET body = ? WHERE r = ?", body, n);
    for (const i of [0, 1, 2, 3]) {
      if (l === "tables") this.run("UPDATE e" + i + " SET k = ? WHERE k = ? AND r = ?", key(i, n, 1), key(i, n), n);
      else this.run("UPDATE ix SET k = ? WHERE i = ? AND k = ? AND r = ?", key(i, n, 1), i, key(i, n), n);
    }
  }
  page(l, n) {
    const lo = key(5, n), hi = new Uint8Array([255]);
    const rows = l === "column" ? this.run("SELECT r, body, k5 FROM e INDEXED BY e5 WHERE k5 >= ? AND k5 < ? ORDER BY k5, r LIMIT 50", lo, hi)
      : l === "tables" ? this.run("SELECT e.r, e.body, x.k FROM e5 x CROSS JOIN e ON e.r = x.r WHERE x.k >= ? AND x.k < ? ORDER BY x.k, x.r LIMIT 50", lo, hi)
      : this.run("SELECT e.r, e.body, x.k FROM ix x CROSS JOIN e ON e.r = x.r WHERE x.i = 5 AND x.k >= ? AND x.k < ? ORDER BY x.k, x.r LIMIT 50", lo, hi);
    return rows.map((x) => x.r).join();
  }
  // A page that starts in the middle of a group of 10,000 equal keys (a status), after row \`n\`: one row-value bound, and the
  // group's end apart. SQLite seeks the index by the key only for the first.
  group() {
    this.run("CREATE TABLE g (r INTEGER PRIMARY KEY, body TEXT NOT NULL, k BLOB) STRICT");
    this.run("CREATE INDEX gk ON g (k)");
    this.run("INSERT INTO g WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 20000) SELECT n, ?, CASE WHEN n % 2 THEN x'01' ELSE x'02' END FROM c", body);
  }
  one(l, n) { return this.run("SELECT r, body FROM g INDEXED BY gk WHERE (k, r) > (x'01', ?) AND k < x'ff' ORDER BY k, r LIMIT 50", 10000 + n).map((x) => x.r).join(); }
  split(l, n) {
    const rows = this.run("SELECT r, body FROM g INDEXED BY gk WHERE k = x'01' AND r > ? ORDER BY r LIMIT 50", 10000 + n);
    if (rows.length < 50) rows.push(...this.run("SELECT r, body FROM g INDEXED BY gk WHERE k > x'01' AND k < x'ff' ORDER BY k, r LIMIT ?", 50 - rows.length));
    return rows.map((x) => x.r).join();
  }
  del(l, n) {
    this.run("DELETE FROM e WHERE r = ?", n);
    if (l === "tables") for (const i of IX) this.run("DELETE FROM e" + i + " WHERE k = ? AND r = ?", key(i, n), n);
    if (l === "one") for (const i of IX) this.run("DELETE FROM ix WHERE i = ? AND k = ? AND r = ?", i, key(i, n), n);
  }
  async fetch(req) {
    const { l, op, from, to } = await req.json();
    this.r = this.w = 0;
    // Of the rows of every page, so that two layouts, or two ways to read, are compared on all of them.
    let seen = 0;
    if (op === "setup") this.setup(l);
    else for (let n = from; n < to; n++) { const x = this[op](l, n); if (typeof x === "string") for (let i = 0; i < x.length; i++) seen = (Math.imul(seen, 31) + x.charCodeAt(i)) | 0; }
    return Response.json({ seen, r: this.r, w: this.w, size: this.ctx.storage.sql.databaseSize });
  }
}
export default { fetch: (req, env) => { const l = new URL(req.url).pathname; return env.D.get(env.D.idFromName(l)).fetch(req); } };`;
const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: "ESModule", path: "worker.mjs", contents: script }], compatibilityDate: "2026-10-01", durableObjects: { D: { className: "D", useSQLite: true } } }));
const call = async (l: string, op: string, from = 0, to = 0) => (await (await fetch(new URL(`/${l}`, await mf.ready), { method: "POST", body: JSON.stringify({ l, op, from, to }) })).json()) as { seen: number; r: number; w: number; size: number };
const pages = new Set<string>();
let read = "";
try {
  for (const l of ["column", "tables", "one"]) {
    await call(l, "setup");
    const out: string[] = [];
    const timed = async (name: string, op: string, from: number, to: number, step = to - from) => {
      let [r, w, ms, size] = [0, 0, 0, 0];
      for (let n = from; n < to; n += step) {
        const t = performance.now();
        const x = await call(l, op, n, n + step);
        ms += performance.now() - t;
        (r += x.r), (w += x.w), (size = x.size);
        if (op === "page") read += `${x.seen},`;
      }
      if (op === "page") pages.add(read);
      read = "";
      const k = to - from;
      out.push(`${name}: read ${(r / k).toFixed(1)}, written ${(w / k).toFixed(1)}, ${((ms * 1000) / k).toFixed(1)} µs`);
      return size;
    };
    const size = await timed("insert", "insert", 0, 20_000, 1_000);
    for (let i = 0; i < 2; i++) await timed("page of 50", "page", 0, 2_000, 1_000);
    await timed("patch, 4 keys", "patch", 0, 4_000, 1_000);
    await timed("delete", "del", 10_000, 14_000, 1_000);
    console.log(`${l} (${(size / 20_000).toFixed(0)} B/doc)\n  ${out.join("\n  ")}`);
  }
  await call("group", "group", 0, 1);
  const at: number[] = [];
  for (const op of ["one", "split"]) {
    await call("group", op, 0, 500);
    const t = performance.now();
    const x = await call("group", op, 0, 500);
    at.push(x.seen);
    console.log(`page of 50 inside a group of equal keys, ${op}: read ${(x.r / 500).toFixed(1)}, ${((performance.now() - t) * 2).toFixed(1)} µs`);
  }
  if (at[0] !== at[1]) throw new Error("the two ways to read a group gave different pages");
  if (pages.size !== 1) throw new Error("the layouts gave different pages");
} finally {
  await mf.dispose();
}
