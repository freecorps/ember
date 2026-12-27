// While an import is open (import-window.ts, contracts.md "Files", "While an import is open"): documents are written and not counted, and
// nothing that a document names may go for want of a reference. How that ends: by `finish()`, by itself, and after an older runtime.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  BLOB_GRACE_MS,
  BlobBodies,
  countRefs,
  createEngine,
  defineSchema,
  defineTable,
  FileStore,
  IMPORT_IDLE_MS,
  makeId,
  mutationGeneric as mutation,
  newStorageId,
  settlesAt,
  v,
  type EmberError,
  type FileStoreOptions,
  type SqlDriver,
} from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const SHARD = "org:acme";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;
const any = v.unsafeAny;

const tables = {
  docs: defineTable({ n: v.number(), file: v.optional(v.file()), list: v.optional(v.array(v.object({ file: v.file() }))) }).aggregate("total", { by: ["n"], count: true }),
  notes: defineTable({ body: v.blob() }),
  plain: defineTable({ x: v.number() }),
};
const functions = {
  t: {
    insert: mutation({ args: { table: any(), doc: any() }, handler: ((ctx: any, { table, doc }: any) => ctx.db.insert(table, doc)) as never }),
    remove: mutation({ args: { id: any() }, handler: ((ctx: any, { id }: any) => ctx.db.delete(id)) as never }),
    copy: mutation({ args: { id: any() }, handler: ((ctx: any, { id }: any) => ctx.db.insert("notes", { body: ctx.db.get(id).body })) as never }),
    del: mutation({ args: { id: any() }, handler: ((ctx: any, { id }: any) => ctx.storage.delete(id)) as never }),
  },
};

function setup(o: { driver?: SqlDriver; storage?: Partial<FileStoreOptions>; tables?: Partial<typeof tables> } = {}) {
  const driver = o.driver ?? createNodeSqliteDriver();
  const storage: FileStoreOptions = { shard: () => SHARD, signer: null, ...o.storage };
  const engine = createEngine({ schema: defineSchema({ tables: (o.tables ?? tables) as typeof tables }), functions: functions as never, driver, now: () => Date.now(), storage });
  engine.migrate();
  const store = FileStore.ofDriver(driver, { countRefs: (id) => countRefs(driver, engine.manifest, id), ...storage });
  const sql = (s: string, ...p: Array<string | number>) => driver.exec(s, ...p).rows as Array<Record<string, any>>;
  const run = (name: string, args: object) => engine.runMutation(name, args).value as never;
  let made = 0;
  const file = (collect?: "unused") => store.register({ sha256: (++made).toString(16).padStart(64, "0"), size: 1, contentType: null, etag: null, ...(collect ? { collect } : {}) }, Date.now()).id;
  const doc = (table: string, fields: object) => ({ _id: makeId(table, Date.now(), Math.random), _creationTime: 1, ...fields });
  /** What `import/batch` does. */
  const imported = (table: "docs" | "notes" | "plain", ...docs: object[]) => {
    engine.importer.begin({ tables: [table] });
    expect(engine.importer.documents(table, docs).invalid).toEqual([]);
  };
  const row = (id: string) => sql(`SELECT "state", "refcount", "zero_since" FROM "_files" WHERE "id" = ?`, id)[0];
  const bodies = BlobBodies.ofDriver(driver, storage);
  const taken = () => [...store.gcBegin(Date.now()).map((x) => x.id), ...bodies.due(Date.now(), 10).map((b) => b.id)];
  /** The shard's alarm: `settleImport`. */
  const settle = (maxRows?: number) => {
    const open = engine.importer.stopped(Date.now());
    return open && { ...open, ...engine.importer.settle(maxRows) };
  };
  return { settle, driver, engine, store, sql, run, file, doc, imported, row, bodies, taken };
}
const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as EmberError).code ?? String(e);
  }
  return "done";
};
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
afterEach(() => void vi.useRealTimers());

