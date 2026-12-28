/**
 * The order walk of profile sync to app shards at N = 2 Auth shards (#217 c5c, docs/design/auth-sharding.md §5.2), shared
 * by `orders.test.ts`. It runs the code itself on `node:sqlite`: H's triggers (`refs.ts`: `uver`, the meta
 * tombstone), the consistent read (`app-sync.ts`), the sending side (`auth-sync-out.ts`: `recordSync`, `drainTargets`
 * over the real `_ember_outbox`) and the app shard's inbox (`auth-inbox.ts`), every step scheduled explicitly: no timer,
 * a virtual clock, each process stopped at its next yield point until the driver picks it.
 *
 * - Before the walk both users exist on their homes and `app:x` applied them (uver 1). **U** (homed on `home`) is then
 *   written as `script` says (a profile update, a move to `app:y`, its delete); each write's after-hook (Better Auth's
 *   `databaseHooks.*.after`) is a step of its own, enabled once its write committed, so it may run after a later write
 *   (the race the consistent read closes). With `v`, **V**, homed on the other Auth shard, is updated once.
 * - **Sends**: `send A<k>` is one pass of Auth shard k's `drainTargets` (it reads every due target's rows); each target's
 *   delivery is then a step of its own (`A<k>→<target>`: recorded at the app shard and acknowledged, or `!`: recorded and
 *   its acknowledgement lost, at most `lost` times), so writes and hooks run between the read and the delivery.
 * - **Apply**: `apply <target>` is one inbox turn of that app shard (`Shard.authInboxTurn`, as the shard runs it): per due
 *   user, `inboxPick`, the app's `internal.users.sync` and `inboxApplied` in one transaction, or `inboxFailed`; a late
 *   row's reconcile waits at `reconcile <target>` for the home's answer (read at H when asked).
 * - Options: `throws` (U's subscriber on `app:x` throws that many times), `lost` (acknowledgements that may be lost),
 *   `late` (a step `jump` moves the clock 8 days, once).
 *
 * After every step: an app shard's `uver` of a user never goes back (I1); its copy is H's row at that very `uver`, or
 * absent once the delete applied (I2); a row of a user that is not failing is due (I6), and an apply turn that ran to
 * its end left none due (I6': no head-of-line across users); an apply that succeeded leaves none of the rows it saw
 * (I7, newest first); a sending pass sends every target whose head is due (I8, never held behind another target); a
 * non-empty inbox has a due time (the alarm candidate); the app sees N = 1's events, a `create` only of a user it does
 * not hold and an `update` only of one it does (I10). A run that broke one ends at that step.
 * When nothing is enabled the run is finished deterministically (the clock moved to the next due time, every delivery
 * acknowledged, up to 40 rounds) and must converge: each app shard holds the state of the last row sent to it (I9).
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { SqlDriver } from "@freecorps/ember-server";
import type { TableSpec } from "../../src/ddl.ts";
import { shardOf, tag } from "../../src/routing.ts";
import { createAppSync, type AppSyncShard, type SyncRead } from "../../src/shards/app-sync.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { refsDDL } from "../../src/shards/refs.ts";
import { INBOX_DDL, inboxApplied, inboxDueUsers, inboxFailed, inboxNextAt, inboxPick, inboxReconciled, inboxRecord, type InboxDelivery, type InboxRow } from "../../../runtime/src/auth-inbox.ts";
import { contents, noted, WALK_FULL, walkOrders, type Known, type OrderRun, type Running } from "../order-walk.ts";
import { drainTargets, outboxDDL, recordSync, SYNC_OUT_DDL } from "../../../runtime/src/auth-sync-out.ts";

export const N = 2;
export const FN = "internal.users.sync";
export const X = "app:x";
export const Y = "app:y";
export const DAY = 86_400_000;
/** Every backoff of the walk (sender and inbox): one "tick". */
export const DELAY = 1_000;
const T0 = 1_700_000_000_000;

