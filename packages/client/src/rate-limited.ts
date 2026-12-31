// The 429 of an auth endpoint (Better Auth's rate limiter, #289): an error that says when to try again.
import { EmberError } from "./errors.ts";

type Headers = { get(name: string): string | null };

/**
 * The wait that an answer asks for: `X-Retry-After` (Better Auth's, seconds) or `Retry-After` (seconds, or an HTTP date).
 * Undefined when it names none, or when the browser hides the header (another origin that does not expose it).
 */
export function retryAfterMs(headers: Headers): number | undefined {
  const h = headers.get("x-retry-after") || headers.get("retry-after");
  if (!h) return undefined;
  const seconds = Number(h);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(h) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** What a rate limited call fails with. `retryAfterMs` is there when the answer said how long to wait. */
export type RateLimitedError = Error & { readonly code: "RateLimited"; readonly data?: { readonly retryAfterMs?: number } | undefined };

/**
 * The error for a 429 of an auth endpoint, for a token source (or a sign-in form) of your own:
 * `if (res.status === 429) throw rateLimited(res)`. A source that throws it is not signed out, and the client does not
 * call it again before `retryAfterMs` is over.
 */
export function rateLimited(res: { readonly headers: Headers }, message = "too many requests"): EmberError<"RateLimited", { retryAfterMs?: number }> {
  const ms = retryAfterMs(res.headers);
  return new EmberError("RateLimited", message, ms === undefined ? {} : { retryAfterMs: ms });
}

/**
 * Whether `e` is the 429 of an auth endpoint, from `rateLimited` or from the React Native client. Not an application's
 * own `RateLimited` error (`@freecorps/ember-rate-limit`): `isError` narrows that one.
 */
export function isRateLimited(e: unknown): e is RateLimitedError {
  return e instanceof Error && (e as { code?: unknown }).code === "RateLimited" && (e as { kind?: unknown }).kind !== "app";
}
