import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Component, StrictMode, Suspense, useState, type ReactNode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberClient, anyApi, unsafeRef, type FunctionReference } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { EmberProvider, useClaim, useConnectionState, useMutation, usePaginatedQuery, useQueries, useQuery, useQuerySnapshot, useSuspenseQuery, type PaginationResult } from "../src/index.ts";

const SHARD = "org:acme";

const api = anyApi as unknown as {
  messages: {
    list: FunctionReference<"query", "public", { channel: string }, string[]>;
    paged: FunctionReference<"query", "public", { channel: string; paginationOpts: { numItems: number; cursor: string | null } }, PaginationResult<string>>;
    feed: FunctionReference<"query", "public", { channel: string; paginationOpts: { numItems: number; cursor: string | null; endCursor?: string | null } }, PaginationResult<{ _id: string; n: number }>>;
    send: FunctionReference<"mutation", "public", { channel: string; body: string }, string>;
  };
};

function setup() {
  const server = new FakeEmberServer({
    queries: {
      "messages:list": (db, { channel }) => db.where<{ body: string }>("messages", "channel", channel).map((m) => m.body),
      "messages:paged": (db, { channel, paginationOpts }) => {
        const all = db.where<{ body: string }>("messages", "channel", channel).map((m) => m.body);
        const start = paginationOpts.cursor ? Number(paginationOpts.cursor) : 0;
        const end = start + paginationOpts.numItems;
        return { page: all.slice(start, end), isDone: end >= all.length, continueCursor: end >= all.length ? null : String(end) };
      },
      // Cursor pagination as `.paginate()` does it (cursor = the key of a row, `endCursor` pins a page), newest first.
      "messages:feed": (db, { channel, paginationOpts: o }) => {
        const all = db.where<{ _id: string; n: number }>("messages", "channel", channel).sort((a, b) => b.n - a.n);
        const rest = o.cursor === "e" ? [] : o.cursor ? all.filter((d) => d.n < Number(o.cursor)) : all;
        if (o.endCursor) return { page: o.endCursor === "e" ? rest : rest.filter((d) => d.n >= Number(o.endCursor)), isDone: o.endCursor === "e", continueCursor: o.endCursor };
        if (rest.length > o.numItems) return { page: rest.slice(0, o.numItems), isDone: false, continueCursor: String(rest[o.numItems - 1]!.n) };
        return { page: rest, isDone: true, continueCursor: "e" };
      },
      "boom:q": () => {
        throw new FakeFunctionError("nope", "exploded");
      },
    },
    mutations: {
      "messages:post": (db, { channel, n }) => db.insert("messages", { channel, n }),
      "messages:send": (db, { channel, body }) => {
        if (body === "fail") throw new FakeFunctionError("invalid", "no");
        return db.insert("messages", { channel, body });
      },
    },
  });
  const client = new EmberClient({
    url: "https://ember.test",
    WebSocket: server.WebSocket,
    fetch: server.fetch,
    connectivity: null,
    heartbeat: false,
    defaultShard: SHARD,
    backoff: { initialMs: 5, maxMs: 10 },
  });
  const wrap = (ui: ReactNode) => render(<EmberProvider client={client}>{ui}</EmberProvider>);
  return { server, client, wrap };
}

afterEach(() => cleanup());

function List({ channel }: { channel: string }) {
  const msgs = useQuery(api.messages.list, { channel });
  return <div data-testid="list">{msgs === undefined ? "loading" : msgs.join(",") || "empty"}</div>;
}

