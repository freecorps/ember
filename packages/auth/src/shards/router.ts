/**
 * The adapter's router on N Auth shards (docs/design/auth-sharding.md §4.1–§4.2, #217 c3a): the owner rule and the
 * clause classifier, `Auth.remote` for every adapter operation, deferred post-commit writes, and the three errors of
 * §15 row 24 (`AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable`). Installed only under the `testShards`
 * flag with N > 1: at N = 1 the adapter has no router, and every statement is today's.
 *
 * The router wraps the inner adapter that Better Auth's `createAdapterFactory` builds on, so the factory's own fallback
 * joins pass through it too (B2). An operation reaches one of: this shard's SQL; another shard's, through `remote`
 * (outside a transaction, D-c6); a queue of writes sent right after the local commit (inside one); or a refusal.
 *
 * Inside a transaction no cross-shard call is made (D-c4). What a transaction needs from another shard is recorded in
 * the run's state, never signalled only by an exception Better Auth could catch (#217 c3b, §4.2 "record the need,
 * roll back, re-run"): the transaction rolls back, the needs are satisfied outside it (a read, a directory lookup, a
 * reservation, a `refAdd`, or the one write written first, D-77), and Better Auth's callback runs again, at most K + 1
 * runs for K distinct needs. A refusal is recorded in the request and in the transaction, so a Better Auth `catch`
 * that swallows it can neither commit the transaction nor answer 2xx.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import { APIError } from "better-auth/api";
import { toSqlValue } from "../adapter.ts";
import { ORG_USER_REFS, type SqlLike } from "../ddl.ts";
import { isAlreadyAMember } from "../one-member.ts";
import { AUTH_NOT_ROUTABLE, bucketOfTag, listTooDeep, notRoutable, place, shardOf, type PlaceKey } from "../routing.ts";
import { LIST_DEPTH, sqliteOrder } from "./admin.ts";
import { boundTo, keyOf, ownerOf, type KeySpec } from "./directory.ts";
import type { RouteTrace } from "./flag.ts";

export { LIST_DEPTH };
import { COPY_FIELDS, refusalOf } from "./refs.ts";
import type { Mirrored } from "./mirror.ts";
import { AUTH_BUSY, authBusy, requestFrame, within } from "./reservations.ts";
import { sendScope } from "./sends.ts";
import { domainMatches, emailDomain, exactKey, hostnames, suffixes, type SsoCandidate, type SsoIndex, type SsoIndexSeed } from "./sso-domains.ts";

/** §15 row 24: a deferred write failed after the local commit (the local part stays committed). */
export const AUTH_PARTIAL_COMMIT = "AuthPartialCommit";
/** §15 row 24, §4.2 "Calls are bounded": a remote call that did not answer within its 2 s deadline. */
export const AUTH_REMOTE_UNAVAILABLE = "AuthRemoteUnavailable";
/** The codes the Auth DO answers as a 500 whatever Better Auth made of them (`RouterOutcome`). */
export const ROUTER_ERRORS: ReadonlySet<string> = new Set([AUTH_NOT_ROUTABLE, AUTH_PARTIAL_COMMIT, AUTH_REMOTE_UNAVAILABLE]);

const DEADLINE_MS = 2000;

/** Every operation of Better Auth's adapter (`@better-auth/core` `db/adapter/factory.mjs`; RB8). */
export type AdapterOp = "create" | "findOne" | "findMany" | "count" | "update" | "updateMany" | "delete" | "deleteMany" | "incrementOne" | "consumeOne";
const READS: ReadonlySet<AdapterOp> = new Set(["findOne", "findMany", "count"]);
/** Writes a transaction may defer until after its commit: their answer does not depend on the target's rows (create) or is not known (update: null). */
const DEFERRABLE: ReadonlySet<AdapterOp> = new Set(["create", "update", "delete"]);
/**
 * The updates a transaction defers (§4.2, review A-3 on #374): a deferred update answers `null`, so only an update whose
 * every caller inside a transaction drops its answer is listed, by model and the logical fields it may set. Audited:
 * accept-invitation's `setActiveOrganization` (`crud-invites.mjs`: `await adapter.setActiveOrganization(…)`, answer
 * unused). Not listed: its `setActiveTeam`, whose answer `setSessionCookie` reads, and every other update (#217 c3b
 * reads the row outside the transaction and re-runs).
 */
const DEFERRED_UPDATES: Readonly<Record<string, ReadonlySet<string>>> = { session: new Set(["activeOrganizationId", "updatedAt"]) };

/**
 * §4.2: a ninth distinct need in one transaction is a bug (`AUTH_BUSY`, logged): K ≤ 8 needs, so at most 9 runs.
 */
const MAX_NEEDS = 8;
const tooMany = new WeakSet<object>();
/** #235: whether `e` is the AUTH_BUSY of a transaction that needed more than `MAX_NEEDS` answers: trying again asks for as many. */
export const isTooManyNeeds = (e: unknown): boolean => typeof e === "object" && e !== null && tooMany.has(e);
/** The code of the signal a recorded need throws (§4.2): an `APIError`, so Better Auth's catches rethrow it, with 503. */
export const AUTH_RERUN = "AUTH_RERUN";
/**
 * Logged when a write-first write (D-77) stays committed on its shard while the transaction that needed it did not
 * commit: the mirror of `AuthPartialCommit` (that one: the local part committed, the remote write failed).
 */
export const AUTH_WRITE_FIRST_KEPT = "AuthWriteFirstKept";
/**
 * The one write a transaction may write first, outside it, on another shard (D-77): a create of `account` that sets
 * its directory key, Better Auth's link of a provider identity to an existing user homed elsewhere (SSO's and OAuth's
 * link step, `handleOAuthUserInfo`'s `linkAccount`). Its shard reserves the key as the committing shard (RB3-3) and
 * commits it in a transaction of its own; the re-run answers it from the request's write cache. Every other write that
 * sets a directory key on another shard inside a transaction is refused.
 */
const WRITE_FIRST: Readonly<Record<string, AdapterOp>> = { account: "create" };

/** One clause as the factory hands it to the inner adapter (`CleanedWhere`): `field` is the physical column. */
export interface Clause {
  field: string;
  value: unknown;
  operator?: string;
  connector?: "AND" | "OR";
  mode?: string;
}

/** An inner-adapter call: `model` the physical table, `modelKey` the schema key; the rest as the factory passes it. */
export interface OpArgs {
  model: string;
  modelKey?: string | undefined;
  where?: Clause[] | undefined;
  data?: Record<string, unknown> | undefined;
  [k: string]: unknown;
}

/** The message of `Auth.remote` (§4.2): the operation, as the target's inner adapter runs it. */
export interface RemoteOp {
  op: AdapterOp;
  args: OpArgs;
  /** Sent to a key's home after its directory shard named it: served only where its binding is. */
  home?: true;
  /**
   * #217 c4b (§7.2, D-77, D-84): the caller's session token, added by the executing shard's host (never by the router)
   * to a write it sends while it serves a request in `ember.refresh` mode `"worker"` and that session is not its own.
   * The target answers `reset` when the write committed a feed row of that session or its user. Never logged, stored
   * or echoed: the router never sees it (the host adds it inside its `remote`, the target strips it first thing), and
   * `keyOfOp`, the one place an op as a whole is serialized, drops it all the same.
   */
  reset?: string;
  /** The calling shard (#217 c5b1): a membership write served here flushes the pair to it (`serveOp`). */
  from?: number;
  /** A part of `/sso/providers`' scatter (D-97), or of `/admin/list-users`' (`"users"`, §9): classified as the calling shard did. */
  listing?: true | "users";
  /** #412: a `delete user where id` the home runs as Better Auth's whole `internalAdapter.deleteUser` (`RouterHost.deleteUser`). */
  deleteUser?: true;
}
export type RemoteError = { kind: "api"; status: string | number; body: unknown; headers?: Record<string, string> } | { kind: "ember"; code: string; message: string } | { kind: "error"; message: string };
/** `reset` (#217 c4b): the target's `Kc(token)` for the caller's colo grant, or `"1"` when its grant key is unreadable. */
export type RemoteAnswer = { ok: true; value: unknown; reset?: string } | { ok: true; home: number } | { ok: false; error: RemoteError };
/** Whether a remote operation only reads (it commits no feed row: no `reset` is asked of it). */
export const isRemoteRead = (op: AdapterOp): boolean => READS.has(op);

/** Where an operation goes (§4.1's classifier). */
export type Target =
  | { t: "local"; why: string; byApiKey?: true }
  | { t: "shard"; shard: number; field: string }
  | { t: "split"; field: string; at: number; parts: Map<number, unknown[]> }
  | { t: "directory"; kind: string; key: string }
  | { t: "scatter"; why: string }
  | { t: "refused"; kind: RefusalKind; why: string }
  | SsoTarget;

/**
 * #217 c5b4 (D-99): sso's reads by domain, answered from the SSO domain index (`sso-domains.ts`): the exact lookup
 * (`domain = raw`), the start's scan of every provider (`/sign-in/sso` only: its exact lookup's domain, up its
 * suffixes), and the verified-domain paging (a social callback's after-hook only: its user's email domain).
 */
export type SsoTarget = { t: "ssoDomain"; raw: string } | { t: "ssoWalk" } | { t: "ssoVerified" };
/** The request an sso read runs in, by Better Auth's endpoint path: the SP start, or a social callback. */
export type SsoFlow = "start" | "callback";

/**
 * Why the classifier refuses a clause (§4.1, all `AuthNotRoutable`): a filter no owner, tagged id or directory key
 * answers (`scan`, a scan of every shard: §9's merges are c6's); an `OR` of clauses (`or`); a case-insensitive match
 * (`insensitive`: no directory key is case-folded, so it is a scan too); a model with none of the owner fields
 * (`model`). `invitation where email` is no refusal since #217 c5b3: the listed scatter of §4.4 (`scatter`).
 */
export type RefusalKind = "scan" | "or" | "insensitive" | "model";

/**
 * §4.1's owner rule, by schema key: the fields whose tagged value names the row's shard, the placement field first,
 * then the row's own `id`, then any other tagged id of an org-scoped row (`invitation.teamId`) or the session token.
 * Models absent here have no placement field (`verification`, `rateLimit`, `jwks`: local) or are another plugin's.
 */
const ROUTE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  user: ["id"],
  session: ["userId", "id", "token"],
  account: ["userId", "id"],
  twoFactor: ["userId", "id"],
  passkey: ["userId", "id"],
  walletAddress: ["userId", "id"],
  organization: ["id"],
  member: ["organizationId", "id"],
  invitation: ["organizationId", "id", "teamId"],
  team: ["organizationId", "id"],
  organizationRole: ["organizationId", "id"],
  teamMember: ["teamId", "id"],
  apikey: ["referenceId", "id"],
  subscription: ["referenceId", "id"],
  // An org's provider by its org, a user's (no org) by its id: `userId` alone could name either, so it routes nothing.
  ssoProvider: ["organizationId", "id"],
};
/** Models partitioned, not replicated: each shard reads and scans its own part (§4.1, A-N5). */
export const LOCAL_MODELS: ReadonlySet<string> = new Set(["verification", "rateLimit", "jwks"]);
/**
 * Sweeps of expired rows, local (§4.1: each shard's scan cleans its own part): `deleteMany` of these models whose every
 * clause is on the field named (the api-key plugin's `deleteAllExpiredApiKeys`: `expiresAt lt now`, `expiresAt ne null`).
 */
const SWEEPS: Readonly<Record<string, string>> = { apikey: "expiresAt" };
/**
 * Lookups the Worker routes to the right shard (§8 `apiKey`): an API key by its hash runs on its suffix's shard
 * (`routeShard`, `queryShard`, `apiShard`). A hash names no shard, so the router answers it from this shard's rows only
 * when the running request was routed here by that key (`RouterOutcome.apiKeyShard`), and refuses it otherwise.
 */
const ROUTED_LOOKUPS: Readonly<Record<string, string>> = { apikey: "key" };
/** Another plugin's model: the owner rule's fields in order (§2.3), then its id. */
const OTHER_FIELDS = ["organizationId", "referenceId", "userId", "id"];
/** The member-user copy's columns Better Auth's member → user joins project (§6.3, #403, D-98 Q2): `adapter.mjs:263,284`. */
const PROJECTED = ["id", "name", "email", "image"] as const;
/** The read that opened a `joining` scope (`adapter.ts` `joinedReads`): its model and the models it joins, as given. */
export interface JoinOf {
  model: string;
  joins: readonly string[];
}
/** The membership mirror's clauses (§6.4): `<model> where userId` with no placement field. */
export const MIRROR: ReadonlySet<string> = new Set(["member", "teamMember"]);

/** The field names the classifier compares: logical (schema) names, from the factory's helpers. */
export interface FieldNames {
  /** The logical name of a physical column of `modelKey` (the factory's `getDefaultFieldName`). */
  logical(modelKey: string, field: string): string;
  /** The physical column of a logical field (the factory's `getFieldName`). */
  physical(modelKey: string, field: string): string;
  /** Whether `modelKey` has the logical field `field` (`id` always). */
  has(modelKey: string, field: string): boolean;
  /** The physical table of a schema key (the factory's `getModelName`); absent in tests that build names by hand. */
  table?(modelKey: string): string;
}

/** Whether `x` names schema key `key`, by key or table (a key the schema lacks, the organization's without it, names none). */
function isModel(names: FieldNames | undefined, x: string, key: string): boolean {
  try {
    return x === key || names?.table?.(key) === x;
  } catch {
    return false;
  }
}
const isAnd = (c: Clause) => c.connector !== "OR";
const isEq = (c: Clause) => (c.operator ?? "eq") === "eq" && c.mode !== "insensitive";
/** A value that names a shard: a tagged id or token by its tag; any other string or a number (a legacy id) is shard 0's. */
const nonEmpty = (v: unknown): v is string | number => (typeof v === "string" && v !== "") || typeof v === "number";
/** A column's logical field, or the column itself when the model has no such field (another plugin's model). */
function logicalOf(names: FieldNames, model: string, column: string): string {
  try {
    return names.logical(model, column);
  } catch {
    return column;
  }
}

/** A logical field's column, or the name itself when the model has no such field (another plugin's model). */
const physicalOf = (names: FieldNames, modelKey: string, f: string) => {
  try {
    return names.physical(modelKey, f);
  } catch {
    return f;
  }
};

/**
 * §4.1's classifier for one operation at N shards. Pure: the directory's own state is read by the router
 * (`resolveDirectory`). `keys` are the directory keys of the tables (§5.1, physical columns).
 */
