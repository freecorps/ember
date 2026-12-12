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
 * Seeded bugs (SQL rewritten), each caught by the invariant it breaks. Each `it` runs in well under 1 s (10 s budget).
 */
import { getAuthTables } from "better-auth/db";
import { describe, expect, it, vi } from "vitest";
import { tableSpecs } from "../../src/ddl.ts";
import { hiddenFieldsOf, hiddenUserFieldsOf, withoutHidden } from "../../src/hidden.ts";
import { shardOf, tag } from "../../src/routing.ts";
import { createAppSync, type SyncRead } from "../../src/shards/app-sync.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { createRefs, refsDDL } from "../../src/shards/refs.ts";
import { INBOX_DDL, inboxApplied, inboxDueUsers, inboxFailed, inboxNextAt, inboxPick, inboxPrune, inboxReconciled, inboxRecord, inboxSkip, inboxStuck, LATE_MS, SYNC_TOMBSTONE_MS, type InboxDelivery, type InboxRow, type SyncRowArgs } from "../../../runtime/src/auth-inbox.ts";
import { auditUsers, drainTargets, outboxDDL, plainUser, recordSync, SYNC_OUT_DDL } from "../../../runtime/src/auth-sync-out.ts";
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
  const refs = createRefs({ n: N, self: H, sql: h.sql, tx: h.tx, now: () => clock.now, stub: () => ({ refAdd: () => Promise.reject(new Error("no refAdd here")) }), specs: SPECS });
  /** The app's `internal.users.sync`: throws for U while `throws` lasts. */
  const subscriber = { throws: 0, runs: 0 };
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
        const answer = read(id);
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
    expect(p.app.tx(() => inboxSkip(p.app.driver, U, p.clock.now))).toEqual({ skipped: 1 });
    expect(p.app.peek(`SELECT "userId", "kind", "uver", "error" FROM "_ember_auth_skips"`)).toEqual([{ userId: U, kind: "profile", uver: 1, error: "the subscriber threw" }]);
    expect(p.app.peek(`SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
    expect(p.copy()).toBeNull();
    p.subscriber.throws = 0;
    p.write(`UPDATE "user" SET "name" = 'U2' WHERE "id" = ?`, U);
    p.hook("update");
    p.deliver();
    p.turn();
    expect(p.copy()).toMatchObject({ name: "U2" });
  });

  it("seeded: parked after 10 failures (never picked again): the user never applies", () => {
    const { p } = run({ sql: (q) => q.replace(`SELECT DISTINCT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? LIMIT ?`, `SELECT DISTINCT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? AND "attempts" < 10 LIMIT ?`) });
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
    expect(auditUsers(p.h.sql, H, X, mark).sort()).toEqual([W, Z].sort());
    const before = Number(p.h.peek(`SELECT MAX("seq") AS m FROM "_ember_outbox"`)[0]!.m);
    const sent = p.h.tx(() => auditUsers(p.h.sql, H, X, mark).filter((id) => recordSync(p.h.sql, p.shard, { id, event: "update", key: `audit:${id}`, fn: FN, now: p.clock.now, plain: (u) => u as Record<string, unknown> & { id: string }, target: () => Y, to: X })));
    expect(sent.length).toBe(2);
    const resent = p.h.peek(`SELECT "shard", "args" FROM "_ember_outbox" WHERE "seq" > ? ORDER BY "seq"`, before).map((r) => ({ shard: String(r.shard), ...(JSON.parse(String(r.args)) as SyncRowArgs) }));
    const byUser = (a: unknown[], b: unknown[]) => (String(a[1]) < String(b[1]) ? -1 : 1);
    expect(resent.map((r) => [r.shard, r.user.id, r.event, r.uver]).sort(byUser)).toEqual([[X, W, "update", 1], [X, Z, "delete", 2]].sort(byUser));
    // Once Z's meta tombstone is gone, so is its mark: nothing to re-send for it.
    p.refs.prune(p.clock.now);
    p.refs.prune(p.clock.now + 30 * DAY + 1);
    expect(auditUsers(p.h.sql, H, X, mark)).toEqual([W]);
  });
});
