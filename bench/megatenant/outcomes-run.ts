// bun run bench:outcomes under the heavy lock. Each run gets a new Worker and empty DO SQLite stores.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, release } from "node:os";
import { requireHeavyLock } from "./lock.ts";
import { measureOutcomes, outcomeBundle } from "./outcomes.ts";

requireHeavyLock("outcomes");
const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
function cleanCommit() {
  const head = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=all", "--", ":(top)packages", ":(top)bun.lock", ".", ":(exclude)evidence"))
    throw new Error("Commit changes to the benchmark and its dependencies before recording outcome costs");
  return head;
}
const commit = cleanCommit();
const require = createRequire(import.meta.url);
const evidence = {
  commit, packagesTree: git("rev-parse", "HEAD:packages"), started: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model,
  platform: process.platform, arch: process.arch, release: release(),
  miniflare: require("miniflare/package.json").version as string,
  workerd: createRequire(require.resolve("miniflare"))("workerd/package.json").version as string,
  runs: [] as Awaited<ReturnType<typeof measureOutcomes>>[],
};
const script = await outcomeBundle();
const paths = ["ordinary", "range"] as const;
for (const seed of [225000, 225001, 225002, 225003, 225004]) {
  for (const path of seed % 2 ? [...paths].reverse() : paths) {
    const run = await measureOutcomes(script, { path, perWeek: 10_000, seed });
    if (cleanCommit() !== commit) throw new Error("Benchmark checkout changed during measurement");
    if (!(run.bytesPerResult > 0)) throw new Error("No database growth");
    evidence.runs.push(run);
    console.log(seed, path, run.bytesPerResult, run.write.elapsedMs, run.replay.elapsedMs);
  }
}
writeFileSync(new URL("evidence/outcomes.json", import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
