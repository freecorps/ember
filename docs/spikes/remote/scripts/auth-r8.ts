// R8: the sharded-Auth throughput run for #250's Auth exit criterion (D-74, D-83, D-101, D-103). Plan and pass
// condition in docs/spikes/remote/auth-shards-r8.md; the local dry run's write-up in auth-shards-r8-dry.md; raw numbers
// in docs/spikes/remote/evidence/auth-r8*.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/auth-r8.ts <phase> [--n 1|8]
//
//   dry        LOCAL. The whole harness on Miniflare at the dry scale (500 users), N = 1 then N = 8: the project built
//              by the CLI exactly as the deploy builds it (codegen + buildWorker, the shim aliased, the adapter's
//              define), the load generator bundled and served, then every step of a run but the deploy and the DNS
//              (none is needed: workers.dev, D-66), with the counting probe in place of Cloudflare's counters. Writes
//              evidence/auth-r8-dry-n<N>.json and auth-r8-dry-log.txt (with `--label <x>`: auth-r8-dry-n<N>-<x>.json
//              and auth-r8-dry[-n<N>]-<x>-log.txt, so the committed dry evidence stays as it is). `--timing-only` is
//              the `timing` phase's local twin. Touches no Cloudflare resource.
//   seedrows   LOCAL. Rows written per seeded user through the seed route at N = 1 and N = 8 (D-103's prerequisite,
//              SEEDROWS_USERS, default 4,000), probe as PR #415's. Appends to evidence/auth-r8-seedrows.json.
//   build      REMOTE build only: `ember deploy --dry-run` for --n (no Cloudflare write).
//   run        REMOTE, for --n: refuses while any `ember-bench-*` resource exists; deploys the load generator and the
//              app with the CLI's own `deploy()`; #413's probe (N = 1 run only); smoke; seeds 40k users; the fixed
//              steps, the timing pairs and the ramp; reads Cloudflare's counters; tears down and verifies. Each run
//              stays under its own hard stop (1.0M rows written, every namespace, Cloudflare's counters).
//   timing     REMOTE, for --n (D-113): the timing pairs alone. The same refusals, deploy, smoke, `cal-smoke`, budget
//              hard stop, teardown and evidence names as `run`, but it seeds only what the balanced pairs need
//              (TIMING_USERS users and the `elsewhere` users that fill every directory shard) and runs no fixed step,
//              ramp or `cal-ramp`. Prints its cost estimate first (≈ $0.15 against the full run's ≈ $1).
//   resume     REMOTE: continue --n's run from its state file (steps already measured are kept); a `timing` run's
//              resume takes `--timing-only`.
//   analytics  REMOTE: read Cloudflare's per-object counters for --n's windows (also after teardown).
//   placements OFFLINE: --n's keyed placements into its evidence from the kept place-key file, then the file is
//              deleted (`finish` does it at the end of every run; this is for a run whose placements failed).
//   decouple   LOCAL. The load generator's decoupling test (D-107): N = 8 on Miniflare, one shard made slow by the
//              probe build's knob, a step with the partitioned agents and one with run 1's shard-agnostic agents;
//              the partitioned step must leave the other 7 shards serving everything they are offered. Writes
//              evidence/auth-r8-dry-decouple.json.
//   destroy    REMOTE: teardown of --n's resources, verified by listing the account.
//   teardown-test  LOCAL. The teardown's own test: one child `dry --n 1 --inject <fault>` per fault (a failure
//              mid-seed, the hard stop, a failed analytics read, SIGTERM mid-seed, a failure whose teardown leaves one
//              Miniflare, one SIGTERM during the teardown, and two); each must exit with its code, record its own
//              outcome, run one teardown, and verify exactly what was left (or record the forced exit); this process then checks every resource the child listed
//              no longer answers. Writes evidence/auth-r8-dry-teardown.json.
// Every run, local or remote, ends through one path (`runWithTeardown`): whatever stops it (the end, a failure, the
// hard stop, a failed analytics read, SIGINT/SIGTERM), the analytics are read in their own try, then the teardown and
// its verification run; a teardown that leaves anything is loud (the names, the evidence's `teardown.left`) and the
// process exits 3. SIGINT, SIGTERM and SIGHUP exit 130, 143 and 129 after the teardown.
// N = 8's ramp is sized from N = 1's evidence (`T1`), so N = 1 runs first. Synthetic users only; secrets stay in this
// process, the agents and R8_SECRETS (a file outside the repo); output is redacted; evidence holds counts and SHA-256
// digests only.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import * as esbuild from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { loadProject, type Project } from "../../../../packages/cli/src/config.ts";
import { init, SAMPLE_AUTH_CONFIG, SAMPLE_USERS } from "../../../../packages/cli/src/init.ts";
import { deploy, workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { codegen } from "../../../../packages/cli/src/codegen/index.ts";
import { buildWorker } from "../../../../packages/cli/src/build.ts";
import { WORKER_BUILD_OPTIONS } from "../../../../packages/cli/src/worker-bundle.ts";
import { miniflareOptions } from "../../../../packages/cli/src/local.ts";
import { defaultHasher } from "../../../../packages/auth/src/password.ts";
import { authConfigEmber, configureBuild, deployExtras, MECHANISM, placeKeyAfterDeploy } from "../auth-r8/adapter.ts";
import { credsOf, dirOf, emailOf, homeOf, ipOf, layoutOf, sha256, type Layout, type UserClass } from "../auth-r8/derive.ts";
import { BURN_JS_STEPS, BURN_SQL_ROWS } from "../auth-r8/calibration.ts";
import { place, shardOf } from "../../../../packages/auth/src/routing.ts";
import { spawn } from "node:child_process";
import { mergeHist, overMedian, pair, pctOf, stratifiedSelfTest, stratifiedTables, type ClassAttribution } from "../auth-r8/stats.ts";
import { fold, byWindow, newAgg, selfTest as tailSelfTest, TailCapture, type TailAgg } from "../auth-r8/tail.ts";

const REPO = resolve(import.meta.dir, "../../../..");
const SHIM = join(import.meta.dir, "../auth-r8/shim.ts");
const LOADGEN_SRC = join(import.meta.dir, "../auth-r8/loadgen.ts");
const ALARM_PROBE = join(import.meta.dir, "../workers/alarm-probe.js");
const EVIDENCE = join(import.meta.dir, "../evidence");
const TMP = join(REPO, "packages/cli/.tmp");

// ------------------------------------------------------------------ arguments

const argv = process.argv.slice(2);
const phase = argv[0] ?? "";
/** A value flag (`--n 8`, `--label run2`, `--inject seed`); one given without its value is a usage error (exit 64). */
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) {
    console.error(`--${name} needs a value`);
    process.exit(64);
  }
  return v;
};
const LOCAL = phase === "dry" || phase === "seedrows" || phase === "teardown-test" || phase === "decouple";
if (!["dry", "seedrows", "teardown-test", "decouple", "build", "run", "timing", "resume", "analytics", "placements", "destroy"].includes(phase)) {
  console.error("usage: auth-r8.ts dry [--n 1|8] [--timing-only] [--label x] | seedrows | teardown-test | decouple | build | run | timing | resume [--timing-only] | analytics | placements | destroy  [--n 1|8] [--label x]");
  process.exit(64);
}
/**
 * D-113's timing-focused mode: the `timing` phase remotely, `dry --timing-only` its local twin, `resume --timing-only`
 * a `timing` run's resume (its state says which it was; a mismatch is refused).
 */
const TIMING_ONLY = phase === "timing" || argv.includes("--timing-only");
if (argv.includes("--timing-only") && phase !== "dry" && phase !== "resume") {
  console.error("--timing-only: `dry` (the timing phase's local twin) or `resume` (a timing run's) only");
  process.exit(64);
}
/** The teardown test's faults (`teardown-test` passes one to each child `dry`). Never accepted remotely. */
const FAULTS = ["seed", "budget", "analytics", "sigterm", "leftover", "sigterm-teardown", "sigterm-twice"] as const;
type Fault = (typeof FAULTS)[number];
const INJECT = flag("inject") as Fault | undefined;
/**
 * A remote run's label (`--label run2`): its evidence and log are `auth-r8-n<N>-<label>.json` and `-<label>-log.txt`.
 * After the re-run's attempt 1, whose `run --n 8` wrote over run 1's `auth-r8-n8.json` and appended to its log, `run`
 * refuses to start where its files exist (a new run needs a new label); `resume`, `analytics`, `placements` and
 * `destroy` take the same label to find them.
 */
const LABEL = flag("label");
// `dry` takes one too (D-113): its evidence and log then go to new files, never over the committed dry evidence.
if (LABEL !== undefined && (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(LABEL) || phase === "seedrows" || phase === "teardown-test" || phase === "decouple" || INJECT !== undefined)) {
  console.error("--label: a remote run's or a dry run's (not an injected one), [a-z0-9-], at most 31 characters");
  process.exit(64);
}
const LABELLED = LABEL ? `-${LABEL}` : "";
/**
 * The N = 1 run whose ramp gives T1 to an N > 1 run (D-104): unlabelled (`auth-r8-n1.json`, run 1's) unless
 * `--n1-label` names another. Not `--label`: attempt 2 of the re-run (`--label run2`) looked for `auth-r8-n1-run2.json`,
 * found none, and failed at its ramp after the whole run. `run` now checks it before anything is created.
 */
const N1_FLAG = flag("n1-label");
/**
 * D-110: `--n1-label a,b,c` names several N = 1 runs (an odd number, distinct) and T1 is the median of their T1s;
 * `unlabelled` names run 1's `auth-r8-n1.json`. One label (or none) is D-104's single-run T1, as before.
 */
const N1_LABELS: Array<string | undefined> = N1_FLAG === undefined ? [undefined] : N1_FLAG.split(",").map((x) => (x === "unlabelled" ? undefined : x));
if (N1_FLAG !== undefined) {
  const xs = N1_FLAG.split(",");
  if (xs.some((x) => !/^[a-z0-9][a-z0-9-]{0,30}$/.test(x)) || xs.length % 2 === 0 || new Set(xs).size !== xs.length) {
    console.error("--n1-label: one label or an odd number of distinct labels, comma-separated, each [a-z0-9-] of at most 31 characters (`unlabelled` names auth-r8-n1.json)");
    process.exit(64);
  }
}
if (INJECT !== undefined && (phase !== "dry" || !FAULTS.includes(INJECT))) {
  console.error(`--inject is the dry run's only, one of ${FAULTS.join(", ")}`);
  process.exit(64);
}

// ------------------------------------------------------------------ the plan (auth-shards-r8.md "What is measured")

/** Q2's full mix per unit u (B1's ramp: 116 : 11.6 : 1.2 : 116 at f = 4, the reconfirmations at 116 · u). */
const MIX = { gs: 464, si: 46.4, su: 4.8, lk: 464, r: 116 } as const;
const MIX_SUM = Object.values(MIX).reduce((a, b) => a + b, 0); // 1095.6 operations per second per unit u
/** The verdict's efficiency: N = 8 must sustain ≥ 6 × N = 1's capacity (75 %, Appendix B's B2 rule). */
const SCALE_TARGET = 6;
const SERVED_MIN = 0.95;

interface Plan {
  users: number;
  /**
   * The timing pairs' users per class at N = 1 (`here` 0 … k − 1, `unknown` 0 … k − 1). Before D-113 also the
   * `elsewhere` users seeded at N > 1; now N > 1 uses `timingPerShard` per directory shard instead.
   */
  elsewhere: number;
  /** D-113: at N > 1, each class's timing users per directory shard (5: 40 per class at N = 8). */
  timingPerShard: number;
  seedBatch: number;
  /** The fixed steps: operation → rate (/s). */
  rates: Record<string, number>;
  stepMs: number;
  /** Steps start at :05 of a minute and end at :55 (Cloudflare's per-minute counters separate them). */
  align: boolean;
  rampU: number[];
  rampMs: number;
  mint: number;
  /** Sessions primed with a grant for the Worker-path steps (gsW, rW). */
  prime: number;
  timingPerClass: number;
  /** Rows written per run, every namespace, Cloudflare's counters (local: the Auth shards' probe). */
  hardRows: number;
  marginRows: number;
  hardUsd: number;
  idleMs: number;
  /** The calibration (D-107): per shard, `calCalls` calls of `calUnits` units each (shim.ts `benchBurn`). */
  calUnits: number;
  calCalls: number;
}
const REMOTE: Plan = {
  users: 40_000,
  elsewhere: 40,
  timingPerShard: 5,
  seedBatch: 2_000,
  rates: { gs: 60, r: 60, si: 10, su: 4, lk: 150, se: 150, gsW: 60, rW: 60 },
  stepMs: 3 * 60_000 - 10_000,
  align: true,
  rampU: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
  rampMs: 55_000,
  mint: 6_000,
  prime: 3_600,
  timingPerClass: 1_000,
  hardRows: 1_000_000,
  marginRows: 30_000,
  hardUsd: 3,
  idleMs: 60_000,
  calUnits: 100,
  calCalls: 20,
};
const DRY: Plan = {
  users: 500,
  elsewhere: 20,
  timingPerShard: 5,
  seedBatch: 250,
  rates: { gs: 4, r: 4, si: 2, su: 1, lk: 6, se: 6, gsW: 4, rW: 4 },
  stepMs: 6_000,
  align: false,
  rampU: [0.005, 0.01, 0.02],
  rampMs: 6_000,
  mint: 60,
  prime: 80,
  // 80: two samples per user at N = 8 (5 per shard × 8 = 40 users per class), four at N = 1 (20 users per class).
  timingPerClass: 80,
  hardRows: 60_000,
  marginRows: 2_000,
  hardUsd: 1,
  idleMs: 2_000,
  calUnits: 20,
  calCalls: 5,
};
/**
 * The `timing` phase seeds only what the balanced pairs need (D-113): a few thousand `here` users, far more than the 5
 * per directory shard it draws (the first users of each shard in index order), so no shard can come up short; the
 * `elsewhere` users are seeded as needed (`elsewhereTarget`). The dry run's twin keeps the dry plan.
 */
const TIMING_USERS = 4_000;
const PLAN: Plan = LOCAL ? DRY : TIMING_ONLY ? { ...REMOTE, users: TIMING_USERS } : REMOTE;
/** The dry run's timing chunk (loadgen.ts `chunkMs`): short, so the dry run crosses several chunks. */
const TIMING_CHUNK_MS_LOCAL = 1_000;
/**
 * Rows written per operation (every namespace), for the budget's projections. The dry run's probe (auth-shards-r8-dry.md:
 * sign-in 9 at both N, sign-up 16 at N = 1 and 20 at N = 8, a wrong-password sign-in 4, every read path 0) plus B1's
 * ≈ 3 deferred rows of each new limiter bucket, rounded up. The remote counters correct them live.
 */
const ROWS_PER_OP: Record<number, Record<string, number>> = {
  1: { gs: 0, r: 0, si: 13, su: 22, lk: 0, se: 0, gsW: 0, rW: 0, timing: 4 },
  8: { gs: 0, r: 0, si: 13, su: 26, lk: 0, se: 0, gsW: 0, rW: 0, timing: 4 },
};
const AGENT_ROWS = 10; // per agent task: the task, its alarm, its attempt mark, its result and the deletes
/**
 * Agents per shard per op in a fixed step, at least (after the re-run's attempt 1): a fixed step's ops ran one agent per
 * shard at 7.5 ticks/s, so one agent's fault (attempt 1: an object reset mid-step) took a whole shard's ticks and
 * nothing told it from the shard's own fault. Two agents per shard, at half the rate each: same offered rate, same
 * per-shard share; an agent's fault shows on one of the pair, a shard's on both. Not in the ramp, where every op but
 * sign-up already has ≥ 2 at the verdict step and the per-shard in-flight capacity is part of the verdict step's sizing.
 */
const FIXED_MIN_AGENTS = 2;
/** Rows per seeded user, measured locally through the seed route (evidence/auth-r8-seedrows.json; D-103). */
const SEED_ROWS: Record<number, number> = { 1: 12, 8: 16 };
/** Rows per `elsewhere` user (27.4 measured, the remote directory reservation), rounded up. */
const ELSEWHERE_ROWS = 28;
const PER_AGENT: Record<string, number> = { getSession: 12, refresh: 12, getSessionW: 12, refreshW: 12, lookup: 15, sensitive: 15, signIn: 4, signUp: 3 };
const KIND: Record<string, string> = { gs: "getSession", r: "refresh", si: "signIn", su: "signUp", lk: "lookup", se: "sensitive", gsW: "getSessionW", rW: "refreshW" };
const SE_SHARDS = 16;
const HINT = "enam";

const N = LOCAL ? 0 : Number(flag("n") ?? NaN);
if (!LOCAL && phase !== "build" && ![1, 8].includes(N)) throw new Error("--n 1 or --n 8");

// ------------------------------------------------------------------ names, files, logging

const nameOf = (n: number) => ({
  env: `r8n${n}`,
  worker: `ember-bench-auth-r8n${n}`,
  loadgen: `ember-bench-auth-r8n${n}-loadgen`,
  alarm: `ember-bench-auth-r8n${n}-alarm`,
  registry: `ember-bench-auth-r8n${n}-registry`, // never created (registry: false); destroy only looks it up
  root: join(TMP, `ember-bench-auth-r8n${n}`),
  state: join(TMP, `ember-bench-auth-r8n${n}-state.json`),
  placeKeyOut: join(TMP, `ember-bench-auth-r8n${n}-place-key`),
  // An injected run writes outside the evidence (the teardown test aggregates it): never the dry run's files.
  ev: INJECT ? join(TMP, `auth-r8-inject-${INJECT}-n${n}.json`) : phase === "decouple" ? join(EVIDENCE, "auth-r8-dry-decouple.json") : join(EVIDENCE, `auth-r8${LOCAL ? "-dry" : ""}-n${n}${LABELLED}.json`),
});
/** The N = 1 evidence an N > 1 run's ramp is sized from (`--n1-label`, see above; the dry run's own locally). */
// A labelled dry N = 8 (`dry --n 8 --label x`) without its own labelled N = 1 sizes its ramp from the committed one.
const n1Files = () => (LOCAL ? [existsSync(nameOf(1).ev) ? nameOf(1).ev : join(EVIDENCE, "auth-r8-dry-n1.json")] : N1_LABELS.map((l) => join(EVIDENCE, `auth-r8-n1${l ? `-${l}` : ""}.json`)));
const assertBench = (name: string) => {
  if (!/^ember-bench-[a-z0-9-]+$/.test(name)) throw new Error(`refusing a resource not named ember-bench-*: ${name}`);
};
const LOG_FILE = INJECT
  ? join(TMP, `auth-r8-inject-${INJECT}-log.txt`)
  : join(EVIDENCE, phase === "seedrows" ? "auth-r8-seedrows-log.txt" : phase === "teardown-test" ? "auth-r8-dry-teardown-log.txt" : phase === "decouple" ? "auth-r8-dry-decouple-log.txt" : LOCAL ? `auth-r8-dry${LABEL && flag("n") ? `-n${flag("n")}` : ""}${LABELLED}-log.txt` : `auth-r8-n${N}${LABELLED}-log.txt`);

const secretsFile = process.env.R8_SECRETS;
const secrets: Record<string, string> = !LOCAL && secretsFile && existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, "utf8")) : {};
for (const k of ["adminToken", "loadgenToken", "seedKey"]) secrets[k] ??= randomBytes(24).toString("base64url");
secrets.password ??= randomBytes(18).toString("base64url");
secrets.placeKey ??= randomBytes(32).toString("hex");
if (!LOCAL && secretsFile) writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
const adminToken = secrets.adminToken!;
const loadgenToken = secrets.loadgenToken!;
const seedKey = secrets.seedKey!;
const password = secrets.password!;
process.env.EMBER_ADMIN_TOKEN = adminToken;

