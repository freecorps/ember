// An app's subscriber (session events', profile sync's) that kills its shard (#235, docs/design/auth-commands.md §9.3). A kill is
// a real one: `ctx.abort()` in the subscriber's transaction, and the platform's own alarms go on from there (local workerd
// retries a killed one as Cloudflare does, after 2 s first). The tests wait for that side by side, each on a shard of its own.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { internalMutation, v, type MutationCtx } from "@freecorps/ember-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import { Shard } from "../src/index.ts";
import type { SessionDelivery } from "../src/auth-session-inbox.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const EPOCH = "0".repeat(31) + "1";
/** Users whose subscriber kills the shard (`<user>|<shard>`), and how often it did. */
const deadly = new Set<string>();
const died = new Map<string, number>();
const instances = new Map<string, DurableObjectState>();
const idOf = (shard: string) => env.SHARD.idFromName(shard).toString();
/** Every alarm turn of a shard: whether it ended. */
const turns = new Map<string, boolean[]>();
/** How often a user's subscriber ran, in a turn that may have been killed later. */
const called = new Map<string, number>();
/** Shards that die in a task after the subscribers' (`filesGc`), when this says so of the turn: whether it recorded a kill. */
const taskDies = new Map<string, (recorded: boolean) => boolean>();
/** How often a shard counted a kill. */
const records = new Map<string, number>();
/** Shards whose alarm is never told that it is a retry: something set it again after each kill. */
const noRetries = new Set<string>();
/** Shards where what failed is due again after 1 ms, which is before any next turn. */
const dueAtOnce = new Set<string>();

function run(ctx: MutationCtx, user: string, label: string) {
  ctx.db.insert("runs" as never, { label, at: ctx.now } as never);
  called.set(user, (called.get(user) ?? 0) + 1);
  if (!deadly.has(user)) return;
  died.set(user, (died.get(user) ?? 0) + 1);
  instances.get(idOf(user.split("|")[1]!))!.abort("test: the isolate died in a subscriber");
}
const killers = {
  onEvent: internalMutation({ args: { kind: v.string(), userId: v.string(), session: v.unsafeAny() }, handler: ((ctx: MutationCtx, e: { userId: string; session: { id: string } }) => run(ctx, e.userId, `${e.userId}:${e.session.id}`)) as never }),
  job: internalMutation({ args: { user: v.string() }, handler: ((ctx: MutationCtx, a: { user: string }) => run(ctx, a.user, a.user)) as never }),
  sync: internalMutation({ args: { event: v.string(), user: v.unsafeAny(), key: v.string() }, handler: ((ctx: MutationCtx, a: { user: { id: string } }) => run(ctx, a.user.id, `profile:${a.user.id}`)) as never }),
};
const RETRY_MS = 500;
const none = { audit: async () => ({ sent: 0, next: null }), targets: async () => [] };
const app: EmberConfig = {
  ...config,
  // A killer that failed is due again after this. With the 20 to 100 ms of worker.ts that is before an alarm that comes a little late, and
  // then it goes first again, before those that it held up.
  scheduler: { ...config.scheduler, backoffBaseMs: RETRY_MS, backoffMaxMs: RETRY_MS },
  functions: { ...(config.functions as Record<string, unknown>), killers },
  auth: { ...config.auth!, sessionEvents: { shards: 1, resync: async () => {}, ...none }, appSync: { shards: 2, row: async (_e: unknown, id: string) => ({ user: { id }, uver: 1 }), ...none } },
};
const inDO = runInDurableObject as unknown as <R>(stub: unknown, f: (instance: Shard, state: DurableObjectState) => R | Promise<R>) => Promise<R>;
const event = (pseq: number, userId: string, sev = 1): SessionDelivery => ({ pseq, fn: "killers:onEvent", args: { kind: "create", userId, sev, key: `s${pseq}`, prev: pseq - 1, at: Date.now(), session: { id: `${sev}`, userId, createdAt: 1, expiresAt: 2, ipAddress: null, userAgent: null, activeOrganizationId: null, activeTeamId: null } } });
const profile = (pseq: number, id: string) => ({ pseq, fn: "killers:sync", args: { event: "create", user: { id }, key: `p${pseq}`, uver: 1, at: Date.now(), prev: pseq - 1 } });
const lineage = (fn: string) => ({ epoch: EPOCH, why: "first" as const, fn });
/** Both deliveries in one turn of the event loop, so that one alarm turn finds them all. */
const deliver = (shard: string, sessions: SessionDelivery[], profiles: ReturnType<typeof profile>[] = [], { aged = 0, jobs = [] as string[] } = {}) =>
  inDO(shardStub(shard), async (i, s) => {
    const calls: Promise<unknown>[] = [i.authInbox(shard, 0, profiles as never, lineage("killers:sync")), i.authSessionEvents(shard, 0, sessions, lineage("killers:onEvent"))];
    for (const user of jobs) calls.push(i.enqueueJob(shard, { fn: "killers:job", args: { user }, runAt: Date.now() }));
    if (aged) s.storage.sql.exec(`UPDATE "_ember_auth_sev" SET "next_at" = "next_at" - ?`, aged);
    await Promise.all(calls);
  });
