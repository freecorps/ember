// `ember import` admin endpoints (admin-api.ts, contracts.md "Importing from Convex") in workerd: batches with foreign
// ids, the validation report, search after the import, files with their original storage ids (bytes in
// the local R2), the verify hash, and what live subscribers see.
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createEngine, type Engine, defineSchema, defineShard, defineTable, DocSetHash, fileKey, IMPORT_IDLE_MS, makeConvexId, makeId, mutationGeneric, newStorageId, queryGeneric, seededRandom, storageDigestDoc, v } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { setEmberConfig } from "../src/config.ts";
import { forgetVerifiedInIsolate } from "../src/shard.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { runAlarm } from "./alarms.ts";
import { api, connect, hello, shardStub, sleep, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

const rnd = seededRandom(11);
const MESSAGES = 10001;
const PHOTOS = 10002;
const STORAGE = 28;
const foreignIds = { convex: { [MESSAGES]: "messages", [PHOTOS]: "photos" } };

const admin = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`http://ember/api/_ember/import/${path}`, { ...init, headers: { authorization: "Bearer admin-secret", ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}), ...(init.headers as Record<string, string> | undefined) } });
const post = async (path: string, body: unknown) => {
  const r = await admin(path, { method: "POST", body: encodeJson(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("import endpoints", () => {
  it("batches keep ids and _creationTime, report invalid documents, and search follows", async () => {
    const shard = "global:import-a";
    expect((await post("batch", { shard, table: "messages", docs: [] })).status).toBe(200);
    const notBegun = await post("batch", { shard, table: "messages", docs: [{ _id: makeConvexId(MESSAGES, rnd), _creationTime: 1, channel: "c", body: "b" }] });
    expect(notBegun.status).toBe(400);
    expect(notBegun.body.error.code).toBe("ImportNotBegun");

    const begun = await post("begin", { shard, foreignIds, tables: ["messages", "photos"] });
    expect(begun.body).toEqual({ ok: true, value: { converted: ["messages", "photos"] } });

    const docs = Array.from({ length: 250 }, (_, i) => ({
      _id: makeConvexId(MESSAGES, rnd),
      _creationTime: 1700697415295.742 + i * 0.001,
      channel: i % 2 ? "odd" : "even",
      body: i === 42 ? "the needle" : `message ${i}`,
      n: BigInt(i) * 10n ** 15n,
      blob: Uint8Array.of(i % 256),
    }));
    const bad = { _id: makeConvexId(MESSAGES, rnd), _creationTime: 5, channel: 7, body: "x" };
    const r = await post("batch", { shard, table: "messages", docs: [...docs, bad] });
    expect(r.status).toBe(200);
    expect(r.body.value.written).toBe(250);
    expect(r.body.value.invalid).toEqual([{ index: 250, id: bad._id, message: expect.stringMatching(/channel/) }]);
    const strict = await post("batch", { shard, table: "messages", docs: [bad], strict: true });
    expect(strict.status).toBe(400);

    const list = await api("query", { fn: "messages:list", args: { channel: "even" }, shard });
    expect(list.body.value).toHaveLength(125);
    expect(decodeJson(JSON.stringify(list.body.value[0]))).toEqual(docs[0]);
    const found = await api("query", { fn: "messages:search", args: { q: "needle" }, shard });
    expect(found.body.value).toEqual(["the needle"]);

    // New documents get Ember ids in the same table.
    const sent = await api("mutation", { fn: "messages:send", args: { channel: "even", body: "native" }, shard });
    expect(sent.body.ok).toBe(true);
    expect((await api("query", { fn: "messages:list", args: { channel: "even" }, shard })).body.value).toHaveLength(126);

    // Deletes (delta mode) and the verify hash, page by page.
    const del = await post("batch", { shard, table: "messages", deletes: [docs[0]!._id] });
    expect(del.body.value.deleted).toBe(1);
    const want = new DocSetHash();
    for (const d of docs.slice(1)) want.add(d);
    const got = new DocSetHash();
    let after = 0;
    for (;;) {
      const page = (await (await admin(`hash?shard=${shard}&table=messages&after=${after}&limit=100`)).json()) as any;
      got.merge(page.value);
      if (page.value.next === null) break;
      after = page.value.next;
    }
    // The native message is in the shard too.
    expect(got.count).toBe(250);
    want.add((await api("query", { fn: "messages:list", args: { channel: "even" }, shard })).body.value.find((m: any) => m.body === "native"));
    expect(got.sum).toBe(want.sum);
    const fin = await post("finish", { shard });
    expect(fin.body.value).toEqual({ staged: [], refcounts: null });
  });

  it("a `begin` whose transaction fails after it changed the storage leaves the object as the shard is: what is written next is found", async () => {
    const shard = `global:import-back-${crypto.randomUUID()}`;
    const send = async (body: string) => (await api("mutation", { fn: "messages:send", args: { channel: "c", body }, shard })).body.value as string;
    const ids = [await send("one")];
    await runInDurableObject(shardStub(shard), (i) => void vi.spyOn((i as unknown as { gidx: { carry(): void } }).gidx, "carry").mockImplementationOnce(() => { throw new Error("no room"); }));
    const failed = await post("begin", { shard, foreignIds, tables: ["messages"] });
    expect([failed.status === 200, failed.body.error?.message]).toEqual([false, expect.stringContaining("no room")]);
    ids.push(await send("two"));
    const read = () => runInDurableObject(shardStub(shard), (i) => ids.map((id) => ((i as unknown as { engine: Engine }).engine.runQuery(queryGeneric({ handler: (ctx) => ctx.db.get(id as never) }) as never).value as { body: string } | null)?.body));
    expect(await read()).toEqual(["one", "two"]);
    expect((await post("begin", { shard, foreignIds, tables: ["messages"] })).body.value).toEqual({ converted: ["messages"] });
    ids.push(await send("three"));
    expect(await read()).toEqual(["one", "two", "three"]);
  });

  it("tables of 100 columns, the limit of a Durable Object: one with a shard key keeps it in its index keys, and one with no room is refused by name", async () => {
    await runInDurableObject(shardStub(`import-wide-${crypto.randomUUID()}`), (_i, state) => {
      const make = (fields: number, own: boolean) => {
        let t: any = defineTable({ s: v.string(), ...Object.fromEntries(Array.from({ length: fields - 1 }, (_, i) => [`f${i}`, v.optional(v.number())])) });
        if (own) t = t.shard("org", "s");
        for (let i = 0; i < 32; i++) t = t.index(`by_${i}`, ["s", `f${i}`]);
        return t;
      };
      const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { room: make(63, true), full: make(64, false) } });
      const engine = createEngine({ schema, functions: {}, driver: new DoSqlDriver(state.storage), shardName: () => "org:a" });
      engine.migrate();
      const columns = (t: string) => state.storage.sql.exec(`SELECT count(*) AS n FROM pragma_table_xinfo('${t}')`).one().n;
      expect([columns("room"), columns("full")]).toEqual([100, 100]);
      expect(engine.importer.begin({ tables: ["room"] })).toEqual({ converted: ["room"] });
      expect(columns("room")).toBe(100);
      expect(() => engine.importer.begin({ tables: ["full"] })).toThrow(/full cannot take imported documents: it has no column left/);
    });
  });

  it("live subscribers are reset: new epoch and sockets closed (1012)", async () => {
    const shard = "global:import-b";
    await api("mutation", { fn: "messages:send", args: { channel: "c", body: "before" }, shard });
    const before = await shardStub(shard).inspect();
    const c = await connect(shard);
    await hello(c);
    const closed = new Promise<number>((res) => c.ws.addEventListener("close", (e) => res(e.code)));
    await post("begin", { shard, foreignIds, tables: ["messages"] });
    expect(await closed).toBe(1012);
    expect((await shardStub(shard).inspect()).epoch).not.toBe(before.epoch);
    // The table was written again, for imported documents: rows kept.
    const list = await api("query", { fn: "messages:list", args: { channel: "c" }, shard });
    expect(list.body.value.map((m: { body: string }) => m.body)).toEqual(["before"]);
  });

  it("a request of a plan: several tables at once; repeated, late, closed or replaced it writes nothing and resets nobody (#223)", async () => {
    const shard = `global:import-load-${crypto.randomUUID()}`;
    await api("mutation", { fn: "messages:send", args: { channel: "c", body: "mine" }, shard });
    const message = (body: string, x: object = {}) => ({ _id: makeConvexId(MESSAGES, rnd), _creationTime: 1700697415295.742, channel: "c", body, n: 2n ** 60n, blob: Uint8Array.of(1), ...x });
    const bodies = async () => (await api("query", { fn: "messages:list", args: { channel: "c" }, shard })).body.value.map((m: { body: string }) => m.body).sort();
    const load = (number: number, docs: unknown[], o: object = {}) => post("load", { shard, plan: "p1", number, blobs: true, foreignIds, tables: [{ table: "photos", docs: [] }, { table: "messages", docs }], ...o });
    const [one, bad] = [message("one"), message("bad", { channel: 7 })];

    const strict = await load(1, [one, bad], { strict: true });
    expect([strict.status, strict.body.error.code, await bodies()]).toEqual([400, "ValidationError", ["mine"]]);
    const epoch = async () => (await shardStub(shard).inspect()).epoch;
    const was = await epoch();
    const first = await load(1, [one, bad]);
    expect(first).toEqual({ status: 200, body: { ok: true, value: { state: "applied", tables: [{ table: "photos", written: 0, invalid: [] }, { table: "messages", written: 1, invalid: [{ index: 1, id: bad._id, message: expect.stringMatching(/channel/) }] }] } } });
    const now = await epoch();
    expect([now === was, await bodies()]).toEqual([false, ["mine", "one"]]);
    // What waits for the import's end waits; what only repeats does not count as a call of it.
    await evictDurableObject(shardStub(shard));
    const c = await connect(shard);
    await hello(c);
    let closed = 0;
    c.ws.addEventListener("close", () => void closed++);
    expect(await load(1, [message("other")])).toEqual(first);
    expect((await load(2, [], { close: true })).body.value).toEqual({ state: "closed" });
    expect((await load(2, [message("late")])).body.value).toEqual({ state: "closed" });
    expect((await load(1, [message("late")])).body.value).toEqual({ state: "late" });
    expect((await load(1, [], { close: true })).body.value).toEqual({ state: "late" });
    expect([closed, await epoch(), await bodies()]).toEqual([0, now, ["mine", "one"]]);
    // The next plan, and then one of the old.
    expect((await load(1, [message("two")], { plan: "p2", replaces: ["p1"] })).body.value.state).toBe("applied");
    const refused = await load(3, [message("late")]);
    expect([refused.status, refused.body.error.code]).toEqual([409, "ImportReplaced"]);
    expect(await bodies()).toEqual(["mine", "one", "two"]);
    c.ws.close();
    expect((await load(1, [], { plan: "p4", replaces: ["p2"], close: true })).body.value).toEqual({ state: "closed" });
    expect((await load(2, [message("late")], { plan: "p2" })).body.error.code).toBe("ImportReplaced");

    for (const [body, status, code] of [[{ plan: "p 1" }, 400, "ValidationError"], [{ tables: "messages" }, 400, "ValidationError"], [{ tables: [{ table: "nothing", docs: [] }] }, 400, "ValidationError"], [{ foreignIds: { convex: { [MESSAGES]: "photos" } } }, 409, "ImportConflict"]] as const) {
      const r = await load(1, [], { plan: "p3", ...body });
      expect([body, r.status, r.body.error.code]).toEqual([body, status, code]);
    }
    expect((await post("finish", { shard })).body.value).toMatchObject({ moved: 1 });

    const [want, got] = [new DocSetHash(), new Map<string, DocSetHash>()];
    for (const m of (await api("query", { fn: "messages:list", args: { channel: "c" }, shard })).body.value) want.add(m);
    let after: string | null = null;
    do {
      const page: any = (await (await admin(`hash?shard=${shard}&tables=photos,messages,_storage&limit=1${after === null ? "" : `&after=${after}`}`)).json()) as any;
      for (const t of page.value.tables) got.set(t.table, got.get(t.table) ?? new DocSetHash()), got.get(t.table)!.merge(t);
      after = page.value.next;
    } while (after !== null);
    expect([...got].map(([t, h]) => [t, h.count])).toEqual([["photos", 0], ["messages", 3], ["_storage", 0]]);
    expect((await admin(`hash?shard=${shard}&tables=messages&after=photos:0`)).status).toBe(400);
    expect((await admin(`hash?shard=${shard}&tables=messages,messages`)).status).toBe(400);
  });

  it.each(["begin", "load"])("a table whose documents move to a time of their own: the aggregate that reads it is filled again, with no restart (%s)", async (how) => {
    const shard = `global:import-moves-${crypto.randomUUID()}`;
    const { crons: _c, triggers: _t, ...base } = config;
    const app = { ...base, schema: defineSchema({ tables: { docs: defineTable({ n: v.number() }).aggregate("last", { by: ["n"], count: true, max: ["_creationTime"] } as never) } }), functions: {} };
    const staged = async () => (await shardStub(shard).status(shard)).staged;
    try {
      setEmberConfig({ ...app, compactFormat: 3 } as never);
      expect((await post("begin", { shard, tables: ["docs"] })).body.ok).toBe(true);
      expect((await post("batch", { shard, table: "docs", docs: [1, 2, 3].map((n) => ({ _id: makeId("docs", n, rnd), _creationTime: 1_700_000_000_000, n: 1 })) })).body.value.written).toBe(3);
      expect((await post("finish", { shard })).body.value.staged).toHaveLength(1);
      await vi.waitFor(async () => expect(await staged()).toEqual([]), SOON);
      setEmberConfig(app as never);
      await evictDurableObject(shardStub(shard));
      const r = await (how === "begin" ? post("begin", { shard, tables: ["docs"] }) : post("load", { shard, plan: "p", number: 1, tables: [{ table: "docs", docs: [] }] }));
      expect(r.body.ok).toBe(true);
      await vi.waitFor(async () => expect(await staged()).toEqual([]), SOON);
      const sql = (q: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec(q).toArray());
      expect(await sql("SELECT count(DISTINCT _creationTime) AS n FROM docs")).toEqual([{ n: 3 }]);
    } finally {
      setEmberConfig(config);
    }
  });

  it("files: one that only a table out of the schema names outlives an import and the GC, and is there when the table comes back (#533)", async () => {
    const shard = "global:import-kept";
    const other = defineTable({ f: v.optional(v.file()) });
    const both = defineSchema({ tables: { docs: defineTable({ file: v.file() }), other } });
    const deploy = async (schema: unknown, running = true) => {
      const { crons: _c, triggers: _t, ...base } = config;
      setEmberConfig({ ...base, schema, functions: {} } as never);
      if (running) await evictDurableObject(shardStub(shard));
    };
    const files = () => runInDurableObject(shardStub(shard), (_i, st) => st.storage.sql.exec("SELECT id, refcount, state FROM _files ORDER BY id").toArray());
    const put = async (text: string) => {
      const data = new TextEncoder().encode(text);
      const sha256 = hex(await crypto.subtle.digest("SHA-256", data));
      await admin(`blob?shard=${shard}&sha256=${sha256}`, { method: "PUT", body: data, headers: { "content-length": String(data.length) } });
      return { id: makeConvexId(STORAGE, rnd), sha256, size: data.length, contentType: null, createdAt: 1 };
    };
    try {
      await deploy(both, false);
      const [kept, dropped] = [await put("kept"), await put("dropped")];
      expect((await post("begin", { shard, tables: ["docs", "other"] })).body.ok).toBe(true);
      await post("files", { shard, rows: [kept, dropped] });
      const [doc, row] = [{ _id: makeId("docs", 1, rnd), _creationTime: 1, file: kept.id }, { _id: makeId("other", 1, rnd), _creationTime: 1, f: dropped.id }];
      expect((await post("batch", { shard, table: "docs", docs: [doc] })).body.value.written).toBe(1);
      expect((await post("batch", { shard, table: "other", docs: [row] })).body.value.written).toBe(1);
      expect((await post("finish", { shard })).body.value.refcounts).toBe(2);

      // A deploy without `docs`, whose rows stay; then an import into `other`, which lets go of its own file.
      await deploy(defineSchema({ tables: { other } }));
      expect((await post("begin", { shard, tables: ["other"] })).body.ok).toBe(true);
      const { f: _f, ...bare } = row;
      expect((await post("batch", { shard, table: "other", docs: [bare] })).body.value.written).toBe(1);
      expect((await post("finish", { shard })).body.ok).toBe(true);
      await sleep(1_100); // past `gcGraceMs`
      // The GC took the file that nothing names, and only it.
      await expect.poll(async () => (await runAlarm(shardStub(shard)), env.EMBER_FILES.head(fileKey(shard, dropped.sha256))), { timeout: 10_000, interval: 200 }).toBeNull();
      expect(await (await env.EMBER_FILES.get(fileKey(shard, kept.sha256)))?.text()).toBe("kept");
      expect(await files()).toEqual([{ id: kept.id, refcount: 1, state: "ready" }]);

      await deploy(both);
      const want = new DocSetHash();
      want.add(doc);
      expect(((await (await admin(`hash?shard=${shard}&table=docs`)).json()) as any).value).toMatchObject({ count: 1, sum: want.sum });
      expect(await files()).toEqual([{ id: kept.id, refcount: 1, state: "ready" }]);
    } finally {
      setEmberConfig(config);
    }
  });

  it("a .shard() table takes the rows of its own shard only, from a mutation and from an import (#214)", async () => {
    const shard = "org:acme";
    const { crons: _c, triggers: _t, ...base } = config;
    const notes = defineTable({ org: v.string(), text: v.string() }).shard("org", "org");
    const add = mutationGeneric({ args: { org: v.string() }, handler: (ctx, { org }) => void ctx.db.insert("notes" as never, { org, text: "t" } as never) });
    setEmberConfig({ ...base, schema: defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes } }), functions: { "notes:add": add } } as never);
    try {
      const send = async (org: string, to: string) => (await api("mutation", { fn: "notes:add", args: { org }, shard: to })).body;
      expect(await send("acme", shard)).toMatchObject({ ok: true });
      expect((await send("globex", shard)).error).toMatchObject({ code: "WrongShard", data: { table: "notes", field: "org", expected: "org:globex", shard } });
      expect((await send("acme", "user:acme")).error).toMatchObject({ code: "WrongShard", data: { expected: "org:acme", shard: "user:acme" } });

      await post("begin", { shard, tables: ["notes"] });
      const row = (org: string) => ({ _id: makeId("notes", 1, rnd), _creationTime: 1, org, text: "imported" });
      const docs = [row("acme"), row("globex")];
      expect((await post("batch", { shard, table: "notes", docs })).body.value).toMatchObject({ written: 1, invalid: [{ index: 1, id: docs[1]!._id, message: expect.stringContaining("belongs in org:globex, not in org:acme") }] });
      expect(await runInDurableObject(shardStub(shard), (_i, st) => st.storage.sql.exec(`SELECT "org", count(*) AS n FROM "notes" GROUP BY 1`).toArray())).toEqual([{ org: "acme", n: 2 }]);
    } finally {
      setEmberConfig(config);
    }
  });

  it("files: bytes at the content-addressed key, rows with the original storage id, refcounts recounted", async () => {
    const shard = "global:import-c";
    const data = new TextEncoder().encode("imported bytes");
    const sha = hex(await crypto.subtle.digest("SHA-256", data));
    const wrong = await admin(`blob?shard=${shard}&sha256=${"0".repeat(64)}`, { method: "PUT", body: data, headers: { "content-length": String(data.length) } });
    expect(wrong.status).toBe(400);
    const put = await admin(`blob?shard=${shard}&sha256=${sha}&contentType=text/plain`, { method: "PUT", body: data, headers: { "content-length": String(data.length) } });
    expect(((await put.json()) as any).value).toMatchObject({ key: fileKey(shard, sha), exists: false });
    const again = await admin(`blob?shard=${shard}&sha256=${sha}`, { method: "PUT", body: data, headers: { "content-length": String(data.length) } });
    expect(((await again.json()) as any).value.exists).toBe(true);
    expect(await (await env.EMBER_FILES.get(fileKey(shard, sha)))!.text()).toBe("imported bytes");

    const storageId = makeConvexId(STORAGE, rnd);
    const unreferenced = makeConvexId(STORAGE, rnd);
    await post("begin", { shard, foreignIds, tables: ["photos"] });
    const rows = [
      { id: storageId, sha256: sha, size: data.length, contentType: "text/plain", createdAt: 1700697415295.742 },
      { id: unreferenced, sha256: sha, size: data.length, contentType: null, createdAt: 1 },
    ];
    expect((await post("files", { shard, rows })).body.value).toEqual({ written: 2 });
    const photo = { _id: makeConvexId(PHOTOS, rnd), _creationTime: 1700000000000.5, title: "p", file: storageId, thumbs: [storageId] };
    expect((await post("batch", { shard, table: "photos", docs: [photo] })).body.value.written).toBe(1);
    const fin = await post("finish", { shard });
    expect(fin.body.value.refcounts).toBe(1);
    const meta = await api("query", { fn: "files:meta", args: { id: storageId }, shard });
    expect(meta.body.value).toMatchObject({ storageId, sha256: sha, size: data.length, contentType: "text/plain", state: "ready" });
    // The app's own download path serves the imported bytes.
    const url = await api("query", { fn: "files:url", args: { id: photo._id }, shard });
    const dl = await SELF.fetch(url.body.value.startsWith("http") ? url.body.value : `http://ember${url.body.value}`);
    expect(await dl.text()).toBe("imported bytes");
    // The GC keeps the unreferenced import (zero_since NULL) and the referenced one.
    await runAlarm(shardStub(shard));
    expect((await api("query", { fn: "files:meta", args: { id: unreferenced }, shard })).body.value).toMatchObject({ state: "ready" });
    // `_storage` hash.
    const h = new DocSetHash();
    for (const r of rows) h.add(storageDigestDoc(r));
    const page = (await (await admin(`hash?shard=${shard}&table=_storage`)).json()) as any;
    expect(page.value).toEqual({ count: 2, sum: h.sum, next: null });
    // `ember export` reads the same shard back: meta (map, pinned tables, counts) and pages as stored.
    const described = (await (await admin(`meta?shard=${shard}`)).json()) as any;
    expect(described.value).toMatchObject({ foreignIds, classicTables: [], files: 2 });
    expect(described.value.tables).toEqual(expect.arrayContaining([{ name: "photos", rows: 1 }]));
    const exp = decodeJson(await (await admin(`export?shard=${shard}&table=photos`)).text()) as any;
    // `refs`: the files that the documents name, once each.
    expect(exp.value).toEqual({ docs: [photo], refs: [storageId], next: null });
    const files = (await (await admin(`export?shard=${shard}&table=_storage`)).json()) as any;
    expect(files.value.docs.map((r: any) => r.id).sort()).toEqual([storageId, unreferenced].sort());
  });

  it("a table number that already names another table is a conflict (409)", async () => {
    const shard = "global:import-d";
    await post("begin", { shard, foreignIds, tables: ["messages"] });
    const conflict = await post("begin", { shard, foreignIds: { convex: { [MESSAGES]: "photos" } }, tables: [] });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("ImportConflict");
  });
});

