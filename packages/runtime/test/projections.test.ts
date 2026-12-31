// Projections in the runtime (docs/design/projections.md §2, #249): the window and the alarm behind it, what a `map` that
// throws or ends the isolate costs, a bucket that does not answer, and what `ctx.directory.projection` gives. What the two
// sides decide is packages/server/test/projection.test.ts and the model (test/projection-model).
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineApp, defineProjection, defineSchema, defineTable, DIR_PROTOCOL, internalAction, makeId, mutation, partitionOf, v, type ActionCtx, ProjectionSource, type ProjectionCall, type ProjectionDefinition } from "@freecorps/ember-server";
import { ActionRunner, type ShardApi } from "../src/actions.ts";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import type { EmberConfig } from "../src/index.ts";
import { handleIndexAdmin } from "../src/index-admin.ts";
import { GIDX_LIMITS, type GidxOp, type ProjectionReadArgs } from "../src/index-bucket.ts";
import { shedUntil } from "../src/index-reader.ts";
import { DUE_IMPORT_HOLD_MS } from "../src/due.ts";
import { PROJECTION_SENDER, ProjectionSender } from "../src/projection-sender.ts";
import { Shard } from "../src/shard.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { gidxStub } from "../src/stubs.ts";
import { alarmOver, byHand, turnOf } from "./alarms.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

// The least that a layout has: every list asks each one.
const N = 16;
const L = { p: DIR_PROTOCOL, n: N, incarnation: "inc-1" };
const vars = env as unknown as { EMBER_GIDX: string | undefined };

const schema = defineSchema({ tables: { orders: defineTable({ amount: v.number() }).aggregate("total", { by: [], sum: ["amount"] }), notes: defineTable({ body: v.string() }) } });
type Db = { insert(t: string, d: unknown): string; delete(id: string): void; query(t: string): { collect(): Array<{ _id: string; amount: number }> }; aggregate(t: string, name: string): { get(key: unknown[]): { sum: { amount: number } } } };
/** Shards whose `map` throws, by the sum of their orders. */
let broken = (_sum: number): boolean => false;
/**
 * The runs so far of the test's own projections, by that sum. A list for each test, emptied and never replaced within one: what a
 * test that ran out of time left behind goes on writing to its own.
 */
let runs: number[] = [];
/** One projection a test: a bucket keeps what other tests sent. */
const projection = (name: string, o: { version?: number; debounceMs?: number; aggregate?: boolean } = {}) => {
  const mine = runs;
  return defineProjection(name, {
    from: ["orders" as never],
    shard: "org",
    version: o.version ?? 1,
    debounceMs: o.debounceMs ?? 1_000,
    value: v.object({ sum: v.number() }),
    orderBy: ["sum"],
    map: ({ db }) => {
      const d = db as unknown as Db;
      const sum = o.aggregate ? d.aggregate("orders", "total").get([]).sum.amount : d.query("orders").collect().reduce((n, r) => n + r.amount, 0);
      mine.push(sum);
      if (broken(sum)) throw new Error(`no sum of ${sum}`);
      return { sum };
    },
  });
};
const functions = {
  t: {
    put: mutation({ args: { amount: v.number() }, handler: (ctx, a) => (ctx as unknown as { db: Db }).db.insert("orders", a) }),
    clear: mutation({ args: {}, handler: (ctx) => void (ctx as unknown as { db: Db }).db.query("orders").collect().forEach((r) => (ctx as unknown as { db: Db }).db.delete(r._id)) }),
    note: mutation({ args: {}, handler: (ctx) => void (ctx as unknown as { db: Db }).db.insert("notes", { body: "x" }) }),
    read: internalAction({ args: { op: v.string(), a: v.any() }, handler: (ctx, { op, a }) => ((ctx as ActionCtx).directory.projection(current) as unknown as Record<string, (a: unknown) => Promise<unknown>>)[op]!(a) }),
  },
};
let current: ProjectionDefinition;
let app: EmberConfig;
const deploy = (p: ProjectionDefinition | null, build = 1, tables: object = schema) => {
  if (p) current = p;
  // `groupCommit`: as in an app that says nothing of it. The one of worker.ts holds each commit for 5 ms, most of what 1,000 take.
  app = { ...config, groupCommit: undefined, schema: tables, functions, triggers: undefined, app: defineApp({ projections: p ? [p] : [] }) } as unknown as EmberConfig;
  setEmberConfig(app);
  vars.EMBER_GIDX = JSON.stringify(p && build ? { [p.manifest.id]: build } : {});
};
const manage = async (b: number, ...ops: GidxOp[]) => {
  const r = await gidxStub(env as never, b).gidxManage({ ...L, b, ops });
  if (!r.ok) throw new Error(r.message);
  return r;
};
/** What the CLI does at a deploy: in every bucket. */
const ready = (build = 1) =>
  Promise.all(
    Array.from({ length: N }, async (_, b) => {
      const index = current.manifest.id;
      const { inc } = (await manage(b, { op: "announce", index, build, check: "", since: 0 })).answers[0] as { inc: string };
      expect((await manage(b, { op: "ready", index, build, inc, check: "" })).answers).toEqual([true]);
    }),
  );

