// `defineApp({ storage: { deleteInUse } })` (#242): a file that documents name goes with `ctx.storage.delete`, as in Convex, and stays
// gone, whoever goes on naming it: writes, the recount, an import, an export, the collector.
import { describe, expect, test } from "vitest";
import {
  createEngine,
  defineSchema,
  defineTable,
  EmberError,
  FileStore,
  makeConvexId,
  mutationGeneric as mutation,
  queryGeneric as query,
  s3Signer,
  seededRandom,
  v,
  type DeleteInUse,
  type FileStoreOptions,
  type RowChange,
} from "../src/index.ts";
import { recountFiles } from "../src/rebuild.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const T0 = 1_700_000_000_000;
const DAY = 24 * 3_600_000 + 1;
const [A, B] = ["a".repeat(64), "b".repeat(64)];

const schema = defineSchema({ tables: { posts: defineTable({ title: v.string(), cover: v.optional(v.file()), gallery: v.optional(v.array(v.file())) }) } });
const swallowed = (fn: () => void): string => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return (e as EmberError).code;
  }
};
const functions = {
  files: {
    del: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.delete(id) }),
    refuse: mutation({ args: { id: v.string(), inUse: v.unsafeAny() }, handler: (ctx, { id, inUse }) => swallowed(() => ctx.storage.delete(id, { inUse })) }),
    see: query({ args: { id: v.string() }, handler: (ctx, { id }) => [ctx.storage.getUrl(id) !== null, ctx.storage.getMetadata(id)?.state ?? null] }),
    /** What each step sees, in one transaction. */
    steps: mutation({
      args: { id: v.string(), post: v.string() },
      handler: (ctx, { id, post }) => {
        const there = () => [ctx.storage.getUrl(id) !== null, ctx.storage.getMetadata(id) !== null];
        const before = there();
        const first = swallowed(() => ctx.storage.delete(id));
        const after = there();
        const second = swallowed(() => ctx.storage.delete(id));
        ctx.db.delete(post as never);
        return { before, first, after, second, end: there() };
      },
    }),
    undone: mutation({
      args: { id: v.string() },
      handler: (ctx, { id }): void => {
        ctx.storage.delete(id);
        throw new Error("boom");
      },
    }),
  },
  posts: {
    insert: mutation({ args: { doc: v.unsafeAny() }, handler: (ctx, { doc }) => ctx.db.insert("posts", doc) }),
    patch: mutation({ args: { id: v.string(), doc: v.unsafeAny() }, handler: (ctx, { id, doc }) => ctx.db.patch(id as never, doc as never) }),
    replace: mutation({ args: { id: v.string(), doc: v.unsafeAny() }, handler: (ctx, { id, doc }) => ctx.db.replace(id as never, doc as never) }),
    remove: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.delete(id as never) }),
    covers: query({ args: {}, handler: (ctx) => ctx.db.query("posts").collect().map((p) => p.cover ?? null) }),
  },
};

function setup(deleteInUse: DeleteInUse | null = "allow", driver = createNodeSqliteDriver(), more: Partial<FileStoreOptions> = {}) {
  const now = { t: T0 };
  const told: string[] = [];
  const storage: FileStoreOptions = {
    shard: () => "org:acme",
    fileIds: "unique",
    unreferenced: "keep",
    signer: s3Signer({ accountId: "acct", bucket: "files", credentials: { accessKeyId: "AK", secretAccessKey: "SK" } }),
    onDelete: (_id, found) => void told.push(found),
    ...(deleteInUse ? { deleteInUse } : {}),
    ...more,
  };
  const engine = createEngine({ schema, functions, driver, now: () => now.t, storage });
  engine.migrate();
  const store = FileStore.ofDriver(driver, storage);
  const run = (name: string, args: Record<string, unknown> = {}) => engine.runMutation(name, args).value as never;
  const read = (name: string, args: Record<string, unknown> = {}) => engine.runQuery(name, args).value as never;
  const code = (fn: () => unknown) => {
    try {
      fn();
      return "ok";
    } catch (e) {
      return (e as EmberError).code;
    }
  };
  const add = (sha256 = A) => store.register({ sha256, size: 3, contentType: "text/plain", etag: null }, now.t).id;
  const row = (id: string) => driver.exec(`SELECT "refcount", "state", "zero_since" AS zero FROM _files WHERE "id" = ?`, id).rows[0] ?? null;
  const deleted = () => driver.exec(`SELECT "id" FROM _files_deleted ORDER BY "id"`).rows.map((r) => r.id);
  /** A turn of the collector: the files it took, and the objects. */
  const collect = (at = now.t) => {
    const due = store.gcBegin(at);
    store.gcFinish(due.map((d) => d.id));
    return due.map((d) => [d.id, d.deleteObject]);
  };
  const recount = () => {
    const out: { missing?: unknown } = {};
    driver.transaction(() => recountFiles(driver, schema.manifest, { missing: (m) => void (out.missing = m) }));
    return out;
  };
  return { driver, engine, store, now, told, run, read, code, add, row, deleted, collect, recount };
}
/** A row with these numbers waits for the next turn of the collector, whatever names it. */
const GONE = { refcount: 0, state: "ready", zero: 0 };

