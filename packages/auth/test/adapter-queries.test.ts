/**
 * What the DO SQLite adapter sends to SQLite (statements per operation), inside a real Durable Object: `in`/`not_in`
 * lists and one-to-one joins as one `json_each` parameter (#307: DO SQL binds at most 100), single-row ops by primary
 * key without the rowid subquery, `updateMany` and `deleteMany` counted with `changes()`, one adapter per transaction executor.
 */
import { env, runInDurableObject } from "cloudflare:test";
import type { BetterAuthOptions } from "better-auth";
import { describe, expect, it } from "vitest";
import { doSqliteAdapter, sqlStorageExecutor, type SqlExecutor } from "../src/adapter.ts";
import { migrate } from "../src/ddl.ts";

/** A fresh Durable Object (empty SQLite) per test. */
const fresh = () => env.SQLBOX.get(env.SQLBOX.idFromName(`adapter-queries-${crypto.randomUUID()}`));

/** Each statement, whether it asked for `changes`, and how many parameters it bound (DO SQL takes at most 100, #307). */
type Log = { sql: string; changes: boolean; params: number }[];

/** The production executor, counting what it runs. */
function counting(sql: SqlStorage, storage: DurableObjectStorage, log: Log): SqlExecutor {
  const base = sqlStorageExecutor(sql);
  const exec: SqlExecutor = {
    exec: (query, params, o) => {
      log.push({ sql: query, changes: o?.changes === true, params: params.length });
      return base.exec(query, params, o);
    },
    reportsChanges: true,
    transaction: (fn) => storage.transaction(() => fn(exec)),
  };
  return exec;
}

const options = (joins: boolean, serial = false) => ({ secret: "x".repeat(32), advanced: { database: { joins, ...(serial ? { generateId: "serial" } : {}) } } }) as unknown as BetterAuthOptions;

