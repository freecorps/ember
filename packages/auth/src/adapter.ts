/**
 * Better Auth database adapter for Durable Object SQLite (`ctx.storage.sql`).
 *
 * Built on `createAdapterFactory` so Better Auth handles id generation,
 * defaults, field renames, Date/boolean/JSON/array (de)serialization and the
 * join planning. We only translate the resulting CleanedWhere/JoinConfig into
 * SQL.
 *
 * The executor is abstract so the same adapter can run:
 *   - inside the DO (production): `exec` = ctx.storage.sql.exec, synchronous
 *   - from a test harness: `exec` = RPC/runInDurableObject (async)
 */
import { createAdapterFactory, type DBAdapterDebugLogOption } from "@better-auth/core/db/adapter";
import type { CleanedWhere, CustomAdapter, JoinConfig } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions } from "better-auth";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { APIError } from "better-auth/api";
import { getAuthTables } from "better-auth/db";
import { SSO_PROVIDER_ID_IN_USE, tableSpecs, usesNumericIds } from "./ddl.ts";
import { organizationRefusal, signInAsMember } from "./one-member.ts";
import { notRoutable } from "./routing.ts";
import type { InnerAdapter, Router } from "./shards/router.ts";

export type SqlValue = string | number | null | ArrayBuffer;
export type ExecResult = {
  rows: Record<string, unknown>[];
  rowsWritten: number;
  /** SQLite's `changes()` right after the statement (rows it changed itself: no cascades, triggers or indexes). */
  changes?: number;
};
/**
 * A guard trigger's refusal, as Better Auth's endpoints answer it; any other error is rethrown as is.
 * - `organizationGuardDDL` (#611, #605): a second `member` row for a person, a `team` moved to another organization.
 * - `ssoGuardDDL` (#408): an `ssoProvider` row whose providerId accounts still use. Answered as `/sso/register`
 *   answers a providerId that another provider row holds (422), with its own code.
 */
function guardRefusal(e: unknown): never {
  organizationRefusal(e);
  if (e instanceof Error && e.message.includes(SSO_PROVIDER_ID_IN_USE)) {
    throw new APIError("UNPROCESSABLE_ENTITY", { code: SSO_PROVIDER_ID_IN_USE, message: "This providerId is still used by linked accounts or by another sign-in method; choose another providerId" });
  }
  throw e;
}

export interface SqlExecutor {
  /** `o.changes`: also answer `changes` (only asked of an executor with `reportsChanges`). */
  exec(query: string, params: SqlValue[], o?: { changes?: boolean }): ExecResult | Promise<ExecResult>;
  /**
   * The executor answers `changes` when asked, read in the same synchronous step as the statement (no other statement
   * can run in between). Without it `updateMany` and `deleteMany` count with `RETURNING rowid`.
   */
  reportsChanges?: boolean;
  /**
   * Run `fn` atomically. `fn` receives an executor bound to the transaction.
   * If omitted, Better Auth runs "transactions" sequentially without rollback.
   */
  transaction?: (<R>(fn: (tx: SqlExecutor) => Promise<R>) => Promise<R>) | undefined;
}

/** Wrap a DO `SqlStorage` (ctx.storage.sql) as an executor. */
export const sqlStorageExecutor = (
  sql: SqlStorage,
  transaction?: SqlExecutor["transaction"],
): SqlExecutor => ({
  exec(query, params, o) {
    const cursor = sql.exec(query, ...params);
    const rows = cursor.toArray() as Record<string, unknown>[];
    if (!o?.changes) return { rows, rowsWritten: cursor.rowsWritten };
    return { rows, rowsWritten: cursor.rowsWritten, changes: Number(sql.exec("SELECT changes() AS n").one().n) };
  },
  reportsChanges: true,
  transaction,
});