describe("a file that documents name", () => {
  for (const rule of [null, "refuse"] as const) {
    test(`${rule ?? "nothing said"}: it is refused, and of an unknown one nothing is said`, () => {
      const t = setup(rule);
      const id = t.add();
      const post = t.run("posts:insert", { doc: { title: "a", cover: id } });
      expect(t.code(() => t.run("files:del", { id }))).toBe("FileInUse");
      expect(t.row(id)).toMatchObject({ refcount: 1, zero: null });
      t.run("posts:remove", { id: post });
      t.run("files:del", { id });
      t.run("files:del", { id });
      t.run("files:del", { id: "_storage_unknown" });
      // As before: such a file is there until its turn, and a document that names it before that keeps it.
      expect(t.read("files:see", { id })).toEqual([true, "ready"]);
      t.run("posts:insert", { doc: { title: "b", cover: id } });
      expect([t.row(id), t.deleted(), t.told]).toEqual([{ refcount: 1, state: "ready", zero: null }, [], []]);
    });
  }

  test("allow: one transaction sees it go; the second delete throws", () => {
    const t = setup();
    const id = t.add();
    const post = t.run("posts:insert", { doc: { title: "a", cover: id } });
    expect(t.run("files:steps", { id, post })).toEqual({ before: [true, true], first: "ok", after: [false, false], second: "FileNotFound", end: [false, false] });
    expect(t.row(id)).toEqual(GONE);
    expect(t.told).toEqual(["named", "none"]);
    expect(t.collect()).toEqual([[id, true]]);
    expect(t.code(() => t.run("files:del", { id }))).toBe("FileNotFound");
    expect(t.code(() => t.run("files:del", { id: "_storage_unknown" }))).toBe("FileNotFound");
  });

  test("allow: caught, and the row in a later transaction: the file is gone, not kept for ever", () => {
    const t = setup();
    const id = t.add();
    const post = t.run("posts:insert", { doc: { title: "a", cover: id, gallery: [id, id] } });
    expect(t.row(id)).toMatchObject({ refcount: 3 });
    t.run("files:del", { id });
    expect([t.row(id), t.read("files:see", { id }), t.read("posts:covers")]).toEqual([GONE, [false, null], [id]]);
    t.now.t += 1;
    t.run("posts:remove", { id: post });
    expect(t.row(id)).toEqual(GONE);
    expect(t.collect()).toEqual([[id, true]]);
  });

  test("allow: a transaction that fails deletes nothing", () => {
    const t = setup();
    const id = t.add();
    t.run("posts:insert", { doc: { title: "a", cover: id } });
    expect(() => t.run("files:undone", { id })).toThrow("boom");
    expect([t.row(id), t.deleted(), t.read("files:see", { id })]).toEqual([{ refcount: 1, state: "ready", zero: null }, [], [true, "ready"]]);
    expect(t.collect(T0 + 2 * DAY)).toEqual([]);
  });

  test("allow: whatever is written of it, before and after its turn, works and brings nothing back", () => {
    for (const taken of [false, true]) {
      const t = setup();
      const id = t.add();
      const [one, two, three] = ["1", "2", "3"].map((title) => t.run("posts:insert", { doc: { title, cover: id } }) as string);
      t.run("files:del", { id });
      if (taken) expect(t.collect()).toEqual([[id, true]]);
      const left = taken ? null : GONE;
      t.run("posts:patch", { id: one, doc: { title: "x" } });
      t.run("posts:patch", { id: one, doc: { cover: id } });
      t.run("posts:replace", { id: two, doc: { title: "y", cover: id } });
      t.run("posts:replace", { id: two, doc: { title: "y", gallery: [id, id] } });
      t.run("posts:patch", { id: three, doc: { cover: undefined } });
      expect(t.row(id), String(taken)).toEqual(left);
      // Newly named, also beside a file that is there, whose count is right.
      const alive = t.add(B);
      const post = t.run("posts:insert", { doc: { title: "n", cover: id, gallery: [alive, id, alive] } });
      expect([t.row(id), t.row(alive)]).toEqual([left, { refcount: 2, state: "ready", zero: null }]);
      for (const p of [one, two, three, post]) t.run("posts:remove", { id: p });
      expect(t.row(id)).toEqual(left);
      expect(t.read("files:see", { id })).toEqual([false, null]);
      expect(t.collect(T0 + 2 * DAY)).toEqual(taken ? [] : [[id, true]]);
      expect(t.deleted()).toEqual([id]);
      // One that this shard never had is no such id: another shard's, or none.
      expect(t.code(() => t.run("posts:insert", { doc: { title: "z", cover: "_storage_01HZZZZZZZZZZZZZZZZZZZZZZZ" } }))).toBe("FileNotFound");
    }
  });

  test("allow: the object stays while another file has its bytes, and bytes that come again are a new file", () => {
    const t = setup();
    const [id, copy] = [t.add(), t.add()];
    t.run("posts:insert", { doc: { title: "a", cover: id } });
    t.run("posts:insert", { doc: { title: "b", cover: copy } });
    t.run("files:del", { id });
    expect(t.collect()).toEqual([[id, false]]);
    expect(t.read("files:see", { id: copy })).toEqual([true, "ready"]);
    // Between the delete and its turn the object is there, and a new file has it.
    t.run("files:del", { id: copy });
    expect(t.store.stored(A)).toBe("deleted");
    const again = t.add();
    expect(again).not.toBe(copy);
    expect(t.collect()).toEqual([[copy, false]]);
    expect([t.row(again), t.store.stored(A)]).toEqual([{ refcount: 0, state: "ready", zero: T0 }, "kept"]);
  });

  test("allow: an upload that nobody finished, or that failed", () => {
    const t = setup();
    const ticket = () => t.store.generateUploadUrl({}, t.now.t).storageId;
    const [pending, failed, named] = [ticket(), ticket(), ticket()];
    t.run("posts:insert", { doc: { title: "a", cover: named } });
    t.store.markFailed(failed, t.now.t);
    t.store.markFailed(named, t.now.t);
    t.run("files:del", { id: pending });
    // The bytes come after all: it stays deleted.
    t.store.markReady(pending, { size: 3, etag: null, sha256: A }, t.now.t);
    expect([t.row(pending), t.read("files:see", { id: pending })]).toEqual([GONE, [false, null]]);
    // An upload that failed is no file; a document that named it before may still let it go.
    expect(t.code(() => t.run("files:del", { id: failed }))).toBe("FileNotFound");
    expect(t.code(() => t.run("posts:insert", { doc: { title: "b", cover: failed } }))).toBe("FileNotFound");
    t.run("files:del", { id: named });
    expect(t.row(named)).toMatchObject({ refcount: 0, zero: 0 });
    expect(new Set(t.collect().map(([id]) => id))).toEqual(new Set([pending, failed, named]));
  });

  test("`inUse: \"refuse\"` is the default's delete, in an app with \"allow\"", () => {
    const t = setup();
    const [id, free] = [t.add(), t.add(B)];
    const post = t.run("posts:insert", { doc: { title: "a", cover: id } });
    const refuse = (id: string, inUse: unknown = "refuse") => t.run("files:refuse", { id, inUse });
    expect([refuse(id), t.row(id)]).toEqual(["FileInUse", { refcount: 1, state: "ready", zero: null }]);
    expect([refuse("_storage_unknown"), refuse(free), refuse(free)]).toEqual(["ok", "ok", "ok"]);
    // What it deletes is gone as any other.
    t.run("posts:patch", { id: post, doc: { gallery: [free] } });
    expect([t.row(free), t.read("files:see", { id: free })]).toEqual([GONE, [false, null]]);
    for (const x of ["allow", "", null, 1]) expect(refuse(id, x), String(x)).toBe("ValidationError");
    expect(t.told).toEqual(["unnamed"]);
  });

  test.each(["refuse", "allow"] as const)("a query that reads a file depends on it (%s)", (rule) => {
    const t = setup(rule);
    const [id, other] = [t.add(), t.add(B)];
    const moved = (x: string) => [{ table: "_files", id: x, before: { _id: x }, after: { _id: x } } as unknown as RowChange];
    const { readSet } = t.engine.runQuery("files:see", { id });
    expect([t.engine.matches(readSet, moved(id)), t.engine.matches(readSet, moved(other))]).toEqual([true, false]);
  });
});

