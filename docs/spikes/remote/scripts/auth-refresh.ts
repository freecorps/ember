// The remote proof of the Worker refresh (#217 b8; docs/design/auth-refresh.md §12 "Remote proof"; write-up in
// docs/spikes/remote/auth-refresh.md, raw numbers in docs/spikes/remote/evidence/auth-refresh.json): auth-r7's
// refresh steps re-run with `ember.refresh.mode: "worker"`, every agent keeping a grant per session, and a revocation
// mid-step.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-refresh.ts [phase...]
//     dry | run | revocation | analytics | destroy   (default: run, revocation, then destroy, then analytics)
//
// What it does, on the account `ember deploy` resolves (as auth-r7.ts):
//   dry        writes the project and runs `ember deploy --dry-run` (codegen + bundle, no Cloudflare write).
//   run        `ember init --auth` project `bench-auth`, env `rf` (Worker `ember-bench-auth-rf`), its auth config with
//              `ember.refresh.mode: "worker"` (defaults: feedMaxAge 10 s, so B = A + S = 11 s), deployed with the CLI's
//              own `deploy()`; the load generator `ember-bench-auth-loadgen` (workers/authgen.js); a smoke check from
//              the laptop; then, each step on its own minute:
//                setup    sign-up of 200 users at c = 20, sign-in at c = 20 (their sessions), then one `/token` per
//                         session (the DO path: its first grant);
//                refresh  `GET /api/auth/token` with `x-ember-grant` at c = 20, 50, 100, 20 s each, 200 sessions;
//                         at c = 50, 8 s into the step, an agent signs out sessions 0–9 through `/sign-out`, and
//                         every agent records per watched session its last 200 and first 401;
//                cookie   the cookie transport (b7): `GET /api/auth/token` as a browser, no bearer, a cookie jar per
//                         session (the sign-in's cookies, then every answer's Set-Cookie), c = 50, 20 s, the 190
//                         sessions still signed in; the first request of each takes the DO path, which sets the
//                         grant cookie, every later one the Worker's.
//   destroy    as auth-r7.ts: `ember destroy`, the load generator deleted, the account listed for `ember-bench-*`.
//   analytics  Cloudflare's numbers per step: Worker requests per second and CPU, Auth DO requests and CPU.
// The envelope (§12): ≤ 240,000 requests, ≈ $0.10. `*.workers.dev`'s Cache API stores nothing (the Worker builds no
// colo tier there), so this proof measures the isolate tier and the cookie transport; the colo tier and the colo grant
// are for the custom-domain proof of #283.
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
const ENV = "rf";
const WORKER = `ember-${PROJECT}-${ENV}`;
const LOADGEN = "ember-bench-auth-loadgen";
const DATASET = "ember_bench_metrics";
const REGISTRY = "ember-bench-auth-registry"; // never created (registry: false); destroy only looks it up
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-rf");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-auth-rf-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, "auth-refresh.json");
const LOG_FILE = join(EVIDENCE, "auth-refresh-log.txt");

// The envelope (§12): 200 sessions, c = 20/50/100 for 20 s each plus the cookie step, ≤ 40,000 refreshes per step;
// with the setup (≈ 600 requests) and the smoke, well under 240,000 requests.
const USERS = 200;
const SETUP_CONCURRENCY = 20;
const STEPS = [20, 50, 100];
const STEP_MS = 20_000;
const MAX_REQUESTS_PER_STEP = 40_000;
const REVOKE_AT_C = 50;
const REVOKE_AFTER_MS = 8_000;
const REVOKED = 10;
const B_MS = 11_000; // A + S at the defaults (feedMaxAge 10 s, S = 1 s)
const COOKIE_C = 50;
const MEASURED_STEPS = STEPS.length + 1; // the bearer steps and the cookie step
// The revocation step (phase `revocation`): its own users, a rate low enough that the step's cap never ends it, and
// the sign-out early enough that B and a margin fit in the step. At c = 50 the cap ends the refresh step ≈ 3.6 s after
// its sign-out, before B: a 200 within B is seen there, a 401 is not.
const REVOCATION_USERS = 50;
const REVOCATION_C = 10;
const REVOCATION_SIGN_OUT_MS = 5_000;
const IP_POOL = 1000;
const ENVELOPE = 240_000;
if (USERS > 1000 || MEASURED_STEPS > 4 || COOKIE_C > 100 || Math.max(...STEPS) > 100 || STEP_MS > 20_000 || MAX_REQUESTS_PER_STEP * (MEASURED_STEPS + 1) + 4 * (USERS + REVOCATION_USERS) + 2 * 1_300 > ENVELOPE || REVOCATION_SIGN_OUT_MS + B_MS + 2_000 > STEP_MS) throw new Error("outside the envelope");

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

