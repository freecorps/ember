// The replicated tables' model check (#220, docs/design/replicated-snapshots.md §12) split into CI jobs (ci.yml's
// `test (replicated-model, <job>)` rows):
//
//   bun run --cwd packages/runtime test:model:replicated <job>|all
//
// Every facet, seeded bug and masked seed of model.ts belongs to exactly one job, so a case left out fails here and is
// never silently skipped. A job fails when a facet is incomplete or violated, a seeded bug finds no counterexample of
// an invariant it names, a masked seed finds one, or the job takes longer than JOB_MS on the wall clock (#311's
// 2-minute ceiling for a model job; the run is never cut short, so the failure says by how much). `all` runs every job
// in turn (`bun run check`). An unknown job name exits non-zero.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { MIGRATE_BUGS, MIGRATE_FACETS, exploreMigrate, migrateConfigOf } from "./migrate.ts";
import { BUGS, FACETS, MASKED, configOf, explore } from "./model.ts";

/** #311's ceiling for one model job (docs/design/auth-refresh.md §8): 2 minutes. */
const JOB_MS = 120_000;
/** One search's own budget: a search past it is reported incomplete (a failure), never a pass. */
const SEARCH_MS = 600_000;

type Case = { kind: "facet"; name: string } | { kind: "bug"; n: number } | { kind: "masked"; faults: number[] } | { kind: "migrate"; name: string } | { kind: "migrate-bug"; n: number };
const facet = (name: string): Case => ({ kind: "facet", name });
const bug = (n: number): Case => ({ kind: "bug", n });
const masked = (...faults: number[]): Case => ({ kind: "masked", faults });
/** migrate.ts's facet and seeded bugs (slice 3, D-73). */
const mfacet = (name: string): Case => ({ kind: "migrate", name });
const mbug = (n: number): Case => ({ kind: "migrate-bug", n });

/**
 * Measured on a laptop (one run of `all`, slice 1). The slowest job is push-restore's one facet, ≈ 63 s, which cannot
 * be split; the others are packed to stay near it, about half of JOB_MS, since CI runners are slower.
 */
const JOBS: Record<string, Case[]> = {
  // ≈ 38 s: every core facet and F2's, and the seeded bugs found in under 3 s.
  core: [
    ...["restore", "steady", "loss", "zombie", "crossing", "deploy", "switch", "fuzzy"].map(facet),
    ...[1, 2, 4, 5, 6, 9, 12, 13, 16, 18, 19, 20, 21, 23, 24, 25, 26, 1524].map(bug),
    masked(15),
  ],
  // ≈ 50 s: F1's push facet, and the combined seeds found in it.
  push: [facet("push"), bug(1727), bug(2227)],
  // ≈ 63 s
  "push-restore": [facet("pushRestore")],
  // ≈ 43 s: m1 (push carries no lineage), found in the pushRestore facet.
  "push-lineage": [bug(27)],
  // ≈ 29 s (54 s on a CI runner, which took core with it past JOB_MS): F1's bug 8, the push drain before the boot check.
  "push-drain": [bug(8)],
  // ≈ 39–45 s each: one layer of a defence in depth removed, explored completely.
  "masked-14": [masked(14)],
  "masked-17": [masked(17)],
  "masked-22": [masked(22)],
  // migrate.ts (slice 3): the migration's facet and D-73's seeded bugs.
  migrate: [mfacet("migrate"), mfacet("migrate-lineage"), mfacet("migrate-rerun"), ...[28, 29, 30, 31, 32, 33, 34, 35, 36, 37].map(mbug)],
};

const id = (c: Case) =>
  c.kind === "facet" ? `facet ${c.name}` : c.kind === "bug" ? `bug ${c.n}` : c.kind === "migrate" ? `migrate facet ${c.name}` : c.kind === "migrate-bug" ? `migrate bug ${c.n}` : `masked ${c.faults.join("+")}`;
const all: string[] = [
  ...Object.keys(FACETS).map((f) => `facet ${f}`),
  ...BUGS.map((b) => `bug ${b.n}`),
  ...MASKED.map((m) => `masked ${m.faults.join("+")}`),
  ...Object.keys(MIGRATE_FACETS).map((f) => `migrate facet ${f}`),
  ...MIGRATE_BUGS.map((b) => `migrate bug ${b.n}`),
];
const assigned = Object.values(JOBS).flat().map(id);
const count = new Map<string, number>();
for (const c of assigned) count.set(c, (count.get(c) ?? 0) + 1);
const known = new Set(all);
const twice = [...count].filter(([c, n]) => n !== 1 || !known.has(c)).map(([c, n]) => (known.has(c) ? `${c} (${n} jobs)` : `${c} (unknown)`));
const unassigned = all.filter((c) => !count.has(c));
if (unassigned.length || twice.length) throw new Error(`every model case in exactly one job: unassigned ${unassigned.join(", ") || "none"}; duplicated or unknown ${twice.join(", ") || "none"}`);

