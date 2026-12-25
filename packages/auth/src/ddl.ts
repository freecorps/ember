/**
 * Better Auth merged schema (core + plugins + additionalFields) → SQLite DDL for the `Auth` DO,
 * plus an additive migrator.
 *
 * Pure: needs only the options object (`getAuthTablesWithResolvedIndexes`, an internal Better Auth
 * entry point, hence the pinned minor version).
 */
import type { BetterAuthOptions } from "better-auth";
import type { BetterAuthDBSchema, DBFieldAttribute } from "@better-auth/core/db";
import { getAuthTablesWithResolvedIndexes } from "@better-auth/core/db/internal";
import { socialProviderList } from "@better-auth/core/social-providers";

export type ColumnSpec = {
  name: string;
  /** Better Auth field key (before `fieldName` renames). */
  field: string;
  sqlType: "TEXT" | "INTEGER" | "REAL";
  /** Better Auth field type (`date`, `boolean`, `string`, ...); absent for `id`. */
  kind?: string;
  notNull: boolean;
  unique: boolean;
  primaryKey?: boolean;
  /** Literal default usable in `ALTER TABLE ADD COLUMN ... DEFAULT` (functions are not). */
  defaultLiteral?: string | number;
  references?: { table: string; column: string; onDelete: string };
};
export type TableSpec = {
  /** Logical Better Auth model key (e.g. "user", "member"). */
  key: string;
  /** Physical table name (`modelName`). */
  name: string;
  columns: ColumnSpec[];
  indexes: { name: string; columns: string[]; unique: boolean }[];
};

export const usesNumericIds = (options: BetterAuthOptions) =>
  options.advanced?.database?.generateId === "serial" ||
  (options.advanced?.database as { useNumberId?: boolean } | undefined)?.useNumberId === true;

const sqlTypeFor = (field: DBFieldAttribute): ColumnSpec["sqlType"] => {
  if (field.type === "number") return "INTEGER"; // INTEGER affinity stores floats too
  if (field.type === "boolean") return "INTEGER"; // 0/1 (adapter: supportsBooleans false)
  return "TEXT"; // string, date (ISO), json, arrays, enums
};

const literalDefault = (field: DBFieldAttribute): string | number | undefined => {
  const d = field.defaultValue;
  if (typeof d === "boolean") return d ? 1 : 0;
  if (typeof d === "number") return d;
  if (typeof d === "string") return d;
  return undefined;
};

/**
 * Per options object: the Auth DO's boot (fingerprint, migration, journal triggers) and its imports read the specs of
 * the same options several times, and resolving Better Auth's tables walks every plugin's schema. Callers must not
 * mutate the result.
 */
const specsCache = new WeakMap<BetterAuthOptions, TableSpec[]>();

export function tableSpecs(options: BetterAuthOptions): TableSpec[] {
  let specs = specsCache.get(options);
  if (!specs) {
    specs = computeTableSpecs(options);
    specsCache.set(options, specs);
  }
  return specs;
}

function computeTableSpecs(options: BetterAuthOptions): TableSpec[] {
  const { tables, indexesByTable } = getAuthTablesWithResolvedIndexes(options);
  const numericIds = usesNumericIds(options);
  const specs: TableSpec[] = [];
  const ordered = Object.entries(tables as BetterAuthDBSchema).sort(
    ([, a], [, b]) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER),
  );
  for (const [key, table] of ordered) {
    if (table.disableMigrations) continue;
    const columns: ColumnSpec[] = [
      { name: "id", field: "id", sqlType: numericIds ? "INTEGER" : "TEXT", notNull: true, unique: false, primaryKey: true },
    ];
    const indexes: TableSpec["indexes"] = [];
    for (const [fieldKey, field] of Object.entries(table.fields)) {
      const name = field.fieldName ?? fieldKey;
      if (name === "id") continue;
      let sqlType = sqlTypeFor(field);
      let references: ColumnSpec["references"];
      let kind = String(field.type);
      if (field.references) {
        const target = tables[field.references.model];
        const targetField = field.references.field;
        references = {
          table: target?.modelName ?? field.references.model,
          column: target?.fields[targetField]?.fieldName ?? targetField,
          onDelete: field.references.onDelete ?? "cascade",
        };
        // An integer in the table, text for everybody who reads it, whatever type the field declares (Better Auth too).
        if (targetField === "id" && numericIds) [sqlType, kind] = ["INTEGER", "string"];
      }
      const col: ColumnSpec = { name, field: fieldKey, sqlType, kind, notNull: field.required !== false, unique: field.unique === true };
      const def = literalDefault(field);
      if (def !== undefined) col.defaultLiteral = def;
      if (references) col.references = references;
      columns.push(col);
      if (field.index && !field.unique) indexes.push({ name: `${table.modelName}_${name}_idx`, columns: [name], unique: false });
    }
    for (const idx of indexesByTable.get(key) ?? []) {
      indexes.push({ name: idx.name, columns: [...idx.columns], unique: idx.unique === true });
    }
    specs.push({ key, name: table.modelName, columns, indexes });
  }
  return specs;
}

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const lit = (v: string | number) => (typeof v === "number" ? String(v) : `'${v.replaceAll("'", "''")}'`);

