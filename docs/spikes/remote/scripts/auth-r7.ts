// Re-measure R7 on today's `@freecorps/ember-auth` path, and find the single Auth DO's ceiling for JWT refresh and
// `sensitive` session checks (issue #217 slice (a); write-up in docs/spikes/remote/auth-r7.md, raw numbers in
// docs/spikes/remote/evidence/auth-r7.json).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r7.ts [phase...]
//     dry | run | analytics | destroy        (default: run, then destroy, then analytics)
//
// What it does, on the account `ember deploy` resolves (the CLI's `resolveToken`: CLOUDFLARE_API_TOKEN, else the
// wrangler OAuth login):
//   dry        writes the project and runs `ember deploy --dry-run` (codegen + bundle, no Cloudflare write).
//   run        `ember init --auth` project `bench-auth`, env `r7` (Worker `ember-bench-auth-r7`) deployed with the
//              CLI's own `deploy()`; the load generator `ember-bench-auth-loadgen` (workers/authgen.js); a smoke
//              check from the laptop; then, each step driven by DO agents inside Cloudflare and started on its own
//              minute (so Cloudflare's per-minute counters separate the steps):
//                R7       sign-up 200 at concurrency 20, then sign-in of the same 200 at concurrency 20;
//                baseline 50 sequential `GET /api/auth/ok` (Worker → Auth DO round trip, no work);
//                refresh  `GET /api/auth/token` (the client's JWT refresh) at c = 20, 50, 100, 20 s each;
//                sensitive a `sensitive: true` mutation over 200 user shards at c = 20, 50, 100, 20 s each.
//              A ramp stops at the first step whose p50 is more than twice the previous step's, or whose errors
//              exceed 1 %.
//   destroy    `ember destroy` + the load generator deleted, then the account's Workers, DO namespaces, D1, queues
//              and R2 are listed to check that no `ember-bench-*` resource remains. Always runs after `run`
//              (`finally`).
//   analytics  Cloudflare's own numbers per step (GraphQL): Worker CPU, Auth and Shard DO CPU and requests, rows
//              written. Works after teardown.
// Only `ember-bench-*` resources; no registry D1 (`registry: false`); metrics dataset `ember_bench_metrics`. Synthetic
// users only (`@example.com`). Secrets (Cloudflare token, admin and load-generator tokens, passwords, session tokens,
// JWTs) live in this process's memory only and are never printed. Output is redacted.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { init, SAMPLE_AUTH_CONFIG } from "../../../../packages/cli/src/init.ts";
import { deploy, workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";

const PROJECT = "bench-auth";
const ENV = "r7";
const WORKER = `ember-${PROJECT}-${ENV}`;
const LOADGEN = "ember-bench-auth-loadgen";
const DATASET = "ember_bench_metrics";
const REGISTRY = "ember-bench-auth-registry"; // never created (registry: false); destroy only looks it up
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, "auth-r7.json");
const LOG_FILE = join(EVIDENCE, "auth-r7-log.txt");

// The envelope (issue #217 slice (a) brief): R7 at its documented size; refresh and sensitive at ≤ 3 steps of 20 s,
// ≤ 100 concurrent; ≤ 1,000 users; ≤ ~1M rows written in total.
const R7_USERS = 200;
const R7_CONCURRENCY = 20;
const STEPS = [20, 50, 100];
const STEP_MS = 20_000;
const MAX_REQUESTS_PER_STEP = 40_000; // hard cap per step (all agents), so rows written stay well under 1M
const SENSITIVE_SHARDS = R7_USERS; // one user shard per user: `u:<i>`
const IP_POOL = 1000;
if (R7_USERS > 1000 || STEPS.length > 3 || Math.max(...STEPS) > 100 || STEP_MS > 20_000) throw new Error("outside the envelope");

