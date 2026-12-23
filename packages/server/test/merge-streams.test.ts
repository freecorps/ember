// `mergeStreams` (#240, contracts.md "Merged streams") against an oracle: all the rows, sorted in JS by what orders them.
import { describe, expect, expectTypeOf, test } from "vitest";
import { compareBytes, encodeKey } from "@freecorps/ember-values";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, createMatchIndex, defineSchema, defineTable, internalMutationGeneric, mergeStreams, paginationOptsValidator, queryGeneric, v, type DataModelFromSchema, type Limits, type PaginationOpts, type QueryCtx } from "../src/index.ts";

const schema = defineSchema({
  tables: {
    loans: defineTable({ reader: v.string(), at: v.number(), title: v.string() }).index("by_reader", ["reader", "at"]).index("by_title", ["title"]).index("by_reader_title", ["reader", "title", "at"]).searchIndex("find", { searchField: "title" }),
    fines: defineTable({ reader: v.string(), at: v.number(), cents: v.number() }).index("by_reader", ["reader", "at"]),
    notes: defineTable({ reader: v.string(), at: v.number(), kind: v.string() }).index("by_kind_reader", ["kind", "reader", "at"]),
  },
});
type DM = DataModelFromSchema<typeof schema>;
type Ctx = QueryCtx<DM>;
type Order = "asc" | "desc";
type Row = { _id: string; _creationTime: number; at: number; cents?: number };
type Page = { page: Row[]; isDone: boolean; continueCursor: string };

