/**
 * #602: an Auth object that is back at an earlier point (Cloudflare's point-in-time restore), and the organization shards that
 * hold what it sent before; and an organization's shard that is back itself (`ember restore`). On the real Auth and Shard objects, at one Auth object and at four.
 */
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importPlaceKey, shardOf } from "../../src/routing.ts";
import type { Shard as EmberShard } from "@freecorps/ember-runtime";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { copiesFrom } from "./worker.ts";
import { bookmark, SUBS_PLACE_KEY, SUBS_SHARDS, subsFour, subsOne, subsSerial } from "./subscriptions-world.ts";

type Row = Record<string, unknown>;
afterEach(() => {
  Object.assign(bookmark, { readable: true, silent: false });
  vi.restoreAllMocks();
});

type Point = { tables: Map<string, Row[]>; sequence: Row[] };

describe.each([1, SUBS_SHARDS])("N = %i", (N) => {
  const auth = N === 1 ? subsOne : subsFour;
  const ns = N === 1 ? env.AUTH_SUBS_ONE : env.AUTH_SUBS_FOUR;
  const homeOf = (id: string) => (N === 1 ? 0 : shardOf(id, N));
  type Home = DurableObjectStub & AuthRpc & { replicaStatus(): Promise<{ journal: number; targets: Array<{ target: string; pending: number; dead: number; last_seq: number; last_error: string | null }> }>; replicaResync(shard: string | null): Promise<unknown> };
  const authAt = (k: number) => ns.get(ns.idFromName(k === 0 ? "auth" : `auth:${k}`)) as unknown as Home;
  const members = async (org: string) => (await runInDurableObject(env.SHARD.get(env.SHARD.idFromName(`org:${org}`)), (_i, s) => s.storage.sql.exec(`SELECT "userId" FROM "auth:member"`).toArray())).map((r) => String(r.userId)).sort();
  const inAuth = async (home: Home, org: string) => (await runInDurableObject(home, (_i, s) => s.storage.sql.exec(`SELECT "userId" FROM "member" WHERE "organizationId" = ?`, org).toArray())).map((r) => String(r.userId)).sort();
  async function call(path: string, token: string | null, body: unknown) {
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
    const text = await res.text();
    expect(res.status, `${path}: ${text}`).toBe(200);
    return JSON.parse(text) as any;
  }
  /** An email whose sign-up is homed on Auth shard 3: everything of a test is on one Auth object. */
  async function email(): Promise<string> {
    if (N === 1) return `rest-${rnd()}@example.test`;
    const key = await importPlaceKey(SUBS_PLACE_KEY);
    for (;;) {
      const e = `rest-${rnd()}@example.test`;
      const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${e}`)));
      if ((((v[0]! << 8) | v[1]!) % 4096) % N === 3) return e;
    }
  }
  const signUp = async () => call("/sign-up/email", null, { email: await email(), password, name: "Synthetic" });
  const sent = (home: Home, org: string) => until(() => home.replicaStatus(), (s) => s.journal === 0 && s.targets.every((t) => t.target !== `org:${org}` || (t.pending === 0 && t.dead === 0)), 15_000);
  async function world() {
    const owner = await signUp();
    const org = await call("/organization/create", owner.token, { name: "Synthetic", slug: `rest-${rnd()}` });
    const home = authAt(homeOf(org.id));
    /** Joins by invitation, as a person does. */
    const join = async () => {
      const u = await signUp();
      const i = await call("/organization/invite-member", owner.token, { email: u.user.email, role: "member", organizationId: org.id });
      await runInDurableObject(home, (_i, s) => void s.storage.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, u.user.id));
      await call("/organization/accept-invitation", u.token, { invitationId: i.id });
      return u.user.id as string;
    };
    const leave = (userId: string) => runInDurableObject(home, (_i, s) => String(s.storage.sql.exec(`SELECT "id" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, userId, org.id).one().id)).then((id) => call("/organization/remove-member", owner.token, { memberIdOrEmail: id, organizationId: org.id }));
    return { owner: owner.user.id as string, token: owner.token as string, org: org.id as string, home, join, leave };
  }

  const own = (n: string) => !n.startsWith("sqlite_") && !n.startsWith("_cf_");
  const namesIn = (sql: SqlStorage) => sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name)).filter(own);
  const point = (home: Home) =>
    runInDurableObject(home, (_i, s): Point => {
      const { sql } = s.storage;
      return { tables: new Map(namesIn(sql).map((n) => [n, sql.exec(`SELECT * FROM "${n}"`).toArray()])), sequence: sql.exec(`SELECT name, seq FROM sqlite_sequence`).toArray() };
    });
  /** The local workerd has no restore: every table and counter as at `to`, a new object, and another generation of its bookmark (R6). */
  async function restore(home: Home, to: Point, readable: boolean) {
    await runInDurableObject(home, (_i, s) => {
      const { sql } = s.storage;
      s.storage.transactionSync(() => {
        sql.exec("PRAGMA defer_foreign_keys = ON");
        const triggers = sql.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`).toArray();
        for (const t of triggers) sql.exec(`DROP TRIGGER "${String(t.name)}"`);
        for (const n of namesIn(sql)) sql.exec(to.tables.has(n) ? `DELETE FROM "${n}"` : `DROP TABLE "${n}"`);
        for (const [n, rows] of to.tables) {
          for (const r of rows) {
            const c = Object.keys(r);
            sql.exec(`INSERT INTO "${n}" (${c.map((x) => `"${x}"`).join()}) VALUES (${c.map(() => "?").join()})`, ...c.map((x) => r[x]));
          }
        }
        sql.exec("DELETE FROM sqlite_sequence");
        for (const r of to.sequence) sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", r.name, r.seq);
        for (const t of triggers) sql.exec(String(t.sql));
      });
    });
    bookmark.by++;
    bookmark.readable = readable;
    await evictDurableObject(home);
  }

  /** When this object's last resync of any organization began (0: none yet), and the bookmark's generation it keeps. */
  const kept = (home: Home) =>
    runInDurableObject(home, (_i, s) => {
      const m = new Map(s.storage.sql.exec(`SELECT key, value FROM _ember_replication_meta`).toArray().map((r) => [String(r.key), String(r.value)]));
      return { resync: Number(m.get("resync_at") ?? 0), generation: m.get("replica_generation") };
    });
  /** An organization with two members; `dan` joins after the point that `restore` goes back to. */
  async function restored(readable = true) {
    const w = await world();
    const [bea, cid] = [await w.join(), await w.join()];
    await until(() => members(w.org), (m) => m.length === 3, 15_000);
    await sent(w.home, w.org);
    const other = (await call("/organization/create", w.token, { name: "Other", slug: `rest-${rnd()}` })).id as string;
    expect(homeOf(other)).toBe(homeOf(w.org));
    await until(() => members(other), (m) => m.length === 1, 15_000);
    await sent(w.home, other);
    const p = await point(w.home);
    const dan = await w.join();
    await until(() => members(w.org), (m) => m.includes(dan), 15_000);
    await sent(w.home, w.org);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await restore(w.home, p, readable);
    return { ...w, bea, cid, dan, other };
  }

  it("after a restore the organization's shard has the Auth object's rows again, by itself, and then every change", async () => {
    const w = await restored();
    // The start of the object is enough: nobody writes.
    await w.home.replicaStatus();
    const rows = [w.owner, w.bea, w.cid].sort();
    expect(await until(() => members(w.org), (m) => !m.includes(w.dan), 15_000)).toEqual(rows);
    expect(await inAuth(w.home, w.org)).toEqual(rows);
    await w.leave(w.bea);
    expect(await until(() => members(w.org), (m) => !m.includes(w.bea), 15_000)).toEqual([w.owner, w.cid].sort());
    // The next start finds the generation it keeps: no second resync.
    await sent(w.home, w.org);
    const before = await kept(w.home);
    await evictDurableObject(w.home);
    await w.leave(w.cid);
    expect(await until(() => members(w.org), (m) => !m.includes(w.cid), 15_000)).toEqual([w.owner]);
    expect(await kept(w.home)).toEqual(before);
  }, 60_000);

  it("a generation that cannot be read: the shard's answer shows the restore at the next change, and the next start compares", async () => {
    const w = await restored(false);
    await w.leave(w.bea);
    expect(await until(() => members(w.org), (m) => !m.includes(w.dan) && !m.includes(w.bea), 15_000)).toEqual([w.owner, w.cid].sort());
    await sent(w.home, w.org);
    const before = await kept(w.home);
    // It is read again at the next turn, in the same start.
    bookmark.readable = true;
    await w.leave(w.cid);
    const after = await until(() => kept(w.home), (k) => k.generation !== before.generation && k.resync > before.resync, 15_000);
    expect([after.generation !== before.generation, after.resync > before.resync]).toEqual([true, true]);
    expect(await until(() => members(w.org), (m) => !m.includes(w.cid), 15_000)).toEqual([w.owner]);
  }, 60_000);

  it("that cannot be read, and other organizations' changes take the numbers past the shard's mark: the removal is not lost", async () => {
    const w = await restored(false);
    // In one burst: a member of this organization leaves, and another organization's rows change 40 times.
    await runInDurableObject(w.home, async (_i, s) => {
      const { sql } = s.storage;
      s.storage.transactionSync(() => {
        sql.exec(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, w.bea, w.org);
        for (let i = 0; i < 40; i++) sql.exec(`UPDATE "organization" SET "name" = ? WHERE "id" = ?`, `n${i}`, w.other);
      });
      await s.storage.setAlarm(Date.now());
    });
    expect(await until(() => members(w.org), (m) => !m.includes(w.bea) && !m.includes(w.dan), 15_000)).toEqual([w.owner, w.cid].sort());
  }, 60_000);

  /** `ember restore` of the organization's shard: its copies as they were at `at`, between the real prepare and finish (no PITR here). */
  const COPIES = ["auth:member", "auth:user", "_ember_replicas"];
  type ShardRpc = DurableObjectStub & Pick<EmberShard, "restorePrepare" | "restoreFinish" | "restoreCopies">;
  const orgShard = (org: string) => env.SHARD.get(env.SHARD.idFromName(`org:${org}`)) as unknown as ShardRpc;
  const copiesNow = (org: string) => runInDurableObject(orgShard(org), (_i, s) => COPIES.map((t) => s.storage.sql.exec(`SELECT * FROM "${t}"`).toArray() as Row[]));
  async function restoreShard(org: string, at: Row[][]) {
    const [name, bookmark, undo] = [`org:${org}`, "00000001-00000001-00005119-0123456789abcdef0123456789abcdef", "00000001-ffffffff-00005119-0123456789abcdef0123456789abcdef"];
    await runInDurableObject(orgShard(org), (_i, s) => void ((s.storage as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => undo));
    const p = await orgShard(org).restorePrepare(name, bookmark, "copies");
    await runInDurableObject(orgShard(org), (_i, s) =>
      s.storage.transactionSync(() => {
        const { sql } = s.storage;
        sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'");
        COPIES.forEach((t, i) => {
          sql.exec(`DELETE FROM "${t}"`);
          for (const r of at[i]!) sql.exec(`INSERT INTO "${t}" (${Object.keys(r).map((c) => `"${c}"`).join()}) VALUES (${Object.keys(r).map(() => "?").join()})`, ...(Object.values(r) as SqlStorageValue[]));
        });
      }),
    );
    copiesFrom.set(env.SHARD.idFromName(name).toString(), N === 1 ? { one: () => authAt(0) } : { family: subsFour.appSync!.replicas, one: () => { throw new Error("not this one"); } });
    await evictDurableObject(orgShard(org));
    return () => orgShard(org).restoreFinish(name, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark, label: "copies" });
  }
  const roles = async (org: string) => (await runInDurableObject(orgShard(org), (_i, s) => s.storage.sql.exec(`SELECT "userId", "role" FROM "auth:member"`).toArray())).map((r) => `${r.userId}:${r.role}`).sort();

  it("an organization's shard that is restored has the Auth object's rows again, though nobody changes them", async () => {
    const w = await world();
    const [gone, demoted] = [await w.join(), await w.join()];
    const role = async (userId: string, to: string) => {
      const memberId = await runInDurableObject(w.home, (_i, s) => String(s.storage.sql.exec(`SELECT "id" FROM "member" WHERE "userId" = ?`, userId).one().id));
      await call("/organization/update-member-role", w.token, { memberId, role: to, organizationId: w.org });
    };
    await role(demoted, "admin");
    await until(() => roles(w.org), (m) => m.length === 3 && m.includes(`${demoted}:admin`), 15_000);
    await sent(w.home, w.org);
    const at = await copiesNow(w.org);
    await w.leave(gone);
    await role(demoted, "member");
    const right = [`${w.owner}:owner`, `${demoted}:member`].sort();
    expect(await until(() => roles(w.org), (m) => m.length === 2 && m.includes(`${demoted}:member`), 15_000)).toEqual(right);
    await sent(w.home, w.org);

    const finish = await restoreShard(w.org, at);
    expect(await roles(w.org)).toHaveLength(3);
    await finish();
    expect(await orgShard(w.org).restoreCopies(`org:${w.org}`)).toBe("fresh");
    expect(await roles(w.org)).toEqual(right);
    // And the changes after it come as before.
    await sent(w.home, w.org);
    await w.leave(demoted);
    expect(await until(() => roles(w.org), (m) => m.length === 1, 15_000)).toEqual([`${w.owner}:owner`]);
  }, 60_000);

  it("a bookmark that never comes does not hold the object's start", async () => {
    const w = await restored();
    // (The restore has stopped it: the next call starts it.)
    bookmark.silent = true;
    const at = Date.now();
    await w.home.replicaStatus();
    expect(Date.now() - at).toBeLessThan(15_000);
    // The generation it keeps is still the old one, so the move is seen once the bookmark comes.
    const before = (await kept(w.home)).generation;
    await w.leave(w.bea);
    expect(await until(() => members(w.org), (m) => !m.includes(w.bea), 30_000)).toEqual([w.owner, w.cid].sort());
    expect((await kept(w.home)).generation).toBe(before);
    bookmark.silent = false;
    await w.leave(w.cid);
    expect((await until(() => kept(w.home), (k) => k.generation !== before, 15_000)).generation).not.toBe(before);
  }, 60_000);

  /** #1011: the alarm of an object in use (`stay-awake.ts` of the runtime). */
  const alarmIn = async (home: Home) => {
    const at = await runInDurableObject(home, (_i, s) => s.storage.getAlarm());
    return at === null ? null : at - Date.now();
  };
  const awake = (home: Home, ms?: number) =>
    runInDurableObject(home, (_i, s) => {
      if (ms !== undefined) s.storage.sql.exec("UPDATE _ember_replication_meta SET value = ? WHERE key = 'awake_until'", String(Date.now() + ms));
      return Number(s.storage.sql.exec("SELECT value FROM _ember_replication_meta WHERE key = 'awake_until'").toArray()[0]?.value ?? 0);
    });
  /** A call that changes nothing. */
  const use = (w: { home: Home; token: string }) => w.home.lookupSession({ token: w.token });
  /** An object in use whose generation moved before, with nothing left to send: its next alarm is the one that keeps it awake. */
  async function inUse() {
    const w = await world();
    const bea = await w.join();
    await until(() => members(w.org), (m) => m.includes(bea), 15_000);
    bookmark.by++;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await evictDurableObject(w.home);
    await use(w);
    await sent(w.home, w.org);
    await until(() => kept(w.home), (k) => parseInt(k.generation!, 16) > 0, 15_000);
    await evictDurableObject(w.home);
    await use(w);
    const alarm = await until(() => alarmIn(w.home), (a) => a !== null && a > 5_000, 15_000);
    expect(alarm).toBeLessThanOrEqual(30_000);
    return { ...w, bea };
  }

  it("in use, it has an alarm in 30 s that writes nothing but the next one and calls nobody, until some minutes after the last call", async () => {
    const w = await inUse();
    const before = await kept(w.home);
    const idle = () => runInDurableObject(w.home, async (i, s) => {
      const seen = { rows: 0, read: 0, alarms: 0 };
      const { sql } = s.storage;
      const [exec, setAlarm] = [sql.exec.bind(sql), s.storage.setAlarm.bind(s.storage)];
      const cursors: Array<SqlStorageCursor<Record<string, SqlStorageValue>>> = [];
      const spies = [
        vi.spyOn(sql, "exec").mockImplementation(((q: string, ...p: SqlStorageValue[]) => { const c = exec(q, ...p); cursors.push(c); return c; }) as never),
        vi.spyOn(s.storage, "setAlarm").mockImplementation((at, o) => (seen.alarms++, setAlarm(at, o))),
      ];
      const shard = vi.spyOn((i as unknown as { env: typeof env }).env.SHARD, "get");
      await s.storage.deleteAlarm();
      // A new instance, as most of these alarms start one in production. (The class without this file's bookmark, which is on the storage already.)
      const x = new (Object.getPrototypeOf(i.constructor) as new (...a: unknown[]) => { alarm(): Promise<void> })(s, env);
      await s.blockConcurrencyWhile(async () => {});
      await x.alarm();
      const calls = shard.mock.calls.length;
      for (const x of [...spies, shard]) x.mockRestore();
      for (const c of cursors) ((seen.rows += c.rowsWritten), (seen.read += c.rowsRead));
      return { ...seen, calls };
    });
    const turn = await idle();
    // (`setAlarm` is one row. An Auth shard sets two more: as it starts, and for the directory's daily audit.)
    expect(turn).toMatchObject({ rows: 0, alarms: N === 1 ? 1 : 3, calls: 0 });
    expect(turn.read).toBeLessThan(5_000);
    // The one that its start set is replaced: no second turn follows.
    expect(await alarmIn(w.home)).toBeGreaterThan(5_000);
    // It reads as much with 2,000 organizations that were ever sent something.
    const extra = (q: string) => runInDurableObject(w.home, (_i, s) => void s.storage.sql.exec(q));
    await extra("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO _ember_replication_targets (target, last_seq, next_at) SELECT 'org:extra-' || i, 1, 1 FROM n");
    try {
      const many = await idle();
      expect(many).toMatchObject({ rows: 0, calls: 0 });
      expect(many.read - turn.read).toBeLessThan(50);
    } finally {
      await extra("DELETE FROM _ember_replication_targets WHERE target LIKE 'org:extra-%'");
    }
    // It stops, and the next call begins again.
    await awake(w.home, -1);
    await evictDurableObject(w.home);
    await runInDurableObject(w.home, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    await runDurableObjectAlarm(w.home);
    const left = await alarmIn(w.home);
    if (N === 1) expect(left).toBeNull();
    else expect(left === null || left > 30_000).toBe(true);
    expect(await kept(w.home)).toEqual(before);
    await use(w);
    expect(await alarmIn(w.home)).toBeLessThanOrEqual(30_000);
    expect(await awake(w.home)).toBeGreaterThan(Date.now() + 14 * 60_000);
  }, 60_000);

  it("a restore while that alarm is active, and one just after it stopped, are noticed as before", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const stopped of [false, true]) {
      const w = await inUse();
      // The object that comes back had stopped too, by what it holds.
      if (stopped) await awake(w.home, -1);
      const p = await point(w.home);
      const dan = await w.join();
      await until(() => members(w.org), (m) => m.includes(dan), 15_000);
      await sent(w.home, w.org);
      if (stopped) {
        await awake(w.home, -1);
        await runInDurableObject(w.home, (_i, s) => s.storage.deleteAlarm());
      } else expect(await awake(w.home)).toBeGreaterThan(Date.now());
      await restore(w.home, p, true);
      // Nobody calls the wrap's own methods for it: the call of a person is the start.
      await use(w);
      expect(await until(() => members(w.org), (m) => !m.includes(dan), 15_000), `stopped: ${stopped}`).toEqual([w.owner, w.bea].sort());
      expect(await inAuth(w.home, w.org)).toEqual([w.owner, w.bea].sort());
    }
  }, 60_000);

  it("another part of the alarm that fails is the platform's to try again: this one sets nothing over it, and its own failure stops no part", async () => {
    const w = await inUse();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turn = (fail: string, call = false) =>
      runInDurableObject(w.home, async (i, s) => {
        const { sql } = s.storage;
        const exec = sql.exec.bind(sql);
        await s.storage.deleteAlarm();
        const spy = vi.spyOn(sql, "exec").mockImplementation(((q: string, ...p: SqlStorageValue[]) => {
          if (q.includes(fail) || p.includes(fail)) throw new Error("injected");
          return exec(q, ...p);
        }) as never);
        const [failed] = await Promise.all([(i as unknown as { alarm(): Promise<void> }).alarm().then(() => false, () => true), call && (i as unknown as AuthRpc).lookupSession({ token: w.token })]);
        spy.mockRestore();
        return { failed, alarm: await s.storage.getAlarm() };
      });
    expect(await turn("FROM _ember_replication ")).toEqual({ failed: true, alarm: null });
    // Nor does a call that comes meanwhile, on an instance that has not looked yet.
    await evictDurableObject(w.home);
    expect(await turn("FROM _ember_replication ", true)).toEqual({ failed: true, alarm: null });
    const own = await turn("awake_until");
    expect(own.failed).toBe(false);
    expect(own.alarm === null || own.alarm > Date.now() + 30_000).toBe(true);
  }, 60_000);

  it("the check of another Auth shard's daily audit is no use of the object", async () => {
    const w = await inUse();
    const asked = async (call: (a: AuthRpc) => Promise<unknown>) => {
      await runInDurableObject(w.home, (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_replication_meta WHERE key = 'awake_until'"));
      await evictDurableObject(w.home);
      await call(w.home).catch(() => undefined);
      return (await awake(w.home)) > 0;
    };
    expect(await asked((a) => a.queryKey({ kind: "email", key: "nobody@example.test", r: "r" }))).toBe(false);
    expect(await asked((a) => a.lookupSession({ token: w.token }))).toBe(true);
  }, 60_000);

  it("no such alarm where nothing may be sent, where the generation never moved, or where no organization is", async () => {
    const w = await inUse();
    const armed = (change: (i: Record<symbol, unknown>, sql: SqlStorage) => void) =>
      evictDurableObject(w.home).then(() =>
        runInDurableObject(w.home, async (i, s) => {
          await s.blockConcurrencyWhile(async () => {});
          s.storage.sql.exec("DELETE FROM _ember_replication_meta WHERE key = 'awake_until'");
          change(i as never, s.storage.sql);
          await (i as unknown as AuthRpc).lookupSession({ token: w.token }).catch(() => undefined);
          return s.storage.sql.exec("SELECT 1 FROM _ember_replication_meta WHERE key = 'awake_until'").toArray().length > 0;
        }),
      );
    expect(await armed(() => {})).toBe(true);
    expect(await armed((i) => void (i[Symbol.for("ember.auth.fields")] = () => new Promise(() => {})))).toBe(false);
    expect(await armed((i) => void (i[Symbol.for("ember.auth.stopped")] = () => "stopped"))).toBe(false);
    const was = await kept(w.home);
    expect(await armed((_i, sql) => void sql.exec("UPDATE _ember_replication_meta SET value = '00000000' WHERE key = 'replica_generation'"))).toBe(false);
    await runInDurableObject(w.home, (_i, s) => void s.storage.sql.exec("UPDATE _ember_replication_meta SET value = ? WHERE key = 'replica_generation'", was.generation!));
    // Each Auth object by itself: without an organization's shard to tell, one that is in use too has none.
    const targets = await runInDurableObject(w.home, (_i, s) => s.storage.sql.exec("SELECT * FROM _ember_replication_targets").toArray());
    expect(await armed((_i, sql) => void sql.exec("DELETE FROM _ember_replication_targets"))).toBe(false);
    await runInDurableObject(w.home, (_i, s) => {
      for (const r of targets) s.storage.sql.exec(`INSERT INTO _ember_replication_targets (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(() => "?").join()})`, ...(Object.values(r) as SqlStorageValue[]));
    });
  }, 60_000);

  it("with no restore, no start asks for a resync", async () => {
    const w = await world();
    const bea = await w.join();
    await until(() => members(w.org), (m) => m.includes(bea), 15_000);
    await sent(w.home, w.org);
    const before = await kept(w.home);
    expect(before.generation).toMatch(/^[0-9a-f]+$/);
    await evictDurableObject(w.home);
    await w.leave(bea);
    expect(await until(() => members(w.org), (m) => !m.includes(bea), 15_000)).toEqual([w.owner]);
    expect(await kept(w.home)).toEqual(before);
  }, 60_000);
});

it("integer ids: a bookmark that never comes does not hold the start, and the ids go up as after a restore", async () => {
  const home = env.AUTH_SUBS_SERIAL.get(env.AUTH_SUBS_SERIAL.idFromName("auth"));
  const signUp = async () => {
    const res = (await subsSerial.fetch(new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ email: `rest-${rnd()}@example.test`, password, name: "Synthetic" }) }), env as never))!;
    return Number(((await res.json()) as { user: { id: string } }).user.id);
  };
  const first = await signUp();
  expect((await signUp()) - first).toBe(1);
  bookmark.silent = true;
  await evictDurableObject(home);
  const at = Date.now();
  expect((await signUp()) - first).toBeGreaterThan(2 ** 24);
  expect(Date.now() - at).toBeLessThan(15_000);
}, 60_000);
