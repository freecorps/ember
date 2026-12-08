// B1 of the sharded-Auth note (docs/design/auth-sharding.md Appendix B, issue #217 slice (c), run under #283): the
// per-operation Auth DO times at N = 1, with slice (b) on and Better Auth's rate limiter on, at 10k, 50k and 1M users,
// and one DO's capacity C. Write-up in docs/spikes/remote/auth-b1.md, raw numbers in docs/spikes/remote/evidence/auth-b1*.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-b1.ts [phase...]
//     dry | run | resume [redeploy] | destroy | analytics        (default: run, then destroy)
//
//   dry        writes the project and bundles it (`ember deploy --dry-run`, no Cloudflare write).
//   run        deploys `ember-bench-auth-b1` (the CLI's `deploy()`, with `@freecorps/ember-auth/lazy` aliased to the
//              bench shim `docs/spikes/remote/auth-b1/shim.ts`) and the load generator `ember-bench-auth-b1-loadgen`
//              (workers/authgen-b1.js); then, for each point (10k, 50k, 1M users): seed up to the point through the
//              Auth DO's `importAuthTables`, check a sample of seeded users through the real endpoints, and run each
//              operation at a fixed rate in its own minutes, then a ramp of the full mix for C. Cloudflare's own counters
//              (rows written) are read after every phase, and the run stops before it would pass the hard stop.
//              A failure other than the hard stop leaves the deployment up: `resume` continues from the last point
//              not done (`redeploy` uploads both Workers again first). Needs `B1_SECRETS` (a file outside the repo).
//   destroy    `ember destroy` + the load generator deleted, then the account's resources listed (always after `run`).
//   analytics  re-reads Cloudflare's per-minute numbers for every step (also after teardown).
// Synthetic users only (`bench-<run>-<i>@example.com`, RFC 2544 client addresses). Secrets (Cloudflare token, admin and
// load-generator tokens, the bench password, the seed key, session tokens, JWTs) stay in this process's memory and the
// agents'; output is redacted.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { init, SAMPLE_AUTH_CONFIG, SAMPLE_USERS } from "../../../../packages/cli/src/init.ts";
import { deploy, workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { WORKER_BUILD_OPTIONS } from "../../../../packages/cli/src/worker-bundle.ts";
import { defaultHasher } from "../../../../packages/auth/src/password.ts";

const PROJECT = "bench-auth";
const ENV = "b1";
const WORKER = `ember-${PROJECT}-${ENV}`;
const LOADGEN = "ember-bench-auth-b1-loadgen";
const DATASET = "ember_bench_metrics";
const REGISTRY = "ember-bench-auth-b1-registry"; // never created (registry: false); destroy only looks it up
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-b1");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-b1-state.json");
const SHIM = join(import.meta.dir, "../auth-b1/shim.ts");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, "auth-b1.json");
const LOG_FILE = join(EVIDENCE, "auth-b1-log.txt");

// ------------------------------------------------------------------ the envelope (brief: #283, decision D-48)

/** Hard stop: rows written (Cloudflare's counters, every namespace of the run) or estimated cost. */
const HARD_ROWS = 13_000_000;
const HARD_USD = 15;
/** Projected rows of what is left after a phase must keep this margin under the hard stop. */
// 0.2M: lowered from 0.5M after the 50k point measured 12.00 rows per seeded user (exact, deterministic, confirmed at
// 1M): with the 1M point's writing steps slowed and a budget check after every step against what is left, 1M fits.
const MARGIN_ROWS = 200_000;
const POINTS = [10_000, 50_000, 1_000_000];
const SEED_BATCH = 2_000;
/** Minutes of each operation's step: 4 at 10k and 50k (3 whole minutes), 10 at 1M (9 whole minutes). */
const STEP_MIN = (users: number) => (users >= 1_000_000 ? 10 : 4);
/** Fixed rates (per second), the same at every point; agents and per-agent rates in `plan()`. */
const RATES = { gs: 60, r: 60, si: 15, su: 6, lk: 150, se: 150, okL: 100, ok: 100 };
/**
 * At 1M the steps that write run slower, for the budget: sign-in (9 rows each) and sign-up (22) at half rate for the
 * full 10 minutes, and the limited `/ok` (≈ 5.25 rows per `consume`) with its unlimited twin at 50/s for 4 minutes.
 */
const RATES_1M = { ...RATES, si: 8, su: 3, okL: 50, ok: 50 };
const ratesFor = (users: number) => (users >= 1_000_000 ? RATES_1M : RATES);
/** The mix of Q2 at the #217 target per unit u (u = 1 is f = 4, reconfirmations scaled too): ops per second. */
const MIX = { gs: 464, si: 46.4, su: 4.8, lk: 464, r: 116 };
const RAMP_U = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.0, 1.2];
const MINT = 20_000; // JWTs for the real-path `sensitive` step (random users)
const SE_SHARDS = 16;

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
let tokenAt = Date.now();
const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
const candidates = ((accounts.result ?? []) as { id: string; name: string }[]).filter((a) => /freecorps/i.test(a.name));
const picked = candidates.length === 1 ? candidates[0] : accounts.result?.length === 1 ? accounts.result[0] : null;
if (!picked) throw new Error(`refusing to pick a Cloudflare account: ${accounts.result?.length ?? 0} visible, ${candidates.length} named FreeCorps`);
const account = picked.id as string;
const accountName = picked.name as string;
let cf = new CfClient({ accountId: account, token });
const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
const url = `https://${WORKER}.${subdomain}.workers.dev`;
const lgUrl = `https://${LOADGEN}.${subdomain}.workers.dev`;
// Kept across a resume (`B1_SECRETS`: a file outside the repo, mode 600), so seeded users stay reachable.
const SECRETS = process.env.B1_SECRETS;
const secrets: Record<string, string> = SECRETS && existsSync(SECRETS) ? JSON.parse(readFileSync(SECRETS, "utf8")) : {};
for (const k of ["adminToken", "loadgenToken", "seedKey"]) secrets[k] ??= randomBytes(24).toString("base64url");
secrets.password ??= randomBytes(18).toString("base64url");
if (SECRETS) writeFileSync(SECRETS, JSON.stringify(secrets), { mode: 0o600 });
const { adminToken, loadgenToken, seedKey, password } = secrets as Record<string, string>;
process.env.EMBER_ADMIN_TOKEN = adminToken;
/** OAuth tokens expire within the hour: a fresh one every 20 minutes. */
const refresh = (force = false) => {
  if (!force && Date.now() - tokenAt < 20 * 60_000) return;
  token = freshToken();
  tokenAt = Date.now();
  cf = new CfClient({ accountId: account, token });
};

const redact = (s: string) => {
  let out = s;
  for (const secret of [account, ROOT, adminToken, loadgenToken, seedKey, password]) out = out.split(secret).join("<redacted>");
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
// Not committed: namespace ids, step windows and the run id, for the analytics phase (also after teardown).
type Window = { label: string; point: number; op: string; start: number; end: number; ramp?: number };
type State = { namespaces?: Record<string, string>; windows?: Window[]; session?: { start: number; end?: number }; run?: string; seeded?: number; profileSync?: boolean };
const state = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const save = (s: Partial<State>) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};

// ------------------------------------------------------------------ the project

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  // Shards for the sensitive-check step; eastern North America, where the load agents run.
  shards: { u: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    profiles: defineTable({
      userId: v.string(),
      email: v.string(),
      name: v.string(),
      credits: v.number(),
    }).index("by_user", ["userId"]),
  },
});
`;

const BENCH = `import { mutation } from "./_generated/server";

