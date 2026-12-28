// #396 (docs/design/auth-sharding.md §5.2, "The outbox lineage"): an Auth shard's outbox numbering (`seq`, the rows' `pseq`)
// or its users' `uver` going backwards, at N = 2 Auth shards, end to end in workerd. `SyncAuthBox` DOs (test/worker.ts:
// the real outbox wrap over a `user` table whose triggers bump `uver`, and the consistent read behind `APP_SYNC`)
// deliver into real `Shard`s' inboxes, which apply `users:sync` from their own alarm. Every wait is on an outcome (the
// app's rows, the outbox, the inbox), polled with a deadline; nothing reads alarm state (#372).
//
// - **A point-in-time restore of an Auth shard** (local workerd has no PITR): every table of the Auth DO, and
//   `sqlite_sequence`, are put back as they were at the restore point (`pitr`), the object restarts, and the platform's
//   bookmark generation moves on (the first field of `getCurrentBookmark`, which a restore increments: evidence R6 in
//   docs/spikes/remote/RESULTS.md). That is all a PITR changes that the object can see.
// - **The rebuild of an empty old-format outbox** (`ensureOutbox`): an outbox with the old UNIQUE index on `key`, every
//   row acknowledged, is rebuilt by the next instance, and its AUTOINCREMENT restarts at 1.
//
// On main at 314241b4 (#396's reproduction, `it.fails` there): the restored lineage's update and delete were
// acknowledged as duplicates and never applied (U stayed `update`, the later V never arrived); past the mark, the delete
// was dropped by its `uver`; after the rebuild, the update and the new user were acknowledged as duplicates. The control
// passed. With the outbox's lineage epoch (auth-outbox.ts `outboxEpoch`, auth-inbox.ts `inboxRecord`) all pass.
//
// The review of #462 (the second half): an older epoch, or none once an epoch is held, is refused (B1: the resurrection,
// a late epoch after two restores, a delivery without one at the upgrade); a restore the platform's generation misses is
// caught by the refusal and by the self-check on both sides (M2); an app shard restored to a bookmark of another lineage
// audits from 0 (M1); a user applied before #396 recorded sources is reconciled only for its home, and a newer epoch is
// announced to an app shard that gets no rows (m2), a `first` one too, with the shard's last row there (`tip`: a restore
// to a point before the shard's first epoch).
//
// Each Auth shard pair here is its own (`<world>:<k>`, ids `k<k>.<world>.<name>`), so a rewind touches no other test.
import { evictDurableObject, env, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import { outboxDDL } from "../src/auth-sync-out.ts";
import type { InboxLineage } from "../src/auth-inbox.ts";
import { Shard } from "../src/shard.ts";
import { alarmOver, watchAlarms } from "./alarms.ts";
import { api, shardStub, sleep } from "./helpers.ts";
import { config, SyncAuthBox } from "./worker.ts";

watchAlarms(SyncAuthBox as never);

const auth = (world: string, k: number) => env.SYNC_AUTH.get(env.SYNC_AUTH.idFromName(`${world}:${k}`));
/** An id `k<k>.<world>.<name>` lives on Auth shard k of `world`. */
const homeOf = (id: string): [string, number] => {
  const m = /^k(\d)\.([^.]+)\./.exec(id);
  if (!m) throw new Error(`no home in ${id}`);
  return [m[2]!, Number(m[1])];
};
const authOf = (id: string) => auth(...homeOf(id));
/** Audit calls, as the app shards made them (the world is the target's key, `org:<world>`). */
const audits: Array<{ k: number; target: string; mark: number; epoch: string | null | undefined }> = [];
const appSync: NonNullable<NonNullable<EmberConfig["auth"]>["appSync"]> = {
  shards: 2,
  row: async (_env, id) => (await authOf(id).appSyncRow(id)) as never,
  // #396: a page of users, one call per home (as the hook of @freecorps/ember-auth).
  rows: async (_env, ids) => {
    const out = new Map<string, unknown>();
    const byHome = new Map<string, string[]>();
    for (const id of ids) byHome.set(homeOf(id).join(":"), [...(byHome.get(homeOf(id).join(":")) ?? []), id]);
    for (const group of byHome.values()) {
      const rs = await authOf(group[0]!).appSyncRows(group);
      group.forEach((id, i) => out.set(id, rs[i]));
    }
    return ids.map((id) => out.get(id)) as never;
  },
  home: (id) => homeOf(id)[1],
  targets: (_env, id) => authOf(id).appSyncTargets(id),
  audit: async (_env, k, target, mark, cursor, epoch) => {
    audits.push({ k, target, mark, epoch });
    return auth(target.slice(target.indexOf(":") + 1), k).appSyncAudit(target, mark, cursor, epoch);
  },
};

const inDO = runInDurableObject as unknown as <R>(stub: unknown, f: (instance: Shard, state: DurableObjectState) => R | Promise<R>) => Promise<R>;
const sql = (shard: string, q: string, ...p: unknown[]) => inDO(shardStub(shard), (_i, s) => s.storage.sql.exec(q, ...p).toArray());
const runs = async (shard: string) => ((await api("query", { fn: "runs:list", args: {}, shard })).body.value as Array<{ label: string }>).map((r) => r.label);
/** The app's last `users:sync` run for `user` (`delete:<id>`, `update:<id>`, `create:<id>`), or null. */
const last = async (shard: string, user: string) => (await runs(shard)).filter((l) => l.endsWith(`:${user}`)).at(-1) ?? null;
const synced = async (shard: string, user: string) => (await sql(shard, `SELECT "uver", "deleted" FROM "_ember_auth_sync" WHERE "userId" = ?`, user))[0] ?? null;

async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`until: no outcome within ${ms} ms (last ${JSON.stringify(v)})`);
    await sleep(25);
  }
}
/** Every row `a` wrote has left (acknowledged), and the app shard's inbox applied everything it recorded. */
async function settled(a: ReturnType<typeof auth>, shard: string) {
  await until(() => a.outbox(), (r) => r.length === 0);
  await until(async () => Number((await sql(shard, `SELECT COUNT(*) AS n FROM "_ember_auth_inbox"`))[0]!.n), (n) => n === 0);
}

/** What an Auth shard still has to announce: the epoch, the cursor over its app shards, and those that were tried in vain. */
const owedIn = (st: DurableObjectState, queue = "outbox_announce") => {
  const v = st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = ?`, queue).toArray()[0]?.value;
  if (v === undefined) return null;
  const { epoch, cursor } = JSON.parse(String(v)) as { epoch: string; cursor: string | null };
  const rows = st.storage.sql.exec(`SELECT "target", "tries", "at" FROM _ember_auth_untold WHERE "queue" = ?`, queue).toArray() as Array<{ target: string; tries: number; at: number }>;
  return { epoch, cursor, untold: Object.fromEntries(rows.map(({ target, ...o }) => [target, o])) };
};

/** `settled`, and its epoch is announced: nothing under way writes the app shard's mark any more. */
async function announced(a: ReturnType<typeof auth>, shard: string) {
  await settled(a, shard);
  await until(() => inDO(a, (_i, st) => owedIn(st)), (x) => x === null);
}

type Snapshot = { tables: Map<string, Record<string, unknown>[]>; sequence: Record<string, unknown>[] };
const isOwnTable = (name: string) => !name.startsWith("sqlite_") && !name.startsWith("_cf_");

/** The Auth DO's database as a PITR would bring it back: every table's rows, and the AUTOINCREMENT counters. */
const bookmark = (a: ReturnType<typeof auth>) =>
  inDO(a, (_i, st): Snapshot => {
    const q = st.storage.sql;
    const names = q.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name)).filter(isOwnTable);
    return { tables: new Map(names.map((n) => [n, q.exec(`SELECT * FROM "${n}"`).toArray()])), sequence: q.exec(`SELECT name, seq FROM sqlite_sequence`).toArray() };
  });

/**
 * A point-in-time restore of Auth shard `a` to `point`: every table back to its rows there (a table created since is
 * dropped), `user` first and the meta (`uver`) last, since `user`'s triggers write the meta; `sqlite_sequence` rewound;
 * the object restarted; and the platform's bookmark generation moved on, as a restore moves it (R6).
 */
async function pitr(a: ReturnType<typeof auth>, point: Snapshot, o: { generation: boolean } = { generation: true }) {
  await inDO(a, (_i, st) => {
    const q = st.storage.sql;
    const now = q.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name)).filter(isOwnTable);
    for (const n of now) if (!point.tables.has(n)) q.exec(`DROP TABLE "${n}"`);
    const order = [...point.tables.keys()].sort((x, y) => (x === "user" ? -1 : y === "user" ? 1 : x === "_ember_auth_user_meta" ? 1 : y === "_ember_auth_user_meta" ? -1 : 0));
    for (const n of order) {
      q.exec(`DELETE FROM "${n}"`);
      for (const r of point.tables.get(n)!) {
        const cols = Object.keys(r);
        q.exec(`INSERT INTO "${n}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => r[c]));
      }
    }
    q.exec(`DELETE FROM sqlite_sequence`);
    for (const r of point.sequence) q.exec(`INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)`, r.name, r.seq);
  });
  await evictDurableObject(a);
  if (o.generation) await platformGenerationMoved(a);
}

