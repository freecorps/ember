// Auth commands, the app shard's side (#235, docs/design/auth-commands.md §2, §4.1, §4.2, §6.3): `ctx.authCommands`
// writes one row to `_ember_auth_commands` in the mutation's own transaction and returns the command's id. The
// runtime's Shard alarm sends the rows to the Auth DO (packages/runtime/src/auth-commands.ts), which applies them once
// (packages/auth/src/commands.ts) and answers; the alarm records the answers and schedules each `onComplete`.
//
// Pure TypeScript: the engine runs it in workerd, browsers and React Native alike (no Cloudflare or Node API).

import { v } from "@freecorps/ember-values";
import type { FunctionReference, JSONValue } from "@freecorps/ember-values";
import { canonicalJson } from "./canonical-json.ts";
import { EmberError } from "./errors.ts";
import { sha256Hex } from "./sha256.ts";

/** A JSON value, as a command's `where` and `data` carry them to Better Auth (no `undefined`, no bigint or bytes). */
export type AuthCommandValue = string | number | boolean | null | AuthCommandValue[] | { [k: string]: AuthCommandValue };

/** One clause of a command's `where`: Better Auth's `Where`. */
export interface AuthCommandWhere {
  field: string;
  value: AuthCommandValue;
  operator?: "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "not_in" | "contains" | "starts_with" | "ends_with";
  connector?: "AND" | "OR";
}

export interface AuthCommandOptions {
  /**
   * An internal mutation of this app that runs once in this shard with the command's result (`authCommandResult`,
   * §6.1). Without it the command is fire-and-forget: a failure is logged (`AuthCommandFailed`) and counted.
   */
  onComplete?: FunctionReference<"mutation", "internal"> | string;
  /**
   * Replaces the random id with `sha256(source ‖ key)` (§6.3): the app's re-issues of "the same" command get one effect
   * and the first result. A key names one command: reused for other content (dates aside), it is refused with
   * `CommandKeyReused` where the first one is still pending or its result still kept. **For 31 days only**: the Auth DO forgets a result 31 days after it wrote it, and a re-issue
   * after that runs again. For a "once ever", keep your own row. At most 128 characters.
   */
  key?: string;
}

/**
 * The commands of one Better Auth model (`ctx.authCommands.<model>`, §2). Synchronous: they write a row, nothing else. At
 * `ember.shards` > 1 a command that names no single owner (§4.2) throws `CommandNotRoutable`.
 */
export interface AuthCommandModel {
  /** Creates a row. `rowId` is the new row's id, drawn now, so later commands of this mutation can name it. */
  create(data: Record<string, AuthCommandValue>, opts?: AuthCommandOptions): { id: string; rowId: string };
  /** Better Auth's `updateOne`: one row, by a routable `where` (§4.2). */
  update(where: AuthCommandWhere[], data: Record<string, AuthCommandValue>, opts?: AuthCommandOptions): { id: string };
  /** Better Auth's `deleteOne`. */
  delete(where: AuthCommandWhere[], opts?: AuthCommandOptions): { id: string };
  /** Better Auth's `deleteMany`, by the field that places the model's rows only (`userId`, `organizationId`, `teamId`, `referenceId`): one owner (§8). */
  deleteMany(where: AuthCommandWhere[], opts?: AuthCommandOptions): { id: string };
}

/** The Better Auth models a command names (§7.3). */
export type AuthCommandModelName = "user" | "session" | "organization" | "member" | "invitation" | "team" | "teamMember" | "organizationRole" | "subscription";

/** `ctx.authCommands` of a mutation (§2): writes to Better Auth's tables, applied once on the Auth DO after the commit. */
export type AuthCommands = { readonly [M in AuthCommandModelName]: AuthCommandModel };

/** What `onComplete` runs with (§6.1). */
export type AuthCommandResult =
  | { id: string; ok: true; result?: unknown; error?: undefined }
  | { id: string; ok: false; error: { code: string; message: string }; result?: undefined };

