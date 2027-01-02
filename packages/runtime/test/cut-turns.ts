// Every kind of turn that writes, and what stops one at its k-th write (src/cut-test.ts, #493): the guard's sweep
// (turn-guard.test.ts) and the sweep of what an operator accepts (accept-sweep.ts) run the same ones.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { action, createEngine, defineApp, defineSchema, defineShard, defineTable, DIR_PROTOCOL, docDigest, DocSetHash, DUE_DDL, dueArgs, internalMutation, makeConvexId, makeIdMicros, mutationGeneric, mutation, newImportKey, query, readLine, seededRandom, unsafeRef, v, type ColdGroup, type GenericId, type ReplicaTableSpec } from "@freecorps/ember-server";
import { groupToken } from "../../server/src/groups.ts";
import { makeRangeChild } from "../../server/src/range-ids.ts";
import { rootRangeEngine } from "../../server/src/range-storage.ts";
import { acknowledgeCreation, beginCreation } from "../src/range-journal.ts";
import type { DirBucket } from "../src/directory.ts";
import { enableCatalog, prepareCatalog } from "../src/range-enrollment.ts";
import { sealRangeTurn } from "../src/range-history.ts";
import { rangeMutationPlan } from "../src/range-placement.ts";
import { initialOwnerTurn } from "../src/range-owner.ts";
import { rangeRootMutation, rangeStaticMutations } from "../src/range-mutation.ts";
import { RangeRouter, rangeDirectoryName, rangeMutationTurn, rangeOwnerName } from "../src/ranges.ts";
import { stageRangeOutcomes as stageResults } from "../src/range-outcomes.ts";
import { direct, effect, fixture as retentionFixture, route as retentionRoute } from "./range-retention.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { ADMIN_MODULE } from "../src/admin-data.ts";
import { getEmberConfig } from "../src/config.ts";
import type { AcceptAnswer } from "../src/accept.ts";
import type { ColdHost } from "../src/cold.ts";
import { cutTest } from "../src/cut-test.ts";
import { createEmberWorker, drainBroadcast, REPLICA_APPLY_FN, type EmberConfig, type Shard } from "../src/index.ts";
import { DEDUP_RETENTION_MS as week, forgetVerifiedInIsolate } from "../src/shard.ts";
import { shardStub, sleep, SOON, soon } from "./helpers.ts";
import { withoutNewer } from "./older-app.ts";
import { config } from "./worker.ts";

// ------------------------------------------------------------------ the app under test

export type Db = {
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, fields: Record<string, unknown>): void;
  delete(id: string): void;
  get(id: string): unknown;
  query(table: string): Found & { withIndex(name: string): Found; withSearchIndex(name: string, q: (q: { search(field: string, text: string): unknown }) => unknown): Found };
  aggregate(table: string, name: string): { get(group: unknown[]): { count: number } | null };
};
type Found = { collect(): Array<Record<string, unknown> & { _id: string }> };
export type Ctx = { db: Db; authCommands: { user: { update(where: unknown[], fields: Record<string, unknown>): unknown } }; scheduler: { runAfter(ms: number, fn: unknown, args: unknown): string; cancel(id: string): boolean }; sql: { exec(q: string, ...p: unknown[]): unknown }; storage: { generateUploadUrl(): unknown }; runMutation(fn: unknown, args: unknown): unknown };
export const app = (ctx: unknown) => ctx as Ctx;
export const ref = (name: string) => unsafeRef<"mutation">(name);