describe("useQuery", () => {
  it("renders loading, then the value, then live updates", async () => {
    const { server, client, wrap } = setup();
    wrap(<List channel="a" />);
    expect(screen.getByTestId("list").textContent).toBe("loading");
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" }));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("hi"));
    client.close();
  });

  it("dedups the subscription across components and survives StrictMode", async () => {
    const { server, client, wrap } = setup();
    wrap(
      <StrictMode>
        <List channel="d" />
        <List channel="d" />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getAllByTestId("list").map((e) => e.textContent)).toEqual(["empty", "empty"]));
    expect(server.subscriptionCount()).toBe(1);
    const subs = server.open()[0]!.sent.filter((m) => m !== "ping" && m.t === "sub");
    expect(subs.length).toBe(1);
    client.close();
  });

  it("'skip' subscribes to nothing; changing args switches subscription", async () => {
    const { server, client, wrap } = setup();
    function Maybe() {
      const [ch, setCh] = useState<string | null>(null);
      const v = useQuery(api.messages.list, ch === null ? "skip" : { channel: ch });
      return (
        <button data-testid="b" onClick={() => setCh(ch === null ? "x" : "y")}>
          {v === undefined ? "none" : `${ch}:${v.length}`}
        </button>
      );
    }
    wrap(<Maybe />);
    await new Promise((r) => setTimeout(r, 10));
    expect(server.history.length).toBe(0);
    act(() => screen.getByTestId("b").click());
    await waitFor(() => expect(screen.getByTestId("b").textContent).toBe("x:0"));
    act(() => screen.getByTestId("b").click());
    await waitFor(() => expect(screen.getByTestId("b").textContent).toBe("y:0"));
    await waitFor(() => expect(server.subscriptionCount()).toBe(1));
    client.close();
  });

  it("throws query errors to the error boundary", async () => {
    const { client, wrap } = setup();
    class Boundary extends Component<{ children: ReactNode }, { e: Error | null }> {
      override state = { e: null as Error | null };
      static getDerivedStateFromError(e: Error) {
        return { e };
      }
      override render() {
        return this.state.e ? <div data-testid="err">{(this.state.e as { code?: string }).code}</div> : this.props.children;
      }
    }
    function Boom() {
      useQuery(unsafeRef<"query">("boom:q"), {});
      return null;
    }
    const orig = console.error;
    console.error = () => {};
    try {
      wrap(
        <Boundary>
          <Boom />
        </Boundary>,
      );
      await waitFor(() => expect(screen.getByTestId("err").textContent).toBe("nope"));
    } finally {
      console.error = orig;
    }
    client.close();
  });
});

describe("hydration", () => {
  it("hydrate() shows in getSnapshot (one stable object) and the browser hydrates the server's HTML without a loading flash", async () => {
    const { server, client } = setup();
    server.mutateDirect(SHARD, "messages:send", { channel: "h", body: "from ssr" });
    const entry = await client.fetchForHydration(api.messages.list, { channel: "h" });
    const fresh = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD });
    const w = fresh.watchQuery(api.messages.list, { channel: "h" });
    expect(w.getSnapshot().status).toBe("loading");
    fresh.hydrate(entry);
    const snap = w.getSnapshot();
    expect(snap).toMatchObject({ status: "success", value: ["from ssr"] });
    expect(w.getSnapshot()).toBe(snap);
    // Hydrating the same entry again (a hydrate() in render) keeps the object.
    fresh.hydrate(entry);
    expect(w.getSnapshot()).toBe(snap);
    const seen: string[] = [];
    function Seen() {
      const msgs = useQuery(api.messages.list, { channel: "h" });
      const text = msgs === undefined ? "loading" : msgs.join(",");
      seen.push(text);
      return <div data-testid="h">{text}</div>;
    }
    const container = document.createElement("div");
    container.innerHTML = renderToString(
      <EmberProvider client={fresh}>
        <Seen />
      </EmberProvider>,
    );
    expect(container.textContent).toBe("from ssr");
    document.body.appendChild(container);
    const errors = vi.spyOn(console, "error");
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(
        container,
        <EmberProvider client={fresh}>
          <Seen />
        </EmberProvider>,
      );
    });
    // Subscribed from the hydrated value: the same snapshot, so React rendered nothing else.
    expect(w.getSnapshot()).toBe(snap);
    expect(seen).not.toContain("loading");
    expect(container.textContent).toBe("from ssr");
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "h", body: "live" }));
    await waitFor(() => expect(container.textContent).toBe("from ssr,live"));
    act(() => root!.unmount());
    container.remove();
    fresh.close();
    client.close();
  });
});

