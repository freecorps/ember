// Offline analysis of B1's evidence (docs/spikes/remote/evidence/auth-b1.json, written by auth-b1.ts): the per-operation
// Auth DO times per point, one DO's capacity C, and Q2's switch rule (docs/design/auth-sharding.md §21). No network.
//
//   bun docs/spikes/remote/scripts/auth-b1-analyze.ts   → evidence/auth-b1-analysis.json, and the tables on stdout
//
// "DO time" here is the Auth DO's CPU time, from Cloudflare's billed periodic counter (`durableObjectsPeriodicGroups`
// `cpuTime`, one Auth object). The object reports one event per ~60 s period while it is active, stamped at the period's
// start; each event inside a step is divided by the operations the fixed-rate agents completed in that period (rate ×
// the period's overlap with the step × the step's served fraction). One event is one sample; a step's value is the
// median of its events, with their range. Between steps the object is idle for over a minute, so no event mixes two
// steps. C is in the same unit: the Auth DO's CPU-seconds per second in the ramp step where it stopped keeping up (or
// the highest it reached, as a lower bound, if it never did).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const EVIDENCE = join(import.meta.dir, "../evidence");
const ev = JSON.parse(readFileSync(join(EVIDENCE, "auth-b1.json"), "utf8"));
type AuthEvent = { t: string; n: number; cpuMs: number; activeMs: number; rowsWritten: number; rowsRead: number };
// An event's period runs from its stamp for at most 60 s, and ends where the next one starts (a period is cut short
// when the object goes idle and a new one begins with the next request).
const events: (AuthEvent & { at: number; until: number })[] = (ev.analytics?.authEvents ?? [])
  .map((e: AuthEvent) => ({ ...e, at: Date.parse(e.t) }))
  .sort((a: { at: number }, b: { at: number }) => a.at - b.at)
  .map((e: AuthEvent & { at: number }, i: number, all: (AuthEvent & { at: number })[]) => ({ ...e, until: Math.min(e.at + 60_000, all[i + 1]?.at ?? Infinity) }));
/** Events overlapping [start, end) by at least `min` ms, with the overlap. */
const eventsIn = (start: number, end: number, min = 30_000) =>
  events.map((e) => ({ e, overlap: Math.min(e.until, end) - Math.max(e.at, start) })).filter((x) => x.overlap >= min);

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const r3 = (x: number | null) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);

/**
 * CPU ms per second of the idle minute (no load): the object's own background, taken out of every sample. Only events
 * whose period starts inside the idle minute and overlaps no load window count: an event stamped before it carries the
 * tail of whatever ran before (a sample check, a deploy's boot). In this run the idle Auth DO reported no event at all
 * (an object with nothing to do does not run), so this is 0 at every point; it stays as a check.
 */
const loadWindows = (ev.analytics?.windows ?? []).filter((w: any) => w.op !== "idle").map((w: any) => [Date.parse(w.start), Date.parse(w.end)] as const);
function idleCpu(point: string): number {
  const w = (ev.analytics?.windows ?? []).find((x: any) => x.label === `${point}-idle`);
  if (!w) return 0;
  const [s, e] = [Date.parse(w.start), Date.parse(w.end)];
  const xs = events.filter((x) => x.at >= s && x.at < e && !loadWindows.some(([ls, le]: readonly [number, number]) => x.at < le && x.until > ls));
  return xs.reduce((a, x) => a + x.cpuMs, 0) / 60;
}

type OpStat = { op: string; minutes: number; doCpuMs: number | null; doCpuMsMin: number | null; doCpuMsMax: number | null; rawCpuMs: number | null; invocationsPerOp: number | null; invocationWallMs: number | null; rowsWrittenPerOp: number | null; rowsReadPerOp: number | null; p50: number | null; p99: number | null; ok: number; failed: number; skipped: number; rate: number; grants?: number };

const invPerMin = new Map<string, any>((ev.analytics?.authPerMinute ?? []).map((r: any) => [r.minute.slice(0, 16), r]));

