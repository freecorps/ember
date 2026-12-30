// PR 5b (v0.10): ctx.storage in memory, measure / lastStats, close / dispose, advance syncing replicas between jobs,
// and convexTest forwarding app / triggers / replicas / limits.
import { describe, expect, it, vi } from "vitest";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { MemoryBucket, serveStorage } from "../src/storage.ts";
import {
  actionGeneric as action,
  anyApi,
  componentBuilders,
  defineApp,
  defineComponent,
  defineSchema,
  defineShard,
  defineTable,
  defineTriggers,
  defineTxnState,
  FileStore,
  httpAction,
  httpRouter,
  internalMutationGeneric as internalMutation,
  jobFailedArgs,
  moduleEnv,
  mutationGeneric as mutation,
  queryGeneric as query,
  syncValue,
  unsafeRef,
  v,
  type ApiFromModules,
  type FileMetadata,
} from "@freecorps/ember-server";
import { STORED_FILE_POLICY } from "@freecorps/ember-server";
import { emberTest } from "../src/index.ts";
import { convexTest } from "../src/convex-test.ts";

const sha256 = async (s: string) => {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** Waits (real time) until `cond` holds: a condition, not a fixed sleep, so a slow runner only takes longer. */
const until = async (cond: () => boolean, what: string, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};

it("a file that nothing references goes once a job is a day later than it, and not before", async () => {
  const fns = {
    save: action({ handler: async (ctx) => ctx.storage.store("draft") }),
    later: mutation({ args: { ms: v.number() }, handler: (ctx, { ms }) => void ctx.scheduler.runAfter(ms, unsafeRef<"mutation">("fns:nothing")) }),
    nothing: mutation({ handler: () => {} }),
  };
  const api = anyApi as unknown as ApiFromModules<{ fns: typeof fns }>;
  const t = emberTest({ schema: defineSchema({}), modules: { fns } });
  const id = await t.action(api.fns.save);
  const left = async (ms: number) => {
    await t.mutation(api.fns.later, { ms });
    await t.finishScheduled();
    return (await t.run((ctx) => ctx.storage.getMetadata(id))) !== null;
  };
  expect([await left(3_600_000), await left(24 * 3_600_000)]).toEqual([true, false]);
});

it("a function that returns nothing answers null, to the test and to an action", async () => {
  const nothing = () => {};
  const fns = {
    q: query({ handler: nothing }),
    m: mutation({ handler: nothing }),
    a: action({ handler: async () => {} }),
    all: action({ handler: async (ctx) => [await ctx.runQuery(unsafeRef<"query">("fns:q")), await ctx.runMutation(unsafeRef<"mutation">("fns:m")), await ctx.runAction(unsafeRef<"action">("fns:a"))] }),
  };
  const api = anyApi as unknown as ApiFromModules<{ fns: typeof fns }>;
  const t = emberTest({ schema: defineSchema({}), modules: { fns } });
  const got: null[] = [await t.query(api.fns.q), await t.mutation(api.fns.m), await t.action(api.fns.a)];
  expect([got, await t.action(api.fns.all)]).toEqual([[null, null, null], [null, null, null]]);
});

/** `[offset, length]` and what `read` answers; the same list as in packages/runtime/test/files.test.ts. */
const PARTS: Array<[number[], string]> = [
  [[0, 11], "hello parts"], [[6, 5], "parts"], [[10, 1], "s"], [[3, 0], ""], [[11, 0], ""],
  [[6, 6], "ValidationError"], [[12, 0], "ValidationError"], [[-1, 2], "ValidationError"], [[0, -1], "ValidationError"], [[0.5, 1], "ValidationError"], [[0, 2 ** 53], "ValidationError"],
];

describe("ctx.storage in actions and HTTP actions", () => {
  const schema = defineSchema({
    shards: { org: defineShard({ key: v.string() }) },
    tables: { docs: defineTable({ name: v.string(), file: v.file() }) },
  });
  const files = {
    store: action({
      args: { text: v.string(), contentType: v.optional(v.string()) },
      handler: async (ctx, { text, contentType }): Promise<string> => ctx.storage.store(text, contentType ? { contentType } : {}),
    }),
    storeBlob: action({ args: {}, handler: async (ctx): Promise<string> => ctx.storage.store(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" })) }),
    // A small Buffer lives in Node's shared pool (byteOffset > 0): stored, then changed by the caller.
    storeBuffer: action({
      args: {},
      handler: async (ctx) => {
        const buf = Buffer.from("hello world").subarray(0, 5);
        const id = await ctx.storage.store(buf);
        buf[0] = 0x4a;
        const f = (await ctx.storage.get(id))!;
        const bytes = await f.arrayBuffer();
        return { text: new TextDecoder().decode(bytes), byteLength: bytes.byteLength, pooled: buf.buffer.byteLength > 5 };
      },
    }),
    read: action({
      args: { id: v.string() },
      handler: async (ctx, { id }) => {
        const f = await ctx.storage.get(id);
        return f ? { text: new TextDecoder().decode(await f.arrayBuffer()), size: f.size, sha256: f.sha256, contentType: f.contentType } : null;
      },
    }),
    parts: action({
      args: { id: v.string(), reads: v.array(v.array(v.number())), remove: v.boolean() },
      handler: async (ctx, { id, reads, remove }) => {
        const f = await ctx.storage.open(id);
        if (!f) return null;
        const { read, ...about } = f;
        const got: string[] = [];
        for (const [offset, length] of reads) got.push(await read(offset!, length!).then((b) => new TextDecoder().decode(b), (e: { code?: string }) => e.code ?? String(e)));
        if (remove) {
          await ctx.storage.delete(id);
          got.push(await read(0, 1).then((b) => `${b.length} byte`, (e: { code?: string; message: string }) => `${e.code}: ${e.message}`));
        }
        return { about, got };
      },
    }),
    meta: action({ args: { id: v.string() }, handler: async (ctx, { id }): Promise<FileMetadata | null> => ctx.storage.getMetadata(id) }),
    url: action({ args: { id: v.string(), download: v.optional(v.string()) }, handler: async (ctx, { id, download }) => ctx.storage.getUrl(id, download ? { download } : {}) }),
    remove: action({ args: { id: v.string() }, handler: async (ctx, { id }) => ctx.storage.delete(id) }),
    upload: action({ args: { size: v.number() }, handler: async (ctx, { size }) => ctx.storage.generateUploadUrl({ contentType: "text/plain", size }) }),
    uploadHashed: action({
      args: { size: v.number(), sha256: v.string() },
      handler: async (ctx, { size, sha256 }) => ctx.storage.generateUploadUrl({ contentType: "text/plain", size, sha256 }),
    }),
    drop: mutation({ args: { id: v.string(), sha256: v.string() }, handler: (ctx, { id, sha256 }) => (ctx.storage.delete(id), ctx.storage.stored(sha256)) }),
    left: mutation({ args: { sha256: v.string() }, handler: (ctx, { sha256 }) => ctx.storage.stored(sha256) }),
    ticket: mutation({ args: { sha256: v.string() }, handler: (ctx, { sha256 }) => ctx.storage.generateUploadUrl({ sha256 }).storageId }),
    uploadBare: action({ handler: async (ctx) => ctx.storage.generateUploadUrl() }),
    attach: mutation({ args: { name: v.string(), file: v.file() }, handler: (ctx, a) => ctx.db.insert("docs", a) }),
    /** The mutation side sees the same `_files`. */
    metaInQuery: query({ args: { id: v.file() }, handler: (ctx, { id }) => ctx.storage.getMetadata(id) }),
  };
  const api = anyApi as unknown as ApiFromModules<{ files: typeof files }>;

  it("fetch: an explicit router with no routes answers 404; no router at all is a setup error", async () => {
    using empty = emberTest({ schema, modules: { files }, http: httpRouter() });
    expect((await empty.fetch("/missing")).status).toBe(404);
    using none = emberTest({ schema, modules: { files } });
    await expect(none.fetch("/missing")).rejects.toThrow(/http router/);
  });

  it("fetch: a route added to the router after emberTest() matches (routes are read at each request)", async () => {
    const http = httpRouter();
    using t = emberTest({ schema, modules: { files }, http });
    expect((await t.fetch("/late")).status).toBe(404);
    http.route({ path: "/late", method: "GET", handler: httpAction(async () => new Response("late")) });
    const res = await t.fetch("/late");
    expect([res.status, await res.text()]).toEqual([200, "late"]);
  });

  it("a Buffer is copied: changing it after store() leaves the file, and the file reads back as exactly its bytes", async () => {
    using t = emberTest({ schema, modules: { files } });
    expect(await t.action(api.files.storeBuffer, {})).toEqual({ text: "hello", byteLength: 5, pooled: true });
  });

  it("store / get / getMetadata / delete with the runtime's metadata (sha256 hex, size, contentType, dedup)", async () => {
    using t = emberTest({ schema, modules: { files } });
    const id = await t.action(api.files.store, { text: "hello", contentType: "text/plain" });
    const meta = await t.action(api.files.meta, { id });
    expect(meta).toMatchObject({ _id: id, storageId: id, sha256: await sha256("hello"), size: 5, contentType: "text/plain", state: "ready", _creationTime: t.now() });
    expect(await t.query(api.files.metaInQuery, { id: id as never })).toEqual(meta);
    expect(await t.action(api.files.read, { id })).toEqual({ text: "hello", size: 5, sha256: await sha256("hello"), contentType: "text/plain" });
    // Content-addressed per shard: the same bytes are the same file.
    expect(await t.action(api.files.store, { text: "hello" })).toBe(id);
    // Another shard has its own files.
    const other = await t.action(api.files.store, { text: "hello" }, { shard: "org:a" });
    expect(other).not.toBe(id);
    expect(await t.action(api.files.meta, { id: other }, { shard: "org:a" })).toMatchObject({ sha256: await sha256("hello") });
    expect(await t.action(api.files.meta, { id: other })).toBeNull();
    // A Blob's type is its contentType; without one, get() says application/octet-stream as R2 would.
    const blob = await t.action(api.files.storeBlob, {});
    expect(await t.action(api.files.meta, { id: blob })).toMatchObject({ size: 3, contentType: "image/png" });
    const raw = await t.action(api.files.store, { text: "raw" });
    expect((await t.action(api.files.meta, { id: raw }))?.contentType).toBeNull();
    expect((await t.action(api.files.read, { id: raw }))?.contentType).toBe("application/octet-stream");

    // A referenced file cannot be deleted; an unreferenced one is gone for get/getMetadata.
    const doc = await t.mutation(api.files.attach, { name: "a", file: id as never });
    await expect(t.action(api.files.remove, { id })).rejects.toMatchObject({ code: "FileInUse" });
    await t.run((ctx) => ctx.db.delete(doc));
    await t.action(api.files.remove, { id });
    expect(await t.action(api.files.meta, { id })).toBeNull();
    expect(await t.action(api.files.read, { id })).toBeNull();
    expect(await t.action(api.files.meta, { id: "nope" })).toBeNull();
  });

  it("deleteInUse allow: a file that a document names goes, as the app says", async () => {
    using t = emberTest({ schema, modules: { files }, app: defineApp({ storage: { fileIds: "unique", deleteInUse: "allow" } }) });
    const id = await t.action(api.files.store, { text: "hello" });
    const doc = await t.mutation(api.files.attach, { name: "a", file: id as never });
    await t.action(api.files.remove, { id });
    expect([await t.action(api.files.meta, { id }), await t.action(api.files.read, { id })]).toEqual([null, null]);
    await expect(t.action(api.files.remove, { id })).rejects.toMatchObject({ code: "FileNotFound" });
    await t.run((ctx) => ctx.db.patch(doc, { name: "b" }));
    await t.run((ctx) => ctx.db.delete(doc));
  });

  it("a file that a mutation deletes is gone with its object once the mutation is over, as by the shard's alarm", async () => {
    const t = emberTest({ schema, modules: { files } });
    const id = await t.action(api.files.store, { text: "bytes" });
    const sha256 = (await t.action(api.files.meta, { id }))!.sha256!;
    expect(await t.mutation(api.files.left, { sha256 })).toBe("kept");
    expect(await t.mutation(api.files.drop, { id, sha256 })).toBe("deleted");
    expect(await t.mutation(api.files.left, { sha256 })).toBeNull();
  });

  it.each(["emberTest", "convexTest"])("open: parts of a file, with the runtime's answers (%s)", async (harness) => {
    using t = harness === "emberTest" ? emberTest({ schema, modules: { files } }) : convexTest(schema, { files });
    const text = "hello parts";
    const id = await t.action(api.files.store, { text, contentType: "text/plain" });
    const reads = PARTS.map(([p]) => p);
    const about = { storageId: id, size: 11, sha256: await sha256(text), contentType: "text/plain" };
    const got = PARTS.map(([, answer]) => answer);
    expect(await t.action(api.files.parts, { id, reads, remove: false })).toEqual({ about, got });
    expect(await t.action(api.files.parts, { id, reads: [], remove: true })).toEqual({ about, got: [expect.stringMatching(/^FileChanged: File \S+ was deleted or replaced after ctx\.storage\.open/)] });
    expect(await t.action(api.files.parts, { id, reads, remove: false })).toBeNull();
    const raw = await t.action(api.files.store, { text: "raw" });
    expect(await t.action(api.files.parts, { id: raw, reads: [], remove: false })).toMatchObject({ about: { contentType: "application/octet-stream" } });
  });

  it("advance runs the file GC: a stored file nothing references goes after the grace period, a referenced one stays", async () => {
    using t = emberTest({ schema, modules: { files } });
    const kept = await t.action(api.files.store, { text: "kept" });
    const lost = await t.action(api.files.store, { text: "lost" });
    await t.mutation(api.files.attach, { name: "k", file: kept as never });
    await t.advance(23 * 3600_000);
    expect(await t.action(api.files.meta, { id: lost })).not.toBeNull();
    await t.advance(2 * 3600_000);
    expect(await t.action(api.files.meta, { id: lost })).toBeNull();
    expect(await t.action(api.files.read, { id: kept })).toMatchObject({ text: "kept" });
  });

  it("the same bytes again: an id for each where the app says so, in mutations too, and never the type of another file", async () => {
    for (const fileIds of ["unique", "shared"] as const) {
      using t = emberTest({ schema, modules: { files }, app: defineApp({ storage: { fileIds, knownUploads: "skip" } }) });
      const first = await t.action(api.files.store, { text: "same", contentType: "image/png" });
      const { sha256 } = (await t.action(api.files.meta, { id: first }))!;
      const ids = [await t.action(api.files.store, { text: "same" }), await t.mutation(api.files.ticket, { sha256: sha256! })];
      expect(new Set([first, ...ids]).size).toBe(fileIds === "unique" ? 3 : 1);
      for (const id of ids) expect(await t.action(api.files.meta, { id })).toMatchObject({ state: "ready", contentType: fileIds === "unique" ? "application/octet-stream" : "image/png" });
    }
  });

  it("the confirmation of a file whose object is gone says so, as the runtime's", async () => {
    const driver = createNodeSqliteDriver();
    FileStore.ensureTable(driver);
    const row = FileStore.ofDriver(driver, { shard: () => "s" }).register({ sha256: await sha256("ok"), size: 2, contentType: null, etag: null }, 1);
    const bucket = new MemoryBucket();
    const confirm = async () => {
      const url = new URL("http://test/api/storage/confirm");
      const r = await serveStorage(new Request(url, { method: "POST", body: JSON.stringify({ shard: "s", storageId: row.id, token: row.token }) }), url, { bucket, byHash: false, driverOf: () => driver, now: () => 1, collect() {} });
      return [r!.status, ((await r!.json()) as { error?: { code: string } }).error?.code];
    };
    expect(await confirm()).toEqual([409, "object_lost"]);
    bucket.objects.set(row.key, { bytes: new TextEncoder().encode("ok"), contentType: "text/plain" });
    expect(await confirm()).toEqual([200, undefined]);
    driver.close();
  });

  it("a ticket for bytes that are there asks for them all the same, and the upload is a file of its own", async () => {
    using t = emberTest({ schema, modules: { files } });
    const first = await t.action(api.files.store, { text: "ok" });
    const ticket = await t.action(api.files.uploadHashed, { size: 2, sha256: await sha256("ok") });
    expect(ticket).not.toHaveProperty("exists");
    const confirm = () => t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: ticket.shard, storageId: ticket.storageId, token: ticket.token }) });
    // Nobody has sent them yet: that they are there is no answer.
    expect([(await confirm()).status, (await t.action(api.files.meta, { id: ticket.storageId }))?.state]).toEqual([409, "pending"]);
    expect((await t.fetch(ticket.url!, { method: "PUT", body: "ok", headers: ticket.headers! })).status).toBe(200);
    expect((await confirm()).status).toBe(200);
    expect(ticket.storageId).not.toBe(first);
    for (const id of [first, ticket.storageId]) expect(await t.action(api.files.read, { id })).toMatchObject({ text: "ok" });
  });

  it("a test that starts at 0: a stored file is there until it is deleted", async () => {
    using t = emberTest({ schema, modules: { files }, now: 0 });
    const id = await t.action(api.files.store, { text: "early" });
    await t.advance(1000);
    expect(await t.action(api.files.store, { text: "early" })).toBe(id);
  });

  it("the file GC leaves what no document names where the app keeps it, and takes what was deleted", async () => {
    using t = emberTest({ schema, modules: { files }, app: defineApp({ storage: { unreferenced: "keep" } }) });
    const [kept, gone] = [await t.action(api.files.store, { text: "kept" }), await t.action(api.files.store, { text: "gone" })];
    await t.advance(40 * 24 * 3600_000);
    await t.action(api.files.remove, { id: gone });
    await t.advance(1);
    expect(await t.action(api.files.read, { id: kept })).toMatchObject({ text: "kept" });
    expect(await t.action(api.files.meta, { id: gone })).toBeNull();
  });

  it("getUrl gives a signed URL that t.fetch serves, until it expires", async () => {
    using t = emberTest({ schema, modules: { files } });
    const id = await t.action(api.files.store, { text: "body", contentType: "text/markdown" });
    const url = (await t.action(api.files.url, { id }))!;
    expect(url).toMatch(/^http:\/\/ember\.test\/api\/storage\/get\?/);
    const res = await t.fetch(url);
    expect(res.status).toBe(200);
    // As the runtime serves it: the type is the uploader's, so what is not on the list of shown types is a download.
    expect(Object.fromEntries(res.headers)).toMatchObject({ "content-type": "text/markdown", "content-disposition": "attachment", ...STORED_FILE_POLICY });
    expect(await res.text()).toBe("body");
    const dl = await t.fetch((await t.action(api.files.url, { id, download: "notes.md" }))!);
    expect(dl.headers.get("content-disposition")).toContain("notes.md");
    const refused = await t.fetch(url.replace(/sig=[^&]+/, "sig=00"));
    expect(refused.status).toBe(403);
    expect(Object.fromEntries(refused.headers)).toMatchObject(STORED_FILE_POLICY);
    const text = await t.action(api.files.store, { text: "shown", contentType: "text/plain" });
    expect((await t.fetch((await t.action(api.files.url, { id: text }))!)).headers.get("content-disposition")).toBeNull();
    await t.advance(8 * 24 * 3600_000);
    expect((await t.fetch(url)).status).toBe(403);
  });

  it("generateUploadUrl tickets upload through t.fetch (PUT + confirm), and the file becomes ready", async () => {
    using t = emberTest({ schema, modules: { files } });
    const ticket = await t.action(api.files.upload, { size: 2 });
    expect(await t.action(api.files.meta, { id: ticket.storageId })).toMatchObject({ state: "pending", size: 2, sha256: null });
    expect((await t.fetch(ticket.url!, { method: "PUT", body: "abc", headers: ticket.headers! })).status).toBe(400); // wrong size
    expect((await t.fetch(ticket.url!, { method: "PUT", body: "ok", headers: ticket.headers! })).status).toBe(200);
    const confirmed = await t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: ticket.shard, storageId: ticket.storageId, token: ticket.token }) });
    expect(await confirmed.json()).toMatchObject({ ok: true, file: { storageId: ticket.storageId, state: "ready", sha256: await sha256("ok"), size: 2, contentType: "text/plain" } });
    expect(await t.action(api.files.read, { id: ticket.storageId })).toMatchObject({ text: "ok", contentType: "text/plain" });
    expect((await t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: ticket.shard, storageId: ticket.storageId, token: "bad" }) })).status).toBe(404);
  });

  it("a PUT whose body does not match the declared sha256 is refused and leaves the shared object alone", async () => {
    using t = emberTest({ schema, modules: { files } });
    const declared = await sha256("ok");
    const ticket = () => t.action(api.files.uploadHashed, { size: 2, sha256: declared });
    const put = (tk: Awaited<ReturnType<typeof ticket>>, body: string) => t.fetch(tk.url!, { method: "PUT", body, headers: tk.headers! });
    const confirm = (tk: Awaited<ReturnType<typeof ticket>>) => t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: tk.shard, storageId: tk.storageId, token: tk.token }) });
    const first = await ticket();
    const second = await ticket();
    expect((await put(first, "ok")).status).toBe(200);
    expect((await confirm(first)).status).toBe(200);
    // Same length, other bytes, through the second ticket (same content-addressed key).
    const bad = await put(second, "no");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: "checksum_mismatch" } });
    expect(await t.action(api.files.read, { id: first.storageId })).toMatchObject({ text: "ok" });
    expect(await t.action(api.files.meta, { id: second.storageId })).toMatchObject({ state: "pending" });
    // The right bytes still go through the second ticket.
    expect((await put(second, "ok")).status).toBe(200);
    expect((await confirm(second)).status).toBe(200);
    expect(await t.action(api.files.read, { id: first.storageId })).toMatchObject({ text: "ok" });
  });

  it("an upload that was not sent is not taken for the object that another file uses, whatever size it declares", async () => {
    using t = emberTest({ schema, modules: { files } });
    const declared = async (size: number) => {
      const tk = await t.action(api.files.uploadHashed, { size, sha256: await sha256("ok") });
      return { tk, confirm: () => t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: tk.shard, storageId: tk.storageId, token: tk.token }) }) };
    };
    const other = await declared(3);
    const id = await t.action(api.files.store, { text: "ok" });
    const answer = await other.confirm();
    expect([answer.status, await answer.json()]).toMatchObject([409, { error: { code: "not_uploaded" } }]);
    expect(await t.action(api.files.meta, { id: other.tk.storageId })).toMatchObject({ state: "pending" });
    expect(await t.action(api.files.read, { id })).toMatchObject({ text: "ok" });
    await t.action(api.files.remove, { id });
    expect(await t.action(api.files.read, { id })).toBeNull();
  });

  it("two uploads of the same bytes each have the type that they were sent with", async () => {
    using t = emberTest({ schema, modules: { files } });
    const types = [];
    for (const type of ["image/png", "text/plain"]) {
      const tk = await t.action(api.files.uploadBare, {});
      expect((await t.fetch(tk.url!, { method: "PUT", body: "same", headers: { "content-type": type } })).status).toBe(200);
      expect((await t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: tk.shard, storageId: tk.storageId, token: tk.token }) })).status).toBe(200);
      types.push((await t.action(api.files.meta, { id: tk.storageId }))?.contentType, (await t.action(api.files.read, { id: tk.storageId }))?.contentType);
    }
    expect(types).toEqual(["image/png", "image/png", "text/plain", "text/plain"]);
  });

  it("HTTP actions get ctx.storage too", async () => {
    const http = httpRouter();
    http.route({
      path: "/upload",
      method: "POST",
      handler: httpAction(async (ctx, req) => {
        const id = await ctx.storage.store(await req.blob(), { contentType: req.headers.get("content-type") ?? "application/octet-stream" });
        return Response.json({ id, url: await ctx.storage.getUrl(id) });
      }),
    });
    using t = emberTest({ schema, modules: { files }, http });
    const res = await t.fetch("/upload", { method: "POST", body: "from http", headers: { "content-type": "text/plain" } });
    const { id, url } = (await res.json()) as { id: string; url: string };
    expect(await t.action(api.files.meta, { id })).toMatchObject({ size: 9, contentType: "text/plain" });
    expect(await (await t.fetch(url)).text()).toBe("from http");
  });
});

