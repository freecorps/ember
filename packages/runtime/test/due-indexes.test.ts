// Due indexes in a real shard (#247, docs/design/due-indexes.md §4, §5, §14): the alarm turn that delivers a table's due
// rows to their handler. Everything runs on the platform's own alarms (nothing calls `alarm()` by hand), and a crash is
// a real one: `ctx.abort()` in the batch's transaction. Local workerd then does what R20 measured on Cloudflare
// (docs/spikes/remote/due-alarm-r20.md): every write since the last `sync()` is lost, an alarm that was synced fires at
// its own time as a fresh invocation, and with none synced the platform retries (`isRetry`). The `due` Vitest project
// builds with `__EMBER_DUE_TEST__`, which only turns the seams of `dueTest` (src/due.ts) on.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  action,
  anyComponents as components,
  componentBuilders,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  defineTriggers,
  dueArgs,
  DUE_DDL,
  DUE_PARKED_MAX,
  EmberError,
  internalMutation,
  makeId,
  mutation,
  query,
  unsafeRef,
  v,
  type MutationCtx,
} from "@freecorps/ember-server";
import { alarmTime } from "../src/alarm-time.ts";
import { setEmberConfig } from "../src/config.ts";
import { DUE_BATCHES_PER_TURN, DUE_IMPORT_HOLD_MS, DUE_NEXT_LINE_MS, DUE_TEST_FLAG, dueFallbackMs, dueTest, type DueInspection, type DueListed, type DueParkedPage } from "../src/due.ts";
import { createEmberWorker, Shard, type EmberConfig } from "../src/index.ts";
import { byHand } from "./alarms.ts";
import { catalogued, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

// ------------------------------------------------------------------ the app under test

type Row = Record<string, unknown> & { _id: string };
type Db = {
  insert(table: string, doc: Record<string, unknown>): string;
  get(id: string): Row | null;
  patch(id: string, fields: Record<string, unknown>): void;
  delete(id: string): void;
  query(table: string): { collect(): Row[] };
};
type Ctx = { db: Db; scheduler: { runAfter(ms: number, fn: unknown, args: unknown): string; cancel(id: string): boolean }; runQuery(fn: unknown, args: unknown): unknown; runMutation(fn: unknown, args: unknown): unknown };
/** The handlers' context without a generated data model: tables by name. */
const app = (ctx: unknown) => ctx as Ctx;
/** `ctx.authCommands.user.update` (#235): renames the user `id`. */
const rename = (ctx: unknown, id: string) => (ctx as MutationCtx).authCommands.user.update([{ field: "id", value: id }], { name: "renamed" });
type Handler = (ctx: Ctx, ids: string[], now: number) => unknown;

/** One delivery, or a client mutation's mark: what the tests read back, in order. */
type Call = { fn: string; ids: string[]; now: number };
const calls: Call[] = [];
/** The handlers' behaviour (same isolate as the shards); without one, a handler takes its rows out of the binding. */
const on: Record<string, Handler | undefined> = {};
/** Takes the ids out of the list the shard gave, for the handler of a test that does. */
let empties = false;

/** Out of the binding: the due field (or the table's `where` field) no longer matches. */
const take: Record<string, Handler> = {
  sessions: (ctx, ids) => ids.forEach((id) => ctx.db.patch(id, { expiresAt: null })),
  tasks: (ctx, ids) => ids.forEach((id) => ctx.db.patch(id, { state: "queued" })),
  solo: (ctx, ids) => ids.forEach((id) => ctx.db.patch(id, { at: null })),
  coal: (ctx, ids) => ids.forEach((id) => ctx.db.delete(id)),
  many: (ctx, ids) => ids.forEach((id) => ctx.db.delete(id)),
};
const dueHandler = (table: string, fn = table) =>
  internalMutation({
    args: dueArgs(table),
    handler: (ctx, a) => {
      const ids = empties ? (a.ids as string[]).splice(0) : ([...a.ids] as string[]);
      calls.push({ fn, ids: [...ids], now: a.now });
      return (on[fn] ?? take[table]!)(app(ctx), ids, a.now) as null;
    },
  });
const ref = (name: string) => unsafeRef<"mutation">(name);
const MANY = Array.from({ length: DUE_BATCHES_PER_TURN + 1 }, (_, i) => `f${i}`);

const expiry = { expiresAt: v.optional(v.union(v.number(), v.null())), note: v.optional(v.string()) };
const nullable = { at: v.union(v.number(), v.null()), note: v.optional(v.string()) };
const plain = { n: v.number() };
const sessionsTable = () => defineTable(expiry).index("by_expiresAt", ["expiresAt"]);
let manyTable = defineTable(Object.fromEntries(MANY.map((f) => [f, v.optional(v.number())])));
for (const f of MANY) manyTable = manyTable.index(`by_${f}`, [f]).due(f, ref("t:many")) as unknown as typeof manyTable;
const tables = {
  plain: defineTable(plain),
  sessions: sessionsTable().due("expiresAt", ref("t:sessions")),
  tasks: defineTable({ state: v.union(v.literal("queued"), v.literal("leased")), at: v.number(), note: v.optional(v.string()) })
    .index("by_state_at", ["state", "at"])
    .due("at", ref("t:tasks"), { where: { state: "leased" }, batch: 8 }),
  /** Parks on its second charge: the crash tests wait for real fallbacks (2 s, 4 s). */
  solo: defineTable(nullable).index("by_at", ["at"]).due("at", ref("t:solo"), { batch: 8, maxAttempts: 2 }),
  coal: defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", ref("t:coal"), { coalesceMs: 500 }),
  many: manyTable,
};

// A component with a due table of its own (§7.3).
const boxSchema = defineSchema({ tables: { items: defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", ref("lib:sweep")) } });
const bc = componentBuilders<typeof boxSchema, Record<string, never>>();
const box = defineComponent({
  name: "box",
  schema: boxSchema,
  functions: {
    lib: {
      add: bc.mutation({ args: { at: v.number() }, handler: (ctx, a) => ctx.db.insert("items", a) }),
      count: bc.query({ args: {}, handler: (ctx) => ctx.db.query("items").collect().length }),
      sweep: bc.internalMutation({
        args: dueArgs("items"),
        handler: (ctx, a) => {
          calls.push({ fn: "box", ids: [...a.ids], now: a.now });
          for (const id of a.ids) ctx.db.delete(id);
          return null;
        },
      }),
    },
  },
});

const functions = {
  t: {
    put: mutation({ args: { table: v.string(), docs: v.array(v.any()) }, handler: (ctx, a) => a.docs.map((d) => app(ctx).db.insert(a.table, d as Record<string, unknown>)) }),
    patch: mutation({ args: { id: v.string(), fields: v.any() }, handler: (ctx, a) => app(ctx).db.patch(a.id, a.fields as Record<string, unknown>) }),
    del: mutation({ args: { id: v.string() }, handler: (ctx, a) => app(ctx).db.delete(a.id) }),
    mark: mutation({
      args: {},
      handler: (ctx) => {
        calls.push({ fn: "mark", ids: [], now: Date.now() });
        app(ctx).db.insert("plain", { n: 1 });
      },
    }),
    rename: mutation({ args: { user: v.string() }, handler: (ctx, a) => void rename(ctx, a.user) }),
    all: query({ args: { table: v.string() }, handler: (ctx, a) => app(ctx).db.query(a.table).collect() }),
    // What a leased job does: patch (or not), then fail (or not).
    work: internalMutation({
      args: { id: v.string(), fields: v.any(), fail: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        if (a.fail) throw new Error("the job failed");
        app(ctx).db.patch(a.id, a.fields as Record<string, unknown>);
      },
    }),
    /** Writes, then throws: its transaction rolls back. */
    fail: mutation({
      args: {},
      handler: (ctx) => {
        app(ctx).db.insert("plain", { n: 1 });
        throw new Error("rolled back");
      },
    }),
    later: mutation({ args: { ms: v.number(), id: v.string() }, handler: (ctx, a) => app(ctx).scheduler.runAfter(a.ms, ref("t:work"), { id: a.id, fields: {} }) }),
    // Never runs here: the test plays the Queue's consumer (`claimActionJobs`, `settleActionJobs`).
    act: action({ args: { id: v.string() }, handler: async () => null }),
    cancel: mutation({ args: { id: v.string() }, handler: (ctx, a) => app(ctx).scheduler.cancel(a.id) }),
    sessions: dueHandler("sessions"),
    tasks: dueHandler("tasks"),
    solo: dueHandler("solo"),
    coal: dueHandler("coal"),
    many: dueHandler("many"),
  },
  // Component functions are called through the app's.
  box: {
    add: mutation({ args: { at: v.number() }, handler: (ctx, a) => app(ctx).runMutation(components.box!.lib!.add, a) }),
    count: query({ args: {}, handler: (ctx) => app(ctx).runQuery(components.box!.lib!.count, {}) }),
  },
};

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
const withTables = (t: Record<string, unknown>): EmberConfig => ({ ...base, app: defineApp({}).use(box), schema: defineSchema({ tables: t as never }), functions });
let worker: ReturnType<typeof createEmberWorker>;
/** Makes `c` the config the shards boot with, composed with its component as a deployed Worker composes it. */
const deploy = (c: EmberConfig): void => void (worker = createEmberWorker(c));
const dueConfig = withTables(tables);

// ------------------------------------------------------------------ driving a shard

async function call<T = unknown>(kind: "query" | "mutation", shard: string, fn: string, args: unknown = {}): Promise<T> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`http://ember/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard }) }), env as never, ctx);
  await waitOnExecutionContext(ctx);
  const body = (await res.json()) as { ok?: boolean; value?: T; error?: unknown };
  if (res.status !== 200) throw new Error(`${fn}: ${res.status} ${JSON.stringify(body)}`);
  return body.value as T;
}
/** An admin call: a POST with `body`, or a GET without one. */
async function admin<T = { ok: boolean; value?: unknown; error?: { code: string; message: string } }>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", token = "admin-secret"): Promise<{ status: number; body: T }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`http://ember/api/_ember/${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }),
    { ...env, EMBER_ADMIN_TOKEN: "admin-secret" } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as T };
}
type Armed = { ok: boolean; shard: string; bindings: string[]; armed: number | null; refused: { code: string } | null; parked: Record<string, number> };
/** `POST /api/_ember/due/arm`, as the CLI's arm walk sends it. */
const arm = (body: unknown, method = "POST", token = "admin-secret") => admin<Armed>("due/arm", body, method, token);
const put = (shard: string, table: string, docs: Array<Record<string, unknown>>) => call<string[]>("mutation", shard, "t:put", { table, docs });
const patch = (shard: string, id: string, fields: Record<string, unknown>) => call("mutation", shard, "t:patch", { id, fields });
const rows = (shard: string, table: string) => call<Row[]>("query", shard, "t:all", { table });

type Entry = { binding: string; id: string; state: string; attempts: number; next_at: number | null; cap: number | null; last_error: string | null; rewritten?: number };
const inside = <T>(shard: string, f: (inst: Shard, state: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Shard, s));
const sql = <T>(shard: string, q: string, ...p: unknown[]): Promise<T[]> => inside(shard, (_i, s) => s.storage.sql.exec(q, ...(p as string[])).toArray() as T[]);
type Imports = {
  importBegin(s: string, o: { tables: string[] }): Promise<{ ok: boolean; value?: { converted: string[] } }>;
  importBatch(s: string, o: { table: string; docs: unknown[] }): Promise<{ ok: boolean; value?: { written: number } }>;
  importLoad(s: string, o: object): Promise<{ ok: boolean; value?: unknown }>;
  importFinish(s: string): Promise<{ ok: boolean }>;
};
const importing = (shard: string) => shardStub(shard) as unknown as Imports;
/** `_ember_due`'s rows (none while the table does not exist). */
const entries = (shard: string): Promise<Entry[]> =>
  inside(shard, (_i, s) =>
    s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_due'").toArray().length ? (s.storage.sql.exec("SELECT * FROM _ember_due ORDER BY binding, id").toArray() as unknown as Entry[]) : [],
  );
/** The meta rows of a turn, a crash or a deferral (not `due_schema`, which stays). */
const dueMeta = async (shard: string) => Object.fromEntries((await sql<{ k: string; v: string }>(shard, "SELECT k, v FROM _ember_rt_meta WHERE k LIKE 'due\\_%' ESCAPE '\\' AND k != 'due_schema'")).map((r) => [r.k, r.v]));
const alarmOf = (shard: string) => inside(shard, (_i, s) => s.storage.getAlarm());
const maintOf = async (shard: string) => Number((await sql<{ v: string }>(shard, "SELECT v FROM _ember_rt_meta WHERE k = 'next_maint'"))[0]?.v ?? NaN);
const inspectDue = async (shard: string, table: string): Promise<DueInspection> => (await shardStub(shard).inspect()).due.find((d) => d.table === table)! as DueInspection;
const restart = (shard: string) => evictDurableObject(shardStub(shard));

/**
 * Polls `f` until it holds: the alarms are the platform's, so a test waits for their outcome, never for a time. Only for a
 * state that stays: a slow runner misses one that the next turn ends (a retry's wait, a short lease or pause). What a test
 * needs of such a state is noted from inside the turn, and a handler decides by its own call number.
 */
async function until(what: string, f: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`not observed within ${ms} ms: ${what}; calls: ${JSON.stringify(calls.slice(-12))}`);
    await sleep(10);
  }
}
const of = (fn: string) => calls.filter((c) => c.fn === fn);
const count = (id: string) => calls.filter((c) => c.ids.includes(id)).length;

