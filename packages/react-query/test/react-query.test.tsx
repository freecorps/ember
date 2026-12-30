import { InfiniteQueryObserver, QueryClient, QueryClientProvider, QueryObserver, dehydrate, hydrate, useInfiniteQuery, useMutation, useQuery, useSuspenseQuery, type UseSuspenseQueryOptions } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Suspense, useEffect, useSyncExternalStore } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberError, EmberClient, FUNCTION_SHARD, anyApi, makeFunctionReference, memorySnapshotCache, unsafeRef, type FunctionReference } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { EmberQueryClient, emberHydrationKey, emberMutation, emberMutationFn, emberPaginatedQuery, emberQuery, emberQueryKeyHashFn, prefetchEmberQuery, type EmberQueryClientOptions, type EmberQueryKey } from "../src/index.ts";

const SHARD = "org:acme";
const api = anyApi as unknown as {
  messages: {
    list: FunctionReference<"query", "public", { channel: string }, string[]>;
    send: FunctionReference<"mutation", "public", { channel: string; body: string }, string>;
  };
};

function setup(gcTime = 5 * 60_000, opts: { ident?: boolean; httpFirst?: boolean } & EmberQueryClientOptions = {}) {
  const { httpFirst, unsubscribeGraceMs, subscribeTo, readKey, ssr, ...serverOpts } = opts;
  const server = new FakeEmberServer({
    ...serverOpts,
    queries: {
      "messages:list": (db, { channel }) => db.where<{ body: string }>("messages", "channel", channel).map((m) => m.body),
      "messages:docs": (db, { channel }) => db.where("messages", "channel", channel),
      "messages:elsewhere": (db) => db.all("messages").length,
      "messages:blob": () => ({ n: 7n, bytes: new Uint8Array([1, 2, 3]) }),
      "boom:q": () => {
        throw new FakeFunctionError("nope", "exploded");
      },
    },
    mutations: { "messages:send": (db, { channel, body }) => db.insert("messages", { channel, body }) },
  });
  const ember = new EmberClient({
    url: "https://ember.test",
    WebSocket: server.WebSocket,
    fetch: server.fetch,
    connectivity: null,
    heartbeat: false,
    defaultShard: SHARD,
    backoff: { initialMs: 5, maxMs: 10 },
    ...(httpFirst === undefined ? {} : { httpFirst }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime, retry: false } } });
  const eqc = new EmberQueryClient(ember, { ...(unsubscribeGraceMs === undefined ? {} : { unsubscribeGraceMs }), ...(subscribeTo ? { subscribeTo } : {}), ...(readKey ? { readKey } : {}), ...(ssr === undefined ? {} : { ssr }) }).connect(queryClient);
  const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  return { server, ember, queryClient, eqc, wrap };
}

afterEach(() => cleanup());

function List({ channel }: { channel: string }) {
  const { data, status } = useQuery(emberQuery(api.messages.list, { channel }));
  return <div data-testid="list">{status === "success" ? data.join(",") || "empty" : status}</div>;
}

