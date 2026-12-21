// #396 (docs/design/auth-sharding.md §5.2, "Residual, #396"): an Auth shard's outbox numbering (`seq`, the rows' `pseq`)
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
// On main at 314241b4 (#396's reproduction): the restored lineage's update and delete were acknowledged as duplicates
// and never applied (U stayed `update`, the later V never arrived); past the mark, the delete was dropped by its `uver`;
// after the rebuild, the update and the new user were acknowledged as duplicates. The control passed.
//
// Each Auth shard pair here is its own (`<world>:<k>`, ids `k<k>.<world>.<name>`), so a rewind touches no other test.
import { evictDurableObject, env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import { outboxDDL } from "../src/auth-sync-out.ts";
import type { Shard } from "../src/shard.ts";
import { api, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const auth = (world: string, k: number) => env.SYNC_AUTH.get(env.SYNC_AUTH.idFromName(`${world}:${k}`));
/** An id `k<k>.<world>.<name>` lives on Auth shard k of `world`. */
const homeOf = (id: string): [string, number] => {
  const m = /^k(\d)\.([^.]+)\./.exec(id);
  if (!m) throw new Error(`no home in ${id}`);
  return [m[2]!, Number(m[1])];
};
const authOf = (id: string) => auth(...homeOf(id));
const appSync: NonNullable<NonNullable<EmberConfig["auth"]>["appSync"]> = {
  shards: 2,
  row: async (_env, id) => (await authOf(id).appSyncRow(id)) as never,
  targets: (_env, id) => authOf(id).appSyncTargets(id),
  audit: async (_env, k, target, mark, cursor) => {
    throw new Error(`no audit expected here (Auth shard ${k}, ${target}, ${mark}, ${JSON.stringify(cursor)})`);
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
async function pitr(a: ReturnType<typeof auth>, point: Snapshot) {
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
  await platformGenerationMoved(a);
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

describe("#396: an Auth shard's outbox numbering or uver going backwards (N = 2)", () => {
  beforeAll(() => setEmberConfig({ ...config, auth: { ...config.auth!, appSync } }));
  afterAll(() => setEmberConfig(config));

  it.fails("(a) a PITR to before the user's update and delete: the restored lineage's update and delete apply on the app shard, and a later row delivers", async () => {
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

  it.fails("(a) the uver window: once the restored numbering passes the app shard's mark, the user's delete (a uver at or below the applied one) still applies", async () => {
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

  it.fails("(b) an empty old-format outbox rebuilt by ensureOutbox restarts AUTOINCREMENT: no app shard drops a row afterwards", async () => {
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
});
