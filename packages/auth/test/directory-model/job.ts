// The uniqueness directory's model check (docs/design/auth-sharding.md §5.4, #217 c2) split into CI rows:
// `bun run --cwd packages/auth test:model:directory <row>`. The per-PR rows (ci.yml's `test (auth directory model,
// <row>)`, d1–d8) are each held under ROW_MS, #311's 2-minute ceiling for a model job; the jobs too large for it run weekly
// (model-check.yml's `auth directory model (weekly)`), with no limit. Every job, seeded bug and multi-key job belongs to
// exactly one row, so one left out fails here and is never silently skipped.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { MULTI_JOBS, MULTI_SEEDED, runMultiJob, runMultiSeeded } from "./multi-model.ts";
import { JOBS, runJob, runSeeded, SEEDED } from "./reservation-model.ts";

/** #311's ceiling for one model job (docs/design/auth-refresh.md §8): 2 minutes. */
const ROW_MS = 120_000;

interface Row { jobs: string[]; multi?: string[]; seeded?: boolean; multiSeeded?: boolean; limitMs: number | null }
// Times are the rows' own on CI's runner (run 48256482795; c2's laptop measurements are in auth-sharding.md Appendix C,
// "c2 as built"). A row over ≈ 90 s on CI is split, so a slower runner does not fail it.
const ROWS: Record<string, Row> = {
  // Revision 2's small jobs and revision 3's small ones (69 s).
  d1: {
    jobs: [
      "colo 2/1/2 all",
      "colo 2/2/1 all",
      "remote 2/0/2 dup",
      "remote 2/0/2 all",
      "R3 colo 1/1/2 rerun1 all",
      "R3 remote 2/0/2 rerun1 dup",
      "R3 remote 1/0/1 rerun2 must-commit",
      "R3 remote 1/0/2 clock dup",
      "R3 remote 1/0/1 clock loss dup",
      "R3 remote 1/0/1 clock all",
    ],
    limitMs: ROW_MS,
  },
  // One job each: together they took 120.3 s on CI (55 s and 66 s).
  d2: { jobs: ["colo 2/2/2 loss+crash"], limitMs: ROW_MS },
  d5: { jobs: ["remote 1/1/2 all"], limitMs: ROW_MS },
  // The re-run job with a competitor alone (79 s with the seeded bugs on run 48256482795, then 122.9 s on run 48281185680,
  // where this job took 86.7 s by itself): the seeded bugs moved to d6.
  d3: { jobs: ["R3 remote 1/1/1 rerun2 all"], limitMs: ROW_MS },
  // Every seeded bug of the reservation model (36 s on run 48281185680).
  d6: { jobs: [], seeded: true, limitMs: ROW_MS },
  // #235 slice 2: the entry's state in the conflict answer.
  d7: { jobs: ["S2 remote 1/1/2 state all"], limitMs: ROW_MS },
  d8: { jobs: ["S2 colo 2/1/2 state all", "S2 remote 2/0/2 state all", "S2 colo 1/1/2 state rerun1 all"], limitMs: ROW_MS },
  // The multi-key scenario: its small jobs and its seeded bugs (74 s).
  d4: { jobs: [], multi: ["multi 1/1/1 K1 loss", "multi 1/1/1 K1 crash", "multi 1/0/1 all"], multiSeeded: true, limitMs: ROW_MS },
  // Over the 2-minute ceiling: weekly, safety and liveness, or safety with the reduction (`por`).
  weekly: {
    jobs: ["colo 1/2/2 all", "remote 2/1/1 all", "R3 remote 1/1/1 clock dup", "R3 remote 2/0/1 clock all", "remote 2/1/2 dup", "remote 2/2/1 dup"],
    multi: ["multi 1/1/1 K1 dup", "multi 1/1/2 K1", "multi 1/1/1 K0K1"],
    limitMs: null,
  },
};

