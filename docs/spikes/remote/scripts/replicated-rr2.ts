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
//   1. deploy   `ember deploy` of a tiny app (kinds `t` and `n`; `.replicated()` tables `rates` to `t` and `noise` to
//               `n`, a kind with no shard, so `noise` is its own group: D-78) with the CLI's own `deploy()`, registry
//               off: a Worker-creating deploy with replicated tables is a new environment, so the deploy creates the
//               bucket ember-bench-rr2-<run>-replicas and binds it with the pull layout (the slice-3 path under
//               test). With --fake: the CLI's build, served by Miniflare with a local bucket and the same two bindings.
//   2. warm     every target (`t:0` … `t:<TARGETS-1>`) is read once (its first check loads the snapshot), and SUBS
//               more targets each get a live WebSocket subscription to `rr2:sub`, then nothing else.
//   3. drive    a driver reads every active target once per ACTIVE_MS through `rr2:poll` actions (POLL_CHUNK targets
//               per action, each `ctx.onShard(t).runQuery`), and a second writer writes `noise` every NOISE_MS, so the
//               publisher runs a turn every second. First a noise-only window (NOISE_ONLY_MS, ≥ 2 checks per target):
//               the sampled targets' rows must not move. Then WRITES writes of `rates`, WRITE_GAP_MS apart. A target's
//               latency for write w is the end of the first poll answer holding w, less the write's acknowledgement
//               (an upper bound; the lower bound is the start of the read before it); a subscriber's is the arrival
//               of the first result holding w.
//   4. costs    global:main's rows written per `rates` write (`inspect` around single writes between quiet reads, at
//               0 targets, and on the dry run also at the end; D-81: run 3 takes no samples at 10,100 targets, run 1's
//               stand; merge turns told apart: replicated-rr2-lib.ts `c1Rows`), the push targets the source holds
//               (`GET /api/_ember/replicas`), the sampled targets' rows (boot, per write).
//   5. teardown (`runLifecycle`: after success, a stop or an error, and on SIGINT before exiting 130) `ember destroy`,
//               then the replicas bucket emptied and deleted (destroy cannot delete it while it holds objects: #375),
//               then the account's Workers, R2 buckets, DO namespaces and queues listed (every page): nothing named
//               ember-bench-rr2-<run>* is left; account totals (counts) before and after. Then the run's usage is
//               read from the account's analytics (account-level datasets, no zone), whatever the outcome.
// The envelope (D-78, D-81; ≤ 1M rows written): run 3 drives 2 writes. After the warm-up, the gate waits until the
// analytics have caught up with it (a minute after its last present; run 2's lagged ≈ 8 min), and the fit: the warm-up
// (the larger of the measured rows and 73 × every target) + 2 × the worse of 80,885 (run 2's first write) or 8 per
// target, with a 10 % margin on the writes, must stay ≤ 0.95M (run 2's numbers: 924,736), else the run stops before
// driving; the 1M hard stop stays above it. The budget stop (`BUDGET`): the drive stops when its time or its poll actions pass twice the plan, its
// failed reads 5% of the planned reads, or the rows watch (`RowsWatch`: the drive's rate from its own analytics
// minutes, the lag measured, its estimate held until a drive minute is visible; fail closed) projects past 1M. A stop
// still records the latencies of the writes made (`endDrive`).
// Evidence holds counts, timings and SHA-256 digests only: no account id, subdomain, token, shard id or document. The
// admin token is random per run and never printed.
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
import { caughtUp, driveFits, endDrive, type MinuteRows, outcomeOf, runLifecycle, analyticsRowsByMinute, analyticsSeesWarm, c1Rows, emptyBucket, gqlAccount, minuteWindow, r2Classes, readWindow, RowsGrowth, RowsWatch, scrub, TokenSource, tokenFetch, toMinute, listBuckets, listNamespaces, listQueues, listWorkers, pairLatencies, projectRows, sampleIndices, subscriberLatencies, summary, TargetReads, type C1Sample, type CfDelete, type CfRequest } from "./replicated-rr2-lib.ts";

const argv = process.argv.slice(2);
const FAKE = argv.includes("--fake");
const MODE = FAKE ? "fake" : (argv.find((a) => !a.startsWith("--")) ?? "help");
if (!["fake", "run", "teardown"].includes(MODE)) {
  console.log("usage: replicated-rr2.ts --fake | run | teardown");
  process.exit(MODE === "help" ? 0 : 1);
}

// ------------------------------------------------------------------ parameters (remote, then the dry run's)

const P = FAKE
  ? { TARGETS: 40, SUBS: 4, WRITES: 3, WRITE_GAP_MS: 40_000, ACTIVE_MS: 5_000, NOISE_MS: 1_000, POLL_CHUNK: 20, NOISE_ONLY_MS: 55_000 }
  : { TARGETS: 10_000, SUBS: 100, WRITES: 2, WRITE_GAP_MS: 45_000, ACTIVE_MS: 5_000, NOISE_MS: 1_000, POLL_CHUNK: 200, NOISE_ONLY_MS: 55_000 };
const BOUND_MS = 35_000; // C2
/**
 * The budget stop (review A-m4): the drive's wall time and poll actions at twice what the parameters plan (WRITES ×
 * WRITE_GAP_MS; one action per POLL_CHUNK targets per ACTIVE_MS), failed reads at 5% of the planned reads.
 */