export type DOSqliteAdapterConfig = {
  debugLogs?: DBAdapterDebugLogOption;
  /** After every `create`, with the physical table and the row it inserted (the Auth DO: `noteJwksRowid`, #298). */
  onCreate?: (table: string, row: Record<string, unknown>) => void;
  /**
   * A row `create` inserts without an id (`generateId: "serial"`) into this physical table gets a rowid above the
   * number answered (`null`: SQLite's own, the highest plus one). The Auth DO: the highest id that was deleted, so no
   * id is given twice (`idFloor`, and `jwksRowidFloor` for a kid that an emergency rotation deleted, #217).
   */
  rowidFloor?: (table: string) => number | null;
  /** What a `create` and a delete wait for (the Auth DO: until its boot can answer `rowidFloor` and sees each delete); undefined: nothing. */
  ready?: () => Promise<void> | undefined;
  /**
   * The Auth DO's placement at N > 1 (`shards/placement.ts`, #217 c1); absent: none of it. `generateId` is the
   * factory's `customIdGenerator`, so Better Auth's options keep no `advanced.database.generateId` and its paths gated
   * on that option behave as at N = 1. `aroundCreate` runs each create of every adapter the factory makes (base and
   * per transaction) inside the row's placement scope, before the factory draws its id; it may re-draw an id Better
   * Auth drew outside the scope.
   */
  placement?: {
    generateId: (o: { model: string }) => string;
    aroundCreate: <R>(model: string, data: Record<string, unknown>, run: (data: Record<string, unknown>) => Promise<R>) => Promise<R>;
  };
  /**
   * The uniqueness directory at N > 1 (`shards/reservations.ts`, #217 c2); absent: none of it. Before a write that
   * sets a directory key, `prepareWrite` checks the request's reservation and answers the binding step, which runs in
   * the same transaction as the write (one is opened for a write outside Better Auth's).
   */
  directory?: {
    keyColumns(table: string): ReadonlySet<string>;
    /** The binding step takes the updated row as the write's transaction reads it (null: gone), for an update. */
    /** `o.inTransaction`: the write runs inside a transaction (no cross-shard call may run before it, D-c4). */
    prepareWrite(table: string, row: Record<string, unknown>, prev?: Record<string, unknown>, o?: { inTransaction?: boolean }): Promise<((current?: Record<string, unknown> | null) => void) | null>;
  };
  /**
   * The adapter's router at N > 1 (`shards/router.ts`, #217 c3a); absent: none of it. It wraps the methods of every
   * adapter the factory makes (so the factory's fallback joins go through it too), the joins `applyJoins` reads, and
   * each transaction Better Auth opens (its deferred writes are sent after the commit).
   */
  router?: Pick<Router, "wrap" | "transaction"> & Partial<Pick<Router, "joining" | "needsJoin">>;
  /**
   * A statement to run right after a delete from this physical table, in the delete's transaction (one is opened for a
   * delete outside Better Auth's): the Auth DO's stamp of a deleted user's meta tombstone at N > 1 (#217 c5a2, D-c18).
   */
  afterDelete?: (table: string) => { sql: string; params: SqlValue[] } | null;
  /**
   * Runs each write statement (the request's own queue rows, which its flush sends: the directory's `own`, #217 c5b1).
   * `stmt` is the SQL statement (or `"TX"` for a transaction wrapper), letting `own` skip `sqlite_sequence` reads on
   * tables whose triggers cannot enqueue (#250).
   */
  ownWrites?: <R>(fn: () => R, stmt?: string) => R;
};

/**
 * Models whose `findMany` without a `limit` reads every row (#298). Better Auth's adapter factory gives such a read
 * `advanced.database.defaultFindManyLimit ?? 100`, one setting for every model. Its jwt plugin reads the whole `jwks`
 * table that way (`getAllKeys`: `/jwks` and JWT verification; `getLatestKey`, `getLatestKeyByAlg`: signing) and sorts
 * the rows itself: past 100 keys it misses the newest one, so `/jwks` stops publishing it and every signature mints
 * another key. The table stays small (the Auth DO prunes keys past their grace period and moves out the keys those
 * reads never published, `refresh/keys.ts`), and Ember's own key reads are SQL with no limit, so both see the same rows.
 * Every other model keeps Better Auth's limit.
 */
const WHOLE_TABLE_MODELS = ["jwks"];
/** The physical tables of the `WHOLE_TABLE_MODELS` (`jwks`). */
const wholeTableNames = (options: BetterAuthOptions) => tableSpecs(options).filter((t) => WHOLE_TABLE_MODELS.includes(t.key)).map((t) => t.name);
/** The `limit` that reads every row (the SQL gets no `LIMIT`). */
export const ALL_ROWS = Number.MAX_SAFE_INTEGER;

/**
 * `findMany` on a `WHOLE_TABLE_MODELS` model with no `limit` gets `ALL_ROWS`, before the factory would apply its
 * default. Applied in `build` to every adapter the factory makes, so every adapter Better Auth reads through is covered:
 * the base one; with an executor that has transactions (the DO's `sqlStorageExecutor`), the one each transaction runs
 * with (`txAdapter`, built by `build` per transaction executor); without, the factory's own object, which its
 * `createAsIsTransaction` hands to the callback (patched in place, so that path is covered too).
 */
function wholeTableReads(adapter: DBAdapter<BetterAuthOptions>, options: BetterAuthOptions): DBAdapter<BetterAuthOptions> {
  // The factory resolves a model by its schema key or its table name (`getDefaultModelName`): both are matched.
  const names = new Set<string>([...WHOLE_TABLE_MODELS, ...wholeTableNames(options)]);
  const findMany = adapter.findMany.bind(adapter);
  type FindMany = DBAdapter<BetterAuthOptions>["findMany"];
  adapter.findMany = ((args: Parameters<FindMany>[0]) => findMany(args.limit === undefined && names.has(args.model) ? { ...args, limit: ALL_ROWS } : args)) as FindMany;
  return adapter;
}