const col = (field: string, sqlType: "TEXT" | "INTEGER" = "TEXT") => ({ field, name: field, sqlType, notNull: field !== "image", unique: false });
export const FIELDS = ["id", "name", "email", "team", "image", "createdAt"] as const;
export const SPECS: TableSpec[] = [
  { key: "user", name: "user", columns: FIELDS.map((f) => col(f, f === "createdAt" ? "INTEGER" : "TEXT")), indexes: [] },
  { key: "member", name: "member", columns: [col("id"), col("userId"), col("organizationId")], indexes: [] },
  { key: "teamMember", name: "teamMember", columns: [col("id"), col("userId"), col("teamId")], indexes: [] },
];
export const TABLES = [
  `CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "email" TEXT NOT NULL, "team" TEXT NOT NULL, "image" TEXT, "createdAt" INTEGER NOT NULL)`,
  `CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "organizationId" TEXT NOT NULL)`,
  `CREATE TABLE "teamMember" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "teamId" TEXT NOT NULL)`,
];
export const APP_TABLES = [`CREATE TABLE "app_users" ("id" TEXT PRIMARY KEY, "row" TEXT NOT NULL)`];

/**
 * A seeded bug: `sql` rewrites the modules' statements; `splitRead` reads the user row and its `uver` across a yield
 * (the hook's pairing without the consistent read); `splitRecord` records an inbox delivery's mark in a transaction of
 * its own, before its rows (`hw` moved apart from the insert, with a crash between).
 */
export interface Seed {
  sql?: (q: string) => string;
  splitRead?: boolean;
  splitRecord?: boolean;
}

export type Db = ReturnType<typeof open>;
/** One `node:sqlite` database with `ddl`, every statement of the modules under test rewritten by `seed.sql`. */
export function open(seed: Seed, ddl: readonly string[]) {
  const db = new DatabaseSync(":memory:");
  const rewrite = seed.sql ?? ((q: string) => q);
  const cache = new Map<string, StatementSync>();
  const prepare = (q: string) => {
    const k = rewrite(q);
    return cache.get(k) ?? cache.set(k, db.prepare(k)).get(k)!;
  };
  const exec = (q: string, ...p: unknown[]) => {
    const st = prepare(q);
    const rows = st.columns().length ? (st.all(...(p as SQLInputValue[])) as Record<string, unknown>[]) : (st.run(...(p as SQLInputValue[])), []);
    return { rows, rowsRead: 0, rowsWritten: 0, toArray: () => rows };
  };
  for (const s of ddl) db.exec(rewrite(s));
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
  const own = new Map<string, StatementSync>();
  /** The walk's own reads: a seed never rewrites them. */
  const peek = (q: string, ...p: unknown[]) => (own.get(q) ?? own.set(q, db.prepare(q)).get(q)!).all(...(p as SQLInputValue[])) as Record<string, unknown>[];
  const tables = peek(`SELECT "name" FROM sqlite_master WHERE type = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" <> '_ember_auth_ref_v'`).map((r) => String(r.name));
  const has = (name: string) => peek(`SELECT 1 FROM sqlite_master WHERE "name" = ?`, name).length > 0;
  const counter = has("_ember_auth_ref_v");
  const sequence = has("sqlite_sequence");
  const reset = () => {
    // The users first: their triggers write into tables cleared after them.
    for (const t of [...tables.filter((t) => t === "user"), ...tables.filter((t) => t !== "user")]) db.exec(`DELETE FROM "${t}"`);
    if (sequence) db.exec(`DELETE FROM sqlite_sequence`);
    if (counter) db.exec(`UPDATE "_ember_auth_ref_v" SET "v" = 0`);
  };
  const all = [...tables, ...(sequence ? ["sqlite_sequence"] : []), ...(counter ? ["_ember_auth_ref_v"] : [])];
  /** All it holds, for the walk's states; the only real times in it are the triggers' (`born` or later). */
  const dump = (born: number) => contents((t) => peek(`SELECT * FROM "${t}"`), all, { from: born - 1 });
  return { db, sql: { exec }, driver: { exec } as unknown as Pick<SqlDriver, "exec">, tx, peek, reset, dump };
}

/** U's writes on its home: a profile update (`name`), a move to `app:y` (`team`, the per-user `shard` function), its delete. */
export type Write = "name" | "team" | "delete";