const assertBench = (name: string) => {
  if (!/^ember-bench-[a-z0-9-]+$/.test(name)) throw new Error(`refusing a resource not named ember-bench-*: ${name}`);
};
assertBench(WORKER);
assertBench(LOADGEN);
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
const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
// Pick the FreeCorps account by name; refuse to guess when the token sees several accounts and none matches.
const candidates = ((accounts.result ?? []) as { id: string; name: string }[]).filter((a) => /freecorps/i.test(a.name));
const picked = candidates.length === 1 ? candidates[0] : accounts.result?.length === 1 ? accounts.result[0] : null;
if (!picked) throw new Error(`refusing to pick a Cloudflare account: ${accounts.result?.length ?? 0} visible, ${candidates.length} named FreeCorps`);
const account = picked.id as string;
const accountName = picked.name as string;
let cf = new CfClient({ accountId: account, token });
const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
const url = `https://${WORKER}.${subdomain}.workers.dev`;
const lgUrl = `https://${LOADGEN}.${subdomain}.workers.dev`;
const adminToken = randomBytes(24).toString("base64url");
const loadgenToken = randomBytes(24).toString("base64url");
process.env.EMBER_ADMIN_TOKEN = adminToken;
const refresh = () => {
  token = freshToken();
  cf = new CfClient({ accountId: account, token });
};

const redact = (s: string) => {
  let out = s.split(account).join("<ACCOUNT_ID>").split(ROOT).join("<project>").split(adminToken).join("<admin>").split(loadgenToken).join("<loadgen>");
  if (subdomain) out = out.split(subdomain).join("<subdomain>");
  return out
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
    .replace(/\/Users\/[^\s"']+/g, "<path>");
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
// Not committed: namespace ids and step windows, for the analytics phase (also after teardown).
type Window = { label: string; start: number; end: number; minute: string };
type State = { namespaces?: Record<string, string>; windows?: Window[]; session?: { start: number; end?: number } };
const state = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const save = (s: Partial<State>) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};

// ------------------------------------------------------------------ the project

// `ember init --auth`, plus a shard kind per user and one sensitive mutation in it.
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  // One shard per synthetic user for the sensitive-check runs; eastern North America, where the load agents run.
  shards: { u: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    messages: defineTable({
      channel: v.string(),
      author: v.string(),
      body: v.string(),
      edited: v.optional(v.boolean()),
    })
      .index("by_channel", ["channel"])
      .aggregate("per_channel", { by: ["channel"] }),
    profiles: defineTable({
      userId: v.string(),
      email: v.string(),
      name: v.string(),
      credits: v.number(),
    }).index("by_user", ["userId"]),
    hits: defineTable({ userId: v.string(), n: v.number() }),
  },
});
`;

const BENCH = `import { mutation } from "./_generated/server";

/**
 * \`sensitive: true\`: the Worker checks the caller's session in the Auth DO (by the JWT's sid) before the shard runs
 * it. The body is one small write in the caller's own shard.
 */