type Inner = { alarm(i?: object): Promise<void>; driver: { transaction<T>(fn: () => T): T }; proj: { running: Promise<void> | null; restored(e: string): void; host: { sync(): Promise<void> } }; epoch: string; storedAlarm: number | null };
const inside = <T>(name: string, fn: (i: Inner, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(name), (i: Shard, s) => fn(i as unknown as Inner, s));
const state = (name: string) => inside(name, (_i, s) => s.storage.sql.exec("SELECT due, attempts, error, held, done, build FROM _ember_proj_state").toArray()[0]);
const run = async (name: string, fn = "put", args: object = { amount: 1 }) => {
  const r = await shardStub(name).mutation(name, `t:${fn}`, args, null);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
};
type Page = { rows: Array<{ shard: string; value: { sum: number }; at: number }>; cursor: string | null; complete: boolean; failing: number };
const read = async <R = Page>(op: string, a: unknown): Promise<R> => {
  const r = await new ActionRunner(app, env as never, (s) => shardStub(s) as unknown as ShardApi).run("t:read", { op, a }, "global:main", null, { internal: true });
  if (!r.ok) throw Object.assign(new Error(r.error.message), r.error);
  return r.value as unknown as R;
};
const sumOf = async (name: string) => (await read<{ row: { value: { sum: number } } | null }>("get", name)).row?.value.sum ?? null;
const until = <T>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 12_000, interval: 25 });
/**
 * What the shard has to send after its window, or after the backoff of a try that failed, is due now: the stored time is moved, and the platform runs the alarm.
 * On real time: the window in the first two tests here, the backoff in "a request without an answer …".
 */
const waitOver = (name: string) =>
  inside(name, async (_i, { storage }) => {
    const now = Date.now();
    if (storage.sql.exec("UPDATE _ember_proj_state SET due = ? WHERE due > ? RETURNING 1", now, now).toArray().length) await storage.setAlarm(now);
  });
const sentByItself = (name: string, sum: number | null) => until(async () => expect([await sumOf(name), (await state(name))!.due]).toEqual([sum, null]));
const sent = (name: string, sum: number | null) => until(async () => (await waitOver(name), expect([await sumOf(name), (await state(name))!.due]).toEqual([sum, null])));
const fresh = () => `org:${crypto.randomUUID().slice(0, 12)}`;
let names = 0;
const own = () => `p${names++}`;

type Receive = Shard["projReceive"];
/** Every request of a shard with its rows, seen or answered by the test instead. */
const network = (on: (a: Parameters<Receive>[0], pass: () => ReturnType<Receive>) => ReturnType<Receive>) => {
  const real = Shard.prototype.projReceive;
  return vi.spyOn(Shard.prototype, "projReceive").mockImplementation(function (this: Shard, a) {
    return on(a, () => real.call(this, a));
  });
};
const begin = async (org: string) => expect(await shardStub(org).importBegin(org, { tables: ["orders"] })).toMatchObject({ ok: true });
const batch = async (org: string, amount: number) => expect(await shardStub(org).importBatch(org, { table: "orders", docs: [{ _id: makeId("orders", 5, Math.random), _creationTime: 5, amount }] })).toMatchObject({ ok: true });
/** Every failure that a shard stores for the test's projection, in order. The next try takes the place of one soon after, before a slow test looks. */
const failures = () => {
  const seen: Array<[attempts: number, error: string]> = [];
  const proto = ProjectionSource.prototype as unknown as { save(id: string, s: { attempts: number; error: string | null }, epoch: string): void };
  const real = proto.save;
  vi.spyOn(proto, "save").mockImplementation(function (this: typeof proto, id, s, epoch) {
    real.call(this, id, s, epoch);
    if (id === current.manifest.id && s.error !== null && seen.at(-1)?.[0] !== s.attempts) seen.push([s.attempts, s.error]);
  });
  return seen;
};
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeEach(() => {
  dirTest.layout = `buckets:${N}:${L.incarnation}`;
  [runs, broken] = [[], () => false];
  deploy(projection(own()));
});
afterEach(() => {
  vi.restoreAllMocks();
  shedUntil.clear();
  dirTest.layout = dirTest.now = undefined;
  vars.EMBER_GIDX = undefined;
  setEmberConfig(config);
});

