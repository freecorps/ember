/**
 * Waiting for a link to reach a WITNESSED head (docs/design/e2ee.md §10.5 item 9, the freshness contract with PR 5):
 * - (a) the `legacy_import` runner (PR 7) waits for `ktCovers(result, its legacy_import)` before writing a batch, so
 *   no envelope sealed under an import exists before the witness admitted the import: `waitForKtCoverage`;
 * - (c) the owner of a chain monitors its own links: a link it appended that does not reach the confirmed head within
 *   a deadline (the server withholding it from the log, a witness that never admits it) is an alert:
 *   `monitorOwnLink`.
 *
 * `verify` is the caller's own verification (`verifyUserWithKt` / `verifyOrgWithKt` of a freshly fetched bundle and
 * chain): this module only re-runs it and reads `ktCovers`. A verification that throws is retried until the
 * deadline (a stale witness, a batch not published yet) and its error kept for the result. Pure timers, no I/O.
 */
import type { ChainRef } from "../sigchain.ts";
import { ktCovers, type KtResult } from "./verify.ts";

export type KtCoverageOptions = {
  /** Give up after this long (ms). */
  timeoutMs: number;
  /** Between two verifications (ms). Default 2000. */
  intervalMs?: number;
  /** Stops waiting (resolves `{ covered: false, reason: "aborted" }`). */
  signal?: AbortSignal;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type KtCoverage<R extends Pick<KtResult, "ktStatus" | "entry"> = KtResult> =
  | { covered: true; result: R }
  | { covered: false; reason: "timeout" | "aborted"; last?: R; error?: unknown };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Re-runs `verify` until its result covers `link` (`ktCovers`: witnessed, same generation, at or before the head). */
export async function waitForKtCoverage<R extends Pick<KtResult, "ktStatus" | "entry">>(link: Pick<ChainRef, "chainGen" | "seq">, verify: () => Promise<R>, o: KtCoverageOptions): Promise<KtCoverage<R>> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const deadline = now() + o.timeoutMs;
  let last: R | undefined;
  let error: unknown;
  for (;;) {
    if (o.signal?.aborted) return { covered: false, reason: "aborted", ...(last ? { last } : {}), ...(error !== undefined ? { error } : {}) };
    try {
      last = await verify();
      error = undefined;
      if (ktCovers(last, link)) return { covered: true, result: last };
    } catch (e) {
      error = e;
    }
    const left = deadline - now();
    if (left <= 0) return { covered: false, reason: "timeout", ...(last ? { last } : {}), ...(error !== undefined ? { error } : {}) };
    await sleep(Math.min(o.intervalMs ?? 2000, left));
  }
}

/** A link this client appended to its own chain, watched until a witnessed head covers it. */
export type OwnLinkMonitor = {
  /** `covered`, `timeout` (the alert fired) or `stopped`. */
  readonly done: Promise<"covered" | "timeout" | "stopped">;
  stop(): void;
};

/**
 * Self-monitoring (§10.5 item 9 (c)): calls `onAlert` once if `link` is not covered by a witnessed head of the owner's
 * own chain within `timeoutMs`. The alert carries no secret: the link's position and the last error's code.
 */
export function monitorOwnLink(
  link: Pick<ChainRef, "chainGen" | "seq">,
  verify: () => Promise<Pick<KtResult, "ktStatus" | "entry">>,
  o: Omit<KtCoverageOptions, "signal"> & { onAlert: (alert: { chainGen: number; seq: number; code?: string }) => void },
): OwnLinkMonitor {
  const ac = new AbortController();
  const done = waitForKtCoverage(link, verify, { ...o, signal: ac.signal }).then((r) => {
    if (r.covered) return "covered" as const;
    if (r.reason === "aborted") return "stopped" as const;
    const code = (r.error as { code?: unknown } | undefined)?.code;
    try {
      o.onAlert({ chainGen: link.chainGen, seq: link.seq, ...(typeof code === "string" ? { code } : {}) });
    } catch {
      // The app's handler: its failure changes nothing here.
    }
    return "timeout" as const;
  });
  return { done, stop: () => ac.abort() };
}
