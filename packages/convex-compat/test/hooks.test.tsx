// The hooks over Ember's fake server: what a component sees, from the first render to a new value, an error, a skip and
// another set of arguments. (Convex's own tests of the hooks are in ./convex.)
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { useMutation as useEmberMutation, useQuery as useEmberQuery } from "@freecorps/ember-react";
import { FakeFunctionError } from "@freecorps/ember-client/testing";
import { ConvexError } from "../src/values.ts";
import {
  insertAtBottomIfLoaded,
  insertAtPosition,
  insertAtTop,
  optimisticallyUpdateValueInPaginatedQuery,
  useAction,
  useConvex,
  useConvexConnectionState,
  useMutation,
  usePaginatedQuery,
  useQueries,
  useQuery,
  useQuery_experimental,
  type ConnectionState,
  type RequestForQueries,
} from "../src/react.ts";
import type { OptimisticLocalStore } from "../src/browser.ts";
import { api, HOME, makeClient, makeServer, tick, until, type Row } from "./helpers.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const add = (s: ReturnType<typeof makeServer>, list: string, ...ns: number[]) => act(async () => ns.forEach((n) => s.mutateDirect(HOME, "items:add", { list, n })));
const ns = (rows: Row[] | undefined) => rows?.map((r) => r.n);

describe("useQuery", () => {
  test("loading, the value, the next one; `skip`; other arguments", async () => {
    const s = makeServer();
    const { wrapper } = makeClient(s);
    const { result, rerender } = renderHook(({ list }) => useQuery(api.list, list === null ? "skip" : { list }), { wrapper, initialProps: { list: null as string | null } });
    expect(result.current).toBe(undefined);
    await tick(20);
    expect(s.history).toHaveLength(0);
    rerender({ list: "a" });
    expect(result.current).toBe(undefined);
    await until(() => result.current);
    expect(result.current).toEqual([]);
    await add(s, "a", 1);
    await until(() => result.current?.length);
    expect(ns(result.current)).toEqual([1]);
    rerender({ list: "b" });
    expect(result.current).toBe(undefined);
    await until(() => result.current);
    expect(result.current).toEqual([]);
    rerender({ list: null });
    expect(result.current).toBe(undefined);
  });

  test("no arguments, `{}` and `undefined` are the same query", async () => {
    const s = makeServer();
    const { wrapper } = makeClient(s);
    const { result } = renderHook(() => [useQuery(api.count), useQuery(api.count, {}), useQuery(api.count, undefined)], { wrapper });
    await until(() => result.current[0] === 0);
    expect(result.current).toEqual([0, 0, 0]);
    expect(s.subscriptionCount(HOME)).toBe(1);
  });

  test("an error goes to the error boundary", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    class Boundary extends Component<{ children: ReactNode }> {
      override state = { message: "" };
      static getDerivedStateFromError = (e: Error) => ({ message: e.message });
      override render = () => this.state.message || this.props.children;
    }
    const { wrapper: Wrapper } = makeClient(makeServer());
    const Broken = () => <>{String(useQuery(api.broken))}</>;
    render(
      <Wrapper>
        <Boundary>
          <Broken />
        </Boundary>
      </Wrapper>,
    );
    await until(() => document.body.textContent === "it broke");
  });

  test("`useQuery_experimental`: a state for each case, and `throwOnError`", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { wrapper } = makeClient(makeServer());
    const { result } = renderHook(
      () => ({
        ok: useQuery_experimental({ query: api.count, args: {} }),
        skipped: useQuery_experimental({ query: api.count, args: "skip" }),
        broken: useQuery_experimental({ query: api.broken, args: {} }),
      }),
      { wrapper },
    );
    expect(result.current.ok).toEqual({ status: "pending" });
    await until(() => result.current.ok.status === "success" && result.current.broken.status === "error");
    expect(result.current).toEqual({ ok: { status: "success", data: 0 }, skipped: { status: "pending" }, broken: { status: "error", error: expect.objectContaining({ message: "it broke" }) } });
    expect(() => renderHook(() => useQuery_experimental({ query: api.broken, args: {}, throwOnError: true }), { wrapper })).toThrow("it broke");
  });
});