describe("from a commit to the list", () => {
  it("a row is there one window later; a burst is one run, one request and one alarm; an idle shard has no alarm for it, and no singleton is called", async () => {
    // Long against the pace of the calls: the burst has to fit in one window.
    deploy(projection(own(), { debounceMs: 3_000 }));
    await ready();
    const [a, b] = [fresh(), fresh()];
    await run(a);
    await run(b, "put", { amount: 50 });
    await Promise.all([sent(a, 1), sent(b, 50)]);
    const calls = vi.fn();
    network((x, pass) => (x.shard === a && calls(x.calls.length), pass()));
    runs.length = 0;
    const before = singletonTotals();
    const at = await inside(a, async (i) => {
      const alarms: Array<number | null> = [];
      for (let n = 0; n < 40; n++) {
        expect(await (i as unknown as Shard).mutation(a, "t:put", { amount: 1 }, null)).toMatchObject({ ok: true });
        alarms.push(i.storedAlarm);
      }
      return new Set(alarms).size;
    });
    expect(at).toBe(1);
    await sentByItself(a, 41);
    expect([runs, calls.mock.calls, singletonCallsBetween(before, singletonTotals())]).toEqual([[41], [[1]], []]);
    expect(await read("list", { orderBy: "sum", order: "desc" })).toMatchObject({ rows: [{ shard: b, value: { sum: 50 } }, { shard: a, value: { sum: 41 } }], cursor: null, complete: true });
    expect(await read("getMany", [a, b, fresh()])).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ shard: a })]), complete: true });
    // A table that it does not read leaves no mark.
    await run(a, "note", {});
    expect((await state(a))!.due).toBeNull();
    expect((await shardStub(a).inspect()).stats).toMatchObject({ guardReopened: 0 });
  });

  it("1,000 commits in one shard: at most one run and one request for each window (#249)", async () => {
    // Long against the pace of the calls (1 to 3 ms each), so that a run for each call would show.
    const window = 1_000;
    deploy(projection(own(), { debounceMs: window, aggregate: true }));
    await ready();
    const org = fresh();
    await run(org);
    await sent(org, 1);
    const calls = vi.fn();
    network((x, pass) => (x.shard === org && calls(), pass()));
    runs.length = 0;
    const [commits, ms] = await inside(org, async (i) => {
      const shard = i as unknown as Pick<Shard, "mutation"> & { version: number };
      const [from, version] = [Date.now(), shard.version];
      for (let n = 0; n < 1_000; n++) expect(await shard.mutation(org, "t:put", { amount: 1 }, null)).toMatchObject({ ok: true });
      return [shard.version - version, Date.now() - from];
    });
    await sentByItself(org, 1_001);
    expect(commits).toBe(1_000);
    // The commits take a few windows, more on a slow machine.
    const windows = 1 + Math.floor(ms / window);
    expect([runs.length <= windows, calls.mock.calls.length <= windows, runs.at(-1)]).toEqual([true, true, 1_001]);
  });

  it("a page goes on where the last one ended", async () => {
    const shards = Array.from({ length: 7 }, fresh);
    await Promise.all(shards.map((s, i) => run(s, "put", { amount: i })));
    await Promise.all(shards.map((s, i) => sent(s, i)));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const p: Page = await read("list", { orderBy: "sum", limit: 3, cursor });
      seen.push(...p.rows.map((r) => r.shard));
      cursor = p.cursor;
    } while (cursor !== null);
    expect(seen).toEqual(shards);
  });

  it("without a build in the env the shard keeps its mark and sends nothing, and the version with one sends it, also of a shard from before the projection", async () => {
    const [marked, old] = [fresh(), fresh()];
    deploy(null);
    await run(old, "put", { amount: 3 });
    deploy(current, 0);
    await run(marked);
    await sleep(1_300);
    expect([runs, (await state(marked))!.due]).toEqual([[], expect.any(Number)]);
    expect((await read("list", {})).complete).toBe(false);
    deploy(current);
    for (const s of [marked, old]) await evictDurableObject(shardStub(s));
    await run(marked, "note", {});
    await run(old, "note", {});
    await sent(marked, 1);
    await sent(old, 3);
  });

  it("a version without the projection, and then the same one with it: what was committed meanwhile is sent", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    const p = current;
    deploy(null);
    await evictDurableObject(shardStub(org));
    await run(org);
    deploy(p);
    await evictDurableObject(shardStub(org));
    await run(org, "note", {});
    await sent(org, 2);
  });

  it("an import: no `map` runs before its end, also over a restart, and then it reads the aggregates that the end built again", async () => {
    deploy(projection(own(), { aggregate: true }));
    await ready();
    const [had, empty, other] = [fresh(), fresh(), fresh()];
    await run(had);
    await sent(had, 1);
    await run(other);
    await sent(other, 1);
    for (const org of [had, empty]) {
      await begin(org);
      await batch(org, 40);
    }
    // One commit in a shard that is being imported waits with it.
    await run(had, "put", { amount: 2 });
    runs.length = 0;
    await sleep(1_500);
    for (const org of [had, empty]) await evictDurableObject(shardStub(org));
    await batch(had, 60);
    await sleep(1_500);
    expect([runs, await sumOf(had), await sumOf(empty)]).toEqual([[], 1, null]);
    // The alarm that is there is for the hold's end.
    expect(await inside(had, (i) => i.storedAlarm! - Date.now())).toBeGreaterThan(DUE_IMPORT_HOLD_MS / 2);
    const held = async () => (await shardStub(had).inspect()).projections.map((p) => "importUntil" in p);
    expect(await held()).toEqual([true]);
    quiet();
    for (const org of [had, empty]) expect(await shardStub(org).importFinish(org)).toMatchObject({ ok: true });
    await sent(had, 103);
    await sent(empty, 40);
    expect(await held()).toEqual([false]);
    expect(await inside(had, (_i, s) => s.storage.sql.exec("SELECT k FROM _ember_rt_meta WHERE k = 'projections_import_until'").toArray())).toEqual([]);
    expect(await read("list", {})).toMatchObject({ complete: true, failing: 0 });
  });

  it("an import that nobody ends holds them for 15 minutes after its last call, and its late end sends the right value", async () => {
    deploy(projection(own(), { aggregate: true }));
    const org = fresh();
    await run(org);
    await sent(org, 1);
    await begin(org);
    await batch(org, 100);
    await inside(org, (_i, s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'projections_import_until'", String(Date.now() - 1)));
    await evictDurableObject(shardStub(org));
    await inside(org, (i) => i.alarm());
    // As the shard's own queries see it: the rows are there, and the aggregate is not built.
    await sent(org, 1);
    quiet();
    expect(await shardStub(org).importFinish(org)).toMatchObject({ ok: true });
    await sent(org, 101);
  });

  it("an import that begins between two steps of a run stops it before `map`, and one that rolls back leaves neither mark nor alarm", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    let began = false;
    await inside(org, (i) => {
      const { host } = i.proj;
      const sync = host.sync;
      host.sync = async () => {
        host.sync = sync;
        await sync();
        began = (await (i as unknown as Shard).importBegin(org, { tables: ["orders"] })).ok;
      };
    });
    runs.length = 0;
    await run(org);
    await until(async () => (await waitOver(org), expect(began).toBe(true)));
    await sleep(300);
    expect([runs, await sumOf(org)]).toEqual([[], 1]);
    expect(await shardStub(org).importFinish(org)).toMatchObject({ ok: true });
    await sent(org, 2);
    const before = await state(org);
    const alarm = await inside(org, (i) => i.storedAlarm);
    expect(await shardStub(org).importBatch(org, { table: "orders", strict: true, docs: [{ _id: "none" }] })).toMatchObject({ ok: false });
    expect([await state(org), await inside(org, (i) => i.storedAlarm)]).toEqual([before, alarm]);
  });

  it("a request of an import's plan marks its rows, and no `map` sees them before the import's end (#223)", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    runs.length = 0;
    expect(await shardStub(org).importLoad(org, { plan: "p", number: 1, tables: [{ table: "orders", docs: [{ _id: makeId("orders", 5, Math.random), _creationTime: 5, amount: 100 }] }] })).toMatchObject({ ok: true, value: { state: "applied" } });
    await inside(org, (i) => i.alarm());
    expect([runs, await sumOf(org)]).toEqual([[], 1]);
    // Or before it is given up.
    await inside(org, (_i, s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'projections_import_until'", String(Date.now() - 1)));
    await evictDurableObject(shardStub(org));
    await inside(org, (i) => i.alarm());
    await until(async () => expect(runs.length).toBeGreaterThan(0));
    quiet();
    expect(await shardStub(org).importFinish(org)).toMatchObject({ ok: true });
    await sent(org, 101);
  });

  it("a migration marks its rows in its own transaction: a cut before the boot goes on loses nothing", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    const { held } = (await state(org))!;
    const p = current;
    deploy(p, 1, defineSchema({ tables: { orders: defineTable({ amount: v.number(), extra: v.optional(v.string()) }).aggregate("total", { by: [], sum: ["amount"] }), notes: defineTable({ body: v.string() }) } }));
    // What the boot does after the migration's transaction never happens.
    const cut = vi.spyOn(ProjectionSender.prototype, "boot").mockImplementation(() => undefined);
    await evictDurableObject(shardStub(org));
    expect((await state(org))!.done).toBe(0);
    expect(cut).toHaveBeenCalled();
    cut.mockRestore();
    await evictDurableObject(shardStub(org));
    await until(async () => expect(await state(org)).toMatchObject({ due: null, done: 1 }));
    expect((await state(org))!.held).not.toBe(held);
  });

  it("a restore sends the row again", async () => {
    const org = fresh();
    await run(org, "put", { amount: 10 });
    await sent(org, 10);
    const { held } = (await state(org))!;
    await inside(org, (i) => i.driver.transaction(() => i.proj.restored(i.epoch)));
    expect((await state(org))!.done).toBe(0);
    await run(org, "note", {});
    await inside(org, (i) => i.alarm());
    await sent(org, 10);
    expect((await state(org))!.held).not.toBe(held);
  });
});

