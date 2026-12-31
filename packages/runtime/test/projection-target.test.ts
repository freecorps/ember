// A projection's named target in the runtime (docs/design/projections.md §2.1, #249 slice B4): the table of `global:main` over
// real Durable Objects, from a tenant's commit to a subscriber; and what a lost notice, a restart, a restore, a new version and
// an erase leave there. What the two sides decide is packages/server/test/projection-target.test.ts and the hop's model.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineApp, defineProjection, defineSchema, defineTable, DIR_PROTOCOL, HOP_NOTICE_MS, internalMutation, mutation, partitionOf, ProjectionTarget, query, v, withProjectionTables, type ProjectionDefinition } from "@freecorps/ember-server";
import { schemaSummary } from "../src/admin-data.ts";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import { handleIndexAdmin } from "../src/index-admin.ts";
import { createEmberWorker, type EmberConfig } from "../src/index.ts";
import { IndexBucket } from "../src/index-bucket.ts";
import { Shard } from "../src/shard.ts";
import { gidxStub } from "../src/stubs.ts";
import { accept, stop } from "./cut-turns.ts";
import { connect, hello, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 16;
const L = { p: DIR_PROTOCOL, n: N, incarnation: "inc-hop" };
const HUB = "global:main";
const vars = env as unknown as { EMBER_GIDX: string | undefined };

const schema = defineSchema({ tables: { orders: defineTable({ amount: v.number() }) } });
type Row = { _id: string; shard: string; sum: number };
type Db = { insert(t: string, d: unknown): string; delete(id: string): void; patch(id: string, d: unknown): void; query(t: string): { collect(): Array<{ _id: string; amount: number }>; withIndex(i: string): { order(o: "desc"): { collect(): Row[] } } } };
const dbOf = (ctx: unknown) => (ctx as { db: Db }).db;
/** One projection a test: a bucket and `global:main` keep what other tests sent. */
let current: ProjectionDefinition;
const table = () => `projection:${current.name}`;
const projection = (name: string, o: { version?: number; maxRows?: number; times?: number } = {}) =>
  defineProjection(name, {
    from: ["orders" as never],
    shard: "org",
    version: o.version ?? 1,
    debounceMs: 1_000,
    value: v.object({ sum: v.number() }),
    orderBy: ["sum"],
    to: "global:main",
    maxRows: o.maxRows ?? 100,
    map: ({ db }) => ({ sum: (db as unknown as Db).query("orders").collect().reduce((n, r) => n + r.amount, 0) * (o.times ?? 1) }),
  });
const functions = {
  t: {
    put: mutation({ args: { amount: v.number() }, handler: (ctx, a) => dbOf(ctx).insert("orders", a) }),
    clear: mutation({ args: {}, handler: (ctx) => dbOf(ctx).query("orders").collect().forEach((r) => dbOf(ctx).delete(r._id)) }),
    top: query({ args: {}, handler: (ctx) => dbOf(ctx).query(table()).withIndex("by_sum").order("desc").collect().map((r) => [r.shard, r.sum]) }),
    edit: internalMutation({ args: {}, handler: (ctx) => void dbOf(ctx).insert(table(), { shard: "org:x", sum: 1 }) }),
  },
};
const deploy = (p: ProjectionDefinition, build = 1, limits: { bytesWritten?: number } = {}) => {
  current = p;
  createEmberWorker({ ...config, schema, functions, triggers: undefined, app: defineApp({ projections: [p], limits }) } as unknown as EmberConfig);
  vars.EMBER_GIDX = JSON.stringify({ [p.manifest.id]: build });
};
/** The next call boots it with the version that is deployed. One that nobody called yet does that anyway. */
const restart = async (name = HUB) => {
  await shardStub(name).inspect();
  await evictDurableObject(shardStub(name));
};
/** The tenants of this test. */
const wrote = new Set<string>();
const run = async (name: string, fn = "put", args: object = { amount: 1 }) => {
  wrote.add(name);
  const r = await shardStub(name).mutation(name, `t:${fn}`, args, null);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
};
const top = async (name = HUB) => {
  const r = await shardStub(name).query(name, "t:top", {}, null);
  if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
  return r.value as unknown as Array<[string, number]>;
};
const until = <T>(fn: () => T | Promise<T>, timeout = 12_000) => vi.waitFor(fn, { timeout, interval: 50 });
const fresh = () => `org:${crypto.randomUUID().slice(0, 12)}`;
/** Shards of one bucket. */
const together = (n: number): string[] => {
  const b = partitionOf(fresh(), N);
  const out: string[] = [];
  while (out.length < n) {
    const s = fresh();
    if (partitionOf(s, N) === b) out.push(s);
  }
  return out;
};
const sql = <R = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...p: unknown[]) => runInDurableObject(stub, (_i, s) => s.storage.sql.exec(q, ...(p as never[])).toArray() as R[]);
const bucket = (b: number) => gidxStub(env as never, b) as unknown as DurableObjectStub;
/**
 * What a tenant of this test, or its bucket, has to send after a window (`debounceMs`, `HOP_NOTICE_MS`) or a wait after a failure is due now: the stored time is
 * moved, and the alarm set, which hides a product that never set it. So the product's own alarm fires, on real time, in the first test (the windows), in "a notice
 * that is lost comes again …" (the second notice) and in "a bucket that heard late …" (the first notice of a feed).
 */
