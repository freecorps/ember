// What `deepFreeze` froze goes through the engine as anything else does: written, returned, given as arguments, and as the
// validators of a table and of a function (`ember migrate convex` freezes such constants, #238).
import { deepFreeze, defineSchema, defineTable, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { emberTest } from "../src/index.ts";

const BOOK = { name: "x", tags: ["a"], size: { pages: 1 } };
const FIELDS = { name: v.string(), tags: v.array(v.string()), size: v.object({ pages: v.number() }) };
const ARGS = { book: v.object(FIELDS) };
deepFreeze({ BOOK, FIELDS, ARGS });

it("a frozen value is written, returned and given, and a frozen record of validators validates", async () => {
  const books = {
    put: mutation({
      args: ARGS,
      handler: (ctx, { book }) => {
        const id = ctx.db.insert("books", BOOK);
        ctx.db.replace(id, BOOK);
        ctx.db.patch(id, { size: BOOK.size });
        ctx.db.insert("books", book);
        return BOOK;
      },
    }),
    all: query({ args: {}, handler: (ctx) => ctx.db.query("books").collect().map(({ name, tags, size }) => ({ name, tags, size })) }),
  };
  const t = emberTest({ schema: defineSchema({ books: defineTable(FIELDS) }), modules: { books } });
  expect(await t.mutation(unsafeRef("books:put"), { book: BOOK })).toEqual(BOOK);
  expect(await t.query(unsafeRef("books:all"), {})).toEqual([BOOK, BOOK]);
});
