/**
 * Codegen helpers for the CLI (Node-safe): read-only auth table descriptors (`auth:user`, ...),
 * the reserved-name check for user schemas, and the `Auth` DO baseline DDL.
 */
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";
import type { DBFieldAttribute } from "@better-auth/core/db";
import { resolveAuthConfig, type AuthSession, type EmberAuthConfig, type EmberAuthExtras, type EmberAuthFactory } from "./define.ts";
import { resolveAuthOptions } from "./options.ts";
import { hiddenFieldsOf, hiddenUserFieldsOf } from "./hidden.ts";
import { feedDDL } from "./refresh/feed.ts";
import { betterAuthPath, disabledPathsOf, workerRefreshOffReason } from "./disabled-paths.ts";
import { getSessionStaticOf, type GetSessionStatic } from "./refresh/get-session-static.ts";
import { jwtTtlSeconds, refreshOptionsOf } from "./refresh/options.ts";
import { authBasePath } from "./types.ts";
import { refreshSettingsOf } from "./refresh/test-flag.ts";
import { REPLICA_JOURNAL_TABLE, REPLICATED_MODELS, schemaDDL, tableSpecs, usesNumericIds } from "./ddl.ts";
import { sessionSubscriptionOf, type SessionEventKind } from "./session-events.ts";
import { AUTH_TABLE_PREFIX, isReservedAuthTable } from "./reserved-tables.ts";

export type AuthFieldType = "string" | "number" | "boolean" | "date" | "json" | "string[]" | "number[]" | { enum: string[] };

export type AuthFieldDescriptor = {
  /** Field name as seen by Better Auth / app code. */
  name: string;
  /** Physical column. */
  column: string;
  type: AuthFieldType;
  optional: boolean;
  unique: boolean;
  /**
   * Never leaves the Auth DO (`hidden.ts`): not returned to clients by Better Auth (password hashes, secrets, private
   * keys), a known plugin secret, or a `user` field listed in `ember.hiddenUserFields`.
   */
  hidden: boolean;
  /** `auth:<model>` this field references. */
  references?: string;
};

export type AuthTableDescriptor = {
  /** `auth:<model>`: the name app code uses (`Doc<"auth:user">`). */
  name: `auth:${string}`;
  model: string;
  table: string;
  readOnly: true;
  /** Text also with `generateId: "serial"`: the integer stays inside the Auth DO's tables, as Better Auth's API has it. */
  idType: "string";
  fields: AuthFieldDescriptor[];
};

const fieldType = (f: DBFieldAttribute): AuthFieldType => {
  if (Array.isArray(f.type)) return { enum: [...(f.type as string[])] };
  return f.type as AuthFieldType;
};

export type ManifestOptions = { project?: string };

/** Final options as the Auth DO will run them (minus database/secret). */
export const codegenOptions = (config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, o: ManifestOptions = {}) =>
  // The function form is called with an empty env: the tables must not depend on the environment.
  resolveAuthOptions(resolveAuthConfig(config, {}), { project: o.project ?? "ember" });

/** What `ember deploy` reads of `ember.refresh` (`authRefreshOptions`). */
export type AuthRefreshDeployOptions = {
  claimsVersion: string;
  claimsRollout: number | "auto";
  /** Whether the Worker answers `/get-session` (G5, G8, #217 Q12), why not, and the app hooks an opt-in skips. */
  getSession: GetSessionStatic;
  /** `ember.refresh.ignoreColumns`: stale up to `reconfirmAfter` in `/get-session`'s answer too while Q12 is on (§3.2). */
  ignoreColumns: { user?: string[]; session?: string[] };
};

/**
 * `ember.refresh`'s claims version and rollout window as `ember deploy` compares them with the deployed Auth DO's
 * (`GET /api/_ember/auth/status`, §2.6), and the `/get-session` state it prints (docs/design/get-session-worker.md
 * G8, §4); null unless the mode is `"worker"`, and null when `disabledPaths` turns it off (#358: the Auth DO then
 * serves no feed).
 */