let account = "";
let subdomain = "";
/** Secrets learnt during the run (the place key `ember deploy` drew and wrote to `--place-key-out`). */
const learnt: string[] = [];
const redact = (s: string) => {
  let out = s;
  for (const secret of [account, adminToken, loadgenToken, seedKey, password, secrets.placeKey!, ...learnt, TMP].filter(Boolean)) out = out.split(secret).join("<redacted>");
  if (subdomain) out = out.split(subdomain).join("<subdomain>");
  return out
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
    // The synthetic client addresses (198.18.0.0/15, `ipOf`) and 10/8. Until the re-run's attempt 1 this read
    // `(?:198\.1[89]|10)\.\d+\.\d+\.\d+`, five octets for 198.18/15: it never matched one (found by tail.ts's self-test;
    // no evidence file held one).
    .replace(/\b(?:198\.1[89]\.\d+\.\d+|10\.\d+\.\d+\.\d+)\b/g, "<ip>")
    .replace(/\/Users\/[^\s"']+/g, "<path>");
};
const logLines: string[] = existsSync(LOG_FILE) && phase !== "dry" && phase !== "seedrows" && phase !== "decouple" && phase !== "run" && phase !== "timing" ? readFileSync(LOG_FILE, "utf8").split("\n").filter(Boolean) : [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ` + xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  logLines.push(line);
  console.log(line);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flushLog = () => {
  mkdirSync(EVIDENCE, { recursive: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(LOG_FILE, logLines.join("\n") + "\n");
};

type Ev = Record<string, any>;
type Window = { label: string; op: string; start: number; end: number; ramp?: number };
type State = { namespaces?: Record<string, string>; objects?: Record<string, number>; windows?: Window[]; session?: { start: number; end?: number }; run?: string; seeded?: number; elsewhere?: number; done?: string[]; timingOnly?: boolean };
/** A timing user (D-113): its index in its class, its directory shard, its home (null: `unknown`), its pad shard. */
type TimingUser = { i: number; dir: number; home: number | null; pad: number | null };

// ------------------------------------------------------------------ one run (a deployment at one N)

class Run {
  readonly names: ReturnType<typeof nameOf>;
  ev: Ev;
  layout!: Layout;
  url = "";
  lgUrl = "";
  run = "";
  hash = "";
  placeKey: string | undefined;
  /** Local: the Miniflares; remote: null. */
  mf: { app: Miniflare; lg: Miniflare; alarm?: Miniflare } | null = null;
  /** Miniflares created but not yet in `mf` (a start that fails half-way still stops them). */
  starting: Miniflare[] = [];
  st: State = {};
  agentSeq = 0;
  armedUntil = 0;
  /** `finish`'s runs (always 1: `runWithTeardown` memoizes it) and whether it has started (a signal's phase). */
  teardownRuns = 0;
  tearingDown = false;
  /** What ended the run (null: it returned), as `finish` received it. */
  endFailure: unknown = null;
  readonly nonce = randomBytes(3).toString("hex");
  /** Rows the run knows it wrote (seeding and finished steps), a floor for the lagging counters. */
  knownRows = 0;
  /** The uncaught exceptions' capture (tail.ts): Cloudflare's tail remotely, workerd's structured logs locally. */
  tail: TailCapture | null = null;
  localTail: TailAgg | null = null;

  constructor(readonly n: number) {
    this.names = nameOf(n);
    this.ev = LOCAL || phase === "run" || phase === "timing" || !existsSync(this.names.ev) ? {} : JSON.parse(readFileSync(this.names.ev, "utf8"));
    this.st = LOCAL || phase === "run" || phase === "timing" || !existsSync(this.names.state) ? {} : JSON.parse(readFileSync(this.names.state, "utf8"));
  }
  save(s: Partial<State>) {
    this.st = { ...this.st, ...s };
    if (LOCAL) return;
    mkdirSync(TMP, { recursive: true });
    writeFileSync(this.names.state, JSON.stringify(this.st, null, 2));
  }
  flush() {
    mkdirSync(EVIDENCE, { recursive: true });
    mkdirSync(TMP, { recursive: true });
    // `seedrows` writes its own file (and the log): never the dry run's evidence.
    if (phase === "seedrows") return flushLog();
    writeFileSync(this.names.ev, redact(JSON.stringify(this.ev, null, 2)) + "\n");
    flushLog();
  }

  // ---------------------------------------------------------------- the project (as `ember init --auth` writes it)

  writeProject() {
    const root = this.names.root;
    if (LOCAL) rmSync(root, { recursive: true, force: true });
    if (!existsSync(join(root, "ember.json"))) {
      mkdirSync(root, { recursive: true });
      init({ dir: root, project: "bench-auth", auth: true });
      for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(root, f), { force: true });
    }
    const cfg = JSON.parse(readFileSync(join(root, "ember.json"), "utf8"));
    if (account) cfg.account = account;
    cfg.metrics = { enabled: true, dataset: "ember_bench_metrics" };
    cfg.environments = { [this.names.env]: {} };
    writeFileSync(join(root, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
    writeFileSync(join(root, "ember/schema.ts"), SCHEMA);
    writeFileSync(join(root, "ember/bench.ts"), BENCH);
    // Profile sync off for the whole run (D-103): no `sync`, so the Auth shards install no journal triggers.
    const users = SAMPLE_USERS.replace("export const sync = internalMutation(", "const syncOffForR8 = internalMutation(");
    if (users === SAMPLE_USERS) throw new Error("could not patch the sample users module");
    writeFileSync(join(root, "ember/users.ts"), users);
    writeFileSync(join(root, "ember/auth.config.ts"), authConfig(this.n));
    configureBuild(WORKER_BUILD_OPTIONS as Record<string, unknown>, { shim: SHIM, n: this.n, locationHint: HINT, probe: LOCAL });
  }

  // ---------------------------------------------------------------- local target (the dry run)

  async startLocal() {
    this.writeProject();
    const project = loadProject(this.names.root);
    const gen = await codegen(project);
    const build = await buildWorker(project, { outDir: join(project.stateDir, "build", this.names.env), env: this.names.env, loaded: gen.loaded, minify: true });
    this.ev.build = { sha256: build.sha256, bytes: build.bytes, modules: 1 + (build.modules?.length ?? 0), mechanism: MECHANISM };
    const port = await freePort();
    // `ember.shards` locally: the CLI's `miniflareOptions` binds `EMBER_AUTH_SHARDS` and the key it keeps in the project's
    // state directory (as `ember dev` does); the run's own key is put there first, so the load generator knows it.
    if (this.n > 1) {
      mkdirSync(project.stateDir, { recursive: true });
      writeFileSync(join(project.stateDir, "auth-place-key"), `${secrets.placeKey!}\n`, { mode: 0o600 });
    }
    // Locally the exceptions' capture is workerd's structured logs at `error`/`warn`, folded as a tail's (tail.ts),
    // still printed as Miniflare would print them.
    const agg = (this.localTail ??= newAgg("miniflare structured logs", [this.names.worker, this.names.loadgen], null));
    const logsTo = (script: string) => (log: { timestamp: number; level: string; message: string }) => {
      (log.level === "error" || log.level === "warn" ? console.error : console.log)(log.message);
      if (log.level !== "error" && log.level !== "warn") return;
      const t = log.timestamp > 1e14 ? Math.floor(log.timestamp / 1000) : log.timestamp;
      fold(agg, { outcome: log.level, scriptName: script, eventTimestamp: t, exceptions: [], logs: [{ level: log.level, message: [log.message], timestamp: t }], event: null }, redact);
    };
    const appOptions = miniflareOptions(project, build, { persist: false, port, vars: { EMBER_ADMIN_TOKEN: adminToken, EMBER_LOCAL_DEV: "0" } }) as unknown as { workers: Array<{ dev?: Record<string, unknown> }> };
    // The Cache API off (Miniflare's no-op cache), as on `workers.dev`, where the remote runs serve the app: there the
    // auth refresh path has no colo tier (`#tierFor`), so every `/token` without a grant (`r`) takes the Auth DO. With
    // Miniflare's cache on, a session whose grant an earlier no-grant `/token` cached (the sample check, a repeat draw)
    // was served by the Worker, and the probe counted fewer DO `handle`s than `r`'s ok (22 for 24: PR #425's review).
    for (const w of appOptions.workers) w.dev = { ...w.dev, cacheAPI: false };
    const app = new Miniflare({ ...appOptions, handleStructuredLogs: logsTo(this.names.worker) } as never);
    this.starting.push(app);
    this.url = (await app.ready).href.replace(/\/$/, "");
    this.localResources.push({ name: this.names.worker, url: this.url });
    const lg = new Miniflare(convertV4MiniflareOptions({
      workers: [{ name: "r8-loadgen", modules: [{ type: "ESModule", path: "loadgen.mjs", contents: await bundleLoadgen() }], compatibilityDate: "2026-10-01", durableObjects: { AGENT: { className: "Agent", useSQLite: true } }, bindings: { LOADGEN_TOKEN: loadgenToken } }],
      host: "127.0.0.1",
      port: 0,
      handleStructuredLogs: logsTo(this.names.loadgen),
    } as never));
    this.starting.push(lg);
    this.lgUrl = (await lg.ready).href.replace(/\/$/, "");
    this.localResources.push({ name: this.names.loadgen, url: this.lgUrl });
    this.mf = { app, lg };
    this.starting = [];
    this.placeKey = this.n > 1 ? secrets.placeKey : undefined;
    this.layout = await layoutOf(this.n, this.placeKey);
    say(`local N = ${this.n}: app and load generator on Miniflare (build ${build.sha256.slice(0, 12)}, ${build.bytes} bytes)`);
  }
  /** Local: what the run created (the fake account's resources): each Miniflare, by its remote run's name. */
  resources(): Array<{ name: string; url: string }> {
    return this.localResources;
  }
  localResources: Array<{ name: string; url: string }> = [];
  async stopLocal() {
    // Each disposed alone: one failing never keeps the others up (nor masks the run's own failure).
    for (const m of [this.mf?.app, this.mf?.lg, this.mf?.alarm, ...this.starting]) {
      try {
        await m?.dispose();
      } catch (e) {
        say(`a Miniflare failed to stop: ${(e as Error).message}`);
      }
    }
    this.starting = [];
    this.mf = null;
  }

  // ---------------------------------------------------------------- the load generator

  async lg(path: string, body: unknown) {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(`${this.lgUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${loadgenToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
        if (r.status !== 200) throw new Error(`loadgen ${path} ${r.status} ${(await r.text()).slice(0, 200)}`);
        return (await r.json()) as { results: any[]; coordinator?: string };
      } catch (e) {
        if (attempt >= 4) throw e;
        await sleep(3000);
      }
    }
  }
  /** Common task fields: the layout the agents derive with (K_place stays in the agents, never in a result). */
  base() {
    return { run: this.run, n: this.n, ...(this.placeKey ? { placeKey: this.placeKey } : {}), key: seedKey, local: LOCAL };
  }
  async relay(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    const r = await this.lg("/start", { target: this.url, hint: HINT, tasks: [{ kind: "relay", agent: `relay-${this.nonce}-${this.agentSeq++}`, step: "relay", path, ...init, n: this.n, local: LOCAL }] });
    return r.results[0] as { status: number; body: string; colo: string | null };
  }

  /** Start of the next step: remote, `sec` seconds into the next minute; local, now. */
  nextStart(sec = 5, leadMs = 12_000) {
    if (!PLAN.align) return Date.now() + 1_500;
    const t = Date.now() + leadMs;
    return Math.ceil((t - sec * 1000) / 60_000) * 60_000 + sec * 1000;
  }

  /**
   * Each shard's part of an op's ticks (D-107): the share a uniform draw over the op's targets gives it, so the
   * partitioned agents offer each shard what run 1's shard-agnostic agents offered it on average. Seeded users
   * (`gs`, `r`, `si`, `lk`): the seed's users per home; `creds` (`se`): the sessions' homes; `ids` (`gsW`, `rW`): the
   * primed sessions' homes; sign-ups: 1/N each (a new email's directory shard is uniform under the keyed hash).
   */
  async sharesOf(t: Record<string, unknown> & { kind: string }): Promise<Array<{ shard: number; share: number; creds?: unknown[] | undefined; ids?: number[] | undefined }>> {
    const all = { creds: Array.isArray(t.creds) ? (t.creds as unknown[]) : undefined, ids: Array.isArray(t.ids) ? (t.ids as number[]) : undefined };
    if (this.n === 1) return [{ shard: 0, share: 1, ...all }];
    const shards = Array.from({ length: this.n }, (_, k) => k);
    if (all.creds) {
      const by = shards.map((k) => all.creds!.filter((c) => (c as { home: number }).home === k));
      return shards.map((k) => ({ shard: k, share: by[k]!.length / all.creds!.length, creds: by[k]! }));
    }
    if (all.ids) {
      const homes = await this.homesOf(all.ids);
      const by = shards.map((k) => all.ids!.filter((_, x) => homes[x] === k));
      return shards.map((k) => ({ shard: k, share: by[k]!.length / all.ids!.length, ids: by[k]! }));
    }
    if (t.kind === "signUp") return shards.map((k) => ({ shard: k, share: 1 / this.n }));
    const perHome = this.ev.seedDigest?.perHome as Record<string, number> | undefined;
    const users = Object.values(perHome ?? {}).reduce((a, b) => a + b, 0);
    if (!perHome || !users) throw new Error(`${t.kind}: the seed digest (users per home) is needed to split the step by shard`);
    return shards.map((k) => ({ shard: k, share: (perHome[k] ?? 0) / users }));
  }
  /** Home shards of seeded users `ids` (derived, as the agents derive them). */
  async homesOf(ids: number[]): Promise<number[]> {
    return Promise.all(ids.map(async (i) => (await homeOf(this.layout, this.run, i)).home));
  }
  /**
   * The step's agents for one op. Partitioned by home shard (D-107): per shard k, ⌈rate_k / PER_AGENT⌉ agents at
   * rate_k = rate × share_k, each with `shard: k` (its in-flight cap is that shard's alone). `coupled` builds run 1's
   * shard-agnostic agents instead (⌈rate / PER_AGENT⌉ agents drawing every shard): the decoupling test's contrast.
   * `name(shard, j)`: the agent's name (the Worker-path steps reuse their prime's agents, and so their grants).
   */
  async agentsOf(t: Record<string, unknown> & { kind: string; rate: number }, coupled: boolean, name: (shard: number | null, j: number) => string, minPerShard = 1) {
    const out: Array<{ agent: string; rate: number; extra: Record<string, unknown> }> = [];
    if (coupled) {
      const nAgents = Math.max(1, Math.ceil(t.rate / (PER_AGENT[t.kind] ?? 10)));
      const part = <T,>(xs: unknown, j: number) => (Array.isArray(xs) ? (xs as T[]).filter((_, i) => i % nAgents === j) : undefined);
      for (let j = 0; j < nAgents; j++) {
        const creds = part<unknown>(t.creds, j);
        const ids = part<number>(t.ids, j);
        out.push({ agent: name(null, j), rate: t.rate / nAgents, extra: { coupled: true, ...(creds ? { creds: creds.slice(0, 1200) } : {}), ...(ids ? { ids } : {}) } });
      }
      return out;
    }
    for (const part of await this.sharesOf(t)) {
      const rate = t.rate * part.share;
      if (!(rate > 0)) continue;
      // `minPerShard` (FIXED_MIN_AGENTS in a fixed step), never more agents than the shard has sessions to split.
      const nAgents = Math.max(1, Math.min(Math.max(minPerShard, Math.ceil(rate / (PER_AGENT[t.kind] ?? 10))), part.ids?.length ?? part.creds?.length ?? Infinity));
      for (let j = 0; j < nAgents; j++) {
        const extra: Record<string, unknown> = { shard: part.shard };
        let r = rate / nAgents;
        if (part.creds) extra.creds = part.creds.filter((_, i) => i % nAgents === j).slice(0, 1200);
        if (part.ids) {
          // The agent's sessions, and a rate in proportion to them: every primed session is asked as often.
          const ids = part.ids.filter((_, i) => i % nAgents === j);
          extra.ids = ids;
          r = (t.rate * ids.length) / (t.ids as number[]).length;
        }
        out.push({ agent: name(part.shard, j), rate: r, extra });
      }
    }
    return out;
  }

  /**
   * One step: every op's agents armed for `startAt`, collected once done; probe deltas around it when local.
   * `coupled`: run 1's shard-agnostic agents (the decoupling test's contrast only).
   */
  async runStep(label: string, ops: Record<string, Record<string, unknown> & { rate: number; kind: string }>, startAt: number, durationMs: number, ramp?: number, o: { coupled?: boolean } = {}) {
    const tasks: any[] = [];
    const byOp: Record<string, string[]> = {};
    let ipSlot = 0;
    for (const [op, t] of Object.entries(ops)) {
      if (!(t.rate > 0)) continue;
      const primeLabel = typeof t.primeLabel === "string" ? t.primeLabel : null;
      const agents = await this.agentsOf(t, !!o.coupled, (shard, j) => (primeLabel ? `${primeLabel}-k${shard}-${j}` : `${label}-${op}-${shard === null ? "c" : `k${shard}`}-${j}-${this.nonce}`), ramp === undefined ? FIXED_MIN_AGENTS : 1);
      for (const [j, a] of agents.entries()) {
        (byOp[op] ??= []).push(a.agent);
        const extra: Record<string, unknown> = { ...a.extra };
        if (typeof t.prefix === "string") extra.prefix = `${t.prefix}-${this.nonce}-${j}`;
        const { ids: _ids, creds: _creds, primeLabel: _p, ...rest } = t;
        tasks.push({ ...this.base(), ...rest, ...extra, rate: a.rate, agent: a.agent, step: label, startAt, durationMs, seed: randomBytes(4).readUInt32LE() || 1, ipBase: (ipSlot++ * 7919 + this.agentSeq++ * 4099) % 131072 });
      }
    }
    const before = await this.probe();
    const armed = await this.lg("/start", { target: this.url, hint: HINT, tasks });
    const bad = armed.results.filter((x) => !x?.armed);
    this.armedUntil = Math.max(this.armedUntil, startAt + durationMs + 5_000);
    if (bad.length) throw new Error(`${label}: ${bad.length} agent(s) not armed: ${JSON.stringify(bad[0]).slice(0, 300)}`);
    const windows = [...(this.st.windows ?? [])].filter((w) => w.label !== label);
    windows.push({ label, op: Object.keys(ops).join("+"), start: startAt, end: startAt + durationMs, ...(ramp !== undefined ? { ramp } : {}) });
    this.save({ windows });
    await sleep(Math.max(0, startAt + durationMs + 4_000 - Date.now()));
    const out: Record<string, any> = {};
    // Every op's agents are collected and summarized before any abort rule is applied, so an aborted step's numbers,
    // and which agent broke a rule, are in the evidence (`abortedSteps`): attempt 1's rW numbers were in the log only.
    const problems: string[] = [];
    for (const [op, agents] of Object.entries(byOp)) {
      let rs: any[] = [];
      for (let i = 0; i < 90; i++) {
        rs = (await this.lg("/collect", { step: label, agents })).results;
        if (rs.every((x) => x !== null)) break;
        await sleep(LOCAL ? 500 : 5_000);
      }
      const named = rs.map((x, i) => ({ agent: agents[i]!, x }));
      const missing = named.filter((a) => a.x === null);
      const failedAgents = named.filter((a) => a.x?.failedAgent);
      const reported = named.filter((a) => a.x !== null && !a.x.failedAgent);
      out[op] = summarize(`${label}:${op}`, op, ops[op]!.rate, startAt, reported.map((a) => a.x), named);
      const s = out[op];
      const skips = Object.entries(s.skippedByShard as Record<string, number>).filter(([, c]) => c > 0);
      say(`${label} ${op}: ${s.ok} ok / ${s.failed} failed / ${s.skipped} skipped / ${s.late} late / ${s.lagged} lagged of ${s.offered} at ${s.rate}/s, p50 ${s.p50} p99 ${s.p99} ms, by shard ${JSON.stringify(s.okByShard)}${skips.length ? `, skipped by shard ${JSON.stringify(Object.fromEntries(skips))}` : ""}${s.grants ? `, ${s.grants} grants` : ""}`, Object.keys(s.errors).length ? s.errors : "", Object.keys(s.failedByTarget ?? {}).length ? { failedByTarget: s.failedByTarget, errorsByMinute: s.errorsByMinute } : "");
      if (missing.length) problems.push(`${label} ${op}: ${missing.length} of ${agents.length} agent(s) never reported (${missing.slice(0, 3).map((a) => a.agent).join(", ")})`);
      if (failedAgents.length) problems.push(`${label} ${op}: ${failedAgents.length} agent(s) failed: ${failedAgents.slice(0, 3).map((a) => `${a.agent} (shard ${a.x.shard ?? "?"}, colo ${a.x.colo ?? "?"}): ${String(a.x.failedAgent).slice(0, 240)}`).join("; ")}`);
      if (s.lagRate > 0.01) problems.push(`${label} ${op}: ${s.lagged} of ${s.offered} ticks sent over 50 ms late by the agents themselves: the step measured the load generator; lagging agent(s): ${laggards(s.agentsDetail)}`);
    }
    if (problems.length) {
      (this.ev.abortedSteps ??= {})[label] = { reasons: problems, ops: out };
      this.flush();
      throw new Error(problems.join("; "));
    }
    // The probe (local): rows and RPCs of every Auth shard during the step, once the queues between shards drained.
    if (before) {
      await sleep(1_500);
      out._probe = probeDelta(before, (await this.probe())!);
    }
    this.knownRows += Object.entries(ops).reduce((a, [op, t]) => a + (ROWS_PER_OP[this.n]?.[op] ?? 0) * t.rate * (durationMs / 1000), 0) + tasks.length * AGENT_ROWS;
    // Per-op rows and Auth requests of a one-operation step (the dry run's probe; remotely the analysis divides
    // Cloudflare's counters by the step's operations).
    if (out._probe && !out._probe.void && Object.keys(byOp).length === 1) {
      const s = Object.values(out).find((v) => v && v.op);
      const okOps = Math.max(1, s.ok);
      out._probe.perOk = { rows: +(out._probe.rowsWritten / okOps).toFixed(3), requests: out._probe.requestsTotal === null ? null : +(out._probe.requestsTotal / okOps).toFixed(3) };
    }
    return out;
  }

  // ---------------------------------------------------------------- the bench routes

  async bench(path: string, body?: unknown): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(`${this.url}/api/auth/_bench/${path}`, { method: body ? "POST" : "GET", headers: { "x-bench-token": adminToken, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
        const j = (await r.json()) as any;
        if (r.status !== 200) throw new Error(`${path} ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
        return j;
      } catch (e) {
        if (attempt >= 4) throw e;
        await sleep(5000 * (attempt + 1));
      }
    }
  }
  /** Local only: every Auth shard's probe totals (null remotely: Cloudflare's counters are read afterwards). */
  async probe(): Promise<Probe | null> {
    if (!LOCAL) return null;
    return (await this.bench("probe")) as Probe;
  }

  // ---------------------------------------------------------------- seeding

  async seed(target: number, cls: UserClass = "here") {
    const key = cls === "here" ? "seeded" : "elsewhere";
    const from = (this.st as Record<string, number>)[key] ?? 0;
    if (from >= target) return null;
    const started = Date.now();
    const before = await this.probe();
    const perShard: Record<string, number> = {};
    const batchMs: number[] = [];
    let imported = 0;
    let skippedRows = 0;
    for (let i = from; i < target; i += PLAN.seedBatch) {
      const count = Math.min(PLAN.seedBatch, target - i);
      const r = await this.bench("seed", { run: this.run, key: seedKey, from: i, count, hash: this.hash, now: Date.now(), cls });
      // One shard's failed import stops the seed (an abort rule), naming the shard(s) and what the others imported.
      if (!r.ok) throw new Error(`seed ${cls} at ${i}: ${r.error}`);
      imported += r.imported?.user ?? 0;
      skippedRows += r.skipped ?? 0;
      // The rows this batch wrote, as the run knows them (item 7 of D-107's slice): Cloudflare's counters lag minutes,
      // so during the seed they read ≈ 0 and only this floor keeps the hard stop on rows actually written.
      this.knownRows += (r.imported?.user ?? 0) * this.seedRowsPer(cls);
      for (const [k, c] of Object.entries(r.perShard as Record<string, number>)) perShard[k] = (perShard[k] ?? 0) + c;
      batchMs.push(r.maxShardMs);
      this.save({ [key]: i + count } as Partial<State>);
      if (((i - from) / PLAN.seedBatch) % 5 === 0) say(`seed ${cls}: ${i + count} / ${target} (slowest shard ${r.maxShardMs} ms)`);
      if (i === from && (INJECT === "seed" || INJECT === "leftover" || INJECT === "sigterm-teardown" || INJECT === "sigterm-twice")) throw new Error("injected fault: a failure mid-seed");
      if (i === from && INJECT === "sigterm") {
        say("injected fault: SIGTERM to this process mid-seed");
        process.kill(process.pid, "SIGTERM");
        await sleep(120_000); // the handler tears down and exits
      }
      // Every 10k users remotely: the counters must not run ahead of what the rows per user predicts.
      // Locally the same check runs on the known rows (`localBudget`), so the dry run records the seed's floor
      // (`seedrows` imports more than the dry plan's scaled stop allows, and is no run: it skips the check).
      if (cls === "here" && phase !== "seedrows" && ((i + count) % 10_000 === 0 || i + count === target)) await this.check(`seeding at ${i + count}`, (target - i - count) * this.rowsPerUser() + this.trafficAhead());
    }
    // A resumed seed may re-send the batch that committed before the crash: the import skips its rows (3 per user).
    if (imported + skippedRows / 3 !== target - from) throw new Error(`seed ${cls}: ${imported} imported and ${skippedRows} rows skipped for ${target - from} users`);
    const out: Ev = { cls, from, to: target, imported, skippedRows, perShard, wallMs: Date.now() - started, slowestBatchMs: Math.max(...batchMs) };
    if (before) {
      await sleep(1_000);
      const d = probeDelta(before, (await this.probe())!);
      out.rowsWritten = d.rowsWritten;
      out.rowsPerUser = +(d.rowsWritten / (target - from)).toFixed(3);
      // Locally the probe counts the seed's rows exactly: they replace the estimate in the floor.
      if (!d.void) this.knownRows += d.rowsWritten - imported * this.seedRowsPer(cls);
      out.rowsPerShard = d.perShard.map((s) => s.rowsWritten);
      out.requests = d.requests;
    }
    (this.ev.seeding ??= []).push(out);
    say(`seeded ${cls} ${from} → ${target}:`, out);
    this.flush();
    return { from, started, ended: Date.now() };
  }
  /**
   * Rows per seeded user for the projections: the measured value (`SEED_ROWS`, evidence/auth-r8-seedrows.json), or the
   * run's own settled counters when they read more. Never less: run 1's N = 8 reading during the run said 2.02 (one
   * shard's seed minute had reached the counters), which would have hidden 86 % of the seed's rows from the projection.
   */
  rowsPerUser(): number {
    // An unsettled reading (`perUser: null`, settledRows' timeout) falls back to the plan's SEED_ROWS, never to 0.
    return Math.max(SEED_ROWS[this.n] ?? SEED_ROWS[8]!, this.ev.rowsPerSeededUser?.at(-1)?.perUser ?? 0);
  }
  /** Rows one imported user of `cls` writes: `rowsPerUser`, or the measured `elsewhere` cost (27.4, rounded up). */
  seedRowsPer(cls: UserClass): number {
    return cls === "here" ? this.rowsPerUser() : ELSEWHERE_ROWS;
  }

  /** The seed's digest: SHA-256 over "i:home:dir" for every seeded user, and the count per home shard. */
  async seedDigest() {
    const lines: string[] = [];
    const perHome: Record<number, number> = {};
    for (let i = 0; i < (this.st.seeded ?? 0); i++) {
      const c = await credsOf(seedKey, this.layout, this.run, i);
      lines.push(`${i}:${c.home}:${c.dir}`);
      perHome[c.home] = (perHome[c.home] ?? 0) + 1;
    }
    return { users: lines.length, perHome, sha256: await sha256(lines.join("\n")) };
  }

  /** A sample of seeded users through the real endpoints; at N > 1 at least one per shard. */
  async verifySample() {
    const ids = new Set<number>([0, (this.st.seeded ?? 1) - 1]);
    const seen = new Set<number>();
    for (let i = 0; i < (this.st.seeded ?? 0) && seen.size < this.n; i++) {
      const c = await credsOf(seedKey, this.layout, this.run, i);
      if (!seen.has(c.home)) {
        seen.add(c.home);
        ids.add(i);
      }
    }
    while (ids.size < Math.max(6, this.n + 2)) ids.add(Math.floor(Math.random() * (this.st.seeded ?? 1)));
    const rows: Ev[] = [];
    let k = 0;
    for (const i of ids) {
      const c = await credsOf(seedKey, this.layout, this.run, i);
      const si = await fetch(`${this.url}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: this.url, "x-bench-ip": `198.19.254.${++k}` }, body: JSON.stringify({ email: c.email, password }) });
      const newSession = si.headers.get("set-auth-token");
      await si.arrayBuffer();
      const gs = await fetch(`${this.url}/api/auth/get-session`, { headers: { authorization: `Bearer ${c.token}`, "x-ember-grant": "none" } });
      const gsBody = (await gs.json().catch(() => null)) as any;
      const tk = await fetch(`${this.url}/api/auth/token`, { headers: { authorization: `Bearer ${c.token}` } });
      const tkBody = (await tk.json().catch(() => null)) as any;
      const lk = await fetch(`${this.url}/api/auth/_bench/lookup`, { headers: { "x-bench-token": adminToken, "x-bench-sid": c.sid } });
      const lkBody = (await lk.json().catch(() => null)) as any;
      const row = {
        home: c.home,
        signIn: si.status,
        newSessionOnHome: !!newSession && shardOf(newSession.split(".")[0], this.n) === c.home,
        getSession: gs.status,
        sameUser: gsBody?.user?.email === c.email && gsBody?.session?.id === c.sid,
        grant: !!gs.headers.get("set-auth-grant"),
        token: tk.status,
        jwtParts: typeof tkBody?.token === "string" ? tkBody.token.split(".").length : 0,
        lookupOnHome: lkBody?.found === true,
      };
      rows.push(row);
      if (row.signIn !== 200 || !row.newSessionOnHome || row.getSession !== 200 || !row.sameUser || !row.grant || row.token !== 200 || row.jwtParts !== 3 || !row.lookupOnHome) throw new Error(`seeded user check failed: ${JSON.stringify(row)}`);
    }
    (this.ev.seedChecks ??= []).push({ at: new Date().toISOString(), users: rows.length, shardsCovered: [...new Set(rows.map((r) => r.home))].length, rows });
    say(`seeded sample ok: ${rows.length} users over ${[...new Set(rows.map((r) => r.home))].length} shard(s)`);
  }

  // ---------------------------------------------------------------- smoke, #413, the measured steps

  /** 5 straight 200s of `/api/auth/ok`, the first contact from the agents' location (placement, see the plan). */
  async ready() {
    let last: unknown = null;
    for (let good = 0, i = 0; good < 5; i++) {
      if (i > (LOCAL ? 20 : 120)) throw new Error(`the target never answered /api/auth/ok: ${redact(JSON.stringify(last)).slice(0, 600)}`);
      const r = await this.relay("/api/auth/ok").catch((e) => ((last = String(e)), null));
      if (r) last = r;
      good = r?.status === 200 ? good + 1 : 0;
      if (i === 0 && r) this.ev.firstContactColo = r.colo;
      await sleep(1000);
    }
    // The Auth DO's own first contact, from the agents' location: `/ok` may be answered without it, and at N = 1 the
    // shard has no location hint (it is placed by its first request). A DO-path `/get-session` of an unknown token
    // reaches the one shard (N = 1) and answers null; at N > 1 every shard has the hint anyway.
    const fake = randomBytes(24).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 32).padEnd(32, "A");
    const first = await this.relay("/api/auth/get-session", { headers: { authorization: `Bearer ${fake}`, "x-ember-grant": "none" } });
    this.ev.firstAuthContact = { status: first.status, colo: first.colo };
    if (first.status !== 200) throw new Error(`the Auth DO's first contact answered ${first.status}`);
    if (!LOCAL) await sleep(15_000);
  }

  async smoke() {
    const ip = "198.19.255.1";
    const u = { email: `bench-${this.run}-smoke@example.com`, password, name: "smoke" };
    const h = { "content-type": "application/json", origin: this.url, "x-bench-ip": ip };
    const up = await fetch(`${this.url}/api/auth/sign-up/email`, { method: "POST", headers: h, body: JSON.stringify(u) });
    await up.arrayBuffer();
    const statuses: number[] = [];
    let session: string | null = null;
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${this.url}/api/auth/sign-in/email`, { method: "POST", headers: h, body: JSON.stringify({ email: u.email, password: u.password }) });
      statuses.push(r.status);
      session ??= r.headers.get("set-auth-token");
      await r.arrayBuffer();
    }
    const tk = await fetch(`${this.url}/api/auth/token`, { headers: { authorization: `Bearer ${session}` } });
    const grant = tk.headers.get("set-auth-grant");
    const jwt = tk.status === 200 ? ((await tk.json()) as any).token : null;
    // The Worker path: the same session's `/token` with its grant (b5), then `/get-session` with it (Q12).
    const tkW = await fetch(`${this.url}/api/auth/token`, { headers: { authorization: `Bearer ${session}`, ...(grant ? { "x-ember-grant": grant } : {}) } });
    await tkW.arrayBuffer();
    const m = await fetch(`${this.url}/api/mutation`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: JSON.stringify({ fn: "bench:check", args: {}, shard: "u:smoke" }) });
    const mb = (await m.json()) as any;
    const status = await this.bench("status");
    const objects: Record<string, number> = {};
    for (const s of status.shards) objects[s.objectId] = s.shard;
    this.save({ objects });
    const out = { signUp: up.status, signIns: statuses, rateLimited: statuses.includes(429), token: tk.status, grant: !!grant, workerToken: tkW.status, jwtParts: typeof jwt === "string" ? jwt.split(".").length : 0, sensitive: { status: m.status, ok: mb.ok, error: mb.error ?? null }, shards: status.n, shardsAnswering: status.shards.filter((s: any) => !s.error).length };
    say("smoke:", out);
    this.ev.smoke = out;
    this.flush();
    if (up.status !== 200 || !session || !jwt || !mb.ok || !grant || tkW.status !== 200) throw new Error(`smoke failed: ${JSON.stringify(out)}`);
    if (!out.rateLimited) throw new Error("smoke: the 4th sign-in from one address was not 429: the rate limiter is not on");
    if (out.shardsAnswering !== this.n || status.n !== this.n) throw new Error(`smoke: ${out.shardsAnswering} of ${this.n} Auth shards answered their status (N = ${status.n})`);
    // First contact of the sensitive step's app shards (not timed): their schema and registration rows.
    // Every check is the smoke user's session, so the Auth shard each one reaches is that user's home (its email's
    // directory shard), whatever app shard runs the mutation.
    const smokeHome = await dirOf(this.layout, u.email);
    // Each app shard once, in order, from the agents' location (relayed: an app shard is placed by its first request).
    // The warm step below draws its 32 calls at random over the 16 shards, which missed 2 in run 1 and in the re-run's
    // attempt 1 (≈ 2 expected): those two booted inside the measured `se` step. Each must answer 200 `ok`, the smoke's
    // own `sensitive` rule.
    const appShards: Record<string, string> = {};
    for (let i = 0; i < SE_SHARDS; i++) {
      const a = await this.relay("/api/mutation", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: { fn: "bench:check", args: {}, shard: `u:${i}` } });
      let ok = false;
      try {
        ok = (JSON.parse(a.body) as { ok?: boolean }).ok === true;
      } catch {}
      appShards[`u:${i}`] = `${a.status}${ok ? " ok" : ""}`;
    }
    this.ev.appShardsFirstContact = appShards;
    say("app shards' first contact:", appShards);
    if (Object.values(appShards).some((x) => x !== "200 ok")) throw new Error(`smoke: an app shard's first sensitive call failed: ${JSON.stringify(appShards)}`);
    const creds = Array.from({ length: SE_SHARDS }, (_, i) => ({ jwt, appShard: `u:${i}`, home: smokeHome }));
    this.ev.warmShards = (await this.runStep("warm-shards", { se: { kind: "sensitive", rate: LOCAL ? 4 : 4, creds, fn: "bench:check" } }, this.nextStart(0, 5_000), LOCAL ? 4_000 : 8_000)).se;
  }

  /** #413: `getAlarm()` around an alarm run on the platform (deployed once, in the N = 1 run; on Miniflare locally). */
  async alarmProbe() {
    const code = readFileSync(ALARM_PROBE, "utf8");
    let url: string;
    if (LOCAL) {
      const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "alarm-probe", modules: [{ type: "ESModule", path: "alarm-probe.js", contents: code }], compatibilityDate: "2026-10-01", durableObjects: { PROBE: { className: "AlarmProbe", useSQLite: true } } }], host: "127.0.0.1", port: 0 } as never));
      this.mf!.alarm = mf;
      url = (await mf.ready).href.replace(/\/$/, "");
      this.localResources.push({ name: this.names.alarm, url });
    } else {
      assertBench(this.names.alarm);
      const meta = { main_module: "index.js", compatibility_date: "2026-10-01", compatibility_flags: [], bindings: [{ type: "durable_object_namespace", name: "PROBE", class_name: "AlarmProbe" }], exports: { AlarmProbe: { type: "durable-object", storage: "sqlite", state: "created" } }, observability: { enabled: false } };
      await cf().call("PUT", `/workers/scripts/${this.names.alarm}`, workerForm(meta as any, code));
      await cf().call("POST", `/workers/scripts/${this.names.alarm}/subdomain`, { enabled: true, previews_enabled: false });
      url = `https://${this.names.alarm}.${subdomain}.workers.dev`;
      for (let i = 0; i < 60; i++) {
        const r = await fetch(`${url}/`).catch(() => null);
        if (r && r.status !== 404 && r.status < 500) break;
        await sleep(2000);
      }
    }
    const t0 = Date.now();
    const r = await fetch(`${url}/probe`);
    const text = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = { notJson: text.slice(0, 500) };
    }
    // Locally `request.cf.colo` is Miniflare's copy of Cloudflare's real `cf` for this machine: its location, dropped.
    // Remotely too: this process calls the probe directly, so its colo is the one nearest this machine (its location).
    if (body && typeof body === "object" && "colo" in body) (body as Record<string, unknown>).colo = null;
    this.ev.alarmProbe = { platform: LOCAL ? "miniflare (workerd)" : "cloudflare", status: r.status, ms: Date.now() - t0, answer: body };
    say(`#413 probe (${this.ev.alarmProbe.platform}): ${r.status} in ${Date.now() - t0} ms`);
    if (!LOCAL) {
      const d = await cf().request("DELETE", `/workers/scripts/${this.names.alarm}?force=true`);
      say(`#413 probe Worker deleted: ${d.success}`);
    }
    this.flush();
  }

  /**
   * The calibration (D-107): the same fixed workload on every Auth shard, one shard after another, in otherwise idle
   * minutes, so Cloudflare's per-object CPU for those minutes (`durableObjectsPeriodicGroups`) is CPU per unit per shard
   * (`auth-r8-analyze.ts`). Remotely it starts at :05 of a minute at least 65 s after the last work and the run waits
   * 65 s after it, so no other work shares a shard's periods with it. Each shard also reports its own colo (its object's
   * `cdn-cgi/trace`; the dry run's are null: no Internet request from Miniflare). The orchestrator's own colo is never
   * asked. It only reports: a slow shard is named in the analysis, never re-drawn (D-107).
   */
  async calibrate(label: string) {
    const cal = (this.ev.calibration ??= {});
    if (cal[label]) return;
    const startAt = LOCAL ? Date.now() : this.nextStart(5, 65_000);
    await sleep(Math.max(0, startAt - Date.now()));
    const t0 = Date.now();
    const shards: Ev[] = [];
    for (let k = 0; k < this.n; k++) {
      const b = await this.bench("burn", { shard: k, units: PLAN.calUnits, calls: PLAN.calCalls });
      // Wall time per unit without the first call, which pays the JIT's warm-up (locally all shards share one isolate,
      // so the first shard measured paid it alone: 1.1–1.25× the others in the first dry run). Cloudflare's CPU counter
      // includes it, ≈ 1 % of 2,000 units.
      // A failed call (`failedAt`, by the shim) costs its sample only; its partial CPU, if any, stays in the periods,
      // so the analysis marks the shard (`failedCalls`) and its CPU per unit as an upper bound.
      const failedAt = (b.failedAt ?? []) as number[];
      const later = (b.callMs as number[]).slice(1);
      const wall = later.reduce((a, x) => a + x, 0);
      if (failedAt.length) say(`calibration ${label}: shard ${k}: ${failedAt.length} of ${PLAN.calCalls} calls failed: ${JSON.stringify(b.errors ?? [])}`);
      shards.push({ shard: k, units: b.units, callMs: b.callMs, failedCalls: failedAt.length, wallMsPerUnit: later.length ? +(wall / (later.length * PLAN.calUnits)).toFixed(4) : null, colo: b.colo ?? null });
    }
    const t1 = Date.now();
    const windows = [...(this.st.windows ?? [])].filter((w) => w.label !== label);
    windows.push({ label, op: "calibrate", start: t0, end: t1 });
    this.save({ windows });
    cal[label] = { startedAt: new Date(t0).toISOString(), endedAt: new Date(t1).toISOString(), unitsPerCall: PLAN.calUnits, calls: PLAN.calCalls, unit: { jsSteps: BURN_JS_STEPS, sqlRows: BURN_SQL_ROWS }, shards };
    say(`calibration ${label}: wall ms per unit by shard ${JSON.stringify(Object.fromEntries(shards.map((x) => [x.shard, x.wallMsPerUnit])))}, colo by shard ${JSON.stringify(Object.fromEntries(shards.map((x) => [x.shard, x.colo])))}`);
    this.flush();
    if (!LOCAL) await sleep(Math.max(0, t1 + 65_000 - Date.now()));
  }

  opTask(op: string, extra: Record<string, unknown> = {}) {
    const users = this.st.seeded ?? PLAN.users;
    const t: Record<string, unknown> & { kind: string; rate: number } = { kind: KIND[op]!, rate: PLAN.rates[op] ?? 0, users, password, admin: adminToken, fn: "bench:check", ...extra };
    if (op === "su") t.prefix = `su${this.n}`;
    return t;
  }

  /** The fixed steps (B1's method: each operation alone at a fixed rate, in its own minutes). */
  async fixedSteps() {
    const steps = (this.ev.steps ??= {});
    const D = PLAN.stepMs;
    for (const op of ["gs", "r", "si", "su", "lk"]) {
      if (steps[op]) continue;
      steps[op] = one(await this.runStep(`s-${op}`, { [op]: this.opTask(op) }, this.nextStart(), D));
      await this.afterStep(`s-${op}`);
    }
    if (!steps.se) {
      const ids = Array.from({ length: PLAN.mint }, () => Math.floor(Math.random() * (this.st.seeded ?? 1)));
      const mintAt = this.nextStart(0, 5_000);
      await sleep(Math.max(0, mintAt - Date.now()));
      const creds = await this.mint("s-mint", ids);
      steps.se = one(await this.runStep("s-se", { se: this.opTask("se", { creds }) }, this.nextStart(), D));
      await this.afterStep("s-se");
    }
    if (!steps.gsW || !steps.rW) {
      // Q12 (D-74) and b5's Worker refresh: sessions primed with a DO-path grant in a minute of their own, then served
      // with it. Each step's agents reuse the names (and so the grants) of the prime's.
      const span = PLAN.prime;
      for (const op of ["gsW", "rW"]) {
        if (steps[op]) continue;
        const primeLabel = `p-${op}-${this.nonce}`;
        const lo = op === "gsW" ? 0 : span;
        // The step's sessions, split by home shard and over the agents as the step will split them (`agentsOf`): the
        // prime's agents are the step's, by name, so each keeps the grants it primed.
        const task = this.opTask(op, { ids: Array.from({ length: span }, (_, i) => lo + i), primeLabel });
        const agents = await this.agentsOf(task, false, (shard, j) => `${primeLabel}-k${shard}-${j}`, FIXED_MIN_AGENTS);
        const primeAt = this.nextStart(0, 5_000);
        await sleep(Math.max(0, primeAt - Date.now()));
        const t0 = Date.now();
        const r = await this.lg("/start", { target: this.url, hint: HINT, tasks: agents.map((a) => ({ ...this.base(), kind: "prime", agent: a.agent, step: primeLabel, ids: a.extra.ids })) });
        const primed = r.results.reduce((a, x) => a + (x?.primed ?? 0), 0);
        say(`${op}: primed ${primed} of ${span} sessions with a DO-path grant (${agents.length} agents)`, r.results.flatMap((x) => Object.entries(x?.errors ?? {})).slice(0, 3));
        if (primed < span * 0.99) throw new Error(`${op}: only ${primed} sessions primed`);
        const windows = [...(this.st.windows ?? [])].filter((w) => w.label !== primeLabel);
        windows.push({ label: primeLabel, op: "prime", start: t0, end: Date.now() });
        this.save({ windows });
        steps[op] = one(await this.runStep(`s-${op}`, { [op]: task }, this.nextStart(), D));
        await this.afterStep(`s-${op}`);
      }
    }
  }
  async afterStep(label: string) {
    this.flush();
    if (!LOCAL) await this.budget(`after ${label}`, this.trafficAhead());
    else this.localBudget(label);
  }

  async mint(label: string, ids: number[]) {
    const t0 = Date.now();
    const parts = Array.from({ length: Math.min(50, ids.length) }, (_, a) => ids.filter((_, i) => i % Math.min(50, ids.length) === a));
    const out = await this.lg("/start", { target: this.url, hint: HINT, tasks: parts.map((p, a) => ({ ...this.base(), kind: "mint", ids: p, agent: `${label}-m${a}-${this.nonce}`, step: label })) });
    const bad = out.results.findIndex((r, a) => r?.kind !== "mint" || !Array.isArray(r.jwts) || r.jwts.length !== parts[a]!.length);
    if (bad >= 0) throw new Error(`${label}: agent m${bad} answered without its JWTs: ${JSON.stringify(out.results[bad]).slice(0, 300)}`);
    const creds: Array<{ jwt: string; appShard: string; home: number }> = [];
    for (const [a, r] of out.results.entries())
      for (const [j, jwt] of (r.jwts as Array<string | null>).entries()) {
        if (typeof jwt !== "string") continue;
        const c = await credsOf(seedKey, this.layout, this.run, parts[a]![j]!);
        creds.push({ jwt, appShard: `u:${creds.length % SE_SHARDS}`, home: c.home });
      }
    say(`${label}: minted ${creds.length} / ${ids.length} JWTs`);
    if (creds.length < ids.length * 0.95) throw new Error(`${label}: ${creds.length} / ${ids.length} JWTs`);
    const windows = [...(this.st.windows ?? [])].filter((w) => w.label !== label);
    windows.push({ label, op: "mint", start: t0, end: Date.now() });
    this.save({ windows });
    return creds;
  }

  /**
   * The `elsewhere` users to seed at N > 1 (D-113): the fewest, from index 0, that put `timingPerShard` of them on every
   * directory shard (their homes, D + 1, then balance too). Derived, so a resume asks for the same count.
   */
  async elsewhereTarget(): Promise<number> {
    const k = PLAN.timingPerShard;
    const per = new Array<number>(this.n).fill(0);
    let full = 0;
    for (let i = 0; i < SCAN_LIMIT; i++) {
      const d = (await homeOf(this.layout, this.run, i, "elsewhere")).dir;
      if (++per[d]! === k) full++;
      if (full === this.n) return i + 1;
    }
    throw new Error(`elsewhere: ${SCAN_LIMIT} emails do not put ${k} on every directory shard (counts ${JSON.stringify(per)})`);
  }

  /**
   * Each class's timing users (D-113), with their shards. N = 1, as before: users 0 … k − 1 of `here` (k = `PLAN.elsewhere`,
   * at most the seeded count) and of `unknown`. N > 1, balanced per directory shard: per class the first
   * `timingPerShard` users of each directory shard in index order, `here` among the seeded users, `elsewhere` among the
   * seeded `elsewhere` users (homes D + 1), `unknown` among the never-created emails; a shard a class cannot fill
   * refuses the step before anything is armed. Each user's pad shard (A18: the one more `credentialHash` a sign-in
   * answered on its directory shard makes; none for `elsewhere`, which is redirected, and none at N = 1).
   */
  async timingUsers(): Promise<{ perShard: number | null; lists: Array<{ cls: UserClass; users: TimingUser[] }> }> {
    const classes: UserClass[] = this.n > 1 ? ["here", "elsewhere", "unknown"] : ["here", "unknown"];
    if (this.n === 1) {
      const users = PLAN.elsewhere;
      const lists = classes.map((cls) => {
        const count = cls === "here" ? Math.min(this.st.seeded ?? 0, users) : users;
        return { cls, users: Array.from({ length: count }, (_, i): TimingUser => ({ i, dir: 0, home: cls === "unknown" ? null : 0, pad: null })) };
      });
      // A class with no user (a state without `seeded`) would time `NaN` emails, an unknown user's path: refused before
      // anything is armed, rather than clamped to a user that may not exist.
      const empty = lists.filter((l) => !l.users.length).map((l) => l.cls);
      if (empty.length) throw new Error(`timing: no seeded user for ${empty.join(", ")} (state: seeded ${this.st.seeded ?? "unset"})`);
      return { perShard: null, lists };
    }
    const k = PLAN.timingPerShard;
    const limit: Record<UserClass, number> = { here: this.st.seeded ?? 0, elsewhere: this.st.elsewhere ?? 0, unknown: SCAN_LIMIT };
    const lists: Array<{ cls: UserClass; users: TimingUser[] }> = [];
    const short: string[] = [];
    for (const cls of classes) {
      const per = new Array<number>(this.n).fill(0);
      const users: TimingUser[] = [];
      for (let i = 0; i < limit[cls] && users.length < k * this.n; i++) {
        const at = await homeOf(this.layout, this.run, i, cls);
        if (per[at.dir]! >= k) continue;
        per[at.dir]!++;
        users.push({ i, dir: at.dir, home: cls === "unknown" ? null : at.home, pad: cls === "elsewhere" ? null : await padShard(this.layout, emailOf(this.run, i, cls), at.dir) });
      }
      if (users.length < k * this.n) short.push(`${cls}: ${per.map((c, d) => (c < k ? `shard ${d} ${c}` : null)).filter(Boolean).join(", ")} of ${k} (of ${limit[cls]} users)`);
      users.sort((a, b) => a.dir - b.dir || a.i - b.i);
      lists.push({ cls, users });
    }
    if (short.length) throw new Error(`timing: a directory shard holds fewer than ${k} users of a class, refused before anything is armed: ${short.join("; ")}`);
    return { perShard: k, lists };
  }

  /**
   * The c4a-11 pairs (D-83): wrong-password sign-ins per class, from an agent near the shards (its clock advances on
   * I/O only) and from this process (µs clock, the public Internet's path). N = 1: registered against unknown.
   * D-113: every class cycles its `timingUsers` (at N > 1 the same number on every directory shard), both vantages the
   * same lists, every user as often; every sample is attributed (`attribution`: per vantage and class, arrays parallel
   * to `samples`: the user `i`, its position in that vantage's order `pos`, `dir`, `home`, `pad`, and `rl`, the shard of
   * its client address's limiter key), and each pair is also tested within directory shards (`stratified`).
   */
  async timing() {
    if (this.ev.timing?.done) return;
    // Every class cycles the same number of users, as the local c4a-11 measurement does and as the plan says (D-83).
    // Before attempt 4, `here` and `unknown` drew 1,000 distinct emails each while `elsewhere` reused its 40 about 25
    // times: the only class with warm rows, and the one attempt 3 found ≈ 10 ms faster.
    const per = PLAN.timingPerClass;
    const { perShard, lists } = await this.timingUsers();
    const uneven = lists.filter((l) => per % l.users.length !== 0);
    if (uneven.length) throw new Error(`timing: ${per} samples per class do not cycle ${uneven.map((l) => `${l.cls}'s ${l.users.length} users`).join(", ")} equally`);
    const classes = lists.map((l) => ({ cls: l.cls, count: l.users.length, ids: l.users.map((u) => u.i) }));
    const userOf = new Map(lists.flatMap((l) => l.users.map((u) => [`${l.cls}:${u.i}`, u] as const)));
    say(`timing users${perShard ? ` (${perShard} per directory shard)` : ""}:`, Object.fromEntries(lists.map((l) => [l.cls, { users: l.users.length, byDir: countBy(l.users.map((u) => u.dir)), byHome: countBy(l.users.map((u) => u.home)) }])));
    const label = "t-agent";
    const startAt = this.nextStart(0, 5_000);
    const before = await this.probe();
    const agentSeed = randomBytes(4).readUInt32LE() || 1;
    const r = await this.lg("/start", { target: this.url, hint: HINT, tasks: [{ ...this.base(), kind: "timing", agent: `${label}-${this.nonce}`, step: label, classes, perClass: per, ipBase: 40_000, seed: agentSeed, startAt, ...(LOCAL ? { chunkMs: TIMING_CHUNK_MS_LOCAL } : {}) }] });
    if (!r.results[0]?.armed) throw new Error(`timing agent not armed: ${JSON.stringify(r.results[0]).slice(0, 200)}`);
    let agent: any = null;
    // The agent runs in chunks (loadgen.ts), so its whole run may pass the 15-minute alarm limit: up to an hour here.
    for (let i = 0; i < 720 && !agent; i++) {
      await sleep(LOCAL ? 1_000 : 5_000);
      agent = (await this.lg("/collect", { step: label, agents: [`${label}-${this.nonce}`] })).results[0];
    }
    if (!agent) throw new Error(`timing agent ${label}-${this.nonce}: no result within the wait (720 polls); a chunk that never re-armed, or a slow loop`);
    if (agent.failedAgent) throw new Error(`timing agent: ${JSON.stringify(agent).slice(0, 300)}`);
    // The agent's own attribution must be the orchestrator's: every sample a listed user, every user as often, each
    // user's shards as derived here. A mismatch is a harness defect, never a timing result.
    for (const { cls, users } of lists) {
      const s = (agent.samples?.[cls] ?? []) as number[];
      const ids = (agent.ids?.[cls] ?? []) as number[];
      const pos = (agent.pos?.[cls] ?? []) as number[];
      if (s.length !== per || ids.length !== per || pos.length !== per) throw new Error(`timing agent: ${cls}: ${s.length} samples, ${ids.length} ids, ${pos.length} positions for ${per}`);
      const times = countBy(ids);
      if (users.some((u) => times[u.i] !== per / users.length) || Object.keys(times).length !== users.length) throw new Error(`timing agent: ${cls}: its users were not each sampled ${per / users.length} times`);
      for (const u of users) {
        const a = agent.placements?.[cls]?.[u.i];
        if (!a || a.dir !== u.dir || a.home !== u.home) throw new Error(`timing agent: ${cls} user ${u.i}: the agent derived ${JSON.stringify(a ?? null)}, this process dir ${u.dir} home ${u.home}`);
      }
    }
    // This process's vantage: the same classes and users, its own random order, addresses from another range.
    const local: Record<string, number[]> = {};
    const localIds: Record<string, number[]> = {};
    const localPos: Record<string, number[]> = {};
    const statuses: Record<string, number> = {};
    const order: Array<{ cls: UserClass; i: number }> = [];
    for (const c of classes) for (let j = 0; j < per; j++) order.push({ cls: c.cls, i: c.ids[j % c.ids.length]! });
    // Fisher–Yates. Until D-110's attempt 2 this was `sort(() => Math.random() - 0.5)`, a biased shuffle: in Bun the
    // classes' mean positions differed by up to ≈ 180 of 3,000 samples, so a drift over this ≈ 30-minute loop could
    // weigh on one class more than another.
    for (let j = order.length - 1; j > 0; j--) {
      const x = Math.floor(Math.random() * (j + 1));
      [order[j], order[x]] = [order[x]!, order[j]!];
    }
    let k = 0;
    for (const { cls, i } of order) {
      const email = emailOf(this.run, i, cls);
      const t = performance.now();
      const res = await fetch(`${this.url}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: this.url, "x-bench-ip": orchestratorIp(k) }, body: JSON.stringify({ email, password: `wrong-${this.nonce}` }) });
      await res.arrayBuffer();
      (local[cls] ??= []).push(+(performance.now() - t).toFixed(3));
      (localIds[cls] ??= []).push(i);
      (localPos[cls] ??= []).push(k++);
      statuses[`${cls} ${res.status}`] = (statuses[`${cls} ${res.status}`] ?? 0) + 1;
    }
    // Per sample: the user's shards (from the lists) and its address's limiter shard (`rl:<ip>|/sign-in/email`, the key
    // `recordPlacements` uses; the agent's `k`-th address is `ipOf(40_000, k)` and its `k` is the sample's position).
    const attribute = async (ids: Record<string, number[]>, pos: Record<string, number[]>, ipAt: (k: number) => string) => {
      const out: Record<string, ClassAttribution> = {};
      for (const { cls } of lists) {
        const us = (ids[cls] ?? []).map((i) => userOf.get(`${cls}:${i}`)!);
        out[cls] = { i: ids[cls] ?? [], pos: pos[cls] ?? [], dir: us.map((u) => u.dir), home: us.map((u) => u.home), pad: us.map((u) => u.pad), rl: await Promise.all((pos[cls] ?? []).map((p) => rlShard(this.layout, ipAt(p)))) };
      }
      return out;
    };
    const attribution = { agent: await attribute(agent.ids, agent.pos, (p) => ipOf(40_000, p)), orchestrator: await attribute(localIds, localPos, orchestratorIp) };
    const tables: Ev = {};
    const stratified: Ev = {};
    for (const [where, samples] of [["agent", agent.samples], ["orchestrator", local]] as const) {
      const s = samples as Record<string, number[]>;
      tables[where] = {
        ...(this.n > 1 ? { elsewhereVsUnknown: pair(s.elsewhere ?? [], s.unknown ?? []), elsewhereVsHere: pair(s.elsewhere ?? [], s.here ?? []) } : {}),
        hereVsUnknown: pair(s.here ?? [], s.unknown ?? []),
        samplesSha256: await sha256(JSON.stringify(s)),
      };
      stratified[where] = stratifiedTables(s, attribution[where]);
    }
    // Samples per directory shard, per class and vantage: the balance as sent.
    const balance = Object.fromEntries((["agent", "orchestrator"] as const).map((where) => [where, Object.fromEntries(lists.map(({ cls }) => [cls, { byDir: countBy(attribution[where][cls]!.dir), byHome: countBy(attribution[where][cls]!.home) }]))]));
    const after = await this.probe();
    // A window for the exceptions' attribution (its wrong-password sign-ins log `Invalid password`/`User not found`):
    // from the agent's alarm, armed 3 s before `startAt` (loadgen.ts), its untimed loop starting at once.
    const windows = [...(this.st.windows ?? [])].filter((w) => w.label !== "timing");
    windows.push({ label: "timing", op: "timing", start: startAt - 3_000, end: Date.now() });
    this.save({ windows });
    const bad = Object.keys({ ...agent.statuses, ...statuses }).filter((k) => !k.endsWith(" 401"));
    this.ev.timing = {
      done: true,
      perClass: per,
      classes: classes.map((c) => c.cls),
      // D-113 (additive: evidence before it has none of these).
      design: perShard ? `balanced: ${perShard} users per class on every directory shard` : "N = 1: users 0 … k − 1 per class",
      usersPerShard: perShard,
      users: Object.fromEntries(lists.map((l) => [l.cls, l.users])),
      agentSeed,
      decides: "stratified.<vantage>.<pair>.byDir (van Elteren within directory shards), p < 0.01",
      agentColo: agent.colo,
      agentChunks: agent.chunks ?? null,
      agentChunkEnds: agent.chunkEnds ?? null,
      agentStatuses: agent.statuses,
      orchestratorStatuses: statuses,
      ...tables,
      stratified,
      balance,
      ...(before && after ? { probe: probeDelta(before, after) } : {}),
      samples: { agent: agent.samples, orchestrator: local },
      attribution,
      ...(bad.length ? { invalid: timingInvalid(bad) } : {}),
    };
    const brief = (t: Ev | null) => (t ? { diffMs: t.diffMs, z: t.z, p: t.p, distinguishable: t.distinguishable } : null);
    const stratBrief = Object.fromEntries(Object.entries(stratified).map(([where, t]) => [where, Object.fromEntries(Object.entries((t ?? {}) as Ev).map(([k, v]) => [k, { byDir: brief(v?.byDir ?? null), ...(v?.byHome ? { byHome: brief(v.byHome) } : {}) }]))]));
    say(`timing pairs (${per} per class), unstratified:`, { agent: tables.agent, orchestrator: tables.orchestrator }, bad.length ? `non-401 answers: ${bad.join(", ")}` : "");
    say("timing pairs, stratified (van Elteren; byDir decides):", stratBrief);
    this.knownRows += classes.length * per * 2 * (ROWS_PER_OP[this.n]?.timing ?? 0);
    this.flush();
    // Not thrown here: a full run fails on it after the ramp (`run`), so the timing guard no longer costs the verdict;
    // the `timing` phase fails on it right after (the same rule).
    if (bad.length) say(`timing pairs invalid: ${this.ev.timing.invalid}; the run fails on it at its end`);
  }

  /** The ramp: Q2's full mix in its proportions, one step per u, until the shards stop keeping up. */
  async ramp(us: number[], mandatory: number[] = []) {
    const pt = (this.ev.ramp ??= { rows: [] as Ev[] });
    let baseP50: number | null = pt.rows[0]?.gsP50 ?? null;
    for (const u of pt.stopped ? [] : us) {
      if (pt.rows.some((r: Ev) => r.u === u)) continue;
      const ops = Object.fromEntries(Object.entries(MIX).map(([op, per]) => [op, { ...this.opTask(op), rate: +(per * u).toFixed(2), ...(op === "su" ? { prefix: `rsu${this.n}u${u}` } : {}) }]));
      const stepRows = Object.entries(ops).reduce((a, [op, t]) => a + (ROWS_PER_OP[this.n]?.[op] ?? 0) * t.rate * (PLAN.rampMs / 1000), 0);
      if (!LOCAL) {
        try {
          await this.budget(`before ramp u=${u}`, stepRows + this.rampAhead(mandatory.length ? mandatory : us, u));
        } catch (e) {
          if (!(e instanceof BudgetStop) || mandatory.includes(u)) throw e;
          say(`ramp u=${u} skipped: it does not fit the budget (${(e as Error).message})`);
          pt.skipped = [...(pt.skipped ?? []), u];
          break;
        }
      }
      const out = await this.runStep(`ramp-${u}`, ops as never, this.nextStart(2), PLAN.rampMs, u);
      const all = Object.entries(out).filter(([k]) => k !== "_probe").map(([, s]) => s);
      const offered = all.reduce((a: number, s: any) => a + s.offered, 0);
      const ok = all.reduce((a: number, s: any) => a + s.ok, 0);
      const failed = all.reduce((a: number, s: any) => a + s.failed, 0);
      const secs = PLAN.rampMs / 1000;
      const p50 = out.gs?.p50 ?? null;
      baseP50 ??= p50;
      // Per shard, over every op of the step (D-107): offered, served, skipped and failed.
      const sumBy = (f: "okByShard" | "offeredByShard" | "skippedByShard" | "failedByShard") => {
        const m: Record<string, number> = {};
        for (const s of all as any[]) for (const [k, c] of Object.entries((s[f] ?? {}) as Record<string, number>)) m[k] = (m[k] ?? 0) + c;
        return m;
      };
      const okByShard = sumBy("okByShard");
      const offeredByShard = sumBy("offeredByShard");
      const skippedByShard = sumBy("skippedByShard");
      const failedByShard = sumBy("failedByShard");
      const servedByShard = Object.fromEntries(Object.entries(offeredByShard).map(([k, c]) => [k, c ? +((okByShard[k] ?? 0) / c).toFixed(4) : null]));
      const row = { u, offeredPerSec: +(offered / secs).toFixed(1), okPerSec: +(ok / secs).toFixed(1), served: offered ? +(ok / offered).toFixed(4) : 0, errorRate: offered ? +(failed / offered).toFixed(4) : 0, gsP50: p50, okByShard, offeredByShard, skippedByShard, failedByShard, servedByShard, ops: out };
      const stop = row.errorRate > 0.01 ? "errors > 1 %" : row.served < SERVED_MIN ? "served < 95 % of the offered load" : baseP50 && p50 && p50 > 5 * baseP50 ? "gs p50 > 5 × the first step's" : null;
      pt.rows.push(row);
      if (stop) pt.stopped = `u=${u}: ${stop}`;
      say(`ramp u=${u}: offered ${row.offeredPerSec}/s, ok ${row.okPerSec}/s (${(row.served * 100).toFixed(1)} %), gs p50 ${p50} ms, by shard ${JSON.stringify(okByShard)}, served by shard ${JSON.stringify(servedByShard)}`);
      this.flush();
      if (stop) {
        say(`ramp stopped at u=${u} (${stop})`);
        break;
      }
    }
    this.flush();
  }
  /** Rows the ramp's steps after `after` will write (only the mandatory ones when there are: the rest is optional). */
  rampAhead(us: number[], after: number) {
    const rest = us.filter((u) => u > after);
    const perU = Object.entries(MIX).reduce((a, [op, per]) => a + (ROWS_PER_OP[this.n]?.[op] ?? 0) * per, 0) * (PLAN.rampMs / 1000);
    return rest.reduce((a, u) => a + perU * u, 0);
  }

  // ---------------------------------------------------------------- the budget

  trafficAhead(): number {
    const done = this.ev.steps ?? {};
    // The `timing` phase (D-113) runs no fixed step and no ramp: only the pairs are ahead of it.
    const fixed = TIMING_ONLY ? 0 : Object.entries(PLAN.rates).filter(([op]) => !done[op]).reduce((a, [op, rate]) => a + (ROWS_PER_OP[this.n]?.[op] ?? 0) * rate * (PLAN.stepMs / 1000), 0);
    const timing = this.ev.timing?.done ? 0 : (this.n > 1 ? 3 : 2) * PLAN.timingPerClass * 2 * (ROWS_PER_OP[this.n]?.timing ?? 0);
    const ramp = TIMING_ONLY ? 0 : this.rampAhead(this.rampPlan().mandatory.length ? this.rampPlan().mandatory : this.rampPlan().us, -1);
    return Math.round(fixed + timing + ramp + 20_000);
  }
  /**
   * The `timing` phase's cost before it starts (D-113), at `spend`'s list prices: rows written (the seed, the
   * `elsewhere` users at twice the minimum the shards need, the pairs, and `trafficAhead`'s 20k margin for the smoke,
   * the sample check, the calibration and the agents), Durable Object requests (≈ 4 per wrong-password sign-in: the
   * directory's `credentialHash`, the pad's or the home's, the limiter's `consume`, `handle`; the seed's imports), the
   * Auth shards' wall time while the pairs run (≈ 0.35 s per sample, every shard held active) and the Worker requests.
   */
  costEstimate() {
    const classes = this.n > 1 ? 3 : 2;
    const samples = classes * PLAN.timingPerClass * 2;
    const elsewhere = this.n > 1 ? 2 * PLAN.timingPerShard * this.n : 0;
    const rows = PLAN.users * this.rowsPerUser() + elsewhere * ELSEWHERE_ROWS + samples * (ROWS_PER_OP[this.n]?.timing ?? 0) + 20_000;
    const doRequests = samples * 4 + Math.ceil(PLAN.users / PLAN.seedBatch) * this.n * 2 + this.n * PLAN.calCalls + 2_000;
    const activeS = this.n * (samples * 0.35 + 600);
    const workerRequests = samples + 2_000;
    const usd = rows / 1e6 + doRequests * 0.15e-6 + activeS * 0.125 * 12.5e-6 + workerRequests * 0.3e-6;
    return { rows: Math.round(rows), doRequests, activeS: Math.round(activeS), workerRequests, usd: +usd.toFixed(3), fullRunUsd: 1.03, basis: "list prices as `spend`; the full run's ≈ $1.03 is D-111's draw 2" };
  }
  /** The ramp's steps: N = 1, `rampU`; N > 1, sized from N = 1's evidence (see the plan, "The ramp at N = 8"). */
  rampPlan(): { us: number[]; mandatory: number[]; t1?: number; t1LowerBound?: boolean; uVerdict?: number; draws?: Array<{ file: string; t1: number }> } {
    if (this.n === 1) return { us: PLAN.rampU, mandatory: [] };
    const draws: Array<{ file: string; t1: number; stopped: boolean }> = [];
    for (const n1 of n1Files()) {
      if (!existsSync(n1)) return { us: [], mandatory: [] };
      const ev = JSON.parse(readFileSync(n1, "utf8"));
      const rows = (ev.ramp?.rows ?? []) as Ev[];
      const stopped = !!ev.ramp?.stopped;
      // Remote: every N = 1 ramp must have saturated (else its T1 is only a lower bound and the verdict cannot be
      // decided). The dry run's tiny ramp never saturates: it sizes N = 8's steps from the lower bound, flagged.
      if (!rows.length || (!stopped && !LOCAL)) return { us: [], mandatory: [] };
      draws.push({ file: basename(n1), t1: Math.max(...rows.map((r) => r.okPerSec)), stopped });
    }
    // One draw: its T1 (D-104). Several (D-110): the median (an odd number of them, checked at the flag).
    const sorted = draws.map((d) => d.t1).sort((a, b) => a - b);
    const t1 = sorted[(sorted.length - 1) / 2]!;
    const stopped = draws.every((d) => d.stopped);
    const round = (u: number) => Math.ceil(u / (LOCAL ? 0.001 : 0.05)) * (LOCAL ? 0.001 : 0.05);
    const uVerdict = +round((SCALE_TARGET * t1) / (MIX_SUM * SERVED_MIN)).toFixed(3);
    const uWarm = +round(uVerdict / 3).toFixed(3);
    const uEff = +round((8 * t1) / (MIX_SUM * SERVED_MIN)).toFixed(3);
    return { us: [uWarm, uVerdict, uEff], mandatory: [uWarm, uVerdict], t1, t1LowerBound: !stopped, uVerdict, draws: draws.map(({ file, t1 }) => ({ file, t1 })) };
  }
  /** The hard-stop check: the counters remotely, the probe's rows locally (and the teardown test's injected stop). */
  async check(at: string, ahead: number) {
    if (INJECT === "budget") throw new BudgetStop(`injected fault: the hard stop at ${at}`);
    if (LOCAL) this.localBudget(at);
    else await this.budget(at, ahead);
  }
  localBudget(at: string) {
    // The dry run checks its probe's rows against its own (scaled) hard stop, so the rule's code path runs.
    const rows = Math.round(this.knownRows);
    (this.ev.budget ??= []).push({ at, knownRows: rows, hardRows: PLAN.hardRows });
    if (rows + this.trafficAhead() > PLAN.hardRows - PLAN.marginRows) throw new BudgetStop(`budget at ${at}: ${rows} + ${this.trafficAhead()} ahead > ${PLAN.hardRows - PLAN.marginRows}`);
  }
  async budget(at: string, ahead = 0) {
    const s = await spend(this);
    const rows = Math.max(s.rowsWritten, Math.round(this.knownRows));
    const usd = s.usd + Math.max(0, rows - s.rowsWritten) / 1e6;
    // The hard stop takes max(counters, known): `basis` says which one it was.
    (this.ev.budget ??= []).push({ at, when: new Date().toISOString(), ...s, knownRows: Math.round(this.knownRows), rows, basis: rows > s.rowsWritten ? "known" : "counters", aheadRows: Math.round(ahead) });
    say(`budget at ${at}: ${s.rowsWritten} rows written (counters), ${Math.round(this.knownRows)} known, ${rows} counted (${rows > s.rowsWritten ? "known" : "counters"}), ≈ $${usd.toFixed(2)}; ahead ≈ ${Math.round(ahead)} rows`);
    this.flush();
    if (rows + ahead > PLAN.hardRows - PLAN.marginRows || usd + ahead / 1e6 > PLAN.hardUsd) throw new BudgetStop(`budget at ${at}: ${rows} rows + ${Math.round(ahead)} ahead > ${PLAN.hardRows - PLAN.marginRows} (hard stop ${PLAN.hardRows} less ${PLAN.marginRows}), ≈ $${usd.toFixed(2)}`);
  }

  // ---------------------------------------------------------------- the whole run

  async measure(resume: boolean) {
    this.hash = await defaultHasher.hash(password);
    // The exceptions' fold and scrub on synthetic events (the tail itself needs Cloudflare): recorded, and a dry run
    // whose capture would leak or miscount stops here.
    if (LOCAL) {
      const t = tailSelfTest(redact);
      this.ev.exceptionsSelfTest = { ok: t.ok, checks: t.checks };
      if (!t.ok) throw new Error(`the exceptions' capture failed its self-test: ${JSON.stringify(t.checks)}`);
      // The stratified c4a-11 test on synthetic samples (D-113; also `bun test auth-r8/stats.test.ts`).
      const st = stratifiedSelfTest();
      this.ev.timingStatsSelfTest = st;
      if (!st.ok) throw new Error(`the stratified timing test failed its self-test: ${JSON.stringify(st.checks)}`);
    }
    if (!resume) {
      this.run = randomBytes(3).toString("hex");
      this.save({ run: this.run, session: { start: Date.now() }, seeded: 0, elsewhere: 0, windows: [], timingOnly: TIMING_ONLY });
      this.ev.run = { n: this.n, mode: `${LOCAL ? "dry (Miniflare)" : "remote"}${TIMING_ONLY ? ", timing only (D-113)" : ""}`, timingOnly: TIMING_ONLY, startedAt: new Date().toISOString(), mechanism: MECHANISM, plan: { ...PLAN }, mix: MIX, rowsPerOp: ROWS_PER_OP[this.n] };
      say(`run ${this.run} at N = ${this.n} (${this.ev.run.mode}), ${PLAN.users} users, hard stop ${PLAN.hardRows} rows`);
    } else {
      this.run = this.st.run!;
      if (!!this.st.timingOnly !== TIMING_ONLY) throw new Error(`resume: the state is a ${this.st.timingOnly ? "`timing`" : "`run`"} run's; resume it ${this.st.timingOnly ? "with" : "without"} --timing-only`);
      say(`resume run ${this.run} at N = ${this.n}: ${this.st.seeded} seeded, steps done ${Object.keys(this.ev.steps ?? {}).join(", ") || "none"}`);
    }
    if (TIMING_ONLY) {
      this.ev.costEstimate = this.costEstimate();
      say(`timing only (D-113): estimated cost ≈ $${this.ev.costEstimate.usd} (${this.ev.costEstimate.rows} rows written, ${this.ev.costEstimate.doRequests} DO requests, ${this.ev.costEstimate.activeS} DO active-s), against the full run's ≈ $${this.ev.costEstimate.fullRunUsd}`);
    }
    if (!resume) {
      await this.ready();
      await this.smoke();
      // #413's probe was the N = 1 run's; the timing-only mode does not repeat it.
      if (this.n === 1 && !TIMING_ONLY) await this.alarmProbe();
    }
    await this.calibrate("cal-smoke");
    await this.check("before seeding", PLAN.users * this.rowsPerUser() + this.trafficAhead());
    const seeded = await this.seed(PLAN.users);
    // The timing-only mode does not wait up to 20 minutes for the seed's settled counters: its budget counts the rows
    // it knows it wrote (SEED_ROWS per user), and the post-run analytics have the counters anyway.
    if (seeded && !LOCAL && TIMING_ONLY) (this.ev.rowsPerSeededUser ??= []).push({ from: seeded.from, to: PLAN.users, perUser: null, source: "not read (timing only)" });
    else if (seeded && !LOCAL) {
      const r = await settledRows(this, seeded.started, seeded.ended);
      if (r.settled) {
        const perUser = +(r.rows / (PLAN.users - seeded.from)).toFixed(2);
        (this.ev.rowsPerSeededUser ??= []).push({ from: seeded.from, to: PLAN.users, rows: r.rows, perUser });
        say(`rows per seeded user (Cloudflare's counters): ${perUser}`);
      } else {
        (this.ev.rowsPerSeededUser ??= []).push({ from: seeded.from, to: PLAN.users, rows: r.rows, perUser: null, settled: false });
        say(`rows per seeded user: Cloudflare's counters did not settle within 20 minutes (last read ${r.rows}); the analysis reads them after the run`);
      }
    } else if (seeded) (this.ev.rowsPerSeededUser ??= []).push({ from: seeded.from, to: PLAN.users, perUser: this.ev.seeding?.at(-1)?.rowsPerUser ?? null, source: "probe" });
    // D-113: enough `elsewhere` users that every directory shard holds `timingPerShard` of them.
    if (this.n > 1) await this.seed(await this.elsewhereTarget(), "elsewhere");
    this.ev.seedDigest = await this.seedDigest();
    say("seed digest:", this.ev.seedDigest);
    await this.verifySample();
    this.flush();
    // The teardown test's analytics fault needs a run that succeeded, not a whole one: it stops here.
    if (INJECT === "analytics") return;
    if (TIMING_ONLY) {
      // D-113's timing-focused mode: the pairs alone, then the same end as a full run (its abort rule included).
      await this.timing();
      await this.afterStep("timing");
      this.save({ session: { ...this.st.session!, end: Date.now() } });
      this.ev.finishedAt = new Date().toISOString();
      this.flush();
      if (this.ev.timing?.invalid) throw new Error(this.ev.timing.invalid);
      return;
    }
    if (!this.ev.idle) {
      const startAt = this.nextStart(0);
      const windows = [...(this.st.windows ?? [])].filter((w) => w.label !== "idle");
      windows.push({ label: "idle", op: "idle", start: startAt, end: startAt + PLAN.idleMs });
      this.save({ windows });
      await sleep(Math.max(0, startAt + PLAN.idleMs - Date.now()));
      this.ev.idle = { start: new Date(startAt).toISOString(), ms: PLAN.idleMs };
    }
    await this.fixedSteps();
    await this.timing();
    await this.afterStep("timing");
    const rp = this.rampPlan();
    this.ev.rampPlan = rp;
    if (this.n > 1 && !rp.us.length) throw new Error("N > 1's ramp needs N = 1's evidence with a saturated ramp (run N = 1 first)");
    await this.ramp(rp.us, rp.mandatory);
    await this.calibrate("cal-ramp");
    this.save({ session: { ...this.st.session!, end: Date.now() } });
    this.ev.finishedAt = new Date().toISOString();
    this.flush();
    // The timing abort rule, unchanged in what it rejects, applied once the ramp is recorded (attempt 3 lost its
    // ramp to one 503 out of 6,000 samples: a platform failure answered as #427 answers it).
    if (this.ev.timing?.invalid) throw new Error(this.ev.timing.invalid);
  }
}

/** How far the timing users' scans go (D-113): emails per class tried before a shard that cannot be filled refuses. */
const SCAN_LIMIT = 10_000;
/** Counts per value (shards, users): `{ value: count }`. */
const countBy = (xs: Array<number | null>): Record<string, number> => {
  const m: Record<string, number> = {};
  for (const x of xs) m[String(x)] = (m[String(x)] ?? 0) + 1;
  return m;
};
/** The orchestrator's timing address for its `k`-th sample (198.19.100.0 onwards; the agent's are `ipOf(40_000, k)`). */
const orchestratorIp = (k: number) => `198.19.${100 + ((k >> 8) & 63)}.${k & 255}`;
/**
 * A18's pad shard for a sign-in its directory shard `k` answered itself (`packages/auth/src/shards/route.ts` `pad`): the
 * shard after `k`, keyed by `pad:` + the lowercased email. Null at N = 1 (no pad).
 */
async function padShard(layout: Layout, email: string, k: number): Promise<number | null> {
  if (layout.n === 1) return null;
  return (k + 1 + ((await place(layout.placeKey!, `pad:${JSON.stringify({ email: email.toLowerCase() })}`)) % (layout.n - 1))) % layout.n;
}
/** The shard of a sign-in's limiter bucket for client address `ip` (`rl:<ip>|/sign-in/email`, as `recordPlacements`). */
async function rlShard(layout: Layout, ip: string): Promise<number> {
  return layout.n === 1 ? 0 : (await place(layout.placeKey!, `rl:${ip}|/sign-in/email`)) % layout.n;
}

/** The timing abort rule's reason: a sample that is not a 401 did not time the wrong-password path. */
const timingInvalid = (bad: string[]) => `timing: answers other than 401 (${bad.join(", ")}): the samples are not the wrong-password path`;

/** A one-operation step's evidence: the op's summary with the probe's delta (dry run) beside it. */
const one = (out: Record<string, any>) => ({ ...Object.values(out).find((v) => v && v.op), ...(out._probe ? { probe: out._probe } : {}) });

class BudgetStop extends Error {}

// ------------------------------------------------------------------ the bench app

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
 * \`sensitive: true\`: the Worker checks the caller's session on its Auth shard (\`lookupSession\` by the JWT's sid) before
 * the shard runs it. It writes nothing, so the step's rows are the Auth shards' alone.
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

/**
 * The sample config, plus: the client address from `x-bench-ip` (one per synthetic client, as B1); 30-minute JWTs (one
 * mint covers the `sensitive` step); `ember.refresh.mode: "worker"` (b5's Worker refresh and Q12's Worker
 * `/get-session`, its default with no hooks); and, after c6d, `ember.shards` (adapter.ts).
 */
function authConfig(n: number): string {
  const out = SAMPLE_AUTH_CONFIG.replace(
    "  plugins: [organization()],",
    `  plugins: [organization()],
  // Bench only (docs/spikes/remote/auth-shards-r8.md).
  advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } },
  ember: { ${authConfigEmber({ n, locationHint: HINT })}jwtTtl: "30m", refresh: { mode: "worker" } },`,
  );
  if (out === SAMPLE_AUTH_CONFIG) throw new Error("could not patch the sample auth config");
  return out;
}

// ------------------------------------------------------------------ helpers

type ProbeShard = { shard: number; rowsWritten: number; statements: number; rpc: Record<string, number> };
/** `/_bench/probe`: per Auth shard, rows written and method calls; `stubCalls`, the isolate's calls through the Auth stubs. */
type Probe = { stubCalls: Record<string, number> | null; shards: ProbeShard[] };
/** The bench's own calls (the probe and status routes), never part of a measured operation. */
const BENCH_CALLS = new Set(["benchProbe", "authStatus"]);
function diff(a: Record<string, number> | undefined, b: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const [m, c] of Object.entries(b)) if (!BENCH_CALLS.has(m) && c - (a?.[m] ?? 0)) out[m] = c - (a?.[m] ?? 0);
  return out;
}
function probeDelta(a: Probe, b: Probe) {
  const perShard = b.shards.map((s, k) => ({ shard: s.shard, rowsWritten: s.rowsWritten - (a.shards[k]?.rowsWritten ?? 0), calls: diff(a.shards[k]?.rpc, s.rpc) }));
  // Auth namespace requests: every call through the package's stubs (the Worker's and a shard's to another).
  const requests = b.stubCalls ? diff(a.stubCalls ?? {}, b.stubCalls) : null;
  // A count going backwards is an isolate restart (the probe's counts are in module scope): that delta is void.
  const reset = perShard.some((s) => s.rowsWritten < 0);
  if (reset) say("probe: an Auth shard's count went backwards (an isolate restart): this delta is void");
  return { rowsWritten: perShard.reduce((t, s) => t + s.rowsWritten, 0), requests, requestsTotal: requests ? Object.values(requests).reduce((x, y) => x + y, 0) : null, perShard, ...(reset ? { void: true } : {}) };
}

/** The agents that lagged, worst first: name, shard, colo, lagged ticks, max lag, first lagged tick. */
function laggards(detail: Ev[] = []): string {
  const xs = detail.filter((a) => (a.lagged ?? 0) > 0).sort((a, b) => b.lagged - a.lagged);
  return xs.slice(0, 3).map((a) => `${a.agent} (shard ${a.shard ?? "?"}, colo ${a.colo ?? "?"}: ${a.lagged} lagged, max ${a.maxLagMs} ms, first at ${a.firstLagAt ?? "?"}, alarm ${a.alarmLateMs ?? "?"} ms late)`).join("; ") || "none named";
}

/**
 * One op's evidence: `done`, the results that carry numbers; `named` (when given), every agent by name, the failed and
 * silent ones included, for `agentsDetail`: each agent's shard, colo, counts, lag and timing (D-107's re-run, attempt 1).
 */
function summarize(label: string, op: string, rate: number, startAt: number, done: any[], named?: Array<{ agent: string; x: any }>) {
  const sum = (k: string) => done.reduce((a, x) => a + (x[k] ?? 0), 0);
  const offered = sum("offered");
  const ok = sum("ok");
  const errors: Record<string, number> = {};
  for (const x of done) for (const [k, n] of Object.entries((x.errors ?? {}) as Record<string, number>)) errors[k] = (errors[k] ?? 0) + n;
  const okByMinute: Record<string, number> = {};
  const okByShard: Record<string, number> = {};
  for (const x of done) {
    for (const [m, c] of Object.entries((x.okByMinute ?? {}) as Record<string, number>)) okByMinute[m] = (okByMinute[m] ?? 0) + c;
    for (const [m, c] of Object.entries((x.okByShard ?? {}) as Record<string, number>)) okByShard[m] = (okByShard[m] ?? 0) + c;
  }
  const hist = mergeHist(done.map((x) => x.hist));
  const end = Math.max(startAt + 1, ...done.map((x) => x.endedAt ?? 0));
  // Per shard (D-107): every tick under the shard it targeted, the latency of its completions.
  type Counts = { offered: number; ok: number; failed: number; skipped: number; late: number; hist: Record<string, number> };
  const shardsIn: Record<string, Counts[]> = {};
  for (const x of done) for (const [k, c] of Object.entries((x.byShard ?? {}) as Record<string, Counts>)) (shardsIn[k] ??= []).push(c);
  const byShard: Record<string, { offered: number; ok: number; failed: number; skipped: number; late: number; served: number | null; p50: number | null; p95: number | null; p99: number | null }> = {};
  for (const [k, cs] of Object.entries(shardsIn)) {
    const t = (f: keyof Omit<Counts, "hist">) => cs.reduce((a, c) => a + (c[f] ?? 0), 0);
    const h = mergeHist(cs.map((c) => c.hist));
    byShard[k] = { offered: t("offered"), ok: t("ok"), failed: t("failed"), skipped: t("skipped"), late: t("late"), served: t("offered") ? +(t("ok") / t("offered")).toFixed(4) : null, p50: pctOf(h, 50), p95: pctOf(h, 95), p99: pctOf(h, 99) };
  }
  const flat = (f: "offered" | "skipped" | "failed" | "late") => Object.fromEntries(Object.entries(byShard).map(([k, c]) => [k, c[f]]));
  const iso = (t: unknown) => (typeof t === "number" && t > 0 ? new Date(t).toISOString() : null);
  const agentsDetail = (named ?? done.map((x, i) => ({ agent: `#${i}`, x }))).map(({ agent, x }) =>
    x === null
      ? { agent, reported: false }
      : x.failedAgent
        ? { agent, shard: x.shard ?? null, colo: x.colo ?? null, failedAgent: String(x.failedAgent).slice(0, 300), ...(x.restarted ? { restarted: x.restarted } : {}) }
        : { agent, shard: x.shard ?? null, colo: x.colo ?? null, offered: x.offered, ok: x.ok, skipped: x.skipped, failed: x.failed, late: x.late, lagged: x.lagged, maxLagMs: x.maxLagMs, firstLagAt: iso(x.firstLagAt ?? x.timing?.firstLagAt), lastLagAt: iso(x.lastLagAt ?? x.timing?.lastLagAt), alarmLateMs: x.timing?.alarmLateMs ?? null, loopLateMs: x.timing?.loopLateMs ?? null },
  );
  const lagByShard: Record<string, number> = {};
  for (const x of done) if (x.lagged) lagByShard[String(x.shard ?? "c")] = (lagByShard[String(x.shard ?? "c")] ?? 0) + x.lagged;
  const errorsByMinute: Record<string, number> = {};
  const failedByTarget: Record<string, number> = {};
  for (const x of done) {
    for (const [m, c] of Object.entries((x.errorsByMinute ?? {}) as Record<string, number>)) errorsByMinute[m] = (errorsByMinute[m] ?? 0) + c;
    for (const [m, c] of Object.entries((x.failedByTarget ?? {}) as Record<string, number>)) failedByTarget[m] = (failedByTarget[m] ?? 0) + c;
  }
  return {
    label,
    op,
    rate,
    agents: done.length,
    offered,
    ok,
    failed: sum("failed"),
    // Failures with no shard (a coupled agent's draw that threw): in `failed`, in no `byShard` entry.
    unattributed: sum("unattributed"),
    skipped: sum("skipped"),
    lagged: sum("lagged"),
    late: sum("late"),
    maxLagMs: Math.max(0, ...done.map((x) => x.maxLagMs ?? 0)),
    grants: sum("grants"),
    renewals: sum("renewals"),
    errorRate: offered ? +(sum("failed") / offered).toFixed(4) : 0,
    skipRate: offered ? +(sum("skipped") / offered).toFixed(4) : 0,
    lagRate: offered ? +(sum("lagged") / offered).toFixed(4) : 0,
    opsPerSec: +(ok / (Math.max(1, end - startAt) / 1000)).toFixed(1),
    seeds: done.map((x) => x.seed),
    p50: pctOf(hist, 50),
    p95: pctOf(hist, 95),
    p99: pctOf(hist, 99),
    errors,
    errorsByMinute,
    // `sensitive`: failures per app shard (the app Worker's 1101s are the app shard's RPC, not the session's Auth shard).
    failedByTarget,
    okByMinute,
    okByShard,
    offeredByShard: flat("offered"),
    skippedByShard: flat("skipped"),
    failedByShard: flat("failed"),
    lateByShard: flat("late"),
    lagByShard,
    byShard,
    agentsDetail,
    partitioned: done.every((x) => x.shard !== undefined),
    // Sign-in and sign-up agents' client addresses (`ipOf(base, 0 … used − 1)`): the limiter's placements (`placements`).
    ...(done.some((x) => x.ipUsed) ? { ipRanges: done.filter((x) => x.ipUsed).map((x) => [x.ipBase, x.ipUsed]) } : {}),
    agentColos: [...new Set(done.map((x) => x.colo))].sort(),
    startedAt: new Date(startAt).toISOString(),
    endedAt: new Date(end).toISOString(),
  };
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
}

