/**
 * The order walk of §6.2's and §6.3's messages for one user U homed on H and one organization shard O (#217 c5a1, c5a2),
 * shared by `shard-refs-orders.test.ts` (c5a1: A, B and D) and `shard-refs-feed-orders.test.ts` (c5a2: with P, a
 * profile update). It runs `refs.ts` itself (its triggers and its `register`/`refAdd`/`apply`) on two `node:sqlite`
 * databases, every step scheduled explicitly (no timer: each process runs to its next yield point and stops there until
 * the driver picks it). Each run reads the clock once, as it starts, for every `now` of its shards; the commit
 * trigger's 60 s window reads SQLite's own clock, so a run that lasted 30 s fails the walk rather than let the window
 * decide an order (review B m2).
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { SqlLike, TableSpec } from "../../src/ddl.ts";
import { shardOf, tag } from "../../src/routing.ts";
import { QUEUE_DDL, QUEUE_TABLE } from "../../src/shards/queues.ts";
import { contents, noted, WALK_FULL, walkOrders, type Known, type OrderRun, type Running } from "../order-walk.ts";
import { createRefs, refsDDL, REGISTRATION_MS, type RefAddAnswer, type RefAddMsg, type Refs } from "../../src/shards/refs.ts";

export const O = 0;
export const H = 1;
const N = 2;
export const U = tag(H) + "u".repeat(29);
/** With `local`: the user homed on O itself (H = O), registered there without an RPC (#217 c5a2, Mira r4898984234). */
export const UL = tag(O) + "l".repeat(29);

const col = (field: string, sqlType: "TEXT" | "INTEGER" = "TEXT") => ({ field, name: field, sqlType, notNull: field !== "image", unique: false });
const SPECS: TableSpec[] = [
  { key: "user", name: "user", columns: ["id", "name", "email", "image"].map((f) => col(f)).concat(["emailVerified", "createdAt", "updatedAt"].map((f) => col(f, "INTEGER"))), indexes: [] },
  { key: "member", name: "member", columns: [col("id"), col("userId"), col("organizationId")], indexes: [] },
  { key: "teamMember", name: "teamMember", columns: [col("id"), col("userId"), col("teamId")], indexes: [] },
];
/** D-94's `rep` (#217 c5b2, review A m3): the replica spec's user columns, an app field (`role`) among them. */
const REP = ["name", "email", "role"];
const TABLES = [
  `CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "email" TEXT NOT NULL, "image" TEXT, "emailVerified" INTEGER NOT NULL, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL, "role" TEXT)`,
  `CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "organizationId" TEXT NOT NULL)`,
  `CREATE TABLE "teamMember" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "teamId" TEXT NOT NULL)`,
];

/** A rewrite of the module's SQL (its DDL and its statements), for the seeds. */
export type Seed = (q: string) => string;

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
  for (const s of [...TABLES, ...QUEUE_DDL, ...refsDDL(SPECS, self, REP)]) db.exec(seed(s));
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
    for (const t of ["member", "teamMember", "user", QUEUE_TABLE, "_ember_auth_queue_in", "_ember_auth_refs", "_ember_auth_member_users", "_ember_auth_ref_pending", "_ember_auth_ref_tombs", "_ember_auth_ref_inflight", "_ember_auth_user_meta", "sqlite_sequence"]) {
      prepare(`DELETE FROM "${t}"`).run();
    }
    prepare(`UPDATE "_ember_auth_ref_v" SET "v" = 0`).run();
  };
  const tables = peek(`SELECT "name" FROM sqlite_master WHERE "type" = 'table'`).map((r) => String(r.name));
  /** All it holds, for the walk's states: every time in it is this run's (`born` or later). */
  const dump = (born: number) => contents((t) => peek(`SELECT * FROM "${t}"`), tables, { from: born - 1 });
  return { db, sql, tx, peek, reset, dump };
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
  /** Everything the process was given since it began (rows, answers): with `at`, all its locals can hold. */
  given: unknown[];
}

