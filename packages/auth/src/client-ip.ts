/**
 * The client IP Ember's auth reads, on the Worker side (the Turnstile gate's `remoteip`) and in the Auth DO (Better
 * Auth's rate limiter, `session.ipAddress`, api-key request logs): one rule for both. No imports, so the light paths
 * (`/lazy`, the Turnstile gate) stay light.
 */

/**
 * The header read unless the config names its own (`advanced.ipAddress.ipAddressHeaders`): Cloudflare sets
 * `cf-connecting-ip` on every request from the internet, and a client cannot forge it. Better Auth's own default,
 * `x-forwarded-for`, is whatever the client sends.
 */
export const RATE_LIMIT_IP_HEADERS: readonly string[] = ["cf-connecting-ip"];

/**
 * `advanced.ipAddress.ipAddressHeaders` as Ember applies it: the app's list when it names at least one header, else
 * `cf-connecting-ip`. An empty list is read as unset on purpose: Better Auth would read it as "no header" and fall back
 * to its client-chosen `x-forwarded-for` default (`ipAddressHeaders || DEFAULT_IP_HEADERS`).
 */
export function clientIpHeaders(configured: readonly string[] | undefined): string[] {
  return configured?.length ? [...configured] : [...RATE_LIMIT_IP_HEADERS];
}
