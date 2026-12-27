// `v.blob()` (docs/design/blob-fields.md), slice 1 of #244: what a write takes, who can reach a body, and what is stored.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { recountFiles } from "../src/rebuild.ts";
import { BLOB_KEEP_BYTES, BLOB_MAX_BYTES, deletedUpTo } from "../src/blobs.ts";
import {
  createEngine,
  defineComponent,
  defineSchema,
  defineTable,
  defineTriggers,
  FileStore,
  mutationGeneric as mutation,
  overlayReader,
  queryGeneric as query,
  runLocalMutation,
  v,
  BLOB_GRACE_MS,
  BlobBodies,
  blobKey,
  makeId,
  newImportKey,
  newStorageId,
  parseBlobKey,
  type EmberError,
  type ImportBody,
  type SqlDriver,
} from "../src/index.ts";

const SHARD = "org:acme";
const BIG = "x".repeat(BLOB_KEEP_BYTES + 1);
const any = v.unsafeAny;

const note = { title: v.string(), body: v.blob(), more: v.optional(v.blob()), maybe: v.optional(v.union(v.null(), v.blob())) };
const schema = defineSchema({
  tables: {
    notes: defineTable(note).index("by_title", ["title"]),
    parts: defineTable({ list: v.optional(v.array(v.object({ name: v.string(), data: v.blob() }))), by: v.optional(v.record(v.blob())), deep: v.optional(v.object({ maybe: v.union(v.null(), v.blob()), data: v.optional(v.blob()) })), any: v.optional(any()) }),
    files: defineTable({ file: v.optional(v.file()) }),
    plain: defineTable({ x: v.number() }),
  },
});

const m = <A extends Record<string, ReturnType<typeof any>>>(args: A, handler: (ctx: any, a: any) => unknown) => mutation({ args, handler: handler as never });
const functions = {
  t: {
    insert: m({ table: any(), doc: any() }, (ctx, { table, doc }) => ctx.db.insert(table, doc)),
    patch: m({ id: any(), doc: any() }, (ctx, { id, doc }) => ctx.db.patch(id, doc)),
    replace: m({ id: any(), doc: any() }, (ctx, { id, doc }) => ctx.db.replace(id, doc)),
    remove: m({ id: any() }, (ctx, { id }) => ctx.db.delete(id)),
    /** Reads `id`, then inserts `doc` with the reference `from` names in it. */
    copy: m({ id: any() }, (ctx, { id }) => {
      const d = ctx.db.get(id);
      return ctx.db.insert("notes", { title: `copy of ${d.title}`, body: d.body });
    }),
    move: m({ id: any() }, (ctx, { id }) => {
      const { body } = ctx.db.get(id);
      ctx.db.delete(id);
      return ctx.db.insert("notes", { title: "moved", body });
    }),
    del: m({ id: any() }, (ctx, { id }) => ctx.storage.delete(id)),
    fileUrl: query({ args: { id: any() }, handler: ((ctx: any, { id }: any) => [ctx.storage.getUrl(id), ctx.storage.getMetadata(id)]) as never }),
    get: query({ args: { id: any() }, handler: ((ctx: any, { id }: any) => ctx.db.get(id)) as never }),
  },
};

type Row = Record<string, unknown>;
function setup(o: { functions?: Record<string, Record<string, unknown>>; driver?: SqlDriver; schema?: typeof schema; blobBacklogBytes?: number; triggers?: unknown; limits?: object; storage?: { blobGraceMs?: number } } = {}) {
  const driver = o.driver ?? createNodeSqliteDriver();
  const now = { t: 1_700_000_000_000 };
  const engine = createEngine({
    schema: o.schema ?? schema,
    functions: { ...functions, ...o.functions } as never,
    driver,
    now: () => now.t,
    storage: { shard: () => SHARD, signer: null, gcGraceMs: 1000, ...(o.blobBacklogBytes !== undefined && { blobBacklogBytes: o.blobBacklogBytes }), ...o.storage },
    ...(o.triggers ? { triggers: o.triggers as never } : {}),
    ...(o.limits ? { limits: o.limits } : {}),
  });
  engine.migrate();
  const sql = (s: string, ...p: Array<string | number>): Row[] => driver.exec(s, ...p).rows as Row[];
  const run = (name: string, args: object = {}) => engine.runMutation(name, args).value as never;
  const get = (id: string) => engine.runQuery("t:get", { id }).value as Row & { body: { id: string; size: number } };
  const files = () => sql(`SELECT "id", "size", "content_type", "refcount", "state", "key", "zero_since", "sha256" FROM "_files" ORDER BY "id"`);
  const count = (id: string) => Number(sql(`SELECT "refcount" FROM "_files" WHERE "id" = ?`, id)[0]?.refcount);
  /** The stored bytes of a blob, and which table has them. */
  const stored = (id: string) => {
    for (const t of ["_ember_blobs_new", "_ember_blobs_kept"]) {
      const r = sql(`SELECT "bytes" FROM "${t}" WHERE "id" = ?`, id)[0];
      if (r) return { in: t.slice("_ember_blobs_".length), bytes: new Uint8Array(r.bytes as Uint8Array) };
    }
    return undefined;
  };
  const insert = (doc: object, table = "notes") => run("t:insert", { table, doc }) as string;
  return { driver, engine, now, sql, run, get, files, count, stored, insert };
}

const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as EmberError).code ?? "Error";
  }
  return "no error";
};
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);

