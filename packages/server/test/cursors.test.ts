// What a pagination cursor is a place in (#682, contracts.md "Cursors"): one of another index, order, table or `eq` range is
// `InvalidCursor`, as a deploy or the query's own data may leave a client with. One from before the digest is still read.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, mergeStreams, v, type EmberError, type PaginationOpts } from "../src/index.ts";

type Page = { page: Array<{ _id: string; n: number }>; isDone: boolean; continueCursor: string };
type Read = (db: any) => { paginate(o: PaginationOpts): Page };

const fields = { room: v.string(), who: v.string(), n: v.number(), text: v.string() };
const table = () => defineTable(fields).index("by_room", ["room", "n"]).index("by_who", ["who", "n"]).index("again", ["room", "n"]).searchIndex("find", { searchField: "text" });
const v1 = defineSchema({ tables: { msgs: table(), other: table() } });

function shard() {
  const driver = createNodeSqliteDriver();
  const on = (schema: any) => {
    const e = createEngine({ schema, functions: {}, driver, now: () => 1_700_000_000_000 });
    e.migrate();
    const page = (read: Read, o: PaginationOpts) => e.runQuery(internalQueryGeneric({ handler: ((ctx: any) => read(ctx.db).paginate(o)) as never }) as never).value as Page;
    /** Its rows, or the error's code. */
    const rows = (read: Read, o: PaginationOpts) => {
      try {
        return page(read, o).page.map((d) => d.n);
      } catch (x) {
        return (x as EmberError).code;
      }
    };
    return { e, page, rows, first: (read: Read) => page(read, { numItems: 2, cursor: null }).continueCursor };
  };
  const s = on(v1);
  s.e.runMutation(
    internalMutationGeneric({
      handler: ((ctx: any) => {
        for (const t of ["msgs", "other"]) for (let n = 0; n < 12; n++) ctx.db.insert(t, { room: n % 2 ? "b" : "a", who: n % 3 ? "x" : "y", n, text: "word" });
      }) as never,
    }) as never,
  );
  return { ...s, deploy: on };
}

const byRoom = (room = "a", t = "msgs"): Read => (db) => db.query(t).withIndex("by_room", (q: any) => q.eq("room", room));
const all: Read = (db) => db.query("msgs").withIndex("by_room");
const desc = (r: Read): Read => (db) => (r(db) as any).order("desc");
/** As the runtime before #682 wrote it. */
const old = (c: string) => c[0]!.toLowerCase() + c.slice(7);