describe("the rule changes, or the release", () => {
  test("from \"allow\" to \"refuse\": what was deleted stays so, and is named no more", () => {
    const t = setup();
    const id = t.add();
    const post = t.run("posts:insert", { doc: { title: "a", cover: id } });
    t.run("files:del", { id });
    const after = setup("refuse", t.driver);
    expect(after.read("files:see", { id })).toEqual([false, null]);
    after.run("posts:patch", { id: post, doc: { title: "b" } });
    for (const gone of [false, true]) {
      expect(after.code(() => after.run("posts:insert", { doc: { title: "c", cover: id } })), String(gone)).toBe("FileNotFound");
      after.run("files:del", { id });
      if (!gone) expect(after.collect()).toEqual([[id, true]]);
    }
    after.run("posts:remove", { id: post });
  });

  test("from \"refuse\" to \"allow\": a file that was deleted, and waits for its turn, is gone too", () => {
    const t = setup("refuse");
    const [id, never] = [t.add(), t.add(B)];
    t.run("files:del", { id });
    const after = setup("allow", t.driver);
    expect(after.read("files:see", { id })).toEqual([false, null]);
    expect(after.code(() => after.run("files:del", { id }))).toBe("FileNotFound");
    const post = after.run("posts:insert", { doc: { title: "a", cover: id } });
    expect([after.row(id), after.deleted()]).toEqual([GONE, [id]]);
    after.collect();
    after.run("posts:replace", { id: post, doc: { title: "b", cover: id } });
    after.run("posts:insert", { doc: { title: "c", cover: id } });
    expect(after.row(never)).toMatchObject({ zero: T0 });
  });

  test("a file that an older release brought back from a backup is alive, though its id is still in the record", () => {
    const t = setup();
    const [id, own] = [t.add(), t.add(B)];
    const post = t.run("posts:insert", { doc: { title: "a", cover: id } });
    const file = t.engine.importer.page("_storage", 0, 100).docs.filter((f) => (f as { id: string }).id === id);
    t.run("files:del", { id });
    t.collect();
    expect([t.engine.importer.page("posts", 0, 100).deleted, t.deleted()]).toEqual([[id], [id]]);
    // That release knows no record: it leaves it as it is.
    t.engine.importer.files(file as never);
    t.recount();
    t.driver.exec(`INSERT INTO _files_deleted ("id", "at") VALUES (?, 1)`, id);

    const LIVE = { refcount: 1, state: "ready", zero: null };
    const page = t.engine.importer.page("posts", 0, 100);
    expect([page.refs, page.deleted]).toEqual([[id], undefined]);
    const files = t.engine.importer.page("_storage", 0, 100).docs as Array<{ id: string }>;
    expect([files.map((f) => f.id).sort(), t.engine.importer.describe().files, t.engine.importer.hash("_storage", 0).count]).toEqual([[id, own].sort(), 2, 2]);
    expect(t.engine.importer.files([], [id])).toEqual({ written: 0, here: [id] });
    // The recount counts it: with the stale count, the collector would take a file that a document names.
    for (const stale of [0, 7]) {
      t.driver.exec(`UPDATE _files SET "refcount" = ?, "zero_since" = ? WHERE "id" = ?`, stale, stale ? null : 1, id);
      expect([t.recount(), t.row(id)], String(stale)).toEqual([{}, LIVE]);
    }
    for (const rule of ["allow", "refuse"] as const) {
      const now = setup(rule, t.driver);
      expect(now.read("files:see", { id }), rule).toEqual([true, "ready"]);
      const more = now.run("posts:insert", { doc: { title: "b", cover: id } });
      expect(now.row(id)).toEqual({ ...LIVE, refcount: 2 });
      now.run("posts:remove", { id: more });
      now.engine.importer.begin({ tables: ["posts"] });
      now.engine.importer.documents("posts", page.docs as never);
      now.engine.importer.finish();
      expect([now.row(id), now.collect(T0 + 2 * DAY)], rule).toEqual([LIVE, []]);
    }
    // Deleted once more, it is dead once more. (By an engine of its own: the import above wrote the table again.)
    const last = setup("allow", t.driver);
    last.run("files:del", { id });
    expect([last.row(id), last.read("files:see", { id }), last.recount(), last.engine.importer.page("posts", 0, 100).deleted]).toEqual([GONE, [false, null], {}, [id]]);
    last.run("posts:remove", { id: post });
  });

  test("a file of the record that the collector took by itself, as nobody named it, is gone from the first step of its turn", () => {
    const t = setup();
    const id = t.add();
    t.run("files:del", { id });
    // (As an older release left it that brought the file back, and lets go of what nobody names after 24 hours.)
    t.driver.exec(`UPDATE _files SET "zero_since" = ? WHERE "id" = ?`, T0, id);
    expect([t.read("files:see", { id }), t.store.wasDeleted(id)]).toEqual([[true, "ready"], false]);
    t.driver.exec(`UPDATE _files SET "state" = 'deleting' WHERE "id" = ?`, id);
    for (const turn of ["under way", "done"]) {
      expect(t.store.wasDeleted(id), turn).toBe(true);
      expect(t.code(() => t.run("posts:insert", { doc: { title: turn, cover: id } })), turn).toBe("ok");
      t.store.gcFinish([id]);
      expect(t.row(id)).toBeNull();
    }
  });

  test("a query says that it read a file, whatever became of it, or if there never was one", () => {
    const t = setup();
    const [id, kept] = [t.add(), t.add(B)];
    t.run("files:del", { id });
    const read = (rule: DeleteInUse, x: string) => setup(rule, t.driver).engine.runQuery("files:see", { id: x }).readSet!.filter((r) => r.table === "_files").length;
    for (const taken of [false, true]) {
      if (taken) t.collect();
      expect([read("refuse", id), read("refuse", kept), read("refuse", "nothing")], String(taken)).toEqual([2, 2, 2]);
    }
    expect([read("allow", id), read("allow", kept)]).toEqual([2, 2]);
  });

  test("a shard that an older release made has no such table, and gets it", () => {
    const driver = setup("refuse").driver;
    driver.exec(`DROP TABLE _files_deleted`);
    // (The recount may come before anything makes it.)
    driver.transaction(() => recountFiles(driver, schema.manifest));
    const t = setup("allow", driver);
    const id = t.add();
    t.run("posts:insert", { doc: { title: "a", cover: id } });
    t.run("files:del", { id });
    expect(t.deleted()).toEqual([id]);
  });
});

