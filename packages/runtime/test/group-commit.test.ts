import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { defineApp, defineSchema, defineTable, EmberError, MAX_ANSWER_BYTES, mutation, query, v } from "@freecorps/ember-server";
import { afterAll, describe, expect, it } from "vitest";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { ServerMessage } from "../src/protocol.ts";
import type { Shard } from "../src/shard.ts";
import { appWithoutScreens } from "./components-app.ts";
import { api, connect, hello, is, shardStub, sleep, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

type Mres = Extract<ServerMessage, { t: "mres" }>;

const insert = (ctx: any, text: string) => ctx.db.insert("notes", { text });
const FILE = "file_01J9Z3ABCDEFGHJKMNPQRSTVWX";
const BODY = "blob_01J9Z3ABCDEFGHJKMNPQRSTVWX";
/** Every call of `reads` and `writes` in server test/ended-ctx.test.ts, on the ctx that a shard makes. */
const lateCalls: Record<string, (ctx: any, id: string) => unknown> = {
  "db.get": (ctx, id) => ctx.db.get(id),
  "db.query": (ctx) => ctx.db.query("notes").collect(),
  "db.sql": (ctx) => ctx.db.sql`SELECT text FROM notes`,
  "storage.getUrl": (ctx) => ctx.storage.getUrl(FILE),
  "storage.getMetadata": (ctx) => ctx.storage.getMetadata(FILE),
  "scheduler.get": (ctx) => ctx.scheduler.get("job_1"),
  "scheduler.list": (ctx) => ctx.scheduler.list(),
  runQuery: (ctx) => ctx.runQuery("late:texts", {}),
  "db.insert": (ctx) => insert(ctx, "late"),
  "db.patch": (ctx, id) => ctx.db.patch(id, { text: "late" }),
  "db.patch that changes nothing": (ctx, id) => ctx.db.patch(id, { text: "seed" }),
  "db.replace": (ctx, id) => ctx.db.replace(id, { text: "late" }),
  "db.delete": (ctx, id) => ctx.db.delete(id),
  "scheduler.runAfter": (ctx) => ctx.scheduler.runAfter(0, "late:seed", {}),
  "scheduler.runAt": (ctx) => ctx.scheduler.runAt(0, "late:seed", {}),
  "scheduler.cancel": (ctx) => ctx.scheduler.cancel("job_1"),
  "storage.generateUploadUrl": (ctx) => ctx.storage.generateUploadUrl(),
  "storage.delete": (ctx) => ctx.storage.delete(FILE),
  "sql.exec": (ctx) => ctx.sql.exec("INSERT INTO ledger (k) VALUES ('late')"),
  "sql.transaction": (ctx) => ctx.sql.transaction(() => null),
  authCommands: (ctx) => ctx.authCommands.organization.create({ name: "late", slug: "late" }),
  runMutation: (ctx) => ctx.runMutation("late:seed", {}),
  "tokens.mint": (ctx) => ctx.tokens.mint({ purpose: "late", ttlMs: 60_000 }),
  "blobs.url": (ctx) => ctx.blobs.url({ id: BODY, size: 1 }),
};
/** What each late call answered. */
let answers: Record<string, string> = {};
const callAll = (ctx: any, id: string) => {
  for (const [name, call] of Object.entries(lateCalls)) {
    try {
      call(ctx, id);
      answers[name] = "accepted";
    } catch (e) {
      answers[name] = (e as { code?: string }).code ?? String(e);
    }
  }
};
const byId = { id: v.string() };
const { crons: _crons, triggers: _triggers, ...base } = config;
const lateConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({ tables: { notes: defineTable({ text: v.string() }) }, privateSql: { tables: ["ledger"], ddl: ["CREATE TABLE IF NOT EXISTS ledger (k TEXT)"] } }),
  functions: {
    late: {
      seed: mutation({ handler: (ctx: any) => (ctx.sql.exec("INSERT INTO ledger (k) VALUES ('seed')"), insert(ctx, "seed")) }),
      texts: query({ handler: (ctx: any) => ctx.db.query("notes").collect().map((d: any) => d.text) }),
      refused: mutation({
        args: byId,
        handler: (async (ctx: any, { id }: { id: string }) => {
          insert(ctx, "before");
          ctx.db.get(id); // in the transaction's row cache: a late `get` of it runs no SQL
          await null;
          callAll(ctx, id);
        }) as any,
      }),
      floating: mutation({
        args: byId,
        handler: (ctx: any, { id }: { id: string }) => {
          insert(ctx, "kept");
          void Promise.resolve().then(() => callAll(ctx, id));
        },
      }),
      during: mutation({ args: byId, handler: (ctx: any, { id }: { id: string }) => callAll(ctx, id) }),
    },
  },
};

