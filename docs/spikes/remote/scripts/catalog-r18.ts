// R18 probe of the bucketed shard catalog (#218 slice 3b, docs/design/catalog.md §12 "against a real exhausted budget
// (DD3)" and §14 R18; write-up in docs/spikes/remote/catalog-r18.md, raw numbers in evidence/catalog-r18.json).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/catalog-r18.ts [phase...]
//     deploy | setup | rpc | concurrency | page | fanout | grow | fanout2 | resume | analytics | destroy
//     (default: all, in that order)
//
// On the account `ember deploy` resolves (CLOUDFLARE_API_TOKEN, else the wrangler OAuth login), one disposable Worker
// `ember-bench-r18-<sid>` (plus the CLI's actions queue and the Worker's DO namespaces), deployed with the CLI's own
// `deploy()` and torn down with its `destroy()` in a `finally`:
//   deploy    `ember deploy` of a tiny app (kinds `a` and `t`, the audit component fanning out over `a`, actions on a
//             queue), built with the catalog's test flag and the spike entry (workers/catalog-r18-entry.ts); then the
//             layout secret `EMBER_DIR_LAYOUT = buckets:32:…` and `limits.subrequests = 50` through the API.
//   setup     the root adopts the layout; synthetic catalog rows go straight into the 32 buckets (`dirImport`): 320
//             shards of `a` (every bucket occupied) and 2,400 of `t` (≥ 50 per bucket).
//   rpc       the subrequest limit: 60 external fetches in a row (the baseline), then 60 Durable Object RPCs in a row
//             (one stub, a fresh stub per call, the 32 buckets in turn), each followed by one more RPC and one fetch.
//   concurrency 96 RPCs at 1..32 in flight: whether they share the 6 simultaneous connections.
//   page      one 1,000-row page of `t` through the runtime's reader (1 occupancy + 32 buckets + 1 legacy call),
//             repeated in a quiet window, then a no-op window: Worker CPU from Cloudflare's GraphQL.
//   fanout    the audit cron's own run (`@audit/lib:archive { fanOut: true }` on global:main), followed through its
//             `fanout` row until it ends: §12's DD3 test against the platform's real 50-subrequest budget.
//   grow      `a` grown to 5,000 shards, so a page of 1,000 needs more Durable Object calls than an invocation may make.
//   fanout2   the cron's run again over 5,000 shards (the run the page size converges in).
//   resume    the interrupted run resumed (`fanBegin`) and followed for 30 min, until the page size settles.
//   analytics Cloudflare's numbers for the windows: Worker invocations (CPU, subrequests), DO rows written.
//   destroy   `ember destroy`, then the account's Workers, Queues, R2 buckets, D1 databases and DO namespaces listed
//             before and after, and the script's settings read back (10007).
// Synthetic data only (no user data), far under 1M rows written. The admin token is random per process and never
// printed; the account id, subdomain and token are redacted from the evidence.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { WORKER_BUILD_OPTIONS } from "../../../../packages/cli/src/worker-bundle.ts";
import { bucketOf } from "../../../../packages/server/src/index.ts";

const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-r18");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-r18-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, "catalog-r18.json");
const LOG_FILE = join(EVIDENCE, "catalog-r18-log.txt");
const SHIM = resolve(import.meta.dir, "../workers/catalog-r18-entry.ts");

type State = { sid?: string; incarnation?: string; adminToken?: string; namespaces?: Record<string, string>; windows?: Record<string, { start: number; end: number }> };
const state = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const save = (s: Partial<State>) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};
if (!state().sid) save({ sid: `r${randomBytes(3).toString("hex").slice(0, 5)}`, incarnation: `r18-${randomBytes(4).toString("hex")}`, adminToken: randomBytes(24).toString("base64url") });
const SID = state().sid!;
const INCARNATION = state().incarnation!;
const PROJECT = "bench-r18";
const ENV = SID;
const WORKER = `ember-${PROJECT}-${ENV}`;
const N = 32;
const LIMIT = 50;
const A_SHARDS = 320;
const T_SHARDS = 2400;
const A_GROWN = 5000;
const REGISTRY = "ember-bench-r18-registry"; // never created (registry: false); destroy only looks it up

