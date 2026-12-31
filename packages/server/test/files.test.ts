import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  collectFiles,
  contentDisposition,
  createEngine,
  defineSchema,
  defineTable,
  emberObjectKey,
  fileKey,
  FileStore,
  isUploadToken,
  mutationGeneric as mutation,
  parseFileKey,
  partPlan,
  proxyGetSignature,
  proxySigner,
  queryGeneric as query,
  s3Signer,
  storedFileHeaders,
  tmpKey,
  v,
  type CollectFile,
  type EmberError,
  type FileIds,
  type KnownUploads,
  type UnreferencedFiles,
  type UploadTicket,
} from "../src/index.ts";
import { DEFAULT_URL_TTL_S, FILES_DDL, GC_RETRY_MS, ORPHAN_CLAIM_MS, signedCacheControl, signedRead, signedWindow, URL_TIME_WINDOW_MS } from "../src/files.ts";

const SHA = "a".repeat(64);
const SHA2 = "b".repeat(64);

const schema = defineSchema({
  tables: {
    posts: defineTable({
      title: v.string(),
      cover: v.optional(v.file()),
      gallery: v.optional(v.array(v.file())),
      meta: v.optional(v.object({ avatar: v.union(v.file(), v.null()) })),
    }),
    plain: defineTable({ x: v.number() }),
  },
});

const functions = {
  files: {
    upload: mutation({ args: { opts: v.unsafeAny() }, handler: (ctx, { opts }) => ctx.storage.generateUploadUrl(opts) }),
    del: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.delete(id) }),
    url: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.getUrl(id) }),
    meta: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.getMetadata(id) }),
    stored: mutation({ args: { sha: v.string() }, handler: (ctx, { sha }) => ctx.storage.stored(sha) }),
  },
  posts: {
    insert: mutation({ args: { doc: v.unsafeAny() }, handler: (ctx, { doc }) => ctx.db.insert("posts", doc) }),
    patch: mutation({ args: { id: v.string(), doc: v.unsafeAny() }, handler: (ctx, { id, doc }) => ctx.db.patch(id as any, doc) }),
    replace: mutation({ args: { id: v.string(), doc: v.unsafeAny() }, handler: (ctx, { id, doc }) => ctx.db.replace(id as any, doc) }),
    remove: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.delete(id as any) }),
    insertThenFail: mutation({
      args: { doc: v.unsafeAny() },
      handler: (ctx, { doc }): void => {
        ctx.db.insert("posts", doc);
        throw new Error("boom");
      },
    }),
  },
};

const S3 = { accountId: "acct", bucket: "ember-app-prod", credentials: { accessKeyId: "AK", secretAccessKey: "SK" } };

function setup(signer: "s3" | "proxy" | null = "s3", now = { t: 1_700_000_000_000 }, fileIds?: FileIds, driver = createNodeSqliteDriver(), unreferenced?: UnreferencedFiles, knownUploads?: KnownUploads) {
  const ids = { ...(knownUploads ? { knownUploads } : {}), ...(fileIds ? { fileIds } : {}), ...(unreferenced ? { unreferenced } : {}) };
  const engine = createEngine({
    schema,
    functions,
    driver,
    now: () => now.t,
    storage: {
      shard: () => "org:acme",
      signer: signer === "s3" ? s3Signer(S3) : signer === "proxy" ? proxySigner({ secret: "s3cr3t", baseUrl: "https://app.test" }) : null,
      gcGraceMs: 1000,
      ...ids,
    },
  });
  engine.migrate();
  const store = FileStore.ofDriver(driver, { shard: () => "org:acme", gcGraceMs: 1000, ...ids });
  const upload = (opts: object = {}) => engine.runMutation("files:upload", { opts }).value as UploadTicket;
  const ready = (id: string, size = 3) => store.markReady(id, { size, etag: "e" }, now.t);
  const refs = (id: string) => store.get(id)?.refcount;
  const stored = (contentType: string | null = null, objectType?: string) => store.register({ sha256: SHA, size: 3, contentType, etag: "e", ...(objectType ? { objectType } : {}) }, now.t);
  return { driver, engine, store, upload, ready, refs, now, stored };
}

/** An app whose tickets say what the shard has (`knownUploads: "skip"`). */
const skipping = (fileIds?: FileIds, now = { t: 1_700_000_000_000 }, driver = createNodeSqliteDriver()) => setup("s3", now, fileIds, driver, undefined, "skip");

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as EmberError).code;
  }
  return "no error";
};

describe("keys", () => {
  test("content-addressed and tmp keys round-trip the shard name", () => {
    for (const shard of ["org:acme", "mailbox:mbx_01J/x?y=z", "global:main", "u:çãø"]) {
      expect(parseFileKey(fileKey(shard, SHA))).toEqual({ kind: "f", shard, rest: SHA });
      expect(parseFileKey(tmpKey(shard, "_storage_X"))).toEqual({ kind: "t", shard, rest: "_storage_X" });
      expect(fileKey(shard, SHA)).toMatch(/^f\/[A-Za-z0-9_-]+\/[0-9a-f]{64}$/);
    }
    expect(parseFileKey("other/thing")).toBeNull();
  });

  test("emberObjectKey: only the exact keys Ember writes have an owner (the orphan sweep touches nothing else)", () => {
    const id = "_storage_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    expect(emberObjectKey(fileKey("org:acme", SHA))).toEqual({ shard: "org:acme", kind: "f" });
    expect(emberObjectKey(tmpKey("org:acme", id))).toEqual({ shard: "org:acme", kind: "t" });
    expect(emberObjectKey("other/thing")).toBeNull();
    expect(emberObjectKey(`${fileKey("org:acme", SHA)}/more`)).toBeNull();
    expect(emberObjectKey(fileKey("org:acme", "not-a-sha"))).toBeNull();
    expect(emberObjectKey(fileKey("org:acme", SHA.toUpperCase()))).toBeNull();
    expect(emberObjectKey(tmpKey("org:acme", "_storage_X"))).toBeNull();
    // The same shard spelled with base64 padding is not what fileKey writes.
    expect(emberObjectKey(`f/${btoa("org:acme")}/${SHA}`)).toBeNull();
    expect(emberObjectKey(`f/${btoa("org:acme").replace("=", "")}/${SHA}`)).toEqual({ shard: "org:acme", kind: "f" });
  });

  test("orphans: keys of this shard without a row; claim leaves a tombstone that blocks register", () => {
    const driver = createNodeSqliteDriver();
    FileStore.ensureTable(driver);
    const store = FileStore.ofDriver(driver, { shard: () => "org:a" });
    const ready = store.register({ sha256: SHA, size: 1, contentType: null, etag: null }, 1);
    const other = SHA.replace(/^./, "b");
    const keys = [ready.key, fileKey("org:a", other), fileKey("org:b", other), "x/y"];
    expect(store.orphans(keys, false, 2)).toEqual([{ key: fileKey("org:a", other), id: null }]);
    const [claimed] = store.orphans(keys, true, 3);
    expect(claimed).toMatchObject({ key: fileKey("org:a", other), id: expect.stringMatching(/^_storage_/) });
    expect(store.get(claimed!.id!)).toMatchObject({ state: "deleting", refcount: 0 });
    expect(store.orphans(keys, true, 4)).toEqual([]);
    expect(() => store.register({ sha256: other, size: 1, contentType: null, etag: null }, 5)).toThrow(/garbage collected/);
    store.gcFinish([claimed!.id!]);
    expect(store.register({ sha256: other, size: 1, contentType: null, etag: null }, 6).state).toBe("ready");
  });

  test("orphans: a t/ upload whose row already points at its f/ key is still that row's, until the file is deleted", () => {
    const driver = createNodeSqliteDriver();
    FileStore.ensureTable(driver);
    const store = FileStore.ofDriver(driver, { shard: () => "org:a" });
    // What a confirmed t/ upload leaves: a ready row under its content key. Its t/ object is the source a
    // confirmation that stopped halfway finishes from.
    const row = store.register({ sha256: SHA, size: 1, contentType: null, etag: null }, 1);
    const upload = tmpKey("org:a", row.id);
    const stranger = tmpKey("org:a", row.id.replace(/.$/, (c) => (c === "0" ? "1" : "0")));
    expect(store.orphans([upload, stranger], false, 2)).toEqual([{ key: stranger, id: null }]);
    driver.exec(`DELETE FROM _files WHERE "id" = ?`, row.id);
    expect(store.orphans([upload], false, 3)).toEqual([{ key: upload, id: null }]);
  });

  test("orphans: a claim is the sweep's alone for ORPHAN_CLAIM_MS; a GC turn takes an abandoned one over only after that", () => {
    const driver = createNodeSqliteDriver();
    FileStore.ensureTable(driver);
    const store = FileStore.ofDriver(driver, { shard: () => "org:a" });
    const key = fileKey("org:a", SHA);
    const t0 = 1_000_000;
    const [claimed] = store.orphans([key], true, t0);
    // A GC turn a minute (GC_RETRY_MS) later, when a stale `deleting` row of its own would be retried: not this one.
    expect(store.gcBegin(t0 + GC_RETRY_MS + 1)).toEqual([]);
    expect(store.gcBegin(t0 + ORPHAN_CLAIM_MS - 1)).toEqual([]);
    expect(store.nextGcAt()).toBe(t0 + ORPHAN_CLAIM_MS + GC_RETRY_MS);
    // The claim ran out (the sweep died): the object and the row are the GC's to finish.
    expect(store.gcBegin(t0 + ORPHAN_CLAIM_MS + GC_RETRY_MS)).toEqual([{ id: claimed!.id, key, deleteObject: true }]);
  });

  test("partPlan keeps parts equal, >= 5 MiB and <= 10k", () => {
    expect(partPlan(60 * 1024 ** 2)).toEqual({ partSize: 10 * 1024 ** 2, parts: 6 });
    expect(partPlan(1)).toEqual({ partSize: 10 * 1024 ** 2, parts: 1 });
    const huge = partPlan(500 * 1024 ** 3);
    expect(huge.parts).toBeLessThanOrEqual(10_000);
    expect(partPlan(1, 1024).partSize).toBe(5 * 1024 ** 2);
  });
});

