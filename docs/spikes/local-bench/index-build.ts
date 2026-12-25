// #503: what building indexes in the migration's own transaction adds to the request that wakes a shard, at the budget. The
// engine in a Durable Object (workerd through Miniflare, SQLite on disk): a shard with rows, then `migrate()` to a schema
// with new indexes, with the budget and without it (every index staged). Synthetic data.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/index-build.ts
//
// Env: ROWS and BYTES (the budget; default: the runtime's), RUNS (7), ONLY (cases, by a part of their names, with | between them). Evidence: evidence/index-build.json.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { convertV4MiniflareOptions, Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { INDEX_BUILD_BUDGET } from "../../../packages/runtime/src/index-budget.ts";

const HERE = import.meta.dirname;
const budget = { rows: Number(process.env.ROWS ?? INDEX_BUILD_BUDGET.rows), bytes: Number(process.env.BYTES ?? INDEX_BUILD_BUDGET.bytes) };
const RUNS = Number(process.env.RUNS ?? "7");

const worker = `
import { DurableObject } from "cloudflare:workers";
import { createEngine, defineSchema, defineTable, mutationGeneric, v } from "@freecorps/ember-server";
// \`extra\`: number fields more (\`n0\`, \`n1\`, ...), for wide rows, aggregates and keys.
const nums = (k) => Array.from({ length: k }, (_, i) => "n" + i);
const table = (extra = 0) => defineTable({ a: v.string(), n: v.number(), body: v.string(), ...Object.fromEntries(nums(extra).map((f) => [f, v.number()])) });
const words = (bytes, seed) => { let s = ""; for (let i = 0; s.length < bytes; i++) s += ((seed * 2654435761 + i * 40503) >>> 0).toString(36).slice(0, 7) + " "; return s.slice(0, bytes); };
const one = (rows, body, add, extra = 0) => ({ from: () => ({ t: table(extra) }), to: () => ({ t: add(table(extra)) }), rows, body, extra });
const many = (tables) => ({ from: () => Object.fromEntries(Array.from({ length: tables }, (_, i) => ["t" + i, table()])), to: () => Object.fromEntries(Array.from({ length: tables }, (_, i) => ["t" + i, table().index("by_a", ["a"])])), rows: 1, body: 20 });
const agg = (k, by = ["a"]) => (t) => t.aggregate("g", { by, sum: nums(k), min: nums(k), max: nums(k) });
const on = (n, fields) => (t) => { for (let i = 0; i < n; i++) t = t.index("by_" + i, fields); return t; };
const db = (n) => (t) => { for (let i = 0; i < n; i++) t = t.index("by_" + i, i % 2 ? ["n"] : ["a", "n"]); return t; };
// About the most rows that fit, by what each kind counts them as (\`buildWeight\`): "left staged" 0 says that they do.
const CASES = {
  "1 row, 1 index": one(1, 20, db(1)),
  "100 small rows, 1 index": one(100, 20, db(1)),
  "small rows at the budget, 1 index": one("rows", 20, db(1)),
  "small rows over it, 1 index": one("over", 20, db(1)),
  "4 KB rows, 1 index": one(250, 4096, db(1)),
  "1 KB rows at the budget, 1 index": one(950, 1000, db(1)),
  "30 rows of 1 MB, 1 index": one(30, 1_000_000, db(1)),
  "1 MB rows, 1 index": one(1, 1_000_000, db(1)),
  "4 KB rows, 4 indexes": one(62, 4096, db(4)),
  "small rows, aggregate, a group each": one(1875, 20, (t) => t.aggregate("g", { by: ["a"], sum: ["n"], min: ["n"], max: ["n"] })),
  "small rows, aggregate of 8 fields": one(397, 20, agg(8), 8),
  "small rows, aggregate of 30 fields": one(114, 20, agg(30), 30),
  "small rows, 30 sums": one(838, 20, (t) => t.aggregate("g", { by: ["a"], sum: nums(30) }), 30),
  "small rows, aggregate of 30 fields, one group": one(114, 20, agg(30, []), 30),
  "1 KB groups, aggregate of 8 fields": one(135, 900, agg(8, ["body"]), 8),
  "1 KB groups, count only": one(680, 1000, (t) => t.aggregate("g", { by: ["body"] })),
  // Each character is two in the group's row, which holds the value as JSON.
  "1 KB of quotes, min and max": one(455, "quotes", (t) => t.aggregate("g", { by: ["a"], min: ["body"], max: ["body"] })),
  "small rows, key of 16 fields": one("rows", 20, on(1, nums(16)), 16),
  "1 KB keys, 1 index": one(950, 1000, on(1, ["body"])),
  "1 KB keys, 16 indexes": one(59, 1000, on(16, ["body"])),
  "120 fields, 1 index": one(700, 20, db(1), 100),
  "120 fields, key of 16": one(700, 20, on(1, nums(16)), 100),
  "small rows, search": one("rows", 60, (t) => t.searchIndex("s", { searchField: "body" })),
  "4 KB rows, search": one(90, 4096, (t) => t.searchIndex("s", { searchField: "body" })),
  "4 KB rows, trigram search": one(9, 4096, (t) => t.searchIndex("s", { searchField: "body", tokenizer: "trigram" })),
  "100 tables of 1 row, 1 index each": many(100),
  "330 tables of 1 row, 1 index each": many(330),
};
export class Bench extends DurableObject {
  async run({ name, budget }) {
    const c = CASES[name], sql = this.ctx.storage.sql;
    const driver = {
      exec: (s, ...p) => { const cur = sql.exec(s, ...p); const rows = cur.toArray(); return { rows, rowsRead: cur.rowsRead, rowsWritten: cur.rowsWritten }; },
      transaction: (f) => this.ctx.storage.transactionSync(f),
    };
    const n = c.rows === "rows" ? budget.max - 5 : c.rows === "over" ? budget.max * 3 : c.rows;
    const v1 = createEngine({ schema: defineSchema({ tables: c.from() }), driver });
    v1.migrate();
    const tables = Object.keys(c.from());
    const step = c.body > 100_000 ? 10 : 100;
    for (let i = 0; i < n; i += step) {
      v1.runMutation(mutationGeneric((ctx) => { for (const t of tables) for (let k = i; k < Math.min(n, i + step); k++) ctx.db.insert(t, { a: "a" + ((k * 7919) % 100003), n: k, body: c.body === "quotes" ? '"'.repeat(990) + String(k).padStart(10, "0") : words(c.body, k + 1), ...Object.fromEntries(nums(c.extra ?? 0).map((f, j) => [f, k * (j + 1)])) }); }), {});
      await this.ctx.storage.sync();
    }
    const v2 = createEngine({ schema: defineSchema({ tables: c.to() }), driver, ...(budget.on ? { indexBuildBudget: { rows: budget.rows, bytes: budget.bytes } } : {}) });
    sql.exec("CREATE TABLE mark (k TEXT PRIMARY KEY, v TEXT)");
    await this.ctx.storage.sync();
    // As a shard's boot does it: the mark first, stored for good, when there is something to build.
    let written = 0, read = 0;
    const exec = driver.exec;
    driver.exec = (s, ...p) => { const r = exec(s, ...p); written += r.rowsWritten; read += r.rowsRead; return r; };
    const at = performance.now();
    if (v2.buildsIndexes()) {
      sql.exec("INSERT INTO mark VALUES ('index_build', 'v2')");
      await this.ctx.storage.sync();
    }
    const report = this.ctx.storage.transactionSync(() => { const r = v2.migrate(); sql.exec("DELETE FROM mark"); return r; });
    const ms = performance.now() - at;
    await this.ctx.storage.sync();
    const durable = performance.now() - at;
    return { ms, durable, written, read, staged: report.staged.length, left: sql.exec("SELECT cursor FROM _ember_indexes").toArray().length };
  }
}
export default { async fetch(req, env) {
  const o = await req.json();
  if (o.list) return Response.json(Object.keys(CASES));
  return Response.json(await env.BENCH.get(env.BENCH.newUniqueId()).run(o));
} };`;

