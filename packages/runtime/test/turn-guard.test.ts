// The guard against half-saved transactions (src/turn-guard.ts, docs/design/partial-writes.md §8, #493). Miniflare has no
// memory limit, but it has the platform's commit rule. The hook (src/cut-test.ts, on in this project only) stops a
// turn at its k-th write, leaves what a killed isolate leaves (transactions neither rolled back nor finished), makes the
// turn durable and aborts the object. Every kind of write turn is cut at every write; what the next boot finds must be
// a state the platform may keep. The same sweep without the guard must fail.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { action, defineApp, defineSchema, defineTable, DUE_DDL, dueArgs, internalMutation, makeConvexId, mutation, query, seededRandom, unsafeRef, v } from "@freecorps/ember-server";
import { ADMIN_MODULE } from "../src/admin-data.ts";
import { getEmberConfig, setEmberConfig } from "../src/config.ts";
import { CUT_TEST_FLAG, cutTest } from "../src/cut-test.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";

import { forgetVerifiedInIsolate } from "../src/shard.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

// ------------------------------------------------------------------ the app under test

type Db = {
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, fields: Record<string, unknown>): void;
  delete(id: string): void;
  query(table: string): { collect(): Array<Record<string, unknown> & { _id: string }> };
};
type Ctx = { db: Db; scheduler: { runAfter(ms: number, fn: unknown, args: unknown): string; cancel(id: string): boolean }; sql: { exec(q: string, ...p: unknown[]): unknown }; storage: { generateUploadUrl(): unknown }; runMutation(fn: unknown, args: unknown): unknown };
const app = (ctx: unknown) => ctx as Ctx;
const ref = (name: string) => unsafeRef<"mutation">(name);

const docs = () => defineTable({ body: v.string(), room: v.string(), n: v.number() }).index("by_room", ["room"]).searchIndex("search", { searchField: "body" }).aggregate("rooms", { by: ["room"] });
const sessions = defineTable({ at: v.union(v.number(), v.null()), note: v.optional(v.string()) }).index("by_at", ["at"]).due("at", ref("t:expire"), { batch: 4 });
const VEC = [1, ...new Array<number>(31).fill(0)];
const tables = {
  docs: docs(),
  sessions,
  shared: defineTable({ v: v.number() }).replicated(),
  vecs: defineTable({ vec: v.array(v.number()) }).vectorIndex("by_vec", { vectorField: "vec", dimensions: 32 }),
};
const later = 3_600_000;
const realNow = Date.now;
const INBOX = [1, 2].map((n) => ({ pseq: n, fn: "t:nothing", args: { event: "create", user: { id: `u${n}` }, key: `create:u${n}:1`, uver: 1, at: 1 } }));
const functions = {
  t: {
    add: mutation({ args: { room: v.string(), n: v.number() }, handler: (ctx, a) => app(ctx).db.insert("docs", { body: `text ${a.n}`, ...a }) }),
    put: mutation({ args: { table: v.string(), doc: v.any() }, handler: (ctx, a) => app(ctx).db.insert(a.table, a.doc as Record<string, unknown>) }),
    /** Several writes of every kind a commit has. */
    busy: mutation({
      args: { cancel: v.optional(v.string()) },
      handler: (ctx, a) => {
        const { db, scheduler } = app(ctx);
        for (const d of db.query("docs").collect()) db.patch(d._id, { n: Number(d.n) + 1 });
        const id = db.insert("docs", { body: "busy", room: "b", n: 0 });
        db.insert("docs", { body: "second", room: "b", n: 1 });
        db.delete(id);
        scheduler.runAfter(later, ref("t:job"), { n: 1 });
        if (a.cancel !== undefined) scheduler.cancel(a.cancel);
      },
    }),
    plan: mutation({ args: {}, handler: (ctx) => ([2, 3].forEach((n) => app(ctx).scheduler.runAfter(later, ref("t:job"), { n })), null) }),
    nothing: mutation({ args: {}, handler: () => null }),
    fail: mutation({
      args: {},
      handler: (ctx) => {
        app(ctx).db.insert("docs", { body: "never", room: "x", n: 0 });
        throw new Error("rolled back");
      },
    }),
    /** Writes no document: no change record comes after it. */
    private: mutation({ args: { v: v.number() }, handler: (ctx, a) => void app(ctx).sql.exec("INSERT INTO notes (v) VALUES (?)", a.v) }),
    upload: mutation({ args: {}, handler: (ctx) => app(ctx).storage.generateUploadUrl() as never }),
    /** A nested mutation that writes, then one that throws and is caught. */
    nested: mutation({
      args: {},
      handler: (ctx) => {
        app(ctx).runMutation(ref("t:private"), { v: 1 });
        try {
          app(ctx).runMutation(ref("t:fail"), {});
        } catch {
          // The first one's row stays.
        }
      },
    }),
    job: internalMutation({
      args: { n: v.number(), fail: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        app(ctx).db.insert("docs", { body: `job ${a.n}`, room: "jobs", n: a.n });
        if (a.fail) throw new Error("the job failed");
      },
    }),
    expire: internalMutation({ args: dueArgs("sessions"), handler: (ctx, a) => ([...a.ids] as string[]).forEach((id) => app(ctx).db.patch(id, { at: null })) as never }),
    act: action({ args: {}, handler: async () => null }),
    all: query({ args: { table: v.string() }, handler: (ctx, a) => app(ctx).db.query(a.table).collect() }),
  },
};
const { crons: _c, triggers: _t, ...base } = config;
const withTables = (t: Record<string, unknown>): EmberConfig => ({
  ...base,
  app: defineApp({}),
  schema: defineSchema({ tables: t as never, privateSql: { ddl: ["CREATE TABLE IF NOT EXISTS notes (v INTEGER NOT NULL)"], tables: ["notes"] } }),
  functions,
  files: { gcGraceMs: 0 },
  auth: { ...config.auth!, appSync: { shards: 2, row: async () => null as never, targets: async () => [] as never, audit: async () => ({}) as never } },
});
const v1 = withTables(tables);
/** The next deploy: a new index over existing rows (staged above its limit or not), and a due binding gone. */
const v2 = withTables({ ...tables, docs: docs().index("by_n", ["n"]), sessions: defineTable({ at: v.union(v.number(), v.null()), note: v.optional(v.string()) }).index("by_at", ["at"]) });
/** Sets the config the shards boot with, the Worker's own functions included. */
const deploy = (c: EmberConfig): void => void createEmberWorker(c);

