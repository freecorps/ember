// The run loop of run.ts (#233): RUNS passes over the modes, where a run that throws is recorded as not valid (with
// what it threw) and the next one starts, so the evidence is always written and covers every run.

import type { Mode } from "./shape.ts";

/** A run that threw: what it threw, and nothing measured. */
export type FailedRun = { valid: false; invalid: string[]; mode: Mode; run: number; threw: true };

export async function collectRuns<R extends { valid: boolean; invalid: string[] }>(
  modes: readonly Mode[],
  runs: number,
  runOne: (mode: Mode, run: number) => Promise<R>,
  log: (line: string) => void,
  describe: (e: unknown) => string = (e) => String((e as Error)?.message ?? e),
): Promise<{ results: Partial<Record<Mode, R[]>>; failed: FailedRun[]; valid: boolean }> {
  const results: Partial<Record<Mode, R[]>> = {};
  const failed: FailedRun[] = [];
  for (let run = 1; run <= runs; run++) {
    for (const mode of modes) {
      log(`==> run ${run}/${runs}, ${mode}`);
      let r: R | FailedRun;
      try {
        r = await runOne(mode, run);
        (results[mode] ??= []).push(r);
      } catch (e) {
        r = { valid: false, invalid: [`threw: ${describe(e)}`], mode, run, threw: true };
        failed.push(r);
      }
      log(`<== run ${run}/${runs}, ${mode}: ${r.valid ? "valid" : `NOT VALID: ${r.invalid.join("; ")}`}`);
    }
  }
  const valid = failed.length === 0 && Object.values(results).every((rs) => rs.every((r) => r.valid));
  return { results, failed, valid };
}