describe("a stored file that no document names (`unreferenced`)", () => {
  const start = (unreferenced?: UnreferencedFiles, from?: { now: { t: number }; driver: ReturnType<typeof createNodeSqliteDriver> }) => setup("s3", from?.now, "unique", from?.driver, unreferenced);
  /** The GC turns that are due within a year. */
  const collect = ({ store, now }: ReturnType<typeof start>) => {
    const gone: string[] = [];
    for (let at, n = 0; (at = store.nextGcAt()) !== null && at <= now.t + 365 * 86_400_000; ) {
      if (++n > 100) throw new Error("the collector asks for turns that take nothing");
      now.t = Math.max(now.t, at);
      const due = store.gcBegin(now.t).map((x) => x.id);
      store.gcFinish(due);
      gone.push(...due);
    }
    return gone;
  };

  test("keep: it stays, whether no document ever named it or the last one let it go; the turn is asked for once", () => {
    const s = start("keep");
    const never = s.stored().id;
    const uploaded = s.ready(s.upload({}).storageId).id;
    const dropped = s.stored().id;
    const doc = s.engine.runMutation("posts:insert", { doc: { title: "x", cover: dropped } }).value;
    s.engine.runMutation("posts:remove", { id: doc });
    // (One more grace period: nothing waits for this turn, and files stored one after the other share it.)
    expect(s.store.nextGcAt()).toBe(s.now.t + 2000);
    expect(collect(s)).toEqual([]);
    expect(s.store.nextGcAt()).toBeNull();
    expect([never, uploaded, dropped].map((id) => s.store.getMetadata(id)?.state)).toEqual(["ready", "ready", "ready"]);
    // It is a file as any other: a document may name it, and let it go again.
    const again = s.engine.runMutation("posts:insert", { doc: { title: "y", cover: never } }).value;
    expect(code(() => s.engine.runMutation("files:del", { id: never }))).toBe("FileInUse");
    s.engine.runMutation("posts:remove", { id: again });
    expect(collect(s)).toEqual([]);
    s.engine.runMutation("files:del", { id: never });
    expect(collect(s)).toEqual([never]);
  });

  test("keep: a deleted file goes, before and after its grace period, and so do failed and abandoned uploads", () => {
    const s = start("keep");
    const [now, later] = [s.stored().id, s.stored().id];
    const failed = s.upload({}).storageId;
    const pending = s.upload({}).storageId;
    // Named once, and let go before it was confirmed: still an upload that nobody finished.
    const named = s.upload({}).storageId;
    s.engine.runMutation("posts:remove", { id: s.engine.runMutation("posts:insert", { doc: { title: "x", cover: named } }).value });
    s.engine.runMutation("files:del", { id: now });
    s.store.markFailed(failed, s.now.t);
    expect(s.store.gcBegin(s.now.t).map((x) => x.id).sort()).toEqual([now, failed].sort());
    s.store.gcFinish([now, failed]);
    expect(collect(s).sort()).toEqual([pending, named].sort());
    s.engine.runMutation("files:del", { id: later });
    expect(collect(s)).toEqual([later]);
  });

  test("keep: with a day's grace the turn is an hour late at most, and files stored meanwhile share it; what is to go is not late", () => {
    const DAY = 86_400_000;
    const driver = createNodeSqliteDriver();
    FileStore.ensureTable(driver);
    const store = FileStore.ofDriver(driver, { shard: () => "org:a", unreferenced: "keep", fileIds: "unique" });
    const at = (n: number) => 1_000_000 + n * 60_000;
    const add = (now: number) => store.register({ sha256: SHA, size: 1, contentType: null, etag: null }, now).id;
    const ids = Array.from({ length: 60 }, (_, i) => add(at(i)));
    const turn = store.nextGcAt()!;
    expect(turn).toBe(at(0) + DAY + 3_600_000);
    expect(store.gcBegin(turn)).toEqual([]);
    expect(store.nextGcAt()).toBeNull();
    store.delete(ids[0]!, turn);
    expect(store.nextGcAt()).toBeLessThanOrEqual(turn);
    add(turn);
    expect(store.gcBegin(turn).map((x) => x.id)).toEqual([ids[0]]);
  });

  test("keep: a turn takes a bounded number, deletes none of those that it leaves, and the next one goes on", () => {
    const s = start("keep");
    const ids = Array.from({ length: 1100 }, () => s.stored().id);
    const deleted = ids[1099]!;
    s.engine.runMutation("files:del", { id: deleted });
    s.now.t += 5000;
    const waiting = () => Number(s.driver.exec(`SELECT count(*) AS n FROM "_files" WHERE "zero_since" > 0`).rows[0]!.n);
    const left: number[] = [];
    const gone: string[] = [];
    for (let i = 0; i < 3; i++) {
      expect(s.store.nextGcAt()).toBeLessThanOrEqual(s.now.t);
      const due = s.store.gcBegin(s.now.t).map((x) => x.id);
      s.store.gcFinish(due);
      gone.push(...due);
      left.push(waiting());
    }
    expect(left).toEqual([599, 99, 0]);
    expect(gone).toEqual([deleted]);
    expect(s.store.nextGcAt()).toBeNull();
  });

  test("a file whose object could not be written is taken back, unless it was there before or somebody else has it", () => {
    for (const fileIds of ["shared", "unique"] as const) {
      const driver = createNodeSqliteDriver();
      FileStore.ensureTable(driver);
      const store = FileStore.ofDriver(driver, { shard: () => "org:a", unreferenced: "keep", fileIds });
      const add = (sha: string, now = 1000) => store.register({ sha256: sha.repeat(64), size: 1, contentType: null, etag: null }, now).id;
      const gone = (id: string) => (store.unregister(id, 1000), store.gcBegin(1000).some((x) => x.id === id));
      expect(gone(add("a")), fileIds).toBe(true);
      // Also in the same millisecond.
      const [first, second] = [add("b"), add("b")];
      expect(first === second).toBe(fileIds === "shared");
      expect(gone(second)).toBe(fileIds === "unique");
      expect(store.getMetadata(first)?.state).toBe("ready");
      const named = add("c");
      store.adjust(new Map([[named, 1]]), 1000);
      expect(gone(named)).toBe(false);
      expect(store.get(named)?.zeroSince).toBeNull();
    }
  });

  const marked = (s: ReturnType<typeof start>, collect: CollectFile, sha = SHA) => s.store.register({ sha256: sha, size: 3, contentType: null, etag: "e", collect }, s.now.t).id;
  /** A document names the file, and lets it go. */
  const named = (s: ReturnType<typeof start>, id: string) => s.engine.runMutation("posts:remove", { id: s.engine.runMutation("posts:insert", { doc: { title: "x", cover: id } }).value });
  const marks = (s: ReturnType<typeof start>) => s.driver.exec(`SELECT "id" FROM "_files_collect"`).rows.map((r) => r.id);

  test("keep: one stored with `collect` goes when no document names it, and nothing of it is left; the app's beside it stay", () => {
    const s = start("keep");
    const mine = s.stored().id;
    const [never, dropped, upload] = [marked(s, "unused"), marked(s, "unused"), s.ready(s.upload({ collect: "unused" }).storageId).id];
    named(s, dropped);
    named(s, mine);
    const held = marked(s, "unused");
    const doc = s.engine.runMutation("posts:insert", { doc: { title: "x", cover: held } }).value;
    expect(collect(s).sort()).toEqual([never, dropped, upload].sort());
    expect(marks(s)).toEqual([held]);
    expect([mine, held].map((id) => s.store.getMetadata(id)?.state)).toEqual(["ready", "ready"]);
    s.engine.runMutation("posts:remove", { id: doc });
    expect(collect(s)).toEqual([held]);
    expect(marks(s)).toEqual([]);
  });

  test('keep: "abandoned" ends with the first document that names the file', () => {
    const s = start("keep");
    const [never, once] = [marked(s, "abandoned"), marked(s, "abandoned")];
    named(s, once);
    expect(collect(s)).toEqual([never]);
    expect(s.store.getMetadata(once)?.state).toBe("ready");
  });

  test("keep: thousands of the one kind do not hold up the other", () => {
    const s = start("keep");
    const theirs = Array.from({ length: 700 }, () => marked(s, "unused"));
    s.now.t += 1;
    const mine = Array.from({ length: 700 }, () => s.stored().id);
    s.now.t += 1;
    const last = marked(s, "unused");
    expect(collect(s).sort()).toEqual([...theirs, last].sort());
    expect(s.store.getMetadata(mine[699]!)?.state).toBe("ready");
    expect(s.store.nextGcAt()).toBeNull();
  });

  test("shared ids: bytes that the app has stored too are the app's, whoever came first", () => {
    for (const appFirst of [true, false]) {
      const s = setup("s3", undefined, "shared", undefined, "keep");
      const ids = appFirst ? [s.stored().id, marked(s, "unused")] : [marked(s, "unused"), s.stored().id];
      expect(ids[0]).toBe(ids[1]);
      named(s, ids[0]!);
      expect(collect(s)).toEqual([]);
      expect(marks(s)).toEqual([]);
    }
    const s = setup("s3", undefined, "shared", undefined, "keep");
    expect(marked(s, "unused")).toBe(marked(s, "unused"));
    expect(collect(s)).toHaveLength(1);
  });

  test('shared ids: a file that a component stored, and an action for a document of the app ("abandoned"), is the app\'s once it is named', () => {
    for (const first of ["unused", "abandoned"] as const) {
      const s = setup("s3", undefined, "shared", undefined, "keep");
      const id = marked(s, first);
      expect(marked(s, first === "unused" ? "abandoned" : "unused")).toBe(id);
      named(s, id);
      expect(collect(s), first).toEqual([]);
      expect(s.store.getMetadata(id)?.state).toBe("ready");
      // Never named: still nobody's.
      const never = marked(s, first, SHA2);
      marked(s, "abandoned", SHA2);
      expect(collect(s)).toEqual([never]);
    }
    // Also where the component's document names it first, and lets it go after the app's.
    const s = setup("s3", undefined, "shared", undefined, "keep");
    const id = marked(s, "unused");
    const theirs = s.engine.runMutation("posts:insert", { doc: { title: "component", cover: id } }).value;
    marked(s, "abandoned");
    named(s, id);
    s.engine.runMutation("posts:remove", { id: theirs });
    expect(collect(s)).toEqual([]);
  });

  test('"abandoned" ends also for a document that a release without marks wrote', () => {
    const s = start("keep");
    const id = marked(s, "abandoned");
    const doc = s.engine.runMutation("posts:insert", { doc: { title: "x", cover: id } }).value;
    s.driver.exec(`INSERT INTO "_files_collect" ("id", "until_named") VALUES (?, 1)`, id);
    s.engine.runMutation("posts:remove", { id: doc });
    expect(collect(s)).toEqual([]);
    expect(marks(s)).toEqual([]);
  });

  test("`collect` of another word is refused", () => {
    const s = start("keep");
    expect(code(() => s.upload({ collect: "yes" }))).toBe("ValidationError");
    expect(code(() => marked(s, "always" as never))).toBe("ValidationError");
  });

  test("a store that an older release made has no marks, and gets their table", () => {
    const driver = createNodeSqliteDriver();
    for (const x of FILES_DDL) if (!x.includes("_files_collect")) driver.exec(x);
    driver.exec(`INSERT INTO "_files" ("id", "sha256", "size", "refcount", "state", "key", "token", "created_at", "updated_at", "zero_since") VALUES ('old', ?, 1, 0, 'ready', 'k', 't', 1, 1, 1)`, SHA);
    const s = start("keep", { now: { t: 1_700_000_000_000 }, driver });
    const id = marked(s, "unused");
    expect(collect(s)).toEqual([id]);
    expect(s.store.get("old")?.state).toBe("ready");
  });

  test("stored(): what the shard has of the bytes", () => {
    const s = start("keep");
    const [a, b] = [s.stored().id, s.stored().id];
    const has = () => s.engine.runMutation("files:stored", { sha: SHA }).value;
    s.engine.runMutation("files:del", { id: a });
    expect(has()).toBe("kept");
    s.engine.runMutation("files:del", { id: b });
    expect(has()).toBe("deleted");
    const due = s.store.gcBegin(s.now.t).map((x) => x.id);
    expect(has()).toBe("deleted");
    s.store.gcFinish(due);
    expect(has()).toBeNull();
  });

  test("stored(): dozens of deleted copies before one that is there; it is found when they are gone", () => {
    const s = start("keep");
    const ids = Array.from({ length: 150 }, () => s.stored().id);
    for (const id of ids.slice(0, 149)) s.store.delete(id, s.now.t);
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      seen.push(s.store.stored(SHA));
      s.store.gcFinish(s.store.gcBegin(s.now.t).map((x) => x.id));
    }
    expect(seen).toEqual(["deleted", "kept", "kept"]);
  });

  test("a refused upload has no bytes: no count, no hold on the object, and no end of its own while a document names it", () => {
    const s = start("keep");
    const [first, refused] = [s.upload({ sha256: SHA, size: 3 }).storageId, s.upload({ sha256: SHA, size: 4 }).storageId];
    const doc = s.engine.runMutation("posts:insert", { doc: { title: "x", cover: refused } }).value;
    s.ready(first);
    s.store.markFailed(refused, s.now.t);
    expect(s.store.stored(SHA)).toBe("kept");
    s.store.delete(first, s.now.t);
    expect(s.store.stored(SHA)).toBe("deleted");
    const due = s.store.gcBegin(s.now.t);
    expect(due).toMatchObject([{ id: first, deleteObject: true }]);
    s.store.gcFinish([first]);
    expect(s.store.stored(SHA)).toBeNull();
    expect(s.store.get(refused)).toMatchObject({ state: "failed", refcount: 1, zeroSince: null });
    // Let go, its row goes too, with what its ticket may still have written.
    s.engine.runMutation("posts:remove", { id: doc });
    s.now.t += 1000;
    expect(s.store.gcBegin(s.now.t)).toMatchObject([{ id: refused, deleteObject: true }]);
    s.store.gcFinish([refused]);
    // One that nobody finished yet does hold it.
    const other = s.store.register({ sha256: SHA2, size: 3, contentType: null, etag: "e" }, s.now.t).id;
    s.store.delete(other, s.now.t);
    s.driver.exec(`INSERT INTO "_files" ("id", "sha256", "refcount", "state", "key", "token", "created_at", "updated_at", "zero_since") SELECT 'waits', "sha256", 0, 'pending', "key", 't', 1, 1, ? FROM "_files" WHERE "id" = ?`, s.now.t, other);
    expect(s.store.gcBegin(s.now.t)).toMatchObject([{ id: other, deleteObject: false }]);
  });

  test('delete `only: "abandoned"`: a file that nobody else has or had, and no other', () => {
    for (const fileIds of ["shared", "unique"] as const) {
      const s = setup("s3", undefined, fileIds, undefined, "keep");
      const back = (id: string) => (s.store.delete(id, s.now.t, { only: "abandoned" }), s.store.gcBegin(s.now.t).some((x) => x.id === id));
      const [app, theirs] = [s.stored().id, marked(s, "unused", SHA2)];
      for (const [id, sha] of [[app, SHA], [theirs, SHA2]] as const) {
        const mine = marked(s, "abandoned", sha);
        expect(mine === id).toBe(fileIds === "shared");
        expect(back(mine), fileIds).toBe(fileIds === "unique");
        expect(back(id)).toBe(false);
        expect(s.store.get(id)?.state).toBe("ready");
      }
      const held = marked(s, "abandoned", "c".repeat(64));
      const doc = s.engine.runMutation("posts:insert", { doc: { title: "x", cover: held } }).value;
      expect(back(held)).toBe(false);
      s.engine.runMutation("posts:remove", { id: doc });
      expect(back(held)).toBe(false);
      expect(code(() => s.store.delete(app, s.now.t, { only: "unused" as never }))).toBe("ValidationError");
    }
  });

  test("collect, also where nothing is said: it goes after the grace period", () => {
    for (const rule of [undefined, "collect"] as const) {
      const s = start(rule);
      const id = s.stored().id;
      expect(collect(s), rule).toEqual([id]);
    }
  });

  test("a change to keep saves the files that wait; one to collect takes none that was kept", () => {
    const before = start();
    const waiting = before.stored().id;
    before.now.t += 999;
    const keep = start("keep", before);
    const kept = keep.stored().id;
    before.now.t += 5000;
    expect(collect(keep)).toEqual([]);
    before.now.t += 90 * 86_400_000;
    const after = start("collect", before);
    const next = after.stored().id;
    expect(collect(after)).toEqual([next]);
    expect([waiting, kept].map((id) => after.store.getMetadata(id)?.state)).toEqual(["ready", "ready"]);
    // A turn of "keep" decides only of files whose day is over: a younger one goes on waiting, and goes under "collect".
    const [young, deleted] = [keep.stored().id, keep.stored().id];
    keep.engine.runMutation("files:del", { id: deleted });
    keep.store.gcFinish(keep.store.gcBegin(before.now.t).map((x) => x.id));
    expect(collect(after)).toEqual([young]);
    // Named and let go from now on, it is as any other.
    after.engine.runMutation("posts:remove", { id: after.engine.runMutation("posts:insert", { doc: { title: "x", cover: kept } }).value });
    expect(collect(after)).toEqual([kept]);
  });
});

