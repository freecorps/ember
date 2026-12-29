// What a query reads of the rows that left its shard (`src/cold-read.ts`, #222, docs/design/cold-tier.md §7.4). The shard has a twin with
// the same rows that never archived one: what the design says is read has to be what the twin gives, byte for byte.
import { afterEach, describe, expect, test } from "vitest";
import { COLD_READ, ColdContent, ColdMiss, defineSchema, defineTable, mergeStreams, mutationGeneric, NestedQueryMemo, queryGeneric, readShardRows, seededRandom, v, type QueryCtx } from "../src/index.ts";
import { DAY, NOW, archive, at, error, FORMATS, groupsNow, shards, type T } from "./cold-shard.ts";
import { prng } from "./fixtures.ts";

const limits = { ...COLD_READ };
afterEach(() => void Object.assign(COLD_READ, limits));

const shop = defineSchema({
  shards,
  tables: {
    orders: defineTable({ org: v.string(), status: v.string(), closedAt: v.optional(v.number()), customer: v.string(), tag: v.optional(v.string()), n: v.number() })
      .shard("org", "org").index("by_status_closed", ["status", "closedAt"]).index("by_closed", ["closedAt"]).index("by_customer", ["customer", "closedAt", "n"])
      .index("by_org", ["org", "customer", "closedAt"]).index("by_tag", ["tag", "closedAt"], { sparse: true }).index("by_n", ["n"])
      .retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }),
    lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.number(), big: v.int64(), mark: v.optional(v.string()) }).shard("org", "org").within("orders", "order").index("by_order_qty", ["order", "qty"]).index("by_org_order", ["org", "order", "qty"]).index("by_mark", ["order", "mark"], { sparse: true }),
    notes: defineTable({ org: v.string(), line: v.id("lines") }).shard("org", "org").within("lines", "line"),
  },
});

/** The files of a shard, by id, and which of them are in memory. */
function shelf(t: T) {
  const texts = new Map<number, string>();
  const memory = new Map<number, ColdContent>();
  const s = {
    texts,
    memory,
    fetches: [] as number[][],
    add(a: { file: { id: number }; text: string }) {
      texts.set(a.file.id, a.text);
      return a;
    },
    /** As a runtime does: runs again until every file is there. */
    run<R>(fn: (db: QueryCtx["db"], ctx: QueryCtx) => R, extra: object = {}): { value: R; readSet: any[]; usage: any } {
      const f = queryGeneric({ handler: (ctx: QueryCtx) => fn(ctx.db, ctx) as any }) as any;
      for (let i = 0; i < 20; i++) {
        try {
          return t.engine.runQuery(f, {}, undefined, { cold: { file: (x) => memory.get(x.id) }, ...extra }) as any;
        } catch (e) {
          if (!(e instanceof ColdMiss)) throw e;
          s.fetches.push(e.files.map((x) => x.id));
          for (const x of e.files) memory.set(x.id, new ColdContent().add(texts.get(x.id)!.split("\n").filter(Boolean)));
        }
      }
      throw new Error("a query that never has all its files");
    },
  };
  return s;
}

type Row = { closed?: number | undefined; customer?: string; tag?: string; lines?: number; n?: number };
function order(t: T, r: Row) {
  return t.tx((db: any) => {
    const id = db.insert("orders", { org: "a", status: "open", customer: r.customer ?? "c", n: r.n ?? 0, ...(r.tag ? { tag: r.tag } : {}) });
    for (let qty = 0; qty < (r.lines ?? 0); qty++) {
      const line = db.insert("lines", { org: "a", order: id, qty: qty % 2, big: BigInt(qty), ...(qty === 1 ? { mark: "m" } : {}) });
      db.insert("notes", { org: "a", line });
    }
    if (r.closed !== undefined) db.patch(id, { status: "closed", closedAt: r.closed });
    return id as string;
  }).value;
}
/** The same shard twice: `cold` will archive, `hot` does not. */
function twins(opts: object = {}, schema: typeof shop = shop) {
  const [cold, hot] = [0, 1].map(() => at(schema as never, { ...opts, random: seededRandom(7) })) as [T, T];
  return { cold, hot, both: (r: Row) => (order(hot, r), order(cold, r)) };
}
/** Every page of a list, one after the other. */
function pages(run: <R>(f: (db: any) => R) => { value: R }, build: (db: any) => any, numItems: number, more: object = {}) {
  const out: any[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 500; i++) {
    const r: any = run((db) => build(db).paginate({ numItems, cursor, ...more })).value;
    out.push(r.page);
    if (r.isDone) return out;
    cursor = r.continueCursor;
  }
  throw new Error("pages without end");
}