const out = await build({ stdin: { contents: worker, resolveDir: join(HERE, "../../../packages/runtime"), loader: "js" }, bundle: true, write: false, format: "esm", target: "es2023", conditions: ["@freecorps/ember-source", "workerd", "worker"], external: ["cloudflare:*"], logLevel: "error" });
const dir = mkdtempSync(join(tmpdir(), "ember-index-build-"));
const mf = new Miniflare(convertV4MiniflareOptions({
  defaultPersistRoot: dir,
  workers: [{ name: "index-build", modules: [{ type: "ESModule", path: "worker.mjs", contents: out.outputFiles[0]!.text }], compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"], durableObjects: { BENCH: { className: "Bench", useSQLite: true } } }],
  host: "127.0.0.1",
  port: 0,
} as never));
const base = (await mf.ready).href;
const ask = async (o: unknown) => {
  const r = await fetch(base, { method: "POST", body: JSON.stringify(o) });
  if (!r.ok) throw new Error(await r.text());
  return (await r.json()) as any;
};
const stat = (xs: number[]) => ({ median: +[...xs].sort((a, b) => a - b)[xs.length >> 1]!.toFixed(1), min: +Math.min(...xs).toFixed(1), max: +Math.max(...xs).toFixed(1) });
const result: Record<string, unknown> = { at: new Date().toISOString().slice(0, 10), budget, runs: RUNS, loadavg: loadavg().map((x) => +x.toFixed(1)), cases: {} };
try {
  for (const name of (await ask({ list: true })) as string[]) {
    if (process.env.ONLY && !process.env.ONLY.split("|").some((x) => name.includes(x))) continue;
    const off = [], on = [];
    // In turns, after one of each that is not counted: the machine's load meets both.
    for (let i = 0; i <= RUNS; i++) for (const [o, xs] of [[false, off], [true, on]] as const) {
      const r = await ask({ name, budget: { ...budget, max: budget.rows, on: o } });
      if (i) (xs as any[]).push(r);
    }
    const row = { staged: stat(off.map((r: any) => r.ms)), built: stat(on.map((r: any) => r.ms)), durable: { staged: stat(off.map((r: any) => r.durable)), built: stat(on.map((r: any) => r.durable)) }, rowsWritten: (on[0] as any).written, rowsRead: (on[0] as any).read, leftStaged: (on[0] as any).staged };
    (result.cases as Record<string, unknown>)[name] = row;
    const f = (s: ReturnType<typeof stat>) => `${s.median} (${s.min} to ${s.max})`;
    console.log(`${name.padEnd(40)} staged ${f(row.staged).padEnd(24)} built ${f(row.built).padEnd(24)} durable ${row.durable.staged.median} -> ${row.durable.built.median}   rows written ${row.rowsWritten}   rows read ${row.rowsRead}   left staged ${row.leftStaged}`);
  }
} finally {
  await mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
if (!process.env.ONLY && !process.env.ROWS && !process.env.BYTES) writeFileSync(resolve(HERE, "evidence/index-build.json"), JSON.stringify(result, null, 2) + "\n");