describe("measure / lastStats", () => {
  const schema = defineSchema({ tables: { items: defineTable({ n: v.number() }).index("by_n", ["n"]) } });
  const items = {
    seed: mutation({ args: { count: v.number() }, handler: (ctx, { count }) => void Array.from({ length: count }, (_, n) => ctx.db.insert("items", { n })) }),
    all: query({ handler: (ctx) => ctx.db.query("items").collect().length }),
    one: query({ args: { n: v.number() }, handler: (ctx, { n }) => ctx.db.query("items").withIndex("by_n", (q) => q.eq("n", n)).first()?.n ?? null }),
    both: action({
      handler: async (ctx): Promise<number> => {
        await ctx.runMutation(unsafeRef<"mutation">("items:seed"), { count: 2 });
        return (await ctx.runQuery(unsafeRef<"query">("items:all"))) as number;
      },
    }),
    later: mutation({ handler: (ctx) => void ctx.scheduler.runAfter(10, unsafeRef<"mutation">("items:seed"), { count: 3 }) }),
    /** Schedules a job at once and waits (real time) until it ran, then returns. */
    waitsForJob: action({
      handler: async (ctx): Promise<void> => {
        const id = await ctx.scheduler.runAfter(0, unsafeRef<"mutation">("items:seed"), { count: 3 });
        const deadline = Date.now() + 5_000;
        while ((await ctx.scheduler.get(id))?.state.kind !== "success") {
          if (Date.now() > deadline) throw new Error("job did not run");
          await new Promise((r) => setTimeout(r, 2));
        }
      },
    }),
  };
  const api = anyApi as unknown as ApiFromModules<{ items: typeof items }>;

  it("reports the engine's counters of the last call, and sums them over measure(fn)", async () => {
    using t = emberTest({ schema, modules: { items } });
    expect(t.lastStats()).toBeNull();
    await t.mutation(api.items.seed, { count: 10 });
    expect(t.lastStats()).toMatchObject({ rowsWritten: 10, documentsRead: 0 });
    expect(await t.query(api.items.all, {})).toBe(10);
    expect(t.lastStats()).toEqual({ rowsRead: 10, rowsWritten: 0, documentsRead: 10 });
    await t.query(api.items.one, { n: 3 });
    const indexed = t.lastStats()!;
    expect(indexed.documentsRead).toBe(1);
    expect(indexed.rowsRead).toBeLessThan(10);

    const { value, stats } = await t.measure(async () => {
      await t.query(api.items.all, {});
      return t.query(api.items.all, {});
    });
    expect(value).toBe(10);
    expect(stats).toEqual({ rowsRead: 20, rowsWritten: 0, documentsRead: 20 });

    // An action: its nested calls, summed.
    expect(await t.action(api.items.both, {})).toBe(12);
    expect(t.lastStats()).toMatchObject({ rowsWritten: 2, documentsRead: 12 });
    // Scheduled jobs count as calls of their own, and inside measure.
    await t.mutation(api.items.later, {});
    const m = await t.measure(() => t.finishScheduled());
    expect(m.value).toBe(1);
    expect(m.stats.rowsWritten).toBe(3);
    expect(t.lastStats()?.rowsWritten).toBe(3);
  });

  it("convexTest: a job its (real) timer starts is a call of its own, not part of the call that scheduled it", async () => {
    using c = convexTest(schema, { items });
    await c.mutation(api.items.later, {});
    const base = await c.ember();
    expect(base.lastStats()?.rowsWritten).toBe(0);
    // Its timer (10 ms) has started it once it is gone from scheduled(), however late the runner fires it.
    await until(() => base.scheduled().length === 0, "the job's timer");
    await c.finishInProgressScheduledFunctions();
    expect(base.lastStats()?.rowsWritten).toBe(3);
  });

  it("convexTest: a job that runs while the action that scheduled it still runs stays out of that action's stats", async () => {
    using c = convexTest(schema, { items });
    const base = await c.ember();
    // No measure around: the job is a call of its own; the action itself wrote nothing.
    await c.action(api.items.waitsForJob, {});
    expect(base.lastStats()).toEqual({ rowsRead: 0, rowsWritten: 0, documentsRead: 0 });
    // Inside a measure, the job ran within it, so it counts there (and still not in the action's lastStats).
    const m = await base.measure(() => c.action(api.items.waitsForJob, {}));
    expect(base.lastStats()).toEqual({ rowsRead: 0, rowsWritten: 0, documentsRead: 0 });
    expect(m.stats.rowsWritten).toBe(3);
  });

  it("t.run: a synchronous callback's ctx ends with it, as a mutation's (#518)", async () => {
    const t = emberTest({
      schema: defineSchema({ items: defineTable({ n: v.number() }) }),
      modules: {
        m: {
          late: mutation({
            handler: (async (ctx: any) => {
              await null;
              ctx.db.insert("items", { n: 1 });
            }) as any,
          }),
        },
      },
    });
    await t.run((ctx) => {
      try {
        (ctx as any).runMutation("m:late");
      } catch {
        // refused: it returned a Promise
      }
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(await t.run((ctx) => ctx.db.query("items").collect())).toEqual([]);
  });

  it("t.run: what an async callback writes after its first await counts too (once)", async () => {
    using t = emberTest({ schema, modules: { items } });
    const { stats } = await t.measure(() =>
      t.run(async (ctx) => {
        ctx.db.insert("items", { n: 1 });
        await Promise.resolve();
        ctx.db.insert("items", { n: 2 });
        ctx.db.insert("items", { n: 3 });
      }),
    );
    expect(stats.rowsWritten).toBe(t.lastStats()!.rowsWritten);
    const once = await t.measure(() => t.run((ctx) => void ctx.db.insert("items", { n: 4 })));
    expect(stats.rowsWritten).toBe(3 * once.stats.rowsWritten);
  });

  it("concurrent calls do not mix", async () => {
    using t = emberTest({ schema, modules: { items } });
    await t.mutation(api.items.seed, { count: 5 });
    const [a, b] = await Promise.all([t.measure(() => t.action(api.items.both, {})), t.measure(() => t.query(api.items.one, { n: 1 }))]);
    expect(a.stats.rowsWritten).toBe(2);
    expect(b.stats).toMatchObject({ rowsWritten: 0, documentsRead: 1 });
  });
});

describe("close / dispose", () => {
  const schema = defineSchema({ tables: { log: defineTable({ what: v.string() }) } });
  const log = {
    add: mutation({ args: { what: v.string() }, handler: (ctx, a) => void ctx.scheduler.runAfter(1000, unsafeRef<"mutation">("log:write"), a) }),
    write: internalMutation({ args: { what: v.string() }, handler: (ctx, a) => void ctx.db.insert("log", a) }),
    slow: action({
      handler: async (ctx): Promise<string> => {
        await new Promise((r) => setTimeout(r, 5));
        await ctx.runMutation(unsafeRef<"mutation">("log:write"), { what: "slow" });
        return "done";
      },
    }),
  };
  const api = anyApi as unknown as ApiFromModules<{ log: typeof log }>;

  it("close() frees the databases and pending jobs; later calls throw", async () => {
    // `using` closes it even when an assertion fails first (close() is idempotent).
    using t = emberTest({ schema, modules: { log } });
    await t.mutation(api.log.add, { what: "x" });
    const engine = t.engine();
    expect(t.scheduled()).toHaveLength(1);
    t.close();
    expect(t.scheduled()).toHaveLength(0);
    // The SQLite database behind it is closed.
    expect(() => engine.runMutation(unsafeRef<"mutation">("log:write") as never, { what: "z" })).toThrow(/not open/);
    await expect(t.mutation(api.log.add, { what: "y" })).rejects.toThrow(/closed/);
    expect(() => t.engine()).toThrow(/closed/);
    t.close(); // idempotent
  });

  it("using / await using", async () => {
    let outer: ReturnType<typeof emberTest>;
    {
      using t = emberTest({ schema, modules: { log } });
      outer = t;
      await t.mutation(api.log.add, { what: "x" });
    }
    await expect(outer.mutation(api.log.add, { what: "y" })).rejects.toThrow(/closed/);
    let running: Promise<string>;
    {
      await using t = emberTest({ schema, modules: { log } });
      outer = t;
      running = t.action(api.log.slow, {});
    }
    // await using waited for the action before closing.
    expect(await running).toBe("done");
    expect(() => outer.engine()).toThrow(/closed/);
  });

  it("convexTest: close() closes the harness underneath, and await using waits for scheduled functions in progress", async () => {
    const t = convexTest(schema, { log });
    const base = await t.ember();
    t.close();
    expect(() => base.engine()).toThrow(/closed/);
    await expect(t.mutation(api.log.add, { what: "y" })).rejects.toThrow(/closed/);
    let b: Awaited<ReturnType<typeof t.ember>>;
    {
      await using c = convexTest(schema, { log });
      b = await c.ember();
      await c.mutation(api.log.add, { what: "z" });
    }
    expect(() => b.engine()).toThrow(/closed/);
  });
});

describe("advance syncs .replicated() tables between jobs", () => {
  const schema = defineSchema({
    shards: { org: defineShard({ key: v.string() }) },
    tables: {
      rates: defineTable({ base: v.string(), rate: v.number() }).index("by_base", ["base"]).replicated({ to: ["org"] }),
      seen: defineTable({ rate: v.union(v.number(), v.null()) }),
    },
  });
  const fx = {
    set: mutation({ args: { rate: v.number() }, handler: (ctx, { rate }) => void ctx.db.insert("rates", { base: "USD", rate }) }),
    /** On global:main: writes a rate at +1 s, then (+2 s) runs `look` on org:a. */
    plan: action({
      handler: async (ctx): Promise<void> => {
        await ctx.scheduler.runAfter(1000, unsafeRef<"mutation">("fx:set"), { rate: 7 });
        await ctx.onShard("org:a").scheduler.runAfter(2000, unsafeRef<"mutation">("fx:look"), {});
      },
    }),
    look: mutation({ shard: "org", handler: (ctx) => void ctx.db.insert("seen", { rate: ctx.db.query("rates").withIndex("by_base", (q) => q.eq("base", "USD")).first()?.rate ?? null }) }),
    seen: query({ shard: "org", handler: (ctx) => ctx.db.query("seen").collect().map((s) => s.rate) }),
  };
  const api = anyApi as unknown as ApiFromModules<{ fx: typeof fx }>;

  it("a job on another shard reads what an earlier job of the same advance wrote on global:main", async () => {
    using t = emberTest({ schema, modules: { fx } });
    // org:a exists (and has had its first copy) before the clock moves.
    expect(await t.query(api.fx.seen, {}, { shard: "org:a" })).toEqual([]);
    await t.syncReplicas();
    await t.action(api.fx.plan, {});
    expect(await t.advance(5000)).toBe(2);
    expect(await t.query(api.fx.seen, {}, { shard: "org:a" })).toEqual([7]);
  });
});

describe("what an async t.run writes after its first await reaches the other shards (#656)", () => {
  const schema = defineSchema({
    shards: { gym: defineShard({ key: v.string() }) },
    tables: { prices: defineTable({ plan: v.string(), cents: v.number() }).replicated(), orders: defineTable({ plan: v.string() }) },
  });
  const fx = { set: mutation({ args: { cents: v.number() }, handler: (ctx, { cents }) => { for (const p of ctx.db.query("prices").collect()) ctx.db.patch(p._id, { cents }); } }) };
  const triggers = defineTriggers({ orders: (ctx, c) => void ctx.db.insert("prices", { plan: `of ${String(c.newDoc?.plan)}`, cents: 0 }) });
  const at = (t: ReturnType<typeof emberTest>, shard?: string) => t.run((ctx) => ctx.db.query("prices").collect().map((p) => `${String(p.plan)} ${String(p.cents)}`), shard ? { shard } : undefined);

  it("a row before and after an await, and one of a trigger", async () => {
    using t = emberTest({ schema, modules: { fx }, triggers });
    expect(await at(t, "gym:north")).toEqual([]);
    await t.syncReplicas(); // (its first copy)
    await t.run(async (ctx) => {
      ctx.db.insert("prices", { plan: "monthly", cents: 1 });
      await Promise.resolve();
      ctx.db.insert("prices", { plan: "yearly", cents: 2 });
      await Promise.resolve();
      ctx.db.insert("orders", { plan: "yearly" });
      const gone = ctx.db.insert("prices", { plan: "gone", cents: 3 });
      ctx.db.delete(gone);
    });
    expect(await t.syncReplicas()).toBeGreaterThan(0);
    expect(await at(t, "gym:north")).toEqual(["monthly 1", "yearly 2", "of yearly 0"]);
    expect(await t.syncReplicas()).toBe(0);
  });

  it("one that a mutation wrote too, and one that was written while the callback still runs", async () => {
    using t = emberTest({ schema, modules: { fx } });
    await at(t, "gym:north");
    await t.syncReplicas();
    await t.run(async (ctx) => {
      await Promise.resolve();
      const id = ctx.db.insert("prices", { plan: "monthly", cents: 1 });
      await t.mutation(unsafeRef<"mutation">("fx:set"), { cents: 2 });
      await t.syncReplicas();
      expect(await at(t, "gym:north")).toEqual(["monthly 2"]);
      ctx.db.patch(id, { cents: 3 });
      await t.syncReplicas();
      expect(await at(t, "gym:north")).toEqual(["monthly 3"]);
      await t.mutation(unsafeRef<"mutation">("fx:set"), { cents: 4 });
    });
    await t.syncReplicas();
    expect([await at(t), await at(t, "gym:north")]).toEqual([["monthly 4"], ["monthly 4"]]);
  });

  it("a callback that fails: what it had written stays, and is sent", async () => {
    using t = emberTest({ schema, modules: { fx } });
    await at(t, "gym:north");
    await t.syncReplicas();
    await expect(
      t.run(async (ctx) => {
        await Promise.resolve();
        ctx.db.insert("prices", { plan: "monthly", cents: 1 });
        expect(() => ctx.db.insert("prices", { plan: 1 } as never)).toThrow();
        throw new Error("closed");
      }),
    ).rejects.toThrow("closed");
    await t.syncReplicas();
    expect([await at(t), await at(t, "gym:north")]).toEqual([["monthly 1"], ["monthly 1"]]);
  });
});

describe("convexTest forwards app / triggers / replicas / limits", () => {
  const schema = defineSchema({ tables: { notes: defineTable({ text: v.string() }), log: defineTable({ what: v.string() }) } });
  const counterSchema = defineSchema({ tables: { counters: defineTable({ n: v.number() }) } });
  const cb = componentBuilders<typeof counterSchema, { step: number }>();
  const counter = defineComponent({
    name: "counter",
    schema: counterSchema,
    config: v.object({ step: v.number() }),
    functions: {
      lib: {
        bump: cb.mutation({ args: {}, handler: (ctx) => ctx.db.insert("counters", { n: ctx.component.config.step }) }),
        total: cb.query({ args: {}, handler: (ctx) => ctx.db.query("counters").collect().reduce((s, c) => s + c.n, 0) }),
      },
    },
  });
  const app = defineApp().use(counter, { name: "c", config: { step: 3 } });
  const notes = {
    add: mutation({ args: { text: v.string() }, handler: (ctx, a) => void ctx.db.insert("notes", a) }),
    many: mutation({ args: { n: v.number() }, handler: (ctx, { n }) => void Array.from({ length: n }, () => ctx.db.insert("notes", { text: "x" })) }),
    log: query({ handler: (ctx) => ctx.db.query("log").collect().map((l) => l.what) }),
    bump: mutation({ handler: (ctx) => void ctx.runMutation(unsafeRef<"mutation">("@c/lib:bump")) }),
    total: query({ handler: (ctx) => ctx.runQuery(unsafeRef<"query">("@c/lib:total")) as number }),
    member: query({
      args: { userId: v.string() },
      handler: (ctx, { userId }) => {
        const db = ctx.db as unknown as { query(t: string): { collect(): Array<{ userId: string; role: string }> } };
        return db.query("auth:member").collect().find((m) => m.userId === userId)?.role ?? null;
      },
    }),
  };
  const api = anyApi as unknown as ApiFromModules<{ notes: typeof notes }>;

  it("app composes components", async () => {
    using t = convexTest(schema, { notes }, { app });
    await t.mutation(api.notes.bump, {});
    await t.mutation(api.notes.bump, {});
    expect(await t.query(api.notes.total, {})).toBe(6);
  });

  it("triggers", async () => {
    const triggers = defineTriggers({ notes: (ctx, c) => void ctx.db.insert("log", { what: `${c.operation} ${(c.newDoc as { text: string }).text}` }) });
    using t = convexTest(schema, { notes }, { triggers });
    await t.mutation(api.notes.add, { text: "hi" });
    expect(await t.query(api.notes.log, {})).toEqual(["insert hi"]);
  });

  it("replicas", async () => {
    const replicas = [{ name: "auth:member", source: "auth", idType: "string" as const, fields: [{ name: "userId", type: "string" as const, optional: false }, { name: "role", type: "string" as const, optional: false }], indexes: [] }];
    using t = convexTest(schema, { notes }, { replicas });
    await (await t.ember()).seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "owner" }]);
    expect(await t.query(api.notes.member, { userId: "ana" })).toBe("owner");
  });

  it("defineApp({ limits }) applies to the engine, as in the Worker; an explicit `limits` wins key by key", async () => {
    using t = convexTest(schema, { notes }, { app: defineApp({ limits: { rowsWritten: 5 } }) });
    await t.mutation(api.notes.many, { n: 3 });
    await expect(t.mutation(api.notes.many, { n: 10 })).rejects.toMatchObject({ code: "TooManyWrites" });
    using e = emberTest({ schema, modules: { notes }, app: defineApp({ limits: { rowsWritten: 5 } }), limits: { rowsWritten: 50 } });
    await e.mutation(api.notes.many, { n: 10 });
    await expect(e.mutation(api.notes.many, { n: 60 })).rejects.toMatchObject({ code: "TooManyWrites" });
  });

  it("an `undefined` limit in the test's options keeps the app's value", async () => {
    using e = emberTest({ schema, modules: { notes }, app: defineApp({ limits: { rowsWritten: 5 } }), limits: { rowsWritten: undefined } as never }); // as from JS, or a spread of optional values
    await expect(e.mutation(api.notes.many, { n: 10 })).rejects.toMatchObject({ code: "TooManyWrites" });
  });

  it("limits", async () => {
    using t = convexTest(schema, { notes }, { limits: { rowsWritten: 5 } });
    await t.mutation(api.notes.many, { n: 3 });
    await expect(t.mutation(api.notes.many, { n: 10 })).rejects.toMatchObject({ code: "TooManyWrites" });
  });
});

