// The harness's workload driver (#233): open-loop arrivals at a fixed rate, latency measured from each request's
// intended send time (no coordinated omission: a slow server delays the schedule, and the delay counts), and the
// workload's random draws from the synthetic generator's own PRNG (sfc32, seeded). Every arrival of every stream draws
// from its own stream, seeded from (seed, stream, arrival): concurrent streams, and the order in which requests
// complete, cannot change which operations a run sends (`workloadPlan`).

import { Rng } from "@freecorps/ember-testing/synthetic";
import { latency, type Latency } from "./stats.ts";

/** The workload's random stream (sfc32 from `@freecorps/ember-testing/synthetic`), from a 32-bit seed. */
export function workloadRng(seed: number): Rng {
  return new Rng(seed >>> 0);
}

/** murmur3's 32-bit finalizer. */
function fmix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A 32-bit seed from integers (each below 2^32). */
export function mixSeed(...xs: number[]): number {
  let h = 0x9e3779b9;
  for (const x of xs) h = fmix((h ^ (x >>> 0)) + 0x7f4a7c15);
  return h;
}

/** The PRNG of arrival `i` of stream `stream` (its own stream: nothing else draws from it). */
export function arrivalRng(seed: number, stream: number, i: number): Rng {
  return workloadRng(mixSeed(seed, stream, i));
}

/** The workload's streams (the `stream` of `arrivalRng`). */
export const STREAM = { create: 1, post: 2, list: 3, dashboard: 4, step: 5 } as const;

/** What the workload draws its operations against: the data set's sizes per tenant. */
export interface WorkloadShape {
  tenants: number;
  boards: number;
  /** Lines per created order. */
  lines: number;
  customers(tenant: number): number;
  products(tenant: number): number;
  orders(tenant: number): number;
  invoices(tenant: number): number;
}

/** An order create, as row indexes into the data set (the harness turns them into ids). */
export interface CreateOp {
  tenant: number;
  board: number;
  customer: number;
  lines: Array<{ product: number; qty: number }>;
  actor: string;
}

/**
 * An invoice post: the order made by create arrival `create` (null: none is due yet), or a seed order (`order` of
 * `tenant`, one the import did not invoice) when that create was not sent or failed.
 */
export interface PostOp {
  create: number | null;
  tenant: number;
  order: number;
}

/** A list page: a status list's first page, the next page of list arrival `continues`, or a customer's invoices. */
export type ListOp = { kind: "status"; tenant: number; status: (typeof STATUSES)[number]; continues: number | null } | { kind: "invoices"; tenant: number; customer: number };

export const STATUSES = ["open", "reserved", "invoiced", "shipped", "cancelled"] as const;

/** A post bills the order created this long before it (in its stream's schedule), so that order exists by then. */
export const POST_LAG_S = 1;

/**
 * The operations a run sends, as pure functions of (seed, stream, arrival): two runs with the same seed and rates send
 * the same operations, whatever the timing. Uniform picks of tenants, customers, products and boards (an assumption:
 * shape.ts).
 */
export function workloadPlan(seed: number, shape: WorkloadShape, rates: { create: number; post: number }) {
  const createIn = (stream: number, i: number): CreateOp => {
    const rng = arrivalRng(seed, stream, i);
    const tenant = rng.int(0, shape.tenants - 1);
    const board = rng.int(0, shape.boards - 1);
    const customer = rng.int(0, shape.customers(tenant) - 1);
    const np = shape.products(tenant);
    const lines = Array.from({ length: shape.lines }, () => ({ product: rng.int(0, np - 1), qty: rng.int(1, 5) }));
    return { tenant, board, customer, lines, actor: `user-${rng.int(0, 49)}` };
  };
  const statusOf = (i: number) => {
    const rng = arrivalRng(seed, STREAM.list, i);
    return { tenant: rng.int(0, shape.tenants - 1), status: STATUSES[rng.int(0, STATUSES.length - 1)]! };
  };
  return {
    /** Mix order create arrival `i`. */
    create: (i: number): CreateOp => createIn(STREAM.create, i),
    /** Step `step` (its index), order create arrival `i`. */
    step: (step: number, i: number): CreateOp => createIn(mixSeed(STREAM.step, step), i),
    /** Invoice post arrival `i`: the create due POST_LAG_S before it, one each while posts are no faster than creates. */
    post(i: number): PostOp {
      // The create arrival due POST_LAG_S before this post's due time (the epsilon absorbs float error at exact ratios).
      const j = Math.floor(((i - POST_LAG_S * rates.post) * rates.create) / rates.post + 1e-9);
      const rng = arrivalRng(seed, STREAM.post, i);
      const tenant = j >= 0 ? createIn(STREAM.create, j).tenant : rng.int(0, shape.tenants - 1);
      const n = shape.orders(tenant);
      return { create: j >= 0 ? j : null, tenant, order: rng.int(Math.min(shape.invoices(tenant), n - 1), n - 1) };
    },
    /** List arrival `i`: 0 mod 3 a status list's first page, 1 the next page of arrival i - 1, 2 a customer's invoices. */
    list(i: number): ListOp {
      if (i % 3 === 2) {
        const rng = arrivalRng(seed, STREAM.list, i);
        const tenant = rng.int(0, shape.tenants - 1);
        return { kind: "invoices", tenant, customer: rng.int(0, shape.customers(tenant) - 1) };
      }
      if (i % 3 === 1) return { kind: "status", ...statusOf(i - 1), continues: i - 1 };
      return { kind: "status", ...statusOf(i), continues: null };
    },
    /** Dashboard arrival `i`: the tenant. */
    dashboard: (i: number): { tenant: number } => ({ tenant: arrivalRng(seed, STREAM.dashboard, i).int(0, shape.tenants - 1) }),
  };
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
  /** p50 of the successful requests due in the window's first and last thirds (the trend criterion). */
  trend: { firstThirdP50: number | null; lastThirdP50: number | null };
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
  /** Sends arrival `i`, due at `due` (`performance.now()` time): what a request's own latency runs from. */
  fire: (i: number, due: number) => Promise<unknown>;
}

