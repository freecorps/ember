/**
 * #217 c5c (docs/design/auth-sharding.md §5.2, §10.1, D-90): profile sync to app shards at N > 1, the cases the order
 * walk (`orders.test.ts`) does not reach with its one source and its virtual minutes, on the code itself over
 * `node:sqlite` (H's triggers, the consistent read, the sending side and the app shard's inbox):
 *
 * - the row an app shard gets is N = 1's row, field for field (real Better Auth, its plugins' fields included);
 * - a row committed on its home more than 7 days ago is reconciled through the home (`userForSync`): its current row,
 *   or its delete; a delete with no meta left is an ordinary tombstone kept 30 days (§8.5, no permanent sentinel), so a
 *   late row cannot re-create a deleted user after the app shard's own tombstone expired, and an id the operator
 *   re-imports after 30 days syncs as usual;
 * - rows of one user from two sources (as across a home move): an older `uver` never overwrites a newer one, nor
 *   re-creates a deleted user while its tombstone lasts;
 * - a subscriber that keeps throwing: reported after 10 failures (`stuckProfileSync`), never parked, skipped only when
 *   reported, never holding another user;
 * - the sending side never parks a target and never holds one target behind another;
 * - the restore audit (§10.1, D-90): the users whose latest row to the restored shard is above its mark, a user first
 *   sent after the restore point included, a deleted user as its delete.
 *
 * - review A of #395: a row the app shard cannot order (N = 1's format) reconciled through its home, never blocking the
 *   rows behind it (B1); the audit owed from the marks recorded with the bookmark, merged with one still owed (B2, m1),
 *   in pages under a ceiling (M2); skips by event, a delete only with force (m2); the stuck list capped and counted
 *   (m3); a slow target timed out as a failure (m5).
 *
 * Seeded bugs (SQL rewritten, or the code before a fix run in its place), each caught by the invariant it breaks. Each
 * `it` runs in well under 1 s (10 s budget).
 */
import { getAuthTables } from "better-auth/db";
import { describe, expect, it, vi } from "vitest";
import { tableSpecs } from "../../src/ddl.ts";
import { hiddenFieldsOf, hiddenUserFieldsOf, withoutHidden } from "../../src/hidden.ts";
import { shardOf, tag } from "../../src/routing.ts";
import { createAppSync, type SyncRead } from "../../src/shards/app-sync.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { createRefs, refsDDL } from "../../src/shards/refs.ts";
import { auditAfterTurn, auditCalls, auditDue, INBOX_DDL, inboxApplied, inboxAuditOwed, inboxDueUsers, inboxFailed, inboxNextAt, inboxPick, inboxPrune, inboxReconciled, inboxRecord, inboxSkip, inboxStuck, inboxStuckCount, LATE_MS, RECONCILE_UVER, STUCK_AFTER, SYNC_TOMBSTONE_MS, type AuditAnswer, type InboxAudit, type InboxDelivery, type InboxRow, type SyncRowArgs } from "../../../runtime/src/auth-inbox.ts";
import { auditUsers, drainTargets, lastOutboxSeq, outboxDDL, plainUser, recordSync, SYNC_OUT_DDL } from "../../../runtime/src/auth-sync-out.ts";
import { APP_TABLES, DAY, FN, N, open, SPECS, TABLES, X, Y, type Seed } from "./walk.ts";
import { cluster, pluginsConfig } from "../node/directory-harness.ts";

const H = 1;
const U = tag(H) + "u".repeat(29);
const T0 = 1_700_000_000_000;

