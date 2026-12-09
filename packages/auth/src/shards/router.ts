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
 * Inside a transaction no cross-shard call is made (D-c4): a remote read there is refused, naming c3b, whose re-run
 * records the need and reads outside (D-76: no read cache in c3a). The refusal is also recorded in the request and in
 * the transaction, so a Better Auth `catch` that swallows it can neither commit the transaction nor answer 2xx.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { APIError } from "better-auth/api";
import type { SqlLike } from "../ddl.ts";
import { AUTH_NOT_ROUTABLE, notRoutable, place, shardOf, type PlaceKey } from "../routing.ts";
import { keyOf, type KeySpec } from "./directory.ts";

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
}
export type RemoteError = { kind: "api"; status: string | number; body: unknown; headers?: Record<string, string> } | { kind: "ember"; code: string; message: string } | { kind: "error"; message: string };
export type RemoteAnswer = { ok: true; value: unknown } | { ok: true; home: number } | { ok: false; error: RemoteError };

/** Where an operation goes (§4.1's classifier). */
export type Target =
  | { t: "local"; why: string; byApiKey?: true }
  | { t: "shard"; shard: number; field: string }
  | { t: "split"; field: string; at: number; parts: Map<number, unknown[]> }
  | { t: "directory"; kind: string; key: string }
  | { t: "refused"; kind: RefusalKind; why: string };

/**
 * Why the classifier refuses a clause (§4.1, all `AuthNotRoutable`): a filter no owner, tagged id or directory key
 * answers (`scan`, a scan of every shard: §9's merges are c6's); an `OR` of clauses (`or`); a case-insensitive match
 * (`insensitive`: no directory key is case-folded, so it is a scan too); a model with none of the owner fields
 * (`model`); `invitation where email` (`invitation-email`, the listed scatter of §4.4, #217 c5b).
 */
export type RefusalKind = "scan" | "or" | "insensitive" | "model" | "invitation-email";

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
const LOCAL_MODELS: ReadonlySet<string> = new Set(["verification", "rateLimit", "jwks"]);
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
/** The membership mirror's clauses (§6.4): `<model> where userId` with no placement field. */
const MIRROR: ReadonlySet<string> = new Set(["member", "teamMember"]);

/** The field names the classifier compares: logical (schema) names, from the factory's helpers. */
export interface FieldNames {
  /** The logical name of a physical column of `modelKey` (the factory's `getDefaultFieldName`). */
  logical(modelKey: string, field: string): string;
  /** The physical column of a logical field (the factory's `getFieldName`). */
  physical(modelKey: string, field: string): string;
  /** Whether `modelKey` has the logical field `field` (`id` always). */
  has(modelKey: string, field: string): boolean;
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
export function classify(n: number, op: AdapterOp, args: OpArgs, names: FieldNames, keys: readonly KeySpec[]): Target {
  const modelKey = args.modelKey ?? args.model;
  if (LOCAL_MODELS.has(modelKey)) return { t: "local", why: `${modelKey} is partitioned, local to each shard` };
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
  const shown = `${op} ${modelKey} (${all.map((c) => `${c.connector === "OR" ? "or " : ""}${c.field} ${c.operator ?? "eq"}${c.mode === "insensitive" ? " insensitive" : ""}`).join(", ") || "no where"})`;
  const refused = (kind: RefusalKind, why: string): Target => ({ t: "refused", kind, why: `${shown}: ${why}` });
  if (modelKey === "invitation" && byField.get("email")) return refused("invitation-email", "invitation where email is the listed scatter of §4.4, routed by #217 c5b");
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
   * (§4.2, RB3-3): the directory's `withKeys` (in the request's reservation scope, or one of its own).
   */
  reserve<R>(wanted: Array<{ kind: string; key: string; owner: string }>, fn: () => Promise<R>): Promise<R>;
  /**
   * Hook locality (§4.2): a remote write to a `user` row runs Ember's profile-sync hook here, on the user's home, with
   * the user as Better Auth's own hooks get it (`read`, through the factory); the caller's own hook skips the user
   * (`homeUsersOnly`). Absent: no profile sync.
   */
  profileSync?: {
    read(id: string): Promise<Record<string, unknown> | null>;
    written(event: "create" | "update" | "delete", user: Record<string, unknown>): void | Promise<void>;
  };
  /** Test seam: the classifier (default `classify`). */
  classify?: typeof classify;
}

