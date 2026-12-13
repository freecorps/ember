/**
 * #217 c5b2, D-94: the member-user copy's `rep` (exactly the replica spec's user fields) and its backfill when the spec's
 * fingerprint changes, on one home shard H over plain SQLite (the refs module alone, its real DDL), 450 users so the
 * backfill takes several batches:
 *
 * - the boot records the version only (`repVersion`); the alarm's prune runs the backfill, one batch of users per run,
 *   paced, its cursor written in the batch's own transaction;
 * - each user with a live reference is written again: `uver` bumped once, one `userRow` carrying `rep` per live
 *   reference (H's own copies are updated in place), a dead one nothing (re-check B M-1);
 * - a crash in the middle of a batch rolls the batch back with its cursor: the next run redoes it, nothing twice;
 * - off: a version never recorded starts nothing; turning it off sends no `rep` (O's copies forget the fields);
 * - O's apply orders by `uver` alone, whatever O's spec; a spec skew between H and O converges (re-check B).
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
    expect(msg).toMatchObject({ t: "userRow", uver: 2 }); // the insert's 1, bumped once
    expect(Object.keys(msg.row).sort()).toEqual([...COPY_FIELDS].sort());
    expect(msg.rep).toEqual(repOf(s, msg.u));
    expect(Object.keys(msg.rep).sort()).toEqual([...REP].sort());
  }
  expect(seen.size).toBe(USERS * 2);
  expect(JSON.stringify(rows)).not.toContain("vault");
  const own = s.all(`SELECT "id", "rep", "uver" FROM "_ember_auth_member_users"`);
  expect(own.length).toBe(USERS / 10);
  for (const r of own) expect([JSON.parse(String(r.rep)), r.uver]).toEqual([repOf(s, String(r.id)), 2]);
  expect(s.all(`SELECT "uver", COUNT(*) AS n FROM "_ember_auth_user_meta" GROUP BY "uver"`)).toEqual([{ uver: 2, n: USERS }]);
  expect(s.all(`SELECT 1 FROM "_ember_auth_ref_pending" WHERE "rep" IS NULL`)).toEqual([]);
}

describe("D-94's backfill (#217 c5b2)", () => {
  // Margin: no clock or timer, every instant is passed in; 450 users, at most a few hundred ms of SQLite.
  it("a fingerprint change bumps every referenced user once and brings rep to each live reference, one paced batch per alarm", async () => {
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
    // 450 users with live references, 200 a batch: 3 batches in all.
    expect(runs + 1).toBe(Math.ceil(USERS / 200));
    expectBackfilled(s);
    expect(s.refs.nextPrune()).toBe(60_000);
    // The same version at the next boot: nothing again.
    await s.tx(() => s.refs.repVersion("v1"));
    expect(cursorOf(s)).toBeNull();
  });

  it("a crash in the middle of a batch rolls it back with its cursor: the next run redoes it, nothing twice", async () => {
    // The crash comes at the cursor's write, after the batch's users were written again (their triggers ran).
    let crash = false;
    const s = home(REP, (q) => crash && q.startsWith(`INSERT OR REPLACE INTO "_ember_auth_meta"`));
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

  it("off: never recorded starts nothing; turned off, H's copies get rep NULL and the others no rep", async () => {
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
    for (const { msg } of rows) expect(msg).not.toHaveProperty("rep");
    expect(on.all(`SELECT 1 FROM "_ember_auth_member_users" WHERE "rep" IS NOT NULL`)).toEqual([]);
    // And a profile change sends no `rep` at all.
    on.db.exec(`DELETE FROM "_ember_auth_queue"`);
    on.db.exec(`UPDATE "user" SET "nickname" = 'x' WHERE "id" = 'u001'`);
    for (const { msg } of queued(on)) expect(msg).not.toHaveProperty("rep");
  });

  it("O's apply orders by uver alone, rep with its row, whatever O's spec: an equal or older uver changes nothing", async () => {
    const o = shard(0, REP);
    o.db.exec(`INSERT INTO "_ember_auth_member_users" ("id", "home", "row", "uver", "rep") VALUES ('${U}', ${H}, '{"name":"a"}', 5, '${JSON.stringify(current("a"))}')`);
    const copy = () => o.all(`SELECT "row", "uver", "rep" FROM "_ember_auth_member_users"`)[0];
    const before = copy();
    for (const uver of [5, 4]) o.refs.apply({ t: "userRow", u: U, uver, row: { name: "b" }, rep: current("b") } as never);
    expect(copy()).toEqual(before);
    // A newer uver wins whatever its rep (H's spec may be another than O's): a field short is `stale` to O's readers.
    o.refs.apply({ t: "userRow", u: U, uver: 6, row: { name: "d" }, rep: { nickname: "d" } } as never);
    expect(copy()).toEqual({ row: '{"name":"d"}', uver: 6, rep: '{"nickname":"d"}' });
    expect(o.refs.replicaUser(U)).toBe("stale");
    // A field more (H on a wider spec) is stored and never served: O's readers take O's spec's columns.
    o.refs.apply({ t: "userRow", u: U, uver: 7, row: { name: "e" }, rep: { ...current("e"), extra: "x" } } as never);
    expect(o.refs.replicaUser(U)).toEqual(current("e"));
    // None (H's replication off): NULL, newer.
    o.refs.apply({ t: "userRow", u: U, uver: 8, row: { name: "e" } } as never);
    expect(copy()).toMatchObject({ uver: 8, rep: null });
    expect(o.refs.replicaUser(U)).toBe("stale");
  });

  it("a registration in flight: the newer uver wins, rep with its row; at an equal one, the answer (review A m3)", async () => {
    // [uver and rep of a userRow arriving during the flight, the answer's] → the registration's (uver, rep).
    for (const [during, answer, want] of [
      [[4, current("new")], [3, { name: "old" }], [4, current("new")]], // H's backfill bumped U after its answer
      [[3, { name: "old" }], [3, current("new")], [3, current("new")]], // the bump that brings `new` follows
      [[2, current("new")], [3, { name: "old" }], [3, { name: "old" }]], // an older row never wins
    ] as const) {
      const o = shard(0, REP);
      o.refs = createRefs({ n: 4, self: 0, sql: sqlOf(o.db), tx: o.tx, now: () => 0, specs, rep: REP, stub: () => ({
        refAdd: async () => {
          await o.tx(() => o.refs.apply({ t: "userRow", u: U, uver: during[0], row: { name: "n" }, rep: during[1] } as never));
          return { user: { name: "n" }, uver: answer[0], rep: answer[1] };
        },
        repState: noRpc,
      }) });
      await o.refs.register(U);
      expect(o.all(`SELECT "uver", "rep" FROM "_ember_auth_ref_pending"`)).toEqual([{ uver: want[0], rep: JSON.stringify(want[1]) }]);
    }
  });
});

/**
 * Re-check B M-1: H and O run different specs for a while (a deploy's rollout, `--gradual`, a rollback). H's backfill
 * bumps `uver`, so O stores what H sends whatever its own spec; O's readers wait (`stale`) only while O's spec needs a
 * field H's last send lacks, and that ends once both run one spec. Each fails on dcde1568, where O refused an
 * equal-`uver` `rep` its own spec did not call current.
 */
