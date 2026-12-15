/**
 * Verified caller identity. Structurally identical to `Identity` in `@freecorps/ember-server` (kept local so
 * this package has no dependency on the engine).
 */
export type Identity = {
  subject: string;
  issuer?: string;
  /** Expiry, seconds since epoch. */
  exp?: number;
  /** When the token was issued, seconds since epoch (JWT `iat`). */
  iat?: number;
  claims?: Record<string, unknown>;
};

/** Where Better Auth's routes live unless the config says otherwise (`basePath`). */
export const DEFAULT_BASE_PATH = "/api/auth";

/**
 * The base path Better Auth serves for a configured `basePath`: `options.basePath || "/api/auth"` (1.7,
 * `createAuthContext` in `context/create-context.mjs`, the handler in `auth/base.mjs`). `||`, not `??`: an empty string
 * is the default too (#293). Every place Ember derives the auth base path goes through here, so the Worker's routing,
 * the Turnstile gate and the Auth DO agree with Better Auth's router.
 */
export function authBasePath(basePath: string | undefined): string {
  return basePath || DEFAULT_BASE_PATH;
}