/** The `args` validator of an `onComplete` mutation: `{ id, ok, error?: { code, message }, result? }` (§6.1). */
export const authCommandResult = {
  id: v.string(),
  ok: v.boolean(),
  error: v.optional(v.object({ code: v.string(), message: v.string() })),
  result: v.optional(v.any()),
};

/** A session as a session event shows it (`ember.replicate.events.session`): never its token. Times are ms since epoch. */
const authSession = v.object({
  id: v.string(),
  userId: v.string(),
  createdAt: v.number(),
  expiresAt: v.number(),
  ipAddress: v.nullable(v.string()),
  userAgent: v.nullable(v.string()),
  activeOrganizationId: v.nullable(v.string()),
  activeTeamId: v.nullable(v.string()),
});

/**
 * The `args` validator of the internal mutation that gets session events (`events.session.fn`, auth-commands.md §9):
 * - `create`, `update`, `delete`: `session`, as it is after the write (a delete: as it was);
 * - `sessionsResync`: `sessions`, all the user has on this shard now, in place of events that were lost (`reason`: `gap` or
 *   `restore`). Replace what you hold of the user with it. `truncated`: not all of them (the latest to
 *   expire of more than 500), so add these and drop none;
 * - `userGone`: the user was deleted. Their last event.
 */
export const authSessionEvent = {
  kind: v.union(v.literal("create"), v.literal("update"), v.literal("delete"), v.literal("sessionsResync"), v.literal("userGone")),
  userId: v.string(),
  session: v.optional(authSession),
  sessions: v.optional(v.array(authSession)),
  reason: v.optional(v.union(v.literal("gap"), v.literal("restore"))),
  truncated: v.optional(v.boolean()),
};

export type AuthCommandOp = "create" | "update" | "delete" | "deleteMany";
const OPS: ReadonlySet<string> = new Set<AuthCommandOp>(["create", "update", "delete", "deleteMany"]);
const OPERATORS: ReadonlySet<string> = new Set(["eq", "ne", "lt", "lte", "gt", "gte", "in", "not_in", "contains", "starts_with", "ends_with"]);

/** A command's `data`, and its `where`, at most (UTF-8 bytes of the JSON of each, §4.1). */
export const AUTH_COMMAND_DATA_MAX_BYTES = 64 * 1024;
/** `opts.key`, at most (characters, §2). */
export const AUTH_COMMAND_KEY_MAX = 128;
const WHERE_MAX = 16;
export const MODEL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const AUTH_COMMANDS_TABLE = "_ember_auth_commands";

/**
 * The app shard's command tables (§4.1), created by the first command a shard writes (`IF NOT EXISTS`, in that
 * mutation's transaction) and read by the runtime's alarm. `_ember_auth_commands` holds the commands, one FIFO per
 * (this shard, Auth shard) pair by `seq`; its columns are §4.1's, `bid` and `not_held` `TEXT` (a bid is 32 hex digits,
 * compared as a string: as `INTEGER` an all-digit one would read back as a REAL). `_ember_auth_cmd_pairs` holds each
 * pair's call backoff and how long its head has been failing (the `stuckAuthCommands` report, §4.3).
 */
