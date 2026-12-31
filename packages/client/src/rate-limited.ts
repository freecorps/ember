// The 429 of an auth endpoint (Better Auth's rate limiter, #289): an error that says when to try again.
import { retryAfterMs } from "@freecorps/ember-values/retry-after";
import { EmberError } from "./errors.ts";

/**
 * What a rate limited call fails with. `retryAfterMs` is there when the answer said how long to wait. `code` is
 * `RateLimited`, but for an `AuthError` of the React Native client, which has the server's.
 */
export type RateLimitedError = Error & { readonly code: string; readonly data?: { readonly retryAfterMs?: number } | undefined };

/**
 * The error for a 429 of an auth endpoint, for a token source (or a sign-in form) of your own:
 * `if (res.status === 429) throw rateLimited(res)`. A source that throws it is not signed out, and the client does not
 * call it again before `retryAfterMs` is over.
 */
export function rateLimited(res: { readonly headers: { get(name: string): string | null } }, message = "too many requests"): EmberError<"RateLimited", { retryAfterMs?: number }> {
  const ms = retryAfterMs(res.headers);
  return new EmberError("RateLimited", message, ms === undefined ? {} : { retryAfterMs: ms });
}

/**
 * Whether `e` is the 429 of an auth endpoint: the code `RateLimited` (`rateLimited`, `useBetterAuthToken`), or
 * `rateLimited: true` (the React Native client's `AuthError`). Not an application's own `RateLimited` error
 * (`@freecorps/ember-rate-limit`): `isError` narrows that one. `EmberClient` goes by this too.
 */
export function isRateLimited(e: unknown): e is RateLimitedError {
  const { code, kind, rateLimited } = (e ?? {}) as { code?: unknown; kind?: unknown; rateLimited?: unknown };
  return e instanceof Error && kind !== "app" && (code === "RateLimited" || rateLimited === true);
}
