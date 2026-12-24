/**
 * #235 slice 5b (docs/design/auth-commands.md §9): session events on the code itself over `node:sqlite`, both sides: the
 * journal's triggers on Better Auth's own tables (`session-journal.ts`), the Auth object's queue (the runtime's
 * `auth-session-out.ts`, `auth-sync-out.ts`) and the app shard's inbox (`auth-session-inbox.ts`).
 *
 * - what is journaled, and what an event shows, for each shape of tables;
 * - a seeded random walk: writes, conversions, deliveries (their answer lost, too), a lost inbox entry, a restore of the
 *   Auth object or of an app shard. What the subscriber holds of a user is always one of the states that user went
 *   through, never an earlier one than before; and once everything is delivered, the state the user is in.
 */
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins";
import { describe, expect, it, vi } from "vitest";
import { dateMsSql } from "../../src/date-sql.ts";
import { schemaDDL } from "../../src/ddl.ts";
import { SESSION_IP_MAX, SESSION_JOURNAL_TABLE, SESSION_USER_AGENT_MAX, sessionJournalDDL, sessionJournalDropDDL, sessionSource, type SessionImage } from "../../src/session-journal.ts";
import { SESSION_EVENTS, type SessionEventKind } from "../../src/session-events.ts";
import * as inbox from "../../../runtime/src/auth-session-inbox.ts";
import * as out from "../../../runtime/src/auth-session-out.ts";
import { SYNC_TOMBSTONE_MS } from "../../../runtime/src/auth-inbox.ts";
import { announceLineage, BEHIND, DRAIN_BYTES, DRAIN_FRESH, DRAIN_IN_FLIGHT, DRAIN_RETRIES, DRAIN_SPACING_MS, drainTargets, type AuditCursor, type DrainPace, type SendAnswer } from "../../../runtime/src/auth-sync-out.ts";
import type { OpenSends } from "../../../runtime/src/slow-sends.ts";
import { open, type Db } from "./walk.ts";