export const AUTH_COMMANDS_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_commands" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "id" TEXT NOT NULL UNIQUE, "target" INTEGER NULL, "key_kind" TEXT NULL, "key" TEXT NULL, "model" TEXT NOT NULL, "op" TEXT NOT NULL, "where" TEXT NOT NULL, "data" TEXT NOT NULL, "on_complete" TEXT NULL, "created_at" INTEGER NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, "next_at" INTEGER NOT NULL DEFAULT 0, "retry_since" INTEGER NULL, "bid" TEXT NULL, "not_held" TEXT NULL) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_commands_pair" ON "_ember_auth_commands" ("target", "seq")`,
  `CREATE TABLE IF NOT EXISTS "_ember_auth_cmd_pairs" ("target" INTEGER PRIMARY KEY, "attempts" INTEGER NOT NULL DEFAULT 0, "next_at" INTEGER NOT NULL DEFAULT 0, "failing_since" INTEGER NULL, "error" TEXT NULL) STRICT`,
];

export const AUTH_COMMAND_INSERT_SQL =
  `INSERT INTO "_ember_auth_commands" ("id", "target", "key_kind", "key", "model", "op", "where", "data", "on_complete", "created_at", "attempts", "next_at") ` +
  `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT ("id") DO NOTHING`;
export const AUTH_COMMAND_PENDING_SQL = `SELECT "model", "op", "where", "data" FROM "_ember_auth_commands" WHERE "id" = ?`;

/** A time as a command carries one: ms since 1973 or later, or an ISO string. */
const looksLikeDate = (x: unknown): boolean => (typeof x === "number" ? x >= 1e11 : typeof x === "string" && /^\d{4}-\d\d-\d\dT\d\d:/.test(x));
/**
 * What a pending command does, to tell a re-issue under its `opts.key` from another command (§6.3). A re-issue draws its
 * dates again, so they are left out; this shard does not know the fields' types, so by their look (the Auth shard, which
 * does, compares the rest once the command is answered).
 */
export function authCommandContent(c: { model: unknown; op: unknown; where: unknown; data: unknown }): string {
  const undated = (json: unknown): JSONValue => JSON.parse(String(json), (_k, x: unknown) => (looksLikeDate(x) ? "(date)" : x)) as JSONValue;
  return canonicalJson([String(c.model), String(c.op), undated(c.where), undated(c.data)]);
}

/**
 * How a command reaches its Auth shard (§4.2, auth-sharding.md §4.1's owner rule): by a tagged id (`owner`), as a new
 * root, by a directory key (`kind` as the directory names it), or not at all. At N = 1 every command targets shard 0 and
 * this only decides the dev-time warning (rule 4).
 */
export type AuthCommandRoute =
  | { rule: "tag"; field: string; owner: string }
  | { rule: "root" }
  | { rule: "key"; kind: string; key: string }
  | { rule: "none"; why: string };

/** The directory keys a `where` may name (§4.2 rule 3): model, then field, then the directory's kind. */
const DIRECTORY_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  user: { email: "email", stripeCustomerId: "stripeCustomer" },
  organization: { slug: "slug" },
  subscription: { stripeSubscriptionId: "stripeSubscription" },
};
/**
 * The field that places a model's rows (§4.2 rule 1; auth-sharding.md §2.3): what a create must name, and what
 * `deleteMany` may (one owner, one shard: §2, §8). A `teamMember`'s is its `teamId`: its team carries its organization's
 * tag, its user's names another shard. A model of the app's plugins: the first of the owner rule's fields it names.
 */
const PLACED_BY: Readonly<Record<string, readonly string[]>> = {
  session: ["userId"],
  member: ["organizationId"],
  invitation: ["organizationId"],
  team: ["organizationId"],
  organizationRole: ["organizationId"],
  teamMember: ["teamId"],
  subscription: ["referenceId"],
  user: [],
  organization: [],
};
export const placedBy = (model: string): readonly string[] => (Object.hasOwn(PLACED_BY, model) ? PLACED_BY[model]! : ["organizationId", "referenceId", "userId"]);

/**
 * Tagged ids (auth-sharding.md §2.2, `packages/auth/src/routing.ts`, which this package cannot import: a test there
 * holds the two equal): 33 characters, `e` + the bucket in 3 base-36 digits + 29 more; the shard is the bucket mod N.
 */
export const AUTH_ID_BUCKETS = 4096;
const TAGGED = /^e([0-9a-z]{3}).{29}$/s;
/** The bucket of a tagged id; 0 for any other (legacy ids live on shard 0). */
export function authIdBucket(id: string): number {
  const m = TAGGED.exec(id);
  const v = m ? parseInt(m[1]!, 36) : 0;
  return v < AUTH_ID_BUCKETS ? v : 0;
}
/** `hex` (32 hex digits) as an id in `bucket`: 116 of its random bits after the tag. */
export const taggedAuthId = (bucket: number, hex: string): string => `e${bucket.toString(36).padStart(3, "0")}${hex.slice(0, 29)}`;
/** A root create's bucket (§4.2 rule 2), from bits of `hex` its id does not carry otherwise. */
const rootBucket = (hex: string): number => parseInt(hex.slice(29, 32), 16);

const eqString = (w: AuthCommandWhere, field: string): boolean => w.field === field && (w.operator ?? "eq") === "eq" && typeof w.value === "string" && w.value !== "";

/** §4.2's rules, in order. A `where` joined by `OR` names no single owner (rule 4). */
export function authCommandRoute(model: string, op: AuthCommandOp, where: readonly AuthCommandWhere[], data: Readonly<Record<string, AuthCommandValue>> | null): AuthCommandRoute {
  if (op === "create") {
    if (model === "user" || model === "organization") return { rule: "root" };
    for (const field of placedBy(model)) {
      const owner = data?.[field];
      if (typeof owner === "string" && owner !== "") return { rule: "tag", field, owner };
    }
    return { rule: "none", why: `a ${model} create names no placement field (${placedBy(model).join(", ")})` };
  }
  if (where.some((w) => w.connector === "OR")) return { rule: "none", why: "a where joined by OR names no single owner" };
  const tags = ["id", ...placedBy(model)].flatMap((f) => where.filter((w) => eqString(w, f)));
  // Two owners in one `where` (`id` of one shard, `organizationId` of another) match no row anywhere.
  if (new Set(tags.map((w) => authIdBucket(w.value as string))).size > 1) return { rule: "none", why: `a where by ${tags.map((w) => w.field).join(" and ")} names two owners` };
  if (op === "deleteMany") {
    const w = tags.find((t) => t.field !== "id");
    if (w) return { rule: "tag", field: w.field, owner: w.value as string };
    return { rule: "none", why: placedBy(model).length ? `deleteMany of ${model} rows names one owner only by ${placedBy(model).join(", ")}` : `${model} rows have no owner to delete them by: delete them one at a time` };
  }
  const byId = tags.find((w) => w.field === "id");
  if (byId) return { rule: "tag", field: "id", owner: byId.value as string };
  for (const [field, kind] of Object.entries(Object.hasOwn(DIRECTORY_KEYS, model) ? DIRECTORY_KEYS[model]! : {})) {
    const w = where.find((c) => eqString(c, field));
    // The key as Better Auth stores it, and so as the directory holds it: an email in lower case.
    if (w) return { rule: "key", kind, key: kind === "email" ? (w.value as string).toLowerCase() : (w.value as string) };
  }
  const keys = Object.keys(Object.hasOwn(DIRECTORY_KEYS, model) ? DIRECTORY_KEYS[model]! : {});
  return { rule: "none", why: `a ${model} ${op} by ${where.map((w) => w.field).join(", ") || "nothing"} names no single row's shard: name it by ${["id", ...keys].join(" or ")}` };
}