describe("what a write stores", () => {
  test("content becomes a reference; the bytes are beside the row, by size", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "héllo\0 wörld", more: BIG });
    const doc = t.get(id) as Row & { body: { id: string; size: number }; more: { id: string; size: number } };
    expect(Object.keys(doc.body).sort()).toEqual(["id", "size"]);
    expect(doc.body.size).toBe(new TextEncoder().encode("héllo\0 wörld").byteLength);
    expect(text(t.stored(doc.body.id)?.bytes)).toBe("héllo\0 wörld");
    expect([t.stored(doc.body.id)?.in, t.stored(doc.more.id)?.in]).toEqual(["kept", "new"]);
    expect(t.files().map(({ id: _, key, ...r }) => r).sort((a, b) => Number(a.size) - Number(b.size))).toEqual([
      { size: doc.body.size, content_type: "text/plain;charset=utf-8", refcount: 1, state: "local", zero_since: null, sha256: null },
      { size: BIG.length, content_type: "text/plain;charset=utf-8", refcount: 1, state: "local", zero_since: null, sha256: null },
    ]);
    expect(t.files()[0]!.key).toMatch(/^b\/[\w-]+\/_storage_[0-9A-Z]{26}$/);
    expect(t.sql(`SELECT DISTINCT "tbl" FROM "_files"`)).toEqual([{ tbl: "notes" }]);
    // The row itself has the reference alone.
    expect(JSON.stringify(t.sql(`SELECT * FROM "notes"`)).length).toBeLessThan(1000);
  });

  test("the threshold is inclusive", () => {
    const t = setup();
    const a = t.get(t.insert({ title: "a", body: "x".repeat(BLOB_KEEP_BYTES) }));
    const b = t.get(t.insert({ title: "b", body: BIG }));
    expect([t.stored(a.body.id)?.in, t.stored(b.body.id)?.in]).toEqual(["kept", "new"]);
  });

  test("bytes, an ArrayBuffer and a view into a larger buffer", () => {
    const own = { own: { write: m({}, (ctx) => {
      const all = new Uint8Array([9, 1, 2, 3, 9]);
      return [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]).buffer, all.subarray(1, 4)].map((body, i) => ctx.db.insert("notes", { title: String(i), body }));
    }) } };
    const t = setup({ functions: own });
    for (const id of t.run("own:write") as string[]) {
      const { body } = t.get(id);
      expect(body.size).toBe(3);
      expect([...t.stored(body.id)!.bytes]).toEqual([1, 2, 3]);
    }
    expect(new Set(t.files().map((f) => f.content_type))).toEqual(new Set(["application/octet-stream"]));
  });

  test("an empty body is a body", () => {
    const t = setup();
    const { body } = t.get(t.insert({ title: "a", body: "" }));
    expect(body.size).toBe(0);
    expect(t.stored(body.id)?.bytes.byteLength).toBe(0);
  });

  test("the same content twice is two bodies", () => {
    const t = setup();
    const d = t.get(t.insert({ title: "a", body: BIG, more: BIG })) as unknown as { body: { id: string }; more: { id: string } };
    expect(d.body.id).not.toBe(d.more.id);
    expect(t.files()).toHaveLength(2);
  });

  test("a lone surrogate, other types, and a body over 2 MiB are refused, with nothing written", () => {
    const t = setup();
    expect(codeOf(() => t.insert({ title: "a", body: "x\ud800" }))).toBe("ValidationError");
    for (const body of [1, true, 1n]) expect(codeOf(() => t.insert({ title: "a", body }))).toBe("ValidationError");
    expect(codeOf(() => t.insert({ title: "a", body: null }))).toBe("ValidationError");
    expect(codeOf(() => t.insert({ title: "a", body: "x".repeat(BLOB_MAX_BYTES + 1) }))).toBe("BlobTooLarge");
    // Fewer characters than the limit, and more bytes.
    expect(codeOf(() => t.insert({ title: "a", body: "é".repeat(BLOB_MAX_BYTES / 2 + 1) }))).toBe("BlobTooLarge");
    expect(codeOf(() => t.insert({ title: "a", body: new Uint8Array(BLOB_MAX_BYTES + 1) }))).toBe("BlobTooLarge");
    expect(t.files()).toEqual([]);
    expect(t.sql(`SELECT * FROM "notes"`)).toEqual([]);
    expect(t.get(t.insert({ title: "a", body: "x".repeat(BLOB_MAX_BYTES) })).body.size).toBe(BLOB_MAX_BYTES);
  });

  test("in arrays, records and beside null; what is around a body is kept", () => {
    const t = setup();
    const id = t.insert({ list: [{ name: "a", data: "one" }, { name: "b", data: "two" }], by: { k: "three" }, any: { id: "x", size: 1 } }, "parts");
    const d = t.engine.runQuery("t:get", { id }).value as any;
    expect(d.list.map((x: any) => [x.name, text(t.stored(x.data.id)?.bytes)])).toEqual([["a", "one"], ["b", "two"]]);
    expect(text(t.stored(d.by.k.id)?.bytes)).toBe("three");
    expect(d.any).toEqual({ id: "x", size: 1 });
    expect(t.get(t.insert({ title: "n", body: "b", maybe: null })).maybe).toBeNull();
    expect((t.get(t.insert({ title: "n", body: "b", maybe: "c" })).maybe as any).size).toBe(1);
  });
});

