// Types of the longer form of `ctx.db.get`, `patch`, `replace` and `delete` (#662), as Convex's: the row is the table's,
// and an id of another table is a type error. Checked by `tsc -b`.
import { defineSchema, defineTable, v, type DataModelFromSchema, type DatabaseReader, type DatabaseWriter, type GenericId, type TableNamesIn } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({ tables: { books: defineTable({ title: v.string() }), loans: defineTable({ book: v.id("books"), days: v.number() }) } });
type DM = DataModelFromSchema<typeof schema>;
declare const db: DatabaseWriter<DM>;
declare const book: GenericId<"books">;
declare const loan: GenericId<"loans">;
declare const maybe: GenericId<"books"> | undefined;

export function calls(): void {
  const row = db.get("books", book);
  assert<Equal<typeof row, DM["books"]["document"] | null>>();
  const alone = db.get(book);
  assert<Equal<typeof alone, DM["books"]["document"] | null>>();
  db.patch("loans", loan, { days: 3 });
  db.replace("loans", loan, { book, days: 3 });
  db.delete("loans", loan);

  // @ts-expect-error an id of another table
  db.get("books", loan);
  // @ts-expect-error an id that may not be there
  db.get("books", maybe);
  // @ts-expect-error a field of another table
  db.patch("loans", loan, { title: "x" });
  // @ts-expect-error a document of another table
  db.replace("loans", loan, { title: "x" });
  // @ts-expect-error an id of another table
  db.delete("books", loan);
  // @ts-expect-error a table that is not there
  db.get("shelves", book);
}

/** A helper for any table, as apps write it. */
export const read = <T extends TableNamesIn<DM>>(from: DatabaseReader<DM>, table: T, id: GenericId<T>): DM[T]["document"] | null => from.get(table, id);
const one = read(db, "loans", loan);
assert<Equal<typeof one, DM["loans"]["document"] | null>>();
