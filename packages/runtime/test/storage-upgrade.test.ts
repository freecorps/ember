// The upgrade of tables that exist to key format 4 (docs/design/key-format-4.md §6) in a real shard: `POST storage/upgrade` and the alarm. That a
// table reads the same on the way is in packages/server (`key-format-4.test.ts`, `upgrade.test.ts`); here is what only DO SQLite and the runtime say.
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, makeConvexId, mutationGeneric, queryGeneric, seededRandom, v } from "@freecorps/ember-server";
import { encodeJson } from "@freecorps/ember-values";
import { afterEach, expect, it, vi } from "vitest";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { StorageUpgradeAnswer } from "../src/admin-api.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { alarmUntil, api, connect, hello, is, shardStub, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

afterEach(() => setEmberConfig(config));

const admin = async (body: Record<string, unknown>) => {
  const res = await SELF.fetch("http://ember/api/_ember/storage/upgrade", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-secret" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { ok: boolean; value: StorageUpgradeAnswer; error?: { code: string; message: string } } };
};
const send = async (shard: string, body: string) => expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body }, shard })).body.ok).toBe(true);

it("a table with a live subscription is upgraded by the alarm, and nothing is sent for it", async () => {
  const shard = `up:${crypto.randomUUID()}`;
  setEmberConfig({ ...config, compactFormat: 3, backfillChunk: 100 });
  for (let i = 0; i < 25; i++) await send(shard, `m${i}`);
  setEmberConfig(config);
  // (The object that was made under the older configuration.)
  await runInDurableObject(shardStub(shard), (i) => void ((i as unknown as { engine: { compactFormat: unknown } }).engine.compactFormat = undefined));
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: "l", fn: "messages:list", args: { channel: "c" } });
  await c.waitFor(is("snap", (m) => m.qid === "l"));
  const plan = (await admin({ shard, action: "plan", tables: ["messages"] })).body.value;
  expect(plan).toMatchObject({ working: false, tables: [{ table: "messages", format: 3, state: "ready", rows: 25 }] });
  const table = plan.tables[0]!;
  expect(table.after!).toBeLessThan(table.bytes!);
  const [frames, before] = [c.frames.length, (await api("query", { fn: "messages:list", args: { channel: "c" }, shard })).body.value];
  const written = () => runInDurableObject(shardStub(shard), async (i) => (await (i as unknown as { inspect(): Promise<{ rows: { written: number } }> }).inspect()).rows.written);
  const was = await written();
  expect((await admin({ shard, action: "start", tables: ["messages"] })).body.value).toMatchObject({ working: true, tables: [{ state: "queued" }] });
  const state = async () => (await admin({ shard, action: "plan", tables: ["messages"] })).body.value;
  await alarmUntil(shardStub(shard), async () => !(await state()).working);
  expect(await state()).toMatchObject({ working: false, tables: [{ table: "messages", format: 4, state: "current" }] });
  // What it said it would write, and what each of its dozen of turns writes of its own (its state, the guard, the schema).
  expect((await written()) - was).toBeGreaterThanOrEqual(table.writes!);
  expect((await written()) - was).toBeLessThan(table.writes! + 200);
  expect((await api("query", { fn: "messages:list", args: { channel: "c" }, shard })).body.value).toEqual(before);
  expect(c.frames.length).toBe(frames);
  await send(shard, "after");
  await c.waitFor((m) => c.frames.indexOf(m) >= frames && JSON.stringify(m).includes("after"));
  c.close();
});