describe("useMutation", () => {
  it("withOptimisticUpdate shows the change at once, then the confirmed value; rejection rolls back", async () => {
    const { server, client, wrap } = setup();
    let send!: ReturnType<typeof useMutation<typeof api.messages.send>>;
    function App() {
      send = useMutation(api.messages.send).withOptimisticUpdate((store, args) => {
        const cur = store.getQuery(api.messages.list, { channel: args.channel });
        if (cur) store.setQuery(api.messages.list, { channel: args.channel }, [...cur, `${args.body}*`]);
      });
      return <List channel="m" />;
    }
    wrap(<App />);
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("empty"));
    server.open()[0]!.holdIncoming();
    let p!: Promise<string>;
    act(() => {
      p = send({ channel: "m", body: "yo" });
    });
    expect(screen.getByTestId("list").textContent).toBe("yo*");
    server.open()[0]!.releaseIncoming();
    await act(async () => void (await p));
    await waitFor(() => expect(screen.getByTestId("list").textContent).toBe("yo"));

    let failed: unknown;
    await act(async () => {
      failed = await send({ channel: "m", body: "fail" }).catch((e) => e);
    });
    expect(failed).toMatchObject({ code: "invalid" });
    expect(screen.getByTestId("list").textContent).toBe("yo");
    client.close();
  });
});

describe("useConnectionState", () => {
  it("tracks the shard socket and pending mutations", async () => {
    const { server, client, wrap } = setup();
    function Status() {
      const s = useConnectionState();
      return <div data-testid="s">{`${s.shards[SHARD] ?? "none"}/${s.pendingMutations}`}</div>;
    }
    wrap(
      <>
        <Status />
        <List channel="c" />
      </>,
    );
    await waitFor(() => expect(screen.getByTestId("s").textContent).toBe("open/0"));
    act(() => server.dropAll());
    await waitFor(() => expect(screen.getByTestId("s").textContent).not.toBe("open/0"));
    await waitFor(() => expect(screen.getByTestId("s").textContent).toBe("open/0"));
    client.close();
  });
});

