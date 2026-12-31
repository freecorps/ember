// The bodies of `v.blob()` fields in a real shard (#244 slice 2, docs/design/blob-fields.md §3, §5): their copy to R2 and what a
// kill at each step of it leaves, the collection likewise, and what `ctx.blobs` and the URLs answer before and after. The orders
// of all this are test/blob-model.test.ts, and the cuts inside the two transactions test/turn-guard.test.ts.
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { actionGeneric as action, BlobBodies, BLOBS_DDL, blobKey, defineApp, defineSchema, defineTable, mutationGeneric as mutation, queryGeneric as query, restoresPrefix, unsafeRef, v, type ImportBody } from "@freecorps/ember-server";
import { withEnv } from "cloudflare:workers";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BLOB_MOVER } from "../src/blobs.ts";
import { blobGraceOf, filesGraceOf, setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { runAlarm } from "./alarms.ts";
import { connect, hello, is, shardStub, sleep, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

const GRACE = 40 * 24 * 3_600_000;
const any = v.unsafeAny;
const { crons: _c, triggers: _t, ...base } = config;
const app: EmberConfig = {
  ...base,
  app: defineApp({}),
  schema: defineSchema({ tables: { pages: defineTable({ html: v.blob() }), files: defineTable({ file: v.file() }) } }),
  functions: {
    t: {
      save: mutation({ args: { html: v.blob() }, handler: ((ctx: any, a: any) => ctx.db.insert("pages", a)) as never }),
      later: mutation({ args: {}, handler: ((ctx: any) => void ctx.scheduler.runAfter(0, unsafeRef<"mutation">("t:save"), { html: "j".repeat(20_000) })) as never }),
      copy: mutation({ args: { id: any() }, handler: ((ctx: any, a: any) => ctx.db.insert("pages", { html: ctx.db.get(a.id).html })) as never }),
      drop: mutation({ args: { id: any() }, handler: ((ctx: any, a: any) => ctx.db.delete(a.id)) as never }),
      get: query({ args: { id: any() }, handler: ((ctx: any, a: any) => ctx.db.get(a.id)) as never }),
      url: query({ args: { id: any(), o: v.optional(any()) }, handler: ((ctx: any, a: any) => ctx.blobs.url(ctx.db.get(a.id).html, a.o)) as never }),
      urlOf: mutation({ args: { ref: any() }, handler: ((ctx: any, a: any) => ctx.blobs.url(a.ref)) as never }),
      read: action({
        args: { id: any() },
        handler: (async (ctx: any, a: any) => {
          const { html } = await ctx.runQuery(unsafeRef<"query">("t:get"), a);
          const x = await ctx.blobs.get(html);
          return [typeof x === "string" ? x : x && [...x], await ctx.blobs.url(html)];
        }) as never,
      }),
      readRef: action({ args: { ref: any() }, handler: ((ctx: any, a: any) => ctx.blobs.get(a.ref)) as never }),
      store: action({ args: {}, handler: ((ctx: any) => ctx.storage.store("a file")) as never }),
    },
  },
  files: { blobGraceMs: GRACE },
};

type Worker = { fetch(r: Request, e: unknown, c: ExecutionContext): Promise<Response> };
let worker: Worker;
beforeAll(() => void (worker = createEmberWorker(app) as unknown as Worker));
afterAll(() => setEmberConfig(config));
const fetch = (url: string, init?: RequestInit) => worker.fetch(new Request(new URL(url, "http://ember"), init), env, createExecutionContext());
const call = async (kind: "query" | "mutation" | "action", shard: string, fn: string, args: object): Promise<any> => {
  const r = (await (await fetch(`/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: `t:${fn}`, args, shard }) })).json()) as any;
  if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
  return r.value;
};

type Bucket = { put(key: string, bytes: Uint8Array, o?: object): Promise<unknown>; delete(keys: string[]): Promise<unknown>; get(key: string): Promise<unknown>; list(o: { prefix: string }): Promise<unknown> };
type Inst = Pick<Shard, "alarm" | "inspect"> & { env: Record<string, unknown>; refused: unknown; blobs: { copyAt: number | null; due: unknown }; armAlarm(): void };
const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
const real = env.EMBER_FILES as unknown as Bucket;
/** From now until it dies, the shard's R2 is this one. */
const bucket = (shard: string, b: Partial<Bucket>) => inside(shard, (i) => void (i.env = { ...i.env, EMBER_FILES: { put: (...a: Parameters<Bucket["put"]>) => real.put(...a), delete: (k: string[]) => real.delete(k), get: (k: string) => real.get(k), list: (o: { prefix: string }) => real.list(o), ...b } }));
/** The shard's object dies, with what it had in memory. */
const kill = (shard: string) => shardStub(shard).restoreAbort().catch(() => undefined);
const never = () => new Promise<never>(() => undefined);
const rows = (shard: string) =>
  inside(shard, (_i, s) => ({
    files: s.storage.sql.exec("SELECT id, state, refcount FROM _files ORDER BY id").toArray() as Array<{ id: string; state: string; refcount: number }>,
    waiting: Number(s.storage.sql.exec("SELECT count(*) AS n FROM _ember_blobs_new").one().n),
    kept: Number(s.storage.sql.exec("SELECT count(*) AS n FROM _ember_blobs_kept").one().n),
  }));
/** `f` with the clock `ms` ahead, for the Worker and the shard. The clock is set back here: a turn whose object dies never gets to it. */
/** `from`: the clock stands still, `ms` after that time. */
const ahead = async <T>(ms: number, f: () => Promise<T>, from?: number): Promise<T> => {
  const now = Date.now;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => (from ?? now.call(Date)) + ms);
  try {
    return await f();
  } finally {
    spy.mockRestore();
  }
};
const until = <T>(f: () => T | Promise<T>) => expect.poll(f, { timeout: 10_000 });
const copied = (shard: string) => until(() => rows(shard)).toMatchObject({ files: [{ state: "stored" }], waiting: 0 });
const inR2 = async (shard: string, id: string) => (await env.EMBER_FILES.get(blobKey(shard, id)))?.text() ?? null;
let n = 0;
const fresh = () => `org:blob${++n}-${crypto.randomUUID().slice(0, 8)}`;
const BIG = "é".repeat(20_000);
/** A shard that has its tables, with its R2 as given. */
const withBucket = async (b: Partial<Bucket>) => {
  const shard = fresh();
  await call("query", shard, "url", { id: "none" }).catch(() => undefined);
  await bucket(shard, b);
  return shard;
};
const save = async (shard: string, html: unknown = BIG) => {
  const id = (await call("mutation", shard, "save", { html })) as string;
  return { id, blob: ((await call("query", shard, "get", { id })) as { html: { id: string; size: number } }).html };
};

describe("the copy", () => {
  it("a body goes to R2 after its commit, and its bytes leave the shard; one of 16 KB stays", async () => {
    const shard = fresh();
    const { blob } = await save(shard);
    await copied(shard);
    expect(await inR2(shard, blob.id)).toBe(BIG);
    await save(shard, "small");
    expect(await rows(shard)).toMatchObject({ files: [{ state: "stored" }, { state: "local" }], waiting: 0, kept: 1 });
    expect((await inside(shard, (i) => i.inspect())).stats).toMatchObject({ blobsCopied: 1, blobsCollected: 0 });
  });

  it("the body of a scheduled mutation goes too", async () => {
    const shard = fresh();
    await call("mutation", shard, "later", {});
    await until(() => inside(shard, async (_i, s) => s.storage.sql.exec("SELECT state FROM _files").toArray())).toEqual([{ state: "stored" }]);
  });

  // Every point at which the shard may die. The commit is all that the next one has.
  const real1 = (key: string, bytes: Uint8Array, o?: object) => real.put(key, bytes, o);
  for (const [name, put] of Object.entries<Bucket["put"]>({
    "before the put has arrived": never,
    "once R2 has the object, before the shard hears it": async (key, bytes, o) => (await real1(key, bytes, o), never()),
    "after a put that failed": async () => Promise.reject(new Error("R2 failed (test)")),
    "after a put that is done and was answered with an error": async (key, bytes, o) => (await real1(key, bytes, o), Promise.reject(new Error("R2 failed (test)"))),
  })) {
    it(`the shard dies ${name}: its alarm copies the body, and nobody has to ask`, async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let puts = 0;
      const shard = await withBucket({ put: (...a) => (puts++, put(...a)) });
      const { id, blob } = await save(shard);
      await until(() => puts).toBe(1);
      await sleep(20);
      expect(await rows(shard)).toMatchObject({ files: [{ state: "local", refcount: 1 }], waiting: 1 });
      expect((await call("action", shard, "read", { id }))[0]).toBe(BIG);
      await kill(shard);
      // What the commit armed fires on a new object, with R2 as it is.
      expect(await runAlarm(shardStub(shard))).toBe(true);
      await copied(shard);
      expect(await inR2(shard, blob.id)).toBe(BIG);
      expect((await call("action", shard, "read", { id }))[0]).toBe(BIG);
      log.mockRestore();
    });
  }

  it("the alarm behind it is a minute after the first body, and stays there", async () => {
    const shard = await withBucket({ put: never });
    const from = Date.now();
    await save(shard);
    const at = await inside(shard, (_i, s) => s.storage.getAlarm());
    expect(at! - from).toBeGreaterThan(BLOB_MOVER.netMs - 1000);
    expect(at! - Date.now()).toBeLessThanOrEqual(BLOB_MOVER.netMs);
    await sleep(30);
    await save(shard);
    expect(await inside(shard, (_i, s) => s.storage.getAlarm())).toBe(at);
  });

  it("what says that all of the alarm's times are read again says so of the bodies too", async () => {
    const shard = fresh();
    await save(shard);
    await copied(shard);
    await inside(shard, (i, s) => {
      i.armAlarm();
      expect(i.blobs.due).toBeNull();
      // As an import writes: past the functions that say what they changed.
      s.storage.sql.exec("UPDATE _files SET refcount = 0, zero_since = 7");
      (i as unknown as { resetAlarmCache(): void }).resetAlarmCache();
      i.armAlarm();
      expect(i.blobs.due).toBe(7 + GRACE);
    });
  });

  it("a shard without bodies asks for no alarm and has no tables", async () => {
    const shard = fresh();
    await call("query", shard, "url", { id: "none" }).catch(() => undefined);
    await inside(shard, async (i, s) => {
      i.armAlarm();
      expect(i.blobs).toMatchObject({ copyAt: null, due: undefined });
      expect(s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '_ember_blobs%'").toArray()).toEqual([]);
    });
  });
});

describe("the collection", () => {
  /** An alarm turn, `ms` from now. */
  const alarmIn = (shard: string, ms: number) => ahead(ms, () => inside(shard, (i) => i.alarm()));
  const gone = async (b: Partial<Bucket> = {}, html: unknown = BIG) => {
    const shard = await withBucket({});
    const { id, blob } = await save(shard, html);
    if (html === BIG) await copied(shard);
    await call("mutation", shard, "drop", { id });
    await bucket(shard, b);
    return { shard, blob };
  };
  const HOUR = 3_600_000;

  it("a body that no document holds stays for the whole grace, then its object goes and its row", async () => {
    const { shard, blob } = await gone();
    await alarmIn(shard, GRACE - HOUR);
    expect(await rows(shard)).toMatchObject({ files: [{ state: "stored", refcount: 0 }] });
    expect(await inR2(shard, blob.id)).toBe(BIG);
    await alarmIn(shard, GRACE + HOUR);
    expect(await rows(shard)).toEqual({ files: [], waiting: 0, kept: 0 });
    expect(await inR2(shard, blob.id)).toBeNull();
    expect((await inside(shard, (i) => i.inspect())).stats).toMatchObject({ blobsCollected: 1 });
  });

  it("one that never left the shard goes with its bytes, and R2 is not asked", async () => {
    let deletes = 0;
    const { shard } = await gone({ delete: async () => void deletes++ }, "small");
    await alarmIn(shard, GRACE + HOUR);
    expect([await rows(shard), deletes]).toEqual([{ files: [], waiting: 0, kept: 0 }, 0]);
  });

  it("one another document holds stays, whatever its age", async () => {
    const { shard, blob } = await gone();
    const other = await save(shard);
    await until(() => rows(shard)).toMatchObject({ files: [{ state: "stored" }, { state: "stored" }] });
    await alarmIn(shard, GRACE + HOUR);
    expect((await rows(shard)).files).toEqual([{ id: other.blob.id, state: "stored", refcount: 1 }]);
    expect([await inR2(shard, blob.id), await inR2(shard, other.blob.id)]).toEqual([null, BIG]);
  });

  for (const [name, del, left] of [
    ["before R2 has deleted it", never, BIG],
    ["once R2 has deleted it, before its row goes", async (keys: string[]) => (await real.delete(keys), never()), null],
  ] as const) {
    it(`the shard dies ${name}: the next turn ends it`, async () => {
      let asked = 0;
      const { shard, blob } = await gone({ delete: (keys) => (asked++, del(keys)) });
      // The turn ends with its object.
      const turn = alarmIn(shard, GRACE + HOUR).catch(() => undefined);
      await until(() => asked).toBe(1);
      await until(() => inR2(shard, blob.id)).toBe(left);
      expect((await rows(shard)).files).toMatchObject([{ state: "stored", refcount: 0 }]);
      await kill(shard);
      await turn;
      await alarmIn(shard, GRACE + HOUR);
      expect((await rows(shard)).files).toEqual([]);
      expect(await inR2(shard, blob.id)).toBeNull();
    });
  }

  it("R2 refuses the delete: the row stays, and the turn after it does not come at once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let asked = 0;
    const { shard, blob } = await gone({ delete: () => (asked++, Promise.reject(new Error("R2 failed (test)"))) });
    await alarmIn(shard, GRACE + HOUR);
    await alarmIn(shard, GRACE + HOUR + 1000);
    expect([asked, (await rows(shard)).files.length, await inR2(shard, blob.id)]).toEqual([1, 1, BIG]);
    await bucket(shard, {});
    await alarmIn(shard, GRACE + HOUR + 61_000);
    expect((await rows(shard)).files).toEqual([]);
    log.mockRestore();
  });

  it("a turn while a refused schema is deployed keeps the alarm, and a good deploy that migrates nothing finds it", async () => {
    const { shard, blob } = await gone();
    // An idle shard: nothing else asks for an alarm.
    await inside(shard, (i, s) => {
      s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
      i.refused = { code: "MigrationFailed", message: "test" };
    });
    const alarm = () => inside(shard, async (_i, s) => (await s.storage.getAlarm()) ?? 0);
    await inside(shard, (_i, s) => s.storage.deleteAlarm());
    const now = Date.now();
    // Past the net of the copy, which is spent then: only the collection is left.
    await alarmIn(shard, 120_000);
    const at = await alarm();
    expect(at).toBeGreaterThan(now + 29 * 24 * HOUR);
    await kill(shard);
    expect(await alarm()).toBe(at);
    await alarmIn(shard, GRACE + HOUR);
    expect([(await rows(shard)).files, await inR2(shard, blob.id)]).toEqual([[], null]);
  });
});

describe("the sweep, and a restore", () => {
  const DAY = 24 * 3_600_000;
  type Sweep = { deleted: number; orphans: Array<{ key: string }>; skipped: Array<{ shard: string; code: string; message: string }> };
  const post = async (path: string, body: object) =>
    (await (await fetch(`/api/_ember/${path}`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as { ok: boolean; value: any };
  /** What a sweep of the bucket says of `shard`. */
  const sweep = async (shard: string, ms: number, o: object = { delete: true, graceMs: 0 }, from?: number): Promise<{ deleted: string[]; skipped: Sweep["skipped"] }> => {
    const deleted: string[] = [];
    const skipped: Sweep["skipped"] = [];
    await ahead(ms, async () => {
      for (let cursor: string | null = null; ; ) {
        const page = (await post("files/orphans", { ...o, cursor })).value as Sweep & { cursor: string | null; done: boolean };
        deleted.push(...page.orphans.map((x) => x.key).filter((k) => k.startsWith(blobKey(shard, ""))));
        skipped.push(...page.skipped.filter((x) => x.shard === shard));
        if (page.done) break;
        cursor = page.cursor;
      }
    }, from);
    return { deleted, skipped };
  };
  const marks = async (shard: string) => (await env.EMBER_FILES.list({ prefix: restoresPrefix(shard) })).objects.length;
  const UNDO = "00000001-ffffffff-00005119-0123456789abcdef0123456789abcdef";
  /** Local workerd has no point-in-time recovery: the restore is scheduled here, and `restart` leaves what one does. */
  const prepare = async (shard: string, at: (marks: number) => void = () => undefined) => {
    await inside(shard, (_i, state) => void Object.assign(state.storage, { onNextSessionRestoreBookmark: async () => (at(await marks(shard)), UNDO) }));
    const rows = await shardStub(shard).bookmarks(shard);
    const p = await shardStub(shard).restorePrepare(shard, rows[0]!.bookmark, "t");
    return { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: rows[0]!.bookmark, label: "t" };
  };
  const restart = async (shard: string) => {
    await inside(shard, (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
    await kill(shard);
  };

  it("an object that no row names goes after a day, and one with a row stays, whatever its age", async () => {
    const shard = fresh();
    const { blob } = await save(shard);
    const small = await save(shard, "small");
    await until(() => rows(shard)).toMatchObject({ waiting: 0 });
    const lost = blobKey(shard, "_storage_01J00000000000000000000000");
    await env.EMBER_FILES.put(lost, "x");
    expect(await sweep(shard, DAY / 2), "under a day, also when less is asked for").toEqual({ deleted: [], skipped: [] });
    expect(await sweep(shard, DAY * 1.1, { graceMs: 0 })).toEqual({ deleted: [lost], skipped: [] });
    expect(await env.EMBER_FILES.head(lost), "a dry run").not.toBeNull();
    // By name, as the dashboard does.
    const named = (await ahead(DAY * 1.1, () => post("files/orphans/delete", { graceMs: 0, keys: [lost, blobKey(shard, blob.id), blobKey(shard, small.blob.id)] }))).value;
    expect([named.deleted.map((x: { key: string }) => x.key), named.refused]).toEqual([[lost], [{ key: blobKey(shard, small.blob.id), reason: "gone" }, { key: blobKey(shard, blob.id), reason: "referenced" }]]);
    expect(await sweep(shard, 400 * DAY)).toEqual({ deleted: [], skipped: [] });
    expect([await inR2(shard, blob.id), await env.EMBER_FILES.head(lost)]).toEqual([BIG, null]);
  });

  it("a restore leaves its mark in R2 before it is scheduled, and nothing goes before the grace is over since it was finished", async () => {
    const shard = fresh();
    await save(shard);
    await copied(shard);
    const lost = blobKey(shard, "_storage_01J00000000000000000000000");
    await env.EMBER_FILES.put(lost, "x");
    let then = -1;
    const info = await prepare(shard, (n) => (then = n));
    expect(then, "marks when it was scheduled").toBe(1);
    expect((await sweep(shard, 2 * DAY)).skipped).toMatchObject([{ code: "restored", message: expect.stringMatching(/pending/) }]);
    await restart(shard);
    // Nobody has finished it: the shard hears of it from R2.
    expect((await sweep(shard, 2 * DAY)).skipped).toMatchObject([{ code: "restored", message: expect.stringMatching(/asked again from \d{4}-/) }]);
    // One clock for the three, which stands still in each: a second before the end is one also where the calls take longer.
    const now = Date.now();
    await ahead(3 * DAY, () => shardStub(shard).restoreFinish(shard, info), now);
    expect((await sweep(shard, 3 * DAY + GRACE - 1000, undefined, now)).skipped).toHaveLength(1);
    expect(await sweep(shard, 3 * DAY + GRACE + 60_000, undefined, now)).toEqual({ deleted: [lost], skipped: [] });
    // And the next start asks again, and finds nothing new.
    await kill(shard);
    expect(await sweep(shard, 3 * DAY + GRACE + 60_000)).toEqual({ deleted: [], skipped: [] });
    expect(await marks(shard)).toBe(1);
  });

  it("a restored shard whose collection is due deletes nothing until then", async () => {
    const shard = fresh();
    const { id, blob } = await save(shard);
    await copied(shard);
    await call("mutation", shard, "drop", { id });
    const turn = (ms: number) => ahead(ms, () => inside(shard, (i) => i.alarm()));
    const info = await prepare(shard);
    await turn(GRACE + DAY);
    await restart(shard);
    await turn(GRACE + DAY);
    expect([(await rows(shard)).files.length, await inR2(shard, blob.id)]).toEqual([1, BIG]);
    await ahead(GRACE + 2 * DAY, () => shardStub(shard).restoreFinish(shard, info));
    await turn(2 * GRACE + DAY);
    expect([(await rows(shard)).files.length, await inR2(shard, blob.id)]).toEqual([1, BIG]);
    await turn(2 * GRACE + 3 * DAY);
    expect([(await rows(shard)).files.length, await inR2(shard, blob.id)]).toEqual([0, null]);
  });

  it("R2 does not take the mark: nothing is scheduled, unless neither the shard nor a state it can go to had a body", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shard = await withBucket({ put: () => Promise.reject(new Error("R2 failed (test)")) });
    let scheduled = 0;
    await expect(prepare(shard, () => scheduled++)).rejects.toThrow(/did not take the mark of this restore.*nothing was scheduled/);
    expect(scheduled).toBe(0);
    // It is over: the shard writes, and a later one is no second.
    await call("mutation", shard, "save", { html: "x" });
    await bucket(shard, {});
    await prepare(shard, () => scheduled++);
    expect([scheduled, await marks(shard)]).toEqual([1, 1]);
    // In a schema without the field: only a shard that never had a body, in this history or in one that a restore left.
    const without = async (f: (shard: string) => Promise<void>) => {
      const other = await withBucket({});
      await f(other);
      await bucket(other, { put: () => Promise.reject(new Error("R2 failed (test)")) });
      await inside(other, (i) => void ((i as unknown as { cfg: EmberConfig }).cfg = { ...app, schema: defineSchema({ tables: { files: defineTable({ file: v.file() }) } }) }));
      const before = scheduled;
      const error = await prepare(other, () => scheduled++).then(() => null, (e: Error) => e.message);
      expect([scheduled - before, await marks(other)]).toEqual([error ? 0 : 1, 0]);
      return error;
    };
    expect(await without(async () => undefined)).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(await without(async (x) => {
      const { id } = await save(x, "small");
      await call("mutation", x, "drop", { id });
      await inside(x, (_i, s) => void s.storage.sql.exec("DELETE FROM _files"));
    }), "a body, gone since").toMatch(/nothing was scheduled/);
    expect(await without((x) => inside(x, (_i, s) => void s.storage.sql.exec("INSERT INTO _ember_rt_meta VALUES ('restore:earlier', '{\"stage\":\"done\",\"at\":1}')"))), "restored before").toMatch(/nothing was scheduled/);
    log.mockRestore();
  });

  it("a shard with bodies and no bucket to leave the mark in is not restored; one without goes on", async () => {
    const shard = fresh();
    await save(shard);
    await copied(shard);
    let scheduled = 0;
    const unbind = (x: string) => inside(x, (i) => void (i.env = { ...i.env, EMBER_FILES: undefined }));
    await unbind(shard);
    await expect(prepare(shard, () => scheduled++)).rejects.toThrow(/no files bucket.*nothing was scheduled/);
    expect([scheduled, await marks(shard)]).toEqual([0, 0]);
    const other = await withBucket({});
    await unbind(other);
    await inside(other, (i) => void ((i as unknown as { cfg: EmberConfig }).cfg = { ...app, schema: defineSchema({ tables: { files: defineTable({ file: v.file() }) } }) }));
    await prepare(other, () => scheduled++);
    expect(scheduled).toBe(1);
  });

  it("the marks of every page of R2's list count", async () => {
    let asked = 0;
    const shard = await withBucket({
      list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
        asked++;
        return cursor === undefined ? { objects: [{ key: `${prefix}n1` }], truncated: true, cursor: "2" } : { objects: [{ key: `${prefix}n${cursor}` }], truncated: cursor !== "3", ...(cursor === "3" ? {} : { cursor: "3" }) };
      },
    });
    expect(await shardStub(shard).blobOrphans(shard, [])).toMatchObject({ ok: false, code: "restored" });
    const known = await inside(shard, (_i, s) => s.storage.sql.exec("SELECT k FROM _ember_rt_meta WHERE k LIKE 'blob_restored:%' ORDER BY k").toArray().map((r) => r.k));
    expect([asked, known]).toEqual([3, ["blob_restored:n1", "blob_restored:n2", "blob_restored:n3"]]);
  });

  it("R2 never answers with the marks: the sweep of that shard is refused in time, and nothing goes", async () => {
    let asked = 0;
    const shard = await withBucket({ list: () => (asked++, new Promise<never>(() => undefined)) });
    const { timeoutMs } = BLOB_MOVER;
    BLOB_MOVER.timeoutMs = 50;
    try {
      const answer = await Promise.race([shardStub(shard).blobOrphans(shard, [blobKey(shard, "_storage_01J00000000000000000000000")]), sleep(5000).then(() => "no answer")]);
      expect([asked, answer]).toEqual([1, { ok: false, code: expect.any(String), message: expect.stringMatching(/list of this shard's restores/) }]);
    } finally {
      BLOB_MOVER.timeoutMs = timeoutMs;
    }
  });

  it("a key of another shard is no orphan of this one", async () => {
    const shard = await withBucket({});
    const [mine, other] = [shard, "org:other"].map((x) => blobKey(x, "_storage_01J00000000000000000000000"));
    expect(await shardStub(shard).blobOrphans(shard, [mine!, other!, "f/x/y"])).toEqual({ ok: true, value: [mine] });
  });

  it("R2 does not list the marks: the sweep of that shard is refused, and the others go on", async () => {
    const shard = await withBucket({ list: () => Promise.reject(new Error("R2 failed (test)")) });
    const lost = blobKey(shard, "_storage_01J00000000000000000000000");
    await env.EMBER_FILES.put(lost, "x");
    expect((await sweep(shard, 2 * DAY)).skipped).toMatchObject([{ code: expect.any(String), message: expect.stringMatching(/R2 failed/) }]);
    expect(await env.EMBER_FILES.head(lost)).not.toBeNull();
    await bucket(shard, {});
    expect((await sweep(shard, 2 * DAY)).deleted).toEqual([lost]);
  });
});

describe("an import and an export", () => {
  const admin = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`/api/_ember/import/${path}`, {
      method,
      headers: { authorization: "Bearer admin-secret" },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : encodeJson(body) }),
    });
    const text = await r.text();
    return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? decodeJson(text) : text };
  };
  const at = (shard: string, more: Record<string, string | number> = {}) => new URLSearchParams({ shard, blobs: "1", ...more } as Record<string, string>);
  const upload = async (shard: string, id: string, content: string | Uint8Array) => {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))].map((x) => x.toString(16).padStart(2, "0")).join("");
    return admin("PUT", `body?${at(shard, { id, sha256 })}`, bytes);
  };

  it("bodies that open an import, and nobody ends it: the alarm knows its end, also after the documents", async () => {
    const [from, shard] = [fresh(), fresh()];
    const { id, blob } = await save(from, "small");
    const doc = (await admin("GET", `export?${at(from, { table: "pages", after: 0, limit: 1 })}`)).body.value.docs[0];
    expect(doc._id).toBe(id);
    await admin("POST", "begin", { shard, tables: ["pages"], blobs: true });
    await inside(shard, (_i, s) => s.storage.deleteAlarm());
    const row = { id: blob.id, size: blob.size, text: true, table: "pages", createdAt: 1, bytes: new TextEncoder().encode("small") };
    expect((await admin("POST", "bodies", { shard, rows: [row] })).body.value).toEqual({ written: 1, need: [] });
    expect((await admin("POST", "load", { shard, plan: "p", number: 1, blobs: true, tables: [{ table: "pages", docs: [doc] }] })).body.value).toMatchObject({ state: "applied" });
    const [open, alarm] = await inside(shard, async (i, s) => [(await i.inspect()).openImport, await s.storage.getAlarm()] as const);
    expect(alarm).not.toBeNull();
    expect(alarm).toBeLessThanOrEqual(open!.settlesAt!);
  });

  it("all that `ember export` reads of a shard, `ember import` writes to another: documents, bodies and their URLs", async () => {
    const [from, to] = [fresh(), fresh()];
    const big = await save(from);
    await copied(from);
    const small = await save(from, "small");
    // One that waits for its copy is read from the shard.
    await bucket(from, { put: never });
    const waits = await save(from, `${BIG}!`);
    const meta = (await admin("GET", `meta?${at(from)}`)).body.value;
    expect(meta).toMatchObject({ blobs: 3, files: 0 });
    const page = async (table: string, o: Record<string, string> = {}) => (await admin("GET", `export?${at(from, { table, after: 0, limit: 100, ...o })}`)).body.value;
    const { docs, refs } = await page("pages");
    expect([...refs].sort()).toEqual([big, small, waits].map((x) => x.blob.id).sort());
    expect((await page("_blobs", { ids: `${small.blob.id},${big.blob.id}` })).docs.map((x: ImportBody) => x.id).sort()).toEqual([small.blob.id, big.blob.id].sort());
    const rows = (await page("_blobs")).docs as ImportBody[];
    expect(rows.map((r) => [r.id, r.table, r.text, r.size, r.bytes && new TextDecoder().decode(r.bytes)]).sort()).toEqual(
      [[big.blob.id, "pages", true, 40_000, undefined], [small.blob.id, "pages", true, 5, "small"], [waits.blob.id, "pages", true, 40_001, undefined]].sort(),
    );

    expect((await admin("POST", "begin", { shard: to, tables: ["pages"], blobs: true })).status).toBe(200);
    const first = (await admin("POST", "bodies", { shard: to, rows })).body.value;
    expect([first.written, [...first.need].sort()]).toEqual([1, [big.blob.id, waits.blob.id].sort()]);
    const sent = await Promise.all(
      rows.filter((r) => first.need.includes(r.id)).map(async (r) => {
        const content = await admin("GET", `body?${at(from, { id: r.id })}`);
        expect(content).toEqual({ status: 200, body: r.id === big.blob.id ? BIG : `${BIG}!` });
        return { ...r, key: (await upload(to, r.id, content.body)).body.value.key };
      }),
    );
    expect((await admin("POST", "bodies", { shard: to, rows: sent })).body.value).toEqual({ written: 2, need: [] });
    expect((await admin("POST", "batch", { shard: to, table: "pages", docs })).body.value).toMatchObject({ written: 3, invalid: [] });
    const done = (await admin("POST", "finish", { shard: to })).body.value;
    expect([done.refcounts, done.missingFiles]).toEqual([3, undefined]);
    for (const [x, html] of [[big, BIG], [small, "small"], [waits, `${BIG}!`]] as const) {
      const [read, url] = await call("action", to, "read", { id: x.id });
      expect(read === html).toBe(true);
      expect(await (await fetch(url)).text()).toBe(html);
    }
    expect((await rows_(to)).map((f) => [f.state, f.refcount]).sort()).toEqual([["local", 1], ["stored", 1], ["stored", 1]]);
  });
  const rows_ = async (shard: string) => (await rows(shard)).files;

  it("a CLI that does not know bodies is told so, before it exports or imports anything", async () => {
    const shard = fresh();
    await save(shard, "x");
    const asks = [
      () => admin("GET", `meta?shard=${shard}`),
      () => admin("GET", `export?shard=${shard}&table=pages`),
      () => admin("POST", "begin", { shard, tables: ["pages"] }),
    ];
    for (const ask of asks) expect(await ask()).toMatchObject({ status: 409, body: { ok: false, error: { code: "BlobsNotUnderstood", message: expect.stringMatching(/update the CLI/) } } });
    // A shard without a body yet: its schema says that there will be some.
    expect((await admin("GET", `meta?shard=${fresh()}`)).status).toBe(409);
  });

  it("a deleted document's body, its delete under way: the import's stays when that lands", async () => {
    const shard = fresh();
    const { id, blob } = await save(shard);
    await copied(shard);
    const doc = await call("query", shard, "get", { id });
    await call("mutation", shard, "drop", { id });
    let land!: () => void;
    const held = new Promise<void>((ok) => (land = ok));
    let deleted = 0;
    await bucket(shard, { delete: async (keys) => (deleted++, await held, real.delete(keys)) });
    // (Not awaited: it waits for the delete.)
    const turn = ahead(GRACE + 1000, () => inside(shard, (i) => (void i.alarm(), until(() => deleted).toBe(1))));
    await turn;
    const row = { id: blob.id, size: blob.size, text: true, table: "pages", createdAt: 1 };
    const { key } = (await upload(shard, blob.id, BIG)).body.value;
    expect((await admin("POST", "bodies", { shard, rows: [{ ...row, key }] })).body.value).toEqual({ written: 1, need: [] });
    await admin("POST", "begin", { shard, tables: ["pages"], blobs: true });
    expect((await admin("POST", "batch", { shard, table: "pages", docs: [doc] })).body.value.written).toBe(1);
    expect((await admin("POST", "finish", { shard })).body.value.missingFiles).toBeUndefined();
    land();
    await until(() => env.EMBER_FILES.head(blobKey(shard, blob.id))).toBeNull();
    expect((await call("action", shard, "read", { id }))[0]).toBe(BIG);
    expect((await rows_(shard)).map((f) => [f.id.slice(0, 5), f.state, f.refcount]).sort()).toEqual([["_old_", "stored", 0], ["_stor", "stored", 1]]);
  });

  it("an upload is checked, and is new each time", async () => {
    const shard = fresh();
    const { blob } = await save(shard, "x");
    const id = blob.id;
    const keys = [await upload(shard, id, "x"), await upload(shard, id, "x")].map((r) => r.body.value.key as string);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key.startsWith(`${blobKey(shard, id)}/`)).toBe(true);
    const bad = (query: Record<string, string>, bytes = new Uint8Array(1)) => admin("PUT", `body?${at(shard, { id, sha256: "a".repeat(64), ...query })}`, bytes);
    expect(await bad({})).toMatchObject({ status: 400, body: { error: { code: "ChecksumMismatch" } } });
    expect((await bad({ id: "_old_01J00000000000000000000000" })).status).toBe(400);
    expect((await bad({ sha256: "x" })).status).toBe(400);
    expect((await bad({}, new Uint8Array(2 * 1024 * 1024 + 1))).status).toBe(413);
    expect((await admin("GET", `body?${at(shard, { id: "_storage_01J00000000000000000000000" })}`)).status).toBe(404);
    expect((await admin("POST", "bodies", { shard, rows: ["x"] })).status).toBe(400);
  });

  for (const when of ["before finish", "after finish"]) {
    it(`a document comes back without its body while the body's delete is under way: ${when} nothing refers to it again, and an import with the bytes brings it`, async () => {
      const shard = fresh();
      const { id, blob } = await save(shard);
      await copied(shard);
      const doc = await call("query", shard, "get", { id });
      await call("mutation", shard, "drop", { id });
      let land!: () => void;
      const held = new Promise<void>((ok) => (land = ok));
      const noted: unknown[] = [];
      const state = await inside(shard, (_i, s) => s);
      await bucket(shard, { delete: async (keys) => {
        noted.push(state.storage.sql.exec("SELECT value FROM _ember_meta WHERE key = 'blobs_gone'").toArray().length);
        await held;
        return real.delete(keys);
      } });
      await ahead(GRACE + 1000, () => inside(shard, (i) => (void i.alarm(), until(() => noted).toEqual([1]))));
      const batch = async () => {
        await admin("POST", "begin", { shard, tables: ["pages"], blobs: true });
        expect((await admin("POST", "batch", { shard, table: "pages", docs: [doc] })).body.value.written).toBe(1);
      };
      const finish = async () => (await admin("POST", "finish", { shard })).body.value.missingFiles;
      await batch();
      const missing = { count: 1, ids: [blob.id] };
      if (when === "after finish") expect(await finish()).toEqual(missing);
      // (The clock of the shard is back in the body's grace: what counts is that the delete was sent.)
      await expect(call("mutation", shard, "copy", { id })).rejects.toMatchObject({ code: "BlobRefUnknown" });
      if (when === "before finish") expect(await finish()).toEqual(missing);
      land();
      await until(() => rows_(shard)).toEqual([]);
      expect((await call("action", shard, "read", { id }))[0]).toBeNull();
      const row = { id: blob.id, size: blob.size, text: true, table: "pages", createdAt: 1 };
      expect((await admin("POST", "bodies", { shard, rows: [row] })).body.value.need).toEqual([blob.id]);
      const { key } = (await upload(shard, blob.id, BIG)).body.value;
      await admin("POST", "bodies", { shard, rows: [{ ...row, key }] });
      expect(await finish()).toBeUndefined();
      await call("mutation", shard, "copy", { id });
      expect([(await call("action", shard, "read", { id }))[0] === BIG, (await rows_(shard)).map((f) => f.refcount)]).toEqual([true, [2]]);
    });
  }

  it("a body whose object is gone while its row lives: an import with the bytes gives it another; one that is there is not sent", async () => {
    const shard = fresh();
    const [lost, there] = [await save(shard), await save(shard)];
    await until(() => rows(shard)).toMatchObject({ waiting: 0, files: [{ state: "stored" }, { state: "stored" }] });
    await env.EMBER_FILES.delete(blobKey(shard, lost.blob.id));
    const row = (x: typeof lost, more: object = {}) => ({ id: x.blob.id, size: x.blob.size, text: true, table: "pages", createdAt: 1, ...more });
    expect((await admin("POST", "bodies", { shard, rows: [row(lost), row(there)] })).body.value).toEqual({ written: 0, need: [lost.blob.id] });
    const { key } = (await upload(shard, lost.blob.id, BIG)).body.value;
    expect((await admin("POST", "bodies", { shard, rows: [row(lost, { key }), row(there)] })).body.value).toEqual({ written: 1, need: [] });
    expect((await admin("POST", "finish", { shard })).body.value.missingFiles).toBeUndefined();
    expect((await call("action", shard, "read", { id: lost.id }))[0]).toBe(BIG);
    expect((await admin("POST", "bodies", { shard, rows: [row(lost), row(there)] })).body.value).toEqual({ written: 0, need: [] });
    // The row of the old key is nobody's to read.
    const old = (await rows_(shard)).find((f) => f.id.startsWith("_old_"))!.id;
    expect((await admin("GET", `body?${at(shard, { id: old })}`)).status).toBe(404);
    expect(await shardStub(shard).blobUrl(shard, { id: old }, {})).toBeNull();
  });

  it("a body over 16 KB goes in whatever the grace, up to 12 hours after its upload", async () => {
    const shard = fresh();
    await save(shard, "x");
    await inside(shard, (i) => void ((i as unknown as { bodies: { options: { blobGraceMs: number } } }).bodies.options.blobGraceMs = 0));
    const send = async (id: string, ms: number) => {
      const { key } = (await upload(shard, id, BIG)).body.value;
      return (await ahead(ms, () => admin("POST", "bodies", { shard, rows: [{ id, size: 40_000, text: true, table: "pages", createdAt: 1, key }] }))).body.value;
    };
    expect(await send("_storage_01J00000000000000000000001", 11 * 3_600_000)).toEqual({ written: 1, need: [] });
    expect(await send("_storage_01J00000000000000000000002", 13 * 3_600_000)).toEqual({ written: 0, need: ["_storage_01J00000000000000000000002"] });
  });

  it("R2 fails at an upload: an answer that the CLI repeats, and not that the hash is wrong", async () => {
    const shard = fresh();
    await save(shard, "x");
    const down = { ...env, EMBER_FILES: { head: async () => null, put: () => Promise.reject(new Error("internal error (10001)")) } };
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("x")))].map((x) => x.toString(16).padStart(2, "0")).join("");
    for (const path of ["body", "blob"]) {
      const put = async (sha: string) => {
        const url = `http://ember/api/_ember/import/${path}?${at(shard, { id: "_storage_01J00000000000000000000001", sha256: sha })}`;
        const r = await worker.fetch(new Request(url, { method: "PUT", headers: { authorization: "Bearer admin-secret", "content-length": "1" }, body: "x" }), down, createExecutionContext());
        return [r.status, ((await r.json()) as { error: { code: string } }).error.code];
      };
      expect([await put(sha256), await put("a".repeat(64))], path).toEqual([[503, "StorageError"], [400, "ChecksumMismatch"]]);
    }
  });
});