export const touch = mutation({
  sensitive: true,
  args: {},
  handler: (ctx) => {
    const { subject } = ctx.auth.require();
    const row = ctx.db.query("hits").first();
    if (row) ctx.db.patch(row._id, { n: row.n + 1 });
    else ctx.db.insert("hits", { userId: subject, n: 1 });
    return null;
  },
});
`;

// The sample config, plus one setting: Better Auth reads the client's IP from \`x-bench-ip\` (set by the load agents,
// one address per synthetic client) instead of \`x-forwarded-for\`, so its per-IP rate limit sees many clients, as in
// production, rather than the load generator's few egress addresses.
const AUTH_CONFIG = SAMPLE_AUTH_CONFIG.replace(
  "  plugins: [organization()],",
  `  plugins: [organization()],
  // Bench only (docs/spikes/remote/auth-r7.md): the load agents send each synthetic client's address in x-bench-ip.
  advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } },`,
);
if (AUTH_CONFIG === SAMPLE_AUTH_CONFIG) throw new Error("could not patch the sample auth config");

function writeProject() {
  if (!existsSync(join(ROOT, "ember.json"))) {
    mkdirSync(ROOT, { recursive: true });
    init({ dir: ROOT, project: PROJECT, auth: true });
    for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(ROOT, f), { force: true });
  }
  const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8"));
  cfg.account = account;
  cfg.metrics = { enabled: true, dataset: DATASET };
  cfg.environments = { [ENV]: {} };
  writeFileSync(join(ROOT, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(join(ROOT, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(ROOT, "ember/bench.ts"), BENCH);
  writeFileSync(join(ROOT, "ember/auth.config.ts"), AUTH_CONFIG);
}

async function doDeploy() {
  refresh();
  writeProject();
  const lines: string[] = [];
  const started = Date.now();
  const r = await deploy(loadProject(ROOT), {
    env: ENV,
    adminToken,
    registry: false,
    token,
    wait: { timeoutMs: 180_000 },
    message: "auth r7 re-measure",
    log: (l) => {
      lines.push(redact(l));
      say(`  deploy ${l}`);
    },
  });
  ev.deploy = { ms: Date.now() - started, at: new Date(started).toISOString(), versionId: r.versionId, log: lines };
  say(`deploy: ${Date.now() - started} ms, version ${r.versionId}`);
  const ns = await cf.call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const mine = ns.filter((n) => n.script === WORKER || n.script === LOADGEN);
  save({ namespaces: Object.fromEntries(mine.map((n) => [`${n.script === LOADGEN ? "loadgen:" : ""}${n.class ?? n.name}`, n.id])) });
  flush();
}

async function deployLoadgen() {
  const code = readFileSync(join(import.meta.dir, "../workers/authgen.js"), "utf8");
  const base = {
    main_module: "index.js",
    compatibility_date: "2026-10-01",
    compatibility_flags: [],
    bindings: [
      { type: "durable_object_namespace", name: "AGENT", class_name: "Agent" },
      { type: "secret_text", name: "LOADGEN_TOKEN", text: loadgenToken },
    ],
    exports: { Agent: { type: "durable-object", storage: "sqlite", state: "created" } },
    observability: { enabled: false },
  };
  await cf.call("PUT", `/workers/scripts/${LOADGEN}`, workerForm({ ...base, limits: { cpu_ms: 300_000 } } as any, code));
  await cf.call("POST", `/workers/scripts/${LOADGEN}/subdomain`, { enabled: true, previews_enabled: false });
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`${lgUrl}/run`, { method: "POST", headers: { authorization: `Bearer ${loadgenToken}` }, body: JSON.stringify({ target: url, tasks: [] }) }).catch(() => null);
    if (r?.status === 200) {
      say("load generator up");
      return;
    }
    await sleep(2000);
  }
  throw new Error("load generator not reachable");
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
      // No pid file: the holder died between mkdir and the write (or never wrote it); stale once a minute old.
      const orphan = !pid && existsSync(dir) && Date.now() - statSync(dir).mtimeMs > 60_000;
      if ((!alive && pid) || orphan) rmSync(dir, { recursive: true, force: true });
      else await sleep(30_000);
    }
  }
  writeFileSync(`${dir}/pid`, String(process.pid));
  const release = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", release);
  return release;
}

// ------------------------------------------------------------------ running steps on the load generator

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

async function runTasks(label: string, tasks: any[]) {
  const runId = randomBytes(4).toString("hex");
  const r = await fetch(`${lgUrl}/run`, {
    method: "POST",
    headers: { authorization: `Bearer ${loadgenToken}`, "content-type": "application/json" },
    body: JSON.stringify({ target: url, hint: "enam", tasks: tasks.map((x, i) => ({ ...x, agent: `${runId}-${i}` })) }),
  });
  if (r.status !== 200) throw new Error(`${label}: loadgen ${r.status} ${(await r.text()).slice(0, 300)}`);
  const body = (await r.json()) as { results: any[]; coordinator: string };
  const failed = body.results.filter((x) => x.failed);
  if (failed.length) say(`${label}: ${failed.length} agent(s) failed:`, failed.slice(0, 2).map((f) => String(f.failed).slice(0, 300)));
  return { results: body.results, coordinator: body.coordinator };
}

/** Start time of the next step: 5 s into the next minute, at least `leadMs` from now. */
function nextMinuteStart(leadMs = 8_000) {
  const t = Date.now() + leadMs;
  return Math.ceil((t - 5_000) / 60_000) * 60_000 + 5_000;
}

type Step = { label: string; concurrency: number; requests: number; ok: number; failed: number; errorRate: number; opsPerSec: number; p50: number | null; p95: number | null; p99: number | null; max: number | null; wallMs: number; errors: Record<string, number>; agentColos: string[]; coordinator: string; capped: number; startedAt: string; endedAt: string };

function summarize(label: string, concurrency: number, startAt: number, out: { results: any[]; coordinator: string }): Step {
  const rs = out.results;
  const lat = rs.flatMap((x) => x.lat ?? []);
  const ok = rs.reduce((a, x) => a + (x.ok ?? 0), 0);
  const failed = rs.reduce((a, x) => a + (x.failed && typeof x.failed === "number" ? x.failed : 0), 0) + rs.filter((x) => typeof x.failed === "string").length;
  const errors: Record<string, number> = {};
  for (const x of rs) for (const [k, n] of Object.entries((x.errors ?? {}) as Record<string, number>)) errors[k] = (errors[k] ?? 0) + n;
  for (const x of rs) if (typeof x.failed === "string") errors[`agent failed: ${x.failed.slice(0, 120)}`] = (errors[`agent failed: ${x.failed.slice(0, 120)}`] ?? 0) + 1;
  const ends = rs.map((x) => x.endedAt).filter((t): t is number => typeof t === "number");
  const end = ends.length ? Math.max(...ends) : startAt;
  const wallMs = Math.max(1, end - startAt);
  const requests = ok + failed;
  const s: Step = {
    label,
    concurrency,
    requests,
    ok,
    failed,
    errorRate: requests ? +(failed / requests).toFixed(4) : 0,
    opsPerSec: +(ok / (wallMs / 1000)).toFixed(1),
    p50: pct(lat, 50),
    p95: pct(lat, 95),
    p99: pct(lat, 99),
    max: lat.length ? Math.max(...lat) : null,
    wallMs,
    errors,
    agentColos: [...new Set(rs.map((x) => x.colo))].sort(),
    coordinator: out.coordinator,
    capped: rs.filter((x) => x.capped).length,
    startedAt: new Date(startAt).toISOString(),
    endedAt: new Date(end).toISOString(),
  };
  const windows = [...(state().windows ?? [])].filter((w) => w.label !== label);
  windows.push({ label, start: startAt, end, minute: new Date(startAt).toISOString().slice(0, 16) });
  save({ windows });
  say(`${label}: ${ok} ok / ${failed} failed, ${s.opsPerSec} ops/s, p50 ${s.p50} p95 ${s.p95} p99 ${s.p99} ms, wall ${wallMs} ms, colos ${s.agentColos.join(",")}${s.capped ? `, ${s.capped} agent(s) hit the request cap` : ""}`, Object.keys(errors).length ? errors : "");
  return s;
}

// Client addresses from 198.18.0.0/15 (RFC 2544, benchmarking): users in 198.18.x.x, the refresh pool in 198.19.x.x.
const ipOf = (n: number) => `198.18.${(n >> 8) & 255}.${n & 255}`;
const ipPool = Array.from({ length: IP_POOL }, (_, i) => `198.19.${(i >> 8) & 255}.${i & 255}`);

// ------------------------------------------------------------------ the run

type User = { email: string; password: string; name: string; ip: string };

async function smoke(run: string) {
  // From the laptop: one user end to end, then whether Better Auth's rate limit is on (4 quick sign-ins, one IP).
  const ip = "198.19.255.1";
  const u = { email: `bench-${run}-smoke@example.com`, password: randomBytes(18).toString("base64url"), name: "smoke" };
  const h = { "content-type": "application/json", origin: url, "x-bench-ip": ip };
  const up = await fetch(`${url}/api/auth/sign-up/email`, { method: "POST", headers: h, body: JSON.stringify(u) });
  await up.arrayBuffer();
  const statuses: number[] = [];
  let session: string | null = null;
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${url}/api/auth/sign-in/email`, { method: "POST", headers: h, body: JSON.stringify({ email: u.email, password: u.password }) });
    statuses.push(r.status);
    session ??= r.headers.get("set-auth-token");
    await r.arrayBuffer();
  }
  const tk = await fetch(`${url}/api/auth/token`, { headers: { authorization: `Bearer ${session}`, "x-bench-ip": ip } });
  const jwt = tk.status === 200 ? ((await tk.json()) as any).token : null;
  const m = await fetch(`${url}/api/mutation`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: JSON.stringify({ fn: "bench:touch", args: {}, shard: "u:smoke" }) });
  const mb = (await m.json()) as any;
  const out = { signUp: up.status, signIns: statuses, rateLimited: statuses.includes(429), token: tk.status, jwtParts: typeof jwt === "string" ? jwt.split(".").length : 0, sensitive: { status: m.status, ok: mb.ok, error: mb.error ?? null } };
  say("smoke:", out);
  if (up.status !== 200 || !session || !jwt || !mb.ok) throw new Error(`smoke failed: ${JSON.stringify(out)}`);
  // Connection and subrequest probe: one agent, 1,200 sequential GET /health (no auth work).
  const probe = await runTasks("probe", [{ kind: "health", n: 1200 }]);
  const p = probe.results[0];
  say("probe (1,200 sequential /health from one agent):", { ok: p.ok, failed: p.failed, errors: p.errors, wallMs: p.wallMs, colo: p.colo });
  ev.smoke = { ...out, probe: { ok: p.ok, failed: p.failed, errors: p.errors, wallMs: p.wallMs, colo: p.colo } };
  flush();
}

