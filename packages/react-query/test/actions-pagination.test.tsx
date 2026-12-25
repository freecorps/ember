// emberAction (useMutation over an action) and emberPaginatedQuery (useInfiniteQuery over Ember's cursors), with the
// shard routing of the reference (fromArg / fromAuth) preserved.
import { QueryClient, QueryClientProvider, useInfiniteQuery, useMutation, type InfiniteData, type UseInfiniteQueryResult } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { EmberClient, FUNCTION_SHARD, anyApi, makeFunctionReference, type EmberErrorOf, type FunctionReference } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { EmberQueryClient, emberAction, emberPaginatedQuery, emberQueryKeyHashFn } from "../src/index.ts";

type Note = { _id: string; n: number };
type Page<T> = { page: T[]; isDone: boolean; continueCursor: string };
type TooLong = { readonly code: "TooLong"; readonly data: { max: number } };
const api = anyApi as unknown as {
  notes: { feed: FunctionReference<"query", "public", { tag: string; paginationOpts: { numItems: number; cursor: string | null } }, Page<Note>> };
  ai: { shout: FunctionReference<"action", "public", { text: string }, string, TooLong> };
};
const routed = <F,>(name: string, spec: { kind: string; fromArg?: string; fromClaim?: string }): F => {
  const ref = makeFunctionReference(name) as unknown as Record<symbol, unknown>;
  ref[FUNCTION_SHARD] = spec;
  return ref as unknown as F;
};
const feedByOrg = routed<FunctionReference<"query", "public", { orgId: string; paginationOpts: { numItems: number; cursor: string | null } }, Page<Note>>>("notes:feedByOrg", { kind: "org", fromArg: "orgId" });
const feedByClaim = routed<FunctionReference<"query", "public", { paginationOpts: { numItems: number; cursor: string | null } }, Page<Note>>>("notes:feedByClaim", { kind: "org", fromClaim: "org" });
const shoutByOrg = routed<FunctionReference<"action", "public", { orgId: string; text: string }, string>>("ai:shoutByOrg", { kind: "org", fromArg: "orgId" });
const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;

/** What the server's cursors begin with: a deploy that changes the query's index changes it, and refuses the others. */
const index = { is: "", refusesAll: false, refuses: null as string | null, reads: 0 };

