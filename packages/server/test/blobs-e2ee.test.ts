// Sealed bodies (docs/design/blob-fields.md §10, #244): a `v.blob()` among the encrypted fields of an `.e2ee()` table. The
// engine never opens an envelope, so the ones here are fakes of the right form; what it holds against each other is the id in
// a body's header and the one that the envelope names. Real ones: packages/e2ee.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  checkImportDoc,
  createEngine,
  defineSchema,
  defineTable,
  e2eeClientManifest,
  isE2eeEnvelope,
  mutationGeneric as mutation,
  overlayReader,
  queryGeneric as query,
  runLocalMutation,
  v,
  type E2eeEnvelope,
  type EmberError,
} from "../src/index.ts";
import { sealedBodyId } from "../src/e2ee-bodies.ts";

const any = v.unsafeAny;
const T0 = 1_700_000_000_000;

const page = { title: v.string(), status: v.optional(v.string()), body: v.blob(), extra: v.optional(v.blob()), maybe: v.nullable(v.blob()), open: v.optional(v.blob()) };
const E2EE = { scope: "org", fields: ["title", "body", "extra", "maybe"] } as const;
const schema = defineSchema({
  tables: {
    sealed: defineTable(page).e2ee({ mode: "required", ...E2EE }),
    mixed: defineTable({ ...page, body: v.optional(v.blob()), maybe: v.optional(v.nullable(v.blob())) }).e2ee({ mode: "optional", ...E2EE }),
    plain: defineTable({ body: v.optional(v.blob()) }),
  },
  unfinishedSealedBlobs: true,
});

let seals = 0;
/** An id of a body: 16 bytes, as text. */
const fidOf = (n: number): string => Buffer.from(new Uint8Array(16).fill(n)).toString("base64url");
/** A body as `EMBERF2` lays it out (docs/design/e2ee.md §9.2), of `size` bytes of plaintext. */
function body(n: number, size = 5, chunk = 1024): Uint8Array {
  const out = new Uint8Array(68 + size + 16 * Math.max(1, Math.ceil(size / chunk))).fill(7);
  out.set(new TextEncoder().encode("EMBERF2\0"));
  out.set(new Uint8Array(16).fill(n), 8);
  const view = new DataView(out.buffer);
  view.setUint32(24, chunk);
  view.setBigUint64(28, BigInt(size));
  return out;
}
/** An envelope that names bodies by the numbers of `body()`. */
const env = (bodies?: Record<string, number>, o: Partial<E2eeEnvelope> = {}): E2eeEnvelope => ({
  __e2ee: 1,
  alg: "aes-256-gcm",
  scope: "org:acme",
  epoch: 0,
  wk: new Uint8Array(80).fill(1),
  wkm: "scope-aes-gcm",
  iv: new Uint8Array(12).fill(++seals),
  ct: new Uint8Array(40).fill(3),
  kc: new Uint8Array(32).fill(seals),
  ...(bodies ? { bodies: Object.fromEntries(Object.entries(bodies).map(([k, n]) => [k, fidOf(n)])) } : {}),
  ...o,
});

const m = (handler: (ctx: any, a: any) => unknown) => mutation({ args: { a: any() }, handler: ((ctx: any, { a }: any) => handler(ctx, a)) as never });
const functions = {
  t: {
    insert: m((ctx, { doc, table = "sealed" }) => ctx.db.insert(table, doc)),
    insertBuffer: m((ctx, { doc }) => ctx.db.insert("sealed", { ...doc, body: doc.body.slice().buffer })),
    patch: m((ctx, { id, doc }) => ctx.db.patch(id, doc)),
    replace: m((ctx, { id, doc }) => ctx.db.replace(id, doc)),
    remove: m((ctx, { id }) => ctx.db.delete(id)),
    /** Writes `doc` to `to` with the body of `from`, which it reads (or not). */
    copy: m((ctx, { from, to, doc, ref, table = "sealed" }) => {
      const given = ref ?? ctx.db.get(from).body;
      return to ? ctx.db.patch(to, { ...doc, body: given }) : ctx.db.insert(table, { ...doc, body: given });
    }),
    twice: m((ctx, { id, first, second }) => {
      ctx.db.patch(id, first);
      ctx.db.patch(id, second);
    }),
    caught: m((ctx, { id, doc, then }) => {
      try {
        ctx.db.patch(id, doc);
      } catch {}
      ctx.db.patch(id, then);
    }),
    edit: mutation({ args: { id: v.id("sealed"), title: v.string(), body: v.blob(), maybe: v.optional(v.nullable(v.blob())) }, e2ee: { table: "sealed" }, handler: ((ctx: any, { id, ...rest }: any) => ctx.db.patch(id, rest)) as never }),
    editMixed: mutation({ args: { id: v.id("mixed"), title: v.string(), body: v.optional(v.blob()) }, e2ee: { table: "mixed" }, handler: ((ctx: any, { id, ...rest }: any) => ctx.db.replace(id, rest)) as never }),
    get: query({ args: { id: any() }, handler: ((ctx: any, { id }: any) => ctx.db.get(id)) as never }),
  },
};

