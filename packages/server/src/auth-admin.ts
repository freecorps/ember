// `ctx.authAdmin` (#235, docs/design/auth-commands.md §11): an action's reads of Better Auth's tables and its writes,
// answered in the call. This file has the types, the checks and where each call goes; the runtime sends it
// (packages/runtime/src/auth-admin.ts), and the Auth shard decides what the action's shard may do
// (packages/auth/src/command-authority.ts), by the rules of `ctx.authCommands`.
//
// Pure TypeScript, like `auth-commands.ts`.

import { AUTH_COMMAND_DATA_MAX_BYTES, authCommandRoute, authIdBucket, checkWhere, FIELD_NAME, MODEL_NAME, placedBy, utf8Bytes } from "./auth-commands.ts";
import type { AuthCommandModelName, AuthCommandOp, AuthCommandOptions, AuthCommandValue, AuthCommandWhere } from "./auth-commands.ts";
import { EmberError } from "./errors.ts";
import { sha256Hex } from "./sha256.ts";

/** A row as `ctx.authAdmin` answers it: its public fields only, dates as milliseconds. */
export type AuthAdminRow = Record<string, unknown>;

export interface AuthAdminFindOptions {
  /** The fields to answer (default: every public field the shard may see). */
  select?: string[];
}
export interface AuthAdminFindManyOptions extends AuthAdminFindOptions {
  /** At most this many rows: 1 to 1000, default 100. For more, page with `offset` and a `sortBy`. */
  limit?: number;
  /** Rows to skip (default 0). */
  offset?: number;
  sortBy?: { field: string; direction?: "asc" | "desc" };
}
/** `key` as for `ctx.authCommands` (`AuthCommandOptions.key`): the same call again gets the first result, for 31 days. */
export type AuthAdminWriteOptions = Pick<AuthCommandOptions, "key">;

/** The reads of one Better Auth model (`ctx.authAdmin.<model>`). Never a secret field (contracts.md "ctx.authAdmin"). */
export interface AuthAdminReads {
  findOne(where: AuthCommandWhere[], opts?: AuthAdminFindOptions): Promise<AuthAdminRow | null>;
  /** The rows that match (every row, with `[]`), at most `limit` (default 100, at most 1000). */
  findMany(where: AuthCommandWhere[], opts?: AuthAdminFindManyOptions): Promise<AuthAdminRow[]>;
  count(where: AuthCommandWhere[]): Promise<number>;
}

/**
 * The reads and writes of a model an Auth command may write. Each write is one command (§5), applied before the call
 * answers: it returns the command's result, or throws an `EmberError` with its code.
 */
export interface AuthAdminModel extends AuthAdminReads {
  /** The new row (its `id` included). */
  create(data: Record<string, AuthCommandValue>, opts?: AuthAdminWriteOptions): Promise<AuthAdminRow>;
  /** One row, as it is after the update. */
  update(where: AuthCommandWhere[], data: Record<string, AuthCommandValue>, opts?: AuthAdminWriteOptions): Promise<AuthAdminRow>;
  delete(where: AuthCommandWhere[], opts?: AuthAdminWriteOptions): Promise<void>;
  /** By the field that places the model's rows only, as `ctx.authCommands`' (one owner). */
  deleteMany(where: AuthCommandWhere[], opts?: AuthAdminWriteOptions): Promise<{ count: number }>;
}

/** The models `ctx.authAdmin` reads and nothing writes by command: they carry credentials, so only a system shard reads them. */
export type AuthAdminReadModelName =
  | "account" | "verification" | "twoFactor" | "jwks" | "passkey" | "apikey" | "walletAddress" | "ssoProvider" | "deviceCode"
  | "oauthClient" | "oauthAccessToken" | "oauthRefreshToken" | "oauthConsent";

/**
 * `ctx.authAdmin` of an action (§11): Better Auth's tables, read and written with the authority of the shard the action
 * runs in, as `ctx.authCommands`. A call the Auth shard does not answer within 2 s throws `Unavailable`; a write that
 * threw it may still have been applied: send it again under the same `key` (a scheduled action's retry does it by itself).
 */