describe("content that the shard has already (`fileIds`)", () => {
  const KEY = fileKey("org:acme", SHA);

  test("shared: the id of the file that has it, whose grace period starts again", () => {
    const { store, stored, upload, engine, now } = skipping();
    const first = stored("image/png");
    for (const again of [() => stored("text/plain").id, () => upload({ sha256: SHA }).storageId]) {
      now.t += 900;
      expect(again()).toBe(first.id);
      expect([store.get(first.id), store.nextGcAt()]).toMatchObject([{ contentType: "image/png", createdAt: first.createdAt, zeroSince: now.t }, now.t + 1000]);
    }
    // One that a document names has no grace period to start.
    engine.runMutation("posts:insert", { doc: { title: "x", cover: first.id } });
    expect([stored().id, store.get(first.id)!.zeroSince, store.nextGcAt()]).toEqual([first.id, null, null]);
  });

  test("shared: a deleted file does not come back, though its object does; one that is there is found before it", () => {
    const { store, stored, upload, engine, now } = skipping();
    const deleted = stored("image/png").id;
    engine.runMutation("files:del", { id: deleted });
    now.t += 1;
    const next = stored("text/plain");
    expect(next).toMatchObject({ contentType: "text/plain", createdAt: now.t, key: KEY });
    expect(next.id).not.toBe(deleted);
    expect(upload({ sha256: SHA })).toMatchObject({ storageId: next.id, exists: true });
    expect(store.gcBegin(now.t)).toEqual([{ id: deleted, key: KEY, deleteObject: false }]);
    // The same through an upload, whose ticket says that there is nothing to send.
    engine.runMutation("files:del", { id: next.id });
    const ticket = upload({ sha256: SHA, contentType: "image/gif" });
    expect(ticket).toMatchObject({ exists: true });
    expect([next.id, deleted]).not.toContain(ticket.storageId);
    expect(store.get(ticket.storageId)).toMatchObject({ state: "ready", contentType: "image/gif", size: 3, key: KEY });
  });

  test("unique: an id, a time and a type of its own each time, over one object, which goes with the last", () => {
    const { store, stored, upload, engine, now } = skipping("unique");
    const a = stored("image/png");
    now.t += 5;
    const b = stored("text/plain");
    now.t += 5;
    const ticket = upload({ sha256: SHA, size: 3, contentType: "image/gif" });
    expect(ticket).toMatchObject({ exists: true });
    expect(ticket.url).toBeUndefined();
    const c = store.get(ticket.storageId)!;
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect([a, b, c].map((r) => [r.key, r.contentType, r.createdAt, r.state])).toEqual([[KEY, "image/png", now.t - 10, "ready"], [KEY, "text/plain", now.t - 5, "ready"], [KEY, "image/gif", now.t, "ready"]]);
    // Its token is its own: one ticket is no capability over another's file.
    expect(new Set([a.token, b.token, c.token]).size).toBe(3);
    const doc = engine.runMutation("posts:insert", { doc: { title: "x", cover: b.id } }).value;
    engine.runMutation("files:del", { id: a.id });
    expect(store.gcBegin(now.t)).toEqual([{ id: a.id, key: KEY, deleteObject: false }]);
    // While that turn is under way the content is still there for new files: `b` holds the object.
    const d = stored();
    store.gcFinish([a.id]);
    now.t += 1001;
    expect(store.gcBegin(now.t).map((x) => [x.id, x.deleteObject]).sort()).toEqual([[c.id, false], [d.id, false]].sort());
    store.gcFinish([c.id, d.id]);
    engine.runMutation("posts:remove", { id: doc });
    now.t += 1001;
    expect(store.gcBegin(now.t)).toEqual([{ id: b.id, key: KEY, deleteObject: true }]);
    // Now it is being deleted, and no new file may have it.
    expect(code(() => stored())).toBe("StorageError");
  });

  test("the setting may change on a shard that has files: each keeps its id, and nothing is migrated", () => {
    const one = setup();
    const a = one.stored("image/png").id;
    const doc = one.engine.runMutation("posts:insert", { doc: { title: "x", cover: a } }).value;
    const two = setup("s3", one.now, "unique", one.driver);
    const b = two.stored("text/plain").id;
    expect(b).not.toBe(a);
    const three = skipping("shared", one.now, one.driver);
    // (The oldest one.)
    expect([three.stored().id, three.upload({ sha256: SHA }).storageId]).toEqual([a, a]);
    expect([a, b].map((id) => three.store.get(id))).toMatchObject([{ id: a, refcount: 1, contentType: "image/png" }, { id: b, refcount: 0, contentType: "text/plain" }]);
    three.engine.runMutation("posts:remove", { id: doc });
    one.now.t += 1001;
    expect(three.store.gcBegin(one.now.t).filter((x) => x.deleteObject).length).toBe(2);
  });

  test("shared: more deleted copies than it looks at, before one that is alive: a new file, never a deleted one", () => {
    const { driver, now, stored } = setup("s3", undefined, "unique");
    const ids = Array.from({ length: 70 }, () => stored("image/png").id);
    const shared = setup("s3", now, "shared", driver);
    for (const id of ids.slice(0, 40)) shared.engine.runMutation("files:del", { id });
    expect(shared.stored().id).toBe(ids[40]);
    for (const id of ids.slice(40, 69)) shared.engine.runMutation("files:del", { id });
    expect(ids).not.toContain(shared.stored().id);
  });

  test("a clock that starts at 0 (a test's): a new file is not a deleted one", () => {
    const { store, stored, upload, ready, engine } = setup("s3", { t: 0 });
    const id = stored().id;
    expect(stored().id).toBe(id);
    const uploads = [upload({}).storageId, ready(upload({}).storageId).id];
    engine.runMutation("posts:remove", { id: engine.runMutation("posts:insert", { doc: { title: "x", cover: id } }).value });
    expect([id, ...uploads].map((x) => store.get(x)!.zeroSince)).toEqual([1, 1, 1]);
    expect(store.gcBegin(999)).toEqual([]);
  });

  test("a store or a ticket without a type does not take that of the object that was there", () => {
    const { store, stored, upload } = skipping("unique");
    expect(stored("image/png").contentType).toBe("image/png");
    expect(stored(null, "image/png").contentType).toBe("application/octet-stream");
    expect(stored(null, "application/octet-stream").contentType).toBeNull();
    expect(stored().contentType).toBeNull();
    expect(store.get(upload({ sha256: SHA }).storageId)!.contentType).toBe("application/octet-stream");
    expect(store.get(upload({ sha256: SHA, contentType: "text/plain" }).storageId)!.contentType).toBe("text/plain");
  });
});