/** H (Auth shard 1 of 2, U's home) and one app shard, a clock the test moves, and the app shard's inbox turn. */
function pair(seed: Seed = {}) {
  const h = open(seed, [...TABLES, ...QUEUE_DDL, ...refsDDL(SPECS, H), outboxDDL("_ember_outbox"), SYNC_OUT_DDL]);
  const app = open(seed, [...INBOX_DDL, ...APP_TABLES]);
  const clock = { now: T0 };
  const shard = createAppSync({ sql: h.sql, specs: SPECS, hidden: () => new Set(), self: H, n: N });
  const refs = createRefs({ n: N, self: H, sql: h.sql, tx: h.tx, now: () => clock.now, stub: () => ({ refAdd: () => Promise.reject(new Error("no refAdd here")), repState: () => Promise.reject(new Error("no repState here")) }), specs: SPECS });
  /** The app's `internal.users.sync`: throws for U while `throws` lasts. */
  const subscriber = { throws: 0, runs: 0, events: [] as string[] };
  const write = (q: string, ...p: unknown[]) => h.tx(() => h.sql.exec(q, ...p));
  /** The hook (`onUserChange` at N > 1): the consistent read's row, in one transaction. */
  const hook = (event: SyncRowArgs["event"], old: Record<string, unknown> = {}) =>
    h.tx(() => recordSync(h.sql, shard, { id: U, event, old, key: `${event}:${clock.now}`, fn: FN, now: clock.now, plain: (u) => u as Record<string, unknown> & { id: string }, target: () => X }));
  /** H's outbox delivered to the app shard and acknowledged. */
  const deliver = () => {
    const rows = h.peek(`SELECT "seq", "fn", "args" FROM "_ember_outbox" ORDER BY "seq"`).map((r) => ({ pseq: Number(r.seq), fn: String(r.fn), args: JSON.parse(String(r.args)) as SyncRowArgs }));
    const mark = app.tx(() => inboxRecord(app.driver, H, rows));
    h.tx(() => h.sql.exec(`DELETE FROM "_ember_outbox" WHERE "seq" <= ?`, mark));
    return rows.length;
  };
  /** A delivery from another source (as across a home move): Auth shard `source`'s row `pseq`. */
  const inject = (source: number, pseq: number, args: SyncRowArgs) => app.tx(() => inboxRecord(app.driver, source, [{ pseq, fn: FN, args }]));
  const applyRow = (row: InboxRow) => {
    try {
      app.tx(() => {
        subscriber.runs++;
        if (subscriber.throws > 0 && row.args.user.id === U) {
          subscriber.throws--;
          throw new Error("the subscriber threw");
        }
        subscriber.events.push(row.args.event);
        if (row.args.event === "delete") app.sql.exec(`DELETE FROM "app_users" WHERE "id" = ?`, row.args.user.id);
        else app.sql.exec(`INSERT INTO "app_users" ("id", "row") VALUES (?, ?) ON CONFLICT ("id") DO UPDATE SET "row" = excluded."row"`, row.args.user.id, JSON.stringify(row.args.user));
        inboxApplied(app.driver, row, clock.now);
      });
    } catch (e) {
      app.tx(() => inboxFailed(app.driver, row, (e as Error).message, clock.now, (a) => 1_000 * a));
    }
  };
  /** One inbox turn (as `Shard.authInboxTurn`): a late row asks its home first. */
  const turn = (read: (id: string) => SyncRead = (id) => shard.read(id)) => {
    for (const id of inboxDueUsers(app.driver, clock.now, 100)) {
      let p = app.tx(() => inboxPick(app.driver, id, clock.now));
      if (p?.late) {
        const row = p.row;
        let answer: SyncRead;
        try {
          answer = read(id);
        } catch (e) {
          app.tx(() => inboxFailed(app.driver, row, (e as Error).message, clock.now, (a) => 1_000 * a));
          continue;
        }
        p = app.tx(() => (inboxReconciled(app.driver, row, answer, clock.now), inboxPick(app.driver, id, clock.now)));
      }
      if (p && !p.late) applyRow(p.row);
    }
  };
  const copy = () => {
    const r = app.peek(`SELECT "row" FROM "app_users" WHERE "id" = ?`, U)[0];
    return r ? (JSON.parse(String(r.row)) as Record<string, unknown>) : null;
  };
  const sync = () => app.peek(`SELECT "uver", "deleted", "at" FROM "_ember_auth_sync" WHERE "userId" = ?`, U)[0] ?? null;
  const uver = () => Number(h.peek(`SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, U)[0]?.uver ?? 0);
  const create = (name = "U") => write(`INSERT INTO "user" VALUES (?, ?, 'u@example.com', 'x', NULL, 1)`, U, name);
  return { h, app, clock, shard, refs, subscriber, write, hook, deliver, inject, turn, copy, sync, uver, create };
}

const row = (o: Partial<SyncRowArgs> & { uver: number; at: number }): SyncRowArgs => ({ event: "update", user: { id: U, name: `U${o.uver}`, email: "u@example.com", team: "x", image: null, createdAt: 1 }, key: `k${o.uver}`, ...o });

describe("the consistent read (app-sync.ts)", () => {
  it("answers the row and its uver from one statement; a deleted user while its meta lasts, then without uver; never a user homed elsewhere", () => {
    const p = pair();
    p.create();
    expect(p.shard.read(U)).toEqual({ user: { id: U, name: "U", email: "u@example.com", team: "x", image: null, createdAt: 1 }, uver: 1 });
    p.write(`UPDATE "user" SET "name" = 'U2' WHERE "id" = ?`, U);
    expect(p.shard.read(U)).toMatchObject({ user: { name: "U2" }, uver: 2 });
    p.write(`DELETE FROM "user" WHERE "id" = ?`, U);
    expect(p.shard.read(U)).toEqual({ deleted: true, uver: 3 });
    p.refs.prune(T0);
    p.refs.prune(T0 + 30 * DAY + 1);
    expect(p.shard.read(U)).toEqual({ deleted: true, uver: null });
    const other = tag(0) + "o".repeat(29);
    expect(shardOf(other, N)).toBe(0);
    expect(() => p.shard.read(other)).toThrow(/AuthMisrouted/);
    expect((() => { try { p.shard.read(other); } catch (e) { return (e as Error).name; } })()).toBe("AuthMisrouted");
  });

  it("is built for the hidden-field set it reads with, never one an earlier read saw (Mira on #395)", () => {
    const p = pair();
    p.create();
    let hidden: ReadonlySet<string> = new Set();
    const read = createAppSync({ sql: p.h.sql, specs: SPECS, hidden: () => hidden, self: H, n: N });
    expect(read.read(U)).toMatchObject({ user: { team: "x" } });
    hidden = new Set(["team"]);
    const r = read.read(U);
    expect("user" in r && "team" in r.user).toBe(false);
  });

  it("sends N = 1's row: every field of Better Auth's user (its plugins' included) as the hook's argument gives it, field for field", async () => {
    const hooks: Array<{ shard: number; event: string; user: Record<string, unknown> }> = [];
    const config = pluginsConfig();
    const c = await cluster(2, { router: { onUserChange: (shard, event, user) => hooks.push({ shard, event, user }) }, config });
    const signed = (await c.call(H, "signUpEmail", { body: { email: "p@example.com", password: "password-1234", name: "P" } })) as { user: { id: string } };
    const id = signed.user.id;
    expect(shardOf(id, 2)).toBe(H);
    const s = c.shards[H]!;
    const options = (s.auth as unknown as { options: Parameters<typeof tableSpecs>[0] }).options;
    const hidden = hiddenFieldsOf("user", getAuthTables(options).user?.fields ?? {}, hiddenUserFieldsOf(config));
    const read = createAppSync({ sql: s.store.sql, specs: tableSpecs(options), hidden: () => hidden, self: H, n: 2 });
    const at = hooks.filter((x) => x.user.id === id);
    expect(at.map((x) => [x.shard, x.event])).toEqual([[H, "create"]]);
    const r = read.read(id);
    if ("deleted" in r) throw new Error("the user is gone");
    // N = 1: `withoutHidden` (worker.ts) then `plainUser` (auth-outbox.ts) on the hook's argument; N > 1: `plainUser` on the read.
    const n1 = plainUser(withoutHidden(at[0]!.user, hidden));
    expect(plainUser(r.user)).toEqual(n1);
    // The kinds the row carries: dates as ms, a boolean, nulls (each present in Better Auth's user here).
    expect(typeof n1.createdAt).toBe("number");
    expect(n1.emailVerified).toBe(false);
    expect(Object.keys(n1).length).toBeGreaterThan(6);
  });
});

describe("a late row (§5.2: committed on its home more than 7 days ago)", () => {
  it("is replaced by its home's current row before it applies", () => {
    const p = pair();
    p.create();
    p.hook("create");
    p.deliver();
    p.turn();
    p.write(`UPDATE "user" SET "name" = 'U2' WHERE "id" = ?`, U);
    p.hook("update");
    p.deliver();
    p.write(`UPDATE "user" SET "name" = 'U3' WHERE "id" = ?`, U);
    // Its hook never ran here: the row in the inbox (uver 2) is 8 days old when the app shard applies it.
    p.clock.now = T0 + LATE_MS + DAY;
    p.turn();
    expect(p.copy()).toMatchObject({ name: "U3" });
    expect(p.sync()).toMatchObject({ uver: 3, deleted: 0 });
  });

  it("§8.5: a user deleted with no meta left becomes an ordinary tombstone, kept 30 days; a late row then cannot re-create it, and a re-import after 30 days syncs", () => {
    const p = pair();
    p.create();
    p.hook("create");
    p.deliver();
    p.turn();
    // The delete commits on H at T0 and reaches the app shard a day later: its tombstone is dated from H's commit.
    p.write(`DELETE FROM "user" WHERE "id" = ?`, U);
    p.hook("delete", { id: U, name: "U", email: "u@example.com", team: "x", image: null, createdAt: 1 });
    p.clock.now = T0 + DAY;
    p.deliver();
    p.turn();
    expect(p.copy()).toBeNull();
    expect(p.sync()).toEqual({ uver: 2, deleted: 1, at: T0 });
    // A later row of another user to the app shard: the chain's anchor (#396) is that one, so H can forget U.
    p.h.tx(() => p.h.sql.exec(`INSERT INTO "_ember_auth_user_sev" VALUES (?, ?, 'profile', NULL, ?, 99)`, tag(H) + "a".repeat(29), X, H));
    // 31 days on: H forgot U (its meta tombstone), and the app shard's tombstone, dated from the same commit, is gone too.
    p.refs.prune(T0);
    p.clock.now = T0 + 31 * DAY;
    p.refs.prune(p.clock.now);
    inboxPrune(p.app.driver, p.clock.now);
    expect(p.sync()).toBeNull();
    expect(p.shard.read(U)).toEqual({ deleted: true, uver: null });
    // A row of U from another source (a home before a move), committed 40 days ago, arrives now: late.
    p.inject(0, 7, row({ event: "create", uver: 1, at: T0 - 9 * DAY }));
    p.turn();
    expect(p.copy()).toBeNull();
    const t1 = p.clock.now;
    expect(p.sync()).toEqual({ uver: 1, deleted: 1, at: t1 });
    // An ordinary tombstone: kept 30 days from the reconcile, then dropped.
    inboxPrune(p.app.driver, t1 + SYNC_TOMBSTONE_MS - 1);
    expect(p.sync()).not.toBeNull();
    inboxPrune(p.app.driver, t1 + SYNC_TOMBSTONE_MS + 1);
    expect(p.sync()).toBeNull();
    // The operator re-imports U on H after those 30 days: its `uver` starts over, and the app shard takes it.
    p.clock.now = t1 + SYNC_TOMBSTONE_MS + DAY;
    p.create("Back");
    expect(p.uver()).toBe(1);
    p.hook("create");
    p.deliver();
    p.turn();
    expect(p.copy()).toMatchObject({ name: "Back" });
    expect(p.sync()).toMatchObject({ uver: 1, deleted: 0 });
  });

  it("seeded: a late row applied as it came (no reconcile) re-creates the deleted user", () => {
    // The pick answers every row as committed now: `late` is never true.
    const p = pair({ sql: (q) => q.replace(`SELECT * FROM "_ember_auth_inbox" WHERE "userId" = ? ORDER BY "uver" DESC, "pseq" DESC LIMIT 1`, `SELECT "source", "pseq", "fn", "attempts", json_set("args", '$.at', 9007199254740991) AS "args" FROM "_ember_auth_inbox" WHERE "userId" = ? ORDER BY "uver" DESC, "pseq" DESC LIMIT 1`) });
    p.create();
    p.write(`DELETE FROM "user" WHERE "id" = ?`, U);
    p.refs.prune(T0);
    p.clock.now = T0 + 31 * DAY;
    p.refs.prune(p.clock.now);
    p.inject(0, 7, row({ event: "create", uver: 1, at: T0 - 9 * DAY }));
    p.turn();
    expect(p.copy()).toMatchObject({ id: U });
  });
});

describe("rows of one user from two sources (as across a home move)", () => {
  const scenario = (p: ReturnType<typeof pair>, maintenance: () => void) => {
    p.inject(1, 1, row({ event: "create", uver: 3, at: T0 }));
    p.turn();
    p.inject(0, 1, row({ uver: 2, at: T0 }));
    p.turn();
    const afterOlder = p.copy();
    p.inject(1, 2, row({ event: "delete", uver: 4, at: T0 }));
    p.turn();
    maintenance();
    p.inject(0, 2, row({ event: "create", uver: 2, at: T0 }));
    p.turn();
    return { afterOlder, end: p.copy() };
  };

  it("an older uver never overwrites a newer one, nor re-creates a deleted user while its tombstone lasts", () => {
    const p = pair();
    const r = scenario(p, () => inboxPrune(p.app.driver, p.clock.now));
    expect(r.afterOlder).toMatchObject({ name: "U3" });
    expect(r.end).toBeNull();
    expect(p.sync()).toMatchObject({ uver: 4, deleted: 1 });
  });

  it("seeded: no version check (the older row applies over the newer one)", () => {
    const p = pair({ sql: (q) => q.replace(`AND "uver" <= (SELECT "uver" FROM "_ember_auth_sync" WHERE "userId" = ?)`, `AND ? IS NULL`).replace(` WHERE excluded."uver" > "uver"`, "") });
    expect(scenario(p, () => undefined).afterOlder).toMatchObject({ name: "U2" });
  });

  it("seeded: the tombstone not kept (maintenance drops it at once): the older create re-creates the deleted user", () => {
    const p = pair({ sql: (q) => q.replace(`DELETE FROM "_ember_auth_sync" WHERE "deleted" = 1 AND "at" < ?`, `DELETE FROM "_ember_auth_sync" WHERE "deleted" = 1 AND ? IS NOT NULL`) });
    expect(scenario(p, () => inboxPrune(p.app.driver, p.clock.now)).end).toMatchObject({ id: U });
  });
});

describe("a subscriber that keeps throwing (§5.2 stuckProfileSync)", () => {
  const V = tag(0) + "v".repeat(29);
  const run = (seed: Seed = {}) => {
    const p = pair(seed);
    p.create();
    p.hook("create");
    p.deliver();
    p.subscriber.throws = 10;
    const stuckAt: number[] = [];
    for (let i = 1; i <= 10; i++) {
      p.turn();
      // V's rows (another user, another source) arrive meanwhile and apply in the same turns.
      p.inject(0, i, { event: i === 1 ? "create" : "update", user: { id: V, name: `V${i}` }, key: `v${i}`, uver: i, at: p.clock.now });
      if (inboxStuck(p.app.driver).length) stuckAt.push(i);
      // Past U's backoff (1 s per attempt here).
      p.clock.now += 20_000;
    }
    return { p, stuckAt };
  };

  it("is reported after its 10th failure, never parked: it applies once the subscriber works; another user is never held", () => {
    const { p, stuckAt } = run();
    expect(stuckAt).toEqual([10]);
    expect(inboxStuck(p.app.driver)).toEqual([{ userId: U, uver: 1, attempts: 10, since: T0, error: "the subscriber threw" }]);
    expect(p.app.peek(`SELECT "uver" FROM "_ember_auth_sync" WHERE "userId" = ?`, V)).toEqual([{ uver: 9 }]);
    p.turn();
    expect(p.copy()).toMatchObject({ name: "U" });
    expect(inboxStuck(p.app.driver)).toEqual([]);
    expect(p.subscriber.runs).toBe(10 + 1 + 10);
  });

  it("a row delivered while its user backs off waits with the user's rows: deliveries never pace the subscriber (Gitar on #395)", () => {
    const p = pair();
    p.create();
    p.hook("create");
    p.deliver();
    p.subscriber.throws = 100;
    p.turn();
    expect(p.subscriber.runs).toBe(1);
    const due = inboxNextAt(p.app.driver)!;
    expect(due).toBeGreaterThan(p.clock.now);
    p.write(`UPDATE "user" SET "name" = 'U2' WHERE "id" = ?`, U);
    p.hook("update");
    p.deliver();
    expect(inboxNextAt(p.app.driver)).toBe(due);
    p.turn();
    expect(p.subscriber.runs).toBe(1);
    p.clock.now = due;
    p.turn();
    expect(p.subscriber.runs).toBe(2);
  });

  it("is skipped only once reported (`ember auth events skip --kind profile`); the skip is recorded, and the next row applies", () => {
    const p = pair();
    p.create();
    p.hook("create");
    p.deliver();
    p.subscriber.throws = 100;
    for (let i = 1; i <= 9; i++) {
      p.turn();
      p.clock.now = inboxNextAt(p.app.driver)!;
    }
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now))).toEqual({ notStuck: true });
    p.turn();
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now))).toEqual({ skipped: 1, event: "create" });
    expect(p.app.peek(`SELECT "userId", "kind", "event", "uver", "error" FROM "_ember_auth_skips"`)).toEqual([{ userId: U, kind: "profile", event: "create", uver: 1, error: "the subscriber threw" }]);
    expect(p.app.peek(`SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
    expect(p.copy()).toBeNull();
    p.subscriber.throws = 0;
    p.write(`UPDATE "user" SET "name" = 'U2' WHERE "id" = ?`, U);
    p.hook("update");
    p.deliver();
    p.turn();
    expect(p.copy()).toMatchObject({ name: "U2" });
    // The skipped create left U not held (review A m2): the app got the update as U's create.
    expect(p.subscriber.events.at(-1)).toBe("create");
  });

  /** U stuck on its newest row (`event`), reported. */
  const stuckOn = (event: "update" | "delete") => {
    const p = pair();
    p.create();
    p.hook("create");
    p.deliver();
    p.turn();
    expect(p.copy()).toMatchObject({ name: "U" });
    if (event === "delete") p.write(`DELETE FROM "user" WHERE "id" = ?`, U);
    else p.write(`UPDATE "user" SET "name" = 'U2' WHERE "id" = ?`, U);
    p.hook(event, { id: U, name: "U" });
    p.deliver();
    p.subscriber.throws = 100;
    for (let i = 1; i <= STUCK_AFTER; i++) {
      p.turn();
      p.clock.now = inboxNextAt(p.app.driver)!;
    }
    expect(inboxStuck(p.app.driver).map((r) => r.userId)).toEqual([U]);
    p.subscriber.throws = 0;
    return p;
  };

  it("a stuck delete is skipped only with force (review A m2): the user stays deleted in the sync state, so no older row, no late row's reconcile and no audit re-send brings the profile back; the app keeps its copy", () => {
    const p = stuckOn("delete");
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now))).toEqual({ needsForce: true, event: "delete", uver: 2 });
    expect(inboxStuck(p.app.driver).map((r) => r.userId)).toEqual([U]);
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now, true))).toEqual({ skipped: 2, event: "delete" });
    expect(p.app.peek(`SELECT "event", "uver" FROM "_ember_auth_skips"`)).toEqual([{ event: "delete", uver: 2 }]);
    expect(p.sync()).toMatchObject({ uver: 2, deleted: 1 });
    // What the CLI warns about: the app still holds U's data (its subscriber never ran the delete).
    expect(p.copy()).toMatchObject({ name: "U" });
    // An older row (another source, as across a move), a row reconciled through the home (which answers the delete) and
    // the audit's re-send (the delete again, uver 2) never bring the profile back to live, nor run the app's sync.
    const runs = p.subscriber.runs;
    p.inject(0, 1, row({ uver: 1, at: p.clock.now }));
    p.inject(0, 2, { event: "update", user: { id: U }, key: "n1" } as unknown as SyncRowArgs);
    p.h.tx(() => recordSync(p.h.sql, p.shard, { id: U, event: "update", key: "audit", fn: FN, now: p.clock.now, plain: (u) => u as Record<string, unknown> & { id: string }, target: () => Y, to: X }));
    p.deliver();
    p.turn();
    p.turn();
    expect(p.sync()).toMatchObject({ uver: 2, deleted: 1 });
    expect(p.subscriber.runs).toBe(runs);
    expect(p.app.peek(`SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
  });

  it("a stuck update skipped keeps the live copy at its uver; a row recorded to be reconciled is skipped alone (it has no uver)", () => {
    const p = stuckOn("update");
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now))).toEqual({ skipped: 2, event: "update" });
    expect(p.sync()).toMatchObject({ uver: 2, deleted: 0 });
    // A row recorded to be reconciled whose home stays unreachable: reported with no uver, skipped without a uver.
    p.inject(1, 99, { event: "update", user: { id: U }, key: "n1" } as unknown as SyncRowArgs);
    for (let i = 1; i <= STUCK_AFTER; i++) {
      p.turn(() => {
        throw new Error("home unreachable");
      });
      p.clock.now = inboxNextAt(p.app.driver)!;
    }
    expect(inboxStuck(p.app.driver)).toMatchObject([{ userId: U, uver: null, attempts: STUCK_AFTER }]);
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now))).toEqual({ skipped: 0, event: "reconcile" });
    expect(p.sync()).toMatchObject({ uver: 2, deleted: 0 });
    expect(p.app.peek(`SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
  });

  it("status lists the first 100 stuck users and counts them all (review A m3)", () => {
    const p = pair();
    const ids = Array.from({ length: 105 }, (_, i) => `${tag(0)}${String(i).padStart(29, "0")}`);
    p.app.tx(() => {
      for (const [i, id] of ids.entries()) {
        inboxRecord(p.app.driver, 0, [{ pseq: i + 1, fn: FN, args: { event: "create", user: { id }, key: `k${i}`, uver: 1, at: p.clock.now } }]);
        p.app.sql.exec(`UPDATE "_ember_auth_inbox" SET "attempts" = ? WHERE "userId" = ?`, STUCK_AFTER, id);
      }
    });
    expect(inboxStuck(p.app.driver).map((r) => r.userId)).toEqual(ids.slice(0, 100));
    expect(inboxStuckCount(p.app.driver)).toBe(105);
  });

  it("seeded: parked after 10 failures (never picked again): the user never applies", () => {
    const { p } = run({ sql: (q) => q.replace(`SELECT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? ORDER BY "next_at" LIMIT ?`, `SELECT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? AND "attempts" < 10 ORDER BY "next_at" LIMIT ?`) });
    p.turn();
    expect(p.copy()).toBeNull();
  });
});

