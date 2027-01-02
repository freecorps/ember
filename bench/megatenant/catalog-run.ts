// Run under the heavy lock from bench/megatenant with bun run bench:catalog.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { layouts, measureCatalog } from "./catalog.ts";
import { requireHeavyLock } from "./lock.ts";

requireHeavyLock("catalog");
const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
function cleanCommit() {
  const head = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=all", "--", ":(top)packages", ":(top)bun.lock", ".", ":(exclude)evidence"))
    throw new Error("Commit benchmark and package changes before measuring catalog storage");
  return head;
}

const commit = cleanCommit();
const evidence = {
  commit, started: new Date().toISOString(), node: process.version, sqlite: process.versions.sqlite,
  cpu: cpus()[0]?.model, platform: process.platform, arch: process.arch, release: release(),
  runs: [] as ReturnType<typeof measureCatalog>[],
};
for (let round = 0; round < 3; round++) {
  const seed = 225000 + round;
  let indexBytes: number | undefined;
  for (const layout of [...layouts.slice(round), ...layouts.slice(0, round)]) {
    const run = measureCatalog(layout, 100_000, seed);
    indexBytes ??= run.trees._ember_dir_shards_size;
    if (run.trees._ember_dir_shards_size !== indexBytes) throw new Error("Unmatched catalog size index");
    if (cleanCommit() !== commit) throw new Error("Catalog benchmark checkout changed");
    evidence.runs.push(run);
    console.log(seed, layout, run.bytesPerName);
  }
}
writeFileSync(new URL("evidence/catalog.json", import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