export const docs = (byRoom: Array<"room" | "n"> = ["room"]) => defineTable({ body: v.string(), room: v.string(), n: v.number() }).index("by_room", byRoom as ["room"]).searchIndex("search", { searchField: "body" }).aggregate("rooms", { by: ["room"] });
export const sessions = defineTable({ at: v.union(v.number(), v.null()), note: v.optional(v.string()) }).index("by_at", ["at"]).due("at", ref("t:expire"), { batch: 4 });
export const VEC = [1, ...new Array<number>(31).fill(0)];
export const tables = {
  docs: docs(),
  sessions,
  shared: defineTable({ v: v.number() }).replicated(),
  attached: defineTable({ note: v.string(), file: v.optional(v.file()), more: v.optional(v.array(v.file())) }),
  vecs: defineTable({ vec: v.array(v.number()) }).vectorIndex("by_vec", { vectorField: "vec", dimensions: 32 }),
  pages: defineTable({ html: v.blob() }),
};
/** A word of every document's `body` (terms are joined by OR). */
const WORDS = "text busy second never job x";
export const later = 3_600_000;
export const realNow = Date.now;
export const INBOX = [1, 2].map((n) => ({ pseq: n, fn: "t:nothing", args: { event: "create", user: { id: `u${n}` }, key: `create:u${n}:1`, uver: 1, at: 1 } }));
export const SESSIONS = [1, 2].map((n) => ({ pseq: n, fn: "t:nothing", args: { kind: "userGone", userId: `u${n}`, key: `k${n}`, sev: 1, at: 1 } }));
export const functions = {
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
    /** Groups that are old: a row, and one below it that names a file. */
    age: mutation({
      args: { files: v.array(v.string()) },
      handler: (ctx, a) => {
        const { db } = app(ctx);
        a.files.forEach((file, n) => {
          const old = db.insert("old", {});
          db.insert("oldParts", { old, file });
          db.patch(old, { at: n + 1 });
        });
        return null;
      },
    }),
    plan: mutation({ args: {}, handler: (ctx) => ([2, 3].forEach((n) => app(ctx).scheduler.runAfter(later, ref("t:job"), { n })), null) }),
    pages: mutation({ args: {}, handler: (ctx) => (["x".repeat(20_000), "small"].forEach((html) => app(ctx).db.insert("pages", { html })), null) }),
    remove: mutation({ args: { id: v.string() }, handler: (ctx, a) => (app(ctx).db.delete(a.id), null) }),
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
    /** Every way a document changes what a file is counted for: a new one, an edit, a delete. */
    attach: mutation({
      args: { files: v.array(v.string()) },
      handler: (ctx, { files: [a, b] }) => {
        const { db } = app(ctx);
        const [edited, deleted] = db.query("attached").collect();
        db.insert("attached", { note: "new", file: a, more: [a, b] });
        db.patch(edited!._id, { file: b });
        db.delete(deleted!._id);
      },
    }),
    /** The first call of a shard makes the outbox's tables. */
    command: mutation({ args: {}, handler: (ctx) => (app(ctx).db.insert("docs", { body: "text", room: "c", n: 0 }), app(ctx).authCommands.user.update([{ field: "id", value: "u1" }], { name: "x" }), null) }),
    /** The documents of `table`, asked for in every way that finds them: a list, their ids, each index, the search, the aggregate. */
    answers: query({
      args: { table: v.string() },
      handler: (ctx, { table }) => {
        const { db } = app(ctx);
        const all = db.query(table).collect();
        const ids = (xs: Array<{ _id: string }>) => xs.map((x) => x._id).sort();
        const m = getEmberConfig().schema.manifest.tables[table]!;
        const by: Record<string, unknown> = { id: all.flatMap((x) => (db.get(x._id) ? [x._id] : [])).sort() };
        for (const i of m.indexes) {
          if (i.kind === "db") by[i.name] = ids(db.query(table).withIndex(i.name).collect());
          if (i.kind === "search") by[i.name] = ids(db.query(table).withSearchIndex(i.name, (q) => q.search("body", WORDS)).collect());
          if (i.kind === "aggregate") by[i.name] = [...new Set(all.map((x) => String(x.room)))].flatMap((room) => (db.aggregate(table, i.name).get([room])?.count === all.filter((x) => x.room === room).length ? ids(all.filter((x) => x.room === room)) : [])).sort();
        }
        return { all, by } as never;
      },
    }),
    act: action({ args: {}, handler: async () => null }),
    /** Reads 8 MiB: a group has room for no other after it. */
    heavy: internalMutation({
      args: { n: v.number() },
      handler: (ctx, a) => {
        const { db } = app(ctx);
        for (let i = 0; i < 64; i++) db.query("sessions").collect();
        db.insert("docs", { body: `heavy ${a.n}`, room: "jobs", n: a.n });
      },
    }),
    all: query({ args: { table: v.string() }, handler: (ctx, a) => app(ctx).db.query(a.table).collect() }),
  },
};
const { crons: _c, triggers: _t, ...base } = config;
export const withTables = (t: Record<string, unknown>): EmberConfig => ({
  ...base,
  app: defineApp({}),
  schema: defineSchema({ tables: t as never, privateSql: { ddl: ["CREATE TABLE IF NOT EXISTS notes (v INTEGER NOT NULL)"], tables: ["notes"] } }),
  functions,
  files: { gcGraceMs: 0, blobGraceMs: later },
  auth: { ...config.auth!, appSync: { shards: 2, row: async () => null as never, targets: async () => [] as never, audit: async () => ({}) as never }, sessionEvents: { shards: 1, resync: async () => {}, audit: async () => ({}) as never, targets: async () => [] }, commands: { apply: async (_e, _t, _s, batch) => batch.map((c) => ({ id: c.id, ok: true as const })) } },
});
export const v1 = withTables(tables);
/** The next deploy: a new index over existing rows (staged above its limit or not), another that gets one more field, and a due binding gone. */
export const v2 = withTables({ ...tables, docs: docs(["room", "n"]).index("by_n", ["n"]), sessions: defineTable({ at: v.union(v.number(), v.null()), note: v.optional(v.string()) }).index("by_at", ["at"]) });
/** The same deploy, whose migration builds the new indexes itself (#503), as by default. */
const { indexBuildBudget: _off, ...byDefault } = v2;
export const v2Built: EmberConfig = byDefault;
const { attached: _a, ...others } = tables;
/** The next deploy: a table gone, whose rows stay, and one more. */
export const v2Tables = withTables({ ...others, added: defineTable({ body: v.string(), file: v.optional(v.file()) }).index("by_body", ["body"]) });
/** Tables that are copies of other shards' rows, and the next deploy, which cannot keep them: other types. */
const COPIED: ReplicaTableSpec = { name: "auth:member", source: "auth", idType: "string", fields: [{ name: "role", type: "string", optional: false }] };
const withCopies = (spec: ReplicaTableSpec, shared: Record<string, unknown>): EmberConfig => ({ ...withTables({ ...tables, shared: defineTable(shared as never).replicated() }), replicas: { tables: [spec] } });
export const copies1 = withCopies(COPIED, { v: v.number() });
export const copies2 = withCopies({ ...COPIED, fields: [{ name: "role", type: "number", optional: false }] }, { v: v.string() });
/** Tables whose old rows go to R2 (docs/design/cold-tier.md §7). */
const retained = withTables({
  ...tables,
  old: defineTable({ at: v.optional(v.number()) }).index("by_at", ["at"]).retain({ hot: "1d", by: "at" }),
  oldParts: defineTable({ old: v.id("old"), file: v.file() }).within("old", "old"),
});
/** The mover's own way to the shard (src/cold.ts), without R2: the steps that write, one at a time. */
const moverOf = (i: Inst) => {
  const { host } = (i as unknown as { cold: { host: ColdHost } }).cold;
  return { host, store: host.store(), rule: host.rules().get("old")! };
};
const oldGroups = (i: Inst) => moverOf(i).store.read(moverOf(i).rule, Date.now(), null, { rows: 100, chars: 1e6 }, () => undefined).groups;
const claims = (i: Inst) => moverOf(i).host.transaction(() => moverOf(i).store.claim(moverOf(i).rule, "c/x", Date.now()));
/** The next group of the file leaves. */
const moves = (i: Inst, all: ColdGroup[]) => {
  const { host, store } = moverOf(i);
  const file = store.files("moving")[0]!;
  const next = all.slice(file.upto / 2, file.upto / 2 + 1);
  host.commit(() => store.move(file, next, next.flatMap((g) => g.lines.map((l) => docDigest(readLine(l).doc))), Date.now()).changes);
};
/** Three old groups, whose file is in R2, and the first of them has left. */
const leaving: { groups: ColdGroup[]; setup: NonNullable<Turn["setup"]> } = {
  groups: [],
  setup: async (i, s, shard) => {
    const [a, b] = await twoFiles(i, s, shard);
    expect(await mutate(i, shard, "t:age", { files: [a, b, b] })).toMatchObject({ ok: true });
    leaving.groups = oldGroups(i);
    expect(leaving.groups.length).toBe(3);
    const file = claims(i);
    moverOf(i).host.transaction(() => moverOf(i).store.written(file, leaving.groups, { bytes: 1, size: 1 }, Date.now()));
    moves(i, leaving.groups);
  },
};
/** The group that left comes back. */
const comesBack = (i: Inst) => {
  const { host, store } = moverOf(i);
  host.commit(() => store.restore(store.files("moving")[0]!, leaving.groups.slice(0, 1), Date.now() + 1e9, Date.now()).changes);
};
/** Each old row is in the shard or in the lines that count, and in one of them only; and so is what it says of files. */
export const oldRowsWhole = (d: string): boolean => {
  const count = (table: string) => rowsOf(d, table).length;
  // (R2 does not have the first file, so once the mover runs again the others leave by the next one.)
  const files = rowsOf(d, "_ember_cold");
  const back = files.reduce((n, f) => n + Number(f[15]), 0);
  const upto = files.reduce((n, f) => n + Number(f[11]), 0) - back;
  const refs = rowsOf(d, "_ember_cold_refs").reduce((n, r) => n + Number(r[3]), 0);
  return count("old") + count("oldParts") + upto === 6 && count("_ember_cold_ids") === upto && refs === upto / 2 && count("_ember_cold_held") === back / 2 && files.every((f) => f[14] === null);
};
/** The first group of a file that has ended is erased: the file is written again with the second one. */
const erased = (i: Inst) => {
  const { host, store } = moverOf(i);
  const [file, to] = [store.files("done")[0]!, store.files("writing")[0]!];
  const [gone, kept] = leaving.groups;
  const hash = new DocSetHash();
  for (const l of kept!.lines) hash.add(readLine(l).doc);
  host.commit(() => store.rewritten(file, to, [kept!], [gone!], { bytes: 1, size: 1, sum: hash.sum }, Date.now()).changes);
};
/** All of a file that has ended is erased, which R2 does not have any more. */
const dropped = (i: Inst) => moverOf(i).host.startOver(() => moverOf(i).store.drop(moverOf(i).store.files("done")[0]!, Date.now()));
/** The erased rows count, or they are gone from all there is; and what is read has a name that nothing deletes. */
export const erasedWhole = (d: string): boolean => {
  const file = rowsOf(d, "_ember_cold")[0]!;
  // (The third group may have left by another file since.)
  const its = (table: string) => rowsOf(d, table).filter((r) => r[1] === file[0]);
  const upto = Number(file[11]) - Number(file[15]);
  const named = [upto, its("_ember_cold_refs").reduce((n, r) => n + Number(r[3]), 0)].join();
  return (file[4] === "done" ? named === "4,2" || named === "2,1" : named === "0,0" && file[4] === "gone") && its("_ember_cold_ids").length === upto && file[14] === null;
};
/** Fills this shard's copies, as their sources do. */
export const fillCopies = async (i: Inst, shard: string, role: unknown, value: unknown): Promise<void> => {
  for (const [source, table, id, doc] of [["auth", "auth:member", "m1", { role }], ["global:main", "shared", SHARED, { _creationTime: 1, v: value }]] as const) {
    const args = { source, snapshot: { id: "s", first: true, rows: [{ table, id, doc }], end: { cut: 5 } } };
    expect(await i.mutation(shard, REPLICA_APPLY_FN, args, null, true)).toMatchObject({ ok: true });
  }
};
/** What `fillCopies` gives the copies of the version deployed now. */
export const copied = (): [role: unknown, value: unknown] => (deployed === copies2 ? [2, "1"] : ["owner", 1]);
/** Applies copies, all of them. */
const applied = async (i: Inst, shard: string, n: number, args: Record<string, unknown>) => expect(await i.mutation(shard, REPLICA_APPLY_FN, args, null, true)).toMatchObject({ ok: true, value: { applied: n } });
const SHARED = "shared_01J00000000000000000000000";
const sharedRow = (v: number) => ({ table: "shared", id: SHARED, doc: { _creationTime: 1, v } });
/** A restore's end waits for the platform's bookmark, which stores what came before: longer than the hook takes to notice (`cutCheck`). */
const storesWhatCame = (i: Inst, s: DurableObjectState) =>
  void ((i as unknown as { ctx: { storage: { getCurrentBookmark(): Promise<string> } } }).ctx.storage.getCurrentBookmark = async () => (await s.storage.sync(), "bookmark-7"));
/** What a target pulls (docs/design/replicated-snapshots.md §6.3): a snapshot, and the deltas after it. */
const pull = (g: string, seq: number) => ({ source: "global:main", pull: { tl: [1, "n"], g, prev: seq, snapshot: { seq, rows: [sharedRow(seq)] }, rows: [{ seq: seq + 1, op: "upsert", ...sharedRow(seq + 1) }] } });
/** Two files whose bytes have arrived. */
const twoFiles = async (i: Inst, s: DurableObjectState, shard: string): Promise<string[]> => {
  const ids: string[] = [];
  for (let n = 0; n < 2; n++) ids.push(((await i.fileGenerateUpload(shard, {} as never)) as unknown as { value: { storageId: string } }).value.storageId);
  // Nothing names them yet, and unnamed files go at once here (`gcGraceMs`).
  s.storage.sql.exec("UPDATE _files SET state = 'ready', zero_since = ?", realNow() + later);
  return ids;
};
/** Bodies of `v.blob()` fields, one to copy to R2 and one that stays, each in a page. R2 has none yet, and answers nothing here. */
const twoBodies = async (i: Inst, shard: string): Promise<string[]> => {
  i.env = { ...i.env, EMBER_FILES: { put: () => new Promise(() => undefined), delete: async () => undefined, list: async () => ({ objects: [], truncated: false }) } };
  const ids: string[] = [];
  for (const html of ["x".repeat(20_000), "small"]) ids.push(((await mutate(i, shard, "t:put", { table: "pages", doc: { html } })) as { value: string }).value);
  return ids;
};
const blobsOf = (i: Inst) => (i as unknown as { blobs: { copy(): Promise<void>; collect(): Promise<void>; putting: Set<string>; running: boolean } }).blobs;
/** Every body has its bytes in the shard or is said to be in R2, and there are no other bytes. */
const bodiesWhole = (d: string): boolean => {
  const here = [...rowsOf(d, "_ember_blobs_new"), ...rowsOf(d, "_ember_blobs_kept")].map((r) => r[0]);
  const local = rowsOf(d, "_files").filter((r) => r.includes("local")).map((r) => r[0]);
  return JSON.stringify(here.sort()) === JSON.stringify(local.sort());
};
const attachedTo = async (i: Inst, shard: string, files: string[]): Promise<void> => {
  for (const file of files) expect(await mutate(i, shard, "t:put", { table: "attached", doc: { note: "old", file } })).toMatchObject({ ok: true });
};
/** Sets the config the shards boot with, the Worker's own functions included. */
export const deploy = (c: EmberConfig): void => void createEmberWorker((deployed = c));
let deployed: EmberConfig | undefined;