describe("the collector", () => {
  test("a file whose only counted document goes, while one that was imported names it, stays", () => {
    const t = setup();
    const [f, other] = [t.file(), t.file()];
    const counted = t.run("t:insert", { table: "docs", doc: { n: 1, file: f } });
    const unnamed = t.run("t:insert", { table: "docs", doc: { n: 1, file: other } });
    t.imported("docs", t.doc("docs", { n: 2, list: [{ file: f }] }));
    t.run("t:remove", { id: counted });
    t.run("t:remove", { id: unnamed });
    later(40 * DAY);
    expect(t.taken()).toEqual([]);
    t.engine.importer.finish();
    expect(t.row(f)).toEqual({ state: "ready", refcount: 1, zero_since: null });
    // Nobody could tell before that this one had lost its last: its grace starts now.
    expect(t.row(other)).toEqual({ state: "ready", refcount: 0, zero_since: Date.now() });
    expect(t.taken()).toEqual([]);
    later(DAY);
    expect(t.taken()).toEqual([other]);
  });

  test("the same for a file that waited before the import began, and for the files of a component, which go when nothing names them", () => {
    const t = setup({ storage: { unreferenced: "keep" } });
    const [f, unused] = [t.file("unused"), t.file("unused")];
    t.run("t:remove", { id: t.run("t:insert", { table: "docs", doc: { n: 1, file: f } }) });
    later(HOUR);
    t.imported("docs", t.doc("docs", { n: 2, file: f }));
    t.run("t:remove", { id: t.run("t:insert", { table: "docs", doc: { n: 1, file: f } }) });
    later(40 * DAY);
    expect(t.taken()).toEqual([]);
    t.engine.importer.finish();
    later(2 * DAY);
    expect(t.taken()).toEqual([unused]);
    expect(t.row(f)).toEqual({ state: "ready", refcount: 1, zero_since: null });
  });

  test("a body: let go of while the import is open, or named by it while it waited", () => {
    for (const blobGraceMs of [0, HOUR, BLOB_GRACE_MS]) {
      const t = setup({ storage: { blobGraceMs } });
      const note = t.run("t:insert", { table: "notes", doc: { body: "a" } });
      const id = t.sql(`SELECT "id" FROM "_files"`)[0]!.id as string;
      const size = 1;
      t.imported("notes", t.doc("notes", { body: { id, size } }));
      t.run("t:remove", { id: note });
      later(40 * DAY);
      expect([t.taken(), t.bodies.nextDueAt()], String(blobGraceMs)).toEqual([[], null]);
      expect(t.engine.importer.finish().missingFiles).toBeUndefined();
      expect(t.row(id)).toMatchObject({ refcount: 1, zero_since: null });
    }
    const t = setup();
    const note = t.run("t:insert", { table: "notes", doc: { body: "a" } });
    const id = t.sql(`SELECT "id" FROM "_files"`)[0]!.id as string;
    t.run("t:remove", { id: note });
    later(30 * DAY);
    t.imported("notes", t.doc("notes", { body: { id, size: 1 } }));
    later(5 * DAY);
    expect(t.taken()).toEqual([]);
    expect(t.engine.importer.finish().missingFiles).toBeUndefined();
    expect(t.row(id)).toMatchObject({ refcount: 1, zero_since: null });
  });

  test("a body that nobody names at the end: its time starts there", () => {
    const t = setup();
    const note = t.run("t:insert", { table: "notes", doc: { body: "a" } });
    t.imported("docs", t.doc("docs", { n: 1 }));
    t.run("t:remove", { id: note });
    later(40 * DAY);
    t.engine.importer.finish();
    expect([t.taken(), t.bodies.nextDueAt()]).toEqual([[], Date.now() + BLOB_GRACE_MS]);
    later(BLOB_GRACE_MS);
    expect(t.taken()).toHaveLength(1);
  });

  test("a file that the app deleted goes on time, unless a batch names it since", () => {
    const t = setup();
    const [gone, back] = [t.file(), t.file()];
    t.imported("docs", t.doc("docs", { n: 1 }));
    for (const id of [gone, back]) t.run("t:del", { id });
    t.imported("docs", t.doc("docs", { n: 1, file: back }));
    expect(t.taken()).toEqual([gone]);
  });

  test("an import of documents that can name no file opens nothing", () => {
    const t = setup();
    t.imported("plain", t.doc("plain", { x: 1 }));
    expect(t.store.openImport()).toBeNull();
  });
});