it("a classic table with documents of one time: they move, so whoever read them starts over, and a table without such documents sends nothing", async () => {
  const [T, rnd] = [1_700_000_000_000, seededRandom(1032)];
  for (const step of [0, 1]) {
    const shard = `up:${crypto.randomUUID()}`;
    setEmberConfig({ ...config, compactFormat: 3 });
    const docs = Array.from({ length: 12 }, (_, i) => ({ _id: makeConvexId(10001, rnd), _creationTime: T + i * step, channel: "c", body: `m${i}` }));
    for (const [path, body] of [["begin", { foreignIds: { convex: { 10001: "messages" } }, tables: ["messages"] }], ["batch", { table: "messages", docs }], ["finish", {}]] as const) {
      const r = await SELF.fetch(`http://ember/api/_ember/import/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-secret" }, body: encodeJson({ shard, ...body }) });
      expect(r.status).toBe(200);
    }
    setEmberConfig(config);
    await runInDurableObject(shardStub(shard), (i) => void ((i as unknown as { engine: { compactFormat: unknown } }).engine.compactFormat = undefined));
    await alarmUntil(shardStub(shard), () => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT 1 FROM _ember_indexes").toArray().length === 0));
    const c = await connect(shard);
    const was = await hello(c);
    let closed: number | undefined;
    c.ws.addEventListener("close", (e) => void (closed = e.code));
    c.send({ t: "sub", qid: "l", fn: "messages:list", args: { channel: "c" } });
    const before = await c.waitFor<any>(is("snap", (m) => m.qid === "l"));
    expect((await admin({ shard, action: "start", tables: ["messages"] })).body.value).toMatchObject({ working: true, tables: [{ format: "classic", state: "queued" }] });
    await alarmUntil(shardStub(shard), async () => !(await admin({ shard, action: "plan", tables: ["messages"] })).body.value.working);
    expect((await admin({ shard, action: "plan", tables: ["messages"] })).body.value).toMatchObject({ tables: [{ format: 4, state: "current" }] });
    if (!step) await vi.waitFor(() => expect(closed).toBe(1012), SOON);
    const d = await connect(shard);
    const now = await hello(d);
    expect(now.epoch === was.epoch).toBe(!!step);
    // As a client that comes back does: with the version that it has, of the epoch that it knew.
    d.send({ t: "sub", qid: "l", fn: "messages:list", args: { channel: "c" }, resume: { version: before.v ?? before.version, epoch: was.epoch, ...(before.ik ? { ik: before.ik } : {}) } });
    const got = await d.waitFor<any>((m) => (m as { qid?: string }).qid === "l");
    const rows = (await api("query", { fn: "messages:list", args: { channel: "c" }, shard })).body.value as Array<{ _creationTime: number }>;
    expect([rows.length, new Set(rows.map((x) => x._creationTime)).size]).toEqual([12, 12]);
    if (!step) expect([got.t, got.value]).toEqual(["snap", rows]);
    else expect([closed, before.value]).toEqual([undefined, rows]);
    // A write reaches the one that is there, with a list that is the shard's.
    const live = step ? c : d;
    const n = live.frames.length;
    await send(shard, "after");
    await live.waitFor((m) => live.frames.indexOf(m) >= n && JSON.stringify(m).includes("after"));
    c.close();
    d.close();
    // And it is stored: a restarted object does not take up a version of before.
    await evictDurableObject(shardStub(shard));
    const later = await connect(shard);
    expect((await hello(later)).epoch).toBe(now.epoch);
    later.close();
  }
});

it("the endpoint refuses what it cannot read, and stops an upgrade", async () => {
  const shard = `up:${crypto.randomUUID()}`;
  await send(shard, "one");
  expect((await admin({ shard, action: "go" })).status).toBe(400);
  expect((await admin({ shard, action: "start", tables: [] })).status).toBe(400);
  expect((await admin({ shard, action: "start", tables: ["nothing"] })).body.error).toMatchObject({ message: expect.stringContaining('no table "nothing"') });
  // A new shard has nothing to upgrade.
  expect((await admin({ shard, action: "start", tables: ["messages"] })).body.value).toMatchObject({ working: false, tables: [{ state: "current", format: 4 }] });
  expect((await admin({ shard, action: "stop" })).body.value.working).toBe(false);
});

it("what ends an upgrade leaves nothing in the shard, also one that had failed", async () => {
  for (const how of ["stop", "begin", "load"]) {
    const shard = `up:${crypto.randomUUID()}`;
    setEmberConfig({ ...config, compactFormat: 3 });
    for (let i = 0; i < 5; i++) await send(shard, `m${i}`);
    setEmberConfig(config);
    await runInDurableObject(shardStub(shard), (i) => void ((i as unknown as { engine: { compactFormat: unknown } }).engine.compactFormat = undefined));
    await admin({ shard, action: "start", tables: ["messages"] });
    const left = () => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND (name GLOB '_ember_up_*' OR name GLOB '_ember_old_*')").toArray().length);
    await alarmUntil(shardStub(shard), async () => (await left()) > 0);
    // As after a step that threw: the copy is there, and the alarm has nothing to do.
    await runInDurableObject(shardStub(shard), (i) => (i as unknown as { engine: { upgrade: { fail(note: string): void } } }).engine.upgrade.fail("no"));
    await alarmUntil(shardStub(shard), async () => !(await admin({ shard, action: "plan" })).body.value.working);
    expect(await left()).toBe(1);
    if (how === "stop") expect((await admin({ shard, action: "stop" })).body.value).toMatchObject({ working: true });
    else if (how === "begin") expect(await shardStub(shard).importBegin(shard, { tables: ["messages"], blobs: true })).toMatchObject({ ok: true });
    else expect(await shardStub(shard).importLoad(shard, { plan: "p", number: 1, tables: [{ table: "messages", docs: [] }], blobs: true })).toMatchObject({ ok: true });
    await alarmUntil(shardStub(shard), async () => (await left()) === 0);
    expect([how, await left()]).toEqual([how, 0]);
  }
});

it("a mutation writes as many rows while its table is copied as before, and a poll does not count the other tables", async () => {
  await runInDurableObject(shardStub(`f4-up-${crypto.randomUUID()}`), (_i, state) => {
    let t: any = defineTable({ org: v.string(), a: v.number(), b: v.string(), c: v.optional(v.number()) });
    for (let i = 0; i < 14; i++) t = t.index(`i${i}`, i % 2 ? ["org", "a"] : ["a", "b"]);
    for (let i = 0; i < 4; i++) t = t.index(`s${i}`, ["c", ...["a", "b", "org"].slice(0, i)], { sparse: true });
    const schema = defineSchema({ tables: { t, other: defineTable({ x: v.string() }).index("by_x", ["x"]) } });
    const driver = new DoSqlDriver(state.storage);
    const open = (compactFormat?: 3) => {
      const engine = createEngine({ schema, driver, functions: {}, shardName: () => "org:a", limits: { rowsWritten: 300 }, ...(compactFormat ? { compactFormat } : {}) });
      engine.migrate();
      return engine;
    };
    const run = (e: ReturnType<typeof open>, f: (db: any) => unknown) => e.runMutation(mutationGeneric({ handler: (ctx) => f(ctx.db) }) as any, {}).value as any;
    // 20 documents of 15 rows, and an index in the patch moves 7 keys or all 14.
    const insert = (n: number) => (db: any) => Array.from({ length: n }, (_, i) => db.insert("t", { org: "a", a: i, b: "x" }));
    const patch = (ids: string[], x: number) => (db: any) => ids.forEach((id) => db.patch(id, { a: x, b: "y" }));
    const old = open(3);
    const ids = run(old, insert(20)) as string[];
    expect(() => run(old, insert(21))).toThrow(/Too many rows written/);
    const most = (e: ReturnType<typeof open>, x: number) => {
      for (let n = ids.length; n > 0; n--) try { run(e, patch(ids.slice(0, n), x)); return n; } catch (err) { if (!/Too many rows/.test(String(err))) throw err; }
      return 0;
    };
    const patched = most(old, 1);
    expect(patched).toBeGreaterThan(5);
    for (let i = 0; i < 13; i++) run(old, insert(20));
    const e = open();
    e.upgrade.queue(["t"]);
    // (Begun, and every row copied: a trigger writes nothing for one that is not.)
    for (const phase of ["queued", "copy"]) expect(e.upgrade.step({ limit: 1000 })).toMatchObject({ phase, done: false });
    // Also for an object that starts in the middle.
    for (const x of [e, open()]) {
      run(x, insert(20));
      // Out of the sparse indexes: a row for the table, and one more for each of them in the copy.
      const all = (run(x, (db) => db.query("t").collect().map((d: { _id: string }) => d._id)) as string[]).slice(0, 300);
      expect(all).toHaveLength(300);
      for (let n = 0; n < all.length; n += 20) run(x, (db) => all.slice(n, n + 20).forEach((id) => db.patch(id, { c: 1 })));
      run(x, (db) => all.forEach((id) => db.patch(id, { c: undefined })));
      expect(most(x, 2)).toBeGreaterThanOrEqual(patched);
    }
    while (!e.upgrade.step({ limit: 1000 }).done);
    // And no more than before once it is over.
    expect(() => run(e, insert(21))).toThrow(/limit 300/);
    run(old, (db) => { for (let i = 0; i < 100; i++) db.insert("other", { x: "x" }); });
    const read = (f: () => unknown) => { const was = driver.rowsRead; f(); return driver.rowsRead - was; };
    expect(read(() => e.upgrade.plan()) - read(() => e.upgrade.plan(["t"]))).toBeGreaterThanOrEqual(100);
  });
});

// What node:sqlite does not have: a limit of 100 columns, of the depth of an expression and of the parameters of a statement.
it("a table with all of its 100 columns, a search index and text of every kind", async () => {
  const fields = Object.fromEntries(Array.from({ length: 62 }, (_, i) => [`f${i}`, i % 2 ? v.number() : v.string()]));
  let t: any = defineTable({ org: v.string(), ...fields }).shard("org", "org" as never);
  for (let i = 0; i < 30; i++) t = t.index(`i${i}`, i % 3 ? ["org", `f${i}`] : [`f${i}`, "org"]);
  t = t.searchIndex("search", { searchField: "f0" });
  const doc = (n: number) => ({ org: "a", ...Object.fromEntries(Array.from({ length: 62 }, (_, i) => [`f${i}`, i % 2 ? n : ["word", "a\0b", "\ud800", "é"][(n + i) % 4]])) });
  await runInDurableObject(shardStub(`f4-up-${crypto.randomUUID()}`), (_i, state) => {
    const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { t } });
    const open = (compactFormat?: 3) => {
      const engine = createEngine({ schema, driver: new DoSqlDriver(state.storage), functions: {}, shardName: () => "org:a", ...(compactFormat ? { compactFormat } : {}) });
      engine.migrate();
      return engine;
    };
    const read = (e: ReturnType<typeof open>, f: (db: any) => unknown) => e.runQuery(queryGeneric({ handler: (ctx) => f(ctx.db) }) as any).value;
    const all = (e: ReturnType<typeof open>) => [
      ...Array.from({ length: 30 }, (_, i) => read(e, (db) => db.query("t").withIndex(`i${i}`).collect().map((d: { _id: string }) => d._id))),
      read(e, (db) => db.query("t").withSearchIndex("search", (q: any) => q.search("f0", "word")).collect().length),
      read(e, (db) => db.query("t").collect()),
    ];
    const old = open(3);
    const put = (e: ReturnType<typeof open>, n: number) => e.runMutation(mutationGeneric({ handler: (ctx) => void (ctx.db as any).insert("t", doc(n)) }) as any, {});
    for (let n = 0; n < 12; n++) put(old, n);
    const found = all(old).at(-2);
    const e = open();
    const count = () => Number(state.storage.sql.exec("SELECT count(*) AS n FROM pragma_table_xinfo('t')").one().n);
    expect(count()).toBe(97);
    e.upgrade.queue();
    for (let k = 0; !e.upgrade.step({ limit: 5 }).done; k++) {
      if (k === 2) put(e, 12);
      expect(k).toBeLessThan(200);
    }
    expect([e.upgrade.plan()[0]!.format, e.upgrade.plan()[0]!.without, count()]).toEqual([4, "org", 98]);
    // The same as a table that was of the format from the start, in every order.
    const reference = all(open());
    expect(reference.at(-1)).toHaveLength(13);
    for (let i = 0; i < 30; i++) expect(new Set(reference[i] as string[]).size, `i${i}`).toBe(13);
    // (The row that was put in the middle has the word, too.)
    expect(reference.at(-2)).toBe((found as number) + 1);
  });
});