/**
 * \`sensitive: true\`: the Worker checks the caller's session in the Auth DO (\`lookupSession\` by the JWT's sid) before
 * the shard runs it. It writes nothing, so the step's rows are the Auth DO's alone.
 */
export const check = mutation({
  sensitive: true,
  args: {},
  handler: (ctx) => {
    ctx.auth.require();
    return null;
  },
});
`;

// The sample config, plus: the client address from \`x-bench-ip\` (one per synthetic client, as R7); a rate-limit rule
// that limits \`/ok\` only when the request says \`x-bench-limit: 1\` (Ember exempts \`/ok\` by default), so one endpoint
// with and without one limiter \`consume\` isolates its cost; and 30-minute JWTs, so one mint covers a step.
const AUTH_CONFIG = SAMPLE_AUTH_CONFIG.replace(
  "  plugins: [organization()],",
  `  plugins: [organization()],
  // Bench only (docs/spikes/remote/auth-b1.md).
  advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } },
  rateLimit: { customRules: { "/ok": (request) => (request.headers.get("x-bench-limit") === "1" ? { window: 10, max: 100 } : false) } },
  ember: { jwtTtl: "30m" },`,
);
if (AUTH_CONFIG === SAMPLE_AUTH_CONFIG) throw new Error("could not patch the sample auth config");

/**
 * `users.ts` with or without `sync` (profile sync). Seeding runs with it off: the Auth DO's boot then drops the user
 * journal triggers (`userJournalDropDDL`), so an import does not write and delete one journal row per user in the same
 * transaction (3 rows written each, no row left). The rows left behind are the same either way; the measured steps run
 * with it on (the triggers back, as every sign-up needs them).
 */
let profileSync = true;
function writeUsers() {
  const users = profileSync ? SAMPLE_USERS : SAMPLE_USERS.replace("export const sync = internalMutation(", "const syncOffWhileSeeding = internalMutation(");
  if (users === SAMPLE_USERS && !profileSync) throw new Error("could not patch the sample users module");
  writeFileSync(join(ROOT, "ember/users.ts"), users);
}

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
  writeUsers();
  // The bench shim in place of the package's lazy entry, for this process's bundles only.
  (WORKER_BUILD_OPTIONS as Record<string, unknown>).alias = { "@freecorps/ember-auth/lazy": SHIM };
}

/**
 * The heavy lock (`/tmp/ember-heavy.lock`, this pid in `pid`; stale only when that pid is dead), held around the bundle
 * and upload only: the remote load itself does not load the laptop.
 */
async function withHeavyLock<T>(fn: () => Promise<T>): Promise<T> {
  const dir = "/tmp/ember-heavy.lock";
  let warnedNoPid = false;
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(`${dir}/pid`, String(process.pid));
      break;
    } catch {
      const pid = Number(existsSync(`${dir}/pid`) ? readFileSync(`${dir}/pid`, "utf8").trim() : "");
      // No pid file is not proof of a stale lock: its holder may be between its mkdir and its pid write, or a tool that
      // writes none. Only a lock whose pid is dead is removed; one without a pid waits for its holder (or an operator).
      let alive = !pid;
      if (!pid && !warnedNoPid) {
        warnedNoPid = true;
        say(`the heavy lock ${dir} has no pid file: not removing a lock this process did not create; waiting`);
      }
      if (pid) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {}
      }
      if (!alive) rmSync(dir, { recursive: true, force: true });
      else await sleep(30_000);
    }
  }
  try {
    return await fn();
  } finally {
    if (existsSync(`${dir}/pid`) && readFileSync(`${dir}/pid`, "utf8").trim() === String(process.pid)) rmSync(dir, { recursive: true, force: true });
  }
}

async function doDeploy(sync = true) {
  profileSync = sync;
  // Persisted, so a resume knows which build is deployed (the in-memory flag starts at true in every process).
  save({ profileSync: sync });
  (ev.deploys ??= []).push({ at: new Date().toISOString(), profileSync: sync });
  refresh(true);
  writeProject();
  const lines: string[] = [];
  const started = Date.now();
  const r = await withHeavyLock(() => deploy(loadProject(ROOT), {
    env: ENV,
    adminToken,
    registry: false,
    token,
    wait: { timeoutMs: 180_000 },
    message: `auth b1${sync ? "" : " (profile sync off while seeding)"}`,
    log: (l) => {
      lines.push(redact(l));
      say(`  deploy ${l}`);
    },
  }));
  ev.deploy = { ms: Date.now() - started, at: new Date(started).toISOString(), versionId: r.versionId, log: lines };
  say(`deploy: ${Date.now() - started} ms, version ${r.versionId}`);
  await ready();
  await saveNamespaces();
  flush();
}

async function saveNamespaces() {
  const ns = await cf.call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const mine = ns.filter((n) => n.script === WORKER || n.script === LOADGEN);
  save({ namespaces: Object.fromEntries(mine.map((n) => [`${n.script === LOADGEN ? "loadgen:" : ""}${n.class ?? n.name}`, n.id])) });
}

async function deployLoadgen() {
  const code = readFileSync(join(import.meta.dir, "../workers/authgen-b1.js"), "utf8");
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
    const r = await fetch(`${lgUrl}/collect`, { method: "POST", headers: { authorization: `Bearer ${loadgenToken}` }, body: JSON.stringify({ step: "none", agents: [] }) }).catch(() => null);
    if (r?.status === 200) {
      say("load generator up");
      return;
    }
    await sleep(2000);
  }
  throw new Error("load generator not reachable");
}

// ------------------------------------------------------------------ derived credentials (same as the shim and agents)

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
/** 32 alphanumerics from HMAC-SHA256(seedKey, label), then label#1, …, bytes below 248 only (uniform over 62). */
const derive = (label: string) => {
  let s = "";
  for (let c = 0; s.length < 32; c++) {
    for (const x of createHmac("sha256", seedKey).update(c ? `${label}#${c}` : label).digest()) {
      if (x >= 248) continue;
      s += ALPHA[x % 62];
      if (s.length === 32) break;
    }
  }
  return s;
};

// ------------------------------------------------------------------ the load generator