// ------------------------------------------------------------------ driving a shard

/** What the turns call: the shard's RPCs and its private boot. */
type Inst = Pick<Shard, "alarm" | "authInbox" | "cancelJob" | "enqueueJob" | "fileGenerateUpload" | "importBatch" | "importBegin" | "importExport" | "importFinish" | "inspect" | "mutation" | "settleActionJobs"> & { boot(): Promise<void>; env: Record<string, unknown>; cfg: EmberConfig; recordBookmark(reason: string): Promise<unknown>; registerInCatalog(resync: boolean): Promise<void> };
const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
const idOf = (shard: string) => env.SHARD.idFromName(shard).toString();
const mutate = (i: Inst, shard: string, fn: string, args: unknown = {}) => i.mutation(shard, fn, args, null, true);
const past = (s: DurableObjectState) => s.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE state = 'pending'");
const meta = (s: DurableObjectState, k: string, value: string) => s.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, value);

/** The rows of a table in a dump (`dumpTables`). */
const rowsOf = (dump: string, table: string): unknown[][] => JSON.parse(dump.split("\n").find((l) => l.startsWith(`${table}: `))?.slice(table.length + 2) ?? "[]") as unknown[][];
const metaOf = (dump: string, k: string) => (rowsOf(dump, "_ember_rt_meta").find((r) => r[0] === k)?.[1] ?? null) as string | null;
/** The boot of a newly deployed version, on this instance. */
const bootAs = (c: EmberConfig) => (i: Inst, _s: DurableObjectState, shard: string) => {
  deploy(c);
  i.cfg = getEmberConfig();
  forgetVerifiedInIsolate(idOf(shard));
  return i.boot();
};
/** A due row of `sessions` leased by the job `jobId`. */
const leasedBy = async (i: Inst, s: DurableObjectState, shard: string, jobId: string, job: Record<string, unknown>) => {
  const row = (await mutate(i, shard, "t:put", { table: "sessions", doc: { at: null } })) as { value: string };
  await i.enqueueJob(shard, { args: {}, runAt: Date.now() + later, jobId, ...job } as never);
  for (const d of DUE_DDL) s.storage.sql.exec(d);
  const binding = (await i.inspect()).due[0]!.binding;
  s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, job_id, updated_at) VALUES (?, ?, 'leased', 0, ?, 0)", binding, row.value, jobId);
  (i as unknown as { due: { resetStore(): void } }).due.resetStore();
};
/** No lease outlives its job. */
const noOrphanLease = (jobId: string) => (d: string) => !rowsOf(d, "_ember_due").some((r) => r.includes(jobId)) || rowsOf(d, "_jobs").some((r) => r.includes(jobId) && !r.includes("canceled") && !r.includes("success"));

