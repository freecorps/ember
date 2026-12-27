// `ConvexQueryClient`, `convexQuery` and `convexAction` over Ember's fake server. (@convex-dev/react-query 0.1.0 has no
// public tests of its own.)
import { QueryClient, QueryClientProvider, useMutation, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ConvexProvider } from "../src/react.ts";
import { ConvexQueryClient, convexAction, convexQuery, useConvexMutation, useConvexQuery } from "../src/react-query.ts";
import { api, HOME, jwt, makeClient, makeServer, subjectOf, tick, until } from "./helpers.tsx";

afterEach(cleanup);

function setup(s = makeServer(), options: Parameters<typeof makeClient>[1] = {}) {
  const { client } = makeClient(s, options);
  const convex = new ConvexQueryClient(client);
  const queryClient = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: convex.hashFn(), queryFn: convex.queryFn(async () => "other"), gcTime: 40, retry: false } } });
  convex.connect(queryClient);
  const wrapper = ({ children }: { children?: ReactNode }) => (
    <ConvexProvider client={client}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </ConvexProvider>
  );
  return { s, client, convex, queryClient, wrapper };
}

describe("ConvexQueryClient", () => {
  test("a live query: loading, the value, the next one; the subscription ends with its cache entry", async () => {
    const { s, wrapper } = setup(undefined, { ember: { unsubscribeGraceMs: 0 } });
    const { result, unmount } = renderHook(() => useQuery(convexQuery(api.list, { list: "a" })), { wrapper });
    expect(result.current.status).toBe("pending");
    await until(() => result.current.isSuccess);
    expect(result.current.data).toEqual([]);
    await act(async () => void s.mutateDirect(HOME, "items:add", { list: "a", n: 1 }));
    await until(() => result.current.data?.length === 1);
    expect(s.httpRequests).toHaveLength(0);
    unmount();
    // Live for as long as it is in the cache (`gcTime`), as in Convex's.
    await tick();
    expect(s.subscriptionCount(HOME)).toBe(1);
    await until(() => s.subscriptionCount(HOME) === 0);
  });

  test("skip: no request, `enabled: false`; an error is the query's", async () => {
    const { s, wrapper } = setup();
    expect(convexQuery(api.count, "skip")).toMatchObject({ queryKey: ["convexQuery", "items:count", "skip"], enabled: false });
    const { result } = renderHook(() => [useQuery(convexQuery(api.count, "skip")), useQuery(convexQuery(api.broken))] as const, { wrapper });
    await until(() => result.current[1].isError);
    expect(result.current[1].error?.message).toBe("it broke");
    expect(result.current[0]).toMatchObject({ status: "pending", fetchStatus: "idle" });
    expect(s.open(HOME)[0]!.sent.filter((m) => m !== "ping" && m.t === "sub").map((m) => (m as { fn: string }).fn)).toEqual(["items:broken"]);
  });

  test("the keys are Convex's, one entry however the arguments are written, and other keys keep their own function", async () => {
    const { queryClient, convex } = setup();
    const { queryKey, staleTime } = convexQuery(api.list, { list: "a" });
    expect([queryKey, staleTime]).toEqual([["convexQuery", "items:list", { list: "a" }], Infinity]);
    const hash = convex.hashFn();
    expect(hash(["convexQuery", "f:f", { a: 1, b: 2n }])).toBe(hash(["convexQuery", "f:f", { b: 2n, a: 1 }]));
    expect(await queryClient.fetchQuery({ queryKey: ["mine"] })).toBe("other");
    expect(await queryClient.fetchQuery(convexQuery(api.count))).toBe(0);
    expect(queryClient.getQueryData(["convexQuery", "items:count", {}])).toBe(0);
    expect(convex.queryOptions(api.count, {})).toMatchObject({ queryKey: ["convexQuery", "items:count", {}], staleTime: Infinity, queryFn: expect.any(Function) });
  });

  test("actions run once, over HTTP; mutations through `useConvexMutation`; Convex's hooks beside them", async () => {
    const s = makeServer();
    const fetch = vi.fn(async () => new Response('{"ok":true,"value":7}'));
    const { wrapper } = setup(s, { ember: { fetch: fetch as never } });
    const action = { ...api.add } as unknown as Parameters<typeof convexAction>[0];
    const { result } = renderHook(() => ({ act: useQuery(convexAction(action, { n: 1 })), add: useMutation({ mutationFn: useConvexMutation(api.add) }), n: useConvexQuery(api.count) }), { wrapper });
    await until(() => result.current.act.data === 7 && result.current.n === 0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => void (await result.current.add.mutateAsync({ list: "a", n: 1 })));
    await until(() => result.current.n === 1);
  });

  test("a function routed by its argument runs in its shard; one whose caller names it is refused", async () => {
    const s = makeServer({ queries: { "items:named": () => "here" } });
    const { queryClient } = setup(s);
    const routed = { ...api.addIn } as unknown as typeof api.count;
    s.queries["items:addIn"] = () => 1;
    await queryClient.fetchQuery(convexQuery(routed, { orgId: "7" } as never)).catch(() => {});
    expect(s.history.map((h) => h.shard)).toEqual(["org:7"]);
    expect(() => queryClient.fetchQuery(convexQuery(api.named as never, {} as never))).toThrow('items:named runs in "org" shards');
  });

  test("another user signs in: what the one before had leaves the cache", async () => {
    const s = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }) });
    const { client, wrapper } = setup(s);
    client.setAuth(async () => jwt("ana"));
    const seen: unknown[] = [];
    const { result } = renderHook(() => (seen.push(useQuery(convexQuery(api.me)).data), seen.at(-1)), { wrapper });
    await until(() => result.current === "ana");
    seen.length = 0;
    await act(async () => client.setAuth(async () => jwt("bob")));
    await until(() => result.current === "bob");
    expect(seen.slice(seen.findIndex((v) => v !== "ana"))).not.toContain("ana");
  });

  test("the same user with another source of tokens: the value stays, as on Convex", async () => {
    const { client, wrapper, queryClient } = setup(makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }) }));
    client.setAuth(async () => jwt("ana"));
    const { result } = renderHook(() => useQuery(convexQuery(api.me)), { wrapper });
    await until(() => result.current.data === "ana");
    const seen: unknown[] = [];
    queryClient.getQueryCache().subscribe(() => void seen.push(queryClient.getQueryData(["convexQuery", "items:me", {}])));
    await act(async () => client.setAuth(async () => jwt("ana", 4e9, 2)));
    await act(() => tick(40));
    expect(result.current.data).toBe("ana");
    expect(seen.filter((x) => x !== "ana")).toEqual([]);
    // Somebody else after that, and then nobody: nothing of the one before.
    await act(async () => client.setAuth(() => tick(20).then(() => jwt("bob"))));
    await until(() => result.current.data === "bob");
    expect(seen).toContain(undefined);
    act(() => client.clearAuth());
    expect(queryClient.getQueryData(["convexQuery", "items:me", {}])).toBeUndefined();
    await until(() => result.current.data === null);
  });

  test("another user signs in: an action's result goes too, and one on the screen runs again as who is signed in", async () => {
    const asked: string[] = [];
    const fetch = vi.fn(async (_: unknown, init: RequestInit) => {
      const token = new Headers(init.headers).get("authorization")?.slice(7);
      asked.push(token ? subjectOf(token).sub : "nobody");
      return Response.json({ ok: true, value: `of ${asked.at(-1)}` });
    });
    const { client, wrapper, queryClient } = setup(makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }) }), { ember: { fetch: fetch as never } });
    const action = { ...api.add } as unknown as Parameters<typeof convexAction>[0];
    client.setAuth(async () => jwt("ana"));
    const gone = { ...convexAction(action, { n: 1 }), gcTime: Infinity };
    expect(await queryClient.fetchQuery(gone)).toBe("of ana");
    const seen: unknown[] = [];
    const { result, unmount } = renderHook(() => (seen.push(useQuery(convexAction(action, { n: 2 })).data), seen.at(-1)), { wrapper });
    await until(() => result.current === "of ana");
    // The same user with another source of tokens: both stay, and nothing runs again.
    await act(async () => client.setAuth(async () => jwt("ana", 4e9, 2)));
    await act(() => tick(20));
    expect([asked, result.current, queryClient.getQueryData(gone.queryKey)]).toEqual([["ana", "ana"], "of ana", "of ana"]);
    seen.length = 0;
    await act(async () => client.setAuth(async () => jwt("bob")));
    await until(() => result.current === "of bob");
    // (The entry itself, not only its value: a reset one would go back to its `initialData`.)
    expect(queryClient.getQueryState(gone.queryKey)).toBeUndefined();
    expect(seen.slice(seen.findIndex((x) => x !== "of ana"))).not.toContain("of ana");
    await act(async () => client.clearAuth());
    await until(() => result.current === "of nobody");
    expect(asked).toEqual(["ana", "ana", "bob", "nobody"]);
    unmount();
  });

  test("not connected, or connected twice: Convex's errors", async () => {
    const { client } = makeClient(makeServer());
    const c = new ConvexQueryClient(client);
    expect(() => c.queryClient).toThrow("ConvexQueryClient not connected to TanStack QueryClient.");
    const queryClient = new QueryClient();
    c.connect(queryClient);
    expect(c.queryClient).toBe(queryClient);
    expect(() => c.connect(queryClient)).toThrow("already subscribed!");
    await expect(c.queryFn()({ queryKey: ["mine"] } as never)).rejects.toThrow("Query key is not for a Convex Query");
  });

  test("a `queryKeyHashFn` that the app gave stays; without one the keys hash by their values", async () => {
    const { client, convex, queryClient } = setup();
    queryClient.setQueryData(["mine"], 1);
    expect(queryClient.getQueryCache().getAll()[0]!.queryHash).toBe('["mine"]');
    const other = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: convex.hashFn((key) => `app:${String(key[0])}`) } } });
    new ConvexQueryClient(client).connect(other);
    other.setQueryData(["mine"], 1);
    expect(other.getQueryCache().getAll()[0]!.queryHash).toBe("app:mine");
    const bare = new QueryClient();
    new ConvexQueryClient(client).connect(bare);
    bare.setQueryData(["convexQuery", "f:f", { a: 1n }], 1);
    expect(bare.getQueryData(["convexQuery", "f:f", { a: 1n }])).toBe(1);
  });

  test("without a `queryKeyHashFn` an action's key takes what its arguments take", async () => {
    const { client } = makeClient(makeServer());
    const convex = new ConvexQueryClient(client);
    const queryClient = new QueryClient();
    convex.connect(queryClient);
    const { queryKey } = convexAction(api.count as never, { n: 1n, b: new Uint8Array([1]) } as never);
    queryClient.setQueryData(queryKey, 7);
    expect(queryClient.getQueryData([...queryKey])).toBe(7);
    expect(queryClient.getQueryData(convexAction(api.count as never, { n: 2n, b: new Uint8Array([1]) } as never).queryKey)).toBeUndefined();
  });

  test("Suspense", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useSuspenseQuery(convexQuery(api.count)), { wrapper });
    await until(() => result.current);
    expect(result.current.data).toBe(0);
  });
});