async function lg(path: string, body: unknown) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(`${lgUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${loadgenToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      if (r.status !== 200) throw new Error(`loadgen ${path} ${r.status} ${(await r.text()).slice(0, 200)}`);
      return (await r.json()) as { results: any[]; coordinator?: string };
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(3000);
    }
  }
}

/** Start time of the next step: `sec` seconds into the next minute, at least `leadMs` from now. */
function nextMinuteStart(sec = 5, leadMs = 12_000) {
  const t = Date.now() + leadMs;
  return Math.ceil((t - sec * 1000) / 60_000) * 60_000 + sec * 1000;
}

type Hist = Record<string, number>;
const mergeHist = (hs: Hist[]) => {
  const out: Hist = {};
  for (const h of hs) for (const [k, n] of Object.entries(h ?? {})) out[k] = (out[k] ?? 0) + n;
  return out;
};
const bucketMs = (b: number) => (b < 1000 ? b + 0.5 : b < 1900 ? 1000 + (b - 1000) * 10 + 5 : 10_000);
function pctOf(h: Hist, p: number): number | null {
  const entries = Object.entries(h).map(([k, n]) => [Number(k), n] as const).sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((a, [, n]) => a + n, 0);
  if (!total) return null;
  const target = Math.ceil((p / 100) * total);
  let acc = 0;
  for (const [b, n] of entries) {
    acc += n;
    if (acc >= target) return bucketMs(b);
  }
  return null;
}

type OpTask = { kind: string; rate: number; [k: string]: unknown };
type StepOut = { label: string; op: string; offered: number; ok: number; failed: number; skipped: number; lagged: number; late: number; maxLagMs: number; grants: number; errorRate: number; skipRate: number; lagRate: number; opsPerSec: number; seeds: number[]; p50: number | null; p95: number | null; p99: number | null; errors: Record<string, number>; okByMinute: Record<string, number>; agentColos: string[]; startedAt: string; endedAt: string; agents: number; rate: number; failedAgents: number };

/**
 * Splits `rate` over agents of at most `perAgent`/s each. The shares may be fractional (46.4/s over 4 agents: 11.6/s
 * each): an agent sends request k at startAt + k * 1000 / rate, so its offered count is rate * duration exactly, and
 * the shares sum to `rate`. Rounding them would change the offered load.
 */
const split = (rate: number, perAgent: number) => {
  const n = Math.max(1, Math.ceil(rate / perAgent));
  return Array.from({ length: n }, () => rate / n);
};
/** Per process: sign-up emails stay unique across restarts, which reset the agent names. */
const PROCESS_NONCE = randomBytes(3).toString("hex");
/** A fresh 32-bit seed per task (never 0), so no two agents, in this process or another, draw the same users. */
const newSeed = () => randomBytes(4).readUInt32LE() || 1;
/** The end of the last step armed, plus the agents' drain: a failure waits for it before tearing down or exiting. */
let armedUntil = 0;
/** At most this share of a step's ticks sent late by the agent itself: past it, the step measured the agents. */
const MAX_LAG_RATE = 0.01;

const PER_AGENT: Record<string, number> = { getSession: 12, refresh: 12, lookup: 15, sensitive: 15, ok: 12, signIn: 4, signUp: 3 };
let agentSeq = 0;

/** Runs one step: every op's agents armed for `startAt`, then collected once they are done. */
async function runStep(label: string, point: number, ops: Record<string, OpTask>, startAt: number, durationMs: number, ramp?: number): Promise<Record<string, StepOut>> {
  const tasks: any[] = [];
  const byOp: Record<string, string[]> = {};
  let ipSlot = 0;
  for (const [op, t] of Object.entries(ops)) {
    if (!(t.rate > 0)) continue;
    const rates = split(t.rate, PER_AGENT[t.kind] ?? 10);
    for (const [j, r] of rates.entries()) {
      const agent = `a${agentSeq++ % 400}`;
      (byOp[op] ??= []).push(agent);
      // Sign-up emails are `bench-<run>-<prefix>-<k>`: one prefix per agent and process, or two agents of a step, or a
      // re-run after a restart (agent names start again at a0), would collide.
      const prefix = typeof t.prefix === "string" ? { prefix: `${t.prefix}-${PROCESS_NONCE}-${agent}` } : {};
      // Each agent gets its own share of the credentials, at most 1200 (≈ 1 MB, under a DO storage value's 2 MB): all of
      // them to every agent made one oversized request (413).
      const creds = Array.isArray(t.creds) && t.creds.length >= rates.length ? { creds: t.creds.filter((_, i) => i % rates.length === j).slice(0, 1200) } : {};
      tasks.push({ ...t, ...prefix, ...creds, rate: r, agent, step: label, startAt, durationMs, seed: newSeed(), ipBase: (ipSlot++ * 7919 + agentSeq * 4099) % 131072 });
    }
  }
  const armed = await lg("/start", { target: url, hint: "enam", tasks });
  const bad = armed.results.filter((x) => !x?.armed);
  armedUntil = Math.max(armedUntil, startAt + durationMs + 5_000);
  if (bad.length) throw new Error(`${label}: ${bad.length} agent(s) not armed: ${JSON.stringify(bad[0]).slice(0, 300)}`);
  const windows = [...(state().windows ?? [])].filter((w) => w.label !== label);
  windows.push({ label, point, op: Object.keys(ops).join("+"), start: startAt, end: startAt + durationMs, ...(ramp !== undefined ? { ramp } : {}) });
  save({ windows });
  await sleep(Math.max(0, startAt + durationMs + 4_000 - Date.now()));
  const out: Record<string, StepOut> = {};
  for (const [op, agents] of Object.entries(byOp)) {
    let rs: any[] = [];
    for (let i = 0; i < 90; i++) {
      rs = (await lg("/collect", { step: label, agents })).results;
      if (rs.every((x) => x !== null)) break;
      await sleep(5_000);
    }
    // A step is every agent's or nothing: a missing or failed agent would shrink `offered` and `ok` silently.
    const missing = rs.filter((x) => x === null).length;
    if (missing) throw new Error(`${label} ${op}: ${missing} of ${agents.length} agent(s) never reported`);
    const done = rs.filter((x) => !x.failedAgent);
    const failedAgents = rs.filter((x) => x.failedAgent);
    if (failedAgents.length) throw new Error(`${label} ${op}: ${failedAgents.length} agent(s) failed: ${String(failedAgents[0].failedAgent).slice(0, 300)}`);
    const ok = done.reduce((a, x) => a + x.ok, 0);
    const failed = done.reduce((a, x) => a + x.failed, 0);
    const offered = done.reduce((a, x) => a + x.offered, 0);
    const errors: Record<string, number> = {};
    for (const x of done) for (const [k, n] of Object.entries((x.errors ?? {}) as Record<string, number>)) errors[k] = (errors[k] ?? 0) + n;
    for (const x of failedAgents) errors[`agent: ${String(x?.failedAgent ?? "no result").slice(0, 160)}`] = (errors[`agent: ${String(x?.failedAgent ?? "no result").slice(0, 160)}`] ?? 0) + 1;
    const okByMinute: Record<string, number> = {};
    for (const x of done) for (const [m, n] of Object.entries((x.okByMinute ?? {}) as Record<string, number>)) okByMinute[m] = (okByMinute[m] ?? 0) + n;
    const hist = mergeHist(done.map((x) => x.hist));
    const end = Math.max(startAt + 1, ...done.map((x) => x.endedAt ?? 0));
    const skipped = done.reduce((a, x) => a + x.skipped, 0);
    const lagged = done.reduce((a, x) => a + (x.lagged ?? 0), 0);
    const s: StepOut = {
      label: `${label}:${op}`,
      op,
      rate: ops[op]!.rate,
      agents: agents.length,
      offered,
      ok,
      failed,
      skipped,
      lagged,
      late: done.reduce((a, x) => a + (x.late ?? 0), 0),
      maxLagMs: Math.max(0, ...done.map((x) => x.maxLagMs ?? 0)),
      grants: done.reduce((a, x) => a + (x.grants ?? 0), 0),
      // One definition everywhere: errors are failed requests; skipped ones (the target too slow for the agent's
      // in-flight cap) and late ones are unserved, so `ok / offered` (the ramp's `served`) counts them; `lagged` ticks
      // are the agent's own delay, kept apart so a step bound by its agents is not read as the target's saturation.
      errorRate: offered ? +(failed / offered).toFixed(4) : 0,
      skipRate: offered ? +(skipped / offered).toFixed(4) : 0,
      lagRate: offered ? +(lagged / offered).toFixed(4) : 0,
      // Over the agents' measured window, from the step's start to the last agent's end.
      opsPerSec: +(ok / (Math.max(1, end - startAt) / 1000)).toFixed(1),
      seeds: done.map((x) => x.seed),
      p50: pctOf(hist, 50),
      p95: pctOf(hist, 95),
      p99: pctOf(hist, 99),
      errors,
      okByMinute,
      agentColos: [...new Set(done.map((x) => x.colo))].sort(),
      startedAt: new Date(startAt).toISOString(),
      endedAt: new Date(end).toISOString(),
      failedAgents: 0,
    };
    out[op] = s;
    say(`${label} ${op}: ${ok} ok / ${failed} failed / ${s.skipped} skipped / ${s.late} late / ${s.lagged} lagged of ${offered} offered at ${ops[op]!.rate}/s, p50 ${s.p50} p95 ${s.p95} p99 ${s.p99} ms${s.grants ? `, ${s.grants} grants` : ""}, colos ${s.agentColos.join(",")}`, Object.keys(errors).length ? errors : "");
    if (s.lagRate > MAX_LAG_RATE) throw new Error(`${label} ${op}: ${lagged} of ${offered} ticks sent over 50 ms late by the agents themselves: the step measured the load generator, add agents (lower PER_AGENT)`);
  }
  return out;
}

async function mint(label: string, ids: number[]): Promise<string[]> {
  const t0 = Date.now();
  const parts = Array.from({ length: 50 }, (_, a) => ids.filter((_, i) => i % 50 === a));
  const out = await lg("/start", { target: url, hint: "enam", tasks: parts.map((p, a) => ({ kind: "mint", key: seedKey, ids: p, agent: `m${a}`, step: label })) });
  // `mint` runs inline in the agent: `/start` answers with every agent's JWTs (one entry per id, null on failure).
  // Anything else (an armed-only answer, a failed agent) means the JWTs are not in this answer.
  const badMint = out.results.findIndex((r, a) => r?.kind !== "mint" || !Array.isArray(r.jwts) || r.jwts.length !== parts[a]!.length);
  if (badMint >= 0) throw new Error(`${label}: agent m${badMint} answered without its JWTs: ${JSON.stringify(out.results[badMint]).slice(0, 300)}`);
  const jwts = out.results.flatMap((r) => (r.jwts ?? []).filter((j: unknown): j is string => typeof j === "string"));
  const errs = out.results.flatMap((r) => Object.entries(r.errors ?? {}));
  say(`${label}: minted ${jwts.length} / ${ids.length} JWTs`, errs.length ? errs.slice(0, 3) : "");
  const windows = [...(state().windows ?? [])].filter((w) => w.label !== label);
  windows.push({ label, point: -1, op: "mint", start: t0, end: Date.now() });
  save({ windows });
  return jwts;
}

// ------------------------------------------------------------------ seeding

async function bench(path: string, body?: unknown) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(`${url}/api/auth/_bench/${path}`, { method: body ? "POST" : "GET", headers: { "x-bench-token": adminToken, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const j = (await r.json()) as any;
      if (r.status !== 200) throw new Error(`${path} ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
      return j;
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(5000 * (attempt + 1));
    }
  }
}