/** Throws ValidationError unless `x` is a JSON value (finite numbers, plain objects and arrays). */
function checkJson(x: unknown, path: string, depth = 0): void {
  if (depth > 32) throw new EmberError("ValidationError", `authCommands: ${path} is nested too deeply`);
  if (x === null || typeof x === "string" || typeof x === "boolean") return;
  if (typeof x === "number") {
    if (!Number.isFinite(x)) throw new EmberError("ValidationError", `authCommands: ${path} is not a finite number`);
    return;
  }
  if (Array.isArray(x)) {
    x.forEach((e, i) => checkJson(e, `${path}[${i}]`, depth + 1));
    return;
  }
  if (typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype) {
    for (const [k, e] of Object.entries(x)) {
      if (e === undefined) continue;
      checkJson(e, `${path}.${k}`, depth + 1);
    }
    return;
  }
  throw new EmberError("ValidationError", `authCommands: ${path} is not a JSON value (${x === undefined ? "undefined" : typeof x})`);
}

export function checkWhere(where: unknown, op: string): AuthCommandWhere[] {
  if (!Array.isArray(where) || where.length === 0 || where.length > WHERE_MAX) {
    throw new EmberError("ValidationError", `authCommands: ${op} needs a where of 1 to ${WHERE_MAX} clauses ([{ field, value }])`);
  }
  return where.map((w: unknown, i) => {
    const c = w as Partial<AuthCommandWhere> | null;
    if (!c || typeof c !== "object" || typeof c.field !== "string" || !FIELD_NAME.test(c.field)) throw new EmberError("ValidationError", `authCommands: where[${i}] needs a field name`);
    if (c.operator !== undefined && !OPERATORS.has(c.operator)) throw new EmberError("ValidationError", `authCommands: where[${i}].operator ${JSON.stringify(c.operator)} is not one of Better Auth's`);
    if (c.connector !== undefined && c.connector !== "AND" && c.connector !== "OR") throw new EmberError("ValidationError", `authCommands: where[${i}].connector must be AND or OR`);
    if (c.value === undefined) throw new EmberError("ValidationError", `authCommands: where[${i}] needs a value`);
    checkJson(c.value, `where[${i}].value`);
    return { field: c.field, value: c.value, ...(c.operator ? { operator: c.operator } : {}), ...(c.connector ? { connector: c.connector } : {}) };
  });
}

