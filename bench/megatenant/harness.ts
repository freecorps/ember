// Megatenant scale harness (#233), local part: the app in ./ember, built like `ember dev` (codegen + the CLI's
// minified Worker build) and served by Miniflare/workerd with DO SQLite on disk, loaded with synthetic data
// (@freecorps/ember-testing/synthetic, ./shape.ts) through batched loader mutations, then driven by official
// `EmberClient`s. Phases:
//   1. import: rows/s, DO rows written (by SQL kind), DO size; then seeded spot checks (orders with their lines, and
//      the dashboard aggregates) against the generator;
//   2. mix (OPEN LOOP: a fixed arrival rate per operation, latency from each request's intended send time): order
//      create with ~15 lines + stock reserve, invoice post, `paginate` pages on indexes, dashboard aggregates, and
//      reactive subscribers on shared boards (patch latency, delivered / expected);
//   3. an idle window (the same counter polling, no load, one step's duration): the server's background CPU rate;
//   4. step load (open loop): order creates at rising target rates: achieved rate, latency, saturation, server CPU
//      per create net of the idle rate, the marginal CPU between steps, and engine counters per create.
// `mode: "mega"` is today's architecture (the one tenant in one shard, `org:mega`); `mode: "spread"` puts the same
// rows in N small tenants (one shard each) for comparison. Server CPU is the workerd process tree's (./cpu.ts).
// Every (client, shard) pair a measured window uses has its WebSocket open (`ready`) before it opens, and a WebSocket
// opened inside one makes the run invalid (a cold connect would be measured; HTTP keep-alive connections are not
// counted). A run is valid only with no error anywhere, every patch
// delivered, no socket opened in a measured window and the engine counters consistent (no shard restarted between two
// samples): `result.valid`, and `result.invalid` says why not. Operations are drawn per arrival (`workloadPlan`), so
// the same seed sends the same operations whatever the timing.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { cpus, loadavg, release, totalmem, type as osType } from "node:os";
import { join } from "node:path";
import { buildWorker, codegen, loadProject, startLocal } from "@freecorps/ember-cli";
import { EmberClient, type WebSocketConstructor } from "@freecorps/ember-client";
import { unsafeRef } from "@freecorps/ember-server";
import { encodeJsonStable } from "@freecorps/ember-values";
import { loaderBatches, type SyntheticConfig, type SyntheticData } from "@freecorps/ember-testing/synthetic";
import { cpuMeter, workerdPids } from "./cpu.ts";
import { retryWithTimeout } from "./runs.ts";
import type schema from "./ember/schema.ts";
import { BOARDS, boardName, DEFAULT_SEED, idsEndFor, megatenantData, type Mode } from "./shape.ts";
import { cpuPerOp, latency, marginalCpuUs, type Latency } from "./stats.ts";
import { ArrivalResults, intendedArrivals, markRelativeSaturation, openLoop, workloadPlan, workloadRng, type CreateOp, type OpenLoopResult } from "./workload.ts";

export const BENCH_DIR = import.meta.dirname;
const ADMIN_TOKEN = "megatenant-bench-admin";
/** Engine counters are sampled this often in every measured window (see `sampler`). */
const INSPECT_POLL_MS = 1_000;
/** Subscribers must all have their first result within this (else the run throws, and run.ts records it as invalid). */
const SUBSCRIBE_TIMEOUT_MS = 30_000;
/** A warm-up call (per client and shard) is retried up to WARM_ATTEMPTS times, each attempt WARM_TIMEOUT_MS at most. */
const WARM_ATTEMPTS = 3;
const WARM_TIMEOUT_MS = 10_000;

/** Target arrivals per second of each mix operation (open loop). */
export interface MixRates {
  create: number;
  post: number;
  list: number;
  dashboard: number;
}

export const DEFAULT_MIX_RATES: MixRates = { create: 150, post: 75, list: 40, dashboard: 20 };
export const DEFAULT_STEP_RATES = [100, 200, 400, 800];

export interface HarnessOptions {
  /** Fraction of the issue's full sizes (default 0.001). */
  scale?: number;
  mode?: Mode;
  /** `spread` mode: tenants (default 16). */
  tenants?: number;
  /** The data's seed (default 233) and ids window end (default: the start of the current UTC day). */
  seed?: number;
  idsEnd?: number;
  /** Batches in flight during the import (default 8) and documents per batch (default 500). */
  loadWindow?: number;
  batchDocs?: number;
  /** Mix phase: duration (default 30 s) and target arrival rates per operation. */
  mixMs?: number;
  mixRates?: MixRates;
  /** Reactive subscribers (default 50: 50k at full scale / 1000), `watchersPerBoard` on each watched board (default 5). */
  subscribers?: number;
  watchersPerBoard?: number;
  /** Step load: target order creates per second per step (default 100, 200, 400, 800) and each step's duration (default 10 s). */
  stepRates?: number[];
  stepMs?: number;
  /** Requests in flight at most per open-loop stream (default 256). */
  maxInFlight?: number;
  /** Lines per created order in the mix and step phases (default 15). */
  lines?: number;
  /** Spot checks after the import (default 10). */
  spotChecks?: number;
  /** How long the mix's subscribers may take to get their first result before the run throws (default 30 s). */
  subscribeTimeoutMs?: number;
  /** DO storage directory (default `.tmp/state-<mode>` here), emptied first and removed at the end unless `keepState`. */
  stateDir?: string;
  keepState?: boolean;
  log?: (line: string) => void;
}