describe("what goes wrong", () => {
  it("a tenant without a row whose `map` throws is told at the first failure: a list is not complete, and says of how many", async () => {
    await ready();
    const [org, other] = [fresh(), fresh()];
    quiet();
    broken = (sum) => sum === 7;
    await run(org, "put", { amount: 7 });
    await run(other);
    await sent(other, 1);
    await until(async () => (await waitOver(org), expect(await read("list", {})).toMatchObject({ rows: [{ shard: other }], complete: false, failing: 1 })));
    expect(await read("get", org)).toEqual({ row: null, complete: false, failing: true });
    expect(await read("get", other)).toMatchObject({ complete: true, failing: false });
    broken = () => false;
    await sent(org, 7);
    expect(await read("list", {})).toMatchObject({ complete: true, failing: 0 });
  });

  it("a tenant whose rows are deleted has no row, with `forget` at once, and no later build brings it back", async () => {
    await ready();
    const org = fresh();
    await run(org);
    await sent(org, 1);
    await run(org, "clear", {});
    await manage(partitionOf(org, N), { op: "forget", shard: org });
    expect(await read("get", org)).toEqual({ row: null, complete: true, failing: false });
    await sent(org, null);
    deploy(current, 2);
    await evictDurableObject(shardStub(org));
    await run(org, "note", {});
    await ready(2);
    expect(await state(org)).toMatchObject({ build: 2, done: 2, due: null });
    expect(await read("list", {})).toEqual({ rows: [], cursor: null, complete: true, failing: 0 });
  });

  it("a `map` that throws: writes go on, the row stays, its error and its tries are kept, and it is sent once `map` works again", async () => {
    const [org, log] = [fresh(), quiet()];
    await run(org);
    await sent(org, 1);
    broken = (sum) => sum === 2;
    const failed = failures();
    await run(org);
    await until(async () => (await waitOver(org), expect(failed.slice(0, 2)).toEqual([[1, "no sum of 2"], [2, "no sum of 2"]])));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`projection ${current.name}: map failed in ${org}: no sum of 2`)));
    expect(await sumOf(org)).toBe(1);
    await run(org);
    await sent(org, 3);
    expect(await state(org)).toMatchObject({ attempts: 0, error: null });
  });

  it("a request without an answer, and one that is shed, are tried again", async () => {
    const org = fresh();
    quiet();
    const failed = failures();
    let n = 0;
    network((a, pass) => {
      if (a.shard !== org || ++n > 2) return pass();
      return n === 1 ? Promise.reject(new Error("the network")) : Promise.resolve({ ok: false, code: "DirectoryBusy", reason: "upserts", message: "above", retryAfterMs: 500 });
    });
    await run(org);
    await sentByItself(org, 1);
    expect(failed).toEqual([[1, "Unavailable: the network"], [2, "DirectoryBusy: above"]]);
  });

  it("a request that hangs holds the alarm turn for a second only, with an alarm behind it, and the commits go on", async () => {
    const org = fresh();
    let answer = () => {};
    const hangs = new Promise<void>((r) => (answer = r));
    let n = 0;
    network(async (a, pass) => (a.shard === org && ++n === 1 && (await hangs), pass()));
    await run(org);
    await until(async () => (await waitOver(org), expect(n).toBe(1)));
    const t0 = Date.now();
    await until(async () => expect(await inside(org, (i) => (i.storedAlarm ?? 0) - Date.now())).toBeGreaterThan(PROJECTION_SENDER.fallbackMs - 8_000));
    expect(Date.now() - t0).toBeLessThan(PROJECTION_SENDER.waitMs + 2_000);
    await run(org);
    answer();
    await sent(org, 2);
  });

  it("a commit while a slow run goes on after its turn has its alarm at the end of its window, not behind the run", async () => {
    const org = fresh();
    const { waitMs } = PROJECTION_SENDER;
    deploy(projection(own(), { debounceMs: 10_000 }));
    await ready();
    // Not a shard's first call: that one is answered `held`, and the run then sends what came meanwhile by itself.
    await run(org);
    await sent(org, 1);
    let answer = () => {};
    const hangs = new Promise<void>((r) => (answer = r));
    let n = 0;
    network(async (a, pass) => (a.shard === org && ++n === 1 && (await hangs), pass()));
    PROJECTION_SENDER.waitMs = 0; // the turn does not wait for its run
    try {
      await run(org);
      await until(async () => (await waitOver(org), expect(n).toBe(1)));
      await inside(org, async (i, s) => {
        await alarmOver(i);
        const { running } = i.proj;
        expect(running).not.toBeNull();
        // The alarm behind the run, which the commit leaves where it is.
        expect(i.storedAlarm! - Date.now()).toBeGreaterThan(2 * current.manifest.debounceMs);
        expect(await (i as unknown as Shard).mutation(org, "t:put", { amount: 1 }, null)).toMatchObject({ ok: true });
        answer();
        await running;
        const { due } = s.storage.sql.exec<{ due: number }>("SELECT due FROM _ember_proj_state").one();
        expect(due).toBeGreaterThan(Date.now());
        expect(i.storedAlarm).toBeLessThanOrEqual(due + 1);
      });
      await sent(org, 3);
    } finally {
      PROJECTION_SENDER.waitMs = waitMs;
    }
  });

  it("the turn after a killed one runs no `map` and leaves an alarm; a restart that finds an overdue mark counts it before `map` runs", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    let seen: Awaited<ReturnType<typeof state>>;
    // The commit and the restarted object set its alarm to now: the two turns here, and none before them.
    await byHand(shardStub(org), async () => {
      await run(org);
      runs.length = 0;
      // As the platform leaves it when `map` ended the isolate: the mark is overdue, and no line of it says why.
      await inside(org, async (_i, s) => {
        await s.storage.deleteAlarm();
        s.storage.sql.exec("UPDATE _ember_proj_state SET due = ?", Date.now() - 60_000);
      });
      await evictDurableObject(shardStub(org));
      const alarm = await inside(org, async (i, s) => {
        await turnOf(i, s, { retryCount: 1, isRetry: true });
        const at = await s.storage.getAlarm();
        await s.storage.deleteAlarm();
        return at;
      });
      expect([runs, alarm]).toEqual([[], expect.any(Number)]);
      await inside(org, async (i, s) => {
        const { proj } = i as unknown as { proj: { host: { run(p: unknown): unknown } } };
        const real = proj.host.run;
        proj.host.run = (p) => ((seen ??= s.storage.sql.exec("SELECT due, attempts, error FROM _ember_proj_state").toArray()[0]), real(p));
        await turnOf(i, s, { retryCount: 0, isRetry: false });
      });
    });
    expect(seen!).toMatchObject({ attempts: 1, error: expect.stringContaining("restarted") });
    expect(Number(seen!.due)).toBeGreaterThan(Date.now() - 1_000);
    await sent(org, 2);
    expect(await state(org)).toMatchObject({ attempts: 0, error: null });
  });

  it("a `map` that ends the isolate has been counted before it ran, so that it goes last the next time", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    await byHand(shardStub(org), async () => {
      await run(org);
      await inside(org, async (_i, s) => {
        await s.storage.deleteAlarm();
        s.storage.sql.exec("UPDATE _ember_proj_state SET due = ?", Date.now() - 60_000);
      });
      await evictDurableObject(shardStub(org));
      let maps = 0;
      const dies = inside(org, async (i, s) => {
        (i as unknown as { proj: { host: { run(p: unknown): unknown } } }).proj.host.run = () => {
          maps++;
          s.abort("test: the isolate died in map");
          throw new Error("test: the isolate died in map");
        };
        await turnOf(i, s, { retryCount: 0, isRetry: false });
      });
      await expect(dies).rejects.toThrow();
      expect(maps).toBe(1);
      expect(await state(org)).toMatchObject({ attempts: 1, error: expect.stringContaining("restarted") });
      // Its backoff is over.
      await inside(org, async (i, s) => {
        s.storage.sql.exec("UPDATE _ember_proj_state SET due = ?", Date.now() - 1);
        await turnOf(i, s, { retryCount: 0, isRetry: false });
      });
    });
    await sent(org, 2);
  });

  it("a shard that does not know of an open layout keeps the mark, asks, and sends once it does", async () => {
    const org = fresh();
    await run(org);
    await sent(org, 1);
    await inside(org, (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_registered'"));
    await evictDurableObject(shardStub(org));
    await inside(org, (_i, s) => void s.storage.sql.exec("UPDATE _ember_proj_state SET due = 1, done = 0"));
    await run(org, "note", {});
    await until(async () => expect((await state(org))!.due).toBeNull());
  });
});