describe("who can reach a body (docs/design/blob-fields.md §2)", () => {
  test("a reference that this mutation has not read is refused, with the right id or not", () => {
    const t = setup();
    const { body } = t.get(t.insert({ title: "secret", body: "secret" }));
    for (const ref of [{ ...body }, { id: body.id, size: 0 }, { id: "_storage_nope", size: 1 }, {}, { id: 1, size: 1 }, [body.id]]) {
      expect(codeOf(() => t.insert({ title: "thief", body: ref }))).toBe("BlobRefUnknown");
    }
    const other = t.insert({ title: "other", body: "other" });
    expect(codeOf(() => t.run("t:patch", { id: other, doc: { body: { ...body } } }))).toBe("BlobRefUnknown");
    expect(codeOf(() => t.run("t:replace", { id: other, doc: { title: "x", body: { ...body } } }))).toBe("BlobRefUnknown");
    expect(codeOf(() => t.insert({ list: [{ name: "a", data: { ...body } }] }, "parts"))).toBe("BlobRefUnknown");
    expect(t.count(body.id)).toBe(1);
    expect(t.sql(`SELECT count(*) AS n FROM "notes"`)[0]!.n).toBe(2);
  });

  test("another mutation's read does not count, also in one batch", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "a" });
    const { body } = t.get(id);
    const rs = t.engine.runMutationBatch([{ name: "t:copy", args: { id } }, { name: "t:insert", args: { table: "notes", doc: { title: "b", body: { ...body } } } }] as never);
    expect(rs.map((r) => (r.ok ? "ok" : r.error.code))).toEqual(["ok", "BlobRefUnknown"]);
    expect(t.count(body.id)).toBe(2);
  });

  test("a v.blob() argument takes content alone, and a result the reference alone", () => {
    const seen = v.object({ body: v.blob() });
    const t = setup({
      functions: {
        a: {
          put: mutation({ args: { body: v.blob() }, handler: (ctx, { body }) => ctx.db.insert("notes", { title: "a", body }) as string }),
          see: query({ args: { id: any() }, returns: seen, handler: ((ctx: any, { id }: any) => ({ body: ctx.db.get(id).body })) as never }),
          leak: query({ args: {}, returns: seen, handler: (() => ({ body: "the text" })) as never }),
        },
      },
    });
    const id = t.run("a:put", { body: "mine" }) as string;
    const { body } = t.get(id);
    expect(codeOf(() => t.run("a:put", { body: { ...body } }))).toBe("ValidationError");
    expect(t.engine.runQuery("a:see", { id }).value).toEqual({ body });
    expect(codeOf(() => t.engine.runQuery("a:leak"))).toBe("ValidationError");
  });

  test("a reference read here goes to another row, or stays in its own; its size is _files'", () => {
    const t = setup({
      functions: {
        s: {
          lie: m({ id: any() }, (ctx, { id }) => {
            const d = ctx.db.get(id);
            ctx.db.replace(id, { title: "lied", body: { id: d.body.id, size: 999 } });
          }),
          same: m({ id: any() }, (ctx, { id }) => {
            const { _id, _creationTime, ...d } = ctx.db.get(id);
            ctx.db.replace(id, { ...d, title: "renamed" });
          }),
        },
      },
    });
    const id = t.insert({ title: "a", body: "abc" });
    const before = t.get(id);
    const copy = t.get(t.run("t:copy", { id }));
    expect(copy.body).toEqual(before.body);
    expect(t.count(before.body.id)).toBe(2);
    t.run("s:lie", { id });
    expect(t.get(id).body).toEqual({ id: before.body.id, size: 3 });
    t.run("s:same", { id });
    expect(t.get(id)).toMatchObject({ title: "renamed", body: before.body });
    expect(t.count(before.body.id)).toBe(2);
    expect(t.files()).toHaveLength(1);
  });

  test("a read by a query, a page, a nested call or the row cache counts", () => {
    const put = (ctx: any, body: unknown) => ctx.db.insert("notes", { title: "to", body });
    const t = setup({
      functions: {
        r: {
          collect: m({}, (ctx) => put(ctx, ctx.db.query("notes").collect()[0].body)),
          index: m({}, (ctx) => put(ctx, ctx.db.query("notes").withIndex("by_title", (q: any) => q.eq("title", "a")).first().body)),
          page: m({}, (ctx) => put(ctx, ctx.db.query("notes").paginate({ numItems: 1, cursor: null }).page[0].body)),
          cached: m({ id: any() }, (ctx, { id }) => (ctx.db.get(id), put(ctx, ctx.db.get(id).body))),
          body: query({ args: { id: any() }, handler: ((ctx: any, { id }: any) => ctx.db.get(id).body) as never }),
          nested: m({ id: any() }, (ctx, { id }) => put(ctx, ctx.runQuery("r:body", { id }))),
          own: m({}, (ctx) => {
            const id = ctx.db.insert("notes", { title: "own", body: "own" });
            return put(ctx, ctx.db.get(id).body);
          }),
        },
      },
    });
    const id = t.insert({ title: "a", body: "a" });
    const { body } = t.get(id);
    for (const f of ["collect", "index", "page", "cached", "nested"]) t.run(`r:${f}`, f === "cached" || f === "nested" ? { id } : {});
    expect(t.count(body.id)).toBe(6);
    expect(t.count(t.get(t.run("r:own")).body.id)).toBe(2);
  });

  test("a trigger may copy the reference it is given", () => {
    const triggers = defineTriggers({
      notes: (ctx: any, change: any) => {
        if (change.newDoc?.title === "a") ctx.db.insert("parts", { by: { copy: change.newDoc.body } });
      },
    } as never);
    const t = setup({ triggers });
    const { body } = t.get(t.insert({ title: "a", body: "a" }));
    expect(t.count(body.id)).toBe(2);
  });

  test("a getter that shows the check nothing, and the row a reference that was not read: whichever read of it gives that", () => {
    const t = setup({
      functions: {
        g: {
          forge: m({ id: any(), how: any(), from: any() }, (ctx, { id, how, from }) => {
            let reads = 0;
            const getter = { enumerable: true, get: () => (reads++ < from ? null : { id, size: 1 }) };
            const old = ctx.db.insert("parts", { deep: { data: "own", maybe: null } });
            const { data } = ctx.db.get(old).deep;
            // With a body beside it, new or known, what holds them is copied after the check; alone, it is not.
            for (const deep of [{ data: "new" }, { data }, {}]) {
              reads = 0;
              Object.defineProperty(deep, "maybe", getter);
              if (how === "insert") ctx.db.insert("parts", { deep });
              else ctx.db[how](old, { deep });
            }
          }),
        },
      },
    });
    const { body } = t.get(t.insert({ title: "a", body: "secret" }));
    for (const how of ["insert", "replace", "patch"]) {
      for (let from = 0; from < 12; from++) {
        // The same answer for an id that exists and for one that does not.
        const [real, made] = [body.id, "_storage_00000000000000000000000000"].map((id) => codeOf(() => t.run("g:forge", { id, how, from })));
        expect([how, from, real]).toEqual([how, from, made]);
        expect(["BlobRefUnknown", "ValidationError", "no error"]).toContain(real);
      }
    }
    const held = t.sql(`SELECT "_json" AS j FROM "parts"`).map((r) => String(r.j));
    expect(held.length).toBeGreaterThan(0);
    expect(held.filter((j) => j.includes(body.id))).toEqual([]);
    expect(t.count(body.id)).toBe(1);
  });

  test("a record with the key __proto__ is written back as it was", () => {
    const t = setup({
      functions: { p: { same: m({ id: any() }, (ctx, { id }) => ctx.db.insert("parts", { by: ctx.db.get(id).by })) } },
    });
    const id = t.insert({ by: JSON.parse('{"__proto__":"p","a":"a"}') }, "parts");
    const keys = (x: string) => {
      const { by } = t.get(x) as unknown as { by: Record<string, { size: number }> };
      return [Object.getPrototypeOf(by) === Object.prototype, Object.entries(by).map(([k, v]) => [k, v.size])];
    };
    const was = [true, [["__proto__", 1], ["a", 1]]];
    expect(keys(id)).toEqual(was);
    const copy = t.run("p:same", { id }) as string;
    expect(keys(copy)).toEqual(was);
    expect(t.files().map((f) => f.refcount)).toEqual([2, 2]);
  });

  test("a row that a savepoint undid gives nothing to refer to", () => {
    const t = setup({
      functions: {
        u: {
          fail: m({}, (ctx) => {
            throw Object.assign(new Error("no"), { body: ctx.db.get(ctx.db.insert("notes", { title: "x", body: "gone" })).body });
          }),
          run: m({}, (ctx) => {
            let body: unknown;
            try {
              ctx.runMutation("u:fail");
            } catch (e) {
              ({ body } = e as { body: unknown });
            }
            return ctx.db.insert("notes", { title: "y", body });
          }),
        },
      },
    });
    expect(codeOf(() => t.run("u:run"))).toBe("BlobRefUnknown");
    expect(t.files()).toEqual([]);
  });

  test("a blob's id is no file's: not in v.file(), nor in ctx.storage", () => {
    const t = setup();
    const { body } = t.get(t.insert({ title: "a", body: "a" }));
    const before = t.files();
    expect(codeOf(() => t.insert({ file: body.id }, "files"))).toBe("FileNotFound");
    expect(t.engine.runQuery("t:fileUrl", { id: body.id }).value).toEqual([null, null]);
    t.run("t:del", { id: body.id });
    // As a shard on another version has it, once it is copied.
    t.sql(`UPDATE "_files" SET "state" = 'stored'`);
    expect(codeOf(() => t.insert({ file: body.id }, "files"))).toBe("FileNotFound");
    expect(t.engine.runQuery("t:fileUrl", { id: body.id }).value).toEqual([null, null]);
    t.run("t:del", { id: body.id });
    expect(t.files()).toEqual(before.map((f) => ({ ...f, state: "stored" })));
  });

  test("a file's id is no blob's, whatever its state, and also from a document that was read", () => {
    const t = setup({
      functions: { f: { steal: m({ id: any() }, (ctx, { id }) => ctx.db.insert("notes", { title: "x", body: { id: ctx.db.get(id).file, size: 1 } })) } },
    });
    const store = FileStore.ofDriver(t.driver, { shard: () => SHARD, gcGraceMs: 1000 });
    const file = store.register({ sha256: "a".repeat(64), size: 3, contentType: "text/plain", etag: "e" }, t.now.t).id;
    const id = t.insert({ file }, "files");
    expect(codeOf(() => t.run("f:steal", { id }))).toBe("BlobRefUnknown");
    expect(codeOf(() => t.insert({ title: "x", body: { id: file, size: 3 } }))).toBe("BlobRefUnknown");
  });

  test("the collector of files never takes a blob", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "a" });
    t.run("t:remove", { id });
    const store = FileStore.ofDriver(t.driver, { shard: () => SHARD, gcGraceMs: 1000 });
    expect(t.files()[0]).toMatchObject({ refcount: 0, zero_since: t.now.t });
    expect(store.nextGcAt()).toBeNull();
    expect(store.gcBegin(t.now.t + 90 * 86_400_000)).toEqual([]);
    expect(store.stats()).toEqual({ total: 0, ready: 0, pending: 0, deleting: 0, unreferenced: 0 });
    expect(t.files()).toHaveLength(1);
  });
});

describe("counts", () => {
  test("another field's patch leaves the body alone; new content lets the old one go", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "one", more: BIG });
    const { body } = t.get(id);
    t.run("t:patch", { id, doc: { title: "b" } });
    expect(t.get(id).body).toEqual(body);
    t.now.t += 5;
    t.run("t:patch", { id, doc: { body: "two" } });
    const next = t.get(id).body;
    expect(next.id).not.toBe(body.id);
    expect(t.files().find((f) => f.id === body.id)).toMatchObject({ refcount: 0, zero_since: t.now.t });
    expect(t.count(next.id)).toBe(1);
    t.run("t:patch", { id, doc: { more: undefined } });
    expect(t.get(id).more).toBeUndefined();
    expect(t.files().filter((f) => f.refcount === 1).map((f) => f.id)).toEqual([next.id]);
  });

  test("a delete, and a copy that keeps the body alive; a move in one mutation", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "a" });
    const { body } = t.get(id);
    const copy = t.run("t:copy", { id }) as string;
    t.run("t:remove", { id });
    expect(t.files()[0]).toMatchObject({ refcount: 1, zero_since: null });
    const moved = t.run("t:move", { id: copy }) as string;
    expect(t.get(moved).body).toEqual(body);
    expect(t.files()).toHaveLength(1);
    expect(t.files()[0]).toMatchObject({ refcount: 1, zero_since: null });
    t.run("t:remove", { id: moved });
    expect(t.files()[0]).toMatchObject({ refcount: 0, zero_since: t.now.t });
  });

  test("the rows of §6: 5 for a new body, 2 for its last reference, none for another field", () => {
    // (SQLite's own count: an index entry is not in it, so 2 of `_files`' 4 rows and the bytes' one show as 2 changes.)
    const t = setup();
    t.insert({ title: "warm", body: BIG });
    const changes = (f: () => unknown) => {
      const n = () => Number(t.sql("SELECT total_changes() AS n")[0]!.n);
      const before = n();
      f();
      return n() - before;
    };
    let id = "";
    expect(changes(() => (id = t.insert({ title: "a", body: BIG })))).toBe(3);
    expect(changes(() => t.run("t:patch", { id, doc: { title: "b" } }))).toBe(1);
    expect(changes(() => t.run("t:remove", { id }))).toBe(2);
  });

  test("a recount from the documents gives the same counts", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "a", more: BIG });
    t.run("t:copy", { id });
    t.insert({ list: [{ name: "a", data: "x" }], by: { k: "y" } }, "parts");
    t.run("t:remove", { id: t.insert({ title: "gone", body: "gone" }) });
    const good = t.files();
    t.sql(`UPDATE "_files" SET "refcount" = 7, "zero_since" = NULL`);
    recountFiles(t.driver, t.engine.manifest);
    expect(t.files().map((f) => [f.id, f.refcount])).toEqual(good.map((f) => [f.id, f.refcount]));
  });
});