/** Runtime tables two versions old, with a job. */
const olderTables = (s: DurableObjectState): void => {
  const { sql } = s.storage;
  sql.exec("DROP TABLE _jobs");
  sql.exec(`CREATE TABLE _jobs (id INTEGER PRIMARY KEY, run_at INTEGER NOT NULL, fn TEXT NOT NULL, args TEXT NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, last_error TEXT, dedup_key TEXT UNIQUE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, job_id TEXT) STRICT`);
  sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, created_at, updated_at, job_id) VALUES (?, 't:job', '{}', 'mutation', 5, 0, 0, 'kept')", Date.now() + later);
  meta(s, "rt_schema", "2");
};
const LAYOUT = { layout: "buckets", n: 16, incarnation: "0123456789abcdef" };
/** The shard finds itself in the bucketed catalog, whose buckets (and `global:main`) answer `api`, or nothing. */
const inBuckets = (i: Inst, api: Record<string, () => Promise<unknown>>): void => {
  (i as unknown as { bucketLayout(): unknown }).bucketLayout = () => LAYOUT;
  const stub = new Proxy({}, { get: (_t, k) => api[k as string] ?? (() => new Promise(() => undefined)) });
  // The registration that ends every setup (`cutAt`) is not made here.
  i.registerInCatalog = async () => undefined;
  i.env = { ...i.env, SHARD: { idFromName: (name: string) => env.SHARD.idFromName(name), get: () => stub } };
};