function checkData(data: unknown, op: AuthCommandOp): Record<string, AuthCommandValue> {
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.getPrototypeOf(data) !== Object.prototype) {
    throw new EmberError("ValidationError", `authCommands: ${op} needs its data as a plain object`);
  }
  const out: Record<string, AuthCommandValue> = {};
  for (const [k, x] of Object.entries(data as Record<string, unknown>)) {
    if (x === undefined) continue;
    if (!FIELD_NAME.test(k)) throw new EmberError("ValidationError", `authCommands: data field ${JSON.stringify(k)} is not a field name`);
    checkJson(x, `data.${k}`);
    out[k] = x as AuthCommandValue;
  }
  if (op === "update" && !Object.keys(out).length) throw new EmberError("ValidationError", "authCommands: update needs at least one field to set");
  if (op === "create" && "id" in out) throw new EmberError("ValidationError", "authCommands: a create draws its row's id itself (the rowId it returns): leave id out of data");
  return out;
}

const UTF8 = new TextEncoder();
/** The UTF-8 bytes of a command's JSON. */
export const utf8Bytes = (s: string): number => UTF8.encode(s).byteLength;

/** 128 random bits as 32 hex digits (`crypto.getRandomValues`: workerd, browsers, React Native and Node). */
export function randomCommandId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

/**
 * A command's id and a create's `rowId` (§4.1, §6.3): 128 random bits each, or, with `opts.key`, both from
 * `sha256(source ‖ key)` (each with its own label), so a re-issue names the same command and the same row. 32 hex
 * digits, a valid Better Auth id; at N > 1 `prepareAuthCommand` puts the `rowId` in its home's bucket.
 */
export function authCommandIds(source: string, key: string | undefined): { id: string; rowId: string } {
  if (key === undefined) return { id: randomCommandId(), rowId: randomCommandId() };
  return { id: sha256Hex(`ember.authCommand.id\n${source}\n${key}`).slice(0, 32), rowId: sha256Hex(`ember.authCommand.rowId\n${source}\n${key}`).slice(0, 32) };
}

/** A command checked and ready for `AUTH_COMMAND_INSERT_SQL`. */
export interface PreparedAuthCommand {
  id: string;
  rowId: string | undefined;
  model: string;
  op: AuthCommandOp;
  where: AuthCommandWhere[];
  data: Record<string, AuthCommandValue>;
  key: string | undefined;
  route: AuthCommandRoute;
  /** The Auth shard, or null until the alarm resolves the route's directory key (§4.2). */
  target: number | null;
  /** `where` and `data` as stored (JSON). */
  whereJson: string;
  dataJson: string;
  /** The UTF-8 bytes of both. */
  bytes: number;
}