describe("limits", () => {
  test("8 MiB of bodies in a mutation, whatever bytesWritten allows; they count in it", () => {
    const own = { l: { many: m({ n: any() }, (ctx, { n }) => {
      for (let i = 0; i < n; i++) ctx.db.insert("notes", { title: String(i), body: new Uint8Array(BLOB_MAX_BYTES) });
    }) } };
    const t = setup({ functions: own });
    const r = t.engine.runMutation("l:many", { n: 4 });
    expect(r.usage!.bytesWritten).toBeGreaterThanOrEqual(4 * BLOB_MAX_BYTES);
    expect(codeOf(() => t.run("l:many", { n: 5 }))).toBe("TooManyBytesWritten");
    expect(t.files()).toHaveLength(4);
    const low = setup({ functions: own, limits: { bytesWritten: BLOB_MAX_BYTES } });
    expect(codeOf(() => low.run("l:many", { n: 2 }))).toBe("TooManyBytesWritten");
    expect(low.files()).toEqual([]);
  });

  test("documentSize counts the reference", () => {
    const t = setup({ limits: { documentSize: 1000 } });
    expect(t.get(t.insert({ title: "a", body: BIG })).body.size).toBe(BIG.length);
  });

  test("bodies count twice for the group commit", () => {
    const t = setup();
    const item = { name: "t:insert", args: { table: "notes", doc: { title: "a", body: "x".repeat(100_000) } } };
    // 100 KB each: the second reaches 300,000 only when they count twice.
    expect(t.engine.runMutationBatch([item, item, item, item] as never, { maxBytes: 300_000 })).toHaveLength(2);
  });

  test("the backlog refuses bodies over 16 KB alone, and an undone mutation leaves it as it was", () => {
    const t = setup({
      blobBacklogBytes: 50_000,
      functions: { b: { fail: m({}, (ctx) => {
        ctx.db.insert("notes", { title: "x", body: "x".repeat(20_000) });
        throw new Error("no");
      }) } },
    });
    const body = "x".repeat(20_000);
    for (let i = 0; i < 5; i++) expect(codeOf(() => t.run("b:fail"))).toBe("Error");
    t.insert({ title: "a", body });
    for (let i = 0; i < 5; i++) expect(codeOf(() => t.run("b:fail"))).toBe("Error");
    const batch = t.engine.runMutationBatch([{ name: "b:fail", args: {} }, { name: "t:insert", args: { table: "notes", doc: { title: "b", body } } }, { name: "b:fail", args: {} }] as never);
    expect(batch.map((r) => r.ok)).toEqual([false, true, false]);
    expect(codeOf(() => t.insert({ title: "c", body }))).toBe("BlobBacklogFull");
    expect(t.sql(`SELECT count(*) AS n FROM "notes"`)[0]!.n).toBe(2);
    t.insert({ title: "small", body: "x".repeat(BLOB_KEEP_BYTES) });
    t.insert({ x: 1 }, "plain");
    // Another engine on the same database counts what is there.
    const again = setup({ driver: t.driver, blobBacklogBytes: 50_000 });
    expect(codeOf(() => again.insert({ title: "c", body }))).toBe("BlobBacklogFull");
  });
});

test("the first count of the backlog is not of the mutation that asks: more bodies may wait than it may read", () => {
  const real = createNodeSqliteDriver();
  // This SQLite does not say what an aggregate read; a Durable Object's does.
  const driver: SqlDriver = { ...real, exec: (s, ...p) => ({ ...real.exec(s, ...p), ...(s.includes('sum(length("bytes"))') && { rowsRead: 1001 }) }) };
  const first = setup({ driver });
  first.insert({ title: "a", body: BIG });
  first.sql(`INSERT INTO "_ember_blobs_new" ("id", "bytes") SELECT 'w' || value, x'00' FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 1000) SELECT value FROM n)`);
  const t = setup({ driver, limits: { rowsRead: 500 } });
  t.insert({ title: "b", body: BIG });
  // Counted all the same.
  expect(codeOf(() => setup({ driver, blobBacklogBytes: 2 * BIG.length + 1000 }).insert({ title: "c", body: BIG }))).toBe("BlobBacklogFull");
  expect(codeOf(() => setup({ driver, blobBacklogBytes: 3 * BIG.length + 1000 }).insert({ title: "c", body: BIG }))).toBe("no error");
});

test("ctx.db.sql gives a body as its reference, also beside null", () => {
  const out = v.object({ title: v.string(), body: v.blob(), maybe: v.optional(v.union(v.null(), v.blob())) });
  const t = setup({ functions: { s: { rows: query({ args: {}, handler: ((ctx: any) => ctx.db.sql(out)`SELECT title, json_extract(_json, '$.body') AS body, json_extract(_json, '$.maybe') AS maybe FROM notes ORDER BY title`) as never }) } } });
  const [a, b] = [t.insert({ title: "a", body: "a" }), t.insert({ title: "b", body: "b", maybe: "bb" })].map((id) => t.get(id));
  expect(t.engine.runQuery("s:rows", {}).value).toEqual([{ title: "a", body: a!.body, maybe: null }, { title: "b", body: b!.body, maybe: b!.maybe }]);
});

describe("a shard that has no blobs yet", () => {
  const tables = (t: ReturnType<typeof setup>) => t.sql(`SELECT "name" FROM "sqlite_master" WHERE "name" LIKE '_ember_blobs%' ORDER BY "name"`).map((r) => r.name);
  const column = (t: ReturnType<typeof setup>) => t.sql(`SELECT 1 AS x FROM pragma_table_info('_files') WHERE "name" = 'tbl'`).length === 1;

  test("gets the column and the tables with its first body, in that mutation", () => {
    const t = setup({
      functions: { x: { fail: m({}, (ctx) => {
        ctx.db.insert("notes", { title: "x", body: BIG });
        throw new Error("no");
      }) } },
    });
    t.insert({ x: 1 }, "plain");
    t.insert({}, "files");
    expect([tables(t), column(t)]).toEqual([[], false]);
    // Undone, it is as before, and the next write makes them.
    expect(codeOf(() => t.run("x:fail"))).toBe("Error");
    expect([tables(t), column(t)]).toEqual([[], false]);
    const rs = t.engine.runMutationBatch([{ name: "x:fail", args: {} }, { name: "t:insert", args: { table: "notes", doc: { title: "a", body: "a" } } }] as never);
    expect(rs.map((r) => r.ok)).toEqual([false, true]);
    expect([tables(t), column(t)]).toEqual([["_ember_blobs_kept", "_ember_blobs_new"], true]);
    expect(t.stored(t.get(rs[1]!.ok ? (rs[1]!.value as string) : "").body.id)?.in).toBe("kept");
  });

  test("whose _files is from before, keeps its files", () => {
    const t = setup();
    const store = FileStore.ofDriver(t.driver, { shard: () => SHARD, gcGraceMs: 1000 });
    const file = store.register({ sha256: "a".repeat(64), size: 3, contentType: "text/plain", etag: "e" }, t.now.t).id;
    t.insert({ file }, "files");
    t.insert({ title: "a", body: BIG });
    expect(store.get(file)).toMatchObject({ state: "ready", refcount: 1 });
    expect(t.sql(`SELECT "tbl" FROM "_files" ORDER BY "tbl"`)).toEqual([{ tbl: null }, { tbl: "notes" }]);
    // The schema is the same: neither the column nor the tables are a change to migrate.
    expect(codeOf(() => setup({ driver: t.driver }))).toBe("no error");
    expect(t.files()).toHaveLength(2);
  });

  test("one table missing is made again", () => {
    const t = setup();
    t.insert({ title: "a", body: "small" });
    t.sql(`DROP TABLE "_ember_blobs_new"`);
    expect(t.stored(t.get(t.insert({ title: "b", body: BIG })).body.id)?.in).toBe("new");
    // The other one, whose insert is not after a count.
    t.sql(`DROP TABLE "_ember_blobs_kept"`);
    expect(t.stored(t.get(t.insert({ title: "c", body: "small" })).body.id)?.in).toBe("kept");
  });
});