async function r7(users: User[]) {
  const parts = Array.from({ length: R7_CONCURRENCY }, (_, a) => users.filter((_, i) => i % R7_CONCURRENCY === a));
  let startAt = nextMinuteStart();
  say(`R7 sign-up: ${users.length} users at c=${R7_CONCURRENCY}, start ${new Date(startAt).toISOString()}`);
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const up = summarize("r7-sign-up", R7_CONCURRENCY, startAt, await runTasks("r7-sign-up", parts.map((p) => ({ kind: "signUp", users: p, startAt }))));
  startAt = nextMinuteStart();
  say(`R7 sign-in: start ${new Date(startAt).toISOString()}`);
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const inOut = await runTasks("r7-sign-in", parts.map((p) => ({ kind: "signIn", users: p, keepTokens: true, startAt })));
  const sessions = new Map<string, string>();
  for (const x of inOut.results) for (const t of x.tokens ?? []) if (t.token) sessions.set(t.email, t.token);
  for (const x of inOut.results) delete x.tokens;
  const signIn = summarize("r7-sign-in", R7_CONCURRENCY, startAt, inOut);
  ev.r7 = { signUp: up, signIn };
  flush();
  return users.map((u) => ({ token: sessions.get(u.email) ?? null, ip: u.ip }));
}