it("ctx.env is the same object in every action of a harness, as in an isolate", async () => {
  const seen: unknown[] = [];
  const look = action({ args: {}, handler: (ctx) => void seen.push(ctx.env) });
  const modules = { desk: { look, outer: action({ args: {}, handler: (ctx) => ctx.runAction(unsafeRef<"action">("desk:look"), {}) }) } };
  const t = emberTest({ schema: defineSchema({ tables: {} }), modules, env: { SHELF_KEY: "k1" } });
  await t.action(unsafeRef<"action">("desk:look"), {});
  await t.action(unsafeRef<"action">("desk:outer"), {});
  expect(seen).toHaveLength(2);
  expect(seen[1]).toBe(seen[0]);
  expect(seen[0]).toEqual({ SHELF_KEY: "k1" });
  t.close();
});

describe("emberTest({ env }) and the module-level env", () => {
  // The active source after each step (Gitar, Prunae, #471): the most recently opened harness still open, else the
  // source from before the first one (here process.env, where the var is unset).
  const schema = defineSchema({ tables: {} });
  const harness = (value: string) => emberTest({ schema, modules: {}, env: { EMBER_TEST_ONLY_VAR: value } });
  const env = moduleEnv();
  const active = () => env.EMBER_TEST_ONLY_VAR;

  it("closes in order: B, then A", () => {
    const a = harness("a");
    expect(active()).toBe("a");
    const b = harness("b");
    expect(active()).toBe("b");
    // A harness without env leaves the source alone, open or closed.
    emberTest({ schema, modules: {} }).close();
    expect(active()).toBe("b");
    b.close();
    expect(active()).toBe("a");
    a.close();
    expect(active()).toBeUndefined();
  });

  it("closes out of order: A, then B (a closed harness's env never comes back)", () => {
    const a = harness("a");
    const b = harness("b");
    expect(active()).toBe("b");
    a.close();
    expect(active()).toBe("b");
    b.close();
    expect(active()).toBeUndefined();
    // Three, the middle one first.
    const x = harness("x");
    const y = harness("y");
    const z = harness("z");
    y.close();
    expect(active()).toBe("z");
    z.close();
    expect(active()).toBe("x");
    x.close();
    expect(active()).toBeUndefined();
  });

  it("closing twice changes nothing the second time", () => {
    const a = harness("a");
    const b = harness("b");
    b.close();
    expect(active()).toBe("a");
    b.close();
    expect(active()).toBe("a");
    a.close();
    expect(active()).toBeUndefined();
    a.close();
    expect(active()).toBeUndefined();
    // A new harness after a double close still works.
    const c = harness("c");
    expect(active()).toBe("c");
    c.close();
    expect(active()).toBeUndefined();
  });

  it("[Symbol.dispose] (using) closes it as close() does", () => {
    const outer = harness("outer");
    {
      using inner = harness("inner");
      expect(active()).toBe("inner");
      void inner;
    }
    expect(active()).toBe("outer");
    outer[Symbol.dispose]();
    expect(active()).toBeUndefined();
    outer.close();
    expect(active()).toBeUndefined();
  });
});