describe.each(FORMATS)("%s", (_, opts) => {
  test("any page, point read and read within a row is what a shard that archived nothing gives", () => {
    const { cold, hot, both } = twins(opts);
    const files = shelf(cold);
    const rnd = prng(3);
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)]!;
    const ids: string[] = [];
    // Late orders, which are older than those of the file before, and many at one time: files whose times overlap.
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 24; i++) ids.push(both({ closed: rnd() < 0.1 ? undefined : NOW - DAY * pick([5, 29, 30, 31, 31, 40, 40, 40, 41, 60, 90]) - (rnd() < 0.5 ? 0 : i), customer: pick(["c", "d"]), ...(rnd() < 0.5 ? { tag: pick(["x", "y"]) } : {}), lines: pick([0, 1, 3]), n: pick([0, 1]) }));
      const groups = groupsNow(cold);
      // The last one stops in the middle, as a shard that died: the lines of its rows are in the file, and do not count.
      files.add(archive(cold, { groups: groups.slice(0, 5 + Math.floor(rnd() * 15)), turn: 4, ...(round === 4 ? { stop: 1 } : {}) }));
    }
    expect(cold.cold.readable()).toHaveLength(5);
    const at = [...files.texts.values()].flatMap((text) => [...new Set([...text.matchAll(/"closedAt":(\d+)/g)].map((m) => m[1]))]);
    const most = Math.max(...at.map((x) => at.filter((y) => x === y).length));
    const seen = (q: any) => [q.value, q.readSet];
    for (const id of ids) {
      expect(seen(files.run((db) => db.get(id as never)))).toEqual(seen(hot.run((db) => db.get(id as never))));
      const below = (db: any) => {
        const by = (name: string) => db.query("lines").withIndex(name, (q: any) => (name === "by_org_order" ? q.eq("org", "a") : q).eq("order", id));
        const lines = by("by_order_qty").collect();
        return [
          lines, by("by_mark").collect(), by("by_order_qty").order("desc").collect(), by("by_order_qty").first(), by("by_org_order").take(2), by("by_order_qty").filter((q: any) => q.eq(q.field("qty"), 1)).collect(), by("by_org_order").order("desc").paginate({ numItems: 2, cursor: null }).page,
          db.query("lines").withIndex("by_order_qty", (q: any) => q.eq("order", id).gt("qty", 0)).collect(),
          mergeStreams([0, 1].map((n) => db.query("lines").withIndex("by_order_qty", (q: any) => q.eq("order", id).eq("qty", n))), ["_creationTime"]).collect(),
          lines.map((l: any) => db.query("notes").withIndex("by_line", (q: any) => q.eq("line", l._id)).unique()),
        ];
      };
      expect(files.run(below).value).toEqual(hot.run(below).value);
    }
    for (let i = 0; i < 300; i++) {
      const [index, eqs] = pick([["by_status_closed", { status: "closed" }], ["by_closed", {}], ["by_customer", { customer: pick(["c", "d"]) }], ["by_org", { org: "a", customer: pick(["c", "d"]) }], ["by_tag", { tag: pick(["x", "y"]) }]] as const);
      const [from, to] = [NOW - DAY * pick([29, 31, 40, 60]), NOW - DAY * pick([5, 30, 40])];
      const [low, high] = [pick(["", "gt", "gte"]), pick(["", "lt", "lte"])];
      const [dir, only] = [pick(["asc", "desc"]), pick([undefined, 0, 1])];
      const build = (db: any) => {
        const q = db.query("orders").withIndex(index, (b: any) => {
          for (const [k, x] of Object.entries(eqs)) b = b.eq(k, x);
          if (low) b = b[low]("closedAt", from);
          return high ? b[high]("closedAt", to) : b;
        }).order(dir);
        return only === undefined ? q : q.filter((f: any) => f.eq(f.field("n"), only));
      };
      const say = JSON.stringify([index, eqs, low, high, dir, only]);
      const n = pick([1, 3, 7, 50]);
      const [a, b] = [pages(files.run, build, n), pages(hot.run, build, n)];
      expect([say, a]).toEqual([say, b]);
      // And a page that was read before, up to where it ended, with what a change is compared with.
      const first = hot.run((db) => build(db).paginate({ numItems: n, cursor: null })).value as any;
      const pinned = (db: any) => build(db).paginate({ numItems: n, cursor: null, endCursor: first.continueCursor });
      expect([say, seen(files.run(pinned))]).toEqual([say, seen(hot.run(pinned))]);
      // However few files a run may open, no row is missed or given twice.
      const few = pick([1, 2, 4]);
      Object.assign(COLD_READ, { files: few, tied: pick([few, limits.tied]) });
      let some: any[] | undefined;
      try {
        some = pages(files.run, build, n).flat();
      } catch (e) {
        expect(e).toMatchObject({ code: "ArchiveTooWide" });
        // Only since that many files have orders of one same time.
        expect(most).toBeGreaterThan(COLD_READ.tied);
      }
      if (some) expect([say, some]).toEqual([say, b.flat()]);
      Object.assign(COLD_READ, limits);
    }
  });
});