describe("DO SQLite adapter: statements", () => {
  it("one-to-one joins: one IN lookup for all rows, not one per row", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(true), { destructive: true, withReferences: false });
      const log: Log = [];
      const a = doSqliteAdapter(counting(sql, state.storage, log))(options(true));
      const now = new Date();
      for (let i = 0; i < 170; i++) {
        await a.create({ model: "user", data: { id: `u${i}`, email: `u${i}@x.test`, name: `U${i}`, emailVerified: false, createdAt: now, updatedAt: now }, forceAllowId: true });
        await a.create({ model: "session", data: { id: `s${i}`, userId: `u${i % 150}`, token: `t${i}`, expiresAt: now, createdAt: now, updatedAt: now }, forceAllowId: true });
      }
      log.length = 0;
      const rows = (await a.findMany({ model: "session", join: { user: true }, limit: 500 })) as Array<{ id: string; userId: string; user: { id: string; email: string } | null }>;
      expect(rows).toHaveLength(170);
      for (const r of rows) expect(r.user?.id).toBe(r.userId);
      // The base query, then 150 distinct user ids in one lookup, bound as one JSON parameter (#307).
      expect(log.map((l) => [l.sql, l.params])).toEqual([
        [expect.stringMatching(/^SELECT \* FROM "session"/), 2],
        [`SELECT * FROM "user" WHERE "id" IN (SELECT value FROM json_each(?)) ORDER BY rowid`, 1],
      ]);
      const one = (await a.findOne({ model: "session", where: [{ field: "id", value: "s7" }], join: { user: true } })) as { user: { email: string } };
      expect(one.user.email).toBe("u7@x.test");
    });
  });

  it("a where that mixes OR and AND binds each value to its own clause, whatever their order (#235)", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(false), { destructive: true, withReferences: false });
      const a = doSqliteAdapter(sqlStorageExecutor(sql))(options(false));
      const now = new Date();
      for (const i of [1, 2, 3]) await a.create({ model: "user", data: { id: `u${i}`, email: `u${i}@x.test`, name: i === 3 ? "B" : "A", emailVerified: false, createdAt: now, updatedAt: now }, forceAllowId: true });
      const or = (value: string) => ({ field: "id", value, connector: "OR" as const });
      const named = { field: "name", value: "A" };
      for (const where of [[or("u2"), or("u3"), named], [or("u2"), named, or("u3")], [named, or("u2"), or("u3")]]) {
        expect(((await a.findMany({ model: "user", where })) as { id: string }[]).map((u) => u.id)).toEqual(["u2"]);
      }
      // Bound in the clauses' order, this read "name = 'u2' AND …" and matched nothing; so could another row match.
      expect(await a.deleteMany({ model: "user", where: [{ field: "email", value: "A", connector: "OR" }, { field: "id", value: "x", connector: "OR" }, { field: "name", value: "u1" }] })).toBe(0);
    });
  });

  it("in / not_in with 150 values bind the list as one parameter, for text, insensitive text, boolean, date and integer values (#307)", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(false), { destructive: true, withReferences: false });
      const log: Log = [];
      const a = doSqliteAdapter(counting(sql, state.storage, log))(options(false));
      const base = Date.UTC(2026, 0, 1);
      const at = (i: number) => new Date(base + i * 1000);
      // 160 users: 150 named in each list, 10 outside it; every other one verified.
      for (let i = 0; i < 160; i++) await a.create({ model: "user", data: { id: `u${i}`, email: `u${i}@x.test`, name: `U${i}`, emailVerified: i % 2 === 0, createdAt: at(i), updatedAt: at(i) }, forceAllowId: true });
      const range = Array.from({ length: 150 }, (_, i) => i);
      const lists = {
        text: { field: "id", value: range.map((i) => `u${i}`) },
        insensitive: { field: "email", value: range.map((i) => `U${i}@X.TEST`), mode: "insensitive" as const },
        dateText: { field: "createdAt", value: range.map((i) => at(i).toISOString()) },
        // Better Auth's `Where` type has no Date[] or boolean[]; its factory hands them to the adapter as they are.
        date: { field: "createdAt", value: range.map(at) as unknown as string[] },
      };
      const count = (where: Parameters<typeof a.count>[0]["where"]) => a.count({ model: "user", where });
      log.length = 0;
      for (const [kind, c] of Object.entries(lists)) {
        expect(await count([{ ...c, operator: "in" }]), kind).toBe(150);
        expect(await count([{ ...c, operator: "not_in" }]), kind).toBe(10);
      }
      // 150 booleans (repeats are fine: the list's length is what bound one parameter per value).
      expect(await count([{ field: "emailVerified", value: range.map(() => true) as unknown as number[], operator: "in" }])).toBe(80);
      expect(await count([{ field: "emailVerified", value: range.map(() => true) as unknown as number[], operator: "not_in" }])).toBe(80);
      // The rows themselves, with an in list next to another condition.
      const rows = (await a.findMany({ model: "user", where: [{ field: "id", value: range.map((i) => `u${i}`), operator: "in" }, { field: "emailVerified", value: false }], limit: 500 })) as Array<{ id: string }>;
      expect(rows.map((r) => r.id).sort()).toEqual(range.filter((i) => i % 2).map((i) => `u${i}`).sort());
      expect(log).toHaveLength(11);
      for (const l of log.slice(0, 10)) {
        expect(l.sql).toMatch(/ (NOT )?IN \(SELECT value FROM json_each\(\?\)\)$/);
        expect(l.params).toBe(1);
      }
      expect(log[10]!.params).toBe(4);
      // A value JSON would change (a lone surrogate) is bound on its own; the rest of the list stays one parameter, so
      // 150 values with one such value bind 2 (#447's review), and a list of only such values binds value by value.
      log.length = 0;
      const odd = [...range.map((i) => `u${i}`), "\uD800"];
      expect(await count([{ field: "id", value: odd, operator: "in" }])).toBe(150);
      expect(await count([{ field: "id", value: odd, operator: "not_in" }])).toBe(10);
      for (const l of log.slice(-2)) {
        expect(l.sql).toMatch(/ (NOT )?IN \(SELECT value FROM json_each\(\?\) UNION ALL SELECT \?\)$/);
        expect(l.params).toBe(2);
      }
      expect(await count([{ field: "id", value: ["\uD800", "\uDC00"], operator: "in" }])).toBe(0);
      expect(log.at(-1)!.sql).toMatch(/ IN \(\?, \?\)$/);
    });
  });

  it("in / not_in with 150 integer ids (serial ids) bind the list as one parameter, and the one-to-one join too (#307)", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(true, true), { destructive: true, withReferences: false });
      const log: Log = [];
      const a = doSqliteAdapter(counting(sql, state.storage, log))(options(true, true));
      const now = new Date();
      const ids: number[] = [];
      for (let i = 0; i < 160; i++) {
        const u = (await a.create({ model: "user", data: { email: `n${i}@x.test`, name: `N${i}`, emailVerified: false, createdAt: now, updatedAt: now } })) as { id: string | number };
        ids.push(Number(u.id));
        await a.create({ model: "session", data: { userId: u.id, token: `nt${i}`, expiresAt: now, createdAt: now, updatedAt: now } });
      }
      expect(sql.exec(`SELECT typeof("id") AS t FROM "user" LIMIT 1`).one().t).toBe("integer");
      const listed = ids.slice(0, 150);
      log.length = 0;
      expect(await a.count({ model: "user", where: [{ field: "id", value: listed, operator: "in" }] })).toBe(150);
      expect(await a.count({ model: "user", where: [{ field: "id", value: listed, operator: "not_in" }] })).toBe(10);
      // As strings (the factory's numeric-id form of a string id): INTEGER affinity, the same rows.
      expect(await a.count({ model: "user", where: [{ field: "id", value: listed.map(String), operator: "in" }] })).toBe(150);
      expect(await a.count({ model: "session", where: [{ field: "userId", value: listed, operator: "in" }] })).toBe(150);
      const joined = (await a.findMany({ model: "session", join: { user: true }, limit: 500 })) as Array<{ userId: string | number; user: { id: string | number } | null }>;
      expect(joined).toHaveLength(160);
      for (const r of joined) expect(String(r.user?.id)).toBe(String(r.userId));
      const lists = log.filter((l) => l.sql.includes(" IN "));
      expect(lists).toHaveLength(5);
      for (const l of lists) {
        expect(l.sql).toContain("IN (SELECT value FROM json_each(?))");
        expect(l.params).toBe(1);
      }
    });
  });

  it("update / delete / consume by id use the primary key directly; other filters the first matching row", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(false), { destructive: true, withReferences: false });
      const log: Log = [];
      const a = doSqliteAdapter(counting(sql, state.storage, log))(options(false));
      const now = new Date();
      for (const id of ["v1", "v2", "v3"]) await a.create({ model: "verification", data: { id, identifier: "same", value: id, expiresAt: now, createdAt: now, updatedAt: now }, forceAllowId: true });
      log.length = 0;
      expect(((await a.update({ model: "verification", where: [{ field: "id", value: "v2" }], update: { value: "two" } })) as { value: string }).value).toBe("two");
      expect(log.at(-1)!.sql).toMatch(/^UPDATE "verification" SET "value" = \?, "updatedAt" = \? WHERE "id" = \? RETURNING \*$/);
      // Not the primary key: still one row only.
      await a.update({ model: "verification", where: [{ field: "identifier", value: "same" }], update: { value: "first" } });
      expect(log.at(-1)!.sql).toContain("rowid = (SELECT rowid");
      expect(sql.exec(`SELECT COUNT(*) AS n FROM "verification" WHERE "value" = 'first'`).one().n).toBe(1);
      await a.delete({ model: "verification", where: [{ field: "id", value: "v3" }] });
      expect(log.at(-1)!.sql).toBe(`DELETE FROM "verification" WHERE "id" = ?`);
      expect(sql.exec(`SELECT id FROM "verification" ORDER BY id`).toArray().map((r) => r.id)).toEqual(["v1", "v2"]);
    });
  });

  it("deleteMany counts with changes() (no RETURNING), without cascaded rows; RETURNING for executors that cannot", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(false), { destructive: true, withReferences: true });
      const log: Log = [];
      const a = doSqliteAdapter(counting(sql, state.storage, log))(options(false));
      const now = new Date();
      for (const id of ["d1", "d2"]) {
        await a.create({ model: "user", data: { id, email: `${id}@x.test`, name: id, emailVerified: false, createdAt: now, updatedAt: now }, forceAllowId: true });
        await a.create({ model: "session", data: { id: `${id}-s`, userId: id, token: `${id}-t`, expiresAt: now, createdAt: now, updatedAt: now }, forceAllowId: true });
      }
      sql.exec("PRAGMA foreign_keys = ON");
      log.length = 0;
      expect(await a.deleteMany({ model: "user", where: [{ field: "email", value: "d1@x.test", operator: "eq" }] })).toBe(1);
      expect(log).toEqual([{ sql: `DELETE FROM "user" WHERE "email" = ?`, changes: true, params: 1 }]);
      expect(sql.exec(`SELECT COUNT(*) AS n FROM "session"`).one().n).toBe(1);
      // An executor without `reportsChanges` (e.g. over RPC).
      const plain: SqlExecutor = { exec: (q, p) => sqlStorageExecutor(sql).exec(q, p) };
      expect(await doSqliteAdapter(plain)(options(false)).deleteMany({ model: "user", where: [] })).toBe(1);
      // One that claims `reportsChanges` but answers none: one DELETE, and an error rather than a second DELETE's 0.
      const ran: string[] = [];
      const broken: SqlExecutor = {
        exec: (q, p) => (ran.push(q), sqlStorageExecutor(sql).exec(q, p)),
        reportsChanges: true,
      };
      await a.create({ model: "user", data: { id: "d3", email: "d3@x.test", name: "d3", emailVerified: false, createdAt: now, updatedAt: now }, forceAllowId: true });
      await expect(doSqliteAdapter(broken)(options(false)).deleteMany({ model: "user", where: [] })).rejects.toThrow(/reportsChanges answered no `changes`/);
      expect(ran.filter((q) => q.startsWith("DELETE"))).toEqual([`DELETE FROM "user"`]);
    });
  });

  it("updateMany counts the rows it updated, not the index's or a trigger's writes (#770); RETURNING for executors that cannot", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(false), { destructive: true, withReferences: false });
      const log: Log = [];
      const own = doSqliteAdapter(counting(sql, state.storage, log));
      const now = new Date();
      for (const id of ["s1", "s2", "s3"]) await own(options(false)).create({ model: "session", data: { id, userId: id === "s3" ? "b" : "a", token: id, expiresAt: now, createdAt: now, updatedAt: now }, forceAllowId: true });
      const move = (by: ReturnType<typeof doSqliteAdapter>, from: string, to: string) => by(options(false)).updateMany({ model: "session", where: [{ field: "userId", value: from }], update: { userId: to } });
      log.length = 0;
      // `userId` has an index. SQLite's own count has its writes.
      expect(sql.exec(`UPDATE "session" SET "userId" = 'c' WHERE "userId" = 'b'`).rowsWritten).toBeGreaterThan(1);
      expect(await move(own, "c", "b")).toBe(1);
      expect(log).toEqual([{ sql: `UPDATE "session" SET "updatedAt" = ?, "userId" = ? WHERE "userId" = ?`, changes: true, params: 3 }]);
      expect(await move(own, "a", "c")).toBe(2);
      expect(await move(own, "nobody", "c")).toBe(0);
      sql.exec(`CREATE TABLE "seen" ("id" TEXT)`);
      sql.exec(`CREATE TRIGGER "sees" AFTER UPDATE ON "session" BEGIN INSERT INTO "seen" VALUES (NEW."id"), (OLD."id"); END`);
      expect(await move(own, "c", "a")).toBe(2);
      expect(sql.exec(`SELECT COUNT(*) AS n FROM "seen"`).one().n).toBe(4);
      // An executor without `reportsChanges` (e.g. over RPC).
      const plain = doSqliteAdapter({ exec: (q, p) => sqlStorageExecutor(sql).exec(q, p) });
      expect([await move(plain, "a", "c"), await move(plain, "nobody", "c")]).toEqual([2, 0]);
    });
  });

  it("a transaction reuses one adapter for the same executor", async () => {
    await runInDurableObject(fresh(), async (_i, state) => {
      const sql = state.storage.sql;
      migrate(sql, options(false), { destructive: true, withReferences: false });
      const exec = counting(sql, state.storage, []);
      const a = doSqliteAdapter(exec)(options(false));
      const seen = new Set<unknown>();
      for (let i = 0; i < 3; i++) await a.transaction!(async (tx) => void seen.add(tx));
      expect(seen.size).toBe(1);
    });
  });
});