describe("the sending side (drainTargets)", () => {
  const run = async (seed: Seed = {}) => {
    const p = pair(seed);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const recorded: Record<string, number[]> = { [X]: [], [Y]: [] };
    const down = { [X]: 12 } as Record<string, number>;
    let now = T0;
    const insert = (target: string, i: number) => p.h.tx(() => p.h.sql.exec(`INSERT INTO "_ember_outbox" (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, 'update', ?, ?, ?)`, `k${i}`, FN, target, JSON.stringify(row({ uver: i, at: now })), now, now));
    insert(X, 1);
    insert(Y, 2);
    const pass = () =>
      drainTargets({
        sql: p.h.sql,
        tx: (f) => p.h.tx(f),
        now: () => now,
        batch: 10,
        delay: (a) => 1_000 * a,
        warnAfter: 10,
        send: async (t, rows: InboxDelivery[]) => {
          if ((down[t] ?? 0) > 0) {
            down[t]!--;
            throw new Error(`${t} unreachable`);
          }
          recorded[t]!.push(...rows.map((r) => r.pseq));
          return Math.max(...rows.map((r) => r.pseq));
        },
      });
    let next = await pass();
    for (let i = 3; next !== null && i < 40; i++) {
      // Y keeps getting rows while X is down, and they keep flowing.
      if (i < 15) insert(Y, i);
      // The alarm the pass asked for (a head due in a year or more: never, as far as this test goes).
      if (next - now > 365 * DAY) break;
      now = Math.max(now, next);
      next = await pass();
    }
    const warned = warn.mock.calls.length;
    warn.mockRestore();
    return { p, recorded, warned, next };
  };

  it("never parks a target and never holds one target behind another: X, down 12 times, gets its row; Y's rows flow meanwhile; one warning", async () => {
    const r = await run();
    expect(r.recorded[X]).toEqual([1]);
    expect(r.recorded[Y]).toEqual([2, ...Array.from({ length: 12 }, (_, i) => i + 3)]);
    expect(r.warned).toBe(1);
    expect(r.next).toBeNull();
    expect(r.p.h.peek(`SELECT 1 FROM "_ember_outbox"`)).toEqual([]);
  });

  it("seeded: parked after 10 failures (a head due never again): X's row is never sent", async () => {
    const r = await run({ sql: (q) => q.replace(`UPDATE _ember_outbox SET attempts = ?, next_at = ?, last_error = ? WHERE seq = ?`, `UPDATE _ember_outbox SET attempts = ?1, next_at = CASE WHEN ?1 >= 10 THEN 9007199254740991 ELSE ?2 END, last_error = ?3 WHERE seq = ?4`) });
    expect(r.recorded[X]).toEqual([]);
  });
});

