// The bodies of `v.blob()` fields in a real shard (#244 slice 2, docs/design/blob-fields.md §3, §5): their copy to R2 and what a
// kill at each step of it leaves, the collection likewise, and what `ctx.blobs` and the URLs answer before and after. The orders
// of all this are test/blob-model.test.ts, and the cuts inside the two transactions test/turn-guard.test.ts.
import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { actionGeneric as action, BlobBodies, BLOBS_DDL, blobKey, defineApp, defineSchema, defineTable, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BLOB_MOVER } from "../src/blobs.ts";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const GRACE = 40 * 24 * 3_600_000;
const any = v.unsafeAny;
const { crons: _c, triggers: _t, ...base } = config;
const app: EmberConfig = {
  ...base,
  app: defineApp({}),
  schema: defineSchema({ unfinishedBlobs: true, tables: { pages: defineTable({ html: v.blob() }), files: defineTable({ file: v.file() }) } }),
  functions: {
    t: {
      save: mutation({ args: { html: v.blob() }, handler: ((ctx: any, a: any) => ctx.db.insert("pages", a)) as never }),
      later: mutation({ args: {}, handler: ((ctx: any) => void ctx.scheduler.runAfter(0, unsafeRef<"mutation">("t:save"), { html: "j".repeat(20_000) })) as never }),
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

type Bucket = { put(key: string, bytes: Uint8Array, o?: object): Promise<unknown>; delete(keys: string[]): Promise<unknown>; get(key: string): Promise<unknown> };
type Inst = Pick<Shard, "alarm" | "inspect"> & { env: Record<string, unknown>; refused: unknown; blobs: { copyAt: number | null; due: unknown }; armAlarm(): void };
const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
const real = env.EMBER_FILES as unknown as Bucket;
/** From now until it dies, the shard's R2 is this one. */
const bucket = (shard: string, b: Partial<Bucket>) => inside(shard, (i) => void (i.env = { ...i.env, EMBER_FILES: { put: (...a: Parameters<Bucket["put"]>) => real.put(...a), delete: (k: string[]) => real.delete(k), get: (k: string) => real.get(k), ...b } }));
/** The shard's object dies, with what it had in memory. */
const kill = (shard: string) => shardStub(shard).restoreAbort().catch(() => undefined);
const never = () => new Promise<never>(() => undefined);
const rows = (shard: string) =>
  inside(shard, (_i, s) => ({
    files: s.storage.sql.exec("SELECT id, state, refcount FROM _files ORDER BY id").toArray() as Array<{ id: string; state: string; refcount: number }>,
    waiting: Number(s.storage.sql.exec("SELECT count(*) AS n FROM _ember_blobs_new").one().n),
    kept: Number(s.storage.sql.exec("SELECT count(*) AS n FROM _ember_blobs_kept").one().n),
  }));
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
      expect(await runDurableObjectAlarm(shardStub(shard))).toBe(true);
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
  const alarmIn = (shard: string, ms: number) =>
    inside(shard, async (i) => {
      const now = Date.now;
      const at = now() + ms;
      Date.now = () => at;
      try {
        await i.alarm();
      } finally {
        Date.now = now;
      }
    });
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

  it("the sweep of files without a row leaves bodies alone", async () => {
    const shard = fresh();
    const { blob } = await save(shard);
    await copied(shard);
    const admin = { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" } };
    const r = (await (await fetch("/api/_ember/files/orphans", { ...admin, body: JSON.stringify({ delete: true, graceMs: 0 }) })).json()) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(await inR2(shard, blob.id)).toBe(BIG);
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

it("files.blobGraceMs is checked when the Worker starts", () => {
  for (const blobGraceMs of [-1, Number.NaN, Infinity, "1d" as never]) expect(() => createEmberWorker({ ...app, files: { blobGraceMs } })).toThrow(/blobGraceMs/);
  createEmberWorker(app);
});
