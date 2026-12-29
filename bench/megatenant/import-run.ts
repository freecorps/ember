// The import benchmark (#223): `ember import convex` with this workspace's documents as a Convex snapshot. Writes evidence/import.{json,md}.
//
//   bun run bench:import        (under the heavy lock; a few minutes, most of them the large case)
//
//   ROWS=100000             documents in each snapshot
//   SHARDS=1,100,5000       how many shards they go to: one case each, against a target that answers after RTT and stores nothing
//   RTT=30                  milliseconds
//   REAL=100                shards of the case with a real runtime (Miniflare, SQLite on disk), verified after it; 0: none
//   CONCURRENCY=64          requests under way
//   LARGE=4000000           documents of the case for the memory, a quarter of them parents of the others; 0: none
//   LARGE_SHARDS=50000      its shards
//   SKEWED_SHARDS=2000      the same number of documents again, in so many shards of very different sizes; 0: none
//
// Each case is a process of its own, for its memory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorker } from "../../packages/cli/src/build.ts";
import { loadProject } from "../../packages/cli/src/config.ts";
import { importConvex, verifyConvex, type ImportTarget } from "../../packages/cli/src/import-convex.ts";
import { startLocal } from "../../packages/cli/src/local.ts";
import { largeSnapshot, snapshot } from "./import-snapshot.ts";
import { requireHeavyLock } from "./lock.ts";

type Case = { zip: string; state: string; rtt: number; concurrency: number; real: boolean };
type Result = {
  documents: number; requests: number; batches: number; mostAtOnce: number; batchMs: number;
  planS: number; loadS: number; restS: number; rssMB: number; cpuS: number;
  verifyS: number; pairs?: number; mismatches?: number;
};

const int = (k: string, d: number) => {
  const x = Number(process.env[k] || d);
  if (!Number.isSafeInteger(x) || x < 0) throw new Error(`${k}=${process.env[k]} must be a whole number`);
  return x;
};

async function run(c: Case): Promise<Result> {
  const project = { ...loadProject(import.meta.dirname), stateDir: c.state };
  const real = c.real ? await startLocal(project, await buildWorker(project), { vars: { EMBER_ADMIN_TOKEN: "bench" } }) : null;
  const url = real?.url.href ?? "http://127.0.0.1:1/";
  let [requests, batches, documents, active, mostAtOnce, batchMs] = [0, 0, 0, 0, 0, 0];
  let [first, last] = [0, 0];
  const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const at = performance.now();
    first ||= at;
    requests++;
    if (String(input).endsWith("/capabilities") && !real) return Response.json({ features: ["import/load", "import/hash/tables"] });
    const batch = String(input).endsWith("/import/load");
    if (batch) mostAtOnce = Math.max(mostAtOnce, ++active);
    try {
      if (real) return await fetch(input, init);
      const tables = batch ? (JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as { tables: Array<{ table: string; docs: unknown[] }> }).tables.map((t) => ({ table: t.table, written: t.docs.length, invalid: [] })) : [];
      await new Promise((r) => setTimeout(r, c.rtt));
      // (To verify, every shard is empty: what it finds is not looked at, only how long it takes.)
      const hashes = new URL(String(input)).searchParams.get("tables")?.split(",").map((table) => ({ table, count: 0, sum: "0" }));
      return Response.json({ ok: true, value: hashes ? { tables: hashes, next: null } : batch ? { state: "applied", tables } : {} });
    } finally {
      if (batch) (active--, batches++, (last = performance.now()), (batchMs += last - at));
    }
  };
  const target: ImportTarget = { url, adminToken: "bench", fetch: send as typeof fetch };
  const start = performance.now();
  const cpu = process.cpuUsage();
  const r = await importConvex({ project, zip: c.zip, target, concurrency: c.concurrency });
  const end = performance.now();
  const used = process.cpuUsage(cpu);
  for (const t of Object.values(r.tables)) documents += t.imported;
  const s = (ms: number) => Math.round(ms) / 1000;
  const out: Result = { documents, requests, batches, mostAtOnce, batchMs: Math.round((10 * batchMs) / batches) / 10, planS: s(first - start), loadS: s(last - first), restS: s(end - last), rssMB: Math.round((process.resourceUsage().maxRSS * (process.versions.bun ? 1 : 1024)) / 1e6), cpuS: s((used.user + used.system) / 1000), verifyS: 0 };
  const from = performance.now();
  const v = await verifyConvex({ project, zip: c.zip, target: real ? { url, adminToken: "bench" } : target, concurrency: c.concurrency });
  out.verifyS = s(performance.now() - from);
  if (real) {
    Object.assign(out, { pairs: v.compared, mismatches: v.mismatches.length });
    await real.mf.dispose();
  }
  return out;
}

if (process.env.CASE) {
  const out = await run(JSON.parse(process.env.CASE) as Case);
  writeFileSync(process.env.OUT!, JSON.stringify(out));
  process.exit(0);
}