type Row = Record<string, any>;
function setup(o: { schema: typeof schema; functions: object } = { schema, functions }) {
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: o.schema, functions: o.functions as never, driver, now: () => T0, storage: { shard: () => "org:acme", signer: null } });
  engine.migrate();
  const sql = (s: string, ...p: Array<string | number>): Row[] => driver.exec(s, ...p).rows as Row[];
  const run = (name: string, a: object): any => engine.runMutation(`t:${name}`, name.startsWith("edit") ? a : { a }).value;
  const get = (id: string) => engine.runQuery("t:get", { id }).value as Row;
  const count = (id: string) => Number(sql(`SELECT "refcount" FROM "_files" WHERE "id" = ?`, id)[0]?.refcount);
  /** What the row says of its bodies: the number in the header of the bytes that each reference is to. */
  const holds = (id: string): Row => {
    const d = get(id);
    return Object.fromEntries(
      ["body", "extra", "maybe"].flatMap((f) => {
        const ref = d[f];
        if (ref === undefined) return [];
        const r = sql(`SELECT "bytes" FROM "_ember_blobs_kept" WHERE "id" = ?`, ref.id)[0]!;
        return [[f, new Uint8Array(r.bytes)[8]]];
      }),
    );
  };
  /** A sealed document with the body 1. */
  const one = (more: object = {}): string => run("insert", { doc: { _e2ee: env({ body: 1 }), body: body(1), ...more } });
  return { driver, engine, sql, run, get, count, holds, one };
}
const refused = (f: () => unknown): EmberError & { data?: any } => {
  try {
    f();
  } catch (e) {
    return e as never;
  }
  throw new Error("it was not refused");
};
const codeOf = (f: () => unknown) => refused(f).code;

describe("the envelope", () => {
  test("`bodies` has 16 bytes for each field, and is not needed", () => {
    expect([undefined, {}, { body: fidOf(1) }].map((bodies) => isE2eeEnvelope({ ...env(), ...(bodies && { bodies }) }))).toEqual([true, true, true]);
    for (const bad of ["", "short", `${fidOf(1)}A`, `${fidOf(1).slice(0, 21)}B`, 1, null]) expect(isE2eeEnvelope({ ...env(), bodies: { body: bad } })).toBe(false);
    expect(isE2eeEnvelope({ ...env(), bodies: [fidOf(1)] })).toBe(false);
  });

  test("the id of a sealed body, only of bytes of the length its header gives", () => {
    for (const [size, chunk] of [[0, 1024], [1, 1024], [1024, 1024], [1025, 1024], [5000, 1 << 20]] as const) expect(sealedBodyId(body(3, size, chunk))).toBe(fidOf(3));
    expect(sealedBodyId(body(3).subarray(0, -1))).toBeUndefined();
    expect(sealedBodyId(Buffer.concat([body(3), new Uint8Array(1)]))).toBeUndefined();
    expect(sealedBodyId(body(3, 5, 1 << 21))).toBeUndefined();
    expect(sealedBodyId(new Uint8Array(100))).toBeUndefined();
    expect(sealedBodyId("EMBERF2\0")).toBeUndefined();
    // (A view into a larger buffer.)
    const all = new Uint8Array(500);
    all.set(body(4), 100);
    expect(sealedBodyId(all.subarray(100, 100 + body(4).byteLength))).toBe(fidOf(4));
  });
});

describe("the schema", () => {
  const t = (fields: Record<string, any>, e: object, o?: object) => () => defineSchema({ tables: { t: defineTable(fields).e2ee({ mode: "required", scope: "org", ...e } as never) }, ...o });
  const flag = { unfinishedSealedBlobs: true };
  test("a sealed body needs the flag, until the migrations take one", () => {
    expect(t({ body: v.blob() }, { fields: ["body"] })).toThrow("Table t: body has a v.blob(), which .e2ee() cannot encrypt yet");
    expect(t({ body: v.blob(), x: v.string() }, { fields: ["x"] })).not.toThrow();
  });
  test("a top-level field, optional or nullable, and nothing else", () => {
    for (const ok of [v.blob(), v.optional(v.blob()), v.nullable(v.blob()), v.optional(v.nullable(v.blob()))]) expect(t({ body: ok }, { fields: ["body"] }, flag)).not.toThrow();
    for (const bad of [v.array(v.blob()), v.record(v.blob()), v.object({ x: v.blob() }), v.optional(v.array(v.object({ x: v.blob() })))]) {
      expect(t({ body: bad }, { fields: ["body"] }, flag)).toThrow("Table t: body has a v.blob() inside another type, which .e2ee() cannot encrypt");
    }
    expect(t({ body: v.union(v.blob(), v.string()) }, { fields: ["body"] }, flag)).toThrow("is a v.blob() in one place and another type in another");
  });
  test("no blind index and no index", () => {
    expect(t({ body: v.blob() }, { fields: ["body"], blindIndexes: { body: { field: "body" } } }, flag)).toThrow("field body must hold strings");
    expect(() => defineSchema({ tables: { t: defineTable({ body: v.optional(v.blob()) }).e2ee({ mode: "optional", scope: "org", fields: ["body"] }).index("by_body", ["body" as never]) }, ...flag })).toThrow("index by_body reads body, a v.blob()");
  });
  test("a `required` table has the column of a sealed body, and the client's manifest says which fields are bodies", () => {
    const t = setup();
    const columns = (table: string) => t.sql(`SELECT "name" FROM pragma_table_info('${table}')`).map((r) => r.name);
    expect(columns("sealed")).not.toContain("title");
    t.one();
    const manifest = e2eeClientManifest(schema.manifest.tables, []);
    expect(manifest.tables.sealed!.bodies).toEqual({ body: "required", extra: "optional", maybe: "nullable" });
    expect(manifest.tables.mixed!.bodies).toEqual({ body: "optional", extra: "optional", maybe: "nullable" });
    expect(manifest.tables.plain).toBeUndefined();
  });
});

