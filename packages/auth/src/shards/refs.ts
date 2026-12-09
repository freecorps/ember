/**
 * The organization tier's references to users across Auth shards (docs/design/auth-sharding.md §6.2–§6.3, D-c8, #217
 * c5a1): a user lives on its home H, and the rows that name it (a member, a team member, an invitation by it, an SSO
 * provider it registered) on their organization's shard O, so the foreign keys and their `ON DELETE CASCADE` are gone
 * at N > 1 (`ddl.ts` `ORG_USER_REFS`) and this module replaces them:
 *
 * - **`refAdd`** (§6.2, RA7, RB7, RC2). Before O commits the first row naming user U, O registers with U's home by a
 *   synchronous RPC, outside any transaction, with O's counter `v`. H records O in `_ember_auth_refs` and answers U's
 *   row, or `deleted` when U is gone (an id is never reused, RC22). O keeps the answer in `_ember_auth_ref_pending`
 *   for 60 s on its own clock: a commit must follow its registration within that window, or O registers again.
 * - **The cascade.** H's user delete queues `userDeleted` to every shard in its refs, in the delete's transaction. O
 *   applies it in one transaction: the four tables' rows naming U, the copy, and a 10-minute tombstone that refuses a
 *   later commit for U (it outlives the 60 s window by 9 minutes). The local half, for the rows on H itself, is one
 *   `<table>__ember_user_cascade` trigger per table (the foreign key's cascade, §6.2).
 * - **`refDel`.** When the last row naming U leaves O, O deletes the copy and queues `refDel(U, O, v)` to H in the same
 *   transaction. H keeps the newest `v` per (U, O), the removed entry as a 10-minute tombstone: a late `refAdd` with an
 *   older `v` cannot undo a `refDel`. A re-add after the tombstone is gone would only list O again, a harmless superset:
 *   at worst H sends O a `userDeleted` that changes nothing (D-85).
 * - **The member-user copy** (§6.3). O writes U's row from the `refAdd` answer in the transaction of the first row that
 *   names U (unless a copy exists), and serves `user where id IN (…)` and member → user joins from it (`router.ts`).
 *   c5a1 writes it at the add only: a later profile change reaches it with c5a2's `uver` feed.
 *
 * Commit triggers enforce the rule whatever path writes a row: a row naming a tombstoned user, or one with neither a
 * copy nor a registration, is refused (fail closed). Installed only on Auth shards (the `testShards` flag with N > 1).
 */
import { APIError } from "better-auth/api";
import { ORG_USER_REFS, type SqlLike, type TableSpec } from "../ddl.ts";
import { notRoutable, shardOf } from "../routing.ts";
import { QUEUE_TABLE, SQL_NOW_MS, type QueueMsg } from "./queues.ts";
import { authBusy } from "./reservations.ts";

const REFS = "_ember_auth_refs";
const COPY = "_ember_auth_member_users";
const PENDING = "_ember_auth_ref_pending";
const TOMBS = "_ember_auth_ref_tombs";
const COUNTER = "_ember_auth_ref_v";

/** §6.2: a row naming U commits within this long of O's registration with U's home, on O's clock. */
export const REGISTRATION_MS = 60_000;
/** §6.2: O refuses a commit for a user its `userDeleted` named, this long (the window plus 9 minutes). */
export const USER_TOMBSTONE_MS = 600_000;
/** D-85: H keeps a removed reference (`refDel`) and its `v` this long. */
export const REF_TOMBSTONE_MS = 600_000;
/** §4.2: a remote call's deadline. */
const DEADLINE_MS = 2000;
/** The prefix of the commit triggers' refusals (`refusalOf`). */
const REFUSAL = "AuthRefs";