describe("group commit", () => {
  it("N concurrent mutations -> one transaction, one version, one patch; a failing item is isolated", async () => {
    const shard = "chat:gc";
    const watcher = await connect(shard);
    const w = await connect(shard);
    await hello(watcher);
    await hello(w);
    watcher.send({ t: "sub", qid: 1, fn: "messages:list", args: { channel: "g" } });
    await watcher.waitFor(is("snap"));
    const N = 20;
    // The frames come one by one, and a loaded machine lets the shard's 5 ms pass between any two. So its window lasts until all are
    // there: the shard groups them, and starts the group, by itself.
    await runInDurableObject(shardStub(shard), (i: Shard) => {
      const s = i as unknown as { cfg: EmberConfig };
      s.cfg = { ...s.cfg, groupCommit: { windowMs: 60_000, maxBatch: N } };
    });
    for (let i = 0; i < N; i++) {
      w.send({ t: "mut", mid: i, fn: "messages:send", args: { channel: "g", body: i === 7 ? "fail" : `b${i}` } });
    }
    const results: Mres[] = [];
    for (let i = 0; i < N; i++) results.push(await w.waitFor<Mres>(is("mres", (m) => m.mid === i)));
    const ok = results.filter((r) => r.ok) as Array<Extract<Mres, { ok: true }>>;
    expect(ok).toHaveLength(N - 1);
    expect(results[7]).toMatchObject({ ok: false, error: { code: "Error", message: expect.stringContaining("may not be") } });
    const info = await shardStub(shard).inspect();
    // Delivery timing decides how many batches form; every batch that commits is one version and one patch. (The failing item may
    // have a batch of its own: it commits nothing, and has no version.)
    const versions = [...new Set(ok.map((r) => r.version))].sort((x, y) => x - y);
    expect(versions).toEqual(Array.from({ length: info.version }, (_, i) => i + 1));
    expect([versions.length, ...(info.stats.batchSizes.includes(1) ? [versions.length + 1] : [])]).toContain(info.stats.batches);
    expect(info.stats.batches).toBeLessThan(N / 2);
    await sleep(20);
    const patches = watcher.frames.filter((f) => f.t === "patch") as Array<Extract<ServerMessage, { t: "patch" }>>;
    expect(patches.map((p) => p.version)).toEqual(versions);
    expect(patches.at(-1)!.changes[0]!.value).toHaveLength(N - 1);
    watcher.close();
    w.close();
  });

  it("mutations enqueued in the same turn commit in exactly one transaction", async () => {
    const shard = "chat:gc-exact";
    const stub = shardStub(shard);
    await stub.warm(shard);
    const outcomes = await runInDurableObject(stub, (instance: Shard) =>
      Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          instance.mutation(shard, "messages:send", { channel: "e", body: i === 3 ? "fail" : `${i}` }, null),
        ),
      ),
    );
    expect(outcomes.filter((o) => o.ok).map((o) => (o as { version: number }).version)).toEqual(Array(9).fill(1));
    expect(outcomes[3]).toMatchObject({ ok: false, error: { code: "Error", message: expect.stringContaining("may not be") } });
    const info = await stub.inspect();
    expect(info.stats).toMatchObject({ batches: 1, batchSizes: [10] });
    expect(info.version).toBe(1);
  });

  it("HTTP mutations join the same batch", async () => {
    const shard = "chat:gc-http";
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) => api("mutation", { fn: "messages:send", args: { channel: "h", body: `${i}` }, shard })),
    );
    expect(rs.every((r) => r.body.ok)).toBe(true);
    const info = await shardStub(shard).inspect();
    expect(info.stats.batches).toBeLessThan(8);
    expect(info.version).toBe(info.stats.batches);
  });

  it("dedup by (identity, clientId, mid): retries return the stored result without re-running", async () => {
    const shard = "chat:dedup";
    const c1 = await connect(shard);
    await hello(c1, "dev-1", "good:dan");
    c1.send({ t: "mut", mid: "x", fn: "messages:send", args: { channel: "d", body: "once" } });
    const first = await c1.waitFor<Mres>(is("mres"));
    c1.send({ t: "mut", mid: "x", fn: "messages:send", args: { channel: "d", body: "once" } });
    c1.send({ t: "mut", mid: "x", fn: "messages:send", args: { channel: "d", body: "once" } });
    expect(await c1.waitFor(is("mres"))).toEqual(first);
    expect(await c1.waitFor(is("mres"))).toEqual(first);
    c1.close();
    // reconnect (same identity + clientId) and retry: still deduped
    const c2 = await connect(shard);
    await hello(c2, "dev-1", "good:dan");
    c2.send({ t: "mut", mid: "x", fn: "messages:send", args: { channel: "d", body: "once" } });
    expect(await c2.waitFor(is("mres"))).toEqual(first);
    // same mid from another client or identity is a different mutation
    const c3 = await connect(shard);
    await hello(c3, "dev-2", "good:dan");
    c3.send({ t: "mut", mid: "x", fn: "messages:send", args: { channel: "d", body: "once" } });
    expect(await c3.waitFor(is("mres"))).toMatchObject({ ok: true, version: 2 });
    // duplicates inside one batch run once
    c2.send({ t: "mut", mid: "y", fn: "messages:send", args: { channel: "d", body: "y" } });
    c2.send({ t: "mut", mid: "y", fn: "messages:send", args: { channel: "d", body: "y" } });
    const y1 = await c2.waitFor(is("mres"));
    expect(await c2.waitFor(is("mres"))).toEqual(y1);
    const list = await api("query", { fn: "messages:list", args: { channel: "d" }, shard });
    expect(list.body.value).toHaveLength(3);
    c2.close();
    c3.close();
  });

  it("an async mutation handler is rejected and rolled back (SqlDriver)", async () => {
    const shard = "chat:async";
    const r = await api("mutation", { fn: "misc:async", args: {}, shard });
    expect(r.body).toMatchObject({ ok: false, error: { code: "AsyncHandler", message: expect.stringContaining("Promise") } });
    expect((await api("query", { fn: "messages:list", args: { channel: "async" }, shard })).body.value).toEqual([]);
    expect((await shardStub(shard).inspect()).version).toBe(0);
  });

  describe("a mutation's ctx after it ended (#518)", () => {
    afterAll(() => setEmberConfig(config));

    for (const kind of ["refused", "floating"] as const) {
      it(`${kind === "refused" ? "an async handler, refused" : "a promise that a handler left behind"}: every late call is refused, and leaves no row, no job and no version`, async () => {
        setEmberConfig(lateConfig);
        const shard = `chat:late-${kind}`;
        const stub = shardStub(shard) as unknown as DurableObjectStub<Shard>;
        const run = async (fn: string, args: object = {}) => (await stub.mutation(shard, fn, args, null)) as { ok: boolean; value?: unknown; error?: { code: string } };
        const id = String((await run("late:seed")).value);
        const stored = () =>
          runInDurableObject(stub, (_s, state) => {
            const rows = (sql: string) => state.storage.sql.exec(sql).toArray();
            const have = new Set(rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name));
            const count = (table: string) => (have.has(table) ? rows(`SELECT count(*) AS n FROM "${table}"`)[0]!.n : 0);
            return { notes: rows("SELECT text FROM notes ORDER BY text").map((r) => r.text), ledger: rows("SELECT k FROM ledger").map((r) => r.k), jobs: count("_jobs"), files: count("_files"), commands: count("_ember_auth_commands") };
          });
        const before = await stored();
        expect(before).toEqual({ notes: ["seed"], ledger: ["seed"], jobs: 0, files: 0, commands: 0 });
        answers = {};
        const r = await run(`late:${kind}`, { id });
        if (kind === "refused") expect(r).toMatchObject({ ok: false, error: { code: "AsyncHandler" } });
        else expect(r).toMatchObject({ ok: true });
        await expect.poll(() => Object.keys(answers).length, SOON).toBe(Object.keys(lateCalls).length);
        expect(answers).toEqual(Object.fromEntries(Object.keys(lateCalls).map((name) => [name, "AsyncHandler"])));
        await sleep(20);
        expect(await stored()).toEqual(kind === "refused" ? before : { ...before, notes: ["kept", "seed"] });
        expect((await shardStub(shard).inspect()).version).toBe(kind === "refused" ? 1 : 2);
      });
    }

    it("the same calls work while the mutation runs: what they need is there", async () => {
      setEmberConfig(lateConfig);
      const shard = "chat:late-control";
      const stub = shardStub(shard) as unknown as DurableObjectStub<Shard>;
      const id = String(((await stub.mutation(shard, "late:seed", {}, null)) as { value: unknown }).value);
      answers = {};
      expect(await stub.mutation(shard, "late:during", { id }, null)).toMatchObject({ ok: true });
      expect(Object.keys(answers)).toEqual(Object.keys(lateCalls));
      expect(Object.entries(answers).filter(([, x]) => x !== "accepted")).toEqual([]);
    });
  });

  it("an error whose reason cannot be read is told to onError, and its neighbours of the group are answered (#1100)", async () => {
    const told: string[] = [];
    const app = Object.assign(Object.create(Object.getPrototypeOf(appWithoutScreens)), appWithoutScreens, { onError: defineApp({ onError: (r) => void told.push(`${r.fn} ${r.code}`) }).onError });
    const unreadable = mutation({ handler: () => { throw new EmberError("Unavailable", "odd", { get reason(): never { throw new Error("no reason"); } }); } });
    setEmberConfig({ ...lateConfig, app, functions: { late: { seed: mutation({ handler: (ctx: any) => insert(ctx, "seed") }), unreadable } } });
    try {
      const shard = "chat:gc-reason";
      const stub = shardStub(shard) as unknown as DurableObjectStub<Shard>;
      await stub.warm(shard);
      const out = await runInDurableObject(stub, (i: Shard) => Promise.all(["late:seed", "late:unreadable", "late:seed"].map((fn) => i.mutation(shard, fn, {}, null))));
      expect(out).toMatchObject([{ ok: true }, { ok: false, error: { code: "Unavailable" } }, { ok: true }]);
      expect((await stub.inspect()).stats.batchSizes).toEqual([3]);
      expect(told).toEqual(["late:unreadable Unavailable"]);
    } finally {
      setEmberConfig(config);
    }
  });

  describe("an answer that cannot be encoded is that mutation's own failure (#520)", () => {
    const rows = (shard: string) =>
      runInDurableObject(shardStub(shard) as unknown as DurableObjectStub<Shard>, (_s, state) =>
        state.storage.sql.exec("SELECT body FROM messages ORDER BY body").toArray().map((r) => r.body),
      );
    /** Sends the mutations as one array frame (one event, so one group) and collects their answers. */
    async function group(shard: string, calls: Array<{ fn: string; args: unknown }>, clientId = "dev-520") {
      const c = await connect(shard);
      await hello(c, clientId, undefined, ["batch", "ack"]);
      c.send(JSON.stringify(calls.map((m, mid) => ({ t: "mut", mid, ...m }))));
      const out: Mres[] = [];
      for (let i = 0; i < calls.length; i++) out.push(await c.waitFor<Mres>(is("mres", (m) => m.mid === i)));
      c.close();
      return out;
    }
    const send = (body: string) => ({ fn: "messages:send", args: { channel: "u", body } });
    const answers = (kind: string) => ({ fn: "misc:answers", args: { channel: "u", kind } });
    const refused = (message: string) => ({
      ok: false,
      error: { code: "ResultNotEncodable", message: expect.stringMatching(new RegExp(`misc:answers.*${message}`)) },
    });

    for (const [kind, why] of [
      ["getter", "no rows"],
      ["late", "misc:answers"],
      ["function", "function"],
      ["symbol", "symbol"],
      ["cycle", ""],
      ["huge", "4194306 bytes, and the limit is 4194304"],
      ["hugeWide", "419430\\d bytes, and the limit is 4194304"],
    ] as const) {
      it(`${kind}: its neighbours of the socket's group commit, it does not; the same over HTTP`, async () => {
        const shard = `chat:gc-answer-${kind}`;
        const [a, b, c] = await group(shard, [send("first"), answers(kind), send("third")]);
        expect(b).toMatchObject(refused(why));
        // Each neighbour is answered with its own: the `_id` of the row it stored.
        const ids = await runInDurableObject(shardStub(shard) as unknown as DurableObjectStub<Shard>, (_s, state) => state.storage.sql.exec("SELECT _id FROM messages ORDER BY body").toArray().map((r) => r._id));
        expect([a, c]).toMatchObject(ids.map((value) => ({ ok: true, value, version: 1 })));
        expect((await shardStub(shard).inspect()).stats.batchSizes).toEqual([3]);
        expect(await rows(shard)).toEqual(["first", "third"]);

        const http = await api("mutation", { ...answers(kind), shard });
        expect(http.status).toBe(400);
        expect(http.body).toMatchObject(refused(why));
        expect(await rows(shard)).toEqual(["first", "third"]);
        expect((await shardStub(shard).inspect()).version).toBe(1);
      });
    }

    it("a retry of the refused mutation gets the same answer and stores nothing", async () => {
      const shard = "chat:gc-answer-retry";
      const [first] = await group(shard, [answers("getter")]);
      expect(first).toMatchObject(refused("no rows"));
      expect((await group(shard, [answers("getter")]))[0]).toEqual(first);
      expect(await rows(shard)).toEqual([]);
    });

    it("calls over RPC in one group: the refused one alone, and what is stored is answered", async () => {
      const shard = "chat:gc-answer-rpc";
      const stub = shardStub(shard);
      await stub.warm(shard);
      const outcomes = await runInDurableObject(stub, (instance: Shard) =>
        Promise.all(["plain", "getter", "twice"].map((kind) => instance.mutation(shard, "misc:answers", answers(kind).args, null))),
      );
      expect(outcomes[0]).toMatchObject({ ok: true, value: { a: [1, "two", null], n: 5n, b: new Uint8Array([1, 2]) } });
      expect(outcomes[1]).toMatchObject(refused("no rows"));
      // The caller gets what was read for the encoding, not the getter.
      for (let i = 0; i < 3; i++) expect((outcomes[2] as { value: { rows: number } }).value.rows).toBe(7);
      expect((await stub.inspect()).stats).toMatchObject({ batches: 1, batchSizes: [3] });
      expect(await rows(shard)).toEqual(["plain", "twice"]);
    });

    it("what the encoding accepts is answered over HTTP too: an instance of a class, a getter that stops working later", async () => {
      const shard = "chat:gc-answer-instance";
      const value = { at: { x: 1 }, points: [{ x: 2 }] };
      expect((await group(shard, [answers("instance")]))[0]).toMatchObject({ ok: true, value });
      expect((await api("mutation", { ...answers("instance"), shard })).body).toEqual({ ok: true, value, version: 2 });
      expect((await api("mutation", { ...answers("twice"), shard })).body).toEqual({ ok: true, value: { rows: 7 }, version: 3 });
      expect(await rows(shard)).toEqual(["instance", "instance", "twice"]);
    });

    it("answers that fit alone are kept, one by one, when their group's do not fit in one row; a retry finds each", async () => {
      const shard = "chat:gc-answer-large";
      const calls = [send("first"), ...Array.from({ length: 4 }, () => answers("large")), send("last")];
      const first = await group(shard, calls);
      expect(first).toMatchObject(calls.map(() => ({ ok: true, version: 1 })));
      expect(first.slice(1, 5).every((m) => (m as { value: string }).value.length === MAX_ANSWER_BYTES - 2)).toBe(true);
      expect((await shardStub(shard).inspect()).stats.batchSizes).toEqual([6]);
      expect(await rows(shard)).toEqual(["first", "large", "large", "large", "large", "last"]);
      const kept = await runInDurableObject(shardStub(shard) as unknown as DurableObjectStub<Shard>, (_s, state) => state.storage.sql.exec("SELECT MAX(length(dedup)) AS n FROM _ember_changes").one().n);
      expect(kept).toBeLessThan(10_000);
      await evictDurableObject(shardStub(shard) as unknown as DurableObjectStub);
      expect(await group(shard, calls)).toEqual(first);
      expect(await rows(shard)).toHaveLength(6);
    });

    it("a getter that changes: over RPC the caller and a retry get the same answer", async () => {
      const shard = "chat:gc-answer-counting";
      const stub = shardStub(shard);
      await stub.warm(shard);
      const call = () => runInDurableObject(stub, async (instance: Shard) => JSON.stringify(await instance.mutation(shard, "misc:answers", answers("counting").args, null, true, { dedupKey: "k" })));
      const once = await call();
      expect(JSON.parse(once)).toMatchObject({ ok: true, value: { n: 1 } });
      expect(await call()).toBe(once);
      expect(await rows(shard)).toEqual(["counting"]);
    });

    it("an error that is too large, or that cannot be read, is one mutation's failure: its neighbours commit", async () => {
      const shard = "chat:gc-answer-thrown";
      const [a, large, bare, getter, e] = await group(shard, [send("first"), answers("hugeError"), answers("nullError"), answers("getterError"), send("last")]);
      expect([a!.ok, e!.ok]).toEqual([true, true]);
      const error = (large as { error: { message: string } }).error;
      expect(error).toEqual({ code: "Refused", kind: "app", message: `${"m".repeat(64 * 1024)}…` });
      for (const x of [bare, getter]) expect(x).toMatchObject({ ok: false, error: { message: "What was thrown cannot be read" } });
      expect(await rows(shard)).toEqual(["first", "last"]);
    });

    it("an error whose data cannot be encoded: the app's error without the data, its neighbours commit", async () => {
      const shard = "chat:gc-answer-error";
      const error = { code: "Refused", message: "refused", kind: "app" };
      const [a, b, c] = await group(shard, [send("first"), answers("errorData"), send("third")]);
      expect((b as { error: unknown }).error).toEqual(error);
      expect([a!.ok, c!.ok]).toEqual([true, true]);
      expect((await api("mutation", { ...answers("errorData"), shard })).body).toEqual({ ok: false, error });
      expect((await api("mutation", { ...answers("errorInstance"), shard })).body).toEqual({ ok: false, error: { ...error, data: { at: { x: 1 } } } });
      expect(await rows(shard)).toEqual(["first", "third"]);
    });
  });
});