async function baseline() {
  const startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const b = summarize("baseline-ok", 1, startAt, await runTasks("baseline-ok", [{ kind: "ok", n: 50, ip: "198.19.255.2", startAt }]));
  ev.baseline = b;
  flush();
}

/** Stops at the first step whose p50 more than doubles the previous step's, or whose errors exceed 1 %. */
async function ramp(label: string, task: (c: number, a: number, startAt: number) => any, before?: (c: number, startAt: number) => Promise<void>) {
  const steps: Step[] = [];
  let stopped: string | null = null;
  for (const c of STEPS) {
    const startAt = nextMinuteStart();
    if (before) await before(c, startAt);
    say(`${label} c=${c}: start ${new Date(startAt).toISOString()}`);
    await sleep(Math.max(0, startAt - 6_000 - Date.now()));
    const s = summarize(`${label}-c${c}`, c, startAt, await runTasks(`${label}-c${c}`, Array.from({ length: c }, (_, a) => task(c, a, startAt))));
    steps.push(s);
    flush();
    const prev = steps.at(-2);
    if (s.errorRate > 0.01) stopped = `errors ${(s.errorRate * 100).toFixed(2)} % > 1 % at c=${c}`;
    else if (prev && prev.p50 && s.p50 && s.p50 > 2 * prev.p50) stopped = `p50 ${s.p50} ms > 2 × ${prev.p50} ms at c=${c}`;
    if (stopped) {
      say(`${label}: ramp stopped (${stopped})`);
      break;
    }
  }
  return { steps, stopped };
}