describe("where the kind can stand (§8)", () => {
  const refusal = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return (e as Error).message;
    }
    return "allowed";
  };
  const one = (table: any, extra: object = {}) => refusal(() => defineSchema({ tables: { notes: table, other: defineTable({ x: v.number() }) }, ...extra }));

  test.each([
    ["an index", () => defineTable(note).index("by_body", ["body"])],
    ["a search index", () => defineTable(note).searchIndex("s", { searchField: "body" } as never)],
    ["a search filter", () => defineTable(note).searchIndex("s", { searchField: "title", filterFields: ["body"] } as never)],
    ["an aggregate", () => defineTable(note).aggregate("a", { by: ["body"] } as never)],
  ])("%s that reads it is refused, and says the field", (_, table) => {
    expect(refusal(() => defineSchema({ tables: { notes: table() } } as never))).toMatch(/\bbody\b/);
  });

  test("a replicated table, two types in one place, an encrypted field", () => {
    expect(one(defineTable(note).replicated())).toMatch(/\.replicated\(\) table cannot have one/);
    expect(one(defineTable(v.union(v.object({ kind: v.literal("a"), body: v.blob() }), v.object({ kind: v.literal("b"), body: v.string() }))))).toMatch(/body is a v\.blob\(\) in one place and another type in another/);
    expect(one(defineTable(v.union(v.object({ kind: v.literal("a"), body: v.blob() }), v.object({ kind: v.literal("b"), text: v.string() }))))).toBe("allowed");
    expect(one(defineTable({ title: v.string(), body: v.blob() }).e2ee({ fields: ["body"], scope: "org", mode: "optional" } as never))).toBe("allowed"); // the rules are in blobs-e2ee.test.ts
    expect(one(defineTable({ title: v.string(), body: v.blob() }).e2ee({ fields: ["title"], scope: "org", mode: "optional" } as never))).toBe("allowed");
  });

  test("a union of a body and another type in one field, also through another union or in a list: null alone goes with it", () => {
    for (const other of [v.string(), v.bytes(), v.any(), v.object({ id: v.string(), size: v.number() }), v.union(v.null(), v.number())]) {
      expect(one(defineTable({ body: v.union(other as never, v.blob()) }))).toMatch(/^Table notes: body is a v\.blob\(\) in one place and another type in another/);
      expect(one(defineTable({ list: v.array(v.object({ body: v.union(v.blob(), other as never) })) }))).toMatch(/^Table notes: list\[\]\.body is a v\.blob\(\) in one place/);
    }
    for (const body of [v.union(v.blob(), v.null()), v.nullable(v.blob()), v.optional(v.union(v.null(), v.blob()))]) expect(one(defineTable({ body }))).toBe("allowed");
  });

  test("a union table writes the body of the variant that has it", () => {
    const u = defineSchema({ tables: { ...schema.tables, notes: defineTable(v.union(v.object({ kind: v.literal("a"), body: v.blob() }), v.object({ kind: v.literal("b"), text: v.string() }))) } } as never) as unknown as typeof schema;
    const t = setup({ schema: u });
    const id = t.insert({ kind: "a", body: "x" });
    expect(t.stored(t.get(id).body.id)?.in).toBe("kept");
    expect(t.get(t.insert({ kind: "b", text: "t" }))).toMatchObject({ text: "t" });
    expect(codeOf(() => t.insert({ kind: "b", text: "t", body: "x" }))).toBe("ValidationError");
    expect(t.files()).toHaveLength(1);
  });

  test("a component's table", () => {
    const store = defineComponent({
      name: "store",
      schema: defineSchema({ tables: { docs: defineTable({ body: v.blob() }) } }),
      functions: { lib: { put: mutation({ args: { body: v.blob() }, handler: ((ctx: any, { body }: any) => ctx.db.get(ctx.db.insert("docs", { body })).body) as never }) } },
    } as never);
    expect(store).toBeDefined();
  });
});

describe("migrations (§8)", () => {
  const at = (notes: any) => defineSchema({ tables: { ...schema.tables, notes } } as never) as unknown as typeof schema;
  const step = (from: any, to: any, doc: object | null) => {
    const t = setup({ schema: at(from) });
    if (doc) t.insert(doc);
    return { t, code: codeOf(() => setup({ driver: t.driver, schema: at(to) })) };
  };
  const ref = v.object({ id: v.string(), size: v.number() });

  test.each([
    ["string to blob", { b: v.string() }, { b: v.blob() }],
    ["blob to string", { b: v.blob() }, { b: v.string() }],
    ["blob to any", { b: v.blob() }, { b: any() }],
    ["any to blob", { b: any() }, { b: v.blob() }],
    ["an item of an array", { b: v.array(v.string()) }, { b: v.array(v.blob()) }],
  ])("%s is refused on a table with rows, and nothing changes without", (_, from, to) => {
    const b = JSON.stringify(from.b.shape).includes("array") ? ["x"] : "x";
    expect(step(defineTable(from), defineTable(to), { b }).code).toBe("MigrationRefused");
    expect(step(defineTable(from), defineTable(to), null).code).toBe("no error");
  });

  test("a field that goes is refused while a document has it, as any field", () => {
    const both = defineTable({ t: v.string(), b: v.optional(v.blob()) });
    expect(step(both, defineTable({ t: v.string() }), { t: "x", b: "x" }).code).toBe("MigrationRefused");
    expect(step(both, defineTable({ t: v.string() }), { t: "x" }).code).toBe("no error");
  });

  test("what looks like a reference does not become one", () => {
    expect(step(defineTable({ b: ref }), defineTable({ b: v.blob() }), { b: { id: "x", size: 1 } }).code).toBe("MigrationRefused");
    expect(step(defineTable({ b: v.blob() }), defineTable({ b: ref }), { b: "x" }).code).toBe("MigrationRefused");
  });

  test("a widening to optional or null, and a new optional field, are not changes of the body", () => {
    for (const to of [v.optional(v.blob()), v.union(v.null(), v.blob())]) {
      const { t, code } = step(defineTable({ b: v.blob() }), defineTable({ b: to }), { b: "x" });
      expect(code).toBe("no error");
      expect(t.files()[0]).toMatchObject({ refcount: 1 });
    }
    expect(step(defineTable({ b: v.union(v.null(), v.blob()) }), defineTable({ b: v.union(v.null(), v.string()) }), { b: null }).code).toBe("MigrationRefused");
    expect(step(defineTable({ t: v.string() }), defineTable({ t: v.string(), b: v.optional(v.blob()) }), { t: "x" }).code).toBe("no error");
  });
});