let hash = "";
async function seedTo(run: string, target: number, rowsBefore: number) {
  const from = state().seeded ?? 0;
  if (from >= target) return null;
  const started = Date.now();
  const now = Date.now();
  let imported = 0;
  let skipped = 0;
  const batchMs: number[] = [];
  for (let i = from; i < target; i += SEED_BATCH) {
    const count = Math.min(SEED_BATCH, target - i);
    const r = await bench("seed", { run, key: seedKey, from: i, count, hash, now });
    if (!r.ok) throw new Error(`seed ${i}: ${r.error}`);
    imported += r.imported?.user ?? 0;
    skipped += r.skipped ?? 0;
    batchMs.push(r.ms);
    save({ seeded: i + count });
    if (((i - from) / SEED_BATCH) % 50 === 0) say(`seed: ${i + count} / ${target} (DO import ${r.ms} ms for ${count})`);
    // Every 200k users: the counters (late by minutes) must not be above what the rows per user predicts, and the rest
    // must still fit.
    if (((i - from) / SEED_BATCH) % 100 === 99) {
      const known = rowsBefore + (i + count - from) * rowsPerUser();
      await budget(`seeding at ${i + count}`, (target - i - count) * rowsPerUser() + trafficAhead(target), known);
      if (lastSpend!.rowsWritten > known * 1.05 + 50_000) throw new BudgetStop(`seeding writes more than ${rowsPerUser()} rows per user: ${lastSpend!.rowsWritten} counted against ${Math.round(known)} expected`);
    }
  }
  const out = { from, to: target, imported, skipped, wallMs: Date.now() - started, doImportMsP50: pctArr(batchMs, 50), doImportMsMax: Math.max(...batchMs), batches: batchMs.length };
  (ev.seeding ??= []).push({ ...out, profileSync, startedAt: new Date(started).toISOString(), endedAt: new Date().toISOString() });
  say(`seeded ${from} → ${target}:`, out);
  flush();
  return { from, started, ended: Date.now() };
}
const pctArr = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : null;
};

/** A sample of seeded users through the real endpoints: sign-in, `/get-session` and `/token` with their seeded session. */
async function verifySample(run: string, users: number, n = 6) {
  const rows: unknown[] = [];
  for (let k = 0; k < n; k++) {
    const i = k === 0 ? 0 : k === n - 1 ? users - 1 : Math.floor(Math.random() * users);
    const ip = `198.19.254.${k + 1}`;
    const tok = derive(`t:${i}`);
    const si = await fetch(`${url}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: url, "x-bench-ip": ip }, body: JSON.stringify({ email: `bench-${run}-${i}@example.com`, password }) });
    const newSession = si.headers.get("set-auth-token");
    await si.arrayBuffer();
    const gs = await fetch(`${url}/api/auth/get-session`, { headers: { authorization: `Bearer ${tok}` } });
    const gsBody = (await gs.json().catch(() => null)) as any;
    const tk = await fetch(`${url}/api/auth/token`, { headers: { authorization: `Bearer ${tok}` } });
    const tkBody = (await tk.json().catch(() => null)) as any;
    const row = {
      user: i,
      signIn: si.status,
      signInSession: !!newSession,
      getSession: gs.status,
      sameUser: gsBody?.user?.email === `bench-${run}-${i}@example.com` && gsBody?.session?.id === derive(`s:${i}`),
      getSessionGrant: gs.headers.get("x-bench-grant"),
      token: tk.status,
      jwtParts: typeof tkBody?.token === "string" ? tkBody.token.split(".").length : 0,
      tokenGrant: tk.headers.get("x-bench-grant"),
    };
    rows.push(row);
    if (row.signIn !== 200 || !row.signInSession || row.getSession !== 200 || !row.sameUser || row.token !== 200 || row.jwtParts !== 3 || row.tokenGrant !== "1") throw new Error(`seeded user check failed: ${JSON.stringify(row)}`);
  }
  (ev.seedChecks ??= []).push({ users, at: new Date().toISOString(), rows });
  say(`seeded sample ok at ${users} users:`, rows);
  flush();
}

// ------------------------------------------------------------------ Cloudflare's own numbers

async function gql(query: string, variables: Record<string, unknown>) {
  refresh();
  for (let attempt = 0; ; attempt++) {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...variables } }) });
    const j = (await r.json().catch(() => ({ errors: [{ message: `http ${r.status}` }] }))) as any;
    if (!j.errors?.length) return j.data.viewer.accounts[0];
    if (attempt >= 3) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 300)}`);
    // An OAuth token can expire before the 20-minute refresh (it is as old as the login's last refresh, not ours).
    if (j.errors.some((e: { code?: number }) => e.code === 10000)) refresh(true);
    await sleep(5000);
  }
}
const minute = (t: number) => new Date(t).toISOString().slice(0, 16) + ":00Z";

