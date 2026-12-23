/**
 * The uniqueness directory's state on one Auth shard (docs/design/auth-sharding.md §5.1–§5.2, D-c4, #217 c2): the
 * entries of the keys whose directory shard this is, D's tombstones, the home's grants and bindings, and the commit
 * triggers that refuse a key no binding of this request holds. Every function here is synchronous SQL: D's answer to a
 * reserve and the holder's answer to a query each run as one atomic step (§5.2 step 8). Installed only on Auth shards
 * (the `testShards` flag with N > 1): at N = 1 none of these tables or triggers exists.
 */
import type { TableSpec, SqlLike } from "../ddl.ts";
import { enqueue, QUEUE_TABLE, SQL_NOW_MS, type QueueMsg } from "./queues.ts";
import { SSO_INDEX_DDL } from "./sso-domains.ts";

const DIR = "_ember_auth_dir";
const SEEN = "_ember_auth_dir_seen";
const GRANTS = "_ember_auth_req_grants";
const BINDINGS = "_ember_auth_bindings";

/** §5.2: a reserve older than this on D's clock is stale. */
export const RESERVE_MAX_AGE_MS = 60_000;
/** §5.2: D keeps a request id it answered this long after its answer. */
export const TOMBSTONE_MS = 600_000;
/** §5.2 step 7: D asks the holder of a pending entry this old. */
export const PENDING_TIMEOUT_MS = 30_000;
/** §9's status: every entry (a scan: the caller keeps it a while), and the entries pending past the timeout (indexed). */
export const directoryEntries = (sql: SqlLike): number => Number(sql.exec(`SELECT COUNT(*) AS "n" FROM "${DIR}"`).toArray()[0]?.n ?? 0);
export const directoryPending = (sql: SqlLike, now: number): number => Number(sql.exec(`SELECT COUNT(*) AS "n" FROM "${DIR}" WHERE "state" = 1 AND "at" <= ?`, now - PENDING_TIMEOUT_MS).toArray()[0]?.n ?? 0);

export const DIRECTORY_TABLES_DDL = [
  `CREATE TABLE IF NOT EXISTS "${DIR}" ("kind" TEXT NOT NULL, "key" TEXT NOT NULL, "home" INTEGER NOT NULL, "owner" TEXT, "state" INTEGER NOT NULL, "req" TEXT NOT NULL, "disputed" INTEGER NOT NULL DEFAULT 0, "at" INTEGER NOT NULL, PRIMARY KEY ("kind", "key")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${DIR}_check" ON "${DIR}" ("state", "at")`,
  `CREATE INDEX IF NOT EXISTS "${DIR}_disputed" ON "${DIR}" ("disputed") WHERE "disputed" = 1`,
  `CREATE TABLE IF NOT EXISTS "${SEEN}" ("kind" TEXT NOT NULL, "key" TEXT NOT NULL, "req" TEXT NOT NULL, "at" INTEGER NOT NULL, PRIMARY KEY ("kind", "key", "req")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${SEEN}_at" ON "${SEEN}" ("at")`,
  `CREATE TABLE IF NOT EXISTS "${GRANTS}" ("req" TEXT PRIMARY KEY, "kind" TEXT NOT NULL, "key" TEXT NOT NULL, "state" TEXT NOT NULL, "at" INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${GRANTS}_at" ON "${GRANTS}" ("at")`,
  // `dir`: the key's directory shard, so the row change that clears the key knows where its release goes (c2-3).
  `CREATE TABLE IF NOT EXISTS "${BINDINGS}" ("kind" TEXT NOT NULL, "key" TEXT NOT NULL, "owner" TEXT NOT NULL, "bid" TEXT NOT NULL, "dir" INTEGER NOT NULL, PRIMARY KEY ("kind", "key")) WITHOUT ROWID`,
  ...SSO_INDEX_DDL,
];

