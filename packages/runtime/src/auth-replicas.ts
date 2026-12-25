// Better Auth organizations in each org shard (PLAN §22 L3), on top of the replication primitive (replication.ts).
//
// The Auth DO's SQLite triggers (`@freecorps/ember-auth` `replicaJournalDDL`) journal every write to `organization`,
// `member`, `invitation`, `team`, `teamMember` and `user`, and to an organization's `subscription` if the app asks, **in
// the same transaction** as the write, with its route (the organization id) and, for members, the user. The Auth DO's alarm turns journal rows into replication rows
// (`convertAuthJournal`, one transaction: journal rows out, outbox rows in), reading the rows' *current* state:
//
//   organization/member/invitation/team/teamMember  →  `<kind>:<organizationId>` (`auth:<model>`)
//   subscription, if the app asks (#235)            →  `<kind>:<referenceId>`, an organization's only (the triggers decide)
//   member insert/update                            →  also the member's `auth:user` to that org shard
//   member delete                                   →  also removes `auth:user` there when the user has no other membership
//   user update / delete                            →  every org shard the user is a member of
//
// No Better Auth hook is involved, so a crash between the write and any hook loses nothing (the journal committed with
// the write), and plugins writing around the hooks are covered too. Hidden fields (`returned: false`, tokens, secrets)
// are not in the spec, so they never leave the Auth DO. The spec is computed by `@freecorps/ember-auth`
// (`authReplicaSpec`, at codegen/build) so the runtime never loads Better Auth.

import { canonicalInteger, type ReplicaFieldSpec, type ReplicaSnapshotRow, type ReplicaTableSpec } from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";
import { enqueueReplica, REPLICATION_TARGETS, requestSnapshot, snapshotWaits, type ReplicaChange, type SnapshotWait } from "./replication.ts";
import type { AppSyncShard } from "./auth-sync-out.ts";

// The entry `@freecorps/ember-runtime/auth-replicas` is for `@freecorps/ember-auth/test` (#242), whose test sends commands and
// answers `ctx.authAdmin` as the shard does. Internal: not part of the package's API.
export { AUTH_ADMIN_DEADLINE_MS, authAdminHost, type AuthAdminRun } from "./auth-admin.ts";
export { cmdBackoff, cmdFailedLine, cmdKeysAt, cmdNextAt, cmdPairs, cmdResolveKeys, cmdSendPair, cmdTablesExist, type AuthCommandAnswer, type AuthCommandSend } from "./auth-commands.ts";

const META = "_ember_replication_meta";

/** One replicated Better Auth model: the replica table plus how to read it in the Auth DO. */
export interface AuthReplicaTable extends ReplicaTableSpec {
  /** Better Auth model key: `member`. */
  model: string;
  /** Physical table in the Auth DO. */
  table: string;
  /** Field key → physical column and Better Auth field type (decoding). */
  columns: Record<string, { column: string; kind: string }>;
}

/** What `authReplicaSpec(config)` (`@freecorps/ember-auth`) computes; JSON. */
export interface AuthReplicaSpec {
  /** Target shard kind: rows go to `<shardKind>:<organizationId>`. */
  shardKind: string;
  /** Fingerprint of the replicated tables and fields: a change resyncs every organization. */
  version: string;
  /**
   * Table the triggers write (`REPLICA_JOURNAL_TABLE` of `@freecorps/ember-auth`, carried by the spec so the name is
   * declared once, on the side that writes it).
   */
  journal: string;
  /** The Auth DO's ids are integers (`generateId: "serial"`). They leave it as text, which is what the tables declare. */
  numericIds?: true;
  tables: AuthReplicaTable[];
}

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

/** The plain `ReplicaTableSpec`s (what the Shards' schema gets). */
export const replicaTablesOfSpec = (spec: AuthReplicaSpec): ReplicaTableSpec[] =>
  spec.tables.map(({ name, source, idType, fields, indexes }) => ({ name, source, shardKind: spec.shardKind, idType, fields, ...(indexes ? { indexes } : {}) }));

function decode(kind: string, x: unknown): unknown {
  if (x === null || x === undefined) return undefined;
  switch (kind) {
    case "date":
      return typeof x === "string" ? Date.parse(x) : x;
    case "boolean":
      return typeof x === "number" ? x !== 0 : x;
    case "json":
    case "string[]":
    case "number[]":
      if (typeof x !== "string") return x;
      try {
        return JSON.parse(x);
      } catch {
        return kind === "json" ? x : undefined;
      }
    case "string":
      // A reference to an integer id.
      return typeof x === "number" ? String(x) : x;
    default:
      return x;
  }
}