async function bundleLoadgen(): Promise<string> {
  const out = await esbuild.build({
    entryPoints: [LOADGEN_SRC],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["@freecorps/ember-source", "workerd", "worker", "browser", "import"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    write: false,
    logLevel: "error",
  });
  return out.outputFiles[0]!.text;
}

/**
 * The heavy lock for builds and uploads, with `/tmp/claude-501/heavy.sh`'s exact semantics (the shared helper, which
 * runs `dry`, `seedrows` and `teardown-test` whole: `R8_HEAVY_HELD=1` then skips this): the lock is the directory
 * `/tmp/ember-heavy.lock` with the holder's pid in `pid`; it is stale only when that pid is dead. A directory without a
 * pid is held, not stale (its holder is between `mkdir` and writing the pid), as heavy.sh treats it; retry every 30 s.
 */
async function withHeavyLock<T>(fn: () => Promise<T>): Promise<T> {
  if (process.env.R8_HEAVY_HELD === "1") return fn(); // the caller runs this process under /tmp/claude-501/heavy.sh
  const dir = "/tmp/ember-heavy.lock";
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(`${dir}/pid`, String(process.pid));
      break;
    } catch {
      const pid = Number(existsSync(`${dir}/pid`) ? readFileSync(`${dir}/pid`, "utf8").trim() : "");
      // No pid yet: held (heavy.sh: `[ -n "$p" ] && ! kill -0 "$p"` is the only stale case).
      let alive = !pid;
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

// ------------------------------------------------------------------ Cloudflare (remote phases only)

let token = "";
let tokenAt = 0;
let client: CfClient | null = null;
/** A fresh OAuth token from wrangler (`wrangler auth token` refreshes an expired one). */
function refreshToken() {
  delete process.env.CLOUDFLARE_API_TOKEN;
  token = resolveToken();
  process.env.CLOUDFLARE_API_TOKEN = token;
  tokenAt = Date.now();
}
/**
 * Every API call goes out with the current token, and a 401 refreshes it and retries once. The first remote N = 1
 * attempt (2026-12-14) ended 41 minutes in on a 401 `[10000] Authentication error` between two 20-minute refreshes:
 * the OAuth token expired before the harness's own refresh came due.
 */
const authedFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const go = () => fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), authorization: `Bearer ${token}` } });
  const r = await go();
  if (r.status !== 401) return r;
  // Only a body that can be sent twice is retried (none, or a string): a stream, a FormData or a Request body
  // may already be consumed, so its 401 goes back to the caller as is.
  const body = init?.body;
  if (url instanceof Request || (body !== undefined && body !== null && typeof body !== "string")) return r;
  say("cloudflare answered 401: refreshing the OAuth token and retrying once");
  refreshToken();
  return go();
};
const cf = (): CfClient => {
  if (!client || Date.now() - tokenAt > 10 * 60_000) {
    refreshToken();
    client = new CfClient({ accountId: account, token, fetch: authedFetch as typeof fetch });
  }
  return client;
};
async function connect() {
  token = resolveToken();
  tokenAt = Date.now();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const candidates = ((accounts.result ?? []) as { id: string; name: string }[]).filter((a) => /freecorps/i.test(a.name));
  const picked = candidates.length === 1 ? candidates[0] : null;
  if (!picked) throw new Error(`refusing to pick a Cloudflare account: ${accounts.result?.length ?? 0} visible, ${candidates.length} named FreeCorps`);
  account = picked.id;
  client = new CfClient({ accountId: account, token, fetch: authedFetch as typeof fetch });
  subdomain = ((await cf().request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
  say(`account "${picked.name}"`);
}

async function gql(query: string, variables: Record<string, unknown>) {
  for (let attempt = 0; ; attempt++) {
    cf();
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...variables } }) });
    const j = (await r.json().catch(() => ({ errors: [{ message: `http ${r.status}` }] }))) as any;
    if (!j.errors?.length) return j.data.viewer.accounts[0];
    if (attempt >= 3) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 300)}`);
    if (j.errors.some((e: { code?: number }) => e.code === 10000)) tokenAt = 0;
    await sleep(5000);
  }
}
const minute = (t: number) => new Date(t).toISOString().slice(0, 16) + ":00Z";

/** Per object, at its own stamps: the periodic events (CPU, rows) of the run's namespaces. */
async function periodicEvents(fromMs: number, toMs: number, ns: string[]) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetime_geq:$s,datetime_leq:$e,namespaceId_in:$n}){count sum{cpuTime activeTime rowsRead rowsWritten exceededCpuErrors} dimensions{namespaceId objectId datetime}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), n: ns },
  );
  return (a.durableObjectsPeriodicGroups as any[])
    .map((g) => ({ t: g.dimensions.datetime as string, ns: g.dimensions.namespaceId as string, objectId: g.dimensions.objectId as string, cpuMs: g.sum.cpuTime / 1000, activeMs: g.sum.activeTime / 1000, rowsWritten: g.sum.rowsWritten as number, rowsRead: g.sum.rowsRead as number }))
    .sort((x, y) => x.t.localeCompare(y.t));
}
/**
 * Durable Object invocations per minute, colo, `status` and `type` (D-107: run 1's `errors` were `clientDisconnected` on
 * `jsrpc`, which only these two dimensions tell apart; auth-shards-r8-results.md). A minute's rows sum to what the
 * per-minute, per-colo rows of run 1 held, so the analysis's per-minute sums read both.
 */
async function invocations(fromMs: number, toMs: number, ns: string[]) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:10000,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{namespaceId datetimeMinute coloCode status type}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), n: ns },
  );
  return (a.durableObjectsInvocationsAdaptiveGroups as any[]).map((x) => ({ minute: x.dimensions.datetimeMinute as string, ns: x.dimensions.namespaceId as string, colo: x.dimensions.coloCode as string, status: (x.dimensions.status ?? null) as string | null, type: (x.dimensions.type ?? null) as string | null, requests: x.sum.requests as number, errors: x.sum.errors as number }));
}
/**
 * Worker invocations per minute and `status` (`scriptThrewException` is a 1101), per script: the app's and the load
 * generator's (added after the re-run's attempt 1, whose 1101s the counters never placed).
 */
async function workerInvocations(r: Run, fromMs: number, toMs: number) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:10000,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests errors subrequests} dimensions{datetimeMinute scriptName status}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), w: [r.names.worker, r.names.loadgen] },
  );
  return (a.workersInvocationsAdaptive as any[]).map((x) => ({ minute: x.dimensions.datetimeMinute as string, script: x.dimensions.scriptName === r.names.worker ? "app" : "loadgen", status: x.dimensions.status as string, requests: x.sum.requests as number, errors: x.sum.errors as number }));
}
async function workerRequests(r: Run, fromMs: number, toMs: number) {
  const a = await gql(
    `query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:1000,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{scriptName status}}}}}`,
    { s: new Date(fromMs).toISOString(), e: new Date(toMs).toISOString(), w: [r.names.worker, r.names.loadgen, r.names.alarm] },
  );
  return (a.workersInvocationsAdaptive as any[]).map((x) => ({ script: x.dimensions.scriptName, status: x.dimensions.status, requests: x.sum.requests }));
}
async function namespaces(r: Run) {
  const ns = await cf().call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const mine = ns.filter((n) => [r.names.worker, r.names.loadgen, r.names.alarm].includes(n.script ?? ""));
  r.save({ namespaces: { ...(r.st.namespaces ?? {}), ...Object.fromEntries(mine.map((n) => [`${n.script === r.names.worker ? "" : n.script === r.names.loadgen ? "loadgen:" : "alarm:"}${n.class ?? n.name}`, n.id])) } });
}

/** Rows written and the bill so far, Cloudflare's counters over the run (PLAN §18's list prices, no allowance left). */
async function spend(r: Run) {
  await namespaces(r);
  const ns = Object.values(r.st.namespaces ?? {});
  const from = (r.st.session?.start ?? Date.now()) - 120_000;
  const to = Date.now();
  let rowsWritten = 0;
  let rowsRead = 0;
  let activeS = 0;
  let doRequests = 0;
  for (let t = from; t < to; t += 3 * 3600_000) {
    const ev = await periodicEvents(t, Math.min(to, t + 3 * 3600_000 - 1), ns);
    rowsWritten += ev.reduce((a, e) => a + e.rowsWritten, 0);
    rowsRead += ev.reduce((a, e) => a + e.rowsRead, 0);
    activeS += ev.reduce((a, e) => a + e.activeMs, 0) / 1000;
    doRequests += (await invocations(t, Math.min(to, t + 3 * 3600_000 - 1), ns)).reduce((a, x) => a + x.requests, 0);
  }
  const workerReqs = (await workerRequests(r, from, to)).reduce((a: number, x: any) => a + x.requests, 0);
  const usd = rowsWritten / 1e6 + doRequests * 0.15e-6 + activeS * 0.125 * 12.5e-6 + workerReqs * 0.3e-6 + rowsRead * 0.001e-6;
  return { rowsWritten, rowsRead, doRequests, workerRequests: workerReqs, activeS: Math.round(activeS), usd: +usd.toFixed(3) };
}

/** Rows the Auth shards wrote in [from, to], read until two reads 60 s apart agree and the last period is in. */
async function settledRows(r: Run, fromMs: number, toMs: number) {
  const auth = r.st.namespaces!.Auth!;
  let last = -1;
  for (let i = 0; i < 20; i++) {
    const evs = await periodicEvents(fromMs - 65_000, toMs + 5_000, [auth]);
    const sum = evs.reduce((a, e) => a + e.rowsWritten, 0);
    // Settled: every Auth shard has reported a minute at the seed's end, and the sum held over two reads. Run 1 at N = 8
    // returned while one shard's seed minute alone had arrived (2.02 rows per user instead of 16).
    const late = new Set(evs.filter((e) => Date.parse(e.t) >= toMs - 65_000).map((e) => e.objectId));
    if (late.size >= r.n && sum === last) return { rows: sum, settled: true as const };
    last = sum;
    await sleep(60_000);
  }
  // Not a failure: this number is a statistic (the budget counts the rows the run knows it wrote), and the analysis
  // recomputes it from the post-run analytics (`seedRowsSettled`). The calibrated N = 1 run (2026-12-14) seeded in one
  // 38-s period whose periodic event Cloudflare had not served 20 minutes later; the final read had all 480,000 rows.
  // `last` is the 20th read's sum here (≥ 0): every pass either completes a read and sets it, or throws out of here.
  return { rows: last, settled: false as const };
}

/** Per step and per Auth shard: CPU and rows from the periodic events (the analysis divides by each shard's ops). */
async function analyticsPhase(r: Run) {
  const ws = r.st.windows ?? [];
  const authNs = r.st.namespaces?.Auth;
  if (!authNs || !ws.length) throw new Error("no state for analytics");
  const from = Math.min(...ws.map((w) => w.start)) - 120_000;
  const to = Math.max(...ws.map((w) => w.end)) + 180_000;
  const events: Awaited<ReturnType<typeof periodicEvents>> = [];
  const inv: Awaited<ReturnType<typeof invocations>> = [];
  for (let t = from; t < to; t += 3 * 3600_000) {
    events.push(...(await periodicEvents(t, Math.min(to, t + 3 * 3600_000 - 1), Object.values(r.st.namespaces!))));
    inv.push(...(await invocations(t, Math.min(to, t + 3 * 3600_000), [authNs])));
  }
  const objects = r.st.objects ?? {};
  const nsName = Object.fromEntries(Object.entries(r.st.namespaces!).map(([k, v]) => [v, k]));
  // The other namespaces' invocations by status and type (the app's Shard, System, the load generator's Agents: an
  // Agent alarm that did not end `success` is the restart attempt 1 could not name), and the Workers' per minute.
  // Each in its own try: they are diagnostics, the analysis does not need them.
  const otherNs = Object.values(r.st.namespaces!).filter((x) => x !== authNs);
  const otherInv: Array<Record<string, unknown>> = [];
  let workerInv: unknown;
  try {
    for (let t = from; t < to; t += 3 * 3600_000) otherInv.push(...(await invocations(t, Math.min(to, t + 3 * 3600_000), otherNs)).map(({ ns, ...x }) => ({ ns: nsName[ns] ?? ns, ...x })));
  } catch (e) {
    otherInv.push({ error: redact((e as Error).message).slice(0, 300) });
  }
  try {
    workerInv = await workerInvocations(r, from, to);
  } catch (e) {
    workerInv = { error: redact((e as Error).message).slice(0, 300) };
  }
  r.ev.analytics = {
    readAt: new Date().toISOString(),
    // Auth shards' events by shard index (the status route's object ids); other namespaces summed per minute.
    authEvents: events.filter((e) => e.ns === authNs).map(({ ns: _n, objectId, ...e }) => ({ shard: objects[objectId] ?? null, ...e })),
    otherNamespaces: events.filter((e) => e.ns !== authNs).map(({ objectId: _o, ...e }) => ({ ...e, ns: nsName[e.ns] ?? e.ns })),
    authInvocations: inv.map(({ ns: _n, ...x }) => x),
    otherInvocations: otherInv,
    workerInvocations: workerInv,
    windows: ws.map((w) => ({ label: w.label, op: w.op, start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(), ...(w.ramp !== undefined ? { ramp: w.ramp } : {}) })),
    totals: await spend(r).catch((e) => ({ error: (e as Error).message })),
  };
  r.flush();
  say("analytics read:", { events: events.length, totals: r.ev.analytics.totals });
}

async function inventory() {
  const scripts = (await cf().call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id);
  const queues: string[] = [];
  for (let page = 1; ; page++) {
    const q = await cf().request<any[]>("GET", `/queues?per_page=500&page=${page}`);
    queues.push(...(q.result ?? []).map((x: any) => x.queue_name));
    if (page >= ((q as any).result_info?.total_pages ?? 1)) break;
  }
  const r2 = ((await cf().request<any>("GET", "/r2/buckets?per_page=1000")).result?.buckets ?? []).map((b: any) => b.name as string);
  const d1 = (await cf().call<Array<{ name: string }>>("GET", "/d1/database?per_page=100")).map((d) => d.name);
  const kv = (await cf().call<Array<{ title: string }>>("GET", "/storage/kv/namespaces?per_page=100")).map((k) => k.title);
  const ns = await cf().call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  const bench = (n: string) => n.startsWith("ember-bench-");
  return {
    totals: { workers: scripts.length, queues: queues.length, r2Buckets: r2.length, d1: d1.length, kv: kv.length, doNamespaces: ns.length },
    emberBench: { workers: scripts.filter(bench), queues: queues.filter(bench), r2Buckets: r2.filter(bench), d1: d1.filter(bench), kv: kv.filter(bench), doNamespaces: ns.filter((n) => bench(n.script ?? "") || bench(n.name)).map((n) => `${n.script ?? ""}:${n.name}`) },
  };
}

/** Deletes the run's Cloudflare resources: `ember destroy`, then each Worker by name (only `ember-bench-*` names). */
async function cloudflareDestroy(r: Run): Promise<string[]> {
  const lines: string[] = [];
  if (existsSync(join(r.names.root, "ember.json"))) {
    try {
      await destroy(loadProject(r.names.root), { env: r.names.env, yes: true, token: (cf(), token), registryName: r.names.registry, log: (l) => (lines.push(redact(l)), say(`  destroy ${l}`)) });
    } catch (e) {
      lines.push(`ember destroy failed: ${redact((e as Error).message)}`);
      say(`ember destroy failed (${(e as Error).message}); deleting by name`);
    }
  }
  for (const w of [r.names.worker, r.names.loadgen, r.names.alarm]) {
    assertBench(w);
    try {
      const d = await cf().request("DELETE", `/workers/scripts/${w}?force=true`);
      lines.push(`DELETE ${w}: ${d.success ? "deleted" : `${(d.errors as any)?.[0]?.code ?? d.status} (already gone)`}`);
    } catch (e) {
      lines.push(`DELETE ${w} FAILED: ${redact((e as Error).message)}`);
    }
    say(lines.at(-1)!);
  }
  return lines;
}

// ------------------------------------------------------------------ the keyed placements (D-107)

/**
 * The placements a post-mortem needs K_place for, computed before the key file is deleted (run 1's could not be
 * recomputed: `finish` had deleted the key). Counts per shard and SHA-256 digests only; never the key, an email or
 * an address:
 * - `home` and `pad`: per seeded user, its home (its email's directory shard) and A18's pad target for its sign-in
 *   (`packages/auth/src/shards/route.ts` `pad`: the shard after the answering one, keyed by `pad:` + the email);
 * - `limiter`: per sign-in and sign-up step, the shards of the client addresses the agents used (`place("rl:" + key)`,
 *   `shards/rate-limit.ts`, the key Better Auth 1.7's `createRateLimitKey(ip, path)` makes: `<ip>|<path>`);
 * - `fixed`: the run's fixed keys: the smoke user (directory, pad) and address, the sample check's addresses, the
 *   timing pairs' addresses (both vantages);
 * - `sha256`: over every `i:home:pad` line, then every limiter line, so a holder of the key can check a recomputation.
 * At N = 1 nothing is keyed.
 */
async function recordPlacements(r: Run): Promise<void> {
  if (r.n === 1) {
    r.ev.placements = { n: 1, keyed: false };
    return;
  }
  if (!r.placeKey && existsSync(r.names.placeKeyOut)) {
    r.placeKey = placeKeyAfterDeploy({ n: r.n, placeKeyOut: r.names.placeKeyOut, readFile: (p) => readFileSync(p, "utf8") });
    if (r.placeKey) learnt.push(r.placeKey);
  }
  r.run ||= r.st.run ?? "";
  if (!r.placeKey || !r.run) {
    r.ev.placements = { n: r.n, skipped: !r.placeKey ? "no place key (nothing deployed)" : "no run (nothing seeded)" };
    return;
  }
  const layout = await layoutOf(r.n, r.placeKey);
  const K = layout.placeKey!;
  const n = r.n;
  const count = (xs: number[]) => {
    const m: Record<number, number> = {};
    for (const x of xs) m[x] = (m[x] ?? 0) + 1;
    return m;
  };
  const dirOfEmail = async (email: string) => (await place(K, "email:" + email.toLowerCase())) % n;
  const padOf = async (email: string, k: number) => (k + 1 + ((await place(K, `pad:${JSON.stringify({ email: email.toLowerCase() })}`)) % (n - 1))) % n;
  const rlOf = async (ip: string, path: string) => (await place(K, `rl:${ip}|${path}`)) % n;
  const users = r.st.seeded ?? 0;
  const lines: string[] = [];
  const homes: number[] = [];
  const pads: number[] = [];
  for (let i = 0; i < users; i++) {
    const email = emailOf(r.run, i);
    const home = await dirOfEmail(email);
    const pad = await padOf(email, home);
    homes.push(home);
    pads.push(pad);
    lines.push(`${i}:${home}:${pad}`);
  }
  // The limiter: each sign-in and sign-up step's addresses, agent by agent (`ipRanges`: base and addresses used).
  const limiter: Record<string, Record<number, number>> = {};
  const steps: Array<[string, Ev]> = [...Object.entries((r.ev.steps ?? {}) as Record<string, Ev>).map(([op, x]) => [`s-${op}`, x] as [string, Ev]), ...((r.ev.ramp?.rows ?? []) as Ev[]).flatMap((row) => Object.entries(row.ops ?? {}).filter(([op]) => op !== "_probe").map(([op, x]) => [`ramp-${row.u}:${op}`, x as Ev] as [string, Ev]))];
  for (const [label, x] of steps) {
    if (!x?.ipRanges || !(x.op === "si" || x.op === "su")) continue;
    const path = x.op === "si" ? "/sign-in/email" : "/sign-up/email";
    const shards: number[] = [];
    for (const [base, used] of x.ipRanges as Array<[number, number]>) for (let k = 0; k < used; k++) shards.push(await rlOf(ipOf(base, k), path));
    limiter[label] = count(shards);
    lines.push(`rl:${label}:${shards.join(",")}`);
  }
  const smokeEmail = `bench-${r.run}-smoke@example.com`;
  const smokeDir = await dirOfEmail(smokeEmail);
  const sampleAddresses = ((r.ev.seedChecks ?? []) as Ev[]).reduce((a, c) => a + (c.users ?? 0), 0);
  const timingSent = r.ev.timing?.done ? (r.ev.timing.classes?.length ?? 0) * (r.ev.timing.perClass ?? 0) : 0;
  const fixed = {
    smokeUser: { dir: smokeDir, pad: await padOf(smokeEmail, smokeDir) },
    smokeAddress: { signUp: await rlOf("198.19.255.1", "/sign-up/email"), signIn: await rlOf("198.19.255.1", "/sign-in/email") },
    sampleAddresses: count(await Promise.all(Array.from({ length: sampleAddresses }, (_, k) => rlOf(`198.19.254.${k + 1}`, "/sign-in/email")))),
    timingAgentAddresses: count(await Promise.all(Array.from({ length: timingSent }, (_, k) => rlOf(ipOf(40_000, k), "/sign-in/email")))),
    timingOrchestratorAddresses: count(await Promise.all(Array.from({ length: timingSent }, (_, k) => rlOf(orchestratorIp(k), "/sign-in/email")))),
  };
  r.ev.placements = { n, users, home: count(homes), pad: count(pads), limiter, fixed, sha256: await sha256(lines.join("\n")), at: new Date().toISOString() };
  say("placements recorded:", { home: r.ev.placements.home, pad: r.ev.placements.pad, limiterSteps: Object.keys(limiter).length });
}

// ------------------------------------------------------------------ the one end of every run

type Inventory = { totals: Record<string, number>; emberBench: Record<string, string[]> };
/** Where a run's resources live: Cloudflare (remote) or this machine's Miniflares (the dry run's fake account). */
interface Account {
  kind: "cloudflare" | "miniflare";
  /** The account's `ember-bench-*` resources (remote: every kind the deploy could create; local: the live Miniflares). */
  inventory(r: Run): Promise<Inventory>;
  /** Deletes the run's resources; answers its log. */
  destroy(r: Run): Promise<string[]>;
  /** Reads the counters after the run (remote: Cloudflare's, 3 min after the last step; local: the probe's totals). */
  analytics(r: Run): Promise<void>;
}
const cloudflareAccount: Account = {
  kind: "cloudflare",
  inventory: () => inventory(),
  destroy: (r) => cloudflareDestroy(r),
  async analytics(r) {
    await sleep(180_000);
    await analyticsPhase(r);
  },
};
/** A Miniflare is a live resource while its URL answers anything (the loadgen answers 401 without its token). */
async function answers(url: string): Promise<boolean> {
  try {
    await (await fetch(url, { signal: AbortSignal.timeout(2_000) })).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}
const miniflareAccount: Account = {
  kind: "miniflare",
  async inventory(r) {
    const live: string[] = [];
    for (const x of r.resources()) if (await answers(x.url)) live.push(x.name);
    return { totals: { workers: live.length }, emberBench: { workers: live } };
  },
  async destroy(r) {
    // The teardown test's signals during the teardown: one SIGTERM (the teardown must run to its end, once), or two
    // (the second forces the exit). The pauses let the handler run while this teardown is in progress.
    if (INJECT === "sigterm-teardown" || INJECT === "sigterm-twice") {
      say("injected fault: SIGTERM during the teardown");
      process.kill(process.pid, "SIGTERM");
      await sleep(500);
      if (INJECT === "sigterm-twice") {
        say("injected fault: a second SIGTERM during the teardown");
        process.kill(process.pid, "SIGTERM");
        await sleep(120_000); // the handler forces the exit
      }
    }
    // The teardown test's leftover: the load generator is left running (the process's exit hook stops it later).
    if (INJECT === "leftover") {
      await r.mf?.app.dispose();
      await r.mf?.alarm?.dispose();
      return ["injected fault: the load generator left running"];
    }
    await r.stopLocal();
    return [`stopped ${r.resources().map((x) => x.name).join(", ") || "nothing (none had started)"}`];
  },
  async analytics(r) {
    if (INJECT === "analytics") throw new Error("injected fault: the analytics read failed");
    const p = r.mf ? await r.probe() : null;
    r.ev.analytics = { readAt: new Date().toISOString(), probeTotals: p ? { stubCalls: p.stubCalls, shards: p.shards.map((s) => ({ shard: s.shard, rowsWritten: s.rowsWritten, statements: s.statements })) } : null };
  },
};

// The run's own outcome: the one source for `finish` and the forced exit (a second signal).
function outcomeOf(r: Run): { kind: string; code: number; message: string | null } {
  const message = (x: unknown) => redact(String((x as Error)?.message ?? x)).slice(0, 300);
  const sig = r.ev.signal?.signal as (typeof SIGNALS)[number] | undefined;
  const failure = r.endFailure;
  if (sig && r.ev.signal?.during === "run") return { kind: "signal", code: SIGNAL_EXIT[sig], message: `${sig}` };
  if (failure instanceof BudgetStop) return { kind: "budgetStop", code: 2, message: message(failure) };
  if (failure) return { kind: "failure", code: 1, message: message(failure) };
  if (r.ev.analyticsFailure) return { kind: "analyticsFailure", code: 1, message: r.ev.analyticsFailure.reason ?? null };
  return { kind: "ok", code: 0, message: null };
}

/**
 * The end of every run (D-66's "teardown on every end", the plan's abort rules): the analytics in their own try, then
 * the teardown and its verification in theirs. Never throws. Exit code: 0 clean; 1 a failure (the run's or the
 * analytics'); 2 the hard stop; 3 anything left after the teardown, whatever else happened (loud: the names).
 */
async function finish(r: Run, account: Account, failure: unknown, o: { analytics: boolean } = { analytics: true }): Promise<number> {
  r.endFailure = failure; // what `outcomeOf` reads, here and on a forced exit
  r.teardownRuns++; // the teardown test checks it is 1 whatever signals arrived
  r.tearingDown = true;
  if (r.armedUntil > Date.now()) {
    say(`waiting ${Math.ceil((r.armedUntil - Date.now()) / 1000)} s for the armed step's agents to finish`);
    await sleep(r.armedUntil - Date.now());
  }
  let analyticsFailed = false;
  if (o.analytics) {
    try {
      await account.analytics(r);
    } catch (e) {
      analyticsFailed = true;
      r.ev.analyticsFailure = { reason: redact(String((e as Error).message ?? e)).slice(0, 500), at: new Date().toISOString() };
      say(`ANALYTICS FAILED (the teardown runs anyway): ${(e as Error).message}`);
    }
  }
  // The exceptions' capture, stopped after the analytics' 3 minutes (the last step's late events are in) and before the
  // teardown deletes the scripts: in its own try, the teardown runs anyway.
  try {
    const windows = (r.st.windows ?? []).map((w) => ({ label: w.label, start: w.start, end: w.end }));
    if (r.tail) r.ev.exceptions = await r.tail.stop(windows);
    else if (r.localTail) r.ev.exceptions = { ...r.localTail, stoppedAt: new Date().toISOString(), byWindow: byWindow(r.localTail, windows) };
    if (r.ev.exceptions) say("exceptions captured:", { source: r.ev.exceptions.source, events: r.ev.exceptions.events, messages: Object.keys(r.ev.exceptions.messages).length, problems: r.ev.exceptions.problems.length, byWindow: r.ev.exceptions.byWindow });
  } catch (e) {
    r.ev.exceptionsFailure = { reason: redact(String((e as Error).message ?? e)).slice(0, 300) };
  }
  // The keyed placements, while the key is still here (D-107): in their own try, the teardown runs anyway.
  try {
    await recordPlacements(r);
  } catch (e) {
    r.ev.placementsFailure = { reason: redact(String((e as Error).message ?? e)).slice(0, 300) };
    say(`placements failed (the place key is kept for a later \`placements --n ${r.n}\`): ${(e as Error).message}`);
  }
  let before: Inventory | null = null;
  let after: Inventory | null = null;
  let log: string[] = [];
  let error: string | null = null;
  try {
    before = await account.inventory(r);
    say("inventory before teardown (ember-bench-*):", before.emberBench);
  } catch (e) {
    error = `inventory before: ${(e as Error).message}`;
  }
  try {
    log = await account.destroy(r);
  } catch (e) {
    error = `${error ? error + "; " : ""}destroy: ${(e as Error).message}`;
    say(`TEARDOWN STEP FAILED: ${(e as Error).stack ?? e}`);
  }
  let left: string[];
  try {
    after = await account.inventory(r);
    left = Object.values(after.emberBench).flat();
  } catch (e) {
    left = [`unknown: the inventory after the teardown failed (${(e as Error).message})`];
  }
  r.ev.teardown = { account: account.kind, at: new Date().toISOString(), log, inventoryBefore: before, inventoryAfter: after, left, verified: left.length === 0, ...(error ? { error: redact(error) } : {}) };
  // The run's own outcome, whatever the teardown did: a leftover takes the exit code (3), never the outcome's record.
  // A signal is read here, after the teardown: one that arrived during it still sets the exit (3 > the signal > the
  // rest); `outcomeOf` makes it the outcome only when it ended the run.
  const sig = r.ev.signal?.signal as (typeof SIGNALS)[number] | undefined;
  const sigEndedRun = !!sig && r.ev.signal?.during === "run";
  const outcome = outcomeOf(r);
  r.ev.outcome = outcome;
  if (left.length) {
    const own = `the run's own outcome: ${outcome.kind}${outcome.message ? ` (${outcome.message})` : ""}, exit ${outcome.code} without the leftover`;
    say(`!!! TEARDOWN INCOMPLETE: ${left.join(", ")} REMAIN; ${own}. Delete them by hand (\`destroy --n ${r.n}\` retries) and list the account again.`);
    console.error(`TEARDOWN INCOMPLETE: ${left.join(", ")}\n${own}`);
  } else say(`teardown verified: no ember-bench-* resource remains (${account.kind}); outcome ${outcome.kind}`);
  if (!left.length) {
    rmSync(r.names.root, { recursive: true, force: true });
    // The key goes only once its placements are in the evidence (else `placements --n` recomputes them later).
    if (r.ev.placements) rmSync(r.names.placeKeyOut, { force: true });
    else if (existsSync(r.names.placeKeyOut)) say(`the place key is kept (mode 0600, gitignored state) until \`placements --n ${r.n}\` records the placements`);
  }
  // Precedence (the plan's "Reproduce"): 3 (a leftover) > the signal's 130/143/129 > 2 (the hard stop) > 1 > 0.
  const code = left.length ? 3 : sig ? SIGNAL_EXIT[sig] : outcome.code;
  if (sig && !sigEndedRun) say(`${sig} arrived during the teardown, which ran to its end: exit ${code} (the run's own outcome: ${outcome.kind})`);
  r.ev.exit = { code, failure: failure ? redact(String((failure as Error)?.message ?? failure)).slice(0, 300) : null, analyticsFailed };
  try {
    r.flush();
  } catch (e) {
    console.error(`could not write the evidence: ${(e as Error).message}`);
  }
  // The teardown test's child reports to its parent: the exit, the teardown, and every resource it created.
  if (process.env.R8_RESULT) writeFileSync(process.env.R8_RESULT, JSON.stringify({ inject: INJECT ?? null, code, failure: r.ev.exit.failure, analyticsFailed, outcome, signal: r.ev.signal ?? null, teardown: r.ev.teardown, teardownRuns: r.teardownRuns, resources: r.resources() }));
  return code;
}