function rng(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function setup(limits?: Partial<Limits>) {
  let clock = 1_700_000_000_000;
  // (Some rows of one millisecond: `_id` breaks the tie.)
  const e = createEngine({ schema, functions: {}, driver: createNodeSqliteDriver(), now: () => (clock += clock % 3 ? 1 : 0.5), ...(limits ? { limits } : {}) });
  e.migrate();
  const live = new Map<string, Row & { table: string; reader: string; kind?: string }>();
  const write = (handler: (ctx: any) => unknown) => e.runMutation(internalMutationGeneric({ handler: handler as never }) as never);
  const add = (table: "loans" | "fines" | "notes", at: number, reader = "ana", kind = "a") => {
    const more = table === "loans" ? { title: `t${at}` } : table === "fines" ? { cents: at } : { kind };
    const r = write((ctx) => ctx.db.get(ctx.db.insert(table, { reader, at, ...more })));
    const doc = r.value as Row & { reader: string };
    live.set(doc._id, { ...doc, table });
    return { id: doc._id, change: r };
  };
  const remove = (id: string) => {
    live.delete(id);
    return write((ctx) => ctx.db.delete(id));
  };
  const run = (handler: (ctx: Ctx) => unknown) => e.runQuery(queryGeneric({ handler: handler as never }) as never);
  /** Loans, fines, and two kinds of notes of one reader, by `at`. */
  const merged = (order: Order, cheap = false) => (ctx: Ctx) => {
    const fines = ctx.db.query("fines").withIndex("by_reader", (q) => q.eq("reader", "ana")).order(order);
    return mergeStreams([
      ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", "ana")).order(order),
      cheap ? fines.filter((q) => q.lt(q.field("cents"), 5)) : fines,
      ctx.db.query("notes").withIndex("by_kind_reader", (q) => q.eq("kind", "a").eq("reader", "ana")).order(order),
    ], ["at"]);
  };
  const place = (d: Row) => encodeKey([d.at, d._creationTime, d._id]);
  const oracle = (order: Order, cheap = false) =>
    [...live.values()]
      .filter((d) => d.reader === "ana" && (d.table !== "notes" || d.kind === "a") && (!cheap || d.table !== "fines" || d.cents! < 5))
      .sort((a, b) => compareBytes(place(a), place(b)) * (order === "asc" ? 1 : -1));
  const page = (order: Order, opts: PaginationOpts, cheap = false) => run((ctx) => merged(order, cheap)(ctx).paginate(opts));
  return { e, live, add, remove, run, merged, oracle, page, place, write };
}
const ids = (docs: ReadonlyArray<{ _id: string }>) => docs.map((d) => d._id);
const TABLES = ["loans", "fines", "notes"] as const;
function seeded(s: ReturnType<typeof setup>, r: (n: number) => number, n: number) {
  for (let i = 0; i < n; i++) s.add(TABLES[r(3)]!, r(12), r(6) ? "ana" : "bia", r(5) ? "a" : "b");
}

describe("mergeStreams", () => {
  test.each([...Array(12).keys()])("reads as the sorted union, whole or in pages, in both directions (seed %i)", (seed) => {
    const r = rng(seed);
    const s = setup();
    seeded(s, r, 60);
    for (const order of ["asc", "desc"] as const)
      for (const cheap of [false, true]) {
        const want = ids(s.oracle(order, cheap));
        const all = (f: (m: ReturnType<ReturnType<typeof s.merged>>) => unknown) => s.run((ctx) => f(s.merged(order, cheap)(ctx))).value;
        expect(ids(all((m) => m.collect()) as Row[])).toEqual(want);
        expect(ids(all((m) => m.take(7)) as Row[])).toEqual(want.slice(0, 7));
        expect((all((m) => m.first()) as Row)._id).toBe(want[0]);
        for (const numItems of [1, 4, 50, 200]) {
          const got: string[] = [];
          let cursor: string | null = null;
          for (;;) {
            const p = s.page(order, { numItems, cursor }, cheap).value as Page;
            got.push(...ids(p.page));
            if (p.isDone) break;
            expect(p.page.length).toBe(numItems);
            cursor = p.continueCursor;
          }
          expect(got).toEqual(want);
        }
      }
  });

  // What was there all along is returned once, in order; nothing twice, whatever else is written between two pages.
  test.each([...Array(12).keys()])("no gap and no duplicate under writes between pages (seed %i)", (seed) => {
    const r = rng(100 + seed);
    const s = setup();
    seeded(s, r, 80);
    const order = seed % 2 ? "asc" : "desc";
    const stayed = new Set(ids(s.oracle(order)));
    const got: Row[] = [];
    for (let cursor: string | null = null; ; ) {
      const p = s.page(order, { numItems: 1 + r(6), cursor }).value as Page;
      got.push(...p.page);
      if (p.isDone) break;
      cursor = p.continueCursor;
      for (let i = r(4); i > 0; i--) {
        if (r(2)) seeded(s, r, 1);
        else {
          const all = [...s.live.keys()];
          const id = all[r(all.length)]!;
          stayed.delete(id);
          s.remove(id);
        }
      }
    }
    expect(new Set(ids(got)).size).toBe(got.length);
    for (let i = 1; i < got.length; i++) expect(compareBytes(s.place(got[i - 1]!), s.place(got[i]!)) * (order === "asc" ? 1 : -1)).toBeLessThan(0);
    expect([...stayed].filter((id) => !got.some((d) => d._id === id))).toEqual([]);
  });

  // The client's pages: each is pinned to its end, and runs again when it changes. Together they stay the whole list.
  test.each([...Array(8).keys()])("pinned pages stay one list under writes (seed %i)", (seed) => {
    const r = rng(200 + seed);
    const s = setup();
    seeded(s, r, 40);
    const order = seed % 2 ? "asc" : "desc";
    const pins: Array<{ cursor: string | null; endCursor: string }> = [];
    for (let cursor: string | null = null; ; ) {
      const p = s.page(order, { numItems: 7, cursor }).value as Page;
      pins.push({ cursor, endCursor: p.continueCursor });
      if (p.isDone) break;
      cursor = p.continueCursor;
    }
    for (let round = 0; round < 6; round++) {
      seeded(s, r, 3);
      const all = [...s.live.keys()];
      s.remove(all[r(all.length)]!);
      const pages = pins.map((pin) => s.page(order, { numItems: 7, ...pin }).value as Page);
      expect(pages.flatMap((p) => ids(p.page))).toEqual(ids(s.oracle(order)));
      expect(pages.map((p) => p.continueCursor)).toEqual(pins.map((p) => p.endCursor));
      expect(pages.map((p) => p.isDone)).toEqual(pins.map((_, i) => i === pins.length - 1));
    }
  });

  test.each(["asc", "desc"] as const)("runs again for a write in the page of any stream, and for none after it (%s)", (order) => {
    const s = setup();
    for (let at = 0; at < 30; at++) s.add(TABLES[at % 3]!, at * 10);
    const q = s.page(order, { numItems: 9, cursor: null });
    const page = (q.value as Page).page;
    const index = createMatchIndex<string>(schema);
    index.set("page", q.readSet);
    // (Up to the row past the page, which told there is more.)
    const inside = order === "asc" ? 45 : 245;
    const outside = order === "asc" ? 145 : 95;
    expect(page.length).toBe(9);
    const hits = (table: (typeof TABLES)[number], at: number, reader?: string, kind?: string) => index.match(s.add(table, at, reader, kind).change.changes as never).exact.has("page");
    for (const t of TABLES) {
      expect(hits(t, inside), t).toBe(true);
      expect(hits(t, outside), t).toBe(false);
      expect(hits(t, inside, "bia"), t).toBe(false);
    }
    expect(hits("notes", inside, "ana", "b")).toBe(false);
  });

  test("reads the rows of the page and little more", () => {
    const s = setup();
    for (let i = 0; i < 300; i++) s.add(TABLES[i % 3]!, i);
    for (const order of ["asc", "desc"] as const) {
      const used = (s.page(order, { numItems: 50, cursor: null }) as unknown as { usage: { documentsRead: number } }).usage.documentsRead;
      expect(used).toBeGreaterThan(50);
      expect(used).toBeLessThanOrEqual(153);
    }
    // One stream has it all: the others are empty.
    const one = setup();
    for (let i = 0; i < 300; i++) one.add("loans", i);
    expect((one.page("asc", { numItems: 50, cursor: null }) as unknown as { usage: { documentsRead: number } }).usage.documentsRead).toBeLessThanOrEqual(60);
  });

  test("a document of two streams is returned once, also when a filter of one drops it", () => {
    const s = setup();
    for (let i = 0; i < 20; i++) s.add("loans", i);
    const loans = (ctx: Ctx) => ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", "ana"));
    for (const drop of [0, 1, 2, 3]) {
      const streams = (ctx: Ctx) => [0, 1, 2].map((i) => (i === drop ? loans(ctx).filter((q) => q.gt(q.field("at"), 9)) : loans(ctx)));
      expect((s.run((ctx) => mergeStreams(streams(ctx), ["at"]).collect()).value as Row[]).map((d) => d.at)).toEqual([...Array(20).keys()]);
      const got: number[] = [];
      for (let cursor: string | null = null; ; ) {
        const p = s.run((ctx) => mergeStreams(streams(ctx), ["at"]).paginate({ numItems: 3, cursor })).value as Page;
        got.push(...p.page.map((d) => d.at));
        if (p.isDone) break;
        cursor = p.continueCursor;
      }
      expect(got).toEqual([...Array(20).keys()]);
    }
  });

  test("a range on the first field of the order, and streams in creation order", () => {
    const s = setup();
    for (let i = 0; i < 12; i++) s.add(TABLES[i % 2]!, i);
    const between = s.run((ctx) => mergeStreams([
      ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", "ana").gt("at", 2).lte("at", 8)),
      ctx.db.query("fines").withIndex("by_reader", (q) => q.eq("reader", "ana").gte("at", 5)),
    ], ["at"]).collect()).value as Row[];
    expect(between.map((d) => d.at)).toEqual([4, 5, 6, 7, 8, 9, 11]);
    // An `eq` on part of the order: that part is one value.
    s.add("loans", 30);
    const one = s.run((ctx) => mergeStreams([
      ctx.db.query("loans").withIndex("by_reader_title", (q) => q.eq("reader", "ana").eq("title", "t30")),
      ctx.db.query("loans").withIndex("by_reader_title", (q) => q.eq("reader", "ana").lte("title", "t2")),
    ], ["title", "at"]).collect()).value as Row[];
    expect(one.map((d) => d.at)).toEqual([0, 10, 2, 30]);
    s.remove(one.at(-1)!._id);
    const made = s.run((ctx) => mergeStreams([ctx.db.query("fines"), ctx.db.query("loans"), ctx.db.query("loans").withIndex("by_title", (q) => q.eq("title", "t4"))], ["_creationTime"]).collect()).value as Row[];
    expect(made.map((d) => d.at)).toEqual([...Array(12).keys()]);
  });

  test("a page ends early at maximumRowsRead and maximumBytesRead, and goes on from there", () => {
    const s = setup();
    for (let i = 0; i < 60; i++) s.add(TABLES[i % 3]!, i);
    for (const opts of [{ maximumRowsRead: 1 }, { maximumRowsRead: 3 }, { maximumRowsRead: 10 }, { maximumBytesRead: 1 }, { maximumBytesRead: 400 }])
      for (const order of ["asc", "desc"] as const)
        for (const cheap of [false, true]) {
          const got: string[] = [];
          let pages = 0;
          for (let cursor: string | null = null; ; pages++) {
            const p = s.page(order, { numItems: 40, cursor, ...opts }, cheap).value as Page;
            got.push(...ids(p.page));
            if (p.isDone) break;
            expect(p.continueCursor).not.toBe(cursor);
            cursor = p.continueCursor;
          }
          expect(got).toEqual(ids(s.oracle(order, cheap)));
          expect(pages).toBeGreaterThan(1);
        }
  });

  // (An empty page tells whether there is more, and loses nothing: of one query, and of several.)
  test("a page of no rows passes none, whatever ends it", () => {
    const s = setup();
    for (let i = 0; i < 12; i++) s.add(TABLES[i % 2]!, i);
    const one = (order: Order, cheap: boolean) => (ctx: Ctx) => {
      const q = ctx.db.query("fines").withIndex("by_reader", (x) => x.eq("reader", "ana")).order(order);
      return cheap ? q.filter((x) => x.lt(x.field("cents"), 5)) : q;
    };
    for (const opts of [{}, { maximumRowsRead: 1 }, { maximumRowsRead: 2 }, { maximumRowsRead: 5 }, { maximumBytesRead: 1 }])
      for (const order of ["asc", "desc"] as const)
        for (const cheap of [false, true])
          for (const [read, want] of [[one(order, cheap), s.oracle(order, cheap).filter((d) => d.table === "fines")], [s.merged(order, cheap), s.oracle(order, cheap)]] as const) {
            const got: string[] = [];
            let cursor: string | null = null;
            for (let i = 0; ; i++) {
              expect(i).toBeLessThan(60);
              const p = s.run((ctx) => read(ctx).paginate({ numItems: i % 2, cursor, ...opts })).value as Page;
              got.push(...ids(p.page));
              if (p.isDone) break;
              cursor = p.continueCursor;
            }
            expect(got).toEqual(ids(want));
          }
  });

  test("in a mutation it sees what the mutation wrote", () => {
    const s = setup();
    s.add("loans", 1);
    const r = s.write((ctx) => {
      ctx.db.insert("fines", { reader: "ana", at: 0, cents: 1 });
      return s.merged("asc")(ctx).collect().map((d) => d.at);
    });
    expect(r.value).toEqual([0, 1]);
  });

  test("says what is wrong with a stream, a cursor or an order", () => {
    const s = setup();
    const loans = (ctx: Ctx) => ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", "ana"));
    const fails = (f: (ctx: Ctx) => unknown) => expect(() => s.run(f));
    fails((ctx) => mergeStreams([loans(ctx), ctx.db.query("loans").withIndex("by_reader_title", (q) => q.eq("reader", "ana"))], ["at"])).toThrow(/stream 1 \(loans\.by_reader_title\) is ordered by \[title, at\] after its eq\(\) fields, not by \[at\]/);
    fails((ctx) => mergeStreams([loans(ctx), ctx.db.query("fines")], ["at"])).toThrow(/stream 1 \(fines\.by_creation_time\) is ordered by \[_creationTime\]/);
    fails((ctx) => mergeStreams([loans(ctx), loans(ctx).order("desc")], ["at"])).toThrow(/stream 1 .* is ordered desc, and stream 0 asc/);
    fails((ctx) => mergeStreams([ctx.db.query("loans").withSearchIndex("find", (q) => q.search("title", "t1"))], ["at"])).toThrow(/loans\.find is a search index/);
    fails((ctx) => mergeStreams([loans(ctx).collect() as never], ["at"])).toThrow(/stream 0 is not a query/);
    fails(() => mergeStreams([], ["at"])).toThrow(/takes a list of queries/);
    fails((ctx) => { const q = loans(ctx); mergeStreams([q, q], ["at"]); }).toThrow(/only be run once/);
    fails((ctx) => { const m = mergeStreams([loans(ctx)], ["at"]); m.first(); m.first(); }).toThrow(/only be run once/);
    s.add("loans", 1);
    s.add("loans", 2);
    fails((ctx) => mergeStreams([loans(ctx)], ["at"]).unique()).toThrow(/more than one/);
    const own = (s.run((ctx) => mergeStreams([loans(ctx)], ["at"]).paginate({ numItems: 1, cursor: null })).value as Page).continueCursor;
    const other = (s.run((ctx) => loans(ctx).paginate({ numItems: 1, cursor: null })).value as Page).continueCursor;
    fails((ctx) => loans(ctx).paginate({ numItems: 1, cursor: own })).toThrow(/Invalid pagination cursor/);
    fails((ctx) => mergeStreams([loans(ctx)], ["at"]).paginate({ numItems: 1, cursor: other })).toThrow(/Invalid pagination cursor/);
  });

  test("types: a document of any of the streams", () => {
    queryGeneric({
      args: { paginationOpts: paginationOptsValidator },
      handler: ((ctx: Ctx, { paginationOpts }: { paginationOpts: PaginationOpts }) => {
        const m = mergeStreams([ctx.db.query("loans"), ctx.db.query("fines").order("asc")], ["_creationTime"]);
        expectTypeOf(m.first()).toEqualTypeOf<DM["loans"]["document"] | DM["fines"]["document"] | null>();
        return m.paginate(paginationOpts).page.map((d) => ("title" in d ? d.title : d.cents));
      }) as never,
    });
  });
});