describe("useQueries", () => {
  test("a value for each name, an error as a value, and only what is asked for stays subscribed", async () => {
    const s = makeServer();
    const { wrapper } = makeClient(s, { ember: { unsubscribeGraceMs: 0 } });
    const all: RequestForQueries = { a: { query: api.list, args: { list: "a" } }, n: { query: api.count, args: {} }, bad: { query: api.broken, args: {} } };
    const { result, rerender } = renderHook((queries: RequestForQueries) => useQueries(queries), { wrapper, initialProps: all });
    expect(result.current).toEqual({ a: undefined, n: undefined, bad: undefined });
    await until(() => Object.values(result.current).every((v) => v !== undefined));
    expect(result.current).toEqual({ a: [], n: 0, bad: expect.any(Error) });
    rerender({ n: all.n! });
    expect(result.current).toEqual({ n: 0 });
    await until(() => s.subscriptionCount(HOME) === 1);
  });
});

describe("usePaginatedQuery", () => {
  test("the statuses, `loadMore`, live pages, and a new list when the arguments change", async () => {
    const s = makeServer();
    const { wrapper } = makeClient(s);
    for (let n = 1; n <= 5; n++) s.mutateDirect(HOME, "items:add", { list: "a", n });
    const statuses: string[] = [];
    const { result, rerender } = renderHook(
      ({ list }: { list: string | null }) => {
        const r = usePaginatedQuery(api.page, list === null ? "skip" : { list }, { initialNumItems: 2 });
        if (statuses.at(-1) !== r.status) statuses.push(r.status);
        return r;
      },
      { wrapper, initialProps: { list: "a" as string | null } },
    );
    expect(result.current).toMatchObject({ results: [], isLoading: true });
    await until(() => result.current.status === "CanLoadMore");
    expect(ns(result.current.results)).toEqual([5, 4]);
    act(() => result.current.loadMore(2));
    expect(result.current).toMatchObject({ status: "LoadingMore", isLoading: true });
    // Nothing while it loads.
    act(() => result.current.loadMore(2));
    await until(() => result.current.status === "CanLoadMore");
    expect(ns(result.current.results)).toEqual([5, 4, 3, 2]);
    act(() => result.current.loadMore(2));
    await until(() => result.current.status === "Exhausted");
    expect(ns(result.current.results)).toEqual([5, 4, 3, 2, 1]);
    expect(statuses).toEqual(["LoadingFirstPage", "CanLoadMore", "LoadingMore", "CanLoadMore", "LoadingMore", "Exhausted"]);
    await add(s, "a", 6);
    await until(() => result.current.results.length === 6);
    rerender({ list: "b" });
    expect(result.current).toMatchObject({ results: [], status: "LoadingFirstPage" });
    await until(() => result.current.status === "Exhausted");
    rerender({ list: null });
    expect(result.current).toMatchObject({ results: [], status: "LoadingFirstPage", isLoading: true });
  });

  test("`initialNumItems` must be a number, as on Convex", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { wrapper } = makeClient(makeServer());
    for (const options of [undefined, {}, { initialNumItems: -1 }]) expect(() => renderHook(() => usePaginatedQuery(api.page, { list: "a" }, options as never), { wrapper })).toThrow("`options.initialNumItems` must be a positive number");
  });
});

