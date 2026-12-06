// Envelope-scale remote burst of partitioned job queues (issue #219, slice 219c2; write-up in
// docs/spikes/remote/queues-burst.md, raw numbers in docs/spikes/remote/evidence/queues-burst.json).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/queues-burst.ts [phase...]
//     p1 | p4 | shrink | recheck | analytics | destroy        (default: all of them, in that order)
//
// What it does, on the account `ember deploy` resolves (the CLI's `resolveToken`: CLOUDFLARE_API_TOKEN, else the
// wrangler OAuth login):
//   p1       `ember deploy` with queues.partitions = 1, then a burst: 1,000 shards each schedule K action jobs due at
//            one instant T0, so every shard's alarm dispatches its K jobs (one sendBatch) at the same moment.
//   p4       `ember deploy` with queues.partitions = 4, the same deploy again (it must make 0 queue or consumer
//            writes: every Cloudflare API call is counted), then the same burst on 1,000 new shards.
//   shrink   a 60 s stream at P = 4 (shard i's K jobs due at T0 + (i mod 60) s, 1,000 new shards), with
//            `ember deploy` at queues.partitions = 2 started 10 s into it. Removed partitions must keep draining,
//            every job must settle exactly once, and the prune step must keep them ("too soon", the one-hour gate).
//   recheck  the same P = 2 deploy again (no load), within the hour: the prune step's one-hour gate ("too soon").
//   analytics  Cloudflare's own numbers for each run window: Queues GraphQL (messages written/read/deleted per queue,
//            consumer concurrency), Durable Object rows written (GraphQL, per namespace) and the runtime's Analytics
//            Engine points (action executions; `send_failed` / `fallback` queue points). Works after teardown.
//   destroy  `ember destroy`, then lists the account's Workers, Queues, R2 buckets, D1 databases and DO namespaces
//            and checks that no `ember-bench-*` resource remains.
// Teardown runs in a `finally` whatever happens. Only resources named `ember-bench-*` are created (the Worker
// `ember-bench-queues-burst`, its DO namespaces and its queues); no registry D1 (`registry: false`). The Analytics
// Engine dataset is `ember_bench_metrics` (dataset names cannot contain "-"; datasets are implicit and expire their
// points after three months). The admin token is random per process and never printed. Output is redacted.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { partitionOf } from "../../../../packages/server/src/hash.ts";

const PROJECT = "bench-queues";
const ENV = "burst";
const WORKER = `ember-${PROJECT}-${ENV}`;
const DATASET = "ember_bench_metrics";
const REGISTRY = "ember-bench-queues-registry"; // never created (registry: false); destroy only looks it up
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-queues");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-queues-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, "queues-burst.json");
const LOG_FILE = join(EVIDENCE, "queues-burst-log.txt");

// The envelope (docs/spikes/remote/bench.md B1 scale): ≤ 1,000 shards, ≤ 100,000 jobs, ≤ ~2 min of load per run.
const SHARDS = 1000;
const K = 30; // jobs per shard: 30,000 per run
const LEAD_MS = 60_000; // enqueue window before T0
const STREAM_S = 60; // shrink run: cohorts over 60 s
const SHRINK_DEPLOY_AT_MS = 10_000; // shrink run: P = 2 deploy starts at T0 + 10 s
if (SHARDS > 1000 || SHARDS * K > 100_000) throw new Error("outside the envelope");

const assertBench = (name: string) => {
  if (!/^ember-bench-[a-z0-9-]+$/.test(name)) throw new Error(`refusing a resource not named ember-bench-*: ${name}`);
};
assertBench(WORKER);

process.env.EMBER_REGISTRY_NAME = REGISTRY;

// ------------------------------------------------------------------ credentials, client, redaction

function freshToken(): string {
  // OAuth tokens expire within the hour: resolved again before every phase (never printed).
  delete process.env.CLOUDFLARE_API_TOKEN;
  for (let i = 0; ; i++) {
    try {
      const t = resolveToken();
      process.env.CLOUDFLARE_API_TOKEN = t;
      return t;
    } catch (e) {
      if (i >= 2) throw e;
    }
  }
}
let token = freshToken();
const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
const account = accounts.result[0].id as string;
const accountName = accounts.result[0].name as string;
let cf = new CfClient({ accountId: account, token });
const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
const url = `https://${WORKER}.${subdomain}.workers.dev`;
const adminToken = randomBytes(24).toString("base64url");
process.env.EMBER_ADMIN_TOKEN = adminToken;
const refresh = () => {
  token = freshToken();
  cf = new CfClient({ accountId: account, token });
};

const redact = (s: string) => {
  let out = s.split(account).join("<ACCOUNT_ID>").split(ROOT).join("<project>").split(adminToken).join("<admin>");
  if (subdomain) out = out.split(subdomain).join("<subdomain>");
  return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>").replace(/\/Users\/[^\s"']+/g, "<path>");
};
const logLines: string[] = existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").split("\n").filter(Boolean) : [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ` + xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  logLines.push(line);
  console.log(line);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Ev = Record<string, any>;
const ev: Ev = existsSync(EV_FILE) ? JSON.parse(readFileSync(EV_FILE, "utf8")) : {};
const flush = () => {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(EV_FILE, redact(JSON.stringify(ev, null, 2)) + "\n");
  writeFileSync(LOG_FILE, logLines.join("\n") + "\n");
};
// Not committed: queue and namespace ids and run windows, for the analytics phase (also after teardown).
type State = { runs?: Record<string, RunWindow>; queues?: Record<string, string>; namespaces?: Record<string, string> };
type RunWindow = { t0: number; start: number; end: number; partitions: number; queues: string[]; switchAt?: number };
const state = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const save = (s: Partial<State>) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};