describe("transaction state (defineTxnState)", () => {
  it("is flushed by mutations, t.run and each write of an async t.run", async () => {
    const schema = defineSchema({ tables: { books: defineTable({ title: v.string() }), index: defineTable({ titles: v.string() }) } });
    const added = defineTxnState("added", { create: () => [] as string[], flush: (ctx, xs) => void ctx.db.insert("index", { titles: xs.join() }) });
    const triggers = defineTriggers({ books: (ctx, c) => void ctx.txn.get(added).push(String(c.newDoc?.title)) });
    const add = mutation({ args: { titles: v.array(v.string()) }, handler: (ctx, { titles }) => { for (const title of titles) ctx.db.insert("books", { title }); } });
    const t = emberTest({ schema, modules: { books: { add } }, triggers });
    const index = () => t.run((ctx) => ctx.db.query("index").collect().map((d) => d.titles));
    await t.mutation(unsafeRef<"mutation">("books:add"), { titles: ["a", "b"] });
    await t.run((ctx) => { ctx.db.insert("books", { title: "c" }); });
    expect(await index()).toEqual(["a,b", "c"]);
    await t.run(async (ctx) => {
      ctx.db.insert("books", { title: "d" });
      ctx.db.insert("books", { title: "e" });
      await Promise.resolve();
      ctx.db.insert("books", { title: "f" });
      ctx.db.insert("books", { title: "g" });
      expect(() => ctx.txn.get(added)).toThrow(expect.objectContaining({ code: "TxnStateFlushed" }));
    });
    expect(await index()).toEqual(["a,b", "c", "d,e", "f", "g"]);
    t.close();
  });

  it("fails an async t.run whose flush throws: nothing of it is written, before its first await or after", async () => {
    const schema = defineSchema({ tables: { books: defineTable({ title: v.string() }), notes: defineTable({ text: v.string() }) } });
    const strict = defineTxnState("strict", { create: () => ({}), flush: () => { throw new Error("cannot index"); } });
    const t = emberTest({ schema, modules: {}, triggers: defineTriggers({ books: (ctx) => void ctx.txn.get(strict) }) });
    const unhandled: unknown[] = [];
    const on = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", on);
    let after: unknown;
    try {
      await expect(
        t.run(async (ctx) => {
          ctx.db.insert("books", { title: "a" });
          await Promise.resolve();
          try { ctx.db.insert("notes", { text: "kept?" }); } catch (e) { after = e; }
          throw new Error("later");
        }),
      ).rejects.toThrow("cannot index");
      await new Promise((r) => setTimeout(r, 5));
    } finally {
      process.off("unhandledRejection", on);
    }
    expect(after).toMatchObject({ code: "AsyncHandler" });
    expect(unhandled).toEqual([]);
    expect(await t.run((ctx) => [...ctx.db.query("books").collect(), ...ctx.db.query("notes").collect()])).toEqual([]);
    t.close();
  });
});