describe("collectFiles", () => {
  test("walks objects, arrays, records, unions", () => {
    const s = v.object({
      a: v.file(),
      b: v.array(v.file()),
      c: v.record(v.object({ f: v.optional(v.file()) })),
      d: v.union(v.string(), v.file()),
      e: v.string(),
    }).shape;
    const id = (n: number) => `_storage_01J9Z3${String(n).padStart(20, "0")}`;
    const out = collectFiles(s, { a: id(1), b: [id(2), id(2)], c: { x: { f: id(3) }, y: {} }, d: "not-a-file", e: id(9) });
    expect(out.sort()).toEqual([id(1), id(2), id(2), id(3)]);
    expect(collectFiles(s, { a: id(1), b: [], c: {}, d: id(4), e: "" }).sort()).toEqual([id(1), id(4)]);
  });
});

describe("ctx.storage.generateUploadUrl", () => {
  test("sha256 known: presigned PUT to the content-addressed key with signed headers", () => {
    const { upload, store } = setup();
    const t = upload({ contentType: "image/png", size: 3, sha256: SHA });
    expect(t.storageId).toMatch(/^_storage_[0-9A-Z]{26}$/);
    expect(t.token).toMatch(/^[0-9a-f]{48}$/);
    expect(t.method).toBe("PUT");
    const u = new URL(t.url!);
    expect(u.host).toBe("acct.r2.cloudflarestorage.com");
    expect(u.pathname).toBe(`/ember-app-prod/${fileKey("org:acme", SHA)}`);
    expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;x-amz-checksum-sha256");
    expect(t.headers).toEqual({ "content-type": "image/png", "x-amz-checksum-sha256": btoa(String.fromCharCode(...new Uint8Array(32).fill(0xaa))) });
    const row = store.get(t.storageId)!;
    expect(row).toMatchObject({ state: "pending", sha256: SHA, size: 3, refcount: 0, key: fileKey("org:acme", SHA) });
  });

  test("with a secret the token says which shard gave the ticket, for which file, to who has it", () => {
    const driver = createNodeSqliteDriver();
    setup("proxy", undefined, undefined, driver);
    const store = FileStore.ofDriver(driver, { shard: () => "org:acme", ticketSecret: "s1", signer: proxySigner({ secret: "s1" }) });
    const t = store.generateUploadUrl({}, Date.now());
    const [random] = t.token.split(".");
    expect(t.token).toMatch(/^[0-9a-f]{48}\.[0-9a-f]{64}$/);
    // (Also after a rotation of the secret.)
    expect(isUploadToken(["s2", "s1"], t.shard, t.storageId, t.token)).toBe(true);
    const other = store.generateUploadUrl({}, Date.now());
    for (const [secret, shard, id, token] of [["s2", t.shard, t.storageId, t.token], ["s1", "org:other", t.storageId, t.token], ["s1", t.shard, other.storageId, t.token], ["s1", t.shard, t.storageId, random!], ["s1", t.shard, t.storageId, `${random}.`], ["s1", t.shard, t.storageId, `.${t.token.split(".")[1]}`]] as const) {
      expect(isUploadToken([secret], shard, id, token)).toBe(false);
    }
    expect(store.uploadTarget(t.storageId, t.token).id).toBe(t.storageId);
    expect(() => store.uploadTarget(t.storageId, other.token)).toThrow(/not found/);
  });

  test("a ticket for a file that is there is signed by the secret of now, whatever signed the one it came with", () => {
    const driver = createNodeSqliteDriver();
    setup("proxy", undefined, undefined, driver);
    const by = (secret: string) => FileStore.ofDriver(driver, { shard: () => "org:acme", ticketSecret: secret, knownUploads: "skip", signer: proxySigner({ secret }) });
    const first = by("s0").generateUploadUrl({ sha256: SHA }, Date.now());
    by("s0").markReady(first.storageId, { size: 3, etag: null }, Date.now());
    // Two rotations later the first secret is gone.
    const store = by("s2");
    const again = store.generateUploadUrl({ sha256: SHA }, Date.now());
    expect(again).toMatchObject({ storageId: first.storageId, exists: true });
    expect(isUploadToken(["s2", "s1"], again.shard, again.storageId, again.token)).toBe(true);
    for (const t of [first.token, again.token]) expect(store.uploadTarget(first.storageId, t).id).toBe(first.storageId);
    // The part that is not signed is no token of a signed ticket.
    expect(() => store.uploadTarget(first.storageId, first.token.split(".")[0]!)).toThrow(/not found/);
  });

  test("sha256 unknown or multipart: tmp key; multipart has no URL", () => {
    const { upload, store } = setup();
    const a = upload({ contentType: "text/plain" });
    expect(store.get(a.storageId)!.key).toBe(tmpKey("org:acme", a.storageId));
    expect(a.url).toContain("/t/");
    const m = upload({ size: 60 * 1024 ** 2, multipart: true, sha256: SHA });
    expect(m.url).toBeUndefined();
    expect(m.multipart).toEqual({ partSize: 10 * 1024 ** 2 });
    expect(store.get(m.storageId)).toMatchObject({ multipart: true, key: tmpKey("org:acme", m.storageId) });
  });

  test("bytes that a file of the shard has, waits for or lets go: a ticket like any other, to a key of its own, with the checksum signed", () => {
    const { upload, ready, store, now, engine } = setup();
    const a = upload({ sha256: SHA, size: 3 });
    const own = (what: string) => {
      const t = upload({ sha256: SHA, size: 3 });
      expect(t.exists, what).toBeUndefined();
      expect(new URL(t.url!).pathname, what).toBe(`/ember-app-prod/${tmpKey("org:acme", t.storageId)}`);
      expect(t.headers, what).toEqual(a.headers);
      expect(store.get(t.storageId), what).toMatchObject({ state: "pending", key: tmpKey("org:acme", t.storageId) });
    };
    own("one waits for them");
    ready(a.storageId);
    own("one has them");
    engine.runMutation("files:del", { id: a.storageId });
    own("one that has them was deleted");
    expect(store.gcBegin(now.t).map((x) => x.id)).toEqual([a.storageId]);
    own("their object is being deleted");
    store.gcFinish([a.storageId]);
    expect(store.get(upload({ sha256: SHA, size: 3 }).storageId)!.key).toBe(fileKey("org:acme", SHA));
  });

  test("knownUploads skip: the ticket for content that is ready says so, and there is nothing to send", () => {
    const { upload, ready } = skipping();
    const a = upload({ sha256: SHA, size: 3 });
    ready(a.storageId);
    const b = upload({ sha256: SHA, size: 3 });
    expect(b).toMatchObject({ storageId: a.storageId, exists: true });
    expect(b.url).toBeUndefined();
  });

  test("proxy mode: PUT path on the Worker, HMAC-signed GET", () => {
    const { upload, ready, engine } = setup("proxy");
    const t = upload({ contentType: "text/plain", sha256: SHA });
    expect(t.url).toBe(`https://app.test/api/storage/put?shard=org%3Aacme&id=${t.storageId}&token=${t.token}`);
    ready(t.storageId);
    const url = new URL(engine.runQuery("files:url", { id: t.storageId }).value as string);
    expect(url.pathname).toBe("/api/storage/get");
    const k = url.searchParams.get("k")!;
    expect(k).toBe(fileKey("org:acme", SHA));
    expect(url.searchParams.get("sig")).toBe(proxyGetSignature("s3cr3t", k, Number(url.searchParams.get("exp")), "text/plain", ""));
  });

  test("validates options and needs a signer", () => {
    const { engine } = setup();
    expect(code(() => engine.runMutation("files:upload", { opts: { sha256: "xyz" } }))).toBe("ValidationError");
    expect(code(() => engine.runMutation("files:upload", { opts: { size: -1 } }))).toBe("ValidationError");
    const none = setup(null);
    expect(code(() => none.engine.runMutation("files:upload", { opts: {} }))).toBe("StorageError");
  });
});