describe("useMutation and useAction", () => {
  test("the same function at every render; the result; an application error is a ConvexError", async () => {
    const { wrapper } = makeClient(makeServer());
    const { result, rerender } = renderHook(() => useMutation(api.add), { wrapper });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(await first({ list: "a", n: 1 })).toEqual(expect.any(String));
    const e = await first({ list: "a", n: -1 }).catch((e: unknown) => e);
    expect(e).toBeInstanceOf(ConvexError);
    expect((e as ConvexError<{ n: number }>).data).toEqual({ n: -1 });
    class Own extends ConvexError<string> {}
    expect(e).not.toBeInstanceOf(Own);
  });

  test("an error that is not the application's is no ConvexError", async () => {
    const { client } = makeClient(makeServer({ mutations: { "items:add": () => { throw new FakeFunctionError("DocumentTooLarge", "too large"); } } }));
    const e = await client.mutation(api.add, { list: "a", n: 1 }).catch((e: unknown) => e);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(ConvexError);
    expect(new ConvexError("mine")).toBeInstanceOf(ConvexError);
    class Own extends ConvexError<string> {}
    expect(new ConvexError("mine")).not.toBeInstanceOf(Own);
    expect(new Own("mine")).toBeInstanceOf(ConvexError);
    expect([new ConvexError("text").message, new ConvexError({ a: 1n }).message]).toEqual(["text", '{"a":"1"}']);
  });

  test("the event of an `onClick` is refused", () => {
    const { wrapper } = makeClient(makeServer());
    const { result } = renderHook(() => useMutation(api.add), { wrapper });
    const event = { bubbles: true, persist: () => {}, isDefaultPrevented: () => false };
    expect(() => (result.current as (x: unknown) => unknown)(event)).toThrow("SyntheticEvent");
  });

  test("useAction goes over HTTP with its arguments", async () => {
    const run = { ...api.add } as unknown as Parameters<typeof useAction>[0];
    const posts: unknown[] = [];
    const fetch = (async (url: string, init: RequestInit) => (posts.push([new URL(url).pathname, JSON.parse(String(init.body))]), new Response('{"ok":true,"value":7}'))) as never;
    const { wrapper } = makeClient(makeServer(), { ember: { fetch } });
    const { result, rerender } = renderHook(() => useAction(run), { wrapper });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(await first({ n: 1 })).toBe(7);
    expect(posts).toEqual([["/api/action", { fn: "items:add", args: { n: 1 }, shard: HOME }]]);
  });
});

describe("optimistic updates", () => {
  test("`getQuery`, `setQuery` and `getAllQueries` show at once and roll back with the answer", async () => {
    const s = makeServer();
    const { wrapper } = makeClient(s);
    const seen: unknown[] = [];
    const { result } = renderHook(
      () => ({
        rows: useQuery(api.list, { list: "a" }),
        other: useQuery(api.list, { list: "b" }),
        add: useMutation(api.add).withOptimisticUpdate((store, { list, n }) => {
          seen.push(store.getAllQueries(api.list).map((q) => q.args.list).sort(), store.getQuery(api.count));
          const rows = store.getQuery(api.list, { list });
          if (rows) store.setQuery(api.list, { list }, [...rows, { _id: "new", list, n }]);
        }),
      }),
      { wrapper },
    );
    await until(() => result.current.rows && result.current.other);
    s.open(HOME)[0]!.hold();
    let done!: Promise<unknown>;
    act(() => void (done = result.current.add({ list: "a", n: 3 })));
    expect(result.current.rows).toEqual([{ _id: "new", list: "a", n: 3 }]);
    expect(result.current.other).toEqual([]);
    expect(seen.slice(0, 2)).toEqual([["a", "b"], undefined]);
    await act(async () => s.open(HOME)[0]!.release());
    const id = await done;
    await until(() => result.current.rows?.[0]?._id === id);
    act(() => void result.current.add({ list: "a", n: -1 }).catch(() => {}));
    expect(ns(result.current.rows)).toEqual([3, -1]);
    await until(() => result.current.rows?.length === 1);
  });

  test("a mutation that runs in another shard still finds the queries of the default one", async () => {
    const { wrapper } = makeClient(makeServer());
    const { result } = renderHook(
      () => ({
        n: useQuery(api.count),
        add: useMutation(api.addIn).withOptimisticUpdate((store: OptimisticLocalStore) => store.setQuery(api.count, {}, (store.getQuery(api.count) ?? 0) + 1)),
      }),
      { wrapper },
    );
    await until(() => result.current.n === 0);
    act(() => void result.current.add({ orgId: "1" }));
    expect(result.current.n).toBe(1);
    await until(() => result.current.n === 0);
  });

  test("a second update of one mutation is refused; an asynchronous one gets a warning", async () => {
    const warn = vi.fn();
    const { client, wrapper } = makeClient(makeServer(), { logger: { logVerbose() {}, log() {}, warn, error() {} } });
    const { result } = renderHook(() => useMutation(api.add).withOptimisticUpdate(() => {}), { wrapper });
    expect(() => result.current.withOptimisticUpdate(() => {})).toThrow("Already specified optimistic update for mutation items:add");
    await client.mutation(api.add, { list: "a", n: 1 }, { optimisticUpdate: (async () => {}) as never });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("should be synchronous"));
  });

  test("the helpers for paginated lists", async () => {
    const s = makeServer();
    const { wrapper } = makeClient(s);
    for (const n of [10, 20, 30, 40, 50]) s.mutateDirect(HOME, "items:add", { list: "a", n });
    const updates: Record<string, (store: OptimisticLocalStore, item: Row) => void> = {
      top: (store, item) => insertAtTop({ paginatedQuery: api.page, argsToMatch: { list: "a" }, localQueryStore: store, item }),
      bottom: (store, item) => insertAtBottomIfLoaded({ paginatedQuery: api.page, localQueryStore: store, item }),
      position: (store, item) => insertAtPosition({ paginatedQuery: api.page, sortOrder: "desc", sortKeyFromItem: (r) => r.n, localQueryStore: store, item }),
      other: (store, item) => insertAtTop({ paginatedQuery: api.page, argsToMatch: { list: "b" }, localQueryStore: store, item }),
      change: (store, item) => optimisticallyUpdateValueInPaginatedQuery(store, api.page, { list: "a" }, (r) => (r.n === 40 ? { ...r, n: item.n } : r)),
    };
    let which = "top";
    const { result } = renderHook(
      () => ({
        page: usePaginatedQuery(api.page, { list: "a" }, { initialNumItems: 2 }),
        add: useMutation(api.add).withOptimisticUpdate((store, { n }) => updates[which]!(store, { _id: "new", list: "a", n })),
      }),
      { wrapper },
    );
    const now = () => ns(result.current.page.results);
    await until(() => result.current.page.status === "CanLoadMore");
    /** What shows while the server has not answered; it then refuses, so the list is as before. */
    const shows = async (name: string, n: number) => {
      which = name;
      const before = now();
      act(() => void result.current.add({ list: "a", n }).catch(() => {}));
      const at = now();
      await until(() => JSON.stringify(now()) === JSON.stringify(before));
      return at;
    };
    expect(await shows("top", -1)).toEqual([-1, 50, 40]);
    expect(await shows("other", -1)).toEqual([50, 40]);
    // The last page is not loaded.
    expect(await shows("bottom", -1)).toEqual([50, 40]);
    expect(await shows("position", -45)).toEqual([50, 40]);
    expect(await shows("change", -1)).toEqual([50, -1]);
    act(() => result.current.page.loadMore(10));
    await until(() => result.current.page.status === "Exhausted");
    expect(await shows("bottom", -1)).toEqual([50, 40, 30, 20, 10, -1]);
    expect(await shows("position", -45)).toEqual([50, 40, 30, 20, 10, -45]);
  });
});