/**
 * The directory kinds of §5.1, by owner model: the key is its columns' stored values, joined by U+001F. Better Auth
 * stores them normalized (a lowercased email, the username plugin's form), so the key is what SQL `UNIQUE` compares at
 * N = 1. Password accounts are excluded (their key is the user id). A key is owned by its row (`id`), or by `owner`:
 * a wallet's address is the user's, held through one row per chain (#406, D-100: siwe reads it on any chain).
 */
const KINDS: ReadonlyArray<{ kind: string; model: string; fields: readonly string[]; owner?: string; when?: (row: (f: string) => string) => string }> = [
  { kind: "email", model: "user", fields: ["email"] },
  { kind: "username", model: "user", fields: ["username"] },
  { kind: "phone", model: "user", fields: ["phoneNumber"] },
  { kind: "account", model: "account", fields: ["providerId", "accountId"], when: (c) => `${c("providerId")} <> 'credential'` },
  { kind: "passkey", model: "passkey", fields: ["credentialID"] },
  { kind: "wallet", model: "walletAddress", fields: ["address"], owner: "userId" },
  { kind: "slug", model: "organization", fields: ["slug"] },
  { kind: "ssoProvider", model: "ssoProvider", fields: ["providerId"] },
  { kind: "stripeCustomer", model: "user", fields: ["stripeCustomerId"] },
  { kind: "stripeCustomer", model: "organization", fields: ["stripeCustomerId"] },
  { kind: "stripeSubscription", model: "subscription", fields: ["stripeSubscriptionId"] },
];

/** One directory key of a physical table: `kind` over `columns` (physical names). */
export interface KeySpec {
  kind: string;
  table: string;
  columns: readonly string[];
  /** The kind's SQL condition over a row (`NEW`/`OLD`), when it has one. */
  when?: (alias: string) => string;
  /** The owner's column when it is not the row's `id` (one owner, several rows: `wallet`, #406). */
  owner?: string;
}

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
/** A valid trigger name for any table, column and kind. */
const ident = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");

/** The keys of the tables `specs` has (a plugin's model and columns present), by physical names. */
export function keySpecsOf(specs: readonly TableSpec[]): KeySpec[] {
  const out: KeySpec[] = [];
  for (const k of KINDS) {
    const t = specs.find((s) => s.key === k.model);
    const cols = k.fields.map((f) => t?.columns.find((c) => c.field === f)?.name);
    const owner = k.owner ? t?.columns.find((c) => c.field === k.owner)?.name : null;
    if (!t || cols.some((c) => c === undefined) || owner === undefined) continue;
    const byField = (alias: string) => (f: string) => `${alias}.${q(t.columns.find((c) => c.field === f)!.name)}`;
    out.push({ kind: k.kind, table: t.name, columns: cols as string[], ...(k.when ? { when: (a: string) => k.when!(byField(a)) } : {}), ...(owner ? { owner } : {}) });
  }
  return out;
}

/**
 * The key a row (physical column names) holds for `spec`, or null (a column unset, or the kind's condition false). An
 * empty string is a key, as for the trigger's `keyExpr` and for SQL `UNIQUE` at N = 1.
 */
export function keyOf(spec: KeySpec, row: Record<string, unknown>): string | null {
  const values = spec.columns.map((c) => row[c]);
  if (values.some((v) => v === undefined || v === null)) return null;
  if (spec.kind === "account" && row[spec.columns[0]!] === "credential") return null;
  return values.map((v) => String(v)).join("\u001f");
}

