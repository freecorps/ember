// Offline analysis of R8's evidence (docs/spikes/remote/auth-shards-r8.md; written by scripts/auth-r8.ts): per-operation
// Auth DO CPU at N = 1 and N = 8, the ramps, the scaling verdict, Q12's Worker path, the c4a-11 timing pairs. No network.
//
//   bun docs/spikes/remote/scripts/auth-r8-analyze.ts        → evidence/auth-r8-analysis.json (remote evidence)
//   bun docs/spikes/remote/scripts/auth-r8-analyze.ts --dry  → evidence/auth-r8-dry-analysis.json (the dry run's)
//   bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label run2  → N = 8 from evidence/auth-r8-n8-run2.json (a
//        labelled re-run, `auth-r8.ts run --n 8 --label run2`), N = 1 from auth-r8-n1.json; writes auth-r8-analysis-run2.json
//   bun docs/spikes/remote/scripts/auth-r8-analyze.ts --label run2-attempt4 --n1-label cal2  → N = 1 from
//        evidence/auth-r8-n1-cal2.json instead (a labelled N = 1 run, `auth-r8.ts run --n 1 --label cal2`); writes
//        auth-r8-analysis-run2-attempt4-n1-cal2.json (or auth-r8-analysis-n1-cal2.json without `--label`)
//   … --n1-label unlabelled,cal2,draw3  → D-110: T1 is the median of the three N = 1 runs' T (`unlabelled` is
//        auth-r8-n1.json); `t1Draws` records each; `n.1` is the median draw's analysis; → …-n1-unlabelled-cal2-draw3.json
//   … --label <x> of a `timing` run (D-113, `auth-r8.ts timing --n 8 --label <x>`): its timing pairs only (no steps, no
//        ramp: no verdict, `timingOnly`); `--dry --label <x>` reads a labelled dry run (auth-r8-dry-n8-<x>.json)
//
// B1's method (auth-b1-analyze.ts), per Auth shard: every Auth object reports one `durableObjectsPeriodicGroups` event
// per ~60 s period while active, stamped at the period's start; an event's period ends at most 60 s later or where
// the object's next event starts. An event overlapping a step by ≥ 30 s is one sample: its CPU divided by the
// operations completed in the overlap. At N = 8 an operation's work is not all on its user's home shard (the remote
// limiter `consume`, the directory, the pad), so the per-operation figure is the step's CPU over every shard divided
// by the step's operations; the per-shard split (CPU-s/s, and per its own operations) is reported beside it.
// The dry run has no CPU counter: its per-operation rows and Auth requests come from the probe (scripts/auth-r8.ts).
//
// Added for the re-run (D-107); every new field is additive, and run 1's evidence (which has none of their inputs)
// still analyses, with them null:
// - `calibration`: per shard, CPU per calibration unit (its periods overlapping the calibration window), its colo, the
//   max over the median, and the shards over 1.4 × the median (`slowShards`); the dry run's basis is wall time;
// - `invocationStatus`: Cloudflare's invocations per `status|type`, per fixed step and in all (run 1: "unknown");
// - per shard in every step and ramp row: offered, served, skipped and failed (the partitioned load generator's);
// - `verdict.n1Reference` (the N = 1 files, their SHA-256 and T), `verdict.verdictStepSizedFromT1` and `t1Consistent`:
//   against an N = 1 reference other than the one the verdict step was sized from, `result` says it is not a verdict;
// - across N: `matchedRate` (N = 8's per-shard CPU per mix op against N = 1's ramp interpolated at the same per-shard
//   rate), `verdict.perOpScalingBasis` (the fixed steps ran each N = 8 shard at 1/N of the rate), and
//   `verdict.shards` (each shard at the verdict step against the knee, with its calibration factor).
// Added for D-113 (additive; evidence before it reads null there): the timing pairs' `stratified` tables, recomputed
// from the samples and their per-sample attribution with the harness's own code (`auth-r8/stats.ts`), and
// `stratifiedMatchesHarness` (the recomputation equals what the harness wrote); `design`, `usersPerShard`, `balance`.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { overMedian, stratifiedTables } from "../auth-r8/stats.ts";

