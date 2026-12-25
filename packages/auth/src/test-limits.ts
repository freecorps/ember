/**
 * Production's limits of time in a test (#242): what a command's hooks (`./commands.ts`) and a call of `ctx.authAdmin` may take.
 *
 * With fake timers a call has taken what its own timers took: the delays of the `setTimeout` and `setInterval` that are set
 * while it runs, one after the other. How far the test moves its clock counts for nothing, nor does work without a timer (a
 * hash, a read). What is late fails as there. A call that has no timer and does not end (`STANDS_MS` of real time) is held to
 * the limit on the test's clock.
 *
 * With real timers nothing fails, since the machine may just be slow: the console says so once. So it does when the timers are
 * replaced while the call runs, since nobody then knows what it took.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const NAMES = ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] as const;
type Timers = Record<(typeof NAMES)[number], (...a: unknown[]) => unknown>;
const here = globalThis as unknown as Timers;
const pick = () => Object.fromEntries(NAMES.map((k) => [k, here[k]])) as Timers;
const real = pick();
const STANDS_MS = 2_000;
/** What a call has, once a timer is past its limit, to end by what fired before: that one may be no wait (a timeout of its own, cleared at the end). */
const GRACE_MS = 50;

/** The calls that this code runs in: a hook's, and that of the `ctx.authAdmin` it is for. */
const calls = new AsyncLocalStorage<readonly Call[]>();
/** The test's timers, while a call puts ours in their place, and how many calls follow them: one that never ends stays with its own. */
let clock = real;
let following = 0;

class Call {
  /** When each of its timers is due, by what the call had spent as it set it. */
  readonly due = new Map<unknown, number>();
  open = true;
  private stands: unknown;
  private atLimit: unknown;
  constructor(readonly ms: number, public spent: number, private readonly late: () => void) {
    this.look();
  }
  /** After each change of `due`. */
  look(over = [...this.due.values()].some((at) => at > this.ms)): void {
    real.clearTimeout(this.stands);
    if (over) this.atLimit ??= clock.setTimeout(() => real.setTimeout(() => this.atLimit !== undefined && this.late(), GRACE_MS), this.ms - this.spent);
    else {
      clock.clearTimeout(this.atLimit);
      this.atLimit = undefined;
      if (!this.due.size) this.stands = real.setTimeout(() => this.look(true), STANDS_MS);
    }
  }
  end(): void {
    this.open = false;
    this.due.clear();
    this.look();
    real.clearTimeout(this.stands);
  }
}

const follow = (name: "setTimeout" | "setInterval") => (run: (...a: unknown[]) => unknown, delay: unknown, ...args: unknown[]) => {
  const mine = (calls.getStore() ?? []).filter((c) => c.open);
  // The fake clock runs a callback where the test moves it: a timer set in one is the call's too.
  const resume = AsyncLocalStorage.snapshot();
  const ms = Math.max(0, Number(delay) || 0);
  const fire = () => {
    for (const c of mine.filter((c) => c.due.has(handle))) {
      c.spent = Math.max(c.spent, c.due.get(handle)!);
      if (name === "setInterval") c.due.set(handle, c.spent + ms);
      else c.due.delete(handle);
      c.look();
    }
    resume(run, ...args);
  };
  const handle = clock[name](() => (mine.some((c) => (c.due.get(handle) ?? 0) > c.ms) ? void real.setTimeout(fire, GRACE_MS) : fire()), delay);
  for (const c of mine) c.due.set(handle, c.spent + ms), c.look();
  return handle;
};
const forget = (handle: unknown) => {
  for (const c of calls.getStore() ?? []) if (c.due.delete(handle)) c.look();
  clock.clearTimeout(handle);
};
/** `setTimeout` says whose place it has, for who asks whether the timers are the same. */
const ours: Timers = { setTimeout: Object.defineProperty(follow("setTimeout"), Symbol.for("ember.testing.timers"), { get: () => clock.setTimeout }), setInterval: follow("setInterval"), clearTimeout: forget, clearInterval: forget } as never;

/** Limits of `ms` each; one is of one call, for all it runs. `then`: what production does at it. */
export function testLimit(ms: number, then: string) {
  let said = false;
  const warn = (why: string) => {
    if (!said) console.warn(`convexTest: ${why} (Said once.)`);
    said = true;
  };
  return () => {
    let spent = 0;
    return async <T>(run: () => Promise<T>, late: () => Error): Promise<T> => {
      const began = here.setTimeout;
      const switched = () => warn(`the timers were faked or restored while this ran, so its limit of time is not checked: in production ${then} after ${ms / 1000} s.`);
      if (began === real.setTimeout) {
        const slow = real.setTimeout(() => warn(`${late().message}. In production ${then} after ${ms / 1000} s; not here, with real timers, since a slow machine is no failure (vi.useFakeTimers() has it fail as there).`), ms) as { unref(): void };
        slow.unref();
        return run().finally(() => {
          real.clearTimeout(slow);
          if (here.setTimeout !== began) switched();
        });
      }
      if (began !== ours.setTimeout) {
        [clock, following] = [pick(), 0];
        // With what the fake ones carry, by which `vi.useRealTimers()` puts the real ones back.
        for (const k of NAMES) here[k] = Object.assign(ours[k], clock[k]);
      }
      const mine = clock;
      following++;
      let call!: Call;
      try {
        return await new Promise<T>((resolve, reject) => {
          call = new Call(ms, spent, () => reject(late()));
          calls.run([...(calls.getStore() ?? []), call], run).then(resolve, reject);
        });
      } finally {
        spent = call.spent;
        call.end();
        if (here.setTimeout !== ours.setTimeout || clock !== mine) switched();
        if (clock === mine && !--following) for (const k of NAMES) if (here[k] === ours[k]) here[k] = clock[k];
      }
    };
  };
}
