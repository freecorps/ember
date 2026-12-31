// Session events on an app shard (#235 slice 5a, docs/design/auth-commands.md §9), in workerd: real `Shard`s, whose alarm runs
// the app's subscriber, fed by a scripted Auth object (`Source`: the numbering, the queue and the answers of §9.2, as model E
// has them; the real one is slice 5b's). Every wait is on an outcome. The 10-minute gap is passed by moving the stored times
// back (`pass`), never by a shorter bound.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { internalMutation, v, type MutationCtx } from "@freecorps/ember-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FEATURES, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import type { InboxLineage } from "../src/auth-inbox.ts";
import { auditAlso, INBOX_DDL, inboxRecord, type InboxAudit } from "../src/auth-inbox.ts";
import { SESSION_GAP_MS, SESSION_INBOX_DDL, sessionBehind, sessionPick, sessionRecord, sessionSweep, sessionSweeping, type ResyncReason, type SessionDelivery, type SessionEvent, type SessionImage, type SessionRowArgs } from "../src/auth-session-inbox.ts";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { Shard } from "../src/shard.ts";
import { runAlarm } from "./alarms.ts";
import { shardStub, sleep, refuseUnless } from "./helpers.ts";
import { config } from "./worker.ts";

const FN = "sess:onEvent";
/** What the subscriber got, per shard, as committed (its row in `runs`), and the users whose events it refuses. */
const refuse = new Set<string>();
const sess = {
  onEvent: internalMutation({
    args: { kind: v.string(), userId: v.string(), session: v.optional(v.unsafeAny()), sessions: v.optional(v.unsafeAny()), reason: v.optional(v.string()), truncated: v.optional(v.boolean()) },
    handler: ((ctx: MutationCtx, e: SessionEvent) => {
      if (refuse.has(e.userId)) throw new Error("subscriber down");
      ctx.db.insert("runs" as never, { label: JSON.stringify(e), at: ctx.now } as never);
    }) as never,
  }),
};

const image = (userId: string, id: string, more: Partial<SessionImage> = {}): SessionImage => ({ id, userId, createdAt: 1_000, expiresAt: 2_000, ipAddress: "203.0.113.7", userAgent: "ua", activeOrganizationId: null, activeTeamId: null, ...more });
/** An epoch that orders after every one before it. */
let epochs = 0;
const newEpoch = () => (++epochs).toString(16).padStart(32, "0");

/** One Auth object (`k`) and its queue to one app shard. */
class Source {
  epoch = newEpoch();
  why: InboxLineage["why"] = "first";
  pseq = 0;
  live = new Map<string, Map<string, SessionImage>>();
  sev = new Map<string, number>();
  /** Per user, its last row to the shard; deleted users keep theirs. */
  sent = new Map<string, number>();
  /** When each deleted user was deleted. */
  gone = new Map<string, number>();
  queue: SessionDelivery[] = [];
  asks: Array<{ userId: string; reason: ResyncReason }> = [];
  audits: Array<{ mark: number; epoch: string | null }> = [];
  down = false;
  /** Its answers cannot be read by the shard (a session without an expiry), and are delivered as they are asked for. */
  garbled = false;
  constructor(readonly shard: string, readonly k = 0) {
    sources.set(`${shard}/${k}`, this);
  }
  push(userId: string, row: { kind: SessionRowArgs["kind"] } & Record<string, unknown>, sev = this.sev.get(userId) ?? 0) {
    const pseq = this.pseq + 1;
    this.queue.push({ pseq, fn: FN, args: { userId, sev, key: `k${this.epoch.slice(-4)}:${pseq}`, prev: this.pseq, at: Date.now(), ...row } as SessionRowArgs });
    this.pseq = pseq;
    this.sent.set(userId, pseq);
  }
  event(kind: "create" | "update" | "delete", userId: string, id: string, more: Partial<SessionImage> = {}) {
    const mine = this.live.get(userId) ?? new Map<string, SessionImage>();
    this.live.set(userId, mine);
    const s = kind === "delete" ? mine.get(id)! : image(userId, id, more);
    if (kind === "delete") mine.delete(id);
    else mine.set(id, s);
    this.sev.set(userId, (this.sev.get(userId) ?? 0) + 1);
    this.push(userId, { kind, session: s });
  }
  deleteUser(userId: string) {
    this.live.delete(userId);
    this.gone.set(userId, Date.now());
    this.sev.set(userId, (this.sev.get(userId) ?? 0) + 1);
    this.push(userId, { kind: "userGone" });
  }
  resync(userId: string, reason: ResyncReason) {
    const deleted = !this.live.has(userId);
    this.push(userId, { kind: "sessionsResync", sessions: [...(this.live.get(userId)?.values() ?? [])].map((s) => (this.garbled ? { ...s, expiresAt: NaN } : s)), reason, ...(deleted ? { deleted: true, at: this.gone.get(userId) ?? 0 } : {}) });
  }
  /**
   * Delivers what is queued. `lose`: those rows vanish after the shard acknowledged them, as a lost inbox entry does: the rows
   * behind them follow the ones before (`noticed`: they still name them, as rows that never came do).
   */
  async deliver(lose: number[] = [], noticed = false) {
    let prev: number | undefined;
    const rows = this.queue.filter((r) => !lose.includes(r.pseq)).map((r) => {
      const row = noticed || !lose.length ? r : { ...r, args: { ...r.args, prev: prev ?? r.pseq - 1 } as SessionRowArgs };
      prev = r.pseq;
      return row;
    });
    if (!noticed && lose.length && rows[0] && lose.some((p) => p < rows[0]!.pseq)) (rows[0].args as { prev: number }).prev = 0;
    // As the real one: the last row's number, when nothing waits.
    const tip = rows.length ? {} : { tip: Math.max(0, ...this.sent.values()) };
    const answer = await shardStub(this.shard).authSessionEvents(this.shard, this.k, rows, { epoch: this.epoch, why: this.why, fn: FN, ...tip });
    if ("mark" in answer) this.queue = this.queue.filter((r) => r.pseq > answer.mark);
    return answer;
  }
}
const sources = new Map<string, Source>();
const sourceOf = (target: string, k: number) => sources.get(`${target}/${k}`);
/** The hook as slice 5b's answers it: a resync behind everything queued, for each user named; delivered at once. */
const sessionEvents: NonNullable<NonNullable<EmberConfig["auth"]>["sessionEvents"]> = {
  shards: 2,
  resync: async (_env, k, target, users) => {
    const s = sourceOf(target, k)!;
    if (s.down) throw new Error("Auth object down");
    s.asks.push(...users);
    for (const u of users) s.resync(u.userId, u.reason);
    if (s.garbled) await s.deliver();
  },
  audit: async (_env, k, target, mark, _cursor, epoch) => {
    const s = sourceOf(target, k);
    if (!s) return { sent: 0, next: null };
    s.audits.push({ mark, epoch });
    const users = [...s.sent].filter(([, p]) => epoch !== s.epoch || p > mark);
    for (const [u] of users) s.resync(u, "restore");
    return { sent: users.length, next: null };
  },
  targets: async (_env, userId) => [...sources.values()].filter((s) => s.sent.has(userId)).map((s) => s.shard),
};
const profileAudits: Array<{ k: number; target: string; mark: number }> = [];
const appSync: NonNullable<NonNullable<EmberConfig["auth"]>["appSync"]> = {
  shards: 2,
  row: async (_env, id) => ({ user: { id, name: "home" }, uver: 9 }),
  targets: async () => [],
  audit: async (_env, k, target, mark) => (profileAudits.push({ k, target, mark }), { sent: 0, next: null }),
};
const withHook: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), sess }, auth: { ...config.auth!, sessionEvents } };