describe("an export and an import (docs/design/blob-fields.md §7)", () => {
  const ago = (ms: number) => Date.now() - ms;
  const HOUR = 3_600_000;
  type Up = { size: number; uploaded: number };
  const body = (id: string, content: string, o: Partial<ImportBody> = {}): ImportBody => {
    const bytes = new TextEncoder().encode(content);
    return { id, size: bytes.byteLength, text: true, table: "notes", createdAt: 5, ...(bytes.byteLength <= BLOB_KEEP_BYTES ? { bytes } : {}), ...o };
  };
  const newId = () => newStorageId(1_700_000_000_000);
  const send = (t: ReturnType<typeof setup>, rows: ImportBody[], objects: Record<string, Up> = {}, maxAgeMs = 12 * HOUR) => t.engine.importer.bodies(rows, { objects: new Map(Object.entries(objects)), maxAgeMs });
  /** A large body with an object of its own. */
  const uploaded = (id: string, content: string, o: Partial<Up> = {}) => {
    const key = newImportKey(SHARD, id);
    const row = body(id, content, { key });
    return { row, objects: { [key]: { size: row.size, uploaded: ago(1000), ...o } } };
  };
  const doc = (body: { id: string; size: number }, x: object = {}) => ({ _id: makeId("notes", 1_700_000_000_000, Math.random), _creationTime: 7, title: "a", body: { id: body.id, size: body.size }, ...x });
  const importDocs = (t: ReturnType<typeof setup>, docs: object[]) => {
    t.engine.importer.begin({ tables: ["notes"] } as never);
    const r = t.engine.importer.documents("notes", docs as never);
    expect(r.invalid).toEqual([]);
    return t.engine.importer.finish();
  };
  const all = (t: ReturnType<typeof setup>): ImportBody[] => {
    const out: ImportBody[] = [];
    for (let after: number | null = 0; after !== null; ) {
      const p = t.engine.importer.page("_blobs", after, 2);
      out.push(...(p.docs as ImportBody[]));
      after = p.next;
    }
    return out;
  };

  test("another shard gets the documents and the bodies, with their ids", () => {
    const a = setup();
    const id = a.insert({ title: "a", body: "small", more: BIG });
    a.insert({ title: "b", body: new Uint8Array([0, 255]) });
    a.run("t:remove", { id: a.insert({ title: "gone", body: "gone" }) });
    const rows = all(a);
    expect(rows.map((r) => [r.size, r.text, r.table, r.bytes?.byteLength])).toEqual([[5, true, "notes", 5], [BIG.length, true, "notes", undefined], [2, false, "notes", 2]]);
    const meta = a.engine.importer.describe();
    expect(meta).toMatchObject({ blobs: 3 });

    const b = setup();
    // What it does not have is asked for: only what is too large for the row.
    const large = rows[1]!;
    expect(send(b, rows)).toMatchObject({ written: 2, need: [large.id] });
    const up = uploaded(large.id, BIG);
    expect(send(b, [{ ...large, key: up.row.key! }], up.objects)).toEqual({ written: 1, need: [], inR2: [] });
    expect(send(b, rows)).toEqual({ written: 0, need: [], inR2: [{ id: large.id, key: up.row.key }] });
    expect(importDocs(b, a.engine.importer.page("notes", 0).docs as object[])).toMatchObject({ refcounts: 3 });
    expect(b.get(id)).toEqual(a.get(id));
    expect(b.files().map((f) => [f.id, f.refcount, f.state, f.zero_since])).toEqual(rows.map((r) => [r.id, 1, r === large ? "stored" : "local", null]).sort((x, y) => (x[0]! < y[0]! ? -1 : 1)));
    expect(b.files().find((f) => f.id === large.id)!.key).toBe(up.row.key);
    expect(text(b.stored(rows[0]!.id)?.bytes)).toBe("small");
    const sorted = (x: ImportBody[]) => [...x].sort((y, z) => (y.id < z.id ? -1 : 1));
    expect(sorted(all(b))).toEqual(sorted(rows));
    // A mutation goes on with them as with its own.
    b.run("t:copy", { id });
    expect(b.count(b.get(id).body.id)).toBe(2);
  });

  test("a page of documents says what they name, and a body that was let go of since is read by its id", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "old" });
    const { body: was } = t.get(id);
    t.insert({ title: "b", body: "b" });
    expect(t.engine.importer.page("notes", 0).refs).toEqual(expect.arrayContaining([was.id]));
    expect(t.engine.importer.page("notes", 0).refs).toHaveLength(2);
    t.run("t:patch", { id, doc: { body: "new" } });
    expect(all(t).map((r) => r.id)).not.toContain(was.id);
    const page = t.engine.importer.page("_blobs", 0, 1, [was.id, newId()]);
    expect([page.docs.map((r) => (r as ImportBody).id), page.next]).toEqual([[was.id], null]);
  });

  test("a row that lives stays as it is; with another content under its id the import is refused", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "a", more: BIG });
    const doc = t.get(id) as unknown as Record<"body" | "more", { id: string }>;
    const before = t.files();
    const up = uploaded(doc.more.id, BIG);
    expect(send(t, [body(doc.body.id, "a"), up.row], up.objects)).toEqual({ written: 0, need: [], inR2: [] });
    expect(t.files()).toEqual(before);
    for (const other of [body(doc.body.id, "ab"), body(doc.body.id, "a", { text: false })]) expect(codeOf(() => send(t, [body(newId(), "new"), other]))).toBe("ImportConflict");
    expect(t.files()).toEqual(before);
  });

  test("a body that waits for its collection gets the new bytes, and its old key a row of its own", () => {
    for (const state of ["local", "stored"]) {
      const t = setup();
      const id = t.insert({ title: "a", body: BIG, more: "small" });
      const old = t.get(id) as unknown as Record<"body" | "more", { id: string; size: number }>;
      if (state === "stored") {
        t.sql(`UPDATE "_files" SET "state" = 'stored' WHERE "id" = ?`, old.body.id);
        t.sql(`DELETE FROM "_ember_blobs_new"`);
      }
      const key = t.files().find((f) => f.id === old.body.id)!.key;
      t.run("t:remove", { id });
      expect(send(t, [body(old.body.id, BIG), body(old.more.id, "small")])).toMatchObject({ written: 1, need: [old.body.id] });
      const up = uploaded(old.body.id, BIG);
      const from = Date.now();
      expect(send(t, [up.row], up.objects)).toMatchObject({ written: 1, need: [] });
      const files = t.files();
      expect(files).toHaveLength(3);
      expect(files.find((f) => f.id === old.body.id)).toMatchObject({ state: "stored", key: up.row.key, zero_since: null, refcount: 0 });
      expect(files.find((f) => f.id === old.more.id)).toMatchObject({ state: "local", zero_since: null });
      expect(t.stored(old.body.id)).toBeUndefined();
      const row = files.find((f) => f.key === key)!;
      expect(row).toMatchObject({ id: expect.stringMatching(/^_old_[0-9A-HJKMNP-TV-Z]{26}$/), state: "stored", refcount: 0, size: BIG.length });
      expect(row.zero_since).toBeGreaterThanOrEqual(from);
      // It is no second body: not in the export, not in the numbers, and nothing takes its id.
      expect(all(t).map((r) => r.id).sort()).toEqual([old.body.id, old.more.id].sort());
      expect(t.engine.importer.page("_blobs", 0, 9, [row.id as string]).docs).toEqual([]);
      const bodies = BlobBodies.ofDriver(t.driver, { shard: () => SHARD, blobUrls: () => "signed" });
      expect([bodies.read(row.id as string), bodies.url({ id: row.id as string }, {}, 5), bodies.url({ id: old.body.id }, {}, 5)]).toEqual([null, null, "signed"]);
      expect(t.engine.importer.describe().blobs).toBe(2);
      const named = { id: row.id as string, size: BIG.length };
      t.engine.importer.begin({ tables: ["notes"] } as never);
      expect(t.engine.importer.documents("notes", [doc(named)]).invalid[0]!.message).toMatch(/not the id of a v\.blob\(\) body/);
      expect(codeOf(() => send(t, [body(named.id, "x")]))).toBe("ValidationError");
      expect(codeOf(() => t.insert({ title: "b", body: named }))).toBe("BlobRefUnknown");
      expect(importDocs(t, [doc(old.body, { more: old.more })])).toMatchObject({ refcounts: 2 });
      expect(t.files().find((f) => f.key === key)).toEqual(row);
    }
  });

  test("an object is taken once, and only when it is new, whole and this body's", () => {
    const t = setup();
    const id = newId();
    const need = { written: 0, need: [id], inR2: [] };
    for (const o of [{ uploaded: ago(12 * HOUR + 1000) }, { size: 5 }]) {
      const up = uploaded(id, BIG, o);
      expect(send(t, [up.row], up.objects)).toEqual(need);
    }
    const up = uploaded(id, BIG);
    expect(send(t, [up.row])).toEqual(need);
    expect(send(t, [up.row], up.objects, 500)).toEqual(need);
    for (const key of [blobKey(SHARD, id), newImportKey("org:other", id), newImportKey(SHARD, newId()), "f/x/y"]) {
      const r = () => send(t, [{ ...up.row, key }], { [key]: { size: up.row.size, uploaded: ago(0) } });
      if (parseBlobKey(key)) expect(codeOf(r)).toBe("ValidationError");
      else expect(r()).toEqual(need);
    }
    expect(t.files()).toEqual([]);
    expect(send(t, [up.row], up.objects)).toMatchObject({ written: 1, need: [] });
    // The call comes again after the document has gone: the key had its row.
    t.sql(`UPDATE "_files" SET "zero_since" = 1`);
    expect(send(t, [up.row], up.objects)).toEqual(need);
  });

  test("finish: a body that nobody names starts its grace, one that is gone does not come back", () => {
    const t = setup();
    const id = t.insert({ title: "a", body: "leaving" });
    const { body: leaving } = t.get(id);
    t.run("t:remove", { id });
    t.sql(`UPDATE "_files" SET "zero_since" = ?`, ago(BLOB_GRACE_MS));
    const [row] = t.files();
    const kept = body(newId(), "kept");
    const unnamed = body(newId(), "unnamed");
    send(t, [kept, unnamed]);
    const r = importDocs(t, [doc(kept), doc(leaving), doc({ id: newId(), size: 1 })]);
    expect(r.missingFiles).toMatchObject({ count: 2, ids: expect.arrayContaining([leaving.id]) });
    expect(t.files().find((f) => f.id === leaving.id)).toEqual(row);
    expect(t.files().find((f) => f.id === kept.id)).toMatchObject({ refcount: 1, zero_since: null });
    expect(t.files().find((f) => f.id === unnamed.id)).toMatchObject({ refcount: 0, zero_since: expect.any(Number) });
    // Asked again when nothing came, it says it again.
    for (let i = 0; i < 2; i++) expect(t.engine.importer.finish().missingFiles).toMatchObject({ count: 2 });
    // With its bytes it does.
    send(t, [body(leaving.id, "leaving")]);
    expect(t.engine.importer.finish().missingFiles).toMatchObject({ count: 1 });
    expect(t.files().find((f) => f.id === leaving.id)).toMatchObject({ refcount: 1, zero_since: null });
  });

  test("a document's reference is checked, and a file's id takes no body", () => {
    const t = setup();
    t.engine.importer.begin({ tables: ["notes"] } as never);
    const bad = [doc({ id: "x", size: 1 }), doc({ id: newId(), size: -1 }), { ...doc({ id: newId(), size: 1 }), body: "text" }];
    expect(t.engine.importer.documents("notes", bad).invalid).toHaveLength(3);
    const id = newId();
    t.engine.importer.files([{ id, sha256: "a".repeat(64), size: 1, contentType: null, createdAt: 1 }]);
    expect(codeOf(() => send(t, [body(id, "x")]))).toBe("ValidationError");
    for (const o of [{ size: BLOB_MAX_BYTES + 1, bytes: undefined }, { size: 2 }, { text: undefined }, { table: 1 }, { id: 5 }]) expect(codeOf(() => send(t, [{ ...body(newId(), "x"), ...o } as never]))).toBe("ValidationError");
  });
});