export function classify(n: number, op: AdapterOp, args: OpArgs, names: FieldNames, keys: readonly KeySpec[], listing: boolean | "users" = false, sso?: SsoFlow): Target {
  const modelKey = args.modelKey ?? args.model;
  if (LOCAL_MODELS.has(modelKey)) return { t: "local", why: `${modelKey} is partitioned, local to each shard` };
  // §4.4, §9 (#217 c6b): `/admin/list-users`' page and count, after the admin plugin's own check: every shard's users.
  if (listing === "users" && modelKey === "user" && (op === "findMany" || op === "count")) return { t: "scatter", why: "/admin/list-users: every shard's users, merged (§9)" };
  const fields = ROUTE_FIELDS[modelKey] ?? OTHER_FIELDS;
  if (op === "create") {
    // A create goes where its owner is (§2.3): the placement put its id in that bucket. Without an owner, here.
    const data = args.data ?? {};
    for (const f of fields) {
      const v = data[physicalOf(names, modelKey, f)];
      if (nonEmpty(v)) return { t: "shard", shard: shardOf(v, n), field: f };
    }
    return { t: "local", why: `a ${modelKey} without an owner field stays where it is created` };
  }
  const all = args.where ?? [];
  const sweep = SWEEPS[modelKey];
  if (op === "deleteMany" && sweep && all.length > 0 && all.every((c) => isAnd(c) && logicalOf(names, modelKey, c.field) === sweep)) {
    return { t: "local", why: `the expired ${modelKey} sweep cleans each shard's own part` };
  }
  if (all.length === 1) {
    const c = all[0]!;
    if (isAnd(c) && isEq(c) && nonEmpty(c.value)) {
      const f = logicalOf(names, modelKey, c.field);
      if (fields.includes(f)) return { t: "shard", shard: shardOf(c.value, n), field: f };
      if (ROUTED_LOOKUPS[modelKey] === f) return { t: "local", why: `${modelKey} by its ${f}: the request was routed to its shard`, byApiKey: true };
    }
  }
  const where = all.filter(isAnd);
  const byField = new Map<string, Clause>();
  for (const c of where) {
    const f = logicalOf(names, modelKey, c.field);
    if (!byField.has(f)) byField.set(f, c);
  }
  for (const f of fields) {
    const c = byField.get(f);
    if (c && isEq(c) && nonEmpty(c.value)) return { t: "shard", shard: shardOf(c.value, n), field: f };
  }
  const lookup = ROUTED_LOOKUPS[modelKey];
  const looked = lookup ? byField.get(lookup) : undefined;
  if (looked && isEq(looked) && nonEmpty(looked.value)) return { t: "local", why: `${modelKey} by its ${lookup}: the request was routed to its shard`, byApiKey: true };
  // The placement field (or the row's id) `IN (…)`: each shard's part to that shard (§4.1).
  for (const f of fields) {
    const c = byField.get(f);
    if (!c || c.operator !== "in" || c.mode === "insensitive" || !Array.isArray(c.value) || !c.value.every(nonEmpty)) continue;
    const parts = new Map<number, unknown[]>();
    for (const v of c.value as Array<string | number>) {
      const s = shardOf(v, n);
      parts.set(s, [...(parts.get(s) ?? []), v]);
    }
    return { t: "split", field: f, at: all.indexOf(c), parts };
  }
  // A directory key (§5.1): every column of one of the table's keys, equal to a value.
  const eqs = new Map(where.filter(isEq).map((c) => [c.field, c.value]));
  for (const spec of keys) {
    if (spec.table !== args.model || !spec.columns.every((col) => eqs.has(col))) continue;
    const key = keyOf(spec, Object.fromEntries(spec.columns.map((col) => [col, eqs.get(col)])));
    if (key !== null) return { t: "directory", kind: spec.kind, key };
  }
  // A unique key derived from org-scoped rows, local on O (§4.1): `teamMember.membershipKey`. A hash names no shard, so
  // on X ≠ O it reads X's rows and answers null; every caller (`findTeamMemberByKeyOrPair`) then looks the pair
  // (teamId, userId) up, which routes to O: remote outside a transaction, refused (c3b) inside one (review A-6 on #374,
  // pinned by its X ≠ O test).
  const mk = byField.get("membershipKey");
  if (modelKey === "teamMember" && mk && isEq(mk)) return { t: "local", why: "teamMember.membershipKey is derived from O's rows" };
  if (MIRROR.has(modelKey)) {
    const u = byField.get("userId");
    if (u && isEq(u) && nonEmpty(u.value)) return { t: "shard", shard: shardOf(u.value, n), field: "mirror:userId" };
  }
  // §4.4's listed scatter (#217 c5b3): `listUserInvitations`' read by the email, each shard's own rows, merged.
  const email = byField.get("email");
  // Or by a list of addresses: a command's address in the two spellings a row may have (`command-members.ts`, #585).
  const byAddress = email && (isEq(email) || (email.operator === "in" && email.mode !== "insensitive"));
  if (modelKey === "invitation" && byAddress && op === "findMany" && where.length === all.length) return { t: "scatter", why: "invitation where email: every shard's own rows (§4.4)" };
  // sso's `providersLimit` (/sso/register): a user's providers live on each organization's shard and on the user's home.
  const by = byField.get("userId");
  if (modelKey === "ssoProvider" && by && isEq(by) && op === "count" && all.length === 1) return { t: "scatter", why: "count ssoProvider where userId: every shard's own rows, summed" };
  // `/sso/providers`' read of every provider (D-97: `listing`, an authenticated page): every shard's, merged. The same
  // read in the anonymous start and the verified-domain paging go to the SSO domain index below (#402).
  if (modelKey === "ssoProvider" && op === "findMany" && all.length === 0 && listing === true && !args.sortBy) return { t: "scatter", why: "/sso/providers: every shard's providers, merged (D-97)" };
  // #217 c5b4 (D-99): sso's reads by domain, from the SSO domain index; the two scans only in the request that makes them.
  // Only the shapes sso 1.7.28 sends: no `select`, no `join`, the exact lookup a `findOne` with no `sortBy` (#407 m-6).
  if (modelKey === "ssoProvider" && (op === "findOne" || op === "findMany") && !args.select && !args.join) {
    const d = byField.get("domain");
    if (d && op === "findOne" && all.length === 1 && isEq(d) && typeof d.value === "string" && !args.sortBy) return { t: "ssoDomain", raw: d.value };
    if (sso === "start" && op === "findMany" && all.length === 0 && !args.sortBy) return { t: "ssoWalk" };
    const v = byField.get("domainVerified");
    const sortBy = args.sortBy as { field?: string; direction?: string } | undefined;
    if (sso === "callback" && op === "findMany" && all.length === 1 && v && isEq(v) && (v.value === true || v.value === 1) && sortBy?.field === "providerId" && sortBy.direction !== "desc") return { t: "ssoVerified" };
  }
  const shown = `${op} ${modelKey} (${all.map((c) => `${c.connector === "OR" ? "or " : ""}${c.field} ${c.operator ?? "eq"}${c.mode === "insensitive" ? " insensitive" : ""}`).join(", ") || "no where"})`;
  const refused = (kind: RefusalKind, why: string): Target => ({ t: "refused", kind, why: `${shown}: ${why}` });
  if (!Object.hasOwn(ROUTE_FIELDS, modelKey) && !fields.some((f) => f !== "id" && names.has(modelKey, f))) return refused("model", `${modelKey} has none of the owner fields: only its own id routes it (§4.1)`);
  if (all.some((c) => c.mode === "insensitive")) return refused("insensitive", "a case-insensitive match is answered by no owner or directory key: a scan of every shard (§4.1)");
  if (all.some((c) => c.connector === "OR")) return refused("or", "an OR of clauses names no single owner (§4.1)");
  return refused("scan", "names no owner, tagged id or directory key: a scan of every shard (§4.1)");
}

/** The answer of an operation that matches no row. */
export function emptyAnswer(op: AdapterOp): unknown {
  if (op === "findMany") return [];
  if (op === "count" || op === "updateMany" || op === "deleteMany") return 0;
  return op === "delete" ? undefined : null;
}

/** The inner adapter's methods (`adapter.ts`), as the router calls them. */
export type InnerAdapter = Record<AdapterOp, (args: OpArgs) => Promise<unknown>>;

/** What the Auth DO (or a test harness) gives the router. */
export interface RouterHost {
  n: number;
  self: number;
  placeKey(): Promise<PlaceKey>;
  sql: SqlLike;
  /** The directory's keys (§5.1), once the options resolve. */
  keys(): readonly KeySpec[];
  /** Shard `shard`'s `remote` (through `authStub`, counted per operation, §12). */
  remote(shard: number, op: RemoteOp): Promise<RemoteAnswer>;
  /**
   * Whether the running request reserved this key (the directory's `reserved`): its lookup is then answered from this
   * shard, the one that will commit it (§4.2's pre-reservation decided its uniqueness for the request).
   */
  reserved?(kind: string, key: string): boolean;
  /**
   * Runs `fn` (one write outside any transaction) with these keys reserved by this shard, the one that commits the row
   * (§4.2, RB3-3): the directory's `withKeys` (in the request's reservation scope, or one of its own, which flushes
   * the membership mirror's pair to `flushTo` only: a write served for that shard).
   */
  reserve<R>(wanted: Array<{ kind: string; key: string; owner: string | null }>, fn: () => Promise<R>, flushTo?: number): Promise<R>;
  /**
   * Runs `fn` in the request's reservation scope, or in one of its own (the directory's `scoped`): a transaction's
   * grants outlive the need that reserved them, up to its committing run. Absent: `fn` as is.
   */
  scoped?<R>(fn: () => Promise<R>): Promise<R>;
  /**
   * §6.2 (RC2): registers this shard with the user's home before a transaction stores a row referencing the user
   * (`refAdd`, `refs.ts`'s `register`), outside any transaction. Absent: no shard registers, and a recorded `refAdd`
   * need is refused. `command`: for an Auth command (#235).
   */
  refAdd?(userId: string, command?: boolean): Promise<void>;
  /**
   * The organization tier's references on this shard (§6.2–§6.3, #217 c5a1, `refs.ts`). Absent: a create is not checked
   * for a registration, and no read is served from a member-user copy.
   */
  refs?: {
    /** Whether a row naming `userId` may commit here without registering (a copy, or a registration under 60 s old). */
    registered(userId: string): boolean;
    /** The registration of a user homed on this shard: no RPC, in the caller's transaction. */
    registerHere(userId: string): void;
    /** The member-user copy's rows of `ids`, by id (§6.3). */
    copied(ids: readonly string[]): Map<string, Record<string, unknown>>;
    /** The shards that may hold rows naming a user homed here (its live entries, registered before any commit). */
    referencing?(userId: string): number[];
  };
  /**
   * The membership mirror on this shard (§6.4, #217 c5b1, `mirror.ts`): `member` and `teamMember where userId` are
   * answered from it on the user's home, and routed there from any other shard. Absent: the home's own rows answer.
   */
  mirror?: { rows(kind: "m" | "t", userId: string): Mirrored[]; shown(v: unknown): unknown };
  /** `convexTest`'s (`../test-shards.ts`), whose one database has no directory: the shard that holds a key, and its owner. */
  holder?(kind: string, key: string): { home: number; owner: string } | undefined;
  /** `convexTest`'s too: the shards are in this process, and a test's fake clock says nothing of how long they take. */
  untimed?: true;
  /** Tests only (the `testShards` flag's `deadline`): a promise that ends a wait for a create-organization's lock, a scatter's call or a provider's read for the SSO domain index. */
  deadline?(of: "lock" | "scatter" | "sso"): Promise<unknown> | undefined;
  /** #217 c5b4 (D-99): this shard's SSO domain index (`sso-domains.ts`); absent or null: sso's reads by domain are refused. */
  sso?(): SsoIndex | null;
  /** Test observer (the `testShards` flag's `observeRoutes`, §6.9's walk): where each operation went. */
  onRoute?(t: RouteTrace): void;
  /**
   * Whether the write-first need may run (D-77). False when the app's own `account` create hook could change the row
   * after Better Auth checked the identity it links (`databaseHooks.account.create.before`): the row written first
   * would then not be the one the successful flow commits, so that write stays refused. A function is asked at the
   * site: the hooks plugins return from `init` are known only once Better Auth's context resolves (`accountHooksOf`).
   */
  writeFirst?: boolean | (() => boolean);
  /**
   * Hook locality (§4.2): a remote write to a `user` row runs Ember's profile-sync hook here, on the user's home, with
   * the user as Better Auth's own hooks get it (`read`, through the factory); the caller's own hook skips the user
   * (`homeUsersOnly`). Absent: no profile sync.
   */
  profileSync?: {
    read(id: string): Promise<Record<string, unknown> | null>;
    written(event: "create" | "update" | "delete", user: Record<string, unknown>): void | Promise<void>;
  };
  /** #412: Better Auth's own `internalAdapter.deleteUser` here, unwrapped (`ownDeleteUser`), run by a served `deleteUser`. */
  deleteUser?(userId: string): Promise<unknown>;
  /** Test seam: the classifier (default `classify`). */
  classify?: typeof classify;
  /**
   * Test seam, a seeded bug of the re-run (#217 c3b, §18): `unpinned` draws every id afresh on each run; `any-write`
   * answers a write-first site from its kept answer without comparing the write; `eager-sends` runs a send callback at
   * once, in the run that called it; `no-ref-check` skips the registration check before a create of a row naming a user
   * (§6.2: the commit triggers are left alone to refuse it); `unscoped-write` runs a write outside a transaction that
   * sets no key with no reservation scope, as before #217 c5a2's review A m1 (what its triggers queue is not armed).
   * #403's (`joinedUser`): `join-home` reads a member's joined user on its home again; `copy-partial` answers a copy row
   * missing a projected column; `copy-unverified` answers the caller from the copy without a session read on its home;
   * `verify-any-shard` takes a session row read on any shard as that proof; `copy-any-join` answers every join's user
   * (the session's too) from the copy. #407's `busy-unrecorded`: an AUTH_BUSY is not recorded as it is built. #404's
   * `member-null-user`: a member joined to no user is answered as is. #412's `delete-user-unscoped`: a served `deleteUser`
   * runs outside any reservation scope; `delete-user-any-home`: it goes to the shard two past the home, served there
   * without the home check; `delete-user-loop`: the same, served with the wrapped delete. Absent in every deployment.
   */
  seeded?: "unpinned" | "any-write" | "eager-sends" | "no-ref-check" | "unscoped-write" | "join-home" | "copy-partial" | "copy-unverified" | "verify-any-shard" | "copy-any-join" | "busy-unrecorded" | "member-null-user" | "delete-user-unscoped" | "delete-user-any-home" | "delete-user-loop" | SsoSeed;
  /** Test observer: called once per transaction as it ends, with its runs and whether it committed (review A2 on #376). */
  onTransaction?(t: { flow: string | undefined; runs: number; committed: boolean }): void;
}

/**
 * Test seams, seeded bugs of the SSO domain index's reads (#217 c5b4, D-99): `sso-scatter` answers the start's scan by
 * a scatter again; `sso-id-order` takes the candidates by id, not N = 1's order; `sso-skip-suffix` leaves the search's
 * second suffix out; `sso-partial` takes a home that did not answer as holding nothing (the next candidate);
 * `sso-pick-stale` keeps the assignment's secret-free pick when its whole read finds it gone; `sso-no-recheck` takes
 * the start's candidate without checking its live domain. With the index's own (`SsoIndexSeed`).
 */
export type SsoSeed = "sso-scatter" | "sso-id-order" | "sso-skip-suffix" | "sso-partial" | "sso-pick-stale" | "sso-no-recheck" | SsoIndexSeed;

/** What went wrong in a request, whatever Better Auth made of it: the Auth DO answers it as a 500 (AUTH_BUSY: a 503). */
export interface RouterOutcome {
  failure: Error | null;
  /** The shard the request's API keys name (`apiKeyShardOf`): an API key's lookup by its hash is answered only there. */
  apiKeyShard?: number | undefined;
}

/** A router error: its `name` is the code (§15 row 24), its message starts with it. */
export function routerError(code: string, message: string): Error {
  const e = new Error(message.startsWith(`${code}: `) ? message : `${code}: ${message}`);
  e.name = code;
  return e;
}