export function authRefreshOptions(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions): AuthRefreshDeployOptions | null {
  const resolved = resolveAuthConfig(config, {});
  const r = refreshOptionsOf((resolved as { ember?: { refresh?: unknown; jwtTtl?: unknown } }).ember, "auth");
  if (r?.mode !== "worker" || workerRefreshOffReason((resolved as { disabledPaths?: unknown }).disabledPaths, "/token") !== null) return null;
  // The Auth DO's own computation (`refreshSettingsOf`): with `/get-session` served by the Worker, `bv` folded in (Q12).
  const settings = refreshSettingsOf({}, resolved);
  if (!settings) throw new Error('auth: ember.refresh says mode "worker", but the Auth DO would not run it (refreshSettingsOf); please report this');
  return {
    claimsVersion: settings.claimsVersion,
    claimsRollout: r.claimsRollout,
    getSession: getSessionStaticOf(resolved),
    ignoreColumns: r.ignoreColumns,
  };
}

/** The line `ember dev`/`ember deploy` print when `disabledPaths` turns the Worker refresh off (`reason`: `workerRefreshOffReason`). */
const refreshOffLine = (reason: string) => `auth: ember.refresh mode "worker" is off (${reason}): every /token goes to the Auth DO, which issues no grant`;

/**
 * What `ember dev` and `ember deploy` say about `ember.refresh` mode `"worker"` and Better Auth's `disabledPaths` (#358):
 * one line when `/token` is disabled (the mode is off, and why), or one per entry that looks meant for `/token` but that
 * Better Auth never matches (a trailing slash, the base path: it compares entries verbatim with the request's path
 * relative to the base path), since `/token` and its Worker renewal then stay served. Empty otherwise.
 */
export function authRefreshNotes(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions): string[] {
  const resolved = resolveAuthConfig(config, {}) as { basePath?: string; disabledPaths?: unknown; ember?: { refresh?: unknown; jwtTtl?: unknown } };
  if (refreshOptionsOf(resolved.ember, "auth")?.mode !== "worker") return [];
  const off = workerRefreshOffReason(resolved.disabledPaths, "/token");
  if (off !== null) return [refreshOffLine(off)];
  const basePath = authBasePath(resolved.basePath);
  const d = disabledPathsOf(resolved.disabledPaths);
  return (typeof d === "string" || d === null ? [] : d)
    .filter((p) => betterAuthPath(p, basePath) === "/token")
    .map((p) => `auth: disabledPaths lists ${JSON.stringify(p)}, which Better Auth never matches (it compares entries verbatim with the path after ${JSON.stringify(basePath)}, without a trailing slash): /token stays served, by the Worker refresh too; list "/token" to disable it`);
}

/** The longest `ember.jwtTtl`, in seconds, that a shard remembers a revocation for (24 hours, less the minute that it adds: `REVOKE_MAX_MS` of `@freecorps/ember-runtime`). */
const REVOCABLE_TTL_S = 86_400 - 60;

/** What codegen warns about `ember.jwtTtl`: JWTs that may outlive the revocation of their session. Empty otherwise. */
export function authTokenNotes(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions): string[] {
  const { jwtTtl } = (resolveAuthConfig(config, {}) as { ember?: { jwtTtl?: unknown } }).ember ?? {};
  const ttl = jwtTtlSeconds(jwtTtl);
  if (ttl !== null && ttl <= REVOCABLE_TTL_S) return [];
  const why = ttl === null ? "is no duration, so nobody can tell how long a token lives" : "is longer than that";
  return [`auth: a shard remembers for at most 24 hours that a session was revoked, and ember.jwtTtl (${JSON.stringify(jwtTtl)}) ${why}: a token of a revoked session may be accepted again after it. Set a duration below 24 hours, like "5m"`];
}

/** The operators of a `fromAuth(claim, { operator })` function, as `@freecorps/ember-server` keeps them (`OperatorSpec`). */
export type OperatorClaim = { claim: string; in: readonly (string | true)[] };

/** User fields that no request of the user sets by itself. */
const NOT_THE_USERS: ReadonlySet<string> = new Set(["id", "emailVerified", "createdAt", "updatedAt"]);
/** The longest `ember.jwtTtl` of an app with operators, in seconds (`OPERATOR_TOKEN_S` of `@freecorps/ember-server`). */
const OPERATOR_TTL_S = 3_600;