function opStat(point: string, step: any): OpStat {
  const idlePerS = idleCpu(point);
  const start = Date.parse(step.startedAt);
  // The load window: `offered` is rate × duration exactly (one tick per 1 / rate s).
  const end = start + (step.offered / step.rate) * 1000;
  const served = step.offered ? step.ok / step.offered : 1;
  const samples: { net: number; raw: number; inv: number | null; wall: number | null; rw: number; rr: number }[] = [];
  for (const { e, overlap } of eventsIn(start, end)) {
    const n = step.rate * (overlap / 1000) * served;
    samples.push({ net: (e.cpuMs - idlePerS * 60) / n, raw: e.cpuMs / n, inv: null, wall: null, rw: e.rowsWritten / n, rr: e.rowsRead / n });
  }
  // Invocations per operation, from the (sampled) invocation dataset by calendar minute: whole minutes of the step only.
  for (const [m, n] of Object.entries(step.okByMinute as Record<string, number>)) {
    const row = invPerMin.get(m);
    if (!row || n < 0.9 * step.rate * 60 * served || row.invocations === null) continue;
    samples.push({ net: NaN, raw: NaN, inv: row.invocations / n, wall: row.invocationWallMs / n, rw: NaN, rr: NaN });
  }
  const real = (xs: (number | null)[]) => xs.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  const nets = real(samples.map((s) => s.net));
  return {
    op: step.op,
    minutes: nets.length,
    doCpuMs: r3(median(nets)),
    doCpuMsMin: r3(nets.length ? Math.min(...nets) : null),
    doCpuMsMax: r3(nets.length ? Math.max(...nets) : null),
    rawCpuMs: r3(median(real(samples.map((s) => s.raw)))),
    invocationsPerOp: r3(median(real(samples.map((s) => s.inv)))),
    invocationWallMs: r3(median(real(samples.map((s) => s.wall)))),
    rowsWrittenPerOp: r3(median(real(samples.map((s) => s.rw)))),
    rowsReadPerOp: r3(median(real(samples.map((s) => s.rr)))),
    p50: step.p50,
    p99: step.p99,
    ok: step.ok,
    failed: step.failed,
    skipped: step.skipped,
    rate: step.rate,
    ...(step.grants ? { grants: step.grants } : {}),
  };
}

function rampStat(point: string, ramp: any[]) {
  const idlePerS = idleCpu(point);
  return ramp.map((row) => {
    const start = Date.parse(Object.values(row.ops as Record<string, any>)[0].startedAt);
    const xs = eventsIn(start, start + 56_000, 20_000);
    // An event covers 60 s; the load ran `overlap` of them. CPU per second of load, assuming the rest was idle.
    const cpu = xs.reduce((a, x) => a + x.e.cpuMs, 0);
    const loadS = xs.reduce((a, x) => a + x.overlap, 0) / 1000;
    const active = xs.reduce((a, x) => a + x.e.activeMs, 0);
    return { u: row.u, offeredPerSec: row.offeredPerSec, okPerSec: row.okPerSec, served: row.served, errorRate: row.errorRate, gsP50: row.gsP50, events: xs.length, doCpuSPerS: xs.length ? r3(cpu / 1000 / loadS) : null, doCpuSPerSNetIdle: xs.length ? r3((cpu / 1000 - idlePerS * loadS / 1000) / loadS) : null, activeSPerS: xs.length ? r3(active / 1000 / loadS) : null };
  });
}

const out: Record<string, any> = { points: {} };
for (const [P, pt] of Object.entries((ev.points ?? {}) as Record<string, any>)) {
  const ops: Record<string, OpStat> = {};
  for (const [op, step] of Object.entries(pt.steps as Record<string, any>)) ops[op] = opStat(P, step);
  const consume = ops.okL?.doCpuMs !== null && ops.ok?.doCpuMs !== null && ops.okL && ops.ok ? r3(ops.okL.doCpuMs! - ops.ok.doCpuMs!) : null;
  const ramp = rampStat(P, pt.ramp ?? []);
  const kept = ramp.filter((r) => r.served >= 0.95 && r.errorRate <= 0.01);
  const sat = pt.rampStopped ? ramp.at(-1) : null;
  const maxCpu = ramp.length ? Math.max(...ramp.map((r) => r.doCpuSPerS ?? 0)) : null;
  const C = sat?.doCpuSPerS ?? null;
  out.points[P] = { users: pt.users, idleCpuMsPerS: r3(idleCpu(P)), ops, consumeMs: consume, ramp, rampStopped: pt.rampStopped ?? null, C: C ?? null, CLowerBound: C === null ? maxCpu : null, lastKeptUp: kept.at(-1) ?? null };
}