/**
 * At N > 1 (#217 c5b1): a read that asks for a join runs in the router's `joining` scope, so the factory's fallback join
 * of a membership mirror read takes the organization or team rows the mirror holds, not one read of O per row (§6.4).
 */
export function joinedReads(
  adapter: DBAdapter<BetterAuthOptions>,
  joining: Router["joining"] | undefined,
  needsJoin?: (model: string) => boolean,
): DBAdapter<BetterAuthOptions> {
  if (!joining) return adapter;
  // Every argument passed on as given (a later Better Auth's options among them). The scope names the read and the
  // models it joins (#403: a member's join to its user may be answered from the member-user copy).
  type Read = (args: { model?: unknown; join?: unknown }, ...rest: unknown[]) => Promise<unknown>;
  // A join that is not an object of models (a later Better Auth's) names none: no member → user join, never a throw.
  const of = (args: { model?: unknown; join?: unknown }) => ({ model: String(args.model), joins: typeof args.join === "object" && args.join !== null ? Object.entries(args.join).flatMap(([k, v]) => (v ? [k] : [])) : [] });
  const wrap = (f: Read): Read =>
    function (this: DBAdapter<BetterAuthOptions>, args) {
      const a = args as { model?: unknown; join?: unknown };
      if (a.join && (!needsJoin || needsJoin(String(a.model)))) {
        if (arguments.length <= 1) return joining(() => f.call(this, args), of(a));
        const all = Array.prototype.slice.call(arguments) as [typeof args, ...unknown[]];
        return joining(() => f.apply(this, all), of(a));
      }
      return arguments.length <= 1 ? f.call(this, args) : f.apply(this, arguments as unknown as [typeof args, ...unknown[]]);
    };
  adapter.findMany = wrap(adapter.findMany as Read) as typeof adapter.findMany;
  adapter.findOne = wrap(adapter.findOne as Read) as typeof adapter.findOne;
  return adapter;
}

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

export const toSqlValue = (v: unknown): SqlValue => {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object" && !(v instanceof ArrayBuffer)) return JSON.stringify(v);
  return v as SqlValue;
};

/** A value JSON carries as the same SQLite value: NULL, a finite number, or TEXT with no lone surrogate (`u`: a pair is one code point). */
const jsonExact = (v: SqlValue) => v === null || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && !/[\uD800-\uDFFF]/u.test(v));

/**
 * The right side of `IN`/`NOT IN` for `values` (already `toSqlValue`'s) as ONE bound parameter (#307): Durable Object
 * SQL binds at most 100 parameters per statement, so a list bound value by value failed past 98 or so (an
 * organization's members' users in `get-full-organization`, `/sso/providers`' memberships). `json_each` hands each value
 * back as the SQLite type it was bound as before: a JSON string as TEXT (a Date is already its ISO text), a JSON integer
 * as INTEGER (a boolean is already 0/1), any other number as REAL, `null` as NULL; and `x IN (SELECT value …)` compares
 * as `x = value`, the same affinity rules as `x IN (?, …)`. A value JSON would change (a blob, a non-finite number, a
 * lone surrogate) is bound on its own, after the JSON part (`UNION ALL SELECT ?`), so only those values cost a parameter
 * each and the rest of the list still binds as one; a list of only such values is bound value by value, as before.
 */
export function inList(values: readonly SqlValue[]): { sql: string; params: SqlValue[] } {
  const exact = values.filter(jsonExact);
  if (exact.length === values.length) return { sql: "(SELECT value FROM json_each(?))", params: [JSON.stringify(values)] };
  const rest = values.filter((v) => !jsonExact(v));
  if (!exact.length) return { sql: `(${rest.map(() => "?").join(", ")})`, params: rest };
  return { sql: `(SELECT value FROM json_each(?)${rest.map(() => " UNION ALL SELECT ?").join("")})`, params: [JSON.stringify(exact), ...rest] };
}

/**
 * `applyJoins` at N > 1 (#217 c3a): the joined rows read through the router, so each lookup goes to its rows' shard
 * (one-to-one: `on.to IN (…)`, split by tag; one-to-many: `on.to = ?` per row, bounded by its `LIMIT`).
 */