/** The restarted object's `getCurrentBookmark` answers the next generation (`0000000N-`: the field a restore increments). */
const platformGenerationMoved = (a: ReturnType<typeof auth>) =>
  inDO(a, (_i, st) => {
    const storage = st.storage as unknown as { getCurrentBookmark(): Promise<string> };
    const real = storage.getCurrentBookmark.bind(storage);
    storage.getCurrentBookmark = async () => {
      const b = await real();
      const gen = /^([0-9a-f]+)-/i.exec(b)?.[1];
      return gen ? `${(parseInt(gen, 16) + 1).toString(16).padStart(gen.length, "0")}${b.slice(gen.length)}` : `00000001-${b}`;
    };
  });

/** The Auth shard's stored lineage (`outbox_epoch` in its meta): the epoch, and why it was minted. */
const lineageOf = (a: ReturnType<typeof auth>) =>
  inDO(a, (_i, st) => {
    const v = st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_epoch'`).toArray()[0]?.value;
    return typeof v === "string" ? (JSON.parse(v) as { epoch: string; why: string }) : null;
  });
/** The epoch the app shard's mark for Auth shard `source` belongs to. */
const heldEpoch = async (shard: string, source = 1) => String((await sql(shard, `SELECT "epoch" FROM "_ember_auth_inbox_hw" WHERE "source" = ?`, source))[0]?.epoch);
const lineage = (epoch: string): InboxLineage => ({ epoch, why: "generation", fn: "users:sync" });
/** A row as an Auth shard sends it (`prev`: its previous row's `seq` to that app shard, absent before #396). */
const rowOf = (pseq: number, event: "create" | "update" | "delete", user: { id: string; email?: string; org?: string }, uver: number, prev?: number) => ({
  pseq,
  fn: "users:sync",
  args: { event, user, key: `${event}:${user.id}:${pseq}:direct`, uver, at: Date.now(), ...(prev === undefined ? {} : { prev }) },
});

/** The app shard's inbox tables, as a PITR of it brings them back (`restoreTo`). */
const INBOX_TABLES = ["_ember_auth_inbox", "_ember_auth_inbox_hw", "_ember_auth_sync"] as const;
const UNDO = "00000001-ffffffff-00005119-0123456789abcdef0123456789abcdef";
/**
 * A restore of app shard `shard` to `point` (a bookmark row it recorded), as auth-inbox.test.ts simulates it (local
 * workerd has no PITR): `rewind` puts its inbox back as it was there; the shard restarts; the finish owes the audit. The marks as it
 * saves them: the audit that it owes may be answered before it is over.
 */