/** Per minute and namespace: CPU, active time, rows (Cloudflare's billed counters). */
async function periodic(fromMs: number, toMs: number, ns: string[]) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{cpuTime activeTime rowsRead rowsWritten exceededCpuErrors exceededMemoryErrors} dimensions{namespaceId datetimeMinute}}}}}`,
    { s: minute(fromMs), e: minute(toMs), n: ns },
  );
  return (a.durableObjectsPeriodicGroups as any[]).map((g) => ({ minute: g.dimensions.datetimeMinute as string, ns: g.dimensions.namespaceId as string, cpuMs: g.sum.cpuTime / 1000, activeMs: g.sum.activeTime / 1000, rowsWritten: g.sum.rowsWritten as number, rowsRead: g.sum.rowsRead as number, exceededCpu: g.sum.exceededCpuErrors as number }));
}

/**
 * The Auth DO's periodic events (one per ~60 s period while it is active, stamped at the period's start), at their own
 * timestamps. They are ingested with a lag of minutes, sometimes out of order: a read is final only once it stops
 * changing.
 */
async function periodicEvents(fromMs: number, toMs: number, ns: string[]) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetime_geq:$s,datetime_leq:$e,namespaceId_in:$n}){count sum{cpuTime activeTime rowsRead rowsWritten exceededCpuErrors} dimensions{namespaceId datetime}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), n: ns },
  );
  return (a.durableObjectsPeriodicGroups as any[])
    .map((g) => ({ t: g.dimensions.datetime as string, ns: g.dimensions.namespaceId as string, n: g.count as number, cpuMs: g.sum.cpuTime / 1000, activeMs: g.sum.activeTime / 1000, rowsWritten: g.sum.rowsWritten as number, rowsRead: g.sum.rowsRead as number, exceededCpu: g.sum.exceededCpuErrors as number }))
    .sort((x, y) => x.t.localeCompare(y.t));
}

/** Rows the Auth DO wrote in [from, to], read until two reads 60 s apart agree and the period covering `to` is in. */
async function settledRows(fromMs: number, toMs: number) {
  const auth = state().namespaces!.Auth!;
  let last = -1;
  for (let i = 0; i < 20; i++) {
    const evs = await periodicEvents(fromMs - 65_000, toMs + 5_000, [auth]);
    const sum = evs.reduce((a, e) => a + e.rowsWritten, 0);
    const covered = evs.some((e) => Date.parse(e.t) >= toMs - 65_000);
    if (covered && sum === last) return { rows: sum, events: evs.length };
    last = sum;
    await sleep(60_000);
  }
  throw new Error("the Auth DO's counters did not settle within 20 minutes");
}

/** Per minute and namespace: invocations, their summed wall time, CPU quantiles (sampled). */
async function invocations(fromMs: number, toMs: number, ns: string[]) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:10000,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_leq:$e}){sum{requests errors wallTime} quantiles{cpuTimeP50 cpuTimeP99 wallTimeP50 wallTimeP99} dimensions{namespaceId datetimeMinute coloCode}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), n: ns },
  );
  return (a.durableObjectsInvocationsAdaptiveGroups as any[]).map((x) => ({ minute: x.dimensions.datetimeMinute as string, ns: x.dimensions.namespaceId as string, colo: x.dimensions.coloCode as string, requests: x.sum.requests as number, errors: x.sum.errors as number, wallMs: x.sum.wallTime / 1000, cpuP50ms: x.quantiles.cpuTimeP50 / 1000, cpuP99ms: x.quantiles.cpuTimeP99 / 1000, wallP50ms: x.quantiles.wallTimeP50 / 1000, wallP99ms: x.quantiles.wallTimeP99 / 1000 }));
}

async function workerRequests(fromMs: number, toMs: number) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:1000,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{scriptName status}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), w: [WORKER, LOADGEN, "__unknown__"] },
  );
  return (a.workersInvocationsAdaptive as any[]).map((x) => ({ script: x.dimensions.scriptName, status: x.dimensions.status, requests: x.sum.requests, errors: x.sum.errors }));
}

/** Rows written and the estimated bill so far, from Cloudflare's counters over the whole session. */
async function spend() {
  const st = state();
  const ns = Object.values(st.namespaces ?? {});
  const from = (st.session?.start ?? Date.now()) - 120_000;
  const to = Date.now();
  const rows = await periodic(from, to, ns);
  const inv = await invocations(from, to, ns);
  const wk = await workerRequests(from, to);
  const rowsWritten = rows.reduce((a, r) => a + r.rowsWritten, 0);
  const rowsRead = rows.reduce((a, r) => a + r.rowsRead, 0);
  const activeS = rows.reduce((a, r) => a + r.activeMs, 0) / 1000;
  const doRequests = inv.reduce((a, r) => a + r.requests, 0);
  const workerReqs = wk.reduce((a: number, r: any) => a + r.requests, 0);
  // List prices (PLAN §18): rows written $1/M, DO requests $0.15/M, duration $12.50/M GB-s at 128 MB, Worker requests
  // $0.30/M, rows read $0.001/M, all as if no monthly allowance were left; storage (≈ 1 GB for hours) is under a cent.
  const usd = rowsWritten / 1e6 + doRequests * 0.15e-6 + activeS * 0.125 * 12.5e-6 + workerReqs * 0.3e-6 + rowsRead * 0.001e-6;
  return { rowsWritten, rowsRead, doRequests, workerRequests: workerReqs, activeS: Math.round(activeS), usd: +usd.toFixed(2) };
}

let lastSpend: Awaited<ReturnType<typeof spend>> | null = null;
/** Rows per seeded user: 15.0 with the journal triggers on (10k point); measured again with them off. */
let measuredRowsPerUser: number | null = null;
// A resume reads the last measured value back from the evidence.
const rowsPerUser = (): number => measuredRowsPerUser ?? ev.rowsPerSeededUser?.at(-1)?.perUser ?? 15;
/** The rest of the run's traffic after the seeding, at most (sign-ins, sign-ups, the limited /ok, the ramps). */
const TRAFFIC_AHEAD = 300_000;
/** At 1M, a bound on each step's rows (≈ 10 % over the 10k and 50k points' rows per operation at the 1M rates). */
const ROWS_1M: Record<string, number> = { gs: 0, r: 0, si: 47_000, su: 44_000, lk: 0, se: 0, okL: 69_000, ok: 0, ramp: 30_000 };
const STEPS_1M = ["gs", "r", "si", "su", "lk", "se", "okL", "ok", "ramp"];
/** Rows still ahead at 1M after `done` (every step when undefined). */
const rowsAhead1M = (done?: string) => STEPS_1M.slice(done ? STEPS_1M.indexOf(done) + 1 : 0).reduce((a, k) => a + ROWS_1M[k]!, 0);
const trafficAhead = (users: number) => (users >= 1_000_000 ? rowsAhead1M() : TRAFFIC_AHEAD);
class BudgetStop extends Error {}
/** Reads the counters; stops the run when the rest (`ahead` rows) would cross the hard stop. */
async function budget(at: string, ahead = 0, known = 0) {
  const s = await spend();
  lastSpend = s;
  // The counters lag by minutes: `known` is what the run knows it has written (seeded users × rows each) when larger.
  const rows = Math.max(s.rowsWritten, Math.round(known));
  const usd = s.usd + Math.max(0, rows - s.rowsWritten) / 1e6;
  (ev.budget ??= []).push({ at, when: new Date().toISOString(), ...s, knownRows: Math.round(known), aheadRows: Math.round(ahead) });
  say(`budget at ${at}: ${s.rowsWritten} rows written (counters), ${rows} counted, ≈ $${usd.toFixed(2)}; ahead ≈ ${Math.round(ahead)} rows`);
  flush();
  if (rows + ahead > HARD_ROWS - MARGIN_ROWS || usd + ahead / 1e6 > HARD_USD - 0.5) throw new BudgetStop(`budget at ${at}: ${rows} rows + ${Math.round(ahead)} ahead > ${HARD_ROWS - MARGIN_ROWS} (hard stop ${HARD_ROWS} less a ${MARGIN_ROWS} margin), ≈ $${usd.toFixed(2)}`);
}

// ------------------------------------------------------------------ one point

const pointName = (users: number) => `p${users >= 1e6 ? `${users / 1e6}m` : `${users / 1e3}k`}`;

function opTasks(run: string, users: number, creds: Array<{ jwt: string; shard: string }>) {
  const RATES = ratesFor(users);
  return {
    gs: { kind: "getSession", rate: RATES.gs, key: seedKey, users },
    r: { kind: "refresh", rate: RATES.r, key: seedKey, users },
    si: { kind: "signIn", rate: RATES.si, run, users, password },
    su: { kind: "signUp", rate: RATES.su, run, password, prefix: `su${users}` },
    lk: { kind: "lookup", rate: RATES.lk, key: seedKey, users, admin: adminToken },
    se: { kind: "sensitive", rate: RATES.se, creds, fn: "bench:check" },
    okL: { kind: "ok", rate: RATES.okL, limited: true },
    ok: { kind: "ok", rate: RATES.ok, limited: false },
  } as const;
}

/** At 1M, a budget check after every step, with the bound of the steps still ahead (a ramp step: the ramp's whole bound). */
async function stepBudget(users: number, label: string, step: string) {
  if (users >= 1_000_000) await budget(`after ${label}`, rowsAhead1M(step) + (step === "ramp" ? ROWS_1M.ramp! : 0));
}

async function measurePoint(run: string, users: number) {
  const D = STEP_MIN(users) * 60_000 - 10_000; // from :05 to :55 of the last minute: whole minutes inside, then a gap
  const P = pointName(users);
  // A resumed point keeps the steps it already measured (and its idle minute), and runs the rest.
  const prev = ev.points?.[P];
  // A resumed point keeps its ramp rows too, and a finished ramp (rampStopped) is not run again.
  const pt: Ev = (ev.points ??= {})[P] = { users, steps: { ...(prev?.steps ?? {}) }, ramp: [...(prev?.ramp ?? [])], ...(prev?.rampStopped ? { rampStopped: prev.rampStopped } : {}) };
  if (prev?.steps && Object.keys(prev.steps).length) say(`${P}: resuming after ${Object.keys(prev.steps).join(", ")}`);
  // An idle minute: the DO's own background (alarms, prunes) with no load.
  // (Skipped on a resume only when its minute has passed: a window saved just before a restart may still be ahead.)
  if (!(state().windows ?? []).some((w) => w.label === `${P}-idle` && w.end <= Date.now())) {
    const startAt = nextMinuteStart(0);
    const windows = [...(state().windows ?? [])].filter((w) => w.label !== `${P}-idle`);
    windows.push({ label: `${P}-idle`, point: users, op: "idle", start: startAt, end: startAt + 60_000 });
    save({ windows });
    await sleep(Math.max(0, startAt + 60_000 - Date.now()));
  }
  const tasks0 = opTasks(run, users, []);
  for (const op of ["gs", "r", "si", "su", "lk"] as const) {
    if (pt.steps[op]) continue;
    const out = await runStep(`${P}-${op}`, users, { [op]: tasks0[op] }, nextMinuteStart(), D);
    pt.steps[op] = out[op];
    flush();
    await stepBudget(users, `${P}-${op}`, op);
  }
  // The real-path sensitive check: JWTs of MINT random users (one DO-path refresh each, in a minute of their own).
  if (!pt.steps.se) {
    const ids = Array.from({ length: MINT }, () => Math.floor(Math.random() * users));
    const mintAt = nextMinuteStart(0, 5_000);
    await sleep(Math.max(0, mintAt - Date.now()));
    const jwts = await mint(`${P}-mint`, ids);
    if (jwts.length < MINT * 0.95) throw new Error(`mint: ${jwts.length} / ${MINT}`);
    const creds = jwts.map((jwt, i) => ({ jwt, shard: `u:${i % SE_SHARDS}` }));
    const out = await runStep(`${P}-se`, users, { se: opTasks(run, users, creds).se }, nextMinuteStart(), D);
    pt.steps.se = out.se;
    flush();
    await stepBudget(users, `${P}-se`, "se");
  }
  for (const op of ["okL", "ok"] as const) {
    if (pt.steps[op]) continue;
    const out = await runStep(`${P}-${op}`, users, { [op]: tasks0[op] }, nextMinuteStart(), users >= 1e6 ? 4 * 60_000 - 10_000 : D);
    pt.steps[op] = out[op];
    flush();
    await stepBudget(users, `${P}-${op}`, op);
  }
  // C: the full mix at Q2's proportions, one minute per step, until the DO stops keeping up: served < 95 % or errors
  // over 1 %. Latency is a guard only (5 × the first step's p50): the first pass stopped at 2 ×, which the colo mix
  // alone can reach (p50 33.5 → 65.5 ms at 0.34 CPU-s/s), a latency knee rather than the DO's capacity.
  let baseP50: number | null = pt.ramp[0]?.gsP50 ?? null;
  for (const u of pt.rampStopped ? [] : RAMP_U) {
    if (pt.ramp.some((r: { u: number }) => r.u === u)) continue;
    const ops = {
      gs: { ...tasks0.gs, rate: +(MIX.gs * u).toFixed(1) },
      si: { ...tasks0.si, rate: +(MIX.si * u).toFixed(1) },
      su: { ...tasks0.su, rate: +(MIX.su * u).toFixed(1), prefix: `rsu${users}u${u}` },
      lk: { ...tasks0.lk, rate: +(MIX.lk * u).toFixed(1) },
      r: { ...tasks0.r, rate: +(MIX.r * u).toFixed(1) },
    };
    const out = await runStep(`${P}-C${u}`, users, ops, nextMinuteStart(2), 56_000, u);
    const all = Object.values(out);
    const offered = all.reduce((a, s) => a + s.offered, 0);
    const ok = all.reduce((a, s) => a + s.ok, 0);
    const failed = all.reduce((a, s) => a + s.failed, 0);
    const skipped = all.reduce((a, s) => a + s.skipped, 0);
    const p50 = out.gs?.p50 ?? null;
    baseP50 ??= p50;
    // The step's definitions (runStep): `served` = ok / offered, so skipped and late requests count as unserved;
    // `errorRate` = failed / offered. (A step bound by its own agents has already thrown in runStep.)
    const row = { u, offeredPerSec: +(offered / 56).toFixed(1), okPerSec: +(ok / 56).toFixed(1), served: offered ? +(ok / offered).toFixed(3) : 0, errorRate: offered ? +(failed / offered).toFixed(4) : 0, skipRate: offered ? +(skipped / offered).toFixed(4) : 0, gsP50: p50, ops: out };
    // The stop is decided and saved with the row, before the budget check: a hard stop there must not leave a saturating
    // row without `rampStopped`, or a resume would skip that row's u and step past the saturation point.
    const stop = row.errorRate > 0.01 ? "errors > 1 %" : row.served < 0.95 ? "served < 95 % of the offered load" : baseP50 && p50 && p50 > 5 * baseP50 ? "gs p50 > 5 × the first step's" : null;
    pt.ramp.push(row);
    if (stop) pt.rampStopped = `u=${u}: ${stop}`;
    say(`${P} ramp u=${u}: offered ${row.offeredPerSec}/s, ok ${row.okPerSec}/s (${(row.served * 100).toFixed(1)} %), gs p50 ${p50} ms`);
    flush();
    await stepBudget(users, `${P}-C${u}`, "ramp");
    if (stop) {
      say(`${P} ramp stopped at u=${u} (${stop})`);
      break;
    }
  }
  flush();
}

// ------------------------------------------------------------------ the run

/** A fresh workers.dev route answers 404 for a few seconds after the upload (the first try did): wait for 5 × 200. */
async function ready() {
  for (let good = 0, i = 0; good < 5; i++) {
    if (i > 120) throw new Error("the target never answered /api/auth/ok");
    const r = await fetch(`${url}/api/auth/ok`).catch(() => null);
    await r?.arrayBuffer();
    good = r?.status === 200 ? good + 1 : 0;
    await sleep(1000);
  }
  // The new version reaches the Auth DO with its next request; give a gradual rollout time to finish.
  await sleep(15_000);
}

async function smoke(run: string) {
  const ip = "198.19.255.1";
  const u = { email: `bench-${run}-smoke@example.com`, password, name: "smoke" };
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
  const tk = await fetch(`${url}/api/auth/token`, { headers: { authorization: `Bearer ${session}` } });
  const grant = tk.headers.get("x-bench-grant");
  const jwt = tk.status === 200 ? ((await tk.json()) as any).token : null;
  const m = await fetch(`${url}/api/mutation`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: JSON.stringify({ fn: "bench:check", args: {}, shard: "u:smoke" }) });
  const mb = (await m.json()) as any;
  const okLimited: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${url}/api/auth/ok`, { headers: { "x-bench-ip": "198.19.255.3", "x-bench-limit": "1" } });
    okLimited.push(r.status);
    await r.arrayBuffer();
  }
  const status = await bench("status");
  const out = { signUp: up.status, signIns: statuses, rateLimited: statuses.includes(429), token: tk.status, grant, jwtParts: typeof jwt === "string" ? jwt.split(".").length : 0, sensitive: { status: m.status, ok: mb.ok, error: mb.error ?? null }, okLimited, authStatus: status };
  say("smoke:", out);
  ev.smoke = out;
  flush();
  if (up.status !== 200 || !session || !jwt || !mb.ok || grant !== "1") throw new Error(`smoke failed: ${JSON.stringify(out)}`);
  if (!out.rateLimited) throw new Error("smoke: the 4th sign-in from one address was not 429: the rate limiter is not on");
  // First contact of the sensitive step's shards (not timed): their schema and registration rows.
  const creds = Array.from({ length: SE_SHARDS }, (_, i) => ({ jwt, shard: `u:${i}` }));
  const warmAt = nextMinuteStart(0, 5_000);
  const w = await runStep("warm-shards", 0, { se: { kind: "sensitive", rate: 4, creds, fn: "bench:check" } }, warmAt, 8_000);
  ev.warmShards = w.se;
  flush();
}

