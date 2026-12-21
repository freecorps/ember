// `paginate`'s read budget (#465, Convex's `maximumBytesRead` / `maximumRowsRead`): a page ends early, `isDone: false`
// and `continueCursor` where it stopped, before it passes `maximumBytesRead`, `maximumRowsRead` or what the
// transaction's `bytesRead` limit has left. Following the cursors returns every document once, in order; a pinned page
// (`endCursor`) whose rows grew past the budget ends early instead of failing; a single document past the
// transaction's limit still throws; under the budgets nothing changes.
import { describe, expect, test } from "vitest";
import { paginationOptsValidator, queryGeneric, type EmberError, type PaginationOpts, type QueryCtx } from "../src/index.ts";
import { fresh, withUser } from "./fixtures.ts";

type Shard = ReturnType<typeof fresh>;
type Page = { page: Array<{ _id: string; likes: number; body: string }>; isDone: boolean; continueCursor: string };
type Order = "asc" | "desc";

/** `n` messages in channel "c" whose body is `size` characters (likes = i, so `by_channel_likes` orders them). */
function seeded(n: number, size: number, opts: Parameters<typeof fresh>[0] = {}) {
  const s = fresh(opts);
  const author = withUser(s);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(s.insert("messages", { channel: "c", author, body: `${i}`.padEnd(size, "x"), likes: i }));
  return { s, ids };
}

const pageOf = (s: Shard, opts: PaginationOpts, order: Order = "asc", rare = false) =>
  s.engine.runQuery(
    queryGeneric({
      handler: (ctx: QueryCtx) => {
        const q = (ctx.db.query("messages") as any).withIndex("by_channel_likes", (r: any) => r.eq("channel", "c")).order(order);
        return (rare ? q.filter((f: any) => f.or(f.eq(f.field("likes"), 7), f.eq(f.field("likes"), 23), f.eq(f.field("likes"), 41))) : q).paginate(opts);
      },
    }) as never,
  );

/** Every page from the start, following `continueCursor` until `isDone`. */
function allPages(s: Shard, opts: Omit<PaginationOpts, "cursor">, order: Order = "asc", rare = false): Page[] {
  const out: Page[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 500; i++) {
    const p = pageOf(s, { ...opts, cursor }, order, rare).value as Page;
    out.push(p);
    if (p.isDone) return out;
    cursor = p.continueCursor;
  }
  throw new Error("no end");
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as EmberError).code ?? (e as Error).message;
  }
  return "no error";
};