// ------------------------------------------------------------------ the project

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

// One shard kind, placed in eastern North America whatever the first caller's location (the laptop is in Brazil).
export default defineSchema({
  shards: { b: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: { notes: defineTable({ n: v.number() }) },
});
`;

const BENCH = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";

// Schedules k action jobs due at one instant (\`at\`, ms). Internal: only the admin API (\`/api/_ember/run\`) calls it.
export const enqueue = internalMutation({
  args: { k: v.number(), at: v.number() },
  handler: (ctx, { k, at }) => {
    if (!Number.isInteger(k) || k < 1 || k > 100) throw new Error("k must be 1..100");
    for (let i = 0; i < k; i++) ctx.scheduler.runAt(at, internal.bench.work, { i });
    return k;
  },
});

// The job: trivial, so the numbers are the queue path's (dispatch, delivery, claim, settle), not the action's.
export const work = internalAction({ args: { i: v.number() }, handler: async () => null });
`;

function writeProject(partitions: number) {
  if (!existsSync(join(ROOT, "ember.json"))) {
    mkdirSync(ROOT, { recursive: true });
    init({ dir: ROOT, project: PROJECT });
    for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(ROOT, f), { force: true });
  }
  const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8"));
  cfg.account = account;
  cfg.resources = { actions: true };
  cfg.metrics = { enabled: true, dataset: DATASET };
  cfg.environments = { [ENV]: { queues: { partitions } } };
  writeFileSync(join(ROOT, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(join(ROOT, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(ROOT, "ember/bench.ts"), BENCH);
}

/** `ember deploy` (the CLI's own function), with every Cloudflare API call counted by method and path. */
async function doDeploy(partitions: number, label: string, t0?: number) {
  refresh();
  writeProject(partitions);
  const calls: Array<{ method: string; path: string; status: number }> = [];
  const counting: typeof fetch = async (input, init) => {
    const res = await fetch(input as any, init);
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    if (u.hostname === "api.cloudflare.com") calls.push({ method: (init?.method ?? "GET").toUpperCase(), path: u.pathname.replace(/^\/client\/v4\/accounts\/[^/]+/, ""), status: res.status });
    return res;
  };
  const lines: string[] = [];
  const started = Date.now();
  const rel = (t: number) => (t0 === undefined ? "" : `[T0${t - t0 >= 0 ? "+" : ""}${((t - t0) / 1000).toFixed(1)}s] `);
  const r = await deploy(loadProject(ROOT), {
    env: ENV,
    adminToken,
    registry: false,
    fetch: counting,
    token,
    wait: { timeoutMs: 180_000 },
    message: `queues burst: ${label}`,
    log: (l) => {
      const line = redact(rel(Date.now()) + l);
      lines.push(line);
      say(`  deploy(${label}) ${line}`);
    },
  });
  const ended = Date.now();
  const queueWrites = calls.filter((c) => c.method !== "GET" && /^\/queues(\/|$)/.test(c.path));
  const out = {
    label,
    partitions,
    ms: ended - started,
    startedAt: new Date(started).toISOString(),
    endedAt: new Date(ended).toISOString(),
    versionId: r.versionId,
    queues: r.queues ?? null,
    cloudflareCalls: calls.length,
    writes: calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace(/[0-9a-f]{32}/g, "<id>")} ${c.status}`),
    queueOrConsumerWrites: queueWrites.map((c) => `${c.method} ${c.path.replace(/[0-9a-f]{32}/g, "<id>")} ${c.status}`),
    log: lines,
  };
  say(`deploy ${label}: ${out.ms} ms, version ${r.versionId}, ${calls.length} Cloudflare calls, ${queueWrites.length} queue/consumer writes`, r.queues ?? {});
  return { r, out, started, ended };
}

async function envQueues(): Promise<Array<{ queue_id: string; queue_name: string; consumers?: Array<{ script?: string; script_name?: string }> }>> {
  const all: any[] = [];
  for (let page = 1; ; page++) {
    const r = await cf.request<any[]>("GET", `/queues?per_page=500&page=${page}`);
    if (!r.success) throw new Error(`GET /queues: ${r.status}`);
    all.push(...(r.result ?? []));
    const info = (r as any).result_info;
    if (!info || page >= (info.total_pages ?? 1)) break;
  }
  return all.filter((q) => String(q.queue_name).startsWith(`${WORKER}-`));
}

/** Partition index → queue (name, id): `-actions` is 0, `-act-<i>` is i. */
async function partitionQueues(): Promise<Map<number, { name: string; id: string }>> {
  const out = new Map<number, { name: string; id: string }>();
  for (const q of await envQueues()) {
    assertBench(q.queue_name);
    if (q.queue_name === `${WORKER}-actions`) out.set(0, { name: q.queue_name, id: q.queue_id });
    const m = new RegExp(`^${WORKER}-act-(\\d+)$`).exec(q.queue_name);
    if (m) out.set(Number(m[1]), { name: q.queue_name, id: q.queue_id });
  }
  const ids = { ...(state().queues ?? {}) };
  for (const q of out.values()) ids[q.name] = q.id;
  save({ queues: ids });
  return out;
}

async function recordNamespaces() {
  const ns = await cf.call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const mine = ns.filter((n) => n.script === WORKER);
  save({ namespaces: Object.fromEntries(mine.map((n) => [n.class ?? n.name, n.id])) });
  return mine;
}

/** This env's queues (consumers, backlog) and the live Worker's queue bindings and queue vars. */
async function queueInventory() {
  const after = await envQueues();
  const queues = await Promise.all(
    after.map(async (q) => {
      const c = await cf.request<Array<{ script?: string; script_name?: string; type?: string; settings?: unknown }>>("GET", `/queues/${q.queue_id}/consumers`);
      const m = await cf.request<{ backlog_count?: number }>("GET", `/queues/${q.queue_id}/metrics`);
      return { queue: q.queue_name, consumers: (c.result ?? []).map((x) => ({ script: x.script ?? x.script_name ?? x.type ?? "?", settings: x.settings })), backlog: m.result?.backlog_count ?? null };
    }),
  );
  const settings = await cf.request<{ bindings?: Array<{ type: string; name: string; text?: string; queue_name?: string }> }>("GET", `/workers/scripts/${WORKER}/settings`);
  const bindings = (settings.result?.bindings ?? []).filter((b) => /^EMBER_(QUEUE_|ACTIONS)/.test(b.name)).map((b) => ({ name: b.name, type: b.type, ...(b.text !== undefined ? { text: b.text } : {}), ...(b.queue_name ? { queue: b.queue_name } : {}) }));
  return { queues: queues.sort((a, b) => a.queue.localeCompare(b.queue)), bindings: bindings.sort((a, b) => a.name.localeCompare(b.name)) };
}

// ------------------------------------------------------------------ admin calls (the runtime's own surface)

const admin = (path: string, init: RequestInit = {}) => fetch(`${url}${path}`, { ...init, headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json", ...(init.headers ?? {}) } });

async function pool<T, R>(items: T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i]!, i);
      }
    }),
  );
  return out;
}

async function withRetry<R>(f: () => Promise<R>, tries = 4): Promise<R> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= tries - 1) throw e;
      await sleep(500 * 2 ** i);
    }
  }
}

async function enqueue(shard: string, k: number, at: number) {
  return withRetry(async () => {
    const r = await admin("/api/_ember/run", { method: "POST", body: JSON.stringify({ fn: "bench:enqueue", args: { k, at }, shard }) });
    const b = (await r.json()) as any;
    if (!b.ok) throw new Error(`enqueue ${shard}: ${r.status} ${JSON.stringify(b.error)}`);
  });
}

const isWork = (j: { fn: string }) => /(^|[:/])work$/.test(j.fn);
type JobRow = { job_id: string; state: string; attempts: number; last_error: string | null; scheduled_at: number | null; run_at: number; created_at: number; updated_at: number; fn: string };
async function shardJobs(shard: string): Promise<JobRow[]> {
  return withRetry(async () => {
    const rows: JobRow[] = [];
    let cursor = "";
    for (;;) {
      const r = await admin(`/api/_ember/data?shard=${encodeURIComponent(shard)}&table=_jobs&limit=200${cursor ? `&cursor=${cursor}` : ""}`);
      const b = (await r.json()) as any;
      if (!b.ok) throw new Error(`data ${shard}: ${r.status} ${JSON.stringify(b.error)}`);
      rows.push(...b.rows);
      if (b.done || !b.cursor) return rows;
      cursor = b.cursor;
    }
  });
}
async function shardInspect(shard: string): Promise<{ rows: { read: number; written: number }; jobs: unknown[]; finishedJobs: number; booted: number }> {
  return withRetry(async () => {
    const r = await admin(`/api/_ember/inspect?shard=${encodeURIComponent(shard)}`);
    const b = (await r.json()) as any;
    if (!b.ok) throw new Error(`inspect ${shard}: ${r.status}`);
    return { rows: b.shard.rows, jobs: b.shard.jobs, finishedJobs: b.shard.finishedJobs, booted: b.shard.stats.booted };
  });
}

async function backlog(queues: Map<number, { name: string; id: string }>) {
  const out: Record<string, number | null> = {};
  await Promise.all(
    [...queues].map(async ([i, q]) => {
      const r = await cf.request<{ backlog_count?: number }>("GET", `/queues/${q.id}/metrics`).catch(() => null);
      out[`p${i}`] = r?.success ? (r.result?.backlog_count ?? null) : null;
    }),
  );
  return out;
}

// ------------------------------------------------------------------ the heavy lock (the laptop stays quiet)

async function heavyLock(): Promise<() => void> {
  const dir = "/tmp/ember-heavy.lock";
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      const pid = Number(existsSync(`${dir}/pid`) ? readFileSync(`${dir}/pid`, "utf8").trim() : "");
      let alive = false;
      if (pid) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {}
      }
      if (!alive && pid) rmSync(dir, { recursive: true, force: true });
      else await sleep(30_000);
    }
  }
  writeFileSync(`${dir}/pid`, String(process.pid));
  const release = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", release);
  return release;
}

// ------------------------------------------------------------------ one run

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

type Verify = { shard: string; jobs: JobRow[]; inspect: Awaited<ReturnType<typeof shardInspect>> };

/**
 * Enqueues (cohort(i) gives shard i's due time), samples the queues' backlog while the jobs run, then reads every
 * shard's `_jobs` rows and counters through the admin API until each shard's K jobs are finished (or the deadline).
 */
async function run(label: string, prefix: string, partitions: number, dueAt: (i: number, t0: number) => number, during?: (t0: number) => Promise<unknown>) {
  const queues = await partitionQueues();
  say(`${label}: partition queues`, Object.fromEntries([...queues].map(([i, q]) => [i, q.name])));
  const shards = Array.from({ length: SHARDS }, (_, i) => `b:${prefix}-${i}`);
  const start = Date.now();
  const t0 = start + LEAD_MS;
  const dues = shards.map((_, i) => dueAt(i, t0));
  say(`${label}: enqueue ${SHARDS} shards × ${K} jobs, T0 = ${new Date(t0).toISOString()}`);
  await pool(shards, 32, (s, i) => enqueue(s, K, dues[i]!));
  const enqueued = Date.now();
  const lastDue = Math.max(...dues);
  say(`${label}: enqueued in ${enqueued - start} ms (${((t0 - enqueued) / 1000).toFixed(1)} s before T0)`);
  const valid = enqueued < t0 - 5_000;
  const samples: Array<{ t: number } & Record<string, number | null>> = [];
  const duringP = during ? sleep(Math.max(0, t0 - Date.now())).then(() => during(t0)) : Promise.resolve(null);
  // Sample backlog every 2 s from T0 − 5 s; stop once every queue reads 0 three times in a row after the last due time.
  await sleep(Math.max(0, t0 - 5_000 - Date.now()));
  let zeros = 0;
  let sampleQueues = queues;
  while (Date.now() < lastDue + 240_000) {
    const b = await backlog(sampleQueues);
    samples.push({ t: Date.now() - t0, ...b });
    const allZero = Object.values(b).every((x) => x === 0);
    zeros = Date.now() > lastDue + 5_000 && allZero ? zeros + 1 : 0;
    if (zeros >= 3) break;
    await sleep(2_000);
  }
  const duringOut = await duringP;
  say(`${label}: backlog drained (by the metrics) at T0+${((Date.now() - t0) / 1000).toFixed(1)} s; verifying ${SHARDS} shards`);
  // Every shard's rows, until its K jobs are finished (success or failed), for at most 4 more minutes.
  const results = new Map<string, Verify>();
  const deadline = Date.now() + 240_000;
  let todo = shards;
  for (let pass = 0; todo.length && Date.now() < deadline; pass++) {
    if (pass) await sleep(15_000);
    const got = await pool(todo, 32, async (s) => ({ shard: s, jobs: await shardJobs(s), inspect: await shardInspect(s) }));
    for (const g of got) results.set(g.shard, g);
    todo = got.filter((g) => g.jobs.filter((j) => j.state === "success" || j.state === "failed").length < K).map((g) => g.shard);
    say(`${label}: verify pass ${pass}: ${todo.length} shard(s) not finished`);
  }
  const end = Date.now();
  // Raw rows (not committed), so the numbers can be recomputed if the summary below needs fixing.
  writeFileSync(join(STATE, `../ember-bench-queues-raw-${label}.json`), JSON.stringify({ t0, start, enqueued, shards, samples, results: [...results.values()].map((v) => ({ shard: v.shard, inspect: v.inspect, jobs: v.jobs.map((j) => ({ job_id: j.job_id, fn: j.fn, state: j.state, attempts: j.attempts, last_error: j.last_error, scheduled_at: j.scheduled_at, run_at: j.run_at })) })) }));
  const windows = { ...(state().runs ?? {}) };
  windows[label] = { t0, start, end, partitions, queues: [...queues.values()].map((q) => q.name) };
  save({ runs: windows });
  return { label, prefix, shards, t0, start, enqueued, valid, lastDue, samples, results, unfinished: todo, duringOut, queues };
}

/** The numbers a run is judged on, from the job rows (the shard's clock) and the counters. */
function summarize(r: Awaited<ReturnType<typeof run>>, partitionsForShare: number, dueAt: (i: number, t0: number) => number) {
  const all: Array<JobRow & { shard: string; due: number }> = [];
  let rowsWritten = 0;
  let rowsRead = 0;
  r.shards.forEach((s, i) => {
    const v = r.results.get(s);
    if (!v) return;
    rowsWritten += v.inspect.rows.written;
    rowsRead += v.inspect.rows.read;
    for (const j of v.jobs) if (isWork(j)) all.push({ ...j, shard: s, due: dueAt(i, r.t0) });
  });
  const expected = r.shards.length * K;
  const byState: Record<string, number> = {};
  const byAttempts: Record<string, number> = {};
  for (const j of all) {
    byState[j.state] = (byState[j.state] ?? 0) + 1;
    if (j.state === "success") byAttempts[j.attempts] = (byAttempts[j.attempts] ?? 0) + 1;
  }
  const ok = all.filter((j) => j.state === "success");
  // Exactly once: K distinct job ids per shard, every one `success` with attempts = 1 (one run, settled once), and
  // every one finished within its lease (5 min) of its due time, so no lease ran out: an expired lease is the only
  // way a job claimed by the consumer runs a second time (in the shard), and a duplicate delivery is refused by
  // the claim (`dispatched` → `claimed` happens once).
  const perShard = r.shards.map((s) => {
    const js = (r.results.get(s)?.jobs ?? []).filter((j) => isWork(j));
    return { shard: s, n: js.length, distinct: new Set(js.map((j) => j.job_id)).size, success: js.filter((j) => j.state === "success").length, once: js.filter((j) => j.state === "success" && j.attempts === 1).length };
  });
  const lat = ok.map((j) => j.run_at - j.due);
  const maxLat = lat.length ? Math.max(...lat) : null;
  const exactlyOnce = {
    shardsChecked: perShard.length,
    shardsWithKDistinctJobs: perShard.filter((p) => p.n === K && p.distinct === K).length,
    shardsAllSettledOnce: perShard.filter((p) => p.once === K).length,
    jobsSettledOnce: perShard.reduce((a, p) => a + p.once, 0),
    expected,
    maxDueToSettleMs: maxLat,
    withinLease: maxLat !== null && maxLat < 300_000,
    badShards: perShard.filter((p) => p.once !== K).slice(0, 10),
  };
  // Throughput, end to end: from the due instant (T0 for a burst) to the settle (`run_at` of a success row).
  const settledAt = ok.map((j) => j.run_at).sort((a, b) => a - b);
  const firstDue = Math.min(...all.map((j) => j.due));
  const at = (q: number) => (settledAt.length ? (settledAt[Math.min(settledAt.length - 1, Math.ceil(q * settledAt.length) - 1)]! - firstDue) / 1000 : null);
  const perSecond = new Map<number, number>();
  for (const t of settledAt) {
    const s = Math.floor((t - firstDue) / 1000);
    perSecond.set(s, (perSecond.get(s) ?? 0) + 1);
  }
  const series = [...perSecond].sort((a, b) => a[0] - b[0]);
  // Share per partition: the shards' partition (`partitionOf`, what the runtime routes by) times their settled jobs.
  const share: Record<string, { shards: number; jobs: number; share: number }> = {};
  for (let p = 0; p < partitionsForShare; p++) share[`p${p}`] = { shards: 0, jobs: 0, share: 0 };
  for (const ps of perShard) {
    const p = partitionOf(ps.shard, partitionsForShare);
    share[`p${p}`]!.shards++;
    share[`p${p}`]!.jobs += ps.success;
  }
  for (const v of Object.values(share)) v.share = +(v.jobs / Math.max(1, ok.length)).toFixed(4);
  return {
    valid: r.valid,
    enqueueMs: r.enqueued - r.start,
    expected,
    found: all.length,
    byState,
    successAttempts: byAttempts,
    failed: byState.failed ?? 0,
    unfinishedShards: r.unfinished.length,
    exactlyOnce,
    throughput: {
      settled: ok.length,
      lastSettleS: at(1),
      jobsPerSecond: at(1) ? Math.round(ok.length / at(1)!) : null,
      t50S: at(0.5),
      t90S: at(0.9),
      t99S: at(0.99),
      peak1sJobs: series.length ? Math.max(...series.map((x) => x[1])) : null,
      dueToSettleMs: { p50: pct(lat, 50), p90: pct(lat, 90), p99: pct(lat, 99), max: maxLat },
      perSecond: series,
    },
    computedShare: share,
    rows: { written: rowsWritten, read: rowsRead, writtenPerJob: +(rowsWritten / Math.max(1, ok.length)).toFixed(2), note: "Shard.inspect().rows of each shard's object instance (since it started)" },
    backlogSamples: r.samples,
  };
}

const burstDue = (_i: number, t0: number) => t0;
const streamDue = (i: number, t0: number) => t0 + (i % STREAM_S) * 1000;

async function burstPhase(label: "p1" | "p4", partitions: number) {
  ev.meta ??= {};
  Object.assign(ev.meta, { account: accountName, worker: WORKER, shards: SHARDS, jobsPerShard: K, leadMs: LEAD_MS, locationHint: "enam", dataset: DATASET });
  const d1 = await doDeploy(partitions, `${label} deploy`);
  ev[label] = { deploy: d1.out };
  if (partitions > 1) {
    const d2 = await doDeploy(partitions, `${label} identical redeploy`);
    ev[label].redeploy = d2.out;
  }
  ev[label].resources = await queueInventory();
  say(`${label}: queues and bindings after the deploy`, ev[label].resources);
  await recordNamespaces();
  flush();
  // Harness check before the load: one shard, 2 jobs, settled and read back (disclosed in the write-up).
  const smokeShard = `b:${label}-smoke`;
  await enqueue(smokeShard, 2, Date.now() + 2_000);
  let smoke: JobRow[] = [];
  for (let i = 0; i < 30; i++) {
    await sleep(2_000);
    smoke = await shardJobs(smokeShard);
    if (smoke.filter((j) => j.state === "success").length === 2) break;
  }
  ev[label].smoke = smoke.map((j) => ({ state: j.state, attempts: j.attempts, dueToSettleMs: j.run_at - (j.scheduled_at ?? j.run_at) }));
  say(`${label}: smoke`, ev[label].smoke);
  if (smoke.filter((j) => j.state === "success").length !== 2) throw new Error(`${label}: the harness smoke check did not settle`);
  const r = await run(label, label, partitions, burstDue);
  try {
    ev[label].result = summarize(r, partitions, burstDue);
  } catch (e) {
    ev[label].result = { summaryError: (e as Error).message };
    say(`${label}: summary failed (raw rows kept): ${(e as Error).stack}`);
    flush();
    return;
  }
  ev[label].result.partitionsDeployed = partitions;
  say(`${label}: result`, { ...ev[label].result, backlogSamples: undefined, throughput: { ...ev[label].result.throughput, perSecond: undefined } });
  flush();
}

async function shrinkPhase() {
  const d = await doDeploy(4, "shrink: P = 4 before the run");
  ev.shrink = { deployBefore: d.out };
  flush();
  const r = await run("shrink", "sh", 4, streamDue, async (t0) => {
    await sleep(Math.max(0, t0 + SHRINK_DEPLOY_AT_MS - Date.now()));
    const res = await doDeploy(2, "shrink to P = 2 under load", t0);
    return { ...res.out, liveAtT0S: (res.ended - t0) / 1000, startedAtT0S: (res.started - t0) / 1000 };
  });
  ev.shrink.deployShrink = r.duringOut;
  const windows = { ...(state().runs ?? {}) };
  const sw = r.duringOut as any;
  windows.shrink = { ...windows.shrink!, switchAt: r.t0 + Math.round(sw.liveAtT0S * 1000) };
  save({ runs: windows });
  try {
    ev.shrink.result = summarize(r, 4, streamDue);
  } catch (e) {
    ev.shrink.result = { summaryError: (e as Error).message };
    say(`shrink: summary failed (raw rows kept): ${(e as Error).stack}`);
  }
  // Which shards moved: at P = 4 in partitions 2 and 3, at P = 2 in 0 and 1.
  const moved = r.shards.filter((s) => partitionOf(s, 4) >= 2);
  ev.shrink.result.shardsInRemovedPartitions = moved.length;
  ev.shrink.result.jobsOfThoseShardsSettledOnce = moved.reduce((a, s) => a + (r.results.get(s)?.jobs ?? []).filter((j) => isWork(j) && j.state === "success" && j.attempts === 1).length, 0);
  // Nothing deleted early: every partition queue still there, still consumed by this Worker.
  const inv = await queueInventory();
  ev.shrink.queuesAfter = inv.queues;
  ev.shrink.bindingsAfter = inv.bindings;
  say("shrink: result", { ...ev.shrink.result, backlogSamples: undefined, throughput: { ...ev.shrink.result.throughput, perSecond: undefined } });
  say("shrink: queues after", ev.shrink.queuesAfter, "bindings after", ev.shrink.bindingsAfter);
  flush();
}

/**
 * The deploy that shrinks keeps the removed partitions because the version live when it read the state (the P = 4
 * one) still binds them. The one-hour gate ("too soon") is what keeps them on the next deploy: the same P = 2 config
 * again, no load, within the hour.
 */
async function recheckPhase() {
  const d = await doDeploy(2, "same P = 2 config again, within the hour");
  ev.shrink ??= {};
  ev.shrink.deployAgain = d.out;
  const inv = await queueInventory();
  ev.shrink.queuesAfterAgain = inv.queues;
  ev.shrink.bindingsAfterAgain = inv.bindings;
  say("recheck: queues after", inv.queues.map((q) => q.queue), "bindings", inv.bindings);
  flush();
}

// ------------------------------------------------------------------ Cloudflare's own numbers

async function gql(query: string, variables: Record<string, unknown>) {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...variables } }) });
  const j = (await r.json()) as any;
  if (j.errors?.length) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 300)}`);
  return j.data.viewer.accounts[0];
}
async function aeSql(sql: string) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: sql });
  const text = await r.text();
  if (!r.ok) throw new Error(`AE SQL ${r.status}: ${text.slice(0, 300)}`);
  return (JSON.parse(text) as any).data as Array<Record<string, string>>;
}
const aeTime = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 19);

