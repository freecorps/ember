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