async function runPhase(resume: boolean, redeploy: boolean) {
  const run = resume ? state().run! : randomBytes(3).toString("hex");
  hash = await defaultHasher.hash(password);
  if (!resume) {
    save({ run, session: { start: Date.now() }, seeded: 0, windows: [] });
    ev.run = { startedAt: new Date().toISOString(), points: POINTS, rates: RATES, mix: MIX, rampU: RAMP_U, hardStop: { rows: HARD_ROWS, usd: HARD_USD } };
    say(`run ${run}: points ${POINTS.join(", ")}; estimate ≈ 9.5M rows seeded + ≈ 0.6M of traffic, ≈ $11; hard stop ${HARD_ROWS} rows or $${HARD_USD}`);
    await deployLoadgen();
    await doDeploy();
    await saveNamespaces();
    await smoke(run);
  } else {
    profileSync = state().profileSync ?? true;
    say(`resume run ${run} at ${state().seeded} seeded users${redeploy ? ", redeploying both Workers" : ""}`);
    (ev.resumes ??= []).push({ at: new Date().toISOString(), seeded: state().seeded, redeploy });
    if (redeploy) {
      await deployLoadgen();
      await doDeploy();
    }
  }
  await budget(resume ? "at resume" : "after smoke");
  for (const users of POINTS) {
    if (ev.points?.[pointName(users)]?.done) continue;
    const before = state().seeded ?? 0;
    // This point's seeding, at the last measured rows per user, and the rest of the traffic must fit: the run stops
    // before a point it cannot finish (the 1M point's check uses the rate measured on the 50k point's seeding).
    await budget(`before seeding to ${users}`, (users - before) * rowsPerUser() + trafficAhead(users));
    if (before < users) {
      if (before > 0) await doDeploy(false);
      const seeded = await seedTo(run, users, lastSpend!.rowsWritten);
      if (seeded) {
        const r = await settledRows(seeded.started, seeded.ended);
        measuredRowsPerUser = +(r.rows / (users - seeded.from)).toFixed(2);
        (ev.rowsPerSeededUser ??= []).push({ from: seeded.from, to: users, rows: r.rows, events: r.events, perUser: measuredRowsPerUser, profileSync });
        say(`rows per seeded user (${seeded.from} → ${users}, profile sync ${profileSync ? "on" : "off"}): ${measuredRowsPerUser}`);
      }
      if (!profileSync) await doDeploy(true);
      await budget(`after seeding to ${users}`, trafficAhead(users));
    }
    // The measured steps run with profile sync on, whatever a stopped process left deployed (the seeding build).
    if (state().profileSync === false) await doDeploy(true);
    await verifySample(run, users);
    await measurePoint(run, users);
    await sleep(150_000);
    await budget(`after measuring ${users}`);
    ev.points[pointName(users)].done = true;
    flush();
  }
  save({ session: { ...state().session!, end: Date.now() } });
  flush();
}

