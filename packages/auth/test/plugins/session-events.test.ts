/**
 * #235 slice 5b (docs/design/auth-commands.md §9): session events end to end in workerd, from Better Auth's own writes on
 * the user's Auth object to the subscriber on a real app shard, at one Auth DO (without profile sync) and at N = 2 (with
 * it, through `emberAuthLazy`). The orders under failures are the walk's (`test/app-sync/session-events.test.ts`) and the
 * app shard's own (`packages/runtime/test/auth-session-events.test.ts`); here: that the pieces are wired, what leaves the
 * Auth object, that a restore is noticed by each queue for itself, and what a session write costs.
 *
 * Local workerd has no point-in-time restore: the tables are put back as they were, the object restarts, and the platform's
 * bookmark generation moves on (as `packages/runtime/test/auth-outbox-lineage.test.ts` does, and why).
 */
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_JOURNAL_TABLE } from "../../src/session-journal.ts";
import { sessionJournalDropDDL } from "../../src/session-journal.ts";
import { shardOf } from "../../src/routing.ts";
import { schema } from "./app.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { SessionsOneAuth, sessionsOne, SessionsTwoAuth, sessionsTwo, sessionWorld } from "./session-events-world.ts";
import { sessionCalls, sessionsFrom, sessionWire, type SessionsHost } from "./worker.ts";

type Event = { kind: string; userId: string; session?: Record<string, unknown>; sessions?: Record<string, unknown>[]; reason?: string };
const FIELDS = ["activeOrganizationId", "activeTeamId", "createdAt", "expiresAt", "id", "ipAddress", "userAgent", "userId"];
const HOSTS = [
  { name: "one Auth DO, without profile sync", key: "one", n: 1, host: sessionsOne, wrapped: SessionsOneAuth, ns: () => env.AUTH_SESSIONS_ONE, kinds: ["create", "delete"] },
  { name: "N = 2, with profile sync (emberAuthLazy)", key: "two", n: 2, host: sessionsTwo, wrapped: SessionsTwoAuth, ns: () => env.AUTH_SESSIONS_TWO, kinds: ["create", "update", "delete"] },
] as const;
type Host = (typeof HOSTS)[number];