const ALL: SessionEventKind[] = ["create", "update", "delete"];
const T0 = 1_700_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const base = { plugins: [organization({ teams: { enabled: true } })] } satisfies BetterAuthOptions;
const auth = (options: BetterAuthOptions = base, kinds: readonly SessionEventKind[] = ALL) => open({}, [...schemaDDL(options), ...sessionJournalDDL(options, kinds), ...out.SESSION_OUT_DDL]);
const addUser = (h: Db, id: string | number) => h.sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'U', ?, 0, ?, ?)`, id, `${id}@example.com`, iso(T0), iso(T0));
const addSession = (h: Db, id: string | number, userId: string | number, more: Record<string, unknown> = {}) => {
  const row = { id, userId, token: `secret-${id}`, createdAt: iso(T0 + 1), updatedAt: iso(T0 + 1), expiresAt: iso(T0 + 2_345), ipAddress: "203.0.113.7", userAgent: "ua", ...more };
  h.sql.exec(`INSERT INTO "session" (${Object.keys(row).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
};
const journal = (h: Db) => h.peek(`SELECT "kind", "user_id", "data" FROM "${SESSION_JOURNAL_TABLE}" ORDER BY "seq"`).map((r) => ({ kind: r.kind, user: r.user_id, session: r.data === null ? null : (JSON.parse(String(r.data)) as SessionImage) }));
const IMAGE: SessionImage = { id: "s1", userId: "u1", createdAt: T0 + 1, expiresAt: T0 + 2_345, ipAddress: "203.0.113.7", userAgent: "ua", activeOrganizationId: null, activeTeamId: null };
const FN = "sessions:onEvent";

describe("the journal", () => {
  it("one name on both sides", () => {
    expect(SESSION_JOURNAL_TABLE).toBe(out.SESSION_JOURNAL_TABLE);
    expect(SESSION_EVENTS).toBe(out.SESSION_EVENTS);
  });

  it("has the eight fields of the row as written, a delete's as it was, and never the token", () => {
    const h = auth();
    addUser(h, "u1");
    addSession(h, "s1", "u1");
    h.sql.exec(`UPDATE "session" SET "activeOrganizationId" = 'o1' WHERE "id" = 's1'`);
    h.sql.exec(`DELETE FROM "session" WHERE "id" = 's1'`);
    expect(journal(h)).toEqual([
      { kind: "create", user: "u1", session: IMAGE },
      { kind: "update", user: "u1", session: { ...IMAGE, activeOrganizationId: "o1" } },
      { kind: "delete", user: "u1", session: { ...IMAGE, activeOrganizationId: "o1" } },
    ]);
    expect(JSON.stringify(h.peek(`SELECT * FROM "${SESSION_JOURNAL_TABLE}"`))).not.toContain("secret-");
  });

  it("an update that changes nothing an event shows is not journaled; an unlisted kind never is", () => {
    const h = auth();
    addUser(h, "u1");
    addSession(h, "s1", "u1");
    h.sql.exec(`UPDATE "session" SET "updatedAt" = ?, "token" = 'secret-rotated' WHERE "id" = 's1'`, iso(T0 + 9));
    expect(journal(h).map((r) => r.kind)).toEqual(["create"]);
    const d = auth(base, ["create", "delete"]);
    addUser(d, "u1");
    addSession(d, "s1", "u1");
    d.sql.exec(`UPDATE "session" SET "expiresAt" = ? WHERE "id" = 's1'`, iso(T0 + 9_999));
    d.sql.exec(`DELETE FROM "session" WHERE "id" = 's1'`);
    expect(journal(d).map((r) => r.kind)).toEqual(["create", "delete"]);
  });

  it("a user's delete comes after those of the sessions its cascade deletes", () => {
    const h = auth();
    addUser(h, "u1");
    addSession(h, "s1", "u1");
    addSession(h, "s2", "u1");
    h.sql.exec(`DELETE FROM "user" WHERE "id" = 'u1'`);
    const kinds = journal(h).map((r) => r.kind);
    expect(kinds).toEqual(["create", "create", "delete", "delete", "gone"]);
  });

  it("reads renamed tables and columns, integer ids as text, a config without organizations, and cuts what a client chooses", () => {
    const options = { user: { modelName: "people" }, session: { modelName: "logins", fields: { userId: "person", ipAddress: "ip" } }, advanced: { database: { generateId: "serial" as const } } } satisfies BetterAuthOptions;
    const h = auth(options);
    h.sql.exec(`INSERT INTO "people" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (7, 'U', 'u@example.com', 0, ?, ?)`, iso(T0), iso(T0));
    h.sql.exec(`INSERT INTO "logins" ("id", "person", "token", "createdAt", "updatedAt", "expiresAt", "ip", "userAgent") VALUES (3, 7, 't', ?, ?, 'not a date', ?, ?)`, iso(T0 + 1), iso(T0), "9".repeat(5_000), "x".repeat(5_000));
    const image = { ...IMAGE, id: "3", userId: "7", expiresAt: 0, ipAddress: "9".repeat(SESSION_IP_MAX), userAgent: "x".repeat(SESSION_USER_AGENT_MAX) };
    expect(journal(h)).toEqual([{ kind: "create", user: "7", session: image }]);
    const src = sessionSource({ sql: h.sql, options, sub: { to: () => "app:x", fn: FN, kinds: ALL }, self: 0 });
    expect(src.sessions("7", 10)).toEqual([image]);
    expect(src.sessions("8", 10)).toBeNull();
  });

  it("without a subscription no trigger is left, so a session's writes add no row", () => {
    const h = auth();
    for (const q of sessionJournalDropDDL()) h.db.exec(q);
    addUser(h, "u1");
    addSession(h, "s1", "u1");
    h.sql.exec(`DELETE FROM "user" WHERE "id" = 'u1'`);
    expect(journal(h)).toEqual([]);
    expect(h.peek(`SELECT "name" FROM sqlite_master WHERE type = 'trigger'`)).toEqual([]);
  });

  it("dates in ms, to the millisecond", () => {
    const h = open({}, []);
    for (const ms of [T0 + 1, T0 + 999, 1_699_999_999_999]) expect(h.peek(`SELECT ${dateMsSql("?1")} AS ms`, iso(ms))[0]!.ms).toBe(ms);
  });
});

describe("the queue", () => {
  const world = (to: (s: { id: string; userId: string; createdAt: number }) => string = () => "app:x") => {
    const h = auth();
    const src: out.SessionSource = sessionSource({ sql: h.sql, options: base, sub: { to, fn: FN, kinds: ALL }, self: 0 });
    const queue = () => h.peek(`SELECT "shard", "args" FROM "${out.SESSION_OUTBOX}" ORDER BY "seq"`).map((r) => ({ shard: String(r.shard), ...(JSON.parse(String(r.args)) as inbox.SessionRowArgs) }));
    const convert = (now = T0) => h.tx(() => out.convertSessions(h.sql, src, now));
    return { h, src, queue, convert };
  };

  it("numbers a user's events per target, and tells their end to each target once", () => {
    const w = world((s) => `app:${s.id}`);
    addUser(w.h, "u1");
    addSession(w.h, "x", "u1");
    addSession(w.h, "y", "u1");
    w.h.sql.exec(`DELETE FROM "session" WHERE "id" = 'x'`);
    w.h.sql.exec(`DELETE FROM "user" WHERE "id" = 'u1'`);
    w.convert();
    expect(w.queue().map((r) => [r.shard, r.kind, r.sev])).toEqual([["app:x", "create", 1], ["app:y", "create", 1], ["app:x", "delete", 2], ["app:y", "delete", 2], ["app:x", "userGone", 3], ["app:y", "userGone", 3]]);
    // Imported again under the same id: the numbering goes on, and their next end is told again.
    addUser(w.h, "u1");
    addSession(w.h, "x", "u1");
    w.h.sql.exec(`DELETE FROM "user" WHERE "id" = 'u1'`);
    w.convert();
    expect(w.queue().slice(6).map((r) => [r.shard, r.kind, r.sev])).toEqual([["app:x", "create", 4], ["app:x", "delete", 5], ["app:x", "userGone", 6]]);
  });

  it("only a target's first row has a due time: the rows behind it add no entry to the index a pass reads", () => {
    const w = world((s) => `app:${s.id[0]}`);
    addUser(w.h, "u1");
    for (const id of ["x1", "x2", "y1", "x3"]) addSession(w.h, id, "u1");
    w.convert();
    expect(w.h.peek(`SELECT "shard", "next_at" FROM "${out.SESSION_OUTBOX}" ORDER BY "seq"`).map((r) => [r.shard, r.next_at])).toEqual([["app:x", 0], ["app:x", BEHIND], ["app:y", 0], ["app:x", BEHIND]]);
  });

  it("a resync comes behind what the user's journal holds, says what is there now, and leaves the other users' rows", () => {
    const w = world();
    for (const u of ["u1", "u2"]) addUser(w.h, u);
    addSession(w.h, "s1", "u1", { expiresAt: iso(T0 + 10) });
    addSession(w.h, "s3", "u2");
    addSession(w.h, "s2", "u1", { expiresAt: iso(T0 + 20) });
    w.h.tx(() => out.resyncSessions(w.h.sql, w.src, "app:x", [{ userId: "u1", reason: "gap" }, { userId: "nobody", reason: "gap" }], T0));
    expect(w.queue()).toMatchObject([
      { kind: "create", userId: "u1", sev: 1 },
      { kind: "create", userId: "u1", sev: 2 },
      { kind: "sessionsResync", userId: "u1", sev: 2, reason: "gap", sessions: [{ ...IMAGE, id: "s2", expiresAt: T0 + 20 }, { ...IMAGE, expiresAt: T0 + 10 }] },
      { kind: "sessionsResync", userId: "nobody", sev: 0, sessions: [], deleted: true },
    ]);
    expect(JSON.stringify(w.queue())).not.toContain("secret-");
    expect(journal(w.h).map((r) => r.user)).toEqual(["u2"]);
  });

  it("a resync has only the target's sessions, at most 500", () => {
    const w = world((s) => (s.id.startsWith("y") ? "app:y" : "app:x"));
    addUser(w.h, "u1");
    for (let i = 0; i < out.SESSION_RESYNC_MAX; i++) addSession(w.h, `x${i}`, "u1", { expiresAt: iso(T0 + i) });
    w.h.tx(() => out.resyncSessions(w.h.sql, w.src, "app:x", [{ userId: "u1", reason: "gap" }], T0));
    expect(w.queue().at(-1)).not.toHaveProperty("truncated");
    addSession(w.h, "y", "u1", { expiresAt: iso(T0 + 1_000) });
    w.h.tx(() => out.resyncSessions(w.h.sql, w.src, "app:x", [{ userId: "u1", reason: "gap" }], T0));
    const last = w.queue().at(-1) as Extract<inbox.SessionRowArgs, { kind: "sessionsResync" }>;
    expect(last.truncated).toBe(true);
    expect(last.sessions.map((s) => s.id)).not.toContain("y");
    expect(last.sessions).toHaveLength(out.SESSION_RESYNC_MAX - 1);
  });

  it("a `to` that throws or names no shard converts nothing: the journal keeps the page", () => {
    let answer: () => unknown = () => "app:x";
    const w = world(() => answer() as string);
    addUser(w.h, "u1");
    addSession(w.h, "s1", "u1");
    for (const bad of [() => "", () => 7, () => { throw new Error("no"); }]) {
      answer = bad;
      expect(() => w.convert()).toThrow();
      expect(journal(w.h)).toHaveLength(1);
      expect(w.queue()).toEqual([]);
    }
    answer = () => "app:x";
    w.convert();
    expect(w.queue()).toHaveLength(1);
  });

  it("a `to` that names a shard kind the schema does not declare converts nothing either; `global`, or a schema that declares none, is taken", () => {
    let target = "nope:x";
    const w = world(() => target);
    w.src.kinds = new Set(["app"]);
    addUser(w.h, "u1");
    addSession(w.h, "s1", "u1");
    expect(() => w.convert()).toThrow(`answered "nope:x", a shard kind the schema does not declare`);
    expect([journal(w.h).length, w.queue().length]).toEqual([1, 0]);
    target = "global:main";
    w.convert();
    target = "nope:x";
    w.src.kinds = null;
    addSession(w.h, "s2", "u1");
    w.convert();
    expect(w.queue().map((r) => r.shard)).toEqual(["global:main", "nope:x"]);
  });

  it("a deleted user's resync is dated their deletion, not its answer: 0 for one not known here any more", () => {
    const w = world();
    addUser(w.h, "u1");
    addSession(w.h, "s1", "u1");
    w.h.sql.exec(`DELETE FROM "user" WHERE "id" = 'u1'`);
    w.convert();
    const gone = Number(w.h.peek(`SELECT "gone_at" FROM "${out.SESSION_SEV_TABLE}" WHERE "userId" = 'u1'`)[0]!.gone_at);
    const later = gone + 20 * 86_400_000;
    const ask = (userId: string) => {
      w.h.tx(() => out.resyncSessions(w.h.sql, w.src, "app:x", [{ userId, reason: "gap" }], later));
      return w.queue().at(-1);
    };
    expect(w.queue().at(-1)).toMatchObject({ kind: "userGone", at: gone });
    expect(ask("u1")).toMatchObject({ kind: "sessionsResync", deleted: true, at: gone });
    expect(ask("u1")).toMatchObject({ deleted: true, at: gone }); // asked again, still that date
    expect(ask("nobody")).toMatchObject({ deleted: true, at: 0 });
    // Deleted with no event saying so yet (no journal row: a table emptied by hand): from now.
    addUser(w.h, "u2");
    addSession(w.h, "s2", "u2");
    w.convert();
    w.h.sql.exec(`DELETE FROM "user" WHERE "id" = 'u2'`);
    w.h.db.exec(`DELETE FROM "${SESSION_JOURNAL_TABLE}"`);
    expect(ask("u2")).toMatchObject({ deleted: true, at: later });
  });

  it("a new lineage is announced with a tip only to an app shard with nothing waiting here", async () => {
    const w = world((s) => `app:${s.id}`);
    addUser(w.h, "u1");
    for (const id of ["x", "y"]) addSession(w.h, id, "u1");
    w.convert();
    w.h.db.exec(`DELETE FROM "${out.SESSION_OUTBOX}" WHERE "shard" = 'app:x'`); // delivered
    const told: Array<[string, number | undefined]> = [];
    const announce = () => announceLineage({ sql: w.h.sql, queue: out.SESSION_QUEUE, source: 0, after: "", timeoutMs: 1_000, lineage: { epoch: "e", why: "generation", fn: FN }, send: async (t, _rows, l) => (told.push([t, l.tip]), 0) });
    expect(await announce()).toEqual({ after: null, failed: [], out: [] });
    expect(told).toEqual([["app:x", 1]]);
    w.h.db.exec(`DELETE FROM "${out.SESSION_OUTBOX}"`);
    await announce();
    expect(told.slice(1)).toEqual([["app:x", 1], ["app:y", 2]]);
  });

  it("an announcement's late answer counts until the timeout, under the lineage it was sent under (#597)", async () => {
    const w = world((s) => `app:${s.id}`);
    addUser(w.h, "u1");
    addSession(w.h, "x", "u1");
    w.convert();
    w.h.db.exec(`DELETE FROM "${out.SESSION_OUTBOX}"`);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const run = async (answer: SendAnswer, current = true) => {
      const said: unknown[] = [];
      const open: OpenSends = new Set();
      let release!: (a: SendAnswer) => void;
      const held = new Promise<SendAnswer>((r) => (release = r));
      const late = { waitMs: 5, open, current: () => current, told: (t: string) => void said.push(t) };
      const r = await announceLineage({ sql: w.h.sql, queue: out.SESSION_QUEUE, source: 0, after: "", timeoutMs: 5_000, lineage: { epoch: "e", why: "generation", fn: FN }, send: () => held, late, onEnd: (e) => said.push(e.why) });
      expect([r.failed, r.out, said, open.size]).toEqual([["app:x"], ["app:x"], [], 1]);
      release(answer);
      await Promise.all([...open].map((s) => s.done));
      return said;
    };
    expect(await run(0)).toEqual(["app:x"]);
    expect(await run({ refused: "stale_epoch", epoch: "f" })).toEqual(["refused", "app:x"]);
    expect(await run(0, false)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("forgets a deleted user after 37 days, but never the last row to a target", () => {
    // The app shard's tombstone (30 days) is over by a week, whichever of the two clocks is late.
    expect(out.SESSION_GONE_MS).toBeGreaterThanOrEqual(SYNC_TOMBSTONE_MS + 7 * 86_400_000);
    const w = world();
    const sev = () => w.h.peek(`SELECT "userId", "pseq" FROM "${out.SESSION_SEV_TABLE}" ORDER BY "userId"`).map((r) => r.userId);
    for (const u of ["u1", "u2"]) {
      addUser(w.h, u);
      addSession(w.h, `s-${u}`, u);
      w.h.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, u);
    }
    w.convert();
    const at = Date.now();
    w.h.tx(() => out.pruneSessions(w.h.sql, at + out.SESSION_GONE_MS - 60_000));
    expect(sev()).toEqual(["u1", "u2"]);
    w.h.tx(() => out.pruneSessions(w.h.sql, at + out.SESSION_GONE_MS + 60_000));
    expect(sev()).toEqual(["u2"]);
    w.h.tx(() => out.pruneSessions(w.h.sql, at + 3 * out.SESSION_GONE_MS));
    expect(sev()).toEqual(["u2"]);
  });
});

describe("one pass of the queue (`drainTargets`)", () => {
  /** A queue with a row for each of `targets`, and a pass at `now` whose targets in `down` fail. */
  const queueOf = () => {
    const seen: string[] = [];
    const h = open({ sql: (q) => (seen.push(q), q) }, out.SESSION_OUT_DDL);
    const add = (target: string, o: { at?: number; attempts?: number; args?: string } = {}) => h.sql.exec(`INSERT INTO "${out.SESSION_OUTBOX}" (key, fn, shard, event, args, attempts, next_at, created_at) VALUES ('k', 'f', ?, 'create', ?, ?, ?, 0)`, target, o.args ?? `{"key":"k"}`, o.attempts ?? 0, o.at ?? 0);
    const down = new Set<string>();
    const state = { now: T0, flying: 0, most: 0, sent: [] as string[] };
    const pace: DrainPace = { fresh: 0, retry: 0 };
    const pass = async (batch = 50) => {
      state.sent = [];
      const next = await drainTargets({
        sql: h.sql, queue: out.SESSION_QUEUE, tx: h.tx, now: () => state.now, batch, delay: () => 60_000, warnAfter: 1e9, pace,
        send: async (t, rows) => {
          state.sent.push(t);
          state.most = Math.max(state.most, ++state.flying);
          await new Promise((r) => setTimeout(r));
          state.flying--;
          if (down.has(t)) throw new Error("down");
          return rows.at(-1)!.pseq;
        },
      });
      return next === null ? null : next - state.now;
    };
    return { h, add, down, state, pass, seen, left: () => h.peek(`SELECT 1 FROM "${out.SESSION_OUTBOX}"`).length };
  };
  const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `app:${prefix}${i}`);

  it("sends to a bounded number of targets, a bounded number at a time, and goes on at once while they answer", async () => {
    const w = queueOf();
    for (const t of names("x", 2 * DRAIN_FRESH + 1)) w.add(t);
    for (const left of [DRAIN_FRESH + 1, 1]) {
      expect(await w.pass()).toBeLessThanOrEqual(0);
      expect(w.left()).toBe(left);
    }
    expect(w.state.most).toBe(DRAIN_IN_FLIGHT);
    expect(await w.pass()).toBeNull();
  });

  it("goes on without a target slower than the wait; its answer still confirms the rows it carried, under the lineage they were sent under (#597)", async () => {
    for (const how of ["answers", "another lineage", "refuses", "fails"] as const) {
      const w = queueOf();
      w.add("app:slow");
      w.add("app:ok");
      const open: OpenSends = new Set();
      const [ends, due] = [[] as string[], [] as Array<number | null>];
      let release!: (a: SendAnswer) => void;
      let fail!: (e: Error) => void;
      const held = new Promise<SendAnswer>((r, no) => ((release = r), (fail = no)));
      const next = await drainTargets({
        sql: w.h.sql, queue: out.SESSION_QUEUE, tx: w.h.tx, now: () => T0, batch: 50, delay: () => 60_000, warnAfter: 1e9, timeoutMs: 10_000, onEnd: (e) => ends.push(e.why),
        late: { waitMs: 5, open, current: () => how !== "another lineage", then: (at) => void due.push(at) },
        send: async (t, rows) => (t === "app:slow" ? held : rows.at(-1)!.pseq),
      });
      const rows = () => w.h.peek(`SELECT "seq", "shard", "attempts", "next_at" FROM "${out.SESSION_OUTBOX}" ORDER BY "seq"`);
      // The other was served; this one is not due before its timeout, so no second send is out.
      const waiting = { seq: 1, shard: "app:slow", attempts: 1, next_at: T0 + 70_000 };
      expect([next, rows()]).toEqual([T0 + 70_000, [waiting]]);
      w.add("app:slow", { at: BEHIND }); // written while it is out
      if (how === "fails") fail(new Error("down"));
      else release(how === "refuses" ? ({ refused: "stale_epoch", epoch: "f" }) : 1);
      await Promise.all([...open].map((s) => s.done));
      const behind = { seq: 3, shard: "app:slow", attempts: 0, next_at: BEHIND };
      expect([rows(), ends, due], how).toEqual(
        how === "answers" ? [[{ ...behind, next_at: 0 }], [], [0]]
        : how === "another lineage" ? [[waiting, behind], [], []]
        : how === "refuses" ? [[waiting, behind], ["refused"], [T0 + 70_000]]
        : [[{ ...waiting, next_at: T0 + 60_000 }, behind], [], [T0 + 60_000]],
      );
    }
  });

  it("holds a bounded size of events in memory, and fails when the storage refuses an outcome", async () => {
    const w = queueOf();
    const big = JSON.stringify({ key: "k", x: "x".repeat(DRAIN_BYTES / 4) });
    for (const t of names("x", 9)) w.add(t, { args: big });
    await w.pass();
    expect([w.state.most, w.left()]).toEqual([4, 0]);
    w.add("app:x");
    const { tx } = w.h;
    w.h.tx = () => { throw new Error("disk"); };
    await expect(w.pass()).rejects.toThrow("disk");
    w.h.tx = tx;
    expect([w.state.flying, w.left()]).toEqual([0, 1]);
  });

  it("targets that keep failing take a bounded part of a pass, then wait; one that never failed is sent to at once, before them", async () => {
    const w = queueOf();
    const failing = names("down", 3 * DRAIN_RETRIES);
    for (const t of failing) (w.add(t, { at: 1, attempts: 3 }), w.down.add(t));
    expect(await w.pass()).toBe(DRAIN_SPACING_MS);
    expect(w.state.sent).toHaveLength(DRAIN_RETRIES);
    // Woken before that by another's event: only that one is sent.
    w.state.now += 10;
    w.add("app:up");
    expect(await w.pass()).toBe(DRAIN_SPACING_MS - 10);
    expect(w.state.sent).toEqual(["app:up"]);
    w.state.now += DRAIN_SPACING_MS;
    w.add("app:up");
    await w.pass();
    expect(w.state.sent).toEqual(["app:up", ...failing.slice(DRAIN_RETRIES, 2 * DRAIN_RETRIES)]);
    // Up again: no wait between the passes.
    w.down.clear();
    w.state.now += 60_000;
    while (w.left()) expect((await w.pass()) ?? 0).toBeLessThanOrEqual(0);
  });

  it("a full pass of first tries that mostly fails waits too; a short one leaves each target to its own backoff", async () => {
    const w = queueOf();
    for (const t of names("down", DRAIN_FRESH + 1)) (w.add(t), w.down.add(t));
    expect(await w.pass()).toBe(DRAIN_SPACING_MS);
    expect(await w.pass()).toBe(60_000);
    expect(w.state.sent).toEqual([`app:down${DRAIN_FRESH}`]);
  });

  it("never scans the queue: every read goes through an index, and a target's rows after its first are not among the due ones", async () => {
    const w = queueOf();
    for (const t of ["app:x", "app:x", "app:y"]) w.add(t);
    w.down.add("app:y");
    w.seen.length = 0;
    await w.pass(1);
    const reads = w.seen.filter((q) => /FROM "?_ember_session_outbox/.test(q));
    expect(reads.length).toBeGreaterThan(5);
    for (const q of new Set(reads)) {
      const plan = w.h.peek(`EXPLAIN QUERY PLAN ${q}`, ...Array.from({ length: q.split("?").length - 1 }, () => 1)).map((r) => String(r.detail));
      expect(plan.filter((d) => /^SCAN (?!CONSTANT)/.test(d)), q).toEqual([]);
      if (/"next_at" (<=|>|=) /.test(q) && /^SELECT/.test(q)) expect(plan.join("; "), q).toContain(`${out.SESSION_OUTBOX}_due`);
    }
  });

  it("a queue an older runtime wrote (each row with its own time) keeps each target's order, one delivery at a time", async () => {
    const w = queueOf();
    for (let i = 0; i < 3; i++) for (const t of ["app:x", "app:y"]) w.add(t, { at: T0 - 5 + i });
    w.down.add("app:y");
    expect(await w.pass(1)).toBeLessThanOrEqual(0);
    expect(w.state.sent).toEqual(["app:x", "app:y"]);
    expect(w.h.peek(`SELECT "shard", "next_at" FROM "${out.SESSION_OUTBOX}" ORDER BY "shard", "seq"`).map((r) => [r.shard, r.next_at])).toEqual([["app:x", 0], ["app:x", BEHIND], ["app:y", T0 + 60_000], ["app:y", BEHIND], ["app:y", BEHIND]]);
    await w.pass(1);
    expect(await w.pass(1)).toBe(60_000);
    expect(w.left()).toBe(3);
  });
});

// ------------------------------------------------------------------------------------------------ the walk

type Held = Record<string, SessionImage>;
const canonical = (sessions: Iterable<SessionImage>) => JSON.stringify([...sessions].sort((a, b) => (a.id < b.id ? -1 : 1)));

/** A copy of every table and counter, and the way back to it: what a point-in-time restore does. */
function pointOf(d: Db) {
  const names = d.peek(`SELECT "name" FROM sqlite_master WHERE type = 'table' AND "name" NOT LIKE 'sqlite_%'`).map((r) => String(r.name));
  const copy = names.map((n) => [n, d.peek(`SELECT * FROM "${n}"`)] as const);
  const sequence = d.peek(`SELECT "name", "seq" FROM sqlite_sequence`);
  return () => {
    const triggers = d.peek(`SELECT "name", "sql" FROM sqlite_master WHERE type = 'trigger'`);
    d.db.exec("PRAGMA foreign_keys = OFF");
    for (const t of triggers) d.db.exec(`DROP TRIGGER "${String(t.name)}"`);
    for (const [n, rows] of copy) {
      d.db.exec(`DELETE FROM "${n}"`);
      for (const r of rows) d.sql.exec(`INSERT INTO "${n}" (${Object.keys(r).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
    }
    d.db.exec(`DELETE FROM sqlite_sequence`);
    for (const r of sequence) d.sql.exec(`INSERT INTO sqlite_sequence ("name", "seq") VALUES (?, ?)`, r.name, r.seq);
    for (const t of triggers) d.db.exec(String(t.sql));
    d.db.exec("PRAGMA foreign_keys = ON");
  };
}

const USERS = ["u1", "u2", "u3"];
const TARGETS = ["app:x", "app:y"];
async function walk(seed: number, steps: number) {
  let s = seed;
  const rnd = (n: number) => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0), (s >>> 8) % n);
  const pick = <T>(xs: readonly T[]) => xs[rnd(xs.length)]!;
  const h = auth();
  const src = sessionSource({ sql: h.sql, options: base, sub: { to: (x) => TARGETS[x.createdAt % 2]!, fn: FN, kinds: ALL }, self: 0 });
  let now = T0;
  let ids = 0;
  let epochs = 0;
  const epochOf = () => (++epochs).toString(16).padStart(32, "0");
  let epoch = epochOf();
  const trace: string[] = [];
  const lineage = () => ({ epoch, why: "generation" as const, fn: FN });
  /** Every state of each user at each target, in the order they committed. */
  const states = new Map<string, string[]>();
  const stateNow = (userId: string, target: string) => canonical((src.sessions(userId, 1_000) ?? []).filter((x) => src.to(x) === target));
  const commit = (userId: string) => TARGETS.forEach((t) => states.set(`${userId}/${t}`, [...(states.get(`${userId}/${t}`) ?? [canonical([])]), stateNow(userId, t)]));
  const live = () => h.peek(`SELECT "id", "userId" FROM "session" ORDER BY "id"`) as Array<{ id: string; userId: string }>;

  const apps = TARGETS.map((name) => {
    const db = open({}, [...inbox.SESSION_INBOX_DDL, `CREATE TABLE "held" ("userId" TEXT PRIMARY KEY, "sessions" TEXT NOT NULL)`, `CREATE TABLE "seq" ("n" INTEGER PRIMARY KEY AUTOINCREMENT)`]);
    return { name, db, seen: new Map<string, number>(), owed: null as { mark: number; epoch: string | null; cursor?: AuditCursor | undefined } | null };
  });
  type App = (typeof apps)[number];
  const app = (name: string) => apps.find((a) => a.name === name)!;
  const heldOf = (a: App, userId: string): Held => JSON.parse(String(a.db.peek(`SELECT "sessions" FROM "held" WHERE "userId" = ?`, userId)[0]?.sessions ?? "{}")) as Held;

  const convert = (limit = 1_000) => h.tx(() => out.convertSessions(h.sql, src, now, limit));
  let ended = 0;
  const mint = () => void (epoch = epochOf());
  const send = (lose: boolean) => async (target: string, rows: inbox.SessionDelivery[], l: Parameters<typeof inbox.sessionRecord>[3]) => {
    const a = app(target);
    const answer = a.db.tx(() => inbox.sessionRecord(a.db.driver, 0, JSON.parse(JSON.stringify(rows)) as inbox.SessionDelivery[], l, now));
    if (lose) throw new Error("the answer is lost");
    return answer;
  };
  /** Rows per delivery: one deployment's, so what is sent again after a lost answer is what was sent before. */
  const batch = 1 + (seed % 4);
  const deliver = async (lose = false) => {
    await drainTargets<inbox.SessionRowArgs>({ sql: h.sql, queue: out.SESSION_QUEUE, tx: h.tx, now: () => now, batch, delay: () => 1_000, warnAfter: 1e9, send: send(lose) as never, lineage: lineage(), onEnd: () => (ended++, mint()) });
  };
  const announce = () => announceLineage({ sql: h.sql, queue: out.SESSION_QUEUE, source: 0, after: "", lineage: lineage(), send: send(false), timeoutMs: 5_000, onEnd: () => (ended++, mint()) });
  const apply = (a: App, e: inbox.SessionEntry) => {
    const event = inbox.sessionEvent(e);
    a.db.tx(() => {
      inbox.sessionApplied(a.db.driver, e, now);
      if (!event) return;
      const held = heldOf(a, event.userId);
      if (event.kind === "sessionsResync") for (const k of Object.keys(held)) delete held[k];
      if (event.kind === "sessionsResync") for (const x of event.sessions) held[x.id] = x;
      else if (event.kind === "userGone") for (const k of Object.keys(held)) delete held[k];
      else if (event.kind === "delete") delete held[event.session.id];
      else held[event.session.id] = event.session;
      a.db.sql.exec(`INSERT OR REPLACE INTO "held" ("userId", "sessions") VALUES (?, ?)`, event.userId, JSON.stringify(held));
    });
    if (!event) return;
    // One of the states the user went through, and not an earlier one than the subscriber was at.
    const key = `${event.userId}/${a.name}`;
    const from = a.seen.get(event.userId) ?? 0;
    const at = (states.get(key) ?? [canonical([])]).indexOf(canonical(Object.values(heldOf(a, event.userId))), from);
    if (at < 0) throw new Error(`seed ${seed}: ${key} after ${event.kind} ${e.args.sev} holds a state it was not in since ${from}\n${trace.join("\n")}`);
    a.seen.set(event.userId, at);
  };
  const turn = (a: App) => {
    if (a.owed) {
      const o = a.owed;
      const all = o.cursor?.all === true || o.epoch !== epoch;
      const r = h.tx(() => out.auditSessions(h.sql, src, a.name, all ? 0 : o.mark, all && !o.cursor?.all ? undefined : o.cursor, now, 2));
      a.owed = r.next ? { ...o, cursor: { ...r.next, ...(all ? { all: true } : {}) } } : null;
    }
    a.db.tx(() => inbox.sessionSweep(a.db.driver, now, 2));
    for (const { userId, source } of inbox.sessionDue(a.db.driver, now, 100)) {
      for (;;) {
        const t = a.db.tx(() => inbox.sessionPick(a.db.driver, userId, source, now));
        if (t && "ask" in t) h.tx(() => out.resyncSessions(h.sql, src, a.name, [{ userId, reason: t.ask }], now));
        if (!t || "ask" in t) break;
        apply(a, t.apply);
      }
    }
  };
  /** A point of the Auth object, and how far each history had come. */
  const authPoint = () => ({ back: pointOf(h), at: new Map([...states].map(([k, v]) => [k, v.length])) });
  let hPoint = authPoint();
  const aPoints = new Map(apps.map((a) => [a.name, { back: pointOf(a.db), marks: { mark: 0, epoch: null as string | null } }]));
  const marksOf = (a: App) => inbox.sessionMarks(a.db.driver)[0] ?? { mark: 0, epoch: null };

  const ops: Array<[number, string, () => unknown]> = [
    [10, "create", () => {
      const u = pick(USERS);
      if (!h.peek(`SELECT 1 AS x FROM "user" WHERE "id" = ?`, u).length) addUser(h, u);
      addSession(h, `s${++ids}`, u, { createdAt: iso(T0 + ids), expiresAt: iso(T0 + 1_000 + ids) });
      commit(u);
    }],
    [5, "delete", () => { const x = live(); if (x.length) { const d = pick(x); h.sql.exec(`DELETE FROM "session" WHERE "id" = ?`, d.id); commit(d.userId); } }],
    [4, "update", () => { const x = live(); if (x.length) { const d = pick(x); h.sql.exec(`UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, iso(T0 + 5_000 + rnd(1_000)), d.id); commit(d.userId); } }],
    // The sessions a cascade deletes are events of their own, each a state.
    [1, "deleteUser", () => {
      const u = pick(USERS);
      for (const x of live().filter((r) => r.userId === u)) { h.sql.exec(`DELETE FROM "session" WHERE "id" = ?`, x.id); commit(u); }
      h.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, u);
      commit(u);
    }],
    [8, "convert", () => convert(1 + rnd(4))],
    [8, "deliver", () => deliver()],
    [3, "deliverLost", () => deliver(true)],
    [10, "turn", () => turn(pick(apps))],
    [2, "loseEntry", () => { const a = pick(apps); a.db.db.exec(`DELETE FROM "_ember_auth_session_inbox" WHERE ("userId", "source", "sev", "pseq") IN (SELECT "userId", "source", "sev", "pseq" FROM "_ember_auth_session_inbox" ORDER BY "pseq" LIMIT 1)`); }],
    [4, "clock", () => (now += rnd(2) ? 1_000 : inbox.SESSION_GAP_MS)],
    [1, "pointAuth", () => (hPoint = authPoint())],
    [1, "pointApp", () => { const a = pick(apps); aPoints.set(a.name, { back: pointOf(a.db), marks: marksOf(a) }); }],
    [1, "restoreAuth", async () => {
      hPoint.back();
      // The restored timeline goes on from the point: its queue may still hold what led there.
      for (const [k, v] of states) states.set(k, [...v, ...v.slice(0, hPoint.at.get(k) ?? 1)]);
      hPoint = authPoint();
      mint();
      await announce();
    }],
    [1, "restoreApp", () => {
      const a = pick(apps);
      const p = aPoints.get(a.name)!;
      p.back();
      a.seen.clear();
      a.owed = { ...p.marks };
    }],
  ];
  const total = ops.reduce((n, [w]) => n + w, 0);
  const settle = async () => {
    for (let i = 0; i < 12; i++) {
      now += inbox.SESSION_GAP_MS + 1;
      convert();
      while (h.peek(`SELECT 1 AS x FROM "${out.SESSION_OUTBOX}" LIMIT 1`).length) await deliver();
      await announce();
      for (const a of apps) turn(a);
    }
  };
  for (let i = 0; i < steps; i++) {
    let n = rnd(total);
    const [, name, run] = ops.find(([w]) => (n -= w) < 0)!;
    trace.push(name);
    await run();
  }
  trace.push("settle");
  await settle();
  // A lost entry with no later event is noticed at the user's next one (§9.6's residual): one more each, at each target.
  for (const u of USERS) for (let i = 0; i < 2; i++) {
    if (!h.peek(`SELECT 1 AS x FROM "user" WHERE "id" = ?`, u).length) addUser(h, u);
    addSession(h, `s${++ids}`, u, { createdAt: iso(T0 + ids), expiresAt: iso(T0 + 1_000 + ids) });
    commit(u);
  }
  trace.push("last events");
  await settle();
  for (const a of apps) for (const u of USERS) expect(canonical(Object.values(heldOf(a, u))), `seed ${seed}: ${u} at ${a.name}\n${trace.join(" ")}`).toBe(stateNow(u, a.name));
  expect(h.peek(`SELECT COUNT(*) AS n FROM "${out.SESSION_OUTBOX}"`)[0]!.n).toBe(0);
  return { trace, ended };
}

describe("the walk", () => {
  it.each([0, 1, 2, 3])("a subscriber holds only states its users went through, in their order, and ends with the last (seeds, part %i of 4)", async (part) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ran = new Map<string, number>();
    for (let i = 0; i < 60; i++) {
      const w = await walk(1 + part * 60 + i, 150);
      expect(w.ended, "no lineage ends but by a restore").toBe(0);
      for (const name of w.trace) ran.set(name, (ran.get(name) ?? 0) + 1);
    }
    for (const name of ["loseEntry", "restoreAuth", "restoreApp", "deliverLost", "deleteUser"]) expect(ran.get(name), name).toBeGreaterThan(20);
    vi.restoreAllMocks();
  }, 60_000);
});