/** Names that say what somebody is, but not where: with organizations, `ember.claims` may take them from the member's row. */
const ROLE_ANYWHERE = /^((is|current|active|user)_?)*(role|admin|owner)$/i;

type MadeUp = { user: Record<string, unknown>; session: Record<string, unknown> };
/**
 * What somebody does without the leave of anyone, in fields that they do not write by themselves: a condition on one may
 * hide a field that they do write, so `ember.claims` is asked about each combination. (Not `banned`: that user gets no
 * token. `role` starts as the plugin gives it to everybody.)
 */
const DOES: ReadonlyArray<{ field?: string; says: string; to: (who: MadeUp) => void }> = [
  { field: "emailVerified", says: "verified their email address", to: ({ user }) => void (user.emailVerified = true) },
  { field: "phoneNumberVerified", says: "verified their phone number", to: ({ user }) => void Object.assign(user, { phoneNumber: "+15555550100", phoneNumberVerified: true }) },
  { field: "twoFactorEnabled", says: "turned two-factor authentication on", to: ({ user }) => void (user.twoFactorEnabled = true) },
  { field: "isAnonymous", says: "signed in as an anonymous user", to: ({ user }) => void (user.isAnonymous = true) },
  { says: "made an organization of their own", to: ({ session }) => void Object.assign(session, { activeOrganizationId: "ember-codegen", activeTeamId: "ember-codegen" }) },
];

/**
 * What is wrong with an operator claim in this config (docs/design/operator-routing.md §5), for codegen. `error`: nothing
 * issues it, its tokens live too long, a user can give it to themselves, or a change of it would not reach the tokens in
 * time. `warnings`: what could not be told. `ember.claims` is asked about made-up users: one who set nothing, and others
 * whose fields hold a value that makes an operator, one field at a time (one may hide another) and all of them, each with
 * and without what a user brings about by themselves (`DOES`).
 */