const DRY = process.argv.includes("--dry");
const EVIDENCE = join(import.meta.dir, "../evidence");
const labelAt = process.argv.indexOf("--label");
const LABEL = labelAt >= 0 ? process.argv[labelAt + 1] : undefined;
// `--label` given without its value must not fall back to the unlabelled files (run 1's).
if (labelAt >= 0 && (LABEL === undefined || LABEL.startsWith("--"))) throw new Error("--label needs a value ([a-z0-9-])");
// `--dry --label x`: a labelled dry run (`auth-r8.ts dry --label x`, D-113), N = 1 from the committed dry N = 1.
if (LABEL !== undefined && !/^[a-z0-9][a-z0-9-]{0,30}$/.test(LABEL)) throw new Error("--label: a run's label ([a-z0-9-])");
const n1At = process.argv.indexOf("--n1-label");
const N1_LABEL = n1At >= 0 ? process.argv[n1At + 1] : undefined;
if (n1At >= 0 && (N1_LABEL === undefined || N1_LABEL.startsWith("--"))) throw new Error("--n1-label needs a value ([a-z0-9-])");
/** D-110: several comma-separated labels (an odd number, distinct; `unlabelled` names run 1's auth-r8-n1.json), T1 their median. */
const N1_LIST = N1_LABEL?.split(",") ?? [];
if (N1_LABEL !== undefined && (DRY || N1_LIST.some((x) => !/^[a-z0-9][a-z0-9-]{0,30}$/.test(x)) || N1_LIST.length % 2 === 0 || new Set(N1_LIST).size !== N1_LIST.length))
  throw new Error("--n1-label: one remote N = 1 run's label, or an odd number of distinct ones, comma-separated ([a-z0-9-]; `unlabelled` is auth-r8-n1.json)");
/** N = 1's evidence is the first run's unless `--n1-label` names others; `--label` names N = 8's re-run (auth-r8.ts `--label`). */
const file = (n: number, label = n === 8 ? LABEL : undefined) => join(EVIDENCE, `auth-r8${DRY ? "-dry" : ""}-n${n}${label && label !== "unlabelled" ? `-${label}` : ""}.json`);
const n1Files = N1_LIST.length ? N1_LIST.map((l) => file(1, l)) : [file(1)];
// A named file that is missing is an error, never a silent analysis of the other N alone.
for (const f of [...(LABEL !== undefined ? [file(8)] : []), ...(N1_LIST.length ? n1Files : [])]) if (!existsSync(f)) throw new Error(`no evidence at ${f}`);
const r3 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

/** The pass condition (auth-shards-r8.md "The scaling statement"), fixed before the run. */
const SCALE_TARGET = 6;
const SERVED_MIN = 0.95;
const ERRORS_MAX = 0.01;
const MIX_SUM = 1095.6;

type AuthEvent = { t: string; shard: number | null; cpuMs: number; activeMs: number; rowsWritten: number; rowsRead: number };
type Ev = Record<string, any>;

/**
 * The timing pairs as the harness wrote them, plus D-113's stratified tables recomputed from the raw samples and their
 * attribution (null for evidence before D-113, which has no attribution).
 */
function timingOf(t: Ev) {
  const stratified = t.attribution ? { agent: stratifiedTables(t.samples?.agent ?? {}, t.attribution.agent), orchestrator: stratifiedTables(t.samples?.orchestrator ?? {}, t.attribution.orchestrator) } : null;
  return {
    agent: t.agent,
    orchestrator: t.orchestrator,
    statuses: { agent: t.agentStatuses, orchestrator: t.orchestratorStatuses },
    invalid: t.invalid ?? null,
    design: t.design ?? null,
    usersPerShard: t.usersPerShard ?? null,
    decides: t.decides ?? null,
    agentColo: t.agentColo ?? null,
    agentSeed: t.agentSeed ?? null,
    balance: t.balance ?? null,
    stratified,
    // The harness's tables and this recomputation from the same samples must agree (null: nothing to compare).
    stratifiedMatchesHarness: stratified && t.stratified ? JSON.stringify(stratified) === JSON.stringify(t.stratified) : null,
  };
}

