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
import { invalidInput } from "../errors.ts";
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

/**
 * Re-runs `verify` until its result covers `link` (`ktCovers`: witnessed, same generation, at or before the head).
 * Each verification races the deadline and the signal: one that never settles still ends in `timeout` (or `aborted`)
 * on time, and its late answer is ignored. `timeoutMs` must be a finite number > 0.
 */
export async function waitForKtCoverage<R extends Pick<KtResult, "ktStatus" | "entry">>(link: Pick<ChainRef, "chainGen" | "seq">, verify: () => Promise<R>, o: KtCoverageOptions): Promise<KtCoverage<R>> {
  if (typeof o?.timeoutMs !== "number" || !Number.isFinite(o.timeoutMs) || o.timeoutMs <= 0) throw invalidInput("length", "range");
  const now = o.now ?? Date.now;
  const deadline = now() + o.timeoutMs;
  let last: R | undefined;
  let error: unknown;
  const end = (reason: "timeout" | "aborted"): KtCoverage<R> => ({ covered: false, reason, ...(last ? { last } : {}), ...(error !== undefined ? { error } : {}) });
  for (;;) {
    if (o.signal?.aborted) return end("aborted");
    const left = deadline - now();
    if (left <= 0) return end("timeout");
    const r = await within(verify, left, o.signal);
    if (r.kind === "aborted") return end("aborted");
    if (r.kind === "timeout") return end("timeout");
    if (r.kind === "ok") {
      last = r.value;
      error = undefined;
      // Covered, but only in time: a verify() that ran past the deadline before settling is a timeout.
      if (ktCovers(last, link)) return deadline - now() < 0 ? end("timeout") : { covered: true, result: last };
    } else error = r.error;
    const rest = deadline - now();
    if (rest <= 0) return end("timeout");
    if (o.signal?.aborted) return end("aborted");
    await pause(Math.min(o.intervalMs ?? 2000, rest), o.signal, o.sleep);
  }
}

/** The wait between two verifications, cut short by the signal (its timer and listener removed when it settles). */
function pause(ms: number, signal: AbortSignal | undefined, sleep: ((ms: number) => Promise<void>) | undefined): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    if (signal?.aborted) return done();
    signal?.addEventListener("abort", done, { once: true });
    if (sleep) sleep(ms).then(done, done);
    else timer = setTimeout(done, Math.min(ms, 2 ** 31 - 1));
  });
}

/** One `verify()` against the time left and the signal (whichever comes first; listeners and timer removed after). */
function within<R>(verify: () => Promise<R>, ms: number, signal: AbortSignal | undefined): Promise<{ kind: "ok"; value: R } | { kind: "error"; error: unknown } | { kind: "timeout" } | { kind: "aborted" }> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => done({ kind: "aborted" });
    const done = (x: Parameters<typeof resolve>[0]) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(x);
    };
    timer = setTimeout(() => done({ kind: "timeout" }), Math.min(ms, 2 ** 31 - 1));
    signal?.addEventListener("abort", onAbort, { once: true });
    let p: Promise<R>;
    try {
      p = verify();
    } catch (e) {
      return done({ kind: "error", error: e });
    }
    Promise.resolve(p).then(
      (value) => done({ kind: "ok", value }),
      (error: unknown) => done({ kind: "error", error }),
    );
  });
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
    // Stopped meanwhile: no alert, whatever came in.
    if (ac.signal.aborted) return "stopped" as const;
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