export type AuthAdmin = { readonly [M in AuthCommandModelName]: AuthAdminModel } & { readonly [M in AuthAdminReadModelName]: AuthAdminReads };

export type AuthReadOp = "findOne" | "findMany" | "count";

/** One read as the Auth shard receives it (`readRows`). */
export interface AuthReadQuery {
  model: string;
  op: AuthReadOp;
  where: AuthCommandWhere[];
  select?: string[];
  limit?: number;
  offset?: number;
  sortBy?: { field: string; direction: "asc" | "desc" };
}

/** `findMany`'s `limit`: its default and the most it takes (a higher one is refused, never cut). */
export const AUTH_READ_LIMIT = 100;
export const AUTH_READ_LIMIT_MAX = 1000;

/** Where a read goes: an Auth shard, or the directory shard of a key. */
export type AuthReadTarget = { shard: number } | { kind: string; key: string };

/**
 * The Auth shard that holds what `where` names (§4.2), so that the read is one call: its owner's, a membership's user's
 * (whose home keeps their memberships), or its key's directory shard. Any shard answers the rest, or refuses it: the
 * source's own, where an organization's rows are. The Auth shard routes the read itself again.
 */
function readTarget(source: string, model: string, where: readonly AuthCommandWhere[], shards: number): AuthReadTarget {
  if (shards === 1) return { shard: 0 };
  const at = (id: string) => ({ shard: authIdBucket(id) % shards });
  if (!where.some((w) => w.connector === "OR")) {
    const by = [...placedBy(model), "id", ...(model === "member" || model === "teamMember" ? ["userId"] : [])];
    for (const f of by) {
      const w = where.find((c) => c.field === f && (c.operator ?? "eq") === "eq" && typeof c.value === "string" && c.value !== "");
      if (w) return at(w.value as string);
    }
    const route = authCommandRoute(model, "update", where, null);
    if (route.rule === "key") return { kind: route.kind, key: route.key };
  }
  return at(source.slice(source.indexOf(":") + 1));
}

const bad = (why: string) => new EmberError("ValidationError", `authAdmin: ${why}`);
const checkField = (f: unknown, what: string): string => {
  if (typeof f !== "string" || !FIELD_NAME.test(f)) throw bad(`${what} needs a field name`);
  return f;
};

/** Checks one read and says where it goes at `shards` Auth shards. Throws ValidationError. */
export function prepareAuthRead(source: string, model: string, op: AuthReadOp, where: unknown, opts: AuthAdminFindManyOptions | undefined, shards = 1): { query: AuthReadQuery; target: AuthReadTarget } {
  if (!MODEL_NAME.test(model)) throw bad(`${JSON.stringify(model)} is not a model name`);
  const w = Array.isArray(where) && where.length === 0 && op !== "findOne" ? [] : checkWhere(where, op);
  if (utf8Bytes(JSON.stringify(w)) > AUTH_COMMAND_DATA_MAX_BYTES) throw bad(`a read's where is at most ${AUTH_COMMAND_DATA_MAX_BYTES} bytes: split its list`);
  const o: unknown = opts ?? {};
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw bad("options must be an object");
  const { select, limit = AUTH_READ_LIMIT, offset = 0, sortBy } = o as Record<string, unknown>;
  const takes = op === "findMany" ? ["select", "limit", "offset", "sortBy"] : op === "findOne" ? ["select"] : [];
  const unknown = Object.entries(o).find(([k, x]) => x !== undefined && !takes.includes(k));
  if (unknown) throw bad(`${op} does not take ${unknown[0]} (it takes ${takes.join(", ") || "no options"})`);
  const query: AuthReadQuery = { model, op, where: w };
  if (select !== undefined) {
    if (!Array.isArray(select) || select.length === 0 || select.length > 100) throw bad("select is a list of 1 to 100 fields");
    query.select = select.map((f, i) => checkField(f, `select[${i}]`));
  }
  if (op === "findMany") {
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > AUTH_READ_LIMIT_MAX) throw bad(`limit is an integer from 1 to ${AUTH_READ_LIMIT_MAX}: page with offset and sortBy for more`);
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw bad("offset is an integer from 0");
    query.limit = limit as number;
    if (offset) query.offset = offset as number;
    if (sortBy !== undefined) {
      const s = sortBy as { field?: unknown; direction?: unknown } | null;
      if (typeof s !== "object" || s === null || (s.direction !== undefined && s.direction !== "asc" && s.direction !== "desc")) throw bad('sortBy is { field, direction?: "asc" | "desc" }');
      query.sortBy = { field: checkField(s.field, "sortBy"), direction: s.direction ?? "asc" };
    }
  }
  return { query, target: readTarget(source, model, w, shards) };
}