/** A need one run of a transaction recorded (§4.2): satisfied outside the transaction before the next run. */
type Need =
  | { kind: "read"; id: string; shard: number; op: RemoteOp }
  | { kind: "lookup"; id: string; target: { kind: string; key: string }; op: RemoteOp }
  | { kind: "reserve"; id: string; dkind: string; key: string; owner: string }
  | { kind: "refAdd"; id: string; userId: string }
  | { kind: "probe"; id: string }
  | { kind: "write"; id: string; site: string; shard: number; op: RemoteOp };

/** An answer kept for the rest of the transaction: a value, or the error the operation threw. */
type Kept = { ok: true; value: unknown } | { ok: false; error: unknown };

/**
 * One transaction of a request, across its runs: what its runs may read again. The reads a need satisfied outside it
 * (served only inside its runs, and dropped when it ends: a later transaction reads afresh) and its write-first
 * writes (D-77), by site. Writes the request sends elsewhere happen after it ends (deferred) or before it opens, so
 * nothing it keeps is stale for its own runs; a write-first write leaves the reads made before it as they were, which
 * is what the same run on one shard would read (the reads before a write see the state before it).
 */
interface Span {
  index: number;
  reads: Map<string, Kept>;
  /**
   * Directory resolutions (`resolveDirectory`) its runs made, `kind\0key` → the first run's, `"none"` included: a
   * key the transaction's own write-first need reserved meanwhile is still answered as the first run saw it, so the
   * re-run takes the same path to its write-first site (review A3 on #376).
   */
  dirs: Map<string, Resolution>;
  writes: Map<string, { shard: number; op: RemoteOp; answer: Kept; used: boolean }>;
  /** Every need satisfied so far (the K of K + 1). */
  seen: Set<string>;
}

/** One run of a transaction: dropped whole when the run rolls back (§4.2). */
interface Tx {
  span: Span;
  deferred: Array<{ shard: number; op: RemoteOp }>;
  /** #407: the first AUTH_BUSY built in this run: dropped with it by a re-run, the transaction's failure otherwise. */
  busy?: APIError;
  /** The app's send callbacks this run called (RC17): run once it commits, dropped when it rolls back. */
  sends: Array<() => Promise<unknown>>;
  needs: Need[];
  failure: Error | null;
  /** Ids drawn per model in this run: the n-th of a model is the pinned one (RB3-11). */
  ordinals: Map<string, number>;
  /** Write-first sites this run reached, in order. */
  writes: number;
  /**
   * Read-your-writes within the run (review A4 on #376): `model\0id` → the columns this run's deferred updates set on
   * that row, applied to every later answer of the run that holds it (kept reads, lookups, a later update's answer).
   */
  overlay: Map<string, Record<string, unknown>>;
}

/** Where a directory key's row is, as this shard knows it (§4.1). */
type Resolution = "here" | "none" | { home: number } | { dir: number };

/** A request's state (the scope of `inRequest`): its outcome, and what lives across its transactions' runs. */
interface RequestState extends RouterOutcome {
  /** #235: it applies one Auth command, which never relies on a write to another shard (auth-commands.md §4.4). */
  command: boolean;
  /** An import (#611): the rows it was given, or a failure. */
  exact: boolean;
  /** What the request is (`GET /path`), for the logs. */
  flow: string | undefined;
  /** Transactions the request opened: a transaction's index pins its ids. */
  txs: number;
  /** Pinned ids, `index\0model\0ordinal` → id (§4.2, RB3-11). Allocated lazily on first pin. */
  pins: Map<string, string> | null;
  /** Directory keys whose lookups missed outside any transaction: reserved before the next transaction opens (§4.2). */
  misses: Map<string, { kind: string; key: string }> | null;
  /** Users the request registered with their homes (`refAdd`, §6.2). */
  refs: Set<string> | null;
  /** #403 (D-98): the users one of whose session rows the request read on their home, so they existed then. */
  verified: Set<string> | null;
  /** D-96: the users whose create-organization lock it holds, each with its release (when the request ends). */
  held: Map<string, () => void> | null;
  /** #217 c5b3: the `activeOrganizationId` the request's session update set (null: cleared), for the `auth_org` cookie. */
  active?: string | null;
  /** #217 c5b3: remote reads `remember` made, each answered once more until the request's first write. */
  memo?: Map<string, unknown>;
  /** #217 c5b4: the domain of the start's exact lookup (its scan walks it). */
  ssoStart?: string;
  /** #217 c5b4: a social callback's last `user` read by id (sso's canonical user, read just before its assignment). */
  ssoUser?: Record<string, unknown>;
  /** #217 c5b4: the verified providers of a domain, read once for every page of sso's paging. */
  ssoVerified?: { domain: string; rows: Record<string, unknown>[] };
}

const RERUN = Symbol.for("ember.auth.rerun");
/**
 * The signal a recorded need throws (§4.2): an `APIError`, so Better Auth's catches rethrow it (`isAPIError(e)`), with
 * 503 (sign-up turns a 403 into its generic duplicate answer). The wrapper never depends on it arriving: the need is
 * already recorded, and the transaction rolls back whatever the callback made of it.
 */
function rerunSignal(what: string): APIError {
  const e = new APIError("SERVICE_UNAVAILABLE", { code: AUTH_RERUN, message: `the transaction needs a ${what} from another Auth shard: it rolls back and runs again (§4.2)` }, { "Retry-After": "1" });
  Object.defineProperty(e, RERUN, { value: true });
  return e;
}
/** Whether `e` is the re-run's signal. */
export const isRerunSignal = (e: unknown): boolean => typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[RERUN] === true;

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
/**
 * A read's identity in a transaction's cache: its arguments with times folded (a `now` moves between runs), and never
 * a caller's token (`RemoteOp.reset`, #217 c4b, Mira 4862857205).
 */
export function keyOfOp(op: RemoteOp): string {
  return JSON.stringify(op, function (this: Record<string, unknown>, k, v) {
    if (k === "reset" && this === (op as unknown)) return undefined;
    const raw = this[k];
    return raw instanceof Date || (typeof v === "string" && ISO.test(v)) ? "<time>" : v;
  });
}
/** A read that found nothing. */
const isMiss = (op: AdapterOp, v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.length === 0) || (op === "count" && v === 0);
/** The columns a write-first comparison skips: the times Better Auth stamps on every run. */
const STAMPS: ReadonlySet<string> = new Set(["createdAt", "updatedAt"]);

/** The key a mirror read's rows carry their organization or team row under, to the request's join memo (§6.4). */
const JOINED = "__emberJoined";
/** A remote `member where userId` answered from the shard's own rows, not from a mirror (`counted`). */
const OWN = "__emberOwn";
/**
 * Whether the running endpoint is create-organization with a numeric `organizationLimit`: its `member where userId`
 * decides, so it reads every shard's own rows, as N = 1 does (`counted`; the function form ignores the count). Better
 * Auth's endpoint context, so an HTTP request, an `api()` call and a hook's nested call alike.
 */
const limited = () => {
  const e = tryGetCurrentAuthEndpointContext() as { path?: string; context?: { orgOptions?: { organizationLimit?: unknown } } } | undefined;
  return /^\/organization\/create\/?$/.test(e?.path ?? "") && typeof e?.context?.orgOptions?.organizationLimit === "number";
};

/** The running Better Auth endpoint's path (an HTTP request, an `api()` call and a hook's nested call alike). */
const endpoint = () => (tryGetCurrentAuthEndpointContext() as { path?: string } | undefined)?.path ?? "";
/** The running endpoint's listed scatter: `/sso/providers`' (D-97), or `/admin/list-users`' (`"users"`, §9). */
const listing = (): boolean | "users" => {
  const p = endpoint();
  return p === "/admin/list-users" || p === "/admin/list-users/" ? "users" : p === "/sso/providers" || p === "/sso/providers/";
};
/** The user of the session the running endpoint created (a callback's `newSession`), whose canonical read sso's assignment makes. */
const newSessionUser = () => (tryGetCurrentAuthEndpointContext() as { context?: { newSession?: { user?: { id?: unknown } } | null } } | undefined)?.context?.newSession?.user?.id;
/** #217 c5b4: sso's SP start, or a social callback (`/callback/:id`, sso's after-hook matcher), else none. */
const ssoFlow = (): SsoFlow | undefined => {
  const p = endpoint();
  return p === "/sign-in/sso" || p === "/sign-in/sso/" ? "start" : p.startsWith("/callback/") ? "callback" : undefined;
};

/** A row matching an `IN` part's order, for the merge in input order (§4.1). */
const orderOf = (values: unknown[]) => {
  const at = new Map<string, number>();
  values.forEach((v, i) => at.has(String(v)) || at.set(String(v), i));
  return (row: Record<string, unknown>, col: string) => at.get(String(row[col])) ?? values.length;
};

export type Router = ReturnType<typeof createRouter>;