/** One read that may meet the shard as it dies. */
async function read<T>(shard: string, f: (s: DurableObjectState) => T): Promise<T | null> {
  return inDO(shardStub(shard), (_i, s) => f(s)).catch(() => null);
}
const applied = (shard: string) => read(shard, (s) => s.storage.sql.exec(`SELECT "label" FROM "runs" ORDER BY rowid`).toArray().map((r) => String(r.label).replaceAll(`|${shard}`, "")));
/** Each kill costs the 2 s or more that the platform waits before it runs the alarm again: up to 26 s in one test where nothing is slow. */
async function until<T>(f: () => Promise<T | null>, ok: (v: T) => boolean, ms = 55_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const got = await f();
    if (got !== null && ok(got)) return got;
    if (Date.now() > end) throw new Error(`until: no outcome within ${ms} ms (last ${JSON.stringify(got)})`);
  }
}
const sev = (shard: string, user: string) => read(shard, (s) => s.storage.sql.exec<{ last: number; attempts: number; error: string | null }>(`SELECT "last", "attempts", "error" FROM "_ember_auth_sev" WHERE "userId" = ?`, user).toArray()[0] ?? null);
/** When what a user of the shard has waiting is due at the latest: a failure puts it off by `RETRY_MS`, and never by more. The waits here are too long to say so. */
const retriesSoon = async (shard: string, table: "_ember_auth_sev" | "_ember_auth_inbox") =>
  expect(await until(() => read(shard, (s) => Number(s.storage.sql.exec(`SELECT MAX("next_at") AS at FROM "${table}"`).one().at) - Date.now()), () => true)).toBeLessThanOrEqual(RETRY_MS);
/** The most turns in a row that did not end: the platform drops an alarm after 7. */
const worst = (shard: string) => (turns.get(idOf(shard)) ?? []).reduce(([now, most], ended) => (ended ? [0, most] : [now + 1, Math.max(most, now + 1)]) as [number, number], [0, 0] as [number, number])[1];