/** `n` closed orders, a day apart from 40 days ago on back, in files of `per`; and `open` more in the shard. */
function history(n: number, per: number, open = 3, r: Row = {}) {
  const { cold: t, hot, both } = twins();
  const old = Array.from({ length: n }, (_, i) => both({ closed: NOW - (40 + n - i) * DAY, ...r }));
  const recent = Array.from({ length: open }, (_, i) => both({ closed: NOW - (open - i) * DAY, ...r }));
  const files = shelf(t);
  for (let i = 0; i < n; i += per) files.add(archive(t, { groups: groupsNow(t).slice(0, per) }));
  return { t, hot, files, old, recent };
}
const newest = (numItems: number, cursor: string | null = null) => (db: any) => db.query("orders").withIndex("by_closed").order("desc").paginate({ numItems, cursor });

test("a page asks for no file before it reaches the archive, for the next ones a few at a time, and for none again", () => {
  const { files, old, recent } = history(8, 1);
  const ids = (r: any) => r.page.map((d: any) => d._id);
  const first = files.run(newest(2)).value;
  // Nor does a page of rows that no file can have.
  const open = files.run((db: any) => db.query("orders").withIndex("by_status_closed", (q: any) => q.eq("status", "open")).paginate({ numItems: 5, cursor: null })).value;
  expect([ids(first), ids(open), files.fetches]).toEqual([recent.slice(1).reverse(), [], []]);
  // One row more says that the list goes on, and that is a row of the newest file.
  const second = files.run(newest(1, first.continueCursor)).value;
  expect([ids(second), files.fetches]).toEqual([[recent[0]], [[8]]]);
  const third = files.run(newest(6, second.continueCursor)).value;
  expect([ids(third), files.fetches]).toEqual([old.slice(2).reverse(), [[8], [7], [6, 5], [4, 3, 2, 1]]]);
  files.run(newest(6, second.continueCursor));
  expect(files.fetches).toHaveLength(4);
});