async function analyticsPhase() {
  refresh();
  const st = state();
  const idToName = Object.fromEntries(Object.entries(st.queues ?? {}).map(([n, id]) => [id, n]));
  ev.analytics ??= {};
  for (const [label, w] of Object.entries(st.runs ?? {})) {
    try {
    // The run's own window: from its first enqueue (no message is written before T0) to 10 s after every job was
    // read back settled. Consecutive runs are 14–45 s apart, so wider margins would count the next run's traffic.
    const s = new Date(w.start).toISOString();
    const e = new Date(w.end + 10_000).toISOString();
    const ids = w.queues.map((n) => st.queues?.[n]).filter(Boolean) as string[];
    const expectWrites = SHARDS * K;
    let ops: any[] = [];
    // Analytics lag: wait until the messages written in the window reach the jobs dispatched (or 8 minutes).
    for (let i = 0; i < 16; i++) {
      const a = await gql(`query($a:String!,$s:Time!,$e:Time!,$q:[String!]){viewer{accounts(filter:{accountTag:$a}){queueMessageOperationsAdaptiveGroups(limit:1000,filter:{datetime_geq:$s,datetime_leq:$e,queueId_in:$q}){count sum{billableOperations bytes} dimensions{queueId actionType}}}}}`, { s, e, q: ids });
      ops = a.queueMessageOperationsAdaptiveGroups;
      const writes = ops.filter((o) => o.dimensions.actionType === "WriteMessage").reduce((x, o) => x + o.count, 0);
      if (writes >= expectWrites) break;
      say(`analytics ${label}: ${writes}/${expectWrites} writes reported so far; waiting 30 s`);
      await sleep(30_000);
    }
    const perQueue: Record<string, Record<string, number>> = {};
    for (const o of ops) {
      const n = idToName[o.dimensions.queueId] ?? o.dimensions.queueId;
      (perQueue[n] ??= {})[o.dimensions.actionType] = o.count;
      perQueue[n]!.billableOperations = (perQueue[n]!.billableOperations ?? 0) + o.sum.billableOperations;
    }
    const totalWrites = Object.values(perQueue).reduce((x, q) => x + (q.WriteMessage ?? 0), 0);
    for (const q of Object.values(perQueue)) q.writeShare = +((q.WriteMessage ?? 0) / Math.max(1, totalWrites)).toFixed(4);
    const conc = await gql(`query($a:String!,$s:Time!,$e:Time!,$q:[String!]){viewer{accounts(filter:{accountTag:$a}){queueConsumerMetricsAdaptiveGroups(limit:1000,filter:{datetime_geq:$s,datetime_leq:$e,queueId_in:$q}){avg{concurrency} dimensions{queueId datetimeMinute}}}}}`, { s, e, q: ids }).catch((x: Error) => ({ error: x.message }));
    const concurrency = "error" in conc ? conc : (conc.queueConsumerMetricsAdaptiveGroups as any[]).map((c) => ({ queue: idToName[c.dimensions.queueId] ?? c.dimensions.queueId, minute: c.dimensions.datetimeMinute, avgConcurrency: +c.avg.concurrency.toFixed(1) }));
    // Per second, for the shrink run: writes stop on the removed partitions at the switch; reads go on (draining).
    let perSecond: unknown = undefined;
    if (label === "shrink") {
      const a = await gql(`query($a:String!,$s:Time!,$e:Time!,$q:[String!]){viewer{accounts(filter:{accountTag:$a}){queueMessageOperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s,datetime_leq:$e,queueId_in:$q}){count dimensions{queueId actionType datetime}}}}}`, { s, e, q: ids });
      const rows = (a.queueMessageOperationsAdaptiveGroups as any[]).map((o) => ({ queue: idToName[o.dimensions.queueId] ?? o.dimensions.queueId, op: o.dimensions.actionType, t: (Date.parse(o.dimensions.datetime) - w.t0) / 1000, n: o.count }));
      const removed = rows.filter((x) => /-act-[23]$/.test(x.queue));
      // The switch: the deploy's "deployed <version>@100%" line (its time relative to T0), else the deploy's end.
      const live = ((ev.shrink?.deployShrink?.log ?? []) as string[]).map((l) => /^\[T0\+([\d.]+)s\]\s+deployed \S+@100%/.exec(l)).find(Boolean);
      const sw = live ? Number(live[1]) : ((w.switchAt ?? w.end) - w.t0) / 1000;
      perSecond = {
        switchAtT0S: sw,
        removedPartitions: {
          writesBeforeSwitch: removed.filter((x) => x.op === "WriteMessage" && x.t < sw).reduce((q, x) => q + x.n, 0),
          writesAfterSwitch: removed.filter((x) => x.op === "WriteMessage" && x.t >= sw).reduce((q, x) => q + x.n, 0),
          readsAfterSwitch: removed.filter((x) => x.op === "ReadMessage" && x.t >= sw).reduce((q, x) => q + x.n, 0),
          deletesAfterSwitch: removed.filter((x) => x.op === "DeleteMessage" && x.t >= sw).reduce((q, x) => q + x.n, 0),
          lastWriteT0S: Math.max(-Infinity, ...removed.filter((x) => x.op === "WriteMessage").map((x) => x.t)),
          lastDeleteT0S: Math.max(-Infinity, ...removed.filter((x) => x.op === "DeleteMessage").map((x) => x.t)),
        },
        rows: rows.sort((x, y) => x.t - y.t || x.queue.localeCompare(y.queue)),
      };
    }
    // The runtime's own points (Analytics Engine): action executions, and queue sends that failed or fell back.
    const where = `blob1 = '${PROJECT}' AND blob2 = '${ENV}' AND timestamp >= toDateTime('${aeTime(w.start)}') AND timestamp <= toDateTime('${aeTime(w.end + 10_000)}')`;
    const ae = await aeSql(`SELECT blob5 AS kind, blob4 AS fn, blob6 AS status, blob7 AS code, double13 AS part, SUM(_sample_interval) AS points, SUM(_sample_interval * double5) AS executions, SUM(_sample_interval * double15) AS messages FROM ${DATASET} WHERE ${where} GROUP BY kind, fn, status, code, part ORDER BY kind, fn, status, part`).catch((x: Error) => [{ error: x.message }]);
    ev.analytics[label] = { window: { start: new Date(w.start).toISOString(), t0: new Date(w.t0).toISOString(), end: new Date(w.end).toISOString() }, queues: perQueue, totalWrites, concurrency, perSecond, analyticsEngine: ae };
    say(`analytics ${label}:`, { queues: perQueue, totalWrites, ae });
    flush();
    } catch (e) {
      say(`analytics ${label} FAILED: ${(e as Error).message}`);
      ev.analytics[label] = { error: (e as Error).message };
      flush();
    }
  }
  // Durable Object rows (billed, GraphQL), per minute and namespace over the whole session: runs are 14–45 s apart,
  // so a minute can hold the tail of one run and the enqueue of the next. Rows per job = the session total / jobs.
  try {
    const runs = Object.values(st.runs ?? {});
    const nsName = Object.fromEntries(Object.entries(st.namespaces ?? {}).map(([k, v]) => [v, k]));
    const minute = (t: number) => new Date(t).toISOString().slice(0, 16) + ":00Z";
    const a = await gql(`query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{rowsRead rowsWritten} dimensions{namespaceId datetimeMinute}}}}}`, { s: minute(Math.min(...runs.map((r) => r.start)) - 300_000), e: minute(Math.max(...runs.map((r) => r.end)) + 300_000), n: Object.values(st.namespaces ?? {}) });
    const rows = (a.durableObjectsPeriodicGroups as any[]).map((g) => ({ minute: g.dimensions.datetimeMinute, namespace: nsName[g.dimensions.namespaceId] ?? g.dimensions.namespaceId, rowsWritten: g.sum.rowsWritten, rowsRead: g.sum.rowsRead })).sort((x, y) => x.minute.localeCompare(y.minute) || x.namespace.localeCompare(y.namespace));
    const written = rows.reduce((x, r) => x + r.rowsWritten, 0);
    const jobs = runs.length * SHARDS * K;
    ev.analytics.durableObjectsPerMinute = rows;
    ev.analytics.durableObjectsTotal = { rowsWritten: written, rowsRead: rows.reduce((x, r) => x + r.rowsRead, 0), jobs, rowsWrittenPerJob: +(written / jobs).toFixed(2) };
    say("analytics durable objects:", ev.analytics.durableObjectsTotal);
  } catch (e) {
    ev.analytics.durableObjectsTotal = { error: (e as Error).message };
  }
  flush();
}