// ------------------------------------------------------------------ driving a shard

/** What the turns call: the shard's RPCs and its private boot. */
export type Inst = Pick<Shard, "alarm" | "authInbox" | "authInboxSkip" | "authSessionEvents" | "authSessionSkip" | "cancelJob" | "enqueueJob" | "fileFail" | "fileGenerateUpload" | "fileReady" | "importBatch" | "importBegin" | "importBodies" | "importClose" | "importExport" | "importFinish" | "importLoad" | "inspect" | "mutation" | "query" | "registerShard" | "restoreFinish" | "settleActionJobs" | "status"> & { boot(): Promise<void>; env: Record<string, unknown>; cfg: EmberConfig; recordBookmark(reason: string): Promise<unknown>; registerInCatalog(resync: boolean): Promise<void> };
export const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
export const idOf = (shard: string) => env.SHARD.idFromName(shard).toString();
export const mutate = (i: Inst, shard: string, fn: string, args: unknown = {}) => i.mutation(shard, fn, args, null, true);
export const past = (s: DurableObjectState) => s.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE state = 'pending'");
export const meta = (s: DurableObjectState, k: string, value: string) => s.storage.sql.exec("INSERT INTO _ember_rt_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, value);

/** The rows of a table in a dump (`dumpTables`). */
export const rowsOf = (dump: string, table: string): unknown[][] => JSON.parse(dump.split("\n").find((l) => l.startsWith(`${table}: `))?.slice(table.length + 2) ?? "[]") as unknown[][];
export const metaOf = (dump: string, k: string) => (rowsOf(dump, "_ember_rt_meta").find((r) => r[0] === k)?.[1] ?? null) as string | null;
/** The boot of a newly deployed version, on this instance. */
export const bootAs = (c: EmberConfig) => (i: Inst, _s: DurableObjectState, shard: string) => {
  deploy(c);
  i.cfg = getEmberConfig();
  forgetVerifiedInIsolate(idOf(shard));
  return i.boot();
};
/** A due row of `sessions` leased by the job `jobId`. */
export const leasedBy = async (i: Inst, s: DurableObjectState, shard: string, jobId: string, job: Record<string, unknown>) => {
  const row = (await mutate(i, shard, "t:put", { table: "sessions", doc: { at: null } })) as { value: string };
  await i.enqueueJob(shard, { args: {}, runAt: Date.now() + later, jobId, ...job } as never);
  for (const d of DUE_DDL) s.storage.sql.exec(d);
  const binding = (await i.inspect()).due[0]!.binding;
  s.storage.sql.exec("INSERT INTO _ember_due (binding, id, state, attempts, job_id, updated_at) VALUES (?, ?, 'leased', 0, ?, 0)", binding, row.value, jobId);
  (i as unknown as { due: { resetStore(): void } }).due.resetStore();
};
/** No lease outlives its job. */
export const noOrphanLease = (jobId: string) => (d: string) => !rowsOf(d, "_ember_due").some((r) => r.includes(jobId)) || rowsOf(d, "_jobs").some((r) => r.includes(jobId) && !r.includes("canceled") && !r.includes("success"));

/** Jobs that are due, one per number, and what a marker calls them. */
const jobsIn = async (i: Inst, s: DurableObjectState, shard: string, ns: number[]): Promise<Array<[number, string]>> => {
  for (const n of ns) await i.enqueueJob(shard, { fn: "t:job", args: { n }, runAt: Date.now() + later, jobId: `job${n}` } as never);
  past(s);
  return s.storage.sql.exec("SELECT id, job_id FROM _jobs ORDER BY id").toArray().map((r) => [Number(r.id), String(r.job_id)]);
};
/** Each job saved its document and is over, or neither. */
const ranOrWaits = (ns: number[]) => (d: string): boolean =>
  ns.every((n) => rowsOf(d, "docs").filter((r) => JSON.stringify(r).includes(`job ${n}`)).length === (rowsOf(d, "_jobs").some((r) => r.includes(`job${n}`) && r.includes("pending")) ? 0 : 1));

/** Runtime tables two versions old, with a job. */
export const olderTables = (s: DurableObjectState): void => {
  const { sql } = s.storage;
  sql.exec("DROP TABLE _jobs");
  sql.exec(`CREATE TABLE _jobs (id INTEGER PRIMARY KEY, run_at INTEGER NOT NULL, fn TEXT NOT NULL, args TEXT NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, last_error TEXT, dedup_key TEXT UNIQUE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, job_id TEXT) STRICT`);
  sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, created_at, updated_at, job_id) VALUES (?, 't:job', '{}', 'mutation', 5, 0, 0, 'kept')", Date.now() + later);
  meta(s, "rt_schema", "2");
};
export const LAYOUT = { layout: "buckets", n: 16, incarnation: "0123456789abcdef" };
/** The shard finds itself in the bucketed catalog, whose buckets (and `global:main`) answer `api`, or nothing. */
export const inBuckets = (i: Inst, api: Record<string, () => Promise<unknown>>): void => {
  (i as unknown as { bucketLayout(): unknown }).bucketLayout = () => LAYOUT;
  const stub = new Proxy({}, { get: (_t, k) => api[k as string] ?? (() => new Promise(() => undefined)) });
  // The registration that ends every setup (`cutAt`) is not made here.
  i.registerInCatalog = async () => undefined;
  i.env = { ...i.env, SHARD: { idFromName: (name: string) => env.SHARD.idFromName(name), get: () => stub } };
};

/** Asks for the upgrade of the shard's tables (docs/design/key-format-4.md §6). */
const upgradeOf = async (i: Inst, shard: string, tables: string[] | null = null) => {
  notOlder(i);
  expect(await (i as unknown as Shard).storageUpgrade(shard, { action: "start", tables })).toMatchObject({ ok: true, value: { working: true } });
};

/** As under a version that no longer asks for an older format. */
const notOlder = (i: Inst) => void ((i as unknown as { engine: { compactFormat: unknown } }).engine.compactFormat = undefined);
/** Three documents of Convex with one `_creationTime` (docs/design/compact-import.md §4). */
const tiedDocs = () => [1, 2, 3].map((n) => ({ _id: makeConvexId(1, seededRandom(n)), _creationTime: 1_700_000_000_000, body: "text", room: "a", n }));
/** `docs` in classic storage with those, as an import of before #216 left it. */
const classicDocs = async (i: Inst, shard: string) => {
  expect(await i.importBegin(shard, { foreignIds: { convex: { 1: "docs" } }, tables: ["docs"], blobs: true })).toMatchObject({ ok: true });
  expect(await i.importBatch(shard, { table: "docs", docs: tiedDocs(), deletes: [] })).toMatchObject({ ok: true, value: { written: 3 } });
  expect(await i.importFinish(shard)).toMatchObject({ ok: true });
};
const endsImport = async (i: Inst, shard: string) => void expect(await i.importFinish(shard)).toMatchObject({ ok: true });
/** Of three documents of one time, two are elsewhere: exactly then their times are remembered. */
const movedWhole = (d: string) => (rowsOf(d, "_import_moved").length === 2) === (new Set(rowsOf(d, "docs").map((r) => JSON.stringify(r.filter((x) => typeof x === "number" && Math.floor(x) === 1_700_000_000_000)))).size > 1);

/** Uploads that nobody has ended, made at version 0, and a commit after them. */
async function uploadLater(i: Inst, shard: string, n: number): Promise<void> {
  const ids: string[] = [];
  while (ids.length < n) ids.push(((await i.fileGenerateUpload(shard, {} as never)) as unknown as { value: { storageId: string } }).value.storageId);
  (i as unknown as { uploads: string[] }).uploads = ids;
  expect(await mutate(i, shard, "t:add", { room: "a", n: 1 })).toMatchObject({ ok: true });
}
const uploaded = (i: Inst) => (i as unknown as { uploads: string[] }).uploads;
/** An upload that is pending no more, and the version from which on its answers are those of now (file-changes.ts), go together. */
const filesTold = (d: string, before: string): boolean => {
  const pending = (of: string) => rowsOf(of, "_files").filter((r) => r.includes("pending")).length;
  return pending(d) < pending(before) === (metaOf(d, "files_changed") !== metaOf(before, "files_changed"));
};
/** A turn, and what is there before it. */
export interface Turn {
  setup?: (i: Inst, s: DurableObjectState, shard: string) => unknown;
  run: (i: Inst, s: DurableObjectState, shard: string) => unknown;
  /** The turn that ends what this one is a part of: what is computed from its documents is whole only then. */
  ends?: (i: Inst, shard: string) => unknown;
  /** Two writes that must agree (§2 of the design), over any state the platform may keep (a dump), against the one before. */
  pair?: (found: string, before: string) => boolean;
  /** It has no transaction of several writes: nothing to cut in half. */
  single?: true;
  /** How far ahead of the clock it runs. */
  ahead?: number;
  /** The name the shard goes by (default: a new one of its own). */
  as?: string;
  /** What runs is a boot. */
  boot?: true;
  /** It changes no document. */
  keeps?: true;
  /** That boot is a deploy, from the version before to another one. */
  previous?: true;
  /** The version the shard is set up with (default: `v1`). */
  from?: EmberConfig;
}
// Runs on a fresh physical object, before any Shard boot. The independent-object sweep can
// cut its creation from the first write, including the guard, unlike an already booted app.
export function createRootTurn(_i: unknown, state: DurableObjectState) {
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) },
    tables: {
      roots: defineTable({ org: v.string() }).shard("org", "org"),
      children: defineTable({ org: v.string(), root: v.id("roots") }).shard("org", "org").within("roots", "root"),
    } });
  rootRangeEngine({ driver: new DoSqlDriver(state.storage), schema }, "org:a", "create");
}