describe("a cursor of one query", () => {
  test("is refused by one with another index, order, table or eq() value, as its start and as its end", () => {
    const s = shard();
    const cursor = s.first(byRoom());
    expect(s.rows(byRoom(), { numItems: 9, cursor })).toEqual([4, 6, 8, 10]);
    const others: Record<string, Read> = {
      index: (db) => db.query("msgs").withIndex("by_who", (q: any) => q.eq("who", "x")),
      "no index": (db) => db.query("msgs"),
      order: desc(byRoom()),
      table: byRoom("a", "other"),
      "eq() value": byRoom("b"),
      "a value more": (db) => db.query("msgs").withIndex("by_room", (q: any) => q.eq("room", "a").eq("n", 6)),
      search: (db) => db.query("msgs").withSearchIndex("find", (q: any) => q.search("text", "word")),
      mergeStreams: (db) => mergeStreams([byRoom()(db) as never], ["n"]) as never,
    };
    for (const [what, read] of Object.entries(others)) {
      expect(s.rows(read, { numItems: 9, cursor }), what).toBe("InvalidCursor");
      expect(s.rows(read, { numItems: 9, cursor: null, endCursor: cursor }), `${what}, end`).toBe("InvalidCursor");
      expect(s.rows(read, { numItems: 9, cursor: "e" }), `${what}, the end's`).toEqual([]);
    }
  });

  test("a handler that pages one range and then another: the contract's lines walk both; without them the second one's cursor is refused", () => {
    const s = shard();
    const walk = (list: (db: any, o: PaginationOpts) => Page) => {
      const pages: number[][] = [];
      for (let cursor: string | null = null, i = 0; i < 20; i++) {
        const r = s.page((db) => ({ paginate: (o) => list(db, o) }), { numItems: 4, cursor });
        pages.push(r.page.map((d) => d.n));
        if (r.isDone) return pages;
        cursor = r.continueCursor;
      }
      throw new Error("no end");
    };
    const part = (db: any, room: string) => desc(byRoom(room))(db);
    expect(
      walk((db, { numItems, cursor }) => {
        if (cursor?.startsWith("a:")) {
          const r = part(db, "a").paginate({ numItems, cursor: cursor.slice(2) || null });
          return { ...r, continueCursor: `a:${r.continueCursor}` };
        }
        const r = part(db, "b").paginate({ numItems, cursor });
        return r.isDone ? { ...r, isDone: false, continueCursor: "a:" } : r;
      }),
    ).toEqual([[11, 9, 7, 5], [3, 1], [10, 8, 6, 4], [2, 0]]);
    expect(() =>
      walk((db, o) => {
        const r = part(db, "none before b").paginate(o);
        return r.page.length ? r : part(db, "b").paginate(o);
      }),
    ).toThrow("cursor");
  });

  test("is refused by one whose value it only begins with", () => {
    const s = shard();
    s.e.runMutation(internalMutationGeneric({ handler: ((ctx: any) => ["z", "z\0", "z\0b"].forEach((room) => [1, 2, 3].forEach((n) => ctx.db.insert("msgs", { room, who: "x", n, text: "" })))) as never }) as never);
    for (const room of ["z\0", "z\0b"])
      for (const form of [(c: string) => c, old]) {
        const cursor = form(s.first(byRoom(room)));
        expect(s.rows(byRoom(room), { numItems: 9, cursor })).toEqual([3]);
        expect(s.rows(byRoom("z"), { numItems: 9, cursor })).toBe("InvalidCursor");
      }
  });

  test("is read by one that only moves its bounds or its filter, or names no value: the place is the same", () => {
    const s = shard();
    const cursor = s.first(byRoom());
    expect(s.rows((db) => db.query("msgs").withIndex("by_room", (q: any) => q.eq("room", "a").gt("n", 4)), { numItems: 9, cursor })).toEqual([6, 8, 10]);
    expect(s.rows((db) => db.query("msgs").withIndex("by_room", (q: any) => q.eq("room", "a").lt("n", 2)), { numItems: 9, cursor })).toEqual([]);
    expect(s.rows((db) => (byRoom()(db) as any).filter((q: any) => q.neq(q.field("n"), 6)), { numItems: 9, cursor })).toEqual([4, 8, 10]);
    expect(s.rows(all, { numItems: 5, cursor })).toEqual([4, 6, 8, 10, 1]);
  });

  test("across a deploy: refused once its index has other fields; kept under another name, or when something else changes", () => {
    const s = shard();
    const [asc, down, created] = [s.first(byRoom()), s.first(desc(byRoom())), s.first((db) => db.query("msgs"))];
    const msgs = (index: string[]) => defineTable(fields).index("by_room", index as never).index("by_text", ["text"]);
    const next = (index: string[]) => s.deploy(defineSchema({ tables: { msgs: msgs(index), more: table() } }));
    const same = next(["room", "n"]);
    expect([same.rows(byRoom(), { numItems: 9, cursor: asc }), same.rows(desc(byRoom()), { numItems: 9, cursor: down })]).toEqual([[4, 6, 8, 10], [6, 4, 2, 0]]);
    const changed = next(["room", "who", "n"]);
    while (!changed.e.backfillStep(500).done);
    expect([changed.rows(byRoom(), { numItems: 9, cursor: asc }), changed.rows(desc(byRoom()), { numItems: 9, cursor: down })]).toEqual(["InvalidCursor", "InvalidCursor"]);
    expect(changed.rows((db) => db.query("msgs"), { numItems: 3, cursor: created })).toEqual([2, 3, 4]);

    const t = shard();
    const kept = t.first(byRoom());
    expect(t.rows((db) => db.query("msgs").withIndex("again", (q: any) => q.eq("room", "a")), { numItems: 9, cursor: kept })).toEqual([4, 6, 8, 10]);
  });

  test("from before the digest: read as it was, and refused where its place shows that it is of another range", () => {
    const s = shard();
    for (const read of [byRoom(), desc(byRoom()), all, (db: any) => db.query("msgs"), (db: any) => mergeStreams([byRoom("a")(db) as never, byRoom("b")(db) as never], ["n"]) as never] as Read[]) {
      const got: number[][] = [[], []];
      for (const [i, form] of [(c: string) => c, old].entries())
        for (let cursor: string | null = null; ; ) {
          const p = s.page(read, { numItems: 5, cursor });
          // (Pinned, too: an open list holds both ends.)
          expect(s.rows(read, { numItems: 5, cursor, endCursor: p.isDone ? "e" : form(p.continueCursor) })).toEqual(p.page.map((d) => d.n));
          got[i]!.push(...p.page.map((d) => d.n));
          if (p.isDone) break;
          cursor = form(p.continueCursor);
        }
      expect(got[1]).toEqual(got[0]);
      expect(got[0]!.length).toBeGreaterThan(5);
    }
    const cursor = old(s.first(byRoom()));
    expect(cursor[0]).toBe("k");
    expect(s.rows(byRoom("b"), { numItems: 9, cursor })).toBe("InvalidCursor");
    expect(s.rows((db) => db.query("msgs").withIndex("by_who", (q: any) => q.eq("who", "x")), { numItems: 9, cursor })).toBe("InvalidCursor");
  });

  test("that is broken is refused, and says what to do", () => {
    const s = shard();
    const c = s.first(byRoom());
    for (const cursor of ["x", "k", "K", c.slice(0, 7), `${c.slice(0, 7)}!!`, `K${"A".repeat(6)}${c.slice(7)}`, c.toLowerCase().slice(0, 1) + c.slice(1), 7 as never]) expect(s.rows(byRoom(), { numItems: 1, cursor }), String(cursor)).toBe("InvalidCursor");
    expect(() => s.page(byRoom(), { numItems: 1, cursor: "x" })).toThrow(/Start again from the first page/);
  });
});

test("mergeStreams: another order refuses the cursor; other streams in the same order go on from it", () => {
  const s = shard();
  const merged = (by: string[], order: "asc" | "desc", ...rooms: string[]): Read => (db) =>
    mergeStreams(rooms.map((r) => (by.length ? (byRoom(r)(db) as any).order(order) : db.query("msgs").order(order))) as never, by as never) as never;
  const cursor = s.first(merged(["n"], "asc", "a", "b"));
  expect(s.rows(merged(["n"], "asc", "a", "b"), { numItems: 3, cursor })).toEqual([2, 3, 4]);
  expect(s.rows(merged(["n"], "asc", "b"), { numItems: 3, cursor })).toEqual([3, 5, 7]);
  for (const read of [merged(["n"], "desc", "a", "b"), merged([], "asc", "a")]) {
    expect(s.rows(read, { numItems: 3, cursor })).toBe("InvalidCursor");
    expect(s.rows(read, { numItems: 3, cursor: null, endCursor: cursor })).toBe("InvalidCursor");
  }
});