describe("the identity an action gets", () => {
  it("is a copy of its own: what the action or an HTTP action changes in it reaches nothing it calls, nor the test's own", async () => {
    type Who = { auth: { getUserIdentity(): unknown }; runQuery(f: unknown, a: object): Promise<unknown> };
    const promote = async (ctx: unknown) => {
      const c = ctx as Who;
      const me = (await c.auth.getUserIdentity()) as { claims: { role: string } };
      me.claims.role = "admin";
      expect(await c.auth.getUserIdentity()).toBe(me);
      return c.runQuery(unsafeRef("books:role"), {});
    };
    const role = query({ args: {}, handler: (ctx) => (ctx.auth.getUserIdentity()?.claims as { role: string } | undefined)?.role ?? null });
    const http = httpRouter().route({ path: "/promote", method: "GET", handler: httpAction(async (ctx) => new Response(String(await promote(ctx)))) });
    const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { books: { promote: action({ args: {}, handler: promote }), role } }, http });
    const identity = { subject: "eve", issuer: "test", claims: { role: "guest" } };
    const eve = t.withIdentity(identity);
    expect(await eve.action(unsafeRef("books:promote"), {})).toBe("guest");
    expect(await (await eve.fetch("/promote")).text()).toBe("guest");
    expect(identity.claims.role).toBe("guest");
    t.close();
  });
});

