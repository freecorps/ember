/**
 * #217 c5a1 (docs/design/auth-sharding.md §6.2, review A F1): every order of §6.2's messages for one user U homed on H
 * and one organization shard O, run against `refs.ts` itself (its triggers and its `register`/`refAdd`/`apply`) on two
 * `node:sqlite` databases, with every step scheduled explicitly (no timer: each process runs to its next yield point
 * and stops there until the driver picks it). Each run reads the clock once, as it starts, for every `now` of its
 * shards; the commit trigger's 60 s window reads SQLite's own clock, so a run that lasted 30 s fails the walk rather
 * than let the window decide an order (review B m2).
 *
 * The processes and their steps:
 * - **A**, a request on O adding a team member for U: it starts (and, unless O already references U, sends `refAdd`
 *   with a fresh `v`), H receives the `refAdd`, O receives H's answer (and registers, or asks again once on `stale`),
 *   then the row commits (or the commit trigger refuses it);
 * - **B**, a request on O adding a member for U and removing it: the same steps, then the removal (the last row's
 *   `refDel`, queued to H);
 * - **D**, U's delete on H (its `userDeleted`, queued to every shard H lists live);
 * - the deliveries of O's queue to H (`refDel`) and of H's queue to O (`userDeleted`), each whenever it holds a message.
 *
 * Every complete order is run (a depth-first walk that replays each prefix from scratch, one test per prefix of one
 * or two steps so that each fits the test's time budget with a wide margin), twice: from an empty state,
 * and from O's mark of an earlier cycle (O referenced U minutes ago, its last row left, `refDel(5)` delivered: the
 * 10 minutes of retention), so a later `refDel` updates the mark (review B m1). Each order ends in a state checked
 * against §6.2's invariants: no row, no copy and no registration (the user's fields) on O for a deleted user; no row on
 * O without a live reference on H; a copy on O exactly when a row names U there. The reviewer's probe is one of these
 * orders, also run by name. Seeds: the code before each of c5a1-2, c5a1-3, F1, review B's m1 and n1 (its SQL
 * rewritten), each walked until its first failing order (caught).
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SqlLike, TableSpec } from "../../src/ddl.ts";
import { shardOf, tag } from "../../src/routing.ts";
import { QUEUE_DDL, QUEUE_TABLE } from "../../src/shards/queues.ts";
import { createRefs, refsDDL, REGISTRATION_MS, type RefAddAnswer, type RefAddMsg, type Refs } from "../../src/shards/refs.ts";

const O = 0;
const H = 1;
const N = 2;
const U = tag(H) + "u".repeat(29);

const col = (field: string, sqlType: "TEXT" | "INTEGER" = "TEXT") => ({ field, name: field, sqlType, notNull: field !== "image", unique: false });
const SPECS: TableSpec[] = [
  { key: "user", name: "user", columns: ["id", "name", "email", "image"].map((f) => col(f)).concat(["emailVerified", "createdAt", "updatedAt"].map((f) => col(f, "INTEGER"))), indexes: [] },
  { key: "member", name: "member", columns: [col("id"), col("userId"), col("organizationId")], indexes: [] },
  { key: "teamMember", name: "teamMember", columns: [col("id"), col("userId"), col("teamId")], indexes: [] },
];
const TABLES = [
  `CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "email" TEXT NOT NULL, "image" TEXT, "emailVerified" INTEGER NOT NULL, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL, "role" TEXT)`,
  `CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "organizationId" TEXT NOT NULL)`,
  `CREATE TABLE "teamMember" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "teamId" TEXT NOT NULL)`,
];

/** A rewrite of the module's SQL (its DDL and its statements), for the seeds. */
type Seed = (q: string) => string;