describe("the race: an envelope beside another body than its own", () => {
  test("a title edit that was sealed before the body was replaced is refused, and the other order as well", () => {
    const t = setup();
    const id = t.one();
    // Client A replaces the body; client B read the document before that, and its envelope has the key of the old one.
    t.run("patch", { id, doc: { _e2ee: env({ body: 2 }), body: body(2) } });
    const e = refused(() => t.run("patch", { id, doc: { _e2ee: env({ body: 1 }) } }));
    expect([e.code, e.data]).toEqual(["E2eeBodyConflict", { table: "sealed", id, fields: ["body"] }]);
    expect(e.message).toContain("Read again");
    expect(t.holds(id)).toEqual({ body: 2 });
    // B again, with the body as it is now.
    t.run("patch", { id, doc: { _e2ee: env({ body: 2 }) } });
    // The other order: B's title first, then A's body. Nothing is wrong with that.
    t.run("patch", { id, doc: { _e2ee: env({ body: 3 }), body: body(3) } });
    expect(t.holds(id)).toEqual({ body: 3 });
  });

  test("the body was removed, or a first one was added", () => {
    const t = setup();
    const id = t.one({ _e2ee: env({ body: 1, extra: 5 }), extra: body(5) });
    t.run("patch", { id, doc: { _e2ee: env({ body: 1 }), extra: null } });
    expect(t.holds(id)).toEqual({ body: 1 });
    expect(refused(() => t.run("patch", { id, doc: { _e2ee: env({ body: 1, extra: 5 }) } })).data.fields).toEqual(["extra"]);
    t.run("patch", { id, doc: { _e2ee: env({ body: 1, extra: 6 }), extra: body(6) } });
    // (Sealed when the document had no `extra`: it would leave a body without a key.)
    expect(refused(() => t.run("patch", { id, doc: { _e2ee: env({ body: 1 }) } })).data.fields).toEqual(["extra"]);
    expect(t.holds(id)).toEqual({ body: 1, extra: 6 });
  });
});

