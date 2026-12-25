/**
 * The Better Auth component's `adapter.*` of `@convex-dev/better-auth` 0.13.1, for tests (`./test.ts`), over the tables,
 * keys and guards of the Auth DO (`ddl.ts`, `one-member.ts`). Convex's: the arguments and what is refused in them, the
 * `where`, the order, the pages and the shape of what is answered. Ember's: what a table takes (`auth.config.ts`), its
 * references and cascades, one member row per person and organization.
 */
import { generateId } from "@better-auth/core/utils/id";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { SSO_PROVIDER_ID_IN_USE, tableSpecs, usesNumericIds, type ColumnSpec, type SqlLike, type TableSpec } from "./ddl.ts";
import { organizationRefusal } from "./one-member.ts";

export type AuthDoc = { _id: string; _creationTime: number } & Record<string, unknown>;
type Row = Record<string, unknown>;
type Value = string | number | boolean | null | string[] | number[];
type Where = { field: string; operator?: string; value: Value; connector?: string; mode?: string };
type Page = { page: AuthDoc[]; isDone: boolean; continueCursor: string };

/** When each row was written, and in what order: Convex's `_creationTime`. */
const CREATED = "_ember_test_created";
const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

const OPERATORS: Record<string, (value: unknown, wanted: Value) => boolean> = {
  // A field that is not set equals null, sorts before every value, and is no text (`filterByWhere` of adapter-utils.ts).
  eq: (x, w) => (w === null ? x === undefined : x === w),
  ne: (x, w) => (w === null ? x !== undefined : x !== w),
  in: (x, w) => (w as unknown[]).includes(x),
  not_in: (x, w) => Array.isArray(w) && !(w as unknown[]).includes(x),
  lt: (x, w) => w !== null && (x === undefined || (x as number) < (w as number)),
  lte: (x, w) => OPERATORS.eq!(x, w) || OPERATORS.lt!(x, w),
  gt: (x, w) => x !== undefined && (w === null || (x as number) > (w as number)),
  gte: (x, w) => OPERATORS.eq!(x, w) || OPERATORS.gt!(x, w),
  contains: (x, w) => typeof x === "string" && x.includes(w as string),
  starts_with: (x, w) => typeof x === "string" && x.startsWith(w as string),
  ends_with: (x, w) => typeof x === "string" && x.endsWith(w as string),
};