/** Q2's budget, in the unit of t (CPU-s/s). `gs`: t_gs as measured, or the limiter's consume alone (Q12). */
function B(t: { r: number; gs: number; si: number; su: number; se: number }, f: number) {
  return 116 * t.r + 0.02 + f * (116 * t.gs + 11.6 * t.si + 1.2 * t.su + 116 * t.se);
}
for (const [P, p] of Object.entries(out.points as Record<string, any>)) {
  const ms = (op: string) => (p.ops[op]?.doCpuMs ?? NaN) / 1000;
  // t_se: the real `sensitive` path's Auth DO part (the `se` step); `lk` (the same `lookupSession` called directly) is
  // the fallback and is reported beside it.
  const se = Number.isFinite(ms("se")) ? ms("se") : ms("lk");
  // The note's t_si and t_su (§1: 7.9 and 7.9–8.6 ms) include the session's first grant, which a client gets on its
  // first `/token` or `/get-session` after signing in or up: one DO-path refresh, t_r. The measured sign-in and sign-up
  // requests do not include it. B is computed with it (the note's definition, the one the verdict uses) and without.
  const bare = { r: ms("r"), gs: ms("gs"), si: ms("si"), su: ms("su"), se };
  const t = { ...bare, si: bare.si + bare.r, su: bare.su + bare.r };
  const consume = (p.consumeMs ?? NaN) / 1000;
  const C = p.C ?? p.CLowerBound;
  p.switchRule = {
    unit: "Auth DO CPU-seconds per second",
    t,
    tBare: bare,
    tQ12gs: consume,
    C,
    CIsLowerBound: p.C === null,
    halfC: C === null ? null : r3(C / 2),
    B: { f4: r3(B(t, 4)), f2: r3(B(t, 2)), f4Q12: r3(B({ ...t, gs: consume }, 4)), f2Q12: r3(B({ ...t, gs: consume }, 2)) },
    BBare: { f4: r3(B(bare, 4)), f2: r3(B(bare, 2)), f4Q12: r3(B({ ...bare, gs: consume }, 4)), f2Q12: r3(B({ ...bare, gs: consume }, 2)) },
    // Each term of B at f = 4 with Q12, to show where the budget goes.
    termsF4Q12: { reconfirm: r3(116 * t.r), feed: 0.02, gs: r3(4 * 116 * consume), si: r3(4 * 11.6 * t.si), su: r3(4 * 1.2 * t.su), se: r3(4 * 116 * t.se) },
    // Per-operation DO time in the note's unit: CPU / C is the DO-seconds one operation takes when C CPU-seconds fill
    // one DO-second. k = measured / the note's estimate (§1).
    tEffMs: C ? Object.fromEntries(Object.entries({ ...t, consume }).map(([k, v]) => [k, r3((v * 1000) / C)])) : null,
  };
  if (C) {
    const note: Record<string, number> = { gs: 2.9, r: 2.56, si: 7.9, su: 7.9, se: 0.34, consume: 0.34 };
    p.switchRule.k = Object.fromEntries(Object.entries(p.switchRule.tEffMs as Record<string, number>).map(([k, v]) => [k, r3(v / note[k]!)]));
  }
  p.switchRule.verdict = C === null || p.switchRule.B.f4Q12 === null || !Number.isFinite(p.switchRule.B.f4Q12) ? "incomplete" : p.switchRule.B.f4Q12 <= C / 2 ? "(ii)" : "(i)";
}
// Appendix B's pass/fail rule: each operation at 1M against 50k (t_si, t_su, t_r within 20 %; a rise over 20 % in t_gs
// or t_se is the case for the 10M-user run), and C.
const p50 = out.points.p50k, p1 = out.points.p1m;
if (p50 && p1) {
  const ch = (a: number | null | undefined, b: number | null | undefined) => (a && b ? r3((b - a) / a) : null);
  const ops = ["gs", "r", "si", "su", "se", "lk", "okL", "ok"];
  out.change1mVs50k = {
    ...Object.fromEntries(ops.map((op) => [op, ch(p50.ops[op]?.doCpuMs, p1.ops[op]?.doCpuMs)])),
    consume: ch(p50.consumeMs, p1.consumeMs),
    C: ch(p50.C, p1.C),
  };
  const c = out.change1mVs50k as Record<string, number | null>;
  out.passFail = {
    withinTwentyPercent: Object.fromEntries(["si", "su", "r"].map((op) => [op, c[op] !== null && Math.abs(c[op]!) <= 0.2])),
    riseOverTwentyPercent: Object.fromEntries(["gs", "se", "lk"].map((op) => [op, c[op] !== null && c[op]! > 0.2])),
  };
}
writeFileSync(join(EVIDENCE, "auth-b1-analysis.json"), JSON.stringify(out, null, 2) + "\n");
for (const [P, p] of Object.entries(out.points as Record<string, any>)) {
  console.log(`\n${P} (${p.users} users): consume ${p.consumeMs} ms; C ${p.C ?? `≥ ${p.CLowerBound}`} (${p.rampStopped ?? "ramp never saturated"})`);
  for (const s of Object.values(p.ops as Record<string, OpStat>)) console.log(`  ${s.op.padEnd(4)} ${String(s.doCpuMs).padStart(7)} ms [${s.doCpuMsMin}–${s.doCpuMsMax}] (${s.minutes} min) raw ${s.rawCpuMs} inv/op ${s.invocationsPerOp} wall/op ${s.invocationWallMs} rows w/op ${s.rowsWrittenPerOp} r/op ${s.rowsReadPerOp}  p50 ${s.p50} p99 ${s.p99}  ok ${s.ok} fail ${s.failed} skip ${s.skipped}`);
  for (const r of p.ramp) console.log(`  ramp u=${r.u}: ${r.okPerSec}/${r.offeredPerSec}/s, CPU ${r.doCpuSPerS} s/s (net ${r.doCpuSPerSNetIdle}), active ${r.activeSPerS}, gs p50 ${r.gsP50}`);
  console.log("  switch rule:", JSON.stringify(p.switchRule));
}
if (out.change1mVs50k) console.log("\n1M vs 50k:", JSON.stringify(out.change1mVs50k), JSON.stringify(out.passFail));
