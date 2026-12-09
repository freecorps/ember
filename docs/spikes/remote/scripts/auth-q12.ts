// The remote proof of /get-session served in the Worker (#217 Q12; docs/design/get-session-worker.md §6 "Remote proof").
// WRITTEN, NOT RUN: it waits for the account and the owner's go-ahead (PLAN §18). Write-up in
// docs/spikes/remote/auth-q12.md once run, raw numbers in docs/spikes/remote/evidence/auth-q12.json.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-q12.ts [phase...]
//     dry | run | destroy | analytics   (default: run, then destroy, then analytics)
//
// What it does, on the account `ember deploy` resolves (as auth-refresh.ts):
//   dry        writes the project and runs `ember deploy --dry-run` (codegen + bundle, no Cloudflare write).
//   run        `ember init --auth` project `bench-auth`, env `gs` (Worker `ember-bench-auth-gs`), its auth config with
//              `ember.refresh.mode: "worker"` and nothing else of the refresh (defaults: feedMaxAge 10 s, so
//              B = A + S = 11 s; Q12 on by default: the config has no hooks) and Better Auth's rate limiter on (the
//              deployed default); deployed with the CLI's own `deploy()`, `ember deploy`'s /get-session line recorded;
//              the load generator `ember-bench-auth-gs-loadgen` (workers/authgen.js, task `getSession`); a smoke
//              check from the laptop; then, each step on its own minute:
//                setup    sign-up of 1,000 users at c = 20 and sign-in at c = 20 (their sessions), then one
//                         `/get-session` per session without a grant (the DO path: its first grant);
//                gs-L1    60 `/get-session`/s for 10 min over the 1,000 sessions (10 agents, 100 sessions each, every
//                         session every ≈ 16.7 s), every request `x-ember-grant: none`: each reaches the Auth DO, as
//                         every `/get-session` does today (L = 1, the renewal is the request);
//                gs-L4    the same, every 4th request of a session `none` (its renewal) and the 3 others with the grant
//                         the previous answer carried, which the Worker answers (L = 4);
//                sign-out 60/s for 30 s with the grants kept (no renewal) over sessions 10–999, and sessions 0–9
//                         at 2/s each on agents of their own, signed out through `/sign-out` 5 s in by another client;
//                         per watched session, its last session answer and its first `null`.
//   destroy    as auth-refresh.ts: `ember destroy`, the load generator deleted, the account listed for `ember-bench-*`.
//   analytics  Cloudflare's numbers per step: Worker requests and CPU, Auth DO requests, CPU and rows, per whole minute
//              inside each step; the DO CPU per `/get-session` and per renewal cycle, which with one cycle a day is
//              the DO CPU per session per day (§5.2's L).
// Expected (§6): DO CPU per Worker-served `/get-session` ≈ 0, so gs-L4's DO CPU per cycle ≈ gs-L1's (≈ t_gs) and its DO
// CPU per request ≈ a quarter of gs-L1's; DO requests ≈ the renewals; ≈ 0 rows written by `/get-session`; in the
// sign-out step every last session answer ≤ B after its sign-out, a `null` within B, none after a `null`.
// The envelope: ≤ 100,000 Worker requests (≈ 77,000 planned), ≈ $0.10, cap $1. `*.workers.dev`'s Cache API stores
// nothing (no colo tier there): this measures the isolate tier, as auth-refresh.ts did.
// Departure from the note: users are signed up through the real endpoints (≈ 31 rows each, ≈ 31,000 rows) instead of
// B1's seeding shim (≈ 12 rows each); both are far inside the budget, and this keeps the script standalone.
// Only `ember-bench-*` resources; synthetic users only (`@example.com`); secrets never printed; output redacted.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { init, SAMPLE_AUTH_CONFIG } from "../../../../packages/cli/src/init.ts";
import { deploy, workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";

const PROJECT = "bench-auth";
const ENV = "gs";
const WORKER = `ember-${PROJECT}-${ENV}`;
const LOADGEN = "ember-bench-auth-gs-loadgen";
const DATASET = "ember_bench_metrics";
const REGISTRY = "ember-bench-auth-gs-registry"; // never created (registry: false); destroy only looks it up
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-gs");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-gs-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, "auth-q12.json");
const LOG_FILE = join(EVIDENCE, "auth-q12-log.txt");

const USERS = 1_000;
const SETUP_CONCURRENCY = 20;
const AGENTS = 10;
const RATE = 60; // /get-session per second, the whole step
const STEP_MS = 600_000;
const PATTERNS = [1, 4]; // L: requests per session per renewal
const SIGN_OUT_STEP_MS = 30_000;
const SIGN_OUT_AT_MS = 5_000;
const REVOKED = 10;
const WATCH_RATE = 2; // /get-session per second per watched session in the sign-out step
const B_MS = 11_000; // A + S at the defaults (feedMaxAge 10 s, S = 1 s)
const ENVELOPE = 100_000; // Worker requests
const COST_CAP_USD = 1;
const perAgent = (ms: number) => Math.ceil((RATE * ms) / 1000 / AGENTS);
const PLANNED = 3 * USERS + PATTERNS.length * perAgent(STEP_MS) * AGENTS + perAgent(SIGN_OUT_STEP_MS) * AGENTS + REVOKED * Math.ceil((WATCH_RATE * SIGN_OUT_STEP_MS) / 1000) + REVOKED + 10;
// Workers Paid: $0.30 per million requests past the included 10M, DO requests $0.15/M, rows written $1/M, CPU
// $0.02 per million ms; an upper bound with every request at the DO and 40 rows per user.
const COST_BOUND = PLANNED * (0.3 + 0.15) / 1e6 + (USERS * 40) / 1e6 + (PLANNED * 5) * 0.02 / 1e6;
if (PLANNED > ENVELOPE || COST_BOUND > COST_CAP_USD || SIGN_OUT_AT_MS + B_MS + 5_000 > SIGN_OUT_STEP_MS || USERS % AGENTS) throw new Error(`outside the envelope: ${PLANNED} requests, $${COST_BOUND.toFixed(3)}`);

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
type Window = { label: string; start: number; end: number; minute: string; L?: number | null };
type State = { namespaces?: Record<string, string>; windows?: Window[]; session?: { start: number; end?: number } };
const state = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const save = (s: Partial<State>) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};

