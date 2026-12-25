// #244 (docs/design/blob-fields.md §11): the issue's first criterion. A real shard, in workerd through Miniflare with SQLite on
// disk and a local R2, writes 10,000 rows with a body of 250 KB each, in mutations of 10, as fast as it is let: where a mutation is
// refused because too much waits for its copy (`BlobBacklogFull`), the same one is sent again after 200 ms. Synthetic data.
//
// It passes when all bodies are in R2, none waits in the shard, and the database holds less than 1 KB for each row. It stops after
// 3 minutes and says what it has by then. It writes 2.5 GB to a temporary folder, and deletes it.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/blob-copy.ts
//
// The second case is a writer that is faster than the copy: every put takes 200 ms more, and 100 MB may wait in place of 1 GiB, so
// that a run ends in a minute. It passes when writes were refused, the same ones went through later, and no body is missing.
//
//   ROWS=1000 PUT_MS=200 BACKLOG_MB=100 MINUTES=2 bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/blob-copy.ts
//
// Env: ROWS (10000), SIZE (250000), MINUTES (3), PUT_MS (0), BACKLOG_MB (the shard's own limit).
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { convertV4MiniflareOptions, Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const HERE = import.meta.dirname;
const [ROWS, SIZE, MINUTES] = [process.env.ROWS ?? "10000", process.env.SIZE ?? "250000", process.env.MINUTES ?? "3"].map(Number) as [number, number, number];
const PER = 10;
const [PUT_MS, BACKLOG_MB] = [Number(process.env.PUT_MS ?? 0), Number(process.env.BACKLOG_MB ?? 0)];

const worker = `
import { createEmberWorker, Shard as Base, System } from ${JSON.stringify(join(HERE, "../../../packages/runtime/src/index.ts"))};
import { defineSchema, defineTable, mutationGeneric, v } from "@freecorps/ember-server";
export { System };
const schema = defineSchema({ tables: { pages: defineTable({ url: v.string(), html: v.blob() }) } });
const functions = { t: {
  put: mutationGeneric({ args: { from: v.number(), n: v.number(), size: v.number() }, handler: (ctx, a) => {
    for (let i = a.from; i < a.from + a.n; i++) { const head = "<p>" + i + "</p>"; ctx.db.insert("pages", { url: "/" + i, html: head + "x".repeat(a.size - head.length) }); }
    return null;
  } }),
} };
const slow = (b) => ({ get: (...a) => b.get(...a), head: (...a) => b.head(...a), list: (...a) => b.list(...a), delete: (...a) => b.delete(...a), put: async (...a) => { await scheduler.wait(${PUT_MS}); return b.put(...a); } });
export class Shard extends Base {
  constructor(ctx, env) { super(ctx, ${PUT_MS} ? { ...env, EMBER_FILES: slow(env.EMBER_FILES) } : env); if (${BACKLOG_MB}) this.storageOpts.blobBacklogBytes = ${BACKLOG_MB} * 1e6; }
  // The object of each body that a document holds and that the shard says is in R2.
  async keys() { return this.ctx.storage.sql.exec("SELECT key FROM _files WHERE state = 'stored' AND refcount = 1").toArray().map((r) => r.key); }
  async put(a) { const r = await this.mutation("org:a", "t:put", a, null, true); return r.ok ? null : r.error.code; }
  async look() {
    const i = await this.inspect();
    return { database: this.ctx.storage.sql.databaseSize, rows: Number(this.ctx.storage.sql.exec("SELECT count(*) AS n FROM pages").one().n), copied: i.stats.blobsCopied, blobs: i.blobs, written: i.rows.written };
  }
}
createEmberWorker({ schema, functions });
export default { async fetch(req, env) {
  const { op, ...a } = await req.json();
  if (op === "bucket") {
    const keys = new Set(await env.SHARD.get(env.SHARD.idFromName("org:a")).keys());
    let n = 0, bytes = 0, cursor;
    do { const p = await env.EMBER_FILES.list({ prefix: "b/", cursor }); for (const o of p.objects) { n++; bytes += o.size; keys.delete(o.key); } cursor = p.truncated ? p.cursor : undefined; } while (cursor);
    return Response.json({ n, bytes, missing: keys.size });
  }
  return Response.json((await env.SHARD.get(env.SHARD.idFromName("org:a"))[op](a)) ?? null);
} };`;
const out = await build({ stdin: { contents: worker, resolveDir: join(HERE, "../../../packages/runtime"), loader: "js" }, bundle: true, write: false, format: "esm", target: "es2023", conditions: ["@freecorps/ember-source", "workerd", "worker"], external: ["cloudflare:*", "node:*"], logLevel: "error" });

type Look = { database: number; rows: number; copied: number; blobs: { bodies: number; bytes: number; lastError: string | null } | null; written: number };
const dir = mkdtempSync(join(tmpdir(), "ember-blob-copy-"));
const mf = new Miniflare(convertV4MiniflareOptions({
  defaultPersistRoot: dir,
  workers: [{ name: "blob-copy", modules: [{ type: "ESModule", path: "worker.mjs", contents: out.outputFiles[0]!.text }], compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"], durableObjects: { SHARD: { className: "Shard", useSQLite: true }, SYSTEM: { className: "System", useSQLite: true } }, r2Buckets: ["EMBER_FILES"], bindings: { EMBER_STORAGE_SECRET: "s".repeat(32) } }],
  host: "127.0.0.1",
  port: 0,
} as never));
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
let ok = false;
try {
  const base = (await mf.ready).href;
  const ask = async <T>(o: object): Promise<T> => {
    const r = await fetch(base, { method: "POST", body: JSON.stringify(o) });
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()) as T;
  };
  console.log(`${ROWS} rows of ${SIZE} bytes, ${PER} in a mutation${PUT_MS ? `, ${PUT_MS} ms more for a put, ${BACKLOG_MB || 1074} MB may wait` : ""}; load ${loadavg().map((x) => x.toFixed(0)).join(" ")}, ${process.platform}`);
  const before = await ask<Look>({ op: "look" });
  const start = performance.now();
  const seconds = () => (performance.now() - start) / 1000;
  const late = () => seconds() > MINUTES * 60;
  const times: number[] = [];
  let [refused, highest, waited, next] = [0, before.database, 0, 0];
  let [firstRefused, after] = ["", 0];
  let now = before;
  const look = async () => {
    now = await ask<Look>({ op: "look" });
    highest = Math.max(highest, now.database);
    waited = Math.max(waited, now.blobs?.bytes ?? 0);
  };
  while (next < ROWS && !late()) {
    const t = performance.now();
    const code = await ask<string | null>({ op: "put", from: next, n: Math.min(PER, ROWS - next), size: SIZE });
    if (code === "BlobBacklogFull") {
      refused++;
      await look();
      firstRefused ||= `first refused after ${seconds().toFixed(1)} s, with ${next} rows written and ${mb(now.blobs?.bytes ?? 0)} waiting just after it`;
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }
    if (code) throw new Error(code);
    if (refused) after += PER;
    times.push(performance.now() - t);
    next += PER;
    if (times.length % 5 === 0) await look();
  }
  const written = seconds();
  do {
    await look();
    if (now.blobs?.bodies) await new Promise((r) => setTimeout(r, 200));
  } while (now.blobs?.bodies && !late());
  const total = seconds();
  const r2 = await ask<{ n: number; bytes: number; missing: number }>({ op: "bucket" });
  times.sort((a, b) => a - b);
  const at = (p: number) => times[Math.min(times.length - 1, Math.floor(times.length * p))]!.toFixed(0);
  ok = now.rows === ROWS && r2.n === ROWS && r2.bytes === ROWS * SIZE && now.blobs?.bodies === 0 && (PUT_MS ? refused > 0 && after > 0 : now.database / ROWS < 1000) && r2.missing === 0;
  console.log(`written in ${written.toFixed(0)} s, all copied after ${total.toFixed(0)} s (${(r2.n / total).toFixed(0)} bodies a second); a mutation took ${at(0.5)} ms (p50), ${at(0.99)} ms (p99); ${refused} refused with BlobBacklogFull`);
  if (refused) console.log(`${firstRefused}; ${after} rows written after that`);
  console.log(`database: ${mb(before.database)} before, ${mb(highest)} at its highest, ${mb(now.database)} after, ${(now.database / Math.max(1, now.rows)).toFixed(0)} bytes a row; most that waited: ${mb(waited)}`);
  console.log(`rows ${now.rows}, objects in R2 ${r2.n} with ${mb(r2.bytes)}, ${r2.missing} missing, still waiting ${now.blobs?.bodies}, last error ${now.blobs?.lastError}; SQLite rows written for each document: ${(now.written / Math.max(1, now.rows)).toFixed(1)}`);
  console.log(ok ? "PASS" : late() ? `FAIL: not done after ${MINUTES} minutes` : "FAIL");
} finally {
  await mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