// Begin, catalog admission, owner choice and publication are separate turns.
// Only the last turn writes both map records as well as the journal.
export function createDirectoryTurns(_i: unknown, state: DurableObjectState) {
  const db = new DoSqlDriver(state.storage);
  const shard = "org:a", name = rangeDirectoryName(shard);
  const first = beginCreation(db, name, shard, "a".repeat(64), () => "00000000-0000-4000-8000-000000000001");
  const key = { plan: first.plan, shard, schema: first.schema, id: first.id, ok: true } as const;
  const copy = "00000000-0000-4000-8000-000000000002";
  acknowledgeCreation(db, name, { ...key, kind: "claimed" });
  acknowledgeCreation(db, name, { ...key, kind: "staged", copy });
  acknowledgeCreation(db, name, { ...key, kind: "activated", copy });
}

// Preparation must persist the bucket identity and the pending kind together.
// A second turn consumes the simulated issuer's pin.
export function createEnrollmentTurns(bucket: DirBucket, deployment: Parameters<typeof prepareCatalog>[1]) {
  const target = prepareCatalog(bucket, deployment, () => "00000000-0000-4000-8000-000000000003");
  expect(enableCatalog(bucket, deployment, target)).toBe(true);
}

// The registration, counters, aggregate debt and two copies must survive together.
export async function createCatalogTurn(bucket: DirBucket, deployment: Parameters<typeof prepareCatalog>[1], shard: string) {
  const key = { plan: "single-v1", shard, schema: deployment.schema, id: "00000000-0000-4000-8000-000000000001" } as const;
  const scope = { ...deployment, storage: "00000000-0000-4000-8000-000000000003" };
  expect(await bucket.claimRange(2, { ...key, phase: "claim", copy: null }, { ...key, pristine: true, scope }))
    .toEqual({ ...key, ok: true, kind: "claimed" });
}

// Each distinct ordinary name needs two markers in the registration turn.
export async function ordinaryCatalogTurn(bucket: DirBucket, deployment: Parameters<typeof prepareCatalog>[1], shards: string[]) {
  const { n, incarnation } = deployment;
  const rows = shards.map((shard, i) => ({ shard, registeredAt: i + 1 }));
  expect(await bucket.import({ p: DIR_PROTOCOL, b: bucket.b, n, incarnation, rows }))
    .toMatchObject({ ok: true, inserted: new Set(shards).size });
}

function initialFixture() {
  const shard = "org:a";
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) },
    tables: {
      notes: defineTable({ org: v.string() }).shard("org", "org"),
      replies: defineTable({ org: v.string(), note: v.id("notes") }, { idPrefix: "reply" })
        .shard("org", "org").within("notes", "note"),
    } });
  const key = { plan: "single-v1", shard, schema: schema.manifest.version, id: "00000000-0000-4000-8000-000000000001" } as const;
  return { shard, schema, key, copy: "00000000-0000-4000-8000-000000000002" };
}

// First staging binds the copy to the new schema. Activation changes only that binding.
export function createOwnerTurns(_i: unknown, state: DurableObjectState) {
  const db = new DoSqlDriver(state.storage);
  const { shard, schema, key, copy } = initialFixture();
  const name = rangeOwnerName({ shard, generation: 1, owner: 1 });
  const app = { schema, functions: { "notes:add": mutationGeneric({ args: {}, handler: () => null }) } };
  initialOwnerTurn(db, name, app, { ...key, phase: "stage", copy: null }, () => copy);
  initialOwnerTurn(db, name, app, { ...key, phase: "activate", copy });
}

// A real engine insert and its retained answer share one write turn.
// Hold the owner's clock fixed so the table name cannot roll during the sweep.
export function publishedTurn(setup: boolean, child = false) {
  const { shard, schema, key, copy } = initialFixture();
  const fn = "notes:add", publication = { ...key, phase: "published", copy } as const;
  const add = mutationGeneric({ args: {}, handler: ctx => {
    const note = ctx.db.insert("notes", { org: "a" });
    if (!child) return note;
    const id = makeRangeChild("reply", ctx.now * 1000, () => 0.25, groupToken(note) ^ 1) as GenericId<"replies">;
    return ctx.db.insert("replies", { org: "a", note }, { id });
  } });
  const writer = rangeRootMutation(rangeMutationPlan({ schema, functions: { [fn]: add } }), fn, publication);
  return async (i: unknown, state: DurableObjectState) => {
    const now = Date.now;
    Date.now = () => week;
    try {
      if (setup) return createOwnerTurns(i, state);
      const router = new RangeRouter(async () => ({ shard, generation: 1, version: 1,
        entries: [{ lo: 0, hi: 65536, epoch: 1, owner: 1 }] }), Date.now);
      const op = { shard, fn, args: "{}", seed: 17, time: 1800000000000, generation: 1, clientId: "tab", mid: "1" };
      const answer = await writer.dispatch(router, op, null, async (name, route, request) =>
        writer.receive(new DoSqlDriver(state.storage), name, route, request, null));
      expect(answer.ok && typeof answer.value === "string").toBe(true);
    } finally { Date.now = now; }
  };
}

// Force an id-less registered insert onto the half containing its stable
// home. The same draw stream runs on every cut and control.
export function fixedMutationTurn(setup: boolean) {
  const shard = "org:a", fn = "notes:add";
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) },
    tables: { notes: defineTable({ org: v.string() }).shard("org", "org") } });
  const add = mutationGeneric({ args: {}, handler: ctx => ctx.db.insert("notes", { org: "a" }) });
  const map = { shard, generation: 1, version: 1, entries: [
    { lo: 0, hi: 32768, owner: 1, epoch: 1 }, { lo: 32768, hi: 65536, owner: 2, epoch: 1 },
  ] };
  const installed = rangeStaticMutations(rangeMutationPlan({ schema, functions: { [fn]: add } }), map, () => week);
  const writer = installed.bind(fn);
  return async (_i: unknown, state: DurableObjectState) => {
    const db = new DoSqlDriver(state.storage);
    const router = new RangeRouter(async () => map, () => week);
    const op = { shard, fn, args: "{}", seed: 17, time: 1800000000000, generation: 1, clientId: "tab", mid: "1" };
    const answer = await writer.dispatch(router, op, null, async (name, route, request) => {
      if (!setup) return writer.receive(db, name, route, request, null);
      rootRangeEngine({ schema, driver: db }, shard, "create", { ...route, draws: 256 });
      db.transaction(() => {
        db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
        db.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)",
          JSON.stringify({ ...route, state: "serving", staticStamp: installed.stamp }));
        stageResults(db, week);
      });
      return { ok: true, value: "ready" };
    });
    expect(answer.ok && typeof answer.value === "string").toBe(true);
  };
}

// Local #225 prototype. Initial creation and an idle rollover each have
// to survive a stop between the two table definitions.
export function stageOutcomeTurn(_i: unknown, state: DurableObjectState) {
  stageResults(new DoSqlDriver(state.storage), 0);
}

export function rotateOutcomeTurn(step: "setup" | "next" | "idle") {
  return (_i: unknown, state: DurableObjectState) => {
    const db = new DoSqlDriver(state.storage);
    if (step === "setup") retentionFixture(db);
    const now = step === "setup" ? 0 : step === "next" ? week : 2 * week;
    expect(direct(db, rangeOwnerName(retentionRoute), retentionRoute, step, now, () => effect(db)))
      .toEqual({ ok: true, value: JSON.stringify({ version: step === "setup" ? 1 : 2 }) });
  };
}

// A seal must never leave a subset of the resident results or either marker alone.
export function sealTurn(setup: boolean) {
  return (_i: unknown, state: DurableObjectState) => {
    const db = new DoSqlDriver(state.storage);
    const pin = { shard: "org:a", generation: 1, activation: "00000000-0000-4000-8000-000000000001",
      sealer: "00000000-0000-4000-8000-000000000003",
      schema: "a".repeat(64), epoch: "00000000-0000-4000-8000-000000000002", version: 1, dedup: 1, previous: false, ringRows: 0 };
    if (setup) return db.transaction(() => {
      db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
      for (const [k, v] of Object.entries({ shard: pin.shard, epoch: pin.epoch, schema_version: pin.schema,
        rt_schema: "5", version: "1", dedup_gen: "1" })) db.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", k, v);
      db.exec("CREATE TABLE _ember_changes (slot INTEGER PRIMARY KEY, version INTEGER, open INTEGER, dedup TEXT)");
      db.exec("CREATE TABLE _ember_dedup_1 (identity TEXT, client_id TEXT, mid TEXT, at INTEGER, result TEXT)");
    });
    const result = JSON.stringify({ ok: true, version: 1, value: null });
    sealRangeTurn(db, pin.shard, pin, pin.sealer, [["a", "client", "1", result], ["a", "client", "2", result]], 1);
  };
}

