// What an app may lean on in `convex` 1.52.0 without knowing it, one test for each: found by running the same code on
// both. Each title says what Convex does.
import { runInNewContext } from "node:vm";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery as useTanstackQuery } from "@tanstack/react-query";
import { StrictMode, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ConnectivityEvent, ConnectivitySource } from "@freecorps/ember-client";
import { ConvexHttpClient } from "../src/browser.ts";
import { wire } from "../src/copy.ts";
import { ConvexProviderWithAuth, useMutation, usePaginatedQuery, usePreloadedQuery, useQueries, useQuery, type ConvexReactClient, type Preloaded } from "../src/react.ts";
import { ConvexQueryClient, convexAction, convexQuery } from "../src/react-query.ts";
import type { FunctionReference } from "../src/server.ts";
import { api, HOME, jwt, makeClient, makeServer, ref, subjectOf, tick, until, type Row } from "./helpers.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ns = (rows: Row[] | undefined) => rows?.map((r) => r.n);
const signedIn = (bad: string[] = []) => makeServer({ query: true, ident: true, verify: (t) => (bad.includes(t) ? null : { subject: subjectOf(t).sub, exp: subjectOf(t).exp }) });
const fill = (s: ReturnType<typeof makeServer>, count: number) => {
  for (let n = 1; n <= count; n++) s.mutateDirect(HOME, "items:add", { list: "a", n });
};