describe("while an import is open (contracts.md \"Files\", \"While an import is open\")", () => {
  /** A file in R2 and two imported documents that name it; the import is not finished. */
  const opened = async (shard: string) => {
    const data = new TextEncoder().encode(`bytes of ${shard}`);
    const sha256 = hex(await crypto.subtle.digest("SHA-256", data));
    const key = fileKey(shard, sha256);
    await env.EMBER_FILES.put(key, data, { sha256 });
    const file = newStorageId(Date.now());
    const docs = [makeConvexId(PHOTOS, rnd), makeConvexId(PHOTOS, rnd)].map((_id) => ({ _id, _creationTime: 5, title: "t", file }));
    expect((await post("begin", { shard, foreignIds, tables: ["photos"] })).status).toBe(200);
    expect((await post("files", { shard, rows: [{ id: file, sha256, size: data.length, contentType: "text/plain", createdAt: 5 }] })).status).toBe(200);
    expect((await post("batch", { shard, table: "photos", docs })).body.value.written).toBe(2);
    return { file, docs, there: async () => (await env.EMBER_FILES.head(key)) !== null };
  };
  /** The alarm after every grace: a whole turn that begins now. (A delete has one run at once.) */
  const muchLater = (shard: string) =>
    runInDurableObject(shardStub(shard), async (i, s) => {
      s.storage.sql.exec("UPDATE _files SET zero_since = 1 WHERE zero_since > 1");
      await (i as unknown as { alarm(): Promise<void> }).alarm();
    });
  const openImport = (shard: string) => runInDurableObject(shardStub(shard), async (i) => (await (i as unknown as { inspect(): Promise<{ openImport: { since: number; last: number; settlesAt: number | null } | null }> }).inspect()).openImport);
  const counts = (shard: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT refcount FROM _files").toArray().map((r) => Number(r.refcount)));

  it("the app deletes one of the documents that name a file: the file stays, before and after the end", async () => {
    const shard = "global:import-open-remove";
    const { docs, there } = await opened(shard);
    expect((await api("mutation", { fn: "files:remove", args: { id: docs[0]!._id }, shard })).body.ok).toBe(true);
    await muchLater(shard);
    expect(await there()).toBe(true);
    expect((await post("finish", { shard })).body.value.missingFiles).toBeUndefined();
    await muchLater(shard);
    expect([await there(), await counts(shard), await openImport(shard)]).toEqual([true, [1], null]);
  });

  it("a delete of a file that they name is refused, and one that nobody names goes", async () => {
    const shard = "global:import-open-delete";
    const { file, docs, there } = await opened(shard);
    const del = async () => (await api("mutation", { fn: "files:deleteFile", args: { id: file }, shard })).body;
    expect((await del()).error).toMatchObject({ code: "FileInUse" });
    await muchLater(shard);
    expect(await there()).toBe(true);
    for (const d of docs) await api("mutation", { fn: "files:remove", args: { id: d._id }, shard });
    expect((await del()).ok).toBe(true);
    await muchLater(shard);
    // The turn that took it may be the one that the delete armed: its answer from R2 comes when it comes.
    await expect.poll(there, SOON).toBe(false);
  });

  it("a batch alone, whose documents name a file, has the alarm know its end", async () => {
    const shard = "global:import-open-batch";
    await post("begin", { shard, foreignIds, tables: ["photos"] });
    const alarm = () => runInDurableObject(shardStub(shard), (_i, s) => s.storage.getAlarm());
    await runInDurableObject(shardStub(shard), (_i, s) => s.storage.deleteAlarm());
    await evictDurableObject(shardStub(shard));
    expect(await alarm()).toBeNull();
    await post("batch", { shard, table: "photos", docs: [{ _id: makeConvexId(PHOTOS, rnd), _creationTime: 5, title: "t", file: newStorageId(5) }] });
    expect(await alarm()).toBeLessThanOrEqual((await openImport(shard))!.settlesAt!);
  });

  it("one request with two tables that name files, and one with documents and deletes, too, though the clock goes on between them", async () => {
    const { crons: _c, triggers: _t, ...base } = config;
    const file = { file: v.file() };
    try {
      setEmberConfig({ ...base, schema: defineSchema({ tables: { a: defineTable(file), b: defineTable(file) } }), functions: {} } as never);
      const doc = (t: string) => ({ _id: makeId(t, 5, rnd), _creationTime: 5, file: newStorageId(5) });
      for (const how of ["load", "batch"]) {
        const shard = `global:import-open-${how}-${crypto.randomUUID()}`;
        const old = doc("a");
        await post("begin", { shard, tables: ["a", "b"] });
        await post("batch", { shard, table: "a", docs: [old] });
        await post("finish", { shard });
        await runInDurableObject(shardStub(shard), (_i, s) => s.storage.deleteAlarm());
        await evictDurableObject(shardStub(shard));
        const alarm = await runInDurableObject(shardStub(shard), async (i, s) => {
          let at = Date.now();
          const clock = vi.spyOn(Date, "now").mockImplementation(() => (at += 5));
          try {
            const r = how === "load" ? await i.importLoad(shard, { plan: "p", number: 1, tables: [{ table: "a", docs: [doc("a")] }, { table: "b", docs: [doc("b")] }], blobs: true }) : await i.importBatch(shard, { table: "a", docs: [doc("a")], deletes: [old._id] });
            expect(r).toMatchObject({ ok: true });
          } finally {
            clock.mockRestore();
          }
          return s.storage.getAlarm();
        });
        const open = (await openImport(shard))!;
        expect([how, open.last > open.since, alarm !== null && alarm <= open.settlesAt!]).toEqual([how, true, true]);
      }
    } finally {
      setEmberConfig(config);
    }
  });

  /** As 0.11.2 leaves a shard in which it began an import: it wrote the tables down, and not that it is open. */
  const byOlder = async (shard: string) => {
    await runInDurableObject(shardStub(shard), (_i, s) => {
      s.storage.sql.exec("DELETE FROM _ember_meta WHERE key = 'import_open'");
      s.storage.sql.exec(`UPDATE _ember_meta SET value = '["_files","photos"]' WHERE key = 'import_touched'`);
      s.storage.sql.exec("UPDATE _files SET zero_since = 1");
    });
    await evictDurableObject(shardStub(shard));
  };

  it.each(["a new isolate", "the same isolate"])("an import that 0.11.2 left open: the alarm that wakes the shard, before any call, deletes nothing (%s)", async (where) => {
    const shard = `global:import-open-older-${where.length}`;
    const { there } = await opened(shard);
    await byOlder(shard);
    if (where === "a new isolate") forgetVerifiedInIsolate(shardStub(shard).id.toString());
    await muchLater(shard);
    expect([await there(), await openImport(shard)]).toEqual([true, expect.objectContaining({ older: true })]);
    expect((await post("finish", { shard })).body.value.missingFiles).toBeUndefined();
    await muchLater(shard);
    expect([await there(), await counts(shard)]).toEqual([true, [2]]);
  });

  it("the same, and the first call is the clean-up of stuck uploads: it asks the documents", async () => {
    const shard = "global:import-open-older-stuck";
    const { file } = await opened(shard);
    await runInDurableObject(shardStub(shard), (_i, s) => void s.storage.sql.exec("UPDATE _files SET state = 'failed'"));
    await byOlder(shard);
    expect(await shardStub(shard).fileStuckCollect(shard, [file], { graceMs: 0 })).toMatchObject({ ok: true, value: { queued: [], refused: [{ id: file, reason: "referenced" }] } });
  });

  it.each([
    ["a batch of a table that was not begun", "ImportNotBegun", (shard: string) => post("batch", { shard, table: "messages", docs: [{ _id: makeConvexId(MESSAGES, rnd), _creationTime: 1, channel: "c", body: "b" }] }).then((r) => r.body.error.code)],
    ["a begin with another table for a number", "ImportConflict", (shard: string) => post("begin", { shard, foreignIds: { convex: { [MESSAGES]: "photos" } }, tables: [] }).then((r) => r.body.error.code)],
    [
      "a job whose commit fails",
      "refused",
      (shard: string) =>
        runInDurableObject(shardStub(shard), (i) => {
          const { committing, driver, engine } = i as unknown as { committing(fn: () => void): void; driver: { transaction(fn: () => void): void }; engine: { runMutationBatch(items: object[]): unknown } };
          try {
            committing.call(i, () => driver.transaction(() => {
              engine.runMutationBatch([{ name: "files:remove", args: { id: makeConvexId(PHOTOS, rnd) }, ctx: { identity: null } }]);
              throw new Error("refused");
            }));
          } catch (e) {
            return (e as Error).message;
          }
        }),
    ],
  ] as const)("the same, and the first call fails (%s): the delete after it asks the documents all the same", async (what, code, first) => {
    const shard = `global:import-open-older-fails-${what.length}`;
    const { file, there } = await opened(shard);
    await byOlder(shard);
    expect(await first(shard)).toBe(code);
    expect((await api("mutation", { fn: "files:deleteFile", args: { id: file }, shard })).body.error).toMatchObject({ code: "FileInUse" });
    await muchLater(shard);
    expect(await there()).toBe(true);
  });

  it("a shard without one asks once, and no alarm or `inspect` after it", async () => {
    const shard = "global:import-open-none";
    await post("begin", { shard, foreignIds, tables: ["photos"] });
    const asked = await runInDurableObject(shardStub(shard), async (i) => {
      const { driver, alarm, inspect } = i as unknown as { driver: { exec(sql: string, ...p: unknown[]): unknown }; alarm(): Promise<void>; inspect(): Promise<unknown> };
      await alarm.call(i);
      const exec = driver.exec;
      const sql: string[] = [];
      driver.exec = function (s, ...p) {
        sql.push([s, ...p].join(" "));
        return exec.call(this, s, ...p);
      };
      try {
        await alarm.call(i);
        await inspect.call(i);
      } finally {
        driver.exec = exec;
      }
      return [sql.length > 0, sql.filter((s) => s.includes("import_open"))];
    });
    expect(asked).toEqual([true, []]);
  });

  it("nobody finishes it: `inspect` says so, and an hour after its last call the alarm counts and says it", async () => {
    const shard = "global:import-open-stopped";
    const { there } = await opened(shard);
    const open = (await openImport(shard))!;
    expect(open.settlesAt).toBe(open.last + IMPORT_IDLE_MS);
    // The alarm knows the time without another write.
    expect(await runInDurableObject(shardStub(shard), (_i, s) => s.storage.getAlarm())).toBeLessThanOrEqual(open.settlesAt!);
    await runInDurableObject(shardStub(shard), (_i, s) => void s.storage.sql.exec("UPDATE _ember_meta SET value = ? WHERE key = 'import_open'", JSON.stringify({ since: 1, last: 1 })));
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      await runAlarm(shardStub(shard));
    } finally {
      console.warn = warn;
    }
    expect(warned.filter((w) => w.includes("was not finished"))).toEqual([expect.stringContaining(`${shard}: an import that began 1970-01-01`)]);
    expect([await openImport(shard), await counts(shard), await there()]).toEqual([null, [2], true]);
  });

  it("the count kills the shard: that it began is durable before it runs, and the next alarm does not begin it again", async () => {
    const shard = "global:import-open-kills";
    const { there } = await opened(shard);
    let begun = 0;
    const dies = runInDurableObject(shardStub(shard), async (i, s) => {
      s.storage.sql.exec("UPDATE _ember_meta SET value = ? WHERE key = 'import_open'", JSON.stringify({ since: 1, last: 1 }));
      const { importer } = (i as unknown as { engine: { importer: { settle(o: object): unknown } } }).engine;
      importer.settle = () => {
        begun++;
        s.abort("test: the isolate died in the count");
        throw new Error("test: the isolate died in the count");
      };
      await (i as unknown as { alarm(): Promise<void> }).alarm();
    });
    await expect(dies).rejects.toThrow();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await muchLater(shard);
    error.mockRestore();
    expect(begun).toBe(1);
    expect([await openImport(shard), await counts(shard), await there()]).toEqual([{ since: 1, last: 1, tooLarge: true, settlesAt: null }, [0], true]);
  });

  it("the count did not end: the next alarm does not begin it again, says so once, and only `finish` ends the import", async () => {
    const shard = "global:import-open-killed";
    const { there } = await opened(shard);
    await runInDurableObject(shardStub(shard), (_i, s) => void s.storage.sql.exec("UPDATE _ember_meta SET value = ? WHERE key = 'import_open'", JSON.stringify({ since: 1, last: 1, counting: true })));
    const said: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      for (let i = 0; i < 2; i++) await muchLater(shard);
    } finally {
      console.error = error;
    }
    expect(said.filter((x) => x.includes(shard))).toEqual([expect.stringMatching(/to count the references to files here did not end .*: until the import is run to its end/)]);
    expect([await openImport(shard), await counts(shard), await there()]).toEqual([{ since: 1, last: 1, tooLarge: true, settlesAt: null }, [0], true]);
    await post("finish", { shard });
    expect([await openImport(shard), await counts(shard)]).toEqual([null, [2]]);
  });
});