/**
 * `shards`: the N > 1 DDL (docs/design/auth-sharding.md §6.2, #217 c5a). The organization tier's references to the user
 * table (`ORG_USER_REFS`) are omitted, since those rows live on the organization's shard and the user on its home; and
 * the indexes of those four tables are named with an `_s` suffix, on every shard at every N > 1, so that c7's rebuild of
 * an N = 1 database never meets its old names (§6.2 "Index names"). `tableSpecs` itself never changes (A5-7).
 */
export type DDLOptions = { withReferences?: boolean; shards?: boolean };

/** §6.2: the org-tier columns that reference the user table, by schema key; omitted from the N > 1 DDL. */
export const ORG_USER_REFS: Readonly<Record<string, string>> = { member: "userId", teamMember: "userId", invitation: "inviterId", ssoProvider: "userId" };

/** A table as the DDL of `opts` creates it: at N > 1, §6.2's four tables without their user reference, indexes `_s`. */
function ddlSpec(t: TableSpec, userTable: string | undefined, opts?: DDLOptions): TableSpec {
  if (!opts?.shards || !Object.hasOwn(ORG_USER_REFS, t.key)) return t;
  const field = ORG_USER_REFS[t.key];
  const columns = t.columns.map((c) => {
    if (c.field !== field || c.references?.table !== userTable) return c;
    const { references: _omitted, ...rest } = c;
    return rest;
  });
  return { ...t, columns, indexes: t.indexes.map((i) => ({ ...i, name: `${i.name}_s` })) };
}

/** `tableSpecs` as the DDL of `opts` creates the tables (`ddlSpec`). */
function ddlSpecs(options: BetterAuthOptions, opts?: DDLOptions): TableSpec[] {
  const specs = tableSpecs(options);
  const user = specs.find((t) => t.key === "user")?.name;
  return specs.map((t) => ddlSpec(t, user, opts));
}

export function columnDDL(c: ColumnSpec, { withReferences = true }: DDLOptions = {}) {
  let s = `${q(c.name)} ${c.sqlType}`;
  if (c.primaryKey) s += " PRIMARY KEY";
  if (c.notNull && !c.primaryKey) s += " NOT NULL";
  if (c.unique) s += " UNIQUE";
  if (withReferences && c.references) {
    s += ` REFERENCES ${q(c.references.table)}(${q(c.references.column)}) ON DELETE ${c.references.onDelete.toUpperCase()}`;
  }
  return s;
}

/**
 * Indexes of the Auth DO only (not in `TableSpec.indexes`, so the org shards' replicas and codegen do not change), by
 * table key and field:
 * - `user(createdAt)`, the order of the dashboard's user list (`listUsers`: newest first, a page without sorting the
 *   table);
 * - `rateLimit(lastRequest)`, Better Auth's prune of expired buckets (`DELETE ... WHERE lastRequest < ?`, run whenever
 *   a bucket's window restarts), which would otherwise scan every bucket (#285);
 * - `subscription(referenceId)` (the stripe plugin's), whose subscriptions an organization's or a user's are: the plugin's
 *   own lists and `ctx.authAdmin`'s reads (#235), which would otherwise scan the table.
 * `CREATE INDEX IF NOT EXISTS`: an existing database gets it on the next boot (the schema fingerprint changes).
 */
const EXTRA_INDEXES: Readonly<Record<string, string>> = { user: "createdAt", rateLimit: "lastRequest", subscription: "referenceId" };

const extraIndexes = (t: TableSpec): TableSpec["indexes"] => {
  const field = Object.hasOwn(EXTRA_INDEXES, t.key) ? EXTRA_INDEXES[t.key] : undefined;
  const col = field === undefined ? undefined : t.columns.find((c) => c.field === field);
  if (!col || t.indexes.some((i) => i.columns[0] === col.name)) return [];
  return [{ name: `${t.name}_${col.name}_idx`, columns: [col.name], unique: false }];
};

