/**
 * #217 c5b2, D-94: the member-user copy's `rep` (exactly the replica spec's user fields) and its backfill when the spec's
 * fingerprint changes, on one home shard H over plain SQLite (the refs module alone, its real DDL), 450 users so the
 * backfill takes several batches:
 *
 * - the boot records the version only (`repVersion`); the alarm's prune runs the backfill, one batch per run, paced,
 *   its cursor written in the batch's own transaction;
 * - every live reference gets one `userRow` carrying `rep` (H's own copies are updated in place), a dead one nothing;
 * - a crash in the middle of a batch rolls the batch back with its cursor: the next run redoes it, nothing twice;
 * - off: a version never recorded starts nothing; turning it off backfills `rep` NULL (O's copies forget the fields);
 * - O's apply: a re-send at an equal `uver` changes `rep` alone, an older one nothing.
 *
 * The real Better Auth side (hidden fields, the `refAdd` answer, the delete's strip): `shard-rep.test.ts`.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { MAX_AUTH_SHARDS as SERVER_MAX, sourceMatches } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import type { SqlLike, TableSpec } from "../../src/ddl.ts";
import { MAX_AUTH_SHARDS, tag } from "../../src/routing.ts";
import { replicaSourceOf } from "../../src/shards/app-sync.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { COPY_FIELDS, createRefs, refsDDL, repSpecOf } from "../../src/shards/refs.ts";
import { authReplicaSpec } from "../../src/codegen.ts";
import { organization } from "better-auth/plugins";
import { pluginsConfig } from "./directory-harness.ts";

const H = 1;
const USERS = 450;
const COLUMNS = ["id", "name", "email", "image", "emailVerified", "createdAt", "updatedAt", "nickname", "vaultSecret"];
/** The replica spec's user columns: `vaultSecret` is hidden, so it is not one of them. */
const REP = ["name", "email", "image", "emailVerified", "createdAt", "updatedAt", "nickname"];
/** A user homed on H (its id's tag), and a `rep` of the current spec. */
const U = tag(H) + "x".repeat(29);
const current = (nickname: string) => Object.fromEntries(REP.map((c) => [c, c === "nickname" ? nickname : null]));
const specs: TableSpec[] = [{ key: "user", name: "user", columns: COLUMNS.map((name) => ({ name, field: name, sqlType: "TEXT" as const, notNull: false, unique: false })), indexes: [] }];

/** `db` as the refs see it: `fail(q)` throws before a statement runs (a crash in the middle of a transaction). */
const sqlOf = (db: DatabaseSync, fail: (q: string) => boolean = () => false): SqlLike => ({
  exec(q, ...params) {
    if (fail(q)) throw new Error("crashed");
    const st = db.prepare(q);
    const rows = st.columns().length ? (st.all(...(params as SQLInputValue[])) as Record<string, unknown>[]) : (st.run(...(params as SQLInputValue[])), []);
    return { toArray: () => rows };
  },
});
const noRpc = () => {
  throw new Error("no RPC in this test");
};

function shard(self: number, rep: readonly string[] | null, fail?: (q: string) => boolean) {
  const db = new DatabaseSync(":memory:");
  const sql = sqlOf(db, fail);
  const tx = async <R>(fn: () => R): Promise<R> => {
    db.exec("BEGIN");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  db.exec(`CREATE TABLE "user" (${COLUMNS.map((c) => `"${c}" TEXT`).join(", ")}, PRIMARY KEY ("id"))`);
  db.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  for (const stmt of [...QUEUE_DDL, ...refsDDL(specs, self, rep)]) db.exec(stmt);
  const refs = createRefs({ n: 4, self, sql, tx, now: () => 0, stub: noRpc, specs, rep });
  const all = (q: string) => db.prepare(q).all() as Record<string, unknown>[];
  return { db, refs, tx, all };
}

/**
 * H with its users and references: each user live at shards 0 and 2 and dead at 3; every tenth also referenced by H
 * itself (its copy here, and a registration).
 */
function home(rep: readonly string[] | null = REP, fail?: (q: string) => boolean) {
  const s = shard(H, rep, fail);
  s.db.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${USERS - 1}) INSERT INTO "user" SELECT printf('u%03d', i), 'name ' || i, 'u' || i || '@example.com', NULL, '1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'nick ' || i, 'vault ' || i FROM n`,
  );
  s.db.exec(`INSERT INTO "_ember_auth_refs" SELECT "id", 0, 1, 1, 0 FROM "user" UNION ALL SELECT "id", 2, 1, 1, 0 FROM "user" UNION ALL SELECT "id", 3, 2, 0, 0 FROM "user"`);
  s.db.exec(`INSERT INTO "_ember_auth_refs" SELECT "id", ${H}, 1, 1, 0 FROM "user" WHERE CAST(substr("id", 2) AS INTEGER) % 10 = 0`);
  s.db.exec(`INSERT INTO "_ember_auth_member_users" ("id", "home", "row", "uver") SELECT "id", ${H}, '{}', 1 FROM "user" WHERE CAST(substr("id", 2) AS INTEGER) % 10 = 0`);
  s.db.exec(`INSERT INTO "_ember_auth_ref_pending" ("userId", "home", "row", "uver", "at") SELECT "id", ${H}, '{}', 1, 0 FROM "user" WHERE CAST(substr("id", 2) AS INTEGER) % 10 = 0`);
  return s;
}

