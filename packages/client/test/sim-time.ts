// Simulated time for the multiTab tests (#266, #274): multitab.test.ts and the multiTab cases of channels.test.ts.
//
// A BroadcastChannel hop of the fake tabs is a 0 ms timer, and the hub's own timers (`clientIdTimeoutMs`,
// `openTimeoutMs`, heartbeats) are timers too. On wall-clock time a busy machine let those timers win against message
// hops (a follower that missed the leader's clientId opened a socket of its own). On fake `setTimeout`/`setInterval`/
// `Date`, `until` runs the simulation in order (what is due now, then the next timer), so CPU load cannot reorder it. A
// window in which something must not happen is `elapse(ms)`: that much simulated time passes, every timer in it fires.
import { vi } from "vitest";
import type { BroadcastChannelConstructor } from "../src/multitab.ts";

/**
 * Clients whose hub module is still being loaded (the older `multiTab` option loads it with `import()`: real module
 * loading, not a timer). No simulated time passes while one is: the load is instant on the simulated clock, so a
 * hub timer can never fire because the machine was slow to load a module.
 */
const hubsLoading = new Set<() => boolean>();

/** Puts fake `setTimeout`/`setInterval`/`Date` in place (in a `beforeEach`). */
export function useSimulatedTime(): void {
  // `setImmediate` and `queueMicrotask` stay real: `until` yields to the event loop with the first, and the fake locks
  // and sockets run on the second.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  // As Node does, a delay under 1 ms is 1 ms. The fake clock makes a 0 ms timer due at once outside a tick but 1 ms later
  // inside one, so a timer set by the test (or in a microtask between ticks) could fire before an older one: two
  // messages posted on a fake BroadcastChannel would arrive out of order. With the clamp, same-delay timers keep the order
  // they were set in. (`useRealTimers` puts the real `setTimeout` back.)
  const fakeSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => fakeSetTimeout(fn, Math.max(1, Number(ms) || 0), ...args), fakeSetTimeout) as typeof setTimeout;
}

/** Back to wall-clock time (in an `afterEach`, once the test's clients are closed). */
export function useRealTime(): void {
  hubsLoading.clear();
  vi.useRealTimers();
}

/**
 * A tab's BroadcastChannel class that tells when the hub is built (it opens its channels in its constructor: the first
 * one says it is), and `track(client)`, which keeps the simulated clock still while that client's hub is loading.
 */
export function hubLoadTracker(Base: BroadcastChannelConstructor): { BroadcastChannel: BroadcastChannelConstructor; track(client: { readonly tabRole: string | null }): void } {
  let built = false;
  const BroadcastChannel = class extends Base {
    constructor(name: string) {
      super(name);
      built = true;
    }
  };
  return {
    BroadcastChannel,
    // Until it is built the client says "starting"; a client closed before that ends up with no role.
    track: (client) => void hubsLoading.add(() => !built && client.tabRole === "starting"),
  };
}

const realTurn = () => new Promise<void>((r) => setImmediate(r));

/** Real work the simulated clock must wait for: a hub still loading. */
const hubLoading = () => [...hubsLoading].some((still) => still());

/** Waits, on real time and without moving the simulated clock, while `busy()` holds (up to 5 s). */
async function waitReal(busy: () => boolean, cond: () => unknown = () => false): Promise<void> {
  const since = performance.now();
  while (busy() && !cond()) {
    if (performance.now() - since > 5_000) throw new Error("stuck for 5 s: a hub still loading, or no timer left and the condition never held");
    await realTurn();
  }
}

/**
 * Runs the simulation until `cond` holds: whatever is due now settles (a real event-loop turn: every microtask), then
 * the clock moves to the next timer and fires it. Fails once `budgetMs` of simulated time passed without it. While real
 * work is in flight (a hub still loading, or no timer at all, as when a closed client's RUM chunk is still loading) no
 * simulated time passes.
 */
export async function until(cond: () => unknown, budgetMs = 2_000): Promise<void> {
  const end = Date.now() + budgetMs;
  for (;;) {
    await realTurn();
    if (cond()) return;
    if (Date.now() >= end) throw new Error(`condition not met within ${budgetMs} simulated ms`);
    if (hubLoading() || vi.getTimerCount() === 0) {
      await waitReal(() => hubLoading() || vi.getTimerCount() === 0, cond);
      continue;
    }
    await vi.advanceTimersToNextTimerAsync();
  }
}

/** Runs the simulation until `p` settles: its outcome. */
export async function settled<T>(p: Promise<T>, budgetMs?: number): Promise<T> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  await until(() => done, budgetMs);
  return p;
}

/** Exactly `ms` of simulated time pass (1 ms at a time, no hub loading meanwhile): every timer due in it fires, in order. */
export async function elapse(ms: number): Promise<void> {
  for (let i = 0; i < ms; i++) {
    await waitReal(hubLoading);
    await vi.advanceTimersByTimeAsync(1);
  }
  await waitReal(hubLoading);
}
