// #217 c5c (docs/design/auth-sharding.md §5.2, §10.1, D-90): profile sync at N = 2 Auth shards, end to end in workerd.
// Two `SyncAuthBox` DOs (test/worker.ts: the real outbox wrap over a `user` table whose triggers bump `uver`, and the
// consistent read behind `APP_SYNC`) deliver into real `Shard`s' inboxes, which apply `users:sync` from their own
// alarm; nothing here reads alarm state (#372): every wait is on an outcome (the app's rows, the status), polled with a
// deadline. The app config gains `auth.appSync` for this file only (the shards are new, so they are built with it).
// Also here: the restore audit's profile half (§18's workerd restore test), the stuck report and its skip, the admin
// endpoint, and N = 1 (no `appSync`): no inbox, no status field, the RPC refused.
import { evictDurableObject, env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_FEATURES, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { Shard } from "../src/shard.ts";
import { probes as appProbes } from "./app.ts";
import { api, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const auth = (k: number) => env.SYNC_AUTH.get(env.SYNC_AUTH.idFromName(`sync-auth:${k}`));
/** The test's homing: a user id `k<k>-…` lives on Auth shard k. */
const homeOf = (id: string) => Number(/^k(\d)-/.exec(id)?.[1] ?? 0);
const audits: Array<{ k: number; target: string; mark: number }> = [];
const fail = { audit: new Set<number>() };
const appSync: NonNullable<NonNullable<EmberConfig["auth"]>["appSync"]> = {
  shards: 2,
  row: async (_env, id) => (await auth(homeOf(id)).appSyncRow(id)) as never,
  targets: (_env, id) => auth(homeOf(id)).appSyncTargets(id),
  audit: async (_env, k, target, mark) => {
    audits.push({ k, target, mark });
    if (fail.audit.has(k)) throw new Error(`Auth shard ${k} unreachable`);
    return auth(k).appSyncAudit(target, mark);
  },
};

const runs = async (shard: string) => ((await api("query", { fn: "runs:list", args: {}, shard })).body.value as Array<{ label: string }>).map((r) => r.label);
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`until: no outcome within ${ms} ms (last ${JSON.stringify(v)})`);
    await sleep(25);
  }
}
const UNDO = "00000001-ffffffff-00005119-0123456789abcdef0123456789abcdef";
const inDO = runInDurableObject as unknown as <R>(stub: unknown, f: (instance: Shard, state: DurableObjectState) => R | Promise<R>) => Promise<R>;
const sql = (shard: string, q: string, ...p: unknown[]) => inDO(shardStub(shard), (_i, s) => s.storage.sql.exec(q, ...p).toArray());
const synced = async (shard: string, user: string) => (await sql(shard, `SELECT "uver", "deleted" FROM "_ember_auth_sync" WHERE "userId" = ?`, user))[0] ?? null;