describe("emberQuery", () => {
  it("builds a stable key with staleTime Infinity", () => {
    const o = emberQuery(api.messages.list, { channel: "a" }, { shard: "org:x" });
    expect(o.queryKey).toEqual(["ember", "org:x", "messages:list", { channel: "a" }]);
    expect(o.staleTime).toBe(Infinity);
    // The client keeps unchanged rows' identity itself.
    expect(o.structuralSharing).toBe(false);
    expect(emberQuery(api.messages.list, { channel: "a" }).queryKey[1]).toBeNull();
    expect(o.queryKeyHashFn!(["ember", "s", "f", { b: 1, a: 2n }] as never)).toBe(o.queryKeyHashFn!(["ember", "s", "f", { a: 2n, b: 1 }] as never));
  });

  it("a hydration entry's hash is the query's own with the other tag (what `watch` looks it up by, without encoding the args)", () => {
    for (const key of [["ember", null, "m:f", { b: 1, a: 2n }], ["ember", "org:x", "m:f", { s: 'q"\\' }]] as const) {
      const h = emberQueryKeyHashFn(key as never);
      expect(h.startsWith('ember:["ember",')).toBe(true);
      expect(emberQueryKeyHashFn(emberHydrationKey(key as never) as never)).toBe(`ember:["ember:hydration",${h.slice('ember:["ember",'.length)}`);
    }
  });

  it("loads, then receives server patches through setQueryData", async () => {
    const { server, ember, queryClient, wrap } = setup();
    wrap(<List channel="a" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" }));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("hi"));
    expect(queryClient.getQueryData(emberQuery(api.messages.list, { channel: "a" }).queryKey)).toEqual(["hi"]);
    expect(server.subscriptionCount()).toBe(1);
    ember.close();
  });

  it("a cold load is one client subscription and one render with the value (the fetch waits for the live one)", async () => {
    const { server, ember, queryClient, wrap } = setup();
    server.mutateDirect(SHARD, "messages:send", { channel: "c", body: "v" });
    let subscribes = 0;
    const orig = ember.subscribe.bind(ember) as (...a: unknown[]) => () => void;
    (ember as unknown as { subscribe: (...a: unknown[]) => () => void }).subscribe = (...a) => (subscribes++, orig(...a));
    const renders: string[] = [];
    function Counted() {
      const { data, status, fetchStatus } = useQuery(emberQuery(api.messages.list, { channel: "c" }));
      renders.push(`${status}/${fetchStatus}/${data?.join(",") ?? ""}`);
      return <div data-testid="c">{status === "success" ? data.join(",") : status}</div>;
    }
    let updates = 0;
    const off = queryClient.getQueryCache().subscribe((e) => e.type === "updated" && e.action.type === "success" && updates++);
    wrap(<Counted />);
    await waitFor(() => expect(screen.getByTestId("c").textContent).toBe("v"));
    await new Promise((r) => setTimeout(r, 20));
    expect(subscribes).toBe(1);
    expect(updates).toBe(1);
    expect(renders.filter((r) => r.startsWith("success"))).toEqual(["success/idle/v"]);
    // Still live afterwards (patches through setQueryData).
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "c", body: "w" }));
    await waitFor(() => expect(screen.getByTestId("c").textContent).toBe("v,w"));
    off();
    ember.close();
  });

  /** The client's socket open (another query), with the server's frames held from now on. */
  async function heldSocket(server: FakeEmberServer, ember: EmberClient) {
    const warm = ember.subscribe(api.messages.list, { channel: "warm" }, undefined, () => {});
    await waitFor(() => expect(server.open(SHARD).length).toBe(1));
    await waitFor(() => expect(server.subscriptionCount(SHARD)).toBe(1));
    const ws = server.open(SHARD)[0]!;
    ws.hold();
    return { ws, warm };
  }

  /** Counts `client.subscribe` calls. */
  function countSubscribes(ember: EmberClient) {
    const n = { subscribes: 0 };
    const orig = ember.subscribe.bind(ember) as (...a: unknown[]) => () => void;
    (ember as unknown as { subscribe: (...a: unknown[]) => () => void }).subscribe = (...a) => (n.subscribes++, orig(...a));
    return n;
  }

  it("a fetch whose observer goes before the value comes still settles (over a subscription of its own)", async () => {
    const { server, ember, queryClient, eqc } = setup(5 * 60_000, { unsubscribeGraceMs: 0 });
    const { ws } = await heldSocket(server, ember);
    const n = countSubscribes(ember);
    const opts = emberQuery(api.messages.list, { channel: "gone" });
    const obs = new QueryObserver(queryClient, opts);
    const off = obs.subscribe(() => {});
    expect(eqc.subscriptionCount).toBe(1);
    const p = queryClient.fetchQuery(opts);
    off();
    // The live subscription ends with no value yet; the fetch subscribes on its own (and settles once the value comes).
    await waitFor(() => expect(eqc.subscriptionCount).toBe(0));
    await waitFor(() => expect(n.subscribes).toBe(2));
    ws.release();
    await expect(p).resolves.toEqual([]);
    ember.close();
  });

  it("a fetch started while an earlier one still waits (cancelled, then refetched) shares the live subscription", async () => {
    const { server, ember, queryClient } = setup();
    const { ws } = await heldSocket(server, ember);
    server.mutateDirect(SHARD, "messages:send", { channel: "r", body: "v" });
    const n = countSubscribes(ember);
    const opts = emberQuery(api.messages.list, { channel: "r" });
    const obs = new QueryObserver(queryClient, opts);
    const off = obs.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 10));
    // The first queryFn still waits on the live subscription when the second one runs.
    await queryClient.cancelQueries({ queryKey: opts.queryKey });
    const again = obs.refetch();
    await new Promise((r) => setTimeout(r, 10));
    ws.release();
    await expect(again).resolves.toMatchObject({ status: "success", data: ["v"] });
    expect(n.subscribes).toBe(1);
    expect(queryClient.getQueryData(opts.queryKey)).toEqual(["v"]);
    off();
    ember.close();
  });

  it("a fetch cancelled while its observer stays: the value still reaches the cache", async () => {
    const { server, ember, queryClient } = setup();
    const { ws } = await heldSocket(server, ember);
    server.mutateDirect(SHARD, "messages:send", { channel: "k", body: "v" });
    const opts = emberQuery(api.messages.list, { channel: "k" });
    const obs = new QueryObserver(queryClient, opts);
    const off = obs.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 10));
    await queryClient.cancelQueries({ queryKey: opts.queryKey });
    expect(queryClient.getQueryState(opts.queryKey)?.fetchStatus).toBe("idle");
    ws.release();
    await waitFor(() => expect(queryClient.getQueryData(opts.queryKey)).toEqual(["v"]));
    // And live afterwards.
    server.mutateDirect(SHARD, "messages:send", { channel: "k", body: "w" });
    await waitFor(() => expect(queryClient.getQueryData(opts.queryKey)).toEqual(["v", "w"]));
    off();
    ember.close();
  });

  it("a cold fetch cancelled silently (no fetch after it): the first value still reaches the cache", async () => {
    const { server, ember, queryClient } = setup();
    const { ws } = await heldSocket(server, ember);
    server.mutateDirect(SHARD, "messages:send", { channel: "s", body: "v" });
    const opts = emberQuery(api.messages.list, { channel: "s" });
    const obs = new QueryObserver(queryClient, opts);
    const off = obs.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 10));
    // Without `revert` (cancelQueries defaults it to true) TanStack keeps the stale "fetching" status: no fetch is
    // left to write the value.
    await queryClient.cancelQueries({ queryKey: opts.queryKey }, { silent: true, revert: false });
    expect(queryClient.getQueryState(opts.queryKey)?.fetchStatus).toBe("fetching");
    ws.release();
    await waitFor(() => expect(queryClient.getQueryData(opts.queryKey)).toEqual(["v"]));
    expect(obs.getCurrentResult()).toMatchObject({ status: "success", data: ["v"] });
    off();
    ember.close();
  });

  it("a refetch of a query already in error rejects at once (the error is not sent again)", async () => {
    const { ember, queryClient } = setup();
    const opts = emberQuery(unsafeRef<"query">("boom:q") as unknown as typeof api.messages.list, { channel: "x" });
    const obs = new QueryObserver(queryClient, opts);
    const off = obs.subscribe(() => {});
    await waitFor(() => expect(obs.getCurrentResult().status).toBe("error"));
    const r = await Promise.race([obs.refetch(), new Promise((res) => setTimeout(() => res("hung"), 500))]);
    expect(r).toMatchObject({ status: "error" });
    off();
    ember.close();
  });

  it("rowdiff patches reach setQueryData as the reconstructed array", async () => {
    const { server, ember, queryClient, wrap } = setup();
    const docs = anyApi.messages!.docs as unknown as FunctionReference<"query", "public", { channel: string }, Array<{ _id: string; body: string }>>;
    function Docs() {
      const { data, status } = useQuery(emberQuery(docs, { channel: "d" }));
      return <div data-testid="docs">{status === "success" ? data.map((d) => d.body).join(",") || "empty" : status}</div>;
    }
    for (let i = 0; i < 30; i++) server.mutateDirect(SHARD, "messages:send", { channel: "d", body: `m${i}` });
    wrap(<Docs />);
    await waitFor(() => expect(screen.getByTestId("docs").textContent).toMatch(/^m0,/));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "d", body: "new" }));
    await waitFor(() => expect(screen.getByTestId("docs").textContent).toMatch(/,new$/));
    const data = queryClient.getQueryData(emberQuery(docs, { channel: "d" }).queryKey) as Array<{ body: string }>;
    expect(data).toHaveLength(31);
    const patch = server.open()[0]!.received.find((f): f is any => f !== "pong" && f.t === "patch");
    expect(patch.changes[0].diff).toBeDefined();
    ember.close();
  });

  it("keeps the subscription during gcTime and unsubscribes when the query is garbage-collected", async () => {
    const { server, ember, eqc, queryClient, wrap } = setup(300);
    const view = wrap(<List channel="g" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    expect(eqc.subscriptionCount).toBe(1);
    view.unmount();
    await new Promise((r) => setTimeout(r, 20));
    // still live inside gcTime: the cache keeps getting patches
    expect(server.subscriptionCount()).toBe(1);
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "late" });
    await waitFor(() => expect(queryClient.getQueryData(emberQuery(api.messages.list, { channel: "g" }).queryKey)).toEqual(["late"]), { interval: 5 });
    await waitFor(() => expect(eqc.subscriptionCount).toBe(0), { timeout: 1000 });
    await waitFor(() => expect(server.subscriptionCount()).toBe(0));
    ember.close();
  });

  it("unsubscribes after the grace period without observers (data kept), and subscribes again when one comes back", async () => {
    const { server, ember, eqc, queryClient, wrap } = setup(5 * 60_000, { unsubscribeGraceMs: 50 });
    const key = emberQuery(api.messages.list, { channel: "u" }).queryKey;
    const view = wrap(<List channel="u" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    view.unmount();
    await waitFor(() => expect(eqc.subscriptionCount).toBe(0), { timeout: 1000 });
    await waitFor(() => expect(server.subscriptionCount()).toBe(0));
    // Still in the TanStack cache (gcTime), no longer live.
    expect(queryClient.getQueryData(key)).toEqual([]);
    server.mutateDirect(SHARD, "messages:send", { channel: "u", body: "while away" });
    await new Promise((r) => setTimeout(r, 20));
    expect(queryClient.getQueryData(key)).toEqual([]);
    // A new observer: subscribed again, and the value catches up.
    wrap(<List channel="u" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("while away"));
    expect(eqc.subscriptionCount).toBe(1);
    expect(server.subscriptionCount()).toBe(1);
    ember.close();
  });

  it("a grace of -Infinity (or below 0) unsubscribes at once; only +Infinity keeps the subscription", async () => {
    const { server, ember, eqc, wrap } = setup(5 * 60_000, { unsubscribeGraceMs: -Infinity });
    const view = wrap(<List channel="n" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    view.unmount();
    await waitFor(() => expect(eqc.subscriptionCount).toBe(0), { timeout: 1000 });
    await waitFor(() => expect(server.subscriptionCount()).toBe(0));
    ember.close();
  });

  it("a remount after the grace period shows the value another Ember subscriber kept current meanwhile", async () => {
    const { server, ember, eqc, queryClient, wrap } = setup(5 * 60_000, { unsubscribeGraceMs: 30 });
    const key = emberQuery(api.messages.list, { channel: "o" }).queryKey;
    let direct: unknown;
    const offDirect = ember.subscribe(api.messages.list, { channel: "o" }, {}, (s) => s.status === "success" && (direct = s.value));
    const view = wrap(<List channel="o" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    view.unmount();
    await waitFor(() => expect(eqc.subscriptionCount).toBe(0), { timeout: 1000 });
    // The Ember subscription lives on (the other subscriber) and moves ahead; TanStack keeps the old value.
    server.mutateDirect(SHARD, "messages:send", { channel: "o", body: "moved" });
    await waitFor(() => expect(direct).toEqual(["moved"]));
    expect(queryClient.getQueryData(key)).toEqual([]);
    wrap(<List channel="o" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("moved"));
    offDirect();
    ember.close();
  });

  it("a query removed by a cache listener while subscribe() delivers the current value does not leak the subscription", async () => {
    const { server, ember, eqc, queryClient } = setup(5 * 60_000, { unsubscribeGraceMs: 30 });
    const options = emberQuery(api.messages.list, { channel: "r" });
    let direct: unknown;
    const offDirect = ember.subscribe(api.messages.list, { channel: "r" }, {}, (s) => s.status === "success" && (direct = s.value));
    const first = new QueryObserver(queryClient, options);
    const offFirst = first.subscribe(() => {});
    await waitFor(() => expect(queryClient.getQueryData(options.queryKey)).toEqual([]));
    offFirst();
    await waitFor(() => expect(eqc.subscriptionCount).toBe(0), { timeout: 1000 });
    server.mutateDirect(SHARD, "messages:send", { channel: "r", body: "newer" });
    await waitFor(() => expect(direct).toEqual(["newer"]));
    // The value Ember already holds reaches TanStack inside subscribe(); this listener drops the query right then.
    const offListener = queryClient.getQueryCache().subscribe((e) => {
      if (e.type === "updated" && e.query.queryHash === queryClient.getQueryCache().find({ queryKey: options.queryKey })?.queryHash) {
        if (JSON.stringify(e.query.state.data) === JSON.stringify(["newer"])) queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
      }
    });
    const second = new QueryObserver(queryClient, options);
    const offSecond = second.subscribe(() => {});
    expect(queryClient.getQueryCache().find({ queryKey: options.queryKey })).toBeUndefined();
    expect(eqc.subscriptionCount).toBe(0);
    offListener();
    // Only the direct subscriber is left: once it goes, nothing keeps the server subscription.
    offDirect();
    await waitFor(() => expect(server.subscriptionCount()).toBe(0), { timeout: 1000 });
    offSecond();
    ember.close();
  });

  it("an observer coming back within the grace period keeps the same subscription", async () => {
    const { server, ember, eqc, wrap } = setup(5 * 60_000, { unsubscribeGraceMs: 200 });
    const view = wrap(<List channel="k" />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    const subs = () => server.open().flatMap((ws) => ws.sent.filter((m) => m !== "ping" && m.t === "sub"));
    expect(subs()).toHaveLength(1);
    view.unmount();
    await new Promise((r) => setTimeout(r, 50));
    wrap(<List channel="k" />);
    await new Promise((r) => setTimeout(r, 300));
    expect(eqc.subscriptionCount).toBe(1);
    expect(server.subscriptionCount()).toBe(1);
    expect(subs()).toHaveLength(1);
    expect(server.open().flatMap((ws) => ws.sent.filter((m) => m !== "ping" && m.t === "unsub"))).toHaveLength(0);
    ember.close();
  });

  it("a snapshot whose value TanStack already holds (a cached value confirmed unchanged) does not call setQueryData", async () => {
    const { server } = setup(5 * 60_000, { ident: true });
    server.mutateDirect(SHARD, "messages:send", { channel: "s", body: "kept" });
    const cache = memorySnapshotCache();
    const make = () =>
      new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, snapshotCache: cache, httpFirst: false });
    const first = make();
    await new Promise<void>((resolve) => {
      const off = first.subscribe(unsafeRef("messages:list"), { channel: "s" }, {}, (x) => {
        if (x.status === "success" && !x.source) {
          off();
          resolve();
        }
      });
    });
    first.close();
    const ember = make();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember).connect(queryClient);
    let updates = 0;
    queryClient.getQueryCache().subscribe((e) => {
      if (e.type === "updated" && e.action.type === "success") updates++;
    });
    render(<QueryClientProvider client={queryClient}><List channel="s" /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("kept"));
    // The socket confirms the cached value (`unchanged`): a new snapshot, the same value object.
    await waitFor(() => expect(server.open().at(-1)!.received.some((m) => m !== "pong" && m.t === "snap" && m.unchanged)).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(updates).toBe(1);
    ember.close();
  });

  it("'skip' does not subscribe; errors land in the query state", async () => {
    const { server, ember, wrap } = setup();
    function Skip() {
      const q = useQuery(emberQuery(api.messages.list, "skip"));
      return <div data-testid="skip">{q.fetchStatus}</div>;
    }
    function Boom() {
      const q = useQuery(emberQuery(unsafeRef<"query">("boom:q"), {}));
      return <div data-testid="boom">{q.status === "error" ? (q.error as { code: string }).code : q.status}</div>;
    }
    wrap(
      <>
        <Skip />
        <Boom />
      </>,
    );
    await waitFor(() => expect(screen.getByTestId("boom").textContent).toBe("nope"));
    expect(screen.getByTestId("skip").textContent).toBe("idle");
    expect(server.open()[0]!.sent.filter((m) => m !== "ping" && m.t === "sub").length).toBe(1);
    ember.close();
  });
});

describe("emberMutation", () => {
  it("is full useMutation options (TanStack passes the QueryClient in the mutation context)", async () => {
    const { wrap } = setup();
    let mutate!: (v: { channel: string; body: string }) => Promise<string>;
    function App() {
      const m = useMutation(emberMutation(api.messages.send));
      mutate = m.mutateAsync;
      return <List channel="em" />;
    }
    wrap(<App />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    await act(async () => {
      await mutate({ channel: "em", body: "via options" });
    });
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("via options"));
  });
});

describe("emberMutationFn", () => {
  it("runs the mutation and the live query updates", async () => {
    const { ember, wrap } = setup();
    let mutate!: (v: { channel: string; body: string }) => Promise<string>;
    function App() {
      const m = useMutation({ mutationFn: emberMutationFn(api.messages.send) });
      mutate = m.mutateAsync;
      return <List channel="m" />;
    }
    wrap(<App />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    let id = "";
    await act(async () => {
      id = await mutate({ channel: "m", body: "yo" });
    });
    expect(id).toMatch(/^messages_/);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("yo"));
    ember.close();
  });

  it("optimistic updates show in the TanStack cache", async () => {
    const { server, ember, wrap } = setup();
    let mutate!: (v: { channel: string; body: string }) => Promise<string>;
    function App() {
      const m = useMutation({
        mutationFn: emberMutationFn(api.messages.send, {
          optimisticUpdate: (store, args) => store.setQuery(api.messages.list, { channel: args.channel }, [...(store.getQuery(api.messages.list, { channel: args.channel }) ?? []), "…"]),
        }),
      });
      mutate = m.mutateAsync;
      return <List channel="o" />;
    }
    wrap(<App />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    server.open()[0]!.holdIncoming();
    let p!: Promise<string>;
    act(() => {
      p = mutate({ channel: "o", body: "real" });
    });
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("…"));
    server.open()[0]!.releaseIncoming();
    await act(async () => void (await p));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("real"));
    ember.close();
  });
});

