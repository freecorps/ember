/**
 * JWT registered claim names (RFC 7519 §4.1). Ember's tokens set these itself, so the app's `ember.claims` never does:
 * `definePayload` drops them in every mode, and the Worker minter (`mint.ts`) builds the same payload, so a token minted
 * by the Auth DO and one minted in the Worker agree (docs/design/auth-refresh.md §2.6).
 */
export const REGISTERED_CLAIMS = ["iss", "sub", "aud", "exp", "nbf", "iat", "jti"] as const;
export type RegisteredClaim = (typeof REGISTERED_CLAIMS)[number];

const REGISTERED: ReadonlySet<string> = new Set(REGISTERED_CLAIMS);

/**
 * What spreading `claims` into the payload adds (`{ ...claims }`, as `definePayload` always did: `null`, `undefined`
 * and other falsy results add nothing), without the registered names, and which ones were dropped. Own properties are
 * copied as data properties, so a `__proto__` claim stays a claim.
 */
export function withoutRegisteredClaims(claims: unknown): { claims: Record<string, unknown>; dropped: string[] } {
  return without(claims, REGISTERED);
}

/**
 * Claim names Ember sets itself besides the registered ones: `sid`, the session id, which revocation
 * (`revokeSockets({ claim: "sid" })`) and the final check of a request nothing was captured for (#320) key on. An app
 * claim of that name would name another session in the JWT.
 */
export const EMBER_OWNED_CLAIMS = ["sid"] as const;
export type ReservedClaim = RegisteredClaim | (typeof EMBER_OWNED_CLAIMS)[number];

const RESERVED: ReadonlySet<string> = new Set([...REGISTERED_CLAIMS, ...EMBER_OWNED_CLAIMS]);

/** `withoutRegisteredClaims` for the app's `ember.claims`: the Ember-owned names (`sid`) are dropped too. */
export function withoutReservedClaims(claims: unknown): { claims: Record<string, unknown>; dropped: string[] } {
  return without(claims, RESERVED);
}

function without(claims: unknown, names: ReadonlySet<string>): { claims: Record<string, unknown>; dropped: string[] } {
  const own: Record<string, unknown> = { ...(claims as Record<string, unknown> | null | undefined) };
  const dropped = Object.keys(own).filter((k) => names.has(k));
  if (!dropped.length) return { claims: own, dropped };
  return { claims: Object.fromEntries(Object.entries(own).filter(([k]) => !names.has(k))), dropped };
}