/**
 * §4.2: the Auth shard of a routed command at `shards` Auth shards, and a create's `rowId` in the bucket that shard
 * holds: its owner's (its row lives with its owner), or, a root, one of its own (so its home is random, and the same for
 * a re-issue under one `opts.key`). At N = 1 every command goes to shard 0 and ids stay untagged.
 */
function placeCommand(route: AuthCommandRoute, shards: number, rowId: string): { target: number | null; rowId: string } {
  if (shards === 1) return { target: 0, rowId };
  if (route.rule === "key" || route.rule === "none") return { target: null, rowId };
  const bucket = route.rule === "tag" ? authIdBucket(route.owner) : rootBucket(rowId);
  return { target: bucket % shards, rowId: taggedAuthId(bucket, rowId) };
}

/**
 * Checks one call of `ctx.authCommands.<model>.<op>`, draws its ids and routes it at `shards` Auth shards (§2, §4.1,
 * §4.2). Throws ValidationError, and at N > 1 CommandNotRoutable for a command that names no single owner (rule 4), or
 * for an update that gives its row an owner on another shard: a row never moves (the Auth shard checks the others).
 * `unkeyed`: the ids of a call without `opts.key`, from its checked `where` (default: random).
 */
export function prepareAuthCommand(source: string, model: string, op: AuthCommandOp, where: unknown, data: unknown, opts: AuthCommandOptions | undefined, shards = 1, unkeyed?: (where: AuthCommandWhere[]) => { id: string; rowId: string }): PreparedAuthCommand {
  if (!MODEL_NAME.test(model)) throw new EmberError("ValidationError", `authCommands: ${JSON.stringify(model)} is not a model name`);
  if (!OPS.has(op)) throw new EmberError("ValidationError", `authCommands: unknown operation ${op}`);
  if (opts !== undefined && (opts === null || typeof opts !== "object")) throw new EmberError("ValidationError", "authCommands: options must be an object ({ onComplete?, key? })");
  const key = opts?.key;
  if (key !== undefined && (typeof key !== "string" || key.length === 0 || key.length > AUTH_COMMAND_KEY_MAX)) {
    throw new EmberError("ValidationError", `authCommands: opts.key must be a string of 1 to ${AUTH_COMMAND_KEY_MAX} characters`);
  }
  // The key's hash is bound to the source (§6.3): two shards hashing the same key without it would share one id.
  if (key !== undefined && !source) throw new EmberError("InvalidFunction", "authCommands: opts.key needs the shard's name, which this shard does not know yet");
  const w = op === "create" ? [] : checkWhere(where, op);
  const d = op === "create" || op === "update" ? checkData(data, op) : {};
  const route = authCommandRoute(model, op, w, op === "create" ? d : null);
  if (route.rule === "none" && shards > 1) throw new EmberError("CommandNotRoutable", `authCommands.${model}.${op}: ${route.why} (docs/design/auth-commands.md §4.2)`);
  const drawn = key === undefined && unkeyed ? unkeyed(w) : authCommandIds(source, key);
  const { target, rowId } = placeCommand(route, shards, drawn.rowId);
  if (op === "update" && target !== null) {
    const field = placedBy(model)[0];
    const owner = field === undefined ? undefined : d[field];
    if (typeof owner === "string" && owner !== "" && authIdBucket(owner) % shards !== target) {
      throw new EmberError("CommandNotRoutable", `authCommands.${model}.update: the new ${field} is on another Auth shard than the row, which cannot move: create a row there and delete this one (docs/design/auth-commands.md §4.2)`);
    }
  }
  const ids = { id: drawn.id, rowId };
  const stored = op === "create" ? { ...d, id: ids.rowId } : d;
  const dataJson = JSON.stringify(stored);
  const whereJson = JSON.stringify(w);
  const dataBytes = utf8Bytes(dataJson);
  const whereBytes = utf8Bytes(whereJson);
  for (const [what, n] of [["data", dataBytes], ["where", whereBytes]] as const) {
    if (n > AUTH_COMMAND_DATA_MAX_BYTES) throw new EmberError("ValidationError", `authCommands: a command's ${what} is at most ${AUTH_COMMAND_DATA_MAX_BYTES} bytes`);
  }
  return {
    id: ids.id,
    rowId: op === "create" ? ids.rowId : undefined,
    model,
    op,
    where: w,
    data: stored,
    key,
    route,
    target,
    whereJson,
    dataJson,
    bytes: dataBytes + whereBytes,
  };
}