type SqlKind = "select" | "insert" | "update" | "delete" | "other";
type SqlCounts = Record<SqlKind, [number, number, number]> & { transactions: number };
/** One shard's engine counters (`Shard.inspect()`, since its instance started). */
type Counters = { rowsWritten: number; rowsRead: number; batches: number; sql: SqlCounts };
/** Differences of the counters over a window, summed over the shards. */
export type CounterDelta = {
  rowsWritten: number;
  rowsRead: number;
  batches: number;
  transactions: number;
  /** `[statements, rows read, rows written]` by statement kind. */
  sql: Record<SqlKind, [number, number, number]>;
};

export interface MixOp extends OpenLoopResult {}

export interface HarnessResult {
  valid: boolean;
  /** Why the run is not valid (errors, short delivery, a shard restart): empty when valid. */
  invalid: string[];
  mode: Mode;
  scale: number;
  seed: number;
  idsEnd: number;
  tenants: number;
  shards: string[];
  /** The options as resolved (defaults filled in) and the shape config (functions as their source). */
  options: Record<string, unknown>;
  shapeConfig: unknown;
  plan: Record<string, number>;
  build: { ms: number; workerBytes: number };
  import: {
    rows: number;
    batches: number;
    seconds: number;
    rowsPerSecond: number;
    /** Closed loop: `loadWindow` batches in flight. */
    batchMs: Latency;
    /** Process CPU ÷ rows: the server processes' CPU over the import (background included). */
    processCpuUsPerRow: number | null;
    serverCpuPct: number | null;
    clientCpuPct: number;
    counters: CounterDelta | null;
    doRowsWrittenPerDoc: number | null;
    databaseBytes: number | null;
    sqliteFileBytes: number;
    verified: { orders: number; lines: number; dashboards: number };
  };
  mix: {
    seconds: number;
    rates: MixRates;
    orderCreate: MixOp;
    /** `posted`: calls that posted an invoice (the rest found the order already invoiced or cancelled). */
    invoicePost: MixOp & { posted: number; skipped: number; postedPerSecond: number };
    listPage: MixOp;
    dashboard: MixOp;
    subscribers: {
      count: number;
      boards: number;
      watchersPerBoard: number;
      /** Share of the created orders that landed on a watched board. */
      watchedShare: number;
      patchMs: Latency;
      delivered: number;
      expected: number;
      errors: number;
      firstErrors: string[];
    };
    serverCpuPct: number | null;
    clientCpuPct: number;
    counters: CounterDelta | null;
  };
  /** The idle window: the same counter polling, no load, `stepMs` long (after the mix, before the steps). */
  idle: { seconds: number; serverCpuSeconds: number | null; serverCpuPct: number | null; clientCpuPct: number; counters: CounterDelta | null };
  steps: Array<
    OpenLoopResult & {
      /** Process CPU ÷ creates (background included). */
      processCpuUsPerOp: number | null;
      /** (Window CPU − the idle rate × the window's wall time) ÷ creates. */
      netCpuUsPerOp: number | null;
      /** CPU per extra create from the previous step (null for the first): the rise in CPU rate ÷ the rise in create rate. */
      marginalCpuUsPerOp: number | null;
      serverCpuPct: number | null;
      clientCpuPct: number;
      counters: CounterDelta | null;
      rowsWrittenPerOp: number | null;
      createsPerBatch: number | null;
    }
  >;
  /** Sockets opened inside each measured window (all 0 in a valid run: the clients are connected before it opens). */
  socketOpens: Record<string, number>;
  /** Sockets the run's clients opened in all (what the per-window counts are taken from). */
  socketsOpened: number;
  totalSeconds: number;
  machine: { cpu: string | undefined; cpus: number; memGiB: number; os: string; loadavgBefore: number[]; runtime: string; workerd: string | null; miniflare: string | null };
}

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The directory of package `pkg` as Node would find it from `from` (node_modules upwards, symlinks resolved). */
function packageDir(pkg: string, from: string): string | null {
  for (let dir = from; ; ) {
    const d = join(dir, "node_modules", pkg);
    if (existsSync(join(d, "package.json"))) return realpathSync(d);
    const up = join(dir, "..");
    if (up === dir) return null;
    dir = up;
  }
}

/** Miniflare's version as the CLI resolves it, and workerd's as Miniflare does (null when not found). */
function serverVersions(): { miniflare: string | null; workerd: string | null } {
  const version = (dir: string | null) => (dir ? (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version : null);
  const mf = packageDir("miniflare", join(BENCH_DIR, "..", "..", "packages", "cli"));
  return { miniflare: version(mf), workerd: version(mf && packageDir("workerd", mf)) };
}

function sqliteBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && /\.sqlite(-wal|-shm)?$/.test(e.name)) total += statSync(join(e.parentPath, e.name)).size;
  }
  return total;
}

const SQL_KINDS: readonly SqlKind[] = ["select", "insert", "update", "delete", "other"];

const zeroDelta = (): CounterDelta => ({ rowsWritten: 0, rowsRead: 0, batches: 0, transactions: 0, sql: Object.fromEntries(SQL_KINDS.map((k) => [k, [0, 0, 0]])) as CounterDelta["sql"] });

const flat = (c: Counters) => [c.rowsWritten, c.rowsRead, c.batches, c.sql.transactions, ...SQL_KINDS.flatMap((k) => c.sql[k])];

