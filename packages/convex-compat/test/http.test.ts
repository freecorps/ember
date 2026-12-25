// @vitest-environment node
// `ConvexHttpClient` over Ember's fake server. (Convex's own tests of it are in ./convex/http_client.test.ts.)
import { describe, expect, test, vi } from "vitest";
import { ConvexHttpClient } from "../src/browser.ts";
import { ConvexError } from "../src/values.ts";
import { api, jwt, makeServer, subjectOf } from "./helpers.tsx";

const verify = (t: string) => ({ subject: subjectOf(t).sub });
const make = (s: ReturnType<typeof makeServer>, options: object = {}) => new ConvexHttpClient("https://ember.test", { fetch: s.fetch, logger: false, ...options });
const authorizations = (s: ReturnType<typeof makeServer>) => s.httpRequests.map((r) => r.authorization);

describe("ConvexHttpClient", () => {
  test("queries and mutations, as nobody and as the token's user", async () => {
    const s = makeServer({ verify });
    const c = make(s);
    expect(await c.query(api.me)).toBe(null);
    c.setAuth(jwt("ana"));
    expect(await c.query(api.me)).toBe("ana");
    await c.mutation(api.add, { list: "a", n: 1 });
    c.clearAuth();
    expect(await c.query(api.list, { list: "a" })).toMatchObject([{ n: 1 }]);
    expect(authorizations(s)).toEqual([null, `Bearer ${jwt("ana")}`, `Bearer ${jwt("ana")}`, null]);
    expect(await make(s, { auth: jwt("bob") }).query(api.me)).toBe("bob");
    expect(s.history).toHaveLength(0);
  });

  test("a redirect is not followed: the arguments and the token go to one address", async () => {
    const seen: unknown[] = [];
    const redirects = async (_: unknown, init?: RequestInit) => (seen.push(init?.redirect), new Response(null, { status: 307, headers: { location: "https://elsewhere.test" } }));
    // (Made before the global `fetch` is replaced: it is looked up at each call, as Convex's client does.)
    const clients = [redirects, undefined].map((fetch) => new ConvexHttpClient("https://ember.test", { logger: false, auth: jwt("ana"), ...(fetch && { fetch }) }));
    const global = vi.spyOn(globalThis, "fetch").mockImplementation(redirects);
    try {
      for (const c of clients) {
        await expect(c.query(api.me)).rejects.toMatchObject({ code: "bad_response", message: "HTTP 307: a redirect to https://elsewhere.test, not an answer of Ember's" });
        await expect(c.mutation(api.add, { list: "a", n: 1 })).rejects.toMatchObject({ code: "bad_response", outcome: "unknown" });
      }
      // One that follows it all the same (React Native's): another address's answer is no result.
      global.mockImplementation(async () => Object.defineProperty(Response.json({ ok: true, value: "theirs" }), "url", { value: "https://elsewhere.test/" }));
      await expect(clients[1]!.query(api.me)).rejects.toMatchObject({ code: "bad_response" });
    } finally {
      global.mockRestore();
    }
    expect(seen).toEqual(["manual", "manual", "manual", "manual"]);
  });

  test("a token past its `exp` is the caller's to renew: sent as it is", async () => {
    const s = makeServer({ verify });
    expect(await make(s, { auth: jwt("ana", 1) }).query(api.me)).toBe("ana");
    expect(authorizations(s)).toEqual([`Bearer ${jwt("ana", 1)}`]);
  });

  test("no timer is left behind for a token that expires: a script ends, a request too", async () => {
    vi.useFakeTimers();
    try {
      const c = make(makeServer({ verify }), { auth: jwt("ana", Math.floor(Date.now() / 1000) + 3600) });
      expect(await c.query(api.me)).toBe("ana");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("mutations go one after the other, a failed one does not stop the next, `skipQueue` does not wait", async () => {
    const s = makeServer();
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const c = make(s, {
      fetch: (async (url: string, init: RequestInit) => {
        const { n } = (JSON.parse(String(init.body)) as { args: { n: number } }).args;
        order.push(`sent ${n}`);
        if (n === 1) await gate;
        return s.fetch(url, init);
      }) as typeof fetch,
    });
    const first = c.mutation(api.add, { list: "a", n: 1 });
    const bad = c.mutation(api.add, { list: "a", n: -2 }).catch((e: unknown) => e);
    const third = c.mutation(api.add, { list: "a", n: 3 });
    await c.mutation(api.add, { list: "a", n: 4 }, { skipQueue: true });
    expect(order.sort()).toEqual(["sent 1", "sent 4"]);
    open();
    await first;
    expect(await bad).toBeInstanceOf(ConvexError);
    await third;
    expect(order).toEqual(["sent 1", "sent 4", "sent -2", "sent 3"]);
  });

  test("a queued mutation goes as who called it, not as who the client was given since (README)", async () => {
    const by: unknown[] = [];
    const s = makeServer({ verify, mutations: { "items:add": (_db, _args, ctx) => void by.push(ctx.identity?.subject ?? null) } });
    const c = make(s, { auth: jwt("ana") });
    const both = [c.mutation(api.add, { list: "a", n: 1 }), c.mutation(api.add, { list: "a", n: 2 })];
    c.setAuth(jwt("bob"));
    await Promise.all(both);
    expect(by).toEqual(["ana", "ana"]);
  });

  test("a mutation whose answer is lost is not sent again, and says so", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("connection reset");
    });
    await expect(make(makeServer(), { fetch }).mutation(api.add, { list: "a", n: 1 })).rejects.toMatchObject({ outcome: "unknown" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("refused by name: `consistentQuery`, a function of another shard, a boolean in place of the options", async () => {
    const c = make(makeServer());
    expect(() => c.consistentQuery(api.count as never)).toThrow("ConvexHttpClient.consistentQuery is not supported on Ember");
    const named = api.named as never;
    for (const call of [c.query(named), c.mutation(named), c.action(named)]) await expect(call).rejects.toThrow('items:named runs in "org" shards');
    expect(() => new ConvexHttpClient("https://ember.test", true as never)).toThrow("takes an options object");
    expect(() => new ConvexHttpClient("ember.test")).toThrow("not an absolute URL");
  });
});
