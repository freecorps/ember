/**
 * JWT registered claim names (RFC 7519 §4.1). Ember's tokens set these itself, so the app's `ember.claims` never does:
 * `definePayload` drops them in every mode, and the Worker minter (`mint.ts`) builds the same payload, so a token minted
 * by the Auth DO and one minted in the Worker agree (docs/design/auth-refresh.md §2.6).
 */
export const REGISTERED_CLAIMS = ["iss", "sub", "aud", "exp", "nbf", "iat", "jti"] as const;
export type RegisteredClaim = (typeof REGISTERED_CLAIMS)[number];

const REGISTERED: ReadonlySet<string> = new Set(REGISTERED_CLAIMS);

/** `claims` without the registered names, and which ones were dropped (empty when none). */
export function withoutRegisteredClaims(claims: Record<string, unknown>): { claims: Record<string, unknown>; dropped: string[] } {
  const dropped = Object.keys(claims).filter((k) => REGISTERED.has(k));
  if (!dropped.length) return { claims, dropped };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(claims)) if (!REGISTERED.has(k)) out[k] = v;
  return { claims: out, dropped };
}