const realAlarm = Shard.prototype.alarm;
beforeAll(() => {
  setEmberConfig(app);
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  Shard.prototype.alarm = async function (this: Shard, info?: AlarmInvocationInfo) {
    const { ctx } = this as unknown as { ctx: DurableObjectState };
    const id = ctx.id.toString();
    instances.set(id, ctx);
    if ([...dueAtOnce].some((s) => idOf(s) === id)) (this as unknown as { backoff(attempts: number): number }).backoff = () => 1;
    const shard = [...taskDies.keys()].find((s) => idOf(s) === id);
    if (shard) {
      const i = this as unknown as { recordSubscriberKill(): Promise<boolean>; filesGc(): Promise<number> };
      const [record, gc] = [Shard.prototype["recordSubscriberKill" as never] as () => Promise<boolean>, Shard.prototype["filesGc" as never] as () => Promise<number>];
      let recorded = false;
      i.recordSubscriberKill = async () => {
        recorded = await record.call(this);
        if (recorded) records.set(shard, (records.get(shard) ?? 0) + 1);
        return recorded;
      };
      i.filesGc = async () => {
        if (taskDies.get(shard)!(recorded)) ctx.abort("test: the isolate died in a task");
        return gc.call(this);
      };
    }
    const mine = turns.get(id) ?? [];
    turns.set(id, mine);
    const n = mine.push(false) - 1;
    await realAlarm.call(this, [...noRetries].some((s) => idOf(s) === id) ? undefined : info);
    mine[n] = true;
  };
});
afterAll(() => {
  Shard.prototype.alarm = realAlarm;
  setEmberConfig(config);
  vi.restoreAllMocks();
});