// ------------------------------------------------------------------ the project

// The sample config with the mode on (Q12 on by default), and auth-r7's bench-only client-IP header (each synthetic
// client is its own client for Better Auth's per-IP rate limit).
const AUTH_CONFIG = SAMPLE_AUTH_CONFIG.replace(
  "  plugins: [organization()],",
  `  plugins: [organization()],
  // Bench only (docs/spikes/remote/auth-q12.md): the load agents send each synthetic client's address in x-bench-ip.
  advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } },
  // The Worker refresh (#217) and /get-session served in the Worker (Q12): defaults otherwise.
  ember: { refresh: { mode: "worker" } },`,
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
    message: "auth /get-session proof",
    log: (l) => {
      lines.push(redact(l));
      say(`  deploy ${l}`);
    },
  });
  ev.deploy = { ms: Date.now() - started, at: new Date(started).toISOString(), versionId: r.versionId, log: lines };
  // `ember deploy` prints /get-session's state for a deploy in mode "worker" (G8): it must say served.
  const gsLine = lines.find((l) => l.includes("auth /get-session:")) ?? null;
  ev.deploy.getSession = gsLine;
  say(`deploy: ${Date.now() - started} ms, version ${r.versionId}; ${gsLine ?? "no /get-session line"}`);
  if (!gsLine?.includes("served in the Worker")) throw new Error(`/get-session is not served in the Worker: ${gsLine}`);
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
      // Stale only when its pid is dead; a lock with no pid file is someone else's, never removed: wait for it.
      if (pid && !alive) rmSync(dir, { recursive: true, force: true });
      else await sleep(30_000);
    }
  }
  writeFileSync(`${dir}/pid`, String(process.pid));
  const release = () => {
    process.off("exit", release);
    rmSync(dir, { recursive: true, force: true });
  };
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
  const failed = body.results.filter((x) => typeof x.failed === "string");
  if (failed.length) say(`${label}: ${failed.length} agent(s) failed:`, failed.slice(0, 2).map((f) => String(f.failed).slice(0, 300)));
  return { results: body.results, coordinator: body.coordinator };
}

