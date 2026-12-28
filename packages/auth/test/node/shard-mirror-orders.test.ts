/**
 * #217 c5b1 (docs/design/auth-sharding.md §6.4, D-93; #389 F1): every order of the membership mirror's delivery from
 * an organization shard O to a user's home H, run against the code itself: `mirror.ts`'s triggers on O and receiver
 * on H, `queues.ts`'s `drainQueues` (the sender) and `receive` (the receiver's dedup and mark), on two `node:sqlite`
 * databases with the organization plugin's tables.
 *
 * O commits four writes in order (W1: U added to the org and to a team; W2: U's role changed and the org renamed, one
 * transaction; W3: U leaves the team and the org; W4: U added again, a new member row for the same organization). Two
 * senders drain the pair concurrently, the request's flush (F)
 * and the alarm (A): each one cycle, its batch read when it starts (`drainQueues`, stopped at its `send`), then
 * delivered at H (`receive`) and acknowledged, or its acknowledgement lost, or the delivery itself lost. The orders
 * interleave the writes and both senders' steps every way.
 *
 * After every step, what H would list never goes back: H's mirror is one of O's states (U's member and team-member
 * rows with their org and team rows as Better Auth outputs them), never an earlier one than it was (a removed member
 * listed again). And the prefix invariant: that state is O's as of the write whose last message H applied (H's mark).
 * At the end of each order the pair is drained (the alarm's retries) and H's mirror is O's final state.
 *
 * Seeds, each walked until its first failing order: the flush as a separate channel (applying its batch at H outside
 * the queue's mark: caught by what H lists alone, the mark left out; also from a resurrection's prefix), a receiver
 * without the dedup, an acknowledgement that deletes past the sequence it names (M-B), and no `mOrg`.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { tag } from "../../src/routing.ts";
import { createMirror, mirrorDDL } from "../../src/shards/mirror.ts";
import { contents, noted, sameFutures, WALK_FULL, walkOrders, type Known, type OrderRun, type Running } from "../order-walk.ts";
import { drainQueues, QUEUE_DDL, receive, type QueuedMsg, type QueueMsg } from "../../src/shards/queues.ts";
import { refsDDL } from "../../src/shards/refs.ts";
import { tableSpecs } from "../../src/ddl.ts";

const O = 0;
const H = 1;
const OPTIONS = {
  plugins: [
    organization({
      teams: { enabled: true },
      schema: {
        organization: { additionalFields: { plan: { type: "string", required: false }, secret: { type: "string", required: false, returned: false } } },
        team: { additionalFields: { color: { type: "string", required: false }, code: { type: "string", required: false, returned: false } } },
      },
    }),
  ],
} as BetterAuthOptions;
const U = tag(H) + "u".repeat(29);
const V = tag(H) + "v".repeat(29);
const ORG = tag(O) + "o".repeat(29);
const TEAM = tag(O) + "t".repeat(29);
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";

/** A rewrite of the statements a shard runs (its DDL included), for the seeds. */
type Seed = (q: string) => string;
const none: Seed = (q) => q;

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
  const ddl: SqlLike = { exec: (q) => (db.exec(seed(q)), { toArray: () => [] }) };
  migrate(ddl, OPTIONS, { shards: true });
  for (const s of [...QUEUE_DDL, ...refsDDL(tableSpecs(OPTIONS), self), ...mirrorDDL(OPTIONS, self)]) db.exec(seed(s));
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
  const tables = peek(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%'`).map((r) => String(r.name));
  /** Empty again, as created. */
  const reset = () => {
    for (const t of [...tables, "sqlite_sequence"]) prepare(`DELETE FROM "${t}"`).run();
    prepare(`INSERT OR IGNORE INTO "_ember_auth_ref_v" ("k", "v") VALUES (0, 0)`).run();
  };
  /** All it holds, for the walk's states: the real times in it are the triggers' (`born` or later). */
  const dump = (born: number) => contents((t) => peek(`SELECT * FROM "${t}"`), [...tables, "sqlite_sequence"], { from: born - 1 });
  return { sql, tx, peek, reset, dump };
}
type Db = ReturnType<typeof shard>;
type Shard = Db & { mirror: ReturnType<typeof createMirror> };