export async function operatorClaimProblem(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, op: OperatorClaim): Promise<{ error: string } | { warnings: string[] } | null> {
  const resolved = resolveAuthConfig(config, {});
  const ember = (resolved as { ember?: Pick<EmberAuthExtras, "claims" | "jwtTtl" | "refresh"> }).ember ?? {};
  const { claims, jwtTtl } = ember;
  if (!claims) return { error: `no token has the ${op.claim} claim: issue it in ember.claims (ember/auth.config.ts)` };
  const ttl = jwtTtlSeconds(jwtTtl);
  if (ttl === null || ttl > OPERATOR_TTL_S) return { error: `ember.jwtTtl must be a duration of at most one hour in an app with operators: until its token ends, somebody who lost the ${op.claim} claim is still one` };
  const tables = getAuthTables(codegenOptions(resolved, {}));
  if (ROLE_ANYWHERE.test(op.claim) && tables.member && ![op.claim, "role"].some((k) => Object.hasOwn(tables.user?.fields ?? {}, k))) {
    return { error: `the ${op.claim} claim can be what somebody is in their organization, and every organization has its admins: users have no ${op.claim === "role" ? "role" : `${op.claim} or role`} field here. Give the claim a name of its own, like platformRole, and take it from a field of the user with input: false` };
  }
  type Field = { model: "user" | "session"; key: string; column: string; users: boolean; value: (v: string | true) => unknown };
  const fields = (["user", "session"] as const).flatMap((model) =>
    Object.entries(tables[model]?.fields ?? {})
      .filter(([k]) => !(model === "user" ? NOT_THE_USERS : SESSION_FIELDS).has(k))
      .map(([key, f]): Field => {
        const t = Array.isArray(f.type) ? "string" : f.type;
        return {
          model,
          key,
          column: f.fieldName ?? key,
          users: f.input !== false,
          value: (v) => (t === "boolean" ? true : t === "number" ? 1 : t === "date" ? new Date(0) : t === "string[]" ? [String(v)] : t === "json" ? { [op.claim]: v } : String(v)),
        };
      }),
  );
  /** What a new user's row, or a new session's, has where nobody gave a value. */
  const defaults = (model: "user" | "session") =>
    Object.fromEntries(
      Object.entries(tables[model]?.fields ?? {}).flatMap(([key, f]) => {
        const d = f.defaultValue as unknown;
        const value = typeof d === "function" ? (d as () => unknown)() : d;
        return value === undefined ? [] : [[key, value]];
      }),
    );
  const plugins = ((resolved as { plugins?: unknown }).plugins ?? []) as Array<{ id?: string; options?: { defaultRole?: string } }>;
  const adminPlugin = plugins.find((p) => p?.id === "admin");
  const does = DOES.filter((d) => (d.field === undefined ? !!tables.organization : Object.hasOwn(tables.user?.fields ?? {}, d.field)));
  const situations = Array.from({ length: 1 << does.length }, (_, i) => does.filter((_, bit) => i & (1 << bit)));
  /** The claim's value for a user with these fields set, who did these things. */
  const askOne = async (set: readonly Field[], v: string | true, did: typeof does): Promise<string | true | undefined> => {
    const who: MadeUp = {
      user: { ...(adminPlugin ? { role: adminPlugin.options?.defaultRole ?? "user" } : {}), ...defaults("user"), id: "ember-codegen", email: "codegen@example.com", name: "codegen", emailVerified: false },
      session: { ...defaults("session"), id: "ember-codegen", userId: "ember-codegen", ...(tables.organization ? { activeOrganizationId: null } : {}) },
    };
    for (const d of did) d.to(who);
    for (const f of set) who[f.model][f.key] = f.value(v);
    const got = (await claims(who as unknown as AuthSession))?.[op.claim] as string | true;
    return op.in.includes(got) ? got : undefined;
  };
  /** The first of `situations` in which these fields make an operator. */
  const ask = async (set: readonly Field[], v: string | true): Promise<{ got: string | true; did: typeof does } | undefined> => {
    for (const did of situations) {
      const got = await askOne(set, v, did);
      if (got !== undefined) return { got, did };
    }
    return undefined;
  };
  const refresh = refreshOptionsOf(ember, "auth");
  const worker = refresh?.mode === "worker" && workerRefreshOffReason((resolved as { disabledPaths?: unknown }).disabledPaths, "/token") === null ? refresh : null;
  const ignored = (f: Field) => worker?.ignoreColumns[f.model]?.some((c) => c === f.key || c === f.column) === true;
  const warnings: string[] = [];
  const own = fields.filter((f) => f.users);
  /** Whether a column that the refresh feed watches decides the claim. */
  let watched = false;
  try {
    const nobody = await ask([], true);
    if (nobody !== undefined) {
      const { got, did } = nobody;
      return { error: `ember.claims gives the ${op.claim} claim ${JSON.stringify(got)}, which makes an operator, to a user ${did.length ? `who only ${did.map((d) => d.says).join(" and ")}: anybody can` : "with nothing set"}` };
    }
    for (const v of op.in) {
      for (const set of [...own.map((f) => [f]), own]) {
        const got = await ask(set, v);
        const one = set.length === 1 ? set[0] : undefined;
        if (got !== undefined) return { error: `a user can give themselves the ${op.claim} claim ${JSON.stringify(got.got)}: ember.claims takes it from ${one ? `${one.model}.${one.key}, which` : "fields that"} the user writes. Declare ${one ? "that field" : "them"} with input: false` };
      }
      if (!worker) continue;
      for (const f of fields.filter((x) => !x.users)) {
        if ((await ask([f], v)) === undefined) continue;
        if (ignored(f)) return { error: `ember.claims takes the ${op.claim} claim from ${f.model}.${f.key}, which ember.refresh.ignoreColumns leaves out: somebody who lost it would be an operator until ember.refresh.reconfirmAfter (${worker.reconfirmAfterMs / 3_600_000} h). Take it out of that list` };
        watched = true;
      }
    }
  } catch (e) {
    warnings.push(`could not ask ember.claims whether a user can give themselves the ${op.claim} claim (it threw: ${e instanceof Error ? e.message : String(e)}): make sure that no field a user can write decides it`);
  }
  if (worker && !watched) {
    warnings.push(
      `with ember.refresh in mode "worker", a change of the ${op.claim} claim reaches new tokens within ${worker.feedMaxAgeMs / 1000 + 1} s only when it is a change of a column of the user or the session, and no column was seen to hold it. From anywhere else (a list in the code, another table) somebody who lost it gets new tokens with it for up to ember.refresh.reconfirmAfter (${worker.reconfirmAfterMs / 3_600_000} h): keep it in a field of the user, or raise ember.refresh.claimsVersion with each change (docs/design/operator-routing.md §4)`,
    );
  }
  return warnings.length ? { warnings } : null;
}
const SESSION_FIELDS: ReadonlySet<string> = new Set(["id", "token", "userId", "expiresAt", "createdAt", "updatedAt", "ipAddress", "userAgent", "activeOrganizationId", "activeTeamId"]);