const keyExpr = (spec: KeySpec, alias: string) => spec.columns.map((c) => `${alias}.${q(c)}`).join(" || char(31) || ");
const ownerExpr = (spec: KeySpec, alias: string) => `${alias}.${q(spec.owner ?? "id")}`;
/** The owner a row binds `spec`'s key to: its id, or its `owner` column's value (null when unset). */
export function ownerOf(spec: KeySpec, row: Record<string, unknown>): string | null {
  const v = row[spec.owner ?? "id"];
  return v === undefined || v === null ? null : String(v);
}
/** Whether this shard binds `key` to `owner` already: a shared key's later rows (another chain) bind nothing (#406). */
export const boundTo = (sql: SqlLike, kind: string, key: string, owner: string): boolean =>
  sql.exec(`SELECT 1 FROM "${BINDINGS}" WHERE "kind" = ? AND "key" = ? AND "owner" = ?`, kind, key, owner).toArray().length > 0;

/**
 * The commit triggers (§5.1) of shard `self`, per key: an insert or a key change refuses (`RAISE(ABORT)`) unless a
 * binding `(kind, key, owner = NEW.id, bid)` exists with its own grant in state `g` (which the trigger marks `u`) or,
 * co-located, this shard's entry naming the same owner and binding. A delete or a key change clears the old key's
 * binding in the same transaction: the co-located entry goes with it, a remote one gets a `release` in the queue for
 * its directory shard.
 */
