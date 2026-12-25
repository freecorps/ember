// Live pagination with fixed page boundaries (paginate.ts): pinning without a second download, one page per change,
// splits, merges, args, loadMore during updates, and the order/uniqueness of the rows in every case (with a fuzz).
import { describe, expect, it } from "vitest";
import { memorySnapshotCache, unsafeRef, watchPaginatedQuery, type EmberClientOptions, type PaginatedQueryHandle, type PaginatedSnapshot } from "../src/index.ts";
import { FakeFunctionError, type FakeDb, type FakeSocket } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

type Item = { _id: string; n: number; list: string };
const END = "e";

/** `.paginate()` over items of a list in desc `n` order, with the runtime's cursor semantics (`endCursor` included). */
function paginate(db: FakeDb, { list, paginationOpts: o }: { list: string; paginationOpts: { numItems: number; cursor: string | null; endCursor?: string | null } }) {
  // Index key (n, _id), desc; a cursor is the key of a row.
  const cmp = (a: [number, string], b: [number, string]) => (a[0] !== b[0] ? a[0] - b[0] : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  const keyOf = (d: Item): [number, string] => [d.n, d._id];
  const decode = (c: string): [number, string] => {
    const [n, id] = c.slice(1).split("|");
    return [Number(n), id!];
  };
  const all = db.where<Item>("items", "list", list).sort((a, b) => cmp(keyOf(b), keyOf(a)));
  if (o.cursor === END) return { page: [], isDone: true, continueCursor: END };
  const rest = o.cursor ? all.filter((d) => cmp(keyOf(d), decode(o.cursor!)) < 0) : all;
  if (o.endCursor) {
    const page = o.endCursor === END ? rest : rest.filter((d) => cmp(keyOf(d), decode(o.endCursor!)) >= 0);
    return { page, isDone: o.endCursor === END, continueCursor: o.endCursor };
  }
  if (rest.length > o.numItems) {
    const last = rest[o.numItems - 1]!;
    return { page: rest.slice(0, o.numItems), isDone: false, continueCursor: `c${last.n}|${last._id}` };
  }
  return { page: rest, isDone: true, continueCursor: END };
}

/**
 * `paginate` with a read budget of `cap` rows per run (the runtime's `bytesRead`, #465): a page that would hold more ends
 * early, `isDone: false`, its cursor after the last row returned (for a pinned page, a cursor that is not its end).
 */
const capped = (cap: number) => (db: FakeDb, a: Parameters<typeof paginate>[1]) => {
  const r = paginate(db, a);
  if (r.page.length <= cap) return r;
  const last = r.page[cap - 1]!;
  return { page: r.page.slice(0, cap), isDone: false, continueCursor: `c${last.n}|${last._id}` };
};

function setup(opts: { ident?: boolean; cap?: number; client?: Partial<EmberClientOptions> | undefined } = {}) {
  const server = messagesServer({
    ident: opts.ident ?? true,
    batch: true,
    queries: { "items:page": (opts.cap ? capped(opts.cap) : paginate) as never },
    mutations: {
      "items:add": (db, { list, n }) => db.insert("items", { list, n }),
      "items:remove": (db, { id }) => db.delete("items", id),
    },
  });
  const client = makeClient(server, opts.client);
  const ref = unsafeRef<"query">("items:page");
  const truth = new Map<string, Item>();
  const add = (n: number, list = "a") => {
    const id = server.mutateDirect(SHARD, "items:add", { list, n }) as unknown as { ok: boolean; value: string };
    truth.set(id.value, { _id: id.value, n, list });
    return id.value;
  };
  const remove = (id: string) => {
    server.mutateDirect(SHARD, "items:remove", { id });
    truth.delete(id);
  };
  const ordered = (list = "a") =>
    [...truth.values()]
      .filter((d) => d.list === list)
      .sort((a, b) => (a.n !== b.n ? b.n - a.n : a._id < b._id ? 1 : a._id > b._id ? -1 : 0))
      .map((d) => d.n);
  return { server, client, ref, add, remove, ordered, truth };
}

/** A paginated handle with one listener that records every snapshot it sees. */
function watch(h: PaginatedQueryHandle<Item>) {
  const seen: Array<PaginatedSnapshot<Item>> = [];
  const off = h.subscribe(() => seen.push(h.getSnapshot()));
  const ns = () => h.getSnapshot().results.map((d) => d.n);
  return { seen, off, ns, snap: () => h.getSnapshot() };
}

const frames = (ws: FakeSocket, t: string) => ws.sent.filter((m) => m !== "ping" && m.t === t).length;
const fullSnaps = (ws: FakeSocket) => ws.received.filter((m) => m !== "pong" && m.t === "snap" && !(m as { unchanged?: boolean }).unchanged).length;

/** Rows are the newest rows of the list, in order, without duplicates or gaps. */
function expectPrefix(ns: number[], truth: number[]) {
  expect(ns).toEqual(truth.slice(0, ns.length));
}

async function loadPages(h: PaginatedQueryHandle<Item>, w: ReturnType<typeof watch>, k: number, n: number) {
  for (let i = 1; i <= k; i++) {
    await until(() => w.snap().status === "CanLoadMore" && w.snap().results.length >= i * n);
    if (i < k) h.loadMore(n);
  }
  await tick(5);
}

describe("watchPaginatedQuery: fixed page boundaries", () => {
  it("pins each page after its first value without downloading it again", async () => {
    const { server, client, ref, add } = setup();
    for (let i = 0; i < 30; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
    const w = watch(h);
    await loadPages(h, w, 3, 5);
    const ws = server.open(SHARD)[0]!;
    // 3 unpinned loads (full) + 3 pins answered `unchanged`.
    expect(fullSnaps(ws)).toBe(3);
    expect(ws.received.filter((m) => m !== "pong" && m.t === "snap" && (m as { unchanged?: boolean }).unchanged).length).toBe(3);
    expect(server.subscriptionCount(SHARD)).toBe(3);
    expect(w.ns()).toEqual(Array.from({ length: 15 }, (_, i) => 29 - i));
    w.off();
    client.close();
  });

  it("a new item on top changes the first page only: no subscription, no snapshot, the list never shrinks", async () => {
    const { server, client, ref, add, ordered } = setup();
    for (let i = 0; i < 40; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
    const w = watch(h);
    await loadPages(h, w, 4, 5);
    const ws = server.open(SHARD)[0]!;
    const subs0 = frames(ws, "sub");
    const unsubs0 = frames(ws, "unsub");
    const snaps0 = fullSnaps(ws);
    w.seen.length = 0;
    for (let k = 0; k < 3; k++) add(100 + k);
    await until(() => w.ns()[0] === 102);
    await tick(5);
    expect(frames(ws, "sub") - subs0).toBe(0);
    expect(frames(ws, "unsub") - unsubs0).toBe(0);
    expect(fullSnaps(ws) - snaps0).toBe(0);
    expect(Math.min(...w.seen.map((s) => s.results.length))).toBeGreaterThanOrEqual(20);
    expect(w.ns().length).toBe(23);
    expectPrefix(w.ns(), ordered());
    w.off();
    client.close();
  });

  it("inserts and removals in the middle land in their page, in order", async () => {
    const { server, client, ref, add, remove, ordered, truth } = setup();
    for (let i = 0; i < 40; i++) add(i * 10);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
    const w = watch(h);
    await loadPages(h, w, 3, 5);
    const ws = server.open(SHARD)[0]!;
    const subs0 = frames(ws, "sub");
    add(325); // page 2 (330..290)
    await until(() => w.ns().includes(325));
    const victim = [...truth.values()].find((d) => d.n === 360)!;
    remove(victim._id); // page 1
    await until(() => !w.ns().includes(360));
    await tick(5);
    expect(frames(ws, "sub") - subs0).toBe(0);
    expect(w.ns().length).toBe(15);
    expectPrefix(w.ns(), ordered());
    w.off();
    client.close();
  });

  it("`results` is read-only in development: turned around in place it throws, a copy does not, and later lists are right", async () => {
    const { client, ref, add, remove, ordered } = setup();
    const made = Array.from({ length: 12 }, (_, i) => add(i));
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
    const w = watch(h);
    const check = (n: number) => {
      const { results } = w.snap();
      expect(() => results.reverse()).toThrow(/read only property/);
      expect(() => results.push(results[0]!)).toThrow(/not extensible/);
      expect([...results].reverse().map((d) => d.n)).toEqual(ordered().slice(0, n).reverse());
      expectPrefix(w.ns(), ordered());
      expect(w.ns()).toHaveLength(n);
    };
    await loadPages(h, w, 1, 5);
    check(5);
    // The next page.
    h.loadMore(5);
    await until(() => w.ns().length === 10);
    check(10);
    // A change to the first page, then to the second.
    add(100);
    await until(() => w.ns()[0] === 100);
    check(11);
    remove(made[4]!);
    await until(() => !w.ns().includes(4));
    check(10);
    w.off();
    client.close();
  });

  it("splits a page past twice its size, keeping it shown until both halves arrive", async () => {
    const { server, client, ref, add, ordered } = setup();
    for (let i = 0; i < 20; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 4 });
    const w = watch(h);
    await loadPages(h, w, 2, 4);
    w.seen.length = 0;
    for (let k = 0; k < 6; k++) add(100 + k);
    await until(() => w.ns().length === 14);
    await tick(10);
    // The first page (4 + 6 = 10 rows > 8) became two pinned pages: 3 subscriptions in all.
    expect(server.subscriptionCount(SHARD)).toBe(3);
    expectPrefix(w.ns(), ordered());
    // Never shorter than before, never a duplicate.
    for (const s of w.seen) {
      expect(s.results.length).toBeGreaterThanOrEqual(8);
      expect(new Set(s.results.map((d) => d._id)).size).toBe(s.results.length);
    }
    // Later changes still land in one page each.
    const ws = server.open(SHARD)[0]!;
    const subs0 = frames(ws, "sub");
    add(200);
    await until(() => w.ns()[0] === 200);
    await tick(5);
    expect(frames(ws, "sub") - subs0).toBe(0);
    expectPrefix(w.ns(), ordered());
    w.off();
    client.close();
  });

  it("a pinned page the server ends early (its rows grew past the read budget) goes on from its cursor: no error, no gap, no duplicate", async () => {
    const { client, ref, add, ordered } = setup({ cap: 6 });
    for (let i = 0; i < 20; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 4 });
    const w = watch(h);
    await loadPages(h, w, 2, 4);
    w.seen.length = 0;
    // Page 1 grows to 7 rows: under a split (8), past what one run may read (6).
    for (let k = 0; k < 3; k++) add(100 + k);
    await until(() => w.ns()[0] === 102);
    await tick(10);
    for (const s of w.seen) {
      expect(s.error).toBeUndefined();
      expect(new Set(s.results.map((d) => d._id)).size).toBe(s.results.length);
    }
    expect(w.snap().error).toBeUndefined();
    expect(w.ns().length).toBeGreaterThanOrEqual(8);
    expectPrefix(w.ns(), ordered());
    // Loading on reaches every row once.
    for (let i = 0; i < 10 && w.snap().status !== "Exhausted"; i++) {
      await until(() => w.snap().status === "CanLoadMore" || w.snap().status === "Exhausted");
      h.loadMore(4);
      await tick(5);
    }
    await until(() => w.snap().status === "Exhausted");
    expect(w.ns()).toEqual(ordered());
    w.off();
    client.close();
  });

  it("merges a page that became empty into its neighbour", async () => {
    const { server, client, ref, add, remove, ordered, truth } = setup();
    for (let i = 0; i < 16; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
    const w = watch(h);
    await loadPages(h, w, 3, 5);
    expect(server.subscriptionCount(SHARD)).toBe(3);
    // Empty the middle page (10..6).
    for (const d of [...truth.values()].filter((d) => d.n >= 6 && d.n <= 10)) remove(d._id);
    await until(() => server.subscriptionCount(SHARD) === 2);
    await tick(5);
    expect(w.ns()).toEqual(ordered().slice(0, 10));
    // A new row in the merged range shows up.
    add(8);
    await until(() => w.ns().includes(8));
    expectPrefix(w.ns(), ordered());
    w.off();
    client.close();
  });

  it("loadMore while the list is changing", async () => {
    const { client, ref, add, ordered } = setup();
    for (let i = 0; i < 30; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
    const w = watch(h);
    await loadPages(h, w, 1, 5);
    h.loadMore(5);
    add(100);
    add(2.5);
    h.loadMore(5); // ignored: the second page is still loading
    await until(() => w.snap().status === "CanLoadMore" && w.ns().length === 11);
    expectPrefix(w.ns(), ordered());
    h.loadMore(5);
    add(200);
    await until(() => w.snap().status === "CanLoadMore" && w.ns().length === 17);
    expectPrefix(w.ns(), ordered());
    w.off();
    client.close();
  });

  it("other args are another paginator; the last page reports Exhausted and grows at the end", async () => {
    const { client, ref, add, ordered } = setup();
    for (let i = 0; i < 6; i++) add(i, "a");
    for (let i = 0; i < 3; i++) add(i, "b");
    const ha = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 4 });
    const hb = watchPaginatedQuery<Item>(client, ref, { list: "b" }, { initialNumItems: 4 });
    const wa = watch(ha);
    const wb = watch(hb);
    await until(() => wa.snap().status === "CanLoadMore" && wb.snap().status === "Exhausted");
    expect(wb.ns()).toEqual([2, 1, 0]);
    ha.loadMore(4);
    await until(() => wa.snap().status === "Exhausted");
    expect(wa.ns()).toEqual(ordered("a"));
    add(-1, "a");
    await until(() => wa.ns().includes(-1));
    expect(wa.snap().status).toBe("Exhausted");
    expect(wa.ns()).toEqual(ordered("a"));
    wa.off();
    wb.off();
    client.close();
  });

  it("without feature ident the pins still work (full snapshots instead of unchanged)", async () => {
    const { server, client, ref, add, ordered } = setup({ ident: false });
    for (let i = 0; i < 12; i++) add(i);
    const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 4 });
    const w = watch(h);
    await loadPages(h, w, 2, 4);
    add(50);
    await until(() => w.ns()[0] === 50);
    expect(server.subscriptionCount(SHARD)).toBe(2);
    expectPrefix(w.ns(), ordered());
    w.off();
    client.close();
  });

  it("fuzz: random inserts, removals and loadMore keep the rows a gap-free, duplicate-free prefix", async () => {
    for (const seed of [1, 2, 3, 4]) {
      let x = seed * 7919;
      const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
      const { client, ref, add, remove, ordered, truth } = setup();
      for (let i = 0; i < 25; i++) add(Math.floor(rnd() * 1000));
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 3 });
      const w = watch(h);
      await until(() => w.snap().status !== "LoadingFirstPage");
      for (let step = 0; step < 60; step++) {
        const r = rnd();
        if (r < 0.45) add(Math.floor(rnd() * 1200));
        else if (r < 0.75 && truth.size) {
          const ids = [...truth.keys()];
          remove(ids[Math.floor(rnd() * ids.length)]!);
        } else h.loadMore(1 + Math.floor(rnd() * 4));
        if (rnd() < 0.5) await tick();
        for (const s of w.seen) expect(new Set(s.results.map((d) => d._id)).size).toBe(s.results.length);
        w.seen.length = 0;
      }
      // Settled: what is shown is exactly the newest rows of the list, down to where the loaded pages end.
      await tick(20);
      await until(() => !w.snap().isLoading);
      await tick(20);
      expectPrefix(w.ns(), ordered());
      if (w.snap().status === "Exhausted") expect(w.ns()).toEqual(ordered());
      w.off();
      client.close();
    }
  });

  // The server tells a cursor of `ctx.db.paginate` from one of `mergeStreams` by its tag, and nothing else of it: a deploy
  // that moves a query from one to the other refuses the cursors its lists hold (as does one it cannot decode).
  describe("a cursor the server refuses (the query now pages in another way)", () => {
    /** The cursors carry `kind`'s tag, and one of another kind is refused. `deploy` changes it. */
    function versioned(opts: { always?: boolean; client?: Partial<EmberClientOptions> } = {}) {
      const { server, client, ref, add, remove } = setup({ client: opts.client });
      let kind = "k";
      const inner = server.queries["items:page"]!;
      server.queries["items:page"] = ((db: FakeDb, { list, paginationOpts: o }: Parameters<typeof paginate>[1]) => {
        const read = (c: string | null | undefined) => {
          if (typeof c !== "string") return c;
          if (opts.always || !c.startsWith(`${kind}:`)) throw new FakeFunctionError("InvalidCursor", "Invalid pagination cursor");
          return c.slice(2);
        };
        const r = inner(db, { list, paginationOpts: { ...o, cursor: read(o.cursor) ?? null, ...(o.endCursor ? { endCursor: read(o.endCursor) } : {}) } }, {} as never) as { continueCursor: string };
        return { ...r, continueCursor: `${kind}:${r.continueCursor}` };
      }) as never;
      const deploy = (to = kind === "k" ? "m" : "k") => void (kind = to);
      /** A deploy that changes no row: the sockets drop, and every query asks to resume from what it holds. */
      const redeploy = () => (deploy(), server.dropAll());
      return { server, client, ref, add, remove, deploy, redeploy };
    }
    const newest = (n: number, count: number) => Array.from({ length: count }, (_, i) => n - i);

    it("the list starts over from its first page, with initialNumItems, and no error is shown", async () => {
      const { server, client, ref, add, deploy } = versioned();
      for (let i = 0; i < 30; i++) add(i);
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const w = watch(h);
      await loadPages(h, w, 2, 5);
      for (const n of [30, 31]) {
        deploy();
        add(n);
        await until(() => w.ns()[0] === n && w.snap().status === "CanLoadMore");
        await tick(20);
        expect(w.ns()).toEqual(Array.from({ length: 5 }, (_, i) => n - i));
        expect(server.subscriptionCount(SHARD)).toBe(1);
        h.loadMore(5);
        await until(() => w.ns().length === 10);
        await tick(5);
      }
      expect(w.seen.filter((s) => s.error)).toEqual([]);
      w.off();
      client.close();
    });

    it("one refused again after that is an error, not another start over", async () => {
      const { server, client, ref, add } = versioned({ always: true });
      for (let i = 0; i < 30; i++) add(i);
      const w = watch(watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 }));
      await until(() => w.snap().error?.code === "InvalidCursor");
      const n = () => server.open(SHARD)[0]!.sent.length;
      const sent = n();
      await tick(30);
      expect(n()).toBe(sent);
      w.off();
      client.close();
    });

    // A query that lists one range and then another, with the first one's cursor: one page of the list can never be read. As the
    // end of the page before it (`endCursor`) the cursor is good, or it is refused there too.
    it.each([
      { pages: 1, as: "a start" },
      { pages: 3, as: "a start" },
      { pages: 1, as: "a start and an end" },
      { pages: 3, as: "a start and an end" },
    ])("a page that is always refused after $pages (as $as), in a list that loads more by itself: an error, not a loop", async ({ pages, as }) => {
      const { server, client, ref, add } = versioned();
      for (let i = 0; i < 30; i++) add(i);
      let runs = 0;
      const inner = server.queries["items:page"]!;
      server.queries["items:page"] = ((db: FakeDb, a: Parameters<typeof paginate>[1], ctx: never) => {
        runs++;
        // (The cursor after `pages` pages of 5, of the rows 29, 28, ...)
        const bad = (c: string | null | undefined) => typeof c === "string" && c.startsWith(`k:c${30 - pages * 5}|`);
        if (bad(a.paginationOpts.cursor) || (as !== "a start" && bad(a.paginationOpts.endCursor))) throw new FakeFunctionError("InvalidCursor", "Invalid pagination cursor");
        return inner(db, a as never, ctx);
      }) as never;
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const more = () => void (h.getSnapshot().status === "CanLoadMore" && !h.getSnapshot().error && h.loadMore(5));
      const off = h.subscribe(() => queueMicrotask(more));
      await until(() => h.getSnapshot().error?.code === "InvalidCursor");
      await tick(30);
      const was = runs;
      // Each page is run twice at most (as it loads and pinned), in each of the two rounds.
      expect(was).toBeLessThanOrEqual(4 * (pages + 1));
      await tick(100);
      expect([runs, h.getSnapshot().error?.code]).toEqual([was, "InvalidCursor"]);
      off();
      client.close();
    });

    // What the client still holds of the first page has a cursor of the old kind, and its rows did not change: the server
    // would answer `unchanged`, and the list would be refused again.
    it.each([
      ["nothing kept", () => ({})],
      ["snapshotCache", () => ({ snapshotCache: memorySnapshotCache() })],
      ["unsubscribeGraceMs", () => ({ unsubscribeGraceMs: 60_000 })],
    ] as const)("no row changed, %s: the first page is run again, not resumed", async (_, options) => {
      const { client, ref, add, redeploy } = versioned({ client: options() });
      for (let i = 0; i < 30; i++) add(i);
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const w = watch(h);
      // Deployed, rolled back, deployed again: a cursor refused once is not refused for good.
      for (let round = 0; round < 4; round++) {
        await loadPages(h, w, 2, 5);
        expect(w.ns()).toEqual(newest(29, 10));
        w.seen.length = 0;
        redeploy();
        await until(() => w.seen.some((s) => s.results.length < 10) && w.snap().status === "CanLoadMore");
        await tick(20);
        expect(w.ns()).toEqual(newest(29, 5));
        expect(w.seen.filter((s) => s.error)).toEqual([]);
      }
      w.off();
      client.close();
    });

    it("deployed, rolled back, deployed again, with no row changed and no loadMore: no error", async () => {
      const { server, client, ref, add, redeploy } = versioned();
      for (let i = 0; i < 30; i++) add(i);
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const w = watch(h);
      await loadPages(h, w, 2, 5);
      for (let round = 0; round < 4; round++) {
        const socket = server.history.length;
        redeploy();
        await until(() => server.history.length > socket && w.snap().status === "CanLoadMore" && server.subscriptionCount(SHARD) === 1);
        await tick(20);
        expect(w.ns()).toEqual(newest(29, 5));
      }
      expect(w.seen.filter((s) => s.error)).toEqual([]);
      w.off();
      client.close();
    });

    it("the answer the shard was still sending for the shared first page is not taken for the new one", async () => {
      const { server, client, ref, add, deploy } = versioned();
      for (let i = 0; i < 30; i++) add(i);
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const w = watch(h);
      const other = client.watchQuery(ref, { list: "a", paginationOpts: { numItems: 5, cursor: null } });
      const off = other.subscribe(() => {});
      await loadPages(h, w, 2, 5);
      const first = () => server.open(SHARD)[0]!.sent.filter((m) => m !== "ping" && m.t === "sub" && (m.args as { paginationOpts?: { cursor?: unknown; endCursor?: unknown } }).paginationOpts?.cursor === null && !(m.args as { paginationOpts: { endCursor?: unknown } }).paginationOpts.endCursor);
      const before = new Set(first().map((m) => (m as { qid: unknown }).qid));
      deploy();
      add(30);
      await until(() => w.ns()[0] === 30 && w.snap().status === "CanLoadMore");
      expect(first().slice(before.size).map((m) => before.has((m as { qid: unknown }).qid))).toEqual([false]);
      off();
      w.off();
      client.close();
    });

    it("the first page is shown elsewhere too: both get the one the server ran again", async () => {
      const { server, client, ref, add, redeploy } = versioned();
      for (let i = 0; i < 30; i++) add(i);
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const w = watch(h);
      const other = client.watchQuery(ref, { list: "a", paginationOpts: { numItems: 5, cursor: null } });
      const off = other.subscribe(() => {});
      await loadPages(h, w, 2, 5);
      redeploy();
      await until(() => w.ns().length === 5 && w.snap().status === "CanLoadMore");
      h.loadMore(5);
      await until(() => w.ns().length === 10);
      expect(w.ns()).toEqual(newest(29, 10));
      expect(w.seen.filter((s) => s.error)).toEqual([]);
      expect((other.getSnapshot().value as { continueCursor: string }).continueCursor).toMatch(/^m:/);
      await tick(5);
      expect(server.subscriptionCount(SHARD)).toBe(3);
      off();
      w.off();
      client.close();
    });

    // Only what is on its way in is refused: the pages shown are not run again.
    it.each([
      ["a split's probe", "split", 1],
      ["a split's halves", "split", 2],
      ["a merge", "merge", 1],
    ] as const)("refused on %s alone: the list starts over", async (_, change, nth) => {
      const { server, client, ref, add, remove, deploy } = versioned();
      const ids = Array.from({ length: 30 }, (_, i) => add(i * 10));
      const h = watchPaginatedQuery<Item>(client, ref, { list: "a" }, { initialNumItems: 5 });
      const w = watch(h);
      await loadPages(h, w, 2, 5);
      const ws = server.open(SHARD)[0]!;
      const read = ws.send.bind(ws);
      let subs = 0;
      let deployed = 0;
      ws.send = (data) => {
        // The deploy lands right before the `nth` frame of the change is read.
        if (typeof data === "string" && data.includes('"sub"') && ++subs === nth) deployed++, deploy();
        read(data);
      };
      // The second page grows past twice its size, or is left empty.
      if (change === "split") for (let i = 1; i <= 6; i++) add(200 + i);
      else for (const id of ids.slice(20, 25)) remove(id);
      await until(() => deployed === 1);
      await until(() => w.snap().status === "CanLoadMore" && w.ns().length === 5);
      await tick(20);
      expect(w.seen.filter((s) => s.error)).toEqual([]);
      expect(w.ns()).toEqual([290, 280, 270, 260, 250]);
      expect(server.subscriptionCount(SHARD)).toBe(1);
      h.loadMore(5);
      await until(() => w.ns().length === 10);
      w.off();
      client.close();
    });
  });
});