async function runPhase() {
  const run = randomBytes(3).toString("hex");
  save({ session: { start: Date.now() } });
  say(`estimated cost: ≤ ${MAX_REQUESTS_PER_STEP * STEPS.length * 2} timed requests (cap), ≤ ~0.6M DO rows written (≈ $0.60 at $1/M), Worker and DO requests in cents`);
  await deployLoadgen();
  await doDeploy();
  await smoke(run);

  const users: User[] = Array.from({ length: R7_USERS }, (_, i) => ({ email: `bench-${run}-${i}@example.com`, password: randomBytes(18).toString("base64url"), name: `bench ${i}`, ip: ipOf(i + 1) }));
  const sessions = await r7(users);
  const live = sessions.filter((s): s is { token: string; ip: string } => !!s.token);
  say(`sessions from the sign-ins: ${live.length} / ${users.length}`);
  if (live.length < users.length * 0.9) throw new Error("too few sessions for the refresh and sensitive runs");

  await baseline();

  // JWT refresh: every agent cycles through all sessions (from its own offset), each request from a pool address.
  const perAgent = (c: number) => Math.ceil(MAX_REQUESTS_PER_STEP / c);
  const refreshRamp = await ramp("refresh", (c, a, startAt) => ({ kind: "token", sessions: live, ips: ipPool, offset: Math.floor((a * live.length) / c), durationMs: STEP_MS, maxRequests: perAgent(c), startAt }));
  ev.refresh = refreshRamp;
  flush();

  // Sensitive: mint one JWT per session (not timed), then a first call per user shard (first contact, not timed).
  let creds: Array<{ jwt: string; shard: string }> = [];
  let mintedAt = 0;
  const mint = async () => {
    const parts = Array.from({ length: 20 }, (_, a) => live.map((s, i) => ({ s, i })).filter((x) => x.i % 20 === a));
    const out = await runTasks("mint", parts.map((p) => ({ kind: "mint", sessions: p.map((x) => x.s) })));
    const next: Array<{ jwt: string; shard: string }> = [];
    out.results.forEach((r, a) => (r.jwts ?? []).forEach((jwt: string | null, k: number) => jwt && next.push({ jwt, shard: `u:${parts[a]![k]!.i % SENSITIVE_SHARDS}` })));
    const errs = out.results.flatMap((r) => Object.entries(r.errors ?? {}));
    say(`minted ${next.length} JWTs`, errs.length ? errs : "");
    creds = next;
    mintedAt = Date.now();
  };
  {
    const startAt = nextMinuteStart();
    await sleep(Math.max(0, startAt - 6_000 - Date.now()));
    await mint();
    const parts = Array.from({ length: 20 }, (_, a) => creds.filter((_, i) => i % 20 === a));
    const w = summarize("sensitive-warm", 20, Date.now(), await runTasks("sensitive-warm", parts.map((p) => ({ kind: "sensitive", creds: p, fn: "bench:touch", durationMs: 60_000, maxRequests: p.length }))));
    ev.sensitiveWarm = w;
  }
  const sensitiveRamp = await ramp(
    "sensitive",
    (c, a, startAt) => ({ kind: "sensitive", creds, fn: "bench:touch", offset: Math.floor((a * creds.length) / c), durationMs: STEP_MS, maxRequests: perAgent(c), startAt }),
    async (_c, startAt) => {
      // JWTs live 5 minutes: re-mint (before the step's minute starts) when one would expire during the step.
      if (startAt + STEP_MS + 30_000 - mintedAt > 4.5 * 60_000) await mint();
    },
  );
  ev.sensitive = sensitiveRamp;
  save({ session: { ...state().session!, end: Date.now() } });
  flush();
}

// ------------------------------------------------------------------ Cloudflare's own numbers

