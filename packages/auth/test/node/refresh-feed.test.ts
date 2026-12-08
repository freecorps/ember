/**
 * #217 slice b2, units of `refresh/feed.ts` over `node:sqlite` (docs/design/auth-refresh.md §3): the safe point with
 * open transactions, the mode-off drop in one transaction, `ignoreColumns` in the generated triggers (and the columns
 * it refuses), a changed id, the prune's floor and its bound per call, a rolled-back write.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import {
  dropFeed,
  FEED_TABLE,
  feedDDL,
  feedHead,
  FOLDED_TABLE,
  installFeed,
  PAGE_SIZE,
  PRUNE_FOLDED_PER_CALL,
  PRUNE_PAGES_PER_CALL,
  pruneFeed,
  boundedLiveSessions,
  ReconfirmRate,
  recordClaimsVersion,
  SafePoint,
  SPILL_TABLE,
  WINDOW_PAGES,
  type FeedSettings,
} from "../../src/refresh/feed.ts";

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

  it("ignoreColumns leave the triggers' column lists; what a grant or Ember's own claims read, and unknown names, are refused", () => {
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
    // `definePayload`'s claims (§11 row 1): email, name, emailVerified (and the session's activeOrganizationId).
    for (const bad of [{ user: ["email"] }, { user: ["name"] }, { user: ["emailVerified"] }]) {
      expect(() => feedDDL(options, bad)).toThrow(/cannot be ignored/);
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
    tx(() => expect(pruneFeed(sql, { head: 1, retentionMs: 1, now: Date.now() + 10_000 }).floor).toBe(0));
    expect(sql.exec(`SELECT k FROM "${FEED_TABLE}"`).toArray()).toEqual([{ k: "u:u1" }]);
    sql.exec(`INSERT INTO "${FEED_TABLE}" (k, at) VALUES ('x', 0)`);
    sql.exec(`DELETE FROM "${FEED_TABLE}"`);
    expect(feedHead(sql)).toBe(2);
    expect(PAGE_SIZE).toBe(4096);
  });

  it("an UPDATE that changes the id writes the old id too", () => {
    const { sql, options, tx } = db();
    tx(() => installFeed(sql, feedDDL(options, {}), true));
    sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u1', 'A', 'a@x', 0, 'x', 'x')`);
    sql.exec(`UPDATE "user" SET "id" = 'u2' WHERE "id" = 'u1'`);
    sql.exec(`UPDATE "user" SET "name" = 'B' WHERE "id" = 'u2'`);
    expect(sql.exec(`SELECT k FROM "${FEED_TABLE}" ORDER BY seq`).toArray().map((r) => r.k)).toEqual(["u:u2", "u:u1", "u:u2"]);
  });

  it(`the prune: step 1 drops at most ${PRUNE_FOLDED_PER_CALL} folded pages per call, step 3 waits for an empty spill, then ${PRUNE_PAGES_PER_CALL} exact pages`, () => {
    const { sql, options, tx } = db();
    tx(() => installFeed(sql, feedDDL(options, {}), true));
    const pages = 2 * PRUNE_FOLDED_PER_CALL + WINDOW_PAGES - 8;
    sql.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT 's:' || x, 0 FROM c`, pages * PAGE_SIZE + 3);
    const head = feedHead(sql);
    const now = Date.now();
    const folded = () => Number(sql.exec(`SELECT count(*) AS n FROM "${FOLDED_TABLE}"`).toArray()[0]!.n);
    // The fold trigger kept the newest 16 pages exact (page(head) among them) and folded the rest.
    const exactFrom = (pages - WINDOW_PAGES + 1) * PAGE_SIZE;
    expect(folded()).toBe(pages - WINDOW_PAGES + 1);
    let r = { floor: 0, spillChanged: false };
    tx(() => (r = pruneFeed(sql, { head, retentionMs: 1, now })));
    expect(r).toEqual({ floor: exactFrom, spillChanged: true });
    expect(folded()).toBe(pages - WINDOW_PAGES + 1 - PRUNE_FOLDED_PER_CALL);
    tx(() => (r = pruneFeed(sql, { head, retentionMs: 1, now })));
    // The spill drained in this call, so step 3 ran in it too, up to page(head).
    expect(folded()).toBe(0);
    expect(sql.exec(`SELECT count(*) AS n FROM "${SPILL_TABLE}"`).toArray()[0]!.n).toBe(0);
    expect(r.floor).toBe(pages * PAGE_SIZE);
    expect(sql.exec(`SELECT min(seq) AS s FROM "${FEED_TABLE}"`).toArray()[0]!.s).toBe(pages * PAGE_SIZE);
    // The scan is on the primary key's range, never on `at`.
    const plan = sql.exec(`EXPLAIN QUERY PLAN SELECT max(at) AS at FROM "${FEED_TABLE}" WHERE seq >= 0 AND seq < 4096`).toArray().map((r) => String(r.detail));
    expect(plan.join(" ")).toMatch(/SEARCH .*(INTEGER PRIMARY KEY|rowid)/);
  });

  it("claims-version bumps: a second close bump keeps every deadline; a third with the first rollout open names cv2", () => {
    const { sql, options } = db();
    const at = (claimsVersion: string, claimsRollout: number, now: number) => {
      const s: FeedSettings = { claimsVersion, claimsRollout, reconfirmAfterMs: 86_400_000, feedRetentionMs: 3600_000, ignoreColumns: {} };
      return recordClaimsVersion(sql, options, s, now).warnings.join("\n");
    };
    expect(at("0", 1000, 0)).toBe("");
    expect(at("1", 1000, 100)).toBe("");
    // v0 → v1 → v2 inside v1's rollout: v0 becomes cv2, valid until the earlier of its turns. No "at once".
    const second = at("2", 50, 200);
    expect(second).toMatch(/rollout of 1 is still open: grants on 0 keep their deadlines/);
    expect(second).not.toMatch(/at once/);
    // v3 while the rollout that replaced v0 (100 + 1000 ms) is still open: v0 is dropped, its grants renew at once.
    expect(at("3", 50, 300)).toMatch(/rollout that replaced 0 is still open: grants still on 0 whose turn has not come renew at the Auth DO at once/);
    // Late enough: nothing.
    expect(at("4", 50, 10_000)).toBe("");
  });

  it("D-b22's reconfirmation rate survives a restart: the open window is saved at most 10 s behind", () => {
    const { sql } = db();
    const a = new ReconfirmRate();
    // 3,000 renewals over 300 s of a 10-minute window (one every 100 ms).
    for (let i = 0; i < 3_000; i++) a.note(sql, 1_000_000 + i * 100);
    const now = 1_000_000 + 300_000;
    const before = a.rate(now, sql);
    expect(before).toBe(5);
    // A restart (a deploy, an eviction): a new instance reads the saved window, at most 10 s of renewals behind.
    const b = new ReconfirmRate();
    const after = b.rate(now, sql);
    expect(after).toBeGreaterThanOrEqual(before - (10_000 / 100) / 600);
    expect(after).toBeLessThanOrEqual(before);
    // Saved at most once per 10 s: 300 s of renewals inside one window (a fresh database: no saved window to roll),
    // one save at 0, 10, …, 290 s.
    const fresh = db().sql;
    const writes: string[] = [];
    const counting = { exec: (q: string, ...p: unknown[]) => (/^INSERT|^UPDATE|^REPLACE/i.test(q.trim()) && writes.push(q), fresh.exec(q, ...p)) };
    const c = new ReconfirmRate();
    for (let i = 0; i < 3_000; i++) c.note(counting, 2_000_000 + i * 100);
    expect(writes.length).toBe(30);
  });

  it("the status endpoint's live count and a bump's W are one bounded count (150 · reconfirmAfter)", () => {
    const { sql, options } = db();
    const live = new Date(Date.now() + 86_400_000).toISOString();
    sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u', 'U', 'u@x', 0, ?, ?)`, live, live);
    for (let i = 0; i < 5; i++) sql.exec(`INSERT INTO "session" ("id", "token", "userId", "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, 'u', ?, ?, ?)`, `s${i}`, `t${i}`, live, live, live);
    // reconfirmAfter 20 ms: a limit of 3 (150/s · 0.02 s), below the 5 live sessions.
    expect(boundedLiveSessions(sql, options, Date.now(), 20)).toEqual({ n: 3, limit: 3 });
    expect(boundedLiveSessions(sql, options, Date.now(), 86_400_000)).toEqual({ n: 5, limit: 12_960_000 });
    // A bump with "auto" at the limit: no W (the count reached 150 · reconfirmAfter).
    const s = (claimsVersion: string): FeedSettings => ({ claimsVersion, claimsRollout: "auto", reconfirmAfterMs: 20, feedRetentionMs: 3600_000, ignoreColumns: {} });
    recordClaimsVersion(sql, options, s("0"), Date.now());
    expect(recordClaimsVersion(sql, options, s("1"), Date.now()).record).toMatchObject({ cv: "1", cvW: null });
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