export interface WalkOptions {
  /** U's home Auth shard (V is homed on the other one). */
  home: 0 | 1;
  /** U's writes, in order, each with its after-hook. */
  script: readonly Write[];
  /** V is updated once (with its hook), on its own home. */
  v?: boolean;
  /** Acknowledgements the walk may lose (default 0). */
  lost?: number;
  /** U's subscriber on `app:x` throws this many times. */
  throws?: number;
  /** A step `jump` moves the clock past `LATE_MS`, once: the rows sent before are late at the app shard. */
  late?: boolean;
}

const pools = new Map<string, Array<{ auth: Db[]; apps: Record<string, Db> }>>();
const keyOf = (seed: Seed) => `${String(seed.sql)}|${seed.splitRead}|${seed.splitRecord}`;
const settle = () => new Promise<void>((r) => setImmediate(r));

const userId = (home: number, c: string) => tag(home) + c.repeat(29);

export async function world(seed: Seed, o: WalkOptions) {
  const pool = pools.get(keyOf(seed)) ?? pools.set(keyOf(seed), []).get(keyOf(seed))!;
  const dbs = pool.pop() ?? {
    auth: [0, 1].map((k) => open(seed, [...TABLES, ...QUEUE_DDL, ...refsDDL(SPECS, k), outboxDDL("_ember_outbox"), SYNC_OUT_DDL])),
    apps: { [X]: open(seed, [...INBOX_DDL, ...APP_TABLES]), [Y]: open(seed, [...INBOX_DDL, ...APP_TABLES]) },
  };
  for (const d of [...dbs.auth, ...Object.values(dbs.apps)]) d.reset();
  const run: Running = { given: null, over: false };
  const seen = (d: Db): Db => ({ ...d, sql: noted(d.sql, run), driver: noted(d.driver, run) });
  const auth = dbs.auth.map(seen);
  const apps = Object.fromEntries(Object.entries(dbs.apps).map(([t, d]) => [t, seen(d)]));
  const U = userId(o.home, "u");
  const V = userId(1 - o.home, "v");
  if (shardOf(U, N) !== o.home || shardOf(V, N) !== 1 - o.home) throw new Error("the walk's ids are not homed as meant");
  const born = Date.now();
  let now = T0;
  let lostLeft = o.lost ?? 0;
  let throwsLeft = 0;
  let jumped = false;
  const violations: string[] = [];
  const counts = { applied: 0, failed: 0, reconciled: 0, delivered: 0, lostAcks: 0 };

  const shards: AppSyncShard[] = [0, 1].map((k) => createAppSync({ sql: auth[k]!.sql, specs: SPECS, hidden: () => new Set(), self: k, n: N }));
  /** The seeded read: the row, a yield, then `uver` (any write may commit between). */
  const splitRead = async (k: number, id: string, pause: (held: unknown) => Promise<void>): Promise<SyncRead> => {
    const row = auth[k]!.peek(`SELECT ${FIELDS.map((f) => `"${f}"`).join(", ")} FROM "user" WHERE "id" = ?`, id)[0];
    await pause(row);
    const m = auth[k]!.peek(`SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, id)[0];
    const uver = m ? Number(m.uver) : null;
    return row ? { user: { ...row } as Record<string, unknown> & { id: string }, uver: uver ?? 0 } : { deleted: true, uver };
  };

  /** Per user, H's row at each `uver` (null: deleted), recorded by the walk as each write commits. */
  const history = new Map<string, Map<number, Record<string, unknown> | null>>();
  const snap = (k: number, id: string) => {
    const m = auth[k]!.peek(`SELECT "uver", "deleted" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, id)[0]!;
    const row = auth[k]!.peek(`SELECT ${FIELDS.map((f) => `"${f}"`).join(", ")} FROM "user" WHERE "id" = ?`, id)[0] ?? null;
    (history.get(id) ?? history.set(id, new Map()).get(id)!).set(Number(m.uver), row ? { ...row } : null);
  };
  /**
   * Per target, per user: the last row recorded for it (its `uver`, and whether it is the delete). (Today the rows of the
   * databases and `history` imply it wherever two runs meet; it is in `state()` since `finish` reads it.)
   */
  const lastSent = new Map<string, Map<string, { uver: number; deleted: boolean }>>();
  const noteSent = (k: number) => {
    const r = auth[k]!.peek(`SELECT "shard", "args" FROM "_ember_outbox" ORDER BY "seq" DESC LIMIT 1`)[0]!;
    const a = JSON.parse(String(r.args)) as { uver: number; event: string; user: { id: string } };
    (lastSent.get(String(r.shard)) ?? lastSent.set(String(r.shard), new Map()).get(String(r.shard))!).set(a.user.id, { uver: a.uver, deleted: a.event === "delete" });
  };
  const write = (k: number, id: string, q: string, ...p: unknown[]) => {
    auth[k]!.tx(() => auth[k]!.sql.exec(q, ...p));
    snap(k, id);
  };
  const plain = (u: Record<string, unknown>) => u as Record<string, unknown> & { id: string };
  const target = (u: Record<string, unknown>) => `app:${String(u.team)}`;
  /** The hook (or its seeded split read): the outbox row in one transaction, as `onUserChange` writes it. */
  const hook = async (k: number, id: string, event: "create" | "update" | "delete", old: Record<string, unknown>, label: string, pause: (held: unknown) => Promise<void>) => {
    const pending = seed.splitRead ? await splitRead(k, id, pause) : null;
    const s: AppSyncShard = pending ? { ...shards[k]!, read: () => pending } : shards[k]!;
    const sent = auth[k]!.tx(() => recordSync(auth[k]!.sql, s, { id, event, old, key: `${label}:${id}`, fn: FN, now, plain, target }));
    if (sent) noteSent(k);
  };

  // ---- processes: each step is a waiter, resumed by its event (with the choice for `!`). `held`: what its process read
  // or was given before the step and may still use after it (part of the run's state).
  const waiting = new Map<string, { resume: (choice: string) => void; held: unknown; given: unknown[] | null }>();
  const wait = (label: string, held: unknown = null) => new Promise<string>((resume) => waiting.set(label, { resume, held, given: run.given }));
  const errors: string[] = [];
  const spawn = (body: () => Promise<void>) => void body().catch((e: unknown) => errors.push(e instanceof Error ? e.stack ?? e.message : String(e)));

  // U's writes and their hooks; V's update and its hook.
  spawn(async () => {
    for (const [i, w] of o.script.entries()) {
      const n = i + 1;
      await wait(`U:w${n}`);
      const old = auth[o.home]!.peek(`SELECT * FROM "user" WHERE "id" = ?`, U)[0]!;
      if (w === "delete") write(o.home, U, `DELETE FROM "user" WHERE "id" = ?`, U);
      else write(o.home, U, `UPDATE "user" SET "${w}" = ? WHERE "id" = ?`, w === "team" ? "y" : `U${n}`, U);
      spawn(async () => {
        await wait(`U:h${n}`, old);
        await hook(o.home, U, w === "delete" ? "delete" : "update", { ...old }, `u${n}`, (row) => wait(`U:h${n}'`, [old, row]).then(() => undefined));
      });
    }
  });
  if (o.v) {
    spawn(async () => {
      await wait("V:w");
      const old = auth[1 - o.home]!.peek(`SELECT * FROM "user" WHERE "id" = ?`, V)[0]!;
      write(1 - o.home, V, `UPDATE "user" SET "name" = 'V1' WHERE "id" = ?`, V);
      spawn(async () => {
        await wait("V:h", old);
        await hook(1 - o.home, V, "update", old, "v1", (row) => wait("V:h'", [old, row]).then(() => undefined));
      });
    });
  }
  await settle();

  // ---- the app shard: its `internal.users.sync`, one row in one transaction (as `Shard.applyInboxRow`).
  const applyRow = (t: string, row: InboxRow) => {
    const a = apps[t]!;
    const seen = a.peek(`SELECT "source", "pseq" FROM "_ember_auth_inbox" WHERE "userId" = ?`, row.args.user.id).map((r) => `${String(r.source)}:${String(r.pseq)}`);
    // I10: the app sees N = 1's events: a `create` only of a user it does not hold, an `update` only of one it does.
    const holds = a.peek(`SELECT 1 AS x FROM "app_users" WHERE "id" = ?`, row.args.user.id).length > 0;
    if ((row.args.event === "create" && holds) || (row.args.event === "update" && !holds)) violations.push(`I10: ${t} got a ${row.args.event} of ${row.args.user.id}, which it ${holds ? "holds" : "does not hold"}`);
    try {
      a.tx(() => {
        if (t === X && row.args.user.id === U && throwsLeft > 0) {
          throwsLeft--;
          throw new Error("the subscriber threw");
        }
        if (row.args.event === "delete") a.sql.exec(`DELETE FROM "app_users" WHERE "id" = ?`, row.args.user.id);
        else a.sql.exec(`INSERT INTO "app_users" ("id", "row") VALUES (?, ?) ON CONFLICT ("id") DO UPDATE SET "row" = excluded."row"`, row.args.user.id, JSON.stringify(row.args.user));
        inboxApplied(a.driver, row, now);
      });
      counts.applied++;
      // I7: newest first: an apply leaves none of the rows it saw.
      const left = a.peek(`SELECT "source", "pseq" FROM "_ember_auth_inbox" WHERE "userId" = ?`, row.args.user.id).map((r) => `${String(r.source)}:${String(r.pseq)}`);
      if (left.some((x) => seen.includes(x))) violations.push(`I7: an apply at ${t} left rows of ${row.args.user.id} it saw (${left.join(", ")})`);
    } catch (e) {
      counts.failed++;
      a.tx(() => inboxFailed(a.driver, row, e instanceof Error ? e.message : String(e), now, () => DELAY));
      // A failed apply keeps its row, its attempt counted: nothing of it committed.
      if (!a.peek(`SELECT 1 AS x FROM "_ember_auth_inbox" WHERE "source" = ? AND "pseq" = ? AND "attempts" = ?`, row.source, row.pseq, row.attempts + 1).length) violations.push(`I7: a failed apply at ${t} lost ${row.args.user.id}'s row ${row.source}:${row.pseq} or its attempt`);
    }
  };
  const applying = new Set<string>();
  const applyPass = async (t: string, yielding: () => void) => {
    const a = apps[t]!;
    const { driver } = a;
    const given: unknown[] = (run.given = []);
    for (const id of inboxDueUsers(driver, now, 100)) {
      let p = a.tx(() => inboxPick(driver, id, now));
      if (p?.late) {
        const row = p.row;
        const answer = shards[shardOf(id, N)]!.read(id);
        yielding();
        given.push(answer);
        await wait(`reconcile ${t}`, given);
        counts.reconciled++;
        p = a.tx(() => (inboxReconciled(driver, row, answer, now), inboxPick(driver, id, now)));
      }
      if (p && !p.late) applyRow(t, p.row);
    }
  };

  // ---- the sending side: one pass of `drainTargets`, each target's delivery a step.
  const sending = new Set<number>();
  const record = (t: string, source: number, rows: InboxDelivery[]) => {
    const a = apps[t]!;
    if (seed.splitRecord) {
      // Seeded: the mark first, in a transaction of its own, then a crash before the rows.
      const held = Number(a.peek(`SELECT "pseq" FROM "_ember_auth_inbox_hw" WHERE "source" = ?`, source)[0]?.pseq ?? 0);
      const max = Math.max(held, ...rows.map((r) => r.pseq));
      a.tx(() => a.sql.exec(`INSERT INTO "_ember_auth_inbox_hw" ("source", "pseq") VALUES (?, ?) ON CONFLICT ("source") DO UPDATE SET "pseq" = MAX("pseq", excluded."pseq")`, source, max));
      return max;
    }
    return a.tx(() => inboxRecord(a.driver, source, rows));
  };
  const headsDue = (k: number) => auth[k]!.peek(`SELECT DISTINCT o."shard" FROM "_ember_outbox" o WHERE o."seq" = (SELECT MIN("seq") FROM "_ember_outbox" WHERE "shard" = o."shard") AND o."next_at" <= ?`, now).map((r) => String(r.shard)).sort();
  const send = (k: number) => {
    sending.add(k);
    const due = headsDue(k);
    const sent: string[] = [];
    // All the pass reads (rows, clock, answers), in order: whatever it holds while a delivery waits comes from these.
    const given: unknown[] = (run.given = []);
    spawn(async () => {
      await drainTargets({
        sql: auth[k]!.sql,
        tx: (f) => auth[k]!.tx(f),
        now: () => (given.push(now), now),
        batch: 10,
        delay: () => DELAY,
        warnAfter: 1_000,
        send: async (t, rows) => {
          sent.push(t);
          const choice = await wait(`A${k}→${t}`, given);
          const mark = record(t, k, rows);
          given.push([t, choice, mark]);
          counts.delivered++;
          if (choice === "!") {
            counts.lostAcks++;
            throw new Error("the acknowledgement was lost");
          }
          return mark;
        },
      });
      sending.delete(k);
    });
    return { due, sent };
  };

  // Before the walk: both users exist on their homes and `app:x` applied them (uver 1), every row acknowledged.
  for (const [k, id, c] of [[o.home, U, "u"], [1 - o.home, V, "v"]] as const) {
    write(k, id, `INSERT INTO "user" VALUES (?, ?, ?, 'x', NULL, 1)`, id, c.toUpperCase(), `${c}@example.com`);
    await hook(k, id, "create", {}, "create", async () => undefined);
    const rows = auth[k]!.peek(`SELECT "seq", "fn", "args" FROM "_ember_outbox" ORDER BY "seq"`).map((r) => ({ pseq: Number(r.seq), fn: String(r.fn), args: JSON.parse(String(r.args)) as InboxDelivery["args"] }));
    const mark = record(X, k, rows);
    auth[k]!.tx(() => auth[k]!.sql.exec(`DELETE FROM "_ember_outbox" WHERE "seq" <= ?`, mark));
  }
  await applyPass(X, () => undefined);
  await settle();
  run.given = null;
  throwsLeft = o.throws ?? 0;
  for (const k of Object.keys(counts) as Array<keyof typeof counts>) counts[k] = 0;

  // ---- the checks after every step.
  const lastUver = new Map<string, number>();
  const check = (event: string) => {
    if (errors.length) violations.push(`${event}: a process threw: ${errors.splice(0).join("; ")}`);
    for (const [t, a] of Object.entries(apps)) {
      for (const r of a.peek(`SELECT "userId", "uver", "deleted" FROM "_ember_auth_sync"`)) {
        const id = String(r.userId);
        const k = `${t}|${id}`;
        const v = Number(r.uver);
        // I1: never back.
        if (v < (lastUver.get(k) ?? 0)) violations.push(`I1 ${event}: ${t}'s uver of ${id} went back from ${lastUver.get(k)} to ${v}`);
        lastUver.set(k, v);
        // I2: the copy is H's row at that uver (or none after the delete).
        const copy = a.peek(`SELECT "row" FROM "app_users" WHERE "id" = ?`, id)[0];
        const at = history.get(id)?.get(v);
        if (Number(r.deleted) === 1 ? copy !== undefined : !copy || at === undefined || at === null || JSON.stringify(sorted(JSON.parse(String(copy.row)) as Record<string, unknown>)) !== JSON.stringify(sorted(at))) {
          violations.push(`I2 ${event}: ${t}'s copy of ${id} at uver ${v} is ${copy ? String(copy.row) : "absent"}, H's row then ${JSON.stringify(at)}`);
        }
      }
      // I6: the rows of a user with no failure are due.
      const held = a.peek(`SELECT i."userId", i."pseq" FROM "_ember_auth_inbox" i WHERE i."next_at" > ? AND NOT EXISTS (SELECT 1 FROM "_ember_auth_inbox" j WHERE j."userId" = i."userId" AND j."attempts" > 0)`, now);
      if (held.length) violations.push(`I6 ${event}: rows of ${[...new Set(held.map((r) => String(r.userId)))].join(", ")} at ${t} held back by another user's failure`);
      // The alarm candidate: a non-empty inbox has a due time.
      if (a.peek(`SELECT 1 FROM "_ember_auth_inbox" LIMIT 1`).length && inboxNextAt(a.driver) === null) violations.push(`${event}: ${t}'s inbox has rows and no due time`);
    }
  };
  const sorted = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1)));

  const byKey = <V>(m: ReadonlyMap<string, V>) => [...m].sort(([a], [b]) => (a < b ? -1 : 1));
  const pendingRows = (t: string) => apps[t]!.peek(`SELECT 1 FROM "_ember_auth_inbox" WHERE "next_at" <= ? LIMIT 1`, now).length > 0;
  return {
    U,
    V,
    counts,
    enabled(): string[] {
      // A run that broke an invariant ends there (a seeded bug may otherwise enable a step forever).
      if (violations.length) return [];
      const out: string[] = [];
      for (const w of [...waiting.keys()].sort()) {
        out.push(w);
        if (w.startsWith("A") && lostLeft > 0) out.push(`${w}!`);
      }
      for (const k of [0, 1]) if (!sending.has(k) && headsDue(k).length) out.push(`send A${k}`);
      for (const t of [X, Y]) if (!applying.has(t) && pendingRows(t)) out.push(`apply ${t}`);
      if (o.late && !jumped) out.push("jump");
      return out;
    },
    /**
     * All that a later step or check reads: every database, the clock, what the options still allow, where each process
     * waits and what it holds, and what the checks remember.
     */
    state(): string | null {
      if (violations.length) return null;
      return JSON.stringify([
        [...auth, ...Object.values(apps)].map((d) => d.dump(born)),
        [now, lostLeft, throwsLeft, jumped, [...sending].sort(), [...applying].sort()],
        byKey(waiting).map(([label, w]) => [label, w.held]),
        [byKey(lastUver), byKey(lastSent).map(([t, m]) => [t, byKey(m)]), byKey(history).map(([id, m]) => [id, [...m]])],
      ]);
    },
    async run(event: string): Promise<void> {
      if (event.startsWith("send A")) {
        const k = Number(event.slice(6));
        const { due, sent } = send(k);
        await settle();
        // I8: every target whose head is due is sent, whatever another target's state.
        if (sent.sort().join() !== due.join()) violations.push(`I8 ${event}: due ${due.join(", ")}, sent ${sent.join(", ")}`);
      } else if (event.startsWith("apply ")) {
        const t = event.slice(6);
        applying.add(t);
        let yielded = false;
        spawn(async () => {
          try {
            await applyPass(t, () => (yielded = true));
          } finally {
            applying.delete(t);
          }
        });
        await settle();
        // I6': a turn that ran to its end (no reconcile in between) left no due row of a user that is not failing.
        if (!applying.has(t) && !yielded) {
          const left = apps[t]!.peek(`SELECT DISTINCT i."userId" FROM "_ember_auth_inbox" i WHERE i."next_at" <= ? AND NOT EXISTS (SELECT 1 FROM "_ember_auth_inbox" j WHERE j."userId" = i."userId" AND j."attempts" > 0)`, now);
          if (left.length) violations.push(`I6' ${event}: due rows of ${left.map((r) => String(r.userId)).join(", ")} left by the turn`);
        }
      } else if (event === "jump") {
        jumped = true;
        now += 8 * DAY;
      } else {
        const lost = event.endsWith("!");
        const label = lost ? event.slice(0, -1) : event;
        const waiter = waiting.get(label);
        if (!waiter) throw new Error(`${event} is not enabled`);
        if (lost) lostLeft--;
        waiting.delete(label);
        run.given = waiter.given;
        waiter.resume(lost ? "!" : "");
        await settle();
      }
      run.given = null;
      check(event);
    },
    /** Every process ended: deliveries acknowledged and the clock moved on until nothing is left (I9 on what remains). */
    async finish(): Promise<string[]> {
      lostLeft = 0;
      for (let round = 0; round < 40; round++) {
        const e = this.enabled().filter((x) => !x.startsWith("U:") && !x.startsWith("V:") && x !== "jump");
        if (e.length) {
          await this.run(e[0]!);
          continue;
        }
        // The next due time: each target's head (as `drainTargets` answers it), each inbox's (as the alarm reads it).
        const heads = (k: number) => auth[k]!.peek(`SELECT MIN(o."next_at") AS m FROM "_ember_outbox" o WHERE o."seq" = (SELECT MIN("seq") FROM "_ember_outbox" WHERE "shard" = o."shard")`)[0]?.m;
        const due = [...[0, 1].map(heads), ...[X, Y].map((t) => inboxNextAt(apps[t]!.driver))].filter((m): m is number => typeof m === "number");
        if (!due.length) break;
        now = Math.max(now, Math.min(...due));
      }
      const out = [...violations];
      if (waiting.size || sending.size || applying.size) out.push(`I9: processes left: ${[...waiting.keys()].join(", ")}`);
      for (const k of [0, 1]) if (auth[k]!.peek(`SELECT 1 FROM "_ember_outbox"`).length) out.push(`I9: Auth shard ${k}'s outbox not empty`);
      for (const [t, users] of lastSent) {
        const a = apps[t]!;
        if (a.peek(`SELECT 1 FROM "_ember_auth_inbox"`).length) out.push(`I9: ${t}'s inbox not empty`);
        for (const [id, s] of users) {
          const r = a.peek(`SELECT "uver", "deleted" FROM "_ember_auth_sync" WHERE "userId" = ?`, id)[0];
          if (!r || Number(r.uver) !== s.uver || (Number(r.deleted) === 1) !== s.deleted) out.push(`I9: ${t} holds ${id} at ${r ? `uver ${String(r.uver)}${Number(r.deleted) ? " (deleted)" : ""}` : "nothing"}, its last row was uver ${s.uver}${s.deleted ? " (deleted)" : ""}`);
        }
      }
      return out;
    },
    release() {
      run.over = true;
      pool.push(dbs);
    },
  };
}