const inDO = runInDurableObject as unknown as <R>(stub: unknown, f: (instance: Shard, state: DurableObjectState) => R | Promise<R>) => Promise<R>;
const sql = (shard: string, q: string, ...p: unknown[]) => inDO(shardStub(shard), (_i, s) => s.storage.sql.exec(q, ...p).toArray());
const alarm = (shard: string) => runAlarm(shardStub(shard) as never);
const labels = async (shard: string) => (await sql(shard, `SELECT "label" FROM "runs" ORDER BY rowid`).catch(() => [])).map((r) => String(r.label)).filter((l) => l.startsWith("{"));
/** The events the app applied, `kind:user:session` (a resync's sessions joined by `+`). */
const seen = async (shard: string) =>
  (await labels(shard)).map((l) => JSON.parse(l) as SessionEvent).map((e) => (e.kind === "userGone" ? `gone:${e.userId}` : e.kind === "sessionsResync" ? `resync:${e.userId}:${e.sessions.map((s) => s.id).join("+")}:${e.reason}` : `${e.kind}:${e.userId}:${e.session.id}`));
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await f();
    if (ok(got)) return got;
    if (Date.now() > end) throw new Error(`until: no outcome within ${ms} ms (last ${JSON.stringify(got)})`);
    await sleep(20);
  }
}
const last = async (shard: string, user: string) => (await sql(shard, `SELECT "last" FROM "_ember_auth_sev" WHERE "userId" = ?`, user))[0]?.last ?? null;
/** `ms` pass for every user of `shard`: the stored times move back, and the alarm set for one of them runs. */
async function pass(shard: string, ms: number) {
  await sql(shard, `UPDATE "_ember_auth_sev" SET "gap_since" = "gap_since" - ?1, "asked_at" = "asked_at" - ?1, "next_at" = "next_at" - ?1`, ms);
  await sql(shard, `UPDATE "_ember_auth_session_hw" SET "ask_at" = MAX(0, "ask_at" - ?)`, ms);
  await alarm(shard);
}

beforeAll(() => setEmberConfig(withHook));
beforeEach(() => refuse.clear());
afterAll(() => setEmberConfig(config));

