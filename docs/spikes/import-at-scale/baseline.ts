// Baseline of `ember import convex` as it is (#223): how full its batches are, how fast the CLI itself is and what it holds in memory,
// by the number of shards. The documents are bench/megatenant's (#233), written as Convex exports them: Convex ids, in their order.
//
//   bun --conditions=@freecorps/ember-source docs/spikes/import-at-scale/baseline.ts        (under the heavy lock; ROWS=100000 SHARDS=1,100,5000)
//
// The target answers at once and stores nothing: this is the CLI alone. Each case runs in its own process, for its memory.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "../../../packages/cli/src/config.ts";
import { importConvex } from "../../../packages/cli/src/import-convex.ts";
import { snapshot } from "../../../bench/megatenant/import-snapshot.ts";

const ROWS = Number(process.env.ROWS ?? 100_000);
const SHARDS = (process.env.SHARDS ?? "1,100,5000").split(",").map(Number);
const BENCH = join(import.meta.dirname, "../../../bench/megatenant");

const job = process.env.CASE;
if (job) {
  const { zip, state } = JSON.parse(job) as { zip: string; state: string };
  const project = { ...loadProject(BENCH), stateDir: state };
  let [batches, begins, others, docs, bytes] = [0, 0, 0, 0, 0];
  const fetch = (async (input: URL | string, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/import/batch")) {
      const body = init!.body as Uint8Array;
      const n = (JSON.parse(new TextDecoder().decode(body)) as { docs: unknown[] }).docs.length;
      batches++, (docs += n), (bytes += body.byteLength);
      return Response.json({ ok: true, value: { written: n, invalid: [] } });
    }
    path.endsWith("/import/begin") ? begins++ : others++;
    return Response.json({ ok: true, value: {} });
  }) as unknown as typeof globalThis.fetch;
  const t = performance.now();
  await importConvex({ project, zip, target: { url: "http://127.0.0.1:1", adminToken: "x", fetch } });
  const s = (performance.now() - t) / 1000;
  const cpu = process.cpuUsage();
  console.log(JSON.stringify({ docs, bytes, batches, begins, others, s, cpu: (cpu.user + cpu.system) / 1e6, rss: process.resourceUsage().maxRSS * 1024 }));
} else {
  const dir = mkdtempSync(join(tmpdir(), "ember-import-"));
  try {
    console.log(`| Shards | Documents | ZIP | Batches | Documents a batch | Requests | CLI, documents/s | Largest RSS |\n|---|---|---|---|---|---|---|---|`);
    for (const shards of SHARDS) {
      const zip = join(dir, `s${shards}.zip`);
      await snapshot(zip, ROWS, shards);
      const out = execFileSync(process.execPath, ["--conditions=@freecorps/ember-source", import.meta.filename], { env: { ...process.env, CASE: JSON.stringify({ zip, state: join(dir, `state${shards}`) }) }, encoding: "utf8", maxBuffer: 1 << 28 });
      const r = JSON.parse(out.trim().split("\n").at(-1)!);
      const n = (x: number, d = 0) => x.toLocaleString("en-US", { maximumFractionDigits: d });
      console.log(`| ${n(shards)} | ${n(r.docs)} | ${n(statSync(zip).size / 1e6, 1)} MB | ${n(r.batches)} | ${n(r.docs / r.batches, 1)} | ${n(r.batches + r.begins + r.others)} | ${n(r.docs / r.s)} | ${n(r.rss / 1e6)} MB |`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