/**
 * Adds one shard's `a - b` to `acc`. False when the shard's instance restarted in between (no `b`, or a counter went
 * backwards): its counters start again from 0, so `a` itself is added, and what ran between `b` and the restart is lost.
 */
function addDelta(acc: CounterDelta, b: Counters | undefined, a: Counters): boolean {
  const fb = b ? flat(b) : undefined;
  const fa = flat(a);
  const ok = !!fb && fa.every((x, i) => x >= fb[i]!);
  const d = fa.map((x, i) => (ok ? x - fb![i]! : x));
  acc.rowsWritten += d[0]!;
  acc.rowsRead += d[1]!;
  acc.batches += d[2]!;
  acc.transactions += d[3]!;
  SQL_KINDS.forEach((k, j) => {
    for (let i = 0; i < 3; i++) acc.sql[k][i]! += d[4 + j * 3 + i]!;
  });
  return ok;
}

/** `after - before` summed over the shards, and the shards whose instance restarted in between. */
export function counterDelta(before: Map<string, Counters>, after: Map<string, Counters>): { delta: CounterDelta; restarted: string[] } {
  const delta = zeroDelta();
  const restarted: string[] = [];
  for (const [shard, a] of after) if (!addDelta(delta, before.get(shard), a)) restarted.push(shard);
  return { delta, restarted };
}

/** The shape config as JSON (override functions as their source), for the evidence. */
const configJson = (c: SyntheticConfig<typeof schema>): unknown => JSON.parse(JSON.stringify(c, (_, v) => (typeof v === "function" ? String(v) : v)));

/** Float sums from SQLite and from JS can differ in the last bits. */
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));

type Summary = { orders: Record<string, { count: number; total: number }>; invoices: Record<string, { count: number; amount: number }>; stock: Record<string, { count: number; qty: number }> };

/** The dashboard aggregates computed from the generated documents of one tenant. */
function expectedSummary(data: SyntheticData<typeof schema>, tenant: number): Summary {
  const out: Summary = { orders: {}, invoices: {}, stock: {} };
  for (const s of ["open", "reserved", "invoiced", "shipped", "cancelled"]) out.orders[s] = { count: 0, total: 0 };
  for (const s of ["draft", "posted", "paid", "void"]) out.invoices[s] = { count: 0, amount: 0 };
  for (const k of ["receipt", "reserve", "release", "ship", "adjust"]) out.stock[k] = { count: 0, qty: 0 };
  for (const r of data.rows({ tables: ["orders"], tenants: [tenant] })) {
    const x = out.orders[r.doc.status]!;
    x.count++;
    x.total += r.doc.total;
  }
  for (const r of data.rows({ tables: ["invoices"], tenants: [tenant] })) {
    const x = out.invoices[r.doc.status]!;
    x.count++;
    x.amount += r.doc.amount;
  }
  for (const r of data.rows({ tables: ["stockMovements"], tenants: [tenant] })) {
    const x = out.stock[r.doc.kind]!;
    x.count++;
    x.qty += r.doc.qty;
  }
  return out;
}

function summaryDiff(want: Summary, got: Summary): string | null {
  for (const group of ["orders", "invoices", "stock"] as const) {
    for (const [k, w] of Object.entries(want[group]) as Array<[string, Record<string, number>]>) {
      const g = (got[group] as Record<string, Record<string, number>>)[k];
      for (const [f, v] of Object.entries(w)) if (!g || !close(g[f]!, v)) return `${group}.${k}.${f}: got ${g?.[f]}, generated ${v}`;
    }
  }
  return null;
}

// ------------------------------------------------------------------ the run

/** What a run had measured when it threw: its `invalid` reasons so far and the phases it finished. */
export type PartialHarnessResult = Partial<HarnessResult> & { invalid: string[] };

/** A run that threw: the error's message, the error as `cause`, and what the run had measured (`partial`). */
export class HarnessRunError extends Error {
  constructor(
    cause: unknown,
    readonly partial: PartialHarnessResult,
  ) {
    super(String((cause as Error)?.message ?? cause), { cause });
    this.name = "HarnessRunError";
    if (cause instanceof Error && cause.stack) this.stack = cause.stack;
  }
}

/**
 * One run of the harness. When it throws, the error is a `HarnessRunError` carrying the phases already measured and
 * the `invalid` reasons found so far, so the evidence keeps them.
 */
export async function runHarness(o: HarnessOptions = {}): Promise<HarnessResult> {
  const partial: PartialHarnessResult = { invalid: [] };
  try {
    return await run(o, partial);
  } catch (e) {
    throw new HarnessRunError(e, partial);
  }
}