export function authTablesManifest(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, o: ManifestOptions = {}): AuthTableDescriptor[] {
  const resolved = resolveAuthConfig(config, {});
  const options = codegenOptions(resolved, o);
  const numericIds = usesNumericIds(options);
  const tables = getAuthTables(options);
  const specs = new Map(tableSpecs(options).map((s) => [s.key, s]));
  // `ember.hiddenUserFields`: checked here (codegen), so a typo fails before a deploy.
  const hiddenUser = hiddenUserFieldsOf(resolved);
  // `ember.refresh.ignoreColumns` against the tables, as the Auth DO will build its triggers (`feedDDL`).
  const refresh = refreshOptionsOf((resolved as { ember?: { refresh?: unknown; jwtTtl?: unknown } }).ember, "auth");
  if (refresh?.mode === "worker") feedDDL(options, refresh.ignoreColumns);
  const out: AuthTableDescriptor[] = [];
  for (const [model, table] of Object.entries(tables)) {
    const spec = specs.get(model);
    if (!spec) continue; // disableMigrations
    const hidden = hiddenFieldsOf(model, table.fields, hiddenUser, true);
    const fields: AuthFieldDescriptor[] = [];
    for (const [key, f] of Object.entries(table.fields)) {
      if ((f.fieldName ?? key) === "id") continue;
      const d: AuthFieldDescriptor = {
        name: key,
        column: f.fieldName ?? key,
        type: numericIds && f.references?.field === "id" ? "string" : fieldType(f),
        optional: f.required === false,
        unique: f.unique === true,
        hidden: hidden.has(key),
      };
      if (f.references) d.references = `${AUTH_TABLE_PREFIX}${f.references.model}`;
      fields.push(d);
    }
    out.push({
      name: `${AUTH_TABLE_PREFIX}${model}`,
      model,
      table: table.modelName,
      readOnly: true,
      idType: "string",
      fields,
    });
  }
  return out;
}

/**
 * Throw if any user table name collides with an auth table: the static reserved list, the
 * `auth:` prefix, or a model/physical name produced by this auth config (custom `modelName`s).
 */
export function assertNoReservedTables(userTables: Iterable<string>, config?: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions) {
  const reserved = new Set<string>();
  if (config) {
    for (const t of authTablesManifest(config)) {
      reserved.add(t.model);
      reserved.add(t.table);
    }
  }
  const bad: string[] = [];
  for (const name of userTables) {
    if (isReservedAuthTable(name) || reserved.has(name)) bad.push(name);
  }
  if (bad.length) {
    throw new Error(
      `Table name(s) reserved for auth: ${bad.join(", ")}. Auth tables are owned by the Auth DO and exposed read-only as "auth:<model>"; extend users via user.additionalFields in auth.config.ts.`,
    );
  }
}

/** Baseline DDL for the Auth DO (what `ember codegen` can write to `_generated/auth.sql`). */
export const authSchemaSQL = (config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, o: ManifestOptions = {}) =>
  schemaDDL(codegenOptions(config, o));

// ------------------------------------------------------------------------------------------------ replication

/** One replicated field (what `@freecorps/ember-server`'s `ReplicaFieldSpec` is). */
export type ReplicaFieldSpec = { name: string; type: AuthFieldType; optional: boolean };

/** A replicated model: the replica table the shards get plus how the Auth DO reads it (runtime `AuthReplicaTable`). */
export type AuthReplicaTable = {
  /** `auth:<model>`: the table app code queries in the org shard. */
  name: `auth:${string}`;
  source: "auth";
  idType: "string";
  /** Visible fields only: hidden ones never leave the Auth DO. */
  fields: ReplicaFieldSpec[];
  /**
   * `by_<field>` on references, unique and indexed fields (`by_source_id` on `id` is implicit), then the app's own
   * (`ember.replicate.<model>.indexes`).
   */
  indexes: Array<{ name: string; fields: string[] }>;
  model: string;
  /** Physical table in the Auth DO. */
  table: string;
  /** Field key → physical column and Better Auth type. */
  columns: Record<string, { column: string; kind: string }>;
};