describe("profile sync at N = 2 Auth shards (auth.appSync)", () => {
  beforeAll(() => setEmberConfig({ ...config, auth: { ...config.auth!, appSync } }));
  afterAll(() => setEmberConfig(config));

  it("rows from both Auth shards reach the app shard's inbox and apply there by its own alarm; status() lists no stuck user", async () => {
    const shard = "org:inbox-e2e";
    await auth(1).writeUser("create", { id: "k1-ana", email: "a@x.test", org: "inbox-e2e" });
    await auth(0).writeUser("create", { id: "k0-bob", email: "b@x.test", org: "inbox-e2e" });
    expect((await until(() => runs(shard), (l) => l.length === 2)).sort()).toEqual(["create:k0-bob", "create:k1-ana"]);
    await auth(1).writeUser("update", { id: "k1-ana", email: "a2@x.test" });
    expect(await until(() => runs(shard), (l) => l.length === 3)).toContain("update:k1-ana");
    expect(await synced(shard, "k1-ana")).toEqual({ uver: 2, deleted: 0 });
    await auth(1).writeUser("delete", { id: "k1-ana" });
    expect(await until(() => runs(shard), (l) => l.length === 4)).toContain("delete:k1-ana");
    expect(await synced(shard, "k1-ana")).toEqual({ uver: 3, deleted: 1 });
    // Each Auth shard's outbox is empty once acknowledged; the inbox applied everything; the marks moved with the rows.
    expect(await until(() => auth(1).outbox(), (r) => r.length === 0)).toEqual([]);
    expect(await sql(shard, `SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
    expect((await sql(shard, `SELECT "source" FROM "_ember_auth_inbox_hw" ORDER BY "source"`)).map((r) => r.source)).toEqual([0, 1]);
    expect(await shardStub(shard).status(shard)).toMatchObject({ authInbox: { stuckProfileSync: [] } });
    // The home's targets for the skip: the app shards it sent the user's rows to.
    expect(await auth(0).appSyncTargets("k0-bob")).toEqual([shard]);
  });

  it("a subscriber that keeps throwing: reported after 10 failures with one warning, never parked; skipped once reported, the next row applies", async () => {
    const shard = "org:inbox-stuck";
    const warn = vi.spyOn(console, "warn");
    appProbes.syncFailures = 1_000;
    try {
      await auth(1).writeUser("create", { id: "k1-stu", org: "inbox-stuck" });
      const status = await until(
        () => shardStub(shard).status(shard),
        (s) => (s.authInbox?.stuckProfileSync.length ?? 0) > 0,
      );
      expect(status.authInbox!.stuckProfileSync).toMatchObject([{ userId: "k1-stu", uver: 1, attempts: 10, error: expect.stringContaining("sync down") }]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("stuckProfileSync")).length).toBe(1);
      // Never parked: it keeps being retried while reported.
      const tried = appProbes.syncCalls;
      await until(async () => appProbes.syncCalls, (n) => n > tried + 1);
      expect(await shardStub(shard).authInboxSkip(shard, "k1-stu")).toEqual({ skipped: 1 });
      expect(await sql(shard, `SELECT "userId", "kind", "uver" FROM "_ember_auth_skips"`)).toEqual([{ userId: "k1-stu", kind: "profile", uver: 1 }]);
      expect((await shardStub(shard).status(shard)).authInbox!.stuckProfileSync).toEqual([]);
      // A user not stuck is not skipped.
      expect(await shardStub(shard).authInboxSkip(shard, "k1-stu")).toEqual({ notStuck: true });
    } finally {
      appProbes.syncFailures = 0;
      warn.mockRestore();
    }
    await auth(1).writeUser("update", { id: "k1-stu", email: "s2@x.test" });
    expect(await until(() => runs(shard), (l) => l.includes("update:k1-stu"))).toContain("update:k1-stu");
    expect(await synced(shard, "k1-stu")).toEqual({ uver: 2, deleted: 0 });
  });

  it("after a restore the app shard asks every Auth shard for its rows above the restored marks (D-90): a user first seen after the restore point included, a delivery before the audit not raising the marks", async () => {
    const shard = "org:inbox-restore";
    await auth(1).writeUser("create", { id: "k1-old", org: "inbox-restore" });
    await until(() => runs(shard), (l) => l.length === 1);
    // The bookmark: the database as it is now (only Auth shard 1 ever delivered here).
    const marked = await sql(shard, `SELECT "source", "pseq" FROM "_ember_auth_inbox_hw"`);
    expect(marked.map((r) => r.source)).toEqual([1]);
    // After it: k1-old updated, k0-new first seen (Auth shard 0's first row here), both applied.
    await auth(1).writeUser("update", { id: "k1-old", email: "o2@x.test" });
    await auth(0).writeUser("create", { id: "k0-new", org: "inbox-restore" });
    await until(() => runs(shard), (l) => l.length === 3);
    const before = (await runs(shard)).length;
    // The restore (simulated as restore.test.ts does: local workerd has no PITR): the inbox's marks and the sync rows go
    // back to the bookmark's state; then the shard finishes the restore, which owes the audit in its applied transaction.
    await inDO(shardStub(shard), (_i, s) => {
      const q = s.storage.sql;
      q.exec(`DELETE FROM "_ember_auth_inbox_hw"`);
      for (const r of marked) q.exec(`INSERT INTO "_ember_auth_inbox_hw" ("source", "pseq") VALUES (?, ?)`, r.source, r.pseq);
      q.exec(`DELETE FROM "_ember_auth_sync" WHERE "userId" = 'k0-new'`);
      q.exec(`UPDATE "_ember_auth_sync" SET "uver" = 1 WHERE "userId" = 'k1-old'`);
      (s.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => UNDO;
    });
    audits.length = 0;
    // Auth shard 0 does not answer the audit for now: it stays owed, retried with backoff; shard 1 is cleared.
    fail.audit.add(0);
    const bookmark = (await shardStub(shard).bookmarks(shard))[0]!.bookmark;
    const prepared = await shardStub(shard).restorePrepare(shard, bookmark, "inbox");
    await inDO(shardStub(shard), (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
    await evictDurableObject(shardStub(shard));
    await shardStub(shard).restoreFinish(shard, { nonce: prepared.nonce, instance: prepared.instance, rows: prepared.rows, undo: prepared.undo, bookmark, label: "inbox" });
    // Shard 1's re-sent row applies: k1-old's update (as an update: the shard's state is whatever it was).
    expect((await until(() => runs(shard), (l) => l.length === before + 1)).slice(before)).toEqual(["update:k1-old"]);
    expect(await synced(shard, "k1-old")).toEqual({ uver: 2, deleted: 0 });
    // A delivery from Auth shard 0 while its audit is owed raises its mark, not the audit's: k0-new would be lost if
    // the retry asked from the live mark.
    await until(async () => audits.filter((a) => a.k === 0).length, (n) => n >= 2);
    await auth(0).writeUser("create", { id: "k0-late", org: "inbox-restore" });
    await until(() => runs(shard), (l) => l.includes("create:k0-late"));
    expect(Number((await sql(shard, `SELECT "pseq" FROM "_ember_auth_inbox_hw" WHERE "source" = 0`))[0]?.pseq)).toBeGreaterThan(0);
    fail.audit.delete(0);
    // The audit re-sends k0-new as an `update`; the restored shard does not hold it, so the app sees a `create`.
    expect((await until(() => runs(shard), (l) => l.length === before + 3)).slice(before).sort()).toEqual(["create:k0-late", "create:k0-new", "update:k1-old"]);
    expect(await synced(shard, "k0-new")).toEqual({ uver: 1, deleted: 0 });
    await until(async () => (await sql(shard, `SELECT 1 FROM _ember_rt_meta WHERE k = 'auth_audit'`)).length, (n) => n === 0);
    // Every Auth shard was asked (#386 A-M2: shard 0 too, though the restored marks never named it), each from the mark
    // the restore left (0 for shard 0, every retry included); shard 1 once; then the audit is no longer owed. k0-late's
    // row re-sent by the audit is not applied twice (its uver is the copy's).
    const m1 = Number(marked[0]!.pseq);
    expect(audits.filter((a) => a.k === 1)).toEqual([{ k: 1, target: shard, mark: m1 }]);
    expect(new Set(audits.filter((a) => a.k === 0).map((a) => `${a.target}@${a.mark}`))).toEqual(new Set([`${shard}@0`]));
    expect(await sql(shard, `SELECT 1 FROM _ember_rt_meta WHERE k = 'auth_audit'`)).toEqual([]);
    expect((await runs(shard)).filter((l) => l.endsWith(":k0-late"))).toEqual(["create:k0-late"]);
  });
});

describe("POST /api/_ember/auth/events/skip (level 35, `auth/events/skip`)", () => {
  async function post(body: unknown, o: { noSync?: true; targets?: () => Promise<string[]>; skip?: (s: string, u: string) => Promise<unknown> } = {}) {
    const seen: string[] = [];
    const deps = {
      config: { ...config, auth: { verify: () => null, ...(o.noSync ? {} : { appSync: { shards: 2, targets: o.targets ?? (async () => ["org:a", "org:b"]) } }) } },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
      validShard: (s: string) => /^[a-z]+:\S+$/.test(s),
      stub: () => ({
        authInboxSkip: async (shard: string, u: string) => {
          seen.push(shard);
          return o.skip ? o.skip(shard, u) : shard === "org:a" ? { skipped: 4 } : { notStuck: true };
        },
      }),
    } as unknown as AdminDeps;
    const url = new URL("http://ember/api/_ember/auth/events/skip");
    const res = (await handleAdminApi(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, deps))!;
    return { status: res.status, body: (await res.json()) as Record<string, any>, seen };
  }

  it("is advertised; skips on every app shard the user's home sent its rows to, each answering for itself", async () => {
    expect(ADMIN_FEATURES).toContain("auth/events/skip");
    expect(await post({ userId: "u1", kind: "profile" })).toEqual({ status: 200, body: { ok: true, value: { userId: "u1", kind: "profile", shards: [{ shard: "org:a", skipped: 4 }, { shard: "org:b", notStuck: true }] } }, seen: ["org:a", "org:b"] });
    expect((await post({ userId: "u1", kind: "profile", appShard: "org:b" })).seen).toEqual(["org:b"]);
    const down = await post({ userId: "u1", kind: "profile" }, { skip: async (s) => (s === "org:b" ? Promise.reject(new Error("down")) : { skipped: 1 }) });
    expect(down.body.value.shards).toEqual([{ shard: "org:a", skipped: 1 }, { shard: "org:b", error: "down" }]);
  });

  it("refuses session events (#235), a bad body or shard, N = 1, and reports an unreachable home", async () => {
    expect((await post({ userId: "u1", kind: "session" })).body.error.code).toBe("bad_kind");
    expect((await post({ kind: "profile" })).body.error.code).toBe("bad_request");
    expect((await post({ userId: "u1", kind: "profile", appShard: "nope" })).body.error.code).toBe("bad_shard");
    expect(await post({ userId: "u1", kind: "profile" }, { noSync: true })).toMatchObject({ status: 404, body: { error: { code: "no_app_sync" } } });
    expect(await post({ userId: "u1", kind: "profile" }, { targets: () => Promise.reject(new Error("H down")) })).toMatchObject({ status: 502, body: { error: { code: "unreachable" } } });
  });
});

describe("N = 1 (no auth.appSync): nothing of the inbox exists", () => {
  it("the RPC is refused, no inbox table is created, status() has no authInbox, the outbox path is today's", async () => {
    const shard = "org:inbox-n1";
    await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard });
    const refused = await shardStub(shard).authInbox(shard, 0, []).then(() => "resolved", (e: Error) => String(e?.message ?? e));
    expect(refused).toMatch(/no Auth shards/);
    expect(await sql(shard, `SELECT name FROM sqlite_master WHERE name IN ('_ember_auth_inbox', '_ember_auth_inbox_hw', '_ember_auth_sync', '_ember_auth_skips')`)).toEqual([]);
    expect(await shardStub(shard).authInboxSkip(shard, "u")).toEqual({ notStuck: true });
    expect("authInbox" in (await shardStub(shard).status(shard))).toBe(false);
  });
});