describe("when a body is gone (docs/design/blob-fields.md §7)", () => {
  const DAY = 24 * 3_600_000;
  /** A document whose body lost it `ago` ms before now, and is back without it, after the collector's turn `before`. Nothing of the import is finished. */
  const back = (ago: number, blobGraceMs?: number, before?: (bodies: (graceMs?: number) => BlobBodies, now: number) => void) => {
    const t = setup(blobGraceMs === undefined ? {} : { storage: { blobGraceMs } });
    const id = t.insert({ title: "a", body: BIG });
    const { body } = t.get(id);
    t.sql(`UPDATE "_files" SET "state" = 'stored'`);
    t.sql(`DELETE FROM "_ember_blobs_new"`);
    const [doc] = t.engine.importer.page("notes", 0).docs;
    t.run("t:remove", { id });
    t.now.t = Date.now();
    t.sql(`UPDATE "_files" SET "zero_since" = ?`, t.now.t - ago);
    const bodies = (graceMs?: number) => BlobBodies.ofDriver(t.driver, { shard: () => SHARD, ...(graceMs === undefined ? {} : { blobGraceMs: graceMs }) });
    before?.(bodies, t.now.t);
    t.engine.importer.begin({ tables: ["notes"] } as never);
    expect(t.engine.importer.documents("notes", [doc]).invalid).toEqual([]);
    return { t, id, body, bodies, row: () => t.files()[0]! };
  };

  test("before its grace is over any write, recount or finish takes it back", () => {
    for (const how of ["copy", "recount", "finish"]) {
      const { t, id, row, bodies } = back(30 * DAY);
      expect(bodies().due(t.now.t, 10)).toEqual([]);
      if (how === "copy") t.run("t:copy", { id });
      if (how === "recount") recountFiles(t.driver, t.engine.manifest);
      const fin = t.engine.importer.finish();
      expect([fin.missingFiles, row().refcount, row().zero_since], how).toEqual([undefined, how === "copy" ? 2 : 1, null]);
    }
  });

  test("after it nothing does: not a copy, nor a delete of the document that names it, nor a recount, nor finish, which says so", () => {
    const { t, id, body, row, bodies } = back(31 * DAY);
    const due = bodies().due(t.now.t, 10);
    expect(due.map((b) => b.id)).toEqual([body.id]);
    const was = row();
    bodies().deleting(due);
    expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
    expect(t.engine.importer.finish().missingFiles).toEqual({ count: 1, ids: [body.id] });
    recountFiles(t.driver, t.engine.manifest);
    expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
    t.run("t:patch", { id, doc: { title: "b" } });
    t.run("t:remove", { id });
    expect(row()).toEqual(was);
    expect(bodies().collected(due)).toBe(1);
  });

  test("the grace that counts is the one the delete was sent with, however long the next one is, and wherever the clock is", () => {
    for (const next of [31 * DAY, 90 * DAY]) {
      const { t, id, body, row, bodies } = back(2 * 3_600_000, next, (b, now) => b(3_600_000).deleting(b(3_600_000).due(now, 10)));
      expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
      t.now.t -= 3 * 3_600_000;
      expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
      expect(t.engine.importer.finish().missingFiles).toMatchObject({ count: 1 });
      recountFiles(t.driver, t.engine.manifest);
      expect(row().refcount).toBe(0);
      // Its delete failed, say: it is due now, and not when the longer grace is over.
      expect(bodies(next).nextDueAt()).toBeLessThan(t.now.t + DAY);
      expect(bodies(next).due(t.now.t, 10).map((b) => b.id)).toEqual([body.id]);
      // One that is let go of later has the new grace.
      const other = t.insert({ title: "c", body: "c" });
      t.now.t += 3 * 3_600_000;
      t.run("t:remove", { id: other });
      expect(bodies(next).due(t.now.t + next - 1, 10)).toHaveLength(1);
      expect(bodies(next).due(t.now.t + next, 10)).toHaveLength(2);
    }
  });

  test("a restore takes the note of the delete with it: 31 days say it then, also under a longer grace", () => {
    const { t, id, bodies } = back(31 * DAY, 90 * DAY);
    expect(bodies(90 * DAY).due(t.now.t, 10)).toEqual([]);
    expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
    expect(t.engine.importer.finish().missingFiles).toMatchObject({ count: 1 });
  });

  test("a delete sent the moment the grace is over, a restore that takes its note, and a next start whose clock is behind", () => {
    const { t, id, bodies } = back(31 * DAY);
    const due = bodies().due(t.now.t, 10);
    expect(due).toHaveLength(1);
    bodies().deleting(due);
    t.sql(`DELETE FROM "_ember_meta" WHERE "key" = 'blobs_gone'`);
    t.now.t -= 6 * 3_600_000;
    expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
  });

  test("a gone body does not come back by deleting its document and writing another in one mutation", () => {
    const { t, id, row } = back(31 * DAY);
    const was = row();
    expect(codeOf(() => t.run("t:move", { id }))).toBe("BlobRefUnknown");
    expect([row(), t.get(id) !== null]).toEqual([was, true]);
  });

  test("the note only grows: a later turn with bodies that are older takes nothing back", () => {
    let body: ReturnType<BlobBodies["due"]>[number] | undefined;
    const { t, id } = back(2 * 3_600_000, undefined, (bodies, now) => {
      const short = bodies(3_600_000);
      [body] = short.due(now, 10);
      short.deleting([body!]);
      short.deleting([{ ...body!, id: "older", zeroSince: body!.zeroSince - DAY }]);
    });
    expect(deletedUpTo((s, ...p) => t.driver.exec(s, ...p).rows)).toBe(body!.zeroSince);
    expect(codeOf(() => t.run("t:copy", { id }))).toBe("BlobRefUnknown");
  });

  test("a move in one mutation is one, whatever the grace; undone, it lets nothing go", () => {
    const t = setup({ storage: { blobGraceMs: 0 } });
    const id = t.insert({ title: "a", body: "a" });
    const moved = t.run("t:move", { id }) as string;
    expect(t.files()).toMatchObject([{ refcount: 1, zero_since: null }]);
    expect(t.get(moved).body).toEqual({ id: t.files()[0]!.id, size: 1 });
  });

  test("before finish, a copy that is made and deleted again: the body that this import brought stays", () => {
    const t = setup();
    const id = newStorageId(1);
    t.engine.importer.bodies([{ id, size: 1, text: true, table: "notes", createdAt: 1, bytes: new Uint8Array([120]) }], { objects: new Map(), maxAgeMs: 1 });
    t.engine.importer.begin({ tables: ["notes"] } as never);
    const doc = { _id: makeId("notes", 1_700_000_000_000, Math.random), _creationTime: 7, title: "a", body: { id, size: 1 } };
    t.engine.importer.documents("notes", [doc]);
    t.now.t = Date.now();
    t.run("t:remove", { id: t.run("t:copy", { id: doc._id }) });
    // Nobody can tell yet whether that was the last one: its time does not run.
    expect(t.files()).toMatchObject([{ refcount: 0, zero_since: null }]);
    expect(t.engine.importer.finish().missingFiles).toBeUndefined();
    expect(t.files()).toMatchObject([{ refcount: 1, zero_since: null }]);
  });

  test("a transaction saved halfway, accepted after months: a body whose delete was never sent has its reference again", () => {
    const { t, row } = back(90 * DAY);
    recountFiles(t.driver, t.engine.manifest);
    expect(row()).toMatchObject({ refcount: 1, zero_since: null });
  });

  test("a body whose object is gone while a document names it: the bytes are asked for, and get a new key", () => {
    const { t, id, body, row } = back(DAY);
    t.engine.importer.finish();
    const { key } = row();
    const ask = (lost: string[], o: Partial<ImportBody> = {}, objects = {}) =>
      t.engine.importer.bodies([{ id: body.id, size: body.size, text: true, table: "notes", createdAt: 1, ...o }], { objects: new Map(Object.entries(objects)), maxAgeMs: 1000, lost: new Set(lost) });
    const there = { written: 0, need: [], inR2: [{ id: body.id, key }] };
    expect([ask([]), ask(["another"]), ask([key as string])]).toEqual([there, there, { written: 0, need: [body.id], inR2: [] }]);
    const up = newImportKey(SHARD, body.id);
    expect(ask([key as string], { key: up }, { [up]: { size: body.size, uploaded: Date.now() } })).toEqual({ written: 1, need: [], inR2: [] });
    expect(t.files().find((f) => f.id === body.id)).toMatchObject({ key: up, refcount: 1, zero_since: null, state: "stored" });
    expect(t.files().find((f) => f.key === key)).toMatchObject({ id: expect.stringMatching(/^_old_/), refcount: 0 });
    t.run("t:copy", { id });
    expect(t.count(body.id)).toBe(2);
  });
});