function shard(self: number, seed: Seed) {
  const db = new DatabaseSync(":memory:");
  const cache = new Map<string, StatementSync>();
  const prepare = (q: string) => cache.get(q) ?? cache.set(q, db.prepare(q)).get(q)!;
  const sql: SqlLike = {
    exec(q, ...params) {
      const st = prepare(seed(q));
      const rows = st.columns().length ? (st.all(...(params as SQLInputValue[])) as Record<string, unknown>[]) : (st.run(...(params as SQLInputValue[])), []);
      return { toArray: () => rows };
    },
  };
  for (const s of [...TABLES, ...QUEUE_DDL, ...refsDDL(SPECS, self)]) db.exec(seed(s));
  const tx = <R>(fn: () => R): R => {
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
  const peek = (q: string, ...p: SQLInputValue[]) => prepare(q).all(...p) as Record<string, unknown>[];
  /** Empty again, as created (the rows naming U first: their triggers write into the tables cleared after them). */
  const reset = () => {
    for (const t of ["member", "teamMember", "user", QUEUE_TABLE, "_ember_auth_queue_in", "_ember_auth_refs", "_ember_auth_member_users", "_ember_auth_ref_pending", "_ember_auth_ref_tombs", "sqlite_sequence"]) {
      prepare(`DELETE FROM "${t}"`).run();
    }
    prepare(`UPDATE "_ember_auth_ref_v" SET "v" = 0`).run();
  };
  return { db, sql, tx, peek, reset };
}

/** Shards of finished runs, per seed: a run takes a pair from here (emptied) rather than creating the DDL again. */
const pools = new Map<Seed, Array<[ReturnType<typeof shard>, ReturnType<typeof shard>]>>();

interface Proc {
  name: string;
  /** The step it waits at (`A:commit`), or null once it ended. */
  at: string | null;
  resume: () => void;
  /** Resolved when the process reaches its next step or ends. */
  signal: () => void;
  out: string;
}

/** One run: two shards (empty, or with O's mark of an earlier cycle), the processes A, B and D at their first step. */
async function world(seed: Seed, prior: boolean) {
  const pool = pools.get(seed) ?? pools.set(seed, []).get(seed)!;
  const [o, h] = pool.pop() ?? [shard(O, seed), shard(H, seed)];
  const born = Date.now();
  o.reset();
  h.reset();
  h.sql.exec(`INSERT INTO "user" VALUES (?, 'U', 'u@example.com', NULL, 0, 0, 0, 'admin')`, U);
  if (prior) {
    // An earlier cycle, within the 10 minutes of retention: O's counter at 5, its mark and H's dead entry at 5.
    o.sql.exec(`UPDATE "_ember_auth_ref_v" SET "v" = 5`);
    for (const s of [o, h]) s.sql.exec(`INSERT INTO "_ember_auth_refs" ("userId", "shard", "v", "live", "at") VALUES (?, ?, 5, 0, ?)`, U, O, born);
  }
  const host = (s: typeof o, self: number, stub: (k: number) => { refAdd(m: RefAddMsg): Promise<RefAddAnswer> }) =>
    createRefs({ n: N, self, sql: s.sql, tx: s.tx, now: () => born, stub, specs: SPECS });
  const hRefs = host(h, H, () => {
    throw new Error("H calls no refAdd here");
  });
  const procs: Proc[] = [];
  const spawn = async (name: string, body: (step: (label: string) => Promise<void>, refs: Refs) => Promise<string>) => {
    let attempt = 0;
    const p: Proc = { name, at: null, resume: () => undefined, signal: () => undefined, out: "" };
    const step = (label: string) =>
      new Promise<void>((resume) => {
        p.at = `${name}:${label}`;
        p.resume = resume;
        p.signal();
      });
    // Each request's own view of the module on O, so a `refAdd` is the step of the request that sent it.
    const refs = host(o, O, () => ({
      async refAdd(m) {
        const n = ++attempt;
        await step(`refAdd#${n} at H`);
        const a = await hRefs.refAdd(m);
        await step(`answer#${n} at O`);
        return a;
      },
    }));
    procs.push(p);
    const reached = new Promise<void>((r) => (p.signal = r));
    void body(step, refs).then(
      (out) => ((p.out = out), (p.at = null), p.signal()),
      (e: unknown) => ((p.out = `refused (${e instanceof Error ? e.message : String(e)})`), (p.at = null), p.signal()),
    );
    await reached;
  };
  /** A request on O: registered unless O already references U (the router's `ensureRef`), then the row's commit. */
  const add = async (step: (l: string) => Promise<void>, refs: Refs, insert: string) => {
    await step("start");
    if (!refs.registered(U)) await refs.register(U);
    await step("commit");
    o.tx(() => o.sql.exec(insert, U));
  };
  await spawn("A", async (step, refs) => {
    await add(step, refs, `INSERT INTO "teamMember" VALUES ('ta', ?, 't')`);
    return "committed";
  });
  await spawn("B", async (step, refs) => {
    await add(step, refs, `INSERT INTO "member" VALUES ('mb', ?, 'org')`);
    await step("remove");
    o.tx(() => o.sql.exec(`DELETE FROM "member" WHERE "id" = 'mb'`));
    return "removed";
  });
  await spawn("D", async (step) => {
    await step("delete user");
    h.tx(() => h.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, U));
    return "deleted";
  });
  const oRefs = host(o, O, () => {
    throw new Error("deliveries send no refAdd");
  });
  /** One delivery of `from`'s queue for `to`: applied in one transaction there, then acknowledged. */
  const deliver = (from: typeof o, to: typeof o, target: number, refs: Refs) => {
    const rows = from.peek(`SELECT "seq", "msg" FROM "${QUEUE_TABLE}" WHERE "target" = ? ORDER BY "seq"`, target);
    to.tx(() => {
      for (const r of rows) if (!refs.apply(JSON.parse(String(r.msg)))) throw new Error(`unknown message ${String(r.msg)}`);
    });
    from.tx(() => from.sql.exec(`DELETE FROM "${QUEUE_TABLE}" WHERE "target" = ? AND "seq" <= ?`, target, Number(rows.at(-1)!.seq)));
  };
  const queued = (s: typeof o, target: number) => s.peek(`SELECT 1 FROM "${QUEUE_TABLE}" WHERE "target" = ?`, target).length > 0;
  return {
    o,
    h,
    procs,
    /** Back to the pool: only once every process ended (a complete order), within half the trigger's window. */
    release() {
      if (procs.some((p) => p.at !== null)) throw new Error("a run released before it ended");
      if (Date.now() - born >= REGISTRATION_MS / 2) throw new Error("a run outlasted half the registration window: the trigger's clock could have decided an order");
      pool.push([o, h]);
    },
    enabled(): string[] {
      return [...procs.flatMap((p) => (p.at ? [p.at] : [])), ...(queued(o, H) ? ["O→H"] : []), ...(queued(h, O) ? ["H→O"] : [])];
    },
    async run(event: string): Promise<void> {
      if (event === "O→H") return deliver(o, h, H, hRefs);
      if (event === "H→O") return deliver(h, o, O, oRefs);
      const p = procs.find((x) => x.at === event);
      if (!p) throw new Error(`${event} is not enabled`);
      const reached = new Promise<void>((r) => (p.signal = r));
      p.resume();
      await reached;
    },
    /** §6.2's invariants on the final state; the violations, empty when it holds. */
    violations(): string[] {
      const deleted = h.peek(`SELECT 1 FROM "user" WHERE "id" = ?`, U).length === 0;
      const rows = o.peek(`SELECT 'member' AS t FROM "member" WHERE "userId" = ? UNION ALL SELECT 'teamMember' FROM "teamMember" WHERE "userId" = ?`, U, U).map((r) => String(r.t));
      const copy = o.peek(`SELECT 1 FROM "_ember_auth_member_users" WHERE "id" = ?`, U).length > 0;
      const live = h.peek(`SELECT 1 FROM "_ember_auth_refs" WHERE "userId" = ? AND "shard" = ? AND "live" = 1`, U, O).length > 0;
      const pending = o.peek(`SELECT 1 FROM "_ember_auth_ref_pending" WHERE "userId" = ?`, U).length > 0;
      const out: string[] = [];
      if (deleted && pending) out.push("a registration holding a deleted user's fields on O");
      if (deleted && rows.length) out.push(`rows of a deleted user on O: ${rows.join(", ")}`);
      if (deleted && copy) out.push("the copy of a deleted user on O");
      if (!deleted && rows.length && !live) out.push(`rows on O (${rows.join(", ")}) and H lists no live reference from O`);
      if (!deleted && rows.length > 0 !== copy) out.push(copy ? "a copy on O and no row" : "rows on O and no copy");
      return out;
    },
  };
}

