// Run under the heavy lock from bench/megatenant with bun run bench:catalog.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { layouts, measureCatalog, mixedLayouts, type Share } from "./catalog.ts";
import { requireHeavyLock } from "./lock.ts";

requireHeavyLock("catalog");
const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
function cleanCommit() {
  const head = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=all", "--", ":(top)packages", ":(top)bun.lock", ".", ":(exclude)evidence"))
    throw new Error("Commit benchmark and package changes before measuring catalog storage");
  return head;
}

const mixed = process.argv[2] === "--mixed";
if (process.argv.length !== (mixed ? 3 : 2)) throw new Error("Expected only the optional --mixed flag");
const commit = cleanCommit();
const evidence = {
  commit, started: new Date().toISOString(), node: process.version, sqlite: process.versions.sqlite,
  cpu: cpus()[0]?.model, platform: process.platform, arch: process.arch, release: release(),
  runs: [] as (ReturnType<typeof measureCatalog> & { share?: Share })[],
};
const shares: Share[] = mixed ? [0, 10, 100] : [100];
const variants = mixed ? mixedLayouts : layouts;
for (const share of shares) for (let round = 0; round < 3; round++) {
  const seed = 225000 + round;
  let indexBytes: number | undefined, unchangedBytes: number | undefined;
  for (const layout of [...variants.slice(round), ...variants.slice(0, round)]) {
    const run = measureCatalog(layout, 100_000, seed, share);
    indexBytes ??= run.trees._ember_dir_shards_size;
    if (run.trees._ember_dir_shards_size !== indexBytes) throw new Error("Unmatched catalog size index");
    if (layout === "ordinary" || layout === "separate") {
      unchangedBytes ??= run.trees._ember_dir_shards;
      if (run.trees._ember_dir_shards !== unchangedBytes) throw new Error("Changed ordinary registration tree");
    }
    if (run.verified !== run.rows || run.paired !== (layout === "ordinary" ? 0 : run.rows * share / 100))
      throw new Error("Unexpected catalog population");
    if (cleanCommit() !== commit) throw new Error("Catalog benchmark checkout changed");
    evidence.runs.push(mixed ? { share, ...run } : run);
    console.log(share, seed, layout, run.bytesPerName);
  }
}
writeFileSync(new URL(mixed ? "evidence/catalog-mixed.json" : "evidence/catalog.json", import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