describe("SSR", () => {
  it("prefetches over HTTP, hydrates, then goes live", async () => {
    // "server side": HTTP only
    const { server, ember } = setup();
    server.mutateDirect(SHARD, "messages:send", { channel: "s", body: "ssr" });
    const serverQc = new QueryClient();
    await prefetchEmberQuery(serverQc, ember, api.messages.list, { channel: "s" });
    expect(server.httpRequests.map((r) => r.path)).toEqual(["/api/query"]);
    expect(server.history.length).toBe(0);
    const state = JSON.parse(JSON.stringify(dehydrate(serverQc)));

    // "browser": hydrate, render immediately with data, then subscribe
    const browserQc = new QueryClient();
    new EmberQueryClient(ember).connect(browserQc);
    hydrate(browserQc, state);
    render(
      <QueryClientProvider client={browserQc}>
        <List channel="s" />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("list").textContent).toBe("ssr");
    await waitFor(() => expect(server.subscriptionCount()).toBe(1));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "s", body: "live" }));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("ssr,live"));
    ember.close();
  });

  // (`httpFirst` is off by default in a page on another origin than Ember's: the value has to be resumed without it too.
  // And a server that only prefetches has no `EmberQueryClient` connected.)
  it.each([
    ["httpFirst", true, false],
    ["no httpFirst", false, false],
    ["httpFirst, the server's QueryClient connected", true, true],
    ["no httpFirst, the server's QueryClient connected", false, true],
  ])("the hydrated value is resumed: the browser downloads nothing, over the socket (unchanged) or HTTP: %s", async (_, httpFirst, connected) => {
    const { server, ember } = setup(undefined, { ident: true, httpFirst });
    server.mutateDirect(SHARD, "messages:send", { channel: "h", body: "ssr" });
    const serverQc = new QueryClient();
    if (connected) new EmberQueryClient(ember, { ssr: true }).connect(serverQc);
    await prefetchEmberQuery(serverQc, ember, api.messages.list, { channel: "h" });
    const state = JSON.parse(JSON.stringify(dehydrate(serverQc)));
    const browserQc = new QueryClient();
    new EmberQueryClient(ember).connect(browserQc);
    hydrate(browserQc, state);
    render(
      <QueryClientProvider client={browserQc}>
        <List channel="h" />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("list").textContent).toBe("ssr");
    await waitFor(() => expect(server.subscriptionCount()).toBe(1));
    const ws = server.open(SHARD).at(-1)!;
    await waitFor(() => expect(ws.received.some((m) => m !== "pong" && m.t === "snap")).toBe(true));
    const snaps = ws.received.filter((m) => m !== "pong" && m.t === "snap") as Array<{ unchanged?: boolean }>;
    expect(snaps.map((m) => m.unchanged)).toEqual([true]);
    // The server's own.
    expect(server.httpRequests).toHaveLength(1);
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "h", body: "live" }));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("ssr,live"));
    ember.close();
  });

  it("hydrated data that is not the server's value any more (lossy JSON, setQueryData) is not resumed: the real value comes", async () => {
    const { server, ember } = setup(undefined, { ident: true, httpFirst: true });
    const blob = makeFunctionReference<"query", Record<string, never>, { n: bigint; bytes: Uint8Array }>("messages:blob");
    const serverQc = new QueryClient();
    new EmberQueryClient(ember, { ssr: true }).connect(serverQc);
    await serverQc.prefetchQuery(emberQuery(blob, {}));
    // A plain JSON round trip loses the bigint and the bytes (an app should use encodeJson/decodeJson).
    const state = dehydrate(serverQc);
    const lossy = JSON.parse(JSON.stringify(state, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));
    const browserQc = new QueryClient();
    new EmberQueryClient(ember).connect(browserQc);
    hydrate(browserQc, lossy);
    function Blob() {
      const { data } = useQuery(emberQuery(blob, {}));
      return <div data-testid="blob">{data && typeof data.n === "bigint" && data.bytes instanceof Uint8Array ? `ok ${data.bytes.length}` : "lossy"}</div>;
    }
    render(
      <QueryClientProvider client={browserQc}>
        <Blob />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("blob").textContent).toBe("ok 3"));
    // Not resumed from the mangled data: the browser fetched the value again (HTTP-first, then the socket).
    expect(server.httpRequests.filter((r) => (r.body as { fn?: string }).fn === "messages:blob")).toHaveLength(2);
    ember.close();
  });

  it("an EmberQueryClient in ssr mode fetches with HTTP and never opens a socket", async () => {
    const { server, ember } = setup();
    const qc = new QueryClient();
    new EmberQueryClient(ember, { ssr: true }).connect(qc);
    expect(await qc.fetchQuery(emberQuery(api.messages.list, { channel: "z" }))).toEqual([]);
    expect(server.history.length).toBe(0);
    ember.close();
  });
});

describe("offline storage", () => {
  it("resolves queries from offline storage on a cold start without network, then follows the server", async () => {
    const { server } = setup();
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "stored" });
    const schema = defineSchema({ tables: { messages: defineTable({ channel: v.string(), body: v.string() }) } });
    const backend = new MemoryBackend();
    let online = true;
    let emit: (e: "online") => void = () => {};
    const make = () => {
      const ember = new EmberClient({
        url: "https://ember.test",
        WebSocket: server.WebSocket,
        fetch: server.fetch,
        connectivity: { isOnline: () => online, subscribe: (e) => ((emit = e), () => {}) },
        heartbeat: false,
        defaultShard: SHARD,
        backoff: { initialMs: 5, maxMs: 10 },
        storage: memoryStorage({ schema, backend }),
      });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      new EmberQueryClient(ember, { ssr: false }).connect(queryClient);
      return { ember, queryClient };
    };
    const a = make();
    render(<QueryClientProvider client={a.queryClient}><List channel="a" /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("stored"));
    await a.ember.flushStorage();
    cleanup();
    a.ember.close();

    online = false;
    const b = make();
    render(<QueryClientProvider client={b.queryClient}><List channel="a" /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("stored"));
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "fresh" });
    online = true;
    act(() => emit("online"));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("stored,fresh"));
    b.ember.close();
  });
});

describe("functions routed by their own shard spec", () => {
  const routed = <F,>(name: string, spec: { kind: string; fromArg?: string; fromClaim?: string }): F => {
    const ref = makeFunctionReference(name) as unknown as Record<symbol, unknown>;
    ref[FUNCTION_SHARD] = spec;
    return ref as unknown as F;
  };
  const byArg = routed<FunctionReference<"query", "public", { orgId: string }, string>>("notes:byArg", { kind: "org", fromArg: "orgId" });
  const byClaim = routed<FunctionReference<"query", "public", Record<string, never>, string>>("notes:byClaim", { kind: "org", fromClaim: "org" });
  const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;

  function routedSetup(ssr = false) {
    const server = new FakeEmberServer({
      verify: (token) => {
        const p = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string; org?: string };
        return { subject: p.sub, claims: { org: p.org } };
      },
      queries: {
        "notes:byArg": (_db, _args, ctx) => `from ${ctx.shard}`,
        "notes:byClaim": (_db, _args, ctx) => `from ${ctx.shard} as ${ctx.identity?.subject}`,
      },
    });
    // No defaultShard: without the spec, a call without `{ shard }` has nowhere to go.
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, auth: () => jwt({ sub: "ana", org: "beta" }) });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember, { ssr }).connect(queryClient);
    const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
    return { server, ember, queryClient, wrap };
  }
  function ByArg() {
    const { data, status, error } = useQuery(emberQuery(byArg, { orgId: "acme" }));
    return <div data-testid="arg">{status === "success" ? data : status === "error" ? `error:${error.code}` : status}</div>;
  }
  function ByClaim() {
    const { data, status, error } = useQuery(emberQuery(byClaim, {}));
    return <div data-testid="claim">{status === "success" ? data : status === "error" ? `error:${error.code}` : status}</div>;
  }

  it("shard: { org: 'orgId' } (fromArg) and fromAuth subscribe on the shard the reference names", async () => {
    const { server, ember, wrap } = routedSetup();
    wrap(
      <>
        <ByArg />
        <ByClaim />
      </>,
    );
    await waitFor(() => expect(screen.getByTestId("arg").textContent).toBe("from org:acme"));
    await waitFor(() => expect(screen.getByTestId("claim").textContent).toBe("from org:beta as ana"));
    expect(server.subscriptionCount()).toBe(2);
    ember.close();
  });

  it("the same over HTTP (SSR prefetch and an ssr EmberQueryClient)", async () => {
    const { server, ember, queryClient } = routedSetup(true);
    await prefetchEmberQuery(queryClient, ember, byArg, { orgId: "acme" });
    expect(queryClient.getQueryData(emberQuery(byArg, { orgId: "acme" }).queryKey)).toBe("from org:acme");
    expect(await queryClient.fetchQuery(emberQuery(byClaim, {}))).toBe("from org:beta as ana");
    expect(server.httpRequests.map((r) => (r.body as { shard: string }).shard)).toEqual(["org:acme", "org:beta"]);
    ember.close();
  });
  it("each query keeps the reference it was built with: a later emberQuery of the same name does not reroute it", async () => {
    const { server, ember, queryClient } = routedSetup(true);
    const first = emberQuery(byArg, { orgId: "acme" });
    expect(await queryClient.fetchQuery(first)).toBe("from org:acme");
    // The same name through a plain reference with an explicit shard (as a hand-written key would).
    expect(await queryClient.fetchQuery(emberQuery(unsafeRef<"query">("notes:byArg"), { orgId: "x" }, { shard: "org:explicit" }))).toBe("from org:explicit");
    // The first query routes as before (its reference: fromArg), not through the plain one (nowhere to go).
    await queryClient.refetchQueries({ queryKey: first.queryKey, exact: true });
    expect(queryClient.getQueryState(first.queryKey)?.status).toBe("success");
    expect(server.httpRequests.map((r) => (r.body as { shard: string }).shard)).toEqual(["org:acme", "org:explicit", "org:acme"]);

    // A key restored from a persisted cache (serialized: a new array no emberQuery built, and in SSR not live either):
    // the cached query's observer, through its own key, routes it.
    const restored = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    hydrate(restored, JSON.parse(JSON.stringify(dehydrate(queryClient))));
    const e2 = new EmberQueryClient(ember, { ssr: true }).connect(restored);
    const obs = new QueryObserver(restored, emberQuery(byArg, { orgId: "acme" }));
    const off = obs.subscribe(() => {});
    // The plain reference is now the one by name: only the observer's key can route the restored one.
    emberQuery(unsafeRef<"query">("notes:byArg"), { orgId: "x" });
    await restored.refetchQueries({ queryKey: first.queryKey, exact: true });
    expect(restored.getQueryState(first.queryKey)?.status).toBe("success");
    expect((server.httpRequests.at(-1)!.body as { shard: string }).shard).toBe("org:acme");
    off();
    e2.disconnect();
    ember.close();
  });
});

