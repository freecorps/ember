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
const schema = process.argv.includes("--schema");
if (schema && process.argv.includes("--lookup")) throw new Error("Select one comparison");
const compare = schema || process.argv.includes("--lookup");
const base = schema ? "f4e84d9b7f1a40919c34c01f0058bdeedada40d1" : "5b84b0f25bef0cc6d67de3a6863862db36fc46e8";
const file = "packages/runtime/src/range-outcomes.ts";
function baseline() {
  // Rebuild the original adapter in the very same harness. Never mix other package changes into this comparison.
  const changes = git("diff", "--name-only", base, commit, "--", ":(top)packages", ":(top)bun.lock",
    ":(top,exclude)packages/runtime/test/range-retention.test.ts");
  if (changes !== file) throw new Error("Expected only the lookup implementation to differ from the pinned packages");
  return outcomeBundle(git("show", base + ":" + file));
}
const require = createRequire(import.meta.url);
const evidence = {
  commit, ...(compare && { base }), packagesTree: git("rev-parse", "HEAD:packages"), started: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model,
  platform: process.platform, arch: process.arch, release: release(),
  miniflare: require("miniflare/package.json").version as string,
  workerd: createRequire(require.resolve("miniflare"))("workerd/package.json").version as string,
  runs: [] as (Awaited<ReturnType<typeof measureOutcomes>> & { adapter?: "base" | "candidate" | "control" })[],
};
const script = await outcomeBundle();
const pinned = compare ? await baseline() : undefined;
const paths = pinned ? ["control", "base", "candidate"] as const : ["control", "candidate"] as const;
for (const seed of [225000, 225001, 225002, 225003, 225004]) {
  for (const adapter of seed % 2 ? [...paths].reverse() : paths) {
    const path = adapter === "control" ? "ordinary" : "range";
    const run = await measureOutcomes(adapter === "base" ? pinned! : script, { path, perWeek: 10_000, seed });
    if (cleanCommit() !== commit) throw new Error("Benchmark checkout changed during measurement");
    if (!(run.bytesPerResult > 0)) throw new Error("No database growth");
    evidence.runs.push(compare ? { ...run, adapter } : run);
    console.log(seed, compare ? adapter : path, run.bytesPerResult, run.write.elapsedMs, run.replay.elapsedMs);
  }
}
const output = schema ? "evidence/outcomes-schema.json" : compare ? "evidence/outcomes-lookup.json" : "evidence/outcomes.json";
writeFileSync(new URL(output, import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