describe.concurrent("a subscriber that kills its shard", { timeout: 60_000 }, () => {
  it("holds its own user alone: the others' events, profile sync and the shard's maintenance go on, its kills are counted, and once it is fixed its events apply in order, once", async () => {
    const shard = "org:kill-session";
    const [a, k, z, p] = ["a", "k", "z", "p"].map((u) => `${u}|${shard}`) as [string, string, string, string];
    deadly.add(k);
    await deliver(shard, [event(1, a), event(2, k), event(3, k, 2), event(4, z)], [profile(1, p)]);
    expect((await until(() => applied(shard), (l) => l.length >= 3)).sort()).toEqual(["a:1", "profile:p", "z:1"]);
    await read(shard, (s) => s.storage.sql.exec(`INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES ('next_maint', '1')`));
    const held = await until(() => sev(shard, k), (r) => r.attempts >= 3);
    await retriesSoon(shard, "_ember_auth_sev");
    expect(held).toMatchObject({ last: 0, error: "SubscriberKilled: the shard stopped while this subscriber was running (its CPU or memory limit, or a restart)" });
    await until(() => read(shard, (s) => s.storage.sql.exec(`SELECT v FROM _ember_rt_meta WHERE k = 'next_maint'`).toArray()[0]?.v ?? "gone"), (m) => m !== "1");
    // The first kill met a turn with no sign of one; each after it is an attempt.
    expect(died.get(k)! - (await until(() => sev(shard, k), () => true)).attempts).toBeLessThanOrEqual(2);
    expect(worst(shard)).toBeLessThanOrEqual(2);
    // An event that comes meanwhile for another user applies.
    await until(() => deliver(shard, [event(5, a, 2)]).then(() => true, () => null), Boolean);
    await until(() => applied(shard), (l) => l.includes("a:2"));
    deadly.delete(k);
    const all = await until(() => applied(shard), (l) => l.includes("k:2"));
    expect(all.filter((l) => l.startsWith("k:"))).toEqual(["k:1", "k:2"]);
    expect(new Set(all).size).toBe(all.length);
    expect(await sev(shard, k)).toEqual({ last: 2, attempts: 0, error: null });
  });

  it("the same for a profile row's: the other users' rows and the session events go on", async () => {
    const shard = "org:kill-profile";
    const [a, k, z, s] = ["a", "k", "z", "s"].map((u) => `${u}|${shard}`) as [string, string, string, string];
    deadly.add(k);
    await deliver(shard, [event(1, s)], [profile(1, a), profile(2, k), profile(3, z)]);
    expect((await until(() => applied(shard), (l) => l.length >= 3)).sort()).toEqual(["profile:a", "profile:z", "s:1"]);
    const row = () => read(shard, (st) => st.storage.sql.exec<{ attempts: number; error: string }>(`SELECT "attempts", "error" FROM "_ember_auth_inbox"`).toArray()[0] ?? { attempts: 0, error: "" });
    expect((await until(row, (r) => r.attempts >= 2)).error).toMatch(/^SubscriberKilled: /);
    await retriesSoon(shard, "_ember_auth_inbox");
    expect(worst(shard)).toBeLessThanOrEqual(2);
    deadly.delete(k);
    expect((await until(() => applied(shard), (l) => l.length === 4)).at(-1)).toBe("profile:k");
  });

  it("profile rows that kill it and are due again before the next turn hold up neither the other users, the session events nor each other", async () => {
    const shard = "org:kill-profile-soon";
    dueAtOnce.add(shard);
    const [a, k, l, z, s] = ["a", "k", "l", "z", "s"].map((u) => `${u}|${shard}`) as [string, string, string, string, string];
    deadly.add(k).add(l);
    await deliver(shard, [event(1, s)], [profile(1, a), profile(2, k), profile(3, l), profile(4, z)]);
    expect((await until(() => applied(shard), (all) => all.length >= 3)).sort()).toEqual(["profile:a", "profile:z", "s:1"]);
    await until(async () => [k, l].map((u) => died.get(u) ?? 0), (d) => d.every((n) => n >= 2));
    expect(worst(shard)).toBeLessThanOrEqual(2);
    deadly.delete(k);
    deadly.delete(l);
    expect((await until(() => applied(shard), (all) => all.length === 5)).slice(3).sort()).toEqual(["profile:k", "profile:l"]);
  });

  it("a session event that kills it and is due again before the next turn does not hold up a profile row that was blamed once", async () => {
    const shard = "org:kill-session-soon";
    dueAtOnce.add(shard);
    const [k, z] = ["k", "z"].map((u) => `${u}|${shard}`) as [string, string];
    deadly.add(k).add(z);
    await deliver(shard, [event(1, k)], [profile(1, z)]);
    await until(async () => died.get(z) ?? 0, (n) => n >= 2); // the first met a turn with no marker
    deadly.delete(z); // as after a deploy at the wrong moment
    const kills = died.get(k) ?? 0;
    expect(await until(() => applied(shard), (l) => l.length > 0)).toEqual(["profile:z"]);
    // It had its turn after those that had been due for longer: not many of the other's kills later.
    expect((died.get(k) ?? 0) - kills).toBeLessThanOrEqual(3);
    await until(async () => died.get(k) ?? 0, (n) => n >= 2);
    expect(worst(shard)).toBeLessThanOrEqual(2);
    deadly.delete(k);
    expect(await until(() => applied(shard), (l) => l.length === 2)).toEqual(["profile:z", "k:1"]);
  });

  it("a killer of each kind, due again before the next turn, holds up nothing healthy of either kind, nor the other killer", async () => {
    const shard = "org:kill-each-soon";
    dueAtOnce.add(shard);
    const [k, l, y, z] = ["k", "l", "y", "z"].map((u) => `${u}|${shard}`) as [string, string, string, string];
    deadly.add(k).add(l);
    await deliver(shard, [event(1, k), event(2, y)], [profile(1, l), profile(2, z)]);
    expect((await until(() => applied(shard), (all) => all.length >= 2)).sort()).toEqual(["profile:z", "y:1"]);
    await until(async () => [k, l].map((u) => died.get(u) ?? 0), (d) => d.every((n) => n >= 3));
    // What comes while both go on is applied too.
    await until(() => deliver(shard, [event(3, y, 2)], [profile(3, y)]).then(() => true, () => null), Boolean);
    expect((await until(() => applied(shard), (all) => all.length >= 4)).slice(2).sort()).toEqual(["profile:y", "y:2"]);
    expect(worst(shard)).toBeLessThanOrEqual(2);
    deadly.delete(k);
    deadly.delete(l);
    expect((await until(() => applied(shard), (all) => all.length === 6)).slice(4).sort()).toEqual(["k:1", "profile:l"]);
  });

  it("with jobs that kill it too, no more than two turns in a row fail, however many there are of both", async () => {
    const shard = "org:kill-both";
    const users = Array.from({ length: 4 }, (_, n) => `k${n}|${shard}`);
    for (const u of users) deadly.add(u);
    deadly.add(`job|${shard}`);
    await deliver(shard, [...users.map((u, n) => event(n + 1, u)), event(5, `z|${shard}`)], [], { jobs: Array.from({ length: 4 }, () => `job|${shard}`) });
    await until(() => applied(shard), (l) => l.includes("z:1"));
    await until(async () => users.map((u) => died.get(u) ?? 0), (d) => d.every((x) => x >= 1));
    expect(worst(shard)).toBeLessThanOrEqual(2);
    for (const u of [...users, `job|${shard}`]) deadly.delete(u);
  });

  it("a delivery that sets the alarm anew right after the first kill takes the platform's word away, and still no more than two turns in a row fail", async () => {
    const shard = "org:kill-delivery";
    noRetries.add(shard);
    const [k, l, z] = ["k", "l", "z"].map((u) => `${u}|${shard}`) as [string, string, string];
    deadly.add(k).add(l);
    await deliver(shard, [event(1, k)]);
    await until(async () => died.get(k) ?? 0, (n) => n >= 1);
    // A profile row goes first, and this one kills the shard too.
    await until(() => deliver(shard, [event(2, z)], [profile(1, l)]).then(() => true, () => null), Boolean);
    expect(await until(() => applied(shard), (all) => all.length > 0)).toEqual(["z:1"]);
    await until(async () => [k, l].map((u) => died.get(u) ?? 0), (d) => d.every((n) => n >= 2));
    expect(worst(shard)).toBeLessThanOrEqual(2);
    deadly.delete(k);
    deadly.delete(l);
    expect((await until(() => applied(shard), (all) => all.length === 3)).slice(1).sort()).toEqual(["k:1", "profile:l"]);
  });

  it("a task that dies after a subscriber that ran under a marker: its entry is not charged, nor run again", async () => {
    const shard = "org:kill-task-after";
    const [a, z] = [`a|${shard}`, `z|${shard}`];
    let left = 1;
    taskDies.set(shard, () => (called.get(z) ?? 0) > 0 && left-- > 0);
    await deliver(shard, [event(1, a), event(2, z)], [], { aged: 10_000 });
    await until(async () => turns.get(idOf(shard)) ?? [], (t) => left < 1 && t.at(-1) === true);
    expect(await until(() => applied(shard), (l) => l.length === 2)).toEqual(["a:1", "z:1"]);
    expect([called.get(a), called.get(z), records.get(shard)]).toEqual([1, 1, undefined]);
    expect(await sev(shard, z)).toEqual({ last: 1, attempts: 0, error: null });
  });

  it("a task that dies in the turn that counts a kill: the kill is counted once, and stays counted", async () => {
    const shard = "org:kill-record-dies";
    const k = `k|${shard}`;
    deadly.add(k);
    let left = 1;
    taskDies.set(shard, (recorded) => {
      if (!recorded || left-- < 1) return false;
      deadly.delete(k); // no other kill to count
      return true;
    });
    await deliver(shard, [event(1, k)]);
    expect(await until(() => applied(shard), (l) => l.length === 1)).toEqual(["k:1"]);
    expect(records.get(shard)).toBe(1);
    expect(died.get(k)).toBeLessThanOrEqual(2); // once where its first alarm comes so late that this alone is a sign
  });

  it("without the platform's word that a turn is a retry, an entry's own lateness is the sign", async () => {
    const shard = "org:kill-late";
    noRetries.add(shard);
    const [k, z] = [`k|${shard}`, `z|${shard}`];
    deadly.add(k);
    await deliver(shard, [event(1, k), event(2, z)], [], { aged: 10_000 });
    expect(await until(() => applied(shard), (l) => l.length > 0)).toEqual(["z:1"]);
    expect((await until(() => sev(shard, k), (r) => r.attempts >= 1)).last).toBe(0);
    expect(died.get(k)).toBeLessThanOrEqual(2);
    deadly.delete(k);
    await until(() => applied(shard), (l) => l.length === 2);
  });
});