/** The shard's `DueIndexes`, for the tests that stub one method of an instance (gone with the next restart). */
const dueOf = (inst: Shard) => (inst as unknown as { due: { onChanges(c: unknown): void; candidates(now: number): number[]; resetStore(): void } }).due;
/** The time of the shard's scheduled jobs comes now: a lease lasts until the test ends it, not a time a slow runner misses. */
const runJobsNow = (shard: string) =>
  inside(shard, (_i, s) => {
    s.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE state = 'pending'", Date.now());
    return s.storage.setAlarm(Date.now());
  });
/** Stops the shard from arming for its due rows until its next restart: a test writes a backlog, then `restart`s. */
const hold = (shard: string) => inside(shard, (inst) => void (dueOf(inst).candidates = () => []));
/** No hourly tick, and no alarm stored for it (a boot leaves an alarm it knows nothing about). */
const noTick = (shard: string) =>
  inside(shard, async (_i, s) => {
    s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
    await s.storage.deleteAlarm();
  });
/** Restarts the shard and wakes it with a read: its boot arms for whatever is due. */
const wake = async (shard: string) => {
  await restart(shard);
  await rows(shard, "plain");
};

/** Every alarm invocation of the shards (name, `retryCount`, `isRetry`, the time it was set for, what it threw), in order. */
const alarms: Array<{ id: string; at: number; setFor: number; isRetry: boolean; retryCount: number; threw?: string }> = [];
const fallbacks: number[] = [];
/** The time each of those alarms was set for. */
const wakes: number[] = [];
const alarmsOf = (shard: string) => alarms.filter((a) => a.id === env.SHARD.idFromName(shard).toString());
const realAlarm = Shard.prototype.alarm;

beforeAll(() => {
  Shard.prototype.alarm = async function (this: Shard, info?: AlarmInvocationInfo): Promise<void> {
    const { ctx } = this as unknown as { ctx: DurableObjectState };
    const run: (typeof alarms)[number] = { id: ctx.id.toString(), at: Date.now(), setFor: info?.scheduledTime ?? NaN, isRetry: info?.isRetry ?? false, retryCount: info?.retryCount ?? 0 };
    alarms.push(run);
    try {
      await (realAlarm as (this: Shard, info?: AlarmInvocationInfo) => Promise<void>).call(this, info);
    } catch (e) {
      run.threw = String(e);
      throw e;
    }
  };
});
afterAll(() => {
  Shard.prototype.alarm = realAlarm;
  setEmberConfig(config);
});
beforeEach(() => {
  deploy(dueConfig);
  calls.length = alarms.length = fallbacks.length = wakes.length = 0;
  empties = false;
  for (const k of Object.keys(on)) delete on[k];
  delete dueTest.skipSync;
  delete dueTest.duringSync;
  delete dueTest.kill;
  dueTest.onFallback = (t, at) => void (fallbacks.push(at - t), wakes.push(at));
});
/** Kills the isolate in the first `n` batches of `table`. */
const killFirst = (table: string, n: number): void => {
  let left = n;
  dueTest.kill = (binding) => binding.startsWith(`${table}.`) && left-- > 0;
};
/**
 * `wake` for a shard whose first turn dies: the request that boots it may still be in flight when the object is reset, and
 * then fails with it. Whether it woke is what the test waits for next. For the same reason a crash test sends no
 * request before the kill it waits for: a handler's call and its kill are one synchronous step, so once the call is
 * seen the object is gone.
 */
const wakeToDie = (shard: string) => wake(shard).catch(() => {});

it("the test flag is on in this project only", () => {
  expect(DUE_TEST_FLAG).toBe(true);
});

// ------------------------------------------------------------------ §14 "idle"

describe("idle", () => {
  it("a shard with no deliverable row arms nothing: not at boot, not after commits, not after a drain", async () => {
    const shard = "due:idle";
    const now = Date.now();
    await put(shard, "sessions", [{}, { expiresAt: null }]); // undefined, null
    await put(shard, "tasks", [{ state: "queued", at: now - 1000 }]); // outside `where`
    expect(await alarmOf(shard)).toBe(await maintOf(shard)); // the hourly tick alone
    const [id] = await put(shard, "sessions", [{ expiresAt: now - 1 }]);
    await until("the drain", () => count(id!) === 1);
    await until("the end of the turn", async () => (await alarmOf(shard)) === (await maintOf(shard)));
    // Without the hourly tick there is no alarm at all, and a boot arms none.
    await noTick(shard);
    await restart(shard);
    await rows(shard, "sessions");
    expect(await alarmOf(shard)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(await entries(shard)).toEqual([]);
  });

  it("parked and leased rows arm nothing at boot", async () => {
    const shard = "due:idle-held";
    const ids = await put(shard, "sessions", [{ expiresAt: null }, { expiresAt: null }]);
    const binding = (await inspectDue(shard, "sessions")).binding;
    await inside(shard, (_i, s) => {
      for (const d of DUE_DDL) s.storage.sql.exec(d);
      s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, updated_at) VALUES (?, ?, 'parked', 3, 0)", binding, ids[0]!);
      s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, job_id, updated_at) VALUES (?, ?, 'leased', 0, 'gone', 0)", binding, ids[1]!);
    });
    await restart(shard);
    // Both become due without the write rules (which would end their entries).
    await inside(shard, (inst) => {
      dueOf(inst).onChanges = () => {};
    });
    for (const id of ids) await patch(shard, id, { expiresAt: Date.now() - 1000 });
    await noTick(shard);
    await restart(shard);
    await rows(shard, "sessions");
    expect(await alarmOf(shard)).toBeNull();
    expect(await inspectDue(shard, "sessions")).toMatchObject({ next: null, parked: 1, leased: 1, retrying: 0 });
    expect(calls).toEqual([]);
  });

  it("a commit to another table reads no minimum; one to a later row only lowers or keeps the cached one", async () => {
    const shard = "due:idle-reads";
    const far = Date.now() + 3_600_000;
    await put(shard, "sessions", [{ expiresAt: far }]);
    await put(shard, "plain", [{ n: 0 }]);
    const reads = async () => (await shardStub(shard).inspect()).stats.alarmDueReads;
    await reads(); // `inspect` itself fills the cache
    const r0 = await reads();
    for (let i = 0; i < 5; i++) await put(shard, "plain", [{ n: i }]);
    await put(shard, "sessions", [{ expiresAt: far + 1000 }]);
    await put(shard, "sessions", [{ expiresAt: far - 2_000_000 }]);
    expect((await reads()) - r0).toBe(0);
    expect(await alarmOf(shard)).toBe(far - 2_000_000);
  });

  it("a mutation that rolls back keeps the cached minimums of the bindings it did not touch", async () => {
    const shard = "due:idle-rollback";
    await put(shard, "sessions", [{ expiresAt: Date.now() + 3_600_000 }]);
    const reads = async () => (await shardStub(shard).inspect()).stats.alarmDueReads;
    await reads(); // fills every cache
    await put(shard, "plain", [{ n: 0 }]);
    const r0 = await reads();
    for (let i = 0; i < 3; i++) await expect(call("mutation", shard, "t:fail")).rejects.toThrow(/rolled back/);
    await put(shard, "plain", [{ n: 1 }]);
    await reads(); // a dropped cache is read again here, and counted by the next call
    expect((await reads()) - r0).toBe(0);
  });

  it("a row due beyond 30 days arms the alarm's 30-day chain, which delivers nothing and chains again", async () => {
    const shard = "due:idle-far";
    const DAY = 86_400_000;
    await put(shard, "sessions", [{ expiresAt: Date.now() + 90 * DAY }]);
    await noTick(shard);
    await restart(shard);
    await rows(shard, "sessions");
    expect(Math.abs((await alarmOf(shard))! - (Date.now() + 30 * DAY))).toBeLessThan(10_000);
    await inside(shard, (_i, s) => s.storage.setAlarm(Date.now())); // its time comes
    await until("the chained turn", () => alarmsOf(shard).length > 0);
    await until("the next link", async () => ((await alarmOf(shard)) ?? 0) > Date.now() + 29 * DAY);
    expect(calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ §14 "draining"

describe("draining", () => {
  it("10,000 due rows: 100 batches of 100 in index order, one version and one sync each, a client's mutation between two", async () => {
    const shard = "due:drain";
    const N = 10_000;
    await rows(shard, "plain");
    await hold(shard);
    // Inserted in an order that is not the index's.
    const start = Date.now() - N;
    const order = Array.from({ length: N }, (_, i) => (i * 7919) % N);
    const ids: string[] = [];
    for (let i = 0; i < N; i += 1000) {
      const part = order.slice(i, i + 1000);
      (await put(shard, "sessions", part.map((n) => ({ expiresAt: start + n })))).forEach((id, j) => (ids[part[j]!] = id));
    }
    expect(calls).toEqual([]);
    await restart(shard);
    let syncs = 0;
    const before = await inside(shard, (inst, s) => {
      const real = s.storage.sync.bind(s.storage);
      s.storage.sync = () => {
        syncs++;
        return real();
      };
      return (inst as unknown as { version: number }).version;
    });
    const t0 = Date.now();
    await rows(shard, "plain");
    await until("the first batches", () => of("sessions").length >= 5);
    await call("mutation", shard, "t:mark");
    await until("the drain", () => of("sessions").length === N / 100, 100_000);
    const wall = Date.now() - t0;
    await until("the last turn's end", async () => (await alarmOf(shard)) === (await maintOf(shard)));

    const batches = of("sessions");
    expect(batches).toHaveLength(100);
    expect(batches.every((c) => c.ids.length === 100)).toBe(true);
    expect(batches.flatMap((c) => c.ids)).toEqual(ids);
    const mark = calls.findIndex((c) => c.fn === "mark");
    expect(mark).toBeGreaterThanOrEqual(5);
    expect(mark).toBeLessThan(calls.length - 1);
    expect(syncs).toBe(100);
    expect(fallbacks).toEqual(Array(100).fill(2000));
    // One change-log version per batch, and the client's.
    expect(await inside(shard, (inst) => (inst as unknown as { version: number }).version)).toBe(before + 101);
    expect((await rows(shard, "sessions")).every((r) => r.expiresAt === null)).toBe(true);
    expect(await entries(shard)).toEqual([]);
    expect(await inspectDue(shard, "sessions")).toMatchObject({ delivered: N, leftDue: 0, threw: 0, next: null });
    expect(wall).toBeLessThan(100_000);
  }, 120_000);

  it("a row written while the turn waits for its sync is not delivered at its old time", async () => {
    const shard = "due:recheck";
    await rows(shard, "plain");
    await hold(shard);
    const [a, b] = await put(shard, "sessions", [{ expiresAt: Date.now() - 20 }, { expiresAt: Date.now() - 10 }]);
    const later = Date.now() + 3_600_000;
    dueTest.duringSync = async () => {
      delete dueTest.duringSync;
      await patch(shard, a!, { expiresAt: later });
    };
    await wake(shard);
    await until("the delivery", () => count(b!) === 1);
    await until("the end of the turn", async () => (await alarmOf(shard)) === later || (await alarmOf(shard)) === (await maintOf(shard)));
    expect(calls.map((c) => c.ids)).toEqual([[b]]);
    expect(await inspectDue(shard, "sessions")).toMatchObject({ next: later, delivered: 1 });
  });

  it("a row given another due time while the turn waits for its sync leaves the batch, even if it is still due", async () => {
    const shard = "due:recheck-due";
    await rows(shard, "plain");
    await hold(shard);
    const [a, b] = await put(shard, "sessions", [{ expiresAt: Date.now() - 20 }, { expiresAt: Date.now() - 10 }]);
    dueTest.duringSync = async () => {
      delete dueTest.duringSync;
      await patch(shard, a!, { expiresAt: Date.now() - 5 });
    };
    await wake(shard);
    await until("both", () => count(a!) + count(b!) === 2);
    expect(of("sessions").map((c) => c.ids)).toEqual([[b], [a]]); // a new episode, in the next turn
  });

  it(`at most ${DUE_BATCHES_PER_TURN} bindings per turn, the rest in the next`, async () => {
    const shard = "due:many";
    await rows(shard, "plain");
    await hold(shard);
    await put(shard, "many", MANY.map((f, i) => ({ [f]: Date.now() - 1000 + i })));
    await wake(shard);
    await until("every binding", () => of("many").length === MANY.length);
    expect(fallbacks).toHaveLength(2);
  });

  it("coalesceMs: rows due close together are delivered in one turn, none later than it allows", async () => {
    const shard = "due:coalesce";
    const t = Date.now() + 100;
    const ids = await put(shard, "coal", [{ at: t + 200 }, { at: t }, { at: t + 100 }]);
    await until("the delivery", () => of("coal").length > 0);
    expect(of("coal").map((c) => c.ids)).toEqual([[ids[1], ids[2], ids[0]]]);
    expect(of("coal")[0]!.now).toBeGreaterThanOrEqual(t + 500);
    expect(await rows(shard, "coal")).toEqual([]);
  });
});

// ------------------------------------------------------------------ §14 "parking", "self-patch", "present", "throw"

/**
 * Holds `Date.now()` at `t` until the current synchronous step (the batch's transaction) ends. On Cloudflare the clock
 * stands still there; local workerd's moves (measured: past the batch's `now` in 13 of 60 one-row deliveries).
 */
const clockAt = (t: number): void => {
  const real = Date.now;
  Date.now = () => t;
  queueMicrotask(() => void (Date.now = real));
};

describe("left due", () => {
  it.each(["left", "thrown"])("a handler that empties `args.ids` parks its row after maxAttempts too: %s", async (how) => {
    const shard = `due:empties-${how}`;
    empties = true;
    on.sessions = () => { if (how === "thrown") throw new Error("poisoned"); return null; };
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked, or more runs than its attempts", async () => count(id!) > 3 || (await entries(shard))[0]?.state === "parked");
    expect(count(id!)).toBe(3);
    expect(await entries(shard)).toMatchObject([{ id, state: "parked", attempts: 3, last_error: how === "left" ? "left due" : expect.stringContaining("poisoned") }]);
  });

  it("a handler that empties `args.ids` and leases its row holds it", async () => {
    const shard = "due:empties-leased";
    empties = true;
    on.sessions = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(600_000, ref("t:work"), { id: ids[0]!, fields: {} }) });
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("the lease, or a second run", async () => count(id!) > 1 || (await entries(shard)).length > 0);
    expect(count(id!)).toBe(1);
    expect(await entries(shard)).toMatchObject([{ id, state: "leased" }]);
  });

  it("parks after maxAttempts at the backoff's times; only a write of its due field gives it back", async () => {
    const shard = "due:park";
    on.sessions = () => null;
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("the third charge", async () => (await entries(shard))[0]?.state === "parked");
    expect(count(id!)).toBe(3);
    const at = of("sessions").map((c) => c.now);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(20);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(40);
    expect(await entries(shard)).toMatchObject([{ id, state: "parked", attempts: 3, next_at: null, last_error: "left due" }]);
    await until("the hourly tick alone", async () => (await alarmOf(shard)) === (await maintOf(shard)));
    // Another field: still parked.
    await patch(shard, id!, { note: "seen" });
    expect((await entries(shard))[0]!.state).toBe("parked");
    expect(await alarmOf(shard)).toBe(await maintOf(shard));
    // Its due field: a new episode.
    delete on.sessions;
    await patch(shard, id!, { expiresAt: Date.now() - 1 });
    await until("the new episode", () => count(id!) === 4);
    expect(await entries(shard)).toEqual([]);
  });

  it("a handler that schedules a patch of the row it leaves due still parks it after maxAttempts", async () => {
    const shard = "due:self-patch";
    on.sessions = (ctx, ids) => ids.forEach((id) => void ctx.scheduler.runAfter(0, ref("t:work"), { id, fields: { note: String(Math.random()) } }));
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    await sleep(200);
    expect(count(id!)).toBe(3);
    expect((await rows(shard, "sessions"))[0]!.note).toBeDefined(); // the patches did run
  });

  it("the due field set to the present is still due (charged, parked); set to now + 1 it is not", async () => {
    const shard = "due:present";
    on.sessions = (ctx, ids) => ids.forEach((id) => ctx.db.patch(id, { expiresAt: Date.now() }));
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    expect(count(id!)).toBe(3);

    const next: number[] = [];
    on.sessions = (ctx, ids, now) => {
      clockAt(now);
      if (next.length === 5) return take.sessions!(ctx, ids, now);
      next.push(now + 1);
      ids.forEach((x) => ctx.db.patch(x, { expiresAt: now + 1 }));
      return null;
    };
    const [other] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("six deliveries", () => count(other!) === 6);
    const at = of("sessions").filter((c) => c.ids.includes(other!)).map((c) => c.now);
    next.forEach((t, i) => expect(at[i + 1]).toBeGreaterThanOrEqual(t));
    expect((await entries(shard)).filter((e) => e.id === other)).toEqual([]);

    // Where the clock moves past the new time during the handler, the row is due again already: charged.
    on.sessions = (ctx, ids, now) => {
      clockAt(now + 2);
      ids.forEach((x) => ctx.db.patch(x, { expiresAt: now + 1 }));
    };
    const [late] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard)).some((e) => e.id === late && e.state === "parked"));
    expect(count(late!)).toBe(3);
  });

  it("a batch of 8 with one throwing row: the other 7 succeed within log2(8) more deliveries, the bad one parks", async () => {
    const shard = "due:throw";
    await rows(shard, "plain");
    await hold(shard);
    const ids = await put(shard, "tasks", Array.from({ length: 8 }, (_, i) => ({ state: "leased", at: Date.now() - 100 + i })));
    const bad = ids[5]!;
    on.tasks = (ctx, batch, now) => {
      take.tasks!(ctx, batch, now);
      if (batch.includes(bad)) throw new Error("poisoned");
    };
    await wake(shard);
    // And the others done: the bad one can park before the last of them had its turn.
    await until("one left, parked", async () => (await entries(shard)).map((e) => e.state).join() === "parked");
    expect(of("tasks")[0]!.ids).toEqual(ids);
    for (const id of ids) if (id !== bad) expect(count(id)).toBeLessThanOrEqual(1 + 3);
    expect(count(bad)).toBeLessThanOrEqual(3 + 3);
    expect(await entries(shard)).toMatchObject([{ id: bad, state: "parked", attempts: 3, last_error: expect.stringMatching(/poisoned/) }]);
    // Its writes were rolled back each time; the others' stayed.
    expect((await rows(shard, "tasks")).filter((r) => r.state === "leased").map((r) => r._id)).toEqual([bad]);
    expect(await inspectDue(shard, "tasks")).toMatchObject({ delivered: 7, parked: 1, bisected: expect.any(Number) });
  });

  it("a handler that deletes a row outside its ids ends that row's retry entry, and the alarm is not armed for it", async () => {
    const shard = "due:outside";
    const [b] = await put(shard, "sessions", [{ expiresAt: null }]);
    const binding = (await inspectDue(shard, "sessions")).binding;
    const retryAt = Date.now() + 600_000;
    await inside(shard, (inst, s) => {
      for (const d of DUE_DDL) s.storage.sql.exec(d);
      dueOf(inst).onChanges = () => {};
      s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, next_at, updated_at) VALUES (?, ?, 'retry', 1, ?, 0)", binding, b!, retryAt);
    });
    await patch(shard, b!, { expiresAt: Date.now() - 1000 });
    await wake(shard);
    expect(await alarmOf(shard)).toBe(retryAt);
    on.sessions = (ctx, ids, now) => {
      ctx.db.delete(b!);
      return take.sessions!(ctx, ids, now);
    };
    const [a] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("the delivery", () => count(a!) === 1);
    await until("no alarm for the deleted row", async () => (await alarmOf(shard)) === (await maintOf(shard)));
    expect(count(b!)).toBe(0);
    expect(await entries(shard)).toEqual([]);
  });

  it(`halts at ${DUE_PARKED_MAX} parked rows, until one of them is written`, async () => {
    const shard = "due:halt";
    const ids = await put(shard, "sessions", Array.from({ length: DUE_PARKED_MAX }, () => ({ expiresAt: null })));
    const binding = (await inspectDue(shard, "sessions")).binding;
    await inside(shard, (_i, s) => {
      for (const d of DUE_DDL) s.storage.sql.exec(d);
      for (const id of ids) s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, parked_at, updated_at) VALUES (?, ?, 'parked', 3, 0, 0)", binding, id);
    });
    await restart(shard);
    const [due] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    expect(await inspectDue(shard, "sessions")).toMatchObject({ halted: true, parked: DUE_PARKED_MAX });
    expect(await alarmOf(shard)).toBe(await maintOf(shard));
    await sleep(100);
    expect(calls).toEqual([]);
    await call("mutation", shard, "t:del", { id: ids[0] });
    await until("the delivery", () => count(due!) === 1);
    expect(await inspectDue(shard, "sessions")).toMatchObject({ halted: false });
  });
});