const compare = (a: unknown, b: unknown): number => {
  const [x, y] = [a ?? null, b ?? null];
  if (x === y) return 0;
  if (x === null || y === null) return x === null ? -1 : 1;
  return (x as number) < (y as number) ? -1 : 1;
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const list = (of: string, x: unknown) => Array.isArray(x) && x.every((e) => typeof e === of);

/** What each function takes, and of them what is in `input`. */
const ARGS: Record<string, { type: "query" | "mutation"; args: string[]; input?: string[] }> = {
  create: { type: "mutation", args: ["input", "select", "unique", "onCreateHandle"], input: ["model", "data"] },
  findOne: { type: "query", args: ["model", "where", "select", "join"] },
  findMany: { type: "query", args: ["model", "where", "select", "limit", "sortBy", "offset", "join", "paginationOpts"] },
  updateOne: { type: "mutation", args: ["input", "onUpdateHandle"], input: ["model", "update", "where"] },
  updateMany: { type: "mutation", args: ["input", "paginationOpts", "onUpdateHandle"], input: ["model", "update", "where"] },
  deleteOne: { type: "mutation", args: ["input", "onDeleteHandle"], input: ["model", "where"] },
  deleteMany: { type: "mutation", args: ["input", "paginationOpts", "onDeleteHandle"], input: ["model", "where"] },
  consumeOne: { type: "mutation", args: ["input", "onDeleteHandle"], input: ["model", "where"] },
  incrementOne: { type: "mutation", args: ["input", "onUpdateHandle"], input: ["model", "where", "increment", "set"] },
};

export class AuthTestStore {
  private readonly tables: Map<string, TableSpec>;
  private users: string[] = [];

  constructor(
    private readonly sql: SqlLike,
    private readonly options: BetterAuthOptions,
    private readonly now: () => number,
  ) {
    this.tables = new Map(tableSpecs(options).map((t) => [t.name, t]));
    sql.exec(`CREATE TABLE ${CREATED} (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, id NOT NULL, at REAL NOT NULL, UNIQUE (tbl, id))`);
  }

  /** `adapter.<fn>(args)`, synchronous: the caller holds the transaction. */
  call(kind: "query" | "mutation", name: string, given: unknown): unknown {
    const fn = name.startsWith("adapter:") ? name.slice("adapter:".length) : "";
    const spec = Object.hasOwn(ARGS, fn) ? ARGS[fn]! : undefined;
    if (!spec) throw new Error(`${name.replace(":", ".")} is not a function of the Better Auth component in a test: it has adapter.{${Object.keys(ARGS).join(", ")}}`);
    const at = `adapter.${fn}`;
    if (spec.type !== kind) throw new Error(`${at} is a ${spec.type}, called as a ${kind}`);
    const args = this.known(at, given ?? {}, spec.args);
    for (const h of ["onCreateHandle", "onUpdateHandle", "onDeleteHandle"]) {
      if (args[h] !== undefined) throw new Error(`${at}: ${h} is not supported. On Ember the app's own triggers (ember/triggers.ts, tables "auth:member", "auth:user", ...) run when the write reaches its organization's shard, here before this call ends: leave ${h} out`);
    }
    const input = spec.input ? this.known(`${at}: input`, args.input, spec.input) : args;
    const t = this.table(at, input.model);
    const where = this.where(at, t, input.where);
    switch (fn) {
      case "create":
        return this.create(at, t, input.data, args);
      case "findOne":
        return this.first(t, where, this.select(at, t, args.select));
      case "findMany": {
        if (args.offset) throw new Error(`${at}: offset not supported: ${JSON.stringify(args.offset)}`);
        const select = this.select(at, t, args.select);
        const { page, ...rest } = this.page(at, t, where, args.paginationOpts, args.sortBy);
        return { ...rest, page: page.map(select) };
      }
      case "updateOne": {
        const doc = this.first(t, where);
        return doc && this.update(at, t, doc, this.fields(at, t, input.update));
      }
      case "updateMany": {
        const { page, ...rest } = this.page(at, t, where, args.paginationOpts);
        const update = this.fields(at, t, input.update);
        const unique = t.columns.filter((c) => this.isUnique(t, c) && (update[c.name] ?? null) !== null).map((c) => c.name);
        if (unique.length && page.length > 1) throw new Error(`Attempted to set unique fields in multiple documents in ${t.name} with the same value. Fields: ${Object.keys(update).join(", ")}`);
        for (const doc of page) this.update(at, t, doc, update);
        return { ...rest, count: page.length, ids: page.map((d) => d._id) };
      }
      case "deleteMany": {
        const { page, ...rest } = this.page(at, t, where, args.paginationOpts);
        for (const doc of page) this.remove(t, doc);
        return { ...rest, count: page.length, ids: page.map((d) => d._id) };
      }
      case "incrementOne": {
        const doc = this.first(t, where);
        if (!isObject(input.increment)) throw new Error(`${at}: input.increment has to be an object of numbers`);
        const set = this.fields(at, t, input.set ?? {});
        if (!doc) return null;
        for (const [field, delta] of Object.entries(input.increment)) {
          const now = doc[this.column(at, t, field).name];
          if (now !== undefined && typeof now !== "number") throw new Error(`Cannot increment non-numeric field ${t.name}.${field}`);
          if (typeof delta !== "number") throw new Error(`${at}: input.increment.${field} has to be a number`);
          set[field] = (now ?? 0) + delta;
        }
        return this.update(at, t, doc, this.fields(at, t, set));
      }
      default: {
        const doc = this.first(t, where);
        if (doc) this.remove(t, doc);
        return doc;
      }
    }
  }

  /** The row `id` of a model, as Better Auth gives it to `ember.claims` (dates are `Date`, `null` when it is not set); null: none. */
  session(sessionId: string, userId: string): { session: Row; user: Row } | null {
    const read = (key: string, id: string) => {
      const t = this.byKey(key)!;
      const row = this.sql.exec(`SELECT * FROM ${q(t.name)} WHERE "id" = ?`, id).toArray()[0];
      if (!row) return null;
      const out: Row = { id: row.id };
      for (const c of t.columns) {
        if (c.name === "id") continue;
        const x = this.decode(c, row[c.name]);
        out[c.field] = x === undefined ? null : c.kind === "date" ? new Date(x as number) : x;
      }
      return out;
    };
    const session = read("session", sessionId);
    if (!session || String(session.userId) !== userId) return null;
    const user = read("user", userId);
    return user && { session, user };
  }

  /** The users written since the last call. */
  usersWritten(): string[] {
    return this.users.splice(0);
  }

  has(key: string, id: string): boolean {
    const t = this.byKey(key);
    return !!t && this.docs(t).some((d) => String(d._id) === id);
  }

  isMember(userId: string): boolean {
    const t = this.byKey("member");
    const user = t?.columns.find((c) => c.field === "userId")?.name;
    return !!t && !!user && this.docs(t).some((d) => String(d[user]) === userId);
  }

  private byKey(key: string): TableSpec | undefined {
    return [...this.tables.values()].find((t) => t.key === key);
  }

  private known(at: string, x: unknown, names: readonly string[]): Record<string, unknown> {
    if (!isObject(x)) throw new Error(`${at} has to be an object`);
    for (const k of Object.keys(x)) if (x[k] !== undefined && !names.includes(k)) throw new Error(`${at}: unknown field ${JSON.stringify(k)} (known: ${names.join(", ")})`);
    return x;
  }

  private table(at: string, model: unknown): TableSpec {
    const t = this.tables.get(String(model));
    if (!t) throw new Error(`${at}: ember/auth.config.ts has no model ${JSON.stringify(model)} (it has ${[...this.tables.keys()].join(", ")}). A plugin's models come with the plugin`);
    return t;
  }

  private column(at: string, t: TableSpec, field: string): ColumnSpec {
    const c = field === "id" ? undefined : t.columns.find((x) => x.name === field);
    if (c) return c;
    const own = t.key === "user" || t.key === "session" ? `. A field of the app's own is one of ${t.key}.additionalFields there` : "";
    throw new Error(`${at}: ${t.name} has no field ${JSON.stringify(field)} in ember/auth.config.ts (it has ${t.columns.map((x) => (x.name === "id" ? "_id" : x.name)).join(", ")})${field === "id" ? ". The id is _id" : own}`);
  }

  /** The fields of a write, checked as Convex's validators do. */
  private fields(at: string, t: TableSpec, x: unknown): Row {
    if (!isObject(x)) throw new Error(`${at}: the fields of ${t.name} have to be an object`);
    const out: Row = {};
    for (const [name, value] of Object.entries(x)) {
      if (value === undefined) continue;
      const c = this.column(at, t, name);
      if (value === null ? c.notNull : !this.holds(c, value)) throw new Error(`${at}: ${t.name}.${name} is a ${c.kind === "date" ? "number (ms)" : c.kind}, not ${JSON.stringify(value) ?? typeof value}`);
      out[name] = value;
    }
    return out;
  }

  private holds(c: ColumnSpec, x: unknown): boolean {
    switch (c.kind) {
      case "number":
        return typeof x === "number" && Number.isFinite(x);
      case "date":
        return typeof x === "number" && !Number.isNaN(new Date(x).getTime());
      case "boolean":
        return typeof x === "boolean";
      case "string[]":
      case "number[]":
        return list(c.kind.slice(0, 6), x);
      case "string":
      case "json":
      case undefined:
        // Text, or another table's id, a number with `generateId: "serial"`.
        return typeof x === "string" || (c.sqlType === "INTEGER" && typeof x === "number");
      default:
        return typeof x === "string" && c.kind.split(",").includes(x);
    }
  }

  private encode(c: ColumnSpec, x: unknown): unknown {
    if (x === null) return null;
    if (c.kind === "date") return new Date(x as number).toISOString();
    if (c.kind === "boolean") return x ? 1 : 0;
    return Array.isArray(x) ? JSON.stringify(x) : x;
  }

  private decode(c: ColumnSpec, x: unknown): unknown {
    if (x === null || x === undefined) return undefined;
    if (c.kind === "date") return Date.parse(x as string);
    if (c.kind === "boolean") return x !== 0;
    if (c.kind === "string[]" || c.kind === "number[]") return JSON.parse(x as string);
    return x;
  }

  /** The rows of a model as Convex's documents, in the order they were written. */
  private docs(t: TableSpec): AuthDoc[] {
    return this.sql
      .exec(`SELECT t.*, c.at AS "_ember_at" FROM ${q(t.name)} t JOIN ${CREATED} c ON c.tbl = ? AND c.id = t."id" ORDER BY c.seq`, t.name)
      .toArray()
      .map((row) => {
        const doc: AuthDoc = { _id: row.id as string, _creationTime: row._ember_at as number };
        for (const c of t.columns) {
          const x = c.name === "id" ? undefined : this.decode(c, row[c.name]);
          if (x !== undefined) doc[c.name] = x;
        }
        return doc;
      });
  }

  private where(at: string, t: TableSpec, x: unknown): (doc: AuthDoc) => boolean {
    if (x === undefined) return () => true;
    if (!Array.isArray(x)) throw new Error(`${at}: where has to be a list`);
    const where = x.map((w) => this.known(`${at}: where`, w, ["field", "operator", "value", "connector", "mode"]) as Where);
    if (where.length > 1 && where.some((w) => w.connector === "OR")) {
      throw new Error(`${at}: OR connector not supported with multiple where statements, split up the where statements: ${JSON.stringify(where)}`);
    }
    if (where.some((w) => w.mode === "insensitive")) throw new Error(`${at}: Case-insensitive queries (mode: "insensitive") are not supported by the Convex adapter`);
    const tests = where.map(({ field, operator = "eq", value }) => {
      if (field !== "_id" && field !== "_creationTime") this.column(at, t, field);
      if (!Object.hasOwn(OPERATORS, operator)) throw new Error(`${at}: where: unknown operator ${JSON.stringify(operator)}`);
      if (field === "_id" && !["eq", "ne", "in", "not_in"].includes(operator)) throw new Error(`${at}: _id can only be used with eq, ne, in, or not_in operator: ${JSON.stringify(where)}`);
      if (operator === "in" && !Array.isArray(value)) throw new Error(`${at}: in clause value must be an array`);
      if (value !== null && !["string", "number", "boolean"].includes(typeof value) && !list("string", value) && !list("number", value)) {
        throw new Error(`${at}: where ${field}: a value is a string, a number (a date's too: ms), a boolean, null, or a list of strings or numbers`);
      }
      return (doc: AuthDoc) => OPERATORS[operator]!(doc[field], value);
    });
    return (doc) => tests.every((test) => test(doc));
  }

  private select(at: string, t: TableSpec, x: unknown): (doc: AuthDoc) => AuthDoc {
    if (x !== undefined && !list("string", x)) throw new Error(`${at}: select has to be a list of fields`);
    const names = (x ?? []) as string[];
    for (const f of names) if (!["id", "_id", "_creationTime"].includes(f)) this.column(at, t, f);
    if (!names.length) return (doc) => doc;
    return (doc) => Object.fromEntries(names.map((f) => (f === "id" ? "_id" : f)).flatMap((f) => (doc[f] === undefined ? [] : [[f, doc[f]]]))) as AuthDoc;
  }

  private first(t: TableSpec, where: (doc: AuthDoc) => boolean, select = (doc: AuthDoc) => doc): AuthDoc | null {
    const doc = this.docs(t).find(where);
    return doc ? select(doc) : null;
  }

  private page(at: string, t: TableSpec, where: (doc: AuthDoc) => boolean, given: unknown, sortBy?: unknown): Page {
    const opts = (given ?? {}) as { numItems?: unknown; cursor?: unknown };
    if (typeof opts.numItems !== "number" || !(opts.cursor === null || typeof opts.cursor === "string")) throw new Error(`${at}: paginationOpts has to be { numItems, cursor } (a string, or null for the first page)`);
    let field = "_creationTime";
    let sign = 1;
    if (sortBy !== undefined) {
      const by = this.known(`${at}: sortBy`, sortBy, ["field", "direction"]);
      if (by.direction !== "asc" && by.direction !== "desc") throw new Error(`${at}: sortBy.direction is "asc" or "desc"`);
      // As Convex's: `createdAt` is the time the document was written.
      if (by.field !== "createdAt" && by.field !== "_creationTime") field = by.field === "_id" ? "_id" : this.column(at, t, String(by.field)).name;
      if (by.direction === "desc") sign = -1;
    }
    type Key = [unknown, number];
    const order = (a: Key, b: Key) => sign * (compare(a[0], b[0]) || a[1] - b[1]);
    const seqs = new Map(this.sql.exec(`SELECT id, seq FROM ${CREATED} WHERE tbl = ?`, t.name).toArray().map((r) => [r.id, r.seq as number]));
    const key = (doc: AuthDoc): Key => [doc[field] ?? null, seqs.get(doc._id)!];
    const after = opts.cursor ? (JSON.parse(opts.cursor) as Key) : null;
    const rows = this.docs(t)
      .filter(where)
      .map((doc) => ({ doc, key: key(doc) }))
      .filter((r) => !after || order(r.key, after) > 0)
      .sort((a, b) => order(a.key, b.key));
    const page = rows.slice(0, opts.numItems);
    return { page: page.map((r) => r.doc), isDone: page.length === rows.length, continueCursor: page.length ? JSON.stringify(page[page.length - 1]!.key) : (opts.cursor ?? "") };
  }

  private create(at: string, t: TableSpec, data: unknown, args: Record<string, unknown>): AuthDoc {
    const row = this.fields(at, t, data);
    const select = this.select(at, t, args.select);
    const missing = t.columns.filter((c) => c.name !== "id" && c.notNull && row[c.name] === undefined);
    if (missing.length) throw new Error(`${at}: ${t.name} needs ${missing.map((c) => c.name).join(", ")} (ember/auth.config.ts)`);
    this.available(t, row);
    if (args.unique !== undefined && !list("string", args.unique)) throw new Error(`${at}: unique has to be a list of fields`);
    const docs = this.docs(t);
    const taken = (fields: readonly string[]) => fields.every((f) => (row[f] ?? null) !== null) && docs.some((d) => fields.every((f) => d[f] === row[f]));
    for (const f of (args.unique ?? []) as string[]) if (taken([this.column(at, t, f).name])) throw new Error(`${t.name} ${f} already exists`);
    if (t.key === "account") {
      const [provider, account] = ["providerId", "accountId"].map((f) => t.columns.find((c) => c.field === f)!.name) as [string, string];
      if (taken([provider, account])) throw new Error(`${t.name} with ${provider} ${JSON.stringify(row[provider])} and ${account} ${JSON.stringify(row[account])} already exists`);
    }
    for (const i of t.indexes) if (i.unique && i.columns.length > 1 && taken(i.columns)) throw new Error(`${t.name} ${i.columns.join(", ")} already exists (unique constraint)`);
    const id = this.newId(t);
    const names = Object.keys(row);
    const cols = [...(id === undefined ? [] : ["id"]), ...names];
    const values = [...(id === undefined ? [] : [id]), ...names.map((n) => this.encode(t.columns.find((c) => c.name === n)!, row[n]))];
    const made = this.write(at, t, row, `INSERT INTO ${q(t.name)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...values)[0]!;
    this.sql.exec(`INSERT OR REPLACE INTO ${CREATED} (tbl, id, at) VALUES (?, ?, ?)`, t.name, made.id, this.now());
    return select(this.docs(t).at(-1)!);
  }

  private update(at: string, t: TableSpec, doc: AuthDoc, update: Row): AuthDoc {
    for (const i of t.indexes) {
      const field = i.unique && i.columns.length > 1 ? i.columns.find((f) => f in update && (update[f] ?? undefined) !== doc[f]) : undefined;
      if (field) throw new Error(`Cannot update ${t.name}.${field}: it is part of the compound unique index [${i.columns.join(", ")}], which the Convex adapter only enforces on create. Delete the row and create a new one instead.`);
    }
    this.available(t, update, doc);
    const names = Object.keys(update);
    if (names.length) {
      const values = names.map((n) => this.encode(t.columns.find((c) => c.name === n)!, update[n]));
      this.write(at, t, update, `UPDATE ${q(t.name)} SET ${names.map((n) => `${q(n)} = ?`).join(", ")} WHERE "id" = ?`, ...values, doc._id);
    }
    return this.docs(t).find((d) => d._id === doc._id)!;
  }

  private remove(t: TableSpec, doc: AuthDoc): void {
    this.sql.exec(`DELETE FROM ${q(t.name)} WHERE "id" = ?`, doc._id);
  }

  private isUnique(t: TableSpec, c: ColumnSpec): boolean {
    return c.unique || t.indexes.some((i) => i.unique && i.columns.length === 1 && i.columns[0] === c.name);
  }

  /** The unique fields of a write, before SQLite's own check, whose message is another. */
  private available(t: TableSpec, row: Row, self?: AuthDoc): void {
    for (const c of t.columns) {
      if ((row[c.name] ?? null) === null || !this.isUnique(t, c)) continue;
      if (this.docs(t).some((d) => d[c.name] === row[c.name] && d._id !== self?._id)) throw new Error(`${t.name} ${c.name} already exists (unique constraint)`);
    }
  }

  private newId(t: TableSpec): string | undefined {
    if (usesNumericIds(this.options)) return undefined; // the rowid
    const own = this.options.advanced?.database?.generateId as unknown;
    const id: unknown = typeof own === "function" ? own({ model: t.key }) : own === "uuid" ? crypto.randomUUID() : generateId();
    return typeof id === "string" ? id : generateId();
  }

  /** A write that the Auth DO refuses says why: what Convex's component would have taken. */
  private write(at: string, t: TableSpec, row: Row, query: string, ...values: unknown[]): Row[] {
    try {
      const rows = this.sql.exec(`${query} RETURNING "id"`, ...values).toArray();
      if (t.key === "user") for (const r of rows) this.users.push(String(r.id));
      return rows;
    } catch (e) {
      const why = (e as Error).message;
      if (why.includes("FOREIGN KEY")) {
        const lost = t.columns.find((c) => c.references && (row[c.name] ?? null) !== null && !this.sql.exec(`SELECT 1 FROM ${q(c.references.table)} WHERE ${q(c.references.column)} = ?`, row[c.name]).toArray().length);
        if (lost) throw new Error(`${at}: ${t.name}.${lost.name}: there is no ${lost.references!.table} ${JSON.stringify(row[lost.name])}. Ember's auth tables have references (Convex's component has none): create that row first`, { cause: e });
      }
      if (why.includes(SSO_PROVIDER_ID_IN_USE)) throw new Error(`${at}: this providerId is still used by linked accounts or by another sign-in method (${SSO_PROVIDER_ID_IN_USE})`, { cause: e });
      try {
        organizationRefusal(e);
      } catch (refused) {
        if (refused instanceof APIError) throw new Error(`${at}: ${refused.message} (Ember refuses it in production too; Convex's component does not)`, { cause: refused });
      }
      throw e;
    }
  }
}