const windowsOver = async () => {
  const now = Date.now();
  const move = (stub: DurableObjectStub, table: string, column: string) =>
    runInDurableObject(stub, async (_i, { storage }) => {
      if (!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", table).toArray().length) return;
      if (storage.sql.exec(`UPDATE ${table} SET ${column} = ? WHERE ${column} > ? RETURNING 1`, now, now).toArray().length) await storage.setAlarm(now);
    });
  await Promise.all([...wrote].map((name) => move(shardStub(name), "_ember_proj_state", "due")));
  await Promise.all([...new Set([...wrote].map((name) => partitionOf(name, N)))].map((b) => move(bucket(b), "_ember_proj_feed", "next_at")));
};
const soon = <T>(fn: () => T | Promise<T>) => until(async () => (await windowsOver(), fn()));
const showsByItself = (rows: Array<[string, number]>) => until(async () => expect(await top()).toEqual(rows));
const shows = (rows: Array<[string, number]>) => soon(async () => expect(await top()).toEqual(rows));
const status = async () => (await shardStub(HUB).inspect()).projectionTargets;
/** The first start of `global:main` has asked every bucket for this projection: from here on only a notice, or the check of a later start, brings it a row. */
const asked = async () => {
  await top();
  await until(async () => expect((await sql(shardStub(HUB), "SELECT full_by FROM _ember_proj_targets WHERE proj = ?", current.manifest.id))[0]?.full_by ?? null).not.toBeNull());
  // Each bucket has answered once. One may be asked a second time, which would bring a row that is there by then.
  await until(async () => expect(await runInDurableObject(shardStub(HUB), (i: Shard) => { const p = (i as unknown as { pulls: { running: number; pending: Set<unknown> } }).pulls; return p.running + p.pending.size; })).toBe(0));
};
/** `global:main` has said that it has what bucket `b` gave it: no notice is owed, and nobody asks again. */
const received = (b: number) => soon(async () => expect(await sql(bucket(b), "SELECT next_at FROM _ember_proj_feed WHERE proj = ?", current.manifest.id)).toEqual([{ next_at: null }]));
const quiet = (m: "warn" | "error") => vi.spyOn(console, m).mockImplementation(() => undefined);
const notices = (on: (projs: string[], pass: () => ReturnType<Shard["projNotice"]>, b: number) => ReturnType<Shard["projNotice"]>) => {
  const real = Shard.prototype.projNotice;
  return vi.spyOn(Shard.prototype, "projNotice").mockImplementation(function (this: Shard, a) {
    return on(a.projs, () => real.call(this, a), a.b);
  });
};
const admin = async (body: unknown) => {
  const url = new URL("http://ember/api/_ember/directory/buckets");
  const json = (b: unknown, s = 200) => Response.json(b, { status: s });
  const r = await handleIndexAdmin(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, {
    env: env as never, manifest: schema.manifest, projections: [current], json, refuseShard: async () => null,
    arm: (s) => shardStub(s).gidxArm(s), error: (st, code, message) => json({ ok: false, error: { code, message } }, st),
  });
  return (await r!.json()) as { buckets: Array<{ b: number; error?: string }>; projections: unknown[] };
};

let names = 0;
beforeEach(async () => {
  dirTest.layout = `buckets:${N}:${L.incarnation}:86400:born`;
  deploy(projection(`hop${names++}`));
  await restart();
});
afterEach(async () => {
  vi.restoreAllMocks();
  // A tenant that wakes late sends what it has under the projection deployed by then, the next test's: it has nothing any more.
  for (const name of wrote) await runInDurableObject(shardStub(name), (_i, s) => (s.storage.sql.exec("DELETE FROM orders"), s.storage.deleteAlarm()));
  wrote.clear();
  dirTest.layout = undefined;
  vars.EMBER_GIDX = undefined;
  setEmberConfig(config);
});

describe("the table of global:main", () => {
  it("has a tenant's row a moment after its commit, tells a subscriber, and lets go of a tenant without rows", async () => {
    const [a, b] = [fresh(), fresh()];
    expect(await top()).toEqual([]);
    const c = await connect(HUB);
    await hello(c);
    c.send({ t: "sub", qid: 1, fn: "t:top", args: {} });
    await run(a, "put", { amount: 5 });
    await run(b, "put", { amount: 9 });
    await showsByItself([[b, 9], [a, 5]]);
    await until(() => expect(c.raw.some((x) => x.includes(a) && x.includes(b))).toBe(true));
    await run(a, "put", { amount: 5 });
    await showsByItself([[a, 10], [b, 9]]);
    await run(b, "clear", {});
    await showsByItself([[a, 10]]);
    expect(await status()).toEqual([{ proj: current.manifest.id, rows: 1, maxRows: 100, short: false, waiting: 0, invalid: { n: 0, shards: [] }, failing: [], complete: true }]);
    expect((await shardStub(HUB).inspect()).stats).toMatchObject({ guardReopened: 0 });
    c.close();
  });

  it("is read in global:main alone, written by nobody else, and the data browser shows it there", async () => {
    const a = fresh();
    await run(a);
    await shows([[a, 1]]);
    await expect(top(a)).rejects.toMatchObject({ code: "WrongShard" });
    expect(await shardStub(HUB).mutation(HUB, "t:edit", {}, null, true)).toMatchObject({ ok: false, error: { code: "ReadOnlyTable" } });
    const names = async (s: string) => ((await shardStub(s).browse(s, null, null)) as unknown as { tables: Array<{ name: string }> }).tables.map((t) => t.name);
    expect([(await names(HUB)).includes(table()), (await names(a)).includes(table())]).toEqual([true, false]);
    expect(await shardStub(HUB).browse(HUB, table(), null)).toMatchObject({ ok: true, rows: [{ shard: a, sum: 1 }] });
    expect(await shardStub(a).browse(a, table(), null)).toMatchObject({ ok: false, error: { code: "not_found" } });
    // What the dashboard's schema says of it, and of a table of the app.
    const said = schemaSummary(withProjectionTables(schema, [current]).manifest).tables;
    expect(said.map((t) => [t.name, "readOnly" in t])).toEqual([["orders", false], [table(), true]]);
    const [{ _id }] = await sql<{ _id: string }>(shardStub(HUB), `SELECT _id FROM "${table()}"`) as [{ _id: string }];
    expect(await shardStub(HUB).mutation(HUB, "_ember:dataPatch", { table: table(), id: _id, fields: { sum: 2 } }, null, true)).toMatchObject({ ok: false });
    expect(await top()).toEqual([[a, 1]]);
  });

  it("a full table takes no new tenant, updates and deletes those it has, says so, and takes the one it left out once there is room", async () => {
    const warn = quiet("warn");
    deploy(projection(`full${names++}`, { maxRows: 2 }));
    await restart();
    const [a, b, c] = together(3) as [string, string, string];
    await run(a, "put", { amount: 1 });
    await run(b, "put", { amount: 2 });
    await shows([[b, 2], [a, 1]]);
    await Promise.all([run(c, "put", { amount: 3 }), run(a, "put", { amount: 9 })]);
    await shows([[a, 10], [b, 2]]);
    await until(async () => expect(await status()).toMatchObject([{ rows: 2, short: true }]));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${table()} is full: 1 row of index bucket`));
    // It looked for more a moment ago: room does not make it look again before its minute is over.
    await sql(shardStub(HUB), "UPDATE _ember_proj_targets SET refill_at = ?", Date.now() + 60_000);
    await run(b, "clear", {});
    await shows([[a, 10]]);
    await sleep(1_000);
    expect(await top()).toEqual([[a, 10]]);
    await sql(shardStub(HUB), "UPDATE _ember_proj_targets SET refill_at = 0");
    await restart();
    await shows([[a, 10], [c, 3]]);
    await until(async () => expect(await status()).toMatchObject([{ rows: 2, short: false }]));
  });

  it("another `version`: no row of the old one is read, and a rollback the same", async () => {
    const [a, name] = [fresh(), current.name];
    await run(a);
    await shows([[a, 1]]);
    for (const [version, times] of [[2, 100], [1, 1]] as const) {
      deploy(projection(name, { version, times }), version + 1);
      await restart();
      expect(await top()).toEqual([]);
      await sleep(HOP_NOTICE_MS + 500);
      // The bucket still has the row of the other version: it is none of this table's.
      expect(await top()).toEqual([]);
      await restart(a);
      await run(a, "put", { amount: 1 });
      const sum = (version === 2 ? 2 : 3) * times;
      await shows([[a, sum]]);
    }
  });
});

describe("what goes wrong", () => {
  it("a notice that is lost comes again, and a restart of global:main reads what it had not read", async () => {
    quiet("warn");
    const a = fresh();
    let lost = 0;
    const spy = notices((projs, pass) => (projs.includes(current.manifest.id) && lost++ < 1 ? Promise.reject(new Error("the network")) : pass()));
    await asked();
    await run(a);
    await showsByItself([[a, 1]]);
    expect(lost).toBeGreaterThan(1);
    // Nobody hears of the next one: the row is owed, and the check of the next late start is what asks, since it is this bucket's turn (#711).
    spy.mockImplementation(async () => { throw new Error("the network"); });
    await run(a);
    await until(async () => expect(await sql(bucket(partitionOf(a, N)), "SELECT shard FROM _ember_proj_news WHERE proj = ?", current.manifest.id)).toEqual([{ shard: a }]));
    const target = async () => (await sql(shardStub(HUB), "SELECT round_at > 0 AS asked, turn, full_by FROM _ember_proj_targets WHERE proj = ?", current.manifest.id))[0]!;
    // The first start asked them all, for this deploy. Now it is another bucket's turn: nobody asks this one.
    await until(async () => expect((await target()).full_by).not.toBeNull());
    const b = partitionOf(a, N);
    await sql(shardStub(HUB), "UPDATE _ember_proj_targets SET round_at = 0, turn = ? WHERE proj = ?", (b + 1) % N, current.manifest.id);
    await restart();
    await top();
    await until(async () => expect(await target()).toMatchObject({ asked: 1, turn: (b + 3) % N }));
    expect(await top()).toEqual([[a, 1]]);
    // And its own.
    await sql(shardStub(HUB), "UPDATE _ember_proj_targets SET round_at = 0, turn = ? WHERE proj = ?", b, current.manifest.id);
    await restart();
    await shows([[a, 2]]);
  });

  it("a bucket that does not answer is asked again, without another notice from it, and the others are not held", async () => {
    const error = quiet("error");
    quiet("warn");
    const a = fresh();
    let b = fresh();
    while (partitionOf(b, N) === partitionOf(a, N)) b = fresh();
    const real = Shard.prototype.projPull;
    // Until it was seen: two failures are over sooner than the other's row arrives on a slow machine.
    let [n, down] = [0, true];
    vi.spyOn(Shard.prototype, "projPull").mockImplementation(function (this: Shard, x) {
      return x.b === partitionOf(a, N) && (n++ < 2 || down) ? Promise.reject(new Error("the network")) : real.call(this, x);
    });
    notices((_projs, pass, from) => (from === partitionOf(a, N) && n > 0 ? Promise.reject(new Error("the network")) : pass()));
    await run(a);
    await run(b);
    await soon(async () => expect(await status()).toMatchObject([{ rows: 1, failing: [{ b: partitionOf(a, N), error: "the network" }], complete: false }]));
    down = false;
    await until(async () => expect((await top()).map(([s]) => s).sort()).toEqual([a, b].sort()));
    expect(await status()).toMatchObject([{ rows: 2, failing: [], complete: true }]);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/index bucket \d+ could not be read for projection:.*the network/));
  });

  it("a tenant's value of each kind gets there, and one that the table cannot take holds back no other tenant and makes no call", async () => {
    const error = quiet("error");
    // `0 * -1`: JSON has no name for it.
    deploy(projection(`neg${names++}`, { times: -1 }));
    await restart();
    await asked();
    const [a, b, c] = together(3) as [string, string, string];
    await run(a, "put", { amount: 0 });
    await run(b, "put", { amount: 5 });
    await soon(async () => expect(await status()).toMatchObject([{ rows: 2, complete: true }]));
    expect((await top()).map(([s, n]) => [s, Object.is(n, -0) ? "-0" : n])).toEqual([[a, "-0"], [b, -5]]);
    expect(error).not.toHaveBeenCalled();
    // What `map` gave is not what `value` says any more.
    await sql(bucket(partitionOf(a, N)), "UPDATE _ember_proj SET value = '{\"sum\":\"x\"}' WHERE shard = ?", a);
    await run(c, "put", { amount: 7 });
    await soon(async () => expect(await status()).toMatchObject([{ rows: 2, invalid: { n: 1, shards: [a] }, failing: [], complete: false }]));
    expect(await top()).toEqual([[b, -5], [c, -7]]);
    await received(partitionOf(a, N));
    const pulls = vi.spyOn(Shard.prototype, "projPull");
    const told = notices((_projs, pass) => pass());
    await sleep(2_500);
    expect([pulls.mock.calls.length, told.mock.calls.length]).toEqual([0, 0]);
  });

  it("a page that is over the app's limits blames no tenant: the status says `failing` with the limit's name until the app raises it", async () => {
    const error = quiet("error");
    const tenants = together(6);
    for (const s of tenants) await run(s);
    await soon(async () => expect(await status()).toMatchObject([{ rows: 6, complete: true }]));
    // It reads the bucket from the beginning, all six in one page.
    const anew = () => sql(shardStub(HUB), "DELETE FROM _ember_proj_targets");
    await anew();
    deploy(current, 1, { bytesWritten: 100 });
    await restart();
    const b = partitionOf(tenants[0]!, N);
    await until(async () => expect(await status()).toMatchObject([{ rows: 0, invalid: { n: 0, shards: [] }, failing: [{ b, error: expect.stringMatching(/^TooManyBytesWritten: .*limit 100/) }], complete: false }]));
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/TooManyBytesWritten/));
    expect(error).not.toHaveBeenCalledWith(expect.stringMatching(/cannot take the row/));
    deploy(current);
    await restart();
    await until(async () => expect(await status()).toMatchObject([{ rows: 6, failing: [], complete: true }]));
  });

  it("a bucket that heard late that the `global:main` before has no table goes on for the one that has", async () => {
    quiet("warn");
    const a = fresh();
    const b = partitionOf(a, N);
    let answer!: () => void;
    const late = new Promise<void>((r) => (answer = r));
    let went = 0;
    notices(async (projs, pass) => {
      if (!projs.includes(current.manifest.id) || went++) return pass();
      await late;
      return { ok: true, follows: [] };
    });
    const heard = vi.spyOn(IndexBucket.prototype, "unfollowed");
    await run(a);
    // On real time: a feed that begins sets the bucket's alarm itself.
    await until(() => expect(went).toBe(1));
    // The next one starts meanwhile, and reads the bucket by itself.
    await shows([[a, 1]]);
    await run(a);
    await until(async () => expect(await sql(bucket(b), "SELECT shard FROM _ember_proj_news WHERE proj = ?", current.manifest.id)).toEqual([{ shard: a }]));
    answer();
    // Before the row: another check may bring that too.
    await until(() => expect(heard.mock.calls.some(([given]) => given.some((x) => x.proj === current.manifest.id))).toBe(true));
    await shows([[a, 2]]);
  });

  it("a bucket from before the feed's triggers gets them, and what it had written then is read", async () => {
    const a = fresh();
    const b = partitionOf(a, N);
    await run(a);
    await shows([[a, 1]]);
    await sql(bucket(b), "DROP TRIGGER _ember_proj_set");
    await evictDurableObject(bucket(b));
    await run(a);
    await shows([[a, 2]]);
    await received(b);
    // An earlier version writes the row, and no time for the notice. The next boot finds it.
    // Looked at in the turn that writes it: any later turn of the bucket may find it too.
    const owed = await runInDurableObject(bucket(b), (_i, { storage }) => {
      storage.sql.exec("UPDATE _ember_proj SET value = '{\"sum\":9}' WHERE shard = ?", a);
      return storage.sql.exec("SELECT next_at FROM _ember_proj_feed WHERE proj = ?", current.manifest.id).toArray();
    });
    expect(owed).toEqual([{ next_at: null }]);
    await evictDurableObject(bucket(b));
    expect(await gidxStub(env as never, b).gidxManage({ ...L, b, ops: [] })).toMatchObject({ ok: true });
    await shows([[a, 9]]);
  });

  it("a restore of global:main shows nobody who was erased since: from its first start in this isolate, and after the restore's own transaction", async () => {
    const [a, gone] = [fresh(), fresh()];
    await run(a);
    await run(gone, "put", { amount: 7 });
    await shows([[gone, 7], [a, 1]]);
    const old = await sql(shardStub(HUB), `SELECT * FROM "${table()}" WHERE shard = ?`, gone);
    await run(gone, "clear", {});
    await shows([[a, 1]]);
    await runInDurableObject(shardStub(HUB), (_i, s) => void ((s.storage as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "undo"));
    const mark = (await shardStub(HUB).bookmarks(HUB))[0]!.bookmark;
    const p = await shardStub(HUB).restorePrepare(HUB, mark, "t");
    // What a restore to before the erase leaves.
    const cols = Object.keys(old[0]!);
    await sql(shardStub(HUB), "DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'");
    const back = () => sql(shardStub(HUB), `INSERT OR REPLACE INTO "${table()}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(old[0]!));
    // Each start before the restore is finished: the caller can be gone, and the object can start more than once.
    for (let i = 0; i < 2; i++) {
      await back();
      await restart();
      expect((await top()).map(([s]) => s)).not.toContain(gone);
    }
    // One that this isolate knows nothing of (it began in another one) is emptied by the restore's own transaction.
    await back();
    await shardStub(HUB).restoreFinish(HUB, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: mark, label: "t" });
    expect((await top()).map(([s]) => s)).not.toContain(gone);
    await shows([[a, 1]]);
    await until(async () => expect(await status()).toMatchObject([{ rows: 1, complete: true }]));
    // It is over: the next start keeps the table.
    await restart();
    expect(await top()).toEqual([[a, 1]]);
  });

  it("a restore whose last commit the platform refuses is not over: the next start in this isolate empties the table again", async () => {
    const [a, gone] = [fresh(), fresh()];
    await run(a);
    await run(gone, "put", { amount: 7 });
    await shows([[gone, 7], [a, 1]]);
    const old = await sql(shardStub(HUB), `SELECT * FROM "${table()}" WHERE shard = ?`, gone);
    await run(gone, "clear", {});
    await shows([[a, 1]]);
    await runInDurableObject(shardStub(HUB), (_i, s) => void ((s.storage as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "undo"));
    const mark = (await shardStub(HUB).bookmarks(HUB))[0]!.bookmark;
    const p = await shardStub(HUB).restorePrepare(HUB, mark, "t");
    await sql(shardStub(HUB), "DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'");
    await restart();
    // What a restore to before the erase leaves.
    const cols = Object.keys(old[0]!);
    await sql(shardStub(HUB), `INSERT OR REPLACE INTO "${table()}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(old[0]!));
    const finish = { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: mark, label: "t" };
    const refused = runInDurableObject(shardStub(HUB), async (i: Shard, s) => {
      await s.storage.sync();
      // Best effort in `restoreFinish`. Waiting for one lets the emptied tables become durable first, and here they are what is refused.
      (s.storage as { getCurrentBookmark: () => Promise<string> }).getCurrentBookmark = () => Promise.reject(new Error("test: no bookmark"));
      const x = i as unknown as { kickOutbox(): void; driver: { guard: { beforeCommit: () => void } } };
      const kick = x.kickOutbox.bind(i);
      // The emptied tables, and then the transaction that says that the restore is done, which stays open: all of it is undone.
      x.kickOutbox = () => (kick(), void (x.driver.guard.beforeCommit = () => undefined));
      await i.restoreFinish(HUB, finish);
    });
    await expect(refused).rejects.toThrow();
    expect((await top()).map(([s]) => s)).not.toContain(gone);
    await shardStub(HUB).restoreFinish(HUB, finish);
    await shows([[a, 1]]);
  });

  it("the accepted data of a transaction that left only one of the tables of what is known of the buckets: all are there again, and the rows", async () => {
    const a = fresh();
    await run(a);
    await shows([[a, 1]]);
    await stop(HUB);
    for (const q of ["DROP TABLE _ember_proj_lanes", "DROP TABLE _ember_proj_invalid", "DELETE FROM _ember_proj_targets"]) await sql(shardStub(HUB), q);
    let made: unknown;
    expect(await accept(HUB, HUB, (s) => void (made = s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_proj_*' AND type = 'table' ORDER BY name").toArray().map((r) => r.name)))).toMatchObject({ ok: true });
    expect(made).toEqual(expect.arrayContaining(["_ember_proj_invalid", "_ember_proj_lanes", "_ember_proj_targets"]));
    await until(async () => expect(await status()).toMatchObject([{ rows: 1, complete: true }]));
    await run(a);
    await shows([[a, 2]]);
  });

  it("a table that cannot be opened does not end the alarm of global:main: it is armed again, a little later each time, and goes on when it can", async () => {
    const a = fresh();
    await run(a);
    await shows([[a, 1]]);
    const error = quiet("error");
    await restart();
    const broken = vi.spyOn(ProjectionTarget.prototype, "open").mockImplementation(() => { throw new Error("no such table"); });
    const told = () => error.mock.calls.filter(([m]) => /tables of the projections could not be brought/.test(String(m))).length;
    const started = Date.now();
    expect(await top()).toEqual([[a, 1]]);
    await until(() => expect(told()).toBe(2));
    // Not at once, over and over.
    expect(Date.now() - started).toBeGreaterThan(700);
    await until(async () => expect(await runInDurableObject(shardStub(HUB), (_i, s) => s.storage.getAlarm())).toBeGreaterThan(Date.now()));
    broken.mockRestore();
    await until(async () => expect(await status()).toMatchObject([{ rows: 1, complete: true }]));
    await run(a);
    await shows([[a, 2]]);
  });

  it("a restore that never applied empties the table once and no more", async () => {
    const a = fresh();
    await run(a);
    await shows([[a, 1]]);
    await runInDurableObject(shardStub(HUB), (_i, s) => void ((s.storage as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "undo"));
    const mark = (await shardStub(HUB).bookmarks(HUB))[0]!.bookmark;
    const p = await shardStub(HUB).restorePrepare(HUB, mark, "t");
    await restart();
    const finish = () => runInDurableObject(shardStub(HUB), (i: Shard) => i.restoreFinish(HUB, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: mark, label: "t" }).then(() => "done", (e: Error) => e.message));
    expect(await finish()).toContain("restore_not_scheduled");
    await until(async () => expect(await status()).toMatchObject([{ rows: 1, complete: true }]));
    await restart();
    expect(await top()).toEqual([[a, 1]]);
  });

  it("`forget` answers once the table has let go of the tenant, and says which bucket is not done when global:main cannot be asked", async () => {
    const a = fresh();
    const b = partitionOf(a, N);
    await run(a);
    await shows([[a, 1]]);
    // No notice: what removes the row is the operator's own question.
    notices(async () => { throw new Error("the network"); });
    quiet("warn");
    const erase = vi.spyOn(Shard.prototype, "projErase").mockRejectedValueOnce(new Error("the network"));
    const forget = () => admin({ ops: [{ op: "forget", shard: a }] });
    const first = await forget();
    expect(first.buckets.filter((x) => x.error)).toEqual([{ b, error: expect.stringMatching(/the network|global:main may still have rows/) }]);
    expect(first.projections).toMatchObject([{ to: "global:main", maxRows: 100 }]);
    expect(erase).toHaveBeenCalledTimes(1);
    expect((await forget()).buckets.filter((x) => x.error)).toEqual([]);
    expect(await top()).toEqual([]);
  });
});