// ------------------------------------------------------------------ §14 "crash" and revision 5's cases (§4.4)

describe("a handler that kills the isolate", () => {
  it("crash: charged through the marker; the fallback wakes the shard after 2 s, then 4 s, with no platform retry; a clean turn resets it", async () => {
    const shard = "due:crash";
    await rows(shard, "plain");
    await hold(shard);
    const [a, b] = await put(shard, "solo", [{ at: Date.now() - 20 }, { at: Date.now() - 10 }]);
    killFirst("solo", 2);
    const t0 = Date.now();
    await wakeToDie(shard);
    // Watched from outside: a request would boot the shard, and a marker arms at `now` on a boot (the last test).
    await until("both delivered", () => count(b!) === 2 && count(a!) === 3);
    // Two rows: bisected. One row: charged once, then its next delivery is clean.
    expect(of("solo").map((c) => c.ids)).toEqual([[a, b], [a], [b], [a]]);
    expect(fallbacks).toEqual([2000, 4000, 8000, 2000]);
    // Each crash waited for its alarm. (Not for 2 s and 4 s after the handler's `now`: the alarm counts from the start of
    // the turn, and the handler runs only once the disk has confirmed the marker, some ms later on a slow one.)
    for (const i of [0, 1]) expect(of("solo")[i + 1]!.now).toBeGreaterThanOrEqual(wakes[i]! - 10);
    expect(Date.now() - t0).toBeLessThan(12_000);
    expect(alarmsOf(shard).every((x) => !x.isRetry && x.retryCount === 0)).toBe(true);
    await until("the marker's end", async () => Object.keys(await dueMeta(shard)).length === 0);
    // The next turn starts over at 2 s.
    const [c] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    await until("the clean turn", () => count(c!) === 1);
    expect(fallbacks.at(-1)).toBe(2000);
  }, 40_000);

  it("crash: a row whose handler always kills the isolate parks after maxAttempts, and the shard goes quiet", async () => {
    const shard = "due:crash-park";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    killFirst("solo", 100);
    await wakeToDie(shard);
    await until("the second crash", () => count(id!) === 2);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    expect(await entries(shard)).toMatchObject([{ id, state: "parked", attempts: 2, last_error: expect.stringMatching(/crashed/) }]);
    expect(count(id!)).toBe(2);
    expect((await rows(shard, "solo"))[0]!.at).not.toBeNull(); // the killed transactions left nothing
    expect(alarmsOf(shard).every((x) => !x.isRetry)).toBe(true);
    await until("quiet", async () => (await alarmOf(shard)) === (await maintOf(shard)));
    expect(await dueMeta(shard)).toEqual({});
  }, 40_000);

  it("a batch of two that a write cut to one row before it crashed charges nothing: the row left is not the one that crashed", async () => {
    const shard = "due:crash-cut";
    await rows(shard, "plain");
    await hold(shard);
    const [a, b] = await put(shard, "solo", [{ at: Date.now() - 20 }, { at: Date.now() - 10 }]);
    let marker = "";
    dueTest.duringSync = async () => {
      delete dueTest.duringSync;
      await patch(shard, a!, { at: null });
      marker = (await dueMeta(shard)).due_inflight!;
    };
    killFirst("solo", 1);
    // Left due once after the crash: with the crash charged too, that is maxAttempts (2), and the row parks.
    on.solo = (ctx, ids, now) => (of("solo").length === 2 ? null : take.solo!(ctx, ids, now));
    await wakeToDie(shard);
    await until("the third delivery", () => count(b!) === 3);
    expect(JSON.parse(marker)).toMatchObject({ batches: 1, items: [{ ids: [b], size: 2 }] });
    await until("done", async () => (await entries(shard)).length === 0);
    expect(count(a!)).toBe(0);
  }, 40_000);

  it("unsynced crash: without step 2's sync() the platform retries the turn and the batch is redelivered uncharged", async () => {
    const shard = "due:unsynced";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    dueTest.skipSync = true;
    killFirst("solo", 1);
    await wakeToDie(shard);
    await until("the redelivery", () => count(id!) === 2);
    expect(alarmsOf(shard).map((x) => x.isRetry)).toContain(true);
    expect(await entries(shard)).toEqual([]);
    await until("done", async () => (await rows(shard, "solo"))[0]!.at === null);
  }, 40_000);

  it("ambiguous: two bindings in the crashed turn, nothing charged; each then runs alone, and only the killer is charged and parks", async () => {
    const shard = "due:ambiguous";
    await rows(shard, "plain");
    await hold(shard);
    const good = await put(shard, "tasks", [{ state: "leased", at: Date.now() - 100 }, { state: "leased", at: Date.now() - 90 }]);
    const [bad] = await put(shard, "solo", [{ at: Date.now() - 50 }]);
    killFirst("solo", 100);
    // Watched from the turns themselves: a request would boot a crashed shard before its fallback.
    const turns: string[] = [];
    const neighbourAttempts: number[] = []; // read at every turn, asserted below: the alarm would swallow a failure here
    dueTest.duringSync = async () => {
      const m = JSON.parse((await dueMeta(shard)).due_inflight!) as { items: Array<{ binding: string }> };
      turns.push(m.items.map((i) => i.binding.split(".")[0]).join("+"));
      neighbourAttempts.push(...(await entries(shard)).filter((e) => e.id !== bad).map((e) => e.attempts));
    };
    await wakeToDie(shard);
    await until("the killer's last crash", () => turns.filter((t) => t === "solo").length === 2 && count(bad!) === turns.filter((t) => t.includes("solo")).length, 30_000);
    await until("the killer parked and the neighbour drained", async () => (await entries(shard)).every((e) => e.state === "parked") && (await rows(shard, "tasks")).every((r) => r.state === "queued"), 30_000);
    // The crash of a turn holding both is charged to nobody; the next turn runs one suspect alone. The neighbour's first
    // batch had committed before the killer's ran: it was rolled back with it, and delivered again, its caps halved.
    const shared = turns.filter((t) => t === "tasks+solo").length;
    expect(turns.slice(0, 2)).toEqual(["tasks+solo", "solo"]);
    expect(neighbourAttempts.length).toBeGreaterThan(0);
    expect(neighbourAttempts.every((n) => n === 0)).toBe(true);
    expect(count(bad!)).toBe(2 + shared); // charged only when it ran alone, maxAttempts (2) times
    for (const id of good) expect(count(id)).toBeLessThanOrEqual(1 + shared);
    expect(fallbacks.slice(0, 2)).toEqual([2000, 4000]);
    expect(await entries(shard)).toMatchObject([{ id: bad, state: "parked", attempts: 2, last_error: expect.stringMatching(/crashed/) }]);
    await until("no suspect left", async () => Object.keys(await dueMeta(shard)).length === 0);
  }, 60_000);

  it("fallback kept: a commit during step 2's sync neither postpones nor deletes the wake; a crash after it re-fires at once", async () => {
    const shard = "due:fallback-kept";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    const armed: Array<number | null> = [];
    dueTest.duringSync = async () => {
      delete dueTest.duringSync;
      // A commit that moves the alarm's inputs: nothing else is due sooner than the hourly tick.
      await put(shard, "sessions", [{ expiresAt: Date.now() + 7_200_000 }]);
      armed.push(await alarmOf(shard), Date.now());
    };
    killFirst("solo", 1);
    await wakeToDie(shard);
    await until("the redelivery", () => count(id!) === 2);
    expect(armed[0]).not.toBeNull();
    expect(armed[0]!).toBeLessThanOrEqual(armed[1]! + 1); // due now: at the soonest 1 ms on (#561)
    // The next turn is of the alarm that the commit left, and not of the 2 s fallback.
    expect(alarmsOf(shard)[1]!.setFor).toBe(armed[0]);
    expect(armed[0]).not.toBe(wakes[0]);
    expect(alarmsOf(shard).every((x) => !x.isRetry)).toBe(true);
    expect((await inspectDue(shard, "solo")).next).toBeNull();
  }, 40_000);

  it("a marker wakes the shard by itself: a crash is recorded at once although every binding is deferred (an import)", async () => {
    const shard = "due:marker-candidate";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    killFirst("solo", 1);
    await wakeToDie(shard);
    await until("the crash", () => count(id!) === 1);
    await until("the import begins", () => importing(shard).importBegin(shard, { tables: ["plain"] }).then((r) => r.ok, () => false));
    await until("the crash recorded", async () => (await dueMeta(shard)).due_inflight === undefined);
    expect(await entries(shard)).toMatchObject([{ id, state: "retry", attempts: 1, last_error: expect.stringMatching(/in flight/) }]);
    expect(count(id!)).toBe(1);
    await importing(shard).importFinish(shard);
    await until("the redelivery", () => count(id!) === 2);
  }, 40_000);

  it("a marker is recorded by the next turn even when a request boots the shard first", async () => {
    const shard = "due:marker-boot";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    // The fallback of the turn that dies is 10 s away, not 2: a computer that stands still must not reach it before the request does.
    const fallback = Date.now() + 10_000;
    dueTest.duringSync = async () => {
      delete dueTest.duringSync;
      await inside(shard, (_i, s) => s.storage.setAlarm(fallback).then(() => s.storage.sync()));
    };
    killFirst("solo", 1);
    await wakeToDie(shard);
    await until("the crash", () => count(id!) === 1);
    await until("the shard answers again", () => rows(shard, "plain").then(() => true, () => false));
    await until("the redelivery", () => count(id!) === 2);
    expect(alarmsOf(shard)[1]!.setFor).toBeLessThan(fallback); // the boot armed for the marker, before the fallback
  }, 40_000);
});