describe("documents that name a deleted file are normal data", () => {
  test("the recount brings nothing back, and lacks nothing", () => {
    for (const taken of [false, true]) {
      const t = setup();
      const [id, kept] = [t.add(), t.add(B)];
      t.run("posts:insert", { doc: { title: "a", cover: id, gallery: [kept, id] } });
      t.run("files:del", { id });
      if (taken) t.collect();
      expect(t.recount(), String(taken)).toEqual({});
      expect([t.row(id), t.row(kept)]).toEqual([taken ? null : GONE, { refcount: 1, state: "ready", zero: null }]);
      expect(t.collect(T0 + 2 * DAY)).toEqual(taken ? [] : [[id, true]]);
      // One that is lost, not deleted, is still said.
      t.driver.exec(`DELETE FROM _files WHERE "id" = ?`, kept);
      expect(t.recount()).toEqual({ missing: { count: 1, ids: [kept] } });
    }
  });

  test("an export says so, and an import of it keeps the id, dead", () => {
    const from = setup();
    const [waits, taken, kept] = [from.add(), from.add(), from.add(B)];
    from.run("posts:insert", { doc: { title: "a", cover: taken, gallery: [kept] } });
    from.run("files:del", { id: taken });
    from.collect();
    from.run("posts:insert", { doc: { title: "b", cover: waits } });
    from.run("files:del", { id: waits });
    const page = from.engine.importer.page("posts", 0, 100);
    expect([page.refs, [...page.deleted!].sort()]).toEqual([[kept], [waits, taken].sort()]);
    const files = from.engine.importer.page("_storage", 0, 100).docs as Array<{ id: string }>;
    expect([files.map((f) => f.id), from.engine.importer.describe().files, from.engine.importer.hash("_storage", 0).count]).toEqual([[kept], 1, 1]);
    // (One that is deleted after its document was read.)
    expect(from.engine.importer.page("_blobs", 0, 100, [taken, "x"])).toEqual({ docs: [], next: null, deleted: [taken] });
    expect(from.engine.importer.page("_blobs", 0, 100, ["x"])).toEqual({ docs: [], next: null });

    const to = setup();
    to.engine.importer.begin({ tables: ["posts"] });
    to.engine.importer.documents("posts", page.docs as never);
    to.engine.importer.files(files as never, page.deleted);
    expect(to.engine.importer.finish().missingFiles).toBeUndefined();
    expect([to.deleted(), to.row(kept)]).toEqual([[waits, taken].sort(), { refcount: 1, state: "ready", zero: null }]);
    to.run("posts:insert", { doc: { title: "c", cover: taken } });
    expect(to.code(() => to.run("files:del", { id: taken }))).toBe("FileNotFound");
  });

  test("an import does not wait for the collector's turn of it, nor take a file that is here for deleted; with its bytes it is back", () => {
    const t = setup();
    const [id, kept] = [t.add(), t.add(B)];
    t.run("posts:insert", { doc: { title: "a", cover: id, gallery: [kept] } });
    const docs = t.engine.importer.page("posts", 0, 100).docs;
    const files = t.engine.importer.page("_storage", 0, 100).docs;
    t.run("files:del", { id });
    const load = () => {
      t.engine.importer.begin({ tables: ["posts"] });
      t.engine.importer.documents("posts", docs as never);
    };
    load();
    expect(t.engine.importer.files([], [kept, id])).toEqual({ written: 0, here: [kept] });
    expect([t.row(id), t.row(kept), t.deleted()]).toEqual([GONE, { refcount: 1, state: "ready", zero: null }, [id]]);
    // In the middle of its turn.
    const due = t.store.gcBegin(t.now.t);
    expect(due.map((d) => d.id)).toEqual([id]);
    load();
    expect(t.engine.importer.finish().missingFiles).toBeUndefined();
    expect(t.row(id)).toMatchObject({ state: "deleting", refcount: 0 });
    t.store.gcFinish([id]);
    expect(t.row(id)).toBeNull();
    t.engine.importer.files(files as never);
    t.engine.importer.finish();
    expect([t.row(id), t.deleted(), t.read("files:see", { id })]).toEqual([{ refcount: 1, state: "ready", zero: null }, [], [true, "ready"]]);
    for (const bad of [[""], [1], [null]]) expect(t.code(() => t.engine.importer.files([], bad as never))).toBe("ValidationError");
  });

  test("from Convex: ids of files that it had deleted already", () => {
    const t = setup();
    const id = makeConvexId(28, seededRandom(3));
    t.engine.importer.begin({ foreignIds: { convex: { 10021: "posts" } }, tables: ["posts"] });
    t.engine.importer.documents("posts", [{ _id: makeConvexId(10021, seededRandom(4)), _creationTime: 1, title: "a", cover: id }] as never);
    t.engine.importer.files([], [id]);
    expect(t.engine.importer.finish().missingFiles).toBeUndefined();
    t.run("posts:insert", { doc: { title: "b", cover: id } });
    expect(t.read("posts:covers")).toEqual([id, id]);
  });
});