describe("where Convex's calls have no place for a shard", () => {
  test("`client.query`: the value, or the query's error", async () => {
    const { client } = makeClient(makeServer());
    expect(await client.query(api.count)).toBe(0);
    await expect(client.query(api.broken)).rejects.toThrow("it broke");
  });

  test("a function whose caller names the shard is refused by every call, and the error says what to use", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, wrapper } = makeClient(makeServer());
    const q = api.named as never;
    const says = /items:named runs in "org" shards.*@freecorps\/ember-react/;
    expect(() => renderHook(() => useQuery(q), { wrapper })).toThrow(says);
    expect(() => renderHook(() => useQuery_experimental({ query: q, args: {} as never }), { wrapper })).toThrow(says);
    expect(() => renderHook(() => useQueries({ q: { query: q, args: {} } }), { wrapper })).toThrow(says);
    expect(() => renderHook(() => usePaginatedQuery(q, {} as never, { initialNumItems: 1 }), { wrapper })).toThrow(says);
    expect(() => renderHook(() => useMutation(q), { wrapper })).toThrow(says);
    expect(() => renderHook(() => useAction(q), { wrapper })).toThrow(says);
    expect(() => client.watchQuery(q)).toThrow(says);
    await expect(client.query(q)).rejects.toThrow(says);
    expect(() => client.mutation(q)).toThrow(says);
    expect(() => client.action(q)).toThrow(says);
    expect(() => client.prewarmQuery({ query: q, args: {} as never })).toThrow(says);
  });

  test("`defaultShard` of that kind makes it callable; Ember's own hooks take the shard, below the same provider", async () => {
    const s = makeServer({ queries: { "items:named": () => "here" } });
    const org = makeClient(s, { ember: { defaultShard: "org:1" } });
    expect(await org.client.query(api.named as never)).toBe("here");
    const { wrapper } = makeClient(s);
    const { result } = renderHook(() => [(useEmberQuery as (...x: unknown[]) => unknown)(api.named, {}, { shard: "org:2" }), useEmberMutation(api.add as never)] as const, { wrapper });
    await until(() => result.current[0] === "here");
    expect(s.open("org:2")).toHaveLength(1);
  });

  test("a function routed by an argument goes to its shard", async () => {
    const s = makeServer();
    const { client } = makeClient(s);
    await client.mutation(api.addIn, { orgId: "7" });
    expect(s.history.map((h) => h.shard)).toEqual(["org:7"]);
  });
});