const inDO = runInDurableObject as unknown as <R>(stub: DurableObjectStub, f: (instance: Record<string, (...a: never[]) => unknown>, state: DurableObjectState) => R | Promise<R>) => Promise<R>;
const authOf = (h: Host, k: number) => h.ns().get(h.ns().idFromName(k === 0 ? "auth" : `auth:${k}`));
const homeOf = (h: Host, userId: string) => (h.n === 1 ? 0 : shardOf(userId, h.n));
const shardStub = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const events = async (shard: string, userId: string): Promise<Event[]> => {
  const res = await SELF.fetch(`${ORIGIN}/api/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:sessionEvents", args: { userId }, shard }) });
  const body = (await res.json()) as { value?: Event[] };
  if (!body.value) throw new Error(JSON.stringify(body));
  return body.value;
};
const got = async (shard: string, userId: string, n: number) => {
  const e = await until(() => events(shard, userId), (x) => x.length >= n, 15_000);
  expect(e.length, JSON.stringify(e.map((x) => x.kind))).toBe(n);
  return e;
};
/** Nothing waits on `h`'s Auth object `k`. */
const drained = (h: Host, k: number) => until(() => inDO(authOf(h, k), (_i, s) => Number(s.storage.sql.exec(`SELECT (SELECT COUNT(*) FROM "${SESSION_JOURNAL_TABLE}") + (SELECT COUNT(*) FROM "_ember_session_outbox") AS n`).one().n)), (n) => n === 0);

/** Its error; not by `rejects`, which leaves an RPC's own promise unhandled. */
const refusal = (call: Promise<unknown>) => call.then(() => "resolved", (e: Error) => e.message);
/** An app shard that gets `h`'s session events: a new instance of it alone. */
async function subscribe(name: string, h: Host | null) {
  const id = env.SHARD.idFromName(name);
  if (h) sessionsFrom.set(id.toString(), h.host as SessionsHost);
  else sessionsFrom.delete(id.toString());
  await runInDurableObject(shardStub(name), () => {});
  await evictDurableObject(shardStub(name));
}
async function call(h: Host, path: string, body: unknown, cookie?: string) {
  const res = (await h.host.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "user-agent": "agent/1", "cf-connecting-ip": "203.0.113.7", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }), env as never))!;
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return { json: JSON.parse(text) as { token: string; user: { id: string } }, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}
async function signUp(h: Host) {
  const email = `sess-${rnd()}@example.test`;
  const r = await call(h, "/sign-up/email", { email, password, name: "U" });
  return { ...r, email, userId: r.json.user.id };
}
describe.each(HOSTS)("$name", (h) => {
  const SHARD = `sess:${h.key}`;
  beforeAll(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await subscribe(SHARD, h);
  });
  beforeEach(() => void ((sessionWorld.to = (host) => `sess:${host}`), (sessionWorld.off = false)));
  afterAll(async () => {
    await subscribe(SHARD, null);
    vi.restoreAllMocks();
  });

  it("sign-up, sign-in and sign-out reach the subscriber in order, with eight fields and never a token, on the wire or at rest", async () => {
    const wire: Array<{ args: Record<string, unknown> }> = [];
    sessionWire.set(SHARD, wire);
    const u = await signUp(h);
    const second = await call(h, "/sign-in/email", { email: u.email, password });
    await call(h, "/sign-out", {}, second.cookie);
    const e = await got(SHARD, u.userId, 3);
    expect(e.map((x) => x.kind)).toEqual(["create", "create", "delete"]);
    expect(e[2]!.session!.id).toBe(e[1]!.session!.id);
    for (const x of e) {
      expect(Object.keys(x).sort()).toEqual(["kind", "session", "userId"]);
      expect(Object.keys(x.session!).sort()).toEqual(FIELDS);
      expect(x.session).toMatchObject({ userId: u.userId, userAgent: "agent/1", activeOrganizationId: null });
      expect(x.session!.expiresAt).toBeGreaterThan(Date.now());
    }
    await drained(h, homeOf(h, u.userId));
    // A resync's answer, asked as an app shard does.
    await h.host.sessionEvents!.resync(env as never, homeOf(h, u.userId), SHARD, [{ userId: u.userId, reason: "gap" }]);
    await until(async () => wire.filter((r) => r.args.userId === u.userId).length, (n) => n === 4);
    sessionWire.delete(SHARD);
    const rows = wire.filter((r) => r.args.userId === u.userId);
    expect(rows.at(-1)!.args).toMatchObject({ kind: "sessionsResync", sev: 3, sessions: [e[0]!.session] });
    for (const r of rows) for (const s of [r.args.session ?? [], r.args.sessions ?? []].flat() as object[]) expect(Object.keys(s).sort()).toEqual(FIELDS);
    const text = JSON.stringify(rows);
    for (const token of [u.json.token, second.json.token]) {
      expect(token.length).toBeGreaterThan(20);
      expect(text).not.toContain(token);
    }
  });

  it("an update is an event only when the app asks for it, and only when what it shows changed", async () => {
    const u = await signUp(h);
    const stub = authOf(h, homeOf(h, u.userId));
    await got(SHARD, u.userId, 1);
    const write = (set: string, value: string) => inDO(stub, (_i, s) => {
      s.storage.sql.exec(`UPDATE "session" SET "${set}" = ? WHERE "userId" = ?`, value, u.userId);
      return s.storage.sql.exec(`SELECT "kind" FROM "${SESSION_JOURNAL_TABLE}"`).toArray().map((r) => r.kind);
    });
    expect(await write("updatedAt", new Date().toISOString())).toEqual([]);
    expect(await write("userAgent", "agent/2")).toEqual(h.kinds.includes("update" as never) ? ["update"] : []);
    // This write went around every method that arms the alarm: a restart finds its journal row.
    await evictDurableObject(stub);
    await runInDurableObject(stub, () => {});
    await drained(h, homeOf(h, u.userId));
    if (h.kinds.includes("update" as never)) expect((await got(SHARD, u.userId, 2))[1]).toMatchObject({ kind: "update", session: { userAgent: "agent/2" } });
    else await got(SHARD, u.userId, 1);
  });

  it("the Worker's lookup of an expired session deletes it, and the app hears of it at once", async () => {
    const u = await signUp(h);
    const stub = authOf(h, homeOf(h, u.userId));
    await got(SHARD, u.userId, 1);
    await drained(h, homeOf(h, u.userId));
    await inDO(stub, async (_i, s) => {
      s.storage.sql.exec(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`, new Date(Date.now() - 1_000).toISOString(), u.userId);
      s.storage.sql.exec(`DELETE FROM "${SESSION_JOURNAL_TABLE}"`); // that update's own event, where the app asks for it
      await s.storage.deleteAlarm();
    });
    expect(await (stub as unknown as { lookupSession(q: { token: string }): Promise<unknown> }).lookupSession({ token: u.json.token })).toBeNull();
    expect((await got(SHARD, u.userId, 2))[1]!.kind).toBe("delete");
  });

  it("every call of the Auth class that ends looks at the journal, those added later too: what it wrote waits for no other call", async () => {
    /** The class under the wrap: a method the wrap must cover, unless it is named here, with the reason. */
    const notCovered = {
      constructor: "not a method",
      alarm: "looks for itself, after everything it runs",
      boot: "before the tables: the wrap's constructor looks after it",
      migrate: "the boot's",
      authStatus: "writes nothing",
      names: "a helper that answers at once: the call it serves looks",
    } as Record<string, string>;
    const names = new Set<string>();
    // `SessionsOneAuth` is a subclass of the wrapped class, for this file.
    const wrap = h.n === 1 ? (Object.getPrototypeOf(h.wrapped.prototype) as object) : (h.wrapped.prototype as object);
    for (let p = Object.getPrototypeOf(wrap) as object; p !== Object.prototype; p = Object.getPrototypeOf(p) as object) for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) if (typeof d.value === "function") names.add(k);
    const calls = [...names].filter((k) => !(k in notCovered));
    expect(calls).toEqual(expect.arrayContaining(["fetch", "handle", "api", "importUsers", "importAuthTables", "adminRevoke", "applyCommands", "lookupSession", "credentialHash", "remote", "deliver"]));
    const left = await inDO(authOf(h, 0), async (i, s) => {
      s.storage.sql.exec(`INSERT INTO "${SESSION_JOURNAL_TABLE}" ("kind", "user_id", "at", "data") VALUES ('gone', 'nobody', 0, NULL)`);
      const real = { get: s.storage.getAlarm, set: s.storage.setAlarm };
      let armed = 0;
      s.storage.getAlarm = async () => null;
      s.storage.setAlarm = async () => void armed++;
      const missing: string[] = [];
      try {
        for (const name of calls) {
          armed = 0;
          // No arguments: most refuse them. Only the end of the call matters.
          await (async () => i[name]!())().catch(() => {});
          if (!armed) missing.push(name);
        }
      } finally {
        s.storage.getAlarm = real.get;
        s.storage.setAlarm = real.set;
      }
      await s.storage.setAlarm(Date.now() + 1);
      return missing;
    });
    expect(left).toEqual([]);
    await drained(h, 0);
  });

  it("a journal longer than one alarm takes is gone on with, and so is what the Auth object's own alarm wrote", async () => {
    const stub = authOf(h, 0);
    await drained(h, 0);
    const own = h.n === 1 ? Object.getPrototypeOf(Object.getPrototypeOf(h.wrapped.prototype)) : Object.getPrototypeOf(h.wrapped.prototype);
    const run = (rows: number) =>
      inDO(stub, async (i, s) => {
        // Rows that become no event, so only the journal can ask for the next alarm.
        const add = (n: number) => s.storage.sql.exec(`INSERT INTO "${SESSION_JOURNAL_TABLE}" ("kind", "user_id", "at") WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) SELECT 'gone', 'nobody', 0 FROM c`, n);
        await s.storage.deleteAlarm();
        const spy = rows ? null : vi.spyOn(own as { alarm(): Promise<void> }, "alarm").mockImplementation(async () => void add(1));
        if (rows) add(rows);
        try {
          await i.alarm!();
        } finally {
          spy?.mockRestore();
        }
        return { left: Number(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "${SESSION_JOURNAL_TABLE}"`).one().n), alarm: (await s.storage.getAlarm()) !== null };
      });
    expect(await run(2_050)).toEqual({ left: 50, alarm: true });
    await drained(h, 0);
    expect(await run(0)).toEqual({ left: 1, alarm: true });
    await drained(h, 0);
  });

  it("a delivery carries at most 4 MB of events, and calls the subscriber by the name the app has now", async () => {
    const u = await signUp(h);
    const k = homeOf(h, u.userId);
    await got(SHARD, u.userId, 1);
    await drained(h, k);
    const wire: Array<{ fn: string }> = [];
    const calls: number[] = [];
    await inDO(authOf(h, k), async (i, s) => {
      for (let n = 0; n < 4; n++) await (i.sessionResync as unknown as (t: string, users: object[]) => Promise<void>)(SHARD, [{ userId: u.userId, reason: "gap" }]);
      s.storage.sql.exec(`UPDATE "_ember_session_outbox" SET "fn" = 'app:renamedSince', "args" = json_set("args", '$.sessions[0].userAgent', ?)`, "x".repeat(1_500_000));
      sessionWire.set(SHARD, wire);
      sessionCalls.set(SHARD, calls);
    });
    await drained(h, k);
    sessionWire.delete(SHARD);
    sessionCalls.delete(SHARD);
    expect(calls).toEqual([2, 2]);
    expect(wire.map((r) => r.fn)).toEqual(Array.from({ length: 4 }, () => "app:onSession"));
  });

  it("app shards that fail are tried again a hundred at a time, a second apart, whatever else wakes the queue", async () => {
    const stub = authOf(h, 0);
    await drained(h, 0);
    const sent = await inDO(stub, async (i, s) => {
      const o = i as unknown as { env: Record<string, unknown>; alarm(): Promise<void> };
      const real = o.env;
      let calls = 0;
      await s.storage.deleteAlarm();
      for (let n = 0; n < 250; n++) s.storage.sql.exec(`INSERT INTO "_ember_session_outbox" (key, fn, shard, event, args, attempts, next_at, created_at) VALUES ('k', 'f', ?, 'create', '{}', 9, 1, 0)`, `sess:down${n}`);
      o.env = { ...real, SHARD: { idFromName: (n: string) => n, get: () => ({ authSessionEvents: async () => (calls++, Promise.reject(new Error("down"))) }) } };
      try {
        await o.alarm();
        const first = calls;
        await o.alarm();
        return { first, second: calls - first };
      } finally {
        o.env = real;
        s.storage.sql.exec(`DELETE FROM "_ember_session_outbox" WHERE "shard" LIKE 'sess:down%'`);
      }
    });
    expect(sent).toEqual({ first: 100, second: 0 });
  });

  it("a deleted user: their sessions' deletes, then userGone, once, whatever is asked again", async () => {
    const u = await signUp(h);
    const k = homeOf(h, u.userId);
    await got(SHARD, u.userId, 1);
    await inDO(authOf(h, k), async (_i, s) => {
      s.storage.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, u.userId);
      await s.storage.setAlarm(Date.now() + 1);
    });
    expect((await got(SHARD, u.userId, 3)).map((e) => e.kind)).toEqual(["create", "delete", "userGone"]);
    await h.host.sessionEvents!.resync(env as never, k, SHARD, [{ userId: u.userId, reason: "gap" }]);
    await drained(h, k);
    const last = () => inDO(shardStub(SHARD), (_i, s) => Number(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_session_inbox"`).one().n));
    await until(last, (n) => n === 0);
    await got(SHARD, u.userId, 3);
    expect(await h.host.sessionEvents!.targets(env as never, u.userId)).toEqual([SHARD]);
  });

  // At N = 2 a user's home is drawn: each Auth shard once, since a call it is asked below belongs to shard 0.
  it.each(h.n === 1 ? [0] : [0, 1])("a `to` that fails holds the events, not the sign-in, and they come in order once it answers (Auth object %i)", async (home) => {
    // Drawn while `to` answers: a user held on the other object would still wait there in the next test.
    let u = await signUp(h);
    while (homeOf(h, u.userId) !== home) u = await signUp(h);
    const k = home;
    await got(SHARD, u.userId, 1);
    for (let i = 0; i < h.n; i++) await drained(h, i);
    let bad = true;
    sessionWorld.to = (host) => {
      if (bad) throw new Error("no such shard yet");
      return `sess:${host}`;
    };
    await call(h, "/sign-in/email", { email: u.email, password });
    const second = await call(h, "/sign-in/email", { email: u.email, password });
    const status = () => inDO(authOf(h, k), (i) => i.authStatus!() as Promise<{ sessionEvents: { journal: number; convert: { failures: number; error: string } | null } }>);
    const s = await until(status, (x) => (x.sessionEvents.convert?.failures ?? 0) >= 2);
    expect(s.sessionEvents).toMatchObject({ journal: 2, convert: { error: "no such shard yet" } });
    expect(await events(SHARD, u.userId)).toHaveLength(1);
    // An alarm for something else does not try it before its backoff.
    const tries = await inDO(authOf(h, k), async (i, s) => {
      const key = `SELECT value FROM _ember_replication_meta WHERE key = 'session_convert'`;
      const held = { ...(JSON.parse(String(s.storage.sql.exec(key).one().value)) as { failures: number }), retryAt: Date.now() + 60_000 };
      s.storage.sql.exec(`UPDATE _ember_replication_meta SET value = ? WHERE key = 'session_convert'`, JSON.stringify(held));
      await i.alarm!();
      const after = JSON.parse(String(s.storage.sql.exec(key).one().value)) as { failures: number };
      // Nor does a call: it sets the alarm for the backoff's end.
      await s.storage.deleteAlarm();
      await (i.lookupSession as unknown as (q: { token: string }) => Promise<unknown>)({ token: "none" }).catch(() => {}); // shard 1 refuses it: only its end matters
      expect(await s.storage.getAlarm()).toBeGreaterThanOrEqual(held.retryAt);
      s.storage.sql.exec(`UPDATE _ember_replication_meta SET value = ? WHERE key = 'session_convert'`, JSON.stringify({ ...held, retryAt: 0 }));
      await s.storage.setAlarm(Date.now() + 1);
      return after.failures - held.failures;
    });
    expect(tries).toBe(0);
    bad = false;
    const e = await got(SHARD, u.userId, 3);
    expect(e[1]!.session!.createdAt as number).toBeLessThanOrEqual(e[2]!.session!.createdAt as number);
    expect(second.json.user.id).toBe(u.userId);
    expect((await until(status, (x) => x.sessionEvents.convert === null)).sessionEvents.journal).toBe(0);
  });

  it("a `to` that names a shard kind the app does not declare holds them too: the alarm knows the app's kinds", async ({ onTestFinished }) => {
    // This file's app declares no kind, so any is taken. The Worker's schema, with the replica tables, shares this object.
    const kinds = schema.manifest.shards as Record<string, unknown>;
    onTestFinished(() => void delete kinds.sess);
    kinds.sess = {};
    sessionWorld.to = () => "undeclared:x";
    const u = await signUp(h);
    const status = () => inDO(authOf(h, homeOf(h, u.userId)), (i) => i.authStatus!() as Promise<{ sessionEvents: { journal: number; convert: { error: string } | null } }>);
    expect((await until(status, (x) => x.sessionEvents.convert !== null)).sessionEvents).toMatchObject({ journal: 1, convert: { error: expect.stringMatching(/"undeclared:x", a shard kind the schema does not declare/) } });
    sessionWorld.to = (host) => `sess:${host}`;
    await got(SHARD, u.userId, 1);
  });

  it("an alarm that cannot be set does not fail the call that wrote: it is logged, and the next call sends the event", async ({ onTestFinished }) => {
    const u = await signUp(h);
    const k = homeOf(h, u.userId);
    await got(SHARD, u.userId, 1);
    await drained(h, k);
    const swap = (fail: boolean) =>
      inDO(authOf(h, k), async (_i, s) => {
        const st = s.storage as unknown as Record<string, unknown>;
        if (!fail) return void delete st.setAlarm;
        await s.storage.deleteAlarm();
        st.setAlarm = async () => Promise.reject(new Error("no alarm today"));
      });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => void log.mockRestore());
    await swap(true);
    try {
      const second = await call(h, "/sign-in/email", { email: u.email, password });
      expect(second.json.token).toBeTruthy();
      expect(log.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/the alarm for what a call wrote could not be set/));
    } finally {
      await swap(false);
    }
    expect(await events(SHARD, u.userId)).toHaveLength(1);
    await call(h, "/get-session", undefined, u.cookie).catch(() => {});
    expect((await got(SHARD, u.userId, 2))[1]!.kind).toBe("create");
  });

  it("an announcement is retried at 50 app shards per pass", async () => {
    const stub = authOf(h, 0);
    await drained(h, 0);
    const tried = await inDO(stub, async (i, s) => {
      const o = i as unknown as { env: Record<string, unknown>; alarm(): Promise<void> };
      const real = o.env;
      const meta = (key: string) => JSON.parse(String(s.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = ?`, key).one().value)) as { epoch: string };
      let calls = 0;
      await s.storage.deleteAlarm();
      const retry = Object.fromEntries(Array.from({ length: 120 }, (_, n) => [`sess:owed${n}`, { tries: 1, at: 0 }]));
      s.storage.sql.exec(`INSERT OR REPLACE INTO _ember_replication_meta (key, value) VALUES ('session_announce', ?)`, JSON.stringify({ epoch: meta("session_epoch").epoch, after: null, retry }));
      // Each is owed one row's worth of numbering: without it there is nothing to announce to it.
      for (const t of Object.keys(retry)) s.storage.sql.exec(`INSERT INTO "_ember_auth_session_sev" ("userId", "target", "sev", "pseq") VALUES (?, ?, 1, 1)`, `u-${t}`, t);
      o.env = { ...real, SHARD: { idFromName: (n: string) => n, get: () => ({ authSessionEvents: async () => (calls++, Promise.reject(new Error("down"))) }) } };
      try {
        await o.alarm();
        return calls;
      } finally {
        o.env = real;
        s.storage.sql.exec(`DELETE FROM _ember_replication_meta WHERE key = 'session_announce'`);
        s.storage.sql.exec(`DELETE FROM "_ember_auth_session_sev" WHERE "target" LIKE 'sess:owed%'`);
      }
    });
    expect(tried).toBe(50);
  });

  it("refuses a call it cannot answer: another shape of arguments", async () => {
    const stub = authOf(h, 0) as unknown as { sessionResync(...a: unknown[]): Promise<void>; sessionAudit(...a: unknown[]): Promise<unknown> };
    expect(await refusal(stub.sessionResync("no shard", []))).toMatch(/a shard name/);
    expect(await refusal(stub.sessionResync(SHARD, Array.from({ length: 501 }, () => ({ userId: "u", reason: "gap" }))))).toMatch(/at most 500/);
    expect(await refusal(stub.sessionResync(SHARD, [{ userId: "u", reason: "other" }]))).toMatch(/sessionResync/);
    expect(await refusal(stub.sessionAudit(SHARD, -1, undefined, null))).toMatch(/invalid target/);
  });

  it("only one queue's lineage ends: the other's stays", async () => {
    if (h.n === 1) return; // one lineage only
    const stub = authOf(h, 1);
    const epochs = () => inDO(stub, (_i, s) => Object.fromEntries(s.storage.sql.exec(`SELECT key, value FROM _ember_replication_meta WHERE key IN ('session_epoch', 'outbox_epoch')`).toArray().map((r) => [r.key, (JSON.parse(String(r.value)) as { epoch?: string }).epoch])));
    let u = await signUp(h);
    while (homeOf(h, u.userId) !== 1) u = await signUp(h);
    await got(SHARD, u.userId, 1);
    for (const [ends, stays] of [["session_epoch", "outbox_epoch"], ["outbox_epoch", "session_epoch"]] as const) {
      const before = await until(epochs, (e) => !!e.session_epoch && !!e.outbox_epoch);
      await inDO(stub, (_i, s) => void s.storage.sql.exec(`UPDATE _ember_replication_meta SET value = json_set(value, '$.gen', '00000000-moved') WHERE key = ?`, ends));
      await evictDurableObject(stub);
      // Where each keeps its epoch and what it still has to announce: never the other's.
      const kept = await inDO(stub, async (i, s) => {
        const q = s.storage.sql;
        const real = q.exec;
        const keys = new Set<string>();
        (q as { exec: unknown }).exec = (...a: Parameters<typeof q.exec>) => {
          if (/^INSERT INTO _ember_replication_meta/.test(a[0])) keys.add(String(a[1]));
          return real.apply(q, a);
        };
        try {
          await i.alarm!();
        } finally {
          (q as { exec: unknown }).exec = real;
        }
        return [...keys].sort();
      });
      expect(kept).toEqual(ends === "session_epoch" ? ["session_announce", "session_epoch"] : ["outbox_announce", "outbox_epoch"]);
      const after = await until(epochs, (e) => e[ends] !== before[ends]);
      expect(after[ends]! > before[ends]!).toBe(true);
      expect(after[stays]).toBe(before[stays]);
    }
  });

  it("in use, an Auth object that has app shards to tell of a restore is kept awake for each queue alone, once its generation moved (#1011)", async () => {
    const u = await signUp(h);
    const stub = authOf(h, homeOf(h, u.userId));
    await got(SHARD, u.userId, 1);
    await drained(h, homeOf(h, u.userId));
    /** Whether a call sets the time, with each lineage minted under the generation `gens` says. */
    const kept = async (gens: Record<string, string>) => {
      await evictDurableObject(stub);
      return inDO(stub, async (i, s) => {
        await s.blockConcurrencyWhile(async () => {});
        const q = s.storage.sql;
        const was = q.exec(`SELECT key, value FROM _ember_replication_meta WHERE key IN ('session_epoch', 'outbox_epoch')`).toArray();
        const put = (key: unknown, value: unknown) => void q.exec(`UPDATE _ember_replication_meta SET value = ? WHERE key = ?`, String(value), String(key));
        for (const r of was) put(r.key, JSON.stringify({ ...JSON.parse(String(r.value)), gen: gens[String(r.key)] ?? "00000000" }));
        await (i as unknown as { lookupSession(q: { token: string }): Promise<unknown> }).lookupSession({ token: u.json.token });
        for (const r of was) put(r.key, r.value);
        return q.exec(`DELETE FROM _ember_replication_meta WHERE key = 'awake_until' RETURNING 1`).toArray().length > 0;
      });
    };
    expect(await kept({})).toBe(false);
    expect(await kept({ session_epoch: "00000001" })).toBe(true);
    expect(await kept({ outbox_epoch: "00000001" })).toBe(h.n > 1);
  });

  // Last: the generation it fakes is over with its instance, which every queue then takes for a restore too.
  it("the Auth object restored: the session events' queue notices by itself, the app gets the sessions as they are, and what follows applies", async () => {
    const u = await signUp(h);
    const k = homeOf(h, u.userId);
    const stub = authOf(h, k);
    await got(SHARD, u.userId, 1);
    await drained(h, k);
    const lineages = () => inDO(stub, (_i, s) => Object.fromEntries(s.storage.sql.exec(`SELECT key, value FROM _ember_replication_meta WHERE key IN ('session_epoch', 'outbox_epoch')`).toArray().map((r) => [r.key, (JSON.parse(String(r.value)) as { epoch: string }).epoch])));
    const before = await lineages();
    // One Auth DO has no profile lineage at all (nothing else could tell session events).
    expect(Object.keys(before).sort()).toEqual(h.n === 1 ? ["session_epoch"] : ["outbox_epoch", "session_epoch"]);
    const point = await inDO(stub, (_i, s) => ({ session: s.storage.sql.exec(`SELECT * FROM "session" WHERE "userId" = ?`, u.userId).toArray(), sev: s.storage.sql.exec(`SELECT * FROM "_ember_auth_session_sev"`).toArray(), seq: Number(s.storage.sql.exec(`SELECT seq FROM sqlite_sequence WHERE name = '_ember_session_outbox'`).one().seq) }));
    // The lineage the restore erases: a second session, which the app hears of.
    await call(h, "/sign-in/email", { email: u.email, password });
    const erased = (await got(SHARD, u.userId, 2))[1]!.session!.id;
    await drained(h, k);
    await inDO(stub, (_i, s) => {
      const q = s.storage.sql;
      q.exec(`DELETE FROM "session" WHERE "id" = ?`, erased);
      q.exec(`DELETE FROM "${SESSION_JOURNAL_TABLE}"`);
      q.exec(`DELETE FROM "_ember_auth_session_sev"`);
      for (const r of point.sev) q.exec(`INSERT INTO "_ember_auth_session_sev" ("userId", "target", "sev", "pseq", "gone_at") VALUES (?, ?, ?, ?, ?)`, r.userId!, r.target!, r.sev!, r.pseq!, r.gone_at!);
      q.exec(`UPDATE sqlite_sequence SET seq = ? WHERE name = '_ember_session_outbox'`, point.seq);
    });
    await evictDurableObject(stub);
    await inDO(stub, async (_i, s) => {
      const real = s.storage.getCurrentBookmark.bind(s.storage);
      s.storage.getCurrentBookmark = async () => (await real()).replace(/^[0-9a-f]{8}/i, (g) => (parseInt(g, 16) + 1).toString(16).padStart(8, "0"));
      await s.storage.setAlarm(Date.now() + 1);
    });
    const e = await got(SHARD, u.userId, 3);
    expect(e[2]).toMatchObject({ kind: "sessionsResync", reason: "restore" });
    expect(e[2]!.sessions!.map((s) => s.id)).toEqual(point.session.map((s) => s.id));
    const after = await lineages();
    for (const key of Object.keys(before)) expect(after[key]! > before[key]!, key).toBe(true);
    // Numbered below what the app had applied before: told apart by the epoch.
    await call(h, "/sign-in/email", { email: u.email, password });
    expect((await got(SHARD, u.userId, 4))[3]!.kind).toBe("create");
  });
});

describe("one Auth DO", () => {
  const h = HOSTS[0];
  const SHARD = "sess:one";
  const stub = authOf(h, 0);
  beforeAll(() => subscribe(SHARD, h));
  afterAll(() => subscribe(SHARD, null));
  beforeEach(() => void ((sessionWorld.to = () => SHARD), (sessionWorld.off = false)));

  it("a subscription turned off leaves no table and no row; on again, it numbers from 1 under a newer epoch and the app shard asks for its users", async ({ onTestFinished }) => {
    const u = await signUp(h);
    await got(SHARD, u.userId, 1);
    await drained(h, 0);
    const epoch = () => inDO(stub, (_i, s) => JSON.parse(String(s.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'session_epoch'`).one().value)) as { epoch?: string; rebuilt?: true; after?: string });
    const first = (await epoch()).epoch!;
    // The class boots without the subscription: its own part of it is dropping the triggers (`sessionJournalDropDDL`).
    await inDO(stub, (_i, s) => { for (const q of sessionJournalDropDDL()) s.storage.sql.exec(q); });
    sessionWorld.off = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => void warn.mockRestore());
    const warned = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => /auth session events are/.test(m)).map((m) => /are (off|on again)/.exec(m)![1]);
    // The class of this test always has the triggers' DDL; the wrap is what runs without.
    await evictDurableObject(stub);
    const tables = () => inDO(stub, (_i, s) => s.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%session%' AND name LIKE '\\_ember%' ESCAPE '\\'`).toArray().map((r) => r.name));
    expect(await tables()).toEqual([]);
    expect(await epoch()).toEqual({ rebuilt: true, after: first });
    expect(warned()).toEqual(["off"]);
    expect(await refusal(h.host.sessionEvents!.targets(env as never, u.userId))).toMatch(/does not subscribe/);
    await inDO(stub, (_i, s) => { for (const q of sessionJournalDropDDL()) s.storage.sql.exec(q); });
    sessionWorld.off = false;
    await evictDurableObject(stub);
    await call(h, "/sign-in/email", { email: u.email, password });
    const e = await got(SHARD, u.userId, 2);
    expect(e[1]).toMatchObject({ kind: "sessionsResync", reason: "restore" });
    expect(e[1]!.sessions).toHaveLength(2);
    expect((await epoch()).epoch! > first).toBe(true);
    await evictDurableObject(stub);
    await epoch();
    expect(warned()).toEqual(["off", "on again"]);
  });

  it("an Auth class without the subscription, rolled back alone, signs in: the triggers go with their table; and one left without it is put right", async () => {
    const u = await signUp(h);
    await got(SHARD, u.userId, 1);
    await drained(h, 0);
    const journal = () => inDO(stub, (_i, s) => s.storage.sql.exec(`SELECT type, COUNT(*) AS n FROM sqlite_master WHERE name LIKE '\\_ember\\_session\\_journal%' ESCAPE '\\' GROUP BY type ORDER BY type`).toArray().map((r) => `${String(r.type)} ${Number(r.n)}`));
    expect(await journal()).toEqual(["table 1", "trigger 3"]);
    // Such a class leaves the triggers as they are; the runtime's wrap, which it tells nothing, drops the tables.
    sessionWorld.off = true;
    await evictDurableObject(stub);
    expect(await journal()).toEqual([]);
    await call(h, "/sign-in/email", { email: u.email, password });
    // The triggers without their table, as a version before this one left them: the boot sees it.
    sessionWorld.off = false;
    await evictDurableObject(stub);
    expect(await journal()).toEqual(["table 1", "trigger 3"]);
    await inDO(stub, (_i, s) => void s.storage.sql.exec(`DROP TABLE "${SESSION_JOURNAL_TABLE}"`));
    await evictDurableObject(stub);
    expect(await journal()).toEqual(["table 1", "trigger 3"]);
    await call(h, "/sign-in/email", { email: u.email, password });
    await drained(h, 0);
  });

  it("an audit is from the mark under the queue's own epoch, and from the start under any other", async () => {
    const u = await signUp(h);
    await got(SHARD, u.userId, 1);
    await drained(h, 0);
    const { epoch, mark } = await inDO(stub, (_i, s) => ({
      epoch: (JSON.parse(String(s.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'session_epoch'`).one().value)) as { epoch: string }).epoch,
      mark: Number(s.storage.sql.exec(`SELECT MAX("pseq") AS m FROM "_ember_auth_session_sev"`).one().m),
    }));
    const audit = (from: number, of: string | null) => h.host.sessionEvents!.audit(env as never, 0, SHARD, from, undefined, of);
    expect(await audit(mark, epoch)).toEqual({ sent: 0, next: null });
    expect((await audit(mark, "0".repeat(32))).sent).toBeGreaterThan(0);
    await drained(h, 0);
  });

  it("what an earlier instance left in the journal is sent once the object starts, with nothing else to wake it", async () => {
    const u = await signUp(h);
    await got(SHARD, u.userId, 1);
    await drained(h, 0);
    await inDO(stub, async (_i, s) => {
      s.storage.sql.exec(`DELETE FROM "session" WHERE "userId" = ?`, u.userId); // around every method that sets the alarm
      await s.storage.deleteAlarm();
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, () => {});
    expect((await got(SHARD, u.userId, 2))[1]!.kind).toBe("delete");
  });

  it("costs one row on the write, and nothing without a subscription", async () => {
    const u = await signUp(h);
    await got(SHARD, u.userId, 1);
    await drained(h, 0);
    /** Rows written by a session's create and delete, and by everything until its two events are delivered. */
    const cost = await inDO(stub, async (i, s) => {
      const q = s.storage.sql;
      const write = () => {
        const now = new Date().toISOString();
        const id = crypto.randomUUID();
        const c = q.exec(`INSERT INTO "session" ("id", "userId", "token", "createdAt", "updatedAt", "expiresAt") VALUES (?, ?, ?, ?, ?, ?)`, id, u.userId, id, now, now, now);
        c.toArray();
        const d = q.exec(`DELETE FROM "session" WHERE "id" = ?`, id);
        d.toArray();
        return c.rowsWritten + d.rowsWritten;
      };
      const on = write();
      const cursors: Array<{ rowsWritten: number }> = [];
      const real = q.exec;
      (q as { exec: unknown }).exec = (...a: Parameters<typeof q.exec>) => {
        const c = real.apply(q, a);
        cursors.push(c);
        return c;
      };
      try {
        await i.alarm!();
      } finally {
        (q as { exec: unknown }).exec = real;
      }
      const drain = cursors.reduce((n, c) => n + c.rowsWritten, 0);
      const ddl = q.exec(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${SESSION_JOURNAL_TABLE}%'`).toArray().map((r) => String(r.sql));
      for (const t of sessionJournalDropDDL()) q.exec(t);
      const off = write();
      for (const t of ddl) q.exec(t);
      return { on, off, drain };
    });
    console.log(`session events cost: ${JSON.stringify(cost)}`);
    expect(cost.on - cost.off).toBe(2); // the two events' journal rows
    expect(cost.drain).toBeGreaterThan(0);
  });
});