describe("what an operator sees", () => {
  const get = (path: string) => fetch(`/api/_ember/${path}`, { headers: { authorization: "Bearer admin-secret" } });
  const usage = async (shard: string) => (await (await get(`blobs?shard=${shard}`)).json()) as object;
  const pages = { table: "pages", bodies: 0, bytes: 0, hereBodies: 0, hereBytes: 0, goneBodies: 0, goneBytes: 0, goneAt: null, goneHere: false };
  const dates = { graceMs: GRACE, restoredAt: null };

  it("the bodies of each table: in R2, in the shard, and deleted ones apart", async () => {
    const shard = fresh();
    await call("mutation", shard, "drop", { id: "none" }).catch(() => undefined);
    expect(await usage(shard), "before the first body").toEqual({ ok: true, ...dates, tables: [], atLeast: false });
    await save(shard, "small");
    const big = await save(shard);
    await until(() => usage(shard)).toEqual({ ok: true, ...dates, tables: [{ ...pages, bodies: 2, bytes: 40_005, hereBodies: 1, hereBytes: 5 }], atLeast: false });
    await call("mutation", shard, "drop", { id: big.id });
    // A file is none of them.
    await call("action", shard, "store", {});
    expect(await usage(shard)).toEqual({ ok: true, ...dates, tables: [{ ...pages, bodies: 1, bytes: 5, hereBodies: 1, hereBytes: 5, goneBodies: 1, goneBytes: 40_000, goneAt: expect.any(Number) }], atLeast: false });
    await inside(shard, (_i, s) => {
      const of = (rows: number) => new BlobBodies((q, ...p) => s.storage.sql.exec(q, ...p).toArray() as never, {}).usage(rows).atLeast;
      expect([of(2), of(3), of(4)]).toEqual([true, true, false]);
    });
  });

  it("one body, as it was written, as a download that nothing renders", async () => {
    const shard = fresh();
    for (const [html, type, bytes] of [["<b>small</b>", "text/plain", "<b>small</b>"], [BIG, "text/plain", BIG], [{ $bytes: btoa("A".repeat(20_000)) }, "application/octet-stream", "A".repeat(20_000)]] as const) {
      const { blob } = await save(shard, html);
      for (const _ of [0, 1]) {
        const r = await get(`blobs/body?shard=${shard}&id=${blob.id}`);
        expect([r.status, r.headers.get("content-type"), r.headers.get("x-ember-content-type"), r.headers.get("content-disposition"), r.headers.get("cache-control")]).toEqual([200, "application/octet-stream", type, "attachment", "no-store"]);
        expect(r.headers.get("content-security-policy")).toMatch(/sandbox/);
        expect(await r.text()).toBe(bytes);
        await until(() => rows(shard)).toMatchObject({ waiting: 0 });
      }
    }
    const file = (await call("action", shard, "store", {})) as string;
    for (const id of [file, "none", ""]) expect((await get(`blobs/body?shard=${shard}&id=${id}`)).status).toBe(404);
    expect((await fetch(`/api/_ember/blobs/body?shard=${shard}&id=${file}`)).status).toBe(401);
  });

  it("an edit in the Data Browser keeps a body that is left as its reference, and writes a new one from content", async () => {
    const shard = fresh();
    const { id, blob } = await save(shard);
    const replace = async (html: unknown) => (await (await fetch("/api/_ember/data/replace", { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: JSON.stringify({ shard, table: "pages", id, doc: { html } }) })).json()) as any;
    expect((await replace(blob)).value.html).toEqual(blob);
    const next = (await replace("new")).value.html;
    expect([next.size, next.id === blob.id]).toEqual([3, false]);
    expect((await replace({ $bytes: btoa("ABCD") })).value.html.size).toBe(4);
    expect(await usage(shard)).toMatchObject({ tables: [{ bodies: 1, bytes: 4, goneBodies: 2 }] });
    // The body that the document had before is another document's from now on, or nobody's.
    expect((await replace(blob)).error.code).toBe("BlobRefUnknown");
  });

  it("what waits for its copy, since when and why; the shard's status says so over half of the limit", async () => {
    const shard = await withBucket({ put: () => Promise.reject(new Error("R2 failed (test)")) });
    expect((await inside(shard, (i) => i.inspect())).blobs).toBeNull();
    const before = Date.now();
    await save(shard);
    await save(shard);
    await until(async () => (await inside(shard, (i) => i.inspect())).blobs).toMatchObject({ bodies: 2, bytes: 80_000, oldestAt: expect.any(Number), limit: 1024 ** 3, lastError: "copy to R2: R2 failed (test)" });
    const { oldestAt } = (await inside(shard, (i) => i.inspect())).blobs!;
    expect([oldestAt! >= before, oldestAt! <= Date.now()]).toEqual([true, true]);
    const status = async (limit: number) => {
      await inside(shard, (i) => void ((i as unknown as { storageOpts: { blobBacklogBytes?: number } }).storageOpts.blobBacklogBytes = limit));
      return (((await (await get(`status?shard=${shard}`)).json()) as any).shards[0].blobBacklog ?? null) as object | null;
    };
    expect(await status(160_000)).toBeNull();
    expect(await status(159_999)).toMatchObject({ bodies: 2, bytes: 80_000, limit: 159_999, lastError: "copy to R2: R2 failed (test)" });
    // R2 is back: nothing waits, and nothing is wrong.
    await bucket(shard, {});
    await inside(shard, (i) => ((i.blobs as unknown as { retry: { went(): void }; failing: Map<string, unknown> }).retry.went(), (i.blobs as unknown as { failing: Map<string, unknown> }).failing.clear(), i.armAlarm()));
    await until(async () => (await inside(shard, (i) => i.inspect())).blobs).toMatchObject({ bodies: 0, bytes: 0, oldestAt: null, lastError: null });
    expect(await status(1)).toBeNull();
  });

  it("`ember dev` prints a line for each table when its bodies change, and nothing outside it", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(String(l)));
    const quiet = fresh();
    await save(quiet);
    const shard = await withBucket({});
    const said = () => lines.filter((l) => l.startsWith("ember blobs: ")).map((l) => l.replace(/; the shard has .*/, "").replace(shard, "S"));
    await inside(shard, (i) => void (i.env = { ...i.env, EMBER_DEV_PERF: "1" }));
    const { id } = await save(shard);
    await until(said).toEqual(["ember blobs: S pages: 1 body, 39.1 KB (all in R2)"]);
    await save(shard, "small");
    await until(said).toHaveLength(2);
    expect(said()[1]).toBe("ember blobs: S pages: 2 bodies, 39.1 KB (1 in the shard, 5 B)");
    await call("mutation", shard, "drop", { id });
    await until(said).toHaveLength(3);
    expect(said()[2]).toBe("ember blobs: S pages: 1 body, 5 B (1 in the shard, 5 B); 1 deleted, 39.1 KB, kept for a restore");
    // A commit that changes none of it.
    await call("mutation", shard, "drop", { id: "none" }).catch(() => undefined);
    await sleep(1200);
    expect(said()).toHaveLength(3);
    log.mockRestore();
  });
});