// The adapters here use test tables. The effect and its retry decision
// must survive together, including a kill between these two writes.
export function retryTurn(setup: boolean) {
  return (_i: unknown, state: DurableObjectState) => {
    const db = new DoSqlDriver(state.storage);
    const route = { shard: "org:a", generation: 1, version: 1, owner: 1, epoch: 1, lo: 0, hi: 65536, token: 4 };
    if (setup) return db.transaction(() => {
      db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
      db.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...route, state: "serving" }));
      db.exec("CREATE TABLE effects (n INTEGER NOT NULL) STRICT");
      db.exec("CREATE TABLE outcomes (k TEXT PRIMARY KEY, token INTEGER NOT NULL, result TEXT NOT NULL) STRICT");
    });
    const request = { identity: "user", clientId: "client", mid: "1", token: 4 };
    expect(rangeMutationTurn(db, rangeOwnerName(route), route, request, "fresh", {
      load: () => null, local: () => true,
      apply() { db.exec("INSERT INTO effects VALUES (1)"); return "answer"; },
      insert({ key, token, result }) {
        db.exec("INSERT INTO outcomes VALUES (?, ?, ?)", key, token, result);
        return true;
      },
    })).toEqual({ ok: true, value: "answer" });
  };
}

// A parent field, its index keys, the descendant tokens and their forwards are one change.
export function groupTurn(mode: "create" | "open") {
  const now = () => 1_800_000_000_000;
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
    roots: defineTable({ org: v.string() }, { idPrefix: "root" }).shard("org", "org"),
    items: defineTable({ org: v.string(), root: v.id("roots") }, { idPrefix: "item" }).shard("org", "org").within("roots", "root"),
    parts: defineTable({ org: v.string(), item: v.id("items") }).shard("org", "org").within("items", "item"),
  } });
  const a = makeIdMicros("root", now() * 1000, () => 0.25) as GenericId<"roots">;
  const b = makeIdMicros("root", now() * 1000, () => 0.5) as GenericId<"roots">;
  const item = makeIdMicros("item", now() * 1000, () => 0.75) as GenericId<"items">;
  return (_i: unknown, state: DurableObjectState) => {
    const e = rootRangeEngine({ driver: new DoSqlDriver(state.storage), schema, now, random: () => 0.5 }, "org:a", mode);
    e.runMutation(mutationGeneric({ handler: ({ db }) => {
      if (mode === "open") return db.patch(item, { root: b });
      db.insert("roots", { org: "a" }, { id: a });
      db.insert("roots", { org: "a" }, { id: b });
      db.insert("items", { org: "a", root: a }, { id: item });
      db.insert("parts", { org: "a", item });
      db.delete(a);
    } }), {});
  };
}