/** O's state as H should mirror it: U's and V's rows, each with its parent as Better Auth outputs it (§6.4). */
function projection(o: Shard) {
  const strip = (r: Record<string, unknown> | undefined, hidden: string[]) => (r ? Object.fromEntries(Object.entries(r).filter(([k]) => !hidden.includes(k))) : null);
  const m = o.peek(`SELECT * FROM "member" WHERE "userId" IN (?, ?) ORDER BY "userId"`, U, V).map((r) => ({ member: strip(r, []), org: strip(o.peek(`SELECT * FROM "organization" WHERE "id" = ?`, String(r.organizationId))[0], ["secret"]) }));
  const t = o.peek(`SELECT * FROM "teamMember" WHERE "userId" IN (?, ?) ORDER BY "userId"`, U, V).map((r) => ({ tm: strip(r, ["membershipKey"]), team: strip(o.peek(`SELECT * FROM "team" WHERE "id" = ?`, String(r.teamId))[0], ["memberCount", "code"]) }));
  return { m, t };
}
function mirrored(h: Shard) {
  const parse = (v: unknown) => (v === null ? null : (JSON.parse(String(v)) as unknown));
  return {
    m: h.peek(`SELECT "member", "org" FROM "_ember_auth_memberships" ORDER BY "userId"`).map((r) => ({ member: parse(r.member), org: parse(r.org) })),
    t: h.peek(`SELECT "tm", "team" FROM "_ember_auth_team_memberships" ORDER BY "userId"`).map((r) => ({ tm: parse(r.tm), team: parse(r.team) })),
  };
}