export const REFS_TABLES_DDL = [
  // H: the shards that hold a row naming one of its users; `live` 0 is a `refDel` tombstone keeping its `v` (D-85).
  `CREATE TABLE IF NOT EXISTS "${REFS}" ("userId" TEXT NOT NULL, "shard" INTEGER NOT NULL, "v" INTEGER NOT NULL, "live" INTEGER NOT NULL, "at" INTEGER NOT NULL, PRIMARY KEY ("userId", "shard")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${REFS}_dead" ON "${REFS}" ("at") WHERE "live" = 0`,
  // O: the member-user copy (§6.3): the user row as its home stored it (JSON), and the home.
  `CREATE TABLE IF NOT EXISTS "${COPY}" ("id" TEXT PRIMARY KEY, "home" INTEGER NOT NULL, "row" TEXT NOT NULL) WITHOUT ROWID`,
  // O: the registrations of the requests in progress, with the home's answer, until 60 s after them.
  `CREATE TABLE IF NOT EXISTS "${PENDING}" ("userId" TEXT PRIMARY KEY, "home" INTEGER NOT NULL, "row" TEXT NOT NULL, "at" INTEGER NOT NULL) WITHOUT ROWID`,
  // O: the users a `userDeleted` named (or a `refAdd` answered gone), 10 minutes.
  `CREATE TABLE IF NOT EXISTS "${TOMBS}" ("userId" TEXT PRIMARY KEY, "at" INTEGER NOT NULL) WITHOUT ROWID`,
  // O: its reference counter `v` (§6.2), one row.
  `CREATE TABLE IF NOT EXISTS "${COUNTER}" ("k" INTEGER PRIMARY KEY CHECK ("k" = 0), "v" INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO "${COUNTER}" ("k", "v") VALUES (0, 0)`,
];

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const ident = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_");
const columnOf = (t: TableSpec, field: string) => t.columns.find((c) => c.field === field)?.name;

/** The tables of §6.2 present in this schema, with their user column (physical names). */
export function refTablesOf(specs: readonly TableSpec[]): Array<{ key: string; table: string; col: string }> {
  return Object.entries(ORG_USER_REFS).flatMap(([key, field]) => {
    const t = specs.find((s) => s.key === key);
    const col = t && columnOf(t, field);
    return t && col ? [{ key, table: t.name, col }] : [];
  });
}

/**
 * The tables and triggers of this module (every statement idempotent: triggers are dropped and created again):
 * - on each of §6.2's tables: the commit check (`_i`, a tombstoned or unregistered user refused), the copy written from
 *   the registration (`_c`), a user reference that never changes (`_u`), and the last row's `refDel` (`_d`);
 * - on the user table: the local cascade (`<table>__ember_user_cascade`, §6.2's name, which c7 creates too) and the
 *   `userDeleted` fan-out with the local tombstone (`_ember_auth_refs_user_d`).
 */
