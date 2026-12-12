/**
 * The membership mirror on each user's home H (docs/design/auth-sharding.md §6.4, #217 c5b1): the user's member rows
 * and team-member rows, wherever their organization lives, each with its organization or team row, every one as Better
 * Auth outputs it (`outputs`: the app's fields included, no hidden field, `hidden.ts`). H answers `member where userId`
 * and `teamMember where userId` from it (`router.ts`), so `/organization/list` and `list-user-teams` are one DO call.
 *
 * - **O writes it through its queue to H** (D-93: the per-pair FIFO, no `oseq`, no tombstones), in the transaction that
 *   writes the row: commit triggers on `member` and `teamMember` (`mUp`/`mDel`, `tUp`/`tDel`, the whole row each time),
 *   and on `organization` and `team` when an output column changes (`mOrg`/`tTeam`, one message per home of its
 *   members). `team.memberCount` is not an output column (Better Auth strips it), so building a team of m members
 *   queues m messages, not m² (A4-7). A user homed on O itself gets its rows in the same transaction.
 * - **The home** is read from the member-user copy (or the registration the row's commit consumes, `refs.ts`), whose
 *   `home` is `shardOf(userId)`: a row naming a user always has one (§6.2's commit check), and a write naming one with
 *   none is refused (`MIRROR_REFUSAL`), never left out. A delete reads it before the row goes (`BEFORE DELETE`), while
 *   the copy is still there. After a `userDeleted` the copy is gone first (the tombstone stays), so the rows it deletes
 *   queue nothing: the user's home already dropped its mirror with the user.
 * - **H applies** each message in the delivery's transaction, in order per pair, and never for a user it no longer
 *   holds (a late `mUp` does not bring back a deleted user's rows). It answers each row through today's output columns
 *   (a column added since it was sent reads null, one hidden since is left out).
 * - **The flush** (`flushTargets`): a request sends the pairs its own writes queued a member or team-member change to,
 *   before its answer (`reservations.ts`), so the acting user's next request sees it.
 *
 * The member table's insert trigger, for a config with `member (id, organizationId, userId, role, createdAt)` on shard
 * 0 (the others follow the same pattern; `shards.test.ts` pins their names):
 *
 *     CREATE TRIGGER "_ember_auth_mirror_member_i" AFTER INSERT ON "member" WHEN NEW."userId" IS NOT NULL BEGIN
 *       SELECT RAISE(ABORT, 'AuthMirror: …') WHERE <home of NEW.userId> IS NULL;
 *       INSERT INTO "_ember_auth_queue" ("target", "msg", "at") SELECT "h", json_object('t', 'mUp', 'u', NEW."userId",
 *         'k', NEW."organizationId", 'id', NEW."id", 'c', NEW."createdAt", 'm', json(<the row>), 'p', json(<its org>)),
 *         <now> FROM (SELECT <home of NEW.userId> AS "h") WHERE "h" <> 0 AND 1;
 *       INSERT INTO "_ember_auth_memberships" (…) SELECT … WHERE <home of NEW.userId> = 0 ON CONFLICT … DO UPDATE …;
 *     END
 */
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { tableSpecs, type SqlLike, type TableSpec } from "../ddl.ts";
import { hiddenFieldsOf } from "../hidden.ts";
import { QUEUE_TABLE, SQL_NOW_MS, type QueueMsg } from "./queues.ts";
import { REF_TABLES } from "./refs.ts";

const ORGS = "_ember_auth_memberships";
const TEAMS = "_ember_auth_team_memberships";
/** The kinds that change one user's rows: what a request flushes. */
const FLUSHED = ["mUp", "mDel", "tUp", "tDel"];
/** The refusal of a member or team-member write naming a user this shard has no home for (§6.2's invariant broken). */
export const MIRROR_REFUSAL = "AuthMirror: a membership naming a user with no home here";