function analyze(n: number, ev: Ev) {
  const byShard = new Map<number, (AuthEvent & { at: number; until: number })[]>();
  for (const e of (ev.analytics?.authEvents ?? []) as AuthEvent[]) {
    const k = e.shard ?? -1;
    if (!byShard.has(k)) byShard.set(k, []);
    byShard.get(k)!.push({ ...e, at: Date.parse(e.t), until: 0 });
  }
  for (const xs of byShard.values()) {
    xs.sort((a, b) => a.at - b.at);
    xs.forEach((e, i) => (e.until = Math.min(e.at + 60_000, xs[i + 1]?.at ?? Infinity)));
  }
  const eventsIn = (start: number, end: number, min = 30_000) => {
    const out: { shard: number; e: AuthEvent & { at: number; until: number }; overlap: number }[] = [];
    for (const [shard, xs] of byShard) for (const e of xs) {
      const overlap = Math.min(e.until, end) - Math.max(e.at, start);
      if (overlap >= min) out.push({ shard, e, overlap });
    }
    return out;
  };

  function opStat(step: Ev) {
    const start = Date.parse(step.startedAt);
    const durS = step.offered / step.rate;
    const end = start + durS * 1000;
    const served = step.offered ? step.ok / step.offered : 1;
    const xs = eventsIn(start, end);
    // Every shard's CPU in the window over the step's operations in it (operations spread evenly over the step).
    const opsIn = (overlapMs: number) => step.rate * (overlapMs / 1000) * served;
    const periods = new Map<number, { cpu: number; rows: number; ops: number }>();
    for (const x of xs) {
      // Periods are matched across shards by their start minute: one sample per minute of the step.
      const m = Math.floor(x.e.at / 60_000);
      const p = periods.get(m) ?? { cpu: 0, rows: 0, ops: 0 };
      p.cpu += x.e.cpuMs;
      p.rows += x.e.rowsWritten;
      p.ops = Math.max(p.ops, opsIn(x.overlap));
      periods.set(m, p);
    }
    const samples = [...periods.values()].filter((p) => p.ops > 0).map((p) => p.cpu / p.ops);
    const perShard: Record<string, { cpuSPerS: number | null; okShare: number; cpuMsPerOwnOp: number | null }> = {};
    for (const [shard] of byShard) {
      const mine = xs.filter((x) => x.shard === shard);
      const loadS = mine.reduce((a, x) => a + x.overlap, 0) / 1000;
      const cpu = mine.reduce((a, x) => a + x.e.cpuMs, 0);
      const own = (step.okByShard?.[shard] ?? 0) / step.ok || 0;
      perShard[shard] = { cpuSPerS: loadS ? r3(cpu / 1000 / loadS) : null, okShare: r3(own) ?? 0, cpuMsPerOwnOp: loadS && own ? r3(cpu / (step.rate * served * own * loadS)) : null };
    }
    return {
      op: step.op,
      minutes: samples.length,
      doCpuMs: r3(median(samples)),
      doCpuMsMin: r3(samples.length ? Math.min(...samples) : null),
      doCpuMsMax: r3(samples.length ? Math.max(...samples) : null),
      rowsWrittenPerOp: r3(median([...periods.values()].filter((p) => p.ops > 0).map((p) => p.rows / p.ops))),
      // The dry run's probe (Auth shards' rows; Auth namespace requests = calls through the package's Auth stubs).
      probe: step.probe ? { rowsPerOk: step.probe.perOk?.rows ?? null, authRequestsPerOk: step.probe.perOk?.requests ?? null, requests: step.probe.requests } : null,
      perShard,
      p50: step.p50,
      p99: step.p99,
      ok: step.ok,
      failed: step.failed,
      skipped: step.skipped,
      okByShard: step.okByShard,
      byShard: step.byShard ?? null,
      rate: step.rate,
      grants: step.grants ?? 0,
      renewals: step.renewals ?? 0,
    };
  }

  const ops: Record<string, ReturnType<typeof opStat>> = {};
  for (const [op, step] of Object.entries((ev.steps ?? {}) as Record<string, Ev>)) if (step?.op) ops[op] = opStat(step);

  const ramp = ((ev.ramp?.rows ?? []) as Ev[]).map((row) => {
    const first = Object.entries(row.ops as Record<string, Ev>).find(([k]) => k !== "_probe")?.[1];
    const start = Date.parse(first?.startedAt ?? "");
    const xs = Number.isFinite(start) ? eventsIn(start, start + 56_000, 20_000) : [];
    const perShard: Record<string, number | null> = {};
    for (const [shard] of byShard) {
      const mine = xs.filter((x) => x.shard === shard);
      const loadS = mine.reduce((a, x) => a + x.overlap, 0) / 1000;
      perShard[shard] = loadS ? r3(mine.reduce((a, x) => a + x.e.cpuMs, 0) / 1000 / loadS) : null;
    }
    const loads = Object.values(perShard).filter((x): x is number => x !== null);
    const mean = loads.length ? loads.reduce((a, b) => a + b, 0) / loads.length : null; // the shards with a load figure, not N (one without would pull the mean down)
    return {
      u: row.u,
      offeredPerSec: row.offeredPerSec,
      okPerSec: row.okPerSec,
      served: row.served,
      errorRate: row.errorRate,
      gsP50: row.gsP50,
      okByShard: row.okByShard,
      offeredByShard: row.offeredByShard ?? null,
      skippedByShard: row.skippedByShard ?? null,
      failedByShard: row.failedByShard ?? null,
      servedByShard: row.servedByShard ?? null,
      cpuSPerSByShard: perShard,
      cpuSPerSTotal: loads.length ? r3(loads.reduce((a, b) => a + b, 0)) : null,
      maxOverMean: mean ? r3(Math.max(...loads) / mean) : null,
      // The op-count imbalance (agents' own count by the shard each request named): max share over 1/N.
      okMaxOverMean: row.okByShard ? r3((Math.max(...(Object.values(row.okByShard) as number[])) / (Object.values(row.okByShard) as number[]).reduce((a, b) => a + b, 0)) * n) : null,
      probe: row.ops?._probe ? { rowsWritten: row.ops._probe.rowsWritten, authRequests: row.ops._probe.requestsTotal } : null,
    };
  });
  const T = ramp.length ? Math.max(...ramp.map((r) => r.okPerSec)) : null;
  const saturatedAt = ev.ramp?.stopped ?? null;

  // Q12 (D-74): Auth requests per Worker-path operation against the DO path's (remote: per-minute invocations over the
  // step's operations; dry: the probe's calls through the Auth stubs).
  const inv = (ev.analytics?.authInvocations ?? []) as { minute: string; requests: number }[];
  const requestsPerOp = (op: string) => {
    const s = ev.steps?.[op];
    if (!s) return null;
    if (DRY) return s.probe?.perOk?.requests ?? null;
    let reqs = 0;
    let oks = 0;
    for (const [m, c] of Object.entries((s.okByMinute ?? {}) as Record<string, number>)) {
      const row = inv.filter((x) => x.minute.slice(0, 16) === m).reduce((a, x) => a + x.requests, 0);
      if (c < 0.9 * s.rate * 50) continue; // whole minutes of the step only (steps run :05–:55)
      reqs += row;
      oks += c;
    }
    return oks ? r3(reqs / oks) : null;
  };
  const q12 = Object.fromEntries(["gs", "gsW", "r", "rW"].map((op) => [op, { authRequestsPerOp: requestsPerOp(op), p50: ev.steps?.[op]?.p50 ?? null, p99: ev.steps?.[op]?.p99 ?? null, grants: ev.steps?.[op]?.grants ?? null, renewals: ev.steps?.[op]?.renewals ?? null, ok: ev.steps?.[op]?.ok ?? null }]));

  // Rows the seed wrote, from the per-object periodic events read after the run (settled), summed over every Auth shard
  // for the minutes from "before seeding" to "seeding at <users>". `rowsPerSeededUser` is the harness's reading during
  // the run: at N = 8 in run 1 it was taken while only one shard's seed minute had reached the counters (2.02, not 16).
  const seedRowsSettled = (() => {
    const b = (ev.budget ?? []) as { at: string; when: string }[];
    const from = b.find((x) => x.at === "before seeding")?.when;
    const to = b.filter((x) => x.at.startsWith("seeding at ")).at(-1)?.when;
    const users = ev.seedDigest?.users;
    if (DRY || !from || !to || !users || !ev.analytics?.authEvents) return null;
    const [lo, hi] = [from.slice(0, 16), to.slice(0, 16)];
    const evs = (ev.analytics.authEvents as AuthEvent[]).filter((e) => e.t.slice(0, 16) >= lo && e.t.slice(0, 16) <= hi);
    const rows = evs.reduce((a, e) => a + e.rowsWritten, 0);
    return { rows, perUser: r3(rows / users), shards: new Set(evs.map((e) => e.shard)).size, minutes: [lo, hi] };
  })();

  // The calibration (D-107): each shard's CPU in its periods overlapping the calibration window, over its units. The
  // harness leaves ≥ 65 s idle on either side, so those periods hold the calibration alone; `sharedWith` names any
  // other window a period overlaps (then the shard's figure is an upper bound).
  const windows = ((ev.analytics?.windows ?? []) as Ev[]).map((w) => ({ label: w.label as string, s: Date.parse(w.start), e: Date.parse(w.end) }));
  const calibration = Object.fromEntries(
    Object.entries((ev.calibration ?? {}) as Record<string, Ev>).map(([label, c]) => {
      const start = Date.parse(c.startedAt);
      const end = Date.parse(c.endedAt);
      const shards = ((c.shards ?? []) as Ev[]).map((x) => {
        const evs = (byShard.get(x.shard) ?? []).filter((e) => Math.min(e.until, end) - Math.max(e.at, start) > 0);
        const cpuMs = evs.length ? evs.reduce((a, e) => a + e.cpuMs, 0) : null;
        const sharedWith = [...new Set(evs.flatMap((e) => windows.filter((w) => w.label !== label && Math.min(e.until, w.e) - Math.max(e.at, w.s) > 0).map((w) => w.label)))];
        // `failedCalls`: burn calls that threw (their partial CPU, if any, is in the periods: the figure is then an upper
        // bound). No completed unit: no figure, rather than a division by 0.
        return { shard: x.shard as number, colo: (x.colo ?? null) as string | null, units: x.units as number, failedCalls: (x.failedCalls ?? 0) as number, wallMsPerUnit: (x.wallMsPerUnit ?? null) as number | null, cpuMs: r3(cpuMs), cpuMsPerUnit: cpuMs === null || !(x.units > 0) ? null : r3(cpuMs / x.units), periods: evs.length, sharedWith };
      });
      const cpu = shards.some((x) => x.cpuMsPerUnit !== null);
      const rule = overMedian(Object.fromEntries(shards.map((x) => [x.shard, cpu ? x.cpuMsPerUnit : x.wallMsPerUnit])));
      return [label, { basis: cpu ? "Cloudflare CPU ms per unit" : "wall ms per unit (local, no CPU counter)", unit: c.unit ?? null, shards, median: r3(rule.median), max: r3(rule.max), maxOverMedian: rule.maxOverMedian, ratio: rule.ratio, slowShards: rule.over, clean: shards.every((x) => !x.sharedWith.length) }];
    }),
  );
  // Each shard's calibration factor (its value over the median), from the last calibration (after the ramp, else after
  // the smoke), and its colo.
  const lastCal = (calibration["cal-ramp"] ?? calibration["cal-smoke"] ?? null) as Ev | null;
  const calFactor: Record<string, number | null> = {};
  const colos: Record<string, string | null> = {};
  for (const x of (lastCal?.shards ?? []) as Ev[]) {
    const v = lastCal!.basis.startsWith("Cloudflare") ? x.cpuMsPerUnit : x.wallMsPerUnit;
    calFactor[String(x.shard)] = v !== null && lastCal!.median ? r3(v / lastCal!.median) : null;
    colos[String(x.shard)] = x.colo;
  }
  for (const c of Object.values(calibration) as Ev[]) for (const x of c.shards as Ev[]) colos[String(x.shard)] ??= x.colo;

  // Cloudflare's invocations by `status|type` (D-107), per fixed step (its whole minutes, as `requestsPerOp`) and over
  // every minute read. Cloudflare's `errors` counts every invocation whose status is not `success`, which includes
  // `clientDisconnected`: on `jsrpc`, the caller's side of an RPC that had returned its result, not a failed
  // operation. Run 1 queried neither dimension ("unknown|unknown"), and its `errors` were that: ≈ every `gs`/`r`/`su`
  // invocation, with 0 failed operations in the load generator. So `errors` is never read as failures here: each key
  // says whether its status is one (`failure`: null when the status was not queried), `failureErrors` sums the keys
  // that are, and each step carries the load generator's own `ok` and `failed` beside Cloudflare's figures.
  const NOT_FAILURES = new Set(["success", "clientDisconnected"]);
  const statusKey = (x: Ev) => `${x.status ?? "unknown"}|${x.type ?? "unknown"}`;
  const byStatus = (rows: Ev[]) => {
    const out: Record<string, { requests: number; errors: number; failure: boolean | null }> = {};
    for (const x of rows) {
      const o = (out[statusKey(x)] ??= { requests: 0, errors: 0, failure: x.status == null ? null : !NOT_FAILURES.has(x.status) });
      o.requests += x.requests ?? 0;
      o.errors += x.errors ?? 0;
    }
    return out;
  };
  const failureErrors = (by: ReturnType<typeof byStatus>) => {
    const xs = Object.values(by);
    return xs.some((x) => x.failure === null) ? null : xs.filter((x) => x.failure).reduce((a, x) => a + x.errors, 0);
  };
  const statusQueried = (inv as Ev[]).some((x) => x.status != null);
  const invocationStatus = DRY
    ? null
    : {
        statusQueried,
        errorsMeaning: statusQueried
          ? "Cloudflare's errors: invocations whose status is not success; `failure` marks the statuses that are failures (all but success and clientDisconnected)"
          : "status and type not queried in this run: Cloudflare's errors are invocations whose status is not success, clientDisconnected included (run 1's: clientDisconnected on jsrpc), not failed operations; the load generator's `failed` counts those",
        all: byStatus(inv as Ev[]),
        failureErrors: failureErrors(byStatus(inv as Ev[])),
        steps: Object.fromEntries(
          Object.entries((ev.steps ?? {}) as Record<string, Ev>).map(([op, s]) => {
            const whole = new Set(Object.entries((s.okByMinute ?? {}) as Record<string, number>).filter(([, c]) => c >= 0.9 * s.rate * 50).map(([m]) => m));
            const by = byStatus((inv as Ev[]).filter((x) => whole.has(x.minute.slice(0, 16))));
            return [op, { byStatus: by, failureErrors: failureErrors(by), loadgen: { ok: s.ok ?? null, failed: s.failed ?? null } }];
          }),
        ),
      };

  return { n, users: ev.seedDigest?.users ?? null, seedPerHome: ev.seedDigest?.perHome ?? null, rowsPerSeededUser: ev.rowsPerSeededUser ?? ev.seeding?.map((s: Ev) => s.rowsPerUser) ?? null, seedRowsSettled, ops, ramp, T, saturatedAt, rampPlan: ev.rampPlan ?? null, q12, timing: ev.timing ? timingOf(ev.timing) : null, timingOnly: !!ev.run?.timingOnly, alarmProbe: ev.alarmProbe ?? null, totals: ev.analytics?.totals ?? null, budgetStop: ev.budgetStop ?? null, failure: ev.failure ?? null, calibration, calFactor, colos, invocationStatus, placements: ev.placements ?? null, rampMs: ev.run?.plan?.rampMs ?? 55_000 };
}

