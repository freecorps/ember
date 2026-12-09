// R-r2 (#220; docs/design/replicated-snapshots.md §15 C1, C2 and E1, §16 "Remote"; write-up in
// docs/spikes/remote/replicated-rr2.md, raw numbers in docs/spikes/remote/evidence/replicated-rr2*.json): the pull
// layout at 10,000 targets. A write makes 0 RPCs to targets and costs global:main the same rows whatever their number
// (C1, E1), and an active target sees it within 35 s (C2), measured while a second writer keeps the publisher busy.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts --fake   Miniflare, no account call
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts run      the remote run (heavy lock, then teardown)
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/replicated-rr2.ts teardown tears down the run in the state file
//
// What a run does (the remote run on the account `ember deploy` resolves for this generated project, which names none:
// CLOUDFLARE_ACCOUNT_ID, or the token's only account; a token with several and no CLOUDFLARE_ACCOUNT_ID is refused; only
// resources named ember-bench-rr2-*, on *.workers.dev: no zone, no DNS record, no route is read or written):
//   1. deploy   `ember deploy` of a tiny app (kind `t`; `.replicated()` tables `rates` and `noise`) with the CLI's own
//               `deploy()`, registry off: a Worker-creating deploy with replicated tables is a new environment, so
//               the deploy creates the bucket ember-bench-rr2-<run>-replicas and binds it with the pull layout
//               (the slice-3 path under test). With --fake: the CLI's build, served by Miniflare with a local bucket
//               and the same two bindings.
//   2. warm     every target (`t:0` … `t:<TARGETS-1>`) is read once (its first check loads the snapshot), and SUBS
//               more targets each get a live WebSocket subscription to `rr2:sub`, then nothing else.
//   3. drive    for WRITES writes of `rates` (WRITE_GAP_MS apart): a driver reads every active target once per
//               ACTIVE_MS through `rr2:poll` actions (POLL_CHUNK targets per action, each `ctx.onShard(t).runQuery`),
//               and a second writer writes `noise` every NOISE_MS. A target's latency for write w is the end of the
//               first poll answer holding w, less the write's acknowledgement (an upper bound: the request began
//               before its answer ended); a subscriber's is the arrival of the first result holding w.
//   4. costs    global:main's rows written per `rates` write (the admin `inspect` counters around single writes with
//               no noise, at the start and at the end: equal at any target count), the push targets the source
//               holds (`GET /api/_ember/replicas`: 0, so nothing push could deliver to; the runtime counts no deliveries
//               outside tests, so none is reported).
//   5. teardown (in `finally`, on an error, and on SIGINT before exiting 130) `ember destroy` (the Worker and the bucket), then the
//               account's Workers and R2 buckets listed: nothing named ember-bench-rr2-<run>* is left.
// The envelope: 10,000 targets × (1 snapshot + 20 catch-ups) ≈ 210k replica rows written, plus 20 + noise writes in
// global:main, far under the bench envelope's 1M rows. The budget stop (`BUDGET`): the drive stops, the run fails and
// tears down when its time, its poll actions (each POLL_CHUNK target reads) or its failed reads pass their caps. Evidence holds counts, timings and SHA-256 digests only: no
// account id, subdomain, token, shard id or document. The admin token is random per process and never printed.
// Exit: 0 ok, 1 failure or incomplete teardown, 130 aborted.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { codegen } from "../../../../packages/cli/src/codegen/index.ts";
import { buildWorker } from "../../../../packages/cli/src/build.ts";
import { startLocal } from "../../../../packages/cli/src/local.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { EmberClient } from "../../../../packages/client/src/index.ts";
import { unsafeRef } from "../../../../packages/server/src/index.ts";

const argv = process.argv.slice(2);
const FAKE = argv.includes("--fake");
const MODE = FAKE ? "fake" : (argv.find((a) => !a.startsWith("--")) ?? "help");
if (!["fake", "run", "teardown"].includes(MODE)) {
  console.log("usage: replicated-rr2.ts --fake | run | teardown");
  process.exit(MODE === "help" ? 0 : 1);
}

// ------------------------------------------------------------------ parameters (remote, then the dry run's)

const P = FAKE
  ? { TARGETS: 40, SUBS: 4, WRITES: 3, WRITE_GAP_MS: 40_000, ACTIVE_MS: 5_000, NOISE_MS: 1_000, POLL_CHUNK: 20 }
  : { TARGETS: 10_000, SUBS: 100, WRITES: 20, WRITE_GAP_MS: 45_000, ACTIVE_MS: 5_000, NOISE_MS: 1_000, POLL_CHUNK: 500 };