function setup(opts: { defaultShard?: string; auth?: () => string } = {}) {
  // Newest first, `cursor` = the last `n` of the previous page.
  const feed = (db: { where<T>(t: string, f: string, v: unknown): T[] }, tag: string, o: { numItems: number; cursor: string | null }) => {
    const all = db.where<Note>("notes", "tag", tag).sort((a, b) => b.n - a.n);
    index.reads++;
    if (o.cursor && (index.refusesAll || o.cursor === index.refuses || !o.cursor.startsWith(index.is))) throw new FakeFunctionError("InvalidCursor", "Invalid pagination cursor");
    const rest = o.cursor ? all.filter((d) => d.n < Number(o.cursor!.slice(index.is.length))) : all;
    const page = rest.slice(0, o.numItems);
    return { page, isDone: rest.length <= o.numItems, continueCursor: page.length ? index.is + String(page.at(-1)!.n) : (o.cursor ?? "") };
  };
  const server = new FakeEmberServer({
    verify: (token) => {
      const p = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string; org?: string };
      return { subject: p.sub, claims: { org: p.org } };
    },
    queries: {
      "notes:feed": (db, { tag, paginationOpts }) => feed(db, tag, paginationOpts),
      "notes:feedByOrg": (db, { paginationOpts }, ctx) => feed(db, ctx.shard, paginationOpts),
      "notes:feedByClaim": (db, { paginationOpts }, ctx) => feed(db, ctx.shard, paginationOpts),
    },
    mutations: { "notes:add": (db, { tag, n }) => db.insert("notes", { tag, n }) },
  });
  const actions: Array<{ fn: string; args: Record<string, unknown>; shard: string }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname !== "/api/action") return server.fetch(input, init);
    const body = JSON.parse(String(init?.body)) as { fn: string; args: Record<string, unknown>; shard: string };
    actions.push(body);
    const text = String(body.args.text);
    const json = text.length > 5 ? { ok: false, error: { code: "TooLong", message: "too long", data: { max: 5 }, kind: "app" } } : { ok: true, value: `${text.toUpperCase()}@${body.shard}` };
    return new Response(JSON.stringify(json), { status: json.ok ? 200 : 400, headers: { "content-type": "application/json" } });
  };
  const ember = new EmberClient({
    url: "https://ember.test",
    WebSocket: server.WebSocket,
    fetch,
    connectivity: null,
    heartbeat: false,
    ...(opts.defaultShard ? { defaultShard: opts.defaultShard } : { auth: opts.auth ?? (() => jwt({ sub: "ana", org: "beta" })) }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  new EmberQueryClient(ember).connect(queryClient);
  const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  return { server, ember, queryClient, wrap, actions };
}

afterEach(() => (cleanup(), Object.assign(index, { is: "", refusesAll: false, refuses: null })));

describe("emberAction", () => {
  it("useMutation over an action: typed data and errors; the shard of { shard }, else the reference's routing", async () => {
    const { ember, wrap, actions } = setup({ defaultShard: "org:acme" });
    let m!: ReturnType<typeof useMutation<string, EmberErrorOf<typeof api.ai.shout>, { text: string }>>;
    function App() {
      m = useMutation(emberAction(api.ai.shout));
      expectTypeOf(m.data).toEqualTypeOf<string | undefined>();
      return <div data-testid="m">{m.isPending ? "pending" : m.isError ? `error:${m.error.code}` : (m.data ?? "idle")}</div>;
    }
    wrap(<App />);
    await act(async () => void (await m.mutateAsync({ text: "hi" })));
    await waitFor(() => expect(screen.getByTestId("m").textContent).toBe("HI@org:acme"));
    await act(async () => void (await m.mutateAsync({ text: "toolong" }).catch(() => {})));
    await waitFor(() => expect(screen.getByTestId("m").textContent).toBe("error:TooLong"));
    const o = emberAction(api.ai.shout, { shard: "org:x" });
    expect(o.mutationKey).toEqual(["ember:action", "org:x", "ai:shout"]);
    let routedM!: ReturnType<typeof useMutation<string, unknown, { orgId: string; text: string }>>;
    function Routed() {
      routedM = useMutation(emberAction(shoutByOrg));
      return null;
    }
    wrap(<Routed />);
    await act(async () => void (await routedM.mutateAsync({ orgId: "zeta", text: "yo" })));
    expect(actions.map((a) => a.shard)).toEqual(["org:acme", "org:acme", "org:zeta"]);
    ember.close();
  });
});

describe("emberPaginatedQuery", () => {
  it("useInfiniteQuery: first page, fetchNextPage by continueCursor, hasNextPage from isDone; refetch sees new rows", async () => {
    const { server, ember, queryClient, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 5; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery(emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }));
      const items = q.data?.pages.flatMap((p) => p.page.map((d) => d.n)) ?? [];
      return <div data-testid="f">{q.status === "success" ? `${items.join(",")}${q.hasNextPage ? "+" : ""}` : q.status}</div>;
    }
    wrap(<Feed />);
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4+"));
    await act(async () => void (await q.fetchNextPage()));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4,3,2+"));
    await act(async () => void (await q.fetchNextPage()));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4,3,2,1"));
    expect(q.data!.pageParams).toEqual([null, "4", "2"]);
    server.mutateDirect("org:acme", "notes:add", { tag: "t", n: 6 });
    await act(async () => void (await q.refetch()));
    // Every loaded page is read again from its cursor: the new row is on page 1.
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("6,5,4,3,2,1"));
    const key = emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }).queryKey;
    expect(key).toEqual(["ember:paginated", null, "notes:feed", { tag: "t" }, 2]);
    expect(queryClient.getQueryData(key)).toBeDefined();
    expect(emberQueryKeyHashFn(["ember:paginated", null, "f", { b: 1n, a: 1 }, 2])).toBe(emberQueryKeyHashFn(["ember:paginated", null, "f", { a: 1, b: 1n }, 2]));
    ember.close();
  });

  it("a deploy that changes the index: the next page's cursor is refused, and the list is read again from its first page", async () => {
    const { server, ember, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 9; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery(emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }));
      return <div data-testid="f">{`${q.status}:${q.data?.pages.flatMap((p) => p.page.map((d) => d.n)).join(",") ?? ""}`}</div>;
    }
    wrap(<Feed />);
    const shows = (text: string) => waitFor(() => expect(screen.getByTestId("f").textContent).toBe(text));
    const more = () => act(async () => void (await q.fetchNextPage()));
    await shows("success:9,8");
    await more();
    await shows("success:9,8,7,6");
    for (const is of ["A", "B"]) {
      index.is = is;
      await more();
      await waitFor(() => expect(q.data!.pageParams).toEqual([null, `${is}8`]));
      await shows("success:9,8,7,6");
    }
    await more();
    await shows("success:9,8,7,6,5,4");
    // A server that refuses every cursor: an error after one more read, and the app can ask again.
    index.refusesAll = true;
    await more();
    await waitFor(() => expect([q.status, (q.error as { code?: string } | null)?.code, q.fetchStatus]).toEqual(["error", "InvalidCursor", "idle"]));
    const before = index.reads;
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect([index.reads, q.fetchStatus]).toEqual([before, "idle"]);
    index.refusesAll = false;
    await act(async () => void (await q.refetch()));
    await shows("success:9,8,7,6,5,4");
    ember.close();
  });

  it.each([{ loads: "when asked" }, { loads: "whenever there is more" }])("a server that refuses every cursor is an error with one page loaded, and more is loaded $loads", async ({ loads }) => {
    const { server, ember, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 9; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery({ ...emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }), notifyOnChangeProps: "all" });
      const next = loads !== "when asked" && q.hasNextPage && !q.isFetching && !q.isError;
      useEffect(() => {
        if (next) void q.fetchNextPage();
      });
      return null;
    }
    index.refusesAll = true;
    try {
      const before = index.reads;
      wrap(<Feed />);
      await waitFor(() => expect(q.data?.pages.length).toBe(1));
      const more = () => act(async () => void (await q.fetchNextPage()));
      const refused = () => waitFor(() => expect([q.status, (q.error as { code?: string } | null)?.code, q.fetchStatus]).toEqual(["error", "InvalidCursor", "idle"]));
      if (loads === "when asked") for (let i = 0; i < 2; i++) await more();
      await refused();
      // Page 1, refused, page 1 again, refused.
      expect(index.reads - before).toBe(4);
      await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
      expect(index.reads - before).toBe(4);
      // The server is well again, with cursors of its own: asked for more, the list goes on, though the cursor held is refused.
      index.refusesAll = false;
      index.is = "C";
      await more();
      await waitFor(() => expect(q.status).toBe("success"));
      if (loads === "when asked") await more();
      await waitFor(() => expect(q.data!.pageParams.slice(0, 2)).toEqual([null, "C8"]));
    } finally {
      index.refusesAll = false;
      index.is = "";
      ember.close();
    }
  });

  it("with maxPages, a list whose first page is gone starts over when its cursors are refused", async () => {
    const { server, ember, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 9; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery({ ...emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }), maxPages: 2, notifyOnChangeProps: "all" });
      return null;
    }
    wrap(<Feed />);
    const params = (...want: Array<string | null>) => waitFor(() => expect([q.status, q.fetchStatus, q.data?.pageParams]).toEqual(["success", "idle", want]));
    try {
      await params(null);
      const more = () => act(async () => void (await q.fetchNextPage()));
      await more();
      await more();
      await params("8", "6");
      index.is = "D";
      await more();
      await params(null);
      await more();
      await more();
      await params("D8", "D6");
      // The same when it is only read again.
      index.is = "E";
      await act(async () => void (await q.refetch()));
      await params(null);
    } finally {
      index.is = "";
      ember.close();
    }
  });

  // A query that lists one range and then another, with the first one's cursor: one page of the list can never be read.
  it.each([
    { pages: 1, refuses: "8" },
    { pages: 3, refuses: "4" },
    { pages: 3, refuses: "4", maxPages: 2 },
    { pages: 3, refuses: "4", maxPages: 1 },
  ])("a page that is always refused after $pages, in a list that loads more by itself (maxPages: $maxPages): an error, not a loop", async ({ pages, refuses, maxPages }) => {
    const { server, ember, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 9; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery({ ...emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }), ...(maxPages ? { maxPages } : {}), notifyOnChangeProps: "all" });
      const next = q.hasNextPage && !q.isFetching && !q.isError;
      useEffect(() => {
        if (next) void q.fetchNextPage();
      });
      return null;
    }
    index.refuses = refuses;
    const before = index.reads;
    wrap(<Feed />);
    await waitFor(() => expect([q.status, (q.error as { code?: string } | null)?.code, q.fetchStatus]).toEqual(["error", "InvalidCursor", "idle"]));
    const reads = index.reads - before;
    expect(reads).toBe(2 * (pages + 1));
    expect(q.data?.pageParams.length).toBe(Math.min(pages, maxPages ?? pages));
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(index.reads - before).toBe(reads);
    // Fixed on the server: asked for more, the list goes on to its end.
    index.refuses = null;
    await act(async () => void (await q.fetchNextPage()));
    await waitFor(() => expect([q.status, q.hasNextPage, q.fetchStatus]).toEqual(["success", false, "idle"]));
    ember.close();
  });

  it("a cursor refused once is not refused for good: deployed, rolled back, deployed again", async () => {
    const { server, ember, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 9; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery({ ...emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }), notifyOnChangeProps: "all" });
      return null;
    }
    wrap(<Feed />);
    const params = (...want: Array<string | null>) => waitFor(() => expect([q.status, q.fetchStatus, q.data?.pageParams]).toEqual(["success", "idle", want]));
    const more = () => act(async () => void (await q.fetchNextPage()));
    await params(null);
    await more();
    await params(null, "8");
    for (let round = 0; round < 3; round++) {
      index.is = "B";
      await more();
      await params(null, "B8");
      // Rolled back, and read again from the first page (the window got the focus): no cursor is refused.
      index.is = "";
      await act(async () => void (await q.refetch()));
      await params(null, "8");
    }
    ember.close();
  });

  it("with maxPages, a cursor refused once and answered since may be refused again", async () => {
    const { server, ember, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 15; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    function Feed() {
      q = useInfiniteQuery({ ...emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }), maxPages: 2, notifyOnChangeProps: "all" });
      return null;
    }
    wrap(<Feed />);
    const params = (...want: Array<string | null>) => waitFor(() => expect([q.status, q.fetchStatus, q.data?.pageParams]).toEqual(["success", "idle", want]));
    const more = () => act(async () => void (await q.fetchNextPage()));
    await params(null);
    for (let i = 0; i < 2; i++) await more();
    await params("14", "12");
    // Refused by one version of a deploy still going out, then answered: the list goes on past it.
    index.refuses = "10";
    await more();
    await params(null);
    index.refuses = null;
    for (let i = 0; i < 3; i++) await more();
    await params("12", "10");
    index.refuses = "10";
    await act(async () => void (await q.refetch()));
    await params(null);
    ember.close();
  });

  it("with maxPages and nobody showing it, a refused list keeps its rows and gives the server's error", async () => {
    const { server, ember, queryClient, wrap } = setup({ defaultShard: "org:acme" });
    for (let n = 1; n <= 9; n++) server.mutateDirect("org:acme", "notes:add", { tag: "t", n });
    const options = { ...emberPaginatedQuery(api.notes.feed, { tag: "t" }, { numItems: 2 }), maxPages: 2 };
    const params = () => (queryClient.getQueryData(options.queryKey) as InfiniteData<unknown, string | null> | undefined)?.pageParams;
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    let enabled = true;
    function Feed() {
      q = useInfiniteQuery({ ...options, enabled, notifyOnChangeProps: "all" });
      return null;
    }
    const view = wrap(<Feed />);
    await waitFor(() => expect(q.status).toBe("success"));
    for (let i = 0; i < 2; i++) await act(async () => void (await q.fetchNextPage()));
    expect(params()).toEqual(["8", "6"]);
    view.unmount();
    index.is = "D";
    // A route's loader.
    await expect(queryClient.fetchInfiniteQuery(options)).rejects.toMatchObject({ code: "InvalidCursor" });
    expect(params()).toEqual(["8", "6"]);
    enabled = false;
    const disabled = wrap(<Feed />);
    await act(async () => void (await q.fetchNextPage()));
    expect([(q.error as { code?: string } | null)?.code, params()]).toEqual(["InvalidCursor", ["8", "6"]]);
    disabled.unmount();
    // Shown again: it starts over.
    enabled = true;
    wrap(<Feed />);
    await waitFor(() => expect([q.status, q.fetchStatus, params()]).toEqual(["success", "idle", [null]]));
    ember.close();
  });

  it("keeps the reference's routing: fromArg and fromAuth pages come from the shard they name", async () => {
    const { server, ember, wrap } = setup();
    for (let n = 1; n <= 3; n++) server.mutateDirect("org:zeta", "notes:add", { tag: "org:zeta", n });
    for (let n = 1; n <= 3; n++) server.mutateDirect("org:beta", "notes:add", { tag: "org:beta", n: n * 10 });
    function Both() {
      const a = useInfiniteQuery(emberPaginatedQuery(feedByOrg, { orgId: "zeta" }, { numItems: 2 }));
      const b = useInfiniteQuery(emberPaginatedQuery(feedByClaim, {}, { numItems: 2 }));
      const show = (x: typeof a) => (x.status === "success" ? x.data.pages.flatMap((p) => p.page.map((d) => d.n)).join(",") : x.status);
      return <div data-testid="b">{`${show(a)}|${show(b)}`}</div>;
    }
    wrap(<Both />);
    await waitFor(() => expect(screen.getByTestId("b").textContent).toBe("3,2|30,20"));
    ember.close();
  });

  it("an account switch resets the pages: none of the previous identity's is shown or extended with its cursor", async () => {
    const { server, ember, queryClient, wrap } = setup();
    for (let n = 1; n <= 5; n++) server.mutateDirect("org:beta", "notes:add", { tag: "org:beta", n });
    for (let n = 1; n <= 3; n++) server.mutateDirect("org:gamma", "notes:add", { tag: "org:gamma", n: n * 100 });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    const shown: string[] = [];
    function Feed() {
      q = useInfiniteQuery(emberPaginatedQuery(feedByClaim, {}, { numItems: 2 }));
      const text = q.status === "success" ? q.data.pages.flatMap((p) => p.page.map((d) => d.n)).join(",") : q.status;
      shown.push(text);
      return <div data-testid="f">{text}</div>;
    }
    const view = wrap(<Feed />);
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4"));
    await act(async () => void (await q.fetchNextPage()));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4,3,2"));
    shown.length = 0;
    // Bob (org gamma) on the same QueryClient: the observed feed starts again from page 1, as Bob.
    await act(async () => ember.setAuth(() => jwt({ sub: "bob", org: "gamma" })));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("300,200"));
    expect(shown.filter((t) => /\b[1-5]\b/.test(t))).toEqual([]);
    expect(q.data!.pageParams).toEqual([null]);
    // Unobserved: the pages are dropped (nobody's to show).
    view.unmount();
    const key = emberPaginatedQuery(feedByClaim, {}, { numItems: 2 }).queryKey;
    expect(queryClient.getQueryData(key)).toBeDefined();
    await act(async () => ember.setAuth(() => jwt({ sub: "ana", org: "beta" })));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    ember.close();
  });

  it("a fromAuth claim moving to another shard (same user, active org switched) resets the pages; a renewal keeps them", async () => {
    let token = jwt({ sub: "ana", org: "beta" });
    const { server, ember, queryClient, wrap } = setup({ auth: () => token });
    for (let n = 1; n <= 5; n++) server.mutateDirect("org:beta", "notes:add", { tag: "org:beta", n });
    for (let n = 1; n <= 3; n++) server.mutateDirect("org:gamma", "notes:add", { tag: "org:gamma", n: n * 100 });
    let q!: UseInfiniteQueryResult<InfiniteData<Page<Note>, string | null>, unknown>;
    const shown: string[] = [];
    function Feed() {
      q = useInfiniteQuery(emberPaginatedQuery(feedByClaim, {}, { numItems: 2 }));
      const text = q.status === "success" ? q.data.pages.flatMap((p) => p.page.map((d) => d.n)).join(",") : q.status;
      shown.push(text);
      return <div data-testid="f">{text}</div>;
    }
    const view = wrap(<Feed />);
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4"));
    await act(async () => void (await q.fetchNextPage()));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("5,4,3,2"));
    const refetchToken = () => (ember as unknown as { fetchToken(): Promise<string | null> }).fetchToken();
    // A renewed token, same claim: the pages stay (no refetch from page 1).
    token = jwt({ sub: "ana", org: "beta", exp: 4_000_000_000 });
    await act(async () => void (await refetchToken()));
    expect(q.data!.pageParams).toEqual([null, "4"]);
    shown.length = 0;
    // Same user, active org gamma: beta's pages are not shown nor extended with beta's cursor on gamma's shard.
    token = jwt({ sub: "ana", org: "gamma" });
    await act(async () => void (await refetchToken()));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("300,200"));
    expect(shown.filter((t) => /\b[1-5]\b/.test(t))).toEqual([]);
    expect(q.data!.pageParams).toEqual([null]);
    await act(async () => void (await q.fetchNextPage()));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("300,200,100"));
    // Unobserved: dropped when the claim moves again.
    view.unmount();
    const key = emberPaginatedQuery(feedByClaim, {}, { numItems: 2 }).queryKey;
    expect(queryClient.getQueryData(key)).toBeDefined();
    token = jwt({ sub: "ana", org: "beta" });
    await act(async () => void (await refetchToken()));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    ember.close();
  });

  it("'skip' disables it", async () => {
    const { ember, wrap } = setup({ defaultShard: "org:acme" });
    function Skipped() {
      const q = useInfiniteQuery(emberPaginatedQuery(api.notes.feed, "skip", { numItems: 2 }));
      return <div data-testid="s">{q.fetchStatus}</div>;
    }
    wrap(<Skipped />);
    expect(screen.getByTestId("s").textContent).toBe("idle");
    ember.close();
  });
});
