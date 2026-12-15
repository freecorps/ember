// D-111 (owner, 2026-12-15): T8 is the median of three N = 8 draws, as D-110 made T1 the median of three N = 1 draws.
// Each draw is one `auth-r8.ts run --n 8 --label <x> --n1-label unlabelled,cal2,draw3`, analysed alone by
// `auth-r8-analyze.ts --label <x> --n1-label unlabelled,cal2,draw3` against the same T1. This script reads those
// analyses and judges the draws:
//
//   bun docs/spikes/remote/scripts/auth-r8-t8.ts --labels d110-attempt2,d111-draw2,d111-draw3 --n1-label unlabelled,cal2,draw3
//
// writes evidence/auth-r8-t8-<labels>.json. Each draw is judged by D-104's rule at its verdict step (≥ 95 % served and
// ≤ 1 % errors); the result is the median of those outcomes, i.e. "scales" when a majority of the draws scale (two of
// three). It is counted, not read off the draw with the median T8: a draw can serve ≥ 95 % and still fail on errors, so
// T8's order alone does not decide it (review of #440). T8 is reported as the draws' median. A draw whose analysis is
// not a verdict ("incomplete", or "not a verdict" against another T1) makes the result "incomplete"; draws sized from
// different T1s or steps are refused.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const EVIDENCE = join(import.meta.dir, "..", "evidence");
const arg = (name: string) => {
  const at = process.argv.indexOf(name);
  const v = at >= 0 ? process.argv[at + 1] : undefined;
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
};
const LABEL = /^[a-z0-9][a-z0-9-]{0,30}$/;
const labels = arg("--labels").split(",");
const n1 = arg("--n1-label").split(",");
if (labels.length !== 3 || new Set(labels).size !== labels.length || labels.some((l) => !LABEL.test(l))) throw new Error("--labels: three distinct N = 8 run labels ([a-z0-9-]), comma-separated (D-111)");
if (n1.some((l) => !LABEL.test(l))) throw new Error("--n1-label: the N = 1 labels each draw was analysed with ([a-z0-9-]), comma-separated");

const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const draws = labels.map((label) => {
  const analysis = join(EVIDENCE, `auth-r8-analysis-${label}-n1-${n1.join("-")}.json`);
  const run = join(EVIDENCE, `auth-r8-n8-${label}.json`);
  for (const f of [analysis, run]) if (!existsSync(f)) throw new Error(`no evidence at ${f}`);
  const v = JSON.parse(readFileSync(analysis, "utf8")).verdict;
  if (!v) throw new Error(`${analysis}: no verdict block`);
  return {
    label,
    run: { file: `auth-r8-n8-${label}.json`, sha256: sha(run) },
    analysis: { file: `auth-r8-analysis-${label}-n1-${n1.join("-")}.json`, sha256: sha(analysis) },
    T1: v.T1 as number | null,
    n1Files: JSON.stringify((v.n1Reference?.files ?? []).map((f: { file: string; sha256: string }) => [f.file, f.sha256])),
    uVerdict: v.uVerdict as number | null,
    offeredAtVerdict: v.offeredAtVerdict as number | null,
    servedAtVerdict: v.servedAtVerdict as number | null,
    errorsAtVerdict: v.errorsAtVerdict as number | null,
    T8: v.T8 as number | null,
    ratio: v.ratio as number | null,
    result: v.result as string,
  };
});
// One T1 (the same N = 1 files, the same digests) and one verdict step across the draws, or no median.
for (const key of ["T1", "n1Files", "uVerdict"] as const)
  if (new Set(draws.map((d) => JSON.stringify(d[key]))).size !== 1) throw new Error(`the draws differ in ${key}: ${draws.map((d) => `${d.label} ${JSON.stringify(d[key])}`).join(", ")}`);

const verdicts = draws.every((d) => d.result === "scales" || d.result === "does not scale");
const byT8 = [...draws].sort((x, y) => (x.T8 ?? -1) - (y.T8 ?? -1));
// The median T8 only over draws that are all verdicts: a non-verdict draw has no T8 to rank.
const median = verdicts ? byT8[(byT8.length - 1) / 2]! : null;
const T1 = draws[0]!.T1;
const scalingDraws = draws.filter((d) => d.result === "scales").length;
const out = {
  rule: "median of the N = 8 draws (D-111); each draw judged by D-104 at its verdict step against D-110's T1",
  T1,
  n1Reference: JSON.parse(draws[0]!.n1Files).map(([file, sha256]: [string, string]) => ({ file, sha256 })),
  uVerdict: draws[0]!.uVerdict,
  requiredOkPerSec: T1 === null ? null : +(6 * T1).toFixed(3),
  draws: draws.map(({ n1Files: _, ...d }) => d),
  medianT8Draw: median?.label ?? null,
  T8: median?.T8 ?? null,
  ratio: T1 !== null && T1 > 0 && median?.T8 != null ? +(median.T8 / T1).toFixed(3) : null,
  scalingDraws,
  result: !verdicts ? "incomplete" : scalingDraws * 2 > draws.length ? "scales" : "does not scale",
};
const file = join(EVIDENCE, `auth-r8-t8-${labels.join("-")}.json`);
writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
console.log(`T8 (D-111): ${draws.map((d) => `${d.label} ${d.T8} (${d.result})`).join(", ")} → median T8 ${out.T8} (${median?.label ?? "none: not every draw is a verdict"}), ${out.ratio}× T1 ${T1}; ${out.scalingDraws} of ${draws.length} scale → ${out.result}`);
console.log(`wrote ${file}`);