describe("delete", () => {
  test("reads the documents: refused while one names the file, done when none does", () => {
    const t = setup();
    const [f, free] = [t.file(), t.file()];
    const d = t.doc("docs", { n: 1, file: f, list: [{ file: f }] });
    t.imported("docs", d);
    expect(t.row(f)).toMatchObject({ refcount: 0 });
    expect(() => t.run("t:del", { id: f })).toThrow(expect.objectContaining({ code: "FileInUse", message: expect.stringContaining("2 document field(s)") }));
    t.run("t:del", { id: free });
    // The other way round: counted, and the import took the document away.
    t.engine.importer.finish();
    t.engine.importer.begin({ tables: ["docs"] });
    t.engine.importer.delete("docs", [d._id]);
    expect(t.row(f)).toMatchObject({ refcount: 2 });
    t.run("t:del", { id: f });
    expect(t.taken()).toContain(f);
  });

  test("with \"allow\" it deletes as ever, and the end of the import does not bring the file back", () => {
    const t = setup({ storage: { deleteInUse: "allow" } });
    const f = t.file();
    t.imported("docs", t.doc("docs", { n: 1, file: f }));
    t.run("t:del", { id: f });
    t.engine.importer.finish();
    expect(t.taken()).toEqual([f]);
  });

  test("a table that the schema does not have any more is read, too; and with too many rows it says to try again", () => {
    const driver = createNodeSqliteDriver();
    const was = setup({ driver });
    const f = was.file();
    was.run("t:insert", { table: "docs", doc: { n: 1, list: [{ file: f }] } });
    const t = setup({ driver, tables: { notes: tables.notes, plain: tables.plain } });
    t.imported("notes");
    t.engine.importer.files([{ id: "other", sha256: "f".repeat(64), size: 1, contentType: null, createdAt: 1 }]);
    expect(codeOf(() => t.run("t:del", { id: f }))).toBe("FileInUse");
    expect([countRefs(driver, t.engine.manifest, f), countRefs(driver, t.engine.manifest, f, 0)]).toEqual([1, null]);
    const many = FileStore.ofDriver(driver, { shard: () => SHARD, countRefs: () => null });
    expect(codeOf(() => many.delete("other", Date.now()))).toBe("StorageError");
    t.engine.importer.finish();
    many.delete("other", Date.now());
  });

  test("the operator's clean-up of stuck uploads asks the documents, too", () => {
    const t = setup();
    const [named, free] = [t.file(), t.file()];
    t.sql(`UPDATE "_files" SET "state" = 'failed'`);
    t.imported("docs", t.doc("docs", { n: 1, file: named }));
    t.sql(`UPDATE "_files" SET "state" = 'failed', "zero_since" = NULL`);
    later(3 * DAY);
    const r = t.store.collectStuck([named, free], { olderThan: Date.now(), now: Date.now() });
    expect(r).toMatchObject({ queued: [free], refused: [{ id: named, reason: "referenced" }] });
  });
});

