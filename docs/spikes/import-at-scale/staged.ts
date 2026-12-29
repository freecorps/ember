// Prototype of a staged import (#223), for its numbers only: no resume, no files, no checks.
//   1. plan: every document goes through the import's own pipeline, and to one of PARTS files on disk by a hash of its shard;
//   2. load: a part is read, sorted by (shard, table, _creationTime, _id) and sent; each shard has one batch under way, WINDOW in all.
//
//   bun --conditions=@freecorps/ember-source docs/spikes/import-at-scale/staged.ts     (under the heavy lock; ROWS, SHARDS, RTT in ms, WINDOW, PARTS)
//
// The target answers after RTT and stores nothing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeJson } from "../../../packages/values/src/index.ts";
import { loadProject } from "../../../packages/cli/src/config.ts";
import { loadImport, makePipeline, openConvexSnapshot } from "../../../packages/cli/src/import-convex.ts";
import { snapshot } from "../../../bench/megatenant/import-snapshot.ts";

const env = (k: string, d: number) => Number(process.env[k] ?? d);
const [ROWS, SHARDS, RTT, WINDOW, PARTS] = [env("ROWS", 100_000), env("SHARDS", 5000), env("RTT", 30), env("WINDOW", 64), env("PARTS", 64)];
const BENCH = join(import.meta.dirname, "../../../bench/megatenant");

const job = process.env.CASE;
if (!job) {
  const dir = mkdtempSync(join(tmpdir(), "ember-staged-"));
  try {
    await snapshot(join(dir, "s.zip"), ROWS, SHARDS);
    // Its own process, for its memory.
    process.stdout.write(execFileSync(process.execPath, ["--conditions=@freecorps/ember-source", import.meta.filename], { env: { ...process.env, CASE: dir }, encoding: "utf8" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  const project = loadProject(BENCH);
  const { manifest, config } = await loadImport(project);
  const snap = await openConvexSnapshot(join(job, "s.zip"));
  const pipe = makePipeline(manifest, config, [...snap.tables.keys()]);
  mkdirSync(join(job, "parts"));
  const parts = Array.from({ length: PARTS }, (_, i) => ({ path: join(job, "parts", `${i}`), fd: openSync(join(job, "parts", `${i}`), "w"), lines: [] as string[], bytes: 0, size: 0 }));
  const partOf = new Map<string, number>();
  const write = (p: (typeof parts)[number]) => {
    const b = Buffer.from(p.lines.join(""));
    writeSync(p.fd, b);
    (p.size += b.length), (p.lines = []), (p.bytes = 0);
  };
  let t = performance.now();
  let docs = 0;
  for (const [i, table] of pipe.order.entries()) {
    for await (const text of snap.zip.lines(snap.tables.get(table)!)) {
      const { doc, shard } = pipe.route(table, JSON.parse(text) as Record<string, unknown>);
      if (!shard) continue;
      let n = partOf.get(shard);
      if (n === undefined) partOf.set(shard, (n = createHash("sha256").update(shard).digest().readUInt32LE(0) % PARTS));
      const line = `${shard}\t${i}\t${doc._creationTime}\t${doc._id}\t${encodeJson(doc)}\n`;
      const p = parts[n]!;
      p.lines.push(line);
      if ((p.bytes += line.length) > 1 << 20) write(p);
      docs++;
    }
  }
  for (const p of parts) write(p), closeSync(p.fd);
  const planned = (performance.now() - t) / 1000;

  t = performance.now();
  let [batches, sent, under, most, late] = [0, 0, 0, 0, ""];
  const free: Array<() => void> = [];
  const send = async (rows: string[]) => {
    if (under >= WINDOW) await new Promise<void>((r) => free.push(r));
    most = Math.max(most, ++under);
    new TextEncoder().encode(`{"docs":[${rows.join(",")}]}`);
    await new Promise((r) => setTimeout(r, RTT));
    batches++, (sent += rows.length), under--;
    free.shift()?.();
  };
  const load = async (path: string) => {
    const rows = readFileSync(path, "utf8").split("\n").slice(0, -1).map((l) => {
      const [shard, table, ct, id] = l.split("\t", 4) as [string, string, string, string];
      return { shard, table: Number(table), ct: Number(ct), id, json: l.slice(shard.length + table.length + ct.length + id.length + 4) };
    });
    rows.sort((a, b) => (a.shard < b.shard ? -1 : a.shard > b.shard ? 1 : a.table - b.table || a.ct - b.ct || (a.id < b.id ? -1 : 1)));
    const chains: Array<Promise<void>> = [];
    for (let i = 0; i < rows.length; ) {
      const batchesOf: string[][] = [];
      const shard = rows[i]!.shard;
      // Several tables in one request: most shards have few documents of each.
      for (let batch: string[] = [], size = 0; i < rows.length && rows[i]!.shard === shard; i++) {
        if (!batch.length) batchesOf.push(batch);
        batch.push(rows[i]!.json), (size += rows[i]!.json.length);
        if (batch.length === 500 || size > 1_500_000) (batch = []), (size = 0);
      }
      chains.push((async () => { for (const b of batchesOf) await send(b); })());
    }
    await Promise.all(chains);
  };
  // Two parts at a time: the end of one does not leave the window empty.
  const queue = parts.filter((p) => p.size);
  await Promise.all([0, 1].map(async () => { for (let p; (p = queue.shift()); ) await load(p.path); }));
  const loaded = (performance.now() - t) / 1000;
  await snap.zip.close();
  if (sent !== docs) late = ` WRONG: ${sent} of ${docs} sent`;
  const n = (x: number, d = 0) => x.toLocaleString("en-US", { maximumFractionDigits: d });
  const disk = parts.reduce((a, p) => a + p.size, 0);
  console.log(`${n(partOf.size)} shards, ${n(docs)} documents, RTT ${RTT} ms, window ${WINDOW} (${most} used): plan ${n(docs / planned)} documents/s (${n(planned, 1)} s), load ${n(docs / loaded)} documents/s (${n(loaded, 1)} s), ${n(batches)} requests of ${n(docs / batches, 1)}, plan on disk ${n(disk / 1e6)} MB (ZIP ${n(statSync(join(job, "s.zip")).size / 1e6)} MB), largest RSS ${n((process.resourceUsage().maxRSS * 1024) / 1e6)} MB${late}`);
}