export const turns: Record<string, Turn> = {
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
  "the refusals of a socket's mutations that waited for a deploy": {
    run: (i) => {
      const s = i as unknown as { denyFrame(ws: unknown, sid: string, frame: unknown, dedup: unknown): void; answerHeld(held: Iterable<unknown>, later: boolean): void; heldBehind: Set<unknown> };
      for (const mid of ["1", "2"]) s.denyFrame({}, "gone", { t: "mres", mid, ok: false, error: { code: "Unavailable", message: "x", data: { reason: "deploying" } } }, { identity: "ann", clientId: "c", mid });
      s.answerHeld([...s.heldBehind], true);
    },
    pair: (d) => [0, 2].includes(rowsOf(d, "_ember_dedup_1").length),
    keeps: true,
  },
  "a mutation that only schedules": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, _s, shard) => mutate(i, shard, "t:plan"),
  },
  "a write to a replicated table in global:main": {
    as: "global:main",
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
  // Jobs whose turn was killed (#505): the marker, what the next turn makes of it, and a suspect alone.
  "a late group of scheduled mutations, under its marker": {
    setup: async (i, s, shard) => {
      await jobsIn(i, s, shard, [1, 2, 3]);
      s.storage.sql.exec("UPDATE _jobs SET run_at = 1, updated_at = 1");
    },
    run: (i) => i.alarm(),
    pair: ranOrWaits([1, 2, 3]),
  },
  "the record of a kill in a group": {
    setup: async (i, s, shard) => meta(s, "jobs_inflight", JSON.stringify({ suspects: [], run: { jobs: await jobsIn(i, s, shard, [1, 2]), alone: false } })),
    run: (i) => i.alarm(),
    single: true,
    keeps: true,
  },
  "the record of a kill of one job, its last": {
    setup: async (i, s, shard) => {
      await leasedBy(i, s, shard, "leaser", { fn: "t:job", args: { n: 1 }, maxAttempts: 1 });
      s.storage.sql.exec("UPDATE _jobs SET last_error = 'JobKilled: x', run_at = 1");
      const row = Number(s.storage.sql.exec("SELECT id FROM _jobs").one().id);
      meta(s, "jobs_inflight", JSON.stringify({ suspects: [[row, "leaser"]], run: { jobs: [[row, "leaser"]], alone: true } }));
    },
    run: (i) => i.alarm(),
    // The attempt, the marker and the lease go together.
    pair: (d) => new Set([rowsOf(d, "_jobs").some((r) => r.includes("failed")), metaOf(d, "jobs_inflight") === null, !rowsOf(d, "_ember_due").some((r) => r.includes("leaser"))]).size === 1,
    keeps: true,
  },
  "a suspect in a turn of its own": {
    setup: async (i, s, shard) => {
      meta(s, "jobs_inflight", JSON.stringify({ suspects: await jobsIn(i, s, shard, [1]) }));
      s.storage.sql.exec("UPDATE _jobs SET last_error = 'JobKilled: x'");
    },
    run: (i) => {
      (i as unknown as { suspectNext: boolean }).suspectNext = true;
      return i.alarm();
    },
    pair: (d) => ranOrWaits([1])(d) && rowsOf(d, "docs").length === (metaOf(d, "jobs_inflight") === null ? 1 : 0),
  },
  "a lost action job, its last attempt": {
    setup: async (i, s, shard) => {
      await leasedBy(i, s, shard, "leaser", { fn: "t:act", kind: "action", maxAttempts: 1 });
      s.storage.sql.exec("UPDATE _jobs SET state = 'running', last_error = 'JobKilled: x', run_at = 1");
    },
    run: (i) => i.alarm(),
    pair: (d) => rowsOf(d, "_jobs").some((r) => r.includes("failed")) === !rowsOf(d, "_ember_due").some((r) => r.includes("leaser")),
    keeps: true,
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
  "an action job after a sign of a kill": {
    setup: async (i, s, shard) => {
      await i.enqueueJob(shard, { fn: "t:act", args: {}, kind: "action", runAt: Date.now() + later } as never);
      s.storage.sql.exec("UPDATE _jobs SET run_at = 1, updated_at = 1");
    },
    run: (i) => i.alarm(),
    single: true,
  },
  "a suspect that is gone leaves the list": {
    setup: async (i, s, shard) => {
      meta(s, "jobs_inflight", JSON.stringify({ suspects: [[999, "gone"], ...(await jobsIn(i, s, shard, [1]))] }));
      s.storage.sql.exec("UPDATE _jobs SET run_at = ?", Date.now() + later);
    },
    run: (i) => i.alarm(),
    single: true,
    keeps: true,
  },
  "a cron's job and the minute it is for": {
    run: (i, _s, shard) => i.enqueueJob(shard, { fn: "t:job", args: { n: 1 }, runAt: Date.now() + later, jobId: "ticked", cron: { name: "tick", minute: 7 } } as never),
    pair: (d) => rowsOf(d, "_jobs").some((r) => r.includes("ticked")) === (metaOf(d, "cron:tick") === "7"),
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
  "a session events delivery": {
    run: (i, _s, shard) => i.authSessionEvents(shard, 0, SESSIONS as never, { epoch: "1".repeat(32), why: "first", fn: "t:nothing" }),
  },
  "the end of an upload": {
    setup: async (i, _s, shard) => void (await uploadLater(i, shard, 1)),
    run: async (i, _s, shard) => expect(await i.fileReady(shard, uploaded(i)[0]!, { size: 1, etag: "e" })).toMatchObject({ ok: true }),
    pair: filesTold,
    keeps: true,
  },
  "an upload that is refused": {
    setup: async (i, _s, shard) => void (await uploadLater(i, shard, 1)),
    run: (i, _s, shard) => i.fileFail(shard, uploaded(i)[0]!),
    pair: filesTold,
    keeps: true,
  },
  "the file GC": {
    setup: async (i, s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      // More than one DELETE takes (90 ids each): the end of the turn is a transaction of two writes.
      for (let n = 0; n < 92; n++) expect((await i.fileGenerateUpload(shard, {} as never)).ok).toBe(true);
      // Held until the turn: due now, the shard's own alarm could collect them first.
      (i as unknown as { nextFilesAt: number | undefined }).nextFilesAt = undefined;
    },
    run: (i) => i.alarm(),
    ahead: 48 * later,
    pair: filesTold,
  },
  "a mutation that writes the first bodies of a shard": {
    setup: (i) => void (i.env = { ...i.env, EMBER_FILES: undefined }),
    run: async (i, _s, shard) => expect(await mutate(i, shard, "t:pages")).toMatchObject({ ok: true }),
    pair: (d) => bodiesWhole(d) && rowsOf(d, "pages").length === rowsOf(d, "_files").length,
  },
  "the end of a copy of bodies to R2": {
    setup: async (i, _s, shard) => void (await twoBodies(i, shard)),
    run: async (i) => {
      i.env = { ...i.env, EMBER_FILES: { put: async () => undefined } };
      blobsOf(i).putting.clear();
      await blobsOf(i).copy();
    },
    pair: bodiesWhole,
    keeps: true,
  },
  "the collection of bodies": {
    setup: async (i, _s, shard) => {
      for (const id of await twoBodies(i, shard)) await mutate(i, shard, "t:remove", { id });
      blobsOf(i).putting.clear();
    },
    run: (i) => blobsOf(i).collect(),
    ahead: 2 * later,
    pair: bodiesWhole,
    keeps: true,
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
      expect(await i.importBegin(shard, { foreignIds: { convex: { 1: "docs" } }, tables: ["docs"], blobs: true })).toMatchObject({ ok: true });
    },
    run: async (i, _s, shard) => {
      const rows = (await i.importExport(shard, "docs", 0, 10, { blobs: true })) as unknown as { value: { docs: Array<Record<string, unknown>> } };
      const doomed = (i as unknown as { doomed: string }).doomed;
      return i.importBatch(shard, { table: "docs", docs: [{ ...rows.value.docs[0], n: 7 }, { ...rows.value.docs[0], _id: makeConvexId(1, seededRandom(1)), n: 8 }], deletes: [doomed] });
    },
    ends: endsImport,
    // The documents, the deletes and the epoch.
    pair: (d, before) => (JSON.stringify(rowsOf(d, "docs")) === JSON.stringify(rowsOf(before, "docs"))) === (metaOf(d, "epoch") === metaOf(before, "epoch")) && (rowsOf(d, "docs").length === 0 || JSON.stringify(rowsOf(d, "docs")) === JSON.stringify(rowsOf(before, "docs")) || rowsOf(d, "docs").length === 1),
  },
  "an import's begin, of a table with documents": {
    setup: async (i, s, shard) => {
      for (const n of [1, 2]) await mutate(i, shard, "t:add", { room: "a", n });
      await attachedTo(i, shard, await twoFiles(i, s, shard));
    },
    run: (i, _s, shard) => i.importBegin(shard, { foreignIds: { convex: { 1: "docs" } }, tables: ["docs", "pages"], blobs: true }),
    keeps: true,
  },
  "an import's begin, of a classic table with documents of one time": {
    from: { ...v1, compactFormat: 3 },
    setup: (i, _s, shard) => classicDocs(i, shard),
    run: (i, _s, shard) => (notOlder(i), i.importBegin(shard, { tables: ["docs"], blobs: true })),
    // The times that documents moved from are there with the new table.
    pair: movedWhole,
  },
  "an import's batch with documents of one time": {
    setup: async (i, _s, shard) => {
      expect(await i.importBegin(shard, { foreignIds: { convex: { 1: "docs" } }, tables: ["docs"], blobs: true })).toMatchObject({ ok: true });
    },
    run: (i, _s, shard) => i.importBatch(shard, { table: "docs", docs: tiedDocs(), deletes: [] }),
    ends: endsImport,
    pair: (d) => rowsOf(d, "docs").length === 3 && movedWhole(d) || rowsOf(d, "docs").length + rowsOf(d, "_import_moved").length === 0,
  },
  "a request of an import's plan, the first of its shard, for a table with documents and one without": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, _s, shard) => i.importLoad(shard, { plan: "p", number: 1, foreignIds: { convex: { 1: "docs", 2: "pages" } }, replaces: ["o"], tables: [{ table: "docs", docs: tiedDocs() }, { table: "pages", docs: [] }], blobs: true }),
    ends: endsImport,
    // What the shard says that it wrote, and what is there.
    pair: (d) => (rowsOf(d, "_import_loads").length === 2) === (rowsOf(d, "docs").length === 4),
  },
  "a request of an import's plan that prepares a classic table with documents of one time": {
    from: { ...v1, compactFormat: 3 },
    setup: (i, _s, shard) => classicDocs(i, shard),
    run: (i, _s, shard) => (notOlder(i), i.importLoad(shard, { plan: "p", number: 1, tables: [{ table: "docs", docs: [] }], blobs: true })),
    pair: movedWhole,
  },
  "a request of an import's plan that is closed, the first that the shard hears of": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, _s, shard) => i.importClose(shard, { plan: "p", number: 1 }),
    keeps: true,
  },
  "an import's bodies": {
    setup: async (i, s, shard) => {
      for (const id of await twoBodies(i, shard)) await mutate(i, shard, "t:remove", { id });
      expect(await i.importBegin(shard, { tables: ["pages"], blobs: true })).toMatchObject({ ok: true });
      (i as unknown as { was: unknown[] }).was = s.storage.sql.exec('SELECT id, size FROM _files').toArray();
    },
    // Those that wait for their collection, with other bytes now, and new ones.
    run: (i, _s, shard) => {
      const was = (i as unknown as { was: Array<{ id: string; size: number }> }).was.map((r) => ({ id: r.id, size: r.size, text: true, table: "pages", createdAt: 1 }));
      const key = newImportKey(shard, was.find((r) => r.size > 5)!.id);
      const bytes = new TextEncoder().encode("small");
      const rows = [...was.map((r) => (r.size > 5 ? { ...r, key } : { ...r, bytes })), { id: `_storage_${"0".repeat(26)}`, size: 5, text: true, table: "pages", createdAt: 1, bytes }];
      return i.importBodies(shard, rows, new Map([[key, { size: 20_000, uploaded: Date.now() }]]));
    },
    pair: (d) => bodiesWhole(d) && [2, 4].includes(rowsOf(d, "_files").length),
  },
  "an import's end": {
    setup: async (i, _s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      expect(await i.importBegin(shard, { tables: ["docs"], blobs: true })).toMatchObject({ ok: true });
      const rows = (await i.importExport(shard, "docs", 0, 10, { blobs: true })) as unknown as { value: { docs: unknown[] } };
      expect(await i.importBatch(shard, { table: "docs", docs: rows.value.docs })).toMatchObject({ ok: true });
    },
    run: (i, _s, shard) => i.importFinish(shard),
    // Staged indexes and the flag that has them filled.
    pair: (d) => rowsOf(d, "_ember_indexes").length === 0 || metaOf(d, "backfill") === "1",
  },
  "the alarm that counts the files of an import nobody finished": {
    setup: async (i, s, shard) => {
      await attachedTo(i, shard, await twoFiles(i, s, shard));
      s.storage.sql.exec("UPDATE _files SET refcount = 5");
      s.storage.sql.exec("INSERT INTO _ember_meta (key, value) VALUES ('import_open', ?)", JSON.stringify({ since: 1, last: 1 }));
      // (Written past the shard, which knows of none by now.)
      Object.assign(i, { noImport: false });
    },
    run: (i) => i.alarm(),
    // That it counts is written down before, and the import is over with the count or not at all.
    pair: (d) => {
      const counted = rowsOf(d, "_files").every((r) => r[4] === 1);
      return counted ? !rowsOf(d, "_ember_meta").some((r) => r[0] === "import_open") : rowsOf(d, "_files").every((r) => r[4] === 5) && rowsOf(d, "_ember_meta").some((r) => r[0] === "import_open");
    },
  },
  "the first alarm after 0.11 left an import open": {
    setup: async (i, s, shard) => {
      await attachedTo(i, shard, await twoFiles(i, s, shard));
      s.storage.sql.exec("INSERT INTO _ember_meta (key, value) VALUES ('import_touched', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(["_files"]));
      Object.assign(i, { noImport: false });
    },
    run: (i) => i.alarm(),
    // That it is open, and the mark without which the next start would ask again.
    pair: (d) => {
      const of = (key: string) => String(rowsOf(d, "_ember_meta").find((r) => r[0] === key)?.[1] ?? "");
      return (of("import_open") !== "") === of("import_touched").includes("*");
    },
  },
  "a deploy's migration and what it does to the due rows": {
    setup: async (i, s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      await leasedBy(i, s, shard, "leaser", { fn: "t:job", args: { n: 1 } });
    },
    run: bootAs(v2),
    boot: true,
    previous: true,
    keeps: true,
    pair: (d) => (metaOf(d, "schema_version") === v2.schema.manifest.version) === (rowsOf(d, "_ember_due").length === 0),
  },
  "a deploy's migration that builds its new indexes itself": {
    setup: async (i, _s, shard) => {
      for (const n of [1, 2]) await mutate(i, shard, "t:add", { room: "a", n });
    },
    run: bootAs(v2Built),
    boot: true,
    previous: true,
    keeps: true,
    // All of the new version, with its mark gone and every index filled, or none of it.
    pair: (d) => rowsOf(d, "_ember_indexes").length === 0 && (metaOf(d, "schema_version") === v1.schema.manifest.version || metaOf(d, "index_build") === null),
  },
  "a new version's bookmark": {
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, s, shard) => {
      i.env = { ...i.env, EMBER_VERSION: { id: "next-version" } };
      return bootAs(v1)(i, s, shard);
    },
    boot: true,
    pair: (d) => (metaOf(d, "deploy_version") === "next-version") === rowsOf(d, "_ember_bookmarks").some((r) => r.includes("deploy:next-version")),
  },
  "an upgrade of the runtime's own tables": {
    setup: (_i, s) => olderTables(s),
    run: bootAs(v1),
    boot: true,
    pair: (d) => rowsOf(d, "_jobs").some((r) => r.includes("kept")),
  },
  "an upgrade of the runtime's own tables and the bookmark taken before it": {
    setup: (_i, s) => olderTables(s),
    run: (i, s, shard) => {
      i.env = { ...i.env, EMBER_VERSION: { id: "next-version" } };
      return bootAs(v1)(i, s, shard);
    },
    boot: true,
    // Recorded after an upgrade that is already kept, `deploy:next-version` would name tables the previous runtime refuses.
    pair: (d) => (metaOf(d, "rt_schema") === "2") === !rowsOf(d, "_ember_bookmarks").some((r) => String(r).includes("next-version")) && (metaOf(d, "deploy_version") === "next-version") === (metaOf(d, "rt_schema") !== "2"),
  },
  "a deploy's migration and the report it owes to the shard's bucket": {
    setup: async (i, _s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      inBuckets(i, {});
    },
    run: bootAs(v2),
    boot: true,
    previous: true,
    pair: (d) => (metaOf(d, "schema_version") === v2.schema.manifest.version) === (metaOf(d, "dir_report_due") !== null),
  },
  "the first command to the Auth shards": {
    run: async (i, _s, shard) => expect(await mutate(i, shard, "t:command")).toMatchObject({ ok: true }),
  },
  "a mutation that changes which files are named": {
    setup: async (i, s, shard) => {
      const files = await twoFiles(i, s, shard);
      await attachedTo(i, shard, files);
      (i as unknown as { files2: string[] }).files2 = files;
    },
    run: async (i, _s, shard) => expect(await mutate(i, shard, "t:attach", { files: (i as unknown as { files2: string[] }).files2 })).toMatchObject({ ok: true }),
  },
  "the outcomes' next generation": {
    setup: async (i, s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      for (const n of ["1", "2"]) {
        meta(s, "dedup_gen_at", "1");
        meta(s, "next_maint", "1");
        if (n === "1") await i.alarm();
      }
    },
    run: (i) => i.alarm(),
  },
  "the first boot of a new shard": {
    setup: async (_i, s) => void (await s.storage.deleteAll()),
    run: bootAs(v1),
    boot: true,
  },
  // The real tables of 0.11.2 are in older-shard.ts; these are the same ones, of an app that has everything the sweeps ask for.
  "the first boot on a shard without what is newer of Ember's own tables, with the same schema": {
    setup: async (i, s, shard) => {
      await attachedTo(i, shard, await twoFiles(i, s, shard));
      withoutNewer(s);
    },
    run: bootAs(v1),
    boot: true,
    keeps: true,
    pair: (d) => /^_files_collect: /m.test(d) === /^_files_deleted: /m.test(d),
  },
  "a deploy that takes a table away and adds one": {
    setup: async (i, s, shard) => attachedTo(i, shard, await twoFiles(i, s, shard)),
    run: bootAs(v2Tables),
    boot: true,
    previous: true,
    keeps: true,
  },
  "a deploy that rebuilds the copies of other shards' tables": {
    from: copies1,
    setup: (i, _s, shard) => fillCopies(i, shard, "owner", 1),
    run: bootAs(copies2),
    boot: true,
    previous: true,
  },
  "the storage of every table becomes compact": {
    from: { ...v1, createEngine: (o) => createEngine({ ...o, tableStorage: "classic" }) },
    setup: async (i, s, shard) => {
      for (const n of [1, 2]) await mutate(i, shard, "t:add", { room: "a", n });
      await attachedTo(i, shard, await twoFiles(i, s, shard));
      expect(s.storage.sql.exec("SELECT sql FROM sqlite_master WHERE name = 'docs'").one().sql).toContain('"_id" TEXT NOT NULL UNIQUE');
    },
    run: bootAs(v1),
    boot: true,
    previous: true,
    keeps: true,
  },
  "the first table of storage format 4": {
    from: { ...v1, compactFormat: 3 },
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: bootAs(v2Tables),
    boot: true,
    previous: true,
    keeps: true,
  },
  "the first table of storage format 4, on a shard of format 2": {
    from: { ...v1, compactFormat: 2 },
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: bootAs(v2Tables),
    boot: true,
    previous: true,
    keeps: true,
  },
  "a backfill step": {
    setup: async (i, s, shard) => {
      for (const n of [1, 2, 3]) await mutate(i, shard, "t:add", { room: "a", n });
      await bootAs(v2)(i, s, shard);
      expect((await i.status(shard)).staged).not.toEqual([]);
    },
    run: (i) => i.alarm(),
  },
  "the storage upgrade of a small classic table": {
    from: { ...v1, compactFormat: 3 },
    setup: async (i, s, shard) => {
      await classicDocs(i, shard);
      await bootAs(v1)(i, s, shard);
      await filled(shard);
      await upgradeOf(i, shard, ["docs"]);
    },
    run: (i) => i.alarm(),
    pair: movedWhole,
  },
  "a storage upgrade that is asked for": {
    from: { ...v1, compactFormat: 3 },
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: (i, _s, shard) => upgradeOf(i, shard),
    keeps: true,
  },
  ...Object.fromEntries(
    // The first copy and its triggers, a batch, a comparison with the change of names, and the end, once what is left was deleted (an index or a table at a time: one write each).
    // (Two rows: a batch is of two, `backfillChunk`.)
    ([["the start", "queued"], ["a copied batch", "copy"], ["a compared batch and the switch", "verify"], ["the end", "clean"]] as const).map(([what, phase]): [string, Turn] => [
      `a step of a storage upgrade: ${what}`,
      {
        from: { ...v1, compactFormat: 3 },
        setup: async (i, s, shard) => {
          for (const n of [1, 2]) await mutate(i, shard, "t:add", { room: "a", n });
          await bootAs(v1)(i, s, shard);
          await upgradeOf(i, shard, ["docs"]);
          const at = () => s.storage.sql.exec("SELECT phase FROM _ember_upgrade").one().phase;
          const left = () => s.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE name = '_ember_old_docs'").toArray().length;
          while (at() !== phase || (phase === "clean" && left())) await i.alarm();
        },
        run: (i) => i.alarm(),
        keeps: true,
      },
    ]),
  ),
  "the first file of old rows": {
    from: retained,
    setup: (i, _s, shard) => mutate(i, shard, "t:add", { room: "a", n: 1 }),
    run: claims,
    keeps: true,
  },
  "an old group that an operator holds": {
    from: retained,
    setup: async (i, s, shard) => {
      const [a, b] = await twoFiles(i, s, shard);
      await mutate(i, shard, "t:age", { files: [a, b, b] });
    },
    run: (i) => {
      const { host, store } = moverOf(i);
      expect(host.transaction(() => store.holdHere(oldGroups(i)[0]!.id, Date.now() + 1e9, Date.now()))).not.toBeNull();
    },
  },
  "old rows that leave for their file": {
    from: retained,
    setup: leaving.setup,
    run: (i) => moves(i, leaving.groups),
    pair: oldRowsWhole,
  },
  "old rows that are erased": {
    from: retained,
    setup: async (i, s, shard) => {
      await leaving.setup(i, s, shard);
      moves(i, leaving.groups);
      const { host, store } = moverOf(i);
      host.transaction(() => (store.end(store.files("moving")[0]!, Date.now()), store.claimAgain(store.files("done")[0]!, "c/y", Date.now())));
    },
    run: erased,
    pair: erasedWhole,
  },
  "old rows that are erased with a file that R2 has lost": {
    from: retained,
    setup: async (i, s, shard) => {
      await leaving.setup(i, s, shard);
      moves(i, leaving.groups);
      moverOf(i).host.transaction(() => moverOf(i).store.end(moverOf(i).store.files("moving")[0]!, Date.now()));
    },
    run: dropped,
    pair: erasedWhole,
  },
  "old rows that come back from their file": {
    from: retained,
    setup: leaving.setup,
    run: comesBack,
    pair: oldRowsWhole,
  },
  "the first delivery of copies": {
    from: copies1,
    run: (i, _s, shard) => fillCopies(i, shard, ...copied()),
  },
  "a later delivery of copies": {
    from: copies1,
    setup: (i, _s, shard) => fillCopies(i, shard, "owner", 1),
    run: (i, _s, shard) => applied(i, shard, 2, { source: "auth", prev: 5, rows: ["m1", "m2"].map((id, n) => ({ seq: 6 + n, op: "upsert", table: "auth:member", id, doc: { role: "admin" } })) }),
  },
  "a pull of copies": {
    from: copies1,
    run: (i, _s, shard) => applied(i, shard, 2, pull("a", 5)),
  },
  "a pull that switches to another snapshot": {
    from: copies1,
    setup: (i, _s, shard) => applied(i, shard, 2, pull("a", 5)),
    run: (i, _s, shard) => applied(i, shard, 2, pull("b", 9)),
  },
  "a restore's end": {
    setup: async (i, s, shard) => {
      await mutate(i, shard, "t:add", { room: "a", n: 1 });
      storesWhatCame(i, s);
    },
    run: (i, _s, shard) => i.restoreFinish(shard, { nonce: "n", instance: "the one before", rows: [{ id: 91, at: 1, bookmark: "b1", reason: "hourly" }], undo: "b2", bookmark: "b0", label: "test" }),
  },
  "a restore's end, of a shard with copies": {
    from: copies1,
    setup: async (i, s, shard) => {
      await fillCopies(i, shard, "owner", 1);
      storesWhatCame(i, s);
    },
    run: (i, _s, shard) => i.restoreFinish(shard, { nonce: "n", instance: "the one before", rows: [], undo: "b2", bookmark: "b0", label: "test" }),
  },
  "a registration in global:main": {
    as: "global:main",
    run: (i) => i.registerShard(fresh("registered")),
  },
  "a delivery whose answer shows that global:main was restored": {
    as: "global:main",
    setup: async (i, s) => {
      await i.registerShard(fresh("a-target"));
      s.storage.sql.exec("UPDATE _ember_bcast_targets SET snapshot = 0");
      await mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } });
    },
    run: (i) => drainBroadcast((i as unknown as { driver: Parameters<typeof drainBroadcast>[0] }).driver, i.cfg.schema.manifest, { deliver: async () => ({ seq: 9, applied: 0, skipped: 0 }) }),
    pair: (d) => {
      const seq = rowsOf(d, "sqlite_sequence").find((r) => r[0] === "_ember_bcast_log")?.[1] as number;
      return rowsOf(d, "_ember_bcast_targets").some((r) => r[4] === 1) === seq > 9;
    },
  },
  "a registration's ack and the announcement it owes": {
    setup: (i) => inBuckets(i, { dirRegister: async () => ({ ok: true, registeredAt: 1, gen: 0, layout: LAYOUT }) }),
    run: (i, _s, shard) => (i as unknown as { registerOnce(name: string): Promise<void> }).registerOnce(shard),
    pair: (d) => (metaOf(d, "dir_registered") !== null) === (metaOf(d, "bcast_pending") !== null),
  },
};