describe("the statements", () => {
  type Sql = { bodies: BlobBodies; exec: (sql: string, ...p: unknown[]) => Array<Record<string, unknown>>; read: () => number };
  const sql = (f: (s: Sql) => void) =>
    inside(fresh(), (_i, s) => {
      let read = 0;
      const exec = (q: string, ...p: unknown[]) => {
        const c = s.storage.sql.exec(q, ...(p as never[]));
        const out = c.toArray();
        read += c.rowsRead;
        return out as Array<Record<string, unknown>>;
      };
      exec("ALTER TABLE _files ADD COLUMN tbl TEXT");
      for (const ddl of BLOBS_DDL) exec(ddl);
      f({ bodies: new BlobBodies(exec as never, { blobGraceMs: 1000 }), exec, read: () => [read, (read = 0)][0]! });
    });
  const body = (exec: Sql["exec"], id: string, o: { state?: string; key?: string; refs?: number; zero?: number | null; size?: number } = {}) =>
    exec("INSERT INTO _files (id, size, content_type, refcount, state, key, token, created_at, updated_at, zero_since) VALUES (?, ?, 'application/octet-stream', ?, ?, ?, '', 0, 0, ?)", id, o.size ?? 20_000, o.refs ?? 1, o.state ?? "local", o.key ?? `k-${id}`, o.zero ?? null);
  const bytes = (exec: Sql["exec"], table: "new" | "kept", id: string) => exec(`INSERT INTO _ember_blobs_${table} VALUES (?, ?)`, id, new Uint8Array([1, 2]));

  it("whether a body waits is asked of those that wait, not of every file", () =>
    sql(({ bodies, exec, read }) => {
      exec("INSERT INTO _files (id, size, refcount, state, key, token, created_at, updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) SELECT 'f' || i, 20000, 1, 'stored', 'k' || i, '', 0, 0 FROM n");
      read();
      expect(bodies.isWaiting()).toBe(false);
      expect(read()).toBeLessThan(5);
      body(exec, "x");
      bytes(exec, "new", "x");
      read();
      expect([bodies.isWaiting(), bodies.isWaiting(["x"]), bodies.waiting(4).map((b) => b.id), bodies.waiting(4, ["x"])]).toEqual([true, false, ["x"], []]);
      expect(read()).toBeLessThan(25);
    }));

  it("a put counts for the key it wrote, not for one that the row has since", () =>
    sql(({ bodies, exec }) => {
      body(exec, "x", { key: "old" });
      bytes(exec, "new", "x");
      const [was] = bodies.waiting(1);
      exec("UPDATE _files SET key = 'new' WHERE id = 'x'");
      expect(bodies.copied([was!], 5)).toBe(0);
      expect([bodies.isWaiting(), bodies.read("x")]).toMatchObject([true, { key: "new", bytes: new Uint8Array([1, 2]) }]);
      expect(bodies.copied(bodies.waiting(1), 5)).toBe(1);
      expect([bodies.isWaiting(), bodies.read("x")]).toMatchObject([false, { key: "new", bytes: null }]);
    }));

  it("a row that has changed since it was due stays: held again, or let go of later", () =>
    sql(({ bodies, exec }) => {
      for (const id of ["held", "later", "same"]) body(exec, id, { state: "stored", refs: 0, zero: 10 });
      const due = bodies.due(5000, 10);
      expect(due.map((b) => b.id).sort()).toEqual(["held", "later", "same"]);
      exec("UPDATE _files SET refcount = 1 WHERE id = 'held'");
      exec("UPDATE _files SET zero_since = 4500 WHERE id = 'later'");
      expect(bodies.collected(due)).toBe(1);
      expect(exec("SELECT id FROM _files WHERE state = 'stored' ORDER BY id").map((r) => r.id)).toEqual(["held", "later"]);
    }));

  it("half-saved data that an operator accepted: a body is found with one of the tables, and its bytes go with it", () =>
    sql(({ bodies, exec }) => {
      body(exec, "stored", { state: "stored", refs: 0, zero: 10 });
      bytes(exec, "new", "stored");
      expect(bodies.collected(bodies.due(5000, 10))).toBe(1);
      expect(exec("SELECT id FROM _ember_blobs_new")).toEqual([]);
      for (const [has, not] of [["new", "kept"], ["kept", "new"]] as const) {
        exec(`DROP TABLE _ember_blobs_${not}`);
        body(exec, has, { refs: 0, zero: 10 });
        bytes(exec, has, has);
        expect(bodies.read(has)?.bytes, has).toEqual(new Uint8Array([1, 2]));
        expect(bodies.collected(bodies.due(5000, 10)), has).toBe(1);
        expect(exec(`SELECT id FROM _ember_blobs_${has}`), has).toEqual([]);
        for (const ddl of BLOBS_DDL) exec(ddl);
      }
    }));
});