export const MIRROR_TABLES_DDL = [
  // H: one row per membership of a user homed here: the member row and its organization's row (JSON, physical columns).
  `CREATE TABLE IF NOT EXISTS "${ORGS}" ("userId" TEXT NOT NULL, "orgId" TEXT NOT NULL, "mid" NOT NULL, "created", "member" TEXT NOT NULL, "org" TEXT, PRIMARY KEY ("userId", "orgId")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${ORGS}_org" ON "${ORGS}" ("orgId")`,
  `CREATE TABLE IF NOT EXISTS "${TEAMS}" ("userId" TEXT NOT NULL, "teamId" TEXT NOT NULL, "tmid" NOT NULL, "created", "tm" TEXT NOT NULL, "team" TEXT, PRIMARY KEY ("userId", "teamId")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${TEAMS}_team" ON "${TEAMS}" ("teamId")`,
];

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
const columnOf = (t: TableSpec, field: string) => t.columns.find((c) => c.field === field)?.name;

/**
 * The columns Better Auth outputs of each mirrored table: every one but the hidden ones (`hidden.ts`: `returned:
 * false`, as `teamMember.membershipKey` or an app's field) and `team.memberCount`, which it strips. What the mirror
 * carries, stores and answers.
 */
function outputs(options: BetterAuthOptions) {
  const specs = tableSpecs(options);
  const fields = getAuthTables(options);
  const get = (key: string) => specs.find((t) => t.key === key);
  const shown = (key: string, strip: string[] = []) => {
    const t = get(key);
    const hidden = t && hiddenFieldsOf(t.key, fields[t.key]?.fields ?? {});
    return t && hidden ? { spec: t, cols: t.columns.filter((col) => !hidden.has(col.field) && !strip.includes(col.field)).map((col) => col.name) } : undefined;
  };
  return { user: get("user"), member: shown("member"), org: shown("organization"), tm: shown("teamMember"), team: shown("team", ["memberCount"]) };
}
type Shown = { spec: TableSpec; cols: string[] };

/**
 * The tables and triggers of the mirror (every statement idempotent), for the organization plugin's tables; none
 * without it. Installed with `refs.ts`'s on Auth shards only (N > 1).
 */
