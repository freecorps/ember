/**
 * The internal test flag of Worker-side refresh (#217, docs/design/auth-refresh.md §10) until slice b5 ships
 * `ember.refresh`: the Auth DO serves `signingKey()` only with it. It is a property under a symbol private to this
 * module, which is no entry point of the package (`package.json` `exports`): no published option type, `ember.json` or
 * `auth.config.ts` can carry it, and only the repo's tests (from source) set it.
 */
const INTERNAL_REFRESH = Symbol("ember.auth.internalRefreshForTests");

/** `settings` with the flag on (tests only). */
export function withInternalRefreshForTests<T extends object>(settings: T): T {
  return { ...settings, [INTERNAL_REFRESH]: true };
}

/** Whether the settings `emberAuth` was given carry the flag (own property, copied by `emberAuthLazy`'s rest). */
export function internalRefreshOn(settings: object): boolean {
  return (settings as { [INTERNAL_REFRESH]?: unknown })[INTERNAL_REFRESH] === true;
}

const ROTATION_DELAY = Symbol("ember.auth.rotationDelayForTests");

/**
 * `settings` whose Auth DO waits `ms` inside every key rotation, before it mints (tests only): it yields to other
 * events there, as an async adapter or a `fetch` would, which shows the one-rotation-at-a-time chain is load-bearing.
 */
export function withRotationDelayForTests<T extends object>(settings: T, ms: number): T {
  return { ...settings, [ROTATION_DELAY]: ms };
}

/** The delay `withRotationDelayForTests` set, or 0. */
export function rotationDelayForTests(settings: object): number {
  const ms = (settings as { [ROTATION_DELAY]?: unknown })[ROTATION_DELAY];
  return typeof ms === "number" && ms > 0 ? ms : 0;
}