export type Outcome = { order: string[]; violations: string[] };

/** The states met, per walk (its seed and its options): the tests of one walk's parts share them. */
const known = new Map<string, Known>();

/** Opens the runs of one walk, for `order-walk.ts`. */
export const runs = (seed: Seed, opts: WalkOptions) => async (): Promise<OrderRun<Outcome>> => {
  const w = await world(seed, opts);
  return {
    enabled: () => w.enabled(),
    run: (step) => w.run(step),
    state: () => w.state(),
    tally: () => w.counts,
    release: () => w.release(),
    async end(order) {
      const violations = await w.finish();
      return violations.length ? { order, violations } : null;
    },
  };
};

/**
 * Every complete order from `from`, depth first (`order-walk.ts`), and the sum of their runs' `counts`. `merge: false`
 * walks each order in full.
 */
export async function explore(seed: Seed, opts: WalkOptions, o: { from?: readonly string[]; first?: boolean; merge?: boolean } = {}): Promise<{ orders: number; failing: Outcome[]; counts: Record<string, number> }> {
  const walk = JSON.stringify([keyOf(seed), opts]);
  const { orders, failing, tally } = await walkOrders({
    open: runs(seed, opts),
    from: o.from,
    first: o.first,
    known: o.merge === false || WALK_FULL ? null : (known.get(walk) ?? known.set(walk, new Map()).get(walk)!),
  });
  return { orders, failing, counts: tally };
}

/** One order, then the first enabled step while any is. */
export async function runOrder(seed: Seed, opts: WalkOptions, order: readonly string[]): Promise<Outcome & { enabledAt: string[][] }> {
  const w = await world(seed, opts);
  const done: string[] = [];
  const enabledAt: string[][] = [];
  for (const e of order) {
    enabledAt.push(w.enabled());
    await w.run(e);
    done.push(e);
  }
  for (let next = w.enabled()[0]; next !== undefined; next = w.enabled()[0]) await w.run(next), done.push(next);
  const violations = await w.finish();
  w.release();
  return { order: done, violations, enabledAt };
}