describe("ctx.blobs and the URLs", () => {
  it("answer the same before the copy and after it: status, headers and body", async () => {
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    const shard = await withBucket({ put: async (...a) => (await held, real.put(...a)) });
    const html = `\uFEFF<script>alert(1)</script>${BIG}`;
    const { id } = await save(shard, html);
    const url = (await call("query", shard, "url", { id })) as string;
    expect(url).toMatch(/^\/api\/storage\/blob\?/);
    const seen = async () => {
      const ask = async (init?: RequestInit) => {
        const r = await fetch(url, init);
        return [r.status, Object.fromEntries(r.headers), await r.bytes().then((b) => new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(b))];
      };
      const etag = (await fetch(url)).headers.get("etag")!;
      return [await ask(), await ask({ method: "HEAD" }), await ask({ headers: { "if-none-match": `"x", W/${etag}` } }), await ask({ headers: { "if-none-match": '"x"', range: "bytes=0-3" } }), await call("action", shard, "read", { id }), await call("query", shard, "url", { id })];
    };
    const before = await seen();
    expect(await rows(shard)).toMatchObject({ waiting: 1 });
    go();
    await copied(shard);
    expect(await seen()).toEqual(before);
    const [get, head, same, range, read] = before as Array<[number, Record<string, string>, string]>;
    expect(get![1]).toMatchObject({
      "content-type": "text/plain;charset=utf-8",
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "access-control-allow-origin": "*",
      "cache-control": "private, max-age=3600, immutable",
      "content-length": String(new TextEncoder().encode(html).byteLength),
    });
    expect([get![0], get![2]]).toEqual([200, html]);
    expect([head![0], head![2], head![1]]).toEqual([200, "", get![1]]);
    expect([same![0], same![2]]).toEqual([304, ""]);
    expect(range).toEqual(get);
    expect(read![0]).toBe(html);
  });

  it("small bodies and bytes: from the shard, with the name asked for", async () => {
    const shard = fresh();
    const { id } = await save(shard, { $bytes: "AQID" });
    const at = (await call("query", shard, "url", { id, o: { download: "a \"b\".bin" } })) as string;
    const r = await fetch(at);
    expect([r.status, [...(await r.bytes())], r.headers.get("content-type")]).toEqual([200, [1, 2, 3], "application/octet-stream"]);
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename=/);
    expect((await call("action", shard, "read", { id }))[0]).toEqual([1, 2, 3]);
  });

  it("a signature that is wrong, of another body or past its time is 403; a body that is gone, 404 and null", async () => {
    const shard = fresh();
    const [a, b] = [await save(shard, "a"), await save(shard, "b")];
    const url = new URL((await call("query", shard, "url", { id: a.id })) as string, "http://ember");
    const changed = (k: string, value: string) => {
      const u = new URL(url);
      u.searchParams.set(k, value);
      return fetch(String(u)).then(async (r) => [r.status, ((await r.json()) as { error: { code: string } }).error.code]);
    };
    const bad = [403, "bad_signature"];
    expect(await changed("k", blobKey(shard, b.blob.id))).toEqual(bad);
    expect(await changed("exp", String(Number(url.searchParams.get("exp")) + 1))).toEqual(bad);
    expect(await changed("c", "bs")).toEqual(bad);
    expect(await changed("dl", "x.html")).toEqual(bad);
    expect(await changed("sig", "")).toEqual(bad);
    expect((await fetch(String(url), { method: "POST" })).status).toBe(405);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3 * 3_600_000);
    expect((await fetch(String(url))).status).toBe(403);
    clock.mockRestore();
    const etag = (await fetch(String(url))).headers.get("etag")!;
    await inside(shard, (_i, s) => void s.storage.sql.exec("DELETE FROM _files WHERE id = ?", a.blob.id));
    for (const headers of [{}, { "if-none-match": etag }]) expect((await fetch(String(url), { headers })).status).toBe(404);
    expect(await call("action", shard, "read", { id: a.id })).toEqual([null, null]);
  });

  it("refuse a file's id, and what is no reference", async () => {
    const shard = fresh();
    const file = (await call("action", shard, "store", {})) as string;
    expect(await call("mutation", shard, "urlOf", { ref: { id: file, size: 6 } })).toBeNull();
    expect(await call("action", shard, "readRef", { ref: { id: file, size: 6 } })).toBeNull();
    for (const ref of [file, null, {}]) {
      await expect(call("mutation", shard, "urlOf", { ref })).rejects.toMatchObject({ code: "ValidationError" });
      await expect(call("action", shard, "readRef", { ref })).rejects.toMatchObject({ code: "ValidationError" });
    }
  });

  it("answer in a shard whose migration was refused, which copies and deletes nothing", async () => {
    let asked = 0;
    const shard = await withBucket({ put: () => (asked++, never()) });
    const { id } = await save(shard);
    const url = (await call("query", shard, "url", { id })) as string;
    await until(() => asked).toBe(1);
    await inside(shard, (i) => void (i.refused = { code: "MigrationFailed", message: "test" }));
    const r = await fetch(url);
    expect([r.status, await r.text()]).toEqual([200, BIG]);
    await inside(shard, (i) => i.alarm());
    expect(asked).toBe(1);
  });
});