const BOUND_MS = 35_000; // C2
/**
 * The budget stop (review A-m4): the drive's wall time and poll actions at twice what the parameters plan (WRITES ×
 * WRITE_GAP_MS; one action per POLL_CHUNK targets per ACTIVE_MS), failed reads at 5% of the planned reads.
 */
const PLANNED_ROUNDS = Math.ceil((P.WRITES * P.WRITE_GAP_MS) / P.ACTIVE_MS);
const BUDGET = {
  driveMs: 2 * P.WRITES * P.WRITE_GAP_MS,
  polls: 2 * PLANNED_ROUNDS * Math.ceil(P.TARGETS / P.POLL_CHUNK),
  failedReads: Math.ceil(0.05 * PLANNED_ROUNDS * P.TARGETS),
};
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-rr2");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-rr2-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const TAG = FAKE ? "replicated-rr2-fake" : "replicated-rr2";
const LOCK = "/tmp/ember-heavy.lock";

type State = { run?: string; adminToken?: string };
const state = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
const save = (s: State) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};
if (!state().run) save({ run: `r${randomBytes(3).toString("hex").slice(0, 5)}`, adminToken: randomBytes(24).toString("base64url") });
const RUN = state().run!;
const ADMIN = state().adminToken!;
const PROJECT = "bench-rr2";
const WORKER = `ember-${PROJECT}-${RUN}`;
if (!/^ember-bench-[a-z0-9-]+$/.test(WORKER)) throw new Error(`refusing a resource not named ember-bench-*: ${WORKER}`);
process.env.EMBER_ADMIN_TOKEN = ADMIN;

const digest = (x: unknown) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const lines: string[] = [];
let secrets: string[] = [ADMIN, ROOT];
const redact = (s: string) => secrets.reduce((out, x) => (x ? out.split(x).join("<redacted>") : out), s).replace(/\/Users\/[^\s"']+/g, "<path>");
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  lines.push(line);
  console.log(line);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the project

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { t: defineShard({ key: v.string() }) },
  tables: {
    rates: defineTable({ k: v.string(), n: v.number() }).index("by_k", ["k"]).replicated(),
    noise: defineTable({ k: v.string(), n: v.number() }).index("by_k", ["k"]).replicated(),
  },
});
`;
const FUNCTIONS = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { action, internalQuery, mutation, query } from "./_generated/server";

const put = (table: "rates" | "noise") =>
  mutation({
    args: { n: v.number() },
    handler: (ctx, { n }) => {
      const cur = ctx.db.query(table).withIndex("by_k", (q) => q.eq("k", "one")).first();
      if (cur) ctx.db.patch(cur._id, { n });
      else ctx.db.insert(table, { k: "one", n });
      return n;
    },
  });
export const set = put("rates");
export const noise = put("noise");

const read = (ctx: { db: { query(t: "rates"): { withIndex(i: "by_k", f: (q: { eq(f: "k", v: string): unknown }) => unknown): { first(): { n: number } | null } }; replicaStatus(t: "rates"): { state: string; seq: number } } }) => {
  const s = ctx.db.replicaStatus("rates");
  return { n: ctx.db.query("rates").withIndex("by_k", (q) => q.eq("k", "one")).first()?.n ?? 0, state: s.state, seq: s.seq };
};
export const probe = internalQuery({ shard: "t", args: {}, handler: (ctx) => read(ctx as never) });
export const sub = query({ shard: "t", args: {}, handler: (ctx) => read(ctx as never) });

/** Reads targets t:<from> … t:<to - 1>, 32 at a time; -1 for a failed read. */
export const poll = action({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }) => {
    const out: number[] = new Array(to - from).fill(-1);
    for (let i = from; i < to; i += 32) {
      await Promise.all(Array.from({ length: Math.min(32, to - i) }, async (_, j) => {
        try {
          out[i + j - from] = (await ctx.onShard(\`t:\${i + j}\`).runQuery(internal.rr2.probe, {})).n;
        } catch {
          out[i + j - from] = -1;
        }
      }));
    }
    return out;
  },
});
`;

function writeProject(account: string | null) {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  init({ dir: ROOT, project: PROJECT });
  for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(ROOT, f), { force: true });
  const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8")) as Record<string, unknown>;
  if (account) cfg.account = account;
  cfg.metrics = { enabled: false };
  cfg.environments = { [RUN]: {} };
  writeFileSync(join(ROOT, "ember.json"), `${JSON.stringify(cfg, null, 2)}\n`);
  writeFileSync(join(ROOT, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(ROOT, "ember/rr2.ts"), FUNCTIONS);
}