/**
 * The L3 reader over the Auth DO's SQLite: rows by id, by organization, memberships. `sharded`: the Auth shard owning
 * `sql` at N > 1 (#217 c5b2, §6.5): its user rows are its member-user copy's (D-94), and it snapshots only the orgs
 * homed on it (D-95). Undefined at N = 1.
 */
export function authReplicaReader(spec: AuthReplicaSpec, sharded: (sql: SqlStorage) => AppSyncShard | undefined = () => undefined) {
  const J = q(spec.journal);
  // The journal is created by the Auth DO's boot and never dropped: once seen, no sqlite_master probe per request.
  const seen = new WeakSet<SqlStorage>();
  const hasJournal = (sql: SqlStorage) => {
    if (seen.has(sql)) return true;
    const has = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, spec.journal).toArray().length > 0;
    if (has) seen.add(sql);
    return has;
  };
  /** Journal rows not converted yet. */
  const journalPending = (sql: SqlStorage): boolean => hasJournal(sql) && sql.exec(`SELECT 1 FROM ${J} LIMIT 1`).toArray().length > 0;
  const journalCount = (sql: SqlStorage): number => (hasJournal(sql) ? Number(sql.exec(`SELECT COUNT(*) AS n FROM ${J}`).toArray()[0]!.n) : 0);
  const byModel = new Map(spec.tables.map((t) => [t.model, t]));
  /** A row's id as its table declares it. The queries take it as the Auth DO has it. */
  const idOf = (t: AuthReplicaTable, id: unknown) => (t.idType === "string" ? String(id) : (id as string | number));
  const col = (t: AuthReplicaTable, field: string) => q(t.columns[field]?.column ?? field);
  const docOf = (t: AuthReplicaTable, row: Record<string, unknown>): { id: string | number; doc: Record<string, unknown> } => {
    const doc: Record<string, unknown> = {};
    for (const f of t.fields as ReplicaFieldSpec[]) {
      const c = t.columns[f.name];
      const x = decode(c?.kind ?? "string", row[c?.column ?? f.name]);
      if (x !== undefined) doc[f.name] = x;
    }
    return { id: idOf(t, row.id), doc };
  };
  /** Whose a row is: the condition that takes an organization's id (none for the organization itself). */
  const ownerIs = (t: AuthReplicaTable): string | null => {
    if (t.model === "organization") return null;
    if (t.model === "teamMember") return team ? `${col(t, "teamId")} IN (SELECT "id" FROM ${q(team.table)} WHERE ${col(team, "organizationId")} = ?)` : null;
    return `${col(t, t.model === "subscription" ? "referenceId" : "organizationId")} = ?`;
  };
  /**
   * A row as its org shard gets it, and only while it is `org`'s when that is given; at N > 1 a user is `stale` while
   * O's copy waits for the current spec's fields.
   */
  const one = (sql: SqlStorage, model: string, id: unknown, org?: unknown) => {
    const t = byModel.get(model);
    if (!t) return null;
    const s = model === "user" ? sharded(sql) : undefined;
    if (s) {
      const r = s.replicaUser(String(id));
      return r === "stale" ? r : r ? docOf(t, { ...r, id }) : null;
    }
    const owner = org === undefined ? null : ownerIs(t);
    const row = sql.exec(`SELECT * FROM ${q(t.table)} WHERE "id" = ?${owner ? ` AND ${owner}` : ""}`, id, ...(owner ? [org] : [])).toArray()[0];
    return row ? docOf(t, row) : null;
  };
  const where = (sql: SqlStorage, model: string, cond: string, ...params: unknown[]) => {
    const t = byModel.get(model);
    if (!t) return [];
    return sql.exec(`SELECT * FROM ${q(t.table)} WHERE ${cond}`, ...params).toArray().map((r) => docOf(t, r));
  };
  const member = byModel.get("member");
  const team = byModel.get("team");
  const target = (org: unknown) => `${spec.shardKind}:${String(org)}`;
  /** Organizations a user is a member of (now). */
  const orgsOf = (sql: SqlStorage, userId: unknown): string[] =>
    member
      ? sql
          .exec(`SELECT DISTINCT ${col(member, "organizationId")} AS org FROM ${q(member.table)} WHERE ${col(member, "userId")} = ?`, userId)
          .toArray()
          .map((r) => String(r.org))
      : [];
  const isMember = (sql: SqlStorage, org: unknown, userId: unknown): boolean =>
    !!member &&
    sql.exec(`SELECT 1 FROM ${q(member.table)} WHERE ${col(member, "organizationId")} = ? AND ${col(member, "userId")} = ? LIMIT 1`, org, userId).toArray().length > 0;

  /** Whether a member of `org` waits for its current fields (D-94); only at N > 1. */
  const staleIn = (sql: SqlStorage, org: string): boolean => {
    const s = sharded(sql);
    return !!s && !!member && sql.exec(`SELECT DISTINCT ${col(member, "userId")} AS u FROM ${q(member.table)} WHERE ${col(member, "organizationId")} = ?`, org).toArray().some((r) => s.replicaUser(String(r.u)) === "stale");
  };

  /**
   * Every row of organization `org` (a resync of `<kind>:<org>`); at N > 1 `{ wait }` while a member's copy lacks the
   * current spec's fields (D-94): never a user row worse than N = 1's, nor one dropped meanwhile. The users are read
   * first, so a wait reads nothing else (re-check B m-1); its `ask` names their homes, each asked once a turn
   * however many orgs wait on it (`askHome`, re-check C m-1).
   */
  const snapshot = (sql: SqlStorage, shard: string): ReplicaSnapshotRow[] | SnapshotWait => {
    const prefix = `${spec.shardKind}:`;
    if (!shard.startsWith(prefix)) return [];
    const org = shard.slice(prefix.length);
    // SQLite would find organization 5 for `org:05` too: that shard is nobody's, and an empty snapshot clears it.
    if (spec.numericIds && !canonicalInteger(org)) return [];
    // D-95: an org homed elsewhere has no rows here, and an empty snapshot would delete its shard's replicas.
    const s = sharded(sql);
    const home = s?.homeOf(org);
    if (s && home !== s.self) throw new Error(`${shard} is homed on Auth shard ${home}, not ${s.self}: only its home snapshots it (D-95)`);
    const rows: ReplicaSnapshotRow[] = [];
    const push = (model: string, list: Array<{ id: string | number; doc: Record<string, unknown> }>) => {
      const t = byModel.get(model);
      if (t) for (const r of list) rows.push({ table: t.name, id: r.id, doc: r.doc });
    };
    const user = byModel.get("user");
    if (user && member && s) {
      const ids = sql.exec(`SELECT DISTINCT ${col(member, "userId")} AS u FROM ${q(member.table)} WHERE ${col(member, "organizationId")} = ?`, org).toArray();
      // Each by its primary key (a local read, no round trip): the member-user copy, or the user's row if homed here.
      const users = ids.map((r) => [String(r.u), s.replicaUser(String(r.u))] as const);
      const stale = users.flatMap(([id, u]) => (u === "stale" ? [id] : []));
      if (stale.length) {
        const of = [...new Set(stale.map((u) => s.homeOf(u)))].filter((k) => k !== s.self).sort((a, b) => a - b);
        return { wait: `${shard}: ${stale.length} member(s) wait for their current fields from their Auth shard (D-94)`, ask: { of: of.map(String), run: (k) => s.askHome(Number(k)) } };
      }
      push("user", users.flatMap(([id, u]) => (u && u !== "stale" ? [docOf(user, { ...u, id })] : [])));
    } else if (user && member) push("user", where(sql, "user", `"id" IN (SELECT ${col(member, "userId")} FROM ${q(member.table)} WHERE ${col(member, "organizationId")} = ?)`, org));
    const o = one(sql, "organization", org);
    if (o && o !== "stale") push("organization", [o]);
    // An organization's alone: `org` may name a user, or an organization deleted since (its ended ones stay in Better Auth).
    const sub = o && byModel.get("subscription");
    if (sub) push("subscription", where(sql, "subscription", `${col(sub, "referenceId")} = ?`, org));
    for (const model of ["member", "invitation", "team"]) {
      const t = byModel.get(model);
      if (t) push(model, where(sql, model, `${col(t, "organizationId")} = ?`, org));
    }
    const tm = byModel.get("teamMember");
    if (tm && team) push("teamMember", where(sql, "teamMember", `${col(tm, "teamId")} IN (SELECT "id" FROM ${q(team.table)} WHERE ${col(team, "organizationId")} = ?)`, org));
    return rows;
  };

  /**
   * Journal rows → replication rows, oldest first, in one transaction (the caller's). Returns how many journal rows
   * were consumed.
   */
  const convert = (sql: SqlStorage, limit = 200, now = Date.now()): number => {
    if (!hasJournal(sql)) return 0;
    const journal = sql.exec(`SELECT seq, model, row_id, event, org, user_id FROM ${J} ORDER BY seq LIMIT ?`, limit).toArray();
    if (!journal.length) return 0;
    const out: ReplicaChange[] = [];
    const user = byModel.get("user");
    for (const j of journal) {
      if (j.event === "resync") {
        // Replication turned on (again): writes made while it was off were never journaled. Changes before this row go
        // first; every organization is then resynced from its current rows.
        enqueueReplica(sql, out.splice(0), now);
        for (const t of allTargets(sql)) requestSnapshot(sql, t, now);
        continue;
      }
      const model = String(j.model);
      const t = byModel.get(model);
      if (!t) continue;
      const id = j.row_id;
      const sent = idOf(t, id);
      const del = j.event === "delete";
      if (model === "user") {
        // Fan-out to the user's organizations as they are now (a membership added later sends the user itself).
        const cur = del ? null : one(sql, "user", id);
        if (!del && !cur) continue; // deleted since: its own delete row follows
        if (cur === "stale") continue; // its current fields journal it again when they arrive (D-94)
        for (const org of orgsOf(sql, id)) {
          out.push(cur ? { target: target(org), table: t.name, id: sent, op: "upsert", doc: cur.doc } : { target: target(org), table: t.name, id: sent, op: "delete" });
          // The last of a waiting org's members current: its snapshot is taken now, not on its backoff (re-check C nit-2).
          if (cur && sharded(sql) && snapshotWaits(sql, target(org)) && !staleIn(sql, org)) requestSnapshot(sql, target(org), now);
        }
        continue;
      }
      // A row whose organization cannot be known (a team member removed with its team: the team's delete journaled it).
      if (j.org === null || j.org === undefined) continue;
      const to = target(j.org);
      if (del) {
        out.push({ target: to, table: t.name, id: sent, op: "delete" });
        if (model === "member" && user && j.user_id !== null && !isMember(sql, j.org, j.user_id)) out.push({ target: to, table: user.name, id: idOf(user, j.user_id), op: "delete" });
        continue;
      }
      // The row as it is now, so only while it is still this organization's: deleted or moved since, its delete row follows.
      const cur = one(sql, model, id, j.org);
      if (!cur || cur === "stale") continue;
      out.push({ target: to, table: t.name, id: sent, op: "upsert", doc: cur.doc });
      if (model === "member" && j.user_id !== null) {
        const u = one(sql, "user", j.user_id);
        // Its user not current yet (D-94): the org is resynced once it is, so its user never trails its member row.
        if (u === "stale") requestSnapshot(sql, to, now);
        else if (u && user) out.push({ target: to, table: user.name, id: u.id, op: "upsert", doc: u.doc });
      }
    }
    enqueueReplica(sql, out, now);
    sql.exec(`DELETE FROM ${J} WHERE seq <= ?`, journal[journal.length - 1]!.seq);
    return journal.length;
  };

  /**
   * Replication enabled for the first time, or its tables/fields changed (the spec's fingerprint): every organization
   * is resynced (their shards may have nothing, or rows of the old shape). Returns how many were asked. Turning it
   * off and on again with the same spec is the journal's `resync` row (`convert`): the fingerprint cannot see it.
   */
  const bootstrap = (sql: SqlStorage, now = Date.now()): number => {
    sql.exec(`CREATE TABLE IF NOT EXISTS ${META} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const have = sql.exec(`SELECT value FROM ${META} WHERE key = 'auth'`).toArray()[0]?.value;
    if (have === spec.version) return 0;
    const targets = allTargets(sql);
    for (const t of targets) requestSnapshot(sql, t, now);
    sql.exec(`INSERT INTO ${META} (key, value) VALUES ('auth', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, spec.version);
    return targets.length;
  };

  /**
   * Every org shard this source has written to or should (any resync of all of them): the organizations', and the known
   * targets with no organization now. One deleted while replication, or only its subscriptions', was off left its rows
   * there; its snapshot is empty, which deletes them. At N > 1 only those homed here (D-95).
   */
  const allTargets = (sql: SqlStorage): string[] => {
    const org = byModel.get("organization");
    if (!org) return [];
    const [prefix, s] = [`${spec.shardKind}:`, sharded(sql)];
    const known = sql.exec(`SELECT target FROM ${REPLICATION_TARGETS}`).toArray().map((r) => String(r.target));
    const mine = known.filter((t) => t.startsWith(prefix) && (!s || s.homeOf(t.slice(prefix.length)) === s.self));
    return [...new Set([...sql.exec(`SELECT "id" FROM ${q(org.table)}`).toArray().map((r) => target(r.id)), ...mine])].filter(isValidShardName);
  };

  return { snapshot, convert, bootstrap, allTargets, journalPending, journalCount };
}

/**
 * @internal The entry `@freecorps/ember-runtime/auth-replicas` is for `@freecorps/ember-auth/test` alone, which delivers an
 * auth write to the shards of a test as the Auth DO does: this file, and the outbox it writes. It loads in plain Node.
 */
export { ensureReplicationTables, REPLICATION_TABLE } from "./replication.ts";