/** A turn, and what is there before it. */
interface Turn {
  setup?: (i: Inst, s: DurableObjectState, shard: string) => unknown;
  run: (i: Inst, s: DurableObjectState, shard: string) => unknown;
  /** Two writes that must agree (§2 of the design), over any state the platform may keep (a dump), against the one before. */
  pair?: (found: string, before: string) => boolean;
  /** It has no transaction of several writes: nothing to cut in half. */
  single?: true;
  /** How far ahead of the clock it runs. */
  ahead?: number;
}
const turns: Record<string, Turn> = {
  "a group of mutations": {
    setup: async (i, _s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      const job = await i.enqueueJob(shard, { fn: "t:job", args: { n: 0 }, runAt: Date.now() + later, jobId: "gone" } as never);
      expect(job.id).toBeTruthy();
    },
    run: (i, _s, shard) => Promise.all([mutate(i, shard, "t:busy", { cancel: "gone" }), mutate(i, shard, "t:fail"), mutate(i, shard, "t:add", { room: "a", n: 2 })]),
  },
  // Nothing writes after the failed one's savepoint: the guard its predecessor opened, in a savepoint of its own, still
  // has to be closed.
  "a nested mutation that writes no document, then one that fails": {
    run: async (i, _s, shard) => expect(await mutate(i, shard, "t:nested")).toMatchObject({ ok: true }),
  },
  "a group whose first mutation writes no document and whose last one fails": {
    run: async (i, _s, shard) => expect(await Promise.all([mutate(i, shard, "t:upload"), mutate(i, shard, "t:fail")])).toMatchObject([{ ok: true }, { ok: false }]),
  },
  // The guard sits on the change log's next slot: here one that held an older version, and is the commit's own (ring of 2).
  "a group of mutations on a change-log slot used before": {
    setup: async (i, _s, shard) => {
      i.cfg = { ...i.cfg, changeLogVersions: 2 };
      for (const n of [1, 2, 3]) await mutate(i, shard, "t:add", { room: "a", n });
    },
    run: (i, _s, shard) => Promise.all([mutate(i, shard, "t:busy", {}), mutate(i, shard, "t:fail"), mutate(i, shard, "t:add", { room: "a", n: 4 })]),
  },
  "a mutation that only schedules": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, _s, shard) => mutate(i, shard, "t:plan"),
  },
  "a write to a replicated table in global:main": {
    setup: (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }),
    run: (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 2 } }),
  },
  "an admin edit": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, _s, shard) => i.mutation(shard, `${ADMIN_MODULE}:dataInsert`, { table: "docs", doc: { body: "x", room: "a", n: 1 } }, null, true),
  },
  "one scheduled mutation": {
    setup: async (i, s, shard) => {
      await i.enqueueJob(shard, { fn: "t:job", args: { n: 1 }, runAt: Date.now() + later });
      past(s);
    },
    run: (i) => i.alarm(),
  },
  "a group of scheduled mutations, one failing": {
    setup: async (i, s, shard) => {
      for (const n of [1, 2, 3]) await i.enqueueJob(shard, { fn: "t:job", args: { n, fail: n === 2 }, runAt: Date.now() + later });
      past(s);
    },
    run: (i) => i.alarm(),
  },
  "a due batch": {
    setup: async (i, _s, shard) => {
      for (const n of [1, 2, 3]) await mutate(i, shard, "t:put", { table: "sessions", doc: { at: Date.now() + later + n } });
    },
    run: (i) => i.alarm(),
    ahead: 2 * later,
  },
  "an action job": {
    setup: async (i, s, shard) => {
      await i.enqueueJob(shard, { fn: "t:act", args: {}, kind: "action", runAt: Date.now() + later } as never);
      past(s);
    },
    run: (i) => i.alarm(),
    single: true,
  },
  "a cancelled job that leased a due row": {
    setup: (i, s, shard) => leasedBy(i, s, shard, "leaser", { fn: "t:job", args: { n: 1 } }),
    run: (i, _s, shard) => i.cancelJob(shard, "leaser"),
    pair: noOrphanLease("leaser"),
  },
  "a settled action job that leased a due row": {
    setup: async (i, s, shard) => {
      await leasedBy(i, s, shard, "leaser", { fn: "t:act", kind: "action" });
      s.storage.sql.exec("UPDATE _jobs SET state = 'claimed' WHERE job_id = 'leaser'");
    },
    run: (i, _s, shard) => i.settleActionJobs(shard, [{ jobId: "leaser", error: null }] as never),
    pair: noOrphanLease("leaser"),
  },
  "a bookmark and its Auth inbox marks": {
    setup: async (i, _s, shard) => {
      await i.authInbox(shard, 1, INBOX as never);
      // Miniflare has no PITR: each bookmark is told apart.
      (i as unknown as { ctx: { storage: { getCurrentBookmark(): Promise<string> } } }).ctx.storage.getCurrentBookmark = async () => "bookmark-7";
    },
    run: (i) => i.recordBookmark("test"),
    pair: (d) => rowsOf(d, "_ember_bookmarks").some((r) => r.includes("bookmark-7")) === rowsOf(d, "_ember_auth_bookmark_marks").some((r) => r.includes("bookmark-7")),
  },
  "an Auth inbox delivery": {
    run: (i, _s, shard) => i.authInbox(shard, 1, INBOX as never),
  },
  "the file GC": {
    setup: async (i, s, shard) => {
      // More than one DELETE takes (90 ids each): the end of the turn is a transaction of two writes.
      for (let n = 0; n < 92; n++) expect((await i.fileGenerateUpload(shard, {} as never)).ok).toBe(true);
      // Held until the turn: due now, the shard's own alarm could collect them first.
      (i as unknown as { nextFilesAt: number | undefined }).nextFilesAt = undefined;
    },
    run: (i) => i.alarm(),
    ahead: 48 * later,
  },
  "the hourly maintenance": {
    setup: async (i, s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      meta(s, "next_maint", "1");
    },
    run: (i) => i.alarm(),
  },
  "the outbox of an external index": {
    setup: (i, _s, shard) => {
      i.env = { ...i.env, EMBER_AI_INDEXES: "local", EMBER_INDEXING: undefined };
      return mutate(i, shard, "t:put", { table: "docs", doc: { body: "x", room: "a", n: 1 } });
    },
    run: async (i, _s, shard) => {
      await mutate(i, shard, "t:put", { table: "vecs", doc: { vec: VEC } });
      await i.alarm();
    },
  },
  "an import's batch": {
    setup: async (i, _s, shard) => {
      const id = (await mutate(i, shard, "t:add", { room: "a", n: 1 })) as { value: string };
      (i as unknown as { doomed: string }).doomed = id.value;
      expect(await i.importBegin(shard, { foreignIds: { convex: { 1: "docs" } }, tables: ["docs"] })).toMatchObject({ ok: true });
    },
    run: async (i, _s, shard) => {
      const rows = (await i.importExport(shard, "docs", 0, 10)) as unknown as { value: { docs: Array<Record<string, unknown>> } };
      const doomed = (i as unknown as { doomed: string }).doomed;
      return i.importBatch(shard, { table: "docs", docs: [{ ...rows.value.docs[0], n: 7 }, { ...rows.value.docs[0], _id: makeConvexId(1, seededRandom(1)), n: 8 }], deletes: [doomed] });
    },
    // The documents, the deletes and the epoch.
    pair: (d, before) => (JSON.stringify(rowsOf(d, "docs")) === JSON.stringify(rowsOf(before, "docs"))) === (metaOf(d, "epoch") === metaOf(before, "epoch")) && (rowsOf(d, "docs").length === 0 || JSON.stringify(rowsOf(d, "docs")) === JSON.stringify(rowsOf(before, "docs")) || rowsOf(d, "docs").length === 1),
  },
  "an import's end": {
    setup: async (i, _s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      expect(await i.importBegin(shard, { tables: ["docs"] })).toMatchObject({ ok: true });
      const rows = (await i.importExport(shard, "docs", 0, 10)) as unknown as { value: { docs: unknown[] } };
      expect(await i.importBatch(shard, { table: "docs", docs: rows.value.docs })).toMatchObject({ ok: true });
    },
    run: (i, _s, shard) => i.importFinish(shard),
    // Staged indexes and the flag that has them filled.
    pair: (d) => rowsOf(d, "_ember_indexes").length === 0 || metaOf(d, "backfill") === "1",
  },
  "a deploy's migration and what it does to the due rows": {
    setup: async (i, s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      await leasedBy(i, s, shard, "leaser", { fn: "t:job", args: { n: 1 } });
    },
    run: bootAs(v2),
    pair: (d) => (metaOf(d, "schema_version") === v2.schema.manifest.version) === (rowsOf(d, "_ember_due").length === 0),
  },
  "a new version's bookmark": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, s, shard) => {
      i.env = { ...i.env, EMBER_VERSION: { id: "next-version" } };
      return bootAs(v1)(i, s, shard);
    },
    pair: (d) => (metaOf(d, "deploy_version") === "next-version") === rowsOf(d, "_ember_bookmarks").some((r) => r.includes("deploy:next-version")),
  },
  "an upgrade of the runtime's own tables": {
    setup: (_i, s) => olderTables(s),
    run: bootAs(v1),
    pair: (d) => rowsOf(d, "_jobs").some((r) => r.includes("kept")),
  },
  "an upgrade of the runtime's own tables and the bookmark taken before it": {
    setup: (_i, s) => olderTables(s),
    run: (i, s, shard) => {
      i.env = { ...i.env, EMBER_VERSION: { id: "next-version" } };
      return bootAs(v1)(i, s, shard);
    },
    // Recorded after an upgrade that is already kept, `deploy:next-version` would name tables the previous runtime refuses.
    pair: (d) => (metaOf(d, "rt_schema") === "2") === !rowsOf(d, "_ember_bookmarks").some((r) => String(r).includes("next-version")) && (metaOf(d, "deploy_version") === "next-version") === (metaOf(d, "rt_schema") !== "2"),
  },
  "a deploy's migration and the report it owes to the shard's bucket": {
    setup: async (i, _s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      inBuckets(i, {});
    },
    run: bootAs(v2),
    pair: (d) => (metaOf(d, "schema_version") === v2.schema.manifest.version) === (metaOf(d, "dir_report_due") !== null),
  },
  "a registration's ack and the announcement it owes": {
    setup: (i) => inBuckets(i, { dirRegister: async () => ({ ok: true, registeredAt: 1, gen: 0, layout: LAYOUT }) }),
    run: (i, _s, shard) => (i as unknown as { registerOnce(name: string): Promise<void> }).registerOnce(shard),
    pair: (d) => (metaOf(d, "dir_registered") !== null) === (metaOf(d, "bcast_pending") !== null),
  },
};