describe("session events on an app shard", () => {
  it("one user's events apply in the order they were committed, a session's delete after its update included; a delivery sent again applies nothing twice", async () => {
    const s = new Source("org:se-order");
    s.event("create", "u", "a");
    s.event("update", "u", "a", { activeOrganizationId: "o1" });
    s.event("create", "u", "b");
    s.event("delete", "u", "a");
    const rows = [...s.queue];
    await s.deliver();
    const want = ["create:u:a", "update:u:a", "create:u:b", "delete:u:a"];
    expect(await until(() => seen(s.shard), (l) => l.length >= 4)).toEqual(want);
    s.queue = rows;
    expect(await s.deliver()).toEqual({ mark: 4, key: rows[3]!.args.key });
    await alarm(s.shard);
    expect(await seen(s.shard)).toEqual(want);
    // The delete carries the session as it was when it ended.
    expect(JSON.parse((await labels(s.shard))[3]!)).toEqual({ kind: "delete", userId: "u", session: image("u", "a", { activeOrganizationId: "o1" }) });
    expect(await sql(s.shard, `SELECT 1 FROM "_ember_auth_session_inbox"`)).toEqual([]);
  });

  it("only the session's own fields are stored or passed on: a token, or any field a row should not carry, stops here", async () => {
    const s = new Source("org:se-wire");
    const dirty = { ...image("u", "a"), token: "SECRET-1", twoFactor: "SECRET-2" } as SessionImage;
    s.sev.set("u", 1);
    s.push("u", { kind: "create", session: dirty, token: "SECRET-3" });
    refuse.add("u"); // so the entry stays in the inbox
    await s.deliver();
    await until(() => sql(s.shard, `SELECT "attempts" FROM "_ember_auth_sev"`), (r) => Number(r[0]?.attempts) >= 1);
    const stored = String((await sql(s.shard, `SELECT "args" FROM "_ember_auth_session_inbox"`))[0]!.args);
    expect(stored).not.toContain("SECRET");
    expect(Object.keys((JSON.parse(stored) as { session: object }).session).sort()).toEqual(["activeOrganizationId", "activeTeamId", "createdAt", "expiresAt", "id", "ipAddress", "userAgent", "userId"]);
    refuse.clear();
    await until(() => seen(s.shard), (l) => l.length === 1);
    // The same for a resync's list.
    s.push("u", { kind: "sessionsResync", sessions: [{ ...dirty, id: "b" }], reason: "gap", token: "SECRET-4" }, 2);
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 2);
    expect((await labels(s.shard)).join()).not.toContain("SECRET");
    expect(JSON.parse((await labels(s.shard))[1]!)).toEqual({ kind: "sessionsResync", userId: "u", sessions: [image("u", "b")], reason: "gap" });
  });

  it("a lost event holds its user's later ones and nobody else's; after 10 minutes, not before, the user's sessions are asked for and stand in for it", async () => {
    const s = new Source("org:se-gap");
    s.event("create", "u", "a");
    s.event("create", "u", "b"); // lost once acknowledged
    s.event("create", "u", "c");
    s.event("create", "w", "x");
    await s.deliver([2]);
    expect(await until(() => seen(s.shard), (l) => l.length >= 2)).toEqual(["create:u:a", "create:w:x"]);
    await pass(s.shard, SESSION_GAP_MS - 60_000);
    expect(s.asks).toEqual([]);
    await pass(s.shard, 60_000);
    expect(await until(async () => s.asks, (a) => a.length > 0)).toEqual([{ userId: "u", reason: "gap" }]);
    // An event committed after the answer follows it.
    s.event("delete", "u", "a");
    await s.deliver();
    expect((await until(() => seen(s.shard), (l) => l.length >= 4)).slice(2)).toEqual(["resync:u:a+b+c:gap", "delete:u:a"]);
    expect((await shardStub(s.shard).status(s.shard)).authSessions).toMatchObject({ stuck: 0, sessionResyncs: { count: 1, users: [{ userId: "u", fromSev: 1, toSev: 3, reason: "gap" }] } });
    expect(await sql(s.shard, `SELECT 1 FROM "_ember_auth_session_inbox"`)).toEqual([]);
  });

  it("the missing event arriving within the 10 minutes closes the gap: nothing is asked", async () => {
    const s = new Source("org:se-late");
    s.event("create", "u", "a");
    s.event("create", "u", "b");
    const [first, second] = [s.queue[0]!, s.queue[1]!];
    // Two rows of one queue never swap; a gap that closes by itself is one user's entry written late by hand.
    await shardStub(s.shard).authSessionEvents(s.shard, 0, [{ ...second, pseq: 1 }], { epoch: s.epoch, why: "first", fn: FN });
    await alarm(s.shard);
    expect(await seen(s.shard)).toEqual([]);
    await shardStub(s.shard).authSessionEvents(s.shard, 0, [{ ...first, pseq: 2, args: { ...first.args, prev: 1 } as SessionRowArgs }], { epoch: s.epoch, why: "first", fn: FN });
    expect(await until(() => seen(s.shard), (l) => l.length === 2)).toEqual(["create:u:a", "create:u:b"]);
    await pass(s.shard, SESSION_GAP_MS);
    expect(s.asks).toEqual([]);
  });

  it("an event whose number was applied already, in a new row of the queue, is dropped: nothing waits for it, nothing is asked", async () => {
    const s = new Source("org:se-again");
    s.event("create", "u", "a");
    s.event("create", "u", "b");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 2);
    s.push("u", { kind: "create", session: image("u", "a") }, 1);
    s.resync("u", "restore"); // of the state the shard has already
    expect(await s.deliver()).toMatchObject({ mark: 4 });
    expect(await sql(s.shard, `SELECT "sev" FROM "_ember_auth_session_inbox"`)).toEqual([]);
    s.event("delete", "u", "a");
    await s.deliver();
    expect(await until(() => seen(s.shard), (l) => l.length === 3)).toEqual(["create:u:a", "create:u:b", "delete:u:a"]);
    await pass(s.shard, SESSION_GAP_MS);
    expect(s.asks).toEqual([]);
  });

  it("an Auth object that does not take the request is asked again after its backoff, once for all its users; an event that comes meanwhile applies at once", async () => {
    const s = new Source("org:se-down");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      s.down = true;
      for (const u of ["u", "w"]) for (const id of ["a", "b"]) s.event("create", u, id);
      await s.deliver([1, 3]);
      await alarm(s.shard);
      await pass(s.shard, SESSION_GAP_MS);
      const hw = await until(() => sql(s.shard, `SELECT "ask_tries", "ask_at" FROM "_ember_auth_session_hw"`), (r) => Number(r[0]?.ask_tries) >= 1);
      expect(hw).toHaveLength(1);
      // A resync that arrives by itself (an audit's) is applied without waiting for the backoff.
      s.resync("w", "restore");
      await s.deliver();
      expect(await until(() => seen(s.shard), (l) => l.length === 1)).toEqual(["resync:w:a+b:restore"]);
      s.down = false; // its backoff ends by itself: time passed by hand here would have the shard ask twice
      await until(async () => s.asks, (a) => a.length > 0);
      expect(s.asks).toEqual([{ userId: "u", reason: "gap" }]);
      await s.deliver();
      expect((await until(() => seen(s.shard), (l) => l.length === 2))[1]).toBe("resync:u:a+b:gap");
    } finally {
      error.mockRestore();
    }
  });

  it("a subscriber that keeps throwing for one user holds only that user, is reported after 10 failures and never dropped; a skip passes that one event", async () => {
    const s = new Source("org:se-stuck");
    const warn = vi.spyOn(console, "warn");
    try {
      refuse.add("u");
      s.event("create", "u", "a");
      s.event("create", "w", "x");
      s.event("create", "u", "b");
      await s.deliver();
      expect(await until(() => seen(s.shard), (l) => l.length > 0)).toEqual(["create:w:x"]);
      const stuck = await until(async () => (await shardStub(s.shard).status(s.shard)).authSessions!, (a) => a.stuck > 0);
      expect(stuck.stuckSessionEvents).toMatchObject([{ userId: "u", sev: 1, kind: "create", error: expect.stringContaining("subscriber down") }]);
      expect(stuck.stuckSessionEvents[0]!.attempts).toBeGreaterThanOrEqual(10);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("stuckSessionEvents")).length).toBe(1);
      expect(await shardStub(s.shard).authSessionSkip(s.shard, "w")).toEqual({ notStuck: true });
      refuse.clear();
      const skipped = await shardStub(s.shard).authSessionSkip(s.shard, "u");
      // The alarm may have applied it between the two lines above: then nothing is skipped, and both events are there.
      expect([{ skipped: 1, event: "create" }, { notStuck: true }]).toContainEqual(skipped);
      const after = await until(() => seen(s.shard), (l) => l.includes("create:u:b"));
      expect(after.includes("create:u:a")).toBe("notStuck" in skipped);
    } finally {
      warn.mockRestore();
    }
  });

  it("userGone is a user's last event, and is not skipped without force; the tombstone keeps a repeated answer from the app", async () => {
    const s = new Source("org:se-gone");
    s.event("create", "u", "a");
    s.event("delete", "u", "a");
    s.deleteUser("u");
    await s.deliver();
    expect(await until(() => seen(s.shard), (l) => l.length >= 3)).toEqual(["create:u:a", "delete:u:a", "gone:u"]);
    // The Auth object is restored to a point after the delete: the user is asked for again, and the app is not told twice.
    Object.assign(s, { epoch: newEpoch(), why: "generation", pseq: 0, queue: [] });
    await s.deliver();
    await until(async () => s.asks.length, (n) => n === 1);
    await s.deliver();
    await until(() => last(s.shard, "u"), (l) => l === 3);
    expect(await seen(s.shard)).toHaveLength(3);

    refuse.add("w");
    s.event("create", "w", "x");
    await s.deliver();
    await until(async () => (await shardStub(s.shard).status(s.shard)).authSessions!.stuck, (n) => n === 1);
    await shardStub(s.shard).authSessionSkip(s.shard, "w");
    s.deleteUser("w");
    await s.deliver();
    await until(async () => (await shardStub(s.shard).status(s.shard)).authSessions!.stuck, (n) => n === 1);
    expect(await shardStub(s.shard).authSessionSkip(s.shard, "w")).toEqual({ needsForce: true, event: "userGone", sev: 2 });
    expect(await shardStub(s.shard).authSessionSkip(s.shard, "w", true)).toEqual({ skipped: 2, event: "userGone" });
    expect(await sql(s.shard, `SELECT "kind", "event", "uver" FROM "_ember_auth_skips" ORDER BY rowid`)).toEqual([{ kind: "session", event: "create", uver: 1 }, { kind: "session", event: "userGone", uver: 2 }]);
  });

  it("a user told gone is not told again once the tombstone is over, nor one the app never heard of", async () => {
    const s = new Source("org:se-gone-late");
    s.event("create", "u", "a");
    s.deleteUser("u");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 2);
    // An idle shard, never pruned; then a newer epoch, which asks for everyone held.
    await sql(s.shard, `UPDATE "_ember_auth_sev" SET "gone_at" = "gone_at" - ?`, 31 * 86_400_000);
    Object.assign(s, { epoch: newEpoch(), why: "generation", pseq: 0, queue: [] });
    s.gone.set("u", Date.now() - 31 * 86_400_000);
    s.sev.set("never", 2);
    s.resync("never", "restore");
    await s.deliver();
    await until(async () => s.asks.length, (n) => n === 1);
    await s.deliver();
    await until(() => sql(s.shard, `SELECT COUNT(*) AS n FROM "_ember_auth_resyncs"`), (r) => r[0]!.n === 2);
    expect(await seen(s.shard)).toEqual(["create:u:a", "gone:u"]);
  });

  it("a user the Auth object no longer knows is told to the app as gone; one imported again under the same id 30 days later starts over", async () => {
    const s = new Source("org:se-back");
    s.event("create", "u", "a");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 1);
    s.live.delete("u");
    s.resync("u", "restore");
    s.queue.at(-1)!.args.sev = 2;
    await s.deliver();
    expect((await until(() => seen(s.shard), (l) => l.length === 2))[1]).toBe("gone:u");
    await sql(s.shard, `UPDATE "_ember_auth_sev" SET "gone_at" = "gone_at" - ?`, 31 * 86_400_000);
    s.sev.set("u", 0);
    s.event("create", "u", "z");
    await s.deliver();
    expect((await until(() => seen(s.shard), (l) => l.length === 3))[2]).toBe("create:u:z");
  });

  it("a row it cannot read has that user's sessions asked for instead, and one that names no user is passed over: neither holds what is behind", async () => {
    const s = new Source("org:se-odd");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      s.event("create", "u", "a");
      (s.queue[0]!.args as { kind: string }).kind = "renamed";
      s.push("", { kind: "create", session: image("", "n") }, 1);
      s.event("create", "w", "x");
      await s.deliver();
      expect(await until(() => seen(s.shard), (l) => l.length === 1)).toEqual(["create:w:x"]);
      await until(async () => s.asks.length, (n) => n === 1);
      await s.deliver();
      expect((await until(() => seen(s.shard), (l) => l.length === 2))[1]).toBe("resync:u:a:restore");
    } finally {
      error.mockRestore();
    }
  });
});