describe("useQueries", () => {
  type Requests = Record<string, { query: typeof api.messages.list; args: { channel: string } }>;
  const boom = unsafeRef<"query">("boom:q");
  /** Renders `of(names)`; `seen` has the object of each render. */
  function mount(of: (channels: string[]) => Requests, first: string[]) {
    const s = setup();
    const seen: Array<Record<string, unknown>> = [];
    let set!: (names: string[]) => void;
    function Many() {
      const [channels, setChannels] = useState(first);
      set = setChannels;
      seen.push(useQueries(of(channels)));
      return null;
    }
    const view = s.wrap(<Many />);
    return { ...s, view, seen, last: () => seen.at(-1)!, set: (names: string[]) => act(() => set(names)) };
  }
  const lists = (channels: string[]): Requests => Object.fromEntries(channels.map((channel) => [channel, { query: api.messages.list, args: { channel } }]));

  it("each entry loads by itself and follows its query; an inline map keeps its subscriptions and the object it gave", async () => {
    const { server, client, seen, last, set } = mount(lists, ["a", "b"]);
    expect(seen[0]).toEqual({ a: undefined, b: undefined });
    await waitFor(() => expect(last()).toEqual({ a: [], b: [] }));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" }));
    await waitFor(() => expect(last()).toEqual({ a: ["hi"], b: [] }));
    const before = last();
    set(["a", "b"]);
    expect(last()).toBe(before);
    expect(server.open(SHARD)[0]!.sent.filter((m) => m !== "ping" && m.t === "sub")).toHaveLength(2);
    client.close();
  });

  it("entries come and go: the ones that stay show their value at once and are not subscribed again", async () => {
    const { server, client, view, seen, last, set } = mount(lists, ["a", "b"]);
    await waitFor(() => expect(last()).toEqual({ a: [], b: [] }));
    const n = seen.length;
    set(["b", "c"]);
    // From the first render with the new map: nothing of the one before.
    expect(seen[n]).toEqual({ b: [], c: undefined });
    await waitFor(() => expect(last()).toEqual({ b: [], c: [] }));
    const channels = () => server.open(SHARD)[0]!.sent.flatMap((m) => (m !== "ping" && m.t === "sub" ? [m.args.channel] : []));
    expect(channels()).toEqual(["a", "b", "c"]);
    await waitFor(() => expect(server.subscriptionCount()).toBe(2));
    set([]);
    expect(last()).toEqual({});
    await waitFor(() => expect(server.subscriptionCount()).toBe(0));
    view.unmount();
    client.close();
  });

  it("another name, query, argument, shard or client is another request", async () => {
    const [one, two] = [setup(), setup()];
    for (const [s, tag] of [[one, "1"], [two, "2"]] as const) for (const shard of [SHARD, "org:other"]) for (const channel of ["a", "b"]) s.server.mutateDirect(shard, "messages:send", { channel, body: `${tag}:${shard}:${channel}` });
    let got: unknown;
    function Many({ request, name }: { request: { query: typeof api.messages.list; args: { channel: string }; shard?: string }; name: string }) {
      got = useQueries({ [name]: request });
      return null;
    }
    const ui = (client: EmberClient, name: string, channel: string, shard?: string, query = api.messages.list) => (
      <EmberProvider client={client}>
        <Many name={name} request={{ query, args: { channel }, ...(shard ? { shard } : {}) }} />
      </EmberProvider>
    );
    const view = render(ui(one.client, "x", "a"));
    const shows = (value: unknown) => waitFor(() => expect(got).toEqual(value));
    await shows({ x: ["1:org:acme:a"] });
    view.rerender(ui(one.client, "y", "a"));
    await shows({ y: ["1:org:acme:a"] });
    view.rerender(ui(one.client, "y", "b"));
    await shows({ y: ["1:org:acme:b"] });
    view.rerender(ui(one.client, "y", "b", "org:other"));
    await shows({ y: ["1:org:other:b"] });
    view.rerender(ui(two.client, "y", "b", "org:other"));
    await shows({ y: ["2:org:other:b"] });
    view.rerender(ui(two.client, "y", "b", "org:other", boom as never));
    await shows({ y: expect.objectContaining({ code: "nope" }) });
    one.client.close();
    two.client.close();
  });

  it("an error is the value of its entry, and does not reach the others nor an error boundary", async () => {
    // One the server answers, and one of the call itself (arguments that are no object).
    const { client, last } = mount(() => ({ ok: { query: api.messages.list, args: { channel: "a" } }, bad: { query: boom as never, args: {} as never }, call: { query: api.messages.list, args: [] as never } }), []);
    await waitFor(() => expect(last().ok).toEqual([]));
    await waitFor(() => expect(last().bad).toBeInstanceOf(Error));
    expect(last()).toMatchObject({ bad: { code: "nope", message: "exploded" }, call: { code: "bad_args" } });
    client.close();
  });

  it("the same query under two names is one subscription; a shard of its own is another", async () => {
    const { server, client, wrap } = setup();
    server.mutateDirect("org:other", "messages:send", { channel: "a", body: "there" });
    let got: unknown;
    function Many() {
      const query = api.messages.list;
      const args = { channel: "a" };
      got = useQueries({ x: { query, args }, y: { query, args }, z: { query, args, shard: "org:other" } });
      return null;
    }
    wrap(<Many />);
    await waitFor(() => expect(got).toEqual({ x: [], y: [], z: ["there"] }));
    expect([server.subscriptionCount(SHARD), server.subscriptionCount("org:other")]).toEqual([1, 1]);
    client.close();
  });
});