const fresh = (() => {
  let n = 0;
  return (name: string) => `cut:${name.replace(/[^a-z]+/gi, "-")}-${n++}`;
})();

interface Cut {
  /** Writes that ran. Fewer than `at`: the turn ended first. */
  writes: number;
  cut: boolean;
  inside: boolean;
  before: string;
  during: string;
  found: string;
  shard: string;
}
/** Runs `t` on a new shard, stopped before write `at` (from 0), and reads what the platform kept. */
async function cutAt(t: Turn, at: number | undefined, unguarded = false, shard = fresh("s")): Promise<Cut> {
  deploy(v1);
  await inside(shard, async (i, s) => {
    await t.setup?.(i, s, shard);
    // A new shard registers in the background: its write would shift the numbers of the turn's own.
    await i.registerInCatalog(false);
    await s.storage.deleteAlarm();
  });
  await inside(shard, async (i, s) => {
    await s.storage.sync();
    Object.assign(cutTest, { storage: s.storage, id: idOf(shard), at, unguarded, writes: 0, cut: false, inside: false, before: "", during: "", booted: undefined, bootOf: undefined, pending: false });
    cutTest.abort = () => s.abort("test: the memory limit");
    if (t.ahead) Date.now = () => realNow() + t.ahead!;
    await t.run(i, s, shard);
    if (cutTest.cut) await sleep(5_000); // the turn swallowed the signal: the object goes all the same, and this call with it
  }).catch((e: unknown) => {
    if (!cutTest.cut) throw e;
  });
  Date.now = realNow;
  const { writes, cut, inside: within, before, during } = cutTest;
  // The first calls may still meet the object that is going away.
  for (let n = 0; cut && cutTest.booted === undefined && n < 200; n++) await inside(shard, () => undefined).catch(() => undefined).then(() => sleep(2));
  cutTest.storage = undefined;
  if (!cut) return { writes, cut, inside: false, before: "", during: "", found: "", shard };
  return { writes, cut, inside: within, before: before ?? "", during: during ?? "", found: cutTest.booted ?? "never booted", shard };
}
/** Every cut of `t`: how many, and those whose stored state the platform's rules do not explain. */
async function sweep(t: Turn, unguarded = false): Promise<{ cuts: number; torn: number[]; apart: number[] }> {
  const torn: number[] = [];
  const apart: number[] = [];
  for (let k = 0; ; k++) {
    const c = await cutAt(t, k, unguarded);
    if (!c.cut) return { cuts: k, torn, apart };
    // Half a transaction: only the last state the turn had handed to the platform. Between two: everything so far too.
    if (c.found !== c.before && (c.inside || c.found !== c.during)) {
      torn.push(k);
      if (process.env.CUT_DEBUG || !unguarded) console.log("TORN", k, c.inside, c.found.length, c.found.split("\n").filter((l) => !c.before.includes(l)).map((l) => l.slice(0, 900)), "WANT", c.before.split("\n").filter((l) => !c.found.includes(l)).map((l) => l.slice(0, 900)));
    }
    if (t.pair && !t.pair(c.found, c.before)) apart.push(k);
    if (k > 200) throw new Error("the turn never ends");
  }
}