// The sample config with the mode on, and auth-r7's bench-only client-IP header (each synthetic client is its own
// client for Better Auth's per-IP rate limit).
const AUTH_CONFIG = SAMPLE_AUTH_CONFIG.replace(
  "  plugins: [organization()],",
  `  plugins: [organization()],
  // Bench only (docs/spikes/remote/auth-refresh.md): the load agents send each synthetic client's address in x-bench-ip.
  advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } },
  // The cookie step's \`session_data\`, which the Worker re-issues with each refresh (#217 b7).
  session: { cookieCache: { enabled: true, maxAge: 300 } },
  // The Worker refresh (#217): defaults otherwise (feedMaxAge 10 s, reconfirmAfter 24 h).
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
    message: "auth worker refresh proof",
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
type Session = { token: string; ip: string; grant: string | null; cookies: string | null };

async function smoke(run: string) {
  // From the laptop: one user end to end; its second /token, sent with the first one's grant, is the Worker's.
  const ip = "198.19.255.1";
  const u = { email: `bench-${run}-smoke@example.com`, password: randomBytes(18).toString("base64url"), name: "smoke" };
  const h = { "content-type": "application/json", origin: url, "x-bench-ip": ip };
  const up = await fetch(`${url}/api/auth/sign-up/email`, { method: "POST", headers: h, body: JSON.stringify(u) });
  await up.arrayBuffer();
  const session = up.headers.get("set-auth-token");
  const first = await fetch(`${url}/api/auth/token`, { headers: { authorization: `Bearer ${session}`, "x-bench-ip": ip } });
  await first.arrayBuffer();
  const grant = first.headers.get("set-auth-grant");
  const second = await fetch(`${url}/api/auth/token`, { headers: { authorization: `Bearer ${session}`, "x-bench-ip": ip, ...(grant ? { "x-ember-grant": grant } : {}) } });
  const jwt = second.status === 200 ? ((await second.json()) as any).token : null;
  const out = { signUp: up.status, first: first.status, grant: !!grant && grant.startsWith("eg1."), second: second.status, nextGrant: !!second.headers.get("set-auth-grant"), jwtParts: typeof jwt === "string" ? jwt.split(".").length : 0 };
  say("smoke:", out);
  if (up.status !== 200 || !session || !out.grant || second.status !== 200 || !out.nextGrant) throw new Error(`smoke failed: ${JSON.stringify(out)}`);
  ev.smoke = out;
  flush();
}

async function setup(users: User[], prefix = "setup"): Promise<Session[]> {
  const parts = Array.from({ length: SETUP_CONCURRENCY }, (_, a) => users.filter((_, i) => i % SETUP_CONCURRENCY === a));
  let startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const up = summarize(`${prefix}-sign-up`, SETUP_CONCURRENCY, startAt, await runTasks(`${prefix}-sign-up`, parts.map((p) => ({ kind: "signUp", users: p, startAt }))));
  startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const inOut = await runTasks(`${prefix}-sign-in`, parts.map((p) => ({ kind: "signIn", users: p, keepTokens: true, startAt })));
  const tokens = new Map<string, { token: string; cookies: string | null }>();
  for (const x of inOut.results) for (const t of x.tokens ?? []) if (t.token) tokens.set(t.email, { token: t.token, cookies: t.cookies || null });
  for (const x of inOut.results) delete x.tokens;
  const signIn = summarize(`${prefix}-sign-in`, SETUP_CONCURRENCY, startAt, inOut);
  const live = users.map((u) => ({ token: tokens.get(u.email)?.token ?? null, cookies: tokens.get(u.email)?.cookies ?? null, ip: u.ip })).filter((s): s is { token: string; cookies: string | null; ip: string } => !!s.token);
  // The first grant of each session: one DO-path /token each, the 200 renewals the proof expects before steady state.
  startAt = nextMinuteStart();
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const gparts = Array.from({ length: SETUP_CONCURRENCY }, (_, a) => live.map((s, i) => ({ s, i })).filter((x) => x.i % SETUP_CONCURRENCY === a));
  const g = await runTasks(`${prefix}-grants`, gparts.map((p) => ({ kind: "grants", sessions: p.map((x) => ({ token: x.s.token, ip: x.s.ip })), startAt })));
  const sessions: Session[] = live.map((s) => ({ ...s, grant: null }));
  g.results.forEach((r, a) => (r.grants ?? []).forEach((grant: string | null, k: number) => (sessions[gparts[a]![k]!.i]!.grant = grant)));
  const errs = g.results.flatMap((r) => Object.entries(r.errors ?? {}));
  const withGrant = sessions.filter((s) => s.grant).length;
  const withCookies = sessions.filter((s) => s.cookies?.includes(".session_token=")).length;
  say(`${prefix}: ${live.length} sessions, ${withGrant} with a grant, ${withCookies} with a session cookie`, errs.length ? errs : "");
  save({ windows: [...(state().windows ?? []).filter((w) => w.label !== `${prefix}-grants`), { label: `${prefix}-grants`, start: startAt, end: Date.now(), minute: new Date(startAt).toISOString().slice(0, 16) }] });
  ev[prefix] = { signUp: up, signIn, sessions: live.length, withGrant, withCookies, grantErrors: Object.fromEntries(errs) };
  flush();
  return sessions;
}

/** Per watched session: the sign-out's answer, the last 200 and the first 401 across agents (Cloudflare clocks). */
function revocation(signOuts: Array<{ status: number; answeredAt: number }>, results: any[]) {
  return Array.from({ length: REVOKED }, (_, k) => {
    const out = signOuts[k]!;
    const ws = results.map((r) => r.watch?.[k]).filter(Boolean);
    const lastOk = Math.max(0, ...ws.map((w: any) => w.lastOk ?? 0)) || null;
    const firsts = ws.map((w: any) => w.firstUnauthorized).filter((t: number | null): t is number => t !== null);
    const firstUnauthorized = firsts.length ? Math.min(...firsts) : null;
    return {
      session: k,
      signOutStatus: out.status,
      lastOkAfterSignOutMs: lastOk === null ? null : lastOk - out.answeredAt,
      firstUnauthorizedAfterSignOutMs: firstUnauthorized === null ? null : firstUnauthorized - out.answeredAt,
      okAfterUnauthorized: ws.reduce((a: number, w: any) => a + w.okAfterUnauthorized, 0),
      unauthorized: ws.reduce((a: number, w: any) => a + w.unauthorized, 0),
    };
  });
}

async function runPhase() {
  const run = randomBytes(3).toString("hex");
  save({ session: { start: Date.now() } });
  // The account's totals before anything is deployed (the teardown records them again, after).
  refresh();
  ev.inventoryBeforeRun = await inventory();
  say("inventory before the run:", ev.inventoryBeforeRun);
  if (Object.values(ev.inventoryBeforeRun.emberBench).flat().length) throw new Error("ember-bench-* resources already on the account; refusing to start");
  flush();
  say(`envelope: ≤ ${MAX_REQUESTS_PER_STEP * MEASURED_STEPS} refreshes (cap) + ≈ ${4 * USERS + 1_300} setup and smoke requests ≤ ${ENVELOPE}; ≈ $0.10`);
  await deployLoadgen();
  await doDeploy();
  await smoke(run);
  const users: User[] = Array.from({ length: USERS }, (_, i) => ({ email: `bench-${run}-${i}@example.com`, password: randomBytes(18).toString("base64url"), name: `bench ${i}`, ip: ipOf(i + 1) }));
  const sessions = await setup(users);
  if (sessions.filter((s) => s.grant).length < USERS * 0.9) throw new Error("too few sessions with a grant for the refresh steps");
  const perAgent = (c: number) => Math.ceil(MAX_REQUESTS_PER_STEP / c);
  const steps: any[] = [];
  for (const c of STEPS) {
    const startAt = nextMinuteStart();
    const label = `refresh-c${c}`;
    say(`${label}: start ${new Date(startAt).toISOString()}`);
    await sleep(Math.max(0, startAt - 6_000 - Date.now()));
    const revoke = c === REVOKE_AT_C;
    const tasks: any[] = Array.from({ length: c }, (_, a) => ({ kind: "refresh", sessions: sessions.map(({ token, ip, grant }) => ({ token, ip, grant })), ips: ipPool, offset: Math.floor((a * sessions.length) / c), durationMs: STEP_MS, maxRequests: perAgent(c), startAt, ...(revoke ? { watch: Array.from({ length: REVOKED }, (_, k) => k) } : {}) }));
    if (revoke) tasks.push({ kind: "signOut", sessions: sessions.slice(0, REVOKED).map((s) => ({ token: s.token, ip: s.ip })), at: startAt + REVOKE_AFTER_MS });
    const out = await runTasks(label, tasks);
    const signOuts = revoke ? (out.results.pop()?.signOuts ?? []) : [];
    const s: any = summarize(label, c, startAt, out);
    s.grantsDropped = out.results.reduce((a, r) => a + (r.grantsDropped ?? 0), 0);
    if (revoke) {
      s.revocation = revocation(signOuts, out.results);
      const late = s.revocation.filter((r: any) => r.lastOkAfterSignOutMs !== null && r.lastOkAfterSignOutMs > B_MS);
      const after = s.revocation.reduce((a: number, r: any) => a + r.okAfterUnauthorized, 0);
      const unseen = s.revocation.filter((r: any) => r.firstUnauthorizedAfterSignOutMs === null).length;
      say(`${label} revocation:`, s.revocation, late.length || after ? `FAIL: ${late.length} session(s) with a 200 past B, ${after} 200(s) after a 401` : unseen ? `not shown: ${unseen} session(s) saw no 401 before the step ended (see the revocation phase)` : `ok: every last 200 ≤ ${B_MS} ms after the sign-out, none after a 401`);
    }
    steps.push(s);
    for (const r of out.results) delete r.watch;
    flush();
  }
  ev.refresh = steps;
  flush();
  // The cookie transport: the sessions still signed in, each with its own jar.
  const cookieSessions = sessions.slice(REVOKED).filter((s) => s.cookies?.includes(".session_token="));
  if (cookieSessions.length < (USERS - REVOKED) * 0.9) throw new Error("too few sessions with a session cookie for the cookie step");
  {
    const c = COOKIE_C;
    const startAt = nextMinuteStart();
    const label = `cookie-c${c}`;
    say(`${label}: start ${new Date(startAt).toISOString()}, ${cookieSessions.length} sessions`);
    await sleep(Math.max(0, startAt - 6_000 - Date.now()));
    // Every agent owns its sessions (a jar is one browser): agent a takes every c-th session, from a.
    const owned = Array.from({ length: c }, (_, a) => cookieSessions.filter((_, i) => i % c === a).map((s) => ({ cookies: s.cookies!, ip: s.ip })));
    const out = await runTasks(label, owned.map((p) => ({ kind: "cookieRefresh", sessions: p, ips: ipPool, durationMs: STEP_MS, maxRequests: perAgent(c), startAt })));
    const s: any = summarize(label, c, startAt, out);
    s.sessions = cookieSessions.length;
    s.cookies = out.results.reduce((acc: Record<string, number>, r) => {
      for (const [k, n] of Object.entries((r.cookies ?? {}) as Record<string, number>)) acc[k] = (acc[k] ?? 0) + n;
      return acc;
    }, {});
    say(`${label} cookies set by the answers:`, s.cookies);
    ev.cookie = s;
    flush();
  }
  save({ session: { ...state().session!, end: Date.now() } });
  flush();
}

async function revocationPhase() {
  const run = randomBytes(3).toString("hex");
  save({ session: { start: state().session?.start ?? Date.now(), end: state().session?.end } });
  // A fresh listing, always: the evidence file may hold an earlier invocation's. Run on its own, the phase refuses an
  // account with any ember-bench-* resource, as the run phase does; after the run phase, its resources are expected.
  refresh();
  const before = await inventory();
  say("inventory before the revocation phase:", before);
  if (!order.includes("run")) {
    if (Object.values(before.emberBench).flat().length) throw new Error("ember-bench-* resources already on the account; refusing to start");
    ev.inventoryBeforeRevocation = before;
  }
  flush();
  say(`revocation: ≤ ${MAX_REQUESTS_PER_STEP} refreshes (cap) + ≈ ${4 * REVOCATION_USERS + 1_300} setup and smoke requests`);
  await deployLoadgen();
  await doDeploy();
  await smoke(`${run}r`);
  const users: User[] = Array.from({ length: REVOCATION_USERS }, (_, i) => ({ email: `bench-${run}-r${i}@example.com`, password: randomBytes(18).toString("base64url"), name: `bench r${i}`, ip: ipOf(512 + i) }));
  const sessions = await setup(users, "revocation-setup");
  if (sessions.filter((s) => s.grant).length < REVOCATION_USERS * 0.9) throw new Error("too few sessions with a grant for the revocation step");
  const c = REVOCATION_C;
  const startAt = nextMinuteStart();
  const label = `revocation-c${c}`;
  say(`${label}: start ${new Date(startAt).toISOString()}, sign-out of sessions 0–${REVOKED - 1} at +${REVOCATION_SIGN_OUT_MS} ms`);
  await sleep(Math.max(0, startAt - 6_000 - Date.now()));
  const tasks: any[] = Array.from({ length: c }, (_, a) => ({ kind: "refresh", sessions: sessions.map(({ token, ip, grant }) => ({ token, ip, grant })), ips: ipPool, offset: Math.floor((a * sessions.length) / c), durationMs: STEP_MS, maxRequests: Math.ceil(MAX_REQUESTS_PER_STEP / c), startAt, watch: Array.from({ length: REVOKED }, (_, k) => k) }));
  tasks.push({ kind: "signOut", sessions: sessions.slice(0, REVOKED).map((s) => ({ token: s.token, ip: s.ip })), at: startAt + REVOCATION_SIGN_OUT_MS });
  const out = await runTasks(label, tasks);
  const signOuts = out.results.pop()?.signOuts ?? [];
  const s: any = summarize(label, c, startAt, out);
  s.grantsDropped = out.results.reduce((a, r) => a + (r.grantsDropped ?? 0), 0);
  // Every sign-out must have answered: without them there is nothing to measure (and `revocation` reads each).
  if (signOuts.length !== REVOKED) {
    s.verdict = "invalid";
    ev.revocation = s;
    flush();
    throw new Error(`revocation step: invalid, ${signOuts.length} of ${REVOKED} sign-outs answered`);
  }
  s.revocation = revocation(signOuts, out.results);
  // The window must outlast every sign-out's answer by B and a margin: else the step proves nothing about B.
  const ends = out.results.map((r) => r.endedAt).filter((t): t is number => typeof t === "number");
  const lastAnswer = signOuts.length ? Math.max(...signOuts.map((o: any) => o.answeredAt)) : null;
  s.windowAfterLastSignOutMs = ends.length && lastAnswer !== null ? Math.min(...ends) - lastAnswer : null;
  const late = s.revocation.filter((r: any) => r.lastOkAfterSignOutMs !== null && r.lastOkAfterSignOutMs > B_MS);
  const unseen = s.revocation.filter((r: any) => r.firstUnauthorizedAfterSignOutMs === null || r.firstUnauthorizedAfterSignOutMs > B_MS);
  const after = s.revocation.reduce((a: number, r: any) => a + r.okAfterUnauthorized, 0);
  const short = s.windowAfterLastSignOutMs === null || s.windowAfterLastSignOutMs < B_MS + 2_000 || signOuts.some((o: any) => o.status !== 200);
  s.verdict = short ? "invalid" : late.length || unseen.length || after ? "fail" : "pass";
  say(`${label} revocation:`, s.revocation, `window after the last sign-out ${s.windowAfterLastSignOutMs} ms;`, s.verdict === "pass" ? `pass: every last 200 ≤ ${B_MS} ms after its sign-out, a 401 within B for every session, no 200 after a 401` : s.verdict === "invalid" ? "INVALID: the window or a sign-out does not allow a verdict" : `FAIL: ${late.length} with a 200 past B, ${unseen.length} without a 401 within B, ${after} 200(s) after a 401`);
  for (const r of out.results) delete r.watch;
  ev.revocation = s;
  save({ session: { ...state().session!, end: Date.now() } });
  flush();
  if (s.verdict !== "pass") throw new Error(`revocation step: ${s.verdict}`);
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
      `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:100,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{scriptName status}}}}}`,
      { s: new Date((st.session?.start ?? 0) - 60_000).toISOString(), e: new Date((st.session?.end ?? Date.now()) + 300_000).toISOString(), w: [...SCRIPT_NAMES, LOADGEN] },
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
const order = phases.length ? phases : ["run", "revocation", "destroy", "analytics"];
const writes = order.includes("run") || order.includes("revocation");
say(`auth refresh proof ${order.join(" ")} on account "${accountName}", Worker ${WORKER}, load generator ${LOADGEN}`);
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
  if (order.includes("revocation")) await revocationPhase();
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