/** The delay past which a stream counts as saturated (see `saturatedBy`). */
export const SATURATED_MS = 100;
/** Trend criterion: saturated when the last third's p50 is over TREND_FACTOR times the first third's. */
export const TREND_FACTOR = 2;
/** Relative criterion (`markRelativeSaturation`): a step's p50 over RELATIVE_FACTOR times the lowest unsaturated step's. */
export const RELATIVE_FACTOR = 5;
/** Samples a third needs for the trend criterion to apply. */
const TREND_MIN_SAMPLES = 10;

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The arrivals an open-loop stream schedules in its window (`openLoop`'s `intended`). */
export function intendedArrivals(rate: number, ms: number): number {
  return Math.floor((rate * ms) / 1000);
}

/**
 * One result per intended arrival of a stream, created before the stream starts: a reader of arrival i (a post
 * billing create i) waits for it, whether that arrival was sent yet or not. `settle(i, v)` gives arrival i's result
 * (null when it failed); `settleRest()`, when the stream is over, gives null to every arrival that was never sent.
 * Out of range reads get null.
 */
export class ArrivalResults<T> {
  private readonly slots: Array<{ promise: Promise<T | null>; resolve: (v: T | null) => void }>;
  constructor(n: number) {
    this.slots = Array.from({ length: n }, () => {
      let resolve!: (v: T | null) => void;
      const promise = new Promise<T | null>((r) => (resolve = r));
      return { promise, resolve };
    });
  }
  get(i: number): Promise<T | null> {
    return this.slots[i]?.promise ?? Promise.resolve(null);
  }
  /** Arrival i's result; a later settle of the same arrival is ignored. */
  settle(i: number, v: T | null): void {
    this.slots[i]?.resolve(v);
  }
  settleRest(): void {
    for (const s of this.slots) s.resolve(null);
  }
}

/** Runs one open-loop stream: arrival i is due at `start + i / rate`, sent then whatever is still in flight. */
export async function openLoop(o: OpenLoopOptions): Promise<OpenLoopResult> {
  if (!(o.rate > 0 && Number.isFinite(o.rate))) throw new RangeError(`openLoop: rate must be > 0, got ${o.rate}`);
  const t0 = now();
  const end = t0 + o.ms;
  const intended = intendedArrivals(o.rate, o.ms);
  const lat: number[] = [];
  const first: number[] = [];
  const last: number[] = [];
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
      .fire(i, due)
      .then(
        () => {
          ok++;
          const ms = now() - due;
          lat.push(ms);
          if (due - t0 < o.ms / 3) first.push(ms);
          else if (due - t0 >= (2 * o.ms) / 3) last.push(ms);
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
  const trend = { firstThirdP50: latency(first).p50, lastThirdP50: latency(last).p50 };
  const rising = first.length >= TREND_MIN_SAMPLES && last.length >= TREND_MIN_SAMPLES && trend.lastThirdP50! > TREND_FACTOR * trend.firstThirdP50!;
  const saturatedBy = [
    ...(intended > sent ? ["unsent"] : []),
    ...((sendLagMs.p99 ?? 0) > SATURATED_MS ? [`send lag p99 > ${SATURATED_MS} ms`] : []),
    ...(achievedPerSecond < 0.95 * o.rate ? ["achieved < 95 % of target"] : []),
    ...((ms.p50 ?? 0) > SATURATED_MS ? [`p50 > ${SATURATED_MS} ms`] : []),
    ...(rising ? [`p50 rising: last third > ${TREND_FACTOR} × first third`] : []),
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
    trend,
    errorMs: latency(errLat),
    sendLagMs,
    maxInFlight: o.maxInFlight,
  };
}

/**
 * The relative criterion over a step load: a step whose p50 is over RELATIVE_FACTOR times the baseline is saturated
 * (the server queues long before the absolute SATURATED_MS mark when unloaded requests take ~3 ms). The baseline is
 * the lowest p50 among the steps no other criterion saturated (a saturated step's p50 is not an unloaded one); with
 * none, the criterion is skipped. Adds the reason to `saturatedBy` in place.
 */
export function markRelativeSaturation(steps: Array<Pick<OpenLoopResult, "targetPerSecond" | "ms" | "saturated" | "saturatedBy">>): void {
  let base: (typeof steps)[number] | undefined;
  for (const s of steps) if (!s.saturated && s.ms.p50 !== null && (!base || s.ms.p50 < base.ms.p50!)) base = s;
  if (!base) return;
  const p50 = base.ms.p50!;
  for (const s of steps) {
    if (s === base || s.ms.p50 === null || !(s.ms.p50 > RELATIVE_FACTOR * p50)) continue;
    s.saturatedBy.push(`p50 > ${RELATIVE_FACTOR} × the ${base.targetPerSecond}/s step's p50 (the lowest unsaturated)`);
    s.saturated = true;
  }
}