describe("`loadMore` of `usePaginatedQuery`", () => {
  test("is another function once the page it asked for is there: an effect that lists it loads the whole list", async () => {
    const s = makeServer();
    fill(s, 9);
    const { wrapper } = makeClient(s);
    const { result } = renderHook(
      () => {
        const list = usePaginatedQuery(api.page, { list: "a" }, { initialNumItems: 2 });
        const { loadMore } = list;
        const inView = true;
        useEffect(() => {
          if (inView) loadMore(2);
        }, [inView, loadMore]);
        return list;
      },
      { wrapper },
    );
    await until(() => result.current.status === "Exhausted");
    expect(ns(result.current.results)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  test("loads one page however often it is called, is the same function while the last page stays, and another when a row of it changes", async () => {
    const s = makeServer();
    fill(s, 9);
    const { wrapper } = makeClient(s);
    const { result, rerender } = renderHook(() => usePaginatedQuery(api.page, { list: "a" }, { initialNumItems: 2 }), { wrapper });
    const first = result.current.loadMore;
    first(2);
    await until(() => result.current.status === "CanLoadMore");
    // Of a render whose page was not there: nothing, now either.
    act(() => first(2));
    expect(result.current.status).toBe("CanLoadMore");
    const ready = result.current.loadMore;
    rerender();
    expect(result.current.loadMore).toBe(ready);
    act(() => (ready(2), ready(2)));
    await until(() => result.current.status === "CanLoadMore");
    act(() => ready(2));
    expect([result.current.status, ns(result.current.results)]).toEqual(["CanLoadMore", [9, 8, 7, 6]]);
    // The first page changes, the last does not.
    const loaded = result.current.loadMore;
    await act(async () => void s.mutateDirect(HOME, "items:add", { list: "a", n: 10 }));
    await until(() => result.current.results.length === 5);
    expect(result.current.loadMore).toBe(loaded);
    await act(async () => void s.mutateDirect(HOME, "items:add", { list: "a", n: 6 }));
    await until(() => result.current.results.length === 6);
    expect(result.current.loadMore).not.toBe(loaded);
    // One that nobody called yet still loads the next page.
    act(() => loaded(3));
    await until(() => result.current.results.length === 9);
  });
});

describe("a result that the app changes in place", () => {
  /** The rows of the server, however the app turned its own around. */
  const s = () => {
    const x = makeServer();
    fill(x, 4);
    return x;
  };
  const grow = async (x: ReturnType<typeof makeServer>, n = 5) => act(async () => void x.mutateDirect(HOME, "items:add", { list: "a", n }));

  test("`rows.reverse()` in a `useMemo`: the next result is not turned around by it", async () => {
    const x = s();
    const { wrapper } = makeClient(x);
    const { result } = renderHook(
      () => {
        const rows = useQuery(api.list, { list: "a" });
        return useMemo(() => rows?.reverse(), [rows]);
      },
      { wrapper },
    );
    await until(() => result.current);
    expect(ns(result.current)).toEqual([4, 3, 2, 1]);
    await grow(x);
    await until(() => result.current!.length === 5);
    expect(ns(result.current)).toEqual([5, 4, 3, 2, 1]);
    // A row changed in place is as the server has it in the next result.
    result.current![4]!.n = 100;
    await grow(x, 6);
    await until(() => result.current!.length === 6);
    expect(ns(result.current)).toEqual([6, 5, 4, 3, 2, 1]);
  });

  test("`results.reverse()` of a paginated list in a `useMemo`, and a row changed in place: the next lists are right", async () => {
    const x = s();
    const { wrapper } = makeClient(x);
    const { result } = renderHook(
      () => {
        const { results, loadMore } = usePaginatedQuery(api.page, { list: "a" }, { initialNumItems: 2 });
        return { rows: useMemo(() => results.reverse(), [results]), loadMore };
      },
      { wrapper },
    );
    await until(() => result.current.rows.length === 2);
    expect(ns(result.current.rows)).toEqual([3, 4]);
    act(() => result.current.loadMore(2));
    await until(() => result.current.rows.length === 4);
    expect(ns(result.current.rows)).toEqual([1, 2, 3, 4]);
    result.current.rows[3]!.n = 100;
    await grow(x);
    await until(() => result.current.rows.length === 5);
    expect(ns(result.current.rows)).toEqual([1, 2, 3, 4, 5]);
  });

  test("two components of one query share the result; the same one until it changes", async () => {
    const x = s();
    const { wrapper } = makeClient(x);
    const { result, rerender } = renderHook(() => [useQuery(api.list, { list: "a" }), useQuery(api.list, { list: "a" }), useQueries({ q: { query: api.list, args: { list: "a" } } }).q] as const, { wrapper });
    await until(() => result.current[0]);
    const [rows] = result.current;
    rerender();
    expect(result.current.every((r) => r === rows)).toBe(true);
    rows!.length = 0;
    await grow(x);
    await until(() => result.current[0] !== rows);
    expect(ns(result.current[0])).toEqual([1, 2, 3, 4, 5]);
  });

  test.each<[string, (client: ConvexReactClient) => Promise<{ get: () => Row[] | undefined; stop?: () => void }>]>([
    [
      "watchQuery",
      async (client) => {
        const watch = client.watchQuery(api.list, { list: "a" });
        return { get: () => watch.localQueryResult(), stop: watch.onUpdate(() => {}) };
      },
    ],
    [
      "the cache of React Query",
      async (client) => {
        const queryClient = new QueryClient();
        new ConvexQueryClient(client).connect(queryClient);
        const key = convexQuery(api.list, { list: "a" }).queryKey;
        const wrapper = ({ children }: { children?: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
        renderHook(() => useTanstackQuery({ queryKey: key, queryFn: () => client.query(api.list, { list: "a" }) }), { wrapper });
        return { get: () => queryClient.getQueryData<Row[]>(key) };
      },
    ],
  ])("%s", async (_, open) => {
    const x = s();
    const { client } = makeClient(x);
    const { get } = await open(client);
    await until(get);
    // What `query` gives is the same copy: Ember's own stays as it is.
    (await client.query(api.list, { list: "a" })).reverse();
    get()![0]!.n = 100;
    await grow(x);
    await until(() => get()!.length === 5);
    expect(ns(get())).toEqual([1, 2, 3, 4, 5]);
  });

  test("the rows of a paginated list", async () => {
    const x = s();
    const { wrapper } = makeClient(x);
    const { result } = renderHook(() => usePaginatedQuery(api.page, { list: "a" }, { initialNumItems: 10 }).results, { wrapper });
    await until(() => result.current.length === 4);
    result.current.reverse()[0]!.n = 100;
    await grow(x);
    await until(() => result.current.length === 5);
    expect(ns(result.current)).toEqual([5, 4, 3, 2, 1]);
  });

  test("a value that was rendered on the server and lies in the app's cache", async () => {
    const x = s();
    const { client } = makeClient(x);
    const { client: rendered } = makeClient(x);
    const read = await rendered.ember.fetchForHydration(api.list, { list: "a" });
    const page = JSON.parse(JSON.stringify(read)) as typeof read;
    void client.ember.hydrate(page);
    const watch = client.watchQuery(api.list, { list: "a" });
    expect(watch.localQueryResult()).toBe(page.value);
    watch.onUpdate(() => {});
    page.value.reverse();
    await until(() => x.open(HOME)[0]?.received.some((m) => m !== "pong" && m.t === "snap" && m.unchanged));
    await grow(x);
    await until(() => watch.localQueryResult()!.length === 5);
    expect(ns(watch.localQueryResult())).toEqual([1, 2, 3, 4, 5]);
  });
});

test("what the client itself read ahead (`fetchForHydration`) is shown to the user it was read for", async () => {
  const { client } = makeClient(signedIn());
  client.setAuth(async () => jwt("ana"));
  await client.query(api.me);
  client.setAuth(async () => jwt("bob"));
  const read = await client.ember.fetchForHydration(api.me, {});
  await client.ember.hydrate(read);
  expect(client.watchQuery(api.me).localQueryResult()).toBe("bob");
});

describe("tokens", () => {
  test("a refusal counts against the token only if nothing accepted it: any number of revocations, each followed by a good token", async () => {
    vi.useFakeTimers({ now: 1_000_000_000_000 });
    const s = signedIn();
    const { client } = makeClient(s);
    const told: boolean[] = [];
    let n = 0;
    client.setAuth(async () => jwt("ana", 4e9, n++), (now) => told.push(now));
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 10; i++) {
      if (i % 2) s.revokeSockets(HOME);
      else s.expireAuth(HOME);
      await vi.advanceTimersByTimeAsync(20_000);
      expect([told, watch.localQueryResult(), n]).toEqual([[true], "ana", i + 2]);
    }
    await client.close();
  });

  test("the same user with a new `fetchAccessToken`: the value stays on the screen; another user's never does", async () => {
    const s = signedIn();
    const { client } = makeClient(s);
    const shown: unknown[] = [];
    const Me = () => {
      const me = useQuery(api.me);
      if (shown.at(-1) !== me) shown.push(me);
      return null;
    };
    const tree = (fetchAccessToken: () => Promise<string>, isAuthenticated = true) => (
      <ConvexProviderWithAuth client={client} useAuth={() => useMemo(() => ({ isLoading: false, isAuthenticated, fetchAccessToken }), [fetchAccessToken, isAuthenticated])}>
        <Me />
      </ConvexProviderWithAuth>
    );
    const view = render(tree(async () => jwt("ana")));
    await until(() => shown.at(-1) === "ana");
    shown.length = 0;
    const next = vi.fn(async () => jwt("ana", 4e9, 2));
    view.rerender(tree(next));
    await until(() => s.open(HOME)[0]!.sent.some((m) => m !== "ping" && m.t === "auth" && m.token === jwt("ana", 4e9, 2)));
    await act(() => tick(30));
    expect(shown).toEqual(["ana"]);
    // README, "Differences": Convex goes on with ana's until the server answered.
    view.rerender(tree(async () => jwt("bob")));
    await until(() => shown.at(-1) === "bob");
    expect(shown).toEqual(["ana", undefined, "bob"]);
    // And signed out.
    view.rerender(tree(async () => jwt("bob"), false));
    await until(() => shown.at(-1) === null);
    expect(shown.slice(3)).toEqual([undefined, null]);
  });

  test("the provider goes, or gets another client: the client it had is signed out", async () => {
    const s = signedIn();
    const [a, b] = [makeClient(s).client, makeClient(s).client];
    const auth = { isLoading: false, isAuthenticated: true, fetchAccessToken: async () => jwt("ana") };
    const tree = (client: ConvexReactClient) => (
      <StrictMode>
        <ConvexProviderWithAuth client={client} useAuth={() => auth}>
          {null}
        </ConvexProviderWithAuth>
      </StrictMode>
    );
    const view = render(tree(a));
    expect(await a.query(api.me)).toBe("ana");
    view.rerender(tree(b));
    expect(await a.query(api.me)).toBe(null);
    expect(await b.query(api.me)).toBe("ana");
    view.unmount();
    expect(await b.query(api.me)).toBe(null);
  });
});

describe("`usePreloadedQuery`", () => {
  async function page(s: ReturnType<typeof makeServer>, who: string) {
    const http = new ConvexHttpClient("https://ember.test", { fetch: s.fetch, logger: false, auth: jwt(who) });
    return JSON.parse(JSON.stringify(await http.ember.fetchForHydration(api.me, {}))) as Preloaded<typeof api.me>;
  }
  function app(s: ReturnType<typeof makeServer>, preloaded: Preloaded<typeof api.me>) {
    const { client } = makeClient(s);
    const shown: string[] = [];
    const Shown = ({ text }: { text: string }) => {
      if (shown.at(-1) !== text) shown.push(text);
      return <p data-testid="me">{text}</p>;
    };
    const Me = () => <Shown text={String(usePreloadedQuery(preloaded))} />;
    let set!: (who: string | null) => void;
    const App = () => {
      const [who, setWho] = useState<string | null>("ana");
      set = setWho;
      const useAuth = () => useMemo(() => ({ isLoading: false, isAuthenticated: who !== null, fetchAccessToken: () => tick(20).then(() => jwt(who!)) }), []);
      return (
        <ConvexProviderWithAuth key={who} client={client} useAuth={useAuth}>
          <Suspense fallback={<Shown text="…" />}>
            <Me />
          </Suspense>
        </ConvexProviderWithAuth>
      );
    };
    return { client, shown, App, set: (who: string | null) => act(async () => set(who)) };
  }

  test("the value of the page stays while its user signs in: no fallback", async () => {
    const s = signedIn();
    const x = app(s, await page(s, "ana"));
    render(<x.App />);
    expect(screen.getByTestId("me").textContent).toBe("ana");
    await until(() => s.subscriptionCount(HOME) === 1);
    await act(() => tick(60));
    expect(x.shown).toEqual(["ana"]);
  });

  test("somebody else after its user: the fallback, never the value of the page (Convex shows it until the answer)", async () => {
    const s = signedIn();
    const x = app(s, await page(s, "ana"));
    render(<x.App />);
    await until(() => s.subscriptionCount(HOME) === 1);
    await act(() => tick(60));
    // A slow answer: the token says who it is well before the value comes.
    s.open(HOME)[0]!.hold();
    await x.set("bob");
    await act(() => tick(60));
    expect(x.shown).toEqual(["ana", "…"]);
    await act(async () => s.open(HOME)[0]!.release());
    await until(() => x.shown.at(-1) === "bob");
    expect(x.shown).toEqual(["ana", "…", "bob"]);
  });

  test("each component has a value of its own to change, and the page's stays as it was", async () => {
    const s = makeServer();
    fill(s, 3);
    const { client, wrapper } = makeClient(s);
    const preloaded = JSON.parse(JSON.stringify(await client.ember.fetchForHydration(api.list, { list: "a" }))) as Preloaded<typeof api.list>;
    s.refuseConnections = 100;
    const Turned = () => {
      const rows = usePreloadedQuery(preloaded);
      const turned = useMemo(() => rows.reverse(), [rows]);
      return <p>{String(ns(turned))}</p>;
    };
    const { container } = render([<Turned key="1" />, <Turned key="2" />], { wrapper });
    expect(container.textContent).toBe("3,2,13,2,1");
    expect(ns(preloaded.value)).toEqual([1, 2, 3]);
  });

  test("live after that, and an error goes to the boundary", async () => {
    const s = makeServer();
    const { client, wrapper } = makeClient(s);
    const preloaded = JSON.parse(JSON.stringify(await client.ember.fetchForHydration(api.count, {}))) as Preloaded<typeof api.count>;
    const { result } = renderHook(() => usePreloadedQuery(preloaded), { wrapper });
    expect(result.current).toBe(0);
    await until(() => s.subscriptionCount(HOME) === 1);
    await act(async () => void s.mutateDirect(HOME, "items:add", { list: "a", n: 1 }));
    await until(() => result.current === 1);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result: caught } = renderHook(
      () => {
        const [failed, fail] = useState<Error>();
        useEffect(() => client.watchQuery(api.broken).onUpdate(() => {}), []);
        useEffect(() => void client.query(api.broken).catch(fail), []);
        return failed;
      },
      { wrapper },
    );
    await until(() => caught.current);
    expect(() => renderHook(() => usePreloadedQuery({ ...preloaded, fn: "items:broken" }), { wrapper })).toThrow("it broke");
  });
});

describe("an action without a connection", () => {
  const run = ref<FunctionReference<"action", "public", { n: number }, number>>("items:run");
  /** A server that answers actions, and a network that can be taken away. */
  function setup(options: Parameters<typeof makeClient>[1] = {}) {
    const s = signedIn();
    const sent: { n: number; as: string | null }[] = [];
    let network = true;
    let tell!: (e: ConnectivityEvent) => void;
    const connectivity: ConnectivitySource = { isOnline: () => network, subscribe: (cb) => ((tell = cb), () => {}) };
    const fetch = (async (url: string, init: { body: string; headers: Record<string, string> }) => {
      if (!url.endsWith("/api/action")) return s.fetch(url, init as never);
      const token = init.headers.authorization?.slice(7);
      sent.push({ n: (JSON.parse(init.body) as { args: { n: number } }).args.n, as: token ? subjectOf(token).sub : null });
      if (!network || (s.refuseConnections && !s.open(HOME).length)) throw new TypeError("fetch failed");
      return new Response('{"ok":true,"value":7}');
    }) as never;
    const x = makeClient(s, { ...options, ember: { fetch, connectivity, ...options.ember } });
    return { s, sent, ...x, network: (on: boolean) => ((network = on), tell(on ? "online" : "offline")) };
  }

  test("is sent once the connection is back", async () => {
    const x = setup();
    x.network(false);
    const answer = x.client.action(run, { n: 1 });
    await tick(20);
    expect(x.sent).toEqual([]);
    expect(x.client.connectionState()).toMatchObject({ inflightActions: 1, hasInflightRequests: true });
    x.network(true);
    expect(await answer).toBe(7);
    expect(x.sent).toEqual([{ n: 1, as: null }]);
    await x.client.close();
  });

  test("the same when it is the server that cannot be reached, for as long as its socket keeps failing", async () => {
    const x = setup();
    x.client.watchQuery(api.count).onUpdate(() => {});
    await until(() => x.client.connectionState().isWebSocketConnected);
    x.s.refuseConnections = 3;
    x.s.dropAll();
    await until(() => !x.client.connectionState().isWebSocketConnected);
    expect(await x.client.action(run, { n: 1 })).toBe(7);
    expect(x.s.refuseConnections).toBe(0);
    expect(x.sent).toHaveLength(1);
    await x.client.close();
  });

  test("one that was sent and lost its answer rejects, and is not sent again", async () => {
    const x = setup({ ember: { fetch: (async () => Promise.reject(new TypeError("connection reset"))) as never } });
    await expect(x.client.action(run, { n: 1 })).rejects.toMatchObject({ outcome: "unknown" });
    await x.client.close();
  });

  test("it never goes as anybody else (README), and `close` ends the wait", async () => {
    const x = setup();
    x.client.setAuth(async () => jwt("ana"));
    expect(await x.client.query(api.me)).toBe("ana");
    x.network(false);
    const asAna = x.client.action(run, { n: 1 });
    x.client.setAuth(async () => jwt("bob"));
    x.network(true);
    await expect(asAna).rejects.toMatchObject({ code: "identity_changed", outcome: "rejected" });
    x.network(false);
    const left = x.client.action(run, { n: 2 });
    await x.client.close();
    await expect(left).rejects.toMatchObject({ code: "closed" });
    expect(x.sent).toEqual([]);
    // The same for a client that never had a socket.
    const y = setup();
    y.network(false);
    const alone = y.client.action(run, { n: 3 });
    await tick(5);
    await y.client.close();
    await expect(alone).rejects.toMatchObject({ code: "closed" });
  });

  test("one shard's socket is enough: the network is there", async () => {
    const x = setup({ ember: { backoff: { initialMs: 60_000, maxMs: 60_000 } } });
    x.client.watchQuery(api.count).onUpdate(() => {});
    await until(() => x.client.connectionState().isWebSocketConnected);
    x.s.refuseConnections = 100;
    x.client.ember.subscribe(api.count, {}, { shard: "org:1" }, () => {});
    await until(() => x.client.connectionState().connectionRetries > 0);
    expect(await x.client.action(run, { n: 1 })).toBe(7);
    await x.client.close();
  });

  test("Ember's own calls do as they do on Ember", async () => {
    const x = setup({ ember: { fetch: (async () => Promise.reject(new TypeError("offline"))) as never } });
    x.network(false);
    await expect(x.client.ember.query(api.count, {})).rejects.toMatchObject({ message: expect.stringContaining("offline") });
    await x.client.close();
  });
});

describe("arguments", () => {
  class Point {
    x = 1;
  }
  const refused: [string, unknown, string][] = [
    ["Date", { when: new Date(0) }, "Date is not a supported Convex type (present at path .when)."],
    ["Map", { a: { b: new Map() } }, "Map is not a supported Convex type (present at path .a.b)."],
    ["Set", { a: [new Set()] }, "Set is not a supported Convex type (present at path .a[0])."],
    ["RegExp", { a: /x/ }, "RegExp is not a supported Convex type (present at path .a)."],
    ["a class", { a: new Point() }, "Point is not a supported Convex type (present at path .a)."],
    ["a function", { a: () => {} }, "Function is not a supported Convex type (present at path .a)."],
    ["a symbol", { a: Symbol("a") }, "Symbol is not a supported Convex type (present at path .a)."],
    ["undefined in an array", { a: [1, undefined] }, "undefined is not a valid Convex value (present at path .a[1])."],
    ["a hole", { a: [1, , 2] }, "undefined is not a valid Convex value (present at path .a[1])."], // eslint-disable-line no-sparse-arrays
    ["a bigint past 64 bits", { a: 2n ** 63n }, "BigInt 9223372036854775808 does not fit into a 64-bit signed integer (present at path .a)."],
    ["a field that starts with $", { a: { $b: 1 } }, "Field name $b starts with a '$', which is reserved (present at path .a)."],
  ];

  test.each(refused)("%s is refused, with its path, by every call", async (_, args, message) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = makeServer();
    const { client, wrapper } = makeClient(s);
    const any = args as never;
    const http = new ConvexHttpClient("https://ember.test", { fetch: s.fetch, logger: false });
    const action = api.add as never;
    for (const call of [client.query(api.list, any), client.mutation(api.add, any), client.action(action, any), http.query(api.list, any), http.mutation(api.add, any), http.action(action, any)]) await expect(call).rejects.toThrow(message);
    for (const hook of [() => useQuery(api.list, any), () => useQueries({ a: { query: api.list, args: any } }), () => usePaginatedQuery(api.page, any, { initialNumItems: 1 })]) expect(() => renderHook(hook, { wrapper })).toThrow(message);
    expect(() => client.watchQuery(api.list, any)).toThrow(message);
    expect(() => client.prewarmQuery({ query: api.list, args: any })).toThrow(message);
    expect(() => convexQuery(api.list, any)).toThrow(message);
    expect(() => convexAction(api.list as never, any)).toThrow(message);
    const hash = new ConvexQueryClient(client).hashFn();
    for (const kind of ["convexQuery", "convexAction"]) expect(() => hash([kind, "items:list", args])).toThrow(message);
    // An optimistic update reads by its arguments too.
    await expect(client.mutation(api.add, { list: "a", n: 1 }, { optimisticUpdate: (store) => store.setQuery(api.list, any, []) })).rejects.toThrow(message);
    await expect(client.mutation(api.add, { list: "a", n: 1 }, { optimisticUpdate: (store) => void store.getQuery(api.list, any) })).rejects.toThrow(message);
    expect(s.history.flatMap((h) => h.sent)).toEqual([]);
    expect(s.httpRequests).toEqual([]);
  });

  test("an ArrayBuffer is bytes; a field that is undefined is left out; the ends of 64 bits are taken", async () => {
    const got: unknown[] = [];
    const s = makeServer({ mutations: { "items:add": (_db, args) => void got.push(args) }, queries: { "items:list": (_db, args) => (got.push(args), []) } });
    const { client, wrapper } = makeClient(s);
    const bytes = (...x: number[]) => new Uint8Array(x).buffer;
    const args = { data: bytes(1, 2), at: [{ b: bytes(3) }], gone: undefined, low: -(2n ** 63n), high: 2n ** 63n - 1n, bare: Object.create(null) as object, $gone: undefined, from: runInNewContext("({ frame: 1 })") as object };
    const seen: unknown[] = [];
    await client.mutation(api.add, args as never, { optimisticUpdate: (_store, given) => void seen.push(given) });
    expect(got[0]).toEqual({ data: new Uint8Array([1, 2]), at: [{ b: new Uint8Array([3]) }], low: args.low, high: args.high, bare: {}, from: { frame: 1 } });
    // The update gets what the app gave.
    expect(seen[0]).toBe(args);
    // What the app does to a buffer after the call is not in it.
    const [buffer, sent] = [bytes(1), wire({ b: new ArrayBuffer(0) })];
    const taken = wire({ b: buffer }) as unknown as typeof sent;
    new Uint8Array(buffer)[0] = 9;
    expect(taken.b).toEqual(new Uint8Array([1]));
    // Two buffers are two queries, in the hooks and in the keys of React Query.
    const { rerender } = renderHook((data: ArrayBuffer) => useQuery(api.list, { data } as never), { wrapper, initialProps: bytes(1) });
    await until(() => got.length === 2);
    rerender(bytes(2));
    await until(() => got.length === 3);
    expect(got.slice(1)).toEqual([{ data: new Uint8Array([1]) }, { data: new Uint8Array([2]) }]);
    const hash = new ConvexQueryClient(client).hashFn();
    for (const kind of ["convexQuery", "convexAction"]) {
      expect(hash([kind, "f:f", { data: bytes(1) }])).toBe(hash([kind, "f:f", { data: new Uint8Array([1]) }]));
      expect(hash([kind, "f:f", { data: bytes(1) }])).not.toBe(hash([kind, "f:f", { data: bytes(2) }]));
      expect(hash([kind, "f:f", { n: 1n }])).not.toBe(hash([kind, "f:f", { n: 2n }]));
    }
  });
});

describe("an optimistic update that throws", () => {
  test("rejects the call with its error, and nothing is sent or shown", async () => {
    const s = makeServer();
    const error = vi.fn();
    const { client, wrapper } = makeClient(s, { logger: { logVerbose() {}, log() {}, warn() {}, error } });
    const { result } = renderHook(
      () => ({
        n: useQuery(api.count),
        add: useMutation(api.add).withOptimisticUpdate((store) => {
          store.setQuery(api.count, {}, 99);
          if (store) throw new Error("no such row");
        }),
      }),
      { wrapper },
    );
    await until(() => result.current.n === 0);
    let done!: Promise<unknown>;
    act(() => void (done = result.current.add({ list: "a", n: 1 }).catch((e: unknown) => e)));
    expect(result.current.n).toBe(0);
    expect(await done).toEqual(new Error("no such row"));
    await tick(20);
    expect(s.open(HOME)[0]!.sent.filter((m) => m !== "ping" && m.t === "mut")).toEqual([]);
    expect([client.connectionState().inflightMutations, client.ember.connectionState().pendingMutations, error.mock.calls]).toEqual([0, 0, []]);
    // The next one is as if it had never been.
    await client.mutation(api.add, { list: "a", n: 1 });
    await until(() => result.current.n === 1);
  });
});

test("an optimistic update that throws when it runs again, over a new result, is logged: the call goes on", async () => {
  const s = makeServer();
  const error = vi.fn();
  const { client } = makeClient(s, { logger: { logVerbose() {}, log() {}, warn() {}, error } });
  const watch = client.watchQuery(api.count);
  watch.onUpdate(() => {});
  await until(() => watch.localQueryResult() === 0);
  s.holdMutations(HOME);
  const call = client.mutation(
    api.add,
    { list: "a", n: 1 },
    {
      optimisticUpdate: (store) => {
        if (store.getQuery(api.count, {}) !== 0) throw new Error("again");
      },
    },
  );
  s.mutateDirect(HOME, "items:add", { list: "a", n: 2 });
  await until(() => watch.localQueryResult() === 1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("again"));
  s.releaseMutations(HOME);
  await call;
  await until(() => watch.localQueryResult() === 2);
});

describe("after `close`", () => {
  test("every call throws, `query` rejects, and a watch has nothing", async () => {
    const { client } = makeClient(makeServer());
    const watch = client.watchQuery(api.count);
    const off = watch.onUpdate(() => {});
    await until(() => watch.localQueryResult() === 0);
    await client.close();
    const closed = "ConvexReactClient has already been closed.";
    await expect(client.query(api.count)).rejects.toThrow(closed);
    for (const call of [
      () => client.setAuth(async () => null),
      () => client.clearAuth(),
      () => client.mutation(api.add, { list: "a", n: 1 }),
      () => client.action(api.add as never, {} as never),
      () => client.connectionState(),
      () => client.subscribeToConnectionState(() => {}),
      () => client.prewarmQuery({ query: api.count, args: {} }),
      () => watch.onUpdate(() => {}),
    ])
      expect(call).toThrow(closed);
    expect(watch.localQueryResult()).toBe(undefined);
    off();
    await client.close();
  });
});

test("`watchQuery` has no place for the options of Convex's: refused by name", () => {
  const { client } = makeClient(makeServer());
  expect(() => (client.watchQuery as (...x: unknown[]) => unknown)(api.count, {}, { journal: null })).toThrow("journal is not supported on Ember");
});