describe("the marker", () => {
  type Inner = { authEventsTurn(retry: boolean, started?: number): Promise<void>; recordSubscriberKill(): Promise<boolean>; driver: { rowsWritten: number; transactions?: number }; getMeta(k: string): string | null; setMeta(k: string, v: string): void };
  /** `sessions` delivered, and `f` run before any alarm of the shard can. */
  const held = <R>(shard: string, sessions: SessionDelivery[], f: (i: Inner, s: DurableObjectState) => Promise<R>) =>
    inDO(shardStub(shard), (i, s) =>
      s.blockConcurrencyWhile(async () => {
        await i.authSessionEvents(shard, 0, sessions, lineage("killers:onEvent"));
        return f(i as unknown as Inner, s);
      }),
    );
  const ten = (from = 0) => Array.from({ length: 10 }, (_, n) => event(from + n + 1, `m${n}`, from / 10 + 1));

  it("costs nothing while there is no sign of a kill, and one row per event after one", async () => {
    const shard = "org:kill-cost";
    const cost = await held(shard, ten(), async (i, s) => {
      await i.authEventsTurn(false); // the first turn also creates and warms what every later one has
      const turn = async (from: number, retry: boolean) => {
        await (i as unknown as Shard).authSessionEvents(shard, 0, ten(from), lineage("killers:onEvent"));
        const was = i.driver.rowsWritten;
        const set = vi.spyOn(i, "setMeta");
        await i.authEventsTurn(retry);
        const marks = set.mock.calls.filter(([key]) => key === "auth_inflight").length;
        set.mockRestore();
        return { rows: i.driver.rowsWritten - was, marks };
      };
      const [normal, careful, again] = [await turn(10, false), await turn(20, true), await turn(30, false)];
      return { normal, careful, again, left: i.getMeta("auth_inflight"), applied: s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "runs"`).one().n };
    });
    console.log(`subscriber markers, ten events: ${JSON.stringify(cost)}`);
    // Four rows per event: the app's own, the change log's, the user's, and the entry's delete. After a sign of a kill the
    // marker's too, and its delete at the turn's end.
    expect(cost).toMatchObject({ normal: { rows: 40, marks: 0 }, careful: { marks: 10 }, again: { rows: 40, marks: 0 }, left: null, applied: 40 });
  });

  const marking = async <R>(i: Inner, f: () => Promise<R>) => {
    const set = vi.spyOn(i, "setMeta");
    try {
      await f();
      return set.mock.calls.filter(([key]) => key === "auth_inflight").length;
    } finally {
      set.mockRestore();
    }
  };
  const ran = (s: DurableObjectState) => Number(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "runs"`).one().n);

  it("is not for rows that waited elsewhere: committed long ago on their Auth shard, or due since this turn began", async () => {
    const shard = "org:kill-backlog";
    const out = await held(shard, ten(), async (i, s) => {
      (i as unknown as { startedAt: number }).startedAt -= 60_000; // no turn is older than its instance
      const old = [1, 2, 3, 4, 5].map((n) => profile(n, `p${n}`)).map((r) => ({ ...r, args: { ...r.args, at: Date.now() - 60_000 } }));
      await (i as unknown as Shard).authInbox(shard, 0, old as never, lineage("killers:sync"));
      s.storage.sql.exec(`UPDATE "_ember_auth_sev" SET "next_at" = "next_at" - 20000`);
      const waited = await marking(i, () => i.authEventsTurn(false, Date.now() - 20_000)); // an audit's calls, slow jobs
      const all = ran(s);
      // The same lateness as the turn begins is a sign, of a profile row as of an event.
      await (i as unknown as Shard).authInbox(shard, 0, [profile(6, "p6"), profile(7, "p7")] as never, lineage("killers:sync"));
      s.storage.sql.exec(`UPDATE "_ember_auth_inbox" SET "next_at" = "next_at" - 20000`);
      return { waited, all, late: await marking(i, () => i.authEventsTurn(false)) };
    });
    expect(out).toEqual({ waited: 0, all: 15, late: 2 });
  });

  it("goes with a limit: past 5 s an inbox starts no further entry, and the next turn goes on, under markers too", async () => {
    const shard = "org:kill-limit";
    const real = Date.now.bind(Date);
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => real() + clock);
    const out = await held(shard, ten(), async (i, s) => {
      await (i as unknown as Shard).authInbox(shard, 0, Array.from({ length: 10 }, (_, n) => profile(n + 1, `p${n}`)) as never, lineage("killers:sync"));
      const mark = i.setMeta.bind(i);
      i.setMeta = (k, v) => (k === "auth_inflight" && (clock += 2_000), mark(k, v)); // each entry takes 2 s
      const turns: number[] = [];
      for (let left = 20; left > 0 && turns.length < 20; left = 20 - ran(s)) {
        const before = ran(s);
        const marks = await marking(i, () => i.authEventsTurn(turns.length === 0));
        expect(marks).toBe(ran(s) - before);
        turns.push(marks);
      }
      i.setMeta = mark;
      return { turns, marked: await marking(i, () => i.authEventsTurn(false)) };
    }).finally(() => now.mockRestore());
    // Three of each inbox (0 s, 2 s, 4 s) in a turn, and none is left out.
    expect(out).toEqual({ turns: [6, 6, 6, 2], marked: 0 });
  });

  /** Every entry of `table` as a kill leaves it, due again. */
  const killedBefore = (s: DurableObjectState, table: "_ember_auth_sev" | "_ember_auth_inbox") => s.storage.sql.exec(`UPDATE "${table}" SET "error" = 'SubscriberKilled: x', "attempts" = 1`);

  it.each(["sessions", "profiles"] as const)("goes with a limit of its own for the %s that killed the shard: 5 s after the others' turn, and the next turn goes on", async (killers) => {
    const shard = `org:kill-last-limit-${killers}`;
    const counts = killers === "sessions" ? [10, 4] : [4, 10];
    const [healthy, killed] = killers === "sessions" ? ["profile:%", "m%"] : ["m%", "profile:%"];
    const real = Date.now.bind(Date);
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => real() + clock);
    const out = await held(shard, ten().slice(0, counts[0]), async (i, s) => {
      await (i as unknown as Shard).authInbox(shard, 0, Array.from({ length: counts[1]! }, (_, n) => profile(n + 1, `p${n}`)) as never, lineage("killers:sync"));
      killedBefore(s, killers === "sessions" ? "_ember_auth_sev" : "_ember_auth_inbox");
      const mark = i.setMeta.bind(i);
      i.setMeta = (k, v) => (k === "auth_inflight" && (clock += 2_000), mark(k, v)); // each entry takes 2 s
      const turns: Array<[healthy: number, killers: number]> = [];
      const count = (like: string) => Number(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "runs" WHERE "label" LIKE ?`, like).one().n);
      for (let was = [0, 0]; ran(s) < 14 && turns.length < 20; was = [count(healthy!), count(killed!)]) {
        await i.authEventsTurn(turns.length === 0);
        turns.push([count(healthy!) - was[0]!, count(killed!) - was[1]!]);
      }
      i.setMeta = mark;
      return turns;
    }).finally(() => now.mockRestore());
    // Three of the healthy (0 s, 2 s, 4 s), and all the same three of the others.
    expect(out).toEqual([[3, 3], [1, 3], [0, 3], [0, 1]]);
  });

  it("a user of those whose events are of an older epoch once their marker is durable: the resync is asked for in the same turn", async () => {
    const shard = "org:kill-last-ask";
    const asked = vi.spyOn(app.auth!.sessionEvents!, "resync");
    const out = await held(shard, [event(1, "u")], async (i, s) => {
      killedBefore(s, "_ember_auth_sev");
      const sync = s.storage.sync.bind(s.storage);
      s.storage.sync = async () => {
        s.storage.sync = sync;
        await (i as unknown as Shard).authSessionEvents(shard, 0, [event(1, "w")], { epoch: "0".repeat(31) + "2", why: "generation", fn: "killers:onEvent" });
        await sync();
      };
      await i.authEventsTurn(false);
      return ran(s);
    });
    expect(out).toBe(0);
    expect(asked.mock.calls.filter(([, , to]) => to === shard).map(([, source, , users]) => [source, users])).toEqual([[0, [{ userId: "u", reason: "restore" }]]]);
    asked.mockRestore();
  });

  it("is for what was due before this instance started, whatever the platform says of the turn, and for nothing that it wrote itself", async () => {
    const shard = "org:kill-older";
    const out = await held(shard, ten(), async (i, s) => {
      (i as unknown as { startedAt: number }).startedAt = Date.now() + 1; // as if they had come to the instance before
      const older = await marking(i, () => i.authEventsTurn(false));
      (i as unknown as { startedAt: number }).startedAt = Date.now();
      await (i as unknown as Shard).authSessionEvents(shard, 0, ten(10), lineage("killers:onEvent"));
      return { older, own: await marking(i, () => i.authEventsTurn(false)), ran: ran(s) };
    });
    expect(out).toEqual({ older: 10, own: 0, ran: 20 });
  });

  it("is for a profile row that was due before this instance started, with no session event there", async () => {
    const shard = "org:kill-older-profile";
    const rows = (from: number) => Array.from({ length: 5 }, (_, n) => profile(from + n, `p${from + n}`)) as never;
    const out = await held(shard, [], async (i, s) => {
      const deliver = (from: number) => (i as unknown as Shard).authInbox(shard, 0, rows(from), lineage("killers:sync"));
      await deliver(1);
      (i as unknown as { startedAt: number }).startedAt = Date.now() + 1; // as if they had come to the instance before
      const older = await marking(i, () => i.authEventsTurn(false));
      (i as unknown as { startedAt: number }).startedAt = Date.now();
      await deliver(6);
      return { older, own: await marking(i, () => i.authEventsTurn(false)), ran: ran(s) };
    });
    expect(out).toEqual({ older: 5, own: 0, ran: 10 });
  });

  it("charges only the entry it names, and only while that is still there", async () => {
    const shard = "org:kill-charge";
    const out = await held(shard, [event(1, "u"), event(2, "w")], async (i, s) => {
      const attempts = () => Object.fromEntries(s.storage.sql.exec(`SELECT "userId", "attempts" FROM "_ember_auth_sev"`).toArray().map((r) => [r.userId, r.attempts]));
      const ran = () => s.storage.sql.exec(`SELECT "label" FROM "runs" ORDER BY rowid`).toArray().map((r) => r.label);
      const find = async (key: string) => {
        (i as unknown as { subscriberKills: { mark(m: object): void } }).subscriberKills.mark({ lane: "session", userId: "u", source: 0, key });
        expect(await i.recordSubscriberKill()).toBe(true);
        return { attempts: attempts(), ran: ran(), left: i.getMeta("auth_inflight") };
      };
      return { applied: await find("s0"), there: await find("s1"), again: await i.recordSubscriberKill(), next: (await i.authEventsTurn(false), ran()) };
    });
    expect(out).toEqual({ applied: { attempts: { u: 0, w: 0 }, ran: [], left: null }, there: { attempts: { u: 1, w: 0 }, ran: [], left: null }, again: false, next: ["w:1"] });
    await until(async () => (await runDurableObjectAlarm(shardStub(shard) as never), applied(shard)), (l) => l.length === 2);
  });
});