describe("what the CLI asks (admin API)", () => {
  type Answer = { done?: Record<string, number>; blocked?: string; check: null; indexes: unknown[]; projections: unknown[]; buckets: Array<{ b: number; busy: boolean; answers: Array<{ inc: string } & Record<string, unknown>> }>; error?: { code: string } };
  const post = async (path: string, body: unknown): Promise<Answer> => {
    const url = new URL(`http://ember/api/_ember/directory/${path}`);
    const json = (b: unknown, status = 200) => Response.json(b, { status });
    const r = await handleIndexAdmin(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, {
      env: env as never, manifest: schema.manifest, projections: app.app!.projections, json, refuseShard: async () => null,
      arm: (s) => shardStub(s).gidxArm(s), error: (status, code, message) => json({ ok: false, error: { code, message } }, status),
    });
    return (await r!.json()) as Answer;
  };
  const arm = async (shard: string) => (await post("arm", { shard })).done![current.manifest.id];
  const inspect = async (shard: string) => (await shardStub(shard).inspect()).projections;

  it("a build from its announcement to `ready`: idle shards send their row, those of another kind have none, and no secret is needed", async () => {
    const [org, empty, user, late] = [fresh(), fresh(), `user:${crypto.randomUUID()}`, fresh()];
    deploy(null);
    await run(org, "put", { amount: 4 });
    // It had rows, and has none.
    await run(empty), await run(empty, "clear", {});
    deploy(current, 7);
    const index = current.manifest.id;
    const { name } = current;
    const said = await post("buckets", { ops: [{ op: "announce", index, build: 7, since: 1, projection: true }] });
    expect(said).toMatchObject({ check: null, indexes: [], projections: [{ id: index, name, shard: "org", version: 1 }] });
    expect((await post("buckets", { ops: [{ op: "announce", index, build: 7, since: 1 }] })).error).toMatchObject({ code: "no_directory_secret" });
    for (const s of [org, empty]) await evictDurableObject(shardStub(s));
    expect(await arm(user)).toBe(7);
    for (const s of [org, empty]) await until(async () => expect(await arm(s)).toBe(7));
    expect((await read("list", {})).complete).toBe(false);
    const given = await post("buckets", { ops: [{ op: "ready", index, build: 7, incs: said.buckets.map((b) => b.answers[0]!.inc), projection: true }] });
    expect(given.buckets.map((b) => b.answers)).toEqual(Array(N).fill([true]));
    expect(await read("list", {})).toMatchObject({ rows: [{ shard: org, value: { sum: 4 } }], complete: true });
    expect([await inspect(org), await inspect(user)]).toEqual([[{ projection: name, version: 1, rows: true, build: 7, target: 7, due: null, attempts: 0, lastError: null, failing: false }], []]);
    // Done with the build, and with a row that waits for its window.
    await run(late);
    expect(await inspect(late)).toMatchObject([{ rows: true, build: 7, target: 7, due: expect.any(Number) }]);
  });

  it("names the shards whose `map` fails, and says when nothing knows a shard any more", async () => {
    quiet();
    await ready();
    const org = fresh();
    broken = () => true;
    await run(org);
    const b = partitionOf(org, N);
    const ask = async (op: object) => (await post("buckets", { from: b, limit: 1, ops: [op] })).buckets[0]!.answers[0];
    const [known, look] = [{ op: "known", shard: org }, { op: "inspect", index: current.manifest.id }];
    await until(async () => (await waitOver(org), expect(await ask(look)).toMatchObject({ build: 1, ready: 1, check: "", without: [org], failing: [] })));
    expect(await inspect(org)).toMatchObject([{ failing: true, attempts: expect.any(Number), lastError: "no sum of 1", rows: true }]);
    // Done with the build all the same: one tenant cannot keep it from its end.
    expect(await arm(org)).toBe(1);
    expect(await ask(known)).toBe(true);
    broken = () => false;
    await run(org, "clear", {});
    await until(async () => (await waitOver(org), expect(await ask(known)).toBe(false)));
    await run(org);
    await sent(org, 1);
    expect([await ask({ op: "forget", shard: org }), await ask(known), await ask({ op: "forget", shard: org })]).toEqual([true, false, false]);
    expect(await ask(look)).toMatchObject({ without: [], failing: [] });
  });

  it("a row of the `version` before, which a shard keeps while the new `map` fails, is no row for the one in service", async () => {
    quiet();
    await ready();
    const org = fresh();
    await run(org);
    await sent(org, 1);
    const index = current.manifest.id;
    const ask = async () => (await post("buckets", { from: partitionOf(org, N), limit: 1, ops: [{ op: "inspect", index }] })).buckets[0]!.answers[0];
    expect(await ask()).toMatchObject({ without: [], failing: [] });
    deploy(projection(current.manifest.name, { version: 2 }), 2);
    await ready(2);
    broken = () => true;
    await evictDurableObject(shardStub(org));
    await until(async () => expect(await arm(org)).toBe(2));
    expect(await ask()).toMatchObject({ ready: 2, without: [org], failing: [] });
    expect(await read("list", {})).toMatchObject({ rows: [], complete: false, failing: 1 });
  });
});