beforeAll(() => deploy(v1));
beforeEach(() => deploy(v1));
afterAll(() => setEmberConfig(config));

it("the hook is on in this project only", () => {
  expect(CUT_TEST_FLAG).toBe(true);
});

describe("a turn stopped at every one of its writes", () => {
  for (const [name, t] of Object.entries(turns)) {
    it(name, async () => {
      const guarded = await sweep(t);
      expect(guarded.torn, `torn at writes ${guarded.torn}`).toEqual([]);
      expect(guarded.apart, `writes that must agree, apart at ${guarded.apart}`).toEqual([]);
      expect(guarded.cuts).toBeGreaterThan(0);
      if (t.single) return;
      const without = await sweep(t, true);
      expect(without.torn.length, "without the guard, some cut leaves half a transaction").toBeGreaterThan(0);
      if (t.pair) expect(without.apart.length, "without the guard, some cut parts the writes that must agree").toBeGreaterThan(0);
    }, 120_000);
  }
});

it("a commit that only keeps an outcome is one write, also as the first of global:main after a wake (whose arm makes the broadcast log's tables)", async () => {
  await inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }));
  await evictDurableObject(shardStub("global:main"));
  const out = await inside("global:main", async (i, s) => {
    for (const t of ["_ember_bcast", "_ember_bcast_targets"]) s.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
    Object.assign(i, { bcastReady: false, lastArmed: undefined }); // no arm of this instance made them yet
    const r = await i.mutation("global:main", "t:nothing", {}, null, true, { dedupKey: "once" });
    return { ok: r.ok, guard: (i as unknown as { driver: { guardRows: { rowsWritten: number } } }).driver.guardRows.rowsWritten };
  });
  expect(out).toEqual({ ok: true, guard: 0 });
});

