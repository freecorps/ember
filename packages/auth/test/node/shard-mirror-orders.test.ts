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
 * the queue's mark: caught by what H lists alone, the mark left out), a receiver without the dedup, an acknowledgement
 * that deletes past the sequence it names (M-B), and no `mOrg`.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { tag } from "../../src/routing.ts";
import { createMirror, mirrorDDL } from "../../src/shards/mirror.ts";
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
  return { sql, tx, peek, reset, mirror: createMirror({ sql, options: OPTIONS }) };
}
type Shard = ReturnType<typeof shard>;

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
}

interface World {
  o: Shard;
  h: Shard;
  writes: number;
  senders: Record<"F" | "A", Sender>;
  /** O's state after each write, by the last sequence number it queued for H. */
  snaps: Map<number, ReturnType<typeof projection>>;
  now: () => number;
  /** The flush applies its batch at H directly, outside the queue's mark (the separate-channel seed). */
  separate: boolean;
  /** The latest of O's states H's mirror has been (by its last sequence number): it never goes back. */
  seen: number;
}

const pools = new Map<Seed, Array<[Shard, Shard]>>();
const release = (seed: Seed, w: World) => (pools.get(seed) ?? pools.set(seed, []).get(seed)!).push([w.o, w.h]);
/** A fresh world with V's row delivered: the state every order starts from. */
async function world(seed: Seed, separate: boolean): Promise<World> {
  const pair = pools.get(seed)?.pop() ?? [shard(O, seed), shard(H, seed)];
  const [o, h] = pair;
  o.reset();
  h.reset();
  let t = 0;
  const w: World = { o, h, writes: 0, senders: { F: idle(), A: idle() }, snaps: new Map(), now: () => (t += 600_000), separate, seen: 0 };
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
  w.snaps.set(markOf(h), projection(o));
  return w;
}
function idle(): Sender {
  return { phase: "idle", batch: null, gate: null, ack: 0, run: null };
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
    w.snaps.set(lastSeq(w.o), projection(w.o));
    return;
  }
  const [name, what] = st.split(":") as ["F" | "A", string];
  const s = w.senders[name];
  if (what === "start") {
    s.run = drainQueues({
      sql: w.o.sql,
      tx: w.o.tx,
      now: w.now,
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
}

/**
 * What H lists never goes back: its mirror is one of O's states, no earlier than one it has been. Then (`mark`) the
 * prefix invariant: that state is O's at the write whose last message H applied.
 */
function check(w: World, where: string, mark = true) {
  const now = mirrored(w.h);
  const at = [...w.snaps].filter(([, v]) => JSON.stringify(v) === JSON.stringify(now)).map(([k]) => k);
  if (!at.length) expect.fail(`${where}: H's mirror is no state of O`);
  if (Math.max(...at) < w.seen) expect.fail(`${where}: H's mirror went back to an earlier state of O (seq ${Math.max(...at)} after ${w.seen})`);
  w.seen = Math.max(w.seen, ...at.filter((k) => k >= w.seen));
  if (mark) prefix(w, where);
}
function prefix(w: World, where: string) {
  const mark = markOf(w.h);
  const at = [...w.snaps.keys()].filter((k) => k <= mark).reduce((a, b) => Math.max(a, b), 0);
  const want = w.snaps.get(at);
  if (!want) expect.fail(`${where}: no state of O at mark ${mark}`);
  expect(mirrored(w.h), `${where} (mark ${mark})`).toEqual(want);
}

/** Runs one order (its steps by name) from a fresh world; throws at the first violation. */
async function runOrder(order: string[], seed: Seed, separate: boolean, mark: boolean): Promise<void> {
  const w = await world(seed, separate);
  try {
    check(w, "start", mark);
    for (const [i, st] of order.entries()) {
      if (!enabled(w).includes(st)) throw new Error(`step ${st} is not enabled after ${order.slice(0, i).join(", ")}`);
      await step(w, st);
      check(w, order.slice(0, i + 1).join(", "), mark);
    }
    await quiesce(w);
    expect(mirrored(w.h), `${order.join(", ")}, drained`).toEqual(projection(w.o));
  } finally {
    await settle(w);
    release(seed, w);
  }
}

/** Releases a sender left waiting on its gate (its run ends): the world can go back to the pool. */
async function settle(w: World) {
  for (const s of Object.values(w.senders)) if (s.gate && s.phase !== "done") s.gate.reject(new Error("abandoned"));
  await Promise.all(Object.values(w.senders).map((s) => s.run?.catch(() => undefined)));
}

/**
 * Every complete order under `start` (each checked as it ends), or the first failing one with its assertion's message
 * (`mark`: with the prefix invariant). Any other error (the harness's) is thrown.
 */
async function explore(start: string[], seed: Seed = (q) => q, separate = false, mark = true): Promise<{ orders: number; failed: string[] | null; error?: string }> {
  let orders = 0;
  let error: string | undefined;
  const go = async (path: string[]): Promise<string[] | null> => {
    // The steps enabled after `path`: replayed from a fresh world (cheap: the shards are pooled).
    const w = await world(seed, separate);
    let next: string[];
    try {
      for (const st of path) await step(w, st);
      next = enabled(w);
    } finally {
      await settle(w);
      release(seed, w);
    }
    if (!next.length) {
      orders++;
      try {
        await runOrder(path, seed, separate, mark);
        return null;
      } catch (e) {
        if (!(e instanceof Error) || e.name !== "AssertionError") throw e;
        error = e.message;
        return path;
      }
    }
    for (const st of next) {
      const f = await go([...path, st]);
      if (f) return f;
    }
    return null;
  };
  const failed = await go(start);
  return { orders, failed, ...(error ? { error } : {}) };
}

/** The walk split by its first two steps (only W1 is enabled first: the pair starts empty), with each part's exact count. */
const PARTS: Array<[string[], number]> = [
  [["W1", "W2"], 3120],
  [["W1", "F:start"], 2976],
  [["W1", "A:start"], 2976],
];

const SEEDS: Record<string, { seed: Seed; separate?: boolean; mark?: false; at: number; error: RegExp }> = {
  // The flush as its own channel: H applies its batch outside the queue's mark (what D-93 replaced). Walked with what H
  // lists alone (no prefix invariant): an older batch applied after a newer one lists a removed member again.
  "the flush as a separate channel": { seed: (q) => q, separate: true, mark: false, at: 169, error: /F:deliver: H's mirror went back to an earlier state of O/ },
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

  it("the parts are the whole walk: W1 first, then every step enabled after it", async () => {
    const w = await world((q) => q, false);
    expect(enabled(w)).toEqual(["W1"]);
    await step(w, "W1");
    expect(enabled(w)).toEqual(PARTS.map(([p]) => p[1]));
    await settle(w);
    expect(PARTS.reduce((a, [, n]) => a + n, 0)).toBe(9072);
  });

  it.each(Object.entries(SEEDS))("seeded: %s is caught by its order number, and by what it names", async (_name, { seed, separate, mark, at, error }) => {
    const r = await explore([], seed, separate ?? false, mark ?? true);
    expect(r.failed).not.toBeNull();
    expect(r.orders).toBe(at);
    expect(r.error).toMatch(error);
  });
});