async function routedJoins(rows: Record<string, unknown>[], join: JoinConfig, routed: InnerAdapter): Promise<Record<string, unknown>[]> {
  for (const [joinModel, j] of Object.entries(join)) {
    const modelKey = (j as { modelKey?: string }).modelKey ?? joinModel;
    if (j.relation === "one-to-one") {
      const keyOf = (v: unknown) => `${typeof v}:${String(v)}`;
      const keys = new Map<string, SqlValue>();
      for (const row of rows) {
        const v = toSqlValue(row[j.on.from]);
        if (v !== null) keys.set(keyOf(v), v);
      }
      const found = new Map<string, Record<string, unknown>>();
      // One read for every key: the list is one bound parameter on each shard (`inList`, #307).
      const values = [...keys.values()];
      const joined = values.length ? ((await routed.findMany({ model: joinModel, modelKey, where: [{ field: j.on.to, operator: "in", value: values, connector: "AND" }] })) as Record<string, unknown>[]) : [];
      for (const r of joined) {
        const k = keyOf(r[j.on.to]);
        if (!found.has(k)) found.set(k, r);
      }
      for (const row of rows) {
        const v = toSqlValue(row[j.on.from]);
        row[joinModel] = v === null ? null : (found.get(keyOf(v)) ?? null);
      }
      continue;
    }
    const limit = j.limit ?? 100;
    for (const row of rows) {
      const v = toSqlValue(row[j.on.from]);
      row[joinModel] = v === null ? [] : await routed.findMany({ model: joinModel, modelKey, where: [{ field: j.on.to, operator: "eq", value: v, connector: "AND" }], limit });
    }
  }
  return rows;
}

/** What Better Auth turns into text and numbers on its way to SQLite, and back when it reads. */
const FORMS = { supportsNumericIds: true, supportsUUIDs: false, supportsJSON: false, supportsDates: false, supportsBooleans: false, supportsArrays: false } as const;

/**
 * A row as a `create` would store it and a read would give it back, without a write: the adapter's own way in (default,
 * `transform.input`, type), the column's type, and the way out. So a `transform` that encrypts, with another result each
 * time, comes back the same. Only the columns that the row gives; not a null that a function's default replaces, since
 * nobody can tell what it gave the first time. A `transform.input` that nothing undoes, and that gives another value each time (a salted hash),
 * never comes out the same.
 */
export function storedForm(options: BetterAuthOptions): (model: string, row: Record<string, unknown>) => Promise<Record<string, unknown>> {
  const no = (): never => { throw new Error("only create"); };
  const integers = new Map(tableSpecs(options).map((t) => [t.name, new Set(t.columns.filter((c) => c.sqlType === "INTEGER").map((c) => c.name))]));
  const stored = (model: string, column: string, v: unknown) => {
    const x = toSqlValue(v);
    return integers.get(model)?.has(column) && typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : x;
  };
  const dry = createAdapterFactory({
    config: { adapterId: "do-sqlite-dry", usePlural: false, ...FORMS, transaction: false },
    adapter: () => ({
      create: async ({ model, data }) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, stored(model, k, v)])) as never,
      findOne: no, findMany: no, count: no, update: no, updateMany: no, delete: no, deleteMany: no, incrementOne: no, consumeOne: no,
    }),
  })(options);
  const tables = getAuthTables(options);
  return async (model, row) => {
    const out = (await dry.create({ model, data: { ...row }, forceAllowId: true })) as Record<string, unknown>;
    const made = (k: string) => {
      const f = tables[model]?.fields[k];
      return row[k] === null && f?.required === true && typeof f.defaultValue === "function";
    };
    return Object.fromEntries(Object.entries(out).filter(([k]) => row[k] !== undefined && !made(k)));
  };
}

