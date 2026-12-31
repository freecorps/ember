// The floors of integer ids (`id-floor.ts`) as a boot sets them: what an object from before them still shows, and what a
// restore skips, whole or not at all. The ways to delete: test/plugins/id-floor.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins";
import { afterAll, describe, expect, it } from "vitest";
import { migrate, tableSpecs, type SqlLike } from "../../src/ddl.ts";
import { bootIdFloors, GAP, GAP_MANY, ID_FLOOR_META, ID_FLOOR_TABLE, idFloor, idFloorDDL, LEAST_MS, RATE, RATE_MANY } from "../../src/id-floor.ts";
import { FEED_TABLE } from "../../src/refresh/feed.ts";
import { bootIdFloorsBefore1145 } from "./id-floor-before-1145.ts";

const options = { emailAndPassword: { enabled: true }, advanced: { database: { generateId: "serial" } }, plugins: [organization({ teams: { enabled: true } })] } as BetterAuthOptions;
const AT = "2026-01-01T00:00:00.000Z";

const dir = mkdtempSync(join(tmpdir(), "ember-id-floor-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

/** `from`: a file with another object's rows. */
function object(o: BetterAuthOptions = options, from = ":memory:") {
  const db = new DatabaseSync(from);
  const sql: SqlLike = { exec: (q, ...p) => { const rows = db.prepare(q).all(...(p as SQLInputValue[])) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  migrate(sql, o);
  /**
   * As the Auth object's: one transaction, current when its triggers are there. Without a `now` no time is kept, so each step
   * is a whole gap. `boots`: another version's.
   */
  const boot = (generation: string | null = "00000000", now?: number, boots: typeof bootIdFloors = bootIdFloors) => {
    const have = new Set(sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'trigger'`).toArray().map((r) => r.sql));
    const current = idFloorDDL(o).every((stmt) => !stmt.startsWith("CREATE TRIGGER") || have.has(stmt));
    db.exec("BEGIN");
    try {
      const skipped = boots(sql, o, current, generation, now as number);
      db.exec("COMMIT");
      return skipped;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  const floors = () => Object.fromEntries(tableSpecs(o).map((t) => [t.key, idFloor(sql, t.key)]));
  /** The object as it is now, with these options from then on: what a restore to this time brings back. */
  const saved = () => {
    const file = join(dir, `${++files}.sqlite`);
    db.exec(`VACUUM INTO '${file}'`);
    return (then = o) => {
      const at = join(dir, `${++files}.sqlite`);
      const copy = new DatabaseSync(file);
      copy.exec(`VACUUM INTO '${at}'`);
      copy.close();
      return object(then, at);
    };
  };
  const user = (id: number) => sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Synthetic', ?, 0, ?, ?)`, id, `${id}@example.test`, AT, AT);
  const kept = () => JSON.parse(String(sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, ID_FLOOR_META).toArray()[0]!.value)) as Record<string, unknown>;
  return { db, sql, boot, floors, user, saved, kept };
}

describe("an object from before the floors", () => {
  /** Each: where the id is found, the statements that put it there, and the floors that it raises. */
  const shows: Array<[string, string[], Record<string, number>]> = [
    ["the rows", [`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (12, 'x', 'x', '${AT}')`], { organization: 12 }],
    ["a session's fields that name a row without a reference", [`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (1, 'x', 'x', 0, '${AT}', '${AT}')`, `INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId", "activeTeamId") VALUES (2, 1, 't', '${AT}', '${AT}', '${AT}', '31', '32')`], { user: 1, session: 2, organization: 31, team: 32 }],
    ["what a verification is for, a user's id alone", [`INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (1, 'reset-password:x', '91', '${AT}', '${AT}', '${AT}'), (2, 'x', '{"id":"99"}', '${AT}', '${AT}', '${AT}'), (3, 'y', '98:0', '${AT}', '${AT}', '${AT}')`], { user: 91, verification: 3 }],
    ["an invitation to several teams", [`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (1, 'x', 'x', 0, '${AT}', '${AT}')`, `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (1, 'x', 'x', '${AT}')`, ...["'7,18,9'", "'11'", "'x,99'", "NULL", "''"].map((teams, i) => `INSERT INTO "invitation" ("id", "organizationId", "email", "teamId", "status", "expiresAt", "createdAt", "inviterId") VALUES (${i + 1}, 1, 'x', ${teams}, 'pending', '${AT}', '${AT}', 1)`)], { user: 1, organization: 1, invitation: 5, team: 18 }],
    ["the users' journal", [`CREATE TABLE "_ember_user_journal" (seq INTEGER PRIMARY KEY, user_id TEXT)`, `INSERT INTO "_ember_user_journal" (user_id) VALUES ('9'), ('41')`], { user: 41 }],
    ["the sessions' journal", [`CREATE TABLE "_ember_session_journal" (seq INTEGER PRIMARY KEY, user_id TEXT)`, `INSERT INTO "_ember_session_journal" (user_id) VALUES ('42')`], { user: 42 }],
    ["the replication journal", [`CREATE TABLE "_ember_replica_journal" (seq INTEGER PRIMARY KEY, model TEXT, row_id, org, user_id)`, `INSERT INTO "_ember_replica_journal" (model, row_id, org, user_id) VALUES ('member', 51, 52, 53), ('*', '*', NULL, NULL)`], { member: 51, organization: 52, user: 53 }],
    ["the invalidations", [`CREATE TABLE "${FEED_TABLE}" (seq INTEGER PRIMARY KEY, k TEXT)`, `INSERT INTO "${FEED_TABLE}" (k) VALUES ('s:61'), ('u:62')`], { session: 61, user: 62 }],
    ["the profile sync that waits", [`CREATE TABLE "_ember_outbox" (seq INTEGER PRIMARY KEY, args TEXT)`, `INSERT INTO "_ember_outbox" (args) VALUES ('{"event":"delete","user":{"id":"71"}}'), ('{"cut'), ('')`], { user: 71 }],
    ["the replication that waits, and the shards that were ever sent one", [`CREATE TABLE "_ember_replication" (seq INTEGER PRIMARY KEY, tbl TEXT, sid TEXT)`, `CREATE TABLE "_ember_replication_targets" (target TEXT PRIMARY KEY)`, `INSERT INTO "_ember_replication" (tbl, sid) VALUES ('auth:team', '81')`, `INSERT INTO "_ember_replication_targets" VALUES ('org:9'), ('org:82'), ('org:x1'), ('org:9007199254740993')`], { team: 81, organization: 82 }],
  ];
  it.each(shows)("%s", (_, statements, raised) => {
    const o = object();
    for (const s of statements) o.sql.exec(s);
    expect(o.boot()).toBe(false);
    expect(o.floors()).toEqual({ ...Object.fromEntries(tableSpecs(options).map((t) => [t.key, 0])), ...raised });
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
  const gap = (model: string) => (["session", "verification"].includes(model) ? GAP_MANY : GAP);
  /** Every floor after so many steps, above `from`. */
  const after = (steps: number, from: Record<string, number> = {}) => Object.fromEntries(tableSpecs(options).map((t) => [t.key, (from[t.key] ?? 0) + steps * gap(t.key)]));

  it("another than the last boot's: every model skips a gap for each step, above its rows and its floor; the same: none", () => {
    const o = object();
    o.user(3);
    expect(o.boot("00000001")).toBe(true);
    expect(o.floors()).toEqual(after(1, { user: 3 }));
    expect([o.boot("00000001"), o.boot("00000001")]).toEqual([false, false]);
    expect(o.floors()).toEqual(after(1, { user: 3 }));
    o.user(GAP + 9);
    // Hexadecimal: from 1 to 16.
    expect(o.boot("00000010")).toBe(true);
    expect(o.floors()).toEqual(after(16, { user: 9 }));
    // Lower, which no restore is known to do: one step.
    expect(o.boot("0000000f")).toBe(true);
    expect(o.floors()).toEqual(after(17, { user: 9 }));
  });

  it("after a gap, the newest row deleted is below the floor, which stays", () => {
    const o = object();
    o.user(3);
    o.boot("00000001");
    o.sql.exec(`DELETE FROM "user"`);
    expect(o.floors()).toEqual(after(1, { user: 3 }));
  });

  it("the first boot: none skipped in an object that was never restored, nor where it cannot be read", () => {
    const o = object();
    expect([o.boot("00000000"), o.boot("00000000")]).toEqual([false, false]);
    const p = object();
    expect([p.boot(null), p.boot(null), p.boot("00000000")]).toEqual([false, false, false]);
    expect(p.boot("00000002")).toBe(true);
    expect(p.floors()).toEqual(after(2));
  });

  /** Boots at each field in turn: `restore` brings the rows of the time back, `null` leaves those there are. A user is made at each; none twice. */
  const given = (o: ReturnType<typeof object>, turns: Array<[field: string | null, restore: (() => ReturnType<typeof object>) | null]>) => {
    const ids: number[] = [];
    const make = () => {
      const [r] = o.sql.exec(`SELECT MAX("id") AS id FROM "user"`).toArray();
      const id = Math.max(Number(r!.id ?? 0), idFloor(o.sql, "user") ?? 0) + 1;
      o.user(id);
      ids.push(id);
    };
    for (const [field, restore] of turns) {
      if (restore) o = restore();
      o.boot(field);
      for (let i = 0; i < 3; i++) make();
    }
    expect(new Set(ids).size, ids.join()).toBe(ids.length);
    return ids;
  };

  it("two restores to one time, and one that is undone: no id twice", () => {
    const o = object();
    o.user(1);
    o.boot("00000004");
    const time = o.saved();
    // Given after that time, and lost with the first restore.
    const lost = [1, 2, 3].map((i) => 1 + 4 * GAP + i);
    lost.forEach((id) => o.user(id));
    const latest = o.saved();
    const ids = given(o, [["00000005", time], ["00000006", time], ["00000007", latest], ["00000009", time]]);
    expect(ids.filter((id) => lost.includes(id))).toEqual([]);
    expect(ids.map((id) => Math.floor(id / GAP))).toEqual([5, 5, 5, 6, 6, 6, 7, 7, 7, 9, 9, 9]);
  });

  it("two restores to a time before the floors", () => {
    const o = object();
    o.user(1);
    const time = o.saved();
    [2, 3, 4].forEach((id) => o.user(id));
    const ids = given(o, [["00000001", time], ["00000002", time]]);
    expect(ids.every((id) => id > 4)).toBe(true);
  });

  it("a boot that cannot read it: one step, once; the last one it read counts again when it can", () => {
    const o = object();
    o.boot("00000003");
    expect([o.boot(null), o.boot(null), o.boot("00000003"), o.boot("00000003")]).toEqual([true, false, false, false]);
    expect(o.floors()).toEqual(after(4));
    expect([o.boot(null), o.boot("00000005")]).toEqual([true, true]);
    expect(o.floors()).toEqual(after(7));
  });

  it("whatever the field holds, the floor is an integer that JavaScript holds, with room above it", () => {
    for (const field of ["ffffffff", "f".repeat(16), "f".repeat(400)]) {
      const o = object();
      o.boot("00000000");
      o.boot(field);
      const floors = o.floors();
      for (const id of Object.values(floors)) expect([Number.isSafeInteger(id), id! > GAP, id! < Number.MAX_SAFE_INTEGER / 2 + 1]).toEqual([true, true, true]);
      o.boot("00000001");
      for (const [model, id] of Object.entries(o.floors())) expect([model, Number.isSafeInteger(id), id! > floors[model]!]).toEqual([model, true, true]);
    }
  });

  it.each([2 ** 21, 2 ** 29])("where the line has ended (field %i), a step of several is a gap for each still", (field) => {
    const at = (n: number) => (field + n).toString(16);
    const o = object();
    o.boot("0");
    o.boot(at(0));
    const back = o.saved();
    // Three starts, then a restore to before them, which moves the field on by one more: above every floor there was.
    for (const n of [1, 2, 3]) o.boot(at(n));
    const restored = back();
    restored.boot(at(4));
    const [was, is] = [o.floors(), restored.floors()];
    expect(is.session! - was.session!).toBe(GAP_MANY);
    expect(is.user! - was.user!).toBe(GAP);
  });

  it("a plugin that is not there at that boot: its models get their gap when it is back", () => {
    const without = { ...options, plugins: [] } as BetterAuthOptions;
    const o = object();
    o.sql.exec(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (5, 'x', 'x', '${AT}')`);
    o.boot("00000000");
    o.sql.exec(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (6, 'y', 'y', '${AT}')`);
    const time = o.saved();
    const first = time(without);
    expect([first.boot("00000001"), first.floors().user]).toEqual([true, GAP]);
    const back = first.saved()(options);
    expect(back.boot("00000001")).toBe(false);
    expect(back.floors()).toEqual(after(1, { organization: 6 }));
    // Nor was it ever there: the steps so far are its own too.
    const never = object(without);
    never.boot("00000002");
    const added = never.saved()(options);
    added.boot("00000002");
    expect(added.floors()).toEqual(after(2));
  });

  it("an object that is killed in the middle keeps neither: the next start skips", () => {
    const o = object();
    o.boot("00000001");
    const [before, kept] = [o.floors(), () => o.sql.exec(`SELECT "value" FROM "_ember_auth_meta"`).toArray()];
    const was = kept();
    for (const [table, when] of [["_ember_auth_meta", "1"], [ID_FLOOR_TABLE, `NEW."model" = 'user'`], [ID_FLOOR_TABLE, `NEW."model" = 'verification'`]] as const) {
      for (const at of ["INSERT", "UPDATE"]) o.sql.exec(`CREATE TRIGGER "cut_${at}" AFTER ${at} ON "${table}" WHEN ${when} BEGIN SELECT RAISE(ABORT, 'killed'); END`);
      expect(() => o.boot("00000002")).toThrow("killed");
      expect([o.floors(), kept()]).toEqual([before, was]);
      for (const at of ["INSERT", "UPDATE"]) o.sql.exec(`DROP TRIGGER "cut_${at}"`);
    }
    expect(o.boot("00000002")).toBe(true);
    expect(o.floors()).toEqual(after(2));
  });
});

describe("a step whose time is kept (#1145): what the object can have made since the last one, not a whole gap", () => {
  const [SECOND, HOUR, DAY] = [1_000, 3_600_000, 86_400_000];
  const T = Date.parse("2026-01-01T00:00:00.000Z");
  const hex = (n: number) => n.toString(16).padStart(8, "0");
  const few = (ms: number) => ({ user: (ms / SECOND) * RATE, organization: (ms / SECOND) * RATE, session: (ms / SECOND) * RATE_MANY, verification: (ms / SECOND) * RATE_MANY });
  const some = (f: Record<string, unknown>) => ({ user: f.user, organization: f.organization, session: f.session, verification: f.verification });
  /** On the line: whole gaps for each step. */
  const line = (steps: number) => ({ user: steps * GAP, organization: steps * GAP, session: steps * GAP_MANY, verification: steps * GAP_MANY });

  it("1,000 idle starts in a day skip a day's gap, as one start a day later would", () => {
    const o = object();
    o.boot(hex(0), T);
    for (let i = 1; i <= 1_000; i++) expect(o.boot(hex(i), T + (i * DAY) / 1_000)).toBe(true);
    expect(some(o.floors())).toEqual(few(DAY));
    expect(o.floors().user).toBeLessThan(2 ** 31 / 20);
  });

  it("at least a minute's, whatever the clocks say, and at most a whole gap", () => {
    const o = object();
    o.boot(hex(0), T);
    o.boot(hex(1), T);
    expect(some(o.floors())).toEqual(few(LEAST_MS));
    o.boot(hex(2), T + 365 * DAY);
    expect(some(o.floors())).toEqual({ ...few(LEAST_MS), ...{ user: few(LEAST_MS).user + GAP, organization: few(LEAST_MS).user + GAP, session: few(LEAST_MS).session + GAP_MANY, verification: few(LEAST_MS).session + GAP_MANY } });
  });

  it("a start that finds the same field keeps the time of the first: the next gap is for all of it, and nothing is written", () => {
    const o = object();
    o.boot(hex(5), T);
    const was = o.kept();
    expect(o.boot(hex(5), T + HOUR)).toBe(false);
    expect(o.kept()).toEqual(was);
    const before = o.floors();
    o.boot(hex(6), T + 2 * HOUR);
    expect(o.floors().user! - before.user!).toBe(few(2 * HOUR).user);
  });

  it.each<[string, (o: ReturnType<typeof object>) => void]>([
    ["two steps or more", (o) => o.boot(hex(10), T + 9 * HOUR)],
    ["a clock that went back", (o) => (o.boot(hex(9), T - 1), o.boot(hex(10), T - 2))],
    ["a field that went down", (o) => (o.boot(hex(7), T + 9 * HOUR), o.boot(hex(8), T - 1))],
    ["a bookmark that cannot be read, once, and the next step after it", (o) => (o.boot(null, T + 9 * HOUR), o.boot(null, T + 9 * HOUR), o.boot(hex(9), T + 9 * HOUR))],
    ["a rollback, whose starts take whole gaps, and the first step after the upgrade", (o) => (o.boot(hex(9), T + 9 * HOUR, bootIdFloorsBefore1145), expect(some(o.floors())).toEqual(line(9)), o.boot(hex(10), T + 9 * HOUR))],
    ["a rollback with no step, and the first step after the upgrade", (o) => (o.boot(hex(8), T + 9 * HOUR, bootIdFloorsBefore1145), o.boot(hex(10), T + 9 * HOUR))],
  ])("%s: a whole gap for each step, and what the short ones before left out", (_, then) => {
    const o = object();
    o.boot(hex(0), T - 8 * HOUR);
    for (let i = 1; i <= 8; i++) o.boot(hex(i), T - (8 - i) * HOUR);
    expect(some(o.floors())).toEqual(few(8 * HOUR));
    then(o);
    expect(some(o.floors())).toEqual(line(10));
    // From there by the time again.
    const { field, time } = o.kept() as { field: string; time: number };
    o.boot(hex(Number.parseInt(field, 16) + 1), time + HOUR);
    expect(o.floors().user! - 10 * GAP).toBe(few(HOUR).user);
  });

  it("an upgrade that finds the same field skips nothing: a restore to just before it would not know", () => {
    const o = object();
    o.boot(hex(3), T, bootIdFloorsBefore1145);
    expect(o.boot(hex(3), T + HOUR)).toBe(false);
    expect(some(o.floors())).toEqual(line(3));
    expect(o.kept()).toEqual({ field: hex(3), steps: 3, time: T + HOUR });
    o.boot(hex(4), T + 2 * HOUR);
    expect(o.floors().user).toBe(3 * GAP + few(HOUR).user);
  });

  it("two restores to one time, a restore after idle starts, and one that is undone: above every id given before", () => {
    const o = object();
    let given = 0;
    const make = (x: ReturnType<typeof object>, n: number) => {
      const top = Math.max(idFloor(x.sql, "user")!, Number(x.sql.exec(`SELECT MAX("id") AS id FROM "user"`).toArray()[0]!.id ?? 0));
      expect(top + 1).toBeGreaterThan(given);
      x.user((given = top + n));
    };
    o.boot(hex(1), T);
    make(o, 10);
    const early = o.saved();
    for (let i = 2; i <= 20; i++) (o.boot(hex(i), T + i * HOUR), make(o, 100));
    const late = o.saved();
    make(o, 50_000);
    // Right after: nothing but the rows of this start is erased.
    for (const [i, x] of [late(), early(), early(), late(), early()].entries()) (x.boot(hex(21 + i), T + 20 * HOUR + (i + 1) * 60 * SECOND), make(x, 50_000));
  });

  it("a plugin that is not there for some steps: its models get what the others had, also from a version before", () => {
    const without = { ...options, plugins: [] } as BetterAuthOptions;
    for (const back of [bootIdFloors, bootIdFloorsBefore1145]) {
      const o = object();
      o.boot(hex(0), T);
      o.boot(hex(1), T + HOUR);
      let away = o.saved()(without);
      for (let i = 2; i <= 5; i++) away.boot(hex(i), T + i * HOUR);
      away = away.saved()(options);
      expect(away.floors().organization).toBe(few(HOUR).organization);
      away.boot(hex(5), T + 6 * HOUR, back);
      expect(some(away.floors())).toEqual(few(5 * HOUR));
      // One that was never there.
      const never = object(without);
      for (let i = 0; i <= 5; i++) never.boot(hex(i), T + i * HOUR);
      const added = never.saved()(options);
      added.boot(hex(5), T + 6 * HOUR, back);
      expect(some(added.floors())).toEqual(few(5 * HOUR));
    }
  });

  it("the trigger for a version before is made again when it is gone", () => {
    const o = object();
    o.boot(hex(0), T);
    const triggers = () => o.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).toArray().map((t) => String(t.name));
    const all = triggers();
    for (const t of all) o.sql.exec(`DROP TRIGGER "${t}"`);
    o.boot(hex(0), T);
    expect([triggers(), all.includes(`${ID_FLOOR_TABLE}:before-1145`)]).toEqual([all, true]);
  });

  it.each([false, true])("and when it alone is gone, or has another text (%s)", (other) => {
    const o = object();
    o.boot(hex(0), T);
    const name = `${ID_FLOOR_TABLE}:before-1145`;
    const text = () => o.sql.exec(`SELECT sql FROM sqlite_master WHERE name = ?`, name).toArray()[0]?.sql;
    const was = text();
    o.sql.exec(`DROP TRIGGER "${name}"`);
    if (other) o.sql.exec(`CREATE TRIGGER "${name}" AFTER UPDATE ON "${ID_FLOOR_TABLE}" BEGIN SELECT 1; END`);
    o.boot(hex(0), T);
    expect([text(), typeof was]).toEqual([was, "string"]);
  });
});

it("a model whose table gets another name keeps its floor and the ids of its rows", () => {
  const renamed = { ...options, verification: { modelName: "checks" } } as BetterAuthOptions;
  const add = (o: ReturnType<typeof object>, table: string, id: number) => o.sql.exec(`INSERT INTO "${table}" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (?, 'x', 'x', ?, ?, ?)`, id, AT, AT, AT);
  const o = object();
  o.boot();
  [1, 2, 3].forEach((id) => add(o, "verification", id));
  // With no row deleted under the old name, and with the newest deleted.
  for (const [last, before] of [[3, () => undefined], [3, () => o.sql.exec(`DELETE FROM "verification" WHERE "id" = 3`)]] as const) {
    before();
    const p = o.saved()(renamed);
    p.boot();
    expect(p.floors().verification).toBe(last);
    // The new table's rows from then on.
    add(p, "checks", 8);
    p.sql.exec(`DELETE FROM "checks"`);
    expect(p.floors().verification).toBe(8);
    // Another name again: the rows of the last one count.
    add(p, "checks", 9);
    const again = p.saved()({ ...options, verification: { modelName: "proofs" } } as BetterAuthOptions);
    again.boot();
    expect(again.floors().verification).toBe(9);
  }
});

it("text ids: nothing to make", () => {
  expect(idFloorDDL({ emailAndPassword: { enabled: true } })).toEqual([]);
});
