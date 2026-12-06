// Megatenant scale harness (#233), local part: the app in ./ember, built like `ember dev` (codegen + the CLI's
// minified Worker build) and served by Miniflare/workerd with DO SQLite on disk, loaded with synthetic data
// (@freecorps/ember-testing/synthetic, ./shape.ts) through batched loader mutations, then driven by official
// `EmberClient`s. Phases:
//   1. import: rows/s, DO rows written, DO size;
//   2. mix (concurrent): order create with ~15 lines + stock reserve, invoice post, `paginate` lists on indexes,
//      dashboard aggregates, reactive subscribers on shared boards (patch latency);
//   3. step load: order create at rising concurrency: throughput, p50/p99, server CPU per op.
// `mode: "mega"` is today's architecture (the one tenant in one shard, `org:mega`); `mode: "spread"` puts the same
// rows in N small tenants (one shard each) for comparison. Server CPU is the workerd process tree's (ps), as in
// docs/spikes/local-bench/bench.ts.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { buildWorker, codegen, loadProject, startLocal } from "@freecorps/ember-cli";
import { EmberClient } from "@freecorps/ember-client";
import { unsafeRef } from "@freecorps/ember-server";
import { encodeJsonStable } from "@freecorps/ember-values";
import { loaderBatches, synthetic, type SyntheticData } from "@freecorps/ember-testing/synthetic";
import schema from "./ember/schema.ts";
import { BOARDS, boardName, megatenantShape, type Mode } from "./shape.ts";

export const BENCH_DIR = import.meta.dirname;
const ADMIN_TOKEN = "megatenant-bench-admin";

export interface HarnessOptions {
  /** Fraction of the issue's full sizes (default 0.001). */
  scale?: number;
  mode?: Mode;
  /** `spread` mode: tenants (default 16). */
  tenants?: number;
  /** Batches in flight during the import (default 8) and documents per batch (default 500). */
  loadWindow?: number;
  batchDocs?: number;
  /** Mix phase: duration (default 30 s), order writers, invoice posters, list readers, dashboard readers. */
  mixMs?: number;
  writers?: number;
  posters?: number;
  readers?: number;
  dashboards?: number;
  /** Reactive subscribers on the shared boards (default 50: 50k at full scale / 1000). */
  subscribers?: number;
  /** Step load: order creates in flight per step (default 1, 4, 16, 64) and each step's duration (default 10 s). */
  steps?: number[];
  stepMs?: number;
  /** Lines per created order in the mix and step phases (default 15). */
  lines?: number;
  /** Fresh DO storage directory (default `.tmp/state-<mode>` in this folder, removed first). */
  stateDir?: string;
  log?: (line: string) => void;
}

export type Latency = { n: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };

export interface HarnessResult {
  mode: Mode;
  scale: number;
  tenants: number;
  shards: string[];
  plan: Record<string, number>;
  build: { ms: number; workerBytes: number };
  import: {
    rows: number;
    batches: number;
    seconds: number;
    rowsPerSecond: number;
    batchMs: Latency;
    serverCpuUsPerRow: number | null;
    serverCpuPct: number;
    clientCpuPct: number;
    doRowsWritten: number | null;
    doRowsWrittenPerDoc: number | null;
    databaseBytes: number | null;
    sqliteFileBytes: number;
    verified: number;
  };
  mix: {
    seconds: number;
    orderCreate: Op;
    invoicePost: Op & { posted: number };
    listPage: Op;
    dashboard: Op;
    subscribers: { count: number; boards: number; patchMs: Latency; delivered: number; expected: number };
    serverCpuPct: number;
    clientCpuPct: number;
    doRowsWritten: number | null;
  };
  steps: Array<{ inFlight: number } & Op & { serverCpuUsPerOp: number | null; serverCpuPct: number; clientCpuPct: number }>;
  totalSeconds: number;
  machine: { cpu: string | undefined; cpus: number; memGiB: number; loadavg: number[]; runtime: string };
}

type Op = { ok: number; errors: number; firstErrors: string[]; perSecond: number; ms: Latency };

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function latency(xs: number[]): Latency {
  if (!xs.length) return { n: 0, p50: null, p95: null, p99: null, max: null };
  const s = Float64Array.from(xs).sort();
  const at = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 100) / 100;
  return { n: s.length, p50: at(50), p95: at(95), p99: at(99), max: Math.round(s[s.length - 1]! * 100) / 100 };
}

// ------------------------------------------------------------------ server CPU: the workerd processes we spawned