const PLANNED_MS = P.NOISE_ONLY_MS + P.WRITES * P.WRITE_GAP_MS;
const PLANNED_ROUNDS = Math.ceil(PLANNED_MS / P.ACTIVE_MS);
const BUDGET = {
  driveMs: 2 * PLANNED_MS,
  polls: 2 * PLANNED_ROUNDS * Math.ceil(P.TARGETS / P.POLL_CHUNK),
  failedReads: Math.ceil(0.05 * PLANNED_ROUNDS * P.TARGETS),
  /** The bench envelope (≤ ≈ 1M rows written): the drive stops once its projection to the planned end passes it. */
  rowsWritten: 1_000_000,
};
/** Targets whose rows written `inspect` reads (evenly spaced), for the envelope's projection and the evidence. */
const ROW_SAMPLE = FAKE ? 8 : 20;
/**
 * Rows a target writes at its first boot (schema, catalog and snapshot): the envelope's floor. 59 on Miniflare; ≈ 73 on
 * Cloudflare (R-r2's first run: ≈ 731k rows over the warm-up of 10,000 targets, from the account's analytics).
 */
const BOOT_ROWS_FLOOR = FAKE ? 59 : 73;
/**
 * D-81 (run 3 measures C2 only): no C1 samples at 10,100 targets after the drive (run 1 showed them; they cost target
 * applies). The 0-target samples before any target stay: they write only `global:main`'s rows. The dry run keeps both.
 */
const C1_AFTER = FAKE;
/** D-81's fit before the drive: warm-up + writes × (1 + FIT_MARGIN) must stay within FIT_LIMIT (the margin on the writes). */
const FIT_LIMIT = 950_000;
const FIT_MARGIN = 0.1;
/** Single writes measured at each end for C1 (each between two quiescent reads of `global:main`). */
const C1_SAMPLES = FAKE ? 3 : 5;
const ROOT = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-rr2");
const STATE = join(import.meta.dir, "../../../../packages/cli/.tmp/ember-bench-rr2-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
// The `teardown` mode writes its own files: it never overwrites the run's evidence.
const TAG = FAKE ? "replicated-rr2-fake" : MODE === "teardown" ? "replicated-rr2-teardown" : "replicated-rr2";
const LOCK = "/tmp/ember-heavy.lock";

type State = { run?: string; adminToken?: string };
const state = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
const save = (s: State) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state(), ...s }, null, 2));
};
// The dry run never reads or writes the state file: a remote run gets its own run id and admin token, never the ones a
// dry run left behind (no shared default between runs).
const fresh = (): Required<State> => ({ run: `r${randomBytes(3).toString("hex").slice(0, 5)}`, adminToken: randomBytes(24).toString("base64url") });
if (!FAKE && !state().run) save(fresh());
const { run: RUN, adminToken: ADMIN } = (FAKE ? fresh() : state()) as Required<State>;
const PROJECT = "bench-rr2";
const WORKER = `ember-${PROJECT}-${RUN}`;
if (!/^ember-bench-[a-z0-9-]+$/.test(WORKER)) throw new Error(`refusing a resource not named ember-bench-*: ${WORKER}`);
process.env.EMBER_ADMIN_TOKEN = ADMIN;