/**
 * Runs `body` with the one end: `finish` runs after it whatever it did (returned, threw, the hard stop), and on SIGINT,
 * SIGTERM or SIGHUP. `finish` runs once and is never interrupted by a first signal:
 * - a signal during the run starts the teardown (the run's outcome is then that signal);
 * - a signal during the teardown starts nothing: it is recorded, and the teardown runs to its end;
 * either way the exit follows the precedence, 3 (a leftover) > the signal's 130/143/129 > the rest.
 * A second signal of the same kind forces the exit at once, logged "teardown interrupted: verify the account by hand",
 * recorded as `forcedExit` beside the run's own `outcome` (`outcomeOf`, as `finish` records it), with exit 3: the account was not verified, which is what 3 means (the signal's own code would say it was).
 */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const SIGNAL_EXIT: Record<(typeof SIGNALS)[number], number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

async function runWithTeardown(r: Run, account: Account, body: () => Promise<void>): Promise<number> {
  let ending: Promise<number> | null = null;
  const end = (failure: unknown) => (ending ??= finish(r, account, failure));
  const seen: Partial<Record<string, number>> = {};
  const onSignal = (sig: NodeJS.Signals) => {
    seen[sig] = (seen[sig] ?? 0) + 1;
    if (seen[sig]! > 1) {
      // The forced exit: the teardown did not finish, so nothing about the account is known.
      say(`${sig} again: teardown interrupted: verify the account by hand (\`destroy --n ${r.n}\`, then list it)`);
      console.error(`TEARDOWN INTERRUPTED by a second ${sig}: verify the account by hand`);
      // The run's own outcome from the same source as `finish` (a failure stays a failure), beside the forced exit.
      r.ev.outcome = outcomeOf(r);
      r.ev.forcedExit = { signal: sig, at: new Date().toISOString(), code: 3, teardown: r.ev.teardown ?? null };
      r.ev.exit = { code: 3, forced: true };
      try {
        r.flush();
        if (process.env.R8_RESULT) writeFileSync(process.env.R8_RESULT, JSON.stringify({ inject: INJECT ?? null, code: 3, outcome: r.ev.outcome, signal: r.ev.signal ?? null, forcedExit: r.ev.forcedExit, teardown: r.ev.teardown ?? null, teardownRuns: r.teardownRuns, resources: r.resources() }));
      } finally {
        process.exit(3);
      }
    }
    if (r.ev.signal) {
      // Another kind after the first signal: recorded, the first one's code stands.
      (r.ev.laterSignals ??= []).push({ signal: sig, at: new Date().toISOString() });
      return;
    }
    const during = r.tearingDown ? "teardown" : "run";
    r.ev.signal = { signal: sig, at: new Date().toISOString(), during };
    say(during === "run" ? `${sig}: tearing down before exiting` : `${sig} during the teardown: it runs to its end first (a second ${sig} forces the exit)`);
    // During the teardown `end` returns the running one (never a second); `finish` reads the signal before its exit.
    void end(new Error(`signal ${sig}`)).then((code) => process.exit(code));
  };
  // While the run is open the teardown owns the signals. Another module's signal listener is held back (removed as
  // soon as it is added): Miniflare's exit hook, for one, calls `process.exit(143)` synchronously on SIGTERM, which
  // would end the process before the teardown's first await (the teardown test's SIGTERM case caught exactly that).
  // Nothing is lost: `finish` stops every Miniflare itself, which is all that hook does.
  const holdBack = (ev: string | symbol, l: unknown) => {
    if ((SIGNALS as readonly (string | symbol)[]).includes(ev) && l !== onSignal) queueMicrotask(() => process.removeListener(ev as NodeJS.Signals, l as () => void));
  };
  for (const sig of SIGNALS) for (const l of process.listeners(sig)) process.removeListener(sig, l);
  process.on("newListener", holdBack);
  for (const sig of SIGNALS) process.on(sig, onSignal);
  let failure: unknown = null;
  try {
    await body();
  } catch (e) {
    failure = e;
    r.ev[e instanceof BudgetStop ? "budgetStop" : "failure"] = { reason: redact(String((e as Error).message ?? e)).slice(0, 500), at: new Date().toISOString(), seeded: r.st.seeded ?? 0, steps: Object.keys(r.ev.steps ?? {}) };
    say(`${e instanceof BudgetStop ? "HARD STOP" : "FAILED"}: ${(e as Error).stack ?? e}`);
  }
  try {
    return await end(failure);
  } finally {
    process.off("newListener", holdBack);
    for (const sig of SIGNALS) process.off(sig, onSignal);
  }
}