describe("another token source of the same person (`setAuth` with `samePerson`, #1056)", () => {
  type Who = { sub: string; org: string; role?: string };
  const jwt = (c: Who) => `x.${Buffer.from(JSON.stringify(c)).toString("base64url")}.y`;
  const read = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as Who;
  type PageArgs = { paginationOpts: { numItems: number; cursor: string | null } };
  type Page = { page: string[]; isDone: boolean; continueCursor: string };
  const claimed = <F,>(name: string): F => Object.assign(makeFunctionReference(name), { [FUNCTION_SHARD]: { kind: "org", fromClaim: "org" } }) as F;
  const mine = claimed<FunctionReference<"query", "public", {}, string>>("same:mine");
  const mineList = claimed<FunctionReference<"query", "public", PageArgs, Page>>("same:mineList");
  const named = unsafeRef<"query">("same:named");
  const namedList = unsafeRef<"query">("same:namedList") as unknown as FunctionReference<"query", "public", PageArgs, Page>;

  /** Four queries on the screen of ana in org a, what each showed since, and two that nobody observes. */
  async function screenOf(subscribeTo: "observed" | "cached" = "observed") {
    const who = (ctx: { shard: string; identity: { subject: string; claims?: Record<string, unknown> } | null }) => `${ctx.identity?.subject} ${String(ctx.identity?.claims?.org)} ${String(ctx.identity?.claims?.role)} in ${ctx.shard}`;
    const page = (_db: unknown, _args: unknown, ctx: Parameters<typeof who>[0]) => ({ page: [who(ctx)], isDone: true, continueCursor: "" });
    const server = new FakeEmberServer({
      ident: true,
      verify: (t) => ({ subject: read(t).sub, claims: { org: read(t).org, role: read(t).role } }),
      queries: { "same:mine": (_db, _args, ctx) => who(ctx), "same:named": (_db, _args, ctx) => who(ctx), "same:mineList": page, "same:namedList": page },
    });
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: () => jwt({ sub: "ana", org: "a" }) });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const eqc = new EmberQueryClient(ember, { ssr: false, unsubscribeGraceMs: 0, subscribeTo }).connect(queryClient);
    const shown: Record<string, string[]> = {};
    const observe = (name: string, observer: QueryObserver<any, any, any, any, any>, of: (data: any) => string) => {
      const all: string[] = (shown[name] = []);
      let last: string | undefined;
      return observer.subscribe((r) => {
        const now = r.data === undefined ? r.status : of(r.data);
        if (last !== now) all.push((last = now));
      });
    };
    const first = (d: { pages: Page[] }) => d.pages[0]!.page[0]!;
    const lists = { mineList: emberPaginatedQuery(mineList, {}, { numItems: 1 }), namedList: emberPaginatedQuery(namedList, {}, { numItems: 1 }) };
    observe("mine", new QueryObserver(queryClient, emberQuery(mine, {})), String);
    observe("named", new QueryObserver(queryClient, emberQuery(named, {})), String);
    observe("mineList", new InfiniteQueryObserver(queryClient, lists.mineList) as never, first);
    observe("namedList", new InfiniteQueryObserver(queryClient, lists.namedList) as never, first);
    // Left by a screen that is gone.
    const gone = [emberQuery(named, { k: 1 }), emberPaginatedQuery(namedList, {}, { numItems: 2 })].map((q) => q.queryKey);
    await queryClient.fetchQuery(emberQuery(named, { k: 1 }));
    await queryClient.fetchInfiniteQuery(emberPaginatedQuery(namedList, {}, { numItems: 2 }));
    await waitFor(() => expect(Object.values(shown).map((v) => v.at(-1)?.split(" ")[0])).toEqual(["ana", "ana", "ana", "ana"]));
    for (const v of Object.values(shown)) v.length = 0;
    return { server, ember, queryClient, eqc, shown, held: () => gone.map((k) => queryClient.getQueryState(k) !== undefined) };
  }

  it("another org: what the claim routes starts over, the rest stays until its new value is here, and what nobody shows goes", async () => {
    const x = await screenOf();
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    x.ember.setAuth(() => said, { samePerson: true });
    await new Promise((r) => setTimeout(r, 5));
    expect([x.shown, x.held()]).toEqual([{ mine: [], named: [], mineList: [], namedList: [] }, [true, true]]);
    answer(jwt({ sub: "ana", org: "b" }));
    const [there, here] = ["ana b undefined in org:b", `ana b undefined in ${SHARD}`];
    await waitFor(() => expect(x.shown).toEqual({ mine: ["pending", there], named: [here], mineList: ["pending", there], namedList: [here] }));
    expect(x.held()).toEqual([false, false]);
    x.ember.close();
  });

  it("another role in the same org: nothing leaves the screen, and everything on it is read again", async () => {
    const x = await screenOf();
    x.ember.setAuth(() => jwt({ sub: "ana", org: "a", role: "admin" }), { samePerson: true });
    const [there, here] = ["ana a admin in org:a", `ana a admin in ${SHARD}`];
    await waitFor(() => expect(x.shown).toEqual({ mine: [there], named: [here], mineList: [there], namedList: [here] }));
    expect(x.held()).toEqual([false, false]);
    x.ember.close();
  });

  it("no org any more: what the claim routed is an error, with nothing of the org before beside it", async () => {
    const x = await screenOf();
    x.ember.setAuth(() => jwt({ sub: "ana" } as Who), { samePerson: true });
    await waitFor(() => expect([x.shown.mine!.at(-1), x.shown.mineList!.at(-1)]).toEqual(["error", "error"]));
    x.ember.close();
  });

  it("with `subscribeTo: \"cached\"` what nobody shows is live, and stays so", async () => {
    const x = await screenOf("cached");
    const other = emberQuery(mine, { k: 1 } as never);
    await x.queryClient.fetchQuery(other);
    const removed: unknown[] = [];
    const seen = new Set<unknown>();
    x.queryClient.getQueryCache().subscribe((e) => void (e.type === "removed" ? removed.push(e.query.queryKey[0]) : e.query.queryKey[2] === "same:mine" && seen.add(e.query.state.data)));
    x.ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true });
    await waitFor(() => expect([x.queryClient.getQueryData(other.queryKey), x.queryClient.getQueryData(emberQuery(named, { k: 1 }).queryKey)]).toEqual(["ana b undefined in org:b", `ana b undefined in ${SHARD}`]));
    // (The list, which is not.)
    expect(removed).toEqual(["ember:paginated"]);
    // Between the two organizations' values, none.
    expect([...seen].slice(0, 2)).toEqual([undefined, "ana b undefined in org:b"]);
    x.ember.close();
  });

  /** A server whose reads only an admin has, and ana, who is one, with a list, a live query and a list that is disabled. */
  async function adminScreen(o: { retry: number | false; retryDelay?: number } = { retry: false }) {
    const x = { fails: false };
    const server = new FakeEmberServer({
      ident: true,
      verify: (t) => (t === "opaque" ? { subject: "bob" } : { subject: read(t).sub, claims: { org: read(t).org, role: read(t).role } }),
      queries: {
        "same:named": (db, _args, ctx) => (db.all("any") && !x.fails && ctx.identity?.claims?.role === "admin" ? `for admins of ${String(ctx.identity.claims.org)}` : fail()),
        "same:namedList": (_db, _args, ctx) => (!x.fails && ctx.identity?.claims?.role === "admin" ? { page: ["for admins"], isDone: true, continueCursor: "" } : fail()),
      },
    });
    server.mutations["same:touch"] = (db) => db.insert("any", {});
    const fail = (): never => {
      throw new FakeFunctionError("Forbidden", "admins only");
    };
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: () => jwt({ sub: "ana", org: "a", role: "admin" }) });
    const queryClient = new QueryClient({ defaultOptions: { queries: o } });
    new EmberQueryClient(ember, { ssr: false }).connect(queryClient);
    const listed = (numItems: number) => emberPaginatedQuery(namedList, {}, { numItems });
    await queryClient.fetchInfiniteQuery(listed(2));
    const keys = [emberQuery(named, {}).queryKey, listed(1).queryKey, listed(2).queryKey];
    new QueryObserver(queryClient, emberQuery(named, {})).subscribe(() => {});
    new InfiniteQueryObserver(queryClient, listed(1)).subscribe(() => {});
    new InfiniteQueryObserver(queryClient, { ...listed(2), enabled: false }).subscribe(() => {});
    const states = () => keys.map((k) => { const s = queryClient.getQueryState(k)!; return [s.status, s.data === undefined]; });
    await waitFor(() => expect(states()).toEqual([["success", false], ["success", false], ["success", false]]));
    return Object.assign(x, { server, ember, queryClient, states });
  }

  it("what was read before stays beside a later error when the new token could read it again", async () => {
    const x = await adminScreen();
    x.ember.setAuth(() => jwt({ sub: "ana", org: "b", role: "admin" }), { samePerson: true });
    await x.ember.query(named, { k: 1 } as never, { transport: "http" });
    await waitFor(() => expect(x.queryClient.isFetching()).toBe(0));
    x.fails = true;
    await x.queryClient.refetchQueries({ predicate: (q) => q.queryKey[0] === "ember:paginated" });
    expect(x.states()[1]).toEqual(["error", false]);
    // (The live one: run again for a write.)
    await x.ember.mutation(unsafeRef<"mutation">("same:touch"), {});
    await waitFor(() => expect(x.states()[0]).toEqual(["error", false]));
    x.ember.close();
  });

  it("with TanStack's retries, what the new role may not read goes at the first that fails", async () => {
    const x = await adminScreen({ retry: 3, retryDelay: 60_000 });
    x.ember.setAuth(() => jwt({ sub: "ana", org: "a", role: "member" }), { samePerson: true });
    await waitFor(() => expect(x.states()).toEqual([["error", true], ["pending", true], ["pending", true]]));
    x.ember.close();
  });

  it("what the new role may not read does not stay beside the error, nor in a list that is disabled", async () => {
    const x = await adminScreen();
    x.ember.setAuth(() => jwt({ sub: "ana", org: "a", role: "member" }), { samePerson: true });
    await waitFor(() => expect(x.states()).toEqual([["error", true], ["error", true], ["pending", true]]));
    x.ember.close();
  });

  it("a token that does not say whose it is: nothing of ana's stays", async () => {
    const x = await adminScreen();
    x.ember.setAuth(() => "opaque", { samePerson: true });
    await waitFor(() => expect(x.states().every(([, gone]) => gone)).toBe(true));
    x.ember.close();
  });

  it.each(["a page", "an error"])("a list whose first page is on its way is asked for again, once %s is here", async (said) => {
    const x = await screenOf();
    const late = emberPaginatedQuery(namedList, {}, { numItems: 7 });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const query = x.ember.query.bind(x.ember) as (...a: unknown[]) => Promise<unknown>;
    let asked = 0;
    (x.ember as unknown as { query: unknown }).query = async (...a: unknown[]) => {
      const page = (a[1] as { paginationOpts?: { numItems: number } }).paginationOpts?.numItems === 7;
      const answer = await query(...a);
      if (page && ++asked === 1) {
        await held;
        if (said === "an error") throw new EmberError("Forbidden", "not with the role of before");
      }
      return answer;
    };
    new InfiniteQueryObserver(x.queryClient, late).subscribe(() => {});
    await waitFor(() => expect(asked).toBe(1));
    x.ember.setAuth(() => jwt({ sub: "ana", org: "a", role: "admin" }), { samePerson: true });
    await waitFor(() => expect(x.shown.named!.at(-1)).toBe(`ana a admin in ${SHARD}`));
    release();
    await waitFor(() => expect((x.queryClient.getQueryData(late.queryKey) as { pages: Page[] } | undefined)?.pages[0]!.page).toEqual([`ana a admin in ${SHARD}`]));
    expect(asked).toBe(2);
    x.ember.close();
  });

  it.each(["before", "after"])("what a loader asked for %s the source was replaced is not cancelled, and is of the new organization", async (when) => {
    const x = await screenOf();
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    const replace = () => x.ember.setAuth(() => said, { samePerson: true });
    if (when === "after") replace();
    const k = { k: 9 } as never;
    const pages = (p: Promise<{ pages: Page[] }>) => p.then((d) => d.pages.map((one) => one.page[0]));
    const loads = [
      x.queryClient.fetchQuery(emberQuery(named, k)),
      x.queryClient.ensureQueryData(emberQuery(mine, k)),
      pages(x.queryClient.fetchInfiniteQuery(emberPaginatedQuery(namedList, k, { numItems: 9 })) as never),
      pages(x.queryClient.fetchInfiniteQuery(emberPaginatedQuery(mineList, k, { numItems: 9 })) as never),
    ];
    if (when === "before") replace();
    answer(jwt({ sub: "ana", org: "b" }));
    const [here, there] = [`ana b undefined in ${SHARD}`, "ana b undefined in org:b"];
    expect(await Promise.all(loads)).toEqual([here, there, [here], [there]]);
    x.ember.close();
  });

  const isMine = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[2] === "same:mine" };

  it.each([false, true])("a loader waiting on the shard of before gets the new one's answer (on the screen: %s)", async (observed) => {
    const x = await screenOf("cached");
    for (const ws of x.server.sockets) ws.hold();
    const wanted = emberQuery(mine, { k: 9 } as never);
    if (observed) new QueryObserver(x.queryClient, wanted).subscribe(() => {});
    const load = x.queryClient.fetchQuery(wanted).then(String, (e: Error) => e.constructor.name);
    // Subscribed on org a's shard, which has not answered, when the organization changes.
    await waitFor(() => expect([...x.server.sockets].some((ws) => ws.sent.some((m) => JSON.stringify(m).includes('"k":9')))).toBe(true));
    const requests = x.server.httpRequests.filter((r) => JSON.stringify(r).includes('"k":9')).length;
    x.ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true });
    expect(await load).toBe("ana b undefined in org:b");
    // (Its subscription's, and no read of its own.)
    expect(x.server.httpRequests.filter((r) => JSON.stringify(r).includes('"k":9')).length).toBe(requests);
    x.ember.close();
  });

  it("what the shard of before answers just as the claim moves is not written", async () => {
    const x = await screenOf("cached");
    for (const ws of x.server.sockets) ws.hold();
    const wanted = emberQuery(mine, { k: 9 } as never);
    const seen: unknown[] = [];
    new QueryObserver(x.queryClient, wanted).subscribe((r) => void seen.push(r.data));
    await waitFor(() => expect([...x.server.sockets].some((ws) => ws.sent.some((m) => JSON.stringify(m).includes('"k":9')))).toBe(true));
    // The answer, and the claims' move before TanStack has written it.
    const eqc = x.eqc as unknown as { push(hash: string, s: unknown): void; claimsChanged(): void };
    const push = eqc.push.bind(eqc);
    eqc.push = (hash, s) => {
      push(hash, s);
      if (hash !== x.eqc.hashKey(wanted.queryKey) || (s as { value?: string }).value !== "ana a undefined in org:a") return;
      const c = x.ember as unknown as { token: string; emitClaims(): void };
      c.token = jwt({ sub: "ana", org: "b" });
      c.emitClaims();
    };
    for (const ws of x.server.sockets) ws.release();
    await waitFor(() => expect(seen.at(-1)).toContain("in org:b"));
    expect(seen.filter((v) => String(v).includes("in org:a"))).toEqual([]);
    x.ember.close();
  });

  it("what somebody new reads over HTTP as their claim moves is not written", async () => {
    const x = await screenOf("cached");
    for (const ws of x.server.sockets) ws.hold();
    let out = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const query = x.ember.query.bind(x.ember) as (...a: unknown[]) => Promise<unknown>;
    (x.ember as unknown as { query: unknown }).query = async (...a: unknown[]) => {
      const first = (a[0] as unknown) === mine && ++out === 1;
      const value = await query(...a);
      if (first) {
        out = 10;
        await held;
      }
      return value;
    };
    x.ember.setAuth(() => jwt({ sub: "bob", org: "a" }));
    await waitFor(() => expect(out).toBe(10));
    x.ember.setAuth(() => jwt({ sub: "bob", org: "b" }), { samePerson: true });
    await (x.ember as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
    release();
    await waitFor(() => expect(x.shown.mine!.at(-1)).toBe("bob b undefined in org:b"));
    expect(x.shown.mine).toEqual(["pending", "bob b undefined in org:b"]);
    x.ember.close();
  });

  it.each(["observed", "cached"] as const)("a read that the app cancels while the new shard is asked does not bring the value of before back (%s)", async (subscribeTo) => {
    const x = await screenOf(subscribeTo);
    const key = emberQuery(mine, {}).queryKey;
    // Org b's shard does not answer.
    const attach = x.server.attach.bind(x.server);
    (x.server as unknown as { attach: unknown }).attach = (ws: Parameters<typeof attach>[0]) => (attach(ws), ws.shard === "org:b" && ws.hold());
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    x.ember.setAuth(() => said, { samePerson: true });
    void x.queryClient.invalidateQueries(isMine);
    answer(jwt({ sub: "ana", org: "b" }));
    await waitFor(() => expect(x.queryClient.getQueryState(key)).toMatchObject({ data: undefined, fetchStatus: "fetching" }));
    await x.queryClient.cancelQueries({ queryKey: key });
    expect(x.queryClient.getQueryState(key)).toMatchObject({ data: undefined, fetchStatus: "idle" });
    for (const ws of x.server.sockets) ws.release();
    await waitFor(() => expect(x.queryClient.getQueryData(key)).toBe("ana b undefined in org:b"));
    x.ember.close();
  });

  it("a loader waiting when the new shard's value is here already gets it, and a query that nobody reads has it", async () => {
    const x = await screenOf("cached");
    const [waits, rests] = [emberQuery(mine, { k: 9 } as never), emberQuery(mine, { k: 8 } as never)];
    await x.queryClient.fetchQuery(rests);
    for (const k of [8, 9]) x.ember.subscribe(mine, { k } as never, { shard: "org:b" }, () => {});
    await waitFor(() => expect([8, 9].map((k) => x.ember.localQueryResult(mine, { k } as never, { shard: "org:b" }).status)).toEqual(["success", "success"]));
    for (const ws of x.server.sockets) ws.hold();
    const load = x.queryClient.fetchQuery(waits).then(String, (e: Error) => e.constructor.name);
    await waitFor(() => expect([...x.server.sockets].some((ws) => ws.held?.length || ws.sent.some((m) => JSON.stringify(m).includes('"k":9') && JSON.stringify(m).includes("sub")))).toBe(true));
    x.ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true });
    expect(await load).toContain("in org:b");
    expect(x.queryClient.getQueryData(rests.queryKey)).toContain("in org:b");
    x.ember.close();
  });

  it.each([["observed", "a"], ["cached", "a"], ["observed", "b"], ["cached", "b"]] as const)("a query read again while the token is on its way ends once it is here, with the value of its claim (%s, org %s)", async (subscribeTo, org) => {
    const x = await screenOf(subscribeTo);
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    await x.queryClient.fetchQuery(emberQuery(mine, {}));
    x.ember.setAuth(() => said, { samePerson: true });
    let ended = 0;
    const again = x.queryClient.invalidateQueries(isMine).then(() => ended++);
    const load = x.queryClient.fetchQuery({ ...emberQuery(mine, {}), staleTime: 0 });
    await Promise.resolve();
    expect([ended, x.shown.mine]).toEqual([0, []]);
    // (`iat`: another token, and the same claims for org a.)
    answer(jwt({ sub: "ana", org, iat: 5 } as Who));
    expect(await load).toBe(`ana ${org} undefined in org:${org}`);
    await again;
    expect(x.shown.mine).toEqual(org === "a" ? [] : ["pending", "ana b undefined in org:b"]);
    expect(x.queryClient.getQueryState(emberQuery(mine, {}).queryKey)).toMatchObject({ status: "success", fetchStatus: "idle" });
    x.ember.close();
  });

  it.each(["observed", "cached"] as const)("a loader is not told what the organization before refused (%s)", async (subscribeTo) => {
    const x = await screenOf(subscribeTo);
    const q = emberQuery(mine, { k: 9 } as never);
    const who = x.server.queries["same:mine"]!;
    x.server.queries["same:mine"] = (db, args, ctx) => {
      if (ctx.shard === "org:a") throw new FakeFunctionError("Forbidden", "not in a");
      return who(db, args, ctx);
    };
    if (subscribeTo === "observed") new QueryObserver(x.queryClient, q).subscribe(() => {});
    await x.queryClient.fetchQuery(q).catch(() => {});
    expect(x.queryClient.getQueryState(q.queryKey)?.status).toBe("error");
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    x.ember.setAuth(() => said, { samePerson: true });
    const load = x.queryClient.ensureQueryData(q);
    answer(jwt({ sub: "ana", org: "b" }));
    expect(await load).toBe("ana b undefined in org:b");
    x.ember.close();
  });

  /** A list of two pages, each named by the org of the token it was read with. */
  async function longList(o: { maxPages?: number } = {}) {
    const x = { hold: undefined as Promise<void> | undefined, said: { sub: "ana", org: "a" } as Who & { exp?: number } };
    const server = new FakeEmberServer({
      ident: true,
      verify: (t) => ({ subject: read(t).sub, claims: { org: read(t).org } }),
      queries: { "same:namedList": (_db, args, ctx) => { const { cursor } = (args as PageArgs).paginationOpts; return { page: [`${String(ctx.identity?.claims?.org)} ${cursor ?? "first"}`], isDone: cursor === "last" || (cursor !== null && !o.maxPages), continueCursor: cursor === null ? "next" : "last" }; } },
    });
    const fetch: typeof globalThis.fetch = async (i, o) => {
      const answer = await server.fetch(i, o);
      await x.hold;
      return answer;
    };
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: () => jwt(x.said) });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember, { ssr: false }).connect(queryClient);
    const list = new InfiniteQueryObserver(queryClient, { ...emberPaginatedQuery(namedList, {}, { numItems: 1 }), ...o });
    const seen = new Set<string>();
    const now = () => (list.getCurrentResult().data as { pages: Page[] } | undefined)?.pages.map((p) => p.page[0]).join(", ");
    list.subscribe(() => void seen.add(now() ?? "-"));
    await waitFor(() => expect(now()).toBe("a first"));
    return Object.assign(x, { server, ember, queryClient, list, seen, now });
  }

  it("one more page, asked for while the list is read again, is not put beside those of before", async () => {
    const x = await longList();
    const { server, ember, list, now, seen } = x;
    let release!: () => void;
    x.hold = new Promise((r) => (release = r));
    const before = server.httpRequests.length;
    ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true });
    await waitFor(() => expect(server.httpRequests.length).toBeGreaterThan(before));
    void list.fetchNextPage();
    await new Promise((r) => setTimeout(r, 5));
    release();
    await waitFor(() => expect(now()).toBe("b first"));
    await list.fetchNextPage();
    expect([now(), [...seen].filter((v) => v.includes("a ") && v.includes("b "))]).toEqual(["b first, b next", []]);
    ember.close();
  });

  it("a screen that asks for more at each render, while none is on its way, does not keep the list from being read", async () => {
    const x = await longList();
    let asked = 0;
    function Feed() {
      // (All of the result is used: rendered at each change of it.)
      const { ...feed } = useInfiniteQuery(emberPaginatedQuery(namedList, {}, { numItems: 1 }));
      // (No list of dependencies. The end of a loop is the test's.)
      useEffect(() => {
        if (atEnd && feed.hasNextPage && !feed.isFetchingNextPage && ++asked < 200) void feed.fetchNextPage();
      });
      return null;
    }
    let atEnd = false;
    render(<QueryClientProvider client={x.queryClient}><Feed /></QueryClientProvider>);
    await waitFor(() => expect(x.queryClient.isFetching()).toBe(0));
    atEnd = true;
    const before = x.server.httpRequests.length;
    let release!: () => void;
    x.hold = new Promise((r) => (release = r));
    x.ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true });
    await waitFor(() => expect(x.now()).toBeUndefined());
    release();
    await waitFor(() => expect(x.now()).toBe("b first, b next"));
    expect([asked < 10, x.server.httpRequests.length - before < 10, [...x.seen].filter((v) => v.includes("a ") && v.includes("b "))]).toEqual([true, true, []]);
    x.ember.close();
  });

  it("the source in use renews its token with another org: a list that the claim does not route loads more", async () => {
    const x = await longList();
    // (A list that the claim routes, so that the change is followed.)
    await x.queryClient.fetchInfiniteQuery(emberPaginatedQuery(mineList, {}, { numItems: 1 })).catch(() => {});
    x.said = { sub: "ana", org: "b" };
    await (x.ember as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
    await x.list.fetchNextPage();
    expect([x.list.getCurrentResult().error, x.now()]).toEqual([null, "a first, b next"]);
    x.ember.close();
  });

  it.each(["another source", "a renewal"])("a list with `maxPages` whose first page is no longer held is read again: %s", async (how) => {
    const x = await longList({ maxPages: 2 });
    await x.queryClient.fetchInfiniteQuery(emberPaginatedQuery(mineList, {}, { numItems: 1 })).catch(() => {});
    await x.list.fetchNextPage();
    await x.list.fetchNextPage();
    expect(x.now()).toBe("a next, a last");
    x.said = { sub: "ana", org: "b" };
    if (how === "another source") x.ember.setAuth(() => jwt(x.said), { samePerson: true });
    else {
      await (x.ember as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
      await x.list.refetch();
    }
    await waitFor(() => expect([x.list.getCurrentResult().error, x.now()]).toEqual([null, "b next, b last"]));
    x.ember.close();
  });

  it("a live query read again by the app before the shard has answered: the value of before does not stay beside the refusal", async () => {
    const x = await adminScreen();
    const key = emberQuery(named, {}).queryKey;
    let again = 0;
    (x.ember as unknown as { onAccessChange(f: () => void): () => void }).onAccessChange(() => void x.queryClient.invalidateQueries({ queryKey: key }).then(() => again++));
    for (const ws of x.server.sockets) ws.hold();
    x.ember.setAuth(() => jwt({ sub: "ana", org: "a", role: "member" }), { samePerson: true });
    // (Answered with the value of before: the shard has said nothing yet.)
    await waitFor(() => expect([again, x.states()[0]]).toEqual([1, ["success", false]]));
    for (const ws of x.server.sockets) ws.release();
    await waitFor(() => expect(x.states()[0]).toEqual(["error", true]));
    x.ember.close();
  });

  it("a list of several pages that is loaded across the change does not mix them", async () => {
    const x = await screenOf();
    const query = x.ember.query.bind(x.ember) as (...a: unknown[]) => Promise<unknown>;
    (x.ember as unknown as { query: unknown }).query = async (...a: unknown[]) => {
      const { cursor } = (a[1] as PageArgs).paginationOpts;
      const page = (await query(...a)) as Page;
      if (cursor === null && page.page[0]!.startsWith("ana a")) queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => x.ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true }))));
      return { ...page, isDone: cursor !== null, continueCursor: "next" };
    };
    const load = () => x.queryClient.fetchInfiniteQuery({ ...emberPaginatedQuery(namedList, {}, { numItems: 5 }), pages: 2, getNextPageParam: (p: Page) => (p.isDone ? null : p.continueCursor) } as never) as Promise<{ pages: Page[] }>;
    const orgs = await load().then((d) => new Set(d.pages.map((p) => p.page[0])), (e: { code: string }) => e.code);
    expect(orgs === "identity_changed" || (orgs as Set<string>).size === 1).toBe(true);
    x.ember.close();
  });

  it("each list on the screen is read again once", async () => {
    const x = await screenOf();
    const lists = () => x.server.httpRequests.filter((r) => JSON.stringify(r).includes("List")).length;
    const before = lists();
    x.ember.setAuth(() => jwt({ sub: "ana", org: "b" }), { samePerson: true });
    await waitFor(() => expect([x.shown.mineList!.at(-1), x.shown.namedList!.at(-1)]).toEqual(["ana b undefined in org:b", `ana b undefined in ${SHARD}`]));
    expect(lists() - before).toBe(2);
    x.ember.close();
  });

  it("a value of the server's render stays while the first token is on its way", async () => {
    const server = new FakeEmberServer({ ident: true, verify: (t) => ({ subject: read(t).sub, claims: { org: read(t).org } }), queries: { "same:mine": () => "of the shard" } });
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, auth: () => said });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember, { ssr: false }).connect(queryClient);
    queryClient.setQueryData(emberQuery(mine, {}).queryKey, "of the page");
    const seen: unknown[] = ["of the page"];
    new QueryObserver(queryClient, emberQuery(mine, {})).subscribe((r) => void (seen.at(-1) !== r.data && seen.push(r.data)));
    answer(jwt({ sub: "ana", org: "a" }));
    await waitFor(() => expect(seen.at(-1)).toBe("of the shard"));
    expect(seen).not.toContain(undefined);
    ember.close();
  });

  it("a token that grants the same: nothing is read again, and what nobody shows stays", async () => {
    const x = await screenOf();
    const requests = x.server.httpRequests.length;
    x.ember.setAuth(() => jwt({ sub: "ana", org: "a", iat: 5 } as Who), { samePerson: true });
    expect(await x.ember.query(named, { k: 2 }, { transport: "http" })).toBe(`ana a undefined in ${SHARD}`);
    await new Promise((r) => setTimeout(r, 5));
    expect([x.shown, x.held(), x.server.httpRequests.length]).toEqual([{ mine: [], named: [], mineList: [], namedList: [] }, [true, true], requests + 1]);
    x.ember.close();
  });

  it("it was somebody else: nothing of ana's is shown once the source says so, nor after `disconnect` anything done", async () => {
    const x = await screenOf();
    x.ember.setAuth(() => jwt({ sub: "bob", org: "a" }), { samePerson: true });
    await waitFor(() => expect(Object.values(x.shown).map((v) => v.at(-1)?.split(" ")[0])).toEqual(["bob", "bob", "bob", "bob"]));
    expect([Object.values(x.shown).flat().filter((v) => v.startsWith("ana")), x.held()]).toEqual([[], [false, false]]);
    x.eqc.disconnect();
    expect((x.ember as unknown as { accessListeners: Set<unknown> }).accessListeners.size).toBe(0);
    const before = x.queryClient.getQueryCache().getAll().length;
    x.ember.setAuth(() => jwt({ sub: "bob", org: "c" }), { samePerson: true });
    await x.ember.query(named, { k: 3 }, { transport: "http" });
    expect(x.queryClient.getQueryCache().getAll()).toHaveLength(before);
    x.ember.close();
  });
});

