// `ctx.db.get(table, id)`, `patch(table, id, value)`, `replace(table, id, value)`, `delete(table, id)` (#662): the longer
// form of Convex's, wherever a function has a database. An id of another table is refused, never read, written or null.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  anyComponents,
  componentBuilders,
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  defineTriggers,
  makeConvexId,
  makeId,
  mutationGeneric,
  overlayReader,
  queryGeneric,
  runLocalMutation,
  runLocalQuery,
  v,
  type Doc,
  type ForeignIds,
  type LocalReader,
} from "../src/index.ts";

const books = { title: v.string(), pages: v.optional(v.number()) };
const schema = defineSchema({ tables: { books: defineTable(books), loans: defineTable({ book: v.id("books") }), log: defineTable({ what: v.string() }) } });

const shelfSchema = defineSchema({ tables: { cards: defineTable({ text: v.string() }), notes: defineTable({ text: v.string() }) } });
const components = anyComponents as any;
const cb = componentBuilders<typeof shelfSchema>();
const shelf = defineComponent({
  name: "shelf",
  schema: shelfSchema,
  functions: {
    lib: {
      run: cb.mutation({
        args: {},
        handler: (ctx) => {
          const id = ctx.db.insert("cards", { text: "a" });
          ctx.db.patch("cards", id, { text: "b" });
          const refused: string[] = [];
          for (const table of ["notes", "books", "shelf$cards"]) {
            try {
              ctx.db.get(table as "notes", id as never);
            } catch (e) {
              refused.push((e as Error).message);
            }
          }
          try {
            ctx.db.get("books" as "notes", undefined as never);
          } catch (e) {
            refused.push((e as Error).message);
          }
          return { text: ctx.db.get("cards", id)?.text, refused };
        },
      }),
    },
  },
});

type Db = any;
const added = (db: Db): string => db.insert("books", { title: "for a moment" });
const m = (handler: (ctx: { db: Db }, a: any) => unknown) => mutationGeneric({ args: { a: v.optional(v.any()) }, handler: handler as any });

function setup(triggers?: ReturnType<typeof defineTriggers>) {
  const fns = { t: { shelf: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation(components.shelf.lib.run, {}) }) } };
  const composed = composeApp({ schema, functions: fns, app: defineApp().use(shelf) });
  const driver = createNodeSqliteDriver();
  let clock = 1_700_000_000_000;
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => (clock += 1), ...(triggers ? { triggers } : {}) });
  engine.migrate();
  return { engine, composed, tx: <R>(f: (db: Db) => R): R => engine.runMutation(m(({ db }) => f(db)) as any, {}).value as R };
}

/** The same database of each place that has one: the engine's in a mutation, and a local run's. */
const places: Record<string, () => <R>(f: (db: Db) => R) => R> = {
  "the engine": () => setup().tx,
  "a mutation run on the client": () => {
    const reader = overlayReader({ scan: () => [], get: () => null }, schema);
    // (Each run in a millisecond of its own: the ids of a run come from its time, unless a seed is given.)
    let clock = 1_700_000_000_000;
    return (f) => runLocalMutation(m(({ db }) => f(db)) as any, {}, { schema, reader, now: (clock += 1) }).value as any;
  },
};