it.each(["refuse", "allow"] as const)("deleteInUse %s: a client that comes back a day later with a value that has a body's URL in it gets a new one", async (deleteInUse) => {
  createEmberWorker({ ...app, app: defineApp({ storage: { fileIds: "unique", deleteInUse } }) });
  try {
    const shard = fresh();
    const { id } = await save(shard);
    type Answer = { version: number; epoch: string; ik: string; unchanged?: boolean; value?: string };
    const ask = async (fn: string, resume?: object) =>
      (await (await fetch("/api/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: `t:${fn}`, args: { id }, shard, resume }) })).json()) as Answer;
    const [doc, url] = [await ask("get"), await ask("url")];
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 3_600_000 });
    expect((await fetch(url.value!)).status).toBe(403);
    const c = await connect(shard);
    await hello(c, undefined, undefined, ["ident"]);
    const back = async (fn: string, { version, epoch, ik }: Answer) => {
      const [resume, qid] = [{ version, epoch, ik }, fn];
      c.send({ t: "sub", qid, fn: `t:${fn}`, args: { id }, resume });
      const snap = (await c.waitFor(is("snap", (m) => m.qid === qid), SOON.timeout)) as { unchanged?: boolean; value?: string };
      return [snap, await ask(fn, resume)] as const;
    };
    for (const a of await back("get", doc)) expect(a).toMatchObject({ unchanged: true });
    for (const a of await back("url", url)) {
      expect(a.unchanged).toBeUndefined();
      expect((await fetch(a.value!)).status).toBe(200);
    }
    // While it stays subscribed it gets another by itself, at the alarm that the shard set (test/signed-urls.test.ts has the rest).
    c.raw.length = 0;
    const due = await inside(shard, (i) => (i as unknown as { urls: { due(): number } }).urls.due());
    vi.setSystemTime(due);
    await inside(shard, (i) => i.alarm());
    const patch = (await c.waitFor((m) => m.t === "patch" && JSON.stringify(m).includes('"qid":"url"'), SOON.timeout)) as unknown as { changes: Array<{ value: string }> };
    vi.setSystemTime(due + 6 * 60_000);
    expect((await fetch(patch.changes[0]!.value)).status).toBe(200);
    c.close();
  } finally {
    vi.useRealTimers();
    createEmberWorker(app);
  }
});

describe("how long a body stays", () => {
  const { files: _f, ...plain } = app;
  const HOUR = 3_600_000;
  afterEach(() => void createEmberWorker(app));

  it("the config's value is checked when the Worker starts", () => {
    for (const blobGraceMs of [-1, Number.NaN, Infinity, "1d" as never]) expect(() => createEmberWorker({ ...app, files: { blobGraceMs } })).toThrow(/EmberConfig\.files\.blobGraceMs/);
    createEmberWorker(app);
  });

  it("the variable's too, and an empty one is no number", () => {
    const start = (cfg: EmberConfig, ms: unknown) => withEnv({ ...env, EMBER_BLOB_GRACE_MS: ms }, () => void createEmberWorker(cfg));
    for (const ms of ["", " ", "1d", "-1", "NaN", "Infinity", null, true]) expect(() => start(plain, ms), String(ms)).toThrow(/^EMBER_BLOB_GRACE_MS: expected milliseconds/);
    for (const ms of ["0", "86400000", 5, undefined]) start(plain, ms);
    // Not the one that counts.
    start(app, "1d");
  });

  it("the config, else the variable, else 31 days", () => {
    const [day, set] = [{ EMBER_BLOB_GRACE_MS: "86400000" }, { files: { blobGraceMs: 7 } }];
    expect([blobGraceOf(set, day), blobGraceOf({ files: { blobGraceMs: 0 } }, day), blobGraceOf({}, day), blobGraceOf({ files: {} }, { EMBER_BLOB_GRACE_MS: "0" }), blobGraceOf({}, {})]).toEqual([7, 0, 86_400_000, 0, undefined]);
  });

  it("an empty variable for the files' grace is as one that is not set", () => {
    const of = (x: unknown) => filesGraceOf({}, { EMBER_FILES_GC_GRACE_MS: x });
    expect(["", " ", "x", "-1", undefined].map(of)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect([of("0"), of("20000"), of(5), filesGraceOf({ files: { gcGraceMs: 7 } }, { EMBER_FILES_GC_GRACE_MS: "1" })]).toEqual([0, 20_000, 5, 7]);
  });

  it.each([["", undefined], ["20000", 20_000]])("a shard started with %j for the files' grace has %j", async (ms, grace) => {
    createEmberWorker(plain);
    const vars = env as unknown as Record<string, unknown>;
    vars.EMBER_FILES_GC_GRACE_MS = ms;
    try {
      expect(await inside(fresh(), (i) => (i as unknown as { storageOpts: { gcGraceMs?: number } }).storageOpts.gcGraceMs)).toBe(grace);
    } finally {
      delete vars.EMBER_FILES_GC_GRACE_MS;
    }
  });

  for (const [name, ms, grace] of [["the variable's", String(3 * HOUR), 3 * HOUR], ["31 days without one", undefined, 31 * 24 * HOUR]] as const) {
    it(`a body is collected after ${name}`, async () => {
      createEmberWorker(plain);
      const vars = env as unknown as Record<string, unknown>;
      if (ms !== undefined) vars.EMBER_BLOB_GRACE_MS = ms;
      try {
        const shard = fresh();
        const { id, blob } = await save(shard);
        await copied(shard);
        await call("mutation", shard, "drop", { id });
        const turn = (at: number) => ahead(at, () => inside(shard, (i) => i.alarm()));
        await turn(grace - HOUR);
        expect(await inR2(shard, blob.id)).toBe(BIG);
        await turn(grace + HOUR);
        expect([await rows(shard), await inR2(shard, blob.id)]).toEqual([{ files: [], waiting: 0, kept: 0 }, null]);
      } finally {
        delete vars.EMBER_BLOB_GRACE_MS;
      }
    });

    it(`a write and an import take a body for gone after ${name}`, async () => {
      createEmberWorker(plain);
      const vars = env as unknown as Record<string, unknown>;
      if (ms !== undefined) vars.EMBER_BLOB_GRACE_MS = ms;
      try {
        // The document is back without its body, which lost it `ago` ms before: a copy of it, then the import's end.
        const back = async (ago: number) => {
          const shard = fresh();
          const { id, blob } = await save(shard);
          await copied(shard);
          return inside(shard, async (i, s) => {
            const { importer } = (i as unknown as { engine: { importer: any } }).engine;
            const [doc] = importer.page("pages", 0).docs;
            importer.begin({ tables: ["pages"] });
            importer.delete("pages", [id]);
            s.storage.sql.exec("UPDATE _files SET refcount = 0, zero_since = ?", Date.now() - ago);
            importer.documents("pages", [doc]);
            return { shard, id, blob };
          });
        };
        const end = (shard: string) => inside(shard, (i) => (i as unknown as { engine: { importer: any } }).engine.importer.finish().missingFiles);
        const gone = await back(Math.min(grace, 30.5 * 24 * HOUR) + HOUR);
        await expect(call("mutation", gone.shard, "copy", { id: gone.id })).rejects.toMatchObject({ code: "BlobRefUnknown" });
        expect(await end(gone.shard)).toEqual({ count: 1, ids: [gone.blob.id] });
        const there = await back(Math.min(grace, 30.5 * 24 * HOUR) - HOUR);
        await call("mutation", there.shard, "copy", { id: there.id });
        expect(await end(there.shard)).toBeUndefined();
      } finally {
        delete vars.EMBER_BLOB_GRACE_MS;
      }
    });
  }
});