const digest = (x: unknown) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const lines: string[] = [];
let secrets: string[] = [ADMIN, ROOT];
const redact = (s: string) => scrub(s, secrets);
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  lines.push(line);
  console.log(line);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the project

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  // Kind \`n\` has no shard: \`noise\` is its own group (D-78), so its publishes keep the publisher busy while the
  // targets (kind \`t\`) catch up only on \`rates\`.
  shards: { t: defineShard({ key: v.string() }), n: defineShard({ key: v.string() }) },
  tables: {
    rates: defineTable({ k: v.string(), n: v.number() }).index("by_k", ["k"]).replicated({ to: ["t"] }),
    noise: defineTable({ k: v.string(), n: v.number() }).index("by_k", ["k"]).replicated({ to: ["n"] }),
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

/**
 * Reads targets t:<from> … t:<to - 1>, 32 at a time: per target [value (-1 for a failed read), start, end] in ms from
 * the action's start, and the action's duration \`d\` (the client places each read: replicated-rr2-lib.ts \`readWindow\`).
 */
export const poll = action({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, { from, to }) => {
    const t0 = Date.now();
    const r: Array<[number, number, number]> = [];
    for (let i = from; i < to; i += 32) {
      await Promise.all(Array.from({ length: Math.min(32, to - i) }, async (_, j) => {
        const s = Date.now() - t0;
        let n = -1;
        try {
          n = (await ctx.onShard(\`t:\${i + j}\`).runQuery(internal.rr2.probe, {})).n;
        } catch {
          n = -1;
        }
        r[i + j - from] = [n, s, Date.now() - t0];
      }));
    }
    return { d: Date.now() - t0, r };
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

async function measure(url: string): Promise<void> {
  const http = new EmberClient({ url, connectivity: null, idleTimeoutMs: 600_000, defaultShard: "global:main" });
  const admin = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${ADMIN}` } });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return (await r.json()) as T;
  };
  const written = async (shard = "global:main") => (await admin<{ shard: { rows: { written: number } } }>(`/api/_ember/inspect?shard=${encodeURIComponent(shard)}`)).shard.rows.written;
  type Status = { sources: Record<string, { targets?: unknown[]; publish?: { layout?: string; lineage?: unknown; groups?: Array<{ g: string; deltas: number }> } }> };
  const status = () => admin<Status>("/api/_ember/replicas?source=global%3Amain");
  const deltas = async () => (await status()).sources["global:main"]?.publish?.groups?.reduce((n, g) => n + g.deltas, 0) ?? 0;
  const set = (n: number) => http.mutation(unsafeRef<"mutation">("rr2:set"), { n });
  const noise = (n: number) => http.mutation(unsafeRef<"mutation">("rr2:noise"), { n });
  type Polled = { sent: number; received: number; d: number; r: Array<[number, number, number]> };
  const poll = async (from: number, to: number): Promise<Polled> => {
    const sent = Date.now();
    const out = (await http.action(unsafeRef<"action">("rr2:poll"), { from, to })) as { d: number; r: Array<[number, number, number]> };
    return { sent, received: Date.now(), ...out };
  };
  const settle = () => sleep(FAKE ? 1_500 : 5_000); // the publisher's debounce and turn

  /** Waits until `global:main`'s rows written stop moving (two equal reads a settle apart); its last read. */
  const quiet = async () => {
    let last = await written();
    for (let i = 0; i < 12; i++) {
      await settle();
      const now = await written();
      if (now === last) return now;
      last = now;
    }
    throw new Error("global:main's rows written did not settle");
  };
  /**
   * C1's samples: single `rates` writes, each between two quiescent reads, with the group's delta count around it (a
   * merge turn is told apart: replicated-rr2-lib.ts `c1Rows`).
   */
  const perWrite = async (base: number): Promise<C1Sample[]> => {
    const out: C1Sample[] = [];
    for (let i = 0; i < C1_SAMPLES; i++) {
      const before = await quiet();
      const deltasBefore = await deltas();
      await set(base + i);
      const after = await quiet();
      out.push({ rows: after - before, deltasBefore, deltasAfter: await deltas() });
    }
    return out;
  };
  /** Rows written by the sampled targets (`inspect`; an object's counter starts with its instance). */
  const sampleIdx = sampleIndices(P.TARGETS, ROW_SAMPLE);
  const targetRows = async () => Promise.all(sampleIdx.map((i) => written(`t:${i}`)));

  await set(1);
  await settle();
  const cold = await perWrite(2);
  say("global:main rows written per write before any target", cold);

  // Warm: every target's first check; the subscribers on their own targets.
  const t0 = Date.now();
  let warmFailed = 0;
  for (let i = 0; i < P.TARGETS; i += P.POLL_CHUNK) warmFailed += (await poll(i, Math.min(P.TARGETS, i + P.POLL_CHUNK))).r.filter(([n]) => n < 0).length;
  const warmMs = Date.now() - t0;
  say(`warmed ${P.TARGETS} targets in ${warmMs} ms (${warmFailed} failed reads)`);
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
  const rowsAtWarm = await targetRows();
  const sourceAtWarm = await written();
  const plannedMs = PLANNED_MS;
  // Per target: its boot rows (the most a sampled fresh instance shows, at least the dry run's 59), then the growth of
  // each sampled object since the drive's first round. An object idle for a minute or two is evicted on Cloudflare and
  // its counter starts again at 0: a counter below its last reading is a new instance, all of whose rows are new.
  const bootRows = Math.max(BOOT_ROWS_FLOOR, ...rowsAtWarm);
  const rowsGrowth = new RowsGrowth();
  const growth = (now: number[]) => rowsGrowth.read(now);
  const rowsNowAtWarm = projectRows({ sample: rowsAtWarm.map(() => bootRows), targets: P.TARGETS + P.SUBS, source: sourceAtWarm, atDriveStart: 0, elapsedMs: 0, plannedMs }).now;
  const projection = (sample: number[], source: number, elapsedMs: number) => projectRows({ sample: growth(sample).map((g) => bootRows + g), targets: P.TARGETS + P.SUBS, source, atDriveStart: rowsNowAtWarm, elapsedMs, plannedMs });
  say("rows written after the warm-up: sampled targets", rowsAtWarm, "global:main", sourceAtWarm, "all targets (projected from the sample)", rowsNowAtWarm);

  // The gate (D-81): before the drive, the analytics must have caught up with the warm-up (a minute after its last one
  // present; run 2's lagged ≈ 8 min), so its rows are known, not projected; up to 15 min, else the run stops here
  // rather than drive blind. Then the fit: warm-up + 2 writes at the worst cost seen, with 10 % on the writes, must stay
  // ≤ 0.95M, else the run stops before driving (the teardown follows, `runLifecycle`).
  const warmEnd = Date.now();
  let warmRows: number;
  if (analyticsMinutes) {
    const g0 = Date.now();
    let minutes: MinuteRows | null = null;
    let analyticsErrors = 0;
    for (;;) {
      // A failed read (a GraphQL answer with any error included) is no reading: counted, never a number.
      minutes = await analyticsMinutes().catch((e: unknown) => (analyticsErrors++, say(`analytics read failed: ${(e as Error).message}`), null));
      if (caughtUp(minutes, warmEnd) || Date.now() - g0 > 15 * 60_000) break;
      await sleep(30_000);
    }
    const total = minutes ? minutes.reduce((n, m) => n + m.rows, 0) : null;
    ev.gate = { rows: total, waitedMs: Date.now() - g0, analyticsErrors, caughtUp: caughtUp(minutes, warmEnd), minutesShown: minutes?.length ?? 0 };
    say("gate: the analytics after the warm-up", ev.gate);
    if (!caughtUp(minutes, warmEnd) || !analyticsSeesWarm(total, P.TARGETS, BOOT_ROWS_FLOOR)) {
      for (const c of subs) c.close();
      http.close();
      throw new Error("budget stop: the analytics have not caught up with the warm-up: not driving blind");
    }
    warmRows = total!;
  } else warmRows = rowsNowAtWarm; // the dry run: no analytics; the sampled counters work on Miniflare
  // The warm-up term is the larger of the measured rows and the boot floor × every target (subscribers included).
  const fit = driveFits({ measuredWarm: warmRows, bootFloor: BOOT_ROWS_FLOOR, targets: P.TARGETS + P.SUBS, writes: P.WRITES, margin: FIT_MARGIN, limit: FAKE ? BUDGET.rowsWritten : FIT_LIMIT });
  ev.fit = { measuredWarm: warmRows, writes: P.WRITES, ...fit, marginOnWrites: FIT_MARGIN, limit: FAKE ? BUDGET.rowsWritten : FIT_LIMIT };
  say("fit before the drive", ev.fit);
  if (!fit.fits) {
    for (const c of subs) c.close();
    http.close();
    throw new Error(`budget stop: the drive does not fit: ${fit.planned} planned rows pass ${FAKE ? BUDGET.rowsWritten : FIT_LIMIT}`);
  }

  // Drive: active targets polled every ACTIVE_MS, noise every NOISE_MS, WRITES writes of `rates`.
  const reads = Array.from({ length: P.TARGETS }, () => new TargetReads());
  const actionMs: number[] = [];
  let rounds = 0;
  let failedReads = 0;
  let polls = 0;
  let driving = true;
  let overBudget: string | null = null;
  const driveStart = Date.now();
  const rowChecks: Array<{ atMs: number; targetMean: number; source: number; sampleProjected: number; analytics: number | null; lagMs: number | null; driveMinutes: number; analyticsError?: string; watchProjected: number }> = [];
  // Fed by the analytics' minutes on the remote run (fail closed: 2 checks in a row without them stop the drive; the
  // estimate starts at the fit's planned rows); the sampled targets' projection on the dry run, which has no analytics.
  const watch = new RowsWatch({ cap: BUDGET.rowsWritten, initial: fit.planned, driveStart, maxMisses: 2 });
  const budget = () => {
    if (overBudget) return true;
    if (Date.now() - driveStart > BUDGET.driveMs) overBudget = `the drive passed ${BUDGET.driveMs} ms`;
    else if (polls > BUDGET.polls) overBudget = `the drive passed ${BUDGET.polls} poll actions`;
    else if (failedReads > BUDGET.failedReads) overBudget = `failed reads passed ${BUDGET.failedReads}`;
    return overBudget !== null;
  };
  let firstRound: () => void = () => undefined;
  const firstRoundDone = new Promise<void>((r) => (firstRound = r));
  const driver = (async () => {
    for (let round = 0; driving && !budget(); round++) {
      const roundStart = Date.now();
      await Promise.all(
        Array.from({ length: Math.ceil(P.TARGETS / P.POLL_CHUNK) }, async (_, k) => {
          const from = k * P.POLL_CHUNK;
          polls++;
          const got = await poll(from, Math.min(P.TARGETS, from + P.POLL_CHUNK)).catch(() => null);
          if (!got) return void (failedReads += Math.min(P.POLL_CHUNK, P.TARGETS - from));
          actionMs.push(got.received - got.sent);
          got.r.forEach(([n, s, e], j) => {
            if (n < 0) failedReads++;
            else reads[from + j]!.add({ n, ...readWindow(got.sent, got.received, got.d, s, e) });
          });
        }),
      );
      rounds++;
      if (round === 0) firstRound();
      await sleep(Math.max(0, P.ACTIVE_MS - (Date.now() - roundStart)));
    }
    firstRound();
  })();
  let noiseN = 0;
  let noisy = true;
  const noiser = (async () => {
    while (noisy) {
      await noise(++noiseN).catch(() => undefined);
      await sleep(P.NOISE_MS);
    }
  })();
  // The envelope's watch: every minute, the sampled targets' rows and global:main's, projected to the planned end.
  const watcher = (async () => {
    while (driving && !overBudget) {
      for (const until = Date.now() + (FAKE ? 20_000 : 60_000); driving && Date.now() < until; ) await sleep(500);
      if (!driving || overBudget) return;
      try {
        const sample = await targetRows();
        const source = await written();
        const p = projection(sample, source, Date.now() - driveStart);
        let analyticsError: string | undefined;
        const remainingMs = plannedMs - (Date.now() - driveStart);
        const w = analyticsMinutes
          ? watch.check({ minutes: await analyticsMinutes().catch((e: unknown) => ((analyticsError = (e as Error).message.slice(0, 200)), null)), now: Date.now(), remainingMs })
          : { projected: p.projected, total: null, lagMs: null, driveMinutes: 0, stop: p.projected > BUDGET.rowsWritten ? `projected rows written ${p.projected} pass ${BUDGET.rowsWritten}` : null };
        rowChecks.push({ atMs: Date.now() - driveStart, targetMean: Math.round((sample.reduce((x, y) => x + y, 0) / sample.length) * 10) / 10, source, sampleProjected: p.projected, analytics: w.total, lagMs: w.lagMs, driveMinutes: w.driveMinutes, ...(analyticsError ? { analyticsError } : {}), watchProjected: w.projected });
        if (w.stop) overBudget = w.stop;
      } catch (e) {
        say(`rows check failed: ${(e as Error).message}`);
        // A check that could not run is a check without analytics: it counts toward the fail-closed stop.
        if (analyticsMinutes) {
          const w = watch.check({ minutes: null, now: Date.now(), remainingMs: plannedMs - (Date.now() - driveStart) });
          if (w.stop) overBudget = w.stop;
        }
      }
    }
  })();
  // The noise-only window (D-78): every target polled and checked (≥ 2 S) while only `noise` changes; its group is not
  // theirs, so their rows must not move. Counted per sampled object whose instance lasted the window.
  await firstRoundDone;
  const noiseOnlyStart = Date.now();
  const s0 = await targetRows();
  rowsGrowth.start(s0);
  for (const until = Date.now() + P.NOISE_ONLY_MS; Date.now() < until && !budget(); ) await sleep(Math.min(1_000, until - Date.now()));
  const s1 = await targetRows();
  const kept = s0.map((x, i) => [x, s1[i]!] as const).filter(([a, b]) => b >= a);
  const noiseOnly = { sampled: s0.length, sameInstance: kept.length, rowsPerTarget: kept.map(([a, b]) => b - a), ms: P.NOISE_ONLY_MS };
  say("noise-only window: rows written per sampled target", noiseOnly);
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
  await Promise.all([driver, noiser, watcher]);
  const driveEnd = Date.now();
  // The run's phases in ms from the run's start (the deploy's), for the analytics' minutes after the teardown.
  ev.timeline = { warmMs, driveStartMs: driveStart - runStart, noiseOnlyStartMs: noiseOnlyStart - runStart, writesMs: acks.map((a) => a.at - runStart), driveEndMs: driveEnd - runStart };
  ev.budget = { ...BUDGET, used: { driveMs: Date.now() - driveStart, polls, failedReads }, rowChecks, stopped: overBudget };

  // Latencies: every (target, write) pair, then every (subscriber, write) pair; a pair never seen is a miss. Recorded
  // before a stop throws (D-81, `endDrive`): a stopped run keeps the latencies of the writes it acknowledged.
  const latencies = () => {
    const polled = pairLatencies(acks, reads);
    const subbed = subscriberLatencies(acks, subSeen);
    return {
      boundMs: BOUND_MS,
      writes: acks.length,
      pairs: acks.length * P.TARGETS,
      seen: polled.upper.length,
      missed: polled.missed,
      failedReads,
      // Upper bound (C2 is judged on it): the end of the first read holding the write, less its ack.
      ...summary(polled.upper),
      withinBound: polled.upper.filter((x) => x <= BOUND_MS).length,
      // Lower bound: the start of the read before it (which did not hold it), less the ack; and the gap between the two.
      lowerBound: summary(polled.lower),
      pollContribution: summary(polled.poll),
      subscribers: { pairs: acks.length * P.SUBS, seen: subbed.lat.length, missed: subbed.missed, ...summary(subbed.lat), withinBound: subbed.lat.filter((x) => x <= BOUND_MS).length },
      noiseWrites: noiseN,
      // The driver's cadence: rounds (every target once) and the poll actions' durations as the client saw them.
      driver: { rounds, roundMs: Math.round((driveEnd - driveStart) / Math.max(1, rounds)), actionMs: summary(actionMs) },
      warmMs,
      warmFailed,
    };
  };
  endDrive({
    stopped: overBudget,
    latencies,
    record: (c2, partial) => {
      // A stop's latencies: pairs acknowledged late in the drive may not have been read yet (counted as missed).
      ev.c2 = partial ? { partial: true, ...c2 } : c2;
      say("C2", ev.c2);
      if (partial) {
        for (const c of subs) c.close();
        http.close();
      }
    },
  });

  // Before C1's quiet samples: an object idle for a while is evicted and its counter starts again at 0.
  const rowsAtEnd = await targetRows();
  const sourceAtEnd = await written();
  // D-81: no C1 samples at 10,100 targets on the remote run (run 1's stand); the dry run keeps them.
  const warm = C1_AFTER ? await perWrite(5_000) : [];
  const src = (await status()).sources["global:main"] ?? {};
  for (const c of subs) c.close();
  http.close();
  const rows = c1Rows(cold, warm);
  const mean = (xs: number[]) => Math.round((xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)) * 10) / 10;
  ev.c1 = {
    rowsWrittenPerWrite: C1_AFTER ? { beforeTargets: cold, after: warm, ...rows } : { beforeTargets: cold, after: "not measured (D-81: run 1's stand)" },
    pushTargets: src.targets?.length ?? null,
    layout: src.publish?.layout ?? null,
    lineageDigest: src.publish?.lineage ? digest(src.publish.lineage) : null,
  };
  const per = rowsAtEnd.map((x, i) => [s1[i]!, x] as const).filter(([a, b]) => b >= a).map(([a, b]) => (b - a) / Math.max(1, acks.length));
  const analyticsAtEnd = analyticsMinutes
    ? await analyticsMinutes()
        .then((m) => m.reduce((n, x) => n + x.rows, 0))
        .catch((e: unknown) => ({ error: (e as Error).message.slice(0, 200) }))
    : null;
  ev.rows = {
    // The sampled figures below are `inspect`'s rows.written: each Durable Object instance's in-memory counter, which
    // starts again at 0 when the instance is evicted (on Cloudflare they read 0 for the sampled targets in run 1). The
    // account-wide figure is `analytics`: here at the drive's end, and the whole run in `usage` after the teardown.
    sampledCounters: "inspect rows.written: per-instance in-memory counters, reset on eviction",
    analytics: analyticsMinutes ? { source: "GraphQL Analytics API durableObjectsPeriodicGroups.sum.rowsWritten, the run's namespaces, whole minutes, lags minutes", atDriveEnd: analyticsAtEnd } : null,
    sampledTargets: sampleIdx.length,
    noiseOnly,
    perRatesWritePerTarget: { sameInstance: per.length, mean: mean(per), min: per.length ? Math.min(...per) : null, max: per.length ? Math.max(...per) : null },
    sourceAtWarm,
    perTargetAtWarm: { mean: mean(rowsAtWarm), min: Math.min(...rowsAtWarm), max: Math.max(...rowsAtWarm) },
    perTargetAtEnd: { mean: mean(rowsAtEnd), min: Math.min(...rowsAtEnd), max: Math.max(...rowsAtEnd) },
    sourceAtEnd,
    bootRows,
    allTargetsAtEnd: projection(rowsAtEnd, sourceAtEnd, plannedMs).now,
  };
  say("C1/E1", ev.c1);
  say("rows", ev.rows);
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
  takeLock(); // the dry run holds the heavy lock too (AGENTS.md: one heavy suite at a time)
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
let created: { account: string } | null = null;

/**
 * The account `ember deploy` resolves for the generated project (it names none): CLOUDFLARE_ACCOUNT_ID, else the token's
 * only account. A token with several accounts and no CLOUDFLARE_ACCOUNT_ID is refused (review A-m4): the run never
 * picks whichever Cloudflare lists first.
 */
async function resolveAccount(): Promise<string> {
  const id = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (id) return id;
  const accounts = (await (await api("https://api.cloudflare.com/client/v4/accounts")).json()) as { success?: boolean; result?: Array<{ id: string }> };
  if (!accounts.success) throw new Error("listing the token's accounts failed");
  const ids = accounts.result ?? [];
  if (ids.length !== 1) throw new Error(`the token reaches ${ids.length} accounts: set CLOUDFLARE_ACCOUNT_ID to the one to run on`);
  return ids[0]!.id;
}

/** The account's Workers, R2 buckets and DO namespaces: totals, and this run's (`ember-bench-rr2-<run>*`). Counts only. */
async function inventory(cf: CfClient) {
  const request = cf.request.bind(cf) as unknown as CfRequest;
  const [workers, buckets, namespaces, queues] = await Promise.all([listWorkers(request), listBuckets(request), listNamespaces(request), listQueues(request)]);
  const mine = (n: string | undefined) => !!n && n.startsWith(WORKER);
  const ours = namespaces.filter((n) => mine(n.script));
  return {
    totals: { workers: workers.length, r2Buckets: buckets.length, doNamespaces: namespaces.length, queues: queues.length },
    run: { workers: workers.filter(mine).length, r2Buckets: buckets.filter(mine).length, doNamespaces: ours.length, queues: queues.filter(mine).length },
    namespaceIds: ours.map((n) => n.id),
    // Labelled by class for the usage (never the id): the Shard and the System namespaces.
    namespaces: ours.map((n, i) => ({ id: n.id, label: n.class ?? `namespace ${i + 1}` })),
  };
}

/**
 * The rows the run's namespaces have written so far, from the account's analytics (they lag by a minute or more). Set by
 * the remote run; the rows watch uses it next to the sampled targets, whose `inspect` counters read 0 on Cloudflare in
 * the first run (the watch then saw only the boot floor).
 */
let analyticsMinutes: (() => Promise<MinuteRows>) | null = null;
/**
 * The one place the remote run's token comes from (Mira on #377): every Cloudflare request after the deploy goes
 * through `api`, which takes the current token at the moment of the request (`tokenFetch`); the token is resolved again
 * once a minute (`wrangler auth token` refreshes the OAuth token, which lives an hour, once it has expired) and right
 * after a 401/403. Run 1's teardown failed on a token resolved at the run's start.
 */
const tokens = new TokenSource({
  resolve: () => {
    const t = resolveToken();
    if (!secrets.includes(t)) secrets = [...secrets, t];
    return t;
  },
  maxAgeMs: 60_000,
});
const api = tokenFetch(tokens, fetch);
/** A Cloudflare client whose token is `api`'s, taken at each request (the one given here is replaced). */
const cfFor = (account: string) => new CfClient({ accountId: account, token: "replaced-per-request", fetch: api });
const runRowsByMinute = (account: string, ids: string[], from: number) => analyticsRowsByMinute({ fetch: api, token: "replaced-per-request", account, namespaceIds: ids, from, now: Date.now() });
/** The run's start (the deploy's): the timeline's zero. */
let runStart = Date.now();

/** The run's window and DO namespaces, kept in memory for the analytics read after the teardown (never in evidence). */
let usage: { from: number; to: number; namespaces: Array<{ id: string; label: string }> } | null = null;

async function remote(): Promise<void> {
  takeLock();
  const account = await resolveAccount();
  const cf = cfFor(account);
  const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
  secrets = [...secrets, account, subdomain];
  const before = await inventory(cf);
  ev.account = { before: { totals: before.totals, run: before.run } };
  say("account before the run (counts)", ev.account);
  if (Object.values(before.run).some((n) => n > 0)) throw new Error(`resources named ${WORKER}* exist before the run: run \`teardown\` first`);
  created = { account };
  const from = Date.now();
  runStart = from;
  // Teardown, then the usage read, on every way out of the run (`runLifecycle`): a run that stopped on its budget or
  // failed still gets its resources removed and its actual cost and rows read; a failed usage read never hides the
  // run's own error or exit code.
  const end = await runLifecycle({
    run: async () => {
      try {
        writeProject(account);
        // `deploy` takes a token, not a fetch: the current one, a minute old at most; it runs for a few minutes.
        const r = await deploy(loadProject(ROOT), { env: RUN, adminToken: ADMIN, registry: false, token: tokens.get(), wait: { timeoutMs: 180_000 }, message: "R-r2", log: (l) => say(`  deploy ${l}`) });
        ev.deploy = { replicas: r.replicas ?? null };
        const inv = await inventory(cf);
        usage = { from, to: from, namespaces: inv.namespaces };
        ev.namespaces = { count: inv.namespaces.length, labels: inv.namespaces.map((n) => n.label) };
        const ids = inv.namespaceIds;
        analyticsMinutes = () => runRowsByMinute(account, ids, from);
        if (r.replicas?.layout !== "pull") throw new Error(`the deploy did not choose the pull layout: ${JSON.stringify(r.replicas)}`);
        await measure(`https://${WORKER}.${subdomain}.workers.dev`);
      } finally {
        if (usage) usage.to = Date.now();
      }
    },
    teardown: () => teardown(account),
    retryDelay: async () => void (await sleep(60_000)),
    // Analytics after the teardown (nothing of the run is up while it waits for them): what the run actually used.
    usage: async () => (usage ? readUsage(account, usage) : null),
    log: (l) => say(l),
  });
  created = null;
  ev.outcome = end.outcome;
  if (end.error) ev.error = end.error.slice(0, 500);
  ev.teardownClean = end.teardownClean;
  ev.usage = end.usage;
  say("outcome", { outcome: end.outcome, teardownClean: end.teardownClean }, "usage (analytics)", end.usage);
  if (end.exitCode) process.exitCode = 1;
}

async function teardown(account?: string): Promise<boolean> {
  // Every request below takes the current token at its own moment (`api`): an expiry during the teardown costs one
  // refused request, then the refreshed token (run 1's teardown failed on a token resolved at the run's start).
  account ??= await resolveAccount();
  secrets = [...secrets, account];
  if (!existsSync(join(ROOT, "ember.json"))) writeProject(account);
  const cf = cfFor(account);
  const once = () => destroy(loadProject(ROOT), { env: RUN, yes: true, token: "replaced-per-request", fetch: api, log: (l) => say(`  destroy ${l}`) });
  const out = await once().catch((e: unknown) => ({ deleted: [] as string[], warnings: [String(e)], kept: [] as string[] }));
  // `ember destroy` sends only the replicas bucket's DELETE, which R2 refuses while it holds objects (the pull layout's
  // bucket always does: #375): with the Worker gone, the objects are deleted here, then the bucket. Only this run's
  // bucket (Gitar on #377: `emptyBucket` itself refuses any other name before a request).
  const bucket = `${WORKER}-replicas`;
  if (bucket !== `ember-bench-rr2-${RUN}-replicas`) throw new Error("the replicas bucket is not this run's");
  let emptied: { deleted: number; left: number | null } | null = null;
  if ((await cf.request("GET", `/r2/buckets/${bucket}`)).success) {
    const request = cf.request.bind(cf) as unknown as CfRequest;
    emptied = await emptyBucket(request, request as unknown as CfDelete, bucket, { perSecond: 3, deadlineMs: 30 * 60_000 }).catch((e: unknown) => {
      say(`emptying the replicas bucket failed: ${(e as Error).message}`);
      return null;
    });
    const d = await cf.request("DELETE", `/r2/buckets/${bucket}`);
    say(`replicas bucket: ${emptied ? `${emptied.deleted} objects deleted, ${emptied.left ?? "unknown"} left` : "not emptied"}; bucket DELETE ${d.success ? "ok" : d.status}`);
  }
  // A deleted script's namespaces may take a moment to go: listed again for up to a minute while only they remain.
  let after = await inventory(cf);
  for (let i = 0; i < 4 && after.run.doNamespaces && !after.run.workers; i++) {
    await sleep(15_000);
    after = await inventory(cf);
  }
  ev.teardown = { deleted: out.deleted.length, warnings: out.warnings.length, bucketObjectsDeleted: emptied?.deleted ?? 0, workersLeft: after.run.workers, bucketsLeft: after.run.r2Buckets, doNamespacesLeft: after.run.doNamespaces, queuesLeft: after.run.queues };
  ev.account = { ...((ev.account as object | undefined) ?? {}), after: { totals: after.totals, run: after.run } };
  say("teardown", ev.teardown, "account after (counts)", after.totals);
  return Object.values(after.run).every((n) => n === 0);
}

/**
 * The run's usage from the account's analytics (GraphQL, account-level datasets only: no zone), read after the
 * teardown once the last minute has landed (they lag by minutes): DO requests, active time, rows written and read for
 * the run's namespaces (per namespace, by class, and per minute of the run), the Worker's requests and the replicas
 * bucket's operations by R2 class. A GraphQL answer carrying any error is a failed read (`gqlAccount`), never partial
 * totals: retried, then the usage records the error. One minute window for every query (`minuteWindow`). The
 * list-price cost is computed as if no monthly allowance were left (PLAN §18's prices; R2 classes per
 * https://developers.cloudflare.com/r2/pricing/, deletes free).
 */
async function readUsage(account: string, u: { from: number; to: number; namespaces: Array<{ id: string; label: string }> }) {
  type Groups = Record<string, any[]>;
  const gql = async (query: string, variables: Record<string, unknown>): Promise<Groups> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await api("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, ...variables } }) });
        return gqlAccount<Groups>((await r.json()) as never);
      } catch (e) {
        if (attempt >= 3) throw e;
        await sleep(20_000); // past the token source's minute, so a refused token is resolved again
      }
    }
  };
  const w = minuteWindow(u.from, u.to);
  const ids = u.namespaces.map((n) => n.id);
  const lastMinute = toMinute(u.to - 60_000);
  // Wait (≤ 15 min) until the DO dataset holds the drive's last minute.
  for (const until = Date.now() + 15 * 60_000; ; ) {
    const a = await gql(`query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){dimensions{datetimeMinute}}}}}`, { s: w.s, e: w.e, n: ids });
    if ((a.durableObjectsPeriodicGroups ?? []).some((g) => toMinute(g.dimensions.datetimeMinute) >= lastMinute) || Date.now() > until) break;
    await sleep(30_000);
  }
  const doP = await gql(`query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{activeTime cpuTime rowsRead rowsWritten} dimensions{datetimeMinute namespaceId}}}}}`, { s: w.s, e: w.e, n: ids });
  const doI = await gql(`query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:10000,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{namespaceId}}}}}`, { s: w.s, e: w.e, n: ids });
  const wk = await gql(`query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:10000,filter:{scriptName_in:$w,datetime_geq:$s,datetime_leq:$e}){sum{requests errors subrequests}}}}}`, { s: w.s, e: w.e, w: [WORKER] });
  const r2 = await gql(`query($a:String!,$s:Time!,$e:Time!,$b:String!){viewer{accounts(filter:{accountTag:$a}){r2OperationsAdaptiveGroups(limit:10000,filter:{bucketName:$b,datetime_geq:$s,datetime_leq:$e}){sum{requests} dimensions{actionType}}}}}`, { s: w.s, e: w.e, b: `${WORKER}-replicas` }).catch((x: unknown) => ({ error: (x as Error).message.slice(0, 300) }));
  const label = (id: string) => u.namespaces.find((n) => n.id === id)?.label ?? "unlisted";
  const p = doP.durableObjectsPeriodicGroups ?? [];
  const inv = doI.durableObjectsInvocationsAdaptiveGroups ?? [];
  const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);
  const perNamespace: Record<string, { rowsWritten: number; rowsRead: number; activeS: number; requests: number; errors: number }> = {};
  for (const n of u.namespaces) perNamespace[n.label] = { rowsWritten: 0, rowsRead: 0, activeS: 0, requests: 0, errors: 0 };
  for (const g of p) {
    const x = (perNamespace[label(g.dimensions.namespaceId)] ??= { rowsWritten: 0, rowsRead: 0, activeS: 0, requests: 0, errors: 0 });
    x.rowsWritten += g.sum.rowsWritten;
    x.rowsRead += g.sum.rowsRead;
    x.activeS += g.sum.activeTime / 1e6;
  }
  for (const g of inv) {
    const x = (perNamespace[label(g.dimensions.namespaceId)] ??= { rowsWritten: 0, rowsRead: 0, activeS: 0, requests: 0, errors: 0 });
    x.requests += g.sum.requests;
    x.errors += g.sum.errors;
  }
  for (const x of Object.values(perNamespace)) x.activeS = Math.round(x.activeS);
  // Rows written per minute of the run, all namespaces, keyed by the minute's offset from the run's start minute.
  const start = Date.parse(toMinute(u.from));
  const perMinute = new Map<number, number>();
  for (const g of p) {
    const m = Math.round((Date.parse(toMinute(g.dimensions.datetimeMinute)) - start) / 60_000);
    perMinute.set(m, (perMinute.get(m) ?? 0) + g.sum.rowsWritten);
  }
  const activeS = sum(p, (g) => g.sum.activeTime) / 1e6;
  const rowsWritten = sum(p, (g) => g.sum.rowsWritten);
  const rowsRead = sum(p, (g) => g.sum.rowsRead);
  const doRequests = sum(inv, (g) => g.sum.requests);
  const workerRequests = sum(wk.workersInvocationsAdaptive ?? [], (g) => g.sum.requests);
  const byAction = "error" in r2 ? null : Object.fromEntries((r2.r2OperationsAdaptiveGroups ?? []).map((o) => [o.dimensions.actionType as string, o.sum.requests as number]));
  const classes = byAction ? r2Classes(byAction) : null;
  const gbS = activeS * 0.125;
  const usd = rowsWritten * 1e-6 + doRequests * 0.15e-6 + gbS * 12.5e-6 + rowsRead * 0.001e-6 + workerRequests * 0.3e-6 + (classes?.A ?? 0) * 4.5e-6 + (classes?.B ?? 0) * 0.36e-6;
  return {
    note: "GraphQL Analytics API, account-level datasets, one minute window around the run; an answer carrying any error is a failed read, never partial totals. R2 classes per https://developers.cloudflare.com/r2/pricing/ (DeleteObject, DeleteBucket and AbortMultipartUpload are free).",
    window: { s: w.s, e: w.e },
    namespaces: { matched: u.namespaces.length, perNamespace },
    rowsWrittenPerMinute: [...perMinute.entries()].sort((a, b) => a[0] - b[0]).map(([minute, rows]) => ({ minute, rows })),
    doRequests,
    doErrors: sum(inv, (g) => g.sum.errors),
    activeS: Math.round(activeS),
    gbS: Math.round(gbS),
    rowsWritten,
    rowsRead,
    workerRequests,
    workerSubrequests: sum(wk.workersInvocationsAdaptive ?? [], (g) => g.sum.subrequests),
    r2: "error" in r2 ? { error: r2.error } : { classA: classes!.A, classB: classes!.B, free: classes!.free, unknown: classes!.unknown, byAction },
    usdListPrice: +usd.toFixed(2),
  };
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
      if (created) ev.aborted = { teardownClean: await teardown(created.account) };
    } catch (e) {
      ev.aborted = { teardownClean: false };
      say(`teardown after SIGINT failed: ${(e as Error).message}`);
    }
    ev.outcome = "stopped";
    ev.error = "SIGINT";
    // The usage read after the teardown on this way out too, in its own try/catch (a second SIGINT skips it).
    try {
      if (created && usage) {
        usage.to = Date.now();
        ev.usage = await readUsage(created.account, usage);
      }
    } catch (e) {
      ev.usage = { error: (e as Error).message.slice(0, 300) };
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
  ev.outcome ??= process.exitCode ? "failed" : "ok";
  finished = true;
  flush(process.exitCode === undefined || process.exitCode === 0);
} catch (e) {
  say(`failed: ${(e as Error).message}`);
  ev.outcome = outcomeOf(e);
  ev.error = (e as Error).message.slice(0, 500);
  finished = true;
  flush(false);
  process.exitCode = 1;
} finally {
  releaseLock();
}