describe("identity change (CWE-524): observed queries keep nothing of the previous identity", () => {
  const secret = unsafeRef<"query">("me:secret");
  const jwt = (sub: string) => `x.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.y`;
  function identitySetup() {
    const server = new FakeEmberServer({
      verify: (token) => ({ subject: (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string }).sub }),
      queries: {
        "me:secret": (_db, _args, ctx) => {
          if (!ctx.identity) throw new FakeFunctionError("Unauthenticated", "sign in");
          return `secret of ${ctx.identity.subject}`;
        },
      },
    });
    let failHttp = false;
    const fetch: typeof globalThis.fetch = (input, init) => (failHttp ? Promise.reject(new TypeError("offline")) : server.fetch(input, init));
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: () => jwt("ana") });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember).connect(queryClient);
    const shown: string[] = [];
    function Secret() {
      const { data, status, error } = useQuery(emberQuery(secret, {}));
      const text = status === "success" ? String(data) : status === "error" ? `error:${(error as { code?: string }).code}${data ? `+${String(data)}` : ""}` : status;
      shown.push(text);
      return <div data-testid="secret">{text}</div>;
    }
    const wrap = () => render(<QueryClientProvider client={queryClient}>{<Secret />}</QueryClientProvider>);
    const key = emberQuery(secret, {}).queryKey;
    return { server, ember, queryClient, wrap, shown, key, offline: () => (failHttp = true) };
  }

  it("sign-out whose anonymous refresh fails: the previous identity's value is gone, not kept next to the error", async () => {
    const { ember, queryClient, wrap, shown, key } = identitySetup();
    wrap();
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("secret of ana"));
    shown.length = 0;
    act(() => ember.clearAuth());
    expect(queryClient.getQueryData(key)).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("error:Unauthenticated"));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(shown.filter((t) => t.includes("ana"))).toEqual([]);
    // A refetch does not bring the previous identity's snapshot back either.
    await act(async () => void (await queryClient.refetchQueries({ queryKey: key }).catch(() => undefined)));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    ember.close();
  });

  it("an account switch with no refresh arriving (offline): nothing of the previous identity, then the new one's value", async () => {
    const { server, ember, queryClient, wrap, shown, key, offline } = identitySetup();
    wrap();
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("secret of ana"));
    shown.length = 0;
    // The socket's answers wait, and HTTP fails: no value for Bob arrives.
    for (const s of server.sockets) s.hold();
    offline();
    await act(async () => ember.setAuth(() => jwt("bob")));
    await act(async () => void (await queryClient.refetchQueries({ queryKey: key }).catch(() => undefined)));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(shown.filter((t) => t.includes("ana"))).toEqual([]);
    // Bob's snapshot reaches the cache through the subscription that stayed.
    for (const s of server.sockets) s.release();
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("secret of bob"));
    expect(shown.filter((t) => t.includes("ana"))).toEqual([]);
    ember.close();
  });

  it.each(["bob", "ana"])("another source, said to be another person's (`EmberAuthProvider`, #1122): no write brings the previous identity back while that source is asked (it answers %s)", async (next) => {
    let n = 1;
    const server = new FakeEmberServer({
      verify: (token) => ({ subject: (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string }).sub }),
      queries: { "me:secret": (db, _args, ctx) => (db.where("bumps", "k", "k"), `${ctx.identity?.subject} #${n}`) },
      mutations: { "me:bump": (db) => (n++, db.insert("bumps", { k: "k" })) },
    });
    const open = (auth: () => string) => new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth });
    const [ember, other] = [open(() => jwt("ana")), open(() => jwt("eva"))];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember, { ssr: false }).connect(queryClient);
    const watch = (options?: { shard: string }) => {
      const seen: unknown[] = [];
      new QueryObserver(queryClient, emberQuery(secret, {}, options)).subscribe((r) => void (seen.at(-1) !== r.data && seen.push(r.data)));
      return seen;
    };
    // What the client itself has goes too: somebody else holds a subscription on it, and hands it to who comes.
    const held: unknown[] = [];
    ember.subscribe(secret, {}, undefined, (s) => void held.push(s.value));
    const seen = watch();
    await waitFor(() => expect(seen).toEqual(["ana #1"]));
    let answer!: (t: string) => void;
    const said = new Promise<string>((r) => (answer = r));
    ember.setAuth(() => said, { otherPerson: true });
    const bump = unsafeRef<"mutation">("me:bump");
    // (One more after it: the frame of the last but one is here before the last is answered.)
    await other.mutation(bump, {});
    await other.mutation(bump, {});
    const late = watch({ shard: SHARD });
    await other.mutation(bump, {});
    expect([seen, late, held]).toEqual([["ana #1", undefined], [], ["ana #1", undefined]]);
    answer(jwt(next));
    await waitFor(() => expect([seen.at(-1), late.at(-1)]).toEqual([`${next} #4`, `${next} #4`]));
    expect(seen).toEqual(["ana #1", undefined, `${next} #4`]);
    await other.mutation(bump, {});
    await waitFor(() => expect(seen.at(-1)).toBe(`${next} #5`));
    ember.close();
    other.close();
  });

  it("a newer snapshot that arrives while the HTTP read after a switch is out wins over that (older) HTTP answer", async () => {
    let n = 1;
    const server = new FakeEmberServer({
      verify: (token) => ({ subject: (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string }).sub }),
      queries: {
        "me:secret": (db, _args, ctx) => {
          db.where("bumps", "k", "k");
          return `${ctx.identity?.subject} #${n}`;
        },
      },
      mutations: {
        "me:bump": (db) => {
          n++;
          db.insert("bumps", { k: "k" });
        },
      },
    });
    let gate: (() => void) | null = null;
    let held = 0;
    // The HTTP query is answered now (#1) but handed back only when the gate opens.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (new URL(String(input)).pathname.startsWith("/api/query") && gate === null && held === 0) {
        held++;
        await new Promise<void>((r) => (gate = r));
      }
      return res;
    };
    const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: () => jwt("ana") });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    new EmberQueryClient(ember).connect(queryClient);
    function Secret() {
      const { data, status } = useQuery(emberQuery(secret, {}));
      return <div data-testid="secret">{status === "success" ? String(data) : status}</div>;
    }
    render(<QueryClientProvider client={queryClient}><Secret /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("ana #1"));
    // A new source for the same user: the read goes over HTTP (answered #1, held back) ...
    act(() => ember.setAuth(() => jwt("ana")));
    await waitFor(() => expect(gate).not.toBeNull());
    // ... while the subscription delivers #2.
    await act(async () => void (await ember.mutation(unsafeRef<"mutation">("me:bump"), {})));
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("ana #2"));
    await act(async () => {
      gate!();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByTestId("secret").textContent).toBe("ana #2");
    expect(queryClient.getQueryData(emberQuery(secret, {}).queryKey)).toBe("ana #2");
    ember.close();
  });

  it("a new source for the same user (no new snapshot: the shard sees a renewal): the value comes back over HTTP", async () => {
    const { server, ember, queryClient, wrap, key } = identitySetup();
    wrap();
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("secret of ana"));
    const before = server.httpRequests.length;
    act(() => ember.setAuth(() => jwt("ana")));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId("secret").textContent).toBe("secret of ana"));
    expect(server.httpRequests.slice(before).map((r) => r.authorization)).toContain(`Bearer ${jwt("ana")}`);
    ember.close();
  });
});