describe("usePaginatedQuery", () => {
  it("other args start with the initialNumItems of that render; it alone changing does nothing", async () => {
    const { server, client, wrap } = setup();
    for (const channel of ["p", "q"]) for (let i = 0; i < 9; i++) server.mutateDirect(SHARD, "messages:post", { channel, n: i });
    let set!: (x: { channel: string; n: number }) => void;
    function Feed() {
      const [{ channel, n }, setIt] = useState({ channel: "p", n: 2 });
      set = setIt;
      return <div data-testid="f">{usePaginatedQuery(api.messages.feed, { channel }, { initialNumItems: n }).results.map((r) => r.n).join()}</div>;
    }
    wrap(<Feed />);
    const shows = (x: string) => waitFor(() => expect(screen.getByTestId("f").textContent).toBe(x));
    await shows("8,7");
    act(() => set({ channel: "p", n: 5 }));
    await new Promise((r) => setTimeout(r, 20));
    await shows("8,7");
    act(() => set({ channel: "q", n: 3 }));
    await shows("8,7,6");
    client.close();
  });

  it("loads pages by cursor and reports status", async () => {
    const { server, client, wrap } = setup();
    for (let i = 1; i <= 5; i++) server.mutateDirect(SHARD, "messages:send", { channel: "p", body: `m${i}` });
    let more!: (n: number) => void;
    let list!: string[];
    function Paged() {
      const { results, status, loadMore } = usePaginatedQuery(api.messages.paged, { channel: "p" }, { initialNumItems: 2 });
      more = loadMore;
      list = results;
      return <div data-testid="p">{`${status}:${results.join(",")}`}</div>;
    }
    wrap(<Paged />);
    await waitFor(() => expect(screen.getByTestId("p").textContent).toBe("CanLoadMore:m1,m2"));
    // Read-only in development (#698): it is the same list at the next render.
    expect(() => list.reverse()).toThrow(/read only property/);
    expect([...list].reverse()).toEqual(["m2", "m1"]);
    act(() => more(2));
    await waitFor(() => expect(screen.getByTestId("p").textContent).toBe("CanLoadMore:m1,m2,m3,m4"));
    act(() => more(5));
    await waitFor(() => expect(screen.getByTestId("p").textContent).toBe("Exhausted:m1,m2,m3,m4,m5"));
    act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "p", body: "m6" }));
    await waitFor(() => expect(screen.getByTestId("p").textContent).toBe("Exhausted:m1,m2,m3,m4,m5,m6"));
    client.close();
  });
});

describe("usePaginatedQuery with fixed page boundaries", () => {
  it("a new row on top: no new subscription, rows keep their identity, the list never shrinks; new args start over", async () => {
    const { server, client, wrap } = setup();
    for (let i = 0; i < 12; i++) server.mutateDirect(SHARD, "messages:post", { channel: "f", n: i });
    for (let i = 0; i < 3; i++) server.mutateDirect(SHARD, "messages:post", { channel: "g", n: i });
    let more!: (n: number) => void;
    const renders: Array<Array<{ _id: string; n: number }>> = [];
    function Feed({ channel }: { channel: string }) {
      const { results, status, loadMore } = usePaginatedQuery(api.messages.feed, { channel }, { initialNumItems: 4 });
      more = loadMore;
      renders.push(results);
      return <div data-testid="f">{`${status}:${results.map((r) => r.n).join(",")}`}</div>;
    }
    const view = wrap(<Feed channel="f" />);
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("CanLoadMore:11,10,9,8"));
    act(() => more(4));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("CanLoadMore:11,10,9,8,7,6,5,4"));
    const ws = server.open(SHARD)[0]!;
    const subs = ws.sent.filter((m) => m !== "ping" && m.t === "sub").length;
    const before = renders.at(-1)!;
    renders.length = 0;
    act(() => void server.mutateDirect(SHARD, "messages:post", { channel: "f", n: 100 }));
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("CanLoadMore:100,11,10,9,8,7,6,5,4"));
    expect(ws.sent.filter((m) => m !== "ping" && m.t === "sub").length).toBe(subs);
    expect(Math.min(...renders.map((r) => r.length))).toBeGreaterThanOrEqual(8);
    // Rows of the second page are the same objects as before (its subscription did not change).
    const after = renders.at(-1)!;
    expect(after.slice(5)).toEqual(before.slice(4));
    for (let i = 4; i < 8; i++) expect(after[i + 1]).toBe(before[i]);
    view.rerender(
      <EmberProvider client={client}>
        <Feed channel="g" />
      </EmberProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("f").textContent).toBe("Exhausted:2,1,0"));
    client.close();
  });
});

