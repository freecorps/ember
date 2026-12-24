// @vitest-environment node
// A server render with `@freecorps/ember-convex-compat/react-query`: over HTTP, as the user of the request, and what the
// browser goes on from.
import { dehydrate, hydrate, QueryClient, QueryClientProvider, useSuspenseQuery } from "@tanstack/react-query";
import { renderToString } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ConvexQueryClient, convexQuery } from "../src/react-query.ts";
import { api, HOME, jwt, makeClient, makeServer, subjectOf, until } from "./helpers.tsx";

function setup(s: ReturnType<typeof makeServer>) {
  const { client } = makeClient(s);
  const convex = new ConvexQueryClient(client);
  const queryClient = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: convex.hashFn(), queryFn: convex.queryFn(), retry: false } } });
  convex.connect(queryClient);
  return { client, convex, queryClient };
}
const server = () => makeServer({ ident: true, verify: (t) => ({ subject: subjectOf(t).sub }) });

test("the render fetches over HTTP with the token given to `serverHttpClient`, and opens no socket", async () => {
  const s = server();
  const { convex, queryClient } = setup(s);
  convex.serverHttpClient!.setAuth(jwt("ana"));
  await queryClient.prefetchQuery(convexQuery(api.me));
  const Me = () => <p>{useSuspenseQuery(convexQuery(api.me)).data}</p>;
  expect(
    renderToString(
      <QueryClientProvider client={queryClient}>
        <Me />
      </QueryClientProvider>,
    ),
  ).toBe("<p>ana</p>");
  expect(s.httpRequests.map((r) => [r.path, r.authorization])).toEqual([["/api/query", `Bearer ${jwt("ana")}`]]);
  expect(s.history).toHaveLength(0);
});

test("the browser shows the rendered value and goes on live from it, with nothing downloaded again", async () => {
  const s = server();
  s.mutateDirect(HOME, "items:add", { list: "a", n: 1 });
  const { queryClient } = setup(s);
  await queryClient.prefetchQuery(convexQuery(api.list, { list: "a" }));
  const state = JSON.parse(JSON.stringify(dehydrate(queryClient))) as object;
  vi.stubGlobal("window", { addEventListener() {} });
  try {
    const browser = setup(s);
    expect(browser.convex.serverHttpClient).toBe(undefined);
    hydrate(browser.queryClient, state);
    const { queryKey } = convexQuery(api.list, { list: "a" });
    expect(browser.queryClient.getQueryData(queryKey)).toMatchObject([{ n: 1 }]);
    await until(() => s.subscriptionCount(HOME) === 1);
    await until(() => s.open(HOME)[0]!.received.some((m) => m !== "pong" && m.t === "snap"));
    expect(s.open(HOME)[0]!.received.filter((m) => m !== "pong" && m.t === "snap")).toMatchObject([{ unchanged: true }]);
    s.mutateDirect(HOME, "items:add", { list: "a", n: 2 });
    await until(() => browser.queryClient.getQueryData<unknown[]>(queryKey)?.length === 2);
    await browser.client.close();
  } finally {
    vi.unstubAllGlobals();
  }
});