requireHeavyLock("import");
const [rows, rtt, real, concurrency] = [int("ROWS", 100_000), int("RTT", 30), int("REAL", 100), int("CONCURRENCY", 64)];
const [large, largeShards, skewedShards] = [int("LARGE", 4_000_000), int("LARGE_SHARDS", 50_000), int("SKEWED_SHARDS", 2_000)];
const shards = (process.env.SHARDS || "1,100,5000").split(",").map(Number);
const dir = mkdtempSync(join(tmpdir(), "ember-bench-import-"));
const results: Array<Result & { shards: number; real: boolean; large: boolean; skewed: boolean; zipMB: number }> = [];
try {
  const cases = [
    ...shards.map((n) => ({ n, real: false, large: false, skewed: false })),
    ...(large ? [{ n: largeShards, real: false, large: true, skewed: false }] : []),
    ...(large && skewedShards ? [{ n: skewedShards, real: false, large: true, skewed: true }] : []),
    ...(real ? [{ n: real, real: true, large: false, skewed: false }] : []),
  ];
  for (const [i, c] of cases.entries()) {
    const zip = join(dir, `${i}.zip`);
    await (c.large ? largeSnapshot(zip, large, c.n, c.skewed) : snapshot(zip, rows, c.n));
    const job: Case = { zip, state: join(dir, `state-${i}`), rtt, concurrency, real: c.real };
    const out = join(dir, "out.json");
    execFileSync(process.execPath, [...process.execArgv, import.meta.filename], { env: { ...process.env, CASE: JSON.stringify(job), OUT: out }, stdio: ["ignore", "ignore", "inherit"] });
    const r = { shards: c.n, real: c.real, large: c.large, skewed: c.skewed, zipMB: Math.round(statSync(zip).size / 1e5) / 10, ...(JSON.parse(execFileSync("cat", [out], { encoding: "utf8" })) as Result) };
    results.push(r);
    console.log(JSON.stringify(r));
    rmSync(job.state, { recursive: true, force: true });
    rmSync(zip);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const git = (...a: string[]) => execFileSync("git", a, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const dirty = execFileSync("git", ["status", "--porcelain", "--", "packages", "bench", ":(exclude)bench/megatenant/evidence"], { cwd: git("rev-parse", "--show-toplevel"), encoding: "utf8" }).split("\n").filter(Boolean).map((l) => l.slice(3));
const n = (x: number, d = 0) => x.toLocaleString("en-US", { maximumFractionDigits: d });
const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
const md = [
  "# Import benchmark (#223): `ember import convex` from a snapshot",
  "",
  `Commit \`${commit.slice(0, 10)}\`${dirty.length ? ` (uncommitted changes: ${dirty.join(", ")})` : ""}, ${new Date().toISOString().slice(0, 10)}; ${cpus()[0]?.model ?? "unknown CPU"}, ${runtime}. One run of each case, up to ${concurrency} requests at once.`,
  "",
  `## The command alone`,
  "",
  `The target answers after ${rtt} ms and stores nothing.`,
  "",
  "| Shards | Documents | Requests | Documents a request | Most at once | Plan, documents/s | Load, documents/s | Files and `finish` | Verify, documents/s | Largest RSS |",
  "|---|---|---|---|---|---|---|---|---|---|",
  ...results.filter((r) => !r.real).map((r) => `| ${n(r.shards)}${r.skewed ? ", skewed" : ""} | ${n(r.documents)} | ${n(r.requests)} | ${n(r.documents / r.batches, 1)} | ${r.mostAtOnce} | ${n(r.documents / r.planS)} | ${n(r.documents / r.loadS)} | ${n(r.restS, 1)} s | ${n(r.documents / r.verifyS)} | ${n(r.rssMB)} MB |`),
  "",
  ...results.filter((r) => r.real).flatMap((r) => [
    "## Into a real runtime",
    "",
    "Miniflare with SQLite on disk, on the same machine: what a shard writes in production is not this.",
    "",
    "| Shards | Documents | Documents a request | A request | Load, documents/s | Verify | Pairs of table and shard compared | That differ |",
    "|---|---|---|---|---|---|---|---|",
    `| ${n(r.shards)} | ${n(r.documents)} | ${n(r.documents / r.batches, 1)} | ${r.batchMs} ms | ${n(r.documents / r.loadS)} | ${n(r.verifyS, 1)} s | ${n(r.pairs!)} | ${r.mismatches} |`,
    "",
  ]),
];
const evidence = join(import.meta.dirname, "evidence");
mkdirSync(evidence, { recursive: true });
writeFileSync(join(evidence, "import.json"), `${JSON.stringify({ commit, dirty, date: new Date().toISOString(), runtime, rows, large, rtt, concurrency, results }, null, 2)}\n`);
writeFileSync(join(evidence, "import.md"), md.join("\n"));
console.log(md.join("\n"));