const proc = (globalThis as unknown as { process: { argv: string[]; execPath: string; exitCode?: number; stdout: { write(s: string): void }; stderr: { write(s: string): void } } }).process;
const once = (all: string[], known: string[], what: string) => {
  const missing = known.filter((l) => !all.includes(l));
  const extra = all.filter((l, i) => all.indexOf(l) !== i || !known.includes(l));
  return missing.length || extra.length ? [`${what}: unassigned ${missing.join(", ") || "none"}; duplicated or unknown ${extra.join(", ") || "none"}`] : [];
};
const problems = [
  ...once(Object.values(ROWS).flatMap((r) => r.jobs), JOBS.map((j) => j.label), "jobs"),
  ...once(Object.values(ROWS).flatMap((r) => r.multi ?? []), MULTI_JOBS.map((j) => j.label), "multi-key jobs"),
  ...(Object.values(ROWS).filter((r) => r.seeded).length === 1 ? [] : ["the seeded bugs must be in exactly one row"]),
  ...(Object.values(ROWS).filter((r) => r.multiSeeded).length === 1 ? [] : ["the multi-key seeded bugs must be in exactly one row"]),
];
if (problems.length) throw new Error(`every check in exactly one row: ${problems.join("; ")}`);

const name = proc.argv[2] ?? "";
if (name === "ci") {
  const ciRows = Object.entries(ROWS)
    .filter(([, r]) => r.limitMs !== null)
    .map(([k]) => k);
  const script = fileURLToPath(import.meta.url);
  const concurrency = Math.max(1, Math.min(ciRows.length, availableParallelism()));
  const queue = [...ciRows];
  let failed = 0;
  const wall0 = performance.now();
  const runOne = (rowName: string) =>
    new Promise<void>((resolve) => {
      const child = spawn(proc.execPath, [script, rowName], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d: Uint8Array) => (out += Buffer.from(d).toString("utf8")));
      child.stderr?.on("data", (d: Uint8Array) => (err += Buffer.from(d).toString("utf8")));
      child.on("error", (e) => {
        console.error(`directory model row ${rowName} failed to start:`, e);
        failed++;
        resolve();
      });
      child.on("close", (code) => {
        if (out) proc.stdout.write(out);
        if (err) proc.stderr.write(err);
        if (code !== 0) failed++;
        resolve();
      });
    });
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const next = queue.shift();
        if (next) await runOne(next);
      }
    }),
  );
  const wallMs = Math.round(performance.now() - wall0);
  console.log(`directory model ci (${ciRows.length} rows, ${concurrency} workers): ${wallMs} ms${failed ? `, ${failed} failed` : ""}`);
  if (failed) proc.exitCode = 1;
} else {
  const row = ROWS[name];
  if (!row) throw new Error(`row must be one of ${Object.keys(ROWS).join(", ")} or ci, not ${JSON.stringify(name)}`);
  const t0 = performance.now();
  let ok = true;
  const report = (r: { ok: boolean; line?: string; lines?: string[] }) => {
    for (const l of r.lines ?? [r.line!]) console.log(l);
    ok &&= r.ok;
  };
  for (const label of row.jobs) report(runJob(label));
  for (const label of row.multi ?? []) report(runMultiJob(label));
  if (row.seeded) for (const { bug } of SEEDED) report(runSeeded(bug));
  if (row.multiSeeded) report(runMultiSeeded());
  const ms = Math.round(performance.now() - t0);
  const counted = row.jobs.length + (row.multi?.length ?? 0) + (row.seeded ? SEEDED.length : 0) + (row.multiSeeded ? MULTI_SEEDED.length : 0);
  console.log(`directory model row ${name}: ${counted} checks, ${ms} ms${row.limitMs === null ? "" : ` (limit ${row.limitMs} ms)`}`);
  if (!ok) proc.exitCode = 1;
  else if (row.limitMs !== null && ms > row.limitMs) {
    console.error(`directory model row ${name} took ${ms} ms, over its ${row.limitMs} ms: split it into another row rather than raising the limit`);
    proc.exitCode = 1;
  }
}