export const fresh = (() => {
  let n = 0;
  return (name: string) => `cut:${name.replace(/[^a-z]+/gi, "-")}-${n++}`;
})();

export interface Cut {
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
export async function cutAt(t: Turn, at: number | undefined, unguarded = false, shard = fresh("s"), atEnd?: typeof cutTest.atEnd): Promise<Cut> {
  deploy(t.from ?? v1);
  await inside(shard, async (i, s) => {
    // Registered, as far as it knows: the real call writes at a time of its own, which would shift the numbers of the
    // turn's writes, and makes the real `global:main` deliver its copies to this shard in the middle of them.
    // The registry's D1 is told by the first call that names the shard, and the shard writes that it was: the same.
    const own = i as unknown as { setMeta(key: string, value: string): void; deleteMeta(key: string): void };
    for (const k of ["catalog_registered", "catalog_at"]) own.setMeta(k, String(Date.now()));
    own.deleteMeta("catalog_due");
    await t.setup?.(i, s, shard);
    await s.storage.deleteAlarm();
  });
  return cutRun(t, at, shard, unguarded, atEnd);
}
/** `cutAt` on a shard that is there. `first`: what comes before it, with no yield in between. */
export async function cutRun(t: Pick<Turn, "run" | "ahead">, at: number | undefined, shard: string, unguarded = false, atEnd?: typeof cutTest.atEnd, first?: (i: Inst, s: DurableObjectState) => unknown): Promise<Cut> {
  await inside(shard, async (i, s) => {
    await first?.(i, s);
    await s.storage.sync();
    Object.assign(cutTest, { storage: s.storage, id: idOf(shard), at, unguarded, writes: 0, cut: false, inside: false, before: "", during: "", booted: undefined, bootOf: undefined, pending: false, atEnd });
    cutTest.abort = () => s.abort("test: the memory limit");
    if (t.ahead) Date.now = () => realNow() + t.ahead!;
    try {
      await t.run(i, s, shard);
    } finally {
      // What the turn did with the signal does not matter: the object goes, and this call with it. No later call meets it then, and
      // makes it try its boot again.
      if (cutTest.cut) await sleep(SOON.timeout);
    }
  }).catch((e: unknown) => {
    if (!cutTest.cut) throw e;
  });
  Date.now = realNow;
  const { writes, cut, inside: within, before, during } = cutTest;
  // The first calls may still fail with the object that went away.
  if (cut) await soon(async () => (await inside(shard, () => undefined).catch(() => undefined), cutTest.booted !== undefined));
  cutTest.storage = undefined;
  if (!cut) return { writes, cut, inside: false, before: "", during: "", found: "", shard };
  return { writes, cut, inside: within, before: before ?? "", during: during ?? "", found: cutTest.booted ?? "never booted", shard };
}

/** Removes a shard a sweep is done with: hundreds of them, each with an alarm, retries and a place among `global:main`'s targets, slow every later one. */
export const forget = async (shard: string): Promise<void> => {
  await inside("global:main", (_i, s) => {
    for (const [table, column] of [["_ember_bcast_targets", "target"], ["_ember_shard_directory", "shard"]] as const) {
      if (s.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE name = ?", table).toArray().length) s.storage.sql.exec(`DELETE FROM ${table} WHERE ${column} = ?`, shard);
    }
  });
  await inside(shard, async (_i, s) => {
    await s.storage.deleteAlarm();
    await s.storage.deleteAll();
    s.abort("test: done with this shard");
  }).catch(() => undefined);
};

// ------------------------------------------------------------------ a shard stopped by a stored mark, and accepting its data

/** The guard failed to stop the commit: its open mark is stored with what the turn wrote (`cutTest.atEnd`). */
export const storeMark = (storage: DurableObjectStorage): void => void storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
/** What stops the shard. `as`: the name it goes by, when that is not the one its object was made from. */
export const codeOf = async (shard: string, as = shard): Promise<string | null> => (await shardStub(shard).status(as)).migrationError?.code ?? null;
/** The storage holds an open mark, whatever turn left it, and the object starts again. */
export const stop = async (shard: string): Promise<void> => {
  await inside(shard, async (i, s) => {
    s.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_never (id INTEGER PRIMARY KEY)");
    s.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_guard (one INTEGER PRIMARY KEY, open INTEGER REFERENCES _ember_never(id) DEFERRABLE INITIALLY DEFERRED)");
    s.storage.sql.exec("INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1");
    storeMark(s.storage);
    // What this object still does in the background writes nothing: a transaction would close the mark.
    (i as unknown as { driver: { readOnly: unknown } }).driver.readOnly = { code: "Stopped", message: "test: stopped" };
    await s.storage.sync();
  });
  await evictDurableObject(shardStub(shard));
  expect(await codeOf(shard)).toBe("PartialWrite");
};
/** Accepts, and waits for the restart when it was accepted. `between`: on what is stored before it. */
export const accept = async (shard: string, as = shard, between?: (s: DurableObjectState) => void) => {
  // In one turn: the shard restarts by itself at its next alarm, which may come at once, also before this call is back.
  let r!: AcceptAnswer;
  await inside(shard, async (i, s) => {
    r = await (i as unknown as Shard).acceptPartialWrite(as, "ada");
    if (r.ok) between?.(s);
  }).catch((e: unknown) => {
    if (!r?.ok || !/ember accept/.test(String(e))) throw e;
  });
  await shardStub(shard).restoreAbort().catch(() => undefined);
  if (r.ok) await expect.poll(() => codeOf(shard, as).catch((e: unknown) => String(e)), { timeout: 10_000 }).toBeNull();
  return r;
};
/** Accepts, and the start that follows is itself stopped before write `at`: `t.run`, a boot. */
export const acceptAndCut = (t: Turn, shard: string, at: number): Promise<Cut> =>
  cutRun(t, at, shard, false, storeMark, async (i, s) => {
    expect(await (i as unknown as Shard).acceptPartialWrite(shard, "ada")).toMatchObject({ ok: true });
    // What a new object does not have.
    Object.assign(i as object, { readOnlyStop: null });
    (i as unknown as { driver: { readOnly: unknown } }).driver.readOnly = null;
    await s.storage.deleteAlarm();
  });
/** Runs the backfill to its end. */
export const filled = async (shard: string, as = shard): Promise<void> => {
  for (let n = 0; n < 50 && (await shardStub(shard).status(as)).staged.length; n++) await inside(shard, (i) => i.alarm());
  expect(await shardStub(shard).status(as)).toMatchObject({ staged: [], ready: true });
};

export type Answers = { all: Array<Record<string, unknown> & { _id: string }>; by: Record<string, string[]> };
/** The documents of `table`, and what each way of finding them finds. */
export const answers = async (i: Inst, shard: string, table: string): Promise<Answers> => {
  const r = await i.query(shard, "t:answers", { table }, null, true);
  expect(r, table).toMatchObject({ ok: true });
  return (r as unknown as { value: Answers }).value;
};