describe("onChange", () => {
  // Any order of what can become of a few files: whenever a query's answer changes, but by its own document's write, the file is named.
  test.each(["refuse", "allow"] as const)("names each file whose answer changes, and others only where nothing says who heard of it (%s)", (rule) => {
    const seen = { changed: 0, still: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const random = seededRandom(seed);
      const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
      const changed: string[] = [];
      const t = setup(rule, undefined, { unreferenced: pick(["collect", "keep"]), onChange: (ids) => void changed.push(...ids) });
      const posts = new Map<string, string>();
      const files: string[] = [];
      /** Deleted with no record of it, by `only: "abandoned"` or as a stuck upload: told then, and once more as the collector takes it. */
      const twice = new Set<string>();
      const answers = () => new Map(files.map((id) => [id, JSON.stringify(t.read("files:see", { id }))]));
      const steps: Record<string, (id: string) => unknown> = {
        upload: () => files.push(t.driver.transaction(() => t.store.generateUploadUrl(pick([{}, { collect: "abandoned" }]), t.now.t).storageId)),
        store: () => files.push(t.store.register({ sha256: pick([A, B]), size: 3, contentType: null, etag: null, ...pick([{}, { collect: "abandoned" as const }]) }, t.now.t).id),
        ready: (id) => t.store.markReady(id, { size: 3, etag: "e", sha256: pick([A, B]) }, t.now.t),
        fail: (id) => t.store.markFailed(id, t.now.t),
        del: (id) => t.run("files:del", { id }),
        undone: (id) => t.run("files:undone", { id }),
        abandon: (id) => (t.store.delete(id, t.now.t, { only: "abandoned" }), rule === "allow" && twice.add(id)),
        stuck: (id) => (t.store.collectStuck([id], { olderThan: t.now.t, now: t.now.t }), rule === "allow" && twice.add(id)),
        name: (id) => posts.set(t.run("posts:insert", { doc: { title: "x", cover: id } }), id),
        letGo: (id) => [...posts].filter(([, of]) => of === id).forEach(([post]) => (t.run("posts:remove", { id: post }), posts.delete(post))),
        collect: () => {
          const due = t.store.gcDue(t.now.t).map((f) => f.id);
          expect(t.collect().map(([id]) => id).sort(), "what it said that it would take").toEqual(due.sort());
        },
        later: () => (t.now.t += pick([1, DAY])),
      };
      for (let n = 0; n < 40; n++) {
        const step = files.length ? pick(Object.keys(steps)) : "upload";
        const id = pick(files);
        const before = answers();
        changed.length = 0;
        try {
          steps[step]!(id);
        } catch (e) {
          // (A refusal, as `FileInUse`, is an answer.)
          if (!(e instanceof EmberError) && String(e) !== "Error: boom") throw e;
        }
        const after = answers();
        for (const [of, was] of before) {
          const where = `seed ${seed}, step ${n}: ${step} of ${id}, ${of}: ${was} -> ${after.get(of)}`;
          if (after.get(of) !== was) (seen.changed++, expect(changed, where).toContain(of));
          else if (changed.includes(of) && step !== "undone") (seen.still++, expect(step === "collect" && twice.has(of) || was === "[false,null]" && step === "del", where).toBe(true));
        }
      }
    }
    expect(seen.changed).toBeGreaterThan(200);
    // With "refuse" nobody is told for nothing.
    if (rule === "refuse") expect(seen.still).toBe(0);
  });

  test("unreferenced keep: a turn takes what it said before, also behind more files than it keeps at once", () => {
    const t = setup("refuse");
    for (let n = 0; n < 501; n++) (t.add(), t.now.t++);
    const mine = t.store.register({ sha256: B, size: 3, contentType: null, etag: null, collect: "unused" }, t.now.t).id;
    t.now.t += DAY;
    const took: unknown[] = [];
    for (let turn = 0; turn < 3; turn++) {
      const due = t.store.gcDue(t.now.t);
      expect(t.collect().map(([id]) => id), `turn ${turn}`).toEqual(due.map((f) => f.id));
      took.push(...due);
    }
    expect(took).toEqual([{ id: mine, seen: true }]);
    expect(t.store.nextGcAt()).toBeNull();
  });
});