type Outcome = { order: string[]; violations: string[]; outs: string[] };

/** Runs `order`, then the first enabled event while any is (a complete order). */
async function runOrder(seed: Seed, order: readonly string[]): Promise<Outcome> {
  const w = await world(seed, false);
  const done: string[] = [];
  for (const e of order) await w.run(e), done.push(e);
  for (let next = w.enabled()[0]; next !== undefined; next = w.enabled()[0]) await w.run(next), done.push(next);
  const r = { order: done, violations: w.violations(), outs: w.procs.map((p) => `${p.name}: ${p.out}`) };
  w.release();
  return r;
}

/**
 * The prefixes the full walks start from (each asserted to be every enabled step there): A's and B's first steps
 * split once more, D's not (its walk is small). A walk per prefix, together every order.
 */
const SPLIT: Record<string, string[] | null> = {
  "A:start": ["A:refAdd#1 at H", "B:start", "D:delete user"],
  "B:start": ["A:start", "B:refAdd#1 at H", "D:delete user"],
  "D:delete user": null,
};
const PREFIXES = Object.entries(SPLIT).flatMap(([first, seconds]) => (seconds ? seconds.map((second) => [first, second]) : [[first]]));

class Found extends Error {}

/**
 * Every complete order that starts with `from`, depth first: the last branch of a step goes on in the run at hand,
 * each other one in a run that replays the prefix from scratch (so every run ends complete). Their count and the
 * failing ones; with `first`, it stops at the first failing order (a seed's walk: caught or not).
 */