const assertBench = (name: string) => {
  if (!/^ember-bench-[a-z0-9-]+$/.test(name)) throw new Error(`refusing a resource not named ember-bench-*: ${name}`);
};
assertBench(WORKER);
process.env.EMBER_REGISTRY_NAME = REGISTRY;

// ------------------------------------------------------------------ credentials, client, redaction

function freshToken(): string {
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
const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as { result: Array<{ id: string; name: string }> };
const account = accounts.result[0]!.id;
const accountName = accounts.result[0]!.name;
let cf = new CfClient({ accountId: account, token });
const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
const url = `https://${WORKER}.${subdomain}.workers.dev`;
// One admin token for the probe's lifetime (kept in the git-ignored state file: later phases run in other processes).
const adminToken = state().adminToken!;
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ev = Record<string, any>;
const ev: Ev = existsSync(EV_FILE) ? JSON.parse(readFileSync(EV_FILE, "utf8")) : {};
const flush = () => {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(EV_FILE, redact(JSON.stringify(ev, null, 2)) + "\n");
  writeFileSync(LOG_FILE, logLines.join("\n") + "\n");
};
const markWindow = (name: string, start: number, end: number) => save({ windows: { ...(state().windows ?? {}), [name]: { start, end } } });

// ------------------------------------------------------------------ the project

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

// \`a\`: the shards the audit cron fans out over; \`t\`: the catalog the CPU page reads. Placed in eastern North America.
export default defineSchema({
  shards: {
    a: defineShard({ key: v.string(), locationHint: "enam" }),
    t: defineShard({ key: v.string(), locationHint: "enam" }),
  },
  tables: { notes: defineTable({ n: v.number() }) },
});
`;
const PROBE = `import { internalQuery, v } from "@freecorps/ember-server";

export const ping = internalQuery({ args: {}, handler: () => "pong" });
`;
// archive: false (no R2): the fan-out does not depend on it (component.ts \`archive\`), only the per-shard batches do.
// The daily cron at 12 UTC, away from the run.
const APP = `import { defineApp } from "@freecorps/ember-server";
import { audit } from "../../../../audit/src/index.ts";

export default defineApp().use(audit, { config: { shardKinds: ["a"], archive: false, retainDays: 1, hour: 12 } });
`;

function writeProject() {
  if (!existsSync(join(ROOT, "ember.json"))) {
    mkdirSync(ROOT, { recursive: true });
    init({ dir: ROOT, project: PROJECT });
    for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(ROOT, f), { force: true });
  }
  const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8"));
  cfg.account = account;
  cfg.resources = { actions: true };
  cfg.metrics = { enabled: false };
  cfg.environments = { [ENV]: {} };
  writeFileSync(join(ROOT, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(join(ROOT, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(ROOT, "ember/probe.ts"), PROBE);
  writeFileSync(join(ROOT, "ember/ember.config.ts"), APP);
}

/** The spike's build: the catalog's test flag compiled in, and the runtime entry swapped for the probe's. */
function hookBuild() {
  (WORKER_BUILD_OPTIONS.define as Record<string, string>).__EMBER_DIR_TEST__ = "true";
  (WORKER_BUILD_OPTIONS.plugins as unknown as Array<{ name: string; setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }): void }>).push({
    name: "r18-entry",
    setup(b) {
      b.onResolve({ filter: /^@freecorps\/ember-runtime\/worker-entry$/ }, () => ({ path: SHIM }));
    },
  });
}

const admin = (path: string, init: RequestInit = {}) => fetch(`${url}${path}`, { ...init, headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json", ...(init.headers ?? {}) } });
async function probe<T = Ev>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T; ms: number }> {
  const t = Date.now();
  const r = await admin(path, init);
  const text = await r.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    body = { raw: text.slice(0, 500) } as T;
  }
  return { status: r.status, body, ms: Date.now() - t };
}
async function run<T = unknown>(fn: string, args: unknown, shard = "global:main"): Promise<T> {
  for (let i = 0; ; i++) {
    const r = await admin("/api/_ember/run", { method: "POST", body: JSON.stringify({ fn, args, shard }) });
    const b = (await r.json().catch(() => ({ ok: false, error: { message: `HTTP ${r.status}` } }))) as { ok: boolean; value?: T; result?: T; error?: unknown };
    if (b.ok) return (b.value ?? b.result) as T;
    if (i >= 3) throw new Error(`${fn}: ${r.status} ${JSON.stringify(b.error)}`);
    await sleep(1000 * 2 ** i);
  }
}

// ------------------------------------------------------------------ deploy

async function deployPhase() {
  refresh();
  writeProject();
  hookBuild();
  const lines: string[] = [];
  const started = Date.now();
  const r = await deploy(loadProject(ROOT), {
    env: ENV,
    adminToken,
    registry: false,
    token,
    wait: { timeoutMs: 180_000 },
    message: "catalog R18 probe",
    log: (l) => {
      lines.push(redact(l));
      say(`  deploy ${l}`);
    },
  });
  say(`deployed ${WORKER} version ${r.versionId} in ${Date.now() - started} ms`);
  // The layout secret (a new version, deployed at once) and the 50-subrequest limit (a script setting).
  const layout = `buckets:${N}:${INCARNATION}:60`;
  const sec = await cf.request("PUT", `/workers/scripts/${WORKER}/secrets`, { name: "EMBER_DIR_LAYOUT", text: layout, type: "secret_text" });
  say(`secret EMBER_DIR_LAYOUT: ${sec.status} ${sec.success}`, sec.errors);
  const fd = new FormData();
  // A settings PATCH must restate the Worker's Durable Object `exports` (100402 "Durable Object exports reconciliation
  // failed: provisioned_class_missing_from_config" without them; seen on the first run).
  const exportsMap = { Shard: { type: "durable-object", storage: "sqlite" }, System: { type: "durable-object", storage: "sqlite" } };
  fd.append("settings", new Blob([JSON.stringify({ limits: { subrequests: LIMIT }, exports: exportsMap })], { type: "application/json" }));
  const set = await cf.request("PATCH", `/workers/scripts/${WORKER}/settings`, fd);
  say(`settings limits.subrequests = ${LIMIT}: ${set.status} ${set.success}`, set.errors);
  const back = await cf.request<{ limits?: unknown; bindings?: Array<{ name: string; type: string }> }>("GET", `/workers/scripts/${WORKER}/settings`);
  const secrets = await cf.request<Array<{ name: string; type: string }>>("GET", `/workers/scripts/${WORKER}/secrets`);
  // The new version must be serving: the probe route reads the layout from the secret.
  let seen: unknown = null;
  for (let i = 0; i < 60; i++) {
    const p = await probe<{ layout?: unknown }>("/r18/layout").catch(() => null);
    if (p?.body?.layout) {
      seen = p.body.layout;
      break;
    }
    await sleep(2000);
  }
  if (!seen) throw new Error("the layout secret is not visible to the Worker after 2 min");
  ev.deploy = {
    worker: WORKER,
    startedAt: new Date(started).toISOString(),
    versionId: r.versionId,
    ms: Date.now() - started,
    log: lines,
    limits: back.result?.limits ?? null,
    secretsAfter: (secrets.result ?? []).map((s) => s.name).sort(),
    secretPut: { status: sec.status, success: sec.success },
    settingsPatch: { status: set.status, success: set.success, errors: set.errors },
    layoutSeen: seen,
  };
  say("limits read back:", ev.deploy.limits, "layout seen by the Worker:", seen);
  const ns = await cf.call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  save({ namespaces: Object.fromEntries(ns.filter((n) => n.script === WORKER).map((n) => [n.class ?? n.name, n.id])) });
  flush();
}

// ------------------------------------------------------------------ setup: the catalog

/** `count` synthetic names of `kind`, deterministic, by bucket. */
function names(kind: string, count: number): Map<number, string[]> {
  const by = new Map<number, string[]>();
  for (let i = 0; i < count; i++) {
    const shard = `${kind}:${kind}${String(i).padStart(5, "0")}`;
    const b = bucketOf(shard, N);
    by.set(b, [...(by.get(b) ?? []), shard]);
  }
  return by;
}

async function setupPhase(kinds: ReadonlyArray<readonly [string, number]> = [["a", A_SHARDS], ["t", T_SHARDS]], key = "setup") {
  const adopt = await probe("/r18/adopt", { method: "POST" });
  say("adopt:", adopt.status, adopt.body);
  const out: Ev = { adopt: adopt.body, kinds: {} };
  for (const [kind, count] of kinds) {
    const by = names(kind, count);
    const sizes = [...by.values()].map((x) => x.length);
    let inserted = 0;
    for (const [b, shards] of by) {
      const at = Date.now();
      const r = await probe<{ ok: boolean; answer?: { ok: boolean; inserted?: number } }>("/r18/import", { method: "POST", body: JSON.stringify({ b, rows: shards.map((shard) => ({ shard, registeredAt: at })) }) });
      if (!r.body.ok || !r.body.answer?.ok) throw new Error(`import ${kind} bucket ${b}: ${r.status} ${JSON.stringify(r.body)}`);
      inserted += r.body.answer.inserted ?? 0;
    }
    const occ = await probe<{ answer?: { buckets?: number[] } & Record<string, unknown> }>(`/r18/occupancy?kind=${kind}`);
    out.kinds[kind] = { shards: count, buckets: by.size, perBucket: { min: Math.min(...sizes), max: Math.max(...sizes) }, inserted, occupancy: occ.body.answer };
    say(`catalog ${kind}: ${count} shards in ${by.size} buckets (${Math.min(...sizes)}..${Math.max(...sizes)} per bucket), ${inserted} inserted; occupancy`, occ.body.answer);
  }
  ev[key] = out;
  flush();
}

// ------------------------------------------------------------------ rpc: what counts against the limit

async function rpcPhase() {
  const out: Ev = {};
  for (const [name, path] of [
    ["fetch", "/r18/fetch?n=60"],
    ["rpcSame", "/r18/rpc?n=60&mode=same"],
    ["rpcFresh", "/r18/rpc?n=60&mode=fresh"],
    ["rpcDistinct", "/r18/rpc?n=60&mode=distinct"],
    ["rpc45", "/r18/rpc?n=45&mode=distinct"],
    ["mixed45", "/r18/mixed?n=100&rpcs=45&mode=distinct"],
    ["rpc1100", "/r18/rpc?n=1100&mode=distinct&par=32"],
    ["rpc10100", "/r18/rpc?n=10100&mode=distinct&par=50"],
  ] as const) {
    const r = await probe(path);
    out[name] = { status: r.status, ...r.body };
    say(`${name}:`, r.status, r.body);
  }
  ev.rpc = out;
  flush();
}

/** 96 Durable Object RPCs at 1..32 in flight: whether they share the 6 simultaneous connections. */
async function concurrencyPhase() {
  const out: Ev[] = [];
  for (const par of [1, 2, 4, 6, 8, 12, 32]) {
    const r = await probe(`/r18/rpc?n=96&mode=distinct&par=${par}`);
    out.push({ par, succeeded: r.body.succeeded, ms: r.body.ms });
    say(`concurrency par=${par}:`, r.body.succeeded, `${r.body.ms} ms`);
  }
  ev.concurrency = out;
  flush();
}

// ------------------------------------------------------------------ page: CPU of one reader page

async function quietWindow(name: string, path: string, count: number) {
  // Start on a minute boundary so the GraphQL minutes hold one window each.
  await sleep(60_000 - (Date.now() % 60_000) + 1000);
  const start = Date.now();
  const samples: Ev[] = [];
  for (let i = 0; i < count; i++) {
    const r = await probe(path);
    samples.push({ status: r.status, ms: r.ms, ...(name === "page" ? { rows: r.body.rows, next: r.body.next, spent: r.body.spent, error: r.body.error ?? null } : {}) });
  }
  const end = Date.now();
  markWindow(name, start, end);
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString(), samples };
}

async function pagePhase() {
  for (let i = 0; i < 3; i++) say("warm-up page:", (await probe("/r18/page?kind=t&limit=1000")).body);
  const page = await quietWindow("page", "/r18/page?kind=t&limit=1000", 80);
  const noop = await quietWindow("noop", "/r18/noop", 80);
  const ok = page.samples.filter((s) => s.status === 200);
  ev.page = { page, noop, summary: { calls: page.samples.length, ok: ok.length, rows: [...new Set(ok.map((s) => s.rows))], spent: [...new Set(ok.map((s) => s.spent))], errors: page.samples.filter((s) => s.status !== 200).map((s) => s.error) } };
  say("page window:", ev.page.summary);
  flush();
}

// ------------------------------------------------------------------ fanout: §12's DD3 test

type FanState = { kind: string; cursor: string | null; page: number; good: number; bad: number; attempt: number; trying: boolean; running: boolean; lap: number; probedAt: number; watchdog: boolean } | null;

async function fanoutPhase(key = "fanout", kick: [string, unknown] = ["@audit/lib:archive", { fanOut: true }], maxMinutes = 100) {
  const start = Date.now();
  const kicked = await run(kick[0], kick[1]);
  say("cron run started:", kicked);
  const trace: Array<{ t: number; s: FanState }> = [];
  let last = "";
  let doneAt: number | null = null;
  const deadline = start + maxMinutes * 60_000;
  while (Date.now() < deadline) {
    const s = await run<FanState>("@audit/lib:fanState", {}).catch((e) => {
      say("fanState failed:", String(e));
      return undefined;
    });
    if (s !== undefined) {
      const key = JSON.stringify(s);
      if (key !== last) {
        trace.push({ t: Date.now() - start, s });
        say(`fanout +${((Date.now() - start) / 1000).toFixed(1)}s`, s);
        last = key;
        ev[key] = { start: new Date(start).toISOString(), trace };
        flush();
      }
      if (s && !s.running) {
        doneAt ??= Date.now();
        if (Date.now() - doneAt > 20_000) break;
      } else doneAt = null;
    }
    await sleep(1500);
  }
  const end = Date.now();
  markWindow(key, start, end);
  // The cron shard's jobs: every page run, its outcome and the platform's error (`last_error`).
  const jobs: Ev[] = [];
  let cursor = "";
  for (;;) {
    const r = await probe<{ ok: boolean; rows: Ev[]; done?: boolean; cursor?: string }>(`/api/_ember/data?shard=${encodeURIComponent("global:main")}&table=_jobs&limit=200${cursor ? `&cursor=${cursor}` : ""}`);
    if (!r.body.ok) break;
    jobs.push(...r.body.rows);
    if (r.body.done || !r.body.cursor) break;
    cursor = r.body.cursor;
  }
  const pageJobs = jobs.filter((j) => /archive$/.test(String(j.fn)) && Number(j.created_at) >= start - 5000).map((j) => ({ id: j.job_id, state: j.state, attempts: j.attempts, args: j.args ?? null, error: j.last_error ?? null, runAt: j.run_at, created: j.created_at, updated: j.updated_at }));
  ev[key] = { start: new Date(start).toISOString(), end: new Date(end).toISOString(), trace, jobs: pageJobs };
  say(`fan-out ended after ${((end - start) / 60_000).toFixed(1)} min; ${pageJobs.length} archive jobs on global:main`);
  flush();
}

// ------------------------------------------------------------------ Cloudflare's own numbers

async function gql(query: string, variables: Record<string, unknown>) {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...variables } }) });
  const j = (await r.json()) as { errors?: unknown[]; data: { viewer: { accounts: Ev[] } } };
  if (j.errors?.length) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 400)}`);
  return j.data.viewer.accounts[0]!;
}