describe("the provider", () => {
  test("`useConvex` gives the client, and `undefined` outside; every other hook throws there", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, wrapper } = makeClient(makeServer());
    expect(renderHook(() => useConvex(), { wrapper }).result.current).toBe(client);
    expect(renderHook(() => useConvex()).result.current).toBe(undefined);
    expect(() => renderHook(() => useQuery(api.count))).toThrow("Could not find Convex client! `useQuery`");
    expect(() => renderHook(() => useMutation(api.add))).toThrow("Could not find Convex client! `useMutation`");
  });

  test("the connection state follows the socket and the calls", async () => {
    const s = makeServer();
    const { client, wrapper } = makeClient(s);
    const states: ConnectionState[] = [];
    const off = client.subscribeToConnectionState((x) => states.push(x));
    const { result } = renderHook(() => useConvexConnectionState(), { wrapper });
    expect(result.current).toEqual({ hasInflightRequests: false, isWebSocketConnected: false, timeOfOldestInflightRequest: null, hasEverConnected: false, connectionCount: 0, connectionRetries: 0, inflightMutations: 0, inflightActions: 0 });
    let done!: Promise<unknown>;
    act(() => void (done = client.mutation(api.add, { list: "a", n: 1 })));
    expect(result.current).toMatchObject({ hasInflightRequests: true, inflightMutations: 1, timeOfOldestInflightRequest: expect.any(Date) });
    await act(async () => void (await done));
    client.watchQuery(api.count).onUpdate(() => {});
    await until(() => result.current.isWebSocketConnected && !result.current.hasInflightRequests);
    expect(result.current).toMatchObject({ hasEverConnected: true, connectionCount: 1 });
    await act(async () => s.dropAll());
    await until(() => result.current.connectionCount === 2);
    expect(result.current.connectionRetries).toBe(0);
    expect(states.some((x) => x.connectionRetries === 1 && !x.isWebSocketConnected)).toBe(true);
    // The same object until something moves.
    expect(client.connectionState()).toBe(client.connectionState());
    off();
    await client.close();
  });

  test("the page asks before it goes only while a call has no answer", async () => {
    const s = makeServer();
    const { client } = makeClient(s, { unsavedChangesWarning: true });
    const leaves = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(leaves()).toBe(true);
    const done = client.mutation(api.add, { list: "a", n: 1 });
    expect(leaves()).toBe(false);
    await done;
    await tick();
    expect(leaves()).toBe(true);
  });

  test("options of Convex that Ember has nothing for are refused by name", () => {
    const s = makeServer();
    for (const name of ["reportDebugInfoToConvex", "onServerDisconnectError", "baseClient"]) expect(() => makeClient(s, { [name]: () => {} } as never)).toThrow(`${name} is not supported on Ember`);
  });

  test("`prewarmQuery` keeps the query subscribed for a while", async () => {
    const s = makeServer();
    const { client } = makeClient(s, { ember: { unsubscribeGraceMs: 0 } });
    client.prewarmQuery({ query: api.count, args: {}, extendSubscriptionFor: 60 });
    await until(() => s.subscriptionCount(HOME) === 1);
    expect(client.watchQuery(api.count).localQueryResult()).toBe(0);
    await until(() => s.subscriptionCount(HOME) === 0);
  });
});
