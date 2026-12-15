// The size of R8's c4a-11 differences, not only their tests (#444's review of D-113's run): per vantage and pair, the
// stratified shift by directory shard (the strata the deciding test uses), its 95 % bootstrap interval, and the
// smallest shift the deciding test (van Elteren, α 0.01) detects with 80 % power on these samples. Offline: it reads a
// timing evidence file with per-sample attribution (D-113's runs) and writes
// docs/spikes/remote/evidence/auth-r8-power-<label>.json. Seeded, so it reproduces.
//
//   bun docs/spikes/remote/scripts/auth-r8-timing-power.ts --label d113-timing
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectableShift, shiftInterval, type ClassAttribution } from "../auth-r8/stats.ts";

const EVIDENCE = join(dirname(fileURLToPath(import.meta.url)), "..", "evidence");
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const label = arg("label");
if (!label) throw new Error("usage: auth-r8-timing-power.ts --label <label>");

type Timing = {
  samples: Record<string, Record<string, number[]>>;
  attribution?: Record<string, Record<string, ClassAttribution>>;
  agent?: { samplesSha256?: string };
  orchestrator?: { samplesSha256?: string };
};
const run = JSON.parse(readFileSync(join(EVIDENCE, `auth-r8-n8-${label}.json`), "utf8")) as { timing?: Timing };
const timing = run.timing;
if (!timing?.attribution) throw new Error(`${label}: no per-sample attribution (evidence from before D-113)`);

const PAIRS = [
  ["hereVsUnknown", "here", "unknown"],
  ["elsewhereVsUnknown", "elsewhere", "unknown"],
  ["elsewhereVsHere", "elsewhere", "here"],
] as const;
const CI = { reps: 2000, seed: 113 };
const MDE = { alpha: 0.01, power: 0.8, reps: 400, seed: 213, stepMs: 0.5, maxMs: 40 };

const out: Record<string, unknown> = {};
for (const vantage of ["agent", "orchestrator"] as const) {
  const samples = timing.samples[vantage]!;
  const attr = timing.attribution[vantage]!;
  const rows: Record<string, unknown> = {};
  for (const [name, x, y] of PAIRS) {
    if (!samples[x] || !samples[y]) continue;
    const a = samples[x]!;
    const b = samples[y]!;
    const ka = attr[x]!.dir;
    const kb = attr[y]!.dir;
    const ci = shiftInterval(a, ka, b, kb, CI);
    const mde = detectableShift(a, ka, b, kb, MDE);
    rows[name] = { ...ci, mdeMs: mde.mdeMs, mde };
    console.log(`${vantage} ${name}: shift ${ci.shiftMs} ms, 95 % [${ci.lowMs}, ${ci.highMs}], detectable at 80 % from ${mde.mdeMs} ms`);
  }
  out[vantage] = { samplesSha256: timing[vantage]?.samplesSha256 ?? null, byDir: rows };
}

const file = join(EVIDENCE, `auth-r8-power-${label}.json`);
writeFileSync(
  file,
  JSON.stringify(
    {
      label,
      method: {
        shift: "per directory shard the Hodges–Lehmann shift (median of every a_i − b_j), averaged with van Elteren's weights n_a·n_b/(N+1)",
        interval: `percentile bootstrap, each class resampled within each directory shard, ${CI.reps} draws, seed ${CI.seed}`,
        detectable: `the deciding test (van Elteren by directory shard, α ${MDE.alpha}) on null draws (each class drawn from its shard's pooled samples) with the first class moved by δ; ${MDE.reps} draws per δ, seed ${MDE.seed}, δ from 0 by ${MDE.stepMs} ms; the first δ with power ≥ ${MDE.power}`,
      },
      ...out,
    },
    null,
    2,
  ) + "\n",
);
console.log(`wrote ${file}`);