/** Runs one case; true when it passes. */
function run(c: Case): boolean {
  if (c.kind === "migrate") {
    const r = exploreMigrate(migrateConfigOf(c.name), SEARCH_MS);
    const ok = r.complete && !r.violation;
    console.log(`${ok ? "ok  " : "FAIL"} migrate facet ${c.name}: ${r.states} states, ${r.ms} ms${r.complete ? "" : ", incomplete"}${r.violation ? `\n  ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
    return ok;
  }
  if (c.kind === "migrate-bug") {
    const b = MIGRATE_BUGS.find((x) => x.n === c.n)!;
    const r = exploreMigrate(migrateConfigOf(b.facet, [b.n]), SEARCH_MS);
    const ok = !!r.violation && b.breaks.includes(r.violation.inv);
    console.log(`${ok ? "ok  " : "FAIL"} migrate bug ${b.n} [${b.facet}] ${b.what}: ${r.violation ? `${r.violation.inv} after ${r.violation.trace.length} steps, ${r.states} states, ${r.ms} ms` : `not found (${r.states} states, ${r.complete ? "complete" : "timed out"})`}`);
    return ok;
  }
  if (c.kind === "facet") {
    const r = explore(configOf(c.name), SEARCH_MS);
    const ok = r.complete && !r.violation;
    console.log(`${ok ? "ok  " : "FAIL"} facet ${c.name}: ${r.states} states, ${r.ms} ms${r.complete ? "" : ", incomplete"}${r.violation ? `\n  ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
    return ok;
  }
  if (c.kind === "bug") {
    const b = BUGS.find((x) => x.n === c.n)!;
    const r = explore(configOf(b.facet, b.faults ?? [b.n]), SEARCH_MS);
    const ok = !!r.violation && b.breaks.includes(r.violation.inv);
    console.log(`${ok ? "ok  " : "FAIL"} bug ${b.n} [${b.facet}] ${b.what}: ${r.violation ? `${r.violation.inv} after ${r.violation.trace.length} steps, ${r.states} states, ${r.ms} ms` : `not found (${r.states} states, ${r.complete ? "complete" : "timed out"})`}`);
    return ok;
  }
  const m = MASKED.find((x) => x.faults.join("+") === c.faults.join("+"))!;
  const r = explore(configOf(m.facet, m.faults), SEARCH_MS);
  const ok = r.complete && !r.violation;
  console.log(`${ok ? "ok  " : "FAIL"} masked ${m.faults.join(" + ")} [${m.facet}] ${m.what}: ${r.states} states, ${r.ms} ms${r.complete ? "" : ", incomplete"}${r.violation ? ` — ${r.violation.inv} ${r.violation.msg}` : ""}`);
  return ok;
}

const proc = (globalThis as unknown as { process: { argv: string[]; execArgv: string[]; execPath: string; exitCode?: number; stdout: { write(s: string): void }; stderr: { write(s: string): void } } }).process;
const name = proc.argv[2] ?? "";
const names = name === "all" ? Object.keys(JOBS) : Object.hasOwn(JOBS, name) ? [name] : null;
if (!names) {
  console.error(`job must be one of ${Object.keys(JOBS).join(", ")} or all, not ${JSON.stringify(name)}`);
  proc.exitCode = 1;
} else if (names.length === 1) {
  const n = names[0]!;
  const t0 = performance.now();
  let bad = 0;
  for (const c of JOBS[n]!) if (!run(c)) bad++;
  const ms = Math.round(performance.now() - t0);
  console.log(`model job ${n}: ${ms} ms (limit ${JOB_MS} ms)${bad ? `, ${bad} failed` : ""}`);
  if (ms > JOB_MS) console.error(`model job ${n} took ${ms} ms, over its ${JOB_MS} ms: split it into another job rather than raising the limit`);
  if (bad || ms > JOB_MS) proc.exitCode = 1;
} else {
  const script = fileURLToPath(import.meta.url);
  const concurrency = Math.max(1, Math.min(names.length, availableParallelism()));
  const queue = [...names];
  let failed = 0;
  const wall0 = performance.now();
  const runOne = (jobName: string) =>
    new Promise<void>((resolve) => {
      const child = spawn(proc.execPath, [...proc.execArgv, script, jobName], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d: Uint8Array) => (out += Buffer.from(d).toString("utf8")));
      child.stderr?.on("data", (d: Uint8Array) => (err += Buffer.from(d).toString("utf8")));
      child.on("error", (e) => {
        console.error(`model job ${jobName} failed to start:`, e);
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
  console.log(`replicated model (${names.length} jobs, ${concurrency} workers): ${wallMs} ms${failed ? `, ${failed} failed` : ""}`);
  if (failed) proc.exitCode = 1;
}