/** Start time of the next step: 5 s into the next minute, at least `leadMs` from now. */
function nextMinuteStart(leadMs = 8_000) {
  const t = Date.now() + leadMs;
  return Math.ceil((t - 5_000) / 60_000) * 60_000 + 5_000;
}

type Step = { label: string; L: number | null; requests: number; ok: number; failed: number; errorRate: number; opsPerSec: number; renewals: number; p50: number | null; p95: number | null; p99: number | null; wallMs: number; errors: Record<string, number>; agentColos: string[]; coordinator: string; capped: number; startedAt: string; endedAt: string };

function summarize(label: string, L: number | null, startAt: number, out: { results: any[]; coordinator: string }): Step {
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
    L,
    requests,
    ok,
    failed,
    errorRate: requests ? +(failed / requests).toFixed(4) : 0,
    opsPerSec: +(ok / (wallMs / 1000)).toFixed(1),
    renewals: rs.reduce((a, x) => a + (x.renewals ?? 0), 0),
    p50: pct(lat, 50),
    p95: pct(lat, 95),
    p99: pct(lat, 99),
    wallMs,
    errors,
    agentColos: [...new Set(rs.map((x) => x.colo))].sort(),
    coordinator: out.coordinator,
    capped: rs.filter((x) => x.capped).length,
    startedAt: new Date(startAt).toISOString(),
    endedAt: new Date(end).toISOString(),
  };
  const windows = [...(state().windows ?? [])].filter((w) => w.label !== label);
  windows.push({ label, start: startAt, end, minute: new Date(startAt).toISOString().slice(0, 16), L });
  save({ windows });
  say(`${label}: ${ok} ok / ${failed} failed, ${s.opsPerSec} ops/s, ${s.renewals} renewals, p50 ${s.p50} p95 ${s.p95} p99 ${s.p99} ms, wall ${wallMs} ms, colos ${s.agentColos.join(",")}${s.capped ? `, ${s.capped} agent(s) hit the request cap` : ""}`, Object.keys(errors).length ? errors : "");
  return s;
}

// Client addresses from 198.18.0.0/15 (RFC 2544, benchmarking): one per user.
const ipOf = (n: number) => `198.18.${(n >> 8) & 255}.${n & 255}`;

// ------------------------------------------------------------------ the run

type User = { email: string; password: string; name: string; ip: string };
type Session = { token: string; ip: string; grant: string | null };

async function smoke(run: string) {
  // From the laptop: one user end to end; its second /get-session, sent with the first one's grant, is the Worker's.
  const ip = "198.19.255.1";
  const u = { email: `bench-${run}-smoke@example.com`, password: randomBytes(18).toString("base64url"), name: "smoke" };
  const h = { "content-type": "application/json", origin: url, "x-bench-ip": ip };
  const up = await fetch(`${url}/api/auth/sign-up/email`, { method: "POST", headers: h, body: JSON.stringify(u) });
  await up.arrayBuffer();
  const session = up.headers.get("set-auth-token");
  const first = await fetch(`${url}/api/auth/get-session`, { headers: { authorization: `Bearer ${session}`, "x-bench-ip": ip } });
  const firstBody = (await first.json().catch(() => null)) as any;
  const grant = first.headers.get("set-auth-grant");
  const second = await fetch(`${url}/api/auth/get-session`, { headers: { authorization: `Bearer ${session}`, "x-bench-ip": ip, ...(grant ? { "x-ember-grant": grant } : {}) } });
  const secondBody = (await second.json().catch(() => null)) as any;
  const out = {
    signUp: up.status,
    first: first.status,
    grant: !!grant && grant.startsWith("eg1."),
    second: second.status,
    sameBody: JSON.stringify(firstBody) === JSON.stringify(secondBody),
    jwt: (second.headers.get("set-auth-jwt") ?? "").split(".").length === 3,
    nextGrant: !!second.headers.get("set-auth-grant"),
  };
  say("smoke:", out);
  if (up.status !== 200 || !session || !out.grant || second.status !== 200 || !out.sameBody || !out.jwt || !out.nextGrant) throw new Error(`smoke failed: ${JSON.stringify(out)}`);
  ev.smoke = out;
  flush();
}