export function mirrorDDL(options: BetterAuthOptions, self: number): string[] {
  const { user, member, org, tm, team } = outputs(options);
  if (!member || !org || !user) return [];
  const out = [...MIRROR_TABLES_DDL];
  const trigger = (name: string, body: string) => out.push(`DROP TRIGGER IF EXISTS "${name}"`, `CREATE TRIGGER "${name}" ${body}`);
  const c = (t: TableSpec, f: string) => q(columnOf(t, f) ?? f);
  const obj = (cols: string[], row: string) => `json_object(${cols.map((col) => `${lit(col)}, ${row}.${q(col)}`).join(", ")})`;
  const home = (u: string) => `COALESCE((SELECT "home" FROM "${REF_TABLES.copy}" WHERE "id" = ${u}), (SELECT "home" FROM "${REF_TABLES.pending}" WHERE "userId" = ${u}))`;
  // No home (neither a copy nor a registration) breaks §6.2's commit check: the write is refused, never mirrored
  // nowhere. A delete with none is a deleted user's (the tombstone): its home dropped its rows with it.
  const homeless = (u: string, deleting = false) =>
    `SELECT RAISE(ABORT, '${MIRROR_REFUSAL}') WHERE ${home(u)} IS NULL${deleting ? ` AND NOT EXISTS (SELECT 1 FROM "${REF_TABLES.tombs}" WHERE "userId" = ${u})` : ""}; `;
  const send = (u: string, msg: string, when = "1") => `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "h", ${msg}, ${SQL_NOW_MS} FROM (SELECT ${home(u)} AS "h") WHERE "h" <> ${self} AND ${when}; `;

  /** One kind of row (member, team member): its upsert and delete triggers, and its parent's re-send. */
  const side = (o: { row: Shown; parent: Shown; on: string; table: string; key: string; id: string; json: string; up: string; del: string; re: string; parentJson: string }) => {
    const [spec, ps, cols, all] = [o.row.spec, o.parent.spec, o.parent.cols, o.row.cols];
    const r = q(spec.name);
    const [u, k, created] = [c(spec, "userId"), c(spec, o.on), columnOf(spec, "createdAt")];
    const parent = (row: string) => `(SELECT ${obj(cols, "p")} FROM ${q(ps.name)} p WHERE p.${c(ps, "id")} = ${row}.${k})`;
    const upsert = (row: string) =>
      homeless(`${row}.${u}`) +
      send(`${row}.${u}`, `json_object('t', '${o.up}', 'u', ${row}.${u}, 'k', ${row}.${k}, 'id', ${row}.${q("id")}, 'c', ${created ? `${row}.${q(created)}` : "NULL"}, 'm', json(${obj(all, row)}), 'p', json(${parent(row)}))`) +
      `INSERT INTO "${o.table}" ("userId", "${o.key}", "${o.id}", "created", "${o.json}", "${o.parentJson}") SELECT ${row}.${u}, ${row}.${k}, ${row}.${q("id")}, ${created ? `${row}.${q(created)}` : "NULL"}, ${obj(all, row)}, ${parent(row)} WHERE ${home(`${row}.${u}`)} = ${self} ` +
      `ON CONFLICT ("userId", "${o.key}") DO UPDATE SET "${o.id}" = excluded."${o.id}", "created" = excluded."created", "${o.json}" = excluded."${o.json}", "${o.parentJson}" = excluded."${o.parentJson}"; `;
    // Rows of users homed here only: a local delete is exact whoever the user is.
    const remove = (row: string, when = "1") =>
      homeless(`${row}.${u}`, true) +
      send(`${row}.${u}`, `json_object('t', '${o.del}', 'u', ${row}.${u}, 'k', ${row}.${k})`, when) + `DELETE FROM "${o.table}" WHERE "userId" = ${row}.${u} AND "${o.key}" = ${row}.${k} AND ${when}; `;
    const name = `_ember_auth_mirror_${spec.key}`;
    trigger(`${name}_i`, `AFTER INSERT ON ${r} WHEN NEW.${u} IS NOT NULL BEGIN ${upsert("NEW")}END`);
    // A row moved to another organization or team (never by Better Auth) leaves the old one first.
    trigger(`${name}_u`, `AFTER UPDATE ON ${r} WHEN NEW.${u} IS NOT NULL BEGIN ${remove("OLD", `OLD.${k} IS NOT NEW.${k}`)}${upsert("NEW")}END`);
    trigger(`${name}_d`, `BEFORE DELETE ON ${r} WHEN OLD.${u} IS NOT NULL BEGIN ${remove("OLD")}END`);
    // The parent's output columns changed: one message per home of its rows, and this shard's own rows in place.
    const pc = cols.map(q);
    const p = q(ps.name);
    trigger(
      `${name}_p`,
      `AFTER UPDATE ON ${p} WHEN ${pc.map((col) => `NEW.${col} IS NOT OLD.${col}`).join(" OR ") || "0"} BEGIN ` +
        `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT cp."home", json_object('t', '${o.re}', 'k', NEW.${c(ps, "id")}, 'p', json(${obj(cols, "NEW")})), ${SQL_NOW_MS} FROM ${r} x JOIN "${REF_TABLES.copy}" cp ON cp."id" = x.${u} WHERE x.${k} = NEW.${c(ps, "id")} AND cp."home" <> ${self} GROUP BY cp."home"; ` +
        `UPDATE "${o.table}" SET "${o.parentJson}" = ${obj(cols, "NEW")} WHERE "${o.key}" = NEW.${c(ps, "id")}; END`,
    );
  };
  side({ row: member, parent: org, on: "organizationId", table: ORGS, key: "orgId", id: "mid", json: "member", parentJson: "org", up: "mUp", del: "mDel", re: "mOrg" });
  if (tm && team) side({ row: tm, parent: team, on: "teamId", table: TEAMS, key: "teamId", id: "tmid", json: "tm", parentJson: "team", up: "tUp", del: "tDel", re: "tTeam" });
  // H: a user's delete takes its mirror with it.
  const uid = c(user, "id");
  trigger("_ember_auth_mirror_user_d", `AFTER DELETE ON ${q(user.name)} BEGIN DELETE FROM "${ORGS}" WHERE "userId" = OLD.${uid}; DELETE FROM "${TEAMS}" WHERE "userId" = OLD.${uid}; END`);
  return out;
}

/** A mirror row as the router serves it: the member (or team-member) row, and its organization (or team) row. */
export interface Mirrored {
  row: Record<string, unknown>;
  joined: Record<string, unknown> | null;
}

export type Mirror = ReturnType<typeof createMirror>;