// ------------------------------------------------------------------------------------------------ offline storage


const offlineSchema = defineSchema({ tables: { messages: defineTable({ channel: v.string(), body: v.string() }) } });

function Snap({ channel }: { channel: string }) {
  const s = useQuerySnapshot(api.messages.list, { channel });
  return <div data-testid="snap">{s.status === "success" ? `${s.value!.join(",") || "empty"}|${s.source ?? "server"}` : s.status}</div>;
}

describe("offline storage", () => {
  it("renders the stored value on a cold start without network, then the server's", async () => {
    const { server } = setup();
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "hi" });
    const backend = new MemoryBackend();
    let online = true;
    let emit: (e: "online" | "offline") => void = () => {};
    const make = () =>
      new EmberClient({
        url: "https://ember.test",
        WebSocket: server.WebSocket,
        fetch: server.fetch,
        connectivity: { isOnline: () => online, subscribe: (e) => ((emit = e), () => {}) },
        heartbeat: false,
        defaultShard: SHARD,
        backoff: { initialMs: 5, maxMs: 10 },
        storage: memoryStorage({ schema: offlineSchema, backend }),
      });
    const c1 = make();
    render(<EmberProvider client={c1}><Snap channel="a" /></EmberProvider>);
    await waitFor(() => expect(screen.getByTestId("snap").textContent).toBe("hi|server"));
    await c1.flushStorage();
    cleanup();
    c1.close();

    online = false;
    const c2 = make();
    render(<EmberProvider client={c2}><Snap channel="a" /></EmberProvider>);
    await waitFor(() => expect(screen.getByTestId("snap").textContent).toBe("hi|cache"));
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "more" });
    online = true;
    act(() => emit("online"));
    await waitFor(() => expect(screen.getByTestId("snap").textContent).toBe("hi,more|server"));
    c2.close();
  });
});