/**
 * The walk's options: `update` adds **P**, a profile update of U on H, and `noDelete` leaves D out, so that every order
 * ends with U alive and its copy's convergence is checked (#217 c5a2).
 */
export interface WalkOptions {
  update?: boolean;
  noDelete?: boolean;
  /** U homed on O (H = O): its registrations are O's own, written with no RPC, and P's update reaches them in place. */
  local?: boolean;
}

/**
 * One run: two shards (empty, or with O's mark of an earlier cycle), the processes A, B and D (P with `update`, no D
 * with `noDelete`) at their first step.
 */
export async function world(seed: Seed, prior: boolean, opts: WalkOptions = {}) {
  const pool = pools.get(seed) ?? pools.set(seed, []).get(seed)!;
  const pair = pool.pop() ?? [shard(O, seed), shard(H, seed)];
  const run: Running = { given: null, over: false };
  const [o, h] = pair.map((s) => ({ ...s, sql: noted(s.sql, run) })) as typeof pair;
  const born = Date.now();
  // The user's home: H, or O itself with `local`.
  const home = opts.local ? o : h;
  const u = opts.local ? UL : U;
  o.reset();
  h.reset();
  home.sql.exec(`INSERT INTO "user" VALUES (?, 'U', 'u@example.com', NULL, 0, 0, 0, 'admin')`, u);
  if (prior) {
    // An earlier cycle, within the 10 minutes of retention: O's counter at 5, its mark and H's dead entry at 5.
    o.sql.exec(`UPDATE "_ember_auth_ref_v" SET "v" = 5`);
    for (const s of [o, h]) s.sql.exec(`INSERT INTO "_ember_auth_refs" ("userId", "shard", "v", "live", "at") VALUES (?, ?, 5, 0, ?)`, u, O, born);
  }
  const host = (s: typeof o, self: number, stub: (k: number) => { refAdd(m: RefAddMsg): Promise<RefAddAnswer> }) =>
    createRefs({ n: N, self, sql: s.sql, tx: s.tx, now: () => born, stub: (k) => ({ ...stub(k), repState: () => Promise.reject(new Error("the walk asks no home")) }), specs: SPECS, rep: REP });
  const hRefs = host(h, H, () => {
    throw new Error("H calls no refAdd here");
  });
  const procs: Proc[] = [];
  const spawn = async (name: string, body: (step: (label: string) => Promise<void>, refs: Refs) => Promise<string>) => {
    let attempt = 0;
    const p: Proc = { name, at: null, resume: () => undefined, signal: () => undefined, out: "", given: [] };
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
        p.given.push(a);
        await step(`answer#${n} at O`);
        return a;
      },
    }));
    procs.push(p);
    const reached = new Promise<void>((r) => (p.signal = r));
    run.given = p.given;
    void body(step, refs).then(
      (out) => ((p.out = out), (p.at = null), p.signal()),
      (e: unknown) => ((p.out = `refused (${e instanceof Error ? e.message : String(e)})`), (p.at = null), p.signal()),
    );
    await reached;
    run.given = null;
  };
  /** A request on O: registered unless O already references U (the router's `ensureRef`), then the row's commit. */
  const add = async (step: (l: string) => Promise<void>, refs: Refs, insert: string) => {
    await step("start");
    if (!refs.registered(u)) await refs.register(u);
    await step("commit");
    o.tx(() => o.sql.exec(insert, u));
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
  if (opts.update) {
    await spawn("P", async (step) => {
      await step("update user");
      home.tx(() => home.sql.exec(`UPDATE "user" SET "name" = 'U2', "updatedAt" = 1 WHERE "id" = ?`, u));
      return "updated";
    });
  }
  if (!opts.noDelete) {
    await spawn("D", async (step) => {
      await step("delete user");
      home.tx(() => home.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, u));
      return "deleted";
    });
  }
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
  /** #217 c5a2, after every step: O's newest row of U (copy or registration) never goes back by `uver`; no queued row on H carries a deleted user's fields. */
  const stepViolations: string[] = [];
  let newest: number | null = null;
  const checkStep = (event: string) => {
    const vs = o.peek(`SELECT "uver" FROM "_ember_auth_member_users" WHERE "id" = ? UNION ALL SELECT "uver" FROM "_ember_auth_ref_pending" WHERE "userId" = ?`, u, u).map((r) => Number(r.uver));
    const cur = vs.length ? Math.max(...vs) : null;
    if (cur !== null && newest !== null && cur < newest) stepViolations.push(`${event}: O's row of U went back from uver ${newest} to ${cur}`);
    newest = cur;
    const gone = home.peek(`SELECT 1 FROM "user" WHERE "id" = ?`, u).length === 0;
    if (gone && home.peek(`SELECT 1 FROM "${QUEUE_TABLE}" WHERE json_extract("msg", '$.row') IS NOT NULL`).length) stepViolations.push(`${event}: a deleted user's fields queued on H`);
  };
  return {
    o,
    h,
    procs,
    /**
     * All that a later step or check reads: both shards, where each process waits and what it was given, and what
     * `checkStep` remembers. The rows' times are left out: they are compared with the 60 s registration window only,
     * and `release` refuses a run that lasted half of it.
     */
    state: () => (stepViolations.length ? null : JSON.stringify([o.dump(born), h.dump(born), procs.map((p) => (p.at ? [p.at, p.given] : p.name)), newest])),
    /** Back to the pool, within half the trigger's window. A process that still waits can touch its shards no more. */
    release() {
      run.over = true;
      if (Date.now() - born >= REGISTRATION_MS / 2) throw new Error("a run outlasted half the registration window: the trigger's clock could have decided an order");
      pool.push(pair);
    },
    enabled(): string[] {
      return [...procs.flatMap((p) => (p.at ? [p.at] : [])), ...(queued(o, H) ? ["O→H"] : []), ...(queued(h, O) ? ["H→O"] : [])];
    },
    async run(event: string): Promise<void> {
      if (event === "O→H") deliver(o, h, H, hRefs);
      else if (event === "H→O") deliver(h, o, O, oRefs);
      else {
        const p = procs.find((x) => x.at === event);
        if (!p) throw new Error(`${event} is not enabled`);
        const reached = new Promise<void>((r) => (p.signal = r));
        run.given = p.given;
        p.resume();
        await reached;
        run.given = null;
      }
      checkStep(event);
    },
    /** §6.2's invariants on the final state; the violations, empty when it holds. */
    violations(): string[] {
      const deleted = home.peek(`SELECT 1 FROM "user" WHERE "id" = ?`, u).length === 0;
      const rows = o.peek(`SELECT 'member' AS t FROM "member" WHERE "userId" = ? UNION ALL SELECT 'teamMember' FROM "teamMember" WHERE "userId" = ?`, u, u).map((r) => String(r.t));
      const copy = o.peek(`SELECT 1 FROM "_ember_auth_member_users" WHERE "id" = ?`, u).length > 0;
      const live = home.peek(`SELECT 1 FROM "_ember_auth_refs" WHERE "userId" = ? AND "shard" = ? AND "live" = 1`, u, O).length > 0;
      const pending = o.peek(`SELECT 1 FROM "_ember_auth_ref_pending" WHERE "userId" = ?`, u).length > 0;
      const inflight = o.peek(`SELECT "row" FROM "_ember_auth_ref_inflight"`);
      const out: string[] = [...stepViolations];
      if (deleted && pending) out.push("a registration holding a deleted user's fields on O");
      // #217 c5a2: every request cleared its registration in flight (at its answer, or by userDeleted).
      if (inflight.length) out.push(`registrations in flight left on O: ${inflight.length}`);
      // #217 c5a2: the copy converged on H's row and uver.
      const c = o.peek(`SELECT "row", "uver", "rep" FROM "_ember_auth_member_users" WHERE "id" = ?`, u)[0];
      if (!deleted && c) {
        const m = home.peek(`SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, u)[0];
        const row = home.peek(`SELECT "id", "name", "email", "image", "emailVerified", "createdAt", "updatedAt" FROM "user" WHERE "id" = ?`, u)[0];
        if (Number(c.uver) !== Number(m?.uver) || String(c.row) !== JSON.stringify(row)) out.push(`O's copy at uver ${String(c.uver)} (${String(c.row)}), H at ${String(m?.uver)} (${JSON.stringify(row)})`);
        // D-94: and its `rep` on H's spec fields at that uver.
        const want = home.peek(`SELECT "name", "email", "role" FROM "user" WHERE "id" = ?`, u)[0];
        const got = typeof c.rep === "string" ? (JSON.parse(c.rep) as Record<string, unknown>) : null;
        if (JSON.stringify(REP.map((k) => got?.[k])) !== JSON.stringify(REP.map((k) => want?.[k])) || Object.keys(got ?? {}).length !== REP.length) out.push(`O's copy's rep ${String(c.rep)}, H's fields ${JSON.stringify(want)}`);
      }
      if (deleted && rows.length) out.push(`rows of a deleted user on O: ${rows.join(", ")}`);
      if (deleted && copy) out.push("the copy of a deleted user on O");
      if (!deleted && rows.length && !live) out.push(`rows on O (${rows.join(", ")}) and H lists no live reference from O`);
      if (!deleted && rows.length > 0 !== copy) out.push(copy ? "a copy on O and no row" : "rows on O and no copy");
      return out;
    },
  };
}