describe('subscribeTo: "cached"', () => {
  const q = emberQuery(api.messages.list, { channel: "a" });

  it("a query is live from ensureQueryData on, without an observer, until it leaves the cache", async () => {
    const { server, ember, queryClient, eqc } = setup(undefined, { subscribeTo: "cached", unsubscribeGraceMs: 0 });
    expect(await queryClient.ensureQueryData(q)).toEqual([]);
    expect(eqc.subscriptionCount).toBe(1);
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" });
    await waitFor(() => expect(queryClient.getQueryData(q.queryKey)).toEqual(["hi"]));
    // An observer comes and goes: the same subscription.
    const off = new QueryObserver(queryClient, q).subscribe(() => {});
    off();
    await new Promise((r) => setTimeout(r, 20));
    expect(eqc.subscriptionCount).toBe(1);
    expect(server.open(SHARD)[0]!.sent.filter((m) => m !== "ping" && m.t === "sub")).toHaveLength(1);
    queryClient.removeQueries({ queryKey: q.queryKey });
    expect(eqc.subscriptionCount).toBe(0);
    await waitFor(() => expect(server.subscriptionCount()).toBe(0));
    ember.close();
  });

  it("what the QueryClient held before `connect` is live too; one hydrated and removed at once is not", async () => {
    const { ember, queryClient, eqc } = setup(undefined, { subscribeTo: "cached" });
    const from = new QueryClient();
    from.setQueryDefaults(q.queryKey, { queryKeyHashFn: emberQueryKeyHashFn });
    from.setQueryData(q.queryKey, ["old"]);
    hydrate(queryClient, dehydrate(from));
    queryClient.removeQueries({ queryKey: q.queryKey });
    await new Promise((r) => setTimeout(r, 5));
    expect(eqc.subscriptionCount).toBe(0);
    const second = new EmberQueryClient(ember, { subscribeTo: "cached" }).connect(from);
    expect(second.subscriptionCount).toBe(1);
    await waitFor(() => expect(from.getQueryData(q.queryKey)).toEqual([]));
    from.clear();
    ember.close();
  });

  it("the default subscribes to nothing without an observer", async () => {
    const { ember, queryClient, eqc } = setup();
    await queryClient.ensureQueryData(q);
    expect(eqc.subscriptionCount).toBe(0);
    ember.close();
  });

  it("a hydrated query resumes from its value, before a component observes it", async () => {
    const first = setup(undefined, { ident: true });
    await prefetchEmberQuery(first.queryClient, first.ember, api.messages.list, { channel: "a" });
    const state = dehydrate(first.queryClient);
    const { ember, queryClient } = setup(undefined, { subscribeTo: "cached" });
    const handed: unknown[] = [];
    ember.hydrate = ((...h: unknown[]) => void handed.push(...h)) as never;
    hydrate(queryClient, state);
    await waitFor(() => expect(handed).toMatchObject([{ fn: "messages:list", value: [] }]));
    // What it resumed from is used up: the query alone is left.
    expect(queryClient.getQueryCache().getAll().map((x) => x.queryKey[0])).toEqual(["ember"]);
    first.ember.close();
    ember.close();
  });

  it("a hydrated query of a function nobody named here yet is the shard's it was read from, refetched too", async () => {
    const from = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: emberQueryKeyHashFn } } });
    const key: EmberQueryKey = ["ember", null, "messages:elsewhere", {}];
    from.setQueryData(key, 7);
    from.setQueryData(emberHydrationKey(key), { shard: "org:other", version: 1, epoch: "e", ik: "anon", fp: "of another value" });
    const { server, ember, queryClient, eqc } = setup(undefined, { subscribeTo: "cached" });
    hydrate(queryClient, dehydrate(from));
    await waitFor(() => expect(queryClient.getQueryData(key)).toBe(0));
    expect([server.subscriptionCount("org:other"), server.subscriptionCount(SHARD)]).toEqual([1, 0]);
    expect(await queryClient.fetchQuery({ queryKey: key, queryFn: (ctx) => eqc.fetch(ctx.queryKey), staleTime: 0 })).toBe(0);
    ember.close();
  });

  describe("a `fromAuth` query hydrated before anybody named its function", () => {
    let n = 0;
    const jwt = (sub: string, org: string) => `x.${Buffer.from(JSON.stringify({ sub, org, exp: 4_000_000_000, n: ++n })).toString("base64url")}.y`;
    const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; org: string };
    /** Hydrated from the server's read in org a, by ana. */
    function hydrated(defaultShard?: string, meta = true) {
      // (A name nobody used yet.)
      const fn = `notes:mine${++n}`;
      const server = new FakeEmberServer({
        ident: true,
        verify: (t) => ({ subject: claims(t).sub, claims: { org: claims(t).org } }),
        queries: {
          // As the runtime: the claim's shard, or refused.
          [fn]: (_db, _args, ctx) => {
            if (ctx.shard !== `org:${(ctx.identity as unknown as { claims?: { org?: string } } | null)?.claims?.org}`) throw new FakeFunctionError("WrongShard", "wrong shard");
            return `${ctx.shard} ${ctx.identity!.subject}`;
          },
        },
        mutations: {},
      });
      const token = { now: jwt("ana", "a") };
      const ember = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, auth: () => token.now, onError: () => {}, ...(defaultShard && { defaultShard }), backoff: { initialMs: 5, maxMs: 10 } });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const eqc = new EmberQueryClient(ember, { ssr: false, subscribeTo: "cached" }).connect(queryClient);
      const ref = makeFunctionReference<"query", Record<string, never>, string>(fn);
      (ref as unknown as Record<symbol, unknown>)[FUNCTION_SHARD] = { kind: "org", fromClaim: "org" };
      const key: EmberQueryKey = ["ember", null, fn, {}];
      const from = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: emberQueryKeyHashFn } } });
      from.setQueryData(key, "of the server");
      if (meta) from.setQueryData(emberHydrationKey(key), { shard: "org:a", version: 1, epoch: "e", ik: "anon", fp: "of another value" });
      hydrate(queryClient, dehydrate(from));
      const options = () => emberQuery(ref, {});
      const mount = () => new QueryObserver(queryClient, options()).subscribe(() => {});
      const state = () => [queryClient.getQueryState(key)?.status, queryClient.getQueryData(key)];
      const move = (how: string) => {
        token.now = jwt(how === "setAuth, bob" ? "bob" : "ana", "b");
        if (how === "the source") return (ember as unknown as { reauthAll(): Promise<void> }).reauthAll();
        ember.setAuth(() => token.now);
      };
      return { server, ember, queryClient, eqc, key, options, mount, state, move };
    }
    const moves = [["the source", "ana"], ["setAuth, the same user", "ana"], ["setAuth, bob", "bob"]] as const;

    it.each(moves.flatMap(([how, who]) => [[how, who, undefined], [how, who, "org:default"]] as const))("mounted, then the token's org changes (%s): it follows the claim (%s, default shard %s)", async (how, who, defaultShard) => {
      const x = hydrated(defaultShard);
      await waitFor(() => expect(x.state()).toEqual(["success", "org:a ana"]));
      const off = x.mount();
      await x.move(how);
      await waitFor(() => expect(x.state()).toEqual(["success", `org:b ${who}`]));
      expect([x.server.subscriptionCount("org:a"), x.server.subscriptionCount("org:b"), x.eqc.subscriptionCount]).toEqual([0, 1, 1]);
      off();
      x.ember.close();
    });

    it.each(moves)("the org changes first (%s), and then it mounts: the same (%s)", async (how, who) => {
      const x = hydrated();
      await waitFor(() => expect(x.state()).toEqual(["success", "org:a ana"]));
      await x.move(how);
      await new Promise((r) => setTimeout(r, 20));
      const off = x.mount();
      await waitFor(() => expect(x.state()).toEqual(["success", `org:b ${who}`]));
      off();
      x.ember.close();
    });

    it("restored with nothing that says where it was read: the client's default shard until its function is named", async () => {
      const x = hydrated("org:default", false);
      await waitFor(() => expect(x.server.subscriptionCount("org:default")).toBe(1));
      const off = x.mount();
      await waitFor(() => expect(x.state()).toEqual(["success", "org:a ana"]));
      expect(x.server.subscriptionCount("org:default")).toBe(0);
      off();
      x.ember.close();
    });

    it("a loader that names the function moves it too, and only once", async () => {
      const x = hydrated();
      await waitFor(() => expect(x.state()).toEqual(["success", "org:a ana"]));
      await x.move("the source");
      const subscribe = vi.spyOn(x.ember, "subscribe");
      const load = () => x.queryClient.fetchQuery({ ...x.options(), staleTime: 0 });
      expect(await load()).toBe("org:b ana");
      expect(await load()).toBe("org:b ana");
      x.mount()();
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect([x.server.subscriptionCount("org:a"), x.server.subscriptionCount("org:b")]).toEqual([0, 1]);
      x.ember.close();
    });

    it("a renewal does not answer a loader with what the guessed shard said", async () => {
      const x = hydrated("org:default", false);
      await waitFor(() => expect(x.state()[0]).toBe("error")); // that shard's refusal
      const attach = x.server.attach.bind(x.server);
      (x.server as unknown as { attach: unknown }).attach = (ws: Parameters<typeof attach>[0]) => (attach(ws), ws.hold());
      const load = x.queryClient.fetchQuery({ ...x.options(), staleTime: 0 }).catch(String);
      // The same claims, while org a's shard has not answered.
      await (x.ember as unknown as { reauthAll(): Promise<void> }).reauthAll();
      x.ember.setAuth(() => jwt("ana", "a"), { samePerson: true });
      await (x.ember as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
      await waitFor(() => expect(x.server.sockets.size).toBeGreaterThan(1));
      for (const ws of x.server.sockets) ws.release();
      expect(await load).toBe("org:a ana");
      x.ember.close();
    });

    it("refetched by a key that nobody's `emberQuery` built, and removed while it waits: read where the server read it", async () => {
      const x = hydrated("org:default");
      await Promise.resolve();
      expect(x.eqc.subscriptionCount).toBe(1);
      const read = x.eqc.fetch(x.key);
      x.queryClient.removeQueries({ queryKey: x.key });
      expect(await read).toBe("org:a ana");
      x.ember.close();
    });
  });
});