// ------------------------------------------------------------------ §14 leases (§8.2)

describe("leases", () => {
  /** The handler leases its row to a job that runs `t:work` after `ms`. */
  const leaseTo = (ms: number, args: Record<string, unknown>): Handler => (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(ms, ref("t:work"), { id: ids[0], fields: {}, ...args }) });

  it("a leased row is not delivered while its job runs, nor after a progress patch; the job's success drops the entry", async () => {
    const shard = "due:lease";
    on.sessions = leaseTo(3_600_000, { fields: { expiresAt: null } });
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("leased", async () => (await entries(shard))[0]?.state === "leased");
    await patch(shard, id!, { note: "50%" });
    expect(await inspectDue(shard, "sessions")).toMatchObject({ leased: 1, next: null });
    expect(count(id!)).toBe(1);
    await runJobsNow(shard);
    await until("the job", async () => (await rows(shard, "sessions"))[0]!.expiresAt === null);
    expect(await entries(shard)).toEqual([]);
    expect(count(id!)).toBe(1);
  });

  it("released and charged when the job fails, or is cancelled, or leaves the row due", async () => {
    const shard = "due:lease-released";
    for (const [name, how] of [["fails", { fail: true }], ["leaves it due", {}], ["is cancelled", { cancel: true }]] as const) {
      calls.length = 0;
      let job: string | undefined;
      let seen: Entry[] = [];
      on.sessions = (ctx, ids, now) => {
        if (job !== undefined) return take.sessions!(ctx, ids, now);
        const r = leaseTo("cancel" in how ? 3_600_000 : 10, "fail" in how ? how : {})(ctx, ids, now) as { leaseJob: string };
        job = r.leaseJob;
        return r;
      };
      // The release's charge, read where it is made: its retry comes 20 ms later.
      await inside(shard, (inst, s) => {
        const due = (inst as unknown as { due: { jobEnded(id: string, now: number): void } }).due;
        const real = Object.getPrototypeOf(due).jobEnded as (id: string, now: number) => void;
        due.jobEnded = function (this: unknown, id, now) {
          real.call(this, id, now);
          if (id === job) seen = s.storage.sql.exec("SELECT * FROM _ember_due").toArray() as unknown as Entry[];
        };
      });
      const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
      await until("leased or beyond", () => job !== undefined);
      if ("cancel" in how) await call("mutation", shard, "t:cancel", { id: job });
      await until(`the redelivery after a job that ${name}`, () => count(id!) === 2);
      expect(seen, name).toMatchObject([{ id, state: "retry", attempts: 1, last_error: "left due after its lease" }]);
      await until("the end", async () => (await entries(shard)).length === 0);
    }
  });

  it("a lease held by an action job: its settlement re-arms although another job comes sooner", async () => {
    const shard = "due:lease-action";
    let job: string | undefined;
    on.sessions = (ctx, ids, now) => {
      if (job !== undefined) return take.sessions!(ctx, ids, now);
      job = ctx.scheduler.runAfter(0, ref("t:act"), { id: ids[0] }) as unknown as string;
      return { leaseJob: job };
    };
    const [id, other] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }, { expiresAt: null }]);
    // Sooner than the action's lease, so its settlement alone would not touch the alarm.
    await call("mutation", shard, "t:later", { ms: 120_000, id: other });
    await until("dispatched", async () => job !== undefined && (await sql<{ state: string }>(shard, "SELECT state FROM _jobs WHERE job_id = ?", job))[0]?.state === "dispatched");
    await until("the end of the turn", async () => ((await alarmOf(shard)) ?? 0) > Date.now() + 60_000);
    const queue = shardStub(shard) as unknown as { claimActionJobs(s: string, ids: string[]): Promise<Array<{ run: boolean }>>; settleActionJobs(s: string, o: unknown[]): Promise<void> };
    expect(await queue.claimActionJobs(shard, [job!])).toMatchObject([{ run: true }]);
    await queue.settleActionJobs(shard, [{ jobId: job, error: null }]);
    await until("the redelivery", () => count(id!) === 2);
    await until("the end", async () => (await entries(shard)).length === 0);
  });

  it("released while its index is being rebuilt: the entry stays, as a retry with its attempts", async () => {
    const shard = "due:lease-staged";
    on.sessions = leaseTo(3_600_000, {});
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("leased", async () => (await entries(shard))[0]?.state === "leased");
    const [{ job_id }] = (await sql<{ job_id: string }>(shard, "SELECT job_id FROM _ember_due")) as [{ job_id: string }];
    type Inner = { engine: { indexReady?: (t: string, i: string) => boolean } };
    await inside(shard, (inst) => void ((inst as unknown as Inner).engine.indexReady = () => false));
    await call("mutation", shard, "t:cancel", { id: job_id });
    expect(await entries(shard)).toMatchObject([{ id, state: "retry", attempts: 0 }]);
    expect(count(id!)).toBe(1);
    delete on.sessions;
    await wake(shard);
    await until("the redelivery", () => count(id!) === 2);
    expect(await entries(shard)).toEqual([]);
  });

  it("a due field rewritten during the lease starts a new episode when the job ends", async () => {
    const shard = "due:lease-rewritten";
    let leased = false;
    on.sessions = (ctx, ids, now) => {
      if (leased) return take.sessions!(ctx, ids, now);
      leased = true;
      return leaseTo(3_600_000, {})(ctx, ids, now);
    };
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1000 }]);
    await until("leased", async () => (await entries(shard))[0]?.state === "leased");
    await patch(shard, id!, { expiresAt: Date.now() - 1 });
    expect((await entries(shard))[0]!.state).toBe("leased"); // still the job's
    expect(count(id!)).toBe(1);
    await runJobsNow(shard);
    await until("the new episode", () => count(id!) === 2);
    expect(await entries(shard)).toEqual([]);
  });

  it("a leaseJob the transaction did not schedule fails the batch, and nothing it wrote stays", async () => {
    const shard = "due:lease-foreign";
    on.sessions = (ctx, ids) => {
      ids.forEach((id) => ctx.db.patch(id, { note: "written" }));
      return { leaseJob: "not-mine" };
    };
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    expect((await entries(shard))[0]).toMatchObject({ id, attempts: 3, last_error: expect.stringMatching(/DueLeaseInvalid.*not-mine/) });
    expect((await rows(shard, "sessions"))[0]!.note).toBeUndefined();
  });
});

// ------------------------------------------------------------------ §14 "gated", IndexNotReady, pause and cap

