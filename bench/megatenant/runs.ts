// The run loop of run.ts (#233): RUNS passes over the modes, where a run that throws is recorded as not valid (with
// what it threw) and the next one starts, so the evidence is always written and covers every run. Also the harness's
// retry with a timeout per attempt (`retryWithTimeout`, the warm-up calls).

import type { Mode } from "./shape.ts";
import { spread } from "./stats.ts";

/** A run that threw: what it threw (after the reasons it had found), and what it had measured (`partial`). */
export type FailedRun = { valid: false; invalid: string[]; mode: Mode; run: number; threw: true; partial?: unknown };

export async function collectRuns<R extends { valid: boolean; invalid: string[] }>(
  modes: readonly Mode[],
  runs: number,
  runOne: (mode: Mode, run: number) => Promise<R>,
  log: (line: string) => void,
  o: {
    describe?: (e: unknown) => string;
    /** What the thrown run had measured, with the `invalid` reasons it had found (kept in front of `threw: ...`). */
    partial?: (e: unknown) => { invalid: string[] } | undefined;
  } = {},
): Promise<{ results: Partial<Record<Mode, R[]>>; failed: FailedRun[]; valid: boolean }> {
  const describe = o.describe ?? ((e: unknown) => String((e as Error)?.message ?? e));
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
        const partial = o.partial?.(e);
        r = { valid: false, invalid: [...(partial?.invalid ?? []), `threw: ${describe(e)}`], mode, run, threw: true, ...(partial ? { partial } : {}) };
        failed.push(r);
      }
      log(`<== run ${run}/${runs}, ${mode}: ${r.valid ? "valid" : `NOT VALID: ${r.invalid.join("; ")}`}`);
    }
  }
  const valid = failed.length === 0 && Object.values(results).every((rs) => rs.every((r) => r.valid));
  return { results, failed, valid };
}

/** One mode's summary: the runs (thrown ones included), the valid ones, and each number's median and range over those. */
export type ModeSummary = { runs: number; validRuns: number; cells: Record<string, ReturnType<typeof spread>> };

/**
 * The summary of each mode: every number's median and range over the VALID runs only (a run that is not valid, or
 * threw, is in the evidence but in no median), with how many runs were valid of how many ran.
 */
export function summarize<R extends { valid: boolean }>(
  modes: readonly Mode[],
  results: Partial<Record<Mode, R[]>>,
  failed: ReadonlyArray<{ mode: Mode }>,
  rows: ReadonlyArray<readonly [string, (r: R) => number | null | undefined]>,
): Record<string, ModeSummary> {
  return Object.fromEntries(
    modes.map((m) => {
      const finished = results[m] ?? [];
      const valid = finished.filter((r) => r.valid);
      const runs = finished.length + failed.filter((f) => f.mode === m).length;
      return [m, { runs, validRuns: valid.length, cells: Object.fromEntries(rows.map(([name, pick]) => [name, spread(valid.map(pick))])) }];
    }),
  );
}

/**
 * Calls `attempt` until it resolves, at most `attempts` times, `delayMs` apart. Each attempt has `timeoutMs`: past it,
 * its signal aborts and the attempt counts as failed (toward `attempts`), so a call that never answers cannot hang the
 * run. The last failure is thrown.
 */
export async function retryWithTimeout<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  o: { attempts: number; timeoutMs: number; what: string; delayMs?: number; onRetry?: (e: unknown, attempt: number) => void },
): Promise<T> {
  for (let n = 1; ; n++) {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`${o.what}: timed out after ${o.timeoutMs / 1000} s (attempt ${n} of ${o.attempts})`);
        ac.abort(e);
        reject(e);
      }, o.timeoutMs);
    });
    try {
      return await Promise.race([attempt(ac.signal), timeout]);
    } catch (e) {
      if (n >= o.attempts) throw e;
      o.onRetry?.(e, n);
      await new Promise((r) => setTimeout(r, o.delayMs ?? 0));
    } finally {
      clearTimeout(timer);
    }
  }
}