async function analyticsPhase() {
  refresh();
  const w = state().windows ?? {};
  const out: Ev = {};
  const iso = (t: number) => new Date(t).toISOString();
  for (const name of ["page", "noop", "fanout", "fanout2", "fanout3"]) {
    const x = w[name];
    if (!x) continue;
    const a = await gql(
      `query($a:String!,$s:Time!,$e:Time!,$w:String!){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:100,filter:{scriptName:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests subrequests errors cpuTimeUs} quantiles{cpuTimeP25 cpuTimeP50 cpuTimeP75 cpuTimeP90 cpuTimeP99 cpuTimeP999} dimensions{status}}}}}`,
      { s: iso(x.start - 1000), e: iso(x.end + 1000), w: WORKER },
    );
    out[name] = a.workersInvocationsAdaptive;
    say(`invocations ${name}:`, a.workersInvocationsAdaptive);
  }
  const ns = state().namespaces ?? {};
  const all = Object.values(w);
  if (all.length && Object.keys(ns).length) {
    const minute = (t: number) => new Date(Math.floor(t / 60_000) * 60_000).toISOString();
    const first = (ev.deploy && Date.parse(ev.deploy.startedAt ?? "")) || Math.min(...all.map((x) => x.start)) - 30 * 60_000;
    const a = await gql(
      `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:2000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{rowsRead rowsWritten} dimensions{namespaceId datetimeMinute}}}}}`,
      { s: minute(first - 60_000), e: minute(Date.now()), n: Object.values(ns) },
    );
    const groups = a.durableObjectsPeriodicGroups as Array<{ sum: { rowsRead: number; rowsWritten: number }; dimensions: { namespaceId: string; datetimeMinute: string } }>;
    const total = groups.reduce((s, g) => ({ rowsWritten: s.rowsWritten + g.sum.rowsWritten, rowsRead: s.rowsRead + g.sum.rowsRead }), { rowsWritten: 0, rowsRead: 0 });
    const inWindow = (x: { start: number; end: number }) => groups.filter((g) => { const t = Date.parse(g.dimensions.datetimeMinute); return t >= Math.floor(x.start / 60_000) * 60_000 && t <= x.end; }).reduce((n, g) => n + g.sum.rowsWritten, 0);
    out.durableObjects = { total, minutes: groups.length, rowsWrittenByWindow: Object.fromEntries(Object.entries(w).map(([k, x]) => [k, inWindow(x)])) };
    say("DO totals:", total);
  }
  ev.analytics = { ...out, at: new Date().toISOString() };
  flush();
}