test("a run opens so many files and so many bytes: a page ends there, any other read is refused", () => {
  const { files, old } = history(12, 1, 0, { lines: 1 });
  const page = files.run(newest(20)).value;
  expect([page.page.map((d: any) => d._id), page.isDone]).toEqual([old.slice(4).reverse(), false]);
  expect(files.run(newest(20, page.continueCursor)).value).toMatchObject({ page: old.slice(0, 4).reverse().map((_id) => ({ _id })), isDone: true });
  const get = (n: number) => (db: any) => old.slice(0, n).map((id) => db.get(id)._id);
  expect(files.run(get(8)).value).toEqual(old.slice(0, 8));
  const refused = { code: "ArchiveTooWide", data: { files: limits.files, bytes: limits.bytes } };
  expect(error(() => files.run(get(9)))).toEqual(refused);
  expect(error(() => files.run((db: any) => old.map((id) => db.query("lines").withIndex("by_order_qty", (q: any) => q.eq("order", id)).collect())))).toEqual(refused);
  // A page after so many of other files opens the one where it starts all the same: without it, it would give the same cursor for ever.
  const after = (f: any) => files.run((db: any) => (get(8)(db), f(db)));
  const list = (db: any) => db.query("orders").withIndex("by_closed").order("desc");
  expect(pages(after, list, 20).flat().map((d) => d._id)).toEqual([...old].reverse());
  COLD_READ.tied = 8;
  expect(error(() => pages(after, list, 20))).toEqual(refused);
  COLD_READ.tied = limits.tied;
  // What a file has in memory counts, and one is opened however large it is.
  COLD_READ.bytes = Math.max(...[...files.texts.values()].map((x) => x.length)) * 3;
  expect([error(() => files.run(get(3))), error(() => files.run(get(4)))]).toEqual(["written", { code: "ArchiveTooWide", data: { files: 8, bytes: COLD_READ.bytes } }]);
  COLD_READ.bytes = 1;
  expect(pages(files.run, (db) => db.query("orders").withIndex("by_closed"), 5).flat().map((d) => d._id)).toEqual(old);
  expect(error(() => files.run(get(2)))).toMatchObject({ code: "ArchiveTooWide" });
});

test.each(["desc", "asc"])("one late order in each file, whose times then reach over all the others, stops no list: %s", (dir) => {
  const { cold: t, hot, both } = twins();
  const files = shelf(t);
  for (let m = 0; m < 12; m++) {
    both({ closed: NOW - (400 - m) * DAY });
    for (let i = 0; i < 5; i++) both({ closed: NOW - (200 - m * 10 - i) * DAY });
    files.add(archive(t));
  }
  const build = (db: any) => db.query("orders").withIndex("by_closed").order(dir);
  expect(pages(files.run, build, 5)).toEqual(pages(hot.run, build, 5));
  // Nor is a file opened for what it does not have: here is one order, of one of the twelve.
  files.memory.clear();
  files.fetches.length = 0;
  const one = (db: any) => db.query("orders").withIndex("by_closed", (q: any) => q.gt("closedAt", NOW - 399.5 * DAY).lt("closedAt", NOW - 398.5 * DAY)).order(dir).paginate({ numItems: 5, cursor: null });
  expect([files.run(one).value, files.fetches]).toEqual([hot.run(one).value, [[2]]]);
});

test("a page of one time reads the files that have it", () => {
  const { files, hot } = history(12, 3);
  const at = (days: number) => (db: any) => db.query("orders").withIndex("by_closed", (q: any) => q.eq("closedAt", NOW - days * DAY)).paginate({ numItems: 5, cursor: null });
  for (const days of [42.5, 44, 2, 50]) expect(files.run(at(days)).value).toEqual(hot.run(at(days)).value);
  expect([files.run(at(44)).value.page.length, files.fetches.length]).toEqual([1, 2]);
});