describe.each(Object.entries(places))("the table first: %s", (_, open) => {
  test("reads and writes the row, as with the id alone", () => {
    const tx = open();
    const id = tx((db) => db.insert("books", { title: "one", pages: 3 }));
    expect(tx((db) => db.get("books", id))).toMatchObject({ _id: id, title: "one", pages: 3 });
    expect(tx((db) => db.get("books", id))).toEqual(tx((db) => db.get(id)));
    tx((db) => db.patch("books", id, { title: "two" }));
    expect(tx((db) => db.get(id))).toMatchObject({ title: "two", pages: 3 });
    tx((db) => db.patch("books", id, { pages: undefined }));
    expect(tx((db) => db.get(id))).not.toHaveProperty("pages");
    tx((db) => db.replace("books", id, { title: "three" }));
    expect(tx((db) => db.get(id))).toMatchObject({ title: "three" });
    tx((db) => db.delete("books", id));
    expect(tx((db) => db.get("books", id))).toBeNull();
    expect(() => tx((db) => db.patch("books", id, { title: "x" }))).toThrow(expect.objectContaining({ code: "NotFound" }));
  });

  test("an id of another table is refused, and nothing is written", () => {
    const tx = open();
    const id = tx((db) => db.insert("books", { title: "one" }));
    const refused = expect.objectContaining({ code: "ValidationError", message: expect.stringMatching(/is not an id of loans/) });
    expect(() => tx((db) => db.get("loans", id))).toThrow(refused);
    expect(() => tx((db) => db.patch("loans", id, { title: "x" }))).toThrow(refused);
    expect(() => tx((db) => db.replace("loans", id, { title: "x" }))).toThrow(refused);
    expect(() => tx((db) => db.delete("loans", id))).toThrow(refused);
    expect(() => tx((db) => db.get("books", "no id"))).toThrow(/is not an id of books/);
    expect(() => tx((db) => db.get("shelves", id))).toThrow(/Unknown table "shelves"/);
    expect(tx((db) => db.get(id))).toMatchObject({ title: "one" });
  });

  test("a call with the id alone may end in `undefined`, as one that a helper forwards does", () => {
    const tx = open();
    const id = tx((db) => db.insert("books", { title: "one", pages: 3 }));
    // (`(id, undefined)` is what an optional last argument that is not given is forwarded as.)
    const get = (db: Db, a: unknown, b?: unknown) => db.get(a, b);
    const patch = (db: Db, a: unknown, b: unknown, c?: unknown) => db.patch(a, b, c);
    const replace = (db: Db, a: unknown, b: unknown, c?: unknown) => db.replace(a, b, c);
    const remove = (db: Db, a: unknown, b?: unknown) => db.delete(a, b);
    expect(tx((db) => get(db, id))).toMatchObject({ _id: id, title: "one" });
    expect(tx((db) => get(db, "books", id))).toEqual(tx((db) => get(db, id)));
    tx((db) => patch(db, id, { title: "two" }));
    expect(tx((db) => get(db, id))).toMatchObject({ title: "two", pages: 3 });
    tx((db) => replace(db, id, { title: "three" }));
    expect(tx((db) => get(db, id))).not.toHaveProperty("pages");
    // Where the error would be caught, nothing said that the write was not done.
    const caught = tx((db) => {
      try {
        patch(db, id, { title: "four" });
        remove(db, added(db));
        return "done";
      } catch (e) {
        return (e as Error).message;
      }
    });
    expect(caught).toBe("done");
    expect(tx((db) => get(db, id))).toMatchObject({ title: "four" });
    tx((db) => remove(db, id));
    expect(tx((db) => get(db, id))).toBeNull();
  });

  test("a table whose id is not there is no call with the id alone, and no form takes more than it has", () => {
    const tx = open();
    const id = tx((db) => db.insert("books", { title: "one" }));
    const none = /needs an id string/;
    expect(() => tx((db) => db.get("books", undefined))).toThrow(none);
    expect(() => tx((db) => db.delete("books", undefined))).toThrow(none);
    expect(() => tx((db) => db.patch("books", undefined, { title: "x" }))).toThrow(none);
    expect(() => tx((db) => db.replace("books", null, { title: "x" }))).toThrow(none);
    expect(() => tx((db) => db.patch("books", id, undefined))).toThrow();
    expect(() => tx((db) => db.replace("books", id, undefined))).toThrow();
    // `ids.map(ctx.db.get)`: each call has the index and the list too.
    expect(() => tx((db) => [id].map(db.get))).toThrow(/db\.get\(\) takes 1 or 2 arguments, not 3/);
    expect(() => tx((db) => [id].forEach(db.delete))).toThrow(/db\.delete\(\) takes 1 or 2 arguments, not 3/);
    expect(() => tx((db) => db.get(id, 0))).toThrow(/Unknown table/);
    expect(() => tx((db) => db.get("books", id, 1))).toThrow(/db\.get\(\) takes 1 or 2 arguments, not 3/);
    expect(() => tx((db) => db.patch("books", id, { title: "x" }, 1))).toThrow(/db\.patch\(\) takes 2 or 3 arguments, not 4/);
    expect(tx((db) => db.get(id))).toMatchObject({ title: "one" });
  });
});