/** What `authOutbox({ replicate })` takes (runtime `AuthReplicaSpec`); JSON, embedded in the Worker entry by the CLI. */
export type AuthReplicaSpec = {
  shardKind: string;
  version: string;
  /** Table the replication triggers write (`REPLICA_JOURNAL_TABLE`): the runtime reads it from here, never a copy. */
  journal: string;
  /** The Auth DO's ids are integers (`generateId: "serial"`): `05` finds row 5 there, so only `5` names a shard's organization. */
  numericIds?: true;
  tables: AuthReplicaTable[];
};

const SHARD_KIND = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Short stable hash (not cryptographic): the spec's fingerprint. */
function fingerprint(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/** An index name, as `.index()` takes it on an app table (`@freecorps/ember-server` schema.ts). */
const INDEX_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Names every replica table already uses. */
const RESERVED_INDEXES = new Set(["by_id", "by_creation_time", "by_source_id"]);

/** App indexes per model: each one is a column of the replica table, in every shard. */
export const MAX_REPLICA_INDEXES = 32;
/** A Durable Object's SQLite refuses a table with more columns. */
const MAX_TABLE_COLUMNS = 100;
/**
 * The most columns a replica table with `fields` replicated fields and `indexes` indexes can take, whatever its storage
 * format (`createTableSql` of `@freecorps/ember-server` ddl.ts; a test holds this to it): `_rowid`, `_id`,
 * `_creationTime` and `_json`, `id` and the fields (64 columns at most: the rest are in `_json`), the key of each index,
 * of `by_source_id` and of the creation order, and `_legacy`.
 */
export const replicaColumns = (fields: number, indexes: number): number => 4 + Math.min(64, fields + 1) + indexes + 3;

/**
 * The app's own indexes per replicated model (`ember.replicate.<model>.indexes`), as written. Throws on a key that is
 * not a replicated model, on an option it does not have, and on any index while the replication is off.
 */
function declaredIndexes(replicate: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (replicate === undefined || replicate === null) return out;
  if (typeof replicate !== "object" || Array.isArray(replicate)) throw new Error("auth: ember.replicate must be an object like { organization: true }");
  const models: readonly string[] = REPLICATED_MODELS;
  for (const [model, options] of Object.entries(replicate)) {
    if (model === "events") continue; // `session-events.ts`
    const at = `auth: ember.replicate.${model}`;
    if (!models.includes(model)) throw new Error(`${at}: ${model} is not copied into the organization shards (models that are: ${models.join(", ")})`);
    const switches = model === "organization" || model === "subscription";
    if (options === undefined || (switches && typeof options === "boolean")) continue;
    if (typeof options !== "object" || options === null || Array.isArray(options)) throw new Error(`${at} must be ${switches ? "true, false or " : ""}an object like { indexes: { by_a_b: ["a", "b"] } }`);
    for (const k of Object.keys(options)) if (k !== "indexes" && !(model === "organization" && k === "shard")) throw new Error(`${at}.${k}: unknown option (${model === "organization" ? "shard, indexes" : "indexes"})`);
    const indexes = (options as { indexes?: unknown }).indexes;
    if (indexes === undefined) continue;
    if (typeof indexes !== "object" || indexes === null || Array.isArray(indexes)) throw new Error(`${at}.indexes must map an index name to its fields, like { by_a_b: ["a", "b"] }`);
    if (Object.keys(indexes).length) out.set(model, indexes as Record<string, unknown>);
  }
  const on = replicate as { organization?: unknown; subscription?: unknown };
  if (on.subscription && !on.organization) throw new Error("auth: ember.replicate.subscription copies an organization's subscriptions into its shard, next to its other rows: set ember.replicate.organization too");
  if (out.size && !on.organization) {
    throw new Error(`auth: ember.replicate.${[...out.keys()][0]!}.indexes: nothing is replicated; set ember.replicate.organization to copy the organization tables into their shards`);
  }
  return out;
}

/** What `ember.replicate.subscription` needs of the config: the stripe plugin's model, and ids that say whose a row is. */
function checkSubscriptions(descriptors: ReadonlyMap<string, AuthTableDescriptor>, numericIds: boolean): void {
  if (!descriptors.get("subscription")?.fields.some((f) => f.name === "referenceId")) {
    throw new Error("auth: ember.replicate.subscription needs the subscriptions of @better-auth/stripe: add stripe({ ..., subscription: { enabled: true, plans } }) to the plugins of auth.config.ts");
  }
  if (numericIds) {
    throw new Error('auth: ember.replicate.subscription does not work with integer ids (generateId: "serial"): a subscription names its owner by referenceId alone, and 5 is both a user and an organization, so a user\'s subscription could reach an organization\'s shard. Use text ids, or read subscriptions with ctx.authAdmin.subscription on a system shard');
  }
}

/** Checks one model's declared indexes against its table and the indexes it already has. */
function appIndexes(model: string, declared: Record<string, unknown>, table: Pick<AuthReplicaTable, "name" | "fields" | "indexes">, hidden: ReadonlySet<string>): AuthReplicaTable["indexes"] {
  const visible = ["id", ...table.fields.map((f) => f.name)];
  // SQLite compares index names without case.
  const taken = new Map(table.indexes.map((i) => [i.name.toLowerCase(), i]));
  const out: AuthReplicaTable["indexes"] = [];
  // Every shard has the replica tables, so one table SQLite refuses stops the whole app: refused here instead.
  const count = Object.keys(declared).length;
  if (count > MAX_REPLICA_INDEXES) throw new Error(`auth: ember.replicate.${model}.indexes: ${count} indexes; a model takes at most ${MAX_REPLICA_INDEXES}`);
  const columns = replicaColumns(table.fields.length, table.indexes.length + count);
  if (columns > MAX_TABLE_COLUMNS) {
    const room = Math.max(0, count - (columns - MAX_TABLE_COLUMNS));
    throw new Error(`auth: ember.replicate.${model}.indexes: ${table.name} would need up to ${columns} columns (${table.fields.length} fields, ${table.indexes.length} automatic indexes, ${count} of the app's), and a Durable Object's table holds ${MAX_TABLE_COLUMNS}: ${room ? `declare at most ${room}` : "its fields and automatic indexes leave no room for an index of the app's"}`);
  }
  for (const [name, fields] of Object.entries(declared)) {
    const at = `auth: ember.replicate.${model}.indexes.${name}`;
    if (!INDEX_NAME.test(name) || name.includes("__")) throw new Error(`${at}: invalid index name (letters, digits and "_", starting with a letter, no "__", at most 64)`);
    if (RESERVED_INDEXES.has(name.toLowerCase())) throw new Error(`${at}: the name is reserved (every replica table has ${[...RESERVED_INDEXES].join(", ")})`);
    if (!Array.isArray(fields) || !fields.length || !fields.every((f): f is string => typeof f === "string")) throw new Error(`${at} must be a list of field names, like ["userId", "role"]`);
    const same = taken.get(name.toLowerCase());
    if (same) throw new Error(`${at}: ${table.name} already has the index ${same.name} on ${same.fields.join(", ")}; use another name`);
    fields.forEach((f, i) => {
      if (f === "_creationTime") throw new Error(`${at}: leave _creationTime out (every index ends with it)`);
      if (hidden.has(f)) throw new Error(`${at}: ${f} is a hidden field of ${model}: it never leaves the Auth Durable Object, so ${table.name} does not have it`);
      if (!visible.includes(f)) throw new Error(`${at}: ${model} has no field ${JSON.stringify(f)} (fields: ${visible.join(", ")})`);
      if (fields.indexOf(f) !== i) throw new Error(`${at}: ${f} is listed twice`);
    });
    const index = { name, fields: [...fields] };
    taken.set(name.toLowerCase(), index);
    out.push(index);
  }
  return out;
}

/**
 * Organization replication (`ember.replicate.organization` in auth.config.ts, PLAN §22 L3): the replicated tables and
 * how to read them, or null when it is off. Node-safe and pure: the CLI computes it at codegen/build, so the Worker's
 * shards get the tables without loading Better Auth.
 */
export function authReplicaSpec(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, o: ManifestOptions = {}): AuthReplicaSpec | null {
  const resolved = resolveAuthConfig(config, {}) as EmberAuthConfig;
  const declared = declaredIndexes(resolved.ember?.replicate);
  const want = resolved.ember?.replicate?.organization;
  if (!want) return null;
  const shardKind = typeof want === "object" && want.shard !== undefined ? want.shard : "org";
  if (typeof shardKind !== "string" || !SHARD_KIND.test(shardKind) || shardKind === "global") {
    throw new Error(`auth: ember.replicate.organization.shard must be a shard kind like "org" (got ${JSON.stringify(shardKind)})`);
  }
  const options = codegenOptions(config, o);
  const descriptors = new Map(authTablesManifest(config, o).map((d) => [d.model, d]));
  if (!descriptors.has("organization") || !descriptors.has("member")) {
    throw new Error("auth: ember.replicate.organization needs the organization() plugin in auth.config.ts");
  }
  const specs = new Map(tableSpecs(options).map((s) => [s.key, s]));
  const tables: AuthReplicaTable[] = [];
  const subscriptions = !!resolved.ember?.replicate?.subscription;
  const numericIds = usesNumericIds(options);
  if (subscriptions) checkSubscriptions(descriptors, numericIds);
  for (const model of REPLICATED_MODELS) {
    if (model === "subscription" && !subscriptions) continue;
    const d = descriptors.get(model);
    const s = specs.get(model);
    if (!d || !s) continue;
    const visible = d.fields.filter((f) => !f.hidden);
    const indexed = new Set(s.indexes.filter((i) => i.columns.length === 1).map((i) => i.columns[0]!));
    const columns: AuthReplicaTable["columns"] = {};
    for (const c of s.columns) if (c.field !== "id" && visible.some((f) => f.name === c.field)) columns[c.field] = { column: c.name, kind: c.kind ?? "string" };
    tables.push({
      name: d.name,
      source: "auth",
      idType: d.idType,
      fields: visible.map((f) => ({ name: f.name, type: f.type, optional: f.optional })),
      indexes: visible.filter((f) => f.references || f.unique || indexed.has(f.column)).map((f) => ({ name: `by_${f.name}`, fields: [f.name] })),
      model,
      table: d.table,
      columns,
    });
  }
  // The version asks for a resync of every organization when what the Auth DO sends changes. The app's own indexes are
  // left out of it: a shard builds them over the rows it already has (the migration's staged backfill), so adding,
  // changing or dropping one resyncs nobody, and an environment without any keeps the version it had.
  const version = fingerprint(JSON.stringify([shardKind, tables]));
  for (const [model, indexes] of declared) {
    const t = tables.find((x) => x.model === model);
    if (!t) throw new Error(`auth: ember.replicate.${model}.indexes: this auth config has no ${model} model (is its option of the organization() plugin on?)`);
    t.indexes.push(...appIndexes(model, indexes, t, new Set(descriptors.get(model)!.fields.filter((f) => f.hidden).map((f) => f.name))));
  }
  return { shardKind, version, journal: REPLICA_JOURNAL_TABLE, ...(numericIds ? { numericIds: true as const } : {}), tables };
}

/** The app's subscription to session events (`ember.replicate.events.session`, #235) as the CLI reads it, or null. */
export function authSessionEvents(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions): { fn: string; kinds: readonly SessionEventKind[] } | null {
  const sub = sessionSubscriptionOf((resolveAuthConfig(config, {}) as { ember?: unknown }).ember, "auth");
  return sub && { fn: sub.fn, kinds: sub.kinds };
}

/** The replica tables alone (`emberTest({ replicas })`, `createEmberWorker({ replicas })`). */
export const authReplicaTables = (config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, o: ManifestOptions = {}) => replicaTablesOf(authReplicaSpec(config, o));
/** `authReplicaTables`, of a spec that is there already. */
export const replicaTablesOf = (spec: AuthReplicaSpec | null) => {
  return (spec?.tables ?? []).map(({ name, source, idType, fields, indexes }) => ({ name, source, shardKind: spec!.shardKind, idType, fields, indexes }));
};
