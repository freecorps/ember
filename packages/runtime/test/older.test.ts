// A shard that an older runtime left, whose schema this version's deploy does not change: its boot migrates nothing, and still nothing may
// miss a table (docs/maps/runtime.md). And `migrate()` inside a transaction of its caller that rolls back.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, expect, describe, it, vi } from "vitest";
import { createEngine, defineSchema, defineTable, dueArgs, internalMutation, makeConvexId, mutation, seededRandom, unsafeRef, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { actionStorage, type FileRpc } from "../src/files.ts";
import type { EmberConfig } from "../src/index.ts";
import { byHand, runAlarm } from "./alarms.ts";
import { deploy, idOf, INBOX, inside, mutate, past, type Inst } from "./cut-turns.ts";
import { forgetVerifiedInIsolate } from "../src/shard.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { catalogued, shardStub, SOON } from "./helpers.ts";
import { asOlder, NEWER, newerOf, olderApp } from "./older-app.ts";
import { config } from "./worker.ts";

afterAll(() => setEmberConfig(config));
afterEach(() => void vi.restoreAllMocks());

const tables = (shard: string) => inside(shard, (_i, s) => newerOf(s));
/** A new object, in an isolate that has not seen the shard. */
const restarted = async (shard: string) => (forgetVerifiedInIsolate(idOf(shard)), await evictDurableObject(shardStub(shard)));
const rows = (s: DurableObjectState, sql: string) => s.storage.sql.exec(sql).toArray();

describe("a shard of 0.11.2, the same schema", () => {
  /** Left by 0.11.2: `f` changes it before anything of this version starts there. */
  const left = async (shard: string, f: (s: DurableObjectState) => unknown = () => undefined, app = olderApp) => {
    deploy(app);
    await runInDurableObject(shardStub(shard), async (_i, s) => {
      await asOlder(s, shard);
      expect(newerOf(s)).toEqual([]);
      await f(s);
    });
    await restarted(shard);
  };

  it("its boot makes what is Ember's own and new, and is no migration", async () => {
    await left("older:boot");
    expect(await tables("older:boot")).toEqual(NEWER);
    expect(await inside("older:boot", (_i, s) => rows(s, "SELECT id FROM _ember_migrations"))).toHaveLength(1);
  });

  /** A shard that this version has run here: the isolate has its mark once a boot is stored. */
  const seen = async (shard: string) => {
    deploy(olderApp);
    await inside(shard, async (i, s) => {
      expect(await mutate(i, shard, "o:add", { text: "first" })).toMatchObject({ ok: true });
      await s.storage.sync();
    });
    expect(await tables(shard)).toEqual(NEWER);
  };

  it.each(["a new isolate", "an isolate that has seen the shard"])("where they cannot be made, it says what it is and may be restored, and the next boot tries again: %s", async (isolate) => {
    const shard = `older:full-${isolate.length}`;
    if (isolate === "a new isolate") await left(shard);
    else {
      await seen(shard);
      await runInDurableObject(shardStub(shard), (_i, s) => asOlder(s, shard));
      await evictDurableObject(shardStub(shard));
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exec = DoSqlDriver.prototype.exec;
    const full = vi.spyOn(DoSqlDriver.prototype, "exec").mockImplementation(function (this: DoSqlDriver, sql, ...p) {
      if (/^\s*CREATE .*"_files_(?:gone|collect|deleted)"/.test(sql)) throw new Error("database or disk is full: SQLITE_FULL");
      return exec.call(this, sql, ...p);
    });
    // The second boot in the same isolate is no other: there is no mark after the first.
    for (const boot of ["first", "second"]) {
      expect(await shardStub(shard).status(shard), boot).toMatchObject({ shard, ready: true });
      expect((await shardStub(shard).bookmarks(shard)).map((b) => b.reason), boot).toContain("deploy:test-version-1");
      expect(await inside(shard, (i) => mutate(i, shard, "o:add", { text: "second" })), boot).toMatchObject({ ok: false });
      expect(await tables(shard), boot).toEqual([]);
      expect(logged.mock.calls.filter((c) => String(c[0]).includes("could not be made")), boot).toHaveLength(boot === "first" ? 1 : 2);
      await evictDurableObject(shardStub(shard));
    }
    full.mockRestore();
    expect(await tables(shard)).toEqual(NEWER);
    expect(await inside(shard, (i) => mutate(i, shard, "o:add", { text: "second" }))).toMatchObject({ ok: true });
  });

  it("an isolate that has seen the shard under this version does not take it for whole after another one restored it to a time before", async () => {
    const shard = "older:restored";
    await seen(shard);
    await runInDurableObject(shardStub(shard), (_i, s) => asOlder(s, shard));
    await evictDurableObject(shardStub(shard));
    expect(await tables(shard)).toEqual(NEWER);
  });

  it("nor after another version migrated it there: every boot refuses the schema, and no job runs", async () => {
    const shard = "older:two-versions";
    await seen(shard);
    await inside(shard, async (i, s) => {
      expect(await mutate(i, shard, "o:plan", {})).toMatchObject({ ok: true });
      // What the other version's boot does, in an isolate of its own: this one's mark stays.
      const { notes: _n, ...others } = olderApp.schema.tables as Record<string, never>;
      const schema = defineSchema({ tables: { ...others, notes: defineTable({ text: v.optional(v.string()), file: v.optional(v.file()) }).index("by_text", ["text"]) } as never });
      const other = createEngine({ schema, functions: { o: { add: mutation({ args: {}, handler: (ctx) => (ctx as unknown as { db: { insert(t: string, d: object): string } }).db.insert("notes", {}) }) } } as never, driver: new DoSqlDriver(s.storage) });
      other.migrate();
      other.runMutation("o:add", {}, { identity: null } as never);
      for (const [k, value] of [["schema_version", schema.manifest.version], ["deploy_version", "other-version"]]) s.storage.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = ?", value!, k!);
      s.storage.sql.exec("UPDATE _jobs SET run_at = 1");
      await s.storage.sync();
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const boot of [1, 2, 3]) {
      await evictDurableObject(shardStub(shard));
      await inside(shard, (i) => i.alarm());
      expect(await inside(shard, (_i, s) => rows(s, "SELECT state, attempts FROM _jobs")), `boot ${boot}`).toEqual([{ state: "pending", attempts: 0 }]);
      expect(await inside(shard, (i) => mutate(i, shard, "o:add", { text: "second" })), `boot ${boot}`).toMatchObject({ ok: false, error: { code: "MigrationRefused" } });
    }
  });

  // A due job is a call of the engine, before the collector: so also without one.
  for (const [unreferenced, job] of [["delete", false], ["delete", true], ["keep", false], ["keep", true]] as const) {
    it(`its alarm does all of its work before any call (unreferenced: "${unreferenced}", ${job ? "a" : "no"} job)`, async () => {
      const shard = `older:alarm-${unreferenced}-${job}`;
      const logged = vi.spyOn(console, "error");
      const keys: string[] = [];
      await left(shard, async (s) => {
        for (const r of rows(s, "SELECT key FROM _files ORDER BY refcount")) keys.push(String(r.key));
        for (const k of keys) await env.EMBER_FILES.put(k, "x");
        // Everything that 0.11.2 left waiting is due: a file somebody deleted, a job, the hourly tick, the outbox.
        s.storage.sql.exec("UPDATE _files SET zero_since = 0 WHERE refcount = 0");
        s.storage.sql.exec("UPDATE _jobs SET run_at = ?, updated_at = ?", job ? 1 : Date.now() + 3_600_000, Date.now());
        s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'next_maint'");
        s.storage.sql.exec("UPDATE _ember_ext_outbox SET sent = 0, sent_at = 0, attempts = 0");
        await s.storage.setAlarm(Date.now() + 3_600_000);
      }, { ...olderApp, files: { ...olderApp.files, unreferenced } } as never);
      expect(await runAlarm(shardStub(shard))).toBe(true);
      expect(logged.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("alarm"))).toEqual([]);
      const out = await inside(shard, (_i, s) => ({
        files: rows(s, "SELECT key FROM _files").map((r) => r.key),
        job: rows(s, "SELECT text FROM notes ORDER BY _creationTime").map((r) => r.text),
        maint: Number(rows(s, "SELECT v FROM _ember_rt_meta WHERE k = 'next_maint'")[0]?.v ?? Infinity),
      }));
      expect(out).toMatchObject({ files: [keys[1]], job: job ? ["first", "by a job"] : ["first"] });
      expect(out.maint).toBeGreaterThan(Date.now());
      expect(await Promise.all(keys.map(async (k) => !!(await env.EMBER_FILES.head(k))))).toEqual([false, true]);
    });
  }

  it("a file that an action stores to be collected, before any call of the engine", async () => {
    const shard = "older:store";
    await left(shard);
    const rpc = shardStub(shard) as unknown as FileRpc;
    // Nothing uses it: the first alarm after the grace collects it.
    await byHand(shardStub(shard), async () => {
      const id = await actionStorage(env as never, shard, () => rpc).store("new", { collect: "unused" });
      expect(await inside(shard, (_i, s) => rows(s, "SELECT id FROM _files_collect"))).toEqual([{ id }]);
    });
  });
});

describe("the engine's first call, in a transaction that rolls back", () => {
  /** With what `olderApp` cannot have: a due table, and rows that an Auth shard delivers. */
  const app = {
    ...olderApp,
    schema: defineSchema({
      tables: { notes: defineTable({ text: v.string() }), sessions: defineTable({ at: v.union(v.number(), v.null()) }).index("by_at", ["at"]).due("at", unsafeRef<"mutation">("o:expire")) },
      privateSql: { tables: ["log"], ddl: ["CREATE TABLE IF NOT EXISTS log (v INTEGER NOT NULL)"] },
    }),
    functions: {
      o: {
        ...(olderApp.functions as Record<string, object>).o,
        session: mutation({ args: {}, handler: (ctx) => (ctx as unknown as { db: { insert(t: string, d: object): string } }).db.insert("sessions", { at: 1 }) }),
        expire: internalMutation({ args: dueArgs("sessions"), handler: () => null }),
        nothing: mutation({ args: { event: v.any(), user: v.any(), key: v.any() }, handler: () => null }),
      },
    },
    auth: { ...config.auth!, appSync: { shards: 2, row: async () => null as never, targets: async () => [] as never, audit: async () => ({}) as never } },
  } as unknown as EmberConfig;
  /** An alarm in which no commit goes through. */
  const alarm = async (i: Inst) => {
    let refused = 0;
    const own = i as unknown as { recordCommit?: () => never };
    own.recordCommit = () => {
      refused++;
      throw new Error("no commit");
    };
    await i.alarm();
    delete own.recordCommit;
    expect(refused).toBeGreaterThan(0);
  };
  const cases: Record<string, { before?: (i: Inst, shard: string) => unknown; first: (i: Inst, shard: string) => unknown }> = {
    "an import's call": { first: async (i, shard) => expect(await i.importBatch(shard, { table: "notes", docs: [{ _id: makeConvexId(1, seededRandom(1)), _creationTime: 1, text: "t" }] })).toMatchObject({ ok: false, code: "ImportNotBegun" }) },
    "a job": { before: (i, shard) => i.enqueueJob(shard, { fn: "o:job", args: {}, runAt: Date.now() + 3_600_000 } as never), first: alarm },
    "a due batch": { before: (i, shard) => mutate(i, shard, "o:session"), first: alarm },
    "rows of an Auth shard": { before: (i, shard) => i.authInbox(shard, 1, INBOX.map((r) => ({ ...r, fn: "o:nothing", args: { ...r.args, at: Date.now() } })) as never), first: alarm },
  };
  for (const [name, { before, first }] of Object.entries(cases)) {
    it(`${name}: the next call has the tables all the same`, async () => {
      const shard = `older:undone-${name.replace(/[^a-z]+/gi, "-")}`;
      deploy(app);
      const log = (s: DurableObjectState) => rows(s, "SELECT name FROM sqlite_master WHERE name = 'log'").length;
      // What is due would run by itself, and would be the first call. So would what the catalog's answer has the shard write.
      await byHand(shardStub(shard), async () => {
        await inside(shard, async (i) => expect(await mutate(i, shard, "o:log", { v: 1 })).toMatchObject({ ok: true }));
        await catalogued(shard);
        // Once it is in the catalog, `global:main` sends it the replicated table: a call too.
        await vi.waitFor(async () => expect(await inside(shard, (_i, s) => rows(s, "SELECT source FROM _ember_replicas"))).toEqual([{ source: "global:main" }]), SOON);
        await inside(shard, async (i, s) => {
          await before?.(i, shard);
          past(s);
          await s.storage.deleteAlarm();
          // As if this deploy were the first with the app's own table: a private one is not of the schema's version.
          s.storage.sql.exec("DROP TABLE log");
        });
        await restarted(shard);
        await inside(shard, async (i, s) => {
          await first(i, shard);
          expect(log(s)).toBe(0);
          expect(await mutate(i, shard, "o:log", { v: 2 })).toMatchObject({ ok: true });
          expect(rows(s, "SELECT v FROM log")).toEqual([{ v: 2 }]);
        });
      });
    });
  }
});