describe("the bucket", () => {
  const row = (shard: string, sum: number, was: string | null = null): ProjectionCall => ({ says: "value", proj: current.manifest.id, build: 1, version: 1, nonce: `a-${shard}`, was, v: sum + 1, value: { sum }, order: { sum: new Uint8Array([1, sum]) } });
  // The stub's own type of it is too deep for the compiler.
  const reads = (stub: unknown) => stub as { projRead(a: ProjectionReadArgs): Promise<{ ok: boolean }> };
  const bucketOf = (s: string) => partitionOf(s, N);
  const clear = (b: number) => runInDurableObject(gidxStub(env as never, b), (_i: Shard, s) => Number(s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_proj WHERE value <> 'null'").one().n));

  it("one from before the projections gets the tables, `forget` deletes a tenant's row at once, and the alarm what is removed", async () => {
    const [a, gone] = [fresh(), fresh()];
    const b = bucketOf(a);
    await manage(b, { op: "announce", index: "00000000000000b7", build: 1, check: "s", since: 0 });
    await runInDurableObject(gidxStub(env as never, b), (_i: Shard, s) => {
      for (const { name } of s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_ember\\_proj%' ESCAPE '\\'").toArray()) s.storage.sql.exec(`DROP TABLE "${String(name)}"`);
    });
    await evictDurableObject(gidxStub(env as never, b));
    const put = async (shard: string) => {
      const first = await gidxStub(env as never, b).projReceive({ ...L, b, shard, calls: [row(shard, 4)] });
      if (!first.ok) throw new Error(first.message);
      const [r] = first.replies as unknown as [{ why: string; nonce: string }];
      expect(r.why).toBe("held");
      expect(await gidxStub(env as never, b).projReceive({ ...L, b, shard, calls: [row(shard, 4, r.nonce)] })).toEqual({ ok: true, replies: [{ ok: true }] });
      return r.nonce;
    };
    const inc = await put(gone);
    await put(a);
    expect(await clear(b)).toBe(2);
    await manage(b, { op: "forget", shard: gone });
    expect(await clear(b)).toBe(1);
    expect(await gidxStub(env as never, b).projReceive({ ...L, b, shard: gone, calls: [row(gone, 9, inc)] })).toMatchObject({ ok: true, replies: [{ ok: false, why: "held" }] });
    expect((await manage(b, { op: "remove", index: current.manifest.id, upTo: 1 })).busy).toBe(true);
    await until(async () => expect([(await manage(b)).busy, await clear(b)]).toEqual([false, 0]));
  });

  it("sheds rows and reads above their own limits: lookups and deliveries of indexes go on, and a list that is shed fails as a whole", async () => {
    dirTest.now = () => 1_000_000;
    const a = fresh();
    const b = bucketOf(a);
    const at = gidxStub(env as never, b);
    // Each window begins with its first request.
    expect(await at.projReceive({ ...L, b, shard: a, calls: [] })).toMatchObject({ ok: true });
    expect(await reads(at).projRead({ ...L, b, q: { proj: "x", build: 1, version: 1, shards: [] } })).toMatchObject({ ok: true });
    await runInDurableObject(at, (i: Shard) => {
      const d = (i as unknown as { dir: Record<"upserts" | "reads", { charge(n: number): void }> }).dir;
      d.upserts.charge(GIDX_LIMITS.upserts * 50);
      d.reads.charge(GIDX_LIMITS.reads * 50);
    });
    expect(await at.projReceive({ ...L, b, shard: a, calls: [row(a, 1)] })).toMatchObject({ ok: false, code: "DirectoryBusy" });
    await expect(read("list", {})).rejects.toMatchObject({ code: "Unavailable", data: { reason: "directory", retryAfterMs: expect.any(Number) } });
    expect(await at.gidxLookup({ ...L, b, index: "x", dk: new Uint8Array(16), build: 1, check: "s" })).toMatchObject({ ok: true });
    expect(await at.gidxReceive({ ...L, b, calls: [] })).toMatchObject({ ok: true });
  });

  it("a read is charged by the rows it reads: a list for a `version` that is still being built passes those of the old one", async () => {
    dirTest.now = () => 2_000_000;
    await ready();
    const a = fresh();
    const b = bucketOf(a);
    const at = gidxStub(env as never, b);
    expect(await at.projReceive({ ...L, b, shard: a, calls: [row(a, 1)] })).toMatchObject({ ok: true });
    await runInDurableObject(at, (_i: Shard, s) => {
      const { ix } = s.storage.sql.exec("SELECT ix FROM _ember_gidx_indexes WHERE index_id = ?", current.manifest.id).one();
      s.storage.sql.exec(
        `WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM i WHERE x < 30000)
         INSERT INTO _ember_proj (ix, shard, nonce, v, build, version, value, ord, at, gone, failing) SELECT ?, 'org:old-' || x, 'a', 1, 1, 1, '{"sum":1}', '[]', 1, NULL, 0 FROM i`,
        ix!,
      );
    });
    const list = (version: number) => reads(at).projRead({ ...L, b, q: { proj: current.manifest.id, build: 1, version, order: null, desc: false, after: null, limit: 10 } });
    const taken = async (version: number, now: number) => {
      dirTest.now = () => now;
      for (let n = 0; ; n++) if (n === 300 || !(await list(version)).ok) return n;
    };
    // One unit each, and 30 more for the 30,000 rows.
    expect(await taken(1, 3_000_000)).toBe(GIDX_LIMITS.reads);
    expect(await taken(2, 4_000_000)).toBe(Math.ceil(GIDX_LIMITS.reads / 31));
  });

  it("the alarm deletes the rows of shards that a finished build did not find", async () => {
    await ready();
    const org = fresh();
    await run(org);
    await sent(org, 1);
    const b = bucketOf(org);
    const count = () => runInDurableObject(gidxStub(env as never, b), (_i: Shard, s) => Number(s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_proj WHERE shard = ?", org).one().n));
    expect(await count()).toBe(1);
    deploy(current, 2);
    await ready(2);
    await until(async () => expect(await count()).toBe(0));
  });

  it("another role refuses the calls", async () => {
    expect(await shardStub(fresh()).projReceive({ ...L, b: 0, shard: "org:a", calls: [] })).toMatchObject({ ok: false, code: "DirectoryRole" });
    expect(await reads(shardStub(fresh())).projRead({ ...L, b: 0, q: { proj: "x", build: 1, version: 1, shards: [] } })).toMatchObject({ ok: false, code: "DirectoryRole" });
  });
});

it("a read without a bucketed catalog says what is missing", async () => {
  dirTest.layout = undefined;
  await expect(read("list", {})).rejects.toMatchObject({ code: "DirectoryLayoutMissing" });
});