/**
 * Which write of a job's run this is, but for how many like it came before (§11): the model, the operation and, except for a
 * create, the `where`, spelled one way. A run that skips what the last one did then never takes another row's result.
 */
export const authJobWrite = (model: string, op: AuthCommandOp, where: readonly AuthCommandWhere[]): string =>
  JSON.stringify([model, op, ...(op === "create" ? [] : [where.map((w) => [w.field, w.operator ?? "eq", w.connector ?? "AND", w.value])])]);

/**
 * The ids of a write made by a job's run (§11): from the job, the write (`authJobWrite`) and how many of the same the run
 * made before it, so the job's next run sends the same ids and gets the first run's results. The Auth shard refuses a
 * next run whose write of the same id has other content (`CommandKeyReused`).
 */
export function authJobIds(source: string, job: string, write: string, ordinal: number): { id: string; rowId: string } {
  const of = JSON.stringify([source, job, write, ordinal]);
  return { id: sha256Hex(`ember.authAdmin.id\n${of}`).slice(0, 32), rowId: sha256Hex(`ember.authAdmin.rowId\n${of}`).slice(0, 32) };
}

/**
 * `ctx.runAction(fn, args)` for an official component that retries an action itself, each attempt in a new job (workpool,
 * workflows): `runKey` is what the attempts have in common, in place of the job's id.
 */
export const runActionAs = (ctx: { runAction: unknown }, fn: unknown, args: unknown, runKey: string): Promise<unknown> =>
  (ctx.runAction as (fn: unknown, args: unknown, o: { runKey: string }) => Promise<unknown>)(fn, args, { runKey });

/** What sends the calls (the runtime's action runner). */
export interface AuthAdminHost {
  read(model: string, op: AuthReadOp, where: unknown, opts: AuthAdminFindManyOptions | undefined): Promise<unknown>;
  write(model: string, op: AuthCommandOp, where: unknown, data: unknown, opts: AuthAdminWriteOptions | undefined): Promise<unknown>;
}

/** `ctx.authAdmin`: any model name (the Auth shard refuses what the source may not touch). `hostOf` runs on the first call. */
export function authAdminCtx(hostOf: () => AuthAdminHost): AuthAdmin {
  let host: AuthAdminHost | undefined;
  const h = () => (host ??= hostOf());
  // Async, so that a refused call rejects like any other.
  const modelApi = (m: string): AuthAdminModel => ({
    findOne: async (where, opts) => (await h().read(m, "findOne", where, opts)) as AuthAdminRow | null,
    findMany: async (where, opts) => (await h().read(m, "findMany", where, opts)) as AuthAdminRow[],
    count: async (where) => (await h().read(m, "count", where, undefined)) as number,
    create: async (data, opts) => (await h().write(m, "create", undefined, data, opts)) as AuthAdminRow,
    update: async (where, data, opts) => (await h().write(m, "update", where, data, opts)) as AuthAdminRow,
    delete: async (where, opts) => void (await h().write(m, "delete", where, undefined, opts)),
    deleteMany: async (where, opts) => (await h().write(m, "deleteMany", where, undefined, opts)) as { count: number },
  });
  return new Proxy({} as AuthAdmin, {
    get: (_t, prop) => (typeof prop !== "string" || prop === "then" || prop === "toJSON" ? undefined : modelApi(prop)),
  });
}