const indexDDL = (t: TableSpec) =>
  [...t.indexes, ...extraIndexes(t)].map(
    (i) => `CREATE ${i.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${q(i.name)} ON ${q(t.name)} (${i.columns.map(q).join(", ")})`,
  );

export function createTableDDL(t: TableSpec, opts?: DDLOptions) {
  const cols = t.columns.map((c) => "  " + columnDDL(c, opts)).join(",\n");
  return [`CREATE TABLE IF NOT EXISTS ${q(t.name)} (\n${cols}\n)`, ...indexDDL(t)];
}

/** Full DDL for a fresh `Auth` DO (also what the CLI writes as the baseline migration). */
export function schemaDDL(options: BetterAuthOptions, opts?: DDLOptions) {
  return ddlSpecs(options, opts).flatMap((t) => createTableDDL(t, opts));
}

/** Minimal surface of DO `ctx.storage.sql`. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export class AuthMigrationError extends Error {
  constructor(readonly problems: string[]) {
    super(`Auth schema change needs a manual migration:\n- ${problems.join("\n- ")}`);
    this.name = "AuthMigrationError";
  }
}

export type MigrateOptions = DDLOptions & {
  /**
   * Drop and recreate incompatible tables (tests / adapter conformance only). With integer ids, those of the rows dropped
   * can be given again: a `DROP` fires no delete trigger (`id-floor.ts`).
   */
  destructive?: boolean;
};

type ColInfo = { name: string; type: string; notnull: number; pk: number };

/**
 * Plan the changes needed to bring `sql` to `options`' schema. Additive changes are returned as
 * statements; anything destructive or unsafe is reported in `problems`:
 * - column type change, or an existing NOT NULL column the schema no longer has / made optional;
 * - a new required column without a literal default on a table that already has rows;
 * - a changed foreign key.
 * Columns the schema dropped are kept (nullable leftovers are harmless). Columns added later are
 * always nullable in SQLite (ALTER TABLE cannot add NOT NULL without a default); Better Auth still
 * enforces `required` on writes. UNIQUE on an added column becomes a unique index.
 */
export function planMigration(sql: SqlLike, options: BetterAuthOptions, { withReferences = true, shards = false }: DDLOptions = {}) {
  const statements: string[] = [];
  const problems: string[] = [];
  const rebuild: TableSpec[] = [];
  for (const t of ddlSpecs(options, { shards })) {
    const existing = sql.exec(`PRAGMA table_info(${q(t.name)})`).toArray() as unknown as ColInfo[];
    if (existing.length === 0) {
      statements.push(...createTableDDL(t, { withReferences }));
      continue;
    }
    const tableProblems: string[] = [];
    const byName = new Map(existing.map((c) => [c.name, c]));
    const wanted = new Map(t.columns.map((c) => [c.name, c]));
    for (const c of t.columns) {
      const e = byName.get(c.name);
      if (!e) continue;
      if (e.type.toUpperCase() !== c.sqlType) tableProblems.push(`${t.name}.${c.name}: type ${e.type} -> ${c.sqlType}`);
      if (e.notnull && !c.notNull && !c.primaryKey) tableProblems.push(`${t.name}.${c.name}: NOT NULL column became optional`);
      if (Boolean(e.pk) !== Boolean(c.primaryKey)) tableProblems.push(`${t.name}.${c.name}: primary key changed`);
    }
    for (const e of existing) {
      if (!wanted.has(e.name) && e.notnull && !e.pk) tableProblems.push(`${t.name}.${e.name}: NOT NULL column removed from the schema`);
    }
    const wantFk = withReferences
      ? t.columns
          .filter((c) => c.references && byName.has(c.name))
          .map((c) => `${c.name}>${c.references!.table}.${c.references!.column}`)
          .sort()
          .join(",")
      : "";
    const haveFk = (sql.exec(`PRAGMA foreign_key_list(${q(t.name)})`).toArray() as { from: string; table: string; to: string }[])
      .map((r) => `${r.from}>${r.table}.${r.to}`)
      .sort()
      .join(",");
    if (wantFk !== haveFk) {
      // §6.2, #217 c5a: an N = 1 database keeps the org tier's user references; only `ember auth shards enable` (c7,
      // #332) rebuilds them away, never a boot (D-85: fail closed).
      const why = shards && Object.hasOwn(ORG_USER_REFS, t.key) ? `; an N = 1 database moves to Auth shards only through \`ember auth shards enable\` (#217 c7, #332), which rebuilds this table without its user reference` : "";
      tableProblems.push(`${t.name}: foreign keys changed (${haveFk || "none"} -> ${wantFk || "none"})${why}`);
    }

    const added = t.columns.filter((c) => !byName.has(c.name));
    let hasRows: boolean | undefined;
    for (const c of added) {
      if (c.notNull && c.defaultLiteral === undefined) {
        hasRows ??= sql.exec(`SELECT 1 FROM ${q(t.name)} LIMIT 1`).toArray().length > 0;
        if (hasRows) tableProblems.push(`${t.name}.${c.name}: new required column without a default on a non-empty table`);
      }
    }
    if (tableProblems.length) {
      problems.push(...tableProblems);
      rebuild.push(t);
      continue;
    }
    for (const c of added) {
      let s = `ALTER TABLE ${q(t.name)} ADD COLUMN ${q(c.name)} ${c.sqlType}`;
      if (c.defaultLiteral !== undefined) s += ` DEFAULT ${lit(c.defaultLiteral)}`;
      if (withReferences && c.references) {
        s += ` REFERENCES ${q(c.references.table)}(${q(c.references.column)}) ON DELETE ${c.references.onDelete.toUpperCase()}`;
      }
      statements.push(s);
      if (c.unique) {
        const sfx = shards && Object.hasOwn(ORG_USER_REFS, t.key) ? "_s" : "";
        statements.push(`CREATE UNIQUE INDEX IF NOT EXISTS ${q(`${t.name}_${c.name}_unique${sfx}`)} ON ${q(t.name)} (${q(c.name)})`);
      }
    }
    statements.push(...indexDDL(t));
  }
  return { statements, problems, rebuild };
}