/** What went wrong in a request, whatever Better Auth made of it: the Auth DO answers it as a 500. */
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

interface Tx {
  deferred: Array<{ shard: number; op: RemoteOp }>;
  failure: Error | null;
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)));
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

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
  const request = new AsyncLocalStorage<RouterOutcome>();
  const tx = new AsyncLocalStorage<Tx>();
  /** The base inner adapter (no transaction) and its field names: what `serve` runs a remote operation with. */
  let base: { inner: InnerAdapter; names: FieldNames } | null = null;
  const dirOf = async (kind: string, key: string) => (await place(await h.placeKey(), `${kind}:${key}`)) % n;

  /** Records `e` in the request and the open transaction (a swallowed error still fails both), then answers it. */
  const fail = (e: Error): Error => {
    const r = request.getStore();
    if (r && !r.failure) r.failure = e;
    const t = tx.getStore();
    if (t && !t.failure) t.failure = e;
    return e;
  };
  const refuse = (why: string) => fail(notRoutable(why));

  const bound = (kind: string, key: string) => sql.exec(`SELECT 1 FROM "_ember_auth_bindings" WHERE "kind" = ? AND "key" = ?`, kind, key).toArray().length > 0;
  /**
   * A directory key's holder, as far as this shard knows without a call (§4.1): here when this shard holds its binding;
   * at D, the entry's home (none: no row holds it); elsewhere, ask D.
   */
  async function resolveDirectory(kind: string, key: string): Promise<"here" | "none" | { home: number } | { dir: number }> {
    if (bound(kind, key)) return "here";
    const d = await dirOf(kind, key);
    if (d !== self) return { dir: d };
    const e = sql.exec(`SELECT "home" FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key).toArray()[0];
    if (!e) return "none";
    return Number(e.home) === self ? "here" : { home: Number(e.home) };
  }

  /** One call to shard `shard`, bounded by the deadline; its errors come back as Better Auth's or the router's. */
  async function call(shard: number, op: RemoteOp): Promise<RemoteAnswer & { ok: true }> {
    let a: RemoteAnswer;
    try {
      a = await within(h.remote(shard, op), DEADLINE_MS);
    } catch (e) {
      throw fail(routerError(AUTH_REMOTE_UNAVAILABLE, `${op.op} ${op.args.modelKey ?? op.args.model} on Auth shard ${shard}: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (a.ok) return a;
    const err = a.error;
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
   * A write here: outside a transaction, the keys it sets are reserved first by this shard, the committing one (§4.2,
   * RB3-3); inside one, the binding step finds the request's pre-reservation, or refuses (c2-1: c3b reserves those).
   */
  async function here(op: AdapterOp, args: OpArgs, local: InnerAdapter, inTx: boolean): Promise<unknown> {
    if (inTx || (op !== "create" && op !== "update")) return local[op](args);
    const wanted = await keysFor(op, args, local);
    return wanted.length ? h.reserve(wanted, () => local[op](args)) : local[op](args);
  }

  /** `op` on shard `shard`: here, deferred (a write inside a transaction), or remote. */
  async function on(shard: number, op: RemoteOp, local: InnerAdapter, inTx: boolean): Promise<unknown> {
    if (shard === self) return here(op.op, op.args, local, inTx);
    if (!inTx) return value(shard, op);
    const t = tx.getStore();
    const what = `${op.op} ${op.args.modelKey ?? op.args.model} on Auth shard ${shard} inside a transaction`;
    if (DEFERRABLE.has(op.op) && t) {
      if (op.op === "update") {
        // A deferred update answers null: only one whose callers drop the answer (review A-3 on #374).
        const allowed = DEFERRED_UPDATES[op.args.modelKey ?? op.args.model];
        const names = base?.names;
        const set = Object.keys((op.args.update as Record<string, unknown> | undefined) ?? {}).map((c) => (names ? logicalOf(names, op.args.modelKey ?? op.args.model, c) : c));
        if (!allowed || !set.every((f) => allowed.has(f))) throw refuse(`${what}: a deferred update answers no row, and its caller may read it; that needs the re-run (#217 c3b)`);
      }
      // A key the write sets would be reserved by the target after this shard committed (review A-7 on #374): c3b's.
      if (op.op !== "delete" && (await deferredKeys(op))) throw refuse(`${what} sets a directory key, which needs the re-run (#217 c3b)`);
      // §4.2 "Deferred writes": sent right after the local commit, before the answer.
      t.deferred.push({ shard, op });
      return op.op === "create" ? { ...op.args.data } : emptyAnswer(op.op);
    }
    throw refuse(`${what} needs the re-run (#217 c3b)`);
  }

  /** Whether a deferred create or update sets a directory key (§5.1): a create by its data, an update by its columns. */
  async function deferredKeys(op: RemoteOp): Promise<boolean> {
    if (op.op === "create") return keysOf(op.args.model, op.args.data ?? {}).length > 0;
    const columns = new Set(h.keys().filter((k) => k.table === op.args.model).flatMap((k) => k.columns));
    return Object.keys((op.args.update as Record<string, unknown> | undefined) ?? {}).some((c) => columns.has(c));
  }

  /** The routed operation (§4.1): what the router puts in place of the inner adapter's `op`. */
  async function route(op: AdapterOp, args: OpArgs, local: InnerAdapter, names: FieldNames, inTx: boolean): Promise<unknown> {
    // After a partial commit the request writes nothing more (§4.2, review A-2 on #374): Better Auth's compensating
    // `catch` (accept-invitation's revert to pending) would undo state the commit kept. Reads still run.
    if (!READS.has(op) && request.getStore()?.failure?.name === AUTH_PARTIAL_COMMIT) {
      throw refuse(`${op} ${args.modelKey ?? args.model} after a partial commit: the request writes nothing more (§4.2)`);
    }
    const target = classifyOp(n, op, args, names, h.keys());
    switch (target.t) {
      case "local":
        if (target.byApiKey && request.getStore()?.apiKeyShard !== self) {
          throw refuse(`${op} ${args.modelKey ?? args.model} by its key on Auth shard ${self}: the request was not routed here by that API key's suffix (§8), and a hash names no shard`);
        }
        return here(op, args, local, inTx);
      case "refused":
        throw refuse(target.why);
      case "shard":
        if (target.field === "mirror:userId" && target.shard !== self) throw refuse(`${op} ${args.modelKey} where userId: the membership mirror is #217 c5b's; until then only the user's home answers it`);
        return on(target.shard, { op, args }, local, inTx);
      case "split":
        return split(op, args, target, local, names, inTx);
      case "directory": {
        // A key the request reserved before Better Auth ran (sign-up's email, an organization's slug): a grant means no
        // other home holds it, a refusal is enforced by the write's binding step (c2's duplicate answers), so this
        // shard's rows answer (sign-up looks the email up inside its transaction). D-76: no read cache, no remote call.
        if (h.reserved?.(target.kind, target.key)) return here(op, args, local, inTx);
        const r = await resolveDirectory(target.kind, target.key);
        if (r === "here") return here(op, args, local, inTx);
        if (r === "none") return emptyAnswer(op);
        if (inTx) throw refuse(`the ${target.kind} lookup on another Auth shard inside a transaction needs the re-run (#217 c3b)`);
        if ("home" in r) return value(r.home, { op, args, home: true });
        const a = await call(r.dir, { op, args });
        if (!("home" in a)) return a.value;
        // D named this shard (its entry pending for this shard's own reservation): its rows answer, no call to itself.
        return a.home === self ? here(op, args, local, inTx) : value(a.home, { op, args, home: true });
      }
    }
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
        const cmp = (x: unknown, y: unknown) => (x === y ? 0 : x === null || x === undefined ? -1 : y === null || y === undefined ? 1 : (x as never) < (y as never) ? -1 : 1);
        rows.sort((a, b) => sign * cmp(a[col], b[col]));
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

  /** The keys a write sets (§5.1), owned by the row's id: reserved by the shard that commits it (§4.2, RB3-3). */
  function keysOf(model: string, row: Record<string, unknown>, prev?: Record<string, unknown>): Array<{ kind: string; key: string; owner: string }> {
    const out: Array<{ kind: string; key: string; owner: string }> = [];
    for (const spec of h.keys()) {
      if (spec.table !== model) continue;
      const key = keyOf(spec, row);
      if (key !== null && (!prev || keyOf(spec, prev) !== key) && row.id !== undefined && row.id !== null) out.push({ kind: spec.kind, key, owner: String(row.id) });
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

  /** Runs a remote operation here (`Auth.remote`), after checking that it routes here (§4.2: refuses a confused caller). */
  async function serveOp(m: RemoteOp): Promise<{ value: unknown } | { home: number }> {
    if (!base) throw new Error("auth: the router has no adapter yet (Better Auth's options did not resolve)");
    const { inner, names } = base;
    const { op, args } = m;
    const target = classifyOp(n, op, args, names, h.keys());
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
    } else if (target.t !== "shard" || target.shard !== self) {
      throw misrouted(target.t === "shard" ? `its ${target.field} names shard ${target.shard}` : target.t === "local" ? target.why : target.why);
    }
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
    const result = await h.reserve(wanted, () => inner[op](args));
    if (sync && userId) {
      const user = op === "delete" ? before : await sync.read(userId);
      if (user) await sync.written(op as "create" | "update" | "delete", user);
    }
    return { value: result };
  }

  /**
   * Runs one request (a `handle`, an `api()` call, a session lookup or a `remote`): what failed in it, whatever Better
   * Auth caught. `routed.apiKeyShard`: the shard its API keys name (`apiKeyShardOf`).
   */
  async function inRequest<R>(fn: () => Promise<R>, routed: { apiKeyShard?: number | undefined } = {}): Promise<{ value: R; failure: Error | null } | { error: unknown; failure: Error | null }> {
    const r: RouterOutcome = { failure: null, apiKeyShard: routed.apiKeyShard };
    try {
      return { value: await request.run(r, fn), failure: r.failure };
    } catch (error) {
      return { error, failure: r.failure };
    }
  }

  return {
    /**
     * Wraps the inner adapter of one factory build (`adapter.ts`): every operation goes through `route`. `inTx`: the
     * build a transaction runs with. The base build is also what `serve` runs a remote operation with.
     */
    wrap(inner: InnerAdapter, names: FieldNames, inTx: boolean): InnerAdapter {
      if (!inTx) base = { inner, names };
      const out = {} as InnerAdapter;
      for (const op of Object.keys(inner) as AdapterOp[]) out[op] = (args) => route(op, args, inner, names, inTx);
      return out;
    },
    /**
     * Runs one transaction of the adapter (`go` opens it and calls `check` before it lets it commit): a failure recorded
     * inside it rolls it back, and its deferred writes are sent after the commit, before the answer (§4.2). A failed send
     * is `AuthPartialCommit`: the local part stays committed.
     */
    async transaction<R>(go: (check: () => void) => Promise<R>): Promise<R> {
      const t: Tx = { deferred: [], failure: null };
      const result = await tx.run(t, () =>
        go(() => {
          if (t.failure) throw t.failure;
        }),
      );
      for (const d of t.deferred) {
        try {
          await value(d.shard, d.op);
        } catch (e) {
          console.error(`ember: auth ${AUTH_PARTIAL_COMMIT}: a ${d.op.op} of ${d.op.args.modelKey ?? d.op.args.model} on Auth shard ${d.shard}, deferred after the commit on shard ${self}, failed: ${e instanceof Error ? e.message : String(e)}`);
          const r = request.getStore();
          const err = routerError(AUTH_PARTIAL_COMMIT, `a write to Auth shard ${d.shard} failed after shard ${self} committed`);
          if (r) r.failure = err;
          throw err;
        }
      }
      return result;
    },
    inRequest,
    /** `Auth.remote` (§4.2): runs the operation here, or names the key's home; errors as data. */
    async serve(m: RemoteOp): Promise<RemoteAnswer> {
      const out = await inRequest(() => serveOp(m));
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