test.each(["desc", "asc"])("a list goes on through one time that more files have than a run may open else: %s", (dir) => {
  const { cold: t, hot, both } = twins();
  const files = shelf(t);
  // Invoices by the day they were due, each paid late, when its day had long been archived.
  for (let i = 0; i < 20; i++) {
    both({ closed: NOW - 50 * DAY });
    both({ closed: NOW - (i % 2 ? 60 : 40) * DAY });
    files.add(archive(t));
  }
  for (let i = 0; i < 24; i++) {
    both({ closed: NOW - (i % 2 ? 45 : 55) * DAY - i });
    files.add(archive(t));
  }
  const build = (db: any) => db.query("orders").withIndex("by_closed").order(dir);
  const of = (db: any) => db.query("orders").withIndex("by_closed", (q: any) => q.eq("closedAt", NOW - 50 * DAY)).order(dir);
  for (const n of [3, 7]) for (const list of [build, of]) expect(pages(files.run, list, n).flat()).toEqual(pages(hot.run, list, n).flat());
  // Of the others it asks for no more than a run may open.
  files.memory.clear();
  files.fetches.length = 0;
  files.run((db: any) => build(db).paginate({ numItems: 50, cursor: null }));
  expect(files.fetches.flat()).toHaveLength(8);
  files.run((db: any) => db.query("orders").withIndex("by_closed", (q: any) => (dir === "asc" ? q.gte("closedAt", NOW - 50 * DAY) : q.lte("closedAt", NOW - 50 * DAY))).order(dir).paginate({ numItems: 50, cursor: null }));
  expect(new Set(files.fetches.flat()).size).toBe(20);
  // Up to so many of them, and of the bytes that a run may have.
  COLD_READ.tied = 19;
  expect(error(() => pages(files.run, build, 3))).toMatchObject({ code: "ArchiveTooWide" });
  Object.assign(COLD_READ, limits, { bytes: 1000 });
  expect(error(() => pages(files.run, build, 3))).toMatchObject({ code: "ArchiveTooWide" });
});

test("readShardRows: what it runs sees what a mutation sees, and asks for no file", () => {
  const { files, old, recent } = history(2, 1, 2, { lines: 1 });
  const ids = (r: any) => r.page.map((d: any) => d._id);
  const both = files.run((db) => [readShardRows({ db }, () => ids(newest(9)(db))), ids(newest(9)(db))]).value;
  expect(both).toEqual([[...recent].reverse(), [...old, ...recent].reverse()]);
  files.fetches.length = 0;
  expect(error(() => files.run((db) => readShardRows({ db }, () => db.get(old[0] as never))))).toEqual({ code: "ArchivedDocument", data: { table: "orders", id: old[0] } });
  // Nor does a failure in it leave the rest of the query without the archive.
  expect(files.run((db) => [error(() => readShardRows({ db }, () => db.get(old[0] as never))), db.get(old[0] as never)]).value).toMatchObject([{ code: "ArchivedDocument" }, { _id: old[0] }]);
  expect(files.fetches).toEqual([]);
});

test("readShardRows: a nested query in it has its own answer, and the others theirs", () => {
  const { t, files, old } = history(2, 1);
  files.run((db) => old.map((id) => db.get(id as never)));
  const shard = (ctx: any) => readShardRows(ctx, () => ctx.runQuery("a:list"));
  const functions = {
    "a:list": queryGeneric({ handler: (ctx: QueryCtx) => newest(9)(ctx.db).page.length }),
    "a:shard": queryGeneric({ handler: shard }),
    "a:all": queryGeneric({ handler: (ctx: any) => ctx.runQuery("a:list") }),
    "a:both": queryGeneric({ handler: (ctx: any) => [shard(ctx), ctx.runQuery("a:list"), shard(ctx)] }),
  };
  const named = at(shop as never, { driver: t.driver, functions, allowStringRefs: true });
  const run = (...fns: string[]) => {
    const nested = new NestedQueryMemo();
    return fns.map((fn) => named.engine.runQuery(fn, {}, undefined, { cold: { file: (f) => files.memory.get(f.id) }, nested }).value);
  };
  expect([run("a:shard", "a:all"), run("a:all", "a:shard"), run("a:both")]).toEqual([[3, 5], [5, 3], [[3, 5, 3]]]);
});

test("files are asked for together only as far as the run may open them, and a query between two turns of a move sees what has left", () => {
  const { files } = history(6, 1, 0);
  COLD_READ.files = 3;
  files.run(newest(20));
  expect(files.fetches).toEqual([[6], [5], [4]]);
  const { cold: t, hot, both } = twins();
  const now = shelf(t);
  for (let i = 0; i < 6; i++) both({ closed: NOW - (50 - i) * DAY });
  for (let i = 0; i < 3; i++) {
    now.add(archive(t, { groups: groupsNow(t).slice(0, 2), turn: 1, stop: 1 }));
    expect(now.run(newest(9)).value).toEqual(hot.run(newest(9)).value);
  }
});