/** What `ctx.authCommands` needs from the mutation running it. */
export interface AuthCommandsHost {
  /** The source shard's name: the key hash's `source` (§6.3); the runtime sends its own name with the rows (§4.3). */
  source: string;
  /** The mutation's `now`: the command's issuance time (`created_at`, §5.2). */
  now: number;
  /** Auth shards (`ember.shards`; default 1): a command is routed at insert (§4.2). */
  shards?: number;
  /** The absolute name of `onComplete`, checked to be a mutation of this app; throws otherwise. */
  resolveOnComplete(ref: unknown): string;
  /** Writes the row in the mutation's transaction (and counts it). */
  insert(c: PreparedAuthCommand, onComplete: string | null): void;
  /** Rule 4 at N = 1 (§4.2): a dev-time warning, the command still runs (at N > 1 it throws). */
  warnNotRoutable(c: PreparedAuthCommand, why: string): void;
}

/**
 * `ctx.authCommands` for one mutation: `ctx.authCommands.<model>.<op>(…)`, any model name (the Auth DO refuses what a
 * source may not write). `hostOf` runs on the first call, and each model's object is made on first use: a mutation
 * that issues no command pays for the Proxy alone.
 */
export function authCommandsCtx(hostOf: () => AuthCommandsHost): AuthCommands {
  let models: Map<string, AuthCommandModel> | undefined;
  let h: AuthCommandsHost | undefined;
  const issue = (model: string, op: AuthCommandOp, where: unknown, data: unknown, opts: AuthCommandOptions | undefined) => {
    const host = (h ??= hostOf());
    const c = prepareAuthCommand(host.source, model, op, where, data, opts, host.shards);
    const onComplete = opts?.onComplete === undefined ? null : host.resolveOnComplete(opts.onComplete);
    if (c.route.rule === "none") host.warnNotRoutable(c, c.route.why);
    host.insert(c, onComplete);
    return c;
  };
  const modelApi = (model: string): AuthCommandModel => ({
    create: (data, opts) => {
      const c = issue(model, "create", undefined, data, opts);
      return { id: c.id, rowId: c.rowId! };
    },
    update: (where, data, opts) => ({ id: issue(model, "update", where, data, opts).id }),
    delete: (where, opts) => ({ id: issue(model, "delete", where, undefined, opts).id }),
    deleteMany: (where, opts) => ({ id: issue(model, "deleteMany", where, undefined, opts).id }),
  });
  return new Proxy({} as AuthCommands, {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      let m = (models ??= new Map()).get(prop);
      if (!m) models.set(prop, (m = modelApi(prop)));
      return m;
    },
  });
}

/**
 * `ctx.authCommands` where commands are not written (§2): a component function in v1 throws; a local run of a mutation
 * (offline, optimistic) records nothing and returns placeholder ids, since the server's run writes the command.
 */
export function unavailableAuthCommands(why: string): AuthCommands {
  return new Proxy({} as AuthCommands, {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      throw new EmberError("InvalidFunction", `ctx.authCommands is not available ${why}`);
    },
  });
}

/** A local run's `ctx.authCommands` (§2): checks the call, records nothing, answers placeholder ids. */
export function localAuthCommands(): AuthCommands {
  return authCommandsCtx(() => ({
    source: "local",
    now: 0,
    resolveOnComplete: () => "",
    insert: () => {},
    warnNotRoutable: () => {},
  }));
}