describe("getUrl / getMetadata", () => {
  test("null until ready; presigned GET stable inside the 5-minute window", () => {
    const { upload, ready, engine, now } = setup();
    const t = upload({ contentType: "image/png", sha256: SHA });
    expect(engine.runQuery("files:url", { id: t.storageId }).value).toBeNull();
    expect(engine.runQuery("files:meta", { id: t.storageId }).value).toMatchObject({ state: "pending" });
    ready(t.storageId, 1234);
    const a = engine.runQuery("files:url", { id: t.storageId }).value as string;
    expect(new URL(a).searchParams.get("response-content-type")).toBe("image/png");
    now.t += 60_000;
    expect(engine.runQuery("files:url", { id: t.storageId }).value).toBe(a);
    now.t += 5 * 60_000;
    expect(engine.runQuery("files:url", { id: t.storageId }).value).not.toBe(a);
    expect(engine.runQuery("files:meta", { id: t.storageId }).value).toMatchObject({ storageId: t.storageId, size: 1234, contentType: "image/png", state: "ready", sha256: SHA });
    expect(engine.runQuery("files:url", { id: "_storage_nope" }).value).toBeNull();
  });
});

describe("signedWindow: how long one file has one URL (#1040)", () => {
  const H = 3_600_000;
  const at = 1_700_000_000_000;
  /** For how long after the start of a window the answer stays, and the least and the most that a URL is still good for. */
  const window = (ttl: number, s3: boolean) => {
    const { from, seconds } = signedWindow(at, ttl, s3);
    const next = [...Array(24 * 60).keys()].map((m) => from + (m + 1) * 60_000).find((t) => signedWindow(t, ttl, s3).from !== from)!;
    return { same: (next - from) / H, least: seconds - (next - from) / 1000 };
  };

  test("5 minutes up to an hour, then a twelfth of `expiresIn`; good for `expiresIn` after it was asked for", () => {
    for (const s3 of [false, true]) {
      expect(window(60, s3)).toEqual({ same: 1 / 12, least: 60 });
      expect(window(3600, s3)).toEqual({ same: 1 / 12, least: 3600 });
      expect(window(24 * 3600, s3)).toEqual({ same: 2, least: 24 * 3600 });
    }
    expect(window(7 * 86_400, false)).toEqual({ same: 14, least: 7 * 86_400 });
  });

  test("a presigned R2 URL lasts 7 days at most, so one of 7 days is short by the window", () => {
    expect(signedWindow(at, 7 * 86_400, true).seconds).toBe(7 * 86_400);
    expect(window(7 * 86_400, true)).toEqual({ same: 14, least: 7 * 86_400 - 14 * 3600 });
  });

  test("when a value with it is made again: before it ends, never in the window that it is from, and with those that are due soon (#1155)", () => {
    for (const s3 of [false, true]) {
      for (const ttl of [0.5, 1, 59, 60, 600, 3600, 5000, 86_400, 6 * 86_400, 7 * 86_400, 8 * 86_400]) {
        const w = signedWindow(at, ttl, s3);
        for (const now of [w.from, w.from + 1, w.from + w.window * 500, w.from + w.window * 1000 - 1]) {
          const r = signedRead(now, ttl, s3);
          const end = w.from + w.seconds * 1000;
          expect([r.at, r.from]).toEqual([now, w.from]);
          expect(r.due, `${ttl}`).toBeLessThan(end);
          expect(r.due - r.early).toBe(end - r.due);
          expect(r.due).toBeGreaterThan(now);
          // Another URL by then, so nothing is made again for the same one.
          for (const again of [r.early, r.due]) expect(signedWindow(again, ttl, s3).from).toBeGreaterThan(w.from);
        }
      }
    }
    expect(signedRead(at, 3600)).toMatchObject({ due: signedWindow(at).from + 3_600_000 });
  });

  test("the cache may keep the answer for the whole hours that the URL has left, and for one at least", () => {
    const of = (left: number) => signedCacheControl(at / 1000 + left, at);
    expect([60, 3900, 7199, 7200, 86_400].map(of)).toEqual([3600, 3600, 3600, 7200, 86_400].map((s) => `private, max-age=${s}, immutable`));
  });
});