describe("keep, replace, remove", () => {
  const writes: Array<[string, (t: ReturnType<typeof setup>, id: string, doc: object) => unknown]> = [
    ["patch", (t, id, doc) => t.run("patch", { id, doc })],
    ["patch, the field named", (t, id, doc) => t.run("patch", { id, doc: { extra: undefined, ...doc } })],
    ["replace", (t, id, doc) => t.run("replace", { id, doc })],
    ["replace, the field named", (t, id, doc) => t.run("replace", { id, doc: { extra: undefined, body: undefined, ...doc } })],
  ];
  test.each(writes)("%s", (_, write) => {
    const t = setup();
    const id = t.one({ _e2ee: env({ body: 1, extra: 5 }), extra: body(5) });
    const was = t.get(id);
    write(t, id, { _e2ee: env({ body: 1, extra: 5 }) });
    expect(t.get(id).body).toEqual(was.body);
    expect([t.count(was.body.id), t.count(was.extra.id)]).toEqual([1, 1]);
    write(t, id, { _e2ee: env({ body: 2, extra: 5 }), body: body(2) });
    expect(t.holds(id)).toEqual({ body: 2, extra: 5 });
    expect([t.count(was.body.id), t.count(was.extra.id)]).toEqual([0, 1]);
    write(t, id, { _e2ee: env({ body: 2 }), extra: null });
    expect(t.holds(id)).toEqual({ body: 2 });
    expect(t.count(was.extra.id)).toBe(0);
    // A field that is not optional cannot be removed, one that is nullable can: `null` is in the envelope then, never beside it.
    expect(codeOf(() => write(t, id, { _e2ee: env(), body: null }))).toBe("ValidationError");
    write(t, id, { _e2ee: env({ body: 2, maybe: 8 }), maybe: body(8) });
    write(t, id, { _e2ee: env({ body: 2 }), maybe: null });
    expect(t.get(id)).not.toHaveProperty("maybe");
    // The reference as it was read is the same as leaving it out.
    write(t, id, { _e2ee: env({ body: 2 }), body: t.get(id).body });
    expect(t.holds(id)).toEqual({ body: 2 });
  });

  test("a call that leaves out a body the document has is refused, and told both ways", () => {
    const t = setup();
    const id = t.one({ _e2ee: env({ body: 1, extra: 5 }), extra: body(5) });
    const e = refused(() => t.run("replace", { id, doc: { _e2ee: env({ body: 1 }) } }));
    expect([e.code, e.data.fields]).toEqual(["E2eeBodyConflict", ["extra"]]);
    expect(e.message).toContain("null removes it");
  });

  test("an insert: `null` is no body, and content has to be sealed", () => {
    const t = setup();
    const id = t.one({ maybe: null, extra: null });
    expect(Object.keys(t.get(id)).sort()).toEqual(["_creationTime", "_e2ee", "_id", "body"]);
    const insert = (doc: object) => () => t.run("insert", { doc });
    expect(codeOf(insert({ _e2ee: env({ body: 1 }), body: "the text" }))).toBe("ValidationError");
    expect(codeOf(insert({ _e2ee: env({ body: 1 }), body: new Uint8Array(200) }))).toBe("ValidationError");
    expect(codeOf(insert({ _e2ee: env({ body: 1 }), body: body(1).subarray(0, -1) }))).toBe("ValidationError");
    expect(codeOf(insert({ _e2ee: env({ body: 2 }), body: body(1) }))).toBe("ValidationError");
    expect(codeOf(insert({ _e2ee: env(), body: body(1) }))).toBe("ValidationError");
    expect(codeOf(insert({ _e2ee: env({ body: 1, title: 1 }), body: body(1) }))).toBe("ValidationError");
    expect(codeOf(insert({ _e2ee: env({ body: 1, extra: 2 }), body: body(1) }))).toBe("E2eeBodyConflict");
    // Not a covered field: nobody sealed it, so it takes what it took, and the envelope has nothing to say of it.
    const open = t.run("insert", { doc: { _e2ee: env({ body: 1 }), body: body(1), open: "in clear" } });
    expect(t.get(open).open.size).toBe(8);
    expect(codeOf(insert({ _e2ee: env({ body: 1, open: 2 }), body: body(1), open: body(2) }))).toBe("ValidationError");
    // Bytes in an ArrayBuffer.
    t.run("insertBuffer", { doc: { _e2ee: env({ body: 1 }), body: body(1) } });
    expect(t.sql(`SELECT count(*) AS n FROM "sealed"`)[0]!.n).toBe(3);
  });

  test("a write without an envelope: another field goes, a body does not go alone", () => {
    const t = setup();
    const id = t.one({ status: "new" });
    t.run("patch", { id, doc: { status: "read" } });
    expect(t.get(id).status).toBe("read");
    expect(codeOf(() => t.run("patch", { id, doc: { body: body(2) } }))).toBe("ValidationError");
    expect(codeOf(() => t.run("patch", { id, doc: { body: undefined } }))).toBe("ValidationError");
    expect(codeOf(() => t.run("patch", { id, doc: { body: null } }))).toBe("ValidationError");
    expect(t.holds(id)).toEqual({ body: 1 });
  });

  test("a clear document and an encrypted one in an `optional` table", () => {
    const t = setup();
    const id = t.run("insert", { table: "mixed", doc: { title: "a", body: "clear", maybe: null } });
    // A client that did not say what becomes of the clear body: it would stay beside the envelope.
    expect(codeOf(() => t.run("replace", { id, doc: { _e2ee: env() } }))).toBe("E2eeBodyConflict");
    expect(codeOf(() => t.run("patch", { id, doc: { title: undefined, _e2ee: env({ body: 1 }) } }))).toBe("E2eeBodyConflict");
    t.run("patch", { id, doc: { title: undefined, _e2ee: env({ body: 1 }), body: body(1) } });
    expect(t.get(id)).not.toHaveProperty("maybe");
    expect(t.holds(id)).toEqual({ body: 1 });
    // The whole document in clear is its decryption: the sealed reference does not come along, nor can it be passed.
    expect(codeOf(() => t.run("replace", { id, doc: { title: "b", body: t.get(id).body } }))).toBe("ValidationError");
    t.run("replace", { id, doc: { title: "b" } });
    expect(t.get(id)).not.toHaveProperty("body");
    // And `replace` in clear still removes what it leaves out, as before.
    t.run("replace", { id, doc: { title: "c", body: "again" } });
    t.run("replace", { id, doc: { title: "d" } });
    expect(t.get(id)).not.toHaveProperty("body");
  });

  test("a row whose names are wrong (an import) takes another status, and content repairs it", () => {
    const t = setup();
    const id = t.one({ status: "new" });
    t.sql(`UPDATE "sealed" SET "_e2ee" = json_set("_e2ee", '$.bodies.body', ?)`, fidOf(9));
    t.run("patch", { id, doc: { status: "read" } });
    // Also when the function writes the whole document as it read it.
    const { _id, _creationTime, ...doc } = t.get(id);
    t.run("replace", { id, doc: { ...doc, status: "again" } });
    expect(codeOf(() => t.run("patch", { id, doc: { _e2ee: env({ body: 1 }) } }))).toBe("E2eeBodyConflict");
    t.run("patch", { id, doc: { _e2ee: env({ body: 2 }), body: body(2) } });
    t.run("patch", { id, doc: { _e2ee: env({ body: 2 }) } });
  });
});

