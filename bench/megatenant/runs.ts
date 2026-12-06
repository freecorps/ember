// The run loop of run.ts (#233): RUNS passes over the modes, where a run that throws is recorded as not valid (with
// what it threw) and the next one starts, so the evidence is always written and covers every run. Also the harness's
// retry with a timeout per attempt (`retryWithTimeout`, the warm-up calls).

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