export function refsDDL(specs: readonly TableSpec[], self: number): string[] {
  const out = [...REFS_TABLES_DDL];
  const user = specs.find((t) => t.key === "user");
  const uid = user && columnOf(user, "id");
  if (!user || !uid) return out;
  const refs = refTablesOf(specs);
  const noneLeft = (v: string) => refs.map((r) => `NOT EXISTS (SELECT 1 FROM ${q(r.table)} WHERE ${q(r.col)} = ${v})`).join(" AND ");
  const v = `(SELECT "v" FROM "${COUNTER}" WHERE "k" = 0)`;
  const trigger = (name: string, body: string) => out.push(`DROP TRIGGER IF EXISTS "${name}"`, `CREATE TRIGGER "${name}" ${body}`);
  for (const r of refs) {
    const t = q(r.table);
    const c = q(r.col);
    const name = `_ember_auth_refs_${ident(r.table)}`;
    // The deletes' `NOT EXISTS` and the cascade read by the user column.
    out.push(`CREATE INDEX IF NOT EXISTS "${name}_user" ON ${t} (${c})`);
    trigger(
      `${name}_i`,
      `BEFORE INSERT ON ${t} WHEN NEW.${c} IS NOT NULL BEGIN ` +
        `SELECT RAISE(ABORT, '${REFUSAL}: deleted') WHERE EXISTS (SELECT 1 FROM "${TOMBS}" WHERE "userId" = NEW.${c}); ` +
        `SELECT RAISE(ABORT, '${REFUSAL}: unregistered') WHERE NOT EXISTS (SELECT 1 FROM "${COPY}" WHERE "id" = NEW.${c}) AND NOT EXISTS (SELECT 1 FROM "${PENDING}" WHERE "userId" = NEW.${c}); END`,
    );
    // The registration is used up by the row it let in: from here the copy says O references U.
    trigger(
      `${name}_c`,
      `AFTER INSERT ON ${t} WHEN NEW.${c} IS NOT NULL BEGIN INSERT OR IGNORE INTO "${COPY}" ("id", "home", "row") SELECT "userId", "home", "row" FROM "${PENDING}" WHERE "userId" = NEW.${c}; DELETE FROM "${PENDING}" WHERE "userId" = NEW.${c}; END`,
    );
    trigger(`${name}_u`, `BEFORE UPDATE OF ${c} ON ${t} WHEN NEW.${c} IS NOT OLD.${c} BEGIN SELECT RAISE(ABORT, '${REFUSAL}: changed'); END`);
    trigger(
      `${name}_d`,
      `AFTER DELETE ON ${t} WHEN OLD.${c} IS NOT NULL AND ${noneLeft(`OLD.${c}`)} BEGIN ` +
        `UPDATE "${COUNTER}" SET "v" = "v" + 1 WHERE "k" = 0; ` +
        `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "home", json_object('t', 'refDel', 'u', "id", 'o', ${self}, 'v', ${v}), ${SQL_NOW_MS} FROM "${COPY}" WHERE "id" = OLD.${c} AND "home" <> ${self}; ` +
        `UPDATE "${REFS}" SET "live" = 0, "v" = ${v}, "at" = ${SQL_NOW_MS} WHERE "userId" = OLD.${c} AND "shard" = ${self}; ` +
        // A registration still pending predates this `refDel`: H no longer lists O for it (c5a1-3).
        `DELETE FROM "${PENDING}" WHERE "userId" = OLD.${c}; ` +
        `DELETE FROM "${COPY}" WHERE "id" = OLD.${c}; END`,
    );
    trigger(`${r.table}__ember_user_cascade`, `AFTER DELETE ON ${q(user.name)} BEGIN DELETE FROM ${t} WHERE ${c} = OLD.${q(uid)}; END`);
  }
  trigger(
    "_ember_auth_refs_user_d",
    `AFTER DELETE ON ${q(user.name)} BEGIN ` +
      `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "shard", json_object('t', 'userDeleted', 'u', OLD.${q(uid)}), ${SQL_NOW_MS} FROM "${REFS}" WHERE "userId" = OLD.${q(uid)} AND "live" = 1 AND "shard" <> ${self}; ` +
      `DELETE FROM "${REFS}" WHERE "userId" = OLD.${q(uid)}; ` +
      `INSERT OR REPLACE INTO "${TOMBS}" ("userId", "at") VALUES (OLD.${q(uid)}, ${SQL_NOW_MS}); ` +
      `DELETE FROM "${PENDING}" WHERE "userId" = OLD.${q(uid)}; ` +
      `DELETE FROM "${COPY}" WHERE "id" = OLD.${q(uid)}; END`,
  );
  return out;
}

/** O's registration with a user's home (§6.2). */
export interface RefAddMsg {
  userId: string;
  /** The registering shard. */
  o: number;
  /** O's counter: H keeps the newest per (U, O). */
  v: number;
}
/**
 * H's answer: the user's row as stored (physical columns); the user is gone; or `stale`: H holds a newer `refDel` from O
 * than this `v` (O's own removal overtook a registration still in flight), so nothing was recorded and O registers
 * again with a fresh `v`, which is newer than any `refDel` it has sent.
 */
export type RefAddAnswer = { user: Record<string, unknown> } | { deleted: true } | { stale: true };

/** The RPC one Auth shard serves to the others for this module (§12: counted per operation, like every Auth RPC). */
export interface RefsRpc {
  refAdd(m: RefAddMsg): Promise<RefAddAnswer>;
}

/** What the Auth DO (or a test harness) gives this module. */
export interface RefsHost {
  n: number;
  self: number;
  sql: SqlLike;
  /** A transaction over synchronous SQL (`transactionSync` in the DO). */
  tx<R>(fn: () => R): R | Promise<R>;
  now(): number;
  stub(shard: number): RefsRpc;
  specs: readonly TableSpec[];
}

/** The answer to a row naming a user who is gone: Better Auth's own code for a missing user. */
export const userGone = (): APIError => new APIError("BAD_REQUEST", { code: "USER_NOT_FOUND", message: "User not found" });

/**
 * A commit trigger's refusal as the request answers it (null: not one): a tombstoned user is gone; a row with no
 * registration is `AUTH_BUSY` (a registration that a concurrent `refDel` overtook: the retry registers again); a
 * user reference changed in place is refused.
 */