test("a handler cannot catch that a file is missing, nor is what it made of it kept for other queries", () => {
  const { t, files, old } = history(2, 1);
  const cold = { file: () => undefined };
  const caught = (db: any) => {
    try {
      return db.get(old[0]);
    } catch {
      return "nothing";
    }
  };
  const run = (handler: (ctx: any) => unknown, o: object = {}) => t.engine.runQuery(queryGeneric({ handler }) as any, {}, undefined, { cold, ...o });
  expect(() => run((ctx) => caught(ctx.db))).toThrow(ColdMiss);
  expect(() => run((ctx) => { try { ctx.db.get(old[0]); } catch {} return ctx.db.query("orders").collect(); })).toThrow(ColdMiss);
  expect(() => run((ctx) => { try { ctx.db.get(old[0]); } catch {} throw new Error("of the app"); })).toThrow(ColdMiss);
  const inner = queryGeneric({ handler: (ctx: QueryCtx) => caught(ctx.db) });
  const named = at(shop as never, { driver: t.driver, functions: { "a:inner": inner, "a:outer": queryGeneric({ handler: (ctx: any) => ctx.runQuery("a:inner") }) }, allowStringRefs: true });
  const nested = new NestedQueryMemo();
  expect(() => named.engine.runQuery("a:outer", {}, undefined, { cold, nested })).toThrow(ColdMiss);
  expect(() => named.engine.runQuery("a:inner", {}, undefined, { cold, nested, identity: { read: false } })).toThrow(ColdMiss);
  files.run((db) => db.get(old[0] as never));
  expect(named.engine.runQuery("a:outer", {}, undefined, { cold: { file: (f) => files.memory.get(f.id) }, nested }).value).toMatchObject({ _id: old[0] });
});

test("a mutation is told, and so is a read of what is within: every other read sees the rows of the shard", () => {
  const { t, files, old, recent } = history(2, 2, 2, { lines: 1 });
  const lines = (id: string) => (db: any) => db.query("lines").withIndex("by_org_order", (q: any) => q.eq("org", "a").eq("order", id)).collect().length;
  const archived = { code: "ArchivedDocument", data: { table: "orders", id: old[0] } };
  expect(error(() => t.tx((db: any) => lines(old[0]!)(db)))).toEqual(archived);
  expect(error(() => t.tx((db: any) => mergeStreams([db.query("lines").withIndex("by_org_order", (q: any) => q.eq("org", "a").eq("order", old[0]))], ["qty"]).collect()))).toEqual(archived);
  const functions = { "a:q": queryGeneric({ handler: (ctx: QueryCtx) => lines(old[0]!)(ctx.db) }), "a:m": mutationGeneric({ handler: (ctx: any) => ctx.runQuery("a:q") }) };
  expect(error(() => at(shop as never, { driver: t.driver, functions, allowStringRefs: true }).engine.runMutation("a:m"))).toEqual(archived);
  expect(t.tx((db: any) => lines(recent[0]!)(db)).value).toBe(1);
  const hot = [...recent];
  const all = (db: any) => [
    db.query("orders").collect(), db.query("orders").withIndex("by_closed").take(9), db.query("orders").withIndex("by_n").paginate({ numItems: 9, cursor: null }).page,
    db.query("orders").paginate({ numItems: 9, cursor: null }).page, mergeStreams([db.query("orders").withIndex("by_closed")], ["closedAt"]).collect(),
  ].map((x) => x.map((d: any) => d._id));
  expect(files.run(all).value).toEqual([hot, hot, hot, hot, hot]);
  expect(t.tx((db: any) => newest(9)(db).page.length).value).toBe(2);
  expect(files.fetches).toEqual([]);
});