// ------------------------------------------------------------------ teardown, verified

async function inventory() {
  const scripts = (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id);
  const queues: string[] = [];
  for (let page = 1; ; page++) {
    const r = await cf.request<Array<{ queue_name: string }>>("GET", `/queues?per_page=500&page=${page}`);
    queues.push(...(r.result ?? []).map((q) => q.queue_name));
    if (page >= ((r as { resultInfo?: { total_pages?: number } }).resultInfo?.total_pages ?? 1)) break;
  }
  const r2 = ((await cf.request<{ buckets?: Array<{ name: string }> }>("GET", "/r2/buckets?per_page=1000")).result?.buckets ?? []).map((b) => b.name);
  const d1 = (await cf.call<Array<{ name: string }>>("GET", "/d1/database?per_page=100")).map((d) => d.name);
  const ns = await cf.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const bench = (n: string) => n.startsWith("ember-bench-");
  return {
    totals: { workers: scripts.length, queues: queues.length, r2Buckets: r2.length, d1: d1.length, doNamespaces: ns.length },
    emberBench: { workers: scripts.filter(bench), queues: queues.filter(bench), r2Buckets: r2.filter(bench), d1: d1.filter(bench), doNamespaces: ns.filter((n) => bench(n.script ?? "") || bench(n.name)).map((n) => `${n.script ?? ""}:${n.name}`) },
  };
}

