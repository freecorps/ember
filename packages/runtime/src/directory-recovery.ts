// The bucketed catalog's recovery rules (#218 slice 6a′, docs/design/catalog.md §2 "Admission control", §4.3): a
// bucket's admission control (V16), its per-generation shed record and the availability watch on it (m10, CR3, DD1,
// DD9, EE9, EE10, EE17), and a shard's re-registration delays. Pure logic over values and an explicit clock: no
// Cloudflare API, so the bucket, the shard and the tests read the same rule.

/** A bucket call's admission class (§2, V16), in shedding order; `read` and `fence` are never shed. */
export type AdmitClass = "read" | "fence" | "report" | "import" | "rereg" | "first";

/**
 * The rate (admitted directory calls over the last second) at which each class is shed (§2, V16): schema reports
 * first, then imports, then re-registrations, and a first registration only at the hard ceiling, since it gates a
 * shard's first commit (§5). Measured against the workerd bench (`test/directory-admission-bench.test.ts`) and recorded
 * in contracts.md "Shard catalog: recovery".
 */
export const ADMISSION_LIMITS: Readonly<Record<"report" | "import" | "rereg" | "first", number>> = { report: 500, import: 650, rereg: 800, first: 950 };

const SLOTS = 10;
const SLOT_MS = 100;

/**
 * Counts the calls it admitted over the last second (ten 100 ms slots), each as the units it is charged, and sheds the ones
 * that find `limit` reached, answering a retry delay of 1–2 s (jitter). Only admitted calls count: a shed answer does no
 * work. In memory: an eviction forgets the window, which only admits more for a second.
 */
export class RateWindow {
  private readonly slots = new Array<number>(SLOTS).fill(0);
  private slot = -Infinity;

  /** null: admitted (and counted); otherwise the retry delay (ms) to answer the shed caller. */
  admit(limit: number, now: number, random: number, units = 1): number | null {
    const cur = Math.floor(now / SLOT_MS);
    // A clock that went backwards (another isolate's, a test's) restarts the window: counting into slots the current
    // window no longer covers would keep a stale second's count, shedding for as long as the clock lags (Mira, #367).
    if (cur < this.slot || cur - this.slot >= SLOTS) this.slots.fill(0);
    else for (let s = this.slot + 1; s <= cur; s++) this.slots[s % SLOTS] = 0;
    this.slot = cur;
    if (this.rate() >= limit) return 1000 + Math.floor(random * 1000);
    this.charge(units);
    return null;
  }

  /** What the call just admitted cost beyond what `admit` counted, known once it ran. */
  charge(units: number): void {
    this.slots[this.slot % SLOTS]! += units;
  }

  /** What was admitted over the last second. */
  rate(): number {
    return this.slots.reduce((a, b) => a + b, 0);
  }
}

/**
 * A bucket's admission control (V16): one window for all its calls, and a limit per class, so a storm of shed
 * re-registrations never pushes first registrations past the ceiling.
 */
export class Admission {
  private readonly window = new RateWindow();

  admit(cls: AdmitClass, now: number, random: number): number | null {
    return this.window.admit(cls === "read" || cls === "fence" ? Infinity : ADMISSION_LIMITS[cls], now, random);
  }

  rate(): number {
    return this.window.rate();
  }
}

/** The availability watch's alarm period, the gap that means the bucket did not run, and a failed call's longest retry (§4.3). */
export const WATCH_PERIOD_MS = 60_000;
export const WATCH_GAP_MS = 120_000;
export const RETRY_MAX_MS = 90 * 60_000;

/** One generation's shed record (`_ember_dir_shed`, §4.3): sheds, late re-registrations, failures seen, the watch. */
export interface ShedRow {
  gen: number;
  n: number;
  /** The bucket's clock (ms): its last shed, late re-registration, failure it saw, or its watch's start or gap. */
  lastAt: number;
  watch: "running" | "stopped";
  watchAt: number;
  startedAt: number;
}

/** A (re)start of the watch (DD1): running, `watch_at = last_at = started_at = now`; the count is kept. */
export function watchStart(r: ShedRow | null, gen: number, now: number): ShedRow {
  return { gen, n: r?.n ?? 0, lastAt: now, watch: "running", watchAt: now, startedAt: now };
}

/**
 * A record of generation `gen` (m10, CR3, DD9): a shed re-registration, a `late` one, or a failed one the bucket saw.
 * `n + 1` and `last_at = now`; a stopped watch restarts (one of its four restart events), a missing row starts one.
 */
export function shedRecord(r: ShedRow | null, gen: number, now: number): ShedRow {
  const base = r === null || r.watch === "stopped" ? watchStart(r, gen, now) : r;
  return { ...base, n: (r?.n ?? 0) + 1, lastAt: now };
}

/**
 * A boot or a call that finds the watch running and `now − watch_at > 120 s`: the bucket did not run meanwhile, so its
 * calls may have failed; `last_at = now` (a gap). A stopped watch's `watch_at` is stale by design: nothing (DD1, M1).
 */
export function watchTouch(r: ShedRow, now: number): ShedRow {
  return r.watch === "running" && now - r.watchAt > WATCH_GAP_MS ? { ...r, lastAt: now } : r;
}

/**
 * An alarm firing (DD1, EE10): the gap check first, then the stop check against the `last_at` the gap check may just
 * have moved, so a firing that ends a long gap records it and cannot stop the watch on the same firing. Stops once
 * `now ≥ last_at + max(2 W_b, 90 min)`; otherwise persists `watch_at = now`.
 */
export function watchFire(r: ShedRow, now: number, wMs: number): ShedRow {
  if (r.watch !== "running") return r;
  const t = watchTouch(r, now);
  if (now >= t.lastAt + Math.max(2 * wMs, RETRY_MAX_MS)) return { ...t, watch: "stopped", watchAt: now };
  return { ...t, watchAt: now };
}

/** A re-registration's next attempt after the bucket shed it (m10): `now + s` plus up to 50% jitter. */
export function reregAfterShed(now: number, retryAfterMs: number, random: number): number {
  return now + Math.ceil(retryAfterMs * (1 + random / 2));
}

/** The k-th consecutive failed re-registration (m10, k ≥ 1): `now + min(1 h, 60 s · 2^k)` plus up to 50% jitter. */
export function reregAfterFailure(now: number, k: number, random: number): number {
  return now + Math.ceil(Math.min(3_600_000, 60_000 * 2 ** Math.min(k, 16)) * (1 + random / 2));
}

/** The legacy shards' fixed one-time spread (§9.3, D-53): 24 h. */
export const LEGACY_SPREAD_MS = 24 * 3_600_000;
