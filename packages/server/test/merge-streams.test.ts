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

  // Exactly up to the last row that decided the answer, and to the end when nothing is left.
  test.each(["asc", "desc"] as const)("is run again by a write at the end of what it read, and not by one past it (%s)", (order) => {
    // Rows at 0, 10, ... 50, in the order they are read; `at(3)` is the fourth.
    const at = (i: number) => (order === "asc" ? i : 5 - i) * 10;
    const cases: Array<[string, (m: any, cursor: string) => unknown, inside: number, outside: number | null]> = [
      ["first", (m) => m.first(), 0, 1],
      ["take(3)", (m) => m.take(3), 2, 3],
      // (`unique` looks at a second one, and `paginate` at one past the page.)
      ["a page", (m) => m.paginate({ numItems: 2, cursor: null }), 2, 3],
      ["the next page", (m, cursor) => m.paginate({ numItems: 2, cursor }), 4, 5],
      ["collect", (m) => m.collect(), 5, null],
      ["take(9)", (m) => m.take(9), 5, null],
      ["the last page, full", (m, cursor) => m.paginate({ numItems: 4, cursor }), 5, null],
    ];
    for (const [name, read, inside, outside] of cases) {
      const hits = (write: (s: ReturnType<typeof setup>, ids: string[]) => { changes: unknown }) => {
        const s = setup();
        const rows = [0, 1, 2, 3, 4, 5].map((i) => s.add(TABLES[i % 3]!, at(i)).id);
        const cursor = (s.page(order, { numItems: 2, cursor: null }).value as Page).continueCursor;
        const index = createMatchIndex<string>(schema);
        index.set("q", s.run((ctx) => read(s.merged(order)(ctx), cursor)).readSet);
        return index.match(write(s, rows).changes as never).exact.has("q");
      };
      const past = order === "asc" ? 1 : -1;
      expect(hits((s, ids) => s.remove(ids[inside]!) as never), `${name}: the last row read goes`).toBe(true);
      for (const t of TABLES) {
        expect(hits((s) => s.add(t, at(inside) - past).change as never), `${name}: before it, ${t}`).toBe(true);
        expect(hits((s) => s.add(t, at(inside) + past * (outside === null ? 500 : 1)).change as never), `${name}: after it, ${t}`).toBe(outside === null);
      }
      if (outside !== null) expect(hits((s, ids) => s.remove(ids[outside]!) as never), `${name}: the row past it goes`).toBe(false);
    }
  });

  // Against a model that sorts and filters all the rows: what is read, and that a write which changes it is told.
  test("random streams, budgets and writes", () => {
    const r = rng(0xb00c);
    const pick = <T>(xs: readonly T[]): T => xs[r(xs.length)]!;
    let [cuts, changed, quiet, short] = [0, 0, 0, 0];
    for (let seed = 0; seed < 250; seed++) {
      const s = setup();
      const put = (at: number) => s.add(pick(["loans", "loans", "fines"] as const), at);
      for (let i = r(22); i > 0; i--) put(r(12));
      const order = pick(["asc", "desc"] as const);
      const streams = Array.from({ length: 1 + r(4) }, () => ({ table: pick(["loans", "loans", "fines"] as const), lo: pick([0, 0, 3, 6]), hi: pick([99, 99, 9, 5]), not: pick([null, null, "lt", "gt", "neq"] as const), x: r(12) }));
      const keeps = (f: (typeof streams)[number], d: { table: string; at: number }) => d.table === f.table && d.at >= f.lo && d.at <= f.hi && (!f.not || (f.not === "lt" ? d.at < f.x : f.not === "gt" ? d.at > f.x : d.at !== f.x));
      const model = () => ids([...s.live.values()].filter((d) => streams.some((f) => keeps(f, d))).sort((a, b) => compareBytes(s.place(a), s.place(b)) * (order === "asc" ? 1 : -1)));
      const merge = (ctx: Ctx) =>
        mergeStreams(
          streams.map((f) => {
            const q = (ctx.db.query(f.table as "loans").withIndex("by_reader", (x) => x.eq("reader", "ana").gte("at", f.lo).lte("at", f.hi)) as any).order(order);
            return f.not ? q.filter((x: any) => x[f.not!](x.field("at"), f.x)) : q;
          }),
          ["at"],
        );
      const what = JSON.stringify({ seed, order, streams });
      // Whole, in part, and in pages of any size and budget.
      const n = r(9);
      expect(ids(s.run((ctx) => merge(ctx).collect()).value as Row[]), what).toEqual(model());
      expect(ids(s.run((ctx) => merge(ctx).take(n)).value as Row[]), what).toEqual(model().slice(0, n));
      const got: string[] = [];
      const pages: Array<{ cursor: string | null; endCursor: string }> = [];
      for (let cursor: string | null = null, i = 0; ; i++) {
        expect(i, what).toBeLessThan(200);
        const opts = { numItems: 1 + r(6), cursor, ...pick([{}, { maximumRowsRead: 1 + r(6) }, { maximumBytesRead: 1 + r(400) }]) };
        const p = s.run((ctx) => merge(ctx).paginate(opts)).value as Page;
        got.push(...ids(p.page));
        if (!p.isDone && p.page.length < opts.numItems) cuts++;
        pages.push({ cursor, endCursor: p.continueCursor });
        if (p.isDone) break;
        cursor = p.continueCursor;
      }
      expect(got, what).toEqual(model());
      // Each write is at the end of what was read, or next to it. When the answer changes, the write is in what it read.
      // (Also of a page that ended on a budget.)
      const pin = pick(pages);
      const budget = pick([{}, { maximumRowsRead: 1 + r(6) }, { maximumBytesRead: 1 + r(400) }]);
      const reads: Array<(ctx: Ctx) => unknown> = [(ctx) => merge(ctx).take(n), (ctx) => merge(ctx).first(), (ctx) => merge(ctx).collect(), (ctx) => merge(ctx).paginate({ numItems: 1 + n, cursor: pin.cursor, ...budget }), (ctx) => merge(ctx).paginate({ numItems: 1 + n, ...pin, ...budget })];
      const read = pick(reads);
      const budgeted = reads.indexOf(read) > 2 && Object.keys(budget).length > 0;
      for (let i = 0; i < 12; i++) {
        const before = s.run(read);
        const index = createMatchIndex<string>(schema);
        index.set("q", before.readSet);
        const docs = [before.value ?? []].flat().flatMap((x) => ("page" in (x as object) ? (x as Page).page : [x as Row]));
        const near = docs.at(-1)?.at ?? r(12);
        const all = [...s.live.values()].sort((a, b) => a.at - b.at);
        const next = all.filter((d) => Math.abs(d.at - near) < 2);
        const write = next.length && r(2) ? s.remove(pick(next)._id) : put(Math.max(0, near + r(3) - 1)).change;
        // (Where a page ends by its budget depends on the rows it passed, which a filter may drop: what it has is told, not where it could end now.)
        const page = budgeted ? (before.value as Page) : undefined;
        const isSame = page ? JSON.stringify((s.run((ctx) => merge(ctx).paginate({ numItems: 99, cursor: pin.cursor, endCursor: page.continueCursor })).value as Page).page) === JSON.stringify(page.page) : JSON.stringify(s.run(read).value) === JSON.stringify(before.value);
        if (page && !isSame) short++;
        const isTold = index.match(write.changes as never).exact.has("q");
        if (!isSame) expect(isTold, `${what} ${read} ${i}`).toBe(true);
        isSame ? isTold || quiet++ : changed++;
      }
    }
    // (All of it did happen.)
    expect([cuts > 100, changed > 500, quiet > 500, short > 50], String([cuts, changed, quiet, short])).toEqual([true, true, true, true]);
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

  // The filter of one drops the row, and the page may not end there before the other's copy of it is out.
  test("a page that ends early skips no document that another stream has", () => {
    for (const [limits, opts] of [[{}, { maximumBytesRead: 1 }], [{}, { maximumRowsRead: 1 }], [{}, { maximumRowsRead: 3 }], [{ bytesRead: 700 }, {}]] as const)
      for (const order of ["asc", "desc"] as const)
        for (const first of [0, 1]) {
          const s = setup(limits);
          for (let i = 0; i < 12; i++) s.add("loans", i);
          const got: number[] = [];
          for (let cursor: string | null = null, i = 0; ; i++) {
            expect(i).toBeLessThan(40);
            const p = s.run((ctx) => {
              const loans = () => ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", "ana")).order(order);
              const none = loans().filter((q) => q.lt(q.field("at"), 0));
              return mergeStreams(first ? [none, loans()] : [loans(), none], ["at"]).paginate({ numItems: 40, cursor, ...opts });
            }).value as Page;
            got.push(...p.page.map((d) => d.at));
            if (p.isDone) break;
            cursor = p.continueCursor;
          }
          expect(got, JSON.stringify([limits, opts, order, first])).toEqual(order === "asc" ? [...Array(12).keys()] : [...Array(12).keys()].reverse());
        }
  });

  test("a page that ends early has read up to its cursor, past its last document, and no further", () => {
    for (const order of ["asc", "desc"] as const)
      for (const opts of [{ maximumRowsRead: 9 }, { maximumBytesRead: 1 }]) {
        // One loan to begin with, then fines that the filter drops, and a loan at the end.
        const times = Array.from({ length: 12 }, (_, i) => (order === "asc" ? 10 + i : 30 - i));
        const told = times.map((t) => {
          const s = setup();
          times.forEach((at, i) => s.add(i % 11 ? "fines" : "loans", at));
          const read = s.page(order, { numItems: 5, cursor: null, ...opts }, true);
          const { page, isDone, continueCursor } = read.value as Page;
          expect([page.map((d) => d.at), isDone]).toEqual([[times[0]], false]);
          const index = createMatchIndex<string>(schema);
          index.set("q", read.readSet);
          const isTold = index.match(s.add("loans", t + (order === "asc" ? 0.5 : -0.5)).change.changes as never).exact.has("q");
          // What it has is the documents from its start to its cursor: that is what a client asks for again.
          expect((s.page(order, { numItems: 5, cursor: null, endCursor: continueCursor }, true).value as Page).page.length).toBe(isTold ? 2 : 1);
          return isTold;
        });
        expect([told.indexOf(false), told.lastIndexOf(true)], JSON.stringify([order, opts])).toEqual("maximumRowsRead" in opts ? [expect.any(Number), told.indexOf(false) - 1] : [0, -1]);
        if ("maximumRowsRead" in opts) expect(told.indexOf(false)).toBeGreaterThan(1);
      }
  });

  test("maximumRowsRead is shared by the streams, so a page has about as many rows as it may read", () => {
    const s = setup();
    for (let i = 0; i < 300; i++) s.add(TABLES[i % 3]!, i);
    const got = [50, 20, 500].map((maximumRowsRead) => {
      let [pages, read] = [0, 0];
      for (let cursor: string | null = null; ; ) {
        const r = s.page("asc", { numItems: 50, cursor, maximumRowsRead });
        const p = r.value as Page;
        pages++;
        read += (r as unknown as { usage: { documentsRead: number } }).usage.documentsRead;
        if (p.isDone) return { maximumRowsRead, pages, read };
        cursor = p.continueCursor;
      }
    });
    expect(got).toEqual([
      { maximumRowsRead: 50, pages: 7, read: 318 },
      { maximumRowsRead: 20, pages: 18, read: 351 },
      { maximumRowsRead: 500, pages: 6, read: 558 },
    ]);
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
    for (const q of [(ctx: Ctx) => mergeStreams([loans(ctx)], ["at"]), loans]) fails((ctx) => { const m = q(ctx); m.paginate({ numItems: 1, cursor: "e" }); m.first(); }).toThrow(/only be run once/);
    fails((ctx) => mergeStreams([loans(ctx)], ["at"]).paginate({ numItems: 1, cursor: "m" })).toThrow(/Invalid pagination cursor/);
    fails((ctx) => loans(ctx).paginate({ numItems: 1, cursor: "k" })).toThrow(/Invalid pagination cursor/);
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