describe("what an answer, or a lost row, may not do", () => {
  const quiet = () => [vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
  const loud = (spies: Array<{ mockRestore(): void }>) => spies.forEach((x) => x.mockRestore());

  it("an answer the shard cannot read is asked for again after 10 minutes, not at once, and its user is in the status until one can be read", async () => {
    const s = new Source("org:se-garbled");
    const spies = quiet();
    try {
      s.event("create", "u", "a");
      s.event("create", "w", "x");
      await s.deliver();
      await until(() => seen(s.shard), (l) => l.length === 2);
      s.live.delete("w");
      s.garbled = true;
      Object.assign(s, { epoch: newEpoch(), why: "generation", pseq: 0, queue: [] });
      await s.deliver();
      const status = async () => (await shardStub(s.shard).status(s.shard)).authSessions!;
      const waiting = await until(status, (a) => a.unreadable.count > 0);
      expect(waiting).toMatchObject({ stuck: 0, unreadable: { count: 1, users: [{ userId: "u", since: expect.any(Number) }] } });
      for (let i = 0; i < 5; i++) await alarm(s.shard);
      expect(s.asks.filter((a) => a.userId === "u")).toHaveLength(1);
      // Its later events wait with it.
      s.event("create", "u", "b");
      await s.deliver();
      await alarm(s.shard);
      expect((await seen(s.shard)).filter((l) => l.includes(":u:"))).toEqual(["create:u:a"]);
      s.garbled = false;
      await pass(s.shard, SESSION_GAP_MS);
      await until(async () => s.asks.filter((a) => a.userId === "u").length, (n) => n === 2);
      await s.deliver();
      expect((await until(() => seen(s.shard), (l) => l.some((x) => x.startsWith("resync:u")))).at(-1)).toBe("resync:u:a+b:restore");
      expect((await status()).unreadable).toEqual({ count: 0, users: [] });
    } finally {
      loud(spies);
    }
  });

  it("a row it cannot read behind an answer it can has the sessions asked for once more: the answer does not know of it", async () => {
    const s = new Source("org:se-behind-answer");
    const spies = quiet();
    try {
      s.event("create", "u", "a");
      await s.deliver();
      await until(() => seen(s.shard), (l) => l.length === 1);
      Object.assign(s, { epoch: newEpoch(), why: "generation", pseq: 0, queue: [] });
      await s.deliver();
      await until(async () => s.asks.length, (n) => n === 1);
      s.event("delete", "u", "a");
      (s.queue.at(-1)!.args as { kind: string }).kind = "renamed";
      await s.deliver();
      await until(async () => s.asks.length, (n) => n === 2);
      await s.deliver();
      expect((await until(() => seen(s.shard), (l) => l.length === 2))[1]).toBe("resync:u::restore");
    } finally {
      loud(spies);
    }
  });

  it("entries that are there without their mark (a half-written delivery, accepted) are replaced by the re-send: nobody else from that source waits", async () => {
    const s = new Source("org:se-half");
    refuse.add("u");
    s.event("create", "u", "a");
    s.event("create", "w", "x");
    const rows = [...s.queue];
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 1);
    await sql(s.shard, `DELETE FROM "_ember_auth_session_hw"`);
    s.queue = rows;
    s.event("create", "w", "y");
    expect(await s.deliver()).toMatchObject({ mark: 3 });
    expect(await until(() => seen(s.shard), (l) => l.length === 2)).toEqual(["create:w:x", "create:w:y"]);
    // Profile sync's insert has the same form.
    const marks = await inDO(shardStub("org:se-half-profile"), (_i, st) => {
      const sqlOf = { exec: (q: string, ...p: unknown[]) => ({ rows: st.storage.sql.exec(q, ...p).toArray() }) } as unknown as Parameters<typeof inboxRecord>[0];
      for (const q of INBOX_DDL) sqlOf.exec(q);
      const row = { pseq: 1, fn: "users:sync", args: { event: "create" as const, user: { id: "u" }, key: "k", uver: 1, at: 1, prev: 0 } };
      const once = () => inboxRecord(sqlOf, 0, [row], { epoch: s.epoch, why: "first", fn: "users:sync" });
      const first = once();
      sqlOf.exec(`DELETE FROM "_ember_auth_inbox_hw"`);
      return [first, once()];
    });
    expect(marks).toEqual([{ mark: 1, key: "k" }, { mark: 1, key: "k" }]);
  });

  it("an answer that says a user was deleted dates the tombstone from the deletion: imported again after 30 days, their first events apply", async () => {
    const s = new Source("org:se-deleted-at");
    const deletedAt = Date.now() - 31 * 86_400_000;
    s.event("create", "u", "a");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 1);
    s.live.delete("u");
    s.gone.set("u", deletedAt);
    s.sev.set("u", 2);
    s.resync("u", "restore");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 2);
    expect(await sql(s.shard, `SELECT "gone_at" FROM "_ember_auth_sev"`)).toEqual([{ gone_at: deletedAt }]);
    s.sev.set("u", 0);
    s.event("create", "u", "z");
    await s.deliver();
    expect(await until(() => seen(s.shard), (l) => l.length === 3)).toEqual(["create:u:a", "gone:u", "create:u:z"]);
  });

  it.each<[string, number, (s: Source) => Promise<unknown>]>([
    ["the next row names it", 1, (s) => (s.event("create", "v", "1"), s.deliver([2], true))],
    // The answer's own row follows the lost one too, so it is noticed a second time, and no more.
    ["the source says its last row", 2, (s) => ((s.queue = []), s.deliver())],
  ])("a row that never came is noticed at once, though nothing of its user follows: %s", async (name, audits, reveal) => {
    const s = new Source(`org:se-behind-${name.length}`);
    const spies = quiet();
    try {
      s.event("create", "u", "a");
      await s.deliver();
      await until(() => seen(s.shard), (l) => l.length === 1);
      s.event("delete", "u", "a"); // lost
      await reveal(s);
      await until(async () => s.audits, (a) => a.length > 0);
      expect(s.audits).toEqual([{ mark: 1, epoch: s.epoch }]);
      await s.deliver();
      expect((await until(() => seen(s.shard), (l) => l.some((x) => x.startsWith("resync:")))).filter((l) => l.includes(":u:"))).toEqual(["create:u:a", "resync:u::restore"]);
      for (let i = 0; i < 3; i++) {
        await until(() => sql(s.shard, `SELECT 1 FROM _ember_rt_meta WHERE k = 'session_audit'`), (r) => r.length === 0);
        await s.deliver();
      }
      expect(s.audits).toHaveLength(audits);
    } finally {
      loud(spies);
    }
  });

  it("a new epoch's numbering, which goes on from the old one's, is not taken for a loss until its first row is here", async () => {
    const out = await inDO(shardStub("org:se-behind-epoch"), (_i, st) => {
      const sqlOf = { exec: (q: string, ...p: unknown[]) => ({ rows: st.storage.sql.exec(q, ...p).toArray() }) } as unknown as Parameters<typeof sessionRecord>[0];
      for (const q of SESSION_INBOX_DDL) sqlOf.exec(q);
      const [e1, e2] = [1, 2].map(() => ({ epoch: newEpoch(), why: "first" as const, fn: FN })) as [InboxLineage, InboxLineage];
      const row = (pseq: number, prev: number): SessionDelivery => ({ pseq, fn: FN, args: { kind: "create", userId: "u", sev: pseq, key: `${pseq}`, prev, at: 1, session: image("u", "s") } });
      const behind = (l: InboxLineage, rows: SessionDelivery[], record = true) => {
        const at = sessionBehind(sqlOf, 0, rows, l);
        if (record) sessionRecord(sqlOf, 0, rows, l, 1);
        return at;
      };
      return { never: behind(e1, [row(3, 2)], false), first: behind(e1, [row(2, 0)]), switched: behind(e2, [row(10, 9)], false), told: behind(e2, []), firstOfNew: behind(e2, [row(10, 9)]), then: behind(e2, [row(12, 11)]) };
    });
    expect(out).toEqual({ never: 0, first: null, switched: null, told: null, firstOfNew: null, then: 10 });
  });

  it("an audit already owed takes in what else was lost, from the lower mark, or from 0 across epochs", () => {
    const owed = (more: Partial<InboxAudit> = {}): InboxAudit => ({ id: "old", marks: { 0: 5, 1: 7 }, epochs: { 0: "e", 1: "e" }, left: [0, 1], at: 9, ...more });
    expect(auditAlso(null, 1, 4, "e", "new")).toEqual({ id: "new", marks: { 1: 4 }, epochs: { 1: "e" }, left: [1], at: 0 });
    expect(auditAlso(owed(), 0, 6, "e", "new")).toEqual(owed()); // covered
    expect(auditAlso(owed(), 0, 3, "e", "new")).toEqual(owed({ id: "new", marks: { 0: 3, 1: 7 }, after: {}, at: 0 }));
    // Its first page has fixed how far it goes: it starts again, and the other's cursor stays.
    const cursors = { 0: { after: 8, until: 9 }, 1: { after: 8, until: 9 } };
    expect(auditAlso(owed({ after: cursors }), 0, 9, "e", "new")).toEqual(owed({ id: "new", after: { 1: cursors[1] }, at: 0 }));
    expect(auditAlso(owed(), 0, 6, "f", "new")).toEqual(owed({ id: "new", marks: { 0: 0, 1: 7 }, epochs: { 0: null, 1: "e" }, after: {}, at: 0 }));
    expect(auditAlso(owed({ left: [1] }), 0, 6, "f", "new")).toEqual(owed({ id: "new", marks: { 0: 6, 1: 7 }, epochs: { 0: "f", 1: "e" }, left: [1, 0], after: {}, at: 0 }));
  });
});

