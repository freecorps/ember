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
import { api, shardStub, sleep, refuseUnless } from "./helpers.ts";
import { config, probes, syncOutbox, type N1LeftoverBoxInstance } from "./worker.ts";

const auth = (k: number) => env.SYNC_AUTH.get(env.SYNC_AUTH.idFromName(`sync-auth:${k}`));
/** The test's homing: a user id `k<k>-…` lives on Auth shard k. */
const homeOf = (id: string) => Number(/^k(\d)-/.exec(id)?.[1] ?? 0);
const audits: Array<{ k: number; target: string; mark: number; after?: number }> = [];
/** Auth shards whose audit calls fail; `pages`: how many calls with a cursor (a page after the first) fail once each. */
const fail = { audit: new Set<number>(), pages: 0 };
/**
 * Review B M-B: run once inside Auth shard 0's audit call for `target`, before it answers, so the shard's alarm turn
 * awaits that call while `run` goes on (in the shard's own context: no timer, no promise resolved across contexts).
 */
const hold: { target: string; run: (() => Promise<void>) | null } = { target: "", run: null };
const appSync: NonNullable<NonNullable<EmberConfig["auth"]>["appSync"]> = {
  shards: 2,
  row: async (_env, id) => (await auth(homeOf(id)).appSyncRow(id)) as never,
  targets: (_env, id) => auth(homeOf(id)).appSyncTargets(id),
  audit: async (_env, k, target, mark, cursor) => {
    audits.push({ k, target, mark, ...(cursor ? { after: cursor.after } : {}) });
    if (k === 0 && target === hold.target && hold.run) {
      const run = hold.run;
      hold.run = null;
      await run();
    }
    if (fail.audit.has(k)) throw new Error(`Auth shard ${k} unreachable`);
    if (cursor && fail.pages > 0) {
      fail.pages--;
      throw new Error(`Auth shard ${k}'s page after ${cursor.after} lost`);
    }
    return auth(k).appSyncAudit(target, mark, cursor);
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

/**
 * A restore of `shard` to `point` (a bookmark row it recorded), simulated as restore.test.ts does (local workerd has no
 * PITR): `rewind` puts the inbox's marks and sync rows back to the bookmark's state; the shard restarts; `window` runs
 * before `restoreFinish` (a delivery between the restart and the finish, B2); the finish owes the audit.
 */
async function restoreTo(shard: string, point: { bookmark: string }, rewind: (q: SqlStorage) => void, window?: () => Promise<void>) {
  await inDO(shardStub(shard), (_i, s) => {
    rewind(s.storage.sql);
    (s.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => UNDO;
  });
  const prepared = await shardStub(shard).restorePrepare(shard, point.bookmark, "inbox");
  await inDO(shardStub(shard), (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
  await evictDurableObject(shardStub(shard));
  if (window) await window();
  await shardStub(shard).restoreFinish(shard, { nonce: prepared.nonce, instance: prepared.instance, rows: prepared.rows, undo: prepared.undo, bookmark: point.bookmark, label: "inbox" });
}
const hw = (shard: string) => sql(shard, `SELECT "source", "pseq" FROM "_ember_auth_inbox_hw" ORDER BY "source"`);
const rewindHw = (q: SqlStorage, marks: Record<string, unknown>[]) => {
  q.exec(`DELETE FROM "_ember_auth_inbox_hw"`);
  for (const r of marks) q.exec(`INSERT INTO "_ember_auth_inbox_hw" ("source", "pseq") VALUES (?, ?)`, r.source, r.pseq);
};
const auditDone = (shard: string) => until(async () => (await sql(shard, `SELECT 1 FROM _ember_rt_meta WHERE k = 'auth_audit'`)).length, (n) => n === 0);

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

  it("an Auth shard's status names profile sync's lines (#217 c6a, §9): rows waiting to leave, and its app shards, the first 100", async () => {
    // A fresh Auth shard whose rows are written here, not sent (no alarm): the status reads what the test wrote.
    expect(await auth(8).authStatus()).toEqual({ grantKey: "absent", wrappedUnder: null, shard: 8, syncOutboxDepth: 0, syncTargets: { shards: [], truncated: false } });
    await inDO(auth(8), (_i, st) => {
      const q = st.storage.sql;
      for (const [u, t] of [["u1", "org:y"], ["u2", "org:x"], ["u3", "org:y"]]) q.exec(`INSERT INTO "_ember_auth_user_sev" ("userId", "target", "kind", "sev", "source", "pseq") VALUES (?, ?, 'profile', NULL, 8, 1)`, u, t);
      // Waiting rows count; a parked one (an N = 1 leftover) does not.
      for (const dead of [0, 0, 1]) q.exec(`INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, dead, created_at) VALUES (?, 'users:sync', 'org:x', 'update', '{}', ?, ?, 0)`, crypto.randomUUID(), 2 ** 50, dead);
    });
    expect(await auth(8).authStatus()).toEqual({ grantKey: "absent", wrappedUnder: null, shard: 8, syncOutboxDepth: 2, syncTargets: { shards: ["org:x", "org:y"], truncated: false } });
    // Past 100 app shards: the first 100 (by name), and `truncated`.
    await inDO(auth(9), (_i, st) => {
      for (let i = 0; i < 101; i++) st.storage.sql.exec(`INSERT INTO "_ember_auth_user_sev" ("userId", "target", "kind", "sev", "source", "pseq") VALUES (?, ?, 'profile', NULL, 9, ?)`, `u${i}`, `org:t${String(i).padStart(3, "0")}`, i + 1);
    });
    expect((await auth(9).authStatus()).syncTargets).toEqual({ shards: Array.from({ length: 100 }, (_, i) => `org:t${String(i).padStart(3, "0")}`), truncated: true });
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
      expect(status.authInbox!.stuckProfileSync).toMatchObject([{ userId: "k1-stu", uver: 1, error: expect.stringContaining("sync down") }]);
      // (It goes on being retried, so the status that a slow machine reads may have more; the warning says when it was reported.)
      expect(status.authInbox!.stuckProfileSync[0]!.attempts).toBeGreaterThanOrEqual(10);
      expect(status.authInbox!.stuck).toBe(1);
      expect(warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("stuckProfileSync"))).toEqual([expect.stringContaining("user k1-stu's profile row failed 10 times")]);
      // Never parked: it keeps being retried while reported.
      const tried = appProbes.syncCalls;
      await until(async () => appProbes.syncCalls, (n) => n > tried + 1);
      expect(await shardStub(shard).authInboxSkip(shard, "k1-stu")).toEqual({ skipped: 1, event: "create" });
      expect(await sql(shard, `SELECT "userId", "kind", "event", "uver" FROM "_ember_auth_skips"`)).toEqual([{ userId: "k1-stu", kind: "profile", event: "create", uver: 1 }]);
      expect((await shardStub(shard).status(shard)).authInbox!.stuckProfileSync).toEqual([]);
      // A user not stuck is not skipped.
      expect(await shardStub(shard).authInboxSkip(shard, "k1-stu")).toEqual({ notStuck: true });
    } finally {
      appProbes.syncFailures = 0;
      warn.mockRestore();
    }
    await auth(1).writeUser("update", { id: "k1-stu", email: "s2@x.test" });
    // The skipped create left the user not held here (review A m2): the app never received it, so the next row is its create.
    expect(await until(() => runs(shard), (l) => l.includes("create:k1-stu"))).toContain("create:k1-stu");
    expect(await synced(shard, "k1-stu")).toEqual({ uver: 2, deleted: 0 });
  });

  it("a subscriber that deletes a field of the user it is given: it runs once, and a failure of it is counted; the next user is applied", async () => {
    const shard = "org:inbox-changes";
    appProbes.syncChanges = (user) => void delete user.id;
    try {
      await auth(1).writeUser("create", { id: "k1-ann", org: "inbox-changes" });
      await auth(1).writeUser("create", { id: "k1-bob", org: "inbox-changes" });
      expect((await until(() => runs(shard), (l) => l.length >= 2)).sort()).toEqual(["create:k1-ann", "create:k1-bob"]);
      expect(await synced(shard, "k1-ann")).toMatchObject({ deleted: 0 });
      const tried = appProbes.syncCalls;
      await sleep(300);
      expect(appProbes.syncCalls).toBe(tried);
      // One that throws after it changed the user: its attempts are counted, up to the report.
      appProbes.syncChanges = (user) => { delete user.id; throw new Error("sync broke"); };
      await auth(1).writeUser("update", { id: "k1-ann", email: "a2@x.test" });
      const status = await until(() => shardStub(shard).status(shard), (s) => (s.authInbox?.stuckProfileSync.length ?? 0) > 0);
      expect(status.authInbox!.stuckProfileSync).toMatchObject([{ userId: "k1-ann", error: expect.stringContaining("sync broke") }]);
      expect(status.authInbox!.stuckProfileSync[0]!.attempts).toBeGreaterThanOrEqual(10);
    } finally {
      appProbes.syncChanges = undefined;
    }
  });

  it("after a restore the app shard asks every Auth shard for its rows above the restored marks (D-90): a user first seen after the restore point included, a delivery before the audit not raising the marks", async () => {
    const shard = "org:inbox-restore";
    await auth(1).writeUser("create", { id: "k1-old", org: "inbox-restore" });
    await until(() => runs(shard), (l) => l.length === 1);
    // The bookmark: the database as it is now (only Auth shard 1 ever delivered here); its marks are recorded with it.
    const marked = await hw(shard);
    expect(marked.map((r) => r.source)).toEqual([1]);
    const point = (await shardStub(shard).bookmarkNow(shard, "point"))!;
    // #396: each mark with the epoch it belongs to (under `e`).
    expect(point.inbox).toEqual({ 1: Number(marked[0]!.pseq), e: { 1: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    // After it: k1-old updated, k0-new first seen (Auth shard 0's first row here), both applied.
    await auth(1).writeUser("update", { id: "k1-old", email: "o2@x.test" });
    await auth(0).writeUser("create", { id: "k0-new", org: "inbox-restore" });
    await until(() => runs(shard), (l) => l.length === 3);
    const before = (await runs(shard)).length;
    audits.length = 0;
    // Auth shard 0 does not answer the audit for now: it stays owed, retried with backoff; shard 1 is cleared.
    fail.audit.add(0);
    await restoreTo(shard, point, (q) => {
      rewindHw(q, marked);
      q.exec(`DELETE FROM "_ember_auth_sync" WHERE "userId" = 'k0-new'`);
      q.exec(`UPDATE "_ember_auth_sync" SET "uver" = 1 WHERE "userId" = 'k1-old'`);
    });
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
    await auditDone(shard);
    // Every Auth shard was asked (#386 A-M2: shard 0 too, though the restored marks never named it), each from the mark
    // the restore left (0 for shard 0, every retry included); shard 1 once; then the audit is no longer owed. k0-late's
    // row re-sent by the audit is not applied twice (its uver is the copy's).
    const m1 = Number(marked[0]!.pseq);
    expect(audits.filter((a) => a.k === 1)).toEqual([{ k: 1, target: shard, mark: m1 }]);
    expect(new Set(audits.filter((a) => a.k === 0).map((a) => `${a.target}@${a.mark}`))).toEqual(new Set([`${shard}@0`]));
    expect(await sql(shard, `SELECT 1 FROM _ember_rt_meta WHERE k = 'auth_audit'`)).toEqual([]);
    expect((await runs(shard)).filter((l) => l.endsWith(":k0-late"))).toEqual(["create:k0-late"]);
  });

  // Review A B2 (its probe and control): a delivery between the restored shard's restart and `restoreFinish` raises the
  // inbox's marks; the audit asks from the marks recorded with the bookmark, so the delete the restore lost is re-sent
  // and the deleted user's restored live copy goes. At 28ff7010 (the marks read at the finish) the window case kept the
  // live copy (`{ uver: 1, deleted: 0 }`).
  it.each([
    ["no delivery before the finish (control)", false],
    ["a delivery between the restart and the finish (B2)", true],
  ] as const)("a delete acknowledged after the bookmark is re-sent by the audit: %s", async (_name, window) => {
    const org = window ? "inbox-b2" : "inbox-b2c";
    const shard = `org:${org}`;
    const del = `k1-del-${org}`;
    await auth(1).writeUser("create", { id: del, org });
    await until(() => runs(shard), (l) => l.length === 1);
    const marked = await hw(shard);
    const point = (await shardStub(shard).bookmarkNow(shard, "point"))!;
    // After the bookmark: the user deleted, applied and acknowledged (its home's outbox row is gone).
    await auth(1).writeUser("delete", { id: del });
    await until(() => runs(shard), (l) => l.includes(`delete:${del}`));
    await until(() => auth(1).outbox(), (r) => r.length === 0);
    const deliveredAt = Number(marked[0]!.pseq);
    await restoreTo(
      shard,
      point,
      (q) => {
        rewindHw(q, marked);
        q.exec(`UPDATE "_ember_auth_sync" SET "uver" = 1, "deleted" = 0 WHERE "userId" = ?`, del);
      },
      window
        ? async () => {
            await auth(1).writeUser("create", { id: `k1-gap-${org}`, org });
            // Past the delete's row: the marks the shard holds at the finish no longer show the delete as missing.
            await until(async () => Number((await hw(shard))[0]?.pseq ?? 0), (p) => p > deliveredAt + 1);
          }
        : undefined,
    );
    await auditDone(shard);
    expect(await until(() => synced(shard, del), (r) => r?.deleted === 1)).toEqual({ uver: 2, deleted: 1 });
    expect((await runs(shard)).filter((l) => l === `delete:${del}`)).toHaveLength(2);
  });

  // Review B M-B (its probe, ported): the restored state owes an earlier restore's audit to Auth shard 0 only; the
  // alarm's turn runs it, and `restoreFinish` commits the audit this restore owes (both Auth shards) while the turn
  // awaits shard 0's answer. At 53b8c48b the turn then wrote back the audit it had read (deleted it, shard 0 done):
  // shard 1 was never asked, and the deleted user stayed live (`{ uver: 1, deleted: 0 }`).
  it("an audit turn awaiting an Auth shard across restoreFinish leaves the audit that restore owed whole (review B M-B): the delete the restore lost is re-sent", async () => {
    const org = "inbox-race";
    const shard = `org:${org}`;
    const del = `k1-del-${org}`;
    await auth(1).writeUser("create", { id: del, org });
    await until(() => runs(shard), (l) => l.length === 1);
    const marked = await hw(shard);
    const point = (await shardStub(shard).bookmarkNow(shard, "point"))!;
    await auth(1).writeUser("delete", { id: del });
    await until(() => runs(shard), (l) => l.includes(`delete:${del}`));
    await until(() => auth(1).outbox(), (r) => r.length === 0);
    await inDO(shardStub(shard), (_i, s) => {
      const q = s.storage.sql;
      rewindHw(q, marked);
      q.exec(`UPDATE "_ember_auth_sync" SET "uver" = 1, "deleted" = 0 WHERE "userId" = ?`, del);
      // As the bookmark had it: an earlier restore's audit still owed to Auth shard 0 (shard 1 had answered it).
      q.exec(`INSERT INTO _ember_rt_meta (k, v) VALUES ('auth_audit', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, JSON.stringify({ id: "earlier", marks: { 0: 0 }, left: [0], at: 0 }));
      (s.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => UNDO;
    });
    const prepared = await shardStub(shard).restorePrepare(shard, point.bookmark, "inbox");
    await inDO(shardStub(shard), (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
    await evictDurableObject(shardStub(shard));
    const order: string[] = [];
    hold.target = shard;
    hold.run = async () => {
      order.push("finish");
      await shardStub(shard).restoreFinish(shard, { nonce: prepared.nonce, instance: prepared.instance, rows: prepared.rows, undo: prepared.undo, bookmark: point.bookmark, label: "inbox" });
      const owed = JSON.parse(String((await sql(shard, `SELECT v FROM _ember_rt_meta WHERE k = 'auth_audit'`))[0]!.v)) as { left: number[] };
      order.push(`owed ${owed.left.join(",")}`);
    };
    audits.length = 0;
    // A delivery wakes the restarted shard (B2's window): its alarm's turn asks Auth shard 0 for the owed audit, and
    // that call runs the finish before it answers.
    await auth(1).writeUser("create", { id: `k1-gap-${org}`, org });
    expect(await until(() => synced(shard, del), (r) => r?.deleted === 1)).toEqual({ uver: 2, deleted: 1 });
    await auditDone(shard);
    expect(order).toEqual(["finish", "owed 0,1"]);
    // Auth shard 1 was asked after the finish, from the mark recorded with the bookmark.
    expect(audits.filter((a) => a.target === shard && a.k === 1).map((a) => a.mark)).toEqual([Number(marked[0]!.pseq)]);
    hold.run = null;
  });

  // Re-check C M-C1 (its probe, driven): an app shard gated on the catalog (the `buckets` layout until it registers, or
  // an `.e2ee()` shard in `global`) whose registration fails. At 06faed06 the turn returned with the due row untouched,
  // so the alarm re-armed at once and spun (232 turns a second in the probe), each turn asking the catalog again. Turns
  // driven here in the shard's own context (nothing in them yields to another event); only table state is read (#372).
  it("an inbox turn behind a failing catalog registration defers the due rows (re-check C M-C1): no attempt counted, the catalog asked once per deferral", async () => {
    const shard = "org:inbox-gate";
    // The shard exists and has its name (an empty delivery) before the gate is simulated.
    await shardStub(shard).authInbox(shard, 1, []);
    const out = await inDO(shardStub(shard), async (i) => {
      const s = i as unknown as { gatedOnCatalog(): boolean; registerInCatalog(resync: boolean): Promise<void>; authInboxTurn(): Promise<void>; driver: { exec(q: string, ...p: unknown[]): { rows: Record<string, unknown>[] } } };
      let asked = 0;
      s.gatedOnCatalog = () => true;
      s.registerInCatalog = async () => {
        asked++;
        throw new Error("global:main unreachable (test)");
      };
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const now = Date.now();
        await i.authInbox(shard, 1, [{ pseq: 1, fn: "users:sync", args: { event: "create", user: { id: "k1-gate", org: "inbox-gate" }, key: "create:k1-gate:1", uver: 1, at: now } }]);
        const counts: number[] = [];
        for (let t = 0; t < 3; t++) {
          await s.authInboxTurn();
          counts.push(asked);
        }
        return { now, counts, rows: s.driver.exec(`SELECT "attempts", "next_at" FROM "_ember_auth_inbox"`).rows };
      } finally {
        error.mockRestore();
      }
    });
    // The first turn asked the catalog and deferred the row 30 s (as mutation jobs); the next two found nothing due.
    expect(out.counts).toEqual([1, 1, 1]);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]!.attempts).toBe(0);
    expect(Number(out.rows[0]!.next_at)).toBeGreaterThanOrEqual(out.now + 30_000);
    expect(await runs(shard)).toEqual([]);
  });

  it("the restore audit pages (review A M2): more users than one page, one page per call, resumed from the stored cursor after a lost page", async () => {
    const shard = "org:inbox-pages";
    const users = Array.from({ length: 7 }, (_, i) => `k1-pg${i}`);
    // The bookmark before any of them reached the shard: no marks recorded with it, so the audit asks from 0.
    await auth(0).writeUser("create", { id: "k0-pg", org: "inbox-pages" });
    await until(() => runs(shard), (l) => l.length === 1);
    const point = (await shardStub(shard).bookmarkNow(shard, "point"))!;
    for (const id of users) await auth(1).writeUser("create", { id, org: "inbox-pages" });
    await until(() => runs(shard), (l) => l.length === 8);
    audits.length = 0;
    // The second page's first call is lost once: retried from the same cursor, its users never skipped.
    fail.pages = 1;
    await restoreTo(shard, point, (q) => {
      q.exec(`DELETE FROM "_ember_auth_inbox_hw" WHERE "source" = 1`);
      q.exec(`DELETE FROM "_ember_auth_sync" WHERE "userId" LIKE 'k1-pg%'`);
    });
    await auditDone(shard);
    expect((await until(() => runs(shard), (l) => l.length === 15)).slice(8).sort()).toEqual(users.map((u) => `create:${u}`).sort());
    // Shard 1, page size 3 (test/worker.ts): from the start, then after the 3rd user's pseq twice (the lost page and its
    // retry), then after the 6th; shard 0's one page; nothing asked twice beyond the lost page.
    const one = audits.filter((a) => a.k === 1);
    expect(one.map((a) => a.mark)).toEqual([0, 0, 0, 0]);
    expect(one[0]!.after).toBeUndefined();
    expect(one[1]!.after).toBe(one[2]!.after);
    expect(one[3]!.after).toBeGreaterThan(one[2]!.after!);
    expect(audits.filter((a) => a.k === 0)).toHaveLength(1);
    expect(fail.pages).toBe(0);
  });

  it("an Auth shard's hook without its consistent read writes no row at N > 1 (review A B1): loud, the journal's recovery sends the user; seeded (the layout not found: a storage the wrapped class did not register): an N = 1 row without uver", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    /** The same storage behind another `sql` object: the outbox cannot find the class that owns it (review B M-A). */
    const unowned = (s: DurableObjectStorage): DurableObjectStorage => {
      const bound = <T extends object>(t: T) => new Proxy(t, { get: (o, p) => (typeof Reflect.get(o, p, o) === "function" ? (Reflect.get(o, p, o) as (...a: unknown[]) => unknown).bind(o) : Reflect.get(o, p, o)) });
      const sqlProxy = bound(s.sql);
      return new Proxy(bound(s), { get: (o, p) => (p === "sql" ? sqlProxy : Reflect.get(o, p)) });
    };
    try {
      const write = (stub: DurableObjectStub, seeded: boolean) =>
        runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => {
          state.storage.sql.exec(`INSERT INTO "user" (id, org) VALUES ('k0-noread', 'inbox-noread')`);
          // As the router's remote path called it at 28ff7010: `{ storage, env }`, no `shard`.
          await syncOutbox.onUserChange("create", { id: "k0-noread", org: "inbox-noread" }, { storage: seeded ? unowned(state.storage) : state.storage, env: {} } as never);
          // Read in the same callback: the alarm the hook may set cannot run in between.
          const rows = state.storage.sql.exec(`SELECT seq, args FROM _ember_outbox`).toArray().map((r) => JSON.parse(String(r.args)) as { uver?: number });
          state.storage.sql.exec(`DELETE FROM _ember_outbox`);
          return rows;
        });
      expect(await write(auth(0), false)).toEqual([]);
      expect(error.mock.calls.some((c) => String(c[0]).includes("without the Auth shard's consistent read"))).toBe(true);
      // The seed: the same call where the layout cannot be found writes N = 1's row, which no app shard can order.
      const seeded = await write(env.SYNC_AUTH.get(env.SYNC_AUTH.idFromName("sync-auth-seed:0")), true);
      expect(seeded).toHaveLength(1);
      expect(seeded[0]!.uver).toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });

  it("a row the app shard cannot order (N = 1's format) is reconciled through its home, and another user's row behind it applies (review A B1)", async () => {
    const shard = "org:inbox-malformed";
    // The users exist on Auth shard 1 (their rows went to another app shard).
    await auth(1).writeUser("create", { id: "k1-mal", org: "elsewhere" });
    await auth(1).writeUser("create", { id: "k1-ok", org: "elsewhere" });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const n1 = { event: "update", user: { id: "k1-mal", org: "elsewhere" }, key: "update:k1-mal:n1" };
      const ok = { event: "create", user: { id: "k1-ok", org: "elsewhere" }, key: "create:k1-ok:1", uver: 1, at: Date.now() };
      const noUser = { event: "update", user: {}, key: "x" };
      const mark = await shardStub(shard).authInbox(shard, 1, [
        { pseq: 1, fn: "users:sync", args: n1 as never },
        { pseq: 2, fn: "users:sync", args: noUser as never },
        { pseq: 3, fn: "users:sync", args: ok as never },
      ]);
      expect(mark).toBe(3);
      expect((await until(() => runs(shard), (l) => l.length === 2)).sort()).toEqual(["create:k1-mal", "create:k1-ok"]);
      expect(await synced(shard, "k1-mal")).toEqual({ uver: 1, deleted: 0 });
      expect(error.mock.calls.some((c) => String(c[0]).includes("names no user"))).toBe(true);
      // A source outside 0..N-1 is refused (nit 2).
      expect(await shardStub(shard).authInbox(shard, 2, []).then(() => "resolved", (e: Error) => String(e?.message ?? e))).toMatch(/not an Auth shard of 2/);
    } finally {
      error.mockRestore();
    }
  });
});

describe("POST /api/_ember/auth/events/skip (level 35, `auth/events/skip`)", () => {
  async function post(body: unknown, o: { noSync?: true; targets?: () => Promise<string[]>; skip?: (s: string, u: string, force?: boolean) => Promise<unknown> } = {}) {
    const seen: string[] = [];
    const deps = {
      config: { ...config, auth: { verify: () => null, ...(o.noSync ? {} : { appSync: { shards: 2, targets: o.targets ?? (async () => ["org:a", "org:b"]) } }) } },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
      validShard: (s: string) => /^[a-z]+:\S+$/.test(s), refuseShard: refuseUnless((s: string) => /^[a-z]+:\S+$/.test(s)),
      stub: () => ({
        authInboxSkip: async (shard: string, u: string, force?: boolean) => {
          seen.push(shard);
          return o.skip ? o.skip(shard, u, force) : shard === "org:a" ? { skipped: 4 } : { notStuck: true };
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

  it("passes `force` through for a stuck delete (review A m2); a delete without it answers needsForce", async () => {
    const forced: boolean[] = [];
    const skip = async (s: string, _u: string, force?: boolean) => (forced.push(force === true), force ? { skipped: 3, event: "delete" } : { needsForce: true, event: "delete", uver: 3 });
    expect((await post({ userId: "u1", kind: "profile", appShard: "org:a" }, { skip })).body.value.shards).toEqual([{ shard: "org:a", needsForce: true, event: "delete", uver: 3 }]);
    expect((await post({ userId: "u1", kind: "profile", appShard: "org:a", force: true }, { skip })).body.value.shards).toEqual([{ shard: "org:a", skipped: 3, event: "delete" }]);
    expect(forced).toEqual([false, true]);
    expect((await post({ userId: "u1", kind: "profile", force: "yes" })).body.error.code).toBe("bad_request");
  });

  it("refuses session events where the app subscribes to none (#235), another kind, a bad body or shard, N = 1, and reports an unreachable home", async () => {
    expect(await post({ userId: "u1", kind: "session" })).toMatchObject({ status: 404, body: { error: { code: "no_session_events" } } });
    expect((await post({ userId: "u1", kind: "sessions" })).body.error.code).toBe("bad_kind");
    expect((await post({ kind: "profile" })).body.error.code).toBe("bad_request");
    expect((await post({ userId: "u1", kind: "profile", appShard: "nope" })).body.error.code).toBe("bad_shard");
    expect(await post({ userId: "u1", kind: "profile" }, { noSync: true })).toMatchObject({ status: 404, body: { error: { code: "no_app_sync" } } });
    expect(await post({ userId: "u1", kind: "profile" }, { targets: () => Promise.reject(new Error("H down")) })).toMatchObject({ status: 502, body: { error: { code: "unreachable" } } });
  });
});

describe("an Auth DO back at N = 1 with the table an earlier N > 1 layout left (review B M-A)", () => {
  // At 53b8c48b the outbox decided N > 1 from `_ember_auth_user_sev`: here every hook wrote no row, and each alarm's
  // drain threw on the journal's recovery, before the replication turn and the class's own alarm. Now the class's
  // answer (`APP_SYNC`: none here) decides, and the table changes nothing.
  it("profile writes, a write whose hook never ran, org replication and the class's own alarm are all delivered", async () => {
    const name = "n1-leftover";
    const org = "n1-left";
    const box = () => env.N1_LEFTOVER.get(env.N1_LEFTOVER.idFromName(name));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await runInDurableObject(box(), async (b: N1LeftoverBoxInstance, state: DurableObjectState) => {
        const q = state.storage.sql;
        q.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_user_sev" ("userId" TEXT NOT NULL, "target" TEXT NOT NULL, "kind" TEXT NOT NULL, "sev" INTEGER, "source" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, PRIMARY KEY ("userId", "target", "kind")) WITHOUT ROWID`);
        q.exec(`CREATE TABLE IF NOT EXISTS _ember_replica_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, model TEXT NOT NULL, row_id NOT NULL, event TEXT NOT NULL, org, user_id, at INTEGER NOT NULL)`);
        q.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
        q.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
        q.exec(`INSERT INTO organization VALUES ('o-n1', 'Acme')`);
        q.exec(`INSERT INTO member VALUES ('m-n1', 'o-n1', 'owner')`);
        // A user write whose hook never ran (the DO died in between), its journal row past the grace.
        await b.writeUser("create", { id: "n1-crash", org }, false);
        q.exec(`UPDATE _ember_user_journal SET at = 0`);
      });
      // The object restarts (its constructor arms for the journal and replication), then a write with its hook.
      await evictDurableObject(box());
      await box().writeUser("create", { id: "n1-hook", org });
      expect((await until(() => runs(`org:${org}`), (l) => l.length === 2)).sort()).toEqual(["create:n1-crash", "create:n1-hook"]);
      await until(async () => probes.replicaDeliveries.filter((d) => d.target === "org:o-n1").length, (n) => n > 0);
      await until(async () => probes.ownAlarms.get(name) ?? 0, (n) => n > 0);
      expect(error.mock.calls.filter((c) => String(c[0]).includes("N > 1"))).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });
});

describe("N = 1 (no auth.appSync): nothing of the inbox exists", () => {
  it("the RPC is refused, no inbox table is created, status() has no authInbox, the outbox path is today's", async () => {
    const shard = "org:inbox-n1";
    await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard });
    const refused = await shardStub(shard).authInbox(shard, 0, []).then(() => "resolved", (e: Error) => String(e?.message ?? e));
    expect(refused).toMatch(/no Auth shards/);
    expect(await sql(shard, `SELECT name FROM sqlite_master WHERE name IN ('_ember_auth_inbox', '_ember_auth_inbox_hw', '_ember_auth_sync', '_ember_auth_skips', '_ember_auth_bookmark_marks')`)).toEqual([]);
    expect(await shardStub(shard).authInboxSkip(shard, "u")).toEqual({ notStuck: true });
    expect("authInbox" in (await shardStub(shard).status(shard))).toBe(false);
  });
});

describe("GET /api/_ember/auth/status at N Auth shards (level 36, `auth/status-shards`)", () => {
  type Answer = { authInbox?: { stuck: number; stuckProfileSync: Array<{ userId: string }> } } | Promise<never>;
  async function get(status: Record<string, unknown>, inbox: (shard: string) => Answer = () => ({}), query = "?inbox=1") {
    const asked: string[] = [];
    const deps = {
      config: { ...config, auth: { verify: () => null, status: async () => status } },
      env: {},
      json: (b: unknown, code = 200) => Response.json(b, { status: code }),
      error: (code: number, c: string, message: string) => Response.json({ ok: false, error: { code: c, message } }, { status: code }),
      validShard: (s: string) => /^[a-z]+:\S+$/.test(s), refuseShard: refuseUnless((s: string) => /^[a-z]+:\S+$/.test(s)),
      // A promise of the test (a few turns), never the clock: an app shard that hangs is ended by it.
      targetDeadline: () => Promise.resolve().then(() => undefined).then(() => undefined),
      stub: () => ({
        status: (shard: string) => (asked.push(shard), inbox(shard)),
      }),
    } as unknown as AdminDeps;
    const url = new URL(`http://ember/api/_ember/auth/status${query}`);
    const res = (await handleAdminApi(new Request(url), url, deps))!;
    return { status: res.status, body: (await res.json()) as Record<string, any>, asked: asked.sort() };
  }
  const user = (userId: string) => ({ userId, uver: 1, attempts: 10, since: 1, error: "sync down" });

  it("is advertised; N = 1 answers exactly as before", async () => {
    expect(ADMIN_FEATURES).toContain("auth/status-shards");
    expect(await get({ grantKey: "ok", wrappedUnder: 2 })).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 2 }, asked: [] });
  });

  it("passes each shard's lines and the missing shards; with ?inbox=1 sums the inboxes of every app shard named, each failing alone, one without an inbox listed apart", async () => {
    const lines = [
      { shard: 0, users: 3, syncOutboxDepth: 1, syncTargets: { shards: ["org:a", "org:b", "not a shard"], truncated: false } },
      { shard: 1, users: 4, syncOutboxDepth: 0, syncTargets: { shards: ["org:b", "org:c", "org:d"], truncated: true } },
    ];
    const r = await get({ grantKey: "ok", wrappedUnder: null, shards: lines, missingShards: [{ shard: 2, error: "late" }] }, (shard) =>
      shard === "org:a" ? { authInbox: { stuck: 3, stuckProfileSync: [user("u2"), user("u1")] } } : shard === "org:b" ? Promise.reject(new Error("down")) : shard === "org:c" ? new Promise<never>(() => undefined) : {},
    );
    expect(r.asked).toEqual(["org:a", "org:b", "org:c", "org:d"]);
    expect(r.body).toEqual({
      ok: true,
      grantKey: "ok",
      wrappedUnder: null,
      shards: [
        { shard: 0, users: 3, syncOutboxDepth: 1 },
        { shard: 1, users: 4, syncOutboxDepth: 0 },
      ],
      missingShards: [{ shard: 2, error: "late" }],
      authInbox: {
        stuck: 3,
        stuckProfileSync: [{ shard: "org:a", ...user("u1") }, { shard: "org:a", ...user("u2") }],
        targets: 4,
        truncated: true,
        truncatedBy: ["auth-shard-missing", "invalid-target", "targets-listed"],
        missingTargets: [
          { shard: "org:b", error: "down" },
          { shard: "org:c", error: "app shard org:c did not answer in time" },
        ],
        notSyncing: ["org:d"],
      },
    });
  });

  it("passes the serving isolate's static set's fingerprint and its source at N Auth shards only, when well-typed (B-1, C-2 on #419)", async () => {
    const fp = "ab".repeat(32);
    for (const staticSource of ["settings", "env", null]) {
      expect((await get({ grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks: fp, staticSource }, undefined, "")).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks: fp, staticSource });
    }
    expect((await get({ grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks: fp, staticSource: "code" }, undefined, "")).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks: fp });
    expect((await get({ grantKey: "ok", wrappedUnder: 0, staticJwks: fp, staticSource: "settings" }, undefined, "")).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0 });
    for (const staticJwks of [fp, null]) {
      expect((await get({ grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks }, undefined, "")).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks });
    }
    expect((await get({ grantKey: "ok", wrappedUnder: 0, shards: [], staticJwks: 3 }, undefined, "")).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, shards: [] });
    // N = 1 (no `shards`): never passed, whatever the hook says.
    expect((await get({ grantKey: "ok", wrappedUnder: 0, staticJwks: fp }, undefined, "")).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0 });
  });

  it("without ?inbox=1 (the key and deploy checks) no app shard is asked and no sum reported (review A M-2)", async () => {
    const lines = [{ shard: 0, syncOutboxDepth: 1, syncTargets: { shards: ["org:a"], truncated: false } }];
    for (const query of ["", "?inbox=0"]) {
      expect(await get({ grantKey: "ok", wrappedUnder: 1, shards: lines }, () => ({ authInbox: { stuck: 1, stuckProfileSync: [] } }), query)).toEqual({
        status: 200,
        body: { ok: true, grantKey: "ok", wrappedUnder: 1, shards: [{ shard: 0, syncOutboxDepth: 1 }] },
        asked: [],
      });
    }
  });

  it("the sum stays within the invocation's DO RPC cap (1,000): at 10 Auth shards naming 1,000 app shards, 988 are asked, 12 counted as not asked", async () => {
    const lines = Array.from({ length: 10 }, (_, k) => ({ shard: k, syncTargets: { shards: Array.from({ length: 100 }, (_, i) => `org:${String(k * 100 + i).padStart(4, "0")}`), truncated: false } }));
    const r = await get({ grantKey: "ok", wrappedUnder: 1, shards: lines }, () => ({ authInbox: { stuck: 1, stuckProfileSync: [] } }));
    // 10 Auth shards asked already, 2 kept in reserve: 1,000 − 10 − 2 calls, the first in order.
    expect(r.asked).toEqual(Array.from({ length: 988 }, (_, i) => `org:${String(i).padStart(4, "0")}`));
    expect(r.body.authInbox).toEqual({ stuck: 988, stuckProfileSync: [], targets: 1000, truncated: true, truncatedBy: ["budget"], notAsked: 12 });
  });

  it("an Auth shard that did not answer named no app shard: the sum says it is not complete (gotcha 40)", async () => {
    const r = await get({ grantKey: "ok", wrappedUnder: null, shards: [{ shard: 0, syncTargets: { shards: ["org:a"], truncated: false } }], missingShards: [{ shard: 1, error: "late" }] }, () => ({ authInbox: { stuck: 0, stuckProfileSync: [] } }));
    expect(r.body.authInbox).toEqual({ stuck: 0, stuckProfileSync: [], targets: 1, truncated: true, truncatedBy: ["auth-shard-missing"] });
  });

  it("an answering shard that names no app shard while another does (a partial rollout) leaves the sum truncated (re-check B n-2)", async () => {
    const r = await get({ grantKey: "ok", wrappedUnder: 1, shards: [{ shard: 0, syncTargets: { shards: ["org:a"], truncated: false } }, { shard: 1 }] }, () => ({ authInbox: { stuck: 0, stuckProfileSync: [] } }));
    expect(r.body.authInbox).toEqual({ stuck: 0, stuckProfileSync: [], targets: 1, truncated: true, truncatedBy: ["no-targets"] });
  });

  it("without profile sync on any shard, no inbox is asked or reported", async () => {
    expect(await get({ grantKey: "ok", wrappedUnder: 1, shards: [{ shard: 0 }, { shard: 1 }] })).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 1, shards: [{ shard: 0 }, { shard: 1 }] }, asked: [] });
  });
});