describe("refcounts follow documents in the same transaction", () => {
  test("insert / patch / replace / delete", () => {
    const { upload, ready, refs, engine } = setup();
    const a = upload({ sha256: SHA }).storageId;
    const b = upload({ sha256: SHA2 }).storageId;
    ready(a);
    ready(b);
    const id = engine.runMutation("posts:insert", { doc: { title: "x", cover: a, gallery: [a, b] } }).value as string;
    expect([refs(a), refs(b)]).toEqual([2, 1]);
    engine.runMutation("posts:patch", { id, doc: { gallery: [b] } });
    expect([refs(a), refs(b)]).toEqual([1, 1]);
    engine.runMutation("posts:replace", { id, doc: { title: "y", meta: { avatar: b } } });
    expect([refs(a), refs(b)]).toEqual([0, 1]);
    engine.runMutation("posts:remove", { id });
    expect([refs(a), refs(b)]).toEqual([0, 0]);
  });

  test("a failing mutation rolls refcounts back; unknown files are refused", () => {
    const { upload, refs, engine } = setup();
    const a = upload({ sha256: SHA }).storageId; // pending files can be referenced
    expect(code(() => engine.runMutation("posts:insertThenFail", { doc: { title: "x", cover: a } }))).toBe(undefined);
    expect(refs(a)).toBe(0);
    expect(code(() => engine.runMutation("posts:insert", { doc: { title: "x", cover: "_storage_01J9Z3AAAAAAAAAAAAAAAAAAAA" } }))).toBe("FileNotFound");
  });

  test("delete refuses referenced files; GC two-phase keeps shared objects", () => {
    const { upload, ready, store, engine, now } = setup();
    const a = upload({ sha256: SHA }).storageId;
    ready(a);
    const id = engine.runMutation("posts:insert", { doc: { title: "x", cover: a } }).value as string;
    expect(code(() => engine.runMutation("files:del", { id: a }))).toBe("FileInUse");
    expect(store.nextGcAt()).toBeNull();
    engine.runMutation("posts:remove", { id });
    expect(store.nextGcAt()).toBe(now.t + 1000);
    expect(store.gcBegin(now.t)).toEqual([]); // grace not over
    now.t += 1001;
    const batch = store.gcBegin(now.t);
    expect(batch).toEqual([{ id: a, key: fileKey("org:acme", SHA), deleteObject: true }]);
    // A row in `deleting` cannot be referenced again, and a new upload of the same content avoids its key.
    expect(code(() => engine.runMutation("posts:insert", { doc: { title: "x", cover: a } }))).toBe("FileNotFound");
    const again = upload({ sha256: SHA });
    expect(store.get(again.storageId)!.key).toBe(tmpKey("org:acme", again.storageId));
    store.gcFinish(batch.map((b) => b.id));
    expect(store.get(a)).toBeNull();
  });

  test("explicit delete makes an unreferenced file due immediately", () => {
    const { upload, store, engine, now } = setup();
    const a = upload({ sha256: SHA }).storageId;
    engine.runMutation("files:del", { id: a });
    expect(store.nextGcAt()).toBe(1000);
    expect(store.gcBegin(now.t).map((x) => x.id)).toEqual([a]);
  });

  test("an unreferenced pending upload is kept while its ticket is usable, then collected", () => {
    const { upload, store, now } = setup();
    const a = upload({}).storageId;
    const hold = DEFAULT_URL_TTL_S * 1000 + URL_TIME_WINDOW_MS; // > gcGraceMs (1000)
    expect(store.nextGcAt()).toBe(now.t + hold);
    now.t += 1001; // past the grace period: still uploading, not collectable
    expect(store.gcBegin(now.t)).toEqual([]);
    now.t += hold;
    expect(store.gcBegin(now.t).map((x) => x.id)).toEqual([a]);
  });

  test("a slow upload's grace period restarts when it is confirmed", () => {
    const { upload, ready, store, now } = setup();
    const a = upload({}).storageId;
    now.t += 5000; // the upload took longer than the grace period (1000)
    ready(a);
    expect(store.gcBegin(now.t)).toEqual([]);
    expect(store.nextGcAt()).toBe(now.t + 1000);
    now.t += 1001;
    expect(store.gcBegin(now.t).map((x) => x.id)).toEqual([a]);
  });

  test("objects shared by two rows are only deleted with the last one", () => {
    const { upload, store, now } = setup();
    const a = upload({}).storageId;
    const b = upload({}).storageId;
    // Both tmp uploads turned out to have the same content.
    store.markReady(a, { size: 1, etag: null, sha256: SHA, key: fileKey("org:acme", SHA) }, now.t);
    store.markReady(b, { size: 1, etag: null, sha256: SHA, key: fileKey("org:acme", SHA) }, now.t);
    store.adjust(new Map([[b, 1]]), now.t);
    now.t += 5000;
    expect(store.gcBegin(now.t)).toEqual([{ id: a, key: fileKey("org:acme", SHA), deleteObject: false }]);
  });

  test("fuzz: refcount equals live references after random writes", () => {
    const { upload, ready, refs, engine } = setup();
    const ids = Array.from({ length: 5 }, (_, i) => {
      const t = upload({ sha256: String(i).repeat(64) });
      ready(t.storageId);
      return t.storageId;
    });
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pick = () => ids[Math.floor(rnd() * ids.length)]!;
    const randomDoc = () => {
      const doc: Record<string, unknown> = { title: "t" };
      if (rnd() < 0.6) doc.cover = pick();
      if (rnd() < 0.6) doc.gallery = Array.from({ length: Math.floor(rnd() * 4) }, pick);
      if (rnd() < 0.4) doc.meta = { avatar: rnd() < 0.5 ? null : pick() };
      return doc;
    };
    const live = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < 400; i++) {
      const r = rnd();
      const docs = [...live.keys()];
      if (r < 0.35 || !docs.length) {
        const doc = randomDoc();
        live.set(engine.runMutation("posts:insert", { doc }).value as string, doc);
      } else if (r < 0.55) {
        const id = docs[Math.floor(rnd() * docs.length)]!;
        const doc = randomDoc();
        engine.runMutation("posts:replace", { id, doc });
        live.set(id, doc);
      } else if (r < 0.75) {
        const id = docs[Math.floor(rnd() * docs.length)]!;
        const patch = { gallery: rnd() < 0.3 ? undefined : [pick()] };
        engine.runMutation("posts:patch", { id, doc: patch });
        const d = { ...live.get(id)! };
        if (patch.gallery === undefined) delete d.gallery;
        else d.gallery = patch.gallery;
        live.set(id, d);
      } else if (r < 0.9) {
        const id = docs[Math.floor(rnd() * docs.length)]!;
        engine.runMutation("posts:remove", { id });
        live.delete(id);
      } else {
        try {
          engine.runMutation("posts:insertThenFail", { doc: randomDoc() });
        } catch {
          // rolled back
        }
      }
    }
    const expected = new Map(ids.map((id) => [id, 0]));
    for (const d of live.values()) {
      const all = [d.cover, ...((d.gallery as string[]) ?? []), (d.meta as { avatar?: string } | undefined)?.avatar].filter((x): x is string => typeof x === "string");
      for (const f of all) expected.set(f, expected.get(f)! + 1);
    }
    for (const id of ids) expect(refs(id), id).toBe(expected.get(id));
  });
});