async function remoteDeploy(r: Run, dryRun = false) {
  r.writeProject();
  const lines: string[] = [];
  const started = Date.now();
  const res = await withHeavyLock(() =>
    deploy(loadProject(r.names.root), {
      env: r.names.env,
      adminToken,
      registry: false,
      ...(dryRun ? { dryRun: true } : { token: (cf(), token), wait: { timeoutMs: 180_000 } }),
      message: `auth r8 N=${r.n}`,
      log: (l: string) => {
        lines.push(redact(l));
        say(`  deploy ${l}`);
      },
      ...deployExtras({ n: r.n, placeKeyOut: r.names.placeKeyOut }),
    } as never),
  );
  r.ev.deploy = { ms: Date.now() - started, at: new Date(started).toISOString(), versionId: (res as any)?.versionId ?? null, dryRun, log: lines };
  // A dry-run deploy (the `build` phase) draws no place key: nothing to read back, and no layout to build. `r.url`,
  // `r.layout` and `r.placeKey` stay unset too; `build`, the only dry-run caller, reads none of them.
  if (dryRun) return;
  r.placeKey = placeKeyAfterDeploy({ n: r.n, placeKeyOut: r.names.placeKeyOut, readFile: (p) => readFileSync(p, "utf8") });
  if (r.placeKey) learnt.push(r.placeKey);
  r.layout = await layoutOf(r.n, r.placeKey);
  r.url = `https://${r.names.worker}.${subdomain}.workers.dev`;
}

