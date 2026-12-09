/**
 * #217 c5a1 (docs/design/auth-sharding.md §6.2, review A F1): every order of §6.2's messages for one user U homed on H
 * and one organization shard O, run against `refs.ts` itself (its triggers and its `register`/`refAdd`/`apply`) on two
 * `node:sqlite` databases, with every step scheduled explicitly (no timer, no clock: each process runs to its next
 * yield point and stops there until the driver picks it).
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
 * Every complete order is run (a depth-first walk that replays each prefix from scratch), and each ends in a state
 * checked against §6.2's invariants: no row and no copy on O for a deleted user; no row on O without a live reference
 * on H; a copy on O exactly when a row names U there. The reviewer's probe is one of these orders, also run by name.
 * Seeds: the code before each of c5a1-2, c5a1-3 and F1 (its SQL rewritten), each failing some orders.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SqlLike, TableSpec } from "../../src/ddl.ts";
import { shardOf, tag } from "../../src/routing.ts";
import { QUEUE_DDL, QUEUE_TABLE } from "../../src/shards/queues.ts";
import { createRefs, refsDDL, type RefAddAnswer, type RefAddMsg, type Refs } from "../../src/shards/refs.ts";

const O = 0;
const H = 1;
const N = 2;
const U = tag(H) + "u".repeat(29);
const NOW = Date.now();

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

/** One run: two shards, the processes A, B and D, all at their first step. */
async function world(seed: Seed) {
  const pool = pools.get(seed) ?? pools.set(seed, []).get(seed)!;
  const [o, h] = pool.pop() ?? [shard(O, seed), shard(H, seed)];
  o.reset();
  h.reset();
  h.sql.exec(`INSERT INTO "user" VALUES (?, 'U', 'u@example.com', NULL, 0, 0, 0, 'admin')`, U);
  const host = (s: typeof o, self: number, stub: (k: number) => { refAdd(m: RefAddMsg): Promise<RefAddAnswer> }) =>
    createRefs({ n: N, self, sql: s.sql, tx: s.tx, now: () => NOW, stub, specs: SPECS });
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
    /** Back to the pool: only once every process ended (a complete order). */
    release() {
      if (procs.some((p) => p.at !== null)) throw new Error("a run released before it ended");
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
      const out: string[] = [];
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
  const w = await world(seed);
  const done: string[] = [];
  for (const e of order) await w.run(e), done.push(e);
  for (let next = w.enabled()[0]; next !== undefined; next = w.enabled()[0]) await w.run(next), done.push(next);
  const r = { order: done, violations: w.violations(), outs: w.procs.map((p) => `${p.name}: ${p.out}`) };
  w.release();
  return r;
}

/**
 * Every complete order, depth first: the last branch of a step goes on in the run at hand, each other one in a run
 * that replays the prefix from scratch (so every run ends complete). Their count and the failing ones.
 */
async function explore(seed: Seed): Promise<{ orders: number; failing: Outcome[] }> {
  let orders = 0;
  const failing: Outcome[] = [];
  const replay = async (prefix: readonly string[]) => {
    const w = await world(seed);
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
      return;
    }
    for (const [i, e] of next.entries()) {
      const run = i === next.length - 1 ? w : await replay(prefix);
      await run.run(e);
      await walk([...prefix, e], run);
    }
  };
  await walk([], await world(seed));
  return { orders, failing };
}

const none: Seed = (q) => q;
/** F1: `register` keeps an answer older than O's own last `refDel` (no check of O's mark). */
const seedF1: Seed = (q) => q.replace(`AND "live" = 0 AND "v" > ?`, `AND "live" = 0 AND "v" > ? AND 0`);
/** c5a1-2: H answers a registration whatever it holds (no `stale`). */
const seedH: Seed = (q) => q.replace(`SELECT "live" FROM "_ember_auth_refs"`, `SELECT 1 AS "live" FROM "_ember_auth_refs"`);
/** c5a1-3: a registration outlives the `refDel` and the row it let in (pending never deleted by a commit or a drop). */
const seedPending: Seed = (q) => q.replace(/DELETE FROM "_ember_auth_ref_pending" WHERE "userId" = (OLD|NEW)\."userId"; /g, "");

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

  it("every order holds the invariants (count and time in the test's output)", async () => {
    const t0 = performance.now();
    const { orders, failing } = await explore(none);
    console.log(`c5a1 orders: ${orders} complete orders in ${Math.round(performance.now() - t0)} ms`);
    expect(failing.slice(0, 3)).toEqual([]);
    expect(orders).toBeGreaterThan(1000);
  });

  it("seeded, each caught by some orders: F1; c5a1-3; c5a1-2 (the registration before it: H's `stale` and O's check both gone)", async () => {
    const counts: Record<string, number> = {};
    for (const [name, seed] of [
      ["F1", seedF1],
      ["c5a1-3", seedPending],
      ["c5a1-2", (q: string) => seedF1(seedH(q))],
      ["H's stale alone", seedH],
    ] as const) {
      const { orders, failing } = await explore(seed);
      counts[name] = failing.length;
      console.log(`c5a1 orders, seed ${name}: ${failing.length} of ${orders} orders fail; first: ${JSON.stringify(failing[0] ?? null)}`);
    }
    expect(counts.F1).toBeGreaterThan(0);
    expect(counts["c5a1-3"]).toBeGreaterThan(0);
    expect(counts["c5a1-2"]).toBeGreaterThan(0);
    // O's check covers H's `stale` too: H holds a newer `refDel` than an answer only after O recorded it.
    expect(counts["H's stale alone"]).toBe(0);
  });
});