export function createMirror(h: { sql: SqlLike; options: BetterAuthOptions }) {
  const { sql } = h;
  const { user, member, org, tm, team } = outputs(h.options);
  const uid = q((user && columnOf(user, "id")) ?? "id");
  const held = (u: string) => !!user && sql.exec(`SELECT 1 AS "x" FROM ${q(user.name)} WHERE ${uid} = ?`, u).toArray().length > 0;
  const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));
  const kinds = {
    m: { table: ORGS, key: "orgId", id: "mid", json: "member", parent: "org", cols: member?.cols ?? [], pcols: org?.cols ?? [] },
    t: { table: TEAMS, key: "teamId", id: "tmid", json: "tm", parent: "team", cols: tm?.cols ?? [], pcols: team?.cols ?? [] },
  } as const;
  /** A stored row through today's output columns: one added since it was sent reads null, one hidden since goes. */
  const project = (cols: readonly string[], v: unknown) => {
    const r = JSON.parse(String(v)) as Record<string, unknown>;
    return Object.fromEntries(cols.map((col) => [col, r[col] ?? null]));
  };
  /** A row's output columns among those it has: a field hidden since O sent it is not stored, nor sent (`shown`). */
  const pick = (cols: readonly string[], r: unknown) => (r && typeof r === "object" ? Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, (r as Record<string, unknown>)[c]])) : r);
  return {
    /** A queue message of the mirror, in the delivery's transaction; false for a kind it does not know. */
    apply(msg: QueueMsg): boolean {
      const k = msg.t === "mUp" || msg.t === "mDel" || msg.t === "mOrg" ? kinds.m : msg.t === "tUp" || msg.t === "tDel" || msg.t === "tTeam" ? kinds.t : null;
      if (!k) return false;
      const op = msg.t.slice(1);
      if (op === "Up") {
        // A user this home no longer holds (deleted since O queued it) gets no rows back.
        if (!held(String(msg.u))) return true;
        sql.exec(
          `INSERT INTO "${k.table}" ("userId", "${k.key}", "${k.id}", "created", "${k.json}", "${k.parent}") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ("userId", "${k.key}") DO UPDATE SET "${k.id}" = excluded."${k.id}", "created" = excluded."created", "${k.json}" = excluded."${k.json}", "${k.parent}" = excluded."${k.parent}"`,
          String(msg.u), String(msg.k), msg.id as string, (msg.c ?? null) as string | null, JSON.stringify(pick(k.cols, msg.m)), json(pick(k.pcols, msg.p)),
        );
      } else if (op === "Del") {
        sql.exec(`DELETE FROM "${k.table}" WHERE "userId" = ? AND "${k.key}" = ?`, String(msg.u), String(msg.k));
      } else {
        sql.exec(`UPDATE "${k.table}" SET "${k.parent}" = ? WHERE "${k.key}" = ?`, json(msg.p), String(msg.k));
      }
      return true;
    },
    /** A `member` read's answer with only the columns Better Auth outputs (a count as is): what `counted` gets. */
    shown: (v: unknown): unknown => (Array.isArray(v) ? v.map((r) => pick(kinds.m.cols, r)) : pick(kinds.m.cols, v)),
    /** A user's member (`m`) or team-member (`t`) rows, by `(createdAt, id)` (D-92), each with its parent row. */
    rows(kind: "m" | "t", userId: string): Mirrored[] {
      const k = kinds[kind];
      return sql
        .exec(`SELECT "${k.json}" AS "row", "${k.parent}" AS "joined" FROM "${k.table}" WHERE "userId" = ? ORDER BY "created", "${k.id}"`, userId)
        .toArray()
        .map((r) => ({ row: project(k.cols, r.row), joined: r.joined === null ? null : project(k.pcols, r.joined) }));
    },
    /**
     * The pairs a request's own writes (`own`: the queue's sequence ranges its statements appended) queued a user's
     * mirror change to, each with the last such row: what its end flushes.
     */
    flushTargets(own: ReadonlyArray<readonly [number, number]>): Map<number, number> {
      const out = new Map<number, number>();
      for (const [after, upTo] of own) {
        const rows = sql.exec(`SELECT "target", MAX("seq") AS "s" FROM "${QUEUE_TABLE}" WHERE "seq" > ? AND "seq" <= ? AND json_extract("msg", '$.t') IN (${FLUSHED.map(lit).join(", ")}) GROUP BY "target"`, after, upTo);
        for (const r of rows.toArray()) out.set(Number(r.target), Math.max(out.get(Number(r.target)) ?? 0, Number(r.s)));
      }
      return out;
    },
  };
}
