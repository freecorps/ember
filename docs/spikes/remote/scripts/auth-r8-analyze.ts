// Offline analysis of R8's evidence (docs/spikes/remote/auth-shards-r8.md; written by scripts/auth-r8.ts): per-operation
// Auth DO CPU at N = 1 and N = 8, the ramps, the scaling verdict, Q12's Worker path, the c4a-11 timing pairs. No network.
//
//   bun docs/spikes/remote/scripts/auth-r8-analyze.ts        → evidence/auth-r8-analysis.json (remote evidence)
//   bun docs/spikes/remote/scripts/auth-r8-analyze.ts --dry  → evidence/auth-r8-dry-analysis.json (the dry run's)
//
// B1's method (auth-b1-analyze.ts), per Auth shard: every Auth object reports one `durableObjectsPeriodicGroups` event
// per ~60 s period while active, stamped at the period's start; an event's period ends at most 60 s later or where
// the object's next event starts. An event overlapping a step by ≥ 30 s is one sample: its CPU divided by the
// operations completed in the overlap. At N = 8 an operation's work is not all on its user's home shard (the remote
// limiter `consume`, the directory, the pad), so the per-operation figure is the step's CPU over every shard divided
// by the step's operations; the per-shard split (CPU-s/s, and per its own operations) is reported beside it.
// The dry run has no CPU counter: its per-operation rows and Auth requests come from the probe (scripts/auth-r8.ts).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DRY = process.argv.includes("--dry");
const EVIDENCE = join(import.meta.dir, "../evidence");
const file = (n: number) => join(EVIDENCE, `auth-r8${DRY ? "-dry" : ""}-n${n}.json`);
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

  return { n, users: ev.seedDigest?.users ?? null, seedPerHome: ev.seedDigest?.perHome ?? null, rowsPerSeededUser: ev.rowsPerSeededUser ?? ev.seeding?.map((s: Ev) => s.rowsPerUser) ?? null, seedRowsSettled, ops, ramp, T, saturatedAt, rampPlan: ev.rampPlan ?? null, q12, timing: ev.timing ? { agent: ev.timing.agent, orchestrator: ev.timing.orchestrator, statuses: { agent: ev.timing.agentStatuses, orchestrator: ev.timing.orchestratorStatuses } } : null, alarmProbe: ev.alarmProbe ?? null, totals: ev.analytics?.totals ?? null, budgetStop: ev.budgetStop ?? null, failure: ev.failure ?? null };
}

const out: Ev = { dry: DRY, at: new Date().toISOString(), n: {} };
for (const n of [1, 8]) if (existsSync(file(n))) out.n[n] = analyze(n, JSON.parse(readFileSync(file(n), "utf8")));
const a1 = out.n[1];
const a8 = out.n[8];
if (a1 && a8) {
  // The verdict (auth-shards-r8.md "The scaling statement"): N = 1's ramp must have saturated (else T1 is a lower
  // bound and the verdict is "incomplete"); N = 8 passes when its verdict step u_v = ⌈6·T1 / (1095.6 · 0.95)⌉ served
  // ≥ 95 % with ≤ 1 % errors, i.e. it sustained ≥ 6 × T1.
  const uV = a8.rampPlan?.uVerdict ?? null;
  const row = a8.ramp.find((r: Ev) => r.u === uV) ?? null;
  const T1 = a1.T;
  const T8 = a8.T;
  const passed = row ? row.served >= SERVED_MIN && row.errorRate <= ERRORS_MAX : null;
  out.verdict = {
    T1,
    T1Saturated: !!a1.saturatedAt,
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
    result: !a1.saturatedAt || passed === null ? "incomplete" : passed ? "scales" : "does not scale",
    // Per-operation scaling of the Auth CPU: 8 × t(N=1) / t(N=8) for each op (≥ 6 expected; below flags the op).
    perOpScaling: Object.fromEntries(Object.keys(a1.ops).map((op) => [op, a1.ops[op]?.doCpuMs && a8.ops[op]?.doCpuMs ? r3((8 * a1.ops[op].doCpuMs) / a8.ops[op].doCpuMs) : null])),
    mixSum: MIX_SUM,
  };
}
writeFileSync(join(EVIDENCE, `auth-r8${DRY ? "-dry" : ""}-analysis.json`), JSON.stringify(out, null, 2) + "\n");

for (const [n, a] of Object.entries(out.n as Record<string, Ev>)) {
  console.log(`\nN = ${n} (${a.users} users): T ${a.T} ok/s, ${a.saturatedAt ?? "ramp never saturated"}`);
  for (const s of Object.values(a.ops as Record<string, Ev>))
    console.log(`  ${String(s.op).padEnd(5)} cpu ${s.doCpuMs} ms [${s.doCpuMsMin}–${s.doCpuMsMax}] (${s.minutes} min) rows/op ${s.rowsWrittenPerOp ?? s.probe?.rowsPerOk} auth req/op ${s.probe?.authRequestsPerOk ?? "-"}  p50 ${s.p50} p99 ${s.p99}  ok ${s.ok} fail ${s.failed} skip ${s.skipped} by shard ${JSON.stringify(s.okByShard)}`);
  for (const r of a.ramp) console.log(`  ramp u=${r.u}: ${r.okPerSec}/${r.offeredPerSec}/s (${r.served}), cpu ${r.cpuSPerSTotal} s/s, max/mean ${r.maxOverMean}, ok max/mean ${r.okMaxOverMean}, gs p50 ${r.gsP50}`);
  console.log("  Q12:", JSON.stringify(a.q12));
  if (a.timing) console.log("  timing:", JSON.stringify(a.timing.agent), JSON.stringify(a.timing.orchestrator));
}
if (out.verdict) console.log("\nverdict:", JSON.stringify(out.verdict));