describe("paginate: maximumBytesRead, maximumRowsRead and the transaction's bytesRead (#465)", () => {
  test("maximumBytesRead: the page stops before the document that would pass it, after at least one", () => {
    const { s, ids } = seeded(10, 1000);
    const one = (pageOf(s, { numItems: 1, cursor: null }).usage as { bytesRead: number }).bytesRead / 2; // the page and its look-ahead
    const r = pageOf(s, { numItems: 10, cursor: null, maximumBytesRead: Math.floor(one * 3.5) });
    const p = r.value as Page;
    expect(p.page.map((d) => d._id)).toEqual(ids.slice(0, 3));
    expect(p.isDone).toBe(false);
    expect((r.usage as { bytesRead: number }).bytesRead).toBeLessThanOrEqual(one * 3.5);
    // The next page starts after the last one returned.
    const next = pageOf(s, { numItems: 10, cursor: p.continueCursor, maximumBytesRead: Math.floor(one * 3.5) }).value as Page;
    expect(next.page.map((d) => d._id)).toEqual(ids.slice(3, 6));
    // Smaller than one document: that one document, then the next page.
    const tiny = pageOf(s, { numItems: 10, cursor: null, maximumBytesRead: 1 }).value as Page;
    expect(tiny.page.map((d) => d._id)).toEqual(ids.slice(0, 1));
    expect(tiny.isDone).toBe(false);
  });

  test("past the transaction's bytesRead: shorter pages, every document once, in order (asc and desc)", () => {
    // ~1 KB documents, a 10 KB limit: a page of 50 would read ~50 KB.
    const { s, ids } = seeded(60, 1000, { limits: { bytesRead: 10_000 } });
    for (const order of ["asc", "desc"] as const) {
      const pages = allPages(s, { numItems: 50 }, order);
      expect(pages.length).toBeGreaterThan(5);
      for (const p of pages.slice(0, -1)) {
        expect(p.page.length).toBeGreaterThan(0);
        expect(p.page.length).toBeLessThan(50);
      }
      expect(pages.flatMap((p) => p.page.map((d) => d._id))).toEqual(order === "asc" ? ids : [...ids].reverse());
    }
  });

  test("maximumRowsRead bounds the entries a filtered page examines; the pages still reach every match once", () => {
    const { s, ids } = seeded(60, 10);
    const r = pageOf(s, { numItems: 5, cursor: null, maximumRowsRead: 20 }, "asc", true);
    const p = r.value as Page;
    // Entries 0..19 hold one match (likes 7).
    expect(p.page.map((d) => d.likes)).toEqual([7]);
    expect(p.isDone).toBe(false);
    const pages = allPages(s, { numItems: 5, maximumRowsRead: 20 }, "asc", true);
    expect(pages.flatMap((x) => x.page.map((d) => d._id))).toEqual([ids[7], ids[23], ids[41]]);
    // Without it, one page.
    expect(allPages(s, { numItems: 5 }, "asc", true).length).toBe(1);
  });

  test("a pinned page (endCursor) whose rows grew past the budget ends early, and the rest follows from its cursor", () => {
    const { s, ids } = seeded(30, 100, { limits: { bytesRead: 20_000 } });
    // The reactive client: page 1 loaded, then pinned to the range it covers.
    const first = pageOf(s, { numItems: 10, cursor: null }).value as Page;
    const end = first.continueCursor;
    expect(first.page.map((d) => d._id)).toEqual(ids.slice(0, 10));
    // Its rows grow to ~5 KB each: the range is now ~50 KB, past the 20 KB limit.
    for (const id of ids.slice(0, 10)) s.patch(id, { body: "y".repeat(5000) });
    const rerun = pageOf(s, { numItems: 10, cursor: null, endCursor: end }).value as Page;
    expect(rerun.isDone).toBe(false);
    expect(rerun.continueCursor).not.toBe(end);
    expect(rerun.page.length).toBeGreaterThan(0);
    expect(rerun.page.length).toBeLessThan(10);
    // The client goes on from the page's cursor (paginate.ts: a pinned page whose cursor is not its end): every row of
    // the range once, in order, then the rows after it.
    const seen = [...rerun.page];
    let cursor = rerun.continueCursor;
    for (let i = 0; i < 20; i++) {
      const p = pageOf(s, { numItems: 10, cursor, endCursor: end }).value as Page;
      seen.push(...p.page);
      if (p.continueCursor === end) break;
      cursor = p.continueCursor;
    }
    expect(seen.map((d) => d._id)).toEqual(ids.slice(0, 10));
    expect((pageOf(s, { numItems: 10, cursor: end }).value as Page).page.map((d) => d._id)).toEqual(ids.slice(10, 20));
  });

  test("one document past what the transaction has left still throws TooManyBytesRead", () => {
    const { s } = seeded(3, 3000, { limits: { bytesRead: 2000 } });
    expect(code(() => pageOf(s, { numItems: 10, cursor: null }))).toBe("TooManyBytesRead");
    // maximumBytesRead below one document is not a refusal: that document alone (it fits the transaction).
    const { s: t, ids } = seeded(3, 3000);
    expect((pageOf(t, { numItems: 10, cursor: null, maximumBytesRead: 10 }).value as Page).page.map((d) => d._id)).toEqual(ids.slice(0, 1));
  });

  test("under the budgets, the same pages, cursors and usage as without the options", () => {
    const { s } = seeded(40, 50);
    for (const order of ["asc", "desc"] as const) {
      for (const rare of [false, true]) {
        let cursor: string | null = null;
        for (let i = 0; i < 6; i++) {
          const plain = pageOf(s, { numItems: 7, cursor }, order, rare);
          const roomy = pageOf(s, { numItems: 7, cursor, maximumBytesRead: 1e9, maximumRowsRead: 1e9 }, order, rare);
          expect(roomy.value).toEqual(plain.value);
          expect(roomy.usage).toEqual(plain.usage);
          expect(roomy.readSet).toEqual(plain.readSet);
          const p = plain.value as Page;
          if (p.isDone) break;
          cursor = p.continueCursor;
        }
      }
    }
  });

  test("maximumRowsRead / maximumBytesRead must be positive numbers; paginationOptsValidator takes them", () => {
    const { s } = seeded(3, 10);
    expect(code(() => pageOf(s, { numItems: 2, cursor: null, maximumRowsRead: 0 }))).toBe("QueryError");
    expect(code(() => pageOf(s, { numItems: 2, cursor: null, maximumBytesRead: -1 }))).toBe("QueryError");
    // A function's args validated by paginationOptsValidator, then passed to paginate.
    const fn = queryGeneric({
      args: { paginationOpts: paginationOptsValidator },
      handler: (ctx: QueryCtx, a: { paginationOpts: PaginationOpts }) => (ctx.db.query("messages") as any).paginate(a.paginationOpts),
    });
    const r = s.engine.runQuery(fn as never, { paginationOpts: { numItems: 5, cursor: null, maximumRowsRead: 2, maximumBytesRead: 1 << 20 } }).value as Page;
    expect(r.page.length).toBe(2);
    expect(r.isDone).toBe(false);
  });
});