/**
 * Apply the additive plan. Throws `AuthMigrationError` (and changes nothing) when the plan has
 * problems, unless `destructive` is set, which drops and recreates the offending tables.
 */
export function migrate(sql: SqlLike, options: BetterAuthOptions, { destructive = false, withReferences = true, shards = false }: MigrateOptions = {}) {
  const plan = planMigration(sql, options, { withReferences, shards });
  if (plan.problems.length && !destructive) throw new AuthMigrationError(plan.problems);
  const applied: string[] = [];
  const run = (s: string) => {
    sql.exec(s);
    applied.push(s);
  };
  for (const t of plan.rebuild) {
    run(`DROP TABLE IF EXISTS ${q(t.name)}`);
    createTableDDL(t, { withReferences }).forEach(run);
  }
  plan.statements.forEach(run);
  return applied;
}

/** Stable fingerprint of the schema, so the DO can skip PRAGMA introspection on every boot. */
export async function schemaFingerprint(options: BetterAuthOptions, opts?: DDLOptions): Promise<string> {
  const text = schemaDDL(options, opts).join(";\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Table written by the user-table triggers; read by the runtime's auth outbox (`USER_JOURNAL_TABLE`). */
export const USER_JOURNAL_TABLE = "_ember_user_journal";

/**
 * Profile-sync crash gap (PLAN §9): triggers journal every insert/update/delete of the user table in the same
 * transaction as the write, so a change whose `databaseHooks.*.after` never ran (the DO died in between) is still
 * known and recovered by the outbox alarm. Run on every boot: each trigger is dropped and re-created, so its body
 * (the delete trigger's column list and date/boolean conversions) always matches the current user table; an
 * additive migration (ADD COLUMN) keeps old triggers and a kind change is not in `schemaFingerprint`. Run the
 * statements in one transaction so no write slips in between a DROP and its CREATE.
 */
export function userJournalDDL(options: BetterAuthOptions, hidden: ReadonlySet<string> = new Set()): string[] {
  const user = tableSpecs(options).find((t) => t.key === "user");
  if (!user) return [];
  // Hidden fields (`hidden.ts`) never reach the outbox: not even in the old row of a delete.
  const columns = user.columns.filter((c) => !hidden.has(c.field));
  const t = q(user.name);
  const now = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  // A delete keeps the old row (the user is gone when the alarm recovers it), shaped like the hook's argument:
  // field keys, dates as ms, booleans as JSON booleans. json_object takes at most 63 pairs.
  const value = (c: ColumnSpec) => {
    const col = `OLD.${q(c.name)}`;
    if (c.kind === "date") return `CAST((julianday(${col}) - 2440587.5) * 86400000 AS INTEGER)`;
    if (c.kind === "boolean") return `CASE WHEN ${col} IS NULL THEN NULL WHEN ${col} THEN json('true') ELSE json('false') END`;
    // An integer id the row refers to (`generateId: "serial"`): text, as the hook's argument has it.
    if (c.kind === "string" && c.sqlType === "INTEGER") return `CAST(${col} AS TEXT)`;
    return col;
  };
  const old = `json_object(${columns.slice(0, 63).map((c) => `'${c.field.replaceAll("'", "''")}', ${value(c)}`).join(", ")})`;
  const insert = (event: string, row: "NEW" | "OLD", data: string) =>
    `INSERT INTO "${USER_JOURNAL_TABLE}" (user_id, event, at, data) VALUES (${row}.id, '${event}', ${now}, ${data})`;
  return [
    `CREATE TABLE IF NOT EXISTS "${USER_JOURNAL_TABLE}" (seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL, data TEXT)`,
    `DROP TRIGGER IF EXISTS "${USER_JOURNAL_TABLE}_create"`,
    `CREATE TRIGGER "${USER_JOURNAL_TABLE}_create" AFTER INSERT ON ${t} BEGIN ${insert("create", "NEW", "NULL")}; END`,
    `DROP TRIGGER IF EXISTS "${USER_JOURNAL_TABLE}_update"`,
    `CREATE TRIGGER "${USER_JOURNAL_TABLE}_update" AFTER UPDATE ON ${t} BEGIN ${insert("update", "NEW", "NULL")}; END`,
    `DROP TRIGGER IF EXISTS "${USER_JOURNAL_TABLE}_delete"`,
    `CREATE TRIGGER "${USER_JOURNAL_TABLE}_delete" AFTER DELETE ON ${t} BEGIN ${insert("delete", "OLD", old)}; END`,
  ];
}

/**
 * Profile sync off (no `onUserChange`): the user journal triggers an earlier boot installed are dropped, so a user write
 * no longer writes and deletes a journal row for nothing. The journal table stays (the outbox discards its rows).
 */
export function userJournalDropDDL(): string[] {
  return ["create", "update", "delete"].map((e) => `DROP TRIGGER IF EXISTS "${USER_JOURNAL_TABLE}_${e}"`);
}

/** The SSO guard's refusal (`ssoGuardDDL`), which the adapter answers as a 422 with this code. */
export const SSO_PROVIDER_ID_IN_USE = "SSO_PROVIDER_ID_IN_USE";
const SSO_GUARD = "_ember_sso_provider";
const SSO_GUARD_TRIGGERS = ["ins", "upd", "del", "moved"] as const;

/**
 * sso (`@better-auth/sso`) at N = 1 (#408): an SSO callback signs in whoever owns `(providerId, accountId)`, and
 * `/sso/register` only checks that no `ssoProvider` row has the providerId. So a provider's accounts go with its row,
 * whatever deletes it, and a providerId that accounts still use cannot be taken:
 * - `del`: an `ssoProvider` row deleted (the user deletion's `ON DELETE CASCADE` on `ssoProvider.userId`, or any other
 *   path) deletes the `account` rows of its providerId, as `/sso/delete-provider` does in its own transaction;
 * - `ins`: a new row whose providerId some `account` row carries is refused (`SSO_PROVIDER_ID_IN_USE`): accounts an
 *   earlier provider row left (a database from before `del`), or another sign-in method's. So is the id of another
 *   sign-in method (`ssoReservedProviderIds`) even before it has an account: `del` deletes every account of the id, and
 *   an SSO provider under a social provider's id would also assert that provider's subjects (Gitar 4933197606);
 * - `upd` and `moved`: a providerId changed in place is both (refused when in use, the old one's accounts deleted).
 * Run on every boot (drop + create in one transaction), like `userJournalDDL`. Auth shards (N > 1) drop them: there an
 * account and its provider live on different shards, and #408's per-provider registry covers them.
 */
export function ssoGuardDDL(options: BetterAuthOptions): string[] {
  const reserved = ssoReservedProviderIds(options);
  const specs = tableSpecs(options);
  const sso = specs.find((t) => t.key === "ssoProvider");
  const account = specs.find((t) => t.key === "account");
  const pid = sso?.columns.find((c) => c.field === "providerId");
  const apid = account?.columns.find((c) => c.field === "providerId");
  if (!sso || !account || !pid || !apid) return ssoGuardDropDDL();
  const t = q(sso.name);
  const p = q(pid.name);
  const ids = reserved.map((id) => `'${id.replaceAll("'", "''")}'`).join(", ");
  const inUse = (row: "NEW") =>
    `SELECT RAISE(ABORT, '${SSO_PROVIDER_ID_IN_USE}') WHERE ${row}.${p} IN (${ids}) OR EXISTS (SELECT 1 FROM ${q(account.name)} WHERE ${q(apid.name)} = ${row}.${p});`;
  const release = `DELETE FROM ${q(account.name)} WHERE ${q(apid.name)} = OLD.${p};`;
  const body: Record<(typeof SSO_GUARD_TRIGGERS)[number], string> = {
    ins: `BEFORE INSERT ON ${t} BEGIN ${inUse("NEW")} END`,
    upd: `BEFORE UPDATE OF ${p} ON ${t} WHEN NEW.${p} IS NOT OLD.${p} BEGIN ${inUse("NEW")} END`,
    moved: `AFTER UPDATE OF ${p} ON ${t} WHEN NEW.${p} IS NOT OLD.${p} BEGIN ${release} END`,
    del: `AFTER DELETE ON ${t} BEGIN ${release} END`,
  };
  return SSO_GUARD_TRIGGERS.flatMap((w) => [`DROP TRIGGER IF EXISTS "${SSO_GUARD}_${w}"`, `CREATE TRIGGER "${SSO_GUARD}_${w}" ${body[w]}`]);
}

/**
 * Better Auth's own non-social account providerIds (sso's `BUILT_IN_ACCOUNT_PROVIDER_IDS`, 1.7.28, which its
 * `/sso/register` refuses too): kept here so a provider row written by any other path is refused as well.
 */
const BUILT_IN_ACCOUNT_PROVIDER_IDS = ["credential", "email-otp", "magic-link", "phone-number", "anonymous", "siwe"];

/**
 * The account providerIds of the other sign-in methods, which an SSO provider may not take, even before any account
 * carries them (Mira 4933454095: a provider row first, then the method's accounts, then the row's deletion): Better
 * Auth's built-in ids, every social provider it ships (configured or not: one enabled later would share the id), the
 * app's own `socialProviders` keys, genericOAuth's providers and every installed plugin's own id (the id a plugin
 * names its accounts by). A plugin writing accounts under an id that is none of these is not covered before its first
 * account; the `ins` rule refuses that id from then on.
 */
export function ssoReservedProviderIds(options: BetterAuthOptions): string[] {
  const generic = (options.plugins ?? []).flatMap((p) => {
    const config = p.id === "generic-oauth" ? (p.options as { config?: unknown } | undefined)?.config : undefined;
    return Array.isArray(config) ? config.map((c) => (c as { providerId?: unknown }).providerId).filter((id): id is string => typeof id === "string") : [];
  });
  const plugins = (options.plugins ?? []).map((p) => p.id).filter((id): id is string => typeof id === "string" && id !== "sso");
  return [...new Set([...BUILT_IN_ACCOUNT_PROVIDER_IDS, ...socialProviderList, ...Object.keys(options.socialProviders ?? {}), ...generic, ...plugins])].sort();
}

/** No sso plugin, or Auth shards (N > 1): the triggers `ssoGuardDDL` installs are dropped. */
export function ssoGuardDropDDL(): string[] {
  return SSO_GUARD_TRIGGERS.map((w) => `DROP TRIGGER IF EXISTS "${SSO_GUARD}_${w}"`);
}

/** Table written by the replication triggers; the runtime gets its name from `authReplicaSpec(config).journal`. */
export const REPLICA_JOURNAL_TABLE = "_ember_replica_journal";

/**
 * `event` of the journal row `replicaJournalDDL` writes when replication is turned on (first time, or after being off):
 * the runtime resyncs every organization.
 */
export const REPLICA_RESYNC_EVENT = "resync";

/** Models whose writes the replication triggers journal (PLAN §22 L3); `subscription` only when the app asks (#235). */
export const REPLICATED_MODELS = ["organization", "member", "invitation", "team", "teamMember", "user", "subscription"] as const;

const replicaTrigger = (model: string, what: string) => `"${REPLICA_JOURNAL_TABLE}_${model}_${what}"`;

/** Drops the replication triggers (replication turned off: nothing would consume the journal). */
export function replicaJournalDropDDL(): string[] {
  const out: string[] = [];
  for (const m of REPLICATED_MODELS) for (const w of ["ins", "upd", "del"]) out.push(`DROP TRIGGER IF EXISTS ${replicaTrigger(m, w)}`);
  for (const m of ["team", "organization"]) out.push(`DROP TRIGGER IF EXISTS ${replicaTrigger(m, "bdel")}`);
  return out;
}

/**
 * Organization replication (PLAN §22 L3, the crash gap of §9 closed the same way): triggers journal every write to the
 * organization tables and the user table in the same transaction as the write, with the organization it belongs to
 * (`org`) and, for members and team members, the user (`user_id`). The runtime converts the journal into replication
 * rows from the alarm (current state of each row), so a change survives a crash right after its write and no Better
 * Auth hook is needed. Run on every boot (drop + create in one transaction), like `userJournalDDL`. A boot that finds
 * no trigger (replication was off, or never on) journals a `resync` row first (`REPLICA_RESYNC_EVENT`).
 *
 * - a row moved to another organization (an update of `organizationId`) journals a delete for the old one;
 * - a team member's organization is its team's; a team deleted with its members (cascade) journals their deletes
 *   *before* the delete (`team_bdel`), since the cascaded rows can no longer find their team;
 * - `copy` (N Auth shards, #217 c5b2, §6.5): the member-user copy table. A user's replica row then comes from the copy
 *   on the org's home, never from the user table: the copy's `rep` (D-94: exactly the spec's user fields) changing
 *   journals the user, and the user table journals nothing (its home is not where its orgs' replicas come from);
 * - `subscriptions` (`ember.replicate.subscription`, #235): the stripe plugin's rows whose `referenceId` is an
 *   organization of this database when they are written. A user's writes no journal row, so it never reaches a shard. A
 *   subscription older than its organization (an import) is journaled by the organization's insert; and since Better Auth
 *   keeps the ended subscriptions of an organization it deletes, their deletes are journaled before it (`organization_bdel`).
 */
export function replicaJournalDDL(options: BetterAuthOptions, copy: string | null = null, subscriptions = false): string[] {
  const specs = new Map(tableSpecs(options).map((t) => [t.key, t]));
  const org = specs.get("organization");
  const member = specs.get("member");
  if (!org || !member) throw new Error("auth: ember.replicate.organization needs the organization() plugin in auth.config.ts");
  const subscription = subscriptions ? specs.get("subscription") : undefined;
  if (subscriptions && !subscription) throw new Error("auth: ember.replicate.subscription needs the stripe() plugin with subscription.enabled in auth.config.ts");
  const col = (t: TableSpec, field: string) => q(t.columns.find((c) => c.field === field)?.name ?? field);
  const now = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  const J = `"${REPLICA_JOURNAL_TABLE}"`;
  const values = (model: string, row: string, event: string, orgExpr: string, userExpr: string) =>
    `INSERT INTO ${J} (model, row_id, event, org, user_id, at) VALUES ('${model}', ${row}.${q("id")}, '${event}', ${orgExpr}, ${userExpr}, ${now})`;
  const out: string[] = [
    // `row_id`, `org`, `user_id` without a type: numeric ids stay numbers.
    `CREATE TABLE IF NOT EXISTS ${J} (seq INTEGER PRIMARY KEY AUTOINCREMENT, model TEXT NOT NULL, row_id NOT NULL, event TEXT NOT NULL, org, user_id, at INTEGER NOT NULL)`,
    // Replication just turned on (first time, or again after being off: the previous boot left no triggers): writes
    // made meanwhile were never journaled, so the journal asks the runtime for a resync of every organization. Each kind
    // of trigger is looked for: a version from before `subscriptions` drops the organization's and leaves the others.
    `INSERT INTO ${J} (model, row_id, event, org, user_id, at) SELECT '*', '*', '${REPLICA_RESYNC_EVENT}', NULL, NULL, ${now} WHERE ${(subscription ? ["organization", "subscription"] : ["organization"]).map((m) => `NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = '${replicaTrigger(m, "ins").slice(1, -1)}')`).join(" OR ")}`,
    ...replicaJournalDropDDL(),
  ];
  const trigger = (model: string, what: "ins" | "upd" | "del" | "bdel", t: TableSpec, body: string[]) => {
    const when = { ins: "AFTER INSERT", upd: "AFTER UPDATE", del: "AFTER DELETE", bdel: "BEFORE DELETE" }[what];
    out.push(`CREATE TRIGGER ${replicaTrigger(model, what)} ${when} ON ${q(t.name)} BEGIN ${body.join("; ")}; END`);
  };
  // Organization-scoped models: the organization is a column of the row.
  const scoped = (model: string, user: string | null) => {
    const t = specs.get(model);
    if (!t) return;
    const o = (row: string) => `${row}.${col(t, "organizationId")}`;
    const u = (row: string) => (user ? `${row}.${col(t, user)}` : "NULL");
    trigger(model, "ins", t, [values(model, "NEW", "upsert", o("NEW"), u("NEW"))]);
    trigger(model, "upd", t, [
      `INSERT INTO ${J} (model, row_id, event, org, user_id, at) SELECT '${model}', OLD.${q("id")}, 'delete', ${o("OLD")}, ${u("OLD")}, ${now} WHERE ${o("OLD")} IS NOT ${o("NEW")}${user ? ` OR ${u("OLD")} IS NOT ${u("NEW")}` : ""}`,
      values(model, "NEW", "upsert", o("NEW"), u("NEW")),
    ]);
    trigger(model, "del", t, [values(model, "OLD", "delete", o("OLD"), u("OLD"))]);
  };
  const reference = subscription && col(subscription, "referenceId");
  /** Every subscription of the organization `row`, by the index on `referenceId`. */
  const subscriptionsOf = (event: string, row: string) =>
    subscription ? [`INSERT INTO ${J} (model, row_id, event, org, user_id, at) SELECT 'subscription', ${q("id")}, '${event}', ${row}.${q("id")}, NULL, ${now} FROM ${q(subscription.name)} WHERE ${reference} = ${row}.${q("id")}`] : [];
  trigger("organization", "ins", org, [values("organization", "NEW", "upsert", `NEW.${q("id")}`, "NULL"), ...subscriptionsOf("upsert", "NEW")]);
  trigger("organization", "upd", org, [values("organization", "NEW", "upsert", `NEW.${q("id")}`, "NULL")]);
  trigger("organization", "del", org, [values("organization", "OLD", "delete", `OLD.${q("id")}`, "NULL")]);
  if (subscription) {
    trigger("organization", "bdel", org, subscriptionsOf("delete", "OLD"));
    const own = (event: string, row: string, and = "") =>
      `INSERT INTO ${J} (model, row_id, event, org, user_id, at) SELECT 'subscription', ${row}.${q("id")}, '${event}', ${row}.${reference}, NULL, ${now} WHERE EXISTS (SELECT 1 FROM ${q(org.name)} WHERE ${q("id")} = ${row}.${reference})${and}`;
    trigger("subscription", "ins", subscription, [own("upsert", "NEW")]);
    trigger("subscription", "upd", subscription, [own("delete", "OLD", ` AND OLD.${reference} IS NOT NEW.${reference}`), own("upsert", "NEW")]);
    trigger("subscription", "del", subscription, [own("delete", "OLD")]);
  }
  scoped("member", "userId");
  scoped("invitation", null);
  scoped("team", null);
  const team = specs.get("team");
  const tm = specs.get("teamMember");
  if (team && tm) {
    const orgOf = (row: string) => `(SELECT ${col(team, "organizationId")} FROM ${q(team.name)} WHERE ${q("id")} = ${row}.${col(tm, "teamId")})`;
    const u = (row: string) => `${row}.${col(tm, "userId")}`;
    trigger("teamMember", "ins", tm, [values("teamMember", "NEW", "upsert", orgOf("NEW"), u("NEW"))]);
    trigger("teamMember", "upd", tm, [
      `INSERT INTO ${J} (model, row_id, event, org, user_id, at) SELECT 'teamMember', OLD.${q("id")}, 'delete', ${orgOf("OLD")}, ${u("OLD")}, ${now} WHERE OLD.${col(tm, "teamId")} IS NOT NEW.${col(tm, "teamId")}`,
      values("teamMember", "NEW", "upsert", orgOf("NEW"), u("NEW")),
    ]);
    // NULL organization when the team is already gone (a cascade): the team's BEFORE DELETE journaled it.
    trigger("teamMember", "del", tm, [values("teamMember", "OLD", "delete", orgOf("OLD"), u("OLD"))]);
    trigger("team", "bdel", team, [
      `INSERT INTO ${J} (model, row_id, event, org, user_id, at) SELECT 'teamMember', ${q("id")}, 'delete', OLD.${col(team, "organizationId")}, ${col(tm, "userId")}, ${now} FROM ${q(tm.name)} WHERE ${col(tm, "teamId")} = OLD.${q("id")}`,
    ]);
  }
  const user = specs.get("user");
  if (user && copy) {
    // At N > 1 (#217 c5b2, §6.5, RB17) an org's replicas have one source, O: the user rows come from O's member-user copy
    // (its `rep`, D-94), never from the user's home. A delete needs no row: the member rows' deletes remove it there.
    out.push(`CREATE TRIGGER ${replicaTrigger("user", "upd")} AFTER UPDATE OF "rep" ON "${copy}" WHEN NEW."rep" IS NOT OLD."rep" BEGIN ${values("user", "NEW", "upsert", "NULL", `NEW.${q("id")}`)}; END`);
  } else if (user) {
    // A new user has no membership yet (its first one sends it); updates and deletes fan out to its organizations.
    trigger("user", "upd", user, [values("user", "NEW", "upsert", "NULL", `NEW.${q("id")}`)]);
    trigger("user", "del", user, [values("user", "OLD", "delete", "NULL", `OLD.${q("id")}`)]);
  }
  return out;
}