describe("copies", () => {
  test("a body of a document that the mutation read, and none that it did not", () => {
    const t = setup();
    const x = t.one();
    const ref = t.get(x).body;
    const y = t.run("copy", { from: x, doc: { _e2ee: env({ body: 1 }) } });
    expect(t.get(y).body).toEqual(ref);
    expect(t.count(ref.id)).toBe(2);
    expect(codeOf(() => t.run("copy", { ref, doc: { _e2ee: env({ body: 1 }) } }))).toBe("BlobRefUnknown");
  });

  test("the body of X changed meanwhile: the error names Y, and what to read again is X", () => {
    const t = setup();
    const [x, y] = [t.one(), t.run("insert", { doc: { _e2ee: env({ body: 4 }), body: body(4) } })];
    t.run("patch", { id: x, doc: { _e2ee: env({ body: 2 }), body: body(2) } });
    const e = refused(() => t.run("copy", { from: x, to: y, doc: { _e2ee: env({ body: 1 }) } }));
    expect([e.code, e.data.id]).toEqual(["E2eeBodyConflict", y]);
    expect(e.message).toContain("for a copy, that other one");
    t.run("copy", { from: x, to: y, doc: { _e2ee: env({ body: 2 }) } });
    expect(t.holds(y)).toEqual({ body: 2 });
  });

  test("not between a clear document and a sealed one, nor into a plain table", () => {
    const t = setup();
    const sealed = t.one();
    const clear = t.run("insert", { table: "mixed", doc: { title: "a", body: "clear" } });
    const plain = t.run("insert", { table: "plain", doc: { body: "clear" } });
    for (const from of [clear, plain]) expect(codeOf(() => t.run("copy", { from, doc: { _e2ee: env({ body: 1 }) } }))).toBe("E2eeBodyConflict");
    expect(codeOf(() => t.run("copy", { from: sealed, table: "mixed", doc: { title: "b" } }))).toBe("ValidationError");
    expect(codeOf(() => t.run("copy", { from: sealed, table: "plain", doc: {} }))).toBe("ValidationError");
    // Among clear ones as ever.
    t.run("copy", { from: clear, table: "plain", doc: {} });
    t.run("copy", { from: plain, table: "mixed", doc: { title: "c" } });
  });

  test("two documents that say different things of one body: it is copied from neither", () => {
    const t = setup();
    const x = t.one();
    const y = t.run("copy", { from: x, doc: { _e2ee: env({ body: 1 }) } });
    t.sql(`UPDATE "sealed" SET "_e2ee" = json_set("_e2ee", '$.bodies.body', ?) WHERE "_id" = ?`, fidOf(9), y);
    const both = m((ctx, { x, y, doc }) => (ctx.db.get(y), ctx.db.patch(x, doc)));
    const engine = createEngine({ schema, functions: { t: { both } } as never, driver: t.driver, now: () => T0, storage: { shard: () => "org:acme", signer: null } });
    engine.migrate();
    for (const n of [1, 9]) expect(codeOf(() => engine.runMutation("t:both", { a: { x, y, doc: { _e2ee: env({ body: n }) } } }))).toBe("E2eeBodyConflict");
    // (Alone, X is as good as it was.)
    t.run("patch", { id: x, doc: { _e2ee: env({ body: 1 }) } });
  });
});

describe("several writes in one mutation", () => {
  test("the second keeps the body of the first, and not the one before it", () => {
    const t = setup();
    const id = t.one();
    t.run("twice", { id, first: { _e2ee: env({ body: 2 }), body: body(2) }, second: { _e2ee: env({ body: 2 }) } });
    expect(t.holds(id)).toEqual({ body: 2 });
    expect(codeOf(() => t.run("twice", { id, first: { _e2ee: env({ body: 3 }), body: body(3) }, second: { _e2ee: env({ body: 2 }) } }))).toBe("E2eeBodyConflict");
    expect(t.holds(id)).toEqual({ body: 2 });
  });

  test("a refused write that the handler catches leaves nothing", () => {
    const t = setup();
    const id = t.one();
    t.run("caught", { id, doc: { _e2ee: env({ body: 3 }), body: body(4) }, then: { _e2ee: env({ body: 1 }) } });
    expect(t.holds(id)).toEqual({ body: 1 });
    expect(t.sql(`SELECT count(*) AS n FROM "_files"`)[0]!.n).toBe(1);
  });
});

describe("mutation({ e2ee })", () => {
  test("the sealed arguments: bytes, null, or nothing for a body; never a string", () => {
    const t = setup();
    const id = t.one();
    t.run("edit", { id, _e2ee: env({ body: 1 }) });
    t.run("edit", { id, _e2ee: env({ body: 2, maybe: 3 }), body: body(2), maybe: body(3) });
    t.run("edit", { id, _e2ee: env({ body: 2 }), maybe: null });
    expect(t.holds(id)).toEqual({ body: 2 });
    for (const x of ["text", 1, { id: "x", size: 1 }]) expect(codeOf(() => t.run("edit", { id, _e2ee: env({ body: 2 }), body: x }))).toBe("ValidationError");
    expect(codeOf(() => t.run("edit", { id, _e2ee: env({ body: 2 }), title: "in clear" }))).toBe("ValidationError");
    expect(codeOf(() => t.run("edit", { id, title: "in clear", body: "x" }))).toBe("ValidationError");
  });
  test("an `optional` table takes the arguments in clear as well", () => {
    const t = setup();
    const id = t.run("insert", { table: "mixed", doc: { title: "a", body: "clear" } });
    t.run("editMixed", { id, title: "b", body: "text" });
    t.run("editMixed", { id, _e2ee: env({ body: 1 }), body: body(1) });
    t.run("editMixed", { id, _e2ee: env({ body: 1 }) });
    expect(t.holds(id)).toEqual({ body: 1 });
  });
});