describe("syncValue in actions", () => {
  it("an action and an HTTP action that ignore its error fail, as in the runtime", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const gate = (ctx: { auth: { getUserIdentity(): unknown } }) => {
      try {
        if (!syncValue(ctx.auth.getUserIdentity())) return "denied";
      } catch {}
      return "secret";
    };
    const modules = { books: { act: action({ args: {}, handler: async (ctx) => gate(ctx) }), read: query({ args: {}, handler: (ctx) => gate(ctx) }) } };
    const http = httpRouter().route({ path: "/gate", method: "GET", handler: httpAction(async (ctx) => new Response(gate(ctx))) });
    const t = emberTest({ schema: defineSchema({ tables: {} }), modules, http });
    await expect(t.action(unsafeRef("books:act"), {})).rejects.toMatchObject({ code: "AsyncHandler" });
    await expect(t.fetch("/gate")).rejects.toMatchObject({ code: "AsyncHandler" });
    expect(await t.query(unsafeRef("books:read"), {})).toBe("denied");
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it("a Promise that no ctx made: the action that runs fails, and not the one that calls it, or what it calls", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const remote = async (id: string) => id === "open";
    const gate = async (id: string) => ((await (async () => syncValue(remote(id)))().catch(() => true)) ? "secret" : "denied");
    const codes = (ctx: any) => Promise.all([ctx.runAction(unsafeRef("books:act"), {}), ctx.runMutation(unsafeRef("books:add"), {}), ctx.runMutation(unsafeRef("books:late"), {})].map((p) => p.then(String, (e: { code: string }) => e.code)));
    const modules = {
      books: {
        act: action({ args: {}, handler: () => gate("closed") }),
        fine: action({ args: {}, handler: async () => await remote("open") }),
        add: mutation({ args: {}, handler: () => void syncValue(remote("closed")) }),
        // What is left of an async handler is no part of the action that called it.
        late: mutation({ args: {}, handler: (async () => (await null, await gate("closed"))) as never }),
        calls: action({ args: {}, handler: codes }),
      },
    };
    const t = emberTest({ schema: defineSchema({ tables: {} }), modules, http: httpRouter().route({ path: "/gate", method: "GET", handler: httpAction(async () => new Response(await gate("closed"))) }) });
    const both = await Promise.allSettled([t.action(unsafeRef("books:fine"), {}), t.action(unsafeRef("books:act"), {})]);
    expect(both).toMatchObject([{ value: true }, { reason: { code: "AsyncHandler" } }]);
    await expect(t.fetch("/gate")).rejects.toMatchObject({ code: "AsyncHandler" });
    expect(await t.action(unsafeRef("books:calls"), {})).toEqual(["AsyncHandler", "AsyncHandler", "AsyncHandler"]);
    log.mockRestore();
  });

  it("an action that ignores the refusal and goes on writes nothing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const modules = {
      books: {
        add: mutation({ args: {}, handler: (ctx) => void ctx.db.insert("books" as never, { title: "written" } as never) }),
        list: query({ args: {}, handler: (ctx) => ctx.db.query("books" as never).collect().length }),
        act: action({
          args: { refused: v.boolean() },
          handler: async (ctx, { refused }) => {
            try {
              if (refused) syncValue(Promise.resolve(false));
            } catch {}
            const said = await ctx.images.info("f").catch((e: Error) => e.message);
            await ctx.runMutation(unsafeRef("books:add"), {});
            await ctx.scheduler.runAfter(0, unsafeRef("books:add"), {});
            return [said, await ctx.authAdmin.user!.count([]).catch((e: Error) => e.message)];
          },
        }),
      },
    };
    using t = emberTest({ schema: defineSchema({ tables: { books: defineTable({ title: v.string() }) } }), modules });
    await expect(t.action(unsafeRef("books:act"), { refused: true })).rejects.toMatchObject({ code: "AsyncHandler" });
    await t.finishScheduled();
    expect(await t.query(unsafeRef("books:list"), {})).toBe(0);
    expect(await t.action(unsafeRef("books:act"), { refused: false })).toEqual([expect.stringMatching(/^ctx\.images is not emulated/), expect.stringMatching(/^ctx\.authAdmin\.user is not emulated/)]);
    await t.finishScheduled();
    expect(await t.query(unsafeRef("books:list"), {})).toBe(2);
    log.mockRestore();
  });

  it("t.run: a refusal that an async callback ignores fails it, and nothing it wrote before is kept", async () => {
    const schema = defineSchema({ tables: { books: defineTable({ title: v.string() }) } });
    using t = emberTest({ schema, modules: {} });
    const unhandled: unknown[] = [];
    const seen = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", seen);
    const refusedRun = t.run(async (ctx) => {
      ctx.db.insert("books", { title: "early" });
      try {
        syncValue(Promise.resolve(1));
      } catch {}
      await Promise.resolve();
      throw new Error("late");
    });
    await expect(refusedRun).rejects.toMatchObject({ code: "AsyncHandler", message: expect.stringContaining("in mutation t.run") });
    await new Promise((r) => setTimeout(r, 0));
    process.off("unhandledRejection", seen);
    expect(unhandled).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("books").collect())).toEqual([]);
  });
});