it("a file operation of global:main that fails after its arm keeps the broadcast log's tables, which the next arm reads", async () => {
  await inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }));
  const out = await inside("global:main", async (inst, s) => {
    const i = inst as unknown as { armAlarm(): void } & Inst;
    for (const t of ["_ember_bcast_log", "_ember_bcast_targets"]) s.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
    Object.assign(i, { bcastReady: false, publisherMemo: undefined, lastArmed: undefined }); // no arm of this instance made them yet
    const real = i.armAlarm.bind(i);
    i.armAlarm = () => {
      real();
      i.armAlarm = real;
      throw new Error("after the arm");
    };
    return [await i.fileGenerateUpload("global:main", {}), await i.fileGenerateUpload("global:main", {})].map((r) => r.ok || r.message);
  });
  expect(out).toEqual(["after the arm", true]);
});

describe("the data a half-saved transaction left is accepted (src/accept.ts)", () => {
  const OPEN = "INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1";
  /** The guard failed to stop a commit: the mark is stored. */
  const stop = async (shard: string) => {
    await inside(shard, async (_i, s) => {
      s.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_never (id INTEGER PRIMARY KEY)");
      s.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_guard (one INTEGER PRIMARY KEY, open INTEGER REFERENCES _ember_never(id) DEFERRABLE INITIALLY DEFERRED)");
      s.storage.sql.exec(OPEN);
      s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
      await s.storage.sync();
    });
    await evictDurableObject(shardStub(shard));
  };
  const code = async (shard: string) => (await shardStub(shard).status(shard)).migrationError?.code ?? null;
  const accept = async (shard: string) => {
    const r = await shardStub(shard).acceptPartialWrite(shard, "ada");
    await shardStub(shard).restoreAbort().catch(() => undefined);
    if (r.ok) await expect.poll(() => code(shard).catch(() => "restarting")).toBeNull();
    return r;
  };
  const filled = async (shard: string) => {
    for (let n = 0; n < 50 && (await shardStub(shard).status(shard)).staged.length; n++) await inside(shard, (i) => i.alarm());
    expect(await shardStub(shard).status(shard)).toMatchObject({ staged: [], ready: true });
  };
  /** The documents, and what the shard says of them through each thing it computes from them. */
  const agree = (shard: string) =>
    inside(shard, (_i, s) => {
      const all = (q: string) => s.storage.sql.exec(q).toArray();
      const docs = all("SELECT _rowid AS r, body, room FROM docs ORDER BY _rowid");
      const rooms = new Map<string, number>();
      for (const d of docs) rooms.set(String(d.room), (rooms.get(String(d.room)) ?? 0) + 1);
      const counted = all("SELECT count(*) AS groups, coalesce(sum(\"count\"), 0) AS n FROM docs__rooms WHERE \"count\" > 0")[0];
      const found = all("SELECT rowid AS r FROM docs__search WHERE docs__search MATCH 'text OR busy OR second OR never' ORDER BY rowid").map((x) => x.r);
      return { docs: docs.length, wanted: { counted: { groups: rooms.size, n: docs.length }, found: docs.map((d) => d.r) }, got: { counted, found } };
    });

  it("after a group of mutations stopped at any of its writes, everything computed from the documents agrees with them again", async () => {
    const t = turns["a group of mutations"]!;
    let apart = 0;
    for (let k = 0; ; k++) {
      const c = await cutAt(t, k, true);
      cutTest.unguarded = false; // the runtime that accepts has its guard
      if (!c.cut) break;
      if (!c.inside) continue;
      const before = await agree(c.shard);
      if (JSON.stringify(before.wanted) !== JSON.stringify(before.got)) apart++;
      const documents = await inside(c.shard, (_i, s) => s.storage.sql.exec("SELECT * FROM docs").toArray());
      await stop(c.shard);
      expect(await code(c.shard)).toBe("PartialWrite");
      expect(await accept(c.shard)).toMatchObject({ ok: true });
      await filled(c.shard);
      const after = await agree(c.shard);
      expect(after.got, `stopped at write ${k}`).toEqual(after.wanted);
      expect(await inside(c.shard, (_i, s) => s.storage.sql.exec("SELECT * FROM docs").toArray())).toEqual(documents);
    }
    expect(apart, "some cut leaves an aggregate that does not agree").toBeGreaterThan(0);
  }, 120_000);

  it("stopped at any of its own writes, the shard stays stopped with its documents, and accepting again ends the same", async () => {
    const turn: Turn = {
      setup: async (i, s, shard) => {
        for (const n of [1, 2]) await mutate(i, shard, "t:add", { room: "a", n });
        await mutate(i, shard, "t:put", { table: "vecs", doc: { vec: VEC } });
        s.storage.sql.exec(OPEN);
        s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
        await s.storage.sync();
        await i.boot();
      },
      run: (i, _s, shard) => (i as unknown as Shard).acceptPartialWrite(shard, "ada"),
    };
    let cuts = 0;
    for (let k = 0; ; k++) {
      const c = await cutAt(turn, k);
      if (!c.cut) break;
      cuts++;
      expect(await code(c.shard), `stopped at write ${k}`).toBe("PartialWrite");
      expect(rowsOf(c.found, "docs")).toEqual(rowsOf(c.before, "docs"));
      expect(await accept(c.shard)).toMatchObject({ ok: true, value: { staged: [{ table: "docs", index: "search" }, { table: "docs", index: "rooms" }, { table: "vecs", index: "by_vec" }].map((x) => expect.objectContaining(x) as object) } });
      await filled(c.shard);
      const after = await agree(c.shard);
      expect(after.got).toEqual(after.wanted);
      expect(after.docs).toBe(2);
    }
    expect(cuts).toBeGreaterThan(10);
  }, 120_000);

  it("in global:main, every shard that copies its replicated tables is sent them again", async () => {
    await inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }));
    const target = fresh("copy");
    await inside(target, (i) => mutate(i, target, "t:nothing").then(() => i.registerInCatalog(true)));
    const snapshots = () => inside("global:main", (_i, s) => s.storage.sql.exec("SELECT target, snapshot FROM _ember_bcast_targets").toArray());
    await expect.poll(async () => (await snapshots()).some((r) => r.target === target)).toBe(true);
    await inside("global:main", (_i, s) => void s.storage.sql.exec("UPDATE _ember_bcast_targets SET snapshot = 0, dead = 1"));
    await stop("global:main");
    const r = await shardStub("global:main").acceptPartialWrite("global:main", "ada");
    expect(r).toMatchObject({ ok: true });
    expect((await snapshots()).find((x) => x.target === target)).toMatchObject({ snapshot: 1 });
    await accept("global:main");
    expect(await code("global:main")).toBeNull();
  });
});