describe("the import", () => {
  const check = (doc: object, table: "sealed" | "mixed" = "sealed") =>
    checkImportDoc(table, schema.manifest.tables[table]!, { _id: `${table}_01HF7YAT00AAAAAAAAAAAAAAAA`, _creationTime: 1, ...doc }, { tableOfId: (id) => id.slice(0, id.indexOf("_")), documentSize: 1e6 });
  const ref = { id: "_storage_01HF7YAT00AAAAAAAAAAAAAAAA", size: 89 };
  test("the envelope names the bodies that the document refers to, and no others", () => {
    expect(check({ _e2ee: env({ body: 1 }), body: ref })).toMatchObject({ body: ref });
    expect(check({ _e2ee: env() })).toMatchObject({ _e2ee: {} });
    expect(check({ title: "clear", body: ref }, "mixed")).toMatchObject({ body: ref });
    for (const doc of [{ _e2ee: env(), body: ref }, { _e2ee: env({ body: 1 }) }, { _e2ee: env({ body: 1, extra: 2 }), body: ref }, { _e2ee: env({ body: 1, title: 2 }), body: ref }, { _e2ee: env({ open: 1 }), open: ref }]) {
      expect(check(doc)).toMatch(/^_e2ee.bodies: /);
    }
  });
  test("a sealed body is its reference and nothing else", () => {
    for (const x of [null, "text", { ...ref, key: "x" }, { id: ref.id }, body(1)]) expect(check({ _e2ee: env({ body: 1 }), body: x })).toMatch(/plaintext fields not allowed/);
    expect(check({ _e2ee: env({ body: 1 }), body: { ...ref, id: "x" } })).toMatch(/is not the id of a v.blob/);
  });
});

/**
 * Several clients that each write from what they read last, in any order. After every step, each document's envelope names
 * the bodies that its row refers to: so whoever opens the envelope can open them.
 */
describe("random writes by several clients", () => {
  const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  test.each([1, 2, 3, 4, 5, 6])("seed %i", (seed) => {
    const t = setup();
    const next = rng(seed * 7919);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
    const ids: string[] = [0, 1, 2].map((n) => t.run("insert", { doc: { _e2ee: env({ body: n + 1 }), body: body(n + 1) } }));
    let bodies = 10;
    type Known = { ref: Row | undefined; n: number | undefined };
    const FIELDS = ["body", "extra", "maybe"] as const;
    const num = (fid: string | undefined) => (fid === undefined ? undefined : Buffer.from(fid, "base64url")[0]);
    const read = (id: string): Record<string, Known> => {
      const d = t.get(id);
      return Object.fromEntries(FIELDS.map((f) => [f, { ref: d[f], n: num(d._e2ee.bodies?.[f]) }]));
    };
    const clients = [0, 1, 2].map(() => new Map(ids.map((id) => [id, read(id)])));
    const seen = { ok: 0, E2eeBodyConflict: 0, BlobRefUnknown: 0 };
    for (let step = 0; step < 150; step++) {
      const mine = pick(clients);
      const id = pick(ids);
      if (next() < 0.3) {
        mine.set(id, read(id));
        continue;
      }
      const was = mine.get(id)!;
      const names: Record<string, number> = {};
      const doc: Row = {};
      let from: string | undefined;
      for (const f of FIELDS) {
        const what = next();
        if (what < 0.2) {
          names[f] = bodies = (bodies + 1) % 250;
          doc[f] = body(names[f]);
        } else if (what < 0.3 && f !== "body") doc[f] = null;
        else if (what < 0.4 && f === "body") {
          from = pick(ids);
          names.body = mine.get(from)!.body!.n!;
        } else if (was[f]!.n !== undefined) names[f] = was[f]!.n;
      }
      doc._e2ee = env(names);
      const code = (() => {
        try {
          if (from) t.run("copy", { from, to: id, doc });
          else t.run(pick(["patch", "replace"]), { id, doc });
          return "ok";
        } catch (e) {
          return (e as EmberError).code;
        }
      })();
      seen[code as keyof typeof seen]++;
      if (next() < 0.7) mine.set(id, read(id));
      for (const x of ids) {
        const d = t.get(x);
        expect(Object.fromEntries(Object.entries(d._e2ee.bodies ?? {}).map(([f, fid]) => [f, num(fid as string)]))).toEqual(t.holds(x));
      }
    }
    expect(seen.ok).toBeGreaterThan(20);
    expect(seen.E2eeBodyConflict).toBeGreaterThan(5);
    expect(Object.keys(seen).sort()).toEqual(["BlobRefUnknown", "E2eeBodyConflict", "ok"]);
    // Every body is counted as often as a document has it.
    const refs = ids.flatMap((x) => FIELDS.flatMap((f) => (t.get(x)[f] ? [t.get(x)[f].id as string] : [])));
    for (const r of new Set(refs)) expect(t.count(r)).toBe(refs.filter((x) => x === r).length);
  });
});

