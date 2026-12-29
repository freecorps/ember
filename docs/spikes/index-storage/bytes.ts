// Spike for key format 4 (#212, #213, #214): bytes per document and raw SQLite write cost of ways to store index keys, on the
// fixture of `bench:storage` (50k rows, 14 indexes). Plain SQL, no engine: it compares layouts, not implementations.
//
//   node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings docs/spikes/index-storage/bytes.ts [layout]
import { DatabaseSync } from "node:sqlite";
import { encodeKey } from "../../../packages/values/src/index.ts";
import { idMicros } from "../../../packages/server/src/index.ts";
import { fieldOf, encodeFields, tableLayout } from "../../../packages/server/src/layout.ts";
import { storageData, storageSchema } from "../../../bench/megatenant/storage-shape.ts";

const ROWS = Number(process.env.ROWS ?? 50_000);
const t = storageSchema.manifest.tables.entries!;
const layout = tableLayout("entries", t);
const cols = layout.columns.map((c) => c.field);
const every = t.indexes.map((i) => ({ name: i.name, fields: i.fields as string[], sparse: i.sparse === true }));
const docs = [...storageData(ROWS).rows({ tables: ["entries"] })].map((r) => r.doc as Record<string, unknown> & { _id: string; _creationTime: number });

type Key = (doc: (typeof docs)[number], fields: string[]) => Uint8Array;
const today: Key = (d, f) => encodeKey([...f, "_creationTime", "_id"].map((x) => fieldOf(d, x)));
const rowid: Key = (d, f) => encodeKey(f.map((x) => fieldOf(d, x)));
const elided: Key = (d, f) => encodeKey((f[0] === "orgId" ? f.slice(1) : f).map((x) => fieldOf(d, x)));
type Where = "column" | "tables" | "one" | "native";
const LAYOUTS: Record<string, { where: Where; key: Key; elide?: boolean; noShardOnly?: boolean }> = {
  "today: column + index": { where: "column", key: today },
  "column + index, rowid tiebreak": { where: "column", key: rowid },
  "column + index, rowid, elided": { where: "column", key: elided },
  "same, and no index on the shard key alone": { where: "column", key: elided, noShardOnly: true },
  "a table per index, rowid": { where: "tables", key: rowid },
  "a table per index, rowid, elided": { where: "tables", key: elided },
  "one key table per table, rowid": { where: "one", key: rowid },
  "one key table per table, rowid, elided": { where: "one", key: elided },
  "native columns (order not right)": { where: "native", key: rowid },
  "native columns, elided (order not right)": { where: "native", key: rowid, elide: true },
};

for (const [name, l] of Object.entries(LAYOUTS)) {
  if (process.argv[2] && !name.includes(process.argv[2])) continue;
  // Elided, an index on the shard key alone has an empty key: `_rowid` is its order, so it needs no column and no index.
  const indexes = l.noShardOnly ? every.filter((i) => i.fields.join() !== "orgId") : every;
  const db = new DatabaseSync(":memory:");
  const base = [`"_rowid" INTEGER PRIMARY KEY`, `"_id" TEXT NOT NULL`, `"_creationTime" REAL NOT NULL`, ...layout.columns.map((c) => `"${c.field}" ${c.spec.sqlType}`), `"_json" TEXT NOT NULL`];
  const keyCols = l.where === "column" ? indexes.map((i) => `"_k_${i.name}"`) : [];
  db.exec(`CREATE TABLE e (${[...base, ...keyCols.map((k) => `${k} BLOB`)].join(", ")}) STRICT`);
  if (l.where === "column") for (const i of indexes) db.exec(`CREATE INDEX "${i.name}" ON e ("_k_${i.name}")${i.sparse ? ` WHERE "_k_${i.name}" IS NOT NULL` : ""}`);
  if (l.where === "tables") for (const i of indexes) db.exec(`CREATE TABLE "${i.name}" (k BLOB NOT NULL, r INTEGER NOT NULL, PRIMARY KEY (k, r)) STRICT, WITHOUT ROWID`);
  if (l.where === "one") db.exec(`CREATE TABLE ix (i INTEGER NOT NULL, k BLOB NOT NULL, r INTEGER NOT NULL, PRIMARY KEY (i, k, r)) STRICT, WITHOUT ROWID`);
  if (l.where === "native")
    for (const i of indexes) {
      const f = l.elide && i.fields[0] === "orgId" && i.fields.length > 1 ? i.fields.slice(1) : i.fields;
      db.exec(`CREATE INDEX "${i.name}" ON e (${f.map((x) => (cols.includes(x) ? `"${x}"` : `json_extract("_json", '$.${x}')`)).join(", ")})${i.sparse ? ` WHERE "${i.fields[0]}" IS NOT NULL` : ""}`);
    }
  const all = ["_rowid", "_id", "_creationTime", ...cols, "_json"].map((c) => `"${c}"`).concat(keyCols);
  const row = db.prepare(`INSERT INTO e (${all.join(", ")}) VALUES (${all.map(() => "?").join(", ")})`);
  const tables = l.where === "tables" ? indexes.map((i) => db.prepare(`INSERT INTO "${i.name}" VALUES (?, ?)`)) : [];
  const one = new Map<number, ReturnType<typeof db.prepare>>();
  const t0 = performance.now();
  for (let n = 0; n < docs.length; n += 100) {
    db.exec("BEGIN");
    for (const d of docs.slice(n, n + 100)) {
      const r = idMicros(d._id)!;
      const f = encodeFields(layout, d);
      const keys = l.where === "native" ? [] : indexes.map((i) => (i.sparse && i.fields.some((x) => fieldOf(d, x) === undefined) ? null : l.key(d, i.fields)));
      row.run(r, d._id, d._creationTime, ...cols.map((c) => f[c] ?? null), f._json as string, ...(l.where === "column" ? keys : []));
      if (l.where === "tables") keys.forEach((k, i) => k && tables[i]!.run(k, r));
      if (l.where === "one") {
        const args = keys.flatMap((k, i) => (k ? [i, k, r] : []));
        let s = one.get(args.length);
        if (!s) one.set(args.length, (s = db.prepare(`INSERT INTO ix VALUES ${Array(args.length / 3).fill("(?, ?, ?)").join(", ")}`)));
        s.run(...args);
      }
    }
    db.exec("COMMIT");
  }
  const us = ((performance.now() - t0) * 1000) / docs.length;
  const s = db.prepare(`SELECT sum(pgsize) AS bytes, sum(CASE WHEN name = 'e' THEN pgsize ELSE 0 END) AS own, sum(pgsize - unused) AS used FROM dbstat WHERE name <> 'sqlite_schema'`).get() as Record<string, number>;
  const per = (x: number) => (x / docs.length).toFixed(1).padStart(8);
  console.log(`${name.padEnd(42)} ${per(s.bytes!)} B/doc  row ${per(s.own!)}  keys ${per(s.bytes! - s.own!)}  used ${per(s.used!)}  ${(10e9 / (s.bytes! / docs.length) / 1e6).toFixed(2)} M in 10 GB  insert ${us.toFixed(1)} µs`);
  db.close();
}