// ------------------------------------------------------------------ teardown, verified

async function inventory() {
  const scripts = (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id);
  const queues: string[] = [];
  for (let page = 1; ; page++) {
    const r = await cf.request<any[]>("GET", `/queues?per_page=500&page=${page}`);
    queues.push(...(r.result ?? []).map((q: any) => q.queue_name));
    if (page >= ((r as any).result_info?.total_pages ?? 1)) break;
  }
  const r2 = ((await cf.request<any>("GET", "/r2/buckets?per_page=1000")).result?.buckets ?? []).map((b: any) => b.name as string);
  const d1 = (await cf.call<Array<{ name: string }>>("GET", "/d1/database?per_page=100")).map((d) => d.name);
  const ns = await cf.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const bench = (n: string) => n.startsWith("ember-bench-");
  return {
    totals: { workers: scripts.length, queues: queues.length, r2Buckets: r2.length, d1: d1.length, doNamespaces: ns.length },
    emberBench: {
      workers: scripts.filter(bench),
      queues: queues.filter(bench),
      r2Buckets: r2.filter(bench),
      d1: d1.filter(bench),
      doNamespaces: ns.filter((n) => bench(n.script ?? "") || bench(n.name)).map((n) => `${n.script ?? ""}:${n.name}`),
    },
  };
}