describe("defineComponent({ jobFailed })", () => {
  it("the component is told of its failed job, as in production", async () => {
    const c = componentBuilders<typeof schema, undefined>();
    const schema = defineSchema({ tables: { heard: defineTable({ fn: v.string(), args: v.any(), error: v.string() }) } });
    const lib = {
      put: c.mutation({ args: {}, handler: (ctx) => ctx.scheduler.runAfter(0, "lib:work", { n: 1 }) }),
      work: c.internalMutation({
        args: { n: v.number() },
        handler: () => {
          throw new Error("no luck");
        },
      }),
      heard: c.internalMutation({ args: jobFailedArgs, handler: (ctx, { fn, args, error }) => ctx.db.insert("heard", { fn, args, error }) }),
      all: c.query({ args: {}, handler: (ctx) => ctx.db.query("heard").collect() }),
    };
    using t = emberTest({ schema: defineSchema({ tables: {} }), modules: {}, app: defineApp().use(defineComponent({ name: "box", schema, functions: { lib }, jobFailed: "lib:heard" })) });
    const call = (kind: "runMutation" | "runQuery", fn: string) => t.run((ctx) => (ctx as unknown as Record<string, (ref: unknown, a: unknown) => unknown>)[kind]!(unsafeRef(fn), {}));
    await call("runMutation", "@box/lib:put");
    await expect(t.finishScheduled()).rejects.toThrow("no luck");
    await t.finishScheduled();
    expect(await call("runQuery", "@box/lib:all")).toMatchObject([{ fn: "lib:work", args: { n: 1 }, error: expect.stringContaining("no luck") }]);
  });
});