// ------------------------------------------------------------------ the measured run (shared by --fake and run)

type Ev = Record<string, unknown>;
const ev: Ev = { tag: TAG, mode: MODE, params: P, startedAt: new Date().toISOString() };
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

async function measure(url: string): Promise<void> {
  const http = new EmberClient({ url, connectivity: null, idleTimeoutMs: 600_000, defaultShard: "global:main" });
  const admin = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${ADMIN}` } });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return (await r.json()) as T;
  };
  const written = async () => (await admin<{ shard: { rows: { written: number } } }>("/api/_ember/inspect?shard=global%3Amain")).shard.rows.written;
  const set = (n: number) => http.mutation(unsafeRef<"mutation">("rr2:set"), { n });
  const noise = (n: number) => http.mutation(unsafeRef<"mutation">("rr2:noise"), { n });
  const poll = async (from: number, to: number) => (await http.action(unsafeRef<"action">("rr2:poll"), { from, to })) as number[];
  const settle = () => sleep(FAKE ? 1_500 : 5_000); // the publisher's debounce and turn

  // Rows written by global:main per write, with no target active (C1's left side), then again at the end.
  const perWrite = async (n: number) => {
    const before = await written();
    await set(n);
    await settle();
    return (await written()) - before;
  };
  await set(1);
  await settle();
  const cold = await perWrite(2);
  say(`global:main rows written per write before any target: ${cold}`);

  // Warm: every target's first check; the subscribers on their own targets.
  const t0 = Date.now();
  for (let i = 0; i < P.TARGETS; i += P.POLL_CHUNK) await poll(i, Math.min(P.TARGETS, i + P.POLL_CHUNK));
  say(`warmed ${P.TARGETS} targets in ${Date.now() - t0} ms`);
  const subSeen: Array<Map<number, number>> = [];
  const subs: EmberClient[] = [];
  for (let s = 0; s < P.SUBS; s++) {
    const c = new EmberClient({ url, connectivity: null, idleTimeoutMs: 600_000, httpFirst: false });
    subs.push(c);
    const seen = new Map<number, number>();
    subSeen.push(seen);
    c.subscribe(unsafeRef<"query">("rr2:sub"), {}, { shard: `t:${P.TARGETS + s}` }, (snap) => {
      const r = snap.status === "success" ? (snap.value as { n: number } | undefined) : undefined;
      if (r && !seen.has(r.n)) seen.set(r.n, Date.now());
    });
  }

  // Drive: active targets polled every ACTIVE_MS, noise every NOISE_MS, WRITES writes of `rates`.
  const seen = Array.from({ length: P.TARGETS }, () => new Map<number, number>());
  let failedReads = 0;
  let polls = 0;
  let driving = true;
  let overBudget: string | null = null;
  const driveStart = Date.now();
  const budget = () => {
    if (overBudget) return true;
    if (Date.now() - driveStart > BUDGET.driveMs) overBudget = `the drive passed ${BUDGET.driveMs} ms`;
    else if (polls > BUDGET.polls) overBudget = `the drive passed ${BUDGET.polls} poll actions`;
    else if (failedReads > BUDGET.failedReads) overBudget = `failed reads passed ${BUDGET.failedReads}`;
    return overBudget !== null;
  };
  const driver = (async () => {
    while (driving && !budget()) {
      const round = Date.now();
      await Promise.all(
        Array.from({ length: Math.ceil(P.TARGETS / P.POLL_CHUNK) }, async (_, k) => {
          const from = k * P.POLL_CHUNK;
          polls++;
          const got = await poll(from, Math.min(P.TARGETS, from + P.POLL_CHUNK)).catch(() => null);
          const at = Date.now();
          if (!got) return void (failedReads += Math.min(P.POLL_CHUNK, P.TARGETS - from));
          got.forEach((n, j) => {
            if (n < 0) failedReads++;
            else if (!seen[from + j]!.has(n)) seen[from + j]!.set(n, at);
          });
        }),
      );
      await sleep(Math.max(0, P.ACTIVE_MS - (Date.now() - round)));
    }
  })();
  let noiseN = 0;
  let noisy = true;
  const noiser = (async () => {
    while (noisy) {
      await noise(++noiseN).catch(() => undefined);
      await sleep(P.NOISE_MS);
    }
  })();
  const acks: Array<{ n: number; at: number }> = [];
  for (let w = 0; w < P.WRITES && !budget(); w++) {
    const n = 1_000 + w;
    await set(n);
    acks.push({ n, at: Date.now() });
    say(`write ${w + 1}/${P.WRITES}`);
    for (const until = Date.now() + P.WRITE_GAP_MS; Date.now() < until && !budget(); ) await sleep(Math.min(1_000, until - Date.now()));
  }
  driving = false;
  noisy = false;
  await Promise.all([driver, noiser]);
  ev.budget = { ...BUDGET, used: { driveMs: Date.now() - driveStart, polls, failedReads }, stopped: overBudget };
  if (overBudget) {
    for (const c of subs) c.close();
    http.close();
    throw new Error(`budget stop: ${overBudget}`);
  }

  // Latencies: every (target, write) pair, then every (subscriber, write) pair; a pair never seen is a miss.
  const lat: number[] = [];
  const subLat: number[] = [];
  let missed = 0;
  let subMissed = 0;
  const firstAtOrAfter = (m: Map<number, number>, n: number) => {
    let best: number | null = null;
    for (const [v, at] of m) if (v >= n && (best === null || at < best)) best = at;
    return best;
  };
  for (const a of acks) {
    for (const m of seen) {
      const at = firstAtOrAfter(m, a.n);
      if (at === null) missed++;
      else lat.push(Math.max(0, at - a.at));
    }
    for (const m of subSeen) {
      const at = firstAtOrAfter(m, a.n);
      if (at === null) subMissed++;
      else subLat.push(Math.max(0, at - a.at));
    }
  }
  const warm = await perWrite(5_000);
  const status = await admin<{ sources: Record<string, { targets?: unknown[]; publish?: { layout?: string; lineage?: unknown } }> }>("/api/_ember/replicas?source=global%3Amain");
  const src = status.sources["global:main"] ?? {};
  for (const c of subs) c.close();
  http.close();
  ev.c1 = { rowsWrittenPerWrite: { beforeTargets: cold, after: warm, equal: cold === warm }, pushTargets: src.targets?.length ?? null, layout: src.publish?.layout ?? null, lineageDigest: src.publish?.lineage ? digest(src.publish.lineage) : null };
  ev.c2 = {
    pairs: acks.length * P.TARGETS,
    seen: lat.length,
    missed,
    failedReads,
    p50: pct(lat, 50),
    p99: pct(lat, 99),
    max: lat.length ? Math.max(...lat) : null,
    withinBound: lat.filter((x) => x <= BOUND_MS).length,
    subscribers: { pairs: acks.length * P.SUBS, seen: subLat.length, missed: subMissed, p50: pct(subLat, 50), p99: pct(subLat, 99), max: subLat.length ? Math.max(...subLat) : null },
    noiseWrites: noiseN,
  };
  say("C1/E1", ev.c1);
  say("C2", ev.c2);
}

// ------------------------------------------------------------------ modes

function flush(ok: boolean) {
  ev.ok = ok;
  ev.endedAt = new Date().toISOString();
  ev.logDigest = digest(lines.join("\n"));
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, `${TAG}.json`), `${redact(JSON.stringify(ev, null, 2))}\n`);
  writeFileSync(join(EVIDENCE, `${TAG}-log.txt`), `${lines.join("\n")}\n`);
}

async function fake(): Promise<void> {
  writeProject(null);
  const project = { ...loadProject(ROOT), stateDir: join(ROOT, ".ember/state") };
  await codegen(project);
  const build = await buildWorker(project, { minify: true });
  // The two bindings `ember deploy` sends a new environment with replicated tables (plan.ts), locally.
  const { mf, url: u } = await startLocal(project, build, { vars: { EMBER_ADMIN_TOKEN: ADMIN }, replicas: true, persist: false });
  try {
    const url = u.href.replace(/\/$/, "");
    say(`fake: the CLI's build served by Miniflare (${Math.round(build.code.length / 1024)} KiB), pull layout bound`);
    await measure(url);
  } finally {
    await mf.dispose();
  }
}

