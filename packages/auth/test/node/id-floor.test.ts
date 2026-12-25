// The floors of integer ids (`id-floor.ts`) as a boot sets them: what an object from before them still shows, and what a
// restore skips, whole or not at all. The ways to delete: test/plugins/id-floor.test.ts.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { migrate, tableSpecs, type SqlLike } from "../../src/ddl.ts";
import { bootIdFloors, GAP, GAP_MANY, ID_FLOOR_TABLE, idFloor, idFloorDDL } from "../../src/id-floor.ts";
import { FEED_TABLE } from "../../src/refresh/feed.ts";

const options = { emailAndPassword: { enabled: true }, advanced: { database: { generateId: "serial" } }, plugins: [organization({ teams: { enabled: true } })] } as BetterAuthOptions;
const AT = "2026-01-01T00:00:00.000Z";

function object(o: BetterAuthOptions = options) {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = { exec: (q, ...p) => { const rows = db.prepare(q).all(...(p as SQLInputValue[])) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  migrate(sql, o);
  /** As the Auth object's: one transaction, current when its triggers are there. */
  const boot = (generation: string | null = "00000000") => {
    const current = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${ID_FLOOR_TABLE}%'`).toArray().length > 0;
    db.exec("BEGIN");
    try {
      const skipped = bootIdFloors(sql, o, current, generation);
      db.exec("COMMIT");
      return skipped;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  const floors = () => Object.fromEntries(tableSpecs(o).map((t) => [t.name, idFloor(sql, t.name)]));
  const user = (id: number) => sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Synthetic', ?, 0, ?, ?)`, id, `${id}@example.test`, AT, AT);
  return { db, sql, boot, floors, user };
}

describe("an object from before the floors", () => {
  /** Each: where the id is found, the statements that put it there, and the floors that it raises. */
  const shows: Array<[string, string[], Record<string, number>]> = [
    ["the rows", [`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (12, 'x', 'x', '${AT}')`], { organization: 12 }],
    ["a session's fields that name a row without a reference", [`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (1, 'x', 'x', 0, '${AT}', '${AT}')`, `INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId", "activeTeamId") VALUES (2, 1, 't', '${AT}', '${AT}', '${AT}', '31', '32')`], { user: 1, session: 2, organization: 31, team: 32 }],
    ["the users' journal", [`CREATE TABLE "_ember_user_journal" (seq INTEGER PRIMARY KEY, user_id TEXT)`, `INSERT INTO "_ember_user_journal" (user_id) VALUES ('9'), ('41')`], { user: 41 }],
    ["the sessions' journal", [`CREATE TABLE "_ember_session_journal" (seq INTEGER PRIMARY KEY, user_id TEXT)`, `INSERT INTO "_ember_session_journal" (user_id) VALUES ('42')`], { user: 42 }],
    ["the replication journal", [`CREATE TABLE "_ember_replica_journal" (seq INTEGER PRIMARY KEY, model TEXT, row_id, org, user_id)`, `INSERT INTO "_ember_replica_journal" (model, row_id, org, user_id) VALUES ('member', 51, 52, 53), ('*', '*', NULL, NULL)`], { member: 51, organization: 52, user: 53 }],
    ["the invalidations", [`CREATE TABLE "${FEED_TABLE}" (seq INTEGER PRIMARY KEY, k TEXT)`, `INSERT INTO "${FEED_TABLE}" (k) VALUES ('s:61'), ('u:62')`], { session: 61, user: 62 }],
    ["the profile sync that waits", [`CREATE TABLE "_ember_outbox" (seq INTEGER PRIMARY KEY, args TEXT)`, `INSERT INTO "_ember_outbox" (args) VALUES ('{"event":"delete","user":{"id":"71"}}')`], { user: 71 }],
    ["the replication that waits, and the shards that were ever sent one", [`CREATE TABLE "_ember_replication" (seq INTEGER PRIMARY KEY, tbl TEXT, sid TEXT)`, `CREATE TABLE "_ember_replication_targets" (target TEXT PRIMARY KEY)`, `INSERT INTO "_ember_replication" (tbl, sid) VALUES ('auth:team', '81')`, `INSERT INTO "_ember_replication_targets" VALUES ('org:9'), ('org:82'), ('org:x1'), ('org:9007199254740993')`], { team: 81, organization: 82 }],
  ];
  it.each(shows)("%s", (_, statements, raised) => {
    const o = object();
    for (const s of statements) o.sql.exec(s);
    expect(o.boot()).toBe(false);
    expect(o.floors()).toEqual({ ...Object.fromEntries(tableSpecs(options).map((t) => [t.name, 0])), ...raised });
  });

  it("a table that a plugin adds later, and a trigger that is gone: they are looked at again, and no floor goes down", () => {
    const o = object();
    o.user(7);
    o.boot();
    o.sql.exec(`DELETE FROM "user"`);
    for (const t of o.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).toArray()) o.sql.exec(`DROP TRIGGER "${t.name}"`);
    o.boot();
    expect(o.floors().user).toBe(7);
  });
});

describe("the bookmark's first field", () => {
  const skipped = (from: Record<string, number>) => Object.fromEntries(tableSpecs(options).map((t) => [t.name, (from[t.name] ?? 0) + (["session", "verification"].includes(t.key) ? GAP_MANY : GAP)]));

  it("another than the last boot's: every table skips its gap, above its rows and its floor; the same: none", () => {
    const o = object();
    o.user(3);
    expect(o.boot("00000001")).toBe(true);
    expect(o.floors()).toEqual(skipped({ user: 3 }));
    expect([o.boot("00000001"), o.boot("00000001")]).toEqual([false, false]);
    expect(o.floors()).toEqual(skipped({ user: 3 }));
    o.user(2 ** 24 + 9);
    expect(o.boot("00000002")).toBe(true);
    expect(o.floors()).toEqual(skipped({ ...skipped({}), user: 2 ** 24 + 9 }));
    // A 32-bit column has room for more than a hundred of them.
    expect(GAP * 100).toBeLessThan(2 ** 31);
  });

  it("the first boot: none skipped in an object that was never restored, nor where it cannot be read", () => {
    expect([object().boot("00000000"), object().boot(null)]).toEqual([false, false]);
  });

  it("an object that is killed in the middle keeps neither: the next start skips", () => {
    const o = object();
    o.boot("00000001");
    const [before, kept] = [o.floors(), () => o.sql.exec(`SELECT "value" FROM "_ember_auth_meta"`).toArray()];
    const was = kept();
    // At each write of the boot, the last included.
    for (const [table, when] of [[ID_FLOOR_TABLE, `NEW."tbl" = 'user'`], [ID_FLOOR_TABLE, `NEW."tbl" = 'verification'`], ["_ember_auth_meta", "1"]] as const) {
      for (const at of ["INSERT", "UPDATE"]) o.sql.exec(`CREATE TRIGGER "cut_${at}" AFTER ${at} ON "${table}" WHEN ${when} BEGIN SELECT RAISE(ABORT, 'killed'); END`);
      expect(() => o.boot("00000002")).toThrow("killed");
      expect([o.floors(), kept()]).toEqual([before, was]);
      for (const at of ["INSERT", "UPDATE"]) o.sql.exec(`DROP TRIGGER "cut_${at}"`);
    }
    expect(o.boot("00000002")).toBe(true);
    expect(o.floors().user).toBe(before.user! + GAP);
  });
});

it("text ids: nothing to make", () => {
  expect(idFloorDDL({ emailAndPassword: { enabled: true } })).toEqual([]);
});