/** The workerd processes below `root` (Miniflare's children; not esbuild's service nor another run's workerd). */
function workerdPids(root: number): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  const comm = new Map<number, string>();
  for (const line of out.trim().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    comm.set(pid, m[3]!);
    (children.get(ppid) ?? children.set(ppid, []).get(ppid)!).push(pid);
  }
  const pids: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  while (queue.length) {
    const p = queue.shift()!;
    if (/workerd/.test(comm.get(p) ?? "")) pids.push(p);
    queue.push(...(children.get(p) ?? []));
  }
  return pids;
}

function cpuSeconds(pids: number[]): number {
  if (!pids.length) return 0;
  let out = "";
  try {
    out = execFileSync("ps", ["-o", "time=", "-p", pids.join(",")], { encoding: "utf8" });
  } catch {
    return 0;
  }
  return out.trim().split("\n").filter(Boolean).reduce((a, t) => a + t.trim().split(":").map(Number).reduce((acc, x) => acc * 60 + x, 0), 0);
}

/** Server CPU (the workerd processes) and the harness's own (this process: the clients), over a window. */
function cpuMeter(pids: number[]) {
  const s0 = cpuSeconds(pids);
  const c0 = process.cpuUsage();
  const t0 = now();
  return () => {
    const wall = (now() - t0) / 1000;
    const cpu = cpuSeconds(pids) - s0;
    const c = process.cpuUsage(c0);
    return { wall, cpu, pct: Math.round((cpu / wall) * 100), clientPct: Math.round(((c.user + c.system) / 1e6 / wall) * 100) };
  };
}

function sqliteBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && /\.sqlite(-wal|-shm)?$/.test(e.name)) total += statSync(join(e.parentPath, e.name)).size;
  }
  return total;
}

// ------------------------------------------------------------------ the run