describe("MutationResult.files (the runtime re-arms the file GC alarm only when it is true)", () => {
  test("true when the mutation touched _files, false otherwise", () => {
    const { engine, upload } = setup();
    expect(engine.runMutation("posts:insert", { doc: { title: "no file" } }).files).toBe(false);
    const t = upload({ sha256: SHA, size: 3, contentType: "text/plain" });
    expect(engine.runMutation("files:upload", { opts: { contentType: "text/plain" } }).files).toBe(true);
    // A document with a v.file() field moves a refcount: touched, also through a nested call's shared state.
    expect(engine.runMutation("posts:insert", { doc: { title: "with file", cover: t.storageId } }).files).toBe(true);
  });
});

describe("FileStoreOptions.onWrite (the runtime drops its cached next GC time)", () => {
  test("called by every statement that may write _files, never by a read", () => {
    const { driver, now } = setup();
    let writes = 0;
    const store = FileStore.ofDriver(driver, { shard: () => "org:acme", gcGraceMs: 1000, signer: s3Signer(S3), onWrite: () => void writes++ });
    const wrote = (fn: () => unknown) => {
      const before = writes;
      fn();
      return writes > before;
    };
    const t = store.generateUploadUrl({ sha256: SHA, contentType: "text/plain" }, now.t);
    expect(writes).toBeGreaterThan(0);
    // Reads, whatever their SQL looks like (subqueries, aggregates): no call.
    expect(wrote(() => store.get(t.storageId))).toBe(false);
    expect(wrote(() => store.pendingAt(fileKey("org:acme", SHA)))).toBe(false);
    expect(wrote(() => store.getMetadata(t.storageId))).toBe(false);
    expect(wrote(() => store.nextGcAt())).toBe(false);
    expect(wrote(() => store.stats())).toBe(false);
    // Writes: each one.
    expect(wrote(() => store.markReady(t.storageId, { size: 3, etag: "e" }, now.t))).toBe(true);
    expect(wrote(() => store.adjust(new Map([[t.storageId, 1]]), now.t))).toBe(true);
    expect(wrote(() => store.adjust(new Map([[t.storageId, -1]]), now.t))).toBe(true);
    expect(wrote(() => store.delete(t.storageId, now.t))).toBe(true);
    now.t += 60_000;
    expect(wrote(() => store.gcBegin(now.t))).toBe(true);
    expect(wrote(() => store.register({ sha256: SHA2, size: 1, contentType: null, etag: null }, now.t))).toBe(true);
  });
});

