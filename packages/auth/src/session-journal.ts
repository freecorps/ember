/**
 * Session events on the Auth object (#235, docs/design/auth-commands.md §9.2): the triggers that journal a session's
 * writes, and the read of a user's sessions a resync answers with. Both make a session's image with `imageSql`, the one
 * place that says what leaves this object: eight fields by name, never the token.
 */
import type { BetterAuthOptions } from "better-auth";
import { dateMsSql } from "./date-sql.ts";
import { tableSpecs, type SqlLike, type TableSpec } from "./ddl.ts";
import type { SessionSubscription } from "./session-events.ts";

/** Written by the triggers; the runtime's `SESSION_JOURNAL_TABLE` (a test holds them equal). */
export const SESSION_JOURNAL_TABLE = "_ember_session_journal";
/** A client chooses its user agent, and an event is an app shard's row: both strings are cut (characters). */
export const SESSION_USER_AGENT_MAX = 512;
export const SESSION_IP_MAX = 64;

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const FIELDS = ["id", "userId", "createdAt", "expiresAt", "ipAddress", "userAgent", "activeOrganizationId", "activeTeamId"] as const;

/** What a subscriber sees of a session row (`alias`), as a JSON object: ids as text, times in ms, `null` for a field the config lacks. */
function imageSql(session: TableSpec, alias: string): string {
  const value = (field: (typeof FIELDS)[number]): string => {
    const column = session.columns.find((c) => c.field === field);
    if (!column) return "NULL";
    const col = `${alias}.${q(column.name)}`;
    // A time that does not parse is 0, never null: the app shard could not read the event.
    if (field === "createdAt" || field === "expiresAt") return `COALESCE(${dateMsSql(col)}, 0)`;
    if (field === "ipAddress") return `substr(${col}, 1, ${SESSION_IP_MAX})`;
    if (field === "userAgent") return `substr(${col}, 1, ${SESSION_USER_AGENT_MAX})`;
    return `CAST(${col} AS TEXT)`;
  };
  return `json_object(${FIELDS.map((f) => `'${f}', ${value(f)}`).join(", ")})`;
}

function specsOf(options: BetterAuthOptions): { session: TableSpec; user: TableSpec; column: (field: string) => string } {
  const specs = tableSpecs(options);
  const session = specs.find((t) => t.key === "session");
  const user = specs.find((t) => t.key === "user");
  if (!session || !user) throw new Error("auth: no session or user table for session events");
  return { session, user, column: (field) => q(session.columns.find((c) => c.field === field)!.name) };
}

/**
 * The journal and its triggers, in the transaction of the write whatever its path (an endpoint, a cascade, a command). An
 * update is journaled when a field an event shows changed. A user's delete is their last row: the cascade that deletes
 * their sessions runs before an `AFTER DELETE` trigger. No `AUTOINCREMENT` (one row less per write): the conversion takes
 * rows in order and never remembers a number past its transaction. Run at boot like `userJournalDDL`.
 */
export function sessionJournalDDL(options: BetterAuthOptions, kinds: SessionSubscription["kinds"]): string[] {
  const { session, user, column } = specsOf(options);
  const now = dateMsSql("'now'");
  const row = (kind: string, id: string, data: string) => `INSERT INTO "${SESSION_JOURNAL_TABLE}" ("kind", "user_id", "at", "data") VALUES ('${kind}', CAST(${id} AS TEXT), ${now}, ${data});`;
  const visible = FIELDS.flatMap((f) => session.columns.find((c) => c.field === f)?.name ?? []).map(q);
  const body = {
    create: `AFTER INSERT ON ${q(session.name)} BEGIN ${row("create", `NEW.${column("userId")}`, imageSql(session, "NEW"))} END`,
    update: `AFTER UPDATE ON ${q(session.name)} WHEN ${visible.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")} BEGIN ${row("update", `NEW.${column("userId")}`, imageSql(session, "NEW"))} END`,
    delete: `AFTER DELETE ON ${q(session.name)} BEGIN ${row("delete", `OLD.${column("userId")}`, imageSql(session, "OLD"))} END`,
    gone: `AFTER DELETE ON ${q(user.name)} BEGIN ${row("gone", "OLD.id", "NULL")} END`,
  };
  return [
    `CREATE TABLE IF NOT EXISTS "${SESSION_JOURNAL_TABLE}" ("seq" INTEGER PRIMARY KEY, "kind" TEXT NOT NULL, "user_id" TEXT NOT NULL, "at" INTEGER NOT NULL, "data" TEXT)`,
    ...sessionJournalDropDDL(),
    ...([...kinds, "gone"] as const).map((k) => `CREATE TRIGGER "${SESSION_JOURNAL_TABLE}_${k}" ${body[k]}`),
  ];
}

/** No subscription: no trigger, so no session write costs a row more. The runtime drops the tables. */
export const sessionJournalDropDDL = (): string[] => ["create", "update", "delete", "gone"].map((k) => `DROP TRIGGER IF EXISTS "${SESSION_JOURNAL_TABLE}_${k}"`);

/** A session as an event shows it (the runtime's `SessionImage`). */
export interface SessionImage {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  ipAddress: string | null;
  userAgent: string | null;
  activeOrganizationId: string | null;
  activeTeamId: string | null;
}
/** What the runtime's outbox asks of the Auth class (its `SessionSource`, `auth-session-out.ts`). */
export interface SessionSource extends Pick<SessionSubscription, "to" | "fn"> {
  self: number;
  sessions(userId: string, limit: number): SessionImage[] | null;
}

export function sessionSource(o: { sql: SqlLike; options: BetterAuthOptions; sub: SessionSubscription; self: number }): SessionSource {
  const { session, user, column } = specsOf(o.options);
  return {
    self: o.self,
    fn: o.sub.fn,
    to: o.sub.to,
    sessions(userId, limit) {
      if (!o.sql.exec(`SELECT 1 AS x FROM ${q(user.name)} WHERE id = ?`, userId).toArray().length) return null;
      return o.sql
        .exec(`SELECT ${imageSql(session, "s")} AS "image" FROM ${q(session.name)} s WHERE s.${column("userId")} = ? ORDER BY s.${column("expiresAt")} DESC, s.id LIMIT ?`, userId, limit)
        .toArray()
        .map((r) => JSON.parse(String(r.image)) as SessionImage);
    },
  };
}