describe("where else a function has a database", () => {
  test("a component: its own tables by their own names, and no other", () => {
    const { engine } = setup();
    const { text, refused } = engine.runMutation("t:shelf", {}).value as { text: string; refused: string[] };
    expect(text).toBe("b");
    expect(refused).toEqual([expect.stringMatching(/is not an id of notes$/), 'Unknown table "books"', 'Unknown table "shelf$cards"', 'Unknown table "books"']);
  });

  test("triggers fire on the longer form, and have it", () => {
    const seen: string[] = [];
    const { tx } = setup(
      defineTriggers({
        books: (ctx: any, c: any) => {
          seen.push(`${c.operation} ${(c.newDoc ?? c.oldDoc).title}`);
          if (c.operation === "insert") ctx.db.patch("books", c.id, { pages: 1 });
        },
      }) as any,
    );
    const id = tx((db) => db.insert("books", { title: "a" }));
    tx((db) => db.patch("books", id, { title: "b" }));
    tx((db) => db.replace("books", id, { title: "c" }));
    tx((db) => db.delete("books", id));
    expect(seen).toEqual(["insert a", "update a", "update b", "update c", "delete c"]);
    // (A refused write fires none.)
    const other = tx((db) => db.insert("log", { what: "x" }));
    expect(() => tx((db) => db.delete("books", other))).toThrow(/is not an id of books/);
    expect(seen).toHaveLength(5);
  });

  test("a query on the client: an id of the shard's that no table here holds yet reads as `get(id)`", () => {
    const id = makeId("books", 1_700_000_000_000, () => 0.5);
    const row = { _id: id, _creationTime: 1, title: "one" } as unknown as Doc;
    const reader: LocalReader = { scan: () => [], get: (_t, x) => (x === id ? row : null) };
    const run = (f: (db: Db) => unknown, foreignIds?: ForeignIds) =>
      runLocalQuery(queryGeneric({ args: {}, handler: ((ctx: any) => f(ctx.db)) as any }) as any, {}, { schema, reader, ...(foreignIds ? { foreignIds } : {}) }).value;
    expect(run((db) => db.get("books", id))).toEqual(run((db) => db.get(id)));
    expect(() => run((db) => db.get("loans", id))).toThrow(/is not an id of loans/);
    expect(() => run((db) => db.get("books", undefined))).toThrow(/needs an id string/);
    expect(run((db) => db.get(id, undefined))).toEqual(row);
    expect(() => run((db) => [id].map(db.get))).toThrow(/takes 1 or 2 arguments, not 3/);
    // An imported id: of any table while the shard's map is not known, of its own with it.
    const imported = makeConvexId(10_001, () => 0.5);
    expect(run((db) => db.get("books", imported))).toBeNull();
    expect(run((db) => db.get("books", imported), { convex: { 10001: "books" } })).toBeNull();
    expect(() => run((db) => db.get("loans", imported), { convex: { 10001: "books" } })).toThrow(/is not an id of loans/);
  });

  test("an imported row: its id is one of its table, deleted or not, and of no other", () => {
    const { engine, tx } = setup();
    engine.importer.begin({ foreignIds: { convex: { 10001: "books" } }, tables: ["books"] });
    const id = makeConvexId(10_001, () => 0.5);
    engine.importer.documents("books", [{ _id: id, _creationTime: 1_700_000_000_000, title: "old" }]);
    expect(tx((db) => db.get("books", id))).toMatchObject({ _id: id, title: "old" });
    expect(() => tx((db) => db.get("loans", id))).toThrow(/is not an id of loans/);
    tx((db) => db.delete("books", id));
    expect(tx((db) => db.get("books", id))).toBeNull();
    // A table number this shard does not know: it has no such document, of either table (foreignIds.ts "Unknown numbers").
    const unknown = makeConvexId(10_002, () => 0.5);
    expect(tx((db) => [db.get("books", unknown), db.get("loans", unknown)])).toEqual([null, null]);
    expect(() => tx((db) => db.patch("books", unknown, { title: "x" }))).toThrow(expect.objectContaining({ code: "NotFound" }));
    engine.importer.begin({ foreignIds: { convex: { 10002: "loans" } }, tables: ["loans"] });
    expect(() => tx((db) => db.get("books", unknown))).toThrow(/is not an id of books/);
  });
});