describe("storedFileHeaders", () => {
  const shown = (type: string | null | undefined, download?: string) => storedFileHeaders(type, download)["content-disposition"] === undefined;

  test("shows a closed list of types and sends every other as a download, always with the policy", () => {
    for (const t of ["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm", "audio/mpeg", "application/pdf", "text/plain", "text/plain; charset=utf-8", 'text/plain; charset="utf-8"', "IMAGE/PNG", "  image/png  ", "text/plain;"]) {
      expect([t, shown(t)]).toEqual([t, true]);
      expect(storedFileHeaders(t)["content-type"]).toBe(t.trim());
    }
    // Known, and able to run a script or to be read as something that can.
    for (const t of ["text/html", "TEXT/HTML; charset=utf-8", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/xml", "application/atom+xml", "text/css", "text/typescript", "text/markdown", "multipart/x-mixed-replace; boundary=x", "message/rfc822", "application/octet-stream", "image/x-unknown", "image/png+xml", "video/x-html"]) {
      expect([t, shown(t)]).toEqual([t, false]);
      expect(storedFileHeaders(t)["content-type"]).toBe(t);
    }
    // Not one type: never repeated to a browser.
    for (const t of [null, undefined, "", " ", "png", "image/", "/png", "image/png, text/html", "text/html, image/png", "image/png text/html", "image/png;text/html", "image/png\ntext/html", "image/png; x=\"a,b\"", "image/*", "*/*", "text/plain; charset", "image/png\u0000", "text/plain;\ncharset=utf-8", "text/plain;\u2028charset=utf-8", "text/plain\r\n;"]) {
      expect([t, shown(t)]).toEqual([t, false]);
      expect(storedFileHeaders(t)["content-type"]).toBe("application/octet-stream");
    }
    for (const t of ["image/png", "text/html", null]) expect(storedFileHeaders(t)).toMatchObject({ "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; media-src 'self'; sandbox" });
  });

  test("a script's type is repeated only where the caller says that scripts are its own", () => {
    for (const t of ["text/javascript", "Application/JavaScript; charset=utf-8", "application/x-javascript", "text/ecmascript", "application/x-ecmascript", "text/jscript", "text/livescript", "text/javascript1.5"]) {
      expect([t, storedFileHeaders(t)["content-type"]]).toEqual([t, "application/octet-stream"]);
      expect(storedFileHeaders(t, undefined, { scripts: true })).toEqual({ ...storedFileHeaders(t), "content-type": t });
    }
  });

  test("a ticket refuses a type that no header can carry", () => {
    const { upload } = setup();
    for (const contentType of ["text/plain\r\nx: y", "text/plain;\u2028charset=utf-8", "text/pl\u0000ain", "text/\u{1f600}"]) {
      expect(() => upload({ contentType })).toThrow(/bad contentType/);
    }
    expect(upload({ contentType: 'text/plain;\tname="caf\u00e9"' }).url).toBeTruthy();
  });

  test("S3 mode: an upload whose ticket has no type is shown by the type that its object had, if that is on the list", () => {
    const { upload, store, engine, now } = setup();
    const query = (type?: string) => {
      const id = upload({}).storageId;
      store.markReady(id, { size: 1, etag: null, ...(type ? { contentType: type } : {}) }, now.t);
      const u = new URL(engine.runQuery("files:url", { id }).value as string);
      return [u.searchParams.get("response-content-type"), u.searchParams.get("response-content-disposition")];
    };
    expect(query("image/png")).toEqual(["image/png", null]);
    expect(query("text/html")).toEqual(["text/html", "attachment"]);
    expect(query("application/octet-stream")).toEqual(["application/octet-stream", "attachment"]);
    expect(query()).toEqual([null, "attachment"]);
  });

  test("a download name makes any type a download, under that name", () => {
    for (const t of ["image/png", "text/html", null]) expect(storedFileHeaders(t, 'a "b".pdf')["content-disposition"]).toBe(`attachment; filename="a _b_.pdf"; filename*=UTF-8''a%20%22b%22.pdf`);
  });

  test("presigned URLs ask R2 for the same type and disposition", () => {
    const signer = s3Signer({ accountId: "acct", bucket: "b", credentials: { accessKeyId: "AK", secretAccessKey: "SK" } });
    const ask = (contentType: string | null, download?: string) => {
      const q = new URL(signer.getUrl("f/x/y", { contentType, ...(download ? { download } : {}), now: 0, expiresIn: 60 })).searchParams;
      return [q.get("response-content-type"), q.get("response-content-disposition")];
    };
    expect(ask("image/png")).toEqual(["image/png", null]);
    expect(ask("text/html")).toEqual(["text/html", "attachment"]);
    expect(ask("text/javascript")).toEqual(["text/javascript", "attachment"]);
    expect(ask("text/plain;\nx=y")).toEqual(["application/octet-stream", "attachment"]);
    expect(ask("image/png, text/html")).toEqual(["application/octet-stream", "attachment"]);
    expect(ask(null)).toEqual([null, "attachment"]);
    expect(ask("image/png", "a.png")).toEqual(["image/png", contentDisposition("a.png")]);
  });
});