describe("readKey: queries under keys of another format", () => {
  type Key = readonly ["convexQuery", string, Record<string, unknown> | "skip"];
  /** Counts how often it is asked. */
  function format() {
    let asked = 0;
    const readKey = (key: readonly unknown[]): EmberQueryKey | undefined => {
      asked++;
      const [tag, name, args] = key as Key;
      return tag === "convexQuery" ? emberQuery(unsafeRef<"query">(name), args).queryKey : undefined;
    };
    return { readKey, asked: () => asked };
  }
  const key = (channel: string): Key => ["convexQuery", "messages:list", { channel }];

  it("they load and stay live under their own key; other keys are left alone", async () => {
    const f = format();
    const { server, ember, queryClient, eqc, wrap } = setup(undefined, { readKey: f.readKey });
    const options = { queryKey: key("a"), queryFn: (ctx: { queryKey: readonly unknown[] }) => eqc.fetch(ctx.queryKey) as Promise<string[]>, staleTime: Infinity };
    function Show() {
      return <div data-testid="x">{useQuery(options).data?.join() ?? "loading"}</div>;
    }
    wrap(<Show />);
    await waitFor(() => expect(screen.getByTestId("x").textContent).toBe(""));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" }));
    await waitFor(() => expect(screen.getByTestId("x").textContent).toBe("hi"));
    expect(queryClient.getQueryData(key("a"))).toEqual(["hi"]);
    const n = f.asked();
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "there" }));
    await waitFor(() => expect(screen.getByTestId("x").textContent).toBe("hi,there"));
    expect(f.asked()).toBe(n);
    expect(await queryClient.fetchQuery({ queryKey: ["mine", 1], queryFn: () => "mine" })).toBe("mine");
    expect(eqc.subscriptionCount).toBe(1);
    await expect(eqc.fetch(["mine", 1])).rejects.toThrow(/not an ember query key/);
    ember.close();
  });

  it("bigint and bytes hash, whatever the order of the args; skip is not subscribed", async () => {
    const { ember, queryClient, eqc } = setup(undefined, { readKey: format().readKey, subscribeTo: "cached" });
    const of = (args: Record<string, unknown> | "skip") => ["convexQuery", "messages:blob", args];
    expect(eqc.hashKey(of({ b: 1n, a: new Uint8Array([1]) }))).toBe(eqc.hashKey(of({ a: new Uint8Array([1]), b: 1n })));
    expect(eqc.hashKey(of({ a: 1n }))).not.toBe(eqc.hashKey(of({ a: 1 })));
    expect(eqc.hashKey(["mine", { b: 1, a: 2 }])).toBe(eqc.hashKey(["mine", { a: 2, b: 1 }]));
    queryClient.setQueryData(of("skip"), null);
    expect(eqc.subscriptionCount).toBe(0);
    // The QueryClient hashes them so by itself; an equal key read meanwhile waits for the same subscription.
    let subscribed = 0;
    const subscribe = ember.subscribe.bind(ember) as (...a: unknown[]) => () => void;
    ember.subscribe = ((...a: unknown[]) => (subscribed++, subscribe(...a))) as never;
    const both = await Promise.all([queryClient.fetchQuery({ queryKey: of({ a: 1n }), queryFn: (ctx) => eqc.fetch(ctx.queryKey) }), eqc.fetch(of({ a: 1n }))]);
    expect(both).toEqual(Array(2).fill({ n: 7n, bytes: new Uint8Array([1, 2, 3]) }));
    expect([subscribed, eqc.subscriptionCount]).toEqual([1, 1]);
    ember.close();
  });

  it("sign-out leaves nothing of them, as with ember keys", async () => {
    const { ember, queryClient, eqc } = setup(undefined, { readKey: format().readKey });
    ember.setAuth(() => "user:ana:4000000000");
    await queryClient.fetchQuery({ queryKey: key("a"), queryFn: (ctx) => eqc.fetch(ctx.queryKey) });
    queryClient.setQueryData(["mine"], 1);
    ember.clearAuth();
    expect(queryClient.getQueryCache().getAll().map((x) => x.queryKey[0])).toEqual(["mine"]);
    ember.close();
  });

  it("an observed one shows nothing of the previous identity, as with ember keys", async () => {
    const { server, ember, queryClient, eqc } = setup(undefined, { readKey: format().readKey });
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" });
    ember.setAuth(() => "user:ana:4000000000");
    const seen: unknown[] = [];
    const off = new QueryObserver<unknown>(queryClient, { queryKey: key("a"), queryFn: (ctx) => eqc.fetch(ctx.queryKey), staleTime: Infinity }).subscribe((r) => seen.push(r.data));
    await waitFor(() => expect(seen.at(-1)).toEqual(["hi"]));
    ember.setAuth(() => "user:bob:4000000000");
    expect(queryClient.getQueryData(key("a"))).toBeUndefined();
    await waitFor(() => expect(seen.at(-1)).toBeUndefined());
    await waitFor(() => expect(seen.at(-1)).toEqual(["hi"]));
    off();
    ember.close();
  });

  it("on a server they are fetched over HTTP, and the browser resumes from them", async () => {
    const server = setup(undefined, { ident: true, readKey: format().readKey, ssr: true });
    await server.queryClient.prefetchQuery({ queryKey: key("a"), queryFn: (ctx) => server.eqc.fetch(ctx.queryKey) });
    expect(server.server.history).toHaveLength(0);
    const { ember, queryClient } = setup(undefined, { readKey: format().readKey });
    const handed: unknown[] = [];
    ember.hydrate = ((...h: unknown[]) => void handed.push(...h)) as never;
    hydrate(queryClient, dehydrate(server.queryClient));
    const off = new QueryObserver(queryClient, { queryKey: key("a"), staleTime: Infinity }).subscribe(() => {});
    expect(handed).toMatchObject([{ fn: "messages:list", args: { channel: "a" }, value: [] }]);
    off();
    server.ember.close();
    ember.close();
  });
});