test("a line counts only while the shard says that its row is in the file, and each one read counts as a document", () => {
  const { t, files, old } = history(4, 4, 0, { lines: 1 });
  const read = () => [files.run(newest(2)).value.page.map((d: any) => d._id), files.run((db) => old.map((id) => db.get(id as never) !== null)).value];
  expect(read()).toEqual([old.slice(2).reverse(), [true, true, true, true]]);
  expect(files.run((db) => [newest(2)(db), db.get(old[0] as never)]).usage).toMatchObject({ documentsRead: 4 });
  const [ids] = [t.sql(`SELECT h FROM _ember_cold_ids`)];
  // An id at a time leaves: rows that an operator put back, or erased.
  const left = ids.map(({ h }) => {
    t.sql(`DELETE FROM _ember_cold_ids WHERE h = ?`, h);
    const [page, there] = read() as [string[], boolean[]];
    const lines = old.map((id) => files.run((db: any) => db.query("lines").withIndex("by_order_qty", (q: any) => q.eq("order", id)).collect()).value.length);
    expect(page).toEqual(old.filter((_, i) => there[i]).slice(-2).reverse());
    return there.filter(Boolean).length + lines.filter(Boolean).length;
  });
  expect(left.at(-1)).toBe(0);
});

test("the order of times below zero, by the time a row was made, and after .retain() is taken off", () => {
  const { cold: t, hot, both } = twins();
  const files = shelf(t);
  for (const closed of [0, -0, -5, 5, -0, 0]) both({ closed });
  for (let i = 0; i < 3; i++) files.add(archive(t, { groups: groupsNow(t).slice(0, 2) }));
  for (const dir of ["asc", "desc"]) {
    const build = (db: any) => db.query("orders").withIndex("by_closed").order(dir);
    expect(pages(files.run, build, 2).flat()).toEqual(pages(hot.run, build, 2).flat());
  }
  // (The shard has no -0. An order made first and closed last, at -0 too, is in the second file, and comes first.)
  const zero = twins();
  const some = shelf(zero.cold);
  const late = zero.both({});
  for (let i = 0; i < 2; i++) zero.both({ closed: -0 });
  some.add(archive(zero.cold));
  for (const x of [zero.cold, zero.hot]) x.patch(late, { status: "closed", closedAt: -0 });
  some.add(archive(zero.cold));
  const by = (db: any) => db.query("orders").withIndex("by_closed");
  expect(pages(some.run, by, 1)).toEqual(pages(zero.hot.run, by, 1));
  const byAge = defineSchema({ shards, tables: { orders: defineTable({ org: v.string(), n: v.number() }).shard("org", "org").index("by_n", ["n"]).retain({ hot: "1h", by: "_creationTime" }) } });
  const made = twins({}, byAge as never);
  const aged = shelf(made.cold);
  for (let i = 0; i < 6; i++) {
    for (const x of [made.cold, made.hot]) (x.clock.now += 60_000), x.insert("orders", { org: "a", n: i % 2 });
  }
  made.cold.clock.now += 3_600_000 - 90_000;
  for (let i = 0; i < 2; i++) aged.add(archive(made.cold, { groups: groupsNow(made.cold).slice(0, 2) }));
  expect(made.cold.run((db) => db.query("orders").collect().length).value).toBe(2);
  for (const dir of ["asc", "desc"]) for (const build of [(db: any) => db.query("orders").order(dir), (db: any) => db.query("orders").withIndex("by_n", (q: any) => q.eq("n", 1)).order(dir)]) {
    expect(pages(aged.run, build, 2)).toEqual(pages(made.hot.run, build, 2));
  }
  const { retain: _, ...bare } = shop.manifest.tables.orders!;
  const without = at({ ...shop, manifest: { ...shop.manifest, tables: { ...shop.manifest.tables, orders: bare } } } as never, { driver: t.driver });
  const later = shelf(without);
  for (const [id, text] of files.texts) later.texts.set(id, text);
  const build = (db: any) => db.query("orders").withIndex("by_closed");
  expect(pages(later.run, build, 4)).toEqual(pages(hot.run, build, 4));
});
