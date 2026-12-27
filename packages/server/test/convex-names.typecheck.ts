// The types that a Convex app imports from `convex/server` by these names, copied by hand, compile and mean what they do
// there (#240): `ExpressionOrValue<T>` is an expression of a filter or the value itself, and `NamedTableInfo<DM, T>` is what
// the data model says of one table. Checked by `tsc -b`.
import {
  defineSchema,
  defineTable,
  v,
  type DatabaseReader,
  type DataModelFromSchema,
  type Expression,
  type ExpressionOrValue,
  type FilterBuilder,
  type IndexRange,
  type IndexRangeBuilder,
  type NamedTableInfo,
  type OrderedQuery,
  type Query,
} from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({
  tables: {
    books: defineTable({ title: v.string() }),
    loans: defineTable({ book: v.id("books"), days: v.number(), open: v.boolean() }).index("by_book", ["book", "days"]),
  },
});
type DataModel = DataModelFromSchema<typeof schema>;
declare const db: DatabaseReader<DataModel>;

// As Convex defines them.
assert<Equal<ExpressionOrValue<boolean>, Expression<boolean> | boolean>>();
assert<Equal<NamedTableInfo<DataModel, "loans">, DataModel["loans"]>>();

type Loans = NamedTableInfo<DataModel, "loans">;
type Loan = Loans["document"];
assert<Equal<Loan["days"], number>>();

const isOpen = (q: FilterBuilder<Loans>): ExpressionOrValue<boolean> => q.eq(q.field("open"), true);
const everything = (): ExpressionOrValue<boolean> => true;
const atLeast = (q: FilterBuilder<Loans>, days: ExpressionOrValue<number>): Expression<boolean> => q.gte(q.field("days"), days);
const longOnes = (q: IndexRangeBuilder<Loan, Loans["indexes"]["by_book"]>, book: Loan["book"]): IndexRange => q.eq("book", book).gt("days", 30);
const newest = (q: Query<Loans>): OrderedQuery<Loans> => q.order("desc");

export const list = (book: Loan["book"]): Loan[] =>
  newest(db.query("loans").withIndex("by_book", (q) => longOnes(q, book)))
    .filter(isOpen)
    .filter(everything)
    .filter((q) => atLeast(q, 3))
    .filter((q) => atLeast(q, q.field("days")))
    .collect();

/** For any table, as a helper of an app has it. */
export type DocsOf<T extends keyof DataModel> = Array<NamedTableInfo<DataModel, T>["document"]>;
assert<Equal<DocsOf<"books">, Array<DataModel["books"]["document"]>>>();

// @ts-expect-error a table that is not there
export type Shelves = NamedTableInfo<DataModel, "shelves">;
// @ts-expect-error a value of another type
export const wrong: ExpressionOrValue<boolean> = "yes";
// @ts-expect-error an expression of another type
export const other = (q: FilterBuilder<Loans>): ExpressionOrValue<boolean> => q.field("days");