export async function runHarness(o: HarnessOptions = {}): Promise<HarnessResult> {
  const t0 = now();
  const log = o.log ?? ((l: string) => console.log(l));
  const scale = o.scale ?? 0.001;
  const mode = o.mode ?? "mega";
  const lines = o.lines ?? 15;
  const stateDir = o.stateDir ?? join(BENCH_DIR, ".tmp", `state-${mode}`);
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });

  // Build: codegen + the CLI's Worker bundle (minified, as `ember deploy`), DO SQLite persisted on disk.
  const project = { ...loadProject(BENCH_DIR), stateDir };
  const b0 = now();
  await codegen(project);
  const build = await buildWorker(project, { minify: true });
  const buildMs = Math.round(now() - b0);
  const { mf, url: u } = await startLocal(project, build, { persist: true, vars: { EMBER_ADMIN_TOKEN: ADMIN_TOKEN } });
  const url = u.href.replace(/\/$/, "");
  const server = workerdPids(process.pid);
  log(`[${mode}] worker ${Math.round(build.code.length / 1024)} KiB built in ${buildMs} ms; serving ${url} (workerd pids ${server.join(",")})`);

  const clients: EmberClient[] = [];
  const client = () => {
    const c = new EmberClient({ url, connectivity: null, idleTimeoutMs: 600_000 });
    clients.push(c);
    return c;
  };
  const admin = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  };
  const rowsWritten = async (shards: string[]): Promise<number | null> => {
    try {
      let n = 0;
      for (const s of shards) {
        // `Shard.inspect()`: the DO SQLite cursor counters since the instance started (billed rows).
        const r = await admin<{ shard: { rows: { written: number } } }>(`/api/_ember/inspect?shard=${encodeURIComponent(s)}`);
        n += r.shard.rows.written;
      }
      return n;
    } catch (e) {
      log(`inspect unavailable: ${(e as Error).message}`);
      return null;
    }
  };
  const databaseBytes = async (shards: string[]): Promise<number | null> => {
    try {
      let n = 0;
      for (let i = 0; i < shards.length; i += 50) {
        const q = shards.slice(i, i + 50).map((s) => `shard=${encodeURIComponent(s)}`).join("&");
        const r = await admin<{ shards: Array<{ databaseSize: number }> }>(`/api/_ember/status?${q}`);
        n += r.shards.reduce((a, s) => a + s.databaseSize, 0);
      }
      return n;
    } catch (e) {
      log(`status unavailable: ${(e as Error).message}`);
      return null;
    }
  };

  try {
    // ---------------------------------------------------------------- phase 1: import
    const data: SyntheticData = synthetic(schema, megatenantShape({ scale, mode, ...(o.tenants !== undefined ? { tenants: o.tenants } : {}), idsEnd: Date.now() }));
    const shards = data.tenants.map((t) => t.shard);
    const plan = Object.fromEntries(data.tables.map((t) => [t, data.count(t)]));
    log(`[${mode}] plan: ${JSON.stringify(plan)} = ${data.total()} rows over ${shards.length} shard(s)`);
    const loader = client();
    const loadRef = unsafeRef<"mutation">("load:batch");
    // Wake every shard first (DDL on first wake is not import time).
    await Promise.all(shards.map((s) => loader.query(unsafeRef<"query">("dashboard:summary"), {}, { shard: s, transport: "http" })));
    const w0 = await rowsWritten(shards);
    const window = o.loadWindow ?? 8;
    const batchLat: number[] = [];
    let loaded = 0;
    let batches = 0;
    const cpu1 = cpuMeter(server);
    const i0 = now();
    const iter = loaderBatches(data.rows(), { maxDocs: o.batchDocs ?? 500 });
    let lastLog = now();
    await Promise.all(
      Array.from({ length: window }, async () => {
        for (let next = iter.next(); !next.done; next = iter.next()) {
          const batch = next.value;
          const s = now();
          const n = (await loader.mutation(loadRef, { table: batch.table, docs: batch.docs }, { shard: batch.shard })) as number;
          batchLat.push(now() - s);
          loaded += n;
          batches++;
          if (now() - lastLog > 10_000) {
            lastLog = now();
            log(`[${mode}] import: ${loaded} rows (${Math.round(loaded / ((now() - i0) / 1000))}/s)`);
          }
        }
      }),
    );
    const importCpu = cpu1();
    const importSeconds = (now() - i0) / 1000;
    const w1 = await rowsWritten(shards);
    // Spot checks: documents read back by id equal the generated ones.
    const get = unsafeRef<"query">("orders:get");
    let verified = 0;
    for (let k = 0; k < 10; k++) {
      const tenant = k % data.tenants.length;
      const n = data.count("orders", tenant);
      if (!n) continue;
      const row = Math.floor((k / 10) * n);
      const want = data.doc("orders", tenant, row);
      const got = (await loader.query(get, { orderId: want._id }, { shard: data.tenants[tenant]!.shard, transport: "http" })) as { order: unknown; lines: unknown[] } | null;
      if (!got || encodeJsonStable(got.order) !== encodeJsonStable(want)) throw new Error(`import check: order ${want._id} differs`);
      verified++;
    }
    if (loaded !== data.total()) throw new Error(`import: ${loaded} rows acknowledged, ${data.total()} planned`);
    const importResult: HarnessResult["import"] = {
      rows: loaded,
      batches,
      seconds: +importSeconds.toFixed(2),
      rowsPerSecond: Math.round(loaded / importSeconds),
      batchMs: latency(batchLat),
      serverCpuUsPerRow: Math.round((importCpu.cpu * 1e6) / loaded),
      serverCpuPct: importCpu.pct,
      clientCpuPct: importCpu.clientPct,
      doRowsWritten: w0 !== null && w1 !== null ? w1 - w0 : null,
      doRowsWrittenPerDoc: w0 !== null && w1 !== null ? +((w1 - w0) / loaded).toFixed(2) : null,
      databaseBytes: await databaseBytes(shards),
      sqliteFileBytes: sqliteBytes(stateDir),
      verified,
    };
    log(`[${mode}] import: ${JSON.stringify(importResult)}`);

    // ---------------------------------------------------------------- workload helpers
    let rng = 0x2333;
    const rand = () => {
      rng = (rng * 1103515245 + 12345) & 0x7fffffff;
      return rng / 0x80000000;
    };
    const pickTenant = () => Math.floor(rand() * data.tenants.length);
    const createRef = unsafeRef<"mutation">("orders:create");
    const orderArgs = (tenant: number, board: number) => {
      const nc = data.count("customers", tenant);
      const np = data.count("products", tenant);
      return {
        customerId: data.id("customers", tenant, Math.floor(rand() * nc)),
        board: boardName(board),
        lines: Array.from({ length: lines }, () => ({ productId: data.id("products", tenant, Math.floor(rand() * np)), qty: 1 + Math.floor(rand() * 5) })),
        actor: `user-${Math.floor(rand() * 50)}`,
      };
    };
    const op = (): { lat: number[]; ok: number; errors: number; firstErrors: string[] } => ({ lat: [], ok: 0, errors: 0, firstErrors: [] });
    const record = async (acc: ReturnType<typeof op>, f: () => Promise<unknown>) => {
      const s = now();
      try {
        await f();
        acc.ok++;
        acc.lat.push(now() - s);
      } catch (e) {
        acc.errors++;
        if (acc.firstErrors.length < 3) acc.firstErrors.push(String((e as Error).message).slice(0, 200));
      }
    };
    const finish = (acc: ReturnType<typeof op>, seconds: number): Op => ({ ok: acc.ok, errors: acc.errors, firstErrors: acc.firstErrors, perSecond: Math.round(acc.ok / seconds), ms: latency(acc.lat) });

    // ---------------------------------------------------------------- phase 2: mix
    const mixMs = o.mixMs ?? 30_000;
    const subscriberCount = o.subscribers ?? 50;
    // Subscribers: each its own client (socket), watching one board of one tenant.
    const arrivals = new Map<string, number[]>();
    const subs: Array<() => void> = [];
    const boardKey = (tenant: number, board: number) => `${tenant}/${board}`;
    const watchers = new Map<string, number>();
    const boardRef = unsafeRef<"query">("orders:board");
    await Promise.all(
      Array.from({ length: subscriberCount }, (_, i) => {
        const tenant = i % data.tenants.length;
        const board = Math.floor(i / data.tenants.length) % BOARDS;
        watchers.set(boardKey(tenant, board), (watchers.get(boardKey(tenant, board)) ?? 0) + 1);
        const c = client();
        const seen = new Set<string>();
        return new Promise<void>((ready) => {
          let first = true;
          subs.push(
            c.subscribe(boardRef, { board: boardName(board) }, { shard: data.tenants[tenant]!.shard }, (s) => {
              if (s.status !== "success") return;
              const at = now();
              for (const row of s.value as Array<{ _id: string }>) {
                if (seen.has(row._id)) continue;
                seen.add(row._id);
                if (!first) (arrivals.get(row._id) ?? arrivals.set(row._id, []).get(row._id)!).push(at);
              }
              if (first) {
                first = false;
                ready();
              }
            }),
          );
        });
      }),
    );
    log(`[${mode}] ${subscriberCount} subscribers on ${watchers.size} boards`);
    const created: Array<{ id: string; key: string; sent: number }> = [];
    const toInvoice: Array<{ tenant: number; id: string }> = [];
    const acc = { create: op(), post: op(), list: op(), dash: op() };
    let posted = 0;
    const writers = Array.from({ length: o.writers ?? 4 }, () => client());
    const posters = Array.from({ length: o.posters ?? 2 }, () => client());
    const readers = Array.from({ length: o.readers ?? 2 }, () => client());
    const dashes = Array.from({ length: o.dashboards ?? 1 }, () => client());
    const w2 = await rowsWritten(shards);
    const cpu2 = cpuMeter(server);
    const m0 = now();
    const end = m0 + mixMs;
    const postRef = unsafeRef<"mutation">("invoices:post");
    const statusRef = unsafeRef<"query">("orders:byStatus");
    const invByCustomer = unsafeRef<"query">("invoices:byCustomer");
    const summaryRef = unsafeRef<"query">("dashboard:summary");
    const statuses = ["open", "reserved", "invoiced", "shipped", "cancelled"] as const;
    await Promise.all([
      ...writers.map(async (c) => {
        while (now() < end) {
          const tenant = pickTenant();
          const board = Math.floor(rand() * BOARDS);
          const sent = now();
          await record(acc.create, async () => {
            const id = (await c.mutation(createRef, orderArgs(tenant, board), { shard: data.tenants[tenant]!.shard })) as string;
            created.push({ id, key: boardKey(tenant, board), sent });
            toInvoice.push({ tenant, id });
          });
        }
      }),
      ...posters.map(async (c) => {
        while (now() < end) {
          const next = toInvoice.shift();
          // Orders created in this run first; otherwise one of the seed orders not invoiced by the import.
          const tenant = next?.tenant ?? pickTenant();
          const n = data.count("orders", tenant);
          const orderId = next?.id ?? data.id("orders", tenant, Math.min(n - 1, Math.floor(data.count("invoices", tenant) + rand() * (n - data.count("invoices", tenant)))));
          await record(acc.post, async () => {
            if (await c.mutation(postRef, { orderId, actor: "poster" }, { shard: data.tenants[tenant]!.shard })) posted++;
          });
        }
      }),
      ...readers.map(async (c, i) => {
        while (now() < end) {
          const tenant = pickTenant();
          const shard = data.tenants[tenant]!.shard;
          // Three pages of a status list, or one customer's invoices (indexes, `paginate`, cursor followed).
          if (i % 2 === 0) {
            let cursor: string | null = null;
            const status = statuses[Math.floor(rand() * statuses.length)]!;
            for (let p = 0; p < 3 && now() < end; p++) {
              await record(acc.list, async () => {
                const r = (await c.query(statusRef, { status, paginationOpts: { numItems: 50, cursor } }, { shard, transport: "http" })) as { continueCursor: string; isDone: boolean };
                cursor = r.isDone ? null : r.continueCursor;
              });
              if (cursor === null) break;
            }
          } else {
            const customerId = data.id("customers", tenant, Math.floor(rand() * Math.min(50, data.count("customers", tenant))));
            await record(acc.list, () => c.query(invByCustomer, { customerId, paginationOpts: { numItems: 50, cursor: null } }, { shard, transport: "http" }));
          }
        }
      }),
      ...dashes.map(async (c) => {
        while (now() < end) {
          const shard = data.tenants[pickTenant()]!.shard;
          await record(acc.dash, () => c.query(summaryRef, {}, { shard, transport: "http" }));
        }
      }),
    ]);
    const mixSeconds = (now() - m0) / 1000;
    const mixCpu = cpu2();
    // Let the last patches arrive.
    await sleep(1_500);
    const patchMs: number[] = [];
    let delivered = 0;
    let expected = 0;
    for (const c of created) {
      expected += watchers.get(c.key) ?? 0;
      for (const at of arrivals.get(c.id) ?? []) {
        delivered++;
        patchMs.push(at - c.sent);
      }
    }
    subs.forEach((off) => off());
    const w3 = await rowsWritten(shards);
    const mixResult: HarnessResult["mix"] = {
      seconds: +mixSeconds.toFixed(2),
      orderCreate: finish(acc.create, mixSeconds),
      invoicePost: { ...finish(acc.post, mixSeconds), posted },
      listPage: finish(acc.list, mixSeconds),
      dashboard: finish(acc.dash, mixSeconds),
      subscribers: { count: subscriberCount, boards: watchers.size, patchMs: latency(patchMs), delivered, expected },
      serverCpuPct: mixCpu.pct,
      clientCpuPct: mixCpu.clientPct,
      doRowsWritten: w2 !== null && w3 !== null ? w3 - w2 : null,
    };
    log(`[${mode}] mix: ${JSON.stringify(mixResult)}`);

    // ---------------------------------------------------------------- phase 3: step load (order create)
    const steps: HarnessResult["steps"] = [];
    const stepClients = Array.from({ length: 8 }, () => client());
    for (const inFlight of o.steps ?? [1, 4, 16, 64]) {
      const a = op();
      const cpu = cpuMeter(server);
      const s0 = now();
      const stop = s0 + (o.stepMs ?? 10_000);
      await Promise.all(
        Array.from({ length: inFlight }, async (_, k) => {
          const c = stepClients[k % stepClients.length]!;
          while (now() < stop) {
            const tenant = pickTenant();
            await record(a, () => c.mutation(createRef, orderArgs(tenant, Math.floor(rand() * BOARDS)), { shard: data.tenants[tenant]!.shard }));
          }
        }),
      );
      const secs = (now() - s0) / 1000;
      const c = cpu();
      const r = { inFlight, ...finish(a, secs), serverCpuUsPerOp: a.ok ? Math.round((c.cpu * 1e6) / a.ok) : null, serverCpuPct: c.pct, clientCpuPct: c.clientPct };
      steps.push(r);
      log(`[${mode}] step ${inFlight} in flight: ${JSON.stringify(r)}`);
    }

    return {
      mode,
      scale,
      tenants: data.tenants.length,
      shards,
      plan: { ...plan, total: data.total() },
      build: { ms: buildMs, workerBytes: build.code.length },
      import: importResult,
      mix: mixResult,
      steps,
      totalSeconds: Math.round((now() - t0) / 1000),
      machine: { cpu: cpus()[0]?.model, cpus: cpus().length, memGiB: Math.round(totalmem() / 2 ** 30), loadavg: loadavg().map((x) => +x.toFixed(1)), runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}` },
    };
  } finally {
    clients.forEach((c) => c.close());
    await mf.dispose();
  }
}