describe("a component that watches the connection beside one that reads a query", () => {
  // `client.subscribe` tells of the connection in the same call, and React warns of a component that is updated while another renders.
  function Connection({ ember }: { ember: EmberClient }) {
    const state = useSyncExternalStore((l) => ember.onConnectionStateChange(l), () => ember.connectionState());
    return <div data-testid="open">{String(state.connected && state.hasEverConnected)}</div>;
  }
  function Suspended() {
    const { data } = useSuspenseQuery(emberQuery(api.messages.list, { channel: "a" }) as unknown as UseSuspenseQueryOptions<string[]>);
    return <div data-testid="list">{data.join(",") || "empty"}</div>;
  }
  it.each([
    ["observed", "useQuery", <List channel="a" />],
    ["cached", "useQuery", <List channel="a" />],
    ["observed", "useSuspenseQuery", <Suspended />],
    ["cached", "useSuspenseQuery", <Suspended />],
  ] as const)("subscribeTo %s, %s: React does not warn", async (subscribeTo, _hook, list) => {
    const warned = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { ember, wrap, eqc, queryClient } = setup(undefined, { subscribeTo });
      const ui = (show: boolean) => (
        <>
          <Connection ember={ember} />
          <Suspense fallback="...">{show && list}</Suspense>
        </>
      );
      // The watcher first: only a mounted one can be updated.
      const view = wrap(ui(false));
      view.rerender(<QueryClientProvider client={queryClient}>{ui(true)}</QueryClientProvider>);
      await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
      await waitFor(() => expect(screen.getByTestId("open").textContent).toBe("true"));
      expect(warned.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("while rendering a different component"))).toEqual([]);
      eqc.disconnect();
      ember.close();
    } finally {
      warned.mockRestore();
    }
  });
});
