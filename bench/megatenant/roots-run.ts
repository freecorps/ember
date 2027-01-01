// Run under the heavy lock from bench/megatenant with bun run bench:roots.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { requireHeavyLock } from "./lock.ts";
import { intervals, measure, type Shape } from "./roots.ts";
import { percentile } from "./stats.ts";

requireHeavyLock("roots");
const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
function cleanCommit() {
  const head = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=all", "--", ":(top)packages", ".", ":(exclude)evidence"))
    throw new Error("Commit changes to packages and the megatenant benchmark before recording root costs");
  return head;
}
const commit = cleanCommit();
const budget = 32768;
const n = 2048;
const shapes: Shape[] = [{ ranges: 1, skew: false }];
for (let ranges = 2; ranges <= 1024; ranges *= 2)
  shapes.push({ ranges, skew: false }, { ranges, skew: true });
const runs = shapes.map(shape => ({ ...shape, rounds: [] as ReturnType<typeof measure>[] }));
measure(intervals({ ranges: 16, skew: false }), 0, n, budget); // warm up outside the measured rounds
for (let round = 0; round < 3; round++) {
  for (const row of round === 1 ? [...runs].reverse() : runs) {
    row.rounds.push(measure(intervals(row), 225000 + round * n, n, budget));
  }
}
const stress = { lo: 0, hi: 1 };
const singleToken = { ...stress, ...measure([stress], 300000, 128, budget, true) };
const evidence = { commit, node: process.version, cpu: cpus()[0]?.model, platform: process.platform,
  arch: process.arch, budget, runs, singleToken };
if (cleanCommit() !== commit) throw new Error("Benchmark checkout changed during measurement");
writeFileSync(new URL("evidence/roots.json", import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
for (const { ranges, skew, rounds } of runs) {
  const median = (f: (r: ReturnType<typeof measure>) => number) => percentile(rounds.map(f).sort((a, b) => a - b), 0.5);
  console.log(ranges, skew ? "1:3" : "equal", median(r => r.draws.p50), median(r => r.draws.p99),
    median(r => r.us.p50), median(r => r.us.p99), Math.max(...rounds.map(r => r.draws.max)));
}
console.log("single token", singleToken);
