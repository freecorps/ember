/**
 * Production's limits of time in a test (#242): what a command's hooks (`./commands.ts`) and a call of `ctx.authAdmin` may take.
 *
 * With fake timers, on the test's clock, which only the test moves: what is not done at the limit fails as there. The limit is
 * no timer of that clock, or `vi.runAllTimers()` would go there at once, past what a hook still has to wait for. It becomes one
 * only when the clock has stood for `STANDS_MS` of real time: then nothing but the limit ends the hook, or it has a lot of work
 * to do that no timer holds up (a hash, an import), which that time is for.
 *
 * With real timers nothing fails, since the machine may just be slow: the console says so once.
 */
const [realSetTimeout, realClearTimeout] = [globalThis.setTimeout.bind(globalThis), globalThis.clearTimeout.bind(globalThis)];
const native = globalThis.setTimeout;
const STANDS_MS = 2_000;
const LOOK_MS = 5;

/** `ms`: the limit. `then`: what production does at it. */
export function testLimit(ms: number, then: string) {
  let said = false;
  return <T>(run: () => Promise<T>, until: number, late: () => Error): Promise<T> => {
    if (globalThis.setTimeout === native) {
      const timer = realSetTimeout(() => {
        if (said) return;
        said = true;
        console.warn(`convexTest: ${late().message}. In production ${then} after ${ms / 1000} s; not here, with real timers, since a slow machine is no failure (vi.useFakeTimers() has it fail as there). (Said once.)`);
      }, Math.max(0, until - Date.now()));
      timer.unref();
      return run().finally(() => realClearTimeout(timer));
    }
    return new Promise<T>((resolve, reject) => {
      let clock = Date.now();
      let stood = 0;
      let atLimit: ReturnType<typeof setTimeout> | undefined;
      let looks: ReturnType<typeof setTimeout>;
      const { setTimeout, clearTimeout } = globalThis;
      const end = (settle: () => void) => {
        realClearTimeout(looks);
        clearTimeout(atLimit);
        settle();
      };
      const settled = (settle: () => void) => end(Date.now() > until ? () => reject(late()) : settle);
      const look = () => {
        if (Date.now() > until) return end(() => reject(late()));
        stood = Date.now() === clock ? stood + 1 : 0;
        clock = Date.now();
        if (stood * LOOK_MS >= STANDS_MS) atLimit ??= setTimeout(() => end(() => reject(late())), until - clock);
        looks = realSetTimeout(look, LOOK_MS);
      };
      looks = realSetTimeout(look, LOOK_MS);
      run().then(
        (value) => settled(() => resolve(value)),
        (error: unknown) => settled(() => reject(error)),
      );
    });
  };
}
