// The harness's workload driver (#233): open-loop arrivals at a fixed rate, latency measured from each request's
// intended send time (no coordinated omission: a slow server delays the schedule, and the delay counts), and the
// workload's random draws from the synthetic generator's own PRNG (sfc32, seeded).

import { Rng } from "@freecorps/ember-testing/synthetic";
import { latency, type Latency } from "./stats.ts";

/** The workload's random stream (sfc32 from `@freecorps/ember-testing/synthetic`), from a 32-bit seed. */
export function workloadRng(seed: number): Rng {
  return new Rng(seed >>> 0);
}

export interface OpenLoopResult {
  method: "open loop";
  /** Arrivals per second asked for, and the window. */
  targetPerSecond: number;
  seconds: number;
  /** Arrivals scheduled in the window; sent; not sent because the window closed first (saturation). */
  intended: number;
  sent: number;
  unsent: number;
  ok: number;
  errors: number;
  firstErrors: string[];
  /** Completed requests per second, over the window plus the drain of the last ones in flight. */
  achievedPerSecond: number;
  /** Any `saturatedBy` reason. */
  saturated: boolean;
  /**
   * Why the stream is saturated: the client could not keep the schedule (`unsent`, `send lag p99 > 100 ms`), the server
   * did not keep up with the arrivals (`achieved < 95 % of target`), or it queued them (`p50 > 100 ms`: the median
   * request waited over 100 ms from its intended send time; this harness's operations take a few ms unloaded).
   */
  saturatedBy: string[];
  /** Successful requests: from the intended send time to the response. */
  ms: Latency;
  /** Failed requests, the same way (counted apart from `ms`). */
  errorMs: Latency;
  /** How late requests left against the schedule (the client's own delay, `maxInFlight` reached). */
  sendLagMs: Latency;
  maxInFlight: number;
}

export interface OpenLoopOptions {
  /** Arrivals per second. */
  rate: number;
  /** The window in ms: arrivals are scheduled in [0, ms). */
  ms: number;
  /** Requests in flight at most (a full window waits, and the wait counts in the latency). */
  maxInFlight: number;
  /** Sends arrival `i`. */
  fire: (i: number) => Promise<unknown>;
}

/** The delay past which a stream counts as saturated (see `saturatedBy`). */
export const SATURATED_MS = 100;

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs one open-loop stream: arrival i is due at `start + i / rate`, sent then whatever is still in flight. */
export async function openLoop(o: OpenLoopOptions): Promise<OpenLoopResult> {
  if (!(o.rate > 0 && Number.isFinite(o.rate))) throw new RangeError(`openLoop: rate must be > 0, got ${o.rate}`);
  const t0 = now();
  const end = t0 + o.ms;
  const intended = Math.floor((o.rate * o.ms) / 1000);
  const lat: number[] = [];
  const errLat: number[] = [];
  const lag: number[] = [];
  const firstErrors: string[] = [];
  let ok = 0;
  let errors = 0;
  let sent = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  const pending = new Set<Promise<void>>();
  for (let i = 0; i < intended; i++) {
    const due = t0 + (i * 1000) / o.rate;
    const ahead = due - now();
    if (ahead >= 1) await sleep(ahead);
    while (inFlight >= o.maxInFlight) await new Promise<void>((r) => waiters.push(r));
    // Behind schedule past the window: the rest are not sent (and the run is saturated).
    if (now() >= end && due < now() - 1) break;
    sent++;
    inFlight++;
    lag.push(Math.max(0, now() - due));
    const p: Promise<void> = o
      .fire(i)
      .then(
        () => {
          ok++;
          lat.push(now() - due);
        },
        (e: unknown) => {
          errors++;
          errLat.push(now() - due);
          if (firstErrors.length < 3) firstErrors.push(String((e as Error)?.message ?? e).slice(0, 200));
        },
      )
      .finally(() => {
        inFlight--;
        pending.delete(p);
        waiters.shift()?.();
      });
    pending.add(p);
  }
  await Promise.all(pending);
  const seconds = Math.max(o.ms, now() - t0) / 1000;
  const achievedPerSecond = Math.round((ok / seconds) * 10) / 10;
  const sendLagMs = latency(lag);
  const ms = latency(lat);
  const saturatedBy = [
    ...(intended > sent ? ["unsent"] : []),
    ...((sendLagMs.p99 ?? 0) > SATURATED_MS ? [`send lag p99 > ${SATURATED_MS} ms`] : []),
    ...(achievedPerSecond < 0.95 * o.rate ? ["achieved < 95 % of target"] : []),
    ...((ms.p50 ?? 0) > SATURATED_MS ? [`p50 > ${SATURATED_MS} ms`] : []),
  ];
  return {
    method: "open loop",
    targetPerSecond: o.rate,
    seconds: Math.round(seconds * 100) / 100,
    intended,
    sent,
    unsent: intended - sent,
    ok,
    errors,
    firstErrors,
    achievedPerSecond,
    saturated: saturatedBy.length > 0,
    saturatedBy,
    ms,
    errorMs: latency(errLat),
    sendLagMs,
    maxInFlight: o.maxInFlight,
  };
}