async function explore(seed: Seed, o: { prior?: boolean; from?: readonly string[]; first?: boolean } = {}): Promise<{ orders: number; failing: Outcome[] }> {
  const prior = o.prior ?? false;
  let orders = 0;
  const failing: Outcome[] = [];
  const replay = async (prefix: readonly string[]) => {
    const w = await world(seed, prior);
    for (const e of prefix) await w.run(e);
    return w;
  };
  const walk = async (prefix: string[], w: Awaited<ReturnType<typeof world>>): Promise<void> => {
    const next = w.enabled();
    if (!next.length) {
      orders++;
      const violations = w.violations();
      if (violations.length) failing.push({ order: prefix, violations, outs: w.procs.map((p) => `${p.name}: ${p.out}`) });
      w.release();
      if (violations.length && o.first) throw new Found();
      return;
    }
    for (const [i, e] of next.entries()) {
      const run = i === next.length - 1 ? w : await replay(prefix);
      await run.run(e);
      await walk([...prefix, e], run);
    }
  };
  const from = [...(o.from ?? [])];
  await walk(from, await replay(from)).catch((e: unknown) => {
    if (!(e instanceof Found)) throw e;
  });
  return { orders, failing };
}

const none: Seed = (q) => q;
/** F1: `register` keeps an answer older than O's own last `refDel` (no check of O's mark). */
const seedF1: Seed = (q) => q.replace(`AND "live" = 0 AND "v" > ?`, `AND "live" = 0 AND "v" > ? AND 0`);
/** c5a1-2: H answers a registration whatever it holds (no `stale`). */
const seedH: Seed = (q) => q.replace(`SELECT "live" FROM "_ember_auth_refs"`, `SELECT 1 AS "live" FROM "_ember_auth_refs"`);
/** c5a1-3: a registration outlives the `refDel` and the row it let in (pending never deleted by a commit or a drop). */
const seedPending: Seed = (q) => q.replace(/DELETE FROM "_ember_auth_ref_pending" WHERE "userId" = (OLD|NEW)\."userId"; /g, "");
/** Review B m1: O's mark frozen at its first `refDel` (the `_d` trigger's upsert never updates it). */
const seedMark: Seed = (q) => q.replace(`ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at"; `, `ON CONFLICT ("userId", "shard") DO NOTHING; `);
/** Review B n1: the registration written after a `userDeleted` applied on O (no tombstone check with it). */
const seedGone: Seed = (q) => q.replace(`SELECT 1 AS "gone" FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, `SELECT 1 AS "gone" FROM "_ember_auth_ref_tombs" WHERE 0 AND "userId" = ?`);

/** The full walks' states: the seed and whether O starts with an earlier cycle's mark. */
const STATES = [
  ["an empty state", none, false],
  ["O's mark of an earlier cycle (review B m1)", none, true],
  ["an empty state, H's `stale` removed (O's check covers it: H holds a newer refDel than an answer only after O recorded it)", seedH, false],
] as const;
/** The exact count of complete orders per state and prefix: a different count is a different walk. */
const ORDERS: Record<string, Record<string, number>> = {
  "an empty state": {
    "A:start, A:refAdd#1 at H": 616,
    "A:start, B:start": 1443,
    "A:start, D:delete user": 10,
    "B:start, A:start": 1443,
    "B:start, B:refAdd#1 at H": 1280,
    "B:start, D:delete user": 10,
    "D:delete user": 20,
  },
  "O's mark of an earlier cycle (review B m1)": {
    "A:start, A:refAdd#1 at H": 616,
    "A:start, B:start": 1443,
    "A:start, D:delete user": 10,
    "B:start, A:start": 1443,
    "B:start, B:refAdd#1 at H": 1280,
    "B:start, D:delete user": 10,
    "D:delete user": 20,
  },
  "an empty state, H's `stale` removed (O's check covers it: H holds a newer refDel than an answer only after O recorded it)": {
    "A:start, A:refAdd#1 at H": 616,
    "A:start, B:start": 1443,
    "A:start, D:delete user": 10,
    "B:start, A:start": 1443,
    "B:start, B:refAdd#1 at H": 1280,
    "B:start, D:delete user": 10,
    "D:delete user": 20,
  },
};

/** The reviewer's probe (review A, F1): H answers A's `refAdd`; B adds and removes a member, its `refDel` reaches H; then A's answer reaches O. */
const PROBE = ["A:start", "A:refAdd#1 at H", "B:start", "B:refAdd#1 at H", "B:answer#1 at O", "B:commit", "B:remove", "O→H", "A:answer#1 at O"];

describe("c5a1: every order of §6.2's messages for one user and one organization shard (review A F1)", () => {
  // `register`'s 2 s deadline never fires: a request waits at its step for as long as the walk takes elsewhere.
  beforeAll(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterAll(() => vi.useRealTimers());
  it("the user is homed on H, not O", () => expect(shardOf(U, N)).toBe(H));

  it("the reviewer's probe: A's answer, older than B's refDel that H already applied, is stale; A registers again and the user's delete reaches its row", async () => {
    const r = await runOrder(none, PROBE);
    expect(r.order.slice(PROBE.length, PROBE.length + 2)).toEqual(["A:refAdd#2 at H", "A:answer#2 at O"]);
    expect(r.outs).toEqual(["A: committed", "B: removed", "D: deleted"]);
    expect(r.violations).toEqual([]);
  });

  it("seeded (F1, no check of O's last refDel): the probe leaves A's team member for a deleted user", async () => {
    const r = await runOrder(seedF1, PROBE);
    expect(r.outs).toEqual(["A: committed", "B: removed", "D: deleted"]);
    expect(r.violations).toEqual(["rows of a deleted user on O: teamMember", "the copy of a deleted user on O"]);
  });

  it("the full walks' prefixes are every enabled step where they split: together they cover every order", async () => {
    for (const prior of [false, true]) {
      expect((await world(none, prior)).enabled()).toEqual(Object.keys(SPLIT));
      for (const [first, seconds] of Object.entries(SPLIT)) {
        if (!seconds) continue;
        const w = await world(none, prior);
        await w.run(first);
        expect(w.enabled(), first).toEqual(seconds);
      }
    }
  });

  // The full walks, one `it` per state and prefix (each well within the test's time budget, every order kept), each
  // pinned to its exact count of complete orders (`ORDERS`); the table itself is checked on its own, below.
  for (const [state, seed, prior] of STATES) {
    for (const from of PREFIXES) {
      it(`every order from ${state} starting with ${from.join(", ")} holds the invariants (${ORDERS[state]![from.join(", ")]} orders)`, async () => {
        const t0 = performance.now();
        const { orders, failing } = await explore(seed, { prior, from });
        console.log(`c5a1 orders from ${state}, ${from.join(", ")}: ${orders} complete orders in ${Math.round(performance.now() - t0)} ms`);
        expect(failing.slice(0, 3)).toEqual([]);
        expect(orders).toBe(ORDERS[state]![from.join(", ")]);
      });
    }
  }

  it("the pinned counts: per state, one per prefix of the partition, summing to every complete order (4,822)", () => {
    for (const [state] of STATES) {
      expect(Object.keys(ORDERS[state]!), state).toEqual(PREFIXES.map((f) => f.join(", ")));
      expect(Object.values(ORDERS[state]!).reduce((a, b) => a + b, 0), state).toBe(4822);
    }
    expect(Object.keys(ORDERS)).toEqual(STATES.map(([state]) => state));
  });

  // Each seed walks until its first failing order (caught), from the state that shows it.
  for (const [name, seed, prior] of [
    ["F1 (no check of O's last refDel)", seedF1, false],
    ["c5a1-3 (a registration outlives the refDel)", seedPending, false],
    ["c5a1-2 (the registration before it: H's `stale` and O's check both gone)", (q: string) => seedF1(seedH(q)), false],
    ["review B m1 (O's mark frozen at its first refDel), from an earlier cycle's mark", seedMark, true],
    ["review B n1 (a registration written after userDeleted)", seedGone, false],
  ] as const) {
    it(`seeded (${name}): caught by an order`, async () => {
      const t0 = performance.now();
      const { orders, failing } = await explore(seed, { prior, first: true });
      console.log(`c5a1 orders, seed ${name}: caught at order ${orders} in ${Math.round(performance.now() - t0)} ms: ${JSON.stringify(failing[0] ?? null)}`);
      expect(failing).toHaveLength(1);
    });
  }
});