/** The rules of the local engine (optimistic updates, offline) are the server's: the same writes, the same answers. */
describe("the local engine", () => {
  const id = "sealed_01HF7YAT00AAAAAAAAAAAAAAAA";
  const other = "sealed_01HF7YAT01AAAAAAAAAAAAAAAA";
  const clear = "mixed_01HF7YAT00AAAAAAAAAAAAAAAA";
  const ref = (n: number) => ({ id: `_storage_01HF7YAT0${n}AAAAAAAAAAAAAAAA`, size: 89 });
  const docs = (): Row[] => [
    { _id: id, _creationTime: T0, _e2ee: env({ body: 1, extra: 5 }), body: ref(1), extra: ref(5) },
    { _id: other, _creationTime: T0, _e2ee: env({ body: 2 }), body: ref(2) },
    { _id: clear, _creationTime: T0, title: "a", body: ref(3), maybe: null },
  ];
  const run = (name: string, a: object, at = id): Row | string => {
    const rows = docs();
    const reader = overlayReader({ get: (_t: string, x: string) => rows.find((d) => d._id === x) ?? null, scan: () => [] } as never, schema);
    try {
      runLocalMutation((functions.t as any)[name], { a }, { schema, reader, now: T0 });
    } catch (e) {
      return (e as EmberError).code;
    }
    return (reader as any).get(at.slice(0, at.indexOf("_")), at);
  };
  const pending = { id: expect.stringMatching(/^pending/), size: 89 };

  test("keeps, replaces and removes as the server does", () => {
    for (const name of ["patch", "replace"]) {
      const write = (doc: object) => run(name, { id, doc });
      expect(write({ _e2ee: env({ body: 1, extra: 5 }) })).toMatchObject({ body: ref(1), extra: ref(5) });
      expect(write({ _e2ee: env({ body: 1, extra: 5 }), body: undefined })).toMatchObject({ body: ref(1), extra: ref(5) });
      expect(write({ _e2ee: env({ body: 7, extra: 5 }), body: body(7) })).toMatchObject({ body: pending, extra: ref(5) });
      const removed = write({ _e2ee: env({ body: 1 }), extra: null });
      expect(removed).toMatchObject({ body: ref(1) });
      expect(removed).not.toHaveProperty("extra");
      expect(write({ _e2ee: env({ body: 1 }) })).toBe("E2eeBodyConflict");
      expect(write({ _e2ee: env({ body: 9, extra: 5 }) })).toBe("E2eeBodyConflict");
      expect(write({ _e2ee: env({ extra: 5 }), body: null })).toBe("ValidationError");
      expect(write({ _e2ee: env({ body: 7, extra: 5 }), body: "text" })).toBe("ValidationError");
    }
  });
  test("two writes, a copy, an insert, and a document that gets encrypted", () => {
    expect(run("twice", { id, first: { _e2ee: env({ body: 7, extra: 5 }), body: body(7) }, second: { _e2ee: env({ body: 7, extra: 5 }) } })).toMatchObject({ body: pending });
    expect(run("twice", { id, first: { _e2ee: env({ body: 7, extra: 5 }), body: body(7) }, second: { _e2ee: env({ body: 1, extra: 5 }) } })).toBe("E2eeBodyConflict");
    expect(run("copy", { from: other, to: id, doc: { _e2ee: env({ body: 2, extra: 5 }) } })).toMatchObject({ body: ref(2) });
    expect(run("copy", { from: other, to: id, doc: { _e2ee: env({ body: 1, extra: 5 }) } })).toBe("E2eeBodyConflict");
    expect(run("insert", { doc: { _e2ee: env({ body: 7 }), body: body(6) } })).toBe("ValidationError");
    const sealed = run("replace", { id: clear, doc: { _e2ee: env({ body: 7 }), body: body(7) } }, clear);
    expect(sealed).toMatchObject({ body: pending });
    expect(sealed).not.toHaveProperty("maybe");
    expect(run("replace", { id: clear, doc: { _e2ee: env() } }, clear)).toBe("E2eeBodyConflict");
  });
});

test("a table without an encrypted body pays nothing: the statements of its writes and reads are the ones it had, and none asks for a body", () => {
  const fields = { title: v.string(), status: v.optional(v.string()) };
  const s = defineSchema({
    tables: {
      without: defineTable(fields).e2ee({ mode: "required", scope: "org", fields: ["title"] }),
      with_it: defineTable({ ...fields, body: v.optional(v.blob()) }).e2ee({ mode: "required", scope: "org", fields: ["title", "body"] }),
    },
    unfinishedSealedBlobs: true,
  });
  const driver = createNodeSqliteDriver();
  const seen: string[] = [];
  const logged = Object.assign(Object.create(driver) as typeof driver, { exec: (q: string, ...p: never[]) => (seen.push(q), driver.exec(q, ...p)) });
  const engine = createEngine({ schema: s, functions: functions as never, driver: logged, now: () => T0, storage: { shard: () => "org:acme", signer: null } });
  engine.migrate();
  const statements = (table: string) => {
    seen.length = 0;
    const id = engine.runMutation("t:insert", { a: { table, doc: { _e2ee: env(), status: "a" } } }).value as string;
    engine.runMutation("t:patch", { a: { id, doc: { _e2ee: env() } } });
    engine.runMutation("t:replace", { a: { id, doc: { _e2ee: env(), status: "b" } } });
    engine.runQuery("t:get", { id });
    engine.runMutation("t:remove", { a: { id } });
    return seen.map((q) => q.replaceAll(table, "t"));
  };
  for (const t of ["without", "with_it"]) statements(t); // (what a shard does once)
  const plain = statements("without");
  expect(plain.length).toBeGreaterThan(5);
  expect(plain.filter((q) => /_files|_ember_blobs/.test(q))).toEqual([]);
  // One that could have a body, and has none, neither.
  expect(statements("with_it")).toEqual(plain);
});