describe("held back", () => {
  it("gated: the bindings wait CATALOG_JOB_RETRY_MS with no turn in between, and run once the shard is registered", async () => {
    const shard = `due:gated-${crypto.randomUUID()}`;
    type Inner = { hasE2eeTablesMemo: boolean | undefined; catalogKnown: boolean; registerInCatalog: () => Promise<void>; gateSettled(o: { ok: true }): void };
    await rows(shard, "plain");
    await catalogued(shard); // (its own registration would open the gate that the test closes)
    let attempts = 0;
    const began = Date.now();
    // Not one turn before the gate is there, though the row may be due by then.
    const [id] = await byHand(shardStub(shard), async () => {
      const ids = await put(shard, "sessions", [{ expiresAt: Date.now() + 500 }]);
      await inside(shard, (inst, s) => {
        const inner = inst as unknown as Inner;
        // As a new shard of a schema with an `.e2ee()` table whose registration fails (catalog-gate.test.ts).
        inner.hasE2eeTablesMemo = true;
        inner.catalogKnown = false;
        s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'catalog_registered'");
        inner.registerInCatalog = async () => void attempts++;
      });
      return ids;
    });
    await until("the deferral", async () => (await dueMeta(shard)).due_deferred_until !== undefined);
    const turns = alarmsOf(shard).length;
    const at = Number((await dueMeta(shard)).due_deferred_until);
    expect(at).toBeGreaterThanOrEqual(began + 30_000);
    expect(at - Date.now()).toBeLessThanOrEqual(30_000);
    expect(await alarmOf(shard)).toBe(at);
    await sleep(300);
    expect(alarmsOf(shard)).toHaveLength(turns);
    expect([calls, await entries(shard), attempts]).toEqual([[], [], 1]);
    expect(await inspectDue(shard, "sessions")).toMatchObject({ deferredUntil: at });
    // Registered: the gate's outcome deletes the deferral and arms.
    await inside(shard, (inst) => {
      const inner = inst as unknown as Inner;
      inner.hasE2eeTablesMemo = undefined;
      inner.gateSettled({ ok: true });
    });
    await until("the delivery", () => count(id!) === 1);
    expect(await dueMeta(shard)).toEqual({});
  });

  it("gated, layout `global`: the registration that a mutation waits for ends the deferral too", async () => {
    const shard = `due:gated-global-${crypto.randomUUID()}`;
    type Inner = { hasE2eeTablesMemo: boolean | undefined; catalogKnown: boolean; registerInCatalog: () => Promise<void> };
    await rows(shard, "plain");
    await catalogued(shard); // (its own registration would open the gate that the test closes)
    let up = false;
    // Not one turn before the gate is there, though the row may be due by then.
    const [id] = await byHand(shardStub(shard), async () => {
      const ids = await put(shard, "sessions", [{ expiresAt: Date.now() + 500 }]);
      await inside(shard, (inst, s) => {
        const inner = inst as unknown as Inner;
        inner.hasE2eeTablesMemo = true;
        inner.catalogKnown = false;
        s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'catalog_registered'");
        inner.registerInCatalog = async () => void (inner.catalogKnown = up);
      });
      return ids;
    });
    await until("the deferral", async () => (await dueMeta(shard)).due_deferred_until !== undefined);
    up = true;
    await call("mutation", shard, "t:mark");
    await until("the delivery, before the deferral's end", () => count(id!) === 1);
    expect(await dueMeta(shard)).toEqual({});
  });

  it("IndexNotReady: a deploy that adds .due to rows already due delivers them once the backfill ends, in one batch", async () => {
    const shard = "due:staged";
    deploy(withTables({ ...tables, sessions: defineTable(expiry) }));
    await restart(shard).catch(() => {});
    const ids = await put(shard, "sessions", Array.from({ length: 9 }, (_, i) => ({ expiresAt: Date.now() - 1000 + i })));
    deploy(dueConfig);
    await restart(shard);
    await rows(shard, "plain");
    await until("the delivery", () => of("sessions").length > 0);
    // `backfillChunk` is 2: five backfill turns came first, none of them delivering.
    expect(of("sessions").map((c) => c.ids)).toEqual([ids]);
    expect(await inside(shard, (inst) => (inst as unknown as { stats: { backfillSteps: number } }).stats.backfillSteps)).toBeGreaterThanOrEqual(4);
    expect(await entries(shard)).toEqual([]);
  });

  it("a deploy that adds .due to few rows already due delivers them with no backfill turn first (#503)", async () => {
    const shard = "due:built";
    deploy(withTables({ ...tables, sessions: defineTable(expiry) }));
    await restart(shard).catch(() => {});
    const ids = await put(shard, "sessions", Array.from({ length: 9 }, (_, i) => ({ expiresAt: Date.now() - 1000 + i })));
    const { indexBuildBudget: _off, ...byDefault } = dueConfig;
    deploy(byDefault);
    await restart(shard);
    await rows(shard, "plain");
    await until("the delivery", () => of("sessions").length > 0);
    expect(of("sessions").map((c) => c.ids)).toEqual([ids]);
    expect(await inside(shard, (inst) => (inst as unknown as { stats: { backfillSteps: number } }).stats.backfillSteps)).toBe(0);
    await until("the end of it", async () => (await entries(shard)).length === 0);
  });

  /** Makes the shard's commits of due batches fail as the replicated cap and `ember replicas migrate`'s pause do. */
  const refuseCommits = (shard: string, refuse: (changes: number) => Error | null) =>
    inside(shard, (inst) => {
      const inner = inst as unknown as { recordCommit(changes: unknown[], ...rest: unknown[]): number };
      const real = (Object.getPrototypeOf(inner) as typeof inner).recordCommit;
      inner.recordCommit = function (this: unknown, changes, ...rest) {
        const e = dueRunning(inst) ? refuse(changes.length) : null;
        if (e) throw e;
        return real.call(this as typeof inner, changes, ...rest);
      };
    });
  const dueRunning = (inst: Shard) => (inst as unknown as { due: { running: unknown } }).due.running !== null;

  /** Notes the shard's `due_*` meta and entries where a pause is recorded: it ends 500 ms later. */
  const notePauses = async (shard: string): Promise<Array<{ meta: string[]; entries: unknown[] }>> => {
    const noted: Array<{ meta: string[]; entries: unknown[] }> = [];
    await inside(shard, (inst, s) => {
      const due = dueOf(inst) as unknown as { pause(item: unknown, until: number): void };
      const real = (Object.getPrototypeOf(due) as typeof due).pause;
      due.pause = function (this: unknown, item, until) {
        real.call(this as typeof due, item, until);
        const all = (q: string) => s.storage.sql.exec(q).toArray();
        noted.push({
          meta: all("SELECT k FROM _ember_rt_meta WHERE k LIKE 'due\\_deferred\\_%' ESCAPE '\\'").map((r) => String(r.k)),
          entries: all("SELECT 1 FROM sqlite_master WHERE name = '_ember_due'").length ? all("SELECT * FROM _ember_due") : [],
        });
      };
    });
    return noted;
  };

  it("the replicated cap: the first half runs again at once, the rest waits uncharged; one row alone is charged", async () => {
    const shard = "due:cap";
    await rows(shard, "plain");
    // There before the rows are: they are due 400 ms later.
    await refuseCommits(shard, (n) => (n > 2 ? new EmberError("LimitExceeded", "over the cap") : null));
    const at = Date.now() + 400;
    const ids = await put(shard, "tasks", Array.from({ length: 8 }, (_, i) => ({ state: "leased", at: at - 10 + i / 10 })));
    const charged: Entry[][] = [];
    await until("all of them", async () => (await rows(shard, "tasks")).every((r) => r.state === "queued"));
    charged.push(await entries(shard));
    expect(charged).toEqual([[]]);
    expect(of("tasks").filter((c) => c.ids.length <= 2).flatMap((c) => c.ids).sort()).toEqual([...ids].sort());
    await refuseCommits(shard, () => new EmberError("LimitExceeded", "over the cap"));
    const [one] = await put(shard, "tasks", [{ state: "leased", at: Date.now() - 1 }]);
    await until("charged", async () => (await entries(shard)).some((e) => e.id === one && e.state === "parked"));
    expect((await entries(shard))[0]).toMatchObject({ attempts: 3, last_error: expect.stringMatching(/over the cap/) });
  });

  it("a commit refused after the post-check wrote its first entry: rolled back with its table, then charged", async () => {
    const shard = "due:cap-left-due";
    on.solo = () => null;
    await refuseCommits(shard, () => new EmberError("LimitExceeded", "over the cap"));
    const [id] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    expect(await entries(shard)).toMatchObject([{ id, attempts: 2, last_error: expect.stringMatching(/over the cap/) }]);
    expect(count(id!)).toBe(2);
  });

  it("the replication pause runs the handler once, whatever the batch's size", async () => {
    const shard = "due:pause-batch";
    await rows(shard, "plain");
    await hold(shard);
    const ids = await put(shard, "tasks", Array.from({ length: 8 }, (_, i) => ({ state: "leased", at: Date.now() - 100 + i })));
    // Not one turn before the refusal and the look at it are there.
    const noted = await byHand(shardStub(shard), async () => {
      await restart(shard);
      let refusals = 0;
      await refuseCommits(shard, () => (refusals++ === 0 ? new EmberError("Unavailable", "paused", { reason: "maintenance", retryAfterMs: 500 }) : null));
      const pauses = await notePauses(shard);
      await rows(shard, "plain");
      return pauses;
    });
    await until("the delivery", async () => (await rows(shard, "tasks")).every((r) => r.state === "queued"));
    expect(noted).toEqual([{ meta: [expect.stringMatching(/^due_deferred_until:tasks\.by_state_at#/)], entries: [] }]);
    // Once for the refusal, once for the delivery: whole both times.
    expect(of("tasks").map((c) => c.ids)).toEqual([ids, ids]);
    expect(await entries(shard)).toEqual([]);
  });

  it("the replication pause: the binding waits its retryAfterMs, uncharged", async () => {
    const shard = "due:pause";
    await rows(shard, "plain");
    let refusals = 0;
    await refuseCommits(shard, () => (refusals++ === 0 ? new EmberError("Unavailable", "paused", { reason: "maintenance", retryAfterMs: 500 }) : null));
    const noted = await notePauses(shard);
    const [id] = await put(shard, "tasks", [{ state: "leased", at: Date.now() - 1 }]);
    await until("the delivery", async () => (await rows(shard, "tasks"))[0]!.state === "queued");
    expect(noted).toEqual([{ meta: [expect.stringMatching(/^due_deferred_until:tasks\.by_state_at#/)], entries: [] }]);
    const [first, second] = of("tasks");
    expect(count(id!)).toBe(2);
    expect(second!.now - first!.now).toBeGreaterThanOrEqual(500);
    expect(await dueMeta(shard)).toEqual({});
  });
});

// ------------------------------------------------------------------ §6, §7.3

describe("lifecycle", () => {
  it("a deploy that removes a binding drops its entries, marker, suspects and deferral", async () => {
    const shard = "due:removed";
    on.sessions = () => null;
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    const binding = (await inspectDue(shard, "sessions")).binding;
    await inside(shard, (_i, s) => {
      const set = (k: string, val: string) => s.storage.sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES (?, ?)", k, val);
      set("due_inflight", JSON.stringify({ batches: 1, crashes: 3, items: [{ binding, ids: [id] }] }));
      set("due_solo", JSON.stringify([binding]));
      set(`due_deferred_until:${binding}`, String(Date.now() + 60_000));
    });
    deploy(withTables({ ...tables, sessions: sessionsTable() }));
    calls.length = 0;
    await restart(shard);
    await rows(shard, "sessions");
    expect(await entries(shard)).toEqual([]);
    expect(await dueMeta(shard)).toEqual({});
    await sleep(100);
    expect(calls).toEqual([]);
    expect(await alarmOf(shard)).toBe(await maintOf(shard));
  });

  it("the arm walk: `POST due/arm` wakes a shard the deploy left asleep with rows already due, and only arms one with none", async () => {
    const [shard, quiet] = ["due:walk", "due:walk-quiet"];
    deploy(withTables({ ...tables, sessions: sessionsTable() }));
    const ids = await put(shard, "sessions", [{ expiresAt: 1 }, { expiresAt: 2 }]);
    await put(quiet, "sessions", [{ expiresAt: null }]);
    for (const s of [shard, quiet]) {
      await sql(s, "DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
      await inside(s, (_i, state) => state.storage.deleteAlarm());
      await restart(s);
    }
    deploy(dueConfig);
    // Nothing wakes the shard: the rows wait.
    await sleep(300);
    expect(calls).toEqual([]);
    const at = Date.now();
    const { status, body } = await arm({ shard });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, shard, bindings: expect.arrayContaining([expect.stringMatching(/^sessions\.by_expiresAt#/)]) as string[], armed: expect.any(Number) as number, refused: null, parked: {} });
    expect(body.armed).toBeGreaterThanOrEqual(at);
    await until("the drain", () => ids.every((id) => count(id) === 1));

    expect((await arm({ shard: quiet })).body).toMatchObject({ armed: null, refused: null });
    // Asked again: the same answer, nothing delivered twice.
    expect((await arm({ shard })).body).toMatchObject({ armed: null, refused: null });
    expect(calls).toHaveLength(1);

    // A row due later: its time.
    const later = Date.now() + 3_600_000;
    await put(quiet, "sessions", [{ expiresAt: later }]);
    expect((await arm({ shard: quiet })).body.armed).toBe(later);
  });

  it("`due/arm` answers a refused shard's error, arms nothing there, and checks its input", async () => {
    const shard = "due:walk-refused";
    await put(shard, "plain", [{ n: 1 }]);
    await put(shard, "sessions", [{ expiresAt: Date.now() + 3_600_000 }]);
    await restart(shard);
    deploy(withTables({ ...tables, plain: defineTable({ n: v.string() }) }));
    expect((await arm({ shard })).body).toMatchObject({ ok: true, armed: null, refused: { code: "MigrationRefused" } });
    deploy(dueConfig);
    expect(await arm({ shard: "no shard" })).toMatchObject({ status: 400, body: { error: { code: "bad_shard" } } });
    expect(await arm({})).toMatchObject({ status: 400, body: { error: { code: "bad_shard" } } });
    expect(await arm("not an object")).toMatchObject({ status: 400, body: { error: { code: "bad_request" } } });
    expect((await arm(null, "GET")).status).toBe(405);
    expect((await arm({ shard }, "POST", "wrong")).status).toBe(401);
  });

  it("`due/arm` releases a lease whose job is gone (a rollback of the runtime ended it unseen) and arms for its row", async () => {
    const shard = "due:walk-lease";
    on.sessions = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(3_600_000, ref("t:work"), { id: ids[0], fields: {} }) });
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("leased", async () => (await entries(shard))[0]?.state === "leased");
    // While its job runs there is nothing to arm for, and the lease stays.
    expect((await arm({ shard })).body).toMatchObject({ armed: null, refused: null });
    expect(await entries(shard)).toMatchObject([{ id, state: "leased" }]);
    await sql(shard, "DELETE FROM _jobs WHERE job_id IN (SELECT job_id FROM _ember_due)");
    delete on.sessions;
    calls.length = 0;
    const { body } = await arm({ shard });
    expect(body.armed).toEqual(expect.any(Number));
    await until("the delivery", () => count(id!) === 1);
    expect(await entries(shard)).toEqual([]);
  });

  it("a component's own due table is delivered to the component's handler", async () => {
    const shard = "due:component";
    await call("mutation", shard, "box:add", { at: Date.now() - 1 });
    await until("the sweep", () => of("box").length === 1);
    expect(await call("query", shard, "box:count")).toBe(0);
  });

  /** `tables` with one more: another schema version, the bindings as they were. */
  const nextVersion = () => deploy(withTables({ ...tables, extra: defineTable(plain) }));

  it("rollback: entries nobody maintained are dropped on the way forward; a lease whose job still runs is kept", async () => {
    const shard = "due:rolled-back";
    on.sessions = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(3_600_000, ref("t:work"), { id: ids[0], fields: {} }) });
    const leased: string[] = [];
    for (let i = 0; i < 2; i++) {
      leased.push(...(await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }])));
      await until("leased", async () => (await entries(shard)).filter((e) => e.state === "leased").length === i + 1);
    }
    const [ended, live] = leased as [string, string];
    on.solo = () => null;
    const [parked] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard)).some((e) => e.state === "parked"));
    const jobs = new Map((await sql<{ id: string; job_id: string }>(shard, "SELECT id, job_id FROM _ember_due WHERE job_id IS NOT NULL")).map((r) => [r.id, r.job_id]));
    // A runtime that knows nothing of due rows serves the shard: a job ends, a row moves, no entry follows them.
    await inside(shard, (inst) => {
      const due = dueOf(inst) as unknown as { onChanges(): void; jobEnded(): void };
      due.onChanges = due.jobEnded = () => {};
    });
    await call("mutation", shard, "t:cancel", { id: jobs.get(ended) });
    await patch(shard, parked!, { at: Date.now() - 1 });
    await sql(shard, "UPDATE _ember_rt_meta SET v = 'the older version' WHERE k = 'schema_version'");
    // Forward again.
    for (const k of Object.keys(on)) delete on[k];
    calls.length = 0;
    nextVersion();
    await wake(shard);
    await until("the parked row and the ended lease's", () => count(parked!) === 1 && count(ended) === 1);
    expect(await entries(shard)).toMatchObject([{ id: live, state: "leased", rewritten: 1 }]);
    expect(count(live)).toBe(0);
    await call("mutation", shard, "t:cancel", { id: jobs.get(live) });
    await until("the live lease's row, once its job ended", () => count(live) === 1);
    expect(await entries(shard)).toEqual([]);
  });

  it("a deploy that leaves the binding as it was keeps its entries, and releases a lease whose job is gone", async () => {
    const shard = "due:next-version";
    on.solo = () => null;
    const [parked] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    on.sessions = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(3_600_000, ref("t:work"), { id: ids[0], fields: {} }) });
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("leased", async () => (await entries(shard)).some((e) => e.state === "leased"));
    await sql(shard, "DELETE FROM _jobs WHERE job_id IN (SELECT job_id FROM _ember_due)");
    delete on.sessions;
    calls.length = 0;
    nextVersion();
    await wake(shard);
    await until("the lease's row", () => count(id!) === 1);
    expect(await entries(shard)).toMatchObject([{ id: parked, state: "parked", attempts: 2 }]);
    expect(count(parked!)).toBe(0);
  });

  it("a refused migration keeps an alarm for the due rows, so the deploy that fixes the schema finds them", async () => {
    const shard = "due:refused";
    await put(shard, "plain", [{ n: 1 }]);
    const due = Date.now() + 700;
    const [id] = await put(shard, "sessions", [{ expiresAt: due }]);
    // A required field that the stored rows lack.
    deploy(withTables({ ...tables, plain: defineTable({ n: v.number(), must: v.string() }) }));
    await restart(shard);
    await until("refused", async () => (await shardStub(shard).status(shard)).migrationError !== null);
    await until("the due alarm", () => alarmsOf(shard).some((a) => a.at >= due)); // it may have fired already
    await until("armed again", async () => (await alarmOf(shard)) !== null);
    const at = (await alarmOf(shard))!;
    expect(at - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(at - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    expect(calls).toEqual([]);
    nextVersion();
    await restart(shard);
    await inside(shard, (_i, s) => s.storage.setAlarm(Date.now())); // its time comes
    await until("the delivery", () => count(id!) === 1);
  });

  describe("with Auth commands (#235)", () => {
    /** The users renamed by the calls the stand-in Auth DO got, in order. */
    const sent: string[] = [];
    type Apply = NonNullable<NonNullable<EmberConfig["auth"]>["commands"]>["apply"];
    const answer: Apply = async (_env, _target, _source, batch) => {
      sent.push(...batch.map((c) => (c.where as Array<{ value: string }>)[0]!.value));
      return batch.map((c) => ({ id: c.id, ok: true as const }));
    };
    const withAuth = (c: EmberConfig, apply: Apply = answer, backoffMs = 20): EmberConfig => ({ ...c, auth: { ...config.auth!, commands: { apply } }, authCommands: { backoffBaseMs: backoffMs, backoffMaxMs: backoffMs } });
    /** The commands waiting; null while the shard has no table for them. */
    const waiting = (shard: string) =>
      inside(shard, (_i, s) => (s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_auth_commands'").toArray().length ? s.storage.sql.exec("SELECT * FROM _ember_auth_commands").toArray().length : null));
    beforeEach(() => void (sent.length = 0));

    it("a due handler's commands commit with its batch, and the same turn sends them", async () => {
      const shard = "due:commands";
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      deploy(withAuth(dueConfig, async (...a) => (await held, answer(...a))));
      on.sessions = (ctx, ids, now) => (ids.forEach((id) => rename(ctx, id)), take.sessions!(ctx, ids, now));
      const ids = await put(shard, "sessions", [{ expiresAt: Date.now() - 2 }, { expiresAt: Date.now() - 1 }]);
      await until("the batch", () => ids.every((id) => count(id) === 1));
      expect(await waiting(shard)).toBe(2);
      expect((await rows(shard, "sessions")).map((r) => r.expiresAt)).toEqual([null, null]);
      release();
      await until("the commands' answer", async () => (await waiting(shard)) === 0);
      expect(sent).toEqual(ids);
      expect(alarmsOf(shard)).toHaveLength(1);
      expect(of("sessions")).toHaveLength(1);
    });

    it("a batch that rolls back leaves no command, not even their table; its retry's are sent once", async () => {
      const shard = "due:commands-rollback";
      deploy(withAuth(dueConfig));
      await rows(shard, "plain");
      const look = await inside(shard, (_i, s) => {
        const all = (q: string) => s.storage.sql.exec(q).toArray();
        const has = (table: string) => all(`SELECT 1 FROM sqlite_master WHERE name = '${table}'`).length > 0;
        return () => ({
          attempts: has("_ember_due") ? ((all("SELECT attempts FROM _ember_due")[0]?.attempts as number | undefined) ?? null) : null,
          waiting: has("_ember_auth_commands") ? all("SELECT 1 FROM _ember_auth_commands").length : null,
          sent: sent.length,
        });
      });
      // What each call finds, before it writes: what the rollback of the one before left.
      const found: Array<{ attempts: number | null; waiting: number | null; sent: number }> = [];
      on.sessions = (ctx, ids, now) => {
        found.push(look());
        ids.forEach((id) => rename(ctx, id));
        if (found.length === 1) throw new Error("after its commands");
        if (found.length === 2) return { leaseJob: "no such job" }; // refused once the handler ended
        return take.sessions!(ctx, ids, now);
      };
      const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
      await until("the retry's command", async () => sent.length > 0 && (await waiting(shard)) === 0);
      expect(found).toEqual([
        { attempts: null, waiting: null, sent: 0 },
        { attempts: 1, waiting: null, sent: 0 },
        { attempts: 2, waiting: null, sent: 0 },
      ]);
      expect(sent).toEqual([id]);
      expect(await entries(shard)).toEqual([]);
      // No turn died reading a table the rollback took away (the fallback alarm would have hidden it, 2 s later).
      expect(alarmsOf(shard).filter((a) => a.threw)).toEqual([]);
    });

    it("a refused shard sends none and waits its floor, though they are due; the boot that migrates arms for them", async () => {
      const shard = "due:commands-refused";
      const noDue = { plain: defineTable(plain) };
      let up = false;
      let tries = 0;
      const auth = (t: Record<string, unknown>) => withAuth(withTables(t), async (...a) => (tries++, up ? answer(...a) : Promise.reject(new Error("the Auth DO is down"))), 3_600_000);
      deploy(auth(noDue));
      await put(shard, "plain", [{ n: 1 }]);
      await call("mutation", shard, "t:rename", { user: "u1" });
      await until("the failed call", async () => tries === 1 && (await sql(shard, "SELECT * FROM _ember_auth_cmd_pairs")).length === 1);
      deploy(auth({ plain: defineTable({ n: v.number(), must: v.string() }) }));
      await restart(shard);
      await until("refused", async () => (await shardStub(shard).status(shard)).migrationError !== null);
      up = true;
      alarms.length = 0;
      await inside(shard, (_i, s) => {
        s.storage.sql.exec("UPDATE _ember_auth_cmd_pairs SET next_at = 0"); // its backoff is over
        return s.storage.setAlarm(Date.now());
      });
      await until("the refused turn", () => alarmsOf(shard).length > 0);
      await until("armed again", async () => (await alarmOf(shard)) !== null);
      expect((await alarmOf(shard))! - Date.now()).toBeGreaterThan(4 * 60_000);
      expect([tries, alarmsOf(shard).length]).toEqual([1, 1]);
      // The next deploy migrates it: its boot moves that alarm to now.
      deploy(auth({ ...noDue, more: defineTable(plain) }));
      await restart(shard);
      await shardStub(shard).status(shard);
      await until("the send", async () => (await waiting(shard)) === 0);
      expect(sent).toEqual(["u1"]);
    });
  });

  it("an import delivers nothing before its end, then the due rows it wrote; it ends the entry of a row it rewrites", async () => {
    const shard = "due:import";
    on.sessions = () => null;
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    delete on.sessions;
    calls.length = 0;
    const [row] = await rows(shard, "sessions");
    const stub = importing(shard);
    expect(await stub.importBegin(shard, { tables: ["sessions"] })).toMatchObject({ ok: true });
    const t0 = Date.now();
    expect(await stub.importBatch(shard, { table: "sessions", docs: [{ ...row, expiresAt: t0 - 5 }] })).toMatchObject({ ok: true, value: { written: 1 } });
    expect(await entries(shard)).toEqual([]);
    // A row of a table outside the import waits too: its handler may read an imported one.
    const [other] = await put(shard, "solo", [{ at: Date.now() - 1 }]);
    const held = (await inspectDue(shard, "sessions")).deferredUntil!;
    expect(held).toBeGreaterThanOrEqual(t0 + DUE_IMPORT_HOLD_MS);
    // The deferral is durable: neither a restart nor an alarm that fires meanwhile delivers.
    await wake(shard);
    alarms.length = 0;
    await inside(shard, (_i, s) => s.storage.setAlarm(Date.now()));
    await until("a turn", () => alarmsOf(shard).length > 0);
    await until("armed for the deferral's end or the tick", async () => (await alarmOf(shard)) === Math.min(held, await maintOf(shard)));
    expect(calls).toEqual([]);
    await stub.importFinish(shard);
    await until("the imported row and the other", () => count(id!) === 1 && count(other!) === 1);
    expect(await dueMeta(shard)).toEqual({});
    expect(await entries(shard)).toEqual([]);
    expect((await rows(shard, "sessions"))[0]!.expiresAt).toBeNull();
  });

  it("a request of a plan: the same, from the first one on, which writes the table again; a copy of it that comes after the import holds nothing (#223)", async () => {
    const shard = "due:import-load";
    on.sessions = () => null;
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    delete on.sessions;
    calls.length = 0;
    const [row] = await rows(shard, "sessions");
    const at = Date.now() - 60_000;
    const created = makeId("sessions", at, Math.random);
    const load = () => importing(shard).importLoad(shard, { plan: "p", number: 1, tables: [{ table: "plain", docs: [] }, { table: "sessions", docs: [{ ...row, expiresAt: at }, { _id: created, _creationTime: at, expiresAt: at }] }], blobs: true });
    const t0 = Date.now();
    expect(await load()).toMatchObject({ ok: true, value: { state: "applied", tables: [{ written: 0 }, { written: 2 }] } });
    expect(await entries(shard)).toEqual([]);
    const held = Number((await dueMeta(shard)).due_import_until);
    expect(held).toBeGreaterThanOrEqual(t0 + DUE_IMPORT_HOLD_MS);
    expect(await alarmOf(shard)).toBe(Math.min(held, await maintOf(shard)));
    expect(calls).toEqual([]);
    // Nobody finishes it: its time comes, for the same instance, which has read the table as it was stored before.
    await inside(shard, (_i, s) => {
      s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'due_import_until'");
      return s.storage.setAlarm(Date.now());
    });
    await until("both rows", () => count(id!) === 1 && count(created) === 1);
    await until("the deferral's end", async () => (await dueMeta(shard)).due_import_until === undefined);
    expect(await load()).toMatchObject({ ok: true, value: { state: "applied" } });
    expect(await dueMeta(shard)).toEqual({});
    expect((await rows(shard, "sessions")).map((r) => r.expiresAt)).toEqual([null, null]);
  });

  it.each(["batch", "load"])("an abandoned import: each %s renews the deferral, the alarm is set for its end, and the rows are delivered then", async (how) => {
    const shard = `due:import-abandoned-${how}`;
    const [a] = await put(shard, "sessions", [{ expiresAt: null }]);
    const [row] = await rows(shard, "sessions");
    const stub = importing(shard);
    let number = 0;
    const send = (docs: unknown[]) => (how === "load" ? stub.importLoad(shard, { plan: "p", number: ++number, tables: [{ table: "sessions", docs }], blobs: true }) : stub.importBatch(shard, { table: "sessions", docs }));
    await stub.importBegin(shard, { tables: ["plain", "sessions"] });
    await send([row]); // nothing due: the minimum is read and cached
    const first = Number((await dueMeta(shard)).due_import_until);
    await sleep(20);
    await send([{ ...row, expiresAt: Date.now() - 5 }]);
    const last = Number((await dueMeta(shard)).due_import_until);
    expect(last).toBeGreaterThan(first);
    expect(await alarmOf(shard)).toBe(last);
    // Its time comes.
    await sql(shard, "UPDATE _ember_rt_meta SET v = ? WHERE k = 'due_import_until'", String(Date.now() - 1));
    await wake(shard);
    await until("the delivery", () => count(a!) === 1);
    expect(await dueMeta(shard)).toEqual({});
  });

  it("an import that begins while a turn waits for its sync stops the turn's batches, uncharged", async () => {
    const shard = "due:import-in-turn";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    let began = false;
    dueTest.duringSync = async () => {
      delete dueTest.duringSync;
      began = (await importing(shard).importBegin(shard, { tables: ["plain"] })).ok;
    };
    await wake(shard);
    await until("the import", () => began);
    await until("the turn's end", async () => (await dueMeta(shard)).due_inflight === undefined);
    expect(calls).toEqual([]);
    expect(await entries(shard)).toEqual([]);
    await importing(shard).importFinish(shard);
    await until("the delivery", () => count(id!) === 1);
  });

  it("importBegin converts a table's storage: a row an abandoned import created is found by the same instance", async () => {
    const shard = "due:import-storage";
    // A delivery first: the instance has read the table's compact storage.
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("the first delivery", () => count(id!) === 1);
    await until("the end of the turn", async () => (await alarmOf(shard)) === (await maintOf(shard)));
    const stub = importing(shard);
    expect(await stub.importBegin(shard, { tables: ["sessions"] })).toMatchObject({ ok: true, value: { converted: ["sessions"] } });
    const at = Date.now() - 60_000;
    const created = makeId("sessions", at, Math.random);
    expect(await stub.importBatch(shard, { table: "sessions", docs: [{ _id: created, _creationTime: at, expiresAt: at }] })).toMatchObject({ ok: true, value: { written: 1 } });
    // No `importFinish`: the deferral's time comes.
    await inside(shard, (_i, s) => {
      s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'due_import_until'");
      return s.storage.setAlarm(Date.now());
    });
    await until("the delivery", () => count(created) === 1);
  });

  it("a backfill whose last step converts a table's storage: the instance forgets how it was stored", async () => {
    const shard = "due:compacted";
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("the delivery", () => count(id!) === 1);
    const known = await inside(shard, (i) => {
      const s = i as unknown as { engine: { backfillStep: unknown }; backfillTurn(): void; due: { store: { storages: Map<string, unknown> } } };
      const before = s.due.store.storages.has("sessions");
      s.engine.backfillStep = () => ({ done: true, processed: 0, indexReady: false, compacted: ["sessions"] });
      s.backfillTurn();
      return [before, s.due.store.storages.has("sessions")];
    });
    expect(known).toEqual([true, false]);
  });

  it("a restore to a point before the shard's first entry: the runtime table is gone and the due rows are delivered", async () => {
    const shard = "due:restored-table";
    on.sessions = () => null;
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await until("parked", async () => (await entries(shard))[0]?.state === "parked");
    delete on.sessions;
    calls.length = 0;
    // Local workerd has no PITR: the database an earlier bookmark would bring back, under the live object.
    await sql(shard, "DROP TABLE _ember_due");
    await (shardStub(shard) as unknown as Shard).restoreFinish(shard, { nonce: "due", instance: "another", rows: [], undo: null, bookmark: "b", label: "due" });
    await until("the delivery", () => count(id!) === 1);
  });

  it("rows that became due without an alarm (a restored database) are delivered by the shard's next wake", async () => {
    const shard = "due:restored";
    await rows(shard, "plain");
    await hold(shard);
    const [id] = await put(shard, "sessions", [{ expiresAt: Date.now() - 1 }]);
    await sleep(100);
    expect(calls).toEqual([]);
    await wake(shard);
    await until("the delivery", () => count(id!) === 1);
  });

  it("an overdue job keeps its alarm when a request wakes the shard before the platform's retry, with a due row an hour away", async () => {
    const shard = "due:wake-job";
    const [id] = await put(shard, "plain", [{ n: 1 }]);
    await put(shard, "sessions", [{ expiresAt: Date.now() + 3_600_000 }]);
    // The alarm's first try fails: the platform holds its retry (about 2 s), and the stored time is in the past.
    let failed = 0;
    await inside(shard, (inst) => {
      (inst as unknown as { alarm(): Promise<void> }).alarm = () => {
        failed++;
        return Promise.reject(new Error("the first try fails"));
      };
    });
    await call("mutation", shard, "t:later", { ms: 0, id });
    await until("the first try", () => failed > 0);
    await wake(shard);
    const at = await alarmOf(shard);
    expect(at === null || at <= alarmTime(Date.now())).toBe(true);
    await until("the job", async () => (await sql(shard, "SELECT 1 FROM _jobs WHERE state = 'pending'")).length === 0);
  });

  it("a job scheduled by a commit the shard does not survive keeps its alarm", async () => {
    const shard = "due:killed-publish";
    const [id] = await put(shard, "plain", [{ n: 1 }]);
    await noTick(shard);
    await wake(shard); // nothing in memory remembers the alarm that `noTick` deleted
    await inside(shard, (inst, s) => {
      const i = inst as unknown as { publish(): void; armAlarm(): void };
      // `publish` re-runs subscriptions: a likely place for a kill. What was committed is on disk, the rest of the turn never runs.
      i.publish = () => {
        i.armAlarm = () => undefined;
        void s.storage.sync().then(() => s.abort("killed in publish"));
      };
    });
    // Sooner than the hourly tick, which the same commit may arm: only the job explains this alarm.
    await call("mutation", shard, "t:later", { ms: 60_000, id }).catch(() => undefined);
    await sleep(50);
    const jobs = await sql<{ run_at: number }>(shard, "SELECT run_at FROM _jobs WHERE state = 'pending'");
    expect(jobs).toEqual([{ run_at: expect.any(Number) as number }]);
    expect(await alarmOf(shard)).toBe(jobs[0]!.run_at);
  });

  it("the fallback's delays: 2 s doubling, at most 60 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 100].map(dueFallbackMs)).toEqual([2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });
});

// ------------------------------------------------------------------ the operator (§5.4, §10; level 40)

describe("operations", () => {
  const list = async (shard: string, table: string) => ((await admin(`due?shard=${shard}`)).body.value as DueListed[]).find((d) => d.table === table)!;
  const parkedPage = async (shard: string, qs = "") => (await admin(`due/parked?shard=${shard}&table=sessions&index=by_expiresAt${qs}`)).body.value as DueParkedPage;
  const retry = (shard: string, o: Record<string, unknown> = {}) => admin("due/retry", { shard, table: "sessions", index: "by_expiresAt", ...o });
  /** `n` rows of `sessions` parked by a handler that leaves them due; their due times are 1, 2, 3... */
  const park = async (shard: string, n: number): Promise<string[]> => {
    on.sessions = () => null;
    const ids = await put(shard, "sessions", Array.from({ length: n }, (_, i) => ({ expiresAt: i + 1 })));
    await until("parked", async () => (await entries(shard)).filter((e) => e.state === "parked").length === n);
    delete on.sessions;
    calls.length = 0;
    return ids;
  };

  it("`GET due` lists each binding: its next time, the rows due now, and what is held back", async () => {
    const shard = "due:ops-list";
    const later = Date.now() + 3_600_000;
    await hold(shard);
    await put(shard, "sessions", [{ expiresAt: 1 }, { expiresAt: 2 }, { expiresAt: later }]);
    expect(await list(shard, "sessions")).toMatchObject({ index: "by_expiresAt", fn: "t:sessions", next: 1, dueNow: 2, retrying: 0, leased: 0, parked: 0, halted: false, deferredUntil: null, ready: true });
    expect(await list(shard, "coal")).toMatchObject({ next: null, dueNow: 0 });
    // Rows in a retry's wait, parked or leased are not deliverable now.
    const binding = (await inspectDue(shard, "sessions")).binding;
    const [a, b, c] = await put(shard, "sessions", [{ expiresAt: 3 }, { expiresAt: 4 }, { expiresAt: 5 }]);
    await inside(shard, (_i, s) => {
      for (const d of DUE_DDL) s.storage.sql.exec(d);
      for (const [id, state, next] of [[a, "parked", null], [b, "leased", null], [c, "retry", later]] as const) s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, next_at, updated_at) VALUES (?, ?, ?, 1, ?, 0)", binding, id!, state, next);
    });
    // The live instance has not seen what was written under it; its hold stays, so nothing is delivered meanwhile.
    await inside(shard, (inst) => {
      const { due } = inst as unknown as { due: { states: Array<{ cache: unknown; entries: unknown }>; store: { reset(): void } } };
      for (const st of due.states) st.cache = st.entries = undefined;
      due.store.reset();
    });
    expect(await list(shard, "sessions")).toMatchObject({ retrying: 1, leased: 1, parked: 1, dueNow: 2 });
    // Its wait over, the retry is due like the others.
    await sql(shard, "UPDATE _ember_due SET next_at = 1 WHERE state = 'retry'");
    expect(await list(shard, "sessions")).toMatchObject({ retrying: 1, leased: 1, parked: 1, dueNow: 3 });
    expect(calls).toEqual([]);
  });

  it("an index being built is listed as such, with no next time and nothing due, until its backfill ends", async () => {
    const shard = "due:ops-staged";
    deploy(withTables({ ...tables, sessions: defineTable(expiry) }));
    await restart(shard).catch(() => {});
    const ids = await put(shard, "sessions", Array.from({ length: 9 }, () => ({ expiresAt: Date.now() - 1000 })));
    deploy(dueConfig);
    await restart(shard);
    // `backfillChunk` is 2: the call that boots the shard finds the index still being built.
    expect(await list(shard, "sessions")).toMatchObject({ ready: false, next: null, dueNow: 0 });
    expect(await list(shard, "solo")).toMatchObject({ ready: true });
    await until("the delivery", () => ids.every((id) => count(id) === 1));
    expect(await list(shard, "sessions")).toMatchObject({ ready: true, next: null, dueNow: 0 });
  });

  it("`GET due/parked` pages through the parked rows with their due time, attempts and error", async () => {
    const shard = "due:ops-parked";
    const ids = await park(shard, 5);
    const first = await parkedPage(shard, "&limit=2");
    expect(first.rows).toHaveLength(2);
    const second = await parkedPage(shard, `&limit=2&cursor=${first.cursor}`);
    const last = await parkedPage(shard, `&limit=2&cursor=${second.cursor}`);
    expect(last.cursor).toBeNull();
    const all = [...first.rows, ...second.rows, ...last.rows];
    expect(all.map((r) => r.id)).toEqual([...ids].sort());
    for (const r of all) expect(r).toEqual({ id: r.id, due: ids.indexOf(r.id) + 1, attempts: 3, lastError: "left due", parkedAt: expect.any(Number) as number });
    // Exactly one page: no cursor to an empty one.
    expect((await parkedPage(shard, "&limit=5")).cursor).toBeNull();
    expect((await arm({ shard })).body.parked).toEqual({ [(await inspectDue(shard, "sessions")).binding]: 5 });
  });

  it("`POST due/retry` delivers the parked rows it names, then all of them, each a new episode", async () => {
    const shard = "due:ops-retry";
    const ids = await park(shard, 3);
    expect((await retry(shard, { ids: [ids[1], "no-such-row"] })).body).toEqual({ ok: true, value: { retried: 1 } });
    await until("the row's delivery", () => count(ids[1]!) === 1);
    expect((await entries(shard)).map((e) => e.id).sort()).toEqual([ids[0]!, ids[2]!].sort());
    // Still broken: the retried rows get every attempt again, then park again.
    on.sessions = () => null;
    expect((await retry(shard)).body).toEqual({ ok: true, value: { retried: 2 } });
    await until("parked again", async () => (await entries(shard)).filter((e) => e.state === "parked").length === 2);
    expect([count(ids[0]!), count(ids[2]!)]).toEqual([3, 3]);
    delete on.sessions;
    expect((await retry(shard)).body).toEqual({ ok: true, value: { retried: 2 } });
    await until("the end", async () => (await entries(shard)).length === 0);
    expect((await retry(shard)).body).toEqual({ ok: true, value: { retried: 0 } });
  });

  it("a retry on a restarted shard wakes it for the rows, and ends a halt", async () => {
    const shard = "due:ops-halt";
    const ids = await put(shard, "sessions", Array.from({ length: DUE_PARKED_MAX }, () => ({ expiresAt: null })));
    const binding = (await inspectDue(shard, "sessions")).binding;
    await inside(shard, (inst, s) => {
      for (const d of DUE_DDL) s.storage.sql.exec(d);
      dueOf(inst).onChanges = () => {}; // due without the write rules, which would end their entries
      for (const id of ids) s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, parked_at, updated_at) VALUES (?, ?, 'parked', 3, 0, 0)", binding, id);
    });
    for (const id of ids.slice(0, 2)) await patch(shard, id, { expiresAt: 1 });
    await restart(shard);
    const failed = vi.spyOn(console, "error");
    expect(await list(shard, "sessions")).toMatchObject({ halted: true, parked: DUE_PARKED_MAX, dueNow: 0 });
    for (let i = 0; i < 2; i++) await arm({ shard });
    // The terminal (and the logs) say so, once per wake.
    expect(failed.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("halted"))).toEqual([`ember: due index sessions.by_expiresAt halted: ${DUE_PARKED_MAX} parked rows (t:sessions leaves them due or throws); retry them once it is fixed`]);
    failed.mockRestore();
    expect((await retry(shard)).body).toEqual({ ok: true, value: { retried: DUE_PARKED_MAX } });
    await until("the two due rows' delivery", () => ids.slice(0, 2).every((id) => count(id) === 1));
    expect(await list(shard, "sessions")).toMatchObject({ halted: false, parked: 0 });
  });

  it("a retry leaves a leased row to its job and a waiting retry to its time", async () => {
    const shard = "due:ops-lease";
    on.sessions = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(3_600_000, ref("t:work"), { id: ids[0], fields: {} }) });
    const [id] = await put(shard, "sessions", [{ expiresAt: 1 }]);
    await until("leased", async () => (await entries(shard))[0]?.state === "leased");
    expect((await retry(shard, { ids: [id] })).body).toEqual({ ok: true, value: { retried: 0 } });
    expect((await retry(shard)).body).toEqual({ ok: true, value: { retried: 0 } });
    expect(await entries(shard)).toMatchObject([{ id, state: "leased" }]);
    await sleep(50);
    expect(count(id!)).toBe(1);
  });

  it("a Data Browser edit of a parked row gives it back, whatever the field; a client's write of that field does not", async () => {
    const shard = "due:ops-edit";
    const [a, b, c] = await park(shard, 3);
    await patch(shard, a!, { note: "client" });
    expect(await entries(shard)).toHaveLength(3);
    expect((await admin("data/patch", { shard, table: "sessions", id: a, fields: { note: "fixed" } })).status).toBe(200);
    await until("the edited row's delivery", () => count(a!) === 1);
    expect((await admin("data/replace", { shard, table: "sessions", id: b, doc: { expiresAt: 2, note: "fixed" } })).status).toBe(200);
    await until("the replaced row's delivery", () => count(b!) === 1);
    // A refused edit changes nothing.
    expect((await admin("data/patch", { shard, table: "sessions", id: c, fields: { note: 1 } })).status).toBe(400);
    expect(await entries(shard)).toMatchObject([{ id: c, state: "parked" }]);
    // A row waiting for its retry keeps its attempts: an edit is no way around the budget.
    const binding = (await inspectDue(shard, "sessions")).binding;
    await sql(shard, "UPDATE _ember_due SET state = 'retry', attempts = 2, next_at = ? WHERE binding = ?", Date.now() + 3_600_000, binding);
    expect((await admin("data/patch", { shard, table: "sessions", id: c, fields: { note: "seen" } })).status).toBe(200);
    expect(await entries(shard)).toMatchObject([{ id: c, state: "retry", attempts: 2 }]);
  });

  it("a Data Browser edit gives back the row it names, not the parked rows a trigger writes with it", async () => {
    const shard = "due:ops-edit-trigger";
    const [a, b] = await park(shard, 2);
    deploy({
      ...dueConfig,
      triggers: defineTriggers({
        sessions: (ctx, change) => {
          if (change.id === a && (change.newDoc as Row | null)?.note === "fixed") app(ctx).db.patch(b!, { note: "by the trigger" });
        },
      }),
    });
    await restart(shard);
    expect((await admin("data/patch", { shard, table: "sessions", id: a, fields: { note: "fixed" } })).status).toBe(200);
    await until("the edited row's delivery", () => count(a!) === 1);
    expect((await rows(shard, "sessions")).find((r) => r._id === b)).toMatchObject({ note: "by the trigger" });
    expect(await entries(shard)).toMatchObject([{ id: b, state: "parked" }]);
    expect(count(b!)).toBe(0);
  });

  it("refuses what it cannot serve: input, an index without .due(), a refused shard", async () => {
    const shard = "due:ops-refused";
    await put(shard, "plain", [{ n: 1 }]);
    expect((await admin("due?shard=no shard")).status).toBe(400);
    expect((await admin("due", {})).status).toBe(405);
    expect((await admin("due/retry")).status).toBe(405);
    expect((await admin(`due/parked?shard=${shard}`)).status).toBe(400);
    for (const limit of ["0", "501", "x"]) expect((await admin(`due/parked?shard=${shard}&table=sessions&index=by_expiresAt&limit=${limit}`)).status, limit).toBe(400);
    // `ids` left out means every row: a malformed one is never read as that.
    for (const ids of [[], null, "a", [1], [""], Array.from({ length: 501 }, String)]) expect((await retry(shard, { ids })).status, JSON.stringify(ids)?.slice(0, 20)).toBe(400);
    expect((await retry(shard, { index: "by_nothing" })).body).toMatchObject({ ok: false, error: { code: "NotFound" } });
    expect((await admin(`due/parked?shard=${shard}&table=plain&index=by_creation_time`)).status).toBe(404);
    expect((await admin("due/retry", { shard, table: "sessions", index: "by_expiresAt" }, "POST", "wrong")).status).toBe(401);
    await restart(shard);
    deploy(withTables({ ...tables, plain: defineTable({ n: v.string() }) }));
    expect(await admin(`due?shard=${shard}`)).toMatchObject({ status: 409, body: { error: { code: "MigrationRefused" } } });
    expect(await retry(shard)).toMatchObject({ status: 409, body: { error: { code: "MigrationRefused" } } });
  });

  describe("`ember dev`'s terminal", () => {
    // The isolate's shards share one `env`: what a test turns on, it turns off.
    let shared: Record<string, unknown> | undefined;
    const dev = (shard: string) => inside(shard, (inst) => void ((shared = (inst as unknown as { env: Record<string, unknown> }).env).EMBER_DEV_PERF = "1"));
    afterEach(() => void delete shared?.EMBER_DEV_PERF);
    const warned = vi.spyOn(console, "warn");
    const logged = vi.spyOn(console, "log");
    const lines = () => warned.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("due index "));
    const nextLines = () => logged.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("due index "));
    beforeEach(() => {
      warned.mockClear();
      logged.mockClear();
    });
    afterAll(() => {
      warned.mockRestore();
      logged.mockRestore();
    });

    it("one line when rows park, with the handler's error", async () => {
      const shard = "due:ops-dev-park";
      await rows(shard, "plain");
      await dev(shard);
      on.sessions = () => {
        throw new Error("no such mailbox\nand more");
      };
      const [id] = await put(shard, "sessions", [{ expiresAt: 1 }]);
      await until("parked", async () => (await entries(shard))[0]?.state === "parked");
      expect(lines()).toEqual([expect.stringMatching(new RegExp(`^ember: ${shard}: due index sessions.by_expiresAt: row ${id} parked after its last attempt of t:sessions: .*no such mailbox\\. Not delivered`))]);
      warned.mockClear();
      // Released from a lease by a job that left it due, at its last attempt.
      delete on.sessions;
      on.solo = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(0, ref("t:work"), { id: ids[0], fields: {} }) });
      await put(shard, "solo", [{ at: 1 }]);
      await until("parked by its lease's end", () => lines().length > 0);
      expect(lines()).toEqual([expect.stringContaining("left due after its lease")]);
    });

    it("one line for a row its handler keeps moving to a time already due", async () => {
      const shard = "due:ops-dev-loop";
      await rows(shard, "plain");
      await dev(shard);
      let n = 0;
      // Far enough ahead that the post-check never finds it due (it would be charged as left due, and park).
      on.sessions = (ctx, ids) => (++n < 14 ? ids.forEach((id) => ctx.db.patch(id, { expiresAt: Date.now() + 100 })) : take.sessions!(ctx, ids, 0));
      const [id] = await put(shard, "sessions", [{ expiresAt: 1 }]);
      await until("the last delivery", () => n >= 14, 20_000);
      expect(lines()).toEqual([expect.stringContaining(`t:sessions got row ${id} more than 10 times in a minute`)]);
    });

    it("a rolled-back transaction says nothing of what it parked, then or later", async () => {
      const shard = "due:ops-dev-rollback";
      await rows(shard, "plain");
      await dev(shard);
      on.sessions = (ctx, ids) => ({ leaseJob: ctx.scheduler.runAfter(3_600_000, ref("t:work"), { id: ids[0], fields: {} }) });
      const [id] = await put(shard, "sessions", [{ expiresAt: 1 }]);
      await until("leased", async () => (await entries(shard))[0]?.state === "leased");
      await sql(shard, "UPDATE _ember_due SET attempts = 2"); // of 3: the lease's end parks it
      const [{ job_id }] = (await sql<{ job_id: string }>(shard, "SELECT job_id FROM _ember_due")) as [{ job_id: string }];
      await inside(shard, (inst) => {
        const { driver, due } = inst as unknown as { driver: { transaction(f: () => void): void }; due: { jobEnded(job: string, now: number): void } };
        expect(() =>
          driver.transaction(() => {
            due.jobEnded(job_id, Date.now());
            throw new Error("rolled back");
          }),
        ).toThrow("rolled back");
      });
      expect(await entries(shard)).toMatchObject([{ id, state: "leased" }]);
      await put(shard, "plain", [{ n: 1 }]); // a commit, after which what is left to say is printed
      expect(lines()).toEqual([]);
      await call("mutation", shard, "t:cancel", { id: job_id });
      expect(await entries(shard)).toMatchObject([{ id, state: "parked" }]);
      expect(lines()).toEqual([expect.stringContaining(`row ${id} parked`)]);
    });

    it("nothing outside `ember dev`", async () => {
      await park("due:ops-prod", 1);
      await put("due:ops-prod", "sessions", [{ expiresAt: Date.now() + 3_600_000 }]);
      await restart("due:ops-prod");
      await rows("due:ops-prod", "sessions");
      expect(await inspectDue("due:ops-prod", "sessions")).toMatchObject({ next: expect.any(Number) as number }); // It has a time to say.
      expect([...lines(), ...nextLines()]).toEqual([]);
    });

    describe("a binding's next time", () => {
      const HOUR = 3_600_000;
      /** What the lines say: the shard, the index and the time. */
      const said = () => nextLines().map((l) => /^ember: (\S+): due index (\S+): next due (\S+)( \(in \d+ (?:s|min|h|d)\))?$/.exec(l)!.slice(1, 4));
      const iso = (t: number) => new Date(t).toISOString();
      /** As if the last line were older than `DUE_NEXT_LINE_MS`. */
      const free = (shard: string) => inside(shard, (inst) => (dueOf(inst) as unknown as { told: Map<unknown, { printed: number }> }).told.forEach((t) => (t.printed = -Infinity)));

      it("printed when it appears and when it moves earlier; not when it moves later, nor again for another row", async () => {
        const shard = "due:ops-dev-next";
        await rows(shard, "plain");
        await dev(shard);
        const t = Date.now();
        const [first] = await put(shard, "sessions", [{ expiresAt: t + 2 * HOUR }]);
        expect(said()).toEqual([[shard, "sessions.by_expiresAt", iso(t + 2 * HOUR)]]);
        expect(nextLines()[0]).toMatch(/\(in 2 h\)$/);
        await put(shard, "sessions", [{ expiresAt: t + 3 * HOUR }]); // Later than the next one.
        await put(shard, "plain", [{ n: 1 }]);
        await free(shard);
        await patch(shard, first!, { expiresAt: null }); // The next one is 3 h away: later, so nothing is said.
        expect(said()).toHaveLength(1);
        // Another binding has its own line and its own limit.
        await put(shard, "solo", [{ at: t + 5 * 60_000 }]);
        expect(said().slice(1)).toEqual([[shard, "solo.by_at", iso(t + 5 * 60_000)]]);
        // Earlier than 3 h: said. Then three more within 5 s are held back, and only the last of them is printed.
        const t1 = Date.now();
        for (const h of [2.5, 2, 1.5, 1]) await put(shard, "sessions", [{ expiresAt: t + h * HOUR }]);
        expect(said().slice(2)).toEqual([[shard, "sessions.by_expiresAt", iso(t + 2.5 * HOUR)]]);
        await until("the line held back", () => said().length === 4, 10_000);
        expect(said()[3]).toEqual([shard, "sessions.by_expiresAt", iso(t + HOUR)]);
        expect(Date.now() - t1).toBeGreaterThanOrEqual(DUE_NEXT_LINE_MS - 50);
      });

      it("a restore or an import drops the time it knew and the line held back, and keeps the limit", async () => {
        const shard = "due:ops-dev-next-reset";
        await rows(shard, "plain");
        await dev(shard);
        const t = Date.now();
        await put(shard, "sessions", [{ expiresAt: t + 2 * HOUR }]);
        await put(shard, "sessions", [{ expiresAt: t + HOUR }]); // Held back.
        const timers = () => inside(shard, (inst) => [...(dueOf(inst) as unknown as { told: Map<unknown, { timer?: unknown }> }).told.values()].filter((x) => x.timer !== undefined).length);
        expect(await timers()).toBe(1);
        await inside(shard, (inst) => dueOf(inst).resetStore());
        expect(await timers()).toBe(0);
        const arm = () => inside(shard, (inst) => void dueOf(inst).candidates(Date.now()));
        await arm(); // Within the limit still: held back again.
        expect(await timers()).toBe(1);
        expect(said()).toHaveLength(1);
        await free(shard);
        await inside(shard, (inst) => dueOf(inst).resetStore());
        await arm();
        expect(said().slice(1)).toEqual([[shard, "sessions.by_expiresAt", iso(t + HOUR)]]);
        // The same time once more: after a restore it is news again.
        await free(shard);
        await arm();
        expect(said()).toHaveLength(2);
        await inside(shard, (inst) => dueOf(inst).resetStore());
        await arm();
        expect(said()).toHaveLength(3);
      });

      it("not while the binding is halted; printed once the halt ends", async () => {
        const shard = "due:ops-dev-next-halt";
        const ids = await put(shard, "sessions", Array.from({ length: DUE_PARKED_MAX }, () => ({ expiresAt: null })));
        const binding = (await inspectDue(shard, "sessions")).binding;
        await inside(shard, (_i, s) => {
          for (const d of DUE_DDL) s.storage.sql.exec(d);
          for (const id of ids) s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, parked_at, updated_at) VALUES (?, ?, 'parked', 3, 0, 0)", binding, id);
        });
        await restart(shard);
        await rows(shard, "plain");
        await dev(shard);
        const at = Date.now() + HOUR;
        await put(shard, "sessions", [{ expiresAt: at }]);
        expect(await inspectDue(shard, "sessions")).toMatchObject({ halted: true });
        expect(said()).toEqual([]);
        await call("mutation", shard, "t:del", { id: ids[0] });
        expect(said()).toEqual([[shard, "sessions.by_expiresAt", iso(at)]]);
      });

      it("a restarted shard prints the time it finds, once; a line reads no minimum", async () => {
        const shard = "due:ops-dev-next-boot";
        await rows(shard, "plain");
        await dev(shard);
        const at = Date.now() + HOUR;
        await put(shard, "sessions", [{ expiresAt: at }]);
        logged.mockClear();
        await restart(shard);
        for (let i = 0; i < 3; i++) await put(shard, "plain", [{ n: i }]);
        expect(said()).toEqual([[shard, "sessions.by_expiresAt", iso(at)]]);
        const reads = async () => (await shardStub(shard).inspect()).stats.alarmDueReads;
        await reads();
        const r0 = await reads();
        await put(shard, "sessions", [{ expiresAt: at - 1000 }]);
        expect((await reads()) - r0).toBe(0);
      });
    });
  });
});