async function setup(users: User[]): Promise<Session[]> {
  const parts = Array.from({ length: SETUP_CONCURRENCY }, (_, a) => users.filter((_, i) => i % SETUP_CONCURRENCY === a));
  let startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const up = summarize("setup-sign-up", null, startAt, await runTasks("setup-sign-up", parts.map((p) => ({ kind: "signUp", users: p, startAt }))));
  startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const inOut = await runTasks("setup-sign-in", parts.map((p) => ({ kind: "signIn", users: p, keepTokens: true, startAt })));
  const tokens = new Map<string, string>();
  for (const x of inOut.results) for (const t of x.tokens ?? []) if (t.token) tokens.set(t.email, t.token);
  for (const x of inOut.results) delete x.tokens;
  const signIn = summarize("setup-sign-in", null, startAt, inOut);
  const live = users.map((u) => ({ token: tokens.get(u.email) ?? null, ip: u.ip })).filter((s): s is { token: string; ip: string } => !!s.token);
  // The first grant of each session: one DO-path /get-session each (no grant sent, L = 0: never `none`).
  startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const gparts = Array.from({ length: SETUP_CONCURRENCY }, (_, a) => live.map((s, i) => ({ s, i })).filter((x) => x.i % SETUP_CONCURRENCY === a));
  const g = await runTasks(
    "setup-grants",
    gparts.map((p) => ({ kind: "getSession", sessions: p.map((x) => ({ token: x.s.token, ip: x.s.ip, grant: null })), ratePerSec: 5, L: 0, durationMs: 120_000, maxRequests: p.length, returnGrants: true, startAt })),
  );
  const sessions: Session[] = live.map((s) => ({ ...s, grant: null }));
  g.results.forEach((r, a) => (r.grants ?? []).forEach((grant: string | null, k: number) => (sessions[gparts[a]![k]!.i]!.grant = grant)));
  for (const x of g.results) delete x.grants;
  const grants = summarize("setup-grants", 0, startAt, g);
  const withGrant = sessions.filter((s) => s.grant).length;
  say(`setup: ${live.length} sessions, ${withGrant} with a grant`);
  ev.setup = { signUp: up, signIn, grants, sessions: live.length, withGrant };
  flush();
  return sessions;
}

/** Per watched session: the sign-out's answer, the last session answer and the first `null` across agents. */
function revocation(signOuts: Array<{ status: number; answeredAt: number }>, results: any[]) {
  return Array.from({ length: REVOKED }, (_, k) => {
    const out = signOuts[k]!;
    const ws = results.map((r) => r.watch?.[k]).filter(Boolean);
    // No agent saw a session answer for it: null (an epoch-ms time is never 0).
    const oks = ws.map((w: any) => w.lastOk).filter((t: unknown): t is number => typeof t === "number");
    const lastOk = oks.length ? Math.max(...oks) : null;
    const firsts = ws.map((w: any) => w.firstNull).filter((t: number | null): t is number => t !== null);
    const firstNull = firsts.length ? Math.min(...firsts) : null;
    return {
      session: k,
      signOutStatus: out.status,
      lastSessionAfterSignOutMs: lastOk === null ? null : lastOk - out.answeredAt,
      firstNullAfterSignOutMs: firstNull === null ? null : firstNull - out.answeredAt,
      okAfterNull: ws.reduce((a: number, w: any) => a + w.okAfterNull, 0),
      nulls: ws.reduce((a: number, w: any) => a + w.nulls, 0),
    };
  });
}

/** Agent a's sessions: every AGENTS-th from a (a session is one client: its grant flows through one agent). */
const owned = (sessions: Session[], a: number) => sessions.filter((_, i) => i % AGENTS === a);