async function run(o: HarnessOptions, partial: PartialHarnessResult): Promise<HarnessResult> {
  const t0 = now();
  const loadBefore = loadavg().map((x) => +x.toFixed(2));
  const log = o.log ?? ((l: string) => console.log(l));
  const scale = o.scale ?? 0.001;
  const mode = o.mode ?? "mega";
  const seed = o.seed ?? DEFAULT_SEED;
  const idsEnd = o.idsEnd ?? idsEndFor(Date.now());
  const lines = o.lines ?? 15;
  const mixRates = o.mixRates ?? DEFAULT_MIX_RATES;
  const stepRates = o.stepRates ?? DEFAULT_STEP_RATES;
  const maxInFlight = o.maxInFlight ?? 256;
  const subscriberCount = o.subscribers ?? 50;
  const watchersPerBoard = o.watchersPerBoard ?? 5;
  const stateDir = o.stateDir ?? join(BENCH_DIR, ".tmp", `state-${mode}`);
  const options = {
    scale,
    mode,
    tenants: mode === "mega" ? 1 : (o.tenants ?? 16),
    seed,
    idsEnd,
    loadWindow: o.loadWindow ?? 8,
    batchDocs: o.batchDocs ?? 500,
    mixMs: o.mixMs ?? 30_000,
    mixRates,
    subscribers: subscriberCount,
    watchersPerBoard,
    stepRates,
    stepMs: o.stepMs ?? 10_000,
    maxInFlight,
    lines,
    spotChecks: o.spotChecks ?? 10,
    subscribeTimeoutMs: o.subscribeTimeoutMs ?? SUBSCRIBE_TIMEOUT_MS,
    inspectPollMs: INSPECT_POLL_MS,
  };
  const invalid = partial.invalid;
  Object.assign(partial, { mode, scale, seed, idsEnd, options });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });

  // Build: codegen + the CLI's Worker bundle (minified, as `ember deploy`), DO SQLite persisted on disk.
  const project = { ...loadProject(BENCH_DIR), stateDir };
  const b0 = now();
  await codegen(project);
  const build = await buildWorker(project, { minify: true });
  const buildMs = Math.round(now() - b0);
  const { mf, url: u } = await startLocal(project, build, { persist: true, vars: { EMBER_ADMIN_TOKEN: ADMIN_TOKEN } });
  const clients: EmberClient[] = [];
  try {
    const url = u.href.replace(/\/$/, "");
    const server = workerdPids(process.pid);
    log(`[${mode}] worker ${Math.round(build.code.length / 1024)} KiB built in ${buildMs} ms; serving ${url} (workerd pids ${server.join(",") || "none found"})`);
    // Every WebSocket any client opens is counted: a measured window must open none (see `sampler`). HTTP keep-alive
    // connections (the one-shot queries) are not counted.
    let socketOpens = 0;
    const socketsIn: Record<string, number> = {};
    // The runtime's WebSocket is what the client uses by default; its DOM typing is wider than `WebSocketLike`.
    const CountingWebSocket = function (u: string) {
      socketOpens++;
      return new WebSocket(u);
    } as unknown as WebSocketConstructor;
    // `httpFirst: false`: a subscription's first result comes over its socket, so a warm-up that has it has the socket
    // open (with `httpFirst`, the first result can come over HTTP while the socket is still opening).
    const client = () => {
      const c = new EmberClient({ url, connectivity: null, idleTimeoutMs: 600_000, httpFirst: false, WebSocket: CountingWebSocket });
      clients.push(c);
      return c;
    };
    const admin = async <T>(path: string): Promise<T> => {
      const r = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as T;
    };
    /** Every shard's counters (`Shard.inspect()`); null when the endpoint is unavailable. */
    const counters = async (shards: string[]): Promise<Map<string, Counters> | null> => {
      try {
        const out = new Map<string, Counters>();
        for (const s of shards) {
          const r = await admin<{ shard: { rows: { read: number; written: number }; stats: { batches: number }; sql: SqlCounts } }>(`/api/_ember/inspect?shard=${encodeURIComponent(s)}`);
          out.set(s, { rowsWritten: r.shard.rows.written, rowsRead: r.shard.rows.read, batches: r.shard.stats.batches, sql: r.shard.sql });
        }
        return out;
      } catch (e) {
        log(`inspect unavailable: ${(e as Error).message}`);
        return null;
      }
    };
    /**
     * The counters over a window, sampled every `INSPECT_POLL_MS` and summed per interval. The polling also keeps an
     * idle shard's instance alive (workerd evicts an idle Durable Object, and its counters start again from 0), so a
     * restart seen here is a real one: the run is not valid. The polls' own reads are in the counters (a few statements
     * per shard per second). It also counts the sockets opened in the window: any is a cold connect, and the run is
     * not valid.
     */
    const sampler = async (phase: string) => {
      const opens0 = socketOpens;
      const sockets = () => {
        const n = (socketsIn[phase] = socketOpens - opens0);
        if (n) invalid.push(`${phase}: ${n} socket(s) opened inside the measured window (a cold connect)`);
      };
      let prev = await counters(shards);
      if (!prev) {
        return {
          stop: async () => {
            sockets();
            return null;
          },
        };
      }
      const delta = zeroDelta();
      const restarted = new Set<string>();
      let busy: Promise<void> | null = null;
      const tick = async () => {
        const next = await counters(shards);
        if (!next) return;
        for (const [s, a] of next) if (!addDelta(delta, prev!.get(s), a)) restarted.add(s);
        prev = next;
      };
      const timer = setInterval(() => {
        busy ??= tick().finally(() => (busy = null));
      }, INSPECT_POLL_MS);
      return {
        stop: async (): Promise<CounterDelta> => {
          clearInterval(timer);
          await busy;
          await tick();
          sockets();
          if (restarted.size) invalid.push(`${phase}: shard instance restarted (a counter went backwards) in ${[...restarted].join(", ")}`);
          return delta;
        },
      };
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
    const summaryRef = unsafeRef<"query">("dashboard:summary");
    /**
     * A first call per (client, shard) pair on the transport it will use, before a measured window: every WebSocket the
     * window uses is open before it starts (no cold connect in it; `sampler` checks). A one-shot query does not open a
     * socket (without one it goes over HTTP), so "ws" subscribes until the first result and the shard's connection
     * state is `open` (`ready` received): the socket then stays open (`idleTimeoutMs`) for the window's mutations. Clients warm in parallel, each walking the shards in turn (a burst
     * of every pair at once made Bun's fetch drop pooled connections), and a failed warm-up call is retried: it is
     * not measured. Each attempt times out after WARM_TIMEOUT_MS (its subscription is dropped), which counts toward
     * WARM_ATTEMPTS.
     */
    const warmOne = (c: EmberClient, shard: string, transport: "http" | "ws", signal: AbortSignal): Promise<unknown> => {
      if (transport === "http") return c.query(summaryRef, {}, { shard, transport: "http" });
      return new Promise<void>((resolve, reject) => {
        let done = false;
        let result = false;
        let off: (() => void) | undefined;
        let offState: (() => void) | undefined;
        const finish = (e?: Error) => {
          if (done) return;
          done = true;
          queueMicrotask(() => {
            off?.();
            offState?.();
          });
          if (e) reject(e);
          else resolve();
        };
        const check = () => {
          if (result && c.connectionState().shards[shard] === "open") finish();
        };
        signal.addEventListener("abort", () => finish(signal.reason instanceof Error ? signal.reason : new Error("warm-up aborted")), { once: true });
        offState = c.onConnectionStateChange(check);
        off = c.subscribe(summaryRef, {}, { shard }, (s) => {
          if (done || (s.status !== "success" && s.status !== "error")) return;
          if (s.status === "error") return finish(new Error(`warm-up subscription on ${shard} failed: ${String((s as { error?: { message?: string } }).error?.message ?? "error")}`));
          result = true;
          check();
        });
        if (done) {
          off();
          offState();
        }
      });
    };
    const warm = (cs: EmberClient[], transport: "http" | "ws") =>
      Promise.all(
        cs.map(async (c) => {
          for (const shard of shards) {
            await retryWithTimeout((signal) => warmOne(c, shard, transport, signal), {
              attempts: WARM_ATTEMPTS,
              timeoutMs: WARM_TIMEOUT_MS,
              delayMs: 200,
              what: `warm-up on ${shard} (${transport})`,
              onRetry: (e) => log(`[${mode}] warm-up on ${shard} (${transport}) failed, retrying: ${(e as Error).message}`),
            });
          }
        }),
      );

    // ---------------------------------------------------------------- phase 1: import
    const { data, config } = megatenantData({ scale, mode, ...(o.tenants !== undefined ? { tenants: o.tenants } : {}), idsEnd, seed });
    const shards = data.tenants.map((t) => t.shard);
    const plan = Object.fromEntries(data.tables.map((t) => [t, data.count(t)]));
    Object.assign(partial, { tenants: data.tenants.length, shards, plan: { ...plan, total: data.total() }, build: { ms: buildMs, workerBytes: build.code.length }, socketOpens: socketsIn });
    log(`[${mode}] plan: ${JSON.stringify(plan)} = ${data.total()} rows over ${shards.length} shard(s); seed ${seed}, idsEnd ${new Date(idsEnd).toISOString()}`);
    const loader = client();
    const loadRef = unsafeRef<"mutation">("load:batch");
    // Wake every shard first (DDL on first wake is not import time).
    await Promise.all(shards.map((s) => loader.query(summaryRef, {}, { shard: s, transport: "http" })));
    await warm([loader], "ws");
    const importSampler = await sampler("import");
    const batchLat: number[] = [];
    let loaded = 0;
    let batches = 0;
    const cpu1 = cpuMeter(server);
    const i0 = now();
    const iter = loaderBatches(data.rows(), { maxDocs: options.batchDocs });
    let lastLog = now();
    await Promise.all(
      Array.from({ length: options.loadWindow }, async () => {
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
    if (loaded !== data.total()) throw new Error(`import: ${loaded} rows acknowledged, ${data.total()} planned`);
    const importCounters = await importSampler.stop();
    // Every document loaded writes at least its own row: fewer rows written than documents is a lost counter.
    if (importCounters && importCounters.rowsWritten < loaded) invalid.push(`import: ${importCounters.rowsWritten} DO rows written for ${loaded} documents (counters lost)`);

    // Spot checks (seeded): orders with their lines, read back by id, equal the generated ones; every tenant's
    // dashboard aggregates equal the sums over its generated documents.
    const get = unsafeRef<"query">("orders:get");
    const pick = workloadRng(seed ^ 0x5bd1e995);
    const verified = { orders: 0, lines: 0, dashboards: 0 };
    for (let k = 0; k < options.spotChecks; k++) {
      const tenant = pick.int(0, data.tenants.length - 1);
      const n = data.count("orders", tenant);
      if (!n) continue;
      const row = pick.int(0, n - 1);
      const want = data.doc("orders", tenant, row);
      const { start, end } = data.childRange("orderLines", tenant, row);
      const wantLines = [...data.rows({ tables: ["orderLines"], tenants: [tenant], start, end })].map((r) => r.doc);
      const got = (await loader.query(get, { orderId: want._id }, { shard: data.tenants[tenant]!.shard, transport: "http" })) as { order: unknown; lines: Array<{ _id: string }> } | null;
      if (!got || encodeJsonStable(got.order) !== encodeJsonStable(want)) throw new Error(`import check: order ${want._id} differs`);
      const gotLines = [...got.lines].sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
      if (encodeJsonStable(gotLines) !== encodeJsonStable(wantLines)) throw new Error(`import check: the lines of order ${want._id} differ (${gotLines.length} read, ${wantLines.length} generated)`);
      verified.orders++;
      verified.lines += wantLines.length;
    }
    for (const t of data.tenants) {
      const got = (await loader.query(summaryRef, {}, { shard: t.shard, transport: "http" })) as Summary;
      const diff = summaryDiff(expectedSummary(data, t.index), got);
      if (diff) throw new Error(`import check: dashboard of ${t.shard}: ${diff}`);
      verified.dashboards++;
    }
    // The loader is done: closed now, so its socket's idle close cannot land in a later window.
    loader.close();
    const importResult: HarnessResult["import"] = {
      rows: loaded,
      batches,
      seconds: +importSeconds.toFixed(2),
      rowsPerSecond: Math.round(loaded / importSeconds),
      batchMs: latency(batchLat),
      processCpuUsPerRow: cpuPerOp(importCpu, loaded, null).processUs,
      serverCpuPct: importCpu.pct,
      clientCpuPct: importCpu.clientPct,
      counters: importCounters,
      doRowsWrittenPerDoc: importCounters ? +(importCounters.rowsWritten / loaded).toFixed(2) : null,
      databaseBytes: await databaseBytes(shards),
      sqliteFileBytes: sqliteBytes(stateDir),
      verified,
    };
    partial.import = importResult;
    log(`[${mode}] import: ${JSON.stringify(importResult)}`);

    // ---------------------------------------------------------------- workload helpers
    // Every arrival's operation is a pure function of (seed, stream, arrival) (workload.ts): uniform picks (an
    // assumption: shape.ts) from the generator's PRNG.
    const ops = workloadPlan(
      seed,
      {
        tenants: data.tenants.length,
        boards: BOARDS,
        lines,
        customers: (t) => data.count("customers", t),
        products: (t) => data.count("products", t),
        orders: (t) => data.count("orders", t),
        invoices: (t) => data.count("invoices", t),
      },
      mixRates,
    );
    const createRef = unsafeRef<"mutation">("orders:create");
    const orderArgs = (op: CreateOp) => ({
      customerId: data.id("customers", op.tenant, op.customer),
      board: boardName(op.board),
      lines: op.lines.map((l) => ({ productId: data.id("products", op.tenant, l.product), qty: l.qty })),
      actor: op.actor,
    });
    const rr = <T>(xs: T[]) => {
      let i = 0;
      return () => xs[i++ % xs.length]!;
    };

    // ---------------------------------------------------------------- phase 2: mix (open loop)
    // Subscribers: the same number of watchers on every watched board in both modes (`watchersPerBoard`); the
    // watched boards are spread over the tenants. Each subscriber is its own client (socket).
    const boardKey = (tenant: number, board: number) => `${tenant}/${board}`;
    const watched: Array<{ tenant: number; board: number }> = [];
    for (let k = 0; watched.length * watchersPerBoard < subscriberCount && k < data.tenants.length * BOARDS; k++) watched.push({ tenant: k % data.tenants.length, board: Math.floor(k / data.tenants.length) % BOARDS });
    const watchers = new Map<string, number>();
    const arrivals = new Map<string, number[]>();
    const subs: Array<() => void> = [];
    /** Every client of the mix, closed after it (the idle window and the steps run with their own clients only). */
    const mixClients: EmberClient[] = [];
    const subErrors = { n: 0, first: [] as string[] };
    const boardRef = unsafeRef<"query">("orders:board");
    let ready = 0;
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    const setupTimeout = new Promise<never>((_, reject) => {
      setupTimer = setTimeout(() => reject(new Error(`mix: subscriber setup timed out after ${options.subscribeTimeoutMs / 1000} s (${ready} of ${subscriberCount} had their first result)`)), options.subscribeTimeoutMs);
    });
    const subscribed = Promise.all(
      Array.from({ length: subscriberCount }, (_, i) => {
        const { tenant, board } = watched[i % watched.length]!;
        watchers.set(boardKey(tenant, board), (watchers.get(boardKey(tenant, board)) ?? 0) + 1);
        const c = client();
        mixClients.push(c);
        const seen = new Set<string>();
        return new Promise<void>((resolve) => {
          let first = true;
          const isReady = () => {
            ready++;
            resolve();
          };
          subs.push(
            c.subscribe(boardRef, { board: boardName(board) }, { shard: data.tenants[tenant]!.shard }, (s) => {
              if (s.status === "error") {
                subErrors.n++;
                if (subErrors.first.length < 3) subErrors.first.push(String((s as { error?: { message?: string } }).error?.message ?? "subscription error").slice(0, 200));
                if (first) {
                  first = false;
                  isReady();
                }
                return;
              }
              if (s.status !== "success") return;
              const at = now();
              for (const row of s.value as Array<{ _id: string }>) {
                if (seen.has(row._id)) continue;
                seen.add(row._id);
                if (!first) (arrivals.get(row._id) ?? arrivals.set(row._id, []).get(row._id)!).push(at);
              }
              if (first) {
                first = false;
                isReady();
              }
            }),
          );
        });
      }),
    );
    try {
      await Promise.race([subscribed, setupTimeout]);
    } finally {
      clearTimeout(setupTimer);
    }
    log(`[${mode}] ${subscriberCount} subscribers on ${watchers.size} boards (${watchersPerBoard} per board)`);
    const created: Array<{ id: string; key: string; due: number }> = [];
    /**
     * Create arrival i's order id, for the post that bills it (`workloadPlan.post`): one slot per intended arrival, so a
     * post waits for its create even before it is sent; null when it failed or was never sent (saturation).
     */
    const createdIds = new ArrivalResults<string>(intendedArrivals(mixRates.create, options.mixMs));
    /** List arrival i's result, for the arrival that reads its next page. */
    const listResults: Array<Promise<{ continueCursor: string; isDone: boolean } | null>> = [];
    const writers = Array.from({ length: 4 }, () => client());
    const posters = Array.from({ length: 2 }, () => client());
    const readers = Array.from({ length: 2 }, () => client());
    const dashes = Array.from({ length: 1 }, () => client());
    mixClients.push(...writers, ...posters, ...readers, ...dashes);
    await Promise.all([warm([...writers, ...posters], "ws"), warm([...readers, ...dashes], "http")]);
    const postRef = unsafeRef<"mutation">("invoices:post");
    const statusRef = unsafeRef<"query">("orders:byStatus");
    const invByCustomer = unsafeRef<"query">("invoices:byCustomer");
    let posted = 0;
    let skipped = 0;
    const writer = rr(writers);
    const poster = rr(posters);
    const reader = rr(readers);
    const dash = rr(dashes);
    const mixMs = options.mixMs;
    const t2 = now();
    const mixSampler = await sampler("mix");
    const cpu2 = cpuMeter(server);
    const m0 = now();
    const [orderCreate, invoicePost, listPage, dashboard] = await Promise.all([
      openLoop({
        rate: mixRates.create,
        ms: mixMs,
        maxInFlight,
        fire: (i, due) => {
          const op = ops.create(i);
          // Patch latency runs from the intended send time, as the create's own latency does.
          const p = writer()
            .mutation(createRef, orderArgs(op), { shard: data.tenants[op.tenant]!.shard })
            .then((id) => {
              created.push({ id: id as string, key: boardKey(op.tenant, op.board), due });
              return id as string;
            });
          p.then(
            (id) => createdIds.settle(i, id),
            () => createdIds.settle(i, null),
          );
          return p;
        },
      }).finally(() => createdIds.settleRest()),
      openLoop({
        rate: mixRates.post,
        ms: mixMs,
        maxInFlight,
        fire: async (i) => {
          // The order created POST_LAG_S earlier in the create stream's schedule (waiting for it if it is not sent
          // yet or still in flight); a seed order the import did not invoice when there is none (the window's first
          // second), or when that create was not sent or failed.
          const op = ops.post(i);
          const id = op.create === null ? null : await createdIds.get(op.create);
          const orderId = id ?? data.id("orders", op.tenant, op.order);
          if (await poster().mutation(postRef, { orderId, actor: "poster" }, { shard: data.tenants[op.tenant]!.shard })) posted++;
          else skipped++;
        },
      }),
      openLoop({
        rate: mixRates.list,
        ms: mixMs,
        maxInFlight,
        fire: async (i) => {
          // A status list's first page, the next page of the previous arrival's list (its first page again when that
          // one was the last or failed), or one customer's invoices.
          const op = ops.list(i);
          if (op.kind === "invoices") {
            const customerId = data.id("customers", op.tenant, op.customer);
            await reader().query(invByCustomer, { customerId, paginationOpts: { numItems: 50, cursor: null } }, { shard: data.tenants[op.tenant]!.shard, transport: "http" });
            return;
          }
          const prev = op.continues === null ? null : await (listResults[op.continues] ?? null);
          const cursor = prev && !prev.isDone ? prev.continueCursor : null;
          const p = reader().query(statusRef, { status: op.status, paginationOpts: { numItems: 50, cursor } }, { shard: data.tenants[op.tenant]!.shard, transport: "http" }) as Promise<{ continueCursor: string; isDone: boolean }>;
          listResults[i] = p.catch(() => null);
          await p;
        },
      }),
      openLoop({ rate: mixRates.dashboard, ms: mixMs, maxInFlight, fire: (i) => dash().query(summaryRef, {}, { shard: data.tenants[ops.dashboard(i).tenant]!.shard, transport: "http" }) }),
    ]);
    const mixSeconds = (now() - m0) / 1000;
    const mixCpu = cpu2();
    // Let the last patches arrive.
    await sleep(1_500);
    const patchMs: number[] = [];
    let delivered = 0;
    let expected = 0;
    let onWatched = 0;
    for (const c of created) {
      const w = watchers.get(c.key) ?? 0;
      if (w) onWatched++;
      expected += w;
      for (const at of arrivals.get(c.id) ?? []) {
        delivered++;
        patchMs.push(at - c.due);
      }
    }
    subs.forEach((off) => off());
    const mixCounters = await mixSampler.stop();
    mixClients.forEach((c) => c.close());
    if (mixCounters && mixCounters.rowsWritten < orderCreate.ok + posted) invalid.push(`mix: ${mixCounters.rowsWritten} DO rows written for ${orderCreate.ok + posted} writes (counters lost)`);
    const mixResult: HarnessResult["mix"] = {
      seconds: +mixSeconds.toFixed(2),
      rates: mixRates,
      orderCreate,
      invoicePost: { ...invoicePost, posted, skipped, postedPerSecond: Math.round((posted / invoicePost.seconds) * 10) / 10 },
      listPage,
      dashboard,
      subscribers: { count: subscriberCount, boards: watchers.size, watchersPerBoard, watchedShare: created.length ? +(onWatched / created.length).toFixed(3) : 0, patchMs: latency(patchMs), delivered, expected, errors: subErrors.n, firstErrors: subErrors.first },
      serverCpuPct: mixCpu.pct,
      clientCpuPct: mixCpu.clientPct,
      counters: mixCounters,
    };
    partial.mix = mixResult;
    log(`[${mode}] mix (${Math.round(now() - t2)} ms): ${JSON.stringify(mixResult)}`);
    for (const [name, x] of [["order create", orderCreate], ["invoice post", invoicePost], ["list page", listPage], ["dashboard", dashboard]] as const) {
      if (x.errors) invalid.push(`mix: ${x.errors} ${name} errors (${x.firstErrors.join("; ")})`);
    }
    if (subErrors.n) invalid.push(`mix: ${subErrors.n} subscription errors (${subErrors.first.join("; ")})`);
    if (delivered !== expected) invalid.push(`mix: ${delivered} patches delivered, ${expected} expected`);

    // ---------------------------------------------------------------- phase 3: idle window
    // The same polling as every measured window, no load, one step's duration: the server's background CPU rate,
    // subtracted from each step's CPU (`netCpuUsPerOp`).
    const stepClients = Array.from({ length: 8 }, () => client());
    const stepClient = rr(stepClients);
    await warm(stepClients, "ws");
    const idleSampler = await sampler("idle");
    const idleMeter = cpuMeter(server);
    await sleep(options.stepMs);
    const idleCpu = idleMeter();
    const idle: HarnessResult["idle"] = { seconds: +idleCpu.wall.toFixed(2), serverCpuSeconds: idleCpu.cpu, serverCpuPct: idleCpu.pct, clientCpuPct: idleCpu.clientPct, counters: await idleSampler.stop() };
    partial.idle = idle;
    log(`[${mode}] idle: ${JSON.stringify(idle)}`);

    // ---------------------------------------------------------------- phase 4: step load (open loop, order create)
    const steps: HarnessResult["steps"] = [];
    partial.steps = steps;
    let prevStep: { w: typeof idleCpu; ops: number } | null = null;
    for (const [k, rate] of stepRates.entries()) {
      await warm(stepClients, "ws");
      const stepSampler = await sampler(`step ${rate}/s`);
      const cpu = cpuMeter(server);
      const r = await openLoop({
        rate,
        ms: options.stepMs,
        maxInFlight,
        fire: (i) => {
          const op = ops.step(k, i);
          return stepClient().mutation(createRef, orderArgs(op), { shard: data.tenants[op.tenant]!.shard });
        },
      });
      const c = cpu();
      const delta = await stepSampler.stop();
      const perOp = cpuPerOp(c, r.ok, idleCpu);
      const step = {
        ...r,
        processCpuUsPerOp: perOp.processUs,
        netCpuUsPerOp: perOp.netUs,
        marginalCpuUsPerOp: prevStep ? marginalCpuUs(prevStep, { w: c, ops: r.ok }) : null,
        serverCpuPct: c.pct,
        clientCpuPct: c.clientPct,
        counters: delta,
        rowsWrittenPerOp: delta && r.ok ? +(delta.rowsWritten / r.ok).toFixed(1) : null,
        createsPerBatch: delta && delta.batches ? +(r.ok / delta.batches).toFixed(2) : null,
      };
      prevStep = { w: c, ops: r.ok };
      steps.push(step);
      if (r.errors) invalid.push(`step ${rate}/s: ${r.errors} errors (${r.firstErrors.join("; ")})`);
      log(`[${mode}] step ${rate}/s: ${JSON.stringify(step)}`);
    }
    // The relative criterion needs every step (workload.ts); it can only add saturation reasons. The final state is
    // logged (each step's line above was written before it).
    markRelativeSaturation(steps);
    log(`[${mode}] steps, final saturation: ${steps.map((s) => `${s.targetPerSecond}/s ${s.saturated ? `saturated (${s.saturatedBy.join("; ")})` : "not saturated"}`).join(", ")}`);

    return {
      valid: invalid.length === 0,
      invalid,
      mode,
      scale,
      seed,
      idsEnd,
      tenants: data.tenants.length,
      shards,
      options,
      shapeConfig: configJson(config),
      plan: { ...plan, total: data.total() },
      build: { ms: buildMs, workerBytes: build.code.length },
      import: importResult,
      mix: mixResult,
      idle,
      steps,
      socketOpens: socketsIn,
      socketsOpened: socketOpens,
      totalSeconds: Math.round((now() - t0) / 1000),
      machine: {
        cpu: cpus()[0]?.model,
        cpus: cpus().length,
        memGiB: Math.round(totalmem() / 2 ** 30),
        os: `${osType()} ${release()} ${process.arch}`,
        loadavgBefore: loadBefore,
        runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
        ...serverVersions(),
      },
    };
  } finally {
    clients.forEach((c) => c.close());
    await mf.dispose();
    if (!o.keepState) rmSync(stateDir, { recursive: true, force: true });
  }
}