const WRITES: Array<(o: Shard) => void> = [
  (o) => {
    o.sql.exec(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m-u', ?, ?, 'member', ?)`, ORG, U, T0);
    o.sql.exec(`INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt") VALUES ('tm-u', ?, ?, ?)`, TEAM, U, T0);
    o.sql.exec(`UPDATE "team" SET "memberCount" = "memberCount" + 1 WHERE "id" = ?`, TEAM);
  },
  (o) => {
    o.sql.exec(`UPDATE "member" SET "role" = 'admin' WHERE "id" = 'm-u'`);
    o.sql.exec(`UPDATE "organization" SET "name" = 'Renamed', "plan" = 'max' WHERE "id" = ?`, ORG);
  },
  (o) => {
    o.sql.exec(`DELETE FROM "teamMember" WHERE "id" = 'tm-u'`);
    o.sql.exec(`DELETE FROM "member" WHERE "id" = 'm-u'`);
  },
  (o) => {
    // W3 removed U's last row here, and the copy with it: the re-add registers with H first (§6.2's refAdd answer).
    o.sql.exec(`INSERT INTO "_ember_auth_ref_pending" ("userId", "home", "row", "uver", "at") VALUES (?, ?, '{}', 1, ?)`, U, H, Date.now());
    o.sql.exec(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m-u2', ?, ?, 'member', ?)`, ORG, U, T1);
  },
];

type Phase = "idle" | "sent" | "delivered" | "done";
interface Sender {
  phase: Phase;
  batch: QueuedMsg[] | null;
  gate: { resolve: (ack: number) => void; reject: (e: Error) => void } | null;
  ack: number;
  run: Promise<unknown> | null;
  /** All its `drainQueues` read (rows, clock): what it holds while it waits. */
  given: unknown[];
}

interface World {
  /** The databases, for the next run. */
  pair: [Db, Db];
  run: Running;
  o: Shard;
  h: Shard;
  writes: number;
  senders: Record<"F" | "A", Sender>;
  /** O's state after each write, by the last sequence number it queued for H (and its JSON, for the checks). */
  snaps: Map<number, { state: ReturnType<typeof projection>; json: string }>;
  now: () => number;
  /** The virtual clock's last answer. */
  time: number;
  /** The real clock as the run began (the triggers read it). */
  born: number;
  /** The flush applies its batch at H directly, outside the queue's mark (the separate-channel seed). */
  separate: boolean;
  /** The latest of O's states H's mirror has been (by its last sequence number): it never goes back. */
  seen: number;
}

const pools = new Map<Seed, Array<[Db, Db]>>();
const release = (seed: Seed, w: World) => {
  w.run.over = true;
  (pools.get(seed) ?? pools.set(seed, []).get(seed)!).push(w.pair);
};
/** A fresh world with V's row delivered: the state every order starts from. */
async function world(seed: Seed, separate: boolean): Promise<World> {
  const pair: [Db, Db] = pools.get(seed)?.pop() ?? [shard(O, seed), shard(H, seed)];
  const run: Running = { given: null, over: false };
  const [o, h] = pair.map((d): Shard => {
    const sql = noted(d.sql, run);
    return { ...d, sql, mirror: createMirror({ sql, options: OPTIONS }) };
  }) as [Shard, Shard];
  o.reset();
  h.reset();
  const w: World = { pair, run, o, h, writes: 0, senders: { F: idle(), A: idle() }, snaps: new Map(), now: () => (w.time += 600_000), time: 0, born: Date.now(), separate, seen: 0 };
  // H holds both users; O holds the org, its team, and the copies naming the users' home (§6.2).
  for (const u of [U, V]) {
    h.sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)`, u, u.slice(-1), `${u.slice(-1)}@example.com`, T0, T0);
    o.sql.exec(`INSERT INTO "_ember_auth_member_users" ("id", "home", "row", "uver") VALUES (?, ?, '{}', 1)`, u, H);
  }
  o.sql.exec(`INSERT INTO "organization" ("id", "name", "slug", "createdAt", "plan", "secret") VALUES (?, 'Org', 'org', ?, 'pro', 's')`, ORG, T0);
  o.sql.exec(`INSERT INTO "team" ("id", "name", "organizationId", "createdAt", "updatedAt", "memberCount", "color", "code") VALUES (?, 'T', ?, ?, ?, 0, 'red', 'k')`, TEAM, ORG, T0, T0);
  // V a member already, delivered: the org's rename reaches a row the walk's writes do not touch.
  o.sql.exec(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m-v', ?, ?, 'member', ?)`, ORG, V, T0);
  await quiesce(w);
  snap(w, markOf(h));
  return w;
}
function snap(w: World, seq: number) {
  const state = projection(w.o);
  w.snaps.set(seq, { state, json: JSON.stringify(state) });
}
function idle(): Sender {
  return { phase: "idle", batch: null, gate: null, ack: 0, run: null, given: [] };
}
const markOf = (h: Shard) => Number(h.peek(`SELECT "seq" FROM "_ember_auth_queue_in" WHERE "source" = ?`, O)[0]?.seq ?? 0);
const queuedFor = (o: Shard) => o.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue" WHERE "target" = ?`, H)[0]!.n as number;
const lastSeq = (o: Shard) => Number(o.peek(`SELECT COALESCE(MAX("seq"), 0) AS s FROM "_ember_auth_queue" WHERE "target" = ?`, H)[0]!.s);
/** H's side of one delivery: the mirror's kinds (and the references' `refDel`, which H's refs would take). */
const apply = (w: World) => (m: QueueMsg) => {
  if (!w.h.mirror.apply(m) && m.t !== "refDel") throw new Error(`unknown ${m.t}`);
};

/** Delivers the pair until empty (the alarm's retries), each batch acknowledged. */
async function quiesce(w: World) {
  for (let i = 0; queuedFor(w.o) > 0; i++) {
    if (i > 10) throw new Error("the pair does not drain");
    await drainQueues({ sql: w.o.sql, tx: w.o.tx, now: w.now, send: (_t, batch) => receive(w.h.sql, w.h.tx, O, batch, apply(w)), targets: [H] });
  }
}

/** The steps enabled now. */
function enabled(w: World): string[] {
  const out: string[] = [];
  if (w.writes < WRITES.length) out.push(`W${w.writes + 1}`);
  for (const [name, s] of Object.entries(w.senders)) {
    if (s.phase === "idle" && queuedFor(w.o) > 0) out.push(`${name}:start`);
    if (s.phase === "sent") out.push(`${name}:deliver`, `${name}:drop`);
    if (s.phase === "delivered") out.push(`${name}:ack`, `${name}:lose-ack`);
  }
  return out;
}

async function step(w: World, st: string): Promise<void> {
  if (st.startsWith("W")) {
    w.o.tx(() => WRITES[w.writes]!(w.o));
    w.writes++;
    snap(w, lastSeq(w.o));
    return;
  }
  const [name, what] = st.split(":") as ["F" | "A", string];
  const s = w.senders[name];
  w.run.given = s.given;
  if (what === "start") {
    const now = () => {
      const t = w.now();
      s.given.push(t);
      return t;
    };
    s.run = drainQueues({
      sql: w.o.sql,
      tx: w.o.tx,
      now,
      targets: [H],
      send: (_t, batch) =>
        new Promise<number>((resolve, reject) => {
          s.batch = batch;
          s.gate = { resolve, reject };
        }),
    });
    if (!s.batch) throw new Error(`${name} started with nothing to send`);
    s.phase = "sent";
  } else if (what === "deliver") {
    if (w.separate && name === "F") {
      w.h.tx(() => s.batch!.forEach((b) => apply(w)(b.msg)));
      s.ack = 0;
    } else {
      s.ack = await receive(w.h.sql, w.h.tx, O, s.batch!, apply(w));
    }
    s.phase = "delivered";
  } else {
    if (what === "ack") s.gate!.resolve(s.ack);
    else s.gate!.reject(new Error(what === "drop" ? "the delivery was lost" : "the acknowledgement was lost"));
    await s.run;
    s.phase = "done";
  }
  w.run.given = null;
}

/**
 * What H lists never goes back: its mirror is one of O's states, no earlier than one it has been. Then (`mark`) the
 * prefix invariant: that state is O's at the write whose last message H applied.
 */
function check(w: World, where: string, mark = true) {
  const now = mirrored(w.h);
  const json = JSON.stringify(now);
  const at = [...w.snaps].filter(([, v]) => v.json === json).map(([k]) => k);
  if (!at.length) expect.fail(`${where}: H's mirror is no state of O`);
  if (Math.max(...at) < w.seen) expect.fail(`${where}: H's mirror went back to an earlier state of O (seq ${Math.max(...at)} after ${w.seen})`);
  w.seen = Math.max(w.seen, ...at.filter((k) => k >= w.seen));
  if (mark) prefix(w, where, now, json);
}
function prefix(w: World, where: string, now: ReturnType<typeof mirrored>, json: string) {
  const mark = markOf(w.h);
  const at = [...w.snaps.keys()].filter((k) => k <= mark).reduce((a, b) => Math.max(a, b), 0);
  const want = w.snaps.get(at);
  if (!want) expect.fail(`${where}: no state of O at mark ${mark}`);
  // The same JSON is the same state; otherwise the deep comparison decides (and names the difference).
  if (want.json !== json) expect(now, `${where} (mark ${mark})`).toEqual(want.state);
}

/** Releases a sender left waiting on its gate (its run ends): the world can go back to the pool. */
async function settle(w: World) {
  for (const s of Object.values(w.senders)) if (s.gate && s.phase !== "done") s.gate.reject(new Error("abandoned"));
  await Promise.all(Object.values(w.senders).map((s) => s.run?.catch(() => undefined)));
}

/** `check`, with its assertion kept rather than thrown (the first one of the world's path): any other error is thrown. */
function checked(w: World, where: string, mark: boolean, failure: { error?: Error }) {
  if (failure.error) return;
  try {
    check(w, where, mark);
  } catch (e) {
    if (!(e instanceof Error) || e.name !== "AssertionError") throw e;
    failure.error = e;
  }
}

/** All that a later step or check reads: both shards, the clock, what each sender holds, and what the checks remember. */
const stateOf = (w: World) =>
  JSON.stringify([w.o.dump(w.born), w.h.dump(w.born), w.time, w.writes, Object.values(w.senders).map((s) => [s.phase, s.batch, s.ack, s.phase === "done" ? null : s.given]), [...w.snaps].map(([seq, { json }]) => [seq, json]), w.seen]);

/** The states met, per walk (its seed and what it checks): the tests of one walk's parts share them. */
const known = new Map<Seed, Map<string, Known>>();
function knownOf(seed: Seed, walk: string): Known {
  const walks = known.get(seed) ?? known.set(seed, new Map()).get(seed)!;
  return walks.get(walk) ?? walks.set(walk, new Map()).get(walk)!;
}

type Failed = { order: string[]; error: string };
/** Opens the runs of one walk, each checked as it goes ("start", then after each step) and, once complete, drained. */
const runs = (seed: Seed, separate: boolean, mark: boolean) => async (): Promise<OrderRun<Failed>> => {
  const w = await world(seed, separate);
  const failure: { error?: Error } = {};
  const path: string[] = [];
  checked(w, "start", mark, failure);
  return {
    enabled: () => enabled(w),
    async run(st) {
      await step(w, st);
      path.push(st);
      checked(w, path.join(", "), mark, failure);
    },
    state: () => (failure.error ? null : stateOf(w)),
    async end(order) {
      if (!failure.error) {
        try {
          await quiesce(w);
          expect(mirrored(w.h), `${order.join(", ")}, drained`).toEqual(projection(w.o));
        } catch (e) {
          if (!(e instanceof Error) || e.name !== "AssertionError") throw e;
          failure.error = e;
        }
      }
      return failure.error ? { order, error: failure.error.message } : null;
    },
    async release() {
      await settle(w);
      release(seed, w);
    },
  };
};

/**
 * Every complete order under `start` (`order-walk.ts`), each checked after every step and, once drained, against O's
 * final state; or the first failing one in order with its assertion's message (`mark`: with the prefix invariant). Any
 * other error (the harness's) is thrown. `merge: false` walks each order in full.
 */
async function explore(start: string[], seed: Seed = none, separate = false, mark = true, merge = true): Promise<{ orders: number; failed: string[] | null; error?: string }> {
  const { orders, failing } = await walkOrders({ open: runs(seed, separate, mark), from: start, first: true, known: merge && !WALK_FULL ? knownOf(seed, JSON.stringify([separate, mark])) : null });
  const failed = failing[0];
  return { orders, failed: failed?.order ?? null, ...(failed ? { error: failed.error } : {}) };
}

/**
 * The walk split by its first four steps (#389 F1: each part well under the 10 s budget on a loaded runner), with each
 * part's exact count, in the walk's order.
 */
const DEPTH = 4;
const PARTS: Array<[string[], number]> = [
  [["W1", "W2", "W3", "W4"], 122],
  [["W1", "W2", "W3", "F:start"], 344],
  [["W1", "W2", "W3", "A:start"], 344],
  [["W1", "W2", "F:start", "W3"], 352],
  [["W1", "W2", "F:start", "F:deliver"], 285],
  [["W1", "W2", "F:start", "F:drop"], 26],
  [["W1", "W2", "F:start", "A:start"], 492],
  [["W1", "W2", "A:start", "W3"], 352],
  [["W1", "W2", "A:start", "F:start"], 492],
  [["W1", "W2", "A:start", "A:deliver"], 285],
  [["W1", "W2", "A:start", "A:drop"], 26],
  [["W1", "F:start", "W2", "W3"], 352],
  [["W1", "F:start", "W2", "F:deliver"], 300],
  [["W1", "F:start", "W2", "F:drop"], 26],
  [["W1", "F:start", "W2", "A:start"], 492],
  [["W1", "F:start", "F:deliver", "W2"], 300],
  [["W1", "F:start", "F:deliver", "F:ack"], 26],
  [["W1", "F:start", "F:deliver", "F:lose-ack"], 50],
  [["W1", "F:start", "F:deliver", "A:start"], 280],
  [["W1", "F:start", "F:drop", "W2"], 26],
  [["W1", "F:start", "F:drop", "A:start"], 24],
  [["W1", "F:start", "A:start", "W2"], 492],
  [["W1", "F:start", "A:start", "F:deliver"], 280],
  [["W1", "F:start", "A:start", "F:drop"], 24],
  [["W1", "F:start", "A:start", "A:deliver"], 280],
  [["W1", "F:start", "A:start", "A:drop"], 24],
  [["W1", "A:start", "W2", "W3"], 352],
  [["W1", "A:start", "W2", "F:start"], 492],
  [["W1", "A:start", "W2", "A:deliver"], 300],
  [["W1", "A:start", "W2", "A:drop"], 26],
  [["W1", "A:start", "F:start", "W2"], 492],
  [["W1", "A:start", "F:start", "F:deliver"], 280],
  [["W1", "A:start", "F:start", "F:drop"], 24],
  [["W1", "A:start", "F:start", "A:deliver"], 280],
  [["W1", "A:start", "F:start", "A:drop"], 24],
  [["W1", "A:start", "A:deliver", "W2"], 300],
  [["W1", "A:start", "A:deliver", "F:start"], 280],
  [["W1", "A:start", "A:deliver", "A:ack"], 26],
  [["W1", "A:start", "A:deliver", "A:lose-ack"], 50],
  [["W1", "A:start", "A:drop", "W2"], 26],
  [["W1", "A:start", "A:drop", "F:start"], 24],
];

const SEEDS: Record<string, { seed: Seed; separate?: boolean; mark?: false; start?: string[]; at: number; error: RegExp }> = {
  // The flush as its own channel: H applies its batch outside the queue's mark (what D-93 replaced). Walked with what H
  // lists alone (no prefix invariant): an older batch applied after a newer one lists a removed member again.
  "the flush as a separate channel": { seed: (q) => q, separate: true, mark: false, at: 169, error: /F:deliver: H's mirror went back to an earlier state of O/ },
  // Its resurrection (Re-check B nit-B4): the flush's batch read after W1 (U added) applied after the alarm's, read
  // after W3 (U removed): H lists U again once O removed it, and the walk's check names it as no state of O.
  "the flush as a separate channel, from a resurrection's prefix": {
    seed: (q) => q,
    separate: true,
    mark: false,
    start: ["W1", "F:start", "W2", "W3", "A:start", "A:deliver", "F:deliver"],
    at: 1,
    error: /^W1, F:start, W2, W3, A:start, A:deliver, F:deliver: H's mirror is no state of O/,
  },
  "a receiver without the dedup": { seed: (q) => q.replace(`SELECT "seq" FROM "_ember_auth_queue_in" WHERE "source" = ?`, `SELECT 0 AS "seq" WHERE ? IS NOT NULL`), at: 167, error: /F:deliver: H's mirror went back to an earlier state of O/ },
  "an acknowledgement that deletes the whole pair (M-B)": {
    seed: (q) => q.replace(`DELETE FROM "_ember_auth_queue" WHERE "target" = ? AND "seq" <= ?`, `DELETE FROM "_ember_auth_queue" WHERE "target" = ? AND ? IS NOT NULL`),
    // U's re-add (W4) acknowledged away unapplied: lost for good.
    at: 123,
    error: /F:ack, drained: expected/,
  },
  "no mOrg": { seed: (q) => (q.startsWith(`CREATE TRIGGER "_ember_auth_mirror_member_p"`) ? q.replace(/ WHEN .*? BEGIN /, " WHEN 0 BEGIN ") : q), at: 1, error: /F:deliver: H's mirror is no state of O/ },
};

describe("the mirror's delivery orders (§6.4, D-93)", () => {
  it.each(PARTS)("prefix %j: every order keeps H's mirror at O's state as of H's mark (%i orders)", async (prefix, count) => {
    expect(await explore(prefix)).toEqual({ orders: count, failed: null });
  });

  it("the parts are the whole walk: every path of four steps, in the walk's order, and none ends before", async () => {
    const after = async (path: string[]) => {
      const w = await world(none, false);
      try {
        for (const st of path) await step(w, st);
        return enabled(w);
      } finally {
        await settle(w);
        release(none, w);
      }
    };
    let paths: string[][] = [[]];
    for (let d = 0; d < DEPTH; d++) {
      const next: string[][] = [];
      for (const p of paths) {
        const steps = await after(p);
        expect(steps, `an order ends after ${p.join(", ")}`).not.toEqual([]);
        next.push(...steps.map((st) => [...p, st]));
      }
      paths = next;
    }
    expect(paths).toEqual(PARTS.map(([p]) => p));
    expect(PARTS.reduce((a, [, n]) => a + n, 0)).toBe(9072);
  });

  it.each(Object.entries(SEEDS))("seeded: %s is caught by its order number, and by what it names", async (_name, { seed, separate, mark, start, at, error }) => {
    const r = await explore(start ?? [], seed, separate ?? false, mark ?? true);
    expect(r.failed).not.toBeNull();
    expect(r.orders).toBe(at);
    expect(r.error).toMatch(error);
  });

  // `order-walk.ts`: a run that comes to a state met before ends there.
  it("orders that meet in one state go on alike: two parts walked in full", async () => {
    expect(await sameFutures(runs(none, false, true), ["W1", "W2", "W3", "F:start"])).toMatchObject({ orders: 344, differs: null });
    expect(await sameFutures(runs(none, false, true), ["W1", "F:start", "F:deliver", "A:start"])).toMatchObject({ orders: 280, differs: null });
  });

  it.each(Object.entries(SEEDS))("seeded: %s is caught by the same order in a walk that merges nothing", async (_name, { seed, separate, mark, start }) => {
    const walk = (merge: boolean) => explore(start ?? [], seed, separate ?? false, mark ?? true, merge);
    expect(await walk(true)).toEqual(await walk(false));
  });
});