// ------------------------------------------------------------------ analytics: per step, per minute

async function analyticsPhase() {
  const st = state();
  const ns = st.namespaces ?? {};
  const nsName = Object.fromEntries(Object.entries(ns).map(([k, v]) => [v, k]));
  const authNs = ns.Auth;
  const ws = st.windows ?? [];
  if (!authNs || !ws.length) throw new Error("no state for analytics");
  const from = Math.min(...ws.map((w) => w.start)) - 120_000;
  const to = Math.max(...ws.map((w) => w.end)) + 180_000;
  // In chunks of 3 hours (the query's limit is rows, not time).
  const per: Awaited<ReturnType<typeof periodic>> = [];
  const inv: Awaited<ReturnType<typeof invocations>> = [];
  for (let t = from; t < to; t += 3 * 3600_000) {
    per.push(...(await periodic(t, Math.min(to, t + 3 * 3600_000 - 60_000), Object.values(ns))));
    inv.push(...(await invocations(t, Math.min(to, t + 3 * 3600_000), [authNs])));
  }
  const authMin = new Map(per.filter((r) => r.ns === authNs).map((r) => [r.minute.slice(0, 16), r]));
  const invMin = new Map<string, { requests: number; wallMs: number; errors: number; cpuP50ms: number; colos: Set<string> }>();
  for (const x of inv) {
    const m = x.minute.slice(0, 16);
    const e = invMin.get(m) ?? { requests: 0, wallMs: 0, errors: 0, cpuP50ms: 0, colos: new Set<string>() };
    e.requests += x.requests;
    e.wallMs += x.wallMs;
    e.errors += x.errors;
    e.cpuP50ms = Math.max(e.cpuP50ms, x.cpuP50ms);
    e.colos.add(x.colo);
    invMin.set(m, e);
  }
  ev.analytics = { readAt: new Date().toISOString(), authPerMinute: [...authMin.values()].map((r) => ({ ...r, ns: "Auth", invocations: invMin.get(r.minute.slice(0, 16))?.requests ?? null, invocationWallMs: invMin.get(r.minute.slice(0, 16))?.wallMs ?? null, authColos: [...(invMin.get(r.minute.slice(0, 16))?.colos ?? [])] })), otherNamespaces: per.filter((r) => r.ns !== authNs).map((r) => ({ ...r, ns: nsName[r.ns] ?? r.ns })) };
  // The idle minute of each point: the Auth DO's CPU with no load (its alarms and prunes), taken out of every step's.
  ev.analytics.idle = Object.fromEntries(ws.filter((w) => w.op === "idle").map((w) => [w.label.replace(/-idle$/, ""), authMin.get(new Date(w.start).toISOString().slice(0, 16))?.cpuMs ?? 0]));
  ev.analytics.windows = ws.map((w) => ({ label: w.label, op: w.op, start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(), ...(w.ramp !== undefined ? { ramp: w.ramp } : {}) }));
  // The Auth DO's periodic events at their own timestamps (each covers ~60 s from its stamp): what auth-b1-analyze.ts
  // divides by the operations of the same period.
  const events: Awaited<ReturnType<typeof periodicEvents>> = [];
  for (let t = from; t < to; t += 3 * 3600_000) events.push(...(await periodicEvents(t, Math.min(to, t + 3 * 3600_000 - 1), [authNs])));
  ev.analytics.authEvents = events.map(({ ns: _ns, ...e }) => e);
  ev.analytics.totals = await spend().catch((e) => ({ error: (e as Error).message }));
  flush();
  say("analytics read:", { minutes: authMin.size, totals: ev.analytics.totals });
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
  const kv = (await cf.call<Array<{ title: string }>>("GET", "/storage/kv/namespaces?per_page=100")).map((k) => k.title);
  const ns = await cf.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const bench = (n: string) => n.startsWith("ember-bench-");
  return {
    totals: { workers: scripts.length, queues: queues.length, r2Buckets: r2.length, d1: d1.length, kv: kv.length, doNamespaces: ns.length },
    emberBench: {
      workers: scripts.filter(bench),
      queues: queues.filter(bench),
      r2Buckets: r2.filter(bench),
      d1: d1.filter(bench),
      kv: kv.filter(bench),
      doNamespaces: ns.filter((n) => bench(n.script ?? "") || bench(n.name)).map((n) => `${n.script ?? ""}:${n.name}`),
    },
  };
}