/** The heavy lock (AGENTS.md): taken with this pid; a lock whose pid is dead is stale and taken over; never another's. */
let lockMine = false;
function takeLock(): void {
  for (;;) {
    try {
      mkdirSync(LOCK);
      writeFileSync(join(LOCK, "pid"), String(process.pid));
      lockMine = true;
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    }
    const pid = Number(existsSync(join(LOCK, "pid")) ? readFileSync(join(LOCK, "pid"), "utf8") : NaN);
    let alive = Number.isSafeInteger(pid) && pid > 0;
    if (alive) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
    }
    if (alive || !Number.isSafeInteger(pid)) throw new Error(`the heavy lock is held (${LOCK}, pid ${Number.isNaN(pid) ? "unknown" : pid}): run it when it is free`);
    say(`the heavy lock of dead pid ${pid} is stale: taking it`);
    rmSync(LOCK, { recursive: true, force: true });
  }
}
function releaseLock(): void {
  if (lockMine) rmSync(LOCK, { recursive: true, force: true });
  lockMine = false;
}

/** Set once the remote run may have created something: teardown must run on an error, an abort or SIGINT (D-66). */
let created: { account: string; token: string } | null = null;

/**
 * The account `ember deploy` resolves for the generated project (it names none): CLOUDFLARE_ACCOUNT_ID, else the token's
 * only account. A token with several accounts and no CLOUDFLARE_ACCOUNT_ID is refused (review A-m4): the run never
 * picks whichever Cloudflare lists first.
 */