async function runPhase() {
  const run = randomBytes(3).toString("hex");
  save({ session: { start: Date.now() } });
  refresh();
  ev.inventoryBeforeRun = await inventory();
  say("inventory before the run:", ev.inventoryBeforeRun);
  if (Object.values(ev.inventoryBeforeRun.emberBench).flat().length) throw new Error("ember-bench-* resources already on the account; refusing to start");
  say(`envelope: ≈ ${PLANNED} Worker requests ≤ ${ENVELOPE}; cost bound $${COST_BOUND.toFixed(3)} ≤ $${COST_CAP_USD}`);
  flush();
  // The load generator first: its readiness probe runs no task (`tasks: []`), so it never reaches the app, and a broken
  // load generator stops the run before the app is deployed.
  await deployLoadgen();
  await doDeploy();
  await smoke(run);
  const users: User[] = Array.from({ length: USERS }, (_, i) => ({ email: `bench-${run}-${i}@example.com`, password: randomBytes(18).toString("base64url"), name: `bench ${i}`, ip: ipOf(i + 1) }));
  const sessions = await setup(users);
  if (sessions.filter((s) => s.grant).length < USERS * 0.95) throw new Error("too few sessions with a grant for the steps");
  ev.steps = [];
  for (const L of PATTERNS) {
    const startAt = nextMinuteStart();
    const label = `gs-L${L}`;
    say(`${label}: start ${new Date(startAt).toISOString()}, ${RATE}/s for ${STEP_MS / 60_000} min`);
    await sleep(Math.max(0, startAt - 6_000 - Date.now()));
    const out = await runTasks(label, Array.from({ length: AGENTS }, (_, a) => ({ kind: "getSession", sessions: owned(sessions, a), ratePerSec: RATE / AGENTS, L, durationMs: STEP_MS, maxRequests: perAgent(STEP_MS), startAt })));
    const s: any = summarize(label, L, startAt, out);
    s.grantsDropped = out.results.reduce((a, r) => a + (r.grantsDropped ?? 0), 0);
    for (const r of out.results) delete r.watch;
    ev.steps.push(s);
    flush();
  }
  // The sign-out step: the grants kept (L = 0), sessions 0–9 signed out by another client 5 s in.
  {
    const startAt = nextMinuteStart();
    const label = "sign-out";
    say(`${label}: start ${new Date(startAt).toISOString()}, sign-out of sessions 0–${REVOKED - 1} at +${SIGN_OUT_AT_MS} ms`);
    await sleep(Math.max(0, startAt - 6_000 - Date.now()));
    // The background: the other sessions at the step's rate, their grants kept; nothing signs them out, so a `null` for
    // one is a wrong answer (a failure). Each signed-out session has an agent of its own at WATCH_RATE, so its last
    // session answer and first null are resolved to 1 / WATCH_RATE, and its nulls are outcomes (`signedOut`).
    const tasks: any[] = Array.from({ length: AGENTS }, (_, a) => ({ kind: "getSession", sessions: owned(sessions.slice(REVOKED), a), ratePerSec: RATE / AGENTS, L: 0, durationMs: SIGN_OUT_STEP_MS, maxRequests: perAgent(SIGN_OUT_STEP_MS), startAt }));
    for (let k = 0; k < REVOKED; k++) tasks.push({ kind: "getSession", sessions: [sessions[k]], ratePerSec: WATCH_RATE, L: 0, durationMs: SIGN_OUT_STEP_MS, maxRequests: Math.ceil((WATCH_RATE * SIGN_OUT_STEP_MS) / 1000), startAt, watch: [0], signedOut: [0] });
    tasks.push({ kind: "signOut", sessions: sessions.slice(0, REVOKED).map((s) => ({ token: s.token, ip: s.ip })), at: startAt + SIGN_OUT_AT_MS });
    const out = await runTasks(label, tasks);
    const signOuts = out.results.pop()?.signOuts ?? [];
    // Watch agent k (after the AGENTS background ones) watches session k as its local session 0.
    const rekeyed = out.results.map((r, i) => ({ watch: i >= AGENTS && r.watch?.[0] ? { [String(i - AGENTS)]: r.watch[0] } : {} }));
    const s: any = summarize(label, 0, startAt, out);
    if (signOuts.length !== REVOKED) {
      s.verdict = "invalid";
      ev.signOut = s;
      flush();
      throw new Error(`sign-out step: invalid, ${signOuts.length} of ${REVOKED} sign-outs answered`);
    }
    s.revocation = revocation(signOuts, rekeyed);
    const ends = out.results.map((r) => r.endedAt).filter((t): t is number => typeof t === "number");
    const lastAnswer = Math.max(...signOuts.map((o: any) => o.answeredAt));
    // The earliest agent's end on purpose: each revoked session has its own watch agent, so the claim "no session
    // answer after B" holds for all of them only as far as the shortest watch reached; the latest end would call a step
    // valid in which one session's agent stopped watching before B.
    s.windowAfterLastSignOutMs = ends.length ? Math.min(...ends) - lastAnswer : null;
    const late = s.revocation.filter((r: any) => r.lastSessionAfterSignOutMs !== null && r.lastSessionAfterSignOutMs > B_MS);
    const unseen = s.revocation.filter((r: any) => r.firstNullAfterSignOutMs === null || r.firstNullAfterSignOutMs > B_MS);
    const after = s.revocation.reduce((a: number, r: any) => a + r.okAfterNull, 0);
    const short = s.windowAfterLastSignOutMs === null || s.windowAfterLastSignOutMs < B_MS + 2_000 || signOuts.some((o: any) => o.status !== 200);
    s.verdict = short ? "invalid" : late.length || unseen.length || after ? "fail" : "pass";
    say(`${label}:`, s.revocation, s.verdict === "pass" ? `pass: every last session answer ≤ ${B_MS} ms after its sign-out, a null within B, none after a null` : `${s.verdict.toUpperCase()}: ${late.length} past B, ${unseen.length} without a null within B, ${after} after a null`);
    for (const r of out.results) delete r.watch;
    ev.signOut = s;
    flush();
    if (s.verdict !== "pass") throw new Error(`sign-out step: ${s.verdict}`);
  }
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

// Once a script is deleted, Cloudflare's Workers analytics report its invocations under `__unknown__`; in the run's
// windows the only other deleted script with traffic is the load generator (one `/run` request per step).
const SCRIPT_NAMES = [WORKER, "__unknown__"];
const minuteOf = (t: number) => new Date(t).toISOString().slice(0, 16) + ":00Z";

/**
 * Per step, the whole minutes inside its window: Worker requests and CPU, the Auth DO's requests, CPU and rows. The DO
 * CPU per `/get-session` and, × L, per renewal cycle: with one cycle per session a day, the DO CPU per session per day.
 */
async function analyticsPhase() {
  refresh();
  const st = state();
  const ns = st.namespaces ?? {};
  const nsName = Object.fromEntries(Object.entries(ns).map(([k, v]) => [v, k]));
  const appNs = Object.entries(ns).filter(([k]) => !k.startsWith("loadgen:")).map(([, v]) => v);
  ev.analytics = { steps: {} };
  for (const w of st.windows ?? []) {
    try {
      // Whole minutes strictly inside the window: the minute after the start's, up to the one before the end's.
      const first = Math.floor(w.start / 60_000) * 60_000 + 60_000;
      const last = Math.floor(w.end / 60_000) * 60_000 - 60_000;
      if (last < first) {
        ev.analytics.steps[w.label] = { note: "no whole minute inside the window" };
        continue;
      }
      const wk = await gql(
        `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:100,filter:{scriptName_in:$w,datetime_geq:$s,datetime_lt:$e}){sum{requests errors} quantiles{cpuTimeP50 cpuTimeP99} dimensions{status}}}}}`,
        { s: minuteOf(first), e: minuteOf(last + 60_000), w: SCRIPT_NAMES },
      );
      const dos = await gql(
        `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{cpuTime rowsRead rowsWritten exceededCpuErrors} dimensions{namespaceId datetimeMinute}}}}}`,
        { s: minuteOf(first), e: minuteOf(last), n: appNs },
      );
      const doInv = await gql(
        `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:100,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_lt:$e}){sum{requests errors} quantiles{cpuTimeP50 cpuTimeP99} dimensions{namespaceId}}}}}`,
        { s: minuteOf(first), e: minuteOf(last + 60_000), n: appNs },
      );
      const workerRows = (wk.workersInvocationsAdaptive as any[]).map((x) => ({ status: x.dimensions.status, requests: x.sum.requests, errors: x.sum.errors, cpuP50ms: x.quantiles.cpuTimeP50 / 1000, cpuP99ms: x.quantiles.cpuTimeP99 / 1000 }));
      const doRows = (dos.durableObjectsPeriodicGroups as any[]).map((g) => ({ minute: g.dimensions.datetimeMinute, namespace: nsName[g.dimensions.namespaceId] ?? g.dimensions.namespaceId, cpuMs: g.sum.cpuTime / 1000, rowsWritten: g.sum.rowsWritten, rowsRead: g.sum.rowsRead, exceededCpuErrors: g.sum.exceededCpuErrors }));
      const auth = doRows.filter((r) => /auth/i.test(r.namespace));
      const workerRequests = workerRows.reduce((a, r) => a + r.requests, 0);
      const authRequests = (doInv.durableObjectsInvocationsAdaptiveGroups as any[]).filter((x) => /auth/i.test(nsName[x.dimensions.namespaceId] ?? "")).reduce((a, x) => a + x.sum.requests, 0);
      const authCpuMs = auth.reduce((a, r) => a + r.cpuMs, 0);
      const perRequest = workerRequests ? authCpuMs / workerRequests : null;
      ev.analytics.steps[w.label] = {
        minutes: { first: minuteOf(first), last: minuteOf(last) },
        L: w.L ?? null,
        worker: workerRows,
        workerRequests,
        authDoRequests: authRequests,
        authDoRequestsPerWorkerRequest: workerRequests ? +(authRequests / workerRequests).toFixed(4) : null,
        authDoCpuMs: Math.round(authCpuMs),
        authDoCpuMsPerGetSession: perRequest === null ? null : +perRequest.toFixed(4),
        authDoCpuMsPerCycle: perRequest === null || !w.L ? null : +(perRequest * w.L).toFixed(4),
        authDoRowsWritten: auth.reduce((a, r) => a + r.rowsWritten, 0),
        durableObjectsPerMinute: doRows,
      };
      say(`analytics ${w.label}:`, { ...ev.analytics.steps[w.label], durableObjectsPerMinute: undefined });
    } catch (err) {
      ev.analytics.steps[w.label] = { error: (err as Error).message };
      say(`analytics ${w.label} FAILED: ${(err as Error).message}`);
    }
    flush();
  }
  const l1 = ev.analytics.steps["gs-L1"];
  const l4 = ev.analytics.steps["gs-L4"];
  if (l1?.authDoCpuMsPerCycle && l4?.authDoCpuMsPerCycle) {
    ev.analytics.verdict = {
      // §6's expectation: a served /get-session costs the DO ≈ 0, so a cycle costs the same at L = 4 as at L = 1.
      cycleRatioL4overL1: +(l4.authDoCpuMsPerCycle / l1.authDoCpuMsPerCycle).toFixed(3),
      requestRatioL4overL1: +(l4.authDoCpuMsPerGetSession / l1.authDoCpuMsPerGetSession).toFixed(3),
      rowsWrittenL4: l4.authDoRowsWritten,
    };
    say("analytics verdict:", ev.analytics.verdict);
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
const writes = order.includes("run");
say(`auth /get-session proof ${order.join(" ")} on account "${accountName}", Worker ${WORKER}, load generator ${LOADGEN}`);
if (order.includes("dry")) {
  writeProject();
  const r = await deploy(loadProject(ROOT), { env: ENV, dryRun: true, registry: false, token, log: (l) => say(`  dry ${l}`) });
  say("dry run ok", { versionId: r.versionId ?? null });
  process.exit(0);
}
const release = writes ? await heavyLock() : () => {};
let failure: unknown = null;
try {
  if (order.includes("run")) await runPhase();
} catch (e) {
  failure = e;
  say(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  if (writes || order.includes("destroy")) {
    try {
      const left = await destroyPhase();
      if (left.length) failure ??= new Error("teardown incomplete");
    } catch (e) {
      say(`TEARDOWN FAILED: ${(e as Error).stack ?? e}`);
      failure ??= e;
    }
  }
  flush();
}
try {
  if (order.includes("analytics")) {
    // GraphQL analytics lag the events by a minute or two.
    if (writes) await sleep(120_000);
    await analyticsPhase();
  }
} finally {
  // The lock covers the whole run: teardown and analytics too.
  release();
}
if (failure) process.exit(1);