async function gql(query: string, variables: Record<string, unknown>) {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...variables } }) });
  const j = (await r.json()) as any;
  if (j.errors?.length) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 300)}`);
  return j.data.viewer.accounts[0];
}

// Once a script is deleted, Cloudflare's Workers analytics report its invocations under `__unknown__` (scriptName and
// scriptTag). After teardown the target's numbers are read there: in the run's windows the only other deleted script
// with traffic is the load generator, whose Worker gets one `/run` request per step (its agents are DO invocations).
const SCRIPT_NAMES = [WORKER, "__unknown__"];

async function analyticsPhase() {
  refresh();
  const st = state();
  const ns = st.namespaces ?? {};
  const nsName = Object.fromEntries(Object.entries(ns).map(([k, v]) => [v, k]));
  const appNs = Object.entries(ns).filter(([k]) => !k.startsWith("loadgen:")).map(([, v]) => v);
  ev.analytics = { steps: {} };
  for (const w of st.windows ?? []) {
    try {
      const s = new Date(w.start).toISOString();
      const e = new Date(w.end + 1_000).toISOString();
      const wk = await gql(
        `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:100,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests errors subrequests} quantiles{cpuTimeP50 cpuTimeP99 wallTimeP50 wallTimeP99} dimensions{status}}}}}`,
        { s, e, w: SCRIPT_NAMES },
      );
      // Requests per second over the window: the steady rate, whatever an agent that started late adds to the wall.
      const sec = await gql(
        `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:200,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests} dimensions{datetime}}}}}`,
        { s, e, w: SCRIPT_NAMES },
      );
      const perSecond = (sec.workersInvocationsAdaptive as any[]).map((x) => ({ t: x.dimensions.datetime, n: x.sum.requests })).sort((x, y) => x.t.localeCompare(y.t));
      const inner = perSecond.slice(1, -1).map((x) => x.n).sort((x, y) => x - y);
      const doInv = await gql(
        `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:100,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_leq:$e}){sum{requests errors wallTime} quantiles{cpuTimeP50 cpuTimeP99 wallTimeP50 wallTimeP99} dimensions{namespaceId coloCode}}}}}`,
        { s, e, n: appNs },
      );
      ev.analytics.steps[w.label] = {
        window: { start: s, end: e },
        workerRequestsPerSecond: { median: inner.length ? inner[Math.floor(inner.length / 2)] : null, seconds: perSecond },
        worker: (wk.workersInvocationsAdaptive as any[]).map((x) => ({ status: x.dimensions.status, requests: x.sum.requests, errors: x.sum.errors, subrequests: x.sum.subrequests, cpuP50ms: x.quantiles.cpuTimeP50 / 1000, cpuP99ms: x.quantiles.cpuTimeP99 / 1000, wallP50ms: x.quantiles.wallTimeP50 / 1000 })),
        durableObjects: (doInv.durableObjectsInvocationsAdaptiveGroups as any[]).map((x) => ({ namespace: nsName[x.dimensions.namespaceId] ?? x.dimensions.namespaceId, colo: x.dimensions.coloCode, requests: x.sum.requests, errors: x.sum.errors, cpuP50ms: x.quantiles.cpuTimeP50 / 1000, cpuP99ms: x.quantiles.cpuTimeP99 / 1000, wallP50ms: x.quantiles.wallTimeP50 / 1000, wallP99ms: x.quantiles.wallTimeP99 / 1000 })),
      };
      say(`analytics ${w.label}:`, ev.analytics.steps[w.label]);
    } catch (err) {
      ev.analytics.steps[w.label] = { error: (err as Error).message };
      say(`analytics ${w.label} FAILED: ${(err as Error).message}`);
    }
    flush();
  }
  // Per minute and namespace (billed): CPU, rows, CPU-limit errors, over the whole session (± 5 min).
  try {
    const minute = (t: number) => new Date(t).toISOString().slice(0, 16) + ":00Z";
    const ws = st.windows ?? [];
    const a = await gql(
      `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{cpuTime activeTime rowsRead rowsWritten exceededCpuErrors subrequests} dimensions{namespaceId datetimeMinute}}}}}`,
      { s: minute((st.session?.start ?? Math.min(...ws.map((w) => w.start))) - 300_000), e: minute((st.session?.end ?? Math.max(...ws.map((w) => w.end))) + 300_000), n: Object.values(ns) },
    );
    const rows = (a.durableObjectsPeriodicGroups as any[]).map((g) => ({ minute: g.dimensions.datetimeMinute, namespace: nsName[g.dimensions.namespaceId] ?? g.dimensions.namespaceId, cpuMs: Math.round(g.sum.cpuTime / 1000), activeMs: Math.round(g.sum.activeTime / 1000), rowsWritten: g.sum.rowsWritten, rowsRead: g.sum.rowsRead, exceededCpuErrors: g.sum.exceededCpuErrors })).sort((x, y) => x.minute.localeCompare(y.minute) || x.namespace.localeCompare(y.namespace));
    ev.analytics.durableObjectsPerMinute = rows;
    ev.analytics.durableObjectsTotal = { rowsWritten: rows.reduce((x, r) => x + r.rowsWritten, 0), rowsRead: rows.reduce((x, r) => x + r.rowsRead, 0), exceededCpuErrors: rows.reduce((x, r) => x + r.exceededCpuErrors, 0) };
    say("analytics durable objects:", ev.analytics.durableObjectsTotal);
    const wk = await gql(
      `query($a:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:100,filter:{scriptName_in:${JSON.stringify([...SCRIPT_NAMES, LOADGEN])},datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{scriptName status}}}}}`,
      { s: new Date((st.session?.start ?? 0) - 60_000).toISOString(), e: new Date((st.session?.end ?? Date.now()) + 300_000).toISOString() },
    );
    ev.analytics.workersTotal = (wk.workersInvocationsAdaptive as any[]).map((x) => ({ script: x.dimensions.scriptName, status: x.dimensions.status, requests: x.sum.requests, errors: x.sum.errors }));
    say("analytics workers:", ev.analytics.workersTotal);
  } catch (err) {
    ev.analytics.durableObjectsTotal = { error: (err as Error).message };
    say(`analytics totals FAILED: ${(err as Error).message}`);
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
  const lines: string[] = [];
  let result: unknown = null;
  if (existsSync(join(ROOT, "ember.json"))) {
    try {
      result = await destroy(loadProject(ROOT), { env: ENV, yes: true, token, registryName: REGISTRY, log: (l) => (lines.push(redact(l)), say(`  destroy ${l}`)) });
    } catch (e) {
      say(`ember destroy failed (${(e as Error).message}); deleting by name`);
    }
  }
  for (const w of [WORKER, LOADGEN]) {
    assertBench(w);
    const r = await cf.request("DELETE", `/workers/scripts/${w}?force=true`);
    say(`DELETE ${w}: ${r.success ? "deleted" : `${(r.errors as any)?.[0]?.code ?? r.status} (already gone)`}`);
  }
  const gone: Record<string, string> = {};
  for (const w of [WORKER, LOADGEN]) {
    const g = await cf.request("GET", `/workers/scripts/${w}/settings`);
    gone[w] = g.success ? "STILL EXISTS" : `${(g.errors as any)?.[0]?.code ?? g.status} (gone)`;
  }
  const after = await inventory();
  ev.teardown = { log: lines, result, workerSettingsAfter: gone, inventoryBefore: before, inventoryAfter: after, at: new Date().toISOString() };
  const left = Object.values(after.emberBench).flat();
  say("inventory after destroy:", after);
  say(left.length ? `TEARDOWN INCOMPLETE: ${left.join(", ")}` : "teardown verified: no ember-bench-* Worker, queue, R2 bucket, D1 database or DO namespace remains");
  flush();
  if (!left.length) rmSync(ROOT, { recursive: true, force: true });
  return left;
}

// ------------------------------------------------------------------ main

const phases = process.argv.slice(2);
const order = phases.length ? phases : ["run", "destroy", "analytics"];
say(`auth r7 ${order.join(" ")} on account "${accountName}", Worker ${WORKER}, load generator ${LOADGEN}`);
if (order.includes("dry")) {
  writeProject();
  const r = await deploy(loadProject(ROOT), { env: ENV, dryRun: true, registry: false, token, log: (l) => say(`  dry ${l}`) });
  say("dry run ok", { versionId: r.versionId ?? null });
  process.exit(0);
}
const release = order.includes("run") ? await heavyLock() : () => {};
let failure: unknown = null;
try {
  if (order.includes("run")) await runPhase();
} catch (e) {
  failure = e;
  say(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  if (order.includes("run") || order.includes("destroy")) {
    try {
      const left = await destroyPhase();
      if (left.length) failure ??= new Error("teardown incomplete");
    } catch (e) {
      say(`TEARDOWN FAILED: ${(e as Error).stack ?? e}`);
      failure ??= e;
    }
  }
  // The lock covers the teardown too.
  release();
  flush();
}
if (order.includes("analytics")) {
  // GraphQL analytics lag the events by a minute or two.
  if (order.includes("run")) await sleep(120_000);
  await analyticsPhase();
}
if (failure) process.exit(1);