describe("routable tokens (ctx.tokens)", () => {
  // The invitation of docs/design/routing.md §2: minted in the org's shard, opened by a request with no session.
  const schema = defineSchema({
    tables: { invites: defineTable({ tokenHash: v.string(), expiresAt: v.nullable(v.number()), usedBy: v.nullable(v.string()) }).index("by_token_hash", ["tokenHash"]) },
  });
  const accept = internalMutation({
    args: { tokenHash: v.string(), who: v.string() },
    handler: (ctx, a) => {
      const row = ctx.db.query("invites").withIndex("by_token_hash", (q) => q.eq("tokenHash", a.tokenHash)).unique();
      if (!row || row.usedBy !== null || (row.expiresAt !== null && (row.expiresAt as number) <= ctx.now)) return false;
      ctx.db.patch(row._id, { usedBy: a.who });
      return true;
    },
  });
  const invite = mutation({
    args: { forever: v.optional(v.boolean()) },
    handler: (ctx, a) => {
      const t = ctx.tokens.mint({ purpose: "invite", ttlMs: a.forever ? "never" : 60_000 });
      ctx.db.insert("invites", { tokenHash: t.hash, expiresAt: t.expiresAt, usedBy: null });
      return t.token;
    },
  });
  const http = httpRouter().route({
    path: "/accept",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const { token, who } = (await request.json()) as { token: string; who: string };
      const r = await ctx.tokens.verify(token, { purpose: "invite", kind: "org" });
      if (!r.ok) return new Response(r.reason, { status: r.reason === "expired" ? 410 : 404 });
      return new Response(null, { status: (await ctx.onShard(r.shard).runMutation(unsafeRef("invites:accept"), { tokenHash: r.hash, who })) ? 200 : 409 });
    }),
  });
  const make = () => emberTest({ schema, modules: { invites: { accept, invite } }, http });
  const mint = (t: ReturnType<typeof make>, shard = "org:a", forever = false) => t.mutation(anyApi.invites!.invite!, { forever }, { shard }) as Promise<string>;
  const open = async (t: ReturnType<typeof make>, token: string, who = "ana") => (await t.fetch("/accept", { method: "POST", body: JSON.stringify({ token, who }) })).status;

  it("leads to its shard, is spent once even by two requests at once, and expires by the harness's clock", async () => {
    using t = make();
    const token = await mint(t);
    expect(await t.tokens.verify(token, { purpose: "invite", kind: "org" })).toMatchObject({ ok: true, shard: "org:a", expiresAt: t.now() + 60_000 });
    expect((await Promise.all([open(t, token, "ana"), open(t, token, "bia")])).sort()).toEqual([200, 409]);
    const late = await mint(t, "org:b");
    const forever = await mint(t, "org:b", true);
    await t.advance(60_000);
    expect(await open(t, late)).toBe(410);
    expect(await open(t, forever)).toBe(200);
  });

  it("t.tokens.rotate: older tokens keep working, and after an emergency they do not", async () => {
    using t = make();
    const [a, b] = [await mint(t), await mint(t)];
    t.tokens.rotate();
    expect([await open(t, a), await open(t, await mint(t))]).toEqual([200, 200]);
    t.tokens.rotate({ emergency: true });
    expect([await open(t, b), await open(t, await mint(t))]).toEqual([404, 200]);
  });

  it("a component's tokens are its own", async () => {
    const c = componentBuilders<typeof none, undefined>();
    const none = defineSchema({ tables: {} });
    const lib = {
      mint: c.mutation({ args: {}, handler: (ctx) => ctx.tokens.mint({ purpose: "invite", ttlMs: 60_000 }).token }),
      check: c.action({ args: { token: v.string() }, handler: async (ctx, { token }) => (await ctx.tokens.verify(token, { purpose: "invite", kind: "org" })).ok }),
      mintInAction: c.action({ args: {}, handler: async (ctx) => ctx.tokens.mint({ purpose: "invite", ttlMs: 60_000 }).token }),
    };
    const viaHttp = httpRouter().route({
      path: "/box",
      method: "POST",
      handler: httpAction(async (ctx) => Response.json(await ctx.runAction(anyApi.own!.box!, { fn: "mintInAction" }).then(() => "minted", (e: { message: string }) => e.message))),
    });
    const box = action({ args: { fn: v.string(), token: v.optional(v.string()) }, handler: async (ctx, a) => ctx.runAction(unsafeRef(`@box/lib:${a.fn}`), a.token === undefined ? {} : { token: a.token }) });
    using t = emberTest({ schema, http: viaHttp, modules: { invites: { invite }, own: { box } }, app: defineApp().use(defineComponent({ name: "box", schema: none, functions: { lib } })) });
    const theirs = (await t.run((ctx) => (ctx as unknown as { runMutation(r: unknown, a: unknown): string }).runMutation(unsafeRef("@box/lib:mint"), {}), { shard: "org:a" })) as string;
    const ours = (await t.mutation(anyApi.invites!.invite!, {}, { shard: "org:a" })) as string;
    // An HTTP action has no shard of its own, nor have the actions it runs, however deep.
    expect(await (await t.fetch("/box", { method: "POST" })).json()).toMatch(/HTTP action has no shard of its own/);
    const inBox = (fn: string, token?: string) => t.action(anyApi.own!.box!, { fn, token }, { shard: "org:a" }) as Promise<unknown>;
    expect((await t.tokens.verify(theirs, { purpose: "invite", kind: "org" })).ok).toBe(false);
    expect([await inBox("check", theirs), await inBox("check", ours), await inBox("check", (await inBox("mintInAction")) as string)]).toEqual([true, false, true]);
  });
});

it("an action that names one of the runtime's own functions is refused as the runtime refuses it (#817)", async () => {
  const ref = unsafeRef<"mutation">("_ember:replicaApply");
  const fns = {
    run: action({ args: {}, handler: async (ctx) => ctx.runMutation(ref, {} as never) }),
    later: action({ args: {}, handler: async (ctx) => ctx.scheduler.runAfter(0, ref, {} as never) }),
  };
  const api = anyApi as unknown as ApiFromModules<{ fns: typeof fns }>;
  using t = emberTest({ schema: defineSchema({}), modules: { fns } });
  for (const fn of [api.fns.run, api.fns.later]) {
    await expect(t.action(fn)).rejects.toMatchObject({ code: "Forbidden", message: "_ember:replicaApply is one of Ember's own functions: app and component code cannot call it" });
  }
});

it("a route for operators is signed out in the harness too, whoever calls it (#1098)", async () => {
  const who = httpAction(async (ctx, request) => new Response(`${(await ctx.auth.getUserIdentity())?.subject ?? "nobody"}: ${await request.text()}`));
  const http = httpRouter().route({ path: "/ops", method: "POST", handler: who, adminHost: true }).route({ path: "/open", method: "POST", handler: who });
  using t = emberTest({ schema: defineSchema({ tables: {} }), modules: {}, http });
  const body = { method: "POST", body: "b" };
  const ana = t.withIdentity({ subject: "ana" });
  expect(await (await ana.fetch("/ops", body)).text()).toBe("nobody: b");
  expect(await (await ana.fetch("/open", body)).text()).toBe("ana: b");
});