async function restoreTo(shard: string, point: { bookmark: string }, rewind: (q: SqlStorage) => void) {
  await inDO(shardStub(shard), (_i, s) => {
    rewind(s.storage.sql);
    (s.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => UNDO;
  });
  const prepared = await shardStub(shard).restorePrepare(shard, point.bookmark, "lineage");
  await inDO(shardStub(shard), (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
  await evictDurableObject(shardStub(shard));
  return inDO(shardStub(shard), async (i, s) => {
    const own = i as unknown as { oweInboxAudit(info: unknown): void };
    const owe = own.oweInboxAudit.bind(i);
    // What was delivered since the shard's last turn is not in the restored data either.
    rewind(s.storage.sql);
    let marks!: Promise<Record<string, SqlStorageValue>[]>;
    own.oweInboxAudit = (info) => {
      owe(info);
      // Once the transaction that this is in is over, and before anything else can run.
      marks = Promise.resolve().then(() => s.storage.sql.exec(`SELECT "source", "epoch" FROM "_ember_auth_inbox_hw"`).toArray());
    };
    await i.restoreFinish(shard, { nonce: prepared.nonce, instance: prepared.instance, rows: prepared.rows, undo: prepared.undo, bookmark: point.bookmark, label: "lineage" });
    return marks;
  });
}

describe("#396: an Auth shard's outbox numbering or uver going backwards (N = 2)", () => {
  beforeAll(() => setEmberConfig({ ...config, auth: { ...config.auth!, appSync } }));
  afterAll(() => setEmberConfig(config));

  it("(a) a PITR to before the user's update and delete: the restored lineage's update and delete apply on the app shard, and a later row delivers", async () => {
    const world = "lin-a";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const V = `k1.${world}.v`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    // After the restore point, the lineage the restore erases: U updated three times, each row delivered and applied.
    for (const i of [2, 3, 4]) await a.writeUser("update", { id: U, email: `u${i}@x.test` });
    await settled(a, shard);
    expect(await synced(shard, U)).toEqual({ uver: 4, deleted: 0 });
    await pitr(a, point);
    // The restored lineage: U updated, then deleted; then V, a later row.
    await a.writeUser("update", { id: U, email: "restored@x.test" });
    await a.writeUser("delete", { id: U });
    await a.writeUser("create", { id: V, email: "v@x.test", org: world });
    await settled(a, shard);
    expect({ U: await last(shard, U), V: await last(shard, V) }).toEqual({ U: `delete:${U}`, V: `create:${V}` });
    expect((await synced(shard, U))?.deleted).toBe(1);
  });

  it("(a) the uver window: once the restored numbering passes the app shard's mark, the user's delete (a uver at or below the applied one) still applies", async () => {
    const world = "lin-u";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    for (const i of [2, 3, 4]) await a.writeUser("update", { id: U, email: `u${i}@x.test` });
    await settled(a, shard);
    await pitr(a, point);
    // Three rows of other users to another app shard move the outbox's numbering past the mark (seq 4) first.
    for (const i of [1, 2, 3]) await a.writeUser("create", { id: `k1.${world}.w${i}`, org: `${world}-other` });
    await settled(a, `org:${world}-other`);
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    expect(await last(shard, U)).toBe(`delete:${U}`);
    expect((await synced(shard, U))?.deleted).toBe(1);
  });

  it("(a) control: the erased lineage had deleted the user too; the app shard ends with the delete and a later row delivers", async () => {
    const world = "lin-c";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const V = `k1.${world}.v`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    await a.writeUser("update", { id: U, email: "u2@x.test" });
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    await pitr(a, point);
    await a.writeUser("update", { id: U, email: "restored@x.test" });
    await a.writeUser("delete", { id: U });
    await a.writeUser("create", { id: V, email: "v@x.test", org: world });
    await settled(a, shard);
    expect({ U: await last(shard, U), V: await last(shard, V) }).toEqual({ U: `delete:${U}`, V: `create:${V}` });
    expect((await synced(shard, U))?.deleted).toBe(1);
  });

  it("(b) an empty old-format outbox rebuilt by ensureOutbox restarts AUTOINCREMENT: no app shard drops a row afterwards", async () => {
    const world = "lin-b";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const users = [1, 2, 3].map((i) => `k1.${world}.r${i}`);
    for (const id of users) await a.writeUser("create", { id, email: `${id}@x.test`, org: world });
    await settled(a, shard);
    // The outbox as an older runtime left it: the UNIQUE index on `key`, every row acknowledged (seq 1–3 used).
    await inDO(a, (_i, st) => {
      const q = st.storage.sql;
      const used = Number(q.exec(`SELECT seq FROM sqlite_sequence WHERE name = '_ember_outbox'`).one().seq);
      expect(used).toBe(3);
      q.exec(`DROP TABLE _ember_outbox`);
      q.exec(outboxDDL("_ember_outbox").replace("key TEXT NOT NULL", "key TEXT NOT NULL UNIQUE"));
      q.exec(`INSERT INTO _ember_outbox (seq, key, fn, shard, event, args, next_at, created_at) VALUES (?, 'old', 'users:sync', ?, 'update', '{}', 0, 0)`, used, shard);
      q.exec(`DELETE FROM _ember_outbox`);
      expect(q.exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '_ember_outbox' AND name LIKE 'sqlite_autoindex_%'`).toArray()).toHaveLength(1);
    });
    await evictDurableObject(a);
    // The next instance rebuilds it without the index; its numbering starts over.
    await a.writeUser("update", { id: users[0]!, email: "r1-2@x.test" });
    await a.writeUser("create", { id: `k1.${world}.r4`, email: "r4@x.test", org: world });
    expect(await inDO(a, (_i, st) => st.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '_ember_outbox' AND name LIKE 'sqlite_autoindex_%'`).toArray())).toEqual([]);
    await settled(a, shard);
    expect({ r1: await last(shard, users[0]!), r4: await last(shard, `k1.${world}.r4`) }).toEqual({ r1: `update:${users[0]}`, r4: `create:k1.${world}.r4` });
    expect(await synced(shard, users[0]!)).toEqual({ uver: 2, deleted: 0 });
  });

  it("a user the restore erased (created after the restore point) leaves the app shard at the restored shard's next delivery there", async () => {
    const world = "lin-e";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const X = `k1.${world}.x`;
    await a.writeUser("create", { id: U, email: "u@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    await a.writeUser("create", { id: X, email: "x@x.test", org: world });
    await settled(a, shard);
    expect(await last(shard, X)).toBe(`create:${X}`);
    await pitr(a, point);
    await a.writeUser("update", { id: U, email: "u2@x.test" });
    await settled(a, shard);
    expect({ U: await last(shard, U), X: await last(shard, X) }).toEqual({ U: `update:${U}`, X: `delete:${X}` });
    expect(await synced(shard, X)).toMatchObject({ deleted: 1 });
  });

  it("a restart without a restore keeps the epoch: no reconcile, the mark goes on", async () => {
    const world = "lin-n";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const before = await sql(shard, `SELECT "pseq", "epoch" FROM "_ember_auth_inbox_hw"`);
    expect(before).toEqual([{ pseq: 1, epoch: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    const warn = vi.spyOn(console, "warn");
    try {
      await evictDurableObject(a);
      await a.writeUser("update", { id: U, email: "u2@x.test" });
      await settled(a, shard);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("lineage"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(await sql(shard, `SELECT "pseq", "epoch" FROM "_ember_auth_inbox_hw"`)).toEqual([{ pseq: 2, epoch: before[0]!.epoch }]);
    expect((await runs(shard)).filter((l) => l.endsWith(U))).toEqual([`create:${U}`, `update:${U}`]);
  });


  it("rolling deploy, an Auth shard before #396 then after it: rows without a lineage are ordered by the mark as before; a numbering that does not go on from the old mark is caught (the self-check) and reconciled", async () => {
    const world = "lin-roll";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    // The Auth shard's own state (no hook: the rows below are what its older build sent).
    await inDO(a, (_i, st) => {
      st.storage.sql.exec(`INSERT INTO "user" (id, email, org) VALUES (?, 'u1@x.test', ?)`, U, world);
      st.storage.sql.exec(`UPDATE "user" SET email = 'u2@x.test' WHERE id = ?`, U);
    });
    expect(await shardStub(shard).authInbox(shard, 1, [rowOf(1, "create", { id: U, email: "u1@x.test", org: world }, 1)])).toBe(1);
    await until(() => synced(shard, U), (r) => r?.uver === 1);
    // A re-send at or below the mark is a duplicate (row 1 not recorded again); row 2 is new.
    expect(await shardStub(shard).authInbox(shard, 1, [rowOf(1, "create", { id: U, email: "u1@x.test", org: world }, 1), rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2)])).toBe(2);
    await until(() => synced(shard, U), (r) => r?.uver === 2);
    expect(await sql(shard, `SELECT "pseq", "epoch" FROM "_ember_auth_inbox_hw"`)).toEqual([{ pseq: 2, epoch: null }]);
    expect((await runs(shard)).filter((l) => l.endsWith(U))).toEqual([`create:${U}`, `update:${U}`]);
    // The upgraded Auth shard: its own outbox starts at seq 1, below the old mark (not the outbox those rows came from).
    await a.writeUser("update", { id: U, email: "u3@x.test" });
    await a.writeUser("create", { id: `k1.${world}.v`, email: "v@x.test", org: world });
    await settled(a, shard);
    expect(await synced(shard, U)).toEqual({ uver: 3, deleted: 0 });
    expect({ U: await last(shard, U), V: await last(shard, `k1.${world}.v`) }).toEqual({ U: `update:${U}`, V: `create:k1.${world}.v` });
    // Its first epoch was adopted with the old mark; the rows' chain was below it, so it minted another.
    expect((await lineageOf(a))?.why).toBe("self-check");
    // From now on a delivery without a lineage (the older build again) cannot be ordered: refused, never recorded.
    const hw = await sql(shard, `SELECT "pseq", "epoch" FROM "_ember_auth_inbox_hw"`);
    expect(await shardStub(shard).authInbox(shard, 1, [rowOf(9, "update", { id: U, email: "u9@x.test", org: world }, 9)]).then(() => "resolved", (e: Error) => String(e?.message ?? e))).toMatch(/without a lineage epoch/);
    expect(await sql(shard, `SELECT "pseq", "epoch" FROM "_ember_auth_inbox_hw"`)).toEqual(hw);
  });

  it("rolling deploy with the numbering going on (the outbox the older build's rows came from): its first epoch is adopted with the mark, nothing reconciled", async () => {
    const world = "lin-cont";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    // The older build's state: U written twice, its rows 1 and 2 sent to the app shard (and recorded in user_sev).
    await inDO(a, (_i, st) => {
      const q = st.storage.sql;
      q.exec(`INSERT INTO "user" (id, email, org) VALUES (?, 'u1@x.test', ?)`, U, world);
      q.exec(`UPDATE "user" SET email = 'u2@x.test' WHERE id = ?`, U);
      q.exec(outboxDDL("_ember_outbox"));
      q.exec(`INSERT INTO sqlite_sequence (name, seq) VALUES ('_ember_outbox', 2)`);
      q.exec(`INSERT INTO "_ember_auth_user_sev" ("userId", "target", "kind", "sev", "source", "pseq") VALUES (?, ?, 'profile', NULL, 1, 2)`, U, shard);
    });
    expect(await shardStub(shard).authInbox(shard, 1, [rowOf(1, "create", { id: U, email: "u1@x.test", org: world }, 1), rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2)])).toBe(2);
    await until(() => synced(shard, U), (r) => r?.uver === 2);
    const warn = vi.spyOn(console, "warn");
    try {
      await a.writeUser("update", { id: U, email: "u3@x.test" });
      await settled(a, shard);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("lineage"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    const epoch = (await lineageOf(a))!;
    expect(epoch.why).toBe("first");
    expect(await sql(shard, `SELECT "pseq", "epoch", "gen" FROM "_ember_auth_inbox_hw"`)).toEqual([{ pseq: 3, epoch: epoch.epoch, gen: 0 }]);
    // Rows 1 and 2 came in one delivery (the newest applies, as a create); row 3 is the one update.
    expect((await runs(shard)).filter((l) => l.endsWith(U))).toEqual([`create:${U}`, `update:${U}`]);
    expect(await synced(shard, U)).toEqual({ uver: 3, deleted: 0 });
  });

  it("an inbox created before #396 is upgraded by the next instance's boot; the Auth shard's first epoch is adopted with its mark, and an applied row records its source", async () => {
    const world = "lin-up";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    // As v0.11.0 left it: #396's columns (and its index) dropped.
    await inDO(shardStub(shard), (_i, st) => {
      const q = st.storage.sql;
      q.exec(`DROP INDEX "_ember_auth_sync_source"`);
      for (const c of ["epoch", "gen", "key", "sweep"]) q.exec(`ALTER TABLE "_ember_auth_inbox_hw" DROP COLUMN "${c}"`);
      for (const c of ["source", "lgen"]) q.exec(`ALTER TABLE "_ember_auth_sync" DROP COLUMN "${c}"`);
    });
    await evictDurableObject(shardStub(shard));
    // The next instance's boot adds them: no epoch seen yet, U's source unknown.
    await shardStub(shard).status(shard);
    expect(await sql(shard, `SELECT "pseq", "epoch", "gen" FROM "_ember_auth_inbox_hw"`)).toEqual([{ pseq: 1, epoch: null, gen: 0 }]);
    expect(await sql(shard, `SELECT "uver", "source", "lgen" FROM "_ember_auth_sync" WHERE "userId" = ?`, U)).toEqual([{ uver: 1, source: null, lgen: 0 }]);
    const warn = vi.spyOn(console, "warn");
    try {
      await a.writeUser("update", { id: U, email: "u2@x.test" });
      await settled(a, shard);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("lineage"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(await sql(shard, `SELECT "uver", "deleted", "source" FROM "_ember_auth_sync" WHERE "userId" = ?`, U)).toEqual([{ uver: 2, deleted: 0, source: 1 }]);
    expect((await runs(shard)).filter((l) => l.endsWith(U))).toEqual([`create:${U}`, `update:${U}`]);
  });

  it("users applied before #396 recorded sources: at one source's newer epoch only those homed there are reconciled (the hook's routing), each taking its home; the epoch is announced to an app shard with no row to get (m2)", async () => {
    const world = "lin-null";
    const shard = `org:${world}`;
    const [a0, a1] = [auth(world, 0), auth(world, 1)];
    const [U0, U1] = [`k0.${world}.u`, `k1.${world}.u`];
    await a0.writeUser("create", { id: U0, email: "u0@x.test", org: world });
    await a1.writeUser("create", { id: U1, email: "u1@x.test", org: world });
    await settled(a0, shard);
    await settled(a1, shard);
    const point = await bookmark(a1);
    // As an inbox from before #396 holds them: no source.
    await sql(shard, `UPDATE "_ember_auth_sync" SET "source" = NULL`);
    const before = (await runs(shard)).length;
    await pitr(a1, point);
    // The restored shard's first pass: no row to send, a newer epoch announced to the app shards it sent rows to.
    await inDO(a1, (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    await until(() => sql(shard, `SELECT "gen" FROM "_ember_auth_inbox_hw" WHERE "source" = 1`), (r) => r[0]?.gen === 1);
    await until(async () => [...(await sql(shard, `SELECT "sweep" FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL`)), ...(await sql(shard, `SELECT 1 FROM "_ember_auth_inbox"`))].length, (n) => n === 0);
    // U1 reconciled through its home (applied again), U0 not: its home (shard 0) has no newer epoch.
    expect((await runs(shard)).slice(before)).toEqual([`update:${U1}`]);
    expect(await sql(shard, `SELECT "userId", "source" FROM "_ember_auth_sync" ORDER BY "userId"`)).toEqual([
      { userId: U0, source: 0 },
      { userId: U1, source: 1 },
    ]);
    expect((await lineageOf(a1))?.why).toBe("generation");
  });

  it("B1: a late delivery of an older epoch (the restore's erased update, still in flight) is refused: the user the restored shard deleted stays deleted", async () => {
    const world = "lin-res";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const e1 = await heldEpoch(shard);
    const point = await bookmark(a);
    await pitr(a, point);
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    const e2 = await heldEpoch(shard);
    expect(e2 > e1).toBe(true);
    expect(await last(shard, U)).toBe(`delete:${U}`);
    // The erased lineage's update of U (sent before the restore under its epoch), delivered only now.
    const late = await shardStub(shard).authInbox(shard, 1, [rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2, 1)], lineage(e1));
    expect(late).toEqual({ refused: "stale_epoch", epoch: e2 });
    expect(await heldEpoch(shard)).toBe(e2);
    expect(await sql(shard, `SELECT 1 FROM "_ember_auth_inbox"`)).toEqual([]);
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
    expect(await last(shard, U)).toBe(`delete:${U}`);
  });

  it("B1: two restores (E1 → E2 → E3), then a late delivery of E2: refused, the app shard stays on the newest epoch", async () => {
    const world = "lin-e3";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    await pitr(a, point);
    await a.writeUser("update", { id: U, email: "u2@x.test" });
    await settled(a, shard);
    const e2 = await heldEpoch(shard);
    await pitr(a, point);
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    const e3 = await heldEpoch(shard);
    expect(e3 > e2).toBe(true);
    const late = await shardStub(shard).authInbox(shard, 1, [rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2, 1)], lineage(e2));
    expect(late).toEqual({ refused: "stale_epoch", epoch: e3 });
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
    expect(await last(shard, U)).toBe(`delete:${U}`);
  });

  it("B1: a delivery without a lineage, still in flight when the upgrade's rebuild moved the app shard to the first epoch, is refused and never lifts the mark: the rows after it deliver", async () => {
    const world = "lin-less";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const W = `k1.${world}.w`;
    await inDO(a, (_i, st) => {
      st.storage.sql.exec(`INSERT INTO "user" (id, email, org) VALUES (?, 'u1@x.test', ?)`, U, world);
      st.storage.sql.exec(`UPDATE "user" SET email = 'u2@x.test' WHERE id = ?`, U);
    });
    // The older build's rows 1 and 2, recorded with no epoch.
    expect(await shardStub(shard).authInbox(shard, 1, [rowOf(1, "create", { id: U, email: "u1@x.test", org: world }, 1), rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2)])).toBe(2);
    // Its outbox as it left it: the UNIQUE index on `key`, empty (the rebuild restarts its numbering).
    await inDO(a, (_i, st) => {
      const q = st.storage.sql;
      q.exec(`DROP TABLE IF EXISTS _ember_outbox`);
      q.exec(outboxDDL("_ember_outbox").replace("key TEXT NOT NULL", "key TEXT NOT NULL UNIQUE"));
      q.exec(`INSERT INTO _ember_outbox (seq, key, fn, shard, event, args, next_at, created_at) VALUES (2, 'old', 'users:sync', ?, 'update', '{}', 0, 0)`, shard);
      q.exec(`DELETE FROM _ember_outbox`);
    });
    await evictDurableObject(a);
    await a.writeUser("update", { id: U, email: "u3@x.test" });
    await settled(a, shard);
    expect((await lineageOf(a))?.why).toBe("rebuilt");
    expect(await synced(shard, U)).toEqual({ uver: 3, deleted: 0 });
    const hw = await sql(shard, `SELECT "pseq", "epoch", "gen" FROM "_ember_auth_inbox_hw"`);
    expect(hw).toEqual([{ pseq: 1, epoch: expect.stringMatching(/^[0-9a-f]{32}$/), gen: 1 }]);
    // The older build's last send (its rows 3 and 4), delivered only now, without a lineage.
    const refused = await shardStub(shard).authInbox(shard, 1, [rowOf(3, "update", { id: U, email: "u3@x.test", org: world }, 3), rowOf(4, "update", { id: U, email: "u4@x.test", org: world }, 4)]).then(() => "resolved", (e: Error) => String(e?.message ?? e));
    expect(refused).toMatch(/without a lineage epoch/);
    expect(await sql(shard, `SELECT "pseq", "epoch", "gen" FROM "_ember_auth_inbox_hw"`)).toEqual(hw);
    // W is row 2 of the new numbering: had the old rows lifted the mark to 4, it would be acknowledged unrecorded.
    await a.writeUser("create", { id: W, email: "w@x.test", org: world });
    await settled(a, shard);
    expect(await last(shard, W)).toBe(`create:${W}`);
  });

  it("M2: a restore the platform's generation misses keeps the restored (older) epoch: the app shard refuses it, the sender mints past it, and the delete applies", async () => {
    const world = "lin-ref";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    await pitr(a, point);
    await a.writeUser("update", { id: U, email: "u2@x.test" });
    await settled(a, shard);
    const e2 = await heldEpoch(shard);
    await pitr(a, point, { generation: false });
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    const now = (await lineageOf(a))!;
    expect(now.why).toBe("refused");
    expect(now.epoch > e2).toBe(true);
    expect(await heldEpoch(shard)).toBe(now.epoch);
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
    expect(await last(shard, U)).toBe(`delete:${U}`);
  });

  it("M2: a restore the generation misses, the app shard's mark above the restored numbering: the sender's self-check (the mark is no row it sent) mints a new epoch, and the delete applies", async () => {
    const world = "lin-self";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    for (const i of [2, 3]) await a.writeUser("update", { id: U, email: `u${i}@x.test` });
    await settled(a, shard);
    const e1 = await heldEpoch(shard);
    await pitr(a, point, { generation: false });
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    expect((await lineageOf(a))?.why).toBe("self-check");
    expect((await heldEpoch(shard)) > e1).toBe(true);
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
    expect(await last(shard, U)).toBe(`delete:${U}`);
  });

  it("M2: a restore the generation misses, the restored numbering past the app shard's mark through rows to another app shard: the row's chain is below the mark (refused `rewound`), and the delete applies", async () => {
    const world = "lin-chain";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const point = await bookmark(a);
    for (const i of [2, 3, 4]) await a.writeUser("update", { id: U, email: `u${i}@x.test` });
    await settled(a, shard);
    await pitr(a, point, { generation: false });
    for (const i of [1, 2, 3]) await a.writeUser("create", { id: `k1.${world}.w${i}`, org: `${world}-other` });
    await settled(a, `org:${world}-other`);
    await a.writeUser("delete", { id: U });
    await settled(a, shard);
    expect((await lineageOf(a))?.why).toBe("self-check");
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
    expect(await last(shard, U)).toBe(`delete:${U}`);
  });

  it("M2, the model's find: a restored row numbered like the erased row the app shard recorded at its mark is refused `rewound` (not taken as a duplicate), even with a later row lifting the mark past it", async () => {
    const world = "lin-key";
    const shard = `org:${world}`;
    const U = `k1.${world}.u`;
    const W = { id: `k1.${world}.w`, email: "w@x.test", org: world };
    const e = "00000000000000010000000000000aa0";
    const first = await shardStub(shard).authInbox(shard, 1, [rowOf(1, "create", { id: U, email: "u1@x.test", org: world }, 1, 0), rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2, 1)], lineage(e));
    expect(first).toEqual({ mark: 2, key: `update:${U}:2:direct` });
    // The restored lineage (same epoch: the generation missed the restore): its row 2 is the delete, then W's row 3.
    const restored = [rowOf(2, "delete", { id: U }, 2, 1), rowOf(3, "create", W, 1, 2)];
    expect(await shardStub(shard).authInbox(shard, 1, restored, lineage(e))).toEqual({ refused: "rewound", epoch: e });
    expect((await sql(shard, `SELECT "pseq", "key" FROM "_ember_auth_inbox_hw" WHERE "source" = 1`))[0]).toEqual({ pseq: 2, key: `update:${U}:2:direct` });
    // The genuine row 2 again (a re-send) and row 3: recorded.
    expect(await shardStub(shard).authInbox(shard, 1, [rowOf(2, "update", { id: U, email: "u2@x.test", org: world }, 2, 1), rowOf(3, "create", W, 1, 2)], lineage(e))).toEqual({ mark: 3, key: `create:${W.id}:3:direct` });
  });

  it("a restore to a point before the shard's first epoch (an app shard holding its rows without one): the `first` epoch is announced with the shard's last row there, refused `rewound` below the mark, and the user goes back to the restored state", async () => {
    const world = "lin-pre";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    // The restore point, as a shard from before #396 has it: no epoch stored.
    const point = await bookmark(a);
    const meta = point.tables.get("_ember_replication_meta") ?? [];
    point.tables.set("_ember_replication_meta", meta.filter((r) => r.key !== "outbox_epoch" && r.key !== "outbox_announce"));
    await a.writeUser("update", { id: U, email: "u2@x.test" });
    await announced(a, shard);
    expect(await synced(shard, U)).toEqual({ uver: 2, deleted: 0 });
    // The app shard recorded those rows without an epoch (its sender's runtime was older).
    await sql(shard, `UPDATE "_ember_auth_inbox_hw" SET "epoch" = NULL WHERE "source" = 1`);
    await pitr(a, point);
    // No write after the restore: only the announcement can tell the app shard.
    await inDO(a, (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    await until(() => sql(shard, `SELECT "gen" FROM "_ember_auth_inbox_hw" WHERE "source" = 1`), (r) => r[0]?.gen === 1);
    await until(async () => [...(await sql(shard, `SELECT "sweep" FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL`)), ...(await sql(shard, `SELECT 1 FROM "_ember_auth_inbox"`))].length, (n) => n === 0);
    expect((await lineageOf(a))?.why).toBe("self-check");
    expect(await synced(shard, U)).toEqual({ uver: 1, deleted: 0 });
    expect(await heldEpoch(shard)).toBe((await lineageOf(a))!.epoch);
  });

  it("#396 re-check: a restore to before the shard's first row to an app shard holding it without an epoch or a key, then a write: the new row lands on the mark, which a null key cannot vouch for: refused `rewound`, never acknowledged unrecorded", async () => {
    const world = "lin-prew";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const W = `k1.${world}.w`;
    // The restore point: before the shard's first row to the app shard, as a shard from before #396 has it (no epoch).
    const point = await bookmark(a);
    const meta = point.tables.get("_ember_replication_meta") ?? [];
    point.tables.set("_ember_replication_meta", meta.filter((r) => r.key !== "outbox_epoch" && r.key !== "outbox_announce"));
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await announced(a, shard);
    // Row 1 recorded by an older runtime: no epoch, no key (the upgrade added the column empty).
    await sql(shard, `UPDATE "_ember_auth_inbox_hw" SET "epoch" = NULL, "key" = NULL WHERE "source" = 1`);
    expect(await sql(shard, `SELECT "pseq", "key" FROM "_ember_auth_inbox_hw" WHERE "source" = 1`)).toEqual([{ pseq: 1, key: null }]);
    await pitr(a, point);
    // The restored shard's next row to the app shard is numbered 1 again, on the mark, sent before any announcement.
    await a.writeUser("create", { id: W, email: "w@x.test", org: world });
    await settled(a, shard);
    await until(async () => [...(await sql(shard, `SELECT "sweep" FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL`)), ...(await sql(shard, `SELECT 1 FROM "_ember_auth_inbox"`))].length, (n) => n === 0);
    expect((await lineageOf(a))?.why).toBe("self-check");
    expect(await heldEpoch(shard)).toBe((await lineageOf(a))!.epoch);
    expect(await last(shard, W)).toBe(`create:${W}`);
    // U does not exist at the restore point: reconciled away.
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
  });

  it("#396 re-check: an announcement the app shard does not answer is retried, durably, until it does (no row would ever tell it otherwise)", async () => {
    const world = "lin-ann";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const e1 = await heldEpoch(shard);
    const point = await bookmark(a);
    // The app shard down for the announcement: every change of its mark aborts.
    await sql(shard, `CREATE TRIGGER "down" BEFORE UPDATE ON "_ember_auth_inbox_hw" BEGIN SELECT RAISE(ABORT, 'down'); END`);
    await pitr(a, point);
    // One turn, and what is owed before and after it, read in the same call: the shard's own alarm tries again 20 ms after a
    // failed try, so a read in a later call may already see one more.
    const turn = (due: boolean) =>
      inDO(a, async (i, st) => {
        await alarmOver(i);
        if (due) st.storage.sql.exec(`UPDATE _ember_auth_untold SET "at" = 0`);
        const before = owedIn(st);
        await (i as unknown as { alarm(): Promise<void> }).alarm();
        return { before, after: owedIn(st), alarm: await st.storage.getAlarm() };
      });
    const first = await turn(false);
    const e2 = (await lineageOf(a))!.epoch;
    expect(e2 > e1).toBe(true);
    expect(await heldEpoch(shard)).toBe(e1);
    expect(first.after).toEqual({ epoch: e2, cursor: null, untold: { [shard]: { tries: 1, at: expect.any(Number) } } });
    // Still down at the next try: one more, the backoff doubled; then it answers.
    const again = await turn(true);
    expect(again.after?.untold[shard]?.tries).toBe(again.before!.untold[shard]!.tries + 1);
    expect(again.alarm).not.toBeNull();
    await sql(shard, `DROP TRIGGER "down"`);
    await turn(true);
    await until(() => inDO(a, (_i, st) => owedIn(st)), (x) => x === null);
    expect(await heldEpoch(shard)).toBe(e2);
    expect((await lineageOf(a))!.epoch).toBe(e2);
  });

  it("#396 re-check: an app shard restored to a mark from before #396 no longer knows its lineage: the Auth shard's next lineage, `first` included, switches it, and a user that shard's own restore erased is reconciled away", async () => {
    const world = "lin-unk";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const V = `k1.${world}.v`;
    const noEpoch = (p: Snapshot) => p.tables.set("_ember_replication_meta", (p.tables.get("_ember_replication_meta") ?? []).filter((r) => r.key !== "outbox_epoch" && r.key !== "outbox_announce"));
    // The Auth shard's restore point: before U, from before #396 (no epoch stored).
    const authPoint = await bookmark(a);
    noEpoch(authPoint);
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await announced(a, shard);
    // As both sides were before #396: the app shard's mark with no epoch and no key, U with no source; no epoch stored.
    await sql(shard, `UPDATE "_ember_auth_inbox_hw" SET "epoch" = NULL, "key" = NULL WHERE "source" = 1`);
    await sql(shard, `UPDATE "_ember_auth_sync" SET "source" = NULL`);
    await inDO(a, (_i, st) => st.storage.sql.exec(`DELETE FROM _ember_replication_meta WHERE key IN ('outbox_epoch', 'outbox_announce')`));
    await evictDurableObject(a);
    // The app shard's bookmark, of that mark.
    const point = (await shardStub(shard).bookmarkNow(shard, "unk"))!;
    expect(point.inbox).toEqual({ 1: 1, e: { 1: null } });
    const saved = await inDO(shardStub(shard), (_i, st) => Object.fromEntries(INBOX_TABLES.map((t) => [t, st.storage.sql.exec(`SELECT * FROM "${t}"`).toArray()])));
    // The upgraded Auth shard's `first` epoch, announced: adopted with the mark kept.
    await inDO(a, (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    await until(() => heldEpoch(shard), (e) => e !== "null");
    expect((await lineageOf(a))?.why).toBe("first");
    // The Auth shard restored to before U: it mints `first` again; V reaches the app shard, which switches and drops U.
    await pitr(a, authPoint);
    await a.writeUser("create", { id: V, email: "v@x.test", org: world });
    await settled(a, shard);
    await until(() => synced(shard, U), (r) => r?.deleted === 1);
    expect((await lineageOf(a))?.why).toBe("first");
    // The app shard restored to its bookmark: U is back, its mark of no epoch, of a lineage no longer known here.
    const marks = await restoreTo(shard, point, (q) => {
      for (const t of INBOX_TABLES) {
        q.exec(`DELETE FROM "${t}"`);
        for (const r of saved[t]!) q.exec(`INSERT INTO "${t}" (${Object.keys(r).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
      }
    });
    expect(marks.filter((m) => m.source === 1).map((m) => m.epoch)).toEqual([""]);
    // The audit from 0 re-sends V under the Auth shard's `first` epoch: it switches the app shard, and U is reconciled.
    await until(() => synced(shard, V), (r) => r !== null);
    await until(async () => [...(await sql(shard, `SELECT "sweep" FROM "_ember_auth_inbox_hw" WHERE "sweep" IS NOT NULL`)), ...(await sql(shard, `SELECT 1 FROM "_ember_auth_inbox"`))].length, (n) => n === 0);
    expect(await synced(shard, U)).toMatchObject({ deleted: 1 });
    expect(await heldEpoch(shard)).toBe((await lineageOf(a))!.epoch);
  });

  it("M1: an app shard restored to a bookmark of an older lineage of an Auth shard is audited from 0: a user first sent after that shard's restore, numbered below the restored mark, reaches it", async () => {
    const world = "lin-m1";
    const shard = `org:${world}`;
    const a = auth(world, 1);
    const U = `k1.${world}.u`;
    const V = `k1.${world}.v`;
    await a.writeUser("create", { id: U, email: "u1@x.test", org: world });
    await settled(a, shard);
    const authPoint = await bookmark(a);
    for (const i of [2, 3, 4]) await a.writeUser("update", { id: U, email: `u${i}@x.test` });
    await settled(a, shard);
    const e1 = await heldEpoch(shard);
    // The app shard's bookmark: mark 4 of epoch e1, recorded with it.
    const point = (await shardStub(shard).bookmarkNow(shard, "m1"))!;
    expect(point.inbox).toEqual({ 1: 4, e: { 1: e1 } });
    const saved = await inDO(shardStub(shard), (_i, st) => Object.fromEntries(INBOX_TABLES.map((t) => [t, st.storage.sql.exec(`SELECT * FROM "${t}"`).toArray()])));
    // The Auth shard restored (a newer epoch), then V: its row 2 of the new numbering, below the app shard's old mark 4.
    await pitr(a, authPoint);
    await a.writeUser("create", { id: V, email: "v@x.test", org: world });
    await settled(a, shard);
    expect(await last(shard, V)).toBe(`create:${V}`);
    audits.length = 0;
    await restoreTo(shard, point, (q) => {
      for (const t of INBOX_TABLES) {
        q.exec(`DELETE FROM "${t}"`);
        for (const r of saved[t]!) q.exec(`INSERT INTO "${t}" (${Object.keys(r).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
      }
    });
    // The audit asked Auth shard 1 from the restored mark with its epoch: another lineage there, so from 0.
    await until(() => synced(shard, V), (r) => r !== null);
    expect(audits.filter((x) => x.k === 1 && x.target === shard)[0]).toEqual({ k: 1, target: shard, mark: 4, epoch: e1 });
    expect((await runs(shard)).filter((l) => l.endsWith(`:${V}`))).toEqual([`create:${V}`, `create:${V}`]);
  });
});

describe("#597: an answer that comes after the pass went on without its send (N = 2)", () => {
  beforeAll(() => setEmberConfig({ ...config, auth: { ...config.auth!, appSync } }));
  afterAll(() => setEmberConfig(config));
  afterEach(() => void vi.restoreAllMocks());
  type Call = { to: string; rows: number; epoch: string };
  /**
   * An Auth shard whose rows reached app shards x, y and z, all of it settled. `answer` stands in for one app shard's
   * delivery: it gets the call and what really delivers it.
   */
  const start = async (answer: (c: Call, real: () => Promise<unknown>) => Promise<unknown>) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const world = `late${crypto.randomUUID().slice(0, 6)}`;
    const a = auth(world, 1);
    const id = (o: string) => `k1.${world}.${o}`;
    const inbox = Shard.prototype.authInbox;
    const calls: Call[] = [];
    let on = false;
    vi.spyOn(Shard.prototype, "authInbox").mockImplementation(async function (this: Shard, ...p: Parameters<Shard["authInbox"]>) {
      const c = { to: p[0].slice(-1), rows: p[2].length, epoch: p[3]!.epoch };
      // An earlier test's Auth shard may still be sending what it is owed.
      if (!on || !p[0].startsWith(`org:${world}-`)) return inbox.apply(this, p);
      calls.push(c);
      return (await answer(c, () => inbox.apply(this, p) as Promise<unknown>)) as never;
    });
    const meta = (key: string) => inDO(a, (_i, st) => JSON.parse(String(st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = ?`, key).toArray()[0]?.value ?? "null")) as Record<string, unknown> | null);
    const owed = () => meta("outbox_announce");
    const epoch = async () => (await lineageOf(a))!.epoch;
    const write = (o: string, event: "create" | "update" = "update") => a.writeUser(event, { id: id(o), email: `${crypto.randomUUID()}@x.test`, org: `${world}-${o}` });
    const rowsTo = (o: string) => inDO(a, (_i, st) => Number(st.storage.sql.exec(`SELECT COUNT(*) AS n FROM _ember_outbox WHERE shard = ?`, `org:${world}-${o}`).one().n));
    for (const o of ["x", "y", "z"]) await write(o, "create");
    await until(() => a.outbox(), (r) => r.length === 0);
    await until(owed, (v) => v === null);
    /** The present epoch owed to every app shard again, and a pass now. */
    const announce = () =>
      inDO(a, async (_i, st) => {
        const { epoch } = JSON.parse(String(st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_epoch'`).one().value)) as { epoch: string };
        st.storage.sql.exec(`INSERT INTO _ember_replication_meta (key, value) VALUES ('outbox_announce', ?)`, JSON.stringify({ epoch, after: "", retry: {} }));
        await st.storage.setAlarm(Date.now());
      });
    on = true;
    return { a, world, calls, owed, epoch, write, rowsTo, announce };
  };
  /** What an app shard that holds a newer epoch answers (a restore of the Auth shard the generation missed). */
  const refusal = () => ({ refused: "stale_epoch", epoch: `${"0".repeat(8)}${(Date.now() + 5_000).toString(16).padStart(12, "0")}${"a".repeat(12)}` });

  it.each(["while a pass sends another app shard's row", "while a pass announces the epoch before it"])("a late refusal, %s: every app shard is told the newer epoch", async (when) => {
    const pages = when.includes("announces");
    let refuse = true;
    const w = await start(async (c, real) => {
      if (c.to === "x" && c.rows && refuse) {
        refuse = false;
        await sleep(1_500);
        return refusal();
      }
      // Healthy, and out when x answers: a row, or the page of the announcement the pass waits for.
      if (c.to === "y") await sleep(800);
      return real();
    });
    const e1 = await w.epoch();
    if (pages) await w.announce();
    await w.write("x");
    if (!pages) {
      await sleep(1_100); // the pass goes on without x after a second
      await w.write("y");
    }
    const e2 = await until(w.epoch, (e) => e !== e1);
    await until(w.owed, (v) => v === null);
    expect(w.calls.filter((c) => c.to === "z" && c.epoch === e2)).toEqual([{ to: "z", rows: 0, epoch: e2 }]);
  }, 40_000);

  it("a late answer to a send of the epoch before confirms nothing: its rows stay, for the newer one", async () => {
    let first = true;
    // (Held until the epoch has changed: a machine that is slow for a moment would get it within the epoch, which confirms.)
    let answer!: () => void;
    const changed = new Promise<void>((done) => (answer = done));
    const w = await start(async (c, real) => {
      if (c.to === "x" && c.rows && first) {
        first = false;
        const r = await real();
        await changed;
        return r;
      }
      return c.to === "z" && c.rows && c.epoch === e1 ? refusal() : real();
    });
    const e1 = await w.epoch();
    await w.write("x");
    await sleep(200);
    await w.write("z");
    await until(w.epoch, (e) => e !== e1);
    answer();
    await sleep(1_000); // x's answer is taken meanwhile
    expect(await w.rowsTo("x")).toBe(1);
    expect(await w.rowsTo("z")).toBe(0);
  }, 40_000);

  it("a late answer to an announcement: that app shard was told, and is not told again", async () => {
    const w = await start(async (c, real) => {
      if (c.to === "z") await sleep(1_300);
      return real();
    });
    await w.announce();
    await until(async () => w.calls.length, (n) => n === 3);
    await until(w.owed, (v) => v === null, 5_000);
    expect(w.calls.map((c) => c.to).sort()).toEqual(["x", "y", "z"]);
  }, 40_000);

  /**
   * An Auth shard that sent a row to each of `n` app shards more. Their calls go to `answer` and to no object; `pass` runs
   * the Auth shard's alarm, here alone, and says what is owed after it.
   */
  const many = async (n: number, answer: (target: string, epoch: string) => Promise<unknown>) => {
    const w = await start((_c, real) => real());
    // As long as a shard per user is called.
    const prefix = `org:${w.world}-${"m".repeat(22)}`;
    const target = (i: number) => prefix + String(i).padStart(5, "0");
    const inside = <T>(f: (i: { env: Record<string, unknown>; alarm(): Promise<void> }, st: DurableObjectState) => Promise<T>) =>
      inDO(w.a, async (i, st) => {
        const o = i as unknown as { env: Record<string, unknown>; alarm(): Promise<void> };
        const real = o.env;
        await st.storage.deleteAlarm();
        // Nor one that began before.
        await alarmOver(i);
        await st.storage.deleteAlarm();
        o.env = { ...real, SHARD: { idFromName: (name: string) => name, get: (name: string) => ({ authInbox: (_t: string, _s: number, _r: unknown[], l: { epoch: string }) => answer(name, l.epoch) }) } };
        try {
          return await f(o, st);
        } finally {
          o.env = real;
          await st.storage.deleteAlarm();
        }
      });
    await inside(async (_i, st) => {
      st.storage.sql.exec(`DELETE FROM "_ember_auth_user_sev"`);
      // (As @freecorps/ember-auth makes it.)
      st.storage.sql.exec(`CREATE INDEX IF NOT EXISTS "_ember_auth_user_sev_pseq" ON "_ember_auth_user_sev" ("target", "source", "pseq")`);
      st.storage.sql.exec(`INSERT INTO "_ember_auth_user_sev" ("userId", "target", "kind", "sev", "source", "pseq") WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i + 1 < ?) SELECT 'u' || i, ? || substr('0000' || i, -5), 'profile', NULL, 1, 1 FROM c`, n, prefix);
    });
    return { ...w, target, inside };
  };
  const OK = { mark: 1, key: null };

  it("40,000 app shards that all fail (#593): the alarm goes on, a pass reads what is due, and each is told once it answers", async () => {
    const N = 40_000;
    let down = true;
    const told = new Map<string, number>();
    const w = await many(N, async (t) => {
      if (down) throw new Error("down");
      told.set(t, (told.get(t) ?? 0) + 1);
      return OK;
    });
    await w.inside(async (i, st) => {
      const { sql } = st.storage;
      const { epoch } = JSON.parse(String(sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_epoch'`).one().value)) as { epoch: string };
      sql.exec(`INSERT INTO _ember_replication_meta (key, value) VALUES ('outbox_announce', ?)`, JSON.stringify({ epoch, after: "" }));
      const left = () => Number(sql.exec(`SELECT COUNT(*) AS n FROM _ember_auth_untold`).one().n);
      const cursor = () => (JSON.parse(String(sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_announce'`).toArray()[0]?.value ?? "{}")) as { cursor?: string | null }).cursor;
      // Not due again while the pages go on: what is due is tried first.
      for (let p = 0; p <= N / 50 && cursor() !== null; p++) {
        await i.alarm();
        sql.exec(`UPDATE _ember_auth_untold SET "at" = ? WHERE "queue" = 'outbox_announce' AND "at" < ?`, Date.now() + 3_600_000, Date.now() + 1_800_000);
      }
      expect([cursor(), left()]).toEqual([null, N]);
      // Cloudflare takes 2 MB in a row, and workerd here more: one value for all of them was 3 MB.
      expect(Number(sql.exec(`SELECT MAX(LENGTH(value)) AS n FROM _ember_replication_meta`).one().n)).toBeLessThan(1_000);
      expect(await st.storage.getAlarm()).not.toBeNull();
      down = false;
      // Due one after the other, and 50 a pass.
      sql.exec(`UPDATE _ember_auth_untold SET "at" = 0`);
      await i.alarm();
      expect([told.size, left()]).toEqual([50, N - 50]);
      for (let p = 0; p <= N / 50 && cursor() !== undefined; p++) await i.alarm();
      expect([told.size, Math.max(...told.values()), cursor()]).toEqual([N, 1, undefined]);
    });
  }, 120_000);

  it("what a runtime from before #593 still owed is taken over: its cursor, and its failed app shards with their tries", async () => {
    const seen: string[] = [];
    const w = await many(4, async (t) => (seen.push(t), t.endsWith("0") ? Promise.reject(new Error("down")) : OK));
    const owed = await w.inside(async (i, st) => {
      const { epoch } = JSON.parse(String(st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_epoch'`).one().value)) as { epoch: string };
      // Of an announcement before it, which that runtime knew nothing of.
      st.storage.sql.exec(`INSERT INTO _ember_auth_untold ("queue", "target", "tries", "at") VALUES ('outbox_announce', ?, 9, 0)`, w.target(1));
      const later = Date.now() + 3_600_000;
      st.storage.sql.exec(`INSERT INTO _ember_replication_meta (key, value) VALUES ('outbox_announce', ?)`, JSON.stringify({ epoch, after: w.target(1), retry: { [w.target(0)]: { tries: 3, at: 0 }, [w.target(1)]: { tries: 2, at: later } } }));
      await i.alarm();
      return { is: owedIn(st), epoch, later, raw: JSON.parse(String(st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_announce'`).one().value)) as unknown };
    });
    expect(seen.sort()).toEqual([w.target(0), w.target(2), w.target(3)]);
    expect(owed.is).toEqual({ epoch: owed.epoch, cursor: null, untold: { [w.target(0)]: { tries: 4, at: expect.any(Number) }, [w.target(1)]: { tries: 2, at: owed.later } } });
    // That runtime, back after a rollback, reads `after` and tells every app shard again: none is left out.
    expect(owed.raw).toEqual({ epoch: owed.epoch, after: "", cursor: null });
  });

  it("a mint replaces an announcement: nobody is left of the one before it", async () => {
    const w = await many(3, async () => OK);
    const before = (await lineageOf(w.a))!.epoch;
    await w.inside(async (_i, st) => {
      const { sql } = st.storage;
      sql.exec(`INSERT INTO _ember_replication_meta (key, value) VALUES ('outbox_announce', ?)`, JSON.stringify({ epoch: before, after: "", cursor: null }));
      sql.exec(`INSERT INTO _ember_auth_untold ("queue", "target", "tries", "at") VALUES ('outbox_announce', 'org:nobody', 1, ?1), ('session_announce', 'org:other', 1, ?1)`, Date.now() + 3_600_000);
      sql.exec(`UPDATE _ember_replication_meta SET value = json_set(value, '$.gen', 'before') WHERE key = 'outbox_epoch'`);
    });
    await evictDurableObject(w.a);
    await w.inside(async (i, st) => {
      await i.alarm();
      expect(st.storage.sql.exec(`SELECT "queue", "target" FROM _ember_auth_untold`).toArray()).toEqual([{ queue: "session_announce", target: "org:other" }]);
      expect(owedIn(st)).toBeNull();
    });
    expect(await lineageOf(w.a)).toMatchObject({ why: "generation", epoch: expect.not.stringMatching(before) as string });
  });

  /** The announcement of the epoch that the Auth shard has, as far as `cursor`, with these app shards tried once in vain. */
  const owe = (st: DurableObjectState, cursor: string | null, untold: Record<string, number>) => {
    const { epoch } = JSON.parse(String(st.storage.sql.exec(`SELECT value FROM _ember_replication_meta WHERE key = 'outbox_epoch'`).one().value)) as { epoch: string };
    st.storage.sql.exec(`INSERT INTO _ember_replication_meta (key, value) VALUES ('outbox_announce', ?)`, JSON.stringify({ epoch, after: "", cursor }));
    for (const [t, at] of Object.entries(untold)) st.storage.sql.exec(`INSERT INTO _ember_auth_untold ("queue", "target", "tries", "at") VALUES ('outbox_announce', ?, 1, ?)`, t, at);
  };

  it("a pass with nobody due writes nothing for the announcement, and comes back when somebody is", async () => {
    const calls: string[] = [];
    const w = await many(2, async (t) => (calls.push(t), OK));
    await w.inside(async (i, st) => {
      const at = Date.now() + 3_600_000;
      owe(st, null, { [w.target(0)]: at });
      for (const t of ["_ember_replication_meta", "_ember_auth_untold"]) for (const e of ["INSERT", "UPDATE", "DELETE"]) st.storage.sql.exec(`CREATE TRIGGER "no_${e}_${t}" BEFORE ${e} ON "${t}" BEGIN SELECT RAISE(ABORT, 'a write'); END`);
      await i.alarm();
      expect([calls, await st.storage.getAlarm()]).toEqual([[], at]);
    });
  });

  it("an app shard that answers while its pass waits for the next page was told: it is called once", async () => {
    const calls: string[] = [];
    const w = await many(2, async (t) => {
      calls.push(t);
      // The pass goes on after a second without the first, and waits for the second until 1.9 s.
      await sleep(t.endsWith("0") ? 1_300 : 900);
      return OK;
    });
    await w.inside(async (i, st) => {
      owe(st, w.target(0), { [w.target(0)]: 0 });
      await i.alarm();
      expect(owedIn(st)).toBeNull();
      expect(st.storage.sql.exec(`SELECT * FROM _ember_auth_untold`).toArray()).toEqual([]);
      await i.alarm();
    });
    expect(calls).toEqual([w.target(0), w.target(1)]);
  });

  it("a refused announcement: the newer epoch is minted before anybody is marked told", async () => {
    const w = await many(1, async (_t, epoch) => (epoch === first ? { refused: "rewound", epoch } : OK));
    const first = (await lineageOf(w.a))!.epoch;
    await w.inside(async (i, st) => {
      owe(st, "", {});
      const storage = st.storage as unknown as { getCurrentBookmark(): Promise<string> };
      const real = storage.getCurrentBookmark.bind(storage);
      const seen: unknown[] = [];
      // What an object finds at its next start if it dies here.
      storage.getCurrentBookmark = async () => (seen.push(owedIn(st)), real());
      await i.alarm();
      expect(seen).toEqual([{ epoch: first, cursor: "", untold: {} }]);
      const owed = owedIn(st);
      expect([owed?.cursor, owed!.epoch > first]).toEqual(["", true]);
      await i.alarm();
      expect(owedIn(st)).toBeNull();
    });
  });

  it("an announcement of another epoch than the queue's is dropped, with its app shards", async () => {
    let down = true;
    const w = await many(3, async () => (down ? Promise.reject(new Error("down")) : OK));
    await w.inside(async (i, st) => {
      const { sql } = st.storage;
      sql.exec(`UPDATE _ember_replication_meta SET value = json_set(value, '$.epoch', 'gone') WHERE key = 'outbox_epoch'`);
      sql.exec(`INSERT INTO _ember_replication_meta (key, value) VALUES ('outbox_announce', '{"epoch":"older","after":"","cursor":null}')`);
      sql.exec(`INSERT INTO _ember_auth_untold ("queue", "target", "tries", "at") VALUES ('outbox_announce', 'org:nobody', 1, 0), ('session_announce', 'org:other', 1, 0)`);
      await i.alarm();
      down = false;
      expect(sql.exec(`SELECT "queue", "target" FROM _ember_auth_untold`).toArray()).toEqual([{ queue: "session_announce", target: "org:other" }]);
      expect(owedIn(st)).toBeNull();
    });
  });

  it("120 app shards that never answer the announcement: 100 calls are out, no more", async () => {
    // A send lets go of its place after 10 s, which a slow machine takes for the passes below: here none ends before the test.
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number) => real(f, ms !== undefined && ms > 5_000 ? 60_000 : ms)) as typeof setTimeout);
    const w = await start(() => new Promise(() => {}));
    await inDO(w.a, (_i, st) => {
      for (let i = 0; i < 117; i++) st.storage.sql.exec(`INSERT INTO "_ember_auth_user_sev" ("userId", "target", "kind", "sev", "source", "pseq") VALUES (?, ?, 'profile', NULL, 1, 1)`, `u${i}`, `org:${w.world}-silent${i}`);
    });
    await w.announce();
    await until(async () => w.calls.length, (n) => n >= 100);
    await sleep(2_500); // two passes more, had there been room
    expect(w.calls.length).toBe(100);
  }, 40_000);

  it("with 9 MB of rows out that nobody answers, an announcement goes at once: it holds none", async () => {
    const w = await start((c, real) => (c.rows ? new Promise(() => {}) : real()));
    const ids = Array.from({ length: 6 }, (_, i) => `k1.${w.world}.big${i}`);
    for (const id of ids) await w.a.writeUser("create", { id, email: "x".repeat(1_500_000), org: `${w.world}-big` + id.slice(-1) });
    await until(async () => w.calls.filter((c) => c.rows).length, (n) => n === 6);
    await sleep(1_200); // left open
    await w.announce();
    const t0 = Date.now();
    await until(async () => w.calls.filter((c) => !c.rows).length, (n) => n >= 3, 6_000);
    expect(Date.now() - t0).toBeLessThan(3_000);
  }, 40_000);

  it("a late answer, while a pass waits for its announcements: what is behind the row goes at once, not when that pass meant to come back", async () => {
    const w = await start(async (c, real) => {
      if (c.to === "x" && c.rows === 1 && w.calls.filter((k) => k.to === "x" && k.rows).length === 1) await sleep(1_500);
      if (!c.rows) await sleep(900);
      return real();
    });
    await w.write("x");
    await until(async () => w.calls.length, (n) => n === 1);
    await w.write("x"); // behind the one that is out
    await sleep(1_100);
    await w.announce(); // its answers come after x's
    const t0 = Date.now();
    await until(() => w.rowsTo("x"), (n) => n === 0);
    expect(Date.now() - t0).toBeLessThan(4_000);
  }, 40_000);
});