async function destroyPhase() {
  refresh();
  const before = await inventory();
  say("inventory before destroy (ember-bench-*):", before.emberBench);
  let result: unknown = null;
  if (existsSync(join(ROOT, "ember.json"))) {
    const lines: string[] = [];
    result = await destroy(loadProject(ROOT), { env: ENV, yes: true, token, registryName: REGISTRY, log: (l) => (lines.push(redact(l)), say(`  destroy ${l}`)) });
    ev.teardown = { log: lines };
  } else {
    // No project on disk (an earlier process removed it): delete what is left by name, after the same name check.
    say("no project on disk: deleting leftovers by name");
    // One listing for both loops, so only queues whose consumers were detached (and that passed the name check) go.
    const leftovers = (await envQueues()).filter((q) => q.queue_name.startsWith(`${WORKER}-`));
    for (const q of leftovers) {
      assertBench(q.queue_name);
      for (const c of (await cf.request<any[]>("GET", `/queues/${q.queue_id}/consumers`)).result ?? []) await cf.request("DELETE", `/queues/${q.queue_id}/consumers/${c.consumer_id}`);
    }
    await cf.request("DELETE", `/workers/scripts/${WORKER}?force=true`);
    for (const q of leftovers) await cf.request("DELETE", `/queues/${q.queue_id}`);
    ev.teardown = { log: ["deleted leftovers by name"] };
  }
  const gone = await cf.request("GET", `/workers/scripts/${WORKER}/settings`);
  const after = await inventory();
  ev.teardown = { ...ev.teardown, result, workerSettingsAfter: gone.success ? "STILL EXISTS" : `${(gone.errors as any)?.[0]?.code ?? gone.status} (gone)`, inventoryBefore: before, inventoryAfter: after, at: new Date().toISOString() };
  const left = Object.values(after.emberBench).flat();
  say("inventory after destroy:", after);
  say(left.length ? `TEARDOWN INCOMPLETE: ${left.join(", ")}` : "teardown verified: no ember-bench-* Worker, queue, R2 bucket, D1 database or DO namespace remains");
  flush();
  if (!left.length) rmSync(ROOT, { recursive: true, force: true });
  return left;
}