export function refusalOf(e: unknown): Error | null {
  const m = e instanceof Error ? e.message : "";
  if (!m.includes(`${REFUSAL}: `)) return null;
  if (m.includes(`${REFUSAL}: deleted`)) return userGone();
  if (m.includes(`${REFUSAL}: unregistered`)) return authBusy("a row naming a user commits only after its home registered this shard (§6.2): retry");
  return notRoutable("a row's user reference never changes on Auth shards (§6.2)");
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)));
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export type Refs = ReturnType<typeof createRefs>;

export function createRefs(h: RefsHost) {
  const { sql, self, n } = h;
  const user = h.specs.find((t) => t.key === "user");
  const uid = (user && columnOf(user, "id")) ?? "id";
  const refTables = refTablesOf(h.specs);
  const nextV = (): number => Number(sql.exec(`UPDATE "${COUNTER}" SET "v" = "v" + 1 WHERE "k" = 0 RETURNING "v"`).toArray()[0]?.v ?? 0);
  const userRow = (id: string) => (user ? sql.exec(`SELECT * FROM ${q(user.name)} WHERE ${q(uid)} = ?`, id).toArray()[0] : undefined);
  const tombstone = (userId: string, at: number) => sql.exec(`INSERT OR REPLACE INTO "${TOMBS}" ("userId", "at") VALUES (?, ?)`, userId, at);
  const pending = (userId: string, home: number, row: Record<string, unknown>, at: number) =>
    sql.exec(`INSERT OR REPLACE INTO "${PENDING}" ("userId", "home", "row", "at") VALUES (?, ?, ?, ?)`, userId, home, JSON.stringify(row), at);

  /** H's side of `refAdd`, synchronous (one transaction): O recorded with `v` unless H holds a newer one. */
  function answer(m: RefAddMsg): RefAddAnswer {
    const row = userRow(m.userId);
    if (!row) return { deleted: true };
    sql.exec(
      `INSERT INTO "${REFS}" ("userId", "shard", "v", "live", "at") VALUES (?, ?, ?, 1, ?) ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 1, "at" = excluded."at" WHERE excluded."v" > "${REFS}"."v"`,
      m.userId, m.o, m.v, h.now(),
    );
    // A late `refAdd` never undoes a newer `refDel` (§6.2), and is never answered as if it registered (c5a1-2).
    const live = sql.exec(`SELECT "live" FROM "${REFS}" WHERE "userId" = ? AND "shard" = ?`, m.userId, m.o).toArray()[0]?.live;
    return Number(live) === 1 ? { user: row } : { stale: true };
  }

  /** The registration of a user homed here (H = O): no RPC, in the caller's transaction. */
  function registerHere(userId: string): void {
    const now = h.now();
    const a = answer({ userId, o: self, v: nextV() });
    if ("deleted" in a) {
      tombstone(userId, now);
      throw userGone();
    }
    // A fresh `v` is newer than every `refDel` this shard wrote: never stale here.
    if (!("user" in a)) throw new Error("auth: a local refAdd was answered stale");
    pending(userId, self, a.user, now);
  }

  return {
    /** `Auth.refAdd` on U's home (§6.2): refused unless U is homed here. */
    async refAdd(m: RefAddMsg): Promise<RefAddAnswer> {
      if (shardOf(m.userId, n) !== self) throw notRoutable(`refAdd of user ${m.userId} reached Auth shard ${self}: its home is shard ${shardOf(m.userId, n)}`);
      return h.tx(() => answer(m));
    },
    /**
     * O registers with U's home before the first row naming U commits (§6.2), outside any transaction: the answer kept
     * for 60 s. A user gone answers `USER_NOT_FOUND` (and O keeps a tombstone); a home that does not answer, `AUTH_BUSY`.
     */
    async register(userId: string): Promise<void> {
      // A user this shard knows is gone answers at once (§6.2: an id is never reused).
      if (sql.exec(`SELECT 1 FROM "${TOMBS}" WHERE "userId" = ?`, userId).toArray().length) throw userGone();
      const home = shardOf(userId, n);
      if (home === self) return void (await h.tx(() => registerHere(userId)));
      let a: RefAddAnswer = { stale: true };
      // A `stale` answer is asked again once with a fresh `v` (newer than the `refDel` that overtook the first).
      for (let attempt = 0; attempt < 2 && "stale" in a; attempt++) {
        const v = await h.tx(() => nextV());
        try {
          a = await within(h.stub(home).refAdd({ userId, o: self, v }), DEADLINE_MS);
        } catch (e) {
          console.error(`ember: auth refAdd of a user homed on Auth shard ${home} failed on shard ${self}: ${e instanceof Error ? e.message : String(e)}`);
          throw authBusy(`the home of user ${userId} (Auth shard ${home}) did not register this shard (§6.2)`);
        }
      }
      if ("stale" in a) throw authBusy(`the home of user ${userId} (Auth shard ${home}) answered a registration stale twice (§6.2)`);
      const now = h.now();
      if ("deleted" in a) {
        await h.tx(() => tombstone(userId, now));
        throw userGone();
      }
      await h.tx(() => pending(userId, home, a.user, now));
    },
    registerHere,
    /** Whether a row naming `userId` may commit here without registering: a copy (O references U), or a fresh registration. */
    registered(userId: string): boolean {
      if (sql.exec(`SELECT 1 FROM "${COPY}" WHERE "id" = ?`, userId).toArray().length) return true;
      return sql.exec(`SELECT 1 FROM "${PENDING}" WHERE "userId" = ? AND "at" >= ?`, userId, h.now() - REGISTRATION_MS).toArray().length > 0;
    },
    /** The member-user copy's rows of `ids` (§6.3), by id: the user rows as their homes stored them. */
    copied(ids: readonly string[]): Map<string, Record<string, unknown>> {
      const out = new Map<string, Record<string, unknown>>();
      for (let i = 0; i < ids.length; i += 90) {
        const part = ids.slice(i, i + 90);
        for (const r of sql.exec(`SELECT "id", "row" FROM "${COPY}" WHERE "id" IN (${part.map(() => "?").join(", ")})`, ...part).toArray()) {
          out.set(String(r.id), JSON.parse(String(r.row)) as Record<string, unknown>);
        }
      }
      return out;
    },
    /** A queue message of this module, in the delivery's transaction; false for a kind it does not know. */
    apply(msg: QueueMsg): boolean {
      if (msg.t === "userDeleted") {
        const u = String(msg.u);
        // The tombstone first, then the copy (so the rows' delete triggers send no `refDel` to a home that deleted U).
        tombstone(u, h.now());
        sql.exec(`DELETE FROM "${PENDING}" WHERE "userId" = ?`, u);
        sql.exec(`DELETE FROM "${COPY}" WHERE "id" = ?`, u);
        for (const r of refTables) sql.exec(`DELETE FROM ${q(r.table)} WHERE ${q(r.col)} = ?`, u);
        return true;
      }
      if (msg.t === "refDel") {
        sql.exec(
          `INSERT INTO "${REFS}" ("userId", "shard", "v", "live", "at") VALUES (?, ?, ?, 0, ?) ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at" WHERE excluded."v" > "${REFS}"."v"`,
          String(msg.u), Number(msg.o), Number(msg.v), h.now(),
        );
        return true;
      }
      return false;
    },
    /** The retention (the alarm's): tombstones after 10 minutes, registrations after their 60 s. */
    prune(now: number): void {
      sql.exec(`DELETE FROM "${TOMBS}" WHERE "at" < ?`, now - USER_TOMBSTONE_MS);
      sql.exec(`DELETE FROM "${PENDING}" WHERE "at" < ?`, now - REGISTRATION_MS);
      sql.exec(`DELETE FROM "${REFS}" WHERE "live" = 0 AND "at" < ?`, now - REF_TOMBSTONE_MS);
    },
    /** When the next `prune` has something to remove, or null. */
    nextPrune(): number | null {
      const r = sql
        .exec(
          `SELECT MIN("t") AS t FROM (SELECT MIN("at") + ${USER_TOMBSTONE_MS} AS t FROM "${TOMBS}" UNION ALL SELECT MIN("at") + ${REGISTRATION_MS} FROM "${PENDING}" UNION ALL SELECT MIN("at") + ${REF_TOMBSTONE_MS} FROM "${REFS}" WHERE "live" = 0)`,
        )
        .toArray()[0];
      return r?.t === null || r?.t === undefined ? null : Number(r.t);
    },
  };
}