describe("the restore audit (§10.1, D-90)", () => {
  it("re-sends the users whose latest row to the restored app shard is above its mark: a user first seen after it included, a deleted user as its delete", () => {
    const p = pair();
    const W = tag(H) + "w".repeat(29);
    const Z = tag(H) + "z".repeat(29);
    const send = (id: string, event: SyncRowArgs["event"], old: Record<string, unknown> = {}) => p.h.tx(() => recordSync(p.h.sql, p.shard, { id, event, old, key: `${event}:${id}`, fn: FN, now: p.clock.now, plain: (u) => u as Record<string, unknown> & { id: string }, target: () => X }));
    p.create();
    send(U, "create");
    p.write(`INSERT INTO "user" VALUES (?, 'Z', 'z@example.com', 'x', NULL, 1)`, Z);
    send(Z, "create");
    // The bookmark: X acknowledged H's rows up to here (its restored mark).
    const mark = Number(p.h.peek(`SELECT MAX("seq") AS m FROM "_ember_outbox"`)[0]!.m);
    // After it: U unchanged, W first seen, Z deleted.
    p.write(`INSERT INTO "user" VALUES (?, 'W', 'w@example.com', 'x', NULL, 1)`, W);
    send(W, "create");
    p.write(`DELETE FROM "user" WHERE "id" = ?`, Z);
    send(Z, "delete", { id: Z, name: "Z" });
    // Rows to another target, and from another source, are not this audit's.
    p.h.tx(() => p.h.sql.exec(`INSERT INTO "_ember_auth_user_sev" VALUES ('${tag(H)}${"y".repeat(29)}', ?, 'profile', NULL, ?, 99)`, Y, H));
    p.h.tx(() => p.h.sql.exec(`INSERT INTO "_ember_auth_user_sev" VALUES ('${tag(0)}${"q".repeat(29)}', ?, 'profile', NULL, 0, 99)`, X));
    const ids = (mark: number) => auditUsers(p.h.sql, H, X, mark).map((u) => u.userId);
    expect(ids(mark).sort()).toEqual([W, Z].sort());
    const before = Number(p.h.peek(`SELECT MAX("seq") AS m FROM "_ember_outbox"`)[0]!.m);
    const sent = p.h.tx(() => ids(mark).filter((id) => recordSync(p.h.sql, p.shard, { id, event: "update", key: `audit:${id}`, fn: FN, now: p.clock.now, plain: (u) => u as Record<string, unknown> & { id: string }, target: () => Y, to: X })));
    expect(sent.length).toBe(2);
    const resent = p.h.peek(`SELECT "shard", "args" FROM "_ember_outbox" WHERE "seq" > ? ORDER BY "seq"`, before).map((r) => ({ shard: String(r.shard), ...(JSON.parse(String(r.args)) as SyncRowArgs) }));
    const byUser = (a: unknown[], b: unknown[]) => (String(a[1]) < String(b[1]) ? -1 : 1);
    expect(resent.map((r) => [r.shard, r.user.id, r.event, r.uver]).sort(byUser)).toEqual([[X, W, "update", 1], [X, Z, "delete", 2]].sort(byUser));
    // Once Z's meta tombstone is gone, so is its mark, unless it is the latest row to X (#396: the next row's `prev` is
    // read from it). Here it is (the audit re-sent Z last): kept with its tombstone, stamped again.
    p.refs.prune(p.clock.now);
    p.refs.prune(p.clock.now + 30 * DAY + 1);
    expect(ids(mark).sort()).toEqual([W, Z].sort());
    expect(p.h.peek(`SELECT "deletedAt" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, Z)).toEqual([{ deletedAt: p.clock.now + 30 * DAY + 1 }]);
    // A later row to X supersedes it: once its tombstone is old again, both go.
    send(U, "update");
    p.refs.prune(p.clock.now + 60 * DAY + 2);
    expect(ids(mark).sort()).toEqual([U, W].sort());
    expect(p.h.peek(`SELECT 1 FROM "_ember_auth_user_meta" WHERE "userId" = ?`, Z)).toEqual([]);
  });
});

describe("rows an app shard cannot order (review A B1: an N = 1-format row at N > 1)", () => {
  const V = tag(0) + "v".repeat(29);
  const n1 = { event: "update", user: { id: U, name: "U-n1" }, key: "update:n1" } as unknown as SyncRowArgs;
  const v1 = { event: "create", user: { id: V, name: "V" }, key: "v1", uver: 1, at: T0 } satisfies SyncRowArgs;
  /** The delivery the probe saw: U's N = 1 row, a row naming no user, then V's row. */
  const delivery = (): InboxDelivery[] => [
    { pseq: 1, fn: FN, args: n1 },
    { pseq: 2, fn: FN, args: { event: "update", user: {}, key: "x" } as unknown as SyncRowArgs },
    { pseq: 3, fn: FN, args: v1 },
  ];
  /** inboxRecord at 28ff7010: each row recorded as it came (its `uver` bound as is). */
  const recordAsItCame = (sql: Pick<import("@freecorps/ember-server").SqlDriver, "exec">, source: number, rows: readonly InboxDelivery[]) => {
    for (const r of rows) sql.exec(`INSERT INTO "_ember_auth_inbox" ("source", "pseq", "userId", "uver", "fn", "args") VALUES (?, ?, ?, ?, ?, ?)`, source, r.pseq, r.args.user.id, r.args.uver, r.fn, JSON.stringify(r.args));
    return rows.at(-1)!.pseq;
  };

  it("are recorded for their user and reconciled through the home (its current row); one naming no user is passed over; the rows behind apply", () => {
    const p = pair();
    p.create();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(p.app.tx(() => inboxRecord(p.app.driver, H, delivery()))).toBe(3);
    } finally {
      error.mockRestore();
    }
    expect(p.app.peek(`SELECT "userId", "uver" FROM "_ember_auth_inbox" ORDER BY "pseq"`)).toEqual([{ userId: U, uver: RECONCILE_UVER }, { userId: V, uver: 1 }]);
    p.turn();
    // U's row is the home's current state (uver 1, as created), never the hook's argument; V's applied alongside.
    expect(p.copy()).toMatchObject({ name: "U" });
    expect(p.sync()).toMatchObject({ uver: 1, deleted: 0 });
    expect(p.app.peek(`SELECT "uver" FROM "_ember_auth_sync" WHERE "userId" = ?`, V)).toEqual([{ uver: 1 }]);
    expect(p.app.peek(`SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
  });

  it("rows only a hand-made RPC carries never throw either (review B nit 1): no row at all is passed over, args JSON cannot hold are reconciled; V's row behind them is recorded", () => {
    const p = pair();
    const cycle: Record<string, unknown> = { event: "update", user: { id: U }, key: "cycle", uver: 2, at: T0 };
    cycle.self = cycle;
    const big = { event: "update", user: { id: U }, key: "big", uver: 3, at: T0, extra: 1n } as unknown as SyncRowArgs;
    const rows = [null, { pseq: 2, fn: FN, args: cycle }, { pseq: 3, fn: FN, args: big }, { pseq: 4, fn: FN, args: v1 }] as unknown as InboxDelivery[];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(p.app.tx(() => inboxRecord(p.app.driver, H, rows))).toBe(4);
    } finally {
      error.mockRestore();
    }
    expect(p.app.peek(`SELECT "pseq", "userId", "uver" FROM "_ember_auth_inbox" ORDER BY "pseq"`)).toEqual([
      { pseq: 2, userId: U, uver: RECONCILE_UVER },
      { pseq: 3, userId: U, uver: RECONCILE_UVER },
      { pseq: 4, userId: V, uver: 1 },
    ]);
  });

  it("a row to reconcile whose user is deleted with no meta left becomes a tombstone past every row of the user here", () => {
    const p = pair();
    p.inject(0, 1, row({ uver: 4, at: T0, event: "create" }));
    p.turn(() => ({ user: { id: U, name: "U4" }, uver: 4 }));
    p.inject(H, 1, n1);
    p.inject(0, 2, row({ uver: 6, at: T0 - LATE_MS - 1 }));
    p.turn(() => ({ deleted: true, uver: null }));
    expect(p.sync()).toMatchObject({ uver: 7, deleted: 1 });
    expect(p.copy()).toBeNull();
    expect(p.app.peek(`SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
  });

  it("seeded: recorded as it came (28ff7010): the delivery fails as a whole, so V's row behind it never arrives", () => {
    const p = pair();
    expect(() => p.app.tx(() => recordAsItCame(p.app.driver, H, delivery()))).toThrow();
    expect(p.app.peek(`SELECT "userId" FROM "_ember_auth_inbox"`)).toEqual([]);
  });
});

describe("the restore audit's marks (review A B2, m1) and pages (M2)", () => {
  it("is owed from the marks recorded with the bookmark restored, 0 without them; an audit the restored state owes keeps its lower marks for the shards it had left", () => {
    const rows = [{ bookmark: "b1", inbox: { 0: 5, 1: 9 } }, { bookmark: "b2" }];
    // #396: marks recorded before it have no epoch (null, each).
    expect(inboxAuditOwed(3, rows, "b1", null, "a1")).toEqual({ id: "a1", marks: { 0: 5, 1: 9, 2: 0 }, epochs: { 0: null, 1: null, 2: null }, left: [0, 1, 2], at: 0 });
    expect(inboxAuditOwed(2, rows, "b2", null, "a2").marks).toEqual({ 0: 0, 1: 0 });
    expect(inboxAuditOwed(2, rows, "raw-bookmark", null, "a3").marks).toEqual({ 0: 0, 1: 0 });
    // m1: shard 1 still owed from 4 (a page cursor and a backoff dropped: the new audit starts over); shard 0 had answered.
    const owed: InboxAudit = { id: "a0", marks: { 0: 2, 1: 4 }, left: [1], at: 99, after: { 1: { after: 7, until: 20 } }, retry: { 1: { tries: 3, at: 99 } } };
    expect(inboxAuditOwed(2, rows, "b1", owed, "a4")).toEqual({ id: "a4", marks: { 0: 5, 1: 4 }, epochs: { 0: null, 1: null }, left: [0, 1], at: 0 });
  });

  it("#396: each mark goes with its epoch; marks of different epochs for one Auth shard (two rows, or the audit still owed) ask it from 0", () => {
    const rows = [
      { bookmark: "b", inbox: { 0: 5, 1: 9, e: { 0: "e0", 1: "e1" } } },
      { bookmark: "b", inbox: { 0: 6, 1: 8, e: { 0: "e0", 1: "e1-later" } } },
    ];
    expect(inboxAuditOwed(2, rows, "b", null, "a")).toEqual({ id: "a", marks: { 0: 5, 1: 0 }, epochs: { 0: "e0", 1: null }, left: [0, 1], at: 0 });
    const owed: InboxAudit = { id: "o", marks: { 0: 3 }, epochs: { 0: "e0-older" }, left: [0], at: 0 };
    expect(inboxAuditOwed(1, [rows[0]!], "b", owed, "c")).toEqual({ id: "c", marks: { 0: 0 }, epochs: { 0: null }, left: [0], at: 0 });
    expect(inboxAuditOwed(1, [rows[0]!], "b", { ...owed, epochs: { 0: "e0" } }, "d")).toEqual({ id: "d", marks: { 0: 3 }, epochs: { 0: "e0" }, left: [0], at: 0 });
  });

  it("a turn's answers are written back only into the audit it read (review B M-B): an audit a restore owed meanwhile stands whole", () => {
    const read: InboxAudit = { id: "old", marks: { 0: 0 }, left: [0], at: 0 };
    const answers: AuditAnswer[] = [{ k: 0, next: null }];
    // Unchanged: shard 0 answered its last page, nothing is left.
    expect(auditAfterTurn(read, "old", answers, T0, () => 1_000)).toBeNull();
    // A restore owed a new audit during the turn's awaits (shard 1 included): left alone, never deleted nor rewritten.
    const owed: InboxAudit = { id: "new", marks: { 0: 0, 1: 6 }, left: [0, 1], at: 0 };
    expect(auditAfterTurn(owed, "old", answers, T0, () => 1_000)).toBeUndefined();
    // And an audit gone since (cleared by another turn) is not brought back.
    expect(auditAfterTurn(null, "old", [{ k: 0, failed: true }], T0, () => 1_000)).toBeUndefined();
  });

  it("an Auth shard that keeps failing backs off alone (review B m-C): the other's pages all complete at a frozen clock, the failing one asked once", () => {
    const now = T0;
    const backoff = (t: number) => 1_000 * 2 ** (t - 1);
    // Shard 1 has three pages; shard 0 is down.
    const pages = [{ after: 3, until: 9 }, { after: 6, until: 9 }, null];
    const asked: number[] = [];
    let audit: InboxAudit | null = { id: "a", marks: { 0: 0, 1: 0 }, left: [0, 1], at: 0 };
    for (let turn = 0; turn < 10 && audit && audit.at <= now; turn++) {
      const answers: AuditAnswer[] = auditDue(audit, now).map((k) => {
        asked.push(k);
        return k === 0 ? { k, failed: true } : { k, next: pages[asked.filter((x) => x === 1).length - 1]! };
      });
      audit = auditAfterTurn(audit, audit.id, answers, now, backoff) ?? null;
    }
    expect(asked).toEqual([0, 1, 1, 1]);
    // Shard 1 done; shard 0 still owed, due after its own first backoff only.
    expect(audit).toMatchObject({ left: [0], retry: { 0: { tries: 1, at: now + 1_000 } }, at: now + 1_000 });
    expect(auditDue(audit!, now)).toEqual([]);
    // Its backoff over, it is asked again; an answer clears its backoff.
    expect(auditDue(audit!, now + 1_000)).toEqual([0]);
    expect(auditAfterTurn(audit, "a", [{ k: 0, next: { after: 2, until: 9 } }], now + 1_000, backoff)).toMatchObject({ left: [0], retry: {}, at: now + 1_000 });
  });

  it("the audit's calls are asked at once and timed (re-check C C-3): an Auth shard that never answers fails alone; the other's page is not held", async () => {
    const errors: number[] = [];
    const asked: number[] = [];
    // Shard 0 hangs for good (its call never settles, so the outcome cannot race the 20 ms timer); shard 1 answers.
    const answers = await auditCalls([0, 1], (k) => (asked.push(k), k === 0 ? new Promise<never>(() => undefined) : Promise.resolve({ next: { after: 3, until: 9 } })), 20, (k) => errors.push(k));
    expect(asked).toEqual([0, 1]);
    expect(answers).toEqual([{ k: 0, failed: true }, { k: 1, next: { after: 3, until: 9 } }]);
    expect(errors).toEqual([0]);
    // The hang counts as shard 0's failure: it backs off alone, shard 1 pages on (m-C).
    const audit: InboxAudit = { id: "a", marks: { 0: 0, 1: 0 }, left: [0, 1], at: 0 };
    expect(auditAfterTurn(audit, "a", answers, T0, () => 1_000)).toMatchObject({ left: [0, 1], retry: { 0: { tries: 1, at: T0 + 1_000 } }, after: { 1: { after: 3, until: 9 } }, at: T0 });
  });

  it("pages by pseq under a ceiling: more users than a page, the audit's own re-sends and later rows never read again", () => {
    const p = pair();
    const ids = Array.from({ length: 7 }, (_, i) => tag(H) + String(i).padStart(29, "0"));
    for (const id of ids) {
      p.write(`INSERT INTO "user" VALUES (?, 'P', ?, 'x', NULL, 1)`, id, `${id}@example.com`);
      p.h.tx(() => recordSync(p.h.sql, p.shard, { id, event: "create", key: `c:${id}`, fn: FN, now: p.clock.now, plain: (u) => u as Record<string, unknown> & { id: string }, target: () => X }));
    }
    const until = lastOutboxSeq(p.h.sql);
    const seen: string[] = [];
    let after = 0;
    for (let page = 0; page < 10; page++) {
      const users = p.h.tx(() => {
        const got = auditUsers(p.h.sql, H, X, 0, { after, until, limit: 3 });
        // Each page re-sends its users (new rows, pseq past the ceiling), as `appSyncAudit` does.
        for (const u of got) recordSync(p.h.sql, p.shard, { id: u.userId, event: "update", key: `a:${u.userId}`, fn: FN, now: p.clock.now, plain: (x) => x as Record<string, unknown> & { id: string }, target: () => Y, to: X });
        return got;
      });
      seen.push(...users.map((u) => u.userId));
      if (users.length < 3) break;
      after = users.at(-1)!.pseq;
    }
    expect(seen).toEqual(ids);
    // Without the ceiling the re-sent rows would come back in later pages forever.
    expect(auditUsers(p.h.sql, H, X, 0, { after: 0 }).length).toBe(7);
    expect(Math.min(...auditUsers(p.h.sql, H, X, 0).map((u) => u.pseq))).toBeGreaterThan(until);
  });
});

describe("a slow app shard (review A m5)", () => {
  it("a send past the timeout counts as a failed attempt and never holds the other target's pass; the counts are reported", async () => {
    const p = pair();
    const now = T0;
    const insert = (target: string, i: number) => p.h.tx(() => p.h.sql.exec(`INSERT INTO "_ember_outbox" (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, 'update', ?, ?, ?)`, `k${i}`, FN, target, JSON.stringify(row({ uver: i, at: now })), now, now));
    insert(X, 1);
    insert(Y, 2);
    const counts = { delivered: 0, failed: 0 };
    let release!: () => void;
    const slow = new Promise<number>((r) => (release = () => r(1)));
    // X answers only after the pass returned: the pass can end only through the timeout.
    await drainTargets({
      sql: p.h.sql,
      tx: (f) => p.h.tx(f),
      now: () => now,
      batch: 10,
      delay: () => 1_000,
      warnAfter: 10,
      timeoutMs: 20,
      counts,
      send: async (t, rows: InboxDelivery[]) => (t === X ? slow : Math.max(...rows.map((r) => r.pseq))),
    });
    release();
    expect(counts).toEqual({ delivered: 1, failed: 1 });
    expect(p.h.peek(`SELECT "shard", "attempts", "last_error" FROM "_ember_outbox"`)).toEqual([{ shard: X, attempts: 1, last_error: "no answer within 20 ms" }]);
  });
});