describe("an import that nobody finishes", () => {
  test("ends by itself an hour after its last call; a later `finish` does the rest", () => {
    const t = setup();
    const [f, other] = [t.file(), t.file()];
    const counted = t.run("t:insert", { table: "docs", doc: { n: 1, file: other } });
    t.imported("docs", t.doc("docs", { n: 2, file: f }));
    t.run("t:remove", { id: counted });
    later(HOUR / 2);
    // Another round of a delta: the hour starts again.
    t.imported("docs", t.doc("docs", { n: 3 }));
    expect(t.store.openImport()).toEqual({ since: T0, last: Date.now() });
    expect(t.store.nextGcAt()).toBe(settlesAt(t.store.openImport()!));
    later(IMPORT_IDLE_MS - 1);
    expect(t.settle()).toBeNull();
    later(1);
    expect(t.settle()).toEqual({ since: T0, last: T0 + HOUR / 2, tooLarge: false, missing: null });
    expect([t.store.openImport(), t.settle()]).toEqual([null, null]);
    expect([t.row(f), t.row(other)]).toMatchObject([{ refcount: 1, zero_since: null }, { refcount: 0, zero_since: Date.now() }]);
    expect(t.store.nextGcAt()).toBe(Date.now() + DAY);
    // The aggregate is not filled by that, and is not forgotten.
    expect(t.engine.importer.finish().staged.map((s) => s.index)).toEqual(["total"]);
    expect(t.engine.importer.finish()).toEqual({ staged: [], refcounts: null });
  });

  test("a count that is killed comes back in an hour, and not at once", () => {
    const t = setup();
    t.imported("docs", t.doc("docs", { n: 2 }));
    later(IMPORT_IDLE_MS);
    expect(t.engine.importer.stopped(Date.now())).toEqual({ since: T0, last: T0 });
    expect([t.settle(), t.store.nextGcAt()]).toEqual([null, Date.now() + HOUR]);
    // One that `finish` ended meanwhile has nothing left.
    t.engine.importer.finish();
    expect(t.engine.importer.settle()).toBeNull();
  });

  test("a shard with too many rows says so once, holds its files and waits for `finish`", () => {
    const t = setup();
    const f = t.file();
    t.imported("docs", t.doc("docs", { n: 2, file: f }));
    later(IMPORT_IDLE_MS);
    expect(t.settle(1)).toMatchObject({ tooLarge: true });
    expect([t.store.openImport()?.tooLarge, t.store.nextGcAt(), t.settle()]).toEqual([true, null, null]);
    // The next call starts its hour, as any.
    t.imported("docs", t.doc("docs", { n: 3 }));
    expect(t.store.nextGcAt()).toBe(Date.now() + HOUR);
    t.engine.importer.finish();
    expect(t.store.openImport()).toBeNull();
  });

  test("files that are missing are named again by every `finish`, and hold nothing", () => {
    const t = setup();
    t.imported("docs", t.doc("docs", { n: 1, file: newStorageId(1) }));
    for (let i = 0; i < 2; i++) {
      expect(t.engine.importer.finish().missingFiles).toMatchObject({ count: 1 });
      expect(t.store.openImport()).toBeNull();
    }
  });
});

describe("after an older runtime", () => {
  /** What `finish` of 0.11 leaves: no body has a reference, and `import_touched` is not there. */
  const finishOfOlder = (t: ReturnType<typeof setup>, ago = 0) => {
    t.sql(`UPDATE "_files" SET "refcount" = 0, "zero_since" = ? WHERE "tbl" IS NOT NULL`, Date.now() - ago);
    t.sql(`DELETE FROM "_ember_meta" WHERE "key" = 'import_touched'`);
  };

  test("that ended an import: the next start notices, holds the bodies, and the next turn counts them, however long ago it was", () => {
    for (const ago of [0, 40 * DAY]) {
      const t = setup();
      t.run("t:insert", { table: "notes", doc: { body: "a" } });
      const id = t.sql(`SELECT "id" FROM "_files"`)[0]!.id as string;
      finishOfOlder(t, ago);
      const next = setup({ driver: t.driver });
      expect(next.store.openImport()).toMatchObject({ older: true });
      expect([next.taken(), next.store.nextGcAt()! <= Date.now()]).toEqual([[], true]);
      expect(next.settle()).toMatchObject({ older: true, missing: null });
      expect(next.row(id)).toMatchObject({ refcount: 1, zero_since: null });
      expect(setup({ driver: t.driver }).store.openImport()).toBeNull();
    }
  });

  test("that began one and did not end it: it is open here", () => {
    const t = setup();
    t.run("t:insert", { table: "notes", doc: { body: "a" } });
    finishOfOlder(t, 40 * DAY);
    t.sql(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('import_touched', '["docs"]')`);
    const next = setup({ driver: t.driver });
    expect([next.store.openImport(), next.taken()]).toEqual([{ since: T0, last: T0, older: true }, []]);
    expect(next.engine.importer.finish().missingFiles).toBeUndefined();
    expect(next.sql(`SELECT "refcount", "zero_since" FROM "_files"`)).toEqual([{ refcount: 1, zero_since: null }]);
  });

  test("a shard that never had a body, and one that this runtime left, open nothing", () => {
    const never = setup({ tables: { docs: tables.docs, plain: tables.plain } });
    never.imported("docs", never.doc("docs", { n: 1 }));
    never.engine.importer.finish();
    never.sql(`DELETE FROM "_ember_meta" WHERE "key" = 'import_touched'`);
    const t = setup();
    t.imported("notes");
    t.engine.importer.finish();
    for (const driver of [never.driver, t.driver]) expect(setup({ driver, ...(driver === never.driver ? { tables: { docs: tables.docs, plain: tables.plain } } : {}) }).store.openImport()).toBeNull();
  });
});