// ------------------------------------------------------------------ main

const phases = process.argv.slice(2);
const order = phases.length ? phases : ["p1", "p4", "shrink", "recheck", "analytics", "destroy"];
say(`queues burst ${order.join(" ")} on account "${accountName}", Worker ${WORKER}`);
const release = order.some((p) => ["p1", "p4", "shrink", "recheck"].includes(p)) ? await heavyLock() : () => {};
let failure: unknown = null;
try {
  for (const p of order) {
    if (p === "p1") await burstPhase("p1", 1);
    else if (p === "p4") await burstPhase("p4", 4);
    else if (p === "shrink") await shrinkPhase();
    else if (p === "recheck") await recheckPhase();
    else if (p === "analytics") await analyticsPhase();
    else if (p === "destroy") continue; // always last, in `finally`
    else throw new Error(`unknown phase ${p}`);
  }
} catch (e) {
  failure = e;
  say(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  // Teardown whatever happened (the analytics phase alone deploys nothing, so it tears nothing down unless asked).
  if (order.includes("destroy") || order.some((p) => ["p1", "p4", "shrink", "recheck"].includes(p))) {
    try {
      await destroyPhase();
    } catch (e) {
      say(`TEARDOWN FAILED: ${(e as Error).stack ?? e}`);
      failure ??= e;
    }
  }
  // The lock covers the teardown too, so no other heavy process starts while the Worker and queues are deleted.
  release();
  flush();
}
if (failure) process.exit(1);