test("the import's delete lets a body go, and its files never take a body's row", () => {
  const t = setup();
  const id = t.insert({ title: "a", body: "a" });
  const { body } = t.get(id);
  const [was] = t.files();
  const file = (x: string) => ({ id: x, sha256: "a".repeat(64), size: 3, contentType: "text/html", createdAt: 1 });
  // The whole batch: also the file beside it.
  expect(codeOf(() => t.engine.importer.files([file("other"), file(body.id)]))).toBe("ValidationError");
  expect(t.files()).toEqual([was]);
  t.engine.importer.begin({ tables: ["notes"] } as never);
  t.engine.importer.delete("notes", [id]);
  t.engine.importer.finish();
  expect(t.files()).toEqual([{ ...was, refcount: 0, zero_since: expect.any(Number) }]);
});

describe("an optimistic mutation, on the client", () => {
  const writes = (f: (ctx: any) => unknown) => mutation({ args: {}, handler: f as never }) as never;
  const setupLocal = () => {
    const reader = overlayReader({ scan: () => [], get: () => null }, schema);
    let seed = 0;
    return { reader, run: (f: (ctx: any) => unknown, again = false) => runLocalMutation(writes(f), {}, { schema, reader, now: 5, seed: again ? seed : ++seed }).value };
  };

  test("a body is a reference that waits: its size is known, its id is no id of the server", () => {
    const { reader, run } = setupLocal();
    const id = run((ctx) => ctx.db.insert("notes", { title: "a", body: "\u00e1b", more: new Uint8Array(5) })) as string;
    const read = () => reader.get("notes", id) as unknown as { body: { id: string; size: number }; more: { id: string; size: number } };
    expect(read()).toMatchObject({ body: { id: expect.stringMatching(/^pending:/), size: 3 }, more: { id: expect.stringMatching(/^pending:/), size: 5 } });
    expect(read().body.id).not.toBe(read().more.id);
    const { body } = read();
    run((ctx) => ctx.db.patch(id, { title: "b", more: ctx.db.get(id).body }));
    expect(read()).toMatchObject({ body, more: body });
    run((ctx) => ctx.db.replace(id, { title: "c", body: "new" }));
    const next = read().body;
    expect([next.size, next.id === body.id]).toEqual([3, false]);
    // The queue replays its mutations over each answer of the server: that alone is no other body.
    run((ctx) => ctx.db.replace(id, { title: "c", body: "new" }), true);
    expect(read().body).toEqual(next);
  });

  test("what is neither is refused, as on the server", () => {
    const { run } = setupLocal();
    for (const body of [1, null, { id: "b" }, ["a"]]) expect(codeOf(() => run((ctx) => ctx.db.insert("notes", { title: "a", body })))).toBe("ValidationError");
  });
});