export type Outcome = { order: string[]; violations: string[]; outs: string[] };

/** Runs `order`, then the first enabled event while any is (a complete order). */
export async function runOrder(seed: Seed, order: readonly string[], opts: WalkOptions = {}): Promise<Outcome> {
  const w = await world(seed, false, opts);
  const done: string[] = [];
  for (const e of order) await w.run(e), done.push(e);
  for (let next = w.enabled()[0]; next !== undefined; next = w.enabled()[0]) await w.run(next), done.push(next);
  const r = { order: done, violations: w.violations(), outs: w.procs.map((p) => `${p.name}: ${p.out}`) };
  w.release();
  return r;
}

/** The states met, per walk (its seed, its start and its options): the tests of one walk's parts share them. */
const known = new Map<Seed, Map<string, Known>>();
function knownOf(seed: Seed, walk: string): Known {
  const walks = known.get(seed) ?? known.set(seed, new Map()).get(seed)!;
  return walks.get(walk) ?? walks.set(walk, new Map()).get(walk)!;
}

/** Opens the runs of one walk, for `order-walk.ts`. */
export const runs = (seed: Seed, prior: boolean, opts?: WalkOptions) => async (): Promise<OrderRun<Outcome>> => {
  const w = await world(seed, prior, opts);
  return {
    ...w,
    end(order) {
      const violations = w.violations();
      return violations.length ? { order, violations, outs: w.procs.map((p) => `${p.name}: ${p.out}`) } : null;
    },
  };
};

/**
 * Every complete order that starts with `from`, depth first (`order-walk.ts`): their count and the failing ones; with
 * `first`, it stops at the first failing order (a seed's walk: caught or not). `merge: false` walks each order in full.
 */
export async function explore(seed: Seed, o: { prior?: boolean; from?: readonly string[]; first?: boolean; opts?: WalkOptions; merge?: boolean } = {}): Promise<{ orders: number; failing: Outcome[] }> {
  const prior = o.prior ?? false;
  const { orders, failing } = await walkOrders({
    open: runs(seed, prior, o.opts),
    from: o.from,
    first: o.first,
    known: o.merge === false || WALK_FULL ? null : knownOf(seed, JSON.stringify([prior, o.opts])),
  });
  return { orders, failing };
}