const out: Ev = { dry: DRY, at: new Date().toISOString(), n: {} };
// N = 1: one draw (D-104), or several (D-110): each analysed, T1 their median, and `n.1` the draw whose T is it (its
// ramp is the one `matchedRate` interpolates). A draw whose ramp did not saturate makes the verdict "incomplete".
const draws = n1Files.filter((f) => existsSync(f)).map((f) => ({ file: basename(f), sha256: createHash("sha256").update(readFileSync(f)).digest("hex"), a: analyze(1, JSON.parse(readFileSync(f, "utf8"))) }));
if (draws.length) {
  const byT = [...draws].sort((x, y) => (x.a.T ?? -1) - (y.a.T ?? -1));
  out.n[1] = byT[(byT.length - 1) / 2]!.a;
  if (draws.length > 1) out.t1Draws = { rule: "median (D-110)", draws: draws.map((d) => ({ file: d.file, T: d.a.T, saturated: !!d.a.saturatedAt })), T1: out.n[1].T, T1File: byT[(byT.length - 1) / 2]!.file, allSaturated: draws.every((d) => !!d.a.saturatedAt) };
}
if (existsSync(file(8))) out.n[8] = analyze(8, JSON.parse(readFileSync(file(8), "utf8")));
const a1 = out.n[1];
const a8 = out.n[8];
// A `timing` run (D-113) has no steps and no ramp: no verdict, its timing pairs only.
if (a8?.timingOnly) out.timingOnly = { n: 8, note: "a timing-only run (D-113): no steps, no ramp, no verdict" };
if (a1 && a8 && !a8.timingOnly) {
  // The verdict (auth-shards-r8.md "The scaling statement"): N = 1's ramp must have saturated (else T1 is a lower
  // bound and the verdict is "incomplete"); N = 8 passes when its verdict step u_v = ⌈6·T1 / (1095.6 · 0.95)⌉ served
  // ≥ 95 % with ≤ 1 % errors, i.e. it sustained ≥ 6 × T1.
  const uV = a8.rampPlan?.uVerdict ?? null;
  const row = a8.ramp.find((r: Ev) => r.u === uV) ?? null;
  const T1 = a1.T;
  const T8 = a8.T;
  const passed = row ? row.served >= SERVED_MIN && row.errorRate <= ERRORS_MAX : null;
  // The verdict step was sized before the N = 8 run from some T1 (`rampPlan.t1`); judged against another T1 (a
  // diagnostic `--n1-label`), the block is not a verdict, and says so (review of #435).
  const stepT1 = (a8.rampPlan?.t1 ?? null) as number | null;
  // null when the N = 8 evidence does not record the T1 its step was sized from (unknown, not a mismatch).
  const t1Consistent = stepT1 === null || T1 === null ? null : Math.abs(stepT1 - T1) < 1e-9;
  const t1Saturated = out.t1Draws ? out.t1Draws.allSaturated : !!a1.saturatedAt;
  out.verdict = {
    T1,
    n1Reference: { rule: draws.length > 1 ? "median (D-110)" : "single run", files: draws.map((d) => ({ file: d.file, sha256: d.sha256, T: d.a.T })) },
    verdictStepSizedFromT1: stepT1,
    t1Consistent,
    // Against another T1 (`t1Consistent` false), `uVerdict` and `offeredAtVerdict` below are the step the N = 8 run
    // actually ran (sized from `verdictStepSizedFromT1`); `stepThisT1Sizes` is the one this T1 would size, as the
    // harness does (⌈6·T1 / (MIX_SUM · 0.95)⌉ to 0.05), so the two are never read as one (review of #438).
    ...(t1Consistent === false && T1 !== null ? { stepThisT1Sizes: { uVerdict: +(Math.ceil((SCALE_TARGET * T1) / (MIX_SUM * SERVED_MIN) / 0.05) * 0.05).toFixed(3), offeredPerSec: r3(+(Math.ceil((SCALE_TARGET * T1) / (MIX_SUM * SERVED_MIN) / 0.05) * 0.05).toFixed(3) * MIX_SUM) } } : {}),
    T1Saturated: t1Saturated,
    uVerdict: uV,
    offeredAtVerdict: row?.offeredPerSec ?? null,
    requiredOkPerSec: T1 === null ? null : r3(SCALE_TARGET * T1),
    servedAtVerdict: row?.served ?? null,
    errorsAtVerdict: row?.errorRate ?? null,
    T8,
    T8Saturated: !!a8.saturatedAt,
    ratio: T1 && T8 ? r3(T8 / T1) : null,
    ratioIsLowerBound: !a8.saturatedAt,
    efficiency: T1 && T8 ? r3(T8 / (8 * T1)) : null,
    result: t1Consistent === false ? "not a verdict: T1 differs from the T1 the verdict step was sized from" : !t1Saturated || passed === null ? "incomplete" : passed ? "scales" : "does not scale",
    // Per-operation scaling of the Auth CPU: 8 × t(N=1) / t(N=8) for each op (≥ 6 expected; below flags the op).
    perOpScaling: Object.fromEntries(Object.keys(a1.ops).map((op) => [op, a1.ops[op]?.doCpuMs && a8.ops[op]?.doCpuMs ? r3((8 * a1.ops[op].doCpuMs) / a8.ops[op].doCpuMs) : null])),
    // The fixed steps run each op at one rate at both N, so each N = 8 shard served 1/8 of N = 1's per-shard rate (gs:
    // 7.5/s per shard against 60/s): fixed per-call costs weigh more there. `matchedRate` compares at equal rates.
    perOpScalingBasis: "at 1/N the per-shard rate",
    mixSum: MIX_SUM,
  };

  // At the verdict step, per shard: what it was offered and served (the partitioned load generator's counts; run 1's
  // agents counted completions only), its CPU-s/s against the knee, and its calibration factor. The knee is N = 1's
  // CPU-s/s at the ramp step where it stopped keeping up (C): a CPU-s/s level, which a slow host reaches with fewer ops
  // (run 1: shards 0 and 7, 2 × the CPU per unit, saturated at 0.75–0.76 against N = 1's 0.69). A shard is named
  // `saturated` when it served < 95 % of its offered ticks, or ran at ≥ 90 % of the knee.
  const stopU = Number(/^u=([\d.]+)/.exec(String(a1.saturatedAt ?? ""))?.[1] ?? NaN);
  const knee = (a1.ramp.find((r: Ev) => r.u === stopU)?.cpuSPerSTotal ?? null) as number | null;
  if (row) {
    const shards = Object.keys({ ...(row.okByShard ?? {}), ...(row.cpuSPerSByShard ?? {}) }).map((k) => {
      const cpu = (row.cpuSPerSByShard?.[k] ?? null) as number | null;
      const offered = (row.offeredByShard?.[k] ?? null) as number | null;
      const ok = (row.okByShard?.[k] ?? null) as number | null;
      const served = offered ? r3((ok ?? 0) / offered) : null;
      return { shard: Number(k), offered, ok, served, skipped: (row.skippedByShard?.[k] ?? null) as number | null, failed: (row.failedByShard?.[k] ?? null) as number | null, cpuSPerS: cpu, kneeCpuSPerS: knee, cpuOverKnee: cpu !== null && knee ? r3(cpu / knee) : null, calibrationFactor: a8.calFactor?.[String(k)] ?? null, colo: a8.colos?.[String(k)] ?? null };
    });
    out.verdict.kneeCpuSPerS = knee;
    out.verdict.shards = shards;
    out.verdict.saturatedShards = shards.filter((x) => (x.served !== null && x.served < SERVED_MIN) || (x.cpuOverKnee !== null && x.cpuOverKnee >= 0.9)).map((x) => x.shard);
    out.verdict.slowShards = (a8.calibration?.["cal-ramp"] ?? a8.calibration?.["cal-smoke"])?.slowShards ?? null;
  }

  // Matched rates: each N = 8 ramp step's per-shard CPU per mix op (CPU-s/s over the ops it served, per second) against
  // N = 1's ramp interpolated (linearly, between its two nearest steps by rate) at that same per-shard rate. N = 8's
  // per-shard CPU includes work for other shards' ops (the pad, a remote `consume`, the directory), which balances
  // over shards in the symmetric mix; the median over shards is the figure, with and without the calibration's slow
  // shards. Outside N = 1's range the nearest step is used and the point is flagged.
  // N = 1 has one Auth shard, so its `cpuSPerSTotal` (the sum over shards) is that shard's CPU-s/s: the same per-shard
  // quantity as N = 8's `cpuSPerSByShard`.
  if (a1.n !== 1 || Object.keys(a1.ramp[0]?.cpuSPerSByShard ?? { 0: 0 }).length > 1) throw new Error("matchedRate: N = 1's evidence must hold one shard");
  const n1 = (a1.ramp as Ev[]).filter((r) => r.okPerSec > 0 && r.cpuSPerSTotal !== null).map((r) => ({ rate: r.okPerSec as number, ms: (1000 * r.cpuSPerSTotal) / r.okPerSec })).sort((x, y) => x.rate - y.rate);
  const at1 = (rate: number): { ms: number; extrapolated: boolean } | null => {
    if (!n1.length) return null;
    if (rate <= n1[0]!.rate) return { ms: n1[0]!.ms, extrapolated: rate < n1[0]!.rate };
    if (rate >= n1.at(-1)!.rate) return { ms: n1.at(-1)!.ms, extrapolated: rate > n1.at(-1)!.rate };
    const j = n1.findIndex((p) => p.rate >= rate);
    const [p, q] = [n1[j - 1]!, n1[j]!];
    return { ms: p.ms + ((q.ms - p.ms) * (rate - p.rate)) / (q.rate - p.rate), extrapolated: false };
  };
  const slow = new Set<number>(out.verdict.slowShards ?? []);
  const med = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : null;
  };
  out.matchedRate = (a8.ramp as Ev[]).map((r) => {
    // Each shard's ok/s over the row's own duration: every ramp row, the one that stopped the ramp included, runs the
    // full `rampMs` (`runStep(..., PLAN.rampMs, u)` in the harness, whose `okPerSec` is the row's ok over that too).
    const secs = a8.rampMs / 1000;
    const shards = Object.entries((r.cpuSPerSByShard ?? {}) as Record<string, number | null>).map(([k, cpu]) => {
      const rate = (r.okByShard?.[k] ?? 0) / secs;
      const ms8 = cpu !== null && rate > 0 ? (1000 * cpu) / rate : null;
      const base = rate > 0 ? at1(rate) : null;
      return { shard: Number(k), okPerSec: r3(rate), cpuMsPerOp: r3(ms8), n1CpuMsPerOp: r3(base?.ms ?? null), ratio: ms8 !== null && base ? r3(ms8 / base.ms) : null, extrapolated: base?.extrapolated ?? null };
    });
    const ratios = (xs: typeof shards) => xs.map((x) => x.ratio).filter((x): x is number => x !== null);
    return { u: r.u, shards, medianRatio: r3(med(ratios(shards))), medianRatioOrdinary: r3(med(ratios(shards.filter((x) => !slow.has(x.shard))))) };
  });
}
writeFileSync(join(EVIDENCE, `auth-r8${DRY ? "-dry" : ""}-analysis${LABEL ? `-${LABEL}` : ""}${N1_LIST.length ? `-n1-${N1_LIST.join("-")}` : ""}.json`), JSON.stringify(out, null, 2) + "\n");