describe("the lineage and restores, of each queue on its own", () => {
  it("a newer epoch of the Auth object: every user from it gets a resync, asked at once, one with only waiting entries too; the older epoch is refused", async () => {
    const s = new Source("org:se-switch");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      s.event("create", "u", "a");
      s.event("create", "u", "b");
      s.event("create", "w", "x");
      s.event("create", "g", "1");
      s.event("create", "g", "2");
      await s.deliver([4]); // g waits: only its second event is here
      await until(() => seen(s.shard), (l) => l.length === 3);
      const old = s.epoch;
      // Restored to a point where u had one event: its next one is numbered 2 again.
      Object.assign(s, { epoch: newEpoch(), why: "generation", pseq: 1, queue: [] });
      s.live.set("u", new Map([["a", image("u", "a")]]));
      s.live.delete("w");
      s.sev = new Map([["u", 1]]);
      s.event("create", "u", "c");
      await s.deliver();
      await until(async () => s.asks.length, (n) => n === 3);
      expect(s.asks.map((a) => `${a.userId}:${a.reason}`).sort()).toEqual(["g:restore", "u:restore", "w:restore"]);
      await s.deliver();
      const after = (await until(() => seen(s.shard), (l) => l.length >= 6)).slice(3).sort();
      // u's event 2 is in the resync behind it, not applied by itself over the old timeline's 2.
      expect(after).toEqual(["gone:w", "resync:g:1+2:restore", "resync:u:a+c:restore"]);
      expect(s.audits).toEqual([]); // the switch asks for everyone by itself
      // Nothing of the old numbering waits (g's second event).
      expect(await sql(s.shard, `SELECT "userId", "sev" FROM "_ember_auth_session_inbox"`)).toEqual([]);
      expect(await shardStub(s.shard).authSessionEvents(s.shard, 0, [], { epoch: old, why: "first", fn: FN })).toEqual({ refused: "stale_epoch", epoch: s.epoch });
    } finally {
      warn.mockRestore();
    }
  });

  it("a user the sweep has not reached yet is of the new epoch as soon as it is touched: its next event, whose number follows the old ones, waits for the resync", async () => {
    // The functions themselves, over the shard's own SQLite: more users than a page, so the sweep is behind.
    const out = await inDO(shardStub("org:se-sweep"), (_i, st) => {
      const sqlOf = { exec: (q: string, ...p: unknown[]) => ({ rows: st.storage.sql.exec(q, ...p).toArray() }) } as unknown as Parameters<typeof sessionRecord>[0];
      for (const q of SESSION_INBOX_DDL) sqlOf.exec(q);
      const [e1, e2] = [newEpoch(), newEpoch()];
      const row = (pseq: number, userId: string, sev: number): SessionDelivery => ({ pseq, fn: FN, args: { kind: "create", userId, sev, key: `${pseq}`, at: 1, session: image(userId, `s${sev}`) } });
      sessionRecord(sqlOf, 0, [row(1, "u", 1), row(2, "w", 1)], { epoch: e1, why: "first", fn: FN }, 1);
      for (const u of ["u", "w"]) sqlOf.exec(`UPDATE "_ember_auth_sev" SET "last" = 1, "next_at" = NULL WHERE "userId" = ?`, u);
      sqlOf.exec(`DELETE FROM "_ember_auth_session_inbox"`);
      sessionRecord(sqlOf, 0, [row(1, "u", 2)], { epoch: e2, why: "generation", fn: FN }, 2);
      const picked = [sessionPick(sqlOf, "u", 0, 2), sessionPick(sqlOf, "w", 0, 2)];
      const left = sessionSweeping(sqlOf);
      sqlOf.exec(`UPDATE "_ember_auth_sev" SET "gen" = 0, "last" = 1`);
      const behind = sessionSweeping(sqlOf);
      sessionSweep(sqlOf, 3, 1);
      const one = sessionSweeping(sqlOf);
      sessionSweep(sqlOf, 3, 1);
      return { picked, left, behind, one, done: sessionSweeping(sqlOf), last: sqlOf.exec(`SELECT DISTINCT "last", "next_at" FROM "_ember_auth_sev"`).rows };
    });
    expect(out).toEqual({ picked: [{ ask: "restore" }, { ask: "restore" }], left: false, behind: true, one: true, done: false, last: [{ last: -1, next_at: 3 }] });
  });

  it("a numbering that went back under the same epoch is refused, with nothing recorded", async () => {
    const s = new Source("org:se-rewound");
    s.event("create", "u", "a");
    s.event("create", "u", "b");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 2);
    const refused = { refused: "rewound", epoch: s.epoch };
    const lineage = { epoch: s.epoch, why: "first" as const, fn: FN };
    s.sev.set("w", 1);
    s.push("w", { kind: "create", session: image("w", "x") });
    const row = s.queue[0]!;
    expect(await shardStub(s.shard).authSessionEvents(s.shard, 0, [{ ...row, args: { ...row.args, prev: 1 } }], lineage)).toEqual(refused);
    expect(await shardStub(s.shard).authSessionEvents(s.shard, 0, [{ ...row, pseq: 2 }], lineage)).toEqual(refused);
    expect(await shardStub(s.shard).authSessionEvents(s.shard, 0, [], { ...lineage, tip: 1 })).toEqual(refused);
    expect(await sql(s.shard, `SELECT "pseq" FROM "_ember_auth_session_hw"`)).toEqual([{ pseq: 2 }]);
    await s.deliver();
    expect((await until(() => seen(s.shard), (l) => l.length === 3))[2]).toBe("create:w:x");
  });

  // Manager's condition 1: a restore or a new lineage is noticed by each queue on its own, in either order.
  it.each([
    ["the session queue's epoch changes first", ["session", "profile"]],
    ["the profile queue's epoch changes first", ["profile", "session"]],
  ] as const)("a new epoch in one queue touches nothing of the other: %s", async (_name, order) => {
    setEmberConfig({ ...withHook, auth: { ...withHook.auth!, appSync } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const s = new Source(`org:se-two-${order[0]}`);
      const profileEpochs = [newEpoch(), newEpoch()];
      const profile = (e: number, rows: unknown[]) => shardStub(s.shard).authInbox(s.shard, 0, rows as never, { epoch: profileEpochs[e]!, why: e ? "generation" : "first", fn: "users:sync" });
      await profile(0, [{ pseq: 7, fn: "users:sync", args: { event: "create", user: { id: "u" }, key: "p7", uver: 3, at: Date.now(), prev: 0 } }]);
      s.event("create", "u", "a");
      await s.deliver();
      await until(() => seen(s.shard), (l) => l.length === 1);
      const state = async () => ({
        session: { hw: await sql(s.shard, `SELECT "pseq", "epoch", "gen" FROM "_ember_auth_session_hw"`), last: await last(s.shard, "u") },
        profile: { hw: await sql(s.shard, `SELECT "pseq", "epoch", "gen" FROM "_ember_auth_inbox_hw"`), uver: await sql(s.shard, `SELECT "uver" FROM "_ember_auth_sync"`) },
      });
      await until(state, (x) => x.profile.uver[0]?.uver === 3);
      for (const [i, q] of order.entries()) {
        const other = q === "session" ? ("profile" as const) : ("session" as const);
        const before = (await state())[other];
        if (q === "session") {
          Object.assign(s, { epoch: newEpoch(), why: "generation", pseq: 0, queue: [] });
          await s.deliver();
          await until(async () => s.asks.length, (n) => n === 1);
          await s.deliver();
          await until(() => seen(s.shard), (l) => l.length === 2);
        } else {
          await profile(1, []);
          await until(state, (x) => x.profile.uver[0]?.uver === 9); // reconciled from the user's home
        }
        const now = await state();
        expect(now[other], `step ${i}: ${other} moved`).toEqual(before);
        expect(now[q].hw[0]!.gen).toBe(1);
      }
      expect(await seen(s.shard)).toEqual(["create:u:a", "resync:u:a:restore"]);
    } finally {
      warn.mockRestore();
      setEmberConfig(withHook);
    }
  });

  it("after a restore of the app shard each queue is audited from its own marks; a user first seen after the bookmark is answered too, and a delivery before the finish hides nothing", async () => {
    setEmberConfig({ ...withHook, auth: { ...withHook.auth!, appSync } });
    try {
      const s = new Source("org:se-restore", 1);
      await shardStub(s.shard).authInbox(s.shard, 1, [{ pseq: 5, fn: "users:sync", args: { event: "create", user: { id: "p" }, key: "p5", uver: 1, at: Date.now(), prev: 0 } } as never], { epoch: newEpoch(), why: "first", fn: "users:sync" });
      s.event("create", "u", "a");
      await s.deliver();
      await until(() => seen(s.shard), (l) => l.length === 1);
      const point = (await shardStub(s.shard).bookmarkNow(s.shard, "point"))!;
      expect(point.inbox!.s).toEqual({ 1: { mark: 1, epoch: s.epoch } });
      expect(point.inbox![1]).toBe(5);
      const [hw, sev] = [await sql(s.shard, `SELECT * FROM "_ember_auth_session_hw"`), await sql(s.shard, `SELECT * FROM "_ember_auth_sev"`)];
      s.event("create", "u", "b");
      s.event("create", "n", "x");
      await s.deliver();
      await until(() => seen(s.shard), (l) => l.length === 3);
      // Back to the bookmark (local workerd has no PITR: the tables are put back by hand, as auth-inbox.test.ts does).
      await inDO(shardStub(s.shard), (_i, st) => {
        const q = st.storage.sql;
        for (const [t, rows] of [["_ember_auth_session_hw", hw], ["_ember_auth_sev", sev]] as const) {
          q.exec(`DELETE FROM "${t}"`);
          for (const r of rows) q.exec(`INSERT INTO "${t}" (${Object.keys(r).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
        }
        (st.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "00000001-ffffffff-00005119-0123456789abcdef0123456789abcdef";
      });
      const prepared = await shardStub(s.shard).restorePrepare(s.shard, point.bookmark, "se");
      await sql(s.shard, "DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'");
      await evictDurableObject(shardStub(s.shard));
      // Before the finish, u's next event raises the live mark past what the restore lost.
      s.event("delete", "u", "a");
      await s.deliver();
      profileAudits.length = 0;
      await shardStub(s.shard).restoreFinish(s.shard, { nonce: prepared.nonce, instance: prepared.instance, rows: prepared.rows, undo: prepared.undo, bookmark: point.bookmark, label: "se" });
      await until(() => sql(s.shard, `SELECT 1 FROM _ember_rt_meta WHERE k IN ('auth_audit', 'session_audit')`), (r) => r.length === 0);
      expect(s.audits).toEqual([{ mark: 1, epoch: s.epoch }]);
      expect(profileAudits.filter((a) => a.target === s.shard).map((a) => [a.k, a.mark]).sort()).toEqual([[0, 0], [1, 5]]);
      await s.deliver();
      const after = (await until(() => seen(s.shard), (l) => l.length >= 5)).slice(3).sort();
      expect(after).toEqual(["resync:n:x:restore", "resync:u:b:restore"]);
      expect(await last(s.shard, "u")).toBe(3);
    } finally {
      setEmberConfig(withHook);
    }
  });

  it("a restore to a bookmark of another epoch, or one without session marks, asks for every user", async () => {
    const s = new Source("org:se-marks");
    s.event("create", "u", "a");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 1);
    for (const inbox of [undefined, { s: { 0: { mark: 99, epoch: newEpoch() } } }]) {
      s.audits.length = 0;
      await inDO(shardStub(s.shard), (i) => {
        const shard = i as unknown as { oweInboxAudit(o: unknown): void; armAlarm(): void };
        shard.oweInboxAudit({ rows: [{ id: 1, at: 1, bookmark: "bm", reason: "x", ...(inbox ? { inbox } : {}) }], bookmark: "bm" });
        shard.armAlarm();
      });
      await until(async () => s.audits.length, (n) => n === 1);
      expect(s.audits[0]).toEqual(inbox ? { mark: 99, epoch: inbox.s[0].epoch } : { mark: 0, epoch: null });
      expect(s.queue.map((r) => r.args.userId)).toEqual(["u"]);
      s.queue = [];
      s.pseq = 1;
    }
  });
});

describe("where nothing subscribes, and the operator's skip", () => {
  it("a turn behind a failing catalog registration defers the due users, no attempt counted, and asks the catalog once", async () => {
    const s = new Source("org:se-gate");
    await s.deliver();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const out = await inDO(shardStub(s.shard), async (i) => {
        const shard = i as unknown as { gatedOnCatalog(): boolean; registerInCatalog(resync: boolean): Promise<void>; authSessionsTurn(): Promise<void>; driver: { exec(q: string): { rows: Record<string, unknown>[] } } };
        let asked = 0;
        shard.gatedOnCatalog = () => true;
        shard.registerInCatalog = async () => {
          asked++;
          throw new Error("global:main unreachable (test)");
        };
        const now = Date.now();
        s.event("create", "u", "a");
        await i.authSessionEvents(s.shard, 0, s.queue, { epoch: s.epoch, why: "first", fn: FN });
        for (let t = 0; t < 3; t++) await shard.authSessionsTurn();
        return { now, asked, rows: shard.driver.exec(`SELECT "attempts", "next_at" FROM "_ember_auth_sev"`).rows };
      });
      expect(out.asked).toBe(1);
      expect(out.rows).toEqual([{ attempts: 0, next_at: expect.any(Number) }]);
      expect(Number(out.rows[0]!.next_at)).toBeGreaterThanOrEqual(out.now + 30_000);
      expect(await seen(s.shard)).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  it("a session's delete is not skipped without force: the app would go on showing the session", async () => {
    const s = new Source("org:se-skip-delete");
    s.event("create", "u", "a");
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 1);
    refuse.add("u");
    s.event("delete", "u", "a");
    await s.deliver();
    await until(async () => (await shardStub(s.shard).status(s.shard)).authSessions!.stuck, (n) => n === 1);
    expect(await shardStub(s.shard).authSessionSkip(s.shard, "u")).toEqual({ needsForce: true, event: "delete", sev: 2 });
    expect(await last(s.shard, "u")).toBe(1);
    expect(await shardStub(s.shard).authSessionSkip(s.shard, "u", true)).toEqual({ skipped: 2, event: "delete" });
  });

  it("the app stops subscribing: what waited, IP addresses included, goes with the shard's next alarm; subscribed again, its users get a resync", async () => {
    const s = new Source("org:se-unsubscribed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      refuse.add("u");
      s.event("create", "u", "a");
      await s.deliver();
      await until(() => sql(s.shard, `SELECT "attempts" FROM "_ember_auth_sev"`), (r) => Number(r[0]?.attempts) >= 1);
      setEmberConfig(config);
      await evictDurableObject(shardStub(s.shard));
      await until(async () => (await alarm(s.shard), sql(s.shard, `SELECT 1 FROM "_ember_auth_session_inbox"`)), (r) => r.length === 0);
      setEmberConfig(withHook);
      await evictDurableObject(shardStub(s.shard));
      refuse.clear();
      s.event("create", "u", "b");
      await s.deliver();
      expect(await until(async () => s.asks, (a) => a.length > 0)).toEqual([{ userId: "u", reason: "restore" }]);
      await s.deliver();
      expect(await until(() => seen(s.shard), (l) => l.length > 0)).toEqual(["resync:u:a+b:restore"]);
    } finally {
      setEmberConfig(withHook);
      warn.mockRestore();
    }
  });

  it("the shard's maintenance prunes what is older than 30 days, and only that; a tombstone counts from its event, not from its arrival", async () => {
    const s = new Source("org:se-prune");
    const DAY = 86_400_000;
    const at = Date.now() - 5 * DAY;
    for (const u of ["old", "new"]) {
      s.event("create", u, "a");
      s.deleteUser(u);
      s.queue.at(-1)!.args.at = at;
    }
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 4);
    expect(await sql(s.shard, `SELECT DISTINCT "gone_at" FROM "_ember_auth_sev"`)).toEqual([{ gone_at: at }]);
    await sql(s.shard, `UPDATE "_ember_auth_sev" SET "gone_at" = ? WHERE "userId" = 'old'`, Date.now() - 31 * DAY);
    for (const [u, days] of [["old", 31], ["new", 29]] as const) await sql(s.shard, `INSERT INTO "_ember_auth_resyncs" VALUES (?, 1, 2, 'gap', ?)`, u, Date.now() - days * DAY);
    await inDO(shardStub(s.shard), (i) => (i as unknown as { maintenance(): Promise<void> }).maintenance());
    expect(await sql(s.shard, `SELECT "userId" FROM "_ember_auth_sev"`)).toEqual([{ userId: "new" }]);
    expect(await sql(s.shard, `SELECT "userId" FROM "_ember_auth_resyncs"`)).toEqual([{ userId: "new" }]);
  });

  it("deliveries do not pace a failing subscriber: a later event of the user leaves its backoff as it is", async () => {
    const s = new Source("org:se-paced");
    refuse.add("u");
    s.event("create", "u", "a");
    await s.deliver();
    await until(() => sql(s.shard, `SELECT "attempts" FROM "_ember_auth_sev"`), (r) => Number(r[0]?.attempts) >= 1);
    const at = Date.now() + 3_600_000;
    await sql(s.shard, `UPDATE "_ember_auth_sev" SET "next_at" = ?`, at);
    s.event("create", "u", "b");
    await s.deliver();
    expect(await sql(s.shard, `SELECT "next_at" FROM "_ember_auth_sev"`)).toEqual([{ next_at: at }]);
  });

  it("a later event of a user already due leaves since when: how late it is says that its turn was killed", async () => {
    const s = new Source("org:se-due");
    refuse.add("u");
    s.event("create", "u", "a");
    await s.deliver();
    await until(() => sql(s.shard, `SELECT "attempts" FROM "_ember_auth_sev"`), (r) => Number(r[0]?.attempts) >= 1);
    const row = await inDO(shardStub(s.shard), async (i, state) => {
      const q = state.storage.sql;
      const due = Date.now() - 60_000;
      q.exec(`UPDATE "_ember_auth_sev" SET "next_at" = ?, "attempts" = 0`, due);
      s.event("create", "u", "b");
      await i.authSessionEvents(s.shard, 0, s.queue, { epoch: s.epoch, why: s.why, fn: FN });
      return { due, at: q.exec(`SELECT "next_at" AS n FROM "_ember_auth_sev"`).one().n };
    });
    expect(row.at).toBe(row.due);
  });

  it("a request for a user's sessions is not repeated before 10 minutes; one the Auth object never answers is given up, and backs that object off", async () => {
    const s = new Source("org:se-asked-again");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const real = sessionEvents.resync;
    try {
      s.event("create", "u", "a");
      s.event("create", "u", "b");
      await s.deliver([1]);
      await alarm(s.shard);
      await pass(s.shard, SESSION_GAP_MS);
      await until(async () => s.asks.length, (n) => n === 1);
      await alarm(s.shard);
      await pass(s.shard, SESSION_GAP_MS - 60_000);
      expect(s.asks).toHaveLength(1);
      await pass(s.shard, 60_000);
      await until(async () => s.asks.length, (n) => n === 2);

      const waits: number[] = [];
      sessionEvents.resync = () => new Promise(() => {});
      await sql(s.shard, `UPDATE "_ember_auth_sev" SET "asked_at" = 1, "next_at" = 1`);
      await inDO(shardStub(s.shard), async (i) => {
        const set = globalThis.setTimeout;
        // Only the bound of the call is cut short.
        globalThis.setTimeout = ((f: () => void, ms?: number) => (ms === 10_000 && waits.push(ms), set(f, ms === 10_000 ? 5 : ms))) as never;
        try {
          await (i as unknown as { authSessionsTurn(): Promise<void> }).authSessionsTurn();
        } finally {
          globalThis.setTimeout = set;
        }
      });
      expect(waits).toEqual([10_000]);
      expect(await sql(s.shard, `SELECT "ask_tries" FROM "_ember_auth_session_hw"`)).toEqual([{ ask_tries: 1 }]);
    } finally {
      sessionEvents.resync = real;
      error.mockRestore();
    }
  });

  it("a source past the Auth objects there are is refused, and a list cut short says so to the app", async () => {
    const s = new Source("org:se-bounds");
    const call = (k: number) => shardStub(s.shard).authSessionEvents(s.shard, k, [], { epoch: s.epoch, why: "first", fn: FN }).then(() => "resolved", (e: Error) => e.message);
    expect(await call(1)).toBe("resolved");
    for (const k of [2, -1, 0.5]) expect(await call(k)).toMatch(/is not an Auth object of 2/);
    s.push("u", { kind: "sessionsResync", sessions: [image("u", "a")], reason: "gap", truncated: true }, 1);
    await s.deliver();
    await until(() => seen(s.shard), (l) => l.length === 1);
    expect(JSON.parse((await labels(s.shard))[0]!)).toEqual({ kind: "sessionsResync", userId: "u", sessions: [image("u", "a")], reason: "gap", truncated: true });
  });

  it("without the hook the delivery is refused, no table exists, and the status says nothing", async () => {
    setEmberConfig(config);
    try {
      const shard = "org:se-off";
      expect(await shardStub(shard).authSessionEvents(shard, 0, [], { epoch: newEpoch(), why: "first", fn: FN }).then(() => "resolved", (e: Error) => e.message)).toMatch(/subscribes to no session events/);
      expect(await shardStub(shard).status(shard)).not.toHaveProperty("authSessions");
      expect(await sql(shard, `SELECT name FROM sqlite_master WHERE name LIKE '_ember_auth_%'`)).toEqual([]);
    } finally {
      setEmberConfig(withHook);
    }
  });

  it("`POST auth/events/skip { kind: \"session\" }` reaches the shards the user's events went to", async () => {
    expect(ADMIN_FEATURES).toContain("auth/events/skip-session");
    const s = new Source("org:se-admin");
    refuse.add("adm");
    s.event("create", "adm", "a");
    await s.deliver();
    await until(async () => (await shardStub(s.shard).status(s.shard)).authSessions!.stuck, (n) => n === 1);
    const call = async (cfg: EmberConfig, body: object) => {
      const url = new URL("http://ember/api/_ember/auth/events/skip");
      const deps = {
        env,
        config: cfg,
        stub: (name: string) => shardStub(name),
        validShard: (x: string) => /^[a-z]+:[^/]+$/.test(x), refuseShard: refuseUnless((x: string) => /^[a-z]+:[^/]+$/.test(x)),
        json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
        error: (status: number, code: string, message: string) => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status }),
      } as unknown as AdminDeps;
      const r = await handleAdminApi(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, deps);
      return { status: r!.status, body: (await r!.json()) as unknown };
    };
    expect(await call(withHook, { userId: "adm", kind: "session" })).toEqual({ status: 200, body: { ok: true, value: { userId: "adm", kind: "session", shards: [{ shard: s.shard, skipped: 1, event: "create" }] } } });
    expect(await call(config, { userId: "adm", kind: "session" })).toMatchObject({ status: 404, body: { error: { code: "no_session_events" } } });
    expect(await call(withHook, { userId: "adm", kind: "other" })).toMatchObject({ status: 400, body: { error: { code: "bad_kind" } } });
  });
});