export function directoryTriggersDDL(specs: readonly TableSpec[], self: number): string[] {
  const out: string[] = [];
  for (const spec of keySpecsOf(specs)) {
    const name = `_ember_auth_dir_${ident(spec.kind)}_${ident(spec.table)}`;
    const t = q(spec.table);
    const kind = lit(spec.kind);
    // No exemption (D-75): an anonymous user's generated email is a key like any other email.
    const sets = (a: string) => [`${keyExpr(spec, a)} IS NOT NULL`, spec.when?.(a)].filter(Boolean).join(" AND ");
    const [own, gone] = [ownerExpr(spec, "NEW"), ownerExpr(spec, "OLD")];
    const binding = `"kind" = ${kind} AND "key" = ${keyExpr(spec, "NEW")} AND "owner" = ${own}`;
    // A shared key (#406): another row of the same owner here holds it already, under the same binding.
    const held = spec.owner ? ` OR EXISTS (SELECT 1 FROM ${t} x WHERE ${keyExpr(spec, "x")} = ${keyExpr(spec, "NEW")} AND ${ownerExpr(spec, "x")} = ${own})` : "";
    const check = [
      `SELECT RAISE(ABORT, 'AuthDirectory: ${spec.kind} set without a grant of its own request') WHERE NOT EXISTS (SELECT 1 FROM "${BINDINGS}" b WHERE b."kind" = ${kind} AND b."key" = ${keyExpr(spec, "NEW")} AND b."owner" = ${own} AND (`,
      `EXISTS (SELECT 1 FROM "${GRANTS}" g WHERE g."req" = b."bid" AND g."kind" = b."kind" AND g."key" = b."key" AND g."state" = 'g')`,
      ` OR EXISTS (SELECT 1 FROM "${DIR}" d WHERE d."kind" = b."kind" AND d."key" = b."key" AND d."home" = ${self} AND d."owner" = ${own} AND d."req" = b."bid")${held}));`,
      `UPDATE "${GRANTS}" SET "state" = 'u' WHERE "state" = 'g' AND "req" = (SELECT "bid" FROM "${BINDINGS}" WHERE ${binding});`,
    ].join("");
    // A shared key is released with the last row of its owner here.
    const old = `"kind" = ${kind} AND "key" = ${keyExpr(spec, "OLD")} AND "owner" = ${gone}${spec.owner ? ` AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE ${keyExpr(spec, "x")} = ${keyExpr(spec, "OLD")} AND ${ownerExpr(spec, "x")} = ${gone})` : ""}`;
    const release = [
      `DELETE FROM "${DIR}" WHERE ("kind", "key", "req") IN (SELECT "kind", "key", "bid" FROM "${BINDINGS}" WHERE ${old} AND "dir" = ${self});`,
      `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "dir", json_object('t', 'release', 'kind', "kind", 'key', "key", 'home', ${self}, 'bid', "bid"), ${SQL_NOW_MS} FROM "${BINDINGS}" WHERE ${old} AND "dir" <> ${self};`,
      `DELETE FROM "${BINDINGS}" WHERE ${old};`,
    ].join("");
    // An owner column is checked as a key column: a row moved to another owner needs that owner's binding (#411 MIN-1).
    const cols = [...spec.columns, ...(spec.owner ? [spec.owner] : [])].map(q).join(", ");
    const changed = `(${keyExpr(spec, "NEW")} IS NOT ${keyExpr(spec, "OLD")}${spec.owner ? ` OR ${own} IS NOT ${gone}` : ""})`;
    for (const [suffix, body] of [
      ["i", `BEFORE INSERT ON ${t} WHEN ${sets("NEW")} BEGIN ${check} END`],
      ["u", `BEFORE UPDATE OF ${cols} ON ${t} WHEN ${sets("NEW")} AND ${changed} BEGIN ${check} END`],
      ["d", `AFTER DELETE ON ${t} BEGIN ${release} END`],
      ["r", `AFTER UPDATE OF ${cols} ON ${t} WHEN ${changed} BEGIN ${release} END`],
    ]) out.push(`DROP TRIGGER IF EXISTS "${name}_${suffix}"`, `CREATE TRIGGER "${name}_${suffix}" ${body}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- D's side

/** `active` and `pending`: the conflicting entry's state, for a reserve that asks for it (`state`); else `conflict`. */
export type ReserveAnswer = "grant" | "conflict" | "active" | "pending" | "stale";
export interface ReserveMsg {
  kind: string;
  key: string;
  home: number;
  r: string;
  /** The id of the row the request will commit, when it is known (c2-5). */
  owner: string | null;
  /** Fixed when `r` was drawn; every re-send carries it (§5.2 step 2.1). */
  sentAt: number;
  /** #235 (auth-commands.md §6.2): a command's reserve asks for a conflicting entry's state: only an active one is a result. */
  state?: true;
}
interface Entry {
  home: number;
  owner: string | null;
  state: number;
  req: string;
  disputed: number;
  at: number;
}
const entryOf = (sql: SqlLike, kind: string, key: string): Entry | undefined =>
  sql.exec(`SELECT "home", "owner", "state", "req", "disputed", "at" FROM "${DIR}" WHERE "kind" = ? AND "key" = ?`, kind, key).toArray()[0] as Entry | undefined;

/**
 * §5.2 step 2.2, D's answer to a reserve, in this order: duplicate, stale, new (grant or conflict). A duplicate of the
 * entry's own request is granted whatever its age: it changes nothing (no tombstone, the entry and its `at` stay), so
 * the pending timeout still runs from the first answer, and only the call that sent it can record its grant.
 */
export function dirReserve(sql: SqlLike, m: ReserveMsg, now: number): ReserveAnswer {
  const e = entryOf(sql, m.kind, m.key);
  if (e && e.home === m.home && e.req === m.r) return "grant";
  if (now - m.sentAt > RESERVE_MAX_AGE_MS || sql.exec(`SELECT 1 FROM "${SEEN}" WHERE "kind" = ? AND "key" = ? AND "req" = ?`, m.kind, m.key, m.r).toArray().length) return "stale";
  sql.exec(`INSERT INTO "${SEEN}" ("kind", "key", "req", "at") VALUES (?, ?, ?, ?)`, m.kind, m.key, m.r, now);
  if (!e) {
    sql.exec(`INSERT INTO "${DIR}" ("kind", "key", "home", "owner", "state", "req", "at") VALUES (?, ?, ?, ?, 1, ?, ?)`, m.kind, m.key, m.home, m.owner, m.r, now);
    return "grant";
  }
  // Only an active entry is disputed: a pending one is asked after its timeout (B14).
  if (e.state === 2) sql.exec(`UPDATE "${DIR}" SET "disputed" = 1 WHERE "kind" = ? AND "key" = ? AND "state" = 2`, m.kind, m.key);
  return !m.state ? "conflict" : e.state === 2 ? "active" : "pending";
}

/** The directory's queued messages at D (§5.2 steps 3, 4, 6). Answers false for a message that is not one of them. */
export function dirApply(sql: SqlLike, m: QueueMsg, now: number): boolean {
  const kind = String(m.kind);
  const key = String(m.key);
  if (m.t === "confirm") {
    // Only the pending entry of this very request becomes active, with the committed row as its owner. A pending entry
    // is never disputed (only an active one is); clearing the flag keeps that true of every active entry it makes.
    sql.exec(`UPDATE "${DIR}" SET "state" = 2, "disputed" = 0, "owner" = ?, "at" = ? WHERE "kind" = ? AND "key" = ? AND "home" = ? AND "req" = ? AND "state" = 1`, String(m.owner), now, kind, key, Number(m.home), String(m.r));
  } else if (m.t === "cancel") {
    sql.exec(`DELETE FROM "${DIR}" WHERE "kind" = ? AND "key" = ? AND "home" = ? AND "req" = ? AND "state" = 1`, kind, key, Number(m.home), String(m.r));
  } else if (m.t === "release") {
    // Only the entry of the released binding, whatever its home.
    sql.exec(`DELETE FROM "${DIR}" WHERE "kind" = ? AND "key" = ? AND "req" = ?`, kind, key, String(m.bid));
  } else return false;
  return true;
}

/** The entries D must ask about (§5.2 step 7): pending past the timeout, or disputed. */
export function dirDue(sql: SqlLike, now: number, limit = 32, skip: readonly number[] = []): Array<{ kind: string; key: string; home: number; req: string }> {
  // Oldest first, without the homes `skip` names (they failed this round): a down shard's entries do not hide the
  // others' from D's check (review A-3).
  const not = skip.length ? ` AND "home" NOT IN (${skip.map(() => "?").join(", ")})` : "";
  return sql
    .exec(`SELECT "kind", "key", "home", "req" FROM "${DIR}" WHERE (("state" = 1 AND "at" <= ?) OR "disputed" = 1)${not} ORDER BY "at" LIMIT ?`, now - PENDING_TIMEOUT_MS, ...skip, limit)
    .toArray() as Array<{ kind: string; key: string; home: number; req: string }>;
}

/** When D's next check is due: the oldest pending entry's timeout, now for a disputed one, or null. */
export function dirNextCheck(sql: SqlLike, now: number): number | null {
  if (sql.exec(`SELECT 1 FROM "${DIR}" WHERE "disputed" = 1 LIMIT 1`).toArray().length) return now;
  const r = sql.exec(`SELECT MIN("at") AS at FROM "${DIR}" WHERE "state" = 1`).toArray()[0];
  return r?.at === null || r?.at === undefined ? null : Number(r.at) + PENDING_TIMEOUT_MS;
}

export type QueryAnswer = { held: true; owner: string } | { held: false; releasing?: true };

/** §5.2 step 7 at D: `held` activates the entry and clears the dispute; `free` clears it, only if it is still `(home, req)`. */
export function dirAnswer(sql: SqlLike, e: { kind: string; key: string; home: number; req: string }, a: QueryAnswer, now: number): void {
  if (a.held) sql.exec(`UPDATE "${DIR}" SET "state" = 2, "disputed" = 0, "owner" = ?, "at" = ? WHERE "kind" = ? AND "key" = ? AND "home" = ? AND "req" = ?`, a.owner, now, e.kind, e.key, e.home, e.req);
  else sql.exec(`DELETE FROM "${DIR}" WHERE "kind" = ? AND "key" = ? AND "home" = ? AND "req" = ?`, e.kind, e.key, e.home, e.req);
}

/** A bounded sample of active entries, for the daily audit (§5.3). */
export function dirSample(sql: SqlLike, limit: number): Array<{ kind: string; key: string; home: number; req: string; owner: string | null }> {
  return sql.exec(`SELECT "kind", "key", "home", "req", "owner" FROM "${DIR}" WHERE "state" = 2 ORDER BY random() LIMIT ?`, limit).toArray() as Array<{ kind: string; key: string; home: number; req: string; owner: string | null }>;
}

/** Whether `pruneDirectory` would delete anything: asked first, so an alarm with nothing to prune writes nothing. */
export function directoryPruneDue(sql: SqlLike, now: number): boolean {
  return sql.exec(`SELECT 1 FROM "${SEEN}" WHERE "at" <= ?1 UNION ALL SELECT 1 FROM "${GRANTS}" WHERE "at" <= ?1 LIMIT 1`, now - TOMBSTONE_MS).toArray().length > 0;
}

/** Drops tombstones and grants past their retention (bounded). Grants: no request outlives 10 minutes. */
export function pruneDirectory(sql: SqlLike, now: number): void {
  sql.exec(`DELETE FROM "${SEEN}" WHERE ("kind", "key", "req") IN (SELECT "kind", "key", "req" FROM "${SEEN}" WHERE "at" <= ? LIMIT 500)`, now - TOMBSTONE_MS);
  sql.exec(`DELETE FROM "${GRANTS}" WHERE "req" IN (SELECT "req" FROM "${GRANTS}" WHERE "at" <= ? LIMIT 500)`, now - TOMBSTONE_MS);
}

// ------------------------------------------------------------------------------------------------- the home's side

/** §5.2 step 2.3: records grant `r`, outside any transaction, unless `r` is already fenced. Answers whether it holds. */
export function recordGrant(sql: SqlLike, r: string, kind: string, key: string, now: number): boolean {
  sql.exec(`INSERT INTO "${GRANTS}" ("req", "kind", "key", "state", "at") VALUES (?, ?, ?, 'g', ?) ON CONFLICT ("req") DO NOTHING`, r, kind, key, now);
  return sql.exec(`SELECT "state" FROM "${GRANTS}" WHERE "req" = ?`, r).toArray()[0]?.state === "g";
}

/** Fences `r` unless a commit used it; answers whether it was unused (then the caller cancels it at D). */
export function fence(sql: SqlLike, r: string, kind: string, key: string, now: number): boolean {
  const s = sql.exec(`SELECT "state" FROM "${GRANTS}" WHERE "req" = ?`, r).toArray()[0]?.state;
  if (s === "u") return false;
  sql.exec(`INSERT INTO "${GRANTS}" ("req", "kind", "key", "state", "at") VALUES (?, ?, ?, 'f', ?) ON CONFLICT ("req") DO UPDATE SET "state" = 'f', "at" = excluded."at"`, r, kind, key, now);
  return true;
}

/**
 * §5.2 step 7 at the holder, one atomic step: `held` naming the owner when a binding `(kind, key, owner, bid = r)`
 * exists and its row still holds the key; otherwise `r` is fenced and the answer is `free` (with `releasing` when this
 * shard's queue still carries the binding's release, so the audit does not report a release in flight).
 */
export function answerQuery(sql: SqlLike, keys: readonly KeySpec[], m: { kind: string; key: string; r: string }, now: number): QueryAnswer {
  const b = sql.exec(`SELECT "owner", "dir" FROM "${BINDINGS}" WHERE "kind" = ? AND "key" = ? AND "bid" = ?`, m.kind, m.key, m.r).toArray()[0];
  if (b) {
    for (const spec of keys) {
      if (spec.kind !== m.kind) continue;
      const rows = sql.exec(`SELECT * FROM ${q(spec.table)} x WHERE ${ownerExpr(spec, "x")} = ? AND ${keyExpr(spec, "x")} = ?`, b.owner, m.key).toArray();
      if (rows.some((row) => keyOf(spec, row) === m.key)) return { held: true, owner: String(b.owner) };
    }
  }
  fence(sql, m.r, m.kind, m.key, now);
  const releasing = sql.exec(`SELECT 1 FROM "${QUEUE_TABLE}" WHERE json_extract("msg", '$.t') = 'release' AND json_extract("msg", '$.bid') = ? LIMIT 1`, m.r).toArray().length > 0;
  return releasing ? { held: false, releasing: true } : { held: false };
}

/**
 * §5.2 step 1, inside the row's transaction: this shard is D and the home, so the entry `(home self, owner, req r)` is
 * written with the row. Answers false when K already has an entry (the caller answers the model's conflict error).
 */
export function colocate(sql: SqlLike, self: number, kind: string, key: string, owner: string, r: string, now: number): boolean {
  if (entryOf(sql, kind, key)) return false;
  sql.exec(`INSERT INTO "${DIR}" ("kind", "key", "home", "owner", "state", "req", "at") VALUES (?, ?, ?, ?, 2, ?, ?)`, kind, key, self, owner, r, now);
  return true;
}

/** Whether K's entry here is active and another home's (a co-located create that conflicts with it disputes it). */
export const activeElsewhere = (sql: SqlLike, self: number, kind: string, key: string): boolean => {
  const e = entryOf(sql, kind, key);
  return !!e && e.state === 2 && e.home !== self;
};

/** The home K's active entry here names, when it is another shard's (§3: the Worker's redirect); else undefined. */
export const dirHome = (sql: SqlLike, self: number, kind: string, key: string): number | undefined => {
  const row = sql.exec(`SELECT "home" FROM "${DIR}" WHERE "kind" = ? AND "key" = ? AND "state" = 2`, kind, key).toArray()[0];
  return row !== undefined && Number(row.home) !== self ? Number(row.home) : undefined;
};

/** #235: K's entry here, as D answers a command by the key: its state, its home and its binding (`req`). */
export const dirEntry = (sql: SqlLike, kind: string, key: string): { active: boolean; home: number; bid: string } | null => {
  const e = entryOf(sql, kind, key);
  return e ? { active: e.state === 2, home: Number(e.home), bid: e.req } : null;
};
/** #235: whether this shard holds K, under the binding `bid` when one is named. */
export const holds = (sql: SqlLike, kind: string, key: string, bid?: string): boolean => {
  const b = sql.exec(`SELECT "bid" FROM "${BINDINGS}" WHERE "kind" = ? AND "key" = ?`, kind, key).toArray()[0];
  return !!b && (bid === undefined || b.bid === bid);
};

/** Marks K's active entry disputed, so D asks its holder (§5.2 step 2.2, for a co-located create's conflict). */
export function dispute(sql: SqlLike, kind: string, key: string): void {
  sql.exec(`UPDATE "${DIR}" SET "disputed" = 1 WHERE "kind" = ? AND "key" = ? AND "state" = 2`, kind, key);
}

/**
 * §5.2 step 3, inside the row's transaction: the binding `(kind, key, owner, bid)`, and for a remote key the
 * `confirm(r, owner)` in the queue for D. Answers false when another row of this shard already holds K.
 */
export function bind(sql: SqlLike, o: { self: number; kind: string; key: string; owner: string; bid: string; dir: number; now: number }): boolean {
  if (sql.exec(`SELECT 1 FROM "${BINDINGS}" WHERE "kind" = ? AND "key" = ?`, o.kind, o.key).toArray().length) return false;
  sql.exec(`INSERT INTO "${BINDINGS}" ("kind", "key", "owner", "bid", "dir") VALUES (?, ?, ?, ?, ?)`, o.kind, o.key, o.owner, o.bid, o.dir);
  if (o.dir !== o.self) enqueue(sql, o.dir, { t: "confirm", kind: o.kind, key: o.key, home: o.self, r: o.bid, owner: o.owner }, o.now);
  return true;
}
