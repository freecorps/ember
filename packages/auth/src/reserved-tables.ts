/**
 * The table names an app may not use with auth: the one list `ember codegen` (through `assertNoReservedTables`) and
 * `ember migrate convex` check. An entry of its own (`@freecorps/ember-auth/reserved-tables`) that imports nothing: the
 * CLI imports it statically, so what it imported would load with every command.
 */

export const AUTH_TABLE_PREFIX = "auth:";

/**
 * Model names used by Better Auth core and its first-party plugins (1.7.x). User tables may not
 * use them (nor the `auth:` prefix), whether or not the plugin is enabled today, so enabling a
 * plugin later never collides with app data. Extend user records via `user.additionalFields`.
 */
export const RESERVED_AUTH_TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "rateLimit",
  "jwks",
  "organization",
  "member",
  "invitation",
  "team",
  "teamMember",
  "organizationRole",
  "twoFactor",
  "passkey",
  "apikey",
  "ssoProvider",
  "scimProvider",
  "scimConnectionBinding",
  "scimSubject",
  "scimUser",
  "scimGroup",
  "scimGroupMember",
  "scimProjectionGrant",
  "scimIdentityTombstone",
  "scimManagedConnection",
  "scimManagedCredential",
  "scimManagedConnectionEvent",
  "oauthApplication",
  "oauthClient",
  "oauthAccessToken",
  "oauthRefreshToken",
  "oauthConsent",
  "oauthResource",
  "oauthClientResource",
  "oauthClientAssertion",
  "deviceCode",
  "walletAddress",
  "subscription",
] as const;

const RESERVED = new Set<string>(RESERVED_AUTH_TABLES);

/** Whether auth takes `name` in any app. The names an app's own options give Better Auth's tables (`modelName`) are apart. */
export const isReservedAuthTable = (name: string): boolean => name.startsWith(AUTH_TABLE_PREFIX) || RESERVED.has(name);