describe("a spec skew between H and O converges (re-check B M-1)", () => {
  const A = REP.filter((c) => c !== "nickname");
  const B = REP;
  const versionOf = (cols: readonly string[] | null) => repSpecOf(cols ? { tables: [{ model: "user", columns: Object.fromEntries(cols.map((c) => [c, { column: c }])) }] } : null).version;
  const pick = (cols: readonly string[], nickname: string) => Object.fromEntries(cols.map((c) => [c, c === "nickname" ? nickname : `${c}-1`]));
  /** H with U homed on it and referenced live by O, and O with U's copy, each on its own spec (`cols`). */
  function pair(h0: readonly string[] | null, o0: readonly string[] | null) {
    const h = shard(H, h0);
    const o = shard(0, o0);
    let now = 0;
    const boot = (s: typeof h, self: number, cols: readonly string[] | null) => {
      for (const stmt of refsDDL(specs, self, cols)) s.db.exec(stmt);
      s.refs = createRefs({ n: 4, self, sql: sqlOf(s.db), tx: s.tx, now: () => now, specs, rep: cols, stub: () => ({ refAdd: noRpc, repState: async () => h.refs.repState() }) });
      return s.tx(() => s.refs.repVersion(versionOf(cols)));
    };
    /** H's alarms until its backfill is done, then its queue to O, applied in order. */
    const settle = async () => {
      for (let i = 0; i < 10 && h.all(`SELECT 1 FROM "_ember_auth_meta" WHERE "key" = 'rep_backfill'`).length; i++) await h.tx(() => h.refs.prune((now += 100)));
      for (const r of h.all(`SELECT "seq", "msg" FROM "_ember_auth_queue" WHERE "target" = 0 ORDER BY "seq"`)) {
        await o.tx(() => o.refs.apply(JSON.parse(String(r.msg)) as never));
        h.db.exec(`DELETE FROM "_ember_auth_queue" WHERE "seq" = ${Number(r.seq)}`);
      }
    };
    h.db.exec(`INSERT INTO "user" ("id", ${COLUMNS.slice(1).map((c) => `"${c}"`).join(", ")}) VALUES ('${U}', ${COLUMNS.slice(1).map((c) => (c === "nickname" ? "'private'" : `'${c}-1'`)).join(", ")})`);
    h.db.exec(`INSERT INTO "_ember_auth_refs" ("userId", "shard", "v", "live", "at") VALUES ('${U}', 0, 1, 1, 0)`);
    o.db.exec(`INSERT INTO "_ember_auth_member_users" ("id", "home", "row", "uver") VALUES ('${U}', ${H}, '{}', 1)`);
    const at = { h: async (cols: readonly string[] | null) => void (await boot(h, H, cols)), o: async (cols: readonly string[] | null) => void (await boot(o, 0, cols)) };
    const stored = () => o.all(`SELECT "rep" FROM "_ember_auth_member_users"`)[0]?.rep ?? null;
    return { h, o, at, settle, stored, start: async () => (await at.h(h0), await at.o(o0), await settle()) };
  }

  it("H ahead of O (a field added): O stores H's wider rep and serves its own fields, then the new one once it runs the new spec", async () => {
    const p = pair(A, A);
    await p.start();
    await p.at.h(B);
    await p.settle();
    expect(p.o.refs.replicaUser(U)).toEqual(pick(A, ""));
    await p.at.o(B);
    expect(p.o.refs.replicaUser(U)).toEqual(pick(B, "private"));
  });

  it("O ahead of H: O waits, its ask says H runs another spec; H's deploy ends the wait", async () => {
    const p = pair(A, A);
    await p.start();
    await p.at.o(B);
    expect(p.o.refs.replicaUser(U)).toBe("stale");
    expect(await p.o.refs.askHomes([U])).toBe(`Auth shard ${H}: runs another replica spec (${versionOf(A)}; this shard ${versionOf(B)})`);
    await p.at.h(B);
    expect(await p.o.refs.askHomes([U])).toBe(`Auth shard ${H}: backfill running`);
    await p.settle();
    expect(await p.o.refs.askHomes([U])).toBe(`Auth shard ${H}: on this spec, backfill done`);
    expect(p.o.refs.replicaUser(U)).toEqual(pick(B, "private"));
  });

  it("a rollback (H back on the narrower spec first): the hidden value leaves O's copy, O waits until it rolls back too", async () => {
    const p = pair(B, B);
    await p.start();
    await p.at.h(A);
    await p.settle();
    expect(String(p.stored())).not.toContain("private");
    expect(p.o.refs.replicaUser(U)).toBe("stale");
    await p.at.o(A);
    expect(p.o.refs.replicaUser(U)).toEqual(pick(A, ""));
  });

  it("`--gradual`: the two versions alternate on H and O; O never serves a row short of its fields, and ends on the last spec", async () => {
    const p = pair(A, A);
    await p.start();
    let oCols: readonly string[] = A;
    // O's last boot comes after H's last backfill, onto H's spec: the order that stranded O on dcde1568.
    for (const [who, cols] of [["h", B], ["o", B], ["o", A], ["h", A], ["h", B], ["o", B]] as const) {
      await p.at[who](cols);
      if (who === "o") oCols = cols;
      await p.settle();
      // O's readers get exactly O's spec's columns, or wait.
      const r = p.o.refs.replicaUser(U);
      if (r !== "stale") expect(Object.keys(r ?? {}).sort()).toEqual([...oCols].sort());
    }
    expect(p.o.refs.replicaUser(U)).toEqual(pick(B, "private"));
  });

  it("replication turned off on H first: O's copy forgets the fields (NULL) and waits until it runs off too", async () => {
    const p = pair(B, B);
    await p.start();
    await p.at.h(null);
    await p.settle();
    expect(p.stored()).toBeNull();
    expect(p.o.refs.replicaUser(U)).toBe("stale");
    await p.at.o(null);
    expect(p.o.refs.replicaUser(U)).toBeNull();
  });

  it("replication turned on on H first: O (still off) stores it and serves it once on", async () => {
    const p = pair(null, null);
    await p.start();
    await p.at.h(B);
    await p.settle();
    expect(p.o.refs.replicaUser(U)).toBeNull();
    await p.at.o(B);
    expect(p.o.refs.replicaUser(U)).toEqual(pick(B, "private"));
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