async function destroyPhase() {
  refresh(true);
  const before = await inventory();
  say("inventory before destroy (ember-bench-*):", before.emberBench);
  const lines: string[] = [];
  let result: unknown = null;
  let destroyed = !existsSync(join(ROOT, "ember.json"));
  if (!destroyed) {
    try {
      result = await destroy(loadProject(ROOT), { env: ENV, yes: true, token, registryName: REGISTRY, log: (l) => (lines.push(redact(l)), say(`  destroy ${l}`)) });
      destroyed = true;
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
  say(left.length ? `TEARDOWN INCOMPLETE: ${left.join(", ")}` : "teardown verified: no ember-bench-* Worker, queue, R2 bucket, D1 database, KV namespace or DO namespace remains");
  flush();
  // The local project (ember.json and its state) stays when `ember destroy` failed, so it can be run again.
  if (!left.length && destroyed) rmSync(ROOT, { recursive: true, force: true });
  else if (!left.length) say(`kept ${ROOT}: \`ember destroy\` failed, so its state is kept for another \`destroy\``);
  return left;
}

// ------------------------------------------------------------------ main

const phases = process.argv.slice(2);
const order = phases.length ? phases : ["run", "destroy"];
say(`auth b1 ${order.join(" ")} on account "${accountName}", Worker ${WORKER}, load generator ${LOADGEN}`);
if (order.includes("dry")) {
  writeProject();
  const r = await deploy(loadProject(ROOT), { env: ENV, dryRun: true, registry: false, token, log: (l) => say(`  dry ${l}`) });
  say("dry run ok", { versionId: r.versionId ?? null });
  process.exit(0);
}
let failure: unknown = null;
const running = order.includes("run") || order.includes("resume");
try {
  if (running) await runPhase(order.includes("resume"), order.includes("redeploy"));
} catch (e) {
  failure = e;
  // Where the run stopped: the point's measured steps are already in the evidence (flushed after each one).
  const at = Object.entries((ev.points ?? {}) as Record<string, Ev>).find(([, p]) => !p.done);
  const where = { at: new Date().toISOString(), seeded: state().seeded ?? 0, point: at?.[0] ?? null, stepsDone: at ? Object.keys(at[1].steps ?? {}) : [], rampRows: at?.[1].ramp?.length ?? 0 };
  if (e instanceof BudgetStop) {
    ev.budgetStop = { reason: e.message, ...where };
    say(`HARD STOP: ${e.message}`, where);
  } else {
    ev.failure = { reason: String((e as Error).message ?? e).slice(0, 500), ...where };
    say(`FAILED: ${(e as Error).stack ?? e}`);
  }
  // Agents already armed keep sending until their step ends: wait for them, so nothing is still loading the target
  // when it is torn down or left for `resume`.
  if (armedUntil > Date.now()) {
    say(`waiting ${Math.ceil((armedUntil - Date.now()) / 1000)} s for the armed step's agents to finish`);
    await sleep(armedUntil - Date.now());
  }
  flush();
}
// Every failure, the hard stop included, leaves the deployment up unless `destroy` was asked for (the default
// `run destroy` asks for it): the seeded rows are the run's main cost, so a raised cap or a fix can `resume`, and
// `analytics destroy` reads the counters and tears down. A run that finished tears down.
const tearDown = order.includes("destroy") || (running && !failure);
if (running && failure && !tearDown) say(failure instanceof BudgetStop ? "left up after the hard stop: `analytics destroy`, or raise the cap and `resume`" : "left up: fix, then `resume [redeploy]`, or `analytics destroy`");
if (running && tearDown) {
  // Counters lag a minute or two: the analytics are read before the teardown (the namespace is still live).
  try {
    await sleep(180_000);
    await analyticsPhase();
  } catch (e) {
    say(`analytics FAILED: ${(e as Error).message}`);
  }
}
// `analytics destroy` (or `analytics` alone): the counters are read while the namespaces are still live.
if (order.includes("analytics") && !running) await analyticsPhase();
if (tearDown) {
  try {
    const left = await destroyPhase();
    if (left.length) failure ??= new Error("teardown incomplete");
  } catch (e) {
    say(`TEARDOWN FAILED: ${(e as Error).stack ?? e}`);
    failure ??= e;
  }
}
flush();
// Any failure, the hard stop included, exits non-zero: the run is incomplete either way.
if (failure) process.exit(failure instanceof BudgetStop ? 2 : 1);
