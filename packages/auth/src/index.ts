/**
 * `@freecorps/ember-auth`: first-party Better Auth for Ember (PLAN §9, §21).
 *
 * This entry is Node-safe (the CLI imports it to evaluate `ember/auth.config.ts` and run codegen).
 * The Durable Object, fetch handler and `verify` live in `@freecorps/ember-auth/worker` (workerd only), and
 * `@freecorps/ember-auth/lazy` is the same with Better Auth loaded on first use (what the generated Worker uses).
 */
export { DEFAULT_FETCH_TIMEOUT_MS, defineAuth, isEmberAuthConfig, INJECTED_OPTIONS, resolveAuthConfig } from "./define.ts";
export type { AuthEnv, AuthSession, ClaimsOf, ClaimsOfOptions, DefineAuthInput, EmberAuthConfig, EmberAuthExtras, EmberAuthFactory, EmberAuthReplicate, OrganizationClaims, ReplicaIndexes, SessionClaims } from "./define.ts";
export {
  assertProjectName,
  DEFAULT_BASE_PATH,
  DEFAULT_COOKIE_CACHE_MAX_AGE,
  DEFAULT_JWT_TTL,
  jwtIssuer,
  LOCAL_DEV_VAR,
  RATE_LIMIT_EXEMPT_PATHS,
  RATE_LIMIT_IP_HEADERS,
  resolveAuthOptions,
} from "./options.ts";
export type { PasswordHooks, ResolveOptions, UserChangeEvent, UserChangeHook } from "./options.ts";
export { AUTH_TABLE_PREFIX, RESERVED_AUTH_TABLES } from "./reserved-tables.ts";
export {
  assertNoReservedTables,
  authSchemaSQL,
  authReplicaSpec,
  authRefreshNotes,
  authTokenNotes,
  authRefreshOptions,
  authReplicaTables,
  authSessionEvents,
  authTablesManifest,
  operatorClaimProblem,
  codegenOptions,
} from "./codegen.ts";
export type { AuthFieldDescriptor, AuthFieldType, AuthRefreshDeployOptions, AuthReplicaSpec, AuthReplicaTable, AuthTableDescriptor, ManifestOptions, ReplicaFieldSpec } from "./codegen.ts";
export {
  AuthMigrationError,
  migrate,
  planMigration,
  replicaJournalDDL,
  replicaJournalDropDDL,
  REPLICA_JOURNAL_TABLE,
  REPLICA_RESYNC_EVENT,
  REPLICATED_MODELS,
  schemaDDL,
  schemaFingerprint,
  tableSpecs,
  userJournalDDL,
  userJournalDropDDL,
  USER_JOURNAL_TABLE,
} from "./ddl.ts";
export type { ColumnSpec, MigrateOptions, SqlLike, TableSpec } from "./ddl.ts";
export { onShard } from "./on-shard.ts";
export type { AppShard } from "./on-shard.ts";
export { authStaticSettings } from "./settings.ts";
export { placeKeyFingerprint } from "./routing.ts";
export type { AuthRefreshStaticSettings, AuthStaticSettings } from "./settings.ts";
export type { GetSessionStatic } from "./refresh/get-session-static.ts";
export type { AuthDuration, RefreshSettings } from "./refresh/options.ts";
export type { EmberAuthCommands } from "./command-classes.ts";
export type { SessionEventKind, SessionEventsOptions } from "./session-events.ts";
export { assertPasswordRules, CREDENTIAL_KEYS, PASSWORD_RULES } from "./password.ts";
export type { CredentialKey, CredentialLookup, PasswordPlan, PasswordRule } from "./password.ts";
export { HIDDEN_FIELDS, hiddenFieldsOf } from "./hidden.ts";
export { todo } from "./todo.ts";
export type { AuthTodoAdds } from "./todo.ts";
export type { Identity } from "./types.ts";
/** #217: the Auth DO's key handoff (`AuthRpc.signingKey`, internal until b5), `GET /api/_ember/auth/status`, `rotateJwks`. */
export type { AuthKeyStatus, AuthSigningKey, RotatedJwks } from "./refresh/keys.ts";
export type { RotatedKeys } from "./refresh/emergency.ts";

export { toAdminSession, toAdminUser, type AdminSession, type AdminUser, type UserList, type UserListQuery, type UserQuery } from "./admin.ts";