async function resolveAccount(token: string): Promise<string> {
  const id = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (id) return id;
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as { result?: Array<{ id: string }> };
  const ids = accounts.result ?? [];
  if (ids.length !== 1) throw new Error(`the token reaches ${ids.length} accounts: set CLOUDFLARE_ACCOUNT_ID to the one to run on`);
  return ids[0]!.id;
}

async function remote(): Promise<void> {
  takeLock();
  const token = resolveToken();
  const account = await resolveAccount(token);
  const cf = new CfClient({ accountId: account, token });
  const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
  secrets = [...secrets, account, subdomain, token];
  let ok = false;
  created = { account, token };
  try {
    writeProject(account);
    const r = await deploy(loadProject(ROOT), { env: RUN, adminToken: ADMIN, registry: false, token, wait: { timeoutMs: 180_000 }, message: "R-r2", log: (l) => say(`  deploy ${l}`) });
    ev.deploy = { replicas: r.replicas ?? null };
    if (r.replicas?.layout !== "pull") throw new Error(`the deploy did not choose the pull layout: ${JSON.stringify(r.replicas)}`);
    await measure(`https://${WORKER}.${subdomain}.workers.dev`);
    ok = true;
  } finally {
    ok = (await teardown(account, token)) && ok;
    created = null;
  }
  if (!ok) process.exitCode = 1;
}

async function teardown(account?: string, token?: string): Promise<boolean> {
  token ??= resolveToken();
  account ??= await resolveAccount(token);
  if (!existsSync(join(ROOT, "ember.json"))) writeProject(account);
  const out = await destroy(loadProject(ROOT), { env: RUN, yes: true, token, log: (l) => say(`  destroy ${l}`) }).catch((e: unknown) => ({ deleted: [], warnings: [String(e)], kept: [] }));
  const cf = new CfClient({ accountId: account, token });
  const workers = ((await cf.request<Array<{ id: string }>>("GET", "/workers/scripts")).result ?? []).filter((w) => w.id.startsWith(WORKER));
  const buckets = ((await cf.request<{ buckets: Array<{ name: string }> }>("GET", "/r2/buckets")).result?.buckets ?? []).filter((b) => b.name.startsWith(WORKER));
  ev.teardown = { deleted: out.deleted.length, warnings: out.warnings.length, workersLeft: workers.length, bucketsLeft: buckets.length };
  say("teardown", ev.teardown);
  return workers.length === 0 && buckets.length === 0;
}

let finished = false;
let interrupted = false;
// SIGINT (D-66): the run's resources are torn down before exiting, the lock released, the evidence flushed as aborted.
// A second SIGINT exits at once (the `teardown` mode recovers what is left, from the state on the account).
process.on("SIGINT", () => {
  if (interrupted) process.exit(130);
  interrupted = true;
  say("SIGINT: tearing down (press again to exit at once; `teardown` then recovers what is left)");
  void (async () => {
    try {
      if (created) ev.aborted = { teardownClean: await teardown(created.account, created.token) };
    } catch (e) {
      ev.aborted = { teardownClean: false };
      say(`teardown after SIGINT failed: ${(e as Error).message}`);
    } finally {
      releaseLock();
      if (!finished) flush(false);
      process.exit(130);
    }
  })();
});
try {
  if (MODE === "fake") await fake();
  else if (MODE === "run") await remote();
  else if (!(await teardown())) process.exitCode = 1;
  finished = true;
  flush(process.exitCode === undefined || process.exitCode === 0);
} catch (e) {
  say(`failed: ${(e as Error).message}`);
  finished = true;
  flush(false);
  process.exitCode = 1;
} finally {
  releaseLock();
}