type Home = ReturnType<typeof home>;
const queued = (s: Home) => s.all(`SELECT "target", "msg" FROM "_ember_auth_queue" ORDER BY "seq"`).map((r) => ({ target: Number(r.target), msg: JSON.parse(String(r.msg)) as Record<string, any> }));
const cursorOf = (s: Home) => s.all(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'rep_backfill'`)[0]?.value ?? null;
/** One alarm's prune at `now`, in its transaction. */
const prune = (s: Home, now: number) => s.tx(() => s.refs.prune(now));
/** The alarm's runs, 100 ms apart, until the backfill is done (at most `max`): how many batches it took. */
async function drain(s: Home, from: number, max = 10) {
  let now = from;
  for (let runs = 0; runs < max; runs++) {
    if (cursorOf(s) === null) return { runs, now };
    await prune(s, now);
    now += 100;
  }
  throw new Error(`the backfill did not end within ${max} runs`);
}
const repOf = (s: Home, id: string) => JSON.parse(String(s.all(`SELECT json_object(${REP.map((c) => `'${c}', "${c}"`).join(", ")}) AS r FROM "user" WHERE "id" = '${id}'`)[0]!.r));

/** Every live reference elsewhere got exactly one row with `rep` = the user's spec fields; H's own copies too. */
function expectBackfilled(s: Home) {
  const rows = queued(s);
  expect(rows.length).toBe(USERS * 2);
  const seen = new Set<string>();
  for (const { target, msg } of rows) {
    expect([0, 2]).toContain(target);
    expect(seen.has(`${msg.u}>${target}`)).toBe(false);
    seen.add(`${msg.u}>${target}`);
    expect(msg).toMatchObject({ t: "userRow", uver: 1 });
    expect(Object.keys(msg.row).sort()).toEqual([...COPY_FIELDS].sort());
    expect(msg.rep).toEqual(repOf(s, msg.u));
    expect(Object.keys(msg.rep).sort()).toEqual([...REP].sort());
  }
  expect(seen.size).toBe(USERS * 2);
  expect(JSON.stringify(rows)).not.toContain("vault");
  const own = s.all(`SELECT "id", "rep" FROM "_ember_auth_member_users"`);
  expect(own.length).toBe(USERS / 10);
  for (const r of own) expect(JSON.parse(String(r.rep))).toEqual(repOf(s, String(r.id)));
  expect(s.all(`SELECT 1 FROM "_ember_auth_ref_pending" WHERE "rep" IS NULL`)).toEqual([]);
}

describe("D-94's backfill (#217 c5b2)", () => {
  // Margin: no clock or timer, every instant is passed in; 450 users, at most a few hundred ms of SQLite.
  it("a fingerprint change brings rep to every live reference, one paced batch per alarm, cursor in the batch's transaction", async () => {
    const s = home();
    // Before: only the registrations' own retention (60 s after them).
    expect(s.refs.nextPrune()).toBe(60_000);
    await s.tx(() => s.refs.repVersion("v1"));
    // Recorded at boot, never run there: the alarm's next run is due at once.
    expect(queued(s)).toEqual([]);
    expect(s.refs.nextPrune()).toBe(100);
    await prune(s, 1000);
    const first = queued(s).length;
    expect(first).toBeGreaterThan(0);
    expect(JSON.parse(String(cursorOf(s)))).toMatchObject({ at: 1000 });
    // Paced: another run within 100 ms does nothing, and the next is asked for at +100.
    await prune(s, 1099);
    expect(queued(s).length).toBe(first);
    expect(s.refs.nextPrune()).toBe(1100);
    const { runs } = await drain(s, 1100);
    // 450 × 2 live references elsewhere and H's own 45, 200 a batch: 5 batches in all.
    expect(runs + 1).toBe(Math.ceil((USERS * 2 + USERS / 10) / 200));
    expectBackfilled(s);
    expect(s.refs.nextPrune()).toBe(60_000);
    // The same version at the next boot: nothing again.
    await s.tx(() => s.refs.repVersion("v1"));
    expect(cursorOf(s)).toBeNull();
  });

  it("a crash in the middle of a batch rolls it back with its cursor: the next run redoes it, nothing twice", async () => {
    let inserts = 0;
    let crash = false;
    const s = home(REP, (q) => crash && q.startsWith(`INSERT INTO "_ember_auth_queue"`) && ++inserts === 50);
    await s.tx(() => s.refs.repVersion("v1"));
    await prune(s, 0);
    const [rows, cursor] = [queued(s).length, cursorOf(s)];
    crash = true;
    await expect(prune(s, 100)).rejects.toThrow("crashed");
    expect([queued(s).length, cursorOf(s)]).toEqual([rows, cursor]);
    crash = false;
    await drain(s, 200);
    expectBackfilled(s);
  });

  it("off: never recorded starts nothing; turned off, O's copies get rep NULL", async () => {
    const s = home(null);
    await s.tx(() => s.refs.repVersion("off"));
    expect(cursorOf(s)).toBeNull();
    const on = home();
    await on.tx(() => on.refs.repVersion("v1"));
    await drain(on, 0);
    // The same storage booted with replication off (no columns): the version changes, the backfill clears `rep`.
    const off = createRefs({ n: 4, self: H, sql: sqlOf(on.db), tx: on.tx, now: () => 0, stub: noRpc, specs, rep: null });
    for (const stmt of refsDDL(specs, H, null)) on.db.exec(stmt);
    on.db.exec(`DELETE FROM "_ember_auth_queue"`);
    await on.tx(() => off.repVersion("off"));
    for (let now = 1000; cursorOf(on) !== null && now < 3000; now += 100) await on.tx(() => off.prune(now));
    expect(cursorOf(on)).toBeNull();
    const rows = queued(on);
    expect(rows.length).toBe(USERS * 2);
    for (const { msg } of rows) expect(msg.rep).toBeNull();
    expect(on.all(`SELECT 1 FROM "_ember_auth_member_users" WHERE "rep" IS NOT NULL`)).toEqual([]);
    // And a profile change sends no `rep` at all.
    on.db.exec(`DELETE FROM "_ember_auth_queue"`);
    on.db.exec(`UPDATE "user" SET "nickname" = 'x' WHERE "id" = 'u001'`);
    for (const { msg } of queued(on)) expect(msg).not.toHaveProperty("rep");
  });

  it("O's apply: a re-send at an equal uver changes rep alone, and only to a current one; an older one nothing; a newer both", async () => {
    const o = shard(0, REP);
    o.db.exec(`INSERT INTO "_ember_auth_member_users" ("id", "home", "row", "uver", "rep") VALUES ('${U}', ${H}, '{"name":"a"}', 5, '${JSON.stringify(current("a"))}')`);
    const copy = () => o.all(`SELECT "row", "uver", "rep" FROM "_ember_auth_member_users"`)[0];
    o.refs.apply({ t: "userRow", u: U, uver: 5, row: { name: "b" }, rep: current("b") } as never);
    expect(copy()).toEqual({ row: '{"name":"a"}', uver: 5, rep: JSON.stringify(current("b")) });
    o.refs.apply({ t: "userRow", u: U, uver: 4, row: { name: "c" }, rep: current("c") } as never);
    expect(copy()).toEqual({ row: '{"name":"a"}', uver: 5, rep: JSON.stringify(current("b")) });
    // An older spec's rep (a field short) or none, at an equal uver, never replaces the current one (review A m3).
    for (const rep of [{ nickname: "x" }, null]) o.refs.apply({ t: "userRow", u: U, uver: 5, row: { name: "b" }, rep } as never);
    expect(copy()).toMatchObject({ rep: JSON.stringify(current("b")) });
    expect(o.refs.replicaUser(U)).toEqual(current("b"));
    // A newer uver wins whatever its rep; an older spec's is `stale` to the readers until the current one comes.
    o.refs.apply({ t: "userRow", u: U, uver: 6, row: { name: "d" }, rep: { nickname: "d" } } as never);
    expect(copy()).toEqual({ row: '{"name":"d"}', uver: 6, rep: '{"nickname":"d"}' });
    expect(o.refs.replicaUser(U)).toBe("stale");
    o.refs.apply({ t: "userRow", u: U, uver: 6, row: { name: "d" }, rep: current("e") } as never);
    expect(o.refs.replicaUser(U)).toEqual(current("e"));
    // Replication off at O: the off backfill's null re-send at an equal uver is the current one.
    const off = shard(0, null);
    off.db.exec(`INSERT INTO "_ember_auth_member_users" ("id", "home", "row", "uver", "rep") VALUES ('${U}', ${H}, '{"name":"a"}', 5, '${JSON.stringify(current("a"))}')`);
    off.refs.apply({ t: "userRow", u: U, uver: 5, row: { name: "a" }, rep: null } as never);
    expect(off.all(`SELECT "rep" FROM "_ember_auth_member_users"`)).toEqual([{ rep: null }]);
  });

  it("a registration in flight: at an equal uver the current rep wins, the answer's or the re-send's (review A m3)", async () => {
    // [rep of a userRow arriving during the flight, rep of the answer] → the registration's rep.
    for (const [during, answer, want] of [
      [current("new"), { name: "old" }, current("new")], // H answered before its restart, its backfill re-sent after
      [{ name: "old" }, current("new"), current("new")], // an old userRow still queued, the answer after the restart
    ] as const) {
      const o = shard(0, REP);
      o.refs = createRefs({ n: 4, self: 0, sql: sqlOf(o.db), tx: o.tx, now: () => 0, specs, rep: REP, stub: () => ({
        refAdd: async () => {
          await o.tx(() => o.refs.apply({ t: "userRow", u: U, uver: 3, row: { name: "n" }, rep: during } as never));
          return { user: { name: "n" }, uver: 3, rep: answer };
        },
      }) });
      await o.refs.register(U);
      expect(o.all(`SELECT "rep" FROM "_ember_auth_ref_pending"`)).toEqual([{ rep: JSON.stringify(want) }]);
    }
  });
});

describe("the backfill's fingerprint (review A m5)", () => {
  /** An app with organization replication, `user` and `member` app fields. */
  const config = (user: Record<string, unknown>, member: Record<string, unknown>) =>
    pluginsConfig({
      user: { additionalFields: user },
      plugins: [...(pluginsConfig().plugins ?? []).filter((p) => p.id !== "organization"), organization({ schema: { member: { additionalFields: member } }, async sendInvitationEmail() {} } as never)],
      ember: { replicate: { organization: true } },
    } as never);
  const nick = { nickname: { type: "string", required: false } };
  const note = { note: { type: "string", required: false } };
  const spec = (user: Record<string, unknown>, member: Record<string, unknown>) => authReplicaSpec(config(user, member), { project: "acme" })!;

  it("is the user's replica columns alone: a member field re-sends nothing, a user field does; a returned: false field is never one", () => {
    const [base, withMember, withUser] = [spec(nick, {}), spec(nick, note), spec({ ...nick, extra: { type: "string", required: false } }, {})];
    // The replica spec changed in both cases; `rep`'s fingerprint only when a user column did.
    expect(withMember.version).not.toBe(base.version);
    expect(repSpecOf(withMember)).toEqual(repSpecOf(base));
    expect(repSpecOf(withUser).version).not.toBe(repSpecOf(base).version);
    expect(repSpecOf(null)).toEqual({ columns: null, version: "off" });
    const hidden = repSpecOf(spec({ ...nick, secretNote: { type: "string", required: false, returned: false } }, {}));
    expect(hidden.columns).toContain("nickname");
    expect(hidden.columns).not.toContain("secretNote");
    expect(hidden.version).toBe(repSpecOf(base).version);
  });
});

// D-c15's bound in one place per package: auth has no runtime dependency on the server, so the two are pinned here.
describe("the source family's bound (#217 c5b2, D-95)", () => {
  it("auth's MAX_AUTH_SHARDS is the server's, and every Auth shard's source name is in the family", () => {
    expect(MAX_AUTH_SHARDS).toBe(SERVER_MAX);
    expect(Array.from({ length: MAX_AUTH_SHARDS }, (_, k) => sourceMatches("auth", replicaSourceOf(k))).every(Boolean)).toBe(true);
    expect(replicaSourceOf(0)).toBe("auth");
    expect(sourceMatches("auth", replicaSourceOf(MAX_AUTH_SHARDS))).toBe(false);
  });
});
