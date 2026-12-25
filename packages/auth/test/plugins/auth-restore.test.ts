/**
 * #602: an Auth object that is back at an earlier point (Cloudflare's point-in-time restore), and the organization shards that
 * hold what it sent before. On the real Auth and Shard objects, at one Auth object and at four.
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importPlaceKey, shardOf } from "../../src/routing.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { SUBS_PLACE_KEY, SUBS_SHARDS, subsFour, subsOne, subsSerial } from "./subscriptions-world.ts";

type Row = Record<string, unknown>;
/** What `getCurrentBookmark` says of every object: so many generations on (never back: the tests share the Auth objects), and whether it can be read. */
const bookmark = { by: 0, readable: true, silent: false };
let patched = false;
async function patchBookmarks(any: DurableObjectStub) {
  if (patched) return;
  await runInDurableObject(any, (_i, s) => {
    const proto = Object.getPrototypeOf(s.storage) as { getCurrentBookmark(): Promise<string> };
    const real = proto.getCurrentBookmark;
    proto.getCurrentBookmark = async function (this: unknown) {
      if (bookmark.silent) return new Promise(() => {});
      if (!bookmark.readable) throw new Error("injected: no bookmark");
      const { by } = bookmark;
      return (await real.call(this)).replace(/^[0-9a-f]+/i, (g) => (parseInt(g, 16) + by).toString(16).padStart(g.length, "0"));
    };
    patched = true;
  });
}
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
    await patchBookmarks(home);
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
  await patchBookmarks(home);
  bookmark.silent = true;
  await evictDurableObject(home);
  const at = Date.now();
  expect((await signUp()) - first).toBeGreaterThan(2 ** 24);
  expect(Date.now() - at).toBeLessThan(15_000);
}, 60_000);