async function deployLoadgen(r: Run) {
  assertBench(r.names.loadgen);
  const code = await bundleLoadgen();
  const meta = { main_module: "index.js", compatibility_date: "2026-10-01", compatibility_flags: [], bindings: [{ type: "durable_object_namespace", name: "AGENT", class_name: "Agent" }, { type: "secret_text", name: "LOADGEN_TOKEN", text: loadgenToken }], exports: { Agent: { type: "durable-object", storage: "sqlite", state: "created" } }, observability: { enabled: false }, limits: { cpu_ms: 300_000 } };
  await cf().call("PUT", `/workers/scripts/${r.names.loadgen}`, workerForm(meta as any, code));
  await cf().call("POST", `/workers/scripts/${r.names.loadgen}/subdomain`, { enabled: true, previews_enabled: false });
  r.lgUrl = `https://${r.names.loadgen}.${subdomain}.workers.dev`;
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${r.lgUrl}/collect`, { method: "POST", headers: { authorization: `Bearer ${loadgenToken}` }, body: JSON.stringify({ step: "none", agents: [] }) }).catch(() => null);
    if (res?.status === 200) return say("load generator up");
    await sleep(2000);
  }
  throw new Error("load generator not reachable");
}

// ------------------------------------------------------------------ main

async function dryRun() {
  // One N at a time, N = 1 first (N = 8's ramp is sized from it), each on fresh Miniflares, each ending through the
  // same teardown as a remote run (the Miniflares are its account).
  const ns = flag("n") ? [Number(flag("n"))] : [1, 8];
  let code = 0;
  for (const n of ns) {
    const r = new Run(n);
    code = await runWithTeardown(r, miniflareAccount, async () => {
      await r.startLocal();
      await r.measure(false);
    });
    if (code) break;
  }
  flushLog();
  process.exit(code);
}

/**
 * The load generator's decoupling test (D-107), locally: N = 8, one shard made slow by the probe build's knob (its
 * `handle` and `lookupSession` calls one at a time, `serviceMs` each: at most 1000 / serviceMs per second, far below what
 * it is offered, so it saturates by construction), then the same `gs` + `lk` step twice: with the partitioned agents
 * (the harness as it runs now) and with run 1's shard-agnostic agents (`coupled`, the contrast). It passes when, with
 * the partitioned agents, the slow shard skipped ticks (it saturated: the step tested something) and every other shard
 * served every tick it was offered (no skip, failure or late request), and when, with run 1's agents, the other shards
 * skipped too (the coupling this test exists to catch). Both rules are counts, with a margin of orders of magnitude:
 * the slow shard is offered ≈ 3 × what it can serve, and the others ≈ 6 requests per second each, a few ms apiece.
 * The calibration runs before the knob and with it (its units cost `burnFactor` times as much on the slow shard): its
 * wall time per unit is reported per shard, with the shards over 1.4 × the median named, as the analysis names them.
 */
const DECOUPLE = { users: 400, slowShard: 5, serviceMs: 250, burnFactor: 3, rate: 48, stepMs: 12_000 };
async function decouple() {
  const r = new Run(8);
  const code = await runWithTeardown(r, { ...miniflareAccount, analytics: async () => {} }, async () => {
    await r.startLocal();
    r.run = randomBytes(3).toString("hex");
    r.hash = await defaultHasher.hash(password);
    r.ev.run = { n: 8, mode: "decouple (Miniflare)", startedAt: new Date().toISOString(), mechanism: MECHANISM, decouple: DECOUPLE };
    await r.ready();
    await r.seed(DECOUPLE.users);
    r.ev.seedDigest = await r.seedDigest();
    const slow = (serviceMs: number) => r.bench("slow", { shard: DECOUPLE.slowShard, serviceMs, burnFactor: serviceMs ? DECOUPLE.burnFactor : 1 });
    await r.calibrate("cal-even");
    await slow(DECOUPLE.serviceMs);
    await r.calibrate("cal-slow");
    const ops = { gs: { ...r.opTask("gs"), rate: DECOUPLE.rate }, lk: { ...r.opTask("lk"), rate: DECOUPLE.rate } };
    const steps: Record<string, Ev> = {};
    for (const mode of ["partitioned", "coupled"] as const) {
      await slow(DECOUPLE.serviceMs);
      steps[mode] = await r.runStep(`decouple-${mode}`, ops, r.nextStart(), DECOUPLE.stepMs, undefined, { coupled: mode === "coupled" });
      // Off between steps: the calls still queued on the slow shard go through at once, so each step starts clean.
      await slow(0);
    }
    // Per shard, over both ops: offered, ok, skipped, failed, late.
    const perShard = (out: Ev) => {
      const t: Record<string, { offered: number; ok: number; skipped: number; failed: number; late: number }> = {};
      for (const [op, x] of Object.entries(out)) {
        if (op === "_probe") continue;
        for (const [k, c] of Object.entries((x.byShard ?? {}) as Record<string, Ev>)) {
          const a = (t[k] ??= { offered: 0, ok: 0, skipped: 0, failed: 0, late: 0 });
          for (const f of ["offered", "ok", "skipped", "failed", "late"] as const) a[f] += c[f] ?? 0;
        }
      }
      return t;
    };
    const part = perShard(steps.partitioned!);
    const coup = perShard(steps.coupled!);
    const S = String(DECOUPLE.slowShard);
    const others = (t: typeof part) => Object.entries(t).filter(([k]) => k !== S);
    const rules = {
      slowShardSaturated: (part[S]?.skipped ?? 0) > 0,
      othersServedAllOffered: others(part).length === 7 && others(part).every(([, c]) => c.offered > 0 && c.ok === c.offered && c.skipped === 0 && c.failed === 0 && c.late === 0),
      coupledOthersSkipped: others(coup).reduce((a, [, c]) => a + c.skipped, 0) > 0,
    };
    const served = (t: typeof part) => Object.fromEntries(Object.entries(t).map(([k, c]) => [k, c.offered ? +(c.ok / c.offered).toFixed(4) : null]));
    const cal = (label: string) => overMedian(Object.fromEntries(((r.ev.calibration?.[label]?.shards ?? []) as Ev[]).map((x) => [x.shard, x.wallMsPerUnit])));
    r.ev.decouple = {
      slowShard: DECOUPLE.slowShard,
      partitioned: { perShard: part, servedByShard: served(part) },
      coupled: { perShard: coup, servedByShard: served(coup) },
      calibration: { basis: "wall ms per unit (local)", even: cal("cal-even"), slow: cal("cal-slow") },
      rules,
      ok: Object.values(rules).every(Boolean),
    };
    say("decoupling test:", { rules, partitioned: served(part), coupled: served(coup), calibration: r.ev.decouple.calibration });
    r.flush();
    if (!r.ev.decouple.ok) throw new Error(`decoupling test failed: ${JSON.stringify(rules)}`);
  });
  flushLog();
  process.exit(code);
}

/** `placements --n`: the keyed placements from the kept key file (`finish` failed to record them), then the key goes. */
async function placementsPhase() {
  const r = new Run(N);
  await recordPlacements(r);
  r.flush();
  if (r.ev.placements && !r.ev.placements.skipped) {
    rmSync(r.names.placeKeyOut, { force: true });
    say(`placements recorded for N = ${N}; the place key file is deleted`);
  }
}

async function seedRows() {
  // D-103's prerequisite: rows per seeded user through the seed route, N = 1 and 8, the probe (PR #415's) counting.
  // Each N alone: a failure at one is recorded and the other still runs; the file is written either way.
  const users = Number(process.env.SEEDROWS_USERS ?? 4_000);
  const out: Ev = { at: new Date().toISOString(), users, mechanism: MECHANISM, profileSync: false, refreshMode: "worker", rows: {} };
  let failed = false;
  for (const n of [1, 8]) {
    const r = new Run(n);
    const code = await runWithTeardown(r, { ...miniflareAccount, analytics: async () => {} }, async () => {
      await r.startLocal();
      r.run = randomBytes(3).toString("hex");
      r.hash = await defaultHasher.hash(password);
      await r.ready();
      // Warm-up outside the count: every shard booted (Better Auth, migrations, keys) by a first small import.
      await r.seed(8 * n);
      const before = (await r.probe())!;
      const t0 = Date.now();
      await r.seed(8 * n + users);
      await sleep(1_500);
      const d = probeDelta(before, (await r.probe())!);
      out.rows[`n${n}`] = { perUser: +(d.rowsWritten / users).toFixed(3), total: d.rowsWritten, perShard: d.perShard.map((s) => +(s.rowsWritten / users).toFixed(3)), requests: d.requests, wallMs: Date.now() - t0 };
      if (n > 1) {
        const b2 = (await r.probe())!;
        await r.seed(PLAN.elsewhere, "elsewhere");
        await sleep(1_500);
        const d2 = probeDelta(b2, (await r.probe())!);
        out.rows[`n${n}`].elsewherePerUser = +(d2.rowsWritten / PLAN.elsewhere).toFixed(3);
      }
      say(`seed rows at N = ${n}:`, out.rows[`n${n}`]);
    });
    if (code) {
      failed = true;
      out.rows[`n${n}`] = { ...(out.rows[`n${n}`] ?? {}), failed: r.ev.failure?.reason ?? r.ev.teardown?.left ?? `exit ${code}` };
    }
  }
  const file = join(EVIDENCE, "auth-r8-seedrows.json");
  const prev = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Ev[]) : [];
  writeFileSync(file, JSON.stringify([...prev, out], null, 2) + "\n");
  flushLog();
  process.exit(failed ? 1 : 0);
}

/**
 * The teardown's test: one child `dry --n 1 --inject <fault>` per fault, each its own process (the SIGTERM case is a
 * real signal). Each must exit with its fault's code, report its teardown verified (its Miniflares gone), and every
 * resource it listed must no longer answer once it exited.
 */
async function teardownTest() {
  type Want = { exit: number; outcome: string | null; left: number | null; signalDuring?: "run" | "teardown"; interrupted?: true };
  const expected: Record<Fault, Want> = {
    seed: { exit: 1, outcome: "failure", left: 0 },
    budget: { exit: 2, outcome: "budgetStop", left: 0 },
    analytics: { exit: 1, outcome: "analyticsFailure", left: 0 },
    sigterm: { exit: 143, outcome: "signal", left: 0, signalDuring: "run" },
    // A failure whose teardown leaves something: 3 wins the exit, the failure is still the recorded outcome.
    leftover: { exit: 3, outcome: "failure", left: 1 },
    // A SIGTERM during a failed run's teardown: no second teardown, the first runs to its end and is verified; the
    // signal's code wins over the failure's, which stays the recorded outcome.
    "sigterm-teardown": { exit: 143, outcome: "failure", left: 0, signalDuring: "teardown" },
    // A failed run, then two SIGTERMs during its teardown: the second forces the exit before the teardown's verdict,
    // 3 (unverified); both the run's failure (`outcome`) and the forced exit (`forcedExit`) are recorded.
    "sigterm-twice": { exit: 3, outcome: "failure", left: null, signalDuring: "teardown", interrupted: true },
  };
  const cases: Ev[] = [];
  for (const fault of FAULTS) {
    const result = join(TMP, `auth-r8-teardown-${fault}.json`);
    rmSync(result, { force: true });
    say(`fault ${fault}: starting a child dry run at N = 1`);
    const code = await new Promise<number>((ok) => {
      const child = spawn(process.execPath, ["--conditions=@freecorps/ember-source", "run", import.meta.path, "dry", "--n", "1", "--inject", fault], { env: { ...process.env, R8_HEAVY_HELD: "1", R8_RESULT: result }, stdio: ["ignore", "ignore", "inherit"] });
      child.on("exit", (c, sig) => ok(c ?? (sig === "SIGTERM" ? 143 : 1)));
    });
    const rep = existsSync(result) ? (JSON.parse(readFileSync(result, "utf8")) as Ev) : null;
    const after: Array<{ name: string; answers: boolean }> = [];
    for (const x of (rep?.resources ?? []) as Array<{ name: string; url: string }>) after.push({ name: x.name, answers: await answers(x.url) });
    const c = {
      fault,
      exit: code,
      expectedExit: expected[fault].exit,
      outcome: rep?.outcome?.kind ?? null,
      expectedOutcome: expected[fault].outcome,
      outcomeMessage: rep?.outcome?.message ?? null,
      left: rep?.teardown?.left ?? null,
      signal: rep?.signal ? { signal: rep.signal.signal, during: rep.signal.during } : null,
      teardownRuns: rep?.teardownRuns ?? null,
      interrupted: !!rep?.forcedExit,
      forcedExit: rep?.forcedExit ? { signal: rep.forcedExit.signal, code: rep.forcedExit.code } : null,
      failure: rep?.failure ?? null,
      analyticsFailed: rep?.analyticsFailed ?? null,
      teardownRan: !!rep?.teardown,
      teardownVerified: rep?.teardown?.verified === true,
      liveBefore: rep?.teardown?.inventoryBefore?.emberBench?.workers ?? null,
      liveAfter: rep?.teardown?.inventoryAfter?.emberBench?.workers ?? null,
      resourcesAfterExit: after,
    };
    // Every case: its exit; its own outcome recorded; one teardown, whatever signals arrived; the signal (if any) in
    // the phase it arrived in; the teardown verified exactly what was left (none, or the leftover case's one), or, for
    // the forced exit, the interruption recorded; and nothing answers once the child exited.
    const want = expected[fault];
    const ok =
      c.exit === want.exit &&
      c.outcome === want.outcome &&
      c.teardownRuns === 1 &&
      (want.signalDuring ? c.signal?.signal === "SIGTERM" && c.signal.during === want.signalDuring : c.signal === null) &&
      (want.interrupted
        ? c.interrupted && c.forcedExit?.code === 3 && c.forcedExit.signal === "SIGTERM" && !c.teardownRan
        : !c.interrupted && c.teardownRan && c.teardownVerified === (want.left === 0) && (c.liveAfter ?? ["?"]).length === want.left && (c.left ?? ["?"]).length === want.left) &&
      after.length > 0 &&
      after.every((x) => !x.answers);
    cases.push({ ...c, ok });
    say(`fault ${fault}: exit ${code} (expected ${want.exit}), outcome ${c.outcome} (expected ${want.outcome}), signal ${JSON.stringify(c.signal)}, teardown runs ${c.teardownRuns}${c.interrupted ? ", INTERRUPTED (forced)" : ""}, teardown ${c.teardownVerified ? "verified" : "NOT verified"}, live before ${JSON.stringify(c.liveBefore)}, after ${JSON.stringify(c.liveAfter)}, after exit ${JSON.stringify(after)}: ${ok ? "ok" : "FAILED"}`);
  }
  const out = { at: new Date().toISOString(), cases, ok: cases.every((c) => c.ok) };
  writeFileSync(join(EVIDENCE, "auth-r8-dry-teardown.json"), redact(JSON.stringify(out, null, 2)) + "\n");
  flushLog();
  process.exit(out.ok ? 0 : 1);
}

async function remote() {
  await connect();
  const r = new Run(phase === "build" ? Number(flag("n") ?? 8) : N);
  if (phase === "build") {
    // The deploy's dry run writes the project only: it is removed whatever happened.
    try {
      await remoteDeploy(r, true);
      say("dry build ok");
    } finally {
      rmSync(r.names.root, { recursive: true, force: true });
      rmSync(r.names.placeKeyOut, { force: true });
    }
    return;
  }
  if (phase === "destroy") process.exit(await finish(r, cloudflareAccount, null, { analytics: false }));
  if (phase === "analytics") return void (await analyticsPhase(r));
  // `timing` (D-113) starts as `run` does: the same refusals, inventory and deploy; only `run` needs N = 1's evidence.
  const starts = phase === "run" || phase === "timing";
  if (starts && (existsSync(r.names.ev) || existsSync(LOG_FILE))) {
    // A new run never writes over an earlier one's evidence or log (attempt 1 of the re-run wrote over run 1's).
    console.error(`refusing to start: ${existsSync(r.names.ev) ? r.names.ev : LOG_FILE} exists (an earlier run's); pass a new --label <name>`);
    process.exit(1);
  }
  if (phase === "run" && r.n > 1) {
    // Before anything is created: an N > 1 run's ramp needs N = 1's saturated evidence (D-104's T1). Checked here, at
    // no cost, not at the ramp after the whole run (attempt 2 of the re-run).
    const plan = r.rampPlan();
    if (!plan.us.length) {
      console.error(`refusing to start: no saturated N = 1 ramp in ${n1Files().join(", ")} (each must exist and have saturated; run N = 1 first, or pass --n1-label)`);
      process.exit(1);
    }
    const files = n1Files().map((f, i) => ({ file: basename(f), sha256: createHash("sha256").update(readFileSync(f)).digest("hex"), t1: plan.draws?.[i]?.t1 ?? null }));
    // One file: the same record as before D-110 (`file`, `sha256`); several: `files` and the rule.
    r.ev.n1Reference = files.length === 1 ? { file: files[0]!.file, sha256: files[0]!.sha256, t1: plan.t1 ?? null, uVerdict: plan.uVerdict ?? null } : { files, rule: "median (D-110)", t1: plan.t1 ?? null, uVerdict: plan.uVerdict ?? null };
    say(`N = 1 reference: ${files.map((f) => `${f.file} (T1 ${f.t1})`).join(", ")}${files.length > 1 ? ", median" : ""} → T1 ${plan.t1} ok/s, verdict step u = ${plan.uVerdict}`);
  }
  if (starts) {
    // Before anything is created: refuse while any ember-bench-* resource exists. Nothing of this run exists yet, so
    // this refusal tears nothing down (those resources are not this run's to delete: `destroy --n` is explicit).
    const inv = await inventory();
    const existing = Object.values(inv.emberBench).flat();
    if (existing.length) {
      say(`refusing to start: ember-bench-* resources exist (${existing.join(", ")}); nothing was created`);
      process.exit(1);
    }
    r.ev.inventoryAtStart = inv;
  }
  process.exit(
    await runWithTeardown(r, cloudflareAccount, async () => {
      if (starts) {
        await deployLoadgen(r);
        await remoteDeploy(r);
        await namespaces(r);
      } else {
        r.url = `https://${r.names.worker}.${subdomain}.workers.dev`;
        r.lgUrl = `https://${r.names.loadgen}.${subdomain}.workers.dev`;
        r.placeKey = placeKeyAfterDeploy({ n: r.n, placeKeyOut: r.names.placeKeyOut, readFile: (p) => readFileSync(p, "utf8") });
        if (r.placeKey) learnt.push(r.placeKey);
        r.layout = await layoutOf(r.n, r.placeKey);
      }
      // The exceptions' tail on both scripts (tail.ts), from before the first request to the teardown (`finish`).
      r.tail = new TailCapture({
        scripts: [r.names.worker, r.names.loadgen],
        create: async (script, filters) => {
          assertBench(script);
          const t = await cf().call<{ id: string; url: string }>("POST", `/workers/scripts/${script}/tails`, { filters });
          return { id: t.id, url: t.url };
        },
        remove: async (script, id) => {
          assertBench(script);
          await cf().request("DELETE", `/workers/scripts/${script}/tails/${id}`);
        },
        redact,
        log: (l) => say(l),
      });
      await r.tail.start();
      await r.measure(phase === "resume");
    }),
  );
}

if (phase === "dry") await dryRun();
else if (phase === "decouple") await decouple();
else if (phase === "placements") await placementsPhase();
else if (phase === "seedrows") await seedRows();
else if (phase === "teardown-test") await teardownTest();
else await remote();