describe("useSuspenseQuery", () => {
  function Suspended({ channel }: { channel: string }) {
    const msgs = useSuspenseQuery(api.messages.list, { channel });
    return <div data-testid="s">{msgs.join(",") || "empty"}</div>;
  }

  it("suspends until the first value; later values start no more release timers", async () => {
    const { server, client, wrap } = setup();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const subscribe = vi.spyOn(client, "subscribe");
    wrap(
      <Suspense fallback={<div data-testid="s">suspended</div>}>
        <Suspended channel="a" />
      </Suspense>,
    );
    expect(screen.getByTestId("s").textContent).toBe("suspended");
    await waitFor(() => expect(screen.getByTestId("s").textContent).toBe("empty"));
    for (const body of ["one", "two", "three"]) act(() => void server.mutateDirect(SHARD, "messages:send", { channel: "a", body }));
    await waitFor(() => expect(screen.getByTestId("s").textContent).toBe("one,two,three"));
    // One subscription behind the promise, one grace timer for it (before: one more per snapshot it received).
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(timeout.mock.calls.filter(([, ms]) => ms === 10_000)).toHaveLength(1);
    timeout.mockRestore();
    client.close();
  });

  /** Counts the subscriptions `client.subscribe` opened and not yet closed. */
  function countLive(client: EmberClient) {
    const live = { n: 0 };
    const orig = client.subscribe.bind(client) as (...a: unknown[]) => () => void;
    (client as unknown as { subscribe: (...a: unknown[]) => () => void }).subscribe = (...a) => {
      const off = orig(...a);
      live.n++;
      let done = false;
      return () => {
        if (!done) (done = true), live.n--;
        off();
      };
    };
    return live;
  }

  it("once mounted with the value, the subscription opened to suspend goes at once (not a grace later)", async () => {
    const { client, wrap } = setup();
    const live = countLive(client);
    wrap(
      <Suspense fallback={<div data-testid="s">suspended</div>}>
        <Suspended channel="m" />
      </Suspense>,
    );
    expect(live.n).toBe(1);
    await waitFor(() => expect(screen.getByTestId("s").textContent).toBe("empty"));
    expect(live.n).toBe(0);
    // The component's own subscription keeps the query live.
    expect(client.localQueryResult(api.messages.list, { channel: "m" }).status).toBe("success");
    client.close();
  });

  it("a suspension that never answers does not outlive its unmounted component", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The socket never opens: the query stays loading.
      const server = new FakeEmberServer({ openDelayMs: 1e9, queries: { "messages:list": () => [] } });
      const client = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, httpFirst: false, defaultShard: SHARD });
      const live = countLive(client);
      const r = render(
        <EmberProvider client={client}>
          <Suspense fallback={<div data-testid="s">suspended</div>}>
            <Suspended channel="never" />
          </Suspense>
        </EmberProvider>,
      );
      expect(screen.getByTestId("s").textContent).toBe("suspended");
      expect(live.n).toBe(1);
      r.unmount();
      // Settled at 60 s, released a grace (10 s) later.
      await act(async () => void vi.advanceTimersByTime(69_000));
      expect(live.n).toBe(1);
      await act(async () => void vi.advanceTimersByTime(1_000));
      expect(live.n).toBe(0);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still mounted when it is abandoned: it suspends again on a fresh subscription, and renders when the value comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const server = new FakeEmberServer({ openDelayMs: 90_000, queries: { "messages:list": () => ["late"] } });
      const client = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, httpFirst: false, defaultShard: SHARD });
      const live = countLive(client);
      render(
        <EmberProvider client={client}>
          <Suspense fallback={<div data-testid="s">suspended</div>}>
            <Suspended channel="slow" />
          </Suspense>
        </EmberProvider>,
      );
      await act(async () => void vi.advanceTimersByTime(60_000));
      expect(screen.getByTestId("s").textContent).toBe("suspended");
      // Suspended again on a new subscription; the abandoned one goes after the grace.
      expect(live.n).toBe(2);
      await act(async () => void vi.advanceTimersByTime(10_000));
      expect(live.n).toBe(1);
      await act(async () => void vi.advanceTimersByTime(21_000));
      vi.useRealTimers();
      await waitFor(() => expect(screen.getByTestId("s").textContent).toBe("late"));
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a mounted reader keeps its in-flight HTTP-first fetch across the abandonment boundary", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const server = new FakeEmberServer({ ident: true, query: true, openDelayMs: 1e9, queries: { "messages:list": () => ["over http"] } });
      const pending: Array<{ go: () => void; signal: AbortSignal | undefined }> = [];
      const slowFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => pending.push({ signal: init?.signal ?? undefined, go: () => void server.fetch(input, init).then(resolve, reject) }))) as typeof fetch;
      const client = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: slowFetch, connectivity: null, heartbeat: false, httpFirst: true, defaultShard: SHARD });
      render(
        <EmberProvider client={client}>
          <Suspense fallback={<div data-testid="s">suspended</div>}>
            <Suspended channel="slow" />
          </Suspense>
        </EmberProvider>,
      );
      await act(async () => void vi.advanceTimersByTime(0));
      expect(pending.length).toBe(1);
      await act(async () => void vi.advanceTimersByTime(60_000));
      await act(async () => void vi.advanceTimersByTime(15_000));
      expect(screen.getByTestId("s").textContent).toBe("suspended");
      // The same request, never aborted nor started again.
      expect(pending.length).toBe(1);
      expect(pending[0]!.signal?.aborted ?? false).toBe(false);
      await act(async () => {
        pending[0]!.go();
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(screen.getByTestId("s").textContent).toBe("over http");
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a synchronous throw from subscribe leaves no suspension (nor timer) behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { client } = setup();
      const orig = client.subscribe.bind(client) as (...a: unknown[]) => () => void;
      let fail = true;
      (client as unknown as { subscribe: (...a: unknown[]) => () => void }).subscribe = (...a) => {
        if (fail) throw new Error("closed");
        return orig(...a);
      };
      const errors: unknown[] = [];
      class Boundary extends Component<{ children: ReactNode }, { err: unknown }> {
        override state = { err: undefined as unknown };
        static getDerivedStateFromError(err: unknown) {
          return { err };
        }
        override componentDidCatch(e: unknown) {
          errors.push(e);
        }
        override render() {
          return this.state.err ? <div data-testid="s">failed</div> : this.props.children;
        }
      }
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      render(
        <EmberProvider client={client}>
          <Boundary>
            <Suspense fallback={<div data-testid="s">suspended</div>}>
              <Suspended channel="x" />
            </Suspense>
          </Boundary>
        </EmberProvider>,
      );
      spy.mockRestore();
      expect(screen.getByTestId("s").textContent).toBe("failed");
      expect((errors[0] as Error).message).toBe("closed");
      expect(vi.getTimerCount()).toBe(0);
      fail = false;
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("mount / unmount / suspend cycles leave no subscription behind once the grace is over", async () => {
    const { server, client } = setup();
    server.mutateDirect(SHARD, "messages:send", { channel: "c", body: "v" });
    const live = countLive(client);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      for (let i = 0; i < 5; i++) {
        const r = render(
          <EmberProvider client={client}>
            <Suspense fallback={<div data-testid="s">suspended</div>}>
              <Suspended channel={`c${i % 2 ? "" : i}`} />
            </Suspense>
          </EmberProvider>,
        );
        // unmounted while suspended every other time, after its value otherwise
        if (i % 2) await waitFor(() => expect(screen.getByTestId("s").textContent).not.toBe("suspended"));
        r.unmount();
      }
      await act(async () => void vi.advanceTimersByTime(71_000));
      expect(live.n).toBe(0);
    } finally {
      vi.useRealTimers();
      client.close();
    }
  });
});

describe("useClaim", () => {
  it("shows the claim of the token in use, and the next one when the token changes", async () => {
    const jwt = (org: string) => `x.${btoa(JSON.stringify({ sub: "ana", org }))}.y`;
    let org = "a";
    const client = new EmberClient({ url: "https://ember.test", WebSocket: null, connectivity: null, auth: () => jwt(org) });
    const Org = () => {
      const { status, value } = useClaim("org");
      return <p data-testid="org">{status === "known" ? String(value) : status}</p>;
    };
    render(<EmberProvider client={client}><Org /></EmberProvider>);
    await waitFor(() => expect(screen.getByTestId("org").textContent).toBe("a"));
    org = "b";
    await act(() => (client as unknown as { fetchToken(): Promise<unknown> }).fetchToken());
    expect(screen.getByTestId("org").textContent).toBe("b");
    client.close();
  });
});