export const doSqliteAdapter = (executor: SqlExecutor, config: DOSqliteAdapterConfig = {}) => {
  let lazyOptions: BetterAuthOptions | null = null;
  // The `WHOLE_TABLE_MODELS` tables whose rows `create` inserts first (text ids; a numeric id is the rowid itself).
  let front: { options: BetterAuthOptions; tables: Set<string> } | null = null;
  const frontTables = (): Set<string> => {
    const options = lazyOptions;
    if (!options) return new Set();
    if (front?.options !== options) front = { options, tables: new Set(usesNumericIds(options) ? [] : wholeTableNames(options)) };
    return front.tables;
  };
  // The adapter a transaction runs with, per executor and options: `sqlStorageExecutor`'s transactions hand the same
  // executor every time, so a sign-up does not build a new adapter factory per transaction.
  const txAdapters = new WeakMap<SqlExecutor, { options: BetterAuthOptions; adapter: DBAdapter<BetterAuthOptions> }>();
  const txAdapter = (tx: SqlExecutor): DBAdapter<BetterAuthOptions> => {
    const options = lazyOptions!;
    const hit = txAdapters.get(tx);
    if (hit && hit.options === options) return hit.adapter;
    const adapter = build(tx, true)(options);
    txAdapters.set(tx, { options, adapter });
    return adapter;
  };

  // `x` with each write statement run through `ownWrites`, each transaction and its executor too (one wrapper per executor).
  const own = config.ownWrites;
  const owned = new WeakMap<SqlExecutor, SqlExecutor>();
  const mine = (x: SqlExecutor): SqlExecutor => {
    const hit = own ? owned.get(x) : x;
    if (hit || !own) return hit ?? x;
    const w: SqlExecutor = { ...x, exec: (q, p, o) => (q.startsWith("SELECT ") || /^\s*select/i.test(q) ? x.exec(q, p, o) : own(() => x.exec(q, p, o), q)) };
    if (x.transaction) w.transaction = (fn) => own(() => x.transaction!((tx) => fn(mine(tx))), "TX");
    owned.set(x, w).set(w, w);
    return w;
  };
  const build = (raw: SqlExecutor, inTransaction: boolean): ((o: BetterAuthOptions) => DBAdapter<BetterAuthOptions>) => {
    const exec = mine(raw);
    const factory = createAdapterFactory({
      config: {
        adapterId: "do-sqlite",
        adapterName: "Durable Object SQLite",
        usePlural: false,
        debugLogs: config.debugLogs ?? false,
        ...FORMS,
        ...(config.placement ? { customIdGenerator: config.placement.generateId } : {}),
        transaction:
          !inTransaction && exec.transaction
            ? config.router
              ? (cb) => config.router!.transaction((check) => exec.transaction!(async (tx) => {
                  const r = await cb(txAdapter(tx));
                  check();
                  return r;
                }))
              : (cb) => exec.transaction!((tx): Promise<any> => cb(txAdapter(tx)))
            : false,
      },
      adapter: ({ getFieldName, getDefaultFieldName, getModelName }) => {
        const run = async (sql: string, params: SqlValue[], o?: { changes?: boolean }) => (o ? exec.exec(sql, params, o) : exec.exec(sql, params));
        /**
         * The rows that a write of many changed itself, without FK cascades, triggers or indexes (`rowsWritten` counts
         * those too): `changes()`, or RETURNING with an executor that cannot report it. The statement runs once either
         * way: an executor that claims `reportsChanges` and answers none breaks its contract (a second DELETE would
         * count 0).
         */
        const changed = async (x: SqlExecutor, sql: string, params: SqlValue[]): Promise<number> => {
          if (!x.reportsChanges) return (await x.exec(`${sql} RETURNING rowid`, params)).rows.length;
          const { changes } = await x.exec(sql, params, { changes: true });
          if (changes === undefined) throw new Error("ember auth: an executor with reportsChanges answered no `changes`");
          return changes;
        };
        const runRead = (sql: string, params: SqlValue[]) => raw.exec(sql, params);
        const dir = config.directory;
        /** The write `w` after the directory's binding step `bind`, atomically: inside Better Auth's transaction, or in one of its own. */
        const keyed = async <R>(bind: ((x: SqlExecutor) => Promise<void>) | null, w: (x: SqlExecutor) => Promise<R>): Promise<R> => {
          if (!bind) return w(exec);
          if (inTransaction || !exec.transaction) {
            await bind(exec);
            return w(exec);
          }
          return exec.transaction(async (tx) => {
            await bind(tx);
            return w(tx);
          });
        };
        const setsKey = (model: string, update: Record<string, unknown>) => {
          const cols = dir?.keyColumns(model);
          if (!cols || !cols.size) return false;
          for (const k in update) if (cols.has(k)) return true;
          return false;
        };
        /** A delete `d` and the table's `afterDelete` statement, atomically (as `keyed` does a write and its binding). */
        const stamped = async <R>(model: string, d: (x: SqlExecutor) => Promise<R>): Promise<R> => {
          const after = config.afterDelete?.(model);
          if (!after) return d(exec);
          const both = async (x: SqlExecutor) => {
            const r = await d(x);
            await x.exec(after.sql, after.params);
            return r;
          };
          return inTransaction || !exec.transaction ? both(exec) : exec.transaction(both);
        };

        const col = (modelKey: string, field: string) => q(getFieldName({ model: modelKey, field }));

        /** Better Auth semantics (same as kysely adapter): (AND ...) AND (OR ...). */
        const whereSql = (modelKey: string, where: CleanedWhere[] | undefined) => {
          if (!where || where.length === 0) return { sql: "", params: [] as SqlValue[] };
          // Each group with its own parameters: the SQL has the ANDs first, whatever the clauses' order.
          const ands: { sql: string[]; params: SqlValue[] } = { sql: [], params: [] };
          const ors: typeof ands = { sql: [], params: [] };
          for (const w of where) {
            const group = w.connector === "OR" ? ors : ands;
            const { params } = group;
            const c = col(modelKey, w.field);
            const value = w.value as unknown;
            const insensitive =
              w.mode === "insensitive" &&
              (typeof value === "string" || (Array.isArray(value) && value.every((x) => typeof x === "string")));
            const lhs = insensitive ? `LOWER(${c})` : c;
            const norm = (x: unknown) => toSqlValue(insensitive && typeof x === "string" ? x.toLowerCase() : x);
            let expr: string;
            switch (w.operator) {
              case "in":
              case "not_in": {
                const arr = Array.isArray(value) ? value : [value];
                const list = inList(arr.map(norm));
                expr = `${lhs} ${w.operator === "in" ? "IN" : "NOT IN"} ${list.sql}`;
                params.push(...list.params);
                break;
              }
              // instr/substr instead of LIKE: SQLite LIKE is ASCII-case-insensitive
              // and would treat % and _ in user input as wildcards.
              case "contains":
                expr = `instr(${lhs}, ?) > 0`;
                params.push(norm(value));
                break;
              case "starts_with":
                expr = `substr(${lhs}, 1, length(?)) = ?`;
                params.push(norm(value), norm(value));
                break;
              case "ends_with":
                expr = `(length(${lhs}) >= length(?) AND substr(${lhs}, -length(?)) = ?)`;
                params.push(norm(value), norm(value), norm(value));
                break;
              case "ne":
                if (value === null) expr = `${c} IS NOT NULL`;
                else {
                  expr = `${lhs} <> ?`;
                  params.push(norm(value));
                }
                break;
              case "gt":
              case "gte":
              case "lt":
              case "lte": {
                const op = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[w.operator];
                expr = `${lhs} ${op} ?`;
                params.push(norm(value));
                break;
              }
              case "eq":
              default:
                if (value === null) expr = `${c} IS NULL`;
                else {
                  expr = `${lhs} = ?`;
                  params.push(norm(value));
                }
            }
            group.sql.push(expr);
          }
          const parts: string[] = [];
          if (ands.sql.length) parts.push(ands.sql.join(" AND "));
          if (ors.sql.length) parts.push(`(${ors.sql.join(" OR ")})`);
          return { sql: ` WHERE ${parts.join(" AND ")}`, params: [...ands.params, ...ors.params] };
        };

        const selectList = (modelKey: string, select?: string[]) =>
          select && select.length ? select.map((f) => col(modelKey, f)).join(", ") : "*";

        // The routed methods (N > 1): `applyJoins` reads the joined rows through them, so a join follows its rows' shards.
        let routed: InnerAdapter | null = null;

        /**
         * Joins (Better Auth passes them only with `advanced.database.joins`). One-to-one: one `IN (...)` lookup per
         * join for all base rows (the target is unique: one row per key, the first in rowid order as `LIMIT 1` gave).
         * One-to-many: one lookup per base row, so each stays bounded by its `LIMIT`.
         */
        const applyJoins = async (rows: Record<string, unknown>[], join?: JoinConfig) => {
          if (!join || !rows.length) return rows;
          if (routed) return routedJoins(rows, join, routed);
          for (const [joinModel, j] of Object.entries(join)) {
            if (j.relation === "one-to-one") {
              // Keys by type and value: SQLite compares TEXT and INTEGER as different values here too.
              const keyOf = (v: unknown) => `${typeof v}:${String(v)}`;
              const keys = new Map<string, SqlValue>();
              for (const row of rows) {
                const v = toSqlValue(row[j.on.from]);
                if (v !== null) keys.set(keyOf(v), v);
              }
              const found = new Map<string, Record<string, unknown>>();
              const values = [...keys.values()];
              if (values.length) {
                // One lookup for every key: the list is one bound parameter (`inList`, #307).
                const list = inList(values);
                const { rows: joined } = await runRead(`SELECT * FROM ${q(joinModel)} WHERE ${q(j.on.to)} IN ${list.sql} ORDER BY rowid`, list.params);
                for (const r of joined) {
                  const k = keyOf(r[j.on.to]);
                  if (!found.has(k)) found.set(k, r);
                }
              }
              for (const row of rows) {
                const v = toSqlValue(row[j.on.from]);
                row[joinModel] = v === null ? null : (found.get(keyOf(v)) ?? null);
              }
              continue;
            }
            const limit = j.limit ?? 100;
            for (const row of rows) {
              const { rows: joined } = await runRead(`SELECT * FROM ${q(joinModel)} WHERE ${q(j.on.to)} = ? LIMIT ?`, [toSqlValue(row[j.on.from]), limit]);
              row[joinModel] = joined;
            }
          }
          return rows;
        };

        /**
         * WHERE of a single-row op: the condition itself when it is `id = ?` (the primary key: at most one row), else
         * the rowid of the first matching row (Better Auth's update/delete/consume touch one row).
         */
        const oneRow = (model: string, modelKey: string, where: CleanedWhere[], w: { sql: string }) => {
          const only = where.length === 1 ? where[0]! : null;
          if (only && only.field === "id" && (only.operator ?? "eq") === "eq" && only.value !== null && only.mode !== "insensitive" && getFieldName({ model: modelKey, field: "id" }) === "id") {
            return w.sql.slice(" WHERE ".length);
          }
          return `rowid = (SELECT rowid FROM ${q(model)}${w.sql} LIMIT 1)`;
        };

        const ready = async () => {
          const wait = config.ready?.();
          if (wait) await wait;
        };

        const methods: CustomAdapter = {
          async create({ model, data }) {
            await ready();
            const entries = Object.entries(data as Record<string, unknown>).filter(([, v]) => v !== undefined);
            // A `jwks` key with a text id gets the table's lowest rowid (#298): a version before #298 (a rollback) reads
            // the first `defaultFindManyLimit` rows (100 by default) by rowid, so it finds the newest key minted here.
            const first = entries.length > 0 && frontTables().has(model);
            // A row the database numbers (no `id` given) above `rowidFloor` when the table has one (integer ids).
            const floor = !first && entries.length > 0 && !entries.some(([k]) => k === "id") ? (config.rowidFloor?.(model) ?? null) : null;
            const sql = first
              ? `INSERT INTO ${q(model)} (rowid, ${entries.map(([k]) => q(k)).join(", ")}) VALUES ((SELECT COALESCE(MIN(rowid), 1) - 1 FROM ${q(model)}), ${entries.map(() => "?").join(", ")}) RETURNING *`
              : floor !== null
                ? `INSERT INTO ${q(model)} (rowid, ${entries.map(([k]) => q(k)).join(", ")}) VALUES ((SELECT MAX(COALESCE(MAX(rowid), 0), ?) + 1 FROM ${q(model)}), ${entries.map(() => "?").join(", ")}) RETURNING *`
              : entries.length
                ? `INSERT INTO ${q(model)} (${entries.map(([k]) => q(k)).join(", ")}) VALUES (${entries.map(() => "?").join(", ")}) RETURNING *`
                : `INSERT INTO ${q(model)} DEFAULT VALUES RETURNING *`;
            const step = dir && dir.keyColumns(model).size > 0 ? await dir.prepareWrite(model, Object.fromEntries(entries), undefined, { inTransaction }) : null;
            const params = floor !== null ? [floor, ...entries.map(([, v]) => toSqlValue(v))] : entries.map(([, v]) => toSqlValue(v));
            let rows: ExecResult["rows"];
            try {
              ({ rows } = step ? await keyed(async () => step(), async (x) => x.exec(sql, params)) : await exec.exec(sql, params));
            } catch (e) {
              guardRefusal(e);
            }
            if (rows[0]) config.onCreate?.(model, rows[0]);
            return rows[0] as any;
          },
          async findOne({ model, modelKey = model, where, select, join }) {
            const w = whereSql(modelKey, where);
            const { rows } = await runRead(`SELECT ${selectList(modelKey, select)} FROM ${q(model)}${w.sql} LIMIT 1`, w.params);
            if (!rows[0]) return null;
            return (await applyJoins(rows, join))[0] as any;
          },
          async findMany({ model, modelKey = model, where, limit: given, select, sortBy, offset, join }) {
            const limit = given === ALL_ROWS ? undefined : given;
            const w = whereSql(modelKey, where);
            let sql = `SELECT ${selectList(modelKey, select)} FROM ${q(model)}${w.sql}`;
            const params = [...w.params];
            if (sortBy?.field) {
              const dir = sortBy.direction === "desc" ? "DESC" : "ASC";
              // `tie` (#217 c6b): the router's users scatter orders ties by a second field (the id), so each shard's
              // cut is the merge's. Better Auth never sends it.
              const tie = (sortBy as { tie?: unknown }).tie;
              sql += ` ORDER BY ${col(modelKey, sortBy.field)} ${dir}${typeof tie === "string" ? `, ${col(modelKey, tie)} ${dir}` : ""}`;
            }
            if (limit !== undefined || offset !== undefined) {
              sql += " LIMIT ? OFFSET ?";
              params.push(limit ?? -1, offset ?? 0);
            }
            const { rows } = await runRead(sql, params);
            return (await applyJoins(rows, join)) as any[];
          },
          async count({ model, modelKey = model, where }) {
            const w = whereSql(modelKey, where);
            const { rows } = await runRead(`SELECT COUNT(*) AS c FROM ${q(model)}${w.sql}`, w.params);
            return Number(rows[0]?.c ?? 0);
          },
          async update({ model, modelKey = model, where, update }) {
            if (!where.length) return null;
            const entries = Object.entries(update as Record<string, unknown>).filter(([, v]) => v !== undefined);
            const w = whereSql(modelKey, where);
            if (!entries.length) {
              const { rows } = await runRead(`SELECT * FROM ${q(model)}${w.sql} LIMIT 1`, w.params);
              return (rows[0] ?? null) as any;
            }
            let bind: ((x: SqlExecutor) => Promise<void>) | null = null;
            if (setsKey(model, update as Record<string, unknown>)) {
              const read = async (x: SqlExecutor) => (await x.exec(`SELECT * FROM ${q(model)} WHERE ${oneRow(model, modelKey, where, w)}`, w.params)).rows[0] ?? null;
              const prev = await read(exec);
              const step = prev ? await dir!.prepareWrite(model, { ...prev, ...Object.fromEntries(entries) }, prev, { inTransaction }) : null;
              // The step checks the row as the write's transaction reads it: prepareWrite awaited outside it.
              if (step) bind = async (x) => step(await read(x));
            }
            let rows: ExecResult["rows"];
            try {
              ({ rows } = await keyed(bind, async (x) =>
                x.exec(`UPDATE ${q(model)} SET ${entries.map(([k]) => `${q(k)} = ?`).join(", ")} WHERE ${oneRow(model, modelKey, where, w)} RETURNING *`, [...entries.map(([, v]) => toSqlValue(v)), ...w.params]),
              ));
            } catch (e) {
              // The `upd` trigger's refusal answers as the create's (Mira 4933252189).
              guardRefusal(e);
            }
            return (rows[0] ?? null) as any;
          },
          async updateMany({ model, modelKey = model, where, update }) {
            const entries = Object.entries(update).filter(([, v]) => v !== undefined);
            if (!entries.length) return 0;
            // A unique key is one row's: no write sets it on many rows, since each row needs its own binding step (the
            // commit triggers would refuse it anyway). Clearing a key is fine: the release trigger handles each row.
            const sets = Object.entries(update).some(([k, v]) => v !== null && v !== undefined && !!dir && dir.keyColumns(model).has(k));
            if (sets) throw notRoutable(`updateMany sets a directory key of ${model} on Auth shards; set it row by row with update`);
            const w = whereSql(modelKey, where);
            try {
              return await changed(exec, `UPDATE ${q(model)} SET ${entries.map(([k]) => `${q(k)} = ?`).join(", ")}${w.sql}`, [...entries.map(([, v]) => toSqlValue(v)), ...w.params]);
            } catch (e) {
              guardRefusal(e);
            }
          },
          async delete({ model, modelKey = model, where }) {
            if (!where.length) return;
            await ready();
            const w = whereSql(modelKey, where);
            await stamped(model, async (x) => x.exec(`DELETE FROM ${q(model)} WHERE ${oneRow(model, modelKey, where, w)}`, w.params));
          },
          async deleteMany({ model, modelKey = model, where }) {
            await ready();
            const w = whereSql(modelKey, where);
            return stamped(model, (x) => changed(x, `DELETE FROM ${q(model)}${w.sql}`, w.params));
          },
          async consumeOne({ model, modelKey = model, where }) {
            await ready();
            const w = whereSql(modelKey, where);
            const { rows } = await run(`DELETE FROM ${q(model)} WHERE ${oneRow(model, modelKey, where, w)} RETURNING *`, w.params);
            return (rows[0] ?? null) as any;
          },
          async incrementOne({ model, modelKey = model, where, increment, set }) {
            const w = whereSql(modelKey, where);
            const sets: string[] = [];
            const params: SqlValue[] = [];
            for (const [field, delta] of Object.entries(increment)) {
              const c = q(field);
              sets.push(`${c} = COALESCE(${c}, 0) + ?`);
              params.push(delta);
            }
            for (const [field, v] of Object.entries(set ?? {})) {
              if (v === undefined) continue;
              sets.push(`${q(field)} = ?`);
              params.push(toSqlValue(v));
            }
            if (!sets.length) {
              const { rows } = await run(`SELECT * FROM ${q(model)}${w.sql} LIMIT 1`, w.params);
              return (rows[0] ?? null) as any;
            }
            const { rows } = await run(
              `UPDATE ${q(model)} SET ${sets.join(", ")} WHERE ${oneRow(model, modelKey, where, w)} RETURNING *`,
              [...params, ...w.params],
            );
            return (rows[0] ?? null) as any;
          },
        };
        const names = {
          logical: (model: string, field: string) => getDefaultFieldName({ model, field }),
          physical: (model: string, field: string) => getFieldName({ model, field }),
          table: (model: string) => getModelName(model),
          has: (model: string, field: string) => {
            try {
              return getDefaultFieldName({ model, field }) === field;
            } catch {
              return false;
            }
          },
        };
        routed = config.router ? config.router.wrap(methods as unknown as InnerAdapter, names, inTransaction) : null;
        return routed ? (routed as unknown as CustomAdapter) : methods;
      },
    });
    return (o) => {
      const adapter = joinedReads(wholeTableReads(factory(o), o), config.router?.joining, config.router?.needsJoin);
      const around = config.placement?.aroundCreate;
      const create = adapter.create;
      type Create = DBAdapter<BetterAuthOptions>["create"];
      const placed = around
        ? (function (this: DBAdapter<BetterAuthOptions>, args: Parameters<Create>[0]) {
            return around(args.model, args.data as Record<string, unknown>, (data) => create.call(this, data === args.data ? args : { ...args, data }));
          } as Create)
        : create;
      adapter.create = signInAsMember(adapter, placed);
      return adapter;
    };
  };

  const creator = build(executor, false);
  return (options: BetterAuthOptions) => {
    lazyOptions = options;
    return creator(options);
  };
};