export function createRouter(h: RouterHost) {
  const { n, self, sql } = h;
  const classifyOp = h.classify ?? classify;
  const deadline = h.untimed ? new Promise<never>(() => {}) : DEADLINE_MS;
  const routerId = Symbol("auth-router");
  const getRequest = (): RequestState | undefined => {
    for (let f = requestFrame.getStore(); f; f = f.prev) if (f.owner === routerId) return f.state as RequestState;
    return undefined;
  };
  const tx = new AsyncLocalStorage<Tx>();
  /**
   * The organization and team rows a mirror read brought, by `model\0id`, for the factory's fallback join of the same
   * read (`joining`): its `findOne <parent> where id` is answered from them, once, instead of from O (§6.4). `of`: the
   * read that opened the scope (#403: a member's join to its user may be answered from the copy).
   */
  const joins = new AsyncLocalStorage<{ rows: Map<string, Record<string, unknown>>; of?: JoinOf | undefined }>();
  /** The rest of a copy read (`fromCopy`), routed as is. */
  const rest = new WeakSet<OpArgs>();
  /** #403: member → user joins the copy could not answer whole (no row, or a projected column missing), read on H. */
  let copyFallbacks = 0;
  /** Set while `remember` runs: its remote reads are kept in the request's `memo`. */
  const recording = new AsyncLocalStorage<true>();
  /** Set once a transaction runs inside the host's reservation scope (`scoped`). */
  const scopedOnce = new AsyncLocalStorage<true>();
  /** #412: set while an op is served here (`serve`): a `deleteUser` is never forwarded from it. */
  const serving = new AsyncLocalStorage<true>();
  const anyHome = h.seeded === "delete-user-any-home" || h.seeded === "delete-user-loop";
  /** The base inner adapter (no transaction) and its field names: what `serve` runs a remote operation with. */
  let base: { inner: InnerAdapter; names: FieldNames } | null = null;
  const dirOf = async (kind: string, key: string) => (await place(await h.placeKey(), `${kind}:${key}`)) % n;
  const newState = (o: { apiKeyShard?: number | undefined; flow?: string | undefined; command?: boolean; exact?: boolean } = {}): RequestState => ({
    failure: null,
    command: o.command === true,
    exact: o.exact === true,
    apiKeyShard: o.apiKeyShard,
    flow: o.flow,
    txs: 0,
    pins: null,
    misses: null,
    refs: null,
    verified: null,
    held: null,
  });

  /** Records `e` in the request and the open transaction (a swallowed error still fails both), then answers it. */
  const fail = (e: Error): Error => {
    const r = getRequest();
    if (r && !r.failure) r.failure = e;
    const t = tx.getStore();
    if (t && !t.failure) t.failure = e;
    return e;
  };
  const refuse = (why: string) => fail(notRoutable(why));
  /** #407: an AUTH_BUSY as built (`requestFrame.onBusy`): the request's failure, or in a transaction its run's (a re-run drops it). */
  const busyBuilt = (e: APIError) => void (tx.getStore() ? (tx.getStore()!.busy ??= e) : fail(e));
  /** §4.2: no Auth RPC starts while a transaction of this shard is open (D-c4); one that does is a bug, refused. */
  const assertNoTx = (what: string) => {
    if (tx.getStore()) throw refuse(`${what} started inside a transaction on Auth shard ${self}: no cross-shard call runs inside one (D-c4, §4.2)`);
  };

  /** Records `nd` in the run (once) and answers the signal to throw: the wrapper rolls the run back (§4.2). */
  function need(t: Tx, nd: Need): APIError {
    if (!t.needs.some((x) => x.id === nd.id)) t.needs.push(nd);
    return rerunSignal(nd.kind);
  }
  /** Inside a transaction: the answer a need read outside it (with the run's own updates, A4), or the need. */
  function kept(t: Tx, nd: Need): unknown {
    const k = t.span.reads.get(nd.id);
    if (!k) throw need(t, nd);
    if (!k.ok) throw k.error;
    const v = structuredClone(k.value);
    return "op" in nd ? overlaid(t, nd.op.args.modelKey ?? nd.op.args.model, v) : v;
  }
  /** The id column of `modelKey`. */
  const idColumn = (modelKey: string) => (base ? physicalOf(base.names, modelKey, "id") : "id");
  /** `v` (a row, rows, or anything else) with the run's deferred updates of its rows applied (review A4 on #376). */
  function overlaid(t: Tx, modelKey: string, v: unknown): unknown {
    if (!t.overlay.size) return v;
    const id = idColumn(modelKey);
    const one = (row: unknown) => {
      if (!row || typeof row !== "object") return row;
      const set = t.overlay.get(`${modelKey}\0${String((row as Record<string, unknown>)[id])}`);
      return set ? { ...(row as Record<string, unknown>), ...set } : row;
    };
    return Array.isArray(v) ? v.map(one) : one(v);
  }
  /** Records a deferred update of the row `rowId` in the run's overlay (review A4 on #376). */
  function overlay(t: Tx, modelKey: string, rowId: unknown, update: Record<string, unknown>): void {
    if (rowId === undefined || rowId === null) return;
    const k = `${modelKey}\0${String(rowId)}`;
    const set = Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined));
    t.overlay.set(k, { ...t.overlay.get(k), ...set });
  }
  /** The row id an operation's `where` names by equality on `id` alone, if it does. */
  function whereId(modelKey: string, where: unknown): unknown {
    const w = (where as Clause[] | undefined) ?? [];
    const id = idColumn(modelKey);
    return w.length === 1 && isEq(w[0]!) && (w[0]!.field === id || w[0]!.field === "id") ? w[0]!.value : undefined;
  }

  const bound = (kind: string, key: string) => (h.holder ? h.holder(kind, key)?.home === self : sql.exec(`SELECT 1 FROM "_ember_auth_bindings" WHERE "kind" = ? AND "key" = ?`, kind, key).toArray().length > 0);
  const ownedHere = (kind: string, key: string, owner: string) => (h.holder ? bound(kind, key) && h.holder(kind, key)?.owner === owner : boundTo(sql, kind, key, owner));
  /**
   * A directory key's holder, as far as this shard knows without a call (§4.1): here when this shard holds its binding;
   * at D, the entry's home (none: no row holds it); elsewhere, ask D.
   */
  async function resolveDirectory(kind: string, key: string): Promise<Resolution> {
    if (bound(kind, key)) return "here";
    const d = await dirOf(kind, key);
    if (d !== self) return { dir: d };
    const e = h.holder ? h.holder(kind, key) : sql.exec(`SELECT "home" FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key).toArray()[0];
    if (!e) return "none";
    return Number(e.home) === self ? "here" : { home: Number(e.home) };
  }
  /** `resolveDirectory`, the transaction's first answer for the key kept for its later runs (review A3 on #376). */
  async function resolveIn(span: Span, kind: string, key: string): Promise<Resolution> {
    const k = `${kind}\0${key}`;
    const known = span.dirs.get(k);
    if (known !== undefined) return known;
    const r = await resolveDirectory(kind, key);
    span.dirs.set(k, r);
    return r;
  }

  /**
   * One call to shard `shard`, bounded by the deadline; its errors come back as Better Auth's or the router's. A call
   * that does not answer is `unavailable`'s (by default the request's `AuthRemoteUnavailable`).
   */
  async function call(shard: number, op: RemoteOp, unavailable = (why: string): Error => fail(routerError(AUTH_REMOTE_UNAVAILABLE, why))): Promise<RemoteAnswer & { ok: true }> {
    assertNoTx(`a remote ${op.op} of ${op.args.modelKey ?? op.args.model} to Auth shard ${shard}`);
    let a: RemoteAnswer;
    try {
      a = await within(h.remote(shard, { ...op, from: self }), deadline);
    } catch (e) {
      throw unavailable(`${op.op} ${op.args.modelKey ?? op.args.model} on Auth shard ${shard}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (a.ok) return a;
    const err = a.error;
    // A remote AUTH_BUSY is this request's too (#407): rebuilt here, so it is recorded here.
    if (err.kind === "api" && (err.body as { code?: unknown } | undefined)?.code === AUTH_BUSY) throw authBusy(String((err.body as { message?: unknown }).message));
    if (err.kind === "api") throw new APIError(err.status as ConstructorParameters<typeof APIError>[0], err.body as ConstructorParameters<typeof APIError>[1], err.headers);
    if (err.kind === "ember") throw ROUTER_ERRORS.has(err.code) ? fail(routerError(err.code, err.message)) : routerError(err.code, err.message);
    throw new Error(err.message);
  }
  async function value(shard: number, op: RemoteOp): Promise<unknown> {
    const a = await call(shard, op);
    if ("home" in a) throw refuse(`Auth shard ${shard} answered a directory redirect to a call that was not a directory lookup`);
    return a.value;
  }

  /**
   * A remote read outside a transaction; inside `remember`, kept in the request's memo, which answers the same read once
   * more (Better Auth's own session read after the active-org check's, #217 c5b3: no second call), until the request's
   * first write (`route` clears it), so nothing answered from it can be older than a write of the request.
   */
  async function memoized(shard: number, op: RemoteOp): Promise<unknown> {
    const memo = getRequest()?.memo;
    if (!memo) return value(shard, op);
    const k = `${shard}\0${keyOfOp(op)}`;
    if (recording.getStore()) {
      const v = await value(shard, op);
      memo.set(k, structuredClone(v));
      return v;
    }
    if (!memo.has(k)) return value(shard, op);
    const v = memo.get(k);
    memo.delete(k);
    return v;
  }

  /**
   * A write here: outside a transaction, the keys it sets are reserved first by this shard, the committing one (§4.2,
   * RB3-3); inside one, the binding step finds the request's reservation, or records it as a need (#217 c3b).
   * Every write outside a transaction runs in a reservation scope, the running request's or one of its own, even one
   * that sets no key: a scope's end arms the alarm for whatever its triggers queued (a `userRow`, a `userDeleted`), so
   * a write in any entry point (a session lookup's hook, a future RPC) is armed by construction (#217 c5a2, review A
   * m1). A transaction is scoped by `transaction`, a remote write by `serveOp`.
   */
  async function here(op: AdapterOp, args: OpArgs, local: InnerAdapter, inTx: boolean): Promise<unknown> {
    if (READS.has(op)) return local[op](args);
    if (op === "create") await ensureRef(args);
    if (inTx) return guarded(() => local[op](args));
    const wanted = op === "create" || op === "update" ? await keysFor(op, args, local) : [];
    if (!wanted.length && h.seeded === "unscoped-write") return guarded(() => local[op](args));
    return guarded(() => h.reserve(wanted, () => local[op](args)));
  }

  /**
   * §6.2 (#217 c5a1): before a create of a row naming a user (`ORG_USER_REFS`) commits here, this shard is registered
   * with the user's home: it already references the user (a copy), registered under 60 s ago, or registers now (inside
   * a transaction: as a need, or synchronously when the user is homed here). Whatever path writes the row.
   */
  async function ensureRef(args: OpArgs): Promise<void> {
    const modelKey = args.modelKey ?? args.model;
    const field = Object.hasOwn(ORG_USER_REFS, modelKey) ? ORG_USER_REFS[modelKey]! : undefined;
    if (!field || !h.refs || h.seeded === "no-ref-check") return;
    const u = args.data?.[base ? physicalOf(base.names, modelKey, field) : field];
    if (nonEmpty(u)) await registerUser(String(u));
  }

  /** `refAdd` (§6.2): registers this shard with `userId`'s home unless it is registered already. */
  async function registerUser(userId: string): Promise<void> {
    const r = getRequest();
    if (h.refs ? h.refs.registered(userId) : r?.refs?.has(userId)) return;
    const t = tx.getStore();
    if (t && h.refs && shardOf(userId, n) === self) return h.refs.registerHere(userId);
    if (t) throw need(t, { kind: "refAdd", id: `refAdd\0${userId}`, userId });
    if (!h.refAdd) throw refuse(`a row referencing user ${userId} needs its home's refAdd (§6.2), which this shard does not make`);
    await h.refAdd(userId);
    if (r) (r.refs ??= new Set()).add(userId);
  }

  /** A write's commit-trigger refusal (`refs.ts` `refusalOf`) as its answer, failing the transaction it ran in. */
  async function guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const r = refusalOf(e);
      if (!r) throw e;
      if (r.name === AUTH_NOT_ROUTABLE) throw fail(r);
      const t = tx.getStore();
      if (t && !t.failure) t.failure = r;
      throw r;
    }
  }

  /**
   * §6.3: `user where id IN (…)` (`listMembers`, `getFullOrganization`, and the member → user joins, which read their
   * users that way) answered from the member-user copy for the users homed elsewhere that it holds; the other ids as
   * before (this shard's own users from its table, the rest by tag). Undefined: not such a read, or no copy row.
   */
  async function fromCopy(args: OpArgs, local: InnerAdapter, names: FieldNames, inTx: boolean): Promise<unknown[] | undefined> {
    const where = args.where ?? [];
    const c = where[0];
    if (!h.refs || where.length !== 1 || !c || c.operator !== "in" || c.connector === "OR" || c.mode === "insensitive" || !Array.isArray(c.value)) return undefined;
    if (logicalOf(names, "user", c.field) !== "id" || args.sortBy !== undefined || args.join !== undefined || rest.has(args)) return undefined;
    // The copy holds §6.3's fields only: a read naming another field goes to the user's home.
    if (Array.isArray(args.select) && (args.select as string[]).some((f) => !(COPY_FIELDS as readonly string[]).includes(f))) return undefined;
    const values = c.value as unknown[];
    // #403 (D-98): a member's join to its users (the native-joins path) under the join's rules (`joinedUser`).
    const joined = memberJoin(names);
    if (joined && h.seeded === "join-home") return undefined;
    const elsewhere = values.filter((v) => nonEmpty(v) && shardOf(v, n) !== self).map(String);
    const asked = joined ? elsewhere.filter(copyable) : elsewhere;
    const hits = asked.length ? h.refs.copied(asked) : new Map<string, Record<string, unknown>>();
    if (joined) for (const u of elsewhere) if (!whole(hits.get(u), names)) hits.delete(u);
    if (!hits.size) return undefined;
    const left = values.filter((v) => !hits.has(String(v)));
    const leftArgs: OpArgs = { ...args, where: [{ ...c, value: left }], limit: left.length, offset: 0, select: undefined };
    rest.add(leftArgs);
    const others = left.length ? ((await route("findMany", leftArgs, local, names, inTx)) as Record<string, unknown>[]) : [];
    const id = physicalOf(names, "user", "id");
    const at = orderOf(values);
    const offset = typeof args.offset === "number" ? args.offset : 0;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const rows = [...hits.values(), ...others].sort((a, b) => at(a, id) - at(b, id)).slice(offset, limit === undefined ? undefined : offset + limit);
    const select = Array.isArray(args.select) && args.select.length ? (args.select as string[]).map((f) => physicalOf(names, "user", f)) : null;
    return select ? rows.map((r) => Object.fromEntries(select.map((col) => [col, r[col]]))) : rows;
  }

  /**
   * #403 (D-98): whether the running read is a member's join to its user, which the copy may answer: the scope of a
   * `member` read joined to `user` (by schema key or table), never another's (the session's needs every column).
   */
  function memberJoin(names: FieldNames): boolean {
    const of = joins.getStore()?.of;
    if (!of) return false;
    const is = (x: string, key: string) => isModel(names, x, key);
    return h.seeded === "copy-any-join" || (is(of.model, "member") && of.joins.some((j) => is(j, "user")));
  }
  /**
   * D-98: the copy answers user `u` of a member's join unless `u` is the caller Better Auth resolved and no session row of
   * `u` was read on its home in this request (`verify`): a cookie-cached session proves nothing, and a deleted user's
   * member rows outlive it on O until `userDeleted` arrives (§6.2).
   */
  function copyable(u: string): boolean {
    const e = tryGetCurrentAuthEndpointContext() as { context?: { session?: { user?: { id?: unknown } } | null } } | undefined;
    return h.seeded === "copy-unverified" || e?.context?.session?.user?.id !== u || getRequest()?.verified?.has(u) === true;
  }
  /**
   * A copy row with every column the join projects (#403: never a partial row). Else the user's home reads it, counted:
   * no row, a partial one, or none asked (`copyable`), so the counter is the member → user joins that went to the home.
   */
  function whole(row: Record<string, unknown> | undefined, names: FieldNames): row is Record<string, unknown> {
    const ok = !!row && (h.seeded === "copy-partial" || PROJECTED.every((f) => Object.hasOwn(row, physicalOf(names, "user", f))));
    if (!ok) copyFallbacks++;
    return ok;
  }
  /**
   * #403 (§6.3, D-98): a member's join to its user, the factory's fallback `findOne user where id = U`, answered from
   * this shard's member-user copy when U is homed elsewhere. Undefined: not such a read, or U's home answers it.
   */
  function joinedUser(args: OpArgs, names: FieldNames): Record<string, unknown> | undefined {
    const c = args.where?.[0];
    if (h.seeded === "join-home" || !h.refs || args.where?.length !== 1 || !c || !isEq(c) || c.connector === "OR" || args.select !== undefined || args.join !== undefined) return undefined;
    if (logicalOf(names, "user", c.field) !== "id" || !nonEmpty(c.value) || shardOf(c.value, n) === self || !memberJoin(names)) return undefined;
    // The inner adapter's rows are keyed by physical column, as the copy's are: the factory maps them to the fields.
    const u = String(c.value);
    const row = copyable(u) ? h.refs.copied([u]).get(u) : undefined;
    return whole(row, names) ? row : undefined;
  }
  let sessionUserCol: { names: FieldNames; col: string } | null = null;
  /** D-98: the users whose session rows a read answered on their home, so they existed then (a miss proves nothing). */
  function verify(v: unknown, shard: number, names: FieldNames): unknown {
    const r = getRequest();
    if (!r || v == null) return v;
    if (sessionUserCol?.names !== names) sessionUserCol = { names, col: physicalOf(names, "session", "userId") };
    const col = sessionUserCol.col;
    const note = (row: unknown) => {
      const u = row && typeof row === "object" ? (row as Record<string, unknown>)[col] : undefined;
      if (nonEmpty(u) && (shardOf(u, n) === shard || h.seeded === "verify-any-shard")) (r.verified ??= new Set()).add(String(u));
    };
    if (Array.isArray(v)) {
      for (const row of v) note(row);
    } else {
      note(v);
    }
    return v;
  }

  /** `op` on shard `shard`: here, remote (outside a transaction), or inside one: kept, a need, deferred or refused. */
  async function on(shard: number, op: RemoteOp, local: InnerAdapter, inTx: boolean): Promise<unknown> {
    if (shard === self) return here(op.op, op.args, local, inTx);
    if (!inTx) return READS.has(op.op) ? memoized(shard, op) : value(shard, op);
    const t = tx.getStore();
    const model = op.args.modelKey ?? op.args.model;
    const what = `${op.op} ${model} on Auth shard ${shard} inside a transaction`;
    if (!t) throw refuse(`${what}: no transaction scope`);
    // A read: what a need read outside the transaction, else the need (c3a's refusal, lifted by the re-run).
    if (READS.has(op.op)) return kept(t, { kind: "read", id: `${shard}\0${keyOfOp(op)}`, shard, op });
    // Neither deferred nor written first: nothing makes either durable with the command's effect and its result.
    if (getRequest()?.command) throw refuse(`${what}: an Auth command writes its own shard only (auth-commands.md §4.4)`);
    const update = (op.args.update as Record<string, unknown> | undefined) ?? {};
    // The row an update leaves, read outside the transaction as a need (once per transaction, then kept).
    let row: Record<string, unknown> | null | undefined;
    const readRow = () => {
      const read: RemoteOp = { op: "findOne", args: { model: op.args.model, modelKey: op.args.modelKey, where: op.args.where } };
      return (row ??= kept(t, { kind: "read", id: `${shard}\0${keyOfOp(read)}`, shard, op: read }) as Record<string, unknown> | null);
    };
    // An update that names a key's columns sets that key only if it changes it (Better Auth's `updateAccount` passes
    // the row's own `providerId` and `accountId` back): its row tells, as `keysFor` reads it outside a transaction.
    const keyColumns = new Set(h.keys().filter((k) => k.table === op.args.model).flatMap((k) => [...k.columns, ...(k.owner ? [k.owner] : [])]));
    const setsKey =
      op.op === "create"
        ? keysOf(op.args.model, op.args.data ?? {}).length > 0
        : op.op === "update" && Object.keys(update).some((c) => keyColumns.has(c)) && ((r) => !!r && keysOf(op.args.model, { ...r, ...update }, r).length > 0)(readRow());
    if (setsKey) {
      // A key the write sets would be reserved by the target after this shard committed (review A-7 on #374): only the
      // account link is written first, outside the transaction (D-77); anything else stays refused.
      if (WRITE_FIRST[model] === op.op && (typeof h.writeFirst === "function" ? h.writeFirst() : h.writeFirst !== false)) return writeFirst(t, shard, op);
      const why = WRITE_FIRST[model] === op.op ? "an account create hook (the app's or a plugin's) could change the row after Better Auth checked it" : "only an account link is written first";
      throw refuse(`${what} sets a directory key, and ${why} (D-77)`);
    }
    if (!DEFERRABLE.has(op.op)) throw refuse(`${what}: an operation whose answer is the target's (${op.op}) is never deferred (§4.2)`);
    let answer: unknown = op.op === "create" ? { ...op.args.data } : emptyAnswer(op.op);
    if (op.op === "update") {
      const allowed = DEFERRED_UPDATES[model];
      const names = base?.names;
      const set = Object.keys(update).map((c) => (names ? logicalOf(names, model, c) : c));
      if (!allowed || !set.every((f) => allowed.has(f))) {
        // Its caller may read the answer (accept-invitation's `setActiveTeam`, review A-3 on #374): the row is read
        // outside the transaction as a need, and the deferred update answers it as the update leaves it.
        const r = readRow();
        answer = r ? { ...r, ...Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined)) } : null;
      }
      // Later answers of this run see this update (review A4 on #376): the row's id from its read, else its `where`.
      overlay(t, model, row?.[idColumn(model)] ?? whereId(model, op.args.where), update);
    }
    // §4.2 "Deferred writes": sent right after the local commit, before the answer.
    t.deferred.push({ shard, op });
    return answer;
  }

  /**
   * D-77, the write-first need: the account link on the user's home, written outside the transaction (its home reserves
   * the key as the committing shard and commits it in its own transaction); a re-run gets its answer here, at the same
   * site, and sends nothing. A re-run whose write there differs (model, pinned id or data) is refused, and never
   * answered with the kept answer of another write.
   */
  function writeFirst(t: Tx, shard: number, op: RemoteOp): unknown {
    const site = `${t.span.index}\0${t.writes++}`;
    const w = t.span.writes.get(site);
    if (!w) throw need(t, { kind: "write", id: `write\0${site}`, site, shard, op });
    if (h.seeded !== "any-write" && (w.shard !== shard || !sameWrite(w.op, op))) {
      throw refuse(`the re-run wrote a different ${op.args.modelKey ?? op.args.model} on Auth shard ${shard} at its write-first site (its model, pinned id or data changed): the kept answer belongs to another write (D-77)`);
    }
    // An error answer committed nothing on its shard (Better Auth's or the target's refusal): there is nothing to log.
    if (!w.answer.ok) throw w.answer.error;
    w.used = true;
    return structuredClone(w.answer.value);
  }
  /** The same write: its operation, model and data, every column but the times stamped on each run. */
  function sameWrite(a: RemoteOp, b: RemoteOp): boolean {
    if (a.op !== b.op || a.args.model !== b.args.model) return false;
    const model = b.args.modelKey ?? b.args.model;
    const cols = (d: unknown) =>
      JSON.stringify(
        Object.entries((d as Record<string, unknown> | undefined) ?? {})
          .filter(([c, v]) => v !== undefined && !STAMPS.has(base ? logicalOf(base.names, model, c) : c))
          .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)),
      );
    return cols(a.args.data) === cols(b.args.data);
  }

  /** A directory lookup held elsewhere, outside any transaction: at the key's home, or through D. */
  async function lookup(r: { home: number } | { dir: number }, kind: string, key: string, op: AdapterOp, args: OpArgs, local: InnerAdapter, note: boolean): Promise<unknown> {
    if ("home" in r) return value(r.home, { op, args, home: true });
    const a = await call(r.dir, { op, args });
    if (!("home" in a)) {
      // No home holds the key: a miss, which the request reserves before its next transaction opens (§4.2). A miss read
      // for a need is not one: its row may be committed by another shard (the decision on the c3b questions, D-77).
      const rs = getRequest();
      if (note && rs && isMiss(op, a.value)) (rs.misses ??= new Map()).set(`${kind}\0${key}`, { kind, key });
      return a.value;
    }
    // D named this shard (its entry pending for this shard's own reservation): its rows answer, no call to itself.
    return a.home === self ? here(op, args, local, false) : value(a.home, { op, args, home: true });
  }

  /**
   * #235 (auth-commands.md §4.2): a command, or its hook, never gives a row of this shard an owner on another one: the
   * row would stay here, where nothing that looks for it by its new owner finds it.
   */
  function checkPlacement(op: AdapterOp, model: string, args: OpArgs, names: FieldNames): void {
    if (LOCAL_MODELS.has(model)) return;
    const field = Object.hasOwn(ROUTE_FIELDS, model) ? ROUTE_FIELDS[model]![0]! : OTHER_FIELDS.find((f) => names.has(model, f));
    const owner = field === undefined ? undefined : (args.update as Record<string, unknown> | undefined)?.[physicalOf(names, model, field)];
    if (nonEmpty(owner) && shardOf(owner, n) !== self) throw refuse(`${op} ${model} sets its ${field} to one of Auth shard ${shardOf(owner, n)}: a row never moves to another shard (auth-commands.md §4.2)`);
  }

  /** The routed operation (§4.1): what the router puts in place of the inner adapter's `op`. */
  async function route(op: AdapterOp, args: OpArgs, local: InnerAdapter, names: FieldNames, inTx: boolean): Promise<unknown> {
    const isRead = READS.has(op);
    // After a partial commit the request writes nothing more (§4.2, review A-2 on #374): Better Auth's compensating
    // `catch` (accept-invitation's revert to pending) would undo state the commit kept. Reads still run.
    if (!isRead && getRequest()?.failure?.name === AUTH_PARTIAL_COMMIT) {
      throw refuse(`${op} ${args.modelKey ?? args.model} after a partial commit: the request writes nothing more (§4.2)`);
    }
    const model = args.modelKey ?? args.model;
    const trace = (to: RouteTrace["to"]) => h.onRoute?.({ op, model, to });
    if ((op === "update" || op === "updateMany") && getRequest()?.command) checkPlacement(op, model, args, names);
    if (!isRead) {
      const r = getRequest();
      r?.memo?.clear();
      // #217 c5b3: a session update setting the active organization (set-active, create, accept, delete) names it for
      // the answer's `auth_org` cookie; Better Auth's organization endpoints update only the caller's session.
      const col = model === "session" ? physicalOf(names, "session", "activeOrganizationId") : null;
      const set = args.update as Record<string, unknown> | undefined;
      if (r && op === "update" && col && set && col in set && set[col] !== undefined) r.active = set[col] === null ? null : String(set[col]);
    }
    if (op === "findMany" && model === "user") {
      const copied = await fromCopy(args, local, names, inTx);
      if (copied !== undefined) return trace("copy"), copied;
    }
    const joined = op === "findOne" && model === "user" ? joinedUser(args, names) : undefined;
    if (joined) return trace("copy"), joined;
    const memo = op === "findOne" ? joins.getStore()?.rows : undefined;
    if (memo) {
      const c = args.where?.[0];
      const r = args.where?.length === 1 && c && isEq(c) && !args.select && logicalOf(names, model, c.field) === "id" ? memo.get(`${model}\0${String(c.value)}`) : undefined;
      // Every lookup of the read's join (two invitations of one organization: §4.4's scatter), from the same answer.
      if (r) return trace("joined"), structuredClone(r);
    }
    const needListing = (model === "user" && (op === "findMany" || op === "count")) || (model === "ssoProvider" && op === "findMany");
    const needSso = model === "ssoProvider" && (op === "findOne" || op === "findMany");
    const target = classifyOp(n, op, args, names, h.keys(), needListing ? listing() : false, needSso ? ssoFlow() : undefined);
    const indexed = target.t === "ssoDomain" || target.t === "ssoWalk" || target.t === "ssoVerified";
    if (h.onRoute) trace(target.t === "shard" ? [target.shard] : target.t === "split" ? [...target.parts.keys()] : target.t === "local" ? [self] : indexed ? (h.seeded === "sso-scatter" && target.t === "ssoWalk" ? "scatter" : "index") : target.t);
    switch (target.t) {
      case "local":
        if (target.byApiKey && getRequest()?.apiKeyShard !== self) {
          throw refuse(`${op} ${args.modelKey ?? args.model} by its key on Auth shard ${self}: the request was not routed here by that API key's suffix (§8), and a hash names no shard`);
        }
        return isRead ? local[op](args) : here(op, args, local, inTx);
      case "refused":
        throw refuse(target.why);
      case "shard":
        if (target.field === "mirror:userId") {
          // §6.4: on the user's home from its mirror; elsewhere a read there (outside a transaction, or as a need).
          if (h.mirror && isRead && h.refs?.referencing && limited()) return counted(op, args, target.shard, local, inTx);
          if (h.mirror && isRead) return unjoin(args, names, target.shard === self ? mirrored(op, args, names) : await on(target.shard, { op, args }, local, inTx));
          if (target.shard !== self) throw refuse(`${op} ${args.modelKey} where userId: ${h.mirror ? "the membership mirror answers reads only" : "no membership mirror here: only the user's home answers it"} (§6.4)`);
        }
        if (target.shard === self) {
          if (isRead) return model === "session" ? verify(await local[op](args), self, names) : local[op](args);
          return here(op, args, local, inTx);
        }
        return model === "session" && isRead ? verify(await on(target.shard, { op, args }, local, inTx), target.shard, names) : on(target.shard, { op, args }, local, inTx);
      case "split":
        return split(op, args, target, local, names, inTx);
      case "scatter":
        return scatter(op, args, local, names, inTx);
      case "ssoDomain":
      case "ssoWalk":
      case "ssoVerified":
        if (inTx) throw refuse(`${op} ssoProvider by its domain inside a transaction on Auth shard ${self}: the SSO domain index is read outside one (D-99)`);
        if (h.seeded === "sso-scatter" && target.t === "ssoWalk") return scatter(op, args, local, names, inTx);
        return bySsoDomain(target, op, args, local, names);
      case "directory": {
        // A key the request reserved (sign-up's email, an organization's slug, a key a need reserved): a grant means no
        // other home holds it, a refusal is enforced by the write's binding step (c2's duplicate answers), so this
        // shard's rows answer (sign-up looks the email up inside its transaction).
        if (h.reserved?.(target.kind, target.key)) return here(op, args, local, inTx);
        const open = inTx ? tx.getStore() : undefined;
        const r = open ? await resolveIn(open.span, target.kind, target.key) : await resolveDirectory(target.kind, target.key);
        if (r === "here") return here(op, args, local, inTx);
        if (r === "none") return emptyAnswer(op);
        if (!inTx) return lookup(r, target.kind, target.key, op, args, local, true);
        const t = tx.getStore();
        if (!t) throw refuse(`the ${target.kind} lookup inside a transaction: no transaction scope`);
        // Held elsewhere: read outside the transaction as a need (c3a-3's refusal, lifted).
        return kept(t, { kind: "lookup", id: `dir\0${target.kind}\0${target.key}\0${keyOfOp({ op, args })}`, target: { kind: target.kind, key: target.key }, op: { op, args } });
      }
    }
  }

  /**
   * §6.4 (#217 c5b1): `member` or `teamMember where userId` on the user's home, from its mirror, ordered by
   * `(createdAt, id)` (D-92); the other clauses (AND, `eq`/`ne`/`in`/`not_in`), `sortBy`, `offset`, `limit` and `select`
   * applied here. (Better Auth's reads naming `organizationId` or `teamId` too route to O first, `classify`.) Each row
   * carries its organization or team row under `JOINED`, for the join of the same read (`unjoin`). The clauses' fields
   * arrive as columns, as the rows hold them (the factory's `transformWhereClause`); `sortBy` and `select` as fields.
   */
  function mirrored(op: AdapterOp, args: OpArgs, names: FieldNames): unknown {
    const modelKey = args.modelKey ?? args.model;
    const where = args.where ?? [];
    const u = where.find((c) => logicalOf(names, modelKey, c.field) === "userId" && isEq(c))!;
    const rest = where.filter((c) => c !== u);
    const bad = rest.find((c) => c.connector === "OR" || c.mode === "insensitive" || !["eq", "ne", "in", "not_in"].includes(c.operator ?? "eq"));
    if (bad) throw refuse(`${op} ${modelKey} where userId and ${bad.field} ${bad.operator ?? "eq"}: the membership mirror answers AND of eq, ne, in, not_in (§6.4)`);
    const v = (x: unknown) => (typeof x === "boolean" ? Number(x) : x instanceof Date ? x.toISOString() : (x ?? null));
    // SQL's three-valued logic, as the adapter compiles each clause: `eq`/`ne` null are IS (NOT) NULL; otherwise a NULL
    // column or a null in the list never makes a clause true, and an empty list is false for IN, true for NOT IN.
    const holds = (c: Clause, x: unknown) => {
      const op = c.operator ?? "eq";
      const list = Array.isArray(c.value) ? (c.value as unknown[]) : [c.value];
      if ((op === "eq" || op === "ne") && v(c.value) === null) return (v(x) === null) === (op === "eq");
      if (!list.length) return op === "not_in";
      const hit = v(x) !== null && list.some((y) => v(y) === v(x));
      return op === "eq" || op === "in" ? hit : v(x) !== null && !hit && !list.some((y) => v(y) === null);
    };
    let rows = h.mirror!.rows(modelKey === "member" ? "m" : "t", String(u.value));
    // A column the mirror does not hold (a hidden field) is not answered as null.
    const absent = rest.find((c) => rows.some(({ row }) => !(c.field in row)));
    if (absent) throw refuse(`${op} ${modelKey} where userId and ${absent.field}: not a column the membership mirror holds (§6.4)`);
    rows = rows.filter(({ row }) => rest.every((c) => holds(c, row[c.field])));
    if (op === "count") return rows.length;
    const sortBy = args.sortBy as { field: string; direction?: string } | undefined;
    if (sortBy?.field) {
      const col = physicalOf(names, modelKey, sortBy.field);
      const sign = sortBy.direction === "desc" ? -1 : 1;
      rows = [...rows].sort((a, b) => sign * sqliteOrder(a.row[col], b.row[col]));
    }
    const offset = typeof args.offset === "number" ? args.offset : 0;
    const limit = op === "findOne" ? 1 : typeof args.limit === "number" ? args.limit : undefined;
    const select = Array.isArray(args.select) && args.select.length ? (args.select as string[]).map((f) => physicalOf(names, modelKey, f)) : null;
    const out = rows.slice(offset, limit === undefined ? undefined : offset + limit).map(({ row, joined }) => ({ ...(select ? Object.fromEntries(select.map((col) => [col, row[col]])) : row), [JOINED]: joined }));
    return op === "findOne" ? (out[0] ?? null) : out;
  }
  /**
   * `member where userId` (`limited`) from the rows themselves, on the user's home `home` only (D-96: anywhere else, or
   * inside a transaction, refused): this shard's and each shard its live references name (every shard holding a row
   * naming the user registered there first, §6.2), merged by `(createdAt, id)`, under the user's lock (`lock`). A shard
   * that does not answer fails the request closed, AUTH_BUSY, never counted as none.
   */
  async function counted(op: AdapterOp, args: OpArgs, home: number, local: InnerAdapter, inTx: boolean): Promise<unknown> {
    const u = String(args.where!.find((c) => c.field === physicalOf(base!.names, args.modelKey ?? args.model, "userId"))?.value);
    if (home !== self || inTx) throw refuse(`create-organization's count of user ${u} on Auth shard ${self}${inTx ? " inside a transaction" : `, not the user's home ${home}`}: organizationLimit is counted on the home, under the user's lock (D-96)`);
    await lock(u);
    const remote = (k: number) =>
      (assertNoTx(`create-organization's count of user ${u} on Auth shard ${k}`), within(h.remote(k, { op, args: { ...args, [OWN]: true }, from: self }), DEADLINE_MS))
        .then((a) => (a.ok && "value" in a ? a.value : Promise.reject(new Error(a.ok ? "a redirect" : JSON.stringify(a.error)))))
        .catch((e: unknown) => Promise.reject(authBusy(`create-organization's count of user ${u} needs Auth shard ${k}: ${e instanceof Error ? e.message : String(e)}`)));
    const parts = await Promise.all([local[op](args), ...h.refs!.referencing!(u).filter((k) => k !== self).map(remote)]);
    if (op === "count") return parts.reduce((a: number, b) => a + Number(b), 0);
    const rows = parts.flatMap((p) => (Array.isArray(p) ? p : p ? [p] : [])) as Array<Record<string, unknown>>;
    const [c, id] = [physicalOf(base!.names, args.modelKey ?? args.model, "createdAt"), physicalOf(base!.names, args.modelKey ?? args.model, "id")];
    rows.sort((a, b) => sqliteOrder(a[c], b[c]) || sqliteOrder(a[id], b[id]));
    return op === "findOne" ? (rows[0] ?? null) : rows;
  }
  /**
   * D-96: create-organization's count and insert, one request of user `u`'s at a time on its home, in memory (an
   * evicted or restarted object holds none); held until the request ends, by any outcome. A waiter gives up after 2 s
   * (a test's `deadline`) with AUTH_BUSY.
   */
  const locks = new Map<string, Promise<void>>();
  async function lock(u: string): Promise<void> {
    const r = getRequest();
    if (!r) throw refuse(`create-organization's count of user ${u} outside a request`);
    if (r.held?.has(u)) return;
    // `prev` never rejects (every turn is a `mine`, which only resolves); the catch keeps that local.
    const prev = locks.get(u)?.catch(() => undefined);
    let free!: () => void;
    const mine = new Promise<void>((res) => (free = res));
    const done = prev ? prev.then(() => mine) : mine;
    locks.set(u, done);
    // Gone once every request queued so far is done: a waiter that gave up frees its turn, never the holder's.
    void done.then(() => locks.get(u) === done && locks.delete(u));
    (r.held ??= new Map()).set(u, free);
    // A waiter that gives up frees its own turn at once (its request's end would too).
    const busy = () => (free(), Promise.reject(authBusy(`another create-organization of user ${u} holds its count (D-96)`)));
    if (prev) await within(prev, h.deadline?.("lock") ?? DEADLINE_MS).catch(busy);
  }
  /** A mirror read's answer without its parent rows, which go to the request's join memo when one is open (`joining`). */
  function unjoin(args: OpArgs, names: FieldNames, v: unknown, parent = (args.modelKey ?? args.model) === "member" ? "organization" : "team"): unknown {
    const memo = joins.getStore()?.rows;
    const strip = (r: unknown) => {
      if (typeof r !== "object" || r === null || !(JOINED in r)) return r;
      const { [JOINED]: joined, ...row } = r as Record<string, unknown>;
      const j = joined as Record<string, unknown> | null;
      if (memo && j) memo.set(`${parent}\0${String(j[physicalOf(names, parent, "id")])}`, j);
      return row;
    };
    return Array.isArray(v) ? v.map(strip) : strip(v);
  }

  /**
   * #217 c5b4 (D-99): sso's reads by domain, from the SSO domain index, outside any transaction. The index names
   * candidates in N = 1's order (`(at, home, seq)`); each is read at its home by id with the read's own condition and
   * re-checked there, so a provider changed or deleted since the index named it is skipped, and one it does not name yet
   * is not found (the read as if it came first). A home that does not answer within its deadline answers AUTH_BUSY:
   * never the next candidate, never a partial list. Only the provider the start picks, or the one sso's assignment
   * picks, is read with its secrets.
   */
  async function bySsoDomain(target: SsoTarget, op: AdapterOp, args: OpArgs, local: InnerAdapter, names: FieldNames): Promise<unknown> {
    const index = h.sso?.();
    if (!index) throw refuse(`${op} ssoProvider by its domain on Auth shard ${self}: no SSO domain index here (D-99)`);
    const r = getRequest();
    const hn = await hostnames();
    const col = (f: string) => physicalOf(names, "ssoProvider", f);
    const id = (pid: string, more: Clause[] = []): Clause[] => [{ field: col("id"), value: pid, operator: "eq", connector: "AND" }, ...more];
    const one = (c: SsoCandidate, more?: Clause[], select?: readonly string[]) => read(c.home, { op: "findOne", args: { model: args.model, modelKey: args.modelKey, where: id(c.pid, more), ...(select ? { select: [...select] } : {}) } }, local) as Promise<Record<string, unknown> | null>;
    const stored = (d: string): Clause[] => [{ field: col("domain"), value: d, operator: "eq", connector: "AND" }];
    const ordered = (cs: SsoCandidate[]) => (h.seeded === "sso-id-order" ? [...cs].sort((a, b) => sqliteOrder(a.pid, b.pid)) : cs);
    const walk = (domain: string) => ordered(index.candidates(suffixes(domain).filter((_, i) => h.seeded !== "sso-skip-suffix" || i !== 1), true));
    const page = (rows: unknown[]) => {
      const offset = typeof args.offset === "number" ? args.offset : 0;
      return rows.slice(offset, typeof args.limit === "number" ? offset + args.limit : undefined);
    };
    if (target.t === "ssoDomain") {
      // sso's `findOne where domain`: the oldest provider whose stored domain is exactly this one (SQL `=`).
      if (r && ssoFlow() === "start") r.ssoStart = target.raw;
      for (const c of ordered(index.candidates([exactKey(hn, target.raw)], false))) {
        const row = c.raw === target.raw ? await one(c, args.where) : null;
        if (row) return row;
      }
      return null;
    }
    if (target.t === "ssoWalk") {
      // The start's scan, then `.find(domainMatches)`: the first live provider of the domain's suffixes, alone.
      const domain = r?.ssoStart;
      if (domain === undefined) throw refuse(`findMany ssoProvider with no where in /sign-in/sso before its lookup by domain: the SSO domain index answers the scan for that domain only (D-99)`);
      for (const c of walk(domain)) {
        // Its indexed domain still stored, it matches: the pick, read whole. Else its live row, secret-free (#407 m-2).
        const row = await one(c, stored(c.raw));
        if (row) return [row];
        const live = (await one(c, [], index.secretless))?.[col("domain")];
        if (typeof live !== "string" || (h.seeded !== "sso-no-recheck" && !domainMatches(hn, domain, live))) continue;
        const full = await one(c, stored(live));
        if (!full) throw authBusy(`the provider this start picks changed while it was read: retry`);
        return [full];
      }
      return [];
    }
    // sso's `findVerifiedDomainProviders`: its canonical user's email domain, every page from one read of them.
    const email = r?.ssoUser?.[physicalOf(names, "user", "email")];
    const domain = typeof email === "string" ? emailDomain(hn, email) : null;
    if (!r || domain === null) throw refuse(`findMany ssoProvider where domainVerified in a callback with no user of a domain read first: the SSO domain index answers sso's assignment for its user's domain only (D-99)`);
    if (r.ssoVerified?.domain !== domain) r.ssoVerified = { domain, rows: await verified(index.secretless, walk(domain), args, local, names, (row) => domainMatches(hn, domain, String(row[col("domain")]))) };
    return page(r.ssoVerified.rows);
  }
  /**
   * The verified providers among `cands`, by `providerId`: one read per home (`id IN`, the read's own `domainVerified`
   * clause). One candidate is read whole under the domain the index names; several, or one whose row no longer stores
   * it, are read without their secrets (`secretless`), then the one sso's assignment picks (one organization among
   * those with one, the first `providerId`) is read whole under its domain read, and a pick gone or changed meanwhile
   * answers AUTH_BUSY (#407 re-check B m-3). sso reads nothing else of the others.
   */
  async function verified(secretless: readonly string[], cands: SsoCandidate[], args: OpArgs, local: InnerAdapter, names: FieldNames, matches: (row: Record<string, unknown>) => boolean): Promise<Record<string, unknown>[]> {
    const col = (f: string) => physicalOf(names, "ssoProvider", f);
    const homes = new Map<number, string[]>();
    for (const c of cands) homes.set(c.home, [...(homes.get(c.home) ?? []), c.pid]);
    const stored = (d: unknown): Clause[] => [{ field: col("domain"), value: String(d), operator: "eq", connector: "AND" }];
    const reads = (home: number, pids: string[], select?: readonly string[], more: Clause[] = []) =>
      read(home, { op: "findMany", args: { model: args.model, modelKey: args.modelKey, where: [{ field: col("id"), value: pids, operator: "in", connector: "AND" }, ...(args.where ?? []), ...more], ...(select ? { select: [...select] } : {}) } }, local) as Promise<Record<string, unknown>[]>;
    const lone = cands.length === 1 ? cands[0]! : undefined;
    const hit = lone ? (await reads(lone.home, [lone.pid], undefined, stored(lone.raw))).filter(matches) : [];
    if (hit.length) return hit;
    const parts = await Promise.allSettled([...homes].map(([home, pids]) => reads(home, pids, secretless)));
    const lost = parts.find((p): p is PromiseRejectedResult => p.status === "rejected");
    if (lost) throw lost.reason;
    let rows = parts.flatMap((p) => (p as PromiseFulfilledResult<Record<string, unknown>[]>).value).filter(matches);
    const pid = col("providerId");
    rows.sort((a, b) => sqliteOrder(a[pid], b[pid]));
    const org = col("organizationId");
    const owned = rows.filter((x) => Boolean(x[org]));
    if (new Set(owned.map((x) => x[org])).size === 1) {
      const pick = [...owned].sort((a, b) => String(a[pid]).localeCompare(String(b[pid])))[0]!;
      const c = cands.find((x) => x.pid === String(pick[col("id")]))!;
      const full = (await read(c.home, { op: "findOne", args: { model: args.model, modelKey: args.modelKey, where: [{ field: col("id"), value: c.pid, operator: "eq", connector: "AND" }, ...(args.where ?? []), ...stored(pick[col("domain")])] } }, local)) as Record<string, unknown> | null;
      if (!full && h.seeded !== "sso-pick-stale") throw authBusy(`the provider sso's assignment picks for this domain changed while it was read: retry`);
      rows = rows.map((x) => (x === pick ? (full ?? x) : x));
    }
    return rows;
  }
  /** One read at a provider's home for the SSO domain index: here, or one call within its deadline; a failure is AUTH_BUSY. */
  async function read(home: number, op: RemoteOp, local: InnerAdapter): Promise<unknown> {
    if (home === self) return local[op.op](op.args);
    try {
      const a = await within(h.remote(home, { ...op, from: self }), h.deadline?.("sso") ?? DEADLINE_MS);
      if (a.ok && "value" in a) return a.value;
      throw new Error(a.ok ? "a redirect" : JSON.stringify(a.error));
    } catch (e) {
      // The seeded bug: a home that did not answer taken as holding nothing.
      if (h.seeded === "sso-partial") return op.op === "findMany" ? [] : null;
      throw authBusy(`a provider the SSO domain index names needs Auth shard ${home}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * §4.4's listed scatter (#217 c5b3): `invitation where email` on every shard at once, outside any transaction, each
   * shard's own rows with their organization (on the same shard: an invitation lives on its organization's) for the
   * read's join (`unjoin`), so the list costs N calls and no more. Merged by the read's `sortBy` or `createdAt`, then id
   * (D-92), and cut to its page; one shard that
   * fails or does not answer within its deadline fails the whole list (AUTH_BUSY), never a partial one. A count (sso's
   * providers by user) is each shard's, summed, under the same rule. `/sso/providers`' read (D-97) is each shard's
   * rows in its own insertion order (its SQL's, as at N = 1), shard after shard, cut to the read's page: a provider
   * has no `createdAt`, so the order across shards is the shards'.
   */
  async function scatter(op: AdapterOp, args: OpArgs, local: InnerAdapter, names: FieldNames, inTx: boolean): Promise<unknown> {
    const what = `${op} ${args.modelKey ?? args.model}`;
    if (inTx) throw refuse(`${what} inside a transaction on Auth shard ${self}: a scatter runs outside one (§4.4)`);
    assertNoTx(`the scatter of ${what}`);
    const invitations = (args.modelKey ?? args.model) === "invitation";
    // A page of the merge: each shard's first `offset + limit` rows; `/admin/list-users` within §9's 10,000 rows held, N × (offset + limit).
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const users = (args.modelKey ?? args.model) === "user" && op === "findMany";
    if (users && !((limit === undefined || Number.isInteger(limit)) && Number.isInteger(args.offset ?? 0))) {
      // N = 1's SQLite refuses a LIMIT or OFFSET that is no integer, and Better Auth answers its empty list: the same
      // here, unrecorded (a client's input, never an AUTH_BUSY), before any shard is asked.
      throw new Error(`${what}: limit and offset are integers (the page N = 1's SQLite refuses)`);
    }
    // A negative OFFSET reads as 0 in SQLite (N = 1); a negative LIMIT, or none (the factory always sends one), reads
    // every row: refused (400), as a page whose N × (offset + limit) rows the home would hold past §9's 10,000, after
    // the admin plugin's own check.
    const offset = Math.max(0, typeof args.offset === "number" ? args.offset : 0);
    if (users && (limit === undefined || limit < 1 || n * (offset + limit) > LIST_DEPTH)) throw fail(listTooDeep(`/admin/list-users holds offset + limit rows of each of the ${n} Auth shards: a limit of 1 or more, at most ${LIST_DEPTH} rows in all (the dashboard's list pages by cursor: GET /api/_ember/auth/users, §9)`));
    // Each shard cuts its rows in the merge's own total order, `sortBy` then id in its direction (the adapter's `tie`):
    // its first `offset + limit` are then the merge's, ties included, so no page skips or repeats a user.
    // Invitations with no `sortBy` too, by `createdAt` (D-92).
    const model = args.modelKey ?? args.model;
    const given = args.sortBy as { field?: string; direction?: string } | undefined;
    const by = op !== "findMany" || !(users || invitations) ? undefined : given?.field ? { ...given, field: given.field } : invitations ? { field: "createdAt" } : undefined;
    // What the merge reads of a row, asked for even when `select` leaves it out, then dropped.
    const select = Array.isArray(args.select) && args.select.length ? (args.select as string[]) : undefined;
    const added = select && by ? [...new Set([by.field, "id", ...(invitations ? ["organizationId"] : [])])].filter((f) => !select.includes(f)) : [];
    const each: OpArgs = { ...args, ...(by ? { sortBy: { ...by, tie: "id" } } : {}), ...(added.length ? { select: [...select!, ...added] } : {}), ...(limit !== undefined ? { limit: limit + offset } : {}), offset: undefined };
    const one = (k: number): Promise<unknown> =>
      k === self
        ? scatterPart(op, each, local, names)
        : within(h.remote(k, { op, args: each, from: self, ...(listing() ? { listing: listing() as true | "users" } : {}) }), h.deadline?.("scatter") ?? deadline).then((a) => (a.ok && "value" in a ? a.value : Promise.reject(new Error(a.ok ? "a redirect" : JSON.stringify(a.error)))));
    // The user list's own part first: a query the home's SQLite refuses (an unknown field) is refused as at N = 1 (Better
    // Auth's empty list), unrecorded and before any shard is asked: a client's input, never an AUTH_BUSY (review A m2).
    const own = users ? await scatterPart(op, each, local, names) : undefined;
    const parts = await Promise.allSettled(Array.from({ length: n }, (_, k) => (users && k === self ? Promise.resolve(own) : one(k))));
    const lost = parts.findIndex((p) => p.status === "rejected");
    if (lost !== -1) throw authBusy(`the scatter of ${what} needs every Auth shard, and shard ${lost} failed: ${String((parts[lost] as PromiseRejectedResult).reason)}`);
    if (op === "count") return parts.reduce((sum, p) => sum + Number((p as PromiseFulfilledResult<unknown>).value), 0);
    const rows = parts.flatMap((p) => (p as PromiseFulfilledResult<unknown>).value as Record<string, unknown>[]);
    if (by) {
      // Better Auth's order, its ties by id (SQLite's at N = 1 is the table's): the shards' rows merged.
      const [col, id, sign] = [physicalOf(names, model, by.field), physicalOf(names, model, "id"), by.direction === "desc" ? -1 : 1];
      rows.sort((a, b) => sign * (sqliteOrder(a[col], b[col]) || sqliteOrder(a[id], b[id])));
    }
    const page = rows.slice(offset, limit === undefined ? undefined : offset + limit);
    for (const f of added) for (const r of page) delete r[physicalOf(names, model, f)];
    return invitations ? unjoin(args, names, page, "organization") : page;
  }
  /** One shard's part of a scatter: a count, a model's rows, or the invitations with their organizations. */
  function scatterPart(op: AdapterOp, args: OpArgs, local: InnerAdapter, names: FieldNames): Promise<unknown> {
    if (op === "count") return local.count(args);
    return (args.modelKey ?? args.model) === "invitation" ? withOrgs(args, local, names) : local.findMany(args);
  }
  /** This shard's part of the scatter: its rows, each with its organization row under `JOINED` (null when none). */
  async function withOrgs(args: OpArgs, local: InnerAdapter, names: FieldNames): Promise<unknown[]> {
    const rows = (await local.findMany(args)) as Record<string, unknown>[];
    const [of, id] = [physicalOf(names, "invitation", "organizationId"), physicalOf(names, "organization", "id")];
    const model = names.table?.("organization") ?? "organization";
    return Promise.all(rows.map(async (r) => ({ ...r, [JOINED]: await local.findOne({ model, modelKey: "organization", where: [{ field: id, value: r[of], operator: "eq", connector: "AND" }] }) })));
  }

  /** §4.1: the placement field `IN (…)`, each shard's part to that shard, merged in input order. */
  async function split(op: AdapterOp, args: OpArgs, t: Extract<Target, { t: "split" }>, local: InnerAdapter, names: FieldNames, inTx: boolean): Promise<unknown> {
    const shards = [...t.parts.keys()];
    const modelKey = args.modelKey ?? args.model;
    const partArgs = (values: unknown[]): OpArgs => ({ ...args, where: (args.where ?? []).map((c, i) => (i === t.at ? { ...c, value: values } : c)) });
    if (shards.length === 1) return on(shards[0]!, { op, args }, local, inTx);
    if (shards.length === 0) return emptyAnswer(op);
    if (op === "findMany") {
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const sortBy = args.sortBy as { field: string; direction?: string } | undefined;
      // The field the merge orders by is read from every part even when `select` leaves it out, then dropped (review A-8).
      const by = sortBy?.field ?? t.field;
      const select = Array.isArray(args.select) && args.select.length ? (args.select as string[]) : undefined;
      const added = select !== undefined && !select.includes(by);
      const each = { ...args, ...(limit !== undefined ? { limit: limit + offset } : {}), offset: undefined, ...(added ? { select: [...select, by] } : {}) };
      const parts = await Promise.all(shards.map((s) => on(s, { op, args: { ...each, where: partArgs(t.parts.get(s)!).where } }, local, inTx)));
      let rows = parts.flat() as Record<string, unknown>[];
      const col = physicalOf(names, modelKey, by);
      if (sortBy?.field) {
        // The same order as one shard's `ORDER BY`, NULLs first ascending as SQLite has them (a stable sort keeps each
        // part's own order among equal values).
        const sign = sortBy.direction === "desc" ? -1 : 1;
        rows.sort((a, b) => sign * sqliteOrder(a[col], b[col]));
      } else {
        const at = orderOf((args.where ?? [])[t.at]!.value as unknown[]);
        rows.sort((a, b) => at(a, col) - at(b, col));
      }
      rows = rows.slice(offset, limit === undefined ? undefined : offset + limit);
      if (added) for (const r of rows) delete r[col];
      return rows;
    }
    if (op === "count" || op === "updateMany" || op === "deleteMany") {
      const parts = await Promise.all(shards.map((s) => on(s, { op, args: partArgs(t.parts.get(s)!) }, local, inTx)));
      return parts.reduce((a: number, b) => a + Number(b ?? 0), 0);
    }
    throw refuse(`${op} ${args.modelKey ?? args.model} with ${t.field} IN (…) over ${shards.length} Auth shards: a one-row operation names one row`);
  }

  /**
   * The keys a write sets (§5.1), owned by the row's id (a wallet's by its user, #406): reserved by the shard that
   * commits it (§4.2, RB3-3). Not a shared key its owner already holds here (a wallet's next chain).
   */
  function keysOf(model: string, row: Record<string, unknown>, prev?: Record<string, unknown>): Array<{ kind: string; key: string; owner: string }> {
    const out: Array<{ kind: string; key: string; owner: string }> = [];
    for (const spec of h.keys()) {
      if (spec.table !== model) continue;
      const [key, owner] = [keyOf(spec, row), ownerOf(spec, row)];
      if (key !== null && (!prev || keyOf(spec, prev) !== key || (!!spec.owner && ownerOf(spec, prev) !== owner)) && owner !== null && !(spec.owner && ownedHere(spec.kind, key, owner))) out.push({ kind: spec.kind, key, owner });
    }
    return out;
  }

  /** The keys a create or an update sets (an update reads its row only when it names a key column). */
  async function keysFor(op: AdapterOp, args: OpArgs, inner: InnerAdapter): Promise<Array<{ kind: string; key: string; owner: string }>> {
    if (op === "create") return keysOf(args.model, args.data ?? {});
    const update = (args.update as Record<string, unknown> | undefined) ?? {};
    const columns = new Set(h.keys().filter((k) => k.table === args.model).flatMap((k) => k.columns));
    if (op !== "update" || !Object.keys(update).some((c) => columns.has(c))) return [];
    const prev = (await inner.findOne({ model: args.model, modelKey: args.modelKey, where: args.where })) as Record<string, unknown> | null;
    return prev ? keysOf(args.model, { ...prev, ...update }, prev) : [];
  }

  /**
   * #412: Better Auth's `internalAdapter.deleteUser` (`ShardHooks.deleteUser`): on the user's home its own, else one
   * served `deleteUser` there, outside any transaction, never from a served op. A home that does not answer is AUTH_BUSY
   * (#407), never a partial delete: the home's delete is its own transaction.
   */
  async function deleteUser(userId: string, own: (id: string) => Promise<unknown>): Promise<void> {
    const home = shardOf(userId, n);
    if (home === self) return void (await own(userId));
    if (serving.getStore()) throw refuse(`a deleteUser served on Auth shard ${self} names a user homed on ${home}`);
    const op: RemoteOp = { op: "delete", args: { model: "user", where: [{ field: "id", value: userId, operator: "eq", connector: "AND" }] }, deleteUser: true };
    await call(anyHome ? (home + 2) % n : home, op, (why) => authBusy(`the delete of a user on its home did not answer (${why})`));
  }

  /** Runs a remote operation here (`Auth.remote`), after checking that it routes here (§4.2: refuses a confused caller). */
  async function serveOp(m: RemoteOp): Promise<{ value: unknown } | { home: number }> {
    if (!base) throw new Error("auth: the router has no adapter yet (Better Auth's options did not resolve)");
    const { inner, names } = base;
    const { op, args } = m;
    if (m.deleteUser) {
      // #412: the user homed here, deleted by Better Auth's own `deleteUser` in a reservation scope whose end flushes the
      // pair to the caller and every pair its delete queued `userDeleted` to (#404).
      const id = args.where?.length === 1 && isEq(args.where[0]!) ? String(args.where[0]!.value) : "";
      if (!h.deleteUser || !id || (shardOf(id, n) !== self && !anyHome)) throw refuse(`remote deleteUser reached Auth shard ${self}: not the home of a user named by id`);
      const to = Number.isInteger(m.from) && m.from !== self ? m.from : undefined;
      await (h.seeded === "delete-user-unscoped" ? h.deleteUser(id) : h.reserve([], () => h.deleteUser!(id), to));
      return { value: null };
    }
    const target = classifyOp(n, op, args, names, h.keys(), m.listing === "users" ? "users" : m.listing === true);
    if (target.t === "shard" && target.field === "mirror:userId" && READS.has(op) && OWN in args) {
      const { [OWN]: _, ...own } = args;
      return { value: h.mirror ? h.mirror.shown(await inner[op](own as OpArgs)) : await inner[op](own as OpArgs) };
    }
    const misrouted = (why: string) => refuse(`remote ${op} ${args.modelKey ?? args.model} reached Auth shard ${self}: ${why}`);
    if (target.t === "directory") {
      const r = m.home ? (bound(target.kind, target.key) ? "here" : "none") : await resolveDirectory(target.kind, target.key);
      if (r === "none") return { value: emptyAnswer(op) };
      if (r !== "here") {
        if ("home" in r) return { home: r.home };
        throw misrouted(`its directory shard is ${r.dir}`);
      }
    } else if (target.t === "split") {
      if ([...target.parts.keys()].some((s) => s !== self)) throw misrouted(`its ${target.field} names other shards`);
    } else if (target.t !== "scatter" && (target.t !== "shard" || target.shard !== self)) {
      throw misrouted(target.t === "shard" ? `its ${target.field} names shard ${target.shard}` : "why" in target ? target.why : "a read by domain is answered by the calling shard's SSO domain index (D-99)");
    }
    if (target.t === "shard" && target.field === "mirror:userId" && h.mirror && READS.has(op)) return { value: mirrored(op, args, names) };
    if (target.t === "scatter") return { value: await scatterPart(op, args, inner, names) };
    if (READS.has(op)) return { value: await inner[op](args) };
    // A write runs in a reservation scope of its own: the keys it sets are reserved by this shard, the one that commits
    // the row (§4.2, RB3-3), and a release its commit queues is armed when the scope ends.
    const wanted = await keysFor(op, args, inner);
    const sync = (args.modelKey ?? args.model) === "user" && (op === "create" || op === "update" || op === "delete") ? h.profileSync : undefined;
    const idCol = physicalOf(names, args.modelKey ?? args.model, "id");
    let userId: string | null = op === "create" ? String(args.data?.[idCol] ?? "") || null : null;
    let before: Record<string, unknown> | null = null;
    if (sync && op !== "create") {
      const row = (await inner.findOne({ model: args.model, modelKey: args.modelKey, where: args.where })) as Record<string, unknown> | null;
      userId = row ? String(row[idCol]) : null;
      if (op === "delete" && userId) before = await sync.read(userId);
    }
    // §6.2: a row naming a user, written here by another shard (SSO's member provisioning), is registered by this one.
    if (op === "create") await ensureRef(args);
    const to = Number.isInteger(m.from) && m.from !== self ? m.from : undefined;
    const result = await guarded(() => h.reserve(wanted, () => inner[op](args), to));
    if (sync && userId) {
      const user = op === "delete" ? before : await sync.read(userId);
      if (user) await sync.written(op as "create" | "update" | "delete", user);
    }
    return { value: result };
  }


  /**
   * Runs one request (a `handle`, an `api()` call, a session lookup or a `remote`): what failed in it, whatever Better
   * Auth caught. `routed.apiKeyShard`: the shard its API keys name (`apiKeyShardOf`); `routed.flow`: what it is, for logs.
   * `routed.command` (#235): `fn` applies one Auth command; `routed.exact` (#611): it imports rows as they are.
   */
  async function inRequest<R>(fn: () => Promise<R>, routed: { apiKeyShard?: number | undefined; flow?: string | undefined; command?: boolean; exact?: boolean } = {}): Promise<{ value: R; failure: Error | null } | { error: unknown; failure: Error | null }> {
    const r = newState(routed);
    const frame = {
      owner: routerId,
      state: r,
      ...(h.seeded === "busy-unrecorded" ? {} : { onBusy: busyBuilt }),
      prev: requestFrame.getStore(),
    };
    try {
      return { value: await requestFrame.run(frame, fn), failure: r.failure };
    } catch (error) {
      return { error, failure: r.failure };
    } finally {
      if (r.held) for (const free of r.held.values()) free();
    }
  }

  /** An answer, or the error it threw; the router's own failures are not answers (recorded, they end the request). */
  async function attempt(fn: () => Promise<unknown>): Promise<Kept> {
    try {
      return { ok: true, value: await fn() };
    } catch (error) {
      if (error instanceof Error && (ROUTER_ERRORS.has(error.name) || isRerunSignal(error))) throw error;
      return { ok: false, error };
    }
  }

  /** Satisfies one need outside any transaction (§4.2 step 2): the reads kept, the grants and registrations recorded. */
  async function satisfy(r: RequestState, span: Span, nd: Need): Promise<void> {
    switch (nd.kind) {
      case "read":
        span.reads.set(nd.id, await attempt(() => value(nd.shard, nd.op)));
        return;
      case "lookup": {
        const { op, args } = nd.op;
        const inner = base!.inner;
        span.reads.set(
          nd.id,
          await attempt(async () => {
            const d = await resolveIn(span, nd.target.kind, nd.target.key);
            if (d === "here") return inner[op](args);
            return d === "none" ? emptyAnswer(op) : lookup(d, nd.target.kind, nd.target.key, op, args, inner, false);
          }),
        );
        return;
      }
      case "reserve":
        // The grant is kept for the next run (a rollback for a re-run is not an abort, RB4); the request's end fences it
        // if no commit used it. The reserve names the pinned id the next run commits (§5.1).
        await h.reserve([{ kind: nd.dkind, key: nd.key, owner: nd.owner }], async () => undefined);
        return;
      case "refAdd":
        if (!h.refAdd) throw refuse(`a row referencing user ${nd.userId} needs its home's refAdd (§6.2), which this shard does not make`);
        await h.refAdd(nd.userId, r.command);
        (r.refs ??= new Set()).add(nd.userId);
        return;
      case "probe":
        return;
      case "write": {
        let answer: Kept;
        try {
          answer = await attempt(() => value(nd.shard, nd.op));
        } catch (e) {
          // No answer (a lost call, a router failure on the target): the write may be committed there all the same
          // (review A5 on #376).
          const model = nd.op.args.modelKey ?? nd.op.args.model;
          const id = (nd.op.args.data as Record<string, unknown> | undefined)?.[idColumn(model)];
          console.error(`ember: auth ${AUTH_WRITE_FIRST_KEPT}: the ${model} ${String(id)} written first on Auth shard ${nd.shard} for ${r.flow ?? "a request"} on shard ${self} is possibly committed: its answer was lost (${e instanceof Error ? e.message : String(e)})`);
          throw e;
        }
        span.writes.set(nd.site, { shard: nd.shard, op: nd.op, answer, used: false });
        return;
      }
    }
  }

  /** Logs the write-first writes a transaction left committed on their shard without committing itself (D-77). */
  function keptWrites(r: RequestState, span: Span, why: string, all: boolean): void {
    for (const [, w] of span.writes) {
      if (!w.answer.ok || (!all && w.used)) continue;
      console.error(`ember: auth ${AUTH_WRITE_FIRST_KEPT}: the ${w.op.args.modelKey ?? w.op.args.model} written first on Auth shard ${w.shard} for ${r.flow ?? "a request"} on shard ${self} stays committed: ${why}`);
    }
  }

  /**
   * #611: a deferred member create refused because the person is one already is done when the row there says all that this
   * one would have (the role above all): not a failure of what committed here, and the writes after it still go. Another
   * role is not what was asked for, so it is reported, as a partial commit.
   */
  async function memberIsThere(r: RequestState, { shard, op }: { shard: number; op: RemoteOp }, e: unknown): Promise<boolean> {
    const { model, modelKey } = op.args;
    if (r.exact || op.op !== "create" || (modelKey ?? model) !== "member" || !isAlreadyAMember(e)) return false;
    const data = op.args.data as Record<string, unknown>;
    const field = (c: string) => (base ? logicalOf(base.names, "member", c) : c);
    const where = Object.keys(data).filter((c) => field(c) === "organizationId" || field(c) === "userId").map((c) => ({ field: c, value: data[c], operator: "eq", connector: "AND" }));
    const there = (await value(shard, { op: "findOne", args: { model, modelKey, where } } as RemoteOp).catch(() => null)) as Record<string, unknown> | null;
    return !!there && Object.entries(data).every(([c, v]) => v === undefined || field(c) === "id" || STAMPS.has(field(c)) || toSqlValue(v) === there[c]);
  }

  /** One transaction of the adapter, with its re-runs (§4.2). */
  async function transaction<R>(go: (check: () => void) => Promise<R>): Promise<R> {
    const r = getRequest();
    if (!r) return requestFrame.run({ owner: routerId, state: newState(), prev: requestFrame.getStore() }, () => transaction(go));
    if (h.scoped && !scopedOnce.getStore()) return scopedOnce.run(true, () => h.scoped!(() => transaction(go)));
    const span: Span = { index: r.txs++, reads: new Map(), dirs: new Map(), writes: new Map(), seen: new Set() };
    // §4.2's pre-reservation: the keys whose lookups missed earlier in the request, before the transaction opens.
    if (r.misses?.size) {
      const missed = [...r.misses.values()].filter((m) => !h.reserved?.(m.kind, m.key));
      r.misses.clear();
      if (missed.length) await h.reserve(missed.map((m) => ({ ...m, owner: null })), async () => undefined);
    }
    if (!h.onTransaction) return rerunning(r, span, go);
    const seen = { runs: 0, committed: false };
    try {
      return await rerunning(r, span, go, seen);
    } finally {
      h.onTransaction({ flow: r.flow, ...seen });
    }
  }

  /** The runs of one transaction (§4.2); `seen` counts them for `onTransaction`. */
  async function rerunning<R>(r: RequestState, span: Span, go: (check: () => void) => Promise<R>, seen?: { runs: number; committed: boolean }): Promise<R> {
    for (;;) {
      if (seen) seen.runs++;
      const t: Tx = { span, deferred: [], sends: [], needs: [], failure: null, ordinals: new Map(), writes: 0, overlay: new Map() };
      let result: R;
      try {
        const run = () =>
          go(() => {
            if (t.failure) throw t.failure;
            // A recorded need rolls the run back, whatever the callback made of its signal (a swallowed miss included).
            if (t.needs.length) throw rerunSignal(t.needs[0]!.kind);
            if (t.busy) throw fail(t.busy);
          });
        // RC17: the app's send callbacks called in this run are queued in it (`sendScope`, `sends.ts`).
        result = await tx.run(t, () => (h.seeded === "eager-sends" ? run() : sendScope.run((send) => t.sends.push(send), run)));
        if (seen) seen.committed = true;
      } catch (e) {
        if (t.failure || !t.needs.length) {
          if (t.busy) fail(t.busy);
          keptWrites(r, span, `its transaction failed (${e instanceof Error ? e.message : String(e)})`, true);
          throw e;
        }
        // Rolled back for a re-run: not an abort, the grants stay (RB4). Each re-run satisfies at least one new need.
        const fresh = t.needs.filter((nd) => !span.seen.has(nd.id));
        for (const nd of fresh) span.seen.add(nd.id);
        if (!fresh.length || span.seen.size > MAX_NEEDS) {
          const why = fresh.length ? `more than ${MAX_NEEDS} distinct needs` : `a run recorded only needs already satisfied (${t.needs.map((x) => x.kind).join(", ")})`;
          console.error(`ember: auth ${AUTH_BUSY}: a transaction of ${r.flow ?? "a request"} on Auth shard ${self} stopped re-running: ${why} (§4.2: K + 1 runs for K ≤ ${MAX_NEEDS} needs)`);
          keptWrites(r, span, "its transaction stopped re-running", true);
          const busy = authBusy(`the transaction could not complete: ${why}`);
          if (fresh.length) tooMany.add(busy);
          throw busy;
        }
        try {
          for (const nd of fresh) await satisfy(r, span, nd);
        } catch (err) {
          keptWrites(r, span, `a need could not be satisfied (${err instanceof Error ? err.message : String(err)})`, true);
          throw err;
        }
        continue;
      }
      for (const d of t.deferred) {
        try {
          await value(d.shard, d.op);
        } catch (e) {
          if (await memberIsThere(r, d, e)) continue;
          console.error(`ember: auth ${AUTH_PARTIAL_COMMIT}: a ${d.op.op} of ${d.op.args.modelKey ?? d.op.args.model} on Auth shard ${d.shard}, deferred after the commit on shard ${self}, failed: ${e instanceof Error ? e.message : String(e)}`);
          const err = routerError(AUTH_PARTIAL_COMMIT, `a write to Auth shard ${d.shard} failed after shard ${self} committed`);
          r.failure = err;
          throw err;
        }
      }
      keptWrites(r, span, "the transaction committed without reaching its write-first site again", false);
      // RC17: the app's send callbacks this run called, once, from the run that committed (and its deferred writes). A
      // rejection is logged, never thrown (review A1 on #376): the transaction committed, and Better Auth's after-commit
      // hooks run only if it answers. The one send a transaction reaches in 1.7.28 (`dispatchVerificationEmail`) is
      // caught and logged by Better Auth at N = 1 too.
      for (const send of t.sends) {
        try {
          await send();
        } catch (e) {
          console.error(`ember: auth: a send callback of ${r.flow ?? "a request"} failed after its transaction committed on Auth shard ${self}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return result;
    }
  }

  /** Models whose joined reads use `joining` (`MIRROR` + `invitation`, by schema key or physical table name). */
  let joinModels: Set<string> | null = null;
  const joinModelSet = (): Set<string> => {
    if (joinModels) return joinModels;
    const s = new Set<string>([...MIRROR, "invitation"]);
    if (base?.names.table) {
      for (const k of [...s]) {
        try {
          const t = base.names.table(k);
          if (t) s.add(t);
        } catch {
          /* model not in schema */
        }
      }
      joinModels = s;
    }
    return s;
  };

  return {
    /**
     * Wraps the inner adapter of one factory build (`adapter.ts`): every operation goes through `route`. `inTx`: the
     * build a transaction runs with. The base build is also what `serve` runs a remote operation with.
     */
    wrap(inner: InnerAdapter, names: FieldNames, inTx: boolean): InnerAdapter {
      if (!inTx) {
        base = { inner, names };
        joinModels = null;
      }
      const logicalCache = new Map<string, string>();
      const cachedLogical = (model: string, field: string): string => {
        const k = `${model}\0${field}`;
        let hit = logicalCache.get(k);
        if (hit === undefined) {
          hit = logicalOf(names, model, field);
          logicalCache.set(k, hit);
        }
        return hit;
      };
      const out = {} as InnerAdapter;
      for (const op of Object.keys(inner) as AdapterOp[]) {
        const isRead = READS.has(op);
        out[op] = (args) => {
          const model = args.modelKey ?? args.model;
          if (isRead && !h.classify && !h.onRoute) {
            if (LOCAL_MODELS.has(model)) return inner[op](args);
            // Local single-clause read decided by the exact same `ROUTE_FIELDS` owner rule as `classify()`: skips
            // `async route()`, `classifyOp` allocation, and `joins` lookups on `session`/`user`/`account` reads here.
            const w = args.where;
            if (w?.length === 1 && (op === "findOne" || (op === "findMany" && model !== "user"))) {
              const c = w[0]!;
              const fields = ROUTE_FIELDS[model];
              if (fields && isAnd(c) && isEq(c) && nonEmpty(c.value) && shardOf(c.value, n) === self && fields.includes(cachedLogical(model, c.field)) && !joins.getStore()?.rows) {
                if (model === "session") return inner[op](args).then((v) => verify(v, self, names));
                if (model !== "user" || ssoFlow() !== "callback") return inner[op](args);
              }
            }
          }
          const v = route(op, args, inner, names, inTx);
          // #217 c5b4: in a social callback, sso's canonical user (`findUserById` of the new session's, just before its
          // assignment by domain).
          if (op !== "findOne" || model !== "user") return v;
          const w = args.where;
          if (!w || w.length !== 1 || cachedLogical("user", w[0]!.field) !== "id" || ssoFlow() !== "callback" || w[0]!.value !== newSessionUser()) return v;
          return v.then((row) => {
            const r = getRequest();
            if (r && row && typeof row === "object") r.ssoUser = row as Record<string, unknown>;
            return row;
          });
        };
      }
      return out;
    },
    /** Whether a joined read of `model` uses the `joining` scope (`MIRROR`, `invitation`, or seeded `copy-any-join`). */
    needsJoin: (model: string): boolean => h.seeded === "copy-any-join" || joinModelSet().has(model),
    /**
     * Runs one transaction of the adapter (`go` opens it and calls `check` before it lets it commit), re-run as long as
     * a run records needs (§4.2): a run with needs rolls back, the needs are satisfied outside it, and `go` runs again,
     * at most K + 1 runs for K ≤ 8 distinct needs. A failure recorded inside it rolls it back for good. After the run
     * that commits: its deferred writes (a failed one is `AuthPartialCommit`: the local part stays), then the app's
     * send callbacks it called (RC17).
     */
    transaction,
    /**
     * Runs one read of the factory that asked for a join (`adapter.ts`): the parent rows a mirror read brings answer its
     * fallback join's `findOne <parent> where id`, within this call only (§6.4, §4.4).
     */
    joining: async <R>(fn: () => Promise<R>, of?: JoinOf): Promise<R> => {
      const v = await joins.run({ rows: new Map(), of }, fn);
      // #404 (D-100): a member joined to no user is a deleted user's (its home answers none, and an id is never reused):
      // no member, N = 1's answer (the cascade took it there), not Better Auth reading the missing user's id (a 500).
      const is = (x: string, key: string) => isModel(base?.names, x, key);
      const user = of && is(of.model, "member") ? of.joins.find((j) => is(j, "user")) : undefined;
      if (user === undefined || h.seeded === "member-null-user") return v;
      const alive = (r: unknown) => !r || typeof r !== "object" || (r as Record<string, unknown>)[user] != null;
      return (Array.isArray(v) ? v.filter(alive) : alive(v) ? v : null) as R;
    },
    /** #403: this shard's member → user joins read on the user's home because the copy could not answer them whole. */
    stats: (): { copyFallbacks: number } => ({ copyFallbacks }),
    inRequest,
    deleteUser,
    /** Runs `fn` in the request with its remote reads kept, each answered once more (`memoized`, #217 c5b3). */
    remember<R>(fn: () => Promise<R>): Promise<R> {
      const r = getRequest();
      if (r) r.memo ??= new Map();
      return recording.run(true, fn);
    },
    /**
     * Runs `fn`, a read that the running request can do without, for `ms` at most: what fails in it is this call's rejection
     * and not the request's failure, which would replace the answer. What it read is kept for the request as `remember` does.
     */
    async aside<R>(fn: () => Promise<R>, ms: number): Promise<R> {
      const memo: NonNullable<RequestState["memo"]> = new Map();
      const out = await within(
        inRequest(() => {
          getRequest()!.memo = memo;
          return recording.run(true, fn);
        }),
        ms,
      );
      if ("error" in out) throw out.error;
      if (out.failure) throw out.failure; // (Better Auth may have made an answer of it)
      const r = getRequest();
      if (r) for (const [k, v] of memo) (r.memo ??= new Map()).set(k, v);
      return out.value;
    },
    /** The active organization the running request's session update set (null: cleared; undefined: none, #217 c5b3). */
    activeSet: (): string | null | undefined => getRequest()?.active,
    /** Whether a transaction of this shard is open in this context (the no-RPC-in-transaction assertion, §4.2). */
    inTransaction: (): boolean => tx.getStore() !== undefined,
    /** Asserts that no transaction is open before an Auth RPC starts (D-c4): a call made inside one is refused. */
    assertNoTx,
    /**
     * The pinned id of the n-th `model` drawn in this run of a transaction (§4.2, RB3-11): the same on every run of the
     * transaction, per (request, transaction index, model, ordinal). Outside a transaction, or for a pinned id of
     * another bucket (the row's owner changed between runs), `draw`'s.
     */
    pin(model: string, v: number, draw: () => string): string {
      const t = tx.getStore();
      const r = getRequest();
      if (!t || !r || h.seeded === "unpinned") return draw();
      const o = t.ordinals.get(model) ?? 0;
      t.ordinals.set(model, o + 1);
      const k = `${t.span.index}\0${model}\0${o}`;
      const id = r.pins?.get(k);
      if (id !== undefined && bucketOfTag(id) === v) return id;
      const fresh = draw();
      (r.pins ??= new Map()).set(k, fresh);
      return fresh;
    },
    /**
     * The directory's binding step found no grant for a key inside a transaction: the reservation as a need (§4.2),
     * naming the pinned id the next run commits; null outside a transaction (no re-run there).
     */
    needReservation(kind: string, key: string, owner: string): Error | null {
      const t = tx.getStore();
      return t ? need(t, { kind: "reserve", id: `reserve\0${kind}\0${key}`, dkind: kind, key, owner }) : null;
    },
    /**
     * §6.2 (RC2): this shard registers with `userId`'s home before a row referencing the user commits, unless it already
     * references the user or registered under 60 s ago. Inside a transaction it is a need (the re-run registers it), or
     * synchronous for a user homed here; outside one, the call itself (Better Auth's organization hooks).
     */
    refAdd: registerUser,
    /**
     * Test seam (#217 c3b's `forceRerun`): inside a transaction, records a need that changes nothing, so the run rolls
     * back after running whole and runs again.
     */
    probe(id: string): void {
      const t = tx.getStore();
      if (t) need(t, { kind: "probe", id: `probe\0${id}` });
    },
    /**
     * What names the shard of a read of `modelKey` (§4.1), for the message of one that names none: its owner's fields and
     * its id, a membership's user, an invitation's email, and each directory key (its columns, joined by ` + `).
     */
    namedBy(modelKey: string): string[] {
      if (LOCAL_MODELS.has(modelKey)) return ["id"];
      const names = base!.names;
      const own = [...(ROUTE_FIELDS[modelKey] ?? OTHER_FIELDS), ...(MIRROR.has(modelKey) ? ["userId"] : []), ...(modelKey === "invitation" ? ["email"] : [])];
      const keys = h.keys().filter((k) => k.table === names.table?.(modelKey)).map((k) => k.columns.map((c) => logicalOf(names, modelKey, c)).join(" + "));
      return [...new Set([...own.filter((f) => names.has(modelKey, f)), ...keys])];
    },
    /** `Auth.remote` (§4.2): runs the operation here, or names the key's home; errors as data. */
    async serve(m: RemoteOp): Promise<RemoteAnswer> {
      const out = await inRequest(() => serving.run(true, () => serveOp(m)));
      const e = "error" in out ? out.error : out.failure;
      if (!e) return { ok: true, ...(out as { value: { value: unknown } | { home: number } }).value };
      if (e instanceof APIError) return { ok: false, error: { kind: "api", status: e.status, body: e.body, headers: Object.fromEntries(new Headers(e.headers as HeadersInit | undefined)) } };
      const err = e instanceof Error ? e : new Error(String(e));
      return { ok: false, error: ROUTER_ERRORS.has(err.name) || err.name === "AuthMisrouted" ? { kind: "ember", code: err.name, message: err.message } : { kind: "error", message: err.message } };
    },
  };
}

/**
 * Hook locality (§4.2): Ember's profile-sync hook runs on the user's home only. A shard whose Better Auth wrote a user
 * homed elsewhere (through `remote`) skips it: the home ran it as it applied the write.
 */
export function homeUsersOnly<A extends unknown[]>(n: number, self: number, hook: (event: "create" | "update" | "delete", user: Record<string, unknown>, ...rest: A) => void | Promise<void>) {
  // Better Auth runs an after-hook with the adapter's answer even when it is null (a deferred update's): no user, no sync.
  return (event: "create" | "update" | "delete", user: Record<string, unknown> | null, ...rest: A): void | Promise<void> => (user && shardOf(user.id, n) === self ? hook(event, user, ...rest) : undefined);
}