async function destroyPhase() {
  refresh();
  const before = await inventory();
  say("inventory before destroy (ember-bench-*):", before.emberBench);
  const lines: string[] = [];
  let result: unknown = null;
  if (existsSync(join(ROOT, "ember.json"))) {
    result = await destroy(loadProject(ROOT), { env: ENV, yes: true, token, registryName: REGISTRY, log: (l) => (lines.push(redact(l)), say(`  destroy ${l}`)) });
  } else {
    say("no project on disk: deleting the Worker by name");
    await cf.request("DELETE", `/workers/scripts/${WORKER}?force=true`);
  }
  const gone = await cf.request("GET", `/workers/scripts/${WORKER}/settings`);
  const after = await inventory();
  const nsLeft = Object.values(state().namespaces ?? {});
  const nsAll = await cf.call<Array<{ id: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  ev.teardown = {
    log: lines,
    result,
    workerSettingsAfter: gone.success ? "STILL EXISTS" : `${(gone.errors as Array<{ code?: number }>)?.[0]?.code ?? gone.status} (gone)`,
    namespacesRecorded: nsLeft.length,
    namespacesStillListed: nsAll.filter((n) => nsLeft.includes(n.id)).length,
    inventoryBefore: before,
    inventoryAfter: after,
    at: new Date().toISOString(),
  };
  const left = Object.values(after.emberBench).flat();
  say("inventory after destroy:", after);
  say(left.length || ev.teardown.namespacesStillListed ? `TEARDOWN INCOMPLETE: ${left.join(", ")}` : "teardown verified: no ember-bench-* Worker, queue, R2 bucket, D1 database or DO namespace remains");
  flush();
  return left;
}

// ------------------------------------------------------------------ main

const phases = process.argv.slice(2);
const order = phases.length ? phases : ["deploy", "setup", "rpc", "concurrency", "page", "fanout", "grow", "fanout2", "resume", "analytics", "destroy"];
say(`catalog R18 ${order.join(" ")} on account "${accountName}", Worker ${WORKER}`);
let failure: unknown = null;
try {
  for (const p of order) {
    if (p === "deploy") await deployPhase();
    else if (p === "setup") await setupPhase();
    else if (p === "rpc") await rpcPhase();
    else if (p === "page") await pagePhase();
    else if (p === "fanout") await fanoutPhase();
    // `a` grown to 5,000 shards: a page of 1,000 then needs more Durable Object calls than one invocation may make.
    else if (p === "grow") await setupPhase([["a", A_GROWN]], "grow");
    else if (p === "fanout2") await fanoutPhase("fanout2");
    // The interrupted run resumed (`fanBegin`: the rest of the catalog, then once more from the start), followed for
    // 30 min: long enough for the page size to settle, then torn down (the rows written stay far under 1M).
    else if (p === "resume") await fanoutPhase("fanout3", ["@audit/lib:fanBegin", {}], 30);
    else if (p === "concurrency") await concurrencyPhase();
    else if (p === "analytics") await analyticsPhase();
    else if (p === "destroy") continue; // always last, in `finally`
    else throw new Error(`unknown phase ${p}`);
  }
} catch (e) {
  failure = e;
  say(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  if (order.includes("destroy")) {
    try {
      if (failure && !order.includes("analytics")) await analyticsPhase().catch(() => {});
      await destroyPhase();
    } catch (e) {
      say(`TEARDOWN FAILED: ${(e as Error).stack ?? e}`);
      failure ??= e;
    }
  }
  flush();
}
if (failure) process.exit(1);