for (const [n, a] of Object.entries(out.n as Record<string, Ev>)) {
  console.log(`\nN = ${n} (${a.users} users): T ${a.T} ok/s, ${a.saturatedAt ?? "ramp never saturated"}`);
  for (const s of Object.values(a.ops as Record<string, Ev>))
    console.log(`  ${String(s.op).padEnd(5)} cpu ${s.doCpuMs} ms [${s.doCpuMsMin}–${s.doCpuMsMax}] (${s.minutes} min) rows/op ${s.rowsWrittenPerOp ?? s.probe?.rowsPerOk} auth req/op ${s.probe?.authRequestsPerOk ?? "-"}  p50 ${s.p50} p99 ${s.p99}  ok ${s.ok} fail ${s.failed} skip ${s.skipped} by shard ${JSON.stringify(s.okByShard)}`);
  for (const r of a.ramp) console.log(`  ramp u=${r.u}: ${r.okPerSec}/${r.offeredPerSec}/s (${r.served}), cpu ${r.cpuSPerSTotal} s/s, max/mean ${r.maxOverMean}, ok max/mean ${r.okMaxOverMean}, gs p50 ${r.gsP50}`);
  console.log("  Q12:", JSON.stringify(a.q12));
  for (const [label, c] of Object.entries((a.calibration ?? {}) as Record<string, Ev>)) console.log(`  calibration ${label} (${c.basis}): median ${c.median}, max/median ${c.maxOverMedian}, slow shards ${JSON.stringify(c.slowShards)}${c.clean ? "" : " (a period shared with another window)"}, by shard ${JSON.stringify(Object.fromEntries((c.shards as Ev[]).map((x) => [x.shard, x.cpuMsPerUnit ?? x.wallMsPerUnit])))}, colos ${JSON.stringify(Object.fromEntries((c.shards as Ev[]).map((x) => [x.shard, x.colo])))}`);
  if (a.invocationStatus) console.log("  invocations by status|type:", JSON.stringify(a.invocationStatus.all));
  if (a.timing) console.log(`  timing${a.timing.invalid ? ` (INVALID: ${a.timing.invalid})` : ""} unstratified:`, JSON.stringify(a.timing.agent), JSON.stringify(a.timing.orchestrator));
  if (a.timing?.stratified) {
    console.log(`  timing design: ${a.timing.design}; decides: ${a.timing.decides}; recomputation matches the harness: ${a.timing.stratifiedMatchesHarness}`);
    const brief = (x: Ev | undefined) => (x ? `${x.diffMs} ms, z ${x.z}, p ${x.p}${x.distinguishable ? " DISTINGUISHABLE" : ""}` : "-");
    for (const [where, t] of Object.entries(a.timing.stratified as Record<string, Ev | null>))
      for (const [p, v] of Object.entries((t ?? {}) as Record<string, Ev | null>)) {
        const u = a.timing[where]?.[p];
        console.log(`    ${where} ${p}: unstratified ${brief(u)} | by dir ${brief(v?.byDir)}${v?.byHome ? ` | by home ${brief(v.byHome)}` : ""}`);
      }
  }
}
if (out.t1Draws) console.log("\nT1 draws (D-110):", JSON.stringify(out.t1Draws));
if (out.verdict) console.log("\nverdict:", JSON.stringify(out.verdict));
for (const m of (out.matchedRate ?? []) as Ev[]) console.log(`matched rate u=${m.u}: N = 8 / N = 1 CPU per mix op, median ${m.medianRatio} (without the slow shards ${m.medianRatioOrdinary})`);
