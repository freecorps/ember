// bun run bench:points under the heavy lock. Each run gets a new Worker and empty DO SQLite stores.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, release } from "node:os";
import { requireHeavyLock } from "./lock.ts";
import { measurePoints, pointBundle } from "./points.ts";

requireHeavyLock("points");
const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
function cleanCommit() {
  const head = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=all", "--", ":(top)packages", ":(top)bun.lock", ".", ":(exclude)evidence"))
    throw new Error("Commit changes to the benchmark and its dependencies before recording point RPCs");
  return head;
}
const bound = process.argv.includes("--bound");
const retained = process.argv.includes("--retained");
if (bound && retained) throw new Error("Choose either --bound or --retained");
const commit = cleanCommit();
const require = createRequire(import.meta.url);
const evidence = {
  commit, started: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model,
  platform: process.platform, arch: process.arch, release: release(),
  miniflare: require("miniflare/package.json").version as string,
  workerd: createRequire(require.resolve("miniflare"))("workerd/package.json").version as string,
  runs: [] as Awaited<ReturnType<typeof measurePoints>>[],
};
const script = await pointBundle();
for (const seed of [225000, 225001, 225002]) {
  const paths = [0, 1, 4, 64] as const;
  for (const ranges of seed % 2 ? [...paths].reverse() : paths) {
    const run = await measurePoints(script, {
      ranges, operations: retained ? 20_000 : 100_000, seed,
      ...((retained || bound) && { retained: true }),
      ...(bound && { resident: true }),
      ...(bound && ranges !== 0 && { dispatchQueries: true, fixedRpc: true }),
    });
    if (cleanCommit() !== commit) throw new Error("Benchmark checkout changed during measurement");
    evidence.runs.push(run);
    console.log(seed, ranges, run.direct, run.ownerRPCs, run.directoryRPCs, run.elapsedMs);
  }
}
const file = bound ? "points-bound" : retained ? "points-retained" : "points";
writeFileSync(new URL(`evidence/${file}.json`, import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
