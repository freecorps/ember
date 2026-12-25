// When a token ends, for the client and for the token sources that hold one (`@freecorps/ember-react-native`,
// `@freecorps/ember-auth/react`). An entry of its own (`/token-end`, internal) and with no import: the modules that the
// client loads with `import()` use it, and one that imports the whole package would make a bundler without code splitting
// wrap all of it for lazy init.

/** The times in a token's payload (null: it is no JWT), not verified. */
export type TokenTimes = { readonly exp?: unknown; readonly iat?: unknown } | null;

/**
 * When a token that arrives now ends, in ms of this device's clock; null when it does not say (no `exp`). `last`: the one
 * that came before it here, if any (with the same times, it ends when that one does).
 *
 * That clock may be wrong, and `exp` is of the server's: with a clock far enough ahead every new token would look as if it
 * had ended (#699). So a token with `iat` ends after its whole life, `exp - iat`, from now, unless the clock is taken at
 * its word:
 * - For the first token, when it says that some of its life is left: that one often comes from a cache or a rendered page,
 *   well into its life, and the next one shows a clock that is wrong. The same for one with the `iat` of the last and
 *   another `exp`: there `iat` is not when the token was made (the session's start, or 0).
 * - For any other, when it leaves it at least half the time that a new one has until it is renewed (`before` ms ahead of
 *   its end). One further into its life than that is held too long: the server's refusal is what renews it.
 */
export function tokenEnd(token: TokenTimes, before: number, last: { token: TokenTimes; end: number | null } | undefined, now = Date.now()): number | null {
  const { exp, iat } = token ?? {};
  if (typeof exp !== "number") return null;
  const was = last?.token;
  const same = was?.iat === iat;
  if (same && was?.exp === exp) return last!.end;
  const end = exp * 1000;
  const life = typeof iat === "number" ? end - iat * 1000 : 0;
  const left = end - now;
  return life <= 0 || (left <= life && (last && !same ? left - before >= (life - before) / 2 : left > 0)) ? end : now + life;
}