describe("a table whose encrypted fields have no body (no flag)", () => {
  const letters = { title: v.string(), avatar: v.optional(v.blob()), n: v.optional(v.number()) };
  const plainSchema = defineSchema({
    tables: {
      letters: defineTable(letters).e2ee({ mode: "required", scope: "org", fields: ["title"] }),
      notes: defineTable({ title: v.string(), n: v.optional(v.number()) }).e2ee({ mode: "optional", scope: "org", fields: ["title"] }),
    },
  });
  const { insert, patch, replace, get } = functions.t;
  const copyAvatar = m((ctx, { from, to }) => ctx.db.patch(to, { avatar: ctx.db.get(from).avatar }));
  const own = { t: { insert, patch, replace, get, copyAvatar } };
  const make = () => setup({ schema: plainSchema as never, functions: own });
  /** Names of bodies that this table does not have: its clear body, an encrypted field that is none, unknown ones, very many. */
  const names: Record<string, number>[] = [{ avatar: 1 }, { title: 1 }, { nope: 1 }, { __proto__x: 1 }, Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`f${i}`, 1]))];

  test("a write whose envelope names a body is refused, by insert, patch and replace, in both modes", () => {
    const { run, get } = make();
    for (const table of ["letters", "notes"]) {
      const id = run("insert", { table, doc: { _e2ee: env() } });
      const before = get(id);
      for (const bodies of names) {
        expect(codeOf(() => run("insert", { table, doc: { _e2ee: env(bodies) } }))).toBe("ValidationError");
        for (const name of ["patch", "replace"]) expect(refused(() => run(name, { id, doc: { _e2ee: env(bodies) } })).message).toContain("is not an encrypted v.blob() field");
      }
      expect(get(id)).toEqual(before);
    }
    expect(codeOf(() => run("insert", { table: "letters", doc: { _e2ee: env({ avatar: 1 }), avatar: body(1) } }))).toBe("ValidationError");
  });

  test("its clear body is written, kept and copied as in any table", () => {
    const { run, get } = make();
    const from = run("insert", { table: "letters", doc: { _e2ee: env(), avatar: new Uint8Array([1, 2]) } });
    const to = run("insert", { table: "letters", doc: { _e2ee: env() } });
    run("copyAvatar", { from, to });
    run("patch", { id: from, doc: { _e2ee: env(), n: 1 } });
    expect([get(to).avatar, get(from).n]).toEqual([get(from).avatar, 1]);
    // An envelope without a body may say so.
    run("patch", { id: from, doc: { _e2ee: env({}) } });
  });

  test("what an older server stored with such a name: another field can be written, its clear body copied, an import refuses it", () => {
    const { run, get, sql } = make();
    const id = run("insert", { table: "letters", doc: { _e2ee: env({}), avatar: new Uint8Array([1, 2]) } });
    const to = run("insert", { table: "letters", doc: { _e2ee: env() } });
    const [{ col, value }] = Object.entries(sql(`SELECT * FROM "letters" WHERE "_id" = ?`, id)[0]!).flatMap(([col, value]) => (typeof value === "string" && value.includes(`"bodies":{}`) ? [{ col, value }] : [])) as [{ col: string; value: string }];
    sql(`UPDATE "letters" SET "${col}" = ? WHERE "_id" = ?`, value.replace(`"bodies":{}`, `"bodies":{"avatar":"${fidOf(1)}"}`), id);
    expect(get(id)._e2ee.bodies).toEqual({ avatar: fidOf(1) });
    run("patch", { id, doc: { n: 2 } });
    run("copyAvatar", { from: id, to });
    expect([get(id).n, get(to).avatar]).toEqual([2, get(id).avatar]);
    const { avatar: _, ...doc } = get(id);
    const opts = { tableOfId: (x: string) => x.slice(0, x.indexOf("_")), documentSize: 1e6 };
    const table = plainSchema.manifest.tables.letters!;
    expect(checkImportDoc("letters", table, doc, opts)).toMatch(/^_e2ee.bodies: /);
    expect(checkImportDoc("letters", table, { ...doc, _e2ee: env() }, opts)).toMatchObject({ n: 2 });
    for (const bodies of names) expect(checkImportDoc("letters", table, { ...doc, _e2ee: env(bodies) }, opts)).toMatch(/^_e2ee.bodies: /);
  });

  test("the local engine refuses the same", () => {
    const id = "letters_01HF7YAT00AAAAAAAAAAAAAAAA";
    const run = (name: "insert" | "patch" | "replace", a: object): unknown => {
      const reader = overlayReader({ get: (_t: string, x: string) => (x === id ? { _id: id, _creationTime: T0, _e2ee: env() } : null), scan: () => [] } as never, plainSchema);
      try {
        runLocalMutation(own.t[name] as never, { a }, { schema: plainSchema, reader, now: T0 });
      } catch (e) {
        return (e as EmberError).code;
      }
    };
    for (const name of ["insert", "patch", "replace"] as const) {
      const write = (doc: object) => run(name, { id, table: "letters", doc });
      expect(write({ _e2ee: env(), n: 1 })).toBeUndefined();
      for (const bodies of names) expect(write({ _e2ee: env(bodies) })).toBe("ValidationError");
    }
  });
});
