/**
 * #217 slice b2, units of `refresh/feed.ts` over `node:sqlite` (docs/design/auth-refresh.md §3): the safe point with
 * open transactions, the mode-off drop in one transaction, `ignoreColumns` in the generated triggers, the prune's
 * floor, a rolled-back write.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { dropFeed, FEED_TABLE, feedDDL, feedHead, installFeed, PAGE_SIZE, pruneFeed, SafePoint } from "../../src/refresh/feed.ts";

function db() {
  const d = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec(q, ...params) {
      const st = d.prepare(q);
      const rows = st.columns().length ? (st.all(...(params as never[])) as Record<string, unknown>[]) : (st.run(...(params as never[])), []);
      return { toArray: () => rows };
    },
  };
  const options = resolveAuthOptions(defineAuth({ emailAndPassword: { enabled: true }, user: { additionalFields: { lastSeenAt: { type: "date", required: false } } } }), {
    project: "acme",
    secret: "s".repeat(40),
    baseURL: "https://app.example",
    local: true,
  });
  migrate(sql, options);
  sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  const tx = (fn: () => void) => {
    d.exec("SAVEPOINT t");
    try {
      fn();
      d.exec("RELEASE t");
    } catch (e) {
      d.exec("ROLLBACK TO t");
      d.exec("RELEASE t");
      throw e;
    }
  };
  return { d, sql, options, tx };
}

describe("refresh/feed.ts", () => {
  it("the safe point: (head, now) with none open, else the oldest open transaction's (h_open, t_open)", () => {
    const s = new SafePoint();
    expect(s.read(7, 100)).toEqual({ head: 7, at: 100 });
    const a = s.open(3, 40);
    const b = s.open(5, 60);
    expect(s.read(9, 100)).toEqual({ head: 3, at: 40 });
    s.close(a);
    expect(s.read(9, 100)).toEqual({ head: 5, at: 60 });
    s.close(b);
    s.close(b);
    expect(s.read(9, 100)).toEqual({ head: 9, at: 100 });
  });

  it("ignoreColumns leave the triggers' column lists; id, token, userId and expiresAt and unknown names are refused", () => {
    const { options } = db();
    const base = feedDDL(options, {});
    const ignored = feedDDL(options, { user: ["lastSeenAt"], session: ["userAgent", "ipAddress"] });
    expect(base.triggers.get("_ember_feed_user_upd")).toContain(`"lastSeenAt"`);
    expect(ignored.triggers.get("_ember_feed_user_upd")).not.toContain(`"lastSeenAt"`);
    expect(ignored.triggers.get("_ember_feed_session_upd")).not.toMatch(/userAgent|ipAddress/);
    // Never the slide's columns; always the shortened expiry.
    expect(base.triggers.get("_ember_feed_session_upd")).not.toContain(`OLD."updatedAt"`);
    expect(base.triggers.get("_ember_feed_session_upd")).toContain(`julianday(NEW."expiresAt") < julianday(OLD."expiresAt")`);
    for (const bad of [{ session: ["token"] }, { session: ["userId"] }, { session: ["expiresAt"] }, { user: ["id"] }, { user: ["nope"] }]) {
      expect(() => feedDDL(options, bad)).toThrow(/ignoreColumns/);
    }
  });

  it("a rolled-back write leaves no row; the head never moves back after a prune", () => {
    const { sql, options, tx } = db();
    tx(() => installFeed(sql, feedDDL(options, {}), true));
    sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u1', 'A', 'a@x', 0, 'x', 'x')`);
    expect(() =>
      tx(() => {
        sql.exec(`UPDATE "user" SET "name" = 'B' WHERE "id" = 'u1'`);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(sql.exec(`SELECT * FROM "${FEED_TABLE}"`).toArray()).toEqual([]);
    sql.exec(`UPDATE "user" SET "name" = 'C' WHERE "id" = 'u1'`);
    expect(feedHead(sql)).toBe(1);
    // A prune past retention of everything: page(head) stays, so the head and its row stay.
    tx(() => expect(pruneFeed(sql, { head: 1, retentionMs: 1, now: Date.now() + 10_000 })).toBe(0));
    expect(sql.exec(`SELECT k FROM "${FEED_TABLE}"`).toArray()).toEqual([{ k: "u:u1" }]);
    sql.exec(`INSERT INTO "${FEED_TABLE}" (k, at) VALUES ('x', 0)`);
    sql.exec(`DELETE FROM "${FEED_TABLE}"`);
    expect(feedHead(sql)).toBe(2);
    expect(PAGE_SIZE).toBe(4096);
  });

  it("mode off: one read when nothing is there; otherwise every drop inside the one transaction", () => {
    const { sql, options, tx } = db();
    const calls: number[] = [];
    let inside = false;
    const recording: SqlLike = {
      exec(q, ...p) {
        if (/^(DROP|DELETE)/.test(q)) calls.push(inside ? 1 : 0);
        return sql.exec(q, ...p);
      },
    };
    const wrapped = (fn: () => void) => {
      inside = true;
      try {
        tx(fn);
      } finally {
        inside = false;
      }
    };
    expect(dropFeed(recording, wrapped)).toBe(false);
    expect(calls).toEqual([]);
    tx(() => installFeed(sql, feedDDL(options, {}), true));
    expect(dropFeed(recording, wrapped)).toBe(true);
    expect(calls.length).toBeGreaterThan(5);
    expect(calls.every((c) => c === 1)).toBe(true);
    expect(sql.exec(`SELECT name FROM sqlite_master WHERE name LIKE '_ember_feed%' OR name = ?`, FEED_TABLE).toArray()).toEqual([]);
  });
});
